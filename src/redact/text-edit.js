// Text-content rewriting: remove hit glyphs from text-showing operators.
//
// The rewrite is byte-preserving everywhere except the operators it touches.
// For a touched operator the replacement is a single `[ ... ] TJ` array in
// which:
//   - surviving glyphs are re-emitted as hex strings,
//   - removed glyphs are replaced by a numeric kern equal to the advance they
//     would have contributed,
//   - original TJ kern numbers are kept verbatim and in order.
//
// The kern substitution is what keeps downstream glyphs on the same line at
// their original x positions after a mid-line removal. The advance formula is
// the one from the PDF spec, evaluated in the same text state the extractor
// used to place the glyphs:
//
//   tx = ((w0 / 1000) * Tfs + Tc + Tw) * Th       (Tw only for code 32)
//
// so the rewritten stream re-extracts to the same positions for every glyph
// that was not removed.

import { PDFString, isString, isArray } from '../core/objects.js';
import { loadFont } from '../text/fonts.js';

function hex(bytes) {
  let s = '';
  for (const b of bytes) s += b.toString(16).padStart(2, '0');
  return s;
}

/** Format a number compactly and safely for a content stream. */
function fmt(n) {
  if (!Number.isFinite(n)) return '0';
  if (Object.is(n, -0)) return '0';
  const r = Math.round(n * 10000) / 10000;
  if (Number.isInteger(r)) return String(r);
  return r.toFixed(4).replace(/0+$/, '').replace(/\.$/, '');
}

function concat(...arrs) {
  let total = 0;
  for (const a of arrs) total += a.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const a of arrs) { out.set(a, off); off += a.length; }
  return out;
}

/**
 * Rewrite one source's content stream, removing glyphs whose key is in
 * `hitKeys`. `resources` is the resource dictionary in force for this source.
 *
 * Returns { changed, bytes, removed, warnings }.
 */
export async function rewriteSourceText(doc, source, resources, hitKeys) {
  const ops = source.ops;
  const src = source.bytes;
  const warnings = [];
  if (!hitKeys || hitKeys.size === 0) return { changed: false, bytes: src, removed: 0, warnings };

  // Text state as needed to compute advances and operator prefixes.
  let fontSize = 12, charSpacing = 0, wordSpacing = 0, hScale = 1, leading = 0;
  let font = null; // { decoder }
  const stack = [];
  let removed = 0;
  const fontCache = new Map();

  const resolveFont = async (nameObj) => {
    const key = nameObj && typeof nameObj.name === 'string' ? nameObj.name : '';
    if (fontCache.has(key)) return fontCache.get(key);
    let entry = null;
    const fonts = doc.resolve(resources && resources.get ? resources.get('Font') : null);
    if (fonts && typeof fonts.get === 'function') {
      const ref = fonts.get(key);
      if (ref !== undefined) entry = { decoder: await loadFont(doc, ref) };
    }
    fontCache.set(key, entry);
    return entry;
  };

  // Which operators contain at least one hit? Keys are "op:element:glyph".
  const opsWithHits = new Set();
  for (const k of hitKeys) {
    const i = k.indexOf(':');
    if (i > 0) opsWithHits.add(Number(k.slice(0, i)));
  }

  const slices = []; // replacements for touched operator spans
  let changed = false;

  for (let oi = 0; oi < ops.length; oi++) {
    const opRec = ops[oi];
    const { op, args, start, end } = opRec;

    if (op === 'q') { stack.push({ fontSize, charSpacing, wordSpacing, hScale, leading, font }); continue; }
    if (op === 'Q') {
      const s = stack.pop();
      if (s) ({ fontSize, charSpacing, wordSpacing, hScale, leading, font } = s);
      continue;
    }
    if (op === 'Tf') {
      if (typeof args[1] === 'number') fontSize = args[1];
      font = await resolveFont(args[0]);
      continue;
    }
    if (op === 'Tc') { if (typeof args[0] === 'number') charSpacing = args[0]; continue; }
    if (op === 'Tw') { if (typeof args[0] === 'number') wordSpacing = args[0]; continue; }
    if (op === 'Tz') { if (typeof args[0] === 'number') hScale = args[0] / 100; continue; }
    if (op === 'TL') { if (typeof args[0] === 'number') leading = args[0]; continue; }

    if (op !== 'Tj' && op !== 'TJ' && op !== "'" && op !== '"') continue;

    const touched = opsWithHits.has(oi);

    if (!touched) {
      // '"' still mutates text state for later operators.
      if (op === '"') {
        if (typeof args[0] === 'number') wordSpacing = args[0];
        if (typeof args[1] === 'number') charSpacing = args[1];
      }
      continue;
    }

    let seq;
    if (op === 'TJ') seq = isArray(args[0]) ? args[0] : [];
    else if (op === 'Tj' || op === "'") seq = [args[0]];
    else seq = [args[2]];

    const decoder = font ? font.decoder : null;
    const out = [];
    let pendingKern = 0;
    let currentBytes = [];

    const flushKern = () => {
      if (pendingKern !== 0) {
        const denom = fontSize * hScale;
        const n = Math.abs(denom) > 1e-12 ? (-pendingKern * 1000) / denom : 0;
        out.push(fmt(n));
        pendingKern = 0;
      }
    };
    const flushBytes = () => {
      if (currentBytes.length) {
        out.push('<' + hex(Uint8Array.from(currentBytes)) + '>');
        currentBytes = [];
      }
    };

    let elemIndex = 0;
    for (const el of seq) {
      if (typeof el === 'number') {
        // Original TJ kern number: keep verbatim as its own array item.
        flushBytes();
        flushKern();
        out.push(fmt(el));
        elemIndex++;
        continue;
      }
      if (!(el instanceof PDFString)) { elemIndex++; continue; }

      const codes = decoder
        ? decoder.splitCodes(el.bytes)
        : Array.from(el.bytes, (b, i) => ({ value: b, len: 1, offset: i }));

      let gi = 0;
      for (const c of codes) {
        const key = `${oi}:${elemIndex}:${gi}`;
        const decoded = decoder ? decoder.decodeCode(c.value) : { width: 0.5, code: c.value };
        const isSpace = c.len === 1 && c.value === 32;
        const tx = (decoded.width * fontSize + charSpacing + (isSpace ? wordSpacing : 0)) * hScale;

        if (hitKeys.has(key)) {
          flushBytes();
          pendingKern += tx;
          removed++;
        } else {
          flushKern();
          for (let k = 0; k < c.len; k++) currentBytes.push(el.bytes[c.offset + k]);
        }
        gi++;
      }
      elemIndex++;
    }
    flushBytes();
    flushKern();

    // Prefix for operators that also move the line or set spacing.
    let prefix = '';
    if (op === "'") prefix = 'T* ';
    else if (op === '"') {
      const tw = typeof args[0] === 'number' ? args[0] : 0;
      const tc = typeof args[1] === 'number' ? args[1] : 0;
      prefix = `${fmt(tw)} Tw ${fmt(tc)} Tc T* `;
      wordSpacing = tw;
      charSpacing = tc;
    }

    const replacement = prefix + '[' + out.join(' ') + '] TJ';
    slices.push({ start, end, bytes: new TextEncoder().encode('\n' + replacement + '\n') });
    changed = true;
    void leading;
  }

  if (!changed) return { changed: false, bytes: src, removed: 0, warnings };

  slices.sort((a, b) => a.start - b.start);
  const parts = [];
  let cursor = 0;
  for (const s of slices) {
    if (s.start < cursor) continue;
    parts.push(src.subarray(cursor, s.start));
    parts.push(s.bytes);
    cursor = s.end;
  }
  parts.push(src.subarray(cursor));
  return { changed: true, bytes: concat(...parts), removed, warnings };
}

/** Build the key of a glyph record as used by hit sets. */
export function keyOf(glyph) {
  return `${glyph.opIndex}:${glyph.elementIndex}:${glyph.glyphIndex}`;
}
