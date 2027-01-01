import { describe, expect, it } from 'vitest';
import { FALLBACK_RULES, TICK_SECONDS } from './data';
import { applyCommand, createGame, holdOf, rateOn, stepGame } from './game';
import { checksumState } from './checksum';
import { synchronizationHash } from '../shared/checksum';
import { buildNavGrid, distance, isBlocked, tileOf } from './nav';
import { unitRulesForEntity } from './rules';
import { updateVisibility } from './visibility';
import { chooseAnimation, createEntityView, updateEntityView } from '../view/sprites';
import { fakeAssets } from '../view/test-helpers/sprite-assets';
import type { GameState, Entity } from './types';
import { playerFor } from './army-teams';

describe('farm motion', () => {
  function fixture() {
    const state = createGame(9, FALLBACK_RULES);
    const villager = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;

    // Create a farm near the villager
    const farm: Entity = {
      id: state.nextId++,
      kind: 'farm',
      owner: 1,
      position: { x: tc.position.x + 5, y: tc.position.y },
      hp: state.rules.buildings.farm.hp,
      maxHp: state.rules.buildings.farm.hp,
      radius: state.rules.buildings.farm.radius,
      resourceKind: 'food',
      amount: 100,
      activity: 'idle',
      order: { kind: 'idle' },
    };
    state.entities.push(farm);

    // Start villager at the town center
    villager.position = { x: tc.position.x, y: tc.position.y };

    return { state, villager, farm, tc };
  }

  it('walks across the field during harvesting, not staying stationary', () => {
    const { state, villager, farm, tc } = fixture();

    // Order villager to gather from the farm
    expect(applyCommand(state, {
      kind: 'order',
      player: 1,
      entityIds: [villager.id],
      target: farm.position,
      targetId: farm.id,
    }).ok).toBe(true);

    // Record initial position
    const startPos = { ...villager.position };

    // Run for enough time to walk to the farm and start gathering
    // ~60 ticks for walk to farm (5 tiles away at speed ~0.08), then enter gathering
    for (let i = 0; i < 100; i++) {
      stepGame(state);
    }

    // Villager should have moved to or very close to the farm
    expect(villager.activity).toBe('gathering');
    expect(villager.position.x).toBeGreaterThan(startPos.x);
    expect(villager.position.y).toBeCloseTo(startPos.y, 0);

    const positionsDuringGathering: { x: number; y: number }[] = [];

    // Record positions during gathering for the next 300 ticks (harvest cycle)
    for (let i = 0; i < 300; i++) {
      stepGame(state);
      if (villager.activity === 'gathering') {
        positionsDuringGathering.push({ ...villager.position });
      }
    }

    // Calculate the spread of positions
    const minX = Math.min(...positionsDuringGathering.map(p => p.x));
    const maxX = Math.max(...positionsDuringGathering.map(p => p.x));
    const minY = Math.min(...positionsDuringGathering.map(p => p.y));
    const maxY = Math.max(...positionsDuringGathering.map(p => p.y));

    const spreadX = maxX - minX;
    const spreadY = maxY - minY;

    // Villager should walk around the farm, covering at least 0.5 tiles of movement
    // This ensures they're not just standing still in one spot
    expect(spreadX + spreadY).toBeGreaterThan(0.5);
  });

  it('alternates between walk and work states during the harvest cycle', () => {
    const { state, villager, farm } = fixture();

    // Order villager to gather from the farm
    applyCommand(state, {
      kind: 'order',
      player: 1,
      entityIds: [villager.id],
      target: farm.position,
      targetId: farm.id,
    });

    // Run to reach the farm and start gathering
    for (let i = 0; i < 100; i++) {
      stepGame(state);
    }

    // Track activity changes during a full carry cycle
    const activities: string[] = [];
    let lastActivity = '';

    for (let i = 0; i < 500; i++) {
      stepGame(state);
      if (villager.activity !== lastActivity) {
        activities.push(villager.activity);
        lastActivity = villager.activity;
      }
    }

    // Should see alternation between gathering and carrying, not just static gathering
    // With movement during the cycle, we expect at least: moving -> gathering -> carrying
    expect(activities.length).toBeGreaterThan(2);
    expect(activities).toContain('gathering');
    expect(activities).toContain('carrying');
  });
});

// Keep the original regression above; these checks distinguish harvesting
// travel from both the initial approach and the full-load trip to the TC.
describe('authoritative in-field walk/work contract (#350)', () => {
  function field(speed = FALLBACK_RULES.units.villager.speed) {
    const rules = structuredClone(FALLBACK_RULES);
    rules.units.villager.speed = speed;
    const state = createGame(350, rules);
    const worker = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
    const home = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    state.entities = state.entities.filter(e => e.kind === 'town-center' || e.id === worker.id);
    state.terrain = state.terrain.map(() => 0);
    state.elevation.fill(0);
    const { hp, radius } = rules.buildings.farm;
    const farm: Entity = {
      id: state.nextId++, kind: 'farm', owner: 1,
      position: { x: home.position.x + 7.5, y: home.position.y + 0.5 },
      hp, maxHp: hp, radius, amount: 100, resourceKind: 'food',
      activity: 'idle', order: { kind: 'idle' },
    };
    state.entities.push(farm);
    worker.position = { x: farm.position.x - 3, y: farm.position.y };
    updateVisibility(state);
    expect(applyCommand(state, { kind: 'order', player: 1, entityIds: [worker.id],
      target: farm.position, targetId: farm.id })).toEqual({ ok: true });
    for (let i = 0; i < 300 && worker.activity !== 'gathering'; i++) stepGame(state);
    expect(worker.activity).toBe('gathering');
    expect(distance(worker.position, farm.position)).toBeGreaterThan(farm.radius);
    return { state, worker, farm };
  }

  it.each([0.4, 0.8, 1.4])('walks at resolved speed %s, faces travel, and resumes work before a full load', speed => {
    const { state, worker, farm } = field(speed);
    const grid = buildNavGrid(state, undefined, 1);
    const assets = fakeAssets();
    const view = createEntityView(assets, worker);
    updateEntityView(view, assets, state, worker, state.tick * TICK_SECONDS);
    const stock = playerFor(state, 1).food;
    const capacity = holdOf(state, worker, farm);
    let walked = 0, fullSteps = 0, resumed = false, stationary = 0;
    const transitions = [worker.activity];
    const initial = { ...worker.position };
    for (let i = 0; i < 600 && (worker.carrying?.amount ?? 0) < capacity; i++) {
      const before = { ...worker.position };
      const harvested = 100 - farm.amount!;
      const progress = worker.gatherProgress ?? 0;
      const expectedRate = rateOn(state, worker, farm) * TICK_SECONDS;
      const step = unitRulesForEntity(state, worker).speed * TICK_SECONDS;
      stepGame(state);
      updateEntityView(view, assets, state, worker, state.tick * TICK_SECONDS);
      const travelled = distance(before, worker.position);
      expect(travelled).toBeLessThanOrEqual(step + 1e-9);
      expect(playerFor(state, 1).food).toBe(stock);
      expect(worker.order).toEqual({ kind: 'gather', targetId: farm.id });
      expect(worker.fishingPosition).toBeUndefined();
      expect(100 - farm.amount!).toBe(worker.carrying?.amount ?? 0);
      // Conservation and the existing effective rate include in-field travel,
      // not approach or banking. No compensatory food is minted on arrival.
      expect(100 - farm.amount! - harvested + (worker.gatherProgress ?? 0) - progress)
        .toBeCloseTo(expectedRate, 10);
      const tile = tileOf(worker.position);
      expect(isBlocked(grid, tile.x, tile.y)).toBe(false);
      expect(distance(worker.position, farm.position)).toBeLessThanOrEqual(
        distance(initial, farm.position) + 1e-9);
      if (worker.activity !== transitions.at(-1)) transitions.push(worker.activity);
      if (travelled > 1e-9) {
        walked += travelled;
        expect(worker.activity).toBe('moving');
        expect(chooseAnimation(state, worker)).toEqual({ key: 'villager-farmer', name: 'walk' });
        expect(view.facing).toBeCloseTo(Math.atan2(worker.position.y - before.y, worker.position.x - before.x), 10);
        if (Math.abs(travelled - step) < 1e-9) fullSteps++;
      } else {
        expect(worker.activity).toBe('gathering');
        expect(chooseAnimation(state, worker)).toEqual({ key: 'villager-farmer', name: 'work' });
        stationary++;
        if (walked > 0 && (worker.carrying?.amount ?? 0) < capacity) resumed = true;
      }
    }
    expect(walked).toBeGreaterThan(0.5);
    expect(fullSteps).toBeGreaterThan(5);
    expect(stationary).toBeGreaterThan(60); // work is not a one-frame interlude
    expect(resumed).toBe(true);
    expect(transitions.slice(0, 3)).toEqual(['gathering', 'moving', 'gathering']);
    expect(worker.carrying?.amount).toBe(capacity);
    for (let i = 0; i < 1000 && playerFor(state, 1).food === stock; i++) stepGame(state);
    expect(playerFor(state, 1).food - stock).toBe(capacity);
    expect(100 - farm.amount!).toBe(capacity);
    expect(worker.carrying).toBeUndefined();
  });

  it.each(['water', 'wall'] as const)('never enters %s while repositioning and keeps harvesting when blocked', obstacle => {
    const { state, worker, farm } = field();
    // Put the worker on the west edge of a one-tile-wide working strip.
    worker.position = { x: Math.floor(farm.position.x) - 0.1, y: farm.position.y };
    const boundary = Math.floor(farm.position.x);
    if (obstacle === 'water') {
      // New terrain array, rather than mutating an already cached layer.
      state.terrain = state.terrain.map((value, i) => i % state.width >= boundary ? 1 : value);
    } else {
      const { hp, radius } = state.rules.buildings['stone-wall'];
      for (let y = Math.floor(farm.position.y) - 3; y <= Math.floor(farm.position.y) + 3; y++) {
        state.entities.push({ id: state.nextId++, kind: 'stone-wall', owner: 2,
          position: { x: boundary + 0.5, y: y + 0.5 }, hp, maxHp: hp, radius,
          activity: 'idle', order: { kind: 'idle' } });
      }
    }
    const grid = buildNavGrid(state, undefined, 1);
    expect(isBlocked(grid, Math.floor(worker.position.x), Math.floor(worker.position.y))).toBe(false);
    let blockedWork = 0;
    for (let i = 0; i < 280; i++) {
      const before = { ...worker.position };
      stepGame(state);
      const tile = tileOf(worker.position);
      expect(isBlocked(grid, tile.x, tile.y)).toBe(false);
      expect(worker.position.x).toBeLessThan(boundary);
      if (distance(before, worker.position) < 1e-9 && (worker.carrying?.amount ?? 0) >= 2) {
        expect(worker.activity).toBe('gathering');
        blockedWork++;
      }
    }
    expect(blockedWork).toBeGreaterThan(0);
    expect(worker.carrying?.amount).toBeGreaterThanOrEqual(7);
  });

  it('round-trips JSON during walking and working without hidden motion state', () => {
    const { state, worker } = field();
    for (let i = 0; i < 300 && worker.activity !== 'moving'; i++) stepGame(state);
    expect(worker.activity).toBe('moving');
    const sameRun = structuredClone(state);
    let replay = JSON.parse(JSON.stringify(state)) as GameState;
    let resumed = false;
    for (let i = 0; i < 500; i++) {
      stepGame(state); stepGame(replay); stepGame(sameRun);
      expect(checksumState(sameRun)).toBe(checksumState(state));
      // JSON drops undefined navigation properties. The shared transport hash
      // handles later reinsertion order; legacy replay hashes intentionally do not.
      expect(synchronizationHash(replay)).toBe(synchronizationHash(state));
      if (!resumed && worker.activity === 'gathering') {
        replay = JSON.parse(JSON.stringify(state)) as GameState;
        resumed = true;
      }
    }
    expect(resumed).toBe(true);
    expect(JSON.parse(JSON.stringify(replay))).toEqual(JSON.parse(JSON.stringify(state)));
  });

  it('uses each farmer’s progress, not the global tick or a shared random stream', () => {
    const { state, worker, farm } = field();
    const later = JSON.parse(JSON.stringify(state)) as GameState;
    later.tick += 137;
    const twin = later.entities.find(e => e.id === worker.id)!;
    const random = state.seed;
    for (let i = 0; i < 300; i++) {
      stepGame(state); stepGame(later);
      expect(twin.position).toEqual(worker.position);
      expect(twin.activity).toBe(worker.activity);
      expect(twin.carrying).toEqual(worker.carrying);
    }
    expect(state.seed).toBe(random);
    expect(farm.owner).toBe(1);
  });

  it('different farmers choose different paths and stop immediately on a new order', () => {
    const { state, worker, farm } = field();
    const other = JSON.parse(JSON.stringify(state)) as GameState;
    const twin = other.entities.find(e => e.id === worker.id)!;
    twin.id = other.nextId++;
    let diverged = false;
    for (let i = 0; i < 180; i++) {
      stepGame(state); stepGame(other);
      if (distance(twin.position, worker.position) > 0.1) diverged = true;
      expect(twin.carrying?.amount).toBe(worker.carrying?.amount);
    }
    expect(diverged).toBe(true);
    for (let i = 0; i < 150 && worker.activity !== 'moving'; i++) stepGame(state);
    expect(worker.activity).toBe('moving');
    expect(applyCommand(state, { kind: 'stop', player: 1, entityIds: [worker.id] }).ok).toBe(true);
    const position = { ...worker.position }, amount = farm.amount;
    for (let i = 0; i < 100; i++) stepGame(state);
    expect(worker.position).toEqual(position);
    expect(farm.amount).toBe(amount);
    expect(worker.order.kind).toBe('idle');
    expect(worker.fishingPosition).toBeUndefined();
  });
});
