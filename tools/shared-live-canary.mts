/** #374 shared live AI canary: the smallest isolated private match in which a
 * human player 1 opposes a live strategy player 2.
 *
 * Runs the real sharedMatchPlugin, opencodeLiveFactory, live controller and
 * per-launch owner gate over real loopback WebSockets. The only fake is at the
 * raw OpenCode transport boundary (this phase's test fake): no service
 * discovery, no CLI, no real provider and no paid calls. The host binds
 * 127.0.0.1 on a strictly reserved private port inside a throwaway directory
 * under /tmp/opencode, so no household file, port or service is touched; the
 * per-launch owner capability is held in memory and never printed.
 * Run with: npx tsx tools/shared-live-canary.mts
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { once } from 'node:events';
import { OpenCodeClient, OpenCodeError, type OpenCodeModelRef, type OpenCodeTransport } from '../src/headless/opencode-client.ts';
import { FALLBACK_RULES } from '../src/sim/data.ts';
import type { Command } from '../src/sim/types.ts';
import { SHARED_VERSION } from '../src/shared/protocol.ts';
import type { LiveControllerStatus } from '../src/shared/live-controller.ts';
import { liveCanaryOptions, startLiveCanaryHost, LIVE_CANARY_MAX_CAP,
  type LiveCanaryConfig, type LiveCanaryHost, type LiveCanaryModelRef } from '../src/shared/live-canary.ts';
import { connectLiveCanaryPeer, probeDeniedUpgrade, until } from '../src/shared/live-canary-harness.ts';

const model: LiveCanaryModelRef = { id: 'canary-model', providerID: 'canary-provider', variant: 'canary-variant' };
const catalogue = { data: [{ ...model, name: 'Canary Model', type: 'chat', enabled: true }] };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(yes => { resolve = yes; });
  return { promise, resolve };
}

function townCenter(state: { entities: { owner: number; kind: string; id: number }[] }, player: number): number {
  const center = state.entities.find(entity => entity.owner === player && entity.kind === 'town-center');
  assert.ok(center, `player ${player} starts with a town center`);
  return center.id;
}

function train(player: 1 | 2, buildingId: number): Command {
  return { kind: 'train', player, buildingId, unit: 'villager' };
}

/** Observe several eligible wall-clock cadence intervals. */
function intervals(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

interface CanaryCall {
  readonly prompt: string;
  readonly raw: { promise: Promise<unknown>; resolve: (value: unknown) => void };
  readonly model: OpenCodeModelRef;
  readonly observation: { time: number };
  readonly signal: AbortSignal;
}

// Test fake at the raw wire boundary only; the client, strategy, grant,
// controller, gate, plugin and WebSocket below all run for real.
function makeWire(failGenerate = false) {
  const calls: CanaryCall[] = [];
  const transport: OpenCodeTransport = {
    listModels: async () => catalogue,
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
      if (failGenerate) {
        // Secret-shaped on purpose: the wire must sanitize provider failures.
        return Promise.reject({ _tag: 'ProviderRequestError', reason: 'authentication', message: 'provider credential secret' });
      }
      return raw.promise;
    },
  };
  return {
    calls,
    client: OpenCodeClient.withTransport(transport),
    reply(index: number, commands: Command[]) {
      calls[index].raw.resolve({ data: { text: JSON.stringify({
        type: 'commands', time: calls[index].observation.time, commands,
      }) } });
    },
    settle() { for (const call of calls) call.raw.resolve({ data: { text: 'canary cleanup' } }); },
  };
}

// 1. Admission is fail-closed: nothing below may generate.
console.log('Checking fail-closed canary admission');
const admission = makeWire();
const refused: LiveCanaryConfig[] = [
  { client: undefined as unknown as OpenCodeClient, model, grant: true, lifetimeRequestCap: 1 },
  { client: admission.client, model: { ...model, variant: '' }, grant: true, lifetimeRequestCap: 1 },
  { client: admission.client, model, grant: false as unknown as true, lifetimeRequestCap: 1 },
  { client: admission.client, model, grant: true, lifetimeRequestCap: 0 },
  { client: admission.client, model, grant: true, lifetimeRequestCap: LIVE_CANARY_MAX_CAP + 1 },
];
for (const config of refused) {
  await assert.rejects(() => liveCanaryOptions(config), /Live canary admission refused/);
}
const disabled = OpenCodeClient.withTransport({
  listModels: async () => ({ data: [{ ...model, enabled: false }] }),
  generateText: () => { throw new Error('a disabled model must never generate'); },
});
await assert.rejects(() => liveCanaryOptions({ client: disabled, model, grant: true, lifetimeRequestCap: 1 }),
  (error: unknown) => {
    assert.ok(error instanceof OpenCodeError, 'disabled model refusal is a typed OpenCodeError');
    assert.equal(error.code, 'unsupported-model');
    return true;
  });
assert.equal(admission.calls.length, 0, 'no generation may happen during admission');
console.log('Admission refused malformed input, missing client, missing grant and disabled models');

// 2. The private canary match itself.
const main = makeWire();
const statuses: LiveControllerStatus[] = [];
const discardedCount = () => statuses.filter(status => status.phase === 'discarded').length;
let host: LiveCanaryHost | undefined;
try {
  const options = await liveCanaryOptions({
    client: main.client, model, grant: true, lifetimeRequestCap: 4,
    decisionIntervalMs: 100, onStatus: status => statuses.push(status),
  });
  host = await startLiveCanaryHost(options, { paused: false });
  console.log(`Private canary host on 127.0.0.1:${host.port} (loopback only, throwaway checkpoint, owner gate armed)`);
  assert.equal(await probeDeniedUpgrade(host, 1), 403, 'absent capability must be denied');
  assert.equal(await probeDeniedUpgrade(host, 1, { capability: 'wrong-capability' }), 403, 'wrong capability must be denied');
  const wrongSameLength = (host.capability[0] === '0' ? '1' : '0') + host.capability.slice(1);
  assert.equal(await probeDeniedUpgrade(host, 1, { capability: wrongSameLength }), 403, 'same-length wrong capability must be denied');
  assert.equal(await probeDeniedUpgrade(host, 1, { capability: host.capability, origin: 'http://127.0.0.1:5173' }), 403,
    'unexpected origin must be denied');
  const checkpointResponse = await fetch(`http://127.0.0.1:${host.port}/match.json`);
  assert.equal(checkpointResponse.status, 403, 'HTTP must not expose the checkpoint');
  assert.equal(await checkpointResponse.text(), '');
  await intervals(350);
  assert.equal(main.calls.length, 0, 'denied peers cannot receive snapshots, issue commands or trigger generation');
  console.log('Owner gate denied unauthenticated, wrong-capability and unexpected-origin peers without generation');
  const one = await connectLiveCanaryPeer(host, 1);
  const initial = one.snapshot!.state;
  const human = train(1, townCenter(initial, 1));
  const agent = train(2, townCenter(initial, 2));
  const two = await connectLiveCanaryPeer(host, 2, false);
  assert.match((await two.request({ type: 'join', version: SHARED_VERSION }, 'error')).reason, /live agent/);
  assert.match((await two.request({ type: 'command', command: agent }, 'error')).reason, /live agent/);
  assert.equal(two.history.some(packet => packet.type === 'snapshot'), false, 'a refused player 2 never sees the match');
  console.log('Human player 2 refused; player 2 belongs to the live agent');
  await until('the first live request', () => main.calls.length >= 1);
  assert.deepEqual(main.calls[0].model, model, 'the request is attributed to the explicitly selected model');
  assert.equal(main.calls[0].signal.aborted, false);
  console.log('Fake request attributed to the configured provider/id/variant');
  one.send({ type: 'command', command: human });
  const humanTick = await one.wait('tick', packet => packet.commands.some(command => command.player === 1));
  assert.deepEqual(humanTick.commands, [human]);
  assert.equal(main.calls.length, 1, 'the AI request is still pending');
  console.log('Human command accepted and applied while the AI request was pending');
  main.reply(0, [agent]);
  const aiTick = await one.wait('tick', packet => packet.commands.some(command => command.player === 2));
  assert.deepEqual(aiTick.commands, [agent]);
  const beforePause = await one.request({ type: 'resync' }, 'snapshot');
  assert.equal(beforePause.state.players[2].food,
    FALLBACK_RULES.startingResources.food - FALLBACK_RULES.units.villager.cost.food);
  console.log('AI command applied once');
  await until('the second live request', () => main.calls.length >= 2);
  const baseline = discardedCount();
  assert.ok(baseline > 0, 'startup already emitted its own discard baseline');
  await one.request({ type: 'settings', paused: true }, 'settings');
  await until('a pause-specific discard after the baseline', () => discardedCount() > baseline);
  assert.deepEqual(statuses.filter(status => status.phase === 'discarded').at(-1),
    { phase: 'discarded', reason: 'Match inactive' });
  await until('the pending request abort', () => main.calls[1].signal.aborted);
  console.log('Pause produced a new discard after the baseline and aborted the pending request');
  main.reply(1, [agent]);
  await one.request({ type: 'settings', paused: false }, 'settings');
  await until('a fresh live request after resume', () => main.calls.length >= 3);
  const afterLate = await one.request({ type: 'resync' }, 'snapshot');
  assert.equal(afterLate.state.players[2].food, beforePause.state.players[2].food, 'late reply spent no food');
  assert.equal(one.history.filter(packet => packet.type === 'tick'
    && packet.commands.some(command => command.player === 2)).length, 1, 'late reply created no command tick');
  main.reply(2, [agent]);
  const freshTick = await one.wait('tick', packet => packet.commands.some(command => command.player === 2));
  assert.deepEqual(freshTick.commands, [agent], 'the fresh nonempty batch actually applied');
  assert.ok(freshTick.tick > aiTick.tick);
  await intervals(350);
  const snapshot = await one.request({ type: 'resync' }, 'snapshot');
  assert.equal(snapshot.state.players[2].food,
    FALLBACK_RULES.startingResources.food - 2 * FALLBACK_RULES.units.villager.cost.food,
    'the late aborted result was never applied or debited');
  assert.equal(one.history.filter(packet => packet.type === 'tick'
    && packet.commands.some(command => command.player === 2)).length, 2, 'only the initial and fresh AI batches applied');
  assert.equal(main.calls.length, 4, 'several eligible intervals produced exactly one more fresh request');
  console.log('Late aborted result never applied; fresh requests kept working after resume');
  const closed = once(one.socket, 'close');
  one.socket.terminate();
  await closed;
  await until('the paused checkpoint', () => JSON.parse(readFileSync(host.checkpoint, 'utf8')).settings.paused === true);
  const ownerCapability = host.capability;
  assert.ok(main.calls.every(call => !call.prompt.includes(ownerCapability)), 'prompts exclude the capability');
  assert.equal(JSON.stringify(one.history).includes(ownerCapability), false, 'packets exclude the capability');
  assert.equal(readFileSync(host.checkpoint, 'utf8').includes(ownerCapability), false, 'checkpoint excludes the capability');
  assert.equal(one.socket.url.includes(ownerCapability), false, 'URL excludes the capability');
  await host.close();
  assert.ok(statuses.some(status => status.phase === 'stopped'), 'close stopped the live controller');
  assert.equal(existsSync(host.root), false, 'the throwaway root is removed');
  host = undefined;
  console.log('Disconnect persisted the paused checkpoint; close cleaned everything up');
} finally {
  main.settle();
  await host?.close();
}

// 3. Sanitized terminal provider failure with no fallback and no further raw starts.
console.log('Checking sanitized provider failure');
const failing = makeWire(true);
let failureHost: LiveCanaryHost | undefined;
try {
  const failureOptions = await liveCanaryOptions({
    client: failing.client, model, grant: true, lifetimeRequestCap: 3, decisionIntervalMs: 100,
  });
  failureHost = await startLiveCanaryHost(failureOptions, { paused: false });
  const owner = await connectLiveCanaryPeer(failureHost, 1);
  const failure = await owner.wait('error');
  assert.equal(failure.reason, 'Live player 2: Strategy decision failed');
  const ticks = owner.history.filter(packet => packet.type === 'tick').length;
  await intervals(450);
  assert.equal(failing.calls.length, 1, 'no additional raw starts across several eligible intervals');
  assert.ok(owner.history.filter(packet => packet.type === 'tick').length > ticks, 'ticks keep flowing');
  assert.ok(owner.history.filter(packet => packet.type === 'tick').every(packet => packet.commands.length === 0),
    'no fallback ever issued a player 2 command');
  assert.equal(JSON.stringify(owner.history).includes('provider credential secret'), false, 'failures stay sanitized');
  console.log('Provider failure stays sanitized and terminal with no additional raw starts');
} finally {
  failing.settle();
  await failureHost?.close();
}

console.log('SHARED LIVE CANARY GREEN');
