import {
  BUILDING_RESTRICTION, DEFAULT_BUILDING_PREREQUISITES, DEFAULT_BULK_VOLLEY, GARRISON_CATEGORY, FALLBACK_RULES, LAND_RESTRICTION, TICK_SECONDS, TICKS_PER_SECOND,
  OPEN_WATER_TERRAINS, groundAllows, isAnimal, isBuilding, isUnit, restrictionOf, rowAdmitsWater,
  terrainAllows, NODE_OF_RESOURCE, isFishKind,
} from './data';
import type {
  AttackValue, BuildingRules, Cost, GameRules, NodeKind, TechEffect, TechKey, UnitRules, VillagerGatherTask,
} from './data';
import { MAPS, generateMap } from './mapgen';
import { isGateKind, isWallLineKind } from './buildings';
import { updateGates } from './gates';
import { elevationAt, elevationAllowsPlacement, elevationDamageMultiplier, levelStartingFootprint } from './elevation';
import {
  beginNavStep, buildNavGrid, distance, endNavStep, entityGrid, findPath, findPathWithinRange, halfExtent,
  invalidateNavStep, invalidateSolidPiles, isBlocked, migrateNavCachesOnCompaction, separateUnits, sharedEntityGrid,
  solidPileById, solidPilesFor, someSolidPileInBox, terrainLayer, tileOf, violatesSolidPile,
  type NavGrid, type SolidPile,
  hasSeparationObserver, motionObserverBoundaryActive, notifyMotionObserver, withMotionObserverErrors,
} from './nav';
import {
  clearSolidPath, isSolidNodeKind, moveSolidGatherer, solidContext, solidDropApproach, solidNodeOf, solidWorkLegal,
  solidWorkSlot, solidWorkStanding, type SolidContext, type SolidDropApproach, type SolidNodeKind,
} from './resource-edge';
import { random01, seedFrom } from './random';
import { activeRulesCacheEpoch, buildingLimitReached, buildingRulesFor, buildingRulesForEntity, combine, hitPointsAfterEffect, inheritConvertedUnit, playerAttributeFor, populationLimitFor, trainingAt, unitRulesFor, unitRulesForEntity, withRulesCache } from './rules';
import { validPopulationLimit } from './population';
import { completeWonder, updateWonderVictory, validWonderVictory } from './wonder';
import { entitiesWithGarrison, garrisonCount } from './garrison';
import { civilizationRules, rulesForPlayer } from './civilizations';
import { researchCostFor, researchSecondsFor, technologyFor, technologyRequirementsMet } from './technologies';
import { applyMarketCommand } from './market';
import { assetScore, resourceValue } from './score';
import { beginProjectileImpact, fireChargeOf, rechargeFireCharge, releaseFireCharge } from './fire-charge';
import { relicOrder, transferRelic, releaseRelics, updateRelicIncome } from './relics';
import { updateHealingAuras } from './auras';
import { canConvert, conversionPermissionError, conversionWindow, rechargeFaith, spendConversionFaith } from './monastery';
import { placeMapRelics } from './relic-placement';
import relicReference from './refdata/relic-placement.json';
import { applyTreason, livingKings, matchOver, placeRegicideStart } from './regicide';
import { createVisibility, getSpatialEntities, isEntityVisible, isTileVisible, lineOfSightOf, markResourceVisChanged, migrateSpatialEntityIndex, updateVisibility, type SpatialEntityIndex } from './visibility';
import { buildKnownNavGrid, canAutoScout, pickAutoScoutTarget, targetStillReveals } from './auto-scout';
export { canAutoScout } from './auto-scout';
import { FORMATION_GAP, computeFormationSlots, offsetFormationWaypoints, planGroupFormationSlots } from './formation';
export { FORMATION_GAP, computeFormationSlots } from './formation';
import type {
  AnimalKind, BuildingKind, Command, Entity, GameState, Order, PlayerId, Point, Projectile, ResourceKind,
  UnitKind, ReadonlyGameState, DeepReadonly, GameMode,
} from './types';
import { armySeat, assertSeatInvariant, hasSeat, hostileTarget, isOccupied, occupiedSeats, sameSide, seatRecords, seatValue, playerFor, visibilityFor } from './army-teams';


export type CommandResult = { ok: true } | { ok: false; reason: string };
const rejected = (reason: string): CommandResult => ({ ok: false, reason });

/** Diagnostic only: committed movement after terrain/obstacle rollback, with the actual budget. */
export interface LocomotionStep {
  entityId: number;
  from: Readonly<Point>;
  to: Readonly<Point>;
  budget: number;
  activity: Entity['activity'];
}
export type LocomotionObserver = (state: Readonly<GameState>, event: LocomotionStep) => void;
let locomotionObserver: LocomotionObserver | undefined;
/** Passive, synchronous, module-local instrumentation; never serialized. */
export function setLocomotionObserver(observer: LocomotionObserver | undefined): LocomotionObserver | undefined {
  const previous = locomotionObserver;
  locomotionObserver = observer;
  return previous;
}

/** Explicit lifecycle relocation; no endpoint-position inference is needed by diagnostics. */
export interface UnitTeleport {
  entityId: number;
  carrierId: number;
  from: Readonly<Point>;
  to: Readonly<Point>;
  reason: 'board' | 'unload' | 'wall-unload';
}
export type UnitTeleportObserver = (state: Readonly<GameState>, event: UnitTeleport) => void;
let unitTeleportObserver: UnitTeleportObserver | undefined;
export function setUnitTeleportObserver(observer: UnitTeleportObserver | undefined): UnitTeleportObserver | undefined {
  const previous = unitTeleportObserver;
  unitTeleportObserver = observer;
  return previous;
}

/** Buildings that offer farm reseeding (owner observation #321: native Inca Settlement
 * offers reseed like the Mill, enabling Inca auto-farm management). */
const RESEED_VENUES = ['mill', 'settlement'] as const;

/** Predicate for buildings offering farm reseeding. */
export function offersFarmReseed(kind: string, state: Pick<GameState, 'settlementReseedVersion'>): boolean {
  return (RESEED_VENUES as readonly string[]).includes(kind)
    && (kind === 'mill' || state.settlementReseedVersion === 1);
}

/** The flat army opening only needs the ordinary starting-entity path.
 * Do not expose the engine's partial-entity overrides to scenario callers. */
export function addStartingEntity(
  state: GameState, kind: Entity['kind'], owner: PlayerId, position: Point,
  base: { hp: number; radius: number; cost?: Cost },
): Entity {
  if (!isOccupied(state, owner)) throw new Error(`unknown player ${owner}`);
  return addEntity(state, kind, owner, position, base);
}

function addEntity(
  state: GameState, kind: Entity['kind'], owner: Entity['owner'], position: Point,
  base: { hp: number; radius: number; cost?: Cost }, extra: Partial<Omit<Entity, 'owner'>> = {},
): Entity {
  if (Object.hasOwn(extra, 'owner')) throw new Error('entity owner override is not allowed');
  if (owner !== 0) seatValue(state.players, owner);
  const entity: Entity = {
    id: state.nextId++, kind, owner, position: { ...position }, hp: base.hp,
    maxHp: base.hp, radius: base.radius, activity: 'idle', order: { kind: 'idle' },
    ...(state.scoreVersion && owner !== 0 && base.cost ? { scorePaidCost: resourceValue(base.cost) } : {}), ...extra,
  };
  state.entities.push(entity);
  return entity;
}

/** Gaia's node of this kind at this spot: the one constructor every tree, bush and mine goes through. */
export function addNode(state: GameState, node: NodeKind, position: Point): Entity {
  const rules = state.rules.nodes[node];
  return addEntity(state, 'resource', 0, position, { hp: 1, radius: rules.radius }, {
    resourceKind: rules.resource,
    amount: rules.amount,
    node,
  });
}

/** The centre of the containing tile; movement itself remains continuous. */
function snapToTileCentre(pos: Point): Point {
  return { x: Math.floor(pos.x) + 0.5, y: Math.floor(pos.y) + 0.5 };
}

/** Which node rules a resource entity plays by: its own kind, or the one its
 * resource implies on a board dealt before nodes were told apart. */
export function nodeOf(entity: Entity): NodeKind {
  return entity.node ?? NODE_OF_RESOURCE[entity.resourceKind ?? 'wood'];
}

/** A fish, shore or deep: what a boat may gather and a villager may cast for from the bank. */
export function isFishNode(entity: Entity): boolean {
  return entity.kind === 'resource' && isFishKind(entity.node);
}

/**
 * AoE2's "tiny", square. The game's own string table encodes each map size's
 * tile dimension in its key: `MAPSIZE_TINY` is 25120, `MAPSIZE_SMALL` 25144,
 * `MAPSIZE_NORMAL` 25200. Tiny is what two players get, and it is the smallest
 * board the original's opening resources are laid out for.
 */
export const MAP_TILES = 120;

/** Default town-center position. Baked maps scale the same quarter-map
 * placement to their own dimensions; the other player mirrors across x. */
const startFor = (width: number, height: number): Point => ({
  x: width / 4,
  y: height / 2,
});

function addAnimal(state: GameState, kind: AnimalKind, position: Point): Entity {
  const rules = state.rules.units[kind];
  return addEntity(state, kind, 0, position, rules, {
    resourceKind: 'food',
    amount: rules.foodAmount ?? 0,
  });
}

/** A point inside the map, clear of every footprint already placed. Border
 * tiles count: a forest-based map seals its rim with trees, and a one-tile
 * walkable ring around the wood would be a route the road is meant to be. */
function freeSpot(state: GameState, at: Point): boolean {
  // Load-time generation only: reserve the units already placed on this board.
  // Runtime spawns retain their original continuous/radius-only policy.
  return spawnFree(state, at, 0.5) && (!state.gridSpawnVersion || state.entities.every(entity =>
    entity.dead || !isUnit(entity.kind) || distance(at, entity.position) >= 0.5 + entity.radius));
}

/** A different seed cannot repair an invalid launch configuration. */
export class GameSetupError extends Error {}

export function createGame(
  seed = 42, rules: GameRules = FALLBACK_RULES,
  civilizations: { 1: string; 2: string } = { 1: rules.civilization.key, 2: rules.civilization.key },
  map = 'arabia', mode: GameMode = 'random-map', populationLimit?: number, wonderVictory?: boolean,
  // Replay callers must choose before generating, not delete a marker afterwards.
  mapgenVersion: 0 | 1 | 2 | 3 | 4 | 5 | undefined = undefined,
  gridSpawnVersion: 0 | 1 = 1,
): GameState {
  // Preserve callers explicitly selecting pre-v10 placement while omitting
  // the map policy: their historical generation ceiling was Islands(v2).
  // Ordinary new games use v5 (Arabia v5, Black Forest v5, Islands v2); replay callers select explicitly.
  const generation = mapgenVersion ?? (gridSpawnVersion === 0 ? 2 : 5);
  if (!validWonderVictory(wonderVictory)) throw new GameSetupError(`invalid Wonder victory setting ${wonderVictory}`);
  if (!validPopulationLimit(populationLimit)) throw new GameSetupError(`invalid population limit ${populationLimit}`);
  if (mode !== 'random-map' && mode !== 'regicide') throw new GameSetupError(`unknown game mode ${mode}`);
  // A civilisation label is not a ruleset; both players must resolve before
  // generating the map or spending any resources.
  for (const player of [1, 2] as const) {
    if (!civilizationRules(rules, civilizations[player])) {
      throw new GameSetupError(`civilisation ${civilizations[player]} is not loaded for player ${player}`);
    }
  }
  const descriptor = MAPS[map];
  if (!descriptor) throw new GameSetupError(`unknown map type ${map}`);
  const width = descriptor.baked?.width ?? MAP_TILES;
  const height = descriptor.baked?.height ?? MAP_TILES;
  const start = startFor(width, height);
  const detailedForest = map === 'black-forest' && generation >= 4;
  if (detailedForest) {
    // Black_Forest.rms185872 requests random_placement (SHA84c8adf…f7482);
    // the owned TC RMS guide's PLAYER_SETUP defines random player placement,
    // not a distribution. Our bounded two-player adapter samples legal
    // origins, protecting the source base_size14 and avoidance6, and rotates
    // the other start180° for exact fairness. This is not native RNG parity.
    const rng = { seed: seedFrom((seed || 1) ^ 0xbf57a47) };
    const base = descriptor.land!.baseSize;
    const right = Math.floor(width / 2) - Math.ceil(descriptor.land!.clearance / 2) - base;
    start.x = base + Math.floor(random01(rng) * (right - base + 1));
    start.y = base + Math.floor(random01(rng) * (height - 2 * base + 1));
  }
  if (map === 'arabia') {
    const radius = relicReference.arabia.startRadius;
    const rng = { seed: seedFrom((seed || 1) ^ 0x57a47) };
    start.x = Math.round(width * (0.5 - (radius.min + Math.floor(random01(rng) * (radius.max - radius.min + 1))) / 100));
  }
  const state: GameState = {
    scoreVersion: 1,
    researchQueueVersion: 1,
    packingVersion: 1,
    siphonsVersion: 1,
    trebuchetTargetingVersion: 1,
    herdClaimVersion: 1,
    settlementReseedVersion: 1,
    farmMotionVersion: 1,
    attackMotionVersion: 1,
    movingSeparationVersion: 2,
    boardingSeparationVersion: 1,
    meleeSpacingVersion: 1,
    orderQueueVersion: 1,
    buildingPrereqVersion: 1,
    controlFeelVersion: 1,
    // v21: villagers stand off from every solid gold/stone/berries/tree node
    // and prioritize the inner working rim before outer overflow (#413, #381, #427).
    solidResourceVersion: 3,
    ...(gridSpawnVersion ? { gridSpawnVersion: 1 as const } : {}),
    ...(map === 'arabia' && generation >= 5 ? { mapgenVersion: 5 as const }
      : map === 'arabia' && generation >= 1 ? { mapgenVersion: 1 as const }
      : map === 'islands' && generation >= 2 ? { mapgenVersion: 2 as const }
      : map === 'black-forest' && generation >= 5 ? { mapgenVersion: 5 as const }
      : map === 'black-forest' && generation >= 4 ? { mapgenVersion: 4 as const }
      : map === 'black-forest' && generation >= 3 ? { mapgenVersion: 3 as const } : {}),
    ...(wonderVictory ? { wonderVictory: true } : {}),
    ...(populationLimit !== undefined ? { populationLimit } : {}),
    ...(mode === 'regicide' ? { mode } : {}),
    rules, seed: seedFrom(seed || 1), matchSeed: seedFrom(seed || 1), tick: 0, nextId: 1, width, height,
    entities: [], projectiles: [], terrain: [], elevation: [],
    // Exactly seats 1 and 2, in this order: legacy snapshots and checksums
    // stay byte-identical, and seats 3..5 stay absent until an army match
    // explicitly occupies them (#374).
    players: seatRecords([1, 2], player => ({
      id: player, civilization: civilizations[player],
      ...civilizationRules(rules, civilizations[player])!.startingResources,
      age: 0, researched: [], population: 0, populationCap: 0,
    })),
    visibility: undefined as never,
  };
  state.visibility = createVisibility(state);
  const mirror = (point: Point): Point => ({
    x: state.width - point.x, y: detailedForest ? state.height - point.y : point.y,
  });

  for (const player of [1, 2] as PlayerId[]) {
    const rules = rulesForPlayer(state, player);
    const at = (point: Point) => player === 1 ? point : mirror(point);
    addEntity(state, 'town-center', player, at(start), rules.buildings['town-center']);
    for (const dy of [-1, 0, 1]) {
      if (mode === 'regicide' && map !== 'islands') continue;
      const villagerPos = { x: start.x + 2.8, y: start.y + dy };
      const pos = state.gridSpawnVersion ? snapToTileCentre(villagerPos) : villagerPos;
      addEntity(state, 'villager', player, at(pos), rules.units.villager);
    }
    // `create_object SCOUT`, one per player at 7-9 tiles. On a board this size
    // it is not a luxury: a town center sees eight tiles and the nearest food
    // the script places is ten away, so without something to ride out and look
    // there is nothing known to gather from and the game never starts.
    const requestedScout = rules.civilization.startingScout;
    const scoutKind = requestedScout && isUnit(requestedScout) && Object.hasOwn(rules.units, requestedScout)
      ? requestedScout : 'scout-cavalry';
    const scoutPos = { x: start.x + 8, y: start.y };
    const pos = state.gridSpawnVersion ? snapToTileCentre(scoutPos) : scoutPos;
    addEntity(state, scoutKind, player, at(pos), rules.units[scoutKind]);
  }
  // Real-world map landmarks are surveyed points in the baked descriptor,
  // represented with existing owned art. Place them before terrain objects so
  // a forest tile cannot grow a tree through Windsor Castle or the Copper Horse.
  for (const landmark of descriptor.baked?.landmarks ?? []) {
    if (isBuilding(landmark.kind)) {
      addEntity(state, landmark.kind, 0, { x: landmark.x, y: landmark.y }, rules.buildings[landmark.kind]);
    } else if (isUnit(landmark.kind)) {
      const at = { x: landmark.x, y: landmark.y };
      addEntity(state, landmark.kind, 0, state.gridSpawnVersion ? snapToTileCentre(at) : at, rules.units[landmark.kind]);
    }
  }
  const { terrain, elevation, landIds } = generateMap(
    {
      rng: state, width: state.width, height: state.height,
      mapgenVersion: state.mapgenVersion,
      nodes: rules.nodes,
      beforeObjects: mode === 'regicide' ? layers => {
        Object.assign(state, layers);
        placeRegicideStart(state, map, {
          free: at => freeSpot(state, state.gridSpawnVersion ? snapToTileCentre(at) : at),
          castleLegal: (at, owner) => placementLegal(state, 'castle', at, 'x', owner).ok
            && state.entities.every(e => !isUnit(e.kind) || !footprintsOverlap(at,
              buildingFootprint(state, 'castle', 'x', owner), e.position, halfExtent(e))),
          add: (kind, owner, at) => {
            const pos = kind === 'castle' || !state.gridSpawnVersion ? at : snapToTileCentre(at);
            return addEntity(state, kind, owner, pos,
              kind === 'castle' ? buildingRulesFor(state, owner, kind) : unitRulesFor(state, owner, kind));
          },
        });
      } : undefined,
      free: at => freeSpot(state, at),
      place: (kind, at) => {
        if (kind === 'sheep' || kind === 'deer' || kind === 'boar') addAnimal(state, kind, at);
        else addNode(state, kind as NodeKind, at);
      },
    },
    descriptor, [start, mirror(start)], mirror,
  );
  state.terrain = terrain;
  state.landIds = landIds;
  state.elevation = elevation;
  placeMapRelics(state, map, landIds);
  for (const home of state.entities) {
    if (home.kind === 'town-center' && home.owner !== 0) {
      levelStartingFootprint(state, home.position, buildingFootprint(state, home.kind, 'x', home.owner));
    }
  }

  activateAutomaticTechnologies(state);
  recalculatePopulation(state);
  updateVisibility(state);
  assertSeatInvariant(state, true);
  return state;
}

export const gameTimeSeconds = (state: GameState): number => state.tick * TICK_SECONDS;

export function recalculatePopulation(state: GameState): void {
  const seats = occupiedSeats(state);
  const population = seatRecords(seats, () => 0);
  const housingByOwner = seatRecords(seats, () => 0);
  const count = (entities: readonly Entity[]) => {
    for (let i = 0, len = entities.length; i < len; i++) {
      const e = entities[i];
      if (e.dead) continue;
      if (e.owner !== 0 && isUnit(e.kind)) population[e.owner] = seatValue(population, e.owner) + unitRulesForEntity(state, e).popCost;
      // Nested passengers remain people, including an immune King whose
      // owner differs from its captured carrier's owner.
      if (e.garrison?.length) count(e.garrison);
    }
  };
  count(nonResourcesOf(state));
  const blds = buildingsOf(state);
  for (let i = 0, len = blds.length; i < len; i++) {
    const e = blds[i];
    if (!e.dead && e.owner !== 0 && e.buildProgress === undefined && isBuilding(e.kind)) {
      housingByOwner[e.owner] = seatValue(housingByOwner, e.owner) + buildingRulesForEntity(state, e).popSupport;
    }
  }
  for (const player of seats) {
    const rules = rulesForPlayer(state, player);
    playerFor(state, player).population = seatValue(population, player);
    const housing = rules.startingPopulationCap + (playerFor(state, player).retainedHousing ?? 0) + seatValue(housingByOwner, player);
    playerFor(state, player).populationCap = Math.min(housing, populationLimitFor(state, player));
  }
}

/** The first resource a price cannot be met in, in the reference's own order. */
export function shortfall(state: GameState, player: PlayerId, cost: Cost): ResourceKind | undefined {
  const p = seatValue(state.players, player);
  for (const resource of ['food', 'wood', 'stone', 'gold'] as ResourceKind[]) {
    if (p[resource] < cost[resource]) return resource;
  }
  return undefined;
}

function spendCost(state: GameState, player: PlayerId, cost: Cost): CommandResult {
  const p = playerFor(state, player);
  // Named, as the reference names it: "Not enough wood." (issue #70).
  const short = shortfall(state, player, cost);
  if (short) return rejected(`not enough ${short}`);
  p.food -= cost.food;
  p.wood -= cost.wood;
  p.gold -= cost.gold;
  p.stone -= cost.stone;
  return { ok: true };
}

function spend(state: GameState, player: PlayerId, kind: UnitKind | BuildingKind): CommandResult {
  return spendCost(state, player, isUnit(kind)
    ? unitRulesFor(state, player, kind).cost : buildingRulesFor(state, player, kind).cost);
}

/**
 * Pro-rata resource refund when a player cancels/deletes an incomplete
 * building foundation (#446). Matches AoE2:DE:
 * - Only unfinished buildings (`buildProgress !== undefined && buildProgress < 1`)
 *   refund resources; completed buildings (`buildProgress === undefined`) and
 *   units refund nothing.
 * - Refunds the unbuilt fraction `clamp(1 - buildProgress, 0, 1)` of the
 *   building's effective discounted cost (`buildingRulesForEntity`), floored
 *   to whole resources with a `+1e-9` IEEE-754 guard and capped at the cost
 *   so cancellation can never create resources.
 */
export function constructionCancelRefund(
  state: ReadonlyGameState,
  entity: DeepReadonly<Entity>,
): Cost | undefined {
  if (entity.owner === 0 || entity.dead || !isBuilding(entity.kind)
    || entity.buildProgress === undefined || !Number.isFinite(entity.buildProgress)) {
    return undefined;
  }
  const remaining = Math.max(0, Math.min(1, 1 - entity.buildProgress));
  if (remaining <= 0) return undefined;
  const cost = buildingRulesForEntity(state, entity).cost;
  const part = (amount: number): number =>
    amount <= 0 ? 0 : Math.min(amount, Math.floor(amount * remaining + 1e-9));
  return {
    food: part(cost.food),
    wood: part(cost.wood),
    gold: part(cost.gold),
    stone: part(cost.stone),
  };
}

/**
 * Does this player's civilisation have the thing at all? An AoE2 civilisation
 * is mostly defined by what it withholds -- the Britons get no Thumb Ring, no
 * Paladin, no Hussar -- and the depot's own tech tree marks each of those
 * nodes `NotAvailable`. Anything the imported content has no DAT id for is
 * allowed: the question cannot be asked of it.
 */
export function civHas(
  state: GameState, player: PlayerId,
  table: 'technologies' | 'units' | 'buildings', datId: number | undefined,
): boolean {
  if (!hasSeat(state.players, player)) return false;
  const civilization = civilizationRules(state.rules, playerFor(state, player).civilization)?.civilization;
  if (!civilization) return false;
  if (datId === undefined) return true;
  return !civilization.unavailable[table].includes(datId);
}

const civNameOf = (state: GameState, player: PlayerId): string =>
  rulesForPlayer(state, player).civilization.name;

/**
 * Has this player upgraded past this unit? AoE2 does not let a barracks keep
 * offering the militia once the man-at-arms exists -- the upgrade replaces the
 * unit rather than adding a second one beside it.
 */
export function upgradedAway(state: GameState, player: PlayerId, kind: string): boolean {
  for (const key of seatValue(state.players, player).researched) {
    for (const upgrade of technologyFor(rulesForPlayer(state, player), key)?.upgrades ?? []) {
      if (upgrade.from === kind) return true;
    }
  }
  return false;
}

/**
 * ...and the other side of it: a unit that only exists as the far end of an
 * upgrade cannot be trained until that upgrade is researched. The DAT gives
 * the man-at-arms no enabling technology of its own -- being upgraded into is
 * how it becomes available -- so without this it would sit in the Dark Age
 * barracks beside the militia it is supposed to replace.
 */
export function notYetUpgradedInto(state: GameState, player: PlayerId, kind: string): boolean {
  let isUpgradeTarget = false;
  for (const [key, tech] of Object.entries(rulesForPlayer(state, player).technologies)) {
    for (const upgrade of tech.upgrades ?? []) {
      if (upgrade.to !== kind) continue;
      isUpgradeTarget = true;
      if (playerFor(state, player).researched.includes(key)) return false;
    }
  }
  return isUpgradeTarget;
}

// unitRulesFor and buildingRulesFor live in rules.ts (visibility needs them
// too); re-exported here because every consumer of the sim imports them from
// the game module.
export { buildingRulesFor, playerAttributeFor, unitRulesFor, unitRulesForEntity } from './rules';
export { rulesForPlayer } from './civilizations';

/**
 * How much food a farm this player builds now holds. The DAT keeps it as a
 * player attribute (resource 36, 175 to begin with) rather than on the farm,
 * which is exactly why the mill's technologies can change it: Horse Collar
 * adds 75 and Heavy Plow another 125, and neither touches a unit this game
 * models. A farm already in the ground keeps what is left in it, as in AoE2 --
 * the research pays off on the next one sown.
 */
export function farmFoodAmountFor(state: GameState, owner: Entity['owner']): number | undefined {
  const amount = playerAttributeFor(state, owner, 'farmFoodAmount');
  return amount === undefined ? undefined : Math.round(amount);
}

/**
 * How long a farmer keeps working at a remembered fallow re-sow it cannot yet
 * complete -- walking back to the plot and standing over it while the wood is
 * short, or pacing at ground it can no longer reach -- before it hands the
 * plot back to the player and goes back to the ordinary search (#410). Twenty
 * seconds of ticks, counted per failed attempt; the normal sowing never
 * counts, because it succeeds on the first try, and a passing unit can
 * neither trigger nor prolong the wait (`placementLegal` ignores units).
 */
const FALLOW_RESEED_PATIENCE_TICKS = 20 * TICKS_PER_SECOND;

/**
 * Sow a fallow farm again where it stood. Returns the new foundation, or
 * nothing when the player has not asked for it, cannot pay, or the ground is
 * no longer free -- each of which leaves the villager to the ordinary rule for
 * what to work next. Only the plot's position matters: the caller may name a
 * remembered plot (#410) as well as the spent farm's own corpse.
 */
/** Maximum number of pre-paid farms a player can hold in the Mill/Settlement reseed queue (#345). */
export const FARM_RESEED_QUEUE_LIMIT = 40;

/** Whether a player wants depleted farms replanted (either pre-paid in `reseedQueue` or via `autoReseedFarms`). */
export function wantsFarmReseed(player: { readonly autoReseedFarms?: boolean; readonly reseedQueue?: number }): boolean {
  return Boolean(player.autoReseedFarms) || (player.reseedQueue ?? 0) > 0;
}

function reseedFarm(state: GameState, builder: Entity, plot: Point): Entity | undefined {
  const owner = builder.owner;
  if (owner === 0) return undefined;
  const player = playerFor(state, owner as PlayerId);
  if (!wantsFarmReseed(player)) return undefined;
  const at = { ...plot };
  if (!Number.isFinite(at.x) || !Number.isFinite(at.y)) return undefined;
  if (!placementLegal(state, 'farm', at, 'x', owner).ok) return undefined;
  if ((player.reseedQueue ?? 0) > 0) {
    const next = (player.reseedQueue ?? 0) - 1;
    if (next > 0) player.reseedQueue = next;
    else delete player.reseedQueue;
  } else if (!spend(state, owner as PlayerId, 'farm').ok) {
    return undefined;
  }
  const rules = buildingRulesFor(state, owner, 'farm');
  clearFelledTreesUnderFootprint(state, at, buildingFootprint(state, 'farm', 'x', owner));
  const site = addEntity(state, 'farm', owner, at, rules, { hp: 1, buildProgress: 0 });
  site.maxHp = rules.hp;
  return site;
}

/**
 * How fast this player gathers a resource, and how much a villager carries.
 * The DAT puts both on the villager's task variants -- the gold miner is its
 * own unit -- so Gold Shaft Mining is a work-rate change to `villager-goldminer`
 * and Wheelbarrow a carry-capacity change to every one of them.
 */
const GATHER_TASK: Record<ResourceKind, VillagerGatherTask> = {
  food: 'forager', wood: 'lumberjack', gold: 'goldminer', stone: 'stonemason',
};

const VILLAGER_TASK_UNIT: Record<VillagerGatherTask, string> = {
  forager: 'villager-forager',
  lumberjack: 'villager-lumberjack',
  goldminer: 'villager-goldminer',
  stonemason: 'villager-stonemason',
  farmer: 'villager-farmer',
  fisher: 'villager-fisher',
  hunter: 'villager-hunter',
  shepherd: 'villager-shepherd',
};
const VILLAGER_TASK_IDX: Record<VillagerGatherTask, number> = {
  forager: 0,
  lumberjack: 1,
  goldminer: 2,
  stonemason: 3,
  farmer: 4,
  fisher: 5,
  hunter: 6,
  shepherd: 7,
};
let stepVillagerCacheValid = false;
const stepVillagerCarry = new Float64Array(48);
const stepVillagerRate = new Float64Array(48);

function invalidateVillagerGatherCache(): void {
  stepVillagerCacheValid = false;
}

export function carryCapacityFor(state: GameState, owner: Entity['owner'], task: VillagerGatherTask = 'forager'): number {
  if (activeTickState === state && owner >= 0 && owner <= 5) {
    if (!stepVillagerCacheValid) {
      stepVillagerCarry.fill(-1);
      stepVillagerRate.fill(-1);
      stepVillagerCacheValid = true;
    }
    const slot = (owner << 3) | VILLAGER_TASK_IDX[task];
    const cached = stepVillagerCarry[slot];
    if (cached >= 0) return cached;
    const val = researchedAttribute(state, owner, VILLAGER_TASK_UNIT[task], 'carryCapacity', rulesForPlayer(state, owner).villagerGather[task].capacity);
    if (val >= 0) stepVillagerCarry[slot] = val;
    return val;
  }
  return researchedAttribute(state, owner, VILLAGER_TASK_UNIT[task], 'carryCapacity', rulesForPlayer(state, owner).villagerGather[task].capacity);
}

interface CachedResearchedAttr {
  epoch: number;
  source: object;
  len: number;
  last: string;
  keys: string[];
  techRefs: (ReturnType<typeof technologyFor>)[];
  effectCount: number;
  effectAmountSum: number;
  carryValues: Map<string, { base: number; value: number }>;
  rateValues: Map<string, { base: number; value: number }>;
  values: Map<string, number>;
}
const researchedAttrCache = new WeakMap<readonly string[], CachedResearchedAttr>();

function researchedTechSignatureFromRefs(techRefs: readonly (ReturnType<typeof technologyFor>)[]): { effectCount: number; effectAmountSum: number } {
  let effectCount = 0;
  let effectAmountSum = 0;
  for (let i = 0, len = techRefs.length; i < len; i++) {
    const effects = techRefs[i]?.effects;
    if (!effects) continue;
    effectCount += effects.length;
    for (let j = 0, eLen = effects.length; j < eLen; j++) {
      const amt = effects[j].amount;
      if (Number.isFinite(amt)) effectAmountSum += amt;
    }
  }
  return { effectCount, effectAmountSum };
}

/** A technology's running change to one attribute of one unit key. */
function researchedAttribute(
  state: GameState, owner: Entity['owner'], unit: string, attribute: string, base: number,
): number {
  if (owner === 0) return base;
  const researched = playerFor(state, owner as PlayerId).researched;
  const rLen = researched.length;
  if (!rLen) return base;
  const source = rulesForPlayer(state, owner);
  const epoch = activeRulesCacheEpoch();
  const last = researched[rLen - 1] ?? '';
  let cache = researchedAttrCache.get(researched);
  if (cache && cache.source === source && cache.len === rLen && cache.last === last) {
    if (epoch <= 0 || cache.epoch !== epoch) {
      let keysMatch = true;
      for (let i = 0; i < rLen; i++) {
        if (cache.keys[i] !== researched[i]) { keysMatch = false; break; }
      }
      if (keysMatch) {
        const sig = researchedTechSignatureFromRefs(cache.techRefs);
        if (sig.effectCount === cache.effectCount && sig.effectAmountSum === cache.effectAmountSum) {
          cache.epoch = epoch;
        } else {
          cache = undefined;
        }
      } else {
        cache = undefined;
      }
    }
  } else {
    cache = undefined;
  }
  if (!cache) {
    const techRefs = new Array<ReturnType<typeof technologyFor>>(rLen);
    for (let i = 0; i < rLen; i++) techRefs[i] = technologyFor(source, researched[i]);
    const sig = researchedTechSignatureFromRefs(techRefs);
    cache = {
      epoch,
      source,
      len: rLen,
      last,
      keys: researched.slice(),
      techRefs,
      effectCount: sig.effectCount,
      effectAmountSum: sig.effectAmountSum,
      carryValues: new Map(),
      rateValues: new Map(),
      values: new Map(),
    };
    researchedAttrCache.set(researched, cache);
  }
  if (attribute === 'carryCapacity') {
    const hit = cache.carryValues.get(unit);
    if (hit !== undefined && hit.base === base) return hit.value;
  } else if (attribute === 'workRate') {
    const hit = cache.rateValues.get(unit);
    if (hit !== undefined && hit.base === base) return hit.value;
  } else {
    const hit = cache.values.get(`${unit}\0${attribute}\0${base}`);
    if (hit !== undefined) return hit;
  }
  let value = base;
  const techRefs = cache.techRefs;
  for (let i = 0; i < rLen; i++) {
    const key = researched[i];
    if (researched.indexOf(key) !== i) continue;
    const effects = techRefs[i]?.effects;
    if (!effects) continue;
    for (let j = 0, eLen = effects.length; j < eLen; j++) {
      const effect = effects[j];
      if (effect.attribute !== attribute || effect.unit !== unit) continue;
      value = combine(effect.operation, value, effect.amount);
    }
  }
  if (attribute === 'carryCapacity') {
    cache.carryValues.set(unit, { base, value });
  } else if (attribute === 'workRate') {
    cache.rateValues.set(unit, { base, value });
  } else {
    cache.values.set(`${unit}\0${attribute}\0${base}`, value);
  }
  return value;
}

/** Task identity is about the food source, not the shared food stockpile. */
function villagerTaskOn(state: GameState, node: Entity): VillagerGatherTask {
  if (node.kind === 'farm') return 'farmer';
  if (node.kind === 'resource') return isFishNode(node) ? 'fisher' : GATHER_TASK[node.resourceKind ?? 'food'];
  const ownerRules = rulesForPlayer(state, node.owner);
  if (isAnimal(node.kind, ownerRules)) return ownerRules.units[node.kind].herdRange !== undefined ? 'shepherd' : 'hunter';
  return GATHER_TASK[node.resourceKind ?? 'food'];
}

/** The task's capacity, including its own technology effects. The load keeps
 * its task when a depleted target disappears during the walk to a drop site. */
export function holdOf(state: GameState, entity: Entity, node?: Entity): number {
  const own = rulesForPlayer(state, entity.owner).units[entity.kind as UnitKind]?.gather;
  if (!own) {
    const targetId = entity.order.kind === 'gather' ? entity.order.targetId : undefined;
    const target = node ?? (targetId !== undefined ? findEntity(state, targetId) : undefined);
    const task = target ? villagerTaskOn(state, target) : entity.carrying?.task ?? 'forager';
    return carryCapacityFor(state, entity.owner, task);
  }
  return researchedAttribute(state, entity.owner, entity.kind, 'carryCapacity', own.capacity);
}

/**
 * How fast this gatherer works this node. A fishing ship is its own DAT
 * gatherer: its work rate times the task factor for the node's class (a deep
 * fish 1.75, a shore fish 1.0), under its own technologies. A villager on a
 * fish is the fisherman task unit; farms, game and herdables have distinct
 * task variants too, with distinct rates and technology effects.
 */
export function rateOn(state: GameState, entity: Entity, node: Entity, precomputedTask?: VillagerGatherTask): number {
  const own = rulesForPlayer(state, entity.owner).units[entity.kind as UnitKind]?.gather;
  if (own) {
    const rules = node.kind === 'resource' ? state.rules.nodes[nodeOf(node)] : undefined;
    const factor = node.kind === 'fish-trap' ? own.trapFactor ?? 1
      : rules?.datClass !== undefined ? own.classFactors[String(rules.datClass)] ?? 1 : 1;
    return researchedAttribute(state, entity.owner, entity.kind, 'workRate', own.ratePerSecond) * factor;
  }
  const task = precomputedTask ?? villagerTaskOn(state, node);
  if (activeTickState === state && entity.owner >= 0 && entity.owner <= 5) {
    if (!stepVillagerCacheValid) {
      stepVillagerCarry.fill(-1);
      stepVillagerRate.fill(-1);
      stepVillagerCacheValid = true;
    }
    const slot = (entity.owner << 3) | VILLAGER_TASK_IDX[task];
    const cached = stepVillagerRate[slot];
    if (cached >= 0) return cached;
    const val = researchedAttribute(state, entity.owner, VILLAGER_TASK_UNIT[task], 'workRate', rulesForPlayer(state, entity.owner).villagerGather[task].ratePerSecond);
    if (val >= 0) stepVillagerRate[slot] = val;
    return val;
  }
  return researchedAttribute(state, entity.owner, VILLAGER_TASK_UNIT[task], 'workRate', rulesForPlayer(state, entity.owner).villagerGather[task].ratePerSecond);
}

/** A completed building that shoots, so it can be given a target. */
function canShoot(state: GameState, entity: Entity): boolean {
  return isBuilding(entity.kind) && entity.buildProgress === undefined
    && (entity.convertedBuildingRules ?? rulesForPlayer(state, entity.owner).buildings[entity.kind]).attack !== undefined;
}

/** Axis-aligned square-footprint overlap for placement legality. */
function footprintsOverlap(
  a: Point, aHalf: { x: number; y: number }, b: Point, bHalf: { x: number; y: number },
): boolean {
  return Math.abs(a.x - b.x) < aHalf.x + bHalf.x && Math.abs(a.y - b.y) < aHalf.y + bHalf.y;
}

/**
 * The half-extents a building would occupy. Everything is square except a
 * gate, which is two tiles by one and lies whichever way it was placed.
 */
export function buildingFootprint(
  state: GameState, building: BuildingKind, orientation: 'x' | 'y' = 'x', owner: Entity['owner'] = 0,
): { x: number; y: number } {
  const rules = buildingRulesFor(state, owner, building);
  const half = rules.footprint ?? { x: rules.radius, y: rules.radius };
  return orientation === 'y' ? { x: half.y, y: half.x } : { ...half };
}

/**
 * Whether `entity` is a felled tree lying on the ground — cut below its full
 * starting wood (`state.rules.nodes.tree.amount`) and not yet removed. Matches
 * `treeIsFelled` in `src/view/sprites.ts`: AoE2 allows building foundations to
 * be placed over felled trees, immediately clearing them without granting the
 * remaining wood (#452).
 */
export function isFelledTree(
  state: ReadonlyGameState,
  entity: Readonly<Pick<Entity, 'kind' | 'resourceKind' | 'amount' | 'dead'>>,
): boolean {
  return !entity.dead
    && entity.kind === 'resource'
    && entity.resourceKind === 'wood'
    && (entity.amount ?? 0) < state.rules.nodes.tree.amount;
}

const spatialMaxResHalfCache = new WeakMap<SpatialEntityIndex, number>();

function spatialMaxResHalf(spatial: SpatialEntityIndex): number {
  let maxResHalf = spatialMaxResHalfCache.get(spatial);
  if (maxResHalf === undefined) {
    maxResHalf = 0.5;
    const resRefs = spatial.resRefs;
    for (let k = 0, len = resRefs.length; k < len; k++) {
      const e = resRefs[k];
      const fp = e.footprint;
      const h = fp ? Math.max(fp.x, fp.y) : e.radius;
      if (h > maxResHalf) maxResHalf = h;
    }
    spatialMaxResHalfCache.set(spatial, maxResHalf);
  }
  return maxResHalf;
}

/**
 * Immediately clear any felled trees (or lingering tree stumps) overlapped by a
 * newly placed building foundation (#452). Standing uncut trees are never
 * touched (and were already rejected by `placementLegal`), and clearing yields
 * no free wood. Setting `decayTicks = 0` after `kill` removes the cleared tree
 * visually immediately and sweeps it on the next simulation tick.
 */
function clearFelledTreesUnderFootprint(state: GameState, target: Point, half: { x: number; y: number }): void {
  const treeFullAmount = state.rules.nodes.tree.amount;
  const clearIfFelledTree = (entity: Entity): void => {
    if (entity.kind !== 'resource' || entity.resourceKind !== 'wood') return;
    if (!entity.dead && (entity.amount ?? 0) >= treeFullAmount) return;
    if (!footprintsOverlap(target, half, entity.position, halfExtent(entity))) return;
    if (!entity.dead) {
      entity.amount = 0;
      kill(state, entity);
    } else {
      entity.amount = 0;
    }
    entity.decayTicks = 0;
    markResourceDirty(state, entity);
  };
  if (state.entities.length > 128 && state.width > 0 && state.height > 0) {
    const spatial = getSpatialEntities(state);
    const maxResHalf = spatialMaxResHalf(spatial);
    const { nonResRefs, tileHead, resNext, resRefs } = spatial;
    for (let m = 0, mLen = nonResRefs.length; m < mLen; m++) {
      clearIfFelledTree(nonResRefs[m]);
    }
    const padX = half.x + maxResHalf + 1;
    const padY = half.y + maxResHalf + 1;
    const x0 = Math.max(0, Math.floor(target.x - padX));
    const x1 = Math.min(state.width - 1, Math.ceil(target.x + padX));
    const y0 = Math.max(0, Math.floor(target.y - padY));
    const y1 = Math.min(state.height - 1, Math.ceil(target.y + padY));
    const w = state.width;
    for (let y = y0; y <= y1; y++) {
      const row = y * w;
      for (let x = x0; x <= x1; x++) {
        for (let k = tileHead[row + x]; k !== -1; k = resNext[k]) {
          clearIfFelledTree(resRefs[k]);
        }
      }
    }
    return;
  }
  for (let i = 0, len = state.entities.length; i < len; i++) {
    clearIfFelledTree(state.entities[i]);
  }
}

export function placementLegal(
  state: GameState, building: BuildingKind, target: Point, orientation: 'x' | 'y' = 'x', owner: Entity['owner'] = 0,
): CommandResult {
  const half = buildingFootprint(state, building, orientation, owner);
  const rules = rulesForPlayer(state, owner);
  if (target.x - half.x < 0 || target.x + half.x > state.width
    || target.y - half.y < 0 || target.y + half.y > state.height) {
    return rejected('placement is outside the map');
  }
  // The ground under every tile of the footprint has to take the building:
  // the DAT's restriction row for it (4 for a house, 10 for a wall), which
  // is what keeps a house out of a pond and would put a dock on the shore.
  if (state.terrain.length === state.width * state.height) {
    const row = rules.buildings[building].terrainRestriction ?? BUILDING_RESTRICTION;
    const minX = Math.max(0, Math.floor(target.x - half.x + 1e-6));
    const maxX = Math.min(state.width - 1, Math.ceil(target.x + half.x - 1e-6) - 1);
    const minY = Math.max(0, Math.floor(target.y - half.y + 1e-6));
    const maxY = Math.min(state.height - 1, Math.ceil(target.y + half.y - 1e-6) - 1);
    let wet = 0;
    let dry = 0;
    for (let y = minY; y <= maxY; y++) {
      for (let x = minX; x <= maxX; x++) {
        const terrain = state.terrain[y * state.width + x];
        if (!terrainAllows(rules, row, terrain)) {
          return rejected('placement is on ground that cannot take it');
        }
        if (OPEN_WATER_TERRAINS.has(terrain)) wet++;
        else dry++;
      }
    }
    // A building whose row admits the sea -- the dock's row 6 takes water
    // and beach -- is a shore building: it has to reach the water and to
    // touch the land, which is the engine's own placement rule for it and
    // what a table of terrains alone cannot say.
    const admitsWater = rowAdmitsWater(rules, row);
    if (admitsWater && wet === 0) return rejected('placement does not reach the water');
    if (building === 'fish-trap' && dry > 0) return rejected('fish traps must be on water');
    if (admitsWater && dry === 0 && building !== 'fish-trap') return rejected('placement does not touch the shore');
  }
  const hillMode = rules.buildings[building].hillMode ?? FALLBACK_RULES.buildings[building].hillMode ?? 0;
  if (!elevationAllowsPlacement(state, target, half, hillMode)) {
    return rejected('placement is on unsuitable elevation');
  }
  // Units are ignored: real AoE nudges them off foundations (recorded approximation).
  // Use the spatial resource index on large maps so build commands don't scan
  // 20,000+ trees, while preserving exact earliest-index overlap error reporting.
  if (state.entities.length > 128 && state.width > 0 && state.height > 0) {
    const spatial = getSpatialEntities(state);
    const maxResHalf = spatialMaxResHalf(spatial);
    let bestIdx = Infinity;
    let bestEntity: Entity | undefined;
    const { nonResRefs, nonResIndices, tileHead, resNext, resRefs, resIndices } = spatial;
    for (let m = 0, mLen = nonResRefs.length; m < mLen; m++) {
      const entity = nonResRefs[m];
      if (entity.dead || isFelledTree(state, entity)) continue;
      if (!isBuilding(entity.kind) && entity.kind !== 'resource') continue;
      if (footprintsOverlap(target, half, entity.position, halfExtent(entity))) {
        bestIdx = nonResIndices[m];
        bestEntity = entity;
        break;
      }
    }
    const padX = half.x + maxResHalf + 1;
    const padY = half.y + maxResHalf + 1;
    const x0 = Math.max(0, Math.floor(target.x - padX));
    const x1 = Math.min(state.width - 1, Math.ceil(target.x + padX));
    const y0 = Math.max(0, Math.floor(target.y - padY));
    const y1 = Math.min(state.height - 1, Math.ceil(target.y + padY));
    const w = state.width;
    for (let y = y0; y <= y1; y++) {
      const row = y * w;
      for (let x = x0; x <= x1; x++) {
        for (let k = tileHead[row + x]; k !== -1; k = resNext[k]) {
          const idx = resIndices[k];
          if (idx >= bestIdx) continue;
          const entity = resRefs[k];
          if (entity.dead || isFelledTree(state, entity)) continue;
          if (footprintsOverlap(target, half, entity.position, halfExtent(entity))) {
            bestIdx = idx;
            bestEntity = entity;
          }
        }
      }
    }
    if (bestEntity) return rejected(`placement overlaps ${bestEntity.kind} ${bestEntity.id}`);
    return { ok: true };
  }
  for (const entity of state.entities) {
    if (entity.dead || isFelledTree(state, entity)) continue;
    if (!isBuilding(entity.kind) && entity.kind !== 'resource') continue;
    if (footprintsOverlap(target, half, entity.position, halfExtent(entity))) {
      return rejected(`placement overlaps ${entity.kind} ${entity.id}`);
    }
  }
  return { ok: true };
}

/** Resource nodes, and the owner's finished farms, can be gathered from. */
/**
 * A corpse that is still worth something. AoE2 lets a player click a hunted
 * animal to read the food left on it, and the thing that separates that from a
 * dead soldier is what it carries: in the DAT only the huntables and herdables
 * store food, and here only a carcass keeps an `amount` after it dies. Corpses
 * with nothing left decay unselected, as they should.
 */
export function isCarcass(entity: Entity): boolean {
  return !!entity.dead && (entity.amount ?? 0) > 0;
}

/** Per-tick farm and fish-trap occupancy maps (#438): built lazily once per
 * tick during `stepGameBody` and invalidated whenever a gatherer changes order,
 * dies, boards, or spawns. Avoids scanning all non-resource entities for every
 * villager on every tick. */
let farmClaimsValid = false;
const farmClaims = new Map<number, Entity>();
const fishTrapClaims = new Map<number, Entity>();
const farmClaimWorkerIds = new Set<number>();

function invalidateFarmClaims(): void {
  farmClaimsValid = false;
}

function invalidateFarmClaimsFor(entity: Entity, newTarget?: Entity): void {
  if (!farmClaimsValid) return;
  if ((newTarget !== undefined && (newTarget.kind === 'farm' || newTarget.kind === 'fish-trap'))
    || farmClaimWorkerIds.has(entity.id)) {
    farmClaimsValid = false;
  }
}

function ensureFarmClaims(state: GameState): void {
  if (farmClaimsValid) return;
  farmClaims.clear();
  fishTrapClaims.clear();
  farmClaimWorkerIds.clear();
  const candidates = nonResourcesOf(state);
  const cache = getPersistentCache(state);
  for (let i = 0, len = candidates.length; i < len; i++) {
    const worker = candidates[i];
    if (worker.dead || worker.order.kind !== 'gather') continue;
    const targetId = worker.order.targetId;
    if (worker.kind === 'villager') {
      const target = cacheGetById(cache, targetId);
      if (target && target.kind === 'farm') {
        farmClaimWorkerIds.add(worker.id);
        const prev = farmClaims.get(targetId);
        if (!prev || worker.id < prev.id) farmClaims.set(targetId, worker);
      }
    } else if (worker.kind === 'fishing-ship') {
      const target = cacheGetById(cache, targetId);
      if (target && target.kind === 'fish-trap') {
        farmClaimWorkerIds.add(worker.id);
        const key = targetId * 16 + worker.owner;
        const prev = fishTrapClaims.get(key);
        if (!prev || worker.id < prev.id) fishTrapClaims.set(key, worker);
      }
    }
  }
  farmClaimsValid = true;
}

/** A farmer's gather order reserves the farm while walking and banking too.
 * Derive the claim from live orders so Stop, death and retasking release it
 * immediately. Lowest id resolves duplicate orders in pre-fix saved matches. */
function farmWorker(state: GameState, farm: Entity): Entity | undefined {
  if (activeTickState === state) {
    ensureFarmClaims(state);
    const isTrap = farm.kind === 'fish-trap';
    const claim = isTrap ? fishTrapClaims.get(farm.id * 16 + farm.owner) : farmClaims.get(farm.id);
    if (!claim) return undefined;
    if (!claim.dead && claim.order.kind === 'gather' && claim.order.targetId === farm.id
      && (!isTrap || claim.owner === farm.owner)) {
      return claim;
    }
    farmClaimsValid = false;
    ensureFarmClaims(state);
    return isTrap ? fishTrapClaims.get(farm.id * 16 + farm.owner) : farmClaims.get(farm.id);
  }
  let farmer: Entity | undefined;
  const wantedKind = farm.kind === 'fish-trap' ? 'fishing-ship' : 'villager';
  const candidates = nonResourcesOf(state);
  for (let i = 0, len = candidates.length; i < len; i++) {
    const worker = candidates[i];
    if (worker.dead || worker.kind !== wantedKind
      || (farm.kind === 'fish-trap' && worker.owner !== farm.owner)
      || worker.order.kind !== 'gather' || worker.order.targetId !== farm.id) continue;
    if (!farmer || worker.id < farmer.id) farmer = worker;
  }
  return farmer;
}

function farmAvailable(state: GameState, farm: Entity, gatherer: Entity): boolean {
  const farmer = farmWorker(state, farm);
  return !farmer || farmer.id === gatherer.id;
}

function isGatherable(state: GameState, entity: Entity, gatherer: Entity, explicit = false): boolean {
  // A boat gathers fish and nothing else; a villager casts for fish from the
  // bank as it picks a bush, and its reach is what decides which fish.
  if (gatherer.kind !== 'villager' && gatherer.kind !== 'fishing-ship') return false;
  if (gatherer.kind === 'fishing-ship') return (isFishNode(entity) || (entity.kind === 'fish-trap'
    && entity.owner === gatherer.owner && entity.buildProgress === undefined && farmAvailable(state, entity, gatherer)))
    && !entity.dead && (entity.amount ?? 0) > 0;
  if (entity.kind === 'resource') return !entity.dead && (entity.amount ?? 0) > 0;
  if (isAnimal(entity.kind, rulesForPlayer(state, entity.owner))) {
    // A carcass is food for whoever reaches it. A live herdable is food for
    // its owner, and an explicit player/rally order may also walk a villager
    // over to claim and gather an unclaimed Gaia herdable; automatic
    // continuation stays on already-owned herds. A live deer or boar has to be
    // hunted down first.
    if ((entity.amount ?? 0) <= 0) return false;
    if (entity.dead) return true;
    return rulesForPlayer(state, entity.owner).units[entity.kind].herdRange !== undefined
      && (entity.owner === gatherer.owner || (explicit && entity.owner === 0));
  }
  // Owned help26149 permits explicit abandoned-farm capture. Automatic target
  // searches keep their existing own-farm policy. Reservations span owners.
  return entity.kind === 'farm' && (entity.owner === gatherer.owner
    || (explicit && !sameSide(state, entity.owner, gatherer.owner)))
    && !entity.dead && entity.buildProgress === undefined && (entity.amount ?? 0) > 0
    && farmAvailable(state, entity, gatherer);
}

/** A group sent to an occupied farm spreads to visible free farms nearby. */
function nearbyFreeFarm(state: GameState, worker: Entity, origin: Point): Entity | undefined {
  let best: Entity | undefined;
  let bestDistance = autoContinueRange(state, worker);
  const wantedKind = worker.kind === 'fishing-ship' ? 'fish-trap' : 'farm';
  const candidates = buildingsOf(state);
  for (let i = 0, len = candidates.length; i < len; i++) {
    const candidate = candidates[i];
    if (candidate.kind !== wantedKind || !isGatherable(state, candidate, worker)
      || !isEntityVisible(state, worker.owner as PlayerId, candidate)) continue;
    const d = distance(origin, candidate.position);
    if (d < bestDistance || (d === bestDistance && (!best || candidate.id < best.id))) {
      best = candidate;
      bestDistance = d;
    }
  }
  return best;
}

/** A live animal a hunter has to kill before there is anything to carry. */
function isHuntable(state: GameState, entity: Entity): boolean {
  return isAnimal(entity.kind, rulesForPlayer(state, entity.owner)) && !entity.dead && (entity.amount ?? 0) > 0
    && rulesForPlayer(state, entity.owner).units[entity.kind].herdRange === undefined;
}

/** Whether this carrier's held load is one this completed building banks. The
 * acceptance is the same list `nearestDropSite` reads: the carrying task's own
 * drop sites, so a wood load is refused at a mill exactly as the automatic
 * banking walk would be (#414). */
function acceptsCarriedResource(state: GameState, carrier: Entity, building: Entity): boolean {
  const carrying = carrier.carrying;
  if (!carrying?.amount || carrier.dead || building.dead) return false;
  if (!isBuilding(building.kind) || building.kind === 'farm'
    || building.buildProgress !== undefined || building.owner !== carrier.owner) return false;
  if (carrier.kind === 'villager') {
    const task = carrying.task ?? (isFishKind(carrying.node) ? 'fisher' : GATHER_TASK[carrying.kind]);
    return (rulesForPlayer(state, carrier.owner).villagerGather[task].dropSites ?? [])
      .includes(building.kind);
  }
  if (carrier.kind === 'fishing-ship') {
    return (unitRulesForEntity(state, carrier).dropSites ?? []).includes(building.kind);
  }
  return false;
}

/** Pure right-click classification, shared by execution and cursor feedback.
 * In particular, checking a hover must not reserve farms or reset work progress.
 */
export const MECHANICAL_UNIT_CLASSES = new Set([2, 13, 20, 21, 22, 51, 54, 55]);

/**
 * Units a monk can heal: living injured organic units on the same side
 * (including allied co-op teammates in `state.armies`), never self, buildings,
 * siege engines, ships, or dead units.
 */
export function canHealUnit(
  state: ReadonlyGameState,
  monk: Pick<Entity, 'id' | 'kind' | 'owner' | 'dead' | 'relics'>,
  target: Pick<Entity, 'id' | 'kind' | 'owner' | 'dead' | 'hp' | 'maxHp'>,
): boolean {
  if (monk.dead || !isUnit(monk.kind) || monk.relics?.length) return false;
  const monkRules = unitRulesForEntity(state as GameState, monk as Entity);
  if (!monkRules?.heal) return false;
  if (target.dead || target.id === monk.id || !isUnit(target.kind)) return false;
  if (!sameSide(state, target.owner, monk.owner)) return false;
  if (target.hp <= 0 || target.hp >= target.maxHp) return false;
  const targetRules = unitRulesForEntity(state as GameState, target as Entity);
  if (targetRules.terrainRestriction !== undefined && rowAdmitsWater(rulesForPlayer(state as GameState, target.owner), targetRules.terrainRestriction)) return false;
  if (targetRules.datClass !== undefined && MECHANICAL_UNIT_CLASSES.has(targetRules.datClass)) return false;
  if (target.kind === 'battering-ram' || target.kind === 'capped-ram' || target.kind === 'mangonel'
    || target.kind === 'onager' || target.kind === 'scorpion' || target.kind === 'heavy-scorpion'
    || target.kind === 'trebuchet' || target.kind === 'siege-tower') return false;
  return true;
}

export function resolveUnitOrder(state: GameState, entity: Entity, target: Point, targetEntity?: Entity, boardRam = false): Order {
  // A boarding request is never a generic click, even if the target changed.
  if (boardRam) return targetEntity && canGarrison(state, entity, targetEntity, true)
    ? { kind: 'garrison', targetId: targetEntity.id, boardRam: true } : { kind: 'idle' };
  const relic = relicOrder(state, entity, targetEntity);
  if (relic) return relic;
  const unitRules = isUnit(entity.kind) ? unitRulesForEntity(state, entity) : undefined;
  // A unit with no attack is never given one by a right-click: a monk sent at
  // a boar would otherwise stand over it forever, swinging nothing.
  const armed = !unitRules || (unitRules.unpacked?.attacks ?? combatOf(state, entity).attacks)
    .some(attack => attack.amount > 0);
  if (targetEntity && canCrossWall(state, entity, targetEntity)) {
    return { kind: 'cross-wall', targetId: targetEntity.id };
  }
  if ((entity.kind === 'trade-cart' || entity.kind === 'trade-cog') && targetEntity && isTradePartner(state, entity, targetEntity)) {
    return { kind: 'trade', targetId: targetEntity.id };
  } else if (((entity.kind === 'villager' && targetEntity?.kind === 'farm')
    || (entity.kind === 'fishing-ship' && targetEntity?.kind === 'fish-trap'))
    && !targetEntity.dead && (targetEntity.owner === entity.owner
      || (targetEntity.kind === 'farm' && farmWorker(state, targetEntity)?.owner === entity.owner))
    && targetEntity.buildProgress === undefined && (targetEntity.amount ?? 0) > 0) {
    const farm = isGatherable(state, targetEntity, entity, true)
      ? targetEntity : nearbyFreeFarm(state, entity, targetEntity.position);
    return farm ? { kind: 'gather', targetId: farm.id } : { kind: 'idle' };
  } else if (targetEntity && isGatherable(state, targetEntity, entity, true)) {
    return { kind: 'gather', targetId: targetEntity.id };
  } else if (
    targetEntity && canHealUnit(state, entity, targetEntity)
  ) {
    return { kind: 'heal', targetId: targetEntity.id };
  } else if (
    unitRules?.convert && targetEntity && canConvert(state, entity, targetEntity)
  ) {
    return { kind: 'convert', targetId: targetEntity.id };
  } else if (targetEntity && isHuntable(state, targetEntity) && armed
    && (!state.armies || !sameSide(state, targetEntity.owner, entity.owner))) {
    // Gaia owns it, so the usual "somebody else's" test never fires; hunting
    // is what an order onto a live deer or boar means.
    return { kind: 'attack', targetId: targetEntity.id };
  } else if (
    targetEntity && targetEntity.owner === entity.owner &&
    isBuilding(targetEntity.kind) && targetEntity.buildProgress !== undefined
    && entity.kind === (rulesForPlayer(state, targetEntity.owner).buildings[targetEntity.kind].builderKind ?? 'villager')
  ) {
    return { kind: 'build', targetId: targetEntity.id };
  } else if (targetEntity && isRepairable(state, entity, targetEntity)) {
    return { kind: 'repair', targetId: targetEntity.id };
  } else if (state.controlFeelVersion && targetEntity
    && acceptsCarriedResource(state, entity, targetEntity)) {
    // Manual force-drop (#414): walk to the drop-off, bank the load, and take
    // the interrupted gather back up. An empty villager never lands here, so
    // garrisoning by right-click and the Garrison button are untouched.
    const resume = entity.order.kind === 'gather' ? entity.order.targetId : undefined;
    return { kind: 'drop', targetId: targetEntity.id, ...(resume !== undefined ? { resumeId: resume } : {}) };
  } else if (targetEntity && canGarrison(state, entity, targetEntity)) {
    return { kind: 'garrison', targetId: targetEntity.id };
  } else if (targetEntity && hostileTarget(state, entity.owner, targetEntity.owner) && armed
    && !(ecoPlaytestV20(state) && isLivingHerdable(state, targetEntity))) {
    return { kind: 'attack', targetId: targetEntity.id };
  }
  return { kind: 'move', target: { ...target } };
}

function assignOrder(state: GameState, entity: Entity, target: Point, targetEntity?: Entity, boardRam = false): void {
  if (state.solidResourceVersion) {
    delete entity.lastSolidNode;
    delete entity.solidReturnTarget;
  }
  entity.autoUnpackSuppressed = undefined;
  entity.attackApproachTarget = undefined;
  entity.attackVolley = undefined;
  entity.attackWeapon = undefined;
  // A new task is no longer the old plot's farmer (#410).
  entity.fallowFarm = undefined;
  entity.fallowRetryTicks = undefined;
  const order = resolveUnitOrder(state, entity, target, targetEntity, boardRam);
  // A newly activated gather/drop gets its own route and stall budget.
  // Don't reset either while an existing return is in progress.
  if (state.solidResourceVersion && entity.kind === 'villager'
    && (order.kind === 'gather' || order.kind === 'drop')
    && (isSolidNodeKind(entity.carrying?.node, state.solidResourceVersion)
      || solidNodeOf(targetEntity, state.solidResourceVersion))) clearSolidPath(entity);
  entity.fishingPosition = undefined;
  if (order.kind === 'idle') { becomeIdle(entity); return; }
  if (order.kind === 'trade') entity.carrying = undefined;
  if (order.kind === 'convert') entity.convertTicks = undefined;
  if (order.kind === 'repair') entity.repaired = 0;
  if (order.kind === 'move') {
    const unitRules = isUnit(entity.kind) ? unitRulesForEntity(state, entity) : undefined;
    // Told to go somewhere, a siege engine that is set up packs itself away
    // first, as the reference does. An order to *attack* does not: an engine
    // in range should shoot rather than fold up.
    if (unitRules?.unpacked) {
      // Moving cancels an unfinished unpack; repeated move orders must not
      // restart an already-running pack clock.
      if (entity.unpacked) startPacking(entity, unitRules.unpacked.seconds);
      else entity.packingTicks = undefined;
    }
    if ((state.solidResourceVersion ?? 0) >= 2 && state.controlFeelVersion) clearPath(entity);
  }
  entity.order = order;
  if (order.kind === 'attack') invalidateAttackByTarget();
  if (entity.kind === 'villager' || entity.kind === 'fishing-ship') invalidateFarmClaimsFor(entity, targetEntity);
  entity.activity = 'moving';
  entity.gatherProgress = 0;
}

/** The command grid and right-click use the same trainability test. */
function relocatedTrainingUnits(state: GameState, player: PlayerId): Set<string> {
  const rules = rulesForPlayer(state, player), changed = new Set<string>();
  for (const key of playerFor(state, player).researched) for (const effect of technologyFor(rules, key)?.effects ?? []) {
    if (effect.attribute === 'trainLocation' && effect.unit) changed.add(effect.unit);
  }
  return changed;
}

export function trainableUnitsAt(state: GameState, player: PlayerId, building: BuildingKind): UnitKind[] {
  const rules = rulesForPlayer(state, player);
  const relocated = relocatedTrainingUnits(state, player);
  return (Object.keys(rules.units) as UnitKind[]).filter(kind => {
    // Cost/combat effects do not change availability. Resolve the full effect
    // history only for units whose producer slots actually changed.
    const unit = relocated.has(kind) ? unitRulesFor(state, player, kind) : rules.units[kind];
    return unit.trainable !== false && !!trainingAt(unit, building) && (unit.age ?? 0) <= playerFor(state, player).age
      && (unit.requires ?? []).every(key => playerFor(state, player).researched.includes(key))
      && !isAnimal(kind, rulesForPlayer(state, player)) && civHas(state, player, 'units', unit.treeUnitId ?? unit.datId)
      && !upgradedAway(state, player, kind) && !notYetUpgradedInto(state, player, kind);
  });
}

/** Read-only dispatch shared by actual right-clicks and their hover cursor. */
export function planContextCommand(
  state: GameState, player: PlayerId, selection: Entity[], target: Point, targetEntity?: Entity, queue = false, boardRam = false,
): Command | undefined {
  if (!hasSeat(state.players, player)) return undefined;
  const own = selection.filter(e => !e.dead && e.owner === player);
  const units = own.filter(e => boardRam ? canRamBoardUnit(state, e) : isUnit(e.kind));
  // Do not let a forced click reach a building's rally/target branch. Leave
  // capacity to execution: a full ram must refuse, not turn into a move.
  if (boardRam && (!units.length || targetEntity?.owner !== player || !isRamCarrier(state, targetEntity))) return undefined;
  if (units.length) return { kind: 'order', player, entityIds: units.map(e => e.id), target,
    targetId: targetEntity && targetEntity.id !== units[0].id ? targetEntity.id : undefined,
    ...(queue ? { queue: true } : {}),
    ...(boardRam ? { boardRam: true } : {}) };
  const hostile = targetEntity !== undefined && hostileTarget(state, player, targetEntity.owner)
    && !(ecoPlaytestV20(state) && isLivingHerdable(state, targetEntity));
  const towers = own.filter(e => canShoot(state, e)
    && (hostile || trainableUnitsAt(state, player, e.kind as BuildingKind).length === 0));
  if (towers.length) return { kind: 'order', player, entityIds: towers.map(e => e.id), target,
    targetId: hostile ? targetEntity!.id : undefined };
  const building = own.find(e => isBuilding(e.kind) && e.buildProgress === undefined
    && trainableUnitsAt(state, player, e.kind as BuildingKind).length > 0);
  if (building) return {
    kind: 'rally', player, buildingId: building.id,
    target: targetEntity ? { ...targetEntity.position } : target,
    ...(targetEntity ? { targetId: targetEntity.id } : {}),
  };
  return undefined;
}

function appendOrder(entity: Entity, command: Extract<Command, { kind: 'order' }>): void {
  entity.orderQueue = [...(entity.orderQueue ?? []), {
    target: { ...command.target }, targetId: command.targetId,
    ...(command.boardRam ? { boardRam: true } : {}),
  }];
}

/**
 * Resolve the CNF building-prerequisite clauses for `kind` under `rules`
 * (`[['barracks']]`, `[['mill', 'settlement']]`, etc.).
 */
export function buildingPrerequisiteClauses(
  rules: DeepReadonly<Pick<GameRules, 'buildings'>>,
  kind: BuildingKind,
): readonly (readonly BuildingKind[])[] {
  return rules.buildings[kind]?.requiresBuildings ?? DEFAULT_BUILDING_PREREQUISITES[kind] ?? [];
}

/**
 * Unmet building-prerequisite clauses for `owner` attempting to construct
 * `kind` (#405). Each returned inner array lists the civilization-available
 * completed buildings that satisfy that unmet clause (e.g. `['mill']` for
 * Britons, `['settlement']` for Incas).
 *
 * Matching AoE2:DE's `initiate_tech` unlock technologies (`122` Barracks,
 * `110` Mill, `1357` Settlement, `106` Blacksmith), a clause is satisfied when
 * `owner` either currently owns a living completed building in the clause OR
 * has already activated its `triggeredByBuildings` automatic node (so losing
 * a completed prerequisite building later does not re-lock the tier).
 * Unfinished foundations (`buildProgress !== undefined`) do not satisfy it.
 */
export function unmetBuildingPrerequisites(
  state: GameState,
  owner: PlayerId,
  kind: BuildingKind,
): BuildingKind[][] {
  // Legacy replays/snapshots through format 18 recorded prerequisite-free
  // construction; keep their simulation and checksums unchanged (#405).
  if (state.buildingPrereqVersion !== 1) return [];
  const rules = rulesForPlayer(state, owner);
  const clauses = buildingPrerequisiteClauses(rules, kind);
  if (!clauses.length) return [];
  const player = playerFor(state, owner);
  const nodes = rules.civilizationBonuses?.nodes;
  // Khmer (`automatic-638`) bypasses building-unlock requirements in the DAT.
  const khmerBypass = nodes?.['638'];
  if (khmerBypass && !khmerBypass.disabled && player.researched.includes(khmerBypass.key)) {
    return [];
  }
  const researched = new Set(player.researched);
  const triggeredBuildings = new Set<string>();
  if (nodes) {
    for (const node of Object.values(nodes)) {
      if (!node || node.disabled || !node.triggeredByBuildings?.length) continue;
      if (researched.has(node.key)) {
        for (const triggered of node.triggeredByBuildings) triggeredBuildings.add(triggered);
      }
    }
  }
  const unmet: BuildingKind[][] = [];
  for (const clause of clauses) {
    const satisfied = clause.some(req =>
      triggeredBuildings.has(req)
      || state.entities.some(e => !e.dead && e.owner === owner && e.kind === req && e.buildProgress === undefined));
    if (satisfied) continue;
    const available = clause.filter(req => {
      const target = rules.buildings[req];
      return Boolean(target?.buildable) && civHas(state, owner, 'buildings', target.availabilityId ?? target.datId);
    });
    unmet.push(available.length ? available : [...clause]);
  }
  return unmet;
}

export function buildingPrerequisitesMet(
  state: GameState,
  owner: PlayerId,
  kind: BuildingKind,
): boolean {
  return unmetBuildingPrerequisites(state, owner, kind).length === 0;
}

export const MAX_PATROL_WAYPOINTS = 16;

/** Military units that can execute Attack-Move and Patrol orders. */
export function canAttackMove(
  state: ReadonlyGameState,
  entity: Pick<Entity, 'kind' | 'owner' | 'dead'>,
): boolean {
  if (entity.dead || !isUnit(entity.kind)) return false;
  if (entity.kind === 'villager' || entity.kind === 'trade-cart' || entity.kind === 'fishing-ship'
    || entity.kind === 'trade-cog' || entity.kind === 'king') return false;
  if (isAnimal(entity.kind, rulesForPlayer(state, entity.owner))) return false;
  const rules = unitRulesForEntity(state as GameState, entity as Entity);
  if (rules.speed <= 0) return false;
  return (rules.unpacked?.attacks ?? rules.attacks).some(attack => attack.amount > 0);
}

export function applyCommand(state: GameState, command: Command): CommandResult {
  if (unitTeleportObserver && !motionObserverBoundaryActive()) {
    return withMotionObserverErrors(() => applyCommand(state, command));
  }
  return withRulesCache(() => applyCommandBody(state, command));
}

function applyCommandBody(state: GameState, command: Command): CommandResult {
  // The player limit itself: a seat with no player record is not in this
  // match. Legacy games refuse 3..5 exactly as before, and an army match
  // (#374) accepts exactly the seats its roster dealt a start — no player
  // number passes without state behind it, so widening the `PlayerId`
  // union grants nothing on its own.
  if (!isOccupied(state, command.player)) return rejected('unknown player');
  if (!civilizationRules(state.rules, playerFor(state, command.player).civilization)) {
    return rejected(`civilisation is not loaded for player ${command.player}`);
  }
  if (matchOver(state)) return rejected('match is over');
  if (armySeat(state, command.player)?.defeated) return rejected('player is defeated');
  if (command.kind === 'attack-ground') {
    if (!hasSeat(state.players, command.player) || !Number.isFinite(command.target.x) || !Number.isFinite(command.target.y)
      || command.target.x < 0 || command.target.y < 0 || command.target.x >= state.width || command.target.y >= state.height) return rejected('target is not on the map');
    const units = state.entities.filter(e => !e.dead && e.owner === command.player && command.entityIds.includes(e.id)
      && isUnit(e.kind) && !!((unitRulesForEntity(state, e).abilityFlags ?? 0) & 8));
    if (!units.length) return rejected('no selected unit can attack ground');
    for (const unit of units) {
      becomeIdle(unit);
      unit.autoUnpackSuppressed = undefined;
      unit.order = { kind: 'attack-ground', target: { ...command.target } };
      unit.activity = 'attacking'; unit.orderQueue = undefined;
    }
    return { ok: true };
  }
  if (command.kind === 'attack-move' || command.kind === 'patrol') {
    if (!hasSeat(state.players, command.player) || !Number.isFinite(command.target.x) || !Number.isFinite(command.target.y)
      || command.target.x < 0 || command.target.y < 0 || command.target.x >= state.width || command.target.y >= state.height) {
      return rejected('target is not on the map');
    }
    const units = state.entities.filter(e => !e.dead && e.owner === command.player
      && command.entityIds.includes(e.id) && canAttackMove(state, e));
    if (!units.length) return rejected('no selected military unit can execute that order');
    for (const unit of units) {
      if (unit.bellReturn) unit.bellReturn = undefined;
      unit.autoUnpackSuppressed = undefined;
      if (command.kind === 'patrol') {
        if (command.queue && unit.order.kind === 'patrol') {
          if (unit.order.waypoints.length < MAX_PATROL_WAYPOINTS) {
            unit.order.waypoints.push({ ...command.target });
          }
        } else {
          becomeIdle(unit);
          unit.orderQueue = undefined;
          unit.order = {
            kind: 'patrol',
            waypoints: [{ ...unit.position }, { ...command.target }],
            index: 1,
          };
          unit.activity = 'moving';
        }
      } else {
        if (command.queue && unit.order.kind !== 'idle') {
          unit.orderQueue = [...(unit.orderQueue ?? []), { target: { ...command.target }, attackMove: true }];
        } else {
          becomeIdle(unit);
          unit.orderQueue = undefined;
          unit.order = { kind: 'attack-move', target: { ...command.target } };
          unit.activity = 'moving';
        }
      }
    }
    return { ok: true };
  }
  if (command.kind === 'exchange' || command.kind === 'tribute' || command.kind === 'tribute-batch') return applyMarketCommand(state, command);
  if (command.kind === 'lock-gate') {
    const gate = state.entities.find(e => e.id === command.buildingId && e.owner === command.player && !e.dead);
    if (!gate || !isGateKind(gate.kind)) return rejected(`building ${command.buildingId} is not an owned gate`);
    if (gate.buildProgress !== undefined) return rejected('gate is under construction');
    gate.gateLocked = command.locked ? true : undefined;
    if (command.locked) gate.gateState = 'closed';
    return { ok: true };
  }
  if (command.kind === 'treason') return applyTreason(state, command);
  if (command.kind === 'cheat-resources') {
    const player = playerFor(state, command.player);
    for (const resource of ['food', 'wood', 'gold', 'stone'] as const) player[resource] += 1000;
    return { ok: true };
  }

  if (command.kind === 'auto-scout') {
    let matched = 0;
    for (const entity of state.entities) {
      if (entity.dead || !command.entityIds.includes(entity.id) || entity.owner !== command.player) continue;
      if (!canAutoScout(state, entity)) continue;
      matched++;
      if (entity.order.kind === 'auto-scout') continue;
      if (entity.bellReturn) entity.bellReturn = undefined;
      entity.attackWindup = undefined;
      entity.autoUnpackSuppressed = undefined;
      entity.attackApproachTarget = undefined;
      entity.attackVolley = undefined;
      entity.attackWeapon = undefined;
      entity.orderQueue = undefined;
      entity.fishingPosition = undefined;
      entity.order = { kind: 'auto-scout' };
      clearPath(entity);
      const next = pickAutoScoutTarget(state, entity);
      if (next) {
        entity.order = { kind: 'auto-scout', target: next.target, heading: next.heading };
        entity.path = findPath(next.grid, entity.position, next.target);
        entity.pathGoal = { ...next.target };
        entity.stuckTicks = 0;
        entity.activity = 'moving';
      } else {
        becomeIdle(entity);
      }
    }
    return matched ? { ok: true } : rejected('no owned scout matched');
  }

  if (command.kind === 'order' || command.kind === 'stop') {
    if (command.kind === 'order' && command.boardRam) {
      if (!(Number.isFinite(command.target?.x) && Number.isFinite(command.target?.y))) return rejected('target is not a point');
      const ram = command.targetId === undefined ? undefined
        : state.entities.find(e => e.id === command.targetId && !e.dead);
      // Guard ownership and ram capability before giving any more specific refusal.
      if (!ram || ram.owner !== command.player || !isRamCarrier(state, ram)) return rejected('target is not an owned ram');
      const eligible = state.entities.filter(e => e.owner === command.player && command.entityIds.includes(e.id)
        && canRamBoardUnit(state, e));
      if (!eligible.length) return rejected('no selected unit can board a ram');
      if (!canGarrison(state, eligible[0], ram, true)) return rejected('ram is full');
      for (const entity of eligible) {
        if (command.queue && (entity.orderQueue?.length || (entity.order.kind !== 'idle' && entity.order.kind !== 'auto-scout'))) {
          // The idle tick between waypoints is still busy. Append only; the
          // active order keeps its swing and any town-bell return.
          appendOrder(entity, command);
        } else {
          if (entity.bellReturn) entity.bellReturn = undefined;
          entity.attackWindup = undefined;
          entity.orderQueue = undefined;
          assignOrder(state, entity, command.target, ram, true);
        }
      }
      return { ok: true };
    }
    // A carcass is a thing orders may name: the gatherer loop has always been
    // able to work one, so refusing it here was the only reason a villager
    // could not be sent to a kill it had not made itself.
    const rawTarget = 'targetId' in command && command.targetId
      ? findEntityVerified(state, command.targetId)
      : undefined;
    const targetEntity = rawTarget && (!rawTarget.dead || isCarcass(rawTarget)) ? rawTarget : undefined;
    if (command.kind === 'order' && command.targetId && !targetEntity) {
      // A remembered Gaia object may have vanished out of sight. Keep walking
      // to the clicked last-seen location instead of exposing that via a refusal.
      if (visibilityFor(state, command.player).memory[command.targetId]?.owner !== 0) {
        return rejected(`target ${command.targetId} does not exist`);
      }
    }
    // A point with no numbers in it is refused here, at the one entry every
    // caller shares. The schema keeps it from a strategy; the debug bridge
    // does not, and an order to NaN sent the pathfinder round a parent chain
    // that never ends -- every tick after it threw, and the match was gone.
    if (command.kind === 'order'
      && !(Number.isFinite(command.target?.x) && Number.isFinite(command.target?.y))) {
      return rejected('target is not a point');
    }
    const ownedSelected = selectOwnedEntities(state, command.player, command.entityIds);
    if (command.kind === 'order' && targetEntity) {
      // Targeted right clicks carry no verb. Only actual assistance, trade
      // or gathering may name another friendly army. Reject the whole group
      // before cancelling windups or appending to any queue.
      if (targetEntity.owner !== command.player && sameSide(state, command.player, targetEntity.owner)) {
        const alliedHerdable = ecoPlaytestV20(state) && isLivingHerdable(state, targetEntity);
        for (const actor of ownedSelected) {
          if (canShoot(state, actor)) return rejected('cannot attack an ally');
          if (!isUnit(actor.kind)) continue;
          const order = resolveUnitOrder(state, actor, command.target, targetEntity);
          if (order.kind !== 'heal' && order.kind !== 'repair' && order.kind !== 'trade' && order.kind !== 'gather'
            && !(alliedHerdable && order.kind === 'move')) {
            return rejected('cannot attack an ally');
          }
        }
      }
      if (ownedSelected.length && ownedSelected.every(e => isUnit(e.kind) && !!unitRulesForEntity(state, e).convert)) {
        const missing = ownedSelected.map(e => conversionPermissionError(state, e, targetEntity)).find(Boolean);
        if (missing) return rejected(missing);
      }
    }
    const immediateMoveSlots = new Map<number, Point>();
    const queuedMoveSlots = new Map<number, Point>();
    if ((state.solidResourceVersion ?? 0) >= 2 && state.controlFeelVersion && command.kind === 'order' && ownedSelected.length > 1) {
      const immediateEntries: { unit: Entity; origin: Point; restriction: number }[] = [];
      const queuedEntries: { unit: Entity; origin: Point; restriction: number }[] = [];
      for (const entity of ownedSelected) {
        if (!isUnit(entity.kind) || canShoot(state, entity)) continue;
        const restriction = restrictionOf(rulesForPlayer(state, entity.owner), entity);
        const queuing = !!command.queue && (!!entity.orderQueue?.some(next => next.boardRam)
          || (entity.order.kind !== 'idle' && entity.order.kind !== 'auto-scout'));
        if (queuing) {
          if (command.targetId === undefined) {
            const origin = entity.orderQueue?.length
              ? entity.orderQueue[entity.orderQueue.length - 1]!.target
              : entity.order.kind === 'move' ? entity.order.target : entity.position;
            queuedEntries.push({ unit: entity, origin, restriction });
          }
        } else if (resolveUnitOrder(state, entity, command.target, targetEntity).kind === 'move') {
          immediateEntries.push({ unit: entity, origin: entity.position, restriction });
        }
      }
      if (immediateEntries.length > 1) {
        for (const [id, slot] of planGroupFormationSlots(state, command.player, immediateEntries, command.target)) {
          immediateMoveSlots.set(id, slot);
        }
      }
      if (queuedEntries.length > 1) {
        for (const [id, slot] of planGroupFormationSlots(state, command.player, queuedEntries, command.target)) {
          queuedMoveSlots.set(id, slot);
        }
      }
    }
    let matched = 0;
    for (const entity of ownedSelected) {
      const defensive = canShoot(state, entity);
      if (!isUnit(entity.kind) && !defensive) continue;
      matched++;
      // A subsequent Shift waypoint must not erase pending boarding during
      // handoff either. Wholly unmarked historical routes retain their rules.
      if (command.kind === 'order' && command.queue && entity.orderQueue?.some(next => next.boardRam)) {
        const slot = queuedMoveSlots.get(entity.id);
        appendOrder(entity, slot ? { ...command, target: slot } : command);
        continue;
      }
      // A new player order supersedes a bell's remembered work assignment.
      if (entity.bellReturn) entity.bellReturn = undefined;
      // Retasking aborts a swing in progress -- the reference's own rule, and
      // the reason the windup survives a target drifting out of reach but not
      // an order.
      entity.attackWindup = undefined;
      if (command.kind === 'stop') {
        const wasAutoScout = entity.order.kind === 'auto-scout';
        entity.autoUnpackSuppressed = undefined;
        entity.attackApproachTarget = undefined;
        entity.attackVolley = undefined;
        entity.attackWeapon = undefined;
        // Stopping releases the fallow plot too: the player said what this
        // worker is for now (#410).
        entity.fallowFarm = undefined;
        entity.fallowRetryTicks = undefined;
        entity.order = { kind: 'idle' };
        entity.activity = 'idle';
        entity.orderQueue = undefined;
        entity.fishingPosition = undefined;
        if (wasAutoScout) clearPath(entity);
      } else if (defensive && state.controlFeelVersion) {
        // v19 (#419): a defensive building takes an aimed target at once, shift
        // or not -- a tower cannot run a queued waypoint, so parking the click
        // in a queue it will never execute swallowed the order instead.
        entity.orderQueue = undefined;
        entity.order = targetEntity && hostileTarget(state, entity.owner, targetEntity.owner)
          && !(ecoPlaytestV20(state) && isLivingHerdable(state, targetEntity))
          ? { kind: 'attack', targetId: targetEntity.id }
          : { kind: 'idle' };
      } else if (command.queue && entity.order.kind !== 'idle' && entity.order.kind !== 'auto-scout') {
        // Shift-click: fall in behind what it is doing. Only a unit already
        // busy has anything to queue behind -- an idle one takes the order
        // now, which is what a player expects of the first click of a route.
        const slot = queuedMoveSlots.get(entity.id);
        appendOrder(entity, slot ? { ...command, target: slot } : command);
      } else if (defensive) {
        // A tower cannot be sent anywhere, so only a hostile target means
        // anything to it: pointing at the ground releases it back to
        // picking its own targets.
        entity.order = targetEntity && hostileTarget(state, entity.owner, targetEntity.owner)
          && !(ecoPlaytestV20(state) && isLivingHerdable(state, targetEntity))
          ? { kind: 'attack', targetId: targetEntity.id }
          : { kind: 'idle' };
      } else {
        // A fresh order replaces the whole plan, not just the current step.
        entity.orderQueue = undefined;
        assignOrder(state, entity, immediateMoveSlots.get(entity.id) ?? command.target, targetEntity);
      }
    }
    return matched ? { ok: true } : rejected('no owned units matched');
  }

  if (command.kind === 'train') {
    if (!Object.hasOwn(rulesForPlayer(state, command.player).units, command.unit)) return rejected(`unit ${command.unit} is not loaded`);
    const building = state.entities.find(e => e.id === command.buildingId && e.owner === command.player && !e.dead);
    if (!building) return rejected(`building ${command.buildingId} is not owned`);
    if (building.buildProgress !== undefined) return rejected('building is under construction');
    const queueDepth = sharedProductionQueue(state) ? productionQueuedCount(building) : queuedCount(building);
    if (queueDepth >= TRAINING_QUEUE_LIMIT) return rejected('training queue is full');
    const unitRules = unitRulesFor(state, command.player, command.unit);
    if (unitRules.trainable === false) return rejected(`${command.unit} cannot be trained`);
    if (upgradedAway(state, command.player, command.unit)) {
      return rejected(`${command.unit} has been upgraded`);
    }
    if (notYetUpgradedInto(state, command.player, command.unit)) {
      return rejected(`${command.unit} needs its upgrade researched`);
    }
    if (!civHas(state, command.player, 'units', unitRules.treeUnitId ?? unitRules.datId)) {
      return rejected(`the ${civNameOf(state, command.player)} do not have ${command.unit}`);
    }
    const location = trainingAt(unitRules, building.kind);
    if (!location) return rejected(`${building.kind} cannot train ${command.unit}`);
    const player = playerFor(state, command.player);
    if ((unitRules.age ?? 0) > player.age) return rejected(`${command.unit} needs a later age`);
    const missingUnitTech = unitRules.requires?.find(key => !player.researched.includes(key));
    if (missingUnitTech) return rejected(`${command.unit} needs ${missingUnitTech} first`);
    // Housing gates emergence, not the paid queue (#143). A completed unit
    // waits in its building until population has room for it.
    const paid = spend(state, command.player, command.unit);
    if (!paid.ok) return paid;
    // Paid for when it is asked for, as in AoE2, and refunded if cancelled.
    if (building.training) {
      building.trainingQueueCosts = [...(building.trainingQueueCosts ?? (building.trainingQueue ?? []).map(() => undefined)), { ...unitRules.cost }];
      building.trainingQueue = [...(building.trainingQueue ?? []), command.unit];
    } else {
      building.training = { kind: command.unit, remainingTicks: Math.round(location.seconds * TICKS_PER_SECOND), paidCost: { ...unitRules.cost } };
    }
    if (sharedProductionQueue(state)) appendProductionQueue(building, 'train');
    return { ok: true };
  }

  if (command.kind === 'delete') {
    // Delete destroys your own units and buildings and cannot name anything
    // that is not yours. Completed buildings and units give nothing back,
    // while cancelling an unfinished building foundation refunds resources
    // pro-rata for the unbuilt fraction (#446), matching AoE2:DE.
    const doomed = state.entities.filter(e =>
      command.entityIds.includes(e.id) && e.owner === command.player && !e.dead);
    if (!doomed.length) return rejected('nothing of yours was named');
    const player = playerFor(state, command.player);
    for (const entity of doomed) {
      const refund = constructionCancelRefund(state, entity);
      if (refund) {
        player.food += refund.food;
        player.wood += refund.wood;
        player.gold += refund.gold;
        player.stone += refund.stone;
      }
      // Through the same door as any other death, so a corpse, its decay and
      // the population it freed all behave as they would in a fight.
      entity.hp = 0;
      kill(state, entity);
    }
    recalculatePopulation(state);
    return { ok: true };
  }

  if (command.kind === 'cancel-train') {
    const building = state.entities.find(e => e.id === command.buildingId && e.owner === command.player && !e.dead);
    if (!building) return rejected(`building ${command.buildingId} is not owned`);
    const queue = building.trainingQueue ?? [];
    const index = command.index ?? queuedCount(building) - 1;
    if (!queuedCount(building)) return rejected('nothing is being trained');
    if (!Number.isInteger(index) || index < 0 || index >= queuedCount(building)) return rejected('invalid training queue index');
    let refund: UnitKind | undefined;
    let paidCost: Cost | undefined;
    if (index > 0 || !building.training) {
      const waitingIndex = index - (building.training ? 1 : 0);
      refund = queue[waitingIndex];
      paidCost = building.trainingQueueCosts?.[waitingIndex];
      building.trainingQueueCosts = building.trainingQueueCosts?.filter((_, i) => i !== waitingIndex);
      building.trainingQueue = queue.filter((_, i) => i !== waitingIndex);
      if (!building.trainingQueue.length) building.trainingQueue = undefined;
    } else if (building.training) {
      refund = building.training.kind;
      paidCost = building.training.paidCost;
      building.training = undefined;
      startNextTraining(state, building);
    }
    if (!refund) return rejected('nothing is being trained');
    if (building.productionQueue) removeProductionQueueEntry(building, 'train', index);
    const cost = paidCost ?? unitRulesFor(state, command.player, refund).cost;
    const player = playerFor(state, command.player);
    player.food += cost.food; player.wood += cost.wood;
    player.gold += cost.gold; player.stone += cost.stone;
    return { ok: true };
  }

  if (command.kind === 'town-bell') {
    const tc = state.entities.find(e => e.id === command.buildingId && !e.dead
      && e.owner === command.player && e.kind === 'town-center' && e.buildProgress === undefined);
    if (!tc) return rejected('town bell requires an owned completed town center');
    if (typeof command.enabled !== 'boolean') return rejected('town bell needs an enabled state');
    if (!!tc.townBell === command.enabled) return { ok: true };
    if (!command.enabled) {
      releaseTownBell(state, tc);
    } else {
      tc.townBell = true;
      const capacity = buildingRulesFor(state, command.player, 'town-center').garrison?.capacity ?? 0;
      const reserved = state.entities.filter(e => !e.dead && e.order.kind === 'garrison' && e.order.targetId === tc.id).length;
      const places = Math.max(0, capacity - (tc.garrison?.length ?? 0) - reserved);
      const workers = state.entities.filter(e => !e.dead && e.owner === command.player && e.kind === 'villager'
        && !e.bellReturn && e.order.kind !== 'garrison')
        .sort((a, b) => distance(a.position, tc.position) - distance(b.position, tc.position) || a.id - b.id);
      for (const worker of workers.slice(0, places)) {
        worker.bellReturn = { townCenterId: tc.id, order: structuredClone(worker.order),
          ...(worker.orderQueue ? { queue: structuredClone(worker.orderQueue) } : {}) };
        worker.order = { kind: 'garrison', targetId: tc.id };
        worker.orderQueue = undefined;
        worker.attackWindup = undefined;
        clearPath(worker);
      }
    }
    return { ok: true };
  }

  if (command.kind === 'ungarrison') {
    const building = state.entities.find(e => e.id === command.buildingId && e.owner === command.player && !e.dead);
    if (!building) return rejected(`building ${command.buildingId} is not owned`);
    if (command.unitId !== undefined) {
      if (!Number.isInteger(command.unitId)) return rejected('unit is not garrisoned');
      const passenger = building.garrison?.find(u => u.id === command.unitId);
      if (!passenger) return rejected('unit is not garrisoned');
      const released = ungarrisonUnits(state, building, [passenger]);
      if (!released.length) return rejected('no room to ungarrison');
      for (const unit of released) unit.bellReturn = undefined;
      return { ok: true };
    }
    if (building.relics?.length) {
      releaseRelics(state, building, isBuilding(building.kind) ? spawnPoint(state, building, 0.5) : building.position);
      if (!building.garrison?.length) return { ok: true };
    }
    if (!building.garrison?.length) return rejected('nobody is garrisoned');
    if (isUnit(building.kind) && unitRulesForEntity(state, building).transportCapacity && command.target) {
      if (!Number.isFinite(command.target.x) || !Number.isFinite(command.target.y)) return rejected('target is not a point');
      building.order = { kind: 'unload', target: { ...command.target } };
      clearPath(building);
      return { ok: true };
    }
    for (const unit of ungarrisonAll(state, building)) unit.bellReturn = undefined;
    return { ok: true };
  }

  if (command.kind === 'research') {
    const building = state.entities.find(e => e.id === command.buildingId && e.owner === command.player && !e.dead);
    if (!building) return rejected(`building ${command.buildingId} is not owned`);
    if (building.buildProgress !== undefined) return rejected('building is under construction');
    if (!state.researchQueueVersion && building.researching) return rejected('building is already researching');
    if (sharedProductionQueue(state) && productionQueuedCount(building) >= TRAINING_QUEUE_LIMIT) {
      return rejected('production queue is full');
    }
    const technologies = rulesForPlayer(state, command.player).technologies;
    const tech = Object.hasOwn(technologies, command.tech) ? technologies[command.tech as TechKey] : undefined;
    if (state.mode === 'regicide' && tech?.effects.some(e => e.resource === 'spies')) return rejected('Spies is unavailable in Regicide; use Treason');
    if (!tech) return rejected(`unknown technology ${command.tech}`);
    if (!civHas(state, command.player, 'technologies', tech.techId)) {
      return rejected(`the ${civNameOf(state, command.player)} do not have ${command.tech}`);
    }
    if (tech.researchedAt !== building.kind) return rejected(`${building.kind} cannot research ${command.tech}`);
    const player = playerFor(state, command.player);
    if (player.researched.includes(command.tech)) return rejected(`${command.tech} is already researched`);
    if (state.researchQueueVersion && state.entities.some(e => !e.dead && e.owner === command.player
      && (e.researching?.tech === command.tech || e.researchQueue?.includes(command.tech)))) {
      return rejected(`${command.tech} is already active or queued`);
    }
    if (rulesForPlayer(state, command.player).civilizationBonuses?.nodes[tech.techId]?.disabled) {
      return rejected(`${command.tech} is disabled by the technology tree`);
    }
    if (tech.requiredTechCount === undefined && player.age < tech.requiresAge) return rejected(`${command.tech} needs a later age`);
    if (!technologyRequirementsMet(state, command.player, tech)) {
      const missing = (tech.requires ?? []).find(other => !player.researched.includes(other));
      return rejected(`${command.tech} needs ${player.age < tech.requiresAge ? 'a later age'
        : missing ? `${missing} first` : 'prerequisites first'}`);
    }
    const cost = researchCostFor(state, command.player, command.tech);
    const paid = spendCost(state, command.player, cost);
    if (!paid.ok) return paid;
    // If already researching, add to queue; otherwise start research
    if (building.researching) {
      if (!building.researchQueue) building.researchQueue = [];
      building.researchQueue.push(command.tech);
      if (!building.researchQueueCosts) building.researchQueueCosts = [];
      building.researchQueueCosts.push({ ...cost });
    } else {
      building.researching = {
        tech: command.tech,
        remainingTicks: Math.round(researchSecondsFor(state, command.player, command.tech) * TICKS_PER_SECOND),
        paidCost: { ...cost },
      };
    }
    if (sharedProductionQueue(state)) appendProductionQueue(building, 'research');
    return { ok: true };
  }

  if (command.kind === 'cancel-research') {
    const building = state.entities.find(e => e.id === command.buildingId && e.owner === command.player && !e.dead);
    if (!building) return rejected(`building ${command.buildingId} is not owned`);

    // Compute total queued count: current researching (if any) + queue
    const queue = building.researchQueue ?? [];
    const totalQueued = (building.researching ? 1 : 0) + queue.length;
    if (!totalQueued) return rejected('nothing is being researched');

    // Default index: last queued item (or current if no queue)
    const index = command.index ?? totalQueued - 1;
    if (!Number.isInteger(index) || index < 0 || index >= totalQueued) return rejected('invalid research queue index');

    let refund: string | undefined;
    let paidCost: Cost | undefined;

    if (index > 0 || !building.researching) {
      // Cancelling from queue (not currently researching)
      const waitingIndex = index - (building.researching ? 1 : 0);
      refund = queue[waitingIndex];
      paidCost = building.researchQueueCosts?.[waitingIndex];
      building.researchQueueCosts = building.researchQueueCosts?.filter((_, i) => i !== waitingIndex);
      building.researchQueue = queue.filter((_, i) => i !== waitingIndex);
      if (!building.researchQueue.length) building.researchQueue = undefined;
      if (!building.researchQueueCosts?.length) building.researchQueueCosts = undefined;
      if (building.productionQueue) removeProductionQueueEntry(building, 'research', index);
    } else if (building.researching) {
      // Cancelling current research (index === 0 and researching exists)
      refund = building.researching.tech;
      paidCost = building.researching.paidCost;
      building.researching = undefined;
      if (building.productionQueue) removeProductionQueueEntry(building, 'research', 0);
      startNextResearch(state, building);
    }

    if (!refund) return rejected('nothing is being researched');
    const cost = paidCost ?? researchCostFor(state, command.player, refund);
    const player = playerFor(state, command.player);
    player.food += cost.food; player.wood += cost.wood;
    player.gold += cost.gold; player.stone += cost.stone;
    return { ok: true };
  }

  if (command.kind === 'reseed' || command.kind === 'queue-reseed' || command.kind === 'cancel-reseed') {
    // Mill and Settlement expose the same player-wide toggle and pre-paid queue (#321, #345);
    // the venue need not be near the farms, and losing it later does not clear paid state.
    const venue = state.entities.find(
      e => e.id === command.buildingId && e.owner === command.player && !e.dead && offersFarmReseed(e.kind, state));
    if (!venue) return rejected(`building ${command.buildingId} does not offer farm reseeding for this player`);
    if (venue.buildProgress !== undefined) return rejected('building is under construction');
    const player = playerFor(state, command.player);
    if (command.kind === 'reseed') {
      player.autoReseedFarms = command.enabled;
      return { ok: true };
    }
    const wanted = command.count ?? 1;
    if (!Number.isInteger(wanted) || wanted < 1) return rejected('invalid reseed queue count');
    const current = player.reseedQueue ?? 0;
    if (command.kind === 'queue-reseed') {
      if (current >= FARM_RESEED_QUEUE_LIMIT) return rejected('The reseed Farm queue is full.');
      const room = Math.min(wanted, FARM_RESEED_QUEUE_LIMIT - current);
      let added = 0;
      let failureReason = 'not enough wood';
      for (let i = 0; i < room; i++) {
        const paid = spend(state, command.player, 'farm');
        if (!paid.ok) {
          failureReason = paid.reason;
          break;
        }
        added++;
      }
      if (added === 0) return rejected(failureReason);
      player.reseedQueue = current + added;
      return { ok: true };
    }
    if (current <= 0) return rejected('no farms queued to reseed');
    const removed = Math.min(wanted, current);
    const cost = buildingRulesFor(state, command.player, 'farm').cost;
    player.food += cost.food * removed;
    player.wood += cost.wood * removed;
    player.gold += cost.gold * removed;
    player.stone += cost.stone * removed;
    const next = current - removed;
    if (next > 0) player.reseedQueue = next;
    else delete player.reseedQueue;
    return { ok: true };
  }

  if (command.kind === 'pack') {
    let matched = 0;
    for (const entity of state.entities) {
      if (entity.dead || !command.entityIds.includes(entity.id) || entity.owner !== command.player) continue;
      const setup = isUnit(entity.kind)
        && unitRulesForEntity(state, entity).unpacked;
      if (!setup) continue;
      matched++;
      entity.autoUnpackSuppressed = command.unpacked ? undefined : true;
      // Setting up takes the DAT's own time, and nothing else happens while it
      // does: the order is dropped so a half-packed engine does not keep
      // walking or shooting.
      if ((entity.unpacked === true) === command.unpacked) entity.packingTicks = undefined;
      else startPacking(entity, setup.seconds);
      entity.attackWindup = undefined;
      entity.order = { kind: 'idle' };
      entity.orderQueue = undefined;
      entity.activity = 'idle';
      clearPath(entity);
    }
    return matched ? { ok: true } : rejected('no siege engine matched');
  }

  if (command.kind === 'rally') {
    const building = state.entities.find(e => e.id === command.buildingId && e.owner === command.player && !e.dead);
    if (!building || !isBuilding(building.kind)) return rejected(`building ${command.buildingId} is not owned`);
    if (!(Number.isFinite(command.target?.x) && Number.isFinite(command.target?.y))) {
      return rejected('target is not a point');
    }
    let target: Point = { ...command.target };
    if (command.targetId !== undefined) {
      const live = state.entities.find(e => e.id === command.targetId && (!e.dead || isCarcass(e)));
      const remembered = visibilityFor(state, command.player).memory[command.targetId];
      if (!live && remembered?.owner !== 0) {
        return rejected(`target ${command.targetId} does not exist`);
      }
      if (live && isEntityVisible(state, command.player, live)) {
        if (live.kind === 'resource' && (live.amount ?? 0) <= 0) {
          return rejected(`target ${command.targetId} does not exist`);
        }
        target = { ...live.position };
      } else if (remembered?.owner === 0) {
        target = { x: remembered.x, y: remembered.y };
      }
    }
    building.rally = command.targetId !== undefined ? { target, targetId: command.targetId } : { target };
    return { ok: true };
  }

  // Read through research: the Castle Age gives a watch tower a fifth more
  // hit points, and one placed after it should be built to the new number.
  if (!isBuilding(command.building) || !rulesForPlayer(state, command.player).buildings[command.building]) {
    return rejected(`unknown building ${command.building}`);
  }
  if (upgradedAway(state, command.player, command.building)
    || notYetUpgradedInto(state, command.player, command.building)) {
    return rejected(`${command.building} is not the current building upgrade`);
  }
  const rules = buildingRulesFor(state, command.player, command.building);
  const missingBuildingTech = rules.requires?.find(key => !playerFor(state, command.player).researched.includes(key));
  if (missingBuildingTech) return rejected(`${command.building} needs ${missingBuildingTech} first`);
  if (!rules.buildable) return rejected(`${command.building} cannot be built`);
  if (!civHas(state, command.player, 'buildings', rules.availabilityId ?? rules.datId)) {
    return rejected(`the ${civNameOf(state, command.player)} do not have ${command.building}`);
  }
  if ((rules.age ?? 0) > playerFor(state, command.player).age) {
    return rejected(`${command.building} needs a later age`);
  }
  const missingPrereqs = unmetBuildingPrerequisites(state, command.player, command.building);
  if (missingPrereqs.length) {
    return rejected(`${command.building} needs ${missingPrereqs[0].join(' or ')} first`);
  }
  if (buildingLimitReached(state, command.player, command.building)) {
    return rejected(`${command.building} limit reached for this age`);
  }
  const builders = state.entities.filter(
    e => !e.dead && command.builderIds.includes(e.id) && e.owner === command.player && e.kind === (rules.builderKind ?? 'villager'),
  );
  if (!builders.length) return rejected(rules.builderKind === 'fishing-ship' ? 'builders must be owned fishing ships' : 'builders must be owned villagers');
  const orientation = command.orientation ?? 'x';
  const legal = placementLegal(state, command.building, command.target, orientation, command.player);
  if (!legal.ok) return legal;
  const paid = spend(state, command.player, command.building);
  if (!paid.ok) return paid;
  const footprint = buildingFootprint(state, command.building, orientation, command.player);
  clearFelledTreesUnderFootprint(state, command.target, footprint);
  const site = addEntity(state, command.building, command.player, command.target, rules, {
    hp: 1,
    buildProgress: 0,
    // Only a building that is longer than it is wide needs one; leaving it off
    // everything else keeps the state a square footprint writes today.
    ...(rules.footprint ? { footprint } : {}),
  });
  site.maxHp = rules.hp;
  // Queuing only appends to the plan: the builder keeps its current order,
  // swing and bell assignment untouched (#406). A plain build is a retask
  // that replaces the whole plan, like every other unshifted order. Both
  // behaviours are new under `orderQueueVersion`: pre-v19 recordings cannot
  // carry a queued build at all, and their plain builds left a pending queue
  // standing until the site was finished.
  const queued = command.queue === true && state.orderQueueVersion !== undefined;
  for (const builder of builders) {
    if (queued && builder.order.kind !== 'idle') {
      builder.orderQueue = [
        ...(builder.orderQueue ?? []),
        { target: { ...site.position }, targetId: site.id, build: true },
      ];
    } else {
      if (state.orderQueueVersion !== undefined) builder.orderQueue = undefined;
      builder.order = { kind: 'build', targetId: site.id };
      builder.activity = 'moving';
    }
  }
  return { ok: true };
}

function moveToward(entity: Entity, target: Point, speed: number): boolean {
  const step = speed * TICK_SECONDS;
  const d = distance(entity.position, target);
  if (d <= step) {
    entity.position = { ...target };
    return true;
  }
  entity.position.x += (target.x - entity.position.x) / d * step;
  entity.position.y += (target.y - entity.position.y) / d * step;
  return false;
}

function clearPath(entity: Entity): void {
  entity.path = undefined;
  entity.pathGoal = undefined;
  entity.stuckTicks = 0;
}

/**
 * When a straight step `before -> after` enters a solid resource disc from
 * outside, find the earliest disc contact along the segment. When `canSkirt`
 * is true, spend any remaining tick budget sliding around that disc's stand-off
 * rim toward `destination`; otherwise stop flush at the stand-off boundary.
 */
function resolveSolidPileStep(
  piles: SolidPile[],
  entity: Entity,
  before: Point,
  after: Point,
  destination: Point,
  step: number,
  canSkirt: boolean,
  refused: (p: Point) => boolean,
): 'moved' | 'blocked' {
  const radius = entity.radius;
  const ux = after.x - before.x, uy = after.y - before.y;
  const segLen = Math.hypot(ux, uy);
  if (segLen <= 1e-12) {
    entity.position = before;
    return 'blocked';
  }
  const dx = ux / segLen, dy = uy / segLen;
  let blocker: SolidPile | undefined;
  let bestT = Infinity;
  someSolidPileInBox(
    piles,
    Math.min(before.x, after.x), Math.min(before.y, after.y),
    Math.max(before.x, after.x), Math.max(before.y, after.y),
    radius,
    pile => {
      const r = pile.radius + radius;
      const fx = before.x - pile.x, fy = before.y - pile.y;
      const b = fx * dx + fy * dy;
      if (b >= 0) return false;
      const c = fx * fx + fy * fy - r * r;
      let t = 0;
      if (c > 0) {
        const disc = b * b - c;
        if (disc <= 0) return false;
        t = -b - Math.sqrt(disc);
        if (t > segLen) return false;
        if (t < 0) t = 0;
      }
      if (t < bestT - 1e-12 || (Math.abs(t - bestT) <= 1e-12 && blocker && pile.id < blocker.id)) {
        bestT = t;
        blocker = pile;
      }
      return false;
    },
  );
  if (!blocker) {
    entity.position = before;
    return 'blocked';
  }

  const rSafe = blocker.radius + radius + 1e-11;
  const rawHitX = before.x + dx * bestT;
  const rawHitY = before.y + dy * bestT;
  const theta0 = Math.atan2(rawHitY - blocker.y, rawHitX - blocker.x);
  const hit = {
    x: blocker.x + Math.cos(theta0) * rSafe,
    y: blocker.y + Math.sin(theta0) * rSafe,
  };
  const hitDist = distance(before, hit);
  const hitLegal = hitDist <= step + 1e-9 && !refused(hit);

  if (canSkirt) {
    const rem = Math.max(0, step - Math.min(step, hitDist));
    const toDestX = destination.x - blocker.x;
    const toDestY = destination.y - blocker.y;
    if (rem > 1e-7 && Math.hypot(toDestX, toDestY) >= 1e-9) {
      const thetaDest = Math.atan2(toDestY, toDestX);
      let dTheta = Math.atan2(Math.sin(thetaDest - theta0), Math.cos(thetaDest - theta0));
      if (Math.abs(Math.abs(dTheta) - Math.PI) < 1e-6) {
        dTheta = (entity.id % 2 ? 1 : -1) * Math.PI;
      }
      if (Math.abs(dTheta) > 1e-7) {
        const maxDelta = Math.sign(dTheta) * Math.min(Math.abs(dTheta), rem / rSafe);
        for (const frac of [1, 0.5, 0.25]) {
          const theta = theta0 + maxDelta * frac;
          const cand = {
            x: blocker.x + Math.cos(theta) * rSafe,
            y: blocker.y + Math.sin(theta) * rSafe,
          };
          if (distance(before, cand) <= step + 1e-9 && !refused(cand)) {
            entity.position = cand;
            return distance(before, cand) > 1e-6 ? 'moved' : 'blocked';
          }
        }
      }
    }
  }

  if (hitLegal && hitDist > 1e-6) {
    entity.position = hit;
    return 'moved';
  }
  entity.position = before;
  return 'blocked';
}

/**
 * Grid path following with repathing on dynamic obstruction or lack of
 * progress. Returns true once the destination (or its nearest reachable
 * tile) is reached.
 */
/**
 * A step straight at the destination, off the grid's path. A walker standing
 * inside a footprint — the final approach and the separation nudge both move in
 * continuous space — must be able to step out again, so a tile it is already on
 * never stops it. Stepping *into* one is what it may not do: a wood is not
 * something to walk through, and neither is a wall. There it stops where it
 * stands, and reporting arrival is how the caller learns to give up rather than
 * walking on the spot forever.
 */
function moveDirect(
  state: GameState, grid: NavGrid, entity: Entity, destination: Point, speed: number, onPath = false,
): boolean {
  const from = tileOf(entity.position);
  const before = { ...entity.position };
  const arrived = moveToward(entity, destination, speed);
  const tileRefused = (p: Point): boolean => {
    const to = tileOf(p);
    return (to.x !== from.x || to.y !== from.y) && isBlocked(grid, to.x, to.y) && !isBlocked(grid, from.x, from.y);
  };
  if ((state.solidResourceVersion ?? 0) >= 2) {
    const piles = solidPilesFor(state);
    if (violatesSolidPile(piles, entity.position.x, entity.position.y, entity.radius)
      && !violatesSolidPile(piles, before.x, before.y, entity.radius)) {
      const destTile = tileOf(destination);
      const canSkirt = onPath || (distance(before, destination) <= 1.5
        && !isBlocked(grid, destTile.x, destTile.y)
        && !violatesSolidPile(piles, destination.x, destination.y, entity.radius));
      const outcome = resolveSolidPileStep(
        piles, entity, before, entity.position, destination, speed * TICK_SECONDS, canSkirt,
        p => tileRefused(p) || violatesSolidPile(piles, p.x, p.y, entity.radius),
      );
      if (!canSkirt) return true;
      if (outcome === 'blocked') return !onPath;
      return distance(entity.position, destination) <= 1e-6;
    }
  }
  if (tileRefused(entity.position)) {
    entity.position = before;
    return true;
  }
  return arrived;
}

/**
 * The final approach straight at an interaction target whose footprint
 * blocks the grid, stopping at the water's edge: a footprint may be walked
 * into, the ground under it may not be if the walker cannot stand there. A
 * villager casting for a fish stops on the bank, and a boat unloading at the
 * dock stays off the sand (the dock straddles both). Returns true when the
 * walker is as close as the ground lets it come.
 */
function moveTowardOnGround(state: GameState, entity: Entity, target: Point, speed: number): boolean {
  const layer = terrainLayer(state, restrictionOf(rulesForPlayer(state, entity.owner), entity), entity.owner);
  const piles = (state.solidResourceVersion ?? 0) >= 2 ? solidPilesFor(state) : undefined;
  const before = { ...entity.position };
  const outsidePiles = !!piles && !violatesSolidPile(piles, before.x, before.y, entity.radius);
  const refused = (p: Point): boolean => {
    const tile = tileOf(p);
    if (tile.x < 0 || tile.y < 0 || tile.x >= state.width || tile.y >= state.height
      || layer[tile.y * state.width + tile.x] === 1) return true;
    return outsidePiles && violatesSolidPile(piles!, p.x, p.y, entity.radius);
  };
  const arrived = moveToward(entity, target, speed);
  if (!refused(entity.position)) return arrived;
  if (outsidePiles && violatesSolidPile(piles!, entity.position.x, entity.position.y, entity.radius)) {
    const canSkirt = !violatesSolidPile(piles!, target.x, target.y, entity.radius);
    const outcome = resolveSolidPileStep(
      piles!, entity, before, entity.position, target, speed * TICK_SECONDS, canSkirt, refused,
    );
    if (!canSkirt) return true;
    if (outcome === 'moved') return distance(entity.position, target) <= 1e-6;
  }
  // The straight line leaves the ground: slide along the bank instead, one
  // axis at a time, which is what brings a caster to the corner of its tile
  // nearest the fish rather than leaving it a step short on the diagonal.
  const step = speed * TICK_SECONDS;
  for (const axis of ['x', 'y'] as const) {
    const delta = target[axis] - before[axis];
    if (Math.abs(delta) < 1e-9) continue;
    const slid = { ...before, [axis]: before[axis] + Math.sign(delta) * Math.min(step, Math.abs(delta)) };
    if (!refused(slid)) {
      entity.position = slid;
      return false;
    }
  }
  entity.position = before;
  return true;
}

function moveAlong(state: GameState, grid: NavGrid, entity: Entity, destination: Point, speed: number, directRange = 0): boolean {
  speed += infantryCrewCount(state, entity) * (unitRulesForEntity(state, entity).infantryCrew?.speed ?? 0);
  if (!locomotionObserver) return moveAlongStep(state, grid, entity, destination, speed, directRange);
  const from = { ...entity.position };
  const arrived = moveAlongStep(state, grid, entity, destination, speed, directRange);
  notifyMotionObserver(locomotionObserver, state, { entityId: entity.id, from, to: { ...entity.position },
    budget: speed * TICK_SECONDS, activity: entity.activity });
  return arrived;
}

function moveAlongStep(state: GameState, grid: NavGrid, entity: Entity, destination: Point, speed: number, directRange: number): boolean {
  // Final approach straight at an interaction target whose footprint blocks
  // the grid; the caller's range check stops movement at its edge.
  if (directRange > 0 && distance(entity.position, destination) <= directRange) {
    return moveTowardOnGround(state, entity, destination, speed);
  }
  const goalChanged = !entity.pathGoal ||
    Math.abs(entity.pathGoal.x - destination.x) > 0.5 || Math.abs(entity.pathGoal.y - destination.y) > 0.5;
  const routing = grid.routing ?? grid;
  const nextBlocked = entity.path?.length
    ? isBlocked(routing, Math.floor(entity.path[0].x), Math.floor(entity.path[0].y))
    : false;
  if (goalChanged || nextBlocked || !entity.path || (entity.stuckTicks ?? 0) > 30) {
    let path = findPath(routing, entity.position, destination);
    // When nearestFreeTile picks an enclosed pocket on one face of a building
    // (e.g. between a TC, monastery and house), route to any accessible face
    // within interaction range instead of slamming into the blocking house (#370).
    const v20Motion = (state.solidResourceVersion ?? 0) >= 2;
    if (v20Motion && directRange > 0
      && (!path || distance(path[path.length - 1], destination) > directRange)) {
      const tightRange = Math.max(1.5, directRange - 0.6);
      const detour = findPathWithinRange(routing, entity.position, destination, tightRange)
        ?? findPathWithinRange(routing, entity.position, destination, directRange);
      if (detour) path = detour;
    }
    entity.path = v20Motion && state.controlFeelVersion && entity.order.kind === 'move' && directRange === 0
      ? offsetFormationWaypoints(routing, path, destination, entity.radius)
      : path;
    entity.pathGoal = { ...destination };
    entity.stuckTicks = 0;
    if (!entity.path) {
      // No path at all now means the walker is boxed in on its own tile —
      // the final approach and the separation nudge both move in continuous
      // space, so a unit can end up inside a tree cluster it cannot step out
      // of. It goes straight at its destination until it is out again, which
      // is how it got in.
      clearPath(entity);
      return moveDirect(state, grid, entity, destination, speed);
    }
  }
  const before = { ...entity.position };
  while (entity.path.length && distance(entity.position, entity.path[0]) <= 0.12) entity.path.shift();
  if (!entity.path.length) {
    const tile = tileOf(destination);
    // The grid took us as far as it can. Either the destination is walkable
    // and we step onto it, or it is a footprint and the caller's own range
    // check stops us at its edge — but if we are still far from it, the grid
    // ran out early (a pocket) and the rest of the gap closes directly, which
    // is how the walker got in there in the first place.
    const far = distance(entity.position, destination) > Math.max(directRange, 1.5);
    const arrivedExactly = !isBlocked(grid, tile.x, tile.y) || far
      ? moveDirect(state, grid, entity, destination, speed)
      : true;
    if (arrivedExactly) clearPath(entity);
    return arrivedExactly;
  }
  moveDirect(state, grid, entity, entity.path[0], speed, true);
  if (distance(before, entity.position) < speed * TICK_SECONDS * 0.5) {
    entity.stuckTicks = (entity.stuckTicks ?? 0) + 1;
  } else {
    entity.stuckTicks = 0;
  }
  return false;
}

const inRange = (entity: Entity, target: Entity, margin = 0.15): boolean =>
  distance(entity.position, target.position) <= entity.radius + target.radius + margin;

/**
 * What a unit fights with at this moment. A siege engine that has to be set up
 * is two DAT units, and only one of them has an attack: a packed trebuchet
 * carries nothing and an unpacked one carries the whole of it, so the answer
 * depends on the entity and not only on its kind (issue #28).
 */
function combatOf(state: GameState, entity: Entity, target?: Entity): {
  attacks: AttackValue[]; range: number; minRange: number;
  reloadSeconds: number; releaseSeconds: number;
  projectileSpeed?: number; launchHeight?: number;
  volley?: UnitRules['volley']; alternate?: boolean;
} & Shot {
  const rules = unitRulesForEntity(state, entity);
  const alt = rules.alternateAttack;
  const targetClass = alt && target && isUnit(target.kind) ? unitRulesForEntity(state, target).datClass : undefined;
  const alternate = alt && (target ? (entity.charge ?? alt.maximum) + 1e-9 >= alt.maximum
    && (!alt.unitTargetsOnly || (isUnit(target.kind) && targetClass !== 13 && !unitRulesForEntity(state, target).unpacked))
    && !inRange(entity, target, Math.max(rules.minRange ?? 0, alt.minRange))
    : entity.attackWeapon === 'alternate');
  if (alt && alternate) {
    const p = alt.projectile, range = (rules.range ?? 0) + alt.rangeModifier;
    return { attacks: p.attacks, range, minRange: Math.max(rules.minRange ?? 0, alt.minRange),
      reloadSeconds: rules.attackReloadSeconds, releaseSeconds: alt.releaseSeconds,
      projectileSpeed: p.speed, launchHeight: rules.launchHeight, art: p.key,
      blastRadius: p.blastRadius, blastAttackLevel: p.blastAttackLevel,
      accuracyPercent: p.accuracyPercent, accuracyDispersion: p.accuracyDispersion,
      piercing: p.piercing, piercingRange: p.piercing ? range : undefined,
      interceptRadius: p.interceptRadius,
      ignoresArmor: p.ignoresArmor,
      volley: { count: alt.count, intervalSeconds: alt.intervalSeconds, secondary: p }, alternate: true };
  }
  const setup = rules.unpacked;
  if (setup) {
    return entity.unpacked
      ? { ...setup, reloadSeconds: setup.attackReloadSeconds, releaseSeconds: setup.attackReleaseSeconds }
      : {
        attacks: [], range: 0, minRange: 0,
        reloadSeconds: rules.attackReloadSeconds, releaseSeconds: rules.attackReleaseSeconds,
      };
  }
  let volley = rules.volley;
  if (!volley && state.rules.origin === 'fallback') {
    const bulkDefaults = DEFAULT_BULK_VOLLEY[entity.kind];
    if (bulkDefaults) {
      volley = {
        count: bulkDefaults.count,
        intervalSeconds: bulkDefaults.intervalSeconds,
        bulk: bulkDefaults.bulk,
        spawnArea: bulkDefaults.spawnArea,
        secondary: {
          key: rules.projectileArt ?? 'mangonel-stone',
          speed: rules.projectileSpeed ?? 3.5,
          attacks: [],
          blastRadius: 0,
          blastAttackLevel: 3,
          accuracyPercent: 100,
          accuracyDispersion: 0,
        },
      };
    }
  }
  return {
    attacks: rules.infantryCrew ? rules.attacks.map(attack => attack.class === 11
      ? { ...attack, amount: attack.amount + infantryCrewCount(state, entity) * rules.infantryCrew!.buildingAttack }
      : attack) : rules.attacks,
    range: rules.range ?? 0,
    minRange: rules.minRange ?? 0,
    reloadSeconds: rules.attackReloadSeconds,
    releaseSeconds: entity.attackAnimation === 1
      ? rules.secondAttackReleaseSeconds ?? rules.attackReleaseSeconds : rules.attackReleaseSeconds,
    projectileSpeed: rules.projectileSpeed,
    piercing: rules.piercing,
    interceptRadius: rules.interceptRadius,
    ignoresArmor: !!((rules.abilityFlags ?? 0) & 1),
    piercingRange: rules.piercing ? (rules.range ?? 0) + 3 : undefined,
    launchHeight: rules.launchHeight,
    blastRadius: rules.blastRadius,
    blastDamage: rules.blastDamage,
    blastAttackLevel: rules.blastAttackLevel,
    accuracyPercent: rules.accuracyPercent,
    accuracyDispersion: rules.accuracyDispersion,
    volley,
  };
}

/**
 * How far into its current swing an attacker is, in seconds, or undefined when
 * it is not mid-swing or mid-reload. The view runs the attack animation off
 * this rather than its own clock, so the arm and the stone agree: the
 * projectile leaves at `releaseSeconds`, which is the DAT's `frame_delay`
 * frames into the animation, and a trebuchet's 2.2 seconds of art are
 * followed by 7.8 of standing rather than four more swings (issue #72). The
 * numbers are the same ones the swing itself uses above.
 */
export function swingSeconds(state: GameState, entity: Entity): number | undefined {
  if (entity.activity !== 'attacking') return undefined;
  let releaseSeconds: number;
  let reloadSeconds: number;
  if (isBuilding(entity.kind)) {
    const attack = buildingRulesForEntity(state, entity).attack;
    if (!attack) return undefined;
    releaseSeconds = attack.releaseSeconds;
    reloadSeconds = attack.reloadSeconds;
  } else {
    const rules = unitRulesForEntity(state, entity);
    const combat = combatOf(state, entity);
    if (entity.attackWeapon === 'alternate' || (!rules.hunt && !rules.alternateAttack)) {
      releaseSeconds = combat.releaseSeconds ?? rules.attackReleaseSeconds;
    } else {
      let target: Entity | undefined;
      if ('targetId' in entity.order) {
        const targetId = (entity.order as { targetId: number }).targetId;
        if (typeof state.width === 'number' && typeof state.height === 'number') {
          const nonRes = getSpatialEntities(state).nonResRefs;
          for (let i = 0, len = nonRes.length; i < len; i++) {
            if (nonRes[i].id === targetId) { target = nonRes[i]; break; }
          }
        }
        if (!target) target = findEntity(state, targetId);
      }
      releaseSeconds = attackProfile(state, entity, target).releaseSeconds ?? rules.attackReleaseSeconds;
    }
    reloadSeconds = combat.reloadSeconds;
  }
  const releaseTicks = Math.max(1, Math.round(releaseSeconds * TICKS_PER_SECOND));
  const cooldownTicks = Math.max(1, Math.round(reloadSeconds * TICKS_PER_SECOND) - releaseTicks);
  if (entity.attackWindup !== undefined) return (releaseTicks - entity.attackWindup) * TICK_SECONDS;
  if (entity.attackCooldown !== undefined) {
    return (releaseTicks + cooldownTicks - entity.attackCooldown) * TICK_SECONDS;
  }
  return undefined;
}

/**
 * What a shooter's shot carries besides its damage: how likely it is to be
 * aimed true, how far off it lands when it is not, and what its blast may
 * hurt. All four are the DAT's own fields on the shooter.
 */
interface Shot {
  blastDamage?: number;
  ignoresArmor?: boolean;
  interceptRadius?: number;
  art?: string;
  piercing?: UnitRules['piercing'];
  piercingRange?: number;
  blastRadius?: number;
  blastAttackLevel?: number;
  accuracyPercent?: number;
  accuracyDispersion?: number;
  /** Optional launch-origin override for fanned/scattered simultaneous salvos (#467). */
  origin?: Point;
  /** Optional aim override for scattered bulk secondary projectiles (#467). */
  aim?: Point;
}

/** Melee units close to contact; ranged ones stop at their weapon range. */
/**
 * How a unit fights this particular target. A villager swings a tool at
 * anything that can hit back and looses an arrow at game: the DAT keeps the
 * hunter as its own unit with a three-tile reach and a projectile the plain
 * villager has neither of, which is the whole reason a hunt catches a deer
 * that is walking away.
 */
function attackProfile(
  state: GameState, entity: Entity, target: Entity | undefined,
): { range: number; projectileSpeed?: number; launchHeight?: number; releaseSeconds?: number } {
  if (!isUnit(entity.kind)) {
    const attack = buildingRulesForEntity(state, entity).attack;
    return {
      range: attack?.range ?? 0,
      projectileSpeed: attack?.projectileSpeed,
      launchHeight: attack?.launchHeight,
      releaseSeconds: attack?.releaseSeconds,
    };
  }
  const rules = unitRulesForEntity(state, entity);
  if (rules.hunt && target && isAnimal(target.kind, rulesForPlayer(state, target.owner))) return { ...rules.hunt };
  const combat = combatOf(state, entity, target);
  return {
    range: combat.range,
    projectileSpeed: combat.projectileSpeed,
    launchHeight: combat.launchHeight,
    releaseSeconds: combat.releaseSeconds,
  };
}

function attackRange(state: GameState, entity: Entity, target?: Entity): number {
  return attackProfile(state, entity, target).range;
}

const inAttackRange = (state: GameState, entity: Entity, target: Entity): boolean =>
  inRange(entity, target, 0.35 + attackRange(state, entity, target));

/**
 * Nearer than a shooter's minimum range, where its shot has nowhere to go.
 * A tower has one too -- the DAT gives a watch tower and a castle a tile of it
 * -- which is exactly what Murder Holes exists to take away.
 */
function tooClose(state: GameState, entity: Entity, target: Entity): boolean {
  const minimum = isBuilding(entity.kind)
    ? buildingRulesForEntity(state, entity).attack?.minRange ?? 0
    : combatOf(state, entity, target).minRange;
  return minimum > 0 && inRange(entity, target, minimum);
}

const interactionRange = (target: Entity): number => target.radius + 1.6;

/**
 * How far a worker looks for more of the same when what it was working runs
 * out. A villager sees four tiles; three times that is about the width of one
 * forest clump, which is the point — step to the next tree, not walk across
 * the map to a bush somebody scouted an hour ago.
 */
function autoContinueRange(state: GameState, entity: Entity): number {
  const los = isUnit(entity.kind) ? unitRulesForEntity(state, entity).lineOfSight : 0;
  return los * 3;
}

/**
 * Whether anything can stand next to a node to work it. A wood is a solid
 * clump of tiles, so the trees inside it are nobody's to cut until the ones
 * around them come down. Test outside the whole footprint: a deep fish has
 * radius 1, so the four tiles beside its centre can all be the fish itself.
 */
function hasElbowRoom(grid: NavGrid, node: Entity): boolean {
  const x = Math.floor(node.position.x);
  const y = Math.floor(node.position.y);
  if (!isBlocked(grid, x, y)) return true;
  const half = halfExtent(node);
  const minX = Math.floor(node.position.x - half.x + 1e-6);
  const maxX = Math.ceil(node.position.x + half.x - 1e-6) - 1;
  const minY = Math.floor(node.position.y - half.y + 1e-6);
  const maxY = Math.ceil(node.position.y + half.y - 1e-6) - 1;
  for (let xx = minX; xx <= maxX; xx++) {
    if (!isBlocked(grid, xx, minY - 1) || !isBlocked(grid, xx, maxY + 1)) return true;
  }
  for (let yy = minY; yy <= maxY; yy++) {
    if (!isBlocked(grid, minX - 1, yy) || !isBlocked(grid, maxX + 1, yy)) return true;
  }
  return false;
}

/**
 * What to work next when the current node is spent: the nearest thing of the
 * same kind first — another sheep after a sheep, the next tree in the wood —
 * and only then anything else yielding the same resource. Nothing the owner
 * cannot presently see counts, however close, and nothing beyond
 * `autoContinueRange`; a worker with nothing in reach goes idle and waits to
 * be told, which is the honest answer and what AoE2 does.
 */
function ecoPlaytestV20(state: GameState): boolean {
  return !!state.controlFeelVersion && (state.solidResourceVersion ?? 0) >= 2;
}

const herdableKindsByRules = new WeakMap<GameRules, Set<string>>();
const animalKindsByRules = new WeakMap<GameRules, Set<string>>();
let lastHerdRules: GameRules | undefined;
let lastHerdSet: Set<string> | undefined;
let lastAnimalRules: GameRules | undefined;
let lastAnimalSet: Set<string> | undefined;

function allHerdableKinds(rules: GameRules): Set<string> {
  if (rules === lastHerdRules && lastHerdSet !== undefined) return lastHerdSet;
  let set = herdableKindsByRules.get(rules);
  if (set === undefined) {
    set = new Set<string>();
    const scanUnits = (r: Pick<GameRules, 'units'>) => {
      for (const kind of Object.keys(r.units)) {
        const u = r.units[kind as UnitKind];
        if (u && u.herdRange !== undefined && isAnimal(kind as Entity['kind'], r)) set!.add(kind);
      }
    };
    scanUnits(rules);
    if (rules.civilizations) {
      for (const civ of Object.values(rules.civilizations)) scanUnits(civ);
    }
    herdableKindsByRules.set(rules, set);
  }
  lastHerdRules = rules;
  lastHerdSet = set;
  return set;
}

function allAnimalKinds(rules: GameRules): Set<string> {
  if (rules === lastAnimalRules && lastAnimalSet !== undefined) return lastAnimalSet;
  let set = animalKindsByRules.get(rules);
  if (set === undefined) {
    set = new Set<string>(['sheep', 'deer', 'boar']);
    const scanUnits = (r: Pick<GameRules, 'units'>) => {
      for (const kind of Object.keys(r.units)) {
        if (isAnimal(kind as Entity['kind'], r)) set!.add(kind);
      }
    };
    scanUnits(rules);
    if (rules.civilizations) {
      for (const civ of Object.values(rules.civilizations)) scanUnits(civ);
    }
    animalKindsByRules.set(rules, set);
  }
  lastAnimalRules = rules;
  lastAnimalSet = set;
  return set;
}

/** Whether `kind` is a livestock/herdable animal (e.g. sheep, Inca llama). */
function isHerdableKind(state: GameState, owner: Entity['owner'], kind: Entity['kind'] | undefined): boolean {
  if (!kind || kind === 'resource' || isBuilding(kind)) return false;
  if (!allHerdableKinds(state.rules).has(kind)) return false;
  const rules = rulesForPlayer(state, owner);
  const ownUnit = rules.units[kind as UnitKind];
  if (ownUnit) return isAnimal(kind, rules) && ownUnit.herdRange !== undefined;
  if (state.rules.civilizations) {
    for (const civ of Object.values(state.rules.civilizations)) {
      const unit = civ.units[kind as UnitKind];
      if (unit) return isAnimal(kind, civ) && unit.herdRange !== undefined;
    }
  }
  return false;
}

/** Whether `entity` is a living herdable animal (never a slaughtered carcass,
 * huntable, regular unit, or building). Shared by sim targeting and UI cues. */
export function isLivingHerdable(
  state: ReadonlyGameState,
  entity: Pick<Entity, 'dead' | 'owner' | 'kind'>,
): boolean {
  return !entity.dead && isHerdableKind(state as GameState, entity.owner, entity.kind);
}

function animalRulesFor(state: GameState, owner: Entity['owner'], kind: Entity['kind']) {
  const own = rulesForPlayer(state, owner).units[kind as AnimalKind];
  if (own) return own;
  if (state.rules.civilizations) {
    for (const civ of Object.values(state.rules.civilizations)) {
      const unit = civ.units[kind as AnimalKind];
      if (unit) return unit;
    }
  }
  return undefined;
}

function nextToWork(
  state: GameState, grid: NavGrid, entity: Entity, resource: ResourceKind,
  was: Entity['kind'] | undefined, origin: Point = entity.position,
): Entity | undefined {
  const range = autoContinueRange(state, entity);
  const owner = entity.owner as PlayerId;
  const px = origin.x;
  const py = origin.y;
  const v20 = ecoPlaytestV20(state);
  const wasHerdable = v20 && (isHerdableKind(state, owner, was) || (!was && entity.carrying?.task === 'shepherd'));
  let best: Entity | undefined;
  let bestKey = Infinity;
  const evalCandidate = (candidate: Entity): void => {
    if (candidate.resourceKind !== resource || (candidate.amount ?? 0) <= 0) return;
    const dx = candidate.position.x - px;
    if (dx > range || dx < -range) return;
    const dy = candidate.position.y - py;
    if (dy > range || dy < -range) return;
    const animal = candidate.kind !== 'resource' && isAnimal(candidate.kind, rulesForPlayer(state, candidate.owner));
    if (candidate.dead && !animal) return;
    if (!isGatherable(state, candidate, entity)) return;
    // A claimed herdable is an asset its owner walked home, not a pile
    // anybody may wander onto. Carrying on from a bush onto the flock spends
    // it without being asked (issue #21); carrying on from one herdable to the
    // next (including sheep <-> Inca llama, #429) is the same job and stays,
    // and a carcass is already spent.
    const candidateHerdable = v20 && animal && isHerdableKind(state, candidate.owner, candidate.kind);
    const sameKind = candidate.kind === was || (wasHerdable && candidateHerdable);
    if (animal && !candidate.dead && !sameKind) return;
    const d = Math.hypot(dx, dy);
    if (d > range) return;
    if (!isEntityVisible(state, owner, candidate)) return;
    if (!hasElbowRoom(grid, candidate)) return;
    // Same kind first, then distance. Adding a whole range to everything else
    // orders the two groups without a second pass, and ids break exact ties so
    // two runs of the same match choose the same thing.
    // Finish a carcass before opening another live animal. When the old one
    // runs out, follow a fellow worker's next animal rather than each killing
    // whichever member of the flock happens to be closest (#85).
    const alreadyWorked = animal && nonResourcesOf(state).some(worker =>
      worker.owner === entity.owner && !worker.dead && worker.order.kind === 'gather'
      && worker.order.targetId === candidate.id);
    const herdPriority = animal ? candidate.dead ? 0 : alreadyWorked ? 1 : 2 : 0;
    const key = d + (sameKind ? 0 : 4 * (range + 1)) + herdPriority * (range + 1);
    if (key < bestKey - 1e-9 || (Math.abs(key - bestKey) <= 1e-9 && best && candidate.id < best.id)) {
      best = candidate;
      bestKey = key;
    }
  };
  const entities = state.entities;
  if (entities.length > 128 && state.width > 0 && state.height > 0 && Number.isFinite(range)) {
    const spatial = getSpatialEntities(state);
    const { nonResRefs, tileHead, resNext, resRefs } = spatial;
    for (let m = 0, mLen = nonResRefs.length; m < mLen; m++) evalCandidate(nonResRefs[m]);
    const x0 = Math.max(0, Math.floor(px - range));
    const x1 = Math.min(state.width - 1, Math.floor(px + range));
    const y0 = Math.max(0, Math.floor(py - range));
    const y1 = Math.min(state.height - 1, Math.floor(py + range));
    const w = state.width;
    for (let y = y0; y <= y1; y++) {
      const row = y * w;
      for (let x = x0; x <= x1; x++) {
        for (let k = tileHead[row + x]; k !== -1; k = resNext[k]) evalCandidate(resRefs[k]);
      }
    }
    return best;
  }
  for (let i = 0, len = entities.length; i < len; i++) evalCandidate(entities[i]);
  return best;
}

/** #79's construction continuation is narrower than food drop-off acceptance:
 * drop-off buildings recruit wood/gold/stone/forager/farmer tasks that list
 * the completed building in their DAT `dropSites` (#430: includes Inca
 * Settlement and Town Center, while still excluding hunters, shepherds and
 * fishermen). */
function workAfterBuilding(state: GameState, grid: NavGrid, builder: Entity, site: Entity): Entity | undefined {
  const v20 = ecoPlaytestV20(state);
  if (builder.dead || builder.kind !== 'villager' || builder.owner !== site.owner
    || (builder.activity !== 'building' && !(v20 && builder.activity === 'moving'))
    || builder.orderQueue?.length) return;
  let takesTree = false;
  let takesGold = false;
  let takesStone = false;
  let takesBerries = false;
  let takesFarm = false;
  if (!v20) {
    if (site.kind !== 'lumber-camp' && site.kind !== 'mining-camp' && site.kind !== 'mill') return;
    takesTree = site.kind === 'lumber-camp';
    takesGold = site.kind === 'mining-camp';
    takesStone = site.kind === 'mining-camp';
    takesBerries = site.kind === 'mill';
    takesFarm = site.kind === 'mill';
  } else {
    const rules = rulesForPlayer(state, builder.owner);
    const siteKind = site.kind as BuildingKind;
    const siteAccepts = (site.convertedBuildingRules ?? rules.buildings[siteKind]).accepts;
    const acceptsTask = (task: 'lumberjack' | 'goldminer' | 'stonemason' | 'forager' | 'farmer', res: ResourceKind): boolean =>
      siteAccepts.includes(res) && (rules.villagerGather[task].dropSites?.includes(siteKind) ?? false);
    takesTree = acceptsTask('lumberjack', 'wood');
    takesGold = acceptsTask('goldminer', 'gold');
    takesStone = acceptsTask('stonemason', 'stone');
    takesBerries = acceptsTask('forager', 'food');
    takesFarm = acceptsTask('farmer', 'food');
    if (!takesTree && !takesGold && !takesStone && !takesBerries && !takesFarm) return;
  }
  const range = autoContinueRange(state, builder);
  const bx = builder.position.x;
  const by = builder.position.y;
  const owner = builder.owner as PlayerId;
  const checkSiteRange = v20 && builder.activity === 'moving';
  const sx = site.position.x;
  const sy = site.position.y;
  // Building foundations have 0 LOS until completion (`lineOfSightOf`), and
  // `updateVisibility` runs later in this tick. When the builder itself has
  // live vision, include tiles inside the just-completed building's own LOS
  // circle so builders standing on the far side of a 3x3 Settlement or 4x4 TC
  // see resources sitting right beside the opposite edge (#430).
  const siteLos = v20 && isTileVisible(state, owner, Math.floor(bx), Math.floor(by))
    ? lineOfSightOf(state, site)
    : 0;
  const siteLosSq = siteLos * siteLos;
  let solidCtx: ReturnType<typeof solidContext> | undefined;
  let best: Entity | undefined;
  let bestDistance = Infinity;
  const evalCandidate = (candidate: Entity): void => {
    if (candidate.dead || (candidate.amount ?? 0) <= 0) return;
    const dx = candidate.position.x - bx;
    if (dx > range || dx < -range) return;
    const dy = candidate.position.y - by;
    if (dy > range || dy < -range) return;
    const node = candidate.kind === 'resource' ? nodeOf(candidate) : undefined;
    const appropriate = node === 'tree' ? takesTree
      : node === 'gold' ? takesGold
      : node === 'stone' ? takesStone
      : node === 'berries' ? takesBerries
      : candidate.kind === 'farm' ? takesFarm
      : false;
    if (!appropriate || !isGatherable(state, candidate, builder)) return;
    let visible = isEntityVisible(state, owner, candidate);
    if (!visible && siteLos > 0) {
      const rx = Math.floor(candidate.position.x) + 0.5 - sx;
      const ry = Math.floor(candidate.position.y) + 0.5 - sy;
      visible = rx * rx + ry * ry <= siteLosSq;
    }
    if (!visible || !hasElbowRoom(grid, candidate)) return;
    const d = Math.hypot(dx, dy);
    if (d > range) return;
    if (checkSiteRange && Math.hypot(candidate.position.x - sx, candidate.position.y - sy) > range) return;
    if (v20 && solidNodeOf(candidate, state.solidResourceVersion)) {
      solidCtx ??= solidContext(state);
      if (!solidWorkStanding(state, grid, builder, candidate, solidCtx)) return;
    }
    if (d < bestDistance - 1e-9 || (Math.abs(d - bestDistance) <= 1e-9 && best && candidate.id < best.id)) {
      best = candidate;
      bestDistance = d;
    }
  };
  const entities = state.entities;
  if (entities.length > 128 && state.width > 0 && state.height > 0 && Number.isFinite(range)) {
    const spatial = getSpatialEntities(state);
    const { nonResRefs, tileHead, resNext, resRefs } = spatial;
    for (let m = 0, mLen = nonResRefs.length; m < mLen; m++) evalCandidate(nonResRefs[m]);
    const x0 = Math.max(0, Math.floor(bx - range));
    const x1 = Math.min(state.width - 1, Math.floor(bx + range));
    const y0 = Math.max(0, Math.floor(by - range));
    const y1 = Math.min(state.height - 1, Math.floor(by + range));
    const w = state.width;
    for (let y = y0; y <= y1; y++) {
      const row = y * w;
      for (let x = x0; x <= x1; x++) {
        for (let k = tileHead[row + x]; k !== -1; k = resNext[k]) evalCandidate(resRefs[k]);
      }
    }
    return best;
  }
  for (let i = 0, len = entities.length; i < len; i++) evalCandidate(entities[i]);
  return best;
}

/** Maximum center-to-center distance (tiles) a builder scans from either its
 * own position or the just-completed building for another unfinished own
 * foundation of any compatible building type (#454). */
const BUILD_CONTINUE_RANGE = 10;

/** Nearest visible unfinished own building foundation of any compatible kind
 * within `BUILD_CONTINUE_RANGE` of `builder` or the just-finished `site` (#454). */
function nearbyFoundation(state: GameState, site: Entity, builder: Entity): Entity | undefined {
  if (builder.dead || builder.owner === 0 || builder.owner !== site.owner) return undefined;
  const owner = builder.owner as PlayerId;
  const ownerRules = rulesForPlayer(state, owner);
  const range = Math.min(BUILD_CONTINUE_RANGE, autoContinueRange(state, builder));
  let best: Entity | undefined;
  let bestDistance = Infinity;
  const blds = buildingsOf(state);
  for (let i = 0, len = blds.length; i < len; i++) {
    const candidate = blds[i];
    if (candidate.dead || candidate.owner !== owner || candidate.id === site.id) continue;
    if (!isBuilding(candidate.kind)) continue;
    if (candidate.buildProgress === undefined || candidate.buildProgress >= 1) continue;
    const neededBuilder = ownerRules.buildings[candidate.kind]?.builderKind ?? 'villager';
    if (builder.kind !== neededBuilder) continue;
    if (!isEntityVisible(state, owner, candidate)) continue;
    const dBuilder = distance(builder.position, candidate.position);
    const dSite = distance(site.position, candidate.position);
    if (dBuilder > range && dSite > range) continue;
    if (dBuilder < bestDistance - 1e-9 || (Math.abs(dBuilder - bestDistance) <= 1e-9 && best && candidate.id < best.id)) {
      best = candidate;
      bestDistance = dBuilder;
    }
  }
  return best;
}

/** Nearest visible unfinished own farm foundation within gather-continuation
 * range of `builder` or the just-finished `site` (#436). Unlike `adjacentSite`,
 * this bridges farms placed on opposite sides of a TC/Mill/Settlement. */
function nearbyFarmFoundation(state: GameState, site: Entity, builder: Entity): Entity | undefined {
  const range = autoContinueRange(state, builder);
  const owner = builder.owner as PlayerId;
  let best: Entity | undefined;
  let bestDistance = Infinity;
  const blds = buildingsOf(state);
  for (let i = 0, len = blds.length; i < len; i++) {
    const candidate = blds[i];
    if (candidate.dead || candidate.kind !== 'farm' || candidate.owner !== owner
      || candidate.buildProgress === undefined || candidate.id === site.id) continue;
    if (!isEntityVisible(state, owner, candidate)) continue;
    const dBuilder = distance(builder.position, candidate.position);
    const dSite = distance(site.position, candidate.position);
    if (dBuilder > range && dSite > range) continue;
    if (dBuilder < bestDistance - 1e-9 || (Math.abs(dBuilder - bestDistance) <= 1e-9 && best && candidate.id < best.id)) {
      best = candidate;
      bestDistance = dBuilder;
    }
  }
  return best;
}

/** Nearest visible unoccupied completed own farm within gather-continuation
 * range of `builder` or `origin` (#436). */
function nearbyFreeFarmForBuilder(state: GameState, builder: Entity, origin: Point): Entity | undefined {
  const range = autoContinueRange(state, builder);
  const owner = builder.owner as PlayerId;
  let best: Entity | undefined;
  let bestDistance = Infinity;
  const blds = buildingsOf(state);
  for (let i = 0, len = blds.length; i < len; i++) {
    const candidate = blds[i];
    if (candidate.kind !== 'farm' || !isGatherable(state, candidate, builder)
      || !isEntityVisible(state, owner, candidate)) continue;
    const dBuilder = distance(builder.position, candidate.position);
    const dOrigin = distance(origin, candidate.position);
    if (dBuilder > range && dOrigin > range) continue;
    if (dBuilder < bestDistance - 1e-9 || (Math.abs(dBuilder - bestDistance) <= 1e-9 && best && candidate.id < best.id)) {
      best = candidate;
      bestDistance = dBuilder;
    }
  }
  return best;
}

/**
 * Nearest completed building of the owner that accepts `resource`. Drop-site
 * buildings are what make mills and camps worth placing: they shorten the walk
 * for one resource each, while the town center still takes everything.
 */
const PERSISTENT_DENSE_LIMIT = 262144;
const PERSISTENT_FULL_RES_SCAN_LIMIT = 512;

interface PersistentEntityCache {
  entitiesRef: Entity[];
  entitiesLen: number;
  byIdArr: (Entity | undefined)[];
  indexByIdArr: Int32Array;
  maxDenseId: number;
  byIdOverflow: Map<number, Entity>;
  indexByIdOverflow: Map<number, number>;
  resources: Entity[];
  nonResources: Entity[];
  buildings: Entity[];
  deadResources: Entity[];
  dirtyResources: Entity[];
  resDirtyAll: boolean;
  lastStepTick: number;
  sentResLen: number;
  sentIdx: Int32Array;
  sentRef: (Entity | undefined)[];
  sentState: Uint8Array;
}
const persistentEntityCache = new WeakMap<GameState, PersistentEntityCache>();
let activeTickCache: PersistentEntityCache | undefined;

function nextDenseCap(needed: number): number {
  let cap = 4096;
  while (cap < needed && cap < PERSISTENT_DENSE_LIMIT) cap <<= 1;
  return cap > PERSISTENT_DENSE_LIMIT ? PERSISTENT_DENSE_LIMIT : cap;
}

function cacheSetEntity(cache: PersistentEntityCache, e: Entity, idx: number): void {
  const id = e.id;
  if (id >= 0 && id < PERSISTENT_DENSE_LIMIT && (id | 0) === id) {
    if (id >= cache.byIdArr.length) {
      const newCap = nextDenseCap(id + 1024);
      const oldLen = cache.byIdArr.length;
      cache.byIdArr.length = newCap;
      const nextIndex = new Int32Array(newCap);
      nextIndex.set(cache.indexByIdArr);
      nextIndex.fill(-1, oldLen);
      cache.indexByIdArr = nextIndex;
    }
    cache.byIdArr[id] = e;
    cache.indexByIdArr[id] = idx;
    if (id > cache.maxDenseId) cache.maxDenseId = id;
  } else {
    cache.byIdOverflow.set(id, e);
    cache.indexByIdOverflow.set(id, idx);
  }
}

function cacheGetById(cache: PersistentEntityCache, id: number): Entity | undefined {
  if (id >= 0 && id < cache.byIdArr.length && (id | 0) === id) return cache.byIdArr[id];
  return cache.byIdOverflow.size > 0 ? cache.byIdOverflow.get(id) : undefined;
}

function cacheGetIndexById(cache: PersistentEntityCache, id: number): number {
  if (id >= 0 && id < cache.indexByIdArr.length && (id | 0) === id) return cache.indexByIdArr[id];
  if (cache.indexByIdOverflow.size === 0) return -1;
  const idx = cache.indexByIdOverflow.get(id);
  return idx === undefined ? -1 : idx;
}

function resStateBits(e: Entity): number {
  return (e.dead ? 1 : 0) | ((e.hp <= 0 || (e.amount ?? 0) <= 0) ? 2 : 0);
}

function snapshotResourceSentinels(cache: PersistentEntityCache): void {
  const res = cache.resources;
  const n = res.length;
  cache.sentResLen = n;
  if (n <= PERSISTENT_FULL_RES_SCAN_LIMIT) return;
  const idxs = cache.sentIdx;
  idxs[0] = 0; idxs[1] = 1; idxs[2] = 2;
  idxs[3] = n >> 3; idxs[4] = n >> 2; idxs[5] = n >> 1;
  idxs[6] = (n * 3) >> 2; idxs[7] = n - 2; idxs[8] = n - 1;
  for (let s = 0; s < 9; s++) {
    const e = res[idxs[s]];
    cache.sentRef[s] = e;
    cache.sentState[s] = resStateBits(e);
  }
}

function verifyResourceSentinels(cache: PersistentEntityCache): boolean {
  const res = cache.resources;
  const n = res.length;
  if (n !== cache.sentResLen || n <= PERSISTENT_FULL_RES_SCAN_LIMIT) return false;
  const idxs = cache.sentIdx;
  for (let s = 0; s < 9; s++) {
    const e = res[idxs[s]];
    if (e !== cache.sentRef[s] || resStateBits(e) !== cache.sentState[s]) return false;
  }
  return true;
}

function markResourceDirty(state: GameState, entity: Entity): void {
  if (entity.kind !== 'resource') return;
  markResourceVisChanged(state, entity);
  const cache = activeTickState === state && activeTickCache !== undefined
    ? activeTickCache
    : persistentEntityCache.get(state);
  if (!cache) return;
  if (entity.dead) {
    if (!cache.deadResources.includes(entity)) cache.deadResources.push(entity);
  }
  if (!cache.dirtyResources.includes(entity)) cache.dirtyResources.push(entity);
}

function rebuildPersistentCache(state: GameState, existing?: PersistentEntityCache): PersistentEntityCache {
  const entities = state.entities;
  const len = entities.length;
  let maxId = 0;
  for (let i = 0; i < len; i++) {
    const id = entities[i].id;
    if (id > maxId && id < PERSISTENT_DENSE_LIMIT && (id | 0) === id) maxId = id;
  }
  let byIdArr: (Entity | undefined)[];
  let indexByIdArr: Int32Array;
  if (existing && existing.byIdArr.length > maxId) {
    byIdArr = existing.byIdArr;
    indexByIdArr = existing.indexByIdArr;
    const clearEnd = existing.maxDenseId + 1;
    for (let i = 0; i < clearEnd; i++) byIdArr[i] = undefined;
    indexByIdArr.fill(-1, 0, clearEnd);
  } else {
    const cap = nextDenseCap(maxId + 1024);
    byIdArr = new Array<Entity | undefined>(cap);
    indexByIdArr = new Int32Array(cap).fill(-1);
  }
  const byIdOverflow = existing ? existing.byIdOverflow : new Map<number, Entity>();
  const indexByIdOverflow = existing ? existing.indexByIdOverflow : new Map<number, number>();
  const resources = existing ? existing.resources : [];
  const nonResources = existing ? existing.nonResources : [];
  const buildings = existing ? existing.buildings : [];
  const deadResources = existing ? existing.deadResources : [];
  const dirtyResources = existing ? existing.dirtyResources : [];
  if (byIdOverflow.size > 0) byIdOverflow.clear();
  if (indexByIdOverflow.size > 0) indexByIdOverflow.clear();
  resources.length = 0;
  nonResources.length = 0;
  buildings.length = 0;
  deadResources.length = 0;
  dirtyResources.length = 0;
  const cache: PersistentEntityCache = existing ?? {
    entitiesRef: entities,
    entitiesLen: len,
    byIdArr,
    indexByIdArr,
    maxDenseId: -1,
    byIdOverflow,
    indexByIdOverflow,
    resources,
    nonResources,
    buildings,
    deadResources,
    dirtyResources,
    resDirtyAll: false,
    lastStepTick: -2,
    sentResLen: 0,
    sentIdx: new Int32Array(9),
    sentRef: new Array<Entity | undefined>(9),
    sentState: new Uint8Array(9),
  };
  cache.entitiesRef = entities;
  cache.entitiesLen = len;
  cache.byIdArr = byIdArr;
  cache.indexByIdArr = indexByIdArr;
  cache.maxDenseId = -1;
  cache.resDirtyAll = false;
  cache.sentResLen = 0;
  for (let i = 0; i < len; i++) {
    const e = entities[i];
    const id = e.id;
    if (id >= 0 && id < byIdArr.length && (id | 0) === id) {
      byIdArr[id] = e;
      indexByIdArr[id] = i;
      if (id > cache.maxDenseId) cache.maxDenseId = id;
    } else {
      byIdOverflow.set(id, e);
      indexByIdOverflow.set(id, i);
    }
    if (e.kind === 'resource') {
      resources.push(e);
      if (e.dead) deadResources.push(e);
      else if (e.hp <= 0 || (e.amount ?? 0) <= 0) dirtyResources.push(e);
    } else {
      nonResources.push(e);
      if (isBuilding(e.kind)) buildings.push(e);
    }
  }
  persistentEntityCache.set(state, cache);
  if (activeTickState === state) activeTickCache = cache;
  return cache;
}

function getPersistentCache(state: GameState): PersistentEntityCache {
  const entities = state.entities;
  if (
    activeTickState === state
    && activeTickCache !== undefined
    && activeTickCache.entitiesRef === entities
    && activeTickCache.entitiesLen === entities.length
  ) {
    return activeTickCache;
  }
  const cache = persistentEntityCache.get(state);
  if (!cache || cache.entitiesRef !== entities || entities.length < cache.entitiesLen) {
    return rebuildPersistentCache(state, cache);
  }
  if (entities.length > cache.entitiesLen) {
    for (let i = cache.entitiesLen, len = entities.length; i < len; i++) {
      const e = entities[i];
      cacheSetEntity(cache, e, i);
      if (e.kind === 'resource') {
        cache.resources.push(e);
        cache.resDirtyAll = true;
        if (e.dead) cache.deadResources.push(e);
        else if (e.hp <= 0 || (e.amount ?? 0) <= 0) cache.dirtyResources.push(e);
      } else {
        cache.nonResources.push(e);
        if (isBuilding(e.kind)) cache.buildings.push(e);
      }
    }
    cache.entitiesLen = entities.length;
  }
  if (activeTickState === state) activeTickCache = cache;
  return cache;
}

function findEntityVerified(state: GameState, id: number): Entity | undefined {
  let cache = getPersistentCache(state);
  const idx = cacheGetIndexById(cache, id);
  if (idx >= 0) {
    const entity = state.entities[idx];
    if (entity !== undefined && entity.id === id) return entity;
    cache = rebuildPersistentCache(state, cache);
    return cacheGetById(cache, id);
  }
  return undefined;
}

function selectOwnedEntities(state: GameState, player: PlayerId, entityIds: readonly number[]): Entity[] {
  const idCount = entityIds.length;
  if (idCount === 0) return [];
  let cache = getPersistentCache(state);
  const entities = state.entities;
  if (idCount === 1) {
    const id = entityIds[0];
    const idx = cacheGetIndexById(cache, id);
    if (idx >= 0) {
      let entity = entities[idx];
      if (entity === undefined || entity.id !== id) {
        cache = rebuildPersistentCache(state, cache);
        entity = cacheGetById(cache, id)!;
      }
      if (entity && !entity.dead && entity.owner === player) return [entity];
    }
    return [];
  }
  const seen = new Set<number>();
  const matched: { idx: number; entity: Entity }[] = [];
  for (let i = 0; i < idCount; i++) {
    const id = entityIds[i];
    if (seen.has(id)) continue;
    seen.add(id);
    let idx = cacheGetIndexById(cache, id);
    if (idx < 0) continue;
    let entity = entities[idx];
    if (entity === undefined || entity.id !== id) {
      cache = rebuildPersistentCache(state, cache);
      idx = cacheGetIndexById(cache, id);
      if (idx < 0) continue;
      entity = entities[idx];
    }
    if (!entity.dead && entity.owner === player) matched.push({ idx, entity });
  }
  if (matched.length > 1) matched.sort((a, b) => a.idx - b.idx);
  const out = new Array<Entity>(matched.length);
  for (let i = 0; i < matched.length; i++) out[i] = matched[i].entity;
  return out;
}

let activeTickState: GameState | undefined;
let dropSitesValid = false;
const dropSitesByOwner = new Map<Entity['owner'], Entity[]>();
const marketsByOwner = new Map<Entity['owner'], Entity[]>();
const docksByOwner = new Map<Entity['owner'], Entity[]>();
const allCompletedMarkets: Entity[] = [];
const allCompletedDocks: Entity[] = [];

function invalidateDropSites(): void {
  dropSitesValid = false;
}

function ensureBuildingRoleCaches(state: GameState): void {
  if (dropSitesValid) return;
  dropSitesByOwner.clear();
  marketsByOwner.clear();
  docksByOwner.clear();
  allCompletedMarkets.length = 0;
  allCompletedDocks.length = 0;
  const buildings = getPersistentCache(state).buildings;
  for (let i = 0, len = buildings.length; i < len; i++) {
    const b = buildings[i];
    if (b.dead || b.buildProgress !== undefined) continue;
    const owner = b.owner;
    if (b.kind === 'market') {
      allCompletedMarkets.push(b);
      let mList = marketsByOwner.get(owner);
      if (!mList) { mList = []; marketsByOwner.set(owner, mList); }
      mList.push(b);
    } else if (b.kind === 'dock') {
      allCompletedDocks.push(b);
      let dList = docksByOwner.get(owner);
      if (!dList) { dList = []; docksByOwner.set(owner, dList); }
      dList.push(b);
    }
    const accepts = (b.convertedBuildingRules
      ?? rulesForPlayer(state, owner).buildings[b.kind as BuildingKind]).accepts;
    if (!accepts.length) continue;
    let list = dropSitesByOwner.get(owner);
    if (!list) { list = []; dropSitesByOwner.set(owner, list); }
    list.push(b);
  }
  dropSitesValid = true;
}

function dropSitesForOwner(state: GameState, owner: Entity['owner']): readonly Entity[] {
  ensureBuildingRoleCaches(state);
  return dropSitesByOwner.get(owner) ?? [];
}

interface NonResSpatialGrid {
  tick: number;
  entitiesRef: Entity[] | undefined;
  nonResLen: number;
  width: number;
  height: number;
  cols: number;
  rows: number;
  head: Int32Array;
  next: Int32Array;
  touched: Int32Array;
  touchedCount: number;
  maxRadius: number;
}

const NON_RES_CELL_SHIFT = 3; // 8x8 tile cells
const nonResGridPool = new WeakMap<GameState, NonResSpatialGrid>();
let activeNonResGrid: NonResSpatialGrid | undefined;
const activeHostileMask = new Uint8Array(6);
let activeHostileMaskValid = false;
let activeAttackByTarget: Map<number, Entity[]> | undefined;
let activeAttackByTargetUnitsRef: readonly Entity[] | undefined;
let activeAttackByTargetUnitsLen = -1;
const targetHitIdxScratch = new Int32Array(256);

function invalidateAttackByTarget(): void {
  activeAttackByTarget = undefined;
  activeAttackByTargetUnitsRef = undefined;
  activeAttackByTargetUnitsLen = -1;
}

function initActiveHostileMasks(state: GameState): void {
  for (let a = 0; a <= 5; a++) {
    let mask = 0;
    for (let b = 1; b <= 5; b++) {
      if (!sameSide(state, a as Entity['owner'], b as PlayerId)) mask |= (1 << b);
    }
    activeHostileMask[a] = mask;
  }
  activeHostileMaskValid = true;
}

function ensureNonResSpatialGrid(state: GameState): { grid: NonResSpatialGrid; nonRes: readonly Entity[] } | undefined {
  if (activeTickState !== state) return undefined;
  const width = state.width, height = state.height;
  if (width <= 0 || height <= 0) return undefined;
  const cache = getPersistentCache(state);
  const nonRes = cache.nonResources;
  const len = nonRes.length;
  if (len <= 32) return undefined;

  const cols = (width >> NON_RES_CELL_SHIFT) + 2;
  const rows = (height >> NON_RES_CELL_SHIFT) + 2;
  const totalCells = cols * rows;
  let grid = activeNonResGrid;
  if (grid !== undefined && grid.tick === state.tick && grid.entitiesRef === state.entities
    && grid.width === width && grid.height === height) {
    if (grid.nonResLen === len) return { grid, nonRes };
    if (len > grid.nonResLen) {
      if (grid.next.length < len) {
        let cap = Math.max(256, grid.next.length * 2);
        while (cap < len) cap *= 2;
        const nextArr = new Int32Array(cap);
        nextArr.set(grid.next);
        grid.next = nextArr;
      }
      if (grid.touched.length < len) {
        let cap = Math.max(256, grid.touched.length * 2);
        while (cap < len) cap *= 2;
        const tArr = new Int32Array(cap);
        tArr.set(grid.touched);
        grid.touched = tArr;
      }
      const head = grid.head, next = grid.next, touched = grid.touched;
      const maxCol = cols - 1, maxRow = rows - 1;
      let touchedCount = grid.touchedCount;
      let maxR = grid.maxRadius;
      for (let i = grid.nonResLen; i < len; i++) {
        const e = nonRes[i];
        if (e.dead) continue;
        if (e.radius > maxR) maxR = e.radius;
        const ex = e.position.x, ey = e.position.y;
        let cx = ex < 0 ? 0 : (ex | 0) >> NON_RES_CELL_SHIFT;
        if (cx > maxCol) cx = maxCol;
        let cy = ey < 0 ? 0 : (ey | 0) >> NON_RES_CELL_SHIFT;
        if (cy > maxRow) cy = maxRow;
        const cell = cy * cols + cx;
        const prev = head[cell];
        if (prev === -1) touched[touchedCount++] = cell;
        next[i] = prev;
        head[cell] = i;
      }
      grid.touchedCount = touchedCount;
      grid.maxRadius = maxR;
      grid.nonResLen = len;
      return { grid, nonRes };
    }
  }

  grid = nonResGridPool.get(state);
  if (!grid) {
    grid = {
      tick: -1, entitiesRef: undefined, nonResLen: 0, width, height, cols, rows,
      head: new Int32Array(totalCells).fill(-1),
      next: new Int32Array(Math.max(256, len)),
      touched: new Int32Array(Math.max(256, len)),
      touchedCount: 0, maxRadius: 0,
    };
    nonResGridPool.set(state, grid);
  } else {
    if (grid.head.length < totalCells) {
      grid.head = new Int32Array(totalCells).fill(-1);
      grid.touchedCount = 0;
    } else {
      const h = grid.head, t = grid.touched;
      for (let i = 0, tc = grid.touchedCount; i < tc; i++) h[t[i]] = -1;
      grid.touchedCount = 0;
    }
    if (grid.next.length < len) {
      let cap = Math.max(256, grid.next.length * 2);
      while (cap < len) cap *= 2;
      grid.next = new Int32Array(cap);
    }
    if (grid.touched.length < len) {
      let cap = Math.max(256, grid.touched.length * 2);
      while (cap < len) cap *= 2;
      grid.touched = new Int32Array(cap);
    }
    grid.width = width;
    grid.height = height;
    grid.cols = cols;
    grid.rows = rows;
  }
  const head = grid.head, next = grid.next, touched = grid.touched;
  const maxCol = cols - 1, maxRow = rows - 1;
  let touchedCount = 0;
  let maxR = 0;
  for (let i = 0; i < len; i++) {
    const e = nonRes[i];
    if (e.dead) continue;
    if (e.radius > maxR) maxR = e.radius;
    const ex = e.position.x, ey = e.position.y;
    let cx = ex < 0 ? 0 : (ex | 0) >> NON_RES_CELL_SHIFT;
    if (cx > maxCol) cx = maxCol;
    let cy = ey < 0 ? 0 : (ey | 0) >> NON_RES_CELL_SHIFT;
    if (cy > maxRow) cy = maxRow;
    const cell = cy * cols + cx;
    const prev = head[cell];
    if (prev === -1) touched[touchedCount++] = cell;
    next[i] = prev;
    head[cell] = i;
  }
  grid.tick = state.tick;
  grid.entitiesRef = state.entities;
  grid.nonResLen = len;
  grid.touchedCount = touchedCount;
  grid.maxRadius = maxR;
  activeNonResGrid = grid;
  return { grid, nonRes };
}

interface HealingAuraTechCache {
  rulesRef: GameRules;
  seatMask: number;
  resLens: Int32Array;
  resLast: (string | undefined)[];
  hasTech: boolean;
}
const healingAuraTechCache = new WeakMap<GameState, HealingAuraTechCache>();

function stateHasHealingAuraTech(state: GameState): boolean {
  const seats = occupiedSeats(state);
  let seatMask = 0;
  for (let i = 0; i < seats.length; i++) seatMask |= 1 << seats[i];
  const cached = healingAuraTechCache.get(state);
  if (cached && cached.rulesRef === state.rules && cached.seatMask === seatMask) {
    let valid = true;
    for (let i = 0; i < seats.length; i++) {
      const p = seats[i];
      const researched = playerFor(state, p).researched;
      const rLen = researched.length;
      if (cached.resLens[p] !== rLen || (rLen > 0 && cached.resLast[p] !== researched[rLen - 1])) {
        valid = false;
        break;
      }
    }
    if (valid) return cached.hasTech;
  }
  const resLens = cached ? cached.resLens : new Int32Array(6);
  const resLast = cached ? cached.resLast : new Array<string | undefined>(6);
  let hasTech = false;
  for (let i = 0; i < seats.length; i++) {
    const p = seats[i];
    const researched = playerFor(state, p).researched;
    const rLen = researched.length;
    resLens[p] = rLen;
    resLast[p] = rLen > 0 ? researched[rLen - 1] : undefined;
    if (hasTech || rLen === 0) continue;
    const rules = rulesForPlayer(state, p);
    for (let r = 0; r < rLen && !hasTech; r++) {
      const effects = technologyFor(rules, researched[r])?.effects;
      if (!effects) continue;
      for (let e = 0, eLen = effects.length; e < eLen; e++) {
        if (effects[e].healingAura && effects[e].unit) { hasTech = true; break; }
      }
    }
  }
  healingAuraTechCache.set(state, { rulesRef: state.rules, seatMask, resLens, resLast, hasTech });
  return hasTech;
}

function removeSingleEntityWithCacheMigration(state: GameState, target: Entity): void {
  const prevEntities = state.entities;
  const prevLen = prevEntities.length;
  const cache = activeTickState === state && activeTickCache !== undefined && activeTickCache.entitiesRef === prevEntities
    ? activeTickCache
    : persistentEntityCache.get(state);
  let idx = cache && cache.entitiesRef === prevEntities && cache.entitiesLen === prevLen
    ? cacheGetIndexById(cache, target.id) : -1;
  if (idx < 0 || prevEntities[idx] !== target) {
    idx = prevEntities.indexOf(target);
  }
  if (idx < 0) return;
  const nextEntities = prevEntities.slice(0, idx);
  for (let i = idx + 1; i < prevLen; i++) nextEntities.push(prevEntities[i]);
  state.entities = nextEntities;
  const removedIndices = [idx];
  const removedEntities = [target];
  const resourceRemoved = target.kind === 'resource';
  if (cache && cache.entitiesRef === prevEntities && cache.entitiesLen === prevLen) {
    const id = target.id;
    if (id >= 0 && id < cache.byIdArr.length && cache.byIdArr[id] === target) {
      cache.byIdArr[id] = undefined;
      cache.indexByIdArr[id] = -1;
    } else if (cache.byIdOverflow.get(id) === target) {
      cache.byIdOverflow.delete(id);
      cache.indexByIdOverflow.delete(id);
    }
    for (let i = idx, nLen = nextEntities.length; i < nLen; i++) {
      cacheSetEntity(cache, nextEntities[i], i);
    }
    if (resourceRemoved) {
      const rArr = cache.resources;
      const rPos = rArr.indexOf(target);
      if (rPos >= 0) rArr.splice(rPos, 1);
    } else {
      const nr = cache.nonResources;
      const nPos = nr.indexOf(target);
      if (nPos >= 0) nr.splice(nPos, 1);
      if (isBuilding(target.kind)) {
        const bl = cache.buildings;
        const bPos = bl.indexOf(target);
        if (bPos >= 0) bl.splice(bPos, 1);
      }
    }
    cache.entitiesRef = nextEntities;
    cache.entitiesLen = nextEntities.length;
  }
  if (activeNonResGrid !== undefined && activeNonResGrid.entitiesRef === prevEntities) {
    activeNonResGrid = undefined;
  }
  migrateSpatialEntityIndex(prevEntities, nextEntities, idx, removedIndices, removedEntities);
  migrateNavCachesOnCompaction(state, prevEntities, nextEntities, idx, removedIndices, removedEntities, resourceRemoved);
}

function nonResourcesOf(state: GameState): readonly Entity[] {
  return activeTickState === state ? getPersistentCache(state).nonResources : state.entities;
}

function buildingsOf(state: GameState): readonly Entity[] {
  return activeTickState === state ? getPersistentCache(state).buildings : state.entities;
}

function resourcesOf(state: GameState): readonly Entity[] {
  return activeTickState === state ? getPersistentCache(state).resources : state.entities;
}

function findEntity(state: GameState, id: number): Entity | undefined {
  if (activeTickState === state) return cacheGetById(getPersistentCache(state), id);
  const entities = state.entities;
  for (let i = 0, len = entities.length; i < len; i++) {
    if (entities[i].id === id) return entities[i];
  }
  return undefined;
}

function nearestDropSite(state: GameState, entity: Entity, resource?: ResourceKind): Entity | undefined {
  const wanted = resource ?? entity.carrying?.kind;
  if (!wanted) return undefined;
  // A fishing ship banks where the DAT's `drop_sites` say, the dock; a
  // villager wherever the building takes the resource -- except that the
  // dock takes fish and not berries, which is the fisherman's own site list
  // (town center, mill, dock) against the forager's (town center, mill).
  const rules = rulesForPlayer(state, entity.owner);
  const task = entity.carrying?.task
    ?? (isFishKind(entity.carrying?.node) ? 'fisher' : GATHER_TASK[wanted]);
  const sites = entity.kind === 'villager' ? rules.villagerGather[task].dropSites
    : unitRulesForEntity(state, entity)?.dropSites;
  let best: Entity | undefined;
  let bestDistance = Infinity;
  const inTick = activeTickState === state;
  const candidates = inTick ? dropSitesForOwner(state, entity.owner) : state.entities;
  for (let i = 0, len = candidates.length; i < len; i++) {
    const candidate = candidates[i];
    if (!inTick) {
      if (candidate.dead || candidate.owner !== entity.owner || candidate.buildProgress !== undefined) continue;
      if (!isBuilding(candidate.kind)) continue;
    } else if (candidate.dead || candidate.buildProgress !== undefined) {
      continue;
    }
    if (sites && !sites.includes(candidate.kind as BuildingKind)) continue;
    // Research does not change drop-site categories; avoid resolving every
    // combat/cost effect for every carrying worker's destination search.
    const accepts = (candidate.convertedBuildingRules
      ?? rules.buildings[candidate.kind as BuildingKind]).accepts;
    if (!accepts.includes(wanted)) continue;
    if (!sites && candidate.kind === 'dock' && !isFishKind(entity.carrying?.node)) continue;
    const d = distance(entity.position, candidate.position);
    if (d < bestDistance || (d === bestDistance && best && candidate.id < best.id)) {
      best = candidate;
      bestDistance = d;
    }
  }
  return best;
}

function becomeIdle(entity: Entity): void {
  if (entity.order.kind === 'gather' && (entity.kind === 'villager' || entity.kind === 'fishing-ship')) {
    invalidateFarmClaimsFor(entity);
  }
  entity.attackApproachTarget = undefined;
  entity.attackVolley = undefined;
  entity.attackWeapon = undefined;
  entity.order = { kind: 'idle' };
  entity.activity = 'idle';
  entity.gatherProgress = 0;
  entity.lastWorked = undefined;
  entity.lastResource = undefined;
  entity.fishingPosition = undefined;
  entity.attackWindup = undefined;
  entity.path = undefined;
  entity.pathGoal = undefined;
}

/** True when an explicit Shift-queued plan is waiting behind the entity's
 * current order and the preemption it licenses is active for this match
 * (#406). Pre-v19 recordings never carry the marker, so every automatic
 * continuation below stands exactly as it did. */
function queuedPlanWaiting(state: GameState, entity: Entity): boolean {
  return state.orderQueueVersion !== undefined && !!entity.orderQueue?.length;
}

/** AoE2 damage: bonus per shared armor class, then a minimum of 1. */
export function computeDamage(attacks: AttackValue[], armors: AttackValue[]): number {
  if (attacks.length === 0) return 0;
  let total = 0;
  for (const attack of attacks) {
    const armor = armors.find(a => a.class === attack.class);
    if (!armor) continue;
    // The Hulk's -3 against standard buildings is a damage penalty, not an
    // absent bonus. Positive attacks still cannot become negative via armour.
    total += attack.amount < 0 ? attack.amount - armor.amount : Math.max(0, attack.amount - armor.amount);
  }
  return Math.max(1, total);
}

function armorsOf(state: GameState, entity: Entity): AttackValue[] {
  if (isUnit(entity.kind)) return unitRulesForEntity(state, entity).armors;
  if (isBuilding(entity.kind)) {
    return buildingRulesForEntity(state, entity).armors;
  }
  return [];
}

/**
 * What a corpse gets when the content does not say -- the open fallback, and
 * the flat window everything used to get. It is shorter than a building's
 * collapse, which is why a razed barracks used to disappear a third of the
 * way through falling down and never reach its rubble.
 */
const FALLBACK_CORPSE_SECONDS = 3;

function corpseLifetimeTicks(state: ReadonlyGameState, entity: DeepReadonly<Entity>): number {
  if (entity.deathReplacement) return Math.max(1, Math.round(entity.deathReplacement.seconds * TICKS_PER_SECOND));
  const rules = isBuilding(entity.kind)
    ? buildingRulesForEntity(state, entity)
    : isUnit(entity.kind) ? unitRulesForEntity(state, entity) : undefined;
  return Math.round(Math.max(rules?.corpseSeconds ?? FALLBACK_CORPSE_SECONDS,
    rules?.deathSeconds ?? 0) * TICKS_PER_SECOND);
}

/** Death age survives view recreation and JSON saves in the existing corpse clock. */
export function corpseAgeSeconds(state: ReadonlyGameState, entity: DeepReadonly<Entity>): number | undefined {
  if (!entity.dead || entity.decayTicks === undefined) return undefined;
  return Math.max(0, corpseLifetimeTicks(state, entity) - entity.decayTicks) * TICK_SECONDS;
}

function kill(state: GameState, entity: Entity, killer: Entity['owner'] = 0): void {
  // Whoever was sheltering inside comes out as it falls, as the reference's
  // do from a razed town center or castle.
  if (entity.dead) return;
  if (entity.owner !== 0 && isBuilding(entity.kind) && entity.buildProgress === undefined) {
    const retained = buildingRulesForEntity(state, entity).persistentPopSupport ?? 0;
    if (retained > 0) {
      const player = playerFor(state, entity.owner);
      player.retainedHousing = (player.retainedHousing ?? 0) + retained;
    }
  }
  if (state.scoreVersion && killer !== 0 && hostileTarget(state, killer, entity.owner)) {
    const player = playerFor(state, killer);
    const value = assetScore(state, entity);
    if (value) player.scoreKilledValue = (player.scoreKilledValue ?? 0) + value;
  }
  const explosion = isUnit(entity.kind) && entity.hp <= 0 ? unitRulesForEntity(state, entity).deathExplosion : undefined;
  if (explosion) entity.deathReplacement = { art: explosion.art, seconds: explosion.seconds };
  if (entity.relics?.length) releaseRelics(state, entity,
    isBuilding(entity.kind) ? spawnPoint(state, entity, 0.5) : entity.position);
  if (entity.bellReturn) entity.bellReturn = undefined;
  if (entity.kind === 'town-center' && entity.townBell) releaseTownBell(state, entity);
  const transport = isUnit(entity.kind) && unitRulesForEntity(state, entity).transportCapacity;
  if (transport) {
    // A sinking transport loses every nested passenger. They disappear rather
    // than escaping, so transfer their value along with the hull's.
    if (state.scoreVersion && killer !== 0) for (const passenger of entitiesWithGarrison(entity.garrison ?? [])) {
      if (hostileTarget(state, killer, passenger.owner)) {
        const value = assetScore(state, passenger);
        if (value) playerFor(state, killer).scoreKilledValue = (playerFor(state, killer).scoreKilledValue ?? 0) + value;
      }
    }
    entity.garrison = undefined;
  }
  else if (entity.garrison?.length) ungarrisonAll(state, entity);
  entity.dead = true;
  if (entity.kind === 'resource') {
    markResourceDirty(state, entity);
    if ((state.solidResourceVersion ?? 0) >= 2) invalidateSolidPiles(state, entity);
  }
  if (entity.kind === 'resource' || isBuilding(entity.kind)) invalidateNavStep(state);
  if (isBuilding(entity.kind)) invalidateDropSites();
  if (entity.kind === 'villager' || entity.kind === 'fishing-ship') invalidateFarmClaimsFor(entity);
  entity.activity = 'dying';
  entity.order = { kind: 'idle' };
  entity.training = undefined;
  // Whatever was waiting behind it dies with the building; AoE2 does not
  // refund a queue that is razed, and neither does this.
  entity.trainingQueue = undefined;
  entity.trainingQueueCosts = undefined;
  // Legacy replay corpses retained active research; preserve their checksums.
  if (state.researchQueueVersion) entity.researching = undefined;
  entity.researchQueue = undefined;
  entity.researchQueueCosts = undefined;
  entity.productionQueue = undefined;
  // The DAT states how long a body lies there, on the corpse unit itself.
  // Never shorter than the death graphic, or the thing vanishes mid-fall.
  entity.decayTicks = corpseLifetimeTicks(state, entity);
  clearPath(entity);
  if (isUnit(entity.kind) && unitRulesForEntity(state, entity).selfDestruct
    && !unitRulesForEntity(state, entity).detonateOnAttackOnly && entity.hp <= 0) {
    const combat = unitRulesForEntity(state, entity);
    applyBlast(state, entity.position, combat.blastRadius ?? 0, combat.blastAttackLevel ?? 2,
      combat.attacks, entity.id, entity.owner as PlayerId);
  }
  recalculatePopulation(state);
  if (explosion) applyBlast(state, entity.position, explosion.radius, explosion.level, explosion.attacks,
    entity.id, entity.owner);
}

/** #413: the solid gatherer's clearance-checked steps report to the same
 * locomotion audit contract as the shared walker: one notification per
 * committed movement tick — recovery out of a pile included — with the
 * actual budget. No new observer API. */
function moveSolidTracked(
  state: GameState, grid: NavGrid, entity: Entity, destination: Point, speed: number, ctx: SolidContext,
  directRange = 0, drop?: SolidDropApproach,
): 'arrived' | 'moved' | 'held' {
  if (!locomotionObserver) return moveSolidGatherer(grid, entity, destination, speed, ctx, directRange, drop);
  const from = { ...entity.position };
  const result = moveSolidGatherer(grid, entity, destination, speed, ctx, directRange, drop);
  notifyMotionObserver(locomotionObserver, state, { entityId: entity.id, from,
    to: { ...entity.position }, budget: speed * TICK_SECONDS, activity: entity.activity });
  return result;
}

/** #413: what a solid gatherer works next — the same node family only, so a
 * forager continues on bushes and never onto a farm or a fish that the broad
 * resource search would take. Visible, live, within the same bounded
 * continuation range, and able to stand around it. */
function nextSolidNode(
  state: GameState, grid: NavGrid, entity: Entity,
  family: SolidNodeKind, excludeId: number, origin: Point = entity.position,
): Entity | undefined {
  const range = autoContinueRange(state, entity);
  const owner = entity.owner as PlayerId;
  const px = origin.x;
  const py = origin.y;
  const ctx = solidContext(state);
  const candidates: { entity: Entity; d: number }[] = [];
  someSolidPileInBox(ctx.piles, px - range, py - range, px + range, py + range, 0, pile => {
    if (pile.id === excludeId) return false;
    const dx = pile.x - px;
    if (dx > range || dx < -range) return false;
    const dy = pile.y - py;
    if (dy > range || dy < -range) return false;
    const d = Math.hypot(dx, dy);
    if (d > range) return false;
    const candidate = findEntity(state, pile.id);
    if (!candidate || candidate.dead || candidate.kind !== 'resource') return false;
    if ((candidate.amount ?? 0) <= 0 || solidNodeOf(candidate, state.solidResourceVersion) !== family) return false;
    if (!isGatherable(state, candidate, entity)) return false;
    candidates.push({ entity: candidate, d });
    return false;
  });
  if (candidates.length === 0) return undefined;
  if (candidates.length > 1) candidates.sort((a, b) => a.d - b.d || a.entity.id - b.entity.id);
  let best: Entity | undefined;
  let bestKey = Infinity;
  for (let i = 0, len = candidates.length; i < len; i++) {
    const entry = candidates[i];
    const d = entry.d;
    if (d > bestKey + 1e-9) break;
    const candidate = entry.entity;
    if (best && Math.abs(d - bestKey) <= 1e-9 && candidate.id >= best.id) continue;
    if (!isEntityVisible(state, owner, candidate)) continue;
    if (!hasElbowRoom(grid, candidate)) continue;
    if (!solidWorkStanding(state, grid, entity, candidate, ctx)) continue;
    if (d < bestKey - 1e-9 || (Math.abs(d - bestKey) <= 1e-9 && best && candidate.id < best.id)) {
      best = candidate;
      bestKey = d;
    }
  }
  return best;
}

/** #413: a blocked solid target parks the worker honestly without erasing
 * what the player queued behind it; the next click takes over next tick. */
function parkSolidGatherer(entity: Entity): void {
  if (entity.order.kind === 'gather' && (entity.kind === 'villager' || entity.kind === 'fishing-ship')) {
    invalidateFarmClaimsFor(entity);
  }
  entity.order = { kind: 'idle' };
  entity.activity = 'idle';
  clearSolidPath(entity);
  delete entity.solidReturnTarget;
}

/** Full, partial and explicitly requested returns obey the same movement
 * budget. A trapped carrier keeps its load and releases any queued click. */
function returnSolidLoad(state: GameState, grid: NavGrid, entity: Entity, drop: Entity, speed: number): void {
  if ((entity.stuckTicks ?? 0) > 90) {
    parkSolidGatherer(entity);
    return;
  }
  moveSolidTracked(
    state, grid, entity, drop.position, speed, solidContext(state), interactionRange(drop),
    solidDropApproach(state, entity, drop),
  );
}

/** A failed solid-resource task completes before a queued click. Without a
 * queue, deliver any partial load before parking rather than stranding it. */
function finishSolidGatherer(state: GameState, grid: NavGrid, entity: Entity, speed: number): void {
  const carrying = entity.carrying;
  if (!entity.orderQueue?.length && carrying && carrying.amount > 0) {
    const drop = nearestDropSite(state, entity);
    if (drop && !inRange(entity, drop, 0.3)) {
      if (entity.order.kind === 'gather' && entity.solidReturnTarget !== entity.order.targetId) {
        // A failed approach isn't a failed return. Start the new route once,
        // retaining its own stall limit if the drop site is also unreachable.
        clearSolidPath(entity);
        entity.solidReturnTarget = entity.order.targetId;
      }
      entity.activity = 'carrying';
      returnSolidLoad(state, grid, entity, drop, speed);
      return;
    }
    if (drop && inRange(entity, drop, 0.3)) {
      playerFor(state, entity.owner as PlayerId)[carrying.kind] += carrying.amount;
      delete entity.carrying;
    }
  }
  parkSolidGatherer(entity);
}

function updateGatherer(state: GameState, grid: NavGrid, entity: Entity): void {
  if (entity.order.kind !== 'gather') return;
  const assignedId = entity.order.targetId;
  // Resolve the id once for this update. Searching for id AND farm kind scans
  // the whole array for every ordinary tree/mineral gatherer (#167).
  let assigned = findEntity(state, assignedId);
  if (assigned && assigned.kind === 'resource' && (assigned.dead || assigned.hp <= 0 || (assigned.amount ?? 0) <= 0)) {
    markResourceDirty(state, assigned);
  }
  // A crop/herd may have changed hands while its worker was walking.
  if (assigned && !assigned.dead && assigned.owner !== entity.owner) {
    if (sameSide(state, assigned.owner, entity.owner)
      || (isAnimal(assigned.kind, rulesForPlayer(state, assigned.owner)) && assigned.owner !== 0)) {
      becomeIdle(entity);
      return;
    }
  }
  const assignedFarm = assigned && (assigned.kind === 'farm' || assigned.kind === 'fish-trap') ? assigned : undefined;
  if (assignedFarm && !farmAvailable(state, assignedFarm, entity)) {
    // Repair old snapshots before either gathering or banking. An incumbent's
    // load and progress are untouched; the duplicate keeps any carried food.
    const next = nearbyFreeFarm(state, entity, entity.position);
    if (!next) { becomeIdle(entity); return; }
    entity.order = { kind: 'gather', targetId: next.id };
    invalidateFarmClaims();
    assigned = next;
    entity.gatherProgress = 0;
    clearPath(entity);
  }
  let cachedSpeed = -1;
  const capacity = holdOf(state, entity, assigned);
  const carrying = entity.carrying;
  // v19: a villager mining, foraging or chopping wood keeps every solid
  // resource's stand-off while it approaches, works and banks (#413, #381).
  // Other gatherers, and every older game, keep the shared walker.
  const solidVersion = state.solidResourceVersion;
  const solidMotion = !!(solidVersion && entity.kind === 'villager'
    && (solidNodeOf(assigned, solidVersion)
      || (!assigned && isSolidNodeKind(entity.lastSolidNode, solidVersion))
      || (carrying && isSolidNodeKind(carrying.node, solidVersion))));
  if (solidMotion && entity.solidReturnTarget === assignedId) {
    finishSolidGatherer(state, grid, entity, cachedSpeed >= 0 ? cachedSpeed : (cachedSpeed = unitRulesForEntity(state, entity).speed));
    return;
  }

  if (carrying && carrying.amount >= capacity) {
    const drop = nearestDropSite(state, entity);
    if (!drop) { becomeIdle(entity); return; }
    // The walk home from an outer farm outlasts the spent farm's own corpse
    // window (#410): remember the fallow plot now, so the farmer that banked
    // the load can still sow it again when it gets back.
    if (state.controlFeelVersion && assigned?.kind === 'farm' && (assigned.amount ?? 0) <= 0
      && wantsFarmReseed(playerFor(state, entity.owner as PlayerId))) {
      entity.fallowFarm = { ...assigned.position };
    }
    entity.activity = 'carrying';
    if (inRange(entity, drop, 0.3)) {
      playerFor(state, entity.owner as PlayerId)[carrying.kind] += carrying.amount;
      if (solidMotion) { delete entity.carrying; clearSolidPath(entity); }
      else { entity.carrying = undefined; clearPath(entity); }
    } else if (solidMotion) {
      returnSolidLoad(state, grid, entity, drop, cachedSpeed >= 0 ? cachedSpeed : (cachedSpeed = unitRulesForEntity(state, entity).speed));
    } else {
      moveAlong(state, grid, entity, drop.position, cachedSpeed >= 0 ? cachedSpeed : (cachedSpeed = unitRulesForEntity(state, entity).speed), interactionRange(drop));
    }
    return;
  }

  let node = assigned && (assigned.amount ?? 0) > 0 && (!assigned.dead || isCarcass(assigned)) ? assigned : undefined;
  if (!node) {
    if (solidMotion && assigned?.resourceKind !== 'wood' && queuedPlanWaiting(state, entity)) {
      parkSolidGatherer(entity);
      return;
    }
    // A full hold took the ship to a dock while its fish was swept away. Its
    // order still means this fishing ground, not whatever the dock can see.
    // Remember our own working position, never hidden fish: once back, the
    // ordinary bounded visible-target search below chooses what is left.
    // An explicit Shift-queued plan preempts the return trip (#406).
    if (entity.kind === 'fishing-ship' && !carrying?.amount && !queuedPlanWaiting(state, entity) && entity.fishingPosition) {
      const at = entity.fishingPosition;
      if (distance(entity.position, at) > 0.12) {
        entity.activity = 'moving';
        if (moveAlong(state, grid, entity, at, cachedSpeed >= 0 ? cachedSpeed : (cachedSpeed = unitRulesForEntity(state, entity).speed))) {
          entity.fishingPosition = undefined;
          clearPath(entity);
        }
        return;
      }
      entity.fishingPosition = undefined;
      clearPath(entity);
    }
    // An explicit Shift-queued plan preempts automatic farm reseeding and
    // automatic nearby-node continuation once any remaining load is banked (#406, #414).
    const queuedPlan = queuedPlanWaiting(state, entity);
    if (queuedPlan) {
      entity.fallowFarm = undefined;
      entity.fallowRetryTicks = undefined;
    } else {
      // A farm that has gone fallow is sown again where it stood, by the
      // villager who emptied it, if its owner has asked for that and can pay
      // the wood. AoE2's own words for a farm are that it "must be rebuilt";
      // what the option removes is the clicking, not the cost (issue #24).
      // Formats up to 18 keep that exact in-place corpse rule.
      if (!state.controlFeelVersion) {
        const fallow = assigned?.kind === 'farm' ? assigned : undefined;
        if (fallow) {
          const sown = reseedFarm(state, entity, fallow.position);
          if (sown) {
            entity.order = { kind: 'build', targetId: sown.id };
            invalidateFarmClaims();
            entity.activity = 'moving';
            return;
          }
        }
      } else {
        // v19 (#410): the plot is remembered on the worker as well, so the
        // farmer still sows it after a banking walk longer than the corpse
        // window. The attempt re-runs while the memory lives: `placementLegal`
        // ignores units (the reference nudges them off foundations), so a
        // passer-by cannot block it, and a wait for wood ends the moment the
        // tree falls. When something else really does stand on the plot, the
        // bounded patience below hands the worker back to the ordinary search
        // instead of idling on an impossible foundation forever.
        const spentFarm = assigned?.kind === 'farm' && (assigned.amount ?? 0) <= 0 ? assigned : undefined;
        if (spentFarm) {
          if (wantsFarmReseed(playerFor(state, entity.owner as PlayerId))) {
            entity.fallowFarm = { ...spentFarm.position };
          }
        } else if (assigned && entity.fallowFarm) {
          entity.fallowFarm = undefined;
          entity.fallowRetryTicks = undefined;
        }
        const fallowAt = spentFarm ? { ...spentFarm.position }
          : !assigned && entity.fallowFarm ? entity.fallowFarm : undefined;
        if (fallowAt) {
          if (!wantsFarmReseed(playerFor(state, entity.owner as PlayerId))) {
            entity.fallowFarm = undefined;
            entity.fallowRetryTicks = undefined;
          } else if (!placementLegal(state, 'farm', fallowAt, 'x', entity.owner).ok) {
            entity.fallowFarm = undefined;
            entity.fallowRetryTicks = undefined;
          } else {
            const sown = reseedFarm(state, entity, fallowAt);
            if (sown) {
              entity.fallowFarm = undefined;
              entity.fallowRetryTicks = undefined;
              entity.order = { kind: 'build', targetId: sown.id };
              invalidateFarmClaims();
              entity.activity = 'moving';
              return;
            }
            entity.fallowRetryTicks = (entity.fallowRetryTicks ?? 0) + 1;
            if ((entity.fallowRetryTicks ?? 0) < FALLOW_RESEED_PATIENCE_TICKS) {
              if (distance(entity.position, fallowAt) > 0.6) {
                entity.activity = 'moving';
                moveAlong(state, grid, entity, fallowAt, cachedSpeed >= 0 ? cachedSpeed : (cachedSpeed = unitRulesForEntity(state, entity).speed), 0.6);
              } else {
                entity.activity = 'idle';
              }
              return;
            }
            entity.fallowFarm = undefined;
            entity.fallowRetryTicks = undefined;
          }
        }
      }
      // What it was working, so it can look for another of the same first --
      // and what that thing yielded, because a villager that has just emptied
      // its hands at the mill is carrying nothing to ask for.
      const previous = assigned;
      const was = previous?.kind ?? entity.lastWorked;
      const wanted = carrying?.kind ?? previous?.resourceKind ?? entity.lastResource;
      // #413: a spent solid pile continues on the same node family, so a
      // forager steps to the next bush rather than onto anything else that
      // happens to yield food.
      const solidFamily = solidVersion && entity.kind === 'villager'
        ? solidNodeOf(previous, solidVersion) ?? (previous === undefined && entity.lastWorked === 'resource'
          ? (isSolidNodeKind(entity.lastSolidNode, solidVersion) ? entity.lastSolidNode : undefined)
            ?? (carrying && isSolidNodeKind(carrying.node, solidVersion) ? carrying.node : undefined) : undefined)
        : undefined;
      // #451: if a worker is still walking from afar toward a rallied/ordered
      // node that depleted mid-walk, anchor the replacement search at that
      // node's vicinity (when visible) rather than around the worker's
      // mid-walk position, so it continues onto the rallied woodline/mine
      // instead of idling or turning back to an unrelated nearby straggler.
      const searchOrigin = ecoPlaytestV20(state) && previous
        && isEntityVisible(state, entity.owner as PlayerId, previous)
        && distance(entity.position, previous.position) > interactionRange(previous) + entity.radius
        ? previous.position
        : entity.position;
      node = solidFamily
        ? nextSolidNode(state, grid, entity, solidFamily, previous?.id ?? 0, searchOrigin)
        : wanted ? nextToWork(state, grid, entity, wanted, was, searchOrigin) : undefined;
      if (node && solidFamily) clearSolidPath(entity);
    }
    if (node) {
      entity.order = { kind: 'gather', targetId: node.id };
      invalidateFarmClaimsFor(entity, node);
    } else if (carrying && carrying.amount > 0) {
      // Nothing left to gather: bank what is carried, then idle -- unless a
      // remembered fallow plot is still this worker's to re-sow (#410), in
      // which case the next tick takes the re-seed attempt up from here.
      const drop = nearestDropSite(state, entity);
      if (drop && inRange(entity, drop, 0.3)) {
        playerFor(state, entity.owner as PlayerId)[carrying.kind] += carrying.amount;
        if (solidMotion) delete entity.carrying;
        else entity.carrying = undefined;
        if (state.controlFeelVersion && entity.fallowFarm && !queuedPlanWaiting(state, entity)) return;
        becomeIdle(entity);
      } else if (drop) {
        entity.activity = 'carrying';
        if (solidMotion) returnSolidLoad(state, grid, entity, drop, cachedSpeed >= 0 ? cachedSpeed : (cachedSpeed = unitRulesForEntity(state, entity).speed));
        else moveAlong(state, grid, entity, drop.position, cachedSpeed >= 0 ? cachedSpeed : (cachedSpeed = unitRulesForEntity(state, entity).speed), interactionRange(drop));
      } else becomeIdle(entity);
      return;
    } else { becomeIdle(entity); return; }
  }

  const solidNode = solidVersion && entity.kind === 'villager'
    ? solidNodeOf(node, solidVersion) : undefined;
  if (solidNode) {
    // A legal working pose is a standable perimeter position, not the pile's
    // centre: on standable ground, outside every disc, within the reach v17
    // always allowed, and clear of visible co-workers already gathering (#413).
    const ctx = solidContext(state);
    if (!solidWorkLegal(state, grid, entity, node, ctx)) {
      const speed = cachedSpeed >= 0 ? cachedSpeed : (cachedSpeed = unitRulesForEntity(state, entity).speed);
      entity.activity = carrying && carrying.amount > 0 ? 'carrying' : 'moving';
      if (violatesSolidPile(ctx.piles, entity.position.x, entity.position.y, entity.radius)) {
        // A save can load a worker inside a disc: recover outward over legal
        // steps before any work, never a teleport.
        if ((entity.stuckTicks ?? 0) > 90) {
          finishSolidGatherer(state, grid, entity, speed);
          return;
        }
        moveSolidTracked(state, grid, entity, node.position, speed, ctx);
        return;
      }
      const slot = solidWorkSlot(state, grid, entity, node, ctx);
      if (!slot.standing || (entity.stuckTicks ?? 0) > 90) {
        // Clicking an interior forest tree from across the map still means
        // walking up to that woodline (within sight) before picking a front tree.
        const sight = unitRulesForEntity(state, entity).lineOfSight;
        if ((state.solidResourceVersion ?? 0) >= 2 && !slot.standing && (entity.stuckTicks ?? 0) <= 90
          && distance(entity.position, node.position) > sight) {
          if (moveSolidTracked(state, grid, entity, node.position, speed, ctx) !== 'arrived') return;
        }
        // Nowhere to stand around this node at all: a blocked approach. Hand
        // over to the nearest visible pile of the same family, or park the
        // worker honestly — never remote work, never a different resource.
        const reach = !queuedPlanWaiting(state, entity) && nextSolidNode(state, grid, entity, solidNode, node.id);
        if (reach) {
          clearSolidPath(entity);
          entity.order = { kind: 'gather', targetId: reach.id };
          invalidateFarmClaimsFor(entity, reach);
        }
        else finishSolidGatherer(state, grid, entity, speed);
      } else if (slot.point) moveSolidTracked(state, grid, entity, slot.point, speed, ctx, 1.2);
      else entity.stuckTicks = (entity.stuckTicks ?? 0) + 1; // perimeter busy: wait
      return;
    }
  } else if (!inRange(entity, node, 0.3)) {
    entity.activity = carrying && carrying.amount > 0 ? 'carrying' : 'moving';
    // Walked as far as the ground allows and still out of reach: the tree is
    // inside a wood, or the node is behind a wall. Take the nearest thing it
    // can actually stand next to instead of shuffling at the edge forever, and
    // stop if there is nothing. A Shift-queued plan behind this order keeps
    // the worker on its own plan instead of retargeting (#406).
    if (moveAlong(state, grid, entity, node.position, cachedSpeed >= 0 ? cachedSpeed : (cachedSpeed = unitRulesForEntity(state, entity).speed), interactionRange(node))) {
      const reachable = queuedPlanWaiting(state, entity)
        ? undefined
        : nextToWork(state, grid, entity, node.resourceKind!, node.kind);
      if (reachable && reachable.id !== node.id) {
        entity.order = { kind: 'gather', targetId: reachable.id };
        invalidateFarmClaimsFor(entity, reachable);
      } else {
        becomeIdle(entity);
      }
    }
    return;
  }

  if (solidNode) clearSolidPath(entity);
  else clearPath(entity);
  if (solidNode) entity.lastSolidNode = solidNode;

  // Claim only when work starts, never on hover or a remote/queued order.
  // Keep the original crop and HP; the new owner's upgrades apply on reseed.
  if (node.kind === 'farm' && node.owner !== entity.owner) {
    if (entity.owner !== 0) seatValue(state.players, entity.owner);
    node.owner = entity.owner;
  }

  // AoE2 turns a herdable into a carcass the moment a villager works it: the
  // sheep stops walking about and the food comes off the body.
  if (node.kind !== 'resource' && node.kind !== 'farm' && !node.dead
    && isAnimal(node.kind, rulesForPlayer(state, node.owner))) {
    if (node.owner !== entity.owner) { becomeIdle(entity); return; }
    kill(state, node);
  }

  entity.activity = 'gathering';
  if (entity.kind === 'fishing-ship') entity.fishingPosition = { ...entity.position };
  entity.lastWorked = node.kind;
  const resource = node.resourceKind!;
  entity.lastResource = resource;
  // Automatic continuation may have changed tasks since the banking check.
  const activeCapacity = node === assigned ? capacity : holdOf(state, entity, node);
  if ((entity.carrying?.amount ?? 0) >= activeCapacity) return;
  const isVillager = entity.kind === 'villager';
  const task = isVillager ? villagerTaskOn(state, node) : undefined;
  // Productivity changes output per source food, not the Gaia carcass for
  // everyone. Goth hunting pairs this with a reciprocal worker-rate effect.
  const productivity = task === 'hunter'
    ? Math.max(0, playerAttributeFor(state, entity.owner, 'huntingProductivity') ?? 1) : 1;
  if (productivity === 0) return;
  const gatherRate = rateOn(state, entity, node, task);
  entity.gatherProgress = (entity.gatherProgress ?? 0) + gatherRate * productivity * TICK_SECONDS;
  let harvested = false;
  while ((entity.gatherProgress ?? 0) >= 1 && (node.amount ?? 0) > 0 && (entity.carrying?.amount ?? 0) < activeCapacity) {
    harvested = true;
    entity.gatherProgress! -= 1;
    node.amount! -= 1 / productivity;
    if (productivity !== 1 && node.amount! < 1e-9) node.amount = 0;
    // Switching resource types discards the old load, as in AoE2.
    if (!entity.carrying || entity.carrying.kind !== resource) entity.carrying = { kind: resource, amount: 0 };
    entity.carrying.amount += 1;
    entity.carrying.node = node.kind === 'resource' ? nodeOf(node) : undefined;
    if (isVillager) entity.carrying.task = task;
  }
  if (harvested && node.kind === 'resource') {
    markResourceVisChanged(state, node);
  }
  if (node.kind === 'resource' && (node.amount ?? 0) <= 0) {
    markResourceDirty(state, node);
    if ((state.solidResourceVersion ?? 0) >= 2) invalidateSolidPiles(state, node);
  }
  // In-field travel remains part of the existing harvest-rate budget; it must
  // not multiply output or silently reduce it by inserting unpaid work ticks.
  // The load-local waypoint policy is not calibrated native timing/geometry.
  // No global clock, RNG, fishing memory or per-farmer motion state is involved.
  // Farm motion is enabled in v14+; pre-v14 replays use stationary harvesting.
  if (state.farmMotionVersion && node.kind === 'farm' && entity.kind === 'villager'
    && entity.carrying?.kind === 'food' && entity.carrying.amount >= 2
    && entity.carrying.amount < activeCapacity && (node.amount ?? 0) > 0) {
    const speed = cachedSpeed >= 0 ? cachedSpeed : (cachedSpeed = unitRulesForEntity(state, entity).speed);
    const positionIndex = Math.floor(entity.carrying.amount / 2);
    const angle = ((positionIndex + entity.id) % 8) * Math.PI / 4;
    const target = {
      x: node.position.x + Math.cos(angle) * node.radius * 0.6,
      y: node.position.y + Math.sin(angle) * node.radius * 0.6,
    };
    const before = { ...entity.position };
    moveTowardOnGround(state, entity, target, speed);
    const tile = tileOf(entity.position);
    // A farm is passable, not permission to walk into a neighbouring obstacle.
    if (isBlocked(grid, tile.x, tile.y)) entity.position = before;
    // Only actual displacement selects walk art and movement-derived facing.
    // Arrival's final (possibly short) step is still a walking tick.
    if (distance(before, entity.position) > 1e-9) entity.activity = 'moving';
    if (locomotionObserver) notifyMotionObserver(locomotionObserver, state, { entityId: entity.id, from: before, to: { ...entity.position },
      budget: speed * TICK_SECONDS, activity: entity.activity });
  }

  // A worked-out farm is consumed, as in AoE2 where it must be rebuilt.
  if ((node.kind === 'farm' || node.kind === 'fish-trap') && (node.amount ?? 0) <= 0) kill(state, node);
}

/**
 * A market (or dock, for a Trade Cog) a trader may trade with:
 * - Must be completed and alive, belonging to a non-Gaia player other than self.
 * - In team / co-op army matches (`state.armies`), requires an allied teammate
 *   (`sameSide`) so enemy Markets/Docks are cleanly rejected.
 * - Legacy 2-player 1v1 matches (`!state.armies`) keep the existing counterparty
 *   rule so historical replays and 1v1 trade tests stay 100% bit-identical.
 */
export function isTradePartner(state: ReadonlyGameState, cart: Pick<Entity, 'kind' | 'owner'>, target: Pick<Entity, 'kind' | 'owner' | 'dead' | 'buildProgress'>): boolean {
  if (target.kind !== (cart.kind === 'trade-cog' ? 'dock' : 'market')) return false;
  if (target.dead || target.buildProgress !== undefined) return false;
  if (target.owner === cart.owner || target.owner === 0) return false;
  if (state.armies && !sameSide(state, cart.owner, target.owner)) return false;
  return true;
}

/** Nearest valid allied partner market/dock when a co-op trade partner is lost. */
function fallbackTradePartner(state: GameState, entity: Entity): Entity | undefined {
  let best: Entity | undefined;
  let bestDistance = Infinity;
  const isCog = entity.kind === 'trade-cog';
  let candidates: readonly Entity[];
  if (activeTickState === state) {
    ensureBuildingRoleCaches(state);
    candidates = isCog ? allCompletedDocks : allCompletedMarkets;
  } else {
    candidates = buildingsOf(state);
  }
  for (let i = 0, len = candidates.length; i < len; i++) {
    const candidate = candidates[i];
    if (!isTradePartner(state, entity, candidate)) continue;
    const d = distance(entity.position, candidate.position);
    if (d < bestDistance || (d === bestDistance && best && candidate.id < best.id)) {
      best = candidate;
      bestDistance = d;
    }
  }
  return best;
}

/** The cart's own nearest finished market: where a loaded cart unloads. */
function homeMarket(state: GameState, entity: Entity): Entity | undefined {
  let best: Entity | undefined;
  let bestDistance = Infinity;
  const isCog = entity.kind === 'trade-cog';
  if (activeTickState === state) {
    ensureBuildingRoleCaches(state);
    const candidates = (isCog ? docksByOwner : marketsByOwner).get(entity.owner);
    if (!candidates) return undefined;
    for (let i = 0, len = candidates.length; i < len; i++) {
      const candidate = candidates[i];
      if (candidate.dead || candidate.buildProgress !== undefined || candidate.owner !== entity.owner) continue;
      const d = distance(entity.position, candidate.position);
      if (d < bestDistance || (d === bestDistance && best && candidate.id < best.id)) {
        best = candidate;
        bestDistance = d;
      }
    }
    return best;
  }
  const wantedKind = isCog ? 'dock' : 'market';
  const candidates = buildingsOf(state);
  for (let i = 0, len = candidates.length; i < len; i++) {
    const candidate = candidates[i];
    if (candidate.dead || candidate.kind !== wantedKind) continue;
    if (candidate.owner !== entity.owner || candidate.buildProgress !== undefined) continue;
    const d = distance(entity.position, candidate.position);
    if (d < bestDistance || (d === bestDistance && best && candidate.id < best.id)) {
      best = candidate;
      bestDistance = d;
    }
  }
  return best;
}

/**
 * A trade cart shuttling between its own market and a foreign one.
 *
 * The gold is what the road pays: the cart earns at its DAT work rate for every
 * second it spends on the road, up to what it can hold, so a longer route is
 * worth more exactly as it is in AoE2. It loads at the far market and banks
 * whole gold at its own. The remainder rides on to the next run, the same way a
 * villager's gather progress does - flooring it away would leave a short route
 * paying nothing at all rather than paying a little.
 */
function updateTrader(state: GameState, grid: NavGrid, entity: Entity): void {
  if (entity.order.kind !== 'trade') return;
  const rules = unitRulesForEntity(state, entity);
  const rate = rules.tradeRatePerSecond ?? 0;
  const capacity = rules.tradeCapacity ?? 0;

  if (!entity.carrying) {
    let far = findEntity(state, (entity.order as { targetId: number }).targetId);
    if (!far || !isTradePartner(state, entity, far)) {
      const replacement = state.armies ? fallbackTradePartner(state, entity) : undefined;
      if (!replacement) { becomeIdle(entity); return; }
      entity.order = { kind: 'trade', targetId: replacement.id };
      clearPath(entity);
      far = replacement;
    }
    entity.activity = 'moving';
    if (!inRange(entity, far, 0.3)) {
      const gp = Number.isFinite(entity.gatherProgress) ? entity.gatherProgress! : 0;
      entity.gatherProgress = Math.min(capacity + 1, gp + rate * TICK_SECONDS);
      // `moveAlong` reports true for arrived *or* unreachable, and a market
      // walled in by trees is a real map outcome. Stopping short of one has to
      // end the order, or the cart walks on the spot for the rest of the match.
      if (moveAlong(state, grid, entity, far.position, rules.speed, interactionRange(far))) {
        becomeIdle(entity);
      }
      return;
    }
    clearPath(entity);
    const gp = Number.isFinite(entity.gatherProgress) ? entity.gatherProgress! : 0;
    entity.carrying = { kind: 'gold', amount: Math.max(0, Math.min(capacity, Math.floor(gp))) };
    return;
  }

  const home = homeMarket(state, entity);
  if (!home) { becomeIdle(entity); return; }
  entity.activity = 'carrying';
  if (!inRange(entity, home, 0.3)) {
    const gp = Number.isFinite(entity.gatherProgress) ? entity.gatherProgress! : 0;
    const nextGp = Math.min(capacity + 1, gp + rate * TICK_SECONDS);
    entity.gatherProgress = nextGp;
    entity.carrying.amount = Math.max(0, Math.min(capacity, Math.floor(nextGp)));
    if (moveAlong(state, grid, entity, home.position, rules.speed, interactionRange(home))) {
      becomeIdle(entity);
    }
    return;
  }
  clearPath(entity);
  const gp = Number.isFinite(entity.gatherProgress) ? entity.gatherProgress! : 0;
  const delivered = Math.max(0, Math.min(capacity, Math.floor(gp)));
  playerFor(state, entity.owner as PlayerId).gold += delivered;
  entity.gatherProgress = Math.max(0, gp - delivered);
  entity.carrying = undefined;
}

/**
 * The next foundation a builder carries on to once its own is finished: one of
 * the same kind touching the one just built. A wall is placed a tile at a time
 * but dragged as a line, and AoE2 builds the whole line rather than leaving
 * nine foundations behind the one segment somebody happened to task last.
 */
function adjacentSite(state: GameState, site: Entity, builder: Entity): Entity | undefined {
  // The whole run the finished piece belongs to, walked through what is
  // already standing: a builder half way along a wall would otherwise dead-end
  // at the last thing it touches and leave the far half of the drag unbuilt.
  const run: Entity[] = [];
  const blds = buildingsOf(state);
  for (let i = 0, len = blds.length; i < len; i++) {
    const e = blds[i];
    if (!e.dead && e.owner === site.owner && sameRun(e.kind, site.kind)) run.push(e);
  }
  const connected = [site];
  const seen = new Set([site.id]);
  for (let i = 0; i < connected.length; i++) {
    for (const candidate of run) {
      if (seen.has(candidate.id) || !touching(connected[i], candidate)) continue;
      seen.add(candidate.id);
      connected.push(candidate);
    }
  }
  // And only as far as the builder can see. A dragged line is contiguous, so
  // each next piece is a tile away and the whole line still gets built; what
  // this stops is the walk to a foundation on the other side of the map that
  // happens to be joined to this one by a wall somebody built an hour ago.
  const range = autoContinueRange(state, builder);
  let best: Entity | undefined;
  let bestDistance = Infinity;
  for (const candidate of connected) {
    if (candidate.buildProgress === undefined) continue;
    const gap = distance(candidate.position, site.position);
    if (gap > range || gap >= bestDistance) continue;
    best = candidate;
    bestDistance = gap;
  }
  return best;
}

/** Whether two footprints share an edge or a corner. */
function touching(a: Entity, b: Entity): boolean {
  const halfA = halfExtent(a);
  const halfB = halfExtent(b);
  return Math.abs(a.position.x - b.position.x) <= halfA.x + halfB.x + 0.01
    && Math.abs(a.position.y - b.position.y) <= halfA.y + halfB.y + 0.01;
}

/** Wall materials and their gates share automatic construction continuation. */
const sameRun = (a: Entity['kind'], b: Entity['kind']): boolean =>
  a === b || (isWallLineKind(a) && isWallLineKind(b));

function updateBuilder(state: GameState, grid: NavGrid, entity: Entity, builderCounts: Map<number, number>): void {
  if (entity.order.kind !== 'build') return;
  const found = findEntity(state, (entity.order as { targetId: number }).targetId);
  const site = found && !found.dead ? found : undefined;
  if (!site || site.buildProgress === undefined) { becomeIdle(entity); return; }
  if (!inRange(entity, site, 0.4)) {
    entity.activity = 'moving';
    moveAlong(state, grid, entity, site.position, unitRulesForEntity(state, entity).speed, interactionRange(site));
    return;
  }
  clearPath(entity);
  entity.activity = 'building';
  builderCounts.set(site.id, (builderCounts.get(site.id) ?? 0) + 1);
}

/** Manual force-drop (#414): reach the clicked drop-off, bank the whole load
 * there, and take the interrupted gather back up -- the same continuation the
 * ordinary banking walk already hands a worker, so a spent node behind the
 * search goes wherever the worker's own rules say. */
function updateDropper(state: GameState, grid: NavGrid, entity: Entity): void {
  if (entity.order.kind !== 'drop') return;
  const found = findEntity(state, (entity.order as { targetId: number }).targetId);
  const site = found && !found.dead ? found : undefined;
  if (!site || !acceptsCarriedResource(state, entity, site)) {
    resumeAfterDrop(state, grid, entity);
    return;
  }
  const carrying = entity.carrying;
  const solid = state.solidResourceVersion && entity.kind === 'villager'
    && isSolidNodeKind(carrying?.node, state.solidResourceVersion);
  if (!inRange(entity, site, 0.3)) {
    entity.activity = 'carrying';
    const speed = unitRulesForEntity(state, entity).speed;
    if (solid) returnSolidLoad(state, grid, entity, site, speed);
    else moveAlong(state, grid, entity, site.position, speed, interactionRange(site));
    return;
  }
  if (solid) clearSolidPath(entity);
  else clearPath(entity);
  if (carrying) {
    playerFor(state, entity.owner as PlayerId)[carrying.kind] += carrying.amount;
    if (solid) delete entity.carrying;
    else entity.carrying = undefined;
  }
  resumeAfterDrop(state, grid, entity);
}

/** What a force-dropping carrier does with its hands now they are empty: the
 * gather it left, or the nearest thing of that resource, or idle. */
function resumeAfterDrop(state: GameState, grid: NavGrid, entity: Entity): void {
  // An explicitly queued click outranks the automatic continuation (#414):
  // hand the carrier to the queue instead of resuming the old gather.
  if (state.controlFeelVersion && entity.orderQueue?.length) {
    becomeIdle(entity);
    return;
  }
  const resumeId = entity.order.kind === 'drop' ? (entity.order as { resumeId?: number }).resumeId : undefined;
  const foundResume = resumeId === undefined ? undefined : findEntity(state, resumeId);
  const resume = foundResume && (!foundResume.dead || isCarcass(foundResume)) ? foundResume : undefined;
  if (resume && isGatherable(state, resume, entity)) {
    entity.order = { kind: 'gather', targetId: resume.id };
    invalidateFarmClaimsFor(entity, resume);
    entity.activity = 'moving';
    entity.gatherProgress = 0;
    return;
  }
  const wanted = entity.lastResource;
  const next = wanted ? nextToWork(state, grid, entity, wanted, entity.lastWorked) : undefined;
  if (next) {
    entity.order = { kind: 'gather', targetId: next.id };
    invalidateFarmClaimsFor(entity, next);
    entity.activity = 'moving';
    entity.gatherProgress = 0;
    return;
  }
  becomeIdle(entity);
}

/** A transition always goes to the other pose; repeated requests preserve its
 * clock. Reversing to the current pose cancels it at the command boundary. */
function startPacking(entity: Entity, seconds: number): void {
  const safeSeconds = Number.isFinite(seconds) && seconds > 0 ? seconds : TICK_SECONDS;
  entity.packingTicks ??= Math.max(1, Math.round(safeSeconds * TICKS_PER_SECOND));
  entity.attackWindup = undefined;
  entity.attackVolley = undefined;
  entity.activity = 'idle';
  clearPath(entity);
}

/** v18: deterministic standing positions around a shared melee target. All
 * same-side attackers approaching one target take ranks around its reachable
 * side, so simultaneous arrivals cannot converge on one point. */
function sharedMeleeApproachPoint(
  state: GameState, grid: NavGrid, entity: Entity, target: Entity, livingUnits: readonly Entity[],
): Point | undefined {
  const group: Entity[] = [];
  if (activeTickState === state) {
    if (activeAttackByTarget === undefined || activeAttackByTargetUnitsRef !== livingUnits
      || activeAttackByTargetUnitsLen !== livingUnits.length) {
      const map = new Map<number, Entity[]>();
      for (let i = 0, len = livingUnits.length; i < len; i++) {
        const u = livingUnits[i];
        if (!u.dead && u.order.kind === 'attack') {
          let list = map.get(u.order.targetId);
          if (list === undefined) { list = []; map.set(u.order.targetId, list); }
          list.push(u);
        }
      }
      activeAttackByTarget = map;
      activeAttackByTargetUnitsRef = livingUnits;
      activeAttackByTargetUnitsLen = livingUnits.length;
    }
    const bucket = activeAttackByTarget.get(target.id);
    let sawSelf = false;
    if (bucket !== undefined) {
      for (let i = 0, len = bucket.length; i < len; i++) {
        const other = bucket[i];
        if (other.dead || other.order.kind !== 'attack' || other.order.targetId !== target.id) continue;
        if (!sameSide(state, entity.owner, other.owner)) continue;
        if (attackRange(state, other, target) > 0) continue;
        if (other === entity) sawSelf = true;
        group.push(other);
      }
    }
    if (!sawSelf && !entity.dead && entity.order.kind === 'attack' && entity.order.targetId === target.id
      && attackRange(state, entity, target) <= 0) {
      group.push(entity);
    }
  } else {
    for (const other of livingUnits) {
      if (other.dead || other.order.kind !== 'attack' || other.order.targetId !== target.id) continue;
      if (!sameSide(state, entity.owner, other.owner)) continue;
      if (attackRange(state, other, target) > 0) continue;
      group.push(other);
    }
  }
  if (group.length < 2) return undefined;
  group.sort((a, b) => a.id - b.id);
  const rank = group.findIndex(unit => unit.id === entity.id);
  const count = group.length;
  let avgX = 0, avgY = 0, maxRadius = entity.radius;
  for (const unit of group) {
    avgX += unit.position.x - target.position.x;
    avgY += unit.position.y - target.position.y;
    maxRadius = Math.max(maxRadius, unit.radius);
  }
  if (Math.hypot(avgX, avgY) < 1e-6) {
    avgX = entity.position.x - target.position.x;
    avgY = entity.position.y - target.position.y;
  }
  if (Math.hypot(avgX, avgY) < 1e-6) avgX = 1;
  let slot: Point | undefined;
  if (isBuilding(target.kind)) {
    const half = halfExtent(target);
    const hx = half.x + 0.02, hy = half.y + 0.02;
    const sideX = Math.abs(avgX) >= Math.abs(avgY) ? Math.sign(avgX) || 1 : 0;
    const sideY = sideX === 0 ? Math.sign(avgY) || 1 : 0;
    const h = sideX ? hx : hy;
    const maxReach = target.radius + entity.radius + 0.25;
    const available = maxReach * maxReach - h * h;
    if (available <= 0.01) return undefined;
    const limit = Math.sqrt(available);
    const contact = 2 * maxRadius + 0.005;
    const spacing = count > 1 ? Math.min(contact + 0.05, 2 * limit / (count - 1)) : contact;
    if (count > 1 && spacing < contact - 1e-9) return undefined;
    const offset = (rank - (count - 1) / 2) * spacing;
    slot = sideX
      ? { x: target.position.x + sideX * h, y: target.position.y + offset }
      : { x: target.position.x + offset, y: target.position.y + sideY * h };
  } else {
    const radius = Math.max(0, target.radius + entity.radius - 0.01);
    // Quantize the shared facing so the fan does not chase its own wobble.
    const base = Math.round(Math.atan2(avgY, avgX) / (Math.PI / 4)) * (Math.PI / 4);
    const contact = 2 * maxRadius + 0.02;
    let step = 2 * Math.asin(Math.min(0.95, contact / (2 * radius)));
    if ((count - 1) * step > 2 * Math.PI - step) step = 2 * Math.PI / count;
    const angle = base + (rank - (count - 1) / 2) * step;
    slot = {
      x: target.position.x + Math.cos(angle) * radius,
      y: target.position.y + Math.sin(angle) * radius,
    };
  }
  if (isBlocked(grid, Math.floor(slot.x), Math.floor(slot.y))) return undefined;
  return slot;
}

/** v18: a melee attacker does not start a new frozen strike while it is still
 * overlapping an ally that is already holding an attack pose. Return the
 * closest such blocker so the mover can step around it to a free side. */
function overlappingEngagedAlly(
  state: GameState, entity: Entity, livingUnits: readonly Entity[],
): Entity | undefined {
  let blocker: Entity | undefined;
  let closest = Infinity;
  const ex = entity.position.x, ey = entity.position.y, er = entity.radius;
  const spatial = ensureNonResSpatialGrid(state);
  if (spatial !== undefined) {
    const { grid, nonRes } = spatial;
    const head = grid.head, next = grid.next;
    const cols = grid.cols, rows = grid.rows;
    const boxReach = er + grid.maxRadius + 2.5;
    const c0 = Math.max(0, Math.floor(ex - boxReach) >> NON_RES_CELL_SHIFT);
    const c1 = Math.min(cols - 1, Math.floor(ex + boxReach) >> NON_RES_CELL_SHIFT);
    const r0 = Math.max(0, Math.floor(ey - boxReach) >> NON_RES_CELL_SHIFT);
    const r1 = Math.min(rows - 1, Math.floor(ey + boxReach) >> NON_RES_CELL_SHIFT);
    let hitCount = 0;
    let overflow: number[] | undefined;
    for (let r = r0; r <= r1; r++) {
      const rowBase = r * cols;
      for (let c = c0; c <= c1; c++) {
        for (let idx = head[rowBase + c]; idx !== -1; idx = next[idx]) {
          const other = nonRes[idx];
          if (other === entity || other.dead || other.activity !== 'attacking') continue;
          const reach = er + other.radius - 0.015;
          const dx = ex - other.position.x;
          if (dx >= reach || dx <= -reach) continue;
          const dy = ey - other.position.y;
          if (dy >= reach || dy <= -reach) continue;
          if (!isUnit(other.kind) || !sameSide(state, entity.owner, other.owner)) continue;
          const gap = Math.hypot(dx, dy);
          if (gap >= reach) continue;
          if (overflow !== undefined) {
            overflow.push(idx);
          } else if (hitCount < targetHitIdxScratch.length) {
            let pos = hitCount;
            while (pos > 0 && targetHitIdxScratch[pos - 1] > idx) {
              targetHitIdxScratch[pos] = targetHitIdxScratch[pos - 1];
              pos--;
            }
            targetHitIdxScratch[pos] = idx;
            hitCount++;
          } else {
            overflow = Array.from(targetHitIdxScratch.subarray(0, hitCount));
            overflow.push(idx);
          }
        }
      }
    }
    if (overflow !== undefined) {
      overflow.sort((a, b) => a - b);
      for (let i = 0; i < overflow.length; i++) {
        const other = nonRes[overflow[i]];
        const gap = distance(entity.position, other.position);
        if (gap < closest) { blocker = other; closest = gap; }
      }
    } else {
      for (let i = 0; i < hitCount; i++) {
        const other = nonRes[targetHitIdxScratch[i]];
        const gap = distance(entity.position, other.position);
        if (gap < closest) { blocker = other; closest = gap; }
      }
    }
    return blocker;
  }
  for (const other of livingUnits) {
    if (other === entity || other.dead || other.activity !== 'attacking') continue;
    const reach = er + other.radius - 0.015;
    if (Math.abs(ex - other.position.x) >= reach
      || Math.abs(ey - other.position.y) >= reach) continue;
    if (!sameSide(state, entity.owner, other.owner)) continue;
    const gap = distance(entity.position, other.position);
    if (gap < reach && gap < closest) {
      blocker = other;
      closest = gap;
    }
  }
  return blocker;
}

/** One deterministic sidestep around an engaged ally, preferring the tangent
 * side that folds back toward the target and never entering a blocked tile. */
function sidestepMelee(
  state: GameState, grid: NavGrid, entity: Entity, blocker: Entity, target: Entity, speed: number,
): void {
  const from = { ...entity.position };
  let ax = entity.position.x - blocker.position.x;
  let ay = entity.position.y - blocker.position.y;
  let length = Math.hypot(ax, ay);
  if (length < 1e-9) {
    const phase = entity.id * 2.399963229728653;
    ax = Math.cos(phase); ay = Math.sin(phase); length = 1;
  }
  ax /= length; ay /= length;
  const towardX = target.position.x - entity.position.x;
  const towardY = target.position.y - entity.position.y;
  const towardLength = Math.hypot(towardX, towardY) || 1;
  const tangentX = -ay, tangentY = ax;
  const fold = tangentX * towardX + tangentY * towardY;
  const preferred = Math.abs(fold) < 1e-9 ? (entity.id % 2 ? 1 : -1) : Math.sign(fold);
  const step = speed * TICK_SECONDS;
  const attempt = (side: number): boolean => {
    const dx = tangentX * side + towardX / towardLength * 0.1;
    const dy = tangentY * side + towardY / towardLength * 0.1;
    const norm = Math.hypot(dx, dy) || 1;
    const before = { ...entity.position };
    const destination = {
      x: entity.position.x + dx / norm * step,
      y: entity.position.y + dy / norm * step,
    };
    moveDirect(state, grid, entity, destination, speed);
    return entity.position.x !== before.x || entity.position.y !== before.y;
  };
  if (!attempt(preferred)) attempt(-preferred);
  if (locomotionObserver) notifyMotionObserver(locomotionObserver, state, {
    entityId: entity.id, from, to: { ...entity.position }, budget: step, activity: entity.activity,
  });
}

function updateAttacker(
  state: GameState, grid: NavGrid, entity: Entity, getUnits: () => readonly Entity[],
): void {
  if (entity.order.kind !== 'attack' && entity.order.kind !== 'attack-ground') return;
  // Everything below reads the *researched* rules. Reading the base ones here
  // is how a blacksmith upgrade could change `unitRulesFor` and change nothing
  // a target ever felt: Fletching moved the archer's attack from 4 to 5 and a
  // villager went on taking 4 (issue #26). The tower path has always gone
  // through `buildingRulesFor`, which is why Murder Holes worked and this did
  // not.
  const targetId = entity.order.kind === 'attack' ? entity.order.targetId : 0;
  const rawTarget = entity.order.kind === 'attack' ? findEntity(state, targetId) : undefined;
  const target: Entity | undefined = entity.order.kind === 'attack-ground'
    ? { id: 0, kind: 'resource', owner: 0, position: entity.order.target, radius: 0,
      hp: 1, maxHp: 1, activity: 'idle', order: { kind: 'idle' } }
    : (rawTarget && !rawTarget.dead ? rawTarget : undefined);
  if (!target || sameSide(state, target.owner, entity.owner) || target.hp <= 0) {
    // A hunter carries home what it just killed rather than standing over it,
    // unless a Shift-queued order is already waiting behind the kill (#406).
    const carcass = rawTarget;
    if (!queuedPlanWaiting(state, entity) && entity.kind === 'villager' && carcass && isGatherable(state, carcass, entity)) {
      entity.order = { kind: 'gather', targetId };
      invalidateFarmClaimsFor(entity, carcass);
      entity.activity = 'moving';
      return;
    }
    becomeIdle(entity);
    return;
  }
  const rules = unitRulesForEntity(state, entity);
  // The owned AoK manual (printed p81) explicitly describes packed right-click:
  // approach, unpack, then attack. Automatic orders never pursue out of range.
  if (rules.unpacked) {
    const setup = rules.unpacked;
    const reachable = inRange(entity, target, .35 + setup.range);
    const insideMinimum = setup.minRange > 0 && inRange(entity, target, setup.minRange);
    if (entity.order.kind === 'attack' && entity.order.automatic
      && (!reachable || insideMinimum || !isEntityVisible(state, entity.owner as PlayerId, target))) {
      becomeIdle(entity);
      return;
    }
    if (!reachable) {
      if (entity.unpacked) startPacking(entity, setup.seconds);
      else {
        entity.activity = 'moving';
        moveAlong(state, grid, entity, target.position, rules.speed);
      }
      return;
    }
    if (insideMinimum) { entity.activity = 'idle'; clearPath(entity); return; }
    if (!entity.unpacked) { startPacking(entity, setup.seconds); return; }
  }
  if (entity.order.kind === 'attack' && entity.order.automatic && automaticBlastRisk(state, entity, target, rules)) {
    // Friends can enter after acquisition or between shots. Keep the saved
    // automatic intent while holding fire, and let the existing cooldown run.
    entity.attackWindup = undefined;
    entity.attackVolley = undefined;
    entity.attackWeapon = undefined;
    entity.activity = 'idle';
    clearPath(entity);
    if (entity.attackCooldown && entity.attackCooldown > 0) entity.attackCooldown--;
    if (state.tick % 10 === 0) acquireAutomaticTarget(state, entity);
    return;
  }
  const weaponRange = attackRange(state, entity, target);
  if (state.meleeSpacingVersion && entity.activity !== 'attacking'
    && entity.order.kind === 'attack' && weaponRange <= 0
    && (isBuilding(target.kind) || !inRange(entity, target, weaponRange))) {
    const slot = sharedMeleeApproachPoint(state, grid, entity, target, getUnits());
    if (slot && distance(entity.position, slot) > 0.02) {
      entity.activity = 'moving';
      const approach = rules.attackApproach;
      const gap = distance(entity.position, target.position);
      if (approach && gap >= approach.minimumDistance && gap <= approach.maximumDistance) {
        entity.attackApproachTarget = target.id;
      }
      const speed = rules.speed
        * (approach && entity.attackApproachTarget === target.id ? approach.speedMultiplier : 1);
      moveAlong(state, grid, entity, slot, speed);
      return;
    }
  }
  if (entity.attackVolley) {
    const volley = entity.attackVolley;
    entity.activity = 'attacking';
    if (entity.attackCooldown) entity.attackCooldown--;
    if (--volley.nextTicks <= 0) {
      releaseAttack(state, entity, target, volley.attacks, volley.speed, volley.launchHeight, volley);
      volley.nextTicks = volley.intervalTicks;
      if (--volley.remaining <= 0) entity.attackVolley = undefined;
    }
    return;
  }
  if (tooClose(state, entity, target)) {
    // Inside its minimum range a skirmisher cannot bring its javelin to bear.
    // AoE2 leaves it standing there rather than closing further, which is what
    // makes minimum range a weakness rather than a formality.
    entity.attackWindup = undefined;
    entity.activity = 'idle';
    clearPath(entity);
    return;
  }
  // v15 reload is elapsed time, including pursuit. Windup, unlike reload,
  // is work performed only while standing in reach. Old recordings keep both
  // their moving swings and their range-dependent reload clock.
  const coolingDown = entity.attackCooldown !== undefined && entity.attackCooldown > 0;
  if (state.attackMotionVersion && coolingDown) entity.attackCooldown! -= 1;
  // A small contact blast must cover the ordered target before it is spent.
  // The ordinary melee tolerance can exceed the petard's owned blast radius.
  const targetInBlast = !rules.detonateOnAttackOnly
    || distance(entity.position, target.position) <= target.radius + (rules.blastRadius ?? 0);
  if (!inAttackRange(state, entity, target) || !targetInBlast) {
    // A swing in progress is kept, not thrown away. It is only spent while the
    // attacker is actually in reach, so nothing lands early -- but a target
    // drifting a few tenths of a tile no longer costs the whole windup. It
    // used to, and the swing then started again from nothing, so anything
    // with a real windup could never land a blow on a target that kept
    // walking: a scout has 0.6s of windup and a villager covers 0.48 tiles in
    // it, which is further than the reach margin, so the scout swung, lost
    // the swing, closed the gap and swung again, for ever (issue #18).
    // Retasking is what aborts a swing, as it does in the reference, and that
    // is handled where an order is given.
    entity.activity = 'moving';
    const approach = rules.attackApproach;
    const gap = distance(entity.position, target.position);
    if (approach && gap >= approach.minimumDistance && gap <= approach.maximumDistance) entity.attackApproachTarget = target.id;
    const speed = rules.speed * (approach && entity.attackApproachTarget === target.id ? approach.speedMultiplier : 1);
    moveAlong(state, grid, entity, target.position, speed, interactionRange(target) + attackRange(state, entity, target));
    return;
  }
  // v15: close to weapon range before starting a strike against a unit, even
  // one currently standing: its activity can change during the windup. Only
  // buildings are structurally immobile, so they permit a stationary start
  // inside hit tolerance without spending extra approach ticks under fire.
  // Existing windup may resume within tolerance against either target type.
  // The blast-coverage and minimum-range guards above still apply.
  // Losing hit tolerance pauses windup above; retasking discards it. This can
  // take longer than legacy moving swings against a fleeing target; it is
  // not a claim of calibrated native chase timing.
  if (state.meleeSpacingVersion && entity.activity !== 'attacking'
    && weaponRange <= 0) {
    const blocker = overlappingEngagedAlly(state, entity, getUnits());
    if (blocker) {
      entity.activity = 'moving';
      sidestepMelee(state, grid, entity, blocker, target, rules.speed);
      return;
    }
  }
  if (state.attackMotionVersion) {
    const closingDuringCooldown = coolingDown
      && (!state.meleeSpacingVersion || !isBuilding(target.kind));
    if (!entity.unpacked && (closingDuringCooldown || (entity.attackWindup === undefined && !isBuilding(target.kind)))
      && !inRange(entity, target, attackRange(state, entity, target))) {
      entity.activity = 'moving';
      moveAlong(state, grid, entity, target.position, rules.speed,
        interactionRange(target) + attackRange(state, entity, target));
      return;
    }
    clearPath(entity);
  } else {
    // Legacy #18 closes to weapon range even during windup/release. Keep
    // this exact movement and clock for pre-v15 recordings/saved games.
    if (inRange(entity, target, attackRange(state, entity, target))) {
      clearPath(entity);
    } else {
      moveAlong(state, grid, entity, target.position, rules.speed,
        interactionRange(target) + attackRange(state, entity, target));
    }
  }
  entity.activity = 'attacking';
  if (coolingDown) {
    if (!state.attackMotionVersion) entity.attackCooldown! -= 1;
    return;
  }
  // The bow a villager hunts with has its own reach, arrow and swing time.
  const weapon = rules.alternateAttack && combatOf(state, entity, target).alternate ? 'alternate' : undefined;
  // Preserve pursuit windup for the same weapon, but a firearm-to-melee switch
  // needs that weapon's own animation/release clock rather than the old one.
  if (entity.attackWindup !== undefined && entity.attackWeapon !== weapon) entity.attackWindup = undefined;
  if (entity.attackWindup === undefined) {
    entity.attackWeapon = weapon;
    entity.attackAnimation = !weapon && rules.secondAttackReleaseSeconds !== undefined
      ? entity.attackAnimation === 0 ? 1 : 0 : undefined;
    const releaseSeconds = attackProfile(state, entity, target).releaseSeconds ?? rules.attackReleaseSeconds;
    entity.attackWindup = Math.max(1, Math.round(releaseSeconds * TICKS_PER_SECOND));
  }
  const profile = attackProfile(state, entity, target);
  const releaseSeconds = profile.releaseSeconds ?? rules.attackReleaseSeconds;
  entity.attackWindup -= 1;
  if (entity.attackWindup <= 0) {
    const combat = combatOf(state, entity, target);
    if (rules.selfDestruct) {
      entity.hp = 0;
      kill(state, entity);
      if (rules.detonateOnAttackOnly) {
        applyBlast(state, entity.position, rules.blastRadius ?? 0, rules.blastAttackLevel ?? 2,
          combat.attacks, entity.id, entity.owner);
      }
      return;
    }
    const primaryCount = rules.projectilesPerAttack ?? 1;
    const primaryHalfSpan = primaryCount > 1 ? Math.min(0.42, Math.max(0.28, entity.radius * 0.76)) : 0;
    const primaryAxes = primaryCount > 1 ? firingAxes(entity.position, target.position) : undefined;
    const primaryStartIdx = state.projectiles.length;
    for (let shot = 0; shot < primaryCount; shot++) {
      const lateral = primaryAxes ? volleyLateralOffset(shot, primaryCount, primaryHalfSpan) : 0;
      const origin = lateral !== 0
        ? clampMapPoint(state, entity.position.x + primaryAxes!.nx * lateral, entity.position.y + primaryAxes!.ny * lateral)
        : undefined;
      releaseAttack(state, entity, target, combat.attacks, profile.projectileSpeed, profile.launchHeight,
        origin ? { ...combat, origin } : combat);
    }
    if (combat.alternate) entity.charge = 0;
    if (combat.volley && combat.volley.count > 1) {
      const secondary = combat.volley.secondary;
      const secondaryCount = combat.volley.count - 1;
      const secondaryAttacks = (secondary?.attacks ?? combat.attacks).map(a => ({ ...a }));
      const secondarySpeed = secondary?.speed ?? profile.projectileSpeed!;
      const secondaryLaunchHeight = profile.launchHeight ?? 0;
      const secondaryShot: Shot = {
        art: secondary?.key ?? combat.art ?? rules.projectileArt,
        blastRadius: secondary?.blastRadius ?? combat.blastRadius,
        blastAttackLevel: secondary?.blastAttackLevel ?? combat.blastAttackLevel,
        accuracyPercent: secondary?.accuracyPercent ?? combat.accuracyPercent,
        accuracyDispersion: secondary?.accuracyDispersion ?? combat.accuracyDispersion,
        interceptRadius: secondary?.interceptRadius ?? combat.interceptRadius,
        ignoresArmor: secondary?.ignoresArmor ?? combat.ignoresArmor,
        piercing: secondary?.piercing ?? combat.piercing,
        piercingRange: (secondary?.piercing || combat.piercing) ? combat.range : undefined,
      };
      const isBulk = Boolean((combat.alternate && rules.alternateAttack?.bulk) || combat.volley.bulk);
      if (isBulk) {
        const spawnArea = combat.volley.spawnArea;
        const primaryProj = state.projectiles[primaryStartIdx];
        const primaryAim = primaryProj ? primaryProj.aim : target.position;
        const areaWidth = spawnArea?.[0] ?? 0;
        const areaLength = spawnArea?.[1] ?? 0;
        const areaRandomness = spawnArea?.[2] ?? 0;
        const scatterScale = areaRandomness > 0 ? Math.min(1, areaRandomness) : 0;
        const axes = (areaWidth > 0 || areaLength > 0) ? firingAxes(entity.position, primaryAim) : undefined;
        for (let i = 0; i < secondaryCount; i++) {
          if (axes && scatterScale > 0) {
            const sector = (Math.PI * 2) / secondaryCount;
            const angle = (i + random01(state)) * sector;
            const radial = 0.25 + 0.75 * Math.sqrt(random01(state));
            const across = Math.cos(angle) * radial * (areaWidth * 0.5) * scatterScale;
            const along = Math.sin(angle) * radial * (areaLength * 0.5) * scatterScale;
            const scatteredAim = clampMapPoint(
              state,
              primaryAim.x + axes.nx * across + axes.ux * along,
              primaryAim.y + axes.ny * across + axes.uy * along,
            );
            const originAcross = Math.max(-0.25, Math.min(0.25, across * 0.28));
            const originAlong = Math.max(-0.12, Math.min(0.12, along * 0.12));
            const scatteredOrigin = clampMapPoint(
              state,
              entity.position.x + axes.nx * originAcross + axes.ux * originAlong,
              entity.position.y + axes.ny * originAcross + axes.uy * originAlong,
            );
            releaseAttack(state, entity, target, secondaryAttacks, secondarySpeed, secondaryLaunchHeight, {
              ...secondaryShot,
              origin: scatteredOrigin,
              aim: scatteredAim,
            });
          } else {
            releaseAttack(state, entity, target, secondaryAttacks, secondarySpeed, secondaryLaunchHeight, secondaryShot);
          }
        }
        entity.attackVolley = undefined;
      } else {
        const intervalTicks = Math.max(1, Math.round(combat.volley.intervalSeconds * TICKS_PER_SECOND));
        entity.attackVolley = {
          targetId: target.id, remaining: secondaryCount,
          nextTicks: intervalTicks, intervalTicks,
          attacks: secondaryAttacks, speed: secondarySpeed, launchHeight: secondaryLaunchHeight,
          ...secondaryShot,
        };
      }
    }
    const charge = fireChargeOf(state, entity);
    if (charge) releaseFireCharge(state, entity, target, leadPoint(state, entity, target, charge.projectile.speed));
    entity.attackWindup = undefined;
    entity.attackCooldown = Math.max(1, Math.round(combat.reloadSeconds * TICKS_PER_SECOND) - Math.max(1, Math.round(releaseSeconds * TICKS_PER_SECOND)));
  }
}

/**
 * A monk mends a wounded ally within its resolved healing range. The importer
 * combines task105's HP amount and work rate; owner modifiers are in rules.ts.
 */
function updateHealer(state: GameState, grid: NavGrid, entity: Entity, healedTargets: Set<number>): void {
  if (entity.order.kind !== 'heal') return;
  const rules = unitRulesForEntity(state, entity);
  const heal = rules.heal;
  const found = findEntity(state, (entity.order as { targetId: number }).targetId);
  const target = found && !found.dead ? found : undefined;
  if (!heal || !target || !canHealUnit(state, entity, target)) {
    becomeIdle(entity);
    return;
  }
  if (!inRange(entity, target, heal.range + target.radius)) {
    entity.activity = 'moving';
    moveAlong(state, grid, entity, target.position, rules.speed, interactionRange(target) + heal.range);
    return;
  }
  clearPath(entity);
  entity.activity = 'healing';
  // Native #267: equal-rate pairs/triples heal at 1.5x/2x a lone monk.
  // Only an in-range healer consumes the full-rate slot for this tick.
  const factor = healedTargets.has(target.id) ? 0.5 : 1;
  healedTargets.add(target.id);
  const baseProgress = Number.isFinite(entity.gatherProgress) ? entity.gatherProgress! : 0;
  const rate = Number.isFinite(heal.hitPointsPerSecond) ? heal.hitPointsPerSecond : 0;
  entity.gatherProgress = baseProgress + rate * factor * TICK_SECONDS;
  const whole = Math.floor(entity.gatherProgress);
  if (whole >= 1) {
    entity.gatherProgress -= whole;
    target.hp = Math.min(target.maxHp, target.hp + whole);
  }
}

/**
 * What a villager will mend: its own side's finished building, or a unit of
 * a class the repairer's task table names (siege, and ships when there are
 * any) -- and only while there is something to mend (issue #74).
 */
export function isRepairable(state: GameState, repairer: Entity, target: Entity): boolean {
  if (!isUnit(repairer.kind)) return false;
  const repair = unitRulesForEntity(state, repairer)?.repair;
  if (!repair || target.dead || !sameSide(state, target.owner, repairer.owner) || target.id === repairer.id) return false;
  if (target.hp >= target.maxHp) return false;
  if (isBuilding(target.kind)) return target.buildProgress === undefined;
  if (!isUnit(target.kind)) return false;
  const datClass = unitRulesForEntity(state, target).datClass;
  return datClass !== undefined && String(datClass) in repair.classFactors;
}

/** The DAT's rate for mending this target: a building whole, siege by its class. */
export function repairRateFor(state: GameState, repairer: Entity, target: Entity): number {
  const repair = unitRulesForEntity(state, repairer).repair!;
  if (isBuilding(target.kind)) return repair.hitPointsPerSecond;
  const datClass = unitRulesForEntity(state, target).datClass;
  return repair.hitPointsPerSecond * (repair.classFactors[String(datClass)] ?? 1);
}

/**
 * A villager mends a building at the repairer's rate and pays for it as it
 * goes: a full repair costs the DAT's fraction of the price (0.5 for a
 * building and for a unit alike), so each hit point put back is that
 * fraction of the price over the hit points, and every resource is charged
 * the moment a whole unit of it falls due. When the player cannot pay the
 * next unit the work stops where it is, as the reference's does.
 */
function updateRepairer(state: GameState, grid: NavGrid, entity: Entity): void {
  if (entity.order.kind !== 'repair') return;
  const rules = unitRulesForEntity(state, entity);
  const found = findEntity(state, (entity.order as { targetId: number }).targetId);
  const target = found && !found.dead ? found : undefined;
  if (!rules.repair || !target || !isRepairable(state, entity, target)) {
    entity.repaired = undefined;
    becomeIdle(entity);
    return;
  }
  if (!inRange(entity, target, 0.4)) {
    entity.activity = 'moving';
    moveAlong(state, grid, entity, target.position, rules.speed, interactionRange(target));
    return;
  }
  clearPath(entity);
  entity.activity = 'repairing';
  entity.gatherProgress = (entity.gatherProgress ?? 0) + repairRateFor(state, entity, target) * TICK_SECONDS;
  const whole = Math.min(Math.floor(entity.gatherProgress), target.maxHp - target.hp);
  if (whole < 1) return;
  const price = isBuilding(target.kind)
    ? buildingRulesForEntity(state, target).cost
    : unitRulesForEntity(state, target).cost;
  const fraction = playerAttributeFor(state, entity.owner,
    isBuilding(target.kind) ? 'buildingRepairCost' : 'unitRepairCost')!;
  const before = entity.repaired ?? 0;
  const after = before + whole;
  const due = (amount: number): number =>
    Math.floor(after * amount * fraction / target.maxHp) - Math.floor(before * amount * fraction / target.maxHp);
  const bill: Cost = { food: due(price.food), wood: due(price.wood), gold: due(price.gold), stone: due(price.stone) };
  if (!spendCost(state, entity.owner as PlayerId, bill).ok) {
    entity.repaired = undefined;
    becomeIdle(entity);
    return;
  }
  entity.gatherProgress -= whole;
  entity.repaired = after;
  target.hp = Math.min(target.maxHp, target.hp + whole);
}

/** The garrison category a unit falls in, from the editor's table by DAT class. */
function garrisonCategory(state: GameState, unit: Entity): number {
  const datClass = unitRulesForEntity(state, unit)?.datClass;
  return datClass === undefined ? 0 : GARRISON_CATEGORY[datClass] ?? 0;
}

/** Cargo remains live on converted carriers; never bake crew into a snapshot. */
function infantryCrewCount(state: GameState, carrier: Entity): number {
  return carrier.garrison?.filter(unit => !unit.dead && unitRulesForEntity(state, unit).datClass === 6).length ?? 0;
}

function canCrossWall(state: GameState, carrier: Entity, wall: Entity): boolean {
  const task = isUnit(carrier.kind) && unitRulesForEntity(state, carrier).unloadOverWall;
  return !!task && !wall.dead && wall.buildProgress === undefined && wall.owner !== 0
    && !sameSide(state, wall.owner, carrier.owner) && !!carrier.garrison?.length && isBuilding(wall.kind)
    && buildingRulesFor(state, wall.owner, wall.kind).datClass === task.targetClass;
}

/** Task 14 unloads passengers, never moves the carrier through the wall.
 * The one-footprint cardinal landing algorithm is inferred (ledger specialists).
 * No free landing means cargo stays aboard; a second wall cannot be jumped. */
function updateWallUnloader(state: GameState, grid: NavGrid, carrier: Entity): void {
  if (carrier.order.kind !== 'cross-wall') return;
  const id = carrier.order.targetId;
  const wall = findEntity(state, id);
  if (!wall || !canCrossWall(state, carrier, wall)) { becomeIdle(carrier); return; }
  const half = halfExtent(wall);
  const dx = carrier.position.x - wall.position.x, dy = carrier.position.y - wall.position.y;
  const axis = Math.abs(dx) / half.x >= Math.abs(dy) / half.y ? 'x' : 'y';
  const side = (axis === 'x' ? dx : dy) < 0 ? -1 : 1;
  const approach = { ...wall.position, [axis]: wall.position[axis] + side * (half[axis] + carrier.radius + 0.1) };
  if (distance(carrier.position, approach) > 0.2) {
    carrier.activity = 'moving';
    moveAlong(state, grid, carrier, approach, unitRulesForEntity(state, carrier).speed);
    return;
  }
  carrier.activity = 'attacking';
  clearPath(carrier);
  const released: Entity[] = [];
  const teleports: UnitTeleport[] | undefined = unitTeleportObserver ? [] : undefined;
  for (const unit of carrier.garrison ?? []) {
    const otherAxis = axis === 'x' ? 'y' : 'x';
    for (const offset of [0, -0.5, 0.5]) {
      const landing = { ...wall.position,
        [axis]: wall.position[axis] - side * (half[axis] + unit.radius + 0.1),
        [otherAxis]: wall.position[otherAxis] + offset * half[otherAxis] };
      if (!spawnFree(state, landing, unit.radius, restrictionOf(rulesForPlayer(state, unit.owner), unit), unit.owner)
        || released.some(other => distance(other.position, landing) < other.radius + unit.radius)) continue;
      const from = unitTeleportObserver ? { ...unit.position } : undefined;
      unit.position = landing;
      becomeIdle(unit);
      state.entities.push(unit);
      released.push(unit);
      if (from) teleports!.push({ entityId: unit.id, carrierId: carrier.id, from, to: { ...landing }, reason: 'wall-unload' });
      break;
    }
  }
  carrier.garrison = carrier.garrison?.filter(unit => !released.includes(unit));
  if (!carrier.garrison?.length) { carrier.garrison = undefined; becomeIdle(carrier); }
  if (teleports) for (const event of teleports) notifyMotionObserver(unitTeleportObserver!, state, event);
}

/** A landed ram carrier: the DAT gives infantry capacity to rams and to the
 * Siege Tower, which carries a passenger type mask. The ram family (Battering,
 * Capped and imported Siege Rams) has the capacity with no mask. */
export function isRamCarrier(state: GameState, carrier: Entity): boolean {
  if (!isUnit(carrier.kind) || carrier.dead) return false;
  const rules = unitRulesForEntity(state, carrier);
  return (rules.infantryCapacity ?? 0) > 0 && rules.datClass === 13 && rules.passengerTypes === undefined;
}

/** Foot units admitted by the explicit ram-boarding intent: villagers (4),
 * infantry (6), foot gunners (44) and foot archers (0). */
export function canRamBoardUnit(state: GameState, unit: Entity): boolean {
  if (!isUnit(unit.kind) || unit.dead) return false;
  const category = unitRulesForEntity(state, unit).datClass;
  return category === 0 || category === 4 || category === 6 || category === 44;
}

/**
 * Whether this unit may shelter in that building (issue #75): its own side's,
 * finished, with a garrison the DAT gives a capacity and a type mask that
 * names the unit's category, and room left. `boardRam` is the explicit ram
 * intent, which is not a global admission and leaves legacy outcomes untouched.
 */
export function canGarrison(state: GameState, unit: Entity, building: Entity, boardRam = false): boolean {
  if (!isUnit(unit.kind) || unit.dead || building.dead || unit.id === building.id) return false;
  if (building.owner !== unit.owner || building.buildProgress !== undefined) return false;
  if (boardRam && (!isRamCarrier(state, building) || !canRamBoardUnit(state, unit))) return false;
  if (isUnit(building.kind)) {
    const carrier = unitRulesForEntity(state, building);
    if (carrier.infantryCapacity) {
      const category = unitRulesForEntity(state, unit).datClass;
      if (boardRam) return (building.garrison?.length ?? 0) < carrier.infantryCapacity;
      // Ram-family admission is separate from the building/Siege Tower mask.
      // Native 185872 admits class-44 foot gunners for Turks and Teutons (#302).
      const admitted = carrier.passengerTypes === undefined ? category === 4 || category === 6 || category === 44
        : !!(carrier.passengerTypes & garrisonCategory(state, unit));
      return admitted && (building.garrison?.length ?? 0) < carrier.infantryCapacity;
    }
    const capacity = carrier.transportCapacity;
    const rules = rulesForPlayer(state, unit.owner);
    return !!capacity && !unit.unpacked && !rowAdmitsWater(rules, restrictionOf(rules, unit))
      && garrisonCount(building) + 1 + garrisonCount(unit) <= capacity;
  }
  if (!isBuilding(building.kind)) return false;
  const garrison = buildingRulesForEntity(state, building).garrison;
  if (!garrison || garrison.capacity <= 0) return false;
  if (!(garrison.types & garrisonCategory(state, unit))) return false;
  return (building.garrison?.length ?? 0) < garrison.capacity;
}

function restoreBellWork(unit: Entity): void {
  const saved = unit.bellReturn;
  if (!saved) return;
  unit.bellReturn = undefined;
  unit.order = saved.order;
  unit.orderQueue = saved.queue;
  unit.activity = 'idle';
  clearPath(unit);
}

function releaseTownBell(state: GameState, tc: Entity): void {
  tc.townBell = false;
  // Only this bell's workers leave. Manually garrisoned units stay inside.
  const shelter = tc.garrison ?? [];
  tc.garrison = shelter.filter(e => e.bellReturn?.townCenterId === tc.id);
  const released = ungarrisonAll(state, tc);
  tc.garrison = [...(tc.garrison ?? []), ...shelter.filter(e => e.bellReturn?.townCenterId !== tc.id)];
  if (!tc.garrison.length) tc.garrison = undefined;
  for (const worker of released) restoreBellWork(worker);
  const candidates = nonResourcesOf(state);
  for (let i = 0, len = candidates.length; i < len; i++) {
    const worker = candidates[i];
    if (!worker.dead && worker.owner === tc.owner && worker.bellReturn?.townCenterId === tc.id) restoreBellWork(worker);
  }
}

/**
 * How many arrows a building's volley has: the DAT's base plus what those
 * inside add, capped at its maximum. Positive firepower multiplies ranged DPS;
 * negative firepower adds its absolute value as flat DPS (UGC attribute 130).
 * The town center's absent primary projectile contributes neither its nominal
 * base arrow nor the corresponding slot in the DAT maximum.
 */
export function volleyArrows(state: GameState, building: Entity): number {
  const rules = buildingRulesForEntity(state, building);
  const volley = rules.garrison?.volley;
  if (!volley) return 1;
  const attack = rules.attack;
  const buildingDps = (attack?.attacks.find(a => a.class === 3)?.amount ?? 0) / (attack?.reloadSeconds || 1);
  let power = 0;
  for (const unit of building.garrison ?? []) {
    if (unit.dead) continue;
    const rules = unitRulesForEntity(state, unit);
    const firepower = Number.isFinite(rules.garrisonFirepower) ? rules.garrisonFirepower! : 0;
    const dps = (rules.attacks.find(a => a.class === 3)?.amount ?? 0) / (rules.attackReloadSeconds || 1);
    const contribution = firepower < 0 ? dps - firepower : dps * firepower;
    if (Number.isFinite(contribution) && contribution > 0) power += contribution;
  }
  const base = volley.ownProjectile ? volley.base : 0;
  const max = volley.max - (volley.ownProjectile ? 0 : 1);
  const raw = buildingDps > 0 && Number.isFinite(buildingDps) ? base + power / buildingDps : base;
  return Math.max(0, Math.min(max, Number.isFinite(raw) ? Math.floor(raw) : base));
}

/**
 * A town center with nobody inside has one arrow on paper and no projectile
 * to fire it with -- the DAT's `projectile_unit_id` is -1 -- so it holds its
 * fire until the garrison gives it one. A tower and a castle carry their own.
 */
function volleyFires(state: GameState, building: Entity): boolean {
  const volley = (building.convertedBuildingRules
    ?? rulesForPlayer(state, building.owner).buildings[building.kind as BuildingKind]).garrison?.volley;
  if (!volley || volley.ownProjectile) return true;
  return (building.garrison?.length ?? 0) > 0 && volleyArrows(state, building) >= 1;
}

function updateGarrisoner(state: GameState, grid: NavGrid, entity: Entity): void {
  if (entity.order.kind !== 'garrison') return;
  const rules = unitRulesForEntity(state, entity);
  const { targetId, boardRam } = entity.order;
  const found = findEntity(state, targetId);
  const building = found && !found.dead ? found : undefined;
  if (!building || !canGarrison(state, entity, building, boardRam)) { becomeIdle(entity); return; }
  if (!inRange(entity, building, 0.4)) {
    entity.activity = 'moving';
    moveAlong(state, grid, entity, building.position, rules.speed, interactionRange(building));
    return;
  }
  // In: off the map and into the building. A villager's load is banked on
  // the way, as the reference banks it.
  clearPath(entity);
  if (entity.carrying && isBuilding(building.kind)) {
    playerFor(state, entity.owner as PlayerId)[entity.carrying.kind] += entity.carrying.amount;
    entity.carrying = undefined;
  }
  becomeIdle(entity);
  entity.orderQueue = undefined;
  entity.path = undefined;
  const from = unitTeleportObserver ? { ...entity.position } : undefined;
  entity.position = { ...building.position };
  removeSingleEntityWithCacheMigration(state, entity);
  (building.garrison ??= []).push(entity);
  if (from) notifyMotionObserver(unitTeleportObserver!, state, {
    entityId: entity.id, carrierId: building.id, from, to: { ...entity.position }, reason: 'board',
  });
}

/**
 * Those inside mend at the building's `garrison_heal_rate`, a hit point at a
 * time; the fraction rides on each unit's own progress counter.
 */
function updateGarrison(state: GameState, building: Entity): void {
  const passengers = building.garrison;
  if (!passengers || passengers.length === 0) return;
  const garrison = buildingRulesForEntity(state, building).garrison;
  if (!garrison || !Number.isFinite(garrison.healRate) || garrison.healRate <= 0) return;
  for (let i = 0, len = passengers.length; i < len; i++) {
    const unit = passengers[i];
    if (unit.dead || unit.hp <= 0 || unit.hp >= unit.maxHp) continue;
    const baseProgress = Number.isFinite(unit.gatherProgress) ? unit.gatherProgress! : 0;
    unit.gatherProgress = baseProgress + garrison.healRate * TICK_SECONDS;
    const whole = Math.floor(unit.gatherProgress);
    if (whole >= 1) {
      unit.gatherProgress -= whole;
      unit.hp = Math.min(unit.maxHp, unit.hp + whole);
    }
  }
}

/**
 * Everybody out, onto the ground around the building: the nearest free
 * places round its footprint, in a fixed order so a replay agrees.
 */
export function ungarrisonAll(state: GameState, building: Entity): Entity[] {
  return ungarrisonUnits(state, building, building.garrison ?? []);
}

function ungarrisonUnits(state: GameState, building: Entity, targets: readonly Entity[]): Entity[] {
  if (unitTeleportObserver && !motionObserverBoundaryActive()) {
    return withMotionObserverErrors(() => ungarrisonUnits(state, building, targets));
  }
  const teleports: UnitTeleport[] | undefined = unitTeleportObserver ? [] : undefined;
  const inside = building.garrison ?? [];
  const selected = inside.filter(unit => targets.includes(unit));
  if (isUnit(building.kind) && unitRulesForEntity(state, building).transportCapacity) {
    const released: Entity[] = [];
    for (const unit of selected) {
      let landing: Point | undefined;
      // Adjacent coast only: cargo must not teleport across a strip of water.
      for (let step = 0; step < 32 && !landing; step++) {
        const angle = step * 2 * Math.PI / 32;
        const reach = building.radius + unit.radius + 0.6;
        const at = { x: building.position.x + Math.cos(angle) * reach, y: building.position.y + Math.sin(angle) * reach };
        if (spawnFree(state, at, unit.radius, restrictionOf(rulesForPlayer(state, unit.owner), unit), unit.owner)) landing = at;
      }
      if (!landing) continue;
      const from = unitTeleportObserver ? { ...unit.position } : undefined;
      unit.position = landing;
      becomeIdle(unit);
      state.entities.push(unit);
      released.push(unit);
      if (from) teleports!.push({ entityId: unit.id, carrierId: building.id, from, to: { ...landing }, reason: 'unload' });
    }
    building.garrison = inside.filter(unit => !released.includes(unit));
    if (!building.garrison.length) building.garrison = undefined;
    if (teleports) for (const event of teleports) notifyMotionObserver(unitTeleportObserver!, state, event);
    return released;
  }
  if (!selected.length) return [];
  const half = halfExtent(building);
  const released: Entity[] = [];
  for (const unit of selected) {
    let spot: Point | undefined;
    for (let ring = 0; ring < 4 && !spot; ring++) {
      const rx = half.x + unit.radius + 0.5 + ring;
      const ry = half.y + unit.radius + 0.5 + ring;
      const steps = 8 + ring * 8;
      for (let step = 0; step < steps; step++) {
        const angle = step * 2 * Math.PI / steps;
        const candidate = { x: building.position.x + Math.cos(angle) * rx, y: building.position.y + Math.sin(angle) * ry };
        if (spawnFree(state, candidate, unit.radius, restrictionOf(rulesForPlayer(state, unit.owner), unit), unit.owner)
          && released.every(other => distance(other.position, candidate) >= other.radius + unit.radius)) {
          spot = candidate;
          break;
        }
      }
    }
    if (!spot) continue;
    const from = unitTeleportObserver ? { ...unit.position } : undefined;
    unit.position = { x: spot.x, y: spot.y };
    unit.gatherProgress = 0;
    unit.activity = 'idle';
    unit.order = { kind: 'idle' };
    state.entities.push(unit);
    released.push(unit);
    if (from) teleports!.push({ entityId: unit.id, carrierId: building.id, from, to: { ...unit.position }, reason: 'unload' });
  }
  building.garrison = inside.filter(unit => !released.includes(unit));
  if (!building.garrison.length) building.garrison = undefined;
  if (teleports) for (const event of teleports) notifyMotionObserver(unitTeleportObserver!, state, event);
  return released;
}

/**
 * A monk works on somebody else's soldier until it changes sides. The DAT
 * gives the window rather than the odds — the earliest second a conversion may
 * succeed and the second by which it must — so the roll is spread uniformly
 * across it: at `minSeconds` nothing has happened yet, at `maxSeconds` the
 * chance is 1. The real game's per-second roll is not in the owned files
 * (recorded in `docs/ledger.md`); this keeps both ends the DAT states.
 */
function updateConverter(state: GameState, grid: NavGrid, entity: Entity): void {
  if (entity.order.kind !== 'convert') return;
  const rules = unitRulesForEntity(state, entity);
  const found = findEntity(state, (entity.order as { targetId: number }).targetId);
  const target = found && !found.dead ? found : undefined;
  if (!rules.convert || !target || !canConvert(state, entity, target)) {
    entity.convertTicks = undefined;
    becomeIdle(entity);
    return;
  }
  const convert = conversionWindow(state, entity, target);
  if ((entity.faith ?? 100) < 100) { entity.activity = 'idle'; entity.convertTicks = undefined; return; }
  if (!inRange(entity, target, convert.range)) {
    // Breaking off loses the work: a monk cannot bank half a conversion,
    // which is what makes running out of a monk's reach an escape.
    entity.convertTicks = undefined;
    entity.activity = 'moving';
    moveAlong(state, grid, entity, target.position, rules.speed, interactionRange(target) + convert.range);
    return;
  }
  clearPath(entity);
  entity.activity = 'converting';
  entity.convertTicks = (entity.convertTicks ?? 0) + 1;
  const seconds = entity.convertTicks * TICK_SECONDS;
  if (seconds < convert.minSeconds) return;
  const ticksLeft = Math.max(1, Math.round((convert.maxSeconds - seconds) / TICK_SECONDS) + 1);
  if (random01(state) >= 1 / ticksLeft) return;
  spendConversionFaith(state, entity, target);
  // Owned Heresy help (28412): die instead of changing to the enemy's colour.
  // Resolve the defending player's attribute before any ownership transition.
  if ((playerAttributeFor(state, target.owner, 'heresy') ?? 0) > 0) {
    target.hp = 0;
    kill(state, target, entity.owner);
  } else {
    inheritConvertedUnit(state, target, entity.owner as PlayerId);
    if (isBuilding(target.kind)) { invalidateNavStep(state); invalidateDropSites(); }
    becomeIdle(target);
    clearPath(target);
  }
  target.convertTicks = undefined;
  recalculatePopulation(state);
  entity.convertTicks = undefined;
  becomeIdle(entity);
}

/**
 * Melee lands immediately; a ranged shot launches an arrow that resolves on
 * impact, so damage arrives when the projectile does.
 */
function applyDamage(
  state: GameState, target: Entity, attacks: AttackValue[], attackerId: number,
  origin: Point, ignoresArmor = false, attackerOwner?: Entity['owner'],
): void {
  if (target.dead || target.kind === 'relic') return;
  const dealt = damageFrom(state, target, attacks, origin, ignoresArmor);
  if (!Number.isFinite(dealt) || dealt <= 0) return;
  target.hp -= dealt;
  if (target.kind === 'resource') markResourceVisChanged(state, target);
  if (target.hp <= 0) {
    const attacker = findEntity(state, attackerId);
    if (!target.dead && attacker && !sameSide(state, attacker.owner, target.owner) && attacker.owner !== 0 && isUnit(attacker.kind) && isUnit(target.kind)) {
      const targetRules = unitRulesForEntity(state, target);
      // Gold reward from DAT kill bounties.
      const reward = unitRulesForEntity(state, attacker).killReward;
      const row = reward?.targets.find(t => t.unitId !== undefined ? t.unitId === targetRules.datId : t.classId === targetRules.datClass);
      if (row) playerFor(state, attacker.owner).gold += row.amount * (playerAttributeFor(state, attacker.owner, reward!.resource) ?? 0);
    }
    kill(state, target, attackerOwner ?? attacker?.owner);
    return;
  }
  // A wounded boar turns on whoever wounded it, which is what makes luring one
  // a decision rather than a formality. It hangs off taking damage rather than
  // off the swing that dealt it: villagers hunt with a bow, so the blow that
  // angers a boar usually arrives as an arrow.
  if (isAnimal(target.kind, rulesForPlayer(state, target.owner)) && unitRulesForEntity(state, target).attacks.some(a => a.amount > 0)
    && target.order.kind !== 'attack') {
    const foundAttacker = findEntity(state, attackerId);
    const attacker = foundAttacker && !foundAttacker.dead ? foundAttacker : undefined;
    if (attacker && !sameSide(state, attacker.owner, target.owner)) {
      target.order = { kind: 'attack', targetId: attackerId };
      invalidateAttackByTarget();
      target.activity = 'moving';
    }
  }
}

function damageFrom(state: GameState, target: Entity, attacks: AttackValue[], origin: Point, ignoresArmor = false): number {
  const resistance = !ignoresArmor ? 0 : isUnit(target.kind) ? unitRulesForEntity(state, target).abilityFlags
    : isBuilding(target.kind) ? buildingRulesForEntity(state, target).abilityFlags : 0;
  const armors = armorsOf(state, target);
  return computeDamage(attacks, ignoresArmor && !((resistance ?? 0) & 2)
    ? armors.map(a => a.class === 3 || a.class === 4 ? { ...a, amount: 0 } : a) : armors) * elevationDamageMultiplier(
    elevationAt(state, origin.x, origin.y), elevationAt(state, target.position.x, target.position.y),
  );
}

/**
 * How far a shot that goes wide lands from where it was aimed, when the rules
 * say nothing. The DAT states it per shooter (`accuracy_dispersion`, issue
 * #45) and every imported shooter that can miss carries it; this stands in
 * only for hand-written rules, where one tile is the board's own unit.
 */
const MISS_TILES = 1;

/** Where a target will be when a shot fired now reaches it. */
function leadPoint(state: GameState, shooter: Entity, target: Entity, speed: number): Point {
  if (target.dead || !(speed > 0) || !Number.isFinite(speed)) return { ...target.position };
  const velocity = velocityOf(state, target);
  if (velocity.x === 0 && velocity.y === 0) return { ...target.position };
  // Two passes: guess the flight time from the present distance, then re-time
  // it against where that guess puts the target. Deterministic and close
  // enough at these speeds -- the reference calls it "where the unit should be
  // when the arrow reaches it".
  let time = distance(shooter.position, target.position) / speed;
  for (let pass = 0; pass < 2; pass++) {
    const at = { x: target.position.x + velocity.x * time, y: target.position.y + velocity.y * time };
    time = distance(shooter.position, at) / speed;
  }
  return { x: target.position.x + velocity.x * time, y: target.position.y + velocity.y * time };
}

/** A unit's present velocity in tiles a second, from the step it is taking. */
function velocityOf(state: GameState, entity: Entity): Point {
  if (entity.dead) return { x: 0, y: 0 };
  const next = entity.path?.[0];
  if (!next || entity.activity !== 'moving') return { x: 0, y: 0 };
  if (!Number.isFinite(next.x) || !Number.isFinite(next.y)) return { x: 0, y: 0 };
  const dx = next.x - entity.position.x;
  const dy = next.y - entity.position.y;
  const gap = Math.hypot(dx, dy);
  if (!(gap >= 1e-6)) return { x: 0, y: 0 };
  const unit = isUnit(entity.kind) ? unitRulesForEntity(state, entity) : undefined;
  const speed = unit ? unit.speed + infantryCrewCount(state, entity) * (unit.infantryCrew?.speed ?? 0) : 0;
  if (!(speed > 0) || !Number.isFinite(speed)) return { x: 0, y: 0 };
  return { x: dx / gap * speed, y: dy / gap * speed };
}

/** Clamp a tile-space coordinate inside the map bounds so spread shots stay valid. */
function clampMapPoint(state: GameState, x: number, y: number): Point {
  return {
    x: state.width > 0 ? Math.max(0, Math.min(state.width - 1e-3, x)) : x,
    y: state.height > 0 ? Math.max(0, Math.min(state.height - 1e-3, y)) : y,
  };
}

/**
 * Symmetric lateral origin offset (in tiles, perpendicular to firing axis)
 * for projectile `shotIndex` in a same-tick multi-projectile salvo of size
 * `total`. Index 0 stays at exact center (`0`), while subsequent shots fan
 * symmetrically (`+1, -1, +2, -2, ...`) across `[-halfSpan, +halfSpan]`.
 */
function volleyLateralOffset(shotIndex: number, total: number, halfSpan: number): number {
  if (shotIndex <= 0 || total <= 1 || !(halfSpan > 0)) return 0;
  const pair = (shotIndex + 1) >> 1;
  const maxPair = Math.max(1, total >> 1);
  const sign = (shotIndex & 1) === 1 ? 1 : -1;
  return sign * (pair / maxPair) * halfSpan;
}

/** Unit forward (`ux, uy`) and perpendicular (`nx, ny`) frame from `from` to `to`. */
function firingAxes(from: Point, to: Point): { ux: number; uy: number; nx: number; ny: number } {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const len = Math.hypot(dx, dy);
  if (len > 1e-6) {
    const ux = dx / len, uy = dy / len;
    return { ux, uy, nx: -uy, ny: ux };
  }
  return { ux: 1, uy: 0, nx: 0, ny: 1 };
}

function releaseAttack(
  state: GameState, shooter: Entity, target: Entity,
  attacks: AttackValue[], projectileSpeed: number | undefined, launchHeight = 0,
  shot: Shot = {},
): void {
  if (!projectileSpeed) {
    applyDamage(state, target, attacks, shooter.id, shooter.position, shot.ignoresArmor);
    if (shot.blastRadius) applyBlast(state, target.position, shot.blastRadius,
      shot.blastAttackLevel ?? 2, attacks, target.id, shooter.owner, shooter.position, shot.ignoresArmor, shot.blastDamage, shooter.owner);
    return;
  }
  if (shooter.owner !== 0) seatValue(state.players, shooter.owner);
  const origin = shot.origin ? { ...shot.origin } : { ...shooter.position };
  let aim: Point;
  if (shot.aim) {
    aim = { ...shot.aim };
  } else {
    // A shot is aimed once and then flies. Without Ballistics it goes to where
    // the target stands at the moment of release, which is why a unit that keeps
    // walking is missed; with it, to where the target will be.
    const leads = shooterLeadsTarget(state, shooter);
    aim = leads
      ? leadPoint(state, shooter, target, projectileSpeed)
      : { ...target.position };
    // ...and whether it was aimed true at all is the DAT's own accuracy, read
    // through the owner's research because Thumb Ring is exactly a change to
    // it. A miss lands the shooter's own dispersion away, in a random direction.
    const accuracy = shot.accuracyPercent ?? 100;
    if (accuracy < 100 && random01(state) * 100 >= accuracy) {
      const angle = random01(state) * Math.PI * 2;
      const scatter = shot.accuracyDispersion ?? MISS_TILES;
      aim.x += Math.cos(angle) * scatter;
      aim.y += Math.sin(angle) * scatter;
    }
    if (shot.piercing && shot.piercingRange) {
      const dx = aim.x - shooter.position.x;
      const dy = aim.y - shooter.position.y;
      const length = Math.hypot(dx, dy);
      if (length > 1e-6) {
        aim.x = shooter.position.x + dx / length * shot.piercingRange;
        aim.y = shooter.position.y + dy / length * shot.piercingRange;
      }
    }
  }
  state.projectiles.push({
    id: state.nextId++,
    owner: shooter.owner,
    position: { ...origin },
    origin,
    targetId: target.id,
    shooterId: shooter.id,
    art: shot?.art ?? (isUnit(shooter.kind) ? (shooter.unpacked ? unitRulesForEntity(state, shooter).unpacked?.projectileArt
      : unitRulesForEntity(state, shooter).projectileArt) : undefined),
    attacks: attacks.map(a => ({ ...a })),
    speed: projectileSpeed,
    launchHeight,
    aim,
    ...(shot.interceptRadius !== undefined ? { interceptRadius: shot.interceptRadius } : {}),
    ...(shot.ignoresArmor ? { ignoresArmor: true } : {}),
    ...(shot.piercing ? {
      art: shot.piercing.unit,
      piercing: { radius: shot.piercing.radius, attacks: shot.piercing.attacks.map(a => ({ ...a })), hitIds: [] },
    } : {}),
    ...(shot.blastRadius ? { blastRadius: shot.blastRadius, blastAttackLevel: shot.blastAttackLevel } : {}),
  });
}

/**
 * Whether this shooter's owner has the technology that leads a moving target.
 *
 * Read off the effects rather than by name: Ballistics is one `set` of the
 * projectile's `smart_mode`, and asking what the researched technologies
 * actually do keeps the rule true for any content that turns it on elsewhere.
 */
function shooterLeadsTarget(state: GameState, shooter: Entity): boolean {
  if (shooter.owner === 0) return false;
  for (const key of playerFor(state, shooter.owner as PlayerId).researched) {
    for (const effect of technologyFor(rulesForPlayer(state, shooter.owner), key)?.effects ?? []) {
      if (effect.attribute === 'leadsTarget' && effect.amount >= 1) return true;
    }
  }
  return false;
}

/**
 * A siege shot hurts what it lands beside. AoE2's mangonel is no respecter of
 * sides — its own army takes the same stone — which is what makes one a
 * decision rather than free damage. The DAT gives the radius, and its
 * `blast_attack_level` against each bystander's `blast_defense_level` decides
 * who is caught: a thing is hit when its defense level is at least the
 * attack level. Units are 3, buildings 2, trees 1, bushes and mines 0, so a
 * mangonel (2) reaches soldiers and the house they stand beside, and an
 * onager (1) fells the trees as well (issue #46). Everything caught takes the
 * full hit; the DAT states no falloff.
 */
function applyBlast(
  state: GameState, at: Point, radius: number, attackLevel: number, attacks: AttackValue[],
  directHitId: number, excludeOwner?: Entity['owner'], origin: Point = at, ignoresArmor = false,
  blastDamage = 1, killer: Entity['owner'] = excludeOwner ?? 0,
): void {
  if (!(radius > 0) || !Number.isFinite(radius) || !Number.isFinite(blastDamage) || blastDamage === 0) return;
  if (state.entities.length > 128 && state.width > 0 && state.height > 0) {
    const spatial = getSpatialEntities(state);
    const { nonResRefs, tileHead, resNext, resRefs } = spatial;
    const nonResSnap = nonResRefs.slice();
    const maxResHalf = spatialMaxResHalf(spatial);
    const pad = radius + maxResHalf + 1;
    const x0 = Math.max(0, Math.floor(at.x - pad));
    const x1 = Math.min(state.width - 1, Math.ceil(at.x + pad));
    const y0 = Math.max(0, Math.floor(at.y - pad));
    const y1 = Math.min(state.height - 1, Math.ceil(at.y + pad));
    const w = state.width;
    for (let y = y0; y <= y1; y++) {
      const row = y * w;
      for (let x = x0; x <= x1; x++) {
        for (let k = tileHead[row + x]; k !== -1; k = resNext[k]) {
          const other = resRefs[k];
          if (other.dead || other.id === directHitId) continue;
          if (excludeOwner !== undefined && sameSide(state, other.owner, excludeOwner)) continue;
          if (blastDefenseLevelOf(state, other) < attackLevel) continue;
          if (distance(other.position, at) - other.radius > radius) continue;
          other.amount = 0;
          markResourceDirty(state, other);
          if ((state.solidResourceVersion ?? 0) >= 2) invalidateSolidPiles(state, other);
        }
      }
    }
    for (let i = 0, len = nonResSnap.length; i < len; i++) {
      const other = nonResSnap[i];
      if (other.dead || other.kind === 'relic' || other.id === directHitId) continue;
      if (excludeOwner !== undefined && sameSide(state, other.owner, excludeOwner)) continue;
      if (blastDefenseLevelOf(state, other) < attackLevel) continue;
      if (distance(other.position, at) - other.radius > radius) continue;
      if (other.kind === 'resource') {
        other.amount = 0;
        markResourceDirty(state, other);
        if ((state.solidResourceVersion ?? 0) >= 2) invalidateSolidPiles(state, other);
        continue;
      }
      const splash = blastDamage < 0 ? -blastDamage : damageFrom(state, other, attacks, origin, ignoresArmor) * blastDamage;
      if (!Number.isFinite(splash) || splash <= 0) continue;
      other.hp -= splash;
      if (other.hp <= 0) kill(state, other, killer);
    }
    return;
  }
  for (const other of [...state.entities]) {
    if (other.dead || other.kind === 'relic' || other.id === directHitId) continue;
    if (excludeOwner !== undefined && sameSide(state, other.owner, excludeOwner)) continue;
    if (blastDefenseLevelOf(state, other) < attackLevel) continue;
    if (distance(other.position, at) - other.radius > radius) continue;
    if (other.kind === 'resource') {
      // A tree caught by an onager's stone comes down and yields nothing, as
      // in AoE2: a felled node is a spent one.
      other.amount = 0;
      markResourceDirty(state, other);
      if ((state.solidResourceVersion ?? 0) >= 2) invalidateSolidPiles(state, other);
      continue;
    }
    const splash = blastDamage < 0 ? -blastDamage : damageFrom(state, other, attacks, origin, ignoresArmor) * blastDamage;
    if (!Number.isFinite(splash) || splash <= 0) continue;
    other.hp -= splash;
    if (other.hp <= 0) kill(state, other, killer);
  }
}

/**
 * How resistant a thing is to a blast that lands beside it, from its rules.
 * Where the rules say nothing, the DAT's own division stands in: every unit
 * 3, every building 2, a tree 1 and any other node 0.
 */
function blastDefenseLevelOf(state: GameState, entity: Entity): number {
  if (isBuilding(entity.kind)) return buildingRulesForEntity(state, entity).blastDefenseLevel ?? 2;
  if (entity.kind === 'resource') {
    const node = Object.values(state.rules.nodes).find(n => n.resource === entity.resourceKind);
    return node?.blastDefenseLevel ?? (entity.resourceKind === 'wood' ? 1 : 0);
  }
  return isUnit(entity.kind) ? unitRulesForEntity(state, entity).blastDefenseLevel ?? 3 : 3;
}

/** Closest approach of the segment a->b to a point, for a swept hit test. */
function pointToSegment(point: Point, a: Point, b: Point): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lengthSquared = dx * dx + dy * dy;
  if (lengthSquared < 1e-12) return distance(point, a);
  let t = ((point.x - a.x) * dx + (point.y - a.y) * dy) / lengthSquared;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(point.x - (a.x + dx * t), point.y - (a.y + dy * t));
}

/**
 * An arrow flies to the spot it was aimed at, and does not steer on the way.
 *
 * It hits its target if the target's body is still somewhere along the line it
 * travels, which is what makes the reference's three cases come out right: a
 * unit standing still is hit, one walking across the shot is missed, and one
 * walking straight at the shooter is hit anyway because it is still on the
 * line. Missing a moving target is the whole reason Ballistics exists.
 *
 * If the shot reaches its aim without touching the target it lands there, and
 * whoever else happens to be standing on that spot takes it instead -- an
 * arrow does not know it was meant for somebody else.
 */
function updateProjectiles(state: GameState): void {
  const remaining: typeof state.projectiles = [];
  for (const projectile of state.projectiles) {
    if (projectile.impact) {
      projectile.impact.remainingTicks -= 1;
      if (projectile.impact.remainingTicks > 0) remaining.push(projectile);
      continue;
    }
    const step = projectile.speed * TICK_SECONDS;
    const dx = projectile.aim.x - projectile.position.x;
    const dy = projectile.aim.y - projectile.position.y;
    const gap = Math.hypot(dx, dy);
    if (!Number.isFinite(gap)) continue;
    const zeroStep = !(step > 0) || !Number.isFinite(step);
    const landing = zeroStep || gap <= step;
    const next = landing ? { ...projectile.aim } : {
      x: projectile.position.x + dx / gap * step,
      y: projectile.position.y + dy / gap * step,
    };

    if (projectile.piercing) {
      const bolt = projectile.piercing;
      // Copy candidate slice because applyDamage can kill/ungarrison entities.
      const candidates = nonResourcesOf(state).slice();
      for (let i = 0, len = candidates.length; i < len; i++) {
        const other = candidates[i];
        if (other.dead || other.kind === 'resource' || sameSide(state, other.owner, projectile.owner) || bolt.hitIds.includes(other.id)) continue;
        if (pointToSegment(other.position, projectile.position, next) > other.radius + bolt.radius) continue;
        bolt.hitIds.push(other.id);
        applyDamage(state, other, other.id === projectile.targetId ? projectile.attacks : bolt.attacks, projectile.shooterId, projectile.origin, false, projectile.owner);
      }
      if (!landing) {
        projectile.position = next;
        remaining.push(projectile);
      }
      continue;
    }

    // Anything outside the shooter's team can be struck, gaia's animals included:
    // a hunter's arrow is the same arrow.
    let intended: Entity | undefined;
    if (projectile.interceptRadius !== undefined) {
      const candidates = nonResourcesOf(state);
      let bestDist = Infinity;
      for (let i = 0, len = candidates.length; i < len; i++) {
        const e = candidates[i];
        if (e.dead || sameSide(state, e.owner, projectile.owner) || e.kind === 'resource' || e.kind === 'relic') continue;
        if (pointToSegment(e.position, projectile.position, next) > e.radius + projectile.interceptRadius) continue;
        const d = distance(e.position, projectile.position);
        if (d < bestDist || (d === bestDist && intended !== undefined && e.id < intended.id)) {
          bestDist = d;
          intended = e;
        }
      }
    } else {
      const foundTarget = findEntity(state, projectile.targetId);
      if (foundTarget && !foundTarget.dead && !sameSide(state, foundTarget.owner, projectile.owner)) {
        intended = foundTarget;
      }
    }
    if (intended && pointToSegment(intended.position, projectile.position, next) <= intended.radius + (projectile.interceptRadius ?? 0)) {
      const at = { ...intended.position };
      applyDamage(state, intended, projectile.attacks, projectile.shooterId, projectile.origin, projectile.ignoresArmor, projectile.owner);
      if (projectile.blastRadius) {
        applyBlast(state, at, projectile.blastRadius, projectile.blastAttackLevel ?? 0,
          projectile.attacks, intended.id, undefined, projectile.origin, projectile.ignoresArmor, 1, projectile.owner);
      }
      if (beginProjectileImpact(projectile, at)) remaining.push(projectile);
      continue;
    }
    if (!landing) {
      projectile.position = next;
      remaining.push(projectile);
      continue;
    }
    const at = { ...projectile.aim };
    const struck = struckBy(state, projectile, at);
    if (struck) applyDamage(state, struck, projectile.attacks, projectile.shooterId, projectile.origin, projectile.ignoresArmor, projectile.owner);
    if (projectile.blastRadius) {
      applyBlast(state, at, projectile.blastRadius, projectile.blastAttackLevel ?? 0,
        projectile.attacks, struck?.id ?? -1, undefined, projectile.origin, projectile.ignoresArmor, 1, projectile.owner);
    }
    if (beginProjectileImpact(projectile, at)) remaining.push(projectile);
  }
  state.projectiles = remaining;
}

/** Who is standing where a shot came down, if anybody. */
function struckBy(state: GameState, projectile: Projectile, at: Point): Entity | undefined {
  let closest: Entity | undefined;
  let best = Infinity;
  const candidates = nonResourcesOf(state);
  for (let i = 0, len = candidates.length; i < len; i++) {
    const entity = candidates[i];
    if (entity.dead || entity.kind === 'resource' || sameSide(state, entity.owner, projectile.owner)) continue;
    const gap = distance(entity.position, at);
    if (gap > entity.radius) continue;
    // Ties broken by id, so the same shot lands on the same head in a replay.
    if (gap < best || (gap === best && closest !== undefined && entity.id < closest.id)) {
      best = gap;
      closest = entity;
    }
  }
  return closest;
}

/** The TC Manual names this family, not all siege or all area weapons. */
function guardsFriendlyBlast(entity: Entity, rules: UnitRules): boolean {
  return entity.kind === 'mangonel' || entity.kind === 'onager'
    || rules.datId === 280 || rules.datId === 550 || rules.datId === 588;
}

/** Bounded prediction: current friendly bodies around the target and nominal
 * led aim, using the same eligibility/radius test as actual splash. Future
 * friendly movement and interception/scatter remain native calibration (#131). */
function automaticBlastRisk(state: GameState, entity: Entity, target: Entity, rules: UnitRules): boolean {
  if (!guardsFriendlyBlast(entity, rules) || !rules.projectileSpeed || !rules.blastRadius) return false;
  const points = [target.position];
  if (shooterLeadsTarget(state, entity)) points.push(leadPoint(state, entity, target, rules.projectileSpeed));
  return nonResourcesOf(state).some(other => !other.dead && sameSide(state, other.owner, entity.owner) && other.kind !== 'relic'
    && blastDefenseLevelOf(state, other) >= (rules.blastAttackLevel ?? 0)
    && points.some(at => distance(other.position, at) - other.radius <= rules.blastRadius!));
}

/** Replay initialization only. Marker-less snapshots already select this policy. */
export function useLegacyTrebuchetTargeting(state: GameState): void {
  delete state.trebuchetTargetingVersion;
}

/** Idle military units acquire the nearest living enemy in line of sight. */
function autoAcquire(state: GameState, entity: Entity): void {
  if (entity.order.kind !== 'idle' || !isUnit(entity.kind) || entity.kind === 'villager'
    || entity.kind === 'trade-cart' || isAnimal(entity.kind, rulesForPlayer(state, entity.owner))) return;
  acquireAutomaticTarget(state, entity);
}

function findNearestAutomaticTarget(state: GameState, entity: Entity): Entity | undefined {
  const rules = unitRulesForEntity(state, entity);
  const atkList = rules.unpacked?.attacks ?? rules.attacks;
  let hasPositiveAttack = false;
  for (let i = 0, len = atkList.length; i < len; i++) {
    if (atkList[i].amount > 0) { hasPositiveAttack = true; break; }
  }
  if (!hasPositiveAttack) return undefined;
  // Native build185872: idle packed engines do not deploy even for a visible
  // in-range building. Public attack orders still approach and unpack normally.
  // Pre-v8 recordings/marker-less snapshots retain suppression-aware deployment.
  if (rules.unpacked && !entity.unpacked
    && (state.trebuchetTargetingVersion === 1 || entity.autoUnpackSuppressed)) return undefined;
  const los = Math.min(rules.lineOfSight, rules.searchRadius ?? rules.lineOfSight);
  const ex = entity.position.x, ey = entity.position.y;
  const owner = entity.owner;
  const v20 = ecoPlaytestV20(state);
  const herdKinds = v20 ? allHerdableKinds(state.rules) : undefined;
  const useMask = activeHostileMaskValid && owner >= 0 && owner <= 5;
  const hMask = useMask ? activeHostileMask[owner] : 0;
  let best: Entity | undefined;
  let bestDistance = Infinity;

  const spatial = ensureNonResSpatialGrid(state);
  if (spatial !== undefined) {
    const { grid, nonRes } = spatial;
    const head = grid.head, next = grid.next;
    const cols = grid.cols, rows = grid.rows;
    const boxReach = los + grid.maxRadius + 2.5;
    const c0 = Math.max(0, Math.floor(ex - boxReach) >> NON_RES_CELL_SHIFT);
    const c1 = Math.min(cols - 1, Math.floor(ex + boxReach) >> NON_RES_CELL_SHIFT);
    const r0 = Math.max(0, Math.floor(ey - boxReach) >> NON_RES_CELL_SHIFT);
    const r1 = Math.min(rows - 1, Math.floor(ey + boxReach) >> NON_RES_CELL_SHIFT);
    let hitCount = 0;
    let overflow: number[] | undefined;
    for (let r = r0; r <= r1; r++) {
      const rowBase = r * cols;
      for (let c = c0; c <= c1; c++) {
        for (let idx = head[rowBase + c]; idx !== -1; idx = next[idx]) {
          const candidate = nonRes[idx];
          if (candidate.dead) continue;
          const cOwner = candidate.owner;
          if (useMask ? ((hMask & (1 << cOwner)) === 0) : !hostileTarget(state, owner, cOwner)) continue;
          const maxD = los + candidate.radius;
          const dx = candidate.position.x - ex;
          if (dx > maxD || dx < -maxD) continue;
          const dy = candidate.position.y - ey;
          if (dy > maxD || dy < -maxD) continue;
          if (Math.hypot(dx, dy) - candidate.radius > los) continue;
          if (herdKinds !== undefined && herdKinds.has(candidate.kind) && isLivingHerdable(state, candidate)) continue;
          if (rules.unpacked && (candidate.hp <= 0 || !isBuilding(candidate.kind)
            || !isEntityVisible(state, owner as PlayerId, candidate)
            || !inRange(entity, candidate, .35 + rules.unpacked.range)
            || (rules.unpacked.minRange > 0 && inRange(entity, candidate, rules.unpacked.minRange)))) continue;
          if (overflow !== undefined) {
            overflow.push(idx);
          } else if (hitCount < targetHitIdxScratch.length) {
            let pos = hitCount;
            while (pos > 0 && targetHitIdxScratch[pos - 1] > idx) {
              targetHitIdxScratch[pos] = targetHitIdxScratch[pos - 1];
              pos--;
            }
            targetHitIdxScratch[pos] = idx;
            hitCount++;
          } else {
            overflow = Array.from(targetHitIdxScratch.subarray(0, hitCount));
            overflow.push(idx);
          }
        }
      }
    }
    if (overflow !== undefined) {
      overflow.sort((a, b) => a - b);
      for (let i = 0, len = overflow.length; i < len; i++) {
        const candidate = nonRes[overflow[i]];
        const d = distance(entity.position, candidate.position) - candidate.radius;
        if (d <= los && (d < bestDistance - 1e-9 || (Math.abs(d - bestDistance) <= 1e-9 && (best?.id ?? Infinity) > candidate.id))) {
          if (automaticBlastRisk(state, entity, candidate, rules)) continue;
          best = candidate;
          bestDistance = d;
        }
      }
    } else {
      for (let i = 0; i < hitCount; i++) {
        const candidate = nonRes[targetHitIdxScratch[i]];
        const d = distance(entity.position, candidate.position) - candidate.radius;
        if (d <= los && (d < bestDistance - 1e-9 || (Math.abs(d - bestDistance) <= 1e-9 && (best?.id ?? Infinity) > candidate.id))) {
          if (automaticBlastRisk(state, entity, candidate, rules)) continue;
          best = candidate;
          bestDistance = d;
        }
      }
    }
    return best;
  }

  const candidates = nonResourcesOf(state);
  for (let i = 0, len = candidates.length; i < len; i++) {
    const candidate = candidates[i];
    if (candidate.dead) continue;
    const cOwner = candidate.owner;
    if (useMask ? ((hMask & (1 << cOwner)) === 0) : !hostileTarget(state, owner, cOwner)) continue;
    const maxD = los + candidate.radius;
    const dx = candidate.position.x - ex;
    if (dx > maxD || dx < -maxD) continue;
    const dy = candidate.position.y - ey;
    if (dy > maxD || dy < -maxD) continue;
    if (herdKinds !== undefined && herdKinds.has(candidate.kind) && isLivingHerdable(state, candidate)) continue;
    if (rules.unpacked && (candidate.hp <= 0 || !isBuilding(candidate.kind)
      || !isEntityVisible(state, owner as PlayerId, candidate)
      || !inRange(entity, candidate, .35 + rules.unpacked.range)
      || (rules.unpacked.minRange > 0 && inRange(entity, candidate, rules.unpacked.minRange)))) continue;
    const d = Math.hypot(dx, dy) - candidate.radius;
    if (d <= los && (d < bestDistance - 1e-9 || (Math.abs(d - bestDistance) <= 1e-9 && (best?.id ?? Infinity) > candidate.id))) {
      if (automaticBlastRisk(state, entity, candidate, rules)) continue;
      best = candidate;
      bestDistance = d;
    }
  }
  return best;
}

/** Also lets a holding catapult choose a different safe target at the existing
 * acquisition cadence. If none is safe, retain its current automatic order. */
function acquireAutomaticTarget(state: GameState, entity: Entity): void {
  const rules = unitRulesForEntity(state, entity);
  const best = findNearestAutomaticTarget(state, entity);
  if (best) {
    entity.order = rules.unpacked || guardsFriendlyBlast(entity, rules)
      ? { kind: 'attack', targetId: best.id, automatic: true }
      : { kind: 'attack', targetId: best.id };
    invalidateAttackByTarget();
    entity.activity = 'moving';
  }
}

/**
 * Execute an Attack-Move or Patrol order without ever losing the unit's route:
 * engage any visible hostile in line of sight along the way, and immediately
 * resume advancing along the attack-move / patrol path once the target dies or
 * leaves sight.
 */
function updateAttackMoveOrPatrol(
  state: GameState, grid: NavGrid, entity: Entity, getUnits: () => readonly Entity[],
): void {
  const order = entity.order;
  if (order.kind !== 'attack-move' && order.kind !== 'patrol') return;

  if (order.engageTargetId !== undefined) {
    const rawEngaged = findEntity(state, order.engageTargetId);
    const engaged = rawEngaged && !rawEngaged.dead ? rawEngaged : undefined;
    if (!engaged || sameSide(state, engaged.owner, entity.owner) || engaged.hp <= 0
      || !isEntityVisible(state, entity.owner as PlayerId, engaged)) {
      order.engageTargetId = undefined;
      entity.attackWindup = undefined;
      entity.attackVolley = undefined;
      entity.attackWeapon = undefined;
      clearPath(entity);
    }
  }

  if (order.engageTargetId === undefined) {
    const found = findNearestAutomaticTarget(state, entity);
    if (found && isEntityVisible(state, entity.owner as PlayerId, found)) {
      order.engageTargetId = found.id;
      clearPath(entity);
    }
  }

  if (order.engageTargetId !== undefined) {
    const engagedId = order.engageTargetId;
    entity.order = { kind: 'attack', targetId: engagedId, automatic: true };
    updateAttacker(state, grid, entity, getUnits);
    const engagedTarget = entity.order.kind === 'attack' ? findEntity(state, engagedId) : undefined;
    const stillEngaged = engagedTarget !== undefined && !engagedTarget.dead && engagedTarget.hp > 0;
    order.engageTargetId = stillEngaged ? engagedId : undefined;
    entity.order = order;
    if (stillEngaged) return;
    // Target died or became unreachable on this tick: resume advancing along the route.
    clearPath(entity);
  }

  const rules = unitRulesForEntity(state, entity);
  const destination = order.kind === 'attack-move' ? order.target : order.waypoints[order.index];
  if (!destination) {
    becomeIdle(entity);
    return;
  }
  entity.activity = 'moving';
  if (moveAlong(state, grid, entity, destination, rules.speed)) {
    if (order.kind === 'attack-move') {
      becomeIdle(entity);
    } else if (order.waypoints.length > 1) {
      order.index = (order.index + 1) % order.waypoints.length;
      clearPath(entity);
    } else {
      becomeIdle(entity);
    }
  }
}

/**
 * Towers shoot the nearest enemy in range on the same windup/reload clock as
 * units. They never move or lose their target to separation, so this is the
 * attacker loop without the approach.
 */
function updateTower(state: GameState, entity: Entity): void {
  if (entity.buildProgress !== undefined) return;
  // Fast O(1) skip for the vast majority of completed buildings (houses, farms,
  // camps, production buildings) that have no attack, or ungarrisoned buildings
  // without their own projectile (e.g. TCs).
  const baseBuilding = entity.convertedBuildingRules
    ?? rulesForPlayer(state, entity.owner).buildings[entity.kind as BuildingKind];
  if (!baseBuilding.attack) return;
  const baseVolley = baseBuilding.garrison?.volley;
  if (baseVolley && !baseVolley.ownProjectile && !entity.garrison?.length) {
    entity.attackWindup = undefined;
    return;
  }
  const attack = buildingRulesForEntity(state, entity).attack;
  if (!attack) return;
  if (!volleyFires(state, entity)) { entity.attackWindup = undefined; return; }
  let target: Entity | undefined;
  let bestDistance = Infinity;

  // An ordered target overrides the tower's own choice for as long as it lives
  // and stays in range; once it does not, the tower goes back to defending
  // itself rather than sitting idle on a target it can no longer reach.
  if (entity.order.kind === 'attack') {
    const found = findEntity(state, (entity.order as { targetId: number }).targetId);
    const ordered = found && !found.dead && (!state.armies || hostileTarget(state, entity.owner, found.owner))
      ? found : undefined;
    const reachable = ordered
      && distance(entity.position, ordered.position) - ordered.radius <= entity.radius + attack.range
      && !tooClose(state, entity, ordered);
    if (ordered && reachable) {
      target = ordered;
    } else if (!ordered) {
      entity.order = { kind: 'idle' };
    }
  }

  if (!target) {
    const maxRange = entity.radius + attack.range;
    const ex = entity.position.x, ey = entity.position.y;
    const owner = entity.owner;
    const v20 = ecoPlaytestV20(state);
    const herdKinds = v20 ? allHerdableKinds(state.rules) : undefined;
    const useMask = activeHostileMaskValid && owner >= 0 && owner <= 5;
    const hMask = useMask ? activeHostileMask[owner] : 0;
    const consider = (candidate: Entity): void => {
      // Buildings are valid targets too, but a unit in range is the live threat,
      // so units outrank them however close the building is.
      if (target && isUnit(target.kind) && !isUnit(candidate.kind)) return;
      const dx = candidate.position.x - ex;
      const dy = candidate.position.y - ey;
      const outranks = isUnit(candidate.kind) && target && !isUnit(target.kind);
      const d = Math.hypot(dx, dy) - candidate.radius;
      if (d > maxRange) return;
      // ...and not somebody stood against the wall, inside the minimum range
      // the DAT gives a tower. Murder Holes is the technology that removes it.
      if (tooClose(state, entity, candidate)) return;
      if (outranks || d < bestDistance - 1e-9 || (Math.abs(d - bestDistance) <= 1e-9 && (target?.id ?? Infinity) > candidate.id)) {
        target = candidate;
        bestDistance = d;
      }
    };
    const spatial = ensureNonResSpatialGrid(state);
    if (spatial !== undefined) {
      const { grid, nonRes } = spatial;
      const head = grid.head, next = grid.next;
      const cols = grid.cols, rows = grid.rows;
      const boxReach = maxRange + grid.maxRadius + 2.5;
      const c0 = Math.max(0, Math.floor(ex - boxReach) >> NON_RES_CELL_SHIFT);
      const c1 = Math.min(cols - 1, Math.floor(ex + boxReach) >> NON_RES_CELL_SHIFT);
      const r0 = Math.max(0, Math.floor(ey - boxReach) >> NON_RES_CELL_SHIFT);
      const r1 = Math.min(rows - 1, Math.floor(ey + boxReach) >> NON_RES_CELL_SHIFT);
      let hitCount = 0;
      let overflow: number[] | undefined;
      for (let r = r0; r <= r1; r++) {
        const rowBase = r * cols;
        for (let c = c0; c <= c1; c++) {
          for (let idx = head[rowBase + c]; idx !== -1; idx = next[idx]) {
            const candidate = nonRes[idx];
            if (candidate.dead) continue;
            const cOwner = candidate.owner;
            if (useMask ? ((hMask & (1 << cOwner)) === 0) : !hostileTarget(state, owner, cOwner)) continue;
            const maxReach = maxRange + candidate.radius;
            const dx = candidate.position.x - ex;
            if (dx > maxReach || dx < -maxReach) continue;
            const dy = candidate.position.y - ey;
            if (dy > maxReach || dy < -maxReach) continue;
            if (herdKinds !== undefined && herdKinds.has(candidate.kind) && isLivingHerdable(state, candidate)) continue;
            if (overflow !== undefined) {
              overflow.push(idx);
            } else if (hitCount < targetHitIdxScratch.length) {
              let pos = hitCount;
              while (pos > 0 && targetHitIdxScratch[pos - 1] > idx) {
                targetHitIdxScratch[pos] = targetHitIdxScratch[pos - 1];
                pos--;
              }
              targetHitIdxScratch[pos] = idx;
              hitCount++;
            } else {
              overflow = Array.from(targetHitIdxScratch.subarray(0, hitCount));
              overflow.push(idx);
            }
          }
        }
      }
      if (overflow !== undefined) {
        overflow.sort((a, b) => a - b);
        for (let i = 0, len = overflow.length; i < len; i++) consider(nonRes[overflow[i]]);
      } else {
        for (let i = 0; i < hitCount; i++) consider(nonRes[targetHitIdxScratch[i]]);
      }
    } else {
      const candidates = nonResourcesOf(state);
      for (let i = 0, len = candidates.length; i < len; i++) {
        const candidate = candidates[i];
        if (candidate.dead) continue;
        const cOwner = candidate.owner;
        if (useMask ? ((hMask & (1 << cOwner)) === 0) : !hostileTarget(state, owner, cOwner)) continue;
        const maxReach = maxRange + candidate.radius;
        const dx = candidate.position.x - ex;
        if (dx > maxReach || dx < -maxReach) continue;
        const dy = candidate.position.y - ey;
        if (dy > maxReach || dy < -maxReach) continue;
        if (herdKinds !== undefined && herdKinds.has(candidate.kind) && isLivingHerdable(state, candidate)) continue;
        consider(candidate);
      }
    }
  }
  if (!target) { entity.attackWindup = undefined; return; }
  if (entity.attackCooldown !== undefined && entity.attackCooldown > 0) {
    entity.attackCooldown -= 1;
    return;
  }
  if (entity.attackWindup === undefined) {
    entity.attackWindup = Math.max(1, Math.round(attack.releaseSeconds * TICKS_PER_SECOND));
  }
  entity.attackWindup -= 1;
  if (entity.attackWindup <= 0) {
    const volley = buildingRulesForEntity(state, entity).garrison?.volley;
    const totalShots = volley ? volleyArrows(state, entity) : 1;
    const halfSpan = totalShots > 1 ? (entity.radius >= 1.5 ? 0.44 : 0.34) : 0;
    const axes = totalShots > 1 ? firingAxes(entity.position, target.position) : undefined;
    const shotOrigin = (shotIndex: number): Point | undefined => {
      if (!axes || shotIndex <= 0) return undefined;
      const lateral = volleyLateralOffset(shotIndex, totalShots, halfSpan);
      return lateral !== 0
        ? clampMapPoint(state, entity.position.x + axes.nx * lateral, entity.position.y + axes.ny * lateral)
        : undefined;
    };
    let shotIndex = 0;
    // The building's own arrow first, where it has one...
    if (!volley || volley.ownProjectile) {
      releaseAttack(state, entity, target, attack.attacks, attack.projectileSpeed, attack.launchHeight,
        { accuracyPercent: attack.accuracyPercent, art: attack.projectileArt,
          blastRadius: attack.blastRadius, blastAttackLevel: attack.blastAttackLevel });
      shotIndex++;
    }
    // ...then the rest of the volley (issue #75): the DAT's base arrows and
    // those the garrison adds, each the secondary projectile's own shot at
    // the same target. A town center's are all of this kind.
    if (volley) {
      const extra = totalShots - shotIndex;
      for (let arrow = 0; arrow < extra; arrow++, shotIndex++) {
        const origin = shotOrigin(shotIndex);
        releaseAttack(state, entity, target, volley.arrowAttacks ?? attack.attacks,
          volley.arrowSpeed ?? attack.projectileSpeed, attack.launchHeight,
          { accuracyPercent: attack.accuracyPercent, art: volley.arrowArt, ...(origin ? { origin } : {}) });
      }
    }
    entity.attackWindup = undefined;
    entity.attackCooldown = Math.max(
      1,
      Math.round(attack.reloadSeconds * TICKS_PER_SECOND) - Math.max(1, Math.round(attack.releaseSeconds * TICKS_PER_SECOND)),
    );
  }
}

function updateAutoScout(state: GameState, grid: NavGrid, entity: Entity): void {
  if (entity.order.kind !== 'auto-scout') return;
  if (!canAutoScout(state, entity)) { becomeIdle(entity); return; }
  const rules = unitRulesForEntity(state, entity);
  const currentOrder = () => entity.order as Extract<Order, { kind: 'auto-scout' }>;
  const writeOrder = (target: Point | undefined, heading: Point | undefined, failed: number[] | undefined): void => {
    entity.order = {
      kind: 'auto-scout',
      ...(target ? { target } : {}),
      ...(heading ? { heading } : {}),
      ...(failed?.length ? { failed } : {}),
    };
  };
  const pickNext = (excludeVisibleNow: boolean): boolean => {
    const failed = currentOrder().failed;
    const next = pickAutoScoutTarget(state, entity, { excludeVisibleNow });
    if (!next) return false;
    writeOrder(next.target, next.heading, failed);
    entity.path = findPath(next.grid, entity.position, next.target);
    entity.pathGoal = { ...next.target };
    entity.stuckTicks = 0;
    return true;
  };
  const markFailed = (point: Point): void => {
    const tile = tileOf(point);
    if (tile.x < 0 || tile.y < 0 || tile.x >= state.width || tile.y >= state.height) return;
    const idx = tile.y * state.width + tile.x;
    const prev = currentOrder();
    const list = prev.failed ? [...prev.failed] : [];
    if (!list.includes(idx) && list.length < 256) list.push(idx);
    writeOrder(prev.target, prev.heading, list);
  };

  const initial = currentOrder();
  if (!initial.target) {
    if (!pickNext(false)) { becomeIdle(entity); return; }
  } else if ((entity.stuckTicks ?? 0) >= 20) {
    markFailed(initial.target);
    if (!pickNext(false)) { becomeIdle(entity); return; }
  } else if (state.tick % 10 === 0 && !targetStillReveals(state, entity, initial.target)) {
    if (!pickNext(false)) { becomeIdle(entity); return; }
  }

  const target = currentOrder().target!;
  const before = { ...entity.position };
  entity.activity = 'moving';
  let moveGrid = grid;
  const goalChanged = !entity.pathGoal
    || Math.abs(entity.pathGoal.x - target.x) > 0.5 || Math.abs(entity.pathGoal.y - target.y) > 0.5;
  const nextBlocked = entity.path?.length
    ? isBlocked(grid.routing ?? grid, Math.floor(entity.path[0].x), Math.floor(entity.path[0].y))
    : false;
  if (goalChanged || nextBlocked || !entity.path || (entity.stuckTicks ?? 0) > 30) {
    const known = buildKnownNavGrid(state, entity.owner as PlayerId, restrictionOf(rulesForPlayer(state, entity.owner), entity));
    moveGrid = { width: grid.width, height: grid.height, blocked: grid.blocked, routing: known };
  }
  if (moveAlong(state, moveGrid, entity, target, rules.speed)) {
    if (distance(entity.position, target) > 0.6) markFailed(target);
    if (!pickNext(true)) {
      if (distance(before, entity.position) <= 1e-9) {
        becomeIdle(entity);
      } else {
        const cur = currentOrder();
        writeOrder(undefined, cur.heading, cur.failed);
        clearPath(entity);
      }
    }
  }
}

function updateUnit(
  state: GameState,
  grid: NavGrid,
  entity: Entity,
  builderCounts: Map<number, number>,
  healedTargets: Set<number>,
  getUnits: () => readonly Entity[],
): void {
  rechargeFireCharge(state, entity);
  if (entity.charge !== undefined) {
    const alternate = unitRulesForEntity(state, entity).alternateAttack;
    if (alternate) entity.charge = Math.min(alternate.maximum, entity.charge + alternate.rechargePerSecond * TICK_SECONDS);
  }
  rechargeFaith(state, entity);
  // A siege engine being set up or packed away does nothing else while it is:
  // the DAT gives the pair a work rate and this spends it (issue #28).
  if (entity.packingTicks !== undefined) {
    entity.activity = 'idle';
    entity.packingTicks -= 1;
    if (entity.packingTicks > 0) return;
    entity.packingTicks = undefined;
    entity.unpacked = !entity.unpacked;
    return;
  }
  // A finished order hands over to whatever was queued behind it. The click
  // is turned into an order here rather than when it was given, so a waypoint
  // onto a tree that has since been felled becomes a walk to where it stood
  // instead of an order to gather nothing.
  if (entity.order.kind === 'idle' && entity.orderQueue?.length) {
    // A queued build entry means "raise that foundation" (#406): a site that
    // another builder finished, or that is gone, is not an order to garrison
    // inside it or walk to where it stood. Drop stale build entries and fall
    // through to whatever is queued behind them.
    if (state.orderQueueVersion !== undefined) {
      let skippedFarm: Entity | undefined;
      while (entity.orderQueue?.length && entity.orderQueue[0].build) {
        const head = entity.orderQueue[0];
        const foundSite = head.targetId === undefined ? undefined : findEntity(state, head.targetId);
        const site = foundSite && !foundSite.dead ? foundSite : undefined;
        if (site && site.buildProgress !== undefined) break;
        if (ecoPlaytestV20(state) && site && site.kind === 'farm' && site.owner === entity.owner
          && site.buildProgress === undefined) {
          skippedFarm = site;
        }
        entity.orderQueue = entity.orderQueue.slice(1);
      }
      if (ecoPlaytestV20(state) && entity.orderQueue && entity.orderQueue.length === 0) {
        entity.orderQueue = undefined;
      }
      if (ecoPlaytestV20(state) && !entity.orderQueue?.length && skippedFarm
        && !entity.dead && entity.kind === 'villager') {
        if (isGatherable(state, skippedFarm, entity)) {
          assignOrder(state, entity, skippedFarm.position, skippedFarm);
          clearPath(entity);
        } else {
          const nextFarmSite = nearbyFarmFoundation(state, skippedFarm, entity);
          if (nextFarmSite) {
            clearPath(entity);
            entity.order = { kind: 'build', targetId: nextFarmSite.id };
            entity.activity = 'moving';
          } else {
            const freeFarm = nearbyFreeFarmForBuilder(state, entity, skippedFarm.position);
            if (freeFarm) {
              assignOrder(state, entity, freeFarm.position, freeFarm);
              clearPath(entity);
            }
          }
        }
      }
    }
    if (entity.orderQueue?.length) {
      const [next, ...rest] = entity.orderQueue;
      entity.orderQueue = rest.length ? rest : undefined;
      const foundTarget = next.targetId === undefined ? undefined : findEntity(state, next.targetId);
      const target = foundTarget && (!foundTarget.dead || isCarcass(foundTarget)) ? foundTarget : undefined;
      if (next.boardRam && (!target || !canGarrison(state, entity, target, true))) {
        // Never walk to a lost/full carrier or auto-acquire an enemy on the
        // tick between this refusal and the next queued waypoint.
        entity.activity = 'idle';
        return;
      }
      if (next.attackMove) {
        entity.order = { kind: 'attack-move', target: { ...next.target } };
        entity.activity = 'moving';
      } else {
        assignOrder(state, entity, next.target, target, next.boardRam);
      }
    }
  }
  switch (entity.order.kind) {
    case 'relic': {
      const target = findEntity(state, (entity.order as { targetId: number }).targetId);
      if (!target || !relicOrder(state, entity, target)) { becomeIdle(entity); return; }
      const reach = target.kind === 'monastery' ? 1 : 0;
      if (inRange(entity, target, reach)) {
        transferRelic(state, entity, target);
        becomeIdle(entity);
        clearPath(entity);
        if (entity.relics?.length && !entity.orderQueue?.length) {
          const home = buildingsOf(state).filter(e => e.kind === 'monastery' && relicOrder(state, entity, e))
            .sort((a, b) => distance(entity.position, a.position) - distance(entity.position, b.position) || a.id - b.id)[0];
          if (home) entity.order = { kind: 'relic', targetId: home.id };
        }
      } else {
        entity.activity = 'moving';
        moveAlong(state, grid, entity, target.position, unitRulesForEntity(state, entity).speed, interactionRange(target) + reach);
      }
      return;
    }
    case 'unload': {
      entity.activity = 'moving';
      if (moveAlong(state, grid, entity, entity.order.target, unitRulesForEntity(state, entity).speed)) {
        ungarrisonAll(state, entity);
        becomeIdle(entity);
      }
      return;
    }
    case 'move': {
      entity.activity = 'moving';
      const rules = unitRulesForEntity(state, entity);
      if (moveAlong(state, grid, entity, entity.order.target, rules.speed)) becomeIdle(entity);
      return;
    }
    case 'auto-scout': return updateAutoScout(state, grid, entity);
    case 'gather': return updateGatherer(state, grid, entity);
    case 'trade': return updateTrader(state, grid, entity);
    case 'build': return updateBuilder(state, grid, entity, builderCounts);
    case 'drop': return updateDropper(state, grid, entity);
    case 'attack':
    case 'attack-ground': return updateAttacker(state, grid, entity, getUnits);
    case 'attack-move':
    case 'patrol': return updateAttackMoveOrPatrol(state, grid, entity, getUnits);
    case 'heal': return updateHealer(state, grid, entity, healedTargets);
    case 'repair': return updateRepairer(state, grid, entity);
    case 'garrison': return updateGarrisoner(state, grid, entity);
    case 'cross-wall': return updateWallUnloader(state, grid, entity);
    case 'convert': return updateConverter(state, grid, entity);
    default:
      entity.activity = 'idle';
      if (state.tick % 10 === 0) autoAcquire(state, entity);
  }
}

/** A spot clear of the map edge and of every building and resource footprint. */
function spawnFree(
  state: GameState, point: Point, radius: number, restriction = LAND_RESTRICTION, owner: Entity['owner'] = 0,
): boolean {
  if (point.x - radius < 0 || point.x + radius > state.width) return false;
  if (point.y - radius < 0 || point.y + radius > state.height) return false;
  // Nothing appears on ground it could not walk to. The generator asks this
  // before the board has terrain, and a board without terrain is all land.
  if (state.terrain.length === state.width * state.height) {
    const tile = Math.floor(point.y) * state.width + Math.floor(point.x);
    if (!groundAllows(rulesForPlayer(state, owner), restriction, state.terrain[tile])) return false;
  }
  const px = point.x;
  const py = point.y;
  if (state.entities.length > 128 && state.width > 0 && state.height > 0) {
    const spatial = getSpatialEntities(state);
    const maxResHalf = spatialMaxResHalf(spatial);
    const { nonResRefs, tileHead, resNext, resRefs } = spatial;
    for (let m = 0, mLen = nonResRefs.length; m < mLen; m++) {
      const entity = nonResRefs[m];
      if (entity.dead) continue;
      if (!isBuilding(entity.kind) && entity.kind !== 'resource') continue;
      const fp = entity.footprint;
      const hx = fp ? fp.x : entity.radius;
      const hy = fp ? fp.y : entity.radius;
      if (Math.abs(px - entity.position.x) < radius + hx && Math.abs(py - entity.position.y) < radius + hy) {
        return false;
      }
    }
    const pad = radius + maxResHalf + 1;
    const x0 = Math.max(0, Math.floor(px - pad));
    const x1 = Math.min(state.width - 1, Math.ceil(px + pad));
    const y0 = Math.max(0, Math.floor(py - pad));
    const y1 = Math.min(state.height - 1, Math.ceil(py + pad));
    const w = state.width;
    for (let y = y0; y <= y1; y++) {
      const row = y * w;
      for (let x = x0; x <= x1; x++) {
        for (let k = tileHead[row + x]; k !== -1; k = resNext[k]) {
          const entity = resRefs[k];
          if (entity.dead) continue;
          const fp = entity.footprint;
          const hx = fp ? fp.x : entity.radius;
          const hy = fp ? fp.y : entity.radius;
          if (Math.abs(px - entity.position.x) < radius + hx && Math.abs(py - entity.position.y) < radius + hy) {
            return false;
          }
        }
      }
    }
    return true;
  }
  for (let i = 0, len = state.entities.length; i < len; i++) {
    const entity = state.entities[i];
    if (entity.dead) continue;
    if (!isBuilding(entity.kind) && entity.kind !== 'resource') continue;
    const fp = entity.footprint;
    const hx = fp ? fp.x : entity.radius;
    const hy = fp ? fp.y : entity.radius;
    if (Math.abs(px - entity.position.x) < radius + hx && Math.abs(py - entity.position.y) < radius + hy) {
      return false;
    }
  }
  return true;
}

/** Nearest visible owned herdable or carcass near a depleted rallied herdable
 * (or the producing building itself), prioritizing already-slaughtered
 * carcasses, then already-worked herdables, then the nearest live herdable (#429). */
function nextHerdableForRally(
  state: GameState, building: Entity, origin: Point, excludeId?: number,
): Entity | undefined {
  if (!isOccupied(state, building.owner)) return undefined;
  const owner = building.owner;
  const vilLos = unitRulesFor(state, owner, 'villager').lineOfSight;
  const originRange = Math.max(12, vilLos * 3);
  const buildingRange = buildingRulesForEntity(state, building).lineOfSight + building.radius + 2;
  const nonRes = nonResourcesOf(state);
  const span = Math.max(originRange, buildingRange) + 1;
  let best: Entity | undefined;
  let bestKey = Infinity;
  for (let i = 0, len = nonRes.length; i < len; i++) {
    const candidate = nonRes[i];
    if (candidate.id === excludeId || (candidate.amount ?? 0) <= 0) continue;
    if (!isHerdableKind(state, candidate.owner, candidate.kind)) continue;
    if (candidate.dead) {
      if (!isCarcass(candidate) || (candidate.owner !== owner && candidate.owner !== 0)) continue;
    } else if (candidate.owner !== owner) {
      continue;
    }
    const dOrigin = distance(origin, candidate.position);
    const dBuilding = distance(building.position, candidate.position);
    if (dOrigin > originRange && dBuilding > buildingRange) continue;
    if (!isEntityVisible(state, owner, candidate)) continue;
    const alreadyWorked = nonRes.some(worker =>
      worker.owner === owner && !worker.dead && worker.kind === 'villager'
      && worker.order.kind === 'gather' && worker.order.targetId === candidate.id);
    const priority = candidate.dead ? 0 : alreadyWorked ? 1 : 2;
    const key = dOrigin + priority * span;
    if (key < bestKey - 1e-9 || (Math.abs(key - bestKey) <= 1e-9 && best && candidate.id < best.id)) {
      best = candidate;
      bestKey = key;
    }
  }
  return best;
}

type RallyReplacement = { targetId: number; point: Point; target?: Entity };

/** Whether a building's rally target is a gatherable entity that is now
 * depleted/dead and eligible for automatic rally continuation (#429, #451).
 * Never fires on live targets, unfinished farm foundations, garrisons, or relics. */
function isDepletedGatherRallyTarget(state: GameState, target: Entity): boolean {
  if (target.kind === 'resource') return Boolean(target.dead) || (target.amount ?? 0) <= 0;
  if (target.kind === 'farm' || target.kind === 'fish-trap') {
    return target.buildProgress === undefined && (Boolean(target.dead) || (target.amount ?? 0) <= 0);
  }
  if (isHerdableKind(state, target.owner, target.kind)) return (target.amount ?? 0) <= 0;
  return false;
}

/** Nearest valid replacement resource/farm near a depleted rallied target so
 * newly trained villagers (or fishing ships) and the rally flag stay pinned
 * to the rallied woodline / mine / berry patch / fishery (#451). Honors fog
 * privacy: only triggers when the depleted target is currently visible to
 * `building.owner`, prioritizes live-visible standable candidates within
 * woodline continuation range, and falls back to explored Gaia fog memory
 * without ever reading hidden live entities. */
function nextResourceForRally(
  state: GameState, building: Entity, depletedTarget: Entity,
): RallyReplacement | undefined {
  if (!isOccupied(state, building.owner)) return undefined;
  const owner = building.owner;
  if (!isEntityVisible(state, owner, depletedTarget)) return undefined;
  const origin = depletedTarget.position;
  const excludeId = depletedTarget.id;

  const rules = rulesForPlayer(state, owner);
  const vilRules = rules.units.villager ? unitRulesFor(state, owner, 'villager') : undefined;
  const trainsVillager = Boolean(vilRules && trainingAt(vilRules, building.kind));
  const shipRules = rules.units['fishing-ship'] ? unitRulesFor(state, owner, 'fishing-ship') : undefined;
  const trainsFishingShip = Boolean(shipRules && trainingAt(shipRules, building.kind));

  // Owned farms and fish-traps: retarget only onto a nearby visible free
  // completed plot of the same kind owned by this player.
  if (depletedTarget.kind === 'farm' || depletedTarget.kind === 'fish-trap') {
    if (depletedTarget.owner !== owner) return undefined;
    const isTrap = depletedTarget.kind === 'fish-trap';
    const workerRules = isTrap ? (trainsFishingShip ? shipRules : undefined) : (trainsVillager ? vilRules : undefined);
    if (!workerRules) return undefined;
    const range = Math.max(12, workerRules.lineOfSight * 3);
    const blds = buildingsOf(state);
    let best: Entity | undefined;
    let bestDistance = Infinity;
    for (let i = 0, len = blds.length; i < len; i++) {
      const candidate = blds[i];
      if (candidate.id === excludeId || candidate.dead || candidate.kind !== depletedTarget.kind) continue;
      if (candidate.owner !== owner || candidate.buildProgress !== undefined || (candidate.amount ?? 0) <= 0) continue;
      if (farmWorker(state, candidate)) continue;
      const d = distance(origin, candidate.position);
      if (d > range) continue;
      if (!isEntityVisible(state, owner, candidate)) continue;
      if (d < bestDistance - 1e-9 || (Math.abs(d - bestDistance) <= 1e-9 && best && candidate.id < best.id)) {
        best = candidate;
        bestDistance = d;
      }
    }
    return best ? { targetId: best.id, point: { ...best.position }, target: best } : undefined;
  }

  if (depletedTarget.kind !== 'resource') return undefined;
  const wantedNode = nodeOf(depletedTarget);
  const fish = isFishKind(wantedNode);
  const forDock = fish && trainsFishingShip;
  const workerRules = forDock ? shipRules : (trainsVillager ? vilRules : undefined);
  if (!workerRules) return undefined;

  const range = Math.max(12, workerRules.lineOfSight * 3);
  const layer = terrainLayer(state, workerRules.terrainRestriction ?? LAND_RESTRICTION, owner);
  const solidFamily = !fish ? solidNodeOf(depletedTarget, state.solidResourceVersion) : undefined;

  if (solidFamily) {
    if (solidPileById(solidPilesFor(state), excludeId)) invalidateSolidPiles(state, depletedTarget);
    const ctx = solidContext(state);
    const grid = sharedEntityGrid(state, owner, layer, false);
    const ox = origin.x;
    const oy = origin.y;
    const candidates: { entity: Entity; d: number }[] = [];
    someSolidPileInBox(ctx.piles, ox - range, oy - range, ox + range, oy + range, 0, pile => {
      if (pile.id === excludeId) return false;
      const dx = pile.x - ox;
      if (dx > range || dx < -range) return false;
      const dy = pile.y - oy;
      if (dy > range || dy < -range) return false;
      const d = Math.hypot(dx, dy);
      if (d > range) return false;
      const candidate = findEntity(state, pile.id);
      if (!candidate || candidate.dead || candidate.kind !== 'resource' || (candidate.amount ?? 0) <= 0) return false;
      if (solidNodeOf(candidate, state.solidResourceVersion) !== solidFamily) return false;
      candidates.push({ entity: candidate, d });
      return false;
    });
    if (candidates.length > 1) candidates.sort((a, b) => a.d - b.d || a.entity.id - b.entity.id);
    if (candidates.length > 0) {
      const probe: Entity = {
        id: -1, kind: 'villager', owner,
        position: origin, hp: workerRules.hp, maxHp: workerRules.hp,
        radius: workerRules.radius, activity: 'idle', order: { kind: 'idle' },
      };
      let best: Entity | undefined;
      let bestKey = Infinity;
      for (let i = 0, len = candidates.length; i < len; i++) {
        const entry = candidates[i];
        const d = entry.d;
        if (d > bestKey + 1e-9) break;
        const candidate = entry.entity;
        if (best && Math.abs(d - bestKey) <= 1e-9 && candidate.id >= best.id) continue;
        if (!isEntityVisible(state, owner, candidate)) continue;
        if (!hasElbowRoom(grid, candidate)) continue;
        if (!solidWorkStanding(state, grid, probe, candidate, ctx)) continue;
        if (d < bestKey - 1e-9 || (Math.abs(d - bestKey) <= 1e-9 && best && candidate.id < best.id)) {
          best = candidate;
          bestKey = d;
        }
      }
      if (best) return { targetId: best.id, point: { ...best.position }, target: best };
    }
  } else {
    const grid = sharedEntityGrid(state, owner, layer, false);
    const res = resourcesOf(state);
    let best: Entity | undefined;
    let bestDistance = Infinity;
    for (let i = 0, len = res.length; i < len; i++) {
      const candidate = res[i];
      if (candidate.id === excludeId || candidate.dead || candidate.kind !== 'resource' || (candidate.amount ?? 0) <= 0) continue;
      const candNode = nodeOf(candidate);
      if (forDock ? !isFishKind(candNode) : candNode !== wantedNode) continue;
      const d = distance(origin, candidate.position);
      if (d > range) continue;
      if (!isEntityVisible(state, owner, candidate)) continue;
      if (!hasElbowRoom(grid, candidate)) continue;
      if (d < bestDistance - 1e-9 || (Math.abs(d - bestDistance) <= 1e-9 && best && candidate.id < best.id)) {
        best = candidate;
        bestDistance = d;
      }
    }
    if (best) return { targetId: best.id, point: { ...best.position }, target: best };
  }

  // Explored-fog fallback: if no currently visible node remains within range,
  // rebind using only the player's own remembered Gaia snapshots (never peeking
  // at hidden live entities).
  const memory = visibilityFor(state, owner).memory;
  let bestMem: { id: number; x: number; y: number } | undefined;
  let bestMemDist = Infinity;
  for (const key in memory) {
    const mem = memory[key];
    if (!mem || mem.id === excludeId || mem.owner !== 0 || mem.kind !== 'resource' || (mem.amount ?? 0) <= 0) continue;
    const memNode = mem.node ?? NODE_OF_RESOURCE[mem.resource ?? 'wood'];
    if (forDock ? !isFishKind(memNode) : memNode !== wantedNode) continue;
    const dx = mem.x - origin.x;
    if (dx > range || dx < -range) continue;
    const dy = mem.y - origin.y;
    if (dy > range || dy < -range) continue;
    const d = Math.hypot(dx, dy);
    if (d > range) continue;
    if (isTileVisible(state, owner, mem.x, mem.y)) continue;
    if (d < bestMemDist - 1e-9 || (Math.abs(d - bestMemDist) <= 1e-9 && bestMem && mem.id < bestMem.id)) {
      bestMem = mem;
      bestMemDist = d;
    }
  }
  return bestMem ? { targetId: bestMem.id, point: { x: bestMem.x, y: bestMem.y } } : undefined;
}

/** Retarget a building's rally from a depleted herdable, resource node, or
 * farm onto the next valid nearby matching target so both newly spawned
 * workers and the rally flag stay pinned to the resource (#429, #451). */
function retargetGatherRally(state: GameState, building: Entity, depletedTarget: Entity): RallyReplacement | undefined {
  if (!ecoPlaytestV20(state) || !building.rally || !isOccupied(state, building.owner)) return undefined;
  if (isHerdableKind(state, depletedTarget.owner, depletedTarget.kind)) {
    const next = nextHerdableForRally(state, building, depletedTarget.position, depletedTarget.id);
    if (!next) return undefined;
    building.rally = { target: { ...next.position }, targetId: next.id };
    return { targetId: next.id, point: next.position, target: next };
  }
  const next = nextResourceForRally(state, building, depletedTarget);
  if (!next) return undefined;
  building.rally = { target: { ...next.point }, targetId: next.targetId };
  return next;
}

/** Keep production building gather rallies pinned onto the next matching
 * herdable, tree, gold/stone mine, berry patch, fishery, or free farm the
 * moment their current target depletes, before end-of-tick entity sweeps can
 * erase its identity (#429, #451). */
function retargetDepletedRallies(state: GameState): void {
  if (!ecoPlaytestV20(state)) return;
  const blds = buildingsOf(state);
  for (let i = 0, len = blds.length; i < len; i++) {
    const building = blds[i];
    const targetId = !building.dead ? building.rally?.targetId : undefined;
    if (targetId === undefined) continue;
    const target = findEntity(state, targetId);
    if (!target || !isDepletedGatherRallyTarget(state, target)) continue;
    retargetGatherRally(state, building, target);
  }
}

/**
 * Resolve a building's rally destination and optional target entity, tracking
 * visible moving objects (such as sheep) while preserving fog privacy and safe
 * ground fallback when the target vanishes or leaves sight.
 */
function resolveRally(state: GameState, building: Entity): { point: Point; target?: Entity } | undefined {
  if (!building.rally) return undefined;
  const targetId = building.rally.targetId;
  if (targetId === undefined) return { point: building.rally.target };
  const found = findEntity(state, targetId);
  const live = found && (!found.dead || isCarcass(found)) ? found : undefined;
  const owner = isOccupied(state, building.owner) ? building.owner : undefined;
  const remembered = owner !== undefined ? visibilityFor(state, owner).memory[targetId] : undefined;
  const resolveReplacement = (replacement: RallyReplacement): { point: Point; target?: Entity } => {
    if (replacement.target) return { point: replacement.target.position, target: replacement.target };
    const memLive = findEntity(state, replacement.targetId);
    if (memLive && !memLive.dead && memLive.kind === 'resource' && memLive.owner === 0 && (memLive.amount ?? 0) > 0) {
      return { point: replacement.point, target: memLive };
    }
    return { point: replacement.point };
  };
  if (live && owner !== undefined && isEntityVisible(state, owner, live)) {
    if (isDepletedGatherRallyTarget(state, live)) {
      if (ecoPlaytestV20(state)) {
        const replacement = retargetGatherRally(state, building, live);
        if (replacement) return resolveReplacement(replacement);
      }
      return { point: building.rally.target };
    }
    return { point: live.position, target: live };
  }
  if (!live && found && owner !== undefined && ecoPlaytestV20(state) && isDepletedGatherRallyTarget(state, found)) {
    const replacement = retargetGatherRally(state, building, found);
    if (replacement) return resolveReplacement(replacement);
  }
  const fallbackPoint = remembered?.owner === 0 ? { x: remembered.x, y: remembered.y } : building.rally.target;
  if (live && live.kind === 'resource' && live.owner === 0 && (live.amount ?? 0) > 0) {
    return { point: fallbackPoint, target: live };
  }
  return { point: fallbackPoint };
}

/**
 * Where a freshly trained unit appears. It leaves by the side facing its rally
 * point, or by the screen-bottom corner when none is set, and sweeps outward
 * from there for a clear spot: a building against the map edge would otherwise
 * push its units off the map.
 */
function spawnPoint(
  state: GameState, building: Entity, unitRadius: number, restriction = LAND_RESTRICTION,
): Point {
  // Screen depth grows with x+y, so (1,1) is the corner nearest the viewer.
  let direction: Point = { x: 1, y: 1 };
  const rally = resolveRally(state, building);
  if (rally) {
    const dx = rally.point.x - building.position.x;
    const dy = rally.point.y - building.position.y;
    if (Math.abs(dx) + Math.abs(dy) > 1e-6) direction = { x: dx, y: dy };
  }
  const preferred = Math.atan2(direction.y, direction.x);
  const base = building.radius + unitRadius + 0.2;
  for (let ring = 0; ring < 10; ring++) {
    const distance = base + ring * 0.5;
    // Alternate to either side of the preferred heading, so the unit stays as
    // close to the intended side as the surroundings allow.
    for (let step = 0; step <= 16; step++) {
      const offset = (step % 2 === 0 ? 1 : -1) * Math.ceil(step / 2) * (Math.PI / 8);
      const angle = preferred + offset;
      const point = {
        x: building.position.x + Math.cos(angle) * distance,
        y: building.position.y + Math.sin(angle) * distance,
      };
      if (spawnFree(state, point, unitRadius, restriction, building.owner)) return point;
    }
  }
  // Hemmed in on every side: place it on the building and let separation sort
  // it out rather than dropping the unit the player paid for.
  return { ...building.position };
}

function spawnTrainedUnit(state: GameState, building: Entity, kind: UnitKind, paidCost?: Cost): void {
  const rules = unitRulesFor(state, building.owner, kind);
  const spawn = spawnPoint(state, building, rules.radius, rules.terrainRestriction ?? LAND_RESTRICTION);
  const unit = addEntity(state, kind, building.owner, spawn, rules);
  if (state.scoreVersion) unit.scorePaidCost = resourceValue(paidCost ?? rules.cost);
  const capacity = buildingRulesForEntity(state, building).garrison?.capacity ?? 0;
  if ((building.rally?.targetId === building.id || (building.townBell && kind === 'villager'))
    && (building.garrison?.length ?? 0) < capacity) {
    unit.position = { ...building.position };
    if (building.townBell && kind === 'villager') {
      const rally = resolveRally(state, building);
      if (rally && rally.target?.id !== building.id) assignOrder(state, unit, rally.point, rally.target);
      unit.bellReturn = { townCenterId: building.id, order: structuredClone(unit.order) };
      becomeIdle(unit);
    }
    removeSingleEntityWithCacheMigration(state, unit);
    (building.garrison ??= []).push(unit);
    return;
  }
  // Overflow appears outside rather than disappearing or walking into itself.
  if (building.rally?.targetId === building.id) return;
  const rally = resolveRally(state, building);
  if (rally) assignOrder(state, unit, rally.point, rally.target);
}

/** Per-player signature cache so `activateAutomaticTechnologies` skips re-scanning
 * all DAT bonus nodes when age, completed building kinds, and researched list did
 * not change since the prior tick (#423, #455). */
interface AutoTechSkipEntry {
  age: number;
  researchedLen: number;
  researchedLast: string;
  maskLo: number;
  maskHi: number;
  extraSig: string;
  source: object;
}
const autoTechSkipCache = new WeakMap<object, Map<PlayerId, AutoTechSkipEntry>>();
const buildingKindBit = new Map<string, number>();
const autoTechMaskLo = new Int32Array(6);
const autoTechMaskHi = new Int32Array(6);
const autoTechExtra: (Set<BuildingKind> | undefined)[] = [undefined, undefined, undefined, undefined, undefined, undefined];

/** Fixed-point activation preserves DAT count gates and completion order. */
export function activateAutomaticTechnologies(state: GameState): void {
  const blds = buildingsOf(state);
  let skipBySeat = autoTechSkipCache.get(state);
  if (!skipBySeat) {
    skipBySeat = new Map();
    autoTechSkipCache.set(state, skipBySeat);
  }
  autoTechMaskLo.fill(0);
  autoTechMaskHi.fill(0);
  let hasExtra = false;
  for (let i = 0, len = blds.length; i < len; i++) {
    const e = blds[i];
    const owner = e.owner;
    if (e.dead || owner === 0 || e.buildProgress !== undefined || !isBuilding(e.kind)) continue;
    let bit = buildingKindBit.get(e.kind);
    if (bit === undefined) {
      bit = buildingKindBit.size;
      buildingKindBit.set(e.kind, bit);
    }
    if (bit < 32) {
      autoTechMaskLo[owner] |= 1 << bit;
    } else if (bit < 64) {
      autoTechMaskHi[owner] |= 1 << (bit - 32);
    } else {
      let set = autoTechExtra[owner];
      if (!set) { set = new Set(); autoTechExtra[owner] = set; }
      set.add(e.kind);
      hasExtra = true;
    }
  }
  const seats = occupiedSeats(state);
  for (let si = 0; si < seats.length; si++) {
    const owner = seats[si];
    const rules = rulesForPlayer(state, owner);
    const nodes = rules.civilizationBonuses?.nodes;
    if (!nodes) continue;
    const player = playerFor(state, owner);
    const researchedLen = player.researched.length;
    const researchedLast = researchedLen > 0 ? player.researched[researchedLen - 1] : '';
    const lo = autoTechMaskLo[owner];
    const hi = autoTechMaskHi[owner];
    const extraSet = hasExtra ? autoTechExtra[owner] : undefined;
    const extraSig = extraSet && extraSet.size > 0 ? [...extraSet].sort().join(',') : '';
    const prev = skipBySeat.get(owner);
    if (prev && prev.source === rules && prev.age === player.age
      && prev.researchedLen === researchedLen && prev.researchedLast === researchedLast
      && prev.maskLo === lo && prev.maskHi === hi && prev.extraSig === extraSig) {
      continue;
    }
    const buildings = new Set<BuildingKind>();
    for (let i = 0, len = blds.length; i < len; i++) {
      const e = blds[i];
      if (!e.dead && e.owner === owner && e.buildProgress === undefined && isBuilding(e.kind)) {
        buildings.add(e.kind);
      }
    }
    const hasBuilding = (kinds: string[]) => kinds.some(kind => buildings.has(kind as BuildingKind));
    let changed: boolean;
    do {
      changed = false;
      for (const node of Object.values(nodes)) {
        if (node.disabled || node.disabledByTechs?.some(id => player.researched.includes(nodes[id]?.key))
          || player.researched.includes(node.key) || !technologyFor(rules, node.key)) continue;
        const triggered = node.triggeredByBuildings && hasBuilding(node.triggeredByBuildings);
        const aged = node.age !== undefined && player.age >= node.age;
        if (!triggered && !aged && (!node.automatic || !technologyRequirementsMet(state, owner, node))) continue;
        // A zero-time bonus follows its DAT prerequisites, not the location of
        // its paid button. Native Franks receive Horse Collar without a Mill
        // (#254); explicit building-trigger nodes above still require one.
        if (!node.automatic && node.researchedAt && !hasBuilding([node.researchedAt])) continue;
        completeResearch(state, owner, node.key);
        // Refresh blds in case completeResearch spawned buildings/entities.
        changed = true;
      }
    } while (changed);
    const finalLen = player.researched.length;
    skipBySeat.set(owner, {
      source: rules,
      age: player.age,
      researchedLen: finalLen,
      researchedLast: finalLen > 0 ? player.researched[finalLen - 1] : '',
      maskLo: lo,
      maskHi: hi,
      extraSig,
    });
  }
  if (hasExtra) {
    for (let i = 1; i < autoTechExtra.length; i++) autoTechExtra[i]?.clear();
  }
}

/** Apply completed research once, including existing and garrisoned entities. */
function completeResearch(state: GameState, owner: PlayerId, key: string): void {
  const tech = technologyFor(rulesForPlayer(state, owner), key);
  const player = playerFor(state, owner);
  if (!tech || player.researched.includes(key)) return;
  player.researched.push(key);
  invalidateVillagerGatherCache();
  for (const effect of tech.effects) {
    for (const resource of ['food', 'wood', 'gold', 'stone'] as const) {
      if (effect.resource === `starting${resource[0].toUpperCase()}${resource.slice(1)}`) {
        player[resource] = Math.max(0, combine(effect.operation, player[resource], effect.amount));
      }
    }
    if (effect.spawn) {
      const spawn = effect.spawn;
      const homes = state.entities.filter(e => e.owner === owner && !e.dead && e.kind === spawn.building && e.buildProgress === undefined);
      const cap = playerAttributeFor(state, owner, 'spawnCap') ?? 0;
      for (const home of cap > 0 ? homes.slice(0, cap) : homes) {
        for (let i = 0; i < spawn.count; i++) {
          // Only choice grants consume RNG; the seed is already serialized in
          // GameState. Existing type7 single-unit grants keep their draw stream.
          if (spawn.units?.length === 0) throw new Error('Spawn choice must not be empty');
          const unitKind = spawn.unit ?? spawn.units![Math.floor(random01(state) * spawn.units!.length)];
          const rules = unitRulesFor(state, owner, unitKind);
          if (rules.foodAmount !== undefined) {
            // Food animals are not trained troops: no rally or garrison order.
            addEntity(state, unitKind, owner,
              spawnPoint(state, home, rules.radius, rules.terrainRestriction ?? LAND_RESTRICTION), rules,
              { resourceKind: 'food', amount: rules.foodAmount,
                ...(state.scoreVersion ? { scorePaidCost: 0 } : {}) });
          } else {
            spawnTrainedUnit(state, home, unitKind, { food: 0, wood: 0, gold: 0, stone: 0 });
          }
        }
      }
    }
  }
  if (tech.effects.some(effect => effect.resource === 'unitLimit' || effect.attribute === 'populationSupport' || effect.spawn)) recalculatePopulation(state);
  if ('grantsAge' in tech && tech.grantsAge !== undefined) player.age = Math.max(player.age, tech.grantsAge);
  const promotedIds = new Set<number>();
  // An upgrade replaces what you own: every militia becomes a man-at-arms the
  // moment it lands, keeping the wounds it had rather than being healed by
  // promotion. AoE2 does the same, and it is why the barracks stops offering
  // the militia at all afterwards (see `upgradedAway`).
  for (const upgrade of tech.upgrades ?? []) {
    const to = rulesForPlayer(state, owner).units[upgrade.to as UnitKind]
      ?? rulesForPlayer(state, owner).buildings[upgrade.to as BuildingKind];
    if (!to) continue;
    for (const entity of entitiesWithGarrison(state.entities)) {
      if (entity.dead || entity.owner !== owner || entity.convertedRules) continue;
      if (entity.training?.kind === upgrade.from) {
        entity.training.kind = upgrade.to as UnitKind;
        if (sharedProductionQueue(state)) {
          const upgradedRules = unitRulesFor(state, owner, upgrade.to as UnitKind);
          const upgradedTicks = Math.round(
            (trainingAt(upgradedRules, entity.kind)?.seconds ?? upgradedRules.trainSeconds) * TICKS_PER_SECOND,
          );
          if (entity.training.remainingTicks > upgradedTicks) {
            entity.training.remainingTicks = upgradedTicks;
          }
        }
      }
      if (entity.trainingQueue) entity.trainingQueue = entity.trainingQueue.map(kind =>
        kind === upgrade.from ? upgrade.to as UnitKind : kind);
      // The captured building keeps its donor stats, but units ordered by
      // its current owner still receive that owner's production upgrades.
      if (entity.convertedBuildingRules || entity.kind !== upgrade.from) continue;
      const damage = entity.maxHp - entity.hp;
      const promoted = isBuilding(upgrade.to as Entity['kind'])
        ? buildingRulesFor(state, owner, upgrade.to as BuildingKind)
        : unitRulesFor(state, owner, upgrade.to as UnitKind);
      entity.kind = upgrade.to as Entity['kind'];
      entity.hp = entity.buildProgress === undefined ? Math.max(1, promoted.hp - damage)
        : Math.max(1, entity.hp + (promoted.hp - entity.maxHp) * entity.buildProgress);
      entity.maxHp = promoted.hp;
      entity.radius = promoted.radius;
      promotedIds.add(entity.id);
    }
  }

  // Synchronize age/paid building baselines once, including this research's
  // effects. Foundation HP gains only its constructed fraction of the delta.
  for (const entity of state.entities) {
    if (entity.dead || entity.owner !== owner || entity.convertedBuildingRules || !isBuilding(entity.kind)) continue;
    const hp = buildingRulesFor(state, owner, entity.kind).hp;
    const gained = hp - entity.maxHp;
    entity.hp = Math.max(1, Math.min(hp, entity.hp + gained * (entity.buildProgress ?? 1)));
    entity.maxHp = hp;
  }

  // Hit points reach what is already standing, as AoE2's Loom heals the
  // villagers you already have. Everything else is read off the rules when it
  // is next asked for, so nothing has to be walked.
  for (const effect of tech.effects) {
    if (effect.attribute !== 'hitPoints') continue;
    for (const entity of entitiesWithGarrison(state.entities)) {
      if (entity.convertedRules || promotedIds.has(entity.id) || isBuilding(entity.kind)
        || entity.dead || entity.owner !== owner || entity.kind !== effect.unit) continue;
      const raised = hitPointsAfterEffect(entity.maxHp, effect);
      const gained = raised - entity.maxHp;
      entity.maxHp = raised;
      entity.hp = Math.min(raised, entity.hp + gained);
    }
  }
}

function updateBuildingResearch(state: GameState, entity: Entity): void {
  if (!entity.researching) return;
  const player = playerFor(state, entity.owner as PlayerId);
  if (sharedProductionQueue(state) && player.researched.includes(entity.researching.tech)) {
    const researching = entity.researching;
    entity.researching = undefined;
    if (entity.productionQueue) removeProductionQueueEntry(entity, 'research', 0);
    const cost = researching.paidCost ?? researchCostFor(state, entity.owner as PlayerId, researching.tech);
    player.food += cost.food; player.wood += cost.wood;
    player.gold += cost.gold; player.stone += cost.stone;
    startNextResearch(state, entity);
    return;
  }
  entity.researching.remainingTicks -= buildingRulesForEntity(state, entity).workRate ?? 1;
  if (entity.researching.remainingTicks > 0) return;
  const key = entity.researching.tech;
  const researching = entity.researching;
  entity.researching = undefined;
  if (entity.productionQueue) removeProductionQueueEntry(entity, 'research', 0);
  const cost = researching.paidCost ?? researchCostFor(state, entity.owner as PlayerId, key);
  if (state.scoreVersion) player.scoreSpentOnResearch = (player.scoreSpentOnResearch ?? 0) + resourceValue(cost);
  completeResearch(state, entity.owner as PlayerId, key);
  activateAutomaticTechnologies(state);
  startNextResearch(state, entity);
}

/** How many units a building has spoken for: the one on the anvil and the queue. */
export const queuedCount = (entity: { readonly training?: unknown; readonly trainingQueue?: readonly unknown[] }): number =>
  (entity.training ? 1 : 0) + (entity.trainingQueue?.length ?? 0);

/** How many technologies a building has spoken for: active plus waiting queue. */
export const researchQueuedCount = (entity: { readonly researching?: unknown; readonly researchQueue?: readonly unknown[] }): number =>
  (entity.researching ? 1 : 0) + (entity.researchQueue?.length ?? 0);

/** Total paid items in a building's shared production queue (units + research). */
export const productionQueuedCount = (entity: {
  readonly training?: unknown;
  readonly trainingQueue?: readonly unknown[];
  readonly researching?: unknown;
  readonly researchQueue?: readonly unknown[];
}): number => queuedCount(entity) + researchQueuedCount(entity);

/**
 * Which kind of work currently sits at the head of a building's production
 * queue and actively advances (#456). When both unit training and technology
 * research are queued on the same building, `productionQueue[0]` decides the
 * active slot; absent `productionQueue`, research takes the head (matching
 * legacy HUD priority when a fixture stages both directly).
 */
export function activeProductionKind(entity: {
  readonly training?: unknown;
  readonly researching?: unknown;
  readonly productionQueue?: readonly ('train' | 'research')[];
}): 'train' | 'research' | undefined {
  if (!entity.training && !entity.researching) return undefined;
  if (entity.training && !entity.researching) return 'train';
  if (entity.researching && !entity.training) return 'research';
  return entity.productionQueue?.[0] ?? 'research';
}

/**
 * Shared FIFO production queue (#456): a building progresses strictly one item
 * at a time (either unit training or technology research, never both on the
 * same tick). Active in v21+ matches; omitted in pre-v21 replays so historical
 * checksums stay byte-identical.
 */
function sharedProductionQueue(state: GameState): boolean {
  return !!state.researchQueueVersion && (state.solidResourceVersion ?? 0) >= 3;
}

/** Keep `entity.productionQueue` aligned with live training/research counts,
 * omitting it whenever a building holds only one kind (or neither). */
function syncProductionQueue(entity: Entity): void {
  const trainCount = queuedCount(entity);
  const researchCount = researchQueuedCount(entity);
  if (trainCount === 0 || researchCount === 0) {
    entity.productionQueue = undefined;
    return;
  }
  const existing = entity.productionQueue ? [...entity.productionQueue] : [];
  let haveTrain = 0;
  let haveResearch = 0;
  const kept: ('train' | 'research')[] = [];
  for (const kind of existing) {
    if (kind === 'train' && haveTrain < trainCount) {
      kept.push('train');
      haveTrain++;
    } else if (kind === 'research' && haveResearch < researchCount) {
      kept.push('research');
      haveResearch++;
    }
  }
  while (haveTrain < trainCount) { kept.push('train'); haveTrain++; }
  while (haveResearch < researchCount) { kept.push('research'); haveResearch++; }
  entity.productionQueue = kept;
}

/** Record a newly appended `'train'` or `'research'` entry in FIFO order. */
function appendProductionQueue(entity: Entity, kind: 'train' | 'research'): void {
  const trainCount = queuedCount(entity);
  const researchCount = researchQueuedCount(entity);
  if (!entity.productionQueue) {
    const priorTrain = trainCount - (kind === 'train' ? 1 : 0);
    const priorResearch = researchCount - (kind === 'research' ? 1 : 0);
    if (kind === 'train') {
      if (priorResearch <= 0) return;
      entity.productionQueue = [
        ...Array<'research'>(priorResearch).fill('research'),
        ...Array<'train'>(trainCount).fill('train'),
      ];
      return;
    }
    if (priorTrain <= 0) return;
    entity.productionQueue = priorResearch > 0
      ? [
        ...Array<'research'>(priorResearch).fill('research'),
        ...Array<'train'>(priorTrain).fill('train'),
        'research',
      ]
      : [
        ...Array<'train'>(priorTrain).fill('train'),
        ...Array<'research'>(researchCount).fill('research'),
      ];
    return;
  }
  entity.productionQueue.push(kind);
  syncProductionQueue(entity);
}

/** Remove the `index`-th entry of `kind` (`0` = front of that kind, `1+` = waiting)
 * from `entity.productionQueue`, pruning when only one kind remains. */
function removeProductionQueueEntry(entity: Entity, kind: 'train' | 'research', index: number): void {
  if (!entity.productionQueue) return;
  let seen = 0;
  for (let i = 0; i < entity.productionQueue.length; i++) {
    if (entity.productionQueue[i] === kind) {
      if (seen === index) {
        entity.productionQueue.splice(i, 1);
        break;
      }
      seen++;
    }
  }
  syncProductionQueue(entity);
}

/**
 * How many items may be waiting at one building, the active item included.
 * AoE2's own limit, and the number the request asked for.
 */
export const TRAINING_QUEUE_LIMIT = 15;

function updateBuildingProduction(state: GameState, entity: Entity): void {
  if (!entity.training) return;
  entity.training.remainingTicks = Math.max(0, entity.training.remainingTicks
    - (buildingRulesForEntity(state, entity).workRate ?? 1));
  if (entity.training.remainingTicks > 0) return;
  const kind = entity.training.kind;
  const player = playerFor(state, entity.owner as PlayerId);
  if (player.population + unitRulesFor(state, entity.owner, kind).popCost > player.populationCap) {
    // Keep the finished unit at 100%, with the rest of the queue untouched.
    return;
  }
  const paidCost = entity.training.paidCost;
  entity.training = undefined;
  if (entity.productionQueue) removeProductionQueueEntry(entity, 'train', 0);
  spawnTrainedUnit(state, entity, kind, paidCost);
  recalculatePopulation(state);
  startNextTraining(state, entity);
}

/** Start the next paid entry after completion or cancellation of the active one. */
function startNextTraining(state: GameState, entity: Entity): void {
  const queue = entity.trainingQueue;
  if (queue && queue.length) {
    const next = queue[0];
    entity.trainingQueue = queue.length > 1 ? queue.slice(1) : undefined;
    entity.training = {
      kind: next,
      remainingTicks: Math.round((trainingAt(unitRulesFor(state, entity.owner, next), entity.kind)?.seconds
        ?? unitRulesFor(state, entity.owner, next).trainSeconds) * TICKS_PER_SECOND),
      paidCost: entity.trainingQueueCosts?.[0],
    };
    entity.trainingQueueCosts = queue.length > 1 ? entity.trainingQueueCosts?.slice(1) : undefined;
  }
}

/** Advance FIFO, refunding already-completed entries exactly once (e.g. an
 * automatic technology grant, or a pre-existing duplicate in a saved queue). */
function startNextResearch(state: GameState, entity: Entity): void {
  const player = playerFor(state, entity.owner as PlayerId);
  while (entity.researchQueue?.length) {
    const tech = entity.researchQueue.shift()!;
    const paidCost = entity.researchQueueCosts?.shift();
    if (!entity.researchQueue.length) entity.researchQueue = undefined;
    if (!entity.researchQueueCosts?.length) entity.researchQueueCosts = undefined;
    if (player.researched.includes(tech)) {
      const cost = paidCost ?? researchCostFor(state, entity.owner as PlayerId, tech);
      player.food += cost.food; player.wood += cost.wood;
      player.gold += cost.gold; player.stone += cost.stone;
      if (entity.productionQueue) removeProductionQueueEntry(entity, 'research', 0);
      continue;
    }
    entity.researching = {
      tech,
      remainingTicks: Math.round(researchSecondsFor(state, entity.owner as PlayerId, tech) * TICKS_PER_SECOND),
      paidCost,
    };
    return;
  }
}

/** Whether the rules train any unit at this kind of building. */
function trainsAnything(state: GameState, kind: Entity['kind'], player: PlayerId): boolean {
  if (!isBuilding(kind)) return false;
  const source = rulesForPlayer(state, player), relocated = relocatedTrainingUnits(state, player);
  return Object.keys(source.units).some(key => {
    const rules = relocated.has(key) ? unitRulesFor(state, player, key as UnitKind) : source.units[key as UnitKind];
    return !!trainingAt(rules, kind) && civHas(state, player, 'units', rules.treeUnitId ?? rules.datId);
  });
}

function isDefeated(state: GameState, player: PlayerId, candidates: readonly Entity[] = state.entities): boolean {
  let townCenter = false;
  let unit = false;
  for (let i = 0, len = candidates.length; i < len; i++) {
    const entity = candidates[i];
    if (entity.dead || entity.owner !== player || entity.kind === 'resource'
      || isAnimal(entity.kind, rulesForPlayer(state, entity.owner))) continue;
    if (entity.kind === 'town-center') townCenter = true;
    if (isUnit(entity.kind) || entity.garrison?.length) unit = true;
    if (townCenter && unit) return false;
  }
  // Existing Lab conquest: losing the last TC alone suffices. Only a seat
  // with a TC but no units needs the more expensive production lookup.
  if (!townCenter) return true;
  for (let i = 0, len = candidates.length; i < len; i++) {
    const entity = candidates[i];
    if (!entity.dead && entity.owner === player && entity.kind !== 'resource'
      && entity.buildProgress === undefined && trainsAnything(state, entity.kind, player)) return false;
  }
  return true;
}

/** Evaluate every seat before resolving simultaneous losses. Defeat sticks,
 * even if an ally survives. Leave remaining assets on the board, not under
 * another player's control; stop active orders and production. */
function updateArmyConquest(state: GameState, candidates: readonly Entity[] = state.entities): void {
  const seats = state.armies!.seats;
  let needMask = 0;
  for (let i = 0; i < seats.length; i++) {
    const seat = seats[i];
    if (!seat.defeated) needMask |= 1 << seat.id;
  }
  let hasTcMask = 0;
  let hasUnitMask = 0;
  if (needMask !== 0) {
    const animalKinds = allAnimalKinds(state.rules);
    for (let i = 0, len = candidates.length; i < len; i++) {
      const entity = candidates[i];
      if (entity.dead) continue;
      const owner = entity.owner;
      const bit = 1 << owner;
      if ((needMask & bit) === 0 || entity.kind === 'resource') continue;
      if (animalKinds.has(entity.kind) && isAnimal(entity.kind, rulesForPlayer(state, owner))) continue;
      if (entity.kind === 'town-center') hasTcMask |= bit;
      if (isUnit(entity.kind) || entity.garrison?.length) hasUnitMask |= bit;
      if ((hasTcMask & bit) !== 0 && (hasUnitMask & bit) !== 0) {
        needMask &= ~bit;
        if (needMask === 0) break;
      }
    }
  }
  let team = 0, contested = false;
  for (let i = 0; i < seats.length; i++) {
    const seat = seats[i];
    if (seat.defeated) continue;
    const bit = 1 << seat.id;
    const confirmedAlive = (hasTcMask & bit) !== 0 && (hasUnitMask & bit) !== 0;
    if (!confirmedAlive && isDefeated(state, seat.id, candidates)) {
      seat.defeated = true;
      for (const entity of state.entities) {
        if (entity.dead || entity.owner !== seat.id) continue;
        becomeIdle(entity);
        entity.orderQueue = undefined;
      }
    } else if (!team) team = seat.team;
    else if (seat.team !== team) contested = true;
  }
  if (!team) state.draw = true;
  else if (!contested) state.teamVictory = { team, seats: seats.filter(s => s.team === team).map(s => s.id) };
}

/**
 * New Gaia herdable claims resolve each tick: first claimant, then lower player slot
 * for simultaneous arrivals (#330 owner ruling). Owned herds retain the existing
 * five-tick, herdRange-only stealing rule and otherwise keep their orders. A deer is startled
 * only from close by, hops a short way and then
 * grazes through a cooldown — the numbers are the rules', not this comment's.
 * A boar does neither: its answer to being wounded is in `applyDamage`.
 */
const ANIMAL_INTERVAL = 5; // ticks; huntable AI and legacy claim cadence

function updateAnimals(state: GameState, candidates: readonly Entity[] = state.entities): void {
  const animalTick = state.tick % ANIMAL_INTERVAL === 0;
  if (!state.herdClaimVersion && !animalTick) return;
  const v20 = ecoPlaytestV20(state);
  const onlyGaiaClaim = !animalTick;
  const animalKinds = allAnimalKinds(state.rules);
  const herdKinds = allHerdableKinds(state.rules);
  const animals: Entity[] = [];
  for (let i = 0, len = candidates.length; i < len; i++) {
    const entity = candidates[i];
    if (entity.dead || entity.kind === 'resource') continue;
    if (onlyGaiaClaim && entity.owner !== 0) continue;
    if (onlyGaiaClaim ? !herdKinds.has(entity.kind) : !animalKinds.has(entity.kind)) continue;
    if (entity.order.kind === 'attack') continue;
    if (isUnit(entity.kind)
      && (isAnimal(entity.kind, rulesForPlayer(state, entity.owner)) || (v20 && isHerdableKind(state, entity.owner, entity.kind)))) {
      animals.push(entity);
    }
  }
  if (!animals.length) return;
  let defeatedMask = 0;
  if (state.armies) {
    const seats = state.armies.seats;
    for (let i = 0; i < seats.length; i++) {
      if (seats[i].defeated) defeatedMask |= 1 << seats[i].id;
    }
  }
  const units: Entity[] = [];
  const guards: Entity[] = [];
  for (let i = 0, len = candidates.length; i < len; i++) {
    const entity = candidates[i];
    if (entity.dead || entity.kind === 'resource') continue;
    if (isUnit(entity.kind)) {
      if (animalKinds.has(entity.kind)
        && (isAnimal(entity.kind, rulesForPlayer(state, entity.owner)) || (v20 && isHerdableKind(state, entity.owner, entity.kind)))) {
        continue;
      }
      if (entity.owner !== 0 && (defeatedMask & (1 << entity.owner)) === 0) {
        units.push(entity);
        if (v20) guards.push(entity);
      }
    } else if (v20 && entity.owner !== 0 && isBuilding(entity.kind)
      && entity.buildProgress === undefined && entity.kind !== 'farm'
      && entity.kind !== 'fish-trap' && !isWallLineKind(entity.kind)
      && (defeatedMask & (1 << entity.owner)) === 0) {
      guards.push(entity);
    }
  }
  if (!units.length && !guards.length) return;
  for (let ai = 0; ai < animals.length; ai++) {
    const animal = animals[ai];
    if (animal.order.kind === 'attack') continue;
    const rules = animalRulesFor(state, animal.owner, animal.kind);
    if (!rules) continue;
    const newGaiaClaim = !!state.herdClaimVersion && animal.owner === 0 && rules.herdRange !== undefined;
    if (!newGaiaClaim && !animalTick) continue;
    // Keep herdRange untouched for old recordings (fallback 2.5, imported LOS).
    // New geometry is inferred: Gaia sheep DAT LOS3 + collision_size_x0.3.
    const claimRange = rules.herdRange === undefined ? undefined
      : newGaiaClaim ? rules.lineOfSight + animal.radius : rules.herdRange;
    const ax = animal.position.x;
    const ay = animal.position.y;
    if (rules.herdRange !== undefined) {
      if (v20) {
        // Authentic AoE2 unguarded herdable capture (#447): any living herdable
        // (Gaia, enemy, OR allied) flips to the sole other player with a living
        // non-animal unit or completed non-farm/non-wall building in range when
        // the current owner has none nearby. Defended or multi-player-contested
        // owned herds keep their owner and orders; Gaia simultaneous ties retain
        // #330's deterministic lowest-slot ruling.
        let ownerPresent = false;
        let otherClaimant: PlayerId | 0 = 0;
        let otherContested = false;
        const baseRange = claimRange!;
        for (let i = 0, len = guards.length; i < len; i++) {
          const other = guards[i];
          const reach = isBuilding(other.kind)
            ? baseRange + Math.max(0, other.radius - 1)
            : baseRange;
          const dx = other.position.x - ax;
          if (dx > reach || dx < -reach) continue;
          const dy = other.position.y - ay;
          if (dy > reach || dy < -reach) continue;
          if (Math.hypot(dx, dy) > reach) continue;
          if (animal.owner !== 0 && other.owner === animal.owner) {
            ownerPresent = true;
            break;
          }
          if (otherClaimant && otherClaimant !== other.owner) otherContested = true;
          otherClaimant = (newGaiaClaim && otherClaimant
            ? Math.min(otherClaimant, other.owner) : other.owner) as PlayerId;
        }
        if (!ownerPresent && otherClaimant && (!otherContested || newGaiaClaim)) {
          seatValue(state.players, otherClaimant);
          animal.owner = otherClaimant;
          becomeIdle(animal);
          if (animal.orderQueue) animal.orderQueue = undefined;
        }
        continue;
      }
      let claimant: PlayerId | 0 = 0;
      let contested = false;
      const baseRange = claimRange!;
      for (let i = 0, len = units.length; i < len; i++) {
        const other = units[i];
        const dx = other.position.x - ax;
        if (dx > baseRange || dx < -baseRange) continue;
        const dy = other.position.y - ay;
        if (dy > baseRange || dy < -baseRange) continue;
        if (Math.hypot(dx, dy) <= baseRange) {
          if (claimant && !sameSide(state, other.owner, claimant)) contested = true;
          claimant = (newGaiaClaim && claimant
            ? Math.min(claimant, other.owner) : other.owner) as PlayerId;
        }
      }
      // Resolve contested Gaia claims, but do not steal a defended herd or
      // cancel its owner's move order every tick. Ownership remembers the
      // earlier claimant; the minimum slot above only breaks an unclaimed tie.
      if (claimant && !sameSide(state, animal.owner, claimant)
        && (!contested || newGaiaClaim)) {
        seatValue(state.players, claimant);
        animal.owner = claimant;
        becomeIdle(animal);
      }
      continue;
    }
    // A startled deer hops a short way and then grazes again for a quarter of
    // a minute. Running for as long as anything stands near it — which is what
    // this did — meant a deer walked away from its hunters indefinitely and
    // was only ever caught against an obstacle.
    const startle = rules.startle;
    if (!startle) continue;
    if (animal.fleeCooldown !== undefined && animal.fleeCooldown > 0) {
      animal.fleeCooldown -= ANIMAL_INTERVAL;
      continue;
    }
    const startleRange = startle.range;
    let nearest: Entity | undefined;
    let nearestDistance = Infinity;
    for (let i = 0, len = units.length; i < len; i++) {
      const other = units[i];
      const dx = other.position.x - ax;
      if (dx > startleRange || dx < -startleRange) continue;
      const dy = other.position.y - ay;
      if (dy > startleRange || dy < -startleRange) continue;
      const d = Math.hypot(dx, dy);
      if (d < nearestDistance) { nearest = other; nearestDistance = d; }
    }
    if (!nearest || nearestDistance > startleRange) continue;
    const dx = ax - nearest.position.x;
    const dy = ay - nearest.position.y;
    const away = Math.max(1e-6, Math.hypot(dx, dy));
    animal.order = {
      kind: 'move',
      target: {
        x: Math.min(state.width - 0.6, Math.max(0.6, ax + dx / away * startle.distance)),
        y: Math.min(state.height - 0.6, Math.max(0.6, ay + dy / away * startle.distance)),
      },
    };
    const [least, most] = startle.restSeconds;
    animal.fleeCooldown = Math.round((least + random01(state) * (most - least)) * TICKS_PER_SECOND);
  }
}

const regenKindsCache = new WeakMap<GameRules, ReadonlySet<string>>();

function regenKindsForRules(rules: GameRules): ReadonlySet<string> {
  let set = regenKindsCache.get(rules);
  if (set === undefined) {
    const built = new Set<string>();
    const units = rules.units;
    for (const kind in units) {
      if ((units[kind as UnitKind]?.regenerationPerMinute ?? 0) > 0) built.add(kind);
    }
    regenKindsCache.set(rules, built);
    set = built;
  }
  return set;
}

function applyPassiveRegeneration(state: GameState, entity: Entity): void {
  if (!entity.dead && entity.hp > 0 && entity.hp < entity.maxHp && isUnit(entity.kind)) {
    const rate = unitRulesForEntity(state, entity).regenerationPerMinute ?? 0;
    if (rate > 0) entity.hp = Math.min(entity.maxHp, entity.hp + rate * TICK_SECONDS / 60);
  }
  if (entity.garrison?.length) {
    for (let i = 0; i < entity.garrison.length; i++) applyPassiveRegeneration(state, entity.garrison[i]);
  }
}

const stepStartsPool: (Point & { activity: Entity['activity'] })[] = [];

function stepGameBody(state: GameState): void {
  if (matchOver(state)) return;
  const previousTickState = activeTickState;
  const previousTickCache = activeTickCache;
  activeTickState = state;
  activeTickCache = undefined;
  activeNonResGrid = undefined;
  activeHostileMaskValid = false;
  invalidateAttackByTarget();
  farmClaimsValid = false;
  dropSitesValid = false;
  invalidateVillagerGatherCache();
  beginNavStep(state);
  try {
    activateAutomaticTechnologies(state);
    state.tick += 1;
    initActiveHostileMasks(state);

    // Reuse the persistent per-GameState entity index (flat dense ID arrays +
    // steady-tick dead/dirty resource tracking avoids scanning 22,000+ Gaia trees).
    const cache = getPersistentCache(state);
    const nonResources = cache.nonResources;
    const buildings = cache.buildings;
    const resources = cache.resources;
    const active: Entity[] = nonResources.slice();
    const entitiesStart = state.entities;
    const entitiesStartLen = entitiesStart.length;
    const steadyRes = resources.length > PERSISTENT_FULL_RES_SCAN_LIMIT
      && state.tick > 1
      && state.tick === cache.lastStepTick + 1
      && !cache.resDirtyAll
      && verifyResourceSentinels(cache);
    if (steadyRes) {
      const deadRes = cache.deadResources;
      const dLen = deadRes.length;
      if (dLen > 0) {
        let kept = 0;
        for (let i = 0; i < dLen; i++) {
          const e = deadRes[i];
          if (e.dead && cacheGetById(cache, e.id) === e) deadRes[kept++] = e;
        }
        deadRes.length = kept;
        if (kept > 1) {
          deadRes.sort((a, b) => cacheGetIndexById(cache, a.id) - cacheGetIndexById(cache, b.id));
        }
        for (let i = 0; i < kept; i++) active.push(deadRes[i]);
      }
    } else {
      cache.deadResources.length = 0;
      cache.dirtyResources.length = 0;
      for (let i = 0, rLen = resources.length; i < rLen; i++) {
        const e = resources[i];
        if (e.dead) {
          cache.deadResources.push(e);
          active.push(e);
        } else if (e.hp <= 0 || (e.amount ?? 0) <= 0) {
          cache.dirtyResources.push(e);
        }
      }
      cache.resDirtyAll = false;
    }
    let hasGates = false;
    for (let i = 0, len = buildings.length; i < len; i++) {
      const b = buildings[i];
      if (!b.dead && isGateKind(b.kind)) { hasGates = true; break; }
    }
    updateAnimals(state, active);
    if (hasGates) updateGates(state);
    // Warm solidContext from the ~50 non-resources instead of scanning 1,200 trees.
    if (state.solidResourceVersion) solidContext(state, active);
    // Collision is shared. Teams additionally plan routes through uncontested
    // closed gates so a distant move order can approach and open one.
    const gateTeams = new Set<number>();
    const gateTeamByOwner = new Int8Array(6);
    if (hasGates) {
      for (let i = 0, len = buildings.length; i < len; i++) {
        const entity = buildings[i];
        if (entity.dead || entity.owner === 0 || entity.buildProgress !== undefined) continue;
        if (!rulesForPlayer(state, entity.owner).buildings[entity.kind as BuildingKind]?.passableForOwner) continue;
        gateTeams.add(armySeat(state, entity.owner)?.team ?? entity.owner);
      }
      if (gateTeams.size > 0) {
        for (let owner = 1; owner <= 5; owner++) {
          const team = armySeat(state, owner as PlayerId)?.team ?? owner;
          if (gateTeams.has(team)) gateTeamByOwner[owner] = team;
        }
      }
    }
    // Build nav grids lazily per actually-requested (terrainLayer, gateTeam) and
    // memoize (owner, kind) with a 1-slot MRU for ordinary unconverted units.
    const grids = new Map<Uint8Array, Map<number, NavGrid>>();
    const gridByOwnerKind: (Map<string, NavGrid> | undefined)[] = [undefined, undefined, undefined, undefined, undefined, undefined];
    let lastGridOwner = -1;
    let lastGridKind = '';
    let lastGrid: NavGrid | undefined;
    const gridFor = (entity: Entity): NavGrid => {
      const owner = entity.owner;
      const unconverted = entity.convertedRules === undefined && entity.convertedBuildingRules === undefined;
      if (unconverted && owner === lastGridOwner && entity.kind === lastGridKind && lastGrid !== undefined) {
        return lastGrid;
      }
      let ownerMap: Map<string, NavGrid> | undefined;
      if (unconverted && owner >= 0 && owner <= 5) {
        ownerMap = gridByOwnerKind[owner];
        if (ownerMap !== undefined) {
          const hit = ownerMap.get(entity.kind);
          if (hit !== undefined) {
            lastGridOwner = owner;
            lastGridKind = entity.kind;
            lastGrid = hit;
            return hit;
          }
        }
      }
      const layer = terrainLayer(state, restrictionOf(rulesForPlayer(state, owner), entity), owner);
      const key = owner >= 1 && owner <= 5 ? gateTeamByOwner[owner] : 0;
      let byOwner = grids.get(layer);
      if (!byOwner) {
        byOwner = new Map();
        grids.set(layer, byOwner);
      }
      let built = byOwner.get(key);
      if (!built) {
        const routeOwner = key ? owner : 0;
        built = sharedEntityGrid(state, routeOwner || undefined, layer, Boolean(routeOwner));
        byOwner.set(key, built);
      }
      if (unconverted && owner >= 0 && owner <= 5) {
        if (ownerMap === undefined) {
          ownerMap = new Map();
          gridByOwnerKind[owner] = ownerMap;
        }
        ownerMap.set(entity.kind, built);
        lastGridOwner = owner;
        lastGridKind = entity.kind;
        lastGrid = built;
      }
      return built;
    };
    const builderCounts = new Map<number, number>();
    const healedTargets = new Set<number>();
    const movable: Entity[] = [];
    const starts: (Point & { activity: Entity['activity'] })[] = [];
    let startCount = 0;
    let unitSnapshot: Entity[] | undefined;
    let unitEntitiesRef = state.entities;
    let unitEntitiesLen = state.entities.length;
    const getUnits = (): readonly Entity[] => {
      if (!unitSnapshot || state.entities !== unitEntitiesRef || state.entities.length < unitEntitiesLen) {
        unitSnapshot = [];
        unitEntitiesRef = state.entities;
        const src = state.entities === entitiesStart ? active : getPersistentCache(state).nonResources;
        for (let i = 0, len = src.length; i < len; i++) {
          const e = src[i];
          if (!e.dead && e.kind !== 'resource' && isUnit(e.kind)) unitSnapshot.push(e);
        }
        unitEntitiesLen = state.entities.length;
      } else if (state.entities.length > unitEntitiesLen) {
        for (let i = unitEntitiesLen; i < state.entities.length; i++) {
          const e = state.entities[i];
          if (!e.dead && e.kind !== 'resource' && isUnit(e.kind)) unitSnapshot.push(e);
        }
        unitEntitiesLen = state.entities.length;
      }
      return unitSnapshot;
    };
    const entitiesRefBeforeUnits = state.entities;
    let defeatedMask = 0;
    if (state.armies) {
      const seats = state.armies.seats;
      for (let i = 0; i < seats.length; i++) {
        if (seats[i].defeated) defeatedMask |= 1 << seats[i].id;
      }
    }
    for (let i = 0; i < active.length; i++) {
      const entity = active[i];
      if (entity.dead) {
        entity.decayTicks = (entity.decayTicks ?? 0) - 1;
        if (isAnimal(entity.kind, rulesForPlayer(state, entity.owner)) && (entity.amount ?? 0) > 0) {
          const rawRate = rulesForPlayer(state, entity.owner).units[entity.kind].foodDecayPerSecond ?? 0;
          const rate = Number.isFinite(rawRate) && rawRate > 0 ? rawRate : 0;
          const prev = Number.isFinite(entity.foodDecayProgress) ? entity.foodDecayProgress! : 0;
          const progress = prev + rate * TICK_SECONDS;
          const spoiled = Math.floor(progress + 1e-9);
          entity.foodDecayProgress = Math.max(0, progress - spoiled);
          entity.amount = Math.max(0, entity.amount! - spoiled);
        }
        continue;
      }
      if (entity.owner !== 0 && (defeatedMask & (1 << entity.owner)) !== 0) continue;
      if (isUnit(entity.kind)) {
        if (state.movingSeparationVersion) {
          let st = stepStartsPool[startCount];
          if (st === undefined) {
            st = { x: entity.position.x, y: entity.position.y, activity: entity.activity };
            stepStartsPool[startCount] = st;
          } else {
            st.x = entity.position.x;
            st.y = entity.position.y;
            st.activity = entity.activity;
          }
          starts[startCount++] = st;
        }
        updateUnit(state, gridFor(entity), entity, builderCounts, healedTargets, getUnits);
        movable.push(entity);
      } else if (isBuilding(entity.kind) && entity.buildProgress === undefined) {
        if (sharedProductionQueue(state)) {
          const active = activeProductionKind(entity);
          if (active === 'train') updateBuildingProduction(state, entity);
          else if (active === 'research') updateBuildingResearch(state, entity);
        } else {
          updateBuildingProduction(state, entity);
          updateBuildingResearch(state, entity);
        }
        if (entity.kind === 'monastery') updateRelicIncome(state, entity);
        updateGarrison(state, entity);
        updateTower(state, entity);
      }
    }
    // A unit that boarded during updateUnit is off the map and inside its
    // carrier; new matches exclude it (and the carrier's overlap with it) from
    // this tick's separation. Older markers keep the legacy boarding-tick shove.
    if (state.boardingSeparationVersion && state.entities !== entitiesRefBeforeUnits) {
      const bCache = getPersistentCache(state);
      let kept = 0;
      for (let i = 0; i < movable.length; i++) {
        const m = movable[i];
        if (cacheGetById(bCache, m.id) !== m) continue;
        movable[kept] = m;
        if (starts.length) starts[kept] = starts[i];
        kept++;
      }
      movable.length = kept;
      if (starts.length) starts.length = kept;
    }
    separateUnits(state, movable, gridFor, starts);
    let postActive: Entity[];
    if (state.entities === entitiesRefBeforeUnits) {
      postActive = active;
      if (state.entities.length > entitiesStartLen) {
        for (let i = entitiesStartLen; i < state.entities.length; i++) {
          const e = state.entities[i];
          if (e.dead || e.kind !== 'resource') postActive.push(e);
        }
      }
    } else {
      const pCache = getPersistentCache(state);
      postActive = pCache.nonResources.slice();
      const dRes = pCache.deadResources;
      for (let i = 0, dLen = dRes.length; i < dLen; i++) {
        const e = dRes[i];
        if (e.dead && cacheGetById(pCache, e.id) === e) postActive.push(e);
      }
    }
    // Passive regeneration also reaches transported/garrisoned units. A captured
    // Berserk retains its source rule; the capturing player's civ is irrelevant.
    const regenByOwner: (ReadonlySet<string> | undefined)[] = [
      regenKindsForRules(rulesForPlayer(state, 0)),
      undefined, undefined, undefined, undefined, undefined,
    ];
    for (let owner = 1; owner <= 5; owner++) {
      if (isOccupied(state, owner as PlayerId)) {
        regenByOwner[owner] = regenKindsForRules(rulesForPlayer(state, owner as PlayerId));
      }
    }
    let hasConvertedAura = false;
    for (let i = 0; i < postActive.length; i++) {
      const e = postActive[i];
      if (!e.dead && (e.convertedRules?.healingAura || e.convertedBuildingRules?.healingAura)) {
        hasConvertedAura = true;
      }
      if (e.garrison !== undefined
        || (!e.dead && e.hp > 0 && e.hp < e.maxHp
          && (e.convertedRules !== undefined || (regenByOwner[e.owner]?.has(e.kind) ?? false)))) {
        applyPassiveRegeneration(state, e);
      }
    }
    if (hasConvertedAura || stateHasHealingAuraTech(state)) {
      updateHealingAuras(state, postActive);
    }
    updateProjectiles(state);
    if (builderCounts.size > 0) {
      for (let si = 0; si < postActive.length; si++) {
        const site = postActive[si];
        if (site.buildProgress === undefined) continue;
        const builders = builderCounts.get(site.id) ?? 0;
        if (!builders) continue;
        const siteRules = buildingRulesFor(state, site.owner, site.kind as BuildingKind);
        const seconds = siteRules.buildSeconds;
        // AoE2 rule: k builders finish in 3T/(k+2) seconds.
        const delta = TICK_SECONDS * (builders + 2) / (3 * seconds);
        site.buildProgress = Math.min(1, site.buildProgress + delta);
        site.hp = Math.min(site.maxHp, site.hp + site.maxHp * delta);
        if (site.buildProgress >= 1) {
          site.buildProgress = undefined;
          invalidateNavStep(state);
          invalidateDropSites();
          site.hp = Math.min(site.maxHp, Math.round(site.hp));
          completeWonder(state, site);
          const farmAmount = siteRules.farmAmount === undefined
            ? undefined
            : farmFoodAmountFor(state, site.owner);
          if (farmAmount !== undefined) {
            site.resourceKind = 'food';
            site.amount = farmAmount;
            const v20 = ecoPlaytestV20(state);
            for (let bi = 0; bi < postActive.length; bi++) {
              const builder = postActive[bi];
              if (!builder.dead && builder.kind === 'villager' && builder.owner === site.owner
                && builder.activity === 'building' && !queuedPlanWaiting(state, builder)
                && builder.order.kind === 'build' && builder.order.targetId === site.id
                && farmAvailable(state, site, builder)) {
                builder.order = { kind: 'gather', targetId: site.id };
                invalidateFarmClaims();
                builder.activity = 'moving';
              }
            }
            if (v20 && !farmWorker(state, site)) {
              for (let bi = 0; bi < postActive.length; bi++) {
                const builder = postActive[bi];
                if (!builder.dead && builder.kind === 'villager' && builder.owner === site.owner
                  && builder.activity === 'moving' && !queuedPlanWaiting(state, builder)
                  && builder.order.kind === 'build' && builder.order.targetId === site.id
                  && farmAvailable(state, site, builder)) {
                  clearPath(builder);
                  builder.order = { kind: 'gather', targetId: site.id };
                  invalidateFarmClaims();
                  builder.activity = 'moving';
                }
              }
            }
          }
          if (site.kind === 'fish-trap') {
            site.resourceKind = 'food';
            site.amount = siteRules.fishTrapAmount;
            for (let bi = 0; bi < postActive.length; bi++) {
              const builder = postActive[bi];
              if (!builder.dead && builder.kind === 'fishing-ship' && builder.owner === site.owner
                && !queuedPlanWaiting(state, builder)
                && builder.order.kind === 'build' && builder.order.targetId === site.id && farmAvailable(state, site, builder)) {
                builder.order = { kind: 'gather', targetId: site.id };
                invalidateFarmClaims();
                builder.activity = 'moving';
              }
            }
          }
          const v20Build = ecoPlaytestV20(state);
          for (let bi = 0; bi < postActive.length; bi++) {
            const builder = postActive[bi];
            if (builder.order.kind === 'build' && builder.order.targetId === site.id) {
              if (builder.orderQueue?.length) { becomeIdle(builder); continue; }
              if (v20Build) {
                const nextFoundation = nearbyFoundation(state, site, builder);
                if (nextFoundation) {
                  clearPath(builder);
                  builder.order = { kind: 'build', targetId: nextFoundation.id };
                  builder.activity = 'moving';
                  continue;
                }
              }
              const work = workAfterBuilding(state, gridFor(builder), builder, site);
              if (work) {
                assignOrder(state, builder, work.position, work);
                continue;
              }
              if (v20Build && site.kind === 'farm' && !builder.dead
                && builder.kind === 'villager' && builder.owner === site.owner) {
                const nextFarmSite = nearbyFarmFoundation(state, site, builder);
                if (nextFarmSite) {
                  clearPath(builder);
                  builder.order = { kind: 'build', targetId: nextFarmSite.id };
                  builder.activity = 'moving';
                  continue;
                }
                const freeFarm = nearbyFreeFarmForBuilder(state, builder, site.position);
                if (freeFarm) {
                  assignOrder(state, builder, freeFarm.position, freeFarm);
                  clearPath(builder);
                  continue;
                }
              }
              const next = adjacentSite(state, site, builder);
              if (next) {
                if (v20Build) clearPath(builder);
                builder.order = { kind: 'build', targetId: next.id };
                builder.activity = 'moving';
              } else becomeIdle(builder);
            }
          }
          recalculatePopulation(state);
        }
      }
    }

    // Finish the motion pass after construction hands workers to the next
    // task. An in-place deposit, reseed or handoff is not a step. Select the
    // work pose only when already within reach; don't credit any extra work.
    if (state.movingSeparationVersion === 2) {
      for (let i = 0; i < movable.length; i++) {
        const unit = movable[i], from = starts[i], order = unit.order;
        if (unit.dead || (order.kind !== 'gather' && order.kind !== 'build')
          || (unit.activity !== 'moving' && unit.activity !== 'carrying')
          || unit.position.x !== from.x || unit.position.y !== from.y) continue;
        // A deposit clears the load. A carrier still holding it may be
        // blocked en route to the drop site, even within reach of the node.
        if (unit.activity === 'carrying' && unit.carrying) continue;
        const target = findEntity(state, order.targetId);
        // A v19 solid pose is a standable perimeter position, not mere reach
        // (#413); everything else keeps the v17 pose rule.
        const solidNode = order.kind === 'gather' && state.solidResourceVersion
          && unit.kind === 'villager' ? solidNodeOf(target, state.solidResourceVersion) : undefined;
        if (from.activity === 'gathering' && unit.activity === 'carrying') {
          // The last load can outlive its node. Finishing it on the spot
          // still belongs to the work just performed.
          if (!target || !solidNode || solidWorkLegal(state, gridFor(unit), unit, target, solidContext(state))) {
            unit.activity = 'gathering';
          }
          continue;
        }
        if (target && (solidNode
          ? solidWorkLegal(state, gridFor(unit), unit, target, solidContext(state))
          : inRange(unit, target, order.kind === 'build' ? .4 : .3))) {
          unit.activity = order.kind === 'build' ? 'building' : 'gathering';
        }
      }
    }
    updateVisibility(state);

    let newlyDead = false;
    let expired = false;
    const endCache = getPersistentCache(state);
    const endNonRes = endCache.nonResources;
    const endRes = endCache.resources;
    let nonResNeedsSweep = false;
    for (let i = 0, len = endNonRes.length; i < len; i++) {
      const e = endNonRes[i];
      if (!e.dead ? e.hp <= 0 : ((e.decayTicks ?? 0) <= 0 && (e.amount ?? 0) <= 0)) {
        nonResNeedsSweep = true;
        break;
      }
    }
    let resNeedsSweep = false;
    // If `!steadyRes` at start of tick, we already synced `deadResources` & `dirtyResources` on `cache`;
    // if `endCache` rebuilt mid-tick, `rebuildPersistentCache` populated them cleanly as well.
    const useTrackedRes = !endCache.resDirtyAll && (endCache === cache || endCache.entitiesRef !== entitiesStart);
    if (useTrackedRes) {
      const dRes = endCache.deadResources;
      for (let i = 0, len = dRes.length; i < len; i++) {
        const e = dRes[i];
        if (e.dead && (e.decayTicks ?? 0) <= 0 && (e.amount ?? 0) <= 0) {
          resNeedsSweep = true;
          break;
        }
      }
      if (!resNeedsSweep) {
        const dirty = endCache.dirtyResources;
        for (let i = 0, len = dirty.length; i < len; i++) {
          const e = dirty[i];
          if (!e.dead ? (e.hp <= 0 || (e.amount ?? 0) <= 0) : ((e.decayTicks ?? 0) <= 0 && (e.amount ?? 0) <= 0)) {
            resNeedsSweep = true;
            break;
          }
        }
      }
    } else {
      for (let i = 0, len = endRes.length; i < len; i++) {
        const e = endRes[i];
        if (!e.dead ? (e.hp <= 0 || (e.amount ?? 0) <= 0) : ((e.decayTicks ?? 0) <= 0 && (e.amount ?? 0) <= 0)) {
          resNeedsSweep = true;
          break;
        }
      }
    }
    if (nonResNeedsSweep && !resNeedsSweep && useTrackedRes) {
      let blastKills: { idx: number; entity: Entity }[] | undefined;
      for (let i = 0, len = endNonRes.length; i < len; i++) {
        const entity = endNonRes[i];
        if (!entity.dead && entity.hp <= 0) {
          const dBefore = endCache.dirtyResources.length;
          kill(state, entity);
          newlyDead = true;
          if (endCache.dirtyResources.length > dBefore) {
            const killIdx = cacheGetIndexById(endCache, entity.id);
            const dirty = endCache.dirtyResources;
            for (let di = dBefore, dLen = dirty.length; di < dLen; di++) {
              const r = dirty[di];
              const rIdx = cacheGetIndexById(endCache, r.id);
              if (rIdx > killIdx) (blastKills ??= []).push({ idx: rIdx, entity: r });
            }
          }
        }
        if (entity.dead && (entity.decayTicks ?? 0) <= 0 && (entity.amount ?? 0) <= 0) {
          expired = true;
        }
      }
      if (blastKills !== undefined) {
        if (blastKills.length > 1) blastKills.sort((a, b) => a.idx - b.idx);
        for (let i = 0; i < blastKills.length; i++) {
          const entity = blastKills[i].entity;
          if (!entity.dead && (entity.hp <= 0 || (entity.amount ?? 0) <= 0)) {
            kill(state, entity);
            newlyDead = true;
          }
          if (entity.dead && (entity.decayTicks ?? 0) <= 0 && (entity.amount ?? 0) <= 0) {
            expired = true;
          }
        }
      }
    } else if (resNeedsSweep && !nonResNeedsSweep && useTrackedRes) {
      const candidates: { idx: number; entity: Entity }[] = [];
      const seenRes = new Set<Entity>();
      const dirty = endCache.dirtyResources;
      for (let i = 0, len = dirty.length; i < len; i++) {
        const r = dirty[i];
        if (seenRes.has(r)) continue;
        const idx = cacheGetIndexById(endCache, r.id);
        if (idx >= 0 && state.entities[idx] === r) {
          seenRes.add(r);
          candidates.push({ idx, entity: r });
        }
      }
      const dRes = endCache.deadResources;
      for (let i = 0, len = dRes.length; i < len; i++) {
        const r = dRes[i];
        if (seenRes.has(r)) continue;
        const idx = cacheGetIndexById(endCache, r.id);
        if (idx >= 0 && state.entities[idx] === r) {
          seenRes.add(r);
          candidates.push({ idx, entity: r });
        }
      }
      if (candidates.length > 1) candidates.sort((a, b) => a.idx - b.idx);
      for (let i = 0; i < candidates.length; i++) {
        const entity = candidates[i].entity;
        if (!entity.dead && (entity.hp <= 0 || (entity.amount ?? 0) <= 0)) {
          kill(state, entity);
          newlyDead = true;
        }
        if (entity.dead && (entity.decayTicks ?? 0) <= 0 && (entity.amount ?? 0) <= 0) {
          expired = true;
        }
      }
    } else if (nonResNeedsSweep || resNeedsSweep) {
      const endEntities = state.entities;
      for (let i = 0, len = endEntities.length; i < len; i++) {
        const entity = endEntities[i];
        if (!entity.dead) {
          if (entity.hp <= 0 || (entity.kind === 'resource' && (entity.amount ?? 0) <= 0)) {
            kill(state, entity);
            newlyDead = true;
          }
        }
        if (entity.dead && (entity.decayTicks ?? 0) <= 0 && (entity.amount ?? 0) <= 0) {
          expired = true;
        }
      }
    }
    retargetDepletedRallies(state);
    // A carcass outlasts the corpse window while it still has food on it: that is
    // what a hunted deer is for.
    if (expired) {
      if (ecoPlaytestV20(state)) {
        let expiringGatherTargets: Map<number, Entity> | undefined;
        for (let i = 0, len = endNonRes.length; i < len; i++) {
          const e = endNonRes[i];
          if (e.dead && (e.decayTicks ?? 0) <= 0 && (e.amount ?? 0) <= 0
            && (isHerdableKind(state, e.owner, e.kind) || e.kind === 'farm' || e.kind === 'fish-trap')) {
            (expiringGatherTargets ??= new Map()).set(e.id, e);
          }
        }
        const expResSource = useTrackedRes ? endCache.deadResources : endRes;
        for (let i = 0, len = expResSource.length; i < len; i++) {
          const e = expResSource[i];
          if (e.dead && (e.decayTicks ?? 0) <= 0 && (e.amount ?? 0) <= 0) {
            (expiringGatherTargets ??= new Map()).set(e.id, e);
          }
        }
        if (expiringGatherTargets) {
          for (let i = 0, len = endNonRes.length; i < len; i++) {
            const worker = endNonRes[i];
            if (worker.dead || (worker.kind !== 'villager' && worker.kind !== 'fishing-ship')
              || worker.order.kind !== 'gather') continue;
            const exp = expiringGatherTargets.get(worker.order.targetId);
            if (!exp) continue;
            worker.lastWorked = exp.kind;
            worker.lastResource = exp.resourceKind ?? 'food';
            const solid = worker.kind === 'villager' ? solidNodeOf(exp, state.solidResourceVersion) : undefined;
            if (solid) worker.lastSolidNode = solid;
          }
        }
      }
      const prevEntities = state.entities;
      const prevLen = prevEntities.length;
      let firstExpIdx = prevLen;
      for (let i = 0; i < prevLen; i++) {
        const e = prevEntities[i];
        if (e.dead && (e.decayTicks ?? 0) <= 0 && (e.amount ?? 0) <= 0) {
          firstExpIdx = i;
          break;
        }
      }
      const nextEntities = firstExpIdx < prevLen ? prevEntities.slice(0, firstExpIdx) : prevEntities.slice();
      const removedIndices: number[] = [];
      const removedEntities: Entity[] = [];
      let resourceRemoved = false;
      for (let i = firstExpIdx; i < prevLen; i++) {
        const e = prevEntities[i];
        if (!e.dead || (e.decayTicks ?? 0) > 0 || (e.amount ?? 0) > 0) {
          nextEntities.push(e);
        } else {
          removedIndices.push(i);
          removedEntities.push(e);
          if (e.kind === 'resource') resourceRemoved = true;
        }
      }
      state.entities = nextEntities;
      // Migrate persistent, spatial, and nav caches across end-of-tick compaction
      // (both non-resource corpse expiry and dead tree-stump expiry).
      if (firstExpIdx < prevLen) {
        if (removedEntities.length <= 16 && endCache.entitiesRef === prevEntities && endCache.entitiesLen === prevLen) {
          for (let i = 0; i < removedEntities.length; i++) {
            const rem = removedEntities[i];
            const id = rem.id;
            if (id >= 0 && id < endCache.byIdArr.length && endCache.byIdArr[id] === rem) {
              endCache.byIdArr[id] = undefined;
              endCache.indexByIdArr[id] = -1;
            } else if (endCache.byIdOverflow.get(id) === rem) {
              endCache.byIdOverflow.delete(id);
              endCache.indexByIdOverflow.delete(id);
            }
          }
          for (let i = firstExpIdx, nLen = nextEntities.length; i < nLen; i++) {
            cacheSetEntity(endCache, nextEntities[i], i);
          }
          const removedSet = removedEntities.length === 1 ? undefined : new Set(removedEntities);
          const singleRem = removedEntities.length === 1 ? removedEntities[0] : undefined;
          if (resourceRemoved) {
            const res = endCache.resources;
            let rKeep = 0;
            for (let i = 0, len = res.length; i < len; i++) {
              const e = res[i];
              if (singleRem !== undefined ? e !== singleRem : !removedSet!.has(e)) res[rKeep++] = e;
            }
            res.length = rKeep;
          }
          const nr = endCache.nonResources;
          let nrKeep = 0;
          for (let i = 0, len = nr.length; i < len; i++) {
            const e = nr[i];
            if (singleRem !== undefined ? e !== singleRem : !removedSet!.has(e)) nr[nrKeep++] = e;
          }
          nr.length = nrKeep;
          const bl = endCache.buildings;
          let bKeep = 0;
          for (let i = 0, len = bl.length; i < len; i++) {
            const e = bl[i];
            if (singleRem !== undefined ? e !== singleRem : !removedSet!.has(e)) bl[bKeep++] = e;
          }
          bl.length = bKeep;
          endCache.entitiesRef = nextEntities;
          endCache.entitiesLen = nextEntities.length;
        }
        migrateSpatialEntityIndex(prevEntities, nextEntities, firstExpIdx, removedIndices, removedEntities);
        migrateNavCachesOnCompaction(state, prevEntities, nextEntities, firstExpIdx, removedIndices, removedEntities, resourceRemoved);
      }
    }
    if (newlyDead || expired) recalculatePopulation(state);

    const finalCache = getPersistentCache(state);
    if (finalCache.dirtyResources.length > 0) {
      let keptDirty = 0;
      const dirty = finalCache.dirtyResources;
      for (let i = 0, len = dirty.length; i < len; i++) {
        const r = dirty[i];
        if (!r.dead && (r.hp <= 0 || (r.amount ?? 0) <= 0) && cacheGetById(finalCache, r.id) === r) {
          dirty[keptDirty++] = r;
        }
      }
      dirty.length = keptDirty;
    }
    if (finalCache.deadResources.length > 0) {
      let keptDead = 0;
      const dRes = finalCache.deadResources;
      for (let i = 0, len = dRes.length; i < len; i++) {
        const r = dRes[i];
        if (r.dead && cacheGetById(finalCache, r.id) === r) dRes[keptDead++] = r;
      }
      dRes.length = keptDead;
    }
    finalCache.lastStepTick = state.tick;
    snapshotResourceSentinels(finalCache);

    // Asked every tick, not only when `newlyDead` fired: an attack resolves its
    // own kill the moment the blow lands, so a town center razed in a fight never
    // reaches that flag. One match ran the full half hour with the loser's town
    // center rubble and nothing left to decide it.
    const finalCandidates = newlyDead || expired ? finalCache.nonResources : postActive;
    if (state.armies) { updateArmyConquest(state, finalCandidates); return; }
    const kings = state.mode === 'regicide' ? livingKings(state) : undefined;
    const p1Out = kings ? !kings.some(k => k.owner === 1) : isDefeated(state, 1, finalCandidates);
    const p2Out = kings ? !kings.some(k => k.owner === 2) : isDefeated(state, 2, finalCandidates);
    if (p1Out && !p2Out) state.winner = 2;
    else if (p2Out && !p1Out) state.winner = 1;
    else if (p1Out && p2Out) {
      if (state.mode === 'regicide') state.draw = true;
      else state.winner = 2; // legacy conquest tie policy
    }
    updateWonderVictory(state);
  } finally {
    endNavStep();
    activeNonResGrid = undefined;
    activeHostileMaskValid = false;
    invalidateAttackByTarget();
    farmClaimsValid = false;
    dropSitesValid = false;
    invalidateVillagerGatherCache();
    activeTickCache = previousTickCache;
    activeTickState = previousTickState;
  }
}

export function stepGame(state: GameState): void {
  if (locomotionObserver || unitTeleportObserver || hasSeparationObserver()) {
    return withMotionObserverErrors(() => withRulesCache(() => stepGameBody(state)));
  }
  withRulesCache(() => stepGameBody(state));
}
