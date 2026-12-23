// Font metric extraction. Widths are needed to position redaction rectangles over
// the glyphs actually drawn, so a "black box" lands on the right words.

import { PDFName, PDFDict, isName, isDict, isRef } from './pdf-objects.js';

const DEFAULT_WIDTH = 0.5; // fallback advance in em units

export class FontMetrics {
  constructor(dict, doc) {
    this.dict = dict || new PDFDict();
    this.doc = doc;
    this.firstChar = 0;
    this.widths = null;       // simple fonts: array of per-code widths in em
    this.cidWidths = new Map(); // CID fonts: code -> width in em
    this.defaultWidth = DEFAULT_WIDTH;
    this.isCID = false;
    this.parse();
  }

  res(doc, v) { return doc ? doc.resolve(v) : v; }

  parse() {
    const d = this.dict;
    if (!isDict(d)) return;
    const subtype = d.get('Subtype');
    const st = isName(subtype) ? subtype.name : '';
    this.isCID = st === 'Type0';

    const dw = this.res(this.doc, d.get('DW'));
    if (typeof dw === 'number') this.defaultWidth = dw / 1000;

    const descendants = this.res(this.doc, d.get('DescendantFonts'));
    if (Array.isArray(descendants) && descendants.length) {
      const cidFont = this.res(this.doc, descendants[0]);
      if (isDict(cidFont)) {
        const w = this.res(this.doc, cidFont.get('W'));
        if (Array.isArray(w)) this.parseCIDWidths(w);
        const cdw = this.res(this.doc, cidFont.get('DW'));
        if (typeof cdw === 'number') this.defaultWidth = cdw / 1000;
      }
      return;
    }

    const first = this.res(this.doc, d.get('FirstChar'));
    if (typeof first === 'number') this.firstChar = first;
    const widths = this.res(this.doc, d.get('Widths'));
    if (Array.isArray(widths)) {
      this.widths = widths.map((w) => {
        const r = this.res(this.doc, w);
        return typeof r === 'number' ? r / 1000 : DEFAULT_WIDTH;
      });
    }
  }

  // W array format: [ c [w1 w2 ...] cFirst cLast w ... ]
  parseCIDWidths(w) {
    for (let i = 0; i < w.length; i++) {
      const first = this.res(this.doc, w[i]);
      if (typeof first !== 'number') continue;
      const next = this.res(this.doc, w[i + 1]);
      if (Array.isArray(next)) {
        next.forEach((val, k) => {
          const r = this.res(this.doc, val);
          if (typeof r === 'number') this.cidWidths.set(first + k, r / 1000);
        });
        i += 1;
      } else if (typeof next === 'number') {
        const widthVal = this.res(this.doc, w[i + 2]);
        if (typeof widthVal === 'number') {
          for (let c = first; c <= next && c - first < 65536; c++) this.cidWidths.set(c, widthVal / 1000);
        }
        i += 2;
      }
    }
  }

  /** Advance width in em for a byte code (simple) or CID. */
  widthOf(code) {
    if (this.cidWidths.size) return this.cidWidths.get(code) ?? this.defaultWidth;
    if (this.widths) {
      const idx = code - this.firstChar;
      if (idx >= 0 && idx < this.widths.length) return this.widths[idx];
    }
    return this.defaultWidth;
  }
}

const metricsCache = new WeakMap();

export function getMetrics(doc, fontRefOrDict) {
  const resolved = doc ? doc.resolve(fontRefOrDict) : fontRefOrDict;
  if (!isDict(resolved)) return new FontMetrics(null, doc);
  let m = metricsCache.get(resolved);
  if (!m) { m = new FontMetrics(resolved, doc); metricsCache.set(resolved, m); }
  return m;
}
