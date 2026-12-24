// Hard resource bounds and fail-closed error types.
//
// Every parser / decoder entry point consults these limits. Exceeding a limit
// throws a typed error; callers must fail closed (never emit a "successful"
// output from a partially processed document).

export const LIMITS = Object.freeze({
  maxInputBytes: 256 * 1024 * 1024,
  maxObjects: 500_000,
  maxStreamBytes: 128 * 1024 * 1024,
  maxDecompressedBytes: 128 * 1024 * 1024,
  maxNameLength: 4096,
  maxStringLength: 32 * 1024 * 1024,
  maxArrayLength: 200_000,
  maxDictEntries: 100_000,
  maxNesting: 100,
  maxRecursion: 64,
  maxPages: 50_000,
  maxGlyphsPerPage: 2_000_000,
  maxFormDepth: 24,
  maxWidthRanges: 200_000,
});

export class RedactLocalError extends Error {
  constructor(message, code) {
    super(message);
    this.name = this.constructor.name;
    this.code = code || 'ERROR';
  }
}

export class LimitExceededError extends RedactLocalError {
  constructor(message) { super(message, 'LIMIT_EXCEEDED'); }
}

export class UnsupportedStructureError extends RedactLocalError {
  constructor(message) { super(message, 'UNSUPPORTED'); }
}

export class EncryptedDocumentError extends RedactLocalError {
  constructor(message) { super(message || 'Document is encrypted; provide the password or use an unencrypted copy.', 'ENCRYPTED'); }
}

export class ParseError extends RedactLocalError {
  constructor(message) { super(message, 'PARSE_ERROR'); }
}

export class VerificationError extends RedactLocalError {
  constructor(message) { super(message, 'VERIFICATION_FAILED'); }
}

/** Throw a LimitExceededError if `n` exceeds `limit`. */
export function checkLimit(n, limit, what) {
  if (typeof n === 'number' && n > limit) {
    throw new LimitExceededError(`${what} exceeds limit (${n} > ${limit})`);
  }
}
