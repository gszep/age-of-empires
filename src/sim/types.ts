import type { BuildingRules, Cost, GameRules, NodeKind, UnitRules, VillagerGatherTask } from './data';
import type { PlayerVisibility } from './visibility';

/**
 * A command seat. Legacy two-player games occupy 1 and 2 only; the opt-in
 * army match (#374) may occupy any seat 1..5. A game's `players` and
 * `visibility` records carry entries for exactly the seats it occupies,
 * and `applyCommand` refuses any command naming a seat with no player
 * record, so the widened union grants nothing a match has not dealt.
 */
export const PLAYER_IDS = [1, 2, 3, 4, 5] as const;
export type PlayerId = typeof PLAYER_IDS[number];
/** Boundary maps are sparse: a legal id need not participate in this match. */
export type SeatMap<V> = Partial<Record<PlayerId, V>>;
export type GameMode = 'random-map' | 'regicide';
export type ResourceKind = 'food' | 'wood' | 'gold' | 'stone';
export type NavalUnitKind = 'galley' | 'war-galley' | 'galleon' | 'hulk' | 'war-hulk'
  | 'fire-galley' | 'fire-ship' | 'fast-fire-ship'
  | 'demolition-raft' | 'demolition-ship' | 'heavy-demolition-ship'
  | 'cannon-galleon' | 'transport-ship' | 'trade-cog';
export type UnitKind =
  | `dat-unit-${number}`
  | 'villager' | 'militia' | 'man-at-arms' | 'long-swordsman'
  | 'two-handed-swordsman' | 'champion'
  | 'spearman' | 'pikeman' | 'halberdier'
  | 'archer' | 'crossbowman' | 'arbalester' | 'skirmisher' | 'elite-skirmisher'
  | 'scout-cavalry' | 'light-cavalry' | 'trade-cart' | 'fishing-ship'
  | 'knight' | 'cavalier' | 'cavalry-archer' | 'heavy-cavalry-archer'
  | 'longbowman' | 'elite-longbowman'
  | 'battering-ram' | 'capped-ram' | 'mangonel' | 'onager' | 'scorpion' | 'heavy-scorpion' | 'monk'
  | 'trebuchet' | 'petard' | 'siege-tower' | 'king'
  | AnimalKind | NavalUnitKind;
/** Gaia's food on the hoof: herded, or hunted where it stands. */
export type AnimalKind = 'sheep' | 'deer' | 'boar' | `dat-unit-${number}`;
export type BuildingKind =
  | 'town-center' | 'barracks' | 'house'
  | 'mill' | 'lumber-camp' | 'mining-camp' | 'farm'
  | 'outpost' | 'watch-tower'
  | 'archery-range' | 'blacksmith' | 'market' | 'stable'
  | 'monastery' | 'siege-workshop' | 'castle' | 'university' | 'wonder' | 'dock'
  | 'palisade-wall' | 'palisade-gate' | 'fish-trap' | 'settlement'
  | 'stone-wall' | 'fortified-wall' | 'stone-gate' | 'fortified-gate' | 'guard-tower' | 'keep' | 'bombard-tower';
export type EntityKind = UnitKind | BuildingKind | 'resource' | 'relic';
export type Activity =
  | 'idle' | 'moving' | 'gathering' | 'carrying' | 'building' | 'attacking' | 'dying'
  /** A monk's two works: mending its own side, and preaching at somebody else's. */
  | 'healing' | 'converting'
  /** A villager mending a building or a siege engine. */
  | 'repairing';

export interface Point { x: number; y: number }

export type Order =
  | { kind: 'relic'; targetId: number }
  | { kind: 'idle' }
  | { kind: 'move'; target: Point }
  | { kind: 'gather'; targetId: number }
  | { kind: 'build'; targetId: number }
  /** Guarded catapult or stationary trebuchet acquisition; explicit/legacy
   * orders omit the marker. */
  | { kind: 'attack'; targetId: number; automatic?: true }
  | { kind: 'attack-ground'; target: Point }
  /** Advance toward `target`, engaging hostiles in sight along the way and
   * resuming the march once the target dies or leaves sight. */
  | { kind: 'attack-move'; target: Point; engageTargetId?: number }
  /** Loop continuously through `waypoints`, engaging hostiles along the way
   * and resuming the patrol route after each kill. */
  | { kind: 'patrol'; waypoints: Point[]; index: number; engageTargetId?: number }
  /** A trade cart shuttling to the market with this id and back to its own. */
  | { kind: 'trade'; targetId: number }
  /** A monk restoring a wounded ally's hit points. */
  | { kind: 'heal'; targetId: number }
  /** A monk working on somebody else's unit until it changes sides. */
  | { kind: 'convert'; targetId: number }
  /** A villager mending its own side's building or siege engine. */
  | { kind: 'repair'; targetId: number }
  /** Manual force-drop (#414): bank the load at this drop-off, then take up
   * the gather this carrier left off, if it had one. */
  | { kind: 'drop'; targetId: number; resumeId?: number }
  /** A unit walking into its own side's building to shelter there; `boardRam`
   * marks the explicit modern ram-boarding intent (additive, optional). */
  | { kind: 'garrison'; targetId: number; boardRam?: true }
  | { kind: 'cross-wall'; targetId: number }
  | { kind: 'unload'; target: Point }
  /** Continuous deterministic exploration using only player-known fog. */
  | { kind: 'auto-scout'; target?: Point; heading?: Point; failed?: number[] };

export interface Entity {
  id: number;
  kind: EntityKind;
  owner: PlayerId | 0;
  /** Unit-local attributes locked at conversion, independent of either side's
   * subsequent research. Player-level resources/tree permissions still follow
   * owner. Plain data so saves and replays preserve the same inheritance. */
  convertedRules?: UnitRules;
  convertedBuildingRules?: BuildingRules;
  /** Sum of resources actually paid; absent legacy/starting assets use DAT cost. */
  scorePaidCost?: number;
  /** Held conversion value belongs to military rather than economy/society. */
  scoreConverted?: true;
  /** Intact off-map relics: one on a monk, up to capacity in a monastery. */
  relics?: Entity[];
  relicGoldProgress?: number;
  /** 0..100 conversion faith; absent means full, including legacy saves. */
  faith?: number;
  /** Fire Ship charge reservoir; absent means the current maximum. */
  charge?: number;
  /** Owned first/second ordinary attack graphic; retained across orders/saves. */
  attackAnimation?: 0 | 1;
  position: Point;
  hp: number;
  maxHp: number;
  radius: number;
  activity: Activity;
  order: Order;
  /** Resource nodes. */
  resourceKind?: ResourceKind;
  amount?: number;
  /** Which node a resource is (a shore fish and a bush are both food);
   * absent on a board dealt before nodes were told apart. */
  node?: NodeKind;
  /** Villagers and fishing ships: the load, and which node it came off, since
   * a dock takes fish and not berries. */
  carrying?: { kind: ResourceKind; amount: number; node?: NodeKind; task?: VillagerGatherTask };
  /** Fractional progress towards the next whole unit: a villager's gathering,
   * or a trade cart's goods earned on the road. */
  gatherProgress?: number;
  /** Hit points this repairer has put back on its target, so the price is
   * charged whole resource by whole resource as they come. */
  repaired?: number;
  /**
   * Buildings: the units sheltering inside, whole, and out of the entity
   * list while they are -- nothing sees, hits or walks round a garrisoned
   * unit, and the building shoots for them (issue #75).
   */
  garrison?: Entity[];
  /** Town-bell state, and the worker's interrupted public order/route. */
  townBell?: boolean;
  bellReturn?: { townCenterId: number; order: Order; queue?: Entity['orderQueue'] };
  /**
   * What this worker last put its hands on, so "another of the same first"
   * survives the thing itself being gone. A carcass is removed once it is
   * eaten and its corpse window has passed, which is most of a long meal, and
   * reading the kind off the vanished entity therefore failed exactly when it
   * mattered.
   */
  lastWorked?: Entity['kind'];
  /**
   * And what that thing yielded. The kind alone does not say: every tree,
   * bush, gold and stone node is kind `resource`, so a worker whose node has
   * been swept away has nothing to name the resource it was after unless it
   * kept it (issue #32).
   */
  lastResource?: ResourceKind;
  /** v19 solid-resource continuation survives depletion and the banking trip. */
  lastSolidNode?: 'gold' | 'stone' | 'berries' | 'tree';
  /** Failed solid target whose partial load is being delivered before idle. */
  solidReturnTarget?: number;
  /** Last working position at sea. A fish can disappear during a dock trip;
   * return here before looking for a visible replacement (#87). */
  fishingPosition?: Point;
  /** Where the spent farm this gatherer emptied stood (#410). The corpse is
   * swept three seconds after it empties, less than the walk home from an
   * outer farm, so the fallow plot outlives the entity that named it until
   * this worker re-sows it, finds other work or is told to do something else. */
  fallowFarm?: Point;
  /** Ticks this gatherer has already stood waiting for its fallow re-sow to
   * become possible (wood in hand, ground free), so the wait is bounded. */
  fallowRetryTicks?: number;
  /**
   * Clicks waiting behind the current order, in the order they were given.
   *
   * What is kept is the click, not the order it became: what a right-click
   * *means* depends on the target's state, and a waypoint's target may have
   * been felled, eaten or finished by the time the unit reaches it. Deciding
   * at the moment the unit takes the order is both simpler and more correct.
   * Thrown away by `stop`, and by any order that is not itself queued.
   *
   * `build: true` marks a Shift-placed foundation (#406): the entry means
   * "raise that site", never a plain right-click onto the building, so a
   * site another builder already finished is skipped, not garrisoned.
   */
  orderQueue?: { target: Point; targetId?: number; build?: true; boardRam?: true; attackMove?: true }[];
  /** Buildings. */
  /** Half-extents in tiles when the footprint is not the square `radius` says:
   * a gate is two tiles by one, and which way round is its orientation. */
  footprint?: { x: number; y: number };
  /** Authoritative gate pose; blocked is closed by an enemy at the doorway.
   * Absent in older snapshots means closed until the next simulation tick. */
  gateState?: 'closed' | 'open' | 'blocked';
  /** Player-locked gate: stays closed and blocks all units including allies. */
  gateLocked?: boolean;
  buildProgress?: number; // 0..1; undefined once complete
  training?: { kind: UnitKind; remainingTicks: number; paidCost?: Cost };
  /**
   * Units waiting behind the one being trained, in the order they were asked
   * for. Each was paid for when it was queued, as in AoE2, and is refunded if
   * it is cancelled.
   */
  trainingQueue?: UnitKind[];
  /** Original paid prices, aligned with the waiting queue; legacy entries may be absent. */
  trainingQueueCosts?: (Cost | undefined)[];
  /** `paidCost` is refunded on cancel; absent in legacy saves, which refund the current price. */
  researching?: { tech: string; remainingTicks: number; paidCost?: Cost };
  /**
   * Technologies waiting behind the one being researched, in the order they
   * were queued. Each was paid for when it was queued, as in AoE2, and is
   * refunded if it is cancelled.
   */
  researchQueue?: string[];
  /** Original paid prices, aligned with the waiting queue; legacy entries may be absent. */
  researchQueueCosts?: (Cost | undefined)[];
  /**
   * Shared FIFO production order (#456) when a building holds both unit
   * training and technology research at the same time: each entry is `'train'`
   * or `'research'`, aligned in order with `[training, ...trainingQueue]` and
   * `[researching, ...researchQueue]`. Only index 0 advances on each tick.
   * Omitted when a building holds only units or only technologies.
   */
  productionQueue?: ('train' | 'research')[];
  rally?: { target: Point; targetId?: number };
  attackCooldown?: number; // ticks until a new swing may start
  attackWindup?: number; // ticks until the started swing releases damage
  /**
   * A siege engine that has to be set up: a trebuchet travels packed and
   * shoots unpacked, and is two units in the DAT (331 and 42) with the
   * pairing left to the engine. Absent means packed, which is how it is
   * trained.
   */
  unpacked?: boolean;
  /** Ticks left in a pack or unpack; the engine can do nothing else meanwhile. */
  packingTicks?: number;
  /** A manual Pack holds the engine packed until its next player order. */
  autoUnpackSuppressed?: boolean;
  /** Target of a task133 speed-up; discarded when the attack order changes. */
  attackApproachTarget?: number;
  attackWeapon?: 'alternate';
  attackVolley?: {
    targetId: number; remaining: number; nextTicks: number; intervalTicks: number;
    attacks: { class: number; amount: number }[]; speed: number; launchHeight: number;
    art?: string; blastRadius?: number; blastAttackLevel?: number; accuracyPercent?: number; accuracyDispersion?: number;
    interceptRadius?: number;
    ignoresArmor?: boolean;
    piercing?: { radius: number; attacks: { class: number; amount: number }[]; unit: string };
    piercingRange?: number;
  };
  /** Monks: ticks spent working on the current conversion target. Reset the
   * moment the monk stops, so a broken-off attempt is not banked. */
  convertTicks?: number;
  /** Deer: ticks left before something can startle it again, so a hop is
   * followed by grazing rather than by another hop. */
  fleeCooldown?: number;
  /** Corpse state: plays the death animation, then despawns. */
  dead?: boolean;
  decayTicks?: number;
  /** Source-backed replacement death art, fixed at death rather than later research. */
  deathReplacement?: { art: string; seconds: number };
  /** Fraction of the next whole food unit spoiled on an animal carcass. */
  foodDecayProgress?: number;
  /** Navigation. */
  path?: Point[];
  pathGoal?: Point;
  stuckTicks?: number;
}

export interface PlayerState {
  id: PlayerId;
  /** Which civilisation they are playing; it decides what their tree allows. */
  civilization: string;
  /** 0 is the Dark Age; a completed age technology moves it on. */
  age: number;
  /** Technology keys already researched, in the order they completed. */
  researched: string[];
  food: number;
  wood: number;
  gold: number;
  stone: number;
  population: number;
  populationCap: number;
  /** Completed flag-8 housing lost after research; absent in legacy saves = 0.
   * Unclipped storage: the match ceiling applies only to the displayed cap. */
  retainedHousing?: number;
  /**
   * Whether a villager whose farm goes fallow sows it again on the spot,
   * paying the farm's wood. Off by default in core `createGame`/`launchGame`,
   * enabled at creation for fresh human seats (`launchHumanGame`, #394), and
   * toggled at a Mill or, in v13+ matches, an Inca Settlement. Player-wide:
   * losing the venue does not clear it.
   */
  autoReseedFarms?: boolean;
  /**
   * Count of pre-paid farms queued at a Mill or Inca Settlement (#345);
   * consumed before stockpile wood when farms deplete, and omitted when 0
   * so historical snapshots and replay checksums stay byte-identical.
   */
  reseedQueue?: number;
  /** Raw resources spent on completed research; absent legacy counters = 0. */
  scoreSpentOnResearch?: number;
  /** Points from destroyed enemy assets (0.2 × paid resources), not bounties. */
  scoreKilledValue?: number;
}

/** The seats an opt-in army match (#374) occupies, with each seat's team. */
export interface ArmyMatch {
  /** Occupied seats in ascending id order; ids are unique. */
  seats: { id: PlayerId; team: number; defeated?: true }[];
}

export interface TeamVictory {
  team: number;
  /** Whole winning roster, including any previously defeated seats. */
  seats: PlayerId[];
}

/**
 * An arrow in flight. Ranged attackers resolve damage on impact rather than on
 * release, so a shot crosses the gap the way it does in AoE2 and a target that
 * dies first simply takes the arrow into empty ground.
 */
export interface Projectile {
  ignoresArmor?: boolean;
  interceptRadius?: number;
  impactEffect?: string;
  impactSeconds?: number;
  impact?: { effect: string; remainingTicks: number; totalTicks: number };
  /** Persist shot art and pass-through damage even when the shooter dies or upgrades. */
  art?: string;
  piercing?: { radius: number; attacks: { class: number; amount: number }[]; hitIds: number[] };
  id: number;
  owner: Entity['owner'];
  position: Point;
  /** Launch point, so the renderer can tell how far through its flight it is. */
  origin: Point;
  targetId: number;
  /** Who loosed it, so a wounded animal knows whom to charge. */
  shooterId: number;
  /** Fixed at launch, so the shot lands even if the shooter dies mid-flight. */
  attacks: { class: number; amount: number }[];
  speed: number; // tiles per second
  /** Height it left from, in tiles: a tower shoots from its top. */
  launchHeight: number;
  /** Tiles around the impact that also take the hit, for a siege shot. */
  blastRadius?: number;
  /**
   * The DAT's `blast_attack_level`: what the blast may hurt. A thing is caught
   * when its own defense level is at least this -- 2 reaches soldiers and
   * buildings, 1 fells trees as well.
   */
  blastAttackLevel?: number;
  /**
   * Where it is actually going. Fixed at release: a shot is aimed once and
   * then flies, so a target that walks away is missed. Ballistics moves this
   * to where the target will be; a failed accuracy roll moves it off the
   * target altogether.
   */
  aim: Point;
}

export interface GameState {
  /** Absent in old snapshots/replays: retain pre-score checksum behavior. */
  scoreVersion?: 1;
  /** Absent in legacy saves/replays: busy-building research is rejected. */
  researchQueueVersion?: 1;
  /** New matches use work/rate packing; absent in pre-v6 recordings/snapshots. */
  packingVersion?: 1;
  /** New matches exclude buildings from Siphons; absent in pre-v7 recordings/snapshots. */
  siphonsVersion?: 1;
  /** New matches leave idle trebuchets packed; absent in pre-v8 recordings/snapshots. */
  trebuchetTargetingVersion?: 1;
  /** New matches snap load-time unit placement only; absent in pre-v10 recordings/snapshots. */
  gridSpawnVersion?: 1;
  /** New matches apply owner ruling to herdable claims (earlier claimant, same-tick tie to lower id); absent in pre-v11 recordings/snapshots. */
  herdClaimVersion?: 1;
  /** New matches allow Settlement reseeding; absent in pre-v13 recordings/snapshots. */
  settlementReseedVersion?: 1;
  /** New matches enable in-field farm motion during harvesting; absent in pre-v14 recordings/snapshots. */
  farmMotionVersion?: 1;
  /** Absent in pre-v15 saves/replays: retain moving swings and legacy reload. */
  attackMotionVersion?: 1;
  /** Absent through v15: unbounded stationary pushes. v16: steer and settle.
   * v17: keep working units anchored. */
  movingSeparationVersion?: 1 | 2;
  /** New matches exclude a unit that boarded during the tick from that
   * tick's separation. Absent preserves legacy boarding-tick shoves. */
  boardingSeparationVersion?: 1;
  /** New matches keep allied melee attackers spaced around a shared target.
   * Absent in pre-v18 recordings/snapshots, which keep the earlier stacking. */
  meleeSpacingVersion?: 1;
  /** New matches let an explicit Shift-queued plan preempt the automatic
   * worker continuations (nearby-node retargeting, farm reseeding, fishing
   * return, hunter carcass pickup, farm/fish-trap farmer assignment), and
   * clear the builder's queue on a plain build. Absent in pre-v19
   * recordings/snapshots, which keep every automatic continuation (#406). */
  orderQueueVersion?: 1;
  /** New matches enforce completed building prerequisites; absent in pre-v19
   * replays/snapshots so recorded prerequisite-free construction stays valid. */
  buildingPrereqVersion?: 1;
  /** New matches resolve right-click control the playtest way (v19): a
   * carrying villager drops its load at a clicked drop-off and takes its
   * gather back up, a defensive building takes a shift-clicked target at once
   * instead of parking it in a queue it cannot run, and a farmer remembers a
   * spent farm's plot until it has banked and re-sown it (#410, #414, #419).
   * Absent in pre-v19 recordings/snapshots, which keep the older resolution. */
  controlFeelVersion?: 1;
  /** v19 (`1`) stands miners and foragers off from gold/stone/berries piles
   * (#413); v20 (`2`) extends solid stand-off and co-gatherer perimeter slots
   * to trees (#381); v21 (`3`) prioritizes inner-rim Ring 0 working slots
   * ahead of outer Ring 1 overflow (#427). Absent in pre-v19
   * recordings/snapshots keeps the v17 anchored-gatherer rules. */
  solidResourceVersion?: 1 | 2 | 3;
  /** 1: Arabia biomes; 2: Islands offshore fish; 3: Black Forest185872 clumping;
   * 4: detailed Black Forest; 5: DE-calibrated Arabia woodlines/stragglers/ponds and Black Forest flat-skirt ponds (no tilted water).
   * Absent retains the legacy map, including Black Forest48987 land parameters. */
  mapgenVersion?: 1 | 2 | 3 | 4 | 5;
  /** Opt-in fixed200-year Wonder victory. Absent preserves legacy conquest. */
  wonderVictory?: boolean;
  wonderDraw?: boolean;
  wonderCountdowns?: { entityId: number; owner: PlayerId; finishTick: number }[];
  /** Explicit match ceiling, before civilisation bonuses; absent uses legacy rules. */
  populationLimit?: number;
  /** Absent in legacy saves/records means random map. */
  mode?: GameMode;
  /** Ended without a winner, e.g. both Regicide kings lost in one tick. */
  draw?: boolean;
  treasonUntil?: Partial<Record<PlayerId, number>>;
  /** Shared commodity base prices, independent of each player's researched fee. */
  marketPrices?: Record<'wood' | 'food' | 'stone', number>;
  rules: GameRules;
  seed: number;
  /**
   * The seed the match was dealt from, kept as it was before anything drew
   * on it. Nothing in the simulation reads it back: it is for streams that
   * must vary between matches without touching this one -- a villager's
   * face is rolled from it and her id in the view (`skins.ts`).
   */
  matchSeed: number;
  tick: number;
  nextId: number;
  width: number;
  height: number;
  entities: Entity[];
  projectiles: Projectile[];
  /** Per-tile DAT terrain id, row-major width x height. Fixed at generation. */
  terrain: number[];
  /** Generator land IDs retained for source-bound object placement and diagnostics. */
  landIds?: number[];
  /** Surveyed height levels on the same grid; generated maps are level zero. */
  elevation: number[];
  /** Opt-in army match (#374): the command seats this match occupies and
   * each seat's team, as neutral simulation data. Absent on every legacy
   * two-player game, so those snapshots and checksums are unchanged.
   * Allies share vision; teams stay fixed throughout the match. */
  armies?: ArmyMatch;
  /** Sparse per-seat maps (#382): only occupied seats have entries.
   * Use `playerFor` / `visibilityFor` / `seatValue` / `hasSeat` or iterate
   * `occupiedSeats(state)` rather than indexing blindly. */
  players: SeatMap<PlayerState>;
  visibility: SeatMap<PlayerVisibility>;
  winner?: PlayerId;
  /** Army conquest only; never overload a legacy player id with a team. */
  teamVictory?: TeamVictory;
}

/**
 * The simulation's state as the view, the HUD, the debug bridge and the
 * agents may hold it: readable to any depth, writable nowhere. `src/sim` is
 * authoritative and everything else reaches it through `applyCommand`; this
 * type makes that boundary a compile error instead of a discipline.
 */
export type DeepReadonly<T> =
  T extends (...args: never[]) => unknown ? T
    : T extends Uint8Array | Uint16Array | Uint32Array | Int32Array | Float32Array | Float64Array ? T
      : T extends (infer U)[] ? readonly DeepReadonly<U>[]
        : T extends object ? { readonly [K in keyof T]: DeepReadonly<T[K]> }
          : T;
export type ReadonlyGameState = DeepReadonly<GameState>;

export type Command =
  | { kind: 'attack-ground'; player: PlayerId; entityIds: number[]; target: Point }
  | { kind: 'attack-move'; player: PlayerId; entityIds: number[]; target: Point; queue?: boolean }
  | { kind: 'patrol'; player: PlayerId; entityIds: number[]; target: Point; queue?: boolean }
  | { kind: 'lock-gate'; player: PlayerId; buildingId: number; locked: boolean }
  | { kind: 'treason'; player: PlayerId; castleId: number }
  | { kind: 'exchange'; player: PlayerId; marketId: number; resource: 'wood' | 'food' | 'stone'; side: 'buy' | 'sell'; amount: 100 | 500 }
  /** Local testing cheat: 1000 of each resource, as AoE2's four resource cheat
   * codes give. Deliberately absent from the protocol schema, so shared-play
   * servers and agents refuse it. */
  | { kind: 'cheat-resources'; player: PlayerId }
  | { kind: 'tribute'; player: PlayerId; recipient: PlayerId; resource: ResourceKind; amount: number }
  | { kind: 'tribute'; player: PlayerId; to: PlayerId; resource: ResourceKind; amount: number }
  | { kind: 'tribute-batch'; player: PlayerId; recipient: PlayerId; amounts: Partial<Record<ResourceKind, number | 'all'>> }
  | { kind: 'order'; player: PlayerId; entityIds: number[]; target: Point; targetId?: number;
      /** Fall in behind what the unit is already doing instead of replacing
       * it: the reference's shift-click, which is how a player lays a route
       * or a sequence of jobs without waiting for each to finish. */
      queue?: boolean;
      /** Explicit ram-boarding intent: sole path that admits class-0 foot archers
       * to rams and forces boarding over repair on damaged rams. */
      boardRam?: true }
  | { kind: 'train'; player: PlayerId; buildingId: number; unit: UnitKind }
  | { kind: 'build'; player: PlayerId; builderIds: number[]; building: BuildingKind; target: Point;
      /** Which way a building longer than it is wide lies. Defaults to `x`. */
      orientation?: 'x' | 'y';
      /** Fall in behind what busy builders are already doing instead of
       * pulling them off an unfinished foundation or gather task (#406). */
      queue?: boolean }
  | { kind: 'rally'; player: PlayerId; buildingId: number; target: Point; targetId?: number }
  | { kind: 'stop'; player: PlayerId; entityIds: number[] }
  /** Start Auto Scout on owned scout-line units; cancelled immediately by stop or any manual order. */
  | { kind: 'auto-scout'; player: PlayerId; entityIds: number[] }
  | { kind: 'research'; player: PlayerId; buildingId: number; tech: string }
  /** Toggle player-wide farm re-sowing at an owned Mill or Inca Settlement (v13+ matches). */
  | { kind: 'reseed'; player: PlayerId; buildingId: number; enabled: boolean }
  /** Pre-pay and add 1..40 farms (default 1; Shift sends 5) to the player's reseed queue (#345). */
  | { kind: 'queue-reseed'; player: PlayerId; buildingId: number; count?: number }
  /** Subtract 1..40 pre-paid farms (default 1; Shift sends 5) from the player's reseed queue and refund them (#345). */
  | { kind: 'cancel-reseed'; player: PlayerId; buildingId: number; count?: number }
  /** Set a siege engine up to shoot, or pack it up to travel. */
  | { kind: 'pack'; player: PlayerId; entityIds: number[]; unpacked: boolean }
  /** Take the last unit off a building's queue and refund it. */
  | { kind: 'cancel-train'; player: PlayerId; buildingId: number; index?: number }
  /** Index 0 is active; omitted means last, as with cancel-train. */
  | { kind: 'cancel-research'; player: PlayerId; buildingId: number; index?: number }
  /** Everybody sheltering in this building comes out onto the ground round it, or one named passenger when `unitId` is set. */
  | { kind: 'ungarrison'; player: PlayerId; buildingId: number; target?: Point; unitId?: number }
  | { kind: 'town-bell'; player: PlayerId; buildingId: number; enabled: boolean }
  /**
   * Destroy your own things, as the reference's Delete does: a unit you no
   * longer want, or a building in the way. Completed buildings and units give
   * nothing back; cancelling an unfinished building foundation refunds
   * resources pro-rata for the unbuilt fraction (#446). Nothing belonging to
   * anybody else can be named.
   */
  | { kind: 'delete'; player: PlayerId; entityIds: number[] };
