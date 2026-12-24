// Inline-image pixel destruction.
//
// Inline images are the channel a naive redactor forgets. They are not objects
// in the file's object graph, so rewriting /Contents or sweeping unreachable
// objects cannot touch them — their pixels sit as raw bytes between `ID` and
// `EI` inside a content stream. Covering them with a drawn rectangle leaves the
// photograph recoverable by anyone who decompresses that stream.
//
// This test is the mirror image of test/image-redaction.mjs:
//
//   image-redaction.mjs  rectangles the XObject, asserts its samples are gone
//                        and the inline neighbour is untouched
//   inline-image.mjs     rectangles the INLINE image, asserts its samples are
//                        gone inside the content stream and the XObject
//                        neighbour is untouched
//
// Together they prove the two passes are independent and neither over-reaches.
// The assertions read SAMPLE BYTES out of the output file, so a black overlay
// would fail: it changes nothing about the bytes.

import { imageXObject } from './helpers/fixtures.mjs';
import { redactDocument } from '../src/engine.js';
import { readDocument, expandCompressedObjectStreams } from '../src/core/document.js';
import { decodeStream } from '../src/core/filters.js';
import { parseContentStream } from '../src/text/content.js';
import { isStream, isName } from '../src/core/objects.js';

let problems = 0;
const fail = (msg) => { problems++; console.log(`PROBLEM ${msg}`); };

// Byte-exact latin-1 codecs. TextDecoder('latin1') is actually Windows-1252,
// which maps 0x80..0x9f to unrelated code points — using it here would corrupt
// the very sample bytes this test exists to inspect. A string is only a
// transport for bytes in this file; it never means characters.
function latin1Text(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 8192) {
    const end = Math.min(i + 8192, bytes.length);
    let chunk = '';
    for (let j = i; j < end; j++) chunk += String.fromCharCode(bytes[j]);
    s += chunk;
  }
  return s;
}

function latin1Bytes(str) {
  const out = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i++) out[i] = str.charCodeAt(i) & 0xff;
  return out;
}

/** The page's decoded content stream, as a reader would obtain it. */
async function pageContent(bytes) {
  const doc = readDocument(bytes);
  await expandCompressedObjectStreams(doc);
  const page = doc.getPages()[0];
  if (!page) return null;
  const contents = doc.resolve(page.dict.get('Contents'));
  if (!isStream(contents)) return null;
  const decoded = await decodeStream(contents, (v) => doc.resolve(v));
  return decoded instanceof Uint8Array ? decoded : null;
}

/** The raw sample bytes of the first inline image in a content stream. */
function inlineSamples(content) {
  if (!content) return null;
  const ops = parseContentStream(content);
  for (const op of ops) {
    if (op.op !== 'BI') continue;
    const [, dataStart, dataEnd] = op.args;
    if (!Number.isInteger(dataStart) || !Number.isInteger(dataEnd)) continue;
    if (dataStart < 0 || dataEnd <= dataStart || dataEnd > content.length) continue;
    return content.subarray(dataStart, dataEnd);
  }
  return null;
}

/** The first /Subtype /Image XObject's sample bytes. */
async function xobjectSamples(bytes) {
  const doc = readDocument(bytes);
  await expandCompressedObjectStreams(doc);
  for (const [, entry] of doc.objects) {
    const v = entry.value;
    if (!isStream(v)) continue;
    const st = v.dict.get('Subtype');
    if (isName(st) && st.name === 'Image') {
      const data = await decodeStream(v, (x) => doc.resolve(x));
      return data instanceof Uint8Array ? data : null;
    }
  }
  return null;
}

const fixture = imageXObject();

// --- Sanity: the fixture must actually contain what this test claims.
const beforeContent = await pageContent(fixture.bytes);
const beforeInline = inlineSamples(beforeContent);
const beforeXObject = await xobjectSamples(fixture.bytes);

if (!beforeInline) {
  fail('the fixture has no locatable inline image — this test would prove nothing');
} else if (!beforeXObject) {
  fail('the fixture has no image XObject');
} else {
  console.log(`fixture inline samples: ${beforeInline.length} byte(s), ` +
    `values [${[...new Set(beforeInline)].map((b) => '0x' + b.toString(16)).join(', ')}]`);
  console.log(`fixture XObject samples: ${beforeXObject.length} byte(s), ` +
    `values [${[...new Set(beforeXObject)].map((b) => '0x' + b.toString(16)).join(', ')}]`);

  // The inline image is placed by `50 0 0 50 300 600 cm`, so it covers
  // x 300..350, y 600..650. This rectangle covers it and nothing else — in
  // particular it does not reach the XObject at x 60..160 or the caption at
  // y=700, so the only thing the engine may touch is the inline samples.
  const rect = { x: 300, y: 600, w: 50, h: 50 };

  const result = await redactDocument(fixture.bytes, { rectsByPage: { 0: [rect] } });

  const afterContent = await pageContent(result.bytes);
  const afterInline = inlineSamples(afterContent);
  const afterXObject = await xobjectSamples(result.bytes);

  if (!afterInline) {
    fail('the inline image no longer parses out of the output content stream');
  } else {
    const values = [...new Set(afterInline)];
    console.log(`redacted inline samples: ${afterInline.length} byte(s), ` +
      `values [${values.map((b) => '0x' + b.toString(16)).join(', ')}]`);

    if (afterInline.length !== beforeInline.length) {
      fail(`inline sample count changed: ${beforeInline.length} -> ${afterInline.length} `
        + '(the splice must be length-preserving)');
    }

    // The load-bearing assertion. If any original sample value survives, the
    // image was covered rather than destroyed.
    const survivors = [...beforeInline].filter((b, i) => afterInline[i] === b && b !== 0);
    if (survivors.length) {
      fail(`${survivors.length} original inline sample(s) survive under the redaction`);
    }
    if (!values.every((b) => b === 0)) {
      fail(`not every inline sample was overwritten: [${values.map((b) => '0x' + b.toString(16)).join(', ')}]`);
    }
  }

  // The XObject is outside the rectangle: its pixels must be untouched.
  if (!afterXObject) {
    fail('the XObject no longer parses out of the output');
  } else {
    const changed = afterXObject.some((b, i) => beforeXObject[i] !== b);
    if (changed) {
      fail('the XObject was altered by a rectangle that does not cover it');
    } else {
      console.log(`untouched XObject: ${afterXObject.length} byte(s) unchanged`);
    }
  }

  // --- The report must confirm the one region it was asked to destroy.
  const imgCheck = result.report.checks.find((c) => c.id === 'image-region');
  if (!imgCheck) {
    fail('report has no image-region check');
  } else if (imgCheck.status !== 'VERIFIED') {
    fail(`image-region reported ${imgCheck.status}: ${imgCheck.detail}`);
  } else {
    console.log(`report: ${imgCheck.status} — ${imgCheck.detail}`);
  }

  // A rectangle over an image must not remove text glyphs.
  if (result.removedGlyphs !== 0) {
    fail(`the image rectangle removed ${result.removedGlyphs} text glyph(s)`);
  }

  // --- Refusing a filtered inline image must be reported, never silent.
  //
  // The same fixture with a Flate filter on the inline image cannot be
  // length-preservingly re-encoded, so the engine must say so rather than
  // leave the pixels in place and call the run clean.
  const filtered = imageXObject();
  const filteredText = new TextDecoder('latin1').decode(filtered.bytes);
  // Insert /F /Fl into the inline dict; the data stays the same length, so the
  // file still parses and only the refusal path changes.
  const patched = filteredText.replace('BI /W 2 /H 2 /BPC 8 /CS /G ID', 'BI /W 2 /H 2 /BPC 8 /CS /G /F /Fl ID');
  if (patched === filteredText) {
    fail('could not patch the fixture to carry a filtered inline image');
  } else {
    const filteredBytes = new TextEncoder().encode(patched);
    const filteredResult = await redactDocument(filteredBytes, { rectsByPage: { 0: [rect] } });
    const filteredCheck = filteredResult.report.checks.find((c) => c.id === 'image-region');
    const reported = filteredResult.unsupported.some((u) => /inline/i.test(u))
      || (filteredCheck && filteredCheck.status !== 'VERIFIED');
    if (!reported) {
      fail('a filtered inline image was neither destroyed nor reported — silent pass');
    } else {
      console.log(`filtered inline image refused honestly: image-region ${filteredCheck.status}`);
    }
  }
}

console.log(`\n${problems} problem(s)`);
process.exit(problems === 0 ? 0 : 1);
