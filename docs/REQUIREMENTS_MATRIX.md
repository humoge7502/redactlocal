# RedactLocal — Requirements Matrix

**Baseline:** `b821e3e` · **Engine:** 0.2.0 · **Generated:** 2026-12-25

Every requirement from the master brief, its real status, the artefact that
proves it, and what remains. Statuses are only `DELIVERED`, `PARTIAL` or
`NOT DELIVERED`. A requirement is never `DELIVERED` because code exists: it is
`DELIVERED` when a test or a read of the shipped file demonstrates the behaviour.

Nothing in this table is an independent security certification. No third party
has reviewed this code.

| Requirement | Status | Evidence | Remaining work |
| --- | --- | --- | --- |
| **Stage: Discover** | PARTIAL | `server/pii.mjs` `discoverPii` / `DETECTOR_TYPES`; `POST /v1/discoveries`; CLI `--term`, `--pattern`, `--term-file`, `--rect`; page term search | OCR does not exist; the page has no region selection, regex or case toggle; no allow/deny lists |
| **Stage: Review** | PARTIAL | `POST /v1/reviews` persists candidates as offsets, type, confidence and a masked preview (`server/api.mjs publicReview`); accept/reject via `POST /v1/reviews/:id/decisions`; apply gated on at least one acceptance; applied reviews immutable; reviewer assignment (`POST /v1/reviews/:id/assign`, `GET /v1/reviews?mine=1&unassigned=1&assignedTo=`), comments (`POST`/`GET`/`DELETE /v1/reviews/:id/comments`, author-only deletion) and bulk decisions (`POST /v1/reviews/:id/decisions/bulk`, explicit selector, `onlyPending` default true); covered by the review blocks of `test/api.test.mjs` and both SDK suites | No review UI; the page has no review surface at all |
| **Stage: Apply** | DELIVERED | `src/engine.js` `redactDocument`; `src/redact/text-edit.js:197` single `[...] TJ` rewrite | — |
| **Stage: Reconstruct** | DELIVERED | `src/core/writer.js`; reachability sweep from catalog only; output has no `/Prev`, no `/Encrypt` | — |
| **Stage: Verify** | DELIVERED | `src/verify/verify.js`, `src/verify/report.js`, `src/verify/status.js` | — |
| **Stage: Export** | DELIVERED | CLI writes PDF + report; page downloads both; on `FAILED` no PDF is written | — |
| **14-check verification framework** | DELIVERED | `src/verify/verify.js` implements all fourteen and exports `VERIFICATION_CHECKS` (the governing set) + `SUPPLEMENTARY_CHECKS` (`reconstruction-completeness`, outside the count); `GET /v1/capabilities` derives `verificationChecks` from that export rather than a literal; see check table below | Independent-parser check is Node-only (reported as not performed when skipped) |
| **Distinguish performed from not performed** | DELIVERED | `verify.js:441` and `:485` treat an absent `ocrPerformed` as *not run*, never as a pass | — |
| **Report fields** (document id, timestamp, engine version, policy version, executed/passed/failed, unsupported, warnings, status) | DELIVERED | `src/verify/report.js` `buildReport` + `validateReport`; `src/version.js` is the single source for engine and policy version | — |
| **Report must not contain secret values** | DELIVERED | `report.js` stores counts and hashes only; corpus assertions assert absence | — |
| **Community: local-first PDF redaction engine** | DELIVERED | `src/core/`, `src/text/`, `src/redact/`, `src/verify/`; no runtime dependency | — |
| **Community: search / discovery** | PARTIAL | CLI: literal, regex, rect, term-file, case folding. Page: literal terms only | Page parity; OCR |
| **Community: manual redaction** | DELIVERED | CLI `--rect page:x,y,w,h`; page uses term selection | Page has no rectangle tool |
| **Community: verification** | DELIVERED | Same verifier for page, CLI and API | — |
| **Community: CLI** | DELIVERED | `bin/redactlocal.mjs`; `redact` / `verify` / `inspect`; documented exit codes `0`–`3`, `64`, `65`, `70`; 59 contract assertions | — |
| **Community: docs** | PARTIAL | `README.md`, `docs/ARCHITECTURE.md`, `docs/THREAT_MODEL.md`, `docs/KNOWN_LIMITATIONS.md`, `docs/IMPLEMENTATION_ROADMAP.md`, `docs/INITIAL_AUDIT.md` | Contribution guide, code of conduct, changelog, release process |
| **Community: reproducible tests** | DELIVERED | `npm test` → exit 0: 23 engine, 22 fixtures, 59 CLI, 204 fuzz over 132 mutants, 292 API, 28 queue timeouts, 25 OpenAPI, 111 JS SDK, 108 Python SDK; every feature suite was shown RED against the tree before its implementation landed | Property-based tests over *generated* layouts. The fuzz suite covers corrupted input, not generated valid input |
| **Adversarial synthetic PDF corpus** | DELIVERED | `test/helpers/fixtures.mjs`; 22 fixtures; 21 `VERIFIED`, `image-xobject` `INCOMPLETE` by design | Corpus target was ≥60; grow it |
| **Synthetic fixtures, no real customer documents** | DELIVERED | Every fixture is built in memory by `src/pdf-builder.js` / `fixtures.mjs` | — |
| **Enterprise: REST API** | DELIVERED | `server/api.mjs`; 37 routes; `292 passed` API contract; `openapi/spec.json` (32 paths / 37 operations) with `test/openapi.test.mjs` parity in both directions against the live router. Per-key and per-address rate limiting (429 `rate_limited` + `retry-after`), per-job timeouts (`jobTimeoutMs`, advertised by `GET /v1/capabilities`), retention enforcement, document deletion, the metrics endpoint, batch cancel/retry/report and session authentication (`POST/GET /v1/sessions`, `DELETE /v1/sessions/:id` — `rls_` tokens stored as SHA-256 digests, capped at the minting key's role, dead when that key is revoked) all shipped and covered | Generated HTML reference; a cross-process rate-limit counter (see roadmap Phase 5) |
| **Enterprise: SDKs** | DELIVERED | `sdk/javascript/redact-local.js` (zero-dependency ESM on `fetch`, covering all 37 operations, `sdk/javascript/test.mjs` 111 assertions against a real server); `sdk/python/redact_local/client.py` (stdlib `urllib`, same surface, `sdk/python/test_client.py` 108 assertions against a real server spawned via `test_server.mjs`); both wired into `npm test` | Published packages (npm / PyPI) not created — the SDKs ship in-repo |
| **Enterprise: batch** | DELIVERED | `POST /v1/batches`, `GET /v1/batches/:id`, `POST /v1/batches/:id/cancel`, `POST /v1/batches/:id/retry` and `GET /v1/batches/:id/report` in `server/api.mjs`; `batches` collection in `server/store.mjs`. All-or-nothing pre-flight: every document id is resolved for the tenant and the whole quota is checked *before* the first job is enqueued, so a refused batch leaves no job and no batch record. Batch status is derived from its child jobs rather than stored twice, so it cannot drift; the derivation distinguishes `running`, `complete`, `partial`, `cancelled` and `empty`. Cancellation withdraws only jobs that have not started — a running redaction is reported as not cancellable rather than falsely declared stopped — and marks them `refused` with error code `cancelled` instead of deleting them, so the batch keeps accounting for every document it was given. A retry re-enqueues failed and refused jobs and **supersedes** the originals into `supersededJobIds` (appending would pin the derived status at `partial` forever and let a second retry duplicate work already in flight), recording `retriedFrom` on each replacement; the selection must be restated because selections are never persisted. The report endpoint returns one JSON manifest of ids, statuses, verdicts, per-check outcomes and counts — never a selection, a matched value or document content — and is deliberately not an archive: a zip writer would be a dependency beside confidential bytes for no audit value the manifest lacks. Size capped by `entitlements.batchMaxFiles` (200 Enterprise, 1 Community), the same number `GET /v1/capabilities` advertises. Covered by the batch block of `test/api.test.mjs` and both SDK suites | — |
| **Enterprise: AI-assisted PII discovery** | PARTIAL | `server/pii.mjs` rule engine with checksum validation, confidence, reason, masked preview | Not AI/ML; no evaluation harness; no custom detectors |
| **Enterprise: OCR** | NOT DELIVERED | No engine, provider or adapter anywhere in `src/`, `server/`, `bin/` | OCR provider; until then the OCR-layer and image-region checks report `INCOMPLETE` |
| **Enterprise: review workflows** | PARTIAL | Persisted review state with accept/reject decisions, an apply gate that refuses with 409 when a candidate no longer resolves, immutability after apply, per-tenant scoping and audit entries for `review.created` / `review.decided` / `review.apply` / `review.assigned` / `review.commented` / `review.bulk_decided` / `review.comment_deleted`; `FEATURES.REVIEW_WORKFLOW` gates the routes; assignment to a live key id with an oldliest-first queue (`mine=1`, `unassigned=1`, `assignedTo=<keyId>`); threaded comments (author-only delete; comment prose is stored verbatim and deliberately not scanned for document values — stated in the route comment and the spec); bulk decisions require an explicit selector (`types`, `confidence` or `candidateIds`) and default to pending-only | No review UI: the workflow is reachable through the API and both SDKs, but nothing in this repository renders it. Batch cancel, retry and reporting are implemented — see the batch row |
| **Enterprise: audit** | DELIVERED | `server/audit.mjs` hash-chained append-only log with `verify()` and paging; `GET /v1/audit` | — |
| **Enterprise: RBAC** | DELIVERED | `server/auth.mjs`; `owner`/`admin`/`analyst`/`viewer`; permission per route; escalation guard (an admin cannot mint an owner) | — |
| **Enterprise: SSO-ready design** | NOT DELIVERED | Only a `FEATURES.SSO_READY` constant in `config/editions.mjs` | A design document and an actual provider seam. A feature constant is not a design |
| **Enterprise: metering** | DELIVERED | `server/metering.mjs`; quota checked **before** work starts; refusal is `429 quota_exceeded` with no job created | — |
| **Enterprise: billing interfaces** | PARTIAL | `server/billing.mjs` seam; null adapter throws `not_implemented`; live mode without an adapter refuses to start | A real adapter; no live payments |
| **Configurable pricing** | PARTIAL | `config/editions.mjs` holds list prices in integer minor units, marked `proposed: true` | `index.html:96` hardcodes a $29 Stripe **test** link outside that config |
| **Truthful marketing** | DELIVERED | `README.md` and `LAUNCH.md` rewritten against verified behaviour at `b95bdc3`; no testimonials, logos, certifications, ARR, retention or usage figures claimed anywhere | — |
| **Compliance-readiness docs (never certification)** | PARTIAL | `docs/THREAT_MODEL.md` states the control set and what is absent | No dedicated compliance-readiness document; none should claim certification |
| **Never claim 100% PII detection** | DELIVERED | `KNOWN_LIMITATIONS.md` §26: verification proves absence only of what was searched for | — |
| **Never expose secrets in API errors** | DELIVERED | `server/errors.mjs` envelopes; `test/api.test.mjs` asserts a 404 does not echo a document id | — |
| **Never upload documents to third-party AI by default** | DELIVERED | `app.js` has no `fetch`/`XHR`/WebSocket/beacon; the API makes no external calls | — |
| **Never convert INCOMPLETE/UNSUPPORTED into VERIFIED** | DELIVERED | Monotonic aggregation `FAILED > UNSUPPORTED > INCOMPLETE > VERIFIED`; `validateReport` rejects a headline weaker than its own checks | — |
| **Never mark unsupported structures as safely processed** | DELIVERED | DCT/JPX/CCITT/JBIG2 refused by name → `UNSUPPORTED`; encrypted → `EncryptedDocumentError` | — |
| **Fail-closed bounds** | DELIVERED | `src/limits.js` enforced by lexer, filters, parser | — |
| **Maintainability for a small team** | PARTIAL | Files mostly under 400 lines; module boundaries documented in `ARCHITECTURE.md` | The two live engine generations (§2.1) must be consolidated |
| **LICENSE** | DELIVERED | `LICENSE` (MIT, 2026); `package.json` `"license": "MIT"` | — |
| **CI** | VERIFIED | `.github/workflows/ci.yml`: `npm ci` + full `npm test` on Node 22/26 Linux and Node 26 Windows, a container build, a `/healthz` probe and the suite re-run inside the image. Run 51775363904 on `5fe6648` passed all four jobs; the earlier container failures were the missing interpreter, now installed in the image | Generated HTML API reference |
| **Deployment** | PARTIAL | `Dockerfile` + `.dockerignore`: Node 26 Alpine, non-root `uid 1000`, `HEALTHCHECK` via `node -e fetch`, full install because check 13 needs `pdfjs-dist`. Built and verified locally: suite green inside the image, `/healthz` returns `{"status":"ok"}`, process runs as `uid=1000(node)` | No compose file, no published image, no self-hosted guide |
| **Independent certification** | NOT DELIVERED — and must not be claimed | — | An actual third-party assessment |

## The 14 verification checks

Every check is implemented in `src/verify/verify.js`. The third column states
whether it can return a pass on this build.

| # | Check | Can pass on this build |
| --- | --- | --- |
| 1 | Text extraction verification | Yes |
| 2 | Raw-byte inspection | Yes |
| 3 | Stream decompression and inspection | Yes |
| 4 | Metadata inspection | Yes |
| 5 | Annotation inspection | Yes |
| 6 | Form-data inspection | Yes |
| 7 | Attachment inspection | Yes |
| 8 | Image-region verification | Only for Flate/RunLength/ASCII; DCT/JPX/CCITT/JBIG2 → `UNSUPPORTED` |
| 9 | OCR-layer inspection | No — no OCR exists, so it reports `INCOMPLETE` |
| 10 | Object-reference analysis | Yes |
| 11 | Incremental revision inspection | Yes |
| 12 | Output integrity checks | Yes |
| 13 | Independent parser validation | Node only (`pdfjs-dist` devDependency); reported as not performed in the browser |
| 14 | File-open compatibility checks | Yes |

## How to re-verify this table

```bash
npm test
```

A row that is `DELIVERED` with no matching assertion or file path is a defect in
this document, not a feature.
