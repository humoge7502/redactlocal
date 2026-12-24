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
 * @param {Uint8Array} inputBytes
 * @param {{terms?:string[], patterns?:RegExp[], rects?:Array, caseSensitive?:boolean, pdfjs?:boolean}} spec
 */
export async function runRedaction(inputBytes, spec, { now = () => new Date().toISOString() } = {}) {
  const terms = Array.isArray(spec.terms) ? spec.terms.filter((t) => typeof t === 'string' && t) : [];
  const patterns = Array.isArray(spec.patterns) ? spec.patterns : [];
  const rects = Array.isArray(spec.rects) ? spec.rects : [];

  const outcome = await redactDocument(inputBytes, {
    terms,
    patterns,
    rectsByPage: rectsByPage(rects),
    caseSensitive: spec.caseSensitive !== false,
    pdfjs: spec.pdfjs !== false,
    timestamp: now(),
    sourceDocumentId: await documentIdentifier(inputBytes),
    scopeLimitations: scopeLimitationsFor(terms, patterns),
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
 * Rule-based PII discovery over a PDF's extractable text.
 *
 * Text is assembled through the same extractor the redaction path uses, so a
 * finding here points at text the engine can actually remove. A separate
 * decoder would let discovery report things redaction cannot act on.
 */
export async function runDiscovery(inputBytes, spec = {}) {
  const doc = await loadDocument(inputBytes);
  const pages = doc.getPages();
  const parts = [];
  for (const page of pages) {
    parts.push(await extractPlainText(doc, page));
  }
  const text = parts.join('\n');
  const findings = discoverPii(text, spec.types ? { types: spec.types } : {});
  return {
    pages: pages.length,
    charactersScanned: text.length,
    findings,
    note: 'Rule-based detection with checksum validation where a checksum exists. '
      + 'Confidence is a rule judgement, not a measured probability, and no '
      + 'precision or recall figure has been established for these detectors.',
  };
}
