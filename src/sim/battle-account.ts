/**
 * Structured historical battle-account -> playable co-op scenario compiler.
 *
 * Bridges the North Star ("generated historical co-op campaigns from battle
 * accounts and real geography") onto the authoritative `createArmyGame` engine.
 * Purely additive: zero edits to existing sim files or replay checksums.
 */
import { createArmyGame, type ArmySeatSetup } from './army-scenario';
import { isSeat, playerFor, SEAT_MAX } from './army-teams';
import { civilizationRules, rulesForPlayer } from './civilizations';
import { FALLBACK_RULES, isAnimal, isUnit, type GameRules } from './data';
import { addStartingEntity, recalculatePopulation } from './game';
import { isOpenWater, MAPS, TERRAIN_BEACH } from './mapgen';
import { buildNavGrid, distance } from './nav';
import { updateVisibility } from './visibility';
import type { GameState, PlayerId, Point, UnitKind } from './types';

export interface BattleUnitGroup {
  kind: UnitKind;
  count: number;
}

export interface BattleResourceDelta {
  food?: number;
  wood?: number;
  gold?: number;
  stone?: number;
}

export interface BattleSeatSpec {
  id: PlayerId;
  civ: string;
  startingAge?: 0 | 1 | 2 | 3;
  resourceDelta?: BattleResourceDelta;
  startingUnits?: readonly BattleUnitGroup[];
}

export interface BattleSideSpec {
  team: 1 | 2;
  name: string;
  seats: readonly BattleSeatSpec[];
}

export type BattleObjectiveType = 'conquest' | 'control-zone' | 'survive-ticks' | 'preserve-allied-tcs';

export interface BattleObjectiveSpec {
  id: string;
  kind: 'primary' | 'bonus';
  type: BattleObjectiveType;
  title: string;
  description: string;
  zone?: { x: number; y: number; radius: number; minAlliedMilitary: number };
  targetTicks?: number;
}

export interface BattleAccountSpec {
  id: string;
  title: string;
  year: number;
  summary: string;
  map: string;
  defaultSeed: number;
  sides: readonly BattleSideSpec[];
  objectives: readonly BattleObjectiveSpec[];
  briefingBeats: readonly string[];
}

export type BattleAccountValidation =
  | { ok: true; spec: BattleAccountSpec }
  | { ok: false; errors: string[] };

export interface CompileBattleAccountOptions {
  seed?: number;
  rules?: GameRules;
  /** Optional map override (defaults to `spec.map`). */
  mapOverride?: string;
  /** Allow mapping account civ keys onto `rules.civilization.key` when running open-content rules. */
  fallbackCiv?: boolean;
  populationLimit?: number;
}

const MAX_SEED = 0xffffffff;
const MIN_RESOURCE_DELTA = -500;
const MAX_RESOURCE_DELTA = 2000;
const MAX_UNIT_GROUP_COUNT = 12;
const MAX_TOTAL_UNITS_PER_SEAT = 20;
const VALID_OBJECTIVE_TYPES = new Set<BattleObjectiveType>([
  'conquest', 'control-zone', 'survive-ticks', 'preserve-allied-tcs',
]);

/** Whether `kind` exists in `seatRules.units` and is not excluded by the civ's tech tree. */
function unitAvailableForSeat(seatRules: GameRules, kind: UnitKind): boolean {
  if (!Object.hasOwn(seatRules.units, kind)) return false;
  const spec = seatRules.units[kind];
  const datId = spec.treeUnitId ?? spec.datId;
  return datId === undefined || !seatRules.civilization.unavailable.units.includes(datId);
}

/**
 * Resolve a scenario starting unit to a civ-legal unit kind for `seatId` (#433).
 * Never returns a civ-unavailable unit: when `fallbackCiv` is true, Barracks
 * button-1 lines (`militia` <-> Inca `dat-unit-2550` Champi Scout) map cleanly
 * onto the civ's legal Dark-Age Barracks button-1 line; otherwise fails closed.
 */
function resolveStartingUnitKind(
  seatRules: GameRules,
  seatId: PlayerId,
  requested: UnitKind,
  fallbackCiv: boolean,
): UnitKind {
  if (unitAvailableForSeat(seatRules, requested)) return requested;
  if (fallbackCiv) {
    const requestedSpec = Object.hasOwn(seatRules.units, requested) ? seatRules.units[requested] : undefined;
    const isBarracksLine = requested === 'militia' || requested === 'dat-unit-2550'
      || (requestedSpec?.trainedAt === 'barracks' && requestedSpec.trainButton === 1);
    if (isBarracksLine) {
      const scout = seatRules.civilization.startingScout;
      if (scout && unitAvailableForSeat(seatRules, scout)
        && seatRules.units[scout].trainedAt === 'barracks'
        && seatRules.units[scout].trainButton === 1) {
        return scout;
      }
      if (unitAvailableForSeat(seatRules, 'militia')) return 'militia';
      for (const [kind, spec] of Object.entries(seatRules.units) as [UnitKind, GameRules['units'][UnitKind]][]) {
        if (spec.trainedAt === 'barracks' && spec.trainButton === 1 && (spec.age ?? 0) === 0
          && unitAvailableForSeat(seatRules, kind)) {
          return kind;
        }
      }
    }
  }
  throw new Error(`seat ${seatId} starting unit "${requested}" is unavailable for civ "${seatRules.civilization.key}"`);
}

/**
 * Fail-closed validator for structured battle accounts (including untrusted
 * JSON or LLM-generated specs). Never throws on malformed input.
 */
export function validateBattleAccount(raw: unknown, rules?: GameRules): BattleAccountValidation {
  const errors: string[] = [];
  if (!raw || typeof raw !== 'object') return { ok: false, errors: ['battle account must be an object'] };
  const s = raw as Partial<BattleAccountSpec>;

  if (typeof s.id !== 'string' || !s.id.trim()) errors.push('id must be a non-empty string');
  if (typeof s.title !== 'string' || !s.title.trim()) errors.push('title must be a non-empty string');
  if (typeof s.summary !== 'string' || !s.summary.trim()) errors.push('summary must be a non-empty string');
  if (typeof s.year !== 'number' || !Number.isInteger(s.year)) errors.push('year must be an integer');
  if (typeof s.defaultSeed !== 'number' || !Number.isInteger(s.defaultSeed) || s.defaultSeed < 1 || s.defaultSeed > MAX_SEED) {
    errors.push(`defaultSeed must be an integer in 1..${MAX_SEED}`);
  }
  if (typeof s.map !== 'string' || !Object.hasOwn(MAPS, s.map)) {
    errors.push(`unknown map "${String(s.map)}"`);
  }

  if (!Array.isArray(s.sides) || s.sides.length !== 2) {
    errors.push('sides must contain exactly 2 teams');
  } else {
    const seenTeams = new Set<number>();
    const seenSeats = new Set<number>();
    let totalSeats = 0;
    for (const [sideIdx, side] of s.sides.entries()) {
      if (!side || typeof side !== 'object') { errors.push(`side ${sideIdx} must be an object`); continue; }
      if (side.team !== 1 && side.team !== 2) errors.push(`side ${sideIdx} team must be 1 or 2`);
      else if (seenTeams.has(side.team)) errors.push(`duplicate team ${side.team}`);
      else seenTeams.add(side.team);
      if (typeof side.name !== 'string' || !side.name.trim()) errors.push(`side ${sideIdx} name must be non-empty`);
      if (!Array.isArray(side.seats) || side.seats.length < 1) {
        errors.push(`side ${sideIdx} must have at least 1 seat`);
        continue;
      }
      for (const seat of side.seats) {
        totalSeats++;
        if (!seat || typeof seat !== 'object') { errors.push('seat must be an object'); continue; }
        if (!isSeat(seat.id)) errors.push(`invalid seat id ${String(seat.id)}`);
        else if (seenSeats.has(seat.id)) errors.push(`duplicate seat id ${seat.id}`);
        else seenSeats.add(seat.id);

        const seatRules = rules && typeof seat.civ === 'string' && seat.civ.trim()
          ? civilizationRules(rules, seat.civ)
          : undefined;
        if (typeof seat.civ !== 'string' || !seat.civ.trim()) {
          errors.push(`seat ${seat.id} civ must be a non-empty string`);
        } else if (rules && !seatRules) {
          errors.push(`seat ${seat.id} civ "${seat.civ}" is not loaded in rules`);
        }
        if (seat.startingAge !== undefined && (!Number.isInteger(seat.startingAge) || seat.startingAge < 0 || seat.startingAge > 3)) {
          errors.push(`seat ${seat.id} startingAge must be 0..3`);
        }
        if (seat.resourceDelta !== undefined) {
          if (!seat.resourceDelta || typeof seat.resourceDelta !== 'object') {
            errors.push(`seat ${seat.id} resourceDelta must be an object`);
          } else {
            for (const key of ['food', 'wood', 'gold', 'stone'] as const) {
              const v = seat.resourceDelta[key];
              if (v !== undefined && (!Number.isInteger(v) || v < MIN_RESOURCE_DELTA || v > MAX_RESOURCE_DELTA)) {
                errors.push(`seat ${seat.id} resourceDelta.${key} must be an integer in ${MIN_RESOURCE_DELTA}..${MAX_RESOURCE_DELTA}`);
              }
            }
          }
        }
        if (seat.startingUnits !== undefined) {
          if (!Array.isArray(seat.startingUnits)) {
            errors.push(`seat ${seat.id} startingUnits must be an array`);
          } else {
            let unitTotal = 0;
            for (const group of seat.startingUnits) {
              if (!group || typeof group !== 'object') { errors.push(`seat ${seat.id} unit group must be an object`); continue; }
              if (typeof group.kind !== 'string' || !isUnit(group.kind) || isAnimal(group.kind, seatRules ?? rules)) {
                errors.push(`seat ${seat.id} invalid starting unit kind "${String(group.kind)}"`);
              } else if (rules) {
                const lookupRules = seatRules ?? rules;
                if (!Object.hasOwn(lookupRules.units, group.kind)) {
                  errors.push(`seat ${seat.id} unit kind "${group.kind}" not present in rules`);
                } else if (seatRules && !unitAvailableForSeat(seatRules, group.kind)) {
                  errors.push(`seat ${seat.id} unit kind "${group.kind}" is unavailable for civ "${seat.civ}"`);
                }
              }
              if (!Number.isInteger(group.count) || group.count < 1 || group.count > MAX_UNIT_GROUP_COUNT) {
                errors.push(`seat ${seat.id} unit group count must be 1..${MAX_UNIT_GROUP_COUNT}`);
              } else {
                unitTotal += group.count;
              }
            }
            if (unitTotal > MAX_TOTAL_UNITS_PER_SEAT) {
              errors.push(`seat ${seat.id} startingUnits total ${unitTotal} exceeds ${MAX_TOTAL_UNITS_PER_SEAT}`);
            }
          }
        }
      }
    }
    if (totalSeats < 2 || totalSeats > SEAT_MAX) {
      errors.push(`total seats must be in 2..${SEAT_MAX} (got ${totalSeats})`);
    }
  }

  if (!Array.isArray(s.objectives) || s.objectives.length < 1) {
    errors.push('objectives must contain at least one objective');
  } else {
    let hasPrimary = false;
    const seenObj = new Set<string>();
    for (const obj of s.objectives) {
      if (!obj || typeof obj !== 'object') { errors.push('objective must be an object'); continue; }
      if (typeof obj.id !== 'string' || !obj.id.trim()) errors.push('objective id must be non-empty');
      else if (seenObj.has(obj.id)) errors.push(`duplicate objective id "${obj.id}"`);
      else seenObj.add(obj.id);
      if (obj.kind !== 'primary' && obj.kind !== 'bonus') errors.push(`objective "${obj.id}" kind must be primary or bonus`);
      if (obj.kind === 'primary') hasPrimary = true;
      if (!VALID_OBJECTIVE_TYPES.has(obj.type)) errors.push(`objective "${obj.id}" invalid type "${String(obj.type)}"`);
      if (typeof obj.title !== 'string' || !obj.title.trim()) errors.push(`objective "${obj.id}" title must be non-empty`);
      if (typeof obj.description !== 'string' || !obj.description.trim()) errors.push(`objective "${obj.id}" description must be non-empty`);
      if (obj.type === 'control-zone') {
        const z = obj.zone;
        if (!z || typeof z.x !== 'number' || typeof z.y !== 'number'
          || typeof z.radius !== 'number' || z.radius <= 0
          || !Number.isInteger(z.minAlliedMilitary) || z.minAlliedMilitary < 1) {
          errors.push(`objective "${obj.id}" control-zone requires valid zone {x, y, radius > 0, minAlliedMilitary >= 1}`);
        }
      }
      if (obj.type === 'survive-ticks') {
        if (!Number.isInteger(obj.targetTicks) || (obj.targetTicks ?? 0) < 1) {
          errors.push(`objective "${obj.id}" survive-ticks requires positive integer targetTicks`);
        }
      }
    }
    if (!hasPrimary) errors.push('objectives must include at least one primary objective');
  }

  if (!Array.isArray(s.briefingBeats) || s.briefingBeats.length < 1
    || s.briefingBeats.some(b => typeof b !== 'string' || !b.trim())) {
    errors.push('briefingBeats must be a non-empty array of non-empty strings');
  }

  return errors.length ? { ok: false, errors } : { ok: true, spec: s as BattleAccountSpec };
}

/** Deterministic spiral search for a walkable, collision-free spawn tile around a TC. */
function findFreeGuardTile(state: GameState, blocked: Uint8Array, origin: Point, occupied: Point[]): Point {
  const cx = Math.floor(origin.x);
  const cy = Math.floor(origin.y);
  for (let radius = 3; radius <= 14; radius++) {
    for (let dy = -radius; dy <= radius; dy++) {
      for (let dx = -radius; dx <= radius; dx++) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== radius) continue;
        const tx = cx + dx;
        const ty = cy + dy;
        if (tx < 1 || ty < 1 || tx >= state.width - 1 || ty >= state.height - 1) continue;
        const tile = ty * state.width + tx;
        if (blocked[tile]) continue;
        const terrainId = state.terrain[tile];
        if (terrainId === TERRAIN_BEACH || isOpenWater(terrainId)) continue;
        const pos = { x: tx + 0.5, y: ty + 0.5 };
        if (occupied.some(p => distance(p, pos) < 0.9)) continue;
        if (state.entities.some(e => !e.dead && distance(e.position, pos) < (e.radius || 0.5) + 0.45)) continue;
        return pos;
      }
    }
  }
  throw new Error(`no free walkable guard tile near (${origin.x}, ${origin.y})`);
}

/**
 * Compile a validated historical `BattleAccountSpec` into a playable `GameState`
 * via `createArmyGame`, placing starting unit groups deterministically on
 * walkable collision-free tiles and updating population & visibility cleanly.
 */
export function compileBattleAccountToGame(
  rawSpec: BattleAccountSpec,
  options: CompileBattleAccountOptions = {},
): { state: GameState; spec: BattleAccountSpec; placedUnitsBySeat: Record<number, number> } {
  const rules = options.rules ?? FALLBACK_RULES;
  const check = validateBattleAccount(rawSpec, options.fallbackCiv ? undefined : rules);
  if (!check.ok) {
    throw new Error(`invalid battle account: ${check.errors.join('; ')}`);
  }
  const spec = check.spec;
  const seed = options.seed ?? spec.defaultSeed;
  const map = options.mapOverride ?? spec.map;

  const flatSeats: { team: 1 | 2; seat: BattleSeatSpec }[] = [];
  for (const side of spec.sides) {
    for (const seat of side.seats) flatSeats.push({ team: side.team, seat });
  }
  flatSeats.sort((a, b) => a.seat.id - b.seat.id);

  const armySeats: ArmySeatSetup[] = flatSeats.map(({ team, seat }) => ({
    id: seat.id,
    team,
    civ: options.fallbackCiv && !civilizationRules(rules, seat.civ) ? rules.civilization.key : seat.civ,
  }));

  const state = createArmyGame(seed, rules, armySeats, {
    map,
    populationLimit: options.populationLimit,
  });

  const grid = buildNavGrid(state);
  const placedUnitsBySeat: Record<number, number> = {};
  const newlyPlaced: Point[] = [];

  for (const { seat } of flatSeats) {
    const player = playerFor(state, seat.id);
    if (seat.startingAge !== undefined) player.age = seat.startingAge;
    if (seat.resourceDelta) {
      if (seat.resourceDelta.food) player.food = Math.max(0, player.food + seat.resourceDelta.food);
      if (seat.resourceDelta.wood) player.wood = Math.max(0, player.wood + seat.resourceDelta.wood);
      if (seat.resourceDelta.gold) player.gold = Math.max(0, player.gold + seat.resourceDelta.gold);
      if (seat.resourceDelta.stone) player.stone = Math.max(0, player.stone + seat.resourceDelta.stone);
    }
    let placedCount = 0;
    const tc = state.entities.find(e => e.owner === seat.id && e.kind === 'town-center' && !e.dead);
    if (tc && seat.startingUnits?.length) {
      const seatRules = rulesForPlayer(state, seat.id);
      for (const group of seat.startingUnits) {
        const resolvedKind = resolveStartingUnitKind(seatRules, seat.id, group.kind, Boolean(options.fallbackCiv));
        const unitSpec = seatRules.units[resolvedKind];
        for (let i = 0; i < group.count; i++) {
          const pos = findFreeGuardTile(state, grid.blocked, tc.position, newlyPlaced);
          addStartingEntity(state, resolvedKind, seat.id, pos, unitSpec);
          newlyPlaced.push(pos);
          placedCount++;
        }
      }
    }
    placedUnitsBySeat[seat.id] = placedCount;
  }

  recalculatePopulation(state);
  updateVisibility(state);
  return { state, spec, placedUnitsBySeat };
}

export const HASTINGS_1066_ACCOUNT: BattleAccountSpec = {
  id: 'hastings-1066',
  title: 'Battle of Hastings — Senlac Hill (1066)',
  year: 1066,
  summary: 'Two allied English commanders anchor the Senlac ridge against Duke William’s Norman host.',
  map: 'senlac',
  defaultSeed: 1066,
  sides: [
    {
      team: 1,
      name: 'English Shieldwall',
      seats: [
        {
          id: 1, civ: 'britons', startingAge: 1,
          resourceDelta: { wood: 100, food: 50 },
          startingUnits: [{ kind: 'spearman', count: 3 }, { kind: 'militia', count: 2 }],
        },
        {
          id: 2, civ: 'britons', startingAge: 1,
          resourceDelta: { wood: 100, food: 50 },
          startingUnits: [{ kind: 'archer', count: 3 }, { kind: 'militia', count: 2 }],
        },
      ],
    },
    {
      team: 2,
      name: 'Norman Host',
      seats: [
        {
          id: 3, civ: 'britons', startingAge: 1,
          resourceDelta: { food: 200, wood: 150, gold: 150 },
          startingUnits: [{ kind: 'scout-cavalry', count: 3 }, { kind: 'archer', count: 4 }],
        },
      ],
    },
  ],
  objectives: [
    {
      id: 'defeat-normans', kind: 'primary', type: 'conquest',
      title: 'Break the Norman Host',
      description: 'Defeat the Norman forces to hold England.',
    },
    {
      id: 'hold-senlac-crest', kind: 'bonus', type: 'control-zone',
      title: 'Hold the Senlac Crest',
      description: 'Control the central ridge with at least 4 allied military units.',
      zone: { x: 60, y: 60, radius: 14, minAlliedMilitary: 4 },
    },
    {
      id: 'withstand-opening-charge', kind: 'bonus', type: 'survive-ticks',
      title: 'Withstand the Opening Assault',
      description: 'Survive the first 3 minutes (3,600 ticks) of Norman pressure.',
      targetTicks: 3600,
    },
  ],
  briefingBeats: [
    '14 October 1066: Harold Godwinson deploys the fyrd along the ridge at Senlac Hill.',
    'Surveyed 10 m Environment Agency LIDAR captures the slope and surrounding Sussex woods.',
    'Coordinate flank timber and archers while spearmen anchor the crest against cavalry.',
    'Break the Norman forward camps before their siege and heavy infantry arrive.',
  ],
};

export const WINDSOR_1216_ACCOUNT: BattleAccountSpec = {
  id: 'windsor-1216',
  title: 'Siege of Windsor (1216)',
  year: 1216,
  summary: 'Two allied Royalist commanders relieve Windsor Castle across the Long Walk and Thames estate.',
  map: 'windsor',
  defaultSeed: 1216,
  sides: [
    {
      team: 1,
      name: 'Royal Relief Force',
      seats: [
        {
          id: 1, civ: 'britons', startingAge: 1,
          resourceDelta: { food: 100, wood: 100 },
          startingUnits: [{ kind: 'archer', count: 3 }, { kind: 'militia', count: 2 }],
        },
        {
          id: 2, civ: 'incas', startingAge: 1,
          resourceDelta: { food: 100, wood: 100 },
          startingUnits: [{ kind: 'spearman', count: 3 }, { kind: 'dat-unit-2550', count: 2 }],
        },
      ],
    },
    {
      team: 2,
      name: 'Baronial Siege Host',
      seats: [
        {
          id: 3, civ: 'britons', startingAge: 1,
          resourceDelta: { food: 150, wood: 150, gold: 100 },
          startingUnits: [{ kind: 'militia', count: 3 }, { kind: 'archer', count: 2 }],
        },
        {
          id: 4, civ: 'britons', startingAge: 1,
          resourceDelta: { food: 150, wood: 150, gold: 100 },
          startingUnits: [{ kind: 'spearman', count: 3 }, { kind: 'archer', count: 2 }],
        },
      ],
    },
  ],
  objectives: [
    {
      id: 'lift-windsor-siege', kind: 'primary', type: 'conquest',
      title: 'Lift the Siege of Windsor',
      description: 'Defeat both baronial commanders across the Windsor estate.',
    },
    {
      id: 'secure-castle-grounds', kind: 'bonus', type: 'control-zone',
      title: 'Secure Windsor Castle Grounds',
      description: 'Control the meadows beside Windsor Castle with at least 4 allied military units.',
      zone: { x: 158.543, y: 183.007, radius: 18, minAlliedMilitary: 4 },
    },
    {
      id: 'preserve-allied-bases', kind: 'bonus', type: 'preserve-allied-tcs',
      title: 'Preserve Allied Town Centers',
      description: 'Keep both allied Town Centers standing through the siege.',
    },
  ],
  briefingBeats: [
    'Summer 1216: Rebel barons invest Windsor Castle during the First Barons’ War.',
    'The 392×392 surveyed board reproduces the Thames riverbanks, Long Walk, and Windsor Castle.',
    'Use the Long Walk corridor to reinforce your ally rapidly between flanks.',
    'Scout the riverbanks carefully—open water divides the northern shore.',
  ],
};

export const WINDSOR_1216_GRAND_SIEGE_ACCOUNT: BattleAccountSpec = {
  id: 'windsor-1216-grand-siege',
  title: 'Grand Siege of Windsor (1216, 2v3)',
  year: 1216,
  summary: 'Two allied Royalist commanders hold the Windsor estate against three converging Baronial & French siege hosts.',
  map: 'windsor',
  defaultSeed: 1217,
  sides: [
    {
      team: 1,
      name: 'Royal Relief Coalition',
      seats: [
        {
          id: 1, civ: 'britons', startingAge: 1,
          resourceDelta: { food: 150, wood: 150, gold: 100 },
          startingUnits: [{ kind: 'archer', count: 4 }, { kind: 'spearman', count: 2 }],
        },
        {
          id: 2, civ: 'incas', startingAge: 1,
          resourceDelta: { food: 150, wood: 150, gold: 100 },
          startingUnits: [{ kind: 'spearman', count: 4 }, { kind: 'dat-unit-2550', count: 2 }],
        },
      ],
    },
    {
      team: 2,
      name: 'Baronial & French Siege Hosts',
      seats: [
        {
          id: 3, civ: 'britons', startingAge: 1,
          resourceDelta: { food: 100, wood: 100, gold: 50 },
          startingUnits: [{ kind: 'militia', count: 3 }, { kind: 'archer', count: 2 }],
        },
        {
          id: 4, civ: 'britons', startingAge: 1,
          resourceDelta: { food: 100, wood: 100, gold: 50 },
          startingUnits: [{ kind: 'spearman', count: 3 }, { kind: 'archer', count: 2 }],
        },
        {
          id: 5, civ: 'britons', startingAge: 1,
          resourceDelta: { food: 100, wood: 100, gold: 50 },
          startingUnits: [{ kind: 'scout-cavalry', count: 2 }, { kind: 'militia', count: 3 }],
        },
      ],
    },
  ],
  objectives: [
    {
      id: 'break-grand-siege', kind: 'primary', type: 'conquest',
      title: 'Break All Three Siege Hosts',
      description: 'Defeat all three besieging commanders across the 392×392 Windsor estate.',
    },
    {
      id: 'secure-castle-grounds', kind: 'bonus', type: 'control-zone',
      title: 'Hold Windsor Castle Grounds',
      description: 'Control the meadows around Windsor Castle with at least 4 allied military units.',
      zone: { x: 158.543, y: 183.007, radius: 18, minAlliedMilitary: 4 },
    },
    {
      id: 'preserve-allied-bases', kind: 'bonus', type: 'preserve-allied-tcs',
      title: 'Preserve Both Allied Town Centers',
      description: 'Keep both Royalist Town Centers standing throughout the siege.',
    },
  ],
  briefingBeats: [
    'Summer 1216: Three allied baronial and French columns converge on Windsor Castle.',
    'Full 5-seat (2v3) co-op battle on real 392×392 surveyed Thames & Long Walk geography.',
    'Coordinate allied defense, flares, and Market tribute across your two flanks.',
    'Eliminate the eastern siege camps before their combined economy overwhelms the garrison.',
  ],
};

export const ARABIA_COOP_3V2_ACCOUNT: BattleAccountSpec = {
  id: 'arabia-coop-3v2',
  title: 'Arabia Frontier (3v2 Co-Op)',
  year: 1216,
  summary: 'Two allied humans (Ysgramor + Artemis) with one allied AI commander face two enemy AI powers on open Arabia.',
  map: 'arabia',
  defaultSeed: 325,
  sides: [
    {
      team: 1,
      name: 'Allied Coalition',
      seats: [
        { id: 1, civ: 'britons', startingAge: 0 },
        { id: 2, civ: 'incas', startingAge: 0 },
        { id: 3, civ: 'britons', startingAge: 0 },
      ],
    },
    {
      team: 2,
      name: 'Rival Coalition',
      seats: [
        { id: 4, civ: 'britons', startingAge: 0 },
        { id: 5, civ: 'incas', startingAge: 0 },
      ],
    },
  ],
  objectives: [
    {
      id: 'defeat-rival-coalition', kind: 'primary', type: 'conquest',
      title: 'Defeat Both Enemy Powers',
      description: 'Coordinate with your human ally and allied AI commander to eliminate Seats 4 and 5.',
    },
    {
      id: 'preserve-allied-tcs', kind: 'bonus', type: 'preserve-allied-tcs',
      title: 'Preserve Allied Town Centers',
      description: 'Keep all three Team 1 Town Centers standing through the match.',
    },
  ],
  briefingBeats: [
    'Full 5-seat (3v2) Arabia skirmish playable solo or across two machines (Ysgramor Seat 1 + Artemis Seat 2).',
    'Team 1 unites two human commanders (Britons + Inca) with an allied AI partner on Seat 3.',
    'Use Enter / Shift+Enter for All & Team chat, allied flares, and F7 Market tribute to coordinate.',
    'Defeat both enemy AI powers on Team 2 (Seats 4 and 5) to claim shared team victory.',
  ],
};

export const BLACK_FOREST_COOP_2V3_ACCOUNT: BattleAccountSpec = {
  id: 'black-forest-coop-2v3',
  title: 'Black Forest (2v3 Standard Co-Op)',
  year: 1216,
  summary: 'Standard 5-player 200×200 Black Forest: Ysgramor (Britons) + Artemis (Inca) vs 3 enemy AI powers.',
  map: 'black-forest',
  defaultSeed: 523,
  sides: [
    {
      team: 1,
      name: 'Allied Coalition',
      seats: [
        { id: 1, civ: 'britons', startingAge: 0 },
        { id: 2, civ: 'incas', startingAge: 0 },
      ],
    },
    {
      team: 2,
      name: 'Forest Coalition',
      seats: [
        { id: 3, civ: 'britons', startingAge: 0 },
        { id: 4, civ: 'incas', startingAge: 0 },
        { id: 5, civ: 'britons', startingAge: 0 },
      ],
    },
  ],
  objectives: [
    {
      id: 'conquer-forest-coalition',
      kind: 'primary',
      type: 'conquest',
      title: 'Defeat All Three Enemy Powers',
      description: 'Wall the forest lanes, boom your economies, and defeat Seats 3, 4, and 5.',
    },
    {
      id: 'preserve-allied-tcs',
      kind: 'bonus',
      type: 'preserve-allied-tcs',
      title: 'Preserve Both Allied Town Centers',
      description: 'Keep both Ysgramor and Artemis Town Centers standing through victory.',
    },
  ],
  briefingBeats: [
    'Standard 5-player (200×200) generated Black Forest — Dark Age start, standard resources, clearing ponds & shore fish.',
    'Seat 1 (Ysgramor, Britons) and Seat 2 (Artemis, Inca) share an allied forest flank with full team vision.',
    'Three AI powers (Seats 3, 4, 5) hold the opposite forest clearings with coordinated Flank, Pocket, and Frontline roles.',
    'Use early scouts to claim and wall both forest chokepoints, coordinate flares/chat, and share F7 Market tribute.',
  ],
};

export const BLACK_FOREST_COOP_3V2_ACCOUNT: BattleAccountSpec = {
  id: 'black-forest-coop-3v2',
  title: 'Black Forest (3v2 Standard Co-Op)',
  year: 1216,
  summary: 'Standard 5-player 200×200 Black Forest: Ysgramor (Britons) + Artemis (Inca) + Allied AI vs 2 enemy AIs.',
  map: 'black-forest',
  defaultSeed: 524,
  sides: [
    {
      team: 1,
      name: 'Allied Coalition',
      seats: [
        { id: 1, civ: 'britons', startingAge: 0 },
        { id: 2, civ: 'incas', startingAge: 0 },
        { id: 3, civ: 'britons', startingAge: 0 },
      ],
    },
    {
      team: 2,
      name: 'Rival Coalition',
      seats: [
        { id: 4, civ: 'britons', startingAge: 0 },
        { id: 5, civ: 'incas', startingAge: 0 },
      ],
    },
  ],
  objectives: [
    {
      id: 'conquer-rival-coalition',
      kind: 'primary',
      type: 'conquest',
      title: 'Defeat Both Enemy Powers',
      description: 'Coordinate with your human ally and allied AI partner to eliminate Seats 4 and 5.',
    },
    {
      id: 'preserve-allied-tcs',
      kind: 'bonus',
      type: 'preserve-allied-tcs',
      title: 'Preserve Allied Town Centers',
      description: 'Keep all three Team 1 Town Centers standing through victory.',
    },
  ],
  briefingBeats: [
    'Standard 5-player (200×200) generated Black Forest — Dark Age start with an allied AI partner on Seat 3.',
    'Team 1 unites Ysgramor (Britons), Artemis (Inca), and Seat 3 AI against two opposing AI powers.',
    'Use Enter / Shift+Enter chat, allied flares, and Market tribute to break through both forest lanes.',
  ],
};
