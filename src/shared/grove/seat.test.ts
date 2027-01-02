import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { brotliDecompressSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OpenCodeClient, type OpenCodeModelRef } from '../../headless/opencode-client';
import type { StrategyInputMessage } from '../../protocol/types';
import { TICKS_PER_SECOND } from '../../sim/data';
import { createGame } from '../../sim/game';
import { createArmyGame } from '../../sim/army-scenario';
import { FALLBACK_RULES } from '../../sim/data';
import { observe } from '../../sim/observe';
import { playerFor, visibilityFor } from '../../sim/army-teams';
import type { BuildingKind, Command, Entity, Point } from '../../sim/types';
import { LiveController, MAX_LIVE_COMMANDS, type LiveStrategy } from '../live-controller';
import { LiveAiMindStore } from '../live-mind';
import { SharedMatch } from '../match';
import { validateCommandForState } from '../../protocol/validate';
import { groveLiveFactory, groveLockstep, liveOrder } from './seat';
import { constructionScreen } from './sites';
import { opposition } from './opposition';
import { economy } from './eco';
import { createPrompt } from './prompt';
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
  const onStatus = vi.fn();
  const controller = new LiveController({
    ...timing, onStatus, createStrategy(failed) {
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
  return { calls, listModels, seats, controller, match, request, advance, onStatus };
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

  it.each(['pause', 'restart', 'stop'])('drops a stale review on %s and drains the actual transport', async action => {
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
    // Restarting resets the per-match request budget cleanly so the new match can still run reviews (#461)!
    match.restart(375, 'arabia');
    await request();
    expect(controller.failureReason).toBeUndefined();
    expect(calls).toHaveLength(3);
  });

  it('treats background review timeout and transient provider errors as non-fatal, keeping local Grove plan alive and retrying after backoff (#461)', async () => {
    const { match, calls, controller, request, advance, onStatus } = await fixture(4);
    const actor = militia(match);
    match.state.tick = 20;
    await request();
    expect(calls).toHaveLength(1);
    // Timeout on the background review MUST NOT fail the seat or stop local execution!
    await vi.advanceTimersByTimeAsync(5000);
    expect(controller.failureReason).toBeUndefined();
    expect(onStatus).toHaveBeenCalledWith({ phase: 'discarded', reason: 'timeout' });
    // Local opening routine still executes uninterrupted during backoff (t = 4s < 1 + 10s).
    match.state.tick = 80;
    await request();
    expect(advance()).toContainEqual({ kind: 'stop', player: 2, entityIds: [actor.id] });
    expect(calls).toHaveLength(1);
    // After 10s backoff (t = 12s >= 1 + 10s), review automatically retries and succeeds!
    match.state.tick = 240;
    await request();
    expect(calls).toHaveLength(2);
    calls[1].resolve(wire(push));
    await vi.advanceTimersByTimeAsync(0);
    expect(controller.reviewStatus).toEqual({ reviewsAccepted: 1, reviewsRejected: 0, reason: null });
    expect(controller.failureReason).toBeUndefined();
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
    expect(controller.failureReason).toBeUndefined();
    expect(calls).toHaveLength(3);
    const actor = militia(match);
    match.state.tick = 403 * 20;
    await request();
    expect(advance()).toContainEqual({ kind: 'stop', player: 2, entityIds: [actor.id] });
    expect(calls).toHaveLength(3);
    expect(controller.reviewStatus).toEqual({ reviewsAccepted: 3, reviewsRejected: 0, reason: null });
  });

  it('caps an actual oversized army batch before controller validation', async () => {
    const { match, controller, request, advance } = await fixture();
    for (let i = 0; i < 70; i++) militia(match);
    await request();
    expect(controller.failureReason).toBeUndefined();
    expect(advance()).toHaveLength(MAX_LIVE_COMMANDS);
  });

  it.each([
    [new Error('private provider details'), 'request-failed'],
    [{ _tag: 'ProviderRequestError', reason: 'rate_limit' }, 'provider-rate-limit'],
    [{ _tag: 'ProviderRequestError', reason: 'other' }, 'provider-error'],
  ] as const)('keeps local Grove routine alive on transient generation failure and retries after backoff (%#)', async (error, code) => {
    const { calls, controller, request, advance, match, onStatus } = await fixture();
    await request();
    advance();
    calls[0].reject(error);
    await vi.advanceTimersByTimeAsync(0);
    expect(controller.failureReason).toBeUndefined();
    expect(onStatus).toHaveBeenCalledWith({ phase: 'discarded', reason: code });
    const actor = militia(match);
    match.state.tick = 300; // 15s > 10s backoff
    await request();
    expect(calls).toHaveLength(2);
    expect(advance()).toContainEqual({ kind: 'stop', player: 2, entityIds: [actor.id] });
  });

  it.each([
    [{ _tag: 'ModelNotFoundError' }, 'model-not-found'],
    [{ _tag: 'ProviderRequestError', reason: 'authentication' }, 'provider-authentication'],
  ] as const)('fails closed on unrecoverable terminal config/auth errors (%#)', async (error, code) => {
    const { calls, controller, request, advance, match } = await fixture();
    await request();
    calls[0].reject(error);
    await vi.advanceTimersByTimeAsync(0);
    expect(controller.failureReason).toBe(code);
    expect(controller.reviewStatus).toEqual({ reviewsAccepted: 0, reviewsRejected: 0, reason: code });
    match.state.tick = 3000;
    await request();
    expect(calls).toHaveLength(1);
    expect(advance()).toEqual([]);
  });

  // All five measured Astra replies were bare. Exercise their exact payload
  // with synthetic formatting wrappers (including bracketed notes/markdown),
  // not a weakened version of the schema.
  const bare = '{"workerCap":26,"stance":"hold","investSmith":true,"gatherStone":false,"scout":"ring","wave":6,"development":"balanced","formation":"focus"}';
  it.each([
    bare,
    `\`\`\`json\n${bare}\n\`\`\``,
    `My order:\n${bare}\nHold for now.`,
    `[Seat 5 Plan]\n${bare}`,
    `Note [Feudal]:\n\`\`\`json\n${bare}\n\`\`\`\n[End]`,
    `[1] Order: ${bare} [ok]`,
  ])(
    'accepts exactly one order in a response, including bracketed notes/markdown outside JSON (%#)', async text => {
      expect(liveOrder(text)).toEqual(OPENING);
      const { calls, controller, request, advance, match } = await fixture();
      await request();
      calls[0].resolve({ data: { text } });
      advance();
      match.state.tick = 2400;
      await request();
      expect(controller.reviewStatus).toEqual({ reviewsAccepted: 1, reviewsRejected: 0, reason: null });
      expect(calls[1].prompt).toContain('Previous order: {"workerCap":26,"stance":"hold"');
    });

  it.each([`${bare}\n${bare}`, `[${bare}]`, `{"order":${bare}}`, '{bad}', 'not json',
    JSON.stringify({ ...push, extra: true }), JSON.stringify({ ...push, workerCap: 41 }),
    JSON.stringify({ ...push, formation: undefined }), JSON.stringify({ ...push, investSmith: 1 })])(
    'spends the invalid review, retains the opening and waits for normal cadence (%#)', async text => {
      const { calls, controller, request, advance, match, onStatus } = await fixture(2);
      await request();
      calls[0].resolve({ data: { text } });
      advance();
      const actor = militia(match);
      match.state.tick = 117 * 20;
      await request();
      expect(advance()).toContainEqual({ kind: 'stop', player: 2, entityIds: [actor.id] });
      expect(controller.reviewStatus).toEqual({ reviewsAccepted: 0, reviewsRejected: 1, reason: 'reply-invalid' });
      expect(onStatus).toHaveBeenCalledWith({ phase: 'discarded', reason: 'reply-invalid' });
      expect(calls).toHaveLength(1);
      match.state.tick = 120 * 20;
      await request();
      expect(calls[1].prompt).toContain('Previous order: null');
      calls[1].resolve(wire(push));
      await vi.advanceTimersByTimeAsync(0);
      expect(controller.reviewStatus).toEqual({ reviewsAccepted: 1, reviewsRejected: 1, reason: null });
      // Within the same match, cap=2 stops further reviews while local routine keeps running;
      // match restart resets the per-match budget cleanly (#461).
      match.state.tick = 240 * 20;
      await request();
      expect(calls).toHaveLength(2);
      match.restart(375, 'arabia');
      await request();
      expect(controller.failureReason).toBeUndefined();
      expect(calls).toHaveLength(3);
    });

  it('keeps the accepted order until three consecutive invalid replies, then stops the seat', async () => {
    const { calls, controller, request, advance, match } = await fixture(7);
    for (const [i, response] of [null, null, push, null, null, null].entries()) {
      match.state.tick = i * 120 * 20;
      await request();
      expect(calls).toHaveLength(i + 1);
      if (i > 2) expect(calls[i].prompt).toContain('"stance":"push"');
      calls[i].resolve(wire(response));
      await vi.advanceTimersByTimeAsync(0);
      if (i < 5) expect(controller.failureReason).toBeUndefined();
      else expect(controller.failureReason).toBe('replies-invalid');
      const commands = advance();
      if (i === 5) expect(commands).toEqual([]);
    }
    expect(controller.reviewStatus).toEqual({ reviewsAccepted: 1, reviewsRejected: 5, reason: 'replies-invalid' });
    match.state.tick += 2400;
    await request();
    expect(advance()).toEqual([]);
    expect(calls).toHaveLength(6);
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

describe('Grove multi-seat (1..5), team opposition & Inca generalization (#457)', () => {
  it('treats same-team seats as allies (never enemies) across allies, teams, and players metadata while preserving 1v1 fallback', () => {
    const baseObs = observe(createGame(374), 2);
    // Legacy 1v1 without teams: player 1 is enemy, player 2 & gaia are not.
    const duel = opposition(baseObs);
    expect(duel.hasTeams).toBe(false);
    expect(duel.enemy({ owner: 1, hp: 40 })).toBe(true);
    expect(duel.enemy({ owner: 2, hp: 40 })).toBe(false);
    expect(duel.enemy({ owner: 0, hp: 40 })).toBe(false);
    expect(duel.enemy({ owner: 1, hp: 0 })).toBe(false);

    // Explicit `teams` map on seat 3 (Team 1 = seats 1,2,3; Team 2 = seats 4,5).
    const withTeams = opposition({
      ...baseObs,
      player: 3,
      teams: { 1: 1, 2: 1, 3: 1, 4: 2, 5: 2 },
    } as typeof baseObs);
    expect(withTeams.hasTeams).toBe(true);
    expect(withTeams.allySeats).toEqual([1, 2]);
    expect(withTeams.enemySeats).toEqual([4, 5]);
    expect(withTeams.enemy({ owner: 1, hp: 50 })).toBe(false);
    expect(withTeams.enemy({ owner: 2, hp: 50 })).toBe(false);
    expect(withTeams.enemy({ owner: 3, hp: 50 })).toBe(false);
    expect(withTeams.enemy({ owner: 4, hp: 50 })).toBe(true);
    expect(withTeams.enemy({ owner: 5, hp: 50 })).toBe(true);
    expect(withTeams.ally({ owner: 1, hp: 50 })).toBe(true);
    expect(withTeams.ally({ owner: 4, hp: 50 })).toBe(false);

    // Explicit `players` team metadata on seat 5 (Team 2 = seats 4,5; Team 1 = seats 1,2,3).
    const withPlayers = opposition({
      ...baseObs,
      player: 5,
      players: { 1: { team: 1 }, 2: { team: 1 }, 3: { team: 1 }, 4: { team: 2 }, 5: { team: 2 } },
    } as typeof baseObs);
    expect(withPlayers.allySeats).toEqual([4]);
    expect(withPlayers.enemySeats).toEqual([1, 2, 3]);
    expect(withPlayers.enemy({ owner: 4, hp: 50 })).toBe(false);
    expect(withPlayers.enemy({ owner: 3, hp: 50 })).toBe(true);
  });

  it('drives Britons Seat 3 (ally) and Inca Seat 5 (enemy) in a 5-seat 3v2 match, rejects unsupported civs, and never attacks allies', async () => {
    const civRules = {
      ...FALLBACK_RULES,
      civilizations: {
        britons: { ...FALLBACK_RULES, civilization: { ...FALLBACK_RULES.civilization, key: 'britons' } },
        incas: { ...FALLBACK_RULES, civilization: { ...FALLBACK_RULES.civilization, key: 'incas' } },
      },
    };
    const state = createArmyGame(457, civRules, [
      { id: 1, team: 1, civ: 'britons' },
      { id: 2, team: 1, civ: 'incas' },
      { id: 3, team: 1, civ: 'britons' },
      { id: 4, team: 2, civ: 'britons' },
      { id: 5, team: 2, civ: 'incas' },
    ]);

    // Place an allied Seat 1 villager right next to Seat 3's militia so any ally-targeting bug would fire.
    const tc3 = state.entities.find(e => e.owner === 3 && e.kind === 'town-center')!;
    const allyVilId = state.nextId++;
    state.entities.push({
      id: allyVilId, kind: 'villager', owner: 1, hp: 25, maxHp: 25, radius: 0.35,
      position: { x: tc3.position.x + 3, y: tc3.position.y }, activity: 'idle', order: { kind: 'idle' },
    });
    const militia3Id = state.nextId++;
    state.entities.push({
      id: militia3Id, kind: 'militia', owner: 3, hp: 40, maxHp: 40, radius: 0.35,
      position: { x: tc3.position.x + 1.5, y: tc3.position.y }, activity: 'idle', order: { kind: 'idle' },
    });

    const { client, calls } = deferredClient();
    const mind3 = new LiveAiMindStore({ seat: 3, strategy: 'grove', providerID: model.providerID, modelID: model.id, requestLimit: 4 });
    const mind5 = new LiveAiMindStore({ seat: 5, strategy: 'grove', providerID: model.providerID, modelID: model.id, requestLimit: 4 });
    const opt3 = await groveLiveFactory({
      player: 3, client, model, authorize: true, lifetimeRequestCap: 4, timeoutMs: 5000, mind: mind3,
      validateCommand: c => c.player === 3 && validateCommandForState(state, c),
    });
    const opt5 = await groveLiveFactory({
      player: 5, client, model, authorize: true, lifetimeRequestCap: 4, timeoutMs: 5000, mind: mind5,
      validateCommand: c => c.player === 5 && validateCommandForState(state, c),
    });
    const c3 = new LiveController(opt3);
    const c5 = new LiveController(opt5);
    cleanups.push(() => {
      c3.stop();
      c5.stop();
      for (const call of calls) call.resolve(wire(OPENING));
    });

    // Queue an allied flare/chat directive for Seat 3 before its first review.
    mind3.enqueueDirective('[Ally Flare from Seat 1 at (42, 58)]', 'Seat 1');

    const obs3 = observe(state, 3);
    const obs5 = observe(state, 5);
    await vi.advanceTimersByTimeAsync(100);
    await c3.requestDecision({ type: 'observation', observation: obs3, text: '', rejected: [] }, state.tick, 0);
    await c5.requestDecision({ type: 'observation', observation: obs5, text: '', rejected: [] }, state.tick, 0);

    expect(c3.failureReason).toBeUndefined();
    expect(c5.failureReason).toBeUndefined();
    const cmds3 = c3.dequeueCommands(state.tick, 0);
    const cmds5 = c5.dequeueCommands(state.tick, 0);
    expect(cmds3.length).toBeGreaterThan(0);
    expect(cmds5.length).toBeGreaterThan(0);
    expect(cmds3.every(c => c.player === 3)).toBe(true);
    expect(cmds5.every(c => c.player === 5)).toBe(true);
    // Seat 3 MUST NEVER attack allied Seat 1's villager!
    expect(cmds3.some(c => c.kind === 'order' && c.targetId === allyVilId)).toBe(false);

    // Check prompts: Seat 3 includes allied flare context & team info; Seat 5 includes Inca roster/Settlement notes.
    expect(calls).toHaveLength(2);
    expect(calls[0].prompt).toContain('[Ally Flare from Seat 1 at (42, 58)]');
    expect(calls[0].prompt).toContain('Allied teammate chat / map flare');
    expect(calls[0].prompt).toContain('Shared team match, Britons seat 3');
    expect(calls[1].prompt).toContain('Shared team match, Inca seat 5');
    expect(calls[1].prompt).toContain('Inca civilization notes: Settlements');

    // Also verify singular `'inca'` civ key works and unsupported civs fail closed.
    const stratInca = opt5.createStrategy();
    const obsIncaAlias = { ...obs5, civilization: 'inca', time: obs5.time + 3 };
    expect(() => stratInca.decide({ type: 'observation', observation: obsIncaAlias, text: '', rejected: [] })).not.toThrow();
    for (const call of calls) call.resolve(wire(OPENING));
    await stratInca.stop?.();

    const stratBad = opt5.createStrategy();
    const obsBadCiv = { ...obs5, civilization: 'franks', time: obs5.time + 6 };
    expect(() => stratBad.decide({ type: 'observation', observation: obsBadCiv, text: '', rejected: [] }))
      .toThrow(/supported Britons or Inca/);
    await stratBad.stop?.();
  });

  it('handles Inca Settlement drop-offs and eco upgrades in eco.ts without affecting Britons prompts', () => {
    const state = createGame(4570);
    state.entities = state.entities.filter(e => e.kind === 'town-center');
    state.terrain.fill(0);
    state.elevation.fill(0);
    const tc = state.entities.find(e => e.owner === 2 && e.kind === 'town-center')!;
    tc.position = { x: 40, y: 40 };
    const vis = visibilityFor(state, 2);
    vis.visible.fill(1);
    vis.explored.fill(1);
    const p2 = playerFor(state, 2);
    p2.age = 1;
    p2.food = 300;
    p2.wood = 200;
    p2.gold = 100;
    p2.population = 14;
    state.populationLimit = 30;

    const addBuilding = (kind: BuildingKind, at: Point) => {
      state.entities.push({
        id: state.nextId++, kind, owner: 2, hp: 600, maxHp: 600, radius: 1,
        position: { ...at }, order: { kind: 'idle' }, activity: 'idle',
      } as Entity);
    };
    const farTree: Entity = {
      id: state.nextId++, kind: 'resource', owner: 0, radius: 0.5, hp: 1, maxHp: 1,
      amount: 500, node: 'tree', resourceKind: 'wood', position: { x: 54, y: 40 },
      order: { kind: 'idle' }, activity: 'idle',
    } as Entity;
    state.entities.push(farTree);
    for (let i = 0; i < 14; i++) {
      state.entities.push({
        id: state.nextId++, kind: 'villager', owner: 2, hp: 25, maxHp: 25, radius: 0.35,
        position: i === 0 ? { x: 53.3, y: 40 } : { x: 37 + (i % 5), y: 36 + Math.floor(i / 5) },
        order: i === 0 ? { kind: 'gather', targetId: farTree.id } : { kind: 'idle' },
        activity: i === 0 ? 'gathering' : 'idle',
      } as Entity);
    }

    // Without a Settlement yet, Inca Feudal economy places a Settlement (not a Lumber Camp) near unserved wood.
    const incaObsNoCamp = { ...observe(state, 2), civilization: 'inca' as const };
    const first = economy(incaObsNoCamp, { workerCap: 26, investSmith: true, development: 'balanced' }, []);
    expect(first.some(c => c.kind === 'build' && c.building === 'settlement')).toBe(true);
    expect(first.some(c => c.kind === 'build' && c.building === 'lumber-camp')).toBe(false);

    // With a completed Settlement, Inca researches Double-Bit Axe at the Settlement.
    addBuilding('settlement', { x: 52, y: 40 });
    const incaObsWithSettlement = { ...observe(state, 2), civilization: 'incas' as const };
    const second = economy(incaObsWithSettlement, { workerCap: 26, investSmith: true, development: 'balanced' }, []);
    expect(second.some(c => c.kind === 'research' && c.tech === 'double-bit-axe')).toBe(true);

    // Frozen Britons prompt stays free of Inca notes.
    const frozenPrompt = createPrompt(true)({ ...observe(state, 2), civilization: 'britons' }, null);
    expect(frozenPrompt).not.toContain('Inca civilization notes');

    // constructionScreen aliases Inca settlement to a real 3x3 obstacle/geometry footprint (#461)
    // so settlements block overlapping placements and check real clearance instead of radius 0.
    const screen = constructionScreen(incaObsWithSettlement);
    expect(screen.validSite('settlement', { x: 52, y: 40 })).toBe(false);
    expect(screen.validSite('house', { x: 53, y: 40 })).toBe(false); // overlaps 3x3 settlement at (52, 40)
    expect(screen.validSite('settlement', { x: 46, y: 46 })).toBe(true); // clear open grass
  });
});
