import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ARMY_REFERENCE_REFUSED, ArmyMatch } from './army-match';
import { parseArmyRoster, type ParsedArmyRoster, type RosterRules } from './army-roster';
import { createArmyGame } from '../sim/army-scenario';
import { addNode, addStartingEntity, applyCommand, placementLegal, stepGame } from '../sim/game';
import { isTileVisible, updateVisibility } from '../sim/visibility';
import { synchronizationHash } from './checksum';
import { occupiedSeats } from '../sim/army-teams';
import { FALLBACK_RULES } from '../sim/data';
import type { SimulationObservation } from '../sim/observe';
import type { Strategy } from '../headless/runner';
import type { StrategyInputMessage } from '../protocol/types';
import type { Command, GameState, PlayerId, Point } from '../sim/types';

const modelRef = { id: 'fixture-sentinel', providerID: 'lab-fixture' };
const policy: RosterRules = {
  availableCivs: [FALLBACK_RULES.civilization.key],
  enabledModels: [modelRef],
};

/** The canonical parsed roster: P1,2 humans on team 1, P3,4,5 live models on team 2. */
function fiveSeatRoster(): ParsedArmyRoster {
  const civ = FALLBACK_RULES.civilization.key;
  const result = parseArmyRoster({ seats: [
    { id: 1, team: 1, color: 1, civ, controller: { kind: 'human' } },
    { id: 2, team: 1, color: 2, civ, controller: { kind: 'human' } },
    { id: 3, team: 2, color: 3, civ, controller: { kind: 'live-model', ...modelRef } },
    { id: 4, team: 2, color: 4, civ, controller: { kind: 'live-model', ...modelRef } },
    { id: 5, team: 2, color: 5, civ, controller: { kind: 'live-model', ...modelRef } },
  ] }, policy);
  if (!result.ok) throw new Error(`fixture roster rejected: ${result.issues.map(issue => issue.code).join(',')}`);
  return result.roster;
}

const townCenterOf = (state: GameState, seat: PlayerId) =>
  state.entities.find(e => e.owner === seat && e.kind === 'town-center' && !e.dead)!;

/** A trusted human order: train one villager at the seat's own town centre. */
function humanTrain(state: GameState, seat: PlayerId): Command {
  return { kind: 'train', player: seat, unit: 'villager', buildingId: townCenterOf(state, seat).id };
}

/** A strategy order built only from the seat's own fog-scoped observation:
 * train one villager at a town centre the observation shows it owns. */
function observedTrain(input: StrategyInputMessage): Command {
  const own = input.observation.entities.find(e => e.owner === input.observation.player && e.kind === 'town-center');
  if (!own) throw new Error('observation shows no own town centre');
  return { kind: 'train', player: input.observation.player, unit: 'villager', buildingId: own.id };
}

/** A strategy order for a town centre the observation shows an ALLY owns. */
function alliedTrain(input: StrategyInputMessage): Command {
  const seat = input.observation.player;
  const allied = input.observation.entities.find(e => e.owner !== seat && e.kind === 'town-center');
  if (!allied) throw new Error('observation shows no allied town centre');
  return { kind: 'train', player: seat, unit: 'villager', buildingId: allied.id };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(yes => { resolve = yes; });
  return { promise, resolve };
}

beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] }));
afterEach(() => vi.useRealTimers());

describe('ArmyMatch (#374 five-seat in-memory authoritative match)', () => {
  it('binds the parsed roster to the launched state and rebuilds it deterministically', () => {
    const match = new ArmyMatch({ roster: fiveSeatRoster(), createStrategy: () => ({ decide: () => [] }), seed: 374 });
    expect(match.humanSeats).toEqual([1, 2]);
    expect(match.modelSeats).toEqual([3, 4, 5]);
    expect(match.launchSeats.map(seat => [seat.id, seat.team])).toEqual([[1, 1], [2, 1], [3, 2], [4, 2], [5, 2]]);
    expect(occupiedSeats(match.state)).toEqual([1, 2, 3, 4, 5]);
    const rebuilt = createArmyGame(match.seed, match.rules, match.launchSeats);
    expect(synchronizationHash(rebuilt)).toBe(match.hash());
    expect(() => new ArmyMatch({
      roster: fiveSeatRoster(),
      createStrategy: () => ({ decide: () => [] }),
      timeoutMs: 0,
    })).toThrow('timeout');
    match.stop();
  });

  it('both humans can issue orders while all three model decisions are still pending', async () => {
    const inputs = new Map<PlayerId, StrategyInputMessage[]>();
    const held = [deferred<Command[]>(), deferred<Command[]>(), deferred<Command[]>()];
    const match = new ArmyMatch({
      roster: fiveSeatRoster(),
      seed: 374,
      decisionIntervalMs: 100,
      createStrategy: seat => ({
        decide: input => {
          const seen = inputs.get(seat) ?? [];
          seen.push(input);
          inputs.set(seat, seen);
          return held[seat - 3].promise;
        },
      }),
    });
    const pending = match.requestDecisions();
    expect(pending).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(0);
    // All three strategies were asked; none has answered.
    expect([...inputs.keys()].sort()).toEqual([3, 4, 5]);
    for (const seat of [3, 4, 5] as const) expect(inputs.get(seat)).toHaveLength(1);

    const refused: string[] = [];
    match.submitHuman(1, humanTrain(match.state, 1), reason => refused.push(reason));
    match.submitHuman(2, humanTrain(match.state, 2), reason => refused.push(reason));
    const first = match.advance();
    expect(refused).toEqual([]);
    expect(first.commands.map(command => command.player)).toEqual([1, 2]);
    expect(townCenterOf(match.state, 1).training?.kind).toBe('villager');
    expect(townCenterOf(match.state, 2).training?.kind).toBe('villager');

    // The pending model decisions land only now, at the next tick.
    for (const seat of [3, 4, 5] as const) {
      held[seat - 3].resolve([observedTrain(inputs.get(seat)![0])]);
    }
    await Promise.all(pending);
    const second = match.advance();
    expect(second.commands.map(command => command.player)).toEqual([3, 4, 5]);
    for (const seat of [3, 4, 5] as const) {
      expect(townCenterOf(match.state, seat).training?.kind).toBe('villager');
    }
    // Each command applied exactly once: an idle tick applies nothing new.
    const third = match.advance();
    expect(third.commands).toEqual([]);
    match.stop();
  });

  it('each model seat receives only its own fog-scoped view and commands its own army; a cross-seat reference feeds back only to its issuer', async () => {
    const inputs = new Map<PlayerId, StrategyInputMessage[]>();
    const record = (seat: PlayerId, input: StrategyInputMessage) => {
      const seen = inputs.get(seat) ?? [];
      seen.push(input);
      inputs.set(seat, seen);
    };
    const match = new ArmyMatch({
      roster: fiveSeatRoster(),
      seed: 374,
      decisionIntervalMs: 100,
      createStrategy: seat => ({
        decide: input => {
          record(seat, input);
          // Seat 3 also tries to conscript an allied town centre; 4 and 5 issue
          // nothing, so any applied training on their centres could only be seat 3's.
          return seat === 3 ? [observedTrain(input), alliedTrain(input)] : [];
        },
      }),
    });
    await Promise.all(match.requestDecisions());
    for (const seat of [3, 4, 5] as const) {
      const input = inputs.get(seat)![0];
      expect(input.observation.player).toBe(seat); // its own view, not another seat's
      const observation = input.observation as SimulationObservation;
      expect(observation.allies).toEqual([3, 4, 5].filter(other => other !== seat));
      expect(observation.enemies).toEqual([1, 2]);
      // Fog: no enemy seat's entities are visible at the opening.
      expect(input.observation.entities.some(entity => entity.owner === 1 || entity.owner === 2)).toBe(false);
      expect(input.observation.entities.some(entity => entity.owner === seat)).toBe(true);
    }
    const applied = match.advance();
    expect(applied.commands.map(command => command.player)).toEqual([3]);
    expect(townCenterOf(match.state, 3).training?.kind).toBe('villager'); // own army commanded
    // The allied-town-centre order was refused: no other seat's army was touched.
    expect(townCenterOf(match.state, 4).training?.kind).toBeUndefined();
    expect(townCenterOf(match.state, 5).training?.kind).toBeUndefined();

    // Round 2: the refusal is fed back only to seat 3's next observation.
    await vi.advanceTimersByTimeAsync(100);
    await Promise.all(match.requestDecisions());
    const refusals = inputs.get(3)![1].rejected;
    expect(refusals).toEqual([{
      time: 0, player: 3, command: alliedTrain(inputs.get(3)![0]),
      reason: expect.stringContaining('is not owned'),
    }]);
    expect(inputs.get(4)![1].rejected).toEqual([]);
    expect(inputs.get(5)![1].rejected).toEqual([]);
    match.stop();
  });

  it('rejects human and model spoofs: no seat commands another seat', async () => {
    const statuses: { seat: PlayerId; phase: string; reason?: string }[] = [];
    const match: ArmyMatch = new ArmyMatch({
      roster: fiveSeatRoster(),
      seed: 374,
      decisionIntervalMs: 100,
      onStatus: (seat, status) => statuses.push({ seat, phase: status.phase, ...(status.phase === 'failed' || status.phase === 'discarded' ? { reason: status.reason } : {}) }),
      createStrategy: seat => ({
        decide: input => seat === 5
          // Seat 5 tries to impersonate human seat 2.
          ? [humanTrain(match.state, 2)]
          : [observedTrain(input)],
      }),
    });
    const refused: string[] = [];
    match.submitHuman(1, humanTrain(match.state, 2), reason => refused.push(reason)); // wrong seat's order
    match.submitHuman(3, humanTrain(match.state, 3), reason => refused.push(reason)); // a model seat
    match.submitHuman(1, humanTrain(match.state, 1), reason => refused.push(reason)); // the real one
    expect(refused).toEqual(['this order belongs to another seat', 'this seat is not commanded by a human']);
    await Promise.all(match.requestDecisions());
    const applied = match.advance();
    expect(applied.commands.map(command => command.player)).toEqual([1, 3, 4]);
    expect(statuses).toContainEqual({ seat: 5, phase: 'discarded', reason: 'invalid-command-dropped' });
    // The spoofed seat-2 order was never applied: seat 2 trains only what its human asked.
    expect(townCenterOf(match.state, 2).training?.kind).toBeUndefined();
    match.stop();
  });

  it('isolates one failed model seat while every other seat keeps playing', async () => {
    const calls = new Map<PlayerId, number>();
    const statuses: { seat: PlayerId; phase: string; reason?: string }[] = [];
    const match = new ArmyMatch({
      roster: fiveSeatRoster(),
      seed: 374,
      decisionIntervalMs: 100,
      onStatus: (seat, status) => statuses.push({ seat, phase: status.phase, ...(status.phase === 'failed' || status.phase === 'discarded' ? { reason: status.reason } : {}) }),
      createStrategy: seat => ({
        decide: input => {
          calls.set(seat, (calls.get(seat) ?? 0) + 1);
          if (seat === 4) throw new Error('private provider diagnostic');
          return [observedTrain(input)];
        },
      }),
    });
    const refused: string[] = [];
    await Promise.all(match.requestDecisions());
    match.submitHuman(1, humanTrain(match.state, 1), reason => refused.push(reason));
    const first = match.advance();
    expect(calls).toEqual(new Map([[3, 1], [4, 1], [5, 1]]));
    expect(first.commands.map(command => command.player)).toEqual([1, 3, 5]);
    expect(statuses).toContainEqual({ seat: 4, phase: 'failed', reason: 'decision-failed' });
    expect(JSON.stringify(statuses)).not.toContain('private provider diagnostic');
    expect(townCenterOf(match.state, 4).training?.kind).toBeUndefined(); // its seat failed, nothing applied

    // Round 2: the failed seat is never re-created, everyone else keeps issuing.
    await vi.advanceTimersByTimeAsync(100);
    await Promise.all(match.requestDecisions());
    match.submitHuman(2, humanTrain(match.state, 2), reason => refused.push(reason));
    const second = match.advance();
    expect(calls.get(4)).toBe(1);
    expect(calls.get(3)).toBe(2);
    expect(calls.get(5)).toBe(2);
    expect(second.commands.map(command => command.player)).toEqual([2, 3, 5]);
    expect(refused).toEqual([]);
    // No builtin fallback ever: an idle round with the failed seat applies nothing.
    match.submitHuman(1, humanTrain(match.state, 1), () => {});
    const third = match.advance();
    expect(third.commands.map(command => command.player)).toEqual([1]);
    match.stop();
  });

  it('replays the exact applied command batches with stepGame onto a rebuilt state, hash for hash', async () => {
    const match = new ArmyMatch({
      roster: fiveSeatRoster(),
      seed: 374,
      decisionIntervalMs: 100,
      createStrategy: seat => ({
        decide: input => seat === 3
          ? [observedTrain(input), alliedTrain(input)] // one refused, one applied
          : [observedTrain(input)],
      }),
    });
    const initial = match.hash();
    const refused: string[] = [];
    const hashes: string[] = [];
    // Round 1 at tick 0: humans and models command their own armies.
    await Promise.all(match.requestDecisions());
    match.submitHuman(1, humanTrain(match.state, 1), reason => refused.push(reason));
    match.submitHuman(2, humanTrain(match.state, 2), reason => refused.push(reason));
    match.advance();
    hashes.push(match.hash());
    // Idle ticks apply nothing but are still recorded batches.
    match.advance();
    hashes.push(match.hash());
    match.advance();
    hashes.push(match.hash());
    // Round 2 at tick 3: models command again after the cadence.
    await vi.advanceTimersByTimeAsync(100);
    await Promise.all(match.requestDecisions());
    match.advance();
    hashes.push(match.hash());
    match.advance();
    hashes.push(match.hash());
    expect(refused).toEqual([]);
    expect(match.appliedBatches.map(batch => batch.tick)).toEqual([0, 1, 2, 3, 4]);
    expect(match.appliedBatches[0].commands.map(command => command.player)).toEqual([1, 2, 3, 4, 5]);

    const replay = createArmyGame(match.seed, match.rules, match.launchSeats);
    expect(synchronizationHash(replay)).toBe(initial);
    for (const [index, batch] of match.appliedBatches.entries()) {
      expect(replay.tick).toBe(batch.tick);
      for (const command of batch.commands) {
        expect(applyCommand(replay, command).ok).toBe(true); // exactly the applied set replays
      }
      stepGame(replay);
      // Every replay tick, not just the last one, must match the run.
      expect(synchronizationHash(replay)).toBe(hashes[index]);
    }
    expect(replay.tick).toBe(match.state.tick);
    expect(synchronizationHash(replay)).toBe(match.hash());
    match.stop();
  });

  it('refuses a model seat\'s guessed hidden and nonexistent target references identically, with no identity leak, and feeds the refusal back only to that seat', async () => {
    const inputs = new Map<PlayerId, StrategyInputMessage[]>();
    const match: ArmyMatch = new ArmyMatch({
      roster: fiveSeatRoster(),
      seed: 374,
      decisionIntervalMs: 100,
      createStrategy: seat => ({
        decide: input => {
          const seen = inputs.get(seat) ?? [];
          seen.push(input);
          inputs.set(seat, seen);
          if (seat !== 3 || seen.length > 1) return [observedTrain(input)];
          // Adversarial round: seat 3 guesses entity ids it has never seen.
          // One guess hits the hidden enemy town centre; one names an id no
          // entity carries. Both must fail the same, leak-free way.
          const scout = input.observation.entities.find(e => e.owner === 3 && e.kind === 'scout-cavalry')!;
          const hidden = townCenterOf(match.state, 1);
          const spot = { x: hidden.position.x, y: hidden.position.y };
          return [
            { kind: 'order', player: 3, entityIds: [scout.id], targetId: hidden.id, target: spot },
            { kind: 'order', player: 3, entityIds: [scout.id], targetId: 4242, target: spot },
            observedTrain(input),
          ];
        },
      }),
    });
    await Promise.all(match.requestDecisions());
    const applied = match.advance();
    expect(applied.commands.map(command => command.player)).toEqual([3, 4, 5]); // only own-army orders
    const scout = match.state.entities.find(e => e.owner === 3 && e.kind === 'scout-cavalry')!;
    const before = { x: scout.position.x, y: scout.position.y };
    for (let idle = 0; idle < 12; idle++) match.advance(); // nothing ever resolves a guessed order
    expect(scout.order.kind).toBe('idle'); // the hidden town centre was never attacked
    expect(scout.position.x).toBe(before.x);
    expect(scout.position.y).toBe(before.y);

    // Feedback reaches only seat 3: identical static words, no kind, no id.
    await vi.advanceTimersByTimeAsync(100);
    await Promise.all(match.requestDecisions());
    const refusals = inputs.get(3)![1].rejected;
    expect(refusals).toHaveLength(2);
    expect(refusals.map(refusal => refusal.reason)).toEqual([ARMY_REFERENCE_REFUSED, ARMY_REFERENCE_REFUSED]);
    expect(refusals.every(refusal => refusal.player === 3)).toBe(true);
    // The hidden world's identity never crosses: what the seat learns beyond
    // its own echoed command is the same constant for a real hidden target
    // and a made-up id — no engine diagnostic, no kind, no existence oracle.
    expect(JSON.stringify(refusals.map(refusal => refusal.reason))).not.toContain('town-center');
    expect(refusals[0].reason).toBe(refusals[1].reason);
    expect(inputs.get(4)![1].rejected).toEqual([]);
    expect(inputs.get(5)![1].rejected).toEqual([]);
    match.stop();
  });

  it('gates human references the same way, while point orders and visible targets keep working', () => {
    const match = new ArmyMatch({ roster: fiveSeatRoster(), createStrategy: () => ({ decide: () => [] }), seed: 374 });
    const refused: string[] = [];
    const scout = match.state.entities.find(e => e.owner === 1 && e.kind === 'scout-cavalry')!;
    const villager = match.state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
    const hidden = townCenterOf(match.state, 3);
    const hiddenSpot = { x: hidden.position.x, y: hidden.position.y };
    // A guessed hidden reference and a nonexistent one: the same static refusal.
    match.submitHuman(1, { kind: 'order', player: 1, entityIds: [scout.id], targetId: hidden.id, target: hiddenSpot }, reason => refused.push(reason));
    match.submitHuman(1, { kind: 'order', player: 1, entityIds: [scout.id], targetId: 4242, target: hiddenSpot }, reason => refused.push(reason));
    // An order by point into unexplored ground is preserved...
    match.submitHuman(1, { kind: 'order', player: 1, entityIds: [scout.id], target: hiddenSpot }, reason => refused.push(reason));
    // ...and a target the seat's own observation shows still resolves.
    const node = match.inputFor(1).observation.entities.find(entity => entity.owner === 0)!;
    match.submitHuman(1, { kind: 'order', player: 1, entityIds: [villager.id], targetId: node.id, target: { x: node.x, y: node.y } }, reason => refused.push(reason));
    const applied = match.advance();
    expect(refused).toEqual([ARMY_REFERENCE_REFUSED, ARMY_REFERENCE_REFUSED]);
    expect(applied.commands).toHaveLength(2);
    expect(match.state.entities.find(e => e.id === scout.id)!.order.kind).toBe('move');
    expect(match.state.entities.find(e => e.id === villager.id)!.order.kind).toBe('gather');
    match.stop();
  });

  it('sanitizes a build refused over an unseen enemy — no kind, no id — while a visible blocker keeps the engine\'s own reason', () => {
    const match = new ArmyMatch({ roster: fiveSeatRoster(), createStrategy: () => ({ decide: () => [] }), seed: 374 });
    const refused: string[] = [];
    const villager = match.state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
    const hidden = townCenterOf(match.state, 3);
    const own = townCenterOf(match.state, 1);
    // Over the hidden enemy town centre the engine would name its kind and
    // id; the gate refuses with the same static words as any hidden probe.
    match.submitHuman(1, { kind: 'build', player: 1, builderIds: [villager.id], building: 'house', target: { x: hidden.position.x, y: hidden.position.y } }, reason => refused.push(reason));
    // Over the seat's own, visible town centre the engine's reason survives.
    match.submitHuman(1, { kind: 'build', player: 1, builderIds: [villager.id], building: 'house', target: { x: own.position.x, y: own.position.y } }, reason => refused.push(reason));
    const applied = match.advance();
    expect(applied.commands).toEqual([]);
    expect(refused).toHaveLength(2);
    expect(refused[0]).toBe(ARMY_REFERENCE_REFUSED);
    expect(refused[0]).not.toContain('town-center');
    expect(refused[0]).not.toContain(String(hidden.id));
    expect(refused[1]).not.toBe(ARMY_REFERENCE_REFUSED);
    expect(refused[1]).toContain('overlaps'); // ordinary engine feedback...
    expect(refused[1]).toContain('town-center'); // ...for a blocker the seat can see
    match.stop();
  });

  it.each([1, 3] as const)('P%i cannot tell hidden occupancy from empty ground with valid or invalid builders', async player => {
    async function probe(blocked: boolean) {
      const commands: Command[] = [];
      const feedback = new Map<PlayerId, StrategyInputMessage['rejected']>();
      const match = new ArmyMatch({
        roster: fiveSeatRoster(), seed: 374, decisionIntervalMs: 100,
        createStrategy: seat => ({
          decide: input => {
            feedback.set(seat, input.rejected);
            return seat === player && input.observation.time === 0 ? commands : [];
          },
        }),
      });
      const { state } = match;
      const scout = state.entities.find(e => e.owner === player && e.kind === 'scout-cavalry')!;
      const villager = state.entities.find(e => e.owner === player && e.kind === 'villager')!;
      const y = Math.floor(scout.position.y);
      let edge = Math.floor(scout.position.x);
      while (isTileVisible(state, player, edge, y)) edge++;
      // Move only the hidden objects, keeping IDs, scores and sight identical.
      const shift = blocked ? 0 : 10;
      const tree = { x: state.width / 2 + 0.5, y: state.height / 2 + 0.5 };
      addNode(state, 'tree', { ...tree, x: tree.x + shift });
      const enemy = player === 1 ? 3 : 1;
      const site = addStartingEntity(state, 'wonder', enemy, { x: edge + 0.25 + shift, y }, state.rules.buildings.wonder);
      site.buildProgress = 0;
      updateVisibility(state);
      const visible = (p: Point) => isTileVisible(state, player, p.x, p.y);
      const partial = { x: edge - 0.5, y };
      const inside = { x: edge - 3, y };
      expect(visible(site.position)).toBe(false);
      expect(visible(tree)).toBe(false);
      expect(visible(partial)).toBe(true);
      expect(visible({ x: edge, y })).toBe(false);
      // Even a fully visible 2x2 house can overlap a hidden 5x5 foundation.
      for (const x of [inside.x - 1, inside.x]) for (const row of [y - 1, y]) {
        expect(visible({ x, y: row })).toBe(true);
      }
      for (const target of [tree, { x: edge + 2, y }, partial, inside]) {
        expect(placementLegal(state, 'house', target, 'x', player).ok).toBe(!blocked);
        for (const builder of [scout, villager]) {
          commands.push({ kind: 'build', player, builderIds: [builder.id], building: 'house', target });
        }
      }
      const before = match.inputFor(player);
      const refused: string[] = [];
      if (player === 1) {
        for (const command of commands) match.submitHuman(player, command, reason => refused.push(reason));
      }
      await Promise.all(match.requestDecisions());
      const batch = match.advance();
      await vi.advanceTimersByTimeAsync(100);
      await Promise.all(match.requestDecisions());
      match.stop();
      for (const seat of match.modelSeats) {
        if (seat !== player) expect(feedback.get(seat)).toEqual([]);
      }
      return { before, commands, batch, refused, rejected: feedback.get(player), after: match.inputFor(player) };
    }

    const occupied = await probe(true);
    const empty = await probe(false);
    expect(empty.before).toEqual(occupied.before);
    expect(empty.commands).toEqual(occupied.commands);
    expect(empty.refused).toEqual(occupied.refused);
    expect(empty.rejected).toEqual(occupied.rejected);
    expect(empty.batch).toEqual(occupied.batch);
    expect(empty.batch).toEqual({ tick: 0, commands: [] });
    expect(empty.after).toEqual(occupied.after);
    if (player === 1) expect(empty.refused).toEqual(empty.commands.map(() => ARMY_REFERENCE_REFUSED));
    else expect(empty.rejected).toEqual(empty.commands.map(command => ({
      time: 0, player, command, reason: ARMY_REFERENCE_REFUSED,
    })));
  });

  it('allows human and model construction in shared allied sight and keeps visible builder errors', async () => {
    const orders = new Map<PlayerId, Command>();
    const match = new ArmyMatch({
      roster: fiveSeatRoster(), seed: 374,
      createStrategy: seat => ({ decide: () => orders.has(seat) ? [orders.get(seat)!] : [] }),
    });
    const refused: string[] = [];
    for (const player of [1, 3] as const) {
      const ally = townCenterOf(match.state, player === 1 ? 2 : 4);
      const target = { x: ally.position.x + 3.1, y: ally.position.y };
      const villager = match.state.entities.find(e => e.owner === player && e.kind === 'villager')!;
      const command: Command = { kind: 'build', player, builderIds: [villager.id], building: 'house', target };
      orders.set(player, command);
      if (player === 1) {
        const scout = match.state.entities.find(e => e.owner === player && e.kind === 'scout-cavalry')!;
        match.submitHuman(player, { ...command, builderIds: [scout.id] }, reason => refused.push(reason));
        match.submitHuman(player, command, reason => refused.push(reason));
      }
    }
    await Promise.all(match.requestDecisions());
    expect(match.advance().commands).toEqual([...orders.values()]);
    expect(refused).toEqual(['builders must be owned villagers']);
    expect(match.state.entities.filter(e => e.kind === 'house').map(e => e.owner)).toEqual([1, 3]);
    match.stop();
  });

  it('cannot bypass the build gate with a non-command or a builder omitted from the view', () => {
    const match = new ArmyMatch({ roster: fiveSeatRoster(), createStrategy: () => ({ decide: () => [] }) });
    const { state } = match;
    const builder = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
    const target = townCenterOf(state, 3).position;
    const refused: string[] = [];
    const reject = (reason: string) => refused.push(reason);
    // An unchecked kind with build fields would fall through to placement in applyCommand.
    const build: Command = { kind: 'build', player: 1, builderIds: [builder.id], building: 'house', target };
    match.submitHuman(1, { ...build, kind: 'bogus' } as unknown as Command, reject);
    match.submitHuman(1, { kind: 'cheat-resources', player: 1 }, reject);
    expect(refused).toEqual(['Invalid command', 'Invalid command']);
    // A dead enemy on a visible tile is absent from observe, just like a missing id.
    const dead = addStartingEntity(state, 'villager', 3, builder.position, state.rules.units.villager);
    dead.dead = true;
    expect(match.inputFor(1).observation.entities.some(e => e.id === dead.id)).toBe(false);
    for (const id of [dead.id, state.nextId]) {
      match.submitHuman(1, { ...build, target: builder.position, builderIds: [id] }, reject);
    }
    expect(match.advance().commands).toEqual([]);
    expect(refused.slice(2)).toEqual([ARMY_REFERENCE_REFUSED, ARMY_REFERENCE_REFUSED]);
    match.stop();
  });

  it('isolates a throwing human rejection callback: the rest of the queue still applies, steps and records', () => {
    const match = new ArmyMatch({ roster: fiveSeatRoster(), createStrategy: () => ({ decide: () => [] }), seed: 374 });
    const refused: string[] = [];
    // Valid P1 train, a cross-owner train whose rejection callback throws,
    // then a valid P2 train: the observer crash must cost nothing.
    match.submitHuman(1, humanTrain(match.state, 1), reason => refused.push(reason));
    match.submitHuman(1, { kind: 'train', player: 1, unit: 'villager', buildingId: townCenterOf(match.state, 2).id }, () => {
      throw new Error('human observer crashed');
    });
    match.submitHuman(2, humanTrain(match.state, 2), reason => refused.push(reason));
    const batch = match.advance();
    expect(batch.commands.map(command => command.player)).toEqual([1, 2]);
    expect(batch.tick).toBe(0);
    expect(match.state.tick).toBe(1);
    expect(match.appliedBatches).toEqual([{ tick: 0, commands: batch.commands }]);
    expect(townCenterOf(match.state, 1).training?.kind).toBe('villager');
    expect(townCenterOf(match.state, 2).training?.kind).toBe('villager');
    expect(refused).toEqual([]); // the isolated callback swallowed its own crash
    const next = match.advance(); // the queue is fully consumed; the next tick works
    expect(next.commands).toEqual([]);
    expect(next.tick).toBe(1);
    match.stop();
  });
});
