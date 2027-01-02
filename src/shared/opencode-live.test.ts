import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { opencodeLiveFactory } from './opencode-live';
import { OpenCodeClient } from '../headless/opencode-client';
import type { OpenCodeModelRef, OpenCodeTransport } from '../headless/opencode-client';
import { LiveController, type LiveControllerStatus } from './live-controller';
import { SharedMatch } from './match';
import { createGame } from '../sim/game';
import { describeObservation, observe } from '../sim/observe';
import type { Command } from '../sim/types';
import type { StrategyInputMessage } from '../protocol/types';
import { playerFor } from '../sim/army-teams';

const model: OpenCodeModelRef = { id: 'fixture-model', providerID: 'fixture-provider', variant: 'fixture-variant' };
const catalogue = { data: [{ ...model, type: 'chat', enabled: true }] };
const initialState = createGame(374);

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

interface RawWire {
  client: OpenCodeClient;
  calls: {
    raw: ReturnType<typeof deferred<unknown>>;
    signal: AbortSignal;
    model: OpenCodeModelRef;
    observation: StrategyInputMessage['observation'];
    aborts: number;
    settled: boolean;
  }[];
  counts(): { starts: number; settled: number; active: number; maxConcurrent: number; lists: number };
  reply(index: number, commands: Command[]): void;
}

/** Only the raw wire boundary is faked. Abort is observed but NEVER settles it.
 * The real client, callTransport abort race, strategy, grant and controller run.
 */
function rawTransport(list: () => Promise<unknown> = async () => catalogue): RawWire {
  const calls: RawWire['calls'] = [];
  let active = 0, settled = 0, maxConcurrent = 0, lists = 0;
  const transport: OpenCodeTransport = {
    listModels() { lists++; return list(); },
    generateText(request, signal) {
      const line = request.prompt.split('\n').find(line => line.startsWith('Observation JSON: '));
      if (!line) throw new Error('Missing canonical observation');
      const call = {
        raw: deferred<unknown>(), signal, model: structuredClone(request.model),
        observation: JSON.parse(line.slice('Observation JSON: '.length)) as StrategyInputMessage['observation'],
        aborts: 0, settled: false,
      };
      signal.addEventListener('abort', () => { call.aborts++; }, { once: true });
      calls.push(call);
      maxConcurrent = Math.max(maxConcurrent, ++active);
      return call.raw.promise.finally(() => { call.settled = true; settled++; active--; });
    },
  };
  const wire = {
    client: OpenCodeClient.withTransport(transport), calls,
    counts: () => ({ starts: calls.length, settled, active, maxConcurrent, lists }),
    reply(index: number, commands: Command[]) {
      calls[index].raw.resolve({ data: { text: JSON.stringify({
        type: 'commands', time: calls[index].observation.time, commands,
      }) } });
    },
  };
  wires.push(wire);
  return wire;
}

const wires: RawWire[] = [];
const controllers: LiveController[] = [];
beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] }));
afterEach(async () => {
  for (const controller of controllers.splice(0)) controller.stop();
  // Even a failed assertion must not leave a deferred raw call or timer behind.
  for (const wire of wires) for (const call of wire.calls) call.raw.resolve({ data: { text: 'cleanup' } });
  await vi.advanceTimersByTimeAsync(0);
  for (const wire of wires.splice(0)) expect(wire.counts().active).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
});

function input(match: SharedMatch): StrategyInputMessage {
  const observation = observe(match.state, 2);
  return { type: 'observation', observation, text: describeObservation(observation), rejected: [] };
}
function train(match: SharedMatch): Command {
  const tc = match.state.entities.find(e => e.owner === 2 && e.kind === 'town-center');
  expect(tc).toBeDefined();
  return { kind: 'train', player: 2, buildingId: tc!.id, unit: 'villager' };
}
function advance(match: SharedMatch, commands: Command[]) {
  const food = playerFor(match.state, 2).food;
  const message = match.advance();
  expect(message.type).toBe('tick');
  if (message.type !== 'tick') throw new Error('Expected authoritative tick');
  expect(message.commands).toEqual(commands);
  expect(playerFor(match.state, 2).food).toBe(food - commands.length * match.state.rules.units.villager.cost.food);
}
function attach(options: ConstructorParameters<typeof LiveController>[0]) {
  const controller = new LiveController(options);
  controllers.push(controller);
  const match = new SharedMatch(structuredClone(initialState), undefined, controller);
  match.state.tick = 10; // A builtin fallback would run here; it must remain disabled.
  return { controller, match };
}
async function fixture(cap: number) {
  const wire = rawTransport();
  const statuses: LiveControllerStatus[] = [];
  const options = await opencodeLiveFactory({
    client: wire.client, model, authorize: true, lifetimeRequestCap: cap,
    timeoutMs: 500, decisionIntervalMs: 100, onStatus: status => statuses.push(status),
  });
  return { wire, statuses, ...attach(options) };
}
function request(controller: LiveController, match: SharedMatch) {
  return controller.requestDecision(input(match), match.state.tick, match.settings.generation);
}
async function noRawRequest(controller: LiveController, match: SharedMatch, wire: RawWire) {
  const before = wire.calls.length;
  const pending = request(controller, match);
  await vi.advanceTimersByTimeAsync(0);
  // Check before awaiting: an erroneous dispatch must fail, not hang the test.
  expect(wire.calls).toHaveLength(before);
  await pending;
}
function counts(wire: RawWire, starts: number, settled: number) {
  expect(wire.counts()).toEqual({
    starts, settled, active: starts - settled, maxConcurrent: starts ? 1 : 0, lists: 1,
  });
}
async function start(controller: LiveController, match: SharedMatch, wire: RawWire) {
  await vi.advanceTimersByTimeAsync(100);
  expect(controller.canRequest()).toBe(true);
  const before = wire.calls.length;
  const observation = input(match).observation;
  const pending = request(controller, match);
  await vi.advanceTimersByTimeAsync(0);
  expect(wire.calls).toHaveLength(before + 1);
  expect(wire.calls[before].observation).toEqual(observation);
  expect(wire.calls[before].signal.aborted).toBe(false);
  // Return the promise in an object, without awaiting the outstanding decision.
  return { pending, index: before };
}
async function fresh(controller: LiveController, match: SharedMatch, wire: RawWire) {
  const { pending, index } = await start(controller, match, wire);
  const command = train(match);
  wire.reply(index, [command]);
  await pending;
  await vi.advanceTimersByTimeAsync(0);
  advance(match, [command]); // Real applyCommand, not just a buffer assertion.
  advance(match, []); // Applied once only.
  counts(wire, index + 1, index + 1);
}

describe('opencodeLiveFactory admission', () => {
  it('requires explicit authorization before catalogue access or generation', async () => {
    const wire = rawTransport();
    for (const authorize of [false, undefined]) {
      await expect(opencodeLiveFactory({ client: wire.client, model, authorize })).rejects.toThrow('requires explicit authorization');
    }
    expect(wire.counts()).toEqual({ starts: 0, settled: 0, active: 0, maxConcurrent: 0, lists: 0 });
  });

  it.each([
    ['absent', { data: [] }, 'model-not-found'],
    ['wrong provider', { data: [{ ...model, providerID: 'other' }] }, 'model-not-found'],
    ['disabled', { data: [{ ...model, enabled: false }] }, 'unsupported-model'],
    ['not chat', { data: [{ ...model, type: 'embedding' }] }, 'unsupported-model'],
    ['malformed catalogue', {}, 'malformed-reply'],
  ])('fails closed for %s', async (_name, reply, code) => {
    const wire = rawTransport(async () => reply);
    await expect(opencodeLiveFactory({ client: wire.client, model, authorize: true })).rejects.toMatchObject({ code });
    counts(wire, 0, 0);
  });

  it('fails closed on unavailable catalogue without generation', async () => {
    const wire = rawTransport(async () => { throw { _tag: 'ServiceUnavailableError' }; });
    await expect(opencodeLiveFactory({ client: wire.client, model, authorize: true }))
      .rejects.toMatchObject({ code: 'service-unavailable' });
    counts(wire, 0, 0);
  });

  it('returns directly usable options without starting generation', async () => {
    const wire = rawTransport();
    const options = await opencodeLiveFactory({ client: wire.client, model, authorize: true });
    expect(options.timeoutMs).toBeUndefined();
    expect(options.decisionIntervalMs).toBeUndefined();
    const { controller } = attach(options);
    expect(controller.canRequest()).toBe(true);
    controller.stop();
    expect(controller.canRequest()).toBe(false);
    counts(wire, 0, 0);
  });
});

describe('factory through one real controller and abort-ignoring raw transport', () => {
  it.each(['fulfill', 'reject'] as const)('retains ownership across pause, reset and timeout; enforces per-match cap across pause and resets on match restart (late raw %s)', async settlement => {
    const { controller, match, wire, statuses } = await fixture(2);
    for (const [round, transition] of ['pause', 'reset', 'timeout'].entries()) {
      const { pending, index } = await start(controller, match, wire);
      counts(wire, round * 2 + 1, round * 2);
      const stale = train(match);
      if (transition === 'pause') {
        controller.setActive(false);
        expect(controller.canRequest()).toBe(false);
        controller.setActive(true);
      } else if (transition === 'reset') {
        match.restart(375, 'arabia'); // Calls this same controller.reset(2) and resets per-match budget.
        expect(match.settings.generation).toBe(2);
      } else {
        await vi.advanceTimersByTimeAsync(500);
        expect(controller.failureReason).toBe('timeout');
      }
      await pending; // Logical cancellation/timeout finishes before raw settlement.
      await vi.advanceTimersByTimeAsync(100);
      expect(wire.calls[index].signal.aborted).toBe(true);
      expect(wire.calls[index].aborts).toBe(1);
      expect(wire.calls[index].settled).toBe(false);
      counts(wire, index + 1, index);
      expect(controller.canRequest()).toBe(false);
      await noRawRequest(controller, match, wire);
      counts(wire, index + 1, index); // Cadence elapsed, but drainage still owns the slot.
      advance(match, []);

      if (settlement === 'fulfill') wire.reply(index, [stale]);
      else wire.calls[index].raw.reject(new Error('late fixture transport failure'));
      await vi.advanceTimersByTimeAsync(0);
      counts(wire, index + 1, index + 1);
      advance(match, []); // Late fulfilled commands and errors never enter the match.
      if (transition === 'timeout') {
        controller.setActive(false); controller.setActive(true);
        expect(controller.failureReason).toBe('timeout');
        expect(controller.canRequest()).toBe(false);
        await noRawRequest(controller, match, wire);
        counts(wire, 5, 5); // Terminal failure does not auto-retry after drainage/resume.
        controller.reset(++match.settings.generation); // Explicit restart resets budget & clears failure.
        expect(controller.failureReason).toBeUndefined();
      }
      await fresh(controller, match, wire);
      if (transition === 'pause') {
        // Same match generation: 2 requests (1 cancelled + 1 fresh) hit cap=2 and pause/resume does NOT reset it!
        await vi.advanceTimersByTimeAsync(100);
        await noRawRequest(controller, match, wire);
        expect(controller.failureReason).toBe('request-cap');
        controller.setActive(false); controller.setActive(true);
        await noRawRequest(controller, match, wire);
        expect(controller.failureReason).toBe('request-cap');
        // Restarting for the next round resets the per-match budget cleanly.
        controller.reset(++match.settings.generation);
      }
    }
    expect(statuses.filter(status => status.phase === 'received')).toHaveLength(3);
    counts(wire, 6, 6);
    controller.stop();
    controller.reset(++match.settings.generation);
    await noRawRequest(controller, match, wire);
    expect(controller.canRequest()).toBe(false);
    counts(wire, 6, 6);
  });

  it('allows exactly cap3 without lifecycle recreation, then refuses further raw starts', async () => {
    const { controller, match, wire } = await fixture(3);
    for (let i = 0; i < 3; i++) await fresh(controller, match, wire);
    await vi.advanceTimersByTimeAsync(100);
    await noRawRequest(controller, match, wire);
    expect(controller.failureReason).toBe('request-cap');
    counts(wire, 3, 3);
    advance(match, []);
  });

  it('stop cancels an outstanding call but cannot turn its late command into game input', async () => {
    const { controller, match, wire } = await fixture(2);
    const { pending, index } = await start(controller, match, wire);
    controller.stop();
    await pending;
    expect(wire.calls[index].signal.aborted).toBe(true);
    counts(wire, 1, 0);
    wire.reply(index, [train(match)]);
    await vi.advanceTimersByTimeAsync(1000);
    advance(match, []);
    controller.reset(1); controller.setActive(false); controller.setActive(true);
    await noRawRequest(controller, match, wire);
    expect(controller.canRequest()).toBe(false);
    counts(wire, 1, 1);
  });

  it('provider auth failure stays terminal until explicit restart, which resets the per-match budget cleanly (#461)', async () => {
    const { controller, match, wire } = await fixture(2);
    const { pending, index } = await start(controller, match, wire);
    wire.calls[index].raw.reject({ _tag: 'ProviderRequestError', reason: 'authentication' });
    await pending;
    await vi.advanceTimersByTimeAsync(1000);
    expect(controller.failureReason).toBe('provider-authentication');
    controller.setActive(false); controller.setActive(true);
    await noRawRequest(controller, match, wire);
    counts(wire, 1, 1);
    advance(match, []);
    // Match restart clears auth failure AND resets per-match cap=2 cleanly.
    controller.reset(++match.settings.generation);
    await fresh(controller, match, wire);
    await fresh(controller, match, wire);
    // Third call in the restarted match exhausts cap=2.
    await vi.advanceTimersByTimeAsync(100);
    await noRawRequest(controller, match, wire);
    expect(controller.failureReason).toBe('request-cap');
    counts(wire, 3, 3);
  });

  it('explicit restart after timeout still waits for the old raw call before dispatching and gets a fresh per-match budget', async () => {
    const { controller, match, wire } = await fixture(2);
    const { pending, index } = await start(controller, match, wire);
    await vi.advanceTimersByTimeAsync(500);
    await pending;
    expect(controller.failureReason).toBe('timeout');
    controller.reset(++match.settings.generation);
    expect(controller.failureReason).toBeUndefined();
    await vi.advanceTimersByTimeAsync(100);
    expect(wire.calls[index].signal.aborted).toBe(true);
    expect(controller.canRequest()).toBe(false);
    await noRawRequest(controller, match, wire);
    counts(wire, 1, 0);
    wire.reply(index, [train(match)]);
    await vi.advanceTimersByTimeAsync(0);
    advance(match, []);
    counts(wire, 1, 1);
    await fresh(controller, match, wire);
    await fresh(controller, match, wire);
    await vi.advanceTimersByTimeAsync(100);
    await noRawRequest(controller, match, wire);
    expect(controller.failureReason).toBe('request-cap');
    counts(wire, 3, 3);
  });
});

describe('validated model pinning at the raw request boundary', () => {
  it.each([false, true])('pins id, providerID and variant across mutations (during validation=%s)', async duringValidation => {
    const listing = deferred<unknown>();
    const wire = rawTransport(() => listing.promise);
    const mutable = { ...model };
    const factory = opencodeLiveFactory({
      client: wire.client, model: mutable, authorize: true,
      lifetimeRequestCap: 2, decisionIntervalMs: 100,
    });
    counts(wire, 0, 0);
    if (duringValidation) Object.assign(mutable, { id: 'unvalidated', providerID: 'other', variant: 'other-variant' });
    listing.resolve(catalogue); // Only the original model/provider is in the catalogue.
    const options = await factory;
    Object.assign(mutable, { id: 'after-validation', providerID: 'after-provider', variant: 'after-variant' });
    const { controller, match } = attach(options);
    await fresh(controller, match, wire);
    expect(wire.calls[0].model).toEqual(model);
    controller.setActive(false); controller.setActive(true);
    Object.assign(mutable, { id: 'later', providerID: 'later-provider', variant: 'later-variant' });
    await fresh(controller, match, wire);
    expect(wire.calls.map(call => call.model)).toEqual([model, model]);
    counts(wire, 2, 2);
  });
});
