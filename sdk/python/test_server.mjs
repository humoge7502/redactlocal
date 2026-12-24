// Minimal server harness for the Python SDK test.
//
// Starts the real API on an ephemeral loopback port with the real engine behind
// it, writes a single JSON line describing where to reach it, then stays alive
// until the parent kills it (or stdin closes). The Python test spawns this,
// reads the line, drives the client against it, and terminates the process.
//
// Prints exactly one line to stdout: {"baseUrl": "...", "fixture": "<base64>"}.
// Everything else — errors and shutdown — goes to stderr.

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createApi } from '../../server/api.mjs';
import { JsonStore } from '../../server/store.mjs';
import { createQueue } from '../../server/jobs.mjs';
import { createBilling } from '../../server/billing.mjs';
import { runRedaction } from '../../server/runner.mjs';
import { entitlementsFor, loadPricing, EDITIONS } from '../../config/editions.mjs';
import { basicText } from '../../test/helpers/fixtures.mjs';

const dir = await mkdtemp(join(tmpdir(), 'redactlocal-sdkpy-'));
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
const fixture = Buffer.from(basicText().bytes).toString('base64');

process.stdout.write(JSON.stringify({
  baseUrl: `http://127.0.0.1:${address.port}`,
  fixture,
}) + '\n');

let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  await queue.drain(5000).catch(() => {});
  await store.flush().catch(() => {});
  await api.close().catch(() => {});
  await rm(dir, { recursive: true, force: true }).catch(() => {});
  process.exit(0);
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
process.stdin.on('end', shutdown);
process.stdin.resume();
