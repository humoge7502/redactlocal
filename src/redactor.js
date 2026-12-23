// Redaction core.
//
// The critical property: redaction must REMOVE text, not cover it. For every run
// that intersects a redaction region we rewrite the text-showing operator so the
// glyphs are no longer drawn, substituting an equal-advance kern adjustment so
// downstream glyphs on the same line keep their original positions. A filled
// rectangle is then drawn so the result looks redacted.

import { PDFDict, PDFName, PDFRef, PDFString, isDict, isStream, isArray } from './pdf-objects.js';
import { parseContentStream } from './content-parser.js';
import { getPageContent } from './glyph-extractor.js';
import { getMetrics } from './fonts.js';
import { rectsIntersect } from './text-state.js';
import { encodeValue, serializeValue } from './pdf-writer.js';

/**
 * @param {object} doc      PDFDocument
 * @param {object} page     page entry from doc.getPages()
 * @param {Array}  regions  [{x,y,w,h}] in page/user space
 * @param {object} opts     { fill: [r,g,b], drawBoxes: bool }
 * @returns {{ content: Uint8Array, removed: number }}
 */
export async function redactPage(doc, page, regions, opts = {}) {
  const fill = opts.fill || [0, 0, 0];
  const drawBoxes = opts.drawBoxes !== false;
  const src = await getPageContent(doc, page);
  const ops = parseContentStream(src);

  // Track text state so we can compute advance and know which font is active.
  const resources = doc.resolve(page.Resources);
  const fontCache = new Map();
  const resolveFont = (name) => {
    if (!isDict(resources)) return null;
    const fonts = doc.resolve(resources.get('Font'));
    if (!isDict(fonts)) return null;
    const key = name && name.name ? name.name : String(name);
    if (fontCache.has(key)) return fontCache.get(key);
    const dict = doc.resolve(fonts.get(key));
    const metrics = isDict(dict) ? getMetrics(doc, dict) : null;
    const entry = { dict, metrics };
    fontCache.set(key, entry);
    return entry;
  };

  let ctm = [1, 0, 0, 1, 0, 0];
  const ctmStack = [];
  let fontSize = 12;
  let charSpacing = 0;
  let wordSpacing = 0;
  let hScale = 1;
  let font = null;
  let tm = [1, 0, 0, 1, 0, 0];

  // Collect replacement splices: {start, end, bytes}
  const splices = [];
  let removedChars = 0;

  const charAdvance = (code) => {
    const wEm = font && font.metrics ? font.metrics.widthOf(code) : 0.5;
    return ((wEm * fontSize) + charSpacing + (code === 32 ? wordSpacing : 0)) * hScale;
  };

  // Advance contributed by a PDFString, summed over its bytes.
  const stringAdvance = (strObj) => {
    if (!(strObj instanceof PDFString)) return 0;
    let total = 0;
    for (const b of strObj.bytes) total += charAdvance(b);
    return total;
  };

  // Is this glyph drawn inside a redaction region? Uses device space.
  const visibleInRegion = () => {
    // Device position of the current text-space origin.
    const origin = applyMatrix(ctm, applyMatrix(tm, [0, 0]));
    const xScale = Math.hypot(tm[0], tm[1]) * Math.hypot(ctm[0], ctm[1]) || 1;
    const yScale = Math.hypot(tm[2], tm[3]) * Math.hypot(ctm[2], ctm[3]) || 1;
    return { x: origin[0], y: origin[1], h: Math.abs(fontSize) * yScale, sx: xScale };
  };

  for (let i = 0; i < ops.length; i++) {
    const { op, args, start, end } = ops[i];

    switch (op) {
      case 'q': ctmStack.push(ctm.slice()); break;
      case 'Q': ctm = ctmStack.pop() || [1, 0, 0, 1, 0, 0]; break;
      case 'cm':
        if (args.length >= 6 && args.every((a) => typeof a === 'number')) {
          ctm = multiplyMatrix(ctm, args.slice(0, 6));
        }
        break;
      case 'BT': tm = [1, 0, 0, 1, 0, 0]; break;
      case 'Tf':
        if (typeof args[1] === 'number') fontSize = args[1];
        font = resolveFont(args[0]);
        break;
      case 'Tc': if (typeof args[0] === 'number') charSpacing = args[0]; break;
      case 'Tw': if (typeof args[0] === 'number') wordSpacing = args[0]; break;
      case 'Tz': if (typeof args[0] === 'number') hScale = args[0] / 100; break;
      case 'Tm':
        if (args.length >= 6 && args.every((a) => typeof a === 'number')) tm = args.slice(0, 6);
        break;
      case 'Td':
      case 'TD':
        if (args.length >= 2 && typeof args[0] === 'number' && typeof args[1] === 'number') {
          tm = multiplyMatrix(tm, [1, 0, 0, 1, args[0], args[1]]);
        }
        break;
      case 'Tj':
      case 'TJ':
      case "'":
      case '"': {
        // Walk operands strictly in order. TJ arrays interleave strings with
        // numeric kern adjustments; ignoring the numbers shifts every later
        // glyph and redacts the wrong words, so they are applied here too.
        let seq;
        if (op === 'TJ') seq = isArray(args[0]) ? args[0] : [];
        else if (op === 'Tj' || op === "'") seq = [args[0]];
        else seq = [args[2]]; // '"' operands are: wordSpacing charSpacing string

        const segments = [];      // ordered {type:'glyphs'|'kern'}
        let anyRedacted = false;
        let pendingKern = 0;
        let pendingGlyphs = [];

        const flushGlyphs = () => {
          if (pendingGlyphs.length) {
            segments.push({ type: 'glyphs', bytes: Uint8Array.from(pendingGlyphs) });
            pendingGlyphs = [];
          }
        };
        const flushKern = () => {
          if (pendingKern !== 0) { segments.push({ type: 'kern', em: pendingKern }); pendingKern = 0; }
        };

        const seqOperands = new Set();
        if (op === 'TJ') seqOperands.add(args[0]);
        else if (op === 'Tj' || op === "'") seqOperands.add(args[0]);
        else seqOperands.add(args[2]);
        const argStart = findOperandStart(src, start);

        for (const el of seq) {
          if (typeof el === 'number') {
            // Kern operand: thousandths of an em, positive moves left.
            const adj = (-el / 1000) * fontSize * hScale;
            flushGlyphs();
            pendingKern += adj;
            tm = multiplyMatrix(tm, [1, 0, 0, 1, adj, 0]);
            continue;
          }
          if (!(el instanceof PDFString)) continue;

          for (const code of el.bytes) {
            const pos = visibleInRegion();
            const adv = charAdvance(code);
            const box = { x: pos.x, y: pos.y - pos.h * 0.25, w: adv * pos.sx, h: pos.h };
            const hit = regions.some((r) => rectsIntersect(r, box));
            if (hit) {
              anyRedacted = true;
              removedChars++;
              flushGlyphs();
              pendingKern += adv;
            } else {
              flushKern();
              pendingGlyphs.push(code);
            }
            tm = multiplyMatrix(tm, [1, 0, 0, 1, adv, 0]);
          }
        }

        if (anyRedacted) {
          flushGlyphs();
          flushKern();
          // Replace the operator itself; flush any prefix operands for "'" and '"'
          // that precede the string, since those operators also move the text line.
          const replaced = buildReplacement(segments, op, args, src, start, argStart);
          if (replaced) splices.push({ start, end, bytes: replaced });
        }
        break;
      }
      default: break;
    }
  }

  // Apply splices from the end so offsets stay valid.
  let out = spliceBuffer(src, splices);

  // Append the visible black boxes at the end of the content stream.
  if (drawBoxes && regions.length) {
    out = concatBytes(out, encodeValue({ op: 'q' }));
    out = concatBytes(out, encodeValue({ op: '\n' }));
    const draw = regions.map((r) =>
      `q ${fmt(fill[0])} ${fmt(fill[1])} ${fmt(fill[2])} rg ` +
      `${fmt(r.x)} ${fmt(r.y)} ${fmt(r.w)} ${fmt(r.h)} re f Q\n`
    ).join('');
    out = concatBytes(out, new TextEncoder().encode(draw));
  }

  return { content: out, removed: removedChars };
}

function buildReplacement(segments, op, args, src, start, argStart) {
  const enc = new TextEncoder();
  const pieces = [];
  // "'" and '"' first set the line (T* semantics) and spacing before showing text.
  if (op === "'" || op === '"') {
    // Re-emit the line move and any spacing operands that precede the string.
    if (op === '"') {
      const ws = typeof args[0] === 'number' ? args[0] : 0;
      const cs = typeof args[1] === 'number' ? args[1] : 0;
      pieces.push(`${fmt(ws)} Tw ${fmt(cs)} Tc T*`);
    } else {
      pieces.push('T*');
    }
  }
  for (const seg of segments) {
    if (seg.type === 'kern') pieces.push(`[${fmtKern(seg.em)}] TJ`);
    else if (seg.bytes.length) pieces.push(`<${toHex(seg.bytes)}> Tj`);
  }
  if (!pieces.length) pieces.push('[0] TJ');
  return enc.encode('\n' + pieces.join('\n') + '\n');
}

// Byte offset of the first operand in the operator's token span (kept for
// callers that need to split prefix operands from a string operand).
function findOperandStart(src, opStart) {
  return opStart;
}

// Kern operand is in thousandths of an em, negative to advance rightward.
function fmtKern(advanceEm) {
  return fmt(-advanceEm * 1000);
}

function toHex(bytes) {
  let s = '';
  for (const b of bytes) s += b.toString(16).padStart(2, '0');
  return s;
}

function fmt(n) {
  if (!Number.isFinite(n)) return '0';
  if (Number.isInteger(n)) return String(n);
  return n.toFixed(4).replace(/0+$/, '').replace(/\.$/, '');
}

function applyMatrix(m, [x, y]) {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}

function multiplyMatrix(m1, m2) {
  const [a1, b1, c1, d1, e1, f1] = m1;
  const [a2, b2, c2, d2, e2, f2] = m2;
  return [
    a1 * a2 + b1 * c2, a1 * b2 + b1 * d2,
    c1 * a2 + d1 * c2, c1 * b2 + d1 * d2,
    e1 * a2 + f1 * c2 + e2, e1 * b2 + f1 * d2 + f2,
  ];
}

function spliceBuffer(src, splices) {
  if (!splices.length) return src;
  const sorted = splices.slice().sort((a, b) => a.start - b.start);
  const chunks = [];
  let cursor = 0;
  for (const s of sorted) {
    if (s.start < cursor) continue; // overlapping splice; skip
    chunks.push(src.subarray(cursor, s.start));
    chunks.push(s.bytes);
    cursor = s.end;
  }
  chunks.push(src.subarray(cursor));
  return concatBytes(...chunks);
}

export function concatBytes(...arrays) {
  let total = 0;
  for (const a of arrays) total += a.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const a of arrays) { out.set(a, off); off += a.length; }
  return out;
}
