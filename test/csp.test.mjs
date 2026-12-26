// Browser page Content-Security-Policy regression suite.
//
// Docs (KNOWN_LIMITATIONS #14, THREAT_MODEL T7) previously recorded that
// index.html shipped with no CSP at all, so "the page makes no network
// request" was a property of the code as written, not a policy the browser
// enforces. This suite pins the meta-delivered policy so it cannot silently
// drift open again: a loosened directive fails here before it ships.

import { readFileSync } from 'node:fs';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');

let problems = 0;
const fail = (msg) => { problems++; console.log(`PROBLEM csp: ${msg}`); };
const ok = (msg) => console.log(`ok      csp — ${msg}`);

// ---- Exactly one CSP meta, delivered before any style or script it governs.
const metas = [...html.matchAll(/<meta[^>]*http-equiv\s*=\s*"content-security-policy"[^>]*>/gi)];
if (metas.length !== 1) {
  fail(`expected exactly one Content-Security-Policy meta tag, found ${metas.length}`);
} else {
  ok('exactly one Content-Security-Policy meta tag');
  const metaIndex = html.indexOf(metas[0][0]);
  const styleIndex = html.indexOf('<style');
  const scriptIndex = html.indexOf('<script');
  if (styleIndex !== -1 && metaIndex > styleIndex) fail('CSP meta appears after the <style> block it must govern');
  if (scriptIndex !== -1 && metaIndex > scriptIndex) fail('CSP meta appears after the first <script> it must govern');
  if (problems === 0) ok('CSP meta precedes the style block and scripts');

  const contentMatch = metas[0][0].match(/content\s*=\s*"([^"]*)"/i);
  if (!contentMatch) {
    fail('CSP meta has no content attribute');
  } else {
    const directives = new Map();
    for (const part of contentMatch[1].split(';')) {
      const tokens = part.trim().split(/\s+/).filter(Boolean);
      if (tokens.length) directives.set(tokens[0].toLowerCase(), tokens.slice(1));
    }
    const tokensOf = (name) => directives.get(name) || [];

    const expectExact = (name, expected) => {
      const got = tokensOf(name).join(' ');
      if (got !== expected) fail(`${name} is ${JSON.stringify(got || '(absent)')}, expected ${JSON.stringify(expected)}`);
      else ok(`${name} ${expected}`);
    };
    const expectNoRemote = (name) => {
      const bad = tokensOf(name).filter((t) => t === '*' || t.endsWith(':') && !['data:', 'blob:'].includes(t));
      if (bad.length) fail(`${name} allows remote sources: ${bad.join(' ')}`);
    };

    // Deny by default; allow only what the page demonstrably uses.
    expectExact('default-src', "'none'");
    expectExact('connect-src', "'none'"); // app.js makes no requests
    expectExact('object-src', "'none'");
    expectExact('base-uri', "'self'");
    expectExact('form-action', "'none'");
    expectExact('worker-src', "'none'"); // no workers are created

    // Scripts: same-origin module graph only. Inline script, eval and event
    // handlers must stay blocked — injected markup (e.g. from a hostile PDF
    // text layer) must not become executable.
    if (!tokensOf('script-src').includes("'self'")) fail(`script-src must include 'self', got ${JSON.stringify(tokensOf('script-src'))}`);
    for (const banned of ["'unsafe-inline'", "'unsafe-eval'", '*']) {
      if (tokensOf('script-src').includes(banned)) fail(`script-src must not contain ${banned}`);
    }
    if (tokensOf('script-src').includes("'self'") && !tokensOf('script-src').some((t) => t === "'unsafe-inline'" || t === "'unsafe-eval'")) {
      ok("script-src 'self' with no unsafe-inline/unsafe-eval");
    }

    // Styles: the page carries one inline stylesheet and app.js emits one
    // inline style attribute, so 'unsafe-inline' is a deliberate, scoped
    // concession here — and only here. It must never spread to script-src.
    if (!tokensOf('style-src').includes("'unsafe-inline'")) fail("style-src should carry the deliberate 'unsafe-inline' concession for the inline stylesheet");
    else ok("style-src carries the documented inline-style concession");
    expectNoRemote('style-src');

    // Images/fonts: no remote origins. data:/blob: are not remote fetches.
    for (const name of ['img-src', 'font-src']) {
      const allowed = new Set(["'self'", 'data:', 'blob:']);
      const bad = tokensOf(name).filter((t) => !allowed.has(t));
      if (bad.length) fail(`${name} allows unexpected sources: ${bad.join(' ')}`);
      else if (tokensOf(name).length) ok(`${name} ${tokensOf(name).join(' ')}`);
    }

    // frame-ancestors is ignored when CSP is delivered via <meta>. Claiming
    // it there would mislead: framing protection needs a real response
    // header from whatever serves the page. Keep it out of the meta tag.
    if (directives.has('frame-ancestors')) {
      fail('frame-ancestors must not be delivered in a meta CSP (browsers ignore it there)');
    } else {
      ok('frame-ancestors correctly absent from meta delivery (needs a response header)');
    }
  }
}

// ---- The page itself must stay inside the policy it declares.
if (/<script(?![^>]*\bsrc\s*=)[^>]*>/i.test(html)) fail('index.html contains an inline <script> without src');
else ok('no inline <script> blocks');
if (/href\s*=\s*"javascript:/i.test(html)) fail('index.html contains a javascript: URL');
else ok('no javascript: URLs');

console.log(`\nCSP policy held, ${problems} problem(s)`);
process.exit(problems === 0 ? 0 : 1);
