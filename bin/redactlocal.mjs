#!/usr/bin/env node
// RedactLocal command line.
//
// This is the Community-edition entry point: everything runs on the local
// machine, nothing is uploaded, and the tool exits with a code that encodes the
// verification verdict rather than a generic success/failure. A CI job has to
// be able to tell "the document is clean" from "clean as far as we could check"
// from "a redacted value is still readable".
//
// Exit codes (sysexits.h for the non-verdict cases, so 1-3 stay free to mean
// security state):
//    0  VERIFIED      every applicable check ran and passed
//    1  FAILED        a redacted value survived into the output
//    2  UNSUPPORTED   a structure in the document could not be handled safely
//    3  INCOMPLETE    some check could not run; the output is not disproven
//   64  usage error   bad arguments, missing input, unreadable file
//   65  bad data      the input is not a readable PDF (empty, truncated,
//                     malformed, no header). Distinct from 64 on purpose: a
//                     workflow that pointed at the wrong file should not look
//                     like a workflow that called the tool wrongly.
//   70  internal      an unexpected crash, or a verification report this
//                     build cannot read. A typed engine refusal never lands
//                     here; those map to 2 (UNSUPPORTED) or 65 by error code.
//
// Deliberately zero third-party dependencies. This process handles documents
// whose whole purpose is to be confidential; every package it loaded would be
// code running with access to those bytes. Node's own parseArgs and fs cover
// the entire surface.

import { parseArgs } from 'node:util';
import { readFile, writeFile, stat } from 'node:fs/promises';
import { resolve as resolvePath } from 'node:path';
import process from 'node:process';

import { redactDocument, analyseDocument } from '../src/engine.js';
import { verifyBytes, STATUS } from '../src/verify/verify.js';
import { validateReport, renderReportText, documentIdentifier } from '../src/verify/report.js';
import { LIMITS, LimitExceededError, ParseError, RedactLocalError } from '../src/limits.js';
import { ENGINE_VERSION } from '../src/version.js';

const EXIT = Object.freeze({
  VERIFIED: 0,
  FAILED: 1,
  UNSUPPORTED: 2,
  INCOMPLETE: 3,
  USAGE: 64,
  DATAERR: 65,
  INTERNAL: 70,
});

/**
 * Map an engine error code to the exit status that describes it.
 *
 * Before this table existed, every RedactLocalError — an encrypted document, a
 * file that is not a PDF at all, a filter the engine refuses by name — exited
 * 70, the code reserved for the tool itself crashing. That collapses three
 * different outcomes into the least useful one: the user is told to report a
 * bug when the correct answer is "this file cannot be processed, and here is
 * why". A fuzz run over mutated bytes is what surfaced it.
 */
const ERROR_EXIT = Object.freeze({
  ENCRYPTED: 2,          // a structure we decline to handle, not a crash
  UNSUPPORTED: 2,        // same
  LIMIT_EXCEEDED: 2,     // the document exceeds a ceiling this build enforces
  PARSE_ERROR: 65,       // the input is malformed; sysexits EX_DATAERR
  REPORT_INVALID: 70,    // our own verifier produced an inconsistent report
  VERIFICATION_FAILED: 70,
});

const USAGE = `RedactLocal ${ENGINE_VERSION} — local PDF redaction that deletes content.

Usage:
  redactlocal redact <input.pdf> --out <file> [selection] [options]
  redactlocal verify <input.pdf> [options]
  redactlocal inspect <input.pdf> [selection] [options]

Commands:
  redact    Remove the selected content and write a new PDF.
  verify    Run the 14-check verification against an existing PDF.
  inspect   Report what is on each page. Modifies nothing.

Selection (redact, inspect):
  -t, --term <text>        Literal string to find (or to require gone, for
                           verify). Repeatable.
      --term-file <path>   File with one literal per line; blank lines and
                           lines starting with # are ignored.
  -p, --pattern <regex>    JavaScript regular expression. Repeatable.
      --rect <p:x,y,w,h>   Manual rectangle in PDF points, origin bottom-left.
                           p is 1-based and defaults to page 1 when omitted.
                           Repeatable.
  -i, --ignore-case        Case-insensitive matching.

Output:
  -o, --out <path>         Output PDF. Required for redact.
      --report <path>      Write the verification report (JSON, or text if the
                           path ends in .txt).
      --json               Print the report as JSON instead of text.
      --quiet              Print nothing on success; errors still go to stderr.
      --no-pdfjs           Skip the independent-parser cross-check. The report
                           then records that check as not performed.

Common:
  -h, --help               Show this help.
  -V, --version            Print the engine version.

Exit codes:
  0 VERIFIED   1 FAILED   2 UNSUPPORTED   3 INCOMPLETE
  64 usage     65 the input is not a readable PDF     70 internal

On FAILED, the PDF is NOT written. A file that still contains the value it was
supposed to remove is not a deliverable; only the report is written.

Nothing leaves this machine. No command performs network access.
`;

/** A usage problem: printed without a stack trace, exits 64. */
class UsageError extends Error {}

function fail(message) {
  throw new UsageError(message);
}

/**
 * Read a file as bytes, refusing anything past the engine's input ceiling.
 *
 * The size is checked before the read allocation so an oversized file cannot
 * exhaust memory on the way to being rejected.
 *
 * Only "cannot open this path" is a usage error. An empty file and an
 * oversized file are conditions of the *input data*, and they exit through the
 * engine's own code path: a 0-byte file is a file that cannot be parsed
 * (EX_DATAERR, 65), and one past the ceiling is a limit this build enforces
 * (UNSUPPORTED, 2). Reporting either as a usage error told the caller their
 * command line was wrong when the command line was fine.
 */
async function readBytes(path) {
  let info;
  try {
    info = await stat(path);
  } catch {
    fail(`cannot read ${path}: no such file or not accessible`);
  }
  if (!info.isFile()) fail(`${path} is not a regular file`);
  if (info.size === 0) {
    throw new ParseError(`${path} is empty; there is no PDF to read`);
  }
  if (info.size > LIMITS.maxInputBytes) {
    throw new LimitExceededError(
      `${path} is ${info.size} bytes, above the ${LIMITS.maxInputBytes}-byte limit`,
    );
  }
  const buf = await readFile(path);
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

/** Collect repeated option values, tolerating absence. */
function many(values, name) {
  if (values === undefined) return [];
  const list = Array.isArray(values) ? values : [values];
  const out = [];
  for (const v of list) {
    if (typeof v !== 'string' || v.length === 0) fail(`--${name} needs a non-empty value`);
    out.push(v);
  }
  return out;
}

/**
 * Parse `page:x,y,w,h` (or bare `x,y,w,h` for page 1).
 *
 * Coordinates are PDF user space — origin bottom-left — which is the system the
 * extractor reports glyph boxes in. Stating it matters: a caller who assumes
 * top-left silently redacts the wrong band of the page.
 */
function parseRect(spec) {
  const m = /^(?:(\d+):)?\s*(-?[\d.]+)\s*,\s*(-?[\d.]+)\s*,\s*(-?[\d.]+)\s*,\s*(-?[\d.]+)$/
    .exec(spec.trim());
  if (!m) fail(`--rect expects page:x,y,w,h in PDF points, got ${JSON.stringify(spec)}`);
  const page = m[1] === undefined ? 1 : Number(m[1]);
  const [x, y, w, h] = [m[2], m[3], m[4], m[5]].map(Number);
  if (![x, y, w, h].every(Number.isFinite)) {
    fail(`--rect has a non-numeric coordinate: ${JSON.stringify(spec)}`);
  }
  if (page < 1) fail(`--rect page numbers are 1-based, got ${page}`);
  if (w <= 0 || h <= 0) fail(`--rect needs a positive width and height: ${JSON.stringify(spec)}`);
  return { page, rect: { x, y, w, h } };
}

/** Turn page-numbered rectangles into the engine's 0-based per-page map. */
function rectsByPage(specs) {
  const map = {};
  for (const { page, rect } of specs) {
    const key = page - 1;
    if (!Array.isArray(map[key])) map[key] = [];
    map[key].push(rect);
  }
  return map;
}

async function loadTerms(termValues, termFile) {
  const terms = many(termValues, 'term');
  if (termFile !== undefined) {
    let raw;
    try {
      raw = await readFile(termFile, 'utf8');
    } catch {
      fail(`cannot read --term-file ${termFile}`);
    }
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed === '' || trimmed.startsWith('#')) continue;
      terms.push(trimmed);
    }
  }
  return terms;
}

function compilePatterns(specs) {
  return many(specs, 'pattern').map((source) => {
    try {
      return new RegExp(source);
    } catch (err) {
      fail(`--pattern ${JSON.stringify(source)} is not a valid regular expression: ${err.message}`);
    }
  });
}

function renderJSON(report) {
  return JSON.stringify(report, null, 2);
}

/**
 * Validate the report before it is shown or written.
 *
 * A report that fails its own invariants means the verification layer is
 * broken, and a broken report must never reach a user's disk looking
 * authoritative. This throws rather than downgrading silently.
 */
function checkReport(report) {
  const problems = validateReport(report);
  if (problems.length > 0) {
    const detail = problems.map((p) => `  - ${p}`).join('\n');
    throw new RedactLocalError(
      `verification report failed its own invariants:\n${detail}`,
      'REPORT_INVALID',
    );
  }
  return report;
}

async function writeReportIfRequested(report, path) {
  if (path === undefined) return;
  const body = path.toLowerCase().endsWith('.txt')
    ? renderReportText(report) + '\n'
    : renderJSON(report) + '\n';
  await writeFile(path, body, 'utf8');
}

function emit(text, opts) {
  if (opts.quiet) return;
  process.stdout.write(text.endsWith('\n') ? text : text + '\n');
}

async function commandRedact(opts, positionals) {
  if (positionals.length > 2) fail(`redact takes one input file, got ${positionals.length - 1}`);
  const input = positionals[1];
  if (!input) fail('redact needs an input PDF');

  if (!opts.out) fail('redact needs --out <path>; the input is never overwritten in place');

  const inputPath = resolvePath(input);
  const outPath = resolvePath(opts.out);
  if (inputPath === outPath) {
    fail('--out must differ from the input; refusing to overwrite the original');
  }

  const terms = await loadTerms(opts.term, opts['term-file']);
  const patterns = compilePatterns(opts.pattern);
  const rectSpecs = many(opts.rect, 'rect').map(parseRect);

  if (terms.length === 0 && patterns.length === 0 && rectSpecs.length === 0) {
    fail('nothing selected: pass at least one --term, --pattern or --rect');
  }

  const bytes = await readBytes(inputPath);

  // A regex that matched text proves nothing about a *literal* being gone,
  // because "gone" is defined against a fixed value. With no literal to search
  // for, the leak checks would sweep an empty needle list and report "no
  // redacted value found" — a claim about a search nobody performed. Recording
  // the limitation keeps that from reading as a pass.
  const scopeLimitations = [];
  if (terms.length === 0 && patterns.length > 0) {
    scopeLimitations.push(
      'Redaction was driven by regular expressions only, so no literal value could be re-searched in the output; absence of the matched text is not independently confirmed',
    );
  }

  const result = await redactDocument(bytes, {
    terms,
    patterns,
    rectsByPage: rectsByPage(rectSpecs),
    caseSensitive: opts['ignore-case'] !== true,
    pdfjs: opts['no-pdfjs'] !== true,
    timestamp: new Date().toISOString(),
    sourceDocumentId: await documentIdentifier(bytes),
    scopeLimitations,
  });

  const report = checkReport(result.report);
  await writeReportIfRequested(report, opts.report);

  const printReport = () => {
    if (opts.json) process.stdout.write(renderJSON(report) + '\n');
    else emit(renderReportText(report), opts);
  };

  // Fail closed. A PDF that demonstrably still yields the removed value is not
  // a deliverable, and writing it would hand the user a file whose name and
  // provenance suggest safety it does not have.
  if (report.status === STATUS.FAILED) {
    process.stderr.write(
      'error: verification FAILED — a redacted value is still recoverable. '
      + 'No output was written.\n\n',
    );
    printReport();
    return EXIT.FAILED;
  }

  await writeFile(outPath, result.bytes);

  if (!opts.json) {
    emit(`Redacted ${input} -> ${opts.out}`, opts);
    emit(
      `${result.removedGlyphs} glyph(s) removed, ${result.matches} match(es), `
      + `${result.bytes.length} bytes written`,
      opts,
    );
    emit('', opts);
  }
  printReport();

  return EXIT[report.status] ?? EXIT.INTERNAL;
}

async function commandVerify(opts, positionals) {
  if (positionals.length > 2) fail(`verify takes one input file, got ${positionals.length - 1}`);
  const input = positionals[1];
  if (!input) fail('verify needs an input PDF');

  const bytes = await readBytes(resolvePath(input));
  const secrets = many(opts.term, 'term');

  const report = checkReport(await verifyBytes(bytes, {
    secrets,
    pdfjs: opts['no-pdfjs'] !== true,
    timestamp: new Date().toISOString(),
  }));

  await writeReportIfRequested(report, opts.report);

  if (opts.json) process.stdout.write(renderJSON(report) + '\n');
  else emit(renderReportText(report), opts);

  return EXIT[report.status] ?? EXIT.INTERNAL;
}

async function commandInspect(opts, positionals) {
  if (positionals.length > 2) fail(`inspect takes one input file, got ${positionals.length - 1}`);
  const input = positionals[1];
  if (!input) fail('inspect needs an input PDF');

  const terms = await loadTerms(opts.term, opts['term-file']);
  const patterns = compilePatterns(opts.pattern);

  const bytes = await readBytes(resolvePath(input));
  const pages = await analyseDocument(bytes, {
    terms,
    patterns,
    caseSensitive: opts['ignore-case'] !== true,
  });

  const id = await documentIdentifier(bytes);
  const totals = pages.reduce((acc, p) => ({
    glyphs: acc.glyphs + p.glyphs,
    matches: acc.matches + p.matches,
    images: acc.images + p.images,
  }), { glyphs: 0, matches: 0, images: 0 });

  if (opts.json) {
    process.stdout.write(JSON.stringify({
      file: input,
      documentId: id,
      bytes: bytes.length,
      engineVersion: ENGINE_VERSION,
      pages,
      totals,
    }, null, 2) + '\n');
  } else {
    emit(`File        : ${input}`, opts);
    emit(`Document ID : ${id ?? '(not computed)'}`, opts);
    emit(`Size        : ${bytes.length} bytes`, opts);
    emit(`Engine      : ${ENGINE_VERSION}`, opts);
    emit(`Pages       : ${pages.length}`, opts);
    emit('', opts);
    for (const p of pages) {
      emit(
        `  page ${p.pageIndex + 1}: ${p.glyphs} glyph(s), `
        + `${p.matches} match(es), ${p.images} image(s)`,
        opts,
      );
    }
    emit('', opts);
    emit(
      `Total       : ${totals.glyphs} glyph(s), ${totals.matches} match(es), `
      + `${totals.images} image(s)`,
      opts,
    );
  }

  // Inspect changes nothing, so it never emits a verification verdict.
  return 0;
}

const COMMANDS = {
  redact: commandRedact,
  verify: commandVerify,
  inspect: commandInspect,
};

const OPTION_SPEC = {
  term: { type: 'string', short: 't', multiple: true },
  'term-file': { type: 'string' },
  pattern: { type: 'string', short: 'p', multiple: true },
  rect: { type: 'string', multiple: true },
  out: { type: 'string', short: 'o' },
  report: { type: 'string' },
  'ignore-case': { type: 'boolean', short: 'i' },
  json: { type: 'boolean' },
  quiet: { type: 'boolean' },
  'no-pdfjs': { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean', short: 'V' },
};

async function main(argv) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      options: OPTION_SPEC,
      allowPositionals: true,
      strict: true,
    });
  } catch (err) {
    process.stderr.write(`error: ${err.message}\n\n${USAGE}`);
    return EXIT.USAGE;
  }

  const { values, positionals } = parsed;

  if (values.version) {
    process.stdout.write(`${ENGINE_VERSION}\n`);
    return 0;
  }
  if (values.help || positionals.length === 0) {
    process.stdout.write(USAGE);
    return values.help ? 0 : EXIT.USAGE;
  }

  const handler = COMMANDS[positionals[0]];
  if (!handler) {
    process.stderr.write(`error: unknown command ${JSON.stringify(positionals[0])}\n\n${USAGE}`);
    return EXIT.USAGE;
  }

  try {
    return await handler(values, positionals);
  } catch (err) {
    if (err instanceof UsageError) {
      process.stderr.write(`error: ${err.message}\n`);
      return EXIT.USAGE;
    }
    // Typed engine refusals are expected outcomes, not crashes. An encrypted
    // document is declined deliberately; a stack trace would suggest a defect.
    // The exit status carries which kind of refusal it was, so a caller can
    // tell "this file is unreadable" from "this build cannot handle it" from
    // "the tool broke".
    if (err instanceof RedactLocalError) {
      process.stderr.write(`error: ${err.message}\nNo output was written.\n`);
      const mapped = ERROR_EXIT[err.code];
      return mapped === undefined ? EXIT.INTERNAL : mapped;
    }
    process.stderr.write(`internal error: ${err && err.message ? err.message : String(err)}\n`);
    return EXIT.INTERNAL;
  }
}

process.exitCode = await main(process.argv.slice(2));
