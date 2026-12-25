// Browser entry point. Deliberately contains no fetch, XMLHttpRequest, analytics,
// or external asset loads: the privacy claim is verifiable from this source.
//
// This file is the shell. Everything that decides what gets deleted lives in
// src/engine.js — the same module the CLI and the HTTP API call — so the browser
// cannot drift into a weaker redaction path than a server (or vice versa).
//
// Flow: open -> discover (text + matches) -> review -> apply -> reconstruct
// -> verify -> export. Each step is a separate click, so the user sees what
// will be removed before anything is written, and sees the verification result
// before they trust the file.

import { readDocument, expandCompressedObjectStreams } from './src/core/document.js';
import { extractGlyphs } from './src/text/extractor.js';
import { findRedactionTargets, redactDocument } from './src/engine.js';
import { validateReport, renderReportText, documentIdentifier } from './src/verify/report.js';
import { STATUS } from './src/verify/status.js';
// The price shown on this page comes from configuration, not from this file.
// A number typed into markup is a number nobody can change without editing the
// page, and a page that disagrees with GET /v1/pricing misquotes a customer.
import { DEFAULT_OFFER } from './config/editions.mjs';

const $ = (id) => document.getElementById(id);
const drop = $('drop');
const fileInput = $('file');
const dropLabel = $('dropLabel');
const termsEl = $('terms');
const scanBtn = $('scan');
const redactBtn = $('redact');
const statusEl = $('status');
const preview = $('preview');
const emptyEl = $('empty');
const reportPane = $('reportPane');
const reportBody = $('reportBody');
const reportSummary = $('reportSummary');

// ---- the offer panel ------------------------------------------------------
//
// Everything rendered below is read from DEFAULT_OFFER. Two behaviours are
// deliberate:
//
//   * With no checkoutUrl, the button is not rendered at all. A link that leads
//     nowhere is worse than no link: it looks like a way to pay.
//   * `proposed: true` appends a marker to the price, so a placeholder figure
//     can never be read as an established, validated list price.

function formatMoney(amountCents, currency) {
  // Intl handles the currency symbol and decimal placement per locale. A
  // hand-written "$" + cents/100 would silently mis-format any non-USD price.
  try {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency }).format(amountCents / 100);
  } catch {
    // Unknown currency code: show the minor units rather than guess a symbol.
    return `${(amountCents / 100).toFixed(2)} ${currency}`;
  }
}

function renderOffer(offer) {
  const panel = $('offer');
  if (!panel) return;
  const priceText = formatMoney(offer.priceCents, offer.currency) + (offer.proposed ? ' (proposed)' : '');
  $('offerPrice').textContent = priceText;
  $('offerPeriod').textContent = offer.billingPeriod === 'one-time' ? 'one time' : offer.billingPeriod;
  $('offerDescription').textContent = offer.description;
  $('offerNote').textContent = offer.note;
  const buy = $('buy');
  if (offer.checkoutUrl) {
    buy.href = offer.checkoutUrl;
    buy.textContent = `Book a session — ${formatMoney(offer.priceCents, offer.currency)}`;
    buy.hidden = false;
  } else {
    buy.hidden = true;
  }
  panel.hidden = false;
}

renderOffer(DEFAULT_OFFER);

let originalBytes = null;
let fileName = 'document.pdf';
let doc = null;
let pages = [];
let glyphsByPage = [];
let pageTexts = [];

function setStatus(msg, kind = '') {
  statusEl.textContent = msg;
  statusEl.className = 'status' + (kind ? ' ' + kind : '');
}

function parseTerms() {
  return termsEl.value
    .split(/[\r\n]+/)
    .map((t) => t.trim())
    .filter(Boolean);
}

function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function highlight(text, loweredTerms) {
  if (!text) return '<span style="color:#8b98a9">(no extractable text)</span>';
  if (!loweredTerms.length) return escapeHtml(text);
  const lower = text.toLowerCase();
  const ranges = [];
  for (const term of loweredTerms) {
    if (!term) continue;
    let from = 0;
    while (from <= lower.length - term.length) {
      const idx = lower.indexOf(term, from);
      if (idx < 0) break;
      ranges.push([idx, idx + term.length]);
      from = idx + 1;
    }
  }
  if (!ranges.length) return escapeHtml(text);
  ranges.sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const r of ranges) {
    const last = merged[merged.length - 1];
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
    else merged.push(r.slice());
  }
  let out = '';
  let cursor = 0;
  for (const [s, e] of merged) {
    out += escapeHtml(text.slice(cursor, s));
    out += '<mark>' + escapeHtml(text.slice(s, e)) + '</mark>';
    cursor = e;
  }
  out += escapeHtml(text.slice(cursor));
  return out;
}

/** Render page text, with matched terms highlighted and a per-page tally. */
function renderPreview(terms, totals) {
  emptyEl.style.display = 'none';
  preview.innerHTML = '';
  const lowered = terms.map((t) => t.toLowerCase());

  pageTexts.forEach((text, i) => {
    const wrapper = document.createElement('div');
    wrapper.className = 'page';

    const head = document.createElement('div');
    head.className = 'pagehead';
    const label = document.createElement('span');
    label.textContent = `Page ${i + 1}`;
    head.appendChild(label);
    const n = totals ? totals[i] : 0;
    if (n > 0) {
      const badge = document.createElement('span');
      badge.className = 'count';
      badge.textContent = `${n} match${n === 1 ? '' : 'es'}`;
      head.appendChild(badge);
    }
    wrapper.appendChild(head);

    const body = document.createElement('div');
    body.innerHTML = highlight(text, lowered);
    wrapper.appendChild(body);
    preview.appendChild(wrapper);
  });
}

async function openFile(file) {
  if (!file) return;
  if (file.type && file.type !== 'application/pdf' && !file.name.toLowerCase().endsWith('.pdf')) {
    setStatus('That does not look like a PDF.', 'err');
    return;
  }
  setStatus('Reading…');
  try {
    const buf = new Uint8Array(await file.arrayBuffer());
    originalBytes = buf;
    fileName = file.name || 'document.pdf';
    doc = readDocument(buf);
    await expandCompressedObjectStreams(doc);
    pages = doc.getPages();
    if (!pages.length) throw new Error('No pages found. The file may be damaged or encrypted.');

    // One extraction pass per page feeds both the preview text and the match
    // highlighting. Matching itself lives in the engine, so what the preview
    // highlights is exactly what the redactor will delete.
    glyphsByPage = [];
    pageTexts = [];
    for (const page of pages) {
      const { glyphs } = await extractGlyphs(doc, page);
      glyphsByPage.push(glyphs);
      pageTexts.push(glyphs.map((g) => g.text).join(''));
    }

    dropLabel.textContent = `${fileName} · ${pages.length} page${pages.length === 1 ? '' : 's'}`;
    scanBtn.disabled = false;
    redactBtn.disabled = true;
    reportPane.hidden = true;
    renderPreview([]);
    const chars = pageTexts.join('').replace(/\s+/g, ' ').trim().length;
    setStatus(`Loaded ${pages.length} page${pages.length === 1 ? '' : 's'}, ${chars} characters of text readable.`);
    if (chars === 0) {
      setStatus('This PDF contains no extractable text. It is probably a scan, so there is nothing to redact by search.', 'err');
    }
  } catch (err) {
    originalBytes = null;
    doc = null;
    pages = [];
    glyphsByPage = [];
    scanBtn.disabled = true;
    redactBtn.disabled = true;
    reportPane.hidden = true;
    emptyEl.style.display = '';
    setStatus('Could not read that PDF: ' + (err && err.message ? err.message : String(err)), 'err');
  }
}

async function scan() {
  const terms = parseTerms();
  if (!terms.length) { setStatus('Enter at least one term to find.', 'err'); return; }
  if (!doc) return;
  setStatus('Searching…');
  try {
    const totals = [];
    let total = 0;
    for (let i = 0; i < pages.length; i++) {
      const hits = findRedactionTargets(glyphsByPage[i], { terms });
      totals.push(hits.size);
      total += hits.size;
    }
    renderPreview(terms, totals);
    redactBtn.disabled = total === 0;
    if (total === 0) {
      setStatus('No matches for those terms. Nothing would be removed, so redaction is disabled.', 'err');
    } else {
      const detail = totals
        .map((n, i) => (n ? `page ${i + 1}: ${n}` : null))
        .filter(Boolean)
        .join(', ');
      setStatus(`Found ${total} match${total === 1 ? '' : 'es'} (${detail}). Review the highlights, then redact.`, 'ok');
    }
  } catch (err) {
    setStatus('Search failed: ' + (err && err.message ? err.message : String(err)), 'err');
  }
}

/**
 * Render the verification report.
 *
 * The report carries counts and channel names, never the values that were
 * removed, which is what makes it safe to display and to attach to a record.
 */
function renderReport(report, byteLength) {
  reportPane.hidden = false;
  reportBody.textContent = renderReportText(report);

  const problems = validateReport(report);
  const s = report.summary || {};
  const kind = report.status === STATUS.VERIFIED ? 'ok'
    : (report.status === STATUS.FAILED ? 'err' : 'warn');
  reportSummary.className = 'report-summary ' + kind;
  reportSummary.textContent =
    `${report.status} — ${s.checksPassed ?? 0} passed, ${s.checksFailed ?? 0} failed, ` +
    `${s.checksIncomplete ?? 0} incomplete, ${s.checksUnsupported ?? 0} unsupported` +
    (byteLength ? ` · ${byteLength} bytes written` : '');

  if (problems.length) {
    // A report that fails its own invariants is a product defect, not a user
    // error. Say so rather than presenting numbers that cannot be trusted.
    reportSummary.className = 'report-summary err';
    reportSummary.textContent += ` · report self-check failed: ${problems.join('; ')}`;
  }
}

function limitationText(list) {
  if (!list || !list.length) return '';
  return '\n\nLimitations:\n' + list.map((u) => '  - ' + u).join('\n');
}

async function doRedact() {
  const terms = parseTerms();
  if (!originalBytes || !terms.length) return;
  redactBtn.disabled = true;
  setStatus('Redacting…');
  try {
    const result = await redactDocument(originalBytes, {
      terms,
      timestamp: new Date().toISOString(),
      sourceDocumentId: await documentIdentifier(originalBytes),
    });
    renderReport(result.report, result.bytes.length);

    // Hand the file over regardless of status, and label it honestly: a FAILED
    // report means a check found content that may still be present, so the user
    // is told not to share it rather than being silently reassured.
    const blob = new Blob([result.bytes], { type: 'application/pdf' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName.replace(/\.pdf$/i, '') + '-redacted.pdf';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 8000);

    // Re-read the OUTPUT, not the input: the preview must show what a reader
    // of the exported file will actually see.
    const out = readDocument(result.bytes);
    await expandCompressedObjectStreams(out);
    const outPages = out.getPages();
    const outGlyphs = [];
    const outTexts = [];
    for (const page of outPages) {
      const { glyphs } = await extractGlyphs(out, page);
      outGlyphs.push(glyphs);
      outTexts.push(glyphs.map((g) => g.text).join(''));
    }
    doc = out;
    pages = outPages;
    glyphsByPage = outGlyphs;
    pageTexts = outTexts;
    renderPreview([], []);

    const plural = result.removedGlyphs === 1 ? '' : 's';
    let msg = `Done. ${result.removedGlyphs} character${plural} removed across ${result.matches} matched glyph${result.matches === 1 ? '' : 's'}. ` +
      `Verification: ${result.report.status}.`;
    if (result.report.status === STATUS.FAILED) {
      msg += ' A check failed — do not share this file until the report is reviewed.';
    } else if (result.report.status !== STATUS.VERIFIED) {
      msg += ' Some checks could not complete; read the report before relying on the output.';
    }
    msg += limitationText(result.unsupported);
    setStatus(msg, result.report.status === STATUS.FAILED ? 'err'
      : (result.report.status === STATUS.VERIFIED ? 'ok' : ''));
  } catch (err) {
    setStatus('Redaction failed: ' + (err && err.message ? err.message : String(err)), 'err');
  } finally {
    redactBtn.disabled = false;
  }
}

drop.addEventListener('click', () => fileInput.click());
drop.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileInput.click(); } });
fileInput.addEventListener('change', (e) => openFile(e.target.files && e.target.files[0]));
drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
drop.addEventListener('dragleave', () => drop.classList.remove('over'));
drop.addEventListener('drop', (e) => {
  e.preventDefault();
  drop.classList.remove('over');
  const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
  openFile(f);
});
scanBtn.addEventListener('click', scan);
redactBtn.addEventListener('click', doRedact);
