import * as THREE from 'three';
import { distToPolyline } from '../sim/geometry';
import { buildCache, type NetCache } from '../sim/net';
import { MAP_SIZE, T, type City, type HistoryFrame, type Station } from '../sim/types';
import { lotPeople } from '../sim/city';
import { unb64 } from '../sim/sim';
import type { GameClient } from '../game/client';
import { Buildings } from './buildings';
import { NetworkLayer, type Blueprint, type NetStyle } from './network';
import { DARK, LIGHT, PAL, setPalette, type MapTheme } from './palette';

const HEMI_SKY = '#b9c7e3';
import { OverlayLayer, Terrain } from './terrain';
import { TrainLayer } from './trains';

export type OverlayMode = 'none' | 'demand' | 'coverage' | 'crowding' | 'congestion';
export interface Pick { kind: 'station' | 'segment' | 'train' | 'building' | 'ground'; id?: number; x: number; y: number; cell?: number }

const ELEV = (56 * Math.PI) / 180;
const MIN_ZOOM = 3, MAX_ZOOM = 90;

const ramp = (t: number): [number, number, number] => {
  // teal -> amber -> coral
  t = Math.max(0, Math.min(1, t));
  const a = [94, 196, 182], b = [242, 196, 110], c = [240, 110, 100];
  const [p, q, f] = t < 0.5 ? [a, b, t * 2] : [b, c, (t - 0.5) * 2];
  return [p[0] + (q[0] - p[0]) * f, p[1] + (q[1] - p[1]) * f, p[2] + (q[2] - p[2]) * f];
};
const hex = (c: [number, number, number]) => `#${c.map((v) => Math.round(v).toString(16).padStart(2, '0')).join('')}`;

export class MapRenderer {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene = new THREE.Scene();
  readonly camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 1000);
  target = new THREE.Vector3(MAP_SIZE / 2, 0, MAP_SIZE / 2);
  zoom = 9;
  private host: HTMLElement;
  private labels: HTMLDivElement;
  private labelEls = new Map<string, HTMLDivElement>();
  private terrain = new Terrain();
  private overlay = new OverlayLayer();
  private buildings = new Buildings();
  private network = new NetworkLayer();
  private trains = new TrainLayer();
  private sun = new THREE.DirectionalLight('#fff1dc', 1.6);
  private hemi = new THREE.HemisphereLight(HEMI_SKY, '#151a21', 0.6);
  private raf = 0;
  private drag: { x: number; y: number; moved: boolean; button: number } | null = null;
  private keys = new Set<string>();
  private lastT = performance.now();
  private netKey = '';
  private cityKey = -1;
  private history: { frame: HistoryFrame; cache: NetCache } | null = null;
  overlayMode: OverlayMode = 'none';
  style: NetStyle = {};
  ambient = false;
  labelsVisible = true;
  onPointer: ((type: 'down' | 'move' | 'up' | 'click' | 'dblclick' | 'context', p: Pick, e: PointerEvent | MouseEvent) => void) | null = null;
  /** When true, left-drag is reserved for the active tool rather than panning. */
  toolCapturesDrag = false;
  private ro: ResizeObserver;
  private unsub: () => void;

  constructor(host: HTMLElement, private client: GameClient) {
    this.host = host;
    this.renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: false });
    this.renderer.setPixelRatio(Math.min(2, window.devicePixelRatio));
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.setClearColor(PAL.bg);
    host.appendChild(this.renderer.domElement);
    this.renderer.domElement.className = 'map-canvas';
    this.labels = document.createElement('div');
    this.labels.className = 'map-labels';
    host.appendChild(this.labels);

    this.scene.fog = null;
    const sea = this.sea;
    sea.rotation.x = -Math.PI / 2;
    sea.position.set(MAP_SIZE / 2, -0.05, MAP_SIZE / 2);
    this.scene.add(sea, this.terrain.mesh, this.terrain.trees, this.overlay.mesh, this.buildings.mesh, this.network.group, this.trains.mesh, this.hemi, this.sun, this.sun.target);
    this.sun.castShadow = true;
    this.sun.shadow.mapSize.set(2048, 2048);
    this.sun.shadow.bias = -0.0004;
    this.sun.shadow.normalBias = 0.02;
    this.sun.shadow.radius = 3;

    const el = this.renderer.domElement;
    el.addEventListener('wheel', this.onWheel, { passive: false });
    el.addEventListener('pointerdown', this.onDown);
    el.addEventListener('pointermove', this.onMove);
    el.addEventListener('pointerup', this.onUp);
    el.addEventListener('dblclick', (e) => this.onPointer?.('dblclick', this.pick(e.offsetX, e.offsetY), e));
    el.addEventListener('contextmenu', (e) => { e.preventDefault(); });
    window.addEventListener('keydown', this.onKey);
    window.addEventListener('keyup', this.onKeyUp);
    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(host);
    this.resize();
    this.unsub = client.subscribe(() => this.sync());
    client.onCity = (c) => {
      if (this.history) return;
      this.buildings.build(c.btype, c.floors, c.variant, this.cityKey < 0 ? null : c.changed, performance.now());
      const model = client.cityModel();
      if (model) this.terrain.draw(model);
      this.cityKey = c.cityVersion;
      this.refreshOverlay();
    };
    this.sync();
    this.loop();
  }

  dispose() {
    cancelAnimationFrame(this.raf);
    this.unsub();
    this.ro.disconnect();
    window.removeEventListener('keydown', this.onKey);
    window.removeEventListener('keyup', this.onKeyUp);
    this.client.onCity = null;
    this.renderer.dispose();
    this.host.innerHTML = '';
  }

  // ---------------------------------------------------------------- sync
  private lastInit: unknown = null;
  private sync() {
    const { net, cache, info, init } = this.client.state;
    if (init !== this.lastInit) { this.lastInit = init; this.cityKey = -1; this.netKey = ''; this.fitCity(); }
    if (!net || !cache || this.history) return;
    const key = `${net.netVersion}|${this.overlayMode}|${this.style.highlightLine}|${this.style.selectedStation}|${this.style.selectedSegment}|${this.overlayMode === 'crowding' || this.overlayMode === 'congestion' || this.overlayMode === 'none' ? Math.floor((info?.today.trips ?? 0) / 200) : ''}`;
    if (key !== this.netKey) {
      this.netKey = key;
      this.rebuildNetwork();
    }
  }

  setStyle(patch: Partial<NetStyle>) {
    this.style = { ...this.style, ...patch };
    this.netKey = '';
    this.sync();
  }

  rebuildNetwork() {
    const { net, cache, info } = this.client.state;
    if (!net || !cache) return;
    const style: NetStyle = { ...this.style, showCoverage: this.overlayMode === 'coverage', waiting: info?.waiting, capacity: (st: Station) => 900 * [1, 1.6, 2.2][st.up.platforms] * [1, 1.3, 1.6][st.up.entrances] };
    if (this.overlayMode === 'crowding' && info) {
      style.colorFor = (segId, lineId) => {
        let worst = -1;
        for (const [k, v] of Object.entries(info.crowd)) if (k.startsWith(`${lineId}.`)) {
          const pats = cache.patterns.get(lineId);
          const [, p, leg] = k.split('.').map(Number);
          if (pats?.[p]?.legs[(leg + 1) % pats[p].legs.length]?.seg === segId || pats?.[p]?.legs[leg]?.seg === segId) worst = Math.max(worst, v);
        }
        return worst < 0 ? '#4b5563' : hex(ramp(worst / 1.0));
      };
    } else if (this.overlayMode === 'congestion' && info) {
      style.colorFor = (segId) => {
        const flow = info.segFlow[segId] ?? 0;
        const seg = cache.segById.get(segId);
        const capTph = [18, 26, 36][seg?.signal ?? 0];
        // segFlow halves hourly, so it settles near 2x the hourly traversal count
        return hex(ramp(Math.min(1, flow / 2 / capTph)));
      };
    }
    this.network.build(net, cache, this.client.cityModel(), style);
    this.refreshOverlay();
  }

  private sunOff = new THREE.Vector3(-60, 120, 45);
  private tc = new THREE.Color();
  private tc2 = new THREE.Color();
  private tc3 = new THREE.Vector3();
  private sea = new THREE.Mesh(new THREE.PlaneGeometry(2000, 2000), new THREE.MeshBasicMaterial({ color: PAL.sea }));
  private theme: MapTheme = 'dark';
  private auto = false;
  /** Follow the clock: the ground, sky and sea fade between light by day and dark at night. */
  get autoTheme() { return this.auto; }
  set autoTheme(on: boolean) {
    if (on === this.auto) return;
    this.auto = this.terrain.blend = on;
    const model = this.client.cityModel();
    if (model) this.terrain.draw(model);
    if (!on) {
      this.renderer.setClearColor(PAL.bg);
      this.sea.material.color.set(PAL.sea);
      (this.terrain.trees.material as THREE.MeshStandardMaterial).color.set(PAL.tree);
      this.sunOff.set(-60, 120, 45);
      this.hemi.color.set(HEMI_SKY);
    }
  }
  private themeAt = 0;
  setTheme(t: MapTheme) {
    if (t === this.theme) return;
    this.themeAt = performance.now();
    this.theme = t;
    setPalette(t);
    this.renderer.setClearColor(PAL.bg);
    this.sea.material.color.set(PAL.sea);
    const model = this.client.cityModel();
    // when blending, both palettes are already painted: only the tracks switch
    if (model && !this.terrain.blend) this.terrain.draw(model);
    this.netKey = '';
    this.sync();
  }

  private quality = 'high';
  setQuality(q: 'high' | 'fast' | 'superfast') {
    if (q === this.quality) return;
    const hi = q === 'high';
    if ((this.quality === 'high') !== hi) this.buildings.setLowPoly(!hi);
    this.quality = q;
    this.buildings.mesh.visible = this.terrain.trees.visible = q !== 'superfast';
    this.terrain.setLowPoly(!hi);
    this.renderer.shadowMap.enabled = hi;
    this.renderer.setPixelRatio(hi ? Math.min(2, window.devicePixelRatio) : 1);
    this.scene.traverse((o) => { if (o instanceof THREE.Mesh && o.material instanceof THREE.Material) o.material.needsUpdate = true; });
    this.resize();
  }

  setOverlay(mode: OverlayMode) {
    this.overlayMode = mode;
    this.netKey = '';
    this.sync();
    this.refreshOverlay();
  }

  refreshOverlay() {
    const city = this.client.cityModel();
    const mode = this.overlayMode;
    if (!city || (mode !== 'demand' && mode !== 'coverage')) { this.overlay.hide(); return; }
    const acc = this.client.access, cov = this.client.covered;
    if (mode === 'demand') {
      this.overlay.paint((i) => {
        const f = city.floors[i];
        if (!f) return null;
        const [res, jobs] = lotPeople(city.btype[i], f);
        const t = Math.min(1, Math.sqrt((res + jobs) / 2400));
        const isRes = res >= jobs;
        const c: [number, number, number] = isRes ? [120, 190, 255] : [255, 170, 110];
        return [c[0], c[1], c[2], 40 + t * 190];
      });
    } else {
      this.overlay.paint((i) => {
        if (city.terrain[i] === T.WATER) return null;
        const a = acc[i] ?? 0;
        if (city.floors[i] && !cov[i]) return [240, 110, 100, 120];
        if (a <= 0.01) return null;
        const c = ramp(1 - a);
        return [c[0], c[1], c[2], 60 + a * 120];
      });
    }
  }

  drawPreview(bp: Blueprint | null) { this.network.drawPreview(bp); }

  // ---------------------------------------------------------------- history
  async setHistory(frame: HistoryFrame | null) {
    const city = this.client.cityModel();
    if (!city) return;
    if (!frame) {
      this.history = null;
      this.buildings.build(city.btype, city.floors, city.variant, null, performance.now());
      this.netKey = '';
      this.trains.mesh.visible = true;
      this.sync();
      return;
    }
    const cache = buildCache(frame.network);
    this.history = { frame, cache };
    this.buildings.build(unb64(frame.btype), unb64(frame.floors), city.variant, null, performance.now());
    this.network.build(frame.network, cache, city, {});
    this.trains.mesh.visible = false;
  }

  // ---------------------------------------------------------------- camera
  private resize() {
    const w = this.host.clientWidth, h = this.host.clientHeight;
    this.renderer.setSize(w, h, false);
    this.renderer.domElement.style.width = `${w}px`;
    this.renderer.domElement.style.height = `${h}px`;
    this.updateCamera();
  }

  private updateCamera() {
    const w = this.host.clientWidth, h = this.host.clientHeight;
    const hw = w / this.zoom / 2, hh = h / this.zoom / 2;
    this.camera.left = -hw; this.camera.right = hw; this.camera.top = hh; this.camera.bottom = -hh;
    this.camera.updateProjectionMatrix();
    this.target.x = Math.max(-10, Math.min(MAP_SIZE + 10, this.target.x));
    this.target.z = Math.max(-10, Math.min(MAP_SIZE + 10, this.target.z));
    const d = 300;
    this.camera.position.set(this.target.x, Math.sin(ELEV) * d, this.target.z + Math.cos(ELEV) * d);
    this.camera.lookAt(this.target);
    // keep the shadow frustum fitted to the view for crisp shadows
    const span = Math.min(110, Math.max(24, Math.max(w, h) / this.zoom * 0.75));
    const sc = this.sun.shadow.camera;
    sc.left = -span; sc.right = span; sc.top = span; sc.bottom = -span; sc.near = 1; sc.far = 400;
    sc.updateProjectionMatrix();
    this.sun.position.copy(this.target).add(this.sunOff);
    this.sun.target.position.copy(this.target);
  }

  fitCity() {
    this.target.set(MAP_SIZE / 2, 0, MAP_SIZE / 2);
    this.zoom = Math.max(MIN_ZOOM, Math.min(this.host.clientWidth / 72, this.host.clientHeight / 52));
    this.updateCamera();
  }

  /** Centre the view on a train, if it is out on the track. */
  focusTrain(id: number) {
    const p = this.trains.positions.get(id);
    if (p) this.focus(p.x, p.y);
  }

  focus(x: number, y: number, zoom?: number) {
    this.target.set(x, 0, y);
    if (zoom) this.zoom = zoom;
    this.updateCamera();
  }

  screenToWorld(sx: number, sy: number): { x: number; y: number } {
    const w = this.host.clientWidth, h = this.host.clientHeight;
    const ndc = new THREE.Vector2((sx / w) * 2 - 1, -(sy / h) * 2 + 1);
    const ray = new THREE.Raycaster();
    ray.setFromCamera(ndc, this.camera);
    const hit = new THREE.Vector3();
    ray.ray.intersectPlane(new THREE.Plane(new THREE.Vector3(0, 1, 0), 0), hit);
    return { x: hit.x, y: hit.z };
  }

  worldToScreen(x: number, y: number, h = 0): { x: number; y: number } {
    const v = new THREE.Vector3(x, h, y).project(this.camera);
    return { x: (v.x + 1) / 2 * this.host.clientWidth, y: (1 - v.y) / 2 * this.host.clientHeight };
  }

  pick(sx: number, sy: number, skipTrains = false): Pick {
    const p = this.screenToWorld(sx, sy);
    const net = this.history ? this.history.frame.network : this.client.state.net;
    const cache = this.history ? this.history.cache : this.client.state.cache;
    const tol = Math.max(0.45, 9 / this.zoom);
    if (net && cache) {
      let best: Pick | null = null, bd = tol * 1.3;
      for (const st of net.stations) {
        const sp = this.worldToScreen(st.x, st.y, st.level === 'elevated' ? 0.62 : 0);
        const d = Math.hypot(sp.x - sx, sp.y - sy) / this.zoom;
        if (d < bd) { bd = d; best = { kind: 'station', id: st.id, x: st.x, y: st.y }; }
      }
      if (best) return best;
      if (!this.history && !skipTrains) for (const [id, tp] of this.trains.positions) {
        if (Math.hypot(tp.x - p.x, tp.y - p.y) < tol) return { kind: 'train', id, x: p.x, y: p.y };
      }
      bd = tol;
      for (const seg of net.segments) {
        const g = cache.geom.get(seg.id);
        if (!g) continue;
        const q = seg.kind === 'elevated' ? this.screenToWorld(sx, sy + 0.62 * Math.cos(ELEV) * this.zoom) : p;
        const d = distToPolyline(q, g.pts);
        if (d < bd) { bd = d; best = { kind: 'segment', id: seg.id, x: p.x, y: p.y }; }
      }
      if (best) return best;
    }
    const city = this.client.cityModel();
    const cx = Math.floor(p.x), cy = Math.floor(p.y);
    if (city && cx >= 0 && cy >= 0 && cx < MAP_SIZE && cy < MAP_SIZE) {
      const i = cy * MAP_SIZE + cx;
      if (city.floors[i]) return { kind: 'building', x: p.x, y: p.y, cell: i };
      return { kind: 'ground', x: p.x, y: p.y, cell: i };
    }
    return { kind: 'ground', x: p.x, y: p.y };
  }

  // ---------------------------------------------------------------- input
  private onWheel = (e: WheelEvent) => {
    e.preventDefault();
    const before = this.screenToWorld(e.offsetX, e.offsetY);
    const k = Math.exp(-e.deltaY * 0.0015);
    this.zoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, this.zoom * k));
    this.updateCamera();
    const after = this.screenToWorld(e.offsetX, e.offsetY);
    this.target.x += before.x - after.x;
    this.target.z += before.y - after.y;
    this.updateCamera();
  };

  private onDown = (e: PointerEvent) => {
    this.renderer.domElement.setPointerCapture(e.pointerId);
    this.drag = { x: e.clientX, y: e.clientY, moved: false, button: e.button };
    if (e.button === 0) this.onPointer?.('down', this.pick(e.offsetX, e.offsetY), e);
  };

  private onMove = (e: PointerEvent) => {
    const d = this.drag;
    if (d) {
      const dx = e.clientX - d.x, dy = e.clientY - d.y;
      if (Math.abs(dx) + Math.abs(dy) > 3) d.moved = true;
      const pan = d.button === 1 || d.button === 2 || (d.button === 0 && !this.toolCapturesDrag);
      if (pan && d.moved) {
        this.target.x -= dx / this.zoom;
        this.target.z -= dy / (this.zoom * Math.sin(ELEV));
        d.x = e.clientX; d.y = e.clientY;
        this.updateCamera();
        this.renderer.domElement.style.cursor = 'grabbing';
        return;
      }
    }
    this.onPointer?.('move', this.pick(e.offsetX, e.offsetY), e);
  };

  private onUp = (e: PointerEvent) => {
    const d = this.drag;
    this.drag = null;
    this.renderer.domElement.style.cursor = '';
    if (!d) return;
    const p = this.pick(e.offsetX, e.offsetY);
    if (d.button === 0) {
      this.onPointer?.('up', p, e);
      if (!d.moved || this.toolCapturesDrag) this.onPointer?.('click', p, e);
    } else if (d.button === 2 && !d.moved) this.onPointer?.('context', p, e);
  };

  private onKey = (e: KeyboardEvent) => {
    if ((e.target as HTMLElement)?.closest?.('input, textarea, select')) return;
    this.keys.add(e.key.toLowerCase());
  };
  private onKeyUp = (e: KeyboardEvent) => this.keys.delete(e.key.toLowerCase());

  // ---------------------------------------------------------------- frame
  private loop = () => {
    this.raf = requestAnimationFrame(this.loop);
    const now = performance.now();
    const dt = Math.min(0.1, (now - this.lastT) / 1000);
    this.lastT = now;
    const k = this.keys;
    const sp = (600 / this.zoom) * dt;
    let moved = false;
    if (k.has('w') || k.has('arrowup')) { this.target.z -= sp / Math.sin(ELEV); moved = true; }
    if (k.has('s') || k.has('arrowdown')) { this.target.z += sp / Math.sin(ELEV); moved = true; }
    if (k.has('a') || k.has('arrowleft')) { this.target.x -= sp; moved = true; }
    if (k.has('d') || k.has('arrowright')) { this.target.x += sp; moved = true; }
    if (this.ambient) {
      this.target.x += Math.sin(now / 21000) * dt * 0.9;
      this.target.z += Math.cos(now / 27000) * dt * 0.6;
      moved = true;
    }
    if (moved) this.updateCamera();

    const c = this.client;
    const time = this.history ? 12 * 3600 + 1 : c.frame.time;
    this.applyTimeOfDay(time);
    this.buildings.animate(now);
    const { net, cache } = c.state;
    if (net && cache && !this.history) {
      const alpha = Math.max(0, Math.min(1, (now - c.frameAt) / Math.max(8, c.frameInterval)));
      this.trains.update(c.frame.trains, c.prevFrame.trains, alpha, net, cache, (s, l) => this.network.lineOffset(s, l), now / 1000, this.style.highlightLine ?? null, this.style.selectedTrain ?? null);
    }
    this.renderer.render(this.scene, this.camera);
    this.updateLabels();
  };

  private applyTimeOfDay(time: number) {
    const h = (time % 86400) / 3600;
    const sm = (a: number, b: number, x: number) => { const t = Math.max(0, Math.min(1, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
    const day = sm(5.5, 7.5, h) * (1 - sm(18.5, 20.5, h));
    const dusk = Math.max(0, 1 - Math.abs(h - 19.3) / 1.4) + Math.max(0, 1 - Math.abs(h - 6.4) / 1.1);
    const night = 1 - day;
    // hysteresis + a 2 s floor so fast-forward does not repaint the ground every frame
    if (this.autoTheme && performance.now() - this.themeAt > 2000) {
      if (this.theme === 'dark' && day > 0.6) this.setTheme('light');
      else if (this.theme === 'light' && day < 0.4) this.setTheme('dark');
    }
    this.sun.intensity = 0.45 + 1.35 * day;
    this.sun.color.set('#9db1e0').lerp(this.tc.set('#fff2dc'), day).lerp(this.tc.set('#ffb27a'), Math.min(1, dusk) * 0.55);
    this.hemi.intensity = 0.42 + 0.33 * day;
    if (this.auto) {
      // golden hour: the hour before sunset and after sunrise, low warm light and long shadows
      const golden = Math.min(1, Math.max(0, 1 - Math.abs(h - 18.6) / 1.4) + Math.max(0, 1 - Math.abs(h - 6.7) / 1.1));
      this.sun.color.lerp(this.tc.set('#ffa257'), golden * 0.6);
      this.sun.intensity *= 1 - 0.2 * golden;
      this.hemi.color.set(HEMI_SKY).lerp(this.tc.set('#ffc896'), golden * 0.45);
      // the sun rises in the east, crosses the sky and sets in the west; the moon hangs where the fixed light was
      const a = Math.max(0, Math.min(1, (h - 5.5) / 15)) * Math.PI;
      this.sunOff.set(110 * Math.cos(a), 25 + 110 * Math.sin(a), 45).lerp(this.tc3.set(-60, 120, 45), night);
      this.sun.position.copy(this.target).add(this.sunOff);
      const fade = (c: THREE.Color, dark: string, light: string) => c.set(dark).lerp(this.tc.set(light), day).lerp(this.tc.set('#e0a070'), golden * 0.18);
      this.renderer.setClearColor(fade(this.tc2, DARK.bg, LIGHT.bg));
      fade(this.sea.material.color, DARK.sea, LIGHT.sea);
      (this.terrain.trees.material as THREE.MeshStandardMaterial).color.set(DARK.tree).lerp(this.tc.set(LIGHT.tree), day);
    }
    this.buildings.setTime(h, night);
    this.terrain.setNight(night);
  }

  private updateLabels() {
    const show = this.labelsVisible && !this.ambient;
    this.labels.style.opacity = show ? '1' : '0';
    if (!show) return;
    const net = this.history ? this.history.frame.network : this.client.state.net;
    const cache = this.history ? this.history.cache : this.client.state.cache;
    const city = this.client.cityModel();
    const w = this.host.clientWidth, h = this.host.clientHeight;
    const seen = new Set<string>();
    const boxes: [number, number, number, number][] = [];
    const place = (key: string, text: string, x: number, y: number, cls: string, prio: boolean) => {
      if (x < -50 || y < -20 || x > w + 50 || y > h + 20) return;
      const est = text.length * (cls.includes('district') ? 8 : 6.4) + 8;
      const box: [number, number, number, number] = cls.includes('district') ? [x - est / 2, y - 10, x + est / 2, y + 10] : [x + 10, y - 8, x + 10 + est, y + 8];
      if (!prio && boxes.some((b) => b[0] < box[2] && b[2] > box[0] && b[1] < box[3] && b[3] > box[1])) return;
      boxes.push(box);
      let el = this.labelEls.get(key);
      if (!el) {
        el = document.createElement('div');
        this.labels.appendChild(el);
        this.labelEls.set(key, el);
      }
      if (el.textContent !== text) el.textContent = text;
      if (el.className !== cls) el.className = cls;
      el.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
      seen.add(key);
    };
    if (net && cache) {
      const ranked = net.stations.filter((s) => s.kind === 'station').map((s) => {
        const n = cache.linesAt.get(s.id)?.length ?? 0;
        const term = net.lines.some((l) => !l.loop && (l.stops[0] === s.id || l.stops[l.stops.length - 1] === s.id));
        return { s, rank: n * 2 + (term ? 1 : 0) + (this.style.selectedStation === s.id ? 10 : 0) };
      }).sort((a, b) => b.rank - a.rank);
      for (const { s, rank } of ranked) {
        if (this.zoom < 5.5 && rank < 3) continue;
        if (this.zoom < 3.5 && rank < 4) continue;
        const p = this.worldToScreen(s.x, s.y, s.level === 'elevated' ? 0.62 : 0);
        place(`s${s.id}`, s.name, p.x, p.y, `lbl station${rank >= 3 ? ' major' : ''}${s.closedUntil ? ' closed' : ''}`, rank >= 10);
      }
    }
    if (city && this.zoom < 30) {
      city.districts.forEach((d, i) => {
        const r = Math.floor(d.y / 32) * 4 + Math.floor(d.x / 32);
        if (!city.regionUnlocked[r] && !d.satellite) return;
        const p = this.worldToScreen(d.x, d.y);
        place(`d${i}`, d.name.toUpperCase(), p.x, p.y, 'lbl district', false);
      });
    }
    const info = this.client.state.info;
    if (info && !this.history) for (const ev of info.events) {
      if (ev.kind === 'heatwave' || ev.start > this.client.frame.time + 6 * 3600) continue;
      const p = this.worldToScreen(ev.x, ev.y);
      place(`e${ev.id}`, ev.label.split(' near ')[0].split(' at ')[0], p.x - 20, p.y - 28, `lbl event ${ev.kind}`, true);
    }
    for (const [k, el] of this.labelEls) if (!seen.has(k)) { el.remove(); this.labelEls.delete(k); }
  }

  /** Render the current view with labels and a cartouche into a PNG. */
  async exportImage(title: string): Promise<Blob> {
    this.renderer.render(this.scene, this.camera);
    const src = this.renderer.domElement;
    const out = document.createElement('canvas');
    out.width = src.width; out.height = src.height;
    const ctx = out.getContext('2d')!;
    ctx.drawImage(src, 0, 0);
    const pr = src.width / this.host.clientWidth;
    ctx.scale(pr, pr);
    for (const el of this.labelEls.values()) {
      const m = /translate\((-?\d+)px, (-?\d+)px\)/.exec(el.style.transform);
      if (!m) continue;
      const x = Number(m[1]), y = Number(m[2]);
      const district = el.className.includes('district');
      ctx.font = district ? '600 11px Inter, system-ui, sans-serif' : `${el.className.includes('major') ? 600 : 500} 11px Inter, system-ui, sans-serif`;
      ctx.textAlign = district ? 'center' : 'left';
      ctx.textBaseline = 'middle';
      ctx.lineWidth = 3;
      ctx.strokeStyle = 'rgba(10, 12, 16, 0.85)';
      ctx.fillStyle = district ? 'rgba(200, 205, 215, 0.45)' : PAL.label;
      const tx = district ? x : x + 10;
      ctx.strokeText(el.textContent ?? '', tx, y);
      ctx.fillText(el.textContent ?? '', tx, y);
    }
    ctx.fillStyle = 'rgba(12, 15, 20, 0.82)';
    ctx.fillRect(20, this.host.clientHeight - 64, Math.max(220, title.length * 11), 44);
    ctx.fillStyle = '#ece8de';
    ctx.font = '600 16px Inter, system-ui, sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText(title, 34, this.host.clientHeight - 42);
    return new Promise((res, rej) => out.toBlob((b) => (b ? res(b) : rej(new Error('Export failed'))), 'image/png'));
  }

  cityAt(i: number): City | null { void i; return this.client.cityModel(); }
}
