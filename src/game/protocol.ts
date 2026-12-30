import type { Catchment } from '../sim/city';
import type { Command, CommandResult, NewGameOptions, TrainDay } from '../sim/sim';
import type { SaveFile } from '../sim/serialize';
import type { JourneyLeg } from '../sim/routing';
import type {
  ActiveEvent, DayStats, District, LineTotals, StationTotals, GameMode, GrantMetrics, HistoryFrame, Line, Notice, Segment, Settings, Station, TrainState, TrainUpgrades,
} from '../sim/types';

export interface TrainView { id: number; lineId: number; pattern: number; state: TrainState; cars: number; up: TrainUpgrades; load: number; cap: number; odo: number }

export interface InitView { seed: string; mode: GameMode; terrain: Uint8Array; zone: Uint8Array; district: Uint8Array; districts: District[] }

export interface NetView {
  stations: Station[]; segments: Segment[]; lines: Line[]; trains: TrainView[];
  unlocks: string[]; settings: Settings; netVersion: number; undo: string | null; redo: string | null;
  depotCapacity: number; maxCars: Record<number, number>;
}

export interface CityView { name: string; btype: Uint8Array; floors: Uint8Array; variant: Uint8Array; built: Uint16Array; regionUnlocked: boolean[]; cityVersion: number; changed: number[] }

export interface InfoView {
  today: DayStats; stats: DayStats[]; notices: Notice[]; events: ActiveEvent[]; debt: number;
  waiting: Record<number, number>; /** [at station, destination, riders], largest first, top 300 */ waitingTo: [number, number, number][];
  /** [origin, destination, trips wanted] since midnight and for all of yesterday, largest first, top 300 */ tripsToday: [number, number, number][]; tripsYesterday: [number, number, number][];
  boardings: Record<number, number>; crowd: Record<string, number>; segFlow: Record<number, number>;
  headway: Record<string, number>; catchment: Record<number, Catchment>; population: number; jobs: number; coveredPop: number;
  access: Float32Array; covered: Uint8Array; changes: { t: number; label: string }[];
  grants: { active: string[]; done: string[] }; grantProgress: GrantMetrics; weekRiders: Record<number, number>;
  /** boardings per line, today so far and all of yesterday */ lineToday: Record<number, number>; lineYesterday: Record<number, number>;
  /** riders per line who changed to another train after it, today so far and all of yesterday */ xferToday: Record<number, number>; xferYesterday: Record<number, number>;
  /** per line, every finished day added up */ lineTotals: Record<number, LineTotals>;
  /** per station: today so far, all of yesterday, every finished day added up */ stationToday: Record<number, StationTotals>; stationYesterday: Record<number, StationTotals>; stationTotals: Record<number, StationTotals>;
  /** per train, today so far and all of yesterday */ trainToday: Record<number, TrainDay>; trainYesterday: Record<number, TrainDay>;
  /** per train: [boarded, alighted] at its latest stop */ lastStop: Record<number, [number, number]>;
}

export interface FrameView { time: number; money: number; trains: Float32Array; speed: number }

export type ToWorker =
  | { type: 'new'; opts: NewGameOptions }
  | { type: 'load'; save: SaveFile }
  | { type: 'cmd'; req: number; cmd: Command }
  | { type: 'undo'; req: number }
  | { type: 'redo'; req: number }
  | { type: 'speed'; speed: number }
  | { type: 'save'; req: number }
  | { type: 'history'; req: number }
  | { type: 'journey'; req: number; a: number; b: number };

export type FromWorker =
  | { type: 'init'; init: InitView }
  | { type: 'net'; net: NetView }
  | { type: 'city'; city: CityView }
  | { type: 'info'; info: InfoView }
  | { type: 'frame'; frame: FrameView }
  | { type: 'result'; req: number; res: CommandResult & { label?: string | null } }
  | { type: 'saved'; req: number; save: SaveFile }
  | { type: 'history'; req: number; frames: HistoryFrame[] }
  | { type: 'journey'; req: number; legs: JourneyLeg[] | null }
  | { type: 'error'; message: string };

/** Game seconds per real second at 1x. */
export const BASE_RATE = 60;
/** One game day per real second; fast-forwards on yesterday's numbers instead of simulating trains. */
export const FAST_SPEED = 86400 / BASE_RATE;
export const SPEEDS = [0, 1, 2, 5, 10, FAST_SPEED];
