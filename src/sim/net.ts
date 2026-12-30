import { fillet, octilinear, polyline, Polyline, Pt } from './geometry';
import { idx, lotCells, regionOf } from './worldgen';
import { City, Line, MAP_SIZE, Segment, SimState, Station, STOCK, T, TrackKind, KMH, TRACK_SPEED, Train } from './types';

export interface Leg { seg: number; dir: 1 | -1; from: number; to: number; length: number; stop: boolean }
export interface Pattern { legs: Leg[]; terminusLeg: number; key: string }
export interface NetCache {
  geom: Map<number, Polyline>;
  stationById: Map<number, Station>;
  segById: Map<number, Segment>;
  lineById: Map<number, Line>;
  adj: Map<number, Segment[]>;
  patterns: Map<number, Pattern[]>; // by line id
  linesAt: Map<number, number[]>; // station -> line ids
  segLines: Map<number, number[]>; // segment -> line ids
  blocked: Set<number>; // cells under at-grade track and stations, where nothing may be built
}

export function segmentPath(a: Pt, b: Pt, waypoints: Pt[], flip: boolean): Pt[] {
  return fillet(octilinear([a, ...waypoints, b], flip), 1.4, 6);
}

export function findSegment(cache: NetCache, u: number, v: number): Segment | undefined {
  return cache.adj.get(u)?.find((s) => (s.a === u && s.b === v) || (s.a === v && s.b === u));
}

export function buildCache(s: Pick<SimState, 'stations' | 'segments' | 'lines'>): NetCache {
  const stationById = new Map(s.stations.map((x) => [x.id, x]));
  const segById = new Map(s.segments.map((x) => [x.id, x]));
  const lineById = new Map(s.lines.map((x) => [x.id, x]));
  const geom = new Map<number, Polyline>();
  const adj = new Map<number, Segment[]>();
  const blocked = new Set<number>();
  for (const st of s.stations) {
    adj.set(st.id, []);
    const x = Math.floor(st.x), y = Math.floor(st.y);
    if (st.level === 'surface' && x >= 0 && y >= 0 && x < MAP_SIZE && y < MAP_SIZE) blocked.add(idx(x, y));
  }
  for (const seg of s.segments) {
    const a = stationById.get(seg.a), b = stationById.get(seg.b);
    if (!a || !b) continue;
    const path = segmentPath(a, b, seg.waypoints, seg.flip);
    geom.set(seg.id, polyline(path));
    if (seg.kind === 'surface') for (const i of cellsAlong(path)) blocked.add(i);
    adj.get(seg.a)!.push(seg);
    adj.get(seg.b)!.push(seg);
  }
  const cache: NetCache = { geom, stationById, segById, lineById, adj, patterns: new Map(), linesAt: new Map(), segLines: new Map(), blocked };
  for (const line of s.lines) {
    const pats = linePatterns(cache, line);
    cache.patterns.set(line.id, pats);
    for (const n of new Set(line.stops)) {
      if (!cache.linesAt.has(n)) cache.linesAt.set(n, []);
      cache.linesAt.get(n)!.push(line.id);
    }
    if (pats.length) for (const leg of pats[0].legs) {
      if (!cache.segLines.has(leg.seg)) cache.segLines.set(leg.seg, []);
      const arr = cache.segLines.get(leg.seg)!;
      if (!arr.includes(line.id)) arr.push(line.id);
    }
  }
  return cache;
}

/**
 * Patterns are the cyclic leg sequences trains run. A linear line has one
 * round-trip pattern; a loop runs two (clockwise and anticlockwise).
 */
export function linePatterns(cache: NetCache, line: Line): Pattern[] {
  const n = line.stops;
  if (n.length < 2) return [];
  const mk = (seq: number[], closed: boolean, skip: Set<number>): Pattern | null => {
    const legs: Leg[] = [];
    const count = closed ? seq.length : seq.length - 1;
    for (let i = 0; i < count; i++) {
      const from = seq[i], to = seq[(i + 1) % seq.length];
      const seg = findSegment(cache, from, to);
      const g = seg && cache.geom.get(seg.id);
      if (!seg || !g) return null;
      const st = cache.stationById.get(to)!;
      legs.push({ seg: seg.id, dir: seg.a === from ? 1 : -1, from, to, length: Math.max(0.1, g.length), stop: st.kind === 'station' && !skip.has(to) });
    }
    return { legs, terminusLeg: legs.length - 1, key: '' };
  };
  const out: Pattern[] = [];
  // all-stops patterns first; with skips, express copies follow so trains alternate between them
  const variants = line.skip.length ? [new Set<number>(), new Set(line.skip)] : [new Set<number>()];
  for (const skip of variants) {
    if (line.loop && n.length >= 3) {
      const a = mk(n, true, skip), b = mk([n[0], ...n.slice(1).reverse()], true, skip);
      if (a) out.push(a);
      if (b) out.push(b);
    } else {
      const a = mk([...n, ...n.slice(0, -1).reverse()], false, skip);
      if (a) {
        // termini always stop
        a.legs[n.length - 2].stop = true;
        a.legs[a.legs.length - 1].stop = true;
        out.push(a);
      }
    }
  }
  out.forEach((p, i) => (p.key = `${line.id}.${i}:${p.legs.map((l) => l.seg + (l.dir > 0 ? '+' : '-')).join(',')}`));
  return out;
}

export const occKey = (lineId: number, pattern: number, leg: number) => `${lineId}.${pattern}.${leg}`;

/** Estimated running time (s) for a leg at the given stock speed. */
export function legTime(cache: NetCache, leg: Leg, line: Line, fromStop = true): number {
  const seg = cache.segById.get(leg.seg)!;
  const spec = STOCK[line.stock];
  const v = Math.min(spec.vmax, TRACK_SPEED[seg.tier]) * KMH;
  const a = spec.accel / 100;
  // cruise, plus half the accel/brake loss for each end the train stops at (express runs through)
  const ends = (fromStop ? 1 : 0) + (leg.stop ? 1 : 0);
  if (ends === 2 && leg.length < (v * v) / a) return 2 * Math.sqrt(leg.length / a);
  return leg.length / v + (ends * v) / (2 * a);
}

export function patternCycle(cache: NetCache, line: Line, p: Pattern): number {
  let t = 0;
  p.legs.forEach((leg, i) => (t += legTime(cache, leg, line, p.legs[(i - 1 + p.legs.length) % p.legs.length].stop) + (leg.stop ? 35 : 0)));
  return t + 60; // terminus turnaround
}

// ---------------------------------------------------------------- costs

export const STATION_COST: Record<TrackKind, number> = { surface: 2e6, elevated: 4e6, tunnel: 8e6 };
export const TRACK_COST: Record<TrackKind, number> = { surface: 0.3e6, elevated: 0.8e6, tunnel: 1.8e6 };
export const COMPENSATION_PER_FLOOR = 30e3;

export interface Estimate { cost: number; length: number; demolish: number[]; bridgeCells: number; errors: string[]; warnings: string[] }

export function cellsAlong(pts: Pt[]): number[] {
  const cells = new Set<number>();
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i];
    const steps = Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) * 3) + 1;
    for (let k = 0; k <= steps; k++) {
      const x = Math.floor(a.x + ((b.x - a.x) * k) / steps), y = Math.floor(a.y + ((b.y - a.y) * k) / steps);
      if (x >= 0 && y >= 0 && x < MAP_SIZE && y < MAP_SIZE) cells.add(idx(x, y));
    }
  }
  return [...cells];
}

export function estimateTrack(city: City, path: Pt[], kind: TrackKind, unlocks: string[], ignoreLocks = false): Estimate {
  const pl = polyline(path);
  const cells = cellsAlong(path);
  const errors: string[] = [], warnings: string[] = [];
  let bridgeCells = 0, comp = 0;
  const razed = new Set<number>();
  let locked = false;
  for (const i of cells) {
    const x = i % MAP_SIZE, y = Math.floor(i / MAP_SIZE);
    if (!city.regionUnlocked[regionOf(x, y)]) locked = true;
    if (city.terrain[i] === T.WATER) bridgeCells++;
    if (kind === 'surface' && city.floors[i] > 0) for (const j of lotCells(city, i)) razed.add(j);
  }
  const demolish = [...razed];
  for (const j of demolish) comp += city.floors[j] * COMPENSATION_PER_FLOOR;
  if (locked && !ignoreLocks) errors.push('Route enters a locked region');
  if (kind !== 'surface' && !unlocks.includes(kind) && !ignoreLocks) errors.push(`${kind === 'tunnel' ? 'Tunnels' : 'Elevated track'} not unlocked yet`);
  if (pl.length < 1) errors.push('Track too short');
  const waterFactor = kind === 'tunnel' ? 1.4 : 2.2;
  const perCell = TRACK_COST[kind];
  const waterShare = cells.length ? bridgeCells / cells.length : 0;
  const cost = Math.round(pl.length * perCell * (1 + waterShare * (waterFactor - 1)) + comp);
  if (demolish.length) warnings.push(`Demolishes ${demolish.length} building${demolish.length > 1 ? 's' : ''}`);
  if (bridgeCells && kind !== 'tunnel') warnings.push('Includes a bridge');
  return { cost, length: pl.length, demolish, bridgeCells, errors, warnings };
}

export function estimateStation(city: City, x: number, y: number, level: TrackKind, unlocks: string[], ignoreLocks = false): Estimate {
  const errors: string[] = [], warnings: string[] = [];
  const cx = Math.floor(x), cy = Math.floor(y);
  if (cx < 1 || cy < 1 || cx >= MAP_SIZE - 1 || cy >= MAP_SIZE - 1) errors.push('Outside the map');
  const i = idx(Math.max(0, Math.min(MAP_SIZE - 1, cx)), Math.max(0, Math.min(MAP_SIZE - 1, cy)));
  if (!ignoreLocks && !city.regionUnlocked[regionOf(cx, cy)]) errors.push('Region is locked');
  if (city.terrain[i] === T.WATER && level !== 'elevated') errors.push('Cannot build on water (try elevated)');
  if (level !== 'surface' && !unlocks.includes(level) && !ignoreLocks) errors.push(`${level === 'tunnel' ? 'Underground' : 'Elevated'} stations not unlocked yet`);
  let cost = STATION_COST[level];
  const demolish: number[] = [];
  if (level !== 'tunnel' && city.floors[i] > 0) { // elevated stations stand on the ground too
    for (const j of lotCells(city, i)) { demolish.push(j); cost += city.floors[j] * COMPENSATION_PER_FLOOR; }
    warnings.push('Demolishes a building');
  }
  return { cost, length: 0, demolish, bridgeCells: 0, errors, warnings };
}

export const STATION_UPGRADES = {
  platformLen: { name: 'Platform length', max: 2, cost: [0, 4e6, 7e6], label: (v: number) => `${[4, 6, 8][v]} cars` },
  platforms: { name: 'Platform faces', max: 2, cost: [0, 5e6, 9e6], label: (v: number) => `${[2, 4, 6][v]} platforms` },
  entrances: { name: 'Entrances', max: 2, cost: [0, 1.5e6, 3e6], label: (v: number) => `${v + 1} entrance${v ? 's' : ''}` },
  interchange: { name: 'Interchange', max: 2, cost: [0, 2e6, 4e6], label: (v: number) => ['Basic', 'Linked concourse', 'Cross-platform'][v] },
  retail: { name: 'Retail', max: 3, cost: [0, 0.4e6, 2.5e6, 8e6], label: (v: number) => ['None', 'Leased kiosks', 'Station store', 'Mall above'][v] },
} as const;
export const RETAIL_DESC = ['', 'Lease station space for small retail uses', 'Build a store in the station for more income', 'Build a mall on top of the station to boost your income'];
/** Share of boarding riders who buy something, by retail level, and what they spend. */
export const RETAIL_SHARE = [0, 0.05, 0.15, 0.3];
export const RETAIL_SPEND = 6;
export const ACCESSIBLE_COST = 1.2e6;
export const DEPOT_COST = 9e6;
export const SEGMENT_UPGRADE_COST = { tier: [0, 0.35e6, 0.8e6], signal: [0, 0.25e6, 0.6e6] }; // per cell
export const TRAIN_UPGRADE_COST = [0.25e6, 0.5e6, 0.9e6]; // per car, for level 1/2/3
/** Cost per car of the next level; driverless conversion is far dearer. */
export const trainUpgradeCost = (key: string, lvl: number) => TRAIN_UPGRADE_COST[lvl] * (key === 'automation' ? 3 : 1);

/** Upgrades every train in the fleet has (a new train joins with these), and their price for one train. */
export function fleetUpgrades(fleet: Pick<Train, 'up'>[], cars: number) {
  const up = { speed: 0, accel: 0, doors: 0, comfort: 0, reliability: 0, efficiency: 0, automation: 0 } as Train['up'];
  let cost = 0;
  if (fleet.length) for (const k of Object.keys(up) as (keyof Train['up'])[]) {
    up[k] = Math.min(...fleet.map((t) => t.up[k]));
    for (let l = 0; l < up[k]; l++) cost += trainUpgradeCost(k, l) * cars;
  }
  return { up, cost };
}

/** Driverless trains need CBTC (moving block) on every section of their line. */
export function lineHasCBTC(cache: NetCache, line: Line): boolean {
  for (let i = 1; i < line.stops.length + (line.loop ? 1 : 0); i++) {
    if ((findSegment(cache, line.stops[i - 1], line.stops[i % line.stops.length])?.signal ?? 0) < 2) return false;
  }
  return true;
}
export const REGION_COST = (unlockedCount: number) => 6e6 + (unlockedCount - 4) * 4e6;
export const REGION_POP = (unlockedCount: number) => 30000 + (unlockedCount - 4) * 25000;
