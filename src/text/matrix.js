// Affine transforms in PDF's [a b c d e f] form, row-vector convention.
//
//   point' = [x y 1] * [[a b 0],[c d 0],[e f 1]]
//   x' = a*x + c*y + e ; y' = b*x + d*y + f
//
// mul(m1, m2) returns the matrix that applies m1 first and then m2. That is the
// order PDF's `cm` operator composes with the CTM:
//   CTM' = mul(M_cm, CTM)
// and the order a text advance composes with the text matrix:
//   Tm'  = mul(translate(tx, 0), Tm)
//
// Getting this order wrong silently misplaces rotated and scaled text, which is
// how the previous engine corrupted mid-line redactions.

export const IDENTITY = Object.freeze([1, 0, 0, 1, 0, 0]);

/** Apply m1 first, then m2. */
export function mul(m1, m2) {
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

export function translate(tx, ty) { return [1, 0, 0, 1, tx, ty]; }
export function scale(sx, sy) { return [sx, 0, 0, sy, 0, 0]; }
export function rotateDeg(deg) {
  const r = (deg * Math.PI) / 180;
  const c = Math.cos(r), s = Math.sin(r);
  return [c, s, -s, c, 0, 0];
}

/** Transform a point. */
export function apply(m, [x, y]) {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}

/** Transform a direction vector (no translation). */
export function applyVector(m, [x, y]) {
  return [m[0] * x + m[2] * y, m[1] * x + m[3] * y];
}

/** Determinant of the linear part (sign = orientation flip). */
export function det(m) {
  return m[0] * m[3] - m[1] * m[2];
}

export function invert(m) {
  const d = det(m);
  if (!Number.isFinite(d) || Math.abs(d) < 1e-12) return null;
  const [a, b, c, dd, e, f] = m;
  return [
    dd / d, -b / d, -c / d, a / d,
    (c * f - dd * e) / d,
    (b * e - a * f) / d,
  ];
}

/** Axis-aligned bounding box of a list of points. */
export function bboxOfPoints(points) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const [x, y] of points) {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  if (!Number.isFinite(minX)) return { x: 0, y: 0, w: 0, h: 0 };
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
}

/** Rect {x,y,w,h} to its four corners. */
export function rectPoints(r) {
  return [[r.x, r.y], [r.x + r.w, r.y], [r.x + r.w, r.y + r.h], [r.x, r.y + r.h]];
}

export function rectFromPoints(points) {
  return bboxOfPoints(points);
}

/** Intersection of two rects, or null when they do not overlap. */
export function rectIntersect(a, b) {
  const x1 = Math.max(a.x, b.x);
  const y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.w, b.x + b.w);
  const y2 = Math.min(a.y + a.h, b.y + b.h);
  if (x2 < x1 || y2 < y1) return null;
  return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
}

export function unionRect(a, b) {
  if (!a) return b;
  if (!b) return a;
  const x1 = Math.min(a.x, b.x);
  const y1 = Math.min(a.y, b.y);
  const x2 = Math.max(a.x + a.w, b.x + b.w);
  const y2 = Math.max(a.y + a.h, b.y + b.h);
  return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
}

export function pointInRect(r, x, y) {
  return x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h;
}

export function rectContainsRect(outer, inner) {
  return inner.x >= outer.x && inner.y >= outer.y &&
    inner.x + inner.w <= outer.x + outer.w && inner.y + inner.h <= outer.y + outer.h;
}

/** Separating-axis test: convex polygons (arrays of [x,y]) overlap? */
export function polygonsIntersect(p, q) {
  for (const poly of [p, q]) {
    for (let i = 0; i < poly.length; i++) {
      const [x1, y1] = poly[i];
      const [x2, y2] = poly[(i + 1) % poly.length];
      const nx = -(y2 - y1), ny = x2 - x1;
      let pMin = Infinity, pMax = -Infinity, qMin = Infinity, qMax = -Infinity;
      for (const [x, y] of p) { const v = x * nx + y * ny; if (v < pMin) pMin = v; if (v > pMax) pMax = v; }
      for (const [x, y] of q) { const v = x * nx + y * ny; if (v < qMin) qMin = v; if (v > qMax) qMax = v; }
      if (pMax < qMin || qMax < pMin) return false;
    }
  }
  return true;
}

/** Does a glyph quad (4 points, any convex order) overlap an axis-aligned rect? */
export function quadIntersectsRect(quad, rect) {
  return polygonsIntersect(quad, rectPoints(rect));
}

/**
 * Text-space glyph quad given the text matrix Tm and CTM.
 * `w` is the glyph's visual width in unscaled text space units (already
 * multiplied by font size and horizontal scaling); `rise` is text rise.
 */
export function glyphQuad(tm, ctm, w, yMin, yMax, rise) {
  const corners = [
    [0, yMin + rise],
    [w, yMin + rise],
    [w, yMax + rise],
    [0, yMax + rise],
  ];
  const m = mul(tm, ctm);
  return corners.map((c) => apply(m, c));
}
