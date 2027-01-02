import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { FALLBACK_RULES, isBuilding, rulesFromManifest, type ContentManifest, type GameRules, type NodeKind } from './data';
import { applyCommand, createGame, stepGame, carryCapacityFor, addNode, placementLegal, rulesForPlayer } from './game';
import { checksumState } from './checksum';
import { buildMenu } from '../view/build-menu';
import { replayRecord, runMatch } from '../headless/runner';
import { SharedMatch } from '../shared/match';
import { BLACK_FOREST_COOP_2V3_ACCOUNT, compileBattleAccountToGame } from './battle-account';
import { playerFor, visibilityFor } from './army-teams';
import type { BuildingKind, Entity, GameState, PlayerId, ResourceKind, UnitKind } from './types';

const sides = { 1: 'inca', 2: 'britons' } as const;

// Synthetic plumbing fixtures, NOT Inca balance/reference data. The importer
// owns source calibration; exercise its manifest contract rather than bypass it.
function manifest(): ContentManifest {
  const civilization = { ...structuredClone(FALLBACK_RULES.civilization), key: 'britons' };
  const entity = { hitPoints: 600, collision: [1, 1] as [number, number], lineOfSight: 6 };
  return {
    civilization, entities: {}, civilizations: {
      inca: {
        civilization: { ...civilization, key: 'inca', startingScout: 'dat-unit-2550' },
        entities: {
          barracks: { ...entity, id: 12 },
          'dat-unit-2550': { ...entity, id: 2550, category: 'unit',
            hitPoints: 47, collision: [0.2, 0.2], train: { buildingId: 12, seconds: 20 } },
          settlement: { ...entity, id: 2556, category: 'building', hillMode: 3,
            cost: { wood: 100 }, build: { builderId: 83, seconds: 0.1, button: 2 },
            popSupport: 5, accepts: ['wood', 'gold', 'stone'] },
          ...Object.fromEntries((['lumberjack', 'goldminer', 'stonemason'] as const).map(task => [
            `villager-${task}`, { ...entity, gather: {
              resource: task === 'lumberjack' ? 'wood' : task === 'goldminer' ? 'gold' : 'stone',
              ratePerSecond: 1, capacity: 10, dropSites: [2556],
            } },
          ])),
        },
      },
    },
  };
}

function arena(rules: GameRules): GameState {
  const state = createGame(199, rules, sides);
  state.entities = state.entities.filter(e => e.owner !== 0);
  state.terrain.fill(0);
  state.elevation.fill(0);
  return state;
}

function building(state: GameState, kind: BuildingKind, x: number, owner: PlayerId = 1): Entity {
  const rules = rulesForPlayer(state, owner);
  const e: Entity = {
    id: state.nextId++, kind, owner, position: { x, y: 60 },
    hp: rules.buildings[kind].hp, maxHp: rules.buildings[kind].hp,
    radius: rules.buildings[kind].radius, activity: 'idle', order: { kind: 'idle' },
  };
  state.entities.push(e);
  return e;
}

function loaded(state: GameState, task: 'forager' | 'lumberjack' | 'goldminer' | 'stonemason', resource: ResourceKind): Entity {
  const worker = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
  worker.position = { x: 42, y: 60 };
  const nodeMap: Record<string, NodeKind> = {
    forager: 'berries',
    lumberjack: 'tree',
    goldminer: 'gold',
    stonemason: 'stone',
  };
  const node = nodeMap[task];
  worker.carrying = {
    kind: resource,
    amount: carryCapacityFor(state, 1, task),
    task,
    node,
  };
  const source = addNode(state, node, { x: 50.5, y: 60.5 });
  expect(applyCommand(state, {
    kind: 'order', player: 1, entityIds: [worker.id], target: source.position, targetId: source.id,
  }).ok).toBe(true);
  state.entities = state.entities.filter(e => e.id !== source.id);
  return worker;
}

function bank(state: GameState, worker: Entity, resource: ResourceKind): number {
  const before = playerFor(state, 1)[resource];
  for (let tick = 0; tick < 600 && playerFor(state, 1)[resource] === before; tick++) stepGame(state);
  expect(worker.carrying).toBeUndefined();
  return playerFor(state, 1)[resource] - before;
}

describe('Inca simulation support', () => {
  it.each([1, 2] as const)('player %s starts with its profile scout without leaking to Britons', incaPlayer => {
    const rules = rulesFromManifest(manifest());
    const britonPlayer = incaPlayer === 1 ? 2 : 1;
    const selected = { [incaPlayer]: 'inca', [britonPlayer]: 'britons' } as Record<PlayerId, string>;
    const s = createGame(199, rules, selected);

    const incaScouts = s.entities.filter(e => e.owner === incaPlayer && e.kind === 'dat-unit-2550');
    expect(incaScouts.length).toBe(1);
    expect(incaScouts[0].hp).toBe(47);

    const incaDefaultScouts = s.entities.filter(e => e.owner === incaPlayer && e.kind === 'scout-cavalry');
    expect(incaDefaultScouts.length).toBe(0);

    const britonScouts = s.entities.filter(e => e.owner === britonPlayer && e.kind === 'scout-cavalry');
    expect(britonScouts.length).toBe(1);

    const britonCustom = s.entities.filter(e => e.owner === britonPlayer && e.kind === 'dat-unit-2550');
    expect(britonCustom.length).toBe(0);
    expect(checksumState(createGame(199, rules, selected))).toBe(checksumState(s));
  });

  it.each([undefined, 'dat-unit-999999', 'toString'] as const)('uses the legacy scout when startingScout is %s', kind => {
    const rules = rulesFromManifest(manifest());
    rules.civilizations!.inca.civilization.startingScout = kind as UnitKind | undefined;
    const state = createGame(199, rules, sides);
    expect(state.entities.filter(e => e.owner === 1 && e.kind === 'scout-cavalry')).toHaveLength(1);
    expect(state.entities.filter(e => e.owner === 1 && e.kind === 'dat-unit-2550')).toHaveLength(0);
  });

  it('settlement accepts wood, gold, and stone resources at drop-off', () => {
    const rules = rulesFromManifest(manifest());
    const state = arena(rules);
    Object.assign(playerFor(state, 1), { age: 1, wood: 5000, gold: 5000, stone: 5000 });

    const settlement = building(state, 'settlement', 40);

    for (const [task, resource] of [['lumberjack', 'wood'], ['goldminer', 'gold'], ['stonemason', 'stone']] as const) {
      const worker = loaded(state, task, resource);
      const amount = worker.carrying!.amount;
      const before = playerFor(state, 1)[resource];
      stepGame(state);
      expect(playerFor(state, 1)[resource]).toBe(before);
      expect(bank(state, worker, resource)).toBe(amount);
      expect(Math.hypot(worker.position.x - settlement.position.x, worker.position.y - settlement.position.y))
        .toBeLessThanOrEqual(worker.radius + settlement.radius + 0.3);
    }
  });

  it('settlement provides popSupport and removes it when destroyed', () => {
    const rules = rulesFromManifest(manifest());
    const state = arena(rules);
    const initialPopCap = playerFor(state, 1).populationCap;
    const britonPopCap = playerFor(state, 2).populationCap;
    const worker = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
    const target = { x: 50, y: 45 };
    worker.position = { x: 48.7, y: 45 };
    expect(isBuilding('settlement')).toBe(true);
    expect(placementLegal(state, 'settlement', target, 'x', 1).ok).toBe(true);
    const before = playerFor(state, 1).wood;
    expect(applyCommand(state, { kind: 'build', player: 1, builderIds: [worker.id], building: 'settlement', target }).ok).toBe(true);
    expect(playerFor(state, 1).wood).toBe(before - 100);
    const settlement = state.entities.find(e => e.kind === 'settlement')!;
    expect(settlement.buildProgress).toBe(0);
    expect(playerFor(state, 1).populationCap).toBe(initialPopCap);

    for (let tick = 0; tick < 200 && settlement.buildProgress !== undefined; tick++) stepGame(state);
    expect(settlement.buildProgress).toBeUndefined();
    expect(playerFor(state, 1).populationCap).toBe(initialPopCap + 5);
    expect(playerFor(state, 2).populationCap).toBe(britonPopCap);

    expect(applyCommand(state, { kind: 'delete', player: 1, entityIds: [settlement.id] }).ok).toBe(true);
    expect(settlement.dead).toBe(true);
    expect(playerFor(state, 1).populationCap).toBe(initialPopCap);
    expect(playerFor(state, 2).populationCap).toBe(britonPopCap);
    // Housing disappears at death, not only when the corpse expires.
    const decayTicks = settlement.decayTicks!;
    for (let tick = 0; tick <= decayTicks; tick++) stepGame(state);
    expect(state.entities.some(e => e.id === settlement.id)).toBe(false);
  });

  it('keeps the placeholder unavailable in open/old profiles and respects imported unavailability', () => {
    const data = manifest();
    data.civilizations!.inca.civilization.unavailable.buildings = [2556];
    for (const rules of [FALLBACK_RULES, rulesFromManifest({ entities: {} }),
      rulesFromManifest(data).civilizations!.inca]) {
      expect(rules.buildings.settlement.buildable).toBe(false);
      for (const page of ['economic', 'military'] as const) {
        expect(buildMenu(rules, 3, page)).not.toContain('settlement');
      }
      const state = createGame(199, rules);
      const worker = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
      expect(applyCommand(state, { kind: 'build', player: 1, builderIds: [worker.id],
        building: 'settlement', target: { x: 50, y: 45 } }).ok).toBe(false);
      expect(state.entities.some(e => e.kind === 'settlement')).toBe(false);
    }
    const imported = rulesFromManifest(manifest()).civilizations!.inca;
    expect(buildMenu(imported, 0, 'economic')).toContain('settlement');
  });

  it('preserves the custom opening through JSON continuation, restart and recorded replay', async () => {
    const rules = rulesFromManifest(manifest());
    const state = createGame(199, rules, sides);
    const resumed = JSON.parse(JSON.stringify(state)) as GameState;
    for (let tick = 0; tick < 20; tick++) { stepGame(state); stepGame(resumed); }
    expect(checksumState(resumed)).toBe(checksumState(state));
    const match = new SharedMatch(resumed);
    match.restart(199, 'arabia');
    expect(playerFor(match.state, 1).autoReseedFarms).toBe(true);
    expect(playerFor(match.state, 2).autoReseedFarms).toBe(true);
    const expected = createGame(199, rules, sides);
    playerFor(expected, 1).autoReseedFarms = true;
    playerFor(expected, 2).autoReseedFarms = true;
    expect(checksumState(match.state)).toBe(checksumState(expected));
    const idle = { decide: () => [] };
    const { record } = await runMatch({ version: 1, seed: 199, maxTimeSeconds: 5, civilizations: sides },
      { 1: idle, 2: idle }, rules);
    expect(replayRecord(JSON.parse(JSON.stringify(record)), JSON.parse(JSON.stringify(rules))))
      .toMatchObject({ ok: true, checked: 1 });
  });
});

// ---------------------------------------------------------------------------
// Artemis Seat 2 playtest smoke (#322 audit): tomorrow's exact Black Forest
// v5 co-op workflow — the 2v3 preset on seed 523 with the owned Inca profile.
// One end-to-end pass through the Andean opening, the Settlement drop-off
// auto-task (#430), farm distribution (#436) and the +10 Inca house (the
// automatic-495 civilisation bonus). The per-mechanic logic tests live in
// eco-playtest-fixes.test.ts; this one proves they compose on the real
// generated board Artemis actually plays.
// ---------------------------------------------------------------------------
const ownedManifestPath = process.env.CIV_PROFILE_CONTENT ?? 'public/imported/aoe2/manifest.json';
const ownedRules = existsSync(ownedManifestPath)
  ? rulesFromManifest(JSON.parse(readFileSync(ownedManifestPath, 'utf8')) as ContentManifest)
  : undefined;

describe.skipIf(!ownedRules?.civilizations?.incas)('Artemis Seat 2 Black Forest v5 smoke (2v3 seed 523)', () => {
  /** First legal, explored site in a ring around `near`, or undefined. */
  function legalSpot(state: GameState, kind: BuildingKind, near: Entity['position'],
    minRadius: number, maxRadius: number): { x: number; y: number } | undefined {
    const explored = visibilityFor(state, 2).explored;
    for (let radius = minRadius; radius <= maxRadius; radius++) {
      for (let step = 0; step < 24; step++) {
        const angle = (step / 24) * 2 * Math.PI;
        const x = Math.floor(near.x + Math.cos(angle) * radius) + 0.5;
        const y = Math.floor(near.y + Math.sin(angle) * radius) + 0.5;
        if (!explored[Math.floor(y) * state.width + Math.floor(x)]) continue;
        const at = { x, y };
        if (placementLegal(state, kind, at, 'x', 2).ok) return at;
      }
    }
    return undefined;
  }

  function untilBounded(state: GameState, done: () => boolean, ticks: number): void {
    for (let i = 0; i < ticks && !done(); i++) stepGame(state);
    expect(done()).toBe(true);
  }

  it('runs the Andean opening, Settlement auto-task, farm distribution and +10 house end to end', () => {
    const { state } = compileBattleAccountToGame(BLACK_FOREST_COOP_2V3_ACCOUNT, { seed: 523, rules: ownedRules! });
    const seat = playerFor(state, 2);
    const tc = state.entities.find(e => e.owner === 2 && e.kind === 'town-center')!;
    const villagers = state.entities.filter(e => e.owner === 2 && e.kind === 'villager');
    const llamas = state.entities.filter(e => e.owner === 2
      && (e.kind === 'dat-unit-305' || e.kind === 'dat-unit-1963'));

    // The Andean opening: TC + 3 villagers + Champi Scout + llama, no Militia.
    expect(seat.civilization).toBe('incas');
    expect(villagers).toHaveLength(3);
    expect(state.entities.filter(e => e.owner === 2 && e.kind === 'dat-unit-2550')).toHaveLength(1);
    expect(llamas).toHaveLength(1);
    expect(state.entities.filter(e => e.owner === 2 && e.kind === 'militia')).toHaveLength(0);
    expect(state.entities.filter(e => e.owner === 2 && e.kind === 'scout-cavalry')).toHaveLength(0);
    expect(seat.populationCap).toBe(5); // the Inca TC carries no house bonus

    // Seat 1 (Ysgramor, Britons) keeps the generic scout and no llama.
    expect(state.entities.filter(e => e.owner === 1 && e.kind === 'scout-cavalry')).toHaveLength(1);
    expect(state.entities.filter(e => e.owner === 1 && ['dat-unit-305', 'dat-unit-1963'].includes(e.kind)))
      .toHaveLength(0);

    // The workflow smoke grants raw resources: it exercises the mechanics,
    // not the Dark-Age economy that fed them.
    Object.assign(seat, { wood: seat.wood + 1000, food: seat.food + 1000 });

    // A Settlement by the start's forest/gold/berries is the universal
    // drop-off: the pinned DAT accepts all four resources.
    const settlementSpot = legalSpot(state, 'settlement', tc.position, 6, 14);
    expect(settlementSpot, 'a legal settlement site near the Artemis start').toBeDefined();
    expect(new Set(rulesForPlayer(state, 2).buildings.settlement.accepts))
      .toEqual(new Set(['food', 'wood', 'gold', 'stone']));
    expect(applyCommand(state, { kind: 'build', player: 2, builderIds: villagers.map(v => v.id),
      building: 'settlement', target: settlementSpot! }).ok).toBe(true);
    const settlement = state.entities.find(e => e.owner === 2 && e.kind === 'settlement'
      && e.buildProgress !== undefined)!;
    expect(settlement).toBeDefined();
    untilBounded(state, () => settlement.buildProgress === undefined, 4000);
    // The automatic-495 Inca bonus adds +5 population support to both the
    // house and the settlement: each is a 10-pop building, not a 5-pop one.
    expect(seat.populationCap).toBe(15);

    // #430: the builders auto-task onto the single nearest resource stand.
    untilBounded(state, () => villagers.every(v => v.order.kind === 'gather'), 200);
    const targets = new Set(villagers.map(v => v.order.kind === 'gather' ? v.order.targetId : -1));
    expect(targets.size).toBe(1);
    const nearest = state.entities.find(e => e.id === [...targets][0])!;
    expect(nearest.kind).toBe('resource');
    expect(['food', 'wood', 'gold', 'stone']).toContain(nearest.resourceKind!);
    expect(Math.hypot(nearest.position.x - settlement.position.x, nearest.position.y - settlement.position.y))
      .toBeLessThan(12); // the start's own forest/gold/berries, not a far vein
    // And they bank through the Settlement (the universal drop-off).
    const banked = { food: seat.food, wood: seat.wood, gold: seat.gold };
    untilBounded(state, () => seat.food > banked.food || seat.wood > banked.wood
      || seat.gold > banked.gold, 4000);

    // #436: three farms around the Settlement distribute one Inca villager
    // per farm with none left idle beside empty farms.
    const farmSpots: { x: number; y: number }[] = [];
    for (const radius of [3, 4, 5, 6]) {
      for (let step = 0; step < 24 && farmSpots.length < 3; step++) {
        const angle = (step / 24) * 2 * Math.PI;
        const at = { x: Math.floor(settlement.position.x + Math.cos(angle) * radius) + 0.5,
          y: Math.floor(settlement.position.y + Math.sin(angle) * radius) + 0.5 };
        if (!visibilityFor(state, 2).explored[Math.floor(at.y) * state.width + Math.floor(at.x)]) continue;
        if (farmSpots.some(s => Math.hypot(s.x - at.x, s.y - at.y) < 2.5)) continue;
        if (placementLegal(state, 'farm', at, 'x', 2).ok) farmSpots.push(at);
      }
    }
    expect(farmSpots.length, 'three legal farm sites around the Settlement').toBe(3);
    for (const spot of farmSpots) {
      expect(applyCommand(state, { kind: 'build', player: 2,
        builderIds: villagers.map(v => v.id), building: 'farm', target: spot }).ok).toBe(true);
    }
    const farms = state.entities.filter(e => e.owner === 2 && e.kind === 'farm');
    expect(farms).toHaveLength(3);
    untilBounded(state, () => farms.every(f => f.buildProgress === undefined)
      && villagers.every(v => v.order.kind === 'gather'), 5000);
    const assigned = new Set(villagers.map(v => v.order.kind === 'gather' ? v.order.targetId : -1));
    expect(assigned.size).toBe(3);
    for (const farm of farms) expect(assigned.has(farm.id)).toBe(true);
    expect(villagers.filter(v => v.order.kind === 'idle')).toHaveLength(0);
    const foodWhileFarming = seat.food;
    untilBounded(state, () => seat.food > foodWhileFarming, 4000);

    // The Inca house carries 5 + 5 (automatic-495): one house is +10 cap.
    const houseSpot = legalSpot(state, 'house', tc.position, 5, 12);
    expect(houseSpot, 'a legal house site near the Artemis start').toBeDefined();
    expect(applyCommand(state, { kind: 'build', player: 2, builderIds: [villagers[0].id],
      building: 'house', target: houseSpot! }).ok).toBe(true);
    const house = state.entities.find(e => e.owner === 2 && e.kind === 'house'
      && e.buildProgress !== undefined)!;
    untilBounded(state, () => house.buildProgress === undefined, 4000);
    expect(seat.populationCap).toBe(25); // 5 TC + 10 Settlement + 10 house
  });
});
