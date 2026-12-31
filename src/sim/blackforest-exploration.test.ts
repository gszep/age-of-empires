/**
 * Issue #366 baseline: Black Forest v3 on standard seeds.
 * Seeds: 7, 42, 352, 1213 reproduce the problem per issue report.
 * Captures: terrain distribution, starting tree count, corridor forest coverage.
 */

import { it, expect } from 'vitest';
import { FALLBACK_RULES } from './data';
import { createGame } from './game';

it.each([7, 42, 352, 1213])('keeps the v3 Black Forest baseline on seed %s', seed => {
  const state = createGame(seed, FALLBACK_RULES, undefined, 'black-forest', undefined, undefined, undefined, 3);
  const terrainCounts = new Map<number, number>();
  state.terrain.forEach(id => terrainCounts.set(id, (terrainCounts.get(id) ?? 0) + 1));
  const startResources = { p1: 0, p2: 0 };
  const startingTrees = { p1: 0, p2: 0 };
  for (const e of state.entities) {
    if (e.kind !== 'resource') continue;
    const side = e.position.x < state.width / 2 ? 'p1' : 'p2';
    startResources[side]++;
    if (e.resourceKind === 'wood') startingTrees[side]++;
  }
  const centerForestTiles = new Map<number, number>();
  const centerStart = Math.floor(state.width * 0.4);
  const centerEnd = Math.floor(state.width * 0.6);
  for (let y = 0; y < state.height; y++) {
    for (let x = centerStart; x < centerEnd; x++) {
      const id = state.terrain[y * state.width + x];
      centerForestTiles.set(id, (centerForestTiles.get(id) ?? 0) + 1);
    }
  }
  const analysis = {
    seed,
    mapgenVersion: state.mapgenVersion,
    mapSize: `${state.width}x${state.height}`,
    terrainDistribution: Object.fromEntries(terrainCounts),
    centerCorridor: Object.fromEntries(centerForestTiles),
    playerStartingResources: startResources,
    playerStartingTrees: startingTrees,
    townCenters: state.entities.filter(e => e.kind === 'town-center').length,
  };
  console.log(JSON.stringify(analysis));
  expect(analysis.mapgenVersion).toBe(3);
  expect(analysis.townCenters).toBe(2);
  expect(terrainCounts.size).toBe(2);
  expect(startResources.p1).toBe(startResources.p2);
  expect(startingTrees.p1).toBe(startingTrees.p2);
});
