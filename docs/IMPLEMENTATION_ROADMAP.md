# RedactLocal — Implementation Roadmap

**Baseline:** `e2f984b` · **Status:** in progress · **Owner:** founding engineering organisation

Work is ordered by security value. Each phase lists concrete deliverables and the exit test that proves it.

---

## Phase 0 — Audit & architecture (COMPLETE)
- [x] Full repository read, baseline test run (23/23), adversarial probes P1–P9
- [x] `docs/INITIAL_AUDIT.md`, `docs/THREAT_MODEL.md`, `docs/ARCHITECTURE.md`, this roadmap, `docs/KNOWN_LIMITATIONS.md`
- [x] `docs/PROGRESS.md`, `docs/DECISIONS.md`, `docs/REMAINING_WORK.md`, `docs/RELEASE_READINESS.md` (living)

## Phase 1 — Security foundation (engine)
1. **Bounds & fail-closed** — `core/security.js` limits; lexer/filters/parser enforce them.
2. **Parser correctness** — xref tables + xref streams, incremental chain last-wins, generation-aware refs, object streams (compressed), `/Encrypt` detection → explicit `EncryptedDocumentError`, page tree with inheritance and cycle guard.
3. **Unicode & fonts** — `/ToUnicode` CMap parser, `/Encoding /Differences`, simple + Type0 font decoding, width tables, NFC normalisation, case-folding.
4. **Glyph geometry** — correct matrix order (`Tm × CTM`), `Tz/Tc/Tw/Ts/Tr`, exact per-glyph quads in page space, clipping tracking, invisible-text detection, cross-stream glyph sequence.
5. **Form XObject + annotation appearance streams** — recursive traversal with CTM, resources inheritance, cycle detection; searchable and redactable.
6. **Redactor fix** — exact-advance deletion (no layout shift, spaces preserved), invisible-glyph removal, operator rewrite for `Tj/TJ/'/"`, per-stream rewriting.
7. **Sanitiser** — metadata, XMP, annotations, forms/AcroForm/XFA, attachments, JS/actions, OCG layers, thumbnails, outlines, duplicates.
8. **Image redaction** — image XObject decode (Flate/RunLength/ASCII), region pixel destruction with re-encode; DCT pass-through flagged `UNSUPPORTED` for pixel edits (with honest reason) unless decoded.
9. **Verification subsystem** — independent re-read, decoded-stream scan, metadata/annotation/form/attachment/image checks, reachability, incremental-history check, structure check, optional pdfjs cross-check; statuses `VERIFIED|FAILED|INCOMPLETE|UNSUPPORTED`; report with no secret values.

**Exit test:** adversarial regression corpus (≥60 cases) passes; zero secrets in raw/decoded/text for every supported case; unsupported cases report `UNSUPPORTED`.

## Phase 2 — Testing
- Permanent corpus builder `test/corpus/` (synthetic PDFs: fonts, encodings, compression, forms, annotations, attachments, metadata, incremental updates, encrypted, malformed, large, repeated, invisible, clipped, rotated, render modes, images, inline images).
- Unit tests per module, integration tests, property-based tests (random layouts/terms → invariants), fuzz test (mutated bytes never crash unhandled / never claim VERIFIED), differential test vs `pdfjs-dist`, performance/resource tests.
- `docs/SECURITY_TESTING.md`, `docs/SECURITY_TEST_RESULTS.md`.

## Phase 3 — Product experience
- New `index.html` + `web/` workspace: landing, upload, page nav, zoom, search, text/region selection, review panel, confirm, apply, verification panel, export PDF + report.
- Accessibility (WCAG 2.2 AA targets), responsive, CSP, privacy disclosures.

## Phase 4 — AI-assisted discovery
- `discover/pii.js` rule engine (email, phone, card+Luhn, SSN, IBAN, DOB, IP, passport-like, custom), confidence, explanation, allow/deny lists.
- `discover/ocr.js` pluggable provider; local adapter optional; consent-gated external providers; confidence + manual review.
- Evaluation harness: precision/recall/F1/FP/FN/latency on labelled synthetic set.

## Phase 5 — Enterprise backend
- Modular monolith API with auth (API keys + sessions), RBAC, orgs, documents, jobs/queue, workers, audit, metering, rate limits, retention, health/metrics, OpenAPI, idempotency, pagination, error envelope.

## Phase 6 — Developer platform
- CLI, JS SDK, Python SDK, OpenAPI spec, deployment (Dockerfile, compose, self-hosted guide), examples, tests.

## Phase 7 — Commercialisation
- `config/editions.mjs` entitlements, usage metering, Stripe test-mode adapter, pricing docs; no live payments.

## Phase 8 — Website & documentation
- Public site pages (home, product, features, security, architecture, open source, docs, pricing, enterprise, API, contact, privacy, terms, security disclosure, changelog) — truthful, no fabricated claims.
- README, quick-start, API reference, SDK guides, CLI docs, security model, contribution guide, code of conduct, licence inventory, changelog, release process.

## Phase 9 — Reliability & release prep
- Benchmarks (reproducible), resource limits tests, full regression, CI workflow, release/rollback instructions, compliance-readiness docs, commercial/business readiness docs, acquisition-readiness docs, final requirements matrix.
