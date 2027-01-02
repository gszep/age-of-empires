import { describe, expect, it } from 'vitest';
import { createGame } from './game';
import { createArmyGame } from './army-scenario';
import { checksumState } from './checksum';
import { FALLBACK_RULES, OPEN_WATER_TERRAINS } from './data';
import { armyWalkSteps, cleanMask, maskWater, TERRAIN_WATER, TERRAIN_WATER_MEDIUM } from './mapgen';
import type { PlayerId } from './types';

/** Goldens were regenerated from the *pre-optimization* Batch 14 generator
 * (8724c26, Arabia v5) and then reproduced bit-identically by the optimized
 * hot loops below: every terrain/elevation/landId array and every placed
 * entity, relic and animal hashes the same before and after. Suites pin both
 * the current defaults (Arabia v5, Black Forest v4, Islands v2), the frozen
 * replay versions (v0-v4, grid-spawn 0), both victory modes, the baked
 * historical boards, and 2/3/4/5-seat army boards. Windsor's board alone was
 * re-dealt by #328 (fauna moved off the surveyed water onto land); every other
 * suite kept its hash through that change. */
const GOLDEN: Record<string, readonly string[]> = {
  'arabia-v5': [
    'd4be1088', 'e92d58ae', '18252165', '1e5083b1', 'b56be13e',
    'd71e6bd6', 'e0c32315', '65b263f7', '5f0d1774', '8fdc445d',
    '494c7f92', 'cc4c6d45', '74911e40', '6ff514e1', 'de4890cc',
    '1b844e4b', '1b5c1f26', 'b213d9d7', '808399f5', '9473b90b',
  ],
  'arabia-v5-regicide': [
    'bc75d87a', 'b8056227', '9e08490c', '5b0cec82', '6f281d56',
  ],
  'arabia-v1': [
    '0dbc8b8d', '58533d9f', 'e39ef7d1', '9288b60f', 'a67cc114',
  ],
  'arabia-v0': [
    '95b28010', 'd9c5f219', '34ec2bac', '00ed50c9', 'e06d1297',
  ],
  'arabia-v2': [
    '0dbc8b8d', '58533d9f', 'e39ef7d1',
  ],
  'arabia-v3': [
    '0dbc8b8d', '58533d9f', 'e39ef7d1',
  ],
  'arabia-v4': [
    '0dbc8b8d', '58533d9f', 'e39ef7d1',
  ],
  'arabia-grid0': [
    '259dfd38', 'f6bae482', 'ece03c20', '888ce5ea', '2bd7cd5e',
  ],
  'arabia-v1-grid0': [
    '259dfd38', 'f6bae482', 'ece03c20',
  ],
  'arabia-v0-grid0': [
    '4b0eae23', '234afbe0', '5fe16151',
  ],
  'black-forest-v5': [
    'fb946065', 'fdc33ba2', '8ebb09d3', '2ad27378', '20115dc5',
    'ab1ed6ad', 'f513788e', '0af004e8', '945395dc', '589a7597',
    '5eb9ff33', '8ee748cb', 'dd532052', '50097262', 'ef920d8f',
    '5d137ae6', '07189718', '8f389871', '10b3f5ef', '31f3b6ad',
  ],
  'black-forest-v5-regicide': [
    '8f5d6ef2', '5b3f5d03', 'fa24bc22',
  ],
  'black-forest-v4': [
    'a5d29922', '9af90ded', 'd3adbb2e', '408cbce7', '9ff938bc',
  ],
  'black-forest-v3': [
    'c5495737', '47d09e06', '484fca51', '6a8461ec', '6e9e292c',
  ],
  'black-forest-v0': [
    '211d7f34', 'd15c29db', '2edb1a82', '3dec9bd4', 'ed675dbf',
  ],
  'black-forest-v1': [
    '211d7f34', 'd15c29db', '2edb1a82',
  ],
  'black-forest-v2': [
    '211d7f34', 'd15c29db', '2edb1a82',
  ],
  'black-forest-grid0': [
    '1d441f47', 'e03b9b7e', 'ce89b707',
  ],
  'islands-v2': [
    '20e2b6df', '831b0a41', '4488b6b9', '4713591e', '6cfaab01',
    '3a5e129e', 'c5a47058', '1340f1ca', '44bb21c1', '69042104',
    '114dc827', '23bb82e9', '1dba79dd', 'c7a1df3a', '53fc0b64',
    '1cd52ecc', 'f0225893', '0a56d84e', '3a214ac7', 'af987168',
  ],
  'islands-v2-regicide': [
    'dab2a30a', '8dc15a5e', '3de7e4e0',
  ],
  'islands-v1': [
    '2306b3a4', '8827cd18', '89773257',
  ],
  'islands-v0': [
    '2306b3a4', '8827cd18', '89773257', '5355afcf', '1ee7ceb6',
  ],
  'islands-grid0': [
    '4a51e2a2', 'd38d6972', 'b3093732',
  ],
  'windsor': [
    '40e5511d', '09ef62cd', 'abbaca98',
  ],
  'windsor-regicide': [
    '9d65cdb2', '61921a98',
  ],
  'senlac': [
    '8dff0fc1', '1621184e', '39692366',
  ],
  'senlac-regicide': [
    '3fcc2648', '0b0dc3ca',
  ],
  'painted-proof': [
    '340eb783', '6dee021e', '0f633bd6',
  ],
  'painted-proof-regicide': [
    '0c2230ca', 'da220b8d',
  ],
  'army5-arabia': [
    '2c4f9bd0', '39b20880', 'b71aaa8f', '659b59d6', 'd4506866',
  ],
  'army5-black-forest': [
    'd4304877', '4eb3773e', 'e8469c68', 'd8f90720', 'ea8c2f63',
  ],
  'army5-black-forest-v4': [
    'f1c1fc0e', '098f69b0', '95a1654d', '7fb07ee1', '41b61f51',
  ],
  'army4-arabia': [
    '4a5bd0d6', '7f13d01d', '557408d2',
  ],
  'army3-arabia': [
    '5acf5d24', 'e44452a0', '42eda388',
  ],
  'army2-arabia': [
    'c0d2dbaa', 'e4ce0076',
  ],
  'army3-black-forest': [
    '9399fb20', '53b51f4a',
  ],
  'army3-black-forest-v4': [
    'ba268025', '68eb594f',
  ],
  'army2-black-forest': [
    'b59dc9a7', '15365d44',
  ],
  'army2-black-forest-v4': [
    '136059e2', 'c3aa74f5',
  ],
};

describe('bit-identical mapgen optimization parity across map types, versions, and seeds', () => {
  it('preserves exact checksumState hashes across every map type, mapgen version, victory mode, grid-spawn policy and seat count at the Batch 16 Format 20 + Arabia v5 / Black Forest v5 base', () => {
    const seats = (ids: number[], teams: number[]) =>
      ids.map((id, index) => ({
        id: id as PlayerId, team: teams[index], civ: FALLBACK_RULES.civilization.key,
      }));
    const seats5 = seats([1, 2, 3, 4, 5], [1, 1, 2, 2, 2]);
    const seats4 = seats([1, 2, 3, 4], [1, 1, 2, 2]);
    const seats3 = seats([1, 2, 3], [1, 1, 2]);
    const seats2 = seats([1, 2], [1, 2]);
    type Version = 0 | 1 | 2 | 3 | 4 | 5;
    const game = (map: string, mode: 'random-map' | 'regicide' = 'random-map',
      version?: Version, gridSpawn?: 0 | 1) =>
      (seed: number): string => {
        const s = createGame(seed, FALLBACK_RULES, undefined,
          map, mode, undefined, undefined, version, gridSpawn);
        // Pin Format 20 solidResourceVersion for this frozen Format-20 mapgen golden table.
        s.solidResourceVersion = 2;
        return checksumState(s);
      };
    const army = (roster: typeof seats5, map: 'arabia' | 'black-forest', mapgenVersion?: 4 | 5) =>
      (seed: number): string => {
        const s = createArmyGame(seed, FALLBACK_RULES, roster, {
          map, ...(mapgenVersion ? { mapgenVersion } : {}),
        });
        s.solidResourceVersion = 2;
        return checksumState(s);
      };
    const generators: [string, (seed: number) => string][] = [
      ['arabia-v5', game('arabia')],
      ['arabia-v5-regicide', game('arabia', 'regicide')],
      ['arabia-v1', game('arabia', 'random-map', 1)],
      ['arabia-v0', game('arabia', 'random-map', 0)],
      ['arabia-v2', game('arabia', 'random-map', 2)],
      ['arabia-v3', game('arabia', 'random-map', 3)],
      ['arabia-v4', game('arabia', 'random-map', 4)],
      ['arabia-grid0', game('arabia', 'random-map', undefined, 0)],
      ['arabia-v1-grid0', game('arabia', 'random-map', 1, 0)],
      ['arabia-v0-grid0', game('arabia', 'random-map', 0, 0)],
      ['black-forest-v5', game('black-forest')],
      ['black-forest-v5-regicide', game('black-forest', 'regicide')],
      ['black-forest-v4', game('black-forest', 'random-map', 4)],
      ['black-forest-v3', game('black-forest', 'random-map', 3)],
      ['black-forest-v0', game('black-forest', 'random-map', 0)],
      ['black-forest-v1', game('black-forest', 'random-map', 1)],
      ['black-forest-v2', game('black-forest', 'random-map', 2)],
      ['black-forest-grid0', game('black-forest', 'random-map', undefined, 0)],
      ['islands-v2', game('islands')],
      ['islands-v2-regicide', game('islands', 'regicide')],
      ['islands-v1', game('islands', 'random-map', 1)],
      ['islands-v0', game('islands', 'random-map', 0)],
      ['islands-grid0', game('islands', 'random-map', undefined, 0)],
      ['windsor', game('windsor')],
      ['windsor-regicide', game('windsor', 'regicide')],
      ['senlac', game('senlac')],
      ['senlac-regicide', game('senlac', 'regicide')],
      ['painted-proof', game('painted-proof')],
      ['painted-proof-regicide', game('painted-proof', 'regicide')],
      ['army5-arabia', army(seats5, 'arabia')],
      ['army5-black-forest', army(seats5, 'black-forest')],
      ['army5-black-forest-v4', army(seats5, 'black-forest', 4)],
      ['army4-arabia', army(seats4, 'arabia')],
      ['army3-arabia', army(seats3, 'arabia')],
      ['army2-arabia', army(seats2, 'arabia')],
      ['army3-black-forest', army(seats3, 'black-forest')],
      ['army3-black-forest-v4', army(seats3, 'black-forest', 4)],
      ['army2-black-forest', army(seats2, 'black-forest')],
      ['army2-black-forest-v4', army(seats2, 'black-forest', 4)],
    ];

    for (const [suite, run] of generators) {
      const expected = GOLDEN[suite];
      const actual = expected.map((_, index) => run(index + 1));
      expect(actual, suite).toEqual(expected);
    }
  }, 300_000);

  it('matches reference 2D Chebyshev dilation, mask cleaning, and no-corner-cutting walk BFS on synthetic grids', () => {
    const w = 32, h = 24;
    const terrainA: number[] = new Array(w * h).fill(TERRAIN_WATER);
    for (const idx of [0, 17, 5 * w + 12, 18 * w + 27, 23 * w + 31]) terrainA[idx] = 0;
    const terrainB = [...terrainA];
    maskWater(terrainA, w, h, 5);

    // Reference iterative 8-neighbour dilation for maskWater.
    let near = new Uint8Array(w * h);
    for (let i = 0; i < terrainB.length; i++) near[i] = OPEN_WATER_TERRAINS.has(terrainB[i]) ? 0 : 1;
    for (let step = 0; step < 5; step++) {
      const grown = new Uint8Array(near);
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        if (!near[y * w + x]) continue;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx, ny = y + dy;
          if (nx >= 0 && ny >= 0 && nx < w && ny < h) grown[ny * w + nx] = 1;
        }
      }
      near = grown;
    }
    for (let i = 0; i < terrainB.length; i++) {
      if (!near[i] && OPEN_WATER_TERRAINS.has(terrainB[i])) terrainB[i] = TERRAIN_WATER_MEDIUM;
    }
    expect(terrainA).toEqual(terrainB);

    // Clean mask parity including border pinholes and diagonal squeezes.
    const maskA = new Uint8Array(w * h);
    for (let i = 0; i < w * h; i++) maskA[i] = ((i * 73 + 19) % 5 === 0) ? 1 : 0;
    const maskB = new Uint8Array(maskA);
    const fillable = (x: number, y: number) => (x + y) % 7 !== 0;
    cleanMask(maskA, w, h, fillable);

    const at = (x: number, y: number) => x >= 0 && y >= 0 && x < w && y < h && maskB[y * w + x] === 1;
    let changed = true;
    while (changed) {
      changed = false;
      for (let pass = 0; pass < 2; pass++) {
        for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
          if (maskB[y * w + x]) continue;
          const n = at(x, y - 1), s = at(x, y + 1), west = at(x - 1, y), east = at(x + 1, y);
          let fill = false;
          if (pass === 0) fill = (n && s) || (west && east);
          else {
            const nw = at(x - 1, y - 1), ne = at(x + 1, y - 1), sw = at(x - 1, y + 1), se = at(x + 1, y + 1);
            fill =
              (nw && ((ne && !n) || (east && !ne) || (sw && !west) || (s && !sw) || (se && !s && !east)))
              || (ne && ((nw && !n) || (west && !nw) || (se && !east) || (s && !se) || (sw && !west && !s)))
              || (se && ((ne && !east) || (n && !ne) || (sw && !s) || (west && !sw) || (nw && !west && !n)))
              || (sw && ((nw && !west) || (n && !nw) || (se && !s) || (east && !se) || (ne && !east && !n)));
          }
          if (fill && fillable(x, y)) { maskB[y * w + x] = 1; changed = true; }
        }
      }
    }
    expect([...maskA]).toEqual([...maskB]);

    // Walk BFS parity with blocked obstacles against the reference implementation.
    maskA[6 * w + 6] = 0;
    const grid = { width: w, height: h, blocked: maskA };
    const home = { x: 4, y: 6 };
    const stepsA = armyWalkSteps(grid, home);
    const refSteps = new Int32Array(w * h).fill(-1);
    const seed = 6 * w + 6;
    refSteps[seed] = 0;
    const queue = [seed];
    for (let q = 0; q < queue.length; q++) {
      const tile = queue[q], x = tile % w, y = Math.floor(tile / w);
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const nx = x + dx, ny = y + dy, next = ny * w + nx;
        if (nx < 0 || nx >= w || ny < 0 || ny >= h || refSteps[next] !== -1) continue;
        if (dx && dy && (maskA[next] || maskA[tile + dx] || maskA[tile + dy * w])) continue;
        refSteps[next] = refSteps[tile] + 1;
        if (!maskA[next]) queue.push(next);
      }
    }
    expect(stepsA[seed]).toBe(0);
    expect([...stepsA]).toEqual([...refSteps]);
  });
});
