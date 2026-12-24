// Rule-based PII discovery.
//
// What this is: deterministic pattern matching plus real validators — Luhn for
// card numbers, mod-97 for IBANs, range checks for SSNs and IPv4 octets. Every
// finding can be explained by pointing at the rule that produced it.
//
// What this is NOT: a trained model, and not a claim about detection accuracy.
// No precision/recall figure is asserted anywhere until it is measured on a
// labelled corpus, and that harness does not exist yet. `confidence` here is a
// rule-ordered judgement — 'high' means a checksum or exact structural
// constraint passed, 'medium' means the pattern matched and nothing corroborated
// it — not a calibrated probability.
//
// The response never returns the matched value. It returns offsets, a type, a
// confidence and a masked preview. The caller already holds the document, so
// echoing the plaintext would turn a discovery endpoint into an exfiltration
// channel for exactly the data the customer wants gone.

const MASK = '\u2022';

function luhnValid(digits) {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (d < 0 || d > 9) return false;
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return digits.length > 0 && sum % 10 === 0;
}

function ibanValid(raw) {
  const compact = raw.replace(/\s+/g, '').toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{10,30}$/.test(compact)) return false;
  const rearranged = compact.slice(4) + compact.slice(0, 4);
  let remainder = 0;
  for (const ch of rearranged) {
    const value = /\d/.test(ch) ? ch : String(ch.charCodeAt(0) - 55);
    for (const digit of value) remainder = (remainder * 10 + Number(digit)) % 97;
  }
  return remainder === 1;
}

function ipv4Valid(raw) {
  const parts = raw.split('.');
  if (parts.length !== 4) return false;
  return parts.every((p) => {
    if (!/^\d{1,3}$/.test(p)) return false;
    if (p.length > 1 && p[0] === '0') return false; // leading zero looks octal, not a plain address
    const n = Number(p);
    return n >= 0 && n <= 255;
  });
}

function ssnValid(raw) {
  const m = /^(\d{3})-(\d{2})-(\d{4})$/.exec(raw);
  if (!m) return false;
  const [area, group, serial] = [m[1], m[2], m[3]];
  if (area === '000' || area === '666' || area.startsWith('9')) return false;
  if (group === '00' || serial === '0000') return false;
  return true;
}

/** Mask a value for display: a short head and tail, nothing in between. */
export function maskValue(value) {
  const chars = [...value];
  if (chars.length <= 4) return MASK.repeat(chars.length);
  const head = chars.slice(0, Math.min(3, chars.length - 2)).join('');
  const tail = chars.slice(-2).join('');
  return head + MASK.repeat(Math.min(chars.length - head.length - 2, 8)) + tail;
}

/**
 * Detector definitions, applied in order.
 *
 * `confidence` is the rule's own claim, not a measured rate. Validated
 * detectors get 'high'; pattern-only detectors get 'medium' and a reason that
 * says exactly that.
 */
const DETECTORS = [
  {
    type: 'credit_card',
    confidence: 'high',
    reason: 'Luhn checksum valid and 13-19 digits',
    pattern: /(?<!\d)(?:\d[ -]?){12,18}\d(?!\d)/g,
    validate: (raw) => {
      const digits = raw.replace(/[ -]/g, '');
      return digits.length >= 13 && digits.length <= 19 && luhnValid(digits);
    },
  },
  {
    type: 'iban',
    confidence: 'high',
    reason: 'mod-97 checksum valid',
    pattern: /(?<![A-Z0-9])[A-Z]{2}\d{2}(?:[ ]?[A-Z0-9]{4}){2,7}(?:[ ]?[A-Z0-9]{1,4})?(?![A-Z0-9])/g,
    validate: ibanValid,
  },
  {
    type: 'email',
    confidence: 'medium',
    reason: 'address-shaped; no checksum exists for this pattern',
    pattern: /(?<![\w.+-])[\w.+-]{1,64}@[\w-]{1,63}(?:\.[\w-]{1,63})+(?![\w-])/g,
  },
  {
    type: 'ssn',
    confidence: 'high',
    reason: 'US SSN shape with reserved ranges excluded',
    pattern: /(?<!\d)\d{3}-\d{2}-\d{4}(?!\d)/g,
    validate: ssnValid,
  },
  {
    type: 'ipv4',
    confidence: 'high',
    reason: 'four octets, each in range',
    pattern: /(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.])/g,
    validate: ipv4Valid,
  },
  {
    type: 'phone',
    confidence: 'medium',
    reason: 'digit run with phone separators; no checksum exists for this pattern',
    pattern: /(?<![\w+])\+?\(?\d[\d\s().-]{6,17}\d(?![\w])/g,
    validate: (raw) => {
      const digits = raw.replace(/\D/g, '');
      return digits.length >= 8 && digits.length <= 15;
    },
  },
  {
    type: 'date_of_birth',
    confidence: 'medium',
    reason: 'date adjacent to a birth label',
    pattern: /(?:\b(?:DOB|D\.O\.B\.|date of birth|born)\b[:\s]{0,4})(\d{4}-\d{2}-\d{2}|\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4})/gi,
    capture: 1,
    validate: (raw) => {
      const yearMatch = /(\d{4})$/.exec(raw) || /^\d{4}/.exec(raw);
      if (!yearMatch) return true;
      const year = Number(yearMatch[1] ?? yearMatch[0]);
      return year >= 1900 && year <= 2100;
    },
  },
];

/**
 * Scan text for PII.
 *
 * @param {string} text
 * @param {{types?: string[]}} [opts]
 * @returns {Array<{type:string,start:number,end:number,confidence:string,reason:string,preview:string}>}
 */
export function discoverPii(text, opts = {}) {
  if (typeof text !== 'string' || text.length === 0) return [];
  const wanted = Array.isArray(opts.types) && opts.types.length > 0 ? new Set(opts.types) : null;
  const findings = [];
  const claimed = [];

  for (const detector of DETECTORS) {
    if (wanted && !wanted.has(detector.type)) continue;
    detector.pattern.lastIndex = 0;
    let match;
    while ((match = detector.pattern.exec(text)) !== null) {
      const raw = detector.capture ? match[detector.capture] : match[0];
      if (raw === undefined || raw === '') continue;
      const start = detector.capture ? match.index + match[0].indexOf(raw) : match.index;
      const end = start + raw.length;
      // An earlier, more specific detector wins: a card number is also a digit
      // run and must not additionally be reported as a phone number.
      if (claimed.some(([s, e]) => start < e && end > s)) continue;
      if (detector.validate && !detector.validate(raw)) continue;
      claimed.push([start, end]);
      findings.push({
        type: detector.type,
        start,
        end,
        confidence: detector.confidence,
        reason: detector.reason,
        preview: maskValue(raw),
      });
    }
  }

  return findings.sort((a, b) => a.start - b.start);
}

export const DETECTOR_TYPES = Object.freeze(DETECTORS.map((d) => d.type));
