// Build a small, valid PDF from scratch. Used for tests and for the demo
// document the app shows on first load.

import { PDFDict, PDFName, PDFRef, PDFString, PDFStream } from './pdf-objects.js';
import { encodeValue, serializeIndirectObject } from './pdf-writer.js';

/** Escape a string for a PDF literal, returning latin1 bytes. */
export function lit(str) {
  const out = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i++) out[i] = str.charCodeAt(i) & 0xff;
  return new PDFString(out);
}

/**
 * Minimal PDF writer: takes objects keyed by number and a catalog ref.
 * objects: Map<number, value>
 */
export function writePDF(objects, { rootNum, infoNum = null }) {
  const chunks = [];
  const enc = new TextEncoder();
  chunks.push(enc.encode('%PDF-1.7\n%\xE2\xE3\xCF\xD3\n'));

  const offsets = new Map();
  const nums = [...objects.keys()].sort((a, b) => a - b);
  let pos = chunks[0].length;

  for (const num of nums) {
    const value = objects.get(num);
    const head = enc.encode(`${num} 0 obj\n`);
    const body = serializeIndirectObject(value);
    const tail = enc.encode('\nendobj\n');
    offsets.set(num, pos);
    chunks.push(head, body, tail);
    pos += head.length + body.length + tail.length;
  }

  const xrefPos = pos;
  // Object numbers are sparse: dropped object streams and expanded ObjStm
  // entries leave gaps. The xref table must still cover 0..maxNum in order,
  // with free entries for absent numbers, or every object after the first gap
  // resolves to the wrong offset and the file is unreadable.
  const maxNum = nums.length ? nums[nums.length - 1] : 0;
  const pad10 = (n) => String(n).padStart(10, '0');
  let xref = `xref\n0 ${maxNum + 1}\n0000000000 65535 f \n`;
  for (let n = 1; n <= maxNum; n++) {
    if (offsets.has(n)) xref += `${pad10(offsets.get(n))} 00000 n \n`;
    else xref += `0000000000 65535 f \n`;
  }
  const trailer = `trailer\n<< /Size ${maxNum + 1} /Root ${rootNum} 0 R` +
    (infoNum ? ` /Info ${infoNum} 0 R` : '') + ` >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  chunks.push(enc.encode(xref), enc.encode(trailer));

  return concat(chunks);
}

function concat(arrays) {
  let total = 0;
  for (const a of arrays) total += a.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const a of arrays) { out.set(a, off); off += a.length; }
  return out;
}

/** Create a one-or-more-page document from an array of content-stream strings. */
export function buildSimplePDF(pageContents, { mediaBox = [0, 0, 612, 792] } = {}) {
  const objects = new Map();
  const pageNums = [];
  const contentNums = [];
  let next = 3;

  const fontNum = 1;
  objects.set(fontNum, new PDFDict(new Map([
    ['Type', new PDFName('Font')],
    ['Subtype', new PDFName('Type1')],
    ['BaseFont', new PDFName('Helvetica')],
    ['Encoding', new PDFName('WinAnsiEncoding')],
  ])));

  const pagesNum = 2;
  pageNums.push(...[]);

  for (const content of pageContents) {
    const cNum = next++;
    const pNum = next++;
    contentNums.push(cNum);
    pageNums.push(pNum);
    const bytes = new TextEncoder().encode(content);
    objects.set(cNum, new PDFStream(new PDFDict(new Map([
      ['Length', bytes.length],
    ])), bytes));
    objects.set(pNum, new PDFDict(new Map([
      ['Type', new PDFName('Page')],
      ['Parent', new PDFRef(pagesNum, 0)],
      ['MediaBox', mediaBox],
      ['Contents', new PDFRef(cNum, 0)],
      ['Resources', new PDFDict(new Map([
        ['Font', new PDFDict(new Map([['F1', new PDFRef(fontNum, 0)]]))],
      ]))],
    ])));
  }

  objects.set(pagesNum, new PDFDict(new Map([
    ['Type', new PDFName('Pages')],
    ['Kids', pageNums.map((n) => new PDFRef(n, 0))],
    ['Count', pageNums.length],
    ['MediaBox', mediaBox],
  ])));

  const catalogNum = next++;
  objects.set(catalogNum, new PDFDict(new Map([
    ['Type', new PDFName('Catalog')],
    ['Pages', new PDFRef(pagesNum, 0)],
  ])));

  return { bytes: writePDF(objects, { rootNum: catalogNum }), objects };
}
