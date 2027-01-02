import { describe, expect, it } from 'vitest';
import { createArmyGame } from './army-scenario';
import { FALLBACK_RULES, TICKS_PER_SECOND } from './data';
import { applyCommand, createGame, isCarcass, stepGame } from './game';
import { distance } from './nav';
import type { AnimalKind, Entity, GameState, PlayerId, UnitKind } from './types';

function spawnAnimal(state: GameState, kind: AnimalKind, x: number, y: number, owner: 0 | PlayerId = 0): Entity {
  const rules = state.rules.units[kind];
  const entity: Entity = {
    id: state.nextId++,
    kind,
    owner,
    position: { x, y },
    hp: rules.hp,
    maxHp: rules.hp,
    radius: rules.radius,
    amount: rules.foodAmount,
    activity: 'idle',
    order: { kind: 'idle' },
  };
  state.entities.push(entity);
  return entity;
}

function spawnUnit(state: GameState, kind: UnitKind, owner: PlayerId, x: number, y: number): Entity {
  const rules = state.rules.units[kind];
  const entity: Entity = {
    id: state.nextId++,
    kind,
    owner,
    position: { x, y },
    hp: rules.hp,
    maxHp: rules.hp,
    radius: rules.radius,
    activity: 'idle',
    order: { kind: 'idle' },
  };
  state.entities.push(entity);
  return entity;
}

describe('boar luring, sheep claiming, and carcass decay audit', () => {
  it('claims Gaia sheep deterministically, transfers unguarded allied herds, and defends guarded herds', () => {
    const civ = FALLBACK_RULES.civilization.key;
    const state = createArmyGame(1201, FALLBACK_RULES, [
      { id: 1, team: 1, civ },
      { id: 2, team: 1, civ },
      { id: 3, team: 2, civ },
    ]);
    state.entities = state.entities.filter(e => e.kind === 'town-center');
    state.terrain.fill(0);

    // Uncontested Gaia sheep claimed by nearest player 1 scout.
    const sheep = spawnAnimal(state, 'sheep', 40, 40, 0);
    const scout1 = spawnUnit(state, 'scout-cavalry', 1, 41, 40);
    stepGame(state);
    expect(sheep.owner).toBe(1);

    // Allied co-op teammate (seat 2 on team 1) walking beside player 1's sheep does NOT steal while seat 1 guards it.
    const scout2 = spawnUnit(state, 'scout-cavalry', 2, 41, 40);
    for (let i = 0; i < 10; i++) stepGame(state);
    expect(sheep.owner).toBe(1);

    // Once seat 1's guard leaves range, allied teammate seat 2 collects the unguarded sheep (#447).
    scout1.position = { x: 10, y: 10 };
    for (let i = 0; i < 10; i++) stepGame(state);
    expect(sheep.owner).toBe(2);

    // Contested defended sheep: enemy seat 3 walks up while owner seat 2 is also right next to it -> stays player 2.
    const enemy3 = spawnUnit(state, 'scout-cavalry', 3, 40.5, 40);
    for (let i = 0; i < 10; i++) stepGame(state);
    expect(sheep.owner).toBe(2);
    expect(scout2.dead).toBeFalsy();

    // Contested Gaia sheep (both seat 1 and seat 3 in range on tick 1): deterministic lowest seat (1) wins.
    const contestedGaia = spawnAnimal(state, 'sheep', 60, 60, 0);
    spawnUnit(state, 'scout-cavalry', 3, 60.5, 60);
    spawnUnit(state, 'scout-cavalry', 1, 59.5, 60);
    stepGame(state);
    expect(contestedGaia.owner).toBe(1);
    expect(enemy3.dead).toBeFalsy();
  });

  it('aggros a shot Boar toward the luring villager so it can be lured toward the TC', () => {
    const state = createGame(1202);
    state.entities = state.entities.filter(e => e.kind === 'town-center');
    state.terrain.fill(0);

    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    const lurer = spawnUnit(state, 'villager', 1, tc.position.x + 8, tc.position.y);
    const boar = spawnAnimal(state, 'boar', tc.position.x + 11, tc.position.y, 0);

    // Villager shoots the Boar -> Boar aggros directly onto the villager.
    expect(applyCommand(state, {
      kind: 'order', player: 1, entityIds: [lurer.id], target: boar.position, targetId: boar.id,
    }).ok).toBe(true);

    for (let i = 0; i < 6 * TICKS_PER_SECOND && boar.order.kind !== 'attack'; i++) stepGame(state);
    expect(boar.order).toEqual({ kind: 'attack', targetId: lurer.id });

    // Villager runs back toward the TC -> Boar chases toward the TC!
    const beforeDist = distance(boar.position, tc.position);
    applyCommand(state, { kind: 'order', player: 1, entityIds: [lurer.id], target: tc.position });
    for (let i = 0; i < 3 * TICKS_PER_SECOND; i++) stepGame(state);
    expect(distance(boar.position, tc.position)).toBeLessThan(beforeDist);
  });

  it('decays killed animal carcasses cleanly (>= 0, never NaN) and sweeps them at 0 food', () => {
    const state = createGame(1203);
    state.entities = state.entities.filter(e => e.kind === 'town-center');
    state.terrain.fill(0);

    const sheep = spawnAnimal(state, 'sheep', 40, 40, 1);
    const initialFood = sheep.amount ?? 0;
    expect(initialFood).toBeGreaterThan(0);

    // Slaughter sheep -> becomes a carcass with positive finite food.
    expect(applyCommand(state, { kind: 'delete', player: 1, entityIds: [sheep.id] }).ok).toBe(true);
    expect(sheep.dead).toBe(true);
    expect(isCarcass(sheep)).toBe(true);
    expect(sheep.amount).toBe(initialFood);

    // Step 20 game seconds -> carcass food decays strictly downward, stays >= 0 and finite.
    for (let i = 0; i < 20 * TICKS_PER_SECOND; i++) stepGame(state);
    expect(sheep.amount!).toBeLessThan(initialFood);
    expect(sheep.amount!).toBeGreaterThanOrEqual(0);
    expect(Number.isFinite(sheep.amount!)).toBe(true);

    // Force remaining food to 1 and decayTicks to 0 -> finishes decaying to 0 and sweeps cleanly.
    sheep.amount = 1;
    sheep.decayTicks = 0;
    for (let i = 0; i < 10 * TICKS_PER_SECOND && state.entities.some(e => e.id === sheep.id); i++) stepGame(state);
    expect(sheep.amount).toBe(0);
    expect(state.entities.some(e => e.id === sheep.id)).toBe(false);
  });
});
