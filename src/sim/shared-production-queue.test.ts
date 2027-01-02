import { existsSync, readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FALLBACK_RULES, TICKS_PER_SECOND, rulesFromManifest, type ContentManifest, type GameRules } from './data';
import {
  TRAINING_QUEUE_LIMIT,
  activeProductionKind,
  applyCommand,
  createGame,
  productionQueuedCount,
  queuedCount,
  researchQueuedCount,
  stepGame,
} from './game';
import { checksumState } from './checksum';
import { synchronizationHash } from '../shared/checksum';
import { inheritConvertedUnit, trainingAt, unitRulesFor } from './rules';
import { researchCostFor } from './technologies';
import { replayRecord, runMatch } from '../headless/runner';
import { playerFor } from './army-teams';
import type { BuildingKind, Entity, GameState, PlayerId, UnitKind } from './types';
import { ownBuildingQueueStatus } from '../view/queue-progress';
import { activeAgeAdvance } from '../view/age-indicator';
import { evaluateResearchCommand } from '../view/command-help';
import { detectEffectTriggers } from '../view/effect-triggers';
import { pickBalancedProducer } from '../view/multi-produce';
import { planTrainBatch } from '../view/shift-train';
import { resolveGlobalQueueCancel } from '../view/global-queue';
import { Hud } from '../view/hud';
import type { ImportedEntity } from '../view/assets';

const MANIFEST_PATH = 'public/imported/aoe2/manifest.json';
const importedRules: GameRules | undefined = existsSync(MANIFEST_PATH)
  ? rulesFromManifest(JSON.parse(readFileSync(MANIFEST_PATH, 'utf8')) as ContentManifest)
  : undefined;

const tcOf = (state: GameState, owner: PlayerId = 1) =>
  state.entities.find(e => e.owner === owner && e.kind === 'town-center' && !e.dead)!;

const purseOf = (state: GameState, owner: PlayerId = 1) => {
  const { food, wood, gold, stone } = playerFor(state, owner);
  return { food, wood, gold, stone };
};

function makeFallbackWithExtraTechs(): GameRules {
  const rules = structuredClone(FALLBACK_RULES);
  rules.technologies['man-at-arms'] = {
    techId: 222,
    name: 'Man-at-Arms',
    researchedAt: 'barracks',
    requiresAge: 1,
    researchSeconds: 10,
    cost: { food: 100, wood: 0, gold: 40, stone: 0 },
    effects: [],
    upgrades: [{ from: 'militia', to: 'man-at-arms' }],
  };
  rules.technologies.crossbowman = {
    techId: 100,
    name: 'Crossbowman',
    researchedAt: 'archery-range',
    requiresAge: 2,
    researchSeconds: 10,
    cost: { food: 175, wood: 0, gold: 100, stone: 0 },
    effects: [],
    upgrades: [{ from: 'archer', to: 'crossbowman' }],
  };
  rules.technologies.sanctity = {
    techId: 231,
    name: 'Sanctity',
    researchedAt: 'monastery',
    requiresAge: 2,
    researchSeconds: 10,
    cost: { food: 0, wood: 0, gold: 120, stone: 0 },
    effects: [{ unit: 'monk', attribute: 'hitPoints', operation: 'add', amount: 15 }],
  };
  return rules;
}

function arena(
  seed: number,
  rules: GameRules = FALLBACK_RULES,
  civilizations?: { 1: string; 2: string },
) {
  const state = createGame(seed, rules, civilizations);
  state.terrain.fill(0);
  state.elevation.fill(0);
  const tc = tcOf(state, 1);
  const enemyTc = tcOf(state, 2);
  tc.position = { x: 30, y: 30 };
  enemyTc.position = { x: 95, y: 95 };
  state.entities = [tc, enemyTc];
  for (const owner of [1, 2] as const) {
    Object.assign(playerFor(state, owner), {
      food: 10_000, wood: 10_000, gold: 10_000, stone: 10_000, populationCap: 60,
    });
  }
  return { state, tc };
}

function addBuilding(
  state: GameState,
  kind: BuildingKind,
  owner: PlayerId = 1,
  x = 40,
  y = 30,
): Entity {
  const rule = state.rules.civilizations?.[playerFor(state, owner).civilization]?.buildings[kind]
    ?? state.rules.buildings[kind];
  const entity: Entity = {
    id: state.nextId++,
    kind,
    owner,
    position: { x, y },
    hp: rule.hp,
    maxHp: rule.hp,
    radius: rule.radius,
    activity: 'idle',
    order: { kind: 'idle' },
  };
  state.entities.push(entity);
  return entity;
}

function run(state: GameState, ticks: number) {
  for (let i = 0; i < ticks; i++) stepGame(state);
}

/**
 * Step a building until both `tech` is researched AND at least one unit of
 * `expectedSpawnKind` spawns, asserting on EVERY SINGLE TICK that training
 * and research NEVER decrement simultaneously and that `first` finishes
 * strictly before `second` even decrements by 1 tick!
 */
function verifyStrictSerialOrder(
  state: GameState,
  building: Entity,
  tech: string,
  trainUnit: UnitKind,
  first: 'research' | 'train',
  expectedSpawnKind: UnitKind = trainUnit,
) {
  const beforeIds = new Set(state.entities.map(e => e.id));
  if (first === 'research') {
    expect(applyCommand(state, { kind: 'research', player: 1, buildingId: building.id, tech })).toEqual({ ok: true });
    expect(applyCommand(state, { kind: 'train', player: 1, buildingId: building.id, unit: trainUnit })).toEqual({ ok: true });
  } else {
    expect(applyCommand(state, { kind: 'train', player: 1, buildingId: building.id, unit: trainUnit })).toEqual({ ok: true });
    expect(applyCommand(state, { kind: 'research', player: 1, buildingId: building.id, tech })).toEqual({ ok: true });
  }

  expect(activeProductionKind(building)).toBe(first);
  expect(building.productionQueue).toEqual(first === 'research' ? ['research', 'train'] : ['train', 'research']);

  const initialTrainTicks = building.training!.remainingTicks;
  const initialResearchTicks = building.researching!.remainingTicks;
  let techDoneTick: number | undefined;
  let unitSpawnTick: number | undefined;

  for (let step = 0; step < 8000 && (techDoneTick === undefined || unitSpawnTick === undefined); step++) {
    const prevTrain = building.training?.remainingTicks;
    const prevTrainKind = building.training?.kind;
    const prevResearch = building.researching?.remainingTicks;
    stepGame(state);
    const nextTrain = building.training?.remainingTicks;
    const nextTrainKind = building.training?.kind;
    const nextResearch = building.researching?.remainingTicks;

    // A unit-line upgrade (e.g. archer -> crossbowman, galley -> war-galley)
    // resets the waiting unit's clock to the upgraded unit's full duration (still 0% progress).
    const promotedWhileWaiting = prevTrainKind !== undefined && nextTrainKind !== undefined && prevTrainKind !== nextTrainKind;
    if (promotedWhileWaiting) {
      const upgradedRules = unitRulesFor(state, 1, nextTrainKind);
      const upgradedFullTicks = Math.round(
        (trainingAt(upgradedRules, building.kind)?.seconds ?? upgradedRules.trainSeconds) * TICKS_PER_SECOND,
      );
      expect(nextTrain).toBe(upgradedFullTicks);
    }

    // Core invariant (#456): a building NEVER advances training and research on the same tick.
    const trainAdvanced = !promotedWhileWaiting && prevTrain !== undefined && (nextTrain === undefined || nextTrain < prevTrain);
    const researchAdvanced = prevResearch !== undefined && (nextResearch === undefined || nextResearch < prevResearch);
    expect(trainAdvanced && researchAdvanced, `both progressed on tick ${state.tick}`).toBe(false);

    if (techDoneTick === undefined && playerFor(state, 1).researched.includes(tech)) {
      techDoneTick = state.tick;
    }
    if (unitSpawnTick === undefined && state.entities.some(e => !beforeIds.has(e.id) && e.owner === 1 && e.kind === expectedSpawnKind && !e.dead)) {
      unitSpawnTick = state.tick;
    }

    if (first === 'research' && techDoneTick === undefined) {
      // While tech is still researching, queued unit stays frozen at 0% progress!
      expect(building.training?.remainingTicks).toBe(initialTrainTicks);
      expect(unitSpawnTick).toBeUndefined();
    }
    if (first === 'train' && unitSpawnTick === undefined) {
      // While unit is still training, queued tech stays frozen at 0% progress!
      expect(building.researching?.remainingTicks).toBe(initialResearchTicks);
      expect(techDoneTick).toBeUndefined();
    }
  }

  expect(techDoneTick, `${tech} did not complete`).toBeDefined();
  expect(unitSpawnTick, `${expectedSpawnKind} did not spawn`).toBeDefined();
  if (first === 'research') {
    expect(techDoneTick!).toBeLessThan(unitSpawnTick!);
  } else {
    expect(unitSpawnTick!).toBeLessThan(techDoneTick!);
  }
  expect(building.training).toBeUndefined();
  expect(building.researching).toBeUndefined();
  expect(building.productionQueue).toBeUndefined();
}

describe('shared serialized building production queue (#456)', () => {
  it.each(['loom', 'feudal-age'] as const)('TC researching %s holds a queued Villager at 0% until research finishes, then trains cleanly', tech => {
    const { state, tc } = arena(4561);
    verifyStrictSerialOrder(state, tc, tech, 'villager', 'research');
  });

  it.each(['loom', 'feudal-age'] as const)('TC training a Villager holds queued %s at 0% until the Villager finishes, then researches cleanly', tech => {
    const { state, tc } = arena(4562);
    verifyStrictSerialOrder(state, tc, tech, 'villager', 'train');
  });

  it('serializes research + unit training across Barracks, Archery Range, Castle, Dock, Monastery, and Market (fallback rules)', () => {
    const rules = makeFallbackWithExtraTechs();
    const cases: Array<{
      building: BuildingKind;
      tech: string;
      unit: UnitKind;
      upgraded?: UnitKind;
      water?: boolean;
    }> = [
      { building: 'barracks', tech: 'man-at-arms', unit: 'militia', upgraded: 'man-at-arms' },
      { building: 'archery-range', tech: 'crossbowman', unit: 'archer', upgraded: 'crossbowman' },
      { building: 'castle', tech: 'spies', unit: 'longbowman' },
      { building: 'dock', tech: 'warships', unit: 'galley', upgraded: 'war-galley', water: true },
      { building: 'monastery', tech: 'sanctity', unit: 'monk' },
      { building: 'market', tech: 'coinage', unit: 'trade-cart' },
    ];

    for (const entry of cases) {
      for (const first of ['research', 'train'] as const) {
        const { state } = arena(4563, rules);
        playerFor(state, 1).age = 3;
        playerFor(state, 1).researched.push('feudal-age', 'castle-age');
        if (entry.water) {
          for (let y = 24; y <= 38; y++) for (let x = 36; x <= 50; x++) state.terrain[y * state.width + x] = 1;
        }
        const building = addBuilding(state, entry.building, 1, 42.5, 30.5);
        // Add houses so populationCap stays high after recalculatePopulation() runs on spawn!
        for (let i = 0; i < 6; i++) addBuilding(state, 'house', 1, 20 + i * 3, 20);
        const expectedSpawn = first === 'research' && entry.upgraded ? entry.upgraded : entry.unit;
        verifyStrictSerialOrder(state, building, entry.tech, entry.unit, first, expectedSpawn);
      }
    }
  });

  it.skipIf(!importedRules)('serializes real DAT production & research across Barracks, Archery Range, Britons/Inca Castles, Dock, Monastery, and Market', () => {
    const importedCases: Array<{
      civ: 'britons' | 'incas';
      building: BuildingKind;
      tech: string;
      unit: UnitKind;
      upgraded?: UnitKind;
      water?: boolean;
    }> = [
      { civ: 'britons', building: 'barracks', tech: 'man-at-arms', unit: 'militia', upgraded: 'man-at-arms' },
      { civ: 'britons', building: 'archery-range', tech: 'crossbowman', unit: 'archer', upgraded: 'crossbowman' },
      { civ: 'britons', building: 'castle', tech: 'yeomen', unit: 'longbowman' },
      { civ: 'incas', building: 'castle', tech: 'andean-sling', unit: 'dat-unit-879' as UnitKind },
      { civ: 'britons', building: 'dock', tech: 'warships', unit: 'galley', upgraded: 'war-galley', water: true },
      { civ: 'britons', building: 'monastery', tech: 'sanctity', unit: 'monk' },
      { civ: 'britons', building: 'market', tech: 'caravan', unit: 'trade-cart' },
    ];

    for (const entry of importedCases) {
      for (const first of ['research', 'train'] as const) {
        const { state } = arena(4564, importedRules!, { 1: entry.civ, 2: 'britons' });
        playerFor(state, 1).age = 3;
        playerFor(state, 1).researched.push('feudal-age', 'castle-age', 'imperial-age');
        if (entry.water) {
          for (let y = 24; y <= 38; y++) for (let x = 36; x <= 50; x++) state.terrain[y * state.width + x] = 1;
        }
        const building = addBuilding(state, entry.building, 1, 42.5, 30.5);
        for (let i = 0; i < 6; i++) addBuilding(state, 'house', 1, 20 + i * 3, 20);
        // Publish shadow prerequisites for the staged age/buildings before queueing.
        stepGame(state);
        const expectedSpawn = first === 'research' && entry.upgraded ? entry.upgraded : entry.unit;
        verifyStrictSerialOrder(state, building, entry.tech, entry.unit, first, expectedSpawn);
      }
    }
  });

  it('promotes a queued Archer to Crossbowman behind Crossbowman research and adopts the shorter Crossbowman train time', () => {
    const rules = makeFallbackWithExtraTechs();
    const { state } = arena(4565, rules);
    playerFor(state, 1).age = 2;
    playerFor(state, 1).researched.push('feudal-age', 'castle-age');
    for (let i = 0; i < 4; i++) addBuilding(state, 'house', 1, 20 + i * 3, 20);
    const range = addBuilding(state, 'archery-range', 1, 40, 30);

    expect(applyCommand(state, { kind: 'research', player: 1, buildingId: range.id, tech: 'crossbowman' })).toEqual({ ok: true });
    expect(applyCommand(state, { kind: 'train', player: 1, buildingId: range.id, unit: 'archer' })).toEqual({ ok: true });

    const xbowTicks = Math.round((trainingAt(unitRulesFor(state, 1, 'crossbowman'), 'archery-range')?.seconds ?? rules.units.crossbowman.trainSeconds) * TICKS_PER_SECOND);
    const researchTicks = Math.round(rules.technologies.crossbowman.researchSeconds * TICKS_PER_SECOND);

    run(state, researchTicks);
    expect(playerFor(state, 1).researched).toContain('crossbowman');
    expect(range.researching).toBeUndefined();
    expect(range.training?.kind).toBe('crossbowman');
    expect(range.training?.remainingTicks).toBe(xbowTicks);
    expect(range.productionQueue).toBeUndefined();

    run(state, xbowTicks - 1);
    expect(state.entities.filter(e => e.owner === 1 && e.kind === 'crossbowman')).toHaveLength(0);
    stepGame(state);
    expect(state.entities.filter(e => e.owner === 1 && e.kind === 'crossbowman')).toHaveLength(1);
  });

  it('executes interleaved [train, research, train, research] in strict FIFO order without losing progress or order', () => {
    const rules = structuredClone(FALLBACK_RULES);
    rules.units.villager.trainSeconds = 2; // 40 ticks
    rules.technologies.loom.researchSeconds = 2; // 40 ticks
    rules.technologies['feudal-age'].researchSeconds = 3; // 60 ticks
    const { state, tc } = arena(4566, rules);
    for (let i = 0; i < 4; i++) addBuilding(state, 'house', 1, 20 + i * 3, 20);

    expect(applyCommand(state, { kind: 'train', player: 1, buildingId: tc.id, unit: 'villager' }).ok).toBe(true);
    expect(applyCommand(state, { kind: 'research', player: 1, buildingId: tc.id, tech: 'loom' }).ok).toBe(true);
    expect(applyCommand(state, { kind: 'train', player: 1, buildingId: tc.id, unit: 'villager' }).ok).toBe(true);
    expect(applyCommand(state, { kind: 'research', player: 1, buildingId: tc.id, tech: 'feudal-age' }).ok).toBe(true);
    expect(tc.productionQueue).toEqual(['train', 'research', 'train', 'research']);

    const events: string[] = [];
    let prevVils = 0;
    const prevTechs = new Set<string>();
    for (let i = 0; i < 300 && events.length < 4; i++) {
      stepGame(state);
      const vils = state.entities.filter(e => e.owner === 1 && e.kind === 'villager' && !e.dead).length;
      if (vils > prevVils) { events.push(`vil@${state.tick}`); prevVils = vils; }
      for (const t of playerFor(state, 1).researched) {
        if (!prevTechs.has(t)) { events.push(`${t}@${state.tick}`); prevTechs.add(t); }
      }
    }
    expect(events).toEqual(['vil@40', 'loom@80', 'vil@120', 'feudal-age@180']);
    expect(tc.training).toBeUndefined();
    expect(tc.researching).toBeUndefined();
    expect(tc.productionQueue).toBeUndefined();
  });

  it('cancelling active research immediately resumes waiting unit (and vice versa), refunding exact paid costs', () => {
    // Direction 1: cancel active Loom -> waiting Villager immediately begins training.
    {
      const { state, tc } = arena(4567);
      for (let i = 0; i < 4; i++) addBuilding(state, 'house', 1, 20 + i * 3, 20);
      const initialPurse = purseOf(state);
      const vilCost = state.rules.units.villager.cost;
      expect(applyCommand(state, { kind: 'research', player: 1, buildingId: tc.id, tech: 'loom' }).ok).toBe(true);
      expect(applyCommand(state, { kind: 'train', player: 1, buildingId: tc.id, unit: 'villager' }).ok).toBe(true);

      const trainStartTicks = tc.training!.remainingTicks;
      run(state, 20);
      expect(tc.training!.remainingTicks).toBe(trainStartTicks);

      expect(applyCommand(state, { kind: 'cancel-research', player: 1, buildingId: tc.id, index: 0 }).ok).toBe(true);
      expect(tc.researching).toBeUndefined();
      expect(tc.productionQueue).toBeUndefined();
      expect(activeProductionKind(tc)).toBe('train');
      expect(purseOf(state)).toEqual({
        food: initialPurse.food - vilCost.food,
        wood: initialPurse.wood - vilCost.wood,
        gold: initialPurse.gold - vilCost.gold,
        stone: initialPurse.stone - vilCost.stone,
      });

      stepGame(state);
      expect(tc.training!.remainingTicks).toBe(trainStartTicks - 1);
      run(state, trainStartTicks);
      expect(state.entities.filter(e => e.owner === 1 && e.kind === 'villager')).toHaveLength(1);
      expect(playerFor(state, 1).researched).not.toContain('loom');
    }

    // Direction 2: cancel active Villager -> waiting Feudal Age immediately begins researching.
    {
      const { state, tc } = arena(4568);
      const initialPurse = purseOf(state);
      const feudalCost = researchCostFor(state, 1, 'feudal-age');
      expect(applyCommand(state, { kind: 'train', player: 1, buildingId: tc.id, unit: 'villager' }).ok).toBe(true);
      expect(applyCommand(state, { kind: 'research', player: 1, buildingId: tc.id, tech: 'feudal-age' }).ok).toBe(true);

      const researchStartTicks = tc.researching!.remainingTicks;
      run(state, 20);
      expect(tc.researching!.remainingTicks).toBe(researchStartTicks);

      expect(applyCommand(state, { kind: 'cancel-train', player: 1, buildingId: tc.id, index: 0 }).ok).toBe(true);
      expect(tc.training).toBeUndefined();
      expect(tc.productionQueue).toBeUndefined();
      expect(activeProductionKind(tc)).toBe('research');
      expect(purseOf(state)).toEqual({
        food: initialPurse.food - feudalCost.food,
        wood: initialPurse.wood - feudalCost.wood,
        gold: initialPurse.gold - feudalCost.gold,
        stone: initialPurse.stone - feudalCost.stone,
      });

      stepGame(state);
      expect(tc.researching!.remainingTicks).toBe(researchStartTicks - 1);
    }

    // Interleaved cancel preserves exact FIFO order of remaining entries!
    {
      const { state, tc } = arena(4569);
      expect(applyCommand(state, { kind: 'train', player: 1, buildingId: tc.id, unit: 'villager' }).ok).toBe(true);
      expect(applyCommand(state, { kind: 'research', player: 1, buildingId: tc.id, tech: 'loom' }).ok).toBe(true);
      expect(applyCommand(state, { kind: 'train', player: 1, buildingId: tc.id, unit: 'villager' }).ok).toBe(true);
      expect(applyCommand(state, { kind: 'research', player: 1, buildingId: tc.id, tech: 'feudal-age' }).ok).toBe(true);
      expect(tc.productionQueue).toEqual(['train', 'research', 'train', 'research']);

      // Cancel active Villager #1 -> Loom becomes active, Villager #2 stays behind Loom (does NOT jump ahead!).
      expect(applyCommand(state, { kind: 'cancel-train', player: 1, buildingId: tc.id, index: 0 }).ok).toBe(true);
      expect(tc.productionQueue).toEqual(['research', 'train', 'research']);
      expect(activeProductionKind(tc)).toBe('research');

      // Cancel active Loom -> Villager #2 becomes active, Feudal Age stays behind Villager #2!
      expect(applyCommand(state, { kind: 'cancel-research', player: 1, buildingId: tc.id, index: 0 }).ok).toBe(true);
      expect(tc.productionQueue).toEqual(['train', 'research']);
      expect(activeProductionKind(tc)).toBe('train');
      expect(tc.researching?.tech).toBe('feudal-age');
    }
  });

  it('enforces the shared 15-item queue limit across combined units and technologies', () => {
    const { state, tc } = arena(4570);
    expect(applyCommand(state, { kind: 'research', player: 1, buildingId: tc.id, tech: 'loom' }).ok).toBe(true);
    for (let i = 0; i < TRAINING_QUEUE_LIMIT - 1; i++) {
      expect(applyCommand(state, { kind: 'train', player: 1, buildingId: tc.id, unit: 'villager' }).ok).toBe(true);
    }
    expect(queuedCount(tc)).toBe(14);
    expect(researchQueuedCount(tc)).toBe(1);
    expect(productionQueuedCount(tc)).toBe(TRAINING_QUEUE_LIMIT);

    // 16th item (unit OR research) is rejected without altering state!
    const before = checksumState(state);
    expect(applyCommand(state, { kind: 'train', player: 1, buildingId: tc.id, unit: 'villager' }))
      .toEqual({ ok: false, reason: 'training queue is full' });
    expect(applyCommand(state, { kind: 'research', player: 1, buildingId: tc.id, tech: 'feudal-age' }))
      .toEqual({ ok: false, reason: 'production queue is full' });
    expect(checksumState(state)).toBe(before);

    // Cancelling one unit opens a slot for Feudal Age.
    expect(applyCommand(state, { kind: 'cancel-train', player: 1, buildingId: tc.id }).ok).toBe(true);
    expect(applyCommand(state, { kind: 'research', player: 1, buildingId: tc.id, tech: 'feudal-age' }).ok).toBe(true);
    expect(productionQueuedCount(tc)).toBe(TRAINING_QUEUE_LIMIT);
  });

  it('holds queued research behind a housing-blocked unit at 100%, while research ahead of a unit still finishes while housed', () => {
    // 1. Unit ahead of tech while housed -> tech stays paused at 0% until pop frees up or unit is cancelled.
    {
      const state = createGame(4571);
      const tc = tcOf(state, 1);
      Object.assign(playerFor(state, 1), { food: 1000, gold: 1000 });
      const duration = Math.round(state.rules.units.villager.trainSeconds * TICKS_PER_SECOND);
      // Opening 4/5 -> first villager fills 5/5, second villager blocks at 100%!
      expect(applyCommand(state, { kind: 'train', player: 1, buildingId: tc.id, unit: 'villager' }).ok).toBe(true);
      expect(applyCommand(state, { kind: 'train', player: 1, buildingId: tc.id, unit: 'villager' }).ok).toBe(true);
      expect(applyCommand(state, { kind: 'research', player: 1, buildingId: tc.id, tech: 'loom' }).ok).toBe(true);
      const loomTicks = tc.researching!.remainingTicks;

      run(state, duration * 2 + 50);
      expect(tc.training?.remainingTicks).toBe(0);
      expect(tc.researching?.remainingTicks).toBe(loomTicks);
      expect(playerFor(state, 1).researched).not.toContain('loom');

      // Free 1 population slot -> blocked villager spawns -> Loom starts and completes!
      const scout = state.entities.find(e => e.owner === 1 && e.kind === 'scout-cavalry')!;
      expect(applyCommand(state, { kind: 'delete', player: 1, entityIds: [scout.id] }).ok).toBe(true);
      stepGame(state);
      expect(tc.training).toBeUndefined();
      expect(activeProductionKind(tc)).toBe('research');
      run(state, loomTicks);
      expect(playerFor(state, 1).researched).toContain('loom');
    }

    // 2. Tech ahead of unit while housed -> tech does NOT require housing, completes normally!
    {
      const state = createGame(4572);
      const tc = tcOf(state, 1);
      Object.assign(playerFor(state, 1), { food: 1000, gold: 1000 });
      playerFor(state, 1).populationCap = playerFor(state, 1).population;
      expect(applyCommand(state, { kind: 'research', player: 1, buildingId: tc.id, tech: 'loom' }).ok).toBe(true);
      expect(applyCommand(state, { kind: 'train', player: 1, buildingId: tc.id, unit: 'villager' }).ok).toBe(true);
      const loomTicks = tc.researching!.remainingTicks;
      const vilTicks = tc.training!.remainingTicks;
      run(state, loomTicks);
      expect(playerFor(state, 1).researched).toContain('loom');
      expect(tc.researching).toBeUndefined();
      expect(tc.training!.remainingTicks).toBe(vilTicks);
    }
  });

  it.each(['death', 'conversion'] as const)('discards mixed productionQueue on building %s with no refund or later completion', action => {
    const { state, tc } = arena(4573);
    expect(applyCommand(state, { kind: 'train', player: 1, buildingId: tc.id, unit: 'villager' }).ok).toBe(true);
    expect(applyCommand(state, { kind: 'research', player: 1, buildingId: tc.id, tech: 'loom' }).ok).toBe(true);
    expect(tc.productionQueue).toEqual(['train', 'research']);
    const before = [purseOf(state, 1), purseOf(state, 2)];

    if (action === 'death') {
      expect(applyCommand(state, { kind: 'delete', player: 1, entityIds: [tc.id] }).ok).toBe(true);
    } else {
      inheritConvertedUnit(state, tc, 2);
    }
    expect(tc.training).toBeUndefined();
    expect(tc.researching).toBeUndefined();
    expect(tc.productionQueue).toBeUndefined();
    run(state, 800);
    expect([purseOf(state, 1), purseOf(state, 2)]).toEqual(before);
    expect(playerFor(state, 1).researched).not.toContain('loom');
  });

  it('persists mixed queue order and progress identically across JSON save/load and deterministic replay', async () => {
    const rules = structuredClone(FALLBACK_RULES);
    rules.units.villager.trainSeconds = 1;
    rules.technologies.loom.researchSeconds = 1;
    rules.technologies['feudal-age'].researchSeconds = 1;

    // 1. JSON save/load mid-queue matches uninterrupted run bit-for-bit.
    const { state, tc } = arena(4574, rules);
    for (let i = 0; i < 4; i++) addBuilding(state, 'house', 1, 20 + i * 3, 20);
    expect(applyCommand(state, { kind: 'train', player: 1, buildingId: tc.id, unit: 'villager' }).ok).toBe(true);
    expect(applyCommand(state, { kind: 'research', player: 1, buildingId: tc.id, tech: 'loom' }).ok).toBe(true);
    expect(applyCommand(state, { kind: 'train', player: 1, buildingId: tc.id, unit: 'villager' }).ok).toBe(true);
    run(state, 12);
    const saved: GameState = JSON.parse(JSON.stringify(state));
    expect(tcOf(saved).productionQueue).toEqual(['train', 'research', 'train']);
    run(state, 80);
    run(saved, 80);
    expect(checksumState(saved)).toBe(checksumState(state));
    expect(synchronizationHash(saved)).toBe(synchronizationHash(state));
    expect(playerFor(saved, 1).researched).toContain('loom');
    expect(saved.entities.filter(e => e.owner === 1 && e.kind === 'villager')).toHaveLength(2);

    // 2. Headless runMatch + replayRecord verifies every checkpoint hash.
    const { record, result } = await runMatch(
      { version: 21, seed: 4575, maxTimeSeconds: 6, decideIntervalSeconds: 0.5 },
      {
        1: {
          decide: ({ observation: o }) => {
            if (o.time !== 0) return [];
            const id = o.entities.find(e => e.owner === 1 && e.kind === 'town-center')!.id;
            return [
              { kind: 'train', player: 1, buildingId: id, unit: 'villager' },
              { kind: 'research', player: 1, buildingId: id, tech: 'loom' },
            ];
          },
        },
        2: { decide: () => [] },
      },
      rules,
    );
    expect(result.rejectedCommands).toEqual([]);
    expect(replayRecord(JSON.parse(JSON.stringify(record)), rules)).toMatchObject({ ok: true });
    expect(result.players[1].researched).toContain('loom');
  });

  it('keeps HUD progress, age banner, command-help, VFX glow, load-balancer, and global cancel aligned with the active queue head', () => {
    const { state, tc } = arena(4576);
    const tc2 = addBuilding(state, 'town-center', 1, 50, 30);
    const art = { researchingEffect: 'glow', researchCompleteEffect: 'complete' } as ImportedEntity;
    const data = () => ({ imported: art, visible: true });

    // Start Villager at TC1, then queue Feudal Age behind it.
    expect(applyCommand(state, { kind: 'train', player: 1, buildingId: tc.id, unit: 'villager' }).ok).toBe(true);
    expect(applyCommand(state, { kind: 'research', player: 1, buildingId: tc.id, tech: 'feudal-age' }).ok).toBe(true);
    run(state, 100);

    // Active status is TRAINING (Villager), NOT researching Feudal Age!
    const statusWhileTraining = ownBuildingQueueStatus(state, 1, tc);
    expect(statusWhileTraining?.kind).toBe('training');
    expect(statusWhileTraining!.status.percent).toBeGreaterThan(0);

    // Topbar Age indicator does NOT claim "Advancing to Feudal Age" yet while Villager is training!
    expect(activeAgeAdvance(state, 1)).toBeUndefined();

    // Command-help reports Feudal Age as 'queued', NOT 'researching', and prefers idle TC2 for Loom!
    expect(evaluateResearchCommand(state, 1, [tc], 'feudal-age')).toMatchObject({
      status: 'queued',
      statusLines: ['Queued for research'],
    });
    expect(evaluateResearchCommand(state, 1, [tc, tc2], 'loom').building?.id).toBe(tc2.id);

    // Research glow VFX stays silent while Villager is at the head of TC1's queue!
    const beforeFx = detectEffectTriggers(state, undefined, data);
    expect(beforeFx.effects).toEqual([]);

    // Multi-building load balancer counts queued tech at TC1 (depth 2) and prefers idle TC2 (depth 0)!
    expect(pickBalancedProducer(state, 1, [tc.id, tc2.id], 'villager')?.id).toBe(tc2.id);
    const batch = planTrainBatch(state, 1, [tc, tc2], 'villager', 2);
    expect(batch.commands.map(c => c.buildingId)).toEqual([tc2.id, tc2.id]);

    // Global queue right-click cancel resolves both queued tech and active unit cleanly.
    expect(resolveGlobalQueueCancel(state, 1, tc.id)).toEqual({
      kind: 'cancel-research', player: 1, buildingId: tc.id, index: 0,
    });
    expect(resolveGlobalQueueCancel(state, 1, tc.id, 'villager')).toEqual({
      kind: 'cancel-train', player: 1, buildingId: tc.id, index: 0,
    });

    // Now cancel Villager so Feudal Age becomes active -> progress, age banner, command-help, and glow all switch!
    expect(applyCommand(state, { kind: 'cancel-train', player: 1, buildingId: tc.id, index: 0 }).ok).toBe(true);
    run(state, 40);
    expect(ownBuildingQueueStatus(state, 1, tc)?.kind).toBe('research');
    expect(activeAgeAdvance(state, 1)?.targetAge).toBe(1);
    expect(evaluateResearchCommand(state, 1, [tc], 'feudal-age')).toMatchObject({ status: 'researching' });
    const afterFx = detectEffectTriggers(state, beforeFx.snapshot, data);
    expect(afterFx.effects.map(e => [e.type, e.name])).toEqual([['start', 'glow']]);
  });

  describe('HUD selection queue rendering in true FIFO order', () => {
    afterEach(() => vi.unstubAllGlobals());

    class StubEl extends EventTarget {
      id = '';
      className = '';
      title = '';
      hidden = false;
      textContent = '';
      innerHTML = '';
      dataset: Record<string, string | undefined> = {};
      style: Record<string, string> = {};
      children: StubEl[] = [];
      classList = {
        add: (...names: string[]) => {
          const s = new Set(this.className.split(/\s+/).filter(Boolean));
          for (const n of names) s.add(n);
          this.className = [...s].join(' ');
        },
        remove: (...names: string[]) => {
          const s = new Set(this.className.split(/\s+/).filter(Boolean));
          for (const n of names) s.delete(n);
          this.className = [...s].join(' ');
        },
        toggle: (name: string, force?: boolean) => {
          const has = this.classList.contains(name);
          const want = force ?? !has;
          if (want) this.classList.add(name); else this.classList.remove(name);
          return want;
        },
        contains: (name: string) => this.className.split(/\s+/).includes(name),
      };
      constructor(readonly tagName: string) { super(); }
      setAttribute(_name: string, _value: string) {}
      append(...nodes: StubEl[]) { this.children.push(...nodes); }
      appendChild(node: StubEl) { this.children.push(node); return node; }
      replaceChildren(...nodes: StubEl[]) { this.children = [...nodes]; }
      querySelector(sel: string): StubEl | null {
        const match = (n: StubEl): boolean => (sel.startsWith('#') ? n.id === sel.slice(1) : n.classList.contains(sel.slice(1)));
        const walk = (list: StubEl[]): StubEl | null => {
          for (const c of list) { if (match(c)) return c; const hit = walk(c.children); if (hit) return hit; }
          return null;
        };
        return walk(this.children);
      }
    }

    it('renders active Villager in #training-active and waiting [Feudal Age, Villager ×2] in #training-queue with exact cancel indices', () => {
      vi.stubGlobal('document', { createElement: (tag: string) => new StubEl(tag) });
      const root = new StubEl('div');
      const panel = new StubEl('div'); panel.id = 'selection-panel';
      const selectionContent = new StubEl('div'); selectionContent.id = 'selection-content';
      const active = new StubEl('div'); active.id = 'training-active';
      const row = new StubEl('div'); row.id = 'training-queue';
      panel.append(selectionContent, active, row);
      root.append(panel);

      const cancelled: Array<{ kind: 'train' | 'research'; buildingId: number; index: number }> = [];
      const hud = Object.create(Hud.prototype) as Hud;
      Object.assign(hud as unknown as Record<string, unknown>, {
        root,
        selectionPanel: selectionContent,
        lastSelectionIdentity: '',
        lastQueueSignature: '',
        texture: () => 'none',
        callbacks: {
          onSound: () => {},
          onCancelTraining: (buildingId: number, index: number) => cancelled.push({ kind: 'train', buildingId, index }),
          onCancelResearch: (buildingId: number, index: number) => cancelled.push({ kind: 'research', buildingId, index }),
        },
      });

      hud.setSelection({
        name: 'Town Center',
        hp: 2400,
        maxHp: 2400,
        details: [],
        progress: { label: 'Creating 25% (~19s)', name: 'Villager', fraction: 0.25 },
        trainingQueue: {
          buildingId: 7,
          cancelLabel: 'Click to cancel.',
          activeKind: 'train',
          order: ['train', 'research', 'train', 'train'],
          entries: [
            { kind: 'villager', name: 'Villager' },
            { kind: 'villager', name: 'Villager' },
            { kind: 'villager', name: 'Villager' },
          ],
          research: [
            { name: 'Feudal Age', cancelLabel: 'Stop researching.' },
          ],
        },
      });

      expect(active.hidden).toBe(false);
      expect(row.hidden).toBe(false);
      expect(active.children).toHaveLength(1);
      expect(active.children[0].dataset.kind).toBe('villager');
      expect(active.children[0].dataset.index).toBe('0');

      // Waiting row preserves exact FIFO order: Feudal Age first, then Villager ×2!
      expect(row.children).toHaveLength(2);
      expect(row.children[0].dataset.kind).toBe('research');
      expect(row.children[0].dataset.index).toBe('0');
      expect(row.children[1].dataset.kind).toBe('villager');
      expect(row.children[1].dataset.index).toBe('1');
      expect(row.children[1].querySelector('.queue-count')?.textContent).toBe('2');

      active.children[0].dispatchEvent(new Event('click'));
      row.children[0].dispatchEvent(new Event('click'));
      row.children[1].dispatchEvent(new Event('click'));
      expect(cancelled).toEqual([
        { kind: 'train', buildingId: 7, index: 0 },
        { kind: 'research', buildingId: 7, index: 0 },
        { kind: 'train', buildingId: 7, index: 1 },
      ]);
    });
  });
});
