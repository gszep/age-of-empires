import { describe, expect, it } from 'vitest';
import { createGame, stepGame } from './game';
import { checksumState } from './checksum';
import { createReplayGame, validRecordedMapgen } from './replay';
import { isOpenWater, TERRAIN_BEACH } from './mapgen';
import { buildNavGrid, findPath } from './nav';
import { interpolatedElevationAt } from '../view/world';
import { MATCH_FORMAT_VERSION } from '../protocol/types';
import type { Entity, GameState } from './types';

const tileOf = (s: GameState, e: Entity) => Math.floor(e.position.y) * s.width + Math.floor(e.position.x);

/** Cardinal flood fill over walkable tiles (no diagonal corner cutting). */
function cardinalDistances(s: GameState, from: Entity): Int32Array {
  const grid = buildNavGrid(s);
  const dist = new Int32Array(s.terrain.length).fill(-1);
  const start = tileOf(s, from);
  expect(grid.blocked[start]).toBe(0);
  dist[start] = 0;
  const queue = [start];
  for (let i = 0; i < queue.length; i++) {
    const tile = queue[i], x = tile % s.width, y = Math.floor(tile / s.width);
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const nx = x + dx, ny = y + dy, next = ny * s.width + nx;
      if (nx < 0 || ny < 0 || nx >= s.width || ny >= s.height || grid.blocked[next] || dist[next] >= 0) continue;
      dist[next] = dist[tile] + 1;
      queue.push(next);
    }
  }
  return dist;
}

/** Count distinct contiguous walkable openings crossing the vertical centreline. */
function centrelineChokepoints(s: GameState): { count: number; openY: number[] } {
  const grid = buildNavGrid(s);
  const cx = Math.floor(s.width / 2);
  const openY: number[] = [];
  for (let y = 0; y < s.height; y++) {
    if (!grid.blocked[y * s.width + cx]) openY.push(y);
  }
  let count = 0;
  for (let i = 0; i < openY.length; i++) {
    if (i === 0 || openY[i] > openY[i - 1] + 1) count++;
  }
  return { count, openY };
}

describe('Black Forest v5 multi-seed quality (seeds 1..24, #366)', () => {
  it('deals curvy 1-2 chokepoint lanes, flat elevation-0 ponds, gentle hills, stragglers & fair resources across seeds 1..24', () => {
    const crossingSignatures = new Set<string>();
    const startPairs = new Set<string>();
    let wetSeeds = 0;
    let drySeeds = 0;
    let pondsVerified = 0;

    for (let seed = 1; seed <= 24; seed++) {
      const s = createGame(seed, undefined, undefined, 'black-forest');
      const label = `seed ${seed}`;
      expect(s.mapgenVersion, label).toBe(5);

      // 1. Varied 180°-rotated starts & curvy organic lanes (1-2 chokepoints).
      const tcs = [1, 2].map(owner => s.entities.find(e => e.kind === 'town-center' && e.owner === owner)!);
      const [tc1, tc2] = tcs;
      expect(tc2.position, `${label} rotated TC`).toEqual({ x: s.width - tc1.position.x, y: s.height - tc1.position.y });
      startPairs.add(`${tc1.position.x},${tc1.position.y}`);

      const v1 = s.entities.find(e => e.kind === 'villager' && e.owner === 1)!;
      const v2 = s.entities.find(e => e.kind === 'villager' && e.owner === 2)!;
      const dist = cardinalDistances(s, v1);
      expect(dist[tileOf(s, v2)], `${label} connected TC lane`).toBeGreaterThan(0);

      const { count: chokepoints, openY } = centrelineChokepoints(s);
      expect(chokepoints, `${label} chokepoint count`).toBeGreaterThanOrEqual(1);
      expect(chokepoints, `${label} chokepoint count`).toBeLessThanOrEqual(2);
      crossingSignatures.add(openY.join(','));

      const path = findPath(buildNavGrid(s), v1.position, v2.position)!;
      expect(path.length, `${label} path`).toBeGreaterThan(0);
      const [a, b] = [v1.position, v2.position];
      const maxDeviation = Math.max(...path.map(p =>
        Math.abs((b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x)) / Math.hypot(b.x - a.x, b.y - a.y)));
      expect(maxDeviation, `${label} curvy lane deviation`).toBeGreaterThan(2.5);

      // 2. Flat elevation-0 forest ponds (no tilted water or elevated beach skirts!).
      let waterTiles = 0;
      for (let y = 0; y < s.height; y++) {
        for (let x = 0; x < s.width; x++) {
          const i = y * s.width + x;
          if (!isOpenWater(s.terrain[i])) continue;
          waterTiles++;
          expect(s.elevation[i], `${label} water elevation at ${x},${y}`).toBe(0);
          for (const [cx, cy] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
            expect(interpolatedElevationAt(s, x + cx, y + cy), `${label} water corner (${x + cx},${y + cy})`).toBe(0);
          }
          for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
              const nx = x + dx, ny = y + dy;
              if (nx < 0 || ny < 0 || nx >= s.width || ny >= s.height) continue;
              expect(s.elevation[ny * s.width + nx], `${label} pond skirt at ${nx},${ny}`).toBe(0);
            }
          }
        }
      }
      const fish = s.entities.filter(e => e.node === 'shore-fish');
      if (waterTiles > 0) {
        wetSeeds++;
        pondsVerified++;
        expect(waterTiles, `${label} paired pond tiles`).toBeGreaterThanOrEqual(96);
        expect(s.terrain, `${label} pond beach`).toContain(TERRAIN_BEACH);
        expect(fish.length, `${label} paired shore fish`).toBeGreaterThanOrEqual(2);
      } else {
        drySeeds++;
        expect(fish.length, `${label} no fish without water`).toBe(0);
      }

      // 3. Gentle hill terrain: present, smooth 1-level steps, flat TCs, varied ground terrains.
      const elevated = s.elevation.filter(e => e > 0).length;
      expect(elevated, `${label} elevated tiles`).toBeGreaterThan(0);
      expect(Math.max(...s.elevation), `${label} max elevation`).toBeLessThanOrEqual(5);
      expect(new Set(s.terrain).size, `${label} terrain variety`).toBeGreaterThanOrEqual(7);
      for (const tc of tcs) {
        expect(s.elevation[Math.floor(tc.position.y) * s.width + Math.floor(tc.position.x)], `${label} flat TC`).toBe(0);
      }
      for (let y = 0; y < s.height; y++) {
        for (let x = 0; x < s.width; x++) {
          const e = s.elevation[y * s.width + x];
          if (x + 1 < s.width) expect(Math.abs(e - s.elevation[y * s.width + x + 1])).toBeLessThanOrEqual(1);
          if (y + 1 < s.height) expect(Math.abs(e - s.elevation[(y + 1) * s.width + x])).toBeLessThanOrEqual(1);
        }
      }

      // 4. TC stragglers & fair 180°-rotated starting resources.
      const trees = s.entities.filter(e => e.node === 'tree');
      for (const tc of tcs) {
        const stragglers = trees.filter(t => Math.hypot(t.position.x - tc.position.x, t.position.y - tc.position.y) <= 10);
        expect(stragglers.length, `${label} TC stragglers`).toBe(5);
      }
      const counts: Record<string, number> = {};
      for (const e of s.entities) {
        const k = e.node ?? e.kind;
        if (['berries', 'gold', 'stone', 'sheep', 'boar', 'deer'].includes(k)) {
          counts[k] = (counts[k] ?? 0) + 1;
        }
      }
      expect(counts, `${label} fair starting quotas`).toEqual({
        berries: 12,
        gold: 30,
        stone: 18,
        sheep: 16,
        boar: 4,
        deer: 8,
      });
    }

    // Batch variety across 24 seeds.
    expect(startPairs.size).toBeGreaterThanOrEqual(20);
    expect(crossingSignatures.size).toBeGreaterThanOrEqual(12);
    expect(wetSeeds).toBeGreaterThanOrEqual(6);
    expect(drySeeds).toBeGreaterThanOrEqual(6);
    expect(pondsVerified).toBe(wetSeeds);
  }, 60_000);

  it('eliminates tilted pond water on seeds 11 and 52 while keeping v4 bit-identical', () => {
    for (const seed of [11, 52]) {
      const v4 = createGame(seed, undefined, undefined, 'black-forest', undefined, undefined, undefined, 4);
      const v5 = createGame(seed, undefined, undefined, 'black-forest', undefined, undefined, undefined, 5);
      expect(v4.mapgenVersion).toBe(4);
      expect(v5.mapgenVersion).toBe(5);
      // Confirm v4 had elevated skirt tiles on these regression seeds.
      let v4TiltedCorners = 0;
      let v5TiltedCorners = 0;
      for (let y = 0; y < v5.height; y++) {
        for (let x = 0; x < v5.width; x++) {
          const i = y * v5.width + x;
          if (isOpenWater(v4.terrain[i])) {
            for (const [cx, cy] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
              if (interpolatedElevationAt(v4, x + cx, y + cy) !== 0) v4TiltedCorners++;
            }
          }
          if (isOpenWater(v5.terrain[i])) {
            for (const [cx, cy] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
              if (interpolatedElevationAt(v5, x + cx, y + cy) !== 0) v5TiltedCorners++;
            }
          }
        }
      }
      expect(v4TiltedCorners, `v4 seed ${seed} tilted corners`).toBeGreaterThan(0);
      expect(v5TiltedCorners, `v5 seed ${seed} tilted corners`).toBe(0);
      // Determinism of v5.
      expect(checksumState(v5)).toBe(checksumState(createGame(seed, undefined, undefined, 'black-forest')));
    }
  });
});

describe('Black Forest v5 replay & historical compatibility', () => {
  it('preserves bit-identical historical records without mapgenVersion and v4 records', () => {
    // Marker-less v14 Black Forest stays on v3.
    const legacy = createReplayGame({
      version: 14, seed: 7, map: 'black-forest', civilizations: { 1: 'open', 2: 'open' },
    });
    expect(legacy.mapgenVersion).toBe(3);
    expect(checksumState(legacy)).toBe('2ee443e5');

    // Recorded v4 (including seed 11) stays bit-identical to explicit createGame(..., 4).
    const v4Direct = createGame(11, undefined, undefined, 'black-forest', undefined, undefined, undefined, 4);
    const v4Replay = createReplayGame({
      version: MATCH_FORMAT_VERSION, seed: 11, map: 'black-forest',
      mapgenVersion: 4, civilizations: { 1: 'open', 2: 'open' },
    });
    expect(v4Replay.mapgenVersion).toBe(4);
    expect(checksumState(v4Replay)).toBe(checksumState(v4Direct));

    // Recorded v5 replays bit-identically and survives JSON continuation.
    const v5Direct = createGame(11, undefined, undefined, 'black-forest');
    const v5Replay = createReplayGame({
      version: MATCH_FORMAT_VERSION, seed: 11, map: 'black-forest',
      mapgenVersion: 5, civilizations: { 1: 'open', 2: 'open' },
    });
    expect(v5Replay.mapgenVersion).toBe(5);
    expect(checksumState(v5Replay)).toBe(checksumState(v5Direct));

    const restored = JSON.parse(JSON.stringify(v5Replay)) as GameState;
    for (let i = 0; i < 20; i++) {
      stepGame(v5Replay);
      stepGame(restored);
    }
    expect(checksumState(restored)).toBe(checksumState(v5Replay));
  });

  it('enforces validRecordedMapgen boundaries for v4 and v5', () => {
    expect(validRecordedMapgen({ version: 19, map: 'black-forest', mapgenVersion: 5 })).toBe(true);
    expect(validRecordedMapgen({ version: 18, map: 'black-forest', mapgenVersion: 5 })).toBe(false);
    expect(validRecordedMapgen({ version: 19, map: 'arabia', mapgenVersion: 5 })).toBe(true);
    expect(validRecordedMapgen({ version: 17, map: 'arabia', mapgenVersion: 5 })).toBe(false);
    expect(validRecordedMapgen({ version: 19, map: 'islands', mapgenVersion: 5 })).toBe(false);
    expect(validRecordedMapgen({ version: 15, map: 'black-forest', mapgenVersion: 4 })).toBe(true);
    expect(validRecordedMapgen({ version: 14, map: 'black-forest', mapgenVersion: 4 })).toBe(false);
    expect(validRecordedMapgen({ version: 19, map: 'black-forest', mapgenVersion: undefined })).toBe(true);
  });
});
