// Hardened PDF tokenizer.
//
// Works on a Uint8Array buffer at a cursor position. Every token type that can
// grow without bound (names, strings, arrays, dictionaries, nesting) is capped
// by LIMITS and throws LimitExceededError rather than exhausting memory.

import { PDFName, PDFRef, PDFString, PDFDict, PDFStream, isWs, isRegular, isDelim } from './objects.js';
import { LIMITS, LimitExceededError } from '../limits.js';

const TD = new TextDecoder('latin1');
const decodeLatin1 = (bytes) => TD.decode(bytes);

/** Value of a hex digit byte, or -1. */
export function hexVal(b) {
  if (b === undefined) return -1;
  if (b >= 0x30 && b <= 0x39) return b - 0x30;
  if (b >= 0x41 && b <= 0x46) return b - 0x41 + 10;
  if (b >= 0x61 && b <= 0x66) return b - 0x61 + 10;
  return -1;
}

export function isNumeric(tok) {
  return /^[+-]?(\d+\.?\d*|\.\d+)$/.test(tok);
}

export function indexOfBytes(buf, str, from = 0) {
  const needle = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i++) needle[i] = str.charCodeAt(i) & 0xff;
  if (needle.length === 0) return from;
  return indexOfUint8(buf, needle, from);
}

export function indexOfUint8(buf, needle, from = 0) {
  const n0 = needle[0];
  const limit = buf.length - needle.length;
  outer: for (let i = Math.max(0, from); i <= limit; i++) {
    if (buf[i] !== n0) continue;
    for (let j = 1; j < needle.length; j++) {
      if (buf[i + j] !== needle[j]) continue outer;
    }
    return i;
  }
  return -1;
}

export class Lexer {
  constructor(buf, pos = 0, opts = {}) {
    this.buf = buf;
    this.pos = pos;
    this.depth = 0;
    this.maxNesting = opts.maxNesting ?? LIMITS.maxNesting;
    // Optional callback: (PDFRef) => number|null. Lets stream parsing honor an
    // indirect /Length without the lexer knowing about the document.
    this.resolveLength = opts.resolveLength || null;
  }

  peek() { return this.buf[this.pos]; }
  eof() { return this.pos >= this.buf.length; }

  skipWhitespace() {
    const buf = this.buf;
    const len = buf.length;
    while (this.pos < len) {
      const b = buf[this.pos];
      if (isWs(b)) { this.pos++; continue; }
      if (b === 0x25) { // '%' comment runs to end of line
        while (this.pos < len && buf[this.pos] !== 0x0a && buf[this.pos] !== 0x0d) this.pos++;
        continue;
      }
      break;
    }
  }

  readRegularToken(maxLen = LIMITS.maxNameLength) {
    const start = this.pos;
    const buf = this.buf;
    while (this.pos < buf.length && !isWs(buf[this.pos]) && !isDelim(buf[this.pos])) {
      this.pos++;
      if (this.pos - start > maxLen) throw new LimitExceededError('PDF token exceeds length limit');
    }
    return decodeLatin1(buf.subarray(start, this.pos));
  }

  /** Skip whitespace and read a bare keyword token (possibly empty). */
  readKeyword() {
    this.skipWhitespace();
    return this.readRegularToken();
  }

  /** Skip whitespace and read an unsigned integer token, or null. */
  readUnsigned() {
    this.skipWhitespace();
    const buf = this.buf;
    const start = this.pos;
    while (this.pos < buf.length && buf[this.pos] >= 0x30 && buf[this.pos] <= 0x39) this.pos++;
    if (this.pos === start) return null;
    const val = Number(decodeLatin1(buf.subarray(start, this.pos)));
    return Number.isFinite(val) ? val : null;
  }

  /** Reads a name after the '/' delimiter. #xx escapes are decoded. */
  readName() {
    this.pos++; // skip '/'
    const buf = this.buf;
    const bytes = [];
    while (this.pos < buf.length) {
      let b = buf[this.pos];
      if (isWs(b) || isDelim(b)) break;
      this.pos++;
      if (b === 0x23 && this.pos + 1 < buf.length) { // '#'
        const h = hexVal(buf[this.pos]);
        const l = hexVal(buf[this.pos + 1]);
        if (h >= 0 && l >= 0) { b = (h << 4) | l; this.pos += 2; }
      }
      bytes.push(b);
      if (bytes.length > LIMITS.maxNameLength) throw new LimitExceededError('PDF name exceeds length limit');
    }
    return new PDFName(decodeLatin1(Uint8Array.from(bytes)));
  }

  /** Reads a literal string, honoring escapes and balanced parentheses. */
  readLiteralString() {
    this.pos++; // skip '('
    const buf = this.buf;
    const bytes = [];
    let depth = 1;
    while (this.pos < buf.length) {
      const b = buf[this.pos++];
      if (b === 0x5c) { // backslash
        const n = buf[this.pos];
        if (n === undefined) break;
        if (n === 0x6e) { bytes.push(0x0a); this.pos++; }
        else if (n === 0x72) { bytes.push(0x0d); this.pos++; }
        else if (n === 0x74) { bytes.push(0x09); this.pos++; }
        else if (n === 0x62) { bytes.push(0x08); this.pos++; }
        else if (n === 0x66) { bytes.push(0x0c); this.pos++; }
        else if (n === 0x28 || n === 0x29 || n === 0x5c) { bytes.push(n); this.pos++; }
        else if (n === 0x0d) { this.pos++; if (buf[this.pos] === 0x0a) this.pos++; } // line continuation
        else if (n === 0x0a) { this.pos++; }
        else if (n >= 0x30 && n <= 0x37) {
          let v = 0, k = 0;
          while (k < 3 && buf[this.pos] >= 0x30 && buf[this.pos] <= 0x37) {
            v = v * 8 + (buf[this.pos++] - 0x30); k++;
          }
          bytes.push(v & 0xff);
        } else { bytes.push(n); this.pos++; }
      } else if (b === 0x28) { depth++; bytes.push(b); }
      else if (b === 0x29) {
        depth--;
        if (depth === 0) break;
        bytes.push(b);
      } else bytes.push(b);
      if (bytes.length > LIMITS.maxStringLength) throw new LimitExceededError('PDF string exceeds length limit');
    }
    return new PDFString(Uint8Array.from(bytes));
  }

  readHexString() {
    this.pos++; // skip '<'
    const buf = this.buf;
    const hex = [];
    while (this.pos < buf.length) {
      const b = buf[this.pos++];
      if (b === 0x3e) break;
      if (isWs(b)) continue;
      hex.push(b);
      if (hex.length > LIMITS.maxStringLength * 2 + 2) throw new LimitExceededError('PDF hex string exceeds length limit');
    }
    const out = new Uint8Array(Math.ceil(hex.length / 2));
    for (let i = 0, j = 0; i < hex.length; i += 2, j++) {
      const h = hexVal(hex[i]);
      const l = i + 1 < hex.length ? hexVal(hex[i + 1]) : 0;
      out[j] = ((h < 0 ? 0 : h) << 4) | (l < 0 ? 0 : l);
    }
    return new PDFString(out);
  }

  /** Reads a full object. Returns {value} or {eof:true}. */
  readObject() {
    this.skipWhitespace();
    if (this.eof()) return { eof: true };
    const buf = this.buf;
    const b = buf[this.pos];

    if (b === 0x2f) return { value: this.readName() };
    if (b === 0x28) return { value: this.readLiteralString() };
    if (b === 0x3c) {
      if (buf[this.pos + 1] === 0x3c) {
        if (this.depth >= this.maxNesting) throw new LimitExceededError('PDF nesting exceeds limit');
        this.depth++;
        try { return this.readDictOrStream(); } finally { this.depth--; }
      }
      return { value: this.readHexString() };
    }
    if (b === 0x5b) { // '['
      if (this.depth >= this.maxNesting) throw new LimitExceededError('PDF nesting exceeds limit');
      this.depth++;
      try {
        this.pos++;
        const arr = [];
        while (true) {
          this.skipWhitespace();
          if (this.eof()) break;
          if (buf[this.pos] === 0x5d) { this.pos++; break; }
          const before = this.pos;
          const { value } = this.readObject();
          if (this.pos === before) this.pos++; // always make progress
          arr.push(value);
          if (arr.length > LIMITS.maxArrayLength) throw new LimitExceededError('PDF array exceeds length limit');
        }
        return { value: arr };
      } finally { this.depth--; }
    }
    if (b === 0x5d || b === 0x3e || b === 0x29 || b === 0x7b || b === 0x7d) {
      this.pos++;
      return { value: null };
    }

    const tok = this.readRegularToken();
    if (tok === '') { this.pos++; return { value: null }; }
    if (tok === 'true') return { value: true };
    if (tok === 'false') return { value: false };
    if (tok === 'null') return { value: null };

    if (isNumeric(tok)) {
      const save = this.pos;
      const num = Number(tok);
      if (Number.isFinite(num)) {
        const ref = this.tryReadRef(num);
        if (ref) return { value: ref };
      }
      this.pos = save;
      return { value: Number.isFinite(num) ? num : 0 };
    }
    return { value: { op: tok } };
  }

  tryReadRef(num) {
    if (!Number.isInteger(num) || num < 0) return null;
    const save = this.pos;
    this.skipWhitespace();
    const buf = this.buf;
    const startGen = this.pos;
    while (this.pos < buf.length && buf[this.pos] >= 0x30 && buf[this.pos] <= 0x39) this.pos++;
    if (this.pos === startGen) { this.pos = save; return null; }
    const gen = Number(decodeLatin1(buf.subarray(startGen, this.pos)));
    this.skipWhitespace();
    if (buf[this.pos] !== 0x52) { this.pos = save; return null; } // 'R'
    const after = buf[this.pos + 1];
    if (after !== undefined && isRegular(after)) { this.pos = save; return null; }
    this.pos++;
    return new PDFRef(num, gen);
  }

  readDict() {
    this.pos += 2; // skip '<<'
    const buf = this.buf;
    const dict = new PDFDict();
    while (true) {
      this.skipWhitespace();
      if (this.eof()) break;
      if (buf[this.pos] === 0x3e && buf[this.pos + 1] === 0x3e) { this.pos += 2; break; }
      if (buf[this.pos] !== 0x2f) {
        // Malformed: consume one token to guarantee progress.
        const before = this.pos;
        const r = this.readObject();
        if (this.pos === before) this.pos++;
        if (r && r.eof) break;
        continue;
      }
      const key = this.readName().name;
      const { value } = this.readObject();
      dict.set(key, value);
      if (dict.size > LIMITS.maxDictEntries) throw new LimitExceededError('PDF dictionary exceeds entry limit');
    }
    return dict;
  }

  readDictOrStream() {
    const dict = this.readDict();
    const save = this.pos;
    const buf = this.buf;
    this.skipWhitespace();
    if (!this.matchKeyword('stream')) { this.pos = save; return { value: dict }; }
    // 'stream' must be followed by CRLF or LF (tolerate CR too).
    if (buf[this.pos] === 0x0d) { this.pos++; if (buf[this.pos] === 0x0a) this.pos++; }
    else if (buf[this.pos] === 0x0a) this.pos++;

    const start = this.pos;
    const len = this.resolveLengthValue(dict);
    if (typeof len === 'number' && len >= 0 && start + len <= buf.length) {
      let probe = start + len;
      while (probe < buf.length && isWs(buf[probe])) probe++;
      if (this.matchesAt(probe, 'endstream')) {
        this.pos = probe + 9;
        return { value: new PDFStream(dict, buf.subarray(start, start + len)) };
      }
      // Length looks wrong; fall through to keyword search.
    }
    const idx = indexOfBytes(buf, 'endstream', start);
    let end;
    if (idx < 0) {
      end = buf.length;
      this.pos = buf.length;
    } else {
      end = idx;
      if (end > start && buf[end - 1] === 0x0a) end--;
      if (end > start && buf[end - 1] === 0x0d) end--;
      this.pos = idx + 9;
    }
    return { value: new PDFStream(dict, buf.subarray(start, end)) };
  }

  resolveLengthValue(dict) {
    const len = dict.get('Length');
    if (typeof len === 'number') return len;
    if (len instanceof PDFRef && typeof this.resolveLength === 'function') {
      try { return this.resolveLength(len); } catch { return null; }
    }
    return null;
  }

  matchesAt(pos, keyword) {
    if (pos < 0 || pos + keyword.length > this.buf.length) return false;
    for (let i = 0; i < keyword.length; i++) {
      if (this.buf[pos + i] !== keyword.charCodeAt(i)) return false;
    }
    return true;
  }

  matchKeyword(keyword) {
    if (!this.matchesAt(this.pos, keyword)) return false;
    const after = this.buf[this.pos + keyword.length];
    if (after !== undefined && isRegular(after)) return false;
    this.pos += keyword.length;
    return true;
  }
}
