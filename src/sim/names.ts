import { Rng } from './rng';

const A = ['Al', 'Bel', 'Cor', 'Dal', 'El', 'Fen', 'Gar', 'Hal', 'Is', 'Kel', 'Lun', 'Mar', 'Nor', 'Or', 'Pel', 'Ros', 'Sel', 'Tor', 'Val', 'Wen', 'Ash', 'Bram', 'Cal', 'Dun', 'Har', 'Lin', 'Mor', 'Ren', 'Sar', 'Thal'];
const B = ['a', 'e', 'i', 'o', 'en', 'an', 'ar', 'el', 'or', 'is', 'wy', 'ey'];
const C = ['ford', 'mere', 'haven', 'ton', 'bury', 'field', 'wick', 'dale', 'mouth', 'gate', 'stead', 'more', 'holm', 'ley', 'brook', 'cliff'];
const CITY_C = ['ford', 'haven', 'mouth', 'bury', 'port', 'stead', 'holm'];

export function placeName(r: Rng, city = false): string {
  const parts = r.chance(0.4) ? r.pick(A) + r.pick(B) : r.pick(A);
  return (parts + r.pick(city ? CITY_C : C)).replace(/(.)\1\1/, '$1$1');
}

const ZONE_SUFFIX: Record<number, string[]> = {
  1: ['Gardens', 'Heights', 'Green', 'Park', 'Row', 'Hill'],
  2: ['Market', 'Arcade', 'Square', 'Exchange', 'Cross'],
  3: ['Central', 'Plaza', 'Towers', 'Court', 'Terrace'],
  4: ['Works', 'Docks', 'Yards', 'Wharf', 'Mills'],
  5: ['University', 'College', 'Campus', 'Library'],
  6: ['Arena', 'Theatre', 'Pavilion', 'Gallery', 'Pier'],
};

export function stationName(r: Rng, district: string, zone: number, nearWater: boolean, nearPark: boolean, used: Set<string>): string {
  for (let i = 0; i < 20; i++) {
    let suffix = r.pick(ZONE_SUFFIX[zone] ?? ['Street']);
    if (nearWater && r.chance(0.5)) suffix = r.pick(['Quay', 'Bridge', 'Riverside', 'Embankment']);
    else if (nearPark && r.chance(0.5)) suffix = r.pick(['Park', 'Gardens', 'Common']);
    const name = i < 6 ? `${district} ${suffix}` : `${placeName(r)} ${suffix}`;
    if (!used.has(name)) return name;
  }
  return `${district} ${used.size + 1}`;
}
