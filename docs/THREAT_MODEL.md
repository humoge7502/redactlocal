# RedactLocal — Threat Model

**Status:** living document · v0.2.0 · **Baseline:** `b95bdc3`
**Scope:** document processing engine, browser application, CLI, and enterprise API.

Every mitigation below names a mechanism that exists in this tree. Where a
control is missing, the section says so and names the residual risk instead of
describing an intention. A threat model that describes controls you did not build
is worse than none: it tells an auditor to stop looking.

---

## 1. What RedactLocal protects against

The threat model starts from the **adversary holding a copy of the exported PDF**,
not from a network attacker.

### 1.1 Actors

| Actor | Capability | Goal |
| --- | --- | --- |
| **Recipient of redacted PDF** | Open, copy, extract text, inspect metadata, decompress streams (`pdftotext`, `mutool`, `pdfjs`, `qpdf`) | Recover redacted information |
| **Recipient with scripting tools** | Plus `qpdf --qdf`, `exiftool`, `binwalk`, raw byte search | Recover content through any channel |
| **Malicious PDF author** | Craft a PDF to exploit parser/redactor | Fail open (secret survives), exhaust memory/CPU, or run code |
| **Network attacker** | Traffic to an API deployment | Read documents in transit |
| **Insider with API credentials** | Valid key at some role | Read another tenant's documents |
| **Local malware / malicious extension** | Read local files, DOM, memory | Read the document while open |

### 1.2 Assets

1. Original document bytes and sensitive values inside them.
2. Redacted output and verification report.
3. API keys and the scrypt digests that verify them (enterprise).
4. Audit records.

### 1.3 Trust boundaries

```
Browser (trusted for the user)
  app.js ──► engine (pure ES modules, no network calls in app.js)
              ├─ Analysis: text layer, object inventory, hidden channels
              ├─ Redaction: reconstruct
              └─ Verification: 14 checks; optional second parser
      │                                            ▲ (enterprise, HTTPS by operator)
      │ no outbound calls today                    │
      ▼                                            │
  (no external AI/OCR          Enterprise API (modular monolith)
   integration exists)                          ├─ AuthN / RBAC / tenancy
                                                ├─ Job queue (in-process, durable)
                                                ├─ Content-addressed object store
                                                │    BYTES ARE UNENCRYPTED (T9)
                                                └─ Audit log / metering
```

The browser page contains no CSP meta tag and the app makes no outbound requests
today. That is a property of the current code, not an enforced control — see T7.

## 2. Threats and mitigations

### T1 — Cosmetic redaction (secret still extractable)
Delete the glyphs from the content stream, replace each with an equal-advance
kerning adjustment so surrounding layout does not move, rebuild the object graph,
then sweep reachability from the catalog so no original revision is written out.
Covered by the regression corpus and by independent re-extraction in the verifier.

### T2 — Secret survives in a hidden channel
Channels: incremental revisions · unreferenced objects · object streams ·
XMP/DocInfo · annotations and comments · form values and appearance streams ·
embedded files · JavaScript and actions · optional content groups · thumbnails ·
hidden text (`Tr 3`/`Tr 7`) · clipped text · alternate content · outlines ·
multimedia · duplicate runs.
Each channel is (a) sanitised, (b) searched and tested by verification, or
(c) reported `UNSUPPORTED`/`INCOMPLETE`. The verifier never reports `VERIFIED`
for a check that did not run.

### T3 — Text representation gaps (CID, ToUnicode, multi-byte)
Decode glyphs through `/ToUnicode` CMaps and `/Encoding /Differences` before
matching; normalise Unicode and case-fold where the caller asks for it; never
assume latin1. A font that cannot be mapped marks the page `UNSUPPORTED` rather
than being assumed clean.

### T4 — Malicious / malformed PDFs
Bounded decompression, length caps, recursion depth caps, cycle detection in the
page tree and form expansion, object limits (`src/limits.js`). Parse failure fails
**closed** — a run never returns a "successful" truncated output.

### T5 — Image-embedded secrets
Image XObjects and inline images are inventoried. Redacting an image region
overwrites the sample bytes in place, re-encodes, then **re-decodes and confirms**
that every covered sample changed. There is no overlay path: a drawn rectangle is
never used to represent a redacted pixel region.
**Residual:** DCT/JPX/CCITT/JBIG2 cannot be decoded by the dependency-free core,
so a region edit inside those codecs reports `UNSUPPORTED` instead of being
approximated. No OCR layer exists in this build, so no OCR-derived region mapping
is available or claimed.

### T6 — Verification is not independent
Verification re-reads the output bytes through a separate code path and, where
`pdfjs-dist` is installed, a second parser. It checks extracted text, decoded
streams and raw bytes, metadata, annotations, forms, attachments, image regions,
reachability, incremental history and output structure — the 14 checks. Statuses
`VERIFIED`, `FAILED`, `INCOMPLETE`, `UNSUPPORTED`; `INCOMPLETE` and `UNSUPPORTED`
can never be upgraded, and `validateReport` rejects a report whose headline is
weaker than its own checks.

### T7 — Browser-side exfiltration
`app.js` contains no `fetch`, `XMLHttpRequest`, `WebSocket` or `sendBeacon`, and
loads no third-party scripts or fonts. The privacy claim is checkable by reading
the file.
**Implemented, with residuals stated plainly:** the page carries a
Content-Security-Policy meta tag (`default-src 'none'`, `script-src 'self'`
with no `unsafe-inline`/`unsafe-eval`, `connect-src 'none'`, `object-src
'none'`), pinned by `test/csp.test.mjs`, so the browser — not just the code
as written — blocks request injection. Two residuals remain: `style-src`
keeps a deliberate `'unsafe-inline'` concession for the inline stylesheet,
and `frame-ancestors` is ignored in meta delivery, so framing protection
still requires a response header from whatever serves the page.

### T8 — Local device compromise / extensions
Out of scope to defend, in scope to disclose: browser-side processing does not
protect against a compromised device, a malicious extension, or local malware.

### T9 — Enterprise API: unauthorised access, cross-tenant leakage
**Implemented.** API keys are `rlk_<hex id>_<hex secret>`; only an scrypt digest
and salt are persisted, so a copy of `store.json` cannot be replayed. An unknown
key id still pays a full derivation before failing, so the endpoint is not a
key-enumeration oracle. Revocation takes effect immediately because digests are
never cached. RBAC over `owner`/`admin`/`analyst`/`viewer` is enforced at the
route by permission name. Tenancy is checked **at the point of lookup**: document
records are keyed per tenant even though bytes are content-addressed and shared,
and a cross-tenant read returns `404`, never `403`, so the API does not confirm
that an identifier exists in another workspace. Downloads are authenticated
`GET /v1/documents/:id` requests, audited like any other read.

**Not implemented, and not claimed:** encryption at rest (object bytes and
`store.json` are plaintext on the operator's disk — volume-level encryption is
the operator's responsibility), key rotation as an operation (revoke and mint a
replacement instead), short-lived signed download URLs, session cookies, and SSO.

### T10 — Resource exhaustion (API)
Upload size is checked **per chunk while reading** and the socket is destroyed on
overshoot, so a caller cannot size an allocation by declaring a large body. The
entitlement's input ceiling is clamped to the engine's hard limit. Decompression
is bounded and the queue's concurrency is capped by configuration.
A per-job wall-clock ceiling is enforced: the engine polls a cancellation
predicate at each page boundary, and a timer backstop settles the job and frees
the concurrency slot even if a single page never yields
(`REDACTLOCAL_JOB_TIMEOUT_MS`, default 15 minutes, `0` disables). A cancelled job
fails with `job_timeout`, produces no output bytes, and its record cannot later
be overwritten by the abandoned work. Rate limiting is applied per API key and
per client address (fixed window per minute, in memory).
**Not implemented, and not claimed:** a rate-limit counter shared across
processes, so a multi-process deployment limits per process rather than in
aggregate; and `X-Forwarded-For` is honoured only when the operator sets
`REDACTLOCAL_TRUST_PROXY=1`, because believing it unconditionally would let a
caller choose its own bucket.

### T11 — Errors/logs leaking content
Error responses carry a fixed code and a server-composed message. An exception
the API did not compose is reported generically as an internal error, because its
text could carry document content. Audit entries record ids, counts and channel
names. Reports carry hashes and counts, never matched values.

### T12 — Data retention
**Implemented.** Originals and derived outputs live in a single object directory
keyed by content hash. Redaction selections are held in memory for the life of a
job and never written to `store.json`.
**Not implemented, and not claimed:** `retentionDays` exists as a commercial
entitlement value but **no process enforces it** — nothing sweeps old objects, and
there is no document-deletion endpoint. An operator running this build must treat
retention as their own policy applied to the data directory, and this document
says so rather than implying a background job exists.

## 3. Explicit non-goals

- Protecting against a fully compromised client device or malicious extension.
- DRM.
- Breaking encryption without a password (reject and explain).
- Certifying GDPR/DPDP/SOC 2/ISO 27001. Controls and gaps are documented; no
  independent assessment has been performed and none is claimed.

## 4. Security invariants (tested)

1. A redacted term must not appear in output text extraction, decoded streams, or raw bytes.
2. Output contains no incremental revisions; every object is reachable from the catalog.
3. No check is reported `VERIFIED` unless it actually executed.
4. `INCOMPLETE` and `UNSUPPORTED` are never converted to `VERIFIED`.
5. A redaction that fails verification writes **no output file** (`FAILED` produces no artefact).
6. Parser limits cause a closed failure, never a truncated "success".
7. `app.js` issues no network requests.
