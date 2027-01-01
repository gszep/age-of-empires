import { describe, expect, it } from 'vitest';
import { applyCommand, createGame, queuedCount, TRAINING_QUEUE_LIMIT } from '../sim/game';
import type { BuildingKind, Entity } from '../sim/types';
import { BATCH_TRAIN_COUNT, planTrainBatch } from './shift-train';
import { playerFor } from '../sim/army-teams';

function addBuilding(state: ReturnType<typeof createGame>, kind: BuildingKind, x: number, y: number): Entity {
  const rule = state.rules.buildings[kind];
  const building: Entity = {
    id: state.nextId++,
    kind,
    owner: 1,
    position: { x, y },
    hp: rule.hp,
    maxHp: rule.hp,
    radius: rule.radius,
    activity: 'idle',
    order: { kind: 'idle' },
  };
  state.entities.push(building);
  return building;
}

describe('Shift+5 batch training and queue cancellation', () => {
  it('queues up to 5 units on Shift+Click and stops gracefully at affordability without refusal spam', () => {
    const state = createGame(81);
    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    const vilCost = state.rules.units.villager.cost.food;

    // Plenty of food -> queues full 5 villagers
    playerFor(state, 1).food = vilCost * 10;
    const full = planTrainBatch(state, 1, [tc], 'villager', BATCH_TRAIN_COUNT);
    expect(full.commands).toHaveLength(5);
    expect(full.refusal).toBeUndefined();
    for (const cmd of full.commands) expect(applyCommand(state, cmd).ok).toBe(true);
    expect(queuedCount(tc)).toBe(5);
    expect(playerFor(state, 1).food).toBe(vilCost * 5);

    // Only enough food for 2 more -> queues exactly 2, no refusal
    playerFor(state, 1).food = vilCost * 2 + 10;
    const partial = planTrainBatch(state, 1, [tc], 'villager', BATCH_TRAIN_COUNT);
    expect(partial.commands).toHaveLength(2);
    expect(partial.refusal).toBeUndefined();
    for (const cmd of partial.commands) expect(applyCommand(state, cmd).ok).toBe(true);
    expect(queuedCount(tc)).toBe(7);

    // Zero food -> 0 commands + single clean refusal
    playerFor(state, 1).food = 0;
    const none = planTrainBatch(state, 1, [tc], 'villager', BATCH_TRAIN_COUNT);
    expect(none.commands).toEqual([]);
    expect(none.refusal).toBe('not enough food');
  });

  it('caps Shift+5 cleanly at TRAINING_QUEUE_LIMIT without overflow', () => {
    const state = createGame(82);
    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    playerFor(state, 1).food = 10_000;
    for (let i = 0; i < TRAINING_QUEUE_LIMIT - 2; i++) {
      expect(applyCommand(state, { kind: 'train', player: 1, buildingId: tc.id, unit: 'villager' }).ok).toBe(true);
    }

    const plan = planTrainBatch(state, 1, [tc], 'villager', BATCH_TRAIN_COUNT);
    expect(plan.commands).toHaveLength(2);
    expect(plan.refusal).toBeUndefined();
    for (const cmd of plan.commands) expect(applyCommand(state, cmd).ok).toBe(true);
    expect(queuedCount(tc)).toBe(TRAINING_QUEUE_LIMIT);

    const capped = planTrainBatch(state, 1, [tc], 'villager', BATCH_TRAIN_COUNT);
    expect(capped.commands).toEqual([]);
    expect(capped.refusal).toBe('Training queue is full');
  });

  it('balances Shift+5 training across multiple selected buildings by shortest queue', () => {
    const state = createGame(83);
    playerFor(state, 1).food = 5000;
    playerFor(state, 1).gold = 5000;
    const b1 = addBuilding(state, 'barracks', 30, 30);
    const b2 = addBuilding(state, 'barracks', 35, 30);
    const b3 = addBuilding(state, 'barracks', 40, 30);

    const plan = planTrainBatch(state, 1, [b1, b2, b3], 'militia', BATCH_TRAIN_COUNT);
    expect(plan.commands).toHaveLength(5);
    for (const cmd of plan.commands) expect(applyCommand(state, cmd).ok).toBe(true);
    expect([queuedCount(b1), queuedCount(b2), queuedCount(b3)]).toEqual([2, 2, 1]);
  });

  it('cancels a queued training entry cleanly with full resource refund', () => {
    const state = createGame(84);
    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    const vilCost = state.rules.units.villager.cost.food;
    playerFor(state, 1).food = vilCost * 6;

    const plan = planTrainBatch(state, 1, [tc], 'villager', BATCH_TRAIN_COUNT);
    for (const cmd of plan.commands) expect(applyCommand(state, cmd).ok).toBe(true);
    expect(playerFor(state, 1).food).toBe(vilCost);
    expect(queuedCount(tc)).toBe(5);

    // Cancel a queued waiting entry (index 2) -> full refund of 1 villager
    expect(applyCommand(state, { kind: 'cancel-train', player: 1, buildingId: tc.id, index: 2 }).ok).toBe(true);
    expect(queuedCount(tc)).toBe(4);
    expect(playerFor(state, 1).food).toBe(vilCost * 2);
  });
});
