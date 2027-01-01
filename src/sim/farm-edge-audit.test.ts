import { describe, expect, it } from 'vitest';
import { TICKS_PER_SECOND } from './data';
import { applyCommand, createGame, placementLegal, stepGame } from './game';
import { buildingRulesFor, playerAttributeFor } from './rules';
import { createCueWatcher, pollCues, RESEED_GRACE } from '../view/cues';
import type { Entity, GameState, Point } from './types';
import { playerFor } from './army-teams';

function findFarmPlot(state: GameState, near: Point): Point {
  for (let r = 3; r <= 12; r += 0.5) {
    for (let step = 0; step < 16; step++) {
      const a = step * Math.PI / 8;
      const at = { x: Math.round(near.x + Math.cos(a) * r), y: Math.round(near.y + Math.sin(a) * r) };
      if (placementLegal(state, 'farm', at, 'x', 1).ok) return at;
    }
  }
  throw new Error('no legal farm plot');
}

function addMill(state: GameState, near: Point): Entity {
  const rules = state.rules.buildings.mill;
  const at = findFarmPlot(state, near);
  const mill: Entity = {
    id: state.nextId++, kind: 'mill', owner: 1, position: at,
    hp: rules.hp, maxHp: rules.hp, radius: rules.radius, activity: 'idle', order: { kind: 'idle' },
  };
  state.entities.push(mill);
  return mill;
}

describe('farm auto-reseed, fallow reclaim, and single-farmer exclusivity audit', () => {
  it('auto-reseeds for exact DAT wood cost, resets food cleanly, stays silent on farm_depleted, and goes fallow when wood is short', () => {
    const state = createGame(1101);
    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    const mill = addMill(state, tc.position);
    const [farmer] = state.entities.filter(e => e.owner === 1 && e.kind === 'villager');
    state.entities = state.entities.filter(e => e.owner !== 1 || e.kind !== 'villager' || e.id === farmer.id);

    const farmCost = buildingRulesFor(state, 1, 'farm').cost.wood;
    const farmFood = playerAttributeFor(state, 1, 'farmFoodAmount') ?? 175;
    expect(applyCommand(state, { kind: 'reseed', player: 1, buildingId: mill.id, enabled: true }).ok).toBe(true);

    // Give exact wood for initial build + 1 auto-reseed (so the first reseed succeeds, second goes fallow).
    playerFor(state, 1).wood = farmCost * 2;
    const plot = findFarmPlot(state, tc.position);
    expect(applyCommand(state, { kind: 'build', player: 1, builderIds: [farmer.id], building: 'farm', target: plot }).ok).toBe(true);
    expect(playerFor(state, 1).wood).toBe(farmCost);

    const watcher = createCueWatcher();
    pollCues(watcher, state, 1, state.tick * 0.05);

    // Finish initial farm, then lower its remaining food to 2 so it depletes quickly.
    let farm = state.entities.find(e => e.kind === 'farm' && e.owner === 1)!;
    for (let i = 0; i < 40 * TICKS_PER_SECOND && farm.buildProgress !== undefined; i++) stepGame(state);
    expect(farm.buildProgress).toBeUndefined();
    expect(farm.amount).toBe(farmFood);
    farm.amount = 2;

    // Step through depletion -> auto-reseed deducts exact DAT wood cost and emits zero farm_depleted cues!
    const cuesDuringReseed: string[] = [];
    let reseeded: Entity | undefined;
    for (let i = 0; i < 40 * TICKS_PER_SECOND; i++) {
      stepGame(state);
      cuesDuringReseed.push(...pollCues(watcher, state, 1, state.tick * 0.05));
      reseeded = state.entities.find(e => e.kind === 'farm' && e.owner === 1 && e.id !== farm.id && !e.dead);
      if (reseeded && reseeded.buildProgress === undefined) break;
    }
    expect(reseeded).toBeDefined();
    expect(reseeded!.buildProgress).toBeUndefined();
    expect(reseeded!.amount).toBe(farmFood);
    expect(playerFor(state, 1).wood).toBe(0);
    expect(cuesDuringReseed).not.toContain('farm_depleted');

    // Now with 0 wood left, deplete the reseeded farm -> goes fallow and alerts farm_depleted cleanly.
    reseeded!.amount = 1;
    let sawDepleted = false;
    for (let i = 0; i < 40 * TICKS_PER_SECOND; i++) {
      stepGame(state);
      if (pollCues(watcher, state, 1, state.tick * 0.05).includes('farm_depleted')) {
        sawDepleted = true;
        break;
      }
    }
    // Advance past RESEED_GRACE if needed.
    if (!sawDepleted) {
      for (let i = 0; i < Math.ceil(RESEED_GRACE * TICKS_PER_SECOND) + 5; i++) {
        stepGame(state);
        if (pollCues(watcher, state, 1, state.tick * 0.05).includes('farm_depleted')) {
          sawDepleted = true;
          break;
        }
      }
    }
    expect(sawDepleted).toBe(true);
    expect(Number.isFinite(playerFor(state, 1).food)).toBe(true);
    expect(Number.isFinite(playerFor(state, 1).wood)).toBe(true);
  });

  it('enforces single-farmer exclusivity and cleanly rebuilds a fallow farm plot once wood is available', () => {
    const state = createGame(1102);
    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    addMill(state, tc.position);
    const workers = state.entities.filter(e => e.owner === 1 && e.kind === 'villager');
    expect(workers.length).toBeGreaterThanOrEqual(2);

    const plotA = findFarmPlot(state, tc.position);
    const rules = buildingRulesFor(state, 1, 'farm');
    const farmFood = playerAttributeFor(state, 1, 'farmFoodAmount') ?? 175;
    const farmA: Entity = {
      id: state.nextId++, kind: 'farm', owner: 1, position: plotA,
      hp: rules.hp, maxHp: rules.hp, radius: rules.radius, amount: farmFood,
      activity: 'idle', order: { kind: 'idle' },
    };
    state.entities.push(farmA);

    // Send two villagers to the single active farm -> only ONE claims farmA (no double-claim!).
    expect(applyCommand(state, {
      kind: 'order', player: 1, entityIds: [workers[0].id, workers[1].id],
      target: farmA.position, targetId: farmA.id,
    }).ok).toBe(true);
    const claimants = workers.filter(w => w.order.kind === 'gather' && w.order.targetId === farmA.id);
    expect(claimants).toHaveLength(1);

    // Deplete farmA to fallow, then rebuild on the exact same plot once wood is available.
    farmA.amount = 0;
    farmA.dead = true;
    const farmCost = rules.cost.wood;
    playerFor(state, 1).wood = farmCost;
    const foodBefore = playerFor(state, 1).food;

    expect(applyCommand(state, {
      kind: 'build', player: 1, builderIds: [workers[0].id], building: 'farm', target: plotA,
    }).ok).toBe(true);
    expect(playerFor(state, 1).wood).toBe(0);

    const rebuilt = state.entities.find(e => e.kind === 'farm' && e.owner === 1 && e.id !== farmA.id && !e.dead)!;
    expect(rebuilt).toBeDefined();
    for (let i = 0; i < 40 * TICKS_PER_SECOND && rebuilt.buildProgress !== undefined; i++) stepGame(state);
    expect(rebuilt.buildProgress).toBeUndefined();
    expect(rebuilt.amount).toBe(farmFood);
    // No free food granted on rebuild.
    expect(playerFor(state, 1).food).toBe(foodBefore);
    expect(Number.isFinite(rebuilt.amount)).toBe(true);
  });
});
