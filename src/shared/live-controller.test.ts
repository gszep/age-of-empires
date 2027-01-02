import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LiveController, MAX_LIVE_COMMANDS, type LiveControllerStatus, type ReviewResult } from './live-controller';
import type { Strategy } from '../headless/runner';
import type { StrategyInputMessage } from '../protocol/types';
import type { Command, PlayerId } from '../sim/types';
import { createGame } from '../sim/game';
import { observe } from '../sim/observe';
import { TICK_SECONDS } from '../sim/data';
import { MatchGrant } from '../agents/protocol';
import { opencodeStrategy } from '../headless/opencode-strategy';
import { OpenCodeClient, OpenCodeError } from '../headless/opencode-client';
import { fakeOpenCodeTransport, hangingUntilAbort, textWire } from '../headless/opencode-fake';

const input: StrategyInputMessage = {
  type: 'observation', observation: observe(createGame(374), 2), text: 'P2', rejected: [],
};
const command: Command = { kind: 'stop', player: 2, entityIds: [12] };
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] }));
afterEach(() => vi.useRealTimers());

describe('LiveController', () => {
  it.each([false, true])('tracks real raw rejection without swallowing the caller error (aborted=%s)', async aborted => {
    const raw = deferred<unknown>();
    const abort = new AbortController();
    let physicallySettled = false;
    const tracked: Promise<void>[] = [];
    const client = OpenCodeClient.withTransport({
      listModels: async () => ({ data: [] }),
      generateText: () => raw.promise,
    });
    const result = client.generateText('fixture', {
      model: { id: 'fake-model', providerID: 'fake-provider' }, signal: abort.signal,
      onTransportStart(settlement) {
        tracked.push(settlement);
        void settlement.then(() => { physicallySettled = true; });
      },
    });
    expect(tracked).toHaveLength(1);
    const checkFailure = expect(result).rejects.toMatchObject({
      code: aborted ? 'aborted' : 'provider-authentication',
    });
    if (aborted) { abort.abort(); await checkFailure; }
    await vi.advanceTimersByTimeAsync(0);
    expect(physicallySettled).toBe(false);
    raw.reject({ _tag: 'ProviderRequestError', reason: 'authentication', message: 'private credential' });
    await checkFailure;
    await tracked[0];
    expect(physicallySettled).toBe(true);
    await result.catch(error => expect(String(error)).not.toContain('private credential'));
    const observer = vi.fn();
    abort.abort();
    await expect(client.generateText('fixture', {
      model: { id: 'fake-model', providerID: 'fake-provider' }, signal: abort.signal,
      onTransportStart: observer,
    })).rejects.toMatchObject({ code: 'aborted' });
    expect(observer).not.toHaveBeenCalled(); // no dispatched work to drain
    expect(vi.getTimerCount()).toBe(0);
  });

  it('drains only its own raw requests when two real OpenCode strategies share a client', async () => {
    const raw = [deferred<unknown>(), deferred<unknown>()];
    let calls = 0;
    const client = OpenCodeClient.withTransport({
      listModels: async () => ({ data: [] }),
      generateText: () => raw[calls++].promise,
    });
    const grant = new MatchGrant('per-strategy-drain', new AbortController().signal);
    grant.arm();
    const strategies = [0, 1].map(() => opencodeStrategy({
      player: 2, match: grant, model: { id: 'fake', providerID: 'fake' }, client,
    }));
    const requests = strategies.map(strategy => Promise.resolve(strategy.decide(input)));
    const rejected = requests.map(request => expect(request).rejects.toMatchObject({ code: 'aborted' }));
    strategies.forEach(strategy => strategy.stop?.());
    await Promise.all(rejected);
    const drained = [false, false];
    const drains = strategies.map((strategy, i) => strategy.drain!().then(() => { drained[i] = true; }));
    await vi.advanceTimersByTimeAsync(0);
    expect(drained).toEqual([false, false]);
    raw[1].reject(new Error('late raw rejection'));
    await drains[1];
    expect(drained).toEqual([false, true]);
    raw[0].resolve({ data: { text: 'late raw fulfillment' } });
    await drains[0];
    expect(drained).toEqual([true, true]);
    grant.end();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('sanitizes drain failures without permanently bricking reset() across match restarts (#461)', async () => {
    const statuses: LiveControllerStatus[] = [];
    const factory = vi.fn((): Strategy => ({
      decide: () => [], drain: async () => { throw new Error('private raw failure'); },
    }));
    const controller = new LiveController({ createStrategy: factory, onStatus: s => statuses.push(s) });
    await controller.requestDecision(input, 0, 0);
    await vi.advanceTimersByTimeAsync(0);
    expect(statuses).toContainEqual({ phase: 'discarded', reason: 'drain-failed' });
    expect(JSON.stringify(statuses)).not.toContain('private raw failure');
    expect(controller.failureReason).toBeUndefined();
    controller.reset(1);
    expect(controller.failureReason).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1000);
    await controller.requestDecision(input, 0, 1);
    expect(factory).toHaveBeenCalledTimes(2);
    controller.stop();
  });

  it('uses the existing Strategy stop contract to abort a fake OpenCode transport and recreates the terminal strategy on restart', async () => {
    const grant = new MatchGrant('shared-controller-test', new AbortController().signal);
    grant.arm();
    let calls = 0;
    const transport = fakeOpenCodeTransport({ generate: call => {
      if (++calls === 1) return hangingUntilAbort(call.signal);
      return textWire(JSON.stringify({ type: 'commands', time: call.time, commands: [] }));
    } });
    const client = new OpenCodeClient(transport);
    const createStrategy = vi.fn(() => opencodeStrategy({
      player: 2, match: grant, model: { id: 'fake-model', providerID: 'fake-provider' }, client,
    }));
    const controller = new LiveController({ createStrategy });
    try {
      const pending = controller.requestDecision(input, 0, 0);
      await vi.advanceTimersByTimeAsync(0);
      expect(transport.calls).toHaveLength(1);
      expect(transport.calls[0].signal.aborted).toBe(false);
      controller.reset(1); await pending;
      expect(transport.calls[0].signal.aborted).toBe(true);
      await vi.advanceTimersByTimeAsync(1000);
      await controller.requestDecision(input, 0, 1);
      expect(createStrategy).toHaveBeenCalledTimes(2);
      expect(transport.calls).toHaveLength(2);
      expect(controller.dequeueCommands(1, 1)).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    } finally { controller.stop(); grant.end(); }
  });
  it('clones input and output, accepts late replies once, and never overwrites an undrained batch', async () => {
    const reply = deferred<Command[]>();
    const decide = vi.fn<Strategy['decide']>(snapshot => {
      snapshot.observation.researched.push('not-authoritative');
      return reply.promise;
    });
    const controller = new LiveController({ createStrategy: () => ({ decide }) });
    const pending = controller.requestDecision(input, 10, 1);
    await Promise.resolve();
    expect(input.observation.researched).not.toContain('not-authoritative');
    expect(controller.dequeueCommands(11, 1)).toEqual([]);
    await controller.requestDecision(input, 11, 1);
    expect(decide).toHaveBeenCalledTimes(1);
    const commands = [structuredClone(command)];
    reply.resolve(commands); await pending;
    commands[0].player = 1;
    await vi.advanceTimersByTimeAsync(1000);
    await controller.requestDecision(input, 30, 1);
    expect(decide).toHaveBeenCalledTimes(1);
    expect(controller.dequeueCommands(30, 1)).toEqual([command]);
    expect(controller.dequeueCommands(31, 1)).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
    controller.stop();
  });

  it('bounds fast empty replies to the wall-clock cadence, not requester frequency', async () => {
    const decide = vi.fn<Strategy['decide']>(() => []);
    const controller = new LiveController({ createStrategy: () => ({ decide }) });
    await controller.requestDecision(input, 0, 0);
    controller.dequeueCommands(0, 0);
    for (let i = 1; i < 20; i++) {
      await vi.advanceTimersByTimeAsync(50);
      await controller.requestDecision(input, i, 0);
    }
    expect(decide).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(50);
    await controller.requestDecision(input, 20, 0);
    expect(decide).toHaveBeenCalledTimes(2);
    controller.stop();
  });

  it.each([
    ['null', [], 'invalid-command-batch'],
    ['{}', [], 'invalid-command-batch'],
    ['[{"kind":"move","player":2}]', [], 'invalid-command-dropped'],
    ['[{"kind":"stop","player":2}]', [], 'invalid-command-dropped'],
    ['[{"kind":"stop","player":1,"entityIds":[1]}]', [], 'invalid-command-dropped'],
    ['[{"kind":"stop","player":3,"entityIds":[1]}]', [], 'invalid-command-dropped'],
    ['[{"kind":"tribute","player":2,"recipient":3,"resource":"food","amount":1}]', [], 'invalid-command-dropped'],
    [JSON.stringify([command, { kind: 'order', player: 2, entityIds: [1], target: { x: 'bad', y: 0 } }]), [command], 'invalid-command-dropped'],
    [JSON.stringify(Array.from({ length: MAX_LIVE_COMMANDS + 1 }, () => command)), Array.from({ length: MAX_LIVE_COMMANDS }, () => command), 'invalid-command-dropped'],
  ] as const)('drops invalid/foreign/excess commands without permanently killing the seat (#461): %s', async (json, expected, expectedReason) => {
    const statuses: LiveControllerStatus[] = [];
    // Deliberately exercise the runtime JSON boundary, not a fake Command cast.
    const controller = new LiveController({
      createStrategy: () => ({ decide: () => JSON.parse(json) }), onStatus: s => statuses.push(s),
    });
    await controller.requestDecision(input, 0, 0);
    expect(controller.dequeueCommands(1, 0)).toEqual(expected);
    expect(statuses).toContainEqual({ phase: 'discarded', reason: expectedReason });
    expect(controller.failureReason).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1000);
    expect(controller.canRequest()).toBe(true);
    controller.stop();
  });

  it('times out promptly, calls real stop, and retains the lock for noncooperative decide across restart', async () => {
    const old = deferred<Command[]>(), stopping = deferred<void>();
    const stop = vi.fn(() => stopping.promise);
    const factory = vi.fn((): Strategy => ({ decide: () => old.promise, stop }));
    const statuses: LiveControllerStatus[] = [];
    const controller = new LiveController({ createStrategy: factory, timeoutMs: 20, onStatus: s => statuses.push(s) });
    const pending = controller.requestDecision(input, 0, 0);
    await vi.advanceTimersByTimeAsync(20);
    await pending;
    expect(stop).toHaveBeenCalledTimes(1);
    expect(statuses).toContainEqual({ phase: 'failed', reason: 'timeout' });
    expect(vi.getTimerCount()).toBe(0);
    controller.reset(1);
    await vi.advanceTimersByTimeAsync(1000);
    await controller.requestDecision(input, 0, 1);
    expect(factory).toHaveBeenCalledTimes(1);
    old.resolve([command]); await vi.advanceTimersByTimeAsync(0);
    expect(controller.canRequest()).toBe(false); // stop is still outstanding
    stopping.resolve(); await vi.advanceTimersByTimeAsync(0);
    expect(controller.dequeueCommands(1, 1)).toEqual([]);
    expect(controller.canRequest()).toBe(true);
    controller.stop();
  });

  it.each(['restart', 'pause', 'stop'] as const)('discards in-flight results on %s, without a phantom overlapping request', async action => {
    const old = deferred<Command[]>();
    const stop = vi.fn();
    const factory = vi.fn((): Strategy => ({ decide: () => old.promise, stop }));
    const controller = new LiveController({ createStrategy: factory });
    const pending = controller.requestDecision(input, 0, 0);
    await Promise.resolve();
    if (action === 'restart') controller.reset(1);
    else if (action === 'pause') controller.setActive(false);
    else controller.stop();
    await pending;
    expect(stop).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    controller.setActive(true);
    await vi.advanceTimersByTimeAsync(1000);
    await controller.requestDecision(input, 0, action === 'restart' ? 1 : 0);
    expect(factory).toHaveBeenCalledTimes(1);
    old.resolve([command]); await vi.advanceTimersByTimeAsync(0);
    expect(controller.dequeueCommands(1, action === 'restart' ? 1 : 0)).toEqual([]);
    if (action !== 'stop') {
      await controller.requestDecision(input, 0, action === 'restart' ? 1 : 0);
      expect(factory).toHaveBeenCalledTimes(2);
    } else {
      await controller.requestDecision(input, 0, 1);
      expect(factory).toHaveBeenCalledTimes(1);
    }
    controller.stop();
  });

  it('drops an already buffered batch on pause and generation mismatch', async () => {
    const controller = new LiveController({ createStrategy: () => ({ decide: () => [command] }) });
    await controller.requestDecision(input, 0, 0);
    expect(controller.dequeueCommands(1, 1)).toEqual([]);
    await vi.advanceTimersByTimeAsync(1000);
    await controller.requestDecision(input, 1, 0);
    controller.setActive(false); controller.setActive(true);
    expect(controller.dequeueCommands(2, 0)).toEqual([]);
    controller.stop();
  });

  it.each(['factory', 'sync', 'async', 'cleanup-sync', 'cleanup-async'] as const)('sanitizes %s failures without leaking secrets', async mode => {
    const statuses: LiveControllerStatus[] = [];
    const secret = 'private provider diagnostic';
    const createStrategy = vi.fn((): Strategy => {
      if (mode === 'factory') throw new Error(secret);
      return {
        decide: () => {
          if (mode === 'sync') throw new Error(secret);
          return Promise.reject(new Error(secret));
        },
        stop: () => {
          if (mode === 'cleanup-sync') throw new Error(secret);
          if (mode === 'cleanup-async') return Promise.reject(new Error(secret));
        },
      };
    });
    const controller = new LiveController({ createStrategy, onStatus: s => statuses.push(s) });
    await controller.requestDecision(input, 0, 0);
    await vi.advanceTimersByTimeAsync(1000);
    await controller.requestDecision(input, 1, 0);
    expect(createStrategy).toHaveBeenCalledTimes(1);
    expect(statuses.some(s => s.phase === 'failed')).toBe(true);
    if (mode === 'cleanup-sync' || mode === 'cleanup-async') {
      expect(statuses).toContainEqual({ phase: 'discarded', reason: 'cleanup-failed' });
    }
    expect(JSON.stringify(statuses)).not.toContain(secret);
    expect(vi.getTimerCount()).toBe(0);
    controller.stop();
  });

  it('isolates a throwing status observer and rejects unbounded timing configuration', async () => {
    const createStrategy = (): Strategy => ({ decide: () => [command] });
    const controller = new LiveController({ createStrategy, onStatus: () => { throw new Error('observer'); } });
    await controller.requestDecision(input, 0, 0);
    expect(controller.dequeueCommands(1, 0)).toEqual([command]);
    controller.stop();
    for (const decisionIntervalMs of [0, -1, NaN, Infinity, 60_001]) {
      expect(() => new LiveController({ createStrategy, decisionIntervalMs })).toThrow('cadence');
    }
    for (const timeoutMs of [0, -1, NaN, Infinity, 300_001]) {
      expect(() => new LiveController({ createStrategy, timeoutMs })).toThrow('timeout');
    }
  });

  it('speaks for an explicit army seat through the injected scoped gate and attributes rejections to that seat', async () => {
    const command3: Command = { kind: 'stop', player: 3, entityIds: [7] };
    const inputs: StrategyInputMessage[] = [];
    let round = 0;
    const controller = new LiveController({
      commandSeat: 3,
      validateCommand: command => command.player === 3,
      createStrategy: () => ({
        decide: snapshot => { inputs.push(snapshot); return round++ === 0 ? [command3] : []; },
      }),
    });
    await controller.requestDecision(input, 0, 0);
    expect(controller.dequeueCommands(1, 0)).toEqual([command3]);
    controller.recordRejection(5, command3, 'no owned units matched');
    await vi.advanceTimersByTimeAsync(1000);
    await controller.requestDecision(input, 6, 0);
    // Rejection feedback names the controller's own seat, not the legacy P2.
    expect(inputs[1].rejected).toEqual([{
      time: 5 * TICK_SECONDS, player: 3, command: command3, reason: 'no owned units matched',
    }]);
    controller.stop();
  });

  it('drops army-seat orders without a scoped gate and drops spoofed foreign-seat orders without permanently failing the seat (#461)', async () => {
    const statuses: LiveControllerStatus[] = [];
    // The default gate stays the legacy two-player wire validator: seats 3..5
    // are strictly dropped with no fallback admission; a scoped gate is what admits them.
    const legacy = new LiveController({
      createStrategy: () => ({ decide: () => [{ kind: 'stop', player: 3, entityIds: [1] }] }),
      onStatus: status => statuses.push(status),
    });
    await legacy.requestDecision(input, 0, 0);
    expect(legacy.dequeueCommands(1, 0)).toEqual([]);
    expect(statuses).toContainEqual({ phase: 'discarded', reason: 'invalid-command-dropped' });
    expect(legacy.failureReason).toBeUndefined();
    legacy.stop();
    const spoofer = new LiveController({
      commandSeat: 4,
      validateCommand: command => command.player === 4,
      createStrategy: () => ({ decide: () => [{ kind: 'stop', player: 2, entityIds: [1] }] }),
      onStatus: status => statuses.push(status),
    });
    await spoofer.requestDecision(input, 0, 0);
    expect(spoofer.dequeueCommands(1, 0)).toEqual([]);
    expect(statuses).toContainEqual({ phase: 'discarded', reason: 'invalid-command-dropped' });
    expect(spoofer.failureReason).toBeUndefined();
    spoofer.stop();
    expect(() => new LiveController({
      commandSeat: 9 as unknown as PlayerId, createStrategy: () => ({ decide: () => [] }),
    })).toThrow('seat');
    expect(() => new LiveController({
      createStrategy: () => ({ decide: () => [] }), decisionIntervalMs: 0,
    })).toThrow('cadence');
  });

  it('keeps background-review strategies alive across draft-rejected & transient LLM errors, failing only on terminal errors (#461)', async () => {
    const statuses: LiveControllerStatus[] = [];
    const onReset = vi.fn();
    let emitReview: ((result: ReviewResult) => void) | undefined;
    const stop = vi.fn(async () => {});
    const controller = new LiveController({
      onStatus: s => statuses.push(s),
      onReset,
      createStrategy(onReview) {
        emitReview = onReview;
        return {
          backgroundReviews: true,
          decide: () => [command],
          stop,
          drain: async () => {},
        };
      },
    });
    await controller.requestDecision(input, 0, 0);
    expect(controller.dequeueCommands(1, 0)).toEqual([command]);

    // 5 consecutive draft-rejected reviews NEVER trip INVALID_REVIEW_LIMIT or fail the seat.
    for (let i = 0; i < 5; i++) emitReview?.('draft-rejected');
    expect(controller.failureReason).toBeUndefined();
    expect(stop).not.toHaveBeenCalled();

    // Transient errors NEVER dispose the background-review strategy.
    for (const code of ['timeout', 'provider-rate-limit', 'network', 'service-unavailable', 'provider-error', 'verification-unavailable', 'stale-reply'] as const) {
      emitReview?.(new OpenCodeError(code, 'transient'));
    }
    expect(controller.failureReason).toBeUndefined();
    expect(stop).not.toHaveBeenCalled();

    // Pause/resume does not invoke onReset; match restart does!
    controller.setActive(false);
    controller.setActive(true);
    expect(onReset).not.toHaveBeenCalled();

    // Re-attach strategy and verify terminal auth error DOES fail closed.
    await vi.advanceTimersByTimeAsync(1000);
    await controller.requestDecision(input, 20, 0);
    emitReview?.(new OpenCodeError('route-refused', 'revoked'));
    expect(controller.failureReason).toBe('route-refused');
    expect(controller.isFailed).toBe(true);

    // Explicit match restart invokes onReset and clears terminal failure cleanly.
    controller.reset(1);
    expect(onReset).toHaveBeenCalledExactlyOnceWith(1);
    expect(controller.failureReason).toBeUndefined();
    expect(controller.isFailed).toBe(false);
    controller.stop();
  });
});
