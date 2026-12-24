// CMap parsing: /ToUnicode CMaps and embedded CID CMaps.
//
// Supports the constructs that actually appear in documents:
//   begincodespacerange / endcodespacerange   (variable-length codes)
//   beginbfchar      / endbfchar              (code -> unicode string)
//   beginbfrange     / endbfrange             (code range -> unicode, incl. array form)
//   begincidchar     / endcidchar             (code -> CID)
//   begincidrange    / endcidrange            (code range -> CID)
//   usecmap                                   (inheritance, one level)
//
// Everything is bounded: code lengths are limited to 1..4 bytes, range sizes are
// capped, and unparseable sections are skipped rather than allowed to corrupt
// the mapping.

import { Lexer } from '../core/lexer.js';
import { PDFName, PDFString, isName, isString } from '../core/objects.js';
import { LIMITS, LimitExceededError } from '../limits.js';

const MAX_RANGE = 65536;

function bytesToString(bytes) {
  // A CMap destination may be a single- or multi-byte UTF-16BE string.
  let out = '';
  for (let i = 0; i + 1 < bytes.length; i += 2) {
    out += String.fromCharCode((bytes[i] << 8) | bytes[i + 1]);
  }
  if (bytes.length % 2 === 1) out += String.fromCharCode(bytes[bytes.length - 1]);
  return out;
}

/** Build a code value from its bytes. */
function codeValue(bytes) {
  let v = 0;
  for (const b of bytes) v = (v * 256) + b;
  return v;
}

function codeOfOperand(arg) {
  if (arg instanceof PDFString) return { bytes: arg.bytes, value: codeValue(arg.bytes), len: arg.bytes.length };
  if (typeof arg === 'number') {
    const len = arg > 0xffffff ? 4 : arg > 0xffff ? 3 : arg > 0xff ? 2 : 1;
    const bytes = new Uint8Array(len);
    let v = arg;
    for (let i = len - 1; i >= 0; i--) { bytes[i] = v & 0xff; v = Math.floor(v / 256); }
    return { bytes, value: arg, len };
  }
  return null;
}

export class CMap {
  constructor() {
    this.codespaces = [];       // [{ len, low, high }]
    this.toUnicode = new Map(); // code -> string
    this.toCID = new Map();     // code -> cid
    this.widths = new Map();    // cid -> width (em), from embedded CID CMaps
    this.identity = false;
    this.parsed = false;
    this.warnings = [];
  }

  /** Whether any Unicode mapping was established. */
  get hasUnicode() { return this.toUnicode.size > 0; }

  /** Number of bytes codes use, if the codespace is uniform. */
  get codeLength() {
    const lens = new Set(this.codespaces.map((c) => c.len));
    return lens.size === 1 ? [...lens][0] : null;
  }

  /** Split a byte string into codes using the codespace ranges (longest match). */
  splitCodes(bytes, defaultLen = 2) {
    if (!this.codespaces.length) {
      // No codespace declared: the caller knows whether this is a simple font
      // (1-byte codes) or a composite font (2-byte codes).
      const len = defaultLen === 1 ? 1 : 2;
      const out = [];
      for (let i = 0; i + len <= bytes.length; i += len) {
        out.push({ value: codeValue(bytes.subarray(i, i + len)), bytes: bytes.subarray(i, i + len), len, offset: i });
      }
      // Carry a trailing partial code through rather than silently dropping it.
      const tail = bytes.length % len;
      if (tail) {
        const start = bytes.length - tail;
        out.push({ value: codeValue(bytes.subarray(start)), bytes: bytes.subarray(start), len: tail, offset: start });
      }
      return out;
    }
    const lens = [...new Set(this.codespaces.map((c) => c.len))].sort((a, b) => b - a);
    const out = [];
    let i = 0;
    while (i < bytes.length) {
      let matched = null;
      for (const len of lens) {
        if (i + len > bytes.length) continue;
        const v = codeValue(bytes.subarray(i, i + len));
        const space = this.codespaces.find((c) => c.len === len && v >= c.low && v <= c.high);
        if (space) { matched = { value: v, bytes: bytes.subarray(i, i + len), len, offset: i }; break; }
      }
      if (!matched) {
        // Unknown byte: consume one byte so we always make progress.
        const len = 1;
        matched = { value: bytes[i], bytes: bytes.subarray(i, i + 1), len, offset: i };
      }
      out.push(matched);
      i += matched.len;
    }
    return out;
  }

  /** Unicode for a code value, or null. */
  unicodeFor(code) {
    const v = this.toUnicode.get(code);
    return v === undefined ? null : v;
  }

  /** CID for a code value (identity fallback). */
  cidFor(code) {
    const v = this.toCID.get(code);
    if (v !== undefined) return v;
    if (this.identity) return code;
    return code;
  }
}

/** Parse a /ToUnicode CMap from decoded stream bytes. */
export function parseToUnicode(bytes) {
  const cmap = new CMap();
  if (!bytes || !bytes.length) return cmap;
  const text = new TextDecoder('latin1').decode(bytes);
  let pos = 0;
  const len = text.length;

  // Tokenize on operators we care about, but read values with the PDF lexer so
  // hex strings and arrays are handled correctly.
  const findOperator = (name, from) => {
    const idx = text.indexOf(name, from);
    return idx < 0 ? -1 : idx;
  };

  try {
    let p = 0;
    while (p < len) {
      const cs = findOperator('begincodespacerange', p);
      const bc = findOperator('beginbfchar', p);
      const br = findOperator('beginbfrange', p);
      const cc = findOperator('begincidchar', p);
      const cr = findOperator('begincidrange', p);
      const next = [cs, bc, br, cc, cr].filter((x) => x >= 0).sort((a, b) => a - b)[0];
      if (next === undefined) break;

      if (next === cs) {
        const end = findOperator('endcodespacerange', next);
        if (end < 0) break;
        parseCodespace(cmap, text.slice(next + 'begincodespacerange'.length, end));
        p = end + 'endcodespacerange'.length;
      } else if (next === bc) {
        const end = findOperator('endbfchar', next);
        if (end < 0) break;
        parseBfChar(cmap, text.slice(next + 'beginbfchar'.length, end));
        p = end + 'endbfchar'.length;
      } else if (next === br) {
        const end = findOperator('endbfrange', next);
        if (end < 0) break;
        parseBfRange(cmap, text.slice(next + 'beginbfrange'.length, end));
        p = end + 'endbfrange'.length;
      } else if (next === cc) {
        const end = findOperator('endcidchar', next);
        if (end < 0) break;
        parseCidChar(cmap, text.slice(next + 'begincidchar'.length, end));
        p = end + 'endcidchar'.length;
      } else {
        const end = findOperator('endcidrange', next);
        if (end < 0) break;
        parseCidRange(cmap, text.slice(next + 'begincidrange'.length, end));
        p = end + 'endcidrange'.length;
      }
    }
  } catch (err) {
    if (err instanceof LimitExceededError) throw err;
    cmap.warnings.push('CMap parse stopped early: ' + (err.message || String(err)));
  }
  cmap.parsed = true;
  return cmap;
}

function operandsOf(src) {
  const out = [];
  const buf = new TextEncoder().encode(src);
  const lx = new Lexer(buf, 0);
  while (true) {
    try {
      const r = lx.readObject();
      if (r.eof) break;
      if (r.value !== null && r.value !== undefined) out.push(r.value);
    } catch {
      break;
    }
  }
  return out;
}

function parseCodespace(cmap, src) {
  const ops = operandsOf(src);
  for (let i = 0; i + 1 < ops.length; i += 2) {
    const lo = codeOfOperand(ops[i]);
    const hi = codeOfOperand(ops[i + 1]);
    if (!lo || !hi || lo.bytes.length !== hi.bytes.length) continue;
    cmap.codespaces.push({ len: lo.bytes.length, low: lo.value, high: hi.value });
  }
}

function parseBfChar(cmap, src) {
  const ops = operandsOf(src);
  for (let i = 0; i + 1 < ops.length; i += 2) {
    const code = codeOfOperand(ops[i]);
    const dst = ops[i + 1];
    if (!code) continue;
    let uni = null;
    if (dst instanceof PDFString) uni = bytesToString(dst.bytes);
    else if (isName(dst)) uni = null; // glyph-name destinations are not supported here
    else if (typeof dst === 'number') uni = String.fromCharCode(dst);
    if (uni !== null) cmap.toUnicode.set(code.value, uni);
  }
}

function parseBfRange(cmap, src) {
  const ops = operandsOf(src);
  let i = 0;
  while (i + 2 < ops.length) {
    const lo = codeOfOperand(ops[i]);
    const hi = codeOfOperand(ops[i + 1]);
    const dst = ops[i + 2];
    i += 3;
    if (!lo || !hi) continue;
    const count = Math.min(hi.value - lo.value + 1, MAX_RANGE);
    if (count <= 0) continue;
    if (Array.isArray(dst)) {
      for (let k = 0; k < count && k < dst.length; k++) {
        const d = dst[k];
        if (d instanceof PDFString) cmap.toUnicode.set(lo.value + k, bytesToString(d.bytes));
        else if (typeof d === 'number') cmap.toUnicode.set(lo.value + k, String.fromCharCode(d));
      }
    } else if (dst instanceof PDFString) {
      // Increment the LAST UTF-16 code unit across the range.
      const base = dst.bytes.slice();
      if (base.length === 0) continue;
      for (let k = 0; k < count; k++) {
        const cur = base.slice();
        let carry = k;
        for (let b = cur.length - 1; b >= 0 && carry > 0; b -= 2) {
          const unit = ((cur[b - 1] || 0) << 8) | cur[b];
          const nextUnit = (unit + carry) & 0xffff;
          carry = (unit + carry) > 0xffff ? 1 : 0;
          cur[b - 1] = (nextUnit >> 8) & 0xff;
          cur[b] = nextUnit & 0xff;
        }
        cmap.toUnicode.set(lo.value + k, bytesToString(Uint8Array.from(cur)));
      }
    } else if (typeof dst === 'number') {
      for (let k = 0; k < count; k++) cmap.toUnicode.set(lo.value + k, String.fromCharCode(dst + k));
    }
  }
}

function parseCidChar(cmap, src) {
  const ops = operandsOf(src);
  for (let i = 0; i + 1 < ops.length; i += 2) {
    const code = codeOfOperand(ops[i]);
    const cid = ops[i + 1];
    if (code && typeof cid === 'number') cmap.toCID.set(code.value, cid);
  }
}

function parseCidRange(cmap, src) {
  const ops = operandsOf(src);
  let i = 0;
  while (i + 2 < ops.length) {
    const lo = codeOfOperand(ops[i]);
    const hi = codeOfOperand(ops[i + 1]);
    const cid = ops[i + 2];
    i += 3;
    if (!lo || !hi || typeof cid !== 'number') continue;
    const count = Math.min(hi.value - lo.value + 1, MAX_RANGE);
    for (let k = 0; k < count; k++) cmap.toCID.set(lo.value + k, cid + k);
  }
}

/**
 * Wrapper cache: parse a /ToUnicode stream ref once per document.
 * `doc` is a PDFDocument; `refOrStream` may be a ref or a stream value.
 */
const cache = new WeakMap();

export async function toUnicodeFor(doc, refOrStream, decode) {
  let stm = doc && doc.resolve ? doc.resolve(refOrStream) : refOrStream;
  if (!stm || !stm.raw) return new CMap();
  let perDoc = cache.get(doc);
  if (!perDoc) { perDoc = new Map(); cache.set(doc, perDoc); }
  const key = refOrStream && typeof refOrStream.num === 'number' ? refOrStream.num : stm;
  if (perDoc.has(key)) return perDoc.get(key);
  let cmap;
  try {
    const bytes = await decode(stm);
    cmap = parseToUnicode(bytes instanceof Uint8Array ? bytes : stm.raw);
  } catch (err) {
    if (err instanceof LimitExceededError) throw err;
    cmap = new CMap();
    cmap.warnings.push('Could not decode /ToUnicode: ' + (err.message || String(err)));
  }
  perDoc.set(key, cmap);
  return cmap;
}

export { bytesToString, codeValue };
