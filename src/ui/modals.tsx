import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { DayStats, GameMode, HistoryFrame } from '../sim/types';
import { GRANTS, MAX_ACTIVE_GRANTS, RIDER_SUBSIDY, riderSubsidy, UNLOCKS } from '../sim/types';
import type { GameClient, ClientState } from '../game/client';
import { deleteSlot, exportFile, importFile, listSlots, readSlot, writeSlot, type SlotMeta } from '../game/storage';
import type { SaveFile } from '../sim/serialize';
import type { MapRenderer } from '../render/renderer';
import { clock, money, num, pct, trainMoney } from './format';

export function Modal({ title, onClose, children, wide }: { title: string; onClose: () => void; children: ReactNode; wide?: boolean }) {
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); onClose(); } };
    window.addEventListener('keydown', k, true);
    return () => window.removeEventListener('keydown', k, true);
  }, [onClose]);
  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={`modal panel${wide ? ' wide' : ''}`} role="dialog" aria-modal="true" aria-label={title}>
        <header><h2>{title}</h2><button className="icon-btn" onClick={onClose} aria-label="Close">×</button></header>
        <div className="modal-body">{children}</div>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ charts
function Chart({ title, series, fmt, height = 120 }: { title: string; series: { name: string; color: string; values: number[] }[]; fmt: (v: number) => string; height?: number }) {
  const W = 320, H = height, pad = 4;
  const all = series.flatMap((s) => s.values);
  const n = Math.max(1, ...series.map((s) => s.values.length));
  const max = Math.max(1e-9, ...all), min = Math.min(0, ...all);
  const x = (i: number) => pad + (i / Math.max(1, n - 1)) * (W - pad * 2);
  const y = (v: number) => H - pad - ((v - min) / (max - min || 1)) * (H - pad * 2);
  const last = series[0]?.values.at(-1) ?? 0;
  return (
    <figure className="chart">
      <figcaption><span>{title}</span><b>{fmt(last)}</b></figcaption>
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label={title}>
        {min < 0 && <line x1={0} x2={W} y1={y(0)} y2={y(0)} className="zero" />}
        {series.map((s) => {
          if (!s.values.length) return null;
          const d = s.values.map((v, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join('');
          return (
            <g key={s.name}>
              {series.length === 1 && <path d={`${d}L${x(s.values.length - 1)},${H}L${x(0)},${H}Z`} fill={s.color} opacity={0.12} />}
              <path d={d} fill="none" stroke={s.color} strokeWidth={1.8} vectorEffect="non-scaling-stroke" strokeLinejoin="round" />
            </g>
          );
        })}
      </svg>
      {series.length > 1 && <div className="legend">{series.map((s) => <span key={s.name}><i style={{ background: s.color }} />{s.name}</span>)}</div>}
    </figure>
  );
}

export function Analytics({ s, onClose, onRoute }: { s: ClientState; onClose: () => void; onRoute: (a: number, b: number) => void }) {
  const info = s.info;
  const days: DayStats[] = useMemo(() => (info ? [...info.stats, info.today] : []), [info]);
  const [tab, setTab] = useState<'overview' | 'lines' | 'stations' | 'demand'>('overview');
  const [at, setAt] = useState(-1);
  if (!info || !s.net || !s.cache) return null;
  const col = (k: keyof DayStats) => days.map((d) => d[k] as number);
  const net = s.net, cache = s.cache;
  const busiest = net.stations.filter((st) => st.kind === 'station').map((st) => ({ st, b: info.boardings[st.id] ?? 0, w: info.waiting[st.id] ?? 0 })).sort((a, b) => b.b - a.b).slice(0, 8);
  return (
    <Modal title="Analytics" onClose={onClose} wide>
      <div className="tabs" role="tablist">
        {(['overview', 'lines', 'stations', 'demand'] as const).map((t) => <button key={t} role="tab" aria-selected={tab === t} className={tab === t ? 'on' : ''} onClick={() => setTab(t)}>{{ overview: 'Overview', lines: 'Lines', stations: 'Stations', demand: 'Trips and demand' }[t]}</button>)}
      </div>
      {tab === 'lines' && <LinesTab s={s} />}
      {tab === 'stations' && <StationsTab s={s} />}
      {tab === 'demand' && <DemandTab s={s} at={at} setAt={setAt} onRoute={onRoute} />}
      {tab === 'overview' && <>
      <div className="kpis">
        <div><span>Population</span><b>{num(info.population)}</b></div>
        <div><span>Within walk of a station</span><b>{pct(info.population ? info.coveredPop / info.population : 0)}</b></div>
        <div><span>Trips today</span><b>{num(info.today.trips)}</b></div>
        <div><span>Fare revenue today</span><b>{money(info.today.revenue)}</b></div>
        <div><span>Avg journey</span><b>{info.today.avgJourney.toFixed(1)} min</b></div>
        <div><span>Loan outstanding</span><b>{money(info.debt)}</b></div>
      </div>
      {days.length < 2 && <p className="hint">Charts fill in as days pass. Run the clock to see trends.</p>}
      <div className="charts">
        <Chart title="Daily trips" series={[{ name: 'Trips', color: '#94bdf0', values: col('trips') }]} fmt={num} />
        <Chart title="Population" series={[{ name: 'Population', color: '#9fd4b0', values: col('population') }]} fmt={num} />
        <Chart title="Revenue vs costs" series={[{ name: 'Fares', color: '#9fd4b0', values: col('revenue') }, { name: 'Funding', color: '#94bdf0', values: col('funding') }, { name: 'Costs', color: '#f2a7a0', values: col('costs') }]} fmt={(v) => money(v)} />
        <Chart title="Balance" series={[{ name: 'Balance', color: '#f3d38a', values: col('balance') }]} fmt={(v) => money(v)} />
        <Chart title="Coverage" series={[{ name: 'Coverage', color: '#8fd6cf', values: col('coverage') }]} fmt={pct} />
        <Chart title="Journey and wait (min)" series={[{ name: 'Journey', color: '#c4b2f0', values: col('avgJourney') }, { name: 'Wait', color: '#f4bf94', values: col('avgWait') }]} fmt={(v) => v.toFixed(1)} />
        <Chart title="Train load factor" series={[{ name: 'Load', color: '#f0b3d2', values: col('utilization') }]} fmt={pct} />
        <Chart title="Riders who gave up" series={[{ name: 'Gave up', color: '#f2a7a0', values: col('gaveUp') }]} fmt={num} />
      </div>
      <div className="two-col">
        <section>
          <h3>Lines</h3>
          <table className="table">
            <thead><tr><th>Line</th><th>Trains</th><th>Headway</th><th>Crowding</th></tr></thead>
            <tbody>
              {net.lines.map((l) => {
                const hw = Math.min(...Object.entries(info.headway).filter(([k]) => k.startsWith(`${l.id}.`)).map(([, v]) => v));
                const cr = Math.max(0, ...Object.entries(info.crowd).filter(([k]) => k.startsWith(`${l.id}.`)).map(([, v]) => v));
                return <tr key={l.id}><td><i className="dot" style={{ background: l.color }} />{l.name}</td><td>{net.trains.filter((t) => t.lineId === l.id).length}</td><td>{Number.isFinite(hw) ? `${Math.round(hw / 60)} min` : '—'}</td><td className={cr > 0.9 ? 'warn' : ''}>{pct(cr)}</td></tr>;
              })}
              {!net.lines.length && <tr><td colSpan={4} className="muted">No lines yet</td></tr>}
            </tbody>
          </table>
        </section>
        <section>
          <h3>Busiest stations today</h3>
          <table className="table">
            <thead><tr><th>Station</th><th>Boardings</th><th>Waiting</th></tr></thead>
            <tbody>
              {busiest.map(({ st, b, w }) => <tr key={st.id}><td>{st.name}<small> {(cache.linesAt.get(st.id) ?? []).length} lines</small></td><td>{num(b)}</td><td>{num(w)}</td></tr>)}
              {!busiest.length && <tr><td colSpan={3} className="muted">No stations yet</td></tr>}
            </tbody>
          </table>
        </section>
      </div>
      <section>
        <h3>Technologies</h3>
        <div className="unlocks">
          {UNLOCKS.map((u) => {
            const on = net.unlocks.includes(u.id);
            return <div key={u.id} className={`unlock${on ? ' on' : ''}`}><b>{u.name}</b><span>{on ? 'Unlocked' : `${u.pop ? `${num(u.pop)} pop · ` : ''}${num(u.riders)} daily trips`}</span><small>{u.desc}</small></div>;
          })}
        </div>
      </section>
      </>}
    </Modal>
  );
}

type TrainSort = 'id' | 'line' | 'load' | 'riders' | 'fares' | 'cost' | 'profit';
const TRAIN_STATE: Record<string, string> = { run: 'Running', dwell: 'At platform', hold: 'Holding', stored: 'In depot', broken: 'Broken down', transfer: 'Transferring' };

/** Every train, filterable by line and sortable, with what it carried and earned. */
export function Trains({ s, onClose, onPick }: { s: ClientState; onClose: () => void; onPick: (id: number) => void }) {
  const [line, setLine] = useState(0);
  const [day, setDay] = useState<'today' | 'yesterday'>('today');
  const [sort, setSort] = useState<{ k: TrainSort; desc: boolean }>({ k: 'profit', desc: false });
  const info = s.info, net = s.net, cache = s.cache;
  if (!info || !net || !cache) return null;
  const free = s.init?.mode !== 'organic';
  const rows = net.trains.filter((t) => !line || t.lineId === line).map((t) => ({ t, l: cache.lineById.get(t.lineId), ...trainMoney(info, t.id, day === 'yesterday') }));
  const val = (r: (typeof rows)[number]): number | string => sort.k === 'id' ? r.t.id : sort.k === 'line' ? r.l?.name ?? '' : sort.k === 'load' ? r.t.load / Math.max(1, r.t.cap) : r[sort.k];
  rows.sort((a, b) => { const x = val(a), y = val(b); const c = x < y ? -1 : x > y ? 1 : 0; return sort.desc ? -c : c; });
  const losing = rows.filter((r) => r.profit < 0).length;
  const th = (k: TrainSort, label: string) => (
    <th aria-sort={sort.k === k ? (sort.desc ? 'descending' : 'ascending') : 'none'}>
      <button className="link" onClick={() => setSort({ k, desc: sort.k === k ? !sort.desc : k !== 'id' && k !== 'line' && k !== 'profit' })}>{label}{sort.k === k ? (sort.desc ? ' ▾' : ' ▴') : ''}</button>
    </th>
  );
  return (
    <Modal title="Trains" onClose={onClose} wide>
      <div className="row-inputs">
        <label>Line <select value={line} onChange={(e) => setLine(Number(e.target.value))}>
          <option value={0}>All lines</option>
          {net.lines.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
        </select></label>
        <label>Day <select value={day} onChange={(e) => setDay(e.target.value as 'today' | 'yesterday')}>
          <option value="today">Today so far</option>
          <option value="yesterday">Yesterday</option>
        </select></label>
      </div>
      {!free && <p className="hint">{rows.length} train{rows.length === 1 ? '' : 's'}{rows.length ? `, ${losing} losing money` : ''}. Fares are shared out per boarding; profit is fares minus running and crew cost, before maintenance.</p>}
      <table className="table">
        <thead><tr>{th('id', 'Train')}{th('line', 'Line')}<th>State</th>{th('load', 'Load')}{th('riders', 'Riders')}{!free && <>{th('fares', 'Fares')}{th('cost', 'Running')}{th('profit', 'Profit')}</>}</tr></thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.t.id}>
              <td><button className="link" onClick={() => onPick(r.t.id)} title="Select and follow this train">Train {r.t.id}</button></td>
              <td><i className="dot" style={{ background: r.l?.color }} />{r.l?.name}</td>
              <td>{TRAIN_STATE[r.t.state]}</td>
              <td className={r.t.load > r.t.cap * 0.9 ? 'warn' : ''}>{num(r.t.load)} / {num(r.t.cap)}</td>
              <td>{num(r.riders)}</td>
              {!free && <><td>{money(r.fares)}</td><td>{money(r.cost)}</td><td className={r.profit < 0 ? 'bad' : 'good'}>{money(r.profit, true)}</td></>}
            </tr>
          ))}
          {!rows.length && <tr><td colSpan={8} className="muted">No trains</td></tr>}
        </tbody>
      </table>
    </Modal>
  );
}

/** Per line: boardings, how many changed trains after riding it, and its share of fares and running cost. */
function LinesTab({ s }: { s: ClientState }) {
  const [day, setDay] = useState<'today' | 'yesterday' | 'all'>('today');
  const info = s.info!, net = s.net!;
  const y = day === 'yesterday';
  const free = s.init?.mode !== 'organic';
  const board = y ? info.lineYesterday : info.lineToday, xfer = y ? info.xferYesterday : info.xferToday;
  const rows = net.lines.map((l) => {
    const m = net.trains.filter((t) => t.lineId === l.id).map((t) => trainMoney(info, t.id, y));
    const fares = m.reduce((a, x) => a + x.fares, 0), cost = m.reduce((a, x) => a + x.cost, 0);
    // all time = finished days plus today so far
    const a = day === 'all' ? info.lineTotals[l.id] ?? { trips: 0, xfer: 0, fares: 0, cost: 0 } : { trips: 0, xfer: 0, fares: 0, cost: 0 };
    return { l, trips: a.trips + (board[l.id] ?? 0), xfer: a.xfer + (xfer[l.id] ?? 0), fares: a.fares + fares, cost: a.cost + cost, profit: a.fares + fares - a.cost - cost };
  }).sort((a, b) => b.trips - a.trips);
  const total = rows.reduce((a, r) => a + r.trips, 0);
  return <>
    <div className="row-inputs">
      <label>Day <select value={day} onChange={(e) => setDay(e.target.value as 'today' | 'yesterday' | 'all')}>
        <option value="today">Today so far</option>
        <option value="yesterday">Yesterday</option>
        <option value="all">All time</option>
      </select></label>
    </div>
    <p className="hint">Trips are boardings on the line. Transfers are riders who left the line to change to another train. {!free && 'Fares are shared out per boarding; profit is fares minus running and crew cost, before maintenance.'}</p>
    <table className="table">
      <thead><tr><th>Line</th><th>Trips</th><th>Share</th><th>Transfers</th>{!free && <><th>Fares</th><th>Running</th><th>Profit</th></>}</tr></thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.l.id}>
            <td><i className="dot" style={{ background: r.l.color }} />{r.l.name}</td>
            <td>{num(r.trips)}</td>
            <td>{pct(total ? r.trips / total : 0)}</td>
            <td>{num(r.xfer)} <small>{pct(r.trips ? Math.min(1, r.xfer / r.trips) : 0)}</small></td>
            {!free && <><td>{money(r.fares)}</td><td>{money(r.cost)}</td><td className={r.profit < 0 ? 'bad' : 'good'}>{money(r.profit, true)}</td></>}
          </tr>
        ))}
        {!rows.length && <tr><td colSpan={7} className="muted">No lines yet</td></tr>}
      </tbody>
    </table>
  </>;
}

/** Per station: boardings, riders changing trains there, shop income, and who is waiting now. */
function StationsTab({ s }: { s: ClientState }) {
  const [day, setDay] = useState<'today' | 'yesterday' | 'all'>('today');
  const info = s.info!, net = s.net!, cache = s.cache!;
  const free = s.init?.mode !== 'organic';
  const zero = { trips: 0, xfer: 0, retail: 0 };
  const rows = net.stations.filter((st) => st.kind === 'station').map((st) => {
    const d = (day === 'yesterday' ? info.stationYesterday : info.stationToday)[st.id] ?? zero;
    // all time = finished days plus today so far
    const a = day === 'all' ? info.stationTotals[st.id] ?? zero : zero;
    return { st, lines: (cache.linesAt.get(st.id) ?? []).length, trips: a.trips + d.trips, xfer: a.xfer + d.xfer, retail: a.retail + d.retail, waiting: info.waiting[st.id] ?? 0 };
  }).sort((a, b) => b.trips - a.trips);
  const total = rows.reduce((a, r) => a + r.trips, 0);
  return <>
    <div className="row-inputs">
      <label>Day <select value={day} onChange={(e) => setDay(e.target.value as 'today' | 'yesterday' | 'all')}>
        <option value="today">Today so far</option>
        <option value="yesterday">Yesterday</option>
        <option value="all">All time</option>
      </select></label>
    </div>
    <p className="hint">Trips are boardings at the station. Transfers are riders who got off here to change to another train. Waiting is right now.</p>
    <table className="table">
      <thead><tr><th>Station</th><th>Lines</th><th>Trips</th><th>Share</th><th>Transfers</th><th>Waiting</th>{!free && <th>Retail</th>}</tr></thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.st.id}>
            <td>{r.st.name}</td>
            <td>{r.lines}</td>
            <td>{num(r.trips)}</td>
            <td>{pct(total ? r.trips / total : 0)}</td>
            <td>{num(r.xfer)}</td>
            <td>{num(r.waiting)}</td>
            {!free && <td>{r.retail ? money(r.retail) : '—'}</td>}
          </tr>
        ))}
        {!rows.length && <tr><td colSpan={7} className="muted">No stations yet</td></tr>}
      </tbody>
    </table>
  </>;
}

// queues and demand hold fractional riders: show whole numbers, and "<1" rather than a misleading 0
const riders = (n: number) => (n >= 1 ? num(n) : '<1');

type Pair = [number, number, number];
const sumBy = (pairs: Pair[], end: 0 | 1) => {
  const m = new Map<number, number>();
  for (const p of pairs) m.set(p[end], (m.get(p[end]) ?? 0) + p[2]);
  return [...m].sort((x, y) => y[1] - x[1]);
};

/** Trip demand and live queues in one view, optionally narrowed to journeys starting or ending at one station. */
function DemandTab({ s, at, setAt, onRoute }: { s: ClientState; at: number; setAt: (id: number) => void; onRoute: (a: number, b: number) => void }) {
  const route = (a: number, b: number) => <td><button className="link" onClick={() => onRoute(a, b)} title="Show this trip's route on the map">Route</button></td>;
  const info = s.info!, cache = s.cache!;
  const name = (id: number) => cache.stationById.get(id)?.name ?? '?';
  const mine = (p: Pair) => at < 0 || p[0] === at || p[1] === at;
  const today = info.tripsToday.filter(mine), waiting = info.waitingTo.filter(mine);
  const yday = new Map(info.tripsYesterday.filter(mine).map(([a, b, n]) => [`${a}.${b}`, n]));
  const tday = new Map(today.map(([a, b, n]) => [`${a}.${b}`, n]));
  // ranked by today, so straight after midnight yesterday's pairs still show
  const trips = [...new Set([...tday.keys(), ...yday.keys()])].map((k) => ({ k, a: Number(k.split('.')[0]), b: Number(k.split('.')[1]), t: tday.get(k) ?? 0, y: yday.get(k) ?? 0 }))
    .sort((p, q) => q.t - p.t || q.y - p.y).slice(0, 10);
  const basis = today.length ? today : info.tripsYesterday.filter(mine);
  const starts = sumBy(basis, 0).slice(0, 6), ends = sumBy(basis, 1).slice(0, 6);
  const waitTotal = at < 0 ? Object.values(info.waiting).reduce((x, n) => x + n, 0) : info.waiting[at] ?? 0;
  const stations = s.net!.stations.filter((st) => st.kind === 'station').sort((x, y) => x.name.localeCompare(y.name));
  const link = (id: number) => <button className="link" onClick={() => setAt(id)}>{name(id)}</button>;
  const empty = (cols: number, text: string) => <tr><td colSpan={cols} className="muted">{text}</td></tr>;
  return <>
    <div className="row-inputs">
      <label className="field">Station
        <select value={at} onChange={(e) => setAt(Number(e.target.value))}>
          <option value={-1}>Whole network</option>
          {stations.map((st) => <option key={st.id} value={st.id}>{st.name}</option>)}
        </select>
      </label>
      {at >= 0 && <button className="btn small" onClick={() => setAt(-1)}>Show all</button>}
    </div>
    <div className="kpis four">
      <div><span>Trips wanted today</span><b>{riders(today.reduce((x, p) => x + p[2], 0))}</b></div>
      <div><span>Waiting right now</span><b>{riders(waitTotal)}</b></div>
      <div><span>Most trips start at</span><b className="name">{starts[0] ? name(starts[0][0]) : '—'}</b></div>
      <div><span>Most trips end at</span><b className="name">{ends[0] ? name(ends[0][0]) : '—'}</b></div>
    </div>
    <div className="two-col">
      <section>
        <h3>Top trips</h3>
        <table className="table">
          <thead><tr><th>From</th><th>To</th><th>Today</th><th>Yesterday</th><th /></tr></thead>
          <tbody>
            {trips.map((p) => <tr key={p.k}><td>{link(p.a)}</td><td>{link(p.b)}</td><td>{riders(p.t)}</td><td className="muted">{p.y ? riders(p.y) : '—'}</td>{route(p.a, p.b)}</tr>)}
            {!trips.length && empty(5, 'No trips yet. Connect stations with a line.')}
          </tbody>
        </table>
      </section>
      <section>
        <h3>Waiting on platforms now</h3>
        <table className="table">
          <thead><tr><th>At</th><th>Going to</th><th>Riders</th><th /></tr></thead>
          <tbody>
            {waiting.slice(0, 10).map(([a, b, n]) => <tr key={`${a}.${b}`}><td>{link(a)}</td><td>{link(b)}</td><td>{riders(n)}</td>{route(a, b)}</tr>)}
            {!waiting.length && empty(4, 'Nobody is waiting')}
          </tbody>
        </table>
      </section>
      <section>
        <h3>Where trips start{today.length ? '' : ' (yesterday)'}</h3>
        <table className="table">
          <tbody>
            {starts.map(([id, n]) => <tr key={id}><td>{link(id)}</td><td>{riders(n)}</td></tr>)}
            {!starts.length && empty(2, 'No trips yet')}
          </tbody>
        </table>
      </section>
      <section>
        <h3>Where trips end{today.length ? '' : ' (yesterday)'}</h3>
        <table className="table">
          <tbody>
            {ends.map(([id, n]) => <tr key={id}><td>{link(id)}</td><td>{riders(n)}</td></tr>)}
            {!ends.length && empty(2, 'No trips yet')}
          </tbody>
        </table>
      </section>
    </div>
    <p className="hint">Trips count everyone who wanted to ride from their first station to their last, including those turned away by full platforms, counted since this game was opened. Waiting riders who are changing trains count at the station they are changing at.</p>
  </>;
}

// ------------------------------------------------------------------ history
export function History({ client, renderer, s, onClose }: { client: GameClient; renderer: MapRenderer; s: ClientState; onClose: () => void }) {
  const [frames, setFrames] = useState<HistoryFrame[] | null>(null);
  const [i, setI] = useState(0);
  const [playing, setPlaying] = useState(false);
  useEffect(() => { void client.history().then((f) => { setFrames(f); setI(f.length - 1); }); }, [client]);
  useEffect(() => { if (frames?.[i]) void renderer.setHistory(frames[i]); }, [frames, i, renderer]);
  useEffect(() => () => { void renderer.setHistory(null); }, [renderer]);
  useEffect(() => {
    if (!playing || !frames) return;
    const t = setInterval(() => setI((v) => { if (v >= frames.length - 1) { setPlaying(false); return v; } return v + 1; }), 650);
    return () => clearInterval(t);
  }, [playing, frames]);
  const f = frames?.[i];
  const changes = (s.info?.changes ?? []).filter((c) => f && Math.floor(c.t / 86400) === f.day).slice(-6);
  return (
    <div className="history-bar panel" role="region" aria-label="History playback">
      <button className="btn" onClick={() => { if (frames && i >= frames.length - 1) setI(0); setPlaying(!playing); }} aria-label={playing ? 'Pause playback' : 'Play history'}>{playing ? 'Pause' : 'Play'}</button>
      <div className="history-main">
        <div className="history-label">{f ? <>Day {f.day + 1} · {f.network.stations.filter((x) => x.kind === 'station').length} stations · {f.network.lines.length} lines</> : 'Loading…'}</div>
        <input type="range" min={0} max={Math.max(0, (frames?.length ?? 1) - 1)} value={i} onChange={(e) => { setPlaying(false); setI(Number(e.target.value)); }} aria-label="Day" />
        {changes.length > 0 && <div className="history-changes">{changes.map((c, k) => <span key={k}>{clock(c.t)} {c.label}</span>)}</div>}
      </div>
      <button className="btn" onClick={onClose}>Back to live</button>
    </div>
  );
}

// ------------------------------------------------------------------ saves
export function Saves({ client, s, onClose, onLoaded, notify }: { client: GameClient; s: ClientState; onClose: () => void; onLoaded: () => void; notify: (t: string, err?: boolean) => void }) {
  const [slots, setSlots] = useState<SlotMeta[]>([]);
  const [name, setName] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);
  const refresh = () => void listSlots().then(setSlots).catch((e) => notify(String(e), true));
  useEffect(refresh, []); // eslint-disable-line react-hooks/exhaustive-deps
  const meta = (id: string, n: string): SlotMeta => ({ id, name: n, savedAt: new Date().toISOString(), cityName: s.city?.name ?? 'City', day: Math.floor(client.frame.time / 86400) + 1, population: s.info?.population ?? 0, mode: s.init?.mode ?? 'organic' });
  const save = async (id: string, n: string) => {
    try { await writeSlot(meta(id, n), await client.save()); notify(`Saved “${n}”`); refresh(); } catch (e) { notify(`Save failed: ${e instanceof Error ? e.message : e}`, true); }
  };
  const load = async (id: string) => {
    const f = await readSlot(id);
    if (!f) { notify('Save not found', true); return; }
    client.load(f); onLoaded(); onClose();
  };
  const exp = async () => {
    const blob = await exportFile(await client.save());
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${(s.city?.name ?? 'metroform').replace(/\W+/g, '-').toLowerCase()}-day${Math.floor(client.frame.time / 86400) + 1}.metroform`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };
  const imp = async (file: File) => {
    try {
      const f = await importFile(file);
      if ((f as SaveFile).format !== 'metroform-save') throw new Error('Not a Metroform save file');
      client.load(f); onLoaded(); onClose();
    } catch (e) { notify(e instanceof Error ? e.message : String(e), true); }
  };
  return (
    <Modal title="Saves" onClose={onClose}>
      <form className="row-inputs" onSubmit={(e) => { e.preventDefault(); const n = name.trim() || `${s.city?.name ?? 'City'} · Day ${Math.floor(client.frame.time / 86400) + 1}`; void save(`slot-${Date.now()}`, n); setName(''); }}>
        <input className="grow" placeholder="Name this save" value={name} onChange={(e) => setName(e.target.value)} aria-label="Save name" maxLength={48} />
        <button className="btn primary" type="submit">Save</button>
      </form>
      <ul className="slots">
        {slots.map((sl) => (
          <li key={sl.id}>
            <div><b>{sl.name}</b><small>{sl.id === 'autosave' ? 'Autosave · ' : ''}{sl.cityName} · Day {sl.day} · {num(sl.population)} people · {sl.mode} · {new Date(sl.savedAt).toLocaleString()}</small></div>
            <div className="slot-actions">
              <button className="btn small" onClick={() => void load(sl.id)}>Load</button>
              {sl.id !== 'autosave' && <button className="btn small" onClick={() => void save(sl.id, sl.name)}>Overwrite</button>}
              <button className="btn small danger" onClick={() => void deleteSlot(sl.id).then(refresh)} aria-label={`Delete ${sl.name}`}>Delete</button>
            </div>
          </li>
        ))}
        {!slots.length && <li className="muted">No saves yet.</li>}
      </ul>
      <div className="actions">
        <button className="btn" onClick={() => void exp()}>Export file</button>
        <button className="btn" onClick={() => fileRef.current?.click()}>Import file</button>
        <input ref={fileRef} type="file" accept=".metroform,.json,.gz" hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) void imp(f); e.target.value = ''; }} />
      </div>
      <p className="hint">The game autosaves every in-game day and when you leave the tab. Exported files are versioned and can be imported into newer releases.</p>
    </Modal>
  );
}

// ------------------------------------------------------------------ settings
export type Quality = 'high' | 'fast' | 'superfast';
export interface Prefs { volume: number; labels: boolean; quality: Quality; theme: 'dark' | 'light' | 'auto' }

function Seg<T extends string>({ value, opts, onChange, label }: { value: T; opts: [T, string][]; onChange: (v: T) => void; label: string }) {
  return <div className="tabs" role="radiogroup" aria-label={label}>{opts.map(([v, t]) => <button key={v} role="radio" aria-checked={value === v} className={value === v ? 'on' : ''} onClick={() => onChange(v)}>{t}</button>)}</div>;
}

function Row({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return <div className="set-row"><div><span>{label}</span>{hint && <small>{hint}</small>}</div>{children}</div>;
}

const Switch = ({ on, set, label }: { on: boolean; set: (v: boolean) => void; label: string }) => (
  <input type="checkbox" role="switch" className="switch" checked={on} onChange={(e) => set(e.target.checked)} aria-label={label} />
);

export function Settings({ client, s, prefs, setPrefs, onClose, onExport }: { client: GameClient; s: ClientState; prefs: Prefs; setPrefs: (p: Prefs) => void; onClose: () => void; onExport: () => void }) {
  const st = s.net?.settings;
  if (!st) return null;
  const set = (patch: Partial<typeof st>) => void client.run({ type: 'settings', patch });
  const pref = (patch: Partial<Prefs>) => setPrefs({ ...prefs, ...patch });
  return (
    <Modal title="Settings" onClose={onClose}>
      <section className="set-group">
        <h3>City</h3>
        <Row label="Name">
          <input defaultValue={s.city?.name} maxLength={40} aria-label="City name" onBlur={(e) => e.target.value.trim() && e.target.value !== s.city?.name && void client.run({ type: 'renameCity', name: e.target.value })} />
        </Row>
        <Row label={`Fares · ${pct(st.fareLevel)}`} hint="Higher earns more per trip, fewer ride">
          <input type="range" min={0.5} max={2} step={0.05} value={st.fareLevel} aria-label="Fare level" onChange={(e) => set({ fareLevel: Number(e.target.value) })} />
        </Row>
        <Row label="City events" hint="Concerts, matches, closures"><Switch on={st.events} set={(v) => set({ events: v })} label="City events" /></Row>
        <Row label="Train breakdowns"><Switch on={st.breakdowns} set={(v) => set({ breakdowns: v })} label="Train breakdowns" /></Row>
        <Row label="Snap to grid"><Switch on={st.snapping} set={(v) => set({ snapping: v })} label="Snap to grid" /></Row>
      </section>
      <section className="set-group">
        <h3>Display</h3>
        <Row label="Map theme" hint={prefs.theme === 'auto' ? 'Light by day, dark at night' : undefined}>
          <Seg label="Map theme" value={prefs.theme} onChange={(theme) => pref({ theme })} opts={[['auto', 'Day/night'], ['light', 'Light'], ['dark', 'Dark']]} />
        </Row>
        <Row label="Graphics" hint={{ high: 'Shadows and detailed buildings', fast: 'Simple buildings and trees, no shadows', superfast: 'Metro network only' }[prefs.quality]}>
          <Seg label="Graphics" value={prefs.quality} onChange={(quality) => pref({ quality })} opts={[['high', 'High'], ['fast', 'Fast'], ['superfast', 'Super fast']]} />
        </Row>
        <Row label="Labels" hint="Stations and districts"><Switch on={prefs.labels} set={(labels) => pref({ labels })} label="Labels" /></Row>
        <Row label={`Ambient sound · ${pct(prefs.volume)}`}>
          <input type="range" min={0} max={1} step={0.05} value={prefs.volume} aria-label="Ambient sound volume" onChange={(e) => pref({ volume: Number(e.target.value) })} />
        </Row>
      </section>
      <div className="actions"><button className="btn" onClick={onExport}>Export map image</button></div>
    </Modal>
  );
}

// ------------------------------------------------------------------ grants
export function Grants({ client, s, onClose, notify }: { client: GameClient; s: ClientState; onClose: () => void; notify: (t: string, err?: boolean) => void }) {
  const info = s.info;
  if (!info) return null;
  const { active, done } = info.grants;
  const full = active.length >= MAX_ACTIVE_GRANTS;
  const status = (id: string) => (active.includes(id) ? 0 : done.includes(id) ? 2 : 1);
  const list = [...GRANTS].sort((a, b) => status(a.id) - status(b.id));
  const apply = async (id: string, name: string) => {
    const r = await client.run({ type: 'applyGrant', id });
    if (!r.ok) notify(r.error ?? 'Could not apply', true);
    else if (!client.state.info?.grants.done.includes(id)) notify(`Applied for ${name}`);
  };
  return (
    <Modal title="Grants" onClose={onClose} wide>
      <p className="hint">Apply for up to {MAX_ACTIVE_GRANTS} grants at a time. Each pays out once when its goal is met; goals you already meet pay out as soon as you apply. Trip goals count yesterday's total.</p>
      <div className="unlocks grants">
        {list.map((g) => {
          const st = status(g.id);
          const cur = Math.min(info.grantProgress[g.metric], g.target);
          const fmt = (v: number) => (g.metric === 'coverage' ? pct(v) : g.metric === 'trackKm' ? `${v.toFixed(1)} km` : num(v));
          return (
            <div key={g.id} className={`unlock${st === 2 ? ' on' : st === 0 ? ' active' : ''}`}>
              <b>{g.name} <span className="mono">{money(g.reward)}</span></b>
              <small>{g.desc}</small>
              {st === 2 ? <span>Awarded</span> : (
                <>
                  <meter min={0} max={g.target} value={cur} aria-label={`${g.name} progress`} />
                  <span>{fmt(cur)} / {fmt(g.target)}</span>
                  {st === 0 ? <span className="pending">Applied · in progress</span> : <button className="btn small" disabled={full} title={full ? `You already have ${MAX_ACTIVE_GRANTS} active grants` : undefined} onClick={() => void apply(g.id, g.name)}>Apply</button>}
                </>
              )}
            </div>
          );
        })}
      </div>
      <h3>Weekly ridership subsidy</h3>
      <p className="hint">Every 7 days, each line is paid for the highest tier its boardings reached that week: {RIDER_SUBSIDY.map((t) => `${num(t.riders)} → ${money(t.reward)}`).join(', ')}. Counts reset after each payout. Next payout at the end of day {(Math.floor((info.today.day) / 7) + 1) * 7}.</p>
      <table className="table">
        <thead><tr><th>Line</th><th>Boardings this week</th><th>Earning</th></tr></thead>
        <tbody>
          {s.net!.lines.map((l) => {
            const r = info.weekRiders[l.id] ?? 0;
            const next = RIDER_SUBSIDY.find((t) => r < t.riders);
            return <tr key={l.id}><td><i className="dot" style={{ background: l.color }} />{l.name}</td><td>{num(r)}{next && <small> / {num(next.riders)}</small>}</td><td>{money(riderSubsidy(r))}</td></tr>;
          })}
          {!s.net!.lines.length && <tr><td colSpan={3} className="muted">No lines yet</td></tr>}
        </tbody>
      </table>
    </Modal>
  );
}

// ------------------------------------------------------------------ help
const KEYS: [string, string][] = [
  ['V', 'Select and inspect. Drag a selected station to move it'],
  ['B', 'Build station'],
  ['L', 'Draw a line: click stops in order, double-click or Enter to open it. Click the first stop again to make a loop'],
  ['T', 'Lay track between two nodes (for branches and shared track)'],
  ['J', 'Place a junction'],
  ['X', 'Demolish'],
  ['Tab', 'Cycle surface / elevated / tunnel'],
  ['Backspace', 'Remove the last stop or waypoint while drawing'],
  ['Esc / right-click', 'Cancel'],
  ['Ctrl+Z / Ctrl+Y', 'Undo / redo'],
  ['Space', 'Pause or resume'],
  ['1 – 5', 'Speed 1×, 2×, 5×, 10×, or 1 day per second (fast-forward on yesterday’s numbers, trains stand still)'],
  ['O', 'Cycle overlays'],
  ['WASD / arrows / drag', 'Pan'],
  ['Wheel', 'Zoom to cursor'],
  ['H', 'Ambience view (hide the interface)'],
];

export function Help({ onClose }: { onClose: () => void }) {
  return (
    <Modal title="How to play" onClose={onClose}>
      <p>Your city grows wherever it is easy to get around. Place stations near homes and jobs, connect them with lines, and keep trains frequent and uncrowded. Ridership earns fares and city funding; good service attracts denser development, which unlocks new regions and technology.</p>
      <p>Lines auto-route along 45° tracks. Lines that share a segment run side by side and share capacity. Upgrade signalling for closer headways. Shortfalls are covered by a city loan, so you can always recover.</p>
      <dl className="keys">{KEYS.map(([k, v]) => <div key={k}><dt><kbd>{k}</kbd></dt><dd>{v}</dd></div>)}</dl>
    </Modal>
  );
}

// ------------------------------------------------------------------ new game
const MODES: { id: GameMode; name: string; desc: string }[] = [
  { id: 'organic', name: 'Organic City', desc: 'Start with a budget. Grow ridership, unlock land and technology.' },
  { id: 'sandbox', name: 'Sandbox', desc: 'Unlimited funds, all land and technology unlocked.' },
  { id: 'zen', name: 'Zen', desc: 'No money and no disruptions. Just build and watch the city grow.' },
];

const randomSeed = () => Math.random().toString(36).slice(2, 8);

export function NewGame({ onStart, onLoadSlot, onLoadFile, canClose, onClose, latest, slots }: { onStart: (o: { seed: string; mode: GameMode; cityName?: string }) => void; onLoadSlot: (id: string) => void; slots: SlotMeta[]; onLoadFile: (f: File) => void; canClose: boolean; onClose: () => void; latest: SlotMeta | null }) {
  const [seed, setSeed] = useState(randomSeed);
  const [mode, setMode] = useState<GameMode>('organic');
  const [name, setName] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);
  return (
    <div className="title-screen">
      <div className="title-card panel">
        <div className="brand">
          <svg viewBox="0 0 32 32" aria-hidden="true"><path d="M6 22 L13 15 L19 15 L26 8" stroke="#94bdf0" strokeWidth="3.2" fill="none" strokeLinecap="round" strokeLinejoin="round" /><path d="M6 10 L12 16 L12 26" stroke="#f2a7a0" strokeWidth="3.2" fill="none" strokeLinecap="round" strokeLinejoin="round" /><circle cx="12.5" cy="15.5" r="3.6" fill="#f4f1ea" stroke="#11151b" strokeWidth="1.6" /></svg>
          <div><h1>Metroform</h1></div>
        </div>
        {latest && (
          <button className="continue" onClick={() => onLoadSlot(latest.id)}>
            <span>Continue</span>
            <small>{latest.cityName} · Day {latest.day} · {num(latest.population)} people</small>
          </button>
        )}
        {slots.length > 1 && (
          <details className="title-saves">
            <summary>Saved games ({slots.length})</summary>
            <ul className="slots">
              {slots.map((sl) => (
                <li key={sl.id}>
                  <div><b>{sl.name}</b><small>{sl.id === 'autosave' ? 'Autosave · ' : ''}{sl.cityName} · Day {sl.day} · {num(sl.population)} people · {sl.mode} · {new Date(sl.savedAt).toLocaleString()}</small></div>
                  <div className="slot-actions"><button className="btn small" onClick={() => onLoadSlot(sl.id)}>Load</button></div>
                </li>
              ))}
            </ul>
          </details>
        )}
        <div className="modes" role="radiogroup" aria-label="Game mode">
          {MODES.map((m) => (
            <button key={m.id} role="radio" aria-checked={mode === m.id} className={`mode${mode === m.id ? ' on' : ''}`} onClick={() => setMode(m.id)}>
              <b>{m.name}</b><span>{m.desc}</span>
            </button>
          ))}
        </div>
        <div className="row-inputs">
          <label className="field grow">City name<input placeholder="Generated from the seed" value={name} maxLength={40} onChange={(e) => setName(e.target.value)} /></label>
          <label className="field">Seed
            <span className="seed"><input value={seed} onChange={(e) => setSeed(e.target.value)} maxLength={24} /><button className="icon-btn" title="Random seed" aria-label="Random seed" onClick={() => setSeed(randomSeed())}>↻</button></span>
          </label>
        </div>
        <div className="actions">
          {canClose && <button className="btn" onClick={onClose}>Back</button>}
          <button className="btn" onClick={() => fileRef.current?.click()}>Import save</button>
          <input ref={fileRef} type="file" accept=".metroform,.json,.gz" hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) onLoadFile(f); e.target.value = ''; }} />
          <button className="btn primary" onClick={() => onStart({ seed: seed.trim() || randomSeed(), mode, cityName: name.trim() || undefined })}>Found city</button>
        </div>
      </div>
    </div>
  );
}
