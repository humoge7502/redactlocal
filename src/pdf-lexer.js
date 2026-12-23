// PDF tokenizer / lexer. Works on a Uint8Array buffer at a cursor position.

import { PDFName, PDFRef, PDFString, PDFDict, PDFStream, isWs, isRegular } from './pdf-objects.js';

export class Lexer {
  constructor(buf, pos = 0) {
    this.buf = buf;
    this.pos = pos;
  }

  peek() { return this.buf[this.pos]; }
  eof() { return this.pos >= this.buf.length; }

  skipWhitespace() {
    while (this.pos < this.buf.length) {
      const b = this.buf[this.pos];
      if (isWs(b)) { this.pos++; continue; }
      if (b === 0x25) { // % comment
        while (this.pos < this.buf.length && this.buf[this.pos] !== 0x0a && this.buf[this.pos] !== 0x0d) this.pos++;
        continue;
      }
      break;
    }
  }

  readRegularToken() {
    const start = this.pos;
    while (this.pos < this.buf.length && isRegular(this.buf[this.pos])) this.pos++;
    return new TextDecoder('latin1').decode(this.buf.subarray(start, this.pos));
  }

  // Reads a name after the '/' delimiter. #xx escapes decoded.
  readName() {
    this.pos++; // skip '/'
    const bytes = [];
    while (this.pos < this.buf.length && isRegular(this.buf[this.pos])) {
      let b = this.buf[this.pos++];
      if (b === 0x23 && this.pos + 1 < this.buf.length) { // '#'
        const h = hexVal(this.buf[this.pos]);
        const l = hexVal(this.buf[this.pos + 1]);
        if (h >= 0 && l >= 0) { b = (h << 4) | l; this.pos += 2; }
      }
      bytes.push(b);
    }
    return new PDFName(new TextDecoder('latin1').decode(Uint8Array.from(bytes)));
  }

  // Reads a literal string, honoring escapes and balanced parens.
  readLiteralString() {
    this.pos++; // skip '('
    const bytes = [];
    let depth = 1;
    while (this.pos < this.buf.length) {
      const b = this.buf[this.pos++];
      if (b === 0x5c) { // backslash
        const n = this.buf[this.pos];
        if (n === undefined) break;
        if (n === 0x6e) { bytes.push(0x0a); this.pos++; }
        else if (n === 0x72) { bytes.push(0x0d); this.pos++; }
        else if (n === 0x74) { bytes.push(0x09); this.pos++; }
        else if (n === 0x62) { bytes.push(0x08); this.pos++; }
        else if (n === 0x66) { bytes.push(0x0c); this.pos++; }
        else if (n === 0x28 || n === 0x29 || n === 0x5c) { bytes.push(n); this.pos++; }
        else if (n === 0x0d) { this.pos++; if (this.buf[this.pos] === 0x0a) this.pos++; } // line continuation
        else if (n === 0x0a) { this.pos++; }
        else if (n >= 0x30 && n <= 0x37) { // octal up to 3 digits
          let v = 0, k = 0;
          while (k < 3 && this.buf[this.pos] >= 0x30 && this.buf[this.pos] <= 0x37) {
            v = v * 8 + (this.buf[this.pos++] - 0x30); k++;
          }
          bytes.push(v & 0xff);
        } else { bytes.push(n); this.pos++; }
      } else if (b === 0x28) { depth++; bytes.push(b); }
      else if (b === 0x29) {
        depth--;
        if (depth === 0) break;
        bytes.push(b);
      } else bytes.push(b);
    }
    return new PDFString(Uint8Array.from(bytes));
  }

  readHexString() {
    this.pos++; // skip '<'
    const hex = [];
    while (this.pos < this.buf.length) {
      const b = this.buf[this.pos++];
      if (b === 0x3e) break;
      if (isWs(b)) continue;
      hex.push(b);
    }
    const out = [];
    for (let i = 0; i < hex.length; i += 2) {
      const h = hexVal(hex[i]);
      const l = i + 1 < hex.length ? hexVal(hex[i + 1]) : 0;
      out.push((h << 4) | (l < 0 ? 0 : l));
    }
    return new PDFString(Uint8Array.from(out));
  }

  // Reads a full object. Returns {value} or {eof:true}.
  readObject() {
    this.skipWhitespace();
    if (this.eof()) return { eof: true };
    const b = this.buf[this.pos];

    if (b === 0x2f) return { value: this.readName() };
    if (b === 0x28) return { value: this.readLiteralString() };
    if (b === 0x3c) {
      // readDictOrStream already returns { value }, unlike the other branches.
      if (this.buf[this.pos + 1] === 0x3c) return this.readDictOrStream();
      return { value: this.readHexString() };
    }
    if (b === 0x5b) { // [
      this.pos++;
      const arr = [];
      while (true) {
        this.skipWhitespace();
        if (this.eof()) break;
        if (this.buf[this.pos] === 0x5d) { this.pos++; break; }
        const { value } = this.readObject();
        arr.push(value);
      }
      return { value: arr };
    }
    if (b === 0x5d || b === 0x3e || b === 0x29 || b === 0x7b || b === 0x7d) {
      this.pos++;
      return { value: null };
    }

    const tok = this.readRegularToken();
    if (tok === '') return { value: null };
    if (tok === 'true') return { value: true };
    if (tok === 'false') return { value: false };
    if (tok === 'null') return { value: null };

    if (isNumeric(tok)) {
      const save = this.pos;
      const num = Number(tok);
      const ref = this.tryReadRef(num);
      if (ref) return { value: ref };
      this.pos = save;
      return { value: num };
    }
    return { value: { op: tok } };
  }

  tryReadRef(num) {
    const save = this.pos;
    this.skipWhitespace();
    const startGen = this.pos;
    while (this.pos < this.buf.length && isRegular(this.buf[this.pos])) this.pos++;
    const genTok = new TextDecoder('latin1').decode(this.buf.subarray(startGen, this.pos));
    if (!/^\d+$/.test(genTok)) { this.pos = save; return null; }
    this.skipWhitespace();
    if (this.buf[this.pos] !== 0x52) { this.pos = save; return null; } // 'R'
    const afterR = this.buf[this.pos + 1];
    if (afterR !== undefined && isRegular(afterR)) { this.pos = save; return null; }
    this.pos++;
    return new PDFRef(num, Number(genTok));
  }

  readDict() {
    this.pos += 2; // skip <<
    const dict = new PDFDict();
    while (true) {
      this.skipWhitespace();
      if (this.eof()) break;
      if (this.buf[this.pos] === 0x3e && this.buf[this.pos + 1] === 0x3e) { this.pos += 2; break; }
      if (this.buf[this.pos] !== 0x2f) {
        this.readObject(); // malformed; skip a token
        continue;
      }
      const key = this.readName().name;
      const { value } = this.readObject();
      dict.set(key, value);
    }
    return dict;
  }

  readDictOrStream() {
    const dict = this.readDict();
    const save = this.pos;
    this.skipWhitespace();
    const tok = this.readRegularToken();
    if (tok !== 'stream') { this.pos = save; return { value: dict }; }
    if (this.buf[this.pos] === 0x0d) this.pos++;
    if (this.buf[this.pos] === 0x0a) this.pos++;
    const start = this.pos;
    const len = dict.get('Length');
    let end = -1;
    if (typeof len === 'number' && len >= 0 && start + len <= this.buf.length) {
      let probe = start + len;
      while (probe < this.buf.length && isWs(this.buf[probe])) probe++;
      if (this.buf.subarray(probe, probe + 9).every((c, i) => c === 'endstream'.charCodeAt(i))) end = start + len;
    }
    if (end < 0) {
      const idx = indexOfBytes(this.buf, 'endstream', start);
      if (idx < 0) end = this.buf.length;
      else {
        end = idx;
        if (end > start && this.buf[end - 1] === 0x0a) end--;
        if (end > start && this.buf[end - 1] === 0x0d) end--;
      }
    }
    const raw = this.buf.subarray(start, end);
    this.pos = end;
    const after = indexOfBytes(this.buf, 'endstream', this.pos);
    this.pos = after >= 0 ? after + 9 : this.buf.length;
    return { value: new PDFStream(dict, raw) };
  }
}

export function hexVal(b) {
  if (b === undefined) return -1;
  if (b >= 0x30 && b <= 0x39) return b - 0x30;
  if (b >= 0x41 && b <= 0x46) return b - 0x41 + 10;
  if (b >= 0x61 && b <= 0x66) return b - 0x61 + 10;
  return -1;
}

export function isNumeric(tok) {
  return /^[+-]?(\d+\.?\d*|\.\d+)$/.test(tok);
}

export function indexOfBytes(buf, str, from = 0) {
  const needle = new TextEncoder().encode(str);
  outer: for (let i = from; i <= buf.length - needle.length; i++) {
    for (let j = 0; j < needle.length; j++) {
      if (buf[i + j] !== needle[j]) continue outer;
    }
    return i;
  }
  return -1;
}
