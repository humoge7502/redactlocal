// Usage metering and quota enforcement.
//
// Quota is checked BEFORE work starts, not after. A service that redacts a
// document and then reports it was over quota has already spent the CPU and,
// more importantly, has already handled confidential content on behalf of a
// tenant it will not bill. Checking first is both fairer and cheaper.
//
// The period is derived from a supplied timestamp so the same function is
// usable from a request handler and from a test without reading the clock.

/** 'YYYY-MM' for an ISO-8601 timestamp. Throws on an unparseable value. */
export function periodFor(isoTimestamp) {
  const date = new Date(isoTimestamp);
  if (Number.isNaN(date.getTime())) {
    throw new Error(`periodFor needs a valid ISO-8601 timestamp, got ${JSON.stringify(isoTimestamp)}`);
  }
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
}

export function usageFor(state, orgId, period) {
  const forOrg = state.usage[orgId];
  const bucket = forOrg && forOrg[period];
  return { documents: bucket?.documents ?? 0, bytes: bucket?.bytes ?? 0 };
}

/**
 * Quota check. `addDocuments` is how many the caller intends to consume; a batch
 * of 20 against one remaining slot is refused whole rather than partly run.
 */
export function assertQuota(state, orgId, period, addDocuments, limit) {
  if (!Number.isFinite(limit) || limit <= 0) return; // unlimited or unmetered
  const used = usageFor(state, orgId, period).documents;
  if (used + addDocuments > limit) {
    const err = new Error(`monthly document quota exceeded: ${used} of ${limit} used`);
    err.code = 'quota_exceeded';
    err.used = used;
    err.limit = limit;
    throw err;
  }
}

export function recordUsage(state, orgId, period, { documents = 0, bytes = 0 }) {
  if (!state.usage[orgId]) state.usage[orgId] = {};
  const bucket = state.usage[orgId][period] || { documents: 0, bytes: 0 };
  bucket.documents += documents;
  bucket.bytes += bytes;
  state.usage[orgId][period] = bucket;
  return bucket;
}
