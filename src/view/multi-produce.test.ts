import { describe, expect, it } from 'vitest';
import { TRAINING_QUEUE_LIMIT, applyCommand, createGame, queuedCount } from '../sim/game';
import type { BuildingKind, Entity, GameState, PlayerId } from '../sim/types';
import { playerFor } from '../sim/army-teams';
import {
  eligibleProducersForUnit,
  pickBalancedProducer,
  planMultiBuildingRallyCommands,
} from './multi-produce';

function addBuilding(
  state: GameState,
  owner: PlayerId,
  kind: BuildingKind,
  x: number,
  y: number,
  extra: Partial<Entity> = {},
): Entity {
  const rule = state.rules.buildings[kind];
  const building: Entity = {
    id: state.nextId++,
    kind,
    owner,
    position: { x, y },
    hp: rule.hp,
    maxHp: rule.hp,
    radius: rule.radius,
    activity: 'idle',
    order: { kind: 'idle' },
    ...extra,
  };
  state.entities.push(building);
  return building;
}

describe('AoE2:DE multi-building production queue load-balancing & rally points', () => {
  it('balances sequential single-click training across 3 selected Barracks by shortest queue with lowest-ID tie-break', () => {
    const state = createGame(341);
    playerFor(state, 1).food = 5000;
    playerFor(state, 1).gold = 5000;

    const b1 = addBuilding(state, 1, 'barracks', 30, 30);
    const b2 = addBuilding(state, 1, 'barracks', 35, 30);
    const b3 = addBuilding(state, 1, 'barracks', 40, 30);

    // Pass selectedIds in reversed order [b3, b1, b2] to prove tie-break is strictly by lowest building ID!
    const reversedSelection = [b3.id, b1.id, b2.id];

    const chosenOrder: number[] = [];
    for (let i = 0; i < 7; i++) {
      const producer = pickBalancedProducer(state, 1, reversedSelection, 'militia');
      expect(producer).toBeDefined();
      chosenOrder.push(producer!.id);
      expect(applyCommand(state, {
        kind: 'train',
        player: 1,
        buildingId: producer!.id,
        unit: 'militia',
      }).ok).toBe(true);
    }

    // Round-robin by shortest queue, lowest ID first: b1, b2, b3, b1, b2, b3, b1 -> depths [3, 2, 2]
    expect(chosenOrder).toEqual([b1.id, b2.id, b3.id, b1.id, b2.id, b3.id, b1.id]);
    expect([queuedCount(b1), queuedCount(b2), queuedCount(b3)]).toEqual([3, 2, 2]);
  });

  it('skips incomplete, dead, enemy, wrong-building-kind, and queue-capped buildings cleanly', () => {
    const state = createGame(342);
    playerFor(state, 1).age = 1;
    playerFor(state, 1).researched.push('feudal-age');
    playerFor(state, 1).food = 10_000;
    playerFor(state, 1).wood = 10_000;
    playerFor(state, 1).gold = 10_000;

    const barracks = addBuilding(state, 1, 'barracks', 20, 20);
    const rangeFull = addBuilding(state, 1, 'archery-range', 25, 20);
    const rangeOpen = addBuilding(state, 1, 'archery-range', 30, 20);
    const rangeIncomplete = addBuilding(state, 1, 'archery-range', 35, 20, { buildProgress: 0.6 });
    const rangeDead = addBuilding(state, 1, 'archery-range', 40, 20, { dead: true });
    const rangeEnemy = addBuilding(state, 2, 'archery-range', 45, 20);

    // Fill rangeFull to TRAINING_QUEUE_LIMIT (15)
    for (let i = 0; i < TRAINING_QUEUE_LIMIT; i++) {
      expect(applyCommand(state, { kind: 'train', player: 1, buildingId: rangeFull.id, unit: 'archer' }).ok).toBe(true);
    }
    expect(queuedCount(rangeFull)).toBe(TRAINING_QUEUE_LIMIT);

    const allIds = [
      barracks.id,
      rangeFull.id,
      rangeOpen.id,
      rangeIncomplete.id,
      rangeDead.id,
      rangeEnemy.id,
    ];

    expect(eligibleProducersForUnit(state, 1, allIds, 'archer').map(b => b.id)).toEqual([
      rangeFull.id,
      rangeOpen.id,
    ]);

    // Even though rangeFull has a lower ID, it is at TRAINING_QUEUE_LIMIT, so rangeOpen is chosen!
    expect(pickBalancedProducer(state, 1, allIds, 'archer')?.id).toBe(rangeOpen.id);

    // Fill rangeOpen to TRAINING_QUEUE_LIMIT -> now returns undefined (all eligible buildings full)
    for (let i = 0; i < TRAINING_QUEUE_LIMIT; i++) {
      expect(applyCommand(state, { kind: 'train', player: 1, buildingId: rangeOpen.id, unit: 'archer' }).ok).toBe(true);
    }
    expect(pickBalancedProducer(state, 1, allIds, 'archer')).toBeUndefined();
  });

  it('sets rally points across all selected completed owned production buildings on ground or resource right-click', () => {
    const state = createGame(343);
    const tc1 = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    const tc2 = addBuilding(state, 1, 'town-center', 34, 34);
    const barracks = addBuilding(state, 1, 'barracks', 38, 34);
    const house = addBuilding(state, 1, 'house', 42, 34); // non-production building
    const incompleteBarracks = addBuilding(state, 1, 'barracks', 46, 34, { buildProgress: 0.4 });
    const enemyBarracks = addBuilding(state, 2, 'barracks', 50, 34);

    const selected = [enemyBarracks.id, barracks.id, house.id, incompleteBarracks.id, tc2.id, tc1.id];

    // 1) Ground rally point across 3 production buildings (sorted by ascending ID)
    const groundCmds = planMultiBuildingRallyCommands(state, 1, selected, { x: 44.5, y: 48.25 });
    expect(groundCmds).toEqual([
      { kind: 'rally', player: 1, buildingId: tc1.id, target: { x: 44.5, y: 48.25 } },
      { kind: 'rally', player: 1, buildingId: tc2.id, target: { x: 44.5, y: 48.25 } },
      { kind: 'rally', player: 1, buildingId: barracks.id, target: { x: 44.5, y: 48.25 } },
    ]);
    for (const cmd of groundCmds) expect(applyCommand(state, cmd).ok).toBe(true);
    expect(tc1.rally).toEqual({ target: { x: 44.5, y: 48.25 } });
    expect(tc2.rally).toEqual({ target: { x: 44.5, y: 48.25 } });
    expect(barracks.rally).toEqual({ target: { x: 44.5, y: 48.25 } });

    // 2) Resource target rally point (e.g. gold/tree/berries) propagates targetId + position to all 3 buildings
    const tree = state.entities.find(e => e.kind === 'resource')!;
    const resourceCmds = planMultiBuildingRallyCommands(state, 1, [tc1.id, tc2.id], { x: 0, y: 0 }, tree);
    expect(resourceCmds).toEqual([
      { kind: 'rally', player: 1, buildingId: tc1.id, target: { ...tree.position }, targetId: tree.id },
      { kind: 'rally', player: 1, buildingId: tc2.id, target: { ...tree.position }, targetId: tree.id },
    ]);
    for (const cmd of resourceCmds) expect(applyCommand(state, cmd).ok).toBe(true);
    expect(tc1.rally?.targetId).toBe(tree.id);
    expect(tc2.rally?.targetId).toBe(tree.id);
  });

  it('yields cleanly to minimap groundOnly, mobile unit orders, and TC/Tower hostile target-fire orders', () => {
    const state = createGame(344);
    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    const tc2 = addBuilding(state, 1, 'town-center', 34, 34);
    const villager = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
    const enemyScout = state.entities.find(e => e.owner === 2 && !e.dead && e.kind !== 'town-center')!;
    const tower = addBuilding(state, 1, 'watch-tower', 36, 36);

    // Minimap right-click (groundOnly: true) never sets building rally points
    expect(planMultiBuildingRallyCommands(state, 1, [tc.id, tc2.id], { x: 20, y: 20 }, undefined, { groundOnly: true }))
      .toEqual([]);

    // Mixed selection containing a mobile unit yields to unit movement/orders
    expect(planMultiBuildingRallyCommands(state, 1, [tc.id, villager.id], { x: 20, y: 20 }))
      .toEqual([]);

    // Right-clicking a hostile enemy unit with TCs selected yields to defensive target-fire order
    expect(planMultiBuildingRallyCommands(state, 1, [tc.id, tc2.id], enemyScout.position, enemyScout))
      .toEqual([]);

    // Selected Watch Tower (shooting non-production building) yields to tower target-clear order
    expect(planMultiBuildingRallyCommands(state, 1, [tower.id], { x: 20, y: 20 }))
      .toEqual([]);
  });
});
