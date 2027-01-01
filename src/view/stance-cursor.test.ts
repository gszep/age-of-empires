import { describe, expect, it } from 'vitest';
import { addNode, createGame } from '../sim/game';
import type { Entity } from '../sim/types';
import { ramGarrisonButton, unitStopSlotButton } from './command-grid';
import { contextCursor } from './cursors';

function spawn(state: ReturnType<typeof createGame>, kind: Entity['kind'], owner: 1 | 2, extra: Partial<Entity> = {}): Entity {
  const entity: Entity = {
    id: state.nextId++,
    kind,
    owner,
    position: { x: 40.5, y: 40.5 },
    hp: 60,
    maxHp: 60,
    radius: 0.4,
    activity: 'idle',
    order: { kind: 'idle' },
    ...extra,
  };
  state.entities.push(entity);
  return entity;
}

describe('hover cursors, attack-ground reticle and unit command tooltips', () => {
  it('classifies sword, axe, pickaxe, hammer, garrison, rally, unload and attack-ground cursors', () => {
    const state = createGame(71);
    const villager = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    const militia = spawn(state, 'militia', 1);
    const ram = spawn(state, 'battering-ram', 1, { hp: 175, maxHp: 175 });
    const enemy = spawn(state, 'militia', 2);
    const tree = addNode(state, 'tree', { x: 42.5, y: 40.5 });
    const gold = addNode(state, 'gold', { x: 44.5, y: 40.5 });
    const stone = addNode(state, 'stone', { x: 46.5, y: 40.5 });
    const foundation = spawn(state, 'house', 1, { buildProgress: 0.4, hp: 50, maxHp: 550 });
    const damaged = spawn(state, 'house', 1, { hp: 100, maxHp: 550 });

    expect(contextCursor(state, 1, [militia], enemy.position, enemy)).toBe('attack');
    expect(contextCursor(state, 1, [villager], tree.position, tree)).toBe('chop');
    expect(contextCursor(state, 1, [villager], gold.position, gold)).toBe('mine_gold');
    expect(contextCursor(state, 1, [villager], stone.position, stone)).toBe('mine_stone');
    expect(contextCursor(state, 1, [villager], foundation.position, foundation)).toBe('build');
    expect(contextCursor(state, 1, [villager], damaged.position, damaged)).toBe('repair');
    expect(contextCursor(state, 1, [villager], tc.position, tc)).toBe('garrison');
    expect(contextCursor(state, 1, [militia], ram.position, ram, { boardRam: true })).toBe('garrison');
    expect(contextCursor(state, 1, [tc], { x: 50, y: 50 }, undefined, { rally: true })).toBe('flag');
    expect(contextCursor(state, 1, [militia], { x: 50, y: 50 }, undefined, { attackGround: true })).toBe('attack');
    expect(contextCursor(state, 1, [militia], { x: 50, y: 50 }, undefined, { attackGround: true, replay: true })).toBe('default');
  });

  it('attaches structured tooltips to Stop, Auto Scout and Garrison command buttons', () => {
    const state = createGame(72);
    const scout = state.entities.find(e => e.owner === 1 && e.kind === 'scout-cavalry')!;
    const villager = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;

    const autoScout = unitStopSlotButton([scout], () => true, { slot: 10 })!;
    expect(autoScout.id).toBe('auto-scout');
    expect(autoScout.tooltip?.title).toBe('Auto Scout');
    expect(autoScout.tooltip?.body?.[0]).toContain('Automatically explore');

    const stop = unitStopSlotButton([villager], () => false, { slot: 10 })!;
    expect(stop.id).toBe('stop');
    expect(stop.tooltip?.title).toBe('Stop');
    expect(stop.tooltip?.body?.[0]).toContain('Halt the selected units');

    const garrison = ramGarrisonButton(true)!;
    expect(garrison.id).toBe('garrison');
    expect(garrison.tooltip?.title).toBe('Garrison');
    expect(garrison.tooltip?.body?.[0]).toContain('Alt+right-click');
  });
});
