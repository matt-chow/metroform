import { CityDerived, deriveCity, growHour, totals } from './city';
import { blockTotals, generateDemand } from './demand';
import { updateEvents } from './events';
import { Pt, projectOnPolyline } from './geometry';
import {
  ACCESSIBLE_COST, buildCache, DEPOT_COST, estimateStation, estimateTrack, findSegment, NetCache, patternCycle,
  REGION_COST, REGION_POP, SEGMENT_UPGRADE_COST, segmentPath, STATION_UPGRADES, RETAIL_SHARE, RETAIL_SPEND,trainUpgradeCost, lineHasCBTC, fleetUpgrades,
} from './net';
import { stationName } from './names';
import { Rng, seedRng } from './rng';
import { buildRoutes, effectiveHeadway, RouteTables } from './routing';
import { loadOf, stepTrains, trainCap } from './trains';
import {
  DAY, DayStats, GameMode, Line, MAP_SIZE, Notice, PLATFORM_CARS, Settings, SimState, Station, STOCK, StockId,
  T, TICK, Train, TrackKind, TrainUpgrades, UNLOCKS, Z, StationUpgrades, StationTotals, REGIONS_PER_SIDE, REGION_SIZE, GRANTS, GrantMetrics, MAX_ACTIVE_GRANTS, riderSubsidy,
} from './types';
import { generateCity, idx, lotCells, raiseMegaTower, regionOf } from './worldgen';

export const SAVE_VERSION = 2;
export const LINE_COLORS = ['#f2a7a0', '#9fd4b0', '#94bdf0', '#f3d38a', '#c4b2f0', '#f0b3d2', '#8fd6cf', '#f4bf94', '#b6d687', '#a9b6fb', '#e8e3d3', '#f59fb6'];
export const TRAIN_STRIDE = 13;

export type Command =
  | { type: 'buildStation'; x: number; y: number; level: TrackKind; kind: 'station' | 'junction' }
  /** Infill: a new station on existing track, added to every line running over it. */
  | { type: 'insertStation'; seg: number; x: number; y: number }
  | { type: 'moveStation'; id: number; x: number; y: number }
  | { type: 'renameStation'; id: number; name: string }
  | { type: 'upgradeStation'; id: number; key: keyof StationUpgrades }
  | { type: 'demolishStation'; id: number }
  | { type: 'buildSegment'; a: number; b: number; waypoints: Pt[]; flip: boolean; kind: TrackKind }
  | { type: 'editSegment'; id: number; waypoints: Pt[]; flip: boolean }
  | { type: 'upgradeSegment'; id: number; key: 'tier' | 'signal' }
  | { type: 'demolishSegment'; id: number }
  | { type: 'createLine'; stops: number[]; kind: TrackKind; stock?: StockId; loop?: boolean }
  | { type: 'extendLine'; id: number; nodes: number[]; atStart: boolean; kind: TrackKind }
  | { type: 'editLine'; id: number; patch: Partial<Pick<Line, 'name' | 'color' | 'livery' | 'loop' | 'skip' | 'headwayPeak' | 'headwayOff'>> }
  | { type: 'setLineStock'; id: number; stock: StockId }
  | { type: 'deleteLine'; id: number }
  | { type: 'buyTrains'; lineId: number; count: number }
  | { type: 'sellTrain'; id: number }
  | { type: 'upgradeTrains'; ids: number[]; key: keyof TrainUpgrades }
  | { type: 'setCars'; ids: number[]; cars: number }
  | { type: 'reassignTrain'; id: number; lineId: number }
  | { type: 'unlockRegion'; region: number }
  | { type: 'settings'; patch: Partial<Settings> }
  | { type: 'renameCity'; name: string }
  | { type: 'applyGrant'; id: string }
  /** Atomic group; negative ids (-1, -2, ...) refer to ids created earlier in the batch. */
  | { type: 'batch'; label: string; cmds: Command[] };

export interface CommandResult { ok: boolean; error?: string; cost?: number; id?: number }
/** One train's day: riders boarded and alighted, running and crew cost. */
export interface TrainDay { on: number; off: number; cost: number }

type Cell = [number, number, number, number, number];
interface Snapshot { label: string; stations: string; segments: string; lines: string; trains: string; money: number; cells: Cell[] }

export const emptyDay = (day: number): DayStats => ({
  day, trips: 0, revenue: 0, costs: 0, funding: 0, balance: 0, population: 0, jobs: 0, avgJourney: 0, avgWait: 0, utilization: 0, gaveUp: 0, coverage: 0, stations: 0, trackKm: 0, trains: 0,
});
const defaultStationUp = (): StationUpgrades => ({ platformLen: 0, platforms: 0, entrances: 0, accessible: false, interchange: 0, depot: false, retail: 0 });

export interface NewGameOptions { seed: string; mode: GameMode; cityName?: string }

export class Sim {
  s: SimState;
  rng: Rng;
  cache!: NetCache;
  routes!: RouteTables;
  derived!: CityDerived;
  blocks!: ReturnType<typeof blockTotals>;
  crowd = new Map<string, number>();
  segFlow = new Map<number, number>(); // train passages per segment (decaying)
  stationBoard = new Map<number, number>(); // boardings per station today
  lineBoard = new Map<number, number>(); // boardings per line today
  lineDay = new Map<number, number>(); // boardings per line yesterday, replayed by skipDay
  stationToday = new Map<number, StationTotals>(); // not saved, like lineBoard
  stationDay = new Map<number, StationTotals>(); // the same for yesterday, replayed by skipDay
  lineXfer = new Map<number, number>(); // riders per line today who left it to change trains
  lineXferDay = new Map<number, number>(); // the same for yesterday
  // per train: riders on and off and running cost, today and yesterday; not saved, like lineBoard
  trainToday = new Map<number, TrainDay>();
  trainDay = new Map<number, TrainDay>();
  lastStop = new Map<number, [number, number]>(); // train -> [boarded, alighted] at its latest stop
  // shortcut: not saved, so after loading it covers only the time since; persist it in SimState if that matters
  odToday = new Map<string, number>(); // trips wanted today, "origin.destination" station ids
  odDay = new Map<string, number>(); // the same for yesterday, replayed by skipDay
  netDirty = true;
  routesDirty = true;
  netVersion = 0;
  cityVersion = 0;
  changedCells = new Set<number>();
  undoStack: Snapshot[] = [];
  redoStack: Snapshot[] = [];
  private acc = { journeySum: 0, waitSum: 0, boardings: 0, loadSum: 0, loadN: 0 };
  private cycleCache = new Map<string, number>();

  constructor(state: SimState) {
    this.s = state;
    this.rng = new Rng(state.rng);
    state.grants ??= { active: [], done: [] }; // saves from before grants
    state.weekRiders ??= {};
    state.lineTotals ??= {};
    state.stationTotals ??= {};
    // older versions let buildings grow over at-grade track; clear them on load
    this.demolishCells([...buildCache(state).blocked]);
    this.rebuild();
  }

  static create(o: NewGameOptions): Sim {
    const city = generateCity(o.seed, o.cityName);
    const sandbox = o.mode === 'sandbox';
    if (sandbox) city.regionUnlocked.fill(true);
    const state: SimState = {
      version: SAVE_VERSION, seed: o.seed, mode: o.mode, time: 6 * 3600, rng: seedRng(o.seed + ':sim'),
      money: o.mode === 'organic' ? 70e6 : 0, debt: 0, city, stations: [], segments: [], lines: [], trains: [], nextId: 1,
      waiting: {}, unlocks: o.mode === 'organic' ? [] : UNLOCKS.map((u) => u.id), stats: [], today: emptyDay(0), notices: [], events: [],
      settings: { events: o.mode !== 'zen', breakdowns: o.mode === 'organic', fareLevel: 1, snapping: true }, changes: [], history: [], nameCounter: 0, grants: { active: [], done: [] }, weekRiders: {},
    };
    const sim = new Sim(state);
    sim.notice('info', `Welcome to ${city.name}. Place stations, then draw a line between them to open your first service.`);
    sim.recordHistory();
    return sim;
  }

  get day() { return Math.floor(this.s.time / DAY); }

  notice(kind: Notice['kind'], text: string, x?: number, y?: number) {
    this.s.notices.push({ id: this.s.nextId++, t: this.s.time, kind, text, x, y });
    if (this.s.notices.length > 60) this.s.notices.splice(0, this.s.notices.length - 60);
  }

  // ------------------------------------------------------------ derived state
  rebuild() {
    const old = this.cache;
    this.cache = buildCache(this.s);
    this.cycleCache.clear();
    // skips or loop toggled: spread each fleet over the new set of patterns
    for (const line of this.s.lines) {
      const n = this.cache.patterns.get(line.id)?.length ?? 0, was = old?.patterns.get(line.id)?.length;
      if (!old || !n || n === was) continue;
      const order = this.patternOrder(line, n);
      this.s.trains.filter((t) => t.lineId === line.id).forEach((t, i) => { t.pattern = order[i % n]; });
    }
    // trains whose route changed restart from the depot
    for (const t of this.s.trains) {
      const pats = this.cache.patterns.get(t.lineId);
      if (pats?.length && t.pattern >= pats.length) t.pattern = 0;
      const key = pats?.[t.pattern]?.key;
      if (t.pk !== key) {
        if (t.state !== 'transfer' && t.state !== 'stored') this.storeTrain(t);
        t.pk = key;
      }
    }
    this.derived = deriveCity(this.s, this.cache);
    this.blocks = blockTotals(this.s.city);
    this.rebuildRoutes();
    this.netDirty = false;
    this.netVersion++;
  }

  rebuildRoutes() {
    this.routes = buildRoutes(this.s, this.cache, this.crowd);
    // re-route everyone waiting so queues match the new tables
    const old = this.s.waiting;
    this.s.waiting = {};
    for (const [sid, queues] of Object.entries(old)) {
      for (const q of Object.values(queues)) for (const [d, n] of Object.entries(q)) this.enqueue(Number(sid), Number(d), n);
    }
    this.routesDirty = false;
  }

  cycle(lineId: number, p: number): number {
    const k = `${lineId}.${p}`;
    let c = this.cycleCache.get(k);
    if (c === undefined) {
      const line = this.cache.lineById.get(lineId), pat = this.cache.patterns.get(lineId)?.[p];
      c = line && pat ? patternCycle(this.cache, line, pat) : 600;
      this.cycleCache.set(k, c);
    }
    return c;
  }

  activeCount(lineId: number, p: number) {
    let n = 0;
    for (const t of this.s.trains) if (t.lineId === lineId && t.pattern === p && t.state !== 'stored' && t.state !== 'transfer') n++;
    return n;
  }

  fleetCount(lineId: number, p: number) {
    let n = 0;
    for (const t of this.s.trains) if (t.lineId === lineId && t.pattern === p && t.state !== 'transfer') n++;
    return n;
  }

  /** Trains needed in service right now to meet the timetable. */
  desiredActive(line: Line, p: number, fleet: number): number {
    if (!line.headwayPeak && !line.headwayOff) return fleet;
    const hw = effectiveHeadway(line, fleet, this.cycle(line.id, p), this.s.time);
    return Math.max(1, Math.min(fleet, Math.ceil(this.cycle(line.id, p) / hw)));
  }

  shouldStore(t: Train, line: Line): boolean {
    return this.activeCount(line.id, t.pattern) > this.desiredActive(line, t.pattern, this.fleetCount(line.id, t.pattern));
  }

  storeTrain(t: Train) {
    this.dropLoad(t);
    t.state = 'stored';
    t.v = 0;
  }

  /** Put passengers back on the platform at the train's current node. */
  dropLoad(t: Train) {
    const at = this.cache?.patterns.get(t.lineId)?.[t.pattern]?.legs[t.leg]?.to;
    const ok = at !== undefined && this.cache.stationById.get(at)?.kind === 'station' && this.routes;
    for (const [d, n] of Object.entries(t.load)) {
      if (ok) this.enqueue(at!, Number(d), n);
      else this.s.today.gaveUp += n;
    }
    t.load = {};
  }

  enqueue(sid: number, dest: number, n: number) {
    if (n <= 0.001) return;
    if (sid === dest) { this.completeTrips(n); return; }
    const r = this.routes;
    const a = r.sIndex.get(sid), b = r.sIndex.get(dest);
    const o = a !== undefined && b !== undefined ? r.next[b][a] : -1;
    if (o < 0) { this.s.today.gaveUp += n; return; }
    const key = r.occKeys[o - r.stations.length];
    const q = ((this.s.waiting[sid] ??= {})[key] ??= {});
    q[dest] = (q[dest] ?? 0) + n;
  }

  stationCap(st: Station) {
    return 900 * [1, 1.6, 2.2][st.up.platforms] * [1, 1.3, 1.6][st.up.entrances];
  }

  // ------------------------------------------------------------ stepping
  step() {
    if (this.netDirty) this.rebuild();
    if (this.routesDirty) this.rebuildRoutes();
    const s = this.s;
    const before = s.time;
    s.time += TICK;
    stepTrains(this, TICK);
    const crossed = (period: number) => Math.floor(s.time / period) !== Math.floor(before / period);
    if (crossed(60)) this.dispatch();
    if (crossed(600)) this.demandTick(600);
    if (crossed(1800)) { this.rebuildRoutes(); this.decayFlows(); }
    if (crossed(3600)) this.hourTick();
    if (crossed(DAY)) this.endOfDay();
  }

  /**
   * Fast-forward to the next midnight without moving trains or passengers: replays yesterday's trips,
   * running costs and line boardings for the rest of the day, then grows the city and closes the day as usual.
   */
  skipDay() {
    if (this.netDirty) this.rebuild();
    const s = this.s;
    const start = s.time, end = (Math.floor(start / DAY) + 1) * DAY;
    const f = (end - start) / DAY; // share of the day still to come
    const y = s.stats.at(-1);
    if (y) {
      this.charge((y.costs - (y.capital ?? 0) - (y.upkeep ?? 0)) * f);
      s.today.gaveUp += y.gaveUp * f;
      this.completeTrips(y.trips * f);
      this.earnRetail((y.retail ?? 0) * f);
      let boardings = 0;
      for (const [id, n] of this.lineDay) {
        this.lineBoard.set(id, (this.lineBoard.get(id) ?? 0) + n * f);
        s.weekRiders[id] = (s.weekRiders[id] ?? 0) + n * f;
        boardings += n * f;
      }
      for (const [id, y] of this.stationDay) { const d = this.stationStat(id); d.trips += y.trips * f; d.xfer += y.xfer * f; d.retail += y.retail * f; }
      for (const [id, n] of this.lineXferDay) this.lineXfer.set(id, (this.lineXfer.get(id) ?? 0) + n * f);
      for (const [k, n] of this.odDay) this.odToday.set(k, (this.odToday.get(k) ?? 0) + n * f);
      for (const [id, y] of this.trainDay) { const d = this.trainStat(id); d.on += y.on * f; d.off += y.off * f; d.cost += y.cost * f; }
      // keep the day's averages steady so charts don't dip to zero
      const a = this.acc;
      a.journeySum += y.avgJourney * (y.trips + y.gaveUp) * f;
      a.boardings += boardings;
      a.waitSum += y.avgWait * 60 * boardings;
      a.loadSum += y.utilization * f;
      a.loadN += f;
    }
    for (let h = Math.floor(start / 3600) + 1; h * 3600 <= end; h++) {
      s.time = h * 3600;
      this.hourTick();
    }
    s.time = end;
    this.endOfDay();
  }

  run(seconds: number) {
    const end = this.s.time + seconds;
    while (this.s.time < end) this.step();
  }

  private dispatch() {
    for (const line of this.s.lines) {
      const pats = this.cache.patterns.get(line.id) ?? [];
      pats.forEach((pat, p) => {
        const fleet = this.fleetCount(line.id, p);
        if (this.activeCount(line.id, p) >= this.desiredActive(line, p, fleet)) return;
        const stored = this.s.trains.find((t) => t.lineId === line.id && t.pattern === p && t.state === 'stored');
        if (!stored) return;
        const leg = pat.legs[pat.terminusLeg];
        // keep the terminus platform clear so trains never overlap
        const blocked = this.s.trains.some((o) => {
          if (o === stored || o.state === 'stored' || o.state === 'transfer') return false;
          const ol = this.cache.patterns.get(o.lineId)?.[o.pattern]?.legs[o.leg];
          return !!ol && ol.seg === leg.seg && ol.dir === leg.dir && o.pos > leg.length - 2;
        });
        if (blocked) return;
        stored.leg = pat.terminusLeg;
        stored.pos = leg.length;
        stored.v = 0;
        stored.state = 'hold';
        stored.pk = pat.key;
        if ((line.nextDeparture[p] ?? 0) < this.s.time) line.nextDeparture[p] = this.s.time + 20;
      });
    }
  }

  private demandTick(dt: number) {
    const s = this.s;
    if (!this.routes.stations.length) return;
    const res = generateDemand(s, this.derived, this.routes, this.blocks, dt, (st) => this.stationCap(st));
    s.today.gaveUp += res.rejected;
    for (const [k, n] of res.perPair) this.odToday.set(k, (this.odToday.get(k) ?? 0) + n);
    this.acc.journeySum += res.journeySum;
    // waiting time accumulation (Little's law) and impatience
    let waiting = 0;
    for (const [sid, queues] of Object.entries(s.waiting)) {
      const st = this.cache.stationById.get(Number(sid));
      for (const [key, q] of Object.entries(queues)) {
        const hw = this.routes.headway.get(key.split('.').slice(0, 2).join('.')) ?? 3600;
        // people abandon services that come too rarely, and closed stations
        const leave = st && st.closedUntil > s.time ? 0.5 : Math.min(0.5, Math.max(0, (hw - 900) / 5400));
        for (const d of Object.keys(q)) {
          const n = q[Number(d)];
          const lost = n * leave;
          s.today.gaveUp += lost;
          q[Number(d)] = n - lost;
          waiting += n - lost;
          if (q[Number(d)] < 0.01) delete q[Number(d)];
        }
      }
    }
    this.acc.waitSum += waiting * dt;
  }

  private decayFlows() {
    for (const [k, v] of this.segFlow) this.segFlow.set(k, v * 0.5);
  }

  private hourTick() {
    const s = this.s;
    const changed = growHour(s, this.rng, this.derived, this.cache.blocked);
    const tower = raiseMegaTower(s.city, this.derived.population, this.rng, this.day, this.cache.blocked);
    if (tower.length) {
      changed.push(...tower);
      const d = s.city.districts[s.city.district[tower[0]]];
      this.notice('good', `A mega tower is rising in ${d?.name ?? s.city.name}: ${s.city.name} has passed ${Math.floor(this.derived.population / 1e6)}M residents.`, (tower[0] % MAP_SIZE) + 1, Math.floor(tower[0] / MAP_SIZE) + 1);
    }
    for (const i of changed) this.changedCells.add(i);
    if (changed.length) this.cityVersion++;
    let reopened = false;
    for (const st of s.stations) if (st.closedUntil && st.closedUntil <= s.time) { st.closedUntil = 0; reopened = true; this.notice('info', `${st.name} has reopened.`, st.x, st.y); }
    updateEvents(this);
    if (reopened) this.netDirty = true;
    this.derived = deriveCity(s, this.cache);
    this.blocks = blockTotals(s.city);
  }

  private endOfDay() {
    const s = this.s;
    const d = s.today;
    const { pop, jobs } = totals(s.city);
    let maint = 0, trackKm = 0;
    for (const seg of s.segments) {
      const km = (this.cache.geom.get(seg.id)?.length ?? 0) * 0.1;
      trackKm += km;
      maint += km * { surface: 1800, elevated: 2800, tunnel: 4200 }[seg.kind] * (1 + 0.25 * seg.tier + 0.15 * seg.signal);
    }
    for (const st of s.stations) {
      maint += { surface: 3500, elevated: 5500, tunnel: 9000 }[st.level] * (st.kind === 'junction' ? 0.3 : 1) * (1 + 0.15 * (st.up.platformLen + st.up.platforms + st.up.entrances + st.up.interchange));
      if (st.up.depot) maint += 7000;
    }
    this.charge(maint);
    d.upkeep = maint;
    // municipal funding rewards a city that is growing and moving well
    const served = this.derived.coveredPop / Math.max(1, pop);
    const reliability = d.trips > 0 ? d.trips / (d.trips + d.gaveUp) : 0.5;
    let funding = s.mode === 'organic' ? 200000 + pop * 4 * (0.6 + 0.6 * served) + d.trips * 2.75 * (0.5 + reliability) : 0;
    if (s.debt > 0 && funding > 0) {
      const repay = Math.min(s.debt, funding * 0.15);
      s.debt -= repay;
      funding -= repay;
    }
    if (s.mode === 'organic' && this.day % 7 === 0) funding += this.paySubsidies();
    s.money += funding;
    d.funding = funding;
    d.population = pop;
    d.jobs = jobs;
    d.coverage = served;
    d.stations = s.stations.filter((x) => x.kind === 'station').length;
    d.trackKm = trackKm;
    d.trains = s.trains.length;
    d.avgJourney = d.trips ? this.acc.journeySum / Math.max(1, d.trips + d.gaveUp) : 0;
    d.avgWait = this.acc.boardings ? this.acc.waitSum / this.acc.boardings / 60 : 0;
    d.utilization = this.acc.loadN ? this.acc.loadSum / this.acc.loadN : 0;
    d.balance = s.money;
    s.stats.push(d);
    if (s.stats.length > 400) s.stats.shift();
    this.acc = { journeySum: 0, waitSum: 0, boardings: 0, loadSum: 0, loadN: 0 };
    this.stationBoard.clear();
    // fold the day into all-time line totals; fares are split per boarding, like the Trains list
    const boardings = [...this.lineBoard.values()].reduce((a, b) => a + b, 0);
    const lineOf = new Map(s.trains.map((t) => [t.id, t.lineId]));
    const lt = (s.lineTotals ??= {});
    const tot = (id: number) => (lt[id] ??= { trips: 0, xfer: 0, fares: 0, cost: 0 });
    for (const [id, n] of this.lineBoard) { const x = tot(id); x.trips += n; x.fares += boardings ? (n * d.revenue) / boardings : 0; }
    for (const [id, n] of this.lineXfer) tot(id).xfer += n;
    for (const [tid, td] of this.trainToday) { const id = lineOf.get(tid); if (id !== undefined) tot(id).cost += td.cost; }
    this.lineDay = this.lineBoard;
    this.lineBoard = new Map();
    const st = (s.stationTotals ??= {});
    for (const [id, y] of this.stationToday) { const x = (st[id] ??= { trips: 0, xfer: 0, retail: 0 }); x.trips += y.trips; x.xfer += y.xfer; x.retail += y.retail; }
    this.stationDay = this.stationToday;
    this.stationToday = new Map();
    this.lineXferDay = this.lineXfer;
    this.lineXfer = new Map();
    this.trainDay = this.trainToday;
    this.trainToday = new Map();
    this.odDay = this.odToday;
    this.odToday = new Map();
    s.today = emptyDay(this.day);
    this.checkGrants();
    // recovery assistance instead of game over
    if (s.mode === 'organic' && s.money < 0) {
      const grant = -s.money + 8e6;
      s.money += grant;
      s.debt += grant * 0.6;
      this.notice('warn', `The city council covered a shortfall with an emergency loan of $${(grant / 1e6).toFixed(1)}M, repaid from future funding.`);
    }
    this.checkUnlocks(pop, d.trips);
    this.recordHistory();
  }

  /** Weekly ridership subsidy per line; resets the weekly counts. Returns the total paid. */
  private paySubsidies() {
    const s = this.s;
    let total = 0, paid = 0;
    for (const l of s.lines) {
      const r = riderSubsidy(s.weekRiders[l.id] ?? 0);
      total += r;
      if (r) paid++;
    }
    s.weekRiders = {};
    // like grants: undoing an earlier build must not take the subsidy back
    for (const snap of [...this.undoStack, ...this.redoStack]) snap.money += total;
    if (total) this.notice('good', `Weekly ridership subsidy: $${(total / 1e6).toFixed(1)}M for ${paid} line${paid > 1 ? 's' : ''}.`);
    return total;
  }

  grantMetrics(): GrantMetrics {
    const s = this.s;
    if (this.netDirty) this.rebuild();
    const running = s.lines.filter((l) => s.trains.some((t) => t.lineId === l.id));
    const stations = s.stations.filter((x) => x.kind === 'station');
    const ids = new Set(stations.map((x) => x.id));
    const linesAt = (id: number) => running.filter((l) => l.stops.includes(id)).length;
    let trackKm = 0;
    for (const g of this.cache.geom.values()) trackKm += g.length * 0.1;
    return {
      longestLine: Math.max(0, ...running.map((l) => new Set(l.stops.filter((id) => ids.has(id))).size)),
      lines: running.length, trains: s.trains.length, stations: stations.length,
      interchanges: stations.filter((x) => linesAt(x.id) >= 2).length, loops: running.filter((l) => l.loop).length,
      elevated: stations.filter((x) => x.level === 'elevated').length, tunnel: stations.filter((x) => x.level === 'tunnel').length,
      accessible: stations.filter((x) => x.up.accessible).length, depots: s.stations.filter((x) => x.up.depot).length,
      trackKm, cbtc: s.segments.filter((x) => x.signal === 2).length,
      heavyLines: running.filter((l) => l.stock === 'heavy').length, expressLines: running.filter((l) => l.stock === 'express').length,
      trips: s.stats.at(-1)?.trips ?? 0, coverage: this.derived.coveredPop / Math.max(1, this.derived.population),
    };
  }

  /** Pay out any active grant whose goal is now met. */
  private checkGrants() {
    const g = this.s.grants;
    if (!g.active.length || this.s.mode !== 'organic') return;
    const m = this.grantMetrics();
    for (const id of g.active.slice()) {
      const gr = GRANTS.find((x) => x.id === id);
      if (!gr || m[gr.metric] < gr.target) continue;
      g.active.splice(g.active.indexOf(id), 1);
      g.done.push(id);
      this.s.money += gr.reward;
      this.s.today.funding += gr.reward;
      // undo restores money from snapshots: keep the grant when an earlier build is undone
      for (const snap of [...this.undoStack, ...this.redoStack]) snap.money += gr.reward;
      this.notice('good', `Grant awarded: ${gr.name}. $${(gr.reward / 1e6).toFixed(0)}M added to funds.`);
    }
  }

  private checkUnlocks(pop: number, trips: number) {
    for (const u of UNLOCKS) {
      if (this.s.unlocks.includes(u.id)) continue;
      if (pop >= u.pop && trips >= u.riders) {
        this.s.unlocks.push(u.id);
        this.notice('good', `Unlocked: ${u.name}. ${u.desc}`);
      }
    }
  }

  recordHistory() {
    const s = this.s;
    s.history.push({ day: this.day, network: JSON.parse(JSON.stringify({ stations: s.stations, segments: s.segments, lines: s.lines })), floors: b64(s.city.floors), btype: b64(s.city.btype) });
    // thin older frames to keep saves small
    if (s.history.length > 90) s.history = s.history.filter((_, i) => i % 2 === 0 || i > s.history.length - 30);
  }

  // ------------------------------------------------------------ trains at stops
  /** Alight and board at a stop; returns dwell seconds. */
  serveStop(t: Train, line: Line, key: string, stationId: number): number {
    const r = this.routes;
    const S = r.stations.length;
    const oNode = r.occIndex.get(key);
    let alighted = 0, boarded = 0, xfer = 0;
    for (const [dk, n] of Object.entries(t.load)) {
      const d = Number(dk);
      const dNode = r.sIndex.get(d);
      const nxt = d !== stationId && dNode !== undefined && oNode !== undefined ? r.next[dNode][oNode] : -1;
      if (nxt === -1 || nxt < S) {
        // arrived, transferring, or no longer routable on this train
        alighted += n;
        if (d !== stationId) xfer += n;
        delete t.load[d];
        this.enqueue(stationId, d, n);
      }
    }
    const cap = trainCap(t, line.stock);
    const room = cap - loadOf(t);
    const q = this.s.waiting[stationId]?.[key];
    if (q && room > 0.5) {
      let total = 0;
      for (const v of Object.values(q)) total += v;
      const f = Math.min(1, room / Math.max(1e-9, total));
      for (const [dk, n] of Object.entries(q)) {
        const take = n * f;
        const d = Number(dk);
        t.load[d] = (t.load[d] ?? 0) + take;
        boarded += take;
        if (f >= 1) delete q[d]; else q[d] = n - take;
      }
    }
    this.acc.boardings += boarded;
    this.s.weekRiders[line.id] = (this.s.weekRiders[line.id] ?? 0) + boarded;
    this.lineBoard.set(line.id, (this.lineBoard.get(line.id) ?? 0) + boarded);
    if (xfer) this.lineXfer.set(line.id, (this.lineXfer.get(line.id) ?? 0) + xfer);
    this.stationBoard.set(stationId, (this.stationBoard.get(stationId) ?? 0) + boarded);
    const ts = this.trainStat(t.id);
    ts.on += boarded;
    ts.off += alighted;
    this.lastStop.set(t.id, [boarded, alighted]);
    const retail = this.cache.stationById.get(stationId)?.up.retail ?? 0;
    const sd = this.stationStat(stationId);
    sd.trips += boarded;
    sd.xfer += xfer;
    if (retail) {
      const amount = boarded * RETAIL_SHARE[retail] * RETAIL_SPEND;
      this.earnRetail(amount);
      if (this.s.mode === 'organic') sd.retail += amount;
    }
    const lf = loadOf(t) / cap;
    this.crowd.set(key, (this.crowd.get(key) ?? lf) * 0.7 + lf * 0.3);
    this.acc.loadSum += lf;
    this.acc.loadN++;
    const doors = t.cars * 3 * (1 + 0.25 * t.up.doors);
    return Math.min(150, 18 + ((alighted + boarded) / doors) * 1.2);
  }

  private completeTrips(n: number) {
    const s = this.s;
    s.today.trips += n;
    if (s.mode === 'organic') {
      const fare = 2.4 * s.settings.fareLevel * n;
      s.money += fare;
      s.today.revenue += fare;
    }
  }

  stationStat(id: number) {
    let d = this.stationToday.get(id);
    if (!d) this.stationToday.set(id, (d = { trips: 0, xfer: 0, retail: 0 }));
    return d;
  }

  private earnRetail(amount: number) {
    if (this.s.mode !== 'organic' || amount <= 0) return;
    this.s.money += amount;
    this.s.today.retail = (this.s.today.retail ?? 0) + amount;
  }

  runningCost(t: Train, line: Line, km: number, dt: number) {
    const leg = this.cache.patterns.get(t.lineId)?.[t.pattern]?.legs[t.leg];
    if (leg && km > 0) this.segFlow.set(leg.seg, (this.segFlow.get(leg.seg) ?? 0) + km / Math.max(0.01, leg.length * 0.1));
    if (this.s.mode !== 'organic') return;
    const spec = STOCK[line.stock];
    const crew = [55, 38, 24, 9][t.up.automation] * (dt / 3600);
    const cost = km * t.cars * spec.opCostKm * (1 - 0.1 * t.up.efficiency) + crew;
    this.charge(cost);
    this.trainStat(t.id).cost += cost;
  }

  private trainStat(id: number): TrainDay {
    let d = this.trainToday.get(id);
    if (!d) this.trainToday.set(id, (d = { on: 0, off: 0, cost: 0 }));
    return d;
  }

  maybeBreak(t: Train, line: Line, km: number): boolean {
    if (!this.s.settings.breakdowns || this.s.mode === 'zen' || km <= 0) return false;
    const depot = line.stops.some((n) => this.cache.stationById.get(n)?.up.depot);
    const mkbf = STOCK[line.stock].reliability * (1 + 0.5 * t.up.reliability) * (depot ? 1.8 : 1) * 6;
    if (this.rng.next() < km / mkbf) {
      t.state = 'broken';
      t.timer = 600 + this.rng.next() * 900;
      t.v = 0;
      const pos = this.trainPos(t);
      this.notice('warn', `A ${line.name} train broke down and is blocking the track.`, pos?.x, pos?.y);
      return true;
    }
    return false;
  }

  trainPos(t: Train) {
    const leg = this.cache.patterns.get(t.lineId)?.[t.pattern]?.legs[t.leg];
    const g = leg && this.cache.geom.get(leg.seg);
    if (!leg || !g) return undefined;
    const d = leg.dir > 0 ? t.pos : g.length - t.pos;
    const { pts, cum } = g;
    let i = 1;
    while (i < cum.length - 1 && cum[i] < d) i++;
    const a = pts[i - 1], b = pts[i];
    const f = Math.max(0, Math.min(1, (d - cum[i - 1]) / (cum[i] - cum[i - 1] || 1)));
    return { x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f, angle: Math.atan2(b.y - a.y, b.x - a.x) + (leg.dir > 0 ? 0 : Math.PI) };
  }

  charge(amount: number) {
    if (this.s.mode !== 'organic') return;
    this.s.money -= amount;
    this.s.today.costs += amount;
  }

  // ------------------------------------------------------------ commands
  apply(cmd: Command): CommandResult {
    const undoable = cmd.type !== 'settings' && cmd.type !== 'applyGrant';
    const snap = undoable ? this.snapshot(describe(cmd)) : undefined;
    let res: CommandResult;
    try {
      res = this.exec(cmd, snap);
    } catch (e) {
      res = { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
    if (res.ok && snap) {
      this.undoStack.push(snap);
      if (this.undoStack.length > 60) this.undoStack.shift();
      this.redoStack = [];
      if (cmd.type !== 'renameCity' && cmd.type !== 'renameStation') this.s.changes.push({ t: this.s.time, label: describe(cmd) });
      if (this.s.changes.length > 200) this.s.changes.shift();
    } else if (!res.ok && snap) {
      this.restore(snap); // roll back partial edits
    }
    if (res.ok) this.checkGrants();
    return res;
  }

  private snapshot(label: string): Snapshot {
    const s = this.s;
    return { label, stations: JSON.stringify(s.stations), segments: JSON.stringify(s.segments), lines: JSON.stringify(s.lines), trains: JSON.stringify(s.trains), money: s.money, cells: [] };
  }

  private restore(snap: Snapshot) {
    const s = this.s;
    s.stations = JSON.parse(snap.stations);
    s.segments = JSON.parse(snap.segments);
    s.lines = JSON.parse(snap.lines);
    // trains keep their live position when they still run the same line
    const live = new Map(s.trains.map((t) => [t.id, t]));
    s.trains = (JSON.parse(snap.trains) as Train[]).map((t) => {
      const cur = live.get(t.id);
      return cur && cur.lineId === t.lineId ? { ...cur, cars: t.cars, up: t.up } : t;
    });
    s.money = snap.money;
    const c = s.city;
    for (const [i, b, f, v, d] of snap.cells) { c.btype[i] = b; c.floors[i] = f; c.variant[i] = v; c.built[i] = d; this.changedCells.add(i); }
    if (snap.cells.length) this.cityVersion++;
    this.rebuild();
  }

  private cellsOf(snap: Snapshot): Cell[] {
    const c = this.s.city;
    return snap.cells.map(([i]) => [i, c.btype[i], c.floors[i], c.variant[i], c.built[i]]);
  }

  undo(): string | null {
    const snap = this.undoStack.pop();
    if (!snap) return null;
    const redo = this.snapshot(snap.label);
    redo.cells = this.cellsOf(snap);
    this.restore(snap);
    this.redoStack.push(redo);
    return snap.label;
  }

  redo(): string | null {
    const snap = this.redoStack.pop();
    if (!snap) return null;
    const undo = this.snapshot(snap.label);
    undo.cells = this.cellsOf(snap);
    this.restore(snap);
    this.undoStack.push(undo);
    return snap.label;
  }

  private pay(cost: number) {
    if (this.s.mode !== 'organic' || cost <= 0) return;
    if (this.s.money < cost) throw new Error(`Not enough funds: needs $${(cost / 1e6).toFixed(1)}M`);
    this.s.money -= cost;
    this.s.today.costs += cost;
    this.s.today.capital = (this.s.today.capital ?? 0) + cost;
  }

  private refund(amount: number) {
    if (this.s.mode === 'organic') this.s.money += amount;
  }

  private demolishCells(cells: number[], snap?: Snapshot) {
    const c = this.s.city;
    let any = false;
    for (const i of cells.flatMap((j) => lotCells(c, j))) { // a 2x2 building comes down whole
      if (!c.floors[i]) continue;
      snap?.cells.push([i, c.btype[i], c.floors[i], c.variant[i], c.built[i]]);
      c.btype[i] = 0;
      c.floors[i] = 0;
      this.changedCells.add(i);
      any = true;
    }
    if (any) this.cityVersion++;
  }

  private stationOrThrow(id: number) {
    const st = this.s.stations.find((x) => x.id === id);
    if (!st) throw new Error('Unknown station');
    return st;
  }

  private newStationName(x: number, y: number): string {
    const c = this.s.city;
    const i = idx(Math.max(0, Math.min(MAP_SIZE - 1, Math.floor(x))), Math.max(0, Math.min(MAP_SIZE - 1, Math.floor(y))));
    const district = c.districts[c.district[i]];
    let water = false, park = false;
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
      const xx = Math.floor(x) + dx, yy = Math.floor(y) + dy;
      if (xx < 0 || yy < 0 || xx >= MAP_SIZE || yy >= MAP_SIZE) continue;
      const t = c.terrain[idx(xx, yy)];
      if (t === T.WATER) water = true;
      if (t === T.PARK || t === T.FOREST) park = true;
    }
    const r = new Rng(seedRng(this.s.seed + ':name:' + this.s.nameCounter++));
    return stationName(r, district?.name ?? 'Central', c.zone[i] || district?.zone || Z.RES, water, park, new Set(this.s.stations.map((x) => x.name)));
  }

  private addSegment(a: number, b: number, waypoints: Pt[], flip: boolean, kind: TrackKind, snap?: Snapshot, tier = 0) {
    if (a === b) throw new Error('Pick two different stations');
    if (findSegment(this.cache, a, b)) throw new Error('These stations are already connected');
    const A = this.stationOrThrow(a), B = this.stationOrThrow(b);
    const est = estimateTrack(this.s.city, segmentPath(A, B, waypoints, flip), kind, this.s.unlocks, this.s.mode === 'sandbox');
    if (est.errors.length) throw new Error(est.errors[0]);
    const upCost = SEGMENT_UPGRADE_COST.tier.slice(0, tier + 1).reduce((x, y) => x + y, 0) * est.length;
    this.pay(est.cost + upCost);
    this.demolishCells(est.demolish, snap);
    const seg = { id: this.s.nextId++, a, b, waypoints, flip, kind, tier, signal: 0, builtAt: this.s.time };
    this.s.segments.push(seg);
    this.cache = buildCache(this.s);
    return { seg, cost: est.cost + upCost };
  }

  private findLine(id: number) {
    const line = this.s.lines.find((l) => l.id === id);
    if (!line) throw new Error('Unknown line');
    return line;
  }

  private exec(cmd: Command, snap?: Snapshot): CommandResult {
    const s = this.s;
    switch (cmd.type) {
      case 'buildStation': {
        const { x, y } = cmd;
        if (s.stations.some((o) => Math.hypot(o.x - x, o.y - y) < 1.5)) throw new Error('Too close to another station');
        const est = estimateStation(s.city, x, y, cmd.level, s.unlocks, s.mode === 'sandbox');
        if (est.errors.length) throw new Error(est.errors[0]);
        const cost = cmd.kind === 'junction' ? est.cost * 0.3 : est.cost;
        this.pay(cost);
        this.demolishCells(est.demolish, snap);
        const id = s.nextId++;
        s.stations.push({ id, name: cmd.kind === 'junction' ? `Junction ${id}` : this.newStationName(x, y), x, y, kind: cmd.kind, level: cmd.level, up: defaultStationUp(), closedUntil: 0, builtAt: s.time });
        this.netDirty = true;
        return { ok: true, cost, id };
      }
      case 'insertStation': {
        const seg = s.segments.find((g) => g.id === cmd.seg);
        const pl = seg && this.cache.geom.get(seg.id);
        if (!seg || !pl) throw new Error('Unknown track');
        const at = projectOnPolyline(pl, cmd);
        if (at.s < 1.5 || at.s > pl.length - 1.5) throw new Error('Too close to another station');
        const r = this.exec({ type: 'buildStation', x: at.x, y: at.y, level: seg.kind, kind: 'station' }, snap);
        const id = r.id!;
        // split the track in two at the new station, keeping its upgrades and bends
        const before = seg.waypoints.filter((w) => projectOnPolyline(pl, w).s < at.s);
        const after = seg.waypoints.filter((w) => !before.includes(w));
        s.segments = s.segments.filter((g) => g !== seg);
        s.segments.push({ ...seg, b: id, waypoints: before }, { ...seg, id: s.nextId++, a: id, waypoints: after });
        for (const line of s.lines) {
          const n = line.stops;
          for (let i = 0; i < n.length; i++) {
            const j = (i + 1) % n.length;
            if (j === 0 && !line.loop) break;
            if ((n[i] === seg.a && n[j] === seg.b) || (n[i] === seg.b && n[j] === seg.a)) { n.splice(i + 1, 0, id); break; }
          }
        }
        this.cache = buildCache(s);
        this.netDirty = true;
        return { ok: true, cost: r.cost, id };
      }
      case 'moveStation': {
        const st = this.stationOrThrow(cmd.id);
        if (s.stations.some((o) => o.id !== st.id && Math.hypot(o.x - cmd.x, o.y - cmd.y) < 1.5)) throw new Error('Too close to another station');
        const est = estimateStation(s.city, cmd.x, cmd.y, st.level, s.unlocks, true);
        if (est.errors.length) throw new Error(est.errors[0]);
        if (s.mode !== 'sandbox' && !s.city.regionUnlocked[regionOf(Math.floor(cmd.x), Math.floor(cmd.y))]) throw new Error('Region is locked');
        const cost = est.cost * 0.25;
        this.pay(cost);
        this.demolishCells(est.demolish, snap);
        st.x = cmd.x;
        st.y = cmd.y;
        this.netDirty = true;
        return { ok: true, cost };
      }
      case 'renameStation': {
        const st = this.stationOrThrow(cmd.id);
        st.name = cmd.name.trim().slice(0, 40) || st.name;
        this.netVersion++;
        return { ok: true };
      }
      case 'upgradeStation': {
        const st = this.stationOrThrow(cmd.id);
        let cost: number;
        if (cmd.key === 'accessible') {
          if (st.up.accessible) throw new Error('Already step-free');
          cost = ACCESSIBLE_COST;
          this.pay(cost);
          st.up.accessible = true;
        } else if (cmd.key === 'depot') {
          if (st.up.depot) throw new Error('Already has a depot');
          cost = DEPOT_COST;
          this.pay(cost);
          st.up.depot = true;
        } else {
          const u = STATION_UPGRADES[cmd.key];
          const cur = st.up[cmd.key];
          if (cur >= u.max) throw new Error('Fully upgraded');
          cost = u.cost[cur + 1] * (st.level === 'tunnel' ? 1.6 : st.level === 'elevated' ? 1.25 : 1);
          this.pay(cost);
          st.up[cmd.key]++;
        }
        this.netDirty = true;
        return { ok: true, cost };
      }
      case 'demolishStation': {
        const st = this.stationOrThrow(cmd.id);
        const refund = estimateStation(s.city, st.x, st.y, st.level, s.unlocks, true).cost * 0.3;
        s.segments = s.segments.filter((g) => g.a !== st.id && g.b !== st.id);
        s.stations = s.stations.filter((x) => x.id !== st.id);
        for (const l of s.lines) l.stops = l.stops.filter((n) => n !== st.id);
        for (const t of s.trains) if (t.load[st.id]) { s.today.gaveUp += t.load[st.id]; delete t.load[st.id]; }
        delete s.waiting[st.id];
        this.refund(refund);
        this.cache = buildCache(s);
        this.repairLines();
        this.netDirty = true;
        return { ok: true, cost: -refund };
      }
      case 'buildSegment': {
        const { seg, cost } = this.addSegment(cmd.a, cmd.b, cmd.waypoints, cmd.flip, cmd.kind, snap);
        this.netDirty = true;
        return { ok: true, cost, id: seg.id };
      }
      case 'editSegment': {
        const seg = s.segments.find((g) => g.id === cmd.id);
        if (!seg) throw new Error('Unknown track');
        const est = estimateTrack(s.city, segmentPath(this.stationOrThrow(seg.a), this.stationOrThrow(seg.b), cmd.waypoints, cmd.flip), seg.kind, s.unlocks, s.mode === 'sandbox');
        if (est.errors.length) throw new Error(est.errors[0]);
        const cost = est.cost * 0.35;
        this.pay(cost);
        this.demolishCells(est.demolish, snap);
        seg.waypoints = cmd.waypoints;
        seg.flip = cmd.flip;
        this.netDirty = true;
        return { ok: true, cost };
      }
      case 'upgradeSegment': {
        const seg = s.segments.find((g) => g.id === cmd.id);
        if (!seg) throw new Error('Unknown track');
        const cur = seg[cmd.key];
        if (cur >= 2) throw new Error('Fully upgraded');
        if (cmd.key === 'signal' && !s.unlocks.includes(cur === 0 ? 'signal1' : 'signal2')) throw new Error('Signalling upgrade not unlocked yet');
        const cost = SEGMENT_UPGRADE_COST[cmd.key][cur + 1] * (this.cache.geom.get(seg.id)?.length ?? 1);
        this.pay(cost);
        seg[cmd.key]++;
        this.netDirty = true;
        return { ok: true, cost };
      }
      case 'demolishSegment': {
        const seg = s.segments.find((g) => g.id === cmd.id);
        if (!seg) throw new Error('Unknown track');
        s.segments = s.segments.filter((g) => g.id !== seg.id);
        this.cache = buildCache(s);
        this.repairLines();
        this.netDirty = true;
        return { ok: true };
      }
      case 'createLine': {
        const stops = cmd.stops;
        if (stops.length < 2) throw new Error('A line needs at least two stops');
        const stock = cmd.stock ?? 'light';
        const loop = !!cmd.loop && stops.length >= 3;
        let cost = this.ensureTrack(stops, cmd.kind, STOCK[stock].minTrackTier, snap, loop);
        const id = s.nextId++;
        const line: Line = {
          id, name: `Line ${lineName(s.lines.map((l) => l.name))}`, color: LINE_COLORS[s.lines.length % LINE_COLORS.length], livery: '#f4f1ea', stops: stops.slice(), loop,
          skip: [], stock, headwayPeak: 0, headwayOff: 0, nextDeparture: [0, 0],
        };
        s.lines.push(line);
        this.validateLine(line);
        cost += this.buyTrains(line, 2); // a new line comes with two trains
        this.netDirty = true;
        this.notice('good', `${line.name} opened.`);
        return { ok: true, cost, id };
      }
      case 'extendLine': {
        const line = this.findLine(cmd.id);
        if (line.loop) throw new Error('Loop lines cannot be extended');
        const end = cmd.atStart ? line.stops[0] : line.stops[line.stops.length - 1];
        const other = cmd.atStart ? line.stops[line.stops.length - 1] : line.stops[0];
        const nodes = cmd.nodes.filter((n) => n !== end);
        const closing = nodes.length > 0 && nodes[nodes.length - 1] === other && line.stops.length + nodes.length - 1 >= 3;
        const fresh = closing ? nodes.slice(0, -1) : nodes;
        if (fresh.some((n) => line.stops.includes(n))) throw new Error('A line cannot visit the same stop twice');
        if (!nodes.length) throw new Error('Nothing to extend');
        const walk = [end, ...nodes];
        const cost = this.ensureTrack(walk, cmd.kind, STOCK[line.stock].minTrackTier, snap, false);
        line.stops = cmd.atStart ? [...fresh.slice().reverse(), ...line.stops] : [...line.stops, ...fresh];
        if (closing) line.loop = true;
        this.validateLine(line);
        this.netDirty = true;
        return { ok: true, cost };
      }
      case 'editLine': {
        const line = this.findLine(cmd.id);
        const p = cmd.patch;
        if (p.name !== undefined) line.name = p.name.trim().slice(0, 32) || line.name;
        if (p.color) line.color = p.color;
        if (p.livery) line.livery = p.livery;
        if (p.headwayPeak !== undefined) line.headwayPeak = Math.max(0, Math.min(60, p.headwayPeak));
        if (p.headwayOff !== undefined) line.headwayOff = Math.max(0, Math.min(90, p.headwayOff));
        if (p.skip) line.skip = p.skip.filter((n) => line.loop || (n !== line.stops[0] && n !== line.stops[line.stops.length - 1]));
        if (p.loop !== undefined) {
          if (p.loop && !findSegment(this.cache, line.stops[0], line.stops[line.stops.length - 1])) throw new Error('Connect the two ends with track first');
          line.loop = p.loop && line.stops.length >= 3;
        }
        this.netDirty = true;
        return { ok: true };
      }
      case 'setLineStock': {
        const line = this.findLine(cmd.id);
        const spec = STOCK[cmd.stock];
        if (spec.unlock && !s.unlocks.includes(spec.unlock)) throw new Error(`${spec.name} is not unlocked yet`);
        if (line.stock === cmd.stock) throw new Error(`Already ${spec.name}`);
        const prev = line.stock;
        line.stock = cmd.stock;
        this.validateLine(line);
        let cost = 0;
        for (const t of s.trains.filter((x) => x.lineId === line.id)) {
          const cars = Math.max(spec.minCars, Math.min(spec.maxCars, t.cars, this.maxCars(line)));
          cost += cars * spec.carPrice - t.cars * STOCK[prev].carPrice * 0.4;
          t.cars = cars;
        }
        this.pay(Math.max(0, cost));
        this.netDirty = true;
        return { ok: true, cost };
      }
      case 'deleteLine': {
        const line = this.findLine(cmd.id);
        let refund = 0;
        for (const t of s.trains.filter((x) => x.lineId === line.id)) {
          refund += t.cars * STOCK[line.stock].carPrice * 0.5;
          this.dropLoad(t);
        }
        s.trains = s.trains.filter((x) => x.lineId !== line.id);
        s.lines = s.lines.filter((l) => l.id !== line.id);
        this.refund(refund);
        this.netDirty = true;
        return { ok: true, cost: -refund };
      }
      case 'buyTrains': {
        const cost = this.buyTrains(this.findLine(cmd.lineId), Math.max(1, Math.min(10, cmd.count)));
        return { ok: true, cost };
      }
      case 'sellTrain': {
        const t = s.trains.find((x) => x.id === cmd.id);
        if (!t) throw new Error('Unknown train');
        const line = s.lines.find((l) => l.id === t.lineId);
        const refund = t.cars * STOCK[line?.stock ?? 'light'].carPrice * 0.5;
        this.dropLoad(t);
        s.trains = s.trains.filter((x) => x !== t);
        this.refund(refund);
        this.routesDirty = true;
        return { ok: true, cost: -refund };
      }
      case 'upgradeTrains': {
        if (cmd.key === 'automation' && !s.unlocks.includes('automation')) throw new Error('Driverless operation not unlocked yet');
        let cost = 0;
        const ts = cmd.ids.map((id) => s.trains.find((x) => x.id === id)).filter((t): t is Train => !!t && t.up[cmd.key] < 3);
        if (cmd.key === 'automation') for (const t of ts) {
          const line = this.cache.lineById.get(t.lineId);
          if (line && !lineHasCBTC(this.cache, line)) throw new Error(`Driverless trains need CBTC signalling on all of ${line.name}`);
        }
        for (const t of ts) cost += trainUpgradeCost(cmd.key, t.up[cmd.key]) * t.cars;
        if (!ts.length) throw new Error('Nothing to upgrade');
        this.pay(cost);
        for (const t of ts) t.up[cmd.key]++;
        this.routesDirty = true;
        return { ok: true, cost };
      }
      case 'setCars': {
        let cost = 0;
        for (const id of cmd.ids) {
          const t = s.trains.find((x) => x.id === id);
          const line = t && s.lines.find((l) => l.id === t.lineId);
          if (!t || !line) continue;
          const spec = STOCK[line.stock];
          const max = Math.min(spec.maxCars, this.maxCars(line));
          if (cmd.cars > max) throw new Error(`${line.name} platforms only fit ${max} cars`);
          if (cmd.cars < spec.minCars) throw new Error(`${spec.name} needs at least ${spec.minCars} cars`);
          const diff = cmd.cars - t.cars;
          cost += diff > 0 ? diff * spec.carPrice : diff * spec.carPrice * 0.5;
          t.cars = cmd.cars;
        }
        if (cost > 0) this.pay(cost); else this.refund(-cost);
        return { ok: true, cost };
      }
      case 'reassignTrain': {
        const t = s.trains.find((x) => x.id === cmd.id);
        const line = this.findLine(cmd.lineId);
        if (!t) throw new Error('Unknown train');
        if (t.lineId === line.id) throw new Error('Already on this line');
        const from = s.lines.find((l) => l.id === t.lineId);
        if (from && from.stock !== line.stock) throw new Error(`Rolling stock differs (${STOCK[from.stock].name} vs ${STOCK[line.stock].name})`);
        if (t.cars > this.maxCars(line)) throw new Error(`Train is too long for ${line.name} platforms`);
        this.dropLoad(t);
        t.lineId = line.id;
        t.pattern = this.pickPattern(line);
        t.state = 'transfer';
        t.timer = 1800;
        t.pk = undefined;
        this.netDirty = true;
        return { ok: true };
      }
      case 'unlockRegion': {
        const c = s.city;
        if (c.regionUnlocked[cmd.region]) throw new Error('Already unlocked');
        const rx = cmd.region % REGIONS_PER_SIDE, ry = Math.floor(cmd.region / REGIONS_PER_SIDE);
        const adj = [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dy]) => {
          const x = rx + dx, y = ry + dy;
          return x >= 0 && y >= 0 && x < REGIONS_PER_SIDE && y < REGIONS_PER_SIDE && c.regionUnlocked[y * REGIONS_PER_SIDE + x];
        });
        if (!adj) throw new Error('Unlock a neighbouring region first');
        const count = c.regionUnlocked.filter(Boolean).length;
        let cost = 0;
        if (s.mode === 'organic') {
          if (this.derived.population < REGION_POP(count)) throw new Error(`Needs a population of ${REGION_POP(count).toLocaleString('en-US')}`);
          cost = REGION_COST(count);
          this.pay(cost);
        }
        c.regionUnlocked[cmd.region] = true;
        this.cityVersion++;
        this.notice('good', `Region ${regionLabel(cmd.region)} opened for construction.`, (rx + 0.5) * REGION_SIZE, (ry + 0.5) * REGION_SIZE);
        return { ok: true, cost };
      }
      case 'settings': {
        Object.assign(s.settings, cmd.patch);
        s.settings.fareLevel = Math.max(0.5, Math.min(2, s.settings.fareLevel));
        return { ok: true };
      }
      case 'batch': {
        const made: number[] = [];
        const fix = (n: number) => (n < 0 ? made[-n - 1] ?? n : n);
        let cost = 0, id: number | undefined;
        for (const sub of cmd.cmds) {
          const c = JSON.parse(JSON.stringify(sub)) as Record<string, unknown>;
          for (const k of ['a', 'b', 'id', 'lineId']) if (typeof c[k] === 'number') c[k] = fix(c[k] as number);
          for (const k of ['stops', 'nodes']) if (Array.isArray(c[k])) c[k] = (c[k] as number[]).map(fix);
          const r = this.exec(c as unknown as Command, snap);
          cost += r.cost ?? 0;
          if (r.id !== undefined) { made.push(r.id); id = r.id; }
        }
        return { ok: true, cost, id };
      }
      case 'applyGrant': {
        const g = s.grants;
        if (s.mode !== 'organic') throw new Error('Grants are only offered in organic mode');
        if (!GRANTS.some((x) => x.id === cmd.id)) throw new Error('Unknown grant');
        if (g.done.includes(cmd.id) || g.active.includes(cmd.id)) throw new Error('Already applied for this grant');
        if (g.active.length >= MAX_ACTIVE_GRANTS) throw new Error(`You can hold at most ${MAX_ACTIVE_GRANTS} grant applications at a time`);
        g.active.push(cmd.id);
        return { ok: true };
      }
      case 'renameCity': {
        s.city.name = cmd.name.trim().slice(0, 40) || s.city.name;
        return { ok: true };
      }
    }
  }

  /** Build any missing track between consecutive nodes. Returns cost. */
  private ensureTrack(nodes: number[], kind: TrackKind, tier: number, snap: Snapshot | undefined, loop: boolean): number {
    let cost = 0;
    const seq = loop ? [...nodes, nodes[0]] : nodes;
    for (let i = 1; i < seq.length; i++) {
      if (seq[i - 1] === seq[i]) throw new Error('Repeated stop');
      if (!findSegment(this.cache, seq[i - 1], seq[i])) cost += this.addSegment(seq[i - 1], seq[i], [], false, kind, snap, tier).cost;
    }
    return cost;
  }

  maxCars(line: Line): number {
    let m = 8;
    for (const n of line.stops) {
      const st = this.s.stations.find((x) => x.id === n);
      if (st && st.kind === 'station') m = Math.min(m, PLATFORM_CARS[st.up.platformLen]);
    }
    return m;
  }

  depotCapacity() {
    return 8 + 12 * this.s.stations.filter((x) => x.up.depot).length;
  }

  private validateLine(line: Line) {
    for (const n of [line.stops[0], line.stops[line.stops.length - 1]]) if (this.stationOrThrow(n).kind !== 'station') throw new Error('Lines must start and end at a station');
    if (new Set(line.stops).size !== line.stops.length) throw new Error('A line cannot visit the same stop twice');
    const spec = STOCK[line.stock];
    this.cache = buildCache(this.s);
    for (let i = 1; i < line.stops.length + (line.loop ? 1 : 0); i++) {
      const seg = findSegment(this.cache, line.stops[i - 1], line.stops[i % line.stops.length]);
      if (!seg) throw new Error('Stops are not connected by track');
      if (seg.tier < spec.minTrackTier) throw new Error(`${spec.name} needs ${['standard', 'upgraded', 'high-speed'][spec.minTrackTier]} track on every section`);
    }
    if (this.maxCars(line) < spec.minCars) throw new Error(`${spec.name} needs platforms for ${spec.minCars} cars`);
  }

  /** The least-served pattern, so trains alternate directions and express/all-stops runs. */
  private pickPattern(line: Line) {
    const n = Math.max(1, this.cache.patterns.get(line.id)?.length ?? (line.loop ? 2 : 1));
    const count = new Array<number>(n).fill(0);
    for (const t of this.s.trains) if (t.lineId === line.id && t.pattern < n) count[t.pattern]++;
    const min = Math.min(...count);
    return this.patternOrder(line, n).find((p) => count[p] === min)!;
  }

  /**
   * Order patterns are filled in. Express copies follow the all-stops ones (see linePatterns),
   * so alternate them: on a loop with skips, two trains give all-stops one way and express the other.
   */
  private patternOrder(line: Line, n: number): number[] {
    if (!line.skip.length || n < 2) return [...Array(n).keys()];
    const h = n / 2;
    return Array.from({ length: n }, (_, k) => (k % 2 ? h + (((k >> 1) + 1) % h) : k >> 1));
  }

  private buyTrains(line: Line, count: number): number {
    const spec = STOCK[line.stock];
    if (this.s.trains.length + count > this.depotCapacity()) throw new Error(`Depot capacity is ${this.depotCapacity()} trains: add a maintenance depot to a station`);
    const cars = Math.max(spec.minCars, Math.min(spec.maxCars, this.maxCars(line), spec.minCars + 1));
    // new trains match the upgrades the whole fleet already has, paid at the usual upgrade prices
    const { up, cost: upCost } = fleetUpgrades(this.s.trains.filter((t) => t.lineId === line.id), cars);
    const cost = (cars * spec.carPrice + upCost) * count;
    this.pay(cost);
    for (let i = 0; i < count; i++) {
      this.s.trains.push({ id: this.s.nextId++, lineId: line.id, pattern: this.pickPattern(line), leg: 0, pos: 0, v: 0, state: 'stored', timer: 0, cars, up: { ...up }, load: {}, odo: 0 });
    }
    this.netDirty = true;
    return cost;
  }

  /** After demolition, keep the longest connected run of each line. */
  private repairLines() {
    const s = this.s;
    for (const line of s.lines) {
      const runs: number[][] = [];
      let cur: number[] = [];
      for (const n of line.stops) {
        if (cur.length && !findSegment(this.cache, cur[cur.length - 1], n)) { runs.push(cur); cur = []; }
        cur.push(n);
      }
      if (cur.length) runs.push(cur);
      let best = runs.sort((a, b) => b.length - a.length)[0] ?? [];
      while (best.length && this.cache.stationById.get(best[0])?.kind !== 'station') best = best.slice(1);
      while (best.length && this.cache.stationById.get(best[best.length - 1])?.kind !== 'station') best = best.slice(0, -1);
      if (line.loop && (best.length !== line.stops.length || !findSegment(this.cache, best[0], best[best.length - 1]))) line.loop = false;
      line.stops = best;
      line.skip = line.skip.filter((n) => best.includes(n));
    }
    for (const l of s.lines.filter((x) => x.stops.length < 2)) {
      for (const t of s.trains.filter((x) => x.lineId === l.id)) this.refund(t.cars * STOCK[l.stock].carPrice * 0.5);
      s.trains = s.trains.filter((x) => x.lineId !== l.id);
      this.notice('warn', `${l.name} closed: no connected stops remain. Its trains were sold.`);
    }
    s.lines = s.lines.filter((l) => l.stops.length >= 2);
  }

  // ------------------------------------------------------------ queries
  waitingAt(stationId: number): number {
    let n = 0;
    for (const q of Object.values(this.s.waiting[stationId] ?? {})) for (const v of Object.values(q)) n += v;
    return n;
  }

  /** Packed train render data, TRAIN_STRIDE floats per visible train. */
  trainBuffer(): Float32Array {
    const out: number[] = [];
    for (const t of this.s.trains) {
      if (t.state === 'stored' || t.state === 'transfer') continue;
      const p = this.trainPos(t);
      const line = this.cache.lineById.get(t.lineId);
      if (!p || !line) continue;
      const legs = this.cache.patterns.get(t.lineId)![t.pattern].legs;
      const leg = legs[t.leg], back = legs[(t.leg - 1 + legs.length) % legs.length];
      // the previous leg lets the renderer draw rear cars still on the track behind
      out.push(p.x, p.y, p.angle, t.lineId, t.cars, loadOf(t) / trainCap(t, line.stock), ['run', 'dwell', 'hold', 'broken'].indexOf(t.state), leg.seg, t.id, leg.dir, t.pos, back.seg, back.dir);
    }
    return Float32Array.from(out);
  }
}

function lineName(existing: string[]): string {
  for (const ch of 'ABCDEFGHJKLMNPRSTUVWXYZ') if (!existing.includes(`Line ${ch}`)) return ch;
  return String(existing.length + 1);
}

export function regionLabel(r: number) {
  return `${'ABCD'[r % REGIONS_PER_SIDE]}${Math.floor(r / REGIONS_PER_SIDE) + 1}`;
}

export function describe(cmd: Command): string {
  switch (cmd.type) {
    case 'buildStation': return cmd.kind === 'junction' ? 'Build junction' : 'Build station';
    case 'insertStation': return 'Build infill station';
    case 'moveStation': return 'Move station';
    case 'renameStation': return 'Rename station';
    case 'upgradeStation': return 'Upgrade station';
    case 'demolishStation': return 'Demolish station';
    case 'buildSegment': return 'Build track';
    case 'editSegment': return 'Reroute track';
    case 'upgradeSegment': return 'Upgrade track';
    case 'demolishSegment': return 'Remove track';
    case 'createLine': return 'Open line';
    case 'extendLine': return 'Extend line';
    case 'editLine': return 'Edit line';
    case 'setLineStock': return 'Change rolling stock';
    case 'deleteLine': return 'Close line';
    case 'buyTrains': return 'Buy trains';
    case 'sellTrain': return 'Sell train';
    case 'upgradeTrains': return 'Upgrade trains';
    case 'setCars': return 'Change carriages';
    case 'reassignTrain': return 'Reassign train';
    case 'unlockRegion': return 'Unlock region';
    case 'settings': return 'Settings';
    case 'renameCity': return 'Rename city';
    case 'applyGrant': return 'Apply for grant';
    case 'batch': return cmd.label;
  }
}

export function b64(a: Uint8Array | Uint16Array): string {
  const bytes = new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

export function unb64(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
