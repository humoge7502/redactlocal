// Durable job queue.
//
// Jobs survive a restart because their state lives in the store. A job that was
// `running` when the process died is set back to `queued` on boot rather than
// reported as finished: an interrupted redaction has produced no verified
// output, and a status of `succeeded` would be a claim nothing supports.
//
// Concurrency defaults to 1. Redaction is CPU- and memory-bound — a 200-page
// document holds its object graph in memory — so running several in one process
// buys latency at the cost of a memory ceiling that is much easier to hit.

import { randomBytes } from 'node:crypto';

export const JOB_STATUS = Object.freeze({
  QUEUED: 'queued',
  RUNNING: 'running',
  SUCCEEDED: 'succeeded',
  FAILED: 'failed',
  REFUSED: 'refused',
});

function jobId() {
  return `job_${randomBytes(12).toString('base64url')}`;
}

const TIMEOUT = Symbol('job-timeout');

export function createQueue({
  store,
  runner,
  concurrency = 1,
  // Wall-clock ceiling for one job, in milliseconds. Zero or a non-number
  // disables it.
  //
  // This is a liveness bound, not a safety limit. The queue is serial by
  // default, so a job that never returns does not merely fail itself — it holds
  // the only concurrency slot and every later request waits behind it forever.
  // Bounding the job is the only thing that bounds the queue.
  //
  // Two mechanisms, because either alone is insufficient:
  //   1. Cooperative: the runner is handed `control.shouldAbort`, which the
  //      engine checks at each page boundary and honors by throwing. This is
  //      the only path that actually stops CPU work.
  //   2. Backstop: a timer that settles the record and frees the slot even if
  //      the runner never reaches a cancellation point (one enormous page).
  //      The abandoned work keeps running; the terminal-state guard in
  //      settle() makes whatever it eventually produces a no-op, so a timed-out
  //      job can never be retroactively rewritten as successful.
  jobTimeoutMs = 0,
  now = () => new Date().toISOString(),
}) {
  const pending = [];
  // Per-job inputs that must never reach disk. Redaction terms are the answer
  // key for the document being sanitised: persisting them would put a
  // searchable list of secrets beside the file they unlock. They live here for
  // the life of the job and nowhere else.
  const payloads = new Map();
  let running = 0;
  // Runs after a job produces its outcome but BEFORE the success status is
  // committed. This is where artefacts are written and ownership registered.
  // A throw here fails the job, which is the correct ranking: an honest failure
  // beats a `succeeded` record pointing at bytes that were never stored.
  let onComplete = null;

  function pump() {
    while (running < concurrency && pending.length > 0) {
      const id = pending.shift();
      const job = store.state.jobs[id];
      if (!job || job.status !== JOB_STATUS.QUEUED) continue;
      running++;
      // Persist the transition to running before the work starts, so a crash
      // mid-redaction leaves a record recover() can find.
      store.mutate((state) => {
        const j = state.jobs[id];
        if (!j) return false;
        j.status = JOB_STATUS.RUNNING;
        j.startedAt = now();
        j.updatedAt = j.startedAt;
        return true;
      })
        // execute() owns the slot from here and releases it in its own finally,
        // so this catch must not also decrement — doing both would drive
        // `running` negative and inflate the effective concurrency.
        .then(() => execute(id))
        .catch(() => {});
    }
  }

  const TERMINAL = new Set([JOB_STATUS.SUCCEEDED, JOB_STATUS.FAILED, JOB_STATUS.REFUSED]);

  /**
   * Apply a terminal transition, refusing to overwrite a job that already has
   * one.
   *
   * This guard is what makes the timeout safe. When the deadline fires, the
   * timer settles the record while the abandoned runner is still executing.
   * If that runner later returns — especially with success — its write must not
   * resurrect a status the caller was already told about, and it must not be
   * able to replace a timeout with a "succeeded" record.
   *
   * @returns {Promise<boolean>} whether this call performed the transition
   */
  function settle(id, patch) {
    return store.mutate((state) => {
      const j = state.jobs[id];
      if (!j || TERMINAL.has(j.status)) return false;
      Object.assign(j, patch);
      j.finishedAt = now();
      j.updatedAt = j.finishedAt;
      return true;
    });
  }

  async function execute(id) {
    const job = store.state.jobs[id];
    const payload = payloads.get(id);

    let aborted = false;
    const control = {
      shouldAbort: () => aborted,
      reason: null,
    };

    const limitMs = Number.isFinite(jobTimeoutMs) && jobTimeoutMs > 0 ? jobTimeoutMs : 0;

    let released = false;
    /**
     * Return the concurrency slot. Idempotent: the normal path, the deadline
     * and the restart path can all reach it, and exactly one decrement must
     * happen.
     */
    function release() {
      if (released) return;
      released = true;
      if (timer) clearTimeout(timer);
      payloads.delete(id);
      running--;
      pump();
    }

    // Backstop for a runner that never reaches a cancellation point (a single
    // enormous page). It settles the record and frees the slot; the abandoned
    // work keeps running and its eventual write is a no-op via settle().
    //
    // Freeing the slot while CPU work continues means `running` under-counts for
    // the remainder of that work, so the queue may briefly exceed its nominal
    // concurrency. That is the deliberate trade: an over-subscribed process
    // recovers, whereas a queue whose only slot is held forever by a runaway job
    // never serves another request.
    const timer = limitMs > 0
      ? setTimeout(() => {
        aborted = true;
        control.reason = 'timeout';
        const seconds = Math.round(limitMs / 1000);
        settle(id, {
          status: JOB_STATUS.FAILED,
          report: null,
          result: null,
          timedOut: true,
          error: {
            code: 'job_timeout',
            message: `The job exceeded its ${seconds}s time limit and was cancelled; no output was produced.`,
          },
        }).then(release, release);
      }, limitMs)
      : null;
    if (timer && typeof timer.unref === 'function') timer.unref();

    try {
      if (payload === undefined) {
        // Survived a restart. The input document is still on disk, but the
        // selection — which terms, which regions — was never persisted and is
        // gone. Guessing would redact the wrong thing and call it clean.
        await settle(id, {
          status: JOB_STATUS.FAILED,
          error: {
            code: 'spec_lost',
            message: 'The process restarted before this job ran; its redaction selection was never written to disk. Resubmit the request.',
          },
        });
        return;
      }
      const outcome = await runner(job, payload, control);
      // A cancelled job has already been settled. Registering its artefacts now
      // would create a derived document for a redaction the caller was told
      // produced nothing.
      if (aborted) return;
      if (outcome.status === JOB_STATUS.SUCCEEDED && onComplete) {
        await onComplete(job, outcome);
      }
      await settle(id, {
        status: outcome.status,
        report: outcome.report ?? null,
        result: outcome.result ?? null,
        error: outcome.error ?? null,
      });
    } catch (err) {
      if (aborted) return;
      await settle(id, {
        status: JOB_STATUS.FAILED,
        error: { code: err.code || 'internal', message: err.message },
      });
    } finally {
      release();
    }
  }

  return {
    /** Register the completion hook. One handler; call replaces the previous. */
    setOnComplete(fn) {
      onComplete = typeof fn === 'function' ? fn : null;
    },

    /** Create a queued job and schedule it. `payload` stays in memory. */
    async enqueue(record, payload) {
      const id = jobId();
      const at = now();
      const job = { id, status: JOB_STATUS.QUEUED, createdAt: at, updatedAt: at, ...record };
      payloads.set(id, payload);
      await store.mutate((state) => { state.jobs[id] = job; });
      pending.push(id);
      pump();
      return job;
    },

    /** Fetch a job scoped to an organisation. Cross-tenant reads return null. */
    get(id, orgId) {
      const job = store.state.jobs[id];
      if (!job || job.orgId !== orgId) return null;
      return job;
    },

    /**
     * Withdraw a job that has not started, marking it `refused`.
     *
     * Only a queued job can be cancelled. A running job is past the point where
     * withdrawal is meaningful: it holds the workspace and half-written streams,
     * and pretending it stopped would be a false statement about what happened to
     * the document. A caller that needs to stop running work has the wall-clock
     * deadline for that.
     *
     * The job stays in the store rather than being deleted, because a batch
     * reports its children by id and a vanished id would silently shrink the
     * batch instead of recording that the work was refused.
     *
     * @returns {Promise<{cancelled: boolean, reason?: string}>}
     */
    async cancel(id) {
      const job = store.state.jobs[id];
      if (!job) return { cancelled: false, reason: 'missing' };
      if (job.status === JOB_STATUS.RUNNING) return { cancelled: false, reason: 'running' };
      if (job.status !== JOB_STATUS.QUEUED) return { cancelled: false, reason: 'settled' };
      // Drop it from the in-memory queue first, so pump() cannot pick it up
      // between the status write and the payload delete.
      const at = pending.indexOf(id);
      if (at !== -1) pending.splice(at, 1);
      const applied = await settle(id, {
        status: JOB_STATUS.REFUSED,
        report: null,
        result: null,
        error: {
          code: 'cancelled',
          message: 'This job was cancelled before it started; no output was produced.',
        },
      });
      payloads.delete(id);
      return applied ? { cancelled: true } : { cancelled: false, reason: 'settled' };
    },

    /**
     * Enqueue a fresh job with the same input as a settled one.
     *
     * The original payload is long gone by design — selections are never written
     * to disk — so a retry cannot reuse it. The caller supplies the payload it
     * still holds and names the job being retried, which keeps the retry
     * auditable without persisting a selection anywhere.
     */
    async requeue(record, payload, { retriedFrom }) {
      const job = await this.enqueue({ ...record, retriedFrom }, payload);
      return job;
    },

    /**
     * Requeue anything mid-flight when the process stopped. Call once at
     * startup, before the listener accepts traffic.
     */
    async recover() {
      const orphans = await store.mutate((state) => {
        const ids = [];
        for (const job of Object.values(state.jobs)) {
          if (job.status === JOB_STATUS.RUNNING) {
            job.status = JOB_STATUS.QUEUED;
            job.recovered = true;
            job.updatedAt = now();
            ids.push(job.id);
          } else if (job.status === JOB_STATUS.QUEUED) {
            ids.push(job.id);
          }
        }
        return ids;
      });
      pending.push(...orphans);
      pump();
      return orphans.length;
    },

    /** Resolve once nothing is queued and nothing is running. Used by tests. */
    async drain(timeoutMs = 30_000) {
      const deadline = Date.now() + timeoutMs;
      while (running > 0 || pending.length > 0) {
        if (Date.now() > deadline) throw new Error('job queue did not drain in time');
        await new Promise((r) => setTimeout(r, 10));
      }
      await store.flush();
    },
  };
}
