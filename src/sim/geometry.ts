export interface Pt { x: number; y: number }

export const dist = (a: Pt, b: Pt) => Math.hypot(a.x - b.x, a.y - b.y);

/**
 * Octilinear (0/45/90 degree) route through control points. Each hop uses one
 * straight and one diagonal run; `flip` chooses which comes first.
 */
export function octilinear(points: Pt[], flip = false): Pt[] {
  const out: Pt[] = [points[0]];
  for (let i = 1; i < points.length; i++) {
    const p = points[i - 1], q = points[i];
    const dx = q.x - p.x, dy = q.y - p.y;
    const ax = Math.abs(dx), ay = Math.abs(dy);
    const d = Math.min(ax, ay);
    const diag = { x: Math.sign(dx) * d, y: Math.sign(dy) * d };
    let corner: Pt;
    if (!flip) corner = { x: p.x + diag.x, y: p.y + diag.y }; // diagonal first
    else corner = { x: q.x - diag.x, y: q.y - diag.y }; // straight first
    if (dist(corner, p) > 1e-6 && dist(corner, q) > 1e-6) out.push(corner);
    out.push(q);
  }
  return dedupe(out);
}

function dedupe(pts: Pt[]): Pt[] {
  const out: Pt[] = [];
  for (const p of pts) {
    if (!out.length || dist(out[out.length - 1], p) > 1e-6) out.push(p);
  }
  // drop collinear interior points
  const res: Pt[] = [];
  for (let i = 0; i < out.length; i++) {
    if (i > 0 && i < out.length - 1) {
      const a = out[i - 1], b = out[i], c = out[i + 1];
      const cross = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
      const dot = (b.x - a.x) * (c.x - b.x) + (b.y - a.y) * (c.y - b.y);
      if (Math.abs(cross) < 1e-6 && dot > 0) continue;
    }
    res.push(out[i]);
  }
  return res;
}

/** Round every corner with a quadratic curve of up to `radius`. */
export function fillet(pts: Pt[], radius = 1.2, steps = 6): Pt[] {
  if (pts.length < 3) return pts.slice();
  const out: Pt[] = [pts[0]];
  for (let i = 1; i < pts.length - 1; i++) {
    const a = pts[i - 1], b = pts[i], c = pts[i + 1];
    const l1 = dist(a, b), l2 = dist(b, c);
    // half of each neighbouring run so adjacent fillets never overlap
    const r = Math.min(radius, l1 / 2, l2 / 2);
    const p0 = { x: b.x + ((a.x - b.x) / l1) * r, y: b.y + ((a.y - b.y) / l1) * r };
    const p2 = { x: b.x + ((c.x - b.x) / l2) * r, y: b.y + ((c.y - b.y) / l2) * r };
    for (let s = 0; s <= steps; s++) {
      const t = s / steps, u = 1 - t;
      out.push({ x: u * u * p0.x + 2 * u * t * b.x + t * t * p2.x, y: u * u * p0.y + 2 * u * t * b.y + t * t * p2.y });
    }
  }
  out.push(pts[pts.length - 1]);
  return out;
}

export interface Polyline { pts: Pt[]; cum: number[]; length: number }

export function polyline(pts: Pt[]): Polyline {
  const cum = [0];
  for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + dist(pts[i - 1], pts[i]));
  return { pts, cum, length: cum[cum.length - 1] };
}

/** Point and heading at distance s along the polyline. */
export function sampleAt(pl: Polyline, s: number): { x: number; y: number; angle: number } {
  const { pts, cum } = pl;
  if (pts.length === 1) return { x: pts[0].x, y: pts[0].y, angle: 0 };
  s = Math.max(0, Math.min(pl.length, s));
  let lo = 0, hi = cum.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (cum[mid] <= s) lo = mid; else hi = mid;
  }
  const a = pts[lo], b = pts[hi];
  const segLen = cum[hi] - cum[lo] || 1;
  const t = (s - cum[lo]) / segLen;
  return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, angle: Math.atan2(b.y - a.y, b.x - a.x) };
}

export function pointSegDist(p: Pt, a: Pt, b: Pt): number {
  const dx = b.x - a.x, dy = b.y - a.y;
  const l2 = dx * dx + dy * dy;
  const t = l2 ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / l2)) : 0;
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

export function distToPolyline(p: Pt, pts: Pt[]): number {
  let best = Infinity;
  for (let i = 1; i < pts.length; i++) best = Math.min(best, pointSegDist(p, pts[i - 1], pts[i]));
  return best;
}

/** Offset a polyline sideways by d (positive = right of travel direction in y-down coords). */
export function offsetPolyline(pts: Pt[], d: number): Pt[] {
  if (d === 0 || pts.length < 2) return pts;
  const out: Pt[] = [];
  for (let i = 0; i < pts.length; i++) {
    const prev = pts[Math.max(0, i - 1)], next = pts[Math.min(pts.length - 1, i + 1)];
    let nx = -(next.y - prev.y), ny = next.x - prev.x;
    const l = Math.hypot(nx, ny) || 1;
    nx /= l; ny /= l;
    // miter correction at corners, capped
    let scale = 1;
    if (i > 0 && i < pts.length - 1) {
      const ax = pts[i].x - prev.x, ay = pts[i].y - prev.y;
      const al = Math.hypot(ax, ay) || 1;
      const n1x = -ay / al, n1y = ax / al;
      scale = 1 / Math.max(0.5, n1x * nx + n1y * ny);
    }
    out.push({ x: pts[i].x - nx * d * scale, y: pts[i].y - ny * d * scale });
  }
  return out;
}

/** Nearest point on the polyline to p, with its distance along the line (s) and away from it (d). */
export function projectOnPolyline(pl: Polyline, p: Pt): { x: number; y: number; s: number; d: number } {
  let best = { x: pl.pts[0].x, y: pl.pts[0].y, s: 0, d: Infinity };
  for (let i = 1; i < pl.pts.length; i++) {
    const a = pl.pts[i - 1], b = pl.pts[i];
    const len = pl.cum[i] - pl.cum[i - 1];
    const t = len > 0 ? Math.max(0, Math.min(1, ((p.x - a.x) * (b.x - a.x) + (p.y - a.y) * (b.y - a.y)) / (len * len))) : 0;
    const x = a.x + (b.x - a.x) * t, y = a.y + (b.y - a.y) * t;
    const d = Math.hypot(p.x - x, p.y - y);
    if (d < best.d) best = { x, y, s: pl.cum[i - 1] + len * t, d };
  }
  return best;
}
