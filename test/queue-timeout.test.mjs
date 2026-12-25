// Job queue timeout and cancellation contract.
//
// The queue is serial by default, so a job that never returns does not merely
// fail itself: it holds the only concurrency slot and every later request waits
// behind it forever. The deadline is therefore a liveness property of the whole
// server, and it is the kind of property that fails silently — a deadline that
// never fires looks exactly like one that was never needed.
//
// The engine's own cancellation point is exercised here too, because the
// cooperative path is dead code if the predicate never reaches the page loop.
// Everything else is queue bookkeeping:
//
//   1. An already-cancelled run throws instead of producing output.
//   2. A hung job is failed with `job_timeout` and its slot is freed.
//   3. The job queued behind it runs once that slot is free.
//   4. Work abandoned by the deadline cannot later overwrite the terminal
//      record — in particular it cannot turn a timeout into a success.
//   5. The cooperative handle the runner receives reports the cancellation.
//   6. Zero disables the bound.
//   7. A job whose selection was lost to a restart fails honestly, at once,
//      rather than waiting for the deadline or guessing a selection.
//
// Deadlines here are generous relative to the work, so the suite is not
// timing-sensitive: nothing asserts sub-100ms precision.

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { JsonStore } from '../server/store.mjs';
import { createQueue, JOB_STATUS } from '../server/jobs.mjs';
import { runRedaction } from '../server/runner.mjs';
import { buildDoc, serializeDoc } from './helpers/fixtures.mjs';

let problems = 0;
let passed = 0;

function check(name, condition, detail) {
  if (condition) { passed++; return; }
  problems++;
  console.log(`FAIL  ${name}${detail ? ' — ' + detail : ''}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Poll until `predicate()` holds or the deadline passes. */
async function waitFor(predicate, timeoutMs = 3000, stepMs = 5) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(stepMs);
  }
  return predicate();
}

/** A runner that never settles: stands in for work stuck below any abort point. */
const hang = () => new Promise(() => {});

const dir = await mkdtemp(join(tmpdir(), 'redactlocal-queue-'));
const store = await new JsonStore(dir).init();

// ---------------------------------------------------------------------------
// 1. The engine honours the abort predicate.
//
// Deterministic — the predicate is already true — so this cannot race a timer.
// It proves the predicate reaches the page loop at all.

{
  const secret = 'ZEBRA-CANARY-42';
  const bytes = serializeDoc(buildDoc([
    { content: `BT /F1 12 Tf 72 720 Td (page one ${secret}) Tj ET` },
    { content: `BT /F1 12 Tf 72 720 Td (page two ${secret}) Tj ET` },
    { content: `BT /F1 12 Tf 72 720 Td (page three ${secret}) Tj ET` },
  ]));

  let threw = null;
  try {
    await runRedaction(bytes, { terms: [secret], pdfjs: false }, {
      control: { shouldAbort: () => true },
    });
  } catch (err) {
    threw = err;
  }
  check('an already-cancelled run throws instead of producing output', threw !== null);
  check('the cancellation carries the ABORTED code',
    threw !== null && threw.code === 'ABORTED', threw && threw.code);
  check('it reports where it stopped',
    threw !== null && threw.pagesCompleted === 0 && threw.pagesTotal === 3,
    threw ? `${threw.pagesCompleted}/${threw.pagesTotal}` : 'no error');
}

// ---------------------------------------------------------------------------
// 2 & 3. A hung job times out, and its slot is released for the next job.

{
  let releaseGate = null;
  const queue = createQueue({
    store,
    concurrency: 1,
    jobTimeoutMs: 80,
    runner: async (job) => {
      if (job.kind === 'hang') return hang();
      // Held until the test opens the gate, so "the next job ran" cannot be
      // confused with "it ran before the slot was free".
      await new Promise((r) => { releaseGate = r; });
      return { status: JOB_STATUS.SUCCEEDED, report: null, result: { ok: true }, error: null };
    },
  });

  const stuck = await queue.enqueue({ orgId: 'org_a', kind: 'hang' }, {});
  await waitFor(() => store.state.jobs[stuck.id].status === JOB_STATUS.RUNNING);

  const next = await queue.enqueue({ orgId: 'org_a', kind: 'work' }, {});
  check('a second job waits behind the running one',
    store.state.jobs[next.id].status === JOB_STATUS.QUEUED,
    store.state.jobs[next.id].status);

  const timedOut = await waitFor(() => store.state.jobs[stuck.id].status === JOB_STATUS.FAILED);
  const record = store.state.jobs[stuck.id];
  check('a hung job is failed at its deadline', timedOut, record.status);
  check('the failure names the timeout', record.error && record.error.code === 'job_timeout',
    JSON.stringify(record.error));
  check('the record is marked timedOut', record.timedOut === true, String(record.timedOut));
  check('a timed-out job carries no report and no result',
    record.report === null && record.result === null);
  check('a timed-out job is finished', Boolean(record.finishedAt));

  // The slot must come back: the queued job can only start once it does.
  const started = await waitFor(() => store.state.jobs[next.id].status === JOB_STATUS.RUNNING);
  check('the freed slot lets the queued job start', started, store.state.jobs[next.id].status);

  const gated = await waitFor(() => typeof releaseGate === 'function');
  check('the queued job reached its runner', gated);
  if (gated) releaseGate();
  const done = await waitFor(() => store.state.jobs[next.id].status === JOB_STATUS.SUCCEEDED);
  check('the queued job completes normally', done, store.state.jobs[next.id].status);

  await queue.drain(3000);
}

// ---------------------------------------------------------------------------
// 4. Abandoned work cannot overwrite the terminal record.
//
// The runner ignores the abort signal and reports success well after the
// deadline. Its write must be a no-op, or a caller told "timed out" would later
// see "succeeded" for a redaction that produced no verified output — and a
// derived document would be registered for it.

{
  let lateResolve = null;
  let completions = 0;
  const queue = createQueue({
    store,
    concurrency: 1,
    jobTimeoutMs: 60,
    runner: () => new Promise((r) => { lateResolve = r; }),
  });
  queue.setOnComplete(async () => { completions++; });

  const queued = await queue.enqueue({ orgId: 'org_b', kind: 'late' }, {});
  const id = queued.id;
  const timedOut = await waitFor(() => store.state.jobs[id]?.status === JOB_STATUS.FAILED);
  check('the late-success job times out first', timedOut);

  const wired = await waitFor(() => typeof lateResolve === 'function');
  check('its runner is still holding the work', wired);
  if (wired) {
    lateResolve({
      status: JOB_STATUS.SUCCEEDED,
      report: null,
      result: { ok: true },
      error: null,
    });
  }
  await sleep(200);

  const record = store.state.jobs[id];
  check('late success does not replace the timeout status',
    record.status === JOB_STATUS.FAILED, record.status);
  check('late success does not clear the timeout error',
    record.error && record.error.code === 'job_timeout', JSON.stringify(record.error));
  check('late success does not attach a result', record.result === null,
    JSON.stringify(record.result));
  check('the completion hook never runs for abandoned work', completions === 0, String(completions));

  await queue.drain(3000);
}

// ---------------------------------------------------------------------------
// 5. The runner receives a control handle that reports cancellation.
//
// Cooperative cancellation is the only mechanism that stops CPU work; the timer
// alone cannot interrupt a page in progress. A runner that polls the handle must
// see it flip at the deadline, and the cancellation must be recorded as a
// timeout rather than as whatever error the runner happened to throw.

{
  let observed = 'unset';
  const queue = createQueue({
    store,
    concurrency: 1,
    jobTimeoutMs: 60,
    runner: async (job, payload, control) => {
      check('the runner is handed a control handle',
        Boolean(control) && typeof control.shouldAbort === 'function');
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline) {
        if (control.shouldAbort()) {
          observed = control.reason;
          const err = new Error('cancelled at a page boundary');
          err.code = 'ABORTED';
          throw err;
        }
        await sleep(5);
      }
      return { status: JOB_STATUS.FAILED, report: null, result: null, error: { code: 'never_aborted' } };
    },
  });

  const queued = await queue.enqueue({ orgId: 'org_c', kind: 'cooperative' }, {});
  const id = queued.id;
  const finished = await waitFor(() => store.state.jobs[id]?.status === JOB_STATUS.FAILED);
  check('a cooperative runner stops at the deadline', finished, store.state.jobs[id].status);
  // The timer settles the record synchronously at the deadline; the runner sees
  // the flag on its next poll, which is a separate tick. Asserting `observed`
  // straight after the status change races that poll, and would fail on timing
  // rather than on behaviour.
  const sawAbort = await waitFor(() => observed !== 'unset');
  check('the control handle reports the reason', sawAbort && observed === 'timeout', String(observed));
  check('the cancellation is recorded as a timeout, not the runner error',
    store.state.jobs[id].error && store.state.jobs[id].error.code === 'job_timeout',
    JSON.stringify(store.state.jobs[id].error));

  await queue.drain(3000);
}

// ---------------------------------------------------------------------------
// 6. Zero disables the bound.
//
// Zero must mean "no deadline", not "a deadline of zero milliseconds" — a
// deployment may deliberately run without a ceiling.

{
  const queue = createQueue({
    store,
    concurrency: 1,
    jobTimeoutMs: 0,
    runner: async () => {
      await sleep(150);
      return { status: JOB_STATUS.SUCCEEDED, report: null, result: { ok: true }, error: null };
    },
  });

  const queued = await queue.enqueue({ orgId: 'org_d', kind: 'slow' }, {});
  const id = queued.id;
  const done = await waitFor(() => store.state.jobs[id]?.status === JOB_STATUS.SUCCEEDED);
  check('a zero ceiling does not cancel work', done, store.state.jobs[id].status);
  check('a zero-ceiling run is not marked timedOut',
    store.state.jobs[id].timedOut === undefined, String(store.state.jobs[id].timedOut));

  await queue.drain(3000);
}

// ---------------------------------------------------------------------------
// 7. A job whose selection was lost to a restart fails honestly.
//
// The record is seeded directly as `running` with no in-memory payload, which
// is exactly the state a process restart leaves behind. A second live queue
// would race the first, so nothing is enqueued through an instance.

{
  const id = 'job_restart_fixture';
  const at = new Date().toISOString();
  await store.mutate((state) => {
    state.jobs[id] = {
      id,
      orgId: 'org_e',
      actorId: 'key_1',
      kind: 'redaction',
      status: JOB_STATUS.RUNNING,
      createdAt: at,
      updatedAt: at,
      startedAt: at,
    };
    return true;
  });

  const restarted = createQueue({
    store,
    concurrency: 1,
    jobTimeoutMs: 60_000,
    runner: () => { throw new Error('the runner must not be called without a selection'); },
  });
  const requeued = await restarted.recover();
  check('recover() picks up the interrupted job', requeued >= 1, String(requeued));

  const finished = await waitFor(() => store.state.jobs[id].status === JOB_STATUS.FAILED);
  check('a requeued job without its selection fails rather than guessing', finished,
    store.state.jobs[id].status);
  check('the failure names the lost specification',
    store.state.jobs[id].error && store.state.jobs[id].error.code === 'spec_lost',
    JSON.stringify(store.state.jobs[id].error));
  check('it does not wait for the deadline to say so',
    store.state.jobs[id].timedOut === undefined, String(store.state.jobs[id].timedOut));

  await restarted.drain(3000);
}

await rm(dir, { recursive: true, force: true });

console.log(`${passed} passed, ${problems} failed  — job queue timeouts`);
process.exit(problems === 0 ? 0 : 1);
