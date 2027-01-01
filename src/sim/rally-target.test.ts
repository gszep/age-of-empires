import { describe, expect, it } from 'vitest';
import { TICKS_PER_SECOND, type NodeKind } from './data';
import { checksumState } from './checksum';
import { addNode, applyCommand, createGame, planContextCommand, stepGame } from './game';
import { updateVisibility } from './visibility';
import type { Entity, GameState, Point, ResourceKind } from './types';
import { playerFor, visibilityFor } from './army-teams';

function flatFixture(seed: number) {
  const state = createGame(seed);
  const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
  const enemyTc = state.entities.find(e => e.owner === 2 && e.kind === 'town-center')!;
  // Keep only the two TCs so starting villagers/scouts do not interfere with
  // banking totals or sheep claims in deterministic outcomes.
  state.entities = [tc, enemyTc];
  state.terrain.fill(0);
  state.elevation.fill(0);
  playerFor(state, 1).food = 500;
  playerFor(state, 1).wood = 500;
  playerFor(state, 1).gold = 500;
  playerFor(state, 1).stone = 500;
  playerFor(state, 1).population = 0;
  playerFor(state, 1).populationCap = 20;
  updateVisibility(state);
  return { state, tc, enemyTc };
}

function addSheep(state: GameState, owner: Entity['owner'], position: Point): Entity {
  const rule = state.rules.units.sheep;
  const sheep: Entity = {
    id: state.nextId++, kind: 'sheep', owner, position: { ...position },
    hp: rule.hp, maxHp: rule.hp, radius: rule.radius,
    activity: 'idle', order: { kind: 'idle' },
    resourceKind: 'food', amount: rule.foodAmount,
  };
  state.entities.push(sheep);
  return sheep;
}

function trainAndWaitSpawn(state: GameState, building: Entity, unit: 'villager' | 'militia' = 'villager'): Entity {
  const before = new Set(state.entities.map(e => e.id));
  expect(applyCommand(state, { kind: 'train', player: 1, buildingId: building.id, unit })).toEqual({ ok: true });
  const limit = Math.round(state.rules.units[unit].trainSeconds * TICKS_PER_SECOND) + 20;
  for (let i = 0; i < limit; i++) {
    stepGame(state);
    const spawned = state.entities.find(e => !before.has(e.id) && e.owner === 1 && e.kind === unit && !e.dead);
    if (spawned) return spawned;
  }
  throw new Error(`${unit} did not spawn within ${limit} ticks`);
}

function runUntil(state: GameState, maxTicks: number, predicate: () => boolean): boolean {
  for (let i = 0; i < maxTicks; i++) {
    if (predicate()) return true;
    stepGame(state);
  }
  return predicate();
}

describe('TC rally snapping and villager work pipeline (#388)', () => {
  it.each([
    ['tree', 'wood', 'right-click'],
    ['tree', 'wood', 'set-gather-point'],
    ['berries', 'food', 'right-click'],
    ['berries', 'food', 'set-gather-point'],
    ['gold', 'gold', 'right-click'],
    ['gold', 'gold', 'set-gather-point'],
    ['stone', 'stone', 'right-click'],
    ['stone', 'stone', 'set-gather-point'],
  ] as [NodeKind, ResourceKind, 'right-click' | 'set-gather-point'][])(
    'snaps rally on off-centre %s (%s) click via %s and banks resources from a trained villager',
    (nodeKind, resource, pathway) => {
      const { state, tc } = flatFixture(388);
      const node = addNode(state, nodeKind, { x: tc.position.x + 5, y: tc.position.y + 1 });
      updateVisibility(state);
      const offCentre = { x: node.position.x - 1.4, y: node.position.y - 1.3 };

      const command = pathway === 'right-click'
        ? planContextCommand(state, 1, [tc], offCentre, node)!
        : { kind: 'rally' as const, player: 1 as const, buildingId: tc.id, target: offCentre, targetId: node.id };
      expect(command.kind).toBe('rally');
      expect(applyCommand(state, command)).toEqual({ ok: true });
      // Stored rally target snaps to the object, not the raw off-centre click.
      expect(tc.rally).toEqual({ target: node.position, targetId: node.id });

      const initialAmount = node.amount!;
      const villager = trainAndWaitSpawn(state, tc, 'villager');
      const bankAfterTrain = playerFor(state, 1)[resource];
      expect(villager.order).toEqual({ kind: 'gather', targetId: node.id });

      expect(runUntil(state, 2000, () => playerFor(state, 1)[resource] > bankAfterTrain)).toBe(true);
      expect(node.amount!).toBeLessThan(initialAmount);
    },
  );

  it('tracks a moving owned sheep on spawn, slaughters it, and banks food at the TC', () => {
    const { state, tc } = flatFixture(389);
    const sheep = addSheep(state, 1, { x: tc.position.x + 5, y: tc.position.y });
    updateVisibility(state);
    const offCentre = { x: sheep.position.x + 0.4, y: sheep.position.y - 0.5 };

    const rally = planContextCommand(state, 1, [tc], offCentre, sheep)!;
    expect(applyCommand(state, rally)).toEqual({ ok: true });
    expect(tc.rally).toEqual({ target: { x: tc.position.x + 5, y: tc.position.y }, targetId: sheep.id });

    // Queue a villager, then herd the sheep to the opposite side of the TC while training.
    expect(applyCommand(state, { kind: 'train', player: 1, buildingId: tc.id, unit: 'villager' })).toEqual({ ok: true });
    const newSpot = { x: tc.position.x - 4, y: tc.position.y - 3 };
    expect(applyCommand(state, { kind: 'order', player: 1, entityIds: [sheep.id], target: newSpot })).toEqual({ ok: true });

    const before = new Set(state.entities.map(e => e.id));
    let villager: Entity | undefined;
    for (let i = 0; i < 600 && !villager; i++) {
      stepGame(state);
      villager = state.entities.find(e => !before.has(e.id) && e.kind === 'villager' && e.owner === 1);
    }
    expect(villager).toBeDefined();
    // Villager exited on the side facing the sheep's new location, not its stale rally point.
    expect(sheep.position.x).toBeLessThan(tc.position.x);
    expect(villager!.position.x).toBeLessThan(tc.position.x);
    expect(villager!.order).toEqual({ kind: 'gather', targetId: sheep.id });

    const foodAfterTrain = playerFor(state, 1).food;
    expect(runUntil(state, 2000, () => playerFor(state, 1).food > foodAfterTrain)).toBe(true);
    expect(sheep.dead).toBe(true);
    expect(sheep.amount!).toBeLessThan(state.rules.units.sheep.foodAmount!);
  });

  it('sends a trained villager to claim, slaughter, and bank a visible unclaimed Gaia sheep', () => {
    const { state, tc } = flatFixture(390);
    // 4.5 tiles from TC: inside TC LOS (visible), outside sheep claimRange (3.3), so still Gaia (owner 0).
    const sheep = addSheep(state, 0, { x: tc.position.x + 4.5, y: tc.position.y });
    updateVisibility(state);
    expect(sheep.owner).toBe(0);

    const rally = planContextCommand(state, 1, [tc], { x: sheep.position.x + 0.3, y: sheep.position.y - 0.3 }, sheep)!;
    expect(applyCommand(state, rally)).toEqual({ ok: true });
    expect(tc.rally).toEqual({ target: sheep.position, targetId: sheep.id });

    const villager = trainAndWaitSpawn(state, tc, 'villager');
    const foodAfterTrain = playerFor(state, 1).food;
    expect(villager.order).toEqual({ kind: 'gather', targetId: sheep.id });

    expect(runUntil(state, 2000, () => playerFor(state, 1).food > foodAfterTrain)).toBe(true);
    expect(sheep.owner).toBe(1);
    expect(sheep.dead).toBe(true);
  });

  it('keeps working a visible sheep carcass with food left and banks food', () => {
    const { state, tc } = flatFixture(391);
    const sheep = addSheep(state, 1, { x: tc.position.x + 4, y: tc.position.y });
    sheep.dead = true;
    sheep.hp = 0;
    sheep.amount = 60;
    updateVisibility(state);

    expect(applyCommand(state, {
      kind: 'rally', player: 1, buildingId: tc.id,
      target: { x: sheep.position.x - 0.5, y: sheep.position.y }, targetId: sheep.id,
    })).toEqual({ ok: true });
    expect(tc.rally).toEqual({ target: sheep.position, targetId: sheep.id });

    const villager = trainAndWaitSpawn(state, tc, 'villager');
    const foodAfterTrain = playerFor(state, 1).food;
    expect(villager.order).toEqual({ kind: 'gather', targetId: sheep.id });
    expect(runUntil(state, 2000, () => playerFor(state, 1).food > foodAfterTrain)).toBe(true);
  });

  it('preserves ordinary ground rally and self-garrison without regressions', () => {
    const { state, tc } = flatFixture(392);
    const ground = { x: tc.position.x + 6.25, y: tc.position.y - 2.5 };
    expect(applyCommand(state, { kind: 'rally', player: 1, buildingId: tc.id, target: ground })).toEqual({ ok: true });
    expect(tc.rally).toEqual({ target: ground });
    const walker = trainAndWaitSpawn(state, tc, 'villager');
    expect(walker.order).toEqual({ kind: 'move', target: ground });
    expect(runUntil(state, 600, () => walker.order.kind === 'idle')).toBe(true);
    expect(Math.hypot(walker.position.x - ground.x, walker.position.y - ground.y)).toBeLessThan(0.5);

    // Self-garrison: off-centre click on own TC still snaps to TC position and garrisons trained villagers.
    const selfClick = { x: tc.position.x + 0.8, y: tc.position.y - 0.7 };
    const selfCmd = planContextCommand(state, 1, [tc], selfClick, tc)!;
    expect(applyCommand(state, selfCmd)).toEqual({ ok: true });
    expect(tc.rally).toEqual({ target: tc.position, targetId: tc.id });
    expect(applyCommand(state, { kind: 'train', player: 1, buildingId: tc.id, unit: 'villager' })).toEqual({ ok: true });
    expect(runUntil(state, 600, () => (tc.garrison?.length ?? 0) === 1)).toBe(true);
    expect(tc.garrison![0].kind).toBe('villager');
  });

  it('rejects illegal rally targets and keeps right-click on enemies as an attack order', () => {
    const { state, tc } = flatFixture(393);
    expect(applyCommand(state, { kind: 'rally', player: 1, buildingId: tc.id, target: { x: NaN, y: 10 } }).ok).toBe(false);
    expect(applyCommand(state, { kind: 'rally', player: 1, buildingId: tc.id, target: { x: 10, y: 10 }, targetId: 999999 }).ok).toBe(false);

    const deadTree = addNode(state, 'tree', { x: tc.position.x + 4, y: tc.position.y });
    deadTree.amount = 0;
    deadTree.dead = true;
    updateVisibility(state);
    expect(applyCommand(state, {
      kind: 'rally', player: 1, buildingId: tc.id, target: deadTree.position, targetId: deadTree.id,
    }).ok).toBe(false);

    const enemyRule = state.rules.units.militia;
    const enemy: Entity = {
      id: state.nextId++, kind: 'militia', owner: 2,
      position: { x: tc.position.x + 5, y: tc.position.y },
      hp: enemyRule.hp, maxHp: enemyRule.hp, radius: enemyRule.radius,
      activity: 'idle', order: { kind: 'idle' },
    };
    state.entities.push(enemy);
    updateVisibility(state);
    expect(planContextCommand(state, 1, [tc], enemy.position, enemy)?.kind).toBe('order');
  });

  it('falls back safely when a rallied resource vanishes before or after villager spawn', () => {
    const { state, tc } = flatFixture(394);
    const tree = addNode(state, 'tree', { x: tc.position.x + 5, y: tc.position.y });
    updateVisibility(state);
    expect(applyCommand(state, {
      kind: 'rally', player: 1, buildingId: tc.id, target: tree.position, targetId: tree.id,
    })).toEqual({ ok: true });

    // Case 1: resource depletes (still decaying) before villager finishes training -> move fallback, never gather dead node.
    tree.amount = 0;
    tree.dead = true;
    tree.decayTicks = 60;
    const first = trainAndWaitSpawn(state, tc, 'villager');
    expect(first.order).toEqual({ kind: 'move', target: tree.position });

    // Case 2: resource is swept away completely before villager spawns -> move fallback.
    state.entities = state.entities.filter(e => e.id !== tree.id);
    const second = trainAndWaitSpawn(state, tc, 'villager');
    expect(second.order).toEqual({ kind: 'move', target: tree.position });

    // Case 3: resource vanishes AFTER villager spawns mid-walk -> villager cleanly becomes idle without throwing.
    const gold = addNode(state, 'gold', { x: tc.position.x + 12, y: tc.position.y });
    updateVisibility(state);
    expect(applyCommand(state, {
      kind: 'rally', player: 1, buildingId: tc.id, target: gold.position, targetId: gold.id,
    })).toEqual({ ok: true });
    const third = trainAndWaitSpawn(state, tc, 'villager');
    expect(third.order).toEqual({ kind: 'gather', targetId: gold.id });
    state.entities = state.entities.filter(e => e.id !== gold.id);
    stepGame(state);
    expect(third.order.kind).toBe('idle');
    expect(third.activity).toBe('idle');
  });

  it('preserves fog privacy for remembered Gaia resources and stolen/hidden moving targets', () => {
    const { state, tc } = flatFixture(395);
    // 1. Remembered Gaia gold mine in fog: rally snaps to remembered coords and villager gathers and banks gold.
    const gold = addNode(state, 'gold', { x: tc.position.x + 14, y: tc.position.y });
    visibilityFor(state, 1).memory[gold.id] = {
      id: gold.id, kind: 'resource', owner: 0,
      x: gold.position.x, y: gold.position.y,
      hp: 0, maxHp: 0, resource: 'gold', node: 'gold', amount: gold.amount, lastSeenAt: 0,
    };
    expect(applyCommand(state, {
      kind: 'rally', player: 1, buildingId: tc.id,
      target: { x: gold.position.x - 1, y: gold.position.y - 1 }, targetId: gold.id,
    })).toEqual({ ok: true });
    expect(tc.rally).toEqual({ target: gold.position, targetId: gold.id });
    const miner = trainAndWaitSpawn(state, tc, 'villager');
    const goldBefore = playerFor(state, 1).gold;
    expect(miner.order).toEqual({ kind: 'gather', targetId: gold.id });
    expect(runUntil(state, 2000, () => playerFor(state, 1).gold > goldBefore)).toBe(true);

    // 2. Remembered Gaia resource vanished out of sight: accepted without refusal leak, villager walks to remembered spot.
    const ghostId = state.nextId++;
    const ghostSpot = { x: tc.position.x + 16, y: tc.position.y + 2 };
    visibilityFor(state, 1).memory[ghostId] = {
      id: ghostId, kind: 'resource', owner: 0, x: ghostSpot.x, y: ghostSpot.y,
      hp: 0, maxHp: 0, resource: 'stone', node: 'stone', amount: 350, lastSeenAt: 0,
    };
    expect(applyCommand(state, {
      kind: 'rally', player: 1, buildingId: tc.id,
      target: { x: ghostSpot.x + 0.5, y: ghostSpot.y }, targetId: ghostId,
    })).toEqual({ ok: true });
    const explorer = trainAndWaitSpawn(state, tc, 'villager');
    expect(explorer.order).toEqual({ kind: 'move', target: ghostSpot });

    // 3. Stolen sheep walks across map into fog: trained villager must NOT home across fog or attack it.
    const sheepSpot = { x: tc.position.x + 5, y: tc.position.y };
    const sheep = addSheep(state, 0, sheepSpot);
    updateVisibility(state);
    expect(applyCommand(state, {
      kind: 'rally', player: 1, buildingId: tc.id, target: sheepSpot, targetId: sheep.id,
    })).toEqual({ ok: true });
    // Player 2 steals sheep and walks it far into unexplored fog on the opposite side of TC.
    sheep.owner = 2;
    sheep.position = { x: tc.position.x - 25, y: tc.position.y - 25 };
    updateVisibility(state);
    const spawned = trainAndWaitSpawn(state, tc, 'villager');
    expect(spawned.order).toEqual({ kind: 'move', target: sheepSpot });
    // Spawned on the side facing the last-seen fallback spot (+x), not the hidden enemy sheep (-x).
    expect(spawned.position.x).toBeGreaterThan(tc.position.x);
  });

  it('stops a villager walking toward a Gaia sheep if an enemy claims it first', () => {
    const { state, tc } = flatFixture(396);
    const sheep = addSheep(state, 0, { x: tc.position.x + 5, y: tc.position.y });
    updateVisibility(state);
    expect(applyCommand(state, {
      kind: 'rally', player: 1, buildingId: tc.id, target: sheep.position, targetId: sheep.id,
    })).toEqual({ ok: true });
    const villager = trainAndWaitSpawn(state, tc, 'villager');
    expect(villager.order).toEqual({ kind: 'gather', targetId: sheep.id });
    sheep.owner = 2;
    stepGame(state);
    expect(villager.order.kind).toBe('idle');
    expect(sheep.dead).toBeFalsy();
  });

  it('remains deterministic across JSON save/restore through moving-sheep rally and banking', () => {
    const runScenario = (roundTrip: boolean) => {
      const { state, tc } = flatFixture(397);
      const sheep = addSheep(state, 1, { x: tc.position.x + 5, y: tc.position.y });
      updateVisibility(state);
      applyCommand(state, {
        kind: 'rally', player: 1, buildingId: tc.id,
        target: { x: sheep.position.x + 0.4, y: sheep.position.y - 0.6 }, targetId: sheep.id,
      });
      applyCommand(state, { kind: 'train', player: 1, buildingId: tc.id, unit: 'villager' });
      applyCommand(state, { kind: 'order', player: 1, entityIds: [sheep.id], target: { x: tc.position.x - 3, y: tc.position.y + 2 } });
      for (let i = 0; i < 150; i++) stepGame(state);
      const active = roundTrip ? JSON.parse(JSON.stringify(state)) as GameState : state;
      for (let i = 0; i < 1200; i++) stepGame(active);
      return { hash: checksumState(active), food: playerFor(active, 1).food };
    };
    const direct = runScenario(false);
    const restored = runScenario(true);
    expect(restored).toEqual(direct);
    expect(direct.food).toBeGreaterThan(450);
  });
});
