// Mutation fuzz suite.
//
// Every other suite feeds the engine documents a human wrote. This one feeds it
// documents a program broke: valid fixtures with bytes overwritten, chunks
// truncated, and runs flattened. The goal is not to enumerate every possible
// corruption — that set is infinite — but to hold the engine to two properties
// under arbitrary corruption, which is what a redaction tool actually faces
// when it is handed a file that has been through a mail gateway, a printer
// driver, or an attacker.
//
// Property 1 (safety): a corrupted input must never produce a VERIFIED report
// while a secret declared for that fixture still appears in the output bytes.
// An unredacted secret that verifies as clean is the single worst outcome this
// product can have, so one violation fails the run.
//
// Property 2 (classification): every failure must be a typed refusal — a
// RedactLocalError carrying a code the CLI can map to an exit status — or a
// report verdict. A bare Error reaches the CLI's catch-all as exit 70, "the
// tool crashed", and tells a user to file a bug when the truth is "this file
// is malformed". A scratch probe once found 119 of 200 mutations dying that
// way; this suite is what keeps them from coming back.
//
// Determinism: a hand-rolled LCG with a fixed seed, no Math.random and no
// clock. The same command produces the same corpus everywhere, so a failure is
// reproducible from the seed printed in its own message. That reproducibility
// is worth more here than the wider distribution a random generator would give,
// and it is why this file needs no dependency.

import { redactDocument } from '../src/engine.js';
import { RedactLocalError } from '../src/limits.js';
import { STATUS } from '../src/verify/verify.js';
import { syncFixtures } from './helpers/fixtures.mjs';

// A term that matches nothing, for fixtures that declare no secret. It keeps
// structural fixtures (a damaged xref, for instance) in the corpus, where the
// typed-throw property still applies even though there is nothing to leak.
const NOMATCH = 'ZZZ-NOT-PRESENT-ZZZ';

// ---- deterministic PRNG -----------------------------------------------------

/**
 * 32-bit linear congruential generator (Numerical Recipes constants).
 *
 * Chosen over Math.random because a fuzz failure has to be replayable: the run
 * prints its seed, and re-running with that seed reproduces the exact corpus.
 */
function makeRng(seed) {
  let s = seed >>> 0;
  return {
    /** Next float in [0, 1). */
    next() {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
      return s / 0x100000000;
    },
    /** Next integer in [0, n). */
    int(n) {
      return Math.floor(this.next() * n);
    },
  };
}

// ---- corruption operators ---------------------------------------------------

/**
 * Overwrite N random bytes.
 *
 * The most common real corruption — a bit flip in storage, a bad byte in a
 * transfer — and the best at reaching deep parser states, because the file's
 * structure survives and only a value changes.
 */
function mutateBytes(bytes, rng) {
  const out = Uint8Array.from(bytes);
  const count = 1 + rng.int(8);
  for (let i = 0; i < count; i++) out[rng.int(out.length)] = rng.int(256);
  return out;
}

/** Cut the file short. Exercises every "truncated mid-object" path. */
function truncate(bytes, rng) {
  return bytes.slice(0, rng.int(bytes.length));
}

/** Flatten a run of bytes to one value. Reaches dictionary and xref damage. */
function splat(bytes, rng) {
  const out = Uint8Array.from(bytes);
  const at = rng.int(Math.max(1, out.length - 1));
  const len = Math.min(out.length - at, 1 + rng.int(16));
  const v = rng.int(256);
  for (let i = 0; i < len; i++) out[at + i] = v;
  return out;
}

const KINDS = [mutateBytes, truncate, splat];
const KIND_NAMES = ['bytes', 'truncate', 'splat'];

/**
 * Build every corrupted variant for one seed.
 *
 * A fixed number of mutants per fixture keeps the corpus size independent of
 * fixture length, so one large fixture cannot dominate the run.
 */
function buildCorpus(fixtures, seed, perFixture) {
  const rng = makeRng(seed);
  const cases = [];
  for (const fixture of fixtures) {
    for (let i = 0; i < perFixture; i++) {
      const kind = i % KINDS.length;
      cases.push({
        fixture,
        bytes: KINDS[kind](fixture.bytes, rng),
        kindName: KIND_NAMES[kind],
        index: i,
      });
    }
  }
  return cases;
}

// ---- assertions -------------------------------------------------------------

const SEED = 0x5eed1234;
const PER_FIXTURE = 6;

let passed = 0;
let problems = 0;
const untyped = [];

function ok() {
  passed++;
}

function bad(name, detail) {
  problems++;
  console.log(`FAIL  ${name}${detail ? ' — ' + detail : ''}`);
}

/**
 * A secret must not survive a VERIFIED report.
 *
 * Needles shorter than four bytes are skipped: a one- or two-character string
 * occurs by chance inside almost any stream of bytes, so including them would
 * report a leak that is really an artefact of the mutation overwriting the very
 * characters that identified the secret.
 */
function checkSafety(label, result, secrets) {
  if (result.report.status !== STATUS.VERIFIED) {
    ok();
    return;
  }
  const text = Buffer.from(result.bytes).toString('latin1');
  for (const secret of secrets) {
    if (secret.length < 4) continue;
    if (text.includes(secret)) {
      bad(`${label}: VERIFIED while a secret survived`,
        `a ${secret.length}-byte secret is still present in the output`);
      return;
    }
  }
  ok();
}

/** Every throw must carry a code the CLI can map to an exit status. */
function checkTyped(label, err) {
  if (err instanceof RedactLocalError && typeof err.code === 'string' && err.code !== 'ERROR') {
    ok();
    return;
  }
  const msg = err && err.message ? err.message : String(err);
  untyped.push(msg);
  bad(`${label}: untyped throw`, msg);
}

/** A report that is produced at all must carry the verdict and the checks. */
function checkReportShape(label, report) {
  if (typeof report.status !== 'string') {
    bad(`${label}: report has no status`, typeof report.status);
    return;
  }
  if (!Array.isArray(report.checks) || report.checks.length < 14) {
    bad(`${label}: report does not carry the fourteen checks`,
      `${report.checks && report.checks.length}`);
    return;
  }
  ok();
}

// ---- run --------------------------------------------------------------------

async function main() {
  const fixtures = syncFixtures();
  const cases = buildCorpus(fixtures, SEED, PER_FIXTURE);

  console.log(
    `seed 0x${SEED.toString(16)}: ${cases.length} mutant(s) over ${fixtures.length} fixture(s)`,
  );

  for (const { fixture, bytes, kindName, index } of cases) {
    const label = `${fixture.name}#${index}/${kindName}`;
    const terms = fixture.secrets.length > 0 ? fixture.secrets : [NOMATCH];

    let result;
    try {
      result = await redactDocument(bytes, {
        terms,
        // The independent parser is exercised by the corpus suite; here it
        // would only add a second failure mode to every case.
        pdfjs: false,
        timestamp: '2026-01-01T00:00:00.000Z',
      });
    } catch (err) {
      checkTyped(label, err);
      continue;
    }

    checkReportShape(label, result.report);
    checkSafety(label, result, fixture.secrets);
  }

  // A fuzz failure is only actionable if it names the broken site. Group the
  // distinct untyped throws: one throw site hit two hundred times is one bug
  // and must read as one bug.
  if (untyped.length > 0) {
    const counts = new Map();
    for (const m of untyped) counts.set(m, (counts.get(m) || 0) + 1);
    console.log('\nuntyped throws by site:');
    for (const [msg, n] of [...counts.entries()].sort((a, b) => b[1] - a[1])) {
      console.log(`  ${n}x  ${msg}`);
    }
  }

  console.log(`${passed} passed, ${problems} failed  — mutation fuzz (seed 0x${SEED.toString(16)})`);
}

await main();
process.exitCode = problems === 0 ? 0 : 1;
