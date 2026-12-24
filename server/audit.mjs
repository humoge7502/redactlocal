// Hash-chained audit log.
//
// Each entry commits to the one before it, so removing, reordering or editing
// any entry breaks verification from that point onward. This is tamper-evident,
// not tamper-proof: an operator with write access to the file can rewrite the
// whole chain. What it buys is that a partial edit — the realistic insider move,
// changing one row — is detectable by anyone who runs verify().
//
// Entries never contain document content or redaction terms. They carry counts,
// identifiers, outcomes and channel names, because an audit log must not become
// a second copy of the thing the product exists to remove.

import { createHash } from 'node:crypto';

const GENESIS = '0'.repeat(64);

/** Hash the canonical fields of an entry. Field order here is the canonical order. */
function digest(entry) {
  const canonical = JSON.stringify({
    seq: entry.seq,
    at: entry.at,
    actorId: entry.actorId,
    orgId: entry.orgId,
    action: entry.action,
    target: entry.target,
    outcome: entry.outcome,
    meta: entry.meta,
    prevHash: entry.prevHash,
  });
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

export function createAuditLog(store) {
  return {
    /**
     * Append an entry to in-memory state. The caller is expected to be inside
     * store.mutate(), so the append and the change it records land in one
     * atomic write.
     */
    append({ at, actorId, orgId, action, target, outcome, meta }) {
      const log = store.state.audit;
      const prev = log.length ? log[log.length - 1].hash : GENESIS;
      const entry = {
        seq: log.length,
        at,
        actorId: actorId ?? null,
        orgId: orgId ?? null,
        action,
        target: target ?? null,
        outcome,
        meta: meta ?? {},
        prevHash: prev,
        hash: '',
      };
      entry.hash = digest(entry);
      log.push(entry);
      return entry;
    },

    /**
     * Recompute the chain. Returns { ok, entries, brokenAt }, where brokenAt is
     * the seq of the first entry that does not match — null when intact.
     */
    verify() {
      const log = store.state.audit;
      let prev = GENESIS;
      for (let i = 0; i < log.length; i++) {
        const entry = log[i];
        if (entry.seq !== i) return { ok: false, entries: log.length, brokenAt: i };
        if (entry.prevHash !== prev) return { ok: false, entries: log.length, brokenAt: i };
        if (digest(entry) !== entry.hash) return { ok: false, entries: log.length, brokenAt: i };
        prev = entry.hash;
      }
      return { ok: true, entries: log.length, brokenAt: null };
    },

    /** Entries for one organisation, newest first, paginated. */
    page(orgId, { limit = 50, offset = 0 } = {}) {
      const mine = store.state.audit.filter((e) => e.orgId === orgId);
      const end = Math.max(0, mine.length - offset);
      const start = Math.max(0, end - limit);
      return { total: mine.length, entries: mine.slice(start, end).reverse() };
    },
  };
}
