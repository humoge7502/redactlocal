// Content-stream tokenizer. Emits operators with their operands, plus inline images.

import { PDFName, PDFString, PDFDict } from './pdf-objects.js';
import { Lexer, isNumeric } from './pdf-lexer.js';

/**
 * Tokenize a content stream into an array of operations.
 * Each entry: { op, args, start, end } where start/end are byte offsets into src,
 * so callers can splice the stream without re-serializing untouched regions.
 */
export function parseContentStream(src) {
  const lex = new Lexer(src, 0);
  const ops = [];
  let args = [];
  let opStart = -1;

  while (true) {
    const mark = lex.pos;
    let value;
    try {
      const r = lex.readObject();
      if (r.eof) break;
      value = r.value;
    } catch {
      // Unparseable byte — skip it and continue rather than aborting the page.
      lex.pos = mark + 1;
      continue;
    }

    // A bare keyword is an operator.
    if (value && typeof value === 'object' && !Array.isArray(value) && 'op' in value) {
      const op = value.op;
      if (op === 'BI') {
        // Inline image: skip through EI, which terminates the image data.
        const start = mark;
        const end = skipInlineImage(src, lex.pos);
        ops.push({ op: 'BI', args: [], start, end });
        lex.pos = end;
        args = [];
        opStart = -1;
        continue;
      }
      const start = opStart >= 0 ? opStart : mark;
      ops.push({ op, args, start, end: lex.pos });
      args = [];
      opStart = -1;
      continue;
    }

    if (opStart < 0) opStart = mark;
    args.push(value);
  }
  return ops;
}

/** Advance past an inline image, returning the offset just after its closing EI. */
function skipInlineImage(src, from) {
  // Find the ID keyword, then scan for a whitespace-delimited EI.
  let p = from;
  const idIdx = findKeyword(src, 'ID', p);
  if (idIdx < 0) return src.length;
  p = idIdx + 2;
  // Exactly one whitespace byte separates ID from the data.
  if (p < src.length) p++;
  while (p < src.length - 1) {
    if (src[p] === 0x45 && src[p + 1] === 0x49) { // 'E' 'I'
      const before = p === 0 ? 0x20 : src[p - 1];
      const after = p + 2 < src.length ? src[p + 2] : 0x20;
      const isWsByte = (b) => b === 0x20 || b === 0x0a || b === 0x0d || b === 0x09 || b === 0x00 || b === 0x0c;
      if (isWsByte(before) && isWsByte(after)) return p + 2;
    }
    p++;
  }
  return src.length;
}

function findKeyword(src, kw, from) {
  const c0 = kw.charCodeAt(0), c1 = kw.charCodeAt(1);
  for (let i = from; i < src.length - 1; i++) {
    if (src[i] === c0 && src[i + 1] === c1) return i;
  }
  return -1;
}

/** Convenience: decode a PDFString operand to latin1 text. */
export function stringToText(v) {
  if (!(v instanceof PDFString)) return null;
  return new TextDecoder('latin1').decode(v.bytes);
}

/** Resolve operands that may be numbers-as-op-objects. */
export function numArg(v, dflt = 0) {
  return typeof v === 'number' ? v : dflt;
}
