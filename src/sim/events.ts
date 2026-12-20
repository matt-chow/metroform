import type { Sim } from './sim';
import { ActiveEvent, DAY, Z } from './types';

const fmtH = (t: number) => `${String(Math.floor((t % DAY) / 3600)).padStart(2, '0')}:00`;

/** Hourly: expire old events, occasionally schedule a new one. */
export function updateEvents(sim: Sim) {
  const s = sim.s;
  const r = sim.rng;
  s.events = s.events.filter((e) => e.end > s.time);
  if (!s.settings.events || s.events.length >= 2 || r.next() > 0.07) return;
  const hourNow = Math.floor((s.time % DAY) / 3600);
  const weekend = Math.floor(s.time / DAY) % 7 >= 5;
  const served = s.stations.filter((st) => st.kind === 'station' && (sim.cache.linesAt.get(st.id)?.length ?? 0) > 0);
  if (served.length < 2) return;
  const zoneNear = (z: number) => served.filter((st) => {
    const c = sim.derived.catchment.get(st.id);
    return c && c.jobs[z] > 200;
  });
  const dayStart = Math.floor(s.time / DAY) * DAY;
  const at = (h: number) => (h > hourNow + 1 ? dayStart + h * 3600 : dayStart + DAY + h * 3600);
  const options: (() => ActiveEvent | null)[] = [
    () => {
      const st = r.pick(zoneNear(Z.ENT).length ? zoneNear(Z.ENT) : served);
      const start = at(19);
      return { id: 0, kind: 'concert', station: st.id, x: st.x, y: st.y, start, end: start + 4 * 3600, mult: 5, label: `Concert near ${st.name}` };
    },
    () => {
      const st = r.pick(served);
      const start = at(weekend ? 14 : 19);
      return { id: 0, kind: 'match', station: st.id, x: st.x, y: st.y, start, end: start + 3 * 3600, mult: 6, label: `Big match near ${st.name}` };
    },
    () => {
      const list = zoneNear(Z.OFF);
      if (!list.length) return null;
      const st = r.pick(list);
      const start = at(9);
      return { id: 0, kind: 'conference', station: st.id, x: st.x, y: st.y, start, end: start + 8 * 3600, mult: 2.5, label: `Conference at ${st.name}` };
    },
    () => {
      const st = r.pick(served);
      const start = at(11);
      return { id: 0, kind: 'festival', station: st.id, x: st.x, y: st.y, start, end: start + 9 * 3600, mult: 3, label: `Street festival around ${st.name}` };
    },
    () => {
      if (served.length < 4 || sim.s.mode === 'zen') return null;
      const st = r.pick(served);
      const start = s.time;
      return { id: 0, kind: 'closure', station: st.id, x: st.x, y: st.y, start, end: start + r.int(3, 6) * 3600, mult: 0, label: `${st.name} closed for maintenance` };
    },
    () => {
      const start = at(10);
      return { id: 0, kind: 'heatwave', x: 64, y: 64, start, end: start + 10 * 3600, mult: 0.85, label: 'Heatwave: fewer people travelling' };
    },
  ];
  const ev = r.pick(options)();
  if (!ev) return;
  ev.id = s.nextId++;
  s.events.push(ev);
  if (ev.kind === 'closure' && ev.station !== undefined) {
    const st = s.stations.find((x) => x.id === ev.station);
    if (st) { st.closedUntil = ev.end; sim.netDirty = true; }
  }
  sim.notice('event', `${ev.label}, ${fmtH(ev.start)}–${fmtH(ev.end)}.`, ev.x, ev.y);
}

