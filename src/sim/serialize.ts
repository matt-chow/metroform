import { Rng, seedRng } from './rng';
import { b64, SAVE_VERSION, unb64 } from './sim';
import { MAP_SIZE, SimState, T, Z } from './types';
import { centrality, generateCity, sprout } from './worldgen';

const U8 = ['terrain', 'zone', 'district', 'btype', 'floors', 'variant'] as const;

export interface SaveFile { format: 'metroform-save'; version: number; savedAt: string; state: unknown }

export function serialize(s: SimState): SaveFile {
  const city: Record<string, unknown> = { ...s.city };
  for (const k of U8) city[k] = b64(s.city[k]);
  city.built = b64(s.city.built);
  return { format: 'metroform-save', version: SAVE_VERSION, savedAt: new Date().toISOString(), state: { ...s, city } };
}

/** Migrations keyed by the version they upgrade *from*. */
const MIGRATIONS: Record<number, (st: Record<string, unknown>) => void> = {};

/** Cities from before forests: the parkland a new city from this seed would have as forest becomes forest. */
export function plantForests(s: SimState) {
  const c = s.city;
  const fresh = generateCity(s.seed).terrain;
  for (let i = 0; i < fresh.length; i++) if (fresh[i] === T.FOREST && c.terrain[i] === T.PARK) c.terrain[i] = T.FOREST;
}

/**
 * v1 cities predate the civic, mixed-use and multi-lot buildings: cap shops at 6 floors, and give low-rise
 * lots the same chance a new city has to be one of the new types.
 */
export function upgradeV1(s: SimState) {
  const c = s.city, N = MAP_SIZE;
  const r = new Rng(seedRng(s.seed + ':v2'));
  const day = Math.floor(s.time / 86400);
  const stations = new Set(s.stations.map((st) => Math.floor(st.y) * N + Math.floor(st.x)));
  for (let i = 0; i < N * N; i++) if (c.btype[i] === Z.COM && c.floors[i] > 6) c.floors[i] = 6;
  for (let i = 0; i < N * N; i++) {
    const b = c.btype[i], f = c.floors[i], v = c.variant[i], built = c.built[i];
    if ((b !== Z.RES && b !== Z.COM) || f > 4 || c.zone[i] !== b) continue;
    c.btype[i] = 0;
    const cells = sprout(c, i % N, Math.floor(i / N), centrality(c, i), r, day, stations);
    const t = c.btype[i];
    if (t === b) { c.btype[i] = b; c.floors[i] = f; c.variant[i] = v; c.built[i] = built; } // stays as it was
    else if (t === Z.MIX) for (const j of cells) c.floors[j] = Math.max(2, f);
  }
}

export function deserialize(file: unknown): SimState {
  const f = file as Partial<SaveFile>;
  if (!f || f.format !== 'metroform-save' || typeof f.version !== 'number' || !f.state) throw new Error('Not a Metroform save file');
  if (f.version > SAVE_VERSION) throw new Error(`Save is from a newer version (${f.version})`);
  const st = structuredClone(f.state) as Record<string, unknown>;
  for (let v = f.version; v < SAVE_VERSION; v++) MIGRATIONS[v]?.(st);
  const city = st.city as Record<string, unknown>;
  for (const k of U8) city[k] = unb64(city[k] as string);
  const built = unb64(city.built as string);
  city.built = new Uint16Array(built.buffer, built.byteOffset, built.byteLength / 2);
  const s = st as unknown as SimState;
  if (!Array.isArray(s.stations) || !Array.isArray(s.lines) || !Array.isArray(s.trains) || s.city.floors.length !== s.city.w * s.city.h) throw new Error('Save file is corrupted');
  for (const x of s.stations) x.up.retail ??= 0; // saves from before station retail
  if (f.version < 2) upgradeV1(s);
  if (!s.city.terrain.includes(T.FOREST)) plantForests(s); // also catches saves stamped v2 before forests reached them
  s.version = SAVE_VERSION;
  return s;
}
