/**
 * RedactLocal JavaScript SDK.
 *
 * Zero dependencies on purpose. The engine this talks to is local-first, and
 * its promise is that a confidential document never leaves the machine you
 * control; a client that dragged in a transitive tree of npm packages would
 * undercut that promise at the boundary. Everything here is built on `fetch`,
 * which Node has shipped since 18 and every current browser provides.
 *
 * The client exposes the shape of the underlying API rather than hiding it.
 * Upload is two steps and redaction is asynchronous because the server really
 * works that way. A client that pretended otherwise would be concealing
 * failure modes the caller has to handle.
 */

/** Raised for any non-2xx response, and for transport failures. */
export class RedactLocalError extends Error {
  /**
   * @param {string} message  Safe to log — never carries document content.
   * @param {object} [info]
   * @param {string} [info.code]       Server error code, e.g. `not_found`.
   * @param {number} [info.status]     HTTP status; 0 for a transport failure.
   * @param {string} [info.requestId]  Server request id, for support.
   * @param {object} [info.details]    Structured server detail, when present.
   */
  constructor(message, info = {}) {
    super(message);
    this.name = 'RedactLocalError';
    this.code = info.code ?? 'transport_error';
    this.status = info.status ?? 0;
    this.requestId = info.requestId ?? null;
    this.details = info.details ?? null;
  }
}

/** Statuses after which a job will not change again. */
const TERMINAL = new Set(['succeeded', 'failed', 'refused']);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class RedactLocalClient {
  /**
   * @param {object} options
   * @param {string} options.baseUrl     e.g. `http://127.0.0.1:8787`
   * @param {string} [options.apiKey]    Bearer key; required for everything except `/healthz`.
   * @param {number} [options.timeoutMs] Per-request timeout. Default 60s.
   * @param {typeof fetch} [options.fetch] Injection point for tests and other runtimes.
   */
  constructor({ baseUrl, apiKey, timeoutMs = 60_000, fetch: fetchImpl } = {}) {
    if (!baseUrl) throw new TypeError('baseUrl is required');
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.apiKey = apiKey ?? null;
    this.timeoutMs = timeoutMs;
    this._fetch = fetchImpl ?? globalThis.fetch;
    if (typeof this._fetch !== 'function') {
      throw new TypeError('No fetch implementation available; pass options.fetch');
    }
  }

  // ---- transport ---------------------------------------------------------

  /**
   * One request. Unwraps the `{success, data, meta}` envelope on success and
   * raises a typed error carrying the server's own code on failure.
   *
   * `raw: true` skips the envelope: the PDF download and the text-format
   * report return their body untouched.
   *
   * `envelope: false` is for the one route that answers with a bare payload.
   * `/healthz` predates the envelope and monitoring tools poll it expecting
   * `{status, engineVersion, policyVersion}` at the top level, so changing it
   * would break them. The exception is named and used exactly once rather than
   * the check being relaxed — a response that is missing `success` anywhere
   * else is a contract violation worth failing on.
   */
  async _request(method, path, { body, raw, headers = {}, query, envelope = true } = {}) {
    const url = new URL(this.baseUrl + path);
    for (const [k, v] of Object.entries(query ?? {})) {
      if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    }

    const init = { method, headers: { ...headers } };
    if (this.apiKey) init.headers.authorization = `Bearer ${this.apiKey}`;
    if (body !== undefined) {
      if (body instanceof Uint8Array || body instanceof ArrayBuffer) {
        init.body = body;
        if (!init.headers['content-type']) init.headers['content-type'] = 'application/pdf';
      } else if (typeof body === 'string') {
        init.body = body;
      } else {
        init.body = JSON.stringify(body);
        init.headers['content-type'] = 'application/json';
      }
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    init.signal = controller.signal;

    let res;
    try {
      res = await this._fetch(url, init);
    } catch (err) {
      // A transport failure has no status and no body. Say that, rather than
      // inventing an HTTP code that never arrived.
      const wrapped = new RedactLocalError(
        err && err.name === 'AbortError'
          ? `Request timed out after ${this.timeoutMs}ms`
          : `Could not reach the server: ${err && err.message ? err.message : String(err)}`,
        { code: 'transport_error', status: 0 },
      );
      wrapped.cause = err;
      throw wrapped;
    } finally {
      clearTimeout(timer);
    }

    const headerRequestId = res.headers.get('x-request-id');

    if (raw && res.ok) {
      const type = res.headers.get('content-type') || '';
      if (/^text\//i.test(type)) return await res.text();
      return new Uint8Array(await res.arrayBuffer());
    }

    const type = res.headers.get('content-type') || '';
    const payload = type.includes('application/json')
      ? await res.json().catch(() => null)
      : await res.text();

    if (!res.ok) {
      const error = payload && typeof payload === 'object' ? payload.error : null;
      throw new RedactLocalError(
        (error && error.message) || `Request failed with status ${res.status}`,
        {
          code: (error && error.code) || 'http_error',
          status: res.status,
          requestId: (payload && payload.requestId) || headerRequestId,
          details: (error && error.details) || null,
        },
      );
    }

    if (raw) return payload;
    if (!envelope) return payload;
    if (!payload || typeof payload !== 'object' || payload.success !== true) {
      throw new RedactLocalError('The server returned a response that is not a success envelope', {
        code: 'bad_response',
        status: res.status,
        requestId: headerRequestId,
      });
    }
    return { data: payload.data, meta: payload.meta ?? null };
  }

  /** Like `_request`, but returns only `data`. */
  async _data(method, path, opts) {
    return (await this._request(method, path, opts)).data;
  }

  // ---- health and capabilities ------------------------------------------

  /**
   * Liveness and version check. The only endpoint that is unauthenticated and
   * the only one that answers without the success envelope, so it calls
   * `_request` directly rather than `_data` — which would read `.data` off a
   * payload that has none and hand back `undefined`.
   */
  async health() {
    return this._request('GET', '/healthz', { envelope: false });
  }

  async capabilities() {
    return this._data('GET', '/v1/capabilities');
  }

  // ---- bootstrap and keys ------------------------------------------------

  /** Self-service tenant creation; only works when the deployment enables it. */
  async register(name) {
    // The plaintext key appears in this one response and nowhere else.
    return this._data('POST', '/v1/orgs', { body: { name } });
  }

  async listKeys() {
    return this._data('GET', '/v1/keys');
  }

  async createKey({ role = 'analyst', label = '' } = {}) {
    return this._data('POST', '/v1/keys', { body: { role, label } });
  }

  async revokeKey(id) {
    return this._data('DELETE', `/v1/keys/${encodeURIComponent(id)}`);
  }

  // ---- sessions ----------------------------------------------------------

  /**
   * Mint a short-lived session token.
   *
   * The returned `token` is a bearer credential with its own `rls_` prefix and
   * is interchangeable with an API key in `Authorization`. It is returned
   * once, so store it only for as long as the session lives. A requested role
   * may never exceed the minting key's role.
   */
  async createSession({ role, ttlMs } = {}) {
    const body = {};
    if (role !== undefined) body.role = role;
    if (ttlMs !== undefined) body.ttlMs = ttlMs;
    return this._data('POST', '/v1/sessions', { body });
  }

  /** List the organisation's sessions. Never returns a secret. */
  async listSessions() {
    return this._data('GET', '/v1/sessions');
  }

  /** End a session. A caller may always end its own. */
  async revokeSession(id) {
    return this._data('DELETE', `/v1/sessions/${encodeURIComponent(id)}`);
  }

  // ---- documents ---------------------------------------------------------

  /**
   * Upload a PDF. Returns `{documentId, bytes}`; the id is the SHA-256 of the
   * bytes, so uploading identical content twice is idempotent.
   *
   * @param {Uint8Array} bytes
   */
  async upload(bytes) {
    return this._data('POST', '/v1/documents', { body: bytes });
  }

  /** Download a stored PDF by content id. Returns raw bytes. */
  async download(documentId) {
    return this._request('GET', `/v1/documents/${encodeURIComponent(documentId)}`, { raw: true });
  }

  /**
   * Delete a document by content id. Refused with 409 while an active job or
   * an open review references it; an unknown or foreign id is a 404.
   */
  async deleteDocument(documentId) {
    return this._data('DELETE', `/v1/documents/${encodeURIComponent(documentId)}`);
  }

  // ---- redaction ---------------------------------------------------------

  /**
   * Enqueue a redaction. Asynchronous because it is genuinely slow on a large
   * document; the returned job id is what you poll.
   *
   * @param {object} request
   * @param {string} request.documentId
   * @param {string[]} [request.terms]     Literal strings to delete.
   * @param {string[]} [request.patterns]  Regular-expression sources.
   * @param {object[]} [request.rects]     `{page, x, y, w, h}` regions.
   * @param {boolean} [request.caseSensitive]
   * @param {boolean} [request.pdfjs]
   * @param {string} [request.idempotencyKey]
   */
  async redact(request) {
    const headers = {};
    if (request.idempotencyKey) headers['idempotency-key'] = request.idempotencyKey;
    return this._data('POST', '/v1/redactions', {
      body: {
        documentId: request.documentId,
        terms: request.terms,
        patterns: request.patterns,
        rects: request.rects,
        caseSensitive: request.caseSensitive,
        pdfjs: request.pdfjs,
      },
      headers,
    });
  }

  async getJob(jobId) {
    return this._data('GET', `/v1/jobs/${encodeURIComponent(jobId)}`);
  }

  /** List jobs, newest first. Returns `{items, total}`. */
  async listJobs({ limit, status } = {}) {
    const { data, meta } = await this._request('GET', '/v1/jobs', { query: { limit, status } });
    return { items: data, total: meta ? meta.total : data.length };
  }

  /**
   * Poll a job until it reaches a terminal state.
   *
   * Resolves on `succeeded`, `failed` and `refused` alike: a refused job is a
   * real outcome the caller must see, not an exception to swallow. Inspect
   * `job.status` and `job.error`.
   *
   * @param {string} jobId
   * @param {object} [options]
   * @param {number} [options.intervalMs]    Initial poll interval. Default 250ms.
   * @param {number} [options.maxIntervalMs] Cap for the backoff. Default 5s.
   * @param {number} [options.timeoutMs]     Give up after this long. Default 5 min.
   */
  async waitForJob(jobId, { intervalMs = 250, maxIntervalMs = 5_000, timeoutMs = 300_000 } = {}) {
    const deadline = Date.now() + timeoutMs;
    let delay = intervalMs;
    for (;;) {
      const job = await this.getJob(jobId);
      if (TERMINAL.has(job.status)) return job;
      if (Date.now() + delay > deadline) {
        throw new RedactLocalError(`Job ${jobId} did not finish within ${timeoutMs}ms`, {
          code: 'timeout',
          status: 0,
          details: { jobId, lastStatus: job.status },
        });
      }
      await sleep(delay);
      delay = Math.min(Math.round(delay * 1.5), maxIntervalMs);
    }
  }

  /** The structured verification report for a finished job. */
  async getReport(jobId) {
    return this._data('GET', `/v1/jobs/${encodeURIComponent(jobId)}/report`);
  }

  /** The same report rendered as plain text. */
  async getReportText(jobId) {
    return this._request('GET', `/v1/jobs/${encodeURIComponent(jobId)}/report`, {
      raw: true,
      query: { format: 'text' },
    });
  }

  /**
   * Upload, redact, wait and download in one call.
   *
   * Refuses to hand back bytes for a job that did not succeed. A FAILED report
   * means the engine could not prove the secrets are gone; returning the file
   * anyway would defeat the entire product. An INCOMPLETE report is returned
   * with its checks intact, because "some checks could not run" is a different
   * fact from "a check failed" and the caller must see which one it is.
   *
   * @returns {Promise<{job: object, report: object, bytes: Uint8Array}>}
   */
  async redactPdf(bytes, selection, { poll } = {}) {
    const { documentId } = await this.upload(bytes);
    const job = await this.redact({ documentId, ...selection });
    const finished = await this.waitForJob(job.id, poll);
    if (finished.status !== 'succeeded') {
      throw new RedactLocalError(
        `Redaction ${finished.status}: ${finished.error && finished.error.message ? finished.error.message : 'no output was produced'}`,
        { code: finished.status, status: 0, details: { jobId: finished.id } },
      );
    }
    const report = await this.getReport(finished.id);
    if (report.status === 'FAILED') {
      throw new RedactLocalError('Verification failed; the output PDF must not be used', {
        code: 'verification_failed',
        status: 0,
        details: { jobId: finished.id, checks: report.checks },
      });
    }
    const output = await this.download(finished.result.outputId);
    return { job: finished, report, bytes: output };
  }

  // ---- discovery ---------------------------------------------------------

  /** Run PII detection over an uploaded document. Returns `{findings, ...}`. */
  async discover(documentId, { types } = {}) {
    return this._data('POST', '/v1/discoveries', { body: { documentId, types } });
  }

  // ---- review workflow ---------------------------------------------------

  /** Create a review: runs discovery and stores the candidate list. */
  async createReview({ documentId, types }) {
    return this._data('POST', '/v1/reviews', { body: { documentId, types } });
  }

  /**
   * List reviews. `mine` restricts to the caller's key, `unassigned` to the
   * pool, `assignedTo` to one reviewer's key id.
   */
  async listReviews({ limit, status, assignedTo, unassigned, mine } = {}) {
    const { data, meta } = await this._request('GET', '/v1/reviews', {
      query: {
        limit,
        status,
        assignedTo,
        unassigned: unassigned ? 1 : undefined,
        mine: mine ? 1 : undefined,
      },
    });
    return { items: data, total: meta ? meta.total : data.length };
  }

  async getReview(reviewId) {
    return this._data('GET', `/v1/reviews/${encodeURIComponent(reviewId)}`);
  }

  /**
   * Decide candidates. `decisions` is an array of
   * `{candidateId, decision: 'accepted'|'rejected'|'pending'}`.
   */
  async decide(reviewId, decisions) {
    return this._data('POST', `/v1/reviews/${encodeURIComponent(reviewId)}/decisions`, {
      body: { decisions },
    });
  }

  /**
   * Bulk decision. Requires an explicit selector — there is no implicit
   * "everything", so an empty call can never approve a page of findings.
   */
  async decideBulk(reviewId, { decision, types, confidence, candidateIds, onlyPending }) {
    return this._data('POST', `/v1/reviews/${encodeURIComponent(reviewId)}/decisions/bulk`, {
      body: { decision, types, confidence, candidateIds, onlyPending },
    });
  }

  /** Assign a review to a key id, or pass `null` to return it to the pool. */
  async assignReview(reviewId, assignedTo) {
    return this._data('POST', `/v1/reviews/${encodeURIComponent(reviewId)}/assign`, {
      body: { assignedTo },
    });
  }

  /** Add a comment. `candidateId` pins it to one finding. */
  async addComment(reviewId, body, { candidateId } = {}) {
    return this._data('POST', `/v1/reviews/${encodeURIComponent(reviewId)}/comments`, {
      body: { body, candidateId },
    });
  }

  async listComments(reviewId) {
    return this._data('GET', `/v1/reviews/${encodeURIComponent(reviewId)}/comments`);
  }

  async deleteComment(reviewId, commentId) {
    return this._data(
      'DELETE',
      `/v1/reviews/${encodeURIComponent(reviewId)}/comments/${encodeURIComponent(commentId)}`,
    );
  }

  /** Apply a review. Returns `{review, job}`; the job must still be awaited. */
  async applyReview(reviewId) {
    return this._data('POST', `/v1/reviews/${encodeURIComponent(reviewId)}/apply`);
  }

  // ---- batches -----------------------------------------------------------

  async createBatch({ documentIds, terms, patterns, rects, caseSensitive, pdfjs }) {
    return this._data('POST', '/v1/batches', {
      body: { documentIds, terms, patterns, rects, caseSensitive, pdfjs },
    });
  }

  async getBatch(batchId) {
    return this._data('GET', `/v1/batches/${encodeURIComponent(batchId)}`);
  }

  /**
   * Withdraw the batch's jobs that have not started.
   *
   * Partial by design: a running redaction cannot be stopped, so the response
   * reports `cancelled`, `running` and `alreadySettled` counts rather than
   * claiming the whole batch stopped.
   */
  async cancelBatch(batchId) {
    return this._data('POST', `/v1/batches/${encodeURIComponent(batchId)}/cancel`);
  }

  /**
   * Re-enqueue the batch's failed and cancelled jobs.
   *
   * The selection must be restated: it is never persisted, so the original is
   * gone once a job settles.
   */
  async retryBatch(batchId, { terms, patterns, rects, caseSensitive, pdfjs }) {
    return this._data('POST', `/v1/batches/${encodeURIComponent(batchId)}/retry`, {
      body: { terms, patterns, rects, caseSensitive, pdfjs },
    });
  }

  /** Per-batch manifest: statuses, verdicts and check outcomes. No content. */
  async getBatchReport(batchId) {
    return this._data('GET', `/v1/batches/${encodeURIComponent(batchId)}/report`);
  }

  // ---- account -----------------------------------------------------------

  async metrics() {
    return this._data('GET', '/v1/metrics');
  }

  async audit({ limit, offset } = {}) {
    return this._data('GET', '/v1/audit', { query: { limit, offset } });
  }

  async usage() {
    return this._data('GET', '/v1/usage');
  }

  async pricing() {
    return this._data('GET', '/v1/pricing');
  }

  async billing() {
    return this._data('GET', '/v1/billing');
  }
}

export default RedactLocalClient;
