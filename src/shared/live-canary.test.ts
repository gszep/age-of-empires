/** #374 integration canary: one private human P1 versus one live strategy P2.
 *
 * Runs the real sharedMatchPlugin, opencodeLiveFactory, live controller,
 * strategy and owner gate over real loopback WebSockets. The only fake is at
 * the raw OpenCode transport boundary (this phase's test fake): no service
 * discovery, no CLI, no real provider, no paid calls. The reusable bootstrap
 * lives in ./live-canary and the test-only peers/probes in
 * ./live-canary-harness; the runnable tool is tools/shared-live-canary.mts.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { once } from 'node:events';
import { OpenCodeClient, type OpenCodeModelRef, type OpenCodeTransport } from '../headless/opencode-client';
import { FALLBACK_RULES } from '../sim/data';
import type { Command, GameState } from '../sim/types';
import { SHARED_VERSION } from './protocol';
import type { LiveControllerOptions, LiveControllerStatus } from './live-controller';
import { liveCanaryOptions, startLiveCanaryHost, LIVE_CANARY_MAX_CAP,
  type LiveCanaryConfig, type LiveCanaryHost, type LiveCanaryHostSetup, type LiveCanaryModelRef } from './live-canary';
import { connectLiveCanaryPeer, probeDeniedUpgrade, until } from './live-canary-harness';
import { playerFor } from '../sim/army-teams';

const model: LiveCanaryModelRef = { id: 'canary-model', providerID: 'canary-provider', variant: 'canary-variant' };
const catalogue = { data: [{ ...model, name: 'Canary Model', type: 'chat', enabled: true }] };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(yes => { resolve = yes; });
  return { promise, resolve };
}

interface CanaryCall {
  readonly prompt: string;
  readonly raw: { promise: Promise<unknown>; resolve: (value: unknown) => void };
  readonly model: OpenCodeModelRef;
  readonly observation: { time: number };
  readonly signal: AbortSignal;
}

/** Test fake at the raw wire boundary only; the client, strategy, grant,
 * controller, gate, plugin and WebSocket all run for real. */
interface CanaryWire {
  readonly client: OpenCodeClient;
  readonly calls: CanaryCall[];
  lists(): number;
  reply(index: number, commands: Command[]): void;
}

const wires: CanaryWire[] = [];
const cleanups: (() => Promise<void>)[] = [];

function fakeTransport(list: () => Promise<unknown> = async () => catalogue, options: { failGenerate?: boolean } = {}): CanaryWire {
  const calls: CanaryCall[] = [];
  let lists = 0;
  const transport: OpenCodeTransport = {
    listModels() { lists++; return list(); },
    generateText(request, signal) {
      const line = request.prompt.split('\n').find(candidate => candidate.startsWith('Observation JSON: '));
      if (!line) throw new Error('Missing canonical observation');
      const raw = deferred<unknown>();
      calls.push({
        prompt: request.prompt,
        raw,
        model: structuredClone(request.model),
        signal,
        observation: JSON.parse(line.slice('Observation JSON: '.length)) as { time: number },
      });
      if (options.failGenerate) {
        // Secret-shaped on purpose: the wire must sanitize provider failures.
        return Promise.reject({ _tag: 'ProviderRequestError', reason: 'authentication', message: 'provider credential secret' });
      }
      return raw.promise;
    },
  };
  const wire: CanaryWire = {
    client: OpenCodeClient.withTransport(transport),
    calls,
    lists: () => lists,
    reply(index, commands) {
      calls[index].raw.resolve({ data: { text: JSON.stringify({
        type: 'commands', time: calls[index].observation.time, commands,
      }) } });
    },
  };
  wires.push(wire);
  return wire;
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  // Even a failed assertion must not leave a deferred fake request behind.
  for (const wire of wires.splice(0)) for (const call of wire.calls) call.raw.resolve({ data: { text: 'canary cleanup' } });
});

async function canaryHost(options: LiveControllerOptions, setup?: LiveCanaryHostSetup): Promise<LiveCanaryHost> {
  const host = await startLiveCanaryHost(options, setup);
  cleanups.push(async () => {
    await host.close();
    expect(host.server.httpServer?.listening).toBe(false);
    expect(existsSync(host.root)).toBe(false);
  });
  return host;
}

async function connect(host: LiveCanaryHost, player: 1 | 2, join = true) {
  const peer = await connectLiveCanaryPeer(host, player, join);
  cleanups.push(async () => { peer.socket.terminate(); });
  return peer;
}

function townCenter(state: GameState, player: 1 | 2): number {
  const center = state.entities.find(entity => entity.owner === player && entity.kind === 'town-center');
  expect(center).toBeDefined();
  return center!.id;
}

function train(player: 1 | 2, buildingId: number): Command {
  return { kind: 'train', player, buildingId, unit: 'villager' };
}

/** Observe several eligible wall-clock cadence intervals (the review's rule:
 * never measure eligibility by tick counts at fast speed). */
function intervals(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

describe('live canary admission', () => {
  it('refuses malformed or missing inputs without contacting the transport', async () => {
    const wire = fakeTransport();
    const base: LiveCanaryConfig = { client: wire.client, model, grant: true, lifetimeRequestCap: 2 };
    const malformed: LiveCanaryConfig[] = [
      { ...base, client: undefined as unknown as OpenCodeClient },
      { ...base, model: { ...model, id: '' } },
      { ...base, model: { ...model, providerID: '' } },
      { ...base, model: { ...model, variant: '' } },
      { ...base, model: { id: model.id, providerID: model.providerID } as unknown as LiveCanaryModelRef },
      { ...base, grant: false as unknown as true },
      { ...base, grant: undefined as unknown as true },
      { ...base, lifetimeRequestCap: 0 },
      { ...base, lifetimeRequestCap: -3 },
      { ...base, lifetimeRequestCap: 1.5 },
      { ...base, lifetimeRequestCap: Number.NaN },
      { ...base, lifetimeRequestCap: Number.POSITIVE_INFINITY },
      { ...base, lifetimeRequestCap: LIVE_CANARY_MAX_CAP + 1 },
      { ...base, lifetimeRequestCap: undefined as unknown as number },
    ];
    for (const config of malformed) {
      await expect(liveCanaryOptions(config)).rejects.toThrow('Live canary admission refused');
    }
    expect(wire.lists()).toBe(0);
    expect(wire.calls).toHaveLength(0);
  });

  it('refuses absent, disabled and non-chat models before any generation', async () => {
    const cases = [
      [{ data: [] }, 'model-not-found'],
      [{ data: [{ ...model, enabled: false }] }, 'unsupported-model'],
      [{ data: [{ ...model, type: 'embedding' }] }, 'unsupported-model'],
    ] as const;
    for (const [reply, code] of cases) {
      const wire = fakeTransport(async () => reply);
      await expect(liveCanaryOptions({ client: wire.client, model, grant: true, lifetimeRequestCap: 2 }))
        .rejects.toMatchObject({ code });
      expect(wire.lists()).toBe(1);
      expect(wire.calls).toHaveLength(0);
    }
  });
});

describe('live canary owner gate', () => {
  it('denies absent or wrong capability and unexpected origin before the plugin admits a peer', async () => {
    const wire = fakeTransport();
    const options = await liveCanaryOptions({ client: wire.client, model, grant: true, lifetimeRequestCap: 1,
      decisionIntervalMs: 100 });
    const host = await canaryHost(options, { paused: false });
    expect(host.server.httpServer?.address()).toMatchObject({ address: '127.0.0.1', port: host.port });
    expect(host.port).toBeGreaterThan(0);
    expect(host.port < 5000 || host.port > 5999).toBe(true);
    // Loopback alone does not authenticate: every denial is a real probe.
    expect(await probeDeniedUpgrade(host, 1)).toBe(403);
    expect(await probeDeniedUpgrade(host, 1, { capability: 'wrong-capability' })).toBe(403);
    const wrongSameLength = (host.capability[0] === '0' ? '1' : '0') + host.capability.slice(1);
    expect(await probeDeniedUpgrade(host, 1, { capability: wrongSameLength })).toBe(403);
    expect(await probeDeniedUpgrade(host, 1, { capability: host.capability, origin: 'http://127.0.0.1:5173' })).toBe(403);
    // The checkpoint is inside Vite's static root, not an unauthenticated
    // back door to the same snapshot.
    const checkpointResponse = await fetch(`http://127.0.0.1:${host.port}/match.json`);
    expect(checkpointResponse.status).toBe(403);
    expect(await checkpointResponse.text()).toBe('');
    // Denied peers cannot receive a snapshot, issue settings or commands, or
    // trigger generation, across several eligible wall-clock cadence intervals.
    await intervals(350);
    expect(wire.calls).toHaveLength(0);
    // Only the intended harness owner can join and unlock generation.
    const one = await connect(host, 1);
    expect(one.snapshot!.state.tick).toBe(0);
    await until('the first live request', () => wire.calls.length >= 1);
    expect(wire.calls[0].model).toEqual(model);
    // Assert boolean results so a regression cannot print the capability in
    // a failed assertion's diff.
    expect(wire.calls[0].prompt.includes(host.capability)).toBe(false);
    expect(JSON.stringify(one.history).includes(host.capability)).toBe(false);
    expect(readFileSync(host.checkpoint, 'utf8').includes(host.capability)).toBe(false);
    expect(one.socket.url.includes(host.capability)).toBe(false);
    const otherOptions = await liveCanaryOptions({ client: wire.client, model, grant: true, lifetimeRequestCap: 1 });
    const other = await canaryHost(otherOptions);
    expect(other.port).not.toBe(host.port);
    expect(other.capability === host.capability).toBe(false);
    expect(await probeDeniedUpgrade(other, 1, { capability: host.capability })).toBe(403);
  });
});

describe('private live canary match', () => {
  it('applies the human command while pending, the AI batch once, discards a late aborted result and keeps fresh requests working', async () => {
    const wire = fakeTransport();
    const statuses: LiveControllerStatus[] = [];
    const options = await liveCanaryOptions({
      client: wire.client, model, grant: true, lifetimeRequestCap: 4,
      decisionIntervalMs: 100, onStatus: status => statuses.push(status),
    });
    const host = await canaryHost(options);
    const one = await connect(host, 1);
    const initial = one.snapshot!.state;
    const human = train(1, townCenter(initial, 1));
    const agent = train(2, townCenter(initial, 2));
    // A human player 2 is still refused even with a valid owner capability.
    const two = await connect(host, 2, false);
    expect((await two.request({ type: 'join', version: SHARED_VERSION }, 'error')).reason).toContain('live agent');
    expect((await two.request({ type: 'command', command: agent }, 'error')).reason).toContain('live agent');
    expect(two.history.some(packet => packet.type === 'snapshot')).toBe(false);
    await one.request({ type: 'settings', paused: false }, 'settings');
    await until('the first live request', () => wire.calls.length >= 1);
    expect(wire.calls[0].model).toEqual(model);
    expect(wire.calls[0].signal.aborted).toBe(false);
    // Human input is accepted and applied while the AI request is still pending.
    one.send({ type: 'command', command: human });
    const humanTick = await one.wait('tick', packet => packet.commands.some(command => command.player === 1));
    expect(humanTick.commands).toEqual([human]);
    expect(wire.calls).toHaveLength(1);
    // The fake reply is attributed to the pending request of the configured model.
    wire.reply(0, [agent]);
    const aiTick = await one.wait('tick', packet => packet.commands.some(command => command.player === 2));
    expect(aiTick.commands).toEqual([agent]);
    const beforePause = await one.request({ type: 'resync' }, 'snapshot');
    expect(playerFor(beforePause.state, 2).food)
      .toBe(FALLBACK_RULES.startingResources.food - FALLBACK_RULES.units.villager.cost.food);
    // Pause: a NEW discard event after the startup baseline, plus abort of the
    // pending second request. Startup already emitted its own discard.
    await until('the second live request', () => wire.calls.length >= 2);
    const discardedCount = () => statuses.filter(status => status.phase === 'discarded').length;
    const baseline = discardedCount();
    expect(baseline).toBeGreaterThan(0);
    await one.request({ type: 'settings', paused: true }, 'settings');
    await until('a pause-specific discard after the baseline', () => discardedCount() > baseline);
    expect(statuses.filter(status => status.phase === 'discarded').at(-1))
      .toEqual({ phase: 'discarded', reason: 'Match inactive' });
    await until('the pending request abort', () => wire.calls[1].signal.aborted);
    // Actually settle the aborted request with a valid late command batch;
    // it must never be applied or debited once the match resumes.
    wire.reply(1, [agent]);
    await one.request({ type: 'settings', paused: false }, 'settings');
    await until('a fresh live request after resume', () => wire.calls.length >= 3);
    const afterLate = await one.request({ type: 'resync' }, 'snapshot');
    expect(playerFor(afterLate.state, 2).food).toBe(playerFor(beforePause.state, 2).food);
    expect(one.history.filter(packet => packet.type === 'tick'
      && packet.commands.some(command => command.player === 2))).toHaveLength(1);
    // A fresh nonempty batch must actually apply, not merely start or emit
    // telemetry. The aborted reply must not consume food or create a tick.
    wire.reply(2, [agent]);
    const freshTick = await one.wait('tick', packet => packet.commands.some(command => command.player === 2));
    expect(freshTick.commands).toEqual([agent]);
    expect(freshTick.tick).toBeGreaterThan(aiTick.tick);
    await intervals(350);
    const snapshot = await one.request({ type: 'resync' }, 'snapshot');
    expect(playerFor(snapshot.state, 2).food)
      .toBe(FALLBACK_RULES.startingResources.food - 2 * FALLBACK_RULES.units.villager.cost.food);
    expect(one.history.filter(packet => packet.type === 'tick'
      && packet.commands.some(command => command.player === 2))).toHaveLength(2);
    // Several eligible wall-clock cadence intervals pass: exactly one more
    // fresh request starts (held pending by the transport lock) and no more.
    expect(wire.calls).toHaveLength(4);
    // Disconnect persists the paused checkpoint; close stops the controller.
    const closed = once(one.socket, 'close');
    one.socket.terminate();
    await closed;
    await until('the paused checkpoint', () => JSON.parse(readFileSync(host.checkpoint, 'utf8')).settings.paused === true);
    expect(wire.calls.every(call => !call.prompt.includes(host.capability))).toBe(true);
    expect(JSON.stringify(one.history).includes(host.capability)).toBe(false);
    expect(readFileSync(host.checkpoint, 'utf8').includes(host.capability)).toBe(false);
    await host.close();
    expect(statuses.some(status => status.phase === 'stopped')).toBe(true);
    expect(existsSync(host.root)).toBe(false);
  });

  it('sanitizes provider failure, never substitutes a builtin strategy and starts no further raw requests', async () => {
    const wire = fakeTransport(async () => catalogue, { failGenerate: true });
    const options = await liveCanaryOptions({
      client: wire.client, model, grant: true, lifetimeRequestCap: 3, decisionIntervalMs: 100,
    });
    const host = await canaryHost(options);
    const one = await connect(host, 1);
    await one.request({ type: 'settings', paused: false }, 'settings');
    expect((await one.wait('error')).reason).toBe('Live player 2: provider-authentication');
    // Several eligible wall-clock cadence intervals pass with an unpaused,
    // owner-joined match, yet the terminal failure triggers no further raw starts.
    const ticks = one.history.filter(packet => packet.type === 'tick').length;
    await intervals(450);
    expect(wire.calls).toHaveLength(1);
    expect(one.history.filter(packet => packet.type === 'tick').length).toBeGreaterThan(ticks);
    expect(one.history.filter(packet => packet.type === 'tick').every(packet => packet.commands.length === 0)).toBe(true);
    expect(JSON.stringify(one.history)).not.toContain('provider credential secret');
  });
});
