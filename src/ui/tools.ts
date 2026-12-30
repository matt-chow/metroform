import { projectOnPolyline, type Pt } from '../sim/geometry';
import type { JourneyLeg } from '../sim/routing';
import { estimateStation, estimateTrack, findSegment, segmentPath } from '../sim/net';
import type { Command } from '../sim/sim';
import { LINE_COLORS } from '../sim/sim';
import { STOCK, WALK_RADIUS, type TrackKind } from '../sim/types';
import type { GameClient } from '../game/client';
import type { Blueprint } from '../render/network';
import type { MapRenderer, Pick } from '../render/renderer';

export type ToolId = 'select' | 'station' | 'line' | 'track' | 'junction' | 'demolish' | 'waypoints';
export type Selection =
  | { kind: 'station'; id: number }
  | { kind: 'segment'; id: number }
  | { kind: 'line'; id: number }
  | { kind: 'train'; id: number }
  | { kind: 'building'; cell: number }
  | { kind: 'region'; region: number }
  | { kind: 'journey'; from: number; to: number; legs: JourneyLeg[] }
  | null;

/** A node in a draft: an existing station id, or a new one to build. */
type DraftNode = { id: number } | { x: number; y: number };

export interface ToolState {
  tool: ToolId;
  level: TrackKind;
  selection: Selection;
  draft: DraftNode[];
  extend: { lineId: number; atStart: boolean } | null;
  hover: { x: number; y: number; sx: number; sy: number } | null;
  estimate: { cost: number; errors: string[]; warnings: string[]; label: string } | null;
  waypoints: Pt[];
  message: { text: string; kind: 'error' | 'info'; at: number } | null;
}

export class ToolController {
  state: ToolState = { tool: 'select', level: 'surface', selection: null, draft: [], extend: null, hover: null, estimate: null, waypoints: [], message: null };
  private listeners = new Set<() => void>();
  private moving: { id: number; x: number; y: number } | null = null;
  onBuild: ((ok: boolean) => void) | null = null;

  constructor(private client: GameClient, private r: MapRenderer) {
    r.onPointer = (type, p, e) => this.pointer(type, p, e);
  }

  subscribe = (l: () => void) => { this.listeners.add(l); return () => this.listeners.delete(l); };
  getState = () => this.state;
  private set(patch: Partial<ToolState>) {
    this.state = { ...this.state, ...patch };
    for (const l of this.listeners) l();
  }

  // ------------------------------------------------------------ public API
  setTool(tool: ToolId) {
    this.set({ tool, draft: [], extend: null, estimate: null, waypoints: tool === 'waypoints' ? this.currentWaypoints() : [] });
    this.r.toolCapturesDrag = false;
    this.preview();
  }

  setLevel(level: TrackKind) { this.set({ level }); this.preview(); }

  select(selection: Selection) {
    this.set({ selection });
    const s = selection;
    this.r.setStyle({
      selectedStation: s?.kind === 'station' ? s.id : null,
      selectedSegment: s?.kind === 'segment' ? s.id : null,
      highlightLine: s?.kind === 'line' ? s.id : null,
      selectedTrain: s?.kind === 'train' ? s.id : null,
      journey: s?.kind === 'journey' ? s.legs : null,
    });
  }

  startExtend(lineId: number, atStart: boolean) {
    const line = this.client.state.cache?.lineById.get(lineId);
    if (!line) return;
    const end = atStart ? line.stops[0] : line.stops[line.stops.length - 1];
    this.set({ tool: 'line', draft: [{ id: end }], extend: { lineId, atStart }, estimate: null });
    this.preview();
  }

  editRoute(segId: number) {
    this.select({ kind: 'segment', id: segId });
    this.setTool('waypoints');
  }

  cancel() {
    if (this.state.draft.length || this.state.tool === 'waypoints') { this.setTool(this.state.tool === 'waypoints' ? 'select' : this.state.tool); return; }
    if (this.state.tool !== 'select') { this.setTool('select'); return; }
    this.select(null);
  }

  backstep() {
    if (this.state.tool === 'waypoints' || (this.state.tool === 'track' && this.state.waypoints.length)) { this.set({ waypoints: this.state.waypoints.slice(0, -1) }); this.preview(); return; }
    if (!this.state.draft.length) return;
    this.set({ draft: this.state.draft.slice(0, this.state.extend ? Math.max(1, this.state.draft.length - 1) : -1) });
    this.preview();
  }

  async finish() {
    const st = this.state;
    if (st.tool === 'waypoints' && st.selection?.kind === 'segment') {
      const seg = this.client.state.cache?.segById.get(st.selection.id);
      if (seg) await this.run({ type: 'editSegment', id: seg.id, waypoints: st.waypoints, flip: seg.flip });
      this.setTool('select');
      return;
    }
    if (st.tool === 'line') await this.commitLine(false);
    if (st.tool === 'track') await this.finishTrack();
  }

  /** End the track at the last bend point, building a junction there. */
  private async finishTrack() {
    const { draft, waypoints } = this.state;
    if (draft.length !== 1 || !waypoints.length) { this.cancel(); return; }
    await this.commitTrack([draft[0], waypoints[waypoints.length - 1]], waypoints.slice(0, -1));
  }

  /** Station tool over existing track: where an infill station would go. */
  private infillAt(p: Pick): { seg: number; x: number; y: number; level: TrackKind } | null {
    const cache = this.client.state.cache;
    const seg = p.kind === 'segment' && p.id !== undefined ? cache?.segById.get(p.id) : undefined;
    const pl = seg && cache?.geom.get(seg.id);
    if (!seg || !pl) return null;
    const q = projectOnPolyline(pl, p);
    return { seg: seg.id, x: q.x, y: q.y, level: seg.kind };
  }

  flash(text: string, kind: 'error' | 'info' = 'error') { this.set({ message: { text, kind, at: performance.now() } }); }

  async run(cmd: Command) {
    const res = await this.client.run(cmd);
    if (!res.ok) this.flash(res.error ?? 'Could not build');
    this.onBuild?.(res.ok);
    return res;
  }

  // ------------------------------------------------------------ helpers
  private snap(p: Pt): Pt {
    const snapping = this.client.state.net?.settings.snapping ?? true;
    if (!snapping) return { x: Math.round(p.x * 10) / 10, y: Math.round(p.y * 10) / 10 };
    return { x: Math.floor(p.x) + 0.5, y: Math.floor(p.y) + 0.5 };
  }

  private nodePt(n: DraftNode): Pt | null {
    if ('id' in n) { const s = this.client.state.cache?.stationById.get(n.id); return s ? { x: s.x, y: s.y } : null; }
    return n;
  }

  private currentWaypoints(): Pt[] {
    const sel = this.state.selection;
    if (sel?.kind !== 'segment') return [];
    return this.client.state.cache?.segById.get(sel.id)?.waypoints.slice() ?? [];
  }

  private stationEstimate(x: number, y: number, kind: 'station' | 'junction', level = this.state.level) {
    const city = this.client.cityModel(), net = this.client.state.net;
    if (!city || !net) return null;
    const sandbox = this.client.state.init?.mode === 'sandbox';
    const e = estimateStation(city, x, y, level, net.unlocks, sandbox);
    if (net.stations.some((o) => Math.hypot(o.x - x, o.y - y) < 1.5)) e.errors.unshift('Too close to another station');
    if (kind === 'junction') e.cost *= 0.3;
    return e;
  }

  private free() { return this.client.state.init?.mode !== 'organic'; }

  /** Blueprint + estimate for the current draft (plus a cursor node while drawing). */
  private preview() {
    const st = this.state, cache = this.client.state.cache, net = this.client.state.net, city = this.client.cityModel();
    if (!cache || !net || !city) return;
    const h = st.hover;
    const sandbox = this.client.state.init?.mode === 'sandbox';
    if (st.tool === 'station' || st.tool === 'junction') {
      if (!h) { this.r.drawPreview(null); this.set({ estimate: null }); return; }
      const infill = st.tool === 'station' ? this.infillAt(this.r.pick(h.sx, h.sy, true)) : null;
      const p = infill ?? this.snap(h), level = infill?.level ?? st.level;
      const e = this.stationEstimate(p.x, p.y, st.tool, level)!;
      this.r.drawPreview({ color: '#f4f1ea', kind: level, paths: [], ghosts: [{ x: p.x, y: p.y, ok: !e.errors.length, junction: st.tool === 'junction', radius: st.tool === 'station' ? WALK_RADIUS[0] : 0 }] });
      this.set({ estimate: { cost: this.free() ? 0 : e.cost, errors: e.errors, warnings: e.warnings, label: st.tool === 'junction' ? 'Junction' : infill ? 'Infill station: joins every line on this track' : 'Station' } });
      return;
    }
    if (st.tool === 'waypoints' && st.selection?.kind === 'segment') {
      const seg = cache.segById.get(st.selection.id);
      const a = seg && cache.stationById.get(seg.a), b = seg && cache.stationById.get(seg.b);
      if (!seg || !a || !b) return;
      const path = segmentPath(a, b, st.waypoints, seg.flip);
      const e = estimateTrack(city, path, seg.kind, net.unlocks, sandbox);
      this.r.drawPreview({ color: '#ffd28a', kind: seg.kind, paths: [{ pts: path, ok: !e.errors.length }], ghosts: st.waypoints.map((w) => ({ ...w, ok: true, junction: true })) });
      this.set({ estimate: { cost: this.free() ? 0 : e.cost * 0.35, errors: e.errors, warnings: e.warnings, label: 'Reroute' } });
      return;
    }
    if (st.tool !== 'line' && st.tool !== 'track') { this.r.drawPreview(null); if (st.estimate) this.set({ estimate: null }); return; }
    const nodes = st.draft.slice();
    if (h && nodes.length) {
      const pk = this.r.pick(h.sx, h.sy);
      nodes.push(pk.kind === 'station' && pk.id !== undefined ? { id: pk.id } : this.snap(h));
    }
    if (!nodes.length) {
      if (h) {
        const pk = this.r.pick(h.sx, h.sy);
        const p = pk.kind === 'station' ? { x: pk.x, y: pk.y } : this.snap(h);
        this.r.drawPreview({ color: '#f4f1ea', kind: st.level, paths: [], ghosts: pk.kind === 'station' ? [] : [{ ...p, ok: true, junction: st.tool === 'track' }] });
      } else this.r.drawPreview(null);
      this.set({ estimate: null });
      return;
    }
    let cost = 0;
    const errors: string[] = [], warnings: string[] = [];
    const ghosts: Blueprint['ghosts'] = [];
    const paths: Blueprint['paths'] = [];
    const line = st.extend ? cache.lineById.get(st.extend.lineId) : null;
    const color = line?.color ?? LINE_COLORS[net.lines.length % LINE_COLORS.length];
    for (const n of nodes) {
      if ('id' in n) continue;
      const e = this.stationEstimate(n.x, n.y, st.tool === 'track' ? 'junction' : 'station')!;
      cost += e.cost; errors.push(...e.errors); warnings.push(...e.warnings);
      ghosts.push({ x: n.x, y: n.y, ok: !e.errors.length, junction: st.tool === 'track', radius: st.tool === 'line' ? WALK_RADIUS[0] : 0 });
    }
    for (let i = 1; i < nodes.length; i++) {
      const a = nodes[i - 1], b = nodes[i];
      const pa = this.nodePt(a), pb = this.nodePt(b);
      if (!pa || !pb) continue;
      const existing = 'id' in a && 'id' in b ? findSegment(cache, a.id, b.id) : undefined;
      if (existing) { paths.push({ pts: cache.geom.get(existing.id)?.pts ?? [pa, pb], ok: true }); continue; }
      const path = segmentPath(pa, pb, st.tool === 'track' ? st.waypoints : [], false);
      const e = estimateTrack(city, path, st.level, net.unlocks, sandbox);
      cost += e.cost; errors.push(...e.errors); warnings.push(...e.warnings);
      paths.push({ pts: path, ok: !e.errors.length });
    }
    let label = st.tool === 'track' ? 'Track' : st.extend ? `Extend ${line?.name ?? ''}` : 'New line';
    if (st.tool === 'line' && !st.extend) {
      cost += 2 * (STOCK.light.minCars + 1) * STOCK.light.carPrice;
      if (nodes.length < 2) label = 'New line: pick the next stop';
    }
    if (st.tool === 'track') ghosts.push(...st.waypoints.map((w) => ({ ...w, ok: true, junction: true })));
    this.r.drawPreview({ color, kind: st.level, paths, ghosts });
    this.set({ estimate: { cost: this.free() ? 0 : cost, errors: [...new Set(errors)], warnings: [...new Set(warnings)], label } });
  }

  // ------------------------------------------------------------ pointer
  private pointer(type: 'down' | 'move' | 'up' | 'click' | 'dblclick' | 'context', p: Pick, e: PointerEvent | MouseEvent) {
    const st = this.state;
    if (type === 'move') {
      this.set({ hover: { x: p.x, y: p.y, sx: e.offsetX, sy: e.offsetY } });
      if (this.moving) {
        const q = this.snap(p);
        this.moving = { ...this.moving, ...q };
        this.r.drawPreview({ color: '#f4f1ea', kind: 'surface', paths: [], ghosts: [{ ...q, ok: true }] });
        return;
      }
      this.preview();
      return;
    }
    if (type === 'down' && st.tool === 'select' && p.kind === 'station' && st.selection?.kind === 'station' && st.selection.id === p.id) {
      this.moving = { id: p.id, x: p.x, y: p.y };
      this.r.toolCapturesDrag = true;
      return;
    }
    if (type === 'up' && this.moving) {
      const m = this.moving;
      this.moving = null;
      this.r.toolCapturesDrag = false;
      this.r.drawPreview(null);
      const orig = this.client.state.cache?.stationById.get(m.id);
      if (orig && Math.hypot(orig.x - m.x, orig.y - m.y) > 0.4) void this.run({ type: 'moveStation', id: m.id, x: m.x, y: m.y });
      return;
    }
    if (type === 'context') { if (st.tool === 'line' && st.draft.length >= 2) void this.commitLine(false); else if (st.tool === 'track' && st.waypoints.length) void this.finishTrack(); else this.cancel(); return; }
    if (type === 'dblclick') { if (st.tool === 'line') void this.commitLine(false); if (st.tool === 'track') void this.finishTrack(); return; }
    if (type !== 'click') return;
    switch (st.tool) {
      case 'select': this.clickSelect(p); break;
      case 'station': case 'junction': {
        // a passing train would otherwise hide the track from the pick and build an unsplit station on it
        const infill = st.tool === 'station' ? this.infillAt(this.r.pick(e.offsetX, e.offsetY, true)) : null;
        if (infill) { void this.run({ type: 'insertStation', seg: infill.seg, x: infill.x, y: infill.y }); break; }
        const q = this.snap(p);
        void this.run({ type: 'buildStation', x: q.x, y: q.y, level: st.level, kind: st.tool });
        break;
      }
      case 'demolish':
        if (p.kind === 'station' && p.id !== undefined) void this.run({ type: 'demolishStation', id: p.id });
        else if (p.kind === 'segment' && p.id !== undefined) void this.run({ type: 'demolishSegment', id: p.id });
        break;
      case 'line': case 'track': {
        const node: DraftNode = p.kind === 'station' && p.id !== undefined ? { id: p.id } : this.snap(p);
        const draft = st.draft;
        const first = draft[0];
        // clicking the first stop again closes a loop; a new (unbuilt) first stop or a near miss matches by position
        const fp = first && this.nodePt(first);
        const closes = first && ('id' in node ? 'id' in first && first.id === node.id : fp && Math.hypot(fp.x - node.x, fp.y - node.y) < 1.5);
        if (st.tool === 'line' && !st.extend && draft.length >= 3 && closes) { void this.commitLine(true); return; }
        const last = draft[draft.length - 1];
        // a repeat click on the last node is the first half of a double-click, which finishes the line
        if (last && ('id' in last ? 'id' in node && last.id === node.id : !('id' in node) && last.x === node.x && last.y === node.y)) return;
        if ('id' in node && draft.some((d) => 'id' in d && d.id === node.id) && !(st.extend && st.tool === 'line')) { this.flash('A line cannot visit the same stop twice'); return; }
        if (st.tool === 'track' && draft.length === 1) {
          // a station or junction ends the track; open ground adds a bend it runs through
          if ('id' in node) { void this.commitTrack([draft[0], node], st.waypoints); return; }
          const bend = st.waypoints[st.waypoints.length - 1];
          if (bend && bend.x === node.x && bend.y === node.y) return; // first half of a double-click
          this.set({ waypoints: [...st.waypoints, node] });
          this.preview();
          return;
        }
        const next = [...draft, node];
        this.set({ draft: next });
        this.preview();
        break;
      }
      case 'waypoints': {
        const seg = st.selection?.kind === 'segment' ? this.client.state.cache?.segById.get(st.selection.id) : undefined;
        const a = seg && this.client.state.cache?.stationById.get(seg.a), b = seg && this.client.state.cache?.stationById.get(seg.b);
        if (!a || !b) return;
        const q = this.snap(p);
        // insert where it adds the least length
        const pts = [a, ...st.waypoints, b];
        let bi = 0, bc = Infinity;
        for (let i = 0; i < pts.length - 1; i++) {
          const c = Math.hypot(pts[i].x - q.x, pts[i].y - q.y) + Math.hypot(pts[i + 1].x - q.x, pts[i + 1].y - q.y) - Math.hypot(pts[i].x - pts[i + 1].x, pts[i].y - pts[i + 1].y);
          if (c < bc) { bc = c; bi = i; }
        }
        const wps = st.waypoints.slice();
        wps.splice(bi, 0, q);
        this.set({ waypoints: wps });
        this.preview();
        break;
      }
    }
  }

  private clickSelect(p: Pick) {
    if (p.kind === 'station' && p.id !== undefined) this.select({ kind: 'station', id: p.id });
    else if (p.kind === 'train' && p.id !== undefined) this.select({ kind: 'train', id: p.id });
    else if (p.kind === 'segment' && p.id !== undefined) {
      const lines = this.client.state.cache?.segLines.get(p.id) ?? [];
      // clicking a line ribbon selects its line; clicking a selected line's track selects the segment
      const cur = this.state.selection;
      if (lines.length && !(cur?.kind === 'line' && lines.includes(cur.id)) && !(cur?.kind === 'segment' && cur.id === p.id)) this.select({ kind: 'line', id: lines[0] });
      else this.select({ kind: 'segment', id: p.id });
    } else if (p.cell !== undefined) {
      const city = this.client.cityModel();
      const x = p.cell % 128, y = Math.floor(p.cell / 128);
      const region = Math.floor(y / 32) * 4 + Math.floor(x / 32);
      if (city && !city.regionUnlocked[region]) this.select({ kind: 'region', region });
      else if (p.kind === 'building') this.select({ kind: 'building', cell: p.cell });
      else this.select(null);
    } else this.select(null);
  }

  /** Expand a draft into an atomic batch, creating new nodes first. */
  private nodesToBatch(draft: DraftNode[], kind: 'station' | 'junction'): { cmds: Command[]; ids: number[] } {
    const cmds: Command[] = [];
    const ids: number[] = [];
    let made = 0;
    for (const n of draft) {
      if ('id' in n) { ids.push(n.id); continue; }
      cmds.push({ type: 'buildStation', x: n.x, y: n.y, level: this.state.level, kind });
      ids.push(-++made);
    }
    return { cmds, ids };
  }

  private async commitTrack(draft: DraftNode[], waypoints: Pt[]) {
    const { cmds, ids } = this.nodesToBatch(draft, 'junction');
    cmds.push({ type: 'buildSegment', a: ids[0], b: ids[1], waypoints, flip: false, kind: this.state.level });
    const res = await this.run({ type: 'batch', label: 'Build track', cmds });
    // chain: continue drawing from the end node
    const endId = res.ok ? this.lastNodeId(draft[1]) : null;
    this.set({ draft: res.ok && endId != null ? [{ id: endId }] : res.ok ? [] : draft.slice(0, 1), waypoints: res.ok ? [] : waypoints });
    this.preview();
  }

  private lastNodeId(n: DraftNode): number | null {
    if ('id' in n) return n.id;
    const s = this.client.state.net?.stations.find((o) => Math.hypot(o.x - n.x, o.y - n.y) < 0.01);
    return s?.id ?? null;
  }

  private committing = false;
  private async commitLine(loop: boolean) {
    const st = this.state;
    if (this.committing) return;
    if (st.draft.length < 2) { this.flash('Pick at least two stops', 'info'); return; }
    const { cmds, ids } = this.nodesToBatch(st.draft, 'station');
    if (st.extend) {
      cmds.push({ type: 'extendLine', id: st.extend.lineId, nodes: ids.slice(1), atStart: st.extend.atStart, kind: st.level });
    } else {
      cmds.push({ type: 'createLine', stops: ids, kind: st.level, loop });
    }
    this.committing = true;
    const res = await this.run({ type: 'batch', label: st.extend ? 'Extend line' : 'Open line', cmds }).finally(() => { this.committing = false; });
    if (res.ok) {
      const lineId = st.extend ? st.extend.lineId : res.id;
      this.set({ draft: [], extend: null, tool: 'select', estimate: null });
      this.r.drawPreview(null);
      if (lineId !== undefined) this.select({ kind: 'line', id: lineId });
    }
  }
}
