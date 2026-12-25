// OpenAPI parity test.
//
// A published contract is only worth something if it cannot drift from the
// server. This test boots the API, enumerates the routes the router actually
// registered, and compares them with openapi/spec.json in BOTH directions: a
// documented route that does not exist is a lie to every client generated from
// this file, and a route that exists but is undocumented is a feature the
// contract denies.
//
// It also pins the spec's closed vocabularies to the modules that own them, so
// a new error code, role or detector cannot be added to the server without the
// document learning about it.

import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createApi } from '../server/api.mjs';
import { JsonStore } from '../server/store.mjs';
import { createQueue } from '../server/jobs.mjs';
import { createBilling } from '../server/billing.mjs';
import { entitlementsFor, loadPricing, EDITIONS } from '../config/editions.mjs';
import { ERROR_STATUS } from '../server/errors.mjs';
import { ROLE } from '../server/auth.mjs';
import { DETECTOR_TYPES } from '../server/pii.mjs';
import { STATUS } from '../src/verify/verify.js';

let problems = 0;
let passed = 0;

function check(name, condition, detail) {
  if (condition) { passed++; return; }
  problems++;
  console.log(`FAIL  ${name}${detail ? ' — ' + detail : ''}`);
}

/**
 * `/^\/v1\/reviews\/([^/]+)\/comments$/` → `/v1/reviews/{}/comments`.
 *
 * Placeholders are normalised to `{}` on both sides so the comparison is about
 * shape, not about what the router happened to name its capture groups.
 */
function templateFor(pattern) {
  return pattern.source
    .replace(/\(\[\^\/\]\+\)/g, '\u0000')
    .replace(/^\^/, '')
    .replace(/\$$/, '')
    .replace(/\\\//g, '/')
    .replace(/\u0000/g, '{}');
}

/** `/v1/reviews/{reviewId}/comments` → `/v1/reviews/{}/comments`. */
const normalisePath = (path) => path.replace(/\{[^}]+\}/g, '{}');

function sameSet(a, b) {
  const left = [...new Set(a)].sort();
  const right = [...new Set(b)].sort();
  return left.length === right.length && left.every((v, i) => v === right[i]);
}

function resolvePointer(root, ref) {
  if (typeof ref !== 'string' || !ref.startsWith('#/')) return null;
  let node = root;
  for (const raw of ref.slice(2).split('/')) {
    const key = raw.replace(/~1/g, '/').replace(/~0/g, '~');
    if (!node || typeof node !== 'object' || !(key in node)) return null;
    node = node[key];
  }
  return node;
}

const dir = await mkdtemp(join(tmpdir(), 'redactlocal-openapi-'));
const store = await new JsonStore(dir).init();
const queue = createQueue({ store, runner: async () => ({}) });

try {
  const spec = JSON.parse(await readFile(new URL('../openapi/spec.json', import.meta.url), 'utf8'));
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));

  const api = createApi({
    store,
    queue,
    entitlements: entitlementsFor(EDITIONS.ENTERPRISE, {}),
    pricing: loadPricing(),
    billing: createBilling({}),
  });

  // ---- 1. Route parity, both directions ---------------------------------
  {
    const live = new Set(api.routes.map((r) => `${r.method} ${templateFor(r.pattern)}`));
    const documented = new Set();
    for (const [path, item] of Object.entries(spec.paths)) {
      for (const method of Object.keys(item)) {
        if (method === 'parameters') continue;
        documented.add(`${method.toUpperCase()} ${normalisePath(path)}`);
      }
    }

    const undocumented = [...live].filter((r) => !documented.has(r));
    const phantom = [...documented].filter((r) => !live.has(r));

    check('every live route is documented', undocumented.length === 0, JSON.stringify(undocumented));
    check('the spec documents no route the server lacks', phantom.length === 0,
      JSON.stringify(phantom));
    check('the router registers exactly the routes under test',
      live.size === api.routes.length, `${live.size} of ${api.routes.length}`);
    // No hardcoded operation count: the bidirectional comparison above is the
    // contract. A literal here would only fail every time a route is added,
    // and would never catch anything the set comparison does not already.
    check('every operation is reachable through the router', documented.size === live.size,
      `${documented.size} vs ${live.size}`);
  }

  // ---- 2. Every operation is usable by a generator ----------------------
  {
    const seen = new Map();
    const missingId = [];
    const missingSummary = [];
    const noResponses = [];
    let duplicateIds = 0;
    for (const [path, item] of Object.entries(spec.paths)) {
      for (const [method, op] of Object.entries(item)) {
        if (method === 'parameters') continue;
        const key = `${method.toUpperCase()} ${path}`;
        if (!op.operationId) missingId.push(key);
        else if (seen.has(op.operationId)) duplicateIds++;
        else seen.set(op.operationId, key);
        if (!op.summary) missingSummary.push(key);
        if (!op.responses || Object.keys(op.responses).length === 0) noResponses.push(key);
      }
    }
    check('every operation has an operationId', missingId.length === 0, JSON.stringify(missingId));
    check('operationIds are unique', duplicateIds === 0, String(duplicateIds));
    check('every operation has a summary', missingSummary.length === 0, JSON.stringify(missingSummary));
    check('every operation declares a response', noResponses.length === 0, JSON.stringify(noResponses));
  }

  // ---- 3. Every $ref resolves ------------------------------------------
  {
    const refs = [];
    (function walk(node, at) {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) { node.forEach((v, i) => walk(v, `${at}[${i}]`)); return; }
      for (const [k, v] of Object.entries(node)) {
        if (k === '$ref' && typeof v === 'string') refs.push({ ref: v, at: `${at}.$ref` });
        else walk(v, `${at}.${k}`);
      }
    })(spec, '#');

    const broken = refs.filter(({ ref }) => !resolvePointer(spec, ref));

    check('the document contains references to resolve', refs.length > 0, String(refs.length));
    check('every $ref resolves inside this document', broken.length === 0,
      JSON.stringify(broken.map((b) => `${b.at} -> ${b.ref}`)));
  }

  // ---- 4. Path parameters are declared ---------------------------------
  {
    const undeclared = [];
    for (const [path, item] of Object.entries(spec.paths)) {
      const names = [...path.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]);
      if (names.length === 0) continue;
      for (const [method, op] of Object.entries(item)) {
        if (method === 'parameters') continue;
        const declared = (op.parameters || [])
          .map((p) => (p.$ref ? resolvePointer(spec, p.$ref) : p))
          .filter((p) => p && p.in === 'path')
          .map((p) => p.name);
        for (const name of names) {
          if (!declared.includes(name)) undeclared.push(`${method.toUpperCase()} ${path}: ${name}`);
        }
      }
    }
    check('every path parameter is declared on its operation', undeclared.length === 0,
      JSON.stringify(undeclared));
  }

  // ---- 5. Closed vocabularies match the code that owns them -------------
  {
    const schemas = spec.components.schemas;
    check('the error-code enum matches server/errors.mjs',
      sameSet(schemas.ErrorCode.enum, Object.keys(ERROR_STATUS)),
      JSON.stringify({ spec: schemas.ErrorCode.enum, server: Object.keys(ERROR_STATUS) }));
    check('the role enum matches server/auth.mjs',
      sameSet(schemas.Role.enum, Object.values(ROLE)),
      JSON.stringify({ spec: schemas.Role.enum, server: Object.values(ROLE) }));
    check('the detector enum matches server/pii.mjs',
      sameSet(schemas.DetectorType.enum, DETECTOR_TYPES),
      JSON.stringify({ spec: schemas.DetectorType.enum, server: DETECTOR_TYPES }));
    check('the verification-status enum matches the verifier',
      sameSet(schemas.VerificationStatus.enum,
        [STATUS.VERIFIED, STATUS.INCOMPLETE, STATUS.UNSUPPORTED, STATUS.FAILED]),
      JSON.stringify(schemas.VerificationStatus.enum));
  }

  // ---- 6. Declared failures are ones the server can actually produce ----
  {
    const known = new Set(Object.values(ERROR_STATUS));
    const invented = [];
    for (const [path, item] of Object.entries(spec.paths)) {
      for (const [method, op] of Object.entries(item)) {
        if (method === 'parameters') continue;
        for (const status of Object.keys(op.responses || {})) {
          const n = Number(status);
          if (Number.isNaN(n)) continue; // 'default' and friends
          if (n >= 400 && !known.has(n)) invented.push(`${method.toUpperCase()} ${path} -> ${n}`);
        }
      }
    }
    check('every documented failure status is in the server vocabulary', invented.length === 0,
      JSON.stringify(invented));
  }

  // ---- 7. The document does not overclaim ------------------------------
  {
    check('the document states the verification check count',
      spec.info['x-verification-checks'] === 14, String(spec.info['x-verification-checks']));
    check('the document states that no OCR provider ships',
      spec.info['x-ocr-provider'] === false, String(spec.info['x-ocr-provider']));
    check('the documented version matches package.json',
      spec.info.version === pkg.version, `${spec.info.version} vs ${pkg.version}`);

    const capabilities = spec.paths['/v1/capabilities'].get.description || '';
    check('the capabilities route says OCR is absent', /ocrProvider[^.]*false/i.test(capabilities),
      capabilities.slice(0, 200));

    // No claim of certification, compliance or measured accuracy anywhere.
    const text = JSON.stringify(spec);
    const overclaims = [
      /certified/i, /ISO\s*27001/i, /SOC\s*2/i, /HIPAA[- ]compliant/i,
      /100%\s*(?:accurate|detection|reliable|safe)/i, /zero[- ]risk/i,
      /military[- ]grade/i, /bank[- ]grade/i,
    ].filter((re) => re.test(text));
    check('the document makes no certification or accuracy claim',
      overclaims.length === 0, overclaims.map(String).join(', '));
  }

  // ---- 8. Authentication is declared where it is required --------------
  {
    check('the document declares a security scheme',
      Boolean(spec.components.securitySchemes && spec.components.securitySchemes.apiKey));
    check('authentication is the document default',
      Array.isArray(spec.security) && spec.security.length === 1);
    check('health is explicitly unauthenticated',
      Array.isArray(spec.paths['/healthz'].get.security)
      && spec.paths['/healthz'].get.security.length === 0);
    check('bootstrap is explicitly unauthenticated',
      Array.isArray(spec.paths['/v1/orgs'].post.security)
      && spec.paths['/v1/orgs'].post.security.length === 0);
  }

  // ---- 9. The page's price comes from configuration, not from markup ----
  //
  // The requirement is that proposed pricing be configurable. A price written
  // into `index.html` fails that requirement twice: it cannot be changed
  // without editing markup, and it silently disagrees with the API the moment
  // someone edits either side. These assertions close both holes.
  {
    const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');
    const js = await readFile(new URL('../app.js', import.meta.url), 'utf8');

    // A currency amount in markup or in the page's own script. Comments are
    // stripped first so a comment that *explains* the rule cannot trip it.
    const withoutComments = (s) => s.replace(/<!--[\s\S]*?-->/g, '').replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/(^|[^:])\/\/.*$/gm, '$1');
    const money = /\$\s?\d/;
    check('index.html names no currency amount', !money.test(withoutComments(html)),
      (withoutComments(html).match(money) || [])[0]);
    check('app.js names no currency amount', !money.test(withoutComments(js)),
      (withoutComments(js).match(money) || [])[0]);

    check('the page renders the offer from the config module',
      /from '\.\/config\/editions\.mjs'/.test(js) && /DEFAULT_OFFER/.test(js));
  }

  console.log(`${passed} passed, ${problems} failed  — OpenAPI contract`);
} finally {
  await queue.drain(1000).catch(() => {});
  await store.flush().catch(() => {});
  await rm(dir, { recursive: true, force: true });
}

process.exitCode = problems === 0 ? 0 : 1;
