// Consolidated security regression suite.
//
// The other suites answer "did this fixture leak". This one answers a
// different and stricter question: is the artefact itself well-formed enough
// that a leak could not hide in it.
//
// Four independent channels are searched for every declared secret, because
// each one can be individually fooled:
//
//   1. Text re-extracted from the output, the way a reader sees it.
//   2. Every stream in the output decoded and read as text — content that no
//      longer renders but still ships.
//   3. The output's raw bytes — text in an object the writer should have dropped.
//   4. The verification report itself — a report that quotes a secret becomes
//      the leak it was meant to document.
//
// Then the structural invariants:
//
//   - exactly one revision, no /Prev, no /Encrypt
//   - every object in the file reachable from the catalog (nothing orphaned)
//   - the report lists all fourteen required checks, one entry each
//   - the report is internally consistent, and never reports VERIFIED while
//     any check is INCOMPLETE or UNSUPPORTED
//
// A run that satisfies all of this can still be UNSUPPORTED or INCOMPLETE —
// that is honest. It cannot be quietly wrong.

import { allFixtures } from './helpers/fixtures.mjs';
import { redactDocument } from '../src/engine.js';
import { STATUS } from '../src/verify/verify.js';
import { validateReport } from '../src/verify/report.js';
import { readDocument, expandCompressedObjectStreams } from '../src/core/document.js';
import { decodeStream } from '../src/core/filters.js';
import { extractGlyphs } from '../src/text/extractor.js';
import { isArray, isDict, isRef, isStream } from '../src/core/objects.js';

/** The fourteen checks the governing specification names. */
const REQUIRED_CHECKS = [
  'text-extraction',
  'raw-byte-scan',
  'decoded-stream-scan',
  'metadata-inspection',
  'annotation-inspection',
  'form-inspection',
  'attachment-inspection',
  'image-region',
  'ocr-layer',
  'object-reachability',
  'incremental-history',
  'output-integrity',
  'independent-parser',
  'file-open',
];

let problems = 0;
let checked = 0;

const fail = (name, msg) => { problems++; console.log(`PROBLEM ${name}: ${msg}`); };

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

async function outputText(bytes) {
  const doc = readDocument(bytes);
  await expandCompressedObjectStreams(doc);
  const parts = [];
  for (const page of doc.getPages()) {
    const { glyphs } = await extractGlyphs(doc, page, {
      includeAnnotations: true,
      includeForms: true,
      includeInvisible: true,
    });
    parts.push(glyphs.map((g) => g.text).join(''));
  }
  return parts.join('\n');
}

async function outputStreams(bytes) {
  const doc = readDocument(bytes);
  await expandCompressedObjectStreams(doc);
  const parts = [];
  for (const [, entry] of doc.objects) {
    if (!isStream(entry.value)) continue;
    try {
      const d = await decodeStream(entry.value, (x) => doc.resolve(x));
      if (d instanceof Uint8Array) parts.push(latin1(d));
    } catch {
      // Undecodable streams are the verifier's problem; this channel only
      // reports what can actually be read.
    }
  }
  return parts.join('\n');
}

/** Objects reachable from the catalog, computed independently of the writer. */
function reachableFromRoot(doc) {
  const root = doc.root;
  if (!isRef(root)) return null;
  const seen = new Set();
  const stack = [root];
  while (stack.length) {
    const v = stack.pop();
    if (v === null || v === undefined) continue;
    if (isRef(v)) {
      if (seen.has(v.num)) continue;
      seen.add(v.num);
      const obj = doc.getObject(v.num);
      if (obj !== null && obj !== undefined) stack.push(obj);
      continue;
    }
    if (isArray(v)) { for (const item of v) stack.push(item); continue; }
    if (isDict(v)) { for (const [, item] of v.entries()) stack.push(item); continue; }
    if (isStream(v)) stack.push(v.dict);
  }
  return seen;
}

const fixtures = await allFixtures();

for (const f of fixtures) {
  // Encryption is refused at parse time by design; asserted on its own below.
  if (f.name === 'encrypted') continue;
  checked++;

  const textSecrets = Array.isArray(f.textSecrets) ? f.textSecrets : [];
  const hiddenSecrets = Array.isArray(f.hiddenSecrets) ? f.hiddenSecrets : [];
  const allSecrets = [...textSecrets, ...hiddenSecrets];

  const result = await redactDocument(f.bytes, {
    terms: textSecrets,
    verifySecrets: hiddenSecrets,
  });

  const before = problems;

  // ---- Channels 1..4: no secret survives anywhere, including in the report.
  const text = await outputText(result.bytes);
  for (const s of textSecrets) {
    if (text.includes(s)) fail(f.name, `text channel still yields ${JSON.stringify(s.slice(0, 24))}`);
  }
  const streams = await outputStreams(result.bytes);
  const raw = latin1(result.bytes);
  for (const s of allSecrets) {
    if (streams.includes(s)) fail(f.name, `stream channel still yields ${JSON.stringify(s.slice(0, 24))}`);
    if (raw.includes(s)) fail(f.name, `raw byte channel still yields ${JSON.stringify(s.slice(0, 24))}`);
  }

  const reportText = JSON.stringify(result.report);
  for (const s of allSecrets) {
    if (reportText.includes(s)) fail(f.name, 'the verification report quotes a redacted value');
  }

  // ---- Structure: one revision, no /Prev, no /Encrypt.
  if (raw.includes('/Prev')) fail(f.name, 'output trailer chains to a previous revision (/Prev)');
  if (raw.includes('/Encrypt')) fail(f.name, 'output carries an /Encrypt dictionary');

  const outDoc = readDocument(result.bytes);
  await expandCompressedObjectStreams(outDoc);
  if (outDoc.incrementalCount !== 0) {
    fail(f.name, `output contains ${outDoc.incrementalCount} incremental revision(s)`);
  }

  // ---- Reachability: nothing ships that the catalog cannot reach.
  const reachable = reachableFromRoot(outDoc);
  if (reachable === null) {
    fail(f.name, 'output has no /Root reference');
  } else {
    for (const [num] of outDoc.objects) {
      if (!reachable.has(num)) {
        fail(f.name, `object ${num} ships but is unreachable from the catalog`);
        break;
      }
    }
  }

  // ---- Report shape: all fourteen checks, exactly once each.
  const ids = new Set();
  for (const c of result.report.checks) {
    if (ids.has(c.id)) fail(f.name, `report lists check ${c.id} more than once`);
    ids.add(c.id);
  }
  for (const id of REQUIRED_CHECKS) {
    if (!ids.has(id)) fail(f.name, `report is missing check ${id}`);
  }

  // ---- Report consistency: monotonic, self-validating, never overclaiming.
  for (const v of validateReport(result.report)) fail(f.name, `report invalid: ${v}`);

  const notVerified = result.report.checks.filter((c) => c.status !== STATUS.VERIFIED);
  if (result.report.status === STATUS.VERIFIED && notVerified.length > 0) {
    fail(f.name, `report claims VERIFIED with ${notVerified.length} check(s) not verified`);
  }
  for (const c of notVerified) {
    if (!Object.values(STATUS).includes(c.status)) {
      fail(f.name, `check ${c.id} has an unrecognised status ${JSON.stringify(c.status)}`);
    }
  }

  if (problems === before) {
    const tail = notVerified.length
      ? ` [${notVerified.map((c) => `${c.id}:${c.status}`).join(', ')}]`
      : '';
    console.log(`ok      ${f.name} — ${result.removedGlyphs} glyph(s) removed, report ${result.report.status}${tail}`);
  }
}

// ---- Negative control.
//
// Every assertion above is of the form "this channel does NOT contain the
// secret". A detector that always returns nothing would satisfy all of them and
// prove nothing. So run the same channel readers against the UNREDACTED input
// and require each declared text secret to be found. If this block ever stops
// firing, the suite has gone blind and the green results above are worthless.
{
  const control = fixtures.find((f) => f.name === 'basic-text' && (f.textSecrets || []).length > 0);
  if (!control) {
    fail('control', 'no fixture with a declared text secret to validate the detectors');
  } else {
    const secret = control.textSecrets[0];
    const controlText = await outputText(control.bytes);
    const controlStreams = await outputStreams(control.bytes);
    const controlRaw = latin1(control.bytes);

    const seen = [];
    if (controlText.includes(secret)) seen.push('text');
    if (controlStreams.includes(secret)) seen.push('stream');
    if (controlRaw.includes(secret)) seen.push('raw');

    if (seen.length === 0) {
      fail('control', 'detectors found nothing in the unredacted fixture — the suite is blind');
    } else {
      console.log(`ok      control — detectors fire on unredacted input [${seen.join(', ')}]`);
    }
  }
}

// ---- Encrypted input must be refused, never processed.
{
  const enc = fixtures.find((f) => f.name === 'encrypted');
  if (!enc) {
    fail('encrypted', 'fixture is missing from the suite');
  } else {
    let refused = false;
    try {
      await redactDocument(enc.bytes, { terms: enc.secrets || [] });
    } catch (err) {
      refused = err && (err.code === 'ENCRYPTED' || err.name === 'EncryptedDocumentError');
    }
    if (!refused) fail('encrypted', 'document was processed instead of refused');
    else console.log('ok      encrypted — refused at parse');
  }
}

console.log(`\n${checked} fixture(s) held to the artefact invariants, ${problems} problem(s)`);
process.exit(problems === 0 ? 0 : 1);
