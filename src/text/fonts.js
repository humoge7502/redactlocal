// Font decoding: maps string bytes in a content stream to Unicode text and to
// advance widths (in em units) needed for precise glyph geometry.
//
// Handles:
//   - simple fonts (Type1, TrueType, Type3, MMType1) with /Widths, /FirstChar
//   - composite fonts (Type0) with /DescendantFonts, /W, /DW, Identity or
//     embedded CMaps, and ToUnicode CMaps
//   - /Encoding as a name or a dict with /BaseEncoding and /Differences
//   - /ToUnicode CMaps (bfchar, bfrange, codespacerange)
//   - explicit reporting when a font cannot be decoded to Unicode
//
// Nothing here guesses silently: codes without a Unicode mapping are reported
// through `undecodable` and `warnings`, and the verification layer treats them
// as a limitation rather than as a clean result.

import { isDict, isName, isArray, isStream, isRef } from '../core/objects.js';
import { decodeStream } from '../core/filters.js';
import { LIMITS } from '../limits.js';
import { glyphNameToUnicode, baseEncodingChar } from './glyphlist.js';
import { CMap, parseToUnicode, toUnicodeFor } from './cmap.js';

const DEFAULT_WIDTH = 0.5;
const MAX_CID_RANGE = 65536;
const STANDARD_14 = new Set([
  'Times-Roman', 'Times-Bold', 'Times-Italic', 'Times-BoldItalic',
  'Helvetica', 'Helvetica-Bold', 'Helvetica-Oblique', 'Helvetica-BoldOblique',
  'Courier', 'Courier-Bold', 'Courier-Oblique', 'Courier-BoldOblique',
  'Symbol', 'ZapfDingbats',
]);

function nameOf(v) {
  return isName(v) ? v.name : null;
}

export class FontDecoder {
  constructor(dict, doc) {
    this.dict = isDict(dict) ? dict : null;
    this.doc = doc || null;
    this.subtype = '';
    this.baseFont = '';
    this.isCID = false;
    this.isType3 = false;
    this.isStandard14 = false;
    this.toUnicode = null;
    this.encodingCmap = null;
    this.baseEncoding = 'WinAnsiEncoding';
    this.differences = new Map();
    this.firstChar = 0;
    this.widths = null;
    this.cidWidths = new Map();
    this.defaultWidth = DEFAULT_WIDTH;
    this.fontMatrix = null; // Type3 glyph space scale
    this.hasUnicode = false;
    this.undecodable = false;
    this.warnings = [];
    this._loaded = false;
  }

  res(v) {
    if (this.doc && typeof this.doc.resolve === 'function') return this.doc.resolve(v);
    return v;
  }

  async load() {
    if (this._loaded) return this;
    this._loaded = true;
    const d = this.dict;
    if (!d) {
      this.undecodable = true;
      this.warnings.push('Font resource is not a dictionary');
      return this;
    }

    this.subtype = nameOf(this.res(d.get('Subtype'))) || '';
    this.baseFont = nameOf(this.res(d.get('BaseFont'))) || '';
    this.isType3 = this.subtype === 'Type3';
    this.isStandard14 = STANDARD_14.has(this.baseFont.replace(/^[A-Z]{6}\+/, ''));
    this.isCID = this.subtype === 'Type0';

    // Type3 fonts define glyphs in a font matrix (often 0.001); glyph widths
    // are expressed in that space, so fold it into a scale factor.
    if (this.isType3) {
      const fm = this.res(d.get('FontMatrix'));
      if (isArray(fm) && fm.length >= 4) {
        const a = this.res(fm[0]);
        const dd = this.res(fm[3]);
        if (typeof a === 'number' && typeof dd === 'number' && a > 0 && dd > 0) {
          this.fontMatrix = { a, d: dd };
        }
      }
    }

    await this.loadToUnicode();
    if (this.isCID) await this.loadCid();
    else this.loadSimple();

    if (!this.hasUnicode && !this.isStandard14 && !this.isType3) {
      // A font with no ToUnicode and an unknown encoding can still decode via
      // its base encoding, but we record that mapping was not authoritative.
      this.warnings.push('Font has no /ToUnicode CMap; text uses the declared or default encoding');
    }
    return this;
  }

  async loadToUnicode() {
    const ref = this.dict.get('ToUnicode');
    if (!ref) return;
    const target = this.res(ref);
    if (!isStream(target) || !target.raw) {
      this.warnings.push('/ToUnicode is not a stream');
      return;
    }
    const cmap = await toUnicodeFor(this.doc, ref, (stm) => decodeStream(stm, this.doc ? this.doc.resolve.bind(this.doc) : undefined));
    if (cmap.hasUnicode) {
      this.toUnicode = cmap;
      this.hasUnicode = true;
    }
    if (cmap.warnings && cmap.warnings.length) this.warnings.push(...cmap.warnings);
  }

  async loadCid() {
    const enc = this.dict.get('Encoding');
    const encResolved = this.res(enc);
    const encName = nameOf(encResolved);
    if (encName) {
      if (encName.startsWith('Identity')) {
        this.encodingCmap = new CMap();
        this.encodingCmap.identity = true;
        this.encodingCmap.codespaces.push({ len: 2, low: 0, high: 0xffff });
      } else {
        // Predefined CMaps are not embedded in the file. Most use 2-byte codes;
        // Unicode comes from /ToUnicode when present.
        this.encodingCmap = new CMap();
        this.encodingCmap.codespaces.push({ len: 2, low: 0, high: 0xffff });
        this.warnings.push(`Predefined CMap ${encName} is not embedded; code lengths assumed to be 2 bytes`);
      }
    } else if (isStream(encResolved) && encResolved.raw) {
      try {
        const bytes = await decodeStream(encResolved, this.doc ? this.doc.resolve.bind(this.doc) : undefined);
        if (bytes instanceof Uint8Array) this.encodingCmap = parseToUnicode(bytes);
      } catch (err) {
        this.warnings.push('Could not decode embedded encoding CMap: ' + (err.message || String(err)));
        this.encodingCmap = new CMap();
        this.encodingCmap.codespaces.push({ len: 2, low: 0, high: 0xffff });
      }
    } else {
      this.encodingCmap = new CMap();
      this.encodingCmap.identity = true;
      this.encodingCmap.codespaces.push({ len: 2, low: 0, high: 0xffff });
    }

    const descendants = this.res(this.dict.get('DescendantFonts'));
    if (isArray(descendants) && descendants.length) {
      const cidFont = this.res(descendants[0]);
      if (isDict(cidFont)) {
        const dw = this.res(cidFont.get('DW'));
        if (typeof dw === 'number') this.defaultWidth = dw / 1000;
        const w = this.res(cidFont.get('W'));
        if (isArray(w)) this.parseCidWidths(w);
        const cidSubtype = nameOf(this.res(cidFont.get('Subtype'))) || '';
        if (cidSubtype === 'CIDFontType0' || cidSubtype === 'CIDFontType2') this.cidSubtype = cidSubtype;
      } else {
        this.warnings.push('/DescendantFonts[0] is not a dictionary');
      }
    } else {
      this.warnings.push('Type0 font has no usable /DescendantFonts');
    }

    // If there is no embedded encoding CMap and no ToUnicode, a CID font cannot
    // be mapped to Unicode reliably.
    if (!this.hasUnicode && !this.encodingCmap.toCID.size) {
      this.undecodable = true;
    }
  }

  loadSimple() {
    const enc = this.res(this.dict.get('Encoding'));
    if (isName(enc)) {
      this.baseEncoding = enc.name;
    } else if (isDict(enc)) {
      const base = nameOf(this.res(enc.get('BaseEncoding')));
      if (base) this.baseEncoding = base;
      else this.baseEncoding = 'StandardEncoding';
      const diffs = this.res(enc.get('Differences'));
      if (isArray(diffs)) {
        let code = 0;
        for (const item of diffs) {
          const v = this.res(item);
          if (typeof v === 'number') {
            code = v;
          } else if (isName(v)) {
            const uni = glyphNameToUnicode(v.name);
            if (uni !== null) this.differences.set(code, uni);
            else this.warnings.push(`Unknown glyph name in /Differences: ${v.name}`);
            code += 1;
          }
        }
      }
    } else {
      // No /Encoding: StandardEncoding for Type1, WinAnsi is the safer default
      // for documents in the wild. ASCII is identical in both.
      this.baseEncoding = this.isType3 ? 'StandardEncoding' : 'WinAnsiEncoding';
    }

    const first = this.res(this.dict.get('FirstChar'));
    if (typeof first === 'number') this.firstChar = first;
    const widths = this.res(this.dict.get('Widths'));
    if (isArray(widths) && widths.length <= LIMITS.maxWidthRanges) {
      this.widths = widths.map((w) => {
        const r = this.res(w);
        return typeof r === 'number' && Number.isFinite(r) ? r / 1000 : DEFAULT_WIDTH;
      });
    } else if (isArray(widths)) {
      this.warnings.push('/Widths array exceeds limit; using default widths');
    }

    // Symbolic fonts: StandardEncoding / Symbol use their own built-in mapping.
    // Without /ToUnicode or /Differences we cannot recover the Unicode text.
    if (!this.hasUnicode && !this.differences.size) {
      if (this.baseEncoding === 'StandardEncoding' && this.dict.has('Encoding')) {
        // Explicit StandardEncoding with no ToUnicode: decode via glyph list
        // where possible. StandardEncoding is ASCII-compatible for 0x20-0x7E.
      }
    }
  }

  parseCidWidths(w) {
    let entries = 0;
    for (let i = 0; i < w.length; i++) {
      const first = this.res(w[i]);
      if (typeof first !== 'number') continue;
      const next = this.res(w[i + 1]);
      if (isArray(next)) {
        for (let k = 0; k < next.length; k++) {
          const r = this.res(next[k]);
          if (typeof r === 'number') {
            this.cidWidths.set(first + k, r / 1000);
            entries += 1;
            if (entries > LIMITS.maxWidthRanges) throw new RangeError('CID width table exceeds limit');
          }
        }
        i += 1;
      } else if (typeof next === 'number') {
        const widthVal = this.res(w[i + 2]);
        if (typeof widthVal === 'number') {
          const count = Math.min(next - first + 1, MAX_CID_RANGE);
          for (let c = 0; c < count; c++) {
            this.cidWidths.set(first + c, widthVal / 1000);
            entries += 1;
            if (entries > LIMITS.maxWidthRanges) throw new RangeError('CID width table exceeds limit');
          }
        }
        i += 2;
      }
    }
  }

  /** Split a string operand's bytes into codes. */
  splitCodes(bytes) {
    if (this.isCID) {
      return this.encodingCmap.splitCodes(bytes, 2);
    }
    const out = [];
    for (let i = 0; i < bytes.length; i++) {
      out.push({ value: bytes[i], bytes: bytes.subarray(i, i + 1), len: 1, offset: i });
    }
    return out;
  }

  /**
   * Decode one code to { text, width, cid }.
   * `text` may be '' when no Unicode mapping exists (and `undecodable` is set).
   */
  decodeCode(code) {
    let text = null;
    let width = this.defaultWidth;
    let cid = code;

    if (this.isCID) {
      if (this.encodingCmap && this.encodingCmap.toCID.size) cid = this.encodingCmap.cidFor(code);
      else if (this.encodingCmap && this.encodingCmap.identity) cid = code;

      if (this.toUnicode) {
        const u = this.toUnicode.unicodeFor(code);
        if (u !== null) text = u;
        else if (this.encodingCmap && this.encodingCmap.toCID.size) {
          // Some CMaps map Unicode directly in ToUnicode by CID value; try cid.
          const u2 = this.toUnicode.unicodeFor(cid);
          if (u2 !== null) text = u2;
        }
        if (text === null) this.undecodable = true;
      }
      width = this.cidWidths.size ? (this.cidWidths.get(cid) ?? this.defaultWidth) : this.defaultWidth;
      return { code, cid, text: text === null ? '' : text.normalize('NFC'), width };
    }

    // Simple font
    if (this.toUnicode) {
      const u = this.toUnicode.unicodeFor(code);
      if (u !== null) text = u;
    }
    if (text === null && this.differences.has(code)) text = this.differences.get(code);
    if (text === null) text = baseEncodingChar(this.baseEncoding, code);
    if (text === null || text === undefined) { text = ''; this.undecodable = true; }

    if (this.widths) {
      const idx = code - this.firstChar;
      if (idx >= 0 && idx < this.widths.length) width = this.widths[idx];
    }
    // Type3 glyph widths are in glyph space; scale by FontMatrix.
    if (this.isType3 && this.fontMatrix) width = width * this.fontMatrix.a * 1000 / 1000;

    return { code, cid, text: text.normalize('NFC'), width };
  }

  /** Decode a string operand's bytes into an array of glyph records. */
  decode(bytes) {
    const out = [];
    const codes = this.splitCodes(bytes);
    for (const c of codes) {
      const g = this.decodeCode(c.value);
      g.len = c.len;
      g.offset = c.offset;
      out.push(g);
    }
    return out;
  }

  /** Legacy-compatible width lookup in em units. */
  widthOf(code) {
    return this.decodeCode(code).width;
  }
}

const fontCache = new WeakMap();

export async function loadFont(doc, fontRefOrDict) {
  const resolved = doc && doc.resolve ? doc.resolve(fontRefOrDict) : fontRefOrDict;
  if (!isDict(resolved)) {
    const f = new FontDecoder(null, doc);
    f.undecodable = true;
    f.warnings.push('Font resource missing or not a dictionary');
    return f;
  }
  let perDoc = fontCache.get(doc);
  if (!perDoc) { perDoc = new WeakMap(); fontCache.set(doc, perDoc); }
  let f = perDoc.get(resolved);
  if (!f) {
    f = new FontDecoder(resolved, doc);
    perDoc.set(resolved, f);
    await f.load();
  } else if (!f._loaded) {
    await f.load();
  }
  return f;
}
