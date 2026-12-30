type RGB = readonly [number, number, number];
export const DARK = {
  bg: '#0c0f14',
  sea: '#0d1117',
  // lighter neutral land against brighter blue water: lighting multiplies both down, so they need a brightness gap, not just hue
  land: [52, 55, 60] as RGB,
  landLocked: [28, 30, 34] as RGB,
  water: '#124a80',
  waterEdge: '#1d5f96',
  park: [36, 56, 46] as RGB,
  forest: [26, 44, 34] as RGB,
  tree: '#2f5a3e',
  road: 'rgba(72, 80, 94, 0.6)',
  lockShade: 'rgba(8, 10, 14, 0.5)',
  lockHatch: 'rgba(160, 170, 190, 0.07)',
  regionEdge: 'rgba(190, 200, 220, 0.16)',
  track: '#2f3642',
  trackElevated: '#4a5261',
  stationFill: '#f4f1ea',
  stationRing: '#11151b',
  label: '#e9e5db',
};
export const LIGHT: typeof DARK = {
  ...DARK,
  bg: '#c9ccd0',
  sea: '#b7c9d6',
  land: [214, 210, 200],
  landLocked: [184, 182, 176],
  water: '#6fa7cf',
  waterEdge: '#9cc4df',
  park: [178, 204, 168],
  forest: [140, 176, 132],
  tree: '#5f9460',
  road: 'rgba(150, 146, 136, 0.55)',
  lockShade: 'rgba(110, 112, 118, 0.3)',
  lockHatch: 'rgba(70, 76, 90, 0.08)',
  regionEdge: 'rgba(60, 66, 80, 0.3)',
  track: '#8d929b',
  trackElevated: '#767c87',
};

/** Shared map palette; mutated in place by setPalette. */
export const PAL = { ...DARK };
export type MapTheme = 'dark' | 'light';
export const setPalette = (t: MapTheme) => Object.assign(PAL, t === 'light' ? LIGHT : DARK);

/** Muted facade colours per building type (index = zone id). */
// ... school brick, hospital white, emergency red, mall, mixed use, stadium, mega tower glass; 14 = stadium turf
export const BUILDING_COLORS = ['#888888', '#b9b0a2', '#a79aa9', '#94a0b0', '#8a8d88', '#a8a58c', '#ad9590', '#b08f74', '#d9d7d2', '#b5675c', '#a49cb3', '#b3a493', '#a2a7ad', '#8aa2bd', '#5f8f55'];

/** District tints painted faintly on the ground (index = zone id). */
export const ZONE_TINT: [number, number, number][] = [
  [0, 0, 0], [6, 4, 0], [6, 0, 6], [0, 3, 8], [3, 3, 3], [5, 5, 0], [8, 0, 3],
];
