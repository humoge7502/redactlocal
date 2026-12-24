# RedactLocal — Target Architecture

**Status:** living document · v0.2.0 · **Baseline:** `e2f984b`

---

## 1. Design principles

1. **Security and correctness first.** A feature that cannot be done safely ships as a documented partial capability, never a false claim.
2. **Local-first core.** The engine is pure ES modules with no runtime dependency on a server or network. It runs in browsers, Node, and the CLI.
3. **Reconstruct, don't patch.** Output is always rebuilt from an allow-listed content model.
4. **Independent verification.** The verifier does not share the redactor's code path.
5. **Fail closed.** Unknown structure → `UNSUPPORTED`, never silent pass.
6. **Modular monolith for the API.** One deployable service with clearly separated modules; no premature microservices.
7. **Zero-dependency engine; curated dependencies elsewhere.** Engine stays self-contained; server uses Node built-ins (`node:http`, `node:crypto`, `node:sqlite`) where they are sufficient, and mature libraries only where they measurably add safety.

## 2. Engine pipeline (core, dependency-free)

```
bytes ─► parse ─► analyse ─► discover ─► review plan ─► apply ─► reconstruct ─► verify ─► export
          │          │           │           │             │          │             │
          ▼          ▼           ▼           ▼             ▼          ▼             ▼
     pdf-document  inventory  text/regex/  region       content    fresh       independent
     xref+ObjStm   hidden     rules/PII    selection    rewrite    object      re-parse +
     forms/annots  channels   OCR hooks    (per glyph)  + image    graph +     checks +
                                                         pixel ops  sanitize    second parser
```

### 2.1 Module layout

```
src/
  core/            PDF primitives — no policy
    objects.js         object model (PDFName/Ref/String/Dict/Stream, bytes helpers)
    lexer.js           tokenizer with hard bounds (lengths, depth, nesting)
    filters.js         Flate/ASCIIHex/ASCII85/LZW/RunLength + predictors, bounded output
    security.js        limits, guard errors, fail-closed helpers
    document.js        xref tables + xref streams, incremental chain (last-wins),
                       object streams, encryption detection, page tree w/ inheritance,
                       resource resolution, reachability
    writer.js          deterministic serializer, xref table, info/catalog builders
    builder.js         synthetic fixture builder (tests only)
  text/
    fonts.js           simple + Type0 fonts, /Widths, /W, /Encoding /Differences,
                       /ToUnicode CMap parsing, Unicode normalisation
    content.js         content tokenizer + inline images (BI/ID/EI)
    extractor.js       text state machine (Tm/Tlm/CTM, Tc/Tw/Tz/TL/Ts/Tr), glyph boxes
                       in page space, text-run grouping, Form XObject recursion, clipping
  redact/
    regions.js         region model (page rect, source: text|image|manual), normalisation, merge
    text-edit.js       operator rewriting: per-glyph deletion with exact advance preservation
    images.js          image XObject decode (Flate, DCT pass-through), region pixel removal,
                       re-encode; inline image handling
    sanitize.js        metadata, XMP, annotations, forms, attachments, JS/actions, OCG,
                       thumbnails, outlines, duplicates
  discover/
    search.js          exact/case-insensitive/whole-word/regex/multi-term/Unicode matching
                       over extracted glyph sequence with cross-run & cross-line handling
    pii.js             pattern detectors: email, phone, card (Luhn), SSN, IBAN, DOB, IP,
                       passport-like, custom expressions; confidence + explanation
    ocr.js             pluggable OCR provider interface; local tesseract.js adapter (optional),
                       coordinate mapping, confidence, failure reporting
  verify/
    verify.js          independent checks, status aggregation
    report.js          typed verification report (no secret values)
    pdfjs-adapter.js   optional independent parser cross-check (Node)
  pipeline.js          public orchestration API (load, search, redact, verify)
```

### 2.2 Redaction correctness model

- Every drawn glyph is addressed by `(stream, operatorIndex, glyphIndex)` and its **page-space quad**.
- A redaction region is tested against glyph quads (not a rough baseline box).
- Deleting a glyph replaces it with an exact-advance adjustment `[-advance*1000] TJ`, so all following glyphs keep their original positions. Adjacent surviving glyphs are emitted as a new string; the advance for deleted glyphs uses the *same* font metrics, `Tc`, `Tw`, `Tz` that were active when the original was drawn.
- For invisible text (`Tr 3/7`), the glyph is removed outright (no kerning needed since nothing is painted) — but it is still counted as removed.
- Surviving operators are re-emitted only when modified; unmodified spans are copied byte-for-byte.
- The replacement content stream is built from the original decoded stream; Form XObjects, annotation appearance streams and any content stream that contains a matched glyph are rewritten and re-pointed.

### 2.3 Reconstruction model

1. Start from the source document graph.
2. Apply content rewrites and image rewrites to the graph.
3. Apply **sanitiser** (deny-list over catalog/page/annotation/form/attachments/actions/metadata).
4. Run **reachability sweep** from the catalog root only.
5. Serialize to a new file with a single classic xref, no `/Prev`, no incremental updates.
6. Verification re-parses the serialized bytes with an independent reader path and, if present, `pdfjs-dist`.

### 2.4 Verification statuses

| Status | Meaning |
| --- | --- |
| `VERIFIED` | Every applicable check executed and passed |
| `FAILED` | At least one executed check failed |
| `INCOMPLETE` | Some checks could not execute (runtime limitation) |
| `UNSUPPORTED` | Document uses structures the engine cannot safely process |

Aggregation is monotonic: `FAILED` > `UNSUPPORTED` > `INCOMPLETE` > `VERIFIED`.

## 3. Browser application

- `index.html` + `web/` ES modules. No framework, no bundler required; optional CDN-free build.
- Views: landing → workspace (upload → preview/render → discover → review → apply → verify → export).
- Canvas rendering of pages (via a lightweight pure-JS renderer is out of scope; instead: text-layer layout preview + page thumbnails from embedded image XObjects where present; plus optional pdf.js adapter loaded only when the user opts in to "visual preview").
- Interactive: page navigation, zoom, search highlight, click/drag region select, toggle detections, confirmation before destructive apply, verification report with per-check status, export PDF + report JSON.
- Accessibility: semantic landmarks, labelled controls, focus-visible styles, `aria-live` status, keyboard-operable region selection, reduced-motion support.
- Privacy: strict CSP meta, no network calls, object URL revocation, memory clearing on unload.

## 4. Enterprise API (modular monolith)

```
server/
  app.mjs             composition root, node:http server, routing, middleware
  config.mjs          env-driven config, validation, feature flags
  auth/               users, sessions, API keys (hashed), RBAC
  orgs/               organisations, members, entitlements
  documents/          upload, storage (encrypted), retention, deletion
  jobs/               queue (in-process + SQLite-backed), workers, status, idempotency
  redaction/          wraps src/ engine (worker pool)
  audit/              append-only audit log
  billing/            metering, plans, Stripe test-mode adapter (interface)
  routes/             versioned REST handlers (/v1/...)
  store/              SQLite repository layer (node:sqlite), migrations
  observability/      /health, /ready, /metrics (Prometheus text)
```

- Auth: API keys (`rl_...`), SHA-256 hashed at rest, prefix-indexed lookup, rotation; session cookies for the web console (HttpOnly, SameSite).
- RBAC roles: `owner`, `admin`, `reviewer`, `viewer`.
- Rate limits: token bucket per key and per IP.
- Encryption at rest: AES-256-GCM with per-object nonce; key from `REDACTLOCAL_MASTER_KEY`.
- Job lifecycle: `queued → running → completed | failed | rejected`; each job stores document hash, policy, verification report.
- OpenAPI 3.1 spec in `docs/api/openapi.yaml`.

## 5. SDKs & CLI

- `bin/redactlocal.mjs` — CLI (search, redact, verify, batch, serve).
- `sdks/js/` — typed ESM client (zero deps, `fetch`+`FormData`).
- `sdks/python/` — stdlib `urllib` client with typed dataclasses.
- All SDKs tested against a locally started API server.

## 6. Editions & entitlements

Config-driven (`config/editions.mjs`): `community`, `pro`, `business`, `enterprise`, `api`. Entitlements gate workflow features (batch, policies, SSO hooks, audit export), never core redaction safety.

## 7. Deployment

- Dockerfile (Node 26 alpine), `docker-compose.yml` (api + worker + volume).
- Self-hosted guide, backup/restore, upgrade, monitoring.
- GitHub Actions CI: tests, lint, typecheck, dependency audit, licence check, security scan.

## 8. Decision log

See `docs/DECISIONS.md` for ADR-style entries (e.g. zero-dep engine, SQLite for API store, pdf.js only as optional independent verifier).
