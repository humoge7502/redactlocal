// Hardened PDF document parser.
//
// Resolves the file the way a conforming reader does:
//   1. locate startxref -> xref table or xref stream
//   2. follow /Prev through incremental updates (last revision wins)
//   3. expand Flate-compressed object streams (ObjStm)
//   4. walk the page tree with inherited attributes (cycle-safe, bounded)
//
// Fails closed: encrypted documents raise EncryptedDocumentError; exceeding a
// limit raises LimitExceededError; a document with no usable xref falls back to
// a bounded linear scan and records that it did so.

import {
  PDFName, PDFRef, PDFDict, PDFStream, isRef, isName, isDict, isArray, isStream,
} from './objects.js';
import { Lexer, indexOfBytes, indexOfUint8 } from './lexer.js';
import { decodeStream, decodeStreamSync } from './filters.js';
import { LIMITS, EncryptedDocumentError, LimitExceededError, ParseError, checkLimit } from '../limits.js';

const ENC = new TextEncoder();
const freeze = (s) => ENC.encode(s);

export class PDFDocument {
  constructor() {
    this.objects = new Map();      // num -> { gen, value }
    this.trailer = new PDFDict();
    this.catalogRef = null;
    this.infoRef = null;
    this.xrefEntries = new Map();  // num -> { type:0|1|2 } (diagnostic / verification)
    this.usedLinearScan = false;
    this.incrementalCount = 0;
    this.encrypted = false;
    this.maxNum = 0;
  }

  getObject(num) {
    const entry = this.objects.get(num);
    return entry ? entry.value : null;
  }

  getGeneration(num) {
    const entry = this.objects.get(num);
    return entry ? entry.gen : 0;
  }

  resolve(v) {
    let guard = 0;
    while (isRef(v) && guard++ < 32) {
      const entry = this.objects.get(v.num);
      if (!entry) return null;
      v = entry.value;
    }
    return isRef(v) ? null : v;
  }

  /** Resolve a reference, returning null on cycles rather than hanging. */
  resolveSafe(v) {
    let guard = 0;
    while (isRef(v) && guard++ < 32) {
      const entry = this.objects.get(v.num);
      if (!entry) return null;
      v = entry.value;
    }
    return v;
  }

  get catalog() {
    return this.catalogRef ? this.resolve(this.catalogRef) : null;
  }

  /** Ordered page dicts with inherited Resources/MediaBox/CropBox/Rotate. */
  getPages() {
    const pages = [];
    const root = this.catalog;
    if (!isDict(root)) return pages;
    const pagesRef = root.get('Pages');
    const visited = new Set();
    const inheritedKeys = ['Resources', 'MediaBox', 'CropBox', 'Rotate', 'UserUnit'];

    const walk = (ref, inherited, depth) => {
      if (depth > LIMITS.maxRecursion) return;
      if (pages.length > LIMITS.maxPages) throw new LimitExceededError('Page count exceeds limit');
      const key = isRef(ref) ? ref.num : null;
      if (key !== null) {
        if (visited.has(key)) return;
        visited.add(key);
      }
      const node = this.resolve(ref);
      if (!isDict(node)) return;
      const nextInherited = { ...inherited };
      for (const k of inheritedKeys) if (node.has(k)) nextInherited[k] = node.get(k);
      const type = node.get('Type');
      const typeName = isName(type) ? type.name : null;
      const kids = this.resolve(node.get('Kids'));
      const isPage = typeName === 'Page' || (typeName !== 'Pages' && isArray(kids) === false && (node.has('Contents') || node.has('MediaBox')));
      if (typeName === 'Pages' || (isArray(kids) && !isPage)) {
        if (isArray(kids)) {
          for (const kid of kids.slice(0, LIMITS.maxPages + 1)) walk(kid, nextInherited, depth + 1);
        }
      } else {
        const page = { ref, dict: node, inherited: nextInherited };
        for (const k of inheritedKeys) {
          if (!node.has(k) && nextInherited[k] !== undefined) page[k] = nextInherited[k];
          else page[k] = node.get(k);
        }
        pages.push(page);
      }
    };
    walk(pagesRef, {}, 0);
    return pages;
  }

  /** Number of objects in the graph (diagnostics). */
  get objectCount() { return this.objects.size; }
}

/** Parse a document from raw bytes. Fails closed on encryption and limits. */
export function readDocument(buf, opts = {}) {
  if (!(buf instanceof Uint8Array)) throw new TypeError('readDocument expects a Uint8Array');
  checkLimit(buf.length, opts.maxInputBytes ?? LIMITS.maxInputBytes, 'Input size');

  const doc = new PDFDocument();

  // Reject non-PDF inputs early (allow leading junk within the first 1024 bytes).
  // A typed ParseError, not a bare Error: the CLI maps `code` to an exit status,
  // and an untyped throw from a malformed input is indistinguishable from the
  // tool itself crashing (70) rather than a client-side refusal to parse.
  const headerAt = indexOfBytes(buf, '%PDF-', 0);
  if (headerAt < 0 || headerAt > 1024) {
    throw new ParseError('Not a PDF: missing %PDF- header');
  }

  // --- 1. Locate startxref near EOF.
  const startxrefPos = findStartXref(buf);
  let parsedXref = false;
  let rootRef = null;
  let trailer = null;
  let infoRef = null;

  if (startxrefPos >= 0) {
    try {
      const xrefPos = readNumberAt(buf, startxrefPos);
      if (xrefPos !== null && xrefPos >= 0 && xrefPos < buf.length) {
        const result = readXrefChain(buf, xrefPos, doc);
        if (result) {
          parsedXref = true;
          trailer = result.trailer;
          rootRef = result.trailer.get('Root');
          infoRef = result.trailer.get('Info');
        }
      }
    } catch (err) {
      if (err instanceof EncryptedDocumentError || err instanceof LimitExceededError) throw err;
      // fall through to linear scan
    }
  }

  if (!parsedXref) {
    // --- Fallback: bounded linear scan for "N G obj" headers. Records the fact.
    doc.usedLinearScan = true;
    linearScan(buf, doc);
    trailer = findTrailerFallback(buf, doc);
    if (!trailer) trailer = new PDFDict();
    rootRef = trailer.get('Root');
    infoRef = trailer.get('Info');
    if (!rootRef) {
      // Last resort: find an object whose /Type is /Catalog.
      for (const [num, entry] of doc.objects) {
        if (isDict(entry.value) && isName(entry.value.get('Type')) && entry.value.get('Type').name === 'Catalog') {
          rootRef = new PDFRef(num, entry.gen);
          break;
        }
      }
    }
  }

  // --- 2. Encryption detection.
  if (trailer.has('Encrypt') || findEncryptInTrailer(buf)) {
    doc.encrypted = true;
    throw new EncryptedDocumentError(
      'Document is encrypted. RedactLocal cannot safely process encrypted PDFs without decryption; decrypt it first or supply the password to a build with decryption support.'
    );
  }

  doc.trailer = trailer || new PDFDict();
  doc.root = rootRef || null;
  doc.catalogRef = rootRef || null;
  doc.infoRef = infoRef || null;
  doc.info = infoRef || null;

  // Catalog stored inline in the trailer (unusual but legal): synthesise an object.
  if (!isRef(rootRef) && isDict(rootRef)) {
    const n = ++doc.maxNum;
    doc.objects.set(n, { gen: 0, value: rootRef });
    doc.catalogRef = new PDFRef(n, 0);
    doc.root = doc.catalogRef;
  }
  if (isRef(infoRef)) doc.info = infoRef;

  return doc;
}

/**
 * Expand object streams after parsing (compressed ones need async decode).
 * Entries already resolved from an explicit xref (type 1) are never overwritten.
 */
export async function expandCompressedObjectStreams(doc) {
  const pending = [];
  for (const [num, entry] of doc.objects) {
    const v = entry.value;
    if (isStream(v) && isName(v.dict.get('Type')) && v.dict.get('Type').name === 'ObjStm') {
      pending.push([num, v]);
    }
  }
  for (const [, stm] of pending) {
    const n = numOr(stm.dict.get('N'), 0);
    const first = numOr(stm.dict.get('First'), 0);
    if (!n || !first || n > LIMITS.maxObjects) continue;
    let data;
    try {
      data = await decodeStream(stm, (v) => doc.resolve(v));
      if (!(data instanceof Uint8Array)) continue;
    } catch (err) {
      if (err instanceof LimitExceededError) throw err;
      continue;
    }
    if (data.length < first) continue;
    const header = new Lexer(data.subarray(0, first), 0);
    const pairs = [];
    for (let i = 0; i < n; i++) {
      const a = header.readObject().value;
      const b = header.readObject().value;
      if (typeof a !== 'number' || typeof b !== 'number') break;
      pairs.push([a, b]);
    }
    for (const [objNum, off] of pairs) {
      // Explicit xref type-1 entries win over object-stream entries.
      if (doc.objects.has(objNum)) continue;
      if (first + off >= data.length) continue;
      try {
        const lx = new Lexer(data, first + off);
        const { value } = lx.readObject();
        if (value !== undefined && value !== null && !(typeof value === 'object' && value !== null && 'eof' in value)) {
          doc.objects.set(objNum, { gen: 0, value });
          if (objNum > doc.maxNum) doc.maxNum = objNum;
        }
      } catch { /* malformed entry: skip it */ }
    }
  }
}

// ---------------------------------------------------------------------------
// xref parsing

function readXrefChain(buf, startPos, doc) {
  const seen = new Set();
  let pos = startPos;
  let newestTrailer = null;
  let first = true;

  while (pos !== null && pos >= 0 && pos < buf.length && !seen.has(pos)) {
    seen.add(pos);
    if (seen.size > 1024) throw new LimitExceededError('Too many incremental revisions');
    const xref = parseXrefSection(buf, pos);
    if (!xref) break;
    if (first) {
      newestTrailer = xref.trailer;
      first = false;
    } else if (newestTrailer) {
      // Hybrid-reference files: merge /XRefStm trailer keys if missing.
      for (const k of ['Root', 'Info', 'Encrypt', 'ID', 'XRefStm']) {
        if (!newestTrailer.has(k) && xref.trailer.has(k)) newestTrailer.set(k, xref.trailer.get(k));
      }
    }
    // Newest entries win: only record numbers not already seen.
    for (const [num, entry] of xref.entries) {
      if (!doc.xrefEntries.has(num)) {
        doc.xrefEntries.set(num, entry);
        if (entry.type === 1) {
          const obj = parseIndirectAt(buf, entry.offset, num);
          if (obj) {
            doc.objects.set(num, obj);
            if (num > doc.maxNum) doc.maxNum = num;
          }
        }
      }
    }
    // Hybrid: /XRefStm points at an xref stream supplementing this table.
    const xrefStm = xref.trailer.get('XRefStm');
    if (typeof xrefStm === 'number' && xrefStm >= 0 && xrefStm < buf.length && !seen.has(xrefStm)) {
      seen.add(xrefStm);
      try {
        const stm = parseXrefStream(buf, xrefStm);
        if (stm) {
          for (const [num, entry] of stm.entries) {
            if (!doc.xrefEntries.has(num)) {
              doc.xrefEntries.set(num, entry);
              if (entry.type === 1) {
                const obj = parseIndirectAt(buf, entry.offset, num);
                if (obj) doc.objects.set(num, obj);
              }
            }
          }
        }
      } catch { /* supplemental xref stream malformed: ignore */ }
    }
    pos = xref.prev;
    if (pos !== null) doc.incrementalCount++;
  }

  // Collect compressed entries and load their object streams.
  if (!newestTrailer) return null;
  return { trailer: newestTrailer };
}

function parseXrefSection(buf, pos) {
  const lx = new Lexer(buf, pos);
  lx.skipWhitespace();
  if (lx.matchesAt(lx.pos, 'xref')) {
    return parseXrefTable(buf, lx);
  }
  const first = buf[lx.pos];
  if (first >= 0x30 && first <= 0x39) {
    return parseXrefStream(buf, pos);
  }
  return null;
}

function parseXrefTable(buf, lx) {
  lx.pos += 4; // 'xref'
  const entries = new Map();
  while (true) {
    lx.skipWhitespace();
    if (lx.matchesAt(lx.pos, 'trailer')) {
      lx.pos += 7;
      const { value } = lx.readObject();
      const trailer = isDict(value) ? value : new PDFDict();
      return { entries, trailer, prev: trailer.get('Prev') ?? null };
    }
    const start = lx.readUnsigned();
    if (start === null) break;
    const count = lx.readUnsigned();
    if (count === null) break;
    for (let i = 0; i < count; i++) {
      lx.skipWhitespace();
      const offset = lx.readUnsigned();
      lx.skipWhitespace();
      const gen = lx.readUnsigned();
      lx.skipWhitespace();
      const typeChar = buf[lx.pos];
      lx.pos++;
      if (offset === null || gen === null) continue;
      const t = typeChar === 0x6e ? 1 : 0; // 'n' in-use, else free
      entries.set(start + i, { type: t, offset, gen });
    }
  }
  return { entries, trailer: new PDFDict(), prev: null };
}

function parseXrefStream(buf, pos) {
  const obj = parseIndirectAt(buf, pos, null);
  if (!obj || !isStream(obj.value)) return null;
  const stm = obj.value;
  const dict = stm.dict;
  const entries = new Map();
  // Xref streams must be decoded before any async work can start, so this path
  // uses the synchronous decoder. In browsers (no synchronous zlib) it returns
  // null and readDocument falls back to the bounded linear scan, recording
  // usedLinearScan = true so verification can report the weaker parse.
  const data = decodeStreamSync(stm);
  if (!data) return null;
  const w = resolveArray(dict.get('W'), obj).map((x) => (typeof x === 'number' ? x : 0));
  if (w.length < 3 || w.some((x) => x < 0)) return { entries, trailer: dict, prev: dict.get('Prev') ?? null };
  const size = numOr(dict.get('Size'), 0);
  const index = Array.isArray(dict.get('Index')) ? dict.get('Index') : [0, size];
  const rowLen = w[0] + w[1] + w[2];
  let p = 0;
  for (let idx = 0; idx + 1 < index.length; idx += 2) {
    const start = typeof index[idx] === 'number' ? index[idx] : 0;
    const count = typeof index[idx + 1] === 'number' ? index[idx + 1] : 0;
    for (let i = 0; i < count; i++, p += rowLen) {
      if (p + rowLen > data.length) break;
      const type = w[0] === 0 ? 1 : readInt(data, p, w[0]);
      const f2 = readInt(data, p + w[0], w[1]);
      const f3 = readInt(data, p + w[0] + w[1], w[2]);
      if (type === 1) entries.set(start + i, { type: 1, offset: f2, gen: f3 });
      else if (type === 2) entries.set(start + i, { type: 2, objStm: f2, index: f3 });
      else entries.set(start + i, { type: 0 });
    }
  }
  return { entries, trailer: dict, prev: dict.get('Prev') ?? null };
}

function readInt(data, offset, width) {
  let v = 0;
  for (let i = 0; i < width; i++) v = v * 256 + (data[offset + i] || 0);
  return v;
}

function resolveArray(v, obj) {
  const resolved = obj && obj.resolve ? obj.resolve(v) : v;
  return Array.isArray(resolved) ? resolved : [];
}

function parseIndirectAt(buf, offset, expectedNum) {
  if (offset < 0 || offset >= buf.length) return null;
  const lx = new Lexer(buf, offset);
  const num = lx.readUnsigned();
  if (num === null) return null;
  if (expectedNum !== null && num !== expectedNum) return null;
  const gen = lx.readUnsigned();
  if (gen === null) return null;
  const kw = lx.readKeyword();
  if (kw !== 'obj') return null;
  try {
    const { value } = lx.readObject();
    if (value === undefined) return null;
    return { gen, value };
  } catch (err) {
    if (err instanceof LimitExceededError) throw err;
    return null;
  }
}

function linearScan(buf, doc) {
  const len = buf.length;
  const objHeaderRe = /^(\d+)\s+(\d+)\s+obj\b/;
  const td = new TextDecoder('latin1');
  let pos = 0;
  while (pos < len) {
    let at = pos;
    let found = null;
    while (at < len) {
      const c = buf[at];
      if (c >= 0x30 && c <= 0x39) {
        const slice = td.decode(buf.subarray(at, Math.min(at + 40, len)));
        const m = objHeaderRe.exec(slice);
        if (m && (at === 0 || buf[at - 1] === 0x0a || buf[at - 1] === 0x0d || buf[at - 1] === 0x20 || buf[at - 1] === 0x09)) {
          const num = Number(m[1]), gen = Number(m[2]);
          if (num > 0 && num < 1e8) { found = { num, gen, headerEnd: at + m[0].length }; break; }
        }
        while (at < len && buf[at] >= 0x30 && buf[at] <= 0x39) at++;
      } else at++;
    }
    if (!found) break;
    if (doc.objects.size > LIMITS.maxObjects) throw new LimitExceededError('Object count exceeds limit');

    const lex = new Lexer(buf, found.headerEnd, { resolveLength: (ref) => { const v = doc.getObject(ref.num); return typeof v === 'number' ? v : null; } });
    let value;
    let nextPos;
    try {
      value = lex.readObject().value;
      nextPos = lex.pos;
    } catch (err) {
      if (err instanceof LimitExceededError) throw err;
      value = null;
      nextPos = found.headerEnd;
    }
    // Skip to the endobj that terminates THIS object.
    const eo = indexOfBytes(buf, 'endobj', nextPos);
    if (eo >= 0) nextPos = eo + 6;
    pos = Math.max(nextPos, found.headerEnd + 1);
    if (value !== undefined && value !== null) {
      doc.objects.set(found.num, { gen: found.gen, value });
      if (found.num > doc.maxNum) doc.maxNum = found.num;
    }
  }
}

function findTrailerFallback(buf, doc) {
  // 1. Classic "trailer << ... >>" — search from the end.
  const marker = freeze('trailer');
  const idx = lastIndexOfUint8(buf, marker);
  if (idx >= 0) {
    const lx = new Lexer(buf, idx + 7);
    try {
      const { value } = lx.readObject();
      if (isDict(value)) return value;
    } catch { /* ignore */ }
  }
  // 2. Any XRef stream dictionary (it doubles as the trailer).
  for (const [, entry] of doc.objects) {
    if (isStream(entry.value) && isName(entry.value.dict.get('Type')) && entry.value.dict.get('Type').name === 'XRef') {
      return entry.value.dict;
    }
  }
  return null;
}

function findEncryptInTrailer(buf) {
  // Only consult dictionaries that are actually trailers, not arbitrary text.
  const marker = freeze('trailer');
  let from = 0;
  let last = -1;
  while (true) {
    const idx = indexOfUint8(buf, marker, from);
    if (idx < 0) break;
    last = idx;
    from = idx + 7;
  }
  if (last >= 0) {
    const lx = new Lexer(buf, last + 7);
    try {
      const { value } = lx.readObject();
      if (isDict(value) && value.has('Encrypt')) return true;
    } catch { /* ignore */ }
  }
  return false;
}

function findStartXref(buf) {
  const marker = freeze('startxref');
  const idx = lastIndexOfUint8(buf, marker, buf.length);
  if (idx < 0) return -1;
  return idx + marker.length;
}

function readNumberAt(buf, pos) {
  const lx = new Lexer(buf, pos);
  lx.skipWhitespace();
  const start = lx.pos;
  while (lx.pos < buf.length && buf[lx.pos] >= 0x30 && buf[lx.pos] <= 0x39) lx.pos++;
  if (lx.pos === start) return null;
  const v = Number(new TextDecoder('latin1').decode(buf.subarray(start, lx.pos)));
  return Number.isFinite(v) ? v : null;
}

function lastIndexOfUint8(buf, needle, limit = buf.length) {
  const n0 = needle[0];
  const min = Math.max(0, (limit ?? buf.length) - needle.length);
  outer: for (let i = min; i >= 0; i--) {
    if (buf[i] !== n0) continue;
    for (let j = 1; j < needle.length; j++) if (buf[i + j] !== needle[j]) continue outer;
    return i;
  }
  return -1;
}

function numOr(v, dflt) { return typeof v === 'number' && Number.isFinite(v) ? v : dflt; }
