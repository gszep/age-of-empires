import { expect, it } from 'vitest';
import frozen from './fixtures/pre-moving-separation-v15.json';
import frozen16 from './fixtures/pre-settling-v16.json';
import { MATCH_FORMAT_VERSION, type MatchRecord } from '../protocol/types';
import { validateMatchRecord, validateMatchResult } from '../protocol/validate';
import { distance } from '../sim/nav';
import type { Point } from '../sim/types';
import { replayRecord, runMatch } from './runner';

// Captured on untouched 86b3d8a: three separate orders to one point.
// Same commands captured again on 158bd3d before changing separation.
// Do not regenerate either set of hashes.
it('preserves v15 and v16 and records the same walk without jumps in v20', async () => {
  const old = frozen as MatchRecord;
  const { record } = await runMatch({ version: 15, seed: old.seed, maxTimeSeconds: old.maxTimeSeconds }, {
    1: { decide: ({ observation }) => observation.time === 0 ? old.commands.map(c => c.command) : [] },
    2: { decide: () => [] },
  });
  expect(record.commands).toEqual(old.commands);
  expect(record.version).toBe(MATCH_FORMAT_VERSION);
  expect(record.result.version).toBe(MATCH_FORMAT_VERSION);
  for (const wire of [old, frozen16 as MatchRecord, JSON.parse(JSON.stringify(record)) as MatchRecord]) {
    expect(validateMatchRecord(wire)).toBe(true);
    expect(validateMatchResult(wire.result)).toBe(true);
    let jumps = 0;
    const before = new Map<number, Point>();
    expect(replayRecord(wire, undefined, state => {
      expect(state.attackMotionVersion).toBe(1);
      expect(state.movingSeparationVersion).toBe(wire.version === 15 ? undefined : wire.version === 16 ? 1 : 2);
      expect(state.boardingSeparationVersion).toBe(wire.version >= 18 ? 1 : undefined);
      expect(state.meleeSpacingVersion).toBe(wire.version >= 18 ? 1 : undefined);
      for (const u of state.entities) if (u.owner === 1 && u.kind === 'villager') {
        if (before.has(u.id) && distance(u.position, before.get(u.id)!) > .04 + 1e-9) jumps++;
        before.set(u.id, { ...u.position });
      }
    })).toEqual({ ok: true, checked: 12 });
    expect(jumps).toBe(wire.version === 15 ? 6 : 0);
    expect(replayRecord({ ...wire, version: wire.version === 15 ? 16 : 15 }).ok).toBe(false);
    if (wire.version >= 16) expect(replayRecord({ ...wire, version: wire.version === 16 ? 17 : 16 }).ok).toBe(false);
    if (wire.version >= 21) expect(replayRecord({ ...wire, version: 20 }).ok).toBe(false);
    if (wire.version >= 20) expect(replayRecord({ ...wire, version: 19 }).ok).toBe(false);
    if (wire.version >= 19) expect(replayRecord({ ...wire, version: 18 }).ok).toBe(false);
    if (wire.version >= 18) expect(replayRecord({ ...wire, version: 17 }).ok).toBe(false);
  }
});
