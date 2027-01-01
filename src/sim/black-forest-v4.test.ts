import { describe, expect, it } from 'vitest';
import { applyCommand, createGame, stepGame } from './game';
import { checksumState } from './checksum';
import { buildNavGrid, findPath } from './nav';
import { BLACK_FOREST, descriptorForMapgen, generateMap, isOpenWater, TERRAIN_BEACH } from './mapgen';
import { random01, seedFrom } from './random';
import type { Entity, GameState } from './types';
import { playerFor } from './army-teams';

const seeds = [7, 42, 352, 1213];
/** Reused seeds keep one immutable template; each caller gets its own copy so
 * orders and ticks behave exactly as on a freshly generated board while the
 * identical map generation is not repeated. One-off seeds are not retained. */
const templates = new Map<string, GameState>();
const cloneState = (template: GameState): GameState => {
  const { rules, ...dynamic } = template;
  return { ...structuredClone(dynamic), rules };
};
const game = (seed: number, version: 3 | 4 = 4) => {
  const key = `${version}:${seed}`;
  const template = templates.get(key);
  if (template) return cloneState(template);
  const fresh = createGame(seed, undefined, undefined, 'black-forest', undefined, undefined, undefined, version);
  if (version === 4 && seeds.includes(seed)) {
    templates.set(key, fresh);
    return cloneState(fresh);
  }
  return fresh;
};
const tileOf = (s: GameState, e: Entity) => Math.floor(e.position.y) * s.width + Math.floor(e.position.x);
const wood = (s: GameState) => s.entities.filter(e => e.resourceKind === 'wood');

/** Cardinal flood: no diagonal corner cutting and no nearest-free-goal
 * substitution. Uses actual terrain/building/resource obstructions. */
function distances(s: GameState, from: Entity) {
  const grid = buildNavGrid(s);
  const distance = new Int32Array(s.terrain.length).fill(-1);
  const queue = [tileOf(s, from)];
  expect(grid.blocked[queue[0]]).toBe(0);
  distance[queue[0]] = 0;
  for (let at = 0; at < queue.length; at++) {
    const tile = queue[at], x = tile % s.width, y = Math.floor(tile / s.width);
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const nx = x + dx, ny = y + dy, next = ny * s.width + nx;
      if (nx < 0 || ny < 0 || nx >= s.width || ny >= s.height || grid.blocked[next] || distance[next] >= 0) continue;
      distance[next] = distance[tile] + 1; queue.push(next);
    }
  }
  return distance;
}
function approach(s: GameState, d: Int32Array, e: Entity) {
  const x = Math.floor(e.position.x), y = Math.floor(e.position.y);
  return Math.min(...[[1, 0], [-1, 0], [0, 1], [0, -1]].map(([dx, dy]) => {
    const n = (y + dy) * s.width + x + dx;
    return x + dx >= 0 && x + dx < s.width && y + dy >= 0 && y + dy < s.height && d[n] >= 0 ? d[n] : Infinity;
  }));
}
/** Tight gold/berry groups have intentionally buried interior nodes. They
 * are usable when the connected same-resource group has an accessible edge;
 * consuming that edge opens the next node, unlike a tree/water enclosure. */
function accessibleGroup(s: GameState, d: Int32Array, e: Entity) {
  const nodes = new Map(s.entities.filter(n => n.kind === 'resource' && n.node === e.node)
    .map(n => [tileOf(s, n), n]));
  const queue = [e], seen = new Set<number>();
  for (let i = 0; i < queue.length; i++) {
    const node = queue[i], tile = tileOf(s, node);
    if (seen.has(tile)) continue;
    seen.add(tile);
    if (approach(s, d, node) < Infinity) return true;
    for (const offset of [-1, 1, -s.width, s.width]) {
      const next = nodes.get(tile + offset);
      if (next && Math.hypot(next.position.x - node.position.x, next.position.y - node.position.y) === 1) queue.push(next);
    }
  }
  return false;
}
function metrics(s: GameState) {
  const trees = wood(s), occupied = new Set(trees.map(e => tileOf(s, e)));
  const villagers = [1, 2].map(owner => s.entities.find(e => e.kind === 'villager' && e.owner === owner)!);
  const d = villagers.map(e => distances(s, e));
  const starts = [1, 2].map(owner => s.entities.find(e => e.kind === 'town-center' && e.owner === owner)!);
  return {
    version: s.mapgenVersion,
    trees: trees.length, terrains: new Set(s.terrain).size,
    water: s.terrain.filter(isOpenWater).length,
    fish: s.entities.filter(e => e.node === 'shore-fish').length,
    elevation: s.elevation.filter(e => e > 0).length,
    crossing: Array.from({ length: s.height }, (_, y) => y)
      .filter(y => !occupied.has(y * s.width + s.width / 2)),
    between: d[0][tileOf(s, villagers[1])],
    nearestWood: d.map((dist, i) => Math.min(...trees.filter(e =>
      (e.position.x < s.width / 2) === (i === 0)).map(e => approach(s, dist, e)))),
    startingTrees: starts.map(tc => trees.filter(e =>
      Math.hypot(e.position.x - tc.position.x, e.position.y - tc.position.y) <= 10).length),
  };
}
/** Pure metrics of an immutable v4 template, shared by the two read-only cases. */
const freshMetrics = new Map<number, ReturnType<typeof metrics>>();

describe('Black Forest v4 outcome', () => {
  it('finishes a connected, rotationally paired game even when neither pond fits', () => {
    const pond = descriptorForMapgen(BLACK_FOREST, 4).clearingPond!;
    const original = pond.avoidance;
    expect(game(352).terrain.some(isOpenWater)).toBe(true);
    try {
      // Close the legal band, not the wet roll, occupancy checks or placement
      // callbacks. The full 120×120 initialization still has to succeed.
      pond.avoidance = pond.distance;
      const s = createGame(352, undefined, undefined, 'black-forest', undefined, undefined, undefined, 4);
      expect(checksumState(s)).toBe(checksumState(createGame(352, undefined, undefined, 'black-forest', undefined, undefined, undefined, 4)));
      expect(s.terrain.some(isOpenWater)).toBe(false);
      expect(s.terrain).not.toContain(TERRAIN_BEACH);
      expect(s.entities.some(e => e.node === 'shore-fish')).toBe(false);
      expect(s.entities.filter(e => e.kind === 'relic')).toHaveLength(4);
      const [a, b] = [1, 2].map(owner => s.entities.find(e => e.kind === 'town-center' && e.owner === owner)!.position);
      expect(b).toEqual({ x: s.width - a.x, y: s.height - a.y });
      const path = findPath(buildNavGrid(s), a, b);
      expect(path?.length).toBeGreaterThan(0);
      const end = path!.at(-1)!;
      expect(Math.max(Math.abs(end.x - b.x), Math.abs(end.y - b.y))).toBeLessThanOrEqual(3);
      const resources = s.entities.filter(e => e.kind === 'resource' || ['sheep', 'boar', 'deer'].includes(e.kind));
      for (const kind of ['tree', 'berries', 'stone', 'gold', 'sheep', 'boar', 'deer']) {
        expect(resources.some(e => (e.node ?? e.kind) === kind), kind).toBe(true);
      }
      const keys = (rotate: boolean) => resources.map(({ kind, node, amount, position: p }) =>
        [kind, node, amount, rotate ? s.width - p.x : p.x, rotate ? s.height - p.y : p.y].join('/')).sort();
      expect(keys(true)).toEqual(keys(false));
    } finally { pond.avoidance = original; }
  });

  it('omits both ponds deterministically when the start exclusions cover every clearing', () => {
    const seed = seedFrom(352);
    expect(random01({ seed })).toBeLessThan(0.5); // exercise the wet branch
    // On a compact test board every tile falls inside a 14-tile exclusion.
    const generate = () => {
      const objects: string[] = [];
      const layers = generateMap({
        width: 40, height: 28, mapgenVersion: 4, rng: { seed },
        free: () => true,
        place: (kind, p) => objects.push(`${kind}:${p.x},${p.y}`),
      }, BLACK_FOREST, [{ x: 10, y: 14 }, { x: 30, y: 14 }], p => ({ x: 40 - p.x, y: 28 - p.y }));
      return { ...layers, objects };
    };
    const board = generate();
    expect(board).toEqual(generate());
    expect(board.terrain.some(isOpenWater)).toBe(false);
    expect(board.terrain).not.toContain(TERRAIN_BEACH);
    expect(board.objects.some(o => o.startsWith('shore-fish:'))).toBe(false);
    expect(board.objects.some(o => o.startsWith('tree:'))).toBe(true);
  });

  it('seed 46 skips a small clearing pocket without dropping either 48-tile pond', () => {
    const s = game(46);
    for (const west of [true, false]) {
      expect(s.terrain.filter((id, i) => (i % s.width < s.width / 2) === west && isOpenWater(id)).length)
        .toBeGreaterThanOrEqual(48);
    }
  });

  it('keeps a 32-seed sweep connected with accessible ponds and the source first-roll pond branch', () => {
    for (let seed = 0; seed < 32; seed++) {
      const s = game(seed);
      const workers = [1, 2].map(owner => s.entities.find(e => e.kind === 'villager' && e.owner === owner)!);
      const d = distances(s, workers[0]);
      expect(d[tileOf(s, workers[1])], `seed${seed} connects the starts`).toBeGreaterThan(0);
      const wet = s.terrain.some(isOpenWater);
      expect(wet, `seed${seed} source POND_GENERATION roll`)
        .toBe(random01({ seed: seedFrom(seed || 1) }) < 0.5);
      const fish = s.entities.filter(e => e.node === 'shore-fish');
      expect(fish.length > 0).toBe(wet);
      for (const e of fish) expect(approach(s, d, e), `seed${seed} fish${e.id}`).toBeLessThan(Infinity);
    }
  });

  it('varies crossings by seed, rather than recolouring the old lane', () => {
    const states = seeds.map(seed => ({ seed, s: game(seed) }));
    for (const { seed, s } of states) freshMetrics.set(seed, metrics(s));
    expect(new Set(seeds.map(seed => freshMetrics.get(seed)!.crossing.join(','))).size).toBeGreaterThanOrEqual(3);
    for (const { seed, s } of states) {
      const [a, b] = [1, 2].map(owner => s.entities.find(e => e.kind === 'villager' && e.owner === owner)!.position);
      const path = findPath(buildNavGrid(s), a, b)!;
      expect(path.length).toBeGreaterThan(0);
      // A shifted/rotated straight corridor is not the fix. Measure the route
      // against its own start-to-end line, independent of its screen angle.
      const deviation = Math.max(...path.map(p => Math.abs(
        (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x)) / Math.hypot(b.x - a.x, b.y - a.y)));
      expect(deviation, `seed${seed} bends around its grown woods`).toBeGreaterThan(3);
    }
  });

  it('retains dense forest, terrain/elevation detail, nearby fair wood and optional ponds', () => {
    const comparisons = seeds.map(seed => ({
      seed, old: metrics(game(seed, 3)), fresh: freshMetrics.get(seed) ?? metrics(game(seed)),
    }));
    console.log(JSON.stringify(comparisons));
    expect(comparisons.some(c => c.fresh.water > 0)).toBe(true);
    expect(comparisons.some(c => c.fresh.water === 0)).toBe(true);
    for (const { old, fresh } of comparisons) {
      expect(old.crossing).toEqual([59, 60, 61]);
      expect(fresh.between).toBeGreaterThan(0);
      expect(fresh.terrains).toBeGreaterThanOrEqual(7);
      expect(fresh.elevation).toBeGreaterThan(0);
      expect(fresh.trees / 14400).toBeGreaterThan(0.5);
      expect(fresh.trees / 14400).toBeLessThan(0.65);
      expect(fresh.startingTrees).toEqual([5, 5]);
      expect(Math.max(...fresh.nearestWood)).toBeLessThanOrEqual(12);
      expect(fresh.nearestWood[0]).toBe(fresh.nearestWood[1]);
      expect(fresh.fish > 0).toBe(fresh.water > 0);
    }
  });

  it.each(seeds)('seed%s is deterministic, mirrored, connected and has accessible opening resources', seed => {
    const s = game(seed);
    expect(checksumState(createGame(seed, undefined, undefined, 'black-forest', undefined, undefined, undefined, 4))).toBe(checksumState(s));
    const d = distances(s, s.entities.find(e => e.kind === 'villager' && e.owner === 1)!);
    const objects = new Set(s.entities.filter(e => e.kind === 'resource' || ['sheep', 'deer', 'boar'].includes(e.kind))
      .map(e => `${e.kind}/${e.node}/${e.position.x}/${e.position.y}/${e.amount}`));
    for (let y = 0; y < s.height; y++) for (let x = 0; x < s.width / 2; x++) {
      const a = y * s.width + x, b = (s.height - 1 - y) * s.width + s.width - 1 - x;
      expect(s.terrain[a]).toBe(s.terrain[b]);
      expect(s.elevation[a]).toBe(s.elevation[b]);
    }
    for (const e of s.entities) {
      if (e.kind !== 'resource' && !['sheep', 'deer', 'boar'].includes(e.kind)) continue;
      expect(objects.has(`${e.kind}/${e.node}/${s.width - e.position.x}/${s.height - e.position.y}/${e.amount}`)).toBe(true);
      if (e.resourceKind === 'wood') continue; // forest interiors deliberately inaccessible
      if (e.node === 'shore-fish') expect(isOpenWater(s.terrain[tileOf(s, e)])).toBe(true);
      else expect(isOpenWater(s.terrain[tileOf(s, e)])).toBe(false);
      expect(e.kind === 'resource' && e.node !== 'shore-fish'
        ? accessibleGroup(s, d, e) : approach(s, d, e) < Infinity, `${e.node ?? e.kind} ${e.id}`).toBe(true);
    }
  });

  it.each(seeds)('seed%s lets both players order nearby wood and bank it at the TC', seed => {
    const s = game(seed), before = [playerFor(s, 1).wood, playerFor(s, 2).wood];
    for (const player of [1, 2] as const) {
      const v = s.entities.find(e => e.kind === 'villager' && e.owner === player)!;
      const d = distances(s, v);
      const tree = wood(s).sort((a, b) => approach(s, d, a) - approach(s, d, b))[0];
      expect(applyCommand(s, { kind: 'order', player, entityIds: [v.id], target: tree.position, targetId: tree.id }).ok).toBe(true);
    }
    for (let tick = 0; tick < 1000 && (playerFor(s, 1).wood <= before[0] || playerFor(s, 2).wood <= before[1]); tick++) stepGame(s);
    expect(playerFor(s, 1).wood).toBeGreaterThan(before[0]);
    expect(playerFor(s, 2).wood).toBeGreaterThan(before[1]);
  });

  it.each([352, 1213])('seed%s lets both players catch pond fish and bank food', seed => {
    const s = game(seed), before = [playerFor(s, 1).food, playerFor(s, 2).food];
    const fish = s.entities.filter(e => e.node === 'shore-fish');
    expect(fish.length).toBeGreaterThanOrEqual(2);
    for (const player of [1, 2] as const) {
      const v = s.entities.find(e => e.kind === 'villager' && e.owner === player)!;
      const target = fish.find(e => (e.position.x < s.width / 2) === (player === 1))!;
      expect(applyCommand(s, { kind: 'order', player, entityIds: [v.id], target: target.position, targetId: target.id }).ok).toBe(true);
    }
    for (let tick = 0; tick < 1800 && (playerFor(s, 1).food <= before[0] || playerFor(s, 2).food <= before[1]); tick++) stepGame(s);
    expect(playerFor(s, 1).food).toBeGreaterThan(before[0]);
    expect(playerFor(s, 2).food).toBeGreaterThan(before[1]);
  });

  it('preserves the actual seed1213 fish delivery reproduction through a JSON continuation', () => {
    const s = game(1213);
    const v = s.entities.find(e => e.kind === 'villager' && e.owner === 1)!;
    const target = s.entities.find(e => e.node === 'shore-fish' && e.position.x < 60)!;
    expect(target).toBeDefined();
    expect(applyCommand(s, { kind: 'order', player: 1, entityIds: [v.id], target: target.position, targetId: target.id }).ok).toBe(true);
    for (let i = 0; i < 500; i++) stepGame(s);
    const restored = JSON.parse(JSON.stringify(s));
    for (let i = 500; i < 1800 && playerFor(s, 1).food <= 200; i++) {
      stepGame(s); stepGame(restored);
    }
    expect(playerFor(s, 1).food).toBeGreaterThan(200);
    expect(target.amount).toBeLessThan(200);
    expect(checksumState(restored)).toBe(checksumState(s));
  }, 90_000);
});
