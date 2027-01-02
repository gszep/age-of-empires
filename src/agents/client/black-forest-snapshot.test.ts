import { expect, it } from 'vitest';
import { MatchView } from './match-view';
import { runMatch, replayRecord, type MatchStart } from '../../headless/runner';
import { createReplayGame } from '../../sim/replay';
import { checksumState } from '../../sim/checksum';
import { stepGame } from '../../sim/game';
import { validateMatchRecord } from '../../protocol/validate';
import type { MatchRecord } from '../../protocol/types';
import type { AgentMatchSnapshot } from '../protocol';

// Frozen BEFORE production edits at b332ba362f4e5643d6b42fddf2f4c2237ad4e290:
// .local/366-baseline.log and .local/366-v14-record.json. Old MatchStart had
// no generation/record-format marker; its live launch default was generation3.
const oldStart: MatchStart = {
  seed: 7, civilizations: { 1: 'open', 2: 'open' }, map: 'black-forest', mode: 'random-map',
  decideIntervalSeconds: 0.5, maxTimeSeconds: 1, rulesOrigin: 'fallback', initialChecksum: '2ee443e5',
};
const oldRecord: MatchRecord = {
  version: 14, seed: 7, rulesOrigin: 'fallback', civilizations: { 1: 'open', 2: 'open' },
  map: 'black-forest', mode: 'random-map', decideIntervalSeconds: 0.5, maxTimeSeconds: 1,
  commands: [], checksums: [],
  result: {
    version: 14, mode: 'random-map', seed: 7, timeSeconds: 1,
    players: {
      1: { food: 200, wood: 200, gold: 100, stone: 0, population: 4, entities: 5, age: 0, researched: [] },
      2: { food: 200, wood: 200, gold: 100, stone: 0, population: 4, entities: 5, age: 0, researched: [] },
    }, rejectedCommands: [],
  },
};
const wire = <T>(value: T): T => JSON.parse(JSON.stringify(value));
function snapshot(start: MatchStart, tick = 0, record?: MatchRecord): AgentMatchSnapshot {
  return wire({
    matchId: 'forest-generation-fixture', status: record ? 'finished' : 'running', start,
    models: { 1: { id: 'idle', providerID: 'fixture' }, 2: { id: 'idle', providerID: 'fixture' } },
    usage: { 1: 0, 2: 0 }, limits: { requestsPerPlayer: 100, timeoutMs: 1000 },
    tick, timeSeconds: tick * 0.05, commands: record?.commands ?? [],
    ...(record ? { record, result: record.result } : {}),
  });
}

it('reconstructs old marker-less Black Forest snapshots and reconnect/export without upgrading v3', () => {
  const view = new MatchView();
  view.apply({ type: 'snapshot', snapshot: snapshot(oldStart) });
  expect(view.summary().verified).toBe(true);
  expect(view.gameState?.mapgenVersion).toBe(3);
  expect(checksumState(view.gameState!)).toBe('2ee443e5');
  view.apply({ type: 'tick', tick: 20, timeSeconds: 1 });
  expect(checksumState(view.gameState!)).toBe('e93d9cfb');
  // A JSON reconnect receives the full record but the same marker-less start.
  view.apply({ type: 'snapshot', snapshot: snapshot(oldStart, 20, oldRecord) });
  expect(view.summary().reconstructionOk).toBe(true);
  expect(checksumState(view.gameState!)).toBe('e93d9cfb');
  const exported = wire(view.summary().record!);
  expect(exported).not.toHaveProperty('mapgenVersion');
  expect(validateMatchRecord(exported)).toBe(true);
  const replay = createReplayGame(exported);
  for (let i = 0; i < 20; i++) stepGame(replay);
  expect(checksumState(replay)).toBe('e93d9cfb');
});

it('keeps attack motion on marker-less v15 snapshots made before generation 4', () => {
  // Captured from unmodified 86b3d8a, same seed and settings as oldStart.
  const view = new MatchView();
  const start = { ...oldStart, initialChecksum: '6c59bfb8' };
  const record: MatchRecord = { ...oldRecord, version: 15, result: { ...oldRecord.result, version: 15 } };
  view.apply({ type: 'snapshot', snapshot: snapshot(start) });
  expect(view.summary().verified).toBe(true);
  expect(view.gameState).toMatchObject({ mapgenVersion: 3, attackMotionVersion: 1 });
  expect(view.gameState).not.toHaveProperty('movingSeparationVersion');
  view.apply({ type: 'snapshot', snapshot: snapshot(start, 20, record) });
  expect(view.summary().reconstructionOk).toBe(true);
  expect(checksumState(view.gameState!)).toBe('cafd93d8');
});

it('reconstructs a v15 start with explicit generation 4 and legacy separation', () => {
  const record: MatchRecord = { ...oldRecord, version: 15, mapgenVersion: 4, result: { ...oldRecord.result, version: 15 } };
  const start = { ...oldStart, mapgenVersion: 4 as const, initialChecksum: checksumState(createReplayGame(record)) };
  const view = new MatchView();
  view.apply({ type: 'snapshot', snapshot: snapshot(start, 20, record) });
  expect(view.summary().reconstructionOk).toBe(true);
  expect(view.gameState).toMatchObject({ mapgenVersion: 4, attackMotionVersion: 1 });
  expect(view.gameState).not.toHaveProperty('movingSeparationVersion');
});

it('reconstructs a v16 start with the original settling rules rather than upgrading its marker', () => {
  const record: MatchRecord = { ...oldRecord, version: 16, mapgenVersion: 4, result: { ...oldRecord.result, version: 16 } };
  const start = { ...oldStart, mapgenVersion: 4 as const, initialChecksum: checksumState(createReplayGame(record)) };
  const view = new MatchView();
  view.apply({ type: 'snapshot', snapshot: snapshot(start, 20, record) });
  expect(view.summary().reconstructionOk).toBe(true);
  expect(view.gameState).toMatchObject({ mapgenVersion: 4, attackMotionVersion: 1, movingSeparationVersion: 1 });
});

it('records v4 in live starts, reconnects mid-stream and exports the identical full-record recipe', async () => {
  let start!: MatchStart;
  const live = new MatchView();
  const idle = { decide: () => [] };
  const { record } = await runMatch({ version: 14, seed: 1213, map: 'black-forest', maxTimeSeconds: 5 },
    { 1: idle, 2: idle }, undefined, {
      onInit(recipe) {
        start = wire(recipe);
        live.apply({ type: 'snapshot', snapshot: snapshot(start) });
      },
      onTick(progress) {
        if (progress.tick === 50) live.apply({ type: 'snapshot', snapshot: snapshot(start, 50) });
        live.apply({ type: 'tick', ...progress });
      },
    });
  expect(start.mapgenVersion).toBe(5);
  expect(record.version).toBe(21);
  expect(live.gameState?.attackMotionVersion).toBe(1);
  expect(live.gameState?.movingSeparationVersion).toBe(2);
  expect(live.gameState?.boardingSeparationVersion).toBe(1);
  expect(live.gameState?.meleeSpacingVersion).toBe(1);
  expect(live.gameState?.orderQueueVersion).toBe(1);
  expect(record.mapgenVersion).toBe(5);
  live.apply(wire({ type: 'match-ended', status: 'finished', record, result: record.result }));
  expect(live.summary()).toMatchObject({ verified: true, reconstructionOk: true, reconstructionFailures: 0 });
  const reconnect = new MatchView();
  reconnect.apply({ type: 'snapshot', snapshot: snapshot(start, 100, record) });
  expect(reconnect.summary().reconstructionOk).toBe(true);
  expect(checksumState(reconnect.gameState!)).toBe(checksumState(live.gameState!));
  const exported = wire(live.summary().record!);
  expect(validateMatchRecord(exported)).toBe(true);
  expect(replayRecord(exported)).toEqual({ ok: true, checked: record.checksums.length });
  const lostMarker = wire(record);
  delete lostMarker.mapgenVersion;
  reconnect.apply({ type: 'snapshot', snapshot: snapshot(start, 100, lostMarker) });
  expect(reconnect.summary().reconstructionOk).toBe(false);
  const lostStartMarker = wire(start);
  delete lostStartMarker.mapgenVersion;
  reconnect.apply({ type: 'snapshot', snapshot: snapshot(lostStartMarker, 100, record) });
  expect(reconnect.summary().viewError).toBe('checksum-mismatch');
});
