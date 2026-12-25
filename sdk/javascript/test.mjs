// JavaScript SDK test.
//
// Runs the shipped client against a real server on an ephemeral loopback port,
// with the real redaction engine behind it. Nothing is mocked: a pass here
// means the SDK's envelope handling, error mapping, polling and download paths
// all agree with the HTTP layer that actually ships.
//
// The negative cases carry most of the weight. A client that reported success
// on a 404, or swallowed a FAILED verification report, would be more dangerous
// than no client at all — so every one of those is asserted explicitly.

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createApi } from '../../server/api.mjs';
import { JsonStore } from '../../server/store.mjs';
import { createQueue } from '../../server/jobs.mjs';
import { createBilling } from '../../server/billing.mjs';
import { runRedaction } from '../../server/runner.mjs';
import { entitlementsFor, loadPricing, EDITIONS } from '../../config/editions.mjs';
import { basicText, buildDoc, serializeDoc } from '../../test/helpers/fixtures.mjs';
import { RedactLocalClient, RedactLocalError } from './redact-local.js';

let problems = 0;
let passed = 0;

function check(name, condition, detail) {
  if (condition) { passed++; return; }
  problems++;
  console.log(`FAIL  ${name}${detail ? ' — ' + detail : ''}`);
}

const dir = await mkdtemp(join(tmpdir(), 'redactlocal-sdkjs-'));
const store = await new JsonStore(dir).init();
const queue = createQueue({
  store,
  runner: (job, payload) => runRedaction(payload.bytes, payload.selection),
  concurrency: 1,
});
const api = createApi({
  store,
  queue,
  entitlements: entitlementsFor(EDITIONS.ENTERPRISE, { includedRedactionsPerMonth: 50 }),
  pricing: loadPricing(),
  billing: createBilling({}),
  allowRegistration: true,
});

const address = await api.listen(0, '127.0.0.1');
const baseUrl = `http://127.0.0.1:${address.port}`;

try {
  const fixture = basicText();
  const pdf = fixture.bytes;

  // ---- 1. Unauthenticated surface ---------------------------------------
  {
    const anon = new RedactLocalClient({ baseUrl });
    const health = await anon.health();
    check('health needs no key', health.status === 'ok', JSON.stringify(health));
    check('health reports the engine version', typeof health.engineVersion === 'string');

    let error = null;
    try { await anon.capabilities(); } catch (err) { error = err; }
    check('an unauthenticated call raises', error instanceof RedactLocalError, String(error));
    check('the error carries the server code', error && error.code === 'unauthorized', error && error.code);
    check('the error carries the HTTP status', error && error.status === 401, String(error && error.status));
    check('the error carries a request id', Boolean(error && error.requestId), String(error && error.requestId));
  }

  // ---- 2. Bootstrap and capabilities ------------------------------------
  const owner = new RedactLocalClient({ baseUrl });
  {
    const org = await owner.register('SDK test tenant');
    // Key ids are bare hex, not prefixed: `mintKey()` keeps the id and the
    // secret separated by underscores precisely so the presented key can be
    // split unambiguously, and a prefix on the id would reintroduce that bug.
    check('registration returns a key id',
      typeof org.keyId === 'string' && /^[0-9a-f]+$/.test(org.keyId), String(org.keyId));
    check('registration returns the plaintext key once', typeof org.apiKey === 'string'
      && org.apiKey.startsWith('rlk_'), String(org.apiKey && org.apiKey.slice(0, 8)));
    owner.apiKey = org.apiKey;

    const caps = await owner.capabilities();
    check('capabilities names the edition', typeof caps.edition === 'string', String(caps.edition));
    check('capabilities states OCR is absent', caps.ocrProvider === false, String(caps.ocrProvider));
    check('capabilities states the check count', caps.verificationChecks === 14,
      String(caps.verificationChecks));

    const keys = await owner.listKeys();
    check('the key list includes the bootstrap key', keys.some((k) => k.id === org.keyId));
  }

  // ---- 3. Upload and download -------------------------------------------
  let documentId;
  {
    const up = await owner.upload(pdf);
    documentId = up.documentId;
    check('upload returns a content id', /^[0-9a-f]{64}$/.test(documentId), documentId);
    check('upload reports the byte count', up.bytes === pdf.length, `${up.bytes} vs ${pdf.length}`);

    const again = await owner.upload(pdf);
    check('re-uploading identical bytes is idempotent', again.documentId === documentId);

    const back = await owner.download(documentId);
    check('download returns bytes', back instanceof Uint8Array, typeof back);
    check('download round-trips the file', back.length === pdf.length, `${back.length} vs ${pdf.length}`);
    check('downloaded bytes are a PDF', Buffer.from(back.subarray(0, 5)).toString('latin1') === '%PDF-');

    // Upload a distinct PDF to delete; deleting the shared fixture would
    // break every block below that depends on it. The content hash differs
    // because the text carries a unique stamp.
    const tempPdf = serializeDoc(buildDoc([{
      content: `BT /F1 12 Tf 72 700 Td (SDK delete candidate ${Date.now()}) Tj ET`,
    }]));
    const { documentId: tempId } = await owner.upload(tempPdf);
    check('a distinct document uploads for deletion', tempId !== documentId);
    const removed = await owner.deleteDocument(tempId);
    check('a document can be deleted', removed.deleted === true && removed.documentId === tempId,
      JSON.stringify(removed));
    let gone = null;
    try { await owner.download(tempId); } catch (err) { gone = err; }
    check('a deleted document is a 404', gone && gone.status === 404, String(gone && gone.status));
  }

  // ---- 4. Redaction, polling, report, output -----------------------------
  {
    const job = await owner.redact({ documentId, terms: ['Acme Corporation'] });
    check('redact returns a job id', typeof job.id === 'string' && job.id.startsWith('job_'), String(job.id));
    check('redact returns immediately', job.status === 'queued' || job.status === 'running', job.status);

    const finished = await owner.waitForJob(job.id, { intervalMs: 20, maxIntervalMs: 100 });
    check('the job reaches a terminal state', finished.status === 'succeeded', finished.status);
    check('a succeeded job has an output id', /^[0-9a-f]{64}$/.test(finished.result.outputId),
      String(finished.result));

    const report = await owner.getReport(job.id);
    check('the report has a status', report.status === 'VERIFIED', report.status);
    // Fourteen governing checks plus the supplementary reconstruction guard,
    // which the engine may append and which is never counted in the advertised
    // figure. Assert the governing ids are present exactly once each.
    const checkIds = report.checks.map((c) => c.id);
    const GOVERNING = [
      'text-extraction', 'raw-byte-scan', 'decoded-stream-scan', 'metadata-inspection',
      'annotation-inspection', 'form-inspection', 'attachment-inspection', 'image-region',
      'ocr-layer', 'object-reachability', 'incremental-history', 'output-integrity',
      'independent-parser', 'file-open',
    ];
    check('the report carries all fourteen governing checks',
      GOVERNING.every((id) => checkIds.filter((x) => x === id).length === 1),
      JSON.stringify(checkIds));
    check('the report is bounded to the governing set plus the supplementary guard',
      checkIds.every((id) => GOVERNING.includes(id) || id === 'reconstruction-completeness'),
      JSON.stringify(checkIds));

    const text = await owner.getReportText(job.id);
    check('the text report is text', typeof text === 'string' && text.length > 0, typeof text);
    check('the text report names the status', /VERIFIED/.test(text));

    const out = await owner.download(finished.result.outputId);
    const body = Buffer.from(out).toString('latin1');
    check('the output is a PDF', body.startsWith('%PDF-'));
    check('the redacted term is gone from the output', !body.includes('Acme Corporation'));
  }

  // ---- 5. One-call convenience and refusal semantics ---------------------
  {
    const result = await owner.redactPdf(pdf, { terms: ['jane.doe@example.com'] },
      { poll: { intervalMs: 20, maxIntervalMs: 100 } });
    const body = Buffer.from(result.bytes).toString('latin1');
    check('redactPdf returns bytes', result.bytes instanceof Uint8Array);
    check('redactPdf returns a VERIFIED report', result.report.status === 'VERIFIED', result.report.status);
    check('redactPdf removed the secret', !body.includes('jane.doe@example.com'));

    // A refused selection must not silently produce nothing.
    let error = null;
    try {
      await owner.redactPdf(pdf, { terms: [] }, { poll: { intervalMs: 20, maxIntervalMs: 100 } });
    } catch (err) { error = err; }
    check('an empty selection is refused', error instanceof RedactLocalError, String(error));
    check('the refusal carries the server code', error && error.code === 'bad_request', error && error.code);
  }

  // ---- 6. Idempotency ----------------------------------------------------
  {
    const key = 'sdk-test-idem-1';
    const first = await owner.redact({ documentId, terms: ['Acme'], idempotencyKey: key });
    const second = await owner.redact({ documentId, terms: ['Acme'], idempotencyKey: key });
    check('an idempotency key returns the same job', first.id === second.id, `${first.id} vs ${second.id}`);
  }

  // ---- 7. Discovery ------------------------------------------------------
  {
    const found = await owner.discover(documentId);
    check('discovery returns a findings array', Array.isArray(found.findings), typeof found.findings);
    check('discovery finds the email', found.findings.some((f) => f.type === 'email'),
      JSON.stringify(found.findings.map((f) => f.type)));
    const typed = await owner.discover(documentId, { types: ['credit_card'] });
    check('a type filter is honoured', typed.findings.every((f) => f.type === 'credit_card'),
      JSON.stringify(typed.findings.map((f) => f.type)));
  }

  // ---- 8. Review workflow -------------------------------------------------
  {
    const review = await owner.createReview({ documentId });
    check('a review is created open', review.status === 'open', review.status);
    check('a review lists candidates', Array.isArray(review.candidates) && review.candidates.length > 0,
      String(review.candidates && review.candidates.length));
    check('a review starts unassigned', review.assignedTo === null, String(review.assignedTo));
    check('a review starts with no comments', Array.isArray(review.comments)
      && review.comments.length === 0, JSON.stringify(review.comments));

    const first = review.candidates[0];

    // Assignment
    const analyst = await owner.createKey({ role: 'analyst', label: 'sdk reviewer' });
    const assigned = await owner.assignReview(review.id, analyst.id);
    check('a review can be assigned', assigned.assignedTo === analyst.id, String(assigned.assignedTo));
    check('assignment records who assigned it', typeof assigned.assignedBy === 'string');
    const pooled = await owner.assignReview(review.id, null);
    check('a review can be returned to the pool', pooled.assignedTo === null);

    const mine = await owner.listReviews({ unassigned: true });
    check('the unassigned queue lists it', mine.items.some((r) => r.id === review.id));
    await owner.assignReview(review.id, analyst.id);
    const assignedList = await owner.listReviews({ assignedTo: analyst.id });
    check('the assigned filter finds it', assignedList.items.some((r) => r.id === review.id));

    // Single decision
    const decided = await owner.decide(review.id, [{ candidateId: first.id, decision: 'accepted' }]);
    const target = decided.candidates.find((c) => c.id === first.id);
    check('a decision is recorded', target.decision === 'accepted', target.decision);
    check('a decision is attributed', typeof target.decidedBy === 'string', String(target.decidedBy));
    check('the complaint summary counts it',
      decided.candidates.filter((c) => c.decision === 'accepted').length === 1);

    // Comments
    const commented = await owner.addComment(review.id, 'Checked against the invoice header');
    const comment = commented.comments[0];
    check('a comment is stored', commented.comments.length === 1);
    check('a comment keeps its text', comment.body === 'Checked against the invoice header', comment.body);
    check('a comment is attributed', typeof comment.authorId === 'string');
    check('an unpinned comment has a null candidate', comment.candidateId === null);

    const pinned = await owner.addComment(review.id, 'This one is a false positive',
      { candidateId: first.id });
    check('a pinned comment records its candidate',
      pinned.comments.some((c) => c.candidateId === first.id));

    const listed = await owner.listComments(review.id);
    check('the comment list matches the review', listed.length === 2, String(listed.length));

    let error = null;
    try { await owner.addComment(review.id, ''); } catch (err) { error = err; }
    check('an empty comment is refused', error && error.code === 'bad_request', error && error.code);

    error = null;
    try { await owner.addComment(review.id, 'x', { candidateId: 'c999' }); } catch (err) { error = err; }
    check('a comment pinned to a nonexistent candidate is refused',
      error && error.code === 'bad_request', error && error.code);

    const deleted = await owner.deleteComment(review.id, comment.id);
    check('the author can delete a comment', deleted.deleted === true);
    const afterDelete = await owner.listComments(review.id);
    check('a deleted comment is gone', !afterDelete.some((c) => c.id === comment.id));

    // Bulk decisions. The fixture has exactly one candidate (an email), and the
    // earlier single decision already accepted it, so a pending-only bulk on
    // that type must match nothing and be refused — that is the behaviour to
    // lock in before exercising a real bulk change.
    error = null;
    try { await owner.decideBulk(review.id, { decision: 'rejected', types: ['email'] }); }
    catch (err) { error = err; }
    check('a pending-only bulk cannot re-decide an already-accepted candidate',
      error && error.code === 'bad_request', error && error.code);

    // With onlyPending:false the same selector does re-decide it, explicitly.
    const reDecided = await owner.decideBulk(review.id, {
      decision: 'rejected', types: ['email'], onlyPending: false,
    });
    const emails = reDecided.candidates.filter((c) => c.type === 'email');
    check('a bulk decision by type applies to every match when re-deciding is explicit',
      emails.every((c) => c.decision === 'rejected'), JSON.stringify(emails.map((c) => c.decision)));

    error = null;
    try { await owner.decideBulk(review.id, { decision: 'accepted' }); } catch (err) { error = err; }
    check('a bulk decision without a selector is refused',
      error && error.code === 'bad_request', error && error.code);
    check('the refusal names the missing selector',
      error && /selector/.test(error.message), error && error.message);

    error = null;
    try { await owner.decideBulk(review.id, { decision: 'rejected', types: ['email'] }); }
    catch (err) { error = err; }
    check('a bulk decision that would change nothing is refused, not reported as success',
      error && error.code === 'bad_request', error && error.code);

    // Apply. Every candidate is currently rejected, so the server must refuse:
    // an applied review with nothing accepted would be a redaction that deletes
    // nothing.
    error = null;
    try { await owner.applyReview(review.id); } catch (err) { error = err; }
    check('apply with nothing accepted is refused',
      error && error.code === 'bad_request', error && error.code);

    // Accept the candidate again, then apply for real.
    await owner.decide(review.id, [{ candidateId: first.id, decision: 'accepted' }]);
    const applied = await owner.applyReview(review.id);
    check('apply returns a job', typeof applied.job.id === 'string', String(applied.job && applied.job.id));
    check('apply closes the review', applied.review.status === 'applied', applied.review.status);
    const appliedJob = await owner.waitForJob(applied.job.id, { intervalMs: 20, maxIntervalMs: 100 });
    check('the applied job succeeds', appliedJob.status === 'succeeded', appliedJob.status);

    const appliedReport = await owner.getReport(appliedJob.id);
    check('the applied job verifies', appliedReport.status === 'VERIFIED', appliedReport.status);

    error = null;
    try { await owner.addComment(review.id, 'too late'); } catch (err) { error = err; }
    check('a closed review refuses new comments', error && error.code === 'conflict', error && error.code);
    error = null;
    try { await owner.decideBulk(review.id, { decision: 'accepted', types: ['email'] }); }
    catch (err) { error = err; }
    check('a closed review refuses bulk decisions', error && error.code === 'conflict', error && error.code);
  }

  // ---- 9. Batches --------------------------------------------------------
  {
    const batch = await owner.createBatch({ documentIds: [documentId], terms: ['Acme'] });
    check('a batch is created', typeof batch.id === 'string' && batch.id.startsWith('bat_'), String(batch.id));
    check('a batch reports counts', batch.counts && batch.counts.total === 1, JSON.stringify(batch.counts));

    const fetched = await owner.getBatch(batch.id);
    check('a batch can be re-read', fetched.id === batch.id);

    let error = null;
    try { await owner.createBatch({ documentIds: [] }); } catch (err) { error = err; }
    check('an empty batch is refused', error && error.code === 'bad_request', error && error.code);

    // A settled batch is the honest place to assert the refusal paths: the
    // cancellation itself is proven in the API suite, against a queue deliberately
    // held open. Here the point is that the client surfaces the refusal as a
    // typed error instead of reporting success.
    await owner.waitForJob(batch.jobs[0].id, { timeoutMs: 15000 }).catch(() => {});
    error = null;
    try { await owner.cancelBatch(batch.id); } catch (err) { error = err; }
    check('a finished batch refuses cancellation', error && error.code === 'conflict',
      error && error.code);

    error = null;
    try { await owner.retryBatch(batch.id, { terms: ['Acme'] }); } catch (err) { error = err; }
    check('a clean batch refuses a retry', error && error.code === 'conflict', error && error.code);

    const report = await owner.getBatchReport(batch.id);
    check('a batch report is readable', typeof report.batch?.id === 'string'
      && report.batch.id === batch.id, JSON.stringify(report.batch?.id));
    check('the report carries one entry per document',
      Array.isArray(report.documents) && report.documents.length === 1,
      JSON.stringify(report.documents?.length));
    // Report checks are `{id, status, detail}` — the id is the check's name.
    check('the report carries per-check outcomes',
      report.documents.every((d) => Array.isArray(d.checks)
        && d.checks.some((c) => c.id === 'text-extraction')),
      JSON.stringify(report.documents.map((d) => (Array.isArray(d.checks) ? d.checks.length : d.checks))));
    check('the report never carries the literal', !JSON.stringify(report).includes('Acme'));
  }

  // ---- 10. Tenancy isolation --------------------------------------------
  {
    const stranger = new RedactLocalClient({ baseUrl });
    // A second tenant cannot be created on this deployment, so mint a key from
    // a different org directly in the store and prove the API hides documents.
    const { mintKey } = await import('../../server/auth.mjs');
    const minted = mintKey();
    await store.mutate((state) => {
      state.orgs.org_stranger = { id: 'org_stranger', name: 'Stranger', edition: 'enterprise', createdAt: new Date().toISOString() };
      state.keys[minted.id] = {
        id: minted.id, orgId: 'org_stranger', role: 'owner', label: 'stranger',
        salt: minted.salt, hash: minted.hash, createdAt: new Date().toISOString(),
      };
      return true;
    });
    stranger.apiKey = minted.plaintext;

    let error = null;
    try { await stranger.download(documentId); } catch (err) { error = err; }
    check('a foreign document is a 404, not a 403', error && error.status === 404,
      String(error && error.status));
    check('the 404 does not confirm existence', error && error.code === 'not_found', error && error.code);

    error = null;
    try { await stranger.discover(documentId); } catch (err) { error = err; }
    check('a foreign document cannot be discovered', error && error.status === 404,
      String(error && error.status));
  }

  // ---- 11. Transport failure --------------------------------------------
  {
    const dead = new RedactLocalClient({ baseUrl: 'http://127.0.0.1:1', apiKey: 'rlk_x_y', timeoutMs: 1500 });
    let error = null;
    try { await dead.health(); } catch (err) { error = err; }
    check('an unreachable server raises a typed error', error instanceof RedactLocalError, String(error));
    check('a transport failure reports status 0', error && error.status === 0, String(error && error.status));
    check('a transport failure is coded as such', error && error.code === 'transport_error',
      error && error.code);
  }

  // ---- 12. Pagination metadata ------------------------------------------
  {
    const jobs = await owner.listJobs({ limit: 2 });
    check('a job list returns items and a total', Array.isArray(jobs.items) && typeof jobs.total === 'number',
      JSON.stringify({ items: jobs.items.length, total: jobs.total }));
    check('the limit is honoured', jobs.items.length <= 2, String(jobs.items.length));

    const reviews = await owner.listReviews({ limit: 1 });
    check('a review list returns a total', typeof reviews.total === 'number', String(reviews.total));
  }

  // ---- 13. Account surfaces ---------------------------------------------
  {
    const usage = await owner.usage();
    check('usage reports a period', typeof usage.period === 'string', String(usage.period));
    check('usage counts documents', typeof usage.documents === 'number', String(usage.documents));

    const metrics = await owner.metrics();
    check('metrics reports counts', metrics && typeof metrics.documents === 'number' && typeof metrics.jobs.total === 'number', JSON.stringify(metrics).slice(0, 120));
    check('metrics carries no document content', !JSON.stringify(metrics).includes('Acme Corporation'));

    const audit = await owner.audit({ limit: 5 });
    check('audit returns entries', Array.isArray(audit.entries), typeof audit.entries);
    check('the audit chain is reported verified', audit.chain && audit.chain.verified === true,
      JSON.stringify(audit.chain));

    const chainText = JSON.stringify(audit);
    check('the audit never carries the redacted literal', !chainText.includes('Acme Corporation'));

    const pricing = await owner.pricing();
    check('pricing names an edition', typeof pricing.edition === 'string', String(pricing.edition));

    const billing = await owner.billing();
    check('billing describes itself', billing && typeof billing === 'object',
      JSON.stringify(Object.keys(billing || {})));
  }

  // ---- 14. Sessions -----------------------------------------------------
  //
  // A session is the credential a browser carries instead of an API key, so
  // the properties worth proving are the ones that make it safer: it works as
  // a bearer credential, it is never echoed back by the API, and revoking it
  // takes effect on the next request.
  {
    const minted = await owner.createSession({ ttlMs: 60_000 });
    check('a session is minted',
      typeof minted.token === 'string' && minted.token.startsWith('rls_'),
      String(minted.token && minted.token.slice(0, 8)));
    check('the session carries the caller role', minted.role === 'owner', String(minted.role));
    check('the session states an expiry', typeof minted.expiresAt === 'string',
      String(minted.expiresAt));

    // The token is a bearer credential in its own right: a fresh client with
    // no API key at all must be able to work with it.
    const browser = new RedactLocalClient({ baseUrl, apiKey: minted.token });
    const caps = await browser.capabilities();
    check('a session authenticates a client', typeof caps.edition === 'string',
      JSON.stringify(caps).slice(0, 120));

    const sessions = await owner.listSessions();
    check('sessions can be listed', Array.isArray(sessions), typeof sessions);
    check('the listing never contains a session secret',
      !JSON.stringify(sessions).includes(minted.token));

    const ended = await owner.revokeSession(minted.id);
    check('a session can be revoked', ended.revoked === true, JSON.stringify(ended));

    let error = null;
    try { await browser.capabilities(); } catch (err) { error = err; }
    check('a revoked session is refused', error && error.code === 'unauthorized',
      error && error.code);
  }

  console.log(`${passed} passed, ${problems} failed  — JavaScript SDK`);
} finally {
  await queue.drain(5000).catch(() => {});
  await store.flush().catch(() => {});
  await api.close().catch(() => {});
  await rm(dir, { recursive: true, force: true });
}

process.exitCode = problems === 0 ? 0 : 1;
