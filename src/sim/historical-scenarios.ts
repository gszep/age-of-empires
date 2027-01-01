/**
 * Opt-in historical co-op campaign definitions, difficulty presets, and
 * deterministic objective evaluation on top of `createArmyGame`.
 *
 * Purely additive: never alters `createGame`, `createArmyGame` defaults, or
 * historical replay checksums. Pairs directly with surveyed historical maps
 * (`senlac`, `windsor`) once enabled in `createArmyGame`.
 */
import { createArmyGame, type ArmySeatSetup } from './army-scenario';
import { armySeat, occupiedSeats, playerFor } from './army-teams';
import { rulesForPlayer } from './civilizations';
import { FALLBACK_RULES, isAnimal, isUnit, type GameRules } from './data';
import { addStartingEntity, civHas, recalculatePopulation } from './game';
import { updateVisibility } from './visibility';
import type { GameState, PlayerId, Point, ReadonlyGameState, UnitKind } from './types';

export type HistoricalScenarioId = 'senlac-1066' | 'windsor-1216';
export type CampaignLayout = '2v1' | '2v2';
export type CampaignDifficulty = 'standard' | 'moderate' | 'hard';

export interface DifficultyModifier {
  id: CampaignDifficulty;
  label: string;
  /** Bounded bonus resources granted to each enemy seat at tick 0. */
  enemyResourceBonus: { food: number; wood: number; gold: number; stone: number };
  /** Extra starting Barracks guards spawned legally beside each enemy TC. */
  enemyStartingGuards: number;
}

export interface ScenarioObjectiveSpec {
  id: string;
  kind: 'primary' | 'bonus';
  title: string;
  description: string;
  /** Optional control-zone check for landmark/ridge objectives. */
  controlZone?: { center: Point; radius: number; minAlliedMilitary: number };
  /** Check that every allied seat still has a living Town Center. */
  keepAlliedTownCenters?: boolean;
}

export interface HistoricalScenarioSpec {
  id: HistoricalScenarioId;
  title: string;
  era: string;
  map: 'senlac' | 'windsor';
  defaultSeed: number;
  defaultLayout: CampaignLayout;
  supportedLayouts: readonly CampaignLayout[];
  summary: string;
  objectives: readonly ScenarioObjectiveSpec[];
}

export interface HistoricalScenarioOptions {
  seed?: number;
  rules?: GameRules;
  layout?: CampaignLayout;
  difficulty?: CampaignDifficulty;
  alliedCiv?: string;
  enemyCiv?: string;
  populationLimit?: number;
  /** Optional map override (defaults to the scenario's surveyed map). */
  map?: string;
}

export interface ObjectiveEvaluation {
  id: string;
  kind: 'primary' | 'bonus';
  title: string;
  status: 'completed' | 'in-progress' | 'failed';
}

export interface ScenarioObjectiveReport {
  scenarioId: HistoricalScenarioId;
  primaryComplete: boolean;
  bonusCompleted: number;
  objectives: ObjectiveEvaluation[];
}

const DIFFICULTY_MODIFIERS: Record<CampaignDifficulty, DifficultyModifier> = {
  standard: {
    id: 'standard',
    label: 'Standard',
    enemyResourceBonus: { food: 0, wood: 0, gold: 0, stone: 0 },
    enemyStartingGuards: 0,
  },
  moderate: {
    id: 'moderate',
    label: 'Moderate',
    enemyResourceBonus: { food: 150, wood: 150, gold: 100, stone: 0 },
    enemyStartingGuards: 2,
  },
  hard: {
    id: 'hard',
    label: 'Hard',
    enemyResourceBonus: { food: 300, wood: 300, gold: 200, stone: 100 },
    enemyStartingGuards: 4,
  },
};

const HISTORICAL_SCENARIOS: Record<HistoricalScenarioId, HistoricalScenarioSpec> = {
  'senlac-1066': {
    id: 'senlac-1066',
    title: 'Senlac Hill (1066)',
    era: 'Norman Conquest — 14 October 1066',
    map: 'senlac',
    defaultSeed: 1066,
    defaultLayout: '2v1',
    supportedLayouts: ['2v1', '2v2'],
    summary: 'Hold the East Sussex ridge and break the opposing warlords across 10 m LIDAR terrain.',
    objectives: [
      {
        id: 'defeat-warlords',
        kind: 'primary',
        title: 'Defeat the Opposing Warlords',
        description: 'Eliminate all opposing forces to secure Senlac Hill.',
      },
      {
        id: 'hold-senlac-ridge',
        kind: 'bonus',
        title: 'Hold the Senlac Crest',
        description: 'Control the central ridge with at least 3 allied military units and no enemy soldiers.',
        controlZone: { center: { x: 60, y: 60 }, radius: 14, minAlliedMilitary: 3 },
      },
      {
        id: 'allied-bastions',
        kind: 'bonus',
        title: 'Preserve Allied Town Centers',
        description: 'Keep every allied Town Center standing.',
        keepAlliedTownCenters: true,
      },
    ],
  },
  'windsor-1216': {
    id: 'windsor-1216',
    title: 'Windsor (1216)',
    era: 'First Barons’ War — Summer 1216',
    map: 'windsor',
    defaultSeed: 1216,
    defaultLayout: '2v2',
    supportedLayouts: ['2v1', '2v2'],
    summary: 'Coordinate along the Long Walk and Thames corridor to break the siege of Windsor Castle.',
    objectives: [
      {
        id: 'break-the-siege',
        kind: 'primary',
        title: 'Break the Siege of Windsor',
        description: 'Defeat all besieging forces across the Windsor estate.',
      },
      {
        id: 'secure-windsor-castle',
        kind: 'bonus',
        title: 'Secure Windsor Castle Approaches',
        description: 'Hold the castle grounds with at least 3 allied military units and no enemy soldiers.',
        controlZone: { center: { x: 158.543, y: 183.007 }, radius: 18, minAlliedMilitary: 3 },
      },
      {
        id: 'allied-bastions',
        kind: 'bonus',
        title: 'Preserve Allied Town Centers',
        description: 'Keep every allied Town Center standing.',
        keepAlliedTownCenters: true,
      },
    ],
  },
};

const GUARD_OFFSETS: readonly Point[] = [
  { x: -3.5, y: -1.5 },
  { x: -3.5, y: 1.5 },
  { x: 0.5, y: -3.5 },
  { x: 0.5, y: 3.5 },
];

export function listHistoricalScenarios(): HistoricalScenarioSpec[] {
  return Object.values(HISTORICAL_SCENARIOS);
}

export function getHistoricalScenario(id: string): HistoricalScenarioSpec | undefined {
  return Object.hasOwn(HISTORICAL_SCENARIOS, id) ? HISTORICAL_SCENARIOS[id as HistoricalScenarioId] : undefined;
}

export function difficultyModifierFor(difficulty: CampaignDifficulty): DifficultyModifier {
  const mod = DIFFICULTY_MODIFIERS[difficulty];
  if (!mod) throw new Error(`unknown campaign difficulty ${String(difficulty)}`);
  return mod;
}

export function scenarioSeatsFor(layout: CampaignLayout, alliedCiv: string, enemyCiv: string): ArmySeatSetup[] {
  if (layout !== '2v1' && layout !== '2v2') {
    throw new Error(`unsupported historical campaign layout ${String(layout)}`);
  }
  const seats: ArmySeatSetup[] = [
    { id: 1, team: 1, civ: alliedCiv },
    { id: 2, team: 1, civ: alliedCiv },
    { id: 3, team: 2, civ: enemyCiv },
  ];
  if (layout === '2v2') seats.push({ id: 4, team: 2, civ: enemyCiv });
  return seats;
}

/** Resolve a civ-legal Dark-Age Barracks guard unit for `seat` (#433). */
function resolveGuardUnitKind(state: GameState, seat: PlayerId, seatRules: GameRules): UnitKind | undefined {
  const legal = (kind: UnitKind): boolean => {
    if (!Object.hasOwn(seatRules.units, kind)) return false;
    const spec = seatRules.units[kind];
    return civHas(state, seat, 'units', spec.treeUnitId ?? spec.datId);
  };
  if (legal('militia')) return 'militia';
  const scout = seatRules.civilization.startingScout;
  if (scout && legal(scout)
    && seatRules.units[scout].trainedAt === 'barracks'
    && seatRules.units[scout].trainButton === 1) {
    return scout;
  }
  const entries = Object.entries(seatRules.units) as [UnitKind, GameRules['units'][UnitKind]][];
  for (const [kind, spec] of entries) {
    if (spec.trainedAt === 'barracks' && spec.trainButton === 1 && (spec.age ?? 0) === 0 && legal(kind)) {
      return kind;
    }
  }
  for (const [kind, spec] of entries) {
    if (spec.trainedAt === 'barracks' && (spec.age ?? 0) === 0 && legal(kind)) {
      return kind;
    }
  }
  return undefined;
}

/**
 * Apply bounded difficulty modifiers to enemy seats (team !== allyTeam) on an
 * army game state. Deterministic, fail-closed, and updates population & fog.
 */
export function applyScenarioDifficulty(
  state: GameState,
  difficulty: CampaignDifficulty,
  allyTeam = 1,
): void {
  const mod = difficultyModifierFor(difficulty);
  if (mod.enemyStartingGuards === 0
    && mod.enemyResourceBonus.food === 0
    && mod.enemyResourceBonus.wood === 0
    && mod.enemyResourceBonus.gold === 0
    && mod.enemyResourceBonus.stone === 0) {
    return;
  }
  for (const seat of occupiedSeats(state)) {
    const info = armySeat(state, seat);
    if (!info || info.team === allyTeam) continue;
    const player = playerFor(state, seat);
    player.food += mod.enemyResourceBonus.food;
    player.wood += mod.enemyResourceBonus.wood;
    player.gold += mod.enemyResourceBonus.gold;
    player.stone += mod.enemyResourceBonus.stone;
    const tc = state.entities.find(e => e.owner === seat && e.kind === 'town-center' && !e.dead);
    if (!tc) continue;
    const seatRules = rulesForPlayer(state, seat);
    const guardKind = resolveGuardUnitKind(state, seat, seatRules);
    if (!guardKind) continue;
    const guardSpec = seatRules.units[guardKind];
    for (let i = 0; i < mod.enemyStartingGuards && i < GUARD_OFFSETS.length; i++) {
      const offset = GUARD_OFFSETS[i];
      const pos = {
        x: Math.max(1.5, Math.min(state.width - 1.5, Math.floor(tc.position.x + offset.x) + 0.5)),
        y: Math.max(1.5, Math.min(state.height - 1.5, Math.floor(tc.position.y + offset.y) + 0.5)),
      };
      addStartingEntity(state, guardKind, seat, pos, guardSpec);
    }
  }
  recalculatePopulation(state);
  updateVisibility(state);
}

/**
 * Create an opt-in historical co-op campaign match on top of `createArmyGame`.
 * Validates scenario ID, layout, difficulty, and civilizations fail-closed.
 */
export function createHistoricalScenarioGame(
  scenarioId: HistoricalScenarioId | string,
  options: HistoricalScenarioOptions = {},
): { state: GameState; scenario: HistoricalScenarioSpec; difficulty: DifficultyModifier } {
  const scenario = getHistoricalScenario(scenarioId);
  if (!scenario) throw new Error(`unknown historical scenario ${scenarioId}`);
  const layout = options.layout ?? scenario.defaultLayout;
  if (!scenario.supportedLayouts.includes(layout)) {
    throw new Error(`scenario ${scenario.id} does not support layout ${layout}`);
  }
  const difficulty = difficultyModifierFor(options.difficulty ?? 'standard');
  const rules = options.rules ?? FALLBACK_RULES;
  const defaultCiv = rules.civilization.key;
  const seats = scenarioSeatsFor(layout, options.alliedCiv ?? defaultCiv, options.enemyCiv ?? defaultCiv);
  const seed = options.seed ?? scenario.defaultSeed;
  const map = options.map ?? scenario.map;

  const state = createArmyGame(seed, rules, seats, {
    map,
    populationLimit: options.populationLimit,
  });
  applyScenarioDifficulty(state, difficulty.id, 1);
  return { state, scenario, difficulty };
}

const isMilitaryUnit = (kind: GameState['entities'][number]['kind']): boolean =>
  isUnit(kind) && !isAnimal(kind) && kind !== 'villager' && kind !== 'trade-cart'
  && kind !== 'trade-cog' && kind !== 'fishing-ship';

/**
 * Pure, deterministic evaluation of a scenario's primary and bonus objectives
 * against authoritative `GameState` (zero mutation).
 */
export function evaluateScenarioObjectives(
  state: ReadonlyGameState,
  scenarioId: HistoricalScenarioId | string,
  allyTeam = 1,
): ScenarioObjectiveReport {
  const scenario = getHistoricalScenario(scenarioId);
  if (!scenario) throw new Error(`unknown historical scenario ${scenarioId}`);

  const seats = occupiedSeats(state);
  const alliedSeats = seats.filter(id => armySeat(state, id)?.team === allyTeam);
  const enemySeats = seats.filter(id => {
    const team = armySeat(state, id)?.team;
    return team !== undefined && team !== allyTeam;
  });
  const enemyAlive = enemySeats.some(id =>
    state.entities.some(e => e.owner === id && !e.dead && (e.kind === 'town-center' || isUnit(e.kind))));
  const allyAlive = alliedSeats.some(id =>
    state.entities.some(e => e.owner === id && !e.dead && (e.kind === 'town-center' || isUnit(e.kind))));

  const objectives: ObjectiveEvaluation[] = scenario.objectives.map(spec => {
    if (spec.kind === 'primary') {
      const status = state.teamVictory?.team === allyTeam || (!enemyAlive && allyAlive)
        ? 'completed'
        : (state.teamVictory !== undefined && state.teamVictory.team !== allyTeam) || !allyAlive
        ? 'failed'
        : 'in-progress';
      return { id: spec.id, kind: spec.kind, title: spec.title, status };
    }
    if (spec.controlZone) {
      const { center, radius, minAlliedMilitary } = spec.controlZone;
      let alliedInZone = 0;
      let enemyInZone = 0;
      for (const e of state.entities) {
        if (e.dead || e.owner === 0 || !isMilitaryUnit(e.kind)) continue;
        if (Math.hypot(e.position.x - center.x, e.position.y - center.y) > radius) continue;
        const team = armySeat(state, e.owner as PlayerId)?.team;
        if (team === allyTeam) alliedInZone++;
        else if (team !== undefined) enemyInZone++;
      }
      return {
        id: spec.id, kind: spec.kind, title: spec.title,
        status: alliedInZone >= minAlliedMilitary && enemyInZone === 0 ? 'completed' : 'in-progress',
      };
    }
    if (spec.keepAlliedTownCenters) {
      const allStanding = alliedSeats.every(id =>
        state.entities.some(e => e.owner === id && e.kind === 'town-center' && !e.dead));
      return {
        id: spec.id, kind: spec.kind, title: spec.title,
        status: allStanding ? 'completed' : 'failed',
      };
    }
    return { id: spec.id, kind: spec.kind, title: spec.title, status: 'in-progress' };
  });

  const primaryComplete = objectives.filter(o => o.kind === 'primary').every(o => o.status === 'completed');
  const bonusCompleted = objectives.filter(o => o.kind === 'bonus' && o.status === 'completed').length;
  return { scenarioId: scenario.id, primaryComplete, bonusCompleted, objectives };
}
