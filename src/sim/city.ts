import { NetCache } from './net';
import { Rng } from './rng';
import { centrality, FIXED, idx, regionOf, sprout } from './worldgen';
import { BASE_ZONE, City, MAP_SIZE, SimState, T, WALK_RADIUS, Z } from './types';

/** People per floor by building type (residents for RES, jobs/visitors otherwise; MIX: its shop floor). 2x2 buildings count per cell. */
export const PER_FLOOR = [0, 120, 90, 180, 75, 150, 60, 110, 160, 50, 110, 90, 250, 100];

/** [residents, jobs] on a lot. Mixed use has shops on the ground floor and homes above. */
export function lotPeople(b: number, f: number): [number, number] {
  if (b === Z.RES) return [f * PER_FLOOR[Z.RES], 0];
  if (b === Z.MIX) return [(f - 1) * PER_FLOOR[Z.RES], f ? PER_FLOOR[Z.MIX] : 0];
  return [0, f * PER_FLOOR[b]];
}

export interface Catchment {
  res: number;
  jobs: number[]; // by zone id
  cells: number;
}

export interface CityDerived {
  access: Float32Array; // 0..1
  covered: Uint8Array; // 1 if within walking distance of an open station
  catchment: Map<number, Catchment>;
  population: number;
  jobs: number;
  coveredPop: number;
}

export function totals(city: City) {
  let pop = 0, jobs = 0;
  for (let i = 0; i < city.floors.length; i++) {
    if (!city.floors[i]) continue;
    const [r, j] = lotPeople(city.btype[i], city.floors[i]);
    pop += r; jobs += j;
  }
  return { pop, jobs };
}

/** Accessibility and walking catchments, recomputed when the network or city changes. */
export function deriveCity(s: SimState, cache: NetCache): CityDerived {
  const city = s.city;
  const N = MAP_SIZE;
  const access = new Float32Array(N * N);
  const covered = new Uint8Array(N * N);
  const owner = new Int32Array(N * N).fill(-1);
  const ownerD = new Float32Array(N * N).fill(Infinity);
  const catchment = new Map<number, Catchment>();
  const reachCount = new Map<number, number>();
  // connectivity: stations reachable on served lines
  for (const st of s.stations) {
    const lines = cache.linesAt.get(st.id) ?? [];
    const reach = new Set<number>();
    for (const l of lines) for (const n of cache.lineById.get(l)?.stops ?? []) reach.add(n);
    reachCount.set(st.id, lines.length ? reach.size + lines.length * 3 : 0);
  }
  for (const st of s.stations) {
    if (st.kind !== 'station') continue;
    catchment.set(st.id, { res: 0, jobs: [0, 0, 0, 0, 0, 0, 0], cells: 0 });
    if (st.closedUntil > s.time) continue;
    const R = WALK_RADIUS[st.up.entrances];
    const served = (reachCount.get(st.id) ?? 0) > 0;
    const conn = served ? 0.45 + 0.55 * Math.min(1, (reachCount.get(st.id) ?? 0) / 30) : 0.15;
    const AR = R * 2;
    for (let y = Math.max(0, Math.floor(st.y - AR)); y <= Math.min(N - 1, st.y + AR); y++) {
      for (let x = Math.max(0, Math.floor(st.x - AR)); x <= Math.min(N - 1, st.x + AR); x++) {
        const d = Math.hypot(x + 0.5 - st.x, y + 0.5 - st.y);
        if (d > AR) continue;
        const i = idx(x, y);
        const a = conn * (d < R ? 1 - 0.3 * (d / R) : 0.7 * (1 - (d - R) / R));
        if (a > access[i]) access[i] = a;
        if (served && d <= R && d < ownerD[i]) { ownerD[i] = d; owner[i] = st.id; }
      }
    }
  }
  let population = 0, jobs = 0, coveredPop = 0;
  for (let i = 0; i < N * N; i++) {
    const b = city.btype[i];
    const [res, jb] = lotPeople(b, city.floors[i]);
    population += res; jobs += jb;
    if (owner[i] >= 0) {
      covered[i] = 1;
      const c = catchment.get(owner[i]);
      if (c) {
        c.cells++;
        c.res += res; coveredPop += res;
        if (jb) c.jobs[BASE_ZONE[b]] += jb;
      }
    }
  }
  return { access, covered, catchment, population, jobs, coveredPop };
}

/** Floors a lot can support given zoning, centrality and transit access. */
export function floorCap(city: City, i: number, zone: number, access: number): number {
  const central = centrality(city, i);
  const v = city.variant[i] / 255;
  switch (zone) {
    case Z.RES: return Math.round(2 + 4 * v + 18 * access + 22 * central * central + 8 * central);
    case Z.COM: return Math.min(6, Math.round(2 + 3 * v + 12 * access + 14 * central)); // shops and malls stay low-rise
    case Z.MIX: return Math.min(8, Math.round(2 + 3 * v + 6 * access + 4 * central));
    case Z.OFF: return Math.round(4 + 10 * v + 24 * access + 40 * central * central + 16 * central);
    case Z.IND: return Math.round(1 + 2 * v + 2 * access);
    case Z.UNI: return Math.round(4 + 4 * v + 4 * access);
    case Z.ENT: return Math.round(3 + 3 * v + 8 * access + 6 * central);
  }
  return 0;
}

/**
 * Organic growth for one game hour: lots sprout near existing development,
 * buildings densify toward a cap that rises with transit access, and old low-rise
 * lots near good stations redevelop. Returns the changed cell indices.
 */
export function growHour(s: SimState, r: Rng, derived: CityDerived, blocked: Set<number>, samples = 700): number[] {
  const city = s.city;
  const N = MAP_SIZE;
  const day = Math.floor(s.time / 86400);
  const changed: number[] = [];
  const ratio = derived.jobs / Math.max(1, derived.population * 0.6);
  const resBal = Math.max(0.35, Math.min(2.2, ratio));
  const jobBal = Math.max(0.35, Math.min(2.2, 1 / ratio));
  const modeBoost = s.mode === 'zen' ? 1.3 : 1;
  for (let k = 0; k < samples; k++) {
    const x = Math.floor(r.next() * N), y = Math.floor(r.next() * N);
    const i = idx(x, y);
    const zone = city.zone[i];
    if (!zone || city.terrain[i] !== T.LAND || blocked.has(i)) continue;
    const a = derived.access[i];
    const unlocked = city.regionUnlocked[regionOf(x, y)];
    const satellite = city.districts[city.district[i]]?.satellite;
    const regionMult = unlocked ? 1 : satellite ? 0.5 : 0.06;
    const bal = zone === Z.RES ? resBal : jobBal;
    const b = city.btype[i];
    if (!b) {
      let nb = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const xx = x + dx, yy = y + dy;
        if ((dx || dy) && xx >= 0 && yy >= 0 && xx < N && yy < N && city.floors[idx(xx, yy)]) nb++;
      }
      const p = 0.05 * (nb ? 0.25 + nb / 4 : 0.004) * (1 + 3 * a) * bal * regionMult * modeBoost;
      if (r.next() < p) changed.push(...sprout(city, x, y, centrality(city, i), r, day, blocked));
      continue;
    }
    if (FIXED.has(b)) continue; // civic buildings, malls, stadiums and towers keep their size
    const cap = Math.min(96, floorCap(city, i, b, a));
    const f = city.floors[i];
    if (f < cap) {
      if (r.next() < 0.035 * (1 + 2.5 * a) * bal * regionMult * modeBoost) {
        city.floors[i] = Math.min(cap, f + 1 + (r.next() < a * 0.5 ? Math.ceil((cap - f) * 0.25) : 0));
        changed.push(i);
      }
    } else if (f > cap + 3 && r.next() < 0.01) {
      city.floors[i] = f - 1; // gentle decline where demand fell
      changed.push(i);
    } else if (a > 0.45 && day - city.built[i] > 20 && f <= cap * 0.4 && r.next() < 0.02 * a) {
      // redevelopment near good transit: industry gives way to homes and offices
      let nt = zone;
      if (b === Z.IND) nt = r.next() < 0.6 ? Z.RES : Z.OFF;
      city.btype[i] = nt;
      city.zone[i] = nt;
      city.variant[i] = Math.floor(r.next() * 256);
      city.floors[i] = Math.max(1, Math.floor(f / 2));
      city.built[i] = day;
      changed.push(i);
    }
  }
  return changed;
}
