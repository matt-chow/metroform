import { buildCache, type NetCache } from '../sim/net';
import type { Command, CommandResult, NewGameOptions } from '../sim/sim';
import type { SaveFile } from '../sim/serialize';
import type { JourneyLeg } from '../sim/routing';
import type { City, HistoryFrame } from '../sim/types';
import type { CityView, FrameView, FromWorker, InfoView, InitView, NetView, ToWorker } from './protocol';

export interface ClientState {
  init: InitView | null;
  net: NetView | null;
  city: CityView | null;
  info: InfoView | null;
  cache: NetCache | null;
  version: number;
}

type Listener = () => void;

/** Main-thread mirror of the simulation running in the worker. */
export class GameClient {
  private worker: Worker;
  private req = 1;
  private pending = new Map<number, (v: unknown) => void>();
  private listeners = new Set<Listener>();
  state: ClientState = { init: null, net: null, city: null, info: null, cache: null, version: 0 };
  frame: FrameView = { time: 0, money: 0, trains: new Float32Array(0), speed: 0 };
  prevFrame: FrameView = this.frame;
  frameAt = 0;
  frameInterval = 16;
  access: Float32Array = new Float32Array(0);
  covered: Uint8Array = new Uint8Array(0);
  onCity: ((c: CityView) => void) | null = null;
  onError: ((msg: string) => void) | null = null;

  constructor() {
    this.worker = new Worker(new URL('./sim.worker.ts', import.meta.url), { type: 'module' });
    this.worker.onmessage = (e: MessageEvent<FromWorker>) => this.receive(e.data);
  }

  private post(m: ToWorker) { this.worker.postMessage(m); }

  private set(patch: Partial<ClientState>) {
    this.state = { ...this.state, ...patch, version: this.state.version + 1 };
    for (const l of this.listeners) l();
  }

  private receive(m: FromWorker) {
    switch (m.type) {
      case 'init': this.set({ init: m.init, net: null, city: null, info: null, cache: null }); break;
      case 'net': this.set({ net: m.net, cache: buildCache(m.net) }); break;
      case 'city': this.set({ city: m.city }); this.onCity?.(m.city); break;
      case 'info':
        if (m.info.access.length) { this.access = m.info.access; this.covered = m.info.covered; }
        this.set({ info: m.info });
        break;
      case 'frame': {
        const now = performance.now();
        this.frameInterval = this.frameInterval * 0.9 + Math.min(100, now - this.frameAt) * 0.1;
        this.frameAt = now;
        this.prevFrame = this.frame;
        this.frame = m.frame;
        break;
      }
      case 'result': this.pending.get(m.req)?.(m.res); this.pending.delete(m.req); break;
      case 'saved': this.pending.get(m.req)?.(m.save); this.pending.delete(m.req); break;
      case 'history': this.pending.get(m.req)?.(m.frames); this.pending.delete(m.req); break;
      case 'journey': this.pending.get(m.req)?.(m.legs); this.pending.delete(m.req); break;
      case 'error': this.onError?.(m.message); break;
    }
  }

  private request<T>(make: (req: number) => ToWorker): Promise<T> {
    const req = this.req++;
    return new Promise<T>((resolve) => {
      this.pending.set(req, resolve as (v: unknown) => void);
      this.post(make(req));
    });
  }

  subscribe = (l: Listener) => { this.listeners.add(l); return () => this.listeners.delete(l); };
  getState = () => this.state;

  newGame(opts: NewGameOptions) { this.post({ type: 'new', opts }); }
  load(save: SaveFile) { this.post({ type: 'load', save }); }
  setSpeed(speed: number) { this.post({ type: 'speed', speed }); this.frame = { ...this.frame, speed }; }
  run(cmd: Command) { return this.request<CommandResult>((req) => ({ type: 'cmd', req, cmd })); }
  undo() { return this.request<CommandResult & { label?: string | null }>((req) => ({ type: 'undo', req })); }
  redo() { return this.request<CommandResult & { label?: string | null }>((req) => ({ type: 'redo', req })); }
  save() { return this.request<SaveFile>((req) => ({ type: 'save', req })); }
  history() { return this.request<HistoryFrame[]>((req) => ({ type: 'history', req })); }
  journey(a: number, b: number) { return this.request<JourneyLeg[] | null>((req) => ({ type: 'journey', req, a, b })); }

  /** A City-shaped view for estimates and rendering. */
  cityModel(): City | null {
    const { init, city } = this.state;
    if (!init || !city) return null;
    return { name: city.name, w: 128, h: 128, terrain: init.terrain, zone: init.zone, district: init.district, districts: init.districts, btype: city.btype, floors: city.floors, variant: city.variant, built: city.built, regionUnlocked: city.regionUnlocked };
  }
}
