import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { GameClient } from '../game/client';
import { importFile, listSlots, readSlot, writeSlot, type SlotMeta } from '../game/storage';
import { MapRenderer, type OverlayMode } from '../render/renderer';
import { Ambience } from '../audio/ambient';
import { FAST_SPEED, SPEEDS } from '../game/protocol';
import type { GameMode, TrackKind } from '../sim/types';
import { ToolController, type ToolId } from './tools';
import { Inspector } from './panels';
import { Analytics, Grants, Help, History, NewGame, Saves, Settings, Trains, type Prefs } from './modals';
import { clock, dayLabel, money, num } from './format';
import type { DayStats, Line } from '../sim/types';
import type { InfoView } from '../game/protocol';

const fine = (v: number) => `${v < 0 ? '−' : ''}${Math.abs(v) >= 1e6 ? `${(Math.abs(v) / 1e6).toFixed(2)}M` : `${Math.round(Math.abs(v) / 1e3)}k`}`;

/** Day ledger: what came in and went out, and whether the network pays its way before construction. */
function ledger(d: DayStats) {
  const capital = d.capital ?? 0, upkeep = d.upkeep ?? 0;
  const running = d.costs - capital - upkeep, retail = d.retail ?? 0;
  return { fares: d.revenue, retail, funding: d.funding, running, upkeep, capital, operating: d.revenue + retail + d.funding - running - upkeep, net: d.revenue + retail + d.funding - d.costs };
}

function FundsCard({ today, yesterday, week, balance, debt, onClose }: { today: DayStats; yesterday?: DayStats; week: DayStats[]; balance: number; debt: number; onClose: () => void }) {
  const t = ledger(today), y = yesterday && ledger(yesterday);
  const avg = week.length ? week.reduce((a, d) => a + ledger(d).operating, 0) / week.length : null;
  const row = (k: string, a: number, b: number | undefined, sign = 1) => (
    <tr><th>{k}</th><td className="mono">{fine(sign * a)}</td><td className="mono">{b === undefined ? '—' : fine(sign * b)}</td></tr>
  );
  return (
    <div className="funds-card panel" role="dialog" aria-label="Money breakdown">
      <header><b>Money</b><button className="icon-btn" onClick={onClose} aria-label="Close">×</button></header>
      <table>
        <thead><tr><th /><th>Today so far</th><th>Yesterday</th></tr></thead>
        <tbody>
          {row('Fares', t.fares, y?.fares)}
          {row('Station retail', t.retail, y?.retail)}
          {row('City funding', t.funding, y?.funding)}
          {row('Train running & crew', t.running, y?.running, -1)}
          {row('Maintenance', t.upkeep, y?.upkeep, -1)}
          <tr className="sum"><th>Operating result</th><td className={`mono ${t.operating < 0 ? 'bad' : 'good'}`}>{fine(t.operating)}</td><td className={`mono ${(y?.operating ?? 0) < 0 ? 'bad' : 'good'}`}>{y ? fine(y.operating) : '—'}</td></tr>
          {row('Construction & purchases', t.capital, y?.capital, -1)}
          <tr className="sum"><th>Net change</th><td className="mono">{fine(t.net)}</td><td className="mono">{y ? fine(y.net) : '—'}</td></tr>
        </tbody>
      </table>
      <p className="hint">
        Funding and maintenance settle at midnight. {avg !== null && <>Last {week.length} day{week.length > 1 ? 's' : ''}: <b className={avg < 0 ? 'bad' : 'good'}>{fine(avg)}/day</b> operating.</>}
      </p>
      <div className="funds-foot"><span>Balance <b className="mono">{fine(balance)}</b></span>{debt > 0 && <span>Loan <b className="mono bad">{fine(debt)}</b></span>}</div>
    </div>
  );
}

/** Boardings per line: today so far, yesterday, and since the last weekly subsidy. */
function RidershipCard({ info, lines, onPick, onClose }: { info: InfoView; lines: Line[]; onPick: (id: number) => void; onClose: () => void }) {
  const rows = lines.map((l) => ({ l, t: info.lineToday[l.id] ?? 0, y: info.lineYesterday[l.id] ?? 0, w: info.weekRiders[l.id] ?? 0 })).sort((a, b) => b.t - a.t);
  const sum = (k: 't' | 'y' | 'w') => rows.reduce((a, r) => a + r[k], 0);
  return (
    <div className="funds-card riders panel" role="dialog" aria-label="Ridership by line">
      <header><b>Ridership by line</b><button className="icon-btn" onClick={onClose} aria-label="Close">×</button></header>
      <table>
        <thead><tr><th /><th>Today</th><th>Yesterday</th><th>This week</th></tr></thead>
        <tbody>
          {rows.map(({ l, t, y, w }) => (
            <tr key={l.id}>
              <th><button className="link" onClick={() => onPick(l.id)}><i className="dot" style={{ background: l.color }} />{l.name}</button></th>
              <td className="mono">{num(t)}</td>
              <td className="mono">{num(y)}</td>
              <td className="mono">{num(w)}</td>
            </tr>
          ))}
          {!rows.length && <tr><th colSpan={4}>No lines yet</th></tr>}
          <tr className="sum"><th>All lines</th><td className="mono">{num(sum('t'))}</td><td className="mono">{num(sum('y'))}</td><td className="mono">{num(sum('w'))}</td></tr>
        </tbody>
      </table>
      <p className="hint">Boardings: a trip with a change counts on both lines, so these add up to more than trips.</p>
    </div>
  );
}

type ModalId = 'analytics' | 'trains' |'grants' | 'saves' | 'settings' | 'help' | 'history' | 'new' | null;

const TOOLS: { id: ToolId; key: string; name: string; icon: ReactNode }[] = [
  { id: 'select', key: 'V', name: 'Select', icon: <path d="M6 4l11 6.5-5 1.2 3 5.8-2.2 1.1-3-5.8L6 16z" /> },
  { id: 'station', key: 'B', name: 'Station', icon: <><circle cx="12" cy="12" r="5.5" /><circle cx="12" cy="12" r="2.2" className="fill" /></> },
  { id: 'line', key: 'L', name: 'Line', icon: <><path d="M4 18l6-6h5l5-5" /><circle cx="4" cy="18" r="1.8" className="fill" /><circle cx="20" cy="7" r="1.8" className="fill" /></> },
  { id: 'track', key: 'T', name: 'Track', icon: <><path d="M5 19L19 5" /><path d="M8 20l-3-3M11 17l-3-3M14 14l-3-3M17 11l-3-3M20 8l-3-3" /></> },
  { id: 'junction', key: 'J', name: 'Junction', icon: <><path d="M4 18L12 10L20 18M12 10V4" /><circle cx="12" cy="10" r="2" className="fill" /></> },
  { id: 'demolish', key: 'X', name: 'Demolish', icon: <path d="M6 6l12 12M18 6L6 18" /> },
];

const LEVELS: { id: TrackKind; name: string; unlock?: string }[] = [
  { id: 'surface', name: 'Surface' },
  { id: 'elevated', name: 'Elevated', unlock: 'elevated' },
  { id: 'tunnel', name: 'Tunnel', unlock: 'tunnel' },
];

const OVERLAYS: { id: OverlayMode; name: string; legend?: [string, string, string] }[] = [
  { id: 'none', name: 'Map' },
  { id: 'demand', name: 'Demand', legend: ['Homes', 'Jobs', 'linear-gradient(90deg,#78beff,#ffaa6e)'] },
  { id: 'coverage', name: 'Coverage', legend: ['Well served', 'Unserved', 'linear-gradient(90deg,#5ec4b6,#f2c46e,#f06e64)'] },
  { id: 'crowding', name: 'Crowding', legend: ['Seats free', 'Packed', 'linear-gradient(90deg,#5ec4b6,#f2c46e,#f06e64)'] },
  { id: 'congestion', name: 'Congestion', legend: ['Free track', 'At capacity', 'linear-gradient(90deg,#5ec4b6,#f2c46e,#f06e64)'] },
];

const HINTS: Record<ToolId, string> = {
  select: 'Click anything to inspect it · drag to pan · drag a selected station to move it',
  station: 'Click to place a station · click existing track for an infill station on its lines · Tab changes level',
  line: 'Click stops in order (empty ground adds a station) · double-click, Enter or right-click to open the line · click the first stop to loop',
  track: 'Click a start node · click ground to add bends · click a station or junction to connect · double-click or Enter ends at a new junction · Esc stops',
  junction: 'Click to place a junction for branches',
  demolish: 'Click a station or track to remove it',
  waypoints: 'Click to add bend points · Backspace removes the last · Enter applies · Esc cancels',
};

function loadPrefs(): Prefs {
  const base: Prefs = { volume: 0.4, labels: true, quality: 'high', theme: 'dark' };
  try {
    const p: Prefs = { ...base, ...JSON.parse(localStorage.getItem('metroform.prefs') ?? '{}') };
    if ((p.quality as string) === 'low') p.quality = 'fast'; // pre-quality-modes prefs
    return p;
  } catch { return base; }
}

function useTicker(ms: number) {
  const [, set] = useState(0);
  useEffect(() => { const t = setInterval(() => set((v) => v + 1), ms); return () => clearInterval(t); }, [ms]);
}

export function App() {
  const [client] = useState(() => new GameClient());
  const [audio] = useState(() => new Ambience());
  const hostRef = useRef<HTMLDivElement>(null);
  const [renderer, setRenderer] = useState<MapRenderer | null>(null);
  const [tools, setTools] = useState<ToolController | null>(null);
  const [screen, setScreen] = useState<'title' | 'game'>('title');
  const [modal, setModal] = useState<ModalId>(null);
  const [overlay, setOverlay] = useState<OverlayMode>('none');
  const [ambient, setAmbient] = useState(false);
  const [fundsOpen, setFundsOpen] = useState(false);
  const [ridersOpen, setRidersOpen] = useState(false);
  const [prefs, setPrefsState] = useState<Prefs>(loadPrefs);
  const [toasts, setToasts] = useState<{ id: number; text: string; kind: string; x?: number; y?: number; at: number }[]>([]);
  const [slots, setSlots] = useState<SlotMeta[]>([]);
  const latest = slots.find((x) => x.id === 'autosave') ?? slots[0] ?? null;
  const seenNotice = useRef(Infinity);
  const s = useSyncExternalStore(client.subscribe, client.getState);
  const ts = useSyncExternalStore(tools?.subscribe ?? noopSub, tools?.getState ?? nullState);
  useTicker(250);

  const toast = useCallback((text: string, kind = 'info', x?: number, y?: number) => {
    setToasts((t) => [...t.slice(-4), { id: Math.random(), text, kind, x, y, at: performance.now() }]);
  }, []);

  // renderer + tools lifecycle
  useEffect(() => {
    const r = new MapRenderer(hostRef.current!, client);
    const tc = new ToolController(client, r);
    setRenderer(r);
    if (import.meta.env.DEV) Object.assign(window, { __mf: { client, renderer: r } });
    setTools(tc);
    client.onError = (m) => toast(m, 'warn');
    client.newGame({ seed: 'harbour-light', mode: 'zen' });
    client.setSpeed(2);
    r.ambient = true;
    void listSlots().then(setSlots).catch(() => {});
    return () => { r.dispose(); audio.dispose(); };
  }, [client, audio, toast]);

  useEffect(() => {
    if (!tools) return;
    tools.onBuild = (ok) => audio.chime(ok ? 'build' : 'error');
  }, [tools, audio]);

  useEffect(() => { if (ts?.message) toast(ts.message.text, ts.message.kind === 'error' ? 'warn' : 'info'); }, [ts?.message, toast]);

  // prefs
  const setPrefs = (p: Prefs) => { setPrefsState(p); localStorage.setItem('metroform.prefs', JSON.stringify(p)); };
  useEffect(() => {
    audio.setVolume(screen === 'game' || ambient ? prefs.volume : 0);
    if (renderer) { renderer.labelsVisible = prefs.labels; renderer.setQuality(prefs.quality); renderer.autoTheme = prefs.theme === 'auto'; if (prefs.theme !== 'auto') renderer.setTheme(prefs.theme); }
  }, [prefs, renderer, audio, screen, ambient]);
  useEffect(() => { if (renderer) renderer.ambient = screen === 'title' || ambient; }, [renderer, screen, ambient]);

  // notices -> toasts
  useEffect(() => {
    const ns = s.info?.notices;
    if (!ns || screen !== 'game') return;
    if (seenNotice.current === Infinity) { seenNotice.current = ns.at(-1)?.id ?? 0; return; }
    const fresh = ns.filter((n) => n.id > seenNotice.current);
    if (!fresh.length) return;
    seenNotice.current = fresh[fresh.length - 1].id;
    for (const n of fresh.slice(-3)) toast(n.text, n.kind, n.x, n.y);
    if (fresh.some((n) => n.kind === 'event' || n.kind === 'good')) audio.chime('notice');
  }, [s.info?.notices, screen, toast, audio]);

  useEffect(() => {
    const t = setInterval(() => setToasts((v) => v.filter((x) => performance.now() - x.at < 9000)), 1000);
    return () => clearInterval(t);
  }, []);

  // autosave once per game day and when the tab is hidden
  const lastDay = useRef(-1);
  const autosave = useCallback(async () => {
    if (screen !== 'game' || !client.state.init) return;
    try {
      const file = await client.save();
      const st = client.state;
      await writeSlot({ id: 'autosave', name: 'Autosave', savedAt: new Date().toISOString(), cityName: st.city?.name ?? 'City', day: Math.floor(client.frame.time / 86400) + 1, population: st.info?.population ?? 0, mode: st.init?.mode ?? 'organic' }, file);
    } catch (e) { toast(`Autosave failed: ${e instanceof Error ? e.message : e}`, 'warn'); }
  }, [client, screen, toast]);
  useEffect(() => {
    const t = setInterval(() => {
      const d = Math.floor(client.frame.time / 86400);
      if (lastDay.current >= 0 && d !== lastDay.current) void autosave();
      lastDay.current = d;
    }, 2000);
    const vis = () => { if (document.visibilityState === 'hidden') void autosave(); };
    document.addEventListener('visibilitychange', vis);
    return () => { clearInterval(t); document.removeEventListener('visibilitychange', vis); };
  }, [client, autosave]);

  // ambient city hum follows the clock
  useEffect(() => {
    const h = (client.frame.time % 86400) / 3600;
    audio.setActivity(h > 6 && h < 22 ? 1 - Math.abs(h - 14) / 10 : 0.1);
  });

  const enterGame = (speed = 1) => {
    seenNotice.current = Infinity;
    lastDay.current = -1;
    setScreen('game');
    setModal(null);
    setOverlay('none');
    renderer?.setOverlay('none');
    tools?.setTool('select');
    tools?.select(null);
    client.setSpeed(speed);
    audio.start();
  };
  const startNew = (o: { seed: string; mode: GameMode; cityName?: string }) => { client.newGame(o); enterGame(1); };
  const loadSlot = async (id: string) => {
    const f = await readSlot(id);
    if (!f) { toast('Save not found', 'warn'); return; }
    client.load(f);
    enterGame(0);
  };
  const loadFile = async (file: File) => {
    try { client.load(await importFile(file)); enterGame(0); } catch (e) { toast(e instanceof Error ? e.message : String(e), 'warn'); }
  };
  const exportMap = async () => {
    if (!renderer) return;
    const blob = await renderer.exportImage(`${s.city?.name ?? 'Metroform'} · ${dayLabel(client.frame.time)}`);
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${(s.city?.name ?? 'metroform').replace(/\W+/g, '-').toLowerCase()}-map.png`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };
  const pickOverlay = (o: OverlayMode) => { setOverlay(o); renderer?.setOverlay(o); };
  const speedIdx = SPEEDS.indexOf(client.frame.speed);
  const setSpeed = (v: number) => { client.setSpeed(v); audio.start(); };

  // keyboard
  useEffect(() => {
    if (!tools || screen !== 'game') return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement)?.closest?.('input, textarea, select') || modal && modal !== 'history') return;
      const k = e.key.toLowerCase();
      if ((e.ctrlKey || e.metaKey) && k === 'z') { e.preventDefault(); void (e.shiftKey ? client.redo() : client.undo()).then((r) => r.label && toast(`${e.shiftKey ? 'Redid' : 'Undid'}: ${r.label}`)); return; }
      if ((e.ctrlKey || e.metaKey) && k === 'y') { e.preventDefault(); void client.redo().then((r) => r.label && toast(`Redid: ${r.label}`)); return; }
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (ambient) { if (k === 'h' || k === 'escape') setAmbient(false); return; }
      const tool = TOOLS.find((t) => t.key.toLowerCase() === k);
      if (tool) { tools.setTool(tool.id); return; }
      switch (k) {
        case 'escape': tools.cancel(); break;
        case 'enter': void tools.finish(); break;
        case 'backspace': e.preventDefault(); tools.backstep(); break;
        case 'delete': {
          const sel = tools.state.selection;
          if (sel?.kind === 'station') void tools.run({ type: 'demolishStation', id: sel.id });
          if (sel?.kind === 'segment') void tools.run({ type: 'demolishSegment', id: sel.id });
          break;
        }
        case 'tab': {
          e.preventDefault();
          const avail = LEVELS.filter((l) => !l.unlock || s.net?.unlocks.includes(l.unlock));
          const i = avail.findIndex((l) => l.id === tools.state.level);
          tools.setLevel(avail[(i + 1) % avail.length].id);
          break;
        }
        case ' ': e.preventDefault(); setSpeed(client.frame.speed ? 0 : 1); break;
        case '1': case '2': case '3': case '4': case '5': setSpeed(SPEEDS[Number(k)]); break;
        case 'o': { const i = OVERLAYS.findIndex((o) => o.id === overlay); pickOverlay(OVERLAYS[(i + 1) % OVERLAYS.length].id); break; }
        case 'h': setAmbient(true); setModal(null); break;
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const free = s.init?.mode !== 'organic';
  const info = s.info, net = s.net;
  const est = ts?.estimate, hover = ts?.hover;
  const showUi = screen === 'game' && !ambient;
  const money$ = client.frame.money;
  const lowFunds = !free && money$ < 5e6;

  return (
    <div className={`app${showUi ? '' : ' bare'}`}>
      <div className="map-host" ref={hostRef} />
      {screen === 'title' && <NewGame latest={latest} slots={slots} canClose={false} onClose={() => {}} onStart={startNew} onLoadSlot={(id) => void loadSlot(id)} onLoadFile={(f) => void loadFile(f)} />}
      {screen === 'game' && modal === 'new' && <NewGame latest={null} slots={[]} canClose onClose={() => setModal(null)} onStart={startNew} onLoadSlot={() => {}} onLoadFile={(f) => void loadFile(f)} />}
      {ambient && <button className="ambient-exit" onClick={() => setAmbient(false)}>Press H to return</button>}

      {showUi && modal !== 'new' && (
        <>
          <header className="topbar panel">
            <div className="city">
              <b>{s.city?.name ?? '…'}</b>
              <span>{dayLabel(client.frame.time)} · <span className="mono">{clock(client.frame.time)}</span></span>
            </div>
            <div className="speeds" role="group" aria-label="Game speed">
              {SPEEDS.map((v, i) => (
                <button key={v} className={speedIdx === i ? 'on' : ''} onClick={() => setSpeed(v)}
                  aria-label={v === FAST_SPEED ? 'Fast-forward, 1 day per second' : v ? `Speed ${v}×` : 'Pause'}
                  title={v === FAST_SPEED ? `1 day per second: fast-forwards on yesterday's numbers, trains stand still (${i})` : v ? `${v}× (${i})` : 'Pause (Space)'}>
                  {v === FAST_SPEED ? '1d/s' : v ? `${v}×` : <svg viewBox="0 0 12 12" aria-hidden="true"><rect x="2.5" y="2" width="2.5" height="8" rx="0.6" /><rect x="7" y="2" width="2.5" height="8" rx="0.6" /></svg>}
                </button>
              ))}
            </div>
            <div className="kpi-row">
              {!free && (
                <div className="funds-wrap">
                  <button className={`kpi${lowFunds ? ' warn' : ''}`} aria-expanded={fundsOpen} title="Show the money breakdown" onClick={() => setFundsOpen(!fundsOpen)}><span>Funds</span><b className="mono">{money(money$)}</b></button>
                  {fundsOpen && info && <FundsCard today={info.today} yesterday={info.stats[info.stats.length - 1]} week={info.stats.slice(-7)} balance={money$} debt={info.debt} onClose={() => setFundsOpen(false)} />}
                </div>
              )}
              <div className="kpi"><span>Population</span><b className="mono">{num(info?.population ?? 0)}</b></div>
              <div className="funds-wrap">
                <button className="kpi" aria-expanded={ridersOpen} title="Show ridership by line" onClick={() => setRidersOpen(!ridersOpen)}><span>Trips today</span><b className="mono">{num(info?.today.trips ?? 0)}</b></button>
                {ridersOpen && info && net && <RidershipCard info={info} lines={net.lines} onPick={(id) => tools?.select({ kind: 'line', id })} onClose={() => setRidersOpen(false)} />}
              </div>
            </div>
            <div className="spacer" />
            <div className="undo" role="group" aria-label="History">
              <button className="icon-btn" disabled={!net?.undo} onClick={() => void client.undo()} title={net?.undo ? `Undo ${net.undo} (Ctrl+Z)` : 'Nothing to undo'} aria-label="Undo">↶</button>
              <button className="icon-btn" disabled={!net?.redo} onClick={() => void client.redo()} title={net?.redo ? `Redo ${net.redo} (Ctrl+Y)` : 'Nothing to redo'} aria-label="Redo">↷</button>
            </div>
            <nav className="menu">
              <button onClick={() => setModal('analytics')}>Analytics</button>
              <button onClick={() => setModal('trains')}>Trains</button>
              {!free && <button onClick={() => setModal('grants')}>Grants{info?.grants.active.length ? ` (${info.grants.active.length})` : ''}</button>}
              <button onClick={() => setModal('history')}>History</button>
              <button onClick={() => setModal('saves')}>Saves</button>
              <button onClick={() => setModal('settings')}>Settings</button>
              <button onClick={() => setModal('help')} aria-label="Help">?</button>
              <button onClick={() => { setModal('new'); }}>New city</button>
            </nav>
          </header>

          {modal !== 'history' && (
            <nav className="toolbar panel" aria-label="Tools">
              {TOOLS.map((t) => (
                <button key={t.id} className={ts?.tool === t.id || (t.id === 'select' && ts?.tool === 'waypoints') ? 'on' : ''} onClick={() => tools?.setTool(t.id)} title={`${t.name} (${t.key})`} aria-label={t.name} aria-pressed={ts?.tool === t.id}>
                  <svg viewBox="0 0 24 24" aria-hidden="true">{t.icon}</svg>
                  <kbd>{t.key}</kbd>
                </button>
              ))}
              {ts && ['station', 'line', 'track', 'junction'].includes(ts.tool) && (
                <div className="levels" role="radiogroup" aria-label="Build level">
                  {LEVELS.map((l) => {
                    const locked = !!l.unlock && !net?.unlocks.includes(l.unlock);
                    return <button key={l.id} role="radio" aria-checked={ts.level === l.id} className={`${ts.level === l.id ? 'on' : ''} lvl-${l.id}`} disabled={locked} onClick={() => tools?.setLevel(l.id)} title={locked ? `${l.name}: not unlocked yet` : `${l.name} (Tab)`}>{l.name}</button>;
                  })}
                </div>
              )}
            </nav>
          )}

          <div className="overlays panel" role="radiogroup" aria-label="Overlay">
            {OVERLAYS.map((o) => <button key={o.id} role="radio" aria-checked={overlay === o.id} className={overlay === o.id ? 'on' : ''} onClick={() => pickOverlay(o.id)}>{o.name}</button>)}
            {OVERLAYS.find((o) => o.id === overlay)?.legend && (() => {
              const [a, b, g] = OVERLAYS.find((o) => o.id === overlay)!.legend!;
              return <div className="legend-bar"><span>{a}</span><i style={{ background: g }} /><span>{b}</span></div>;
            })()}
          </div>

          {modal !== 'history' && net && (
            <section className="lines panel" aria-label="Lines">
              <header><span>Lines</span><button className="btn small" onClick={() => tools?.setTool('line')}>+ New line</button></header>
              {net.lines.length === 0 && <p className="hint">Place a few stations (B), then draw a line through them (L).</p>}
              <ul>
                {net.lines.map((l) => {
                  const n = net.trains.filter((t) => t.lineId === l.id).length;
                  const sel = ts?.selection?.kind === 'line' && ts.selection.id === l.id;
                  return (
                    <li key={l.id}>
                      <button className={sel ? 'on' : ''} onClick={() => tools?.select(sel ? null : { kind: 'line', id: l.id })}>
                        <i style={{ background: l.color }} /><span>{l.name}</span><small>{n} train{n === 1 ? '' : 's'}</small>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </section>
          )}

          {tools && ts && modal !== 'history' && <Inspector selection={ts.selection} s={s} tools={tools} free={free} />}

          {ts && modal !== 'history' && <div className="hintbar">{HINTS[ts.tool]}</div>}

          {est && hover && (
            <div className="cursor-tip" style={{ transform: `translate(${hover.sx + 18}px, ${hover.sy + 64}px)` }}>
              <b>{est.label}</b>
              {!free && <span className="mono">{money(est.cost)}</span>}
              {est.errors.slice(0, 2).map((e) => <div key={e} className="err">{e}</div>)}
              {est.warnings.slice(0, 2).map((w) => <div key={w} className="wrn">{w}</div>)}
            </div>
          )}

          <div className="toasts" aria-live="polite">
            {toasts.map((t) => (
              <button key={t.id} className={`toast ${t.kind}`} onClick={() => { if (t.x !== undefined && t.y !== undefined) renderer?.focus(t.x, t.y); setToasts((v) => v.filter((x) => x.id !== t.id)); }}>
                {t.text}
              </button>
            ))}
          </div>

          {client.frame.speed === 0 && modal !== 'history' && <div className="paused-chip">Paused · Space to resume</div>}
          {client.frame.speed === FAST_SPEED && modal !== 'history' && <div className="paused-chip">Fast-forward · building paused</div>}

          {modal === 'analytics' && <Analytics s={s} onClose={() => setModal(null)} onRoute={(a, b) => void client.journey(a, b).then((legs) => {
            if (!legs?.length) { toast('No route between these stations right now', 'warn'); return; }
            setModal(null);
            tools?.select({ kind: 'journey', from: a, to: b, legs });
            const st = s.cache?.stationById.get(a);
            if (st) renderer?.focus(st.x, st.y);
          })} />}
          {modal === 'trains' && <Trains s={s} onClose={() => setModal(null)} onPick={(id) => { tools?.select({ kind: 'train', id }); renderer?.focusTrain(id); setModal(null); }} />}
          {modal === 'saves' &&<Saves client={client} s={s} onClose={() => setModal(null)} onLoaded={() => enterGame(0)} notify={(t, err) => toast(t, err ? 'warn' : 'good')} />}
          {modal === 'settings' && <Settings client={client} s={s} prefs={prefs} setPrefs={setPrefs} onClose={() => setModal(null)} onExport={() => void exportMap()} />}
          {modal === 'grants' && <Grants client={client} s={s} onClose={() => setModal(null)} notify={(t, err) => toast(t, err ? 'warn' : 'good')} />}
          {modal === 'help' && <Help onClose={() => setModal(null)} />}
          {modal === 'history' && renderer && <History client={client} renderer={renderer} s={s} onClose={() => setModal(null)} />}
        </>
      )}
    </div>
  );
}

const noopSub = () => () => {};
const nullState = () => null;
