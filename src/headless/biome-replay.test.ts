import { expect, it } from 'vitest';
import { replayRecord, runMatch } from './runner';
import { MATCH_FORMAT_VERSION } from '../protocol/types';
import { validateMatchConfig, validateMatchRecord, validateMatchResult } from '../protocol/validate';
import { createGame, stepGame } from '../sim/game';
import { checksumState } from '../sim/checksum';

it.each([17, 23, 30, 40])('records new Arabia seed %s in the current format and replays its exact map through JSON', async seed => {
  // As with score/research evolution, input config versions are launch formats:
  // even an old config starts a current match and writes a current recording.
  const config = { version: 4 as const, seed, maxTimeSeconds: 5 };
  expect(MATCH_FORMAT_VERSION).toBeGreaterThanOrEqual(5);
  expect(validateMatchConfig({ ...config, version: MATCH_FORMAT_VERSION })).toBe(true);
  const { record, result } = await runMatch(config, { 1: { decide: () => [] }, 2: { decide: () => [] } });
  const wire = JSON.parse(JSON.stringify(record));
  expect(wire.version).toBe(MATCH_FORMAT_VERSION);
  // The runner records the newest Arabia generation the current wire format
  // can carry: marker 5 from format 18, and before that (Batch 12 lands
  // first) the capped generation-1 board whose marker-less records stay
  // replayable. Either way the record reproduces its own exact map.
  const marker5 = wire.mapgenVersion === 5;
  expect(wire.mapgenVersion).toBe(MATCH_FORMAT_VERSION >= 18 ? 5 : undefined);
  expect(validateMatchRecord(wire)).toBe(true);
  expect(validateMatchResult(result)).toBe(true);
  let ticks = 0;
  expect(replayRecord(wire, undefined, s => {
    expect(s.mapgenVersion).toBe(MATCH_FORMAT_VERSION >= 18 ? 5 : 1);
    ticks++;
  })).toEqual({ ok: true, checked: 1 });
  expect(ticks).toBe(100);
  if (marker5) {
    // Stripping the marker falls back to historical v1 Arabia and must fail checksum verification.
    expect(replayRecord({ ...wire, mapgenVersion: undefined }).ok).toBe(false);
  }
  // Relabelling cannot turn the recorded map into a legacy seed.
  expect(replayRecord({ ...wire, version: 4 }).ok).toBe(false);
  const old = createGame(seed, undefined, undefined, 'arabia', undefined, undefined, undefined, 0);
  const v1 = createGame(seed, undefined, undefined, 'arabia', undefined, undefined, undefined, 1);
  expect(checksumState(old)).not.toBe(checksumState(v1));
  expect(checksumState(v1)).not.toBe(checksumState(createGame(seed)));
});

it('validates mapgenVersion 5 wire constraints and replays marker-less current-format Arabia on v1', async () => {
  const idle = { decide: () => [] };
  const { record } = await runMatch({ version: MATCH_FORMAT_VERSION, seed: 2989336821, maxTimeSeconds: 5 }, { 1: idle, 2: idle });
  const wire = JSON.parse(JSON.stringify(record));
  if (wire.mapgenVersion === 5) {
    expect(wire.map).toBeUndefined();
    expect(validateMatchRecord(wire)).toBe(true);
    expect(validateMatchRecord({ ...wire, map: 'arabia' })).toBe(true);
    expect(validateMatchRecord({ ...wire, map: 'black-forest' })).toBe(MATCH_FORMAT_VERSION >= 19);
    expect(validateMatchRecord({ ...wire, map: 'islands' })).toBe(false);
    // Below the floor the marker never validates, whatever the current format.
    expect(validateMatchRecord({ ...wire, version: 16, result: { ...wire.result, version: 16 } })).toBe(false);
  }

  const v1State = createGame(2989336821, undefined, undefined, 'arabia', undefined, undefined, undefined, 1);
  for (let i = 0; i < 100; i++) stepGame(v1State);
  const { mapgenVersion: _stripped, ...historicalV1 } = { ...wire, checksums: [{ tick: 100, hash: checksumState(v1State) }] };
  expect(validateMatchRecord(historicalV1)).toBe(true);
  expect(replayRecord(historicalV1, undefined, s => expect(s.mapgenVersion).toBe(1))).toEqual({ ok: true, checked: 1 });
});
