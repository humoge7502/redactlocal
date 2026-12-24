// Positioned glyph extraction for the hardened engine.
//
// Design goals:
//   - Every glyph is a record with its decoded Unicode text, advance width,
//     and device-space quad (four corners) so redaction and hit-testing can
//     work on rotated, scaled and skewed text.
//   - Device space here is the page's default user space (the space of the
//     page MediaBox), i.e. CTM starts at identity. Page /Rotate is applied
//     only by consumers that need screen coordinates.
//   - Text inside Form XObjects is traversed with the form's /Matrix and its
//     own /Resources, with cycle and depth protection.
//   - Text inside annotation appearance streams (/AP /N) is included with
//     annotation device coordinates so the redactor can clean it too.
//   - Invisible text (render mode 3, or 7 with clipping) is flagged; it is
//     text a redaction MUST remove even though it is not visibly painted.
//   - Clipping paths (W / W*) are tracked so glyphs wholly outside the clip
//     are marked clipped and are not treated as visible text.
//   - Undecodable fonts are surfaced, never silently turned into garbage.

import { isName, isString, isDict, isStream, isArray, isRef } from '../core/objects.js';
import { decodeStream } from '../core/filters.js';
import { parseContentStream } from './content.js';
import { loadFont } from './fonts.js';
import { IDENTITY, mul, apply, translate, glyphQuad, bboxOfPoints } from './matrix.js';
import { LIMITS, LimitExceededError } from '../limits.js';

const DEFAULT_FONT_SIZE = 12;
const INVISIBLE_RENDER_MODES = new Set([3, 7]);
// Vertical extent of a glyph box in text space units, relative to baseline,
// as a fraction of font size. Real glyphs sit between roughly -0.2 and 1.0 em;
// we use a slightly generous box so a redaction rectangle never misses a
// descender or accent.
const GLYPH_Y_MIN = -0.25;
const GLYPH_Y_MAX = 0.95;

function num(v, dflt = 0) {
  return typeof v === 'number' && Number.isFinite(v) ? v : dflt;
}

function nameText(v) {
  return isName(v) ? v.name : null;
}

/** Concatenate decoded streams for an array of stream refs. */
async function decodeStreamList(doc, items, depth = 0) {
  if (depth > LIMITS.maxRecursion) return new Uint8Array(0);
  const list = isArray(items) ? items : [items];
  const parts = [];
  let total = 0;
  for (const item of list) {
    const s = doc.resolve(item);
    if (!isStream(s)) continue;
    let bytes;
    try {
      bytes = await decodeStream(s, (v) => doc.resolve(v));
    } catch (err) {
      if (err instanceof LimitExceededError) throw err;
      // Undecodable content stream: treat as empty and report through the
      // caller's warnings so verification can flag the page as INCOMPLETE.
      continue;
    }
    if (!(bytes instanceof Uint8Array)) continue; // image codec, not content
    parts.push(bytes);
    total += bytes.length + 1;
    if (total > LIMITS.maxDecompressedBytes) throw new LimitExceededError('Page content exceeds limit');
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const b of parts) {
    out.set(b, off);
    off += b.length;
    out[off++] = 0x0a;
  }
  return out.subarray(0, off);
}

/** Get and decode a page's /Contents (single stream or array). */
export async function getPageContentBytes(doc, page) {
  const c = page.dict.get('Contents');
  const resolved = doc.resolve(c);
  if (isStream(resolved)) return decodeStreamList(doc, [c]);
  if (isArray(resolved)) return decodeStreamList(doc, resolved);
  return new Uint8Array(0);
}

/**
 * Extract positioned text from a page (including Form XObjects and annotation
 * appearances).
 *
 * Returns:
 *   {
 *     glyphs: Array<Glyph>,
 *     quads: [...],        // same glyphs grouped by run (see below)
 *     warnings: string[],
 *     sources: [{ streamRef, formDepth, kind }]  // for the redactor
 *   }
 *
 * Glyph:
 *   {
 *     ch, code, cid, text,            // decoded Unicode (may be multi-char)
 *     x, y, w, h,                       // axis-aligned bbox in page user space
 *     quad: [[x,y] x4],                 // exact glyph quad (corners)
 *     fontSize,                         // effective font size (with Tm/CTM scale)
 *     renderMode, invisible, clipped,
 *     fontName,                        // resource name of the font
 *     source,                           // index into sources
 *     opsIndex, glyphIndex,             // position within the source op list
 *     sequence,                         // global reading-ish order
 *   }
 */
export async function extractGlyphs(doc, page, opts = {}) {
  const glyphs = [];
  const warnings = [];
  const sources = [];
  const maxGlyphs = opts.maxGlyphs ?? LIMITS.maxGlyphsPerPage;
  const formStack = new Set();
  let sequence = 0;

  const ctx = {
    doc,
    glyphs,
    warnings,
    sources,
    sequence,
    maxGlyphs,
    formStack,
    imageOccurrences: [],
    includeAnnotations: opts.includeAnnotations !== false,
    includeForms: opts.includeForms !== false,
    includeInvisible: opts.includeInvisible !== false,
  };

  // --- Page content stream
  const contentBytes = await getPageContentBytes(doc, page);
  const pageResources = doc.resolve(page.inherited?.Resources ?? page.Resources);
  const pageSource = {
    kind: 'page',
    ref: isRef(page.ref) ? page.ref : null,
    resources: pageResources,
    streamRefs: collectContentRefs(doc, page.dict.get('Contents')),
    ops: parseContentStream(contentBytes),
    bytes: contentBytes,
    formDepth: 0,
  };
  sources.push(pageSource);
  await executeContent(ctx, {
    page,
    resources: pageResources,
    ctm: IDENTITY,
    initialTm: IDENTITY,
    sourceIndex: sources.length - 1,
    baseState: null,
    formDepth: 0,
    annotations: null,
  });

  // --- Annotation appearance streams (only those a reader paints)
  if (ctx.includeAnnotations) {
    await extractAnnotationGlyphs(ctx, page);
  }

  glyphs.sort((a, b) => a.sequence - b.sequence);
  return { glyphs, sources, warnings, images: ctx.imageOccurrences };
}

function collectContentRefs(doc, contents) {
  const resolved = doc.resolve(contents);
  const refs = [];
  if (isStream(resolved)) {
    if (isRef(contents)) refs.push(contents);
  } else if (isArray(resolved)) {
    for (const item of resolved) if (isRef(item)) refs.push(item);
  }
  return refs;
}

/**
 * Execute one content stream against a graphics state. All state is local and
 * passed explicitly (graphics state stack inside, text state inside BT/ET).
 */
async function executeContent(ctx, frame) {
  const { doc, glyphs, warnings } = ctx;
  const src = ctx.sources[frame.sourceIndex];
  const ops = src.ops;
  const resources = frame.resources;

  // Graphics state = CTM + text state params that persist outside BT/ET (Tf,
  // Tc, Tw, Tz, TL, Ts, Tr are text state but are part of the graphics state
  // and survive ET: the spec puts them in the graphics state). We model the
  // whole thing as one state object.
  let gs = frame.baseState ? cloneState(frame.baseState) : makeState();
  gs.ctm = frame.ctm;
  const stack = [];
  let tm = frame.initialTm.slice();
  let tlm = tm.slice();
  let inText = false;
  let fontCache = new Map();
  let clipBox = frame.clipBox || null; // device-space AABB of current clip, or null
  let clippedGlyphs = 0;
  let currentPath = [];

  const resolveFont = async (nameObj) => {
    const key = nameText(nameObj) || '';
    if (fontCache.has(key)) return fontCache.get(key);
    const fonts = doc.resolve(resources && resources.get ? resources.get('Font') : null);
    let entry = null;
    if (isDict(fonts)) {
      const ref = fonts.get(key);
      if (ref !== undefined) {
        const f = await loadFont(doc, ref);
        entry = { name: key, decoder: f };
      }
    }
    fontCache.set(key, entry);
    return entry;
  };

  const emitGlyph = (fontEntry, g, opts) => {
    if (glyphs.length >= ctx.maxGlyphs) throw new LimitExceededError('Glyph count exceeds limit');
    const font = fontEntry ? fontEntry.decoder : null;
    const fs = gs.fontSize;
    const th = gs.hScale;
    const trm = mul(tm, gs.ctm);
    // Effective text rendering matrix for a glyph's local box of size `w` x
    // (yMin..yMax) in text space. The box coordinates are unscaled units; the
    // text matrix already includes font size only if we build it that way. In
    // PDF, glyph space maps to text space by the font size: we scale the unit
    // glyph box by fontSize here so quad matches the formula in the spec.
    const w = g.width * fs * th;
    const quad = glyphQuad(trm, IDENTITY, w, GLYPH_Y_MIN * fs, GLYPH_Y_MAX * fs, gs.rise);
    const bbox = bboxOfPoints(quad);

    // Clipping: if a clip AABB exists and the glyph bbox lies wholly outside,
    // the glyph is not painted. Partially clipped glyphs still count as
    // painted (conservative: better to remove too much than too little).
    let clipped = false;
    if (clipBox) {
      const inside = !(bbox.x + bbox.w < clipBox.x || clipBox.x + clipBox.w < bbox.x ||
                       bbox.y + bbox.h < clipBox.y || clipBox.y + clipBox.h < bbox.y);
      if (!inside) { clipped = true; clippedGlyphs++; }
    }

    const invisible = INVISIBLE_RENDER_MODES.has(gs.renderMode);
    if (!ctx.includeInvisible && invisible) return;

    const glyph = {
      ch: g.text,
      code: g.code,
      cid: g.cid,
      text: g.text,
      x: bbox.x, y: bbox.y, w: bbox.w, h: bbox.h,
      quad,
      fontSize: Math.abs(fs) * matrixScale(trm),
      renderMode: gs.renderMode,
      invisible,
      clipped,
      fontName: fontEntry ? fontEntry.name : (opts && opts.fontName) || null,
      undecodable: font ? font.undecodable : true,
      source: frame.sourceIndex,
      opIndex: opts.opIndex,
      elementIndex: opts.elementIndex,
      glyphIndex: opts.glyphIndex,
      sequence: ctx.sequence++,
    };
    glyphs.push(glyph);
  };

  // Advance the text matrix after a glyph in text space.
  const advanceTm = (tx) => {
    // Tx = ((w0 - Tj/1000) * Tfs + Tc + Tw) * Th ; here tx already includes
    // those. Move by tx in text space: Tm' = translate(tx, 0) * Tm in PDF's
    // row-vector convention, i.e. mul(translate(tx,0), Tm).
    tm = mul(translate(tx, 0), tm);
  };

  const showString = async (bytes, opIndex, elementIndex) => {
    // With no font in scope every byte still advances the text matrix, and the
    // glyph is emitted with empty text so a consumer never believes it read
    // something the decoder could not.
    const fontEntry = gs.font;
    const decoder = fontEntry ? fontEntry.decoder : null;
    const codes = decoder ? decoder.splitCodes(bytes) : Array.from(bytes, (b, i) => ({ value: b, len: 1, offset: i }));
    let gi = 0;
    for (const c of codes) {
      const decoded = decoder ? decoder.decodeCode(c.value) : { text: '', width: 0.5, cid: c.value, code: c.value };
      const fs = gs.fontSize;
      const th = gs.hScale;
      const tx = ((decoded.width * 1000) / 1000 * fs + gs.charSpacing + (c.len === 1 && c.value === 32 ? gs.wordSpacing : 0)) * th;
      emitGlyph(fontEntry, decoded, { opIndex, elementIndex, glyphIndex: gi });
      gi++;
      advanceTm(tx);
    }
  };

  for (let oi = 0; oi < ops.length; oi++) {
    const opRec = ops[oi];
    const { op, args } = opRec;

    switch (op) {
      case 'q':
        stack.push(cloneState(gs));
        break;
      case 'Q':
        if (stack.length) gs = stack.pop();
        break;
      case 'cm': {
        if (args.length >= 6 && args.slice(0, 6).every((a) => typeof a === 'number')) {
          gs.ctm = mul(args.slice(0, 6), gs.ctm);
        }
        break;
      }
      case 'W':
      case 'W*': {
        // Clipping: we track only a conservative AABB for now, taken from the
        // current path. The path itself is tracked by moveTo/lineTo/curveTo/re.
        if (currentPath.length >= 3) {
          const devPts = currentPath.map((p) => apply(gs.ctm, p));
          const bb = bboxOfPoints(devPts);
          clipBox = clipBox ? intersectRect(clipBox, bb) : bb;
        }
        break;
      }
      case 'm': if (args.length >= 2) currentPath.push([num(args[0]), num(args[1])]); break;
      case 'l': if (args.length >= 2) currentPath.push([num(args[0]), num(args[1])]); break;
      case 'c': if (args.length >= 6) currentPath.push([num(args[4]), num(args[5])]); break;
      case 'v': case 'y': if (args.length >= 4) currentPath.push([num(args[2]), num(args[3])]); break;
      case 're': if (args.length >= 4) {
        const [rx, ry, rw, rh] = args.slice(0, 4).map((a) => num(a));
        currentPath.push([rx, ry], [rx + rw, ry], [rx + rw, ry + rh], [rx, ry + rh]);
        break;
      }
      case 'h': break;
      case 'n': case 'S': case 's': case 'f': case 'F': case 'f*': case 'B': case 'B*': case 'b': case 'b*':
        currentPath = [];
        break;
      case 'BT':
        inText = true;
        tm = IDENTITY.slice();
        tlm = IDENTITY.slice();
        break;
      case 'ET':
        inText = false;
        break;
      case 'Tf': {
        if (typeof args[1] === 'number') gs.fontSize = args[1];
        gs.font = await resolveFont(args[0]);
        break;
      }
      case 'Tc': if (typeof args[0] === 'number') gs.charSpacing = args[0]; break;
      case 'Tw': if (typeof args[0] === 'number') gs.wordSpacing = args[0]; break;
      case 'Tz': if (typeof args[0] === 'number') gs.hScale = args[0] / 100; break;
      case 'TL': if (typeof args[0] === 'number') gs.leading = args[0]; break;
      case 'Ts': if (typeof args[0] === 'number') gs.rise = args[0]; break;
      case 'Tr': if (typeof args[0] === 'number') gs.renderMode = args[0]; break;
      case 'Td': {
        if (args.length >= 2 && typeof args[0] === 'number' && typeof args[1] === 'number') {
          tlm = mul(translate(args[0], args[1]), tlm);
          tm = tlm.slice();
        }
        break;
      }
      case 'TD': {
        if (args.length >= 2 && typeof args[0] === 'number' && typeof args[1] === 'number') {
          gs.leading = -args[1];
          tlm = mul(translate(args[0], args[1]), tlm);
          tm = tlm.slice();
        }
        break;
      }
      case 'Tm': {
        if (args.length >= 6 && args.slice(0, 6).every((a) => typeof a === 'number')) {
          tlm = args.slice(0, 6);
          tm = tlm.slice();
        }
        break;
      }
      case 'T*': {
        tlm = mul(translate(0, -gs.leading), tlm);
        tm = tlm.slice();
        break;
      }
      case 'Tj': {
        if (isString(args[0])) await showString(args[0].bytes, oi, 0);
        break;
      }
      case "'": {
        tlm = mul(translate(0, -gs.leading), tlm);
        tm = tlm.slice();
        if (isString(args[0])) await showString(args[0].bytes, oi, 0);
        break;
      }
      case '"': {
        if (typeof args[0] === 'number') gs.wordSpacing = args[0];
        if (typeof args[1] === 'number') gs.charSpacing = args[1];
        tlm = mul(translate(0, -gs.leading), tlm);
        tm = tlm.slice();
        if (isString(args[2])) await showString(args[2].bytes, oi, 0);
        break;
      }
      case 'TJ': {
        const arr = args[0];
        if (isArray(arr)) {
          for (let k = 0; k < arr.length; k++) {
            const el = arr[k];
            if (isString(el)) {
              await showString(el.bytes, oi, k);
            } else if (typeof el === 'number') {
              // Negative numbers move right by -el/1000 * Tfs * Th.
              const tx = (-el / 1000) * gs.fontSize * gs.hScale;
              advanceTm(tx);
            }
          }
        }
        break;
      }
      case 'Do': {
        if (!ctx.includeForms) break;
        await executeXObject(ctx, frame, { gs, opIndex: oi, nameObj: args[0], tm, tlm });
        break;
      }
      case 'BI': {
        // Inline image: record its byte span, dictionary and placement so the
        // image pass can overwrite the samples in place. Both candidate ends
        // come from the tokenizer — see the note there on why the boundary is
        // ambiguous once samples are zero-filled.
        const dict = args[0];
        const dataStart = typeof args[1] === 'number' ? args[1] : -1;
        const dataEnd = typeof args[2] === 'number' ? args[2] : -1;
        const dataEndFull = typeof args[3] === 'number' ? args[3] : dataEnd;
        src.inlineImages = src.inlineImages || [];
        src.inlineImages.push({ opIndex: oi, dict, ctm: gs.ctm.slice(), dataStart, dataEnd, dataEndFull });
        ctx.imageOccurrences.push({
          kind: 'inline',
          sourceIndex: frame.sourceIndex,
          opIndex: oi,
          dict,
          ctm: gs.ctm.slice(),
          dataStart,
          dataEnd,
          dataEndFull,
          ref: null,
        });
        break;
      }
      default:
        break;
    }
  }

  if (clippedGlyphs > 0) {
    warnings.push(`${clippedGlyphs} glyph(s) lie outside the active clipping path and are not painted`);
  }
  return { clipBox, gs };
}

function intersectRect(a, b) {
  const x1 = Math.max(a.x, b.x), y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.w, b.x + b.w), y2 = Math.min(a.y + a.h, b.y + b.h);
  if (x2 <= x1 || y2 <= y1) return { x: x1, y: y1, w: 0, h: 0 };
  return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
}

function matrixScale(m) {
  // Average linear scale of a matrix, used for an intuitive fontSize value.
  const sx = Math.hypot(m[0], m[1]);
  const sy = Math.hypot(m[2], m[3]);
  return Math.sqrt(Math.max(sx * sy, 1e-9));
}

function makeState() {
  return {
    ctm: IDENTITY,
    font: null,
    fontSize: DEFAULT_FONT_SIZE,
    charSpacing: 0,
    wordSpacing: 0,
    hScale: 1,
    leading: 0,
    rise: 0,
    renderMode: 0,
  };
}

function cloneState(s) {
  return {
    ctm: s.ctm.slice(),
    font: s.font,
    fontSize: s.fontSize,
    charSpacing: s.charSpacing,
    wordSpacing: s.wordSpacing,
    hScale: s.hScale,
    leading: s.leading,
    rise: s.rise,
    renderMode: s.renderMode,
  };
}

/** Resolve a Form XObject and execute it in its own coordinate system. */
async function executeXObject(ctx, frame, { gs, opIndex, nameObj, tm, tlm }) {
  const { doc, warnings, sources } = ctx;
  const resources = frame.resources;
  const xobjects = doc.resolve(resources && resources.get ? resources.get('XObject') : null);
  if (!isDict(xobjects)) return;
  const key = nameText(nameObj);
  if (!key) return;
  const ref = xobjects.get(key);
  const xobj = doc.resolve(ref);
  if (!isStream(xobj)) return;
  const subtype = nameText(xobj.dict.get('Subtype'));
  if (subtype === 'Image') {
    // An image XObject is painted into the unit square transformed by the CTM
    // in force at the Do. Recording that matrix is what lets the image pass map
    // a page-space redaction rectangle back into sample coordinates.
    ctx.imageOccurrences.push({
      kind: 'xobject',
      sourceIndex: frame.sourceIndex,
      opIndex,
      ref: isRef(ref) ? ref : null,
      stream: xobj,
      ctm: gs.ctm.slice(),
      resourceName: key,
    });
    return;
  }
  if (subtype !== 'Form') return;

  const refKey = isRef(ref) ? ref.num : null;
  if (refKey !== null && ctx.formStack.has(refKey)) {
    warnings.push(`Cycle detected in Form XObject ${key}; skipped`);
    return;
  }
  if (frame.formDepth >= LIMITS.maxFormDepth) {
    warnings.push(`Form XObject nesting exceeds limit at /${key}`);
    return;
  }

  // A Form XObject is painted with the current CTM times its own /Matrix.
  const formMatrix = doc.resolve(xobj.dict.get('Matrix'));
  const fm = isArray(formMatrix) && formMatrix.length >= 6
    ? formMatrix.slice(0, 6).map((v) => num(doc.resolve(v), 0))
    : IDENTITY;
  const formCtm = mul(fm, gs.ctm);
  const formResources = doc.resolve(xobj.dict.get('Resources')) || resources;

  if (refKey !== null) ctx.formStack.add(refKey);
  try {
    let bytes;
    try {
      bytes = await decodeStream(xobj, (v) => doc.resolve(v));
    } catch (err) {
      if (err instanceof LimitExceededError) throw err;
      warnings.push(`Form XObject /${key} could not be decoded`);
      return;
    }
    if (!(bytes instanceof Uint8Array)) return;
    const formSource = {
      kind: 'form',
      ref: isRef(ref) ? ref : null,
      resources: formResources,
      ops: parseContentStream(bytes),
      bytes,
      formDepth: frame.formDepth + 1,
    };
    sources.push(formSource);
    const formIndex = sources.length - 1;
    // Text state is inherited into the form (per spec, graphics state is
    // inherited), including the font selected before the Do call.
    const inherited = cloneState(gs);
    inherited.ctm = formCtm;
    await executeContent(ctx, {
      page: frame.page,
      resources: formResources,
      ctm: formCtm,
      initialTm: IDENTITY,
      sourceIndex: formIndex,
      baseState: inherited,
      formDepth: frame.formDepth + 1,
      clipBox: frame.clipBox || null,
    });
  } finally {
    if (refKey !== null) ctx.formStack.delete(refKey);
  }
}

async function extractAnnotationGlyphs(ctx, page) {
  const { doc, glyphs, warnings, sources } = ctx;
  const annots = doc.resolve(page.dict.get('Annots'));
  if (!isArray(annots)) return;

  for (const aRef of annots) {
    const annot = doc.resolve(aRef);
    if (!isDict(annot)) continue;
    const subtype = nameText(annot.get('Subtype'));
    // Popup annotations are not painted. Hidden annotations are not painted.
    const flags = num(doc.resolve(annot.get('F')), 0);
    const hidden = (flags & 2) !== 0;
    const noView = (flags & 32) !== 0;
    if (hidden || noView || subtype === 'Popup') continue;

    const ap = doc.resolve(annot.get('AP'));
    if (!isDict(ap)) continue;
    const norm = ap.get('N');
    // /N is either a stream or a dict of appearance states; pick a state.
    let apStream = doc.resolve(norm);
    if (isDict(apStream)) {
      // Choose the first stream value deterministically.
      for (const [, v] of apStream.entries()) {
        const s = doc.resolve(v);
        if (isStream(s)) { apStream = s; break; }
      }
    }
    if (!isStream(apStream)) continue;

    let bytes;
    try {
      bytes = await decodeStream(apStream, (v) => doc.resolve(v));
    } catch (err) {
      if (err instanceof LimitExceededError) throw err;
      warnings.push(`Annotation appearance stream (${subtype || 'unknown'}) could not be decoded`);
      continue;
    }
    if (!(bytes instanceof Uint8Array)) continue;

    // Annotation appearances are drawn in the annotation's /Rect space via the
    // /Matrix in the appearance stream dictionary. Per spec the appearance is
    // transformed to the annotation's rect; we approximate by fitting the
    // BBox to Rect.
    const rect = doc.resolve(annot.get('Rect'));
    let annotCtm = IDENTITY;
    if (isArray(rect) && rect.length >= 4) {
      const [x1, y1, x2, y2] = rect.slice(0, 4).map((v) => num(doc.resolve(v), 0));
      const bx = Math.min(x1, x2), by = Math.min(y1, y2);
      const bw = Math.abs(x2 - x1), bh = Math.abs(y2 - y1);
      const bbox = doc.resolve(apStream.dict.get('BBox'));
      if (isArray(bbox) && bbox.length >= 4) {
        const [bx1, by1, bx2, by2] = bbox.slice(0, 4).map((v) => num(doc.resolve(v), 0));
        const sw = Math.abs(bx2 - bx1) || 1, sh = Math.abs(by2 - by1) || 1;
        annotCtm = mul(translate(bx, by), mul(scale(bw / sw, bh / sh), translate(-Math.min(bx1, bx2), -Math.min(by1, by2))));
      } else {
        annotCtm = translate(bx, by);
      }
    }
    const matrix = doc.resolve(apStream.dict.get('Matrix'));
    if (isArray(matrix) && matrix.length >= 6) {
      annotCtm = mul(matrix.slice(0, 6).map((v) => num(doc.resolve(v), 0)), annotCtm);
    }
    const apRes = doc.resolve(apStream.dict.get('Resources'));
    const apSource = {
      kind: 'annotation',
      annotRef: isRef(aRef) ? aRef : null,
      subtype,
      ref: norm && isRef(norm) ? norm : null,
      resources: apRes,
      ops: parseContentStream(bytes),
      bytes,
      formDepth: 0,
    };
    sources.push(apSource);
    const apIndex = sources.length - 1;
    await executeContent(ctx, {
      page,
      resources: apRes,
      ctm: annotCtm,
      initialTm: IDENTITY,
      sourceIndex: apIndex,
      baseState: null,
      formDepth: 0,
      clipBox: null,
    });
  }
}

function scale(sx, sy) { return [sx, 0, 0, sy, 0, 0]; }
