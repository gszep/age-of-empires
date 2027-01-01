import { describe, expect, it } from 'vitest';
import { addNode, createGame } from '../sim/game';
import { FALLBACK_RULES } from '../sim/data';
import type { Entity } from '../sim/types';
import {
  applySelectionMemberClick,
  countResourceWorkers,
  selectionMemberTooltip,
} from './eco-counters';

function makeVillager(id: number, overrides: Partial<Entity> = {}): Entity {
  const rule = FALLBACK_RULES.units.villager;
  return {
    id,
    kind: 'villager',
    owner: 1,
    position: { x: 20, y: 20 },
    hp: rule.hp,
    maxHp: rule.hp,
    radius: rule.radius,
    activity: 'idle',
    order: { kind: 'idle' },
    ...overrides,
  };
}

describe('top-bar resource gatherer counters', () => {
  it('counts active gatherers accurately across all 4 resources, hunting, carrying return, and garrisoned villagers without double-counting', () => {
    const state = createGame(402, FALLBACK_RULES);
    state.entities = state.entities.filter(e => e.owner === 2 || e.kind === 'town-center');
    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;

    const tree = addNode(state, 'tree', { x: 25, y: 20 });
    const gold = addNode(state, 'gold', { x: 28, y: 20 });
    const stone = addNode(state, 'stone', { x: 30, y: 20 });
    const deer: Entity = {
      id: state.nextId++,
      kind: 'deer',
      owner: 0,
      position: { x: 22, y: 25 },
      hp: 5,
      maxHp: 5,
      radius: 0.3,
      resourceKind: 'food',
      amount: 140,
      activity: 'idle',
      order: { kind: 'idle' },
    };
    state.entities.push(deer);

    // 1. Lumberjack actively chopping tree
    const vWood = makeVillager(state.nextId++, { activity: 'gathering', order: { kind: 'gather', targetId: tree.id } });
    // 2. Gold miner carrying leftover wood from prior task -> must count as GOLD, not wood!
    const vGold = makeVillager(state.nextId++, {
      activity: 'moving',
      carrying: { kind: 'wood', node: 'tree', task: 'lumberjack', amount: 4 },
      order: { kind: 'gather', targetId: gold.id },
    });
    // 3. Stone miner returning with full stone load after node disappeared -> must count as STONE!
    const vStoneReturn = makeVillager(state.nextId++, {
      activity: 'carrying',
      carrying: { kind: 'stone', node: 'stone', task: 'stonemason', amount: 10 },
      order: { kind: 'gather', targetId: 999_999 },
    });
    // 4. Hunter attacking living deer -> must count as FOOD!
    const vHunter = makeVillager(state.nextId++, {
      activity: 'attacking',
      order: { kind: 'attack', targetId: deer.id },
    });
    // 5. Idle villager holding leftover food -> must count as IDLE, not food!
    const vIdleWithCargo = makeVillager(state.nextId++, {
      activity: 'idle',
      carrying: { kind: 'food', node: 'berries', task: 'forager', amount: 3 },
      order: { kind: 'idle' },
    });
    // 6. Builder carrying wood while building -> neither idle nor wood gatherer!
    const vBuilder = makeVillager(state.nextId++, {
      activity: 'building',
      carrying: { kind: 'wood', node: 'tree', task: 'lumberjack', amount: 5 },
      order: { kind: 'build', targetId: tc.id },
    });
    // 7. Garrisoned villager inside TC -> counted in total villagers, not idle/gathering!
    const vGarrisoned = makeVillager(state.nextId++);
    tc.garrison = [vGarrisoned];

    // Unused stone node reference kept live in state
    expect(stone.resourceKind).toBe('stone');
    state.entities.push(vWood, vGold, vStoneReturn, vHunter, vIdleWithCargo, vBuilder);

    const counts = countResourceWorkers(state, 1);
    expect(counts.villagers).toBe(7);
    expect(counts.workers).toEqual({ wood: 1, food: 1, gold: 1, stone: 1 });
    expect(counts.idle).toBe(1);
  });
});

describe('multi-selection portrait tooltips and Ctrl/Shift click filtering', () => {
  it('formats authentic AoE2:DE selection member tooltip text', () => {
    const tip = selectionMemberTooltip('Villager');
    expect(tip).toContain('Click to select this Villager.');
    expect(tip).toContain('Hold down CTRL and click to unselect.');
    expect(tip).toContain('Hold SHIFT and click to select all of this type.');
  });

  it('supports single select, Ctrl+click unselect, Shift+click filter by type, and Ctrl+Shift+click remove type', () => {
    const entities: Entity[] = [
      makeVillager(1),
      makeVillager(2),
      { ...makeVillager(3), kind: 'archer' },
      { ...makeVillager(4), kind: 'archer' },
    ];
    const group = [1, 2, 3, 4];

    // Normal click: select single member
    expect(applySelectionMemberClick(group, entities, 3)).toEqual([3]);
    // Ctrl+click: remove single member
    expect(applySelectionMemberClick(group, entities, 2, { ctrlKey: true })).toEqual([1, 3, 4]);
    // Meta+click: remove single member
    expect(applySelectionMemberClick(group, entities, 3, { metaKey: true })).toEqual([1, 2, 4]);
    // Shift+click: keep only same unit kind
    expect(applySelectionMemberClick(group, entities, 3, { shiftKey: true })).toEqual([3, 4]);
    // Ctrl+Shift+click: remove all of that unit kind
    expect(applySelectionMemberClick(group, entities, 1, { ctrlKey: true, shiftKey: true })).toEqual([3, 4]);
  });
});
