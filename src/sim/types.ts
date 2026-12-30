import type { Pt } from './geometry';
import type { RngState } from './rng';

export const MAP_SIZE = 128;
export const REGION_SIZE = 32;
export const REGIONS_PER_SIDE = MAP_SIZE / REGION_SIZE;

/** Zone / building type ids. Index 0 means "none". */
export const Z = { NONE: 0, RES: 1, COM: 2, OFF: 3, IND: 4, UNI: 5, ENT: 6, SCHOOL: 7, HOSPITAL: 8, CIVIC: 9, MALL: 10, MIX: 11, STADIUM: 12, TOWER: 13 } as const;
export type ZoneId = (typeof Z)[keyof typeof Z];
export const ZONE_NAMES = ['None', 'Residential', 'Commercial', 'Office', 'Industrial', 'University', 'Entertainment', 'School', 'Hospital', 'Emergency services', 'Shopping mall', 'Mixed use', 'Stadium', 'Mega tower'];
/** Demand category (zones 1-6) whose trip profile each building type's jobs and visitors follow. */
export const BASE_ZONE = [0, 1, 2, 3, 4, 5, 6, 5, 3, 3, 2, 2, 6, 3];
/** Buildings spanning several lots: stadiums 3x3, the rest 2x2. Each cell stores its place (dx + size * dy) in its low variant bits; 0 (top-left) is the anchor. */
export const BIG = new Set<number>([Z.HOSPITAL, Z.MALL, Z.STADIUM, Z.TOWER]);
export const lotSize = (b: number) => (b === Z.STADIUM ? 3 : BIG.has(b) ? 2 : 1);
export const lotCorner = (b: number, v: number) => (lotSize(b) === 3 ? v & 15 : lotSize(b) === 2 ? v & 3 : 0);
/** One mega tower rises per this many residents. */
export const MEGA_POP = 1_000_000;

export const T = { LAND: 0, WATER: 1, PARK: 2, FOREST: 3 } as const;

export type GameMode = 'organic' | 'sandbox' | 'zen';

export interface City {
  name: string;
  w: number;
  h: number;
  terrain: Uint8Array;
  zone: Uint8Array;
  district: Uint8Array; // index into districts
  btype: Uint8Array; // building type (ZoneId), 0 = empty lot
  floors: Uint8Array; // current floor count
  variant: Uint8Array; // architectural variant seed 0-255
  built: Uint16Array; // day the current building was (re)built
  regionUnlocked: boolean[];
  districts: District[];
}

export interface District { name: string; x: number; y: number; zone: ZoneId; satellite: boolean }

export type TrackKind = 'surface' | 'elevated' | 'tunnel';
export type NodeKind = 'station' | 'junction';

export interface StationUpgrades {
  platformLen: number; // 0..2 -> max cars 4/6/8
  platforms: number; // 0..2 -> 2/4/6 platform faces
  entrances: number; // 0..2 -> walk catchment & throughput
  accessible: boolean;
  interchange: number; // 0..2 -> faster transfers
  depot: boolean;
  retail: number; // 0..3 -> none / leased kiosks / station store / mall above
}

export interface Station {
  id: number;
  name: string;
  x: number;
  y: number;
  kind: NodeKind;
  level: TrackKind;
  up: StationUpgrades;
  closedUntil: number; // sim time (s); closed when > now
  builtAt: number;
}

export interface Segment {
  id: number;
  a: number;
  b: number;
  waypoints: Pt[];
  flip: boolean;
  kind: TrackKind;
  tier: number; // 0..2 track quality: speed limit + heavy compat
  signal: number; // 0..2 fixed block, short block, moving block (CBTC)
  builtAt: number;
}

export type StockId = 'light' | 'heavy' | 'express';

export interface Line {
  id: number;
  name: string;
  color: string;
  livery: string; // secondary stripe colour
  stops: number[]; // node ids in order
  loop: boolean;
  skip: number[]; // station ids skipped (express pattern)
  stock: StockId;
  headwayPeak: number; // minutes, 0 = auto (even spacing of whole fleet)
  headwayOff: number;
  nextDeparture: number[]; // per pattern, sim seconds
}

export interface TrainUpgrades {
  speed: number;
  accel: number;
  doors: number;
  comfort: number;
  reliability: number;
  efficiency: number;
  automation: number;
}
export const TRAIN_UPGRADE_KEYS: (keyof TrainUpgrades)[] = ['speed', 'accel', 'doors', 'comfort', 'reliability', 'efficiency', 'automation'];

export type TrainState = 'run' | 'dwell' | 'hold' | 'stored' | 'broken' | 'transfer';

export interface Train {
  id: number;
  lineId: number;
  pattern: number;
  leg: number;
  pos: number; // cells along current leg
  v: number; // cells / s
  state: TrainState;
  timer: number; // dwell / hold / breakdown / transfer remaining seconds
  cars: number;
  up: TrainUpgrades;
  load: Record<number, number>; // dest station id -> passengers
  odo: number; // cells travelled since last service
  pk?: string; // pattern key the train position refers to
}

export interface Notice { id: number; t: number; kind: 'info' | 'good' | 'warn' | 'event'; text: string; x?: number; y?: number }

export interface ActiveEvent {
  id: number;
  kind: 'concert' | 'match' | 'conference' | 'festival' | 'closure' | 'heatwave';
  station?: number;
  x: number;
  y: number;
  start: number;
  end: number;
  mult: number;
  label: string;
}

export interface DayStats {
  day: number;
  trips: number;
  revenue: number;
  retail?: number; // station shop income (absent in older saves)
  costs: number;
  capital?: number; // part of costs spent on construction and purchases (absent in older saves)
  upkeep?: number; // part of costs spent on nightly maintenance
  funding: number;
  balance: number;
  population: number;
  jobs: number;
  avgJourney: number; // minutes
  avgWait: number; // minutes
  utilization: number; // 0..1 avg load factor
  gaveUp: number;
  coverage: number; // share of population within walk of a station
  stations: number;
  trackKm: number;
  trains: number;
}

export interface Settings {
  events: boolean;
  breakdowns: boolean;
  fareLevel: number; // 0.5..2 multiplier
  snapping: boolean;
}

export interface HistoryFrame {
  day: number;
  network: { stations: Station[]; segments: Segment[]; lines: Line[] };
  floors: string; // base64 of floors array
  btype: string;
}

export interface SimState {
  version: number;
  seed: string;
  mode: GameMode;
  time: number; // sim seconds since start (day 0 06:00)
  rng: RngState;
  money: number;
  debt: number;
  city: City;
  stations: Station[];
  segments: Segment[];
  lines: Line[];
  trains: Train[];
  nextId: number;
  waiting: Record<number, Record<string, Record<number, number>>>; // station -> serviceKey -> dest -> count
  unlocks: string[];
  stats: DayStats[];
  today: DayStats;
  notices: Notice[];
  events: ActiveEvent[];
  settings: Settings;
  changes: { t: number; label: string }[];
  history: HistoryFrame[];
  nameCounter: number;
  grants: { active: string[]; done: string[] };
  weekRiders: Record<number, number>; // boardings per line since the last weekly subsidy
  stationTotals?: Record<number, StationTotals>; // per station, every finished day added up (absent in older saves)
  lineTotals?: Record<number, LineTotals>; // per line, every finished day added up (absent in older saves)
}

export interface StockSpec {
  id: StockId;
  name: string;
  carCap: number;
  minCars: number;
  maxCars: number;
  vmax: number; // km/h
  accel: number; // m/s^2
  brake: number;
  carPrice: number;
  opCostKm: number; // per car-km
  reliability: number; // mean km between failures
  minTrackTier: number;
  unlock?: string;
}

export const STOCK: Record<StockId, StockSpec> = {
  light: { id: 'light', name: 'Light Metro', carCap: 70, minCars: 2, maxCars: 4, vmax: 60, accel: 1.2, brake: 1.3, carPrice: 0.6e6, opCostKm: 6, reliability: 900, minTrackTier: 0 },
  heavy: { id: 'heavy', name: 'Heavy Metro', carCap: 190, minCars: 4, maxCars: 8, vmax: 80, accel: 0.85, brake: 1.1, carPrice: 1.0e6, opCostKm: 9, reliability: 1100, minTrackTier: 1, unlock: 'heavy' },
  express: { id: 'express', name: 'Express', carCap: 140, minCars: 4, maxCars: 6, vmax: 110, accel: 0.8, brake: 1.0, carPrice: 1.5e6, opCostKm: 12, reliability: 1000, minTrackTier: 2, unlock: 'express' },
};

export const PLATFORM_CARS = [4, 6, 8];
export const PLATFORMS = [2, 4, 6];
export const WALK_RADIUS = [5, 6.5, 8];
export const TRACK_SPEED = [80, 110, 140]; // km/h limit per tier
export const SIGNAL_MARGIN = [3, 1.6, 0.6]; // cells of safety margin behind leader
export const SIGNAL_NAMES = ['Fixed block', 'Short block', 'Moving block (CBTC)'];
export const TRACK_NAMES = ['Standard', 'Upgraded', 'High-speed'];

/** Cells are 100 m. Speeds in km/h -> cells/s. */
export const KMH = 1 / 360;
/** Acceleration m/s^2 -> cells/s^2 */
export const MS2 = 1 / 100;

export const DAY = 86400;
export const TICK = 2; // sim seconds per step

export const UNLOCKS: { id: string; name: string; desc: string; pop: number; riders: number }[] = [
  { id: 'tunnel', name: 'Tunnel boring', desc: 'Build underground tracks and stations.', pop: 60000, riders: 4000 },
  { id: 'heavy', name: 'Heavy metro stock', desc: 'Longer, higher capacity trains.', pop: 90000, riders: 9000 },
  { id: 'signal1', name: 'Short block signalling', desc: 'Closer headways on upgraded track.', pop: 80000, riders: 7000 },
  { id: 'express', name: 'Express stock', desc: 'Fast trains for long distances on high-speed track.', pop: 150000, riders: 20000 },
  { id: 'elevated', name: 'Elevated viaducts', desc: 'Build tracks and stations above the street.', pop: 165000, riders: 25000 },
  { id: 'signal2', name: 'CBTC moving block', desc: 'Near-minimal headways with automation.', pop: 180000, riders: 30000 },
  { id: 'automation', name: 'Driverless operation', desc: 'Automated trains cut staffing costs. Needs CBTC on the whole line.', pop: 200000, riders: 40000 },
];

/** Network facts grant goals are measured against. Trip counts are yesterday's totals. */
export interface GrantMetrics {
  longestLine: number; lines: number; trains: number; stations: number; interchanges: number; loops: number;
  elevated: number; tunnel: number; accessible: number; depots: number; trackKm: number; cbtc: number;
  heavyLines: number; expressLines: number; trips: number; coverage: number;
}

export const MAX_ACTIVE_GRANTS = 2;

/** Grants pay out once their goal is met; at most MAX_ACTIVE_GRANTS can be applied for at a time. */
export const GRANTS: { id: string; name: string; desc: string; reward: number; metric: keyof GrantMetrics; target: number }[] = [
  { id: 'basic', name: 'Basic metroway', desc: 'Run trains on a line with 5 stations.', reward: 35e6, metric: 'longestLine', target: 5 },
  { id: 'second', name: 'Second line', desc: 'Run trains on 2 lines.', reward: 25e6, metric: 'lines', target: 2 },
  { id: 'interchange', name: 'Change here', desc: 'Have a station served by 2 or more lines.', reward: 20e6, metric: 'interchanges', target: 1 },
  { id: 'riders2k', name: 'Commuter favourite', desc: 'Carry 2,000 trips in a day.', reward: 20e6, metric: 'trips', target: 2000 },
  { id: 'loop', name: 'Circle line', desc: 'Run trains on a loop line.', reward: 30e6, metric: 'loops', target: 1 },
  { id: 'depot', name: 'Home for the fleet', desc: 'Build a depot at a station.', reward: 20e6, metric: 'depots', target: 1 },
  { id: 'access', name: 'Step-free access', desc: 'Make 5 stations accessible.', reward: 25e6, metric: 'accessible', target: 5 },
  { id: 'elevated', name: 'Sky rail', desc: 'Build 3 elevated stations.', reward: 30e6, metric: 'elevated', target: 3 },
  { id: 'fleet', name: 'Fleet expansion', desc: 'Own 10 trains.', reward: 30e6, metric: 'trains', target: 10 },
  { id: 'trunk', name: 'Trunk line', desc: 'Run trains on a line with 10 stations.', reward: 40e6, metric: 'longestLine', target: 10 },
  { id: 'track20', name: 'Network builder', desc: 'Lay 20 km of track.', reward: 40e6, metric: 'trackKm', target: 20 },
  { id: 'tunnel', name: 'Going underground', desc: 'Build 3 underground stations.', reward: 45e6, metric: 'tunnel', target: 3 },
  { id: 'hub', name: 'Transfer hub', desc: 'Have 3 stations served by 2 or more lines.', reward: 45e6, metric: 'interchanges', target: 3 },
  { id: 'four', name: 'Metro system', desc: 'Run trains on 4 lines.', reward: 50e6, metric: 'lines', target: 4 },
  { id: 'coverage', name: 'Within reach', desc: 'Bring 40% of residents within walking distance of a station.', reward: 50e6, metric: 'coverage', target: 0.4 },
  { id: 'riders10k', name: 'Rush hour', desc: 'Carry 10,000 trips in a day.', reward: 50e6, metric: 'trips', target: 10000 },
  { id: 'heavy', name: 'Heavy haul', desc: 'Run heavy metro stock on a line.', reward: 50e6, metric: 'heavyLines', target: 1 },
  { id: 'cbtc', name: 'Smart signalling', desc: 'Fit moving block (CBTC) on 10 track sections.', reward: 60e6, metric: 'cbtc', target: 10 },
  { id: 'express', name: 'Express service', desc: 'Run express stock on a line.', reward: 60e6, metric: 'expressLines', target: 1 },
  { id: 'riders50k', name: 'Megacity metro', desc: 'Carry 50,000 trips in a day.', reward: 100e6, metric: 'trips', target: 50000 },
];

/** Weekly ridership subsidy: each line is paid for the highest tier its boardings reached that week. */
export const RIDER_SUBSIDY: { riders: number; reward: number }[] = [
  { riders: 5000, reward: 1e6 },
  { riders: 25000, reward: 2.5e6 },
  { riders: 100000, reward: 5e6 },
];
export const riderSubsidy = (riders: number) => RIDER_SUBSIDY.reduce((r, x) => (riders >= x.riders ? x.reward : r), 0);

/** A line's all-time totals: boardings, riders who changed trains after it, fares shared out per boarding, running and crew cost. */
export interface LineTotals { trips: number; xfer: number; fares: number; cost: number }
/** A station's riders boarding, riders changing trains there, and shop income: for a day, or all time. */
export interface StationTotals { trips: number; xfer: number; retail: number }
