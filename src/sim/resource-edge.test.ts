/**
 * Solid resource stand-off (#413): villagers mining or foraging gold, stone
 * and berries keep every pile's disc clear while approaching, working and
 * banking, keep disc contact with co-workers while gathering, recover from
 * saves loaded inside a pile over legal steps, and hand over honestly when a
 * pile is sealed or spent. Pre-v19 games keep the anchored-gatherer rules.
 *
 * Every scene is built from the public simulation alone; nothing here reads
 * private fixtures. The criteria mirror the black-box acceptance: stand-off
 * is the sum of radii, pairs are at contact, steps never exceed the tick
 * budget, and banking is real loads delivered to a drop site.
 */
import { expect, it } from 'vitest';
import { applyCommand, createGame, setLocomotionObserver, stepGame, unitRulesForEntity } from './game';
import { canonicalSnapshot, checksumState } from './checksum';
import {
  buildNavGrid, distance, indexForPiles, invalidatePileIndex, invalidateSolidPiles,
  separateUnits, solidPilesFor, someSolidPileInBox, violatesSolidPile, type SolidPile,
} from './nav';
import { TICK_SECONDS } from './data';
import { TERRAIN_WATER } from './mapgen';
import { isEntityVisible, updateVisibility } from './visibility';
import { moveSolidGatherer, solidContext, solidSegmentClear, solidWorkLegal, solidWorkSlot } from './resource-edge';
import { createReplayGame } from './replay';
import { MATCH_FORMAT_VERSION } from '../protocol/types';
import type { Entity, GameState, Point } from './types';
import { playerFor, visibilityFor } from './army-teams';

const SEED = 2989336821;
/** Villager 0.2 + pile 0.5: the stand-off the acceptance metric uses. */
const STAND_OFF = 0.7;
const CONTACT = 0.4;

interface Scene { state: GameState; workers: Entity[]; piles: Entity[]; camp: Entity }

function miningScene(
  kind: 'gold' | 'stone' | 'berries',
  options: { cluster?: boolean; workers?: number; workerAt?: (i: number) => Point; amounts?: number[] } = {},
): Scene {
  const state = createGame(SEED);
  state.entities = state.entities.filter(e => e.kind === 'town-center');
  state.terrain.fill(0);
  state.elevation.fill(0);
  const rules = state.rules.units.villager;
  const count = options.workers ?? 6;
  const workers = Array.from({ length: count }, (_, i): Entity => {
    const at = options.workerAt ? options.workerAt(i) : { x: 29.5, y: 65.25 + i * 0.5 };
    return { id: state.nextId++, kind: 'villager', owner: 1, hp: rules.hp, maxHp: rules.hp,
      radius: rules.radius, position: at, order: { kind: 'idle' }, activity: 'idle' } as Entity;
  });
  const venue = kind === 'berries' ? 'mill' : 'mining-camp';
  const building = state.rules.buildings[venue];
  const camp = { ...workers[0]!, id: state.nextId++, kind: venue, hp: building.hp, maxHp: building.hp,
    radius: building.radius, position: { x: 28, y: 66 } } as Entity;
  const offsets = options.cluster ? [[0, 0], [-1, 0], [0, -1], [1, -1]] : [[0, 0]];
  const piles = offsets.map(([dx, dy], i): Entity =>
    ({ ...workers[0]!, id: state.nextId++, kind: 'resource', owner: 0, radius: 0.5,
      amount: options.amounts?.[i] ?? 10000, node: kind,
      position: { x: 33.5 + dx, y: 66.5 + dy }, resourceKind: kind === 'berries' ? 'food' : kind } as Entity));
  state.entities.push(camp, ...piles, ...workers);
  updateVisibility(state);
  return { state, workers, piles, camp };
}

it('v19 refuses a melee sidestep into the pile without changing v18 or unrelated walkers, while v20 protects walkers too', () => {
  for (const mode of ['legacy', 'miner', 'loaded', 'walker', 'v20-walker'] as const) {
    const { state, workers: [worker, ally], piles: [pile] } = miningScene('gold', { workers: 2 });
    if (mode === 'legacy') delete state.solidResourceVersion;
    if (mode === 'walker') state.solidResourceVersion = 1;
    worker.order = mode === 'walker' || mode === 'v20-walker' || mode === 'loaded'
      ? { kind: 'move', target: { x: 32.79, y: 68 } } : { kind: 'gather', targetId: pile.id };
    worker.activity = 'moving';
    if (mode === 'loaded') worker.carrying = { kind: 'gold', node: 'gold', amount: 2 };
    const start = { x: 32.79, y: 66.46 };
    worker.position = { x: start.x, y: 66.5 };
    ally.activity = 'attacking';
    ally.position = { x: 32.5, y: 66.5 };
    separateUnits(state, [worker, ally], buildNavGrid(state), [start, { ...ally.position }]);
    const clearance = distance(worker.position, pile.position);
    if (mode === 'miner' || mode === 'loaded' || mode === 'v20-walker') {
      expect(clearance).toBeGreaterThanOrEqual(STAND_OFF);
    } else {
      expect(clearance).toBeLessThan(STAND_OFF);
    }
    expect(distance(start, worker.position)).toBeLessThanOrEqual(0.04 + 1e-9);
    expect(ally.position).toEqual({ x: 32.5, y: 66.5 });
  }
});

const order = (scene: Scene, target: Entity) => {
  expect(applyCommand(scene.state, { kind: 'order', player: 1,
    entityIds: scene.workers.map(w => w.id), target: { ...target.position }, targetId: target.id }).ok).toBe(true);
};

const stepBudget = (state: GameState, worker: Entity): number =>
  unitRulesForEntity(state, worker).speed * TICK_SECONDS;

function orderQueueMove(scene: Scene, target: Point) {
  expect(applyCommand(scene.state, { kind: 'order', player: 1, entityIds: scene.workers.map(w => w.id),
    target, queue: true }).ok).toBe(true);
}

it('six villagers mine a clustered bank without clipping piles or each other', () => {
  const scene = miningScene('gold', { cluster: true });
  order(scene, scene.piles[0]!);
  const { state, workers, piles } = scene;
  const budget = stepBudget(state, workers[0]!);
  const banked = workers.map(() => 0);
  let badPile = 0, badPair = 0, mostWorking = 0, peakStep = 0;
  for (let t = 0; t < 2600; t++) {
    const before = workers.map(w => ({ ...w.position, load: w.carrying?.amount }));
    stepGame(state);
    const working = workers.filter(w => w.activity === 'gathering');
    mostWorking = Math.max(mostWorking, working.length);
    for (const [i, w] of workers.entries()) {
      if (before[i].load && !w.carrying) banked[i]++;
      peakStep = Math.max(peakStep, distance(before[i], w.position));
      if (Math.min(...piles.map(p => distance(w.position, p.position))) < STAND_OFF - 1e-7) badPile++;
      for (const other of w.activity === 'gathering' ? working : []) {
        if (w.id < other.id && distance(w.position, other.position) < CONTACT - 1e-7) badPair++;
      }
    }
  }
  expect(badPile).toBe(0);
  expect(badPair).toBe(0);
  expect(peakStep).toBeLessThanOrEqual(budget + 1e-7);
  expect(mostWorking).toBeGreaterThanOrEqual(3);
  expect(Math.min(...banked)).toBeGreaterThanOrEqual(3);
});

it('a worker loaded inside a pile recovers outward over attributed, budget-legal steps', () => {
  const scene = miningScene('gold', { workers: 1 });
  const { state, workers, piles } = scene;
  const pile = piles[0]!;
  const initialGold = playerFor(state, 1).gold;
  // The exact centre is the worst case: the escape gradient has no direction.
  workers[0]!.position = { ...pile.position };
  order(scene, pile);
  const budget = stepBudget(state, workers[0]!);
  const events: { from: Point; to: Point; budget: number }[] = [];
  const previousObserver = setLocomotionObserver((_, event) => {
    events.push({ from: { ...event.from }, to: { ...event.to }, budget: event.budget });
  });
  const outside = (p: Point) => distance(p, pile.position) >= STAND_OFF - 1e-7;
  let cleared = 0;
  try {
    for (let t = 0; t < 1600; t++) {
      const before = { ...workers[0]!.position };
      const eventsBefore = events.length;
      stepGame(state);
      const moved = distance(before, workers[0]!.position);
      expect(moved).toBeLessThanOrEqual(budget + 1e-7);   // no teleport, ever
      if (moved > 1e-9) {
        // Every accepted step reports through the existing locomotion audit.
        const attributed = events.slice(eventsBefore).some(event =>
          distance(event.from, before) < 1e-9 && distance(event.to, workers[0]!.position) < 1e-9);
        expect(attributed).toBe(true);
      }
      for (const event of events.slice(eventsBefore)) {
        expect(distance(event.from, event.to)).toBeLessThanOrEqual(event.budget + 1e-9);
      }
      if (!cleared && outside(workers[0]!.position)) cleared = t + 1;
    }
  } finally { setLocomotionObserver(previousObserver); }
  expect(cleared).toBeGreaterThan(0);
  expect(cleared).toBeLessThanOrEqual(60);               // recovery is prompt, not a shuffle
  expect(playerFor(state, 1).gold - initialGold).toBeGreaterThanOrEqual(10);
});

it('a forager whose bush runs out continues on another bush, never a nearer farm', () => {
  const scene = miningScene('berries', { cluster: true, workers: 1, amounts: [4, 10000, 10000, 10000] });
  const { state, workers, piles } = scene;
  const initialFood = playerFor(state, 1).food;
  const farmRules = state.rules.buildings.farm;
  const farm = { ...workers[0]!, id: state.nextId++, kind: 'farm', owner: 1, hp: farmRules.hp,
    maxHp: farmRules.hp, radius: farmRules.radius, resourceKind: 'food', amount: 400,
    position: { x: 31.5, y: 66.5 } } as Entity;
  state.entities.push(farm);
  updateVisibility(state);
  order(scene, piles[0]!);
  const bushes = new Set(piles.slice(1).map(p => p.id));
  let retargeted = 0;
  for (let t = 0; t < 1400; t++) {
    stepGame(state);
    if (workers[0]!.order.kind === 'gather' && bushes.has((workers[0]!.order as { targetId: number }).targetId)) {
      retargeted = t + 1;
      break;
    }
    expect((workers[0]!.order as { targetId?: number }).targetId).not.toBe(farm.id);
  }
  expect(retargeted).toBeGreaterThan(0);
  for (let t = retargeted; t < 1400; t++) stepGame(state);
  expect(playerFor(state, 1).food - initialFood).toBeGreaterThanOrEqual(10);
});

it('a sealed pile hands the worker to a reachable pile of the same family', () => {
  const scene = miningScene('gold', { workers: 1, workerAt: () => ({ x: 31, y: 66.5 }) });
  const { state, workers, piles } = scene;
  const sealed = piles[0]!;
  const initialGold = playerFor(state, 1).gold;
  // A dense ring of stone piles leaves no standable ground within reach.
  for (let k = 0; k < 12; k++) {
    const angle = k * Math.PI / 6;
    state.entities.push({ ...workers[0]!, id: state.nextId++, kind: 'resource', owner: 0, radius: 0.5,
      amount: 10000, node: 'stone', resourceKind: 'stone',
      position: { x: sealed.position.x + Math.cos(angle) * 1.15, y: sealed.position.y + Math.sin(angle) * 1.15 } } as Entity);
  }
  const reach = { ...workers[0]!, id: state.nextId++, kind: 'resource', owner: 0, radius: 0.5,
    amount: 10000, node: 'gold', resourceKind: 'gold', position: { x: 31.5, y: 69.5 } } as Entity;
  state.entities.push(reach);
  updateVisibility(state);
  expect(isEntityVisible(state, 1, reach)).toBe(true);
  expect(solidWorkSlot(state, buildNavGrid(state), workers[0]!, reach, solidContext(state)).standing).toBe(true);
  order(scene, sealed);
  let handed = 0;
  for (let t = 0; t < 1200; t++) {
    stepGame(state);
    const targetId = (workers[0]!.order as { targetId?: number }).targetId;
    if (targetId === reach.id) { handed = t + 1; break; }
    expect(targetId).toBe(sealed.id);   // it keeps the explicit order until the handover
  }
  expect(handed).toBeGreaterThan(0);
  for (let t = 0; t < 900; t++) stepGame(state);
  expect(playerFor(state, 1).gold - initialGold).toBeGreaterThanOrEqual(10);
});

it('a sealed pile with no alternative parks and keeps the player\'s queued order', () => {
  const scene = miningScene('gold', { workers: 1, workerAt: () => ({ x: 31, y: 66.5 }) });
  const { state, workers, piles } = scene;
  const sealed = piles[0]!;
  for (let k = 0; k < 12; k++) {
    const angle = k * Math.PI / 6;
    state.entities.push({ ...workers[0]!, id: state.nextId++, kind: 'resource', owner: 0, radius: 0.5,
      amount: 10000, node: 'stone', resourceKind: 'stone',
      position: { x: sealed.position.x + Math.cos(angle) * 1.15, y: sealed.position.y + Math.sin(angle) * 1.15 } } as Entity);
  }
  updateVisibility(state);
  order(scene, sealed);
  const queued = { x: 31.5, y: 68.5 };
  orderQueueMove(scene, queued);
  let parked = 0;
  for (let t = 0; t < 300; t++) {
    stepGame(state);
    if (workers[0]!.order.kind === 'idle') parked = t + 1;
  }
  expect(parked).toBeGreaterThan(0);                       // it parks honestly
  for (let t = 0; t < 400; t++) stepGame(state);
  expect(distance(workers[0]!.position, queued)).toBeLessThan(1.2);
});

it.each(['blocked', 'expired'] as const)('%s solid targets yield to a queued click before a visible alternative', reason => {
  const scene = miningScene('gold', { workers: 1, workerAt: () => ({ x: 31, y: 66.5 }) });
  const { state, workers, piles } = scene;
  const target = piles[0]!, worker = workers[0]!;
  if (reason === 'blocked') for (let k = 0; k < 12; k++) {
    const angle = k * Math.PI / 6;
    state.entities.push({ ...target, id: state.nextId++, node: 'stone', resourceKind: 'stone',
      position: { x: target.position.x + Math.cos(angle) * 1.15,
        y: target.position.y + Math.sin(angle) * 1.15 } });
  }
  const alternative = { ...target, id: state.nextId++, position: { x: 31.5, y: 69.5 } };
  state.entities.push(alternative);
  updateVisibility(state);
  expect(isEntityVisible(state, 1, alternative)).toBe(true);
  order(scene, target);
  const queued = { x: 29.5, y: 69.5 };
  orderQueueMove(scene, queued);
  worker.carrying = { kind: 'gold', node: 'gold', task: 'goldminer', amount: 2 };
  if (reason === 'expired') target.amount = 0;
  let sawQueuedMove = false;
  for (let t = 0; t < 300; t++) {
    stepGame(state);
    expect(worker.order.kind === 'gather' && worker.order.targetId === alternative.id).toBe(false);
    if (worker.order.kind === 'move') {
      sawQueuedMove = true;
      expect(worker.order.target).toEqual(queued);
    }
  }
  expect(sawQueuedMove).toBe(true);
  expect(distance(worker.position, queued)).toBeLessThan(1.2);
  expect(worker.carrying?.amount).toBe(2); // explicit movement does not destroy the load
});

it.each([false, true])('banks a partial load from a sealed target before parking, without remote deposit (exhausted: %s)', exhausted => {
  const scene = miningScene('gold', { workers: 1, workerAt: () => ({ x: 31, y: 66.5 }) });
  const { state, workers, piles, camp } = scene;
  const worker = workers[0]!, target = piles[0]!, beforeGold = playerFor(state, 1).gold;
  for (let k = 0; k < 12; k++) {
    const angle = k * Math.PI / 6;
    state.entities.push({ ...target, id: state.nextId++, node: 'stone', resourceKind: 'stone',
      position: { x: target.position.x + Math.cos(angle) * 1.15,
        y: target.position.y + Math.sin(angle) * 1.15 } });
  }
  updateVisibility(state);
  order(scene, target);
  worker.carrying = { kind: 'gold', node: 'gold', task: 'goldminer', amount: 2 };
  if (exhausted) {
    worker.stuckTicks = 91;
    worker.pathGoal = { ...target.position };
  }
  for (let t = 0; t < 300; t++) {
    const before = { ...worker.position }, load = worker.carrying?.amount;
    stepGame(state);
    expect(distance(before, worker.position)).toBeLessThanOrEqual(stepBudget(state, worker) + 1e-7);
    if (load && !worker.carrying) expect(distance(worker.position, camp.position))
      .toBeLessThanOrEqual(worker.radius + camp.radius + 0.3);
  }
  expect(playerFor(state, 1).gold - beforeGold).toBe(2);
  expect(worker.order.kind).toBe('idle');
});

it('a trapped partial carrier tries a fresh banking route once, then parks with its cargo', () => {
  const scene = miningScene('gold', { workers: 1 });
  const { state, workers: [worker], piles: [pile] } = scene;
  worker.position = { ...pile.position };
  for (let y = 65; y <= 67; y++) for (let x = 32; x <= 34; x++) {
    state.terrain[y * state.width + x] = TERRAIN_WATER;
  }
  updateVisibility(state);
  order(scene, pile);
  worker.carrying = { kind: 'gold', node: 'gold', task: 'goldminer', amount: 2 };
  const gold = playerFor(state, 1).gold;
  let triedReturn = false;
  for (let t = 0; t < 250; t++) {
    stepGame(state);
    if (worker.solidReturnTarget === pile.id && worker.activity === 'carrying') triedReturn = true;
  }
  expect(triedReturn).toBe(true);
  expect(worker.order.kind).toBe('idle');
  expect(worker.solidReturnTarget).toBeUndefined();
  expect(worker.carrying?.amount).toBe(2);
  expect(playerFor(state, 1).gold).toBe(gold);
});

it('shortcuts only clear path segments, never blocked corners or pile discs', () => {
  const grid = { width: 8, height: 8, blocked: new Uint8Array(64) };
  const from = { x: 1.5, y: 1.5 }, to = { x: 4.5, y: 4.5 };
  expect(solidSegmentClear(grid, from, to, 0.2, [])).toBe(true);
  expect(solidSegmentClear(grid, { x: 1.5, y: 2.5 }, { x: 2, y: 2 }, 0.2, [])).toBe(true);
  grid.blocked[1 * 8 + 2] = 1;
  expect(solidSegmentClear(grid, from, to, 0.2, [])).toBe(false);
  grid.blocked.fill(0);
  expect(solidSegmentClear(grid, from, to, 0.2, [{ id: 1, x: 3, y: 3, radius: 0.5 }])).toBe(false);
  grid.blocked[1 * 8 + 1] = 1;
  expect(solidSegmentClear(grid, from, { x: 1.5, y: 2.5 }, 0.2, [])).toBe(true);
  grid.blocked[2 * 8 + 1] = 1;
  expect(solidSegmentClear(grid, from, { x: 1.5, y: 2.5 }, 0.2, [])).toBe(false);
});

it('a clear off-grid slot follows the straight legal route instead of tile centres', () => {
  const grid = { width: 8, height: 8, blocked: new Uint8Array(64) };
  const worker = { id: 1, kind: 'villager', owner: 1, radius: 0.2,
    position: { x: 1.2, y: 1.7 }, order: { kind: 'idle' } } as Entity;
  const destination = { x: 5.6, y: 4.1 }, initial = { ...worker.position };
  let travelled = 0;
  for (let t = 0; t < 200; t++) {
    const before = { ...worker.position };
    moveSolidGatherer(grid, worker, destination, 0.8, { piles: [], units: [worker] });
    travelled += distance(before, worker.position);
    expect(distance(before, worker.position)).toBeLessThanOrEqual(0.04 + 1e-9);
  }
  expect(worker.position).toEqual(destination);
  expect(travelled).toBeCloseTo(distance(initial, destination), 9);
});

it('a grid pocket accumulates a bounded stall instead of forgetting failure each tick', () => {
  const grid = { width: 8, height: 8, blocked: new Uint8Array(64).fill(1) };
  grid.blocked[1 * 8 + 1] = 0;
  grid.blocked[5 * 8 + 5] = 0;
  const worker = { id: 1, kind: 'villager', owner: 1, radius: 0.2,
    position: { x: 1.5, y: 1.5 }, order: { kind: 'idle' } } as Entity;
  for (let t = 0; t < 150; t++) {
    const before = { ...worker.position };
    moveSolidGatherer(grid, worker, { x: 5.5, y: 5.5 }, 0.8, { piles: [], units: [worker] });
    expect(Math.floor(worker.position.x)).toBe(1);
    expect(Math.floor(worker.position.y)).toBe(1);
    expect(distance(before, worker.position)).toBeLessThanOrEqual(0.04 + 1e-9);
  }
  expect(worker.stuckTicks).toBeGreaterThan(90);
});

it('actual final-approach movement cannot cross the two-blocker corner', () => {
  const grid = { width: 8, height: 8, blocked: new Uint8Array(64) };
  grid.blocked[1 * 8 + 2] = 1;
  grid.blocked[2 * 8 + 1] = 1;
  const worker = { id: 1, kind: 'villager', owner: 1, radius: 0.2,
    position: { x: 1.99, y: 1.99 }, order: { kind: 'idle' } } as Entity;
  for (let t = 0; t < 160; t++) {
    const before = { ...worker.position };
    moveSolidGatherer(grid, worker, { x: 2.5, y: 2.5 }, 0.8, { piles: [], units: [worker] }, 1.2);
    expect(before.x < 2 && before.y < 2 && worker.position.x >= 2 && worker.position.y >= 2).toBe(false);
    expect(grid.blocked[Math.floor(worker.position.y) * 8 + Math.floor(worker.position.x)]).toBe(0);
    expect(solidSegmentClear(grid, before, worker.position, worker.radius, [])).toBe(true);
    expect(distance(before, worker.position)).toBeLessThanOrEqual(0.04 + 1e-9);
  }
});

it('pile-only cell indexes cannot alias an out-of-bounds movement cell', () => {
  const grid = { width: 8, height: 8, blocked: new Uint8Array(64), solidOnly: new Set([7]) };
  grid.blocked[7] = 1;
  const worker = { id: 1, kind: 'villager', owner: 1, radius: 0.2,
    position: { x: 0.01, y: 1.5 }, order: { kind: 'idle' } } as Entity;
  moveSolidGatherer(grid, worker, { x: -0.5, y: 1.5 }, 0.8, { piles: [], units: [worker] }, 1.2);
  expect(worker.position.x).toBeGreaterThanOrEqual(0);
});

it('finished work and a partial-load return do not reserve stale work goals', () => {
  const scene = miningScene('gold', { workers: 2, workerAt: i =>
    i === 0 ? { x: 29.5, y: 66.5 } : { x: 34.5, y: 66.5 } });
  const { state, workers, piles } = scene;
  const other = workers[1]!, node = piles[0]!, grid = buildNavGrid(state), ctx = solidContext(state);
  other.order = { kind: 'gather', targetId: node.id };
  other.activity = 'gathering';
  const baseline = solidWorkSlot(state, grid, workers[0]!, node, ctx);
  expect(baseline.point).toBeDefined();
  other.pathGoal = { ...baseline.point! };
  expect(solidWorkSlot(state, grid, workers[0]!, node, ctx)).toEqual(baseline);
  other.activity = 'carrying';
  other.carrying = { kind: 'gold', node: 'gold', task: 'goldminer', amount: 2 };
  other.solidReturnTarget = node.id;
  expect(solidWorkSlot(state, grid, workers[0]!, node, ctx)).toEqual(baseline);
});

it.each(['gold', 'stone', 'berries'] as const)('exact %s contact works immediately on a pile-only raster cell', kind => {
  const scene = miningScene(kind, { workers: 1 });
  const { state, workers, piles } = scene;
  piles[0]!.position = { x: 34, y: 66 };
  workers[0]!.position = { x: 33.3, y: 66 };
  updateVisibility(state);
  order(scene, piles[0]!);
  const before = { ...workers[0]!.position };
  stepGame(state);
  expect(workers[0]!.position).toEqual(before);
  expect(workers[0]!.activity).toBe('gathering');
  expect(workers[0]!.gatherProgress).toBeGreaterThan(0);
});

it.each(['water', 'building-first', 'building-last', 'pile', 'worker'] as const)(
  'pile-only clearance never removes a %s obstruction', blocker => {
    const scene = miningScene('gold', { workers: 1 });
    const { state, workers, piles } = scene;
    const worker = workers[0]!, pile = piles[0]!;
    pile.position = { x: 34, y: 66 };
    worker.position = { x: 33.3, y: 66 };
    if (blocker === 'water') state.terrain[66 * state.width + 33] = TERRAIN_WATER;
    else if (blocker.startsWith('building')) {
      const wall = { ...scene.camp, id: state.nextId++, kind: 'palisade-wall',
        radius: 0.5, position: { ...worker.position } } as Entity;
      if (blocker === 'building-first') state.entities.unshift(wall);
      else state.entities.push(wall);
    } else if (blocker === 'pile') {
      state.entities.push({ ...pile, id: state.nextId++, position: { x: 33, y: 66 } });
    } else {
      state.entities.push({ ...worker, id: state.nextId++, position: { ...worker.position },
        activity: 'gathering', order: { kind: 'gather', targetId: pile.id } });
    }
    updateVisibility(state);
    order(scene, pile);
    expect(solidWorkLegal(state, buildNavGrid(state), worker, pile, solidContext(state))).toBe(false);
    stepGame(state);
    expect(worker.gatherProgress ?? 0).toBe(0);
  },
);

it('a stalled handoff discards the former route and does not bounce back to the sealed pile', () => {
  const scene = miningScene('gold', { workers: 1, workerAt: () => ({ x: 31, y: 66.5 }) });
  const { state, workers, piles } = scene;
  const worker = workers[0]!, target = piles[0]!;
  for (let k = 0; k < 12; k++) {
    const angle = k * Math.PI / 6;
    state.entities.push({ ...target, id: state.nextId++, node: 'stone', resourceKind: 'stone',
      position: { x: target.position.x + Math.cos(angle) * 1.15,
        y: target.position.y + Math.sin(angle) * 1.15 } });
  }
  const next = { ...target, id: state.nextId++, position: { x: 31.5, y: 69.5 } };
  state.entities.push(next);
  updateVisibility(state);
  order(scene, target);
  worker.stuckTicks = 91;
  worker.path = [{ x: 70, y: 70 }];
  worker.pathGoal = { ...target.position };
  stepGame(state);
  expect(worker.order).toEqual({ kind: 'gather', targetId: next.id });
  expect(worker.stuckTicks).toBe(0);
  expect(worker.path).toBeUndefined();
  expect(worker.pathGoal).toBeUndefined();
  const beforeGold = playerFor(state, 1).gold;
  for (let t = 0; t < 1000; t++) {
    stepGame(state);
    expect(worker.order).toEqual({ kind: 'gather', targetId: next.id });
  }
  expect(playerFor(state, 1).gold - beforeGold).toBeGreaterThanOrEqual(10);
});

it.each([0, 10])('trapped inside-pile recovery with %i gold yields to a queued command within a bounded window', load => {
  const scene = miningScene('gold', { workers: 1 });
  const { state, workers, piles } = scene;
  const worker = workers[0]!, pile = piles[0]!;
  worker.position = { ...pile.position };
  for (let y = 65; y <= 67; y++) for (let x = 32; x <= 34; x++) {
    state.terrain[y * state.width + x] = TERRAIN_WATER;
  }
  updateVisibility(state);
  order(scene, pile);
  if (load) worker.carrying = { kind: 'gold', node: 'gold', amount: load };
  const before = playerFor(state, 1).gold;
  const queued = { x: pile.position.x + 0.1, y: pile.position.y + 0.1 };
  orderQueueMove(scene, queued);
  let handed = false;
  for (let t = 0; t < 250; t++) {
    stepGame(state);
    if (worker.order.kind === 'move') {
      expect(worker.order.target).toEqual(queued);
      handed = true;
      break;
    }
  }
  expect(handed).toBe(true);
  expect(worker.carrying?.amount ?? 0).toBe(load);
  expect(playerFor(state, 1).gold).toBe(before);
});

it('finds an unsnapped pile boundary without extending the existing work reach', () => {
  const scene = miningScene('gold', { workers: 1 });
  const { state, workers, piles } = scene;
  piles[0]!.position = { x: 34, y: 66 };
  updateVisibility(state);
  const slot = solidWorkSlot(state, buildNavGrid(state), workers[0]!, piles[0]!, solidContext(state));
  expect(slot.standing).toBe(true);
  expect(slot.point).toBeDefined();
  expect(distance(slot.point!, piles[0]!.position)).toBeLessThanOrEqual(1 + 1e-9);
  order(scene, piles[0]!);
  const beforeGold = playerFor(state, 1).gold;
  for (let t = 0; t < 1600; t++) stepGame(state);
  expect(playerFor(state, 1).gold - beforeGold).toBeGreaterThanOrEqual(10);
});

it.each(['manual', 'automatic'] as const)('a new %s return ignores an exhausted route, not the pile', mode => {
  const scene = miningScene('gold', {
    workers: 1, cluster: true, workerAt: () => ({ x: 34.01, y: 66.01 }),
  });
  const { state, workers: [worker], piles, camp } = scene;
  const before = playerFor(state, 1).gold;
  const amount = mode === 'manual' ? 2 : 10;
  worker.carrying = { kind: 'gold', node: 'gold', amount };
  worker.stuckTicks = 91;
  worker.path = [];
  worker.pathGoal = { x: 38, y: 66 };
  order(scene, mode === 'manual' ? camp : piles[0]);
  expect(worker.order.kind).toBe(mode === 'manual' ? 'drop' : 'gather');
  for (let t = 0; t < 650 && worker.carrying; t++) {
    const from = { ...worker.position };
    stepGame(state);
    expect(distance(from, worker.position)).toBeLessThanOrEqual(stepBudget(state, worker) + 1e-7);
    for (const pile of piles) expect(distance(worker.position, pile.position)).toBeGreaterThanOrEqual(STAND_OFF - 1e-7);
  }
  expect(playerFor(state, 1).gold - before).toBe(amount);
  expect(distance(worker.position, camp.position)).toBeLessThanOrEqual(worker.radius + camp.radius + 0.3);
});

it('a depleted bush remains the remembered family after its full load is banked', () => {
  const scene = miningScene('berries', { workers: 1, workerAt: () => ({ x: 33.5, y: 67.21 }), amounts: [10] });
  const { state, workers, piles } = scene;
  const worker = workers[0]!, old = piles[0]!, beforeFood = playerFor(state, 1).food;
  const next = { ...old, id: state.nextId++, amount: 10000, position: { x: 32.5, y: 68.5 } };
  const rules = state.rules.buildings.farm;
  const farm = { ...scene.camp, id: state.nextId++, kind: 'farm', hp: rules.hp, maxHp: rules.hp,
    radius: rules.radius, position: { x: 30.5, y: 66.5 }, resourceKind: 'food', amount: 400 } as Entity;
  state.entities.push(next, farm);
  updateVisibility(state);
  order(scene, old);
  let banked = false, continued = false;
  for (let t = 0; t < 1600; t++) {
    stepGame(state);
    if (playerFor(state, 1).food > beforeFood) banked = true;
    expect(worker.order.kind === 'gather' && worker.order.targetId === farm.id).toBe(false);
    if (banked && worker.order.kind === 'gather' && worker.order.targetId === next.id) continued = true;
  }
  expect(state.entities.some(e => e.id === old.id)).toBe(false);
  expect(banked).toBe(true);
  expect(continued).toBe(true);
});

it('recovery from a blocked tile never steps into another blocked tile', () => {
  const scene = miningScene('gold', { workers: 1, workerAt: () => ({ x: 29.5, y: 65.5 }) });
  const { state, workers, piles } = scene;
  const initialGold = playerFor(state, 1).gold;
  const tile = (x: number, y: number) => y * state.width + x;
  const waterTiles = [[29, 65], [30, 65], [30, 64], [30, 66]];
  for (const [x, y] of waterTiles) state.terrain[tile(x, y)] = TERRAIN_WATER;
  updateVisibility(state);
  order(scene, piles[0]!);
  const startTile = { x: 29, y: 65 };
  for (let t = 0; t < 2000; t++) {
    const before = { ...workers[0]!.position };
    stepGame(state);
    expect(distance(before, workers[0]!.position)).toBeLessThanOrEqual(stepBudget(state, workers[0]!) + 1e-7);
    const at = { x: Math.floor(workers[0]!.position.x), y: Math.floor(workers[0]!.position.y) };
    const onWater = waterTiles.some(([x, y]) => x === at.x && y === at.y);
    expect(onWater && (at.x !== startTile.x || at.y !== startTile.y)).toBe(false);
  }
  expect(playerFor(state, 1).gold - initialGold).toBeGreaterThanOrEqual(10);
});

it('a standable pose needs standable ground: no gathering from water', () => {
  const scene = miningScene('gold', { workers: 1, workerAt: () => ({ x: 33.5, y: 67.21 }) });
  const { state, workers, piles } = scene;
  const initialGold = playerFor(state, 1).gold;
  // The north contact slot's tile is water: disc-legal, ground-illegal.
  state.terrain[67 * state.width + 33] = TERRAIN_WATER;
  updateVisibility(state);
  order(scene, piles[0]!);
  let gatheringOnWater = 0;
  for (let t = 0; t < 900; t++) {
    stepGame(state);
    const at = { x: Math.floor(workers[0]!.position.x), y: Math.floor(workers[0]!.position.y) };
    if (workers[0]!.activity === 'gathering' && state.terrain[at.y * state.width + at.x] === TERRAIN_WATER) {
      gatheringOnWater++;
    }
  }
  expect(gatheringOnWater).toBe(0);
  expect(playerFor(state, 1).gold - initialGold).toBeGreaterThanOrEqual(10);
});

it('slot planning ignores an unseen enemy standing on the nearest slot', () => {
  const make = () => miningScene('gold', { workers: 1, workerAt: () => ({ x: 29.5, y: 66.5 }) });
  const absent = make();
  order(absent, absent.piles[0]!);
  stepGame(absent.state);
  const nearest = absent.workers[0]!.pathGoal!;
  expect(nearest).toBeDefined();
  for (const hidden of [true, false]) {
    const scene = make();
    const { state, workers, piles } = scene;
    const enemy = { ...workers[0]!, id: state.nextId++, owner: 2,
      position: { ...nearest }, order: { kind: 'idle' }, activity: 'idle' } as Entity;
    state.entities.push(enemy);
    updateVisibility(state);
    // The planner runs before the next visibility refresh. The two controls
    // differ only in knowledge of this unit, not in the chosen ring or IDs.
    const tile = Math.floor(nearest.y) * state.width + Math.floor(nearest.x);
    visibilityFor(state, 1).visible[tile] = hidden ? 0 : 1;
    expect(isEntityVisible(state, 1, enemy)).toBe(!hidden);
    order(scene, piles[0]!);
    stepGame(state);
    if (hidden) {
      expect(workers[0]!.pathGoal).toEqual(nearest);
      expect(workers[0]!.position).toEqual(absent.workers[0]!.position);
    } else {
      expect(distance(workers[0]!.pathGoal!, nearest)).toBeGreaterThan(0.35);
    }
  }
});

it('v17 keeps anchored control; v19 stands off', () => {
  expect(createReplayGame({ version: 17, seed: 7, civilizations: { 1: 'open', 2: 'open' },
    mode: 'random-map' }).solidResourceVersion).toBeUndefined();
  const current = createReplayGame({ version: MATCH_FORMAT_VERSION, seed: 7,
    civilizations: { 1: 'open', 2: 'open' }, mode: 'random-map' });
  expect(current.solidResourceVersion).toBe(3);

  const inside = (): Scene => {
    const scene = miningScene('gold', { workers: 1, workerAt: () => ({ x: 33.5, y: 66 }) });
    scene.workers[0]!.position = { x: 33.5, y: 66 };   // 0.5 from the pile centre
    order(scene, scene.piles[0]!);
    return scene;
  };
  const legacy = inside();
  delete legacy.state.solidResourceVersion;
  for (let t = 0; t < 3; t++) stepGame(legacy.state);
  expect(legacy.workers[0]!.activity).toBe('gathering');   // historical control works from inside the disc

  const modern = inside();
  const initialGold = playerFor(modern.state, 1).gold;
  let worstWhileGathering = Infinity;
  for (let t = 0; t < 900; t++) {
    stepGame(modern.state);
    if (modern.workers[0]!.activity === 'gathering') {
      worstWhileGathering = Math.min(worstWhileGathering,
        distance(modern.workers[0]!.position, modern.piles[0]!.position));
    }
  }
  expect(worstWhileGathering).toBeGreaterThanOrEqual(STAND_OFF - 1e-7);
  expect(Number.isFinite(worstWhileGathering)).toBe(true);
  expect(playerFor(modern.state, 1).gold - initialGold).toBeGreaterThanOrEqual(10);
});

it('a v19 mining match is deterministic through a JSON snapshot', () => {
  const scene = miningScene('gold', { cluster: true, workers: 3 });
  order(scene, scene.piles[0]!);
  for (let t = 0; t < 500; t++) stepGame(scene.state);
  const restored = JSON.parse(canonicalSnapshot(scene.state)) as GameState;
  restored.rules = scene.state.rules;   // a snapshot names the rules by origin; restore the live table
  expect(restored.solidResourceVersion).toBe(3);
  for (let t = 0; t < 300; t++) {
    stepGame(scene.state);
    stepGame(restored);
    if (t % 100 === 99) {
      // Distinguish authoritative value drift from legacy JSON property-order
      // drift without discarding either check.
      expect(JSON.parse(canonicalSnapshot(restored))).toEqual(JSON.parse(canonicalSnapshot(scene.state)));
      const liveJSON = canonicalSnapshot(scene.state), savedJSON = canonicalSnapshot(restored);
      let at = 0;
      while (at < liveJSON.length && liveJSON[at] === savedJSON[at]) at++;
      expect(checksumState(restored), `tick ${scene.state.tick}, first JSON difference ${at}\n`
        + `live: ${liveJSON.slice(Math.max(0, at - 100), at + 250)}\n`
        + `saved: ${savedJSON.slice(Math.max(0, at - 100), at + 250)}`).toBe(checksumState(scene.state));
    }
  }
  expect(checksumState(restored)).toBe(checksumState(scene.state));
});

it.each(['gold', 'stone', 'berries'] as const)(
  '%s gathered at the adjacent-pile corner banks a real full load and resumes the same target',
  kind => {
    const scene = miningScene(kind, { cluster: true, workers: 1,
      workerAt: () => ({ x: 34.01, y: 66.01 }) });
    const { state, workers: [worker], piles, camp } = scene;
    const target = piles[0]!, resource = kind === 'berries' ? 'food' : kind;
    order(scene, target);
    for (let t = 0; t < 800 && (worker.carrying?.amount ?? 0) < 10; t++) stepGame(state);
    expect(worker.carrying?.amount).toBe(10);
    expect(worker.position).toEqual({ x: 34.01, y: 66.01 });
    const start = playerFor(state, 1)[resource];
    let resumed = false, peakStep = 0, minPile = Infinity, deliveries = 0;
    for (let t = 0; t < 650 && !resumed; t++) {
      const before = { ...worker.position }, load = worker.carrying?.amount;
      stepGame(state);
      peakStep = Math.max(peakStep, distance(before, worker.position));
      minPile = Math.min(minPile, ...piles.map(pile => distance(worker.position, pile.position)));
      expect(worker.order).toEqual({ kind: 'gather', targetId: target.id });
      if (load && !worker.carrying) {
        expect(load).toBe(10);
        expect(distance(worker.position, camp.position)).toBeLessThanOrEqual(worker.radius + camp.radius + 0.3);
        deliveries++;
      }
      resumed = playerFor(state, 1)[resource] - start === 10 && worker.activity === 'gathering';
    }
    expect(deliveries).toBe(1);
    expect(playerFor(state, 1)[resource] - start).toBe(10);
    expect(resumed).toBe(true);
    expect(minPile).toBeGreaterThanOrEqual(STAND_OFF - 1e-7);
    expect(peakStep).toBeLessThanOrEqual(0.04 + 1e-7);
  },
);

it('every worker banks three real berry-cluster loads in 2600 ticks (v20) and 2650 ticks on inner Ring 0 (v21), including across JSON restore', () => {
  for (const [solidVersion, tickBudget] of [[2, 2600], [3, 2650]] as const) {
    const scene = miningScene('berries', { cluster: true });
    scene.state.solidResourceVersion = solidVersion;
    const { state, workers, piles, camp } = scene;
    const target = piles[0]!, start = playerFor(state, 1).food;
    order(scene, target);
    const banked = workers.map(() => 0);
    let minPile = Infinity, minPair = Infinity, minWorking = Infinity, peakStep = 0, mostWorking = 0;
    let restored: GameState | undefined;
    for (let t = 0; t < tickBudget; t++) {
      const before = workers.map(worker => ({ ...worker.position, load: worker.carrying?.amount }));
      stepGame(state);
      if (restored) stepGame(restored);
      if (t === 799) {
        restored = JSON.parse(canonicalSnapshot(state)) as GameState;
        restored.rules = state.rules;
      }
      if (restored && t % 200 === 199) expect(checksumState(restored)).toBe(checksumState(state));
      const working = workers.filter(worker => worker.activity === 'gathering');
      mostWorking = Math.max(mostWorking, working.length);
      for (const [i, worker] of workers.entries()) {
        expect(worker.order).toEqual({ kind: 'gather', targetId: target.id });
        if (before[i]!.load && !worker.carrying) {
          expect(before[i]!.load).toBe(10);
          expect(distance(worker.position, camp.position)).toBeLessThanOrEqual(worker.radius + camp.radius + 0.3);
          banked[i]!++;
        }
        peakStep = Math.max(peakStep, distance(before[i]!, worker.position));
        minPile = Math.min(minPile, ...piles.map(pile => distance(worker.position, pile.position)));
        if (worker.activity === 'gathering') {
          minWorking = Math.min(minWorking, distance(worker.position, target.position));
        }
        for (const other of worker.activity === 'gathering' ? working : []) {
          if (worker.id < other.id) minPair = Math.min(minPair, distance(worker.position, other.position));
        }
      }
    }
    expect(banked).toEqual([3, 3, 3, 3, 3, 3]);
    expect(playerFor(state, 1).food - start).toBe(180);
    expect(minPile).toBeGreaterThanOrEqual(STAND_OFF - 1e-7);
    expect(minPair).toBeGreaterThanOrEqual(CONTACT - 1e-7);
    if (solidVersion === 3) expect(minWorking).toBeLessThan(0.705);
    expect(peakStep).toBeLessThanOrEqual(0.04 + 1e-7);
    expect(mostWorking).toBe(6);
    expect(checksumState(restored!)).toBe(checksumState(state));
  }
});

it('arrival retains a work-slot claim until work starts, including a boundary separation nudge', () => {
  const scene = miningScene('gold', { workers: 1 });
  const { state, workers: [worker], piles: [pile] } = scene;
  const grid = buildNavGrid(state), ctx = solidContext(state);
  order(scene, pile);
  const goal = { x: pile.position.x, y: pile.position.y + STAND_OFF + 0.3 };
  worker.position = { x: goal.x, y: goal.y + 0.02 };
  worker.activity = 'moving';
  expect(moveSolidGatherer(grid, worker, goal, 0.8, ctx, 1.2)).toBe('arrived');
  expect(worker.pathGoal).toEqual(goal);
  worker.position.y += 0.001; // the post-movement separation phase can move the boundary pose
  expect(solidWorkLegal(state, grid, worker, pile, ctx)).toBe(false);
  expect(solidWorkSlot(state, grid, worker, pile, ctx).point).toEqual(goal);
});

it('a solid drop destination follows its clear near-side approach, not a tile-centre detour', () => {
  const grid = { width: 12, height: 12, blocked: new Uint8Array(144) };
  for (let y = 4; y < 6; y++) for (let x = 4; x < 6; x++) grid.blocked[y * 12 + x] = 1;
  const worker = { id: 1, kind: 'villager', owner: 1, radius: 0.2,
    position: { x: 1.5, y: 3.5 }, order: { kind: 'idle' } } as Entity;
  const destination = { x: 5, y: 5 }, start = { ...worker.position };
  const direction = { x: destination.x - start.x, y: destination.y - start.y };
  const ticks = Math.ceil((distance(start, destination) - 1.5) / 0.04);
  for (let t = 0; t < ticks; t++) {
    const before = { ...worker.position };
    moveSolidGatherer(grid, worker, destination, 0.8, { piles: [], units: [worker] }, 2.6);
    expect(solidSegmentClear(grid, before, worker.position, worker.radius, [])).toBe(true);
    expect(distance(before, worker.position)).toBeLessThanOrEqual(0.04 + 1e-9);
    expect((worker.position.x - start.x) * direction.y
      - (worker.position.y - start.y) * direction.x).toBeCloseTo(0, 9);
  }
  expect(distance(worker.position, destination)).toBeLessThanOrEqual(1.5);
});

it('an allied approach reserves its slot before the worker enters the local perimeter', () => {
  const scene = miningScene('gold', { workers: 2 });
  const { state, workers: [first, second], piles: [pile] } = scene;
  order(scene, pile);
  const grid = buildNavGrid(state), ctx = solidContext(state);
  expect(distance(first.position, pile.position)).toBeGreaterThan(3.4);
  const firstSlot = solidWorkSlot(state, grid, first, pile, ctx).point!;
  first.pathGoal = { ...firstSlot };
  first.activity = 'moving';
  const secondSlot = solidWorkSlot(state, grid, second, pile, ctx).point!;
  expect(firstSlot).toBeDefined();
  expect(secondSlot).toBeDefined();
  expect(distance(firstSlot, secondSlot)).toBeGreaterThanOrEqual(CONTACT + 1e-3);
});

it('a worker does not stop early in a near-side working pose while assigned another perimeter slot', () => {
  const scene = miningScene('gold', { workers: 1 });
  const { state, workers: [worker], piles: [pile] } = scene;
  order(scene, pile);
  worker.position = { x: pile.position.x, y: pile.position.y + 0.71 };
  const grid = buildNavGrid(state), ctx = solidContext(state);
  expect(solidWorkLegal(state, grid, worker, pile, ctx)).toBe(true);
  worker.pathGoal = { x: pile.position.x, y: pile.position.y - 0.71 };
  expect(solidWorkLegal(state, grid, worker, pile, ctx)).toBe(false);
});

it('banks loads cleanly at an unsnapped drop-off whose rasterized footprint spills into an extra tile (#413)', () => {
  const scene = miningScene('berries', { workers: 1 });
  const { state, workers: [worker], piles: [pile], camp: mill } = scene;
  // Move the Mill to slightly unsnapped coordinates whose 2x2 footprint spills
  // across tiles x = 35..37 (leaving empty ground at x = 35.4 inside tile 35).
  mill.position = { x: 36.996, y: 66.32 };
  worker.position = { x: 34.95, y: 66.32 };
  worker.carrying = { kind: 'food', amount: 10, node: 'berries', task: 'forager' };
  worker.order = { kind: 'gather', targetId: pile.id };
  const startFood = playerFor(state, 1).food;
  let minPile = Infinity;
  for (let t = 0; t < 120; t++) {
    stepGame(state);
    minPile = Math.min(minPile, distance(worker.position, pile.position));
    // Worker must stay outside the Mill's real physical box even while crossing spillover ground.
    const inBox = worker.position.x > mill.position.x - 1 + 1e-6 && worker.position.x < mill.position.x + 1 - 1e-6
      && worker.position.y > mill.position.y - 1 + 1e-6 && worker.position.y < mill.position.y + 1 - 1e-6;
    expect(inBox).toBe(false);
    if (playerFor(state, 1).food >= startFood + 10) break;
  }
  expect(playerFor(state, 1).food).toBe(startFood + 10);
  expect(minPile).toBeGreaterThanOrEqual(STAND_OFF - 1e-7);
});

it('co-lumberjacks retargeting with partial wood keep contact spacing and clear every tree disc (#381)', () => {
  const runFor = (version: 19 | typeof MATCH_FORMAT_VERSION) => {
    const state = createReplayGame({ version, seed: 7, civilizations: { 1: 'open', 2: 'open' }, mode: 'random-map' });
    state.entities = state.entities.filter(e => (e.owner === 1 && e.kind === 'villager') || e.kind === 'town-center');
    state.terrain.fill(0);
    state.elevation.fill(0);
    state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!.position = { x: 22, y: 60 };
    const [v2, v3, v4] = state.entities.filter(e => e.owner === 1 && e.kind === 'villager');
    const firstTree: Entity = {
      id: state.nextId++, kind: 'resource', owner: 0, position: { x: 26.5, y: 62.5 }, radius: 0.5,
      hp: 1, maxHp: 1, node: 'tree', resourceKind: 'wood', amount: 8, activity: 'idle', order: { kind: 'idle' },
    };
    const tree1237: Entity = { ...firstTree, id: state.nextId++, position: { x: 26.5, y: 57.5 }, amount: 500 };
    const frontTree: Entity = { ...firstTree, id: state.nextId++, position: { x: 25.5, y: 56.5 }, amount: 500 };
    const backTree: Entity = { ...firstTree, id: state.nextId++, position: { x: 26.5, y: 56.5 }, amount: 500 };
    const trees = [firstTree, tree1237, frontTree, backTree];
    state.entities.push(...trees);
    v2!.position = { x: 25.8, y: 62.5 };
    v3!.position = { x: 26.5, y: 63.2 };
    v4!.position = { x: 24.2, y: 56.5 };
    updateVisibility(state);
    expect(applyCommand(state, { kind: 'order', player: 1, entityIds: [v2!.id, v3!.id],
      target: firstTree.position, targetId: firstTree.id }).ok).toBe(true);
    expect(applyCommand(state, { kind: 'order', player: 1, entityIds: [v4!.id],
      target: backTree.position, targetId: backTree.id }).ok).toBe(true);
    const villagers = [v2!, v3!, v4!];
    const budget = stepBudget(state, v2!);
    const startWood = playerFor(state, 1).wood;
    let minGatheringPair = Infinity, minClearance = Infinity, peakStep = 0;
    let restored: GameState | undefined;
    for (let t = 0; t < 1200; t++) {
      const before = villagers.map(v => ({ ...v.position }));
      stepGame(state);
      if (restored) stepGame(restored);
      if (t === 399) {
        restored = JSON.parse(canonicalSnapshot(state)) as GameState;
        restored.rules = state.rules;
      }
      if (v2!.activity === 'gathering' && v3!.activity === 'gathering') {
        minGatheringPair = Math.min(minGatheringPair, distance(v2!.position, v3!.position));
      }
      for (const [i, v] of villagers.entries()) {
        peakStep = Math.max(peakStep, distance(before[i]!, v.position));
        for (const tr of trees) {
          if (!tr.dead && (tr.amount ?? 0) > 0) {
            minClearance = Math.min(minClearance, distance(v.position, tr.position) - STAND_OFF);
          }
        }
      }
    }
    expect(checksumState(restored!)).toBe(checksumState(state));
    return { minGatheringPair, minClearance, peakStep, budget, banked: playerFor(state, 1).wood - startWood };
  };

  // Format 19 (`solidResourceVersion: 1`) reproduces both #381 failures.
  const preFix = runFor(19);
  expect(preFix.minGatheringPair).toBeLessThan(0.05);
  expect(preFix.minClearance).toBeLessThan(-0.12);

  // Format 20 (`solidResourceVersion: 2`) keeps co-lumberjacks spaced and outside every tree disc.
  const fixed = runFor(MATCH_FORMAT_VERSION);
  expect(fixed.minGatheringPair).toBeGreaterThanOrEqual(CONTACT - 1e-7);
  expect(fixed.minClearance).toBeGreaterThanOrEqual(-1e-7);
  expect(fixed.peakStep).toBeLessThanOrEqual(fixed.budget + 1e-7);
  expect(fixed.banked).toBeGreaterThanOrEqual(30);
});

it('six lumberjacks chop a woodline face and bank loads without clipping trees or stacking (#381)', () => {
  const state = createGame(SEED);
  state.entities = state.entities.filter(e => e.kind === 'town-center');
  state.terrain.fill(0);
  state.elevation.fill(0);
  const rules = state.rules.units.villager;
  const campRules = state.rules.buildings['lumber-camp'];
  const camp = { id: state.nextId++, kind: 'lumber-camp', owner: 1, hp: campRules.hp, maxHp: campRules.hp,
    radius: campRules.radius, position: { x: 28, y: 66 }, order: { kind: 'idle' }, activity: 'idle' } as Entity;
  const trees: Entity[] = [];
  for (let dx = 0; dx < 3; dx++) {
    for (let dy = -2; dy <= 2; dy++) {
      trees.push({ id: state.nextId++, kind: 'resource', owner: 0, radius: 0.5, hp: 1, maxHp: 1,
        amount: 400, node: 'tree', resourceKind: 'wood', position: { x: 33.5 + dx, y: 66.5 + dy },
        order: { kind: 'idle' }, activity: 'idle' } as Entity);
    }
  }
  const workers = Array.from({ length: 6 }, (_, i): Entity => ({
    id: state.nextId++, kind: 'villager', owner: 1, hp: rules.hp, maxHp: rules.hp,
    radius: rules.radius, position: { x: 30.5, y: 65.25 + i * 0.5 }, order: { kind: 'idle' }, activity: 'idle',
  } as Entity));
  state.entities.push(camp, ...trees, ...workers);
  updateVisibility(state);
  const frontMiddle = trees.find(t => t.position.x === 33.5 && t.position.y === 66.5)!;
  expect(applyCommand(state, { kind: 'order', player: 1, entityIds: workers.map(w => w.id),
    target: { ...frontMiddle.position }, targetId: frontMiddle.id }).ok).toBe(true);
  const budget = stepBudget(state, workers[0]!);
  const startWood = playerFor(state, 1).wood;
  let badTree = 0, badPair = 0, peakStep = 0;
  for (let t = 0; t < 2200; t++) {
    const before = workers.map(w => ({ ...w.position }));
    stepGame(state);
    const working = workers.filter(w => w.activity === 'gathering');
    for (const [i, w] of workers.entries()) {
      peakStep = Math.max(peakStep, distance(before[i]!, w.position));
      const liveTrees = trees.filter(tr => !tr.dead && (tr.amount ?? 0) > 0);
      if (Math.min(...liveTrees.map(tr => distance(w.position, tr.position))) < STAND_OFF - 1e-7) badTree++;
      for (const other of w.activity === 'gathering' ? working : []) {
        if (w.id < other.id && distance(w.position, other.position) < CONTACT - 1e-7) badPair++;
      }
    }
  }
  expect(badTree).toBe(0);
  expect(badPair).toBe(0);
  expect(peakStep).toBeLessThanOrEqual(budget + 1e-7);
  expect(playerFor(state, 1).wood - startWood).toBeGreaterThanOrEqual(120);
});

it('clicking an interior tree across the field walks to the woodline and chops an exposed front tree (#381)', () => {
  const state = createGame(SEED);
  state.entities = state.entities.filter(e => e.kind === 'town-center');
  state.terrain.fill(0);
  state.elevation.fill(0);
  visibilityFor(state, 1).visible.fill(1);
  visibilityFor(state, 1).explored.fill(1);
  const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
  tc.position = { x: 22, y: 60 };
  const vRules = state.rules.units.villager;
  const worker = { id: state.nextId++, kind: 'villager', owner: 1, hp: vRules.hp, maxHp: vRules.hp,
    radius: vRules.radius, position: { x: 25.5, y: 60.5 }, order: { kind: 'idle' }, activity: 'idle' } as Entity;
  // A 5x5 woodline clump 20 tiles east (beyond autoContinueRange = 12), plus a
  // straggler behind the villager that must NOT steal the order to the east wood.
  const behindStraggler = { id: state.nextId++, kind: 'resource', owner: 0, radius: 0.5, hp: 1, maxHp: 1,
    amount: 500, node: 'tree', resourceKind: 'wood', position: { x: 18.5, y: 60.5 },
    order: { kind: 'idle' }, activity: 'idle' } as Entity;
  const woodline: Entity[] = [];
  for (let dx = -2; dx <= 2; dx++) {
    for (let dy = -2; dy <= 2; dy++) {
      woodline.push({ ...behindStraggler, id: state.nextId++, position: { x: 46.5 + dx, y: 60.5 + dy } });
    }
  }
  const interior = woodline.find(t => t.position.x === 46.5 && t.position.y === 60.5)!;
  state.entities.push(worker, behindStraggler, ...woodline);
  expect(applyCommand(state, { kind: 'order', player: 1, entityIds: [worker.id],
    target: { ...interior.position }, targetId: interior.id }).ok).toBe(true);
  for (let t = 0; t < 1200 && (worker.carrying?.amount ?? 0) < 3; t++) stepGame(state);
  expect(worker.carrying?.amount).toBeGreaterThanOrEqual(3);
  expect(worker.order.kind).toBe('gather');
  expect((worker.order as { targetId: number }).targetId).not.toBe(behindStraggler.id);
  expect(worker.position.x).toBeGreaterThan(42);
});

it('solid gatherers cannot shortcut diagonally through a two-tree diagonal forest wall (#381)', () => {
  const grid = { width: 8, height: 8, blocked: new Uint8Array(64), solidOnly: new Uint8Array(64) };
  grid.blocked[3 * 8 + 3] = 1; grid.solidOnly[3 * 8 + 3] = 1;
  grid.blocked[4 * 8 + 4] = 1; grid.solidOnly[4 * 8 + 4] = 1;
  const diagonalTrees = [
    { id: 1, x: 3.5, y: 3.5, radius: 0.5 },
    { id: 2, x: 4.5, y: 4.5, radius: 0.5 },
  ];
  expect(solidSegmentClear(grid, { x: 3.5, y: 4.5 }, { x: 4.5, y: 3.5 }, 0.2, diagonalTrees)).toBe(false);
  const worker = { id: 10, kind: 'villager', owner: 1, radius: 0.2,
    position: { x: 3.2, y: 4.8 }, order: { kind: 'idle' } } as Entity;
  for (let t = 0; t < 200; t++) {
    const before = { ...worker.position };
    moveSolidGatherer(grid, worker, { x: 4.8, y: 3.2 }, 0.8, { piles: diagonalTrees, units: [worker] });
    expect(solidSegmentClear(grid, before, worker.position, worker.radius, diagonalTrees)).toBe(true);
  }
  expect(distance(worker.position, { x: 4.8, y: 3.2 })).toBeLessThan(0.05);
});

it('scout-cavalry ordered into a woodline pocket or across protruding tree caps never penetrates tree discs (#381)', () => {
  const state = createGame(SEED);
  state.entities = state.entities.filter(e => e.kind === 'town-center');
  state.terrain.fill(0);
  state.elevation.fill(0);
  const scoutRules = state.rules.units['scout-cavalry'];
  const scout = {
    id: state.nextId++, kind: 'scout-cavalry', owner: 1, hp: scoutRules.hp, maxHp: scoutRules.hp,
    radius: scoutRules.radius, position: { x: 1.5, y: 45.5 }, order: { kind: 'idle' }, activity: 'idle',
  } as Entity;
  // Woodline wall matching Arabia v5 seed 7 tree 447 at (3.5, 43.5) around an unreachable pocket (4.32, 42.32),
  // plus a single isolated straggler at (3.5, 48.5) to test grazing its protruding north cap.
  const treeCoords: Point[] = [
    { x: 3.5, y: 41.5 }, { x: 4.5, y: 41.5 }, { x: 5.5, y: 41.5 },
    { x: 3.5, y: 42.5 }, { x: 4.5, y: 42.5 }, { x: 5.5, y: 42.5 },
    { x: 3.5, y: 43.5 }, { x: 4.5, y: 43.5 }, { x: 5.5, y: 43.5 },
    { x: 3.5, y: 48.5 },
  ];
  const trees = treeCoords.map((position): Entity => ({
    id: state.nextId++, kind: 'resource', owner: 0, radius: 0.5, hp: 1, maxHp: 1,
    amount: 100, node: 'tree', resourceKind: 'wood', position, order: { kind: 'idle' }, activity: 'idle',
  } as Entity));
  state.entities.push(scout, ...trees);
  updateVisibility(state);

  const standOff = 0.5 + scout.radius;
  const budget = stepBudget(state, scout);
  let minClearance = Infinity, peakStep = 0;

  // 1. Order into the blocked woodline pocket {x: 4.3223, y: 42.3223}: must stop cleanly at >= 0.75 stand-off.
  expect(applyCommand(state, { kind: 'order', player: 1, entityIds: [scout.id],
    target: { x: 4.3223, y: 42.3223 } }).ok).toBe(true);
  for (let t = 0; t < 160; t++) {
    const before = { ...scout.position };
    stepGame(state);
    peakStep = Math.max(peakStep, distance(before, scout.position));
    for (const tr of trees) minClearance = Math.min(minClearance, distance(scout.position, tr.position) - standOff);
  }
  expect(scout.order.kind).toBe('idle');
  expect(minClearance).toBeGreaterThanOrEqual(-1e-7);

  // 2. Graze straight across the protruding north cap of straggler (3.5, 48.5) within walkable row y = 47.90.
  scout.position = { x: 3.01, y: 47.9 };
  expect(applyCommand(state, { kind: 'order', player: 1, entityIds: [scout.id],
    target: { x: 3.99, y: 47.9 } }).ok).toBe(true);
  for (let t = 0; t < 80 && scout.order.kind !== 'idle'; t++) {
    const before = { ...scout.position };
    stepGame(state);
    peakStep = Math.max(peakStep, distance(before, scout.position));
    for (const tr of trees) minClearance = Math.min(minClearance, distance(scout.position, tr.position) - standOff);
  }
  expect(distance(scout.position, { x: 3.99, y: 47.9 })).toBeLessThan(0.05);
  expect(minClearance).toBeGreaterThanOrEqual(-1e-7);
  expect(peakStep).toBeLessThanOrEqual(budget + 1e-7);
});

it('direct-range approach skirts an intervening straggler tree and mid-tick tree depletion invalidates pile caches (#381)', () => {
  const state = createGame(SEED);
  state.entities = state.entities.filter(e => e.kind === 'town-center');
  state.terrain.fill(0);
  state.elevation.fill(0);
  const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
  tc.position = { x: 30, y: 60 };
  const vRules = state.rules.units.villager;
  // Straggler sits inside TC directRange (3.2) directly between garrisoning villager and TC center.
  const straggler = {
    id: state.nextId++, kind: 'resource', owner: 0, radius: 0.5, hp: 1, maxHp: 1,
    amount: 1, node: 'tree', resourceKind: 'wood', position: { x: 27.5, y: 60 },
    order: { kind: 'idle' }, activity: 'idle',
  } as Entity;
  const walker = {
    id: state.nextId++, kind: 'villager', owner: 1, hp: vRules.hp, maxHp: vRules.hp,
    radius: vRules.radius, position: { x: 26.7, y: 60.05 }, order: { kind: 'garrison', targetId: tc.id },
    activity: 'moving',
  } as Entity;
  state.entities.push(straggler, walker);
  updateVisibility(state);

  let minDist = Infinity;
  for (let t = 0; t < 120 && state.entities.includes(walker); t++) {
    stepGame(state);
    if (state.entities.includes(walker)) minDist = Math.min(minDist, distance(walker.position, straggler.position));
  }
  expect(state.entities.includes(walker)).toBe(false);
  expect(tc.garrison?.some(u => u.id === walker.id)).toBe(true);
  expect(minDist).toBeGreaterThanOrEqual(STAND_OFF - 1e-7);

  // Verify mid-tick solid pile invalidation drops depleted trees immediately on the same tick.
  expect(solidPilesFor(state).some(p => p.id === straggler.id)).toBe(true);
  expect(solidContext(state).piles.some(p => p.id === straggler.id)).toBe(true);
  straggler.amount = 0;
  invalidateSolidPiles(state);
  expect(solidPilesFor(state).some(p => p.id === straggler.id)).toBe(false);
  expect(solidContext(state).piles.some(p => p.id === straggler.id)).toBe(false);
});

it.each(['gold', 'stone', 'berries', 'tree'] as const)(
  'v21 prioritizes inner Ring 0 (~0.701t) for six co-gatherers on %s with >=0.39t spacing and real banking (#427)',
  kind => {
    const state = createGame(SEED);
    state.entities = state.entities.filter(e => e.kind === 'town-center');
    state.terrain.fill(0);
    state.elevation.fill(0);
    expect(state.solidResourceVersion).toBe(3);
    const rules = state.rules.units.villager;
    const venue = kind === 'berries' ? 'mill' : kind === 'tree' ? 'lumber-camp' : 'mining-camp';
    const bRules = state.rules.buildings[venue];
    const camp = {
      id: state.nextId++, kind: venue, owner: 1, hp: bRules.hp, maxHp: bRules.hp,
      radius: bRules.radius, position: { x: 28, y: 66 }, order: { kind: 'idle' }, activity: 'idle',
    } as Entity;
    const resourceKind = kind === 'berries' ? 'food' : kind === 'tree' ? 'wood' : kind;
    const node = {
      id: state.nextId++, kind: 'resource', owner: 0, hp: 1, maxHp: 1, radius: 0.5,
      amount: 10000, node: kind, resourceKind, position: { x: 34.5, y: 66.5 },
      order: { kind: 'idle' }, activity: 'idle',
    } as Entity;
    const workers = Array.from({ length: 6 }, (_, i): Entity => ({
      id: state.nextId++, kind: 'villager', owner: 1, hp: rules.hp, maxHp: rules.hp,
      radius: rules.radius, position: { x: 30.5, y: 65.25 + i * 0.5 },
      order: { kind: 'idle' }, activity: 'idle',
    } as Entity));
    state.entities.push(camp, node, ...workers);
    updateVisibility(state);
    expect(applyCommand(state, {
      kind: 'order', player: 1, entityIds: workers.map(w => w.id),
      target: { ...node.position }, targetId: node.id,
    }).ok).toBe(true);

    const budget = stepBudget(state, workers[0]!);
    const beforeBank = playerFor(state, 1)[resourceKind];
    let minWorkingDist = Infinity;
    let maxWorkingDist = 0;
    let minWorkingPair = Infinity;
    let minPileClearance = Infinity;
    let peakStep = 0;
    let workingSamples = 0;

    for (let t = 0; t < 1600; t++) {
      const prev = workers.map(w => ({ ...w.position }));
      stepGame(state);
      const working = workers.filter(w => w.activity === 'gathering');
      for (const [i, w] of workers.entries()) {
        peakStep = Math.max(peakStep, distance(prev[i]!, w.position));
        minPileClearance = Math.min(minPileClearance, distance(w.position, node.position));
        if (w.activity === 'gathering') {
          const d = distance(w.position, node.position);
          minWorkingDist = Math.min(minWorkingDist, d);
          maxWorkingDist = Math.max(maxWorkingDist, d);
          workingSamples++;
        }
        for (const other of w.activity === 'gathering' ? working : []) {
          if (w.id < other.id) minWorkingPair = Math.min(minWorkingPair, distance(w.position, other.position));
        }
      }
    }

    expect(workingSamples).toBeGreaterThan(200);
    expect(minWorkingDist).toBeGreaterThanOrEqual(STAND_OFF - 1e-7);
    expect(minWorkingDist).toBeLessThan(0.705);
    expect(maxWorkingDist).toBeLessThan(0.71);
    expect(minWorkingPair).toBeGreaterThanOrEqual(0.39);
    expect(minPileClearance).toBeGreaterThanOrEqual(STAND_OFF - 1e-7);
    expect(peakStep).toBeLessThanOrEqual(budget + 1e-7);
    expect(playerFor(state, 1)[resourceKind] - beforeBank).toBeGreaterThanOrEqual(60);
  },
);

it('v21 overflows cleanly to outer Ring 1 when Ring 0 is full or locally blocked, while v20 preserves Ring 1 selection (#427)', () => {
  // On a clustered bank where adjacent piles narrow the inner rim, Ring 0 fills
  // first (~0.701t) and excess workers overflow cleanly to outer Ring 1 (~1.000t).
  const scene = miningScene('gold', { cluster: true, workers: 6, workerAt: i => ({ x: 30.0, y: 65.0 + i * 0.5 }) });
  const { state, workers, piles: [pile] } = scene;
  const grid = buildNavGrid(state);

  // Under v20 (`solidResourceVersion: 2`), an approaching worker picks Ring 1 (~1.000t).
  state.solidResourceVersion = 2;
  const v20Slot = solidWorkSlot(state, grid, workers[0]!, pile, solidContext(state)).point!;
  expect(distance(v20Slot, pile.position)).toBeCloseTo(STAND_OFF + 0.3, 3);

  // Under v21 (`solidResourceVersion: 3`), free Ring 0 (~0.701t) wins until full,
  // then remaining co-gatherers overflow to Ring 1 (~1.000t) with >=0.40t spacing.
  state.solidResourceVersion = 3;
  const ctx = solidContext(state);
  const claimed: Point[] = [];
  for (let i = 0; i < workers.length; i++) {
    const w = workers[i]!;
    w.order = { kind: 'gather', targetId: pile.id };
    w.activity = 'moving';
    const slot = solidWorkSlot(state, grid, w, pile, ctx);
    expect(slot.standing).toBe(true);
    expect(slot.point).toBeDefined();
    w.pathGoal = { ...slot.point! };
    claimed.push(slot.point!);
  }
  const ring0 = claimed.filter(p => distance(p, pile.position) < 0.72);
  const ring1 = claimed.filter(p => distance(p, pile.position) > 0.95);
  expect(ring0.length).toBeGreaterThanOrEqual(3);
  expect(ring1.length).toBeGreaterThanOrEqual(1);
  for (let i = 0; i < claimed.length; i++) {
    for (let j = i + 1; j < claimed.length; j++) {
      expect(distance(claimed[i]!, claimed[j]!)).toBeGreaterThanOrEqual(CONTACT - 1e-7);
    }
  }

  // If Ring 0 is locally walled off by water on every inner tile while a Ring 1
  // slot remains standable, solidWorkSlot falls back cleanly to Ring 1.
  const blockedScene = miningScene('gold', { workers: 1, workerAt: () => ({ x: 31.5, y: 66.5 }) });
  const bState = blockedScene.state;
  const bPile = blockedScene.piles[0]!;
  // Surround the pile's immediate 3x3 ring except the outer west tile at x=32 (distance 1.0 reaches x=32.5).
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      if (dx === 0 && dy === 0) continue;
      bState.terrain[(66 + dy) * bState.width + (33 + dx)] = TERRAIN_WATER;
    }
  }
  // Unblock west tile (32, 66), but block inner Ring 0 on (32, 66) with a stationary ally at (32.8, 66.5)
  // while leaving Ring 1 at (32.5, 66.5) still reachable if offset — even simpler, place two allies
  // covering all Ring 0 points inside tile (32, 66) while leaving Ring 1 at (32.5, 66.5) clear:
  bState.terrain[66 * bState.width + 32] = 0;
  const ally1 = { ...blockedScene.workers[0]!, id: bState.nextId++, position: { x: 32.82, y: 66.22 }, activity: 'idle' } as Entity;
  const ally2 = { ...blockedScene.workers[0]!, id: bState.nextId++, position: { x: 32.82, y: 66.78 }, activity: 'idle' } as Entity;
  bState.entities.push(ally1, ally2);
  updateVisibility(bState);
  const fallbackSlot = solidWorkSlot(bState, buildNavGrid(bState), blockedScene.workers[0]!, bPile, solidContext(bState));
  expect(fallbackSlot.standing).toBe(true);
  expect(fallbackSlot.point).toBeDefined();
  expect(distance(fallbackSlot.point!, bPile.position)).toBeGreaterThan(0.95);
});

it('solidWorkSlot allocates deterministic non-overlapping slots across shared-origin returning cohorts (v20 & v21, #438)', () => {
  for (const solidVersion of [2, 3] as const) {
    const scene = miningScene('gold', { cluster: true, workers: 6, workerAt: i => ({ x: 29.0 + i * 0.25, y: 65.5 + (i % 3) * 0.5 }) });
    const { state, workers, piles: [pile], camp } = scene;
    state.solidResourceVersion = solidVersion;
    const grid = buildNavGrid(state);

    // Stage 5 returning co-workers sharing the exact same camp drop-off pathGoal
    // so both the early-exit path (<=3 shared) and cached-full path (>=4 shared) run.
    for (let i = 0; i < 5; i++) {
      const w = workers[i]!;
      w.order = { kind: 'gather', targetId: pile.id };
      w.activity = 'carrying';
      w.carrying = { kind: 'gold', node: 'gold', task: 'goldminer', amount: 10 };
      w.pathGoal = { ...camp.position };
    }
    const requester = workers[5]!;
    requester.order = { kind: 'gather', targetId: pile.id };
    requester.activity = 'moving';

    const ctx = solidContext(state);
    const slot5 = solidWorkSlot(state, grid, requester, pile, ctx);
    expect(slot5.standing).toBe(true);
    expect(slot5.point).toBeDefined();
    expect(solidWorkSlot(state, grid, requester, pile, ctx)).toEqual(slot5);

    // Repeat with 2 returning co-workers (exercises bounded early-exit shared-origin path).
    for (let i = 2; i < 5; i++) {
      workers[i]!.activity = 'idle';
      delete workers[i]!.carrying;
      delete workers[i]!.pathGoal;
    }
    const slot2 = solidWorkSlot(state, grid, requester, pile, ctx);
    expect(slot2.standing).toBe(true);
    expect(slot2.point).toBeDefined();
    expect(distance(slot2.point!, pile.position)).toBeGreaterThanOrEqual(STAND_OFF - 1e-7);
    expect(distance(slot2.point!, pile.position)).toBeLessThanOrEqual(STAND_OFF + 0.3 + 1e-7);

    // Verify solidContext reflects newly spawned & killed units immediately on the same tick.
    const countBefore = solidContext(state).units.length;
    const spawned = { ...requester, id: state.nextId++, position: { x: 26.5, y: 66.5 } };
    state.entities.push(spawned);
    expect(solidContext(state).units.length).toBe(countBefore + 1);
    spawned.dead = true;
    state.tick++;
    expect(solidContext(state).units.length).toBe(countBefore);
  }
});

it('v21 bounded early-exit localApproachCosts keeps Ring-1 stepping-stone paths to occluded Ring-0 slots identical to full Dijkstra (#438)', () => {
  // Reproduces the shoreline/blocked-tile geometry where an untested Ring-1 goal `g1`
  // satisfies `d(from, g1) <= bestEff < d(from, g1) + 0.45` and bridges `from -> g1 -> g0`
  // around a water blocker to an occluded Ring-0 goal `g0`.
  const scene = miningScene('gold', { workers: 1, workerAt: () => ({ x: 38.1, y: 30.1 }) });
  const { state, workers: [worker], piles: [pile] } = scene;
  state.solidResourceVersion = 3;
  state.entities = [pile, worker];
  pile.position = { x: 40.5, y: 30.5 };
  // Place a blocking water tile directly between the worker and the near Ring-0 arc.
  state.terrain[30 * state.width + 39] = TERRAIN_WATER;
  visibilityFor(state, 1).visible.fill(1);
  visibilityFor(state, 1).explored.fill(1);
  const grid = buildNavGrid(state);
  const ctx = solidContext(state);

  // Reference full all-goals visibility-graph slot picker (no early-exit pruning).
  const fullSlotRef = (from: Point): Point | undefined => {
    const reach = pile.radius + worker.radius;
    const cands: Point[] = [];
    let ring0Count = 0;
    for (let ring = 0; ring < 2; ring++) {
      const r = ring === 0 ? reach + 1e-3 : reach + 0.3;
      for (let k = 0; k < 64; k++) {
        const a = k * (Math.PI * 2 / 64);
        const x = pile.position.x + Math.cos(a) * r, y = pile.position.y + Math.sin(a) * r;
        const cx = Math.floor(x), cy = Math.floor(y);
        if (cx < 0 || cy < 0 || cx >= grid.width || cy >= grid.height || (grid.blocked[cy * grid.width + cx] === 1 && !(grid.solidOnly instanceof Uint8Array ? grid.solidOnly[cy * grid.width + cx] === 1 : grid.solidOnly?.has(cy * grid.width + cx)))) continue;
        let free = grid.blocked[cy * grid.width + cx] === 0;
        if (!free) {
          outer: for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
            const nx = cx + dx, ny = cy + dy;
            if (nx < 0 || ny < 0 || nx >= grid.width || ny >= grid.height || grid.blocked[ny * grid.width + nx] !== 0) continue;
            if (solidSegmentClear(grid, { x, y }, { x: nx + 0.5, y: ny + 0.5 }, worker.radius, ctx.piles)
              && solidSegmentClear(grid, { x: nx + 0.5, y: ny + 0.5 }, { x, y }, worker.radius, ctx.piles)) { free = true; break outer; }
          }
        }
        if (free) cands.push({ x, y });
      }
      if (ring === 0) ring0Count = cands.length;
    }
    const pts: Point[] = [from, ...cands];
    const ringR = (pile.radius + worker.radius) / Math.cos(Math.PI / 16) + 1e-3;
    for (let k = 0; k < 16; k++) {
      const a = k * (Math.PI * 2 / 16);
      const px = pile.position.x + Math.cos(a) * ringR, py = pile.position.y + Math.sin(a) * ringR;
      const cx = Math.floor(px), cy = Math.floor(py);
      if (cx >= 0 && cy >= 0 && cx < grid.width && cy < grid.height
        && (grid.blocked[cy * grid.width + cx] === 0 || (grid.solidOnly instanceof Uint8Array ? grid.solidOnly[cy * grid.width + cx] === 1 : grid.solidOnly?.has(cy * grid.width + cx)))) {
        pts.push({ x: px, y: py });
      }
    }
    const n = pts.length, dist = new Array<number>(n).fill(Infinity), vis = new Uint8Array(n);
    dist[0] = 0;
    for (let iter = 0; iter < n; iter++) {
      let u = -1, ud = Infinity;
      for (let i = 0; i < n; i++) if (!vis[i] && dist[i]! < ud) { u = i; ud = dist[i]!; }
      if (u < 0 || !Number.isFinite(ud)) break;
      vis[u] = 1;
      for (let v = 1; v < n; v++) {
        if (vis[v]) continue;
        const c = ud + distance(pts[u]!, pts[v]!);
        if (c < dist[v]! - 1e-9 && solidSegmentClear(grid, pts[u]!, pts[v]!, worker.radius, ctx.piles)) dist[v] = c;
      }
    }
    const useLocal = cands.some((_, i) => Number.isFinite(dist[i + 1]));
    let best: Point | undefined, bestK = Infinity;
    for (let i = 0; i < cands.length; i++) {
      const base = useLocal ? dist[i + 1]! : distance(cands[i]!, from);
      const k = i >= ring0Count ? base + 0.45 : base;
      if (k < bestK - 1e-9) { best = cands[i]; bestK = k; }
    }
    return best;
  };

  let occludedRing0Picks = 0;
  for (let i = 0; i < 24; i++) {
    const angle = i * (Math.PI * 2 / 24);
    worker.position = { x: 40.5 + Math.cos(angle) * 2.4, y: 30.5 + Math.sin(angle) * 2.4 };
    delete worker.pathGoal;
    const slot = solidWorkSlot(state, grid, worker, pile, ctx);
    const expected = fullSlotRef(worker.position);
    expect(slot.standing).toBe(true);
    expect(slot.point).toEqual(expected);
    if (slot.point && distance(slot.point, pile.position) < 0.72
      && !solidSegmentClear(grid, worker.position, slot.point, worker.radius, ctx.piles)) {
      occludedRing0Picks++;
    }
  }
  expect(occludedRing0Picks).toBeGreaterThan(0);
});

it('solidWorkSlot never crashes or uses stale PileIndex when dense woodlines (>32 nearby piles) shrink mid-tick (#460)', () => {
  const state = createGame(SEED);
  state.entities = state.entities.filter(e => e.kind === 'town-center');
  state.terrain.fill(0);
  state.elevation.fill(0);
  const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
  tc.position = { x: 20, y: 20 };
  const vRules = state.rules.units.villager;

  // Build a dense Black-Forest-style woodline with >32 trees inside solidWorkSlot's
  // scope (reach + 2.5 = 3.2 tiles) around the target tree at (40.5, 40.5),
  // leaving the west side open so the target tree has standable slots.
  const targetTree: Entity = {
    id: state.nextId++, kind: 'resource', owner: 0, hp: 1, maxHp: 1, radius: 0.5,
    amount: 100, node: 'tree', resourceKind: 'wood', position: { x: 40.5, y: 40.5 },
    order: { kind: 'idle' }, activity: 'idle',
  };
  const denseTrees: Entity[] = [targetTree];
  // Pack >38 surrounding trees within 3.2 tiles on the east/north/south half-disc
  // (0.55t spacing guarantees >35 visible piles inside planningPilesScratch even after depletions).
  for (let dy = -5; dy <= 5; dy++) {
    for (let dx = 0; dx <= 6; dx++) {
      if (dx === 0 && dy === 0) continue;
      const x = 40.5 + dx * 0.55;
      const y = 40.5 + dy * 0.55;
      if (Math.hypot(x - 40.5, y - 40.5) <= 3.15) {
        denseTrees.push({
          id: state.nextId++, kind: 'resource', owner: 0, hp: 1, maxHp: 1, radius: 0.5,
          amount: 100, node: 'tree', resourceKind: 'wood', position: { x, y },
          order: { kind: 'idle' }, activity: 'idle',
        });
      }
    }
  }
  expect(denseTrees.length).toBeGreaterThan(35);

  // Worker 1 is already harvesting a nearly-depleted tree at the rim and will fell it mid-tick;
  // Worker 2 approaches targetTree in the same tick right after the tree depletes.
  const dyingTree = denseTrees[denseTrees.length - 1]!;
  dyingTree.amount = 1;
  const chopper: Entity = {
    id: state.nextId++, kind: 'villager', owner: 1, hp: vRules.hp, maxHp: vRules.hp,
    radius: vRules.radius, position: { x: dyingTree.position.x + 0.71, y: dyingTree.position.y },
    order: { kind: 'gather', targetId: dyingTree.id }, activity: 'gathering', gatherProgress: 0.99,
  };
  const approacher: Entity = {
    id: state.nextId++, kind: 'villager', owner: 1, hp: vRules.hp, maxHp: vRules.hp,
    radius: vRules.radius, position: { x: 38.0, y: 40.5 },
    order: { kind: 'gather', targetId: targetTree.id }, activity: 'moving',
  };
  state.entities.push(...denseTrees, chopper, approacher);
  updateVisibility(state);

  // 1. Direct solidWorkSlot call populates planningPilesScratch with >32 piles and indexes it.
  const grid1 = buildNavGrid(state, undefined, 1);
  const slotBefore = solidWorkSlot(state, grid1, approacher, targetTree, solidContext(state));
  expect(slotBefore.standing).toBe(true);
  expect(slotBefore.point).toBeDefined();

  // 2. Deplete one tree mid-tick (shrinking planningPilesScratch while staying >32):
  //    previously crashed with TypeError: Cannot read properties of undefined (reading 'x')
  //    at resource-edge.ts:463 / nav.ts:210.
  dyingTree.amount = 0;
  invalidateSolidPiles(state);
  delete approacher.pathGoal;
  const grid2 = buildNavGrid(state, undefined, 1);
  const slotAfterDepletion = solidWorkSlot(state, grid2, approacher, targetTree, solidContext(state));
  expect(slotAfterDepletion.standing).toBe(true);
  expect(slotAfterDepletion.point).toBeDefined();

  // 3. Full stepGame mid-tick depletion: another dense tree depletes while approacher runs updateGatherer.
  const dyingTree2 = denseTrees[denseTrees.length - 2]!;
  dyingTree2.amount = 1;
  chopper.position = { x: dyingTree2.position.x + 0.71, y: dyingTree2.position.y };
  chopper.order = { kind: 'gather', targetId: dyingTree2.id };
  chopper.activity = 'gathering';
  chopper.gatherProgress = 0.99;
  delete approacher.pathGoal;
  approacher.position = { x: 38.0, y: 40.5 };
  approacher.order = { kind: 'gather', targetId: targetTree.id };
  approacher.activity = 'moving';
  expect(() => {
    for (let t = 0; t < 15; t++) stepGame(state);
  }).not.toThrow();
  expect(dyingTree2.amount).toBe(0);

  // 4. Relocating to a second >32-tree cluster at a different coordinate must not reuse stale coordinates.
  const farTarget: Entity = {
    id: state.nextId++, kind: 'resource', owner: 0, hp: 1, maxHp: 1, radius: 0.5,
    amount: 100, node: 'tree', resourceKind: 'wood', position: { x: 75.5, y: 75.5 },
    order: { kind: 'idle' }, activity: 'idle',
  };
  const farCluster: Entity[] = [farTarget];
  for (let dy = -5; dy <= 5; dy++) {
    for (let dx = 0; dx <= 6; dx++) {
      if (dx === 0 && dy === 0) continue;
      const x = 75.5 + dx * 0.55;
      const y = 75.5 + dy * 0.55;
      if (Math.hypot(x - 75.5, y - 75.5) <= 3.15) {
        farCluster.push({
          id: state.nextId++, kind: 'resource', owner: 0, hp: 1, maxHp: 1, radius: 0.5,
          amount: 100, node: 'tree', resourceKind: 'wood', position: { x, y },
          order: { kind: 'idle' }, activity: 'idle',
        });
      }
    }
  }
  const farWorker: Entity = {
    id: state.nextId++, kind: 'villager', owner: 1, hp: vRules.hp, maxHp: vRules.hp,
    radius: vRules.radius, position: { x: 73.0, y: 75.5 },
    order: { kind: 'gather', targetId: farTarget.id }, activity: 'moving',
  };
  state.entities.push(...farCluster, farWorker);
  updateVisibility(state);
  const farGrid = buildNavGrid(state, undefined, 1);
  const farSlot = solidWorkSlot(state, farGrid, farWorker, farTarget, solidContext(state));
  expect(farSlot.standing).toBe(true);
  expect(farSlot.point).toBeDefined();
  // Chosen slot must stand clear of every pile in the far cluster (proving fresh spatial index).
  expect(violatesSolidPile(solidPilesFor(state), farSlot.point!.x, farSlot.point!.y, farWorker.radius)).toBe(false);
});

it('indexForPiles and someSolidPileInBox safely rebuild on in-place array shrink, growth, and content swap (#460)', () => {
  const makePiles = (count: number, offsetX: number, baseId: number): SolidPile[] =>
    Array.from({ length: count }, (_, i) => ({
      id: baseId + i,
      x: offsetX + (i % 7) * 0.8,
      y: 20 + Math.floor(i / 7) * 0.8,
      radius: 0.5,
    }));

  // Grow from <=32 (no spatial grid head) to >32 (spatial grid required).
  const mutable: SolidPile[] = makePiles(10, 10, 1000);
  expect(indexForPiles(mutable).head).toBeUndefined();
  mutable.push(...makePiles(30, 15, 2000));
  expect(mutable.length).toBe(40);
  let visited = 0;
  someSolidPileInBox(mutable, 9, 19, 25, 26, 0, pile => {
    expect(pile).toBeDefined();
    expect(typeof pile.x).toBe('number');
    visited++;
    return false;
  });
  expect(visited).toBe(40);

  // Shrink in place from 40 to 34 (still >32): must never dereference indices 34..39.
  mutable.length = 34;
  visited = 0;
  someSolidPileInBox(mutable, 9, 19, 25, 26, 0, pile => {
    expect(pile).toBeDefined();
    expect(typeof pile.x).toBe('number');
    visited++;
    return false;
  });
  expect(visited).toBe(34);

  // Swap contents in place at identical length (34) to a completely new region.
  const relocated = makePiles(34, 80, 5000);
  mutable.length = 0;
  mutable.push(...relocated);
  expect(violatesSolidPile(mutable, 80.1, 20.1, 0.2)).toBe(true);
  expect(violatesSolidPile(mutable, 10.1, 20.1, 0.2)).toBe(false);

  // Explicit invalidatePileIndex drops both WeakMap and MRU entries cleanly.
  invalidatePileIndex(mutable);
  expect(indexForPiles(mutable).byId.has(5000)).toBe(true);
});
