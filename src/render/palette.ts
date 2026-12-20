/** Shared dark-mode palette. */
export const PAL = {
  bg: '#0c0f14',
  land: [34, 40, 49] as const,
  landLocked: [17, 20, 26] as const,
  water: '#0f2433',
  waterEdge: '#173548',
  park: [36, 56, 46] as const,
  road: 'rgba(58, 66, 80, 0.55)',
  track: '#2f3642',
  trackElevated: '#4a5261',
  stationFill: '#f4f1ea',
  stationRing: '#11151b',
  label: '#e9e5db',
};

/** Muted facade colours per building type (index = zone id). */
export const BUILDING_COLORS = ['#888888', '#b9b0a2', '#a79aa9', '#94a0b0', '#8a8d88', '#a8a58c', '#ad9590'];

/** District tints painted faintly on the ground (index = zone id). */
export const ZONE_TINT: [number, number, number][] = [
  [0, 0, 0], [6, 4, 0], [6, 0, 6], [0, 3, 8], [3, 3, 3], [5, 5, 0], [8, 0, 3],
];
