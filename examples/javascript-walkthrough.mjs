// Worked example: redact a synthetic invoice through the HTTP API with the
// JavaScript SDK.
//
// Self-contained. It starts the real server (server/index.mjs) as a child
// process on an ephemeral loopback port with a throwaway data directory,
// bootstraps a tenant, then drives the SDK through:
//
//   upload -> redact -> poll -> verify report -> download -> assert the secret
//   is gone -> review workflow (discover, assign, comment, bulk decide, apply)
//
// Run from the repository root:
//
//   node examples/javascript-walkthrough.mjs

import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { RedactLocalClient, RedactLocalError } from '../sdk/javascript/redact-local.js';
import { basicText } from '../test/helpers/fixtures.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const dataDir = await mkdtemp(join(tmpdir(), 'redactlocal-example-'));

/** Ask the OS for a free loopback port. */
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

/** Start server/index.mjs on a free port and resolve once it announces itself. */
async function startServer() {
  const port = await freePort();
  const env = {
    ...process.env,
    REDACTLOCAL_PORT: String(port),
    REDACTLOCAL_HOST: '127.0.0.1',
    REDACTLOCAL_DATA: dataDir,
    REDACTLOCAL_EDITION: 'enterprise',
    REDACTLOCAL_ALLOW_REG: '1',
  };
  const child = spawn(process.execPath, [join(ROOT, 'server', 'index.mjs')], {
    cwd: ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return new Promise((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => reject(new Error('server did not start in time')), 15_000);
    child.stdout.on('data', (chunk) => {
      out += chunk.toString();
      const m = out.match(/http:\/\/[0-9.]+:\d+/);
      if (m) { clearTimeout(timer); resolve({ child, baseUrl: m[0] }); }
    });
    child.stderr.on('data', (chunk) => process.stderr.write(chunk));
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`server exited before announcing a port (code ${code})`));
    });
  });
}

const { child, baseUrl } = await startServer();
console.log(`server: ${baseUrl}`);

try {
  // ---- bootstrap a tenant ------------------------------------------------
  const client = new RedactLocalClient({ baseUrl });
  const org = await client.register('example tenant');
  client.apiKey = org.apiKey;
  console.log(`tenant: ${org.orgId} (key id ${org.keyId})`);

  const caps = await client.capabilities();
  console.log(`edition: ${caps.edition}, verification checks: ${caps.verificationChecks}, OCR provider: ${caps.ocrProvider}`);

  // ---- synthetic PDF -----------------------------------------------------
  // A fixture built in-process: no real document is ever involved.
  const pdf = basicText().bytes;
  console.log(`input: ${pdf.length} bytes`);

  // ---- 1. One-call redact -------------------------------------------------
  const result = await client.redactPdf(pdf, { terms: ['Acme Corporation'] }, {
    poll: { intervalMs: 25, maxIntervalMs: 100 },
  });
  console.log(`report: ${result.report.status} (${result.report.checks.length} check records)`);
  if (result.report.status === 'FAILED') throw new Error('verification failed');
  const outText = Buffer.from(result.bytes).toString('latin1');
  console.log(`secret removed: ${!outText.includes('Acme Corporation')}`);

  // ---- 2. Review workflow --------------------------------------------------
  const { documentId } = await client.upload(pdf);
  const review = await client.createReview({ documentId });
  console.log(`review: ${review.id} (${review.candidates.length} candidate(s))`);

  const analyst = await client.createKey({ role: 'analyst', label: 'example reviewer' });
  await client.assignReview(review.id, analyst.id);
  console.log(`assigned to ${analyst.id}`);

  const first = review.candidates[0];
  await client.addComment(review.id, 'Example note on the candidate', { candidateId: first.id });
  const comments = await client.listComments(review.id);
  console.log(`comments: ${comments.length}`);

  const decided = await client.decideBulk(review.id, { decision: 'accepted', types: [first.type] });
  console.log(`accepted by bulk: ${decided.candidates.filter((c) => c.decision === 'accepted').length}`);

  const applied = await client.applyReview(review.id);
  const appliedJob = await client.waitForJob(applied.job.id, { intervalMs: 25, maxIntervalMs: 100 });
  console.log(`applied review job: ${appliedJob.status}`);

  // ---- 3. Refusals are typed, not silent ---------------------------------
  try {
    await client.decideBulk(review.id, { decision: 'accepted', types: [first.type] });
    console.log('unexpected: a closed review accepted a bulk decision');
  } catch (err) {
    if (err instanceof RedactLocalError) {
      console.log(`refused as expected: ${err.code} (HTTP ${err.status})`);
    } else {
      throw err;
    }
  }
} finally {
  child.kill();
  await new Promise((resolve) => child.once('exit', resolve));
  await rm(dataDir, { recursive: true, force: true });
}
