// CLI contract test.
//
// The other suites exercise the engine in-process. This one spawns the actual
// binary and judges what a user sees: the exit code, whether an output file was
// produced, and whether the report leaked a value. Those three are the whole
// contract — a CLI that exits 0 on a file that still contains the removed
// value is a security defect no unit test of src/engine.js would catch.
//
// Fixtures are synthetic and written to an OS temp directory, never into the
// repository, so a failed run cannot leave a redacted artefact behind.

import { spawnSync } from 'node:child_process';
import { mkdtemp, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { access } from 'node:fs/promises';

import { basicText, imageXObject, encryptedDoc, buildDoc, serializeDoc } from './helpers/fixtures.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = join(HERE, '..', 'bin', 'redactlocal.mjs');

const EXIT = {
  VERIFIED: 0, FAILED: 1, UNSUPPORTED: 2, INCOMPLETE: 3, USAGE: 64, DATAERR: 65,
};

let problems = 0;
let passed = 0;

function check(name, condition, detail) {
  if (condition) {
    passed++;
    return;
  }
  problems++;
  console.log(`FAIL  ${name}${detail ? ' — ' + detail : ''}`);
}

function note(name, detail) {
  console.log(`note  ${name}${detail ? ' — ' + detail : ''}`);
}

/** Run the CLI without a shell, so arguments can never be reinterpreted. */
function run(args) {
  const r = spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    windowsHide: true,
  });
  return { code: r.status, out: r.stdout || '', err: r.stderr || '' };
}

async function exists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * A document whose page text is redactable but whose content stream also
 * carries the same value in a PDF comment. Comments are legal PDF and are
 * preserved by most writers; if one survives, the raw-byte scan must catch it
 * and the run must refuse to write. This is the only way to provoke a genuine
 * FAILED from the outside, and it is a real leak: comments are served verbatim
 * by anything that hands out the original bytes.
 */
function commentLeak(secret) {
  const built = buildDoc([{
    content:
      `% archival note ${secret}\n` +
      'BT /F1 12 Tf 72 700 Td (Body text) Tj ET\n' +
      `BT /F1 12 Tf 72 680 Td (${secret}) Tj ET`,
  }]);
  return serializeDoc(built);
}

const dir = await mkdtemp(join(tmpdir(), 'redactlocal-cli-'));

try {
  const text = basicText();
  const secret = text.secrets[0];
  const image = imageXObject();

  const inputPath = join(dir, 'input.pdf');
  const outPath = join(dir, 'out.pdf');
  const reportPath = join(dir, 'report.json');
  const imagePath = join(dir, 'image.pdf');
  const leakPath = join(dir, 'leak.pdf');
  await writeFile(inputPath, text.bytes);
  await writeFile(imagePath, image.bytes);
  await writeFile(leakPath, commentLeak(secret));

  // ---- 1. A successful redaction verifies, writes its output, and reports it.
  {
    const r = run(['redact', inputPath, '--out', outPath, '-t', secret, '--report', reportPath]);
    check('redact exits VERIFIED', r.code === EXIT.VERIFIED, `exit ${r.code}: ${r.err.trim()}`);
    check('redact writes the output PDF', await exists(outPath));
    if (await exists(outPath)) {
      const written = await readFile(outPath);
      check('output does not contain the removed value',
        !written.toString('latin1').includes(secret));
    }
    const report = JSON.parse(await readFile(reportPath, 'utf8'));
    check('report status is VERIFIED', report.status === 'VERIFIED', report.status);
    check('report binds to the output by hash',
      typeof report.documentId === 'string' && report.documentId.length === 64);
    check('report records the source hash',
      typeof report.sourceDocumentId === 'string' && report.sourceDocumentId.length === 64);
    check('report carries a process timestamp',
      typeof report.timestamp === 'string' && report.timestamp.includes('T'));
    check('report records the engine and policy versions',
      typeof report.engineVersion === 'string' && typeof report.policyVersion === 'string');
    check('report lists the fourteen checks', report.checks.length >= 14, `${report.checks.length}`);
    check('report summary counts what ran',
      report.summary.checksExecuted === report.checks.length
      && report.summary.checksPassed + report.summary.checksFailed
         + report.summary.checksIncomplete + report.summary.checksUnsupported
         === report.checks.length,
      JSON.stringify(report.summary));
    check('every check passed on a clean redaction',
      report.summary.checksPassed === report.checks.length, JSON.stringify(report.summary));
    check('report never contains the removed value', !JSON.stringify(report).includes(secret));
  }

  // ---- 2. Verifying an unredacted original must FAIL, and must say why.
  {
    const v = run(['verify', inputPath, '-t', secret]);
    check('verify FAILS on an unredacted file', v.code === EXIT.FAILED, `exit ${v.code}`);
    check('the failure names independent checks',
      /text-extraction/.test(v.out) && /raw-byte-scan/.test(v.out));
    check('the failure does not echo the value', !v.out.includes(secret));
  }

  // ---- 3. Fail closed: a PDF that still leaks must not be written.
  {
    const leakOut = join(dir, 'leak-out.pdf');
    const r = run(['redact', leakPath, '--out', leakOut, '-t', secret]);
    if (r.code === EXIT.VERIFIED) {
      // The writer stripped the comment. That is a better outcome than the one
      // this test was built to catch, but then the policy is untested here and
      // saying so is the honest thing to do.
      note('fail-closed policy', 'comment was stripped by the writer; leak path not exercised');
      check('a cleaned leak is still free of the value',
        !(await readFile(leakOut)).toString('latin1').includes(secret));
    } else {
      check('a leaking redaction exits FAILED', r.code === EXIT.FAILED, `exit ${r.code}`);
      check('a failed run writes no PDF', !(await exists(leakOut)));
      check('a failed run says so on stderr', /No output was written/.test(r.err));
      check('a failed run still reports what failed', /FAIL/.test(r.out));
    }
  }

  // ---- 4. Regex-only redaction is UNSUPPORTED, never VERIFIED.
  {
    const rePath = join(dir, 're-out.pdf');
    const r = run(['redact', inputPath, '--out', rePath, '--pattern', 'jane\\.doe@example\\.com']);
    check('regex-only exits UNSUPPORTED', r.code === EXIT.UNSUPPORTED, `exit ${r.code}`);
    check('regex-only output is still written', await exists(rePath));
    check('regex-only explains the limitation', /regular expressions only/i.test(r.out));
  }

  // ---- 5. An image nothing was asked to redact, and no OCR examined, is
  //         INCOMPLETE — never a confident VERIFIED.
  {
    const r = run(['verify', imagePath]);
    check('image-only verify exits INCOMPLETE', r.code === EXIT.INCOMPLETE, `exit ${r.code}`);
    check('image-only verify admits no OCR scan ran',
      /no OCR-layer scan was performed/.test(r.out));
    check('image-only verify warns about baked-in text', /Image text may remain/.test(r.out));
  }

  // ---- 6. Usage errors exit 64 and never touch the filesystem.
  {
    const cases = [
      ['redact without --out', ['redact', inputPath]],
      ['--out equal to the input', ['redact', inputPath, '--out', inputPath, '-t', secret]],
      ['empty selection', ['redact', inputPath, '--out', join(dir, 'x.pdf')]],
      ['malformed pattern', ['redact', inputPath, '--out', join(dir, 'y.pdf'), '--pattern', '(']],
      ['missing input', ['redact', join(dir, 'nope.pdf'), '--out', join(dir, 'z.pdf'), '-t', 'x']],
      ['unknown command', ['bogus-command']],
      ['malformed --rect', ['redact', inputPath, '--out', join(dir, 'r.pdf'), '--rect', 'not-a-rect']],
      ['zero-area --rect', ['redact', inputPath, '--out', join(dir, 'r2.pdf'), '--rect', '1:10,10,0,5']],
    ];
    for (const [label, args] of cases) {
      const r = run(args);
      check(`${label} is a usage error`, r.code === EXIT.USAGE, `exit ${r.code}`);
    }
    check('a usage error writes no output file', !(await exists(join(dir, 'x.pdf'))));
  }

  // ---- 7. Inspect reports the selection and writes nothing.
  {
    const before = (await readdir(dir)).length;
    const r = run(['inspect', inputPath, '-t', secret, '--json']);
    const parsed = JSON.parse(r.out);
    const after = (await readdir(dir)).length;
    check('inspect exits 0', r.code === 0, `exit ${r.code}`);
    check('inspect counts the matches', parsed.totals.matches > 0, `${parsed.totals.matches}`);
    check('inspect reports the glyph count', parsed.totals.glyphs > 0, `${parsed.totals.glyphs}`);
    check('inspect writes no file', before === after);
  }

  // ---- 8. Errors never echo a term to stderr or stdout.
  {
    const r = run(['redact', join(dir, 'nope.pdf'), '--out', join(dir, 'w.pdf'),
      '-t', 'super-secret-value']);
    check('an error does not echo the term', !r.err.includes('super-secret-value'));
    check('an error does not echo the term on stdout', !r.out.includes('super-secret-value'));
  }

  // ---- 9. A file that is not a readable PDF is a data error, not a crash.
  //
  // These four inputs each fail for a different reason and each must arrive at
  // exit 65. Before the engine threw typed errors, every one of them reached
  // the catch-all and exited 70 — the status reserved for the tool itself
  // breaking — so a user with a truncated download was told to file a bug
  // report. 65 is sysexits EX_DATAERR: the input is malformed.
  {
    const cases = [
      ['empty file', Buffer.alloc(0)],
      ['plain text', Buffer.from('this is not a PDF at all, just some prose\n')],
      ['header only', Buffer.from('%PDF-1.7\n')],
      ['truncated mid-xref', text.bytes.subarray(0, Math.floor(text.bytes.length * 0.6))],
    ];
    for (const [label, bytes] of cases) {
      const badPath = join(dir, `notpf-${label.replace(/\W+/g, '-')}.pdf`);
      await writeFile(badPath, bytes);
      const badOut = join(dir, `notpdf-out-${label.replace(/\W+/g, '-')}.pdf`);
      const r = run(['redact', badPath, '--out', badOut, '-t', secret]);
      check(`${label} exits DATAERR`, r.code === EXIT.DATAERR, `exit ${r.code}: ${r.err.trim()}`);
      check(`${label} writes no output`, !(await exists(badOut)));
      check(`${label} reports an error, not a stack trace`, /^error: /.test(r.err), r.err.trim());
      check(`${label} does not leak the term`, !r.err.includes(secret) && !r.out.includes(secret));
    }
  }

  // ---- 10. An encrypted document is declined by name, not treated as a crash.
  //
  // The engine refuses encrypted input deliberately — the redaction cannot be
  // verified without the plaintext. That is an unsupported structure (2), not
  // an internal failure (70), and the message must say what to do next.
  {
    const enc = encryptedDoc();
    const encPath = join(dir, 'encrypted.pdf');
    const encOut = join(dir, 'encrypted-out.pdf');
    await writeFile(encPath, enc.bytes);
    const r = run(['redact', encPath, '--out', encOut, '-t', enc.secrets[0]]);
    check('an encrypted document exits UNSUPPORTED', r.code === EXIT.UNSUPPORTED, `exit ${r.code}`);
    check('an encrypted document is declined by name', /encrypted/i.test(r.err), r.err.trim());
    check('an encrypted document writes no output', !(await exists(encOut)));
  }

  console.log(`${passed} passed, ${problems} failed  — CLI contract`);
} finally {
  // The directory holds documents that were deliberately redacted; it goes
  // whether or not the assertions held.
  await rm(dir, { recursive: true, force: true });
}

process.exitCode = problems === 0 ? 0 : 1;
