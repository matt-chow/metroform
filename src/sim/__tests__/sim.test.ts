import { describe, expect, it } from 'vitest';
import { Sim } from '../sim';
import { Rng } from '../rng';
import { deserialize, serialize } from '../serialize';
import { T, MAP_SIZE, DAY, TICK, Z, MEGA_POP } from '../types';
import { centrality, idx, lotCells, raiseMegaTower, sprout } from '../worldgen';
import { lotPeople } from '../city';
import { octilinear, fillet } from '../geometry';
import { patternCycle } from '../net';
import { loadOf, trainCap, trainLen } from '../trains';
import { journeyPath } from '../routing';

/** Find buildable land near (x, y). */
function land(sim: Sim, x: number, y: number) {
  for (let r = 0; r < 20; r++) for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) {
    const xx = x + dx, yy = y + dy;
    if (sim.s.city.terrain[idx(xx, yy)] === T.LAND && !sim.s.stations.some((s) => Math.hypot(s.x - xx - 0.5, s.y - yy - 0.5) < 3)) return { x: xx + 0.5, y: yy + 0.5 };
  }
  throw new Error('no land');
}

function station(sim: Sim, x: number, y: number) {
  const p = land(sim, x, y);
  const r = sim.apply({ type: 'buildStation', x: p.x, y: p.y, level: 'surface', kind: 'station' });
  expect(r.error).toBeUndefined();
  return r.id!;
}

function starter(seed = 'test-seed') {
  const sim = Sim.create({ seed, mode: 'organic' });
  const c = MAP_SIZE / 2;
  const ids = [station(sim, c - 14, c), station(sim, c - 5, c - 2), station(sim, c + 4, c + 1), station(sim, c + 13, c - 1)];
  const r = sim.apply({ type: 'createLine', stops: ids, kind: 'surface' });
  expect(r.error).toBeUndefined();
  return { sim, ids, lineId: r.id! };
}

describe('geometry', () => {
  it('routes octilinearly', () => {
    const pts = octilinear([{ x: 0, y: 0 }, { x: 10, y: 4 }]);
    for (let i = 1; i < pts.length; i++) {
      const a = Math.atan2(pts[i].y - pts[i - 1].y, pts[i].x - pts[i - 1].x) / (Math.PI / 4);
      expect(Math.abs(a - Math.round(a))).toBeLessThan(1e-9);
    }
    expect(fillet(pts).length).toBeGreaterThan(pts.length);
  });
});

describe('world generation', () => {
  it('is reproducible from a seed', () => {
    const a = Sim.create({ seed: 'abc', mode: 'organic' }).s.city;
    const b = Sim.create({ seed: 'abc', mode: 'organic' }).s.city;
    const c = Sim.create({ seed: 'xyz', mode: 'organic' }).s.city;
    expect(a.name).toBe(b.name);
    expect((a.terrain.join() === b.terrain.join())).toBe(true);
    expect((a.floors.join() === b.floors.join())).toBe(true);
    expect((a.terrain.join() === c.terrain.join())).toBe(false);
    expect(a.terrain.some((t) => t === T.WATER)).toBe(true);
    expect(a.floors.some((f) => f > 0)).toBe(true);
  });
});

describe('simulation', () => {
  it('carries passengers and earns fares', () => {
    const { sim } = starter();
    sim.run(86400);
    const day = sim.s.stats[0];
    expect(day.trips).toBeGreaterThan(200);
    expect(day.revenue).toBeGreaterThan(0);
    expect(day.population).toBeGreaterThan(5000);
  });

  it('records trip demand by origin and destination, and rolls it over daily', () => {
    const { sim, ids } = starter();
    sim.run(DAY - (sim.s.time % DAY) + 12 * 3600); // into midday of the second day
    const wanted = (m: Map<string, number>) => [...m.values()].reduce((a, n) => a + n, 0);
    expect(wanted(sim.odDay)).toBeGreaterThan(sim.s.stats.at(-1)!.trips * 0.5);
    expect(wanted(sim.odToday)).toBeGreaterThan(0);
    for (const k of sim.odToday.keys()) {
      const [a, b] = k.split('.').map(Number);
      expect(a).not.toBe(b);
      expect(ids).toContain(a);
      expect(ids).toContain(b);
    }
  });

  it('traces the route a rider takes, including a change of line', () => {
    const { sim, ids, lineId } = starter();
    const c = MAP_SIZE / 2;
    const far = station(sim, c + 4, c + 12);
    const r2 = sim.apply({ type: 'createLine', stops: [ids[2], far], kind: 'surface' });
    expect(r2.error).toBeUndefined();
    if (sim.netDirty) sim.rebuild();
    const direct = journeyPath(sim.routes, sim.cache, ids[3], ids[0])!;
    expect(direct).toHaveLength(1);
    expect(direct[0]).toMatchObject({ lineId, from: ids[3], to: ids[0] });
    expect(direct[0].segs).toHaveLength(3);
    const change = journeyPath(sim.routes, sim.cache, ids[0], far)!;
    expect(change.map((l) => [l.from, l.to])).toEqual([[ids[0], ids[2]], [ids[2], far]]);
    expect(change[0].lineId).toBe(lineId);
    expect(change[1].lineId).toBe(r2.id);
    expect(journeyPath(sim.routes, sim.cache, ids[0], ids[0])).toBeNull();
  });

  it('is deterministic', () => {
    const a = starter('det').sim, b = starter('det').sim;
    a.run(40000); b.run(40000);
    expect(JSON.stringify(serialize(a.s).state)).toBe(JSON.stringify(serialize(b.s).state));
  });

  it('never lets trains overlap on the same track', () => {
    const { sim, lineId } = starter('overlap');
    sim.apply({ type: 'buyTrains', lineId, count: 5 });
    for (let k = 0; k < 4000; k++) {
      sim.step();
      if (k % 10) continue;
      const by = new Map<string, { pos: number; len: number }[]>();
      for (const t of sim.s.trains) {
        if (t.state === 'stored' || t.state === 'transfer' || t.state === 'dwell' || t.state === 'hold') continue; // platforms hold several
        const leg = sim.cache.patterns.get(t.lineId)![t.pattern].legs[t.leg];
        const key = `${leg.seg}:${leg.dir}`;
        if (!by.has(key)) by.set(key, []);
        by.get(key)!.push({ pos: t.pos, len: trainLen(t) });
      }
      for (const list of by.values()) {
        list.sort((p, q) => p.pos - q.pos);
        for (let i = 1; i < list.length; i++) expect(list[i].pos - list[i].len).toBeGreaterThanOrEqual(list[i - 1].pos - 1e-6);
      }
    }
  });

  it('adds each finished day into all-time line totals', () => {
    const { sim, lineId } = starter('totals');
    sim.apply({ type: 'buyTrains', lineId, count: 2 });
    sim.run(DAY - sim.s.time % DAY + 1);
    const t = sim.s.lineTotals![lineId];
    expect(t.trips).toBeGreaterThan(0);
    expect(t.trips).toBeCloseTo(sim.lineDay.get(lineId)!);
    expect(t.cost).toBeGreaterThan(0);
    const st = Object.values(sim.s.stationTotals!).reduce((a, x) => a + x.trips, 0);
    expect(st).toBeCloseTo(t.trips);
  });

  it('respects train capacity', () => {
    const { sim } = starter('cap');
    sim.run(3 * 3600);
    for (const t of sim.s.trains) expect(loadOf(t)).toBeLessThanOrEqual(trainCap(t, 'light') + 1e-6);
  });

  it('pays grants on completion, instantly if already met, two at a time', () => {
    const { sim, ids, lineId } = starter();
    expect(sim.apply({ type: 'applyGrant', id: 'basic' }).ok).toBe(true);
    expect(sim.apply({ type: 'applyGrant', id: 'fleet' }).ok).toBe(true);
    expect(sim.apply({ type: 'applyGrant', id: 'second' }).ok).toBe(false); // two already active
    const before = sim.s.money;
    const s5 = station(sim, MAP_SIZE / 2 + 22, MAP_SIZE / 2);
    expect(sim.apply({ type: 'extendLine', id: lineId, nodes: [s5], atStart: false, kind: 'surface' }).error).toBeUndefined();
    expect(sim.s.grants.done).toContain('basic');
    expect(sim.s.money).toBeGreaterThan(before + 30e6);
    const afterGrant = sim.s.money;
    sim.undo(); // undoing the extension keeps the grant money
    expect(sim.s.money).toBeGreaterThan(afterGrant - 30e6);
    expect(sim.apply({ type: 'applyGrant', id: 'basic' }).ok).toBe(false); // once only
    expect(sim.apply({ type: 'applyGrant', id: 'second' }).ok).toBe(true);
    sim.apply({ type: 'createLine', stops: [ids[0], ids[1]], kind: 'surface' });
    expect(sim.s.grants.done).toContain('second');
    expect(sim.s.grants.active).toEqual(['fleet']);
  });

  it('pays the weekly ridership subsidy per line by tier, then resets', () => {
    const { sim, lineId } = starter();
    sim.s.weekRiders = { [lineId]: 30000 };
    sim.s.time = Math.ceil(sim.s.time / (7 * DAY)) * 7 * DAY - TICK; // just before a week boundary
    const before = sim.s.money;
    sim.run(TICK);
    expect(sim.s.stats.at(-1)!.funding).toBeGreaterThanOrEqual(2.5e6);
    expect(sim.s.money).toBeGreaterThan(before + 2e6);
    expect(sim.s.weekRiders[lineId] ?? 0).toBeLessThan(100);
  });

  it('fast-forwards whole days on yesterday\'s numbers', () => {
    const { sim, lineId } = starter();
    sim.run(2 * DAY - (sim.s.time % DAY)); // two full simulated days
    const y = sim.s.stats.at(-1)!;
    expect(y.trips).toBeGreaterThan(0);
    const riders = sim.s.weekRiders[lineId] ?? 0;
    const t0 = performance.now();
    sim.skipDay();
    expect(performance.now() - t0).toBeLessThan(500);
    const d = sim.s.stats.at(-1)!;
    expect(sim.s.time % DAY).toBe(0);
    expect(d.day).toBe(y.day + 1);
    expect(d.trips).toBeCloseTo(y.trips, 0);
    expect(d.revenue).toBeCloseTo(y.revenue, 0);
    if (sim.s.time / DAY % 7 !== 0) expect(sim.s.weekRiders[lineId]).toBeGreaterThan(riders);
  });

  it('round-trips through save files', () => {
    const { sim } = starter('save');
    sim.run(20000);
    const file = JSON.parse(JSON.stringify(serialize(sim.s)));
    const loaded = new Sim(deserialize(file));
    loaded.run(5000);
    sim.run(5000);
    expect(loaded.s.today.trips).toBeCloseTo(sim.s.today.trips, 5);
    expect(() => deserialize({ format: 'nope' })).toThrow();
  });

  it('keeps at-grade track clear of buildings, and clears old saves on load', () => {
    const { sim } = starter('clear');
    sim.run(3 * 86400);
    const blocked = [...sim.cache.blocked];
    expect(blocked.length).toBeGreaterThan(10);
    for (const i of blocked) expect(sim.s.city.floors[i]).toBe(0);
    // a save from before the fix, with a building sitting on the track
    const st = deserialize(JSON.parse(JSON.stringify(serialize(sim.s))));
    st.city.btype[blocked[0]] = 1; st.city.floors[blocked[0]] = 5;
    expect(new Sim(st).s.city.floors[blocked[0]]).toBe(0);
  });

  it('supports undo and redo with refunds', () => {
    const { sim } = starter('undo');
    const money = sim.s.money;
    const p = land(sim, 50, 50);
    sim.apply({ type: 'buildStation', x: p.x, y: p.y, level: 'surface', kind: 'station' });
    expect(sim.s.money).toBeLessThan(money);
    expect(sim.undo()).toBe('Build station');
    expect(sim.s.money).toBe(money);
    expect(sim.s.stations.length).toBe(4);
    sim.redo();
    expect(sim.s.stations.length).toBe(5);
  });

  it('rejects unaffordable or invalid builds atomically', () => {
    const { sim, ids } = starter('invalid');
    const before = JSON.stringify(sim.s.lines);
    expect(sim.apply({ type: 'createLine', stops: [ids[0], ids[0]], kind: 'surface' }).ok).toBe(false);
    expect(sim.apply({ type: 'setLineStock', id: sim.s.lines[0].id, stock: 'heavy' }).ok).toBe(false); // locked
    sim.s.money = 0;
    expect(sim.apply({ type: 'buyTrains', lineId: sim.s.lines[0].id, count: 1 }).ok).toBe(false);
    expect(JSON.stringify(sim.s.lines)).toBe(before);
  });

  it('repairs lines when a station is demolished', () => {
    const { sim, ids, lineId } = starter('demolish');
    sim.apply({ type: 'demolishStation', id: ids[1] });
    const line = sim.s.lines.find((l) => l.id === lineId)!;
    expect(line.stops).toEqual([ids[2], ids[3]]);
    sim.run(3600);
  });

  it('adds an infill station to every line on the track', () => {
    const { sim, ids, lineId } = starter('infill');
    const seg = sim.s.segments.find((g) => (g.a === ids[1] && g.b === ids[2]) || (g.a === ids[2] && g.b === ids[1]))!;
    const pl = sim.cache.geom.get(seg.id)!;
    const mid = pl.pts[Math.floor(pl.pts.length / 2)];
    const r = sim.apply({ type: 'insertStation', seg: seg.id, x: mid.x + 0.3, y: mid.y });
    expect(r.error).toBeUndefined();
    expect(sim.s.lines.find((l) => l.id === lineId)!.stops).toEqual([ids[0], ids[1], r.id, ids[2], ids[3]]);
    expect(sim.s.segments.length).toBe(4);
    // both halves count as their own sections for rolling stock
    sim.s.unlocks.push('heavy');
    for (const g of sim.s.segments) g.tier = 1;
    for (const st of sim.s.stations) st.up.platformLen = 2;
    expect(sim.apply({ type: 'setLineStock', id: lineId, stock: 'heavy' }).error).toBeUndefined();
    sim.run(3600);
    expect(sim.undo()).toBe('Change rolling stock');
    expect(sim.undo()).toBe('Build infill station');
    expect(sim.s.lines.find((l) => l.id === lineId)!.stops).toEqual(ids);
  });

  it('runs express patterns and loops', () => {
    const { sim, ids, lineId } = starter('loop');
    sim.apply({ type: 'buyTrains', lineId, count: 2 });
    expect(sim.apply({ type: 'editLine', id: lineId, patch: { skip: [ids[1]] } }).ok).toBe(true);
    sim.step();
    // every other train runs express: the all-stops pattern still calls at the skipped stop
    const pats = sim.cache.patterns.get(lineId)!;
    expect(pats.length).toBe(2);
    expect(pats[0].legs.some((l) => l.to === ids[1] && l.stop)).toBe(true);
    expect(pats[1].legs.some((l) => l.to === ids[1] && l.stop)).toBe(false);
    // running through saves the braking and acceleration, not just the dwell
    const line = sim.s.lines.find((l) => l.id === lineId)!;
    expect(patternCycle(sim.cache, line, pats[0]) - patternCycle(sim.cache, line, pats[1])).toBeGreaterThan(2 * 35 + 20);
    // new trains join with the upgrades the whole fleet has
    const fleet = sim.s.trains.filter((t) => t.lineId === lineId);
    expect(sim.apply({ type: 'upgradeTrains', ids: fleet.map((t) => t.id), key: 'speed' }).ok).toBe(true);
    sim.apply({ type: 'buyTrains', lineId, count: 1 });
    expect(sim.s.trains[sim.s.trains.length - 1].up.speed).toBe(1);
    expect(new Set(sim.s.trains.filter((t) => t.lineId === lineId).map((t) => t.pattern))).toEqual(new Set([0, 1]));
    const r = sim.apply({ type: 'createLine', stops: [ids[0], ids[1], ids[2]], kind: 'surface', loop: true });
    expect(r.error).toBeUndefined();
    expect(sim.cache.patterns.get(r.id!)!.length).toBe(2);
    // a two-train loop given skips still runs an express (four patterns, not both trains on all-stops)
    expect(sim.apply({ type: 'editLine', id: r.id!, patch: { skip: [ids[1]] } }).ok).toBe(true);
    sim.step();
    expect(sim.s.trains.filter((t) => t.lineId === r.id).map((t) => t.pattern).sort()).toEqual([0, 3]);
    sim.run(6 * 3600);
    expect(sim.s.today.trips).toBeGreaterThan(0);
  });

  it('earns station retail income from boardings', () => {
    const { sim, ids } = starter('retail');
    sim.s.money = 1e9;
    for (const id of ids) expect(sim.apply({ type: 'upgradeStation', id, key: 'retail' }).ok).toBe(true);
    expect(sim.s.stations.find((x) => x.id === ids[0])!.up.retail).toBe(1);
    sim.run(6 * 3600);
    expect(sim.s.today.retail ?? 0).toBeGreaterThan(0);
    // a save from before retail loads with none
    const file = serialize(sim.s);
    for (const st of (file.state as { stations: { up: Record<string, unknown> }[] }).stations) delete st.up.retail;
    expect(deserialize(JSON.parse(JSON.stringify(file))).stations[0].up.retail).toBe(0);
  });

  it('tracks riders and running cost per train', () => {
    const { sim } = starter('per-train');
    sim.run(6 * 3600);
    const trains = [...sim.trainToday.values()];
    const lines = [...sim.lineBoard.values()].reduce((a, b) => a + b, 0);
    expect(lines).toBeGreaterThan(0);
    expect(trains.reduce((a, d) => a + d.on, 0)).toBeCloseTo(lines, 3);
    expect(trains.every((d) => d.cost > 0)).toBe(true);
    expect(sim.lastStop.size).toBeGreaterThan(0);
  });

  it('recovers from bankruptcy', () => {
    const { sim } = starter('broke');
    sim.s.money = -5e6;
    sim.run(86400);
    expect(sim.s.money).toBeGreaterThan(0);
    expect(sim.s.debt).toBeGreaterThan(0);
  });
});

describe('city buildings', () => {
  it('grows forests, civic and mixed-use buildings, with low-rise shops', () => {
    const sim = Sim.create({ seed: 'buildings', mode: 'zen' });
    sim.run(8 * 86400);
    const c = sim.s.city;
    const count = (b: number) => c.btype.filter((x) => x === b).length;
    expect(c.terrain.some((t) => t === T.FOREST)).toBe(true);
    for (let i = 0; i < c.terrain.length; i++) if (c.terrain[i] === T.FOREST) expect(c.zone[i]).toBe(Z.NONE); // woods only on undevelopable land
    expect(count(Z.MIX)).toBeGreaterThan(0);
    expect(count(Z.SCHOOL) + count(Z.CIVIC) + count(Z.HOSPITAL)).toBeGreaterThan(0);
    for (let i = 0; i < c.btype.length; i++) if (c.btype[i] === Z.COM) expect(c.floors[i]).toBeLessThanOrEqual(9);
    expect(lotPeople(Z.MIX, 4)).toEqual([3 * 120, 90]);
  });

  it('raises a 2x2 mega tower per million residents, and demolishes it whole', () => {
    const sim = Sim.create({ seed: 'tower', mode: 'sandbox' });
    const c = sim.s.city;
    expect(raiseMegaTower(c, MEGA_POP - 1, sim.rng, 0, new Set())).toEqual([]);
    const t = raiseMegaTower(c, MEGA_POP, sim.rng, 0, new Set());
    expect(t.length).toBe(4);
    expect(t.map((j) => c.variant[j] & 3)).toEqual([0, 1, 2, 3]);
    for (const j of t) { expect(c.btype[j]).toBe(Z.TOWER); expect(lotCells(c, j)).toEqual(t); }
    expect(raiseMegaTower(c, MEGA_POP * 1.5, sim.rng, 0, new Set())).toEqual([]);
    const corner = t[3];
    const r = sim.apply({ type: 'buildStation', x: (corner % MAP_SIZE) + 0.5, y: Math.floor(corner / MAP_SIZE) + 0.5, level: 'surface', kind: 'station' });
    expect(r.error).toBeUndefined();
    for (const j of t) expect(c.floors[j]).toBe(0);
  });

  it('builds 3x3 arenas downtown, and demolishes them whole', () => {
    const sim = Sim.create({ seed: 'arena', mode: 'sandbox' });
    const c = sim.s.city;
    const N = MAP_SIZE;
    const always = { next: () => 0, int: (a: number) => a } as unknown as Rng;
    const free = (x: number, y: number) => [0, 1, 2].every((dy) => [0, 1, 2].every((dx) => { const j = idx(x + dx, y + dy); return !c.btype[j] && c.terrain[j] === T.LAND && c.zone[j]; }));
    let at = -1;
    for (let i = 0; i < N * N && at < 0; i++) if (c.zone[i] === Z.ENT && centrality(c, i) > 0.5 && free(i % N, Math.floor(i / N))) at = i;
    expect(at).toBeGreaterThanOrEqual(0);
    const cells = sprout(c, at % N, Math.floor(at / N), centrality(c, at), always, 0, new Set());
    expect(cells.length).toBe(9);
    for (const j of cells) { expect(c.btype[j]).toBe(Z.STADIUM); expect(lotCells(c, j)).toEqual(cells); }
    const r = sim.apply({ type: 'buildStation', x: (cells[8] % N) + 0.5, y: Math.floor(cells[8] / N) + 0.5, level: 'surface', kind: 'station' });
    expect(r.error).toBeUndefined();
    for (const j of cells) expect(c.floors[j]).toBe(0);
  });

  it('brings v1 saves up to date: forests, low-rise shops and mixed use', () => {
    const sim = Sim.create({ seed: 'oldsave', mode: 'zen' });
    sim.run(4 * 86400);
    const c = sim.s.city;
    for (let i = 0; i < c.terrain.length; i++) {
      if (c.terrain[i] === T.FOREST) c.terrain[i] = T.PARK;
      if (c.btype[i] === Z.MIX) c.btype[i] = Z.RES;
      if (c.btype[i] === Z.COM) c.floors[i] = 12;
    }
    const file = JSON.parse(JSON.stringify(serialize(sim.s)));
    file.version = 1;
    const up = deserialize(file).city;
    file.version = 2; // stamped current before forests existed
    expect(deserialize(file).city.terrain.includes(T.FOREST)).toBe(true);
    expect(up.terrain.some((t) => t === T.FOREST)).toBe(true);
    expect(up.btype.some((b) => b === Z.MIX)).toBe(true);
    for (let i = 0; i < up.btype.length; i++) {
      if (up.btype[i] === Z.COM) expect(up.floors[i]).toBeLessThanOrEqual(6);
      if (up.terrain[i] === T.FOREST) expect(up.btype[i]).toBe(0);
    }
  });
});
