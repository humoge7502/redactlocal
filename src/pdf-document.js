// PDF document model: object graph, page tree, trailer access.

import { PDFName, PDFRef, PDFString, PDFDict, PDFStream, isRef, isName, isDict, isArray, isStream, isWs, isRegular } from './pdf-objects.js';
import { Lexer, indexOfBytes } from './pdf-lexer.js';
import { decodeStream } from './pdf-filters.js';

const TD = new TextDecoder('latin1');
const ENC = new TextEncoder();

export class PDFDocument {
  constructor() {
    this.objects = new Map();     // num -> { gen, value }
    this.maxNum = 0;
    this.trailer = new PDFDict();
    this.root = null;             // ref
    this.info = null;
  }

  getObject(num) {
    const entry = this.objects.get(num);
    return entry ? entry.value : null;
  }

  resolve(v) {
    let guard = 0;
    while (isRef(v) && guard++ < 32) {
      v = this.getObject(v.num);
    }
    return v;
  }

  /** Resolve a value one level (ref -> object), used by stream codecs. */
  deref = (v) => this.resolve(v);

  get catalog() {
    return this.root ? this.resolve(this.root) : null;
  }

  /** Ordered list of page dicts, with inherited Resources / MediaBox / CropBox / Rotate. */
  getPages() {
    const pages = [];
    const root = this.catalog;
    if (!root) return pages;
    const pagesRef = root.get('Pages');
    const visited = new Set();
    const inheritedKeys = ['Resources', 'MediaBox', 'CropBox', 'Rotate'];
    const walk = (ref, inherited, depth) => {
      if (depth > 64) return;
      const key = isRef(ref) ? ref.num : null;
      if (key !== null) { if (visited.has(key)) return; visited.add(key); }
      const node = this.resolve(ref);
      if (!node || !isDict(node)) return;
      const nextInherited = { ...inherited };
      for (const k of inheritedKeys) if (node.has(k)) nextInherited[k] = node.get(k);
      const type = node.get('Type');
      const typeName = isName(type) ? type.name : null;
      const kids = node.get('Kids');
      if (typeName === 'Pages' || isArray(kids)) {
        if (isArray(kids)) for (const kid of kids) walk(kid, nextInherited, depth + 1);
      } else if (typeName === 'Page' || node.has('Contents') || node.has('MediaBox')) {
        const page = { ref, dict: node, inherited: nextInherited };
        for (const k of inheritedKeys) {
          if (!node.has(k) && nextInherited[k] !== undefined) {
            // Materialize inherited attributes on the page so consumers see one view.
            page[k] = nextInherited[k];
          } else page[k] = node.get(k);
        }
        pages.push(page);
      }
    };
    walk(pagesRef, {}, 0);
    return pages;
  }
}

/** Parse the document from raw bytes. */
export function readDocument(buf) {
  const doc = new PDFDocument();

  // --- 1. Scan top-level objects linearly.
  let pos = 0;
  const len = buf.length;
  const objHeaderRe = /^(\d+)\s+(\d+)\s+obj\b/;

  while (pos < len) {
    // Find next plausible "obj" header: scan for digit at line start-ish positions.
    let at = pos;
    let found = null;
    while (at < len) {
      const c = buf[at];
      if (c >= 0x30 && c <= 0x39) {
        const slice = TD.decode(buf.subarray(at, Math.min(at + 32, len)));
        const m = objHeaderRe.exec(slice);
        if (m && (at === 0 || isWs(buf[at - 1]) || buf[at - 1] === 0x0a || buf[at - 1] === 0x0d)) {
          const num = Number(m[1]), gen = Number(m[2]);
          if (num > 0 && num < 1e7) { found = { num, gen, headerEnd: at + m[0].length }; break; }
        }
        // skip the run of digits
        while (at < len && buf[at] >= 0x30 && buf[at] <= 0x39) at++;
      } else at++;
    }
    if (!found) break;

    const lex = new Lexer(buf, found.headerEnd);
    let value;
    try { value = lex.readObject().value; } catch { value = null; }
    // Advance past "endobj"
    let p = lex.pos;
    const eo = indexOfBytes(buf, 'endobj', p);
    if (eo >= 0 && eo - p < 64) p = eo + 6;
    else if (eo >= 0) p = Math.max(p, eo + 6);
    pos = Math.max(p, found.headerEnd + 1);

    if (value !== undefined) {
      doc.objects.set(found.num, { gen: found.gen, value });
      if (found.num > doc.maxNum) doc.maxNum = found.num;
    }
  }

  // --- 2. Trailer: last "trailer" keyword, else an XRef stream dictionary.
  const trailerIdx = lastIndexOfBytes(buf, 'trailer');
  let trailer = null;
  if (trailerIdx >= 0) {
    const lex = new Lexer(buf, trailerIdx + 7);
    const { value } = lex.readObject();
    if (isDict(value)) trailer = value;
  }
  if (!trailer) {
    for (const { value } of doc.objects.values()) {
      if (isStream(value) && isName(value.dict.get('Type')) && value.dict.get('Type').name === 'XRef') {
        trailer = value.dict;
        break;
      }
    }
  }
  doc.trailer = trailer || new PDFDict();

  // --- 3. Expand object streams (PDF 1.5+), filling only gaps.
  expandObjectStreams(doc, buf);

  // --- 4. Root / Info.
  const rootVal = doc.trailer.get('Root');
  if (isRef(rootVal)) { doc.root = rootVal; doc.objects.has(rootVal.num); }
  else if (isDict(rootVal)) {
    // Catalog stored directly in the trailer is unusual; synthesize an object number.
    const n = ++doc.maxNum;
    doc.objects.set(n, { gen: 0, value: rootVal });
    doc.root = new PDFRef(n, 0);
  }
  const infoVal = doc.trailer.get('Info');
  if (isRef(infoVal)) doc.info = infoVal;
  return doc;
}

function expandObjectStreams(doc, buf) {
  const pending = [];
  for (const [num, entry] of doc.objects) {
    const v = entry.value;
    if (isStream(v) && isName(v.dict.get('Type')) && v.dict.get('Type').name === 'ObjStm') pending.push([num, v]);
  }
  for (const [, stm] of pending) {
    let data;
    try { data = decodeStreamSyncLoose(stm); } catch { continue; }
    const n = typeof stm.dict.get('N') === 'number' ? stm.dict.get('N') : 0;
    const first = typeof stm.dict.get('First') === 'number' ? stm.dict.get('First') : 0;
    if (!n || !first) continue;
    // Header: N pairs of "objnum offset" before `first`.
    const header = new Lexer(data.subarray(0, first), 0);
    const pairs = [];
    for (let i = 0; i < n; i++) {
      const a = header.readObject().value;
      const b = header.readObject().value;
      if (typeof a !== 'number' || typeof b !== 'number') break;
      pairs.push([a, b]);
    }
    for (const [objNum, off] of pairs) {
      if (doc.objects.has(objNum)) continue;
      const lx = new Lexer(data, first + off);
      const { value } = lx.readObject();
      if (value !== undefined && value !== null) {
        doc.objects.set(objNum, { gen: 0, value });
        if (objNum > doc.maxNum) doc.maxNum = objNum;
      }
    }
  }
}

// Synchronous-ish fallback: only handles the uncompressed case (rare for ObjStm).
function decodeStreamSyncLoose(stm) {
  const f = stm.dict.get('Filter');
  if (!f) return stm.raw;
  return stm.raw; // compressed ObjStm paths go through async expansion below
}

/** Expand object streams that require decompression (async). */
export async function expandCompressedObjectStreams(doc) {
  const pending = [];
  for (const [num, entry] of doc.objects) {
    const v = entry.value;
    if (isStream(v) && isName(v.dict.get('Type')) && v.dict.get('Type').name === 'ObjStm') pending.push([num, v]);
  }
  for (const [, stm] of pending) {
    const n = typeof stm.dict.get('N') === 'number' ? stm.dict.get('N') : 0;
    const first = typeof stm.dict.get('First') === 'number' ? stm.dict.get('First') : 0;
    if (!n || !first) continue;
    let data;
    try { data = await decodeStream(stm, (v) => doc.resolve(v)); } catch { continue; }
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
      if (doc.objects.has(objNum)) continue;
      const lx = new Lexer(data, first + off);
      const { value } = lx.readObject();
      if (value !== undefined && value !== null) {
        doc.objects.set(objNum, { gen: 0, value });
        if (objNum > doc.maxNum) doc.maxNum = objNum;
      }
    }
  }
}

function lastIndexOfBytes(buf, str) {
  const needle = ENC.encode(str);
  outer: for (let i = buf.length - needle.length; i >= 0; i--) {
    for (let j = 0; j < needle.length; j++) if (buf[i + j] !== needle[j]) continue outer;
    return i;
  }
  return -1;
}
