# Security Policy

## Supported versions

Only the latest `master` is supported with security fixes. RedactLocal
ships as a private npm package (`redact-local`, see `package.json`) plus
the standalone browser page and CLI in this repository; there are no
maintained release branches to backport to. If you are running an older
checkout, please re-test on current `master` before reporting.

## Reporting a vulnerability

Please report security issues **privately** — do not open a public issue
with exploit details.

Use GitHub's Private Vulnerability Reporting for this repository
(**Security → Report a vulnerability** on the repo page, or
<https://github.com/humoge7502/redactlocal/security/advisories/new>).
That opens a private advisory visible only to the maintainers.

A useful report includes:

- the component affected (browser page / CLI / engine in `src/` / enterprise API in `server/`)
- RedactLocal version or commit, OS, and Node version where relevant
- steps to reproduce — for the engine, a minimal PDF (or the failing
  fixture pattern) plus the search terms you used
- the impact you observed (e.g. redacted text still present in the
  output's text layer, decoded streams, or raw bytes; an incorrect
  `VERIFIED` verdict; cross-tenant API access)

We aim to acknowledge reports within a few business days, and to agree a
disclosure timeline with you once the issue is confirmed. Please give
the fix a reasonable chance to ship before disclosing publicly, and
don't access, modify, or exfiltrate data that isn't yours while
testing (in particular, don't test the API against deployments you
don't own).

## Scope notes

In scope — the kinds of reports we most want:

- redaction bypasses: searched-for content surviving in the output
  (text layer, decoded streams, raw bytes, metadata, annotations,
  forms, attachments, image regions) or in the verification report
- verification overclaims: a report claiming `VERIFIED` while a check
  is `INCOMPLETE`/`UNSUPPORTED`, or checks silently skipped
- browser page: script injection via crafted PDFs or page markup,
  CSP bypasses (see `index.html` and `test/csp.test.mjs`)
- enterprise API: authentication/authorization bypasses, cross-tenant
  data exposure, session/key handling flaws, rate-limit or timeout
  bypasses (`server/`, `config/`)

Documented limitations — please check these first; they are known
behaviour recorded in [`docs/KNOWN_LIMITATIONS.md`](docs/KNOWN_LIMITATIONS.md)
and [`docs/THREAT_MODEL.md`](docs/THREAT_MODEL.md), not vulnerabilities
to re-report (though a way to *worsen* one beyond what's documented
is very much in scope):

- encrypted PDFs are refused, not decrypted (no password support)
- no bundled OCR; scanned pages have no searchable text layer
- DCT/JPX/CCITT/JBIG2 image regions are reported `UNSUPPORTED`, never
  silently covered
- digital signatures do not survive a rebuild
- browser-side processing cannot defend against a compromised device,
  malicious extensions, or local malware
- the API serves plaintext HTTP by design (TLS terminates in front
  of it) and stores data encrypted-by-nobody: volume encryption is
  the operator's responsibility

## Safe harbour

Good-faith security research conducted under this policy — testing
only your own copies/deployments, avoiding privacy violations and
service degradation — is welcomed and won't be treated as unauthorised
access. If you're unsure whether a test is in scope, report it
privately first and ask.
