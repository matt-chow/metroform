import { CityDerived, lotPeople } from './city';
import { RouteTables } from './routing';
import { ActiveEvent, BASE_ZONE, City, MAP_SIZE, SimState, Station, Z } from './types';

// Hourly profiles (index = hour of day).
const OUT = [0.003, 0.002, 0.001, 0.001, 0.003, 0.012, 0.045, 0.115, 0.13, 0.08, 0.045, 0.04, 0.045, 0.04, 0.035, 0.035, 0.04, 0.05, 0.06, 0.06, 0.05, 0.035, 0.02, 0.008];
// Destination appeal by type per hour for outbound trips.
const W: Record<number, number[]> = {
  [Z.OFF]: [0, 0, 0, 0, 0, 0.3, 0.8, 1, 1, 0.7, 0.4, 0.3, 0.3, 0.3, 0.2, 0.1, 0.05, 0.05, 0.02, 0, 0, 0, 0, 0],
  [Z.IND]: [0, 0, 0, 0, 0.2, 0.8, 1, 0.8, 0.5, 0.3, 0.2, 0.2, 0.2, 0.2, 0.1, 0.1, 0.05, 0, 0, 0, 0, 0, 0, 0],
  [Z.UNI]: [0, 0, 0, 0, 0, 0, 0.2, 0.7, 1, 1, 0.7, 0.5, 0.5, 0.4, 0.3, 0.2, 0.1, 0.05, 0, 0, 0, 0, 0, 0],
  [Z.COM]: [0, 0, 0, 0, 0, 0, 0.1, 0.2, 0.3, 0.5, 0.8, 1, 1, 1, 0.9, 0.9, 0.9, 1, 1, 0.8, 0.5, 0.3, 0.1, 0],
  [Z.ENT]: [0.2, 0.1, 0, 0, 0, 0, 0, 0, 0, 0, 0.1, 0.2, 0.3, 0.3, 0.3, 0.3, 0.4, 0.6, 0.9, 1, 1, 0.9, 0.7, 0.4],
};
// Return-home production per person by type per hour.
const RET: Record<number, number[]> = {
  [Z.OFF]: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0.01, 0.02, 0.04, 0.03, 0.03, 0.06, 0.14, 0.22, 0.2, 0.1, 0.05, 0.03, 0.01, 0],
  [Z.IND]: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0.01, 0.02, 0.03, 0.04, 0.06, 0.15, 0.22, 0.2, 0.1, 0.05, 0.02, 0.01, 0, 0, 0],
  [Z.UNI]: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0.02, 0.04, 0.06, 0.08, 0.12, 0.16, 0.16, 0.12, 0.08, 0.06, 0.04, 0.02, 0, 0],
  [Z.COM]: [0, 0, 0, 0, 0, 0, 0, 0, 0.05, 0.1, 0.15, 0.22, 0.3, 0.3, 0.28, 0.25, 0.25, 0.28, 0.3, 0.28, 0.22, 0.12, 0.05, 0.01],
  [Z.ENT]: [0.5, 0.3, 0.1, 0, 0, 0, 0, 0, 0, 0, 0, 0.05, 0.1, 0.15, 0.2, 0.2, 0.2, 0.25, 0.35, 0.45, 0.6, 0.8, 0.9, 0.8],
};
// visitors drawn per job (shops and venues attract more people than they employ)
const APPEAL = [0, 0, 3, 1, 1, 1, 6];
const TYPES = [Z.COM, Z.OFF, Z.IND, Z.UNI, Z.ENT];
const BLOCK = 8;
const NB = MAP_SIZE / BLOCK;

export const gravity = (d: number) => 1 / (1 + (d / 28) ** 2);

export interface DemandResult { generated: number; rejected: number; journeySum: number; perPair: Map<string, number> }

/** Coarse per-block population for gravity denominators (destinations off-network). */
export function blockTotals(city: City) {
  const res = new Float32Array(NB * NB);
  const jobs = TYPES.map(() => new Float32Array(NB * NB));
  for (let i = 0; i < city.floors.length; i++) {
    const f = city.floors[i];
    if (!f) continue;
    const b = city.btype[i];
    const bi = Math.floor((i % MAP_SIZE) / BLOCK) + Math.floor(Math.floor(i / MAP_SIZE) / BLOCK) * NB;
    const [r, j] = lotPeople(b, f);
    res[bi] += r;
    if (j) jobs[TYPES.indexOf(BASE_ZONE[b] as (typeof TYPES)[number])][bi] += j;
  }
  return { res, jobs };
}

export function modeShare(costSec: number, dCells: number, fareLevel: number, accessible: boolean): number {
  const km = dCells * 0.1;
  const g = costSec / 60 + 7;
  const car = (km / 24) * 60 + 7;
  const walk = (km / 4.8) * 60;
  const alt = Math.min(car, walk);
  let share = 0.85 / (1 + Math.exp((g - alt) / (0.3 * alt + 3)));
  share *= Math.exp(-0.55 * (fareLevel - 1));
  if (dCells < 6) share *= 0.25;
  return share * (accessible ? 1.08 : 1);
}

function eventMult(events: ActiveEvent[], st: Station, now: number): number {
  let m = 1;
  for (const e of events) {
    if (e.kind === 'closure' || now < e.start || now > e.end) continue;
    if (e.kind === 'heatwave') { m *= e.mult; continue; }
    const d = Math.hypot(e.x - st.x, e.y - st.y);
    if (d < 7) m *= 1 + (e.mult - 1) * (1 - d / 7);
  }
  return m;
}

/**
 * Generate passengers for a slice of `dt` seconds and enqueue them at their
 * origin station on the service their route table says to board.
 */
export function generateDemand(
  s: SimState, derived: CityDerived, routes: RouteTables, blocks: ReturnType<typeof blockTotals>, dt: number, stationCap: (st: Station) => number,
): DemandResult {
  const h = Math.floor((s.time % 86400) / 3600);
  const weekend = Math.floor(s.time / 86400) % 7 >= 5;
  const commute = weekend ? 0.35 : 1;
  const leisure = weekend ? 1.35 : 1;
  const typeW = (z: number) => (z === Z.OFF || z === Z.IND || z === Z.UNI ? commute : leisure) * W[z][h] * APPEAL[z];
  const frac = dt / 3600;
  const S = routes.stations.length;
  const sts = routes.stations.map((id) => s.stations.find((x) => x.id === id)!);
  const cat = sts.map((st) => derived.catchment.get(st.id));
  const evm = sts.map((st) => eventMult(s.events, st, s.time));
  // attraction & residents at each station
  const attr = cat.map((c, k) => (c ? TYPES.reduce((a, z) => a + c.jobs[z] * typeW(z), 0) * evm[k] : 0));
  const res = cat.map((c) => c?.res ?? 0);
  const result: DemandResult = { generated: 0, rejected: 0, journeySum: 0, perPair: new Map() };
  const waitingTotal = new Map<number, number>();
  for (const st of sts) {
    let n = 0;
    for (const q of Object.values(s.waiting[st.id] ?? {})) for (const v of Object.values(q)) n += v;
    waitingTotal.set(st.id, n);
  }
  for (let a = 0; a < S; a++) {
    const sa = sts[a];
    const c = cat[a];
    if (!c || sa.closedUntil > s.time) continue;
    // off-network denominators via coarse blocks
    let denOut = 0, denRet = 0;
    for (let by = 0; by < NB; by++) for (let bx = 0; bx < NB; bx++) {
      const bi = by * NB + bx;
      const g = gravity(Math.hypot(bx * BLOCK + 4 - sa.x, by * BLOCK + 4 - sa.y));
      denRet += blocks.res[bi] * g;
      let at = 0;
      TYPES.forEach((z, k) => (at += blocks.jobs[k][bi] * typeW(z)));
      denOut += at * g;
    }
    const outProd = c.res * OUT[h] * frac * evm[a];
    const retProd = TYPES.reduce((acc, z) => acc + c.jobs[z] * RET[z][h] * (APPEAL[z] > 1 ? APPEAL[z] * 0.4 : 1), 0) * frac * leisureOr(weekend);
    if (outProd + retProd <= 0) continue;
    let capLeft = stationCap(sa) - (waitingTotal.get(sa.id) ?? 0);
    const sNode = a;
    for (let b = 0; b < S; b++) {
      if (a === b) continue;
      const cost = routes.cost[b][sNode];
      if (!isFinite(cost)) continue;
      const sb = sts[b];
      const d = Math.hypot(sa.x - sb.x, sa.y - sb.y);
      const g = gravity(d);
      let trips = 0;
      if (denOut > 0) trips += (outProd * attr[b] * g) / denOut;
      if (denRet > 0) trips += (retProd * res[b] * g) / denRet;
      trips *= modeShare(cost, d, s.settings.fareLevel, sa.up.accessible && sb.up.accessible);
      if (trips <= 1e-4) continue;
      const pk = `${sa.id}.${sb.id}`;
      result.perPair.set(pk, (result.perPair.get(pk) ?? 0) + trips); // wanted trips, including those turned away below
      if (capLeft <= 0) { result.rejected += trips; continue; }
      if (trips > capLeft) { result.rejected += trips - capLeft; trips = capLeft; }
      capLeft -= trips;
      const o = routes.next[b][sNode];
      if (o < 0) continue;
      const key = routes.occKeys[o - S];
      const q = ((s.waiting[sa.id] ??= {})[key] ??= {});
      q[sb.id] = (q[sb.id] ?? 0) + trips;
      result.generated += trips;
      result.journeySum += trips * (cost / 60 + 7);
    }
  }
  return result;
}

const leisureOr = (weekend: boolean) => (weekend ? 0.6 : 1);
