// Verification status model.
//
// The four statuses are ordered and aggregation is monotonic: combining two
// statuses may only ever raise the result, never lower it. That property is
// the whole point of the type — it makes "we checked some things and they were
// fine" structurally incapable of becoming "verified".
//
// FAILED outranks UNSUPPORTED on purpose: a demonstrated leak must never be
// masked by a structural limitation found somewhere else in the same document.

export const STATUS = Object.freeze({
  VERIFIED: 'VERIFIED',
  FAILED: 'FAILED',
  INCOMPLETE: 'INCOMPLETE',
  UNSUPPORTED: 'UNSUPPORTED',
});

/** Severity order: 0 is best, 3 is worst. */
export const RANK = Object.freeze({
  VERIFIED: 0,
  INCOMPLETE: 1,
  UNSUPPORTED: 2,
  FAILED: 3,
});

const isStatus = (s) => Object.prototype.hasOwnProperty.call(RANK, s);

/**
 * Return whichever of two statuses is more severe. An unknown status is
 * treated as FAILED rather than ignored — an unrecognised value means a bug,
 * and a bug must never make a report look better than it is.
 */
export function worseStatus(a, b) {
  const ra = isStatus(a) ? RANK[a] : RANK.FAILED;
  const rb = isStatus(b) ? RANK[b] : RANK.FAILED;
  return rb > ra ? (isStatus(b) ? b : STATUS.FAILED) : (isStatus(a) ? a : STATUS.FAILED);
}

/** Aggregate statuses monotonically: FAILED > UNSUPPORTED > INCOMPLETE > VERIFIED. */
export function aggregateStatus(statuses) {
  let s = STATUS.VERIFIED;
  for (const x of statuses) s = worseStatus(s, x);
  return s;
}
