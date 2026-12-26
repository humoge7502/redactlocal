# RedactLocal — Known Limitations

**Status:** living document · v0.2.0 · **Baseline:** `b95bdc3`

RedactLocal does not claim perfect, universal redaction. Every limitation below
is current behaviour in this repository, verified against the code rather than
carried forward from an earlier plan. Where a capability is absent, it is absent
from the tree — not merely undocumented — and the verification report says so
rather than implying the check ran.

## Engine

1. **Encrypted PDFs are rejected.** A document with `/Encrypt` raises
   `EncryptedDocumentError` ([src/core/document.js:177](src/core/document.js)).
   No build in this repository implements PDF decryption (AES/RC4 key
   derivation), and there is no password option on the CLI or the API. Decrypt
   the file with another tool first, or use an unencrypted copy.
2. **Fonts without `/ToUnicode` and without a usable encoding.** Decoding falls
   back to `/Encoding /Differences`, then to the declared or default encoding,
   and records a warning on the font. If a byte still cannot be mapped, that text
   cannot be *found* by a search term — a detection gap, not a claim that the
   content is clean. The verifier reports what it could and could not re-read.
3. **DCT / JPX / CCITT / JBIG2 image regions.** These codecs are not decodable in
   the dependency-free core; `src/redact/images.js` refuses them by name and the
   region is reported `UNSUPPORTED`. It is **not** replaced with a fill and never
   covered by a drawn rectangle. Flate, LZW, RunLength and ASCIIHex-backed images
   *are* decoded, overwritten at the sample level, and re-read back to confirm
   every covered sample changed.
4. **OCR is not bundled.** No provider ships and `tesseract` is not a dependency.
   Scanned pages therefore have no text layer to match, and verification check 9
   (`ocr-layer`) reports `INCOMPLETE` on any document carrying images —
   `GET /v1/capabilities` returns `ocrProvider: false`.
5. **No external AI provider adapter exists** — not disabled, not stubbed behind
   a flag. Nothing in the engine, CLI or API can send document content anywhere.
6. **Vector outlines are not text.** Text converted to paths cannot be matched by
   search. A manual rectangle removes pixels only where the paint is inside a
   decodable image XObject; otherwise the limitation is reported.
7. **Digital signatures do not survive.** Rebuilding the document invalidates any
   existing signature, and the sanitiser removes `/Perms` and `/SigFlags`
   ([src/redact/sanitize.js](src/redact/sanitize.js)). The report does **not**
   carry a separate "signatures removed" line, so a signature-bearing input needs
   its own review.
8. **JavaScript and rich media are stripped, not executed.** `/Names /JavaScript`,
   `/OpenAction`, `/AA`, `/Renditions` and `AlternatePresentations` are removed.
9. **XFA and AcroForm are removed**, not flattened into page content. Field
   definitions and the XFA packet are both discarded, so a filled form does not
   become static text — the values are gone.
10. **Unusual render modes and clipping are conservative.** If the engine cannot
    prove a glyph is invisible or clipped, it treats the glyph as visible and
    redactable. Over-redacting is the safe direction.
11. **Resource limits are compile-time constants.** The ceilings in
    `src/limits.js` are `Object.freeze`d (256 MiB input, 50 000 pages, 500 000
    objects, depth caps). No environment variable or API setting raises them;
    changing one requires a code change and a re-test.

## Product

12. **The browser page has no PDF rasteriser.** `app.js` renders a text-layer
    preview and match highlighting; `pdfjs-dist` is not imported by the page and
    there is no "visual preview" switch. What the preview shows is what the
    extractor found, not what a PDF reader would paint — a glyph it missed is
    invisible there while still present in the file.
13. **Browser-side processing does not defend against a compromised device,
    malicious extension or local malware.** Out of scope to defend, in scope to
    disclose.
14. **The browser page's CSP is delivered by meta tag, with two residuals.**
    `index.html` now ships a Content-Security-Policy meta tag —
    `default-src 'none'`, `script-src 'self'` with no `unsafe-inline` or
    `unsafe-eval`, `connect-src 'none'` — so "the page makes no network
    request" is enforced by the browser, not merely true of the code as
    written; `test/csp.test.mjs` pins the policy against drift. Residuals:
    `style-src` keeps a deliberate `'unsafe-inline'` concession for the
    page's inline stylesheet (and one inline style attribute `app.js`
    emits), and `frame-ancestors` cannot be delivered by meta at all —
    browsers ignore it there — so clickjacking protection requires a real
    `Content-Security-Policy` response header from whatever serves the
    page, which this static page does not control.
15. **Documents are processed in memory**, bounded by the fixed limits above.

## Enterprise API

16. **Storage is a JSON document, not a database.** `JsonStore` keeps all metadata
    in one `store.json` written atomically (temp file + rename) and bytes in a
    content-addressed `objects/` directory. No SQLite, no WAL, no PostgreSQL path,
    no migration toolchain. Mutations serialise through one in-process chain, so
    this is a single-node pilot store, not a path to horizontal scale.
17. **No encryption at rest.** Object bytes and `store.json` are plaintext on the
    operator's disk. Encrypting the volume is the operator's responsibility, and
    this build does not claim to do it.
18. **Retention is enforced, but only by a single process.** `retentionDays` is
    read: `api.purgeExpired()` removes documents and finished jobs older than
    the window, never deletes the audit log, never touches a document with an
    active job or an open review, and removes a blob only when no remaining
    record references it. `server/index.mjs` sweeps at startup and hourly. Two
    limitations remain: the sweep runs in-process, so a deployment with several
    API processes needs each of them to sweep (they converge on the same state,
    so this is wasteful rather than incorrect); and the window is an entitlement
    field rather than a per-document policy, so a longer window cannot be set
    for one document. Document deletion is `DELETE /v1/documents/:id`.
19. **No billing integration ships.** `createBilling` without an adapter returns
    `enabled: false` and a null adapter whose money methods throw
    `not_implemented`; `GET /v1/billing` states plainly that the deployment cannot
    take payment. `REDACTLOCAL_BILLING_LIVE=true` without an adapter refuses to
    start.
20. **No SSO.** SAML/OIDC are design notes only. Two credential kinds ship:
    API keys (scrypt digests over a prefixed public id) and short-lived
    sessions (`rls_` tokens, stored as a SHA-256 digest, capped at the minting
    key's role and dead when that key is revoked). RBAC over
    `owner`/`admin`/`analyst`/`viewer` applies to both. A session is a browser
    credential, not a federated identity: there is no external IdP, no group
    mapping and no per-user directory.
21. **No key rotation operation.** A key can be revoked (`DELETE /v1/keys/:id`)
    but not rotated in place; rotation is revoke-and-mint.
22. **Rate limiting is in memory, fixed window** — 600 requests/minute per key
    and 1800 per client address, overridable with
    `REDACTLOCAL_RATE_PER_KEY` / `REDACTLOCAL_RATE_PER_ADDRESS`. The address
    bucket reads `X-Forwarded-For` only when `REDACTLOCAL_TRUST_PROXY=1`, so a
    forged header cannot pick its own bucket by default. There is no shared
    counter: each process enforces its own windows, so a multi-process
    deployment is limited per process rather than in aggregate.
    A per-job wall-clock timeout **is** enforced (`REDACTLOCAL_JOB_TIMEOUT_MS`,
    default 15 minutes; `0` disables it) and advertised by
    `GET /v1/capabilities` as `jobTimeoutMs`. Cancellation is cooperative at
    page boundaries, with a timer backstop that frees the queue slot; a job
    cancelled at its deadline reports `job_timeout` and produces no output.
23. **The API serves plaintext HTTP.** TLS is expected to terminate in front of
    it; the process implements none and binds loopback by default.
24. **Redaction selections never reach disk.** Job payloads live in memory for the
    life of the job. A restart mid-queue fails the job with `spec_lost` rather
    than resuming — a deliberate trade, since persisting terms would put the
    answer key beside the document they unlock.

## Verification

25. **The independent-parser cross-check is optional and Node-only.**
    `pdfjs-dist` is a devDependency: it runs in the CLI and API and is
    unavailable in the zero-dependency browser build. When skipped, the report
    records the check as *not performed*, never as passed.
26. **Verification proves absence of what was searched for.** It cannot prove that
    no unknown sensitive value remains; discovery coverage is bounded by the
    terms, patterns and detectors actually configured.
