# RedactLocal — Threat Model

**Status:** living document · v0.2.0
**Scope:** document processing engine, browser application, CLI, and enterprise API.

---

## 1. What RedactLocal protects against

The threat model starts from the **adversary holding a copy of the exported PDF**, not from a network attacker.

### 1.1 Actors

| Actor | Capability | Goal |
| --- | --- | --- |
| **Recipient of redacted PDF** | Open, copy, extract text, inspect metadata, decompress streams (`pdftotext`, `mutool`, `pdfjs`, `qpdf`) | Recover redacted information |
| **Recipient with scripting tools** | Plus `qpdf --qdf`, `exiftool`, `binwalk`, raw byte search | Recover content through any channel |
| **Malicious PDF author** | Craft a PDF to exploit parser/redactor | Fail open (secret survives), exhaust memory/CPU, or run code |
| **Network attacker** | Traffic on API deployments | Read documents in transit or at rest |
| **Insider with API credentials** | Valid key/role | Read other tenants' documents |
| **Local malware / malicious extension** | Read local files, DOM, memory | Read the document while open |

### 1.2 Assets

1. Original document bytes and sensitive values inside them.
2. Redacted output and verification report.
3. API keys, session tokens, encryption keys (enterprise).
4. Audit records.

### 1.3 Trust boundaries

```
Browser (trusted for the user)
  app.js ──► engine (pure ES modules, no network)
              ├─ Discovery: text, OCR, PII rules
              ├─ Redaction: reconstruct
              └─ Verification: re-parse with independent parser
      │ (optional, explicit opt-in only)          ▲ (enterprise, HTTPS only)
      ▼                                            │
External AI/OCR provider ◄── never default   Enterprise API (modular monolith)
                                               ├─ AuthN / RBAC / tenancy
                                               ├─ Job queue + workers
                                               ├─ Encrypted object store + retention
                                               └─ Audit log / metering
```

## 2. Threats and mitigations

### T1 — Cosmetic redaction (secret still extractable)
Delete glyphs from content streams, replace with equal-advance kerning, draw visible box, rebuild graph, reachability sweep. Covered by regression corpus and independent re-extraction.

### T2 — Secret survives in a hidden channel
Channels: incremental revisions · unreferenced objects · object streams · XMP/DocInfo · annotations/comments · form values and appearance streams · embedded files · JavaScript/actions · optional content groups · thumbnails · OCR text layers · hidden text (`Tr 3/7`) · clipped text · alternate content · outlines · multimedia · duplicate runs.
Each channel is (a) sanitised, (b) searched and tested by verification, or (c) reported `UNSUPPORTED`/`INCOMPLETE` with export blocked unless explicitly accepted. The verifier never reports `VERIFIED` for a check that did not run.

### T3 — Text representation gaps (CID, ToUnicode, multi-byte)
Decode glyphs through `/ToUnicode` CMaps and `/Differences` encodings before matching; normalise Unicode (NFC) and case-fold; never assume latin1. Undecodable fonts mark the page `UNSUPPORTED`.

### T4 — Malicious / malformed PDFs
Bounded decompression, length caps, recursion depth caps, cycle detection in page tree and form expansion, object limits. Parse failure fails **closed** — never returns a "successful" output.

### T5 — Image-embedded secrets
Image XObjects and inline images are inventoried. Redacting an image region re-encodes the image with region pixels **destroyed**; never a drawn overlay. OCR bounding boxes map into image space so the underlying pixels are removed.

### T6 — Verification is not independent
Verification re-reads output bytes with a separate code path (`verify.js`) and, where available, a second parser. It checks extracted text, decoded streams, metadata, annotations, forms, attachments, images, reachability, incremental history, structure. Statuses `VERIFIED`, `FAILED`, `INCOMPLETE`, `UNSUPPORTED`; `INCOMPLETE`/`UNSUPPORTED` can never be upgraded.

### T7 — Browser-side exfiltration
No `fetch`/`XMLHttpRequest`/analytics/external assets; CSP forbids network; optional external OCR/AI calls require explicit configuration and consent, off by default, documented.

### T8 — Local device compromise / extensions
Out of scope to defend, in scope to disclose: browser-side processing does not protect against a compromised device, malicious extension, or local malware.

### T9 — Enterprise API: unauthorised access, cross-tenant leakage
Hashed API keys with rotation, RBAC (owner/admin/reviewer/viewer), tenant isolation enforced in the repository layer, per-tenant storage keys, short-lived signed download URLs, AES-256-GCM at rest, audit log, rate limits.

### T10 — Resource exhaustion (API)
File-size limits before parsing, queue concurrency caps, per-job timeouts, bounded decompression, memory ceilings, per-key/IP rate limiting, idempotency keys.

### T11 — Errors/logs leaking content
Errors carry codes and offsets, never document text. Reports contain hashes, counts, categories — never matched values.

### T12 — Data retention
Configurable retention (default: originals deleted after processing, outputs after a window), explicit delete endpoints, private temp dirs removed in `finally`.

## 3. Explicit non-goals

- Protecting against a fully compromised client device or malicious extension.
- DRM.
- Breaking encryption without a password (reject and explain).
- Certifying GDPR/DPDP/SOC 2/ISO 27001 (document controls and gaps instead).

## 4. Security invariants (tested)

1. A redacted term must not appear in output text extraction, decoded streams, or raw bytes.
2. Output contains no incremental revisions; every object is reachable from the catalog.
3. No check reported `VERIFIED` unless it actually executed.
4. `INCOMPLETE` and `UNSUPPORTED` are never converted to `VERIFIED`.
5. The browser app makes zero network requests.
6. Parser limits cause a closed failure, never a truncated "success".
