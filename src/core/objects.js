// PDF object model. Everything that can appear between "obj" and "endobj".
// Pure data: callers treat these values as immutable snapshots once built, and
// construct new instances (clone / with) rather than mutating in place.

export class PDFName {
  constructor(name) { this.name = name; }
  toString() { return '/' + this.name; }
}

export class PDFRef {
  constructor(num, gen) { this.num = num; this.gen = gen; }
  toString() { return `${this.num} ${this.gen} R`; }
}

export class PDFString {
  constructor(bytes) { this.bytes = bytes; } // Uint8Array of raw string bytes
}

// A stream object: dictionary + raw (still encoded) bytes.
export class PDFStream {
  constructor(dict, raw) {
    this.dict = dict;
    this.raw = raw;
  }
}

export class PDFDict {
  constructor(map = new Map()) { this.map = new Map(map); }
  get(key) { return this.map.get(key); }
  set(key, value) { this.map.set(key, value); return this; }
  has(key) { return this.map.has(key); }
  delete(key) { return this.map.delete(key); }
  keys() { return [...this.map.keys()]; }
  entries() { return [...this.map.entries()]; }
  clone() { return new PDFDict(this.map); }
  /** Immutable-style update: returns a new dict with one key replaced. */
  with(key, value) { const d = this.clone(); d.set(key, value); return d; }
  get size() { return this.map.size; }
}

export function isName(v) { return v instanceof PDFName; }
export function isRef(v) { return v instanceof PDFRef; }
export function isDict(v) { return v instanceof PDFDict; }
export function isStream(v) { return v instanceof PDFStream; }
export function isArray(v) { return Array.isArray(v); }
export function isString(v) { return v instanceof PDFString; }
export function isNumber(v) { return typeof v === 'number' && Number.isFinite(v); }
export function isBool(v) { return typeof v === 'boolean'; }

// PDF whitespace / delimiter helpers
export const WHITESPACE = new Set([0x00, 0x09, 0x0a, 0x0c, 0x0d, 0x20]);
export const DELIMITERS = new Set([0x28, 0x29, 0x3c, 0x3e, 0x5b, 0x5d, 0x7b, 0x7d, 0x2f, 0x25]);

export function isWs(b) { return WHITESPACE.has(b); }
export function isDelim(b) { return DELIMITERS.has(b); }
export function isRegular(b) { return !WHITESPACE.has(b) && !DELIMITERS.has(b); }
