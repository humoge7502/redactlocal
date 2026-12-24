# Launch copy — RedactLocal

All copy below is factual as of commit `b95bdc3`. Do not publish revenue claims;
there are none. Do not add testimonials, user counts or performance numbers —
none have been measured or collected. Nothing here is an independent security
certification; no third party has reviewed this code.

## One-liner

Redact PDFs in your browser without uploading them. The text is deleted from the
file, not covered with a black box.

## Short post (X / Bluesky / LinkedIn)

Black-box PDF "redaction" does not remove text. Select it, copy it, or run
`pdftotext` and it is still there.

So I built RedactLocal: a browser-only redactor that removes the glyphs from the
content stream and writes the document out again from scratch, so no earlier
revision of the file survives.

- No upload, no account, no server
- About 7,500 lines of plain ES modules, no runtime dependencies, readable in the tab
- Verify it yourself: redact a term, open the output, select all, copy. The term
  will not paste.
- The engine re-reads its own output and runs a 14-check verification pass; the
  adversarial fixture set scans the raw output bytes for the redacted string

Free and complete. If you want a walkthrough of a document, there is a $29
session link on the page — currently a Stripe **test** link, and the page says so.

Open it: https://cdn.jsdelivr.net/gh/humoge7502/redactlocal@master/index.html

## Story post (for a blog or a launch thread)

### The problem with black boxes

Every redaction guide says the same thing: draw a black rectangle over the text.
It looks redacted. It is not. The content stream still contains the characters,
the xref table still points at them, and any copy-paste or text extraction
recovers the secret.

### What RedactLocal does instead

1. **Parses** the PDF — objects, xref tables and xref streams, object streams,
   incremental revisions (latest wins), page-tree inheritance.
2. **Runs the text state machine** — `BT`/`ET`, `Tf`, `Td`, `Tm`, `TJ`, kerning
   arrays — and computes each glyph's rectangle from the text matrix × CTM and the
   font widths, including glyphs inside Form XObjects and annotation appearance
   streams.
3. **Deletes the matched glyphs** from the content stream. The text-showing
   operator is rewritten into a single `TJ` array that keeps the original kerning
   numbers and emits hex strings with the matched glyphs absent. The removed
   glyph's advance is preserved as a kern entry inside that array, so nothing
   after it shifts. No rectangle is appended by the text path.
4. **Rewrites the document** as a fresh object graph reachable only from the
   catalog. The original content stream is not referenced by anything, so it is
   not written. The output has no `/Prev` and carries no incremental history.
5. **Sanitises what else holds text** — Info metadata, XMP, annotations,
   AcroForm/XFA, attachments, JavaScript and actions, outlines, OCG layers,
   thumbnails.
6. **Verifies the output the way an attacker would** — a fresh re-read through a
   separate path, raw-byte and decoded-stream scans, metadata/annotation/form/
   attachment inspection, image-region and OCR-layer inspection, reachability,
   incremental-history and structure checks, plus an independent `pdfjs-dist`
   cross-check when it is available. The report is written alongside the PDF and
   never contains the secret value.

The engine suite includes two assertions that scan the **raw output bytes**:

```
ok   secret absent from raw bytes
ok   secret local part absent from raw bytes
```

### Why browser-only

A redaction tool asks you to hand it the most sensitive document you have. The
only way to prove it does not keep a copy is to not have a server. There is no
network code in `app.js` — no `fetch`, no `XMLHttpRequest`, no WebSocket, no
beacon. The privacy claim is checkable by reading the file.

### Try it

https://cdn.jsdelivr.net/gh/humoge7502/redactlocal@master/index.html

### Source

https://github.com/humoge7502/redactlocal

## Honest limits (keep these in the post)

- The browser page searches by **exact term** only. Regex, region rectangles and
  `--ignore-case` exist in the bundled CLI (`bin/redactlocal.mjs`), not in the page.
- Rule-based PII discovery ships on the Enterprise API surface
  (`server/pii.mjs`), not in the browser page. The page does not detect PII by itself.
- Scanned-image PDFs have no text to remove; this build does not OCR. Where an
  image is present and no OCR scan ran, verification reports `INCOMPLETE`, never
  `VERIFIED`.
- Encrypted PDFs are rejected rather than guessed at.
- DCT/JPEG, JPX, CCITT and JBIG2 images cannot be edited by the dependency-free
  core. A redaction region over one is refused by name and reported
  `UNSUPPORTED` — never "handled" by drawing a rectangle over it.
- The engine is young. Test it on a copy of any document you rely on.
- No independent security certification exists for this project, and none should
  be claimed on its behalf.
