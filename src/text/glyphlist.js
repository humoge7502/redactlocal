// Adobe glyph-name → Unicode mapping for /Differences arrays and simple-font
// encodings. Covers Latin, punctuation, currency, ligatures and the `uniXXXX` /
// `uXXXX` naming conventions. Unknown names return null so the decoder can fall
// back to the raw code.

const GLYPHS = {
  space: ' ', exclam: '!', quotedbl: '"', numbersign: '#', dollar: '$', percent: '%',
  ampersand: '&', quotesingle: "'", parenleft: '(', parenright: ')', asterisk: '*',
  plus: '+', comma: ',', hyphen: '-', period: '.', slash: '/', zero: '0', one: '1',
  two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8',
  nine: '9', colon: ':', semicolon: ';', less: '<', equal: '=', greater: '>',
  question: '?', at: '@', bracketleft: '[', backslash: '\\', bracketright: ']',
  asciicircum: '^', underscore: '_', grave: '`', braceleft: '{', bar: '|',
  braceright: '}', asciitilde: '~', quoteright: '\u2019', quoteleft: '\u2018',
  quotedblleft: '\u201C', quotedblright: '\u201D', quotesinglbase: '\u201A',
  quotedblbase: '\u201E', endash: '\u2013', emdash: '\u2014', bullet: '\u2022',
  ellipsis: '\u2026', dagger: '\u2020', daggerdbl: '\u2021', perthousand: '\u2030',
  guilsinglleft: '\u2039', guilsinglright: '\u203A', guillemotleft: '\u00AB',
  guillemotright: '\u00BB', fraction: '\u2044', florin: '\u0192', Euro: '\u20AC',
  euro: '\u20AC', sterling: '\u00A3', yen: '\u00A5', cent: '\u00A2', currency: '\u00A4',
  section: '\u00A7', paragraph: '\u00B6', periodcentered: '\u00B7', copyright: '\u00A9',
  registered: '\u00AE', trademark: '\u2122', degree: '\u00B0', plusminus: '\u00B1',
  multiply: '\u00D7', divide: '\u00F7', mu: '\u00B5', ordfeminine: '\u00AA',
  ordmasculine: '\u00BA', exclamdown: '\u00A1', questiondown: '\u00BF',
  germandbls: '\u00DF', ae: '\u00E6', AE: '\u00C6', oe: '\u0153', OE: '\u0152',
  oslash: '\u00F8', Oslash: '\u00D8', dotlessi: '\u0131', nbspace: '\u00A0',
  nonbreakingspace: '\u00A0', minus: '\u2212', logicalnot: '\u00AC', brokenbar: '\u00A6',
  dieresis: '\u00A8', macron: '\u00AF', acute: '\u00B4', cedilla: '\u00B8',
  ogonek: '\u02DB', circumflex: '\u02C6', tilde: '\u02DC', breve: '\u02D8',
  dotaccent: '\u02D9', ring: '\u02DA', hungarumlaut: '\u02DD', caron: '\u02C7',
  fi: '\uFB01', fl: '\uFB02', ff: '\uFB00', ffi: '\uFB03', ffl: '\uFB04',
  arrowright: '\u2192', arrowleft: '\u2190', lessequal: '\u2264', greaterequal: '\u2265',
  notequal: '\u2260', approxequal: '\u2248', infinity: '\u221E', integral: '\u222B',
  summation: '\u2211', product: '\u220F', radical: '\u221A', partialdiff: '\u2202',
  Delta: '\u2206', Omega: '\u2126', pi: '\u03C0', alpha: '\u03B1', beta: '\u03B2',
  gamma: '\u03B3', delta: '\u03B4', epsilon: '\u03B5', theta: '\u03B8', lambda: '\u03BB',
  sigma: '\u03C3', tau: '\u03C4', phi: '\u03C6', omega: '\u03C9',
  Agrave: '\u00C0', Aacute: '\u00C1', Acircumflex: '\u00C2', Atilde: '\u00C3', Adieresis: '\u00C4', Aring: '\u00C5',
  Ccedilla: '\u00C7', Egrave: '\u00C8', Eacute: '\u00C9', Ecircumflex: '\u00CA', Edieresis: '\u00CB',
  Igrave: '\u00CC', Iacute: '\u00CD', Icircumflex: '\u00CE', Idieresis: '\u00CF', Eth: '\u00D0', Ntilde: '\u00D1',
  Ograve: '\u00D2', Oacute: '\u00D3', Ocircumflex: '\u00D4', Otilde: '\u00D5', Odieresis: '\u00D6',
  Ugrave: '\u00D9', Uacute: '\u00DA', Ucircumflex: '\u00DB', Udieresis: '\u00DC', Yacute: '\u00DD', Thorn: '\u00DE',
  agrave: '\u00E0', aacute: '\u00E1', acircumflex: '\u00E2', atilde: '\u00E3', adieresis: '\u00E4', aring: '\u00E5',
  ccedilla: '\u00E7', egrave: '\u00E8', eacute: '\u00E9', ecircumflex: '\u00EA', edieresis: '\u00EB',
  igrave: '\u00EC', iacute: '\u00ED', icircumflex: '\u00EE', idieresis: '\u00EF', eth: '\u00F0', ntilde: '\u00F1',
  ograve: '\u00F2', oacute: '\u00F3', ocircumflex: '\u00F4', otilde: '\u00F5', odieresis: '\u00F6',
  ugrave: '\u00F9', uacute: '\u00FA', ucircumflex: '\u00FB', udieresis: '\u00FC', yacute: '\u00FD', thorn: '\u00FE', ydieresis: '\u00FF',
  Scaron: '\u0160', scaron: '\u0161', Zcaron: '\u017D', zcaron: '\u017E', Ydieresis: '\u0178',
  Lslash: '\u0141', lslash: '\u0142',
};

const SINGLE_LETTER = {};
for (let c = 0x41; c <= 0x5A; c++) SINGLE_LETTER[String.fromCharCode(c)] = String.fromCharCode(c);
for (let c = 0x61; c <= 0x7A; c++) SINGLE_LETTER[String.fromCharCode(c)] = String.fromCharCode(c);

/** Map an Adobe glyph name to a Unicode string, or null if unknown. */
export function glyphNameToUnicode(name) {
  if (!name) return null;
  if (GLYPHS[name] !== undefined) return GLYPHS[name];
  if (SINGLE_LETTER[name]) return SINGLE_LETTER[name];
  // uniXXXX (one or more 4-hex-digit units)
  if (name.startsWith('uni') && (name.length - 3) % 4 === 0 && /^uni[0-9A-Fa-f]+$/.test(name)) {
    const hex = name.slice(3);
    let out = '';
    for (let i = 0; i < hex.length; i += 4) out += String.fromCharCode(parseInt(hex.slice(i, i + 4), 16));
    return out;
  }
  // uXXXX..uXXXXXX
  const um = /^u([0-9A-Fa-f]{4,6})$/.exec(name);
  if (um) {
    const cp = parseInt(um[1], 16);
    if (cp <= 0x10FFFF) {
      try { return String.fromCodePoint(cp); } catch { return null; }
    }
  }
  // Names like "a.sc", "one.oldstyle": strip suffix after '.'
  const dot = name.indexOf('.');
  if (dot > 0) return glyphNameToUnicode(name.slice(0, dot));
  return null;
}

/** WinAnsiEncoding (cp1252) high codes. 0x00–0x7F ASCII; 0xA0–0xFF Latin-1. */
const WINANSI_HIGH = {
  0x80: '\u20AC', 0x82: '\u201A', 0x83: '\u0192', 0x84: '\u201E', 0x85: '\u2026', 0x86: '\u2020',
  0x87: '\u2021', 0x88: '\u02C6', 0x89: '\u2030', 0x8A: '\u0160', 0x8B: '\u2039', 0x8C: '\u0152',
  0x8E: '\u017D', 0x91: '\u2018', 0x92: '\u2019', 0x93: '\u201C', 0x94: '\u201D', 0x95: '\u2022',
  0x96: '\u2013', 0x97: '\u2014', 0x98: '\u02DC', 0x99: '\u2122', 0x9A: '\u0161', 0x9B: '\u203A',
  0x9C: '\u0153', 0x9E: '\u017E', 0x9F: '\u0178',
};

/** MacRomanEncoding high codes. */
const MACROMAN_HIGH = {
  0x80: '\u00C4', 0x81: '\u00C5', 0x82: '\u00C7', 0x83: '\u00C9', 0x84: '\u00D1', 0x85: '\u00D6',
  0x86: '\u00DC', 0x87: '\u00E1', 0x88: '\u00E0', 0x89: '\u00E2', 0x8A: '\u00E4', 0x8B: '\u00E3',
  0x8C: '\u00E5', 0x8D: '\u00E7', 0x8E: '\u00E9', 0x8F: '\u00E8', 0x90: '\u00EA', 0x91: '\u00EB',
  0x92: '\u00ED', 0x93: '\u00EC', 0x94: '\u00EE', 0x95: '\u00EF', 0x96: '\u00F1', 0x97: '\u00F3',
  0x98: '\u00F2', 0x99: '\u00F4', 0x9A: '\u00F6', 0x9B: '\u00F5', 0x9C: '\u00FA', 0x9D: '\u00F9',
  0x9E: '\u00FB', 0x9F: '\u00FC', 0xA0: '\u2020', 0xA1: '\u00B0', 0xA2: '\u00A2', 0xA3: '\u00A3',
  0xA4: '\u00A7', 0xA5: '\u2022', 0xA6: '\u00B6', 0xA7: '\u00DF', 0xA8: '\u00AE', 0xA9: '\u00A9',
  0xAA: '\u2122', 0xAB: '\u00B4', 0xAC: '\u00A8', 0xAD: '\u2260', 0xAE: '\u00C6', 0xAF: '\u00D8',
  0xB0: '\u221E', 0xB1: '\u00B1', 0xB2: '\u2264', 0xB3: '\u2265', 0xB4: '\u00A5', 0xB5: '\u00B5',
  0xB6: '\u2202', 0xB7: '\u2211', 0xB8: '\u220F', 0xB9: '\u03C0', 0xBA: '\u222B', 0xBB: '\u00AA',
  0xBC: '\u00BA', 0xBD: '\u03A9', 0xBE: '\u00E6', 0xBF: '\u00F8', 0xC0: '\u00BF', 0xC1: '\u00A1',
  0xC2: '\u00AC', 0xC3: '\u221A', 0xC4: '\u0192', 0xC5: '\u2248', 0xC6: '\u2206', 0xC7: '\u00AB',
  0xC8: '\u00BB', 0xC9: '\u2026', 0xCA: '\u00A0', 0xCB: '\u00C0', 0xCC: '\u00C3', 0xCD: '\u00D5',
  0xCE: '\u0152', 0xCF: '\u0153', 0xD0: '\u2013', 0xD1: '\u2014', 0xD2: '\u201C', 0xD3: '\u201D',
  0xD4: '\u2018', 0xD5: '\u2019', 0xD6: '\u00F7', 0xD7: '\u25CA', 0xD8: '\u00FF', 0xD9: '\u0178',
  0xDA: '\u2044', 0xDB: '\u20AC', 0xDC: '\u2039', 0xDD: '\u203A', 0xDE: '\uFB01', 0xDF: '\uFB02',
  0xE0: '\u2021', 0xE1: '\u00B7', 0xE2: '\u201A', 0xE3: '\u201E', 0xE4: '\u2030', 0xE5: '\u00C2',
  0xE6: '\u00CA', 0xE7: '\u00C1', 0xE8: '\u00CB', 0xE9: '\u00C8', 0xEA: '\u00CD', 0xEB: '\u00CE',
  0xEC: '\u00CF', 0xED: '\u00CC', 0xEE: '\u00D3', 0xEF: '\u00D4', 0xF0: '\uF8FF', 0xF1: '\u00D2',
  0xF2: '\u00DA', 0xF3: '\u00DB', 0xF4: '\u00D9', 0xF5: '\u0131', 0xF6: '\u02C6', 0xF7: '\u02DC',
  0xF8: '\u00AF', 0xF9: '\u02D8', 0xFA: '\u02D9', 0xFB: '\u02DA', 0xFC: '\u00B8', 0xFD: '\u02DD',
  0xFE: '\u02DB', 0xFF: '\u02C7',
};

/** Decode one code point for a named base encoding. Unknown → empty string. */
export function baseEncodingChar(encodingName, code) {
  if (code >= 0x20 && code <= 0x7e) return String.fromCharCode(code);
  if (encodingName === 'MacRomanEncoding') {
    if (MACROMAN_HIGH[code] !== undefined) return MACROMAN_HIGH[code];
    if (code >= 0xA0) return String.fromCharCode(code);
    return '';
  }
  // WinAnsiEncoding and PDFDocEncoding defaults
  if (WINANSI_HIGH[code] !== undefined) return WINANSI_HIGH[code];
  if (code >= 0xA0) return String.fromCharCode(code);
  if (code === 0x09 || code === 0x0a || code === 0x0d) return ' ';
  return '';
}
