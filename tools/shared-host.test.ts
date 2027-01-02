import { afterEach, expect, it, vi } from 'vitest';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { WebSocket } from 'ws';
import { OpenCodeClient, type OpenCodeTransport } from '../src/headless/opencode-client';
import { playerFor } from '../src/sim/army-teams';
import { LiveCanaryPeer, until } from '../src/shared/live-canary-harness';
import { SHARED_VERSION } from '../src/shared/protocol';
import { startSharedHost } from './shared-host.mts';
import { OPENING } from '../src/shared/grove/plan';

// The public checkout has only open rules. Add a test-only profile using those
// rules, as in Grove's frozen fixture. The host must really select it for P2.
vi.mock('../src/sim/data', async importOriginal => {
  const data = await importOriginal<typeof import('../src/sim/data')>();
  const rules = data.FALLBACK_RULES;
  return { ...data, FALLBACK_RULES: { ...rules, civilizations: {
    britons: { ...rules, civilization: { ...rules.civilization, key: 'britons' } },
  } } };
});

const join = { type: 'join', version: SHARED_VERSION };
const normal = { enabled: true, version: SHARED_VERSION, player: 1 };
const live = { MATCH_LIVE_MODEL: 'openai/test#high', MATCH_LIVE_AUTHORIZE: '1', MATCH_LIVE_LIMIT: '1',
  MATCH_LIVE_INTERVAL_MS: '100', MATCH_LIVE_TIMEOUT_MS: '10000' };
const direct = { ...live, MATCH_LIVE_STRATEGY: 'direct' };
const secret = 'private@example.invalid Authorization: Bearer never-print';
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function launch(env: NodeJS.ProcessEnv, discover: NonNullable<Parameters<typeof startSharedHost>[1]>) {
  mkdirSync('/tmp/opencode', { recursive: true });
  const dir = mkdtempSync('/tmp/opencode/empires-household-');
  cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));
  const checkpoint = resolve(dir, 'test.json');
  // Vite treats port 0 as its default. Ask the OS for a private port first;
  // strictPort in the real host config makes a collision a hard failure.
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address() as AddressInfo;
  const closed = once(probe, 'close');
  probe.close();
  await closed;
  expect(port).toBeGreaterThan(5999);
  const { server } = await startSharedHost({ ...env, MATCH_CHECKPOINT: checkpoint, MATCH_PORT: String(port) }, discover);
  cleanups.push(async () => {
    // These wire tests can finish before Vite has scanned the frontend on
    // first launch. Let that scan finish rather than closing under esbuild.
    try { await server.environments.client.depsOptimizer?.scanProcessing; }
    finally { await server.close(); }
    expect(server.httpServer!.listening).toBe(false);
  });
  expect(server.httpServer!.address()).toMatchObject({ address: '127.0.0.1', port });
  const config = async () => {
    const response = await fetch(`http://127.0.0.1:${port}/__match/config`);
    expect(response.headers.get('cache-control')).toBe('no-store');
    return response.json();
  };
  const connect = async (player: number) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/__match/socket?player=${player}`);
    cleanups.push(async () => socket.terminate());
    const peer = new LiveCanaryPeer(socket);
    await once(socket, 'open', { signal: AbortSignal.timeout(5000) });
    return peer;
  };
  return { config, connect, checkpoint };
}

it('keeps the exact ordinary config and human P2 handover without touching OpenCode', async () => {
  const discover = vi.fn(async () => { throw Error('unexpected discovery'); });
  const host = await launch({}, discover);
  expect(await host.config()).toEqual(normal);
  const p2 = await host.connect(2);
  expect((await p2.request(join, 'snapshot')).state.players[2]).toBeDefined();
  expect(JSON.parse(readFileSync(host.checkpoint, 'utf8')).humanTwo).toBe(true);
  expect(discover).not.toHaveBeenCalled();
});

it('refuses failed preflight before opening a listener rather than launching normal mode', async () => {
  await expect(launch(live, async () => { throw Error(secret); })).rejects.toMatchObject({
    exitCode: 78, message: 'Cannot reach the running OpenCode service or list its connections',
  });
});

it('runs the real launcher, reserves P2, publishes only safe status and broadcasts terminal cap failure', async () => {
  const model = { providerID: 'openai', id: 'test' };
  let reply!: (response: unknown) => void;
  const generateText = vi.fn<OpenCodeTransport['generateText']>(() => new Promise(resolve => { reply = resolve; }));
  const client = OpenCodeClient.withTransport({
    async listModels() { return { data: [{ ...model, enabled: true, type: 'chat', name: secret, headers: { private: secret } }] }; },
    generateText,
  });
  const host = await launch(direct, async () => ({ client, route: async providerID => ({
    providerID, integrationID: providerID, disabled: false, integrations: [
    { id: 'openai', name: 'OpenAI', connections: [{ type: 'credential', method: 'oauth', label: `Pro ${secret}` }] },
    ],
  }) }));
  const config = (phase: string, requestsUsed: number) => ({ ...normal,
    liveSeat: { providerID: 'openai', modelID: 'test', strategy: 'direct', phase, requestsUsed, requestLimit: 1,
      reviewsAccepted: 0, reviewsRejected: 0, reason: phase === 'failed' ? 'request-cap' : null } });
  expect(await host.config()).toEqual(config('idle', 0));
  const p2 = await host.connect(2);
  expect((await p2.request(join, 'error')).reason).toContain('live agent');
  expect(generateText).not.toHaveBeenCalled();
  const p1 = await host.connect(1);
  const snapshot = await p1.request(join, 'snapshot');
  await until('model request', () => generateText.mock.calls.length === 1);
  const [{ prompt, model: requested }] = generateText.mock.calls[0];
  expect(requested).toEqual({ ...model, variant: 'high' });
  expect(prompt).not.toContain(secret);
  expect(await host.config()).toEqual(config('requesting', 1));
  const buildingId = snapshot.state.entities.find(entity => entity.owner === 2 && entity.kind === 'town-center')!.id;
  const command = { kind: 'train', player: 2, unit: 'villager', buildingId };
  const time = Number(prompt.split('Decision time: ').at(-1));
  reply({ data: { text: JSON.stringify({ type: 'commands', time, commands: [command] }) } });
  const tick = await p1.wait('tick', packet => packet.commands.length > 0);
  expect(tick.commands).toEqual([command]);
  const failure = await p1.wait('error');
  expect(failure.reason).toBe('Live player 2: request-cap');
  expect(await host.config()).toEqual(config('failed', 1));
  await p1.request({ type: 'settings', paused: true }, 'settings');
  expect(await host.config()).toEqual(config('failed', 1));
  await p1.request({ type: 'restart', map: 'arabia', seed: 374 }, 'snapshot');
  expect(await p1.wait('error')).toEqual(failure);
  expect(await host.config()).toEqual(config('failed', 1));
  expect(generateText).toHaveBeenCalledTimes(1);
  expect(readFileSync(host.checkpoint, 'utf8')).not.toContain(secret);
});

it.each(['before join', 'mid-match', 'restart', 'route unavailable', 'model remapped'] as const)(
  'revokes admission before generation and keeps P2 reserved: %s', async change => {
    let revoked = false;
    const generateText = vi.fn<OpenCodeTransport['generateText']>(async ({ prompt }, signal) => {
      if (change === 'restart') {
        // A real in-flight decision is cancelled by restart. Settle on abort
        // so the new generation has to obtain its own approval.
        await once(signal, 'abort');
        throw Error(secret);
      }
      revoked = true;
      const time = Number(prompt.split('Decision time: ').at(-1));
      return { data: { text: JSON.stringify({ type: 'commands', time, commands: [] }) } };
    });
    const client = OpenCodeClient.withTransport({
      async listModels() {
        const providerID = revoked && change === 'model remapped' ? 'anthropic' : 'openai';
        return { data: [{ providerID, id: 'test', enabled: true, type: 'chat' }] };
      },
      generateText,
    });
    const host = await launch({ ...direct, MATCH_LIVE_LIMIT: '4' }, async () => ({
      client,
      async route(providerID) {
        if (revoked && change === 'route unavailable') throw Error(secret);
        const connections = [{ type: 'credential', method: 'oauth', label: 'Pro personal' }];
        if (revoked) connections.push({ type: 'credential', method: 'key', label: `Pro ${secret}` });
        return { providerID, integrationID: providerID, disabled: false, integrations: [{ id: providerID, connections }] };
      },
    }));
    revoked = change === 'before join';
    const p1 = await host.connect(1);
    await p1.request(join, 'snapshot');
    if (change === 'restart') {
      await until('first authorized generation', () => generateText.mock.calls.length === 1);
      revoked = true;
      await p1.request({ type: 'restart', map: 'arabia', seed: 374 }, 'snapshot');
    }
    const failure = await p1.wait('error');
    const reason = change === 'route unavailable' ? 'verification-unavailable' : 'route-refused';
    expect(failure).toEqual({ type: 'error', reason: `Live player 2: ${reason}` });
    const used = change === 'before join' ? 0 : 1;
    expect((await host.config()).liveSeat).toEqual({
      providerID: 'openai', modelID: 'test', strategy: 'direct', phase: 'failed', requestsUsed: used, requestLimit: 4,
      reviewsAccepted: 0, reviewsRejected: 0, reason,
    });
    const p2 = await host.connect(2);
    expect((await p2.request(join, 'error')).reason).toContain('live agent');
    const state = await p1.request({ type: 'resync' }, 'snapshot');
    expect(await p1.wait('error')).toEqual(failure);
    // Cross a built-in AI decision boundary with no commands or retries.
    await p1.wait('tick', tick => tick.tick > state.state.tick + 10);
    expect(p1.history.filter(p => p.type === 'tick' && p.commands.length)).toEqual([]);
    expect(generateText).toHaveBeenCalledTimes(used);
  });

it.each(['cap', 'revoked', 'malformed', 'before join'])('defaults to Grove with pinned, revalidated reviews: %s', async mode => {
  let revoked = false;
  let checks = 0;
  let reply!: (response: unknown) => void;
  const generateText = vi.fn<OpenCodeTransport['generateText']>(() => new Promise(resolve => { reply = resolve; }));
  const client = OpenCodeClient.withTransport({
    async listModels() { return { data: [{ id: 'test', providerID: 'openai', enabled: true, type: 'chat' }] }; },
    generateText,
  });
  const host = await launch(live, async () => ({
    client,
    async route(providerID) {
      checks++;
      const connections = [{ type: 'credential', method: 'oauth', label: 'Not a plan' }];
      if (revoked) connections.push({ type: 'credential', method: 'key', label: 'Pro personal' });
      return { providerID, integrationID: providerID, disabled: false, integrations: [{ id: providerID, connections }] };
    },
  }));
  revoked = mode === 'before join';
  const p1 = await host.connect(1);
  const snapshot = await p1.request(join, 'snapshot');
  expect(playerFor(snapshot.state, 2).civilization).toBe('britons');
  if (!revoked) {
    await until('Grove strategic review', () => generateText.mock.calls.length === 1);
    const [{ prompt, model }] = generateText.mock.calls[0];
    expect(model).toEqual({ id: 'test', providerID: 'openai', variant: 'high' });
    expect(prompt).toContain('choose the eight controls');
    expect(prompt).toContain('Previous order: null');
    await p1.request({ type: 'settings', speed: 5 }, 'settings');
    await p1.wait('tick', packet => packet.commands.some(command => command.player === 2));
    // A second routine runs while the review is still pending, without
    // claiming a second request or blocking on a background drain.
    await until('next policy routine', () => checks >= 3);
    expect((await host.config()).liveSeat.requestsUsed).toBe(1);
    revoked = mode === 'revoked';
    reply({ data: { text: mode === 'malformed' ? secret : JSON.stringify(OPENING) } });
    if (mode === 'cap') {
      await p1.request({ type: 'restart', map: 'arabia', seed: 374 }, 'snapshot');
    }
  }
  const reason = mode === 'cap' ? 'request-cap' : mode === 'malformed' ? 'reply-invalid' : 'route-refused';
  const used = mode === 'before join' ? 0 : 1;
  if (mode === 'malformed') {
    await until('invalid review counted without error banner', async () => (await host.config()).liveSeat.reviewsRejected === 1);
    const check = checks;
    await until('routine survives invalid review', () => checks >= check + 2);
    const seat = (await host.config()).liveSeat;
    expect(seat.phase).not.toBe('failed');
    expect(seat).toEqual({ providerID: 'openai', modelID: 'test', strategy: 'grove', phase: seat.phase,
      requestsUsed: 1, requestLimit: 1, reviewsAccepted: 0, reviewsRejected: 1, reason });
    expect(p1.history.some(p => p.type === 'error' && p.reason.includes('reply-invalid'))).toBe(false);
    expect(generateText).toHaveBeenCalledOnce();
    return;
  }
  expect(await p1.wait('error')).toEqual({ type: 'error', reason: `Live player 2: ${reason}` });
  expect((await host.config()).liveSeat).toEqual({
    providerID: 'openai', modelID: 'test', strategy: 'grove', phase: 'failed', requestsUsed: used, requestLimit: 1,
    reviewsAccepted: used, reviewsRejected: 0, reason,
  });
  expect(generateText).toHaveBeenCalledTimes(used);
  const after = await p1.request({ type: 'resync' }, 'snapshot');
  await p1.wait('tick', packet => packet.settings.generation === after.settings.generation && packet.tick > after.state.tick + 10);
  expect(p1.history.filter(p => p.type === 'tick' && p.settings.generation === after.settings.generation && p.tick > after.state.tick && p.commands.length)).toEqual([]);
});
