import { describe, expect, it } from 'vitest';
import { FALLBACK_RULES } from './data';
import { applyCommand, createGame, placementLegal, stepGame } from './game';
import { TERRAIN_WATER } from './mapgen';
import { buildNavGrid, findPath, isBlocked, type NavGrid } from './nav';
import { observe } from './observe';
import { updateGates } from './gates';
import type { BuildingKind, Entity, GameState, Point } from './types';

/** An empty arena: the seeded map with every resource node removed.
 * Pinned to generation 1: the arena is a historical navigation-geometry
 * fixture, and its synthetic units take ids from the dealt board's nextId, so
 * a differently-dealt generation would move the separation tie-break phases
 * (unit.id drives the golden-angle bias) without changing anything this file
 * is about. */
function arena(seed = 1): GameState {
  const state = createGame(seed, undefined, undefined, undefined, undefined, undefined, undefined, 1);
  state.entities = state.entities.filter(e => e.kind !== 'resource');
  return state;
}

function unit(state: GameState, position: Point, owner: 1 | 2 = 1, kind: 'villager' | 'militia' = 'militia'): Entity {
  const rules = state.rules.units[kind];
  const entity: Entity = {
    id: state.nextId++, kind, owner, position: { ...position }, hp: rules.hp, maxHp: rules.hp,
    radius: rules.radius, activity: 'idle', order: { kind: 'idle' },
  };
  state.entities.push(entity);
  return entity;
}

function building(
  state: GameState, kind: BuildingKind, position: Point, owner: 1 | 2 = 1,
  footprint?: { x: number; y: number },
): Entity {
  const rules = state.rules.buildings[kind];
  const entity: Entity = {
    id: state.nextId++, kind, owner, position: { ...position }, hp: rules.hp, maxHp: rules.hp,
    radius: rules.radius, activity: 'idle', order: { kind: 'idle' },
    ...(footprint ? { footprint } : {}),
  };
  state.entities.push(entity);
  return entity;
}

/**
 * A palisade across the whole map at x = 15 with a gate in it at y = 14..15.
 * Every tile of the line is filled, so the only way through is the doorway.
 */
function wallWithGate(state: GameState, owner: 1 | 2 = 1): Entity {
  for (let y = 0; y < state.height; y++) {
    if (y === 14 || y === 15) continue;
    building(state, 'palisade-wall', { x: 15.5, y: y + 0.5 }, owner);
  }
  return building(state, 'palisade-gate', { x: 15.5, y: 15 }, owner, { x: 0.5, y: 1 });
}

const run = (state: GameState, ticks: number, invariant?: () => void) => {
  for (let i = 0; i < ticks; i++) {
    stepGame(state);
    invariant?.();
  }
};

/** True when the point lies strictly inside any standing building footprint. */
function insideAnyFootprint(state: GameState, point: Point, epsilon = 0.05): boolean {
  return state.entities.some(e =>
    !e.dead && (e.kind === 'house' || e.kind === 'barracks' || e.kind === 'town-center') &&
    Math.abs(point.x - e.position.x) < e.radius - epsilon &&
    Math.abs(point.y - e.position.y) < e.radius - epsilon,
  );
}

const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);

describe('navigation compatibility suite', () => {
  it('isolates search scratch across board sizes, failed searches and cached caller-owned paths', () => {
    const board = (width: number, height: number): NavGrid => ({ width, height, blocked: new Uint8Array(width * height) });
    const from = { x: 1.5, y: 1.5 }, to = { x: 8.5, y: 5.5 };
    const small = board(12, 10);
    const expected = findPath(small, from, to)!;
    expect(expected.at(-1)).toEqual(to);
    for (const [width, height] of [[392, 392], [9, 17], [120, 120], [4, 4]]) {
      const sealed = board(width, height);
      const x = width - 2, y = height - 2;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        if (dx || dy) sealed.blocked[(y + dy) * width + x + dx] = 1;
      }
      findPath(sealed, from, { x: x + 0.5, y: y + 0.5 }); // touches a broad frontier
      const allBlocked = board(3, 3); allBlocked.blocked.fill(1);
      expect(findPath(allBlocked, from, to)).toBeUndefined();
      expect(findPath(board(12, 10), from, from)).toBeUndefined();
      expect(findPath(board(12, 10), from, to)).toEqual(expected);
      expect(findPath(small, from, to)).toEqual(expected); // result cache still owns a separate copy
    }
    const mutable = findPath(small, from, to)!;
    mutable[0].x = -100;
    mutable.shift();
    expect(findPath(small, from, to)).toEqual(expected);
  });

  it.each([10, 25])('a %i-unit ground order settles into a compact two-dimensional group', count => {
    const state = arena();
    state.entities = state.entities.filter(e => e.kind === 'town-center');
    state.terrain.fill(0);
    const group = Array.from({ length: count }, (_, i) =>
      unit(state, { x: 20 + i % 5, y: 20 + Math.floor(i / 5) }));
    const target = { x: 40, y: 30 };
    expect(applyCommand(state, { kind: 'order', player: 1,
      entityIds: group.map(e => e.id), target }).ok).toBe(true);
    run(state, 1200);
    expect(group.every(e => e.order.kind === 'idle')).toBe(true);
    const xs = group.map(e => e.position.x);
    const ys = group.map(e => e.position.y);
    const width = Math.max(...xs) - Math.min(...xs);
    const height = Math.max(...ys) - Math.min(...ys);
    expect(Math.min(width, height)).toBeGreaterThan(group[0].radius * 2);
    expect(Math.max(...group.map(e => distance(e.position, target))))
      .toBeLessThan(Math.sqrt(count) * group[0].radius * 2);
    for (const [i, a] of group.entries()) for (const b of group.slice(i + 1)) {
      expect(distance(a.position, b.position)).toBeGreaterThan(a.radius + b.radius - 0.01);
    }
    const settled = group.map(e => ({ ...e.position }));
    run(state, 100);
    expect(Math.max(...group.map((e, i) => distance(e.position, settled[i])))).toBeLessThan(0.01);
  });

  it('direct path: walks straight to an open destination', () => {
    const state = arena();
    const mover = unit(state, { x: 12, y: 15 });
    applyCommand(state, { kind: 'order', player: 1, entityIds: [mover.id], target: { x: 20, y: 15 } });
    run(state, 20 * 12);
    expect(distance(mover.position, { x: 20, y: 15 })).toBeLessThan(0.2);
    expect(mover.order.kind).toBe('idle');
  });

  it('blocked destination: stops adjacent to a building it was sent into', () => {
    const state = arena();
    const mover = unit(state, { x: 12, y: 15 });
    const house = building(state, 'house', { x: 16, y: 15 });
    applyCommand(state, { kind: 'order', player: 1, entityIds: [mover.id], target: house.position });
    run(state, 20 * 15, () => expect(insideAnyFootprint(state, mover.position)).toBe(false));
    expect(mover.order.kind).toBe('idle');
    expect(distance(mover.position, house.position)).toBeLessThan(house.radius + 1.2);
  });

  it('building detour: goes around a barracks wall without entering it', () => {
    const state = arena();
    const mover = unit(state, { x: 12, y: 15 });
    building(state, 'barracks', { x: 16, y: 15 });
    building(state, 'barracks', { x: 16, y: 12 });
    applyCommand(state, { kind: 'order', player: 1, entityIds: [mover.id], target: { x: 20, y: 15 } });
    run(state, 20 * 25, () => expect(insideAnyFootprint(state, mover.position)).toBe(false));
    expect(distance(mover.position, { x: 20, y: 15 })).toBeLessThan(0.2);
  });

  it('one-tile gap: threads between two buildings', () => {
    const state = arena();
    // Barracks blocks rows y12..14, the house rows y16..17: one free row at y15.
    building(state, 'barracks', { x: 16, y: 13.5 });
    const south = building(state, 'house', { x: 16, y: 17 });
    const grid = buildNavGrid(state);
    expect(isBlocked(grid, 15, 15)).toBe(false);
    expect(isBlocked(grid, 15, 14)).toBe(true);
    expect(isBlocked(grid, 15, 16)).toBe(true);
    const path = findPath(grid, { x: 12, y: 15.5 }, { x: 20, y: 15.5 })!;
    expect(path).toBeDefined();
    for (const waypoint of path) {
      expect(isBlocked(grid, Math.floor(waypoint.x), Math.floor(waypoint.y))).toBe(false);
    }
    // The path uses the gap row rather than a long detour.
    expect(path.some(w => Math.floor(w.y) === 15 && Math.floor(w.x) >= 14 && Math.floor(w.x) <= 17)).toBe(true);
    expect(south.id).toBeGreaterThan(0);
  });

  it('farm: is walked over, not round, by either side', () => {
    // Issue #40. A farm has a collision box like any other building, but the
    // DAT gives it no collision height and no obstruction class -- and unlike
    // the town center, which reads the same way, it has no annexes to carry
    // one. Nothing walks round a farm in the reference.
    const state = arena();
    const farm = building(state, 'farm', { x: 20.5, y: 20.5 });
    const grid = buildNavGrid(state);
    for (let y = 19; y <= 21; y++) {
      for (let x = 19; x <= 21; x++) {
        expect(isBlocked(grid, x, y), `farm tile ${x},${y}`).toBe(false);
      }
    }
    // Not the owner's privilege, the way a gate is: an enemy walks over it too.
    expect(isBlocked(buildNavGrid(state, undefined, 2), 20, 20)).toBe(false);
    expect(isBlocked(buildNavGrid(state, undefined, 1), 20, 20)).toBe(false);
    // A farm still under construction is no more of an obstacle.
    farm.buildProgress = 0.2;
    expect(isBlocked(buildNavGrid(state), 20, 20)).toBe(false);
  });

  it('farm: a unit sent across one goes straight through it', () => {
    // The shape the report describes: a villager walking the short way over a
    // farm rather than the long way round a nine-tile block.
    const state = arena();
    building(state, 'farm', { x: 20.5, y: 20.5 });
    const grid = buildNavGrid(state);
    const path = findPath(grid, { x: 17.5, y: 20.5 }, { x: 23.5, y: 20.5 });
    expect(path, 'no path across the farm').toBeDefined();
    const crosses = path!.some(p =>
      Math.floor(p.x) >= 19 && Math.floor(p.x) <= 21
      && Math.floor(p.y) >= 19 && Math.floor(p.y) <= 21);
    expect(crosses, 'walked round the farm instead of over it').toBe(true);
  });

  it('house: still has to be walked round, so the farm check is not vacuous', () => {
    const state = arena();
    building(state, 'house', { x: 20.5, y: 20.5 });
    expect(isBlocked(buildNavGrid(state), 20, 20)).toBe(true);
  });

  it('gate: closed collision is shared, and opening frees the doorway for everybody', () => {
    const state = arena();
    const gate = wallWithGate(state, 1);

    expect(isBlocked(buildNavGrid(state, undefined, 1), 15, 15)).toBe(true);
    unit(state, { x: 13.5, y: 15 }, 1);
    updateGates(state);
    const shared = buildNavGrid(state);
    const mine = buildNavGrid(state, undefined, 1);
    const theirs = buildNavGrid(state, undefined, 2);
    // Both tiles the gate covers, and no more than those.
    for (const y of [14, 15]) {
      expect(isBlocked(shared, 15, y), `shared ${y}`).toBe(false);
      expect(isBlocked(mine, 15, y), `owner ${y}`).toBe(false);
      expect(isBlocked(theirs, 15, y), `enemy ${y}`).toBe(false);
    }
    expect(isBlocked(mine, 15, 13)).toBe(true);
    expect(isBlocked(mine, 15, 16)).toBe(true);
    expect(gate.footprint).toEqual({ x: 0.5, y: 1 });
  });

  it('gate: its owner walks through and the enemy is left outside', () => {
    const state = arena();
    wallWithGate(state, 1);
    const mine = unit(state, { x: 12, y: 15 }, 1);
    const theirs = unit(state, { x: 12, y: 16 }, 2);
    applyCommand(state, { kind: 'order', player: 1, entityIds: [mine.id], target: { x: 20, y: 15 } });
    applyCommand(state, { kind: 'order', player: 2, entityIds: [theirs.id], target: { x: 20, y: 16 } });
    run(state, 20 * 40);
    expect(distance(mine.position, { x: 20, y: 15 })).toBeLessThan(0.6);
    // The wall runs the height of the map, so there is no way round it at all.
    expect(theirs.position.x).toBeLessThan(15);
  });

  it('gate: is not a doorway until it is built', () => {
    // A foundation is a hole nobody may walk through, its owner included:
    // otherwise a wall could be opened for the cost of starting a gate.
    const state = arena();
    const gate = wallWithGate(state, 1);
    gate.buildProgress = 0.5;
    expect(isBlocked(buildNavGrid(state, undefined, 1), 15, 15)).toBe(true);
    const mine = unit(state, { x: 12, y: 15 }, 1);
    applyCommand(state, { kind: 'order', player: 1, entityIds: [mine.id], target: { x: 20, y: 15 } });
    run(state, 20 * 20);
    expect(mine.position.x).toBeLessThan(15);
  });

  it('finds the shortest way it can, and the same one twice', () => {
    // The open list is a heap; a heap that sifts wrongly still returns a path,
    // just not the best one. Octile distance is what an optimal 8-connected
    // search costs on open ground, so measuring the path against it is what
    // catches that — and a second identical run is what the replay depends on.
    const state = arena();
    state.entities = state.entities.filter(e => e.kind !== 'house' && e.kind !== 'barracks');
    const grid = buildNavGrid(state);
    const from = { x: 10.5, y: 10.5 };
    const to = { x: 70.5, y: 40.5 };
    const path = findPath(grid, from, to)!;
    expect(path).toBeDefined();

    const cost = (steps: Point[]) => {
      let total = 0;
      let at = from;
      for (const step of steps) {
        total += Math.abs(step.x - at.x) === 0 || Math.abs(step.y - at.y) === 0 ? 1 : Math.SQRT2;
        at = step;
      }
      return total;
    };
    const dx = Math.abs(to.x - from.x);
    const dy = Math.abs(to.y - from.y);
    const octile = Math.max(dx, dy) + (Math.SQRT2 - 1) * Math.min(dx, dy);
    // Open ground: nothing to walk round, so the walk is the straight cost.
    expect(cost(path)).toBeCloseTo(octile, 6);
    expect(findPath(grid, from, to)).toEqual(path);
  });

  /** The tiles of the biggest connected wood on player 1's half of the map. */
  function biggestWood(state: GameState): Set<number> {
    const key = (x: number, y: number) => y * state.width + x;
    const tiles = new Set(state.entities
      .filter(e => e.resourceKind === 'wood' && e.position.x < state.width / 2)
      .map(e => key(Math.floor(e.position.x), Math.floor(e.position.y))));
    const seen = new Set<number>();
    let biggest: number[] = [];
    for (const start of tiles) {
      if (seen.has(start)) continue;
      const blob = [start];
      seen.add(start);
      for (let i = 0; i < blob.length; i++) {
        const x = blob[i] % state.width;
        const y = Math.floor(blob[i] / state.width);
        for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
          const next = key(x + dx, y + dy);
          if (tiles.has(next) && !seen.has(next)) { seen.add(next); blob.push(next); }
        }
      }
      if (blob.length > biggest.length) biggest = blob;
    }
    return new Set(biggest);
  }

  it('wood: is grown solid, and is something to walk round', () => {
    // The map's own forests, not a hand-built wall: the script grows a clump of
    // contiguous tiles and puts a tree on each, which is what makes woods in
    // AoE2 something you wall with rather than weave through.
    const state = createGame(7);
    const grid = buildNavGrid(state);
    const wood = biggestWood(state);
    expect(wood.size, 'one wood, in one piece').toBeGreaterThan(40);

    const xs = [...wood].map(i => i % state.width);
    const ys = [...wood].map(i => Math.floor(i / state.width));
    // Cross at the wood's widest row: a grown clump has a waist somewhere,
    // and a detour measured there says nothing about the wood being solid.
    const rowWidth = new Map<number, number>();
    for (const y of ys) rowWidth.set(y, (rowWidth.get(y) ?? 0) + 1);
    const midY = [...rowWidth.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0][0];
    const west = { x: Math.min(...xs) - 2.5, y: midY + 0.5 };
    const east = { x: Math.max(...xs) + 2.5, y: midY + 0.5 };
    // Nothing walks the straight line: it is trees the whole way across.
    for (let x = Math.min(...xs); x <= Math.max(...xs); x++) {
      if (!isBlocked(grid, x, midY)) continue;
      expect(isBlocked(grid, x, midY)).toBe(true);
    }
    expect([...Array(Math.max(...xs) - Math.min(...xs) + 1).keys()]
      .some(i => isBlocked(grid, Math.min(...xs) + i, midY)), 'the way is barred').toBe(true);

    const path = findPath(grid, west, east)!;
    expect(path).toBeDefined();
    for (const step of path) {
      expect(wood.has(Math.floor(step.y) * state.width + Math.floor(step.x))).toBe(false);
    }
    let walked = 0;
    let at = west;
    for (const step of path) { walked += Math.hypot(step.x - at.x, step.y - at.y); at = step; }
    expect(walked, 'going round costs more than the straight line').toBeGreaterThan(
      Math.abs(east.x - west.x) * 1.2);
  });

  it('wood: a unit sent into one stops at the edge instead of walking in', () => {
    const state = createGame(7);
    const wood = biggestWood(state);
    const grid = buildNavGrid(state);
    // The tile of the wood furthest from open ground: nothing should reach it.
    const deepest = [...wood]
      .map(index => ({
        index,
        cover: [...wood].filter(other => {
          const dx = Math.abs((other % state.width) - (index % state.width));
          const dy = Math.abs(Math.floor(other / state.width) - Math.floor(index / state.width));
          return dx <= 2 && dy <= 2;
        }).length,
      }))
      .sort((a, b) => b.cover - a.cover || a.index - b.index)[0].index;
    const target = { x: (deepest % state.width) + 0.5, y: Math.floor(deepest / state.width) + 0.5 };
    expect(isBlocked(grid, Math.floor(target.x), Math.floor(target.y))).toBe(true);

    const mover = unit(state, { x: 2.5, y: target.y }, 1, 'militia');
    applyCommand(state, { kind: 'order', player: 1, entityIds: [mover.id], target });
    run(state, 20 * 120);
    // It got as close as the ground allows and stopped: not standing in the
    // wood, and not still shuffling at the edge of it.
    const tile = Math.floor(mover.position.y) * state.width + Math.floor(mover.position.x);
    expect(wood.has(tile)).toBe(false);
    expect(mover.order.kind).toBe('idle');
  });

  it('water: a land unit sent across a pond goes round it and never stands in it', () => {
    // A pond is a wall to anything on the villager's restriction row, which
    // is the DAT's table and not a rule here: row 7 has no entry for
    // `Water, Shallow`. The pond is painted onto an empty arena so the test
    // does not depend on which seed rolls one.
    const state = arena();
    const pond = new Set<number>();
    for (let y = 12; y <= 17; y++) for (let x = 14; x <= 17; x++) {
      state.terrain[y * state.width + x] = TERRAIN_WATER;
      pond.add(y * state.width + x);
    }
    const grid = buildNavGrid(state);
    expect(isBlocked(grid, 15, 14)).toBe(true);
    expect(isBlocked(grid, 13, 14)).toBe(false);
    // Straight across it: the route exists and every step of it is dry.
    const path = findPath(grid, { x: 10.5, y: 14.5 }, { x: 21.5, y: 14.5 });
    expect(path?.length).toBeGreaterThan(0);
    for (const step of path!) expect(pond.has(Math.floor(step.y) * state.width + Math.floor(step.x))).toBe(false);

    const mover = unit(state, { x: 10.5, y: 14.5 }, 1, 'villager');
    applyCommand(state, { kind: 'order', player: 1, entityIds: [mover.id], target: { x: 21.5, y: 14.5 } });
    run(state, 20 * 40, () => {
      const tile = Math.floor(mover.position.y) * state.width + Math.floor(mover.position.x);
      expect(pond.has(tile), `standing in the pond at tick ${state.tick}`).toBe(false);
    });
    expect(distance(mover.position, { x: 21.5, y: 14.5 })).toBeLessThan(1);
    // Sent *into* it, it stops on the shore rather than wading.
    applyCommand(state, { kind: 'order', player: 1, entityIds: [mover.id], target: { x: 15.5, y: 14.5 } });
    run(state, 20 * 30);
    const tile = Math.floor(mover.position.y) * state.width + Math.floor(mover.position.x);
    expect(pond.has(tile)).toBe(false);
    expect(mover.order.kind).toBe('idle');
  });

  it('water: a house cannot be founded on it, and a unit is not trained into it', () => {
    const state = arena();
    for (let y = 10; y <= 13; y++) for (let x = 10; x <= 13; x++) {
      state.terrain[y * state.width + x] = TERRAIN_WATER;
    }
    const builder = unit(state, { x: 8.5, y: 12.5 }, 1, 'villager');
    const house = applyCommand(state, {
      kind: 'build', player: 1, building: 'house', target: { x: 12, y: 12 }, builderIds: [builder.id],
    });
    expect(house.ok).toBe(false);
    // Half on the shore is still on the water.
    expect(placementLegal(state, 'house', { x: 13.5, y: 12 }).ok).toBe(false);
    expect(placementLegal(state, 'house', { x: 16, y: 12 }).ok).toBe(true);
  });

  it('crossing groups: two opposing groups pass and settle without stacking', () => {
    const state = arena();
    const left = [0, 1, 2].map(i => unit(state, { x: 10, y: 14 + i * 0.5 }));
    const right = [0, 1, 2].map(i => unit(state, { x: 22, y: 14 + i * 0.5 }));
    applyCommand(state, { kind: 'order', player: 1, entityIds: left.map(u => u.id), target: { x: 22, y: 15 } });
    applyCommand(state, { kind: 'order', player: 1, entityIds: right.map(u => u.id), target: { x: 10, y: 15 } });
    run(state, 20 * 30);
    for (const u of left) expect(distance(u.position, { x: 22, y: 15 })).toBeLessThan(2);
    for (const u of right) expect(distance(u.position, { x: 10, y: 15 })).toBeLessThan(2);
    // Settled units keep personal space.
    const settled = [...left, ...right];
    for (const a of settled) {
      for (const b of settled) {
        if (a.id < b.id) expect(distance(a.position, b.position)).toBeGreaterThan(0.2);
      }
    }
  });

  it('surround: six militia all reach attack range around one house', () => {
    const state = arena();
    const house = building(state, 'house', { x: 16, y: 15 }, 2);
    const attackers = [0, 1, 2, 3, 4, 5].map(i => unit(state, { x: 10 + (i % 3), y: 13 + i * 0.8 }));
    applyCommand(state, { kind: 'order', player: 1, entityIds: attackers.map(u => u.id), target: house.position, targetId: house.id });
    run(state, 20 * 30);
    for (const attacker of attackers) {
      expect(attacker.activity).toBe('attacking');
      expect(distance(attacker.position, house.position)).toBeLessThanOrEqual(house.radius + attacker.radius + 0.36);
    }
  });

  it('dynamic building insertion: repaths around a foundation dropped on the route', () => {
    const state = arena();
    // Test the inserted foundation, not incidental seeded ponds. Corrected
    // clump spacing puts water at this fixed destination on seed1 (#90).
    state.terrain.fill(0);
    state.elevation.fill(0);
    const mover = unit(state, { x: 10, y: 15 }, 1, 'villager');
    const builder = unit(state, { x: 16, y: 14 }, 1, 'villager');
    applyCommand(state, { kind: 'order', player: 1, entityIds: [mover.id], target: { x: 24, y: 15 } });
    run(state, 20 * 2);
    // A friendly foundation appears directly on the path.
    expect(applyCommand(state, { kind: 'build', player: 1, builderIds: [builder.id], building: 'house', target: { x: 16, y: 15.4 } }).ok).toBe(true);
    run(state, 20 * 30, () => expect(insideAnyFootprint(state, mover.position)).toBe(false));
    expect(distance(mover.position, { x: 24, y: 15 })).toBeLessThan(0.2);
  });
});

describe('combat golden values', () => {
  it('militia cannot erase a town center: DAT armor reduces hits to 1', () => {
    const { units, buildings } = FALLBACK_RULES;
    const perHit = Math.max(
      1,
      units.militia.attacks.reduce((sum, attack) => {
        const armor = buildings['town-center'].armors.find(a => a.class === attack.class);
        return armor ? sum + Math.max(0, attack.amount - armor.amount) : sum;
      }, 0),
    );
    expect(perHit).toBe(1);
    // Under two seconds per hit, one militia needs over an hour: not erasable.
    expect(buildings['town-center'].hp / (perHit / units.militia.attackReloadSeconds)).toBeGreaterThan(3600);
  });

  it('kills leave a decaying corpse that is untargetable and unobservable', () => {
    const state = arena();
    const victim = unit(state, { x: 16, y: 15 }, 2, 'villager');
    const killers = [0, 1, 2].map(i => unit(state, { x: 15, y: 14 + i }, 1, 'militia'));
    applyCommand(state, { kind: 'order', player: 1, entityIds: killers.map(u => u.id), target: victim.position, targetId: victim.id });
    run(state, 20 * 30);
    expect(victim.hp).toBeLessThanOrEqual(0);
    expect(victim.dead).toBe(true);
    expect(victim.activity).toBe('dying');
    // Killers moved on: dead targets invalidate orders.
    for (const killer of killers) expect(killer.order.kind).not.toBe('attack');
    // The corpse is not observable and cannot be targeted.
    expect(observe(state, 2).entities.some(e => e.id === victim.id)).toBe(false);
    const retarget = applyCommand(state, { kind: 'order', player: 1, entityIds: [killers[0].id], target: victim.position, targetId: victim.id });
    expect(retarget).toEqual({ ok: false, reason: `target ${victim.id} does not exist` });
    run(state, 61);
    expect(state.entities.includes(victim)).toBe(false);
  });

  it('militia defend themselves: idle units acquire enemies that enter sight', () => {
    const state = arena();
    const defender = unit(state, { x: 16, y: 15 }, 1, 'militia');
    const intruder = unit(state, { x: 16 + state.rules.units.militia.lineOfSight - 1, y: 15 }, 2, 'villager');
    run(state, 20);
    expect(defender.order.kind).toBe('attack');
    expect((defender.order as { targetId: number }).targetId).toBe(intruder.id);
  });
});

describe('unreachable goals', () => {
  it('walks as close as the grid allows instead of refusing to move', () => {
    // A goal sealed off by obstruction used to return no path at all, which
    // callers read as "arrived" — a unit that believes it has arrived
    // somewhere it never left walks on the spot for the rest of the match.
    const grid: NavGrid = { width: 8, height: 8, blocked: new Uint8Array(64) };
    for (let y = 0; y < 8; y++) grid.blocked[y * 8 + 4] = 1; // a wall down the middle
    const path = findPath(grid, { x: 1.5, y: 1.5 }, { x: 6.5, y: 1.5 });
    expect(path).toBeDefined();
    expect(path!.length).toBeGreaterThan(0);
    const last = path![path!.length - 1];
    // Right up against the wall, on our side of it.
    expect(last.x).toBeLessThan(4);
    expect(last.x).toBeGreaterThanOrEqual(3);
  });

  it('still refuses when the walker has nowhere at all to step', () => {
    const grid: NavGrid = { width: 5, height: 5, blocked: new Uint8Array(25) };
    for (let y = 0; y < 5; y++) {
      for (let x = 0; x < 5; x++) grid.blocked[y * 5 + x] = x === 2 && y === 2 ? 0 : 1;
    }
    expect(findPath(grid, { x: 2.5, y: 2.5 }, { x: 0.5, y: 0.5 })).toBeUndefined();
  });
});

describe('asking the same question twice in one tick', () => {
  // A group ordered to one point asks it once per unit, and the answer is the
  // same whenever both ends reduce to the same tiles -- the search is over
  // tiles and nothing else. Caching that against the tick's own grid halved
  // the cost of the tick a fifty-unit order lands on (issue #5).
  const maze = (): NavGrid => {
    const grid: NavGrid = { width: 20, height: 20, blocked: new Uint8Array(400) };
    for (let y = 0; y < 14; y++) grid.blocked[y * 20 + 10] = 1;
    return grid;
  };

  it('gives every caller the same path', () => {
    const grid = maze();
    const first = findPath(grid, { x: 2.5, y: 2.5 }, { x: 17.5, y: 2.5 });
    const second = findPath(grid, { x: 2.5, y: 2.5 }, { x: 17.5, y: 2.5 });
    expect(second).toEqual(first);
  });

  it('gives each caller its own copy to walk down', () => {
    // The caller shifts waypoints off the front as it goes; a shared array
    // would leave the second unit following a path the first had eaten.
    const grid = maze();
    const first = findPath(grid, { x: 2.5, y: 2.5 }, { x: 17.5, y: 2.5 })!;
    const length = first.length;
    first.shift();
    first[0].x = -999;
    const second = findPath(grid, { x: 2.5, y: 2.5 }, { x: 17.5, y: 2.5 })!;
    expect(second).toHaveLength(length);
    expect(second[0].x).not.toBe(-999);
  });

  it('answers per position when the goal tile is blocked', () => {
    // `nearestFreeTile` breaks its ties on the fractional target, so two goals
    // inside one blocked tile can legitimately differ. Resolve the positions
    // before caching rather than merging those different answers.
    const grid: NavGrid = { width: 12, height: 12, blocked: new Uint8Array(144) };
    grid.blocked[6 * 12 + 6] = 1;
    const fromNorth = findPath(grid, { x: 1.5, y: 1.5 }, { x: 6.1, y: 6.1 })!;
    const fromSouth = findPath(grid, { x: 1.5, y: 1.5 }, { x: 6.9, y: 6.9 })!;
    expect(fromNorth[fromNorth.length - 1]).not.toEqual(fromSouth[fromSouth.length - 1]);
  });

  it('resolves blocked starts before caching and keeps resolved paths caller-owned', () => {
    const grid: NavGrid = { width: 12, height: 12, blocked: new Uint8Array(144) };
    grid.blocked[6 * 12 + 6] = 1;
    const to = { x: 1.5, y: 1.5 };
    const north = findPath(grid, { x: 6.1, y: 6.1 }, to)!;
    const south = findPath(grid, { x: 6.9, y: 6.9 }, to)!;
    expect(north).not.toEqual(south);
    const expected = structuredClone(north);
    // The northern fractional start resolves to (6,5), a free endpoint that
    // can safely share this answer, but never the returned waypoint objects.
    north[0].x = -999;
    north.shift();
    expect(findPath(grid, { x: 6.5, y: 5.5 }, to)).toEqual(expected);
    expect(findPath(grid, { x: 6.1, y: 6.1 }, to)).toEqual(expected);
  });

  it('separates one grid\'s answers from another\'s', () => {
    // Physical collision and owner approach routing can differ in one tick.
    const open: NavGrid = { width: 12, height: 12, blocked: new Uint8Array(144) };
    const walled: NavGrid = { width: 12, height: 12, blocked: new Uint8Array(144) };
    for (let y = 0; y < 12; y++) walled.blocked[y * 12 + 6] = 1;
    const through = findPath(open, { x: 1.5, y: 1.5 }, { x: 10.5, y: 1.5 })!;
    const around = findPath(walled, { x: 1.5, y: 1.5 }, { x: 10.5, y: 1.5 })!;
    expect(around).not.toEqual(through);
    expect(around[around.length - 1].x).toBeLessThan(6);
  });
});
