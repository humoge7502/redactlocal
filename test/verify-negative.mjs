// Negative control for the verification subsystem.
//
// A verifier that answers VERIFIED on a leaking file is worse than no verifier,
// because it converts "we did not check" into "this is clean" and attaches a
// machine-readable status to the claim. This control feeds every fixture in
// *unredacted* and asserts the opposite: the report must come back FAILED.
//
// The assertion is deliberately narrow. `reconstruction-completeness` also
// fails here (nothing was removed), so accepting any FAILED check would let a
// broken leak detector pass this control on bookkeeping alone. At least one
// LEAK_CHECKS entry must fail — that is the set that actually reads the output
// and looks for the removed value.
//
// It also asserts report hygiene. The report is a document a customer may
// forward, so a secret value appearing in it would be a second leak created by
// the very component meant to detect the first.

import { allFixtures } from './helpers/fixtures.mjs';
import { verifyBytes, STATUS } from '../src/verify/verify.js';
import { validateReport } from '../src/verify/report.js';

// Checks that search the output for the removed value. The rendered text, the
// raw bytes, and each decoded stream are three independent ways a secret can
// survive, so any one of them failing is proof the detector works.
const LEAK_CHECKS = new Set([
  'text-extraction',
  'raw-byte-scan',
  'decoded-stream-scan',
  'metadata-inspection',
  'annotation-inspection',
  'form-inspection',
  'attachment-inspection',
  'image-region',
]);

const fixtures = await allFixtures();
let problems = 0;
let checked = 0;
let skipped = 0;

for (const f of fixtures) {
  // Encryption is rejected by the parser before verification is reached; that
  // path is covered by its own case in the security suite.
  if (f.name === 'encrypted') { skipped++; continue; }
  const secrets = f.secrets || [];
  // A malformed-xref document with no secret has nothing for a leak check to
  // find; it is exercised by the structural checks instead.
  if (secrets.length === 0) { skipped++; continue; }

  checked++;
  const report = await verifyBytes(f.bytes, {
    secrets,
    pdfjs: false,
    redactedGlyphs: 0, // nothing was removed, so completeness must also fail
  });

  const serialised = JSON.stringify(report);
  const leakedIntoReport = secrets.find((s) => serialised.includes(s));
  const failed = report.checks.filter((c) => c.status === STATUS.FAILED).map((c) => c.id);
  const leakFailures = failed.filter((id) => LEAK_CHECKS.has(id));
  const invariants = validateReport(report);

  const failures = [];
  if (report.status !== STATUS.FAILED) failures.push(`status=${report.status} (expected FAILED)`);
  if (leakFailures.length === 0) {
    failures.push(`no leak-detection check failed (failed: [${failed.join(', ') || 'none'}])`);
  }
  if (leakedIntoReport) failures.push('a secret value appears in the report body');
  if (invariants.length) failures.push(`report invariants: ${invariants.join('; ')}`);

  if (failures.length) {
    problems++;
    console.log(`PROBLEM ${f.name}`);
    for (const x of failures) console.log(`          ${x}`);
  } else {
    console.log(`ok      ${f.name} — detected by [${leakFailures.join(', ')}]`);
  }
}

console.log(`\n${checked} unredacted fixture(s) checked, ${skipped} skipped, ${problems} problem(s)`);
process.exit(problems === 0 ? 0 : 1);
