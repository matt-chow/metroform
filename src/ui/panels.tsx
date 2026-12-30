import { useState, type ReactNode } from 'react';
import {
  ACCESSIBLE_COST, DEPOT_COST, REGION_COST, REGION_POP, SEGMENT_UPGRADE_COST, STATION_UPGRADES, RETAIL_DESC, RETAIL_SHARE, RETAIL_SPEND, lineHasCBTC, trainUpgradeCost, fleetUpgrades,
} from '../sim/net';
import { LINE_COLORS, regionLabel, type Command } from '../sim/sim';
import {
  MAP_SIZE, PLATFORM_CARS, SIGNAL_NAMES, STOCK, TRACK_NAMES, TRAIN_UPGRADE_KEYS, ZONE_NAMES, type Line, type StockId, type TrainUpgrades,
} from '../sim/types';
import { lotPeople } from '../sim/city';
import { lotCells } from '../sim/worldgen';
import type { ClientState } from '../game/client';
import type { Selection, ToolController } from './tools';
import type { JourneyLeg } from '../sim/routing';
import { money, num, pct, trainMoney } from './format';

const UPGRADE_INFO: Record<keyof TrainUpgrades, [string, string]> = {
  speed: ['Traction', 'Higher top speed'],
  accel: ['Acceleration', 'Faster starts and stops'],
  doors: ['Wide doors', 'Shorter dwell times'],
  comfort: ['Comfort', 'Riders tolerate longer trips'],
  reliability: ['Reliability', 'Fewer breakdowns'],
  efficiency: ['Efficiency', 'Lower running costs'],
  automation: ['Automation', 'Driverless: cuts staffing (needs CBTC)'],
};

/** Why driverless operation can't be bought yet, if it can't. */
function automationBlock(k: keyof TrainUpgrades, line: Line | undefined, s: ClientState): string | undefined {
  if (k !== 'automation') return undefined;
  if (!s.net!.unlocks.includes('automation')) return 'Not unlocked yet';
  if (line && !lineHasCBTC(s.cache!, line)) return 'Needs CBTC signalling on every section of the line';
  return undefined;
}

interface P { s: ClientState; tools: ToolController; free: boolean }

function Panel({ title, accent, onClose, children, sub }: { title: ReactNode; accent?: string; onClose: () => void; children: ReactNode; sub?: ReactNode }) {
  return (
    <aside className="inspector panel" aria-label="Inspector">
      <header>
        {accent && <span className="swatch" style={{ background: accent }} />}
        <div className="title-wrap">
          <div className="title">{title}</div>
          {sub && <div className="sub">{sub}</div>}
        </div>
        <button className="icon-btn" onClick={onClose} aria-label="Close inspector" title="Close (Esc)">×</button>
      </header>
      <div className="body">{children}</div>
    </aside>
  );
}

const Stat = ({ k, v, warn }: { k: string; v: ReactNode; warn?: boolean }) => (
  <div className={`stat${warn ? ' warn' : ''}`}><span>{k}</span><b>{v}</b></div>
);

function Upgrade({ name, value, cost, disabled, onBuy, free, reason }: { name: string; value: string; cost: number | null; disabled?: boolean; onBuy: () => void; free: boolean; reason?: string }) {
  return (
    <div className="upgrade">
      <div><div className="u-name">{name}</div><div className="u-val">{value}</div></div>
      {cost === null ? <span className="maxed">Max</span> : (
        <button className="btn small" disabled={disabled} onClick={onBuy} title={reason}>{free ? 'Upgrade' : money(cost)}</button>
      )}
    </div>
  );
}

function EditableName({ value, onSave, label }: { value: string; onSave: (v: string) => void; label: string }) {
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <input
      className="name-input" aria-label={label} value={draft ?? value} maxLength={40}
      onChange={(e) => setDraft(e.target.value)} onFocus={() => setDraft(value)}
      onBlur={() => { if (draft !== null && draft.trim() && draft !== value) onSave(draft); setDraft(null); }}
      onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); if (e.key === 'Escape') { setDraft(null); (e.target as HTMLInputElement).blur(); } }}
    />
  );
}

function LineChips({ ids, s, tools }: { ids: number[]; s: ClientState; tools: ToolController }) {
  return (
    <div className="chips">
      {ids.map((id) => {
        const l = s.cache?.lineById.get(id);
        return l ? <button key={id} className="chip" onClick={() => tools.select({ kind: 'line', id })}><i style={{ background: l.color }} />{l.name}</button> : null;
      })}
    </div>
  );
}

export function Inspector({ selection, ...p }: P & { selection: Selection }) {
  if (!selection || !p.s.net || !p.s.cache) return null;
  switch (selection.kind) {
    case 'station': return <StationPanel id={selection.id} {...p} />;
    case 'segment': return <SegmentPanel id={selection.id} {...p} />;
    case 'line': return <LinePanel id={selection.id} {...p} />;
    case 'train': return <TrainPanel id={selection.id} {...p} />;
    case 'building': return <BuildingPanel cell={selection.cell} {...p} />;
    case 'region': return <RegionPanel region={selection.region} {...p} />;
    case 'journey': return <JourneyPanel {...selection} {...p} />;
  }
}

// shortcut: the route is fetched once when picked, so it goes stale if the network changes while it is shown
function JourneyPanel({ from, to, legs, s, tools }: P & { from: number; to: number; legs: JourneyLeg[] }) {
  const name = (id: number) => s.cache!.stationById.get(id)?.name ?? '?';
  return (
    <Panel title={`${name(from)} → ${name(to)}`} sub={legs.length === 1 ? 'Direct' : `${legs.length - 1} change${legs.length > 2 ? 's' : ''}`} onClose={() => tools.select(null)}>
      <ol className="journey">
        {legs.map((l, i) => {
          const line = s.cache!.lineById.get(l.lineId);
          return (
            <li key={i}>
              <button className="link" onClick={() => tools.select({ kind: 'line', id: l.lineId })}><span className="swatch" style={{ background: line?.color }} />{line?.name ?? 'Line'}</button>
              {' '}from {name(l.from)} to {name(l.to)}, {l.segs.length} stop{l.segs.length === 1 ? '' : 's'}
            </li>
          );
        })}
      </ol>
      <p className="hint">The route riders take today, as planned from current services. Other lines are dimmed on the map.</p>
    </Panel>
  );
}

function StationPanel({ id, s, tools, free }: P & { id: number }) {
  const st = s.cache!.stationById.get(id);
  if (!st) return null;
  const run = (c: Command) => void tools.run(c);
  const close = () => tools.select(null);
  const lines = s.cache!.linesAt.get(id) ?? [];
  const info = s.info;
  const c = info?.catchment[id];
  const mult = st.level === 'tunnel' ? 1.6 : st.level === 'elevated' ? 1.25 : 1;
  const levelName = { surface: 'Street level', elevated: 'Elevated', tunnel: 'Underground' }[st.level];
  const closed = st.closedUntil > 0;
  if (st.kind === 'junction') {
    return (
      <Panel title="Junction" onClose={close} sub={levelName}>
        <p className="hint">Junctions join tracks without a platform. Trains pass through without stopping.</p>
        <LineChips ids={lines} s={s} tools={tools} />
        <div className="actions"><button className="btn danger" onClick={() => run({ type: 'demolishStation', id })}>Remove junction</button></div>
      </Panel>
    );
  }
  return (
    <Panel title={<EditableName value={st.name} label="Station name" onSave={(name) => run({ type: 'renameStation', id, name })} />} onClose={close} sub={<>{levelName}{closed && <span className="tag warn">Closed</span>}</>}>
      <LineChips ids={lines} s={s} tools={tools} />
      {!lines.length && <p className="hint">Not served yet. Use the Line tool (L) to add it to a line.</p>}
      <div className="stats">
        <Stat k="Waiting" v={num(info?.waiting[id] ?? 0)} />
        <Stat k="Boardings today" v={num(info?.boardings[id] ?? 0)} />
        <Stat k="Residents nearby" v={num(c?.res ?? 0)} />
        <Stat k="Jobs nearby" v={num(c ? c.jobs.reduce((a, b) => a + b, 0) : 0)} />
        {st.up.retail > 0 && <Stat k="Retail today" v={money((info?.boardings[id] ?? 0) * RETAIL_SHARE[st.up.retail] * RETAIL_SPEND)} />}
      </div>
      <h4>Upgrades</h4>
      {(Object.keys(STATION_UPGRADES) as (keyof typeof STATION_UPGRADES)[]).map((k) => {
        const u = STATION_UPGRADES[k];
        const cur = st.up[k];
        return <Upgrade key={k} free={free} name={u.name} value={u.label(cur)} cost={cur >= u.max ? null : u.cost[cur + 1] * mult} reason={k === 'retail' ? RETAIL_DESC[cur + 1] : undefined} onBuy={() => run({ type: 'upgradeStation', id, key: k })} />;
      })}
      <Upgrade free={free} name="Step-free access" value={st.up.accessible ? 'Lifts and ramps' : 'Stairs only'} cost={st.up.accessible ? null : ACCESSIBLE_COST} onBuy={() => run({ type: 'upgradeStation', id, key: 'accessible' })} />
      <Upgrade free={free} name="Maintenance depot" value={st.up.depot ? 'Stores 12 more trains' : 'None'} cost={st.up.depot ? null : DEPOT_COST} onBuy={() => run({ type: 'upgradeStation', id, key: 'depot' })} />
      <p className="hint">Drag the selected station to move it. Platforms fit {PLATFORM_CARS[st.up.platformLen]} cars.</p>
      <div className="actions">
        <button className="btn" onClick={() => tools.select(null)}>Done</button>
        <button className="btn danger" onClick={() => run({ type: 'demolishStation', id })}>Demolish</button>
      </div>
    </Panel>
  );
}

function SegmentPanel({ id, s, tools, free }: P & { id: number }) {
  const seg = s.cache!.segById.get(id);
  if (!seg) return null;
  const run = (c: Command) => void tools.run(c);
  const len = s.cache!.geom.get(id)?.length ?? 0;
  const a = s.cache!.stationById.get(seg.a), b = s.cache!.stationById.get(seg.b);
  const lines = s.cache!.segLines.get(id) ?? [];
  const flow = (s.info?.segFlow[id] ?? 0) / 2;
  const cap = [18, 26, 36][seg.signal];
  const sigLocked = seg.signal < 2 && !s.net!.unlocks.includes(seg.signal === 0 ? 'signal1' : 'signal2');
  return (
    <Panel title={`${a?.name ?? '?'} – ${b?.name ?? '?'}`} onClose={() => tools.select(null)} sub={`${{ surface: 'Surface', elevated: 'Elevated viaduct', tunnel: 'Tunnel' }[seg.kind]} · ${(len / 10).toFixed(2)} km`}>
      <LineChips ids={lines} s={s} tools={tools} />
      <div className="stats">
        <Stat k="Trains / hour" v={flow.toFixed(1)} />
        <Stat k="Capacity" v={`${cap} tph`} warn={flow > cap * 0.85} />
      </div>
      <h4>Upgrades</h4>
      <Upgrade free={free} name="Track quality" value={TRACK_NAMES[seg.tier]} cost={seg.tier >= 2 ? null : SEGMENT_UPGRADE_COST.tier[seg.tier + 1] * len} onBuy={() => run({ type: 'upgradeSegment', id, key: 'tier' })} />
      <Upgrade free={free} name="Signalling" value={SIGNAL_NAMES[seg.signal]} cost={seg.signal >= 2 ? null : SEGMENT_UPGRADE_COST.signal[seg.signal + 1] * len} disabled={sigLocked} reason={sigLocked ? 'Not unlocked yet' : undefined} onBuy={() => run({ type: 'upgradeSegment', id, key: 'signal' })} />
      <h4>Route</h4>
      <div className="actions wrap">
        <button className="btn" onClick={() => tools.editRoute(id)}>Edit waypoints</button>
        <button className="btn" onClick={() => run({ type: 'editSegment', id, waypoints: seg.waypoints, flip: !seg.flip })}>Flip bend</button>
        {seg.waypoints.length > 0 && <button className="btn" onClick={() => run({ type: 'editSegment', id, waypoints: [], flip: seg.flip })}>Straighten</button>}
      </div>
      <div className="actions"><button className="btn danger" onClick={() => run({ type: 'demolishSegment', id })}>Remove track</button></div>
    </Panel>
  );
}

function LinePanel({ id, s, tools, free }: P & { id: number }) {
  const line = s.cache!.lineById.get(id);
  const [tab, setTab] = useState<'route' | 'fleet' | 'style'>('route');
  if (!line) return null;
  const run = (c: Command) => void tools.run(c);
  const edit = (patch: Extract<Command, { type: 'editLine' }>['patch']) => run({ type: 'editLine', id, patch });
  const trains = s.net!.trains.filter((t) => t.lineId === id);
  const active = trains.filter((t) => t.state !== 'stored');
  const spec = STOCK[line.stock];
  const maxCars = Math.min(spec.maxCars, s.net!.maxCars[id] ?? spec.maxCars);
  const cars = trains[0]?.cars ?? spec.minCars;
  const hw = Math.min(...Object.entries(s.info?.headway ?? {}).filter(([k]) => k.startsWith(`${id}.`)).map(([, v]) => v));
  const crowd = Math.max(0, ...Object.entries(s.info?.crowd ?? {}).filter(([k]) => k.startsWith(`${id}.`)).map(([, v]) => v));
  const riders = trains.reduce((a, t) => a + t.load, 0);
  const ends = !line.loop;
  return (
    <Panel accent={line.color} title={<EditableName value={line.name} label="Line name" onSave={(name) => edit({ name })} />} onClose={() => tools.select(null)}
      sub={`${spec.name} · ${line.stops.filter((n) => s.cache!.stationById.get(n)?.kind === 'station').length} stops${line.loop ? ' · loop' : ''}`}>
      <div className="stats">
        <Stat k="Headway" v={Number.isFinite(hw) ? `${Math.round(hw / 60)} min` : '—'} />
        <Stat k="Peak crowding" v={pct(crowd)} warn={crowd > 0.9} />
        <Stat k="On board" v={num(riders)} />
        <Stat k="In service" v={`${active.length}/${trains.length}`} />
      </div>
      <div className="tabs" role="tablist">
        {(['route', 'fleet', 'style'] as const).map((t) => <button key={t} role="tab" aria-selected={tab === t} className={tab === t ? 'on' : ''} onClick={() => setTab(t)}>{t[0].toUpperCase() + t.slice(1)}</button>)}
      </div>
      {tab === 'route' && <>
        <ol className="stops">
          {line.stops.map((n, i) => {
            const st = s.cache!.stationById.get(n);
            if (!st) return null;
            const terminal = !line.loop && (i === 0 || i === line.stops.length - 1);
            const skipped = line.skip.includes(n);
            return (
              <li key={n} className={`${st.kind}${skipped ? ' skipped' : ''}`}>
                <i style={{ borderColor: line.color }} />
                <button className="link" onClick={() => tools.select({ kind: 'station', id: n })}>{st.name}</button>
                {st.kind === 'station' && !terminal && (
                  <label className="skip" title="Express trains skip this stop">
                    <input type="checkbox" checked={skipped} onChange={() => edit({ skip: skipped ? line.skip.filter((x) => x !== n) : [...line.skip, n] })} /> skip
                  </label>
                )}
              </li>
            );
          })}
        </ol>
        {line.skip.length > 0 && <p className="hint">Every other train runs express, skipping {line.skip.length} stop{line.skip.length > 1 ? 's' : ''}.</p>}
        <div className="actions wrap">
          {ends && <button className="btn" onClick={() => tools.startExtend(id, true)}>Extend from {s.cache!.stationById.get(line.stops[0])?.name}</button>}
          {ends && <button className="btn" onClick={() => tools.startExtend(id, false)}>Extend from {s.cache!.stationById.get(line.stops[line.stops.length - 1])?.name}</button>}
          {line.stops.length >= 3 && <button className="btn" onClick={() => edit({ loop: !line.loop })}>{line.loop ? 'Make linear' : 'Make loop'}</button>}
        </div>
        <h4>Track</h4>
        {(['tier', 'signal'] as const).map((k) => {
          const segs = [...s.cache!.segLines].filter(([, ls]) => ls.includes(id)).map(([sid]) => s.cache!.segById.get(sid)!).filter(Boolean);
          const lvl = Math.min(...segs.map((g) => g[k]));
          // like fleet upgrades: lift the weakest sections one step at a time
          const todo = segs.filter((g) => g[k] === lvl && lvl < 2);
          const cost = todo.reduce((a, g) => a + SEGMENT_UPGRADE_COST[k][lvl + 1] * (s.cache!.geom.get(g.id)?.length ?? 1), 0);
          const locked = k === 'signal' && lvl < 2 && !s.net!.unlocks.includes(lvl === 0 ? 'signal1' : 'signal2');
          const names = k === 'tier' ? TRACK_NAMES : SIGNAL_NAMES;
          const value = !segs.length ? '—' : todo.length && todo.length < segs.length ? `${todo.length} of ${segs.length} sections ${names[lvl]}` : names[lvl];
          return <Upgrade key={k} free={free} name={k === 'tier' ? 'Track quality, whole line' : 'Signalling, whole line'} value={value} cost={!segs.length || lvl >= 2 ? null : cost} disabled={locked} reason={locked ? 'Not unlocked yet' : undefined}
            onBuy={() => run({ type: 'batch', label: k === 'tier' ? 'Upgrade line track' : 'Upgrade line signalling', cmds: todo.map((g) => ({ type: 'upgradeSegment', id: g.id, key: k })) })} />;
        })}
        <h4>Stations</h4>
        {(['platformLen', 'platforms'] as const).map((k) => {
          const u = STATION_UPGRADES[k];
          const sts = [...new Set(line.stops)].map((n) => s.cache!.stationById.get(n)!).filter((st) => st?.kind === 'station');
          const lvl = Math.min(...sts.map((st) => st.up[k]));
          // same as track: lift the weakest stations one step at a time
          const todo = sts.filter((st) => st.up[k] === lvl && lvl < u.max);
          const cost = todo.reduce((a, st) => a + u.cost[lvl + 1] * (st.level === 'tunnel' ? 1.6 : st.level === 'elevated' ? 1.25 : 1), 0);
          const value = !sts.length ? '—' : todo.length && todo.length < sts.length ? `${todo.length} of ${sts.length} stations ${u.label(lvl)}` : u.label(lvl);
          return <Upgrade key={k} free={free} name={`${u.name}, whole line`} value={value} cost={!sts.length || lvl >= u.max ? null : cost}
            onBuy={() => run({ type: 'batch', label: `Upgrade line ${u.name.toLowerCase()}`, cmds: todo.map((st) => ({ type: 'upgradeStation', id: st.id, key: k })) })} />;
        })}
        <h4>Timetable</h4>
        <div className="row-inputs">
          <label>Peak every <input type="number" min={0} max={60} value={line.headwayPeak} onChange={(e) => edit({ headwayPeak: Number(e.target.value) })} /> min</label>
          <label>Off-peak every <input type="number" min={0} max={90} value={line.headwayOff} onChange={(e) => edit({ headwayOff: Number(e.target.value) })} /> min</label>
        </div>
        <p className="hint">0 = run the whole fleet evenly spaced. Spare trains wait in the depot.</p>
      </>}
      {tab === 'fleet' && <>
        <div className="upgrade">
          <div><div className="u-name">Trains</div><div className="u-val">{trains.length} × {cars} cars · {num(cars * spec.carCap)} riders each</div></div>
          <div className="stepper">
            <button className="btn small" aria-label="Sell a train" disabled={trains.length <= 1} onClick={() => run({ type: 'sellTrain', id: trains[trains.length - 1].id })}>−</button>
            <button className="btn small" aria-label="Buy a train" title={free ? undefined : money(cars * spec.carPrice + fleetUpgrades(trains, cars).cost)} onClick={() => run({ type: 'buyTrains', lineId: id, count: 1 })}>+</button>
          </div>
        </div>
        <div className="upgrade">
          <div><div className="u-name">Carriages</div><div className="u-val">{spec.minCars}–{maxCars} fit the platforms</div></div>
          <div className="stepper">
            <button className="btn small" aria-label="Remove a carriage" disabled={cars <= spec.minCars} onClick={() => run({ type: 'setCars', ids: trains.map((t) => t.id), cars: cars - 1 })}>−</button>
            <button className="btn small" aria-label="Add a carriage" disabled={cars >= maxCars} onClick={() => run({ type: 'setCars', ids: trains.map((t) => t.id), cars: cars + 1 })}>+</button>
          </div>
        </div>
        <label className="field">Rolling stock
          <select value={line.stock} onChange={(e) => run({ type: 'setLineStock', id, stock: e.target.value as StockId })}>
            {(Object.keys(STOCK) as StockId[]).map((k) => {
              const sp = STOCK[k];
              const locked = !!sp.unlock && !s.net!.unlocks.includes(sp.unlock);
              return <option key={k} value={k} disabled={locked}>{sp.name} · {sp.vmax} km/h · {sp.carCap}/car{locked ? ' (locked)' : ''}</option>;
            })}
          </select>
        </label>
        <h4>Fleet upgrades</h4>
        {TRAIN_UPGRADE_KEYS.map((k) => {
          const lvl = Math.min(...trains.map((t) => t.up[k]));
          const todo = trains.filter((t) => t.up[k] === lvl && lvl < 3);
          const cost = todo.reduce((a, t) => a + trainUpgradeCost(k, lvl) * t.cars, 0);
          const reason = automationBlock(k, line, s);
          return <Upgrade key={k} free={free} name={UPGRADE_INFO[k][0]} value={`${UPGRADE_INFO[k][1]} · Lv ${Number.isFinite(lvl) ? lvl : 0}/3`} cost={!trains.length || lvl >= 3 ? null : cost} disabled={!!reason} reason={reason} onBuy={() => run({ type: 'upgradeTrains', ids: todo.map((t) => t.id), key: k })} />;
        })}
      </>}
      {tab === 'style' && <>
        <h4>Line colour</h4>
        <div className="swatches">
          {LINE_COLORS.map((c) => <button key={c} className={`sw${c === line.color ? ' on' : ''}`} style={{ background: c }} aria-label={`Colour ${c}`} onClick={() => edit({ color: c })} />)}
          <input type="color" aria-label="Custom colour" value={line.color} onChange={(e) => edit({ color: e.target.value })} />
        </div>
        <h4>Livery stripe</h4>
        <div className="swatches">
          {['#f4f1ea', '#11151b', '#c9ced6', '#ffd28a', '#e86a5c', '#6bb6a8'].map((c) => <button key={c} className={`sw${c === line.livery ? ' on' : ''}`} style={{ background: c }} aria-label={`Livery ${c}`} onClick={() => edit({ livery: c })} />)}
        </div>
        <div className="livery-preview" style={{ background: line.color }}><span style={{ background: line.livery }} /></div>
      </>}
      <div className="actions"><button className="btn danger" onClick={() => run({ type: 'deleteLine', id })}>Close line</button></div>
    </Panel>
  );
}

function TrainPanel({ id, s, tools, free }: P & { id: number }) {
  const t = s.net!.trains.find((x) => x.id === id);
  if (!t) return null;
  const line = s.cache!.lineById.get(t.lineId) as Line | undefined;
  const run = (c: Command) => void tools.run(c);
  const stateName = { run: 'Running', dwell: 'At platform', hold: 'Holding for spacing', stored: 'In depot', broken: 'Broken down', transfer: 'Transferring' }[t.state];
  const last = s.info?.lastStop[id];
  const m = s.info && trainMoney(s.info, id);
  return (
    <Panel accent={line?.color} title={`Train ${t.id}`} onClose={() => tools.select(null)} sub={`${line?.name ?? ''} · ${stateName}`}>
      <div className="stats">
        <Stat k="Load" v={<>{num(t.load)} / {num(t.cap)}{last && <span className="stop-delta" title="Boarded / alighted at the last stop"> <span className="good">+{num(last[0])}</span> / <span className="bad">−{num(last[1])}</span></span>}</>} warn={t.load > t.cap * 0.9} />
        <Stat k="Carriages" v={t.cars} />
        <Stat k="Since service" v={`${(t.odo / 10).toFixed(0)} km`} />
        {m && <Stat k="Riders today" v={num(m.riders)} />}
        {m && !free && <Stat k="Profit today" v={<span className={m.profit < 0 ? 'bad' : 'good'} title={`Fares ${money(m.fares)} − running ${money(m.cost)}`}>{money(m.profit, true)}</span>} />}
      </div>
      <div className="meter"><span style={{ width: pct(Math.min(1, t.load / Math.max(1, t.cap))) }} /></div>
      <h4>Upgrades</h4>
      {TRAIN_UPGRADE_KEYS.map((k) => {
        const reason = automationBlock(k, line, s);
        return <Upgrade key={k} free={free} name={UPGRADE_INFO[k][0]} value={`Lv ${t.up[k]}/3`} cost={t.up[k] >= 3 ? null : trainUpgradeCost(k, t.up[k]) * t.cars} disabled={!!reason} reason={reason} onBuy={() => run({ type: 'upgradeTrains', ids: [t.id], key: k })} />;
      })}
      <label className="field">Reassign to
        <select value="" onChange={(e) => e.target.value && run({ type: 'reassignTrain', id, lineId: Number(e.target.value) })}>
          <option value="">Choose a line…</option>
          {s.net!.lines.filter((l) => l.id !== t.lineId).map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
        </select>
      </label>
      <div className="actions"><button className="btn danger" onClick={() => run({ type: 'sellTrain', id })}>Sell train</button></div>
    </Panel>
  );
}

function BuildingPanel({ cell, s, tools }: P & { cell: number }) {
  const city = s.city, init = s.init;
  if (!city || !init) return null;
  const type = city.btype[cell], floors = city.floors[cell];
  const d = init.districts[init.district[cell]];
  const [res, jobs] = lotPeople(type, floors);
  const cells = lotCells(city, cell).length;
  return (
    <Panel title={ZONE_NAMES[type] ?? 'Building'} onClose={() => tools.select(null)} sub={d?.name}>
      <div className="stats">
        <Stat k="Floors" v={floors} />
        {res > 0 && <Stat k="Residents" v={num(res * cells)} />}
        {(jobs > 0 || !res) && <Stat k="Jobs / visitors" v={num(jobs * cells)} />}
        <Stat k="Built" v={`Day ${city.built[cell] + 1}`} />
        <Stat k="Grid" v={`${cell % MAP_SIZE}, ${Math.floor(cell / MAP_SIZE)}`} />
      </div>
      <p className="hint">Buildings grow taller when the metro makes them easier to reach.</p>
    </Panel>
  );
}

function RegionPanel({ region, s, tools, free }: P & { region: number }) {
  const city = s.city;
  if (!city) return null;
  const count = city.regionUnlocked.filter(Boolean).length;
  const need = REGION_POP(count);
  const pop = s.info?.population ?? 0;
  const rx = region % 4, ry = Math.floor(region / 4);
  const adj = [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dy]) => { const x = rx + dx, y = ry + dy; return x >= 0 && y >= 0 && x < 4 && y < 4 && city.regionUnlocked[y * 4 + x]; });
  const ok = adj && (free || pop >= need);
  return (
    <Panel title={`Region ${regionLabel(region)}`} onClose={() => tools.select(null)} sub="Locked">
      <p className="hint">Unlock neighbouring land to build there. Development spreads along your lines.</p>
      <div className="stats">
        {!free && <Stat k="Population" v={`${num(pop)} / ${num(need)}`} warn={pop < need} />}
        {!free && <Stat k="Cost" v={money(REGION_COST(count))} />}
      </div>
      {!adj && <p className="hint warn">Unlock an adjacent region first.</p>}
      <div className="actions"><button className="btn primary" disabled={!ok} onClick={() => void tools.run({ type: 'unlockRegion', region }).then((r) => r.ok && tools.select(null))}>Unlock region</button></div>
    </Panel>
  );
}
