import { describe, expect, it } from 'vitest';
import { validateCommand } from '../protocol/validate';
import { createArmyGame } from './army-scenario';
import { FALLBACK_RULES } from './data';
import { applyCommand, createGame, stepGame } from './game';
import { buildNavGrid, findPath, isBlocked } from './nav';
import type { BuildingKind, Entity, GameState, PlayerId } from './types';

function make2v1GateFixture(kind: BuildingKind = 'stone-gate') {
  const civ = FALLBACK_RULES.civilization.key;
  const state = createArmyGame(901, FALLBACK_RULES, [
    { id: 1, team: 1, civ },
    { id: 2, team: 1, civ },
    { id: 3, team: 2, civ },
  ]);
  state.entities = state.entities.filter(e => e.kind === 'town-center');
  state.terrain.fill(0);
  const rules = state.rules.buildings[kind];
  const half = kind === 'palisade-gate' ? 1 : 2;
  const gate: Entity = {
    id: state.nextId++,
    kind,
    owner: 1,
    position: { x: 40, y: 40.5 },
    hp: rules.hp,
    maxHp: rules.hp,
    radius: rules.radius,
    footprint: { x: half, y: 0.5 },
    activity: 'idle',
    order: { kind: 'idle' },
  };
  state.entities.push(gate);
  const unit = (owner: PlayerId, x: number, y: number): Entity => {
    const r = state.rules.units.militia;
    const e: Entity = {
      id: state.nextId++, kind: 'militia', owner, position: { x, y },
      hp: r.hp, maxHp: r.hp, radius: r.radius, activity: 'idle', order: { kind: 'idle' },
    };
    state.entities.push(e);
    return e;
  };
  return { state, gate, unit };
}

describe('wall and gate co-op parity audit', () => {
  it('validates lock-gate command schema, auto-opens for co-op allies, and blocks own/allied units when locked', () => {
    expect(validateCommand({ kind: 'lock-gate', player: 1, buildingId: 10, locked: true })).toBe(true);
    expect(validateCommand({ kind: 'lock-gate', player: 1, buildingId: 10, locked: false })).toBe(true);

    const { state, gate, unit } = make2v1GateFixture('stone-gate');
    const ally = unit(2, 40, 38.5);
    stepGame(state);
    // Unlocked gate auto-opens for allied co-op teammate (seat 2 on team 1).
    expect(gate.gateState).toBe('open');
    expect(isBlocked(buildNavGrid(state, undefined, 2), 39, 40)).toBe(false);

    // Locking the gate immediately closes it and refuses both own and allied units!
    expect(applyCommand(state, { kind: 'lock-gate', player: 1, buildingId: gate.id, locked: true })).toEqual({ ok: true });
    expect(gate.gateLocked).toBe(true);
    expect(gate.gateState).toBe('closed');
    stepGame(state);
    expect(gate.gateState).toBe('closed');
    expect(isBlocked(buildNavGrid(state, undefined, 1), 39, 40)).toBe(true);
    expect(isBlocked(buildNavGrid(state, undefined, 2), 39, 40)).toBe(true);

    // Enemy cannot lock player 1's gate.
    expect(applyCommand(state, { kind: 'lock-gate', player: 3, buildingId: gate.id, locked: false }).ok).toBe(false);

    // Unlocking restores allied auto-open cleanly.
    expect(applyCommand(state, { kind: 'lock-gate', player: 1, buildingId: gate.id, locked: false })).toEqual({ ok: true });
    expect(gate.gateLocked).toBeUndefined();
    stepGame(state);
    expect(gate.gateState).toBe('open');

    // Enemy standing alone never opens an unlocked gate.
    ally.position = { x: 40, y: 20 };
    unit(3, 40, 38.5);
    stepGame(state);
    expect(gate.gateState).not.toBe('open');
  });

  it('immediately frees navigation with zero ghost blocked tiles when a wall or locked gate is destroyed', () => {
    const { state, gate } = make2v1GateFixture('palisade-gate');
    const wallRules = state.rules.buildings['stone-wall'];
    const wall: Entity = {
      id: state.nextId++,
      kind: 'stone-wall',
      owner: 1,
      position: { x: 45.5, y: 40.5 },
      hp: wallRules.hp,
      maxHp: wallRules.hp,
      radius: 0.5,
      footprint: { x: 0.5, y: 0.5 },
      activity: 'idle',
      order: { kind: 'idle' },
    };
    state.entities.push(wall);
    applyCommand(state, { kind: 'lock-gate', player: 1, buildingId: gate.id, locked: true });
    stepGame(state);

    expect(isBlocked(buildNavGrid(state, undefined, 3), 39, 40)).toBe(true);
    expect(isBlocked(buildNavGrid(state, undefined, 3), 45, 40)).toBe(true);

    // Destroying both immediately clears navigation for all players.
    gate.dead = true;
    wall.dead = true;
    expect(isBlocked(buildNavGrid(state, undefined, 3), 39, 40)).toBe(false);
    expect(isBlocked(buildNavGrid(state, undefined, 3), 45, 40)).toBe(false);
  });

  it('seals a diagonal wall line so units cannot slip diagonally between corner-touching walls', () => {
    const state = createGame(902);
    state.entities = state.entities.filter(e => e.kind === 'town-center');
    state.terrain.fill(0);
    const wallRules = state.rules.buildings['palisade-wall'];
    // Build a complete diagonal wall from (20, 20) to (40, 40) sealing off corner (20..40).
    for (let i = 0; i < state.width; i++) {
      state.entities.push({
        id: state.nextId++,
        kind: 'palisade-wall',
        owner: 1,
        position: { x: i + 0.5, y: i + 0.5 },
        hp: wallRules.hp,
        maxHp: wallRules.hp,
        radius: 0.5,
        footprint: { x: 0.5, y: 0.5 },
        activity: 'idle',
        order: { kind: 'idle' },
      });
    }
    const grid = buildNavGrid(state, undefined, 2);
    // (20, 25) (y > x) and (25, 20) (y < x) are on opposite sides of the diagonal wall y === x.
    // findPath returns either no path (undefined) or a partial approach that never crosses y === x.
    const path = findPath(grid, { x: 20.5, y: 25.5 }, { x: 25.5, y: 20.5 });
    expect(!path || path.every(p => p.y > p.x)).toBe(true);
  });
});
