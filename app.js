// Browser entry point. Deliberately contains no fetch, XMLHttpRequest, analytics,
// or external asset loads: the privacy claim is verifiable from this source.

import { loadDocument, extractPlainText, findTermRegions, redactPDF } from './src/pipeline.js';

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

let originalBytes = null;
let fileName = 'document.pdf';
let doc = null;
let pages = [];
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
    doc = await loadDocument(buf);
    pages = doc.getPages();
    if (!pages.length) throw new Error('No pages found. The file may be damaged or encrypted.');

    pageTexts = [];
    for (const page of pages) {
      pageTexts.push(await extractPlainText(doc, page));
    }

    dropLabel.textContent = `${fileName} · ${pages.length} page${pages.length === 1 ? '' : 's'}`;
    scanBtn.disabled = false;
    redactBtn.disabled = true;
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
    scanBtn.disabled = true;
    redactBtn.disabled = true;
    emptyEl.style.display = '';
    setStatus('Could not read that PDF: ' + (err && err.message ? err.message : String(err)), 'err');
  }
}

function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/** Render page text with matched terms highlighted. */
function renderPreview(terms) {
  emptyEl.style.display = 'none';
  preview.innerHTML = '';
  const lowered = terms.map((t) => t.toLowerCase());

  pageTexts.forEach((text, i) => {
    const wrapper = document.createElement('div');
    wrapper.className = 'page';
    const head = document.createElement('div');
    head.className = 'pagehead';
    head.textContent = `Page ${i + 1}`;
    wrapper.appendChild(head);

    const body = document.createElement('div');
    body.innerHTML = highlight(text, lowered);
    wrapper.appendChild(body);
    preview.appendChild(wrapper);
  });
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

async function scan() {
  const terms = parseTerms();
  if (!terms.length) { setStatus('Enter at least one term to find.', 'err'); return; }
  if (!doc) return;
  setStatus('Searching…');
  try {
    let total = 0;
    const counts = [];
    for (let i = 0; i < pages.length; i++) {
      const regions = await findTermRegions(doc, pages[i], terms);
      counts.push(regions.length);
      total += regions.length;
    }
    renderPreview(terms);
    redactBtn.disabled = total === 0;
    if (total === 0) {
      setStatus('No matches for those terms. Nothing would be removed, so redaction is disabled.', 'err');
    } else {
      const detail = counts.map((c, i) => (c ? `page ${i + 1}: ${c}` : null)).filter(Boolean).join(', ');
      setStatus(`Found ${total} match${total === 1 ? '' : 'es'} (${detail}). Review the highlights, then redact.`, 'ok');
    }
  } catch (err) {
    setStatus('Search failed: ' + (err && err.message ? err.message : String(err)), 'err');
  }
}

async function doRedact() {
  const terms = parseTerms();
  if (!originalBytes || !terms.length) return;
  redactBtn.disabled = true;
  setStatus('Redacting…');
  try {
    const plan = [];
    for (let i = 0; i < pages.length; i++) {
      const regions = await findTermRegions(doc, pages[i], terms);
      if (regions.length) plan.push({ pageIndex: i, regions });
    }
    if (!plan.length) { setStatus('Nothing to redact.', 'err'); redactBtn.disabled = false; return; }

    const result = await redactPDF(originalBytes, plan);
    const blob = new Blob([result.bytes], { type: 'application/pdf' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName.replace(/\.pdf$/i, '') + '-redacted.pdf';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);

    setStatus(`Done. Removed ${result.removed} character${result.removed === 1 ? '' : 's'} across the matched terms. The download is ready.\n\nTo verify: open the file, select all, copy, and paste into a text editor. The redacted text will not appear.`, 'ok');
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
