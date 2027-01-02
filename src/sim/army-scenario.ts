/**
 * Opt-in army match creator (#374, first vertical slice): deals one command
 * seat per roster army onto a flat or generated board and hands the state to
 * the one authoritative engine. This module only deals the opening — the
 * same `GameState` shape, the same rules tables, the same placement
 * legality, one fog per seat, and the real `stepGame`/`applyCommand`.
 * There is no second engine.
 *
 * Launch metadata stays at the boundary: seats arrive as neutral
 * simulation data (id, team, civilisation). Roster controllers — including
 * live-model references — are server/GUI data and never enter `src/sim`.
 *
 * The fixed flat board remains the default. No lobby, record schema,
 * controllers or diplomacy changes. Teams are fixed at launch. Legacy `createGame`
 * matches never see any of this: their state and checksums are unchanged.
 */
import { FALLBACK_RULES, NODE_OF_RESOURCE, groundAllows, isUnit, isBuilding, restrictionOf } from './data';
import type { GameRules, NodeKind } from './data';
import { civilizationRules, rulesForPlayer } from './civilizations';
import { validPopulationLimit } from './population';
import { seedFrom } from './random';
import {
  MAP_TILES, activateAutomaticTechnologies, addStartingEntity, addNode, buildingFootprint,
  placementLegal, recalculatePopulation,
} from './game';
import { levelStartingFootprint } from './elevation';
import { buildNavGrid, distance, halfExtent } from './nav';
import { ARMY_MAP_TILES, armyStarts, generateArmyMap, MAPS, surveyedArmyStarts } from './mapgen';
import { createVisibility, updateVisibility } from './visibility';
import { ARMY_TEAM_MAX, assertSeatInvariant, isSeat, SEAT_MAX, seatRecords } from './army-teams';
import type { AnimalKind, EntityKind, GameMode, GameState, PlayerId, Point, ResourceKind } from './types';

/**
 * Neutral per-seat launch data: which seat, which team, which civilisation.
 * Everything else a roster carries — controllers, colours — stays outside
 * the simulation.
 */
export interface ArmySeatSetup {
  id: PlayerId;
  /** Team number grouping allied seats; only the split matters. */
  team: number;
  /** Civilisation key; must be loaded in the match rules. */
  civ: string;
}

export interface ArmyScenarioOptions {
  /** Explicit per-seat population ceiling, before civilisation bonuses. */
  populationLimit?: number;
  mode?: GameMode;
  wonderVictory?: boolean;
  /**
   * Opt-in real board (#374/#366): `'arabia'`, `'black-forest'` (dealt as v5
   * by default; pass `mapgenVersion: 4` to reproduce frozen v4 layouts),
   * or surveyed historical maps `'senlac'` and `'windsor'` generate the match
   * on a real map with team-grouped starts instead of the default fixed
   * flat-land prototype board. Unsupported map names are refused fail-closed.
   */
  map?: string;
  /** Optional Black Forest mapgen version override (defaults to `5`; pass `4` for frozen v4 parity). */
  mapgenVersion?: 4 | 5;
}

/** Reasons shared with the lobby; never silently downgrade a requested mode. */
export const ARMY_DISABLED_SETTINGS = {
  regicide: 'Regicide is unavailable in army matches: team King defeat rules are not established.',
  wonderVictory: 'Wonder victory is unavailable in army matches: team countdown rules are not established.',
} as const;

export const ARMY_SCENARIO_SEATS_MIN = 2;
export const ARMY_SCENARIO_SEATS_MAX = SEAT_MAX;
export const ARMY_SCENARIO_TEAM_MIN = 1;
export const ARMY_SCENARIO_TEAM_MAX = ARMY_TEAM_MAX;

/** Flat-land terrain the rules admit buildings on: 0 is the DAT's grass. */
const LAND_TERRAIN = 0;

/** The opening nodes every start gets, as offsets from its town centre:
 * forage, wood, gold and stone for the first villagers, mirroring what a
 * real start offers. Fixed offsets, clear of the centre, the three
 * villagers and the scout. */
const START_NODES: { resource: ResourceKind; dx: number; dy: number }[] = [
  { resource: 'food', dx: -6.5, dy: -2.5 },
  { resource: 'food', dx: -6.5, dy: 2.5 },
  { resource: 'food', dx: -4.5, dy: 6.5 },
  { resource: 'wood', dx: 2.5, dy: -6.5 },
  { resource: 'wood', dx: 4.5, dy: -6.5 },
  { resource: 'wood', dx: 6.5, dy: -4.5 },
  { resource: 'gold', dx: 6.5, dy: 5.5 },
  { resource: 'gold', dx: 7.5, dy: 6.5 },
  { resource: 'stone', dx: -3.5, dy: -7.5 },
  { resource: 'stone', dx: -5.5, dy: -6.5 },
];

const tileCentre = (x: number, y: number): Point => ({ x: Math.floor(x) + 0.5, y: Math.floor(y) + 0.5 });

/**
 * One legal start per seat, spread evenly on a ring with the map's centre
 * between them: deterministic and seed-independent, and at least 45 tiles
 * apart so no start sits inside another's opening line of sight.
 */
function startsFor(count: number): Point[] {
  const middle = MAP_TILES / 2;
  const radius = middle - 18;
  return Array.from({ length: count }, (_, index) => {
    const angle = -Math.PI / 2 + (index * 2 * Math.PI) / count;
    return { x: middle + radius * Math.cos(angle), y: middle + radius * Math.sin(angle) };
  });
}

/**
 * Create an opt-in army match (#374): one command seat per roster army,
 * each dealt a town centre, three villagers, a scout and opening resources
 * under its civilisation's existing rules. Fail-closed: any malformed seat
 * data throws before a state exists. Deterministic: the same seed and seat
 * list deal the same board, so the match starts identically twice.
 */
export function createArmyGame(
  seed = 42,
  rules: GameRules = FALLBACK_RULES,
  seats: readonly ArmySeatSetup[],
  options: ArmyScenarioOptions = {},
): GameState {
  const { populationLimit } = options;
  if (options.mode === 'regicide') throw new Error(ARMY_DISABLED_SETTINGS.regicide);
  if (options.mode !== undefined && options.mode !== 'random-map') throw new Error('invalid army game mode');
  if (options.wonderVictory !== undefined && options.wonderVictory !== false) throw new Error(ARMY_DISABLED_SETTINGS.wonderVictory);
  if (!validPopulationLimit(populationLimit)) throw new Error(`invalid population limit ${populationLimit}`);
  if (!Array.isArray(seats) || seats.length < ARMY_SCENARIO_SEATS_MIN || seats.length > ARMY_SCENARIO_SEATS_MAX) {
    throw new Error(`an army match occupies ${ARMY_SCENARIO_SEATS_MIN}..${ARMY_SCENARIO_SEATS_MAX} seats`);
  }
  if (Array.from(seats).some(seat => typeof seat !== 'object' || seat === null)) {
    throw new Error('every army seat must be an object');
  }
  const ordered = [...seats].sort((a, b) => a.id - b.id);
  for (const [index, seat] of ordered.entries()) {
    // Seat ids run 1..5: 0 is gaia and never a command seat.
    if (!isSeat(seat.id)) {
      throw new Error(`seat ${index} has an invalid army id; 0 is gaia and never a command seat`);
    }
    if (index > 0 && seat.id === ordered[index - 1].id) throw new Error(`army id ${seat.id} is already taken`);
    if (!Number.isInteger(seat.team) || seat.team < ARMY_SCENARIO_TEAM_MIN || seat.team > ARMY_SCENARIO_TEAM_MAX) {
      throw new Error(`army ${seat.id} has an invalid team`);
    }
    if (!civilizationRules(rules, seat.civ)) {
      throw new Error(`civilisation ${seat.civ} is not loaded for army ${seat.id}`);
    }
  }
  if (new Set(ordered.map(seat => seat.team)).size < 2) {
    throw new Error('an army match needs at least two teams across its seats');
  }
  for (const node of new Set(START_NODES.map(slot => NODE_OF_RESOURCE[slot.resource]) as NodeKind[])) {
    if (!rules.nodes[node]) throw new Error(`rules carry no ${node} node for the army scenario`);
  }

  const mapName = options.map;
  if (mapName !== undefined && mapName !== 'arabia' && mapName !== 'black-forest' && mapName !== 'senlac' && mapName !== 'windsor') {
    throw new Error(`army matches are not dealt on ${mapName} boards yet`);
  }
  if (options.mapgenVersion !== undefined && options.mapgenVersion !== 4 && options.mapgenVersion !== 5) {
    throw new Error(`unsupported army mapgenVersion ${String(options.mapgenVersion)}`);
  }
  const descriptor = mapName ? MAPS[mapName] : undefined;
  const width = descriptor?.baked?.width ?? (mapName ? ARMY_MAP_TILES : MAP_TILES);
  const height = descriptor?.baked?.height ?? (mapName ? ARMY_MAP_TILES : MAP_TILES);
  const size = width * height;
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
    // New generated matches use v17 settling. Keep the flat control reproducible.
    movingSeparationVersion: mapName ? 2 : 1,
    boardingSeparationVersion: 1,
    meleeSpacingVersion: 1,
    orderQueueVersion: 1,
    buildingPrereqVersion: 1,
    controlFeelVersion: 1,
    // v21: mining, foraging and wood-chopping villagers keep the solid stand-off
    // and prioritize the inner working rim before outer overflow (#413, #381, #427).
    solidResourceVersion: 3,
    gridSpawnVersion: 1,
    ...(populationLimit !== undefined ? { populationLimit } : {}),
    // The validated roster's seat and team split, as neutral data.
    armies: { seats: ordered.map(seat => ({ id: seat.id, team: seat.team })) },
    rules,
    seed: seedFrom(seed || 1),
    matchSeed: seedFrom(seed || 1),
    tick: 0, nextId: 1, width, height,
    entities: [], projectiles: [],
    // A generated board is dealt below, after the seats' own openings exist;
    // createGame generates the same way, from the same empty arrays.
    terrain: mapName ? [] : new Array(size).fill(LAND_TERRAIN),
    elevation: mapName ? [] : new Array(size).fill(0),
    players: seatRecords(ordered.map(seat => seat.id), seat => {
      const setup = ordered.find(candidate => candidate.id === seat)!;
      return {
        id: seat,
        civilization: setup.civ,
        ...civilizationRules(rules, setup.civ)!.startingResources,
        age: 0, researched: [], population: 0, populationCap: 0,
      };
    }),
    visibility: undefined as never,
  };
  state.visibility = createVisibility(state);

  // The real board's starts (#374): allies share one arc of the ring, the
  // opposing team the arc opposite, rotated per seed. The flat prototype
  // board keeps its fixed ring. The start stream is derived from the match
  // seed, so the board's own draws never depend on how many starts cost.
  const starts = descriptor?.baked
    ? surveyedArmyStarts({ seed: seedFrom((seed || 1) ^ 0x5eed5) }, descriptor, ordered.map(seat => seat.team))
    : mapName
    ? armyStarts({ seed: seedFrom((seed || 1) ^ 0x5eed5) }, width, height, ordered.map(seat => seat.team))
    : startsFor(ordered.length);
  ordered.forEach((seat, index) => {
    const start = starts[index];
    const seatRules = rulesForPlayer(state, seat.id);
    // Legal starts, or no match: the same placement rule the build command
    // enforces, checked against the board as dealt so far.
    const legal = placementLegal(state, 'town-center', start, 'x', seat.id);
    if (!legal.ok) throw new Error(`army ${seat.id} has no legal start: ${legal.reason}`);
    addStartingEntity(state, 'town-center', seat.id, start, seatRules.buildings['town-center']);
    for (const dy of [-1, 0, 1]) {
      addStartingEntity(state, 'villager', seat.id, tileCentre(start.x + 2.8, start.y + dy), seatRules.units.villager);
    }
    // `create_object SCOUT`, one per seat: without something to ride out and
    // look, there is nothing known to gather from and the game never starts.
    const requestedScout = seatRules.civilization.startingScout;
    const scoutKind = requestedScout && isUnit(requestedScout) && Object.hasOwn(seatRules.units, requestedScout)
      ? requestedScout : 'scout-cavalry';
    addStartingEntity(state, scoutKind, seat.id, tileCentre(start.x + 8, start.y), seatRules.units[scoutKind]);
  });
  // Surveyed landmarks (e.g. Windsor Castle, Copper Horse) are Gaia points in
  // the baked descriptor; place them before trees and resources so nothing
  // grows through them.
  for (const landmark of descriptor?.baked?.landmarks ?? []) {
    addGaiaLandmark(state, landmark.kind, landmark.x, landmark.y);
  }
  if (mapName) {
    // Keep the marker the view needs to reconstruct the dressing stream.
    if (mapName === 'arabia') state.mapgenVersion = 5;
    else if (mapName === 'black-forest') state.mapgenVersion = options.mapgenVersion ?? 5;
    const dealt = generateArmyMap({
      rng: state, width: state.width, height: state.height,
      mapgenVersion: state.mapgenVersion,
      openingGrid: terrain => buildNavGrid({ ...state, terrain }),
      nodes: rules.nodes,
      free: at => armyFreeSpot(state, at),
      place: (kind, at) => {
        if (kind === 'sheep' || kind === 'deer' || kind === 'boar') addGaiaAnimal(state, kind, at);
        else addNode(state, kind as NodeKind, at);
      },
    }, MAPS[mapName], starts);
    // Nav caches terrain by array identity. Keep the grid used for opening
    // placement separate from the final, footprint-corrected dressing.
    state.terrain = dealt.biome ? dealt.terrain.slice() : dealt.terrain;
    state.elevation = dealt.elevation;
    state.landIds = dealt.landIds;
    for (const home of state.entities) {
      if (home.kind === 'resource') continue;
      // Quicksand admits villagers but not TCs or deer. Restore the biome's
      // base only where a blend would invalidate a spawn, without re-rolling
      // the biome or moving any objects.
      if (dealt.biome) {
        const profile = rulesForPlayer(state, home.owner);
        const row = restrictionOf(profile, home);
        const half = isBuilding(home.kind) ? halfExtent(home) : { x: 0.5, y: 0.5 };
        const at = home.position;
        for (let y = Math.floor(at.y - half.y); y < at.y + half.y; y++) {
          for (let x = Math.floor(at.x - half.x); x < at.x + half.x; x++) {
            const tile = y * width + x;
            if (state.terrain[tile] === 46 && !groundAllows(profile, row, 46)) state.terrain[tile] = dealt.biome.base;
          }
        }
      }
      if (home.kind === 'town-center' && home.owner !== 0) {
        levelStartingFootprint(state, home.position, buildingFootprint(state, home.kind, 'x', home.owner));
      }
    }
  } else {
    for (const start of starts) {
      for (const slot of START_NODES) {
        addNode(state, NODE_OF_RESOURCE[slot.resource], tileCentre(start.x + slot.dx, start.y + slot.dy));
      }
    }
  }

  activateAutomaticTechnologies(state);
  recalculatePopulation(state);
  updateVisibility(state);
  assertSeatInvariant(state);
  return state;
}

/** The generator's `free` probe on a dealt army board (#374): the same edge,
 * footprint and unit-distance policy as game.ts's private `freeSpot`, which
 * is not exported. The board is still being dealt here, so like createGame
 * the generator runs before any terrain exists and the ground itself is not
 * consulted. */
function armyFreeSpot(state: GameState, at: Point): boolean {
  if (at.x - 0.5 < 0 || at.x + 0.5 > state.width || at.y - 0.5 < 0 || at.y + 0.5 > state.height) {
    return false;
  }
  for (const entity of state.entities) {
    if (entity.dead) continue;
    if (isUnit(entity.kind)) {
      if (distance(at, entity.position) < 0.5 + entity.radius) return false;
    } else if (isBuilding(entity.kind) || entity.kind === 'resource') {
      if (Math.abs(at.x - entity.position.x) < 0.5 + halfExtent(entity).x
        && Math.abs(at.y - entity.position.y) < 0.5 + halfExtent(entity).y) return false;
    }
  }
  return true;
}

/**
 * Gaia's opening animals. game.ts's private `addAnimal` is not exported, and
 * the occupied-seat constructor refuses owner 0 — so the record it deals is
 * built here directly: animals stay gaia, huntable and food-carrying, the
 * same shape the two-player board's own generator places.
 */
function addGaiaAnimal(state: GameState, kind: AnimalKind, at: Point): void {
  const rules = state.rules.units[kind];
  state.entities.push({
    id: state.nextId++, kind, owner: 0, position: { ...at }, hp: rules.hp, maxHp: rules.hp,
    radius: rules.radius, activity: 'idle', order: { kind: 'idle' },
    resourceKind: 'food', amount: rules.foodAmount ?? 0,
  });
}

function addGaiaLandmark(state: GameState, kind: EntityKind, x: number, y: number): void {
  if (isBuilding(kind)) {
    const spec = state.rules.buildings[kind];
    state.entities.push({
      id: state.nextId++, kind, owner: 0, position: { x, y }, hp: spec.hp, maxHp: spec.hp,
      radius: spec.radius, activity: 'idle', order: { kind: 'idle' },
    });
  } else if (isUnit(kind)) {
    const spec = state.rules.units[kind];
    state.entities.push({
      id: state.nextId++, kind, owner: 0, position: tileCentre(x, y), hp: spec.hp, maxHp: spec.hp,
      radius: spec.radius, activity: 'idle', order: { kind: 'idle' },
    });
  }
}
