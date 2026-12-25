// The job runner: what an API job actually does.
//
// This is a deliberate mirror of the CLI's redact path (bin/redactlocal.mjs),
// not a second implementation of redaction. Everything that decides correctness
// lives in src/engine.js and src/verify/verify.js; this module only assembles
// options, applies the fail-closed write policy, and hands back a report.
//
// Keeping the two in step matters: the CLI is the reference behaviour a user can
// reproduce by hand, and an API that quietly differs from it is a bug report
// waiting to happen.

import { redactDocument } from '../src/engine.js';
import { loadDocument, extractPlainText } from '../src/pipeline.js';
import { documentIdentifier, validateReport } from '../src/verify/report.js';
import { STATUS } from '../src/verify/verify.js';
import { discoverPii } from './pii.mjs';
import { JOB_STATUS } from './jobs.mjs';

/**
 * Limitations the engine cannot see but the caller knows about.
 *
 * Without these, a regex-only or rectangle-only run sweeps an empty needle list
 * in the leak checks and reports "no redacted value found" — a claim about a
 * search nobody performed.
 */
function scopeLimitationsFor(terms, patterns) {
  const limitations = [];
  if (terms.length === 0 && patterns.length > 0) {
    limitations.push(
      'Redaction was driven by regular expressions only, so no literal value could be re-searched in the output; absence of the matched text is not independently confirmed',
    );
  } else if (terms.length === 0 && patterns.length === 0) {
    limitations.push(
      'Redaction was driven by rectangles only, so no value was re-searched in the output; the selected regions were overwritten but their former contents were never keyed',
    );
  }
  return limitations;
}

/** Page-numbered rectangles → the engine's 0-based per-page map. */
export function rectsByPage(specs) {
  const map = {};
  for (const { page, rect } of specs) {
    const key = page - 1;
    if (!Array.isArray(map[key])) map[key] = [];
    map[key].push(rect);
  }
  return map;
}

/**
 * Run one redaction.
 *
 * `control` is the queue's cancellation handle: `shouldAbort()` returns true
 * once the job's deadline has passed, and is consulted by the engine at each
 * page boundary. A cancelled run throws, so no output bytes are produced and no
 * partial document can be mistaken for a finished one.
 *
 * @param {Uint8Array} inputBytes
 * @param {{terms?:string[], patterns?:RegExp[], rects?:Array, caseSensitive?:boolean, pdfjs?:boolean}} spec
 * @param {{now?:() => string, control?:{shouldAbort?:() => boolean}}} options
 */
export async function runRedaction(inputBytes, spec, { now = () => new Date().toISOString(), control = null } = {}) {
  const terms = Array.isArray(spec.terms) ? spec.terms.filter((t) => typeof t === 'string' && t) : [];
  const patterns = Array.isArray(spec.patterns) ? spec.patterns : [];
  const rects = Array.isArray(spec.rects) ? spec.rects : [];
  const shouldAbort = control && typeof control.shouldAbort === 'function'
    ? control.shouldAbort
    : null;

  const outcome = await redactDocument(inputBytes, {
    terms,
    patterns,
    rectsByPage: rectsByPage(rects),
    caseSensitive: spec.caseSensitive !== false,
    pdfjs: spec.pdfjs !== false,
    timestamp: now(),
    sourceDocumentId: await documentIdentifier(inputBytes),
    scopeLimitations: scopeLimitationsFor(terms, patterns),
    shouldAbort,
  });

  const problems = validateReport(outcome.report);
  if (problems.length > 0) {
    // A report that violates its own invariants means the verifier is broken.
    // Returning it as a successful job would launder that into a customer-facing
    // "verified" badge.
    return {
      status: JOB_STATUS.FAILED,
      report: outcome.report,
      outputBytes: null,
      result: null,
      error: {
        code: 'report_invalid',
        message: 'The verification report failed its own invariants; no output was produced',
      },
    };
  }

  if (outcome.report.status === STATUS.FAILED) {
    return {
      status: JOB_STATUS.FAILED,
      report: outcome.report,
      outputBytes: null,
      result: null,
      error: {
        code: 'verification_failed',
        message: 'A redacted value is still recoverable from the output; no output was written',
      },
    };
  }

  return {
    status: JOB_STATUS.SUCCEEDED,
    report: outcome.report,
    outputBytes: outcome.bytes,
    error: null,
    result: {
      removedGlyphs: outcome.removedGlyphs,
      matches: outcome.matches,
      outputBytes: outcome.bytes.length,
      outputId: outcome.report.documentId,
    },
  };
}

/**
 * The document's extractable text, joined exactly the way discovery joins it.
 *
 * Server-internal and never persisted. The job queue keeps redaction terms in
 * memory for the life of a job because they are the answer key for the
 * document being sanitised; a review stores offsets and masked previews only,
 * and this function is how an apply turns those offsets back into literals
 * without ever writing the literals down.
 */
export async function extractDocumentText(inputBytes) {
  const doc = await loadDocument(inputBytes);
  const pages = doc.getPages();
  const parts = [];
  for (const page of pages) {
    parts.push(await extractPlainText(doc, page));
  }
  return { text: parts.join('\n'), pages: pages.length };
}

/**
 * Rule-based PII discovery over a PDF's extractable text.
 *
 * Text is assembled through the same extractor the redaction path uses, so a
 * finding here points at text the engine can actually remove. A separate
 * decoder would let discovery report things redaction cannot act on.
 */
export async function runDiscovery(inputBytes, spec = {}) {
  const { text, pages } = await extractDocumentText(inputBytes);
  const findings = discoverPii(text, spec.types ? { types: spec.types } : {});
  return {
    pages,
    charactersScanned: text.length,
    findings,
    note: 'Rule-based detection with checksum validation where a checksum exists. '
      + 'Confidence is a rule judgement, not a measured probability, and no '
      + 'precision or recall figure has been established for these detectors.',
  };
}

/**
 * Turn accepted review candidates back into literal terms.
 *
 * A review is applied by re-running discovery over the same bytes and checking
 * that each accepted candidate is still present at the exact range the reviewer
 * approved. That check is what makes a stored offset trustworthy: documents are
 * content-addressed, so the same id means the same bytes and the same ranges,
 * and a candidate that no longer resolves means the assumption has been broken
 * and the apply must refuse rather than redact something else.
 *
 * Returns the literals only to the caller, in memory. `missing` names the
 * candidates that could not be resolved, so the caller can refuse by identity
 * without revealing content.
 *
 * @returns {Promise<{terms: string[], missing: string[]}>}
 */
export async function literalsForFindings(inputBytes, spec, accepted) {
  const { text } = await extractDocumentText(inputBytes);
  const findings = discoverPii(text, spec && spec.types ? { types: spec.types } : {});
  const terms = [];
  const missing = [];
  for (const candidate of accepted) {
    const still = findings.some((f) => f.start === candidate.start
      && f.end === candidate.end && f.type === candidate.type);
    if (!still) {
      missing.push(candidate.id);
      continue;
    }
    const literal = text.slice(candidate.start, candidate.end);
    if (literal) terms.push(literal);
  }
  // Two candidates can resolve to the same literal; searching for it twice adds
  // nothing to the job and would double-count matches in the report.
  return { terms: [...new Set(terms)], missing };
}
