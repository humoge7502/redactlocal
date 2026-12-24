// Core PDF serializer over the new object model.
//
// Writes a fresh, single-revision file: one classic xref table, a trailer
// carrying only /Size and /Root (plus /Info when explicitly kept), no /Prev,
// no /Encrypt, no object streams and no xref streams. Every surviving stream
// is re-encoded with its decoded payload and a clean filter chain (or Flate).
// Nothing from the original file's byte layout is reused, which is what makes
// the output history-free.

import { PDFName, PDFRef, PDFString, PDFDict, PDFStream } from './objects.js';

const ENC = new TextEncoder();

function fmt(n) {
  if (!Number.isFinite(n)) return '0';
  if (Number.isInteger(n)) return String(n);
  const r = Math.round(n * 1e6) / 1e6;
  if (Object.is(r, -0)) return '0';
  if (Number.isInteger(r)) return String(r);
  return r.toFixed(6).replace(/0+$/, '').replace(/\.$/, '');
}

export function serializeName(name) {
  let out = '/';
  for (let i = 0; i < name.length; i++) {
    const c = name.charCodeAt(i);
    if (c < 0x21 || c > 0x7e || c === 0x23 || c === 0x2f || c === 0x28 || c === 0x29 ||
        c === 0x3c || c === 0x3e || c === 0x5b || c === 0x5d || c === 0x7b || c === 0x7d || c === 0x25) {
      out += '#' + (c & 0xff).toString(16).padStart(2, '0');
    } else out += name[i];
  }
  return out;
}

export function serializeStringBytes(bytes) {
  let out = '(';
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    if (b === 0x28 || b === 0x29 || b === 0x5c) out += '\\' + String.fromCharCode(b);
    else if (b === 0x0a) out += '\\n';
    else if (b === 0x0d) out += '\\r';
    else if (b === 0x09) out += '\\t';
    else out += String.fromCharCode(b);
  }
  return out + ')';
}

export function serializeValue(v) {
  if (v === null || v === undefined) return 'null';
  if (v instanceof PDFName) return serializeName(v.name);
  if (v instanceof PDFRef) return `${v.num} ${v.gen} R`;
  if (v instanceof PDFString) return serializeStringBytes(v.bytes);
  if (v instanceof PDFDict) {
    let s = '<<';
    for (const [k, val] of v.entries()) s += serializeName(k) + ' ' + serializeValue(val) + ' ';
    return s + '>>';
  }
  if (Array.isArray(v)) return '[' + v.map(serializeValue).join(' ') + ']';
  if (typeof v === 'number') return fmt(v);
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  return 'null';
}

export function encodeValue(v) {
  return ENC.encode(serializeValue(v));
}

/** Serialize one indirect object into its full `N G obj ... endobj` bytes. */
export function serializeIndirectObject(num, gen, value) {
  const head = ENC.encode(`${num} ${gen} obj\n`);
  let body;
  if (value instanceof PDFStream) {
    const dict = value.dict.clone();
    dict.set('Length', value.raw.length);
    body = ENC.encode(serializeValue(dict) + '\nstream\n');
    const tail = ENC.encode('\nendstream');
    const out = new Uint8Array(head.length + body.length + value.raw.length + tail.length + 8);
    let off = 0;
    out.set(head, off); off += head.length;
    out.set(body, off); off += body.length;
    out.set(value.raw, off); off += value.raw.length;
    out.set(tail, off); off += tail.length;
    out.set(ENC.encode('\nendobj\n'), off);
    return out;
  }
  const content = ENC.encode(serializeValue(value));
  const tail = ENC.encode('\nendobj\n');
  const out = new Uint8Array(head.length + content.length + tail.length);
  out.set(head, 0);
  out.set(content, head.length);
  out.set(tail, head.length + content.length);
  return out;
}

function concatAll(parts) {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}

/**
 * Write a complete PDF from an object map.
 *   objects: Map<number, {gen?: number, value: any}>
 *   rootNum: catalog object number
 *   infoNum: optional /Info object number
 * Produces a single classic xref table covering 0..maxNum with free entries
 * for gaps (objects are never renumbered; gaps are legal).
 */
export function writePDF(objects, { rootNum, infoNum = null, maxNum = null } = {}) {
  if (!objects.has(rootNum)) throw new Error('writePDF: catalog object missing');
  const nums = [...objects.keys()].filter((n) => Number.isInteger(n) && n > 0).sort((a, b) => a - b);
  const top = Math.max(maxNum ?? 0, ...nums, rootNum);

  const parts = [];
  parts.push(ENC.encode('%PDF-1.7\n'));
  // Binary comment line marks the file as containing binary data.
  parts.push(new Uint8Array([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));

  let offset = parts[0].length + 6;
  const offsets = new Map();
  for (const num of nums) {
    const entry = objects.get(num);
    const gen = typeof entry.gen === 'number' ? entry.gen : 0;
    const bytes = serializeIndirectObject(num, gen, entry.value);
    offsets.set(num, offset);
    parts.push(bytes);
    offset += bytes.length;
  }

  const xrefPos = offset;
  const pad = (n) => String(n).padStart(10, '0');
  let xref = `xref\n0 ${top + 1}\n0000000000 65535 f \n`;
  for (let n = 1; n <= top; n++) {
    if (offsets.has(n)) xref += `${pad(offsets.get(n))} 00000 n \n`;
    else xref += `0000000000 65535 f \n`;
  }
  const trailer = `trailer\n<< /Size ${top + 1} /Root ${rootNum} 0 R` +
    (infoNum ? ` /Info ${infoNum} 0 R` : '') + ` >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  parts.push(ENC.encode(xref));
  parts.push(ENC.encode(trailer));
  return concatAll(parts);
}
