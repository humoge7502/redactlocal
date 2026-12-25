// Commercial configuration: editions, entitlements and proposed pricing.
//
// Three rules govern this file.
//
//   1. Price is CONFIGURATION, not code. Nothing in the engine, CLI or API may
//      hardcode a number that appears on an invoice; it all resolves here.
//   2. Commercial configuration may never widen a security bound. The engine's
//      ceilings in src/limits.js are hard safety limits (bytes, objects, pages);
//      an edition is allowed to be stricter than them and never looser. Every
//      numeric limit below is clamped before use, so a typo in a pricing file,
//      or an operator raising a quota, cannot turn into a parser that tries to
//      allocate the machine.
//   3. Proposed pricing is labelled proposed. These are list-price defaults the
//      founding team must confirm, not observed market data, and no document
//      anywhere may present them as evidence of demand, revenue or customers.
//
// Everything here is pure. Reading a pricing file happens in server/index.mjs
// and the resulting plain object is passed in, so this module stays importable
// in a browser bundle and testable without a filesystem.

import { LIMITS } from '../src/limits.js';

/** Stable edition identifiers. Stored in records; never renumber or reuse. */
export const EDITIONS = Object.freeze({
  COMMUNITY: 'community',
  ENTERPRISE: 'enterprise',
});

/**
 * Feature entitlements.
 *
 * A feature absent from an edition's set is refused by the API with
 * `feature_not_entitled`. It is not silently downgraded, because a customer who
 * believes batch processing is on and receives one-at-a-time output has been
 * misled by omission.
 */
export const FEATURES = Object.freeze({
  API: 'api',
  BATCH: 'batch',
  PII_DISCOVERY: 'pii_discovery',
  OCR: 'ocr',
  AUDIT_LOG: 'audit_log',
  RBAC: 'rbac',
  METERING: 'metering',
  REVIEW_WORKFLOW: 'review_workflow',
  WEBHOOKS: 'webhooks',
  SSO_READY: 'sso_ready',
});

// The Community edition is the local binary and the browser page. It has no
// accounts and no multi-tenant surface, so it has nothing to gate.
const COMMUNITY_FEATURES = Object.freeze([]);

const ENTERPRISE_FEATURES = Object.freeze([
  FEATURES.API,
  FEATURES.BATCH,
  FEATURES.PII_DISCOVERY,
  FEATURES.AUDIT_LOG,
  FEATURES.RBAC,
  FEATURES.METERING,
  FEATURES.REVIEW_WORKFLOW,
  FEATURES.SSO_READY,
  // OCR is entitled but no provider is bundled. server/api.mjs reports
  // `ocrAvailable: false` until an operator configures one, and check 9 stays
  // INCOMPLETE on image-bearing documents rather than claiming a scan happened.
  FEATURES.OCR,
  // Webhooks and live billing are deliberately NOT listed. Both are interfaces
  // in this build, not working integrations; listing them would entitle a
  // customer to something that does not run.
]);

/**
 * Per-edition operational limits.
 *
 * `maxInputBytes` and `maxPagesPerJob` are clamped to LIMITS when resolved.
 * Retention and concurrency are commercial rather than safety limits and may
 * differ freely.
 */
export const DEFAULT_ENTITLEMENTS = Object.freeze({
  [EDITIONS.COMMUNITY]: Object.freeze({
    features: COMMUNITY_FEATURES,
    maxInputBytes: LIMITS.maxInputBytes,
    maxPagesPerJob: LIMITS.maxPages,
    maxConcurrentJobs: 1,
    maxJobsPerDay: Infinity,
    retentionDays: 0,
    includedRedactionsPerMonth: Infinity,
    batchMaxFiles: 1,
    supportTier: 'community',
  }),
  [EDITIONS.ENTERPRISE]: Object.freeze({
    features: ENTERPRISE_FEATURES,
    maxInputBytes: LIMITS.maxInputBytes,
    maxPagesPerJob: LIMITS.maxPages,
    maxConcurrentJobs: 4,
    maxJobsPerDay: 10_000,
    retentionDays: 30,
    includedRedactionsPerMonth: 50_000,
    batchMaxFiles: 200,
    supportTier: 'enterprise',
  }),
});

/**
 * Proposed list pricing.
 *
 * `proposed: true` is load-bearing. It marks every number as an opening
 * position the founding team has not validated, so no pricing page, quote or
 * contract generated from this data can describe it as established.
 *
 * Amounts are integer minor units — cents — because floating-point money is a
 * defect waiting to be invoiced.
 */
export const DEFAULT_PRICING = Object.freeze({
  currency: 'USD',
  proposed: true,
  effectiveFrom: null,
  plans: Object.freeze({
    [EDITIONS.COMMUNITY]: Object.freeze({
      listPriceCents: 0,
      billingPeriod: 'none',
      note: 'Free, self-hosted, no account, no telemetry.',
    }),
    [EDITIONS.ENTERPRISE]: Object.freeze({
      listPriceCents: 0,
      billingPeriod: 'month',
      includedRedactionsPerMonth: 50_000,
      overagePricePer1000Cents: 0,
      note: 'Proposed placeholder. A zero here means undecided, not free. '
        + 'Set a real figure before any quote is issued.',
    }),
  }),
});

/**
 * The one directly-purchasable offer: a paid, one-hour screen-share session.
 *
 * This lives here rather than in `index.html` because a price that appears in
 * markup is a price nobody can change without editing the page, and a page that
 * disagrees with `GET /v1/pricing` is a misquote waiting to happen. The page
 * imports this object at load time and renders it; no currency amount is
 * written in the HTML.
 *
 * `checkoutUrl` is null by default. A null URL means "no checkout wired up",
 * and the page disables the button rather than rendering a link that leads
 * nowhere. The default `note` records, in words a customer will read, that the
 * existing Stripe link is a test-mode placeholder — a real charge cannot happen
 * through it, and saying so is the difference between a demo and a deception.
 */
export const DEFAULT_OFFER = Object.freeze({
  id: 'screen-share-session',
  label: 'One-hour screen-share session',
  description: 'A one-hour screen-share where a document of yours is redacted '
    + 'alongside you, plus a written verification procedure you can attach to a '
    + 'compliance record. The tool above stays complete and free; nothing is withheld.',
  priceCents: 2900,
  currency: 'USD',
  billingPeriod: 'one-time',
  checkoutUrl: 'https://buy.stripe.com/test_5kQ8wPeUV7Migi1evVdnW00',
  proposed: true,
  note: 'Checkout is in Stripe test mode until the account is activated. The '
    + 'button takes you to the test page; no real card is charged.',
});

const OFFER_STRING_FIELDS = Object.freeze(['id', 'label', 'description', 'billingPeriod', 'note']);

/**
 * Merge a caller-supplied offer over the defaults.
 *
 * Shape errors fail at startup, the same rule as `loadPricing`: a typo in an
 * offer file must not silently fall back to the default price, because that
 * would quote a figure the operator did not choose.
 */
export function loadOffer(overrides = {}) {
  if (overrides === null || overrides === undefined) overrides = {};
  if (!isPlainObject(overrides)) throw new TypeError('offer overrides must be an object');
  rejectUnknownKeys(overrides, new Set([...OFFER_STRING_FIELDS, 'priceCents', 'currency',
    'checkoutUrl', 'proposed']), 'offer');

  const merged = { ...DEFAULT_OFFER, ...overrides };
  for (const field of OFFER_STRING_FIELDS) {
    if (typeof merged[field] !== 'string' || merged[field].length === 0) {
      throw new TypeError(`offer.${field} must be a non-empty string`);
    }
  }
  if (typeof merged.priceCents !== 'number' || !Number.isInteger(merged.priceCents)
    || merged.priceCents < 0) {
    throw new TypeError(`offer.priceCents must be a non-negative integer, got ${JSON.stringify(merged.priceCents)}`);
  }
  if (typeof merged.currency !== 'string' || !/^[A-Z]{3}$/.test(merged.currency)) {
    throw new TypeError(`offer.currency must be a 3-letter ISO-4217 code, got ${JSON.stringify(merged.currency)}`);
  }
  // Only https. A checkout over plain http is a card number in the clear, and a
  // non-URL string here would render as a dead link in the page.
  if (merged.checkoutUrl !== null) {
    if (typeof merged.checkoutUrl !== 'string' || !/^https:\/\//.test(merged.checkoutUrl)) {
      throw new TypeError(`offer.checkoutUrl must be null or an https:// URL, got ${JSON.stringify(merged.checkoutUrl)}`);
    }
  }
  return Object.freeze({
    id: merged.id,
    label: merged.label,
    description: merged.description,
    priceCents: merged.priceCents,
    currency: merged.currency,
    billingPeriod: merged.billingPeriod,
    checkoutUrl: merged.checkoutUrl,
    // Same rule as plan pricing: only an explicit false clears the marker.
    proposed: merged.proposed !== false,
    note: merged.note,
  });
}

/**
 * The serialisable view of an offer: what `GET /v1/pricing` may return.
 *
 * Mirrors `publicPricing` — an explicit field list, so an internal field added
 * to the offer later cannot leak through a spread.
 */
export function publicOffer(offer) {
  return {
    id: offer.id,
    label: offer.label,
    description: offer.description,
    priceCents: offer.priceCents,
    currency: offer.currency,
    billingPeriod: offer.billingPeriod,
    checkoutUrl: offer.checkoutUrl,
    proposed: offer.proposed,
    note: offer.note,
  };
}

const PLAN_NUMBER_FIELDS = Object.freeze([
  'listPriceCents',
  'includedRedactionsPerMonth',
  'overagePricePer1000Cents',
]);

const ENTITLEMENT_NUMBER_FIELDS = Object.freeze([
  'maxInputBytes',
  'maxPagesPerJob',
  'maxConcurrentJobs',
  'maxJobsPerDay',
  'retentionDays',
  'includedRedactionsPerMonth',
  'batchMaxFiles',
]);

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/**
 * Clamp a number into [min, max], rejecting non-numeric input.
 *
 * Bounded whatever the caller passes. Infinity means "unlimited" only where the
 * caller allows it; a safety ceiling passes a finite max, so Infinity collapses
 * to that ceiling instead of meaning "allocate whatever the request says".
 */
function clampNumber(value, min, max, where) {
  if (typeof value !== 'number' || Number.isNaN(value)) {
    throw new TypeError(`${where} must be a number, got ${JSON.stringify(value)}`);
  }
  if (value === Infinity) return max === Infinity ? Infinity : max;
  if (!Number.isFinite(value)) throw new TypeError(`${where} must be finite or Infinity`);
  return Math.min(Math.max(value, min), max);
}

function rejectUnknownKeys(obj, known, what) {
  for (const key of Object.keys(obj)) {
    if (!known.has(key)) throw new TypeError(`unknown ${what} key ${JSON.stringify(key)}`);
  }
}

/**
 * Merge a caller-supplied pricing object over the defaults.
 *
 * Unknown keys are an error rather than ignored. A pricing file with a typo —
 * `listPrice` for `listPriceCents` — must fail at startup, because the
 * alternative is a deployment that silently quotes the wrong number.
 */
export function loadPricing(overrides = {}) {
  if (!isPlainObject(overrides)) throw new TypeError('pricing overrides must be an object');
  rejectUnknownKeys(overrides, new Set(['currency', 'proposed', 'effectiveFrom', 'plans']), 'pricing');

  const currency = overrides.currency ?? DEFAULT_PRICING.currency;
  if (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)) {
    throw new TypeError(`currency must be a 3-letter ISO-4217 code, got ${JSON.stringify(currency)}`);
  }

  const plans = {};
  for (const edition of Object.values(EDITIONS)) {
    const base = DEFAULT_PRICING.plans[edition];
    const over = isPlainObject(overrides.plans) ? overrides.plans[edition] : undefined;
    if (over !== undefined) {
      if (!isPlainObject(over)) throw new TypeError(`plans.${edition} must be an object`);
      rejectUnknownKeys(over, new Set(['listPriceCents', 'billingPeriod', 'includedRedactionsPerMonth',
        'overagePricePer1000Cents', 'note']), `plans.${edition}`);
    }
    const merged = { ...base, ...(over || {}) };
    for (const field of PLAN_NUMBER_FIELDS) {
      if (merged[field] === undefined) continue;
      merged[field] = Math.round(clampNumber(merged[field], 0, Infinity, `plans.${edition}.${field}`));
    }
    plans[edition] = Object.freeze(merged);
  }

  return Object.freeze({
    currency,
    // Only an explicit boolean false clears the marker, and clearing it is a
    // human decision recorded in config — never a default.
    proposed: overrides.proposed !== false,
    effectiveFrom: overrides.effectiveFrom ?? DEFAULT_PRICING.effectiveFrom,
    plans: Object.freeze(plans),
  });
}

/**
 * Resolve entitlements for an edition with the safety clamps applied.
 *
 * Returns a frozen record safe to hand to a request handler. `features` is a
 * Set for O(1) checks.
 */
export function entitlementsFor(edition, overrides = {}) {
  const base = DEFAULT_ENTITLEMENTS[edition];
  if (!base) throw new TypeError(`unknown edition ${JSON.stringify(edition)}`);
  if (!isPlainObject(overrides)) throw new TypeError('entitlement overrides must be an object');
  rejectUnknownKeys(overrides, new Set(['features', 'supportTier', ...ENTITLEMENT_NUMBER_FIELDS]),
    `entitlement (${edition})`);

  const merged = { ...base, ...overrides };
  const features = overrides.features === undefined ? [...base.features] : overrides.features;
  if (!Array.isArray(features)) throw new TypeError('features must be an array');
  for (const f of features) {
    if (!Object.values(FEATURES).includes(f)) {
      throw new TypeError(`unknown feature ${JSON.stringify(f)} for edition ${edition}`);
    }
  }

  // The two safety ceilings. A commercial override may be stricter and never
  // looser; this is the one place that guarantee is enforced.
  const maxInputBytes = clampNumber(merged.maxInputBytes, 1, LIMITS.maxInputBytes,
    `${edition}.maxInputBytes`);
  const maxPagesPerJob = clampNumber(merged.maxPagesPerJob, 1, LIMITS.maxPages,
    `${edition}.maxPagesPerJob`);

  return Object.freeze({
    edition,
    features: new Set(features),
    maxInputBytes,
    maxPagesPerJob,
    maxConcurrentJobs: clampNumber(merged.maxConcurrentJobs, 1, 64, `${edition}.maxConcurrentJobs`),
    maxJobsPerDay: clampNumber(merged.maxJobsPerDay, 0, Infinity, `${edition}.maxJobsPerDay`),
    retentionDays: clampNumber(merged.retentionDays, 0, 3650, `${edition}.retentionDays`),
    includedRedactionsPerMonth: clampNumber(merged.includedRedactionsPerMonth, 0, Infinity,
      `${edition}.includedRedactionsPerMonth`),
    batchMaxFiles: clampNumber(merged.batchMaxFiles, 1, 1000, `${edition}.batchMaxFiles`),
    supportTier: String(merged.supportTier ?? base.supportTier),
  });
}

/** True when the resolved entitlement set contains `feature`. */
export function isEntitled(entitlements, feature) {
  return Boolean(entitlements && entitlements.features instanceof Set
    && entitlements.features.has(feature));
}

/**
 * The serialisable view of a plan: what a pricing endpoint may return.
 *
 * A separate function rather than a spread of DEFAULT_PRICING, so an internal
 * cost field added later cannot leak through automatically.
 */
export function publicPricing(pricing, edition) {
  const plan = pricing.plans[edition];
  if (!plan) throw new TypeError(`unknown edition ${JSON.stringify(edition)}`);
  return {
    edition,
    currency: pricing.currency,
    listPriceCents: plan.listPriceCents,
    billingPeriod: plan.billingPeriod,
    includedRedactionsPerMonth: plan.includedRedactionsPerMonth ?? null,
    overagePricePer1000Cents: plan.overagePricePer1000Cents ?? null,
    // Surfaced so a client never renders a placeholder as a quote.
    proposed: pricing.proposed,
    effectiveFrom: pricing.effectiveFrom,
    note: plan.note,
  };
}
