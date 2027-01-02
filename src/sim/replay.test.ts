import { expect, it } from 'vitest';
import { createReplayGame } from './replay';
import { applyCommand, stepGame } from './game';
import { trebuchetReplayRules } from '../headless/trebuchet-replay.fixture';
import { checksumState } from './checksum';
import oldFarmRecord from '../headless/fixtures/pre-farm-motion-v13.json';
import type { Entity, GameState } from './types';
import type { MatchRecord } from '../protocol/types';
import { playerFor } from './army-teams';

/**
 * The #406 queued-order and plain-build differential arena: a stripped board
 * where every command in the stream already exists at the oldest format under
 * test, and each element of the stream ends somewhere the orderQueue preemption
 * guards decide. Villager A gathers a tree with a Shift-queued waypoint behind
 * it and then takes a plain house build; villager B gathers a tree that runs
 * out mid-stream with a Shift-queued waypoint behind it and a same-kind
 * neighbour the automatic continuation would move to.
 */
function queuedBuildStream(version: 13 | 17 | 18): GameState {
  const state = createReplayGame({ version, seed: 406,
    civilizations: { 1: 'open', 2: 'open' }, mode: 'random-map' });
  state.entities = state.entities.filter(e =>
    (e.owner === 1 && e.kind === 'villager') || e.kind === 'town-center');
  state.terrain.fill(0);
  state.elevation.fill(0);
  playerFor(state, 1).wood = 500;
  state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!.position = { x: 20, y: 20 };
  state.entities.find(e => e.owner === 2 && e.kind === 'town-center')!.position = { x: 90.5, y: 90.5 };
  const [a, b] = state.entities.filter(e => e.owner === 1 && e.kind === 'villager');
  a.position = { x: 24, y: 20 };
  b.position = { x: 22, y: 22 };
  const tree = (x: number, y: number, amount: number): Entity => ({
    id: state.nextId++, kind: 'resource', owner: 0, position: { x, y }, radius: 0.4,
    hp: 1, maxHp: 1, resourceKind: 'wood', amount, activity: 'idle', order: { kind: 'idle' },
  });
  const treeT = tree(24.4, 20.4, 200);
  const treeS = tree(22.4, 22.4, 3);
  const treeU = tree(23.4, 23.4, 200);
  state.entities.push(treeT, treeS, treeU);
  const wayA = { x: 34, y: 20 };
  const wayB = { x: 12, y: 26 };
  // A: gather, Shift-queue a waypoint, then a plain house build.
  expect(applyCommand(state, { kind: 'order', player: 1, entityIds: [a.id], target: treeT.position, targetId: treeT.id })).toEqual({ ok: true });
  expect(applyCommand(state, { kind: 'order', player: 1, entityIds: [a.id], target: wayA, queue: true })).toEqual({ ok: true });
  expect(applyCommand(state, { kind: 'build', player: 1, builderIds: [a.id], building: 'house', target: { x: 28, y: 20 } })).toEqual({ ok: true });
  // B: gather a tree that runs out, with a Shift-queued waypoint behind it.
  expect(applyCommand(state, { kind: 'order', player: 1, entityIds: [b.id], target: treeS.position, targetId: treeS.id })).toEqual({ ok: true });
  expect(applyCommand(state, { kind: 'order', player: 1, entityIds: [b.id], target: wayB, queue: true })).toEqual({ ok: true });
  return state;
}


it.each([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21] as const)('browser/headless v%s initialization selects every historical boundary and packed policy', version => {
  const rules = trebuchetReplayRules(), original = JSON.stringify(rules);
  const state = createReplayGame({ version, seed: 131, civilizations: { 1: 'open', 2: 'open' },
    mode: version === 1 ? undefined : 'random-map' }, rules);
  expect(state.researchQueueVersion).toBe(version >= 3 ? 1 : undefined);
  expect(state.scoreVersion).toBe(version >= 4 ? 1 : undefined);
  expect(state.mapgenVersion).toBe(version >= 5 ? 1 : undefined);
  expect(state.packingVersion).toBe(version >= 6 ? 1 : undefined);
  expect(state.siphonsVersion).toBe(version >= 7 ? 1 : undefined);
  expect(state.trebuchetTargetingVersion).toBe(version >= 8 ? 1 : undefined);
  expect(state.gridSpawnVersion).toBe(version >= 10 ? 1 : undefined);
  expect(state.herdClaimVersion).toBe(version >= 11 ? 1 : undefined);
  expect(state.settlementReseedVersion).toBe(version >= 13 ? 1 : undefined);
  expect(state.farmMotionVersion).toBe(version >= 14 ? 1 : undefined);
  expect(state.attackMotionVersion).toBe(version >= 15 ? 1 : undefined);
  expect(state.movingSeparationVersion).toBe(version >= 17 ? 2 : version === 16 ? 1 : undefined);
  expect(state.boardingSeparationVersion).toBe(version >= 18 ? 1 : undefined);
  expect(state.meleeSpacingVersion).toBe(version >= 18 ? 1 : undefined);
  expect(state.orderQueueVersion).toBe(version >= 19 ? 1 : undefined);
  expect(state.buildingPrereqVersion).toBe(version >= 19 ? 1 : undefined);
  expect(state.controlFeelVersion).toBe(version >= 19 ? 1 : undefined);
  expect(state.solidResourceVersion).toBe(version >= 21 ? 3 : version === 20 ? 2 : version === 19 ? 1 : undefined);
  expect(state.rules.units.trebuchet.unpacked!.seconds).toBeCloseTo(version >= 6 ? 50 / 4.5 : 4.5);
  const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
  expect(applyCommand(state, { kind: 'train', player: 1, buildingId: tc.id, unit: 'trebuchet' }).ok).toBe(true);
  for (let i = 0; i < 700; i++) stepGame(state);
  const treb = state.entities.find(e => e.kind === 'trebuchet')!;
  expect(treb.unpacked === true).toBe(version < 8);
  const target = state.entities.find(e => e.owner === 2 && e.kind === 'town-center')!;
  expect(target.hp < target.maxHp).toBe(version < 8);
  expect(JSON.stringify(rules)).toBe(original);
});

// Captured from unmodified Batch 12 (8434093) before any #406 code: the same
// seed, arena and command stream replayed at formats 13, 17 and 18. Never
// regenerate these; a mismatch means a pre-19 replay is no longer invariant.
const queuedBuildStreamHashes: Record<number, string[]> = {
  13: ['178dabb2', 'f60dbea1', '40c2a0c1', '3e8ebb8a', '8dedfa92', '4078444c', '9825b8dd', '0a28ab9c', 'e56be474', '23e32e9b', 'c8f31295', 'ea68bfcc', '914b9ccb', 'bc909fd9', '2a9e6334'],
  17: ['8312806c', '3b9094eb', '45d0c5ef', 'e1268078', '17163280', 'c8461426', '0815c2eb', '4f28b30e', '1e8610aa', '0dcaa5c5', 'a10c2447', 'ccf7a972', '252f1819', 'ea2b9b5b', '48ed05aa'],
  18: ['68e9a123', '2b6a3dd4', '0e5487c0', 'a7d9e567', '7586caa9', 'a76c5441', '5ac2bac6', '57538883', '3e4896a7', '3b13e5fc', '3bffd432', '2897798f', '122222e2', '7905c4e6', '80035b37'],
};
it.each([13, 17, 18] as const)('replays a queued-order and plain-build stream at format %s byte-identically to base 8434093 (#406)', version => {
  const state = queuedBuildStream(version);
  // The gate itself: every format older than 19 must run without the
  // orderQueue preemption marker, which is what keeps these hashes reachable.
  expect(state.orderQueueVersion).toBeUndefined();
  const expected = queuedBuildStreamHashes[version];
  expect(expected).toHaveLength(15);
  for (let i = 0; i <= 14; i++) {
    while (state.tick < i * 150) stepGame(state);
    expect(checksumState(state), `format ${version} at tick ${i * 150}`).toBe(expected[i]);
  }
});

it('v13 frozen farming replay preserves historical checksums without farm motion', () => {
  // Frozen on untouched f8acf8c game.ts, not generated by the motion candidate.
  const record = oldFarmRecord as MatchRecord;
  const state = createReplayGame(record);
  expect(state.farmMotionVersion).toBeUndefined();
  expect(state.settlementReseedVersion).toBe(1);
  expect(record.checksums).toHaveLength(18);
  expect(record.checksums.find(c => c.tick === 400)?.hash).toBe('6f893e57');
  for (const expected of record.checksums) {
    while (state.tick < expected.tick) {
      for (const entry of record.commands.filter(c => c.tick === state.tick)) {
        expect(applyCommand(state, entry.command).ok).toBe(true);
      }
      stepGame(state);
    }
    expect(checksumState(state), `tick ${expected.tick}`).toBe(expected.hash);
  }
});

// Captured from f419c44 format-19 wood rules (`solidResourceVersion: 1`,
// before #381 extended solid stand-off to trees in format 20). Never
// regenerate; a mismatch means format-19 wood replays drifted.
const v19WoodStreamHashes = ['89e66c2a', '27c60b62', '572d3436', '997c32d9', 'be7247e0'];
it('preserves format-19 wood-gathering checksums byte-identically while format 20 spaces co-lumberjacks (#381)', () => {
  const buildWoodArena = (version: 19 | 20) => {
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
    state.entities.push(firstTree, tree1237, frontTree, backTree);
    v2.position = { x: 25.8, y: 62.5 };
    v3.position = { x: 26.5, y: 63.2 };
    v4.position = { x: 24.2, y: 56.5 };
    expect(applyCommand(state, { kind: 'order', player: 1, entityIds: [v2.id, v3.id],
      target: firstTree.position, targetId: firstTree.id })).toEqual({ ok: true });
    expect(applyCommand(state, { kind: 'order', player: 1, entityIds: [v4.id],
      target: backTree.position, targetId: backTree.id })).toEqual({ ok: true });
    return { state, villagers: [v2, v3, v4], trees: [firstTree, tree1237, frontTree, backTree] };
  };

  const legacy19 = buildWoodArena(19);
  expect(legacy19.state.solidResourceVersion).toBe(1);
  for (let i = 0; i < v19WoodStreamHashes.length; i++) {
    while (legacy19.state.tick < (i + 1) * 200) stepGame(legacy19.state);
    expect(checksumState(legacy19.state), `v19 tick ${legacy19.state.tick}`).toBe(v19WoodStreamHashes[i]);
  }

  const modern20 = buildWoodArena(20);
  expect(modern20.state.solidResourceVersion).toBe(2);
  let minPair = Infinity, minClearance = Infinity;
  const [v2, v3] = modern20.villagers;
  for (let t = 0; t < 1000; t++) {
    stepGame(modern20.state);
    if (v2.activity === 'gathering' && v3.activity === 'gathering') {
      minPair = Math.min(minPair, Math.hypot(v2.position.x - v3.position.x, v2.position.y - v3.position.y));
    }
    for (const v of modern20.villagers) for (const tr of modern20.trees) {
      if (!tr.dead && (tr.amount ?? 0) > 0) {
        minClearance = Math.min(minClearance,
          Math.hypot(v.position.x - tr.position.x, v.position.y - tr.position.y) - (v.radius + tr.radius));
      }
    }
  }
  expect(minPair).toBeGreaterThanOrEqual(0.4 - 1e-7);
  expect(minClearance).toBeGreaterThanOrEqual(-1e-7);
});

it('keeps v20 solidResourceVersion=2 outer-ring selection unchanged while v21 prioritizes inner Ring 0 (#427)', () => {
  const runGather = (version: 20 | 21) => {
    const state = createReplayGame({ version, seed: 7, civilizations: { 1: 'open', 2: 'open' }, mode: 'random-map' });
    state.entities = state.entities.filter(e => (e.owner === 1 && e.kind === 'villager') || e.kind === 'town-center');
    state.terrain.fill(0);
    state.elevation.fill(0);
    state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!.position = { x: 22, y: 60 };
    const [v1, v2] = state.entities.filter(e => e.owner === 1 && e.kind === 'villager');
    const gold: Entity = {
      id: state.nextId++, kind: 'resource', owner: 0, position: { x: 28.5, y: 60.5 }, radius: 0.5,
      hp: 1, maxHp: 1, node: 'gold', resourceKind: 'gold', amount: 800, activity: 'idle', order: { kind: 'idle' },
    };
    state.entities.push(gold);
    v1.position = { x: 24.5, y: 60.2 };
    v2.position = { x: 24.5, y: 60.8 };
    expect(applyCommand(state, { kind: 'order', player: 1, entityIds: [v1.id, v2.id],
      target: gold.position, targetId: gold.id })).toEqual({ ok: true });
    let minWorkingDist = Infinity;
    let minPair = Infinity;
    for (let t = 0; t < 260; t++) {
      stepGame(state);
      for (const v of [v1, v2]) {
        if (v.activity === 'gathering') {
          minWorkingDist = Math.min(minWorkingDist, Math.hypot(v.position.x - gold.position.x, v.position.y - gold.position.y));
        }
      }
      if (v1.activity === 'gathering' && v2.activity === 'gathering') {
        minPair = Math.min(minPair, Math.hypot(v1.position.x - v2.position.x, v1.position.y - v2.position.y));
      }
    }
    return { version: state.solidResourceVersion, minWorkingDist, minPair };
  };
  const v20 = runGather(20);
  const v21 = runGather(21);
  expect(v20.version).toBe(2);
  expect(v20.minWorkingDist).toBeGreaterThan(0.95);
  expect(v21.version).toBe(3);
  expect(v21.minWorkingDist).toBeGreaterThanOrEqual(0.7 - 1e-7);
  expect(v21.minWorkingDist).toBeLessThan(0.71);
  expect(v21.minPair).toBeGreaterThanOrEqual(0.4 - 1e-7);
});
