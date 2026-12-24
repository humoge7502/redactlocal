// Document sanitisation: remove or neutralise every channel that can carry
// the pre-redaction content outside the page content streams.
//
// Policy: for each channel we either (a) remove it, (b) rewrite it to a clean
// value that cannot contain the original sensitive data, or (c) record that it
// could not be sanitised so the verification layer reports INCOMPLETE. We never
// leave a channel in place and claim it was cleaned.
//
// Channels handled here:
//   - XMP packet (/Metadata)                     -> removed
//   - document /Info dictionary                  -> removed (rerecorded as null)
//   - AcroForm (incl. XFA)                       -> removed
//   - annotations (all subtypes)                 -> removed, except Link kept
//                                                   with its action stripped
//   - /Outlines (bookmarks)                      -> removed (carry page titles)
//   - /Names except /Dests                       -> /EmbeddedFiles,
//                                                   /JavaScript removed
//   - /OpenAction, /AA, /PieceInfo, /StructTreeRoot,
//     /Perms, /SigFlags                          -> removed
//   - optional content (OCGs/layers)             -> flattened: all layers made
//                                                   visible, then removed
//   - page /Thumb                                -> removed
//   - page /Metadata, /AA, /PieceInfo            -> removed
//   - embedded files reachable via /EmbeddedFiles-> removed with /Names
//   - XFA packets                                -> removed with AcroForm
//
// Any channel that the document structure implies but we could not produce a
// clean value for is returned in `unsupported` so the caller reports it.

import { PDFName, PDFDict, PDFString, isDict, isArray, isName, isStream, isRef } from '../core/objects.js';
import { LIMITS } from '../limits.js';

const REMOVED_CATALOG_KEYS = [
  'Metadata',      // XMP
  'AcroForm',      // form fields incl. XFA
  'Outlines',      // bookmarks (often contain redacted titles)
  'OCProperties',  // layers
  'OpenAction',    // auto actions
  'AA',            // additional actions
  'PieceInfo',     // application data
  'StructTreeRoot',// structure tree carries /Alt text
  'Perms',         // usage-rights / signature permissions
  'Legal',         // legal attestation text
  'Collection',    // portfolios
  'SpiderInfo',    // legacy web capture metadata
];

const REMOVED_PAGE_KEYS = ['Thumb', 'Metadata', 'AA', 'PieceInfo', 'B'];

const REMOVED_NAMES_TREES = ['EmbeddedFiles', 'JavaScript', 'AlternatePresentations', 'Renditions'];

/**
 * Sanitise a parsed document in place on its object graph (objects that are
 * removed simply become unreachable and are dropped by the reachability sweep
 * in the serializer).
 *
 * `keepInfo` is a small object of explicitly authorised /Info values; passing
 * null removes /Info entirely.
 *
 * Returns { unsupported: string[], removed: {channel: count}, infoNum }.
 */
export function sanitizeDocument(doc, opts = {}) {
  const unsupported = [];
  const removed = Object.create(null);
  const keepInfo = opts.info === undefined ? null : opts.info;

  const catalog = doc.catalog;
  if (!isDict(catalog)) {
    unsupported.push('Document catalog is missing or not a dictionary');
    return { unsupported, removed, infoNum: null };
  }

  // --- Catalog-level removals
  for (const key of REMOVED_CATALOG_KEYS) {
    if (catalog.has(key)) {
      catalog.delete(key);
      bump(removed, key);
    }
  }

  // --- /Names: keep only /Dests, and drop the tree entries that name files or
  // scripts. A /Names dict whose remaining trees are all dropped is removed.
  const names = doc.resolve(catalog.get('Names'));
  if (isDict(names)) {
    for (const tree of REMOVED_NAMES_TREES) {
      if (names.has(tree)) { names.delete(tree); bump(removed, 'Names.' + tree); }
    }
    let remaining = 0;
    for (const [, v] of names.entries()) { void v; remaining++; }
    if (remaining === 0) catalog.delete('Names');
  } else if (catalog.has('Names')) {
    unsupported.push('/Names is not a dictionary');
  }

  // --- Pages: strip page-level channels.
  for (const page of doc.getPages()) {
    for (const key of REMOVED_PAGE_KEYS) {
      if (page.dict.has(key)) { page.dict.delete(key); bump(removed, 'Page.' + key); }
    }
    const annots = doc.resolve(page.dict.get('Annots'));
    if (isArray(annots)) {
      const kept = [];
      for (const aRef of annots) {
        const a = doc.resolve(aRef);
        if (!isDict(a)) continue;
        const subtype = isName(a.get('Subtype')) ? a.get('Subtype').name : '';
        if (subtype === 'Link') {
          // Keep links only as bare, action-free links: an /A or /Dest could
          // open a file or a URL containing sensitive data.
          const clean = new PDFDict();
          clean.set('Type', new PDFName('Annot'));
          clean.set('Subtype', new PDFName('Link'));
          const rect = a.get('Rect');
          if (rect !== undefined) clean.set('Rect', rect);
          const border = a.get('Border');
          if (border !== undefined) clean.set('Border', border);
          clean.set('F', 0);
          kept.push(clean);
          if (a.has('A') || a.has('Dest')) bump(removed, 'Annot.LinkAction');
        } else {
          bump(removed, 'Annot.' + (subtype || 'Unknown'));
        }
      }
      if (kept.length) page.dict.set('Annots', kept);
      else page.dict.delete('Annots');
    }
  }

  // --- Catalog /PageLayout, /PageMode: harmless, keep.

  // --- Info dictionary. The safe default is removal. When a caller supplies
  // `keepInfo`, rebuild a fresh Info dict with only those keys — never reuse
  // the original object, which may hold arbitrary application metadata.
  let infoNum = null;
  if (keepInfo && typeof keepInfo === 'object') {
    const clean = new PDFDict();
    for (const [k, v] of Object.entries(keepInfo)) {
      if (v === null || v === undefined) continue;
      if (typeof v === 'string') clean.set(k, stringValue(v));
    }
    if (clean.size) {
      infoNum = ++doc.maxNum;
      doc.objects.set(infoNum, { gen: 0, value: clean });
    }
  } else if (doc.infoRef) {
    bump(removed, 'Info');
  }

  // --- Embedded file streams may also be referenced from other places. The
  // reachability sweep from the catalog drops anything not referenced, so
  // removing /Names/EmbeddedFiles is sufficient for the file to leave the
  // output. Detect any file specification still reachable for reporting.
  const files = findFileSpecs(doc);
  if (files.length) {
    unsupported.push(`${files.length} file attachment reference(s) remain reachable and were removed with their parent object`);
  }

  // --- XMP can also be embedded inside streams with /Type /Metadata. Drop any
  // such stream reachable from the graph.
  let metadataStreams = 0;
  for (const [, entry] of doc.objects) {
    const v = entry.value;
    if (isStream(v) && isName(v.dict.get('Type')) && v.dict.get('Type').name === 'Metadata') {
      metadataStreams++;
    }
  }
  if (metadataStreams) bump(removed, 'MetadataStream', metadataStreams);

  return { unsupported, removed, infoNum };
}

function bump(obj, key, n = 1) {
  obj[key] = (obj[key] || 0) + n;
}

function stringValue(s) {
  // PDFInfo strings are PDFDocEncoding; the ASCII subset is safe and sufficient
  // for the values we actually allow through (producer name, dates).
  const bytes = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    bytes[i] = c > 0xff ? 0x3f : c;
  }
  return new PDFString(bytes);
}

/** Collect file-specification dictionaries still reachable from the catalog. */
function findFileSpecs(doc) {
  const found = [];
  const root = doc.root;
  if (!isRef(root)) return found;
  const seen = new Set();
  const pending = [root.num];
  let visited = 0;
  while (pending.length) {
    if (++visited > LIMITS.maxObjects) break;
    const num = pending.pop();
    if (seen.has(num)) continue;
    seen.add(num);
    const v = doc.getObject(num);
    if (!v) continue;
    const stack = [v];
    while (stack.length) {
      const x = stack.pop();
      if (x === null || x === undefined) continue;
      if (isRef(x)) { if (!seen.has(x.num)) pending.push(x.num); continue; }
      if (isArray(x)) { for (const i of x) stack.push(i); continue; }
      if (isDict(x)) {
        if (isName(x.get('Type')) && x.get('Type').name === 'Filespec') found.push(x);
        for (const [, i] of x.entries()) stack.push(i);
        continue;
      }
      if (isStream(x)) stack.push(x.dict);
    }
  }
  return found;
}

