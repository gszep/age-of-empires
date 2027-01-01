import { describe, expect, it } from 'vitest';
import {
  asymmetryScore, metricAsymmetry, playerMetricPaths, summarize, worstSeeds,
  measureRoute, layoutSnapshot, variation, metricVariation, closestLayouts,
  armyBoardQuality, type ArmyBoardQuality,
  type KindQuality, type PlayerQuality, type QualityKind, type SeedQuality,
} from './map-quality';
import { addNode, createGame, placementLegal } from './game';
import { createArmyGame } from './army-scenario';
import { checksumState } from './checksum';
import { FALLBACK_RULES, groundAllows, restrictionOf } from './data';
import { isOpenWater, selectArabiaBiome, TERRAIN_BEACH, TERRAIN_WATER } from './mapgen';
import { seedFrom } from './random';
import { biomeOf } from '../view/scatter';
import { buildNavGrid } from './nav';
import type { GameState, PlayerId } from './types';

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

describe('five-seat army map quality across seeds (#374/#366)', () => {
  /** The canonical 2v3: seats 1-2 allied against seats 3-5. */
  const fiveSeats = () => [1, 2, 3, 4, 5].map(id => ({
    id: id as PlayerId, team: id <= 2 ? 1 : 2, civ: FALLBACK_RULES.civilization.key,
  }));

  /** The task's own gates, per seed: fair clearance between Town Centers,
   * walkable routes to every seat, and the named starting resources present
   * for every seat on the generated board. */
  const gates = (quality: ArmyBoardQuality, label: string): void => {
    expect(quality.error, label).toBeNull();
    expect(quality.minSeparation, label).toBeGreaterThanOrEqual(45);
    expect(quality.routes.every(route => route.exists && (route.steps ?? 0) > 0), label).toBe(true);
    expect(quality.routes, label).toHaveLength(4);
    expect(quality.seats.map(s => s.seat), label).toEqual([1, 2, 3, 4, 5]);
    for (const seat of quality.seats) {
      const where = `${label} seat ${seat.seat}`;
      expect(seat.kinds.berries.within20, `${where} forage`).toBe(6);
      expect(seat.kinds.gold.within30, `${where} gold`).toBeGreaterThanOrEqual(7);
      expect(seat.kinds.stone.within30, `${where} stone`).toBeGreaterThanOrEqual(5);
      expect(seat.kinds.sheep.within20, `${where} sheep`).toBeGreaterThanOrEqual(4);
      expect(seat.kinds.boar.within30, `${where} boar`).toBe(2);
      expect(seat.kinds.deer.within30, `${where} deer`).toBe(4);
      expect(seat.forestEdge ?? Infinity, `${where} wood`).toBeLessThanOrEqual(34);
      // Secondary groups may be farther out, but not lost or shared.
      expect(seat.kinds, where).toMatchObject({
        gold: { reachable: 15 }, stone: { reachable: 9 }, sheep: { reachable: 8 },
      });
    }
  };

  it('credits only the closer seat, rejects sealed work faces and does not count a long detour as nearby', () => {
    const state = createArmyGame(1, FALLBACK_RULES, fiveSeats().slice(1, 3));
    state.entities = state.entities.filter(e => e.owner !== 0);
    // The two east-side villager spawns are now 52 tiles apart.
    for (const e of state.entities) if (e.owner === 3) e.position.y -= 32;
    addNode(state, 'gold', { x: 60.5, y: 45.5 }); // within 30 of both, nearer seat 3
    addNode(state, 'berries', { x: 70.5, y: 18.5 });
    const open = armyBoardQuality(state);
    expect(open.seats.map(s => s.kinds.gold.within30)).toEqual([0, 1]);
    expect(open.seats[0].kinds.berries.within20).toBe(1);
    expect(open.routes[0].exists).toBe(true);
    // Replace the cached terrain array. Walking around the water still
    // reaches the berries, but they no longer qualify as opening food.
    state.terrain = state.terrain.map((id, i) =>
      i % state.width === 65 && Math.floor(i / state.width) < 41 ? TERRAIN_WATER : id);
    expect(armyBoardQuality(state).seats[0].kinds.berries).toMatchObject({ reachable: 1, within20: 0 });
    state.terrain = state.terrain.map((_, i) => Math.floor(i / state.width) === 54 ? TERRAIN_WATER : 0);
    for (const [dx, dy] of [[1, 0], [0, -1], [-1, 0], [0, 1]]) {
      addNode(state, 'tree', { x: 70.5 + dx, y: 18.5 + dy });
    }
    const sealed = armyBoardQuality(state);
    expect(sealed.routes[0].exists).toBe(false);
    expect(sealed.seats[0].kinds.berries).toMatchObject({ nearest: null, reachable: 0, within20: 0 });
    // The nearer seat cannot reach the gold; do not reassign it to seat 2.
    expect(sealed.seats.map(s => s.kinds.gold.within30)).toEqual([0, 0]);
  });

  const checkArabia = (state: GameState) => {
    expect(state.mapgenVersion).toBe(5);
    const b = selectArabiaBiome({ seed: seedFrom(state.matchSeed ^ 0x5ee_d1) });
    expect(biomeOf(state)).toEqual(b);
    const allowed = new Set([1, 2, b.base, b.blendA, b.blendB, b.blendC, b.blendD,
      b.forest, b.forestVariationA, b.forestVariationB, b.forestBlend, b.stragglerForest, b.stragglerForestVariation]);
    expect([...new Set(state.terrain)].filter(id => !allowed.has(id)), b.name).toEqual([]);
    expect(state.terrain).toContain(b.base);
  };

  it('keeps the rolled quicksand biome without putting a TC or deer on forbidden terrain', () => {
    for (const seed of [23, 30]) {
      const state = createArmyGame(seed, FALLBACK_RULES, fiveSeats(), { map: 'arabia' });
      checkArabia(state);
      expect(state.terrain).toContain(46);
      const empty = { ...state, entities: state.entities.filter(e => e.kind !== 'town-center') };
      for (const e of state.entities) {
        if (e.kind === 'town-center') expect(placementLegal(empty, e.kind, e.position, 'x', e.owner).ok).toBe(true);
        if (e.kind === 'deer') {
          const tile = Math.floor(e.position.y) * state.width + Math.floor(e.position.x);
          expect(groundAllows(state.rules, restrictionOf(state.rules, e), state.terrain[tile])).toBe(true);
        }
      }
    }
  });

  const seedsOneToTwenty = (map: 'arabia' | 'black-forest'): void => {
    const layouts = new Set<string>();
    const separations: number[] = [];
    let wetForestSeeds = 0;
    let dryForestSeeds = 0;
    for (let seed = 1; seed <= 20; seed++) {
      const state = createArmyGame(seed, FALLBACK_RULES, fiveSeats(), { map });
      const quality = armyBoardQuality(state);
      const label = `${map} seed ${seed}`;
      gates(quality, label);
      const trees = state.entities.filter(e => e.node === 'tree');
      // Final counts include cleanup and stragglers, less ponds/roads.
      // On Black Forest exclude the background wall outside player lands.
      if (map === 'arabia') {
        checkArabia(state);
        expect(trees.length, label).toBeGreaterThanOrEqual(5 * 460);
        for (const seat of quality.seats) expect(seat.kinds.straggler.within12, label).toBeGreaterThanOrEqual(5);
      } else {
        expect(state.mapgenVersion).toBe(5);
        const inClearing = trees.filter(e =>
          state.landIds![Math.floor(e.position.y) * state.width + Math.floor(e.position.x)] > 0);
        expect(inClearing.length, label).toBeGreaterThanOrEqual(5 * 128);
        expect(trees.length, label).toBeGreaterThan(state.terrain.length / 2);
        for (const seat of quality.seats) expect(seat.kinds.straggler.within12, label).toBeGreaterThanOrEqual(5);
        // Black Forest v5 clearing ponds: flat elevation-0 water & 1-tile skirt + cardinal shore-fish per seat.
        const waterBySeat = [0, 0, 0, 0, 0];
        let totalWater = 0;
        for (let y = 0; y < state.height; y++) for (let x = 0; x < state.width; x++) {
          const i = y * state.width + x;
          if (!isOpenWater(state.terrain[i])) continue;
          totalWater++;
          const lid = state.landIds![i];
          if (lid >= 1 && lid <= 5) waterBySeat[lid - 1]++;
          for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
            const nx = x + dx, ny = y + dy;
            if (nx >= 0 && ny >= 0 && nx < state.width && ny < state.height) {
              expect(state.elevation[ny * state.width + nx], `${label} flat pond skirt (${nx},${ny})`).toBe(0);
            }
          }
        }
        const shoreFish = state.entities.filter(e => e.node === 'shore-fish');
        if (totalWater > 0) {
          wetForestSeeds++;
          expect(state.terrain, `${label} pond beach`).toContain(TERRAIN_BEACH);
          for (let seatIdx = 0; seatIdx < 5; seatIdx++) {
            expect(waterBySeat[seatIdx], `${label} seat ${seatIdx + 1} pond`).toBeGreaterThanOrEqual(48);
            const seatFish = shoreFish.filter(f =>
              state.landIds![Math.floor(f.position.y) * state.width + Math.floor(f.position.x)] === seatIdx + 1);
            expect(seatFish.length, `${label} seat ${seatIdx + 1} shore-fish`).toBeGreaterThanOrEqual(2);
          }
        } else {
          dryForestSeeds++;
          expect(shoreFish.length, `${label} no fish without water`).toBe(0);
        }
      }
      separations.push(quality.minSeparation);
      layouts.add(layoutSnapshot(state).starts);
    }
    // Start variety: different seeds rotate the arcs, so no single fixed
    // layout repeats across the batch.
    expect(layouts.size).toBeGreaterThanOrEqual(12);
    expect(Math.min(...separations)).toBeGreaterThanOrEqual(45);
    expect(Math.max(...separations)).toBeGreaterThan(Math.min(...separations));
    if (map === 'black-forest') {
      expect(wetForestSeeds).toBeGreaterThanOrEqual(5);
      expect(dryForestSeeds).toBeGreaterThanOrEqual(5);
    }
  };

  it('keeps Arabia five-seat starts separated, resourced, connected and varied across seeds 1-20',
    () => seedsOneToTwenty('arabia'), 300_000);

  it('keeps Black Forest v5 five-seat starts separated, resourced, connected, ponded and varied across seeds 1-20',
    () => seedsOneToTwenty('black-forest'), 300_000);

  it('deals deterministic five-seat boards per seed on both army maps', () => {
    for (const map of ['arabia', 'black-forest'] as const) {
      expect(checksumState(createArmyGame(5, FALLBACK_RULES, fiveSeats(), { map })))
        .toBe(checksumState(createArmyGame(5, FALLBACK_RULES, fiveSeats(), { map })));
      expect(checksumState(createArmyGame(6, FALLBACK_RULES, fiveSeats(), { map })))
        .not.toBe(checksumState(createArmyGame(5, FALLBACK_RULES, fiveSeats(), { map })));
    }
  }, 120_000);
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
