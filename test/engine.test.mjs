// End-to-end verification for the redaction engine.
// Proves the product's central claim: redacted text is DELETED, not covered.

import { buildSimplePDF } from '../src/pdf-builder.js';
import { loadDocument, extractPlainText, findTermRegions, redactPDF } from '../src/pipeline.js';

let pass = 0, fail = 0;
const failures = [];

function check(name, cond, detail = '') {
  if (cond) { pass++; process.stdout.write(`  ok   ${name}\n`); }
  else { fail++; failures.push(`${name}${detail ? ': ' + detail : ''}`); process.stdout.write(`  FAIL ${name}${detail ? ' — ' + detail : ''}\n`); }
}

function makeDoc() {
  const content = [
    'BT /F1 12 Tf 72 700 Td (Invoice for Acme Corporation) Tj ET',
    'BT /F1 12 Tf 72 680 Td (Contact: jane.doe@example.com) Tj ET',
    'BT /F1 12 Tf 72 660 Td (Card on file: 4111 1111 1111 1111) Tj ET',
    'BT /F1 12 Tf 72 640 Td (Amount due: 1250.00 USD) Tj ET',
  ].join('\n');
  return buildSimplePDF([content]).bytes;
}

const run = async () => {
  process.stdout.write('\nPDF engine verification\n');

  const original = makeDoc();
  const doc = await loadDocument(original);
  const pages = doc.getPages();
  check('document parses', pages.length === 1, `pages=${pages.length}`);

  const text = await extractPlainText(doc, pages[0]);
  check('text is extractable', text.includes('Acme Corporation'), text.slice(0, 120));
  check('email present', text.includes('jane.doe@example.com'));
  check('card number present', text.includes('4111 1111 1111 1111'));

  const regions = await findTermRegions(doc, pages[0], ['jane.doe@example.com']);
  check('finds redaction region', regions.length > 0, `regions=${regions.length}`);
  check('region has real extents', regions.every((r) => r.w > 1 && r.h > 1), JSON.stringify(regions[0]));

  const result = await redactPDF(original, [{ pageIndex: 0, regions }]);
  check('produces output bytes', result.bytes.length > 0, `${result.bytes.length} bytes`);
  check('counts removed glyphs', result.removed > 0, `removed=${result.removed}`);

  const outDoc = await loadDocument(result.bytes);
  const outPages = outDoc.getPages();
  check('output is re-parseable', outPages.length === 1, `pages=${outPages.length}`);

  const outText = await extractPlainText(outDoc, outPages[0]);
  check('redacted term is GONE', !outText.includes('jane.doe@example.com'), outText.slice(0, 160));
  check('redacted local part is gone', !outText.includes('jane.doe'));
  check('adjacent text survives', outText.includes('Contact:'), outText.slice(0, 160));
  check('unrelated line survives (Acme)', outText.includes('Acme Corporation'), outText.slice(0, 200));
  check('unrelated line survives (card)', outText.includes('4111 1111 1111 1111'));
  check('unrelated line survives (amount)', outText.includes('1250.00'));

  // Raw-byte check: the secret must not survive anywhere in the file, including
  // leftover revisions or object streams. This is what separates real redaction
  // from drawing a black rectangle over live text.
  const raw = Buffer.from(result.bytes).toString('latin1');
  check('secret absent from raw bytes', !raw.includes('jane.doe@example.com'));
  check('secret local part absent from raw bytes', !raw.includes('jane.doe'));

  const noop = await redactPDF(original, []);
  const noopDoc = await loadDocument(noop.bytes);
  const noopText = await extractPlainText(noopDoc, noopDoc.getPages()[0]);
  check('no-op preserves content', noopText.includes('jane.doe@example.com'));
  check('no-op removes nothing', noop.removed === 0);

  const twoPage = buildSimplePDF([
    'BT /F1 12 Tf 72 700 Td (Page one secret AAAA) Tj ET',
    'BT /F1 12 Tf 72 700 Td (Page two secret BBBB) Tj ET',
  ]).bytes;
  const twoDoc = await loadDocument(twoPage);
  const twoPages = twoDoc.getPages();
  check('two-page parses', twoPages.length === 2, `pages=${twoPages.length}`);
  const p0regions = await findTermRegions(twoDoc, twoPages[0], ['AAAA']);
  const multi = await redactPDF(twoPage, [{ pageIndex: 0, regions: p0regions }]);
  const multiDoc = await loadDocument(multi.bytes);
  const t0 = await extractPlainText(multiDoc, multiDoc.getPages()[0]);
  const t1 = await extractPlainText(multiDoc, multiDoc.getPages()[1]);
  check('page 0 redacted', !t0.includes('AAAA'), t0);
  check('page 1 untouched', t1.includes('BBBB'), t1);

  const ci = await findTermRegions(doc, pages[0], ['ACME CORPORATION']);
  check('matching is case-insensitive', ci.length > 0, `regions=${ci.length}`);

  process.stdout.write(`\n${pass} passed, ${fail} failed\n`);
  if (fail) { process.stdout.write('\nFailures:\n'); for (const f of failures) process.stdout.write(`  - ${f}\n`); process.exit(1); }
};

run().catch((err) => {
  process.stdout.write(`\nHarness crashed: ${err && err.stack ? err.stack : err}\n`);
  process.exit(1);
});
