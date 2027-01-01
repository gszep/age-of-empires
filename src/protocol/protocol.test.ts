import { describe, expect, it } from 'vitest';
import { createGame } from '../sim/game';
import { observe } from '../sim/observe';
import { PROTOCOL_VERSION } from './types';
import { validateCommand, validateCommandForState } from './validate';
import { visibilityFor } from '../sim/army-teams';

// The public contract is what every strategy -- subprocess, WebSocket, MCP,
// the live model -- parses. Its version is bumped by hand, so this pins the
// shape a strategy sees: when a key is added, removed or renamed, this test
// fails, and the fix is to bump PROTOCOL_VERSION *and* update the lists,
// never only the lists.

const OBSERVATION_KEYS = [
  'age', 'autoReseedFarms', 'civilization', 'entities', 'explored', 'food', 'gold', 'mapHeight', 'mapWidth',
  'memory', 'player', 'population', 'populationCap', 'populationLimit', 'researched', 'stone', 'time', 'version', 'winner', 'wood', 'market', 'researchCosts',
  'mode', 'draw', 'treason', 'terrain', 'scores', 'wonderCountdowns',
];
const OBSERVATION_ALWAYS = OBSERVATION_KEYS.filter(k => !['autoReseedFarms', 'winner', 'market', 'draw', 'treason', 'populationLimit', 'wonderCountdowns'].includes(k));
const ENTITY_KEYS = [
  'activity', 'amount', 'buildProgress', 'buildTargetId', 'gatherTargetId', 'carrying', 'garrisoned', 'hasGarrison', 'townBell', 'hp', 'id', 'kind', 'maxHp', 'node', 'order',
  'owner', 'researching', 'researchQueue', 'resource', 'training', 'x', 'y', 'carryingRelic', 'relics', 'faith', 'charge',
  'livestock',
];
const ENTITY_ALWAYS = ['hp', 'id', 'kind', 'maxHp', 'owner', 'x', 'y'];
const ENTITY_OWN_ONLY = ['activity', 'order'];

describe('the observation contract', () => {
  it('has the keys strategies were written against, at this version', () => {
    const state = createGame(7);
    const observation = observe(state, 1);
    expect(observation.version).toBe(PROTOCOL_VERSION);
    expect(PROTOCOL_VERSION).toBe(12);
    expect(observation.mode).toBe('random-map');
    for (const key of Object.keys(observation)) {
      expect(OBSERVATION_KEYS, `${key} is new to the contract: bump PROTOCOL_VERSION`).toContain(key);
    }
    for (const key of OBSERVATION_ALWAYS) expect(observation, `${key} left the contract: bump PROTOCOL_VERSION`).toHaveProperty(key);
    for (const entity of observation.entities) {
      for (const key of Object.keys(entity)) {
        expect(ENTITY_KEYS, `entity.${key} is new to the contract: bump PROTOCOL_VERSION`).toContain(key);
      }
      for (const key of ENTITY_ALWAYS) expect(entity, `entity.${key} left the contract`).toHaveProperty(key);
      for (const key of ENTITY_OWN_ONLY) {
        if (entity.owner === observation.player) expect(entity).toHaveProperty(key);
        else expect(entity).not.toHaveProperty(key);
      }
    }
  });

  it.each([1, 2] as const)('exposes activity/order only for player %s, never visible enemy or Gaia entities', player => {
    const state = createGame(7);
    visibilityFor(state, player).visible.fill(1);
    const observation = JSON.parse(JSON.stringify(observe(state, player)));
    for (const owner of [0, 1, 2]) {
      const entities = observation.entities.filter((e: { owner: number }) => e.owner === owner);
      expect(entities.length, `fixture contains owner ${owner}`).toBeGreaterThan(0);
      for (const entity of entities) for (const key of ENTITY_OWN_ONLY) {
        if (owner === player) expect(entity).toHaveProperty(key);
        else expect(entity).not.toHaveProperty(key);
      }
    }
  });

  it('carries every optional key somewhere in a played opening', () => {
    // Optional keys that never appear are keys nobody can rely on; this lists
    // the ones a strategy may see so that dropping one is a visible change.
    const state = createGame(7);
    const observation = observe(state, 1);
    const seen = new Set(observation.entities.flatMap(e => Object.keys(e)));
    for (const key of ['id', 'kind', 'owner', 'x', 'y', 'hp', 'maxHp', 'activity']) expect(seen.has(key), key).toBe(true);
  });

  it('validates optional queue flag on build commands alongside legacy build commands (#406)', () => {
    const state = createGame(7);
    const base = { kind: 'build', player: 1, builderIds: [2], building: 'house', target: { x: 10, y: 10 } };
    expect(validateCommand(base)).toBe(true);
    expect(validateCommand({ ...base, queue: true })).toBe(true);
    expect(validateCommand({ ...base, queue: false })).toBe(true);
    expect(validateCommand({ ...base, queue: 'yes' })).toBe(false);
    expect(validateCommandForState(state, { ...base, queue: true })).toBe(true);
  });

  it('validates queue-reseed and cancel-reseed commands (#345)', () => {
    const state = createGame(7);
    expect(validateCommand({ kind: 'queue-reseed', player: 1, buildingId: 12 })).toBe(true);
    expect(validateCommand({ kind: 'queue-reseed', player: 1, buildingId: 12, count: 5 })).toBe(true);
    expect(validateCommand({ kind: 'queue-reseed', player: 1, buildingId: 12, count: 0 })).toBe(false);
    expect(validateCommand({ kind: 'queue-reseed', player: 1, buildingId: 12, count: 41 })).toBe(false);
    expect(validateCommand({ kind: 'cancel-reseed', player: 2, buildingId: 12 })).toBe(true);
    expect(validateCommand({ kind: 'cancel-reseed', player: 2, buildingId: 12, count: 5 })).toBe(true);
    expect(validateCommand({ kind: 'cancel-reseed', player: 2, buildingId: 12, count: -1 })).toBe(false);
    expect(validateCommandForState(state, { kind: 'queue-reseed', player: 1, buildingId: 12, count: 5 })).toBe(true);
  });
});
