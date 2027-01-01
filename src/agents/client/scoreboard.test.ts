import { expect, it } from 'vitest';
import { createGame } from '../../sim/game';
import { checksumState } from '../../sim/checksum';
import { calculateScore } from '../../sim/score';
import type { UnitRules } from '../../sim/data';
import type { Entity, EntityKind, GameState, PlayerId } from '../../sim/types';
import { spectatorStats } from './scoreboard';
import { playerFor } from '../../sim/army-teams';

const seats: PlayerId[] = [1, 2];
const seed = 352;

function spawn(state: GameState, kind: EntityKind, owner: Entity['owner']): Entity {
  const entity: Entity = {
    id: state.nextId++, kind, owner, position: { x: 1, y: 1 },
    hp: 100, maxHp: 100, radius: 0.2, activity: 'idle', order: { kind: 'idle' },
  };
  state.entities.push(entity);
  return entity;
}

function startingEntity(state: GameState, kind: EntityKind, owner: PlayerId): Entity {
  const entity = state.entities.find(e => e.kind === kind && e.owner === owner && !e.dead);
  expect(entity, `seed ${seed}: player ${owner} ${kind}`).toBeDefined();
  return entity!;
}

function garrison(state: GameState, carrier: Entity, passenger: Entity): void {
  expect(state.entities).toContain(passenger);
  state.entities = state.entities.filter(e => e !== passenger);
  (carrier.garrison ??= []).push(passenger);
}

function counts(state: GameState, player: PlayerId): number[] {
  const { villagers, military } = spectatorStats(state, player);
  return [villagers, military];
}

it.each(seats)('reports exact initial stats for player %i', player => {
  const state = createGame(seed);
  const p = playerFor(state, player);
  expect(spectatorStats(state, player)).toEqual({
    age: 'Dark Age', score: calculateScore(state, player).total,
    population: 4, cap: p.populationCap, villagers: 3, military: 1,
    food: p.food, wood: p.wood, gold: p.gold, stone: p.stone,
  });
});

it.each(seats)('keeps all three villagers when player %i garrisons and releases one', player => {
  const state = createGame(seed);
  const tc = startingEntity(state, 'town-center', player);
  const villager = startingEntity(state, 'villager', player);
  const before = spectatorStats(state, player);
  expect(before.villagers).toBe(3);
  garrison(state, tc, villager);
  expect(spectatorStats(state, player)).toEqual(before);
  expect(spectatorStats(state, player).population).toBe(4);
  tc.garrison = [];
  state.entities.push(villager);
  expect(spectatorStats(state, player)).toEqual(before);
  villager.dead = true;
  expect(counts(state, player)).toEqual([2, 1]);
});

it('walks nested foreign carriers by each passenger owner, excluding dead subtrees', () => {
  const state = createGame(seed);
  const ship = spawn(state, 'transport-ship', 1);
  const ram = spawn(state, 'battering-ram', 2);
  const soldier1 = spawn(state, 'militia', 1);
  const soldier2 = spawn(state, 'archer', 2);
  const villager1 = startingEntity(state, 'villager', 1);
  const villager2 = startingEntity(state, 'villager', 2);
  expect(seats.map(player => counts(state, player))).toEqual([[3, 2], [3, 3]]);
  for (const passenger of [soldier1, soldier2, villager1, villager2])
    garrison(state, ram, passenger);
  garrison(state, ship, ram);
  expect(seats.map(player => counts(state, player))).toEqual([[3, 2], [3, 3]]);

  const checksum = checksumState(state);
  const snapshot = structuredClone(state);
  const stats = seats.map(player => spectatorStats(state, player));
  for (let i = 0; i < 3; i++) {
    for (const player of seats) {
      expect(spectatorStats(state, player).score).toBe(calculateScore(state, player).total);
    }
    expect(seats.map(player => spectatorStats(state, player))).toEqual(stats);
  }
  expect(checksumState(state)).toBe(checksum);
  expect(state).toEqual(snapshot);

  soldier1.dead = true;
  villager2.dead = true;
  expect(seats.map(player => counts(state, player))).toEqual([[3, 1], [2, 3]]);
  ram.dead = true;
  expect(seats.map(player => counts(state, player))).toEqual([[2, 1], [2, 1]]);
  ram.dead = false;
  ship.dead = true;
  expect(seats.map(player => counts(state, player))).toEqual([[2, 1], [2, 1]]);
});

it('excludes a dead building and its retained garrison', () => {
  const state = createGame(seed);
  const tc = startingEntity(state, 'town-center', 1);
  garrison(state, tc, startingEntity(state, 'villager', 1));
  garrison(state, tc, spawn(state, 'archer', 2));
  expect(seats.map(player => counts(state, player))).toEqual([[3, 1], [3, 2]]);
  tc.dead = true;
  expect(seats.map(player => counts(state, player))).toEqual([[2, 1], [3, 1]]);
});

it.each(seats)('uses class and capabilities, not kind names, for player %i', player => {
  const state = createGame(seed);
  const cases: [EntityKind, number, number, Partial<UnitRules>?][] = [
    ['villager', 1, 0], // Armed villagers are still civilian.
    ['militia', 0, 1], ['archer', 0, 1], ['galley', 0, 1], ['monk', 0, 1],
    ['fishing-ship', 0, 0], ['trade-cart', 0, 0], ['trade-cog', 0, 0],
    ['transport-ship', 0, 0], ['king', 0, 0],
    ['town-center', 0, 0], ['watch-tower', 0, 0], ['resource', 0, 0], ['relic', 0, 0],
    ['sheep', 0, 0], ['deer', 0, 0], ['boar', 0, 0],
    ['militia', 1, 0, { datClass: 4 }],
    ['villager', 0, 1, { datClass: 6 }],
    ['militia', 0, 0, { gather: { ratePerSecond: 1, capacity: 10, classFactors: {} } }],
    ['militia', 0, 0, { foodAmount: 100 }],
    ['militia', 0, 0, { attacks: [{ class: 4, amount: 0 }] }],
    ['militia', 0, 1, { attacks: [], heal: { hitPointsPerSecond: 1, range: 4 } }],
    ['militia', 0, 1, { attacks: [], convert: { minSeconds: 1, maxSeconds: 2, range: 4 } }],
  ];
  for (const [kind, villagers, military, converted] of cases) {
    state.entities = [];
    const entity = spawn(state, kind, player);
    if (converted) entity.convertedRules = { ...state.rules.units.militia, ...converted };
    expect(counts(state, player), `${kind} ${JSON.stringify(converted)}`).toEqual([villagers, military]);
    expect(counts(state, player === 1 ? 2 : 1)).toEqual([0, 0]);
    entity.dead = true;
    expect(counts(state, player)).toEqual([0, 0]);
  }
});

it('uses owner-specific DAT rules for new units and excludes owned animals and Gaia', () => {
  const state = createGame(seed);
  const otherRules = structuredClone(state.rules);
  otherRules.civilization.key = 'scoreboard-fixture';
  otherRules.units['dat-unit-9001'] = { ...otherRules.units.militia, datClass: 4 };
  state.rules.civilizations = { ...state.rules.civilizations, 'scoreboard-fixture': otherRules };
  playerFor(state, 2).civilization = 'scoreboard-fixture';
  state.rules.units['dat-unit-9001'] = { ...state.rules.units.militia, datClass: 6 };
  // Empty food reserves still identify a DAT animal (not just truthy foodAmount).
  for (const rules of [state.rules, otherRules])
    rules.units['dat-unit-9002'] = { ...rules.units.militia, datClass: 58, foodAmount: 0 };
  state.entities = [];
  for (const owner of [0, 1, 2] as const) {
    spawn(state, 'dat-unit-9001', owner);
    spawn(state, 'dat-unit-9002', owner);
    spawn(state, 'boar', owner);
  }
  expect(seats.map(player => counts(state, player))).toEqual([[0, 1], [1, 0]]);
});

it.each(seats)('reads current resources, housing, population, age and score for player %i', player => {
  const state = createGame(seed);
  const other = player === 1 ? 2 : 1;
  const otherStats = spectatorStats(state, other);
  const p = playerFor(state, player);
  for (const [age, name] of ['Dark Age', 'Feudal Age', 'Castle Age', 'Imperial Age'].entries()) {
    Object.assign(p, {
      age, population: 20 + age, populationCap: 35 + age,
      food: 123.5 + age, wood: 456 + age, gold: 789 + age, stone: 12.25 + age,
      scoreKilledValue: 91 + age, scoreSpentOnResearch: 235 + age,
    });
    expect(spectatorStats(state, player)).toEqual({
      age: name, score: calculateScore(state, player).total,
      population: 20 + age, cap: 35 + age, villagers: 3, military: 1,
      food: 123.5 + age, wood: 456 + age, gold: 789 + age, stone: 12.25 + age,
    });
    expect(spectatorStats(state, other)).toEqual(otherStats);
  }
});
