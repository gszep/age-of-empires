import { describe, expect, it } from 'vitest';
import { createArmyGame } from '../sim/army-scenario';
import { FALLBACK_RULES } from '../sim/data';
import { createGame } from '../sim/game';
import type { Entity, GameState, PlayerId, UnitKind } from '../sim/types';
import {
  carryStatForSelection,
  describeCarryDisplay,
  effectiveCarryCapacity,
  formatCarryReadout,
} from './carry-display';
import { selectionStatsForEntity } from './hud';
import { playerFor } from '../sim/army-teams';

function makeUnit(
  state: GameState,
  kind: UnitKind,
  owner: PlayerId,
  overrides: Partial<Entity> = {},
): Entity {
  const rule = state.rules.units[kind];
  const entity: Entity = {
    id: state.nextId++,
    kind,
    owner,
    position: { x: 20, y: 20 },
    hp: rule.hp,
    maxHp: rule.hp,
    radius: rule.radius,
    activity: 'idle',
    order: { kind: 'idle' },
    ...overrides,
  };
  state.entities.push(entity);
  return entity;
}

describe('AoE2:DE carry-capacity readout for Villagers, Fishing Ships, Traders, and Relic Monks', () => {
  it('computes exact Villager carry capacity across base DAT rules, Wheelbarrow, Hand Cart, and task variants', () => {
    const state = createGame(601);
    // Register DAT-equivalent Wheelbarrow (+25% / +3) and Hand Cart (+50% over Wheelbarrow -> 20) effects.
    state.rules = {
      ...state.rules,
      technologies: {
        ...state.rules.technologies,
        wheelbarrow: {
          techId: 213,
          name: 'Wheelbarrow',
          cost: { food: 175, wood: 50, gold: 0, stone: 0 },
          researchSeconds: 75,
          researchedAt: 'town-center',
          requiresAge: 1,
          button: 7,
          effects: [
            { unit: 'villager-lumberjack', attribute: 'carryCapacity', operation: 'add', amount: 3 },
            { unit: 'villager-farmer', attribute: 'carryCapacity', operation: 'add', amount: 3 },
          ],
        },
        'hand-cart': {
          techId: 249,
          name: 'Hand Cart',
          cost: { food: 300, wood: 200, gold: 0, stone: 0 },
          researchSeconds: 55,
          researchedAt: 'town-center',
          requiresAge: 2,
          requires: ['wheelbarrow'],
          button: 7,
          effects: [
            { unit: 'villager-lumberjack', attribute: 'carryCapacity', operation: 'add', amount: 7 },
            { unit: 'villager-farmer', attribute: 'carryCapacity', operation: 'add', amount: 7 },
          ],
        },
      },
    };

    const villager = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
    villager.carrying = { kind: 'wood', amount: 7 };

    expect(effectiveCarryCapacity(state, villager)).toBe(10);
    expect(formatCarryReadout(state, villager, 1)).toBe('7 / 10 Wood');
    expect(carryStatForSelection(state, villager, 1)).toEqual({
      icon: 'textures/ingame/staticons/wood.png',
      value: '7 / 10',
      title: 'Carrying: 7 / 10 Wood',
    });

    // Research Wheelbarrow -> 13 capacity.
    playerFor(state, 1).researched.push('wheelbarrow');
    expect(formatCarryReadout(state, villager, 1)).toBe('7 / 13 Wood');

    // Research Hand Cart -> 20 capacity.
    playerFor(state, 1).researched.push('hand-cart');
    expect(formatCarryReadout(state, villager, 1)).toBe('7 / 20 Wood');

    // Hunter task carries up to 35 food in base DAT rules.
    villager.carrying = { kind: 'food', amount: 18, task: 'hunter' };
    expect(formatCarryReadout(state, villager, 1)).toBe('18 / 35 Food');
  });

  it('formats Fishing Ships ("9 / 15 Food"), Trade Carts / Cogs ("24 Gold"), and Relic-carrying Monks ("Carrying Relic")', () => {
    const state = createGame(602);
    state.rules = {
      ...state.rules,
      technologies: {
        ...state.rules.technologies,
        'gillnets-carry': {
          techId: 9901,
          name: 'Fishing Hold',
          cost: { food: 0, wood: 0, gold: 0, stone: 0 },
          researchSeconds: 1,
          researchedAt: 'dock',
          requiresAge: 2,
          button: 1,
          effects: [{ unit: 'fishing-ship', attribute: 'carryCapacity', operation: 'add', amount: 5 }],
        },
      },
    };

    const fisher = makeUnit(state, 'fishing-ship', 1, {
      carrying: { kind: 'food', amount: 9 },
    });
    expect(formatCarryReadout(state, fisher, 1)).toBe('9 / 15 Food');
    playerFor(state, 1).researched.push('gillnets-carry');
    expect(formatCarryReadout(state, fisher, 1)).toBe('9 / 20 Food');

    const cart = makeUnit(state, 'trade-cart', 1, {
      carrying: { kind: 'gold', amount: 24 },
    });
    const cog = makeUnit(state, 'trade-cog', 1, {
      carrying: { kind: 'gold', amount: 42 },
    });
    expect(describeCarryDisplay(state, cart, 1)).toMatchObject({
      role: 'trader',
      label: '24 Gold',
      statValue: '24',
      capacity: 100,
      showCapacityRatio: false,
    });
    expect(formatCarryReadout(state, cog, 1)).toBe('42 Gold');

    const relic: Entity = {
      id: state.nextId++,
      kind: 'relic',
      owner: 0,
      position: { x: 10, y: 10 },
      hp: 100,
      maxHp: 100,
      radius: 0.3,
      activity: 'idle',
      order: { kind: 'idle' },
    };
    const monk = makeUnit(state, 'monk', 1, { relics: [relic] });
    expect(formatCarryReadout(state, monk, 1)).toBe('Carrying Relic');
    expect(carryStatForSelection(state, monk, 1)).toEqual({
      icon: 'textures/ingame/staticons/gold.png',
      value: 'Relic',
      title: 'Carrying Relic',
    });
  });

  it('enforces strict fog-of-war privacy: shares carry with co-op allies (sameSide) and hides enemy carry in selectionStatsForEntity', () => {
    const civ = FALLBACK_RULES.civilization.key;
    const state = createArmyGame(603, FALLBACK_RULES, [
      { id: 1, team: 1, civ },
      { id: 2, team: 1, civ },
      { id: 3, team: 2, civ },
    ]);

    const allyWorker = state.entities.find(e => e.owner === 2 && e.kind === 'villager')!;
    const enemyWorker = state.entities.find(e => e.owner === 3 && e.kind === 'villager')!;
    allyWorker.carrying = { kind: 'gold', amount: 8 };
    enemyWorker.carrying = { kind: 'gold', amount: 9 };

    // Seat 1 sees allied Seat 2's carried gold (team 1), but NEVER opposing Seat 3's carried gold (team 2).
    expect(formatCarryReadout(state, allyWorker, 1)).toBe('8 / 10 Gold');
    expect(formatCarryReadout(state, enemyWorker, 1)).toBeUndefined();

    const allyStats = selectionStatsForEntity(state, allyWorker, 1)!;
    expect(allyStats.some(s => s.value === '8 / 10' && s.title === 'Carrying: 8 / 10 Gold')).toBe(true);

    const enemyStats = selectionStatsForEntity(state, enemyWorker, 1)!;
    expect(enemyStats.some(s => s.title.startsWith('Carrying'))).toBe(false);
    expect(enemyStats.some(s => s.icon.endsWith('gold.png'))).toBe(false);

    // Explicit spectator revealAll opt-in exposes enemy carry cleanly.
    expect(formatCarryReadout(state, enemyWorker, 1, { revealAll: true })).toBe('9 / 10 Gold');
  });
});
