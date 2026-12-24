// Image pixel-destruction test.
//
// The governing requirement is explicit: "If a region is redacted, ensure the
// original pixels cannot be recovered from the exported PDF. Do not simply draw
// a black rectangle over the original image."
//
// A black rectangle would pass a visual check and change nothing here, because
// this reads the SAMPLE BYTES back out of the output file. If any original
// pixel value survives under the redaction rectangle, the test fails.

import { imageXObject } from './helpers/fixtures.mjs';
import { redactDocument } from '../src/engine.js';
import { readDocument, expandCompressedObjectStreams } from '../src/core/document.js';
import { decodeStream } from '../src/core/filters.js';
import { isStream, isName } from '../src/core/objects.js';

let problems = 0;
const fail = (msg) => { problems++; console.log(`PROBLEM ${msg}`); };

/** Pull the first /Subtype /Image stream out of a document. */
async function firstImage(bytes) {
  const doc = readDocument(bytes);
  await expandCompressedObjectStreams(doc);
  for (const [, entry] of doc.objects) {
    const v = entry.value;
    if (!isStream(v)) continue;
    const st = v.dict.get('Subtype');
    if (isName(st) && st.name === 'Image') {
      const data = await decodeStream(v, (x) => doc.resolve(x));
      return { stream: v, data };
    }
  }
  return null;
}

const fixture = imageXObject();
const before = await firstImage(fixture.bytes);
if (!before || !(before.data instanceof Uint8Array)) {
  fail('fixture image could not be read back before redaction');
} else {
  const original = before.data;
  console.log(`fixture image: ${original.length} sample bytes, distinct values ` +
    `[${[...new Set(original)].map((b) => '0x' + b.toString(16)).join(', ')}]`);

  // A rectangle that covers the whole 4x4 image (placed at 60,600 100x100) but
  // stops short of the caption text at y=700, so this test isolates the image
  // pass and does not also rewrite text.
  const result = await redactDocument(fixture.bytes, {
    rectsByPage: { 0: [{ x: 60, y: 600, w: 100, h: 95 }] },
  });

  const after = await firstImage(result.bytes);
  if (!after || !(after.data instanceof Uint8Array)) {
    fail('image could not be read back from the redacted output');
  } else {
    const data = after.data;
    const remaining = [...new Set(data)];
    const originalValuesLeft = remaining.filter((b) => original.includes(b) && b !== 0);

    console.log(`redacted image: ${data.length} sample bytes, distinct values ` +
      `[${remaining.map((b) => '0x' + b.toString(16)).join(', ')}]`);

    if (data.length !== original.length) {
      fail(`sample count changed: ${original.length} -> ${data.length}`);
    }
    if (originalValuesLeft.length) {
      fail(`original pixel value(s) survive under the redaction: ` +
        `[${originalValuesLeft.map((b) => '0x' + b.toString(16)).join(', ')}]`);
    }
    if (!remaining.every((b) => b === 0)) {
      fail('not every sample under the fully-covering rectangle was overwritten');
    }
  }

  // The run must report the overwrite honestly.
  const imgCheck = result.report.checks.find((c) => c.id === 'image-region');
  if (!imgCheck) {
    fail('report has no image-region check');
  } else if (imgCheck.status !== 'VERIFIED') {
    fail(`image-region check reported ${imgCheck.status}: ${imgCheck.detail}`);
  } else {
    console.log(`report: ${imgCheck.status} — ${imgCheck.detail}`);
  }

  // A redaction that leaves the caption text alone must not have removed text.
  if (result.removedGlyphs !== 0) {
    fail(`unrelated text was removed: ${result.removedGlyphs} glyph(s)`);
  }
}

console.log(`\n${problems} problem(s)`);
process.exit(problems === 0 ? 0 : 1);
