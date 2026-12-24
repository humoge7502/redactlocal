// End-to-end pipeline test.
//
// Every previous suite proved one stage. This one runs the whole chain and
// judges only the artefact: the bytes that would be handed to a user.
//
// Three independent measures, because each can be individually fooled:
//
//   1. Re-extract text from the OUTPUT and look for the secret. This is what a
//      human or a downstream parser sees.
//   2. Decode every stream in the OUTPUT and look for the secret. This catches
//      content that no longer renders but still ships.
//   3. Search the OUTPUT's raw bytes. This catches text left in an orphaned
//      object that the writer was supposed to drop.
//
// The fixture's `textSecrets` must fail all three. `hiddenSecrets` never render
// as page text, so they are only required to fail (2) and (3) — a metadata
// string has no business being asked of a text extractor.

import { allFixtures } from './helpers/fixtures.mjs';
import { redactDocument } from '../src/engine.js';
import { verifyBytes, STATUS } from '../src/verify/verify.js';
import { readDocument, expandCompressedObjectStreams } from '../src/core/document.js';
import { decodeStream } from '../src/core/filters.js';
import { extractGlyphs } from '../src/text/extractor.js';
import { isStream } from '../src/core/objects.js';

function latin1(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 8192) {
    const end = Math.min(i + 8192, bytes.length);
    let chunk = '';
    for (let j = i; j < end; j++) chunk += String.fromCharCode(bytes[j]);
    s += chunk;
  }
  return s;
}

/** Extract all page text from output bytes, using the same path a reader would. */
async function outputText(bytes) {
  const doc = readDocument(bytes);
  await expandCompressedObjectStreams(doc);
  const pages = doc.getPages();
  const parts = [];
  for (const page of pages) {
    const { glyphs } = await extractGlyphs(doc, page, {
      includeAnnotations: true,
      includeForms: true,
      includeInvisible: true,
    });
    parts.push(glyphs.map((g) => g.text).join(''));
  }
  return parts.join('\n');
}

/** Decode every non-image stream in the output and return it as text. */
async function outputStreams(bytes) {
  const doc = readDocument(bytes);
  await expandCompressedObjectStreams(doc);
  const parts = [];
  for (const [, entry] of doc.objects) {
    const v = entry.value;
    if (!isStream(v)) continue;
    try {
      const d = await decodeStream(v, (x) => doc.resolve(x));
      if (d instanceof Uint8Array) parts.push(latin1(d));
    } catch {
      // An undecodable stream is reported by the verifier's own check; here we
      // only need the streams that CAN be read.
    }
  }
  return parts.join('\n');
}

const fixtures = await allFixtures();
let problems = 0;
let checked = 0;

for (const f of fixtures) {
  // Encryption is refused at parse time by design; asserted separately below.
  if (f.name === 'encrypted') continue;
  checked++;

  const textSecrets = Array.isArray(f.textSecrets) ? f.textSecrets : [];
  const hiddenSecrets = Array.isArray(f.hiddenSecrets) ? f.hiddenSecrets : [];
  const allSecrets = [...textSecrets, ...hiddenSecrets];
  if (allSecrets.length === 0) {
    // No secrets: the run must still produce a parseable file.
    const out = await redactDocument(f.bytes, { terms: [] });
    const doc = readDocument(out.bytes);
    if (doc.getPages().length === 0) {
      problems++;
      console.log(`PROBLEM ${f.name}: output has no pages`);
    } else {
      console.log(`ok      ${f.name} — no secrets; output parses, ${out.bytes.length} bytes`);
    }
    continue;
  }

  const result = await redactDocument(f.bytes, { terms: textSecrets, verifySecrets: hiddenSecrets });
  const failures = [];

  const text = await outputText(result.bytes);
  const streams = await outputStreams(result.bytes);
  const raw = latin1(result.bytes);

  for (const s of textSecrets) {
    if (text.includes(s)) failures.push(`text secret still extractable: ${JSON.stringify(s.slice(0, 24))}`);
  }
  for (const s of allSecrets) {
    if (streams.includes(s)) failures.push(`secret still in a decoded stream: ${JSON.stringify(s.slice(0, 24))}`);
    if (raw.includes(s)) failures.push(`secret still in raw bytes: ${JSON.stringify(s.slice(0, 24))}`);
  }

  // The report must not be able to claim cleanliness over a leak, and — just as
  // important — must not report FAILED for a redaction that demonstrably worked.
  // A status that fires on success is a status nobody can act on.
  if (failures.length === 0 && result.report.status === STATUS.FAILED) {
    const failedChecks = result.report.checks
      .filter((c) => c.status === STATUS.FAILED)
      .map((c) => c.id);
    failures.push(`report reported FAILED for a clean output: [${failedChecks.join(', ')}]`);
  }

  if (failures.length) {
    problems++;
    console.log(`PROBLEM ${f.name} — report ${result.report.status}, removed ${result.removedGlyphs}`);
    for (const x of failures) console.log(`          ${x}`);
  } else {
    const failedChecks = result.report.checks
      .filter((c) => c.status !== STATUS.VERIFIED)
      .map((c) => `${c.id}:${c.status}`);
    console.log(`ok      ${f.name} — ${result.removedGlyphs} glyph(s), report ${result.report.status}`
      + (failedChecks.length ? ` [${failedChecks.join(', ')}]` : ''));
  }
}

// Encryption must be refused, never silently processed.
{
  const enc = fixtures.find((f) => f.name === 'encrypted');
  if (enc) {
    let refused = false;
    try {
      await redactDocument(enc.bytes, { terms: enc.secrets || [] });
    } catch (err) {
      refused = err && (err.code === 'ENCRYPTED' || err.name === 'EncryptedDocumentError');
    }
    if (!refused) {
      problems++;
      console.log('PROBLEM encrypted: document was processed instead of refused');
    } else {
      console.log('ok      encrypted — refused at parse');
    }
  }
}

console.log(`\n${checked} fixture(s) through the full pipeline, ${problems} problem(s)`);
process.exit(problems === 0 ? 0 : 1);
