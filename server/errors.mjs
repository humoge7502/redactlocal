// API error vocabulary and response envelopes.
//
// Every response — success or failure — has the same outer shape, so a client
// writes one unwrapper and one error branch. The envelope carries a machine code
// and a human message; it never carries document content, a redaction term, or a
// stack trace. An error string is the easiest place for a confidential value to
// escape a service, so `message` is composed here from fixed text, and anything
// derived from engine state is passed through only where it cannot contain
// content.

export const ERROR_STATUS = Object.freeze({
  bad_request: 400,
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  payload_too_large: 413,
  unsupported_media_type: 415,
  feature_not_entitled: 422,
  unprocessable: 422,
  encrypted_document: 422,
  unsupported_structure: 422,
  quota_exceeded: 429,
  rate_limited: 429,
  internal: 500,
  not_implemented: 501,
});

export class ApiError extends Error {
  /**
   * @param {keyof typeof ERROR_STATUS} code
   * @param {string} message  fixed text, never derived from document content
   * @param {{details?: object, headers?: object}} [extra]
   */
  constructor(code, message, extra = {}) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = ERROR_STATUS[code] || 500;
    this.details = extra.details || undefined;
    this.headers = extra.headers || undefined;
  }
}

export const badRequest = (m, e) => new ApiError('bad_request', m, e);
export const unauthorized = (m = 'A valid API key is required') => new ApiError('unauthorized', m);
export const forbidden = (m) => new ApiError('forbidden', m);
export const notFound = (m = 'No such resource') => new ApiError('not_found', m);
export const notEntitled = (f) => new ApiError('feature_not_entitled',
  `This edition is not entitled to ${f}`, { details: { feature: f } });

export function successEnvelope(data, meta) {
  return meta === undefined ? { success: true, data } : { success: true, data, meta };
}

export function errorEnvelope(err, requestId) {
  const code = err instanceof ApiError ? err.code : 'internal';
  const message = err instanceof ApiError ? err.message : 'An internal error occurred';
  const body = { success: false, error: { code, message }, requestId };
  if (err instanceof ApiError && err.details) body.error.details = err.details;
  return body;
}
