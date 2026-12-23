// Affine matrices and text state, matching the PDF spec's conventions.
// Matrix is [a b c d e f]; a point (x,y) maps to (a*x + c*y + e, b*x + d*y + f).

export const IDENTITY = [1, 0, 0, 1, 0, 0];

/** m1 × m2 — apply m2 first, then m1. */
export function multiply(m1, m2) {
  const [a1, b1, c1, d1, e1, f1] = m1;
  const [a2, b2, c2, d2, e2, f2] = m2;
  return [
    a1 * a2 + b1 * c2,
    a1 * b2 + b1 * d2,
    c1 * a2 + d1 * c2,
    c1 * b2 + d1 * d2,
    e1 * a2 + f1 * c2 + e2,
    e1 * b2 + f1 * d2 + f2,
  ];
}

/** Translate/scale/rotate constructors, matching cm operator semantics. */
export function translate(tx, ty) { return [1, 0, 0, 1, tx, ty]; }
export function scale(sx, sy) { return [sx, 0, 0, sy, 0, 0]; }
export function rotate(deg) {
  const r = (deg * Math.PI) / 180;
  const c = Math.cos(r), s = Math.sin(r);
  return [c, s, -s, c, 0, 0];
}

export function apply(m, [x, y]) {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}

/** Approximate vertical extent of a glyph line under a matrix. */
export function lineHeight(m, fontSize) {
  const sy = Math.hypot(m[2], m[3]) || 1;
  return fontSize * sy;
}

export class TextState {
  constructor() {
    this.font = null;          // resolved font dict
    this.fontRef = null;
    this.fontSize = 12;
    this.charSpacing = 0;
    this.wordSpacing = 0;
    this.horizontalScale = 1;
    this.leading = 0;
    this.rise = 0;
    this.renderMode = 0;
  }

  clone() {
    const t = new TextState();
    t.font = this.font; t.fontRef = this.fontRef; t.fontSize = this.fontSize;
    t.charSpacing = this.charSpacing; t.wordSpacing = this.wordSpacing;
    t.horizontalScale = this.horizontalScale; t.leading = this.leading;
    t.rise = this.rise; t.renderMode = this.renderMode;
    return t;
  }
}

/** Normalized rectangle from two corners. */
export function rectFromCorners(x1, y1, x2, y2) {
  return {
    x: Math.min(x1, x2),
    y: Math.min(y1, y2),
    w: Math.abs(x2 - x1),
    h: Math.abs(y2 - y1),
  };
}

export function rectContains(r, x, y) {
  return x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h;
}

export function rectsIntersect(a, b) {
  return !(a.x + a.w < b.x || b.x + b.w < a.x || a.y + a.h < b.y || b.y + b.h < a.y);
}
