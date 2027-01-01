import { describe, expect, it } from 'vitest';
import { replayRecord, runMatch } from './runner';
import { builtinStrategy, mcpStrategy, subprocessStrategy, websocketStrategy } from './strategies';
import { WebSocketServer } from 'ws';
import { parseStrategyLine } from '../protocol/validate';
import { validateMatchRecord, explain } from '../protocol/validate';
import { publicWonderFixture } from '../sim/agent-public.fixture';
import { describeObservation, observe } from '../sim/observe';
import type { MatchRecord, StrategyInputMessage } from '../protocol/types';
import type { GameState } from '../sim/types';
import preMongolsRecord from './fixtures/pre-mongols-v4.json';
import { playerFor } from '../sim/army-teams';

describe('headless matches', () => {
  it('sends effective ceilings and an actually hidden Wonder timer identically on the strategy wire', async () => {
    const { state, wonder, finish } = publicWonderFixture(); finish();
    const observation = observe(state, 2);
    expect(observation.entities.some(e => e.id === wonder.id)).toBe(false);
    expect(observation.populationLimit).toBe(150);
    expect(observation.wonderCountdowns).toHaveLength(1);
    const input: StrategyInputMessage = { type: 'observation', observation,
      text: describeObservation(observation), rejected: [] };
    const server = new WebSocketServer({ port: 0 });
    await new Promise<void>(resolve => server.once('listening', resolve));
    let received: StrategyInputMessage | undefined;
    server.on('connection', socket => socket.on('message', raw => {
      received = JSON.parse(String(raw));
      socket.send(JSON.stringify({ type: 'commands', time: observation.time, commands: [] }));
    }));
    const address = server.address();
    if (typeof address === 'string' || address === null) throw new Error('WebSocket fixture did not bind');
    const strategy = websocketStrategy(`ws://127.0.0.1:${address.port}`);
    try {
      expect(await strategy.decide(input)).toEqual([]);
      expect(received).toEqual(JSON.parse(JSON.stringify(input)));
      expect(received!.observation.populationLimit).toBe(observation.populationLimit);
      expect(received!.observation.wonderCountdowns).toEqual(observation.wonderCountdowns);
    } finally {
      strategy.stop?.();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('is deterministic for the same seed and strategies', async () => {
    const config = { version: 1 as const, seed: 21, maxTimeSeconds: 120 };
    const a = await runMatch(config, { 1: builtinStrategy(), 2: builtinStrategy() });
    const b = await runMatch(config, { 1: builtinStrategy(), 2: builtinStrategy() });
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });

  it('records rejected commands with diagnostics instead of applying them', async () => {
    const { result } = await runMatch(
      { version: 1, seed: 3, maxTimeSeconds: 1 },
      {
        1: { decide: () => [{ kind: 'train', player: 1, buildingId: 99_999, unit: 'villager' }] },
        2: { decide: () => [] },
      },
    );
    expect(result.rejectedCommands.length).toBeGreaterThan(0);
    expect(result.rejectedCommands[0].reason).toContain('not owned');
  });

  it('runs the example AI as a JSONL subprocess that plays a real opening', async () => {
    // The full 40-sim-minute seed-7 victory is asserted once, in-process, by
    // headless-victory.test.ts (#378). What only this test can catch is the
    // CLI wire: the builtin strategy subprocess speaking JSONL over stdio,
    // issuing commands the match runner accepts with no rejections or crash.
    const { result, record } = await runMatch(
      { version: 1, seed: 7, maxTimeSeconds: 30, decideIntervalSeconds: 5 },
      {
        1: { decide: () => [] },
        2: subprocessStrategy('node --import tsx src/headless/builtin-strategy-cli.ts', 30_000),
      },
    );
    expect(result.winner).toBeUndefined();
    expect(result.rejectedCommands).toEqual([]);
    const played = record.commands.filter(({ command }) => command.player === 2);
    expect(played.length).toBeGreaterThan(0);
    const kinds = new Set(played.map(({ command }) => command.kind));
    // Villagers trained and houses queued: the opening the full-length gate
    // then carries to a victory.
    expect(kinds.has('train')).toBe(true);
    expect(kinds.has('build')).toBe(true);
    expect(validateMatchRecord(record), explain(validateMatchRecord)).toBe(true);
  }, 45_000);

  it('replays a command stream with matching checksums and detects tampering', async () => {
    const { record } = await runMatch(
      { version: 1, seed: 12, maxTimeSeconds: 6 },
      { 1: builtinStrategy(), 2: builtinStrategy() },
    );
    expect(record.checksums.length).toBeGreaterThan(0);
    expect(validateMatchRecord(record), explain(validateMatchRecord)).toBe(true);
    expect(replayRecord(record)).toEqual({ ok: true, checked: record.checksums.length });
    const tampered = structuredClone(record);
    tampered.checksums[0].hash = '00000000';
    expect(replayRecord(tampered)).toMatchObject({ ok: false, mismatchTick: tampered.checksums[0].tick });
  });

  it('replays a frozen pre-Mongols v4 recording without injecting feature state (#305)', () => {
    // Captured by runMatch against git archive5a7db664e0978d968afa28f9e0e389a3f4301edd,
    // before #305. These hashes are not regenerated from the candidate runtime.
    const record: MatchRecord = JSON.parse(JSON.stringify(preMongolsRecord));
    expect(validateMatchRecord(record), explain(validateMatchRecord)).toBe(true);
    let last: GameState | undefined;
    expect(replayRecord(record, undefined, state => { last = state; }))
      .toEqual({ ok: true, checked: 6 });
    expect(last!.tick).toBe(600);
    expect(playerFor(last!, 1).researched).toEqual(['loom']);
    expect(last!.entities.filter(e => e.owner === 1 && e.kind === 'villager')).toHaveLength(4);
    for (const player of Object.values(last!.players)) expect(player).not.toHaveProperty('retainedHousing');
  });

  it('proceeds without late commands in deadline mode', async () => {
    const { record } = await runMatch(
      { version: 1, seed: 2, maxTimeSeconds: 0.2 },
      {
        1: subprocessStrategy('node --import tsx src/headless/delayed-strategy-fixture.ts', { mode: 'deadline', deadlineMs: 5 }),
        2: { decide: () => [] },
      },
    );
    expect(record.commands).toEqual([]);
  });

  it('uses a WebSocket strategy with the public messages', async () => {
    const server = new WebSocketServer({ port: 0 });
    await new Promise<void>(resolve => server.once('listening', resolve));
    server.on('connection', socket => socket.on('message', raw => {
      const input = JSON.parse(String(raw));
      socket.send(JSON.stringify({ type: 'commands', time: input.observation.time, commands: [] }));
    }));
    const address = server.address();
    if (typeof address === 'string' || address === null) throw new Error('WebSocket fixture did not bind');
    try {
      const { record } = await runMatch(
        { version: 1, seed: 4, maxTimeSeconds: 0.05 },
        { 1: websocketStrategy(`ws://127.0.0.1:${address.port}`), 2: { decide: () => [] } },
      );
      expect(record.commands).toEqual([]);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('uses an MCP tool as a strategy through the SDK transport', async () => {
    const { record } = await runMatch(
      { version: 1, seed: 4, maxTimeSeconds: 0.05 },
      {
        1: mcpStrategy({ command: 'node', args: ['--import', 'tsx', 'src/headless/mcp-fixture-server.ts'], timeoutMs: 30_000 }),
        2: { decide: () => [] },
      },
    );
    expect(record.commands).toEqual([]);
  }, 45_000);

  it('reports a strategy that exits instead of crashing on its closed input', async () => {
    // Writing to a dead subprocess raises EPIPE asynchronously; unhandled, it
    // ends the process rather than the match.
    await expect(
      runMatch(
        { version: 1, seed: 1, maxTimeSeconds: 1 },
        { 1: subprocessStrategy('exit 0'), 2: { decide: () => [] } },
      ),
    ).rejects.toThrow(/subprocess/);
  }, 30_000);

  it('fails clearly on malformed subprocess output', async () => {
    await expect(
      runMatch(
        { version: 1, seed: 1, maxTimeSeconds: 1 },
        { 1: subprocessStrategy('echo not-json'), 2: { decide: () => [] } },
      ),
    ).rejects.toThrow(/invalid JSON/);
    await expect(
      runMatch(
        { version: 1, seed: 1, maxTimeSeconds: 1 },
        { 1: subprocessStrategy('echo \'{"type":"commands"}\''), 2: { decide: () => [] } },
      ),
    ).rejects.toThrow(/strategy message/);
  }, 30_000);
});

describe('strategy line parsing', () => {
  it('accepts a valid commands message', () => {
    const message = parseStrategyLine(
      '{"type":"commands","time":0,"commands":[{"kind":"train","player":1,"buildingId":4,"unit":"villager"}]}',
    );
    expect(message.commands).toHaveLength(1);
  });

  it('rejects commands with unknown fields or kinds', () => {
    expect(() =>
      parseStrategyLine('{"type":"commands","time":0,"commands":[{"kind":"cheat","player":1}]}'),
    ).toThrow(/strategy message/);
  });
});
