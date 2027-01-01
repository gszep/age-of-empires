import { expect, it } from 'vitest';
import { TICK_SECONDS } from './data';
import { applyCommand, createGame, stepGame, unitRulesForEntity } from './game';
import { distance, isBlocked, buildNavGrid } from './nav';
import type { BuildingKind, Entity, GameState } from './types';
import { updateVisibility } from './visibility';
import { chooseAnimation } from '../view/sprites';
import { playerFor, visibilityFor } from './army-teams';

function arena(seed = 941) {
  const state = createGame(seed);
  state.entities = state.entities.filter(e => e.kind === 'town-center');
  state.terrain.fill(0);
  state.elevation.fill(0);
  for (const player of [1, 2] as const) visibilityFor(state, player).explored.fill(1);
  state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!.position = { x: 20, y: 20 };
  state.entities.find(e => e.owner === 2 && e.kind === 'town-center')!.position = { x: 100, y: 100 };
  return state;
}

function addUnit(state: GameState, kind: string, owner: 1 | 2, x: number, y: number, hp?: number) {
  const rules = (state.rules.units as Record<string, { hp: number; radius: number }>)[kind];
  const entity: Entity = {
    id: state.nextId++, kind: kind as Entity['kind'], owner, hp: hp ?? rules.hp, maxHp: hp ?? rules.hp,
    radius: rules.radius, position: { x, y }, order: { kind: 'idle' }, activity: 'idle',
  };
  state.entities.push(entity);
  return entity;
}

function addBuilding(state: GameState, kind: BuildingKind, owner: 1 | 2, x: number, y: number, hp?: number) {
  const rules = (state.rules.buildings as Record<string, { hp: number; radius: number }>)[kind];
  const entity: Entity = {
    id: state.nextId++, kind, owner, hp: hp ?? rules.hp, maxHp: hp ?? rules.hp,
    radius: rules.radius, position: { x, y }, order: { kind: 'idle' }, activity: 'idle',
  };
  state.entities.push(entity);
  return entity;
}

function addTree(state: GameState, x: number, y: number, amount = 10000) {
  const entity: Entity = {
    id: state.nextId++, kind: 'resource', owner: 0, position: { x, y }, radius: 0.5,
    hp: 1, maxHp: 1, order: { kind: 'idle' }, activity: 'idle',
    node: 'tree', resourceKind: 'wood', amount,
  };
  state.entities.push(entity);
  return entity;
}

function order(state: GameState, units: Entity[], targetId: number, target: { x: number; y: number }) {
  expect(applyCommand(state, {
    kind: 'order', player: units[0].owner as 1 | 2,
    entityIds: units.map(u => u.id), target, targetId,
  }).ok).toBe(true);
}

function closestSpacing(units: Entity[]) {
  let closest = Infinity;
  for (let i = 0; i < units.length; i++) for (let j = i + 1; j < units.length; j++) {
    closest = Math.min(closest, distance(units[i].position, units[j].position));
  }
  return closest;
}

it('#371: working lumberjacks beside a busy camp never jump above a walking step', () => {
  const state = arena(42);
  addBuilding(state, 'lumber-camp', 1, 41, 60);
  const tree = addTree(state, 44.5, 60.5);
  const workers = Array.from({ length: 10 }, (_, i) =>
    addUnit(state, 'villager', 1, 39 + (i % 2) * 1.5, 60 + Math.floor(i / 2) * 0.25));
  updateVisibility(state);
  order(state, workers, tree.id, tree.position);
  const step = unitRulesForEntity(state, workers[0]).speed * TICK_SECONDS;
  let maximum = 0, workTravel = 0, worst: string | undefined;
  const previous = workers.map(w => ({ ...w.position }));
  for (let tick = 1; tick <= 2400; tick++) {
    stepGame(state);
    for (const [i, worker] of workers.entries()) {
      const moved = distance(previous[i], worker.position);
      maximum = Math.max(maximum, moved);
      if (moved > step + 1e-9) worst = `tick ${tick} unit ${worker.id} ${worker.activity} moved ${moved}`;
      const pose = chooseAnimation(state, worker).name;
      if (moved > 1e-9 && pose !== 'walk' && pose !== 'carry') workTravel += moved;
      previous[i] = { ...worker.position };
    }
  }
  expect(worst).toBeUndefined();
  expect(maximum).toBeLessThanOrEqual(step + 1e-9);
  expect(maximum).toBeLessThan(0.06);
  expect(workTravel).toBe(0);
  expect(playerFor(state, 1).wood).toBeGreaterThan(0);
});

it('#370: ten loaded lumberjacks detour around a house and credit each load once', () => {
  const state = arena(941);
  const townCenter = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
  townCenter.position = { x: 90, y: 60 };
  townCenter.radius = 2;
  addBuilding(state, 'monastery', 1, 94, 58);
  addBuilding(state, 'house', 1, 94, 61);
  const tree = addTree(state, 100, 60);
  const workers = Array.from({ length: 10 }, (_, i) => {
    const worker = addUnit(state, 'villager', 1, 95.02 + i * 0.001, 60.45);
    worker.carrying = { kind: 'wood', amount: 10, task: 'lumberjack', node: 'tree' };
    return worker;
  });
  updateVisibility(state);
  order(state, workers, tree.id, tree.position);
  const grid = buildNavGrid(state);
  expect(isBlocked(grid, 94, 60)).toBe(true);
  expect(isBlocked(grid, 95, 60)).toBe(false);
  expect(isBlocked(grid, 95, 61)).toBe(false);
  const initialWood = playerFor(state, 1).wood;
  const deposited = new Set<number>();
  let previousWood = initialWood;
  let maximum = 0;
  let previous = workers.map(w => ({ ...w.position }));
  const step = unitRulesForEntity(state, workers[0]).speed * TICK_SECONDS;
  for (let tick = 1; tick <= 600 && deposited.size < workers.length; tick++) {
    const loads = workers.map(w => w.carrying?.amount);
    stepGame(state);
    const credited = playerFor(state, 1).wood - previousWood;
    const cleared = workers.filter((w, i) => loads[i] === 10 && !w.carrying);
    if (credited > 0) {
      expect(cleared).toHaveLength(credited / 10);
      for (const worker of cleared) {
        expect(deposited.has(worker.id)).toBe(false);
        deposited.add(worker.id);
      }
    } else expect(cleared).toHaveLength(0);
    previousWood = playerFor(state, 1).wood;
    for (const [i, worker] of workers.entries()) {
      maximum = Math.max(maximum, distance(previous[i], worker.position));
    }
    previous = workers.map(w => ({ ...w.position }));
  }
  expect(deposited.size).toBe(workers.length);
  expect(playerFor(state, 1).wood - initialWood).toBe(100);
  expect(workers.every(w => !w.carrying)).toBe(true);
  expect(maximum).toBeLessThanOrEqual(step + 1e-9);
  // They took the accessible south detour instead of stacking at the house.
  expect(workers.some(w => w.position.y > 61.5 || w.position.x < 94)).toBe(true);
});

it('#365: two allied pikemen approaching one melee target keep contact spacing', () => {
  const state = arena(352);
  const target = addUnit(state, 'pikeman', 2, 55, 60, 5000);
  const allies = [addUnit(state, 'pikeman', 1, 54.5, 60, 5000), addUnit(state, 'pikeman', 1, 53.5, 60, 5000)];
  updateVisibility(state);
  order(state, allies, target.id, target.position);
  const radius = allies[0].radius;
  let attackingClosest = Infinity;
  let maximum = 0;
  let previous = allies.map(u => ({ ...u.position }));
  for (let tick = 1; tick <= 500; tick++) {
    stepGame(state);
    if (allies.every(u => u.activity === 'attacking')) {
      attackingClosest = Math.min(attackingClosest, closestSpacing(allies));
    }
    for (const [i, unit] of allies.entries()) {
      maximum = Math.max(maximum, distance(previous[i], unit.position));
      if (unit.activity === 'attacking') {
        expect(distance(unit.position, target.position)).toBeLessThanOrEqual(radius + target.radius + 0.35 + 1e-9);
      }
    }
    previous = allies.map(u => ({ ...u.position }));
  }
  expect(target.hp).toBeLessThan(target.maxHp);
  expect(allies.every(u => u.activity === 'attacking')).toBe(true);
  expect(attackingClosest).toBeGreaterThan(radius * 2 - 0.02);
  expect(closestSpacing(allies)).toBeGreaterThan(radius * 2 - 0.02);
  expect(maximum).toBeLessThanOrEqual(unitRulesForEntity(state, allies[0]).speed * TICK_SECONDS + 1e-9);
});

it('#365: five allied men-at-arms attacking one building do not stack', () => {
  const state = arena(352);
  const building = addBuilding(state, 'house', 2, 55, 60, 5000);
  const attackers = Array.from({ length: 5 }, (_, i) =>
    addUnit(state, 'man-at-arms', 1, 50, 60 + i * 0.05));
  updateVisibility(state);
  order(state, attackers, building.id, building.position);
  const radius = attackers[0].radius;
  let attackingClosest = Infinity;
  let maximum = 0;
  let stackedAttackTicks = 0;
  const attacked = new Set<number>();
  let previous = attackers.map(u => ({ ...u.position }));
  for (let tick = 1; tick <= 500; tick++) {
    stepGame(state);
    for (const [i, unit] of attackers.entries()) {
      maximum = Math.max(maximum, distance(previous[i], unit.position));
      if (unit.activity === 'attacking') {
        attacked.add(unit.id);
        expect(distance(unit.position, building.position)).toBeLessThanOrEqual(
          radius + building.radius + 0.35 + 1e-9);
      }
      for (const other of attackers.slice(i + 1)) {
        if (unit.activity !== 'attacking' || other.activity !== 'attacking') continue;
        const separation = distance(unit.position, other.position);
        attackingClosest = Math.min(attackingClosest, separation);
        if (separation < radius * 2 - 0.02) stackedAttackTicks++;
      }
    }
    previous = attackers.map(u => ({ ...u.position }));
  }
  expect(building.hp).toBeLessThan(building.maxHp);
  expect(attacked.size).toBe(attackers.length);
  expect(stackedAttackTicks).toBe(0);
  expect(attackingClosest).toBeGreaterThan(radius * 2 - 0.02);
  expect(closestSpacing(attackers)).toBeGreaterThan(radius * 2 - 0.02);
  expect(maximum).toBeLessThanOrEqual(unitRulesForEntity(state, attackers[0]).speed * TICK_SECONDS + 1e-9);
});
