import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  FALLBACK_RULES, rulesFromManifest,
  type BonusTechnology, type CivilizationBonuses, type ContentManifest, type Cost, type GameRules, type TechEffect,
} from './data';
import {
  activateAutomaticTechnologies, applyCommand, buildingRulesFor, constructionCancelRefund, createGame, stepGame,
} from './game';
import { checksumState } from './checksum';
import { replayRecord, runMatch, type Strategy } from '../headless/runner';
import { MATCH_FORMAT_VERSION } from '../protocol/types';
import { playerFor } from './army-teams';
import type { BuildingKind, Command, Entity, GameState, PlayerId } from './types';

const MANIFEST_PATH = process.env.TC_CONTENT ?? 'public/imported/aoe2/manifest.json';
const ownedManifest: ContentManifest | undefined = existsSync(MANIFEST_PATH)
  ? JSON.parse(readFileSync(MANIFEST_PATH, 'utf8')) : undefined;
const ownedRules: GameRules | undefined = ownedManifest ? rulesFromManifest(ownedManifest) : undefined;

const RESOURCES = ['food', 'wood', 'gold', 'stone'] as const;

function purse(state: GameState, owner: PlayerId = 1): Cost {
  const p = playerFor(state, owner);
  return { food: p.food, wood: p.wood, gold: p.gold, stone: p.stone };
}

function addCost(a: Cost, b: Cost): Cost {
  return { food: a.food + b.food, wood: a.wood + b.wood, gold: a.gold + b.gold, stone: a.stone + b.stone };
}

function subCost(a: Cost, b: Cost): Cost {
  return { food: a.food - b.food, wood: a.wood - b.wood, gold: a.gold - b.gold, stone: a.stone - b.stone };
}

function makeFallbackCivRules(): GameRules {
  const base = structuredClone(FALLBACK_RULES);
  const effect = (
    unit: string,
    attribute: TechEffect['attribute'],
    amount: number,
    operation: TechEffect['operation'] = 'multiply',
  ): TechEffect => ({ unit, attribute, amount, operation });
  const node = (
    id: number,
    effects: TechEffect[] = [],
    requiredTechs: number[] = [],
    requiredTechCount = requiredTechs.length,
  ): BonusTechnology => ({ key: `automatic-${id}`, automatic: true, requiredTechs, requiredTechCount, effects });

  const baseNodes = (): CivilizationBonuses['nodes'] => ({
    104: { ...node(104), age: 0 },
    101: { ...node(101), key: 'feudal-age', automatic: false, age: 1 },
    102: { ...node(102), key: 'castle-age', automatic: false, age: 2 },
    103: { ...node(103), key: 'imperial-age', automatic: false, age: 3 },
  });

  const britons = structuredClone(base);
  britons.civilization.key = 'britons';
  britons.civilization.name = 'Britons';
  britons.civilization.unavailable = { units: [], buildings: [], technologies: [] };
  britons.civilizationBonuses = {
    treeEffectId: 0,
    teamEffectId: 0,
    nodes: {
      ...baseNodes(),
      381: node(381, [effect('town-center', 'woodCost', 0.5)], [102]),
    },
  };

  const incas = structuredClone(base);
  incas.civilization.key = 'incas';
  incas.civilization.name = 'Incas';
  incas.civilization.unavailable = { units: [], buildings: [], technologies: [] };
  incas.buildings.settlement = {
    ...incas.buildings['lumber-camp'],
    cost: { food: 0, wood: 100, gold: 0, stone: 0 },
    buildSeconds: 35,
    popSupport: 5,
    buildable: true,
    age: 0,
  };
  incas.civilizationBonuses = {
    treeEffectId: 0,
    teamEffectId: 0,
    nodes: {
      ...baseNodes(),
      519: node(519, [
        effect('castle', 'stoneCost', 0.85),
        effect('watch-tower', 'stoneCost', 0.85),
        effect('stone-wall', 'stoneCost', 0.85),
        effect('stone-gate', 'stoneCost', 0.85),
      ]),
      158: node(158, [effect('town-center', 'stoneCost', 0.85)], [102]),
    },
  };

  britons.civilizations = { britons, incas };
  return britons;
}

function flatArena(
  rules: GameRules = structuredClone(FALLBACK_RULES),
  civs: { 1: string; 2: string } = { 1: rules.civilization.key, 2: rules.civilization.key },
  seed = 446,
): GameState {
  const state = createGame(seed, rules, civs);
  state.entities = state.entities.filter(e => e.owner !== 0);
  state.terrain.fill(0);
  state.elevation.fill(0);
  for (const id of [1, 2] as const) {
    const p = playerFor(state, id);
    p.food = 5000;
    p.wood = 5000;
    p.gold = 5000;
    p.stone = 5000;
    p.age = 3;
  }
  activateAutomaticTechnologies(state);
  // Ensure building prerequisites exist for all building kinds under test.
  const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
  tc.position = { x: 20, y: 20 };
  const worker = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
  worker.position = { x: 52, y: 50 };
  const addStanding = (kind: BuildingKind, x: number, y: number, owner: PlayerId = 1): Entity => {
    const b = buildingRulesFor(state, owner, kind);
    const e: Entity = {
      id: state.nextId++,
      kind,
      owner,
      position: { x, y },
      hp: b.hp,
      maxHp: b.hp,
      radius: b.radius,
      activity: 'idle',
      order: { kind: 'idle' },
    };
    state.entities.push(e);
    return e;
  };
  addStanding('mill', 14, 20);
  addStanding('barracks', 14, 26);
  addStanding('blacksmith', 14, 32);
  addStanding('market', 20, 32);
  addStanding('university', 26, 32);
  return state;
}

function placeFoundation(
  state: GameState,
  building: BuildingKind,
  owner: PlayerId = 1,
  target = { x: 60, y: 50 },
): Entity {
  const worker = state.entities.find(e => e.owner === owner && e.kind === 'villager' && !e.dead)!;
  worker.position = { x: target.x - 4, y: target.y };
  worker.order = { kind: 'idle' };
  const nextId = state.nextId;
  const res = applyCommand(state, { kind: 'build', player: owner, builderIds: [worker.id], building, target });
  expect(res, `build ${building}`).toEqual({ ok: true });
  const site = state.entities.find(e => e.id === nextId)!;
  expect(site).toBeDefined();
  expect(site.buildProgress).toBe(0);
  return site;
}

describe('Building construction cancellation pro-rata resource refund (#446)', () => {
  it('refunds 100% of paid resources when cancelling 0%-built foundations across wood, stone, gold, food, walls, farms, and Inca settlement', () => {
    const rules = makeFallbackCivRules();
    // Give one building an explicit four-resource cost to verify food + wood + gold + stone together.
    rules.buildings.monastery.cost = { food: 75, wood: 175, gold: 50, stone: 25 };
    const state = flatArena(rules, { 1: 'britons', 2: 'incas' });
    // Ensure Inca also has a Mill so farms satisfy prerequisites if needed.
    const buildingsP1: BuildingKind[] = [
      'house', 'barracks', 'castle', 'town-center', 'farm', 'stone-wall', 'palisade-wall', 'stone-gate', 'wonder', 'monastery',
    ];
    for (let i = 0; i < buildingsP1.length; i++) {
      const kind = buildingsP1[i];
      const before = purse(state, 1);
      const expectedCost = buildingRulesFor(state, 1, kind).cost;
      const site = placeFoundation(state, kind, 1, { x: 50 + (i % 5) * 8, y: 40 + Math.floor(i / 5) * 10 });
      expect(purse(state, 1), `${kind} charged`).toEqual(subCost(before, expectedCost));
      expect(constructionCancelRefund(state, site)).toEqual(expectedCost);

      expect(applyCommand(state, { kind: 'delete', player: 1, entityIds: [site.id] })).toEqual({ ok: true });
      expect(site.dead).toBe(true);
      expect(purse(state, 1), `${kind} 100% refunded`).toEqual(before);
    }

    // Inca Settlement (wood) + Inca Castle (discounted stone).
    for (const [idx, kind] of (['settlement', 'castle', 'watch-tower', 'stone-wall'] as const).entries()) {
      const before = purse(state, 2);
      const expectedCost = buildingRulesFor(state, 2, kind).cost;
      const site = placeFoundation(state, kind, 2, { x: 50 + idx * 8, y: 70 });
      expect(purse(state, 2), `inca ${kind} charged`).toEqual(subCost(before, expectedCost));
      expect(applyCommand(state, { kind: 'delete', player: 2, entityIds: [site.id] })).toEqual({ ok: true });
      expect(purse(state, 2), `inca ${kind} 100% refunded`).toEqual(before);
    }
  });

  it.each([
    { progress: 0, remaining: 1 },
    { progress: 0.25, remaining: 0.75 },
    { progress: 0.4, remaining: 0.6 },
    { progress: 0.5, remaining: 0.5 },
    { progress: 0.75, remaining: 0.25 },
    { progress: 0.8, remaining: 0.2 },
    { progress: 0.9, remaining: 0.1 },
  ])('refunds exact pro-rata unbuilt fraction at buildProgress=$progress (including IEEE-754 decimal cases)', ({ progress, remaining }) => {
    const state = flatArena();
    const cases: BuildingKind[] = ['house', 'barracks', 'castle', 'town-center', 'farm', 'stone-wall', 'wonder'];
    for (let i = 0; i < cases.length; i++) {
      const kind = cases[i];
      const cost = buildingRulesFor(state, 1, kind).cost;
      const site = placeFoundation(state, kind, 1, { x: 46 + i * 8, y: 50 });
      const afterPlace = purse(state, 1);
      site.buildProgress = progress;

      const expectedRefund: Cost = {
        food: Math.min(cost.food, Math.floor(cost.food * remaining + 1e-9)),
        wood: Math.min(cost.wood, Math.floor(cost.wood * remaining + 1e-9)),
        gold: Math.min(cost.gold, Math.floor(cost.gold * remaining + 1e-9)),
        stone: Math.min(cost.stone, Math.floor(cost.stone * remaining + 1e-9)),
      };
      expect(constructionCancelRefund(state, site)).toEqual(expectedRefund);
      expect(applyCommand(state, { kind: 'delete', player: 1, entityIds: [site.id] })).toEqual({ ok: true });
      expect(purse(state, 1), `${kind} at ${progress}`).toEqual(addCost(afterPlace, expectedRefund));
      for (const r of RESOURCES) {
        expect(expectedRefund[r]).toBeLessThanOrEqual(cost[r]);
        expect(Number.isInteger(playerFor(state, 1)[r])).toBe(true);
      }
    }
  });

  it('refunds exact pro-rata resources during real tick-driven villager construction and returns 0 at near-1 completion', () => {
    const state = flatArena();
    const before = purse(state, 1);
    const site = placeFoundation(state, 'barracks', 1, { x: 54, y: 50 });
    const cost = buildingRulesFor(state, 1, 'barracks').cost;
    const afterPlace = purse(state, 1);
    expect(afterPlace).toEqual(subCost(before, cost));

    // Let the builder walk up and construct roughly 40% of the barracks.
    for (let i = 0; i < 1200 && (site.buildProgress ?? 1) < 0.4; i++) stepGame(state);
    expect(site.buildProgress).toBeGreaterThanOrEqual(0.4);
    expect(site.buildProgress).toBeLessThan(0.5);
    const progress = site.buildProgress!;
    const expectedWood = Math.floor(cost.wood * (1 - progress) + 1e-9);
    expect(expectedWood).toBeGreaterThan(0);
    expect(expectedWood).toBeLessThan(cost.wood);

    expect(applyCommand(state, { kind: 'delete', player: 1, entityIds: [site.id] })).toEqual({ ok: true });
    expect(playerFor(state, 1).wood).toBe(afterPlace.wood + expectedWood);

    // Near-complete floating-point progress (just under 1) refunds 0.
    const almostDone = placeFoundation(state, 'house', 1, { x: 64, y: 50 });
    almostDone.buildProgress = 0.9999999999999961;
    const beforeAlmost = purse(state, 1);
    expect(applyCommand(state, { kind: 'delete', player: 1, entityIds: [almostDone.id] })).toEqual({ ok: true });
    expect(purse(state, 1)).toEqual(beforeAlmost);
  });

  it('refunds 0 when deleting completed buildings or units, and only refunds foundations in mixed selections or duplicate IDs', () => {
    const state = flatArena();
    const completedKinds: BuildingKind[] = ['house', 'barracks', 'castle', 'farm', 'stone-wall', 'town-center'];
    for (let i = 0; i < completedKinds.length; i++) {
      const kind = completedKinds[i];
      const site = placeFoundation(state, kind, 1, { x: 46 + i * 8, y: 50 });
      for (let t = 0; t < 6000 && site.buildProgress !== undefined; t++) stepGame(state);
      expect(site.buildProgress).toBeUndefined();
      const before = purse(state, 1);
      expect(constructionCancelRefund(state, site)).toBeUndefined();
      expect(applyCommand(state, { kind: 'delete', player: 1, entityIds: [site.id] })).toEqual({ ok: true });
      expect(purse(state, 1), `completed ${kind}`).toEqual(before);
    }

    // Deleting an incomplete foundation with duplicate entityIds only refunds once.
    const dupSite = placeFoundation(state, 'castle', 1, { x: 54, y: 66 });
    const afterDup = purse(state, 1);
    const castleCost = buildingRulesFor(state, 1, 'castle').cost;
    expect(applyCommand(state, { kind: 'delete', player: 1, entityIds: [dupSite.id, dupSite.id, dupSite.id] })).toEqual({ ok: true });
    expect(purse(state, 1)).toEqual(addCost(afterDup, castleCost));

    // Mixed selection: 1 completed building + 1 unit + 1 half-built foundation -> only the foundation refunds.
    const completed = state.entities.find(e => e.owner === 1 && e.kind === 'barracks' && !e.dead && e.buildProgress === undefined)!;
    const halfHouse = placeFoundation(state, 'house', 1, { x: 64, y: 66 });
    halfHouse.buildProgress = 0.5;
    const unit = state.entities.find(e => e.owner === 1 && e.kind === 'villager' && !e.dead)!;
    const beforeMixed = purse(state, 1);
    expect(applyCommand(state, { kind: 'delete', player: 1, entityIds: [completed.id, unit.id, halfHouse.id] })).toEqual({ ok: true });
    expect(purse(state, 1)).toEqual({
      ...beforeMixed,
      wood: beforeMixed.wood + Math.floor(buildingRulesFor(state, 1, 'house').cost.wood * 0.5),
    });
  });

  it('refunds 0 when an enemy destroys an incomplete foundation in combat', () => {
    const state = flatArena();
    const site = placeFoundation(state, 'castle', 1, { x: 60, y: 50 });
    // Keep builder away so the foundation remains incomplete while attacked.
    const worker = state.entities.find(e => e.owner === 1 && e.kind === 'villager' && !e.dead)!;
    worker.order = { kind: 'idle' };
    worker.position = { x: 20, y: 20 };
    site.buildProgress = 0.2;
    site.hp = 5;
    const afterPlace = purse(state, 1);

    const raider: Entity = {
      id: state.nextId++,
      kind: 'militia',
      owner: 2,
      position: { x: site.position.x + site.radius + 0.3, y: site.position.y },
      hp: 45,
      maxHp: 45,
      radius: 0.2,
      activity: 'idle',
      order: { kind: 'attack', targetId: site.id },
    };
    state.entities.push(raider);
    for (let i = 0; i < 200 && !site.dead; i++) stepGame(state);
    expect(site.dead).toBe(true);
    expect(purse(state, 1)).toEqual(afterPlace);
  });

  it('refunds pro-rata for multi-segment wall lines and auto-reseeded / queued farm foundations', () => {
    const state = flatArena();
    // 4 stone wall segments at different construction progress values deleted in one command.
    const progresses = [0, 0.25, 0.5, 0.75];
    const walls: Entity[] = [];
    for (let i = 0; i < progresses.length; i++) {
      const w = placeFoundation(state, 'stone-wall', 1, { x: 50 + i, y: 50 });
      w.buildProgress = progresses[i];
      walls.push(w);
    }
    const wallStone = buildingRulesFor(state, 1, 'stone-wall').cost.stone;
    const expectedStone = progresses.reduce((sum, p) => sum + Math.floor(wallStone * (1 - p) + 1e-9), 0);
    const beforeWalls = purse(state, 1);
    expect(applyCommand(state, { kind: 'delete', player: 1, entityIds: walls.map(w => w.id) })).toEqual({ ok: true });
    expect(purse(state, 1)).toEqual({ ...beforeWalls, stone: beforeWalls.stone + expectedStone });

    // Pre-paid reseedQueue farm foundation cancelled before completion refunds wood pro-rata.
    const mill = state.entities.find(e => e.owner === 1 && e.kind === 'mill' && !e.dead)!;
    expect(applyCommand(state, { kind: 'queue-reseed', player: 1, buildingId: mill.id, count: 1 })).toEqual({ ok: true });
    const farmCost = buildingRulesFor(state, 1, 'farm').cost.wood;
    const worker = state.entities.find(e => e.owner === 1 && e.kind === 'villager' && !e.dead)!;
    const farmSpot = { x: 54, y: 60 };
    const oldFarm = placeFoundation(state, 'farm', 1, farmSpot);
    for (let i = 0; i < 600 && oldFarm.buildProgress !== undefined; i++) stepGame(state);
    expect(oldFarm.buildProgress).toBeUndefined();
    oldFarm.amount = 1;
    expect(applyCommand(state, { kind: 'order', player: 1, entityIds: [worker.id], target: oldFarm.position, targetId: oldFarm.id })).toEqual({ ok: true });

    let reseeded: Entity | undefined;
    for (let i = 0; i < 400; i++) {
      stepGame(state);
      reseeded = state.entities.find(e => e.kind === 'farm' && !e.dead && e.id !== oldFarm.id);
      if (reseeded) break;
    }
    expect(reseeded).toBeDefined();
    expect(playerFor(state, 1).reseedQueue).toBeUndefined();
    reseeded!.buildProgress = 0.5;
    const beforeFarmCancel = purse(state, 1);
    expect(applyCommand(state, { kind: 'delete', player: 1, entityIds: [reseeded!.id] })).toEqual({ ok: true });
    expect(playerFor(state, 1).wood).toBe(beforeFarmCancel.wood + Math.floor(farmCost * 0.5));
  });

  it('refunds exact civ-discounted costs (Britons Castle TC wood, Inca Castle/Tower/Wall stone) with zero duplication exploit', () => {
    const state = flatArena(makeFallbackCivRules(), { 1: 'britons', 2: 'incas' });
    // Britons Castle-Age TC costs 138 wood, 100 stone (50% wood discount off 275).
    const tcCost = buildingRulesFor(state, 1, 'town-center').cost;
    expect(tcCost).toEqual({ food: 0, wood: 138, gold: 0, stone: 100 });
    const startP1 = purse(state, 1);
    for (let cycle = 0; cycle < 5; cycle++) {
      const site = placeFoundation(state, 'town-center', 1, { x: 56, y: 50 });
      expect(purse(state, 1)).toEqual(subCost(startP1, tcCost));
      expect(applyCommand(state, { kind: 'delete', player: 1, entityIds: [site.id] })).toEqual({ ok: true });
      expect(purse(state, 1)).toEqual(startP1);
    }
    // Partial cancel on Britons discounted TC at 25%, 50%, 75%.
    for (const [progress, expectedWood, expectedStone] of [
      [0.25, 103, 75],
      [0.5, 69, 50],
      [0.75, 34, 25],
    ] as const) {
      const site = placeFoundation(state, 'town-center', 1, { x: 56, y: 50 });
      const after = purse(state, 1);
      site.buildProgress = progress;
      expect(applyCommand(state, { kind: 'delete', player: 1, entityIds: [site.id] })).toEqual({ ok: true });
      expect(playerFor(state, 1).wood).toBe(after.wood + expectedWood);
      expect(playerFor(state, 1).stone).toBe(after.stone + expectedStone);
    }

    // Inca Castle costs 553 stone (-15% off 650), Watch Tower costs 106 stone (-15% off 125).
    const incaCastleCost = buildingRulesFor(state, 2, 'castle').cost;
    const incaTowerCost = buildingRulesFor(state, 2, 'watch-tower').cost;
    expect(incaCastleCost.stone).toBe(553);
    expect(incaTowerCost.stone).toBe(106);
    const startP2 = purse(state, 2);
    for (const kind of ['castle', 'watch-tower'] as const) {
      const cost = buildingRulesFor(state, 2, kind).cost;
      for (let cycle = 0; cycle < 3; cycle++) {
        const site = placeFoundation(state, kind, 2, { x: 66, y: 50 });
        expect(purse(state, 2)).toEqual(subCost(startP2, cost));
        expect(applyCommand(state, { kind: 'delete', player: 2, entityIds: [site.id] })).toEqual({ ok: true });
        expect(purse(state, 2)).toEqual(startP2);
      }
    }

    // Placing a Feudal-Age Britons TC (275 wood) and advancing to Castle Age (138 wood) before cancelling
    // refunds at most the effective discounted cost (never creates resources).
    const ageState = flatArena(makeFallbackCivRules(), { 1: 'britons', 2: 'incas' });
    playerFor(ageState, 1).age = 1;
    playerFor(ageState, 1).researched = [];
    activateAutomaticTechnologies(ageState);
    const startTc = ageState.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    expect(applyCommand(ageState, { kind: 'delete', player: 1, entityIds: [startTc.id] })).toEqual({ ok: true });
    expect(buildingRulesFor(ageState, 1, 'town-center').cost.wood).toBe(275);
    const beforeFeudal = purse(ageState, 1);
    const feudalSite = placeFoundation(ageState, 'town-center', 1, { x: 56, y: 50 });
    expect(playerFor(ageState, 1).wood).toBe(beforeFeudal.wood - 275);
    playerFor(ageState, 1).age = 2;
    activateAutomaticTechnologies(ageState);
    expect(buildingRulesFor(ageState, 1, 'town-center').cost.wood).toBe(138);
    expect(applyCommand(ageState, { kind: 'delete', player: 1, entityIds: [feudalSite.id] })).toEqual({ ok: true });
    expect(playerFor(ageState, 1).wood).toBe(beforeFeudal.wood - 275 + 138);
    expect(playerFor(ageState, 1).wood).toBeLessThanOrEqual(beforeFeudal.wood);
  });

  it('preserves JSON save/load and recorded replay determinism across mid-construction cancellation', async () => {
    const state = flatArena();
    const site = placeFoundation(state, 'barracks', 1, { x: 54, y: 50 });
    for (let i = 0; i < 600 && (site.buildProgress ?? 1) < 0.35; i++) stepGame(state);
    expect(site.buildProgress).toBeGreaterThan(0.3);
    expect(site.buildProgress).toBeLessThan(0.9);

    const saved = JSON.parse(JSON.stringify(state)) as GameState;
    const cancelCmd: Command = { kind: 'delete', player: 1, entityIds: [site.id] };
    expect(applyCommand(state, cancelCmd)).toEqual({ ok: true });
    expect(applyCommand(saved, cancelCmd)).toEqual({ ok: true });
    for (let i = 0; i < 20; i++) {
      stepGame(state);
      stepGame(saved);
    }
    expect(purse(saved, 1)).toEqual(purse(state, 1));
    expect(checksumState(saved)).toBe(checksumState(state));

    // Full headless runMatch + replayRecord with build -> partial build -> cancel.
    const offsets = [
      { dx: 5, dy: 0 }, { dx: -5, dy: 0 }, { dx: 0, dy: 5 }, { dx: 0, dy: -5 },
      { dx: 5, dy: 5 }, { dx: -5, dy: 5 }, { dx: 5, dy: -5 }, { dx: -5, dy: -5 },
    ];
    let offsetIndex = 0;
    let cancelled = false;
    let siteId: number | undefined;
    let woodAtCancel = 0;
    let woodAfterCancel: number | undefined;
    const builderAgent: Strategy = {
      decide({ observation: obs }) {
        const existingHouse = obs.entities.find(e => e.owner === 1 && e.kind === 'house' && e.buildProgress !== undefined);
        if (!cancelled && !existingHouse && offsetIndex < offsets.length) {
          const worker = obs.entities.find(e => e.owner === 1 && e.kind === 'villager');
          const tc = obs.entities.find(e => e.owner === 1 && e.kind === 'town-center');
          if (!worker || !tc) return [];
          const { dx, dy } = offsets[offsetIndex++];
          return [{ kind: 'build', player: 1, builderIds: [worker.id], building: 'house', target: { x: tc.x + dx, y: tc.y + dy } }];
        }
        if (!cancelled && existingHouse && existingHouse.buildProgress! >= 0.25) {
          cancelled = true;
          siteId = existingHouse.id;
          woodAtCancel = obs.wood;
          return [{ kind: 'delete', player: 1, entityIds: [existingHouse.id] }];
        }
        if (cancelled && woodAfterCancel === undefined) {
          woodAfterCancel = obs.wood;
        }
        return [];
      },
    };
    const idleAgent: Strategy = { decide: () => [] };
    const { record, result } = await runMatch(
      { version: MATCH_FORMAT_VERSION, seed: 446, maxTimeSeconds: 40, decideIntervalSeconds: 0.5 },
      { 1: builderAgent, 2: idleAgent },
      FALLBACK_RULES,
    );
    expect(cancelled).toBe(true);
    expect(siteId).toBeDefined();
    expect(woodAfterCancel).toBeDefined();
    expect(woodAfterCancel!).toBeGreaterThan(woodAtCancel);
    expect(woodAfterCancel!).toBeLessThan(woodAtCancel + FALLBACK_RULES.buildings.house.cost.wood);
    expect(record.commands.some(c => c.command.kind === 'delete')).toBe(true);
    const replayed = replayRecord(record, FALLBACK_RULES);
    expect(replayed.ok).toBe(true);
    expect(replayed.checked).toBe(record.checksums.length);
    expect(replayed.checked).toBeGreaterThan(0);
    expect(result.players[1].wood).toBe(woodAfterCancel);
  });

  describe.skipIf(!ownedRules)('owned DAT rules (Britons + Incas)', () => {
    it('refunds exact DAT discounted costs for Britons TC, Inca Castle/Tower/Stone Wall, and Inca Settlement', () => {
      const state = flatArena(ownedRules!, { 1: 'britons', 2: 'incas' }, 447);
      // Britons Castle/Imperial TC wood discount: 138 wood, 100 stone.
      const britonTcCost = buildingRulesFor(state, 1, 'town-center').cost;
      expect(britonTcCost.wood).toBe(138);
      expect(britonTcCost.stone).toBe(100);
      const beforeP1 = purse(state, 1);
      const britonTc = placeFoundation(state, 'town-center', 1, { x: 56, y: 50 });
      expect(purse(state, 1)).toEqual(subCost(beforeP1, britonTcCost));
      britonTc.buildProgress = 0.5;
      expect(applyCommand(state, { kind: 'delete', player: 1, entityIds: [britonTc.id] })).toEqual({ ok: true });
      expect(playerFor(state, 1).wood).toBe(beforeP1.wood - 138 + 69);
      expect(playerFor(state, 1).stone).toBe(beforeP1.stone - 100 + 50);

      // Inca Settlement (100 wood), Castle (553 stone), Watch Tower (106 stone), Stone Wall (4 stone).
      for (const [idx, kind] of (['settlement', 'castle', 'watch-tower', 'stone-wall'] as const).entries()) {
        const cost = buildingRulesFor(state, 2, kind).cost;
        const before = purse(state, 2);
        const site = placeFoundation(state, kind, 2, { x: 56 + idx * 8, y: 64 });
        expect(purse(state, 2), `owned inca ${kind} paid`).toEqual(subCost(before, cost));
        expect(applyCommand(state, { kind: 'delete', player: 2, entityIds: [site.id] })).toEqual({ ok: true });
        expect(purse(state, 2), `owned inca ${kind} 0% refund`).toEqual(before);

        const half = placeFoundation(state, kind, 2, { x: 56 + idx * 8, y: 74 });
        const afterHalf = purse(state, 2);
        half.buildProgress = 0.5;
        expect(applyCommand(state, { kind: 'delete', player: 2, entityIds: [half.id] })).toEqual({ ok: true });
        expect(purse(state, 2), `owned inca ${kind} 50% refund`).toEqual({
          food: afterHalf.food + Math.floor(cost.food * 0.5),
          wood: afterHalf.wood + Math.floor(cost.wood * 0.5),
          gold: afterHalf.gold + Math.floor(cost.gold * 0.5),
          stone: afterHalf.stone + Math.floor(cost.stone * 0.5),
        });
      }
    });
  });
});
