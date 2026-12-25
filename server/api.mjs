// The Enterprise HTTP API.
//
// Design constraints, in order of importance:
//
//   1. No document content in any log, error, audit entry or response body —
//      except the explicit document-download endpoint, for the owning tenant.
//   2. A verdict is never softened. If the engine says FAILED, the job fails and
//      no output object is written. If a check did not run, the report says so.
//   3. Tenancy is checked at the point of lookup. A cross-tenant read returns
//      404 rather than 403, so the API never confirms that an identifier exists
//      in someone else's workspace.
//   4. Request bodies are bounded while they are being read. Measuring after a
//      buffer is allocated lets the caller size the allocation.
//
// Uploads are two-step — bytes to /v1/documents, then a JSON selection that
// references the returned content hash — rather than base64 inside JSON or
// multipart. Base64 inflates a 40 MiB document by a third and drags it through
// a JSON parser; multipart would need a parser dependency running next to
// confidential bytes.
//
// Deliberately zero third-party dependencies.

import { createServer } from 'node:http';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';

import { runRedaction, runDiscovery, extractDocumentText, literalsForFindings } from './runner.mjs';
import { authenticate, authenticateSession, hasPermission, isSessionToken, mintKey, mintSession, PERMISSION, ROLE } from './auth.mjs';
import { createAuditLog } from './audit.mjs';
import { assertQuota, periodFor, recordUsage, usageFor } from './metering.mjs';
import {
  ApiError, ERROR_STATUS, badRequest, forbidden, notFound, notEntitled, successEnvelope, errorEnvelope,
} from './errors.mjs';
import { DEFAULT_OFFER, FEATURES, isEntitled, publicOffer, publicPricing } from '../config/editions.mjs';
import { documentIdentifier, renderReportText } from '../src/verify/report.js';
import { VERIFICATION_CHECKS } from '../src/verify/verify.js';
import { ENGINE_VERSION, POLICY_VERSION } from '../src/version.js';
import { LIMITS } from '../src/limits.js';

const JSON_LIMIT = 1 << 20;
/** A comment is a note, not a document. Bound it so the store stays small. */
const COMMENT_LIMIT = 4000;
/** Generous default for a document upload; the entitlement's own ceiling wins. */
const DOCUMENT_LIMIT = Math.min(64 << 20, LIMITS.maxInputBytes);
const HASH = /^[0-9a-f]{64}$/;
const RATE_WINDOW_MS = 60_000;
const RATE_MAX_REQUESTS = 600;
/**
 * Address-wide ceiling. Deliberately above the per-key one: a shared NAT where
 * one noisy client lives should be throttled only after that client alone
 * would have been.
 */
const RATE_MAX_REQUESTS_PER_ADDRESS = 1800;
/**
 * Longest session this deployment will mint, whatever the caller asks for.
 * A caller-supplied TTL is a request, not an instruction: allowing an unbounded
 * one would let a browser tab hold a credential indefinitely, which is the
 * property sessions exist to avoid.
 */
const SESSION_MAX_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    let settled = false;
    const done = (fn, value) => { if (!settled) { settled = true; fn(value); } };
    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > limit) {
        // Destroy rather than drain: a client that overshot does not get to keep
        // streaming into a socket nobody will read.
        done(reject, new ApiError('payload_too_large',
          `Request body exceeds the ${limit}-byte limit for this endpoint`));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => done(resolve, Buffer.concat(chunks)));
    req.on('error', (err) => done(reject, err));
  });
}

async function readJSON(req) {
  const type = String(req.headers['content-type'] || '');
  if (type && !/^application\/json\b/i.test(type)) {
    throw new ApiError('unsupported_media_type', 'This endpoint accepts application/json only');
  }
  const body = await readBody(req, JSON_LIMIT);
  if (body.length === 0) return {};
  try {
    const parsed = JSON.parse(body.toString('utf8'));
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('not an object');
    }
    return parsed;
  } catch {
    throw badRequest('Request body is not a valid JSON object');
  }
}

function bearer(req) {
  const m = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization || ''));
  return m ? m[1].trim() : null;
}

function assertFinite(value, what) {
  if (typeof value === 'number' && !Number.isFinite(value)) {
    throw badRequest(`${what} must be a finite number`);
  }
}

/**
 * Validate a selection into the engine's vocabulary.
 *
 * Regexes are compiled at the boundary so a malformed pattern is a 400 here
 * rather than an exception inside a job.
 */
function parseSelection(body) {
  const terms = [];
  if (body.terms !== undefined) {
    if (!Array.isArray(body.terms)) throw badRequest('terms must be an array of strings');
    for (const t of body.terms) {
      if (typeof t !== 'string' || t.trim() === '') throw badRequest('each term must be a non-empty string');
      terms.push(t);
    }
  }

  const patterns = [];
  if (body.patterns !== undefined) {
    if (!Array.isArray(body.patterns)) throw badRequest('patterns must be an array of strings');
    for (const source of body.patterns) {
      if (typeof source !== 'string' || source === '') throw badRequest('each pattern must be a non-empty string');
      try {
        patterns.push(new RegExp(source));
      } catch (err) {
        // The pattern is caller-supplied and not secret; the message is safe.
        throw badRequest(`a pattern is not a valid regular expression: ${err.message}`);
      }
    }
  }

  const rects = [];
  if (body.rects !== undefined) {
    if (!Array.isArray(body.rects)) throw badRequest('rects must be an array');
    for (const r of body.rects) {
      if (!r || typeof r !== 'object') throw badRequest('each rect must be an object');
      const page = r.page ?? 1;
      if (!Number.isInteger(page) || page < 1) throw badRequest('rect.page must be a 1-based integer');
      const { x, y, w, h } = r;
      for (const [name, value] of [['x', x], ['y', y], ['w', w], ['h', h]]) {
        assertFinite(value, `rect.${name}`);
        if (typeof value !== 'number') throw badRequest(`rect.${name} must be a number`);
      }
      if (w <= 0 || h <= 0) throw badRequest('rect.w and rect.h must be positive');
      rects.push({ page, rect: { x, y, w, h } });
    }
  }

  if (terms.length === 0 && patterns.length === 0 && rects.length === 0) {
    throw badRequest('nothing selected: provide at least one of terms, patterns or rects');
  }
  if (body.caseSensitive !== undefined && typeof body.caseSensitive !== 'boolean') {
    throw badRequest('caseSensitive must be a boolean');
  }
  if (body.pdfjs !== undefined && typeof body.pdfjs !== 'boolean') {
    throw badRequest('pdfjs must be a boolean');
  }

  return {
    terms,
    patterns,
    rects,
    caseSensitive: body.caseSensitive !== false,
    pdfjs: body.pdfjs !== false,
  };
}

function assertPdf(bytes) {
  if (bytes.length === 0) throw badRequest('The request body is empty');
  const head = bytes.subarray(0, Math.min(bytes.length, 1024)).toString('latin1');
  if (!head.includes('%PDF-')) {
    throw new ApiError('unsupported_media_type', 'The uploaded file does not look like a PDF');
  }
}

/** Job shape safe to return: no selection, no bytes, no internals. */
function publicJob(job) {
  return {
    id: job.id,
    kind: job.kind,
    status: job.status,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    startedAt: job.startedAt ?? null,
    finishedAt: job.finishedAt ?? null,
    // Set on a job created by a batch retry, naming the attempt it replaces.
    // Published because a caller that cannot see the lineage cannot tell a
    // retried document from a duplicated one.
    retriedFrom: job.retriedFrom ?? null,
    inputBytes: job.inputBytes ?? null,
    result: job.result ?? null,
    error: job.error ?? null,
    report: job.report
      ? {
        status: job.report.status,
        documentId: job.report.documentId,
        sourceDocumentId: job.report.sourceDocumentId,
        timestamp: job.report.timestamp,
        engineVersion: job.report.engineVersion,
        policyVersion: job.report.policyVersion,
        summary: job.report.summary,
        checks: job.report.checks,
        unsupported: job.report.unsupported,
        warnings: job.report.warnings,
      }
      : null,
  };
}

/**
 * Review shape safe to return.
 *
 * A review holds offsets, detector type, a rule confidence and a masked
 * preview — the same fields the discovery endpoint already returns. It never
 * holds the literal value: the whole point of the workflow is that a human
 * decides what to delete, and a stored list of the exact secrets would be a
 * more attractive target than the document itself.
 */
function publicReview(review) {
  const accepted = review.candidates.filter((c) => c.decision === 'accepted').length;
  const rejected = review.candidates.filter((c) => c.decision === 'rejected').length;
  // Distinct keys that actually decided something. Kept separate from
  // `assignedTo` on purpose: the gap this closes is that a review recorded
  // *what* was decided but not *who* was asked, and "asked" and "answered"
  // are two different facts. Collapsing them would let an unopened review
  // look like a reviewed one.
  const decidedBy = [...new Set(review.candidates.map((c) => c.decidedBy).filter(Boolean))];
  return {
    id: review.id,
    documentId: review.documentId,
    status: review.status,
    types: review.types ?? null,
    createdAt: review.createdAt,
    updatedAt: review.updatedAt,
    appliedJobId: review.appliedJobId ?? null,
    appliedAt: review.appliedAt ?? null,
    // Assignment is by API key id. A key is the only identity in this system
    // that can authenticate, so an assignment to anything else could never be
    // checked — it would be a name with no verifiable holder.
    assignedTo: review.assignedTo ?? null,
    assignedBy: review.assignedBy ?? null,
    assignedAt: review.assignedAt ?? null,
    decidedBy,
    // Comments are operator-authored free text, returned as stored. See the
    // note above the comment route for why they are not scanned.
    comments: (review.comments ?? []).map((m) => ({
      id: m.id,
      candidateId: m.candidateId ?? null,
      body: m.body,
      authorId: m.authorId,
      createdAt: m.createdAt,
    })),
    counts: {
      total: review.candidates.length,
      accepted,
      rejected,
      pending: review.candidates.length - accepted - rejected,
    },
    candidates: review.candidates.map((c) => ({
      id: c.id,
      type: c.type,
      confidence: c.confidence,
      reason: c.reason,
      preview: c.preview,
      start: c.start,
      end: c.end,
      decision: c.decision,
      decidedBy: c.decidedBy ?? null,
      decidedAt: c.decidedAt ?? null,
    })),
  };
}

/**
 * Build the API. Nothing listens until the caller awaits `listen()`.
 */
export function createApi({
  store,
  queue,
  entitlements,
  pricing,
  // The one directly-purchasable offer (a paid session). Defaulted rather than
  // required so an embedding test that only cares about other routes does not
  // have to construct one; a deployment passes `loadOffer()` so the figure is
  // configurable in one place.
  offer = DEFAULT_OFFER,
  billing,
  now = () => new Date().toISOString(),
  version = { engine: ENGINE_VERSION, policy: POLICY_VERSION },
  allowRegistration = false,
  // Set only when the operator states a trusted reverse proxy sits in front,
  // so X-Forwarded-For may be believed. Default false: honouring the header
  // unconditionally would let any caller forge an address and dodge the limit.
  trustedProxy = false,
  // Wall-clock ceiling applied to one redaction, in milliseconds; 0 means no
  // deadline. The queue enforces it, but the API is what advertises it: a
  // client that cannot see the ceiling cannot tell "still working" from
  // "silently stuck", and cannot size a retry sensibly. Reported by
  // GET /v1/capabilities next to the other operational limits.
  jobTimeoutMs = 0,
  // Test seams. Finite values override the module defaults.
  rateLimits = {},
}) {
  const audit = createAuditLog(store);
  const rate = new Map();
  let lastSweep = 0;
  const perKeyLimit = Number.isFinite(rateLimits.perKeyPerMinute)
    ? rateLimits.perKeyPerMinute : RATE_MAX_REQUESTS;
  const perAddressLimit = Number.isFinite(rateLimits.perAddressPerMinute)
    ? rateLimits.perAddressPerMinute : RATE_MAX_REQUESTS_PER_ADDRESS;

  function requireCaller(req) {
    const presented = bearer(req);
    if (!presented) throw new ApiError('unauthorized', 'A bearer API key is required');
    // A session token and an API key arrive in the same header. The prefix is
    // the discriminator, so a caller never has to say which kind it holds —
    // and an unknown prefix is simply an invalid key, not a separate error.
    const caller = isSessionToken(presented)
      ? authenticateSession(store.state, presented, { at: now() })
      : authenticate(store.state, presented);
    if (!caller) throw new ApiError('unauthorized', 'The API key is not valid');
    return caller;
  }

  function requirePermission(caller, permission) {
    if (!hasPermission(caller.keyRecord.role, permission)) {
      throw forbidden(`This key's role (${caller.keyRecord.role}) lacks ${permission}`);
    }
  }

  function requireFeature(feature) {
    if (!isEntitled(entitlements, feature)) throw notEntitled(feature);
  }

  /**
   * Fixed-window limiter. In-memory on purpose: a shared counter would be a
   * dependency, and a single process is the deployment shape this store
   * already assumes.
   *
   * Two scopes: per API key, and per client address. The key scope alone left
   * an unauthenticated flood unthrottled — an attacker never presents a key,
   * so no bucket ever increments. The address scope catches that, and also
   * stops one host cycling through keys it holds.
   *
   * Stale buckets are swept opportunistically rather than on a timer, so an
   * idle server holds no memory and a busy one cannot accumulate keys forever.
   */
  function sweepBuckets(at) {
    if (at - lastSweep < RATE_WINDOW_MS) return;
    lastSweep = at;
    for (const [key, bucket] of rate) {
      if (at - bucket.start >= RATE_WINDOW_MS) rate.delete(key);
    }
  }

  function hit(bucketKey, limit, at) {
    const bucket = rate.get(bucketKey);
    if (!bucket || at - bucket.start >= RATE_WINDOW_MS) {
      rate.set(bucketKey, { start: at, count: 1 });
      return;
    }
    bucket.count += 1;
    if (bucket.count > limit) {
      throw new ApiError('rate_limited',
        `Rate limit of ${limit} requests per minute exceeded`,
        { headers: { 'retry-after': String(Math.ceil((bucket.start + RATE_WINDOW_MS - at) / 1000)) } });
    }
  }

  function checkRate(keyId) {
    const at = Date.now();
    sweepBuckets(at);
    hit(`key:${keyId}`, perKeyLimit, at);
  }

  /**
   * The client's address.
   *
   * X-Forwarded-For is only honoured when the operator states a trusted proxy
   * is in front of this process. Trusting it by default would let any caller
   * forge an address and dodge the limit entirely.
   */
  function clientAddress(req) {
    if (trustedProxy) {
      const forwarded = req.headers['x-forwarded-for'];
      if (typeof forwarded === 'string' && forwarded.length > 0) {
        const first = forwarded.split(',')[0].trim();
        if (first) return first;
      }
    }
    return req.socket && req.socket.remoteAddress ? req.socket.remoteAddress : 'unknown';
  }

  function checkAddressRate(req) {
    const at = Date.now();
    sweepBuckets(at);
    hit(`ip:${clientAddress(req)}`, perAddressLimit, at);
  }

  async function putObject(bytes) {
    const id = await documentIdentifier(bytes);
    if (!id) throw new ApiError('internal', 'Could not compute a document identifier');
    const path = join(store.objectsDir, `${id}.pdf`);
    try {
      await readFile(path);
    } catch {
      await mkdir(store.objectsDir, { recursive: true });
      await writeFile(path, bytes);
    }
    return id;
  }

  function objectPath(id) {
    // Content ids are SHA-256 hex by construction; refusing anything else means
    // a crafted id can never escape the objects directory.
    if (!HASH.test(String(id))) throw notFound('No such document');
    return join(store.objectsDir, `${id}.pdf`);
  }

  /**
   * Ownership key for a document record.
   *
   * Object bytes are content-addressed and shared, but a *record* is per tenant:
   * two organisations that happen to hold the same file get the same hash and
   * the same bytes on disk, and neither may learn that the other uploaded it.
   * A single global map here would make the second uploader's download 404 —
   * or, worse, resolve to the first uploader's record.
   */
  const docKey = (orgId, id) => `${orgId}:${id}`;

  /** Resolve a document the caller's organisation owns, or 404. */
  function ownedDocument(id, orgId) {
    const record = store.state.documents[docKey(orgId, id)];
    if (!record) throw notFound('No such document');
    return record;
  }

  /**
   * Write the artefacts of a successful job before its success is committed.
   *
   * The job's `result.outputId` is the SHA-256 of the redacted bytes, so a
   * succeeded job that never stored those bytes hands the customer an id for a
   * download that cannot exist. Registering the hook here — rather than in the
   * entry point — means every construction path gets it, including the tests.
   *
   * A throw propagates out of the queue's executor and fails the job. That is
   * the right ranking: an honest failure beats a `succeeded` pointer to nothing.
   */
  if (queue && typeof queue.setOnComplete === 'function') {
    queue.setOnComplete(async (job, outcome) => {
      const bytes = outcome && outcome.outputBytes;
      if (!bytes || bytes.length === 0) {
        throw new ApiError('internal', 'The job reported success without producing output bytes');
      }
      const id = await putObject(bytes);
      const claimed = outcome.result && outcome.result.outputId;
      if (claimed && claimed !== id) {
        // report.documentId is defined as the SHA-256 of the output bytes; if
        // the two disagree, one of them is lying about which file this is.
        throw new ApiError('internal', 'The output identifier does not match the stored artefact');
      }
      const at = now();
      await store.mutate((state) => {
        const key = docKey(job.orgId, id);
        if (!state.documents[key]) {
          state.documents[key] = {
            id, orgId: job.orgId, bytes: bytes.length, createdAt: at, jobs: 0,
            derived: true, sourceDocumentId: job.documentId ?? null,
          };
        }
        audit.append({
          at, actorId: job.actorId, orgId: job.orgId, action: 'document.derived',
          target: id, outcome: 'success',
          meta: { jobId: job.id, bytes: bytes.length, sourceDocumentId: job.documentId ?? null },
        });
        return true;
      });
    });
  }

  /**
   * Map a metering refusal onto the HTTP vocabulary.
   *
   * assertQuota predates the HTTP layer and throws a bare Error carrying only a
   * code. Unrecognised, dispatch would demote it to 500 "internal", telling a
   * customer the server broke when in fact their quota is full — and the message
   * would be swallowed, so they would have nothing to act on.
   */
  function quotaWrapped(err) {
    if (err instanceof ApiError) return err;
    if (err && err.code && ERROR_STATUS[err.code] !== undefined) {
      return new ApiError(err.code, err.message);
    }
    return null;
  }

  // `extra` carries additional record fields — a retry's `retriedFrom` is the
  // only user today. It is a separate argument rather than part of `selection`
  // so a caller cannot smuggle a persisted field into the payload, which is the
  // half that must never reach disk.
  function enqueueRedaction(caller, documentId, selection, at, period, extra = null) {
    const record = ownedDocument(documentId, caller.org.id);
    return readFile(objectPath(documentId)).then(async (bytes) => {
      const bytesView = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      try {
        assertQuota(store.state, caller.org.id, period, 1, entitlements.includedRedactionsPerMonth);
      } catch (err) {
        throw quotaWrapped(err) || err;
      }
      const job = await queue.enqueue({
        orgId: caller.org.id,
        actorId: caller.keyRecord.id,
        kind: 'redaction',
        inputBytes: bytesView.length,
        documentId,
        ...(extra || {}),
      }, { bytes: bytesView, selection });
      record.jobs = (record.jobs || 0) + 1;
      return job;
    });
  }

  const routes = [];
  const route = (method, pattern, handler) => routes.push({ method, pattern, handler });

  // ---- health -------------------------------------------------------------
  route('GET', /^\/healthz$/, async () => ({
    body: { status: 'ok', engineVersion: version.engine, policyVersion: version.policy },
  }));

  // ---- bootstrap ----------------------------------------------------------
  route('POST', /^\/v1\/orgs$/, async (ctx) => {
    if (!allowRegistration) {
      throw new ApiError('not_implemented',
        'Self-service registration is disabled on this deployment; provision an organisation out of band');
    }
    requireFeature(FEATURES.API);
    const body = await readJSON(ctx.req);
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name || name.length > 200) throw badRequest('name is required (max 200 characters)');

    const minted = mintKey();
    const orgId = `org_${randomBytes(9).toString('base64url')}`;
    const at = now();
    const created = await store.mutate((state) => {
      if (Object.keys(state.orgs).length > 0) {
        throw new ApiError('conflict',
          'This deployment already has an organisation; self-service registration is closed');
      }
      state.orgs[orgId] = { id: orgId, name, edition: entitlements.edition, createdAt: at };
      state.keys[minted.id] = {
        id: minted.id, orgId, role: ROLE.OWNER, label: 'bootstrap',
        salt: minted.salt, hash: minted.hash, createdAt: at,
      };
      audit.append({ at, actorId: minted.id, orgId, action: 'org.created', target: orgId, outcome: 'success', meta: { name } });
      return { orgId, keyId: minted.id };
    });
    // The plaintext key exists in memory for exactly this response.
    return { status: 201, body: successEnvelope({ ...created, apiKey: minted.plaintext }) };
  });

  // ---- keys ---------------------------------------------------------------
  route('GET', /^\/v1\/keys$/, async (ctx) => {
    const caller = requireCaller(ctx.req);
    requirePermission(caller, PERMISSION.KEY_MANAGE);
    const keys = Object.values(store.state.keys)
      .filter((k) => k.orgId === caller.org.id)
      .map((k) => ({ id: k.id, role: k.role, label: k.label, createdAt: k.createdAt, revokedAt: k.revokedAt ?? null }));
    return { body: successEnvelope(keys) };
  });

  route('POST', /^\/v1\/keys$/, async (ctx) => {
    const caller = requireCaller(ctx.req);
    requirePermission(caller, PERMISSION.KEY_MANAGE);
    const body = await readJSON(ctx.req);
    const role = body.role ?? ROLE.ANALYST;
    if (!Object.values(ROLE).includes(role)) throw badRequest(`role must be one of ${Object.values(ROLE).join(', ')}`);
    // Only an owner may mint an owner, or an admin escalates by proxy.
    if (role === ROLE.OWNER && caller.keyRecord.role !== ROLE.OWNER) {
      throw forbidden('Only an owner may create another owner key');
    }
    const label = typeof body.label === 'string' ? body.label.slice(0, 200) : '';
    const minted = mintKey();
    const at = now();
    await store.mutate((state) => {
      state.keys[minted.id] = {
        id: minted.id, orgId: caller.org.id, role, label,
        salt: minted.salt, hash: minted.hash, createdAt: at,
      };
      audit.append({ at, actorId: caller.keyRecord.id, orgId: caller.org.id, action: 'key.created', target: minted.id, outcome: 'success', meta: { role, label } });
    });
    return { status: 201, body: successEnvelope({ id: minted.id, role, label, apiKey: minted.plaintext }) };
  });

  route('DELETE', /^\/v1\/keys\/([^/]+)$/, async (ctx) => {
    const caller = requireCaller(ctx.req);
    requirePermission(caller, PERMISSION.KEY_MANAGE);
    const id = ctx.params[0];
    const at = now();
    const result = await store.mutate((state) => {
      const target = state.keys[id];
      if (!target || target.orgId !== caller.org.id) return null;
      if (target.id === caller.keyRecord.id) throw badRequest('A key cannot revoke itself; use another key');
      target.revokedAt = at;
      audit.append({ at, actorId: caller.keyRecord.id, orgId: caller.org.id, action: 'key.revoked', target: id, outcome: 'success', meta: {} });
      return { revoked: true };
    });
    if (!result) throw notFound('No such key');
    return { body: successEnvelope(result) };
  });

  // ---- sessions -----------------------------------------------------------
  //
  // A browser cannot safely hold an API key: it would live in `localStorage`
  // where any injected script reads it, and it would be a long-lived credential
  // that survives the tab. A session is the credential a browser should carry —
  // short-lived, revocable, and never the key itself.
  //
  // Deliberately not a cookie. A cookie needs SameSite/CSRF handling and is
  // attached automatically by any cross-origin form post; a bearer token is
  // sent only when the caller's own code attaches it.
  //
  // The session's role is captured at mint time and may never exceed the
  // minting caller's role. Without that ceiling an analyst could mint an owner
  // session and escalate — the same hole the key route already guards.

  route('POST', /^\/v1\/sessions$/, async (ctx) => {
    const caller = requireCaller(ctx.req);
    requireFeature(FEATURES.API);
    const body = await readJSON(ctx.req);

    const role = body.role === undefined ? caller.keyRecord.role : body.role;
    if (!Object.values(ROLE).includes(role)) {
      throw badRequest(`role must be one of ${Object.values(ROLE).join(', ')}`);
    }
    // Rank order in ROLE is most-privileged first, so a lower index is more
    // authority. Asking for a role above your own is a 403 rather than a silent
    // downgrade, so a client bug is visible instead of producing a session that
    // quietly lacks the rights it was asked for.
    const rank = (value) => Object.values(ROLE).indexOf(value);
    if (rank(role) < rank(caller.keyRecord.role)) {
      throw forbidden(`A ${caller.keyRecord.role} session cannot hold the ${role} role`);
    }

    const ttlMs = Number.isFinite(body.ttlMs) && body.ttlMs > 0
      ? Math.min(body.ttlMs, SESSION_MAX_TTL_MS)
      : undefined;

    const at = now();
    const minted = mintSession({ now: () => at, ttlMs });
    await store.mutate((state) => {
      state.sessions[minted.id] = {
        id: minted.id,
        orgId: caller.org.id,
        // The key that minted this session, so an operator can answer "which
        // credential opened this door" from the record alone, and so sessions
        // minted by a compromised key can be found as a group.
        keyId: caller.keyRecord.id,
        role,
        hash: minted.hash,
        createdAt: at,
        expiresAt: minted.expiresAt,
        revokedAt: null,
      };
      audit.append({
        at, actorId: caller.keyRecord.id, orgId: caller.org.id, action: 'session.created',
        target: minted.id, outcome: 'success', meta: { role, expiresAt: minted.expiresAt },
      });
      return true;
    });

    // The plaintext exists in memory for exactly this response.
    return {
      status: 201,
      body: successEnvelope({ id: minted.id, role, expiresAt: minted.expiresAt, token: minted.plaintext }),
    };
  });

  route('GET', /^\/v1\/sessions$/, async (ctx) => {
    const caller = requireCaller(ctx.req);
    requirePermission(caller, PERMISSION.KEY_MANAGE);
    const at = now();
    const sessions = Object.values(store.state.sessions)
      .filter((s) => s.orgId === caller.org.id)
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
      .map((s) => ({
        id: s.id,
        keyId: s.keyId,
        role: s.role,
        createdAt: s.createdAt,
        expiresAt: s.expiresAt,
        revokedAt: s.revokedAt ?? null,
        // Derived, so the listing cannot call a session live after it expired.
        expired: Boolean(s.expiresAt && s.expiresAt <= at),
      }));
    return { body: successEnvelope(sessions) };
  });

  route('DELETE', /^\/v1\/sessions\/([^/]+)$/, async (ctx) => {
    const caller = requireCaller(ctx.req);
    // A caller may always end its own session; ending anyone else's needs
    // key:manage. Without the first half, signing out would require a key,
    // which defeats the reason a browser carries a session at all.
    const id = ctx.params[0];
    const isSelf = Boolean(caller.sessionRecord && caller.sessionRecord.id === id);
    if (!isSelf) requirePermission(caller, PERMISSION.KEY_MANAGE);

    const at = now();
    const result = await store.mutate((state) => {
      const target = state.sessions[id];
      if (!target || target.orgId !== caller.org.id) return null;
      if (target.revokedAt) return { revoked: false, already: true };
      target.revokedAt = at;
      audit.append({
        at, actorId: caller.keyRecord.id, orgId: caller.org.id, action: 'session.revoked',
        target: id, outcome: 'success', meta: { self: isSelf },
      });
      return { revoked: true, already: false };
    });
    if (!result) throw notFound('No such session');
    return { body: successEnvelope(result) };
  });

  // ---- documents ----------------------------------------------------------
  route('POST', /^\/v1\/documents$/, async (ctx) => {
    const caller = requireCaller(ctx.req);
    requirePermission(caller, PERMISSION.DOCUMENT_WRITE);
    requireFeature(FEATURES.API);
    checkRate(caller.keyRecord.id);

    const type = String(ctx.req.headers['content-type'] || '');
    if (type && !/^application\/pdf\b/i.test(type)) {
      throw new ApiError('unsupported_media_type', 'Upload the PDF as application/pdf');
    }
    const limit = Math.min(entitlements.maxInputBytes, DOCUMENT_LIMIT);
    const bytes = await readBody(ctx.req, limit);
    assertPdf(bytes);

    const id = await putObject(bytes);
    const at = now();
    const key = docKey(caller.org.id, id);
    await store.mutate((state) => {
      const existing = state.documents[key];
      if (existing) return false; // same bytes, same owner — nothing to record
      state.documents[key] = {
        id, orgId: caller.org.id, bytes: bytes.length, createdAt: at, jobs: 0,
      };
      recordUsage(state, caller.org.id, periodFor(at), { bytes: bytes.length });
      audit.append({ at, actorId: caller.keyRecord.id, orgId: caller.org.id, action: 'document.uploaded', target: id, outcome: 'success', meta: { bytes: bytes.length } });
      return true;
    });
    return { status: 201, body: successEnvelope({ documentId: id, bytes: bytes.length }) };
  });

  route('GET', /^\/v1\/documents\/([^/]+)$/, async (ctx) => {
    const caller = requireCaller(ctx.req);
    requirePermission(caller, PERMISSION.DOCUMENT_READ);
    const id = ctx.params[0];
    ownedDocument(id, caller.org.id);
    const bytes = await readFile(objectPath(id));
    return {
      raw: bytes,
      headers: { 'content-type': 'application/pdf', 'content-length': String(bytes.length) },
    };
  });

  route('DELETE', /^\/v1\/documents\/([^/]+)$/, async (ctx) => {
    const caller = requireCaller(ctx.req);
    requirePermission(caller, PERMISSION.DOCUMENT_WRITE);
    const id = ctx.params[0];
    if (!HASH.test(String(id))) throw notFound('No such document');
    const key = docKey(caller.org.id, id);
    const at = now();
    const result = await store.mutate((state) => {
      const record = state.documents[key];
      if (!record) return null;
      // A document with work still running or a review left open is not safe
      // to delete: the job would either fail looking for its bytes or succeed
      // and write an output nobody asked for. Refuse and name what is in the way.
      const activeJob = Object.values(state.jobs).find(
        (j) => j.orgId === caller.org.id && j.documentId === id
          && (j.status === 'queued' || j.status === 'running'),
      );
      if (activeJob) {
        throw new ApiError('conflict', `This document has an active job (${activeJob.id}); wait for it to finish`);
      }
      const openReview = Object.values(state.reviews).find(
        (r) => r.orgId === caller.org.id && r.documentId === id && r.status === 'open',
      );
      if (openReview) {
        throw new ApiError('conflict', `This document has an open review (${openReview.id}); apply or resolve it first`);
      }
      delete state.documents[key];
      audit.append({
        at, actorId: caller.keyRecord.id, orgId: caller.org.id, action: 'document.deleted',
        target: id, outcome: 'success', meta: { bytes: record.bytes, derived: Boolean(record.derived) },
      });
      // Object bytes are content-addressed and may be shared by another tenant
      // that uploaded the same file; remove the blob only when no record still
      // points at it.
      const shared = Object.values(state.documents).some((d) => d.id === id);
      return { shared };
    });
    if (!result) throw notFound('No such document');
    if (!result.shared) {
      await rm(objectPath(id), { force: true }).catch(() => {});
    }
    return { body: successEnvelope({ deleted: true, documentId: id }) };
  });

  // ---- redaction jobs -----------------------------------------------------
  route('POST', /^\/v1\/redactions$/, async (ctx) => {
    const caller = requireCaller(ctx.req);
    requirePermission(caller, PERMISSION.DOCUMENT_WRITE);
    requireFeature(FEATURES.API);
    checkRate(caller.keyRecord.id);

    const idem = ctx.req.headers['idempotency-key'];
    if (idem !== undefined && (typeof idem !== 'string' || idem.length > 200)) {
      throw badRequest('Idempotency-Key must be at most 200 characters');
    }
    if (idem) {
      const prior = store.state.idempotency[`${caller.org.id}:${idem}`];
      const job = prior ? store.state.jobs[prior] : null;
      if (job) return { body: successEnvelope(publicJob(job)) };
    }

    const body = await readJSON(ctx.req);
    const documentId = body.documentId;
    if (typeof documentId !== 'string' || !HASH.test(documentId)) {
      throw badRequest('documentId is required and must be the id returned by POST /v1/documents');
    }
    ownedDocument(documentId, caller.org.id);
    const selection = parseSelection(body);
    const at = now();
    const period = periodFor(at);

    const job = await enqueueRedaction(caller, documentId, selection, at, period);
    await store.mutate((state) => {
      if (idem) state.idempotency[`${caller.org.id}:${idem}`] = job.id;
      recordUsage(state, caller.org.id, period, { documents: 1 });
      audit.append({
        at, actorId: caller.keyRecord.id, orgId: caller.org.id, action: 'redaction.enqueued',
        target: job.id, outcome: 'success',
        meta: { documentId, terms: selection.terms.length, patterns: selection.patterns.length, rects: selection.rects.length },
      });
      return true;
    });
    return { status: 202, body: successEnvelope(publicJob(store.state.jobs[job.id])) };
  });

  route('GET', /^\/v1\/jobs$/, async (ctx) => {
    const caller = requireCaller(ctx.req);
    requirePermission(caller, PERMISSION.DOCUMENT_READ);
    const limit = Math.min(Math.max(Number(ctx.url.searchParams.get('limit')) || 50, 1), 200);
    const status = ctx.url.searchParams.get('status');
    const mine = Object.values(store.state.jobs)
      .filter((j) => j.orgId === caller.org.id && (!status || j.status === status))
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
    return {
      body: successEnvelope(mine.slice(0, limit).map(publicJob), { total: mine.length, limit }),
    };
  });

  route('GET', /^\/v1\/jobs\/([^/]+)$/, async (ctx) => {
    const caller = requireCaller(ctx.req);
    requirePermission(caller, PERMISSION.DOCUMENT_READ);
    const job = queue.get(ctx.params[0], caller.org.id);
    if (!job) throw notFound('No such job');
    return { body: successEnvelope(publicJob(job)) };
  });

  route('GET', /^\/v1\/jobs\/([^/]+)\/report$/, async (ctx) => {
    const caller = requireCaller(ctx.req);
    requirePermission(caller, PERMISSION.REPORT_READ);
    const job = queue.get(ctx.params[0], caller.org.id);
    if (!job) throw notFound('No such job');
    if (!job.report) throw notFound('This job has no report yet');
    if (ctx.url.searchParams.get('format') === 'text') {
      return { raw: Buffer.from(renderReportText(job.report) + '\n', 'utf8'), headers: { 'content-type': 'text/plain; charset=utf-8' } };
    }
    return { body: successEnvelope(job.report) };
  });

  // ---- discovery ----------------------------------------------------------
  route('POST', /^\/v1\/discoveries$/, async (ctx) => {
    const caller = requireCaller(ctx.req);
    requirePermission(caller, PERMISSION.DOCUMENT_WRITE);
    requireFeature(FEATURES.PII_DISCOVERY);
    checkRate(caller.keyRecord.id);

    const body = await readJSON(ctx.req);
    const documentId = body.documentId;
    if (typeof documentId !== 'string' || !HASH.test(documentId)) {
      throw badRequest('documentId is required');
    }
    ownedDocument(documentId, caller.org.id);
    if (body.types !== undefined && !Array.isArray(body.types)) throw badRequest('types must be an array');

    const bytes = await readFile(objectPath(documentId));
    const view = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const at = now();
    const found = await runDiscovery(view, { types: body.types });
    await store.mutate((state) => {
      audit.append({
        at, actorId: caller.keyRecord.id, orgId: caller.org.id, action: 'discovery.run',
        target: documentId, outcome: 'success', meta: { findings: found.findings.length },
      });
      return true;
    });
    return { body: successEnvelope(found) };
  });

  // ---- review workflow ----------------------------------------------------
  //
  // Discover → Review → Apply → Verify, with the reviewer in the middle.
  //
  // A review is a durable record of what a human decided, not a second copy of
  // the document's secrets. It stores offsets, detector type, rule confidence
  // and a masked preview — never the literal value. `POST /apply` re-runs
  // discovery over the same content-addressed bytes and resolves each accepted
  // offset back to a literal in memory, refusing if any candidate no longer
  // matches. That is the strongest property available here: the literals exist
  // only inside the process, and only for the duration of the job.

  function reviewId() {
    return `rev_${randomBytes(12).toString('base64url')}`;
  }

  function ownedReview(id, orgId) {
    const review = store.state.reviews[id];
    if (!review || review.orgId !== orgId) throw notFound('No such review');
    return review;
  }

  function requireReviewFeature(caller) {
    requirePermission(caller, PERMISSION.DOCUMENT_WRITE);
    requireFeature(FEATURES.REVIEW_WORKFLOW);
  }

  route('POST', /^\/v1\/reviews$/, async (ctx) => {
    const caller = requireCaller(ctx.req);
    requireReviewFeature(caller);
    checkRate(caller.keyRecord.id);

    const body = await readJSON(ctx.req);
    const documentId = body.documentId;
    if (typeof documentId !== 'string' || !HASH.test(documentId)) {
      throw badRequest('documentId is required and must be the id returned by POST /v1/documents');
    }
    ownedDocument(documentId, caller.org.id);
    if (body.types !== undefined && !Array.isArray(body.types)) throw badRequest('types must be an array');

    const bytes = await readFile(objectPath(documentId));
    const view = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const found = await runDiscovery(view, { types: body.types });

    const at = now();
    const id = reviewId();
    const review = {
      id,
      orgId: caller.org.id,
      documentId,
      status: 'open',
      types: body.types ?? null,
      createdAt: at,
      updatedAt: at,
      appliedJobId: null,
      appliedAt: null,
      // Assignment is empty at creation. A review that is nobody's job is a
      // review that can sit unrecorded, so the queue is what makes the
      // difference between "unassigned" and "assigned" visible.
      assignedTo: null,
      assignedBy: null,
      assignedAt: null,
      candidates: found.findings.map((f, i) => ({
        id: `c${i}`,
        type: f.type,
        confidence: f.confidence,
        reason: f.reason,
        preview: f.preview,
        start: f.start,
        end: f.end,
        decision: 'pending',
        decidedBy: null,
        decidedAt: null,
      })),
    };

    await store.mutate((state) => {
      state.reviews[id] = review;
      audit.append({
        at, actorId: caller.keyRecord.id, orgId: caller.org.id, action: 'review.created',
        target: id, outcome: 'success',
        meta: { documentId, candidates: review.candidates.length },
      });
      return true;
    });

    return { status: 201, body: successEnvelope(publicReview(review)) };
  });

  route('GET', /^\/v1\/reviews$/, async (ctx) => {
    const caller = requireCaller(ctx.req);
    requirePermission(caller, PERMISSION.DOCUMENT_READ);
    requireFeature(FEATURES.REVIEW_WORKFLOW);
    const limit = Math.min(Math.max(Number(ctx.url.searchParams.get('limit')) || 50, 1), 200);
    const status = ctx.url.searchParams.get('status');
    // The queue is the point of assignment: without a filter it is a list, and
    // a reviewer still has to read every row to find their own work. `mine=1`
    // is the shortcut the UI uses; `assignedTo=<id>` exists so a lead can look
    // at one reviewer's load, and `unassigned=1` for work nobody owns yet.
    const assignedTo = ctx.url.searchParams.get('assignedTo');
    const unassigned = ctx.url.searchParams.get('unassigned') === '1';
    const mine = ctx.url.searchParams.get('mine') === '1';

    const rows = Object.values(store.state.reviews)
      .filter((r) => r.orgId === caller.org.id && (!status || r.status === status))
      .filter((r) => {
        if (unassigned) return !r.assignedTo;
        const who = mine ? caller.keyRecord.id : assignedTo;
        return !who || r.assignedTo === who;
      })
      // The queue is ordered oldest-first, unlike the browse list. Work that
      // has waited longest is the work that most needs doing.
      .sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1));

    return {
      body: successEnvelope(rows.slice(0, limit).map((r) => ({
        id: r.id, documentId: r.documentId, status: r.status,
        createdAt: r.createdAt, updatedAt: r.updatedAt, appliedJobId: r.appliedJobId ?? null,
        assignedTo: r.assignedTo ?? null,
        assignedAt: r.assignedAt ?? null,
        pending: r.candidates.filter((c) => c.decision === 'pending').length,
        total: r.candidates.length,
      })), { total: rows.length, limit }),
    };
  });

  route('GET', /^\/v1\/reviews\/([^/]+)$/, async (ctx) => {
    const caller = requireCaller(ctx.req);
    requirePermission(caller, PERMISSION.DOCUMENT_READ);
    requireFeature(FEATURES.REVIEW_WORKFLOW);
    return { body: successEnvelope(publicReview(ownedReview(ctx.params[0], caller.org.id))) };
  });

  route('POST', /^\/v1\/reviews\/([^/]+)\/decisions$/, async (ctx) => {
    const caller = requireCaller(ctx.req);
    requireReviewFeature(caller);

    const review = ownedReview(ctx.params[0], caller.org.id);
    if (review.status !== 'open') {
      throw new ApiError('conflict', `This review is ${review.status}; decisions are closed`);
    }

    const body = await readJSON(ctx.req);
    if (!Array.isArray(body.decisions) || body.decisions.length === 0) {
      throw badRequest('decisions must be a non-empty array');
    }

    const at = now();
    const applied = await store.mutate((state) => {
      const target = state.reviews[review.id];
      if (!target || target.status !== 'open') {
        throw new ApiError('conflict', 'This review is no longer open');
      }
      let changed = 0;
      for (const d of body.decisions) {
        if (!d || typeof d !== 'object') throw badRequest('each decision must be an object');
        if (typeof d.candidateId !== 'string') throw badRequest('each decision needs a candidateId');
        if (d.decision !== 'accepted' && d.decision !== 'rejected' && d.decision !== 'pending') {
          throw badRequest('decision must be accepted, rejected or pending');
        }
        const candidate = target.candidates.find((c) => c.id === d.candidateId);
        // A bad candidate id is a client bug, not a 404 for the whole review:
        // the review exists and the caller owns it.
        if (!candidate) throw badRequest(`no candidate ${JSON.stringify(d.candidateId)} in this review`);
        if (candidate.decision !== d.decision) {
          candidate.decision = d.decision;
          // Attribute the decision to the key that made it, and stamp when.
          // `actorId` already records this in the audit chain, but the audit is
          // a log: answering "who rejected this candidate" meant scanning it.
          // Storing it on the candidate makes the review self-describing.
          // Reverting a decision to pending clears the attribution rather than
          // leaving it claiming a decision nobody currently stands behind.
          candidate.decidedBy = d.decision === 'pending' ? null : caller.keyRecord.id;
          candidate.decidedAt = d.decision === 'pending' ? null : at;
          changed++;
        }
      }
      target.updatedAt = at;
      audit.append({
        at, actorId: caller.keyRecord.id, orgId: caller.org.id, action: 'review.decided',
        target: target.id, outcome: 'success', meta: { changed, decisions: body.decisions.length },
      });
      return target;
    });

    return { body: successEnvelope(publicReview(applied)) };
  });

  // ---- reviewer assignment ------------------------------------------------
  //
  // The review record used to answer "what was decided" but not "who was
  // asked". Those are different facts, and the second is the one that makes a
  // review a piece of work rather than a note. Assignment is to an API key id
  // because a key is the only identity in this system that can authenticate:
  // an assignment to a free-text name could never be checked against anything,
  // and a queue built on it would be a queue nobody is accountable for.
  //
  // Unassigning is a real operation, not a deletion: a review that was taken
  // off someone's desk and put back in the pool has a different history from
  // one that was never handed out, and the audit records which happened.

  function assignableKey(id, orgId) {
    const key = store.state.keys[id];
    // A key from another tenant is a 400, not a 404. The caller controls the
    // body, so there is nothing to conceal here — and a 404 would suggest the
    // review is missing when what is missing is the assignee.
    if (!key || key.orgId !== orgId) {
      throw badRequest('assignedTo must be the id of an API key in this organisation');
    }
    if (key.revokedAt) {
      throw badRequest('that key is revoked; assign to a live key or leave the review unassigned');
    }
    return key;
  }

  route('POST', /^\/v1\/reviews\/([^/]+)\/assign$/, async (ctx) => {
    const caller = requireCaller(ctx.req);
    requireReviewFeature(caller);

    const review = ownedReview(ctx.params[0], caller.org.id);
    if (review.status !== 'open') {
      throw new ApiError('conflict', `This review is ${review.status}; it can no longer be assigned`);
    }

    const body = await readJSON(ctx.req);
    if (!Object.prototype.hasOwnProperty.call(body, 'assignedTo')) {
      throw badRequest('assignedTo is required; send null to return the review to the unassigned queue');
    }
    // `null` is unassign; a string is a key id. Anything else is a client bug
    // worth naming rather than coercing.
    if (body.assignedTo !== null && typeof body.assignedTo !== 'string') {
      throw badRequest('assignedTo must be an API key id or null');
    }
    if (body.assignedTo !== null) assignableKey(body.assignedTo, caller.org.id);

    const at = now();
    const updated = await store.mutate((state) => {
      const target = state.reviews[review.id];
      if (!target) throw notFound('No such review');
      if (target.status !== 'open') {
        throw new ApiError('conflict', 'This review is no longer open');
      }
      const previous = target.assignedTo ?? null;
      target.assignedTo = body.assignedTo;
      target.assignedBy = body.assignedTo === null ? null : caller.keyRecord.id;
      target.assignedAt = body.assignedTo === null ? null : at;
      target.updatedAt = at;
      audit.append({
        at, actorId: caller.keyRecord.id, orgId: caller.org.id, action: 'review.assigned',
        target: target.id, outcome: 'success',
        // The assignee is a key id, which is not secret — it appears in
        // GET /v1/keys and in every audit entry as actorId. The review's
        // content is not touched here at all.
        meta: { assignedTo: body.assignedTo, previous },
      });
      return target;
    });

    return { body: successEnvelope(publicReview(updated)) };
  });

  // ---- reviewer comments --------------------------------------------------
  //
  // A review recorded offsets and decisions; it had nowhere to put the reason.
  // "Why was this one rejected" lived outside the product, in chat, where it
  // stopped existing the moment the review was applied.
  //
  // Comment bodies are operator-authored free text, stored and returned
  // verbatim. They are deliberately NOT scanned for the document's values: a
  // scanner would have to hold the literals to compare against, and could only
  // ever catch values it already knows. The honest consequence is stated in the
  // docs and in the audit rule below — a reviewer who pastes a secret into a
  // comment has written it into the review record. The audit stores the comment
  // id, the candidate it attaches to and a character count, never the prose.

  function commentId() {
    return `cmt_${randomBytes(9).toString('base64url')}`;
  }

  function publicComment(m) {
    return {
      id: m.id,
      candidateId: m.candidateId ?? null,
      body: m.body,
      authorId: m.authorId,
      createdAt: m.createdAt,
    };
  }

  route('POST', /^\/v1\/reviews\/([^/]+)\/comments$/, async (ctx) => {
    const caller = requireCaller(ctx.req);
    requireReviewFeature(caller);

    const review = ownedReview(ctx.params[0], caller.org.id);
    if (review.status !== 'open') {
      throw new ApiError('conflict', `This review is ${review.status}; comments are closed`);
    }

    const body = await readJSON(ctx.req);
    if (typeof body.body !== 'string' || body.body.trim() === '') {
      throw badRequest('body is required and must be a non-empty string');
    }
    if (body.body.length > COMMENT_LIMIT) {
      throw badRequest(`a comment is limited to ${COMMENT_LIMIT} characters`);
    }
    if (body.candidateId !== undefined && body.candidateId !== null) {
      if (typeof body.candidateId !== 'string') throw badRequest('candidateId must be a string');
      // A comment pinned to a candidate that does not exist would be invisible
      // in the candidate view and unfindable later; refuse it by name.
      if (!review.candidates.some((c) => c.id === body.candidateId)) {
        throw badRequest(`no candidate ${JSON.stringify(body.candidateId)} in this review`);
      }
    }

    const at = now();
    const comment = {
      id: commentId(),
      candidateId: body.candidateId ?? null,
      body: body.body,
      authorId: caller.keyRecord.id,
      createdAt: at,
    };

    const updated = await store.mutate((state) => {
      const target = state.reviews[review.id];
      if (!target) throw notFound('No such review');
      if (target.status !== 'open') {
        throw new ApiError('conflict', 'This review is no longer open');
      }
      if (!Array.isArray(target.comments)) target.comments = [];
      target.comments.push(comment);
      target.updatedAt = at;
      audit.append({
        at, actorId: caller.keyRecord.id, orgId: caller.org.id, action: 'review.commented',
        target: target.id, outcome: 'success',
        meta: {
          commentId: comment.id,
          candidateId: comment.candidateId,
          characters: comment.body.length,
        },
      });
      return target;
    });

    return { status: 201, body: successEnvelope(publicReview(updated)) };
  });

  route('GET', /^\/v1\/reviews\/([^/]+)\/comments$/, async (ctx) => {
    const caller = requireCaller(ctx.req);
    requirePermission(caller, PERMISSION.DOCUMENT_READ);
    requireFeature(FEATURES.REVIEW_WORKFLOW);
    const review = ownedReview(ctx.params[0], caller.org.id);
    return { body: successEnvelope((review.comments ?? []).map(publicComment)) };
  });

  route('DELETE', /^\/v1\/reviews\/([^/]+)\/comments\/([^/]+)$/, async (ctx) => {
    const caller = requireCaller(ctx.req);
    requireReviewFeature(caller);

    const review = ownedReview(ctx.params[0], caller.org.id);
    if (review.status !== 'open') {
      throw new ApiError('conflict', `This review is ${review.status}; comments are closed`);
    }

    const id = ctx.params[1];
    const at = now();
    const result = await store.mutate((state) => {
      const target = state.reviews[review.id];
      if (!target || target.status !== 'open') {
        throw new ApiError('conflict', 'This review is no longer open');
      }
      const list = Array.isArray(target.comments) ? target.comments : [];
      const index = list.findIndex((m) => m.id === id);
      // A comment is its author's words. An owner deleting someone else's note
      // would rewrite the record of what that reviewer said, so deletion is
      // restricted to the author — and a comment that is not yours is reported
      // exactly like one that does not exist, so the API never confirms it.
      if (index === -1 || list[index].authorId !== caller.keyRecord.id) return null;
      list.splice(index, 1);
      target.updatedAt = at;
      audit.append({
        at, actorId: caller.keyRecord.id, orgId: caller.org.id, action: 'review.comment_deleted',
        target: target.id, outcome: 'success', meta: { commentId: id },
      });
      return { deleted: true };
    });
    if (!result) throw notFound('No such comment');
    return { body: successEnvelope(result) };
  });

  // ---- bulk decisions -----------------------------------------------------
  //
  // One document can carry dozens of candidates, and approving them one click
  // at a time is exactly where a reviewer stops reading and starts clicking.
  // A bulk call is therefore required to state what it selects — detector
  // types, a confidence band, or explicit candidate ids. There is no implicit
  // "everything": an empty body must never approve a page of findings.
  //
  // The selector is honoured twice: once to answer the request, and once inside
  // the mutation, because the review can change between the read and the write
  // and a filter that matched an older snapshot must not decide a candidate a
  // human has since touched.

  route('POST', /^\/v1\/reviews\/([^/]+)\/decisions\/bulk$/, async (ctx) => {
    const caller = requireCaller(ctx.req);
    requireReviewFeature(caller);

    const review = ownedReview(ctx.params[0], caller.org.id);
    if (review.status !== 'open') {
      throw new ApiError('conflict', `This review is ${review.status}; decisions are closed`);
    }

    const body = await readJSON(ctx.req);
    if (body.decision !== 'accepted' && body.decision !== 'rejected' && body.decision !== 'pending') {
      throw badRequest('decision must be accepted, rejected or pending');
    }

    const types = body.types === undefined ? null : body.types;
    if (types !== null && (!Array.isArray(types) || types.some((t) => typeof t !== 'string'))) {
      throw badRequest('types must be an array of detector type strings');
    }
    if (body.confidence !== undefined && body.confidence !== 'high' && body.confidence !== 'medium') {
      throw badRequest('confidence must be high or medium');
    }
    const ids = body.candidateIds === undefined ? null : body.candidateIds;
    if (ids !== null && (!Array.isArray(ids) || ids.some((i) => typeof i !== 'string'))) {
      throw badRequest('candidateIds must be an array of candidate ids');
    }
    // Bulk decisions default to pending-only: re-deciding work another reviewer
    // already signed off is the one thing a bulk call must not do silently.
    const onlyPending = body.onlyPending !== false;

    if (ids === null && types === null && body.confidence === undefined) {
      throw badRequest('a bulk decision needs a selector: types, confidence or candidateIds');
    }
    if (ids) {
      for (const id of ids) {
        if (!review.candidates.some((c) => c.id === id)) {
          throw badRequest(`no candidate ${JSON.stringify(id)} in this review`);
        }
      }
    }

    const matches = (candidate) => {
      if (onlyPending && candidate.decision !== 'pending') return false;
      if (types && !types.includes(candidate.type)) return false;
      if (body.confidence !== undefined && candidate.confidence !== body.confidence) return false;
      if (ids && !ids.includes(candidate.id)) return false;
      return true;
    };

    if (!review.candidates.some(matches)) {
      // A bulk call that decides nothing is a client bug, and reporting it as
      // success would let a caller believe findings were handled when they were
      // not — the exact failure mode this endpoint exists to avoid.
      throw badRequest('the selector matched no candidates that are still pending');
    }

    const at = now();
    const updated = await store.mutate((state) => {
      const target = state.reviews[review.id];
      if (!target || target.status !== 'open') {
        throw new ApiError('conflict', 'This review is no longer open');
      }
      let changed = 0;
      let matched = 0;
      for (const candidate of target.candidates) {
        if (!matches(candidate)) continue;
        matched++;
        if (candidate.decision !== body.decision) {
          candidate.decision = body.decision;
          // Same attribution rule as a single decision: the key that made the
          // call is recorded on each candidate it touched, and a revert to
          // pending clears it rather than leaving a claim nobody stands behind.
          candidate.decidedBy = body.decision === 'pending' ? null : caller.keyRecord.id;
          candidate.decidedAt = body.decision === 'pending' ? null : at;
          changed++;
        }
      }
      target.updatedAt = at;
      audit.append({
        at, actorId: caller.keyRecord.id, orgId: caller.org.id, action: 'review.bulk_decided',
        target: target.id, outcome: 'success',
        meta: {
          decision: body.decision,
          matched,
          changed,
          selector: {
            types: types ?? undefined,
            confidence: body.confidence,
            candidateIds: ids ? ids.length : undefined,
            onlyPending,
          },
        },
      });
      return target;
    });

    return { body: successEnvelope(publicReview(updated)) };
  });

  route('POST', /^\/v1\/reviews\/([^/]+)\/apply$/, async (ctx) => {
    const caller = requireCaller(ctx.req);
    requireReviewFeature(caller);
    checkRate(caller.keyRecord.id);

    const review = ownedReview(ctx.params[0], caller.org.id);
    if (review.status !== 'open') {
      throw new ApiError('conflict', `This review is ${review.status} and cannot be applied again`);
    }

    const accepted = review.candidates.filter((c) => c.decision === 'accepted');
    if (accepted.length === 0) {
      throw badRequest('nothing accepted: mark at least one candidate accepted before applying');
    }

    const bytes = await readFile(objectPath(review.documentId));
    const view = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const { terms, missing } = await literalsForFindings(view, { types: review.types }, accepted);
    if (missing.length > 0) {
      // Refuse rather than redact a nearby string. A candidate that does not
      // resolve means the stored offsets no longer describe this document, and
      // guessing at the replacement would delete text no human approved.
      await store.mutate((state) => {
        audit.append({
          at: now(), actorId: caller.keyRecord.id, orgId: caller.org.id, action: 'review.apply',
          target: review.id, outcome: 'failure',
          meta: { reason: 'candidates_unresolved', missing: missing.length },
        });
        return true;
      });
      throw new ApiError('conflict',
        'The document no longer matches this review; no output was produced. Re-run discovery.');
    }

    const at = now();
    const period = periodFor(at);
    const job = await enqueueRedaction(caller, review.documentId,
      { terms, patterns: [], rects: [], caseSensitive: true, pdfjs: true }, at, period);

    await store.mutate((state) => {
      const target = state.reviews[review.id];
      if (target) {
        target.status = 'applied';
        target.appliedJobId = job.id;
        target.appliedAt = at;
        target.updatedAt = at;
      }
      recordUsage(state, caller.org.id, period, { documents: 1 });
      audit.append({
        at, actorId: caller.keyRecord.id, orgId: caller.org.id, action: 'review.apply',
        target: review.id, outcome: 'success',
        meta: { jobId: job.id, documentId: review.documentId, terms: terms.length },
      });
      return true;
    });

    return { status: 202, body: successEnvelope({ review: publicReview(store.state.reviews[review.id]), job: publicJob(store.state.jobs[job.id]) }) };
  });

  // ---- batch redaction ----------------------------------------------------
  //
  // `GET /v1/capabilities` advertises `batchMaxFiles` on Enterprise, and until
  // this route existed that number described nothing: every endpoint took one
  // document. config/editions.mjs states the rule — a customer who believes
  // batch processing is on and receives one-at-a-time output has been misled by
  // omission — so the capability and the endpoint are kept in the same build.
  //
  // The contract is deliberately all-or-nothing. Every document id is resolved
  // for this tenant and the whole quota is checked BEFORE a single job is
  // enqueued. A batch that enqueued three of five jobs and then refused would
  // bill for work nobody asked to run alone, and would tell the caller which
  // id in a foreign workspace does not exist.

  function batchId() {
    return `bat_${randomBytes(12).toString('base64url')}`;
  }

  function ownedBatch(id, orgId) {
    const batch = store.state.batches[id];
    if (!batch || batch.orgId !== orgId) throw notFound('No such batch');
    return batch;
  }

  /** Batch shape safe to return: job statuses, never the selection. */
  function publicBatch(batch) {
    const jobs = batch.jobIds
      .map((id) => store.state.jobs[id])
      .filter(Boolean)
      .map(publicJob);
    return {
      id: batch.id,
      // Derived, never stored. `batch.status` was never written at all: both
      // routes computed the status separately and spread it over this field,
      // which worked only because they both remembered to. Deriving it here
      // means the cancel and retry paths cannot reintroduce the hole.
      status: batchStatus(batch.jobIds),
      createdAt: batch.createdAt,
      updatedAt: batch.updatedAt,
      counts: {
        total: batch.jobIds.length,
        succeeded: jobs.filter((j) => j.status === 'succeeded').length,
        failed: jobs.filter((j) => j.status === 'failed').length,
        refused: jobs.filter((j) => j.status === 'refused').length,
        pending: jobs.filter((j) => j.status === 'queued' || j.status === 'running').length,
      },
      jobs,
    };
  }

  /**
   * Derive a batch's status from its children rather than storing it twice.
   * A stored status can drift from the jobs it describes; a computed one
   * cannot.
   *
   * `cancelled` is separate from `partial` on purpose: a batch whose every job
   * was withdrawn before starting contains no failure, and reporting it as a
   * partial success would describe work that never ran as work that went wrong.
   */
  function batchStatus(jobIds) {
    const jobs = jobIds.map((id) => store.state.jobs[id]).filter(Boolean);
    if (jobs.length === 0) return 'empty';
    if (jobs.some((j) => j.status === 'queued' || j.status === 'running')) return 'running';
    const refused = jobs.filter((j) => j.status === 'refused').length;
    if (refused === jobs.length) return 'cancelled';
    if (jobs.some((j) => j.status === 'failed' || j.status === 'refused')) return 'partial';
    return 'complete';
  }

  route('POST', /^\/v1\/batches$/, async (ctx) => {
    const caller = requireCaller(ctx.req);
    requirePermission(caller, PERMISSION.DOCUMENT_WRITE);
    requireFeature(FEATURES.BATCH);
    checkRate(caller.keyRecord.id);

    const body = await readJSON(ctx.req);
    if (!Array.isArray(body.documentIds)) {
      throw badRequest('documentIds must be an array of document ids');
    }
    if (body.documentIds.length === 0) {
      throw badRequest('documentIds must contain at least one document id');
    }
    if (body.documentIds.length > entitlements.batchMaxFiles) {
      throw badRequest(
        `This edition accepts at most ${entitlements.batchMaxFiles} documents per batch; `
        + `the request contained ${body.documentIds.length}`,
      );
    }
    for (const id of body.documentIds) {
      if (typeof id !== 'string' || !HASH.test(id)) {
        throw badRequest('every documentId must be the id returned by POST /v1/documents');
      }
    }

    const selection = parseSelection(body);

    // Resolve every id for this tenant first. A miss is a 404 that names no id
    // and no index, and it aborts before any job exists.
    for (const id of body.documentIds) ownedDocument(id, caller.org.id);

    // Check the whole batch's quota up front. assertQuota already refuses
    // batch-of-N against one remaining slot as a unit; doing it here means a
    // quota refusal also leaves no partial batch behind.
    const at = now();
    const period = periodFor(at);
    try {
      assertQuota(store.state, caller.org.id, period, body.documentIds.length,
        entitlements.includedRedactionsPerMonth);
    } catch (err) {
      throw quotaWrapped(err) || err;
    }

    const jobs = [];
    for (const documentId of body.documentIds) {
      jobs.push(await enqueueRedaction(caller, documentId, selection, at, period));
    }

    const id = batchId();
    const batch = {
      id,
      orgId: caller.org.id,
      createdAt: at,
      updatedAt: at,
      jobIds: jobs.map((j) => j.id),
    };

    await store.mutate((state) => {
      state.batches[id] = batch;
      recordUsage(state, caller.org.id, period, { documents: jobs.length });
      audit.append({
        at, actorId: caller.keyRecord.id, orgId: caller.org.id, action: 'batch.enqueued',
        target: id, outcome: 'success',
        meta: {
          documents: jobs.length,
          terms: selection.terms.length,
          patterns: selection.patterns.length,
          rects: selection.rects.length,
        },
      });
      return true;
    });

    return {
      status: 202,
      body: successEnvelope({ ...publicBatch(store.state.batches[id]), status: batchStatus(batch.jobIds) }),
    };
  });

  route('GET', /^\/v1\/batches\/([^/]+)$/, async (ctx) => {
    const caller = requireCaller(ctx.req);
    requirePermission(caller, PERMISSION.DOCUMENT_READ);
    requireFeature(FEATURES.BATCH);
    const batch = ownedBatch(ctx.params[0], caller.org.id);
    return {
      body: successEnvelope({ ...publicBatch(batch), status: batchStatus(batch.jobIds) }),
    };
  });

  // ---- batch cancel / retry / report --------------------------------------
  //
  // Cancellation is deliberately partial. Only a job that has not started can
  // be withdrawn: a running redaction holds the workspace and half-rewritten
  // streams, and reporting it as stopped would be a false statement about what
  // happened to that document. The response names how many jobs were cancelled,
  // how many were already running, and how many had finished, rather than
  // claiming the whole batch stopped.

  route('POST', /^\/v1\/batches\/([^/]+)\/cancel$/, async (ctx) => {
    const caller = requireCaller(ctx.req);
    requirePermission(caller, PERMISSION.DOCUMENT_WRITE);
    requireFeature(FEATURES.BATCH);
    checkRate(caller.keyRecord.id);
    const batch = ownedBatch(ctx.params[0], caller.org.id);

    const cancelled = [];
    const running = [];
    const unsettled = [];
    for (const id of batch.jobIds) {
      const outcome = await queue.cancel(id);
      if (outcome.cancelled) cancelled.push(id);
      else if (outcome.reason === 'running') running.push(id);
      else unsettled.push(id);
    }

    if (cancelled.length === 0) {
      // Nothing could be withdrawn. A batch that is entirely running is not an
      // error the caller caused, but it is not a success either: say which it is.
      if (running.length > 0) {
        throw new ApiError('conflict',
          `${running.length} job(s) are already running and cannot be cancelled; `
          + 'each is bounded by the deployment\'s job timeout');
      }
      throw new ApiError('conflict', 'Every job in this batch has already finished');
    }

    const at = now();
    await store.mutate((state) => {
      const b = state.batches[batch.id];
      if (b) b.updatedAt = at;
      audit.append({
        at, actorId: caller.keyRecord.id, orgId: caller.org.id, action: 'batch.cancelled',
        target: batch.id, outcome: 'success',
        meta: { cancelled: cancelled.length, running: running.length, settled: unsettled.length },
      });
      return true;
    });

    return {
      body: successEnvelope({
        ...publicBatch(store.state.batches[batch.id]),
        cancelled: cancelled.length,
        running: running.length,
        alreadySettled: unsettled.length,
      }),
    };
  });

  // A retry cannot reuse the original selection: selections are never written to
  // disk (a selection is the answer key for the document it unlocks), so by the
  // time a job has settled the payload is gone. The caller therefore supplies
  // the selection again. Silently retrying with a guessed or empty selection
  // would redact the wrong thing and report it clean.
  route('POST', /^\/v1\/batches\/([^/]+)\/retry$/, async (ctx) => {
    const caller = requireCaller(ctx.req);
    requirePermission(caller, PERMISSION.DOCUMENT_WRITE);
    requireFeature(FEATURES.BATCH);
    checkRate(caller.keyRecord.id);
    const batch = ownedBatch(ctx.params[0], caller.org.id);

    const body = await readJSON(ctx.req);
    const selection = parseSelection(body);

    const retryable = batch.jobIds
      .map((id) => store.state.jobs[id])
      .filter((job) => job && (job.status === 'failed' || job.status === 'refused'));
    if (retryable.length === 0) {
      throw new ApiError('conflict', 'This batch has no failed or cancelled jobs to retry');
    }

    // Same all-or-nothing contract as creation: resolve every document and
    // check the whole quota before the first job is enqueued, so a refusal
    // leaves no partial work behind.
    for (const job of retryable) ownedDocument(job.documentId, caller.org.id);
    const at = now();
    const period = periodFor(at);
    try {
      assertQuota(store.state, caller.org.id, period, retryable.length,
        entitlements.includedRedactionsPerMonth);
    } catch (err) {
      throw quotaWrapped(err) || err;
    }

    const created = [];
    for (const job of retryable) {
      // The replacement records which attempt it supersedes, so a report reader
      // can follow one document's attempts without the failed job having to stay
      // in jobIds (which would pin the batch at `partial` forever).
      created.push(await enqueueRedaction(
        caller, job.documentId, selection, at, period, { retriedFrom: job.id },
      ));
    }

    const superseded = retryable.map((job) => job.id);
    await store.mutate((state) => {
      const b = state.batches[batch.id];
      if (b) {
        // Supersede rather than append. A batch's status is derived from its
        // jobIds, so leaving a failed attempt in that list would pin the batch
        // at `partial` forever no matter how the retry turned out — and a second
        // retry would re-enqueue the same failed jobs again. The originals move
        // to a history list, which keeps the batch accounting for every document
        // it was ever given instead of quietly forgetting the attempts.
        b.jobIds = [
          ...b.jobIds.filter((id) => !superseded.includes(id)),
          ...created.map((j) => j.id),
        ];
        b.supersededJobIds = [...(b.supersededJobIds ?? []), ...superseded];
        b.updatedAt = at;
      }
      recordUsage(state, caller.org.id, period, { documents: created.length });
      audit.append({
        at, actorId: caller.keyRecord.id, orgId: caller.org.id, action: 'batch.retried',
        target: batch.id, outcome: 'success',
        meta: {
          retried: created.length,
          terms: selection.terms.length,
          patterns: selection.patterns.length,
          rects: selection.rects.length,
        },
      });
      return true;
    });

    return {
      status: 202,
      body: successEnvelope({ ...publicBatch(store.state.batches[batch.id]), retried: created.length }),
    };
  });

  /**
   * A per-batch report bundle: one manifest describing every job, suitable for
   * attaching to a hand-off or a compliance record.
   *
   * A single JSON document rather than an archive. Compressing per-document
   * reports into a container would mean adding a zip writer — a dependency
   * sitting next to confidential bytes — for no audit value the manifest does
   * not already carry. The manifest holds ids, statuses, verdicts, check
   * outcomes and counts; it never holds a selection, a matched value or any
   * document content.
   */
  route('GET', /^\/v1\/batches\/([^/]+)\/report$/, async (ctx) => {
    const caller = requireCaller(ctx.req);
    requirePermission(caller, PERMISSION.DOCUMENT_READ);
    requireFeature(FEATURES.BATCH);
    const batch = ownedBatch(ctx.params[0], caller.org.id);
    const jobs = batch.jobIds.map((id) => store.state.jobs[id]).filter(Boolean);

    const manifest = {
      batch: {
        id: batch.id,
        status: batchStatus(batch.jobIds),
        createdAt: batch.createdAt,
        updatedAt: batch.updatedAt,
      },
      generatedAt: now(),
      engineVersion: version.engine,
      policyVersion: version.policy,
      counts: publicBatch(batch).counts,
      documents: jobs.map((job) => ({
        jobId: job.id,
        documentId: job.documentId ?? null,
        status: job.status,
        createdAt: job.createdAt,
        startedAt: job.startedAt ?? null,
        finishedAt: job.finishedAt ?? null,
        retriedFrom: job.retriedFrom ?? null,
        verificationStatus: job.report ? job.report.status : null,
        outputDocumentId: job.report ? job.report.documentId : null,
        checks: job.report ? job.report.checks : null,
        summary: job.report ? job.report.summary : null,
        error: job.error ?? null,
      })),
    };
    return { body: successEnvelope(manifest) };
  });

  // ---- audit / usage / pricing / billing ----------------------------------
  route('GET', /^\/v1\/metrics$/, async (ctx) => {
    const caller = requireCaller(ctx.req);
    requirePermission(caller, PERMISSION.AUDIT_READ);
    requireFeature(FEATURES.AUDIT_LOG);
    const orgId = caller.org.id;
    const jobs = Object.values(store.state.jobs).filter((j) => j.orgId === orgId);
    const reviews = Object.values(store.state.reviews).filter((r) => r.orgId === orgId);
    const documents = Object.values(store.state.documents).filter((d) => d.orgId === orgId);
    const batches = Object.values(store.state.batches).filter((b) => b.orgId === orgId);
    const keys = Object.values(store.state.keys).filter((k) => k.orgId === orgId);
    const byStatus = (list) => list.reduce((acc, item) => {
      acc[item.status] = (acc[item.status] || 0) + 1;
      return acc;
    }, {});
    const period = periodFor(now());
    const usage = usageFor(store.state, orgId, period);
    const chain = audit.verify();
    return {
      body: successEnvelope({
        // Counts only: nothing here describes a document's content.
        documents: documents.length,
        jobs: { total: jobs.length, byStatus: byStatus(jobs) },
        reviews: { total: reviews.length, byStatus: byStatus(reviews) },
        batches: { total: batches.length },
        keys: { total: keys.length, revoked: keys.filter((k) => k.revokedAt).length },
        audit: { entries: chain.entries, chainVerified: chain.ok },
        usage: { period, documents: usage.documents, bytes: usage.bytes },
      }),
    };
  });

  route('GET', /^\/v1\/audit$/, async (ctx) => {
    const caller = requireCaller(ctx.req);
    requirePermission(caller, PERMISSION.AUDIT_READ);
    requireFeature(FEATURES.AUDIT_LOG);
    const limit = Math.min(Math.max(Number(ctx.url.searchParams.get('limit')) || 50, 1), 500);
    const offset = Math.max(Number(ctx.url.searchParams.get('offset')) || 0, 0);
    const page = audit.page(caller.org.id, { limit, offset });
    return {
      body: successEnvelope({ entries: page.entries, chain: { verified: audit.verify().ok, total: page.total } },
        { total: page.total, limit, offset }),
    };
  });

  route('GET', /^\/v1\/usage$/, async (ctx) => {
    const caller = requireCaller(ctx.req);
    requirePermission(caller, PERMISSION.BILLING_READ);
    const period = periodFor(now());
    const usage = usageFor(store.state, caller.org.id, period);
    return {
      body: successEnvelope({
        period,
        documents: usage.documents,
        bytes: usage.bytes,
        includedRedactionsPerMonth: entitlements.includedRedactionsPerMonth,
        // Infinity does not survive JSON.stringify; say so rather than emit null.
        unlimited: !Number.isFinite(entitlements.includedRedactionsPerMonth),
      }),
    };
  });

  route('GET', /^\/v1\/pricing$/, async (ctx) => {
    requireCaller(ctx.req);
    return {
      body: successEnvelope({
        ...publicPricing(pricing, entitlements.edition),
        // The same figure index.html renders. Including it here means a client
        // can verify the page has not drifted from the configuration — and
        // that the page never had a number of its own to drift to.
        offer: publicOffer(offer),
      }),
    };
  });

  route('GET', /^\/v1\/billing$/, async (ctx) => {
    const caller = requireCaller(ctx.req);
    requirePermission(caller, PERMISSION.BILLING_READ);
    return { body: successEnvelope(billing.describe()) };
  });

  route('GET', /^\/v1\/capabilities$/, async (ctx) => {
    requireCaller(ctx.req);
    return {
      body: successEnvelope({
        edition: entitlements.edition,
        features: [...entitlements.features],
        maxInputBytes: entitlements.maxInputBytes,
        maxPagesPerJob: entitlements.maxPagesPerJob,
        batchMaxFiles: entitlements.batchMaxFiles,
        // OCR is entitled as a capability but no provider ships with this
        // build, so check 9 stays INCOMPLETE on image-bearing documents.
        ocrProvider: false,
        // Derived from the verifier's own export so this figure cannot drift
        // from the checks the engine actually implements.
        verificationChecks: VERIFICATION_CHECKS.length,
        // Days documents and finished jobs are kept before expiration.
        // 0 means retention enforcement is disabled for this edition.
        retentionDays: entitlements.retentionDays,
        // Milliseconds a single redaction may run before the queue cancels it.
        // 0 means the deployment runs without a deadline. Published so a client
        // can distinguish a slow job from a wedged one.
        jobTimeoutMs: Number.isFinite(jobTimeoutMs) && jobTimeoutMs > 0 ? jobTimeoutMs : 0,
        engineVersion: version.engine,
        policyVersion: version.policy,
      }),
    };
  });

  // ---- retention ----------------------------------------------------------
  //
  // `entitlements.retentionDays` was an entitlement field no code read: an
  // Enterprise deployment advertised 30-day retention while keeping everything
  // forever. Enforcement here removes documents and finished jobs whose
  // `createdAt` is older than the window. It never deletes the audit log (that
  // is the compliance record), never deletes a document with an active job or
  // an open review, and never deletes a blob still referenced by another
  // tenant's record (objects are content-addressed and shared).
  //
  // The cutoff is computed from the caller-supplied `now`, so the same code
  // path is testable without sleeping for thirty days.
  async function purgeExpired({ now: at = now() } = {}) {
    const days = entitlements.retentionDays;
    if (!Number.isFinite(days) || days <= 0) return { documents: 0, jobs: 0 };
    const cutoffMs = Date.parse(at) - days * 24 * 60 * 60 * 1000;
    if (!Number.isFinite(cutoffMs)) throw new Error(`purgeExpired needs a valid timestamp, got ${JSON.stringify(at)}`);
    const cutoff = new Date(cutoffMs).toISOString();

    const removed = await store.mutate((state) => {
      const goneDocs = [];
      for (const [key, doc] of Object.entries(state.documents)) {
        if (doc.createdAt >= cutoff) continue;
        const busy = Object.values(state.jobs).some(
          (j) => j.documentId === doc.id && (j.status === 'queued' || j.status === 'running'),
        );
        const reviewed = Object.values(state.reviews).some(
          (r) => r.documentId === doc.id && r.status === 'open',
        );
        if (busy || reviewed) continue;
        delete state.documents[key];
        goneDocs.push(doc.id);
        audit.append({
          at, actorId: 'system', orgId: doc.orgId, action: 'document.expired',
          target: doc.id, outcome: 'success', meta: { bytes: doc.bytes, retentionDays: days },
        });
      }
      let goneJobs = 0;
      for (const [id, job] of Object.entries(state.jobs)) {
        if (job.createdAt >= cutoff) continue;
        if (job.status === 'queued' || job.status === 'running') continue;
        delete state.jobs[id];
        goneJobs++;
      }
      return { goneDocs, goneJobs };
    });

    // Remove blobs no remaining document record references.
    let blobs = 0;
    for (const id of new Set(removed.goneDocs)) {
      const stillReferenced = Object.values(store.state.documents).some((d) => d.id === id);
      if (!stillReferenced) {
        await rm(objectPath(id), { force: true }).catch(() => {});
        blobs++;
      }
    }
    return { documents: removed.goneDocs.length, jobs: removed.goneJobs, blobs };
  }

  // ---- dispatch -----------------------------------------------------------
  async function dispatch(req, res, requestId) {
    const url = new URL(req.url, 'http://localhost');
    const send = (status, payload, headers) => {
      const body = Buffer.isBuffer(payload) ? payload : Buffer.from(JSON.stringify(payload), 'utf8');
      res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'x-request-id': requestId,
        ...(headers || {}),
      });
      res.end(body);
    };

    // The address-wide limit runs before route matching: an unauthenticated
    // flood never reaches a handler, so a per-key bucket alone would never see
    // it. Matching stays inside the try below so handler errors are unchanged.
    try {
      checkAddressRate(req);
    } catch (err) {
      send(err instanceof ApiError ? err.status : 500,
        errorEnvelope(err, requestId),
        err instanceof ApiError ? err.headers : undefined);
      return;
    }

    const matched = routes.find((r) => r.method === req.method && r.pattern.test(url.pathname));
    if (!matched) {
      send(404, errorEnvelope(notFound(`No route for ${req.method} ${url.pathname}`), requestId));
      return;
    }
    const m = matched.pattern.exec(url.pathname);
    try {
      const result = await matched.handler({ req, res, url, params: m.slice(1) });
      if (result.raw) {
        send(result.status ?? 200, result.raw, result.headers);
        return;
      }
      send(result.status ?? 200, result.body, result.headers);
    } catch (err) {
      const status = err instanceof ApiError ? err.status : 500;
      // Only an ApiError's message is known to be server-composed; anything else
      // is reported generically, because an unexpected exception's text could
      // carry document content.
      send(status, errorEnvelope(err, requestId), err instanceof ApiError ? err.headers : undefined);
    }
  }

  let seq = 0;
  const server = createServer((req, res) => {
    const id = `req_${process.pid.toString(36)}${(seq++).toString(36)}${randomBytes(4).toString('hex')}`;
    dispatch(req, res, id).catch(() => {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(errorEnvelope(new ApiError('internal', 'An internal error occurred'), id)));
      }
    });
  });

  return {
    server,
    routes,
    /** Delete documents and finished jobs older than the retention window. */
    purgeExpired,
    /** Listen on an ephemeral port when `port` is 0. Resolves with the address. */
    listen(port = 0, host = '127.0.0.1') {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.removeListener('error', reject);
          resolve(server.address());
        });
      });
    },
    close() {
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
