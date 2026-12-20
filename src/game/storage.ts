import type { SaveFile } from '../sim/serialize';

export interface SlotMeta { id: string; name: string; savedAt: string; cityName: string; day: number; population: number; mode: string }
interface SlotRecord extends SlotMeta { file: SaveFile }

const DB = 'metroform';
const STORE = 'saves';

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: 'id' });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await open();
  return new Promise((resolve, reject) => {
    const t = db.transaction(STORE, mode);
    const req = fn(t.objectStore(STORE));
    t.oncomplete = () => { resolve(req.result); db.close(); };
    t.onerror = () => { reject(t.error); db.close(); };
    t.onabort = () => { reject(t.error ?? new Error('Storage aborted (is the disk full?)')); db.close(); };
  });
}

export async function listSlots(): Promise<SlotMeta[]> {
  const all = await tx<SlotRecord[]>('readonly', (s) => s.getAll() as IDBRequest<SlotRecord[]>);
  return all.map((r) => ({ id: r.id, name: r.name, savedAt: r.savedAt, cityName: r.cityName, day: r.day, population: r.population, mode: r.mode })).sort((a, b) => b.savedAt.localeCompare(a.savedAt));
}

export function writeSlot(meta: SlotMeta, file: SaveFile) {
  return tx('readwrite', (s) => s.put({ ...meta, file }));
}

export async function readSlot(id: string): Promise<SaveFile | undefined> {
  const rec = await tx<SlotRecord | undefined>('readonly', (s) => s.get(id) as IDBRequest<SlotRecord | undefined>);
  return rec?.file;
}

export function deleteSlot(id: string) {
  return tx('readwrite', (s) => s.delete(id));
}

/** Gzipped JSON with a versioned envelope. */
export async function exportFile(file: SaveFile): Promise<Blob> {
  const json = new Blob([JSON.stringify(file)]).stream().pipeThrough(new CompressionStream('gzip'));
  return new Response(json).blob();
}

export async function importFile(blob: Blob): Promise<SaveFile> {
  const head = new Uint8Array(await blob.slice(0, 2).arrayBuffer());
  const stream = head[0] === 0x1f && head[1] === 0x8b ? blob.stream().pipeThrough(new DecompressionStream('gzip')) : blob.stream();
  const text = await new Response(stream).text();
  try { return JSON.parse(text); } catch { throw new Error('Not a Metroform save file'); }
}
