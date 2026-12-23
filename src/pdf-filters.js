// Stream filters: decode side needed for reading, encode side for FlateDecode.

const TD = new TextDecoder('latin1');

/** Inflate raw FlateDecode stream bytes. Tries zlib-wrapped then raw deflate. */
export async function inflateBytes(bytes) {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('DecompressionStream unavailable in this runtime');
  }
  const tryOnce = async (fmt, input) => {
    const ds = new DecompressionStream(fmt);
    const stream = new Blob([input]).stream().pipeThrough(ds);
    const ab = await new Response(stream).arrayBuffer();
    return new Uint8Array(ab);
  };
  try {
    return await tryOnce('deflate', bytes);
  } catch {
    try {
      return await tryOnce('deflate-raw', bytes);
    } catch (err2) {
      // Some producers prefix a stray byte; last attempt: skip first 2 bytes.
      if (bytes.length > 2) {
        try { return await tryOnce('deflate', bytes.subarray(2)); } catch { /* fall through */ }
      }
      throw new Error('FlateDecode failed: ' + (err2 && err2.message ? err2.message : err2));
    }
  }
}

/** Deflate bytes with zlib wrapper (valid FlateDecode). */
export async function deflateBytes(bytes) {
  if (typeof CompressionStream === 'undefined') {
    throw new Error('CompressionStream unavailable in this runtime');
  }
  const cs = new CompressionStream('deflate');
  const stream = new Blob([bytes]).stream().pipeThrough(cs);
  const ab = await new Response(stream).arrayBuffer();
  return new Uint8Array(ab);
}

/** Undo PNG/TIFF predictors after decompression. */
export function unpredict(data, params) {
  if (!params) return data;
  const predictor = num(params.get('Predictor'), 1);
  if (predictor <= 1) return data;
  const colors = num(params.get('Colors'), 1);
  const bpc = num(params.get('BitsPerComponent'), 8);
  const columns = num(params.get('Columns'), 1);
  const bpp = Math.max(1, Math.ceil((colors * bpc) / 8));
  const rowLen = Math.ceil((colors * bpc * columns) / 8);

  if (predictor === 2) return undoTIFF(data, colors, bpc, columns);

  // PNG predictors (10-15): each row has a filter type prefix byte.
  const rows = Math.floor(data.length / (rowLen + 1));
  if (rows === 0) return data;
  const out = new Uint8Array(rows * rowLen);
  let prev = new Uint8Array(rowLen);
  let pos = 0;
  for (let r = 0; r < rows; r++) {
    const filter = data[pos++];
    const cur = new Uint8Array(rowLen);
    for (let i = 0; i < rowLen; i++) {
      const x = data[pos + i] ?? 0;
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev[i];
      const c = i >= bpp ? prev[i - bpp] : 0;
      let v;
      switch (filter) {
        case 0: v = x; break;
        case 1: v = x + a; break;
        case 2: v = x + b; break;
        case 3: v = x + ((a + b) >> 1); break;
        case 4: v = x + paeth(a, b, c); break;
        default: v = x; break;
      }
      cur[i] = v & 0xff;
    }
    out.set(cur, r * rowLen);
    pos += rowLen;
    prev = cur;
  }
  return out;
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function undoTIFF(data, colors, bpc, columns) {
  // TIFF predictor 2 with 8-bit components only (covers the common case).
  if (bpc !== 8) return data;
  const rowLen = colors * columns;
  const out = new Uint8Array(data);
  for (let off = 0; off + rowLen <= out.length; off += rowLen) {
    for (let i = colors; i < rowLen; i++) out[off + i] = (out[off + i] + out[off + i - colors]) & 0xff;
  }
  return out;
}

function num(v, dflt) { return typeof v === 'number' ? v : dflt; }

const nameOf = (v) => (v && typeof v === 'object' && 'name' in v ? v.name : null);

/** Decode one stream's raw bytes according to its Filter chain. */
export async function decodeStream(stream, resolve) {
  let data = stream.raw;
  const dict = stream.dict;
  let filter = dict.get('Filter');
  const parms = dict.get('DecodeParms') || dict.get('DP');
  if (filter) {
    if (resolve) { filter = resolve(filter); }
    const filters = Array.isArray(filter) ? filter : [filter];
    const paramsArr = Array.isArray(parms) ? parms : [parms];
    for (let i = 0; i < filters.length; i++) {
      const f = resolve ? resolve(filters[i]) : filters[i];
      const p = resolve ? resolve(paramsArr[i]) : paramsArr[i];
      const fn = nameOf(f);
      if (fn === 'FlateDecode' || fn === 'Fl') {
        data = await inflateBytes(data);
        data = unpredict(data, p && typeof p.get === 'function' ? p : null);
      } else if (fn === 'ASCIIHexDecode' || fn === 'AHx') {
        data = decodeASCIIHex(data);
      } else if (fn === 'ASCII85Decode' || fn === 'A85') {
        data = decodeASCII85(data);
      } else if (fn === 'LZWDecode' || fn === 'LZW') {
        data = lzwDecode(data, p && typeof p.get === 'function' ? p : null);
      } else if (fn === 'RunLengthDecode' || fn === 'RL') {
        data = runLengthDecode(data);
      } else if (fn === 'DCTDecode' || fn === 'DCT' || fn === 'JPXDecode' || fn === 'CCITTFaxDecode' || fn === 'JBIG2Decode') {
        // Image codecs — leave raw; caller knows this is image data.
        break;
      } else {
        throw new Error('Unsupported filter: ' + fn);
      }
    }
  }
  return data;
}

function decodeASCIIHex(data) {
  const out = [];
  let hi = -1;
  for (const b of data) {
    if (b === 0x3e) break;
    let v;
    if (b >= 0x30 && b <= 0x39) v = b - 0x30;
    else if (b >= 0x41 && b <= 0x46) v = b - 0x41 + 10;
    else if (b >= 0x61 && b <= 0x66) v = b - 0x61 + 10;
    else continue;
    if (hi < 0) hi = v;
    else { out.push((hi << 4) | v); hi = -1; }
  }
  if (hi >= 0) out.push(hi << 4);
  return Uint8Array.from(out);
}

function decodeASCII85(data) {
  const out = [];
  let group = [];
  for (let i = 0; i < data.length; i++) {
    let b = data[i];
    if (b === 0x7e) break; // ~>
    if (b <= 0x20) continue;
    if (b === 0x7a && group.length === 0) { out.push(0, 0, 0, 0); continue; }
    if (b < 0x21 || b > 0x75) continue;
    group.push(b - 0x21);
    if (group.length === 5) {
      let v = 0;
      for (const g of group) v = v * 85 + g;
      out.push((v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
      group = [];
    }
  }
  if (group.length > 1) {
    const n = group.length;
    while (group.length < 5) group.push(84);
    let v = 0;
    for (const g of group) v = v * 85 + g;
    const bytes = [(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff];
    out.push(...bytes.slice(0, n - 1));
  }
  return Uint8Array.from(out);
}

function lzwDecode(data, parms) {
  const earlyChange = parms ? num(parms.get('EarlyChange'), 1) : 1;
  let out = [];
  let dict = [];
  for (let i = 0; i < 256; i++) dict.push([i]);
  dict.push(null, null); // 256 clear, 257 EOD
  let codeLen = 9, prev = null;
  let bitBuf = 0, bitCount = 0, pos = 0;
  const readCode = () => {
    while (bitCount < codeLen && pos < data.length) {
      bitBuf = (bitBuf << 8) | data[pos++];
      bitCount += 8;
    }
    if (bitCount < codeLen) return 257;
    const code = (bitBuf >>> (bitCount - codeLen)) & ((1 << codeLen) - 1);
    bitCount -= codeLen;
    return code;
  };
  while (true) {
    const code = readCode();
    if (code === 257) break;
    if (code === 256) { dict = dict.slice(0, 258); codeLen = 9; prev = null; continue; }
    let entry;
    if (code < dict.length && dict[code]) entry = dict[code];
    else if (prev) entry = [...prev, prev[0]];
    else break;
    out.push(...entry);
    if (prev) dict.push([...prev, entry[0]]);
    prev = entry;
    const nextLen = dict.length + earlyChange;
    if (nextLen >= (1 << codeLen) && codeLen < 12) codeLen++;
  }
  return Uint8Array.from(out);
}

function runLengthDecode(data) {
  const out = [];
  let i = 0;
  while (i < data.length) {
    const len = data[i++];
    if (len === 128) break;
    if (len < 128) { for (let k = 0; k <= len && i < data.length; k++) out.push(data[i++]); }
    else { const b = data[i++]; for (let k = 0; k < 257 - len; k++) out.push(b); }
  }
  return Uint8Array.from(out);
}

export function bytesToLatin1(bytes) { return TD.decode(bytes); }
export function latin1ToBytes(str) {
  const out = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i++) out[i] = str.charCodeAt(i) & 0xff;
  return out;
}
