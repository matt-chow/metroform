import { DAY } from '../sim/types';

export function money(v: number, sign = false): string {
  const s = v < 0 ? '-' : sign ? '+' : '';
  const a = Math.abs(v);
  if (a >= 1e9) return `${s}$${(a / 1e9).toFixed(2)}B`;
  if (a >= 1e6) return `${s}$${(a / 1e6).toFixed(a >= 1e8 ? 0 : 1)}M`;
  if (a >= 1e3) return `${s}$${Math.round(a / 1e3)}k`;
  return `${s}$${Math.round(a)}`;
}

export const num = (v: number) => Math.round(v).toLocaleString('en-US');
export const pct = (v: number) => `${Math.round(v * 100)}%`;
export const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

export function clock(t: number): string {
  const s = t % DAY;
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

export const dayLabel = (t: number) => {
  const d = Math.floor(t / DAY);
  return `Day ${d + 1} · ${WEEKDAYS[d % 7]}`;
};
