import { expect, it } from 'vitest';
import { createReplayGame } from './replay';
import { applyCommand, stepGame } from './game';
import { trebuchetReplayRules } from '../headless/trebuchet-replay.fixture';
import { checksumState } from './checksum';
import oldFarmRecord from '../headless/fixtures/pre-farm-motion-v13.json';
import type { Entity, GameState } from './types';
import type { MatchRecord } from '../protocol/types';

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
  state.players[1].wood = 500;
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


it.each([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19] as const)('browser/headless v%s initialization selects every historical boundary and packed policy', version => {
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
  expect(state.solidResourceVersion).toBe(version >= 19 ? 1 : undefined);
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
