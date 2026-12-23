// PDF serializer: turns the object graph back into a byte-valid PDF file.

import { PDFName, PDFRef, PDFString, PDFDict, PDFStream } from './pdf-objects.js';

const encoder = new TextEncoder();

function fmt(n) {
  if (Number.isInteger(n)) return String(n);
  let s = n.toFixed(6);
  s = s.replace(/0+$/, '').replace(/\.$/, '');
  if (s === '-0') s = '0';
  return s;
}

/** Serialize a name, escaping bytes that are delimiters/whitespace/#. */
export function serializeName(name) {
  let out = '/';
  for (const ch of name) {
    const c = ch.charCodeAt(0);
    if (c < 0x21 || c > 0x7e || c === 0x23 || c === 0x2f || c === 0x28 || c === 0x29 ||
        c === 0x3c || c === 0x3e || c === 0x5b || c === 0x5d || c === 0x7b || c === 0x7d || c === 0x25) {
      out += '#' + c.toString(16).padStart(2, '0');
    } else out += ch;
  }
  return out;
}

export function serializeStringBytes(bytes) {
  let out = '(';
  for (const b of bytes) {
    if (b === 0x28 || b === 0x29 || b === 0x5c) out += '\\' + String.fromCharCode(b);
    else if (b === 0x0a) out += '\\n';
    else if (b === 0x0d) out += '\\r';
    else if (b === 0x09) out += '\\t';
    else out += String.fromCharCode(b);
  }
  return out + ')';
}

/** Serialize any PDF value (dictionary, array, primitive, indirect reference). */
export function serializeValue(v) {
  if (v === null || v === undefined) return 'null';
  if (v instanceof PDFName) return serializeName(v.name);
  if (v instanceof PDFRef) return `${v.num} ${v.gen} R`;
  if (v instanceof PDFString) return serializeStringBytes(v.bytes);
  if (v instanceof PDFDict) {
    let s = '<<';
    for (const [k, val] of v.entries()) {
      s += serializeName(k) + ' ' + serializeValue(val) + ' ';
    }
    return s + '>>';
  }
  if (Array.isArray(v)) return '[' + v.map(serializeValue).join(' ') + ']';
  if (typeof v === 'number') return fmt(v);
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v === 'object' && 'op' in v) return String(v.op);
  return 'null';
}

/** Encode a value to bytes. */
export function encodeValue(v) {
  return encoder.encode(serializeValue(v));
}

/**
 * Serialize one indirect object body. Returns bytes. For streams, raw bytes are
 * written after "stream\n" with a computed Length written into the dict copy.
 */
export function serializeIndirectObject(obj) {
  if (obj instanceof PDFStream) {
    const dict = obj.dict.clone();
    dict.set('Length', obj.raw.length);
    const head = encoder.encode(serializeValue(dict) + '\nstream\n');
    const tail = encoder.encode('\nendstream');
    const out = new Uint8Array(head.length + obj.raw.length + tail.length);
    out.set(head, 0);
    out.set(obj.raw, head.length);
    out.set(tail, head.length + obj.raw.length);
    return out;
  }
  return encodeValue(obj);
}
