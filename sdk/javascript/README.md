# RedactLocal JavaScript SDK

Zero-dependency ESM client for the RedactLocal HTTP API. Built on `fetch`
only — no transitive npm packages sit between a confidential document and the
engine that processes it.

```js
import { RedactLocalClient, RedactLocalError } from './redact-local.js';

const client = new RedactLocalClient({ baseUrl: 'http://127.0.0.1:8787', apiKey: key });
const result = await client.redactPdf(bytes, { terms: ['Acme Corporation'] });
console.log(result.report.status);   // VERIFIED, INCOMPLETE, ...
```

Every method mirrors one HTTP operation; `redactPdf()` is the upload → redact →
poll → report → download convenience and refuses to return bytes for a job that
did not succeed or whose verification report is `FAILED`.

## Running the test

```sh
node sdk/javascript/test.mjs
```

It starts a real server with the real engine on an ephemeral loopback port.
