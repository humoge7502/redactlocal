// Redaction pipeline orchestration.
//
// This is the only place the stages are wired together. It exists so that the
// CLI, the HTTP API and the browser app all run exactly the same sequence and
// cannot drift into "the CLI validates but the API does not" territory.
//
//   bytes -> parse -> sanitise -> extract -> match -> rewrite text
//         -> destroy images -> sweep -> write -> verify -> export
//
// Two ordering decisions are load-bearing:
//
//   1. Sanitisation runs BEFORE extraction. Removing /AcroForm, /Metadata and
//      attachments first means the extractor never walks channels that are
//      about to disappear, and the object graph the writer sees is already the
//      cleaned one.
//
//   2. The reachability sweep runs BEFORE the write. Rewriting a page's content
//      stream orphans the original stream inside doc.objects. Passing that map
//      wholesale to the writer would ship the unredacted page inside the output
//      file — text extraction would look clean while the bytes were not. The
//      sweep is what makes "the text is gone" true of the file.

import {
  PDFDict, PDFName, PDFRef, PDFStream, isArray, isDict, isRef, isStream,
} from './core/objects.js';
import { readDocument, expandCompressedObjectStreams } from './core/document.js';
import { deflateBytes } from './core/filters.js';
import { extractGlyphs } from './text/extractor.js';
import { rewriteSourceText, keyOf } from './redact/text-edit.js';
import { sanitizeDocument } from './redact/sanitize.js';
import { redactPageImages, redactInlineImages } from './redact/images.js';
import { writePDF } from './core/writer.js';
import { verifyBytes } from './verify/verify.js';
import { LIMITS, LimitExceededError, ParseError } from './limits.js';

function rectsIntersect(a, b) {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

/**
 * Find the indices of glyphs covered by the requested redactions.
 *
 * Two independent selectors, because the product has two entry points: a user
 * types a term, or a user draws a box. They are unioned rather than merged into
 * one code path so a box can catch text a term search could not decode.
 *
 * Matching runs on the concatenation of decoded glyph text, which is how a human
 * reads the page. Lowercasing happens per glyph so the offset map stays exact
 * even for scripts where a whole-string toLowerCase() would shift positions.
 */
export function findRedactionTargets(glyphs, opts = {}) {
  const hits = new Set();
  if (!Array.isArray(glyphs) || glyphs.length === 0) return hits;

  // --- Selector 1: rectangles (manual redaction)
  const rects = Array.isArray(opts.rects) ? opts.rects : [];
  if (rects.length) {
    for (let i = 0; i < glyphs.length; i++) {
      const g = glyphs[i];
      const box = { x: g.x, y: g.y, w: g.w, h: g.h };
      for (const r of rects) {
        if (rectsIntersect(box, r)) { hits.add(i); break; }
      }
    }
  }

  // --- Selector 2: terms and patterns (search-driven redaction)
  const terms = Array.isArray(opts.terms)
    ? opts.terms.filter((t) => typeof t === 'string' && t.length > 0)
    : [];
  const patterns = Array.isArray(opts.patterns) ? opts.patterns : [];
  if (terms.length === 0 && patterns.length === 0) return hits;

  const caseSensitive = opts.caseSensitive === true;
  const parts = [];
  const ranges = [];
  let pos = 0;
  for (let i = 0; i < glyphs.length; i++) {
    const raw = glyphs[i].text || '';
    const t = caseSensitive ? raw : raw.toLowerCase();
    ranges.push({ start: pos, end: pos + t.length, index: i });
    parts.push(t);
    pos += t.length;
  }
  const text = parts.join('');

  const mark = (start, end) => {
    if (end <= start) return;
    for (const r of ranges) {
      if (r.end > start && r.start < end) hits.add(r.index);
    }
  };

  for (const term of terms) {
    const needle = caseSensitive ? term : term.toLowerCase();
    let from = 0;
    while (from <= text.length - needle.length) {
      const at = text.indexOf(needle, from);
      if (at < 0) break;
      mark(at, at + needle.length);
      from = at + 1; // overlapping occurrences are all redactions
    }
  }

  for (const p of patterns) {
    if (!(p instanceof RegExp)) continue;
    const re = new RegExp(p.source, p.flags.includes('g') ? p.flags : p.flags + 'g');
    let m;
    let guard = 0;
    while ((m = re.exec(text)) !== null) {
      if (++guard > LIMITS.maxGlyphsPerPage) break;
      mark(m.index, m.index + m[0].length);
      if (m[0].length === 0) re.lastIndex++; // never loop forever on an empty match
    }
  }

  return hits;
}

/** Point a page at a fresh content stream holding `bytes`. */
function replacePageContents(doc, page, bytes) {
  const dict = new PDFDict(new Map());
  dict.set('Length', bytes.length);
  const num = ++doc.maxNum;
  doc.objects.set(num, { gen: 0, value: new PDFStream(dict, bytes) });
  page.dict.set('Contents', new PDFRef(num, 0));
}

/**
 * Write one rewritten source back into the object graph.
 *
 * A page's content may be a single stream or an array; when it is an array the
 * rewritten bytes replace the whole array with one stream, which is valid and
 * keeps the redacted text out of the original stream objects entirely.
 */
async function applySourceBytes(doc, page, source, bytes) {
  if (source.kind === 'page') {
    replacePageContents(doc, page, bytes);
    return true;
  }
  if (source.kind === 'form' && isRef(source.ref)) {
    const stream = doc.getObject(source.ref.num);
    if (isStream(stream)) {
      // Forms keep their own dict; only the payload changes.
      stream.raw = bytes;
      stream.dict = stream.dict.clone();
      stream.dict.set('Length', bytes.length);
      stream.dict.delete('Filter');
      stream.dict.delete('DecodeParms');
      return true;
    }
  }
  if (source.kind === 'annotation' && isRef(source.ref)) {
    const stream = doc.getObject(source.ref.num);
    if (isStream(stream)) {
      stream.raw = bytes;
      stream.dict = stream.dict.clone();
      stream.dict.set('Length', bytes.length);
      stream.dict.delete('Filter');
      stream.dict.delete('DecodeParms');
      return true;
    }
  }
  return false;
}

/** Keep only objects reachable from the catalog (and /Info when retained). */
function sweepReachable(doc, infoNum) {
  const root = doc.root;
  if (!isRef(root) || !doc.objects.has(root.num)) {
    // A typed refusal, not a bare Error. This fires on a malformed input whose
    // catalog could not be resolved, which is a client-side parse failure —
    // not the tool crashing — and the CLI's exit status must say so.
    throw new ParseError('Document catalog is missing; refusing to write');
  }
  const reachable = new Set([root.num]);
  const pending = [root.num];
  if (infoNum !== null && doc.objects.has(infoNum)) {
    reachable.add(infoNum);
    pending.push(infoNum);
  }

  const visit = (value) => {
    const stack = [value];
    while (stack.length) {
      const v = stack.pop();
      if (v === null || v === undefined) continue;
      if (isRef(v)) {
        if (!reachable.has(v.num)) { reachable.add(v.num); pending.push(v.num); }
        continue;
      }
      if (isArray(v)) { for (const item of v) stack.push(item); continue; }
      if (isDict(v)) { for (const [, item] of v.entries()) stack.push(item); continue; }
      if (isStream(v)) { stack.push(v.dict); continue; }
    }
  };

  while (pending.length) {
    const num = pending.pop();
    const obj = doc.getObject(num);
    if (obj !== null && obj !== undefined) visit(obj);
  }

  const objects = new Map();
  for (const num of reachable) {
    const entry = doc.objects.get(num);
    if (entry) objects.set(num, entry);
  }
  return objects;
}

/**
 * Redact a document.
 *
 * @param {Uint8Array} bytes
 * @param {object} opts
 *   terms:      string[]      literal strings to remove
 *   patterns:   RegExp[]      patterns to remove
 *   rects:      Rect[]        manual redaction rectangles, per page
 *   pages:      Object        optional map pageIndex -> rect array
 *   caseSensitive: boolean
 *   pdfjs:      boolean       enable the optional independent parser check
 *   timestamp:  string        ISO timestamp recorded in the report
 * @returns {{bytes:Uint8Array, report:object, removedGlyphs:number, matches:number, unsupported:string[]}}
 */
export async function redactDocument(bytes, opts = {}) {
  const doc = readDocument(bytes);
  await expandCompressedObjectStreams(doc);

  const sanitised = sanitizeDocument(doc, opts.sanitize || {});
  const unsupported = [...sanitised.unsupported];

  // Limitations the *caller* knows about but the engine cannot see. The CLI
  // uses this when a run has no literal value to search the output for — a
  // regular-expression-only redaction removes matched text but cannot prove it
  // is gone, because "gone" is defined against a fixed string. Recording that
  // here rather than leaving it out keeps the leak checks from reporting
  // "no redacted value found" over a search they never performed, which would
  // turn "we did not check" into "verified".
  if (Array.isArray(opts.scopeLimitations)) {
    for (const s of opts.scopeLimitations) {
      if (typeof s === 'string' && s.trim() && !unsupported.includes(s)) unsupported.push(s);
    }
  }

  const pages = doc.getPages();
  let removedGlyphs = 0;
  let matchCount = 0;
  const imageRecords = [];

  // Cooperative cancellation. A caller that must bound wall-clock time (the job
  // queue applies a per-job deadline) passes a predicate and expects it to be
  // honoured; the page boundary is the only point where honouring it is safe,
  // because abandoning the loop mid-page would leave a content stream half
  // rewritten. Throwing here means no output bytes are ever produced, which is
  // the correct outcome: an interrupted redaction has not been verified.
  const shouldAbort = typeof opts.shouldAbort === 'function' ? opts.shouldAbort : null;

  for (let pageIndex = 0; pageIndex < pages.length; pageIndex++) {
    if (shouldAbort && shouldAbort()) {
      const err = new Error(`Redaction was cancelled after ${pageIndex} of ${pages.length} page(s)`);
      err.code = 'ABORTED';
      err.pagesCompleted = pageIndex;
      err.pagesTotal = pages.length;
      throw err;
    }
    const page = pages[pageIndex];
    const pageRects = Array.isArray(opts.rectsByPage?.[pageIndex])
      ? opts.rectsByPage[pageIndex]
      : (Array.isArray(opts.rects) ? opts.rects : []);

    const { glyphs, sources, images, warnings } = await extractGlyphs(doc, page);
    for (const w of warnings) if (!unsupported.includes(w)) unsupported.push(w);

    const rectsForPage = pageRects.length > 0 ? pageRects : [];

    // --- Inline images: their samples sit verbatim inside the content stream,
    // not in the object graph. They are destroyed BEFORE the text rewrite so the
    // rewrite is applied on top of the destroyed bytes. The splice is
    // length-preserving by construction (a filtered inline image is refused),
    // which is what keeps every byte offset the text pass computed valid.
    const touchedByInline = new Set();
    if (images && images.length > 0 && rectsForPage.length > 0) {
      const inlineBySource = new Map();
      for (const occ of images) {
        if (occ.kind !== 'inline' || typeof occ.sourceIndex !== 'number') continue;
        if (!inlineBySource.has(occ.sourceIndex)) inlineBySource.set(occ.sourceIndex, []);
        inlineBySource.get(occ.sourceIndex).push(occ);
      }
      for (const [sourceIndex, occs] of inlineBySource) {
        const source = sources[sourceIndex];
        if (!source) continue;
        const before = source.bytes;
        const inline = redactInlineImages(doc, before, occs, rectsForPage);
        for (const r of inline.records) imageRecords.push(r);
        if (inline.bytes !== before) {
          source.bytes = inline.bytes;
          touchedByInline.add(sourceIndex);
        }
      }
    }

    const targets = findRedactionTargets(glyphs, {
      terms: opts.terms,
      patterns: opts.patterns,
      rects: pageRects,
      caseSensitive: opts.caseSensitive,
    });
    matchCount += targets.size;

    // --- Text: group hits by source and rewrite each content stream once.
    const rewritten = new Set();
    if (targets.size > 0) {
      const bySource = new Map();
      for (const idx of targets) {
        const g = glyphs[idx];
        if (typeof g.source !== 'number') continue;
        if (!bySource.has(g.source)) bySource.set(g.source, new Set());
        bySource.get(g.source).add(keyOf(g));
      }

      for (const [sourceIndex, hitKeys] of bySource) {
        const source = sources[sourceIndex];
        if (!source) continue;
        const result = await rewriteSourceText(doc, source, source.resources, hitKeys);
        removedGlyphs += result.removed;
        if (result.changed) {
          const applied = await applySourceBytes(doc, page, source, result.bytes);
          if (applied) rewritten.add(sourceIndex);
          else unsupported.push(`A ${source.kind} content stream could not be rewritten`);
        }
      }
    }

    // A source whose inline image was destroyed but whose text was untouched
    // still has to be written back, or the destruction never reaches the file.
    for (const sourceIndex of touchedByInline) {
      if (rewritten.has(sourceIndex)) continue;
      const source = sources[sourceIndex];
      if (!source) continue;
      const applied = await applySourceBytes(doc, page, source, source.bytes);
      if (!applied) {
        unsupported.push(`A ${source.kind} content stream could not be rewritten`);
      }
    }

    // --- Image XObjects: overwrite samples in place, never paint over them.
    if (images && images.length > 0 && rectsForPage.length > 0) {
      const records = await redactPageImages(doc, images, rectsForPage);
      for (const r of records) imageRecords.push(r);
    }
  }

  // Every image record that is not a confirmed sample overwrite is a limitation
  // the report must carry, so it can never be aggregated up to VERIFIED.
  for (const r of imageRecords) {
    if (r.codec && r.codec !== 'raw' && r.codec !== 'inline') {
      unsupported.push(`${r.codec} image content cannot be pixel-verified by this engine`);
    }
  }

  const objects = sweepReachable(doc, sanitised.infoNum);
  const rootNum = isRef(doc.root) ? doc.root.num : null;
  const out = writePDF(objects, {
    rootNum,
    infoNum: sanitised.infoNum,
    maxNum: doc.maxNum,
  });

  const report = await verifyBytes(out, {
    secrets: [...(opts.terms || []), ...(opts.verifySecrets || [])],
    redactedGlyphs: removedGlyphs,
    matchedGlyphs: matchCount,
    unsupported,
    imageRedactions: imageRecords,
    ocrPerformed: opts.ocrPerformed === true,
    // The independent-parser cross-check runs unless a caller explicitly turns
    // it off. It was previously gated on opt-in and no caller ever opted in, so
    // the check reported INCOMPLETE on every document while a working parser sat
    // installed — a check that only fires when someone remembers to enable it is
    // not a check. Callers that cannot load the parser (the browser build, a
    // restricted runtime) pass pdfjs: false and the report says so plainly
    // rather than implying the cross-check ran.
    pdfjs: opts.pdfjs !== false,
    timestamp: opts.timestamp || null,
    sourceDocumentId: opts.sourceDocumentId || null,
  });

  return {
    bytes: out,
    report,
    removedGlyphs,
    matches: matchCount,
    unsupported,
  };
}

/** Convenience wrapper that returns only the report, for pre-flight checks. */
export async function analyseDocument(bytes, opts = {}) {
  const doc = readDocument(bytes);
  await expandCompressedObjectStreams(doc);
  const pages = doc.getPages();
  const results = [];
  for (let i = 0; i < pages.length; i++) {
    const { glyphs, images } = await extractGlyphs(doc, pages[i]);
    const targets = findRedactionTargets(glyphs, opts);
    results.push({
      pageIndex: i,
      glyphs: glyphs.length,
      matches: targets.size,
      images: images.length,
    });
  }
  return results;
}
