import { expect, it } from 'vitest';
import frozen from './fixtures/pre-moving-separation-v15.json';
import type { MatchRecord } from '../protocol/types';
import { validateMatchRecord, validateMatchResult } from '../protocol/validate';
import { distance } from '../sim/nav';
import type { Point } from '../sim/types';
import { replayRecord, runMatch } from './runner';

// Captured on untouched 86b3d8a: three separate orders to one point.
// Do not regenerate the twelve v15 checksums, including the landing jumps.
it('preserves v15 and records the same walk from a v15 launch without jumps in v16', async () => {
  const old = frozen as MatchRecord;
  const { record } = await runMatch({ version: 15, seed: old.seed, maxTimeSeconds: old.maxTimeSeconds }, {
    1: { decide: ({ observation }) => observation.time === 0 ? old.commands.map(c => c.command) : [] },
    2: { decide: () => [] },
  });
  expect(record.commands).toEqual(old.commands);
  expect(record.version).toBe(16);
  expect(record.result.version).toBe(16);
  for (const wire of [old, JSON.parse(JSON.stringify(record)) as MatchRecord]) {
    expect(validateMatchRecord(wire)).toBe(true);
    expect(validateMatchResult(wire.result)).toBe(true);
    let jumps = 0;
    const before = new Map<number, Point>();
    expect(replayRecord(wire, undefined, state => {
      expect(state.attackMotionVersion).toBe(1);
      expect(state.movingSeparationVersion).toBe(wire.version === 15 ? undefined : 1);
      for (const u of state.entities) if (u.owner === 1 && u.kind === 'villager') {
        if (before.has(u.id) && distance(u.position, before.get(u.id)!) > .04 + 1e-9) jumps++;
        before.set(u.id, { ...u.position });
      }
    })).toEqual({ ok: true, checked: 12 });
    expect(jumps).toBe(wire.version === 15 ? 6 : 0);
    expect(replayRecord({ ...wire, version: wire.version === 15 ? 16 : 15 }).ok).toBe(false);
  }
});
