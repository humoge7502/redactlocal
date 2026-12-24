# RedactLocal Python SDK

Zero-dependency client for the RedactLocal HTTP API. Built on the standard
library's `urllib` only — no transitive PyPI packages sit between a
confidential document and the engine that processes it.

```python
from redact_local import RedactLocalClient, RedactLocalError

client = RedactLocalClient("http://127.0.0.1:8787", api_key=key)
with open("invoice.pdf", "rb") as fh:
    result = client.redact_pdf(fh.read(), terms=["Acme Corporation"])
print(result["report"]["status"])   # VERIFIED, INCOMPLETE, ... never a silent failure
```

## Install

From this directory:

```sh
pip install -e .
```

Or copy `redact_local/` next to your code and import it directly; there are no
runtime dependencies to resolve.

## Reading a result

`redact_pdf()` refuses to return bytes for a job that did not succeed, and
raises `RedactLocalError` when verification is `FAILED`. An `INCOMPLETE` report
is returned intact with its checks: "some checks could not run" is a different
fact from "a check failed", and the caller must see which one it is.

## Running the test

The test spawns a real server (via Node, `test_server.mjs`) on an ephemeral
loopback port and drives the client against it — nothing is mocked:

```sh
python sdk/python/test_client.py
```

It needs Node 22+ on `PATH` to start the server; the client itself needs only
Python 3.10+.
