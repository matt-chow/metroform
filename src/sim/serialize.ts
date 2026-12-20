import { b64, SAVE_VERSION, unb64 } from './sim';
import { SimState } from './types';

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
  s.version = SAVE_VERSION;
  if (!Array.isArray(s.stations) || !Array.isArray(s.lines) || !Array.isArray(s.trains) || s.city.floors.length !== s.city.w * s.city.h) throw new Error('Save file is corrupted');
  return s;
}
