# RedactLocal — Initial Audit

**Audit date:** 2026-12-23
**Baseline commit:** `e2f984b` (`master`, clean working tree)
**Auditor:** autonomous founding engineering organisation

This document records the state of the repository **before any modification**, the evidence gathered, and the severity-ranked defect list that drives the implementation roadmap.

---

## 1. Repository inventory

| Path | Lines | Responsibility |
| --- | ---: | --- |
| `index.html` | 98 | Single-page UI shell, inline CSS, upload/search/redact controls, pricing block |
| `app.js` | 204 | Browser entry point: file read, preview rendering, search, redact, download |
| `src/pdf-lexer.js` | 235 | Byte-level PDF tokenizer (names, strings, dicts, streams, refs) |
| `src/pdf-objects.js` | 52 | Object model (`PDFName`, `PDFRef`, `PDFString`, `PDFDict`, `PDFStream`) |
| `src/pdf-filters.js` | 243 | Decoders: Flate, ASCIIHex, ASCII85, LZW, RunLength, PNG/TIFF predictors |
| `src/pdf-document.js` | 238 | Object scanning, trailer lookup, object-stream expansion, page tree |
| `src/fonts.js` | 97 | Simple-font `/Widths` and CID `/W` width tables |
| `src/content-parser.js` | 97 | Content-stream tokenizer with byte offsets and inline-image skipping |
| `src/glyph-extractor.js` | 219 | Text state machine, glyph box computation, page content concatenation |
| `src/text-state.js` | 81 | Affine matrix maths, `TextState`, rectangle helpers |
| `src/redactor.js` | 282 | Region hit-testing, operator rewriting, black-box drawing |
| `src/pdf-writer.js` | 82 | Value serialiser and indirect-object serialiser |
| `src/pdf-builder.js` | 117 | Minimal PDF builder used by tests |
| `src/pipeline.js` | 240 | `loadDocument`, `findTermRegions`, `redactPDF`, reachability sweep, `extractPlainText` |
| `test/engine.test.mjs` | 96 | 23 assertions, Node runner |
| `test/browser-test.html` | 101 | Same suite inside a browser page |
| `test/sample.pdf` | 839 B | Generated single-page fixture |

**Total engine + app:** ~2,150 lines of dependency-free ES modules. No `node_modules`, no lockfile, no build step.

## 2. Environment and command baseline

- Branch: `master`; working tree clean; 8 commits.
- Node **v26.15.1**, npm **11.21.3**, Python **3.12.10**, Docker **29.10.2**, git **2.56.1**, gh **2.108.0**.
- `tesseract` binary **not installed** — OCR must ship as an optional local dependency, never assumed.
- npm registry reachable — an independent parser (`pdfjs-dist`) can be used inside verification only.
- Node built-ins available: `DecompressionStream`, `CompressionStream`, `fetch`.

## 3. Baseline test run

```
> npm test
23 passed, 0 failed
```

All 23 baseline assertions pass. The existing happy path is sound for the narrow case it exercises: uncompressed, Type1 Helvetica, single-font, single-stream pages, one text run per line.

## 4. Adversarial probes (evidence gathered before any change)

| # | Probe | Observed behaviour | Severity |
| --- | --- | --- | --- |
| P1 | Redact `SECRET` in `AB SECRET CD` (one `Tj`, spaces mid-line) | Output text became `ABCD`; `C`/`D` jumped x=132 → **x=660**; space glyphs vanished | **HIGH** |
| P2 | Text inside a Form XObject (`/Fm1 Do`) | `extractPlainText` → `""`; `findTermRegions` → `[]`; secret untouched | **CRITICAL** |
| P3 | Trailer contains `/Encrypt` | Parsed silently, no handling or rejection | **HIGH** |
| P4 | Hex-encoded text `<534543524554>` | Text extraction finds `SECRET`; raw-byte scan does not | **MEDIUM** |
| P5 | Incremental update after `%%EOF` | Accepted; last-writer-wins not implemented (first wins) | **MEDIUM** |
| P6 | `/Info` containing `SECRET TITLE` | No metadata scrubbing in pipeline | **HIGH** |
| P7 | Inherited `/Resources` from `/Pages` | Works correctly | OK |
| P8 | Object scan | Linear regex scan; xref tables and xref streams ignored; no generation matching | **HIGH** |
| P9 | Type0/CID fonts | No `/ToUnicode` CMap parser; bytes mapped as latin1 | **HIGH** |

## 5. Architecture map (as-built)

```
index.html / app.js
        │
        ▼
  src/pipeline.js ──────────────► src/pdf-document.js ─► src/pdf-lexer.js ─► src/pdf-objects.js
        │                               │
        │                               └► src/pdf-filters.js (decode)
        ▼
  src/glyph-extractor.js ─► src/content-parser.js
        │                └► src/fonts.js
        │                └► src/text-state.js
        ▼
  src/redactor.js ─► src/pdf-writer.js
```

Properties that **are** correct today:

- Output is rebuilt from a fresh object graph; unreachable objects are not written (prevents the classic "black box over live text" failure and simple incremental-history leaks).
- Content-stream operators are rewritten with equal-advance kerning, so matched glyphs are deleted rather than covered.
- No network code in the browser app; the privacy claim is source-verifiable.

## 6. Defect register

### CRITICAL
1. **Form XObject text invisible and unredactable** (P2). Secrets inside forms, patterns, or annotation appearance streams survive and are not found.
2. **No verification subsystem** — nothing independently checks output; the app asserts success on trust.
3. **Encrypted documents silently processed** (P3) instead of decrypted with a password or rejected.

### HIGH
4. **Partial-run layout corruption** (P1): glyph advances computed in the wrong frame; redacting mid-line shifts text and drops spaces.
5. **No `/ToUnicode` CMap support** (P9): non-Latin and CID text decodes as garbage; search/redaction cannot see real characters.
6. **No invisible-text (`Tr 3/7`), rise (`Ts`), or clipping (`W n`) handling.**
7. **No metadata/XMP/annotation/form/attachment/JavaScript sanitisation** (P6).
8. **Parser ignores xref tables and xref streams** (P8); no generation matching; sync/async object-stream paths diverge.
9. **No resource limits** — decompression bombs, huge `/W` ranges, deep nesting can exhaust memory.
10. **No independent-parser cross-check and no decoded-stream scan.**
11. **Images, inline images, and OCR layers entirely unhandled.**

### MEDIUM
12. Incremental updates resolved first-wins instead of last-wins (P5).
13. Preview is extracted text, not a rendered page; no zoom, page navigation, region drawing, or review workflow.
14. `mergeRegions` mutates its inputs in place.
15. Accessibility gaps: unlabelled inputs, no focus management, no live region for status.
16. Single synthetic fixture; no adversarial corpus.
17. Redact downloads instantly with no confirmation and no verification report.
18. `LAUNCH.md` overstates completeness relative to the gaps above.
19. No CI, linting, licence inventory, or contribution guide.

### LOW
20. Duplicated matrix maths (`text-state.js` vs `redactor.js`); unused exports.
21. `serializeStringBytes` emits raw non-ASCII inside literal strings.
22. Pricing not configurable; Stripe test link hardcoded.

## 7. Third-party dependencies & licences

None at baseline. Everything is hand-written. Additions are tracked in `docs/LICENSES.md`.

## 8. What must be preserved

- The zero-dependency in-browser core (privacy property, developer ergonomics).
- Rewrite-from-scratch with reachability sweep.
- Operator-rewriting strategy (delete glyphs, keep layout) — fixed, not replaced.
- Existing assertions as regression checks.
- Honest, non-hype tone.

## 9. Conclusion

The foundation is a genuine working redactor for a narrow class of PDFs with a correct core security idea. It is **not safe for production** outside that class: form XObjects, CID/Unicode fonts, encrypted files, metadata and every hidden-information category are invisible to it or survive it, and partial-run redaction corrupts layout. Work proceeds in the order given in `docs/IMPLEMENTATION_ROADMAP.md`, starting with the security foundation.
