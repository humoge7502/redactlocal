// API contract test.
//
// This suite starts a real HTTP server on an ephemeral loopback port and drives
// it with real requests. Nothing is stubbed between the socket and the engine:
// a redaction here runs the same redactDocument() and verifyBytes() the CLI runs,
// so a pass means the composition works, not that a mock agreed with itself.
//
// The assertions that matter most are the negative ones — a viewer key that
// cannot write, a second tenant that gets 404 rather than 403, a quota that
// refuses before any work starts, and a leaking document that produces no
// output object.

import { mkdtemp, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createApi } from '../server/api.mjs';
import { JsonStore } from '../server/store.mjs';
import { createQueue } from '../server/jobs.mjs';
import { createBilling } from '../server/billing.mjs';
import { mintKey } from '../server/auth.mjs';
import { runRedaction } from '../server/runner.mjs';
import { entitlementsFor, loadPricing, EDITIONS, FEATURES } from '../config/editions.mjs';
import { basicText, buildDoc, serializeDoc } from './helpers/fixtures.mjs';

let problems = 0;
let passed = 0;
let seeded = null;

function check(name, condition, detail) {
  if (condition) { passed++; return; }
  problems++;
  console.log(`FAIL  ${name}${detail ? ' — ' + detail : ''}`);
}

const dir = await mkdtemp(join(tmpdir(), 'redactlocal-api-'));
const store = await new JsonStore(dir).init();

/**
 * Enterprise entitlements. Generous by default: the quota block runs against
 * its own deployment with a one-document allowance, so the main organisation
 * keeps enough headroom for the fail-closed test at the end.
 */
function entitlements(overrides = {}) {
  return entitlementsFor(EDITIONS.ENTERPRISE, {
    includedRedactionsPerMonth: 50,
    ...overrides,
  });
}

let ent = entitlements();
const queue = createQueue({
  store,
  runner: (job, payload) => runRedaction(payload.bytes, payload.selection),
  concurrency: 1,
});
const billing = createBilling({});
let api = createApi({
  store, queue, entitlements: ent, pricing: loadPricing(), billing, allowRegistration: true,
  // A recognisable value, so the capabilities assertion proves the option is
  // wired through rather than coincidentally matching a default.
  jobTimeoutMs: 90_000,
});
let address = await api.listen(0, '127.0.0.1');
let base = `http://127.0.0.1:${address.port}`;

async function call(method, path, { key, body, raw, headers = {}, baseUrl = base } = {}) {
  const init = { method, headers: { ...headers } };
  if (key) init.headers.authorization = `Bearer ${key}`;
  if (raw !== undefined) { init.body = raw; init.headers['content-type'] = 'application/pdf'; }
  else if (body !== undefined) {
    init.body = JSON.stringify(body);
    init.headers['content-type'] = 'application/json';
  }
  const res = await fetch(baseUrl + path, init);
  const type = res.headers.get('content-type') || '';
  const payload = type.includes('application/json')
    ? await res.json()
    : Buffer.from(await res.arrayBuffer());
  return { status: res.status, body: payload, headers: res.headers };
}

try {
  const text = basicText();
  const secret = text.secrets[0];

  // ---- 1. Health is unauthenticated and states the engine identity.
  {
    const r = await call('GET', '/healthz');
    check('health returns 200', r.status === 200, `${r.status}`);
    check('health reports the engine version',
      typeof r.body.engineVersion === 'string' && r.body.engineVersion.length > 0);
  }

  // ---- 2. Every business route refuses an anonymous caller.
  {
    const r = await call('GET', '/v1/keys');
    check('anonymous key listing is 401', r.status === 401, `${r.status}`);
    const bad = await call('GET', '/v1/keys', { key: 'rlk_nope_nope' });
    check('a malformed key is 401', bad.status === 401, `${bad.status}`);
    check('the 401 does not leak a key id', !JSON.stringify(bad.body).includes('rlk_nope'));
  }

  // ---- 3. Bootstrap works once, then closes.
  let ownerKey;
  {
    const r = await call('POST', '/v1/orgs', { body: { name: 'Acme Legal' } });
    check('bootstrap creates an organisation', r.status === 201, `${r.status}`);
    ownerKey = r.body?.data?.apiKey;
    check('bootstrap returns a usable key once', typeof ownerKey === 'string' && ownerKey.startsWith('rlk_'),
      JSON.stringify(r.body).slice(0, 200));

    const again = await call('POST', '/v1/orgs', { body: { name: 'Intruder' } });
    check('a second bootstrap is refused', again.status === 409, `${again.status}`);
  }

  // ---- 4. The key authenticates and can mint a restricted key.
  let viewerKey;
  let analystKey;
  let adminKey;
  {
    const r = await call('GET', '/v1/keys', { key: ownerKey });
    check('the owner may list keys', r.status === 200, `${r.status}`);
    check('the listing never contains a key secret',
      !JSON.stringify(r.body).includes(ownerKey));

    const v = await call('POST', '/v1/keys', { key: ownerKey, body: { role: 'viewer', label: 'audit' } });
    viewerKey = v.body?.data?.apiKey;
    check('a viewer key can be minted', v.status === 201 && typeof viewerKey === 'string',
      `${v.status} ${JSON.stringify(v.body).slice(0, 160)}`);

    const a = await call('POST', '/v1/keys', { key: ownerKey, body: { role: 'analyst' } });
    analystKey = a.body?.data?.apiKey;
    check('an analyst key can be minted', a.status === 201 && typeof analystKey === 'string',
      `${a.status}`);

    // An admin holds key:manage, so it reaches the escalation guard below; an
    // analyst is stopped one layer earlier and would prove the wrong thing.
    const adm = await call('POST', '/v1/keys', { key: ownerKey, body: { role: 'admin' } });
    adminKey = adm.body?.data?.apiKey;
    check('an admin key can be minted', adm.status === 201 && typeof adminKey === 'string',
      `${adm.status} ${JSON.stringify(adm.body).slice(0, 160)}`);
  }

  // ---- 5. RBAC, and the owner-escalation guard behind it.
  {
    const r = await call('POST', '/v1/keys', { key: analystKey, body: { role: 'viewer' } });
    check('an analyst cannot mint any key',
      r.status === 403 && /key:manage/.test(r.body.error.message),
      `${r.status} ${JSON.stringify(r.body).slice(0, 160)}`);

    // Admin may manage keys, so only the owner check stands between it and
    // minting its own principal. That is the guard that needs proving.
    const esc = await call('POST', '/v1/keys', { key: adminKey, body: { role: 'owner' } });
    check('an admin cannot mint an owner', esc.status === 403, `${esc.status}`);
    check('the refusal names the reason', /owner/i.test(esc.body.error.message),
      JSON.stringify(esc.body).slice(0, 160));
  }

  // ---- 6. Upload: a PDF is accepted, a non-PDF is refused.
  let documentId;
  {
    const ok = await call('POST', '/v1/documents', { key: ownerKey, raw: Buffer.from(text.bytes) });
    check('a PDF upload returns 201', ok.status === 201, `${ok.status}`);
    documentId = ok.body.data.documentId;
    check('the document id is a content hash', /^[0-9a-f]{64}$/.test(documentId));

    const junk = await call('POST', '/v1/documents', { key: ownerKey, raw: Buffer.from('not a pdf at all') });
    check('a non-PDF upload is 415', junk.status === 415, `${junk.status}`);

    const v = await call('POST', '/v1/documents', { key: viewerKey, raw: Buffer.from(text.bytes) });
    check('a viewer cannot upload', v.status === 403, `${v.status}`);
  }

  // ---- 7. A redaction runs to completion and produces a clean artifact.
  {
    const r = await call('POST', '/v1/redactions', {
      key: ownerKey, body: { documentId, terms: [secret] },
    });
    check('a redaction is accepted', r.status === 202, `${r.status} ${JSON.stringify(r.body)}`);
    const jobId = r.body.data.id;
    await queue.drain();

    const j = await call('GET', `/v1/jobs/${jobId}`, { key: ownerKey });
    check('the job reports success', j.body.data.status === 'succeeded', j.body.data.status);
    check('the report is VERIFIED', j.body.data.report.status === 'VERIFIED', j.body.data.report.status);
    check('the report lists fourteen checks', j.body.data.report.checks.length >= 14,
      `${j.body.data.report.checks.length}`);

    const out = await call('GET', `/v1/documents/${j.body.data.result.outputId}`, { key: ownerKey });
    check('the output downloads', out.status === 200, `${out.status}`);
    check('the output does not contain the removed value',
      !Buffer.from(out.body).toString('latin1').includes(secret));

    const report = await call('GET', `/v1/jobs/${jobId}/report?format=text`, { key: ownerKey });
    check('a text report renders', report.status === 200);
    check('the text report never echoes the value',
      !Buffer.from(report.body).toString('utf8').includes(secret));
  }

  // ---- 8. Idempotency: the same key returns the same job, not a second one.
  {
    const first = await call('POST', '/v1/redactions', {
      key: ownerKey, body: { documentId, terms: [secret] },
      headers: { 'idempotency-key': 'once-only' },
    });
    await queue.drain();
    const second = await call('POST', '/v1/redactions', {
      key: ownerKey, body: { documentId, terms: [secret] },
      headers: { 'idempotency-key': 'once-only' },
    });
    check('a repeated idempotency key is accepted', first.status === 202, `${first.status}`);
    check('the repeat returns the original job', second.body.data.id === first.body.data.id,
      `${second.body.data.id} vs ${first.body.data.id}`);
  }

  // ---- 9. Quota refuses before the work starts, and says so as 429.
  //
  // A separate deployment, because this test needs an allowance small enough to
  // exhaust. It is also the only place the metering refusal is exercised end to
  // end: assertQuota throws a bare Error, and if the API failed to map it the
  // client would see 500 "internal error" for a full quota — a support ticket
  // that names the wrong cause.
  {
    const quotaDir = await mkdtemp(join(tmpdir(), 'redactlocal-api-q-'));
    const quotaStore = await new JsonStore(quotaDir).init();
    const quotaQueue = createQueue({
      store: quotaStore,
      runner: (job, payload) => runRedaction(payload.bytes, payload.selection),
    });
    const quotaApi = createApi({
      store: quotaStore,
      queue: quotaQueue,
      entitlements: entitlements({ includedRedactionsPerMonth: 1 }),
      pricing: loadPricing(), billing, allowRegistration: true,
    });
    const quotaBase = `http://127.0.0.1:${(await quotaApi.listen(0, '127.0.0.1')).port}`;

    try {
      const boot = await call('POST', '/v1/orgs', { baseUrl: quotaBase, body: { name: 'Quota Co' } });
      const quotaKey = boot.body?.data?.apiKey;
      const up = await call('POST', '/v1/documents', {
        baseUrl: quotaBase, key: quotaKey, raw: Buffer.from(text.bytes),
      });
      const quotaDoc = up.body?.data?.documentId;

      const first = await call('POST', '/v1/redactions', {
        baseUrl: quotaBase, key: quotaKey, body: { documentId: quotaDoc, terms: [secret] },
      });
      check('the first redaction fits the allowance', first.status === 202, `${first.status}`);
      await quotaQueue.drain();

      const second = await call('POST', '/v1/redactions', {
        baseUrl: quotaBase, key: quotaKey, body: { documentId: quotaDoc, terms: [secret] },
      });
      check('a spent quota is refused with 429', second.status === 429,
        `${second.status} ${JSON.stringify(second.body).slice(0, 200)}`);
      check('the refusal is named a quota, not an internal error',
        second.body?.error?.code === 'quota_exceeded',
        JSON.stringify(second.body).slice(0, 200));
      // The point of checking before the work: no job exists for refused work.
      check('the refused redaction created no job',
        Object.keys(quotaStore.state.jobs).length === 1,
        String(Object.keys(quotaStore.state.jobs).length));
    } finally {
      await quotaApi.close().catch(() => {});
      await quotaQueue.drain(5000).catch(() => {});
      await quotaStore.flush().catch(() => {});
      await rm(quotaDir, { recursive: true, force: true });
    }
  }

  // ---- 10. Discovery masks what it finds.
  {
    const r = await call('POST', '/v1/discoveries', { key: ownerKey, body: { documentId } });
    check('discovery runs', r.status === 200, `${r.status} ${JSON.stringify(r.body).slice(0, 200)}`);
    const findings = r.body.data.findings;
    check('discovery finds the email', findings.some((f) => f.type === 'email'),
      JSON.stringify(findings.map((f) => f.type)));
    check('discovery never returns the plaintext value',
      !JSON.stringify(findings).includes(secret));
    check('discovery states its own limits',
      /not a measured probability/.test(r.body.data.note));
  }

  // ---- 11. Audit chain verifies, and records the actions without content.
  {
    const r = await call('GET', '/v1/audit', { key: ownerKey });
    check('audit is readable by an owner', r.status === 200, `${r.status}`);
    check('the audit chain verifies', r.body.data.chain.verified === true);
    check('audit entries exist', r.body.data.entries.length > 0);
    check('the audit never contains the redacted value',
      !JSON.stringify(r.body).includes(secret));

    const asViewer = await call('GET', '/v1/audit', { key: viewerKey });
    check('a viewer cannot read the audit log', asViewer.status === 403, `${asViewer.status}`);
  }

  // ---- 12. Usage and pricing are reported honestly.
  {
    const u = await call('GET', '/v1/usage', { key: ownerKey });
    check('usage reports a period', typeof u.body.data.period === 'string', JSON.stringify(u.body.data));
    check('usage counts what ran', u.body.data.documents > 0, String(u.body.data.documents));

    const asAnalyst = await call('GET', '/v1/usage', { key: analystKey });
    check('an analyst cannot read billing', asAnalyst.status === 403, `${asAnalyst.status}`);

    const p = await call('GET', '/v1/pricing', { key: ownerKey });
    check('pricing is marked proposed', p.body.data.proposed === true);
    check('pricing names the edition', p.body.data.edition === EDITIONS.ENTERPRISE);
    // The offer is the figure index.html renders. If it were not served here,
    // the page and the API would have two sources for one number.
    const offer = p.body.data.offer;
    check('pricing serves the configured offer', Boolean(offer) && offer.priceCents > 0,
      JSON.stringify(offer));
    check('the offer is marked proposed like the plans', offer.proposed === true);
    check('the offer names a currency', /^[A-Z]{3}$/.test(offer.currency), offer.currency);
  }

  // ---- 13. Capabilities do not overclaim OCR.
  {
    const r = await call('GET', '/v1/capabilities', { key: ownerKey });
    check('capabilities are readable', r.status === 200, `${r.status}`);
    check('OCR is not claimed as available', r.body.data.ocrProvider === false);
    check('the verification check count is fourteen', r.body.data.verificationChecks === 14);
    // The ceiling is enforced by the queue, but a client that cannot see it
    // cannot tell a slow job from a wedged one.
    check('capabilities advertises the job timeout', r.body.data.jobTimeoutMs === 90_000,
      `${r.body.data.jobTimeoutMs}`);
  }

  // ---- 14. Billing refuses everything without an adapter.
  {
    const r = await call('GET', '/v1/billing', { key: ownerKey });
    check('billing reports itself disabled', r.body.data.enabled === false);
    check('billing says plainly it cannot take payment',
      /cannot take payment/.test(r.body.data.note));
  }

  // ---- 15. Tenancy is enforced at lookup, and keys do not cross deployments.
  {
    // A key minted on another deployment is not in this deployment's key table,
    // so it stops at authentication. Asserting 404 here would prove nothing:
    // the request never reaches the tenancy check.
    const otherDir = await mkdtemp(join(tmpdir(), 'redactlocal-api-b-'));
    const otherStore = await new JsonStore(otherDir).init();
    const otherQueue = createQueue({
      store: otherStore,
      runner: (job, payload) => runRedaction(payload.bytes, payload.selection),
    });
    const otherApi = createApi({
      store: otherStore, queue: otherQueue, entitlements: ent,
      pricing: loadPricing(), billing, allowRegistration: true,
    });
    const otherBase = `http://127.0.0.1:${(await otherApi.listen(0, '127.0.0.1')).port}`;
    try {
      const r = await fetch(`${otherBase}/v1/orgs`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Other Corp' }),
      });
      const foreignKey = (await r.json()).data.apiKey;
      const boot = await fetch(`${base}/v1/keys`, {
        headers: { authorization: `Bearer ${foreignKey}` },
      });
      check('a key from another deployment cannot authenticate here', boot.status === 401,
        `${boot.status}`);
    } finally {
      await otherApi.close().catch(() => {});
      await otherQueue.drain(5000).catch(() => {});
      await rm(otherDir, { recursive: true, force: true });
    }

    // A second organisation INSIDE this deployment is the case that reaches the
    // tenancy checks. Seeded directly because bootstrap is deliberately one-shot
    // and this test is about isolation, not provisioning.
    const otherOrgId = 'org_secondary_tenant';
    seeded = mintKey();
    const at = new Date().toISOString();
    await store.mutate((state) => {
      state.orgs[otherOrgId] = { id: otherOrgId, name: 'Second Tenant', edition: ent.edition, createdAt: at };
      state.keys[seeded.id] = {
        id: seeded.id, orgId: otherOrgId, role: 'owner', label: 'secondary',
        salt: seeded.salt, hash: seeded.hash, createdAt: at,
      };
      return true;
    });

    const anyJob = Object.values(store.state.jobs)[0];
    const jobAttempt = await call('GET', `/v1/jobs/${anyJob.id}`, { key: seeded.plaintext });
    check('a second tenant cannot read this job', jobAttempt.status === 404, `${jobAttempt.status}`);

    const docAttempt = await call('GET', `/v1/documents/${documentId}`, { key: seeded.plaintext });
    check('a second tenant cannot download this document', docAttempt.status === 404,
      `${docAttempt.status}`);
    check('the 404 does not confirm the document exists',
      !JSON.stringify(docAttempt.body).includes(documentId),
      JSON.stringify(docAttempt.body).slice(0, 160));

    // The same key must still work for its own organisation — otherwise the
    // checks above would pass for a key that simply does not authenticate.
    const ownList = await call('GET', '/v1/jobs', { key: seeded.plaintext });
    check('the second tenant authenticates for its own organisation', ownList.status === 200,
      `${ownList.status}`);
    check('the second tenant sees none of the first tenant\'s jobs',
      (ownList.body?.data || []).length === 0, JSON.stringify(ownList.body?.data));
  }

  // ---- 16. Fail closed: a document that still leaks produces no output.
  {
    // A PDF comment carries the value verbatim and is served by anything that
    // hands out the original bytes.
    const leaky = serializeDoc(buildDoc([{
      content: `% archival note ${secret}\nBT /F1 12 Tf 72 700 Td (${secret}) Tj ET`,
    }]));
    const up = await call('POST', '/v1/documents', { key: ownerKey, raw: Buffer.from(leaky) });
    check('a second upload succeeds', up.status === 201, `${up.status}`);
    const leakDocId = up.body.data.documentId;

    const r = await call('POST', '/v1/redactions', {
      key: ownerKey, body: { documentId: leakDocId, terms: [secret] },
    });
    await queue.drain();
    if (r.status === 202) {
      const j = await call('GET', `/v1/jobs/${r.body.data.id}`, { key: ownerKey });
      const st = j.body.data.status;
      if (st === 'succeeded') {
        // The writer stripped the comment, so the leak path did not trigger.
        const out = await call('GET', `/v1/documents/${j.body.data.result.outputId}`, { key: ownerKey });
        check('a cleaned leak is free of the value',
          !Buffer.from(out.body).toString('latin1').includes(secret));
      } else {
        check('a leaking redaction fails', st === 'failed', st);
        check('the failure writes no output', j.body.data.result === null);
        check('the failure names verification', /recoverable/.test(JSON.stringify(j.body.data.error)));
      }
    } else {
      check('a leaking redaction is refused or queued', r.status === 429, `${r.status}`);
    }
  }

  // ---- 17. Review workflow: discover → decide → apply → verify.
  //
  // The Review stage is where a human, not a regex, decides what leaves the
  // document. The properties that matter here: a review never holds a literal
  // value, an apply with nothing accepted is refused, an applied review is
  // immutable, tenancy is enforced, and the resulting job still goes through
  // the same fourteen checks as any other redaction.
  {
    const created = await call('POST', '/v1/reviews', { key: ownerKey, body: { documentId } });
    check('a review is created', created.status === 201,
      `${created.status} ${JSON.stringify(created.body).slice(0, 200)}`);
    const review = created.body.data;
    check('the review starts open', review.status === 'open', review.status);
    check('the review finds candidates', review.candidates.length > 0, `${review.candidates.length}`);
    check('every candidate starts pending',
      review.candidates.every((c) => c.decision === 'pending'));
    check('the review never contains the literal value',
      !JSON.stringify(review).includes(secret));

    const emailCandidate = review.candidates.find((c) => c.type === 'email');
    check('the review carries the discovered email', Boolean(emailCandidate));

    // An apply with nothing accepted would produce an unchanged document and a
    // record that says it was reviewed. Refuse it.
    const empty = await call('POST', `/v1/reviews/${review.id}/apply`, { key: ownerKey });
    check('applying with nothing accepted is refused', empty.status === 400, `${empty.status}`);
    check('the refusal says what to do', /accepted/i.test(empty.body.error.message),
      empty.body.error.message);

    const decisions = review.candidates.map((c) => ({
      candidateId: c.id,
      decision: c.id === emailCandidate.id ? 'accepted' : 'rejected',
    }));
    const decided = await call('POST', `/v1/reviews/${review.id}/decisions`, {
      key: ownerKey, body: { decisions },
    });
    check('decisions are recorded', decided.status === 200,
      `${decided.status} ${JSON.stringify(decided.body).slice(0, 200)}`);
    check('the counts reflect the decisions',
      decided.body.data.counts.accepted === 1
      && decided.body.data.counts.rejected === review.candidates.length - 1,
      JSON.stringify(decided.body.data.counts));
    check('the decided review still holds no literal',
      !JSON.stringify(decided.body.data).includes(secret));

    // An unknown candidate id is a client error on a review the caller owns.
    const bogus = await call('POST', `/v1/reviews/${review.id}/decisions`, {
      key: ownerKey, body: { decisions: [{ candidateId: 'c999', decision: 'accepted' }] },
    });
    check('an unknown candidate id is a 400', bogus.status === 400, `${bogus.status}`);

    const applied = await call('POST', `/v1/reviews/${review.id}/apply`, { key: ownerKey });
    check('the apply is accepted', applied.status === 202,
      `${applied.status} ${JSON.stringify(applied.body).slice(0, 200)}`);
    check('the review is marked applied', applied.body.data.review.status === 'applied',
      applied.body.data.review.status);
    const jobId = applied.body.data.job.id;
    await queue.drain();

    const j = await call('GET', `/v1/jobs/${jobId}`, { key: ownerKey });
    check('the applied job succeeds', j.body.data.status === 'succeeded', j.body.data.status);
    check('the applied job is VERIFIED', j.body.data.report.status === 'VERIFIED',
      j.body.data.report.status);
    check('the applied job still runs all fourteen checks',
      j.body.data.report.checks.length >= 14, `${j.body.data.report.checks.length}`);
    const out = await call('GET', `/v1/documents/${j.body.data.result.outputId}`, { key: ownerKey });
    check('the applied output is free of the accepted value',
      !Buffer.from(out.body).toString('latin1').includes(secret));

    // An applied review is immutable. Replaying it could silently re-redact a
    // document the reviewer already signed off on.
    const replay = await call('POST', `/v1/reviews/${review.id}/apply`, { key: ownerKey });
    check('an applied review cannot be applied twice', replay.status === 409, `${replay.status}`);
    const late = await call('POST', `/v1/reviews/${review.id}/decisions`, {
      key: ownerKey, body: { decisions: [{ candidateId: 'c0', decision: 'rejected' }] },
    });
    check('an applied review accepts no further decisions', late.status === 409, `${late.status}`);

    // Roles: a viewer has document:read but not document:write, so it may read
    // a review and must not drive one.
    const asViewer = await call('POST', '/v1/reviews', { key: viewerKey, body: { documentId } });
    check('a viewer cannot create a review', asViewer.status === 403, `${asViewer.status}`);
    const viewerRead = await call('GET', `/v1/reviews/${review.id}`, { key: viewerKey });
    check('a viewer can read a review', viewerRead.status === 200, `${viewerRead.status}`);

    // Tenancy: another organisation gets 404, and the body does not confirm
    // that the identifier exists.
    const tenantId = 'org_review_tenant';
    const tenantKey = mintKey();
    const at2 = new Date().toISOString();
    await store.mutate((state) => {
      state.orgs[tenantId] = {
        id: tenantId, name: 'Review Tenant', edition: ent.edition, createdAt: at2,
      };
      state.keys[tenantKey.id] = {
        id: tenantKey.id, orgId: tenantId, role: 'owner', label: 'review-secondary',
        salt: tenantKey.salt, hash: tenantKey.hash, createdAt: at2,
      };
      return true;
    });
    const cross = await call('GET', `/v1/reviews/${review.id}`, { key: tenantKey.plaintext });
    check('a second tenant cannot read this review', cross.status === 404, `${cross.status}`);
    check('the 404 does not confirm the review exists',
      !JSON.stringify(cross.body).includes(review.id),
      JSON.stringify(cross.body).slice(0, 160));
    const crossApply = await call('POST', `/v1/reviews/${review.id}/apply`, {
      key: tenantKey.plaintext,
    });
    check('a second tenant cannot apply this review', crossApply.status === 404,
      `${crossApply.status}`);

    // The audit records the workflow, and never the content it acted on.
    const audit = await call('GET', '/v1/audit?limit=200', { key: ownerKey });
    const actions = audit.body.data.entries.map((e) => e.action);
    check('the audit records the review lifecycle',
      actions.includes('review.created') && actions.includes('review.decided')
      && actions.includes('review.apply'),
      JSON.stringify([...new Set(actions)]));
    check('the audit never contains the reviewed value',
      !JSON.stringify(audit.body).includes(secret));
  }

  // ---- 18. Batch: the advertised entitlement actually exists.
  //
  // `/v1/capabilities` reports `batchMaxFiles: 200` on Enterprise while no
  // endpoint accepted more than one document — a feature sold by the
  // capability document and absent from the API. These assertions are the
  // contract: all-or-nothing pre-flight (nothing enqueued if any document is
  // not owned), the full quota checked before work starts, and a batch that
  // reports its children honestly.
  {
    const up1 = await call('POST', '/v1/documents', { key: ownerKey, raw: Buffer.from(text.bytes) });
    const up2 = await call('POST', '/v1/documents', { key: ownerKey, raw: Buffer.from(text.bytes) });
    check('batch documents upload', up1.status === 201 && up2.status === 201,
      `${up1.status} ${up2.status}`);

    const jobsBefore = Object.keys(store.state.jobs).length;
    const empty = await call('POST', '/v1/batches', {
      key: ownerKey, body: { documentIds: [], terms: [secret] },
    });
    check('an empty batch is refused', empty.status === 400, `${empty.status}`);

    const notArray = await call('POST', '/v1/batches', {
      key: ownerKey, body: { documentIds: documentId, terms: [secret] },
    });
    check('a non-array documentIds is refused', notArray.status === 400, `${notArray.status}`);

    const tooMany = await call('POST', '/v1/batches', {
      key: ownerKey,
      body: { documentIds: Array.from({ length: ent.batchMaxFiles + 1 }, () => documentId), terms: [secret] },
    });
    check('a batch above batchMaxFiles is refused', tooMany.status === 400,
      `${tooMany.status} ${JSON.stringify(tooMany.body).slice(0, 200)}`);
    check('the too-many refusal names the limit',
      /200/.test(tooMany.body?.error?.message || ''), tooMany.body?.error?.message);
    check('a refused batch created no jobs',
      Object.keys(store.state.jobs).length === jobsBefore,
      `${Object.keys(store.state.jobs).length} vs ${jobsBefore}`);

    // A batch containing one document the caller does not own must enqueue
    // nothing at all: a partly-run batch is a silent leak of which id failed
    // and an uneven charge for the ones that did run.
    const unknownIds = await call('POST', '/v1/batches', {
      key: ownerKey,
      body: { documentIds: [documentId, 'f'.repeat(64)], terms: [secret] },
    });
    check('a batch with an unowned document is refused', unknownIds.status === 404,
      `${unknownIds.status} ${JSON.stringify(unknownIds.body).slice(0, 200)}`);
    check('the unowned id is not echoed',
      !JSON.stringify(unknownIds.body).includes('f'.repeat(64)),
      JSON.stringify(unknownIds.body).slice(0, 200));
    check('a refused cross-tenant batch enqueued nothing',
      Object.keys(store.state.jobs).length === jobsBefore,
      `${Object.keys(store.state.jobs).length} vs ${jobsBefore}`);

    const created = await call('POST', '/v1/batches', {
      key: ownerKey,
      body: { documentIds: [documentId, documentId], terms: [secret] },
    });
    check('a batch is created', created.status === 202,
      `${created.status} ${JSON.stringify(created.body).slice(0, 200)}`);
    const batch = created.body?.data;
    check('the batch carries an id', typeof batch?.id === 'string' && batch.id.startsWith('bat_'),
      JSON.stringify(batch?.id));
    check('the batch reports its two jobs', Array.isArray(batch?.jobs) && batch.jobs.length === 2,
      JSON.stringify(batch?.jobs?.length));
    check('the batch never echoes the literal',
      !JSON.stringify(created.body).includes(secret));
    check('the batch response does not carry the selection',
      !JSON.stringify(created.body).includes('terms'));

    // Same bytes → same document id; the batch should still be a batch of two
    // entries, and both jobs must finish VERIFIED.
    await queue.drain();
    const fetched = await call('GET', `/v1/batches/${batch.id}`, { key: ownerKey });
    check('a batch can be fetched', fetched.status === 200, `${fetched.status}`);
    check('every batch job succeeded',
      fetched.body.data.jobs.every((j) => j.status === 'succeeded'),
      JSON.stringify(fetched.body.data.jobs.map((j) => j.status)));
    check('every batch job is VERIFIED',
      fetched.body.data.jobs.every((j) => j.report?.status === 'VERIFIED'),
      JSON.stringify(fetched.body.data.jobs.map((j) => j.report?.status)));

    const seen = await call('GET', `/v1/batches/${batch.id}`, { key: ownerKey });
    const outputs = seen.body.data.jobs.map((j) => j.result?.outputId).filter(Boolean);
    check('the batch produced outputs', outputs.length === 2, JSON.stringify(outputs));

    // RBAC and tenancy.
    const asViewer = await call('POST', '/v1/batches', {
      key: viewerKey, body: { documentIds: [documentId], terms: [secret] },
    });
    check('a viewer cannot create a batch', asViewer.status === 403, `${asViewer.status}`);
    const tenantKey2 = mintKey();
    const at3 = new Date().toISOString();
    await store.mutate((state2) => {
      state2.orgs['org_batch_tenant'] = {
        id: 'org_batch_tenant', name: 'Batch Tenant', edition: ent.edition, createdAt: at3,
      };
      state2.keys[tenantKey2.id] = {
        id: tenantKey2.id, orgId: 'org_batch_tenant', role: 'owner', label: 'batch-secondary',
        salt: tenantKey2.salt, hash: tenantKey2.hash, createdAt: at3,
      };
      return true;
    });
    const cross = await call('GET', `/v1/batches/${batch.id}`, { key: tenantKey2.plaintext });
    check('a second tenant cannot read the batch', cross.status === 404, `${cross.status}`);
    check('the batch 404 does not confirm existence',
      !JSON.stringify(cross.body).includes(batch.id), JSON.stringify(cross.body).slice(0, 160));

    const audit = await call('GET', '/v1/audit?limit=500', { key: ownerKey });
    const actions = audit.body.data.entries.map((e) => e.action);
    check('the audit records the batch', actions.includes('batch.enqueued'),
      JSON.stringify([...new Set(actions)]));
    check('the audit never contains the batch literal',
      !JSON.stringify(audit.body).includes(secret));
  }

  // ---- 19. Reviewer assignment: the record says who was asked, not only
  // what was decided.
  //
  // Block 17 proves the workflow records a decision; it never proved the
  // record could say whose desk the review was on. Assignment is by API key
  // id because a key is the only identity in this system that can
  // authenticate — an assignment to a free-text name could never be checked
  // against anything, and a queue built on it would be a queue nobody is
  // accountable for.
  {
    // Key ids come from the listing rather than being threaded through the
    // earlier blocks: that is the same view an operator has, and it proves the
    // id the API accepts is the id the API publishes.
    const keyList = await call('GET', '/v1/keys', { key: ownerKey });
    const idFor = (role) => keyList.body.data.find((k) => k.role === role)?.id;
    const ownerKeyId = idFor('owner');
    const analystKeyId = idFor('analyst');
    check('the key listing publishes ids that can be assigned to',
      typeof ownerKeyId === 'string' && typeof analystKeyId === 'string',
      JSON.stringify({ ownerKeyId, analystKeyId }));

    const created = await call('POST', '/v1/reviews', { key: ownerKey, body: { documentId } });
    check('an assignment review is created', created.status === 201, `${created.status}`);
    const review = created.body.data;
    check('a new review starts unassigned',
      review.assignedTo === null && review.assignedBy === null && review.assignedAt === null,
      JSON.stringify({ to: review.assignedTo, by: review.assignedBy }));

    const noField = await call('POST', `/v1/reviews/${review.id}/assign`, { key: ownerKey, body: {} });
    check('assignment without assignedTo is refused', noField.status === 400, `${noField.status}`);
    check('the refusal explains how to unassign',
      /null/i.test(noField.body?.error?.message || ''), noField.body?.error?.message);

    const bogusKey = await call('POST', `/v1/reviews/${review.id}/assign`, {
      key: ownerKey, body: { assignedTo: 'not-a-key' },
    });
    check('assignment to an unknown key is refused', bogusKey.status === 400, `${bogusKey.status}`);

    const assigned = await call('POST', `/v1/reviews/${review.id}/assign`, {
      key: ownerKey, body: { assignedTo: analystKeyId },
    });
    check('a review can be assigned to a key', assigned.status === 200,
      `${assigned.status} ${JSON.stringify(assigned.body).slice(0, 200)}`);
    check('the review reports its assignee', assigned.body.data.assignedTo === analystKeyId,
      JSON.stringify(assigned.body.data.assignedTo));
    check('the review reports who assigned it', assigned.body.data.assignedBy === ownerKeyId,
      JSON.stringify(assigned.body.data.assignedBy));
    check('the assignment is timestamped', typeof assigned.body.data.assignedAt === 'string',
      JSON.stringify(assigned.body.data.assignedAt));
    check('assignment never carries the reviewed value',
      !JSON.stringify(assigned.body).includes(secret));

    // The queue. Unfiltered, this is a list; the queue is what makes an
    // assignment actionable.
    const mine = await call('GET', '/v1/reviews?mine=1', { key: analystKey });
    check('the assignee finds the review in their own queue',
      (mine.body.data || []).some((r) => r.id === review.id),
      JSON.stringify((mine.body.data || []).map((r) => r.id)));
    const others = await call('GET', '/v1/reviews?mine=1', { key: adminKey });
    check("another reviewer's queue does not contain it",
      !(others.body.data || []).some((r) => r.id === review.id),
      JSON.stringify((others.body.data || []).map((r) => r.id)));
    const byAssignee = await call('GET', `/v1/reviews?assignedTo=${analystKeyId}`, { key: ownerKey });
    check("a lead can read one reviewer's load",
      (byAssignee.body.data || []).length > 0
      && (byAssignee.body.data || []).every((r) => r.assignedTo === analystKeyId),
      JSON.stringify((byAssignee.body.data || []).map((r) => r.assignedTo)));
    const pool = await call('GET', '/v1/reviews?unassigned=1', { key: ownerKey });
    check('the unassigned queue excludes assigned work',
      !(pool.body.data || []).some((r) => r.id === review.id),
      JSON.stringify((pool.body.data || []).map((r) => r.id)));

    const browse = await call('GET', '/v1/reviews?limit=200', { key: ownerKey });
    const stamps = (browse.body.data || []).map((r) => r.createdAt);
    check('the queue is ordered oldest-first',
      stamps.every((s, i) => i === 0 || stamps[i - 1] <= s), JSON.stringify(stamps));

    // Decision attribution: the deciding key is recorded on the candidate, so
    // "who rejected this" is a field rather than an audit scan.
    const candidate = review.candidates[0];
    const decided = await call('POST', `/v1/reviews/${review.id}/decisions`, {
      key: analystKey, body: { decisions: [{ candidateId: candidate.id, decision: 'rejected' }] },
    });
    const decidedCandidate = decided.body.data.candidates.find((c) => c.id === candidate.id);
    check('a decision records the deciding key', decidedCandidate.decidedBy === analystKeyId,
      JSON.stringify(decidedCandidate.decidedBy));
    check('a decision is timestamped', typeof decidedCandidate.decidedAt === 'string');
    check('the review lists the keys that decided',
      (decided.body.data.decidedBy || []).includes(analystKeyId),
      JSON.stringify(decided.body.data.decidedBy));

    const reverted = await call('POST', `/v1/reviews/${review.id}/decisions`, {
      key: analystKey, body: { decisions: [{ candidateId: candidate.id, decision: 'pending' }] },
    });
    const revertedCandidate = reverted.body.data.candidates.find((c) => c.id === candidate.id);
    check('reverting to pending clears the attribution',
      revertedCandidate.decidedBy === null && revertedCandidate.decidedAt === null,
      JSON.stringify({ by: revertedCandidate.decidedBy, at: revertedCandidate.decidedAt }));
    check('a reverted decision leaves nobody in decidedBy',
      !(reverted.body.data.decidedBy || []).includes(analystKeyId),
      JSON.stringify(reverted.body.data.decidedBy));

    // A revoked key is not someone work can be given to.
    const spare = await call('POST', '/v1/keys', { key: ownerKey, body: { role: 'analyst', label: 'spare' } });
    const spareId = spare.body.data.id;
    const revoked = await call('DELETE', `/v1/keys/${spareId}`, { key: ownerKey });
    check('a spare key can be revoked', revoked.status === 200, `${revoked.status}`);
    const toRevoked = await call('POST', `/v1/reviews/${review.id}/assign`, {
      key: ownerKey, body: { assignedTo: spareId },
    });
    check('a revoked key cannot be assigned', toRevoked.status === 400, `${toRevoked.status}`);
    check('the refusal names revocation', /revoked/i.test(toRevoked.body?.error?.message || ''),
      toRevoked.body?.error?.message);

    // RBAC and tenancy.
    const asViewer = await call('POST', `/v1/reviews/${review.id}/assign`, {
      key: viewerKey, body: { assignedTo: analystKeyId },
    });
    check('a viewer cannot assign work', asViewer.status === 403, `${asViewer.status}`);

    const tenantKey = mintKey();
    const at4 = new Date().toISOString();
    await store.mutate((state4) => {
      state4.orgs['org_assign_tenant'] = {
        id: 'org_assign_tenant', name: 'Assign Tenant', edition: ent.edition, createdAt: at4,
      };
      state4.keys[tenantKey.id] = {
        id: tenantKey.id, orgId: 'org_assign_tenant', role: 'owner', label: 'assign-secondary',
        salt: tenantKey.salt, hash: tenantKey.hash, createdAt: at4,
      };
      return true;
    });
    const crossAssign = await call('POST', `/v1/reviews/${review.id}/assign`, {
      key: tenantKey.plaintext, body: { assignedTo: ownerKeyId },
    });
    check('a second tenant cannot assign this review', crossAssign.status === 404,
      `${crossAssign.status}`);
    const toForeign = await call('POST', `/v1/reviews/${review.id}/assign`, {
      key: ownerKey, body: { assignedTo: tenantKey.id },
    });
    check("a review cannot be assigned to another tenant's key", toForeign.status === 400,
      `${toForeign.status}`);
    check('the foreign-assignee refusal does not confirm the key exists',
      !JSON.stringify(toForeign.body).includes(tenantKey.id),
      JSON.stringify(toForeign.body).slice(0, 200));

    // An applied review is finished work; handing it to someone new would
    // imply there is still something to do.
    const appliedList = await call('GET', '/v1/reviews?status=applied&limit=200', { key: ownerKey });
    const appliedRow = (appliedList.body.data || [])[0];
    check('an applied review exists to test immutability', Boolean(appliedRow));
    if (appliedRow) {
      const assignApplied = await call('POST', `/v1/reviews/${appliedRow.id}/assign`, {
        key: ownerKey, body: { assignedTo: analystKeyId },
      });
      check('an applied review cannot be reassigned', assignApplied.status === 409,
        `${assignApplied.status}`);
    }

    // Unassigning returns the review to the pool and clears the trail, so a
    // review nobody owns does not still name an owner.
    const cleared = await call('POST', `/v1/reviews/${review.id}/assign`, {
      key: ownerKey, body: { assignedTo: null },
    });
    check('a review can be returned to the pool', cleared.status === 200, `${cleared.status}`);
    check('unassigning clears the assignee and its trail',
      cleared.body.data.assignedTo === null && cleared.body.data.assignedBy === null
      && cleared.body.data.assignedAt === null,
      JSON.stringify({ to: cleared.body.data.assignedTo, by: cleared.body.data.assignedBy }));
    const poolAfter = await call('GET', '/v1/reviews?unassigned=1', { key: ownerKey });
    check('the returned review is back in the unassigned pool',
      (poolAfter.body.data || []).some((r) => r.id === review.id),
      JSON.stringify((poolAfter.body.data || []).map((r) => r.id)));

    const finalAudit = await call('GET', '/v1/audit?limit=500', { key: ownerKey });
    const finalActions = finalAudit.body.data.entries.map((e) => e.action);
    check('the audit records the assignment', finalActions.includes('review.assigned'),
      JSON.stringify([...new Set(finalActions)]));
    check('the audit never contains the reviewed value',
      !JSON.stringify(finalAudit.body).includes(secret));
  }

  // ---- 20. Reviewer comments and bulk decisions ---------------------------
  //
  // A reviewer could decide a candidate but not say why, and had to click every
  // candidate one at a time. Both gaps are closed here. The properties that
  // matter: a comment is attributed and audited without its prose, deletion is
  // the author's alone, a bulk call must name what it selects (an empty body
  // must never approve a page of findings), and a bulk call never silently
  // re-decides work another reviewer already signed off.
  {
    const keyList = await call('GET', '/v1/keys', { key: ownerKey });
    const idFor = (role) => keyList.body.data.find((k) => k.role === role)?.id;
    const ownerKeyId = idFor('owner');
    const analystKeyId = idFor('analyst');

    const created = await call('POST', '/v1/reviews', { key: ownerKey, body: { documentId } });
    check('a comment review is created', created.status === 201, `${created.status}`);
    const review = created.body.data;
    check('a new review reports no comments', Array.isArray(review.comments) && review.comments.length === 0,
      JSON.stringify(review.comments));

    // A comment is text, attributed and pinned. Nothing here is a document
    // value; the prose is the reviewer's own words.
    const added = await call('POST', `/v1/reviews/${review.id}/comments`, {
      key: analystKey, body: { body: 'Checked the invoice header against the statement.' },
    });
    check('a comment is accepted', added.status === 201,
      `${added.status} ${JSON.stringify(added.body).slice(0, 200)}`);
    const comment = added.body.data.comments[0];
    check('the comment is attributed to its author', comment.authorId === analystKeyId,
      JSON.stringify(comment.authorId));
    check('an unpinned comment has no candidateId', comment.candidateId === null);
    check('the comment is timestamped', typeof comment.createdAt === 'string');

    const empty = await call('POST', `/v1/reviews/${review.id}/comments`, {
      key: analystKey, body: { body: '   ' },
    });
    check('an empty comment is refused', empty.status === 400, `${empty.status}`);

    const long = await call('POST', `/v1/reviews/${review.id}/comments`, {
      key: analystKey, body: { body: 'x'.repeat(4001) },
    });
    check('an over-long comment is refused', long.status === 400, `${long.status}`);

    const pinned = await call('POST', `/v1/reviews/${review.id}/comments`, {
      key: analystKey, body: { body: 'Confirming this address with the client.', candidateId: review.candidates[0].id },
    });
    check('a comment can be pinned to a candidate', pinned.status === 201, `${pinned.status}`);
    const pinnedComment = pinned.body.data.comments.find((m) => m.candidateId === review.candidates[0].id);
    check('the pinned comment records its candidate', Boolean(pinnedComment));

    const bogusPin = await call('POST', `/v1/reviews/${review.id}/comments`, {
      key: analystKey, body: { body: 'nope', candidateId: 'c999' },
    });
    check('a comment pinned to an unknown candidate is refused', bogusPin.status === 400,
      `${bogusPin.status}`);

    const listed = await call('GET', `/v1/reviews/${review.id}/comments`, { key: viewerKey });
    check('a viewer may read comments', listed.status === 200, `${listed.status}`);
    check('the listing carries every comment', listed.body.data.length === 2,
      String(listed.body.data.length));

    // Authorship: someone else's note is not yours to delete, and the refusal
    // is identical to a missing one so the API does not confirm it exists.
    const notMine = await call('DELETE', `/v1/reviews/${review.id}/comments/${comment.id}`, { key: ownerKey });
    check("another key cannot delete someone else's comment", notMine.status === 404,
      `${notMine.status}`);

    const asViewer = await call('POST', `/v1/reviews/${review.id}/comments`, {
      key: viewerKey, body: { body: 'viewer note' },
    });
    check('a viewer cannot comment', asViewer.status === 403, `${asViewer.status}`);

    const removed = await call('DELETE', `/v1/reviews/${review.id}/comments/${comment.id}`, {
      key: analystKey,
    });
    check('the author can delete their comment', removed.status === 200, `${removed.status}`);
    const afterDelete = await call('GET', `/v1/reviews/${review.id}/comments`, { key: ownerKey });
    check('a deleted comment is gone',
      !(afterDelete.body.data || []).some((m) => m.id === comment.id),
      JSON.stringify((afterDelete.body.data || []).map((m) => m.id)));

    // Bulk decisions. A selector is mandatory: an empty body must never decide
    // anything, because "approve everything" is exactly the click a reviewer
    // makes without reading.
    const listener = review.candidates.find((c) => c.type === 'email');
    check('a bulk review has an email candidate to select', Boolean(listener));

    const noSelector = await call('POST', `/v1/reviews/${review.id}/decisions/bulk`, {
      key: ownerKey, body: { decision: 'accepted' },
    });
    check('a bulk decision with no selector is refused', noSelector.status === 400,
      `${noSelector.status}`);
    check('the refusal names the missing selector',
      /selector/i.test(noSelector.body?.error?.message || ''), noSelector.body?.error?.message);

    const badDecision = await call('POST', `/v1/reviews/${review.id}/decisions/bulk`, {
      key: ownerKey, body: { decision: 'approved', types: ['email'] },
    });
    check('an invalid bulk decision verb is refused', badDecision.status === 400,
      `${badDecision.status}`);

    // A selector that matches nothing is a client bug, not a success: reporting
    // it as success would let a caller believe findings were handled.
    const noMatch = await call('POST', `/v1/reviews/${review.id}/decisions/bulk`, {
      key: ownerKey, body: { decision: 'rejected', types: ['ssn'] },
    });
    check('a selector matching nothing is refused', noMatch.status === 400, `${noMatch.status}`);

    const byType = await call('POST', `/v1/reviews/${review.id}/decisions/bulk`, {
      key: ownerKey, body: { decision: 'accepted', types: ['email'] },
    });
    check('a bulk decision by type is accepted', byType.status === 200,
      `${byType.status} ${JSON.stringify(byType.body).slice(0, 200)}`);
    const acceptedEmail = byType.body.data.candidates.filter((c) => c.type === 'email');
    check('every email candidate is accepted',
      acceptedEmail.every((c) => c.decision === 'accepted'),
      JSON.stringify(acceptedEmail.map((c) => c.decision)));
    check('the bulk decision is attributed to the caller',
      acceptedEmail.every((c) => c.decidedBy === ownerKeyId),
      JSON.stringify(acceptedEmail.map((c) => c.decidedBy)));
    check('the bulk response never carries a literal',
      !JSON.stringify(byType.body).includes(secret));

    // Pending-only by default: a second bulk call over the same type must not
    // count as a change, and must refuse rather than silently succeed.
    const again = await call('POST', `/v1/reviews/${review.id}/decisions/bulk`, {
      key: ownerKey, body: { decision: 'rejected', types: ['email'] },
    });
    check('a bulk call cannot re-decide settled candidates by default', again.status === 400,
      `${again.status}`);

    // Explicit opt-in re-decides them, and the attribution follows the new key.
    const override = await call('POST', `/v1/reviews/${review.id}/decisions/bulk`, {
      key: analystKey, body: { decision: 'rejected', types: ['email'], onlyPending: false },
    });
    check('onlyPending:false re-decides settled candidates', override.status === 200,
      `${override.status}`);
    check('the re-decision is attributed to the new caller',
      override.body.data.candidates.filter((c) => c.type === 'email')
        .every((c) => c.decidedBy === analystKeyId),
      JSON.stringify(override.body.data.candidates.map((c) => c.decidedBy)));

    // Explicit ids select precisely, and an unknown id is refused by name.
    const byIds = await call('POST', `/v1/reviews/${review.id}/decisions/bulk`, {
      key: ownerKey, body: { decision: 'accepted', candidateIds: [listener.id], onlyPending: false },
    });
    check('a bulk decision by id is accepted', byIds.status === 200, `${byIds.status}`);
    check('only the named candidate changed',
      byIds.body.data.candidates.find((c) => c.id === listener.id).decision === 'accepted',
      JSON.stringify(byIds.body.data.candidates.map((c) => c.decision)));

    const badId = await call('POST', `/v1/reviews/${review.id}/decisions/bulk`, {
      key: ownerKey, body: { decision: 'accepted', candidateIds: ['c999'] },
    });
    check('an unknown candidate id in a bulk call is refused', badId.status === 400,
      `${badId.status}`);

    // Back to pending clears attribution, bulk included.
    const reset = await call('POST', `/v1/reviews/${review.id}/decisions/bulk`, {
      key: ownerKey, body: { decision: 'pending', types: ['email'], onlyPending: false },
    });
    check('a bulk revert to pending is accepted', reset.status === 200, `${reset.status}`);
    check('a bulk revert clears attribution',
      reset.body.data.candidates.filter((c) => c.type === 'email')
        .every((c) => c.decidedBy === null && c.decidedAt === null),
      JSON.stringify(reset.body.data.candidates.map((c) => c.decidedBy)));

    // RBAC and tenancy on both surfaces.
    const viewerBulk = await call('POST', `/v1/reviews/${review.id}/decisions/bulk`, {
      key: viewerKey, body: { decision: 'accepted', types: ['email'] },
    });
    check('a viewer cannot bulk-decide', viewerBulk.status === 403, `${viewerBulk.status}`);

    const tenantKey3 = mintKey();
    const at5 = new Date().toISOString();
    await store.mutate((state5) => {
      state5.orgs['org_comment_tenant'] = {
        id: 'org_comment_tenant', name: 'Comment Tenant', edition: ent.edition, createdAt: at5,
      };
      state5.keys[tenantKey3.id] = {
        id: tenantKey3.id, orgId: 'org_comment_tenant', role: 'owner', label: 'comment-secondary',
        salt: tenantKey3.salt, hash: tenantKey3.hash, createdAt: at5,
      };
      return true;
    });
    const crossComment = await call('POST', `/v1/reviews/${review.id}/comments`, {
      key: tenantKey3.plaintext, body: { body: 'cross-tenant note' },
    });
    check('a second tenant cannot comment on this review', crossComment.status === 404,
      `${crossComment.status}`);
    const crossBulk = await call('POST', `/v1/reviews/${review.id}/decisions/bulk`, {
      key: tenantKey3.plaintext, body: { decision: 'accepted', types: ['email'] },
    });
    check('a second tenant cannot bulk-decide this review', crossBulk.status === 404,
      `${crossBulk.status}`);

    // Applying a review with comments still works, and the comments survive as
    // the record of why the decisions were made.
    await call('POST', `/v1/reviews/${review.id}/decisions/bulk`, {
      key: ownerKey, body: { decision: 'accepted', types: ['email'], onlyPending: false },
    });
    const applied = await call('POST', `/v1/reviews/${review.id}/apply`, { key: ownerKey });
    check('a commented review still applies', applied.status === 202, `${applied.status}`);
    const appliedReview = applied.body.data.review;
    check('the applied review keeps its comments', appliedReview.comments.length === 1,
      String(appliedReview.comments.length));
    const lateComment = await call('POST', `/v1/reviews/${review.id}/comments`, {
      key: ownerKey, body: { body: 'too late' },
    });
    check('an applied review accepts no further comments', lateComment.status === 409,
      `${lateComment.status}`);
    const lateBulk = await call('POST', `/v1/reviews/${review.id}/decisions/bulk`, {
      key: ownerKey, body: { decision: 'accepted', types: ['email'] },
    });
    check('an applied review accepts no bulk decisions', lateBulk.status === 409,
      `${lateBulk.status}`);
    await queue.drain();

    // The audit records both actions, and never the comment prose.
    const finalAudit = await call('GET', '/v1/audit?limit=500', { key: ownerKey });
    const finalActions = finalAudit.body.data.entries.map((e) => e.action);
    check('the audit records comments and bulk decisions',
      finalActions.includes('review.commented') && finalActions.includes('review.bulk_decided')
      && finalActions.includes('review.comment_deleted'),
      JSON.stringify([...new Set(finalActions)]));
    check('the audit never carries comment prose',
      !JSON.stringify(finalAudit.body).includes('Checked the invoice header'),
      'comment text found in audit');
    check('the audit never carries the reviewed value',
      !JSON.stringify(finalAudit.body).includes(secret));
  }

  // ---- 21. Document deletion ---------------------------------------------
  {
    // Upload fresh, uniquely distinct PDFs so the deletion test does not
    // disturb shared fixtures used above.
    const stamp = Date.now();
    const makePdf = (tag) => serializeDoc(buildDoc([{
      content: `BT /F1 12 Tf 72 700 Td (Deletion candidate ${stamp} ${tag}) Tj ET`,
    }]));
    const fresh = await call('POST', '/v1/documents', { key: ownerKey, raw: Buffer.from(makePdf('fresh')) });
    check('a fresh document uploads', fresh.status === 201, `${fresh.status}`);
    const freshId = fresh.body?.data?.documentId;
    check('the fresh id is a content hash', typeof freshId === 'string' && /^[0-9a-f]{64}$/.test(freshId));

    // Viewer has document:read but not document:write → 403.
    const asViewer = await call('DELETE', `/v1/documents/${freshId}`, { key: viewerKey });
    check('a viewer cannot delete a document', asViewer.status === 403, `${asViewer.status}`);

    // Unknown id is 404 and does not confirm anything.
    const unknown = await call('DELETE', '/v1/documents/' + '0'.repeat(64), { key: ownerKey });
    check('deleting an unknown document is 404', unknown.status === 404, `${unknown.status}`);

    // An open review blocks deletion with a 409 naming the review.
    const rev = await call('POST', '/v1/reviews', { key: ownerKey, body: { documentId: freshId } });
    check('a review on the fresh document is created', rev.status === 201, `${rev.status}`);
    const blocked = await call('DELETE', `/v1/documents/${freshId}`, { key: ownerKey });
    check('a document with an open review cannot be deleted', blocked.status === 409,
      `${blocked.status}`);
    check('the conflict names the review', /review/.test(blocked.body?.error?.message ?? ''),
      JSON.stringify(blocked.body).slice(0, 200));

    // A clean document with no review deletes end to end.
    const clean = await call('POST', '/v1/documents', {
      key: ownerKey, raw: Buffer.from(makePdf('clean')),
    });
    const cleanId = clean.body?.data?.documentId;
    check('a clean document uploads', clean.status === 201, `${clean.status}`);
    const deleted = await call('DELETE', `/v1/documents/${cleanId}`, { key: ownerKey });
    check('an owner can delete a document', deleted.status === 200, `${deleted.status}`);
    check('the deletion is reported', deleted.body?.data?.deleted === true,
      JSON.stringify(deleted.body).slice(0, 200));
    const gone = await call('GET', `/v1/documents/${cleanId}`, { key: ownerKey });
    check('a deleted document is no longer retrievable', gone.status === 404, `${gone.status}`);
    const auditDel = await call('GET', '/v1/audit?limit=500', { key: ownerKey });
    check('the deletion is audited',
      auditDel.body?.data?.entries?.some((e) => e.action === 'document.deleted' && e.target === cleanId));

    // A second tenant cannot delete this tenant's document.
    const foreign = await call('DELETE', `/v1/documents/${freshId}`, { key: seeded.plaintext });
    check('a foreign tenant cannot delete a document', foreign.status === 404, `${foreign.status}`);
  }

  // ---- 22. Metrics ---------------------------------------------------------
  {
    const m = await call('GET', '/v1/metrics', { key: ownerKey });
    check('metrics returns 200', m.status === 200, `${m.status}`);
    const d = m.body.data;
    check('metrics reports documents', typeof d.documents === 'number' && d.documents >= 0, String(d.documents));
    check('metrics reports jobs by status',
      d.jobs && typeof d.jobs.total === 'number' && d.jobs.byStatus && typeof d.jobs.byStatus === 'object',
      JSON.stringify(d.jobs));
    check('metrics reports reviews by status', d.reviews && typeof d.reviews.total === 'number');
    check('metrics reports keys', d.keys && typeof d.keys.total === 'number');
    check('metrics reports the audit chain state', d.audit && typeof d.audit.chainVerified === 'boolean');
    check('metrics reports usage', d.usage && typeof d.usage.period === 'string');
    check('metrics never carries document content',
      !JSON.stringify(m.body).includes('Acme Corporation') && !JSON.stringify(m.body).includes('jane.doe@example.com'));

    const asViewer = await call('GET', '/v1/metrics', { key: viewerKey });
    check('a viewer cannot read metrics', asViewer.status === 403, `${asViewer.status}`);
    const anon = await call('GET', '/v1/metrics');
    check('metrics refuses an anonymous caller', anon.status === 401, `${anon.status}`);
  }

  // ---- 23. Retention enforcement -----------------------------------------
  {
    const caps = await call('GET', '/v1/capabilities', { key: ownerKey });
    check('capabilities reports retentionDays', caps.body?.data?.retentionDays === ent.retentionDays,
      `${caps.body?.data?.retentionDays} vs ${ent.retentionDays}`);

    // Stage an old document record directly in the store so we do not have to
    // wait 30 days. No active job or open review references it.
    const oldId = 'a'.repeat(64);
    const oldAt = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString();
    await store.mutate((state) => {
      state.documents[`${state.orgs[Object.keys(state.orgs)[0]].id}:${oldId}`] = {
        id: oldId, orgId: Object.keys(state.orgs)[0], bytes: 10, createdAt: oldAt, jobs: 0,
      };
      return true;
    });
    const before = Object.keys(store.state.documents).length;
    const purged = await api.purgeExpired();
    check('purgeExpired removes an expired document', purged.documents >= 1, JSON.stringify(purged));
    check('the expired record is gone',
      !Object.keys(store.state.documents).some((k) => k.endsWith(`:${oldId}`)));
    check('purgeExpired removes expired finished jobs', typeof purged.jobs === 'number');
    const after = Object.keys(store.state.documents).length;
    check('purge removed only what had expired', after === before - 1, `${before} -> ${after}`);

    // The audit log survives retention, and records the expiration.
    const auditAfter = await call('GET', '/v1/audit?limit=500', { key: ownerKey });
    check('retention keeps the audit log',
      auditAfter.body?.data?.entries?.some((e) => e.action === 'document.expired' && e.target === oldId));

    // A second call is a no-op: nothing left to expire.
    const again = await api.purgeExpired();
    check('a repeated purge removes nothing more', again.documents === 0 && again.jobs === 0,
      JSON.stringify(again));
  }

  // ---- 24. Sessions: a browser credential that is not an API key ----------
  //
  // A session has to be usable everywhere a key is, has to be able to do
  // nothing a key of the same role could not, and has to stop working the
  // moment it is revoked or expires. Those are the three properties that make
  // it safer than putting a key in a browser, and each is asserted below.
  {
    const minted = await call('POST', '/v1/sessions', { key: ownerKey, body: {} });
    const token = minted.body?.data?.token;
    check('an owner key mints a session', minted.status === 201 && typeof token === 'string',
      `${minted.status} ${JSON.stringify(minted.body).slice(0, 160)}`);
    check('the session token has its own prefix', String(token).startsWith('rls_'),
      String(token).slice(0, 8));
    check('the session carries the caller role by default', minted.body?.data?.role === 'owner',
      `${minted.body?.data?.role}`);
    check('the session states an expiry', typeof minted.body?.data?.expiresAt === 'string',
      JSON.stringify(minted.body?.data).slice(0, 160));

    // The store must hold a digest, never the token itself. This is the one
    // assertion that proves a stolen store.json cannot be replayed.
    const stored = JSON.stringify(store.state);
    check('the store never holds the session token', !stored.includes(token));

    // Usable as a bearer credential on a normal business route.
    const whoami = await call('GET', '/v1/capabilities', { key: token });
    check('a session authenticates like a key', whoami.status === 200, `${whoami.status}`);

    const listed = await call('GET', '/v1/sessions', { key: token });
    check('a session may list sessions', listed.status === 200, `${listed.status}`);
    check('the listing contains the caller session',
      listed.body?.data?.some((s) => s.id === minted.body.data.id));
    check('the session listing never contains a secret',
      !JSON.stringify(listed.body).includes(token));

    // RBAC still applies: a viewer session cannot manage keys.
    const viewerSession = await call('POST', '/v1/sessions', { key: viewerKey, body: {} });
    const viewerToken = viewerSession.body?.data?.token;
    check('a viewer key mints a viewer session',
      viewerSession.status === 201 && viewerSession.body?.data?.role === 'viewer',
      `${viewerSession.status} ${JSON.stringify(viewerSession.body?.data).slice(0, 160)}`);
    const viewerWrite = await call('POST', '/v1/keys', { key: viewerToken, body: { role: 'viewer' } });
    check('a viewer session cannot manage keys',
      viewerWrite.status === 403 && /key:manage/.test(viewerWrite.body.error.message),
      `${viewerWrite.status} ${JSON.stringify(viewerWrite.body).slice(0, 160)}`);

    // The escalation ceiling. An analyst holds document:write but not
    // key:manage, so the only thing between it and an owner session is the
    // rank check — which is exactly what needs proving.
    const escalate = await call('POST', '/v1/sessions', { key: analystKey, body: { role: 'owner' } });
    check('an analyst cannot mint an owner session', escalate.status === 403, `${escalate.status}`);
    check('the escalation refusal names the roles',
      /analyst/.test(escalate.body.error.message) && /owner/.test(escalate.body.error.message),
      JSON.stringify(escalate.body).slice(0, 160));

    // A downgrade is allowed: privilege is capped, not fixed.
    const downgraded = await call('POST', '/v1/sessions', { key: ownerKey, body: { role: 'viewer' } });
    check('an owner may mint a lower-privileged session',
      downgraded.status === 201 && downgraded.body?.data?.role === 'viewer',
      `${downgraded.status} ${JSON.stringify(downgraded.body?.data).slice(0, 160)}`);

    // An unknown role is a 400 naming the vocabulary, not a silent default.
    const badRole = await call('POST', '/v1/sessions', { key: ownerKey, body: { role: 'superuser' } });
    check('an unknown session role is refused', badRole.status === 400, `${badRole.status}`);

    // A malformed token is a 401, and it is not confused with a key.
    const forged = await call('GET', '/v1/capabilities', { key: 'rls_deadbeef_notarealsecret' });
    check('a forged session token is refused', forged.status === 401, `${forged.status}`);

    // Revocation takes effect on the very next request. No cache, by design.
    const revoked = await call('DELETE', `/v1/sessions/${minted.body.data.id}`, { key: token });
    check('a session may revoke itself', revoked.status === 200, `${revoked.status}`);
    const afterRevoke = await call('GET', '/v1/capabilities', { key: token });
    check('a revoked session stops working immediately', afterRevoke.status === 401,
      `${afterRevoke.status}`);

    // Revoking it again is honest rather than an error.
    const twice = await call('DELETE', `/v1/sessions/${minted.body.data.id}`, { key: ownerKey });
    check('revoking a revoked session reports it as already done',
      twice.status === 200 && twice.body?.data?.revoked === false, `${twice.status}`);

    // A viewer session cannot revoke someone else's session.
    const foreign = await call('DELETE', `/v1/sessions/${downgraded.body.data.id}`, { key: viewerToken });
    check('a viewer session cannot revoke another session', foreign.status === 403, `${foreign.status}`);

    // A session id from nowhere is a 404.
    const ghost = await call('DELETE', '/v1/sessions/deadbeefdeadbeefdead', { key: ownerKey });
    check('an unknown session id is a 404', ghost.status === 404, `${ghost.status}`);

    // Audit records both events without ever recording the secret.
    const audit = await call('GET', '/v1/audit?limit=500', { key: ownerKey });
    const actions = audit.body?.data?.entries?.map((e) => e.action) ?? [];
    check('the audit records the session creation', actions.includes('session.created'),
      JSON.stringify([...new Set(actions)]));
    check('the audit records the session revocation', actions.includes('session.revoked'));
    check('the audit never records a session secret',
      !JSON.stringify(audit.body).includes(token));

    // A session is only as live as the key that minted it. Without this, a
    // revoked key would leave every browser session it ever opened working
    // for the session's full lifetime — so "revoke the credential" would be a
    // story rather than a control. A dedicated key is used so the revocation
    // below cannot disturb the keys later blocks rely on.
    const cascadeKey = (await call('POST', '/v1/keys', {
      key: ownerKey, body: { role: 'analyst', label: 'cascade' },
    })).body?.data;
    const cascadeSession = await call('POST', '/v1/sessions', { key: cascadeKey.apiKey, body: {} });
    const cascadeToken = cascadeSession.body?.data?.token;
    const cascadeLive = await call('GET', '/v1/capabilities', { key: cascadeToken });
    check('the session minted by a dedicated key works', cascadeLive.status === 200,
      `${cascadeLive.status}`);

    const killKey = await call('DELETE', `/v1/keys/${cascadeKey.id}`, { key: ownerKey });
    check('the minting key is revoked', killKey.status === 200, `${killKey.status}`);
    const orphaned = await call('GET', '/v1/capabilities', { key: cascadeToken });
    check('revoking the minting key kills the sessions it opened', orphaned.status === 401,
      `${orphaned.status}`);

    // The other half of failing closed: a session whose origin cannot be found
    // is refused rather than trusted because its own record looks intact.
    const dangling = await call('POST', '/v1/sessions', { key: ownerKey, body: {} });
    const danglingToken = dangling.body?.data?.token;
    await store.mutate((state) => {
      state.sessions[dangling.body.data.id].keyId = 'nosuchkeyatall';
      return true;
    });
    const noOrigin = await call('GET', '/v1/capabilities', { key: danglingToken });
    check('a session with no minting key fails closed', noOrigin.status === 401,
      `${noOrigin.status}`);
  }

  // ---- 25. Session expiry, with a clock we control -------------------------
  //
  // Expiry has to be a property of the stored record, not of a timer that
  // happens to be running in this process: a session minted before a restart
  // must still be judged against its own expiry afterwards. Driving a private
  // deployment with a mutable clock proves that directly, without sleeping.
  {
    const expDir = await mkdtemp(join(tmpdir(), 'redactlocal-api-exp-'));
    const expStore = await new JsonStore(expDir).init();
    const expQueue = createQueue({ store: expStore, runner: async () => ({}) });
    let clock = '2026-01-01T00:00:00.000Z';
    const expApi = createApi({
      store: expStore,
      queue: expQueue,
      entitlements: ent,
      pricing: loadPricing(),
      billing,
      now: () => clock,
      // Bootstrap must be open on this private deployment or the block below
      // has no organisation to mint a session against.
      allowRegistration: true,
    });
    const expAddress = await expApi.listen(0, '127.0.0.1');
    const expBase = `http://127.0.0.1:${expAddress.port}`;
    try {
      const boot = await call('POST', '/v1/orgs', { body: { name: 'Expiry Co' }, baseUrl: expBase });
      const expOwner = boot.body?.data?.apiKey;
      check('the expiry deployment bootstraps', boot.status === 201, `${boot.status}`);

      const minted = await call('POST', '/v1/sessions', {
        key: expOwner, body: { ttlMs: 60_000 }, baseUrl: expBase,
      });
      const token = minted.body?.data?.token;
      check('a session with a 60s TTL is minted', minted.status === 201, `${minted.status}`);
      check('the expiry reflects the requested TTL',
        minted.body?.data?.expiresAt === '2026-01-01T00:01:00.000Z',
        `${minted.body?.data?.expiresAt}`);

      const live = await call('GET', '/v1/capabilities', { key: token, baseUrl: expBase });
      check('the session works before its expiry', live.status === 200, `${live.status}`);

      // One millisecond past expiry, the same token is dead.
      clock = '2026-01-01T00:01:00.001Z';
      const dead = await call('GET', '/v1/capabilities', { key: token, baseUrl: expBase });
      check('the session stops working at its expiry', dead.status === 401, `${dead.status}`);

      // The listing derives `expired` rather than storing it.
      const listed = await call('GET', '/v1/sessions', { key: expOwner, baseUrl: expBase });
      const row = listed.body?.data?.[0];
      check('the listing marks the session expired', row?.expired === true, JSON.stringify(row));

      // A caller cannot ask for a TTL beyond the deployment ceiling; the
      // request is clamped rather than refused, and the stored expiry proves it.
      clock = '2026-01-01T00:00:00.000Z';
      const huge = await call('POST', '/v1/sessions', {
        key: expOwner, body: { ttlMs: 365 * 24 * 60 * 60 * 1000 }, baseUrl: expBase,
      });
      const hugeExpiry = Date.parse(huge.body?.data?.expiresAt);
      const ceiling = Date.parse('2026-01-01T00:00:00.000Z') + 7 * 24 * 60 * 60 * 1000;
      check('a requested TTL is clamped to the deployment ceiling', hugeExpiry === ceiling,
        `${huge.body?.data?.expiresAt}`);
    } finally {
      await expApi.close().catch(() => {});
      await expQueue.drain(1000).catch(() => {});
      await expStore.flush().catch(() => {});
      await rm(expDir, { recursive: true, force: true });
    }
  }

  // ---- 26. Per-address rate limiting --------------------------------------
  {
    const rlDir = await mkdtemp(join(tmpdir(), 'redactlocal-api-rl-'));
    const rlStore = await new JsonStore(rlDir).init();
    const rlQueue = createQueue({
      store: rlStore,
      runner: (job, payload) => runRedaction(payload.bytes, payload.selection),
    });

    // Without a trusted proxy the address comes from the socket, and the
    // X-Forwarded-For header must be ignored: honouring it by default would
    // let any caller forge an address and dodge the limit.
    const strict = createApi({
      store: rlStore, queue: rlQueue, entitlements: entitlements(),
      pricing: loadPricing(), billing, rateLimits: { perAddressPerMinute: 3 },
    });
    const strictBase = `http://127.0.0.1:${(await strict.listen(0, '127.0.0.1')).port}`;
    try {
      const statuses = [];
      for (let i = 0; i < 3; i++) {
        statuses.push((await call('GET', '/healthz', { baseUrl: strictBase })).status);
      }
      check('requests under the address limit succeed', statuses.every((s) => s === 200),
        JSON.stringify(statuses));

      const over = await call('GET', '/healthz', { baseUrl: strictBase });
      check('the address limit refuses the next request', over.status === 429, `${over.status}`);
      check('the refusal is coded rate_limited', over.body?.error?.code === 'rate_limited',
        JSON.stringify(over.body).slice(0, 160));
      check('the refusal carries a retry-after header', over.headers.get('retry-after') !== null,
        String(over.headers.get('retry-after')));

      const forged = await call('GET', '/healthz', {
        baseUrl: strictBase, headers: { 'x-forwarded-for': '203.0.113.9' },
      });
      check('X-Forwarded-For is ignored without a trusted proxy', forged.status === 429,
        `${forged.status}`);
    } finally {
      await strict.close().catch(() => {});
    }

    // With trustedProxy stated, each forwarded address gets its own bucket.
    const proxied = createApi({
      store: rlStore, queue: rlQueue, entitlements: entitlements(),
      pricing: loadPricing(), billing, trustedProxy: true,
      rateLimits: { perAddressPerMinute: 2 },
    });
    const proxiedBase = `http://127.0.0.1:${(await proxied.listen(0, '127.0.0.1')).port}`;
    try {
      const one = { 'x-forwarded-for': '198.51.100.1' };
      for (let i = 0; i < 2; i++) {
        const r = await call('GET', '/healthz', { baseUrl: proxiedBase, headers: one });
        check(`forwarded client request ${i + 1} is under its limit`, r.status === 200, `${r.status}`);
      }
      const blocked = await call('GET', '/healthz', { baseUrl: proxiedBase, headers: one });
      check('a forwarded client is limited on its own bucket', blocked.status === 429,
        `${blocked.status}`);
      const other = await call('GET', '/healthz', {
        baseUrl: proxiedBase, headers: { 'x-forwarded-for': '198.51.100.2' },
      });
      check('a different forwarded client has its own bucket', other.status === 200,
        `${other.status}`);
    } finally {
      await proxied.close().catch(() => {});
      await rlQueue.drain(5000).catch(() => {});
      await rlStore.flush().catch(() => {});
      await rm(rlDir, { recursive: true, force: true });
    }
  }

  // ---- 27. Batch cancel, retry and report --------------------------------
  //
  // A serial queue is what makes cancellation meaningful: with concurrency 1
  // the second job is still queued while the first runs, so the route can be
  // shown to withdraw exactly the part that had not started and to name the
  // part that had. The runner is gated, so the first job cannot finish before
  // the assertions run.
  {
    const gateDir = await mkdtemp(join(tmpdir(), 'redactlocal-api-gate-'));
    const gateStore = await new JsonStore(gateDir).init();
    let openGate = null;
    const gate = new Promise((resolve) => { openGate = resolve; });
    const gateQueue = createQueue({
      store: gateStore,
      concurrency: 1,
      runner: async (job, payload) => {
        await gate;
        return runRedaction(payload.bytes, payload.selection);
      },
    });
    const gateApi = createApi({
      store: gateStore, queue: gateQueue, entitlements: ent,
      pricing: loadPricing(), billing, allowRegistration: true,
    });
    const gateBase = `http://127.0.0.1:${(await gateApi.listen(0, '127.0.0.1')).port}`;

    try {
      const boot = await call('POST', '/v1/orgs', { baseUrl: gateBase, body: { name: 'Gate Co' } });
      const gateKey = boot.body.data.apiKey;

      const up = await call('POST', '/v1/documents', {
        baseUrl: gateBase, key: gateKey, raw: Buffer.from(text.bytes),
      });
      check('a cancel-test document uploads', up.status === 201, `${up.status}`);
      const gateDocId = up.body.data.documentId;

      const created = await call('POST', '/v1/batches', {
        baseUrl: gateBase, key: gateKey,
        body: { documentIds: [gateDocId, gateDocId], terms: [secret] },
      });
      check('the gated batch is created', created.status === 202, `${created.status}`);
      const gateBatch = created.body.data;

      // First job holds the only slot; the second never started.
      const cancel = await call('POST', `/v1/batches/${gateBatch.id}/cancel`, {
        baseUrl: gateBase, key: gateKey,
      });
      check('a partially started batch can be partially cancelled', cancel.status === 200,
        `${cancel.status} ${JSON.stringify(cancel.body).slice(0, 200)}`);
      check('exactly the queued job is withdrawn', cancel.body?.data?.cancelled === 1,
        JSON.stringify(cancel.body?.data?.cancelled));
      check('the running job is reported as not cancellable', cancel.body?.data?.running === 1,
        JSON.stringify(cancel.body?.data?.running));
      const refusedJob = (cancel.body?.data?.jobs ?? []).find((j) => j.status === 'refused');
      check('a withdrawn job is refused rather than deleted', Boolean(refusedJob),
        JSON.stringify((cancel.body?.data?.jobs ?? []).map((j) => j.status)));
      check('the withdrawn job carries a cancellation error',
        refusedJob?.error?.code === 'cancelled', JSON.stringify(refusedJob?.error));

      // The selection is never persisted, so a retry has to restate it. An
      // empty body is a refusal, not an implicit repeat of the last request.
      const retryNoSelect = await call('POST', `/v1/batches/${gateBatch.id}/retry`, {
        baseUrl: gateBase, key: gateKey, body: {},
      });
      check('retry without a selection is refused', retryNoSelect.status === 400,
        `${retryNoSelect.status}`);

      const retry = await call('POST', `/v1/batches/${gateBatch.id}/retry`, {
        baseUrl: gateBase, key: gateKey, body: { terms: [secret] },
      });
      check('a retry is accepted', retry.status === 202,
        `${retry.status} ${JSON.stringify(retry.body).slice(0, 200)}`);
      check('the retry re-enqueued only the withdrawn job', retry.body?.data?.retried === 1,
        JSON.stringify(retry.body?.data?.retried));
      check('the retry names the attempt it replaces',
        (retry.body?.data?.jobs ?? []).some((j) => j.retriedFrom === refusedJob?.id),
        JSON.stringify((retry.body?.data?.jobs ?? []).map((j) => j.retriedFrom)));
      check('the superseded attempt leaves the live job list',
        !(retry.body?.data?.jobs ?? []).some((j) => j.id === refusedJob?.id),
        JSON.stringify((retry.body?.data?.jobs ?? []).map((j) => j.id)));

      openGate();
      await gateQueue.drain(15000);

      const fetched = await call('GET', `/v1/batches/${gateBatch.id}`, {
        baseUrl: gateBase, key: gateKey,
      });
      check('the retried batch completes', fetched.body?.data?.status === 'complete',
        fetched.body?.data?.status);

      const report = await call('GET', `/v1/batches/${gateBatch.id}/report`, {
        baseUrl: gateBase, key: gateKey,
      });
      check('a batch report is readable', report.status === 200, `${report.status}`);
      const manifest = report.body?.data ?? {};
      check('the manifest covers every live job',
        Array.isArray(manifest.documents) && manifest.documents.length === 2,
        JSON.stringify(manifest.documents?.length));
      check('the manifest carries per-check outcomes',
        (manifest.documents ?? []).every((d) => d.checks !== null
          && JSON.stringify(d.checks).includes('text-extraction')),
        JSON.stringify((manifest.documents ?? []).map((d) => typeof d.checks)));
      check('the manifest records the verdict',
        (manifest.documents ?? []).every((d) => d.verificationStatus === 'VERIFIED'),
        JSON.stringify((manifest.documents ?? []).map((d) => d.verificationStatus)));
      check('the manifest names the engine and policy versions',
        typeof manifest.engineVersion === 'string' && typeof manifest.policyVersion === 'string');
      check('the manifest never contains the literal', !JSON.stringify(report.body).includes(secret));

      // With nothing left in flight, both operations have nothing to act on.
      const cancelDone = await call('POST', `/v1/batches/${gateBatch.id}/cancel`, {
        baseUrl: gateBase, key: gateKey,
      });
      check('a finished batch refuses cancellation', cancelDone.status === 409, `${cancelDone.status}`);
      const retryDone = await call('POST', `/v1/batches/${gateBatch.id}/retry`, {
        baseUrl: gateBase, key: gateKey, body: { terms: [secret] },
      });
      check('a clean batch refuses a retry', retryDone.status === 409, `${retryDone.status}`);

      // RBAC and authentication.
      const viewerMint = await call('POST', '/v1/keys', {
        baseUrl: gateBase, key: gateKey, body: { role: 'viewer', label: 'gate-viewer' },
      });
      const gateViewer = viewerMint.body.data.apiKey;
      const asViewer = await call('POST', `/v1/batches/${gateBatch.id}/cancel`, {
        baseUrl: gateBase, key: gateViewer,
      });
      check('a viewer cannot cancel a batch', asViewer.status === 403, `${asViewer.status}`);
      const anon = await call('POST', `/v1/batches/${gateBatch.id}/cancel`, { baseUrl: gateBase });
      check('cancellation requires authentication', anon.status === 401, `${anon.status}`);

      const auditGate = await call('GET', '/v1/audit?limit=500', { baseUrl: gateBase, key: gateKey });
      const gateActions = auditGate.body.data.entries.map((e) => e.action);
      check('the audit records the cancellation', gateActions.includes('batch.cancelled'),
        JSON.stringify([...new Set(gateActions)]));
      check('the audit records the retry', gateActions.includes('batch.retried'),
        JSON.stringify([...new Set(gateActions)]));
    } finally {
      openGate();
      await gateApi.close().catch(() => {});
      await gateQueue.drain(5000).catch(() => {});
      await gateStore.flush().catch(() => {});
      await rm(gateDir, { recursive: true, force: true });
    }
  }

  console.log(`${passed} passed, ${problems} failed  — API contract`);
} finally {
  await api.close().catch(() => {});
  await queue.drain(5000).catch(() => {});
  await store.flush().catch(() => {});
  await rm(dir, { recursive: true, force: true });
}

process.exitCode = problems === 0 ? 0 : 1;
