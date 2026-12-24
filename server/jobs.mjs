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

export function createQueue({ store, runner, concurrency = 1, now = () => new Date().toISOString() }) {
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
      }).then(() => execute(id)).catch(() => { running--; });
    }
  }

  async function execute(id) {
    const job = store.state.jobs[id];
    const payload = payloads.get(id);
    try {
      if (payload === undefined) {
        // Survived a restart. The input document is still on disk, but the
        // selection — which terms, which regions — was never persisted and is
        // gone. Guessing would redact the wrong thing and call it clean.
        await store.mutate((state) => {
          const j = state.jobs[id];
          if (!j) return false;
          j.status = JOB_STATUS.FAILED;
          j.error = {
            code: 'spec_lost',
            message: 'The process restarted before this job ran; its redaction selection was never written to disk. Resubmit the request.',
          };
          j.finishedAt = now();
          j.updatedAt = j.finishedAt;
          return true;
        });
        return;
      }
      const outcome = await runner(job, payload);
      if (outcome.status === JOB_STATUS.SUCCEEDED && onComplete) {
        await onComplete(job, outcome);
      }
      await store.mutate((state) => {
        const j = state.jobs[id];
        if (!j) return false;
        j.status = outcome.status;
        j.report = outcome.report ?? null;
        j.result = outcome.result ?? null;
        j.error = outcome.error ?? null;
        j.finishedAt = now();
        j.updatedAt = j.finishedAt;
        return true;
      });
    } catch (err) {
      await store.mutate((state) => {
        const j = state.jobs[id];
        if (!j) return false;
        j.status = JOB_STATUS.FAILED;
        j.error = { code: err.code || 'internal', message: err.message };
        j.finishedAt = now();
        j.updatedAt = j.finishedAt;
        return true;
      });
    } finally {
      payloads.delete(id);
      running--;
      pump();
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
