// Verification report assembly, rendering and self-validation.
//
// The report is the thing a customer, auditor or opposing counsel may read.
// Two rules govern its content:
//
//   1. It never contains the sensitive values that were removed. It records
//      counts and channel names, not strings, so the report itself cannot
//      become a leak.
//   2. It states what ran and what did not. A check that was skipped is listed
//      as skipped with a reason; it is never dropped from the list, because an
//      absent check reads as "not needed" rather than "not done".
//
// Fields required by the governing specification: document identifier,
// processing timestamp, engine version, redaction policy version, checks
// executed, checks passed, checks failed, unsupported features, warnings and
// verification status.

import { STATUS, RANK, aggregateStatus } from './status.js';

/** SHA-256 of the output bytes, as lowercase hex. This is the document identity. */
export async function documentIdentifier(bytes) {
  const subtle = globalThis.crypto && globalThis.crypto.subtle;
  if (subtle && typeof subtle.digest === 'function') {
    const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const digest = await subtle.digest('SHA-256', view);
    return hex(new Uint8Array(digest));
  }
  // Node fallback, still inside the process — nothing leaves the machine.
  const nodeCrypto = globalThis.process?.getBuiltinModule?.('node:crypto');
  if (nodeCrypto) {
    return nodeCrypto.createHash('sha256').update(Buffer.from(bytes)).digest('hex');
  }
  return null;
}

function hex(bytes) {
  let s = '';
  for (const b of bytes) s += b.toString(16).padStart(2, '0');
  return s;
}

/**
 * Build a report from a completed check run.
 *
 * @param {object} input
 * @param {string|null} input.documentId
 * @param {string|null} input.sourceDocumentId   identifier of the input file (may be null)
 * @param {string} input.timestamp               ISO-8601; supplied, never read from the clock here
 * @param {string} input.engineVersion
 * @param {string} input.policyVersion
 * @param {Array<{id:string,status:string,detail?:string}>} input.checks
 * @param {string[]} input.unsupported
 * @param {string[]} input.warnings
 * @param {object|null} input.pages              per-page glyph statistics
 */
export function buildReport(input) {
  const checks = Array.isArray(input.checks) ? input.checks : [];
  const summary = {
    checksExecuted: checks.filter((c) => c.status !== STATUS.UNSUPPORTED || c.executed !== false).length,
    checksPassed: checks.filter((c) => c.status === STATUS.VERIFIED).length,
    checksFailed: checks.filter((c) => c.status === STATUS.FAILED).length,
    checksIncomplete: checks.filter((c) => c.status === STATUS.INCOMPLETE).length,
    checksUnsupported: checks.filter((c) => c.status === STATUS.UNSUPPORTED).length,
  };
  const status = aggregateStatus(checks.map((c) => c.status));
  const unsupported = Array.isArray(input.unsupported) ? [...input.unsupported] : [];

  // A structural limitation recorded anywhere forces at least UNSUPPORTED,
  // even if every individual check happened to pass.
  const finalStatus = unsupported.length > 0 && RANK[status] < RANK[STATUS.UNSUPPORTED]
    ? STATUS.UNSUPPORTED
    : status;

  return {
    reportVersion: '1.0',
    documentId: input.documentId ?? null,
    sourceDocumentId: input.sourceDocumentId ?? null,
    timestamp: input.timestamp ?? null,
    engineVersion: input.engineVersion ?? null,
    policyVersion: input.policyVersion ?? null,
    status: finalStatus,
    summary,
    checks: checks.map((c) => ({
      id: c.id,
      status: c.status,
      detail: c.detail || '',
    })),
    unsupported,
    warnings: Array.isArray(input.warnings) ? [...input.warnings] : [],
    pages: input.pages ?? null,
  };
}

/**
 * Invariants the report must satisfy. Used by the test suite and by the CLI
 * before it writes a report to disk. Returns a list of violations; empty means
 * the report is internally consistent.
 */
export function validateReport(report) {
  const problems = [];
  if (!report || typeof report !== 'object') return ['report is not an object'];
  if (!Object.prototype.hasOwnProperty.call(RANK, report.status)) {
    problems.push(`unknown status ${JSON.stringify(report.status)}`);
  }
  if (!Array.isArray(report.checks) || report.checks.length === 0) {
    problems.push('report has no checks');
  }
  for (const c of report.checks || []) {
    if (!Object.prototype.hasOwnProperty.call(RANK, c.status)) {
      problems.push(`check ${c.id ?? '(unnamed)'} has unknown status`);
    }
  }
  // Monotonicity: the headline status must be at least as severe as every
  // individual check. Anything else would mean a check result was overruled.
  const computed = aggregateStatus((report.checks || []).map((c) => c.status));
  if (RANK[report.status] < RANK[computed]) {
    problems.push(`headline status ${report.status} is weaker than its checks (${computed})`);
  }
  if (report.unsupported && report.unsupported.length > 0 && report.status === STATUS.VERIFIED) {
    problems.push('report claims VERIFIED while listing unsupported features');
  }
  if (report.summary) {
    const s = report.summary;
    const total = (report.checks || []).length;
    if (s.checksPassed + s.checksFailed + s.checksIncomplete + s.checksUnsupported > total) {
      problems.push('summary counts exceed the number of checks');
    }
    if (report.status === STATUS.VERIFIED && (s.checksPassed !== total || total === 0)) {
      problems.push('report claims VERIFIED but not every check passed');
    }
  }
  return problems;
}

const STATUS_LABEL = {
  VERIFIED: 'PASS ',
  FAILED: 'FAIL ',
  INCOMPLETE: 'INCOMP',
  UNSUPPORTED: 'UNSUP',
};

/** Plain-text rendering for the CLI and for logs (counts only, never values). */
export function renderReportText(report) {
  const lines = [];
  lines.push('RedactLocal verification report');
  lines.push('==============================');
  lines.push(`Status            : ${report.status}`);
  lines.push(`Document ID       : ${report.documentId ?? '(not computed)'}`);
  if (report.sourceDocumentId) lines.push(`Source ID         : ${report.sourceDocumentId}`);
  lines.push(`Timestamp         : ${report.timestamp ?? '(not supplied)'}`);
  lines.push(`Engine version    : ${report.engineVersion ?? '(unknown)'}`);
  lines.push(`Policy version    : ${report.policyVersion ?? '(unknown)'}`);
  const s = report.summary || {};
  lines.push(`Checks            : ${s.checksExecuted ?? report.checks.length} executed, `
    + `${s.checksPassed ?? 0} passed, ${s.checksFailed ?? 0} failed, `
    + `${s.checksIncomplete ?? 0} incomplete, ${s.checksUnsupported ?? 0} unsupported`);
  lines.push('');
  for (const c of report.checks) {
    lines.push(`  [${STATUS_LABEL[c.status] || c.status}] ${c.id}${c.detail ? ' — ' + c.detail : ''}`);
  }
  if (report.unsupported.length) {
    lines.push('');
    lines.push('Unsupported features encountered:');
    for (const u of report.unsupported) lines.push(`  - ${u}`);
  }
  if (report.warnings.length) {
    lines.push('');
    lines.push('Warnings:');
    for (const w of report.warnings) lines.push(`  - ${w}`);
  }
  lines.push('');
  lines.push(report.status === STATUS.VERIFIED
    ? 'Result: every applicable check executed and passed.'
    : `Result: ${report.status} — see the checks above. This document is not certified clean.`);
  return lines.join('\n');
}
