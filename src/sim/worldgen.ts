import { makeNoise, Rng, seedRng } from './rng';
import { placeName } from './names';
import { City, District, MAP_SIZE, REGIONS_PER_SIDE, REGION_SIZE, T, Z, ZoneId } from './types';

export const idx = (x: number, y: number) => y * MAP_SIZE + x;
export const regionOf = (x: number, y: number) =>
  Math.min(REGIONS_PER_SIDE - 1, Math.floor(y / REGION_SIZE)) * REGIONS_PER_SIDE + Math.min(REGIONS_PER_SIDE - 1, Math.floor(x / REGION_SIZE));

/** Generate a reproducible city. Uses its own RNG stream derived from the seed. */
export function generateCity(seed: string, name?: string): City {
  const N = MAP_SIZE;
  const r = new Rng(seedRng(seed + ':world'));
  const noise = makeNoise(seed + ':terrain');
  const noise2 = makeNoise(seed + ':parks');
  const terrain = new Uint8Array(N * N);
  const zone = new Uint8Array(N * N);
  const district = new Uint8Array(N * N);
  const c = N / 2;

  // --- Water: a meandering river, optionally a coast or lake.
  const water = new Float32Array(N * N);
  const vertical = r.chance(0.5);
  let pos = c + r.range(-18, 18);
  let drift = 0;
  const width = r.range(1.6, 2.6);
  for (let t = 0; t < N; t++) {
    drift += r.range(-0.35, 0.35);
    drift *= 0.92;
    pos += drift + (noise(t * 0.05, 9.3, 2) - 0.5) * 1.4;
    pos = Math.max(16, Math.min(N - 16, pos));
    const w = width + noise(t * 0.08, 3.1, 2) * 1.5;
    for (let k = -6; k <= 6; k++) {
      const p = Math.round(pos + k);
      if (p < 0 || p >= N) continue;
      const i = vertical ? idx(p, t) : idx(t, p);
      water[i] = Math.max(water[i], w - Math.abs(pos - p));
    }
  }
  const coast = r.chance(0.55) ? r.int(0, 3) : -1; // which edge has sea
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
    const i = idx(x, y);
    let isWater = water[i] > 0.5;
    if (coast >= 0) {
      const d = [y, N - 1 - x, N - 1 - y, x][coast];
      if (d < 6 + noise(x * 0.06, y * 0.06, 3) * 14) isWater = true;
    }
    // a few lakes far from the centre
    const lake = noise(x * 0.045 + 40, y * 0.045 + 40, 3);
    if (lake > 0.74 && Math.hypot(x - c, y - c) > 22) isWater = true;
    if (isWater) terrain[i] = T.WATER;
  }

  // --- Parks: organic blobs plus a planned central park.
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
    const i = idx(x, y);
    if (terrain[i] !== T.LAND) continue;
    const p = noise2(x * 0.09, y * 0.09, 3);
    if (p > 0.7) terrain[i] = T.PARK;
    // green banks along the river
    if (water[i] > -0.6 && water[i] <= 0.5 && noise2(x * 0.2, y * 0.2, 2) > 0.55) terrain[i] = T.PARK;
  }
  const px = Math.round(c + r.range(-12, 12)), py = Math.round(c + r.range(-12, 12));
  const pw = r.int(3, 5), ph = r.int(2, 4);
  for (let y = py; y < py + ph; y++) for (let x = px; x < px + pw; x++) if (terrain[idx(x, y)] === T.LAND) terrain[idx(x, y)] = T.PARK;

  // --- Districts: Voronoi cells with zoning by distance from the centre.
  const districts: District[] = [];
  const used = new Set<string>();
  const uniq = () => { let n = placeName(r); while (used.has(n)) n = placeName(r); used.add(n); return n; };
  const addDistrict = (x: number, y: number, z: ZoneId, satellite = false) => districts.push({ name: uniq(), x, y, zone: z, satellite });
  addDistrict(c + r.range(-3, 3), c + r.range(-3, 3), Z.OFF);
  // a ring of neighbourhoods around the core so the starting town has residents
  const ring0 = r.range(0, Math.PI * 2);
  for (let k = 0; k < 6; k++) {
    const ang = ring0 + (k / 6) * Math.PI * 2 + r.range(-0.25, 0.25);
    addDistrict(c + Math.cos(ang) * r.range(9, 14), c + Math.sin(ang) * r.range(9, 14), k === 3 ? Z.COM : k === 5 ? Z.UNI : Z.RES);
  }
  for (let k = 0; k < 44; k++) {
    const ang = r.range(0, Math.PI * 2);
    const rad = Math.sqrt(r.next()) * N * 0.62;
    const x = c + Math.cos(ang) * rad, y = c + Math.sin(ang) * rad;
    if (x < 2 || y < 2 || x > N - 3 || y > N - 3) continue;
    const d = rad / (N * 0.5);
    let z: ZoneId;
    const roll = r.next();
    if (d < 0.12) z = roll < 0.45 ? Z.OFF : roll < 0.8 ? Z.COM : Z.ENT;
    else if (d < 0.45) z = roll < 0.6 ? Z.RES : roll < 0.75 ? Z.COM : roll < 0.85 ? Z.ENT : roll < 0.93 ? Z.UNI : Z.OFF;
    else z = roll < 0.66 ? Z.RES : roll < 0.9 ? Z.IND : roll < 0.95 ? Z.COM : Z.UNI;
    addDistrict(x, y, z);
  }
  if (!districts.some((d) => d.zone === Z.UNI)) districts[1].zone = Z.UNI;
  if (!districts.some((d) => d.zone === Z.ENT)) districts[2].zone = Z.ENT;
  // satellite towns in outer regions
  const satCount = r.int(3, 4);
  const satAngles = r.range(0, Math.PI * 2);
  for (let k = 0; k < satCount; k++) {
    const ang = satAngles + (k / satCount) * Math.PI * 2 + r.range(-0.3, 0.3);
    const rad = N * r.range(0.36, 0.44);
    const x = Math.round(c + Math.cos(ang) * rad), y = Math.round(c + Math.sin(ang) * rad);
    if (terrain[idx(clamp(x), clamp(y))] === T.WATER) continue;
    addDistrict(clamp(x), clamp(y), Z.RES, true);
    addDistrict(clamp(x + r.int(-5, 5)), clamp(y + r.int(-5, 5)), Z.COM, true);
  }
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
    const i = idx(x, y);
    // noisy distance gives organic district borders
    const jx = x + (noise(x * 0.1, y * 0.1, 2) - 0.5) * 8, jy = y + (noise(x * 0.1 + 7, y * 0.1 + 7, 2) - 0.5) * 8;
    let best = 0, bd = Infinity;
    for (let d = 0; d < districts.length; d++) {
      const dd = (districts[d].x - jx) ** 2 + (districts[d].y - jy) ** 2 + (districts[d].satellite ? 30 : 0);
      if (dd < bd) { bd = dd; best = d; }
    }
    district[i] = best;
    zone[i] = terrain[i] === T.LAND ? districts[best].zone : Z.NONE;
  }

  const city: City = {
    name: name || placeName(r, true),
    w: N, h: N, terrain, zone, district,
    btype: new Uint8Array(N * N), floors: new Uint8Array(N * N), variant: new Uint8Array(N * N), built: new Uint16Array(N * N),
    regionUnlocked: Array.from({ length: REGIONS_PER_SIDE ** 2 }, (_, k) => {
      const rx = k % REGIONS_PER_SIDE, ry = Math.floor(k / REGIONS_PER_SIDE);
      return (rx === 1 || rx === 2) && (ry === 1 || ry === 2);
    }),
    districts,
  };

  // --- Seed a small developing town centre and the satellites.
  const seedArea = (cx: number, cy: number, radius: number, density: number) => {
    for (let y = Math.floor(cy - radius); y <= cy + radius; y++) for (let x = Math.floor(cx - radius); x <= cx + radius; x++) {
      if (x < 0 || y < 0 || x >= N || y >= N) continue;
      const i = idx(x, y);
      const d = Math.hypot(x - cx, y - cy) / radius;
      if (d > 1 || zone[i] === Z.NONE || !r.chance(density * (1 - d * 0.7))) continue;
      const z = zone[i];
      city.btype[i] = z;
      city.floors[i] = Math.max(1, Math.round((z === Z.OFF ? 4 : z === Z.COM ? 3 : z === Z.IND ? 1 : 2) * (1.4 - d) * r.range(0.6, 1.3)));
      city.variant[i] = r.int(0, 255);
    }
  };
  seedArea(c, c, 18, 0.7);
  for (const d of districts) if (d.satellite) seedArea(d.x, d.y, 4, 0.6);
  return city;
}

const clamp = (v: number) => Math.max(2, Math.min(MAP_SIZE - 3, v));
