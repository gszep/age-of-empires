import { expect, it } from 'vitest';
import frozen from './fixtures/pre-attack-motion-v14.json';
import { replayRecord, runMatch } from './runner';
import { MATCH_FORMAT_VERSION, PROTOCOL_VERSION, type MatchRecord } from '../protocol/types';
import { validateMatchConfig, validateMatchRecord, validateMatchResult } from '../protocol/validate';
import { createReplayGame } from '../sim/replay';

// Frozen on b332ba3 before the repair, with the cheap worker's diagnostic-only
// locals (no state mutation). Never regenerate these 16 pre-v15 checksums.
it('replays the original v14 combat recording, including its moving swings', () => {
  const record = frozen as MatchRecord;
  expect(validateMatchRecord(record)).toBe(true);
  expect(validateMatchResult(record.result)).toBe(true);
  let overlap = 0, previous = { x: 92.5, y: 60.5 };
  const hits: number[] = [];
  let hp = 25;
  expect(replayRecord(record, undefined, state => {
    expect(state.attackMotionVersion).toBeUndefined();
    const attacker = state.entities.find(e => e.id === 10)!;
    const prey = state.entities.find(e => e.id === 2);
    if (attacker.activity === 'attacking' && (attacker.position.x !== previous.x || attacker.position.y !== previous.y)) overlap++;
    if (prey && prey.hp < hp) { hits.push(state.tick); hp = prey.hp; }
    previous = { ...attacker.position };
  })).toEqual({ ok: true, checked: 16 });
  expect(overlap).toBe(194);
  expect(hits).toEqual([993, 1033, 1073, 1113, 1153, 1193, 1233, 1273, 1313]);
  expect(replayRecord({ ...record, version: 15 }).ok).toBe(false);
});

it('writes v17 from a legacy launch and replays only stationary attacks, with real damage', async () => {
  expect(MATCH_FORMAT_VERSION).toBe(18);
  expect(PROTOCOL_VERSION).toBe(12);
  const old = frozen as MatchRecord;
  const config = { version: 14 as const, seed: old.seed, maxTimeSeconds: old.maxTimeSeconds };
  expect(validateMatchConfig(config)).toBe(true);
  const { record, result } = await runMatch(config, Object.fromEntries(([1, 2] as const).map(player => [
    player, { decide: ({ observation: o }: import('../protocol/types').StrategyInputMessage) =>
      old.commands.filter(c => c.tick === Math.round(o.time * 20) && c.command.player === player).map(c => c.command) },
  ])) as Parameters<typeof runMatch>[1]);
  expect(record.version).toBe(MATCH_FORMAT_VERSION);
  expect(result.version).toBe(MATCH_FORMAT_VERSION);
  expect(result.rejectedCommands).toEqual([]);
  const wire = JSON.parse(JSON.stringify(record)) as MatchRecord;
  expect(validateMatchRecord(wire)).toBe(true);
  expect(validateMatchResult(result)).toBe(true);
  const initial = createReplayGame(wire);
  let previous = { ...initial.entities.find(e => e.id === 10)!.position };
  let hits = 0, hp = 25;
  expect(replayRecord(wire, undefined, state => {
    expect(state.attackMotionVersion).toBe(1);
    const attacker = state.entities.find(e => e.id === 10)!;
    if (attacker.activity === 'attacking') expect(attacker.position).toEqual(previous);
    previous = { ...attacker.position };
    const prey = state.entities.find(e => e.id === 2);
    if (prey && prey.hp < hp) { hits++; hp = prey.hp; }
  })).toEqual({ ok: true, checked: 16 });
  expect(hits).toBe(9);
  expect(replayRecord({ ...wire, version: 14 }).ok).toBe(false);
  expect(validateMatchConfig({ ...config, version: MATCH_FORMAT_VERSION + 1 })).toBe(false);
  expect(validateMatchRecord({ ...wire, version: MATCH_FORMAT_VERSION + 1 })).toBe(false);
});
