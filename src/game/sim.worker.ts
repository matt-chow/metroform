/// <reference lib="webworker" />
import { Sim } from '../sim/sim';
import { journeyPath } from '../sim/routing';
import { deserialize, serialize } from '../sim/serialize';
import { DAY, TICK } from '../sim/types';
import { loadOf, trainCap } from '../sim/trains';
import { BASE_RATE, FAST_SPEED, type FromWorker, type ToWorker } from './protocol';

const FAST_LOCKED = 'Building is paused while fast-forwarding. Pick a normal speed to make changes.';
let sim: Sim | null = null;
let speed = 0;
let acc = 0;
let last = performance.now();
let sentNet = -1, sentCity = -1, lastInfo = 0, sentAccess = -1;

const post = (m: FromWorker, transfer: Transferable[] = []) => (self as DedicatedWorkerGlobalScope).postMessage(m, transfer);

function start(s: Sim) {
  sim = s;
  speed = 0;
  sentNet = sentCity = sentAccess = -1;
  const c = s.s.city;
  post({ type: 'init', init: { seed: s.s.seed, mode: s.s.mode, terrain: c.terrain.slice(), zone: c.zone.slice(), district: c.district.slice(), districts: c.districts } });
  publish(true);
}

function publish(force = false) {
  if (!sim) return;
  const s = sim.s;
  if (sim.netDirty) sim.rebuild();
  if (sim.netVersion !== sentNet) {
    sentNet = sim.netVersion;
    const maxCars: Record<number, number> = {};
    for (const l of s.lines) maxCars[l.id] = sim.maxCars(l);
    post({
      type: 'net', net: {
        stations: s.stations, segments: s.segments, lines: s.lines, unlocks: s.unlocks, settings: s.settings, netVersion: sim.netVersion,
        trains: s.trains.map((t) => {
          const line = sim!.cache.lineById.get(t.lineId);
          return { id: t.id, lineId: t.lineId, pattern: t.pattern, state: t.state, cars: t.cars, up: t.up, odo: t.odo, load: loadOf(t), cap: line ? trainCap(t, line.stock) : 0 };
        }),
        undo: sim.undoStack.at(-1)?.label ?? null, redo: sim.redoStack.at(-1)?.label ?? null, depotCapacity: sim.depotCapacity(), maxCars,
      },
    });
  }
  if (sim.cityVersion !== sentCity) {
    sentCity = sim.cityVersion;
    const c = s.city;
    const changed = [...sim.changedCells];
    sim.changedCells.clear();
    post({ type: 'city', city: { name: c.name, btype: c.btype.slice(), floors: c.floors.slice(), variant: c.variant.slice(), built: c.built.slice(), regionUnlocked: c.regionUnlocked.slice(), cityVersion: sim.cityVersion, changed } });
  }
  const now = performance.now();
  if (force || now - lastInfo > 500) {
    lastInfo = now;
    const d = sim.derived;
    const waiting: Record<number, number> = {}, catchment: Record<number, typeof d.catchment extends Map<number, infer C> ? C : never> = {};
    for (const st of s.stations) waiting[st.id] = sim.waitingAt(st.id);
    // riders queued at a station by their final destination, summed over the services they wait for
    const wait = new Map<string, number>();
    for (const [sid, queues] of Object.entries(s.waiting)) for (const q of Object.values(queues)) for (const [dest, n] of Object.entries(q)) wait.set(`${sid}.${dest}`, (wait.get(`${sid}.${dest}`) ?? 0) + n);
    // shortcut: only the 300 biggest pairs reach the UI, so a quiet station's own pairs can be missing in a large network
    const top = (m: Map<string, number>) => [...m].filter(([, n]) => n >= 0.1).sort((x, y) => y[1] - x[1]).slice(0, 300).map(([k, n]) => [...k.split('.').map(Number), n] as [number, number, number]);
    for (const [k, v] of d.catchment) catchment[k] = v;
    const key = sim.netVersion * 1e6 + sim.cityVersion;
    const sendAccess = key !== sentAccess;
    sentAccess = key;
    post({
      type: 'info', info: {
        today: s.today, stats: s.stats, notices: s.notices, events: s.events, debt: s.debt, waiting, waitingTo: top(wait), tripsToday: top(sim.odToday), tripsYesterday: top(sim.odDay),
        boardings: Object.fromEntries(sim.stationBoard), crowd: Object.fromEntries(sim.crowd), segFlow: Object.fromEntries(sim.segFlow),
        headway: Object.fromEntries(sim.routes.headway), catchment, population: d.population, jobs: d.jobs, coveredPop: d.coveredPop,
        access: sendAccess ? d.access.slice() : new Float32Array(0), covered: sendAccess ? d.covered.slice() : new Uint8Array(0), changes: s.changes,
        grants: s.grants, grantProgress: sim.grantMetrics(), weekRiders: s.weekRiders,
        lineToday: Object.fromEntries(sim.lineBoard), lineYesterday: Object.fromEntries(sim.lineDay),
        xferToday: Object.fromEntries(sim.lineXfer), xferYesterday: Object.fromEntries(sim.lineXferDay), lineTotals: s.lineTotals ?? {},
        stationToday: Object.fromEntries(sim.stationToday), stationYesterday: Object.fromEntries(sim.stationDay), stationTotals: s.stationTotals ?? {},
        trainToday: Object.fromEntries(sim.trainToday), trainYesterday: Object.fromEntries(sim.trainDay), lastStop: Object.fromEntries(sim.lastStop),
      },
    });
  }
  // net view carries train states; refresh it periodically so inspectors stay live
  if (force) sentNet = -1;
}

let lastNetRefresh = 0;
setInterval(() => {
  const now = performance.now();
  const dt = Math.min(0.25, (now - last) / 1000);
  last = now;
  if (!sim) return;
  if (speed === FAST_SPEED) {
    // fast-forward: whole days at once, no train simulation
    acc += dt * speed * BASE_RATE;
    const left = DAY - (sim.s.time % DAY);
    if (acc >= left) { sim.skipDay(); acc = Math.min(acc - left, DAY); sentNet = -1; }
  } else if (speed > 0) {
    acc += dt * speed * BASE_RATE;
    let n = 0;
    while (acc >= TICK && n < 400) { sim.step(); acc -= TICK; n++; }
    if (n >= 400) acc = 0;
    if (now - lastNetRefresh > 1000) { lastNetRefresh = now; sentNet = -1; }
  }
  publish();
  const trains = sim.trainBuffer();
  post({ type: 'frame', frame: { time: sim.s.time, money: sim.s.money, trains, speed } }, [trains.buffer]);
}, 16);

self.onmessage = (e: MessageEvent<ToWorker>) => {
  const m = e.data;
  try {
    switch (m.type) {
      case 'new': start(Sim.create(m.opts)); break;
      case 'load': start(new Sim(deserialize(m.save))); break;
      case 'speed': speed = m.speed; break;
      case 'cmd': {
        if (!sim) return;
        // fast-forward replays yesterday's network, so building and upgrades wait until it's off
        const res = speed === FAST_SPEED && m.cmd.type !== 'settings' && m.cmd.type !== 'renameCity'
          ? { ok: false, error: FAST_LOCKED } : sim.apply(m.cmd);
        publish(true);
        post({ type: 'result', req: m.req, res });
        break;
      }
      case 'undo': case 'redo': {
        if (!sim) return;
        if (speed === FAST_SPEED) { post({ type: 'result', req: m.req, res: { ok: false, error: FAST_LOCKED } }); break; }
        const label = m.type === 'undo' ? sim.undo() : sim.redo();
        publish(true);
        post({ type: 'result', req: m.req, res: { ok: !!label, label } });
        break;
      }
      case 'save': if (sim) post({ type: 'saved', req: m.req, save: serialize(sim.s) }); break;
      case 'history': if (sim) post({ type: 'history', req: m.req, frames: sim.s.history }); break;
      case 'journey': post({ type: 'journey', req: m.req, legs: sim ? journeyPath(sim.routes, sim.cache, m.a, m.b) : null }); break;
    }
  } catch (err) {
    post({ type: 'error', message: err instanceof Error ? err.message : String(err) });
  }
};
