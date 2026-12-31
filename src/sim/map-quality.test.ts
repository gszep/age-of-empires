import { describe, expect, it } from 'vitest';
import {
  asymmetryScore, metricAsymmetry, playerMetricPaths, summarize, worstSeeds,
  measureRoute, layoutSnapshot, variation, metricVariation, closestLayouts,
  type KindQuality, type PlayerQuality, type QualityKind, type SeedQuality,
} from './map-quality';
import { createGame } from './game';
import { FALLBACK_RULES } from './data';
import { buildNavGrid } from './nav';
import type { GameState } from './types';

const kind = (within12: number, nearest: number | null): KindQuality =>
  ({ within12, within20: within12, within30: within12, nearest });

/** All kinds empty except gold, so the fixtures stay readable. */
const kindsWith = (gold: KindQuality): Record<QualityKind, KindQuality> => ({
  gold,
  stone: kind(0, null),
  berries: kind(0, null),
  sheep: kind(0, null),
  boar: kind(0, null),
  deer: kind(0, null),
  straggler: kind(0, null),
});

describe('measurement derivations', () => {
  it('seeds the flood fill outside a blocked TC footprint and rejects disconnected boards', () => {
    const state = createGame(7, FALLBACK_RULES, undefined, 'black-forest');
    const [home, enemy] = [1, 2].map(owner => state.entities.find(e => e.owner === owner && e.kind === 'town-center')!);
    const grid = buildNavGrid(state);
    expect(grid.blocked[home.position.y * state.width + home.position.x]).toBe(1);
    expect(grid.blocked[home.position.y * state.width + home.position.x + 2]).toBe(0);
    const route = measureRoute(grid, home.position, enemy.position);
    expect(route.exists).toBe(true);
    expect(route.steps).toBeGreaterThan(0);
    // An actual barrier must defeat partial findPath fallback.
    for (let y = 0; y < grid.height; y++) grid.blocked[y * grid.width + grid.width / 2] = 1;
    expect(measureRoute(grid, home.position, enemy.position)).toEqual({ exists: false, steps: null, euclidean: null });
  });

  it('rejects a blocked flood seed and diagonal corner cutting', () => {
    const blocked = new Uint8Array(12 * 12).fill(1);
    const grid = { width: 12, height: 12, blocked };
    const a = { x: 0, y: 2 }, b = { x: 9, y: 9 };
    expect(measureRoute(grid, a, b).exists).toBe(false);
    for (let i = 2; i <= 9; i++) blocked[i * 12 + i] = 0;
    expect(measureRoute(grid, a, b).exists).toBe(false);
  });

  const mirrorFixture = () => ({
    width: 4, height: 2, terrain: [0, 1, 1, 0, 2, 3, 3, 2], elevation: Array(8).fill(0),
    entities: [
      { kind: 'town-center', owner: 1, position: { x: 1, y: 1 } },
      { kind: 'town-center', owner: 2, position: { x: 3, y: 1 } },
      { kind: 'resource', node: 'tree', owner: 0, position: { x: 0.5, y: 0.5 } },
      { kind: 'resource', node: 'tree', owner: 0, position: { x: 3.5, y: 0.5 } },
    ],
  } as Pick<GameState, 'width' | 'height' | 'terrain' | 'elevation' | 'entities'>);

  it('checks exact coordinate mirroring including corner-anchored TCs and owner swap', () => {
    const state = mirrorFixture();
    expect(layoutSnapshot(state).mirror).toEqual({ exact: true, terrain: true, elevation: true, objects: true });
    const original = layoutSnapshot(state);
    state.entities.reverse();
    expect(layoutSnapshot(state)).toEqual(original);
    state.entities[0].position.x -= 0.1;
    expect(layoutSnapshot(state).mirror.objects).toBe(false);
  });

  it('detects terrain, elevation, owner, object-kind and duplicate asymmetry independently', () => {
    const terrain = mirrorFixture(); terrain.terrain[0] = 99;
    expect(layoutSnapshot(terrain).mirror).toMatchObject({ exact: false, terrain: false, objects: true });
    const elevation = mirrorFixture(); elevation.elevation[0] = 1;
    expect(layoutSnapshot(elevation).mirror.elevation).toBe(false);
    const owner = mirrorFixture(); owner.entities[0].owner = 2;
    expect(layoutSnapshot(owner).mirror.objects).toBe(false);
    const node = mirrorFixture(); node.entities[2].node = 'gold';
    expect(layoutSnapshot(node).mirror.objects).toBe(false);
    const duplicate = mirrorFixture(); duplicate.entities.push(duplicate.entities[2]);
    expect(layoutSnapshot(duplicate).mirror.objects).toBe(false);
  });

  it('counts population variation and missing observations without inventing zeroes', () => {
    expect(variation([1, 3, null])).toEqual({ mean: 2, min: 1, max: 3, range: 2, stddev: 1, samples: 2, missing: 1, distinct: 2 });
    expect(variation([null])).toMatchObject({ stddev: null, range: null, samples: 0, missing: 1, distinct: 0 });
    expect(variation([2, 2])).toMatchObject({ stddev: 0, range: 0, distinct: 1 });
  });

  it('separates player variation across seeds and excludes failed boards', () => {
    const failed = { ...record(3, 99, 99, 100), error: 'failed' };
    const series = metricVariation([record(1, 2, 8, 10), record(2, 2, 8, 10), failed]);
    expect(series['p1.gold.within20']).toMatchObject({ mean: 2, stddev: 0, samples: 2 });
    expect(series['p2.gold.within20']).toMatchObject({ mean: 8, stddev: 0, samples: 2 });
    expect(series['path.exists'].distinct).toBe(1);
  });

  it('ranks near duplicates without a cutoff and retains identical layout pairs', () => {
    const layouts = [{ seed: 3, cells: ['a', 'b'] }, { seed: 1, cells: ['a', 'b'] }, { seed: 2, cells: ['a', 'c'] }];
    expect(closestLayouts(layouts)).toEqual([
      { seeds: [1, 3], changedTiles: 0, changedFraction: 0 },
      { seeds: [1, 2], changedTiles: 1, changedFraction: 0.5 },
      { seeds: [2, 3], changedTiles: 1, changedFraction: 0.5 },
    ]);
    expect(closestLayouts([...layouts].reverse())).toEqual(closestLayouts(layouts));
    expect(closestLayouts(layouts.slice(0, 1))).toEqual([]);
  });

  it('does not label incomparable distances or failed boards as a zero score', () => {
    expect(asymmetryScore(record(1, 0, 2, 10))).toBeNull();
    expect(asymmetryScore({ ...record(1, 2, 2, 10), error: 'failed' })).toBeNull();
  });
});

const player = (gold: number, forestEdge: number): PlayerQuality =>
  ({ kinds: kindsWith(kind(gold, gold ? 10 + gold : null)), forestEdge });

const record = (seed: number, gold1: number, gold2: number, steps: number | null): SeedQuality => ({
  seed,
  players: { 1: player(gold1, 8), 2: player(gold2, 9) },
  path: steps === null ? { exists: false, steps: null, euclidean: null }
    : { exists: true, steps, euclidean: steps },
  shares: { walkableLand: 0.5, forest: 0.25, water: 0.25 },
  relics: 5,
  error: null,
});

describe('map quality aggregation', () => {
  it('lists every per-player metric path in a fixed order', () => {
    const paths = playerMetricPaths();
    expect(paths).toHaveLength(7 * 4 + 1);
    expect(paths[0]).toBe('gold.within12');
    expect(paths.at(-1)).toBe('forestEdge');
    expect(new Set(paths).size).toBe(paths.length);
  });

  it('measures asymmetry as the absolute player difference', () => {
    expect(metricAsymmetry(record(1, 3, 5, 10), 'gold.within12')).toBe(2);
    expect(metricAsymmetry(record(1, 3, 5, 10), 'forestEdge')).toBe(1);
    // Both players lack the resource: no difference.
    expect(metricAsymmetry(record(1, 3, 5, 10), 'boar.nearest')).toBe(0);
  });

  it('scores asymmetry from the worst count, nearest and forest-edge differences', () => {
    // within20 differs by 2, nearest by 2, forestEdge by 1 -> 5.
    expect(asymmetryScore(record(1, 3, 5, 10))).toBe(5);
  });

  it('summarises mean, minimum and maximum over both players', () => {
    const summary = summarize([record(1, 2, 4, 10), record(2, 6, 6, 20)]);
    expect(summary.perPlayer['gold.within12']).toEqual({ mean: 4.5, min: 2, max: 6 });
    expect(summary.perSeed.relics).toEqual({ mean: 5, min: 5, max: 5 });
    expect(summary.perSeed['shares.forest']).toEqual({ mean: 0.25, min: 0.25, max: 0.25 });
    // Gold nearest is 12, 14, 16, 16 over both players of both seeds.
    expect(summary.perPlayer['gold.nearest']).toEqual({ mean: 14.5, min: 12, max: 16 });
    expect(summary.asymmetry['gold.within12']).toEqual({ mean: 1, min: 0, max: 2 });
    // Scores: |2-4| count + |12-14| nearest + 1 forest edge = 5, then 1.
    expect(summary.asymmetry.score).toEqual({ mean: 3, min: 1, max: 5 });
    expect(summary.pathExistsShare).toEqual({ mean: 1, min: 1, max: 1 });
  });

  it('excludes failed boards and keeps null metrics out of stats', () => {
    const failed = { ...record(3, 0, 0, null), error: 'boom' };
    const summary = summarize([record(1, 2, 4, 10), failed]);
    expect(summary.perPlayer['gold.within12']!.mean).toBe(3);
    // A resource neither side has stays null, never zero.
    expect(summary.perPlayer['boar.nearest']).toEqual({ mean: null, min: null, max: null });
  });

  it('ranks the worst seeds deterministically, pathless boards worst by path', () => {
    const records = [record(4, 1, 1, 30), record(2, 9, 1, 12), record(7, 2, 2, null), record(1, 1, 2, 40)];
    expect(worstSeeds(records, 'asymmetry').map(w => w.seed)).toEqual([2, 1, 4, 7]);
    expect(worstSeeds(records, 'pathLength').map(w => w.seed)).toEqual([7, 1, 4, 2]);
    expect(worstSeeds(records, 'asymmetry', 2)).toHaveLength(2);
  });

  it('is a pure function of its records', () => {
    const records = [record(1, 2, 4, 10), record(2, 6, 1, null)];
    expect(JSON.stringify(summarize(records))).toBe(JSON.stringify(summarize([...records].reverse())));
  });
});
