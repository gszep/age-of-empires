import { expect, it } from 'vitest';
import { TICK_SECONDS } from './data';
import { applyCommand, createGame, holdOf, stepGame, unitRulesForEntity } from './game';
import { TERRAIN_WATER } from './mapgen';
import { MOTION_AUDIT_THRESHOLDS, MotionAuditor } from './motion-audit';
import { distance } from './nav';
import type { Entity, GameState, Point } from './types';
import { updateVisibility } from './visibility';
import { chooseAnimation } from '../view/sprites';
import { playerFor } from './army-teams';

const west = { x: 40.5, y: 60.5 }, east = { x: 60.5, y: 60.5 };

function lane(count: number, kind: 'man-at-arms' | 'villager' = 'man-at-arms') {
  // Generation 1 board: the lane zeroes terrain and elevation and keeps only
  // the Town Centers, but the synthetic units still take ids from the dealt
  // board's nextId, and the legacy separation's golden-angle bias keys on
  // unit.id -- a differently-dealt board would move the nudges this file
  // freezes without changing the motion contract under test.
  const state = createGame(42, undefined, undefined, undefined, undefined, undefined, undefined, 1);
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
    if (scenario === 'legacy') {
      delete state.controlFeelVersion;
      delete state.solidResourceVersion;
      delete state.movingSeparationVersion;
      delete state.boardingSeparationVersion;
      delete state.meleeSpacingVersion;
    }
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
  const wood = playerFor(state, 1).wood;
  order(state, units, tree.position, tree.id);
  const { max, standing, step, banked, longest } = trace(state, units, 2600);
  expect(max).toBeLessThanOrEqual(step + 1e-9);
  expect(standing).toBe(0);
  expect(longest).toBe(0);
  expect(Math.min(...banked)).toBeGreaterThanOrEqual(3);
  expect(playerFor(state, 1).wood - wood).toBeGreaterThanOrEqual(180);
});

it('does not restart short walks toward a blocked tile as idle neighbours spread', () => {
  const { state, units: [a, b] } = lane(2, 'villager');
  // A neighbour just finishing a walk can resolve the small overlap.
  // The idle unit should not restart a walk as the correction shrinks.
  a.position = { x: 40.02, y: 60.5 };
  b.position = { x: 40.4, y: 60.5 };
  b.activity = 'moving';
  state.terrain[60 * state.width + 39] = TERRAIN_WATER;
  const start = { ...a.position };
  for (let i = 0; i < 20; i++) {
    stepGame(state);
    expect(a.activity).toBe('idle');
    expect(a.position).toEqual(start);
  }
  expect(distance(a.position, b.position)).toBeGreaterThan(.39);
});

it('keeps shallow contact beside a wall from repeatedly waking the herd, but splits a stack', () => {
  const { state, units: [a, b] } = lane(2);
  const { hp, radius, speed } = state.rules.units.sheep;
  for (const u of [a, b]) Object.assign(u, { kind: 'sheep', hp, maxHp: hp, radius });
  // A tangential push larger than one step, but less than half a radius.
  const push = radius / 3;
  expect(push).toBeGreaterThan(speed * TICK_SECONDS);
  a.position = { x: 40.01, y: 60.25 };
  b.position = { x: a.position.x, y: a.position.y + 2 * (radius - push) };
  state.terrain[60 * state.width + 39] = TERRAIN_WATER;
  const start = { ...a.position };
  stepGame(state);
  expect(a.activity).toBe('idle');
  expect(a.position).toEqual(start);
  b.position = { ...start };
  stepGame(state);
  expect(distance(a.position, b.position)).toBeGreaterThan(0);
});

it.each(['v19', 'v20', 'v21'] as const)('keeps a blocked full-load return beside its tree visible to the stuck-walk audit (%s)', mode => {
  const { state, units: [worker] } = lane(1, 'villager');
  if (mode === 'v19') state.solidResourceVersion = 1;
  else if (mode === 'v20') state.solidResourceVersion = 2;
  // The tree blocks the direct step west to the TC; water closes the other exits.
  state.entities.find(e => e.kind === 'town-center' && e.owner === 1)!.position = { x: 30, y: 60.5 };
  worker.position = { x: mode === 'v19' ? 40.02 : 40.2, y: 60.5 };
  const tree: Entity = { ...worker, id: state.nextId++, kind: 'resource', owner: 0, radius: .5,
    position: { x: 39.5, y: 60.5 }, node: 'tree', resourceKind: 'wood', amount: 100 };
  state.entities.push(tree);
  for (const [x, y] of [[40, 59], [40, 61], [41, 60]]) state.terrain[y * state.width + x] = TERRAIN_WATER;
  updateVisibility(state);
  order(state, [worker], tree.position, tree.id);
  worker.activity = 'gathering';
  const amount = holdOf(state, worker, tree);
  worker.carrying = { kind: 'wood', amount, task: 'lumberjack' };
  const start = { ...worker.position }, wood = playerFor(state, 1).wood;
  const audit = new MotionAuditor(state);
  for (let i = 0; i < MOTION_AUDIT_THRESHOLDS.stuckTicks; i++) {
    audit.step();
    expect(worker.position).toEqual(start);
    expect(worker.activity).toBe('carrying');
  }
  expect(worker.carrying?.amount).toBe(amount);
  expect(playerFor(state, 1).wood).toBe(wood);
  expect(tree.amount).toBe(100);
  expect(audit.report().examples['stuck-walk']).toMatchObject([
    { entityId: worker.id, activity: 'carrying', tick: MOTION_AUDIT_THRESHOLDS.stuckTicks },
  ]);
});

it('keeps working through in-place banking and a farm reseed with no false travel tick', () => {
  const { state, units: [worker] } = lane(1, 'villager');
  const { hp, radius } = state.rules.buildings.farm;
  const farm: Entity = { ...worker, id: state.nextId++, kind: 'farm', hp, maxHp: hp, radius,
    resourceKind: 'food', amount: 1, position: { x: 42.5, y: 60.5 } };
  const home = state.entities.find(e => e.kind === 'town-center' && e.owner === 1)!;
  home.position = { x: 38, y: 60.5 };
  state.entities.push(farm);
  playerFor(state, 1).autoReseedFarms = true;
  updateVisibility(state);
  order(state, [worker], farm.position, farm.id);
  worker.activity = 'gathering';
  worker.carrying = { kind: 'food', amount: 10, task: 'farmer' };
  const food = playerFor(state, 1).food;
  stepGame(state);
  expect(playerFor(state, 1).food).toBe(food + 10);
  expect(worker.activity).toBe('gathering');
  expect(worker.position).toEqual(west);
  worker.gatherProgress = .999;
  stepGame(state);
  expect(farm.dead).toBe(true);
  stepGame(state);
  expect(worker.order.kind).toBe('build');
  expect(worker.activity).toBe('building');
  const next = state.entities.find(e => e.kind === 'farm' && !e.dead)!;
  next.buildProgress = .99999;
  stepGame(state);
  expect(worker.order).toEqual({ kind: 'gather', targetId: next.id });
  expect(worker.activity).toBe('gathering');
  expect(worker.position).toEqual(west);
});

it.each(['v19', 'v20', 'v21'] as const)('holds the work pose between real trips and keeps the crowded harvest rate (%s)', mode => {
  const { state } = lane(0);
  if (mode === 'v19') state.solidResourceVersion = 1;
  else if (mode === 'v20') state.solidResourceVersion = 2;
  const villager = state.rules.units.villager;
  const groups = (['wood', 'gold'] as const).map((resource, index) => {
    const y = index ? 63 : 57;
    const workers = Array.from({ length: 8 }, (): Entity => ({
      id: state.nextId++, kind: 'villager', owner: 1, hp: villager.hp, maxHp: villager.hp, radius: villager.radius,
      position: { x: west.x, y: y + .5 }, order: { kind: 'idle' }, activity: 'idle',
    }));
    const target: Entity = { ...workers[0], id: state.nextId++, kind: 'resource', owner: 0, radius: .5,
      position: { x: 43.5, y: y + .5 }, node: index ? 'gold' : 'tree', resourceKind: resource, amount: 10000 };
    const kind = index ? 'mining-camp' : 'lumber-camp';
    const { hp, radius } = state.rules.buildings[kind];
    state.entities.push(...workers, target, { ...workers[0], id: state.nextId++, kind,
      hp, maxHp: hp, radius, position: { x: 38, y } });
    return { workers, target, resource, initial: playerFor(state, 1)[resource],
      baseline: index ? (mode === 'v21' ? 256 : 260) : mode === 'v19' ? 266 : mode === 'v20' ? 272 : 263 };
  });
  updateVisibility(state);
  for (const { workers, target } of groups) order(state, workers, target.position, target.id);
  const units = groups.flatMap(group => group.workers);
  const tracks = units.map(u => ({ point: { ...u.position }, pose: '', since: 0 }));
  let standing = 0, shortest = Infinity;
  for (let tick = 1; tick <= 2400; tick++) {
    stepGame(state);
    units.forEach((unit, i) => {
      const track = tracks[i];
      const pose = chooseAnimation(state, unit).name;
      if (pose !== 'walk' && pose !== 'carry') standing += distance(track.point, unit.position);
      if (pose !== track.pose) {
        if (track.pose) shortest = Math.min(shortest, tick - track.since);
        track.pose = pose;
        track.since = tick;
      }
      track.point = { ...unit.position };
    });
  }
  expect(standing).toBe(0);
  expect(shortest).toBeGreaterThanOrEqual(6);
  for (const { workers, target, resource, initial, baseline } of groups) {
    const banked = playerFor(state, 1)[resource] - initial;
    const gathered = 10000 - target.amount!;
    expect(banked).toBeGreaterThanOrEqual(240);
    expect(banked + workers.reduce((n, u) => n + (u.carrying?.amount ?? 0), 0)).toBe(gathered);
    expect(Math.abs(gathered / baseline - 1)).toBeLessThanOrEqual(.02);
  }
});
