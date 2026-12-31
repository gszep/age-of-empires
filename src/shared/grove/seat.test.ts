import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { brotliDecompressSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OpenCodeClient, type OpenCodeModelRef } from '../../headless/opencode-client';
import type { StrategyInputMessage } from '../../protocol/types';
import { TICKS_PER_SECOND } from '../../sim/data';
import { createGame } from '../../sim/game';
import { observe } from '../../sim/observe';
import type { Command, Entity } from '../../sim/types';
import { LiveController, MAX_LIVE_COMMANDS, type LiveStrategy } from '../live-controller';
import { SharedMatch } from '../match';
import { groveLiveFactory, groveLockstep } from './seat';
import { OPENING } from './plan';
import frozen from './frozen.json';

const model = { id: 'strategy', providerID: 'fixture', variant: 'pinned' };
const catalogue = { data: [{ ...model, type: 'chat', enabled: true }] };
const push = { ...OPENING, stance: 'push', wave: 1 };
const wire = (plan: unknown) => ({ data: { text: JSON.stringify(plan) } });
const initial = createGame(374);

// The public fixture uses open simulation rules. Give only the strategy's
// observation the required profile label, exactly as in the frozen harness.
function input(match: SharedMatch): StrategyInputMessage {
  return { type: 'observation', observation: { ...observe(match.state, 2), civilization: 'britons' },
    text: '', rejected: [] };
}

function deferredClient(list = async (): Promise<unknown> => catalogue) {
  const calls: {
    prompt: string; model: OpenCodeModelRef; signal: AbortSignal;
    resolve(value: unknown): void; reject(error: unknown): void;
  }[] = [];
  const listModels = vi.fn(list);
  const client = OpenCodeClient.withTransport({
    listModels,
    generateText: (request, signal) => new Promise((resolve, reject) => {
      calls.push({ ...request, signal, resolve, reject }); // Intentionally ignores abort.
    }),
  });
  return { client, calls, listModels };
}

const cleanups: (() => void)[] = [];
beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] }));
afterEach(async () => {
  for (const close of cleanups.splice(0)) close();
  await vi.advanceTimersByTimeAsync(0);
  const timers = vi.getTimerCount();
  vi.useRealTimers();
  expect(timers).toBe(0);
});

async function fixture(cap = 4) {
  const { client, calls, listModels } = deferredClient();
  const ref = { ...model };
  const options = groveLiveFactory({ client, model: ref, authorize: true, lifetimeRequestCap: cap, timeoutMs: 5000 });
  Object.assign(ref, { id: 'wrong', providerID: 'changed', variant: 'mutated' });
  const { createStrategy, ...timing } = await options;
  const seats: LiveStrategy[] = [];
  const controller = new LiveController({
    ...timing, createStrategy(failed) {
      const seat = createStrategy(failed);
      seats.push(seat);
      return seat;
    },
  });
  const match = new SharedMatch(structuredClone(initial), undefined, controller);
  cleanups.push(() => {
    controller.stop();
    for (const call of calls) call.resolve(wire(OPENING));
  });
  const request = async () => {
    await vi.advanceTimersByTimeAsync(100);
    await controller.requestDecision(input(match), match.state.tick, match.settings.generation);
  };
  const advance = () => {
    const tick = match.advance();
    if (tick.type !== 'tick') throw new Error('Expected tick');
    return tick.commands;
  };
  return { calls, listModels, seats, controller, match, request, advance };
}

// A moving militia at home receives Stop under hold, but an idle one
// receives a new outbound attack-move under push with wave = 1.
function militia(match: SharedMatch) {
  const home = match.state.entities.find(e => e.owner === 2 && e.kind === 'town-center')!;
  const { hp, radius } = match.state.rules.units.militia;
  const unit: Entity = {
    id: match.state.nextId++, kind: 'militia', owner: 2, hp, maxHp: hp, radius,
    position: { x: home.position.x - 5, y: home.position.y }, activity: 'moving',
    order: { kind: 'move', target: { x: 10, y: 10 } },
  };
  match.state.entities.push(unit);
  return unit;
}

describe('Grove on a shared live seat', () => {
  it('requires authorization, a bounded budget and a validated enabled chat model', async () => {
    const { client, listModels, calls } = deferredClient();
    await expect(groveLiveFactory({ client, model })).rejects.toThrow('explicit authorization');
    for (const lifetimeRequestCap of [0, -1, 1.5, NaN, Infinity]) {
      await expect(groveLiveFactory({ client, model, authorize: true, lifetimeRequestCap })).rejects.toThrow('cap');
    }
    expect(listModels).not.toHaveBeenCalled();
    for (const entry of [{ providerID: 'other' }, { enabled: false }, { type: 'embedding' }]) {
      listModels.mockResolvedValueOnce({ data: [{ ...model, ...entry }] });
      await expect(groveLiveFactory({ client, model, authorize: true })).rejects.toThrow();
    }
    expect(calls).toHaveLength(0);
  });

  it('applies every pending-review routine and human order; adopts the plan later, deterministically', async () => {
    async function play() {
      const { match, calls, controller, request, advance } = await fixture(1);
      const actor = militia(match);
      const human: Command = { kind: 'stop', player: 1, entityIds: [
        match.state.entities.find(e => e.owner === 1 && e.kind === 'villager')!.id,
      ] };
      const trace: Command[][] = [];
      for (let i = 0; i < 3; i++) {
        actor.order = { kind: 'move', target: { x: 10, y: 10 } };
        actor.activity = 'moving';
        await request();
        expect(calls).toHaveLength(1);
        expect(calls[0].model).toEqual(model);
        match.enqueue(1, human, reason => { throw new Error(reason); });
        const commands = advance();
        expect(commands[0]).toEqual(human);
        expect(commands).toContainEqual({ kind: 'stop', player: 2, entityIds: [actor.id] });
        trace.push(commands);
        await vi.advanceTimersByTimeAsync(100);
        expect(controller.canRequest(match.state.tick)).toBe(false);
        for (let j = 1; j < 60; j++) expect(advance()).toEqual([]);
        expect(controller.canRequest(match.state.tick)).toBe(true);
      }
      calls[0].resolve(wire(push));
      await vi.advanceTimersByTimeAsync(0);
      expect(actor.order.kind).toBe('idle');
      await request();
      const sent = advance();
      expect(sent).toContainEqual(expect.objectContaining({ kind: 'order', player: 2, entityIds: [actor.id] }));
      expect(calls).toHaveLength(1);
      expect(controller.failureReason).toBeUndefined();
      return [...trace, sent];
    }
    expect(await play()).toEqual(await play());
  });

  it.each(['pause', 'restart', 'timeout', 'stop'])('drops a stale review on %s and drains the actual transport', async action => {
    const { match, calls, controller, seats, request, advance, listModels } = await fixture(2);
    match.state.tick = 73; // Attach to an already running game.
    await request();
    expect(calls).toHaveLength(1);
    let drained = false;
    const pending = seats[0].drain!().then(() => { drained = true; });
    if (action === 'pause') {
      controller.setActive(false);
      controller.setActive(true);
    } else if (action === 'restart') {
      match.restart(374, 'arabia');
    } else if (action === 'timeout') {
      await vi.advanceTimersByTimeAsync(5000);
      expect(controller.failureReason).toBe('Strategy timed out');
      controller.setActive(false);
      controller.setActive(true);
      expect(controller.failureReason).toBe('Strategy timed out');
      match.restart(374, 'arabia');
    } else controller.stop();
    expect(calls[0].signal.aborted).toBe(true);
    await request();
    expect(calls).toHaveLength(1);
    expect(drained).toBe(false);
    expect(controller.canRequest()).toBe(false);
    expect(advance()).toEqual([]);
    calls[0].resolve(wire(push));
    await pending;
    await vi.advanceTimersByTimeAsync(0);
    expect(advance()).toEqual([]);
    if (action === 'stop') {
      expect(controller.canRequest()).toBe(false);
      return;
    }
    const actor = militia(match);
    await request();
    expect(advance()).toContainEqual({ kind: 'stop', player: 2, entityIds: [actor.id] });
    expect(calls).toHaveLength(2);
    expect(calls[1].prompt).toContain('Previous order: null');
    expect(calls[1].model).toEqual(model);
    expect(listModels).toHaveBeenCalledOnce();
    calls[1].resolve(wire(OPENING));
    await seats[1].drain!();
    match.restart(375, 'arabia');
    await request();
    expect(controller.failureReason).toBe('Strategy decision failed');
    expect(calls).toHaveLength(2);
    expect(advance()).toEqual([]);
  });

  it('counts only reviews, remembers damage while pending and schedules from the last review, not modulo', async () => {
    const { match, calls, controller, request, advance } = await fixture(3);
    const at = async (seconds: number) => {
      match.state.tick = seconds * 20;
      await request();
      advance();
    };
    await at(7);
    match.state.entities.find(e => e.owner === 2 && e.kind === 'town-center')!.hp--;
    await at(10);
    await at(34);
    calls[0].resolve(wire(push));
    await at(37);
    expect(calls).toHaveLength(2);
    expect(calls[1].prompt).toContain('Recent losses or threat');
    expect(calls[1].prompt).toContain('"stance":"push"');
    await at(120);
    await at(160); // A due review must still wait for the physical slot.
    expect(calls).toHaveLength(2);
    calls[1].resolve(wire(OPENING));
    await at(163);
    expect(calls).toHaveLength(3);
    calls[2].resolve(wire(OPENING));
    await at(240);
    await at(280);
    expect(controller.failureReason).toBeUndefined();
    await at(283);
    expect(controller.failureReason).toBe('Strategy decision failed');
    expect(calls).toHaveLength(3);
  });

  it('caps an actual oversized army batch before controller validation', async () => {
    const { match, controller, request, advance } = await fixture();
    for (let i = 0; i < 70; i++) militia(match);
    await request();
    expect(controller.failureReason).toBeUndefined();
    expect(advance()).toHaveLength(MAX_LIVE_COMMANDS);
  });

  it.each(['malformed', 'provider'])('fails closed on %s without retries or built-in orders', async mode => {
    const { calls, controller, request, advance, match } = await fixture();
    await request();
    if (mode === 'provider') calls[0].reject(new Error('private provider details'));
    else calls[0].resolve(wire({ ...push, extra: true }));
    await vi.advanceTimersByTimeAsync(0);
    expect(controller.failureReason).toBe('Strategy decision failed');
    match.state.tick = 3000;
    await request();
    expect(calls).toHaveLength(1);
    expect(advance()).toEqual([]);
  });

  it('matches the frozen lock-step command trace, including a change of plan', async () => {
    const reviews: number[] = [];
    const prompts: string[] = [];
    const client = OpenCodeClient.withTransport({
      listModels: async () => catalogue,
      generateText: async ({ prompt }) => {
        prompts.push(createHash('sha256').update(prompt).digest('hex'));
        const context = prompt.split('\n').find(line => line.startsWith('Context: '))!;
        reviews.push(JSON.parse(context.slice('Context: '.length)).time);
        return wire(frozen.replies[reviews.length - 1]);
      },
    });
    const seat = await groveLockstep({ client, model, authorize: true, lifetimeRequestCap: frozen.replies.length });
    // Use the original inputs, not freshly simulated observations which can
    // change as map generation, movement and economy evolve.
    const compressed = readFileSync(new URL('./inputs.json.br', import.meta.url));
    const inputs: StrategyInputMessage[] = JSON.parse(brotliDecompressSync(compressed).toString());
    const commands = [];
    expect(inputs).toHaveLength(frozen.config.maxTimeSeconds / frozen.config.decideIntervalSeconds);
    try {
      for (const [index, msg] of inputs.entries()) {
        expect(msg.observation.time).toBe(index * frozen.config.decideIntervalSeconds);
        const tick = msg.observation.time * TICKS_PER_SECOND;
        for (const command of await seat.decide(msg)) commands.push({ tick, command });
      }
    } finally { await seat.stop!(); }
    expect(reviews).toEqual(frozen.reviews);
    expect(commands).toStrictEqual(frozen.commands);
    expect(prompts).toEqual(frozen.prompts);
  });
});
