// Content-stream tokenizer that preserves byte offsets.
//
// The redactor needs to rewrite individual text-showing operators in place, so
// every operation records the exact byte range [start, end) it occupies in the
// decoded stream. Inline images are recognised as a single opaque operation
// carrying the image dictionary bytes, and never lexed as text.
//
// This module never mutates the buffer. Callers splice or rebuild.

import { Lexer } from '../core/lexer.js';
import { PDFDict, PDFName, PDFString, isDict, isName, isString } from '../core/objects.js';
import { LIMITS, LimitExceededError, ParseError } from '../limits.js';

const WS = new Set([0x00, 0x09, 0x0a, 0x0c, 0x0d, 0x20]);

function isWsByte(b) {
  return WS.has(b);
}

/** Advance past an inline image, returning the offset just after its closing EI. */
export function skipInlineImage(src, from) {
  // ID is followed by exactly one whitespace byte, then binary data.
  let p = from;
  // Find the ID keyword as a standalone token.
  while (p < src.length) {
    if (src[p] === 0x49 && src[p + 1] === 0x44) {
      const before = p === 0 ? 0x20 : src[p - 1];
      const after = p + 2 < src.length ? src[p + 2] : 0x20;
      if (isWsByte(before) && isWsByte(after)) { p += 2; break; }
    }
    p++;
  }
  if (p >= src.length) return src.length;
  // Exactly one whitespace byte separates ID from the data.
  if (p < src.length && isWsByte(src[p])) p++;

  // Scan for a whitespace-delimited 'EI'. Inline image bytes are allowed to
  // contain 'EI' as long as it is not delimited, so we require surrounding
  // whitespace and stop at the first candidate that also looks like the start
  // of the next operator or the end of the stream.
  while (p < src.length - 1) {
    if (src[p] === 0x45 && src[p + 1] === 0x49) {
      const before = p === 0 ? 0x20 : src[p - 1];
      const after = p + 2 < src.length ? src[p + 2] : 0x20;
      if (isWsByte(before) && isWsByte(after)) return p + 2;
    }
    p++;
  }
  return src.length;
}

/**
 * Tokenize a content stream.
 * Returns an array of operations:
 *   { op, args, start, end }          for normal operators
 *   { op: 'BI', args: [{dict, dataStart, dataEnd}], start, end } for inline images
 *
 * On malformed input the tokenizer advances one byte and continues, so a single
 * bad sequence never discards the rest of the page.
 */
export function parseContentStream(src) {
  const lex = new Lexer(src, 0, { maxNesting: LIMITS.maxNesting });
  const ops = [];
  let args = [];
  let opStart = -1;
  let guard = 0;
  const maxTokens = LIMITS.maxGlyphsPerPage * 4;

  while (true) {
    if (++guard > maxTokens) throw new LimitExceededError('Content stream exceeds token limit');
    const mark = lex.pos;
    let value;
    try {
      const r = lex.readObject();
      if (r.eof) break;
      value = r.value;
    } catch (err) {
      if (err instanceof LimitExceededError) throw err;
      // Skip one byte on unparseable input, always making progress.
      lex.pos = mark + 1;
      args = [];
      opStart = -1;
      continue;
    }

    if (value && typeof value === 'object' && !isDict(value) && !isString(value) &&
        !isName(value) && !Array.isArray(value) && typeof value.op === 'string') {
      const op = value.op;
      if (op === 'BI') {
        const start = mark;
        const dict = parseInlineImageDict(src, lex.pos);
        const end = skipInlineImage(src, lex.pos);
        // The redactor must overwrite the sample bytes in place, so the span of
        // the data between ID and EI is recorded alongside the dictionary.
        // EI is the two bytes immediately before `end`; trailing whitespace
        // between the last sample and EI is not part of the data.
        let dataEnd = Math.max(0, end - 2);
        while (dataEnd > start && isWsByte(src[dataEnd - 1])) dataEnd--;
        const idIdx = findIdKeyword(src, lex.pos);
        let dataStart = -1;
        if (idIdx >= 0) {
          dataStart = isWsByte(src[idIdx + 2]) ? idIdx + 3 : idIdx + 2;
        }
        ops.push({ op: 'BI', args: [dict, dataStart, dataEnd], start, end });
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

  if (args.length) {
    // Trailing operands with no operator: preserve them as an explicit entry so
    // serializers never silently drop bytes.
    ops.push({ op: '?', args, start: opStart, end: lex.pos });
  }
  return ops;
}

/**
 * Parse the dictionary portion of an inline image into a PDFDict.
 * Inline image dicts use bare names as keys (/W 4 /H 2) and values may be
 * numbers, names, arrays, or dictionaries — so we read key, then value.
 */
function parseInlineImageDict(src, from) {
  const dict = new PDFDict();
  const idIdx = findIdKeyword(src, from);
  if (idIdx < 0) return dict;
  const lx = new Lexer(src.subarray(0, idIdx), from);
  const KEYS = new Set(['W', 'H', 'BPC', 'CS', 'F', 'DP', 'IM', 'Decode', 'D', 'I', 'Intent', 'Width', 'Height', 'BitsPerComponent', 'ColorSpace', 'Filter', 'DecodeParms', 'ImageMask', 'Mask', 'Interpolate']);
  try {
    while (true) {
      const before = lx.pos;
      const k = lx.readObject();
      if (k.eof || lx.pos === before) break;
      if (!isName(k.value)) continue;              // stray value with no key: skip
      const v = lx.readObject();
      if (v.eof) break;
      if (KEYS.has(k.value.name)) dict.set(k.value.name, v.value);
    }
  } catch {
    // A malformed inline-image dictionary is not fatal; the image is skipped.
  }
  return dict;
}

function findIdKeyword(src, from) {
  for (let p = from; p < src.length - 1; p++) {
    if (src[p] === 0x49 && src[p + 1] === 0x44) {
      const before = p === 0 ? 0x20 : src[p - 1];
      const after = p + 2 < src.length ? src[p + 2] : 0x20;
      if (isWsByte(before) && isWsByte(after)) return p;
    }
  }
  return -1;
}

/** Text of a PDFString operand using latin1 (one byte per char). */
export function stringBytes(v) {
  if (v instanceof PDFString) return v.bytes;
  if (typeof v === 'string') return new TextEncoder().encode(v);
  return null;
}

/** Serialize an operation's arguments and operator back to bytes. */
export function serializeOp(op, args, writer) {
  for (const a of args) writer(a);
  writer(op);
}

export { ParseError };
