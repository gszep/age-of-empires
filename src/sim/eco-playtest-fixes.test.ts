import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { playerFor, visibilityFor } from './army-teams';
import { checksumState } from './checksum';
import { synchronizationHash } from '../shared/checksum';
import { FALLBACK_RULES, TICKS_PER_SECOND, rulesFromManifest, type ContentManifest, type GameRules } from './data';
import { addNode, applyCommand, createGame, stepGame } from './game';
import type { BuildingKind, Entity, GameState, PlayerId, Point, UnitKind } from './types';
import { updateVisibility } from './visibility';
import { classifyRallyDestination } from '../view/rally-overlay';
import { rallyFlagPosition } from '../view/selection';

const manifestPath = 'public/imported/aoe2/manifest.json';
const importedManifest: ContentManifest | undefined = existsSync(manifestPath)
  ? JSON.parse(readFileSync(manifestPath, 'utf8')) as ContentManifest
  : undefined;
const importedRules = importedManifest ? rulesFromManifest(importedManifest) : undefined;

/** Compact synthetic Inca + Britons ruleset with Settlement and Llama (`dat-unit-305`)
 * so every test runs cleanly even without the owned manifest on disk. */
function syntheticIncaRules(): GameRules {
  const civilization = { ...structuredClone(FALLBACK_RULES.civilization), key: 'britons' };
  const baseEntity = { hitPoints: 600, collision: [1, 1] as [number, number], lineOfSight: 6 };
  const buildings = Object.fromEntries(([
    ['town-center', 109], ['mill', 68], ['lumber-camp', 562], ['mining-camp', 584], ['farm', 50],
  ] as const).map(([kind, id]) => {
    const r = FALLBACK_RULES.buildings[kind];
    return [kind, {
      ...baseEntity,
      id,
      category: 'building',
      hitPoints: r.hp,
      collision: [r.radius, r.radius] as [number, number],
      cost: r.cost,
      lineOfSight: r.lineOfSight,
      popSupport: r.popSupport,
      accepts: r.accepts,
      passable: r.passable,
      ...(r.farmAmount !== undefined ? { storage: { food: r.farmAmount } } : {}),
      build: { builderId: 118, seconds: r.buildSeconds },
    }];
  }));
  const llama = {
    id: 305,
    category: 'animal' as const,
    class: 58,
    hitPoints: 7,
    collision: [0.3, 0.3] as [number, number],
    lineOfSight: 3,
    speedTilesPerSecond: 0.7,
    storage: { food: 100 },
    foodDecayPerSecond: 0.25,
  };
  const incaEntities = {
    ...buildings,
    'dat-unit-305': llama,
    settlement: {
      ...baseEntity,
      id: 2556,
      category: 'building',
      hitPoints: 1000,
      collision: [1.5, 1.5] as [number, number],
      cost: { wood: 125 },
      build: { builderId: 118, seconds: 40, button: 2 },
      popSupport: 5,
      accepts: ['food', 'wood', 'gold', 'stone'] as ('food' | 'wood' | 'gold' | 'stone')[],
    },
    ...Object.fromEntries(([
      ['forager', 'food'], ['farmer', 'food'], ['hunter', 'food'], ['shepherd', 'food'],
      ['lumberjack', 'wood'], ['goldminer', 'gold'], ['stonemason', 'stone'],
    ] as const).map(([task, resource]) => [`villager-${task}`, {
      ...baseEntity,
      gather: { resource, ratePerSecond: 0.5, capacity: 10, dropSites: [109, 2556] },
    }])),
  };
  return rulesFromManifest({
    civilization,
    entities: { 'dat-unit-305': llama },
    civilizations: {
      incas: {
        civilization: {
          ...civilization,
          key: 'incas',
          unavailable: { buildings: [68, 562, 584], units: [], technologies: [] },
        },
        entities: incaEntities,
      },
    },
  });
}

function flatArena(
  seed: number,
  rules: GameRules = FALLBACK_RULES,
  civilizations?: Record<1 | 2, string>,
) {
  const state = createGame(seed, rules, civilizations);
  const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
  const enemyTc = state.entities.find(e => e.owner === 2 && e.kind === 'town-center')!;
  const villagers = state.entities.filter(e => e.owner === 1 && e.kind === 'villager');
  state.entities = [tc, enemyTc, ...villagers];
  state.terrain.fill(0);
  state.elevation.fill(0);
  tc.position = { x: 30, y: 30 };
  enemyTc.position = { x: 95, y: 95 };
  playerFor(state, 1).food = 1000;
  playerFor(state, 1).wood = 1000;
  playerFor(state, 1).gold = 1000;
  playerFor(state, 1).stone = 1000;
  playerFor(state, 1).populationCap = 40;
  updateVisibility(state);
  return { state, tc, enemyTc, villagers };
}

function spawnVillager(state: GameState, owner: PlayerId, position: Point): Entity {
  const rule = state.rules.units.villager;
  const v: Entity = {
    id: state.nextId++,
    kind: 'villager',
    owner,
    position: { ...position },
    hp: rule.hp,
    maxHp: rule.hp,
    radius: rule.radius,
    activity: 'idle',
    order: { kind: 'idle' },
  };
  state.entities.push(v);
  return v;
}

function spawnHerdable(
  state: GameState,
  kind: UnitKind,
  owner: Entity['owner'],
  position: Point,
  amount = 100,
): Entity {
  const civRules = owner === 0 ? state.rules : (state.rules.civilizations?.[playerFor(state, owner).civilization] ?? state.rules);
  const rule = civRules.units[kind] ?? state.rules.units[kind];
  const entity: Entity = {
    id: state.nextId++,
    kind,
    owner,
    position: { ...position },
    hp: rule.hp,
    maxHp: rule.hp,
    radius: rule.radius,
    resourceKind: 'food',
    amount,
    activity: 'idle',
    order: { kind: 'idle' },
  };
  state.entities.push(entity);
  return entity;
}

function spawnBuilding(
  state: GameState,
  kind: BuildingKind,
  owner: PlayerId,
  position: Point,
  buildProgress?: number,
): Entity {
  const civRules = state.rules.civilizations?.[playerFor(state, owner).civilization] ?? state.rules;
  const rule = civRules.buildings[kind] ?? state.rules.buildings[kind];
  const entity: Entity = {
    id: state.nextId++,
    kind,
    owner,
    position: { ...position },
    hp: buildProgress === undefined ? rule.hp : Math.max(1, Math.round(rule.hp * buildProgress)),
    maxHp: rule.hp,
    radius: rule.radius,
    ...(rule.footprint ? { footprint: { ...rule.footprint } } : {}),
    ...(buildProgress !== undefined ? { buildProgress } : {}),
    ...(kind === 'farm' && buildProgress === undefined ? { resourceKind: 'food' as const, amount: rule.farmAmount ?? 175 } : {}),
    activity: 'idle',
    order: { kind: 'idle' },
  };
  state.entities.push(entity);
  return entity;
}

function trainAndWaitVillager(state: GameState, tc: Entity): Entity {
  const before = new Set(state.entities.map(e => e.id));
  expect(applyCommand(state, { kind: 'train', player: 1, buildingId: tc.id, unit: 'villager' })).toEqual({ ok: true });
  const limit = Math.round(state.rules.units.villager.trainSeconds * TICKS_PER_SECOND) + 40;
  for (let i = 0; i < limit; i++) {
    stepGame(state);
    const spawned = state.entities.find(e => !before.has(e.id) && e.owner === 1 && e.kind === 'villager' && !e.dead);
    if (spawned) return spawned;
  }
  throw new Error('villager did not spawn');
}

function runUntil(state: GameState, maxTicks: number, predicate: () => boolean): boolean {
  for (let i = 0; i < maxTicks; i++) {
    if (predicate()) return true;
    stepGame(state);
  }
  return predicate();
}

describe('#429 — shepherd continuation & TC sheep rally persistence', () => {
  it('continues Britons shepherds (including a walking co-shepherd) onto the next carcass then live sheep', () => {
    const { state, tc, villagers } = flatArena(4291);
    const [v1, v2, v3] = villagers;
    const sheep1 = spawnHerdable(state, 'sheep', 1, { x: tc.position.x + 3.5, y: tc.position.y }, 4);
    const sheepCarcass = spawnHerdable(state, 'sheep', 1, { x: tc.position.x + 6.5, y: tc.position.y + 1 }, 60);
    sheepCarcass.dead = true;
    sheepCarcass.hp = 0;
    sheepCarcass.decayTicks = 600;
    const sheepLive = spawnHerdable(state, 'sheep', 1, { x: tc.position.x + 4.5, y: tc.position.y + 1 }, 100);

    // v1 and v2 stand beside sheep1; v3 walks in from further away so sheep1 depletes
    // and expires before v3 ever harvests a single tick from it.
    v1.position = { x: sheep1.position.x - 0.3, y: sheep1.position.y };
    v2.position = { x: sheep1.position.x + 0.3, y: sheep1.position.y };
    v3.position = { x: tc.position.x - 4, y: tc.position.y + 4 };
    updateVisibility(state);

    expect(applyCommand(state, {
      kind: 'order', player: 1, entityIds: [v1.id, v2.id, v3.id],
      target: sheep1.position, targetId: sheep1.id,
    })).toEqual({ ok: true });

    // Slaughter and deplete sheep1 completely (including sweep out of state.entities).
    expect(runUntil(state, 400, () => !state.entities.some(e => e.id === sheep1.id))).toBe(true);
    // Step a couple more ticks so any walking shepherd transitions cleanly.
    for (let i = 0; i < 10; i++) stepGame(state);

    // All 3 villagers — including v3 who never reached sheep1 — must prioritize the open carcass first!
    for (const v of [v1, v2, v3]) {
      expect(v.order).toEqual({ kind: 'gather', targetId: sheepCarcass.id });
    }
    expect(sheepLive.dead).toBeFalsy();

    // Now deplete the carcass: all 3 villagers must continue onto the live sheep and bank food.
    sheepCarcass.amount = 2;
    const foodBefore = playerFor(state, 1).food;
    expect(runUntil(state, 1200, () => sheepLive.dead === true && playerFor(state, 1).food > foodBefore)).toBe(true);
    for (const v of [v1, v2, v3]) {
      expect(v.order).toEqual({ kind: 'gather', targetId: sheepLive.id });
    }
  });

  const incaRulesCases: readonly (readonly [string, GameRules])[] = [
    ['synthetic', syntheticIncaRules()],
    ...(importedRules ? ([['imported', importedRules]] as const) : []),
  ];
  it.each(incaRulesCases)('continues Inca shepherds across Llama <-> Sheep family in both directions (%s rules)', (_label, rules) => {
    // Direction 1: Inca Llama (`dat-unit-305`) -> owned Sheep (ignoring a closer berry bush!)
    {
      const { state, tc, villagers } = flatArena(4292, rules, { 1: 'incas', 2: 'britons' });
      const v1 = villagers[0];
      const llama = spawnHerdable(state, 'dat-unit-305' as UnitKind, 1, { x: tc.position.x + 3.5, y: tc.position.y }, 3);
      const closerBerry = addNode(state, 'berries', { x: llama.position.x + 1.5, y: llama.position.y });
      const sheep = spawnHerdable(state, 'sheep', 1, { x: llama.position.x + 4, y: llama.position.y + 1 }, 100);
      v1.position = { x: llama.position.x - 0.2, y: llama.position.y };
      updateVisibility(state);

      expect(applyCommand(state, {
        kind: 'order', player: 1, entityIds: [v1.id], target: llama.position, targetId: llama.id,
      })).toEqual({ ok: true });

      expect(runUntil(state, 600, () => (llama.amount ?? 0) <= 0 && v1.order.kind === 'gather' && v1.order.targetId === sheep.id)).toBe(true);
      expect(closerBerry.amount).toBe(state.rules.nodes.berries.amount);
      expect(runUntil(state, 600, () => sheep.dead === true)).toBe(true);
    }

    // Direction 2: owned Sheep -> Inca Llama (`dat-unit-305`)
    {
      const { state, tc, villagers } = flatArena(4293, rules, { 1: 'incas', 2: 'britons' });
      const v1 = villagers[0];
      const sheep = spawnHerdable(state, 'sheep', 1, { x: tc.position.x + 3.5, y: tc.position.y }, 3);
      const llama = spawnHerdable(state, 'dat-unit-305' as UnitKind, 1, { x: sheep.position.x + 3.5, y: sheep.position.y }, 100);
      v1.position = { x: sheep.position.x - 0.2, y: sheep.position.y };
      updateVisibility(state);

      expect(applyCommand(state, {
        kind: 'order', player: 1, entityIds: [v1.id], target: sheep.position, targetId: sheep.id,
      })).toEqual({ ok: true });

      expect(runUntil(state, 600, () => (sheep.amount ?? 0) <= 0 && v1.order.kind === 'gather' && v1.order.targetId === llama.id)).toBe(true);
      expect(runUntil(state, 600, () => llama.dead === true)).toBe(true);
    }

    // Non-regression (#21): a forager finishing berries must NOT wander onto an owned live Llama or Sheep.
    {
      const { state, tc, villagers } = flatArena(4294, rules, { 1: 'incas', 2: 'britons' });
      const v1 = villagers[0];
      const berry = addNode(state, 'berries', { x: tc.position.x + 4, y: tc.position.y });
      berry.amount = 2;
      const llama = spawnHerdable(state, 'dat-unit-305' as UnitKind, 1, { x: berry.position.x + 2, y: berry.position.y }, 100);
      v1.position = { x: berry.position.x - 0.9, y: berry.position.y };
      updateVisibility(state);

      expect(applyCommand(state, {
        kind: 'order', player: 1, entityIds: [v1.id], target: berry.position, targetId: berry.id,
      })).toEqual({ ok: true });

      expect(runUntil(state, 1200, () => (berry.amount ?? 0) <= 0 && v1.order.kind === 'idle')).toBe(true);
      expect(llama.dead).toBeFalsy();
      expect(llama.amount).toBe(100);
    }
  });

  it('keeps TC sheep rally pinned onto the next owned herdable/carcass when the rallied sheep depletes and stays deterministic across JSON', () => {
    const runScenario = (roundTrip: boolean) => {
      const { state, tc, villagers } = flatArena(4295);
      const shepherd = villagers[0];
      state.entities = state.entities.filter(e => e.kind === 'town-center' || e.id === shepherd.id);

      const sheep1 = spawnHerdable(state, 'sheep', 1, { x: tc.position.x + 3.5, y: tc.position.y }, 5);
      const sheep2 = spawnHerdable(state, 'sheep', 1, { x: tc.position.x - 3.5, y: tc.position.y + 1 }, 100);
      shepherd.position = { x: sheep1.position.x - 0.2, y: sheep1.position.y };
      updateVisibility(state);

      expect(applyCommand(state, {
        kind: 'rally', player: 1, buildingId: tc.id, target: sheep1.position, targetId: sheep1.id,
      })).toEqual({ ok: true });
      expect(classifyRallyDestination(state, 1, tc).kind).toBe('gather');

      // Slaughter sheep1: while carcass still has food, rally stays on sheep1 with gather styling.
      expect(applyCommand(state, {
        kind: 'order', player: 1, entityIds: [shepherd.id], target: sheep1.position, targetId: sheep1.id,
      })).toEqual({ ok: true });
      stepGame(state);
      expect(sheep1.dead).toBe(true);
      expect(tc.rally?.targetId).toBe(sheep1.id);
      expect(classifyRallyDestination(state, 1, tc).kind).toBe('gather');
      expect(rallyFlagPosition(state, 1, tc)).toEqual(sheep1.position);

      // Run until sheep1 depletes completely.
      expect(runUntil(state, 500, () => (sheep1.amount ?? 0) <= 0)).toBe(true);
      stepGame(state);

      // TC rally must have retargeted onto sheep2 with gather styling and flag pinned to sheep2!
      expect(tc.rally).toEqual({ target: sheep2.position, targetId: sheep2.id });
      expect(rallyFlagPosition(state, 1, tc)).toEqual(sheep2.position);
      expect(classifyRallyDestination(state, 1, tc).kind).toBe('gather');

      const active = roundTrip ? JSON.parse(JSON.stringify(state)) as GameState : state;
      const activeTc = active.entities.find(e => e.id === tc.id)!;
      const activeSheep2 = active.entities.find(e => e.id === sheep2.id)!;

      const fresh = trainAndWaitVillager(active, activeTc);
      expect(fresh.order).toEqual({ kind: 'gather', targetId: activeSheep2.id });
      const foodAfterTrain = playerFor(active, 1).food;
      expect(runUntil(active, 1500, () => activeSheep2.dead === true && playerFor(active, 1).food > foodAfterTrain)).toBe(true);
      return { hash: checksumState(active), food: playerFor(active, 1).food };
    };

    const direct = runScenario(false);
    const restored = runScenario(true);
    expect(restored).toEqual(direct);
  });

  it('retargets Inca TC rally from a depleted Llama (`dat-unit-305`) onto an owned Sheep', () => {
    const rules = importedRules ?? syntheticIncaRules();
    const { state, tc, villagers } = flatArena(4296, rules, { 1: 'incas', 2: 'britons' });
    state.entities = state.entities.filter(e => e.kind === 'town-center' || e.id === villagers[0].id);
    const llama = spawnHerdable(state, 'dat-unit-305' as UnitKind, 1, { x: tc.position.x + 3.5, y: tc.position.y }, 2);
    const sheep = spawnHerdable(state, 'sheep', 1, { x: tc.position.x + 5.5, y: tc.position.y + 1 }, 100);
    villagers[0].position = { x: llama.position.x - 0.2, y: llama.position.y };
    updateVisibility(state);

    expect(applyCommand(state, {
      kind: 'rally', player: 1, buildingId: tc.id, target: llama.position, targetId: llama.id,
    })).toEqual({ ok: true });
    expect(applyCommand(state, {
      kind: 'order', player: 1, entityIds: [villagers[0].id], target: llama.position, targetId: llama.id,
    })).toEqual({ ok: true });

    expect(runUntil(state, 500, () => tc.rally?.targetId === sheep.id)).toBe(true);
    expect(classifyRallyDestination(state, 1, tc).kind).toBe('gather');

    const fresh = trainAndWaitVillager(state, tc);
    expect(fresh.order).toEqual({ kind: 'gather', targetId: sheep.id });
  });

  it('retargets TC sheep rally onto an open carcass before a closer live sheep, and gates off on pre-v20 replays', () => {
    const { state, tc } = flatArena(4297);
    const sheep1 = spawnHerdable(state, 'sheep', 1, { x: tc.position.x + 3.5, y: tc.position.y }, 0);
    sheep1.dead = true;
    sheep1.hp = 0;
    sheep1.decayTicks = 20;
    const closerLive = spawnHerdable(state, 'sheep', 1, { x: tc.position.x + 4.5, y: tc.position.y }, 100);
    const openCarcass = spawnHerdable(state, 'sheep', 1, { x: tc.position.x + 7.5, y: tc.position.y + 1 }, 60);
    openCarcass.dead = true;
    openCarcass.hp = 0;
    openCarcass.decayTicks = 600;
    updateVisibility(state);

    // Stage rally on sheep1 before it depletes, then deplete and step once:
    sheep1.amount = 10;
    expect(applyCommand(state, {
      kind: 'rally', player: 1, buildingId: tc.id, target: sheep1.position, targetId: sheep1.id,
    })).toEqual({ ok: true });
    sheep1.amount = 0;
    stepGame(state);

    expect(tc.rally).toEqual({ target: openCarcass.position, targetId: openCarcass.id });
    expect(closerLive.dead).toBeFalsy();

    // Legacy pre-v20 gating: without solidResourceVersion >= 2, rally does NOT retarget.
    const legacy = flatArena(4298);
    legacy.state.solidResourceVersion = 1;
    const lSheep1 = spawnHerdable(legacy.state, 'sheep', 1, { x: legacy.tc.position.x + 3.5, y: legacy.tc.position.y }, 10);
    spawnHerdable(legacy.state, 'sheep', 1, { x: legacy.tc.position.x + 4.5, y: legacy.tc.position.y }, 100);
    updateVisibility(legacy.state);
    expect(applyCommand(legacy.state, {
      kind: 'rally', player: 1, buildingId: legacy.tc.id, target: lSheep1.position, targetId: lSheep1.id,
    })).toEqual({ ok: true });
    lSheep1.dead = true;
    lSheep1.hp = 0;
    lSheep1.amount = 0;
    lSheep1.decayTicks = 20;
    stepGame(legacy.state);
    expect(legacy.tc.rally?.targetId).toBe(lSheep1.id);
  });
});

describe('#430 — auto-gather after finishing drop-off buildings (Inca Settlement / TC / walking co-builders)', () => {
  it.each([
    ['tree', 'wood'],
    ['gold', 'gold'],
    ['stone', 'stone'],
    ['berries', 'food'],
    ['farm', 'food'],
  ] as const)('Inca Settlement builders automatically gather and bank nearby %s', (kind, resource) => {
    const rules = importedRules ?? syntheticIncaRules();
    const { state, tc, villagers } = flatArena(4301, rules, { 1: 'incas', 2: 'britons' });
    const sitePos = { x: tc.position.x + 12, y: tc.position.y };
    const settlement = spawnBuilding(state, 'settlement', 1, sitePos, 0.999);
    const target = kind === 'farm'
      ? spawnBuilding(state, 'farm', 1, { x: sitePos.x + 4, y: sitePos.y })
      : addNode(state, kind, { x: sitePos.x + 3.5, y: sitePos.y });

    for (const v of villagers) v.position = { x: sitePos.x - 1.5, y: sitePos.y };
    updateVisibility(state);

    expect(applyCommand(state, {
      kind: 'order', player: 1, entityIds: villagers.map(v => v.id),
      target: settlement.position, targetId: settlement.id,
    })).toEqual({ ok: true });
    stepGame(state);
    expect(settlement.buildProgress).toBeUndefined();

    if (kind === 'farm') {
      expect(villagers.filter(v => v.order.kind === 'gather' && v.order.targetId === target.id)).toHaveLength(1);
    } else {
      expect(villagers.every(v => v.order.kind === 'gather' && v.order.targetId === target.id)).toBe(true);
    }

    const before = playerFor(state, 1)[resource];
    expect(runUntil(state, 1800, () => playerFor(state, 1)[resource] > before)).toBe(true);
  });

  it('Inca Settlement picks the closest matching resource across types and excludes animals/fish (#79)', () => {
    const rules = importedRules ?? syntheticIncaRules();
    // Closest choice between wood (dist 6) and gold (dist 3) -> gold.
    {
      const { state, tc, villagers } = flatArena(4302, rules, { 1: 'incas', 2: 'britons' });
      const sitePos = { x: tc.position.x + 12, y: tc.position.y };
      const settlement = spawnBuilding(state, 'settlement', 1, sitePos, 0.999);
      addNode(state, 'tree', { x: sitePos.x + 6.5, y: sitePos.y });
      const gold = addNode(state, 'gold', { x: sitePos.x + 3.5, y: sitePos.y });
      for (const v of villagers) v.position = { x: sitePos.x + 1.6, y: sitePos.y };
      updateVisibility(state);

      expect(applyCommand(state, {
        kind: 'order', player: 1, entityIds: villagers.map(v => v.id),
        target: settlement.position, targetId: settlement.id,
      })).toEqual({ ok: true });
      stepGame(state);
      expect(settlement.buildProgress).toBeUndefined();
      expect(villagers.every(v => v.order.kind === 'gather' && v.order.targetId === gold.id)).toBe(true);
    }

    // Animals and fish must still be excluded after a Settlement completes.
    {
      const { state, tc, villagers } = flatArena(4303, rules, { 1: 'incas', 2: 'britons' });
      const sitePos = { x: tc.position.x + 12, y: tc.position.y };
      const settlement = spawnBuilding(state, 'settlement', 1, sitePos, 0.999);
      spawnHerdable(state, 'sheep', 1, { x: sitePos.x + 3, y: sitePos.y }, 100);
      spawnHerdable(state, 'dat-unit-305' as UnitKind, 1, { x: sitePos.x + 3, y: sitePos.y + 1 }, 100);
      addNode(state, 'shore-fish', { x: sitePos.x + 3, y: sitePos.y - 1 });
      for (const v of villagers) v.position = { x: sitePos.x + 1.6, y: sitePos.y };
      updateVisibility(state);

      expect(applyCommand(state, {
        kind: 'order', player: 1, entityIds: villagers.map(v => v.id),
        target: settlement.position, targetId: settlement.id,
      })).toEqual({ ok: true });
      stepGame(state);
      expect(settlement.buildProgress).toBeUndefined();
      expect(villagers.every(v => v.order.kind === 'idle')).toBe(true);
    }
  });

  it('Town Center builders automatically start gathering nearby resources after completion', () => {
    const { state, tc, villagers } = flatArena(4304);
    playerFor(state, 1).age = 2;
    const sitePos = { x: tc.position.x + 18, y: tc.position.y };
    const newTc = spawnBuilding(state, 'town-center', 1, sitePos, 0.999);
    const gold = addNode(state, 'gold', { x: sitePos.x + 4.5, y: sitePos.y });
    for (const v of villagers) v.position = { x: sitePos.x + 2.2, y: sitePos.y };
    updateVisibility(state);

    expect(applyCommand(state, {
      kind: 'order', player: 1, entityIds: villagers.map(v => v.id),
      target: newTc.position, targetId: newTc.id,
    })).toEqual({ ok: true });
    expect(runUntil(state, 10, () => newTc.buildProgress === undefined)).toBe(true);
    expect(villagers.every(v => v.order.kind === 'gather' && v.order.targetId === gold.id)).toBe(true);

    const before = playerFor(state, 1).gold;
    expect(runUntil(state, 1500, () => playerFor(state, 1).gold > before)).toBe(true);
  });

  it('includes walking co-builders (`activity === moving`) when a drop-off finishes, while leaving distant builders idle', () => {
    const rules = importedRules ?? syntheticIncaRules();
    const { state, tc, villagers } = flatArena(4305, rules, { 1: 'incas', 2: 'britons' });
    const v4 = spawnVillager(state, 1, { x: tc.position.x - 4, y: tc.position.y });
    const allBuilders = [...villagers, v4];
    const sitePos = { x: tc.position.x + 12, y: tc.position.y };
    const settlement = spawnBuilding(state, 'settlement', 1, sitePos, 0.999);
    const tree = addNode(state, 'tree', { x: sitePos.x + 3.5, y: sitePos.y });

    // v1, v2 on-site (`building`); v3 walking up 4 tiles away (`moving`); v4 far away (16 tiles west -> outside autoContinueRange).
    villagers[0].position = { x: sitePos.x - 1.6, y: sitePos.y };
    villagers[1].position = { x: sitePos.x - 1.6, y: sitePos.y + 0.6 };
    villagers[2].position = { x: sitePos.x - 4.5, y: sitePos.y };
    v4.position = { x: sitePos.x - 16, y: sitePos.y };
    updateVisibility(state);

    expect(applyCommand(state, {
      kind: 'order', player: 1, entityIds: allBuilders.map(v => v.id),
      target: settlement.position, targetId: settlement.id,
    })).toEqual({ ok: true });
    stepGame(state);
    expect(settlement.buildProgress).toBeUndefined();

    // On-site builders AND nearby walking co-builder v3 gather the tree; distant v4 goes idle.
    expect(villagers[0].order).toEqual({ kind: 'gather', targetId: tree.id });
    expect(villagers[1].order).toEqual({ kind: 'gather', targetId: tree.id });
    expect(villagers[2].order).toEqual({ kind: 'gather', targetId: tree.id });
    expect(v4.order.kind).toBe('idle');
  });

  it('skips a sealed solid v20 interior pile and selects an outer standable pile after finishing a camp', () => {
    const { state, tc, villagers } = flatArena(4306);
    const sitePos = { x: tc.position.x + 12, y: tc.position.y };
    const camp = spawnBuilding(state, 'mining-camp', 1, sitePos, 0.999);
    const center = { x: sitePos.x + 5.5, y: sitePos.y + 0.5 };
    const sealed = addNode(state, 'gold', center);
    // Surround `sealed` with a dense 5x5 gold block so `solidWorkStanding` is false for `sealed`.
    for (let dy = -2; dy <= 2; dy++) {
      for (let dx = -2; dx <= 2; dx++) {
        if (dx === 0 && dy === 0) continue;
        addNode(state, 'gold', { x: center.x + dx, y: center.y + dy });
      }
    }
    for (const v of villagers) v.position = { x: sitePos.x + 1.2, y: sitePos.y + 0.5 };
    updateVisibility(state);

    expect(applyCommand(state, {
      kind: 'order', player: 1, entityIds: villagers.map(v => v.id),
      target: camp.position, targetId: camp.id,
    })).toEqual({ ok: true });
    stepGame(state);
    expect(camp.buildProgress).toBeUndefined();
    expect(villagers.every(v => v.order.kind === 'gather' && v.order.targetId !== sealed.id)).toBe(true);
  });
});

describe('#436 — multi-farm placement distributes villagers 1-per-farm', () => {
  function fourVillagerFarmArena(
    seed: number,
    rules: GameRules = FALLBACK_RULES,
    civilizations?: Record<1 | 2, string>,
    venue: 'mill' | 'settlement' = 'mill',
  ) {
    const { state, tc, villagers } = flatArena(seed, rules, civilizations);
    const v4 = spawnVillager(state, 1, { x: tc.position.x + 3, y: tc.position.y + 2 });
    const group = [...villagers, v4];
    group.forEach((v, i) => {
      v.position = { x: tc.position.x + 2.8, y: tc.position.y - 1.5 + i * 0.9 };
    });
    const dropVenue = spawnBuilding(state, venue, 1, { x: tc.position.x + 12, y: tc.position.y });
    visibilityFor(state, 1).explored.fill(1);
    visibilityFor(state, 1).visible.fill(1);
    updateVisibility(state);
    return { state, tc, group, dropVenue };
  }

  it('4 villagers Shift-queued on 4 farms distribute to 4 distinct farms with 0 idle', () => {
    const { state, tc, group } = fourVillagerFarmArena(4361);
    const builderIds = group.map(v => v.id);
    const spots: Point[] = [
      { x: tc.position.x + 3.5, y: tc.position.y - 2.5 },
      { x: tc.position.x + 3.5, y: tc.position.y + 0.5 },
      { x: tc.position.x + 3.5, y: tc.position.y + 3.5 },
      { x: tc.position.x - 3.5, y: tc.position.y + 0.5 },
    ];
    for (let i = 0; i < spots.length; i++) {
      expect(applyCommand(state, {
        kind: 'build', player: 1, builderIds, building: 'farm', target: spots[i], queue: i > 0,
      })).toEqual({ ok: true });
    }
    const farms = state.entities.filter(e => e.owner === 1 && e.kind === 'farm');
    expect(farms).toHaveLength(4);

    expect(runUntil(state, 3500, () =>
      farms.every(f => f.buildProgress === undefined)
      && group.every(v => v.order.kind === 'gather' && v.activity === 'gathering'),
    )).toBe(true);

    const assignedFarmIds = new Set(group.map(v => v.order.kind === 'gather' ? v.order.targetId : -1));
    expect(assignedFarmIds.size).toBe(4);
    for (const f of farms) expect(assignedFarmIds.has(f.id)).toBe(true);
    expect(group.filter(v => v.order.kind === 'idle')).toHaveLength(0);

    const foodBefore = playerFor(state, 1).food;
    expect(runUntil(state, 1000, () => playerFor(state, 1).food > foodBefore)).toBe(true);
  });

  it('4 villagers placing 4 non-touching farms around opposite sides of a TC without Shift distribute 1-per-farm with 0 idle', () => {
    const { state, tc, group } = fourVillagerFarmArena(4362);
    const builderIds = group.map(v => v.id);
    // 4 non-touching farms on N, S, E, W sides of the 4x4 TC (separated by the TC itself!).
    const spots: Point[] = [
      { x: tc.position.x, y: tc.position.y - 3.5 },
      { x: tc.position.x, y: tc.position.y + 3.5 },
      { x: tc.position.x + 3.5, y: tc.position.y },
      { x: tc.position.x - 3.5, y: tc.position.y },
    ];
    for (const spot of spots) {
      expect(applyCommand(state, {
        kind: 'build', player: 1, builderIds, building: 'farm', target: spot,
      })).toEqual({ ok: true });
    }
    const farms = state.entities.filter(e => e.owner === 1 && e.kind === 'farm');
    expect(farms).toHaveLength(4);

    expect(runUntil(state, 3500, () =>
      farms.every(f => f.buildProgress === undefined)
      && group.every(v => v.order.kind === 'gather'),
    )).toBe(true);

    const assignedFarmIds = new Set(group.map(v => v.order.kind === 'gather' ? v.order.targetId : -1));
    expect(assignedFarmIds.size).toBe(4);
    for (const f of farms) expect(assignedFarmIds.has(f.id)).toBe(true);
    expect(group.filter(v => v.order.kind === 'idle')).toHaveLength(0);
  });

  it('4 Inca villagers placing 4 non-touching farms around a Settlement without Shift distribute 1-per-farm with 0 idle', () => {
    const rules = importedRules ?? syntheticIncaRules();
    const { state, group, dropVenue } = fourVillagerFarmArena(4363, rules, { 1: 'incas', 2: 'britons' }, 'settlement');
    group.forEach((v, i) => {
      v.position = { x: dropVenue.position.x + 2, y: dropVenue.position.y - 1.5 + i * 0.9 };
    });
    const builderIds = group.map(v => v.id);
    // 4 non-touching farms around all 4 sides of the 3x3 Settlement.
    const spots: Point[] = [
      { x: dropVenue.position.x, y: dropVenue.position.y - 3.5 },
      { x: dropVenue.position.x, y: dropVenue.position.y + 3.5 },
      { x: dropVenue.position.x + 3.5, y: dropVenue.position.y },
      { x: dropVenue.position.x - 3.5, y: dropVenue.position.y },
    ];
    for (const spot of spots) {
      expect(applyCommand(state, {
        kind: 'build', player: 1, builderIds, building: 'farm', target: spot,
      })).toEqual({ ok: true });
    }
    const farms = state.entities.filter(e => e.owner === 1 && e.kind === 'farm');
    expect(farms).toHaveLength(4);

    expect(runUntil(state, 3500, () =>
      farms.every(f => f.buildProgress === undefined)
      && group.every(v => v.order.kind === 'gather'),
    )).toBe(true);

    const assignedFarmIds = new Set(group.map(v => v.order.kind === 'gather' ? v.order.targetId : -1));
    expect(assignedFarmIds.size).toBe(4);
    expect(group.filter(v => v.order.kind === 'idle')).toHaveLength(0);
  });

  it.each(['shift-queued', 'plain-build'] as const)('4 villagers on 3 farms (%s) leave 3 working 3 distinct farms and 1 idle', mode => {
    const { state, tc, group } = fourVillagerFarmArena(mode === 'shift-queued' ? 4364 : 4365);
    const builderIds = group.map(v => v.id);
    const spots: Point[] = [
      { x: tc.position.x, y: tc.position.y - 3.5 },
      { x: tc.position.x, y: tc.position.y + 3.5 },
      { x: tc.position.x + 3.5, y: tc.position.y },
    ];
    for (let i = 0; i < spots.length; i++) {
      expect(applyCommand(state, {
        kind: 'build', player: 1, builderIds, building: 'farm', target: spots[i],
        queue: mode === 'shift-queued' && i > 0,
      })).toEqual({ ok: true });
    }
    const farms = state.entities.filter(e => e.owner === 1 && e.kind === 'farm');
    expect(farms).toHaveLength(3);

    expect(runUntil(state, 3500, () =>
      farms.every(f => f.buildProgress === undefined)
      && group.filter(v => v.order.kind === 'gather').length === 3
      && group.filter(v => v.order.kind === 'idle').length === 1,
    )).toBe(true);

    const gatherers = group.filter(v => v.order.kind === 'gather');
    expect(new Set(gatherers.map(v => v.order.kind === 'gather' ? v.order.targetId : -1)).size).toBe(3);
    expect(group.filter(v => v.order.kind === 'idle')).toHaveLength(1);
  });

  it('includes a walking co-builder and a delayed Shift-queued builder in farm distribution, and stays deterministic across JSON', () => {
    const runScenario = (roundTrip: boolean) => {
      const { state, tc, group } = fourVillagerFarmArena(4366);
      // v0 finishes farm1 on-site while v1 walks up (`moving`) and v2/v3 build/finish later.
      const farm1 = spawnBuilding(state, 'farm', 1, { x: tc.position.x + 3.5, y: tc.position.y }, 0.999);
      const farm2 = spawnBuilding(state, 'farm', 1, { x: tc.position.x - 3.5, y: tc.position.y });
      group[0].position = { x: farm1.position.x - 0.5, y: farm1.position.y };
      group[1].position = { x: farm1.position.x + 3.5, y: farm1.position.y };
      // v2 walks to a nearby waypoint first with farm1 & farm2 Shift-queued behind it:
      // both farms will already be finished when v2 reaches the waypoint!
      const farm3 = spawnBuilding(state, 'farm', 1, { x: tc.position.x, y: tc.position.y + 3.5 });
      group[2].position = { x: tc.position.x + 1, y: tc.position.y + 5 };
      group[3].position = { x: tc.position.x + 15, y: tc.position.y + 15 };
      updateVisibility(state);

      expect(applyCommand(state, {
        kind: 'order', player: 1, entityIds: [group[0].id, group[1].id],
        target: farm1.position, targetId: farm1.id,
      })).toEqual({ ok: true });
      expect(applyCommand(state, {
        kind: 'order', player: 1, entityIds: [group[2].id],
        target: { x: tc.position.x + 2, y: tc.position.y + 5 },
      })).toEqual({ ok: true });
      group[2].orderQueue = [
        { target: { ...farm1.position }, targetId: farm1.id, build: true },
        { target: { ...farm2.position }, targetId: farm2.id, build: true },
        { target: { ...farm3.position }, targetId: farm3.id, build: true },
      ];

      stepGame(state);
      expect(farm1.buildProgress).toBeUndefined();
      // v0 claimed farm1; walking co-builder v1 spread onto the nearest unoccupied farm (farm3)!
      expect(group[0].order).toEqual({ kind: 'gather', targetId: farm1.id });
      expect(group[1].order).toEqual({ kind: 'gather', targetId: farm3.id });

      const active = roundTrip ? JSON.parse(JSON.stringify(state)) as GameState : state;
      const a0 = active.entities.find(e => e.id === group[0].id)!;
      const a1 = active.entities.find(e => e.id === group[1].id)!;
      const a2 = active.entities.find(e => e.id === group[2].id)!;

      // Delayed Shift-queued v2 skips completed farms and claims the remaining free farm (farm2).
      expect(runUntil(active, 300, () => a2.order.kind === 'gather' && a2.order.targetId === farm2.id)).toBe(true);
      expect(new Set([a0, a1, a2].map(v => v.order.kind === 'gather' ? v.order.targetId : -1)).size).toBe(3);
      expect(a2.orderQueue).toBeUndefined();
      return synchronizationHash(active);
    };

    expect(runScenario(true)).toBe(runScenario(false));
  });

  it('still honours a Shift-queued non-farm move behind a farm completion (#406)', () => {
    const { state, tc, group } = fourVillagerFarmArena(4367);
    const v = group[0];
    const waypoint = { x: tc.position.x - 8, y: tc.position.y };
    expect(applyCommand(state, {
      kind: 'build', player: 1, builderIds: [v.id], building: 'farm', target: { x: tc.position.x + 3.5, y: tc.position.y },
    })).toEqual({ ok: true });
    expect(applyCommand(state, {
      kind: 'order', player: 1, entityIds: [v.id], target: waypoint, queue: true,
    })).toEqual({ ok: true });
    const farm = state.entities.find(e => e.owner === 1 && e.kind === 'farm')!;
    expect(runUntil(state, 1500, () => farm.buildProgress === undefined && v.order.kind === 'idle' && v.orderQueue === undefined)).toBe(true);
    expect(Math.hypot(v.position.x - waypoint.x, v.position.y - waypoint.y)).toBeLessThan(0.5);
  });
});
