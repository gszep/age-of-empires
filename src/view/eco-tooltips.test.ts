import { describe, expect, it } from 'vitest';
import { createGame } from '../sim/game';
import { FALLBACK_RULES } from '../sim/data';
import type { Entity } from '../sim/types';
import { resourceSlotTooltips } from './eco-tooltips';
import { playerFor } from '../sim/army-teams';

const relicStub = (id: number): Entity => ({
  id,
  kind: 'relic',
  owner: 0,
  position: { x: 0, y: 0 },
  hp: 1,
  maxHp: 1,
  radius: 0.3,
  activity: 'idle',
  order: { kind: 'idle' },
});

describe('AoE2:DE topbar resource-slot eco-breakdown hover tooltips', () => {
  it('summarizes own gatherers by role, carried amounts, trade carts, and stored relics', () => {
    const state = createGame(42, FALLBACK_RULES);
    playerFor(state, 1).wood = 420;
    playerFor(state, 1).food = 310;
    playerFor(state, 1).gold = 180;
    playerFor(state, 1).stone = 200;

    state.entities.push(
      {
        id: 9100, kind: 'resource', owner: 0, resourceKind: 'wood', node: 'tree',
        position: { x: 10, y: 10 }, hp: 1, maxHp: 1, radius: 0.4, amount: 100,
        activity: 'idle', order: { kind: 'idle' },
      },
      {
        id: 9101, kind: 'farm', owner: 1,
        position: { x: 14, y: 10 }, hp: 480, maxHp: 480, radius: 1.4, amount: 175,
        activity: 'idle', order: { kind: 'idle' },
      },
      {
        id: 9102, kind: 'sheep', owner: 1,
        position: { x: 16, y: 10 }, hp: 7, maxHp: 7, radius: 0.3, amount: 100,
        activity: 'idle', order: { kind: 'idle' },
      },
      {
        id: 9103, kind: 'resource', owner: 0, resourceKind: 'gold', node: 'gold',
        position: { x: 18, y: 10 }, hp: 1, maxHp: 1, radius: 0.6, amount: 800,
        activity: 'idle', order: { kind: 'idle' },
      },
      {
        id: 9104, kind: 'resource', owner: 0, resourceKind: 'stone', node: 'stone',
        position: { x: 20, y: 10 }, hp: 1, maxHp: 1, radius: 0.6, amount: 350,
        activity: 'idle', order: { kind: 'idle' },
      },
      {
        id: 9200, kind: 'monastery', owner: 1,
        position: { x: 22, y: 10 }, hp: 2100, maxHp: 2100, radius: 1.5,
        relics: [relicStub(9501)],
        activity: 'idle', order: { kind: 'idle' },
      },
      {
        id: 9201, kind: 'trade-cart', owner: 1,
        position: { x: 24, y: 10 }, hp: 70, maxHp: 70, radius: 0.4,
        activity: 'idle', order: { kind: 'idle' },
      },
    );

    const vils = state.entities.filter(e => e.owner === 1 && e.kind === 'villager');
    vils[0].order = { kind: 'gather', targetId: 9100 };
    vils[0].carrying = { kind: 'wood', amount: 10 };
    vils[1].order = { kind: 'gather', targetId: 9101 };
    vils[1].carrying = { kind: 'food', amount: 8 };
    vils[2].order = { kind: 'gather', targetId: 9102 };
    vils[2].carrying = { kind: 'food', amount: 6 };

    state.entities.push(
      {
        id: 9300, kind: 'villager', owner: 1,
        position: { x: 18, y: 11 }, hp: 25, maxHp: 25, radius: 0.3,
        carrying: { kind: 'gold', amount: 7 },
        activity: 'idle', order: { kind: 'gather', targetId: 9103 },
      },
      {
        id: 9301, kind: 'villager', owner: 1,
        position: { x: 20, y: 11 }, hp: 25, maxHp: 25, radius: 0.3,
        carrying: { kind: 'stone', amount: 5 },
        activity: 'idle', order: { kind: 'gather', targetId: 9104 },
      },
    );

    const tips = resourceSlotTooltips(state, 1);
    expect(tips.wood).toBe('Wood: 420 — 1 lumberjack (carrying 10)');
    expect(tips.food).toBe('Food: 310 — 1 farmer, 1 shepherd (carrying 14)');
    expect(tips.gold).toBe('Gold: 180 — 1 miner (carrying 7) · 1 trade cart · 1 Relic');
    expect(tips.stone).toBe('Stone: 200 — 1 miner (carrying 5)');
  });

  it('strictly excludes enemy gatherers, trade carts, and relics (zero enemy leakage)', () => {
    const state = createGame(42, FALLBACK_RULES);
    state.entities.push(
      {
        id: 9400, kind: 'monastery', owner: 2,
        position: { x: 70, y: 70 }, hp: 2100, maxHp: 2100, radius: 1.5,
        relics: [relicStub(9502), relicStub(9503), relicStub(9504)],
        activity: 'idle', order: { kind: 'idle' },
      },
      {
        id: 9401, kind: 'trade-cart', owner: 2,
        position: { x: 72, y: 70 }, hp: 70, maxHp: 70, radius: 0.4,
        activity: 'idle', order: { kind: 'idle' },
      },
    );
    const enemyVil = state.entities.find(e => e.owner === 2 && e.kind === 'villager')!;
    enemyVil.carrying = { kind: 'gold', amount: 10 };

    const p1Tips = resourceSlotTooltips(state, 1);
    expect(p1Tips.gold).not.toContain('Relic');
    expect(p1Tips.gold).not.toContain('trade cart');
    expect(p1Tips.gold).not.toContain('trade cog');
    expect(p1Tips.gold).not.toContain('carrying');
    expect(p1Tips.gold).toContain('0 miners');
  });

  it('includes owned Trade Cogs alongside miners, Trade Carts, and Relics in the Gold tooltip while excluding enemy/dead cogs (#463)', () => {
    const state = createGame(463, FALLBACK_RULES);
    playerFor(state, 1).gold = 250;
    state.entities.push(
      {
        id: 9601, kind: 'trade-cart', owner: 1,
        position: { x: 24, y: 10 }, hp: 70, maxHp: 70, radius: 0.4,
        carrying: { kind: 'gold', amount: 22 },
        activity: 'carrying', order: { kind: 'trade', targetId: 900 },
      },
      {
        id: 9602, kind: 'trade-cog', owner: 1,
        position: { x: 26, y: 10 }, hp: 80, maxHp: 80, radius: 0.5,
        carrying: { kind: 'gold', amount: 18 },
        activity: 'carrying', order: { kind: 'trade', targetId: 901 },
      },
      {
        id: 9603, kind: 'trade-cog', owner: 1,
        position: { x: 27, y: 10 }, hp: 80, maxHp: 80, radius: 0.5,
        activity: 'moving', order: { kind: 'trade', targetId: 901 },
      },
      {
        id: 9604, kind: 'trade-cog', owner: 1, dead: true,
        position: { x: 28, y: 10 }, hp: 0, maxHp: 80, radius: 0.5,
        activity: 'idle', order: { kind: 'idle' },
      },
      {
        id: 9605, kind: 'trade-cog', owner: 2,
        position: { x: 72, y: 70 }, hp: 80, maxHp: 80, radius: 0.5,
        carrying: { kind: 'gold', amount: 99 },
        activity: 'carrying', order: { kind: 'trade', targetId: 902 },
      },
    );

    const tips = resourceSlotTooltips(state, 1);
    expect(tips.gold).toBe('Gold: 250 — 0 miners (carrying 40) · 1 trade cart · 2 trade cogs');
  });
});
