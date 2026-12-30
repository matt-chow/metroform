import { DAY } from '../sim/types';
import type { InfoView } from '../game/protocol';

/**
 * A train's fares, running cost and profit for today or yesterday. Fares are paid per trip, not per train,
 * so the day's fare income is split evenly over every boarding; maintenance and purchases are left out.
 */
export function trainMoney(info: InfoView, id: number, yesterday = false) {
  const d = (yesterday ? info.trainYesterday : info.trainToday)[id] ?? { on: 0, off: 0, cost: 0 };
  const rev = yesterday ? info.stats.at(-1)?.revenue ?? 0 : info.today.revenue;
  const boardings = Object.values(yesterday ? info.lineYesterday : info.lineToday).reduce((a, b) => a + b, 0);
  const fares = boardings > 0 ? (d.on * rev) / boardings : 0;
  return { riders: d.on, fares, cost: d.cost, profit: fares - d.cost };
}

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
