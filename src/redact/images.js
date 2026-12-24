// Image-region destruction.
//
// The requirement this file exists to satisfy is unforgiving: "If a region is
// redacted, ensure the original pixels cannot be recovered from the exported
// PDF. Do not simply draw a black rectangle over the original image."
//
// So this module never draws anything. It maps each redaction rectangle from
// page space back into the image's own sample grid and overwrites the sample
// bytes there, then re-encodes the stream. The original pixels are not covered,
// they are gone — a reader that decompresses the output finds fill values where
// the photograph of the ID card used to be.
//
// Three outcomes, kept strictly apart because conflating them is how a correct
// redaction gets reported as a failure (or worse, a failure as a success):
//
//   fillConfirmed: true   filled and re-read back from the stream as fill
//   fillConfirmed: false  we tried, and the read-back disagreed — a real FAILED
//   no record at all      nothing was asked of this occurrence
//
// That last case matters. An image elsewhere on the page is not "unconfirmed";
// it is untouched. Emitting a record for it would stamp FAILED on a redaction
// that did exactly what was requested.
//
// What it will not do, and reports instead:
//   - JPEG (DCTDecode), JPEG2000 (JPXDecode), CCITT and JBIG2 streams. Those are
//     entropy-coded; overwriting samples requires decoding and re-encoding them.
//     Without that we cannot prove the original bytes are absent, so the region
//     is reported UNSUPPORTED rather than filled.
//   - Colour spaces this engine does not model (Indexed, Separation, DeviceN,
//     Lab). Filling them with the wrong number of bytes per sample would either
//     corrupt the file or leave a band of unredacted pixels.
//   - Filtered inline images. Re-encoding one changes its length, which would
//     shift every byte offset the text rewrite already computed against this
//     stream, so it is refused rather than silently skipped.

import { PDFName, isArray, isName, isStream } from '../core/objects.js';
import { decodeStream, deflateBytes } from '../core/filters.js';
import { invert, apply, bboxOfPoints } from '../text/matrix.js';

const SUPPORTED_FILTERS = new Set([
  'FlateDecode', 'Fl', 'ASCIIHexDecode', 'AHx', 'ASCII85Decode', 'A85', 'RunLengthDecode', 'RL',
]);
const DEFAULT_FILL = 0x00;

function nameOf(v) { return isName(v) ? v.name : null; }

function numOf(doc, v, dflt) {
  if (v === undefined || v === null) return dflt;
  const r = doc.resolve(v);
  return typeof r === 'number' && Number.isFinite(r) ? r : dflt;
}

/** Read a key that inline-image dictionaries may abbreviate. */
function pick(doc, dict, full, short) {
  const v = dict.get(full);
  if (v !== undefined) return doc.resolve(v);
  const s = dict.get(short);
  return s === undefined ? undefined : doc.resolve(s);
}

/**
 * Decompose an image dictionary into what the sampler needs.
 * Returns null when the encoding is not one we can rewrite in place.
 */
function describeImage(doc, dict) {
  const width = numOf(doc, pick(doc, dict, 'Width', 'W'), 0);
  const height = numOf(doc, pick(doc, dict, 'Height', 'H'), 0);
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) return null;

  const isMask = pick(doc, dict, 'ImageMask', 'IM') === true;
  const bpc = isMask ? 1 : numOf(doc, pick(doc, dict, 'BitsPerComponent', 'BPC'), 0);
  if (![1, 2, 4, 8, 16].includes(bpc)) return null;

  const csRaw = pick(doc, dict, 'ColorSpace', 'CS');
  let components = 0;
  let csName = null;

  if (isMask) {
    components = 1;
    csName = 'ImageMask';
  } else if (isName(csRaw)) {
    csName = csRaw.name;
    // Abbreviated names (G/RGB/CMYK) appear only in inline images.
    if (csName === 'DeviceGray' || csName === 'CalGray' || csName === 'G') components = 1;
    else if (csName === 'DeviceRGB' || csName === 'CalRGB' || csName === 'RGB') components = 3;
    else if (csName === 'DeviceCMYK' || csName === 'CMYK') components = 4;
    else return null; // Indexed, Separation, DeviceN, Lab, Pattern...
  } else if (isArray(csRaw) && csRaw.length > 0) {
    const family = nameOf(doc.resolve(csRaw[0]));
    if (family === 'ICCBased' && csRaw.length > 1) {
      const icc = doc.resolve(csRaw[1]);
      const n = isStream(icc) ? numOf(doc, icc.dict.get('N'), 0) : 0;
      if (n === 1 || n === 3 || n === 4) { components = n; csName = 'ICCBased'; }
    }
  }
  if (components === 0) return null;

  const rowBytes = Math.ceil((width * components * bpc) / 8);
  return { width, height, bpc, components, rowBytes, expected: rowBytes * height, isMask, csName };
}

/** Every filter name in the chain, or null when one is not a plain name. */
function filterNames(doc, dict) {
  const f = pick(doc, dict, 'Filter', 'F');
  if (f === undefined || f === null) return [];
  const list = isArray(f) ? f : [f];
  const out = [];
  for (const item of list) {
    const name = nameOf(doc.resolve(item));
    if (!name) return null;
    out.push(name);
  }
  return out;
}

/** Can this engine decode and re-encode the chain itself? */
function filtersRewritable(names) {
  if (names === null) return false;
  for (const name of names) {
    if (name === 'DCTDecode' || name === 'DCT') return false;
    if (name === 'JPXDecode' || name === 'JBIG2Decode') return false;
    if (name === 'CCITTFaxDecode' || name === 'CCF') return false;
    if (!SUPPORTED_FILTERS.has(name)) return false;
  }
  return true;
}

/** Map a page-space rectangle into this image's sample grid. */
function rectToSampleBox(ctm, rect, width, height) {
  const inv = invert(ctm);
  if (!inv) return null;
  // The image occupies the unit square [0,1]x[0,1] in its own space; map the
  // page-space rectangle's corners back through the inverse CTM.
  const corners = [
    [rect.x, rect.y],
    [rect.x + rect.w, rect.y],
    [rect.x + rect.w, rect.y + rect.h],
    [rect.x, rect.y + rect.h],
  ].map((p) => apply(inv, p));
  const box = bboxOfPoints(corners);
  // Convert unit square to sample indices; y runs bottom-up in PDF space.
  const x0 = Math.max(0, Math.floor(box.x * width));
  const x1 = Math.min(width, Math.ceil((box.x + box.w) * width));
  const y0 = Math.max(0, Math.floor(box.y * height));
  const y1 = Math.min(height, Math.ceil((box.y + box.h) * height));
  if (x1 <= x0 || y1 <= y0) return null;
  return { x0, x1, y0, y1 };
}

/** The sample boxes a set of page rectangles covers on one image. */
function boxesFor(ctm, rects, info) {
  const boxes = [];
  for (const rect of rects) {
    const box = rectToSampleBox(ctm, rect, info.width, info.height);
    if (box) boxes.push(box);
  }
  return boxes;
}

/**
 * Overwrite every sample inside a box with the fill value.
 * Handles sub-byte depths (1/2/4 bpc) by masking within the byte.
 */
function fillBox(data, info, box, fillByte) {
  const { height, components, bpc, rowBytes } = info;
  const bitsPerPixel = components * bpc;
  let written = 0;

  for (let row = box.y0; row < box.y1; row++) {
    // Sample row 0 is the top of the image; PDF CTM maps unit y up, so flip.
    const srcRow = height - 1 - row;
    if (srcRow < 0 || srcRow >= height) continue;
    const rowOffset = srcRow * rowBytes;

    if (bpc === 8 || bpc === 16) {
      const bytesPerPixel = (bpc / 8) * components;
      const start = rowOffset + box.x0 * bytesPerPixel;
      const end = Math.min(data.length, rowOffset + box.x1 * bytesPerPixel);
      for (let i = start; i < end; i++) { data[i] = fillByte; written++; }
      continue;
    }

    // Sub-byte depths: set or clear the bits belonging to the covered pixels.
    for (let px = box.x0; px < box.x1; px++) {
      const bitStart = px * bitsPerPixel;
      for (let b = 0; b < bitsPerPixel; b++) {
        const bit = bitStart + b;
        const byteIdx = rowOffset + (bit >> 3);
        if (byteIdx >= data.length) break;
        const mask = 1 << (7 - (bit & 7));
        if (fillByte === 0) data[byteIdx] &= ~mask & 0xff;
        else data[byteIdx] |= mask;
        written++;
      }
    }
  }
  return written;
}

/** Confirm every sample under every box now equals the fill value. */
function samplesAreClear(data, info, boxes) {
  const { height, components, bpc, rowBytes } = info;
  const bitsPerPixel = components * bpc;

  for (const box of boxes) {
    for (let row = box.y0; row < box.y1; row++) {
      const srcRow = height - 1 - row;
      const rowOffset = srcRow * rowBytes;
      if (bpc === 8 || bpc === 16) {
        const bytesPerPixel = (bpc / 8) * components;
        const start = rowOffset + box.x0 * bytesPerPixel;
        const end = rowOffset + box.x1 * bytesPerPixel;
        for (let i = start; i < end; i++) {
          if (i >= data.length || data[i] !== DEFAULT_FILL) return false;
        }
      } else {
        for (let px = box.x0; px < box.x1; px++) {
          const bitStart = px * bitsPerPixel;
          for (let b = 0; b < bitsPerPixel; b++) {
            const bit = bitStart + b;
            const byteIdx = rowOffset + (bit >> 3);
            if (byteIdx >= data.length) return false;
            const mask = 1 << (7 - (bit & 7));
            const bitIsSet = (data[byteIdx] & mask) !== 0;
            if (DEFAULT_FILL === 0 ? bitIsSet : !bitIsSet) return false;
          }
        }
      }
    }
  }
  return true;
}

/**
 * Redact rectangles inside one image XObject stream.
 *
 * Returns null when no rectangle reaches this image. That is not a failure and
 * not a pass — it is simply not part of this redaction, and the caller must not
 * record it as either.
 *
 * @returns {null | {codec:string, fillConfirmed:boolean, pixels:number, reason?:string}}
 */
export async function redactImageStream(doc, stream, rects, ctm) {
  if (!isStream(stream)) return null;

  const info = describeImage(doc, stream.dict);
  if (!info) {
    // Dimensions unknown, so we cannot even tell whether this image is under
    // the rectangle. Conservative: report only if some rectangle lands within
    // the image's painted quad, which we approximate as "any rectangle exists".
    if (!Array.isArray(rects) || rects.length === 0) return null;
    return {
      codec: 'unsupported',
      fillConfirmed: false,
      pixels: 0,
      reason: 'image dimensions or colour space are not modelled by this engine',
    };
  }

  const boxes = boxesFor(ctm, rects, info);
  if (boxes.length === 0) return null; // not under any redaction

  const names = filterNames(doc, stream.dict);
  if (!filtersRewritable(names)) {
    const codec = names && names.length ? names[names.length - 1] : 'unknown';
    return {
      codec,
      fillConfirmed: false,
      pixels: 0,
      reason: `${codec} streams are entropy coded and are not decoded and re-encoded by this engine`,
    };
  }

  let data;
  try {
    const decoded = await decodeStream(stream, (v) => doc.resolve(v));
    if (!(decoded instanceof Uint8Array)) {
      return {
        codec: (decoded && decoded.imageCodec) || 'unknown',
        fillConfirmed: false,
        pixels: 0,
        reason: 'stream decoded to an image codec payload, not samples',
      };
    }
    data = decoded;
  } catch (err) {
    return {
      codec: 'undecodable',
      fillConfirmed: false,
      pixels: 0,
      reason: `stream could not be decoded (${err && err.message ? err.message : 'error'})`,
    };
  }

  if (data.length < info.expected) {
    return {
      codec: 'truncated',
      fillConfirmed: false,
      pixels: 0,
      reason: 'decoded data is shorter than the declared image dimensions',
    };
  }

  // Work on a copy: the object graph is not mutated until the write step, so a
  // failed redaction cannot leave a half-filled stream behind.
  const out = Uint8Array.from(data.subarray(0, info.expected));
  let written = 0;
  for (const box of boxes) written += fillBox(out, info, box, DEFAULT_FILL);

  if (written === 0) {
    // Rectangles overlapped the painted quad but covered no whole sample.
    // Nothing was destroyed, so this must not be reported as confirmed.
    return {
      codec: 'uncovered',
      fillConfirmed: false,
      pixels: 0,
      reason: 'the redaction rectangle covers no sample of this image',
    };
  }

  // Re-encode. Flate is the default; a previously uncompressed stream stays
  // uncompressed so the file does not silently grow a filter it did not have.
  if (names && names.length) {
    const compressed = await deflateBytes(out);
    const dict = stream.dict.clone();
    dict.set('Filter', new PDFName('FlateDecode'));
    dict.delete('DecodeParms');
    dict.set('Length', compressed.length);
    stream.dict = dict;
    stream.raw = compressed;
  } else {
    stream.raw = out;
  }

  // Read the samples back out of the stream as written. A fill that was
  // computed but not persisted is the exact failure mode this guards against.
  const confirmBytes = await decodeStream(stream, (v) => doc.resolve(v));
  const confirmed = confirmBytes instanceof Uint8Array
    && confirmBytes.length >= info.expected
    && samplesAreClear(confirmBytes, info, boxes);

  return {
    codec: 'raw',
    fillConfirmed: confirmed,
    pixels: written,
    reason: confirmed ? undefined : 're-decoded stream did not show cleared samples',
  };
}

/**
 * Destroy the pixels of inline images inside a decoded content stream.
 *
 * Inline images are not objects, so overwriting their samples means editing the
 * content stream bytes. That is only safe when the replacement is the same
 * length as the original — true for unfiltered inline images, whose samples sit
 * verbatim between `ID` and `EI`. Same length means every byte offset the text
 * rewrite computed against this stream stays valid, so this pass can run first
 * and the text pass layered on top.
 *
 * `bytes` is not mutated; the returned bytes are a new buffer when any splice
 * happened, otherwise the original reference.
 *
 * @returns {{bytes: Uint8Array, records: Array<{codec:string, fillConfirmed:boolean, pixels:number, reason?:string}>}}
 */
export function redactInlineImages(doc, bytes, occurrences, rects) {
  const records = [];
  if (!Array.isArray(occurrences) || occurrences.length === 0) return { bytes, records };
  if (!Array.isArray(rects) || rects.length === 0) return { bytes, records };
  if (!(bytes instanceof Uint8Array)) return { bytes, records };

  const edits = [];

  for (const occ of occurrences) {
    const info = describeImage(doc, occ.dict);
    if (!info) {
      records.push({
        codec: 'unsupported',
        fillConfirmed: false,
        pixels: 0,
        reason: 'inline image dimensions or colour space are not modelled by this engine',
      });
      continue;
    }

    const boxes = boxesFor(occ.ctm, rects, info);
    if (boxes.length === 0) continue; // not under any redaction

    const names = filterNames(doc, occ.dict);
    if (names === null || names.length > 0) {
      records.push({
        codec: 'inline-filtered',
        fillConfirmed: false,
        pixels: 0,
        reason: 'filtered inline images cannot be re-encoded in place without shifting content-stream offsets',
      });
      continue;
    }

    const start = occ.dataStart;
    // Two candidate ends come from the tokenizer. 0x00 is a legal sample value
    // AND whitespace to the content lexer, so a zero-filled (already destroyed)
    // image is indistinguishable from a padded one by trimming alone. Pick the
    // candidate whose length matches the declared geometry — that is the only
    // signal that actually knows where the samples end.
    const candidates = [];
    if (Number.isInteger(occ.dataEnd)) candidates.push(occ.dataEnd);
    if (Number.isInteger(occ.dataEndFull) && occ.dataEndFull !== occ.dataEnd) {
      candidates.push(occ.dataEndFull);
    }

    if (!Number.isInteger(start) || start < 0 || start > bytes.length || candidates.length === 0) {
      records.push({
        codec: 'inline-unlocated',
        fillConfirmed: false,
        pixels: 0,
        reason: 'the inline image sample span could not be located in the content stream',
      });
      continue;
    }

    const end = candidates.find((c) => c > start && c <= bytes.length && c - start === info.expected);
    if (end === undefined) {
      records.push({
        codec: 'inline-size-mismatch',
        fillConfirmed: false,
        pixels: 0,
        reason: 'inline image sample data length does not match its declared dimensions',
      });
      continue;
    }

    const replacement = Uint8Array.from(bytes.subarray(start, end));
    let written = 0;
    for (const box of boxes) written += fillBox(replacement, info, box, DEFAULT_FILL);
    if (written === 0) continue;

    edits.push({ start, end, replacement, info, boxes, written });
  }

  if (edits.length === 0) return { bytes, records };

  const out = Uint8Array.from(bytes);
  for (const e of edits) out.set(e.replacement, e.start);

  // Confirm against the bytes that will actually ship.
  for (const e of edits) {
    const slice = out.subarray(e.start, e.end);
    records.push({
      codec: 'inline',
      fillConfirmed: samplesAreClear(slice, e.info, e.boxes),
      pixels: e.written,
      reason: undefined,
    });
  }

  return { bytes: out, records };
}

/**
 * Apply page-space redaction rectangles to every image XObject occurrence.
 *
 * Only occurrences the redaction actually touches produce a record.
 *
 * @returns {Promise<Array<{codec:string, fillConfirmed:boolean, pixels:number, reason?:string}>>}
 */
export async function redactPageImages(doc, images, rects) {
  const results = [];
  if (!Array.isArray(images) || images.length === 0) return results;
  if (!Array.isArray(rects) || rects.length === 0) return results;

  for (const occ of images) {
    if (occ.kind !== 'xobject') continue;
    const r = await redactImageStream(doc, occ.stream, rects, occ.ctm);
    if (r) results.push(r);
  }
  return results;
}
