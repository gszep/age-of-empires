import { describe, expect, it } from 'vitest';
import { FALLBACK_RULES } from './data';
import { applyCommand, createGame, stepGame } from './game';
import { distance, setSeparationObserver, type SeparationDisplacement } from './nav';
import type { Entity, GameState } from './types';

function spawn(state: GameState, kind: 'battering-ram' | 'militia', at: { x: number; y: number }): Entity {
  const rules = state.rules.units[kind];
  const entity: Entity = {
    id: state.nextId++, kind, owner: 1, position: { ...at },
    hp: rules.hp, maxHp: rules.hp, radius: rules.radius,
    activity: 'idle', order: { kind: 'idle' },
  };
  state.entities.push(entity);
  return entity;
}

function boardingScene(passengerOffset: number) {
  const state = createGame(91);
  state.entities = state.entities.filter(e => e.kind === 'town-center');
  state.terrain.fill(0);
  state.elevation.fill(0);
  const ram = spawn(state, 'battering-ram', { x: 50.5, y: 50.5 });
  const passenger = spawn(state, 'militia', {
    x: ram.position.x + FALLBACK_RULES.units['battering-ram'].radius
      + FALLBACK_RULES.units.militia.radius + passengerOffset,
    y: ram.position.y,
  });
  expect(applyCommand(state, {
    kind: 'order', player: 1, entityIds: [passenger.id], target: ram.position, targetId: ram.id,
  }).ok).toBe(true);
  expect(passenger.order.kind).toBe('garrison');
  return { state, ram, passenger };
}

function boardWithObserver(passengerOffset?: number) {
  const { state, ram, passenger } = boardingScene(passengerOffset ?? 0);
  if (passengerOffset === undefined) passenger.position = { ...ram.position };
  const start = { ...ram.position };
  const events: SeparationDisplacement[] = [];
  setSeparationObserver((_state, event) => {
    if (event.entityId === ram.id || event.entityId === passenger.id) events.push(event);
  });
  try { stepGame(state); } finally { setSeparationObserver(undefined); }
  expect(state.entities).not.toContain(passenger);
  expect(ram.garrison).toContain(passenger);
  return { start, ram, passenger, events };
}

describe('ram boarding separation (#383)', () => {
  it('does not shove an idle ram or its hidden passenger when a unit boards', () => {
    const { start, ram, passenger, events } = boardWithObserver(.1);
    expect(events).toEqual([]);
    expect(ram.position).toEqual(start);
    expect(passenger.position).toEqual(start);
    expect(distance(ram.position, passenger.position)).toBe(0);
  });

  it('still excludes a passenger that boards from the carrier position itself', () => {
    const { start, ram, passenger, events } = boardWithObserver();
    expect(events).toEqual([]);
    expect(ram.position).toEqual(start);
    expect(passenger.position).toEqual(start);
    expect(distance(ram.position, passenger.position)).toBe(0);
  });

  it('preserves the legacy boarding-tick shove when the marker is absent', () => {
    const { state, ram, passenger } = boardingScene(.1);
    delete state.boardingSeparationVersion;
    delete state.movingSeparationVersion;
    const start = { ...ram.position };
    stepGame(state);
    expect(ram.garrison).toContain(passenger);
    expect(distance(ram.position, start)).toBeCloseTo(0.325, 9);
    expect(distance(passenger.position, start)).toBeCloseTo(0.325, 9);
  });
});
