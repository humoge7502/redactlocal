# Pricing

> **Status: proposed.** Every figure on this page comes from
> `config/editions.mjs` and is marked `proposed: true`. None of it has been
> validated by a paying customer, a market study or a signed contract. This
> document describes what the software is configured to charge, not what anyone
> has paid.

## Where the numbers live

There is exactly one source of truth: `config/editions.mjs`.

| What | Constant | Read by |
|------|----------|---------|
| Edition list prices | `DEFAULT_PRICING` | `GET /v1/pricing`, `server/index.mjs` |
| Edition entitlements and quotas | `DEFAULT_ENTITLEMENTS` | `entitlementsFor()`, every quota check |
| The paid session offer | `DEFAULT_OFFER` | `GET /v1/pricing`, `index.html` via `app.js` |

Nothing else may name a price. `test/openapi.test.mjs` enforces this: it strips
comments from `index.html` and `app.js` and fails if either contains a currency
amount. That is why the page has no `$29` in its markup — the figure is rendered
at load time from the config module, and the same figure is served by
`GET /v1/pricing` so a client can prove the two agree.

## Editing a price

1. Change the value in `config/editions.mjs`.
2. Leave `proposed: true` until the figure has actually been agreed with a
   customer. Setting it to `false` is a claim that the price is established, and
   the code treats that as a human decision: only an explicit `false` clears the
   marker, never a default.
3. Run `npm test`. The OpenAPI and API suites assert that pricing is served, is
   marked proposed, and carries a currency.
4. Refresh `index.html`. The page re-renders from the same module, so the HTML
   needs no edit.

Amounts are integer minor units (cents). Floating-point money is a defect
waiting to be invoiced. `formatMoney()` in `app.js` uses `Intl.NumberFormat` so
a currency other than USD renders with the right symbol and decimal placement
rather than a hand-written `$`.

## The editions

| Edition | List price | Billing period | What it gates |
|---------|-----------|----------------|---------------|
| `community` | 0 (free) | none | Nothing. Self-hosted, no account, no telemetry. |
| `enterprise` | 0 (undecided) | month | The gated feature set below |

**A zero enterprise price means undecided, not free.** The default
`DEFAULT_PRICING.plans.enterprise.note` says so in the words a customer reads:
"A zero here means undecided, not free. Set a real figure before any quote is
issued." Treating an unset price as zero would give away the product by
accident; the configuration says which zero it is.

### What the enterprise edition gates

From `FEATURES` in `config/editions.mjs`:

- `api` — programmatic access
- `batch` — multi-file batches
- `pii_discovery` — automatic PII detection
- `ocr` — entitled, but **no OCR provider ships**. `GET /v1/capabilities`
  reports `ocrProvider: false` until an operator configures one, and the
  verification report records check 9 as INCOMPLETE on image-bearing documents
  rather than claiming a scan happened.
- `audit_log`, `rbac`, `metering`, `review_workflow`, `sso_ready`

`webhooks` and live billing are deliberately **not** in the entitlement set.
Both are interfaces in this build, not working integrations. Entitling a
customer to a feature that does not run would be a misrepresentation in a
config file.

### Limits per edition

| Limit | Community | Enterprise | Safety ceiling |
|-------|-----------|------------|----------------|
| `maxInputBytes` | `LIMITS.maxInputBytes` | same | 256 MiB |
| `maxPagesPerJob` | `LIMITS.maxPages` | same | 50 000 |
| `maxConcurrentJobs` | 1 | 4 | 64 |
| `maxJobsPerDay` | unlimited | 10 000 | — |
| `retentionDays` | 0 | 30 | 3650 |
| `batchMaxFiles` | 1 | 200 | 1000 |

`maxInputBytes` and `maxPagesPerJob` are clamped to `src/limits.js` when
resolved. A commercial override may be *stricter* than the safety ceiling and
never *looser*: a typo in a pricing file, or an operator raising a quota, must
not turn into a parser that tries to allocate the machine.

## The session offer

`DEFAULT_OFFER` is the one directly-purchasable item: a one-hour screen-share
where a document is redacted alongside the customer, plus a written verification
procedure.

| Field | Default |
|-------|---------|
| `priceCents` | 2900 |
| `currency` | USD |
| `billingPeriod` | one-time |
| `proposed` | true |
| `checkoutUrl` | Stripe **test-mode** link |

Two behaviours matter:

- **The checkout link is test mode.** The offer's `note` tells the customer this
  in plain words, and `app.js` renders the note. A test-mode link accepts no
  real card; describing it as live checkout would be a false statement about a
  payment flow.
- **With no `checkoutUrl`, the button is not rendered at all.** A null URL means
  "no checkout wired up", and a link that leads nowhere is worse than no link:
  it looks like a way to pay. Setting the URL to `null` in config is how the
  offer is withdrawn.

The offer is served by `GET /v1/pricing` alongside the plan, so the page and the
API can never quote different figures.

## What is not implemented

- **No billing adapter.** `createBilling()` returns a null adapter whose money
  methods throw `not_implemented`; live mode without an adapter refuses to
  start. There is no invoice, no payment capture and no subscription lifecycle.
- **No metered overage invoicing.** `includedRedactionsPerMonth` and
  `overagePricePer1000Cents` are configured and served, but nothing bills
  against them, because nothing bills at all.
- **No tax, refund or cancellation policy.** Those are commercial and legal
  decisions, not defaults this repository should invent.

## Honesty rules this document is bound by

- Proposed pricing is labelled proposed everywhere it appears — in the config,
  in `GET /v1/pricing`, and on the page, where the price reads
  "$29.00 (proposed)".
- No document in this repository may present these figures as evidence of
  demand, revenue or customers. None has been observed.
- A price that appears in public prose is a claim; the enforcement test exists
  so a stale figure cannot survive an edit to the configuration.
