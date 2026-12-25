// Identity, API keys and role-based access control.
//
// A key is `rlk_<publicId>_<secret>`. Only the digest and salt are stored, so a
// copy of store.json cannot be replayed against the API. Verification runs
// scrypt over the presented secret with the stored salt and compares in
// constant time.
//
// Two details matter more than they look:
//
//   1. An unknown key id still performs a full scrypt derivation against a
//      fixed salt. Returning early would make "this id exists" measurable by
//      response time, turning an unauthenticated endpoint into a key
//      enumeration oracle.
//   2. There is no in-process cache of verified digests. A cache is the usual
//      way this gets fast, and also the usual way revocation silently fails to
//      take effect. Correctness wins; scrypt at N=16384 costs ~60ms.

import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

const SCRYPT = Object.freeze({ N: 16384, r: 8, p: 1, keylen: 32 });
const KEY_PREFIX = 'rlk';
const ID_BYTES = 9;
const SECRET_BYTES = 32;

export const PERMISSION = Object.freeze({
  DOCUMENT_WRITE: 'document:write',
  DOCUMENT_READ: 'document:read',
  REPORT_READ: 'report:read',
  AUDIT_READ: 'audit:read',
  KEY_MANAGE: 'key:manage',
  BILLING_READ: 'billing:read',
});

export const ROLE = Object.freeze({
  OWNER: 'owner',
  ADMIN: 'admin',
  ANALYST: 'analyst',
  VIEWER: 'viewer',
});

/**
 * The permission matrix.
 *
 * `billing:read` is owner-only: invoice and usage detail is commercial data,
 * not document data, and an analyst has no reason to see it.
 */
export const ROLE_PERMISSIONS = Object.freeze({
  [ROLE.OWNER]: Object.freeze(Object.values(PERMISSION)),
  [ROLE.ADMIN]: Object.freeze([
    PERMISSION.DOCUMENT_WRITE,
    PERMISSION.DOCUMENT_READ,
    PERMISSION.REPORT_READ,
    PERMISSION.AUDIT_READ,
    PERMISSION.KEY_MANAGE,
  ]),
  [ROLE.ANALYST]: Object.freeze([
    PERMISSION.DOCUMENT_WRITE,
    PERMISSION.DOCUMENT_READ,
    PERMISSION.REPORT_READ,
  ]),
  [ROLE.VIEWER]: Object.freeze([
    PERMISSION.DOCUMENT_READ,
    PERMISSION.REPORT_READ,
  ]),
});

export function permissionsFor(role) {
  return ROLE_PERMISSIONS[role] || [];
}

export function hasPermission(role, permission) {
  return permissionsFor(role).includes(permission);
}

function derive(secret, salt) {
  return scryptSync(secret, salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p });
}

const DUMMY_SALT = Buffer.alloc(16, 0x5a);

/** Fresh key material. The plaintext is returned once and never stored. */
export function mintKey() {
  // Hex, not base64url. The presented key is `rlk_<id>_<secret>` and is split
  // on underscores, so an alphabet that can itself emit `_` makes the format
  // ambiguous: `rlk_ab_cd_ef` parses as four fields, the key is rejected, and
  // the caller gets a 401 on a key the server has just issued. Hex has no
  // underscore and loses no entropy.
  const id = randomBytes(ID_BYTES).toString('hex');
  const secret = randomBytes(SECRET_BYTES).toString('hex');
  const salt = randomBytes(16);
  return {
    id,
    plaintext: `${KEY_PREFIX}_${id}_${secret}`,
    salt: salt.toString('base64'),
    hash: derive(secret, salt).toString('base64'),
  };
}

/**
 * Split a presented key into its public id and secret. Null when malformed.
 *
 * Split on the FIRST underscore only, so a secret containing one is still
 * parseable. The id is hex and cannot contain one, so this is unambiguous.
 */
export function parseKey(presented) {
  if (typeof presented !== 'string') return null;
  if (!presented.startsWith(`${KEY_PREFIX}_`)) return null;
  const rest = presented.slice(KEY_PREFIX.length + 1);
  const sep = rest.indexOf('_');
  if (sep <= 0 || sep === rest.length - 1) return null;
  return { id: rest.slice(0, sep), secret: rest.slice(sep + 1) };
}

/**
 * Resolve a presented key to { keyRecord, org } or null.
 *
 * Runs one scrypt derivation whether or not the id matches, and compares with
 * timingSafeEqual, so timing does not distinguish "no such key" from "wrong
 * secret".
 */
export function authenticate(state, presented) {
  const parsed = parseKey(presented);
  const record = parsed ? state.keys[parsed.id] : undefined;

  if (!record) {
    derive(parsed ? parsed.secret : 'x', DUMMY_SALT);
    return null;
  }

  const expected = Buffer.from(record.hash, 'base64');
  const actual = derive(parsed.secret, Buffer.from(record.salt, 'base64'));
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return null;
  if (record.revokedAt) return null;

  const org = state.orgs[record.orgId];
  if (!org) return null;
  return { keyRecord: record, org };
}

/** Stable, non-reversible identifier for a key, safe to log. */
export function keyFingerprint(plaintext) {
  return createHash('sha256').update(String(plaintext)).digest('hex').slice(0, 16);
}

// ---- sessions --------------------------------------------------------------
//
// A session is a short-lived credential for a browser that has no safe place to
// keep an API key. It is `rls_<id>_<secret>` — same shape as a key, different
// prefix, so one Authorization header form serves both and a presented
// credential can never be mistaken for the other kind.
//
// Two deliberate differences from API keys:
//
//   1. The secret is hashed with SHA-256, not scrypt. An API key secret is 32
//      random bytes minted by this server, so a key hash only needs to be
//      one-way; scrypt is there because an operator may paste a key into a
//      config file and reuse it for years. A session lives for hours, so the
//      dominant risk is not offline cracking — and paying 60ms of CPU on every
//      authenticated request would put a session on the wrong side of the
//      latency budget it exists to serve.
//   2. Sessions expire. `expiresAt` is stored explicitly rather than derived
//      from `lastSeenAt`, so a long-lived idle tab cannot keep a session alive
//      indefinitely by polling.
//
// There is still no in-process cache: revocation has to take effect on the
// very next request, and a cache is exactly what stops that from happening.

const SESSION_PREFIX = 'rls';
const SESSION_SECRET_BYTES = 32;
const DEFAULT_SESSION_TTL_MS = 12 * 60 * 60 * 1000;

function sessionDigest(secret) {
  return createHash('sha256').update(secret, 'utf8').digest('base64');
}

/**
 * Fresh session material. The plaintext is returned once and never stored.
 *
 * Returns `{ id, plaintext, hash, expiresAt }`. The caller decides the org and
 * role; this function only owns the credential.
 */
export function mintSession({ now = () => new Date().toISOString(), ttlMs = DEFAULT_SESSION_TTL_MS } = {}) {
  const id = randomBytes(ID_BYTES).toString('hex');
  const secret = randomBytes(SESSION_SECRET_BYTES).toString('hex');
  const issuedMs = Date.parse(now());
  const expiresMs = issuedMs + (Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : DEFAULT_SESSION_TTL_MS);
  return {
    id,
    plaintext: `${SESSION_PREFIX}_${id}_${secret}`,
    hash: sessionDigest(secret),
    expiresAt: new Date(expiresMs).toISOString(),
  };
}

/** Split a presented session token into its public id and secret. */
export function parseSession(presented) {
  if (typeof presented !== 'string') return null;
  if (!presented.startsWith(`${SESSION_PREFIX}_`)) return null;
  const rest = presented.slice(SESSION_PREFIX.length + 1);
  const sep = rest.indexOf('_');
  if (sep <= 0 || sep === rest.length - 1) return null;
  return { id: rest.slice(0, sep), secret: rest.slice(sep + 1) };
}

/** True when a presented credential looks like a session rather than a key. */
export function isSessionToken(presented) {
  return typeof presented === 'string' && presented.startsWith(`${SESSION_PREFIX}_`);
}

/**
 * Resolve a presented session token to { sessionRecord, org } or null.
 *
 * One SHA-256 over the presented secret runs whether or not the id exists, and
 * the comparison is timing-safe, for the same reason as `authenticate`: an
 * unknown-session fast path would make "this session id is live" measurable.
 */
export function authenticateSession(state, presented, { at = new Date().toISOString() } = {}) {
  const parsed = parseSession(presented);
  const record = parsed ? state.sessions[parsed.id] : undefined;

  if (!record) {
    sessionDigest(parsed ? parsed.secret : 'x');
    return null;
  }

  const expected = Buffer.from(record.hash, 'base64');
  const actual = Buffer.from(sessionDigest(parsed.secret), 'base64');
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return null;
  if (record.revokedAt) return null;
  if (record.expiresAt && record.expiresAt <= at) return null;

  // A session is only as live as the key that minted it.
  //
  // Without this check, revoking a compromised key would leave every browser
  // session it ever opened working for its full lifetime — up to the
  // deployment ceiling. "Revoke the credential" has to mean the derived
  // credentials die with it, or the revocation is a story rather than a
  // control. A missing key record fails closed for the same reason: a session
  // whose origin cannot be found cannot be judged, so it is refused.
  const mintingKey = state.keys[record.keyId];
  if (!mintingKey || mintingKey.revokedAt) return null;

  const org = state.orgs[record.orgId];
  if (!org) return null;
  // The session's authority is its own role, captured at mint time and capped
  // at the minting caller's role. A session may be minted with less authority
  // than the key holds, but never more.
  return { sessionRecord: record, org, keyRecord: { id: record.keyId, role: record.role, orgId: record.orgId } };
}

