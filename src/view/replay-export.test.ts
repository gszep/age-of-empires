import { afterEach, describe, expect, it, vi } from 'vitest';
import { applyCommand, createGame, stepGame } from '../sim/game';
import { FALLBACK_RULES } from '../sim/data';
import { checksumState } from '../sim/checksum';
import { createReplayGame } from '../sim/replay';
import { MATCH_FORMAT_VERSION } from '../protocol/types';
import { explain, validateMatchRecord, validateMatchResult } from '../protocol/validate';
import { playerFor } from '../sim/army-teams';
import {
  buildReplayRecord,
  downloadReplayRecord,
  replayExportFilename,
  serializeReplayRecord,
} from './replay-export';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('replay export (.json) & resign confirmation contract', () => {
  it('builds canonical sanitized filenames oel-<map>-seed<seed>-t<tick>.json', () => {
    expect(replayExportFilename('arabia', 42, 1200)).toBe('oel-arabia-seed42-t1200.json');
    expect(replayExportFilename('Black Forest!', 7.9, 305)).toBe('oel-black-forest-seed7-t305.json');
    expect(replayExportFilename(undefined, -5, -1)).toBe('oel-arabia-seed0-t0.json');
  });

  it('serializes an authoritative MatchRecord that passes schema validation and replays bit-identically', () => {
    const state = createGame(42, FALLBACK_RULES, undefined, 'arabia');
    const commands: { tick: number; command: Parameters<typeof applyCommand>[1] }[] = [];

    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    const trainCmd = { kind: 'train' as const, player: 1 as const, buildingId: tc.id, unit: 'villager' as const };
    expect(applyCommand(state, trainCmd).ok).toBe(true);
    commands.push({ tick: state.tick, command: trainCmd });

    for (let i = 0; i < 12; i++) stepGame(state);
    const expectedHash = checksumState(state);

    const record = buildReplayRecord({
      seed: 42,
      map: 'arabia',
      state,
      commands,
      checksums: [{ tick: 0, hash: '00000000' }], // tick 0 must be filtered out per schema
      rulesOrigin: 'fallback',
    });

    expect(record.version).toBe(MATCH_FORMAT_VERSION);
    expect(record.seed).toBe(42);
    expect(record.mode).toBe('random-map');
    expect(record.civilizations).toEqual({
      1: playerFor(state, 1).civilization,
      2: playerFor(state, 2).civilization,
    });
    expect(record.commands).toHaveLength(1);
    expect(record.checksums).toEqual([{ tick: 12, hash: expectedHash }]);

    // Must round-trip through JSON, pass boundary schema validation, and replay bit-identically.
    const parsed = JSON.parse(serializeReplayRecord(record));
    expect(validateMatchResult(parsed.result), explain(validateMatchResult)).toBe(true);
    expect(validateMatchRecord(parsed), explain(validateMatchRecord)).toBe(true);

    const replayed = createReplayGame(parsed, FALLBACK_RULES);
    const queue = [...parsed.commands];
    for (let t = 0; t < 12; t++) {
      while (queue.length && queue[0].tick === replayed.tick) {
        applyCommand(replayed, queue.shift()!.command);
      }
      stepGame(replayed);
    }
    expect(checksumState(replayed)).toBe(expectedHash);
  });

  it('triggers a clean browser JSON download and revokes its object URL', () => {
    const state = createGame(9, FALLBACK_RULES, undefined, 'arabia');
    const clicks: string[] = [];
    const revoked: string[] = [];
    const removed: string[] = [];

    const link = {
      href: '',
      download: '',
      style: { display: '' },
      click: () => clicks.push(link.download),
      remove: () => removed.push(link.download),
    };
    vi.stubGlobal('document', {
      createElement: () => link,
      body: { appendChild: () => link },
    });
    vi.stubGlobal('URL', {
      createObjectURL: () => 'blob:oel-test-replay',
      revokeObjectURL: (url: string) => revoked.push(url),
    });

    const result = downloadReplayRecord({ seed: 9, map: 'arabia', state, commands: [], rulesOrigin: 'fallback' });
    expect(result.filename).toBe('oel-arabia-seed9-t0.json');
    expect(clicks).toEqual(['oel-arabia-seed9-t0.json']);
    expect(removed).toEqual(['oel-arabia-seed9-t0.json']);
    expect(revoked).toEqual(['blob:oel-test-replay']);
  });
});
