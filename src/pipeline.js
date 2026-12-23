// High-level pipeline: bytes in -> redacted bytes out.
//
// Design note that matters for the security claim: the output is fully rewritten
// from the parsed object graph, never patched incrementally. An incremental
// update would leave the previous revision — and therefore the pre-redaction
// text — recoverable from the file. Rewriting discards that history.

import { readDocument, expandCompressedObjectStreams } from './pdf-document.js';
import { redactPage, concatBytes } from './redactor.js';
import { extractPositionedText } from './glyph-extractor.js';
import { PDFDict, PDFRef, PDFStream, PDFName, isDict, isStream, isRef, isArray } from './pdf-objects.js';
import { writePDF } from './pdf-builder.js';
import { deflateBytes } from './pdf-filters.js';

/** Load a document and prepare it for reading (expands compressed object streams). */
export async function loadDocument(bytes) {
  const doc = readDocument(bytes);
  await expandCompressedObjectStreams(doc);
  return doc;
}

/** All positioned text on a page, joined into lines for search. */
export async function pageTextRuns(doc, page) {
  return extractPositionedText(doc, page);
}

/**
 * Find every occurrence of each query term on a page and return bounding
 * rectangles. Matching is case-insensitive and whitespace-tolerant, because
 * PDF text is emitted in arbitrary fragments and a naive substring search
 * misses anything split across a Tj/TJ boundary.
 */
export async function findTermRegions(doc, page, terms, opts = {}) {
  const runs = await extractPositionedText(doc, page);
  const chars = [];
  for (const run of runs) {
    for (const c of run.chars) chars.push(c);
  }
  if (!chars.length) return [];

  // Build a normalized string plus an index map back to glyphs.
  const norm = [];
  const map = [];
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i].ch;
    if (ch === '\u0000') continue;
    norm.push(ch.toLowerCase());
    map.push(i);
  }
  const haystack = norm.join('');

  const regions = [];
  for (const rawTerm of terms) {
    const term = String(rawTerm || '').trim().toLowerCase();
    if (!term) continue;
    let from = 0;
    while (from <= haystack.length - term.length) {
      const idx = haystack.indexOf(term, from);
      if (idx < 0) break;
      from = idx + 1;
      const glyphIdxs = [];
      for (let k = idx; k < idx + term.length; k++) glyphIdxs.push(map[k]);
      const box = boundsOf(chars, glyphIdxs);
      if (box) regions.push(box);
    }
  }

  // Merge overlapping/near-adjacent boxes so a term spanning two runs becomes
  // one rectangle instead of several.
  return mergeRegions(regions, opts.pad ?? 1);
}

function boundsOf(chars, idxs) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const i of idxs) {
    const c = chars[i];
    if (!c) continue;
    const x = c.x, y = c.y, w = c.w || 0, h = c.h || 10;
    minX = Math.min(minX, x);
    maxX = Math.max(maxX, x + w);
    minY = Math.min(minY, y - h * 0.25);
    maxY = Math.max(maxY, y + h * 0.85);
  }
  if (!Number.isFinite(minX)) return null;
  return { x: minX, y: minY, w: Math.max(0.5, maxX - minX), h: Math.max(1, maxY - minY) };
}

export function mergeRegions(regions, pad = 1) {
  const out = [];
  const sorted = regions.slice().sort((a, b) => a.y - b.y || a.x - b.x);
  for (const r of sorted) {
    const expanded = { x: r.x - pad, y: r.y - pad, w: r.w + pad * 2, h: r.h + pad * 2 };
    let merged = false;
    for (const o of out) {
      const overlaps = !(expanded.x + expanded.w < o.x || o.x + o.w < expanded.x ||
        expanded.y + expanded.h < o.y || o.y + o.h < expanded.y);
      if (overlaps) {
        const x1 = Math.min(o.x, expanded.x), y1 = Math.min(o.y, expanded.y);
        const x2 = Math.max(o.x + o.w, expanded.x + expanded.w);
        const y2 = Math.max(o.y + o.h, expanded.y + expanded.h);
        o.x = x1; o.y = y1; o.w = x2 - x1; o.h = y2 - y1;
        merged = true;
        break;
      }
    }
    if (!merged) out.push(expanded);
  }
  return out;
}

/**
 * Apply redactions and return new PDF bytes.
 * @param {Uint8Array} bytes
 * @param {Array<{pageIndex:number, regions:Array<{x,y,w,h}>}>} plan
 */
export async function redactPDF(bytes, plan, opts = {}) {
  const doc = await loadDocument(bytes);
  const pages = doc.getPages();

  let removedTotal = 0;
  const byPage = new Map();
  for (const item of plan) byPage.set(item.pageIndex, item.regions || []);

  for (let i = 0; i < pages.length; i++) {
    const regions = byPage.get(i);
    if (!regions || !regions.length) continue;
    const page = pages[i];
    const { content, removed } = await redactPage(doc, page, regions, opts);
    removedTotal += removed;
    await replacePageContents(doc, page, content, opts);
  }

  const out = await serializeDocument(doc, opts);
  return { bytes: out, removed: removedTotal, pages: pages.length };
}

/** Swap in a new single content stream for a page. */
async function replacePageContents(doc, page, content, opts = {}) {
  let raw = content;
  let dict = new PDFDict(new Map());
  if (opts.compress !== false) {
    try {
      raw = await deflateBytes(content);
      dict.set('Filter', new PDFName('FlateDecode'));
    } catch {
      raw = content;
      dict = new PDFDict(new Map());
    }
  }
  dict.set('Length', raw.length);
  const num = ++doc.maxNum;
  const stream = new PDFStream(dict, raw);
  doc.objects.set(num, { gen: 0, value: stream });
  page.dict.set('Contents', new PDFRef(num, 0));
}

/**
 * Serialize the whole graph to a fresh, history-free PDF.
 *
 * Only objects REACHABLE from the catalog (and Info) are written. Redaction
 * re-points a page's /Contents at a replacement stream, which orphans the
 * original stream in doc.objects; copying that map wholesale would ship the
 * unredacted page inside the output file. A reachability sweep is what makes
 * "the text is gone" true of the bytes, not merely of the text layer.
 */
async function serializeDocument(doc, opts = {}) {
  const rootNum = doc.root && typeof doc.root.num === 'number' ? doc.root.num : null;
  if (rootNum === null) throw new Error('Document has no catalog');
  if (!doc.objects.has(rootNum)) throw new Error('Catalog object missing from graph');

  const infoNum = doc.info && typeof doc.info.num === 'number' && doc.objects.has(doc.info.num)
    ? doc.info.num : null;

  const reachable = new Set();
  // The roots must be in `reachable`, not merely queued: `objects` is built from
  // this set, and visiting a catalog only marks the refs it CONTAINS.
  const pending = [rootNum];
  reachable.add(rootNum);
  if (infoNum !== null) { pending.push(infoNum); reachable.add(infoNum); }

  const visitValue = (value) => {
    const stack = [value];
    while (stack.length) {
      const v = stack.pop();
      if (v === null || v === undefined) continue;
      if (isRef(v)) {
        if (!reachable.has(v.num)) { reachable.add(v.num); pending.push(v.num); }
        continue;
      }
      if (Array.isArray(v)) { for (const item of v) stack.push(item); continue; }
      if (isDict(v)) {
        for (const [, item] of v.entries()) stack.push(item);
        continue;
      }
      if (isStream(v)) { stack.push(v.dict); continue; }
    }
  };

  while (pending.length) {
    const num = pending.pop();
    const entry = doc.objects.get(num);
    if (!entry) continue;
    visitValue(entry.value);
  }

  const objects = new Map();
  for (const num of reachable) {
    const entry = doc.objects.get(num);
    if (!entry) continue;
    const value = entry.value;
    // Object and xref streams were inlined during parsing; never re-emit them.
    if (isStream(value)) {
      const t = value.dict.get('Type');
      if (t instanceof PDFName && (t.name === 'ObjStm' || t.name === 'XRef')) continue;
    }
    objects.set(num, value);
  }
  if (!objects.has(rootNum)) throw new Error('Catalog object missing from graph');

  return writePDF(objects, { rootNum, infoNum });
}

/** Plain-text extraction for the on-screen preview. */
export async function extractPlainText(doc, page) {
  const runs = await extractPositionedText(doc, page);
  const lines = [];
  let current = '';
  let lastY = null;
  for (const run of runs) {
    const y = run.chars.length ? run.chars[0].y : null;
    if (lastY !== null && y !== null && Math.abs(y - lastY) > 2) {
      if (current.trim()) lines.push(current.trim());
      current = '';
    }
    current += run.text;
    if (y !== null) lastY = y;
  }
  if (current.trim()) lines.push(current.trim());
  return lines.join('\n');
}
