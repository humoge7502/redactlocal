// Glyph-level text extraction with positions. This is what makes redaction
// geometric: we need the exact quad each glyph occupies, not just the string.

import { PDFName, PDFString, PDFDict, isName, isDict, isArray, isStream } from './pdf-objects.js';
import { parseContentStream } from './content-parser.js';
import { getMetrics } from './fonts.js';
import { IDENTITY, multiply, TextState, apply } from './text-state.js';
import { decodeStream } from './pdf-filters.js';

/**
 * Walk a page's content streams and produce positioned text runs.
 * Returns [{ text, chars: [{ch, x, y, w, h, code}], matrix, fontSize }]
 */
export async function extractPositionedText(doc, page) {
  const contents = await getPageContent(doc, page);
  const ops = parseContentStream(contents);
  const resources = doc.resolve(page.Resources);
  const fontCache = new Map();

  let ctm = IDENTITY;
  const ctmStack = [];
  let ts = new TextState();
  const tsStack = [];
  let tm = IDENTITY;
  let tlm = IDENTITY;

  const runs = [];
  let current = null;

  const resolveFont = (name) => {
    if (!isDict(resources)) return null;
    const fonts = doc.resolve(resources.get('Font'));
    if (!isDict(fonts)) return null;
    const key = isName(name) ? name.name : String(name);
    if (fontCache.has(key)) return fontCache.get(key);
    const fontDict = doc.resolve(fonts.get(key));
    const m = getMetrics(doc, fontDict);
    const entry = { dict: fontDict, metrics: m };
    fontCache.set(key, entry);
    return entry;
  };

  const breakRun = () => { if (current) { runs.push(current); current = null; } };

  const drawString = (strObj) => {
    if (!(strObj instanceof PDFString)) return;
    const font = ts.font;
    const metrics = font ? font.metrics : null;
    const bytes = strObj.bytes;
    const fontSize = ts.fontSize;
    const isVertical = false;

    if (!current) {
      current = { text: '', chars: [], matrix: tm, fontSize, font };
    }

    for (let i = 0; i < bytes.length; i++) {
      const code = bytes[i];
      const ch = String.fromCharCode(code);
      const widthEm = metrics ? metrics.widthOf(code) : 0.5;
      const advance = ((widthEm * fontSize) + ts.charSpacing +
        (code === 32 ? ts.wordSpacing : 0)) * ts.horizontalScale;

      // Glyph origin in text space, then through text matrix and CTM.
      const originText = apply(tm, [0, 0]);
      const origin = apply(ctm, originText);
      // Approximate glyph box: advance wide, font-size tall, in device space.
      const xScale = Math.hypot(tm[0], tm[1]) * Math.hypot(ctm[0], ctm[1]) || 1;
      const yScale = Math.hypot(tm[2], tm[3]) * Math.hypot(ctm[2], ctm[3]) || 1;
      const w = Math.abs(advance) * xScale;
      const h = Math.abs(fontSize) * yScale;

      current.chars.push({
        ch, code, x: origin[0], y: origin[1],
        w, h, fontSize: Math.abs(fontSize),
        matrix: tm.slice(), ctm: ctm.slice(),
      });
      current.text += ch;

      // Advance the text matrix (horizontal writing mode).
      tm = multiply(tm, [1, 0, 0, 1, advance, 0]);
    }
  };

  for (let i = 0; i < ops.length; i++) {
    const { op, args } = ops[i];
    switch (op) {
      case 'q': ctmStack.push(ctm); tsStack.push(ts.clone()); break;
      case 'Q':
        ctm = ctmStack.pop() || IDENTITY;
        ts = tsStack.pop() || new TextState();
        break;
      case 'cm':
        if (args.length >= 6) ctm = multiply(ctm, args.slice(0, 6).map((a) => typeof a === 'number' ? a : 0));
        break;
      case 'BT':
        tm = IDENTITY; tlm = IDENTITY;
        break;
      case 'ET':
        breakRun();
        break;
      case 'Tf': {
        const sizeVal = args[1];
        if (typeof sizeVal === 'number') ts.fontSize = sizeVal;
        const f = resolveFont(args[0]);
        ts.font = f; ts.fontRef = args[0];
        break;
      }
      case 'Tc': if (typeof args[0] === 'number') ts.charSpacing = args[0]; break;
      case 'Tw': if (typeof args[0] === 'number') ts.wordSpacing = args[0]; break;
      case 'Tz': if (typeof args[0] === 'number') ts.horizontalScale = args[0] / 100; break;
      case 'TL': if (typeof args[0] === 'number') ts.leading = args[0]; break;
      case 'Ts': if (typeof args[0] === 'number') ts.rise = args[0]; break;
      case 'Tr': if (typeof args[0] === 'number') ts.renderMode = args[0]; break;
      case 'Td': {
        if (args.length >= 2 && typeof args[0] === 'number' && typeof args[1] === 'number') {
          tlm = multiply(tlm, [1, 0, 0, 1, args[0], args[1]]);
          tm = tlm.slice();
          breakRun();
        }
        break;
      }
      case 'TD': {
        if (args.length >= 2 && typeof args[0] === 'number' && typeof args[1] === 'number') {
          ts.leading = -args[1];
          tlm = multiply(tlm, [1, 0, 0, 1, args[0], args[1]]);
          tm = tlm.slice();
          breakRun();
        }
        break;
      }
      case 'Tm': {
        if (args.length >= 6 && args.every((a) => typeof a === 'number')) {
          tlm = args.slice(0, 6);
          tm = tlm.slice();
          breakRun();
        }
        break;
      }
      case 'T*': {
        tlm = multiply(tlm, [1, 0, 0, 1, 0, -ts.leading]);
        tm = tlm.slice();
        breakRun();
        break;
      }
      case 'Tj':
        drawString(args[0]);
        break;
      case "'": {
        tlm = multiply(tlm, [1, 0, 0, 1, 0, -ts.leading]);
        tm = tlm.slice();
        breakRun();
        drawString(args[0]);
        break;
      }
      case '"': {
        if (typeof args[0] === 'number') ts.wordSpacing = args[0];
        if (typeof args[1] === 'number') ts.charSpacing = args[1];
        tlm = multiply(tlm, [1, 0, 0, 1, 0, -ts.leading]);
        tm = tlm.slice();
        breakRun();
        drawString(args[2]);
        break;
      }
      case 'TJ': {
        const arr = args[0];
        if (isArray(arr)) {
          for (const el of arr) {
            if (el instanceof PDFString) drawString(el);
            else if (typeof el === 'number') {
              // Kerning adjustment in thousandths of an em.
              const adj = (-el / 1000) * ts.fontSize * ts.horizontalScale;
              tm = multiply(tm, [1, 0, 0, 1, adj, 0]);
            }
          }
        }
        break;
      }
      default: break;
    }
  }
  breakRun();
  return runs;
}

/** Concatenate a page's content streams into one decoded buffer (async: streams may be compressed). */
export async function getPageContent(doc, page) {
  const c = page.dict.get('Contents');
  const resolved = doc.resolve(c);
  const parts = [];
  if (isStream(resolved)) parts.push(resolved);
  else if (isArray(resolved)) {
    for (const item of resolved) {
      const s = doc.resolve(item);
      if (isStream(s)) parts.push(s);
    }
  }
  return joinStreams(doc, parts);
}

async function joinStreams(doc, streams) {
  const decoded = [];
  let total = 0;
  for (const s of streams) {
    let bytes;
    try { bytes = await decodeStream(s, (v) => doc.resolve(v)); }
    catch { bytes = s.raw; }
    decoded.push(bytes);
    total += bytes.length + 1;
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const bytes of decoded) {
    out.set(bytes, off);
    off += bytes.length;
    out[off++] = 0x0a; // newline between streams so operators never fuse
  }
  return out.subarray(0, off);
}
