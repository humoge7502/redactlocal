# Worked examples

Three ways through the same flow — raw HTTP, JavaScript SDK, Python SDK. Every
example uses a synthetic PDF built by the repository's own fixture builder and
a throwaway tenant; no real document is involved.

## 1. Runnable walkthroughs

Both start the real server (`server/index.mjs`) on a free loopback port with a
temporary data directory, bootstrap a tenant, and run:

```
upload -> redact -> poll -> verify report -> download -> assert the secret is gone
       -> review workflow (discover, assign, comment, bulk decide, apply)
```

```sh
node examples/javascript-walkthrough.mjs
```

```sh
python examples/python-walkthrough.py
```

Each prints one line per step and exits 0 when every assertion holds. The
Python example needs Node 22+ on `PATH` to start the server; the client itself
needs only Python 3.10+.

## 2. curl walkthrough

Start the server yourself (loopback only by default):

```sh
REDACTLOCAL_EDITION=enterprise REDACTLOCAL_ALLOW_REG=1 REDACTLOCAL_PORT=8787 \
  REDACTLOCAL_DATA=./data node server/index.mjs
```

Bootstrap a tenant. The plaintext key appears in this response and nowhere
else:

```sh
curl -s -X POST http://127.0.0.1:8787/v1/orgs \
  -H 'content-type: application/json' \
  -d '{"name":"curl example"}'
# -> {"success":true,"data":{"orgId":"org_...","keyId":"...","apiKey":"rlk_<id>_<secret>"}}
```

Export the key and confirm the deployment:

```sh
export KEY=rlk_<id>_<secret>
curl -s http://127.0.0.1:8787/v1/capabilities -H "authorization: Bearer $KEY"
# -> edition, verificationChecks: 14, ocrProvider: false
```

Upload a PDF (bytes go in the body, not base64 inside JSON):

```sh
curl -s -X POST http://127.0.0.1:8787/v1/documents \
  -H "authorization: Bearer $KEY" -H 'content-type: application/pdf' \
  --data-binary @invoice.pdf
# -> {"success":true,"data":{"documentId":"<sha256>","bytes":12345}}
```

Enqueue a redaction. The job id is returned immediately; `202`:

```sh
curl -s -X POST http://127.0.0.1:8787/v1/redactions \
  -H "authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"documentId":"<sha256>","terms":["Acme Corporation"]}'
# -> {"success":true,"data":{"id":"job_...","status":"queued", ...}}
```

Poll the job until it reaches `succeeded`, `failed` or `refused`:

```sh
curl -s http://127.0.0.1:8787/v1/jobs/job_... -H "authorization: Bearer $KEY"
```

Read the verification report. `FAILED` means the engine could not prove the
secrets are gone and no output was written — never use the file in that case:

```sh
curl -s http://127.0.0.1:8787/v1/jobs/job_.../report -H "authorization: Bearer $KEY"
curl -s "http://127.0.0.1:8787/v1/jobs/job_.../report?format=text" -H "authorization: Bearer $KEY"
```

Download the redacted PDF using the `result.outputId` from the job:

```sh
curl -s http://127.0.0.1:8787/v1/documents/<outputId> \
  -H "authorization: Bearer $KEY" -o invoice.redacted.pdf
```

## 3. Error envelope

Every non-2xx response has the same shape; `error.code` is the stable field to
branch on:

```json
{"success":false,"error":{"code":"not_found","message":"No such document"},"requestId":"req_..."}
```

| code | HTTP | meaning |
|------|------|---------|
| `bad_request` | 400 | malformed input, e.g. an empty selection or a bulk decision without a selector |
| `unauthorized` | 401 | missing or invalid bearer key |
| `forbidden` | 403 | the key's role lacks the permission |
| `not_found` | 404 | no such resource — including a document owned by another tenant |
| `conflict` | 409 | e.g. a decision on a review that is no longer open |
| `unsupported_media_type` | 415 | not a PDF |
| `feature_not_entitled` | 422 | the edition does not include this feature |
| `encrypted_document` | 422 | the PDF is encrypted and is refused |
| `unsupported_structure` | 422 | a structure this build refuses to process |
| `quota_exceeded` | 429 | the monthly inclusion is exhausted |
| `rate_limited` | 429 | too many requests in the current window |

The full contract is [openapi/spec.json](../openapi/spec.json).
