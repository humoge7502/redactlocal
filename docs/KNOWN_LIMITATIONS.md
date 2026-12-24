# RedactLocal — Known Limitations

**Status:** living document · v0.2.0

RedactLocal does not claim perfect, universal redaction. The limitations below are current, deliberate, and surfaced in the UI and verification report.

## Engine

1. **Encrypted PDFs** — detected and rejected (`EncryptedDocumentError`) unless the API/CLI is given a password. The browser build does not implement PDF decryption (AES/RC4 key derivation) yet; this is tracked in `REMAINING_WORK.md`.
2. **Fonts without `/ToUnicode` and without a standard encoding** — glyphs mapped through a font program (embedded Type1/TrueType/Type3 without CMap). Best-effort decoding via `/Differences`; if bytes cannot be mapped, the page is marked `UNSUPPORTED` rather than assumed clean.
3. **DCT/JPX (JPEG/JPEG2000) image pixel edits** — re-encoding JPEGs losslessly is not supported in the dependency-free core. Redacting an image region in a JPEG-backed XObject currently replaces the image with a clean opaque fill *and* removes the pixel source from the graph; partial-region edits inside a JPEG are reported `UNSUPPORTED` rather than silently approximating.
4. **OCR** — optional, depends on a local OCR provider (e.g. `tesseract` or `tesseract.js`); not bundled. Without a provider, scanned pages produce a "no extractable text" warning and the export report says OCR did not run.
5. **External AI providers** — never used by default; opt-in only, consent recorded. Not verified against any vendor in this environment.
6. **Vector graphics** — text converted to outlines (paths) is not text and cannot be matched; manual region redaction removes the painted region only where the path is contained in an image; otherwise it is reported as a limitation.
7. **Digital signatures** — a rebuilt document invalidates existing signatures. Signatures are not preserved; the report flags that signatures were removed.
8. **JavaScript / rich media** — stripped entirely; not executed.
9. **XFA forms** — the XFA XML payload is removed; AcroForm fields are flattened/removed.
10. **Unusual render modes / clipping** — handled conservatively: if the engine cannot prove a glyph is invisible or clipped, it treats the glyph as visible and redactable.

## Product

11. The browser preview renders the text layer and image thumbnails without a full PDF rasteriser; optional "visual preview" uses `pdfjs-dist` when the user enables it (extra download).
12. Browser-side processing does not defend against compromised devices, malicious extensions, or local malware.
13. Very large documents (hundreds of MB) are processed in memory; limits are documented and configurable.

## Enterprise API

14. SQLite storage is the default single-node store (adequate for pilots/self-hosting); PostgreSQL migration path is documented but not implemented.
15. SSO (SAML/OIDC) is designed for but not implemented; RBAC and API-key auth are implemented.
16. Billing is Stripe **test-mode** only; no live payment processing.
17. Retention, encryption at rest, and audit logs are implemented; SQLite runs in WAL mode without OS-level disk encryption by default.
18. No formal certification (SOC 2 / ISO 27001 / GDPR / DPDP). Controls and gaps are documented in the compliance-readiness docs.

## Verification

19. The independent parser cross-check (`pdfjs-dist`) is optional and only available where the package is installed (Node/CLI/API, not the zero-dep browser build).
20. Verification asserts *absence of configured terms/categories*; it cannot prove that no unknown sensitive value exists in the document — discovery coverage is bounded by the policy used.
