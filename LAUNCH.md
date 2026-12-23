# Launch copy — RedactLocal

All copy below is factual as of commit `f5b8655`. Do not publish revenue claims; there are none.

## One-liner

Redact PDFs in your browser without uploading them. The text is deleted from the file, not covered with a black box.

## Short post (X / Bluesky / LinkedIn)

Black-box PDF "redaction" does not remove text. Select it, copy it, or run `pdftotext` and it is still there.

So I built RedactLocal: a browser-only redactor that removes the glyphs from the content stream and rewrites the file from scratch, so no earlier revision survives.

- No upload, no account, no server
- Source is ~2,150 lines of dependency-free JS, readable in the tab
- Verify it yourself: redact a term, open the output, select all, copy. The term will not paste.
- 23 passing tests, including a raw-byte scan for the redacted string

Free and complete. If you want a walkthrough of a document, there is a $29 session link on the page.

Open it: https://cdn.jsdelivr.net/gh/humoge7502/redactlocal@master/index.html

## Story post (for a blog or a launch thread)

### The problem with black boxes

Every redaction guide says the same thing: draw a black rectangle over the text. It looks redacted. It is not. The content stream still contains the characters, the xref table still points at them, and any copy-paste or text extraction recovers the secret.

### What RedactLocal does instead

1. **Parses** the PDF — objects, xref, object streams, page-tree inheritance.
2. **Runs the text state machine** — `BT`/`ET`, `Tf`, `Td`, `Tm`, `TJ`, kerning arrays — and computes each glyph's rectangle from the text matrix × CTM and the font widths.
3. **Removes matched glyphs** and replaces each with a space of the same advance width, so layout shifts by zero.
4. **Rewrites the document** as a fresh object graph reachable only from the catalog. The original content stream is not referenced by anything, so it is not written.

That fourth step is the one most tools skip. The test suite proves it with a byte scan:

```
ok   secret absent from raw bytes
ok   secret local part absent from raw bytes
```

### Why browser-only

A redaction tool asks you to hand it the most sensitive document you have. The only way to prove it does not keep a copy is to not have a server. There is no network code in the app; the privacy claim is checkable by reading `app.js`.

### Try it

https://cdn.jsdelivr.net/gh/humoge7502/redactlocal@master/index.html

### Source

https://github.com/humoge7502/redactlocal

## Honest limits (keep these in the post)

- Scanned-image PDFs contain no text to remove; this tool does not OCR.
- Encrypted PDFs are rejected rather than guessed at.
- The tool searches by exact term (case-insensitive). It does not detect PII by itself.
- The engine is young. Test it on a copy of any document you rely on.
