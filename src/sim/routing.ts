import { type NetCache, occKey, legTime, patternCycle } from './net';
import { Line, SimState } from './types';

/**
 * Passenger route graph. Nodes are stations (0..S-1) followed by stop
 * occurrences: a specific line pattern arriving at a stop (and departing from it).
 * Edges: board (station -> occ, wait + walk), ride (occ -> next occ), alight (occ -> station).
 */
export interface RouteTables {
  stations: number[]; // station ids by node index
  sIndex: Map<number, number>;
  occKeys: string[]; // occ node -> key
  occIndex: Map<string, number>;
  occStation: Int32Array; // occ -> station node
  /** next[d][node] = successor node toward destination station node d, -1 unreachable */
  next: Int32Array[];
  /** cost[d][node] seconds */
  cost: Float64Array[];
  headway: Map<string, number>; // pattern key `${line}.${p}` -> seconds
}

interface Edge { to: number; w: number }

export function buildRoutes(s: SimState, cache: NetCache, crowd: Map<string, number>): RouteTables {
  const stations = s.stations.filter((x) => x.kind === 'station').map((x) => x.id);
  const sIndex = new Map(stations.map((id, i) => [id, i]));
  const S = stations.length;
  const occKeys: string[] = [];
  const occIndex = new Map<string, number>();
  const occStationArr: number[] = [];
  const rev: Edge[][] = []; // reverse adjacency for backward Dijkstra
  const ensure = (n: number) => { while (rev.length <= n) rev.push([]); };
  ensure(S - 1);
  const addEdge = (from: number, to: number, w: number) => { ensure(Math.max(from, to)); rev[to].push({ to: from, w }); };
  const headway = new Map<string, number>();
  const now = s.time;

  for (const line of s.lines) {
    const pats = cache.patterns.get(line.id) ?? [];
    pats.forEach((pat, p) => {
      const fleet = s.trains.filter((t) => t.lineId === line.id && t.pattern === p && t.state !== 'transfer').length;
      if (!fleet) return;
      const cycle = patternCycle(cache, line, pat);
      const hw = Math.max(90, effectiveHeadway(line, fleet, cycle, now));
      headway.set(`${line.id}.${p}`, hw);
      const comfort = avgComfort(s, line.id);
      // occurrences in order
      const occs: number[] = [];
      const times: number[] = [];
      let acc = 0;
      pat.legs.forEach((leg, li) => {
        acc += legTime(cache, leg, line, pat.legs[(li - 1 + pat.legs.length) % pat.legs.length].stop);
        if (!leg.stop) return;
        const st = cache.stationById.get(leg.to);
        const sn = sIndex.get(leg.to);
        if (sn === undefined || !st || st.closedUntil > now) return;
        const key = occKey(line.id, p, li);
        const o = S + occKeys.length;
        occKeys.push(key);
        occIndex.set(key, o);
        occStationArr.push(sn);
        occs.push(o);
        times.push(acc);
        acc += 30;
        const ic = st.up.interchange;
        const walk = [150, 90, 40][ic] + (st.up.accessible ? -10 : 0);
        addEdge(sn, o, hw * 0.5 + walk);
        addEdge(o, sn, 15);
      });
      for (let k = 0; k < occs.length; k++) {
        // riding through a terminus is allowed: the same train reverses there
        const isLast = k === occs.length - 1;
        const kNext = (k + 1) % occs.length;
        let dt = isLast ? times[0] + (cycleTail(times, cycle)) : times[kNext] - times[k];
        if (dt <= 0) dt = 60;
        const load = crowd.get(occKeys[occs[k] - S]) ?? 0;
        const crowdPen = 1 + Math.max(0, load - 0.7) * (1.2 - comfort * 0.2);
        addEdge(occs[k], occs[kNext], dt * crowdPen);
      }
    });
  }
  const M = S + occKeys.length;
  ensure(M - 1);
  const next: Int32Array[] = [];
  const cost: Float64Array[] = [];
  for (let d = 0; d < S; d++) {
    const { nx, c } = dijkstraBackward(rev, M, d);
    next.push(nx);
    cost.push(c);
  }
  return { stations, sIndex, occKeys, occIndex, occStation: Int32Array.from(occStationArr), next, cost, headway };
}

function cycleTail(times: number[], cycle: number) {
  return Math.max(60, cycle - times[times.length - 1]);
}

function avgComfort(s: SimState, lineId: number) {
  const ts = s.trains.filter((t) => t.lineId === lineId);
  return ts.length ? ts.reduce((a, t) => a + t.up.comfort, 0) / ts.length : 0;
}

export function isPeak(time: number): boolean {
  const day = Math.floor(time / 86400);
  const h = (time % 86400) / 3600;
  const weekend = day % 7 >= 5;
  return !weekend && ((h >= 7 && h < 10) || (h >= 16 && h < 19));
}

/** Seconds between departures given the line schedule. */
export function effectiveHeadway(line: Line, fleet: number, cycle: number, time: number): number {
  const set = isPeak(time) ? line.headwayPeak : line.headwayOff;
  const minByFleet = cycle / Math.max(1, fleet);
  if (!set) return minByFleet;
  const h = (time % 86400) / 3600;
  const night = h >= 1 && h < 5 ? 2 : 1;
  return Math.max(minByFleet, set * 60 * night);
}

/** Binary heap Dijkstra on the reversed graph from target t. */
function dijkstraBackward(rev: Edge[][], M: number, t: number) {
  const c = new Float64Array(M).fill(Infinity);
  const nx = new Int32Array(M).fill(-1);
  c[t] = 0;
  const heap: [number, number][] = [[0, t]];
  const push = (item: [number, number]) => {
    heap.push(item);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heap[p][0] <= heap[i][0]) break;
      [heap[p], heap[i]] = [heap[i], heap[p]];
      i = p;
    }
  };
  const pop = () => {
    const top = heap[0];
    const last = heap.pop()!;
    if (heap.length) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1, r = l + 1;
        let m = i;
        if (l < heap.length && heap[l][0] < heap[m][0]) m = l;
        if (r < heap.length && heap[r][0] < heap[m][0]) m = r;
        if (m === i) break;
        [heap[m], heap[i]] = [heap[i], heap[m]];
        i = m;
      }
    }
    return top;
  };
  while (heap.length) {
    const [d, u] = pop();
    if (d > c[u]) continue;
    for (const e of rev[u]) {
      const nd = d + e.w;
      if (nd < c[e.to]) { c[e.to] = nd; nx[e.to] = u; push([nd, e.to]); }
    }
  }
  return { nx, c };
}

/** One train ridden on a journey: boarded at `from`, left at `to`, over these segments. */
export interface JourneyLeg { lineId: number; from: number; to: number; segs: number[] }

/** The route riders from station a take to station b, as the route tables have it; null if there is none. */
export function journeyPath(r: RouteTables, cache: NetCache, a: number, b: number): JourneyLeg[] | null {
  const S = r.stations.length;
  const start = r.sIndex.get(a), d = r.sIndex.get(b);
  if (start === undefined || d === undefined || a === b) return null;
  const parse = (node: number) => r.occKeys[node - S].split('.').map(Number);
  const legs: JourneyLeg[] = [];
  let node = start;
  for (let guard = 0; node !== d; guard++) {
    const nx = r.next[d][node];
    if (nx < 0 || guard > r.next[d].length) return null;
    if (nx >= S) {
      const [lineId, p, li] = parse(nx);
      const pat = cache.patterns.get(lineId)?.[p];
      if (!pat) return null;
      if (node < S) legs.push({ lineId, from: r.stations[node], to: r.stations[node], segs: [] }); // boarding
      else {
        // riding from the stop after leg lj to the stop after leg li covers legs lj+1..li, wrapping at the pattern end
        const cur = legs[legs.length - 1], n = pat.legs.length;
        for (let k = (parse(node)[2] + 1) % n; ; k = (k + 1) % n) { cur.segs.push(pat.legs[k].seg); if (k === li) break; }
        cur.to = pat.legs[li].to;
      }
    }
    node = nx;
  }
  return legs.filter((l) => l.segs.length);
}
