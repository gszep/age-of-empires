import { describe, expect, it } from 'vitest';
import { createGame, stepGame } from './game';
import { createArmyGame } from './army-scenario';
import { createReplayGame, validRecordedMapgen } from './replay';
import { checksumState } from './checksum';
import { FALLBACK_RULES } from './data';
import { ARABIA, ARABIA_V5, descriptorForMapgen, isOpenWater, TERRAIN_BEACH, TERRAIN_WATER } from './mapgen';
import { isEntityVisible } from './visibility';
import { biomeOf } from '../view/scatter';
import { MATCH_FORMAT_VERSION } from '../protocol/types';
import type { Entity, GameState, PlayerId } from './types';

const dist = (a: { x: number; y: number }, b: { x: number; y: number }) => Math.hypot(a.x - b.x, a.y - b.y);

function playerHalfEntities(state: GameState, player: 1 | 2): Entity[] {
  return state.entities.filter(e => player === 1 ? e.position.x < state.width / 2 : e.position.x >= state.width / 2);
}

describe('Arabia v5 calibration (#398, #399, #401)', () => {
  it('selects ARABIA_V5 by default for new Arabia matches while keeping ARABIA frozen for v1', () => {
    expect(descriptorForMapgen(ARABIA, undefined)).toBe(ARABIA);
    expect(descriptorForMapgen(ARABIA, 1)).toBe(ARABIA);
    expect(descriptorForMapgen(ARABIA, 5)).toBe(ARABIA_V5);

    const v5 = createGame(2989336821, FALLBACK_RULES, undefined, 'arabia');
    const v1 = createGame(2989336821, FALLBACK_RULES, undefined, 'arabia', undefined, undefined, undefined, 1);
    expect(v5.mapgenVersion).toBe(5);
    expect(v1.mapgenVersion).toBe(1);
    expect(biomeOf(v5)).toEqual(biomeOf(v1));
    expect(checksumState(v5)).not.toBe(checksumState(v1));
  });

  it('places 5 visible TC stragglers, closer 3-clump woodlines, and DE-calibrated starting distances on playtest seed 2989336821', () => {
    const state = createGame(2989336821, FALLBACK_RULES, undefined, 'arabia');
    const v1 = createGame(2989336821, FALLBACK_RULES, undefined, 'arabia', undefined, undefined, undefined, 1);
    const tc1 = state.entities.find(e => e.kind === 'town-center' && e.owner === 1)!;

    const p1 = playerHalfEntities(state, 1);
    const trees = p1.filter(e => e.node === 'tree');
    const stragglers = trees.filter(t => dist(t.position, tc1.position) < 10);
    expect(stragglers).toHaveLength(5);
    for (const tree of stragglers) {
      expect(dist(tree.position, tc1.position)).toBeGreaterThanOrEqual(5);
      expect(dist(tree.position, tc1.position)).toBeLessThanOrEqual(8.5);
      expect(isEntityVisible(state, 1, tree)).toBe(true);
    }

    // Woodline trees (excluding lone stragglers) start within ~11-15 tiles, with ~200+ more trees than v1.
    const woodTrees = trees.filter(t => trees.some(o => o !== t && dist(o.position, t.position) < 1.5));
    const nearestWood = Math.min(...woodTrees.map(t => dist(t.position, tc1.position)));
    expect(nearestWood).toBeGreaterThanOrEqual(11.5);
    expect(nearestWood).toBeLessThanOrEqual(15.5);
    expect(state.entities.filter(e => e.node === 'tree').length)
      .toBeGreaterThan(v1.entities.filter(e => e.node === 'tree').length + 250);

    // Starting 4 sheep spawn near 8 tiles (vs 12.35+ in v1), plus 2x2 extra sheep farther out.
    const sheepDists = p1.filter(e => e.kind === 'sheep').map(e => dist(e.position, tc1.position)).sort((a, b) => a - b);
    expect(sheepDists).toHaveLength(8);
    expect(sheepDists[0]).toBeLessThanOrEqual(10.5);
    expect(sheepDists[3]).toBeLessThanOrEqual(12);
    expect(sheepDists[4]).toBeGreaterThanOrEqual(19.5);

    // Primary forage (12), primary gold (12), primary stone (16) sit near their DE rings instead of 18-22 box corners.
    const berryDists = p1.filter(e => e.node === 'berries').map(e => dist(e.position, tc1.position)).sort((a, b) => a - b);
    const goldDists = p1.filter(e => e.node === 'gold').map(e => dist(e.position, tc1.position)).sort((a, b) => a - b);
    const stoneDists = p1.filter(e => e.node === 'stone').map(e => dist(e.position, tc1.position)).sort((a, b) => a - b);
    expect(berryDists).toHaveLength(6);
    expect(berryDists[0]).toBeGreaterThanOrEqual(10.5);
    expect(berryDists[0]).toBeLessThanOrEqual(13.5);
    expect(goldDists).toHaveLength(15);
    expect(goldDists[0]).toBeGreaterThanOrEqual(10.5);
    expect(goldDists[0]).toBeLessThanOrEqual(14.5);
    expect(stoneDists).toHaveLength(9);
    expect(stoneDists[0]).toBeGreaterThanOrEqual(14.5);
    expect(stoneDists[0]).toBeLessThanOrEqual(17.5);
  });

  it('maintains stragglers, resource quotas, spacing, level pond skirts, and tree-ringed ponds across 24 seeds', () => {
    let pondsChecked = 0;
    for (let seed = 1; seed <= 24; seed++) {
      const state = createGame(seed, FALLBACK_RULES, undefined, 'arabia');
      const tc1 = state.entities.find(e => e.kind === 'town-center' && e.owner === 1)!;
      const p1 = playerHalfEntities(state, 1);

      const stragglers = p1.filter(e => e.node === 'tree' && dist(e.position, tc1.position) < 11);
      expect(stragglers.length, `seed ${seed} stragglers`).toBeGreaterThanOrEqual(5);
      for (let i = 0; i < 5; i++) {
        for (let j = i + 1; j < 5; j++) {
          expect(dist(stragglers[i].position, stragglers[j].position), `seed ${seed} straggler spacing`).toBeGreaterThanOrEqual(3.99);
        }
      }

      expect(p1.filter(e => e.node === 'berries'), `seed ${seed} berries`).toHaveLength(6);
      expect(p1.filter(e => e.node === 'gold'), `seed ${seed} gold`).toHaveLength(15);
      expect(p1.filter(e => e.node === 'stone'), `seed ${seed} stone`).toHaveLength(9);
      expect(p1.filter(e => e.kind === 'sheep'), `seed ${seed} sheep`).toHaveLength(8);
      const boars = p1.filter(e => e.kind === 'boar');
      expect(boars, `seed ${seed} boars`).toHaveLength(2);
      expect(dist(boars[0].position, boars[1].position), `seed ${seed} boar spacing`).toBeGreaterThanOrEqual(14);
      expect(p1.filter(e => e.kind === 'deer'), `seed ${seed} deer`).toHaveLength(4);

      // Every open-water tile and its 8 neighbours must stay at elevation 0 (zero tilted water vertices),
      // and every pond beach tile must stay enclosed by trees/beach/water rather than spilling into open ground.
      const treeTiles = new Set(
        state.entities.filter(e => e.node === 'tree')
          .map(e => Math.floor(e.position.y) * state.width + Math.floor(e.position.x)),
      );
      for (let y = 0; y < state.height; y++) {
        for (let x = 0; x < state.width; x++) {
          if (!isOpenWater(state.terrain[y * state.width + x])) continue;
          pondsChecked++;
          for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
              const nx = x + dx, ny = y + dy;
              if (nx < 0 || ny < 0 || nx >= state.width || ny >= state.height) continue;
              const nIdx = ny * state.width + nx;
              expect(state.elevation[nIdx], `seed ${seed} pond skirt elevation at ${nx},${ny}`).toBe(0);
              if (state.terrain[nIdx] === TERRAIN_BEACH) {
                for (let by = -1; by <= 1; by++) {
                  for (let bx = -1; bx <= 1; bx++) {
                    const mx = nx + bx, my = ny + by;
                    if (mx < 0 || my < 0 || mx >= state.width || my >= state.height) continue;
                    const mIdx = my * state.width + mx;
                    const mt = state.terrain[mIdx];
                    expect(
                      mt === TERRAIN_WATER || mt === TERRAIN_BEACH || treeTiles.has(mIdx),
                      `seed ${seed} pond beach at ${nx},${ny} touches unwooded ground ${mt} at ${mx},${my}`,
                    ).toBe(true);
                  }
                }
              }
            }
          }
        }
      }
    }
    expect(pondsChecked).toBeGreaterThan(200);
  });

  it('scales global neutral forest by board area on 2-seat 200x200 army Arabia boards', () => {
    const civ = FALLBACK_RULES.civilization.key;
    const seats = [
      { id: 1 as PlayerId, team: 1, civ },
      { id: 2 as PlayerId, team: 2, civ },
    ];
    const army2 = createArmyGame(2989336821, FALLBACK_RULES, seats, { map: 'arabia' });
    expect(army2.mapgenVersion).toBe(5);
    const trees = army2.entities.filter(e => e.node === 'tree');
    // Area-scaled 200x200 neutral forest (~2,556) + 2x210 player woods + stragglers -> ~2,900+ trees (was 998).
    expect(trees.length).toBeGreaterThan(2600);
    for (const tc of army2.entities.filter(e => e.kind === 'town-center')) {
      const stragglers = trees.filter(t => dist(t.position, tc.position) < 11);
      expect(stragglers.length).toBeGreaterThanOrEqual(5);
    }
  });

  it('preserves byte-identical v1 replays when mapgenVersion is absent', () => {
    const civs = { 1: FALLBACK_RULES.civilization.key, 2: FALLBACK_RULES.civilization.key };
    const v1Direct = createGame(42, FALLBACK_RULES, undefined, 'arabia', undefined, undefined, undefined, 1);
    const replayedV1 = createReplayGame({ version: MATCH_FORMAT_VERSION, seed: 42, civilizations: civs }, FALLBACK_RULES);
    expect(replayedV1.mapgenVersion).toBe(1);
    expect(checksumState(replayedV1)).toBe(checksumState(v1Direct));
    for (let i = 0; i < 20; i++) { stepGame(v1Direct); stepGame(replayedV1); }
    expect(checksumState(replayedV1)).toBe(checksumState(v1Direct));
  });

  it('refuses mapgenVersion 5 records below the format the generation lands in', () => {
    const civs = { 1: FALLBACK_RULES.civilization.key, 2: FALLBACK_RULES.civilization.key };
    // Arabia v5 lands after Batch 12's format 18, so no real format-16 or
    // format-17 record can carry the marker. 16 is in the version union on
    // every tree this source is checked on; a pre-18 current format cannot
    // record its own v5 matches, which is exactly what this asserts on the
    // pre-integration base, and stays true after the merge.
    expect(validRecordedMapgen({ version: 16, map: 'arabia', mapgenVersion: 5 })).toBe(false);
    expect(validRecordedMapgen({ version: MATCH_FORMAT_VERSION, mapgenVersion: 5 }))
      .toBe(MATCH_FORMAT_VERSION >= 18);
    expect(validRecordedMapgen({ version: MATCH_FORMAT_VERSION, map: 'islands', mapgenVersion: 5 })).toBe(false);
    expect(validRecordedMapgen({ version: 18, map: 'black-forest', mapgenVersion: 5 })).toBe(false);
    expect(validRecordedMapgen({ version: MATCH_FORMAT_VERSION, map: 'black-forest', mapgenVersion: 5 }))
      .toBe(MATCH_FORMAT_VERSION >= 19);
    expect(() => createReplayGame({ version: 16, seed: 42, mapgenVersion: 5, civilizations: civs }, FALLBACK_RULES)).toThrow();
    expect(() => createReplayGame({ version: MATCH_FORMAT_VERSION, seed: 42, map: 'islands', mapgenVersion: 5, civilizations: civs }, FALLBACK_RULES)).toThrow();
  });

  it.skipIf(MATCH_FORMAT_VERSION < 18)('replays mapgenVersion 5 on Arabia at the current format', () => {
    const civs = { 1: FALLBACK_RULES.civilization.key, 2: FALLBACK_RULES.civilization.key };
    expect(validRecordedMapgen({ version: MATCH_FORMAT_VERSION, mapgenVersion: 5 })).toBe(true);
    expect(validRecordedMapgen({ version: MATCH_FORMAT_VERSION, map: 'arabia', mapgenVersion: 5 })).toBe(true);
    const v5Direct = createGame(2989336821, FALLBACK_RULES, undefined, 'arabia');
    const replayedV5 = createReplayGame(
      { version: MATCH_FORMAT_VERSION, seed: 2989336821, mapgenVersion: 5, civilizations: civs },
      FALLBACK_RULES,
    );
    expect(replayedV5.mapgenVersion).toBe(5);
    expect(checksumState(replayedV5)).toBe(checksumState(v5Direct));
    for (let i = 0; i < 20; i++) { stepGame(v5Direct); stepGame(replayedV5); }
    expect(checksumState(replayedV5)).toBe(checksumState(v5Direct));
  });
});
