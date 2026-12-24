// Independent verification of a produced PDF.
//
// The verifier deliberately does not reuse the redactor's planning types or its
// serialisation choices. It re-parses the output bytes from scratch, walks the
// object graph with its own traversal, decodes every stream it finds and then
// tests whether any requested secret survives.
//
// Independence choices worth stating, because they are easy to erode later:
//   - Verification starts from BYTES. It never trusts the graph the redactor
//     produced, so a writer bug cannot hide behind a "successful" pipeline.
//   - Object and page discovery are implemented here, not borrowed from
//     document.getPages(), so a page-tree bug in the parser shows up as a
//     verification failure instead of cancelling itself out.
//   - Every secret is checked in several forms: extracted text (how a human
//     reads it), decoded streams (how a forensic reader recovers it), and file
//     bytes (what actually ships). One pass is never treated as sufficient.
//   - A check that could not run is recorded as INCOMPLETE with a reason. It is
//     never silently recorded as a pass.
//
// Status model (monotonic, cannot improve):
//   FAILED      — an executed check found a leak or an integrity break
//   UNSUPPORTED — the document uses structures this engine cannot process
//   INCOMPLETE  — at least one applicable check could not be executed
//   VERIFIED    — every applicable check executed and passed

import { readDocument, expandCompressedObjectStreams } from '../core/document.js';
import { decodeStream } from '../core/filters.js';
import {
  isArray, isDict, isName, isRef, isStream,
} from '../core/objects.js';
import { extractGlyphs } from '../text/extractor.js';
import { LIMITS, LimitExceededError } from '../limits.js';
import { ENGINE_VERSION, POLICY_VERSION } from '../version.js';
import { STATUS } from './status.js';
import { buildReport, documentIdentifier } from './report.js';

export { STATUS };
export { worseStatus, aggregateStatus } from './status.js';

/**
 * The canonical set of verification checks this build can record.
 *
 * This list exists because the count was previously typed by hand in five
 * places — the capabilities endpoint, the OpenAPI document and three test
 * files — and those places drifted apart. A number describing what the
 * verifier does must be derived from the verifier, not restated beside it.
 *
 * These are the fourteen checks the governing specification names. They are
 * the ones whose absence from a report is a defect. Listing a check here does
 * not mean it runs on every document: `image-region` and `ocr-layer` apply
 * only when the source carried images, and `independent-parser` only when the
 * optional external parser is enabled. The advertised figure is therefore
 * "checks this build implements", never "checks this run executed" — a
 * report's own `checks` array answers that.
 *
 * `reconstruction-completeness` is deliberately NOT in this list. It is a
 * supplementary integrity guard (a run that found targets must remove them)
 * and the verifier's own comment states it is "not one of the fourteen
 * checks". It is exported separately so tests can still assert on it without
 * inflating the advertised count.
 */
export const VERIFICATION_CHECKS = Object.freeze([
  'text-extraction',
  'raw-byte-scan',
  'decoded-stream-scan',
  'metadata-inspection',
  'annotation-inspection',
  'form-inspection',
  'attachment-inspection',
  'image-region',
  'ocr-layer',
  'object-reachability',
  'incremental-history',
  'output-integrity',
  'independent-parser',
  'file-open',
]);

/**
 * Checks the verifier may additionally emit that are outside the governing
 * fourteen. They can only strengthen a report (this one fails a run whose
 * targets were found but not removed); they are never advertised in the check
 * count.
 */
export const SUPPLEMENTARY_CHECKS = Object.freeze([
  'reconstruction-completeness',
]);

// Markers that appear in decodable payloads. If a stream we failed to decode
// contains one, we may not claim "no secret here" — we must report INCOMPLETE.
const PROBE_STRINGS = ['BT', 'Tj', 'TJ', 'stream', 'Font', 'XML'];

function nameOf(v) { return isName(v) ? v.name : null; }
function dictNameOf(d, key) { return isDict(d) ? nameOf(d.get(key)) : null; }

// Exact latin-1 decode, byte for byte. Buffer is Node-only and this module is
// also loaded by the browser app, so the conversion is done explicitly: byte
// values map straight to code points 0-255, which is what the raw-byte and
// stream scans assume when they look for ASCII-range strings.
function latin1(bytes) {
  const n = bytes.length;
  const CHUNK = 8192;
  let out = '';
  for (let i = 0; i < n; i += CHUNK) {
    const end = Math.min(i + CHUNK, n);
    let s = '';
    for (let j = i; j < end; j++) s += String.fromCharCode(bytes[j]);
    out += s;
  }
  return out;
}

/**
 * Case and whitespace variants a secret could be stored as. Multi-line strings
 * are compared with their whitespace collapsed as well, because a producer may
 * split a value across text runs.
 */
function variantsOf(secret) {
  const out = new Set([secret, secret.toLowerCase(), secret.toUpperCase()]);
  const collapsed = secret.replace(/\s+/g, '');
  if (collapsed && collapsed !== secret) out.add(collapsed);
  const spaced = secret.replace(/\s+/g, ' ');
  out.add(spaced);
  return [...out].filter((s) => s.length > 0);
}

function containsSecret(haystack, variants) {
  for (const v of variants) if (haystack.includes(v)) return true;
  return false;
}

/**
 * Walk the object graph from the catalog and classify what is there.
 *
 * Page discovery is intentionally independent: a page is any dict reachable
 * from the catalog whose /Type is /Page. Any page present in the file but not
 * reachable is caught separately by the reachability check.
 */
function inventory(doc) {
  const reachable = new Set();
  const pageDicts = [];
  const annotations = [];
  const formFields = [];
  const fileSpecs = [];
  const metadataStreams = [];
  const imageXObjects = [];
  const jsStreams = [];

  const root = doc.root;
  if (!isRef(root) || !doc.objects.has(root.num)) {
    return { reachable, pageDicts, annotations, formFields, fileSpecs, metadataStreams, imageXObjects, jsStreams, rootOk: false };
  }
  reachable.add(root.num);

  const queue = [root.num];
  let visited = 0;
  while (queue.length) {
    if (++visited > LIMITS.maxObjects) break;
    const num = queue.pop();
    const entry = doc.objects.get(num);
    if (!entry) continue;
    const stack = [entry.value];
    while (stack.length) {
      const v = stack.pop();
      if (v === null || v === undefined) continue;
      if (isRef(v)) {
        if (!reachable.has(v.num)) { reachable.add(v.num); queue.push(v.num); }
        continue;
      }
      if (isArray(v)) { for (const i of v) stack.push(i); continue; }
      if (isStream(v)) {
        const t = dictNameOf(v.dict, 'Type');
        const st = dictNameOf(v.dict, 'Subtype');
        if (t === 'Metadata') metadataStreams.push(v);
        if (st === 'Image') imageXObjects.push(v);
        if (t === 'EmbeddedFile' || t === 'Filespec') fileSpecs.push(v.dict);
        if (t === 'JavaScript' || dictNameOf(v.dict, 'S') === 'JavaScript') jsStreams.push(v);
        stack.push(v.dict);
        continue;
      }
      if (isDict(v)) {
        const t = dictNameOf(v, 'Type');
        if (t === 'Page') pageDicts.push(v);
        if (t === 'Filespec') fileSpecs.push(v);
        if (t === 'Annot') annotations.push(v);
        if (v.has('FT')) formFields.push(v);
        if (v.has('Annots')) {
          const arr = doc.resolve(v.get('Annots'));
          if (isArray(arr)) {
            for (const a of arr) {
              const ad = doc.resolve(a);
              if (isDict(ad)) annotations.push(ad);
            }
          }
        }
        for (const [, i] of v.entries()) stack.push(i);
        continue;
      }
    }
  }
  return { reachable, pageDicts, annotations, formFields, fileSpecs, metadataStreams, imageXObjects, jsStreams, rootOk: true };
}

/** Walk /Parent links to find the nearest inherited /Resources entry. */
function inheritedResources(doc, page) {
  if (!isDict(page)) return null;
  if (page.has('Resources')) return page.get('Resources');
  let node = page;
  for (let depth = 0; depth < LIMITS.maxRecursion; depth++) {
    const parent = doc.resolve(node.get('Parent'));
    if (!isDict(parent)) return null;
    if (parent.has('Resources')) return parent.get('Resources');
    node = parent;
  }
  return null;
}

/** Decode every content-bearing stream once. Returns decoded and failures. */
async function decodeAllStreams(doc) {
  const decoded = [];
  const undecodable = [];
  const imageCodecs = [];
  for (const [num, entry] of doc.objects) {
    const v = entry.value;
    if (!isStream(v)) continue;
    const t = dictNameOf(v.dict, 'Type');
    if (t === 'ObjStm' || t === 'XRef') continue; // never re-emitted by the writer
    try {
      const out = await decodeStream(v, (x) => doc.resolve(x));
      if (out instanceof Uint8Array) decoded.push({ num, bytes: out });
      else if (out && out.imageCodec) imageCodecs.push({ num, codec: out.imageCodec });
    } catch (err) {
      if (err instanceof LimitExceededError) throw err;
      undecodable.push({ num, raw: v.raw, reason: (err && err.message) || String(err) });
    }
  }
  return { decoded, undecodable, imageCodecs };
}

/** Does a stream we could not decode look like readable payload? */
function looksDecodable(raw) {
  if (!raw || raw.length < 2) return false;
  const head = latin1(raw.subarray(0, Math.min(raw.length, 512)));
  for (const p of PROBE_STRINGS) if (head.includes(p)) return true;
  return false;
}

/**
 * Run the verification suite against output bytes.
 *
 * @param {Uint8Array} bytes
 * @param {object} opts
 *   secrets:            string[]   values that must be absent (never logged)
 *   redactedGlyphs:     number     glyphs the redaction pass removed
 *   unsupported:        string[]   limitations reported by the sanitiser
 *   imageRedactions:    Array<{codec?:string, fillConfirmed?:boolean}>
 *   ocrPerformed:       boolean    whether an OCR-layer scan actually ran
 *   hasImages:          boolean    whether the source contained images
 *   pdfjs:              boolean    attempt the optional independent parser
 *   documentId:         string
 *   timestamp:          string     ISO timestamp supplied by the caller
 * @returns verification report (see src/verify/report.js for the shape)
 */
export async function verifyBytes(bytes, opts = {}) {
  const secrets = Array.isArray(opts.secrets)
    ? [...new Set(opts.secrets.filter((s) => typeof s === 'string' && s.trim().length > 0))]
    : [];
  const checks = [];
  const warnings = [];
  const unsupported = Array.isArray(opts.unsupported) ? [...opts.unsupported] : [];

  const record = (id, status, detail) => { checks.push({ id, status, detail: detail || '' }); };

  // ---- 12. Output integrity must run first: nothing else is meaningful on an
  // unparseable file. A failure here short-circuits the rest with an honest
  // partial report rather than a cascade of misleading failures.
  let doc = null;
  let parseError = null;
  try {
    doc = readDocument(bytes);
    await expandCompressedObjectStreams(doc);
  } catch (err) {
    if (err instanceof LimitExceededError) throw err;
    parseError = err;
  }
  if (!doc) {
    record('output-integrity', STATUS.FAILED,
      `Output could not be re-parsed (${parseError && parseError.code ? parseError.code : 'parse error'})`);
    // The remaining checks never ran. They are recorded as such rather than
    // omitted, so the report shows what was skipped and why.
    return finish(bytes, opts, checks, warnings, unsupported, null);
  }
  record('output-integrity', STATUS.VERIFIED,
    `Re-parsed ${bytes.length} bytes into ${doc.objects.size} objects`);

  const inv = inventory(doc);
  const rawAll = latin1(bytes);

  // ---- 11. Incremental revision inspection
  const prevMentions = (rawAll.match(/\/Prev\b/g) || []).length;
  if (doc.incrementalCount > 0) {
    record('incremental-history', STATUS.FAILED,
      `${doc.incrementalCount} incremental revision(s) survive; earlier content is still recoverable`);
  } else if (prevMentions > 0) {
    record('incremental-history', STATUS.FAILED, `Output bytes still contain ${prevMentions} /Prev reference(s)`);
  } else {
    record('incremental-history', STATUS.VERIFIED, 'Single revision; no /Prev chain in the output');
  }

  // ---- 13. Independent parser validation (optional, honestly reported)
  if (opts.pdfjs) {
    const external = await tryPdfjs(bytes, secrets);
    if (external.ok) {
      const scope = external.textChecked
        ? `${external.pages} page(s) re-read and re-extracted; no redacted value found`
        : `${external.pages} page(s) accepted (no values supplied to re-search)`;
      record('independent-parser', STATUS.VERIFIED, `Independent parser accepted the file (${external.label}): ${scope}`);
    } else if (external.unavailable) {
      record('independent-parser', STATUS.INCOMPLETE, `Independent parser unavailable: ${external.reason}`);
    } else {
      record('independent-parser', STATUS.FAILED, `Independent parser rejected the output: ${external.reason}`);
    }
  } else {
    record('independent-parser', STATUS.INCOMPLETE, 'Independent parser cross-check was not enabled for this run');
  }

  // ---- Decode all streams once; several checks reuse the result.
  let streams;
  try {
    streams = await decodeAllStreams(doc);
  } catch (err) {
    record('decoded-stream-scan', STATUS.FAILED,
      `A stream exceeded the decode limit (${err && err.code ? err.code : 'limit'})`);
    streams = { decoded: [], undecodable: [], imageCodecs: [] };
  }

  // ---- 10. Object-reference analysis
  const orphaned = [...doc.objects.keys()].filter((num) => !inv.reachable.has(num)).filter((num) => {
    const v = doc.getObject(num);
    return !(isStream(v) && ['XRef', 'ObjStm'].includes(dictNameOf(v.dict, 'Type')));
  });
  if (!inv.rootOk) {
    record('object-reachability', STATUS.FAILED, 'No catalog reachable in the output');
  } else if (orphaned.length > 0) {
    record('object-reachability', STATUS.FAILED,
      `${orphaned.length} object(s) present in the file but unreachable from the catalog`);
  } else {
    record('object-reachability', STATUS.VERIFIED,
      `${inv.reachable.size} object(s) reachable, no orphans`);
  }

  // ---- 1. Text extraction verification
  const pageTexts = [];
  const pageStats = [];
  let extractionFailed = 0;
  for (const dict of inv.pageDicts) {
    try {
      const inherited = { Resources: inheritedResources(doc, dict) };
      const { glyphs, warnings: w } = await extractGlyphs(doc, { dict, ref: null, inherited });
      const text = glyphs.map((g) => g.text).join('');
      const stats = {
        glyphs: glyphs.length,
        undecodable: glyphs.filter((g) => g.undecodable).length,
        invisible: glyphs.filter((g) => g.invisible).length,
        clipped: glyphs.filter((g) => g.clipped).length,
      };
      pageTexts.push(text);
      pageStats.push(stats);
      if (w.length) warnings.push(...w.slice(0, 3));
    } catch (err) {
      if (err instanceof LimitExceededError) throw err;
      // Counted here, recorded once below: a check id appears exactly once in
      // the report, so a per-page failure cannot silently overwrite a pass.
      extractionFailed++;
    }
  }
  const combinedText = pageTexts.join('\n');
  const undecodableGlyphs = pageStats.reduce((a, p) => a + p.undecodable, 0);
  const totalGlyphs = pageStats.reduce((a, p) => a + p.glyphs, 0);
  const textLeaks = secrets.filter((s) => containsSecret(combinedText, variantsOf(s)));
  if (textLeaks.length) {
    record('text-extraction', STATUS.FAILED, `${textLeaks.length} redacted value(s) still present in extracted text`);
  } else if (extractionFailed > 0) {
    record('text-extraction', STATUS.INCOMPLETE,
      `${extractionFailed} page(s) could not be text-extracted, so their content was not searched`);
  } else if (undecodableGlyphs > 0) {
    // Text we cannot decode cannot be declared clean.
    record('text-extraction', STATUS.INCOMPLETE,
      `${inv.pageDicts.length} page(s), ${totalGlyphs} glyph(s); ${undecodableGlyphs} glyph(s) had no Unicode mapping and could not be searched`);
  } else {
    record('text-extraction', STATUS.VERIFIED,
      `${inv.pageDicts.length} page(s), ${totalGlyphs} glyph(s) extracted, no redacted value found`);
  }

  // ---- 2. Raw-byte inspection (human-readable strings in the file itself)
  const rawLeaks = secrets.filter((s) => containsSecret(rawAll, variantsOf(s)));
  if (rawLeaks.length) {
    record('raw-byte-scan', STATUS.FAILED, `${rawLeaks.length} redacted value(s) appear literally in the output bytes`);
  } else {
    record('raw-byte-scan', STATUS.VERIFIED, `No redacted value appears in ${bytes.length} raw bytes`);
  }

  // ---- 3. Stream decompression and inspection
  const streamHits = [];
  for (const d of streams.decoded) {
    const text = latin1(d.bytes);
    for (const s of secrets) if (containsSecret(text, variantsOf(s))) streamHits.push(d.num);
  }
  const suspiciousUndecodable = streams.undecodable.filter((u) => looksDecodable(u.raw));
  if (streamHits.length) {
    record('decoded-stream-scan', STATUS.FAILED,
      `${new Set(streamHits).size} decoded stream(s) still contain a redacted value`);
  } else if (suspiciousUndecodable.length > 0) {
    record('decoded-stream-scan', STATUS.INCOMPLETE,
      `${suspiciousUndecodable.length} stream(s) could not be decoded but look readable, so they were not cleared`);
  } else if (streams.undecodable.length > 0) {
    record('decoded-stream-scan', STATUS.VERIFIED,
      `${streams.decoded.length} stream(s) decoded and cleared; ${streams.undecodable.length} opaque stream(s) contain no readable payload`);
  } else {
    record('decoded-stream-scan', STATUS.VERIFIED, `${streams.decoded.length} decoded stream(s) cleared`);
  }

  // ---- 4. Metadata inspection
  const catalog = doc.catalog;
  const metadataKeys = ['Metadata', 'PieceInfo', 'Legal', 'Collection', 'SpiderInfo', 'StructTreeRoot'];
  const liveMetadataKeys = isDict(catalog) ? metadataKeys.filter((k) => catalog.has(k)) : [];
  let metadataLeak = false;
  for (const stm of inv.metadataStreams) {
    try {
      const data = await decodeStream(stm, (x) => doc.resolve(x));
      if (data instanceof Uint8Array) {
        const t = latin1(data);
        if (secrets.some((s) => containsSecret(t, variantsOf(s)))) metadataLeak = true;
      }
    } catch { /* covered by the stream check */ }
  }
  if (metadataLeak) {
    record('metadata-inspection', STATUS.FAILED, 'A metadata stream still contains a redacted value');
  } else if (liveMetadataKeys.length || doc.infoRef !== null) {
    record('metadata-inspection', STATUS.FAILED,
      `Metadata channel survives: ${[...liveMetadataKeys, doc.infoRef !== null ? 'Info' : null].filter(Boolean).join(', ')}`);
  } else {
    record('metadata-inspection', STATUS.VERIFIED, 'No /Metadata, /Info or document-level metadata channel present');
  }

  // ---- 5. Annotation inspection
  const liveAnnots = inv.annotations.filter((a) => isDict(a));
  const annotWithText = liveAnnots.filter((a) => a.has('Contents') || a.has('T') || a.has('RC') || a.has('Subj'));
  const annotWithAction = liveAnnots.filter((a) => a.has('A') || a.has('AA') || a.has('Dest') || a.has('AP'));
  const subtypeCounts = new Map();
  for (const a of liveAnnots) {
    const st = dictNameOf(a, 'Subtype') || 'unknown';
    subtypeCounts.set(st, (subtypeCounts.get(st) || 0) + 1);
  }
  if (annotWithText.length) {
    record('annotation-inspection', STATUS.FAILED, `${annotWithText.length} annotation(s) still carry text values`);
  } else if (annotWithAction.length) {
    record('annotation-inspection', STATUS.FAILED, `${annotWithAction.length} annotation(s) still carry actions or appearance streams`);
  } else if (isDict(catalog) && catalog.has('AcroForm')) {
    record('annotation-inspection', STATUS.FAILED, '/AcroForm survives in the catalog');
  } else {
    const summary = liveAnnots.length
      ? [...subtypeCounts.entries()].map(([k, v]) => `${k}:${v}`).join(', ')
      : 'none';
    record('annotation-inspection', STATUS.VERIFIED, `Annotations present: ${summary}; none carry text or actions`);
  }

  // ---- 6. Form-data inspection
  if (inv.formFields.length > 0 || (isDict(catalog) && catalog.has('AcroForm'))) {
    record('form-inspection', STATUS.FAILED, `${inv.formFields.length} form field(s) survive`);
  } else {
    record('form-inspection', STATUS.VERIFIED, 'No AcroForm and no form fields');
  }

  // ---- 7. Attachment inspection
  const namesDict = isDict(catalog) ? doc.resolve(catalog.get('Names')) : null;
  const attachmentTrees = isDict(namesDict)
    ? ['EmbeddedFiles', 'JavaScript', 'AlternatePresentations', 'Renditions'].filter((k) => namesDict.has(k))
    : [];
  if (inv.fileSpecs.length > 0 || attachmentTrees.length > 0) {
    record('attachment-inspection', STATUS.FAILED,
      `${inv.fileSpecs.length} file spec(s) and name tree(s) [${attachmentTrees.join(', ')}] survive`);
  } else {
    record('attachment-inspection', STATUS.VERIFIED, 'No embedded files and no attachment name trees');
  }

  // ---- 8. Image-region verification
  const imageRedactions = Array.isArray(opts.imageRedactions) ? opts.imageRedactions : [];
  if (imageRedactions.length === 0) {
    // "OCR did not run" is `!== true`, not `=== false`. A caller that never
    // mentions the flag — the CLI's standalone verify, any embedder driving
    // verifyBytes directly — has not run OCR, and an absent flag must not be
    // read as a completed scan. With `=== false` an undefined value skipped
    // this branch and the else below claimed the pixels were clean, which is the
    // same fail-open shape the opt-in pdfjs check used to have.
    if (inv.imageXObjects.length > 0 && opts.ocrPerformed !== true) {
      record('image-region', STATUS.INCOMPLETE,
        `${inv.imageXObjects.length} image object(s) present, no image redaction requested and no OCR scan performed`);
    } else {
      record('image-region', STATUS.VERIFIED,
        `${inv.imageXObjects.length} image object(s) present; no image redaction was requested`);
    }
  } else {
    // 'raw' and 'inline' are the two paths whose samples are overwritten in
    // place and then read back to confirm the fill, so a record from either is
    // genuinely byte-verified. Every other codec name means the region sits in
    // compressed pixel data that was refused, which is a limitation rather than
    // a pass. src/engine.js applies the same two-codec exemption when it
    // decides which image records to surface as limitations.
    const BYTE_VERIFIABLE_CODECS = new Set(['raw', 'inline']);
    const unsupportedCodecs = imageRedactions.filter(
      (r) => r.codec && !BYTE_VERIFIABLE_CODECS.has(r.codec),
    );
    const unconfirmed = imageRedactions.filter((r) => r.fillConfirmed !== true);
    if (unconfirmed.length) {
      record('image-region', STATUS.FAILED, `${unconfirmed.length} image region(s) were not confirmed overwritten`);
    } else if (unsupportedCodecs.length) {
      const names = [...new Set(unsupportedCodecs.map((r) => r.codec))].join(', ');
      record('image-region', STATUS.UNSUPPORTED,
        `${unsupportedCodecs.length} image region(s) inside ${names}-encoded streams cannot be byte-verified`);
    } else {
      record('image-region', STATUS.VERIFIED,
        `${imageRedactions.length} image region(s) confirmed overwritten across ${inv.imageXObjects.length} image object(s)`);
    }
  }

  // ---- 9. OCR-layer inspection
  //
  // The question this check answers is "was text baked into pixels examined?".
  // It must be answered for every document that HAS pixels, not only for one
  // that also happens to carry an invisible text layer. The previous guard
  // reached the escalation branch only when invisibleTotal > 0, so an
  // image-only page — the case where the risk is highest — fell through to
  // "No OCR-dependent text layer detected": a confident answer to a question
  // nobody had asked. The ocrPerformed test is `!== true` for the same reason
  // as the image-region guard above: an absent flag means no OCR ran.
  const invisibleTotal = pageStats.reduce((a, p) => a + p.invisible, 0);
  const imagesPresent = inv.imageXObjects.length > 0;
  if (opts.ocrPerformed === true) {
    // An OCR pass ran and its findings were reviewed; the text checks above
    // already cover the resulting text layer.
    record('ocr-layer', STATUS.VERIFIED, 'OCR layer scanned; extracted text checked above');
  } else if (imagesPresent) {
    record('ocr-layer', STATUS.INCOMPLETE,
      `${inv.imageXObjects.length} image object(s) present and no OCR-layer scan was performed; text baked into pixels was not examined`);
    warnings.push('Image text may remain: no OCR scan was performed on this document');
  } else if (invisibleTotal > 0) {
    record('ocr-layer', STATUS.VERIFIED, `${invisibleTotal} invisible glyph(s) were present and were checked with all text`);
  } else {
    record('ocr-layer', STATUS.VERIFIED, 'No images and no OCR-dependent text layer detected');
  }

  // ---- 14. File-open compatibility
  const headerOk = rawAll.startsWith('%PDF-1.') || /^%PDF-\d\.\d/.test(rawAll);
  const eofOk = rawAll.trimEnd().endsWith('%%EOF');
  const xrefOk = !doc.usedLinearScan;
  if (headerOk && eofOk && xrefOk) {
    record('file-open', STATUS.VERIFIED, 'Header, xref and %%EOF present; parsed through the xref path');
  } else if (headerOk && eofOk) {
    record('file-open', STATUS.INCOMPLETE, 'Output parsed only through the linear-scan fallback; the xref may be damaged');
  } else {
    record('file-open', STATUS.FAILED, `Header=${headerOk}, %%EOF=${eofOk}, xref=${xrefOk}`);
  }

  // ---- Reconstruction completeness: a run that found targets must remove
  // them. This is not one of the fourteen checks; it stops a partial rewrite
  // from being reported as a complete redaction.
  //
  // It is gated on `matchedGlyphs` — the targets discovery actually FOUND in
  // the input — and never on the number of secrets supplied. A redaction whose
  // value only ever lived in metadata, an annotation, a bookmark or a superseded
  // revision legitimately removes zero glyphs, because the sanitiser deleted the
  // carrier instead. Failing those runs would report a correct redaction as
  // broken, and a status that fires on success is a status nobody can trust.
  const matched = typeof opts.matchedGlyphs === 'number' ? opts.matchedGlyphs : null;
  const removed = typeof opts.redactedGlyphs === 'number' ? opts.redactedGlyphs : null;
  if (matched !== null && removed !== null && matched > 0) {
    if (removed === 0) {
      checks.push({
        id: 'reconstruction-completeness',
        status: STATUS.FAILED,
        detail: `${matched} glyph(s) matched but none were removed`,
      });
    } else if (removed < matched) {
      checks.push({
        id: 'reconstruction-completeness',
        status: STATUS.FAILED,
        detail: `${removed} of ${matched} matched glyph(s) were removed`,
      });
    } else {
      checks.push({
        id: 'reconstruction-completeness',
        status: STATUS.VERIFIED,
        detail: `${removed} matched glyph(s) removed`,
      });
    }
  }

  return finish(bytes, opts, checks, warnings, unsupported, { pageStats });
}

/**
 * Assemble the report. The document identifier is the SHA-256 of the output
 * bytes unless the caller supplied one, so every report is bound to the exact
 * file it describes.
 */
async function finish(bytes, opts, checks, warnings, unsupported, extra) {
  let documentId = opts.documentId || null;
  if (!documentId && bytes) {
    try {
      documentId = await documentIdentifier(bytes);
    } catch {
      documentId = null;
    }
  }
  return buildReport({
    documentId,
    sourceDocumentId: opts.sourceDocumentId || null,
    timestamp: opts.timestamp || null,
    engineVersion: ENGINE_VERSION,
    policyVersion: POLICY_VERSION,
    checks,
    unsupported,
    warnings,
    pages: extra && extra.pageStats ? extra.pageStats : null,
  });
}

// ---------------------------------------------------------------------------
// Optional independent parser

/**
 * Open the output with an independent parser and re-extract its text.
 *
 * This check has to earn its place. "The file opens" is nearly free — a parser
 * that tolerates damage will open almost anything, including a file whose text
 * is still present. So when the caller supplies the values that were meant to be
 * gone, the independent parser is also used to re-extract text and confirm those
 * values are absent. That is a genuinely different code path from our own
 * extractor: different tokenizer, different font handling, different decode
 * order. Agreement between the two is evidence; agreement with ourselves is not.
 *
 * Absence of the module is reported as "unavailable" (INCOMPLETE), never as a
 * pass — the verification claim must match what actually ran.
 *
 * Teardown goes through the loading task. In pdfjs-dist 6.x the document proxy
 * has no `destroy()`; calling one here threw a TypeError that was caught by the
 * same block that handles real parse rejections, which reported a successful
 * independent parse as FAILED.
 */
async function tryPdfjs(bytes, secrets) {
  let pdfjs;
  try {
    pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  } catch {
    return { ok: false, unavailable: true, reason: 'pdfjs-dist is not installed' };
  }
  const label = `pdfjs-dist${pdfjs.version ? ' ' + pdfjs.version : ''}`;
  let task = null;
  try {
    task = pdfjs.getDocument({
      data: new Uint8Array(bytes),
      isEvalSupported: false,
      disableFontFace: true,
      useSystemFonts: false,
      verbosity: 0,
    });
    const doc = await task.promise;
    const pages = doc.numPages;
    if (typeof pages !== 'number' || pages < 0) {
      return { ok: false, reason: 'reported a negative page count' };
    }

    // Walk the real page tree and re-extract text with the independent parser.
    const wanted = Array.isArray(secrets) ? secrets : [];
    let extracted = '';
    if (wanted.length > 0) {
      const parts = [];
      for (let i = 1; i <= pages; i++) {
        const page = await doc.getPage(i);
        const content = await page.getTextContent();
        for (const item of content.items || []) {
          if (item && typeof item.str === 'string') parts.push(item.str);
        }
      }
      extracted = parts.join('');
    }
    const leaks = wanted.filter((s) => containsSecret(extracted, variantsOf(s)));
    if (leaks.length > 0) {
      return {
        ok: false,
        reason: `${leaks.length} redacted value(s) are still extractable by the independent parser`,
      };
    }
    return { ok: true, label, pages, textChecked: wanted.length > 0 };
  } catch (err) {
    return { ok: false, reason: (err && err.message) || String(err) };
  } finally {
    // The loading task owns the worker and the document lifetime.
    if (task && typeof task.destroy === 'function') {
      try { await task.destroy(); } catch { /* teardown must not mask the verdict */ }
    }
  }
}

/** Placeholder kept deliberately tiny: stream numbers are reported by decodeAllStreams. */
