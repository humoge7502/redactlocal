// Synthetic PDF fixture generator for the security regression corpus.
//
// Every fixture is built from scratch here, from synthetic data only — no
// customer documents. Each builder returns { name, bytes, secrets } where
// `secrets` lists the synthetic strings the pipeline is expected to remove.
//
// The builders write PDFs directly through the core writer so malformed and
// adversarial structures can be produced exactly as intended, including
// structures a sane producer would never emit.

import { writePDF } from '../../src/core/writer.js';
import { PDFDict, PDFName, PDFRef, PDFString, PDFStream } from '../../src/core/objects.js';
import { deflateBytes } from '../../src/core/filters.js';

const ENC = new TextEncoder();
const lit = (s) => new PDFString(Uint8Array.from([...s].map((c) => c.charCodeAt(0) & 0xff)));
const name = (s) => new PDFName(s);
const dict = (entries) => new PDFDict(new Map(entries));
const stream = (raw, extra = []) => new PDFStream(new PDFDict(new Map(extra)), raw);

function baseFont() {
  return dict([
    ['Type', name('Font')],
    ['Subtype', name('Type1')],
    ['BaseFont', name('Helvetica')],
    ['Encoding', name('WinAnsiEncoding')],
  ]);
}

/**
 * Build the object graph for a document.
 * pages: [{ content: string|Uint8Array, resources?, extraPageKeys? }]
 */
export function buildDoc(pages, opts = {}) {
  const objects = new Map();
  let next = 1;
  const fontNum = next++;
  objects.set(fontNum, { gen: 0, value: opts.font || baseFont() });
  const pagesNum = next++;
  const pageNums = [];
  const contentNums = [];
  for (const p of pages) {
    const cNum = next++;
    const pNum = next++;
    const bytes = typeof p.content === 'string' ? ENC.encode(p.content) : p.content;
    objects.set(cNum, { gen: 0, value: stream(bytes, [['Length', bytes.length]]) });
    contentNums.push(cNum);
    pageNums.push(pNum);
    const res = p.resources || dict([['Font', dict([['F1', new PDFRef(fontNum, 0)]])]]);
    const pageDict = new PDFDict(new Map([
      ['Type', name('Page')],
      ['Parent', new PDFRef(pagesNum, 0)],
      ['MediaBox', [0, 0, 612, 792]],
      ['Contents', new PDFRef(cNum, 0)],
      ['Resources', res],
      ...(p.extraPageKeys || []),
    ]));
    objects.set(pNum, { gen: 0, value: pageDict });
  }
  objects.set(pagesNum, { gen: 0, value: dict([
    ['Type', name('Pages')],
    ['Kids', pageNums.map((n) => new PDFRef(n, 0))],
    ['Count', pageNums.length],
    ['MediaBox', [0, 0, 612, 792]],
  ]) });
  const catalogNum = next++;
  const catalogDict = new PDFDict(new Map([
    ['Type', name('Catalog')],
    ['Pages', new PDFRef(pagesNum, 0)],
    ...(opts.catalogKeys || []),
  ]));
  objects.set(catalogNum, { gen: 0, value: catalogDict });
  return { objects, catalogNum, pagesNum, pageNums, fontNum, contentNums, next };
}

export function serializeDoc(built, opts = {}) {
  return writePDF(built.objects, { rootNum: built.catalogNum, infoNum: opts.infoNum ?? null });
}

const pageContent = (built, index, source) => {
  const bytes = typeof source === 'string' ? ENC.encode(source) : source;
  built.objects.set(built.contentNums[index], { gen: 0, value: stream(bytes, [['Length', bytes.length]]) });
};

const pageOf = (built, index = 0) => built.objects.get(built.pageNums[index]).value;

// ---------------------------------------------------------------------------
// Fixtures

export function basicText() {
  const built = buildDoc([{ content:
    'BT /F1 12 Tf 72 700 Td (Invoice for Acme Corporation) Tj ET\n' +
    'BT /F1 12 Tf 72 680 Td (Contact: jane.doe@example.com) Tj ET' }]);
  return { name: 'basic-text', bytes: serializeDoc(built), secrets: ['jane.doe@example.com'] };
}

export function multiFontNames() {
  const b = buildDoc([{ content: 'BT /F2 12 Tf 72 700 Td (Name:) Tj /F1 12 Tf ( Alice Smith) Tj ET' }]);
  const courierNum = b.next++;
  b.objects.set(courierNum, { gen: 0, value: dict([
    ['Type', name('Font')], ['Subtype', name('Type1')], ['BaseFont', name('Courier')], ['Encoding', name('WinAnsiEncoding')],
  ]) });
  b.objects.set(b.fontNum, { gen: 0, value: dict([
    ['Type', name('Font')], ['Subtype', name('Type1')], ['BaseFont', name('Times-Roman')], ['Encoding', name('WinAnsiEncoding')],
  ]) });
  pageOf(b).set('Resources', dict([
    ['Font', dict([['F1', new PDFRef(b.fontNum, 0)], ['F2', new PDFRef(courierNum, 0)]])],
  ]));
  return { name: 'multi-font', bytes: serializeDoc(b), secrets: ['Alice Smith'] };
}

/** Composite Type0 font with a /ToUnicode CMap carrying non-ASCII text. */
export function unicodeCidFont() {
  const words = 'Café Zürich — naïve';
  const enc = new Map();
  let code = 1;
  for (const ch of words) if (!enc.has(ch)) enc.set(ch, code++);
  const hexCodes = [...words].map((ch) => enc.get(ch).toString(16).padStart(4, '0')).join('');
  let bf = '';
  for (const [ch, c] of enc) {
    let units = '';
    for (let i = 0; i < ch.length; i++) units += ch.charCodeAt(i).toString(16).padStart(4, '0');
    bf += `<${c.toString(16).padStart(4, '0')}> <${units}>\n`;
  }
  const cmapSrc = `/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n/CMapName /Test def\n` +
    `1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n${enc.size} beginbfchar\n${bf}endbfchar\nendcmap\nend\ndef\n`;
  const built = buildDoc([{ content: '' }]);
  const cmapNum = built.next++;
  built.objects.set(cmapNum, { gen: 0, value: stream(ENC.encode(cmapSrc), [['Length', cmapSrc.length]]) });
  const descNum = built.next++;
  built.objects.set(descNum, { gen: 0, value: dict([
    ['Type', name('Font')], ['Subtype', name('CIDFontType2')], ['BaseFont', name('TestCID')], ['DW', 500], ['W', [1, [500]]],
  ]) });
  built.objects.set(built.fontNum, { gen: 0, value: dict([
    ['Type', name('Font')], ['Subtype', name('Type0')], ['BaseFont', name('TestCID')],
    ['Encoding', name('Identity-H')], ['DescendantFonts', [new PDFRef(descNum, 0)]],
    ['ToUnicode', new PDFRef(cmapNum, 0)],
  ]) });
  pageContent(built, 0, `BT /F1 12 Tf 72 700 Td <${hexCodes}> Tj ET`);
  return { name: 'unicode-cid', bytes: serializeDoc(built), secrets: ['Zürich', '— naïve'], text: words };
}

/** Text split across two Flate-compressed content streams referenced as an array. */
export async function compressedArrayStreams() {
  const b = buildDoc([{ content: '' }]);
  const z1 = await deflateBytes(ENC.encode('BT /F1 12 Tf 72 700 Td (Hello ) Tj'));
  const z2 = await deflateBytes(ENC.encode('(SECRET) Tj ( world) Tj ET'));
  const c1 = b.next++, c2 = b.next++;
  b.objects.set(c1, { gen: 0, value: stream(z1, [['Length', z1.length], ['Filter', name('FlateDecode')]]) });
  b.objects.set(c2, { gen: 0, value: stream(z2, [['Length', z2.length], ['Filter', name('FlateDecode')]]) });
  pageOf(b).set('Contents', [new PDFRef(c1, 0), new PDFRef(c2, 0)]);
  return { name: 'compressed-array-streams', bytes: serializeDoc(b), secrets: ['SECRET'] };
}

/** Secret text inside a Form XObject that contains a nested Form XObject. */
export function nestedFormXObject() {
  const b = buildDoc([{ content: 'BT /F1 12 Tf 72 700 Td (Visible prefix) Tj ET /Fm1 Do' }]);
  const innerNum = b.next++;
  b.objects.set(innerNum, { gen: 0, value: stream(ENC.encode('BT /F1 12 Tf 0 0 Td (Deep nested secret) Tj ET'), [
    ['Type', name('XObject')], ['Subtype', name('Form')], ['BBox', [0, 0, 300, 50]],
    ['Matrix', [1, 0, 0, 1, 0, -30]],
    ['Resources', dict([['Font', dict([['F1', new PDFRef(b.fontNum, 0)]])]])],
  ]) });
  const formNum = b.next++;
  b.objects.set(formNum, { gen: 0, value: stream(ENC.encode('BT /F1 12 Tf 0 0 Td (Hidden in form secret) Tj ET /Fm2 Do'), [
    ['Type', name('XObject')], ['Subtype', name('Form')], ['BBox', [0, 0, 300, 80]],
    ['Matrix', [1, 0, 0, 1, 72, 640]],
    ['Resources', dict([
      ['Font', dict([['F1', new PDFRef(b.fontNum, 0)]])],
      ['XObject', dict([['Fm2', new PDFRef(innerNum, 0)]])],
    ])],
  ]) });
  pageOf(b).set('Resources', dict([
    ['Font', dict([['F1', new PDFRef(b.fontNum, 0)]])],
    ['XObject', dict([['Fm1', new PDFRef(formNum, 0)]])],
  ]));
  return { name: 'nested-form-xobject', bytes: serializeDoc(b), secrets: ['Hidden in form secret', 'Deep nested secret'] };
}

/** Invisible text (render modes 3 and 7). */
export function invisibleText() {
  const built = buildDoc([{ content:
    'BT /F1 12 Tf 72 700 Td (Visible line) Tj ET\n' +
    'BT 3 Tr /F1 12 Tf 72 680 Td (INVISIBLE SECRET) Tj ET\n' +
    'BT 7 Tr /F1 12 Tf 72 660 Td (CLIP SECRET) Tj ET\n' }]);
  return { name: 'invisible-text', bytes: serializeDoc(built), secrets: ['INVISIBLE SECRET', 'CLIP SECRET'] };
}

/** Rotated text via a CTM rotation. */
export function rotatedText() {
  const built = buildDoc([{ content: 'q 0 1 -1 0 300 100 cm BT /F1 12 Tf 0 0 Td (Rotated secret value) Tj ET Q\n' }]);
  return { name: 'rotated-text', bytes: serializeDoc(built), secrets: ['Rotated secret value'] };
}

/** XMP metadata and an /Info dictionary carrying synthetic secrets. */
export function metadataAndInfo() {
  const b = buildDoc([{ content: 'BT /F1 12 Tf 72 700 Td (Body text) Tj ET' }]);
  const infoNum = b.next++;
  b.objects.set(infoNum, { gen: 0, value: dict([
    ['Title', lit('Confidential secret title')], ['Author', lit('Jane Doe')], ['Producer', lit('FixtureMaker')],
  ]) });
  const xmp = '<?xpacket begin=""?><x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:description>XMP SECRET CONTENT</dc:description></rdf:Description></rdf:RDF></x:xmpmeta><?xpacket end="w"?>';
  const metaNum = b.next++;
  b.objects.set(metaNum, { gen: 0, value: stream(ENC.encode(xmp), [['Type', name('Metadata')], ['Subtype', name('XML')]]) });
  b.objects.get(b.catalogNum).value.set('Metadata', new PDFRef(metaNum, 0));
  return channel({ name: 'metadata-info', bytes: serializeDoc(b, { infoNum }), infoNum },
    [], ['Confidential secret title', 'Jane Doe', 'XMP SECRET CONTENT']);
}

/** Annotation and AcroForm field values carrying secrets. */
export function annotationsAndForm() {
  const b = buildDoc([{ content: 'BT /F1 12 Tf 72 700 Td (Body text) Tj ET' }]);
  const annotNum = b.next++;
  b.objects.set(annotNum, { gen: 0, value: dict([
    ['Type', name('Annot')], ['Subtype', name('Text')], ['Rect', [100, 100, 120, 120]],
    ['Contents', lit('Annotation SECRET note')], ['T', lit('AuthorSecret')],
  ]) });
  const fieldNum = b.next++;
  b.objects.set(fieldNum, { gen: 0, value: dict([
    ['Type', name('Annot')], ['Subtype', name('Widget')], ['FT', name('Tx')], ['T', lit('FieldName')],
    ['V', lit('Form field SECRET value')], ['Rect', [200, 200, 300, 220]],
  ]) });
  pageOf(b).set('Annots', [new PDFRef(annotNum, 0), new PDFRef(fieldNum, 0)]);
  b.objects.get(b.catalogNum).value.set('AcroForm', dict([['Fields', [new PDFRef(fieldNum, 0)]]]));
  return channel({ name: 'annotations-form', bytes: serializeDoc(b) },
    [], ['Annotation SECRET note', 'AuthorSecret', 'Form field SECRET value', 'FieldName']);
}

/** Embedded file attachment. */
export function embeddedAttachment() {
  const b = buildDoc([{ content: 'BT /F1 12 Tf 72 700 Td (Body text) Tj ET' }]);
  const fileData = ENC.encode('ATTACHMENT SECRET CONTENT');
  const streamNum = b.next++;
  b.objects.set(streamNum, { gen: 0, value: stream(fileData, [['Type', name('EmbeddedFile')]]) });
  const specNum = b.next++;
  b.objects.set(specNum, { gen: 0, value: dict([
    ['Type', name('Filespec')], ['F', lit('secret.txt')], ['EF', dict([['F', new PDFRef(streamNum, 0)]])],
  ]) });
  const namesNum = b.next++;
  b.objects.set(namesNum, { gen: 0, value: dict([
    ['EmbeddedFiles', dict([['Names', [lit('secret.txt'), new PDFRef(specNum, 0)]]])],
  ]) });
  b.objects.get(b.catalogNum).value.set('Names', new PDFRef(namesNum, 0));
  return channel({ name: 'embedded-attachment', bytes: serializeDoc(b) },
    [], ['ATTACHMENT SECRET CONTENT', 'secret.txt']);
}

/** Bookmark with a secret title. */
export function outlines() {
  const b = buildDoc([{ content: 'BT /F1 12 Tf 72 700 Td (Body text) Tj ET' }]);
  const outlineNum = b.next++;
  b.objects.set(outlineNum, { gen: 0, value: dict([['Title', lit('Bookmark SECRET title')]]) });
  b.objects.get(b.catalogNum).value.set('Outlines', new PDFRef(outlineNum, 0));
  return channel({ name: 'outlines', bytes: serializeDoc(b) }, [], ['Bookmark SECRET title']);
}

/** JavaScript action on the catalog. */
export function javascriptAndActions() {
  const b = buildDoc([{ content: 'BT /F1 12 Tf 72 700 Td (Body text) Tj ET' }]);
  const js = 'app.alert("SECRET IN JS")';
  const jsNum = b.next++;
  b.objects.set(jsNum, { gen: 0, value: stream(ENC.encode(js), [['Length', js.length]]) });
  b.objects.get(b.catalogNum).value.set('OpenAction', dict([['S', name('JavaScript')], ['JS', new PDFRef(jsNum, 0)]]));
  return channel({ name: 'javascript-actions', bytes: serializeDoc(b) }, [], ['SECRET IN JS']);
}

/**
 * Two-revision file: revision 1 contains "FIRST REVISION SECRET"; an appended
 * incremental update replaces the page tree with a clean page. A reader that
 * honours /Prev still holds revision 1 in its bytes.
 */
export function incrementalUpdate() {
  const b = buildDoc([{ content: 'BT /F1 12 Tf 72 700 Td (FIRST REVISION SECRET) Tj ET' }]);
  const rev1 = serializeDoc(b);
  const text = Buffer.from(rev1).toString('latin1');
  const sx = text.lastIndexOf('startxref');
  const xrefPos = Number(text.slice(sx + 9).trim().split(/\s+/)[0]);

  const parts = [rev1];
  let pos = rev1.length;
  const append = (bytes) => { parts.push(bytes); const at = pos; pos += bytes.length; return at; };

  append(ENC.encode('\n'));
  const newContent = 'BT /F1 12 Tf 72 700 Td (Second revision clean) Tj ET';
  // New catalog 103 -> Pages 102 -> Page 100 -> content 101.
  const pageOffset = append(ENC.encode(
    `100 0 obj\n<< /Type /Page /Parent 102 0 R /MediaBox [0 0 612 792] /Contents 101 0 R /Resources << /Font << /F1 1 0 R >> >> >>\nendobj\n`
  ));
  const contentOffset = append(ENC.encode(
    `101 0 obj\n<< /Length ${newContent.length} >>\nstream\n${newContent}\nendstream\nendobj\n`
  ));
  const pagesOffset = append(ENC.encode(
    `102 0 obj\n<< /Type /Pages /Kids [100 0 R] /Count 1 /MediaBox [0 0 612 792] >>\nendobj\n`
  ));
  const catalogOffset = append(ENC.encode(
    `103 0 obj\n<< /Type /Catalog /Pages 102 0 R >>\nendobj\n`
  ));
  const xrefStart = pos;
  const xref = `xref\n0 1\n0000000000 65535 f \n100 4\n` +
    `${String(pageOffset).padStart(10, '0')} 00000 n \n${String(contentOffset).padStart(10, '0')} 00000 n \n` +
    `${String(pagesOffset).padStart(10, '0')} 00000 n \n${String(catalogOffset).padStart(10, '0')} 00000 n \n` +
    `trailer\n<< /Size 104 /Root 103 0 R /Prev ${xrefPos} >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  append(ENC.encode(xref));

  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return channel({ name: 'incremental-update', bytes: out }, [], ['FIRST REVISION SECRET']);
}

/** Image XObject and an inline image, plus a caption. */
export function imageXObject() {
  // The inline image's samples are raw bytes and must NOT travel through a JS
  // string: buildDoc encodes string content as UTF-8, which widens 0x80 to
  // c2 80 and 0xff to c3 bf. That silently produced a 6-byte payload for an
  // image declaring 2x2 samples at 8 bpc, so the stream was malformed and the
  // inline destruction path could never be exercised. Assemble it as bytes.
  const head = ENC.encode(
    'q 100 0 0 100 60 600 cm /Im1 Do Q\n' +
    'BT /F1 12 Tf 72 700 Td (Caption text) Tj ET\n' +
    'q 50 0 0 50 300 600 cm BI /W 2 /H 2 /BPC 8 /CS /G ID ');
  const samples = Uint8Array.from([0x00, 0x40, 0x80, 0xff]);
  const tail = ENC.encode(' EI Q\n');
  const content = new Uint8Array(head.length + samples.length + tail.length);
  content.set(head, 0);
  content.set(samples, head.length);
  content.set(tail, head.length + samples.length);

  const b = buildDoc([{ content }]);
  const raw = new Uint8Array(16).fill(0x40);
  const imgNum = b.next++;
  b.objects.set(imgNum, { gen: 0, value: stream(raw, [
    ['Type', name('XObject')], ['Subtype', name('Image')], ['Width', 4], ['Height', 4],
    ['ColorSpace', name('DeviceGray')], ['BitsPerComponent', 8],
  ]) });
  pageOf(b).set('Resources', dict([
    ['Font', dict([['F1', new PDFRef(b.fontNum, 0)]])],
    ['XObject', dict([['Im1', new PDFRef(imgNum, 0)]])],
  ]));
  return { name: 'image-xobject', bytes: serializeDoc(b), secrets: [] };
}

/** Wrong startxref offset: the parser must fall back safely. */
export function malformedXref() {
  const built = buildDoc([{ content: 'BT /F1 12 Tf 72 700 Td (Recoverable) Tj ET' }]);
  const bytes = serializeDoc(built);
  const text = Buffer.from(bytes).toString('latin1');
  const idx = text.lastIndexOf('startxref');
  return { name: 'malformed-xref', bytes: ENC.encode(text.slice(0, idx) + 'startxref\n999999999\n%%EOF\n'), secrets: [] };
}

/** Trailer with /Encrypt: must be rejected, never processed. */
export function encryptedDoc() {
  const built = buildDoc([{ content: 'BT /F1 12 Tf 72 700 Td (Should not parse) Tj ET' }]);
  const encNum = built.next++;
  built.objects.set(encNum, { gen: 0, value: dict([['Filter', name('Standard')], ['V', 1], ['R', 2], ['O', lit('x')], ['U', lit('y')], ['P', -4]]) });
  const text = Buffer.from(serializeDoc(built)).toString('latin1');
  const tr = text.lastIndexOf('trailer');
  const patched = text.slice(0, tr) + text.slice(tr).replace('/Root ', `/Encrypt ${encNum} 0 R /Root `);
  return { name: 'encrypted', bytes: ENC.encode(patched), secrets: ['Should not parse'] };
}

/** Text split across a TJ array with kerning between every glyph. */
export function kernedTJ() {
  const built = buildDoc([{ content: 'BT /F1 12 Tf 72 700 Td [(S) -5 (E) -5 (C) -5 (R) -5 (E) -5 (T) -20 (V) -5 (A) -5 (L)] TJ ET' }]);
  return { name: 'kerned-tj', bytes: serializeDoc(built), secrets: ['SECRET', 'SECRETVAL'] };
}

/** Three occurrences of the same term on one line. */
export function repeatedOccurrences() {
  const built = buildDoc([{ content: 'BT /F1 12 Tf 72 700 Td (secret one secret two secret) Tj ET' }]);
  return { name: 'repeated', bytes: serializeDoc(built), secrets: ['secret'] };
}

/** Hex-encoded string operand. */
export function hexStringText() {
  const hex = Buffer.from('Hex encoded secret').toString('hex');
  const built = buildDoc([{ content: `BT /F1 12 Tf 72 700 Td <${hex}> Tj ET` }]);
  return { name: 'hex-string', bytes: serializeDoc(built), secrets: ['Hex encoded secret'] };
}

/** Line-moving operators ' and ". */
export function quoteOperators() {
  const built = buildDoc([{ content: "BT /F1 12 Tf 14 TL 72 700 Td (Line one) Tj (SECRET line two) ' 1 2 (SECRET line three) \" ET" }]);
  return { name: 'quote-operators', bytes: serializeDoc(built), secrets: ['SECRET line two', 'SECRET line three'] };
}

/** Custom /Differences encoding mapping codes 65..67 to é è ê. */
export function differencesEncoding() {
  const built = buildDoc([{ content: 'BT /F1 12 Tf 72 700 Td (ABC) Tj ET' }]);
  built.objects.set(built.fontNum, { gen: 0, value: dict([
    ['Type', name('Font')], ['Subtype', name('Type1')], ['BaseFont', name('Custom')],
    ['Encoding', dict([['Type', name('Encoding')], ['BaseEncoding', name('WinAnsiEncoding')],
      ['Differences', [65, name('uni00E9'), name('uni00E8'), name('uni00EA')]]])],
    ['FirstChar', 65], ['LastChar', 67], ['Widths', [500, 500, 500]],
  ]) });
  return { name: 'differences-encoding', bytes: serializeDoc(built), secrets: ['éèê'] };
}

/** Two pages so cross-page isolation can be checked. */
export function twoPages() {
  const built = buildDoc([
    { content: 'BT /F1 12 Tf 72 700 Td (Page one SECRET ALPHA) Tj ET' },
    { content: 'BT /F1 12 Tf 72 700 Td (Page two SECRET BETA) Tj ET' },
  ]);
  return { name: 'two-pages', bytes: serializeDoc(built), secrets: ['SECRET ALPHA', 'SECRET BETA'] };
}

/** Text with an inherited /Resources entry only on the Pages node. */
export function inheritedResources() {
  const b = buildDoc([{ content: 'BT /F1 12 Tf 72 700 Td (Inherited resource secret) Tj ET' }]);
  // Move the Resources dict from the page to the Pages node.
  const page = pageOf(b);
  const res = page.get('Resources');
  page.delete('Resources');
  b.objects.get(b.pagesNum).value.set('Resources', res);
  return { name: 'inherited-resources', bytes: serializeDoc(b), secrets: ['Inherited resource secret'] };
}

/**
 * Attach channel expectations to a fixture.
 *
 * `textSecrets` are strings a text extractor sees on a page and the engine must
 * remove. `hiddenSecrets` never appear as page text but are present in the file
 * (metadata, annotations, attachments, bookmarks, JavaScript, superseded
 * revisions) and must still vanish from the output bytes. `secrets` is the
 * union, for callers that only need "must not survive anywhere".
 */
export function channel(fixture, textSecrets, hiddenSecrets) {
  return {
    ...fixture,
    textSecrets,
    hiddenSecrets,
    secrets: [...textSecrets, ...hiddenSecrets],
  };
}

/** Default a builder that did not declare channels: every secret is page text. */
export function withExpectations(fixture) {
  if (Array.isArray(fixture.textSecrets)) return fixture;
  return { ...fixture, textSecrets: fixture.secrets, hiddenSecrets: [] };
}

/** Returns all synchronous fixtures. */
export function syncFixtures() {
  return [
    basicText(), multiFontNames(), unicodeCidFont(), nestedFormXObject(), invisibleText(),
    rotatedText(), metadataAndInfo(), annotationsAndForm(), embeddedAttachment(), outlines(),
    javascriptAndActions(), incrementalUpdate(), imageXObject(), malformedXref(), encryptedDoc(),
    kernedTJ(), repeatedOccurrences(), hexStringText(), quoteOperators(), differencesEncoding(),
    twoPages(), inheritedResources(),
  ].map(withExpectations);
}

/** Returns every fixture, synchronous and asynchronous, with channel expectations. */
export async function allFixtures() {
  return [...syncFixtures(), withExpectations(await compressedArrayStreams())];
}
