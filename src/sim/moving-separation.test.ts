import { expect, it } from 'vitest';
import { TICK_SECONDS } from './data';
import { applyCommand, createGame, stepGame, unitRulesForEntity } from './game';
import { TERRAIN_WATER } from './mapgen';
import { distance } from './nav';
import type { Entity, GameState, Point } from './types';
import { updateVisibility } from './visibility';

const west = { x: 40.5, y: 60.5 }, east = { x: 60.5, y: 60.5 };

function lane(count: number, kind: 'man-at-arms' | 'villager' = 'man-at-arms') {
  const state = createGame(42);
  state.entities = state.entities.filter(e => e.kind === 'town-center');
  state.terrain.fill(0);
  state.elevation.fill(0);
  const { hp, radius } = state.rules.units[kind];
  const units = Array.from({ length: count }, (_, i): Entity => ({
    id: state.nextId++, kind, owner: 1, hp, maxHp: hp, radius,
    order: { kind: 'idle' }, activity: 'idle', position: { ...(i < 6 ? west : east) },
  }));
  state.entities.push(...units);
  return { state, units };
}

function order(state: GameState, units: Entity[], target: Point, targetId?: number) {
  expect(applyCommand(state, { kind: 'order', player: 1,
    entityIds: units.map(u => u.id), target, targetId }).ok).toBe(true);
}

function trace(state: GameState, units: Entity[], ticks: number) {
  const step = unitRulesForEntity(state, units[0]).speed * TICK_SECONDS;
  let longest = 0, streak = 0, max = 0, standing = 0, arrival = 0, spread = 0;
  const banked = units.map(() => 0);
  for (let t = 0; t < ticks; t++) {
    const before = units.map(u => ({ ...u.position, load: u.carrying?.amount }));
    stepGame(state);
    let stacked = false;
    for (const [i, u] of units.entries()) {
      const d = distance(before[i], u.position);
      max = Math.max(max, d);
      if (before[i].load && !u.carrying) banked[i]++;
      if (u.activity !== 'moving' && u.activity !== 'carrying') standing = Math.max(standing, d);
      else if (units.some(v => v !== u && !distance(v.position, u.position))) stacked = true;
      if (state.terrain[Math.floor(u.position.y) * state.width + Math.floor(u.position.x)] === TERRAIN_WATER) {
        throw Error(`unit ${u.id} crossed water at ${state.tick}`);
      }
    }
    streak = stacked ? streak + 1 : 0;
    longest = Math.max(longest, streak);
    if (!arrival && units.every(u => u.order.kind === 'idle')) {
      arrival = state.tick;
      spread = Math.max(...units.map((u, i) => distance(u.position, i < 6 ? east : west)));
    }
  }
  return { longest, max, standing, arrival, spread, step, banked };
}

it.each(['legacy', 'individual', 'group', 'nearby', 'gap', 'crossing'])(
  'six stacked men-at-arms: %s orders across twenty tiles', scenario => {
    const { state, units } = lane(scenario === 'crossing' ? 12 : 6);
    if (scenario === 'legacy') delete state.movingSeparationVersion;
    if (scenario === 'gap') {
      for (let y = 0; y < state.height; y++) if (y !== 60) state.terrain[y * state.width + 50] = TERRAIN_WATER;
    }
    if (scenario === 'group') order(state, units, east);
    else units.forEach((u, i) => order(state, [u], i >= 6 ? west :
      { ...east, y: east.y + (scenario === 'nearby' ? i * .03 : 0) }));
    const { longest, max, standing, arrival, spread, step } = trace(state, units, 600);
    if (scenario === 'legacy') {
      expect(longest).toBe(416);
      expect(arrival).toBe(417);
      expect(standing).toBeCloseTo(.4353329);
      return;
    }
    expect(longest).toBe(0);
    expect(max).toBeLessThanOrEqual(step + 1e-9);
    expect(standing).toBe(0);
    expect(Math.abs(arrival - 417)).toBeLessThanOrEqual(417 * .1);
    expect(spread).toBeLessThanOrEqual(1.08);
    for (const [i, u] of units.entries()) {
      expect(u.activity).toBe('idle');
      expect(distance(u.position, i < 6 ? east : west)).toBeLessThanOrEqual(1.08);
      for (const v of units.slice(i + 1)) expect(distance(u.position, v.position)).toBeGreaterThan(.39);
    }
  });

it('walks out of an idle pile without a standing jump or a new order', () => {
  const { state, units } = lane(6);
  const { max, standing } = trace(state, units, 100);
  expect(max).toBeCloseTo(.048, 9);
  expect(standing).toBe(0);
  for (const u of units) {
    expect(u.order.kind).toBe('idle');
    expect(u.activity).toBe('idle');
    for (const v of units) if (v !== u) expect(distance(u.position, v.position)).toBeGreaterThan(.39);
  }
});

it('splits a shared melee approach but never separates a strike', () => {
  const { state, units } = lane(2);
  const target: Entity = { ...units[0], id: state.nextId++, kind: 'villager', owner: 2,
    position: { x: west.x + 3, y: west.y } };
  state.entities.push(target);
  updateVisibility(state);
  order(state, units, target.position, target.id);
  for (let t = 0; t < 100; t++) {
    const before = units.map(u => ({ ...u.position }));
    stepGame(state);
    for (const [i, u] of units.entries()) {
      if (u.activity === 'attacking') expect(u.position).toEqual(before[i]);
    }
  }
  expect(target.hp).toBeLessThan(target.maxHp);
  expect(units.every(u => u.activity === 'attacking')).toBe(true);
  expect(distance(units[0].position, units[1].position)).toBeGreaterThan(.05);
});

it('all six lumberjacks keep banking full loads without jumps beside a busy camp', () => {
  const { state, units } = lane(6, 'villager');
  const tree: Entity = { ...units[0], id: state.nextId++, kind: 'resource', owner: 0, radius: .5,
    position: { x: 43.5, y: 60.5 }, node: 'tree', resourceKind: 'wood', amount: 10000 };
  const { hp, radius } = state.rules.buildings['lumber-camp'];
  state.entities.push(tree, { ...units[0], id: state.nextId++, kind: 'lumber-camp',
    hp, maxHp: hp, radius, position: { x: 38, y: 60 } });
  updateVisibility(state);
  const wood = state.players[1].wood;
  order(state, units, tree.position, tree.id);
  const { max, standing, step, banked, longest } = trace(state, units, 2600);
  expect(max).toBeLessThanOrEqual(step + 1e-9);
  expect(standing).toBe(0);
  expect(longest).toBe(0);
  expect(Math.min(...banked)).toBeGreaterThanOrEqual(3);
  expect(state.players[1].wood - wood).toBeGreaterThanOrEqual(180);
});
