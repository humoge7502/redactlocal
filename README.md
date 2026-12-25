# RedactLocal

**PDF redaction that deletes the text instead of covering it.** The browser page runs entirely locally; the same engine also ships as a CLI and a multi-tenant HTTP API.

Most "PDF redactors" draw a black rectangle over live text. The text is still there — select it, copy it, or run `pdftotext` and it falls out. RedactLocal rewrites the glyphs out of the content stream, then serialises a fresh single-revision file so no earlier version of the document survives.

## Run the page

Open `index.html` in a browser from this folder, or serve it:

```bash
python -m http.server 8123 --directory .
```

There is no build step and no runtime dependency. The engine is plain ES modules.

## Run the API

The Enterprise API ships as a container image:

```bash
docker build -t redactlocal .
docker run --rm -p 127.0.0.1:8787:8787 -e REDACTLOCAL_EDITION=enterprise redactlocal
curl http://127.0.0.1:8787/healthz
```

The image installs devDependencies deliberately: verification check 13 (independent parser validation) loads `pdfjs-dist` and reports `INCOMPLETE` without it, so a `--omit=dev` image would install cleanly and verify less. It runs as `uid 1000`, and `HEALTHCHECK` probes `/healthz` with `node -e fetch` because the Alpine base has no curl.

`REDACTLOCAL_HOST` is `0.0.0.0` inside the image so the published port is reachable at all; publish to `127.0.0.1` (as above) unless something in front of it terminates TLS and authenticates the network path. The base server binds loopback, refuses to sell the Community edition the API at all, and requires `REDACTLOCAL_ALLOW_REG=1` before a single organisation can be bootstrapped.

## Continuous integration

`.github/workflows/ci.yml` runs `npm ci` then the full `npm test` on Node 22 and 26 on Linux and Node 26 on Windows, builds the image, asserts `/healthz` answers, and re-runs the entire suite inside the image so a green host run cannot hide a broken container. The image installs `python3` because that in-image suite ends with the Python SDK tests; without it the container job exits 127.

## How it works

| Stage | File | What it does |
| --- | --- | --- |
| Parse | `src/core/lexer.js`, `src/core/document.js` | Tokenises objects, resolves xref tables and xref streams, expands object streams, walks the page tree with inherited attributes |
| Decode | `src/core/filters.js` | FlateDecode with PNG/TIFF predictors, ASCIIHex, ASCII85, LZW, RunLength |
| Position | `src/text/extractor.js`, `src/text/fonts.js`, `src/text/cmap.js` | Runs the content-stream text state machine over pages, Form XObjects and annotation appearance streams; computes each glyph's page-space quad from the text matrix × CTM and the font widths |
| Remove | `src/redact/text-edit.js` | Rewrites the text-showing operator so each matched glyph becomes a numeric kern equal to its own advance inside one `TJ` array. Every later glyph keeps its position and nothing is painted over the original. |
| Rewrite | `src/engine.js`, `src/core/writer.js` | Sanitises the object graph, sweeps reachability from the catalog only, and writes a fresh file with no `/Prev` and no `/Encrypt` |
| Verify | `src/verify/verify.js`, `src/verify/report.js` | Re-reads the output through a separate path and runs the 14 checks, including raw-byte and decoded-stream scans |

The rewrite row is the part that matters. A redactor that patches the file in place leaves the original stream reachable from the xref table, and a byte scan finds the secret. The reachability sweep makes that impossible.

The honest inverse: this build removes text and does not paint a box. A redacted line reads as whitespace of the same width. That is a deliberate choice, not an oversight, and `docs/KNOWN_LIMITATIONS.md` says so.

## Verify it yourself

```bash
npm test
```

The chain runs nine suites and prints its own totals. Current state:

```
23 passed, 0 failed                                      — engine
22 fixture(s) held to the artefact invariants, 0 problem(s) — adversarial corpus
59 passed, 0 failed                                      — CLI contract
204 passed, 0 failed                                     — mutation fuzz (132 mutants)
90 passed, 0 failed                                      — API contract
```

Included in the engine suite are the two assertions that scan the **raw output bytes**:

```
ok   secret absent from raw bytes
ok   secret local part absent from raw bytes
```

Or do it by hand: redact a term, open the downloaded PDF, select all, copy, paste into a text editor. The term will not appear.

21 of the 22 corpus fixtures report `VERIFIED`. The remaining one, `image-xobject`, correctly reports `INCOMPLETE` because image-region and OCR-layer inspection could not be performed — the report says so rather than claiming a pass.

## Command line

The CLI runs the same engine, with no third-party packages:

```bash
node bin/redactlocal.mjs redact input.pdf --term "Jane Doe" --out clean.pdf --report report.txt
node bin/redactlocal.mjs verify clean.pdf --term "Jane Doe"
node bin/redactlocal.mjs inspect input.pdf
```

Exit codes: `0` VERIFIED, `1` FAILED, `2` UNSUPPORTED, `3` INCOMPLETE, `64` usage, `65` the input is not a readable PDF, `70` internal. **On `FAILED` it writes no output PDF** — only the report — because a file that still contains the value it was meant to remove is not a deliverable.

The distinction between `65` and `70` is deliberate. A truncated download, a 0-byte file, or bytes that are not a PDF at all is an input problem, not a bug in the tool, and exits `65` (sysexits `EX_DATAERR`). An encrypted document or a structure this build refuses to handle exits `2`. `70` is reserved for the tool itself failing, and the fourteen verification checks are not bypassed to reach any of these — a refusal never becomes a `VERIFIED`.

Selections can be a literal (`--term`, or `--term-file` for a list), a regular expression (`--pattern`), or a rectangle in PDF points (`--rect page:x,y,w,h`). `--ignore-case` folds case. `--json` and `--report` choose the report format; `--no-pdfjs` skips the independent-parser cross-check and the report then records it as not performed.

The page is narrower than the CLI: exact terms only, no regex, no region selection, no case toggle.

## Enterprise API

`server/` is a multi-tenant HTTP API over the same engine — scrypt-hashed API keys, RBAC over owner/admin/analyst/viewer, a durable job queue, a hash-chained audit log, monthly metering with the quota checked *before* work starts, idempotency keys, rule-based PII discovery with checksum validation, a review workflow, and entitlements resolved from `config/editions.mjs`.

The review workflow is the Discover → Review → Apply → Verify loop with a human in the middle: `POST /v1/reviews` runs discovery and persists the candidates as offsets, type, confidence and a **masked preview** — never the literal value; a reviewer accepts or rejects each one; `POST /v1/reviews/:id/apply` re-runs discovery over the same content-addressed bytes, resolves each accepted offset back to a literal **in memory only**, and refuses with 409 if any candidate no longer matches rather than redacting a nearby string. An applied review is immutable, and its output goes through the same fourteen verification checks as any other redaction.

It is a pilot-grade service and says so. The store is a single JSON file, there is no encryption at rest, no retention sweep, no SSO, no document-deletion endpoint, and no billing adapter. The default edition is `community`, which is not entitled to the API at all, and the listener binds loopback.

## Limits

- Text inside scanned images is not text, so there is nothing to remove by search. This build does not OCR, and verification reports the OCR-layer check as `INCOMPLETE` rather than passing it.
- Encrypted PDFs are rejected rather than guessed at. There is no password option.
- JPEG, JPEG2000, CCITT and JBIG2 image regions cannot be edited by the dependency-free core. Those report `UNSUPPORTED` by name — never a fill and never a drawn rectangle.
- Font subsetting is preserved; the glyph is deleted and replaced by its own advance in kerning, not re-encoded as a space.
- Extremely malformed PDFs (broken xref, no trailer, truncated mid-object, or not a PDF at all) fail with a clear typed error and exit `65` rather than producing a corrupt output file or reporting an internal crash.

The full verified list is in [`docs/KNOWN_LIMITATIONS.md`](docs/KNOWN_LIMITATIONS.md). Architecture is in [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md), the adversary model in [`docs/THREAT_MODEL.md`](docs/THREAT_MODEL.md), and what is and is not built in [`docs/IMPLEMENTATION_ROADMAP.md`](docs/IMPLEMENTATION_ROADMAP.md).

## Tests

`test/engine.test.mjs` builds PDFs in memory (`src/pdf-builder.js`), redacts them, re-parses the output, and asserts on extracted text and raw bytes. `test/security.test.mjs` and `test/full-pipeline.mjs` run the 22-fixture adversarial corpus from `test/helpers/fixtures.mjs`. `test/cli.test.mjs` spawns the real binary. `test/fuzz.test.mjs` mutates those fixtures with a seeded generator and holds the engine to two properties under arbitrary corruption: a corrupted input never verifies while a declared secret survives in its output, and every failure is a typed refusal rather than a bare crash. `test/api.test.mjs` starts a real server on a loopback port. `test/browser-test.html` runs the engine suite in a browser.

## Licence

MIT. The terms are in [`LICENSE`](LICENSE) and declared in `package.json`.

The one third-party dependency is `pdfjs-dist`, used by verification check 13 and by the test suites. It is not bundled into the browser page, which has no runtime dependency at all.

## A note on the repository's two engines

`src/` currently contains two generations of the same modules: a flat set (`src/pdf-*.js`, `src/text-state.js`, `src/content-parser.js`, `src/glyph-extractor.js`, `src/redactor.js`) and a namespaced set (`src/core/`, `src/text/`, `src/redact/`, `src/verify/`). Both are real implementations, not re-export shims. The browser page, CLI and API all use the namespaced modules; the flat set is still imported by `src/pipeline.js`, `test/engine.test.mjs` and `server/runner.mjs`. `docs/ARCHITECTURE.md` maps who imports what and calls the split what it is: an unfinished migration.
