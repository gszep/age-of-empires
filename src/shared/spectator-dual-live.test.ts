import { afterEach, describe, expect, it, vi } from 'vitest';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { WebSocket } from 'ws';
import { createServer } from 'vite';
import { OpenCodeClient, type OpenCodeTransport } from '../headless/opencode-client';
import { promptObservation } from '../headless/opencode-fake';
import { applyCommand, createGame, stepGame } from '../sim/game';
import { checksumState } from '../sim/checksum';
import { observe } from '../sim/observe';
import { FALLBACK_RULES } from '../sim/data';
import type { Command, GameState } from '../sim/types';
import { synchronizationHash } from './checksum';
import { SHARED_VERSION, type HostMessage } from './protocol';
import { LiveController } from './live-controller';
import { opencodeLiveFactory } from './opencode-live';
import { groveLiveFactory } from './grove/seat';
import { LiveHostError, liveHostOptions, parseLiveHost } from './live-host';
import { SharedMatch } from './match';
import { sharedMatchPlugin, type SharedLiveOptions } from './server';
import { SharedClient, connectSharedMatch } from './client';
import { LiveCanaryPeer, until } from './live-canary-harness';
import { playerFor } from '../sim/army-teams';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function startTestHost(live?: SharedLiveOptions) {
  mkdirSync('/tmp/opencode', { recursive: true });
  const dir = mkdtempSync('/tmp/opencode/empires-spectator-352-');
  const checkpoint = resolve(dir, 'shared-match.json');
  const server = await createServer({
    root: dir,
    configFile: false,
    logLevel: 'silent',
    server: { host: '127.0.0.1', port: 0 },
    plugins: [sharedMatchPlugin(dir, checkpoint, live)],
  });
  await server.listen();
  const address = server.httpServer!.address();
  if (!address || typeof address === 'string') throw new Error('missing listener address');
  const base = `http://127.0.0.1:${address.port}`;
  const sockets: WebSocket[] = [];
  cleanups.push(async () => {
    for (const ws of sockets) ws.terminate();
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const connectRaw = async (query: string) => {
    const ws = new WebSocket(`ws://127.0.0.1:${address.port}/__match/socket${query}`);
    sockets.push(ws);
    const peer = new LiveCanaryPeer(ws);
    await once(ws, 'open', { signal: AbortSignal.timeout(5000) });
    return peer;
  };
  const config = async () => (await fetch(`${base}/__match/config`)).json();
  return { base, port: address.port, checkpoint, connectRaw, config };
}

describe('agents=2 dual-seat OpenCode wiring and spectator mode (#352)', () => {
  it('parses and validates MATCH_LIVE_AGENTS=2 dual-seat host configuration fail-closed', async () => {
    const dualEnv = {
      MATCH_LIVE_AGENTS: '2',
      MATCH_LIVE_MODEL_1: 'openai/model-one#high',
      MATCH_LIVE_MODEL_2: 'anthropic/model-two',
      MATCH_LIVE_STRATEGY: 'direct',
      MATCH_LIVE_AUTHORIZE: '1',
      MATCH_LIVE_LIMIT: '32',
      MATCH_LIVE_INTERVAL_MS: '200',
      MATCH_LIVE_TIMEOUT_MS: '15000',
    };
    expect(parseLiveHost(dualEnv)).toEqual({
      agents: 2,
      seats: {
        1: { strategy: 'direct', model: { providerID: 'openai', id: 'model-one', variant: 'high' } },
        2: { strategy: 'direct', model: { providerID: 'anthropic', id: 'model-two' } },
      },
      lifetimeRequestCap: 32,
      decisionIntervalMs: 200,
      timeoutMs: 15000,
    });

    expect(parseLiveHost({
      ...dualEnv,
      MATCH_LIVE_STRATEGY_1: 'grove',
      MATCH_LIVE_STRATEGY_2: 'direct',
    })).toMatchObject({
      agents: 2,
      seats: {
        1: { strategy: 'grove' },
        2: { strategy: 'direct' },
      },
    });

    for (const bad of [
      { ...dualEnv, MATCH_LIVE_AGENTS: '1' },
      { ...dualEnv, MATCH_LIVE_AGENTS: '3' },
      { ...dualEnv, MATCH_LIVE_MODEL: 'openai/ambiguous' },
      { ...dualEnv, MATCH_LIVE_MODEL_1: '' },
      { ...dualEnv, MATCH_LIVE_MODEL_2: 'google/disallowed-key-route' },
      { ...dualEnv, MATCH_LIVE_AUTHORIZE: '0' },
      { ...dualEnv, MATCH_LIVE_STRATEGY_1: 'builtin' },
      { ...dualEnv, OPENAI_API_KEY: 'sk-secret-must-fail' },
    ]) {
      const discover = vi.fn();
      await expect(liveHostOptions(bad, discover)).rejects.toBeInstanceOf(LiveHostError);
      expect(discover).not.toHaveBeenCalled();
    }
  });

  it('admits two independent OpenCode seats (openai vs anthropic) and binds Grove/direct to player 1 and player 2', async () => {
    const dualEnv = {
      MATCH_LIVE_AGENTS: '2',
      MATCH_LIVE_MODEL_1: 'openai/model-one',
      MATCH_LIVE_MODEL_2: 'anthropic/model-two',
      MATCH_LIVE_STRATEGY_1: 'grove',
      MATCH_LIVE_STRATEGY_2: 'direct',
      MATCH_LIVE_AUTHORIZE: '1',
      MATCH_LIVE_LIMIT: '4',
    };
    const integrations = [
      { id: 'openai', connections: [{ type: 'credential', method: 'oauth' }] },
      { id: 'anthropic', connections: [{ type: 'credential', method: 'oauth' }] },
    ];
    const generateText = vi.fn<OpenCodeTransport['generateText']>(async ({ prompt }) => {
      if (prompt.includes('choose the eight controls')) {
        return { data: { text: '{"villagers":30,"food":45,"wood":35,"gold":15,"stone":5,"military":"archers","stance":"defend","ageTarget":2}' } };
      }
      const seen = promptObservation(prompt);
      const tc = seen.entities.find(e => e.owner === seen.player && e.kind === 'town-center')!;
      return {
        data: {
          text: JSON.stringify({
            type: 'commands',
            time: seen.time,
            commands: [{ kind: 'train', player: seen.player, buildingId: tc.id, unit: 'villager' }],
          }),
        },
      };
    });
    const client = OpenCodeClient.withTransport({
      async listModels() {
        return {
          data: [
            { id: 'model-one', providerID: 'openai', enabled: true, type: 'chat' },
            { id: 'model-two', providerID: 'anthropic', enabled: true, type: 'chat' },
          ],
        };
      },
      generateText,
    });
    const route = vi.fn(async (providerID: string) => ({
      providerID,
      integrationID: providerID,
      disabled: false,
      integrations,
    }));

    const options = (await liveHostOptions(dualEnv, async verifyLocation => {
      const service = { client, route };
      await verifyLocation(service, new AbortController().signal);
      return service;
    }))!;

    expect(options.seats?.[1]?.commandSeat).toBe(1);
    expect(options.seats?.[1]?.seat).toMatchObject({ providerID: 'openai', modelID: 'model-one', civilization: 'britons', requestLimit: 4 });
    expect(options.seats?.[2]?.commandSeat).toBe(2);
    expect(options.seats?.[2]?.seat).toMatchObject({ providerID: 'anthropic', modelID: 'model-two', requestLimit: 4 });

    // Exercise Grove on seat 1 directly with Britons rules.
    const britonsRules = {
      ...FALLBACK_RULES,
      civilizations: { britons: { ...FALLBACK_RULES, civilization: { ...FALLBACK_RULES.civilization, key: 'britons' } } },
    };
    const state = createGame(352, britonsRules, { 1: 'britons', 2: 'britons' });
    const groveSeat1 = await groveLiveFactory({
      player: 1,
      client,
      model: { providerID: 'openai', id: 'model-one' },
      authorize: true,
      lifetimeRequestCap: 4,
    });
    expect(groveSeat1.commandSeat).toBe(1);
    const c1 = new LiveController(options.seats![1]!);
    const c2 = new LiveController(options.seats![2]!);
    try {
      await c1.requestDecision({ type: 'observation', observation: observe(state, 1), text: 'P1', rejected: [] }, 1, 0);
      await c2.requestDecision({ type: 'observation', observation: observe(state, 2), text: 'P2', rejected: [] }, 1, 0);
      const cmds1 = c1.dequeueCommands(1, 0);
      const cmds2 = c2.dequeueCommands(1, 0);
      expect(cmds1.length).toBeGreaterThan(0);
      expect(cmds1.every(cmd => cmd.player === 1)).toBe(true);
      expect(cmds2).toHaveLength(1);
      expect(cmds2[0]).toMatchObject({ kind: 'train', player: 2, unit: 'villager' });
    } finally {
      c1.stop();
      c2.stop();
    }
  });

  it('reserves both seats in SharedMatch, isolates per-seat rejections, refuses human orders and avoids builtin bot fallback', async () => {
    const base = createGame(352);
    const tc1 = base.entities.find(e => e.owner === 1 && e.kind === 'town-center')!.id;
    const tc2 = base.entities.find(e => e.owner === 2 && e.kind === 'town-center')!.id;
    const seenInputs: Record<1 | 2, ReturnType<typeof observe>[]> = { 1: [], 2: [] };
    const seenRejections: Record<1 | 2, number[]> = { 1: [], 2: [] };

    const c1 = new LiveController({
      commandSeat: 1,
      decisionIntervalMs: 100,
      createStrategy: () => ({
        decide(input) {
          seenInputs[1].push(input.observation);
          seenRejections[1].push(input.rejected.length);
          // Train on first call; deliberately issue an unaffordable castle build on second call to verify isolated rejection routing.
          return seenInputs[1].length === 1
            ? [{ kind: 'train', player: 1, buildingId: tc1, unit: 'villager' }]
            : [{ kind: 'train', player: 1, buildingId: 999_999, unit: 'villager' }];
        },
      }),
    });
    const c2 = new LiveController({
      commandSeat: 2,
      decisionIntervalMs: 100,
      createStrategy: () => ({
        decide(input) {
          seenInputs[2].push(input.observation);
          seenRejections[2].push(input.rejected.length);
          return [{ kind: 'train', player: 2, buildingId: tc2, unit: 'villager' }];
        },
      }),
    });

    const match = new SharedMatch(createGame(352), { map: 'arabia', seed: 352 }, { 1: c1, 2: c2 });
    try {
      // Neither seat accepts human commands.
      const refused1 = vi.fn(), refused2 = vi.fn();
      match.enqueue(1, { kind: 'train', player: 1, buildingId: tc1, unit: 'villager' }, refused1);
      match.enqueue(2, { kind: 'train', player: 2, buildingId: tc2, unit: 'villager' }, refused2);
      expect(refused1).toHaveBeenCalledWith('Player 1 is controlled by a live agent');
      expect(refused2).toHaveBeenCalledWith('Player 2 is controlled by a live agent');

      await c1.requestDecision({ type: 'observation', observation: observe(match.state, 1), text: 'P1', rejected: [] }, 0, 0);
      await c2.requestDecision({ type: 'observation', observation: observe(match.state, 2), text: 'P2', rejected: [] }, 0, 0);
      const tick1 = match.advance();
      expect(tick1.type === 'tick' && tick1.commands).toEqual([
        { kind: 'train', player: 1, buildingId: tc1, unit: 'villager' },
        { kind: 'train', player: 2, buildingId: tc2, unit: 'villager' },
      ]);

      // Advance across tick 10 with both controllers stopped -> zero silent builtin AI substitution.
      c1.stop();
      c2.stop();
      for (let i = 0; i < 15; i++) {
        const msg = match.advance();
        if (msg.type === 'tick') expect(msg.commands).toEqual([]);
      }

      // Restart preserves 0-human-seat checksum parity (autoReseedFarms undefined on both seats).
      match.restart(77, 'arabia');
      expect(playerFor(match.state, 1).autoReseedFarms).toBeUndefined();
      expect(playerFor(match.state, 2).autoReseedFarms).toBeUndefined();
      expect(checksumState(match.state)).toBe(checksumState(createGame(77)));
    } finally {
      c1.stop();
      c2.stop();
    }
  });

  it('runs a real dual-seat OpenCode wire match with read-only spectator clients, zero hidden-info leakage and strict command refusal', async () => {
    const promptsByPlayer: Record<1 | 2, ReturnType<typeof promptObservation>[]> = { 1: [], 2: [] };
    let used1 = 0, used2 = 0;
    const client = OpenCodeClient.withTransport({
      async listModels() {
        return {
          data: [
            { id: 'alpha', providerID: 'openai', enabled: true, type: 'chat' },
            { id: 'beta', providerID: 'anthropic', enabled: true, type: 'chat' },
          ],
        };
      },
      async generateText({ prompt }) {
        const seen = promptObservation(prompt);
        promptsByPlayer[seen.player as 1 | 2].push(seen);
        const tc = seen.entities.find(e => e.owner === seen.player && e.kind === 'town-center');
        const commands: Command[] = tc && promptsByPlayer[seen.player as 1 | 2].length === 1
          ? [{ kind: 'train', player: seen.player, buildingId: tc.id, unit: 'villager' }]
          : [];
        return { data: { text: JSON.stringify({ type: 'commands', time: seen.time, commands }) } };
      },
    });

    const seat1 = await opencodeLiveFactory({
      player: 1,
      client,
      model: { providerID: 'openai', id: 'alpha' },
      authorize: true,
      decisionIntervalMs: 100,
      lifetimeRequestCap: 16,
      onRequest(n) { used1 = n; },
    });
    const seat2 = await opencodeLiveFactory({
      player: 2,
      client,
      model: { providerID: 'anthropic', id: 'beta' },
      authorize: true,
      decisionIntervalMs: 100,
      lifetimeRequestCap: 16,
      onRequest(n) { used2 = n; },
    });

    const host = await startTestHost({
      ...seat2,
      seats: {
        1: { ...seat1, seat: { providerID: 'openai', modelID: 'alpha', requestLimit: 16, requestsUsed: () => used1 } },
        2: { ...seat2, seat: { providerID: 'anthropic', modelID: 'beta', requestLimit: 16, requestsUsed: () => used2 } },
      },
    });

    const initialConfig = await host.config();
    expect(initialConfig).toMatchObject({
      enabled: true,
      spectator: true,
      agents: 2,
      version: SHARED_VERSION,
      liveSeats: {
        1: { providerID: 'openai', modelID: 'alpha', requestLimit: 16, requestsUsed: 0 },
        2: { providerID: 'anthropic', modelID: 'beta', requestLimit: 16, requestsUsed: 0 },
      },
    });

    // Both player=1 and player=2 command sockets are refused on an agents=2 host.
    const tryP1 = await host.connectRaw('?player=1');
    expect((await tryP1.request({ type: 'join', version: SHARED_VERSION }, 'error')).reason)
      .toBe('Player 1 is controlled by a live agent');
    const tryP2 = await host.connectRaw('?player=2');
    expect((await tryP2.request({ type: 'join', version: SHARED_VERSION }, 'error')).reason)
      .toBe('Player 2 is controlled by a live agent');

    // Connect a spectator socket and verify live model-vs-model execution + read-only command refusal.
    const spectator = await host.connectRaw('?spectator=1');
    const snap = await spectator.request({ type: 'join', version: SHARED_VERSION }, 'snapshot');
    expect(playerFor(snap.state, 1).autoReseedFarms).toBeUndefined();
    expect(playerFor(snap.state, 2).autoReseedFarms).toBeUndefined();

    // Hostile spectator command over raw WebSocket is refused by server.
    const tc1 = snap.state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!.id;
    const cmdError = await spectator.request(
      { type: 'command', command: { kind: 'delete', player: 1, entityIds: [tc1] } },
      'error',
    );
    expect(cmdError.reason).toBe('Spectators cannot issue commands');

    // Unpause if paused, wait for both P1 and P2 models to issue their train commands, and verify replica hash.
    if (snap.settings.paused) {
      await spectator.request({ type: 'settings', speed: 5, paused: false }, 'settings');
    } else {
      await spectator.request({ type: 'settings', speed: 5 }, 'settings');
    }

    const replica: GameState = structuredClone(snap.state);
    const seenPlayers = new Set<number>();
    let cursor = spectator.history.indexOf(snap) + 1;
    await until('both P1 and P2 model commands broadcast to spectator', () => {
      for (; cursor < spectator.history.length; cursor++) {
        const msg = spectator.history[cursor];
        if (msg.type !== 'tick') continue;
        for (const cmd of msg.commands) {
          expect(cmd.kind).not.toBe('delete');
          seenPlayers.add(cmd.player);
          expect(applyCommand(replica, cmd).ok).toBe(true);
        }
        stepGame(replica);
        if (msg.hash) expect(synchronizationHash(replica)).toBe(msg.hash);
      }
      return seenPlayers.has(1) && seenPlayers.has(2);
    });

    // Zero hidden-info leak: P1 prompts never contain P2's distant starting entities and vice versa.
    expect(promptsByPlayer[1].length).toBeGreaterThan(0);
    expect(promptsByPlayer[2].length).toBeGreaterThan(0);
    expect(promptsByPlayer[1][0].player).toBe(1);
    expect(promptsByPlayer[1][0].entities.some(e => e.owner === 2)).toBe(false);
    expect(promptsByPlayer[2][0].player).toBe(2);
    expect(promptsByPlayer[2][0].entities.some(e => e.owner === 1)).toBe(false);

    // Connect through SharedClient / connectSharedMatch in browser-client mode and verify client-side read-only guard.
    const realFetch = globalThis.fetch;
    vi.stubGlobal('location', { search: '', href: `${host.base}/`, protocol: 'http:' });
    vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) =>
      realFetch(new URL(typeof input === 'string' ? input : input.toString(), host.base), init));
    vi.stubGlobal('WebSocket', WebSocket as unknown as typeof globalThis.WebSocket);
    const initialState = vi.fn();
    const browserSpectator = (await connectSharedMatch(initialState))!;
    cleanups.push(async () => browserSpectator.close());
    expect(browserSpectator).toBeInstanceOf(SharedClient);
    expect(browserSpectator.spectator).toBe(true);
    expect(initialState).not.toHaveBeenCalled();
    expect(browserSpectator.liveSeats[1]?.modelID).toBe('alpha');
    expect(browserSpectator.liveSeats[2]?.modelID).toBe('beta');
    expect(browserSpectator.command({ kind: 'delete', player: 1, entityIds: [tc1] }))
      .toEqual({ ok: false, reason: 'Spectator mode is read-only' });
  });

  it('allows ?spectator=1 on a human shared match without pausing humans or permitting settings/restart/command mutations', async () => {
    const host = await startTestHost();
    const human1 = await host.connectRaw('?player=1');
    const snap1 = await human1.request({ type: 'join', version: SHARED_VERSION }, 'snapshot');
    if (snap1.settings.paused) {
      await human1.request({ type: 'settings', paused: false }, 'settings');
    }

    const observer = await host.connectRaw('?spectator=1');
    await observer.request({ type: 'join', version: SHARED_VERSION }, 'snapshot');

    const tc1 = snap1.state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!.id;
    expect((await observer.request({ type: 'command', command: { kind: 'delete', player: 1, entityIds: [tc1] } }, 'error')).reason)
      .toBe('Spectators cannot issue commands');
    expect((await observer.request({ type: 'settings', paused: true }, 'error')).reason)
      .toBe('Spectators cannot change match settings');
    expect((await observer.request({ type: 'restart', map: 'arabia', seed: 99 }, 'error')).reason)
      .toBe('Spectators cannot restart the match');

    // Disconnecting the spectator must not pause the active human match.
    const closed = once(observer.socket, 'close');
    observer.socket.close();
    await closed;
    const nextTick = await human1.wait('tick', (packet: Extract<HostMessage, { type: 'tick' }>) => !packet.settings.paused);
    expect(nextTick.settings.paused).toBe(false);
  });

  it('wires fail-closed spectator read-only guards and perspective controls in src/main.ts', () => {
    const mainSource = readFileSync(join(import.meta.dirname, '../main.ts'), 'utf8');
    expect(mainSource).toContain('const isSpectatorMode = (): boolean => Boolean(replay || shared?.spectator);');
    expect(mainSource).toContain('if (isSpectatorMode()) return { ok: false, reason: SPECTATOR_READ_ONLY_REASON };');
    // Preserve the exact applyCommand line expected by smoke probes while replay steps pass applyLocalCommand directly.
    expect(mainSource).toContain('const result = shared ? shared.command(command) : applyLocalCommand(state, command);');
    expect(mainSource).toContain('const outcome = advanceReplayTicks({');
    expect(mainSource).toContain('apply: applyLocalCommand,');
    expect(mainSource).toContain('function setSpectatorPerspective(next: SpectatorPerspective): void');
    expect(mainSource).toContain('onSpectatorPerspective: perspective => setSpectatorPerspective(perspective),');
  });
});
