import type { Sim } from './sim';
import { occKey, Pattern } from './net';
import { effectiveHeadway } from './routing';
import { KMH, MS2, PLATFORMS, SIGNAL_MARGIN, STOCK, Train, TRACK_SPEED } from './types';

export const trainLen = (t: Train) => t.cars * 0.22;
export const trainCap = (t: Train, stock: keyof typeof STOCK) => t.cars * STOCK[stock].carCap;
export const loadOf = (t: Train) => { let n = 0; for (const v of Object.values(t.load)) n += v; return n; };
export const generation = (t: Train) => 1 + Math.floor(Object.values(t.up).reduce((a, b) => a + b, 0) / 5);
const segKey = (seg: number, dir: number) => seg * 2 + (dir > 0 ? 0 : 1);

/** One fixed step of train movement, stops and dispatch. */
export function stepTrains(sim: Sim, dt: number) {
  const { s, cache } = sim;
  const occ = new Map<number, Train[]>(); // track direction -> trains on it
  const atNode = new Map<number, number>(); // node -> trains occupying platforms
  for (const t of s.trains) {
    if (t.state === 'stored' || t.state === 'transfer') continue;
    const pat = cache.patterns.get(t.lineId)?.[t.pattern];
    const leg = pat?.legs[t.leg];
    if (!leg) continue;
    const k = segKey(leg.seg, leg.dir);
    if (!occ.has(k)) occ.set(k, []);
    occ.get(k)!.push(t);
    if (t.state === 'dwell' || t.state === 'hold') atNode.set(leg.to, (atNode.get(leg.to) ?? 0) + 1);
  }
  const leaderPos = (k: number, after: number, self: Train): Train | undefined => {
    let best: Train | undefined;
    // trains at a platform are off the running track: arrivals take another platform or pass through
    for (const o of occ.get(k) ?? []) if (o !== self && o.state !== 'dwell' && o.state !== 'hold' && o.pos > after - 1e-6 && (!best || o.pos < best.pos) && !(o.pos === after && o.id > self.id)) best = o;
    return best;
  };

  for (const t of s.trains) {
    if (t.state === 'transfer') {
      t.timer -= dt;
      if (t.timer <= 0) t.state = 'stored';
      continue;
    }
    if (t.state === 'stored') continue;
    const line = cache.lineById.get(t.lineId);
    const pat = cache.patterns.get(t.lineId)?.[t.pattern];
    if (!line || !pat) { t.state = 'stored'; continue; }
    const leg = pat.legs[t.leg];
    if (!leg) { sim.storeTrain(t); continue; }
    if (t.pos > leg.length) t.pos = leg.length;
    const spec = STOCK[line.stock];
    const seg = cache.segById.get(leg.seg)!;
    const margin = SIGNAL_MARGIN[seg.signal];

    if (t.state === 'broken') {
      t.timer -= dt;
      if (t.timer <= 0) { t.state = 'run'; sim.notice('info', `${line.name} train ${t.id} is moving again`); }
      continue;
    }
    if (t.state === 'dwell') {
      t.timer -= dt;
      if (t.timer > 0) continue;
      if (t.leg === pat.terminusLeg) { t.state = 'hold'; t.timer = 0; }
      else { tryDepart(t, pat); continue; }
    }
    if (t.state === 'hold') {
      if (sim.shouldStore(t, line)) { sim.storeTrain(t); continue; }
      const nd = line.nextDeparture[t.pattern] ?? 0;
      if (s.time >= nd) {
        if (tryDepart(t, pat)) {
          const fleet = sim.activeCount(line.id, t.pattern);
          const hw = effectiveHeadway(line, fleet, sim.cycle(line.id, t.pattern), s.time);
          line.nextDeparture[t.pattern] = Math.max(s.time, nd) + hw;
        }
      }
      continue;
    }

    // --- running
    const L = leg.length;
    const vmax = Math.min(spec.vmax * (1 + 0.1 * t.up.speed), TRACK_SPEED[seg.tier]) * KMH;
    const acc = spec.accel * (1 + 0.1 * t.up.accel) * MS2;
    const brk = spec.brake * (1 + 0.1 * t.up.accel) * MS2;
    const k = segKey(leg.seg, leg.dir);
    const st = cache.stationById.get(leg.to)!;
    const stops = leg.stop && st.closedUntil <= s.time;
    let obstacle: number;
    const lead = leaderPos(k, t.pos, t);
    const full = (atNode.get(leg.to) ?? 0) >= PLATFORMS[st.up.platforms];
    if (lead) obstacle = lead.pos - trainLen(lead) - margin;
    else if (full && (stops || st.kind === 'station')) obstacle = L - 0.5; // every platform track taken
    else if (stops) obstacle = L;
    else {
      const nl = pat.legs[(t.leg + 1) % pat.legs.length];
      const nk = segKey(nl.seg, nl.dir);
      const nlead = leaderPos(nk, 0, t);
      obstacle = nlead ? L + nlead.pos - trainLen(nlead) - SIGNAL_MARGIN[cache.segById.get(nl.seg)!.signal] : L + nl.length;
    }
    let vTarget = Math.min(vmax, Math.sqrt(2 * brk * Math.max(0, obstacle - t.pos)));
    // switches and passing through stations limit speed at the node
    const degree = cache.adj.get(leg.to)?.length ?? 2;
    if (!stops && (degree > 2 || st.kind === 'station')) {
      const vsw = [40, 60, 85][st.up.interchange] * KMH * (degree > 2 ? 1 : 1.6);
      vTarget = Math.min(vTarget, Math.sqrt(vsw * vsw + 2 * brk * Math.max(0, L - t.pos)));
    }
    if (t.v < vTarget) t.v = Math.min(vTarget, t.v + acc * dt);
    else t.v = vTarget;
    let move = t.v * dt;
    if (t.pos + move > obstacle) { move = Math.max(0, obstacle - t.pos); t.v = Math.min(t.v, move / dt); }
    t.pos += move;
    t.odo += move;
    sim.runningCost(t, line, move * 0.1, dt);
    if (sim.maybeBreak(t, line, move * 0.1)) continue;

    if (t.pos >= L - 1e-3) {
      if (stops) {
        if (lead) continue;
        t.pos = L;
        t.v = 0;
        t.state = 'dwell';
        atNode.set(leg.to, (atNode.get(leg.to) ?? 0) + 1);
        t.timer = sim.serveStop(t, line, occKey(line.id, t.pattern, t.leg), leg.to);
      } else {
        // pass through onto the next leg
        const over = t.pos - L;
        const arr = occ.get(k);
        if (arr) arr.splice(arr.indexOf(t), 1);
        t.leg = (t.leg + 1) % pat.legs.length;
        t.pos = over;
        const nl = pat.legs[t.leg];
        const nk = segKey(nl.seg, nl.dir);
        if (!occ.has(nk)) occ.set(nk, []);
        occ.get(nk)!.push(t);
      }
    }
  }

  function tryDepart(t: Train, pat: Pattern): boolean {
    const cur = pat.legs[t.leg];
    const nextIdx = (t.leg + 1) % pat.legs.length;
    const nl = pat.legs[nextIdx];
    const nk = segKey(nl.seg, nl.dir);
    const blocker = leaderPos(nk, 0, t);
    const margin = SIGNAL_MARGIN[cache.segById.get(nl.seg)!.signal];
    if (blocker && blocker.pos - trainLen(blocker) - margin < 0.3) return false; // held at signal
    const arr = occ.get(segKey(cur.seg, cur.dir));
    if (arr) arr.splice(arr.indexOf(t), 1);
    atNode.set(cur.to, Math.max(0, (atNode.get(cur.to) ?? 1) - 1));
    t.leg = nextIdx;
    t.pos = 0;
    t.v = 0;
    t.state = 'run';
    if (!occ.has(nk)) occ.set(nk, []);
    occ.get(nk)!.push(t);
    return true;
  }
}
