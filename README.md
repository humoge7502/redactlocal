# RedactLocal

**True PDF redaction that runs entirely in your browser.** No server, no upload, no account.

Most "PDF redactors" draw a black rectangle over live text. The text is still there — select it, copy it, or run `pdftotext` and it falls out. RedactLocal deletes the glyphs from the content stream, then rewrites the document from scratch so no earlier revision of the file survives.

## Run it

Open `index.html` in a browser from this folder, or serve it:

```bash
python -m http.server 8123 --directory .
```

There is no build step and no dependencies. The whole engine is plain ES modules.

Live copy: <https://cdn.jsdelivr.net/gh/humoge7502/redactlocal@master/index.html>

## How it works

| Stage | File | What it does |
| --- | --- | --- |
| Parse | `src/pdf-lexer.js`, `src/pdf-document.js` | Tokenizes objects, resolves the xref/trailer, expands object streams, walks the page tree with inherited attributes |
| Decode | `src/pdf-filters.js` | FlateDecode (with PNG/TIFF predictors), ASCIIHex, ASCII85, LZW, RunLength |
| Position | `src/glyph-extractor.js`, `src/text-state.js`, `src/fonts.js` | Runs the content-stream text state machine, computes each glyph's user-space rectangle from the text matrix × CTM and font widths |
| Remove | `src/redactor.js` | Replaces matched glyphs with an equal-advance `[kerning] TJ`, so every downstream glyph keeps its position, and appends a filled rectangle at the same spot |
| Rewrite | `src/pipeline.js`, `src/pdf-writer.js` | Serializes a fresh object graph, reachable from the catalog only — orphaned original content streams cannot be written out |

The last row is the part that matters. A redactor that patches the file in place leaves the original stream in the xref table; a byte scan finds the secret. The reachability sweep makes that impossible.

## Verify the claim yourself

```bash
npm test
```

23 assertions, including two that scan the **raw output bytes** for the redacted string:

```
ok   secret absent from raw bytes
ok   secret local part absent from raw bytes
```

Or do it by hand: redact a term, open the downloaded PDF, select all, copy, paste into a text editor. The term will not appear.

## Limits

- Text in scanned images is not text, so there is nothing to remove by search. This tool does not OCR.
- Encrypted PDFs are rejected rather than guessed at.
- Font subsetting is preserved; a redacted glyph is replaced by a space of the same advance width, not re-encoded.
- Extremely malformed PDFs (broken xref, no trailer) fail with a clear error rather than producing a corrupt output file.

## Tests

`test/engine.test.mjs` builds PDFs in memory (`src/pdf-builder.js`), redacts them, re-parses the output, and asserts on extracted text and raw bytes. `test/browser-test.html` runs the same suite in a browser.

## Licence

MIT.
