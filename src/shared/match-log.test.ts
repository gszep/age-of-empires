import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import {
  AI_MEMORY_SCHEMA_VERSION,
  MatchLogger,
  SeatMemoryTracker,
  aiMemoryPathForCheckpoint,
  buildTelemetrySnapshot,
  clearAiMemorySync,
  formatMatchLogFilename,
  loadAiMemorySync,
  saveAiMemoryAsync,
  saveAiMemorySync,
} from './match-log';
import { createGame } from '../sim/game';
import { FALLBACK_RULES } from '../sim/data';
import { createArmyGame } from '../sim/army-scenario';
import { playerFor } from '../sim/army-teams';

const tempDirs: string[] = [];
function makeTmpDir(prefix = 'empires-match-log-'): string {
  const dir = mkdtempSync(resolve(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('MatchLogger append-only JSONL logging (#462)', () => {
  it('formats deterministic safe filenames <date>-seed<seed>-<gen>.jsonl', () => {
    const fixed = Date.UTC(2027, 0, 2, 18, 30, 0);
    expect(formatMatchLogFilename(457, 0, fixed)).toBe('2027-01-02-seed457-0.jsonl');
    expect(formatMatchLogFilename(9999.7, 3, fixed)).toBe('2027-01-02-seed9999-3.jsonl');
    expect(formatMatchLogFilename(-5, -1, fixed)).toBe('2027-01-02-seed0-0.jsonl');
  });

  it('stays cleanly disabled when logDir is omitted or null', async () => {
    const disabled = new MatchLogger({ seed: 42, generation: 0 });
    expect(disabled.enabled).toBe(false);
    expect(disabled.filePath).toBeUndefined();
    disabled.logChat({ tick: 10, from: 1, audience: 'all', text: 'noop', isAi: false });
    await disabled.flush();
    await disabled.close();
    expect(disabled.stats).toEqual({ droppedLines: 0, ioErrors: 0, pendingLines: 0 });

    const nullDir = new MatchLogger({ logDir: null, seed: 42, generation: 0 });
    expect(nullDir.enabled).toBe(false);
  });

  it('writes append-only structured JSONL events without blocking and rotates cleanly on match restart', async () => {
    const dir = makeTmpDir();
    const logDir = resolve(dir, 'match-logs');
    let clock = Date.UTC(2027, 0, 2, 12, 0, 0);
    const logger = new MatchLogger({ logDir, seed: 457, generation: 0, now: () => (clock += 100) });

    expect(logger.enabled).toBe(true);
    const firstFile = logger.filePath!;
    expect(firstFile).toBe(resolve(logDir, '2027-01-02-seed457-0.jsonl'));

    // All log calls are synchronous and non-blocking (buffered before async flush).
    logger.logMatchLifecycle('match-start', {
      tick: 0,
      map: 'arabia',
      seed: 457,
      generation: 0,
      mode: 'random-map',
      seats: [
        { seat: 1, civilization: 'britons', team: 1, controller: 'human' },
        { seat: 3, civilization: 'britons', team: 1, controller: 'live-ai', model: 'openai/gpt-5', strategy: 'skills' },
      ],
    });
    logger.logChat({ tick: 40, from: 1, audience: 'team', text: 'push west', isAi: false });
    logger.logChat({ tick: 50, from: 3, audience: 'whisper', to: 1, text: 'sending longbows', isAi: true });
    logger.logFlare({ tick: 60, from: 1, x: 24.5, y: 31.25, isAi: false });
    logger.logAiReview({
      tick: 80,
      seat: 3,
      model: 'openai/gpt-5',
      strategy: 'skills',
      kind: 'review-result',
      event: 'Player directive',
      directives: ['[Ally Chat from Seat 1]: push west'],
      prompt: 'State prompt',
      thinking: 'Long reasoning trace',
      rawReply: '{"action":"compose"}',
      summary: 'Composed archer push',
      plan: { stance: 'raid' },
      status: 'accepted',
      durationMs: 412,
      skillEvents: [{ gameTime: 4, action: 'compose', summary: 'Composed 3 skills' }],
    });

    const state = createGame(457, FALLBACK_RULES);
    logger.logTelemetry({ tick: 1200, seats: buildTelemetrySnapshot(state, { 3: ['eco_vils'] }) });

    // Pending before flush (proves non-blocking async write).
    expect(logger.stats.pendingLines).toBe(6);

    // Rotate immediately before flushing — old events MUST stay in firstFile, new events in secondFile!
    logger.rotate(999, 1);
    const secondFile = logger.filePath!;
    expect(secondFile).toBe(resolve(logDir, '2027-01-02-seed999-1.jsonl'));
    logger.logMatchLifecycle('match-restart', {
      tick: 0,
      map: 'black-forest',
      seed: 999,
      generation: 1,
      mode: 'random-map',
      seats: [{ seat: 1, civilization: 'britons', controller: 'human' }],
    });

    await logger.close();
    expect(logger.stats).toEqual({ droppedLines: 0, ioErrors: 0, pendingLines: 0 });
    expect(readdirSync(logDir).sort()).toEqual([
      '2027-01-02-seed457-0.jsonl',
      '2027-01-02-seed999-1.jsonl',
    ]);

    const firstLines = readFileSync(firstFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(firstLines).toHaveLength(6);
    expect(firstLines.map(e => e.type)).toEqual([
      'match-start', 'chat', 'chat', 'flare', 'ai-review', 'telemetry',
    ]);
    expect(firstLines[0]).toMatchObject({ type: 'match-start', map: 'arabia', seed: 457, generation: 0, tick: 0, gameTime: 0 });
    expect(firstLines[1]).toMatchObject({ type: 'chat', from: 1, audience: 'team', text: 'push west', isAi: false, gameTime: 2 });
    expect(firstLines[2]).toMatchObject({ type: 'chat', from: 3, audience: 'whisper', to: 1, text: 'sending longbows', isAi: true });
    expect(firstLines[3]).toMatchObject({ type: 'flare', from: 1, x: 24.5, y: 31.25, isAi: false });
    expect(firstLines[4]).toMatchObject({
      type: 'ai-review',
      seat: 3,
      model: 'openai/gpt-5',
      prompt: 'State prompt',
      thinking: 'Long reasoning trace',
      rawReply: '{"action":"compose"}',
      status: 'accepted',
      durationMs: 412,
    });
    expect(firstLines[5]).toMatchObject({ type: 'telemetry', tick: 1200, gameTime: 60 });
    expect(firstLines[5].seats['1']).toMatchObject({
      seat: 1,
      age: 0,
      villagers: 3,
      idleVillagers: 3,
      military: 1, // starting scout
    });

    const secondLines = readFileSync(secondFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(secondLines).toHaveLength(1);
    expect(secondLines[0]).toMatchObject({ type: 'match-restart', map: 'black-forest', seed: 999, generation: 1 });
  });

  it('handles I/O failures and buffer overflow cleanly without throwing or rejecting', async () => {
    const dir = makeTmpDir();
    // Create a regular file where logDir expects a directory -> mkdir fails cleanly.
    const blockedPath = resolve(dir, 'not-a-directory');
    writeFileSync(blockedPath, 'blocker');
    const errors: unknown[] = [];
    const logger = new MatchLogger({
      logDir: blockedPath,
      seed: 1,
      generation: 0,
      maxBufferedLines: 16,
      onError: err => errors.push(err),
    });

    for (let i = 0; i < 20; i++) {
      logger.logChat({ tick: i, from: 1, audience: 'all', text: `msg ${i}`, isAi: false });
    }
    expect(logger.stats.droppedLines).toBe(4); // 20 - 16 cap

    await expect(logger.close()).resolves.toBeUndefined();
    expect(errors.length).toBeGreaterThan(0);
    expect(logger.stats.ioErrors).toBeGreaterThan(0);
    expect(logger.stats.droppedLines).toBe(20); // 4 overflow + 16 failed I/O
    expect(logger.stats.pendingLines).toBe(0);
  });

  it('buildTelemetrySnapshot counts villagers, idle villagers, military, resources, and activeSkills across 5 seats', () => {
    const civ = FALLBACK_RULES.civilization.key;
    const state = createArmyGame(462, FALLBACK_RULES, [
      { id: 1, team: 1, civ },
      { id: 2, team: 1, civ },
      { id: 3, team: 1, civ },
      { id: 4, team: 2, civ },
      { id: 5, team: 2, civ },
    ]);
    // Put one villager on seat 1 to work so idleVillagers differs from total villagers.
    const vil = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
    vil.activity = 'moving';
    vil.order = { kind: 'move', target: { x: 10, y: 10 } };
    playerFor(state, 3).food = 345.9;
    playerFor(state, 3).wood = 210.4;

    const snap = buildTelemetrySnapshot(state, { 3: ['eco_vils', 'archers'] });
    expect(Object.keys(snap).map(Number).sort()).toEqual([1, 2, 3, 4, 5]);
    expect(snap[1].villagers).toBeGreaterThanOrEqual(3);
    expect(snap[1].idleVillagers).toBe(snap[1].villagers - 1);
    expect(snap[1].team).toBe(1);
    expect(snap[3].resources).toMatchObject({ food: 345, wood: 210 });
    expect(snap[3].activeSkills).toEqual(['eco_vils', 'archers']);
    expect(snap[5].team).toBe(2);
    expect(snap[5].activeSkills).toBeUndefined();
  });
});

describe('Persistent per-seat AI memory sidecar (#462)', () => {
  it('saves, loads, validates generation/seed, and clears <checkpoint>.ai-memory.json atomically', async () => {
    const dir = makeTmpDir('empires-ai-mem-');
    const checkpoint = resolve(dir, 'shared-match.json');
    const sidecarPath = aiMemoryPathForCheckpoint(checkpoint);
    expect(sidecarPath).toBe(`${checkpoint}.ai-memory.json`);

    const tracker = new SeatMemoryTracker();
    tracker.recordChat(3, { ts: 1000, gameTime: 12, from: 1, audience: 'team', text: 'hold north', isAi: false });
    tracker.recordChat(3, { ts: 2000, gameTime: 15, from: 3, audience: 'team', text: 'building archers', isAi: true });
    tracker.recordSummary(3, 'Feudal transition with 2 ranges');
    tracker.setActiveSkillSlots(3, ['eco_vils', 'archer_push']);

    const exported = tracker.exportSidecar(
      { generation: 2, matchSeed: 457, tick: 300, savedAt: 9999 },
      [3, 5],
      seat => (seat === 3
        ? { model: 'openai/gpt-5', strategy: 'skills', commanderMemory: { activeSlots: ['eco_vils'], notes: ['ally gold west'] } }
        : { model: 'anthropic/claude-4', strategy: 'skills' }),
    );
    expect(exported.version).toBe(AI_MEMORY_SCHEMA_VERSION);
    expect(exported.seats[3]).toMatchObject({
      seat: 3,
      model: 'openai/gpt-5',
      strategy: 'skills',
      recentSummaries: ['Feudal transition with 2 ranges'],
      activeSkillSlots: ['eco_vils', 'archer_push'],
      commanderMemory: { activeSlots: ['eco_vils'], notes: ['ally gold west'] },
    });
    expect(exported.seats[5]?.recentChat).toEqual([]); // zero cross-team leak

    // Sync atomic save & load
    saveAiMemorySync(checkpoint, exported);
    expect(existsSync(sidecarPath)).toBe(true);
    const loaded = loadAiMemorySync(checkpoint, { generation: 2, matchSeed: 457 });
    expect(loaded).toEqual(exported);

    // Mismatched generation or seed must NOT load stale memory into another match
    expect(loadAiMemorySync(checkpoint, { generation: 3, matchSeed: 457 })).toBeUndefined();
    expect(loadAiMemorySync(checkpoint, { generation: 2, matchSeed: 999 })).toBeUndefined();

    // Import into a fresh tracker restores every field cleanly
    const restored = new SeatMemoryTracker();
    restored.importSidecar(loaded!);
    expect(restored.snapshotFor(3)).toMatchObject({
      seat: 3,
      recentSummaries: ['Feudal transition with 2 ranges'],
      activeSkillSlots: ['eco_vils', 'archer_push'],
      commanderMemory: { activeSlots: ['eco_vils'], notes: ['ally gold west'] },
    });
    expect(restored.snapshotFor(3)!.recentChat).toHaveLength(2);

    // Async save overwrites cleanly
    const updated = { ...exported, tick: 600 };
    await saveAiMemoryAsync(checkpoint, updated);
    expect(loadAiMemorySync(checkpoint, { generation: 2, matchSeed: 457 })?.tick).toBe(600);

    // Corrupted JSON fails safe (returns undefined instead of throwing)
    writeFileSync(sidecarPath, '{broken json');
    expect(loadAiMemorySync(checkpoint, { generation: 2, matchSeed: 457 })).toBeUndefined();

    // Clear removes the file cleanly
    clearAiMemorySync(checkpoint);
    expect(existsSync(sidecarPath)).toBe(false);
  });
});
