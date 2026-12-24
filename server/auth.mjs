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
