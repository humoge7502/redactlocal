# RedactLocal — Architecture

**Status:** living document · v0.2.0 · **Baseline:** `b95bdc3`

This document describes what is implemented. Where a capability is designed but
not built, it says so in those words and appears in `KNOWN_LIMITATIONS.md`.
Nothing here presents a future module as though it existed today.

---

## 1. Design principles

1. **Security and correctness first.** A feature that cannot be done safely ships as a documented partial capability, never a false claim.
2. **Local-first core.** The engine is pure ES modules with no runtime dependency on a server or network. It runs in browsers, in Node, and under the CLI.
3. **Reconstruct, don't patch.** Output is rebuilt from an allow-listed content model reachable from the catalog only.
4. **Independent verification.** The verifier does not share the redactor's code path.
5. **Fail closed.** Unknown structure → `UNSUPPORTED`, never a silent pass.
6. **Modular monolith for the API.** One deployable process with clearly separated modules; no premature microservices.
7. **Zero runtime dependencies.** The engine, CLI and API use Node built-ins only. `pdfjs-dist` is a **devDependency** — an optional second parser used by the verification cross-check and by tests, never by the shipped product at runtime.

## 2. Engine pipeline

```
bytes ─► parse ─► analyse ─► discover ─► apply ─► reconstruct ─► verify ─► export
          │          │           │          │          │            │
          ▼          ▼           ▼          ▼          ▼            ▼
     core/document  inventory  text/regex  content   fresh graph  independent
     xref+ObjStm    hidden     /rect       rewrite   + sanitise   re-parse +
     forms/annots   channels   selection   + image   + reachable  checks +
                                                         pixel ops    second parser
```

### 2.1 Two generations of engine code, both live

The engine was refactored into `src/core/`, `src/text/`, `src/redact/` and
`src/verify/` **in place, without retiring the original modules**. This is a
deliberate, unfinished migration and it needs stating plainly, because a reader
who assumes one layout is the dead one will misjudge where the product's
behaviour lives.

The flat modules are **real implementations**, not re-export shims:

| Module | Lines | Role |
| --- | --- | --- |
| `src/pdf-objects.js` | 82 | object model primitives |
| `src/pdf-lexer.js` | 235 | tokenizer |
| `src/pdf-filters.js` | 243 | stream filters |
| `src/pdf-document.js` | 236 | xref, object streams, page tree |
| `src/pdf-writer.js` | 82 | serializer |
| `src/pdf-builder.js` | — | synthetic fixture builder (tests only) |
| `src/fonts.js` | 96 | font metrics and widths |
| `src/text-state.js` | 78 | text state machine |
| `src/content-parser.js` | 94 | content tokenizer |
| `src/glyph-extractor.js` | 219 | glyph quads in page space |
| `src/redactor.js` | 282 | glyph deletion and operator rewrite |

Who imports which:

- **Legacy generation** — `src/pipeline.js` (orchestration used by
  `server/runner.mjs` for document load and plain-text extraction) and
  `test/engine.test.mjs` import the flat modules.
- **Refactored generation** — `src/engine.js` (the redaction entry point behind
  both CLI `redact` and the API), `app.js`, and the verification/corpus tests
  import from `src/core/`, `src/text/`, `src/redact/`, `src/verify/`.
  `bin/redactlocal.mjs` imports `src/engine.js` and `src/verify/*` directly; it
  does not use `src/pipeline.js`.
- **Crossing the boundary** — `src/redact/text-edit.js` imports from
  `src/text/fonts.js`; `src/text/extractor.js` imports from `src/text/fonts.js`.

Both generations are exercised by the test chain on every run, so neither is
currently dead code. Consolidating them into one is tracked work, not a claim
that it is finished: until then, a change to PDF parsing may need to land in
two places, and that is a real maintenance hazard rather than a stylistic note.

### 2.2 Module reference (refactored generation)

```
src/
  core/
    objects.js         object model (PDFName/Ref/String/Dict/Stream, byte helpers)
    lexer.js           tokenizer with hard bounds (lengths, depth, nesting)
    filters.js         Flate/ASCIIHex/ASCII85/LZW/RunLength + predictors, bounded output
    document.js        xref tables + xref streams, incremental chain (last-wins),
                       object streams, encryption detection → EncryptedDocumentError,
                       page tree with inheritance and cycle guard, reachability
    writer.js          deterministic serializer, classic xref, info/catalog builders
  text/
    cmap.js            /ToUnicode CMap parsing
    content.js         content tokenizer + inline images (BI/ID/EI)
    extractor.js       text state machine (Tm/Tlm/CTM, Tc/Tw/Tz/TL/Ts/Tr),
                       per-glyph page-space quads, Form XObject recursion, clipping
    fonts.js           simple + Type0 fonts, /Widths, /W, /Encoding /Differences
    glyphlist.js       standard-encoding glyph table
    matrix.js          row-vector PDF matrix maths (mul, invert)
  redact/
    text-edit.js       operator rewriting: per-glyph deletion with exact-advance
                       kerning; Tj/TJ/'/" rewritten per stream
    images.js          image XObject decode (Flate/RunLength/ASCII), region pixel
                       destruction with re-encode and re-decode confirmation;
                       inline-image sample overwrite
    sanitize.js        metadata, XMP, annotations, forms/AcroForm/XFA,
                       attachments, JS/actions, OCG, thumbnails, outlines
  verify/
    verify.js          the 14 checks, status aggregation
    report.js          typed report, self-validation, text rendering
    status.js          VERIFIED / FAILED / INCOMPLETE / UNSUPPORTED + RANK
  engine.js            findRedactionTargets / redactDocument / analyseDocument
  pipeline.js          orchestration over the legacy generation
  limits.js            hard safety ceilings (bytes, objects, pages, depth)
  version.js           ENGINE_VERSION / POLICY_VERSION, single source of truth
```

### 2.3 Redaction correctness model

- Every drawn glyph is addressed by `(stream, operatorIndex, glyphIndex)` and its **page-space quad**.
- A redaction region is tested against glyph quads, not a rough baseline box.
- Deleting a glyph removes it from the emitted string and inserts an exact-advance adjustment, so following glyphs keep their positions. The advance uses the same font metrics, `Tc`, `Tw` and `Tz` active when the glyph was drawn.
- Invisible text (`Tr 3`/`Tr 7`) is removed outright and still counted as removed.
- Surviving operators are re-emitted only when modified; unmodified spans are copied byte-for-byte.
- Content streams containing a deleted glyph — including Form XObjects and annotation appearance streams — are rewritten and re-pointed.

### 2.4 Image redaction model

1. Map the page-space rectangle through `invert(CTM)` into the image sample grid.
2. Overwrite the sample bytes for the covered cells.
3. Re-encode the image and replace the stream.
4. **Re-decode the written stream** and confirm every covered sample differs from the original.

There is no overlay path. A codec that cannot be decoded (DCT/JPX/CCITT/JBIG2)
reports `UNSUPPORTED` for that region rather than approximating the edit.

### 2.5 Reconstruction model

1. Start from the source document graph.
2. Apply content and image rewrites to the graph.
3. Apply the **sanitiser** (deny-list over catalog, page, annotation, form, attachment, action layers, metadata).
4. Run a **reachability sweep** from the catalog root only.
5. Serialize a new file: a single classic xref, no `/Prev`, no incremental update, no `/Encrypt`.
6. Verify by re-parsing the serialized bytes through an independent reader path, plus `pdfjs-dist` when it is installed.

### 2.6 Verification statuses

| Status | Meaning |
| --- | --- |
| `VERIFIED` | Every applicable check executed and passed |
| `FAILED` | At least one executed check failed |
| `INCOMPLETE` | Some checks could not execute (runtime limitation) |
| `UNSUPPORTED` | The document uses structures the engine cannot safely process |

Aggregation is monotonic: `FAILED` > `UNSUPPORTED` > `INCOMPLETE` > `VERIFIED`.
`buildReport` can raise a status but never lower one, and `validateReport`
rejects any report whose headline is weaker than its own checks.

## 3. Community edition

- `index.html` + `app.js`: ES modules, no framework, no bundler, no build step.
- Flow: drop file → text-layer preview → search by literal term → apply → verify → export.
- Rendering is a text-layer and inventory preview; there is no full-page rasteriser. When the independent parser is unavailable, verification records that check as *not performed* rather than passing it.
- Privacy: no network calls from the page (`app.js` contains no `fetch`, `XMLHttpRequest`, WebSocket or beacon), object URLs revoked on unload, no analytics. There is **no CSP meta tag** in `index.html`; the page is served as a static file and relies on the operator's server for response headers. `THREAT_MODEL.md` T7 records this as an open gap.

The CLI exposes three commands — `redact`, `verify`, `inspect` — exiting
`0 VERIFIED`, `1 FAILED`, `2 UNSUPPORTED`, `3 INCOMPLETE`, `64 USAGE`,
`70 INTERNAL`. On `FAILED` no output file is written.

## 4. Enterprise API (modular monolith)

```
server/
  index.mjs          process entry point; env-driven config, graceful shutdown
  api.mjs            createApi(): routing, dispatch, body handling, error mapping
  auth.mjs           API keys (scrypt), roles, permission matrix
  store.mjs          JsonStore: atomic temp-file+rename persistence, mutation mutex
  jobs.mjs           durable in-process queue; payloads held in memory only
  runner.mjs         adapts queue → engine (mirror of the CLI's redact path)
  audit.mjs          hash-chained append-only log with verify() and paging
  metering.mjs       period usage, quota checked BEFORE work, usage recording
  pii.mjs            rule detectors with checksum validation; masked output only
  billing.mjs        billing seam and a null adapter that refuses all money moves
  errors.mjs         ApiError, status table, success/error envelopes
```

- **Auth.** Keys are `rlk_<hex id>_<hex secret>`; only an scrypt digest and salt are stored. An unknown id still pays a derivation, so the endpoint is not a key-enumeration oracle.
- **RBAC.** `owner`, `admin`, `analyst`, `viewer`, enforced at the route by permission name. `billing:read` is owner-only.
- **Job lifecycle.** `queued → running → succeeded | failed`, plus `refused`. A job interrupted by a restart is requeued and then fails honestly as `spec_lost`: its selection was never written to disk, and guessing would redact the wrong thing.
- **Objects.** Bytes are content-addressed (`<sha256>.pdf`) in a single object directory. Ownership is a **per-tenant record**, so two organisations holding the same file cannot see each other's document.
- **Output artefacts.** A successful job writes its output object and registers ownership *before* the success status is committed. If that write throws, the job fails rather than pointing at bytes that were never stored.
- **Rate limiting.** Fixed window per key id, in memory. A shared counter would be a dependency this single-process deployment shape does not need.

**Not implemented in this build:** any database store (the store is one JSON
document on disk), encryption at rest, retention sweeps, signed download URLs,
webhooks, SSO, batch endpoints, and any live billing adapter. Object bytes are
written unencrypted; an operator requiring encryption at rest must supply it at
the volume layer. See `KNOWN_LIMITATIONS.md`.

## 5. Editions & entitlements

`config/editions.mjs` defines exactly two editions: `community` (the local
binary and page; entitled to no API feature) and `enterprise`. Every commercial
number — input ceiling, pages per job, monthly redactions, batch size, retention
days — is **clamped to the engine's hard safety ceilings** in `src/limits.js`
before use. A commercial configuration may be stricter than the parser's limits
and never looser.

Pricing is configuration, every amount is integer minor units, and the whole
table is marked `proposed: true` until a human decides otherwise.

## 6. Deployment status

There is no Dockerfile, no compose file, no CI workflow and no published image.
A deployment today is `node server/index.mjs` behind whatever reverse proxy and
volume the operator already runs. Defaults are deliberately conservative: the
listener binds `127.0.0.1`, the edition defaults to `community` (not entitled to
the API at all), and self-service organisation bootstrap is off unless
`REDACTLOCAL_ALLOW_REG=1` is set.
