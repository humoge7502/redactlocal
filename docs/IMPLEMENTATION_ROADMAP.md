# RedactLocal — Implementation Roadmap

**Baseline:** `b95bdc3` · **Status:** in progress

Work is ordered by security value. Each phase states its deliverables, what
actually exists, and the exit test that proves it. A phase is marked COMPLETE
only when that exit test has been run and passed. Everything else says plainly
what is missing — a phase is never marked complete because code exists.

---

## Phase 0 — Audit & architecture (COMPLETE)
- [x] Full repository read, baseline test run, adversarial probes P1–P9
- [x] `docs/INITIAL_AUDIT.md`, `docs/THREAT_MODEL.md`, `docs/ARCHITECTURE.md`, this roadmap, `docs/KNOWN_LIMITATIONS.md`

The four living documents this phase originally listed — `PROGRESS.md`,
`DECISIONS.md`, `REMAINING_WORK.md`, `RELEASE_READINESS.md` — were never
written. Their content is carried by this roadmap and `KNOWN_LIMITATIONS.md`.
They are not listed as deliverables until there is a real need to split them out.

## Phase 1 — Security foundation (engine) — COMPLETE
1. **Bounds & fail-closed** — limits live in `src/limits.js` (not the originally
   planned `core/security.js`); lexer, filters and parser enforce them.
2. **Parser correctness** — xref tables and xref streams, incremental chain
   last-wins, generation-aware refs, object streams, `/Encrypt` →
   `EncryptedDocumentError`, page tree with inheritance and a cycle guard.
3. **Unicode & fonts** — `/ToUnicode` CMap parser, `/Encoding /Differences`,
   simple + Type0 decoding, width tables, NFC normalisation
   (`src/text/fonts.js`), case-folding at match time.
4. **Glyph geometry** — `Tm × CTM` order, `Tz/Tc/Tw/Ts/Tr`, per-glyph quads in
   page space, clipping tracked via `W`/`W*` (`src/text/extractor.js:312`),
   invisible-text detection, cross-stream glyph sequence.
5. **Form XObject + annotation appearance streams** — recursive traversal with
   CTM, inherited resources, cycle and depth limits; `/AP /N` appearance
   streams are traversed too (`src/text/extractor.js:600`).
6. **Redactor** — exact-advance deletion, no layout shift, invisible-glyph
   removal, operator rewrite for `Tj/TJ/'/"`, per-stream rewriting.
7. **Sanitiser** — metadata, XMP, annotations, AcroForm/XFA, attachments,
   JS/actions, OCG layers, thumbnails, outlines, duplicate objects.
8. **Image redaction** — image XObject decode (Flate/RunLength/ASCII), region
   pixel destruction with re-encode and re-decode confirmation. DCT/JPX/CCITT/
   JBIG2 report `UNSUPPORTED` for pixel edits, by name, with no overlay path.
9. **Verification subsystem** — independent re-read, decoded-stream scan,
   metadata/annotation/form/attachment/image checks, reachability,
   incremental-history check, structure check, optional `pdfjs-dist`
   cross-check; statuses `VERIFIED | FAILED | INCOMPLETE | UNSUPPORTED`; report
   carries counts and hashes, never secret values.

**Exit test:** the adversarial regression corpus passes and every supported case
is clean under raw-byte, decoded-stream and extracted-text scan. Passed at
**22 fixtures**, not the ≥60 originally scoped — the corpus is smaller than
planned and that shortfall is tracked under Phase 2, not papered over.

```
22 fixture(s) held to the artefact invariants, 0 problem(s)
```

## Phase 2 — Testing (PARTIAL)
- [x] Corpus builder — `test/helpers/fixtures.mjs` (22 synthetic fixtures:
  fonts, encodings, compression, forms, annotations, attachments, metadata,
  incremental updates, encrypted, malformed, repeated, invisible, clipped,
  rotated, render modes, images, inline images).
- [x] Unit, integration and contract tests — `test/engine.test.mjs` (23),
  `test/security.test.mjs` + `test/full-pipeline.mjs` (corpus),
  `test/cli.test.mjs` (59), `test/fuzz.test.mjs` (204 over 132 mutants),
  `test/api.test.mjs` (63), `test/browser-test.html`.
- [x] Differential test against `pdfjs-dist` (devDependency; CLI and API only).
- [x] Fuzz test — `test/fuzz.test.mjs`. A seeded LCG (no `Math.random`, no
  clock) mutates every fixture three ways — random byte overwrites, truncation,
  splat — for 132 deterministic mutants, and asserts two properties: no
  corrupted input ever reports `VERIFIED` while a declared secret survives in
  its output, and every failure is a `RedactLocalError` with a code rather than
  a bare `Error`. The second property is not hypothetical. A scratch probe over
  200 mutations once found 119 of them dying untyped, which made the CLI exit
  `70` ("internal error") for a malformed download; the suite was then run
  against the unfixed engine and failed 56 of 204 assertions at exactly the two
  throw sites the fix retyped, before passing 204/204 once restored.
- [ ] Property-based tests over *generated* layouts and terms (random page
  geometry, font metrics, term placement → invariants). The fuzz suite covers
  corrupted input, not generated valid input; these are different properties.
- [ ] Grow the corpus past 60 cases.
- [ ] `docs/SECURITY_TESTING.md`, `docs/SECURITY_TEST_RESULTS.md` — not written.

## Phase 3 — Product experience (NOT STARTED)
- [ ] `web/` workspace: page navigation, zoom, text and region selection,
      review panel, confirm, apply, verification panel, export PDF + report.
- [ ] Accessibility (WCAG 2.2 AA), responsive layout, CSP, privacy disclosures.

The shipped page (`index.html` + `app.js`) is a single view: drop a file, type
exact terms, redact, read the report. It has no zoom, no region selection, no
case toggle and no regex input. Those exist in the CLI only.

## Phase 4 — AI-assisted discovery (PARTIAL)
- [x] Rule-based PII discovery — `server/pii.mjs` (`discoverPii`,
      `DETECTOR_TYPES`, `maskValue`): checksum-validated card and IBAN
      detection plus the common identifier types, with confidence and
      explanation. Exposed at `POST /v1/discoveries`; API-side only, not in
      the browser page.
- [ ] OCR. No engine, no provider, no adapter. The OCR-layer verification check
      therefore reports `INCOMPLETE`, never a pass.
- [ ] Evaluation harness (precision/recall/F1 on a labelled synthetic set).
- [ ] Allow/deny lists and custom detector configuration.

Originally scoped as `discover/pii.js` and `discover/ocr.js`; the rule engine
landed in the API instead, and the OCR adapter does not exist at all.

## Phase 5 — Enterprise backend (PARTIAL)
- [x] Multi-tenant API — orgs, API keys (scrypt), RBAC over
      owner/admin/analyst/viewer, documents, durable job queue, hash-chained
      audit log, monthly metering with the quota checked before work starts,
      idempotency keys, paginated audit reads, health endpoint, error envelope.
- [x] Review workflow — `POST /v1/reviews` persists discovery candidates as
      offsets, type, confidence and a masked preview; decisions are accept /
      reject / pending; `POST /v1/reviews/:id/apply` re-runs discovery over the
      same content-addressed bytes, resolves accepted offsets to literals in
      memory only, and refuses with 409 if any candidate no longer matches. An
      applied review is immutable. `review.created`, `review.decided` and
      `review.apply` are audited; the literals never are.
- [x] Batch redaction — `POST /v1/batches` and `GET /v1/batches/:id`, backed by
      a `batches` collection in `server/store.mjs`. The contract is
      all-or-nothing: every document id is resolved for the caller's tenant and
      the whole batch's quota is checked before a single job is enqueued, so a
      refused batch leaves no job and no batch record behind. Batch status is
      derived from its child jobs rather than stored a second time, so it cannot
      drift from them. Size is capped by `entitlements.batchMaxFiles`, the same
      number `GET /v1/capabilities` was already advertising — before this route
      existed that number described nothing.
- [x] Batch cancel and retry, plus a per-batch report bundle.
      `POST /v1/batches/:id/cancel` withdraws every job still in `queued` and
      leaves running jobs alone — reporting a running redaction as stopped would
      be a false statement about that document — so the response carries
      `cancelled`, `running` and `alreadySettled` counts, and a batch where
      nothing could be withdrawn is a 409 that says whether the jobs are running
      or finished. A withdrawn job becomes `refused` with error code `cancelled`
      and is never deleted, so the batch keeps accounting for every document it
      was given. `POST /v1/batches/:id/retry` re-enqueues every failed or refused
      job and **supersedes** the originals: appending would leave a failed
      attempt in `jobIds` and pin the derived batch status at `partial` forever,
      and a second retry would re-enqueue work already in flight. Superseded ids
      move to `supersededJobIds` and each replacement records `retriedFrom`. The
      selection must be restated, because selections are never persisted — a
      retry cannot reuse the original payload by construction. Both routes keep
      the creation-time all-or-nothing rule: every document is resolved and the
      whole quota checked before the first job is enqueued. A cancelled batch
      derives the status `cancelled`, a jobless batch `empty`; both are distinct
      from `partial`, which would describe work that never ran as work that went
      wrong. `GET /v1/batches/:id/report` returns one JSON manifest — ids,
      statuses, verdicts, per-check outcomes and counts — deliberately not an
      archive: a zip writer would be a dependency sitting beside confidential
      bytes for no audit value the manifest does not already carry. It never
      contains a selection, a matched value or document content. Covered by the
      batch cancel/retry/report block of `test/api.test.mjs` (gated queue, so the
      partial cancellation is observable) and by both SDK suites.
- [x] Reviewer assignment, a review queue, reviewer comments and bulk
      decisions — `POST /v1/reviews/:id/assign` (unassign by sending `null`;
      assignees must be a live key in the same organisation), `GET /v1/reviews`
      with `mine=1`, `unassigned=1` and `assignedTo=<keyId>` oldliest-first;
      `POST/GET/DELETE /v1/reviews/:id/comments` (author-only deletion,
      non-author reported as 404); `POST /v1/reviews/:id/decisions/bulk` with
      an explicit selector (`types`, `confidence` or `candidateIds`) and
      `onlyPending` defaulting to true, refusing a selector that matches
      nothing. Covered by the "reviewer comments and bulk decisions" block of
      `test/api.test.mjs` and both SDK suites.
- [x] Session authentication — `POST /v1/sessions` in `server/api.mjs` mints a
      short-lived `rls_<id>_<secret>` token that is accepted wherever an API key
      is; `server/auth.mjs` stores only a SHA-256 digest, runs a timing-safe
      comparison whether or not the id exists, and resolves expiry from the
      stored `expiresAt` rather than a timer. `GET /v1/sessions` lists the
      organisation's sessions (never a secret; `expired` derived at read time)
      and `DELETE /v1/sessions/:id` ends one — a caller may always end its own,
      anyone else's needs `key:manage`. The requested role may never exceed the
      minting caller's own role, and a requested TTL is clamped to the
      deployment ceiling. A session is only as live as the key that minted it:
      revoking that key kills every session it opened, and a session whose
      minting key cannot be found fails closed. Deliberately a bearer token
      rather than a cookie, so no cross-origin form can carry it. Covered by
      the sessions and session-expiry blocks of `test/api.test.mjs` (the latter
      drives a mutable clock, so expiry is proven without sleeping) and both
      SDK suites.
- [x] Retention enforcement — `api.purgeExpired()` in `server/api.mjs` removes
      documents and finished jobs older than `entitlements.retentionDays`
      (0 disables it for the Community edition). It never deletes the audit
      log, never deletes a document with an active job or an open review, and
      removes a blob only when no remaining record references it.
      `server/index.mjs` runs a sweep at startup and hourly
      (`REDACTLOCAL_RETENTION_INTERVAL_MS` overrides the cadence); the
      capabilities response reports `retentionDays`. Covered by the
      retention block of `test/api.test.mjs`.
- [x] Document deletion endpoint — `DELETE /v1/documents/:id` in `server/api.mjs`:
      owner-scoped (viewer gets 403), unknown/foreign id is a 404 that does not
      confirm existence, 409 while an active job or an open review references
      the document, removes the content-addressed blob only when no other
      record shares the hash, audited as `document.deleted`; covered by the
      document-deletion block of `test/api.test.mjs` and both SDK suites.
- [x] Metrics endpoint — `GET /v1/metrics` in `server/api.mjs` (requires `audit:read` + `AUDIT_LOG`): per-tenant counts only — documents, jobs and reviews by status, batches, keys, audit chain state, current-period usage. Never returns document content; covered by the metrics block of `test/api.test.mjs` and both SDK suites.
- [x] Per-address rate limiting — `server/api.mjs` keeps a sliding one-minute
      window per API key (`RATE_MAX_REQUESTS`, 600/min) and per client address
      (`RATE_MAX_REQUESTS_PER_ADDRESS`, 1800/min — deliberately higher, so a
      shared NAT address is throttled only after a single client on it would
      already have been). `X-Forwarded-For` is read only when `trustedProxy` is
      set, so a client cannot choose its own bucket by forging a header. The
      address check runs before route matching, so an unauthenticated flood is
      absorbed without touching the router. Both ceilings are configurable
      (`REDACTLOCAL_RATE_PER_KEY`, `REDACTLOCAL_RATE_PER_ADDRESS`) and
      `REDACTLOCAL_TRUST_PROXY=1` enables the forwarded-address bucket.
      Expired buckets are swept opportunistically, so there is no timer to
      leak. Exceeding either ceiling returns 429 `rate_limited` with
      `retry-after`. Covered by the per-address rate-limiting block of
      `test/api.test.mjs`. The counters are in-process.
- [x] Per-job timeouts — `createQueue({ jobTimeoutMs })` in `server/jobs.mjs`,
      set from `REDACTLOCAL_JOB_TIMEOUT_MS` (default 15 minutes; `0` disables)
      and advertised by `GET /v1/capabilities` as `jobTimeoutMs`, so a client
      can tell a slow job from a wedged one. Two mechanisms, because either
      alone is insufficient: the runner is handed a `shouldAbort` predicate the
      engine checks at each page boundary and honours by throwing (the only path
      that actually stops CPU work), plus a timer backstop that settles the
      record and frees the concurrency slot even if a single page never yields.
      A terminal-state guard in `settle()` makes the abandoned work's eventual
      write a no-op, so a timed-out job can never be retroactively rewritten as
      succeeded and no derived artefact is registered for it; the slot release
      is idempotent. The failure is `job_timeout` and produces no output bytes.
      Covered by `test/queue-timeout.test.mjs` — the first suite over the queue,
      so a deadline that silently never fired would previously have passed CI.
- [ ] Shared rate-limit counter — required before running more than one API
      process behind a load balancer, since each process currently keeps its
      own windows.
- [x] OpenAPI 3.1 specification — `openapi/spec.json`, 32 paths / 37 operations
      matching the live router, full request/response schemas and the 15-code
      error vocabulary. `test/openapi.test.mjs` compares the document with
      `createApi().routes` in both directions and pins the `ErrorCode`, `Role`,
      `DetectorType` and `VerificationStatus` enums to the modules that own
      them (proven non-vacuous by three injected drifts). No generated HTML
      reference yet.
- [ ] Durable storage beyond a single-node JSON file (see
      `docs/KNOWN_LIMITATIONS.md` §16–17).

## Phase 6 — Developer platform (PARTIAL)
- [x] CLI — `bin/redactlocal.mjs`, `redact` / `verify` / `inspect`, flags for
      terms, patterns, rectangles, case folding, JSON or text reports, and
      exit codes that distinguish a verdict (`0`–`3`) from a usage error (`64`),
      malformed input (`65`) and an internal failure (`70`). Engine refusals are
      typed, so an encrypted document or a refused filter exits `2` rather than
      being reported as a crash.
- [x] JS SDK — `sdk/javascript/redact-local.js`, zero-dependency ESM on `fetch`,
      covering all 37 operations; typed `RedactLocalError` carrying the
      server's code, status and request id. `sdk/javascript/test.mjs` drives it
      against a real server on an ephemeral loopback port (92 assertions).
- [x] Python SDK — `sdk/python/redact_local/client.py`, zero-dependency on
      `urllib`; mirrors the JS surface. `sdk/python/test_client.py` spawns a
      real Node server (`test_server.mjs`) and drives the client against it
      (89 assertions).
- [x] OpenAPI spec — see Phase 5; `openapi/spec.json` + `test/openapi.test.mjs`.
- [x] Container image: `Dockerfile` + `.dockerignore`. Node 26 Alpine, non-root
      (`uid 1000`), `HEALTHCHECK` using `node -e fetch` because the slim base has
      no curl. It installs devDependencies on purpose — `src/verify/verify.js`
      loads `pdfjs-dist` for check 13 and reports `INCOMPLETE` without it, so a
      `--omit=dev` image would install cleanly and quietly verify less.
      Verified locally: image builds, suite green inside it, `/healthz` answers.
- [ ] `docker-compose.yml` and a self-hosted deployment guide.
- [x] Worked examples — `examples/javascript-walkthrough.mjs` and
      `examples/python-walkthrough.py` (each starts the real server and runs the
      full flow, verified locally), plus a curl walkthrough and error-code table
      in `examples/README.md`.

## Phase 7 — Commercialisation (PARTIAL)
- [x] `config/editions.mjs` entitlements (`community`, `enterprise`), metering,
      and a billing seam — `createBilling` returns a null adapter whose money
      methods throw `not_implemented`; live mode without an adapter refuses to start.
- [ ] Billing adapter. None ships; `GET /v1/billing` says so.
- [ ] Configurable pricing. The $29 session price is hardcoded in
      `index.html:96` as a Stripe test link, while the API's list prices live in
      `config/editions.mjs`. Those two sources must be reconciled before any
      pricing claim is made in public.
- [ ] Pricing documentation.

## Phase 8 — Website & documentation (NOT STARTED)
- [ ] Public site pages (home, product, security, architecture, docs, pricing,
      enterprise, API, contact, privacy, terms, disclosure, changelog).
- [ ] Contribution guide, code of conduct, licence inventory, changelog,
      release process.
- [x] `LICENSE` (MIT, 2026) and `package.json` `"license": "MIT"`. The file now
      backs the claim `README.md` was already making.
- [ ] Licence inventory of the one dependency (`pdfjs-dist`) before any public
      redistribution claim.

## Phase 9 — Reliability & release prep (NOT STARTED)
- [ ] Reproducible benchmarks and resource-limit tests.
- [x] CI workflow: `.github/workflows/ci.yml`. `npm ci` plus the full `npm test`
      on Node 22 and 26 (Linux) and 26 (Windows), a container build, a `/healthz`
      probe against the running container, and the whole suite re-run inside the
      image. The in-image suite needs an interpreter because `npm test` ends with
      the Python SDK tests, so the `Dockerfile` installs `python3`; without that
      the container job exited 127 on every push.
- [x] First real CI run on a pushed commit. Run 51775363904 on `5fe6648`:
      all four jobs — node 22, node 26, node 26 on Windows and the container
      build + in-image suite — completed with `success`. Earlier pushes failed
      only the container job, which is what the `python3` line above fixed.
- [ ] Release and rollback instructions.
- [ ] Compliance-readiness, commercial-readiness and acquisition-readiness docs.
- [ ] Final requirements matrix (`| Requirement | Status | Evidence | Remaining work |`).
