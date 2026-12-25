// Process entry point for the Enterprise API.
//
// Configuration is environment-driven so a deployment never needs a code edit:
//
//   REDACTLOCAL_PORT       listen port (default 8787)
//   REDACTLOCAL_HOST       bind address (default 127.0.0.1 — loopback only)
//   REDACTLOCAL_DATA       data directory (default ./data)
//   REDACTLOCAL_EDITION    community | enterprise (default community)
//   REDACTLOCAL_ALLOW_REG  "1" to enable one-shot organisation bootstrap
//   REDACTLOCAL_CONCURRENCY  redaction jobs run at once (default 1)
//   REDACTLOCAL_TRUST_PROXY  "1" only when a reverse proxy you control sits in
//                          front of this process. Enables X-Forwarded-For for
//                          per-address rate limiting. Off by default: honouring
//                          that header unconditionally would let any caller
//                          forge an address and dodge the limit.
//   REDACTLOCAL_RATE_PER_KEY      requests/minute per API key (default 600)
//   REDACTLOCAL_RATE_PER_ADDRESS  requests/minute per client address (default 1800)
//   REDACTLOCAL_RETENTION_INTERVAL_MS  retention sweep cadence (default hourly)
//   REDACTLOCAL_JOB_TIMEOUT_MS  per-job wall-clock ceiling (default 900000, 15min)
//                          0 disables it. Bounding the job is the only thing
//                          that bounds a serial queue: one job that never
//                          returns holds the only slot and every later request
//                          waits behind it.
//
// The default bind address is loopback on purpose. Binding 0.0.0.0 by default
// would put an unauthenticated bootstrap endpoint on the network the moment
// somebody runs the server to try it out.
//
// The default edition is community, which is not entitled to the API. A
// deployment must state that it is an Enterprise deployment. That is the
// difference between a server that is off and one that is on by accident.

import process from 'node:process';
import { join } from 'node:path';

import { createApi } from './api.mjs';
import { JsonStore } from './store.mjs';
import { createQueue } from './jobs.mjs';
import { createBilling } from './billing.mjs';
import { entitlementsFor, loadOffer, loadPricing, EDITIONS } from '../config/editions.mjs';
import { runRedaction } from './runner.mjs';

const PORT = Number(process.env.REDACTLOCAL_PORT ?? 8787);
const HOST = process.env.REDACTLOCAL_HOST ?? '127.0.0.1';
const DATA_DIR = process.env.REDACTLOCAL_DATA ?? join(process.cwd(), 'data');
const EDITION = process.env.REDACTLOCAL_EDITION === EDITIONS.ENTERPRISE
  ? EDITIONS.ENTERPRISE
  : EDITIONS.COMMUNITY;
const ALLOW_REGISTRATION = process.env.REDACTLOCAL_ALLOW_REG === '1';
const CONCURRENCY = Number(process.env.REDACTLOCAL_CONCURRENCY ?? 1);
// Trust the proxy header only when the operator says a proxy they control is
// in front. Off by default: a forged X-Forwarded-For would otherwise let any
// caller pick its own rate-limit bucket.
const TRUST_PROXY = process.env.REDACTLOCAL_TRUST_PROXY === '1';
const RATE_PER_KEY = Number(process.env.REDACTLOCAL_RATE_PER_KEY ?? 600);
const RATE_PER_ADDRESS = Number(process.env.REDACTLOCAL_RATE_PER_ADDRESS ?? 1800);
// 0 disables the periodic sweep; the startup sweep still runs.
const RETENTION_INTERVAL_MS = Number(process.env.REDACTLOCAL_RETENTION_INTERVAL_MS ?? 60 * 60 * 1000);
// Wall-clock ceiling for one redaction. 0 disables it, which is only sensible
// for a deployment that has another way to bound a runaway job. A serial queue
// with no job timeout can be wedged permanently by a single document.
const JOB_TIMEOUT_MS = Number(process.env.REDACTLOCAL_JOB_TIMEOUT_MS ?? 15 * 60 * 1000);

if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  process.stderr.write(
    `error: REDACTLOCAL_PORT must be an integer 1-65535, got ${JSON.stringify(process.env.REDACTLOCAL_PORT)}\n`,
  );
  process.exit(64);
}
if (!Number.isInteger(CONCURRENCY) || CONCURRENCY < 1 || CONCURRENCY > 32) {
  process.stderr.write(
    `error: REDACTLOCAL_CONCURRENCY must be an integer 1-32, got ${JSON.stringify(process.env.REDACTLOCAL_CONCURRENCY)}\n`,
  );
  process.exit(64);
}

/**
 * Adapt the queue's (job, payload) contract to the runner functions.
 *
 * The split matters: the queue knows when to run something, the runner knows
 * how. Keeping them apart is also what lets the queue hold the redaction terms
 * in memory only — the persisted job record never contains a selection.
 */
function jobRunner(job, payload, control) {
  if (job.kind === 'redaction') {
    return runRedaction(payload.bytes, payload.selection, { control });
  }
  throw new Error(`unknown job kind ${JSON.stringify(job.kind)}`);
}

const pricing = loadPricing();
const offer = loadOffer();
const entitlements = entitlementsFor(EDITION);
const store = await new JsonStore(DATA_DIR).init();
const queue = createQueue({
  store,
  runner: jobRunner,
  concurrency: CONCURRENCY,
  jobTimeoutMs: JOB_TIMEOUT_MS,
});

// Any job left mid-flight by a previous process has no selection to resume
// from, so it is requeued and then fails honestly rather than silently
// reporting success.
const recovered = await queue.recover();

const billing = createBilling({
  adapter: process.env.REDACTLOCAL_BILLING_ADAPTER || null,
  liveMode: process.env.REDACTLOCAL_BILLING_LIVE === 'true',
  // No factory ships with this repo: live billing needs operator-supplied
  // credentials, which is an approval decision, not a configuration default.
  factory: null,
});

const api = createApi({
  store,
  queue,
  entitlements,
  pricing,
  offer,
  billing,
  allowRegistration: ALLOW_REGISTRATION,
  trustedProxy: TRUST_PROXY,
  rateLimits: {
    perKeyPerMinute: RATE_PER_KEY,
    perAddressPerMinute: RATE_PER_ADDRESS,
  },
});

const address = await api.listen(PORT, HOST);

// Retention enforcement. Runs once at startup and then on an interval; the
// interval is unref'd so it never keeps the process alive by itself. The
// cadence is read from REDACTLOCAL_RETENTION_INTERVAL_MS above.
if (Number.isFinite(entitlements.retentionDays) && entitlements.retentionDays > 0) {
  const sweep = () => {
    api.purgeExpired().then((r) => {
      if (r.documents || r.jobs) {
        process.stdout.write(`Retention expired ${r.documents} document(s), ${r.jobs} job(s)\n`);
      }
    }).catch((err) => {
      process.stderr.write(`retention sweep failed: ${err && err.message ? err.message : err}\n`);
    });
  };
  sweep();
  if (Number.isFinite(RETENTION_INTERVAL_MS) && RETENTION_INTERVAL_MS > 0) {
    setInterval(sweep, RETENTION_INTERVAL_MS).unref();
  }
}

process.stdout.write(
  `RedactLocal API listening on http://${HOST}:${address.port} `
  + `(edition: ${EDITION}, engine: ${entitlements.edition === EDITIONS.ENTERPRISE ? 'enterprise' : 'community'})\n`,
);
if (recovered > 0) {
  process.stdout.write(`Requeued ${recovered} job(s) left over from a previous run.\n`);
}
if (ALLOW_REGISTRATION) {
  process.stdout.write(
    'Organisation bootstrap is ENABLED; it closes permanently after the first organisation exists.\n',
  );
}
if (!entitlements.features.size && EDITION === EDITIONS.COMMUNITY) {
  process.stdout.write(
    'This edition is not entitled to the API; authenticated routes will return feature_not_entitled.\n',
  );
}

let closing = false;
async function shutdown(signal) {
  if (closing) return;
  closing = true;
  process.stdout.write(`\n${signal} received; shutting down\n`);
  await api.close().catch(() => {});
  // In-flight job state must reach disk before the process goes.
  await queue.drain(5000).catch(() => {});
  await store.flush();
  process.exit(0);
}
process.on('SIGINT', () => { void shutdown('SIGINT'); });
process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
