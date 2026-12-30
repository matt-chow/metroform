import * as THREE from 'three';
import { offsetPolyline, polyline, sampleAt, type Polyline, type Pt } from '../sim/geometry';
import type { NetCache } from '../sim/net';
import type { JourneyLeg } from '../sim/routing';
import { MAP_SIZE, T, WALK_RADIUS, type City, type Segment, type Station, type TrackKind } from '../sim/types';
import type { NetView } from '../game/protocol';
import { PAL } from './palette';

export const LEVEL_Y: Record<TrackKind, number> = { surface: 0.05, elevated: 0.62, tunnel: 0.03 };
export const LINE_W = 0.24;
export const LINE_GAP = 0.3;

/** Triangle-strip ribbon along a polyline, in the XZ plane at height y. */
export function ribbonGeometry(pts: Pt[], width: number, y: number, offset = 0): THREE.BufferGeometry {
  const L = offsetPolyline(pts, offset - width / 2), R = offsetPolyline(pts, offset + width / 2);
  const pos = new Float32Array(pts.length * 6);
  for (let i = 0; i < pts.length; i++) {
    pos.set([L[i].x, y, L[i].y, R[i].x, y, R[i].y], i * 6);
  }
  const idx: number[] = [];
  for (let i = 0; i < pts.length - 1; i++) { const a = i * 2; idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2); }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setIndex(idx);
  return g;
}

/** Sub-polylines where `pred` holds, sampled every `step` cells. */
export function piecesWhere(pl: Polyline, pred: (p: Pt) => boolean, step = 0.25): Pt[][] {
  const out: Pt[][] = [];
  let cur: Pt[] = [];
  for (let s = 0; s <= pl.length + 1e-6; s += step) {
    const p = sampleAt(pl, Math.min(s, pl.length));
    if (pred(p)) cur.push(p);
    else if (cur.length) { if (cur.length > 1) out.push(cur); cur = []; }
  }
  if (cur.length > 1) out.push(cur);
  return out;
}

export function dashes(pl: Polyline, dash: number, gap: number): Pt[][] {
  const out: Pt[][] = [];
  for (let s = 0; s < pl.length; s += dash + gap) {
    const pts: Pt[] = [];
    for (let t = s; t <= Math.min(pl.length, s + dash); t += 0.2) pts.push(sampleAt(pl, t));
    pts.push(sampleAt(pl, Math.min(pl.length, s + dash)));
    if (pts.length > 1) out.push(pts);
  }
  return out;
}

const matCache = new Map<string, THREE.MeshBasicMaterial>();
function basic(color: string, opts: { depthTest?: boolean; opacity?: number } = {}) {
  const key = `${color}|${opts.depthTest ?? true}|${opts.opacity ?? 1}`;
  let m = matCache.get(key);
  if (!m) {
    m = new THREE.MeshBasicMaterial({ color, depthTest: opts.depthTest ?? true, depthWrite: false, transparent: (opts.opacity ?? 1) < 1 || opts.depthTest === false, opacity: opts.opacity ?? 1, side: THREE.DoubleSide });
    matCache.set(key, m);
  }
  return m;
}

function disc(r: number, color: string, x: number, y: number, z: number, order: number, opacity = 1) {
  const m = new THREE.Mesh(new THREE.CircleGeometry(r, 28), basic(color, { depthTest: false, opacity }));
  m.rotation.x = -Math.PI / 2;
  m.position.set(x, y, z);
  m.renderOrder = order;
  return m;
}

/** Walking catchment: a soft fill with a crisp edge. */
function coverage(r: number, x: number, y: number, z: number, strong: boolean) {
  const g = new THREE.Group();
  g.add(disc(r, '#8fd6cf', x, y, z, 2, strong ? 0.16 : 0.07));
  const ring = new THREE.Mesh(new THREE.RingGeometry(r - (strong ? 0.12 : 0.07), r, 64), basic('#8fd6cf', { depthTest: false, opacity: strong ? 0.85 : 0.4 }));
  ring.rotation.x = -Math.PI / 2;
  ring.position.set(x, y, z);
  ring.renderOrder = 2;
  g.add(ring);
  return g;
}

function pill(len: number, r: number, color: string, opacity = 1) {
  const s = new THREE.Shape();
  const hl = len / 2;
  s.absarc(-hl, 0, r, Math.PI / 2, (3 * Math.PI) / 2, false);
  s.absarc(hl, 0, r, (3 * Math.PI) / 2, Math.PI / 2, false);
  const m = new THREE.Mesh(new THREE.ShapeGeometry(s, 16), basic(color, { depthTest: false, opacity }));
  return m;
}

export interface NetStyle {
  /** Overrides the colour of a line on a segment (overlays). */
  colorFor?: (segId: number, lineId: number) => string | null;
  highlightLine?: number | null;
  selectedStation?: number | null;
  selectedSegment?: number | null;
  selectedTrain?: number | null;
  /** A rider's route to pick out: everything else is dimmed. */
  journey?: JourneyLeg[] | null;
  waiting?: Record<number, number>;
  capacity?: (st: Station) => number;
  /** Draw every station's walking catchment (coverage overlay). */
  showCoverage?: boolean;
}

export interface Blueprint {
  color: string;
  kind: TrackKind;
  paths: { pts: Pt[]; ok: boolean }[];
  ghosts: { x: number; y: number; ok: boolean; junction?: boolean; radius?: number }[];
}

/** Track, line ribbons and station symbols. */
export class NetworkLayer {
  group = new THREE.Group();
  preview = new THREE.Group();
  private offsets = new Map<string, number>();
  private stationAngle = new Map<number, number>();

  constructor() {
    this.group.add(this.preview);
  }

  lineOffset(segId: number, lineId: number) { return this.offsets.get(`${segId}:${lineId}`) ?? 0; }

  private clear(g: THREE.Group) {
    for (const c of [...g.children]) {
      if (c === this.preview) continue;
      g.remove(c);
      c.traverse((o) => { if (o instanceof THREE.Mesh || o instanceof THREE.InstancedMesh) o.geometry.dispose(); });
    }
  }

  build(net: Pick<NetView, 'stations' | 'segments' | 'lines'>, cache: NetCache, city: City | null, style: NetStyle = {}) {
    this.clear(this.group);
    this.offsets.clear();
    const lineColor = new Map(net.lines.map((l) => [l.id, l.color]));
    const trip = style.journey ? new Set(style.journey.flatMap((l) => l.segs.map((sg) => `${sg}:${l.lineId}`))) : null;
    const tripSegs = new Set(style.journey?.flatMap((l) => l.segs));
    const tripStops = new Set(style.journey?.flatMap((l) => [l.from, l.to]));
    const pillarPts: Pt[] = [];
    const isWater = (p: Pt) => {
      if (!city) return false;
      const x = Math.floor(p.x), y = Math.floor(p.y);
      return x >= 0 && y >= 0 && x < MAP_SIZE && y < MAP_SIZE && city.terrain[y * MAP_SIZE + x] === T.WATER;
    };

    for (const seg of net.segments) {
      const pl = cache.geom.get(seg.id);
      if (!pl) continue;
      const lines = (cache.segLines.get(seg.id) ?? []).slice().sort((a, b) => a - b);
      const k = lines.length;
      const bedW = Math.max(0.5, k * LINE_GAP + 0.22);
      const y = LEVEL_Y[seg.kind];
      const sel = style.selectedSegment === seg.id;
      if (seg.kind === 'tunnel') {
        for (const d of dashes(pl, 0.5, 0.35)) this.add(ribbonGeometry(d, bedW, y, 0), basic('#262c36', { opacity: 0.45 }), 3);
      } else {
        this.add(ribbonGeometry(pl.pts, bedW, y - 0.01, 0), basic(seg.kind === 'elevated' ? PAL.trackElevated : PAL.track, { opacity: seg.kind === 'elevated' ? 1 : 0.45 }), 3, seg.kind === 'elevated');
        if (seg.kind === 'surface') for (const piece of piecesWhere(pl, isWater)) this.add(ribbonGeometry(piece, bedW + 0.16, y - 0.005, 0), basic('#56606f'), 4);
        if (seg.kind === 'elevated') for (let s = 0.8; s < pl.length - 0.5; s += 1.6) pillarPts.push(sampleAt(pl, s));
      }
      if (sel || tripSegs.has(seg.id)) this.add(ribbonGeometry(pl.pts, bedW + 0.3, y + 0.01, 0), basic('#ffd28a', { depthTest: false, opacity: 0.35 }), 9);
      // tier / signalling hint: thin centre stripe
      if (seg.tier > 0 && k === 0) this.add(ribbonGeometry(pl.pts, 0.06, y + 0.005, 0), basic(seg.tier === 2 ? '#a7c8ff' : '#7f8a9a'), 4);
      lines.forEach((lid, i) => {
        const off = (i - (k - 1) / 2) * LINE_GAP;
        this.offsets.set(`${seg.id}:${lid}`, off);
        const dim = (style.highlightLine != null && style.highlightLine !== lid) || (trip !== null && !trip.has(`${seg.id}:${lid}`));
        const color = style.colorFor?.(seg.id, lid) ?? lineColor.get(lid) ?? '#ffffff';
        const op = dim ? 0.18 : seg.kind === 'tunnel' ? 0.8 : 1;
        this.add(ribbonGeometry(pl.pts, LINE_W, y + 0.02, off), basic(color, { depthTest: false, opacity: op }), 10);
      });
    }

    if (pillarPts.length) {
      const pg = new THREE.BoxGeometry(0.16, 1, 0.16);
      const pm = new THREE.MeshStandardMaterial({ color: '#59606c', roughness: 0.9 });
      const im = new THREE.InstancedMesh(pg, pm, pillarPts.length);
      const m = new THREE.Matrix4();
      pillarPts.forEach((p, i) => im.setMatrixAt(i, m.compose(new THREE.Vector3(p.x, LEVEL_Y.elevated / 2 - 0.02, p.y), new THREE.Quaternion(), new THREE.Vector3(1, LEVEL_Y.elevated, 1))));
      im.castShadow = true;
      this.group.add(im);
    }

    // stations
    for (const st of net.stations) {
      const segs = cache.adj.get(st.id) ?? [];
      const y = LEVEL_Y[st.level] + 0.05;
      if (st.kind === 'junction') {
        this.group.add(disc(0.2, '#8d96a5', st.x, y, st.y, 19));
        this.group.add(disc(0.13, '#1a1f27', st.x, y, st.y, 20));
        if (style.selectedStation === st.id) this.group.add(disc(0.42, '#ffd28a', st.x, y, st.y, 18, 0.45));
        continue;
      }
      // width spans the busiest adjacent segment; orient across it
      let k = 1, ang = 0;
      for (const sg of segs) {
        const n = cache.segLines.get(sg.id)?.length ?? 0;
        const pl = cache.geom.get(sg.id);
        if (n >= k && pl) {
          k = Math.max(k, n);
          const p = sg.a === st.id ? sampleAt(pl, 0.01) : sampleAt(pl, pl.length - 0.01);
          ang = p.angle;
        }
      }
      this.stationAngle.set(st.id, ang);
      const len = (k - 1) * LINE_GAP;
      const lines = cache.linesAt.get(st.id) ?? [];
      const closed = st.closedUntil > 0;
      const g = new THREE.Group();
      g.position.set(st.x, y, st.y);
      g.rotation.x = -Math.PI / 2;
      const inner = new THREE.Group();
      inner.rotation.z = -(ang + Math.PI / 2);
      g.add(inner);
      const sel = style.selectedStation === st.id;
      const wait = style.waiting?.[st.id] ?? 0;
      const cap = style.capacity?.(st) ?? 1000;
      if (wait > cap * 0.35) {
        const f = Math.min(1, wait / cap);
        const halo = pill(len, 0.5 + 0.45 * f, f > 0.8 ? '#ff7b6b' : '#ffc46b', 0.18 + 0.25 * f);
        halo.renderOrder = 17;
        inner.add(halo);
      }
      if (sel || tripStops.has(st.id)) { const h = pill(len, 0.62, '#ffd28a', 0.5); h.renderOrder = 18; inner.add(h); }
      if (sel || style.showCoverage) this.group.add(coverage(WALK_RADIUS[st.up.entrances], st.x, y - 0.03, st.y, sel));
      const ring = pill(len, lines.length > 1 ? 0.36 : 0.32, PAL.stationRing);
      ring.renderOrder = 20;
      const fill = pill(len, lines.length > 1 ? 0.25 : 0.21, closed ? '#6b717c' : st.level === 'tunnel' ? '#dfe6f2' : PAL.stationFill);
      fill.renderOrder = 21;
      inner.add(ring, fill);
      if (st.up.depot) {
        const d = new THREE.Mesh(new THREE.PlaneGeometry(0.22, 0.22), basic('#9fb3c8', { depthTest: false }));
        d.position.set(len / 2 + 0.42, 0, 0);
        d.renderOrder = 21;
        inner.add(d);
      }
      if (!lines.length) { const dot = disc(0.08, '#11151b', 0, 0, 0, 22); dot.rotation.x = 0; inner.add(dot); }
      this.group.add(g);
    }
  }

  private add(geo: THREE.BufferGeometry, mat: THREE.Material, order: number, shadow = false) {
    const m = new THREE.Mesh(geo, mat);
    m.renderOrder = order;
    m.receiveShadow = false;
    m.castShadow = shadow;
    this.group.add(m);
    return m;
  }

  drawPreview(bp: Blueprint | null) {
    for (const c of [...this.preview.children]) { this.preview.remove(c); if (c instanceof THREE.Mesh) c.geometry.dispose(); }
    if (!bp) return;
    const y = LEVEL_Y[bp.kind] + 0.04;
    for (const p of bp.paths) {
      if (p.pts.length < 2) continue;
      for (const d of dashes(polyline(p.pts), 0.45, 0.25)) {
        const m = new THREE.Mesh(ribbonGeometry(d, LINE_W, y, 0), basic(p.ok ? bp.color : '#ff6b6b', { depthTest: false, opacity: 0.85 }));
        m.renderOrder = 25;
        this.preview.add(m);
      }
    }
    for (const g of bp.ghosts) {
      const r = g.junction ? 0.2 : 0.32;
      if (g.radius) this.preview.add(coverage(g.radius, g.x, y, g.y, true));
      this.preview.add(disc(r, g.ok ? '#11151b' : '#5a1f1f', g.x, y + 0.02, g.y, 26, 0.9));
      this.preview.add(disc(r * 0.66, g.ok ? '#f4f1ea' : '#ff6b6b', g.x, y + 0.02, g.y, 27, 0.75));
    }
  }
}

export function segmentLevel(segs: Map<number, Segment>, id: number): TrackKind {
  return segs.get(id)?.kind ?? 'surface';
}
