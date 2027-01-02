import type { Activity, Command, EntityKind, Order, PlayerId, ResourceKind, SeatMap, UnitKind } from '../sim/types';
import type { NodeKind } from '../sim/data';

/** v12 adds optional livestock identity; v11 added population ceilings/Wonder countdowns; v10 scores; v9 waiting research. */
export const PROTOCOL_VERSION = 12;
/** v21 prioritizes the inner working rim (Ring 0) ahead of outer overflow slots for solid resource gatherers (#427);
 * v20 extends solid resource stand-off and co-gatherer perimeter spacing to trees (#381);
 * v19 enforces completed DAT building prerequisites (#405), lets Shift-queued
 * orders preempt automatic continuations and plain builds clear queues (#406),
 * adds outer-farm reseed/manual drop/tower aim (#410/#414/#419), and enforces
 * solid resource stand-off/co-miner spacing on gold, stone and berries (#413);
 * v18 excludes boarded passengers from separation and keeps allied melee attackers spaced;
 * v17 anchors working units during separation;
 * v16 separates overlapping walkers within their step budget;
 * v15 separates attack pursuit from stationary windup/release;
 * v14 enables in-field farm motion during harvesting;
 * v13 enables Settlement farm reseeding, including formerly rejected recorded commands;
 * v12 adopts Black Forest185872 clumping; v11 applies owner ruling to herdable claims;
 * v10 snaps initial unit placement to tile centres; v9 corrects Islands fish zone clearance;
 * v8 leaves idle trebuchets packed;
 * v7 excludes buildings from Siphons charge;
 * v6 calibrates packing work/time; v5 deals all Arabia biomes;
 * v4 records score receipts; v3 enables research queues. */
export const MATCH_FORMAT_VERSION = 21;

export interface ObservedEntity {
  /** Public livestock identity from match rules, not ownership or current orders. */
  livestock?: boolean;
  id: number;
  kind: EntityKind;
  owner: PlayerId | 0;
  x: number;
  y: number;
  hp: number;
  maxHp: number;
  resource?: ResourceKind;
  node?: NodeKind;
  amount?: number;
  buildProgress?: number;
  /** Own entities only; hidden from opponents. */
  activity?: Activity;
  order?: Order['kind'];
  /** Own builders only, including those still walking to the foundation. */
  buildTargetId?: number;
  /** Own gatherers only, including those walking to or banking from the node. */
  gatherTargetId?: number;
  carrying?: { kind: ResourceKind; amount: number; node?: NodeKind };
  carryingRelic?: boolean;
  relics?: number;
  faith?: number;
  charge?: { current: number; maximum: number };
  training?: { kind: UnitKind; remainingSeconds: number };
  /** What it is researching; own buildings only, like `training`. */
  researching?: { tech: string; remainingSeconds: number };
  /** Waiting research technologies in FIFO order; own buildings only. */
  researchQueue?: string[];
  /** Own carriers/buildings only: all occupants, including nested passengers.
   * They are not separate entries in the visible entity list. */
  garrisoned?: number;
  /** A visible flag reveals occupancy (units or stored building relics),
   * not private counts or contents. */
  hasGarrison?: boolean;
  /** Own town centers only. */
  townBell?: boolean;
}

export type TerrainRun = [length: number, terrain: number, elevation: number];

export interface PlayerObservation {
  /** Per-row [run length, terrain ID, elevation] tuples; -1 means unexplored.
   * Emitted by observe; optional for older handcrafted strategy fixtures. */
  terrain?: TerrainRun[][];
  mode: import('../sim/types').GameMode;
  draw?: boolean;
  treason?: { goldCost: number; available: boolean; untilTick: number; kings: { owner: PlayerId; x: number; y: number }[] };
  version: typeof PROTOCOL_VERSION;
  /** Public scoreboard totals, even for unseen opponents. Optional in older fixtures. */
  scores?: SeatMap<number>;
  time: number;
  player: PlayerId;
  /** Which civilisation this player is; public knowledge in AoE2. */
  civilization: string;
  winner?: PlayerId;
  mapWidth: number;
  mapHeight: number;
  food: number;
  wood: number;
  gold: number;
  stone: number;
  population: number;
  populationCap: number;
  /** This observer's effective ceiling (match/rules base plus own bonuses), not
   * housing. In v11 absence means unbounded legacy rules; never emits Infinity. */
  populationLimit?: number;
  /** 0 is the Dark Age; a completed age technology moves it on. */
  age: number;
  /** Whether this player's fallow farms re-sow themselves (issue #24). Their
   * own setting, visible so a strategy can decide without remembering. */
  autoReseedFarms?: boolean;
  /** Technology keys this player has finished researching. */
  researched: string[];
  /** Current public prices; Spies' quote deliberately reveals its villager-based price. */
  researchCosts?: Record<string, { food: number; wood: number; gold: number; stone: number }>;
  market?: { buy: Record<'wood' | 'food' | 'stone', number>; sell: Record<'wood' | 'food' | 'stone', number>; tributeFee: number };
  /** Announced, surviving completed Wonders of both players, independent of fog.
   * Absence means no active timers (including disabled victory). Coordinates do
   * not reveal terrain/stats or authorize targeting a hidden entityId. */
  wonderCountdowns?: Array<{ owner: PlayerId; entityId: number; x: number; y: number; remainingSeconds: number }>;
  entities: ObservedEntity[];
  /** Last-seen snapshots of entities not currently visible. */
  memory: RememberedEntityObservation[];
  /** Row strings of 0/1 explored tiles, indexed [y][x]. */
  explored: string[];
}

export interface RejectedCommand {
  time: number;
  player: PlayerId;
  reason: string;
  command: Command;
}

export interface MatchConfig {
  wonderVictory?: boolean;
  populationLimit?: number;
  version: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13 | 14 | 15 | 16 | 17 | 18 | 19 | 20 | typeof MATCH_FORMAT_VERSION;
  seed: number;
  maxTimeSeconds?: number;
  decideIntervalSeconds?: number;
  /**
   * Which civilisation each player is. Absent means both take whichever the
   * imported content is for, which is the Britons; a match recorded without
   * the field therefore replays as it was played.
   */
  civilizations?: { 1: string; 2: string };
  /** Which map type generates the board. Absent means `arabia`, so a match
   * recorded before map types existed replays as it was played. */
  map?: string;
  mode?: import('../sim/types').GameMode;
}

export interface PlayerSummary {
  food: number;
  wood: number;
  gold: number;
  stone: number;
  population: number;
  entities: number;
  /** 0 is the Dark Age. What a batch needs to say whether anybody aged up. */
  age: number;
  /** Technologies finished, in the order they completed. */
  researched: string[];
}

export interface MatchResult {
  mode?: import('../sim/types').GameMode;
  draw?: boolean;
  version: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13 | 14 | 15 | 16 | 17 | 18 | 19 | 20 | typeof MATCH_FORMAT_VERSION;
  seed: number;
  timeSeconds: number;
  winner?: PlayerId;
  /** v1–v19 records are still strictly two-player; army records need a new format. */
  players: { 1: PlayerSummary; 2: PlayerSummary };
  rejectedCommands: RejectedCommand[];
}

export interface RememberedEntityObservation {
  /** Identity of the remembered kind, without consulting its hidden live entity. */
  livestock?: boolean;
  id: number;
  kind: EntityKind;
  owner: PlayerId | 0;
  x: number;
  y: number;
  hp: number;
  maxHp: number;
  resource?: ResourceKind;
  node?: NodeKind;
  amount?: number;
  buildProgress?: number;
  /** Seconds of game time when this entity was last seen. */
  lastSeenAt: number;
  /** Last-seen occupancy flag, on the same terms as ObservedEntity.hasGarrison. */
  hasGarrison?: boolean;
}

/** Everything needed to reproduce a match tick-for-tick. */
export interface MatchRecord {
  /** New Black Forest records opt into v4/v5; new Arabia records opt into v5.
   * Absent preserves the generation selected by the historical format. */
  mapgenVersion?: 4 | 5;
  wonderVictory?: boolean;
  populationLimit?: number;
  mode?: import('../sim/types').GameMode;
  version: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13 | 14 | 15 | 16 | 17 | 18 | 19 | 20 | typeof MATCH_FORMAT_VERSION;
  seed: number;
  rulesOrigin: 'fallback' | 'imported';
  /**
   * Who each side was playing. A replay rebuilds the match from this record
   * alone, and a civilisation decides what may be researched, so leaving it
   * out would let a replay diverge the moment two civilisations differ.
   */
  civilizations: { 1: string; 2: string };
  /** The map type the board was generated from; absent means `arabia`. */
  map?: string;
  decideIntervalSeconds: number;
  maxTimeSeconds: number;
  commands: { tick: number; command: Command }[];
  checksums: { tick: number; hash: string }[];
  result: MatchResult;
}

/** Runner -> strategy JSONL line. */
export interface StrategyInputMessage {
  type: 'observation';
  observation: PlayerObservation;
  text: string;
  rejected: RejectedCommand[];
}

/** Strategy -> runner JSONL line. */
export interface StrategyOutputMessage {
  type: 'commands';
  time: number;
  commands: Command[];
}
