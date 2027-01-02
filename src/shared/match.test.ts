import { describe, expect, it } from 'vitest';
import { SharedMatch } from './match';
import { LiveController } from './live-controller';
import { createArmyGame } from '../sim/army-scenario';
import { ARABIA_COOP_3V2_ACCOUNT } from '../sim/battle-account';
import { FALLBACK_RULES } from '../sim/data';
import { launchSeed, restartSetup, type MatchSetup } from '../match-setup';
import { applyCommand, createGame, stepGame } from '../sim/game';
import { synchronizationHash } from './checksum';
import type { GameState } from '../sim/types';
import { completeWonder, WONDER_VICTORY_TICKS } from '../sim/wonder';
import { siphonsReplayRules } from '../headless/siphons-replay.fixture';
import { trebuchetReplayRules } from '../headless/trebuchet-replay.fixture';
import { playerFor } from '../sim/army-teams';
import { validateCommandForState } from '../protocol/validate';
import { observe } from '../sim/observe';

function follow(host: SharedMatch, ...clients: GameState[]): void {
  const message = JSON.parse(JSON.stringify(host.advance())) as ReturnType<SharedMatch['advance']>;
  if (message.type !== 'tick') throw new Error('Expected a tick');
  for (const client of clients) {
    expect(message.tick).toBe(client.tick + 1);
    for (const command of message.commands) expect(applyCommand(client, command).ok).toBe(true);
    stepGame(client);
    if (message.hash) expect(synchronizationHash(client)).toBe(message.hash);
  }
}

describe('one household match', () => {
  it('does not attach a legacy live P2 controller to a sparse army match', () => {
    const civ = FALLBACK_RULES.civilization.key;
    const state = createArmyGame(42, FALLBACK_RULES, [{ id: 1, team: 1, civ }, { id: 3, team: 2, civ }]);
    const controller = new LiveController({ createStrategy: () => { throw new Error('must not dispatch'); } });
    try {
      expect(() => new SharedMatch(state, undefined, controller)).toThrow('Invalid seat reference: armies.seats');
    } finally { controller.stop(); }
  });

  it('rejects a matching but absent command seat before enqueue, not during advance', () => {
    const host = new SharedMatch(createGame(42));
    host.humanTwo = true;
    const refused: string[] = [];
    for (const player of [3, 4, 5] as const) {
      host.enqueue(player, { kind: 'stop', player, entityIds: [1] }, reason => refused.push(reason));
      expect(refused).toHaveLength(player - 2);
    }
    expect(refused).toEqual(['unknown player', 'unknown player', 'unknown player']);
    host.enqueue(1, { kind: 'tribute', player: 1, recipient: 3, resource: 'food', amount: 1 }, reason => refused.push(reason));
    expect(refused).toHaveLength(4);
    expect(host.advance()).toMatchObject({ type: 'tick', commands: [] });
    expect(refused).toHaveLength(4);
    const invalid = JSON.parse(JSON.stringify(host.state));
    invalid.entities[0].owner = 3;
    expect(() => new SharedMatch(invalid)).toThrow('Invalid seat reference: entity.owner');
  });

  it('shares one resolved random launch seed, without rolling again for guests or rejoin', () => {
    const host = new SharedMatch(createGame(42));
    const start = (setup: MatchSetup) => {
      host.restart(setup.seed, setup.map, undefined, undefined, undefined, undefined, setup.randomSeed);
      const guest = JSON.parse(JSON.stringify(host.snapshot()));
      expect(guest.setup).toMatchObject(setup);
      expect(playerFor(guest.state, 1).autoReseedFarms).toBe(true);
      expect(playerFor(guest.state, 2).autoReseedFarms).toBe(true);
      const expected = createGame(guest.setup.seed);
      playerFor(expected, 1).autoReseedFarms = true;
      playerFor(expected, 2).autoReseedFarms = true;
      expect(synchronizationHash(guest.state)).toBe(synchronizationHash(expected));
      return guest.setup;
    };
    const first = start({ map: 'arabia', ...launchSeed() });
    expect(first.randomSeed).toBe(true);
    start(restartSetup(first));
    expect(start({ map: 'arabia', seed: 13 }).randomSeed).toBeUndefined();
  });

  it.each([0, 3, 4, 5] as const)('preserves Black Forest generation%s on rejoin and restarts with v5', version => {
    const state = createGame(7, undefined, undefined, 'black-forest', undefined, undefined, undefined, version);
    const host = new SharedMatch(JSON.parse(JSON.stringify(state))); host.humanTwo = true;
    const clients: GameState[] = [1, 2].map(() => JSON.parse(JSON.stringify(host.snapshot())).state);
    for (let i = 0; i < 25; i++) follow(host, ...clients);
    for (const game of [host.state, ...clients]) {
      expect(game.mapgenVersion).toBe(version || undefined);
      expect(synchronizationHash(game)).toBe(synchronizationHash(host.state));
    }
    host.restart(7, 'black-forest');
    expect(host.state.mapgenVersion).toBe(5);
    expect(playerFor(host.state, 1).autoReseedFarms).toBe(true);
    expect(playerFor(host.state, 2).autoReseedFarms).toBe(true);
    const expected = createGame(7, undefined, undefined, 'black-forest');
    playerFor(expected, 1).autoReseedFarms = true;
    playerFor(expected, 2).autoReseedFarms = true;
    expect(synchronizationHash(host.state)).toBe(synchronizationHash(expected));
  });
  it.each([0, 2] as const)('preserves Islands fish generation %s over two-client JSON/rejoin; restart uses current', version => {
    const state = createGame(95, undefined, undefined, 'islands', undefined, undefined, undefined, version);
    const host = new SharedMatch(JSON.parse(JSON.stringify(state))); host.humanTwo = true;
    const clients: GameState[] = [1, 2].map(() => JSON.parse(JSON.stringify(host.snapshot())).state);
    for (let i = 0; i < 25; i++) {
      follow(host, ...clients);
      if (i === 10) clients[1] = JSON.parse(JSON.stringify(host.snapshot())).state;
    }
    for (const game of [host.state, ...clients]) {
      expect(game.mapgenVersion).toBe(version || undefined);
      expect(synchronizationHash(game)).toBe(synchronizationHash(host.state));
    }
    host.restart(95, 'islands');
    expect(host.state.mapgenVersion).toBe(2);
    expect(playerFor(host.state, 1).autoReseedFarms).toBe(true);
    expect(playerFor(host.state, 2).autoReseedFarms).toBe(true);
    const expected = createGame(95, undefined, undefined, 'islands');
    playerFor(expected, 1).autoReseedFarms = true;
    playerFor(expected, 2).autoReseedFarms = true;
    expect(synchronizationHash(host.state)).toBe(synchronizationHash(expected));
  });

  it.each([false, true])('preserves idle trebuchet policy through two-client JSON/rejoin, but restarts current (legacy=%s)', legacy => {
    const state = createGame(131, trebuchetReplayRules());
    if (legacy) delete state.trebuchetTargetingVersion;
    const host = new SharedMatch(JSON.parse(JSON.stringify(state))); host.humanTwo = true;
    const clients: GameState[] = [1, 2].map(() => JSON.parse(JSON.stringify(host.snapshot())).state);
    const rejected: string[] = [];
    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    host.enqueue(1, { kind: 'train', player: 1, buildingId: tc.id, unit: 'trebuchet' }, reason => rejected.push(reason));
    for (let i = 0; i < 700; i++) {
      follow(host, ...clients);
      if (i === 100) clients[1] = JSON.parse(JSON.stringify(host.snapshot())).state;
    }
    expect(rejected).toEqual([]);
    for (const game of [host.state, ...clients]) {
      expect(game.trebuchetTargetingVersion).toBe(legacy ? undefined : 1);
      expect(game.entities.find(e => e.kind === 'trebuchet')!.unpacked === true).toBe(legacy);
      const target = game.entities.find(e => e.owner === 2 && e.kind === 'town-center')!;
      expect(target.hp < target.maxHp).toBe(legacy);
      expect(synchronizationHash(game)).toBe(synchronizationHash(host.state));
    }
    host.restart(131, 'arabia');
    expect(host.state.trebuchetTargetingVersion).toBe(1);
  });

  it.each([false, true])('preserves the Siphons snapshot policy on both clients and uses current rules after restart (legacy=%s)', legacy => {
    const state = createGame(242, siphonsReplayRules());
    if (legacy) delete state.siphonsVersion;
    const host = new SharedMatch(JSON.parse(JSON.stringify(state))); host.humanTwo = true;
    const clients: GameState[] = [1, 2].map(() => JSON.parse(JSON.stringify(host.snapshot())).state);
    const rejected: string[] = [];
    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    host.enqueue(1, { kind: 'train', player: 1, buildingId: tc.id, unit: 'fire-galley' }, reason => rejected.push(reason));
    for (let i = 0; i < 20; i++) follow(host, ...clients);
    const ship = host.state.entities.find(e => e.kind === 'fire-galley')!;
    const target = host.state.entities.find(e => e.owner === 2 && e.kind === 'town-center')!;
    host.enqueue(1, { kind: 'order', player: 1, entityIds: [ship.id], targetId: target.id, target: target.position }, reason => rejected.push(reason));
    for (let i = 0; i < 100; i++) {
      follow(host, ...clients);
      for (const game of [host.state, ...clients]) {
        expect(game.siphonsVersion).toBe(legacy ? undefined : 1);
        expect((game.entities.find(e => e.id === ship.id)!.charge ?? 1) < 1).toBe(legacy);
        expect(game.projectiles.some(p => p.art === 'fire-charge')).toBe(legacy);
      }
      if (i === 0) clients[1] = JSON.parse(JSON.stringify(host.snapshot())).state;
    }
    expect(rejected).toEqual([]);
    for (const client of clients) expect(synchronizationHash(client)).toBe(synchronizationHash(host.state));
    host.restart(242, 'arabia');
    expect(host.state.siphonsVersion).toBe(1);
  });

  it('restores an active Wonder deadline over JSON to both clients, wins identically, and clears it on restart', () => {
    const state = createGame(110, undefined, undefined, 'arabia', 'random-map', undefined, true);
    const home = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    const wonder = { ...structuredClone(home), kind: 'wonder' as const, id: state.nextId++, position: { x: 50.5, y: 50.5 } };
    state.entities.push(wonder); completeWonder(state, wonder);
    state.tick = WONDER_VICTORY_TICKS - 2; // late-join/checkpoint boundary; full duration is exercised in wonder.test
    const host = new SharedMatch(JSON.parse(JSON.stringify(state))); host.humanTwo = true;
    const clients = [JSON.parse(JSON.stringify(host.state)), JSON.parse(JSON.stringify(host.state))];
    follow(host, ...clients); expect(host.state.winner).toBeUndefined();
    follow(host, ...clients); expect(host.state.winner).toBe(1);
    for (const client of clients) expect(synchronizationHash(client)).toBe(synchronizationHash(host.state));
    host.restart(111, 'arabia');
    expect(host.state.wonderVictory).toBe(true); expect(host.setup?.wonderVictory).toBe(true);
    expect(host.state.wonderCountdowns).toBeUndefined(); expect(host.state.winner).toBeUndefined();
    host.restart(112, 'arabia', undefined, undefined, undefined, false);
    expect(host.state.wonderVictory).toBeUndefined();
  });

  it('orders both human players, rejects spoofed ownership, and reproduces queues and training', () => {
    const host = new SharedMatch(createGame(42));
    host.humanTwo = true;
    const clients: GameState[] = [JSON.parse(JSON.stringify(host.state)), JSON.parse(JSON.stringify(host.state))];
    const refused: string[] = [];
    for (const player of [1, 2] as const) {
      const tc = host.state.entities.find(e => e.owner === player && e.kind === 'town-center')!;
      host.enqueue(player, { kind: 'train', player, buildingId: tc.id, unit: 'villager' }, reason => refused.push(reason));
    }
    host.enqueue(2, { kind: 'stop', player: 1, entityIds: [1] }, reason => refused.push(reason));
    for (let i = 0; i < 520; i++) {
      follow(host, ...clients);
    }
    expect(refused).toHaveLength(1);
    for (const client of clients) expect(synchronizationHash(client)).toBe(synchronizationHash(host.state));
    for (const player of [1, 2] as const) {
      expect(host.state.entities.filter(e => e.owner === player && e.kind === 'villager')).toHaveLength(4);
    }
  });

  it('late-joins an evolved Islands match and resumes deterministically, including AI commands', () => {
    const host = new SharedMatch(createGame(7, undefined, undefined, 'islands'));
    for (let i = 0; i < 150; i++) host.advance();
    const guest = JSON.parse(JSON.stringify(host.state));
    expect(guest.tick).toBe(150);
    for (let i = 0; i < 150; i++) follow(host, guest);
    // Switching the second seat to a human stops the host generating their orders.
    host.humanTwo = true;
    for (let i = 0; i < 20; i++) {
      const message = host.advance();
      expect(message.type === 'tick' && message.commands).toEqual([]);
    }
  });

  it('clears pending orders on restart and changes the match generation', () => {
    const host = new SharedMatch(createGame(42));
    host.humanTwo = true;
    const tc = host.state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    host.enqueue(1, { kind: 'delete', player: 1, entityIds: [tc.id] }, () => {});
    host.restart(8, 'islands');
    expect(host.snapshot()).toMatchObject({ setup: { map: 'islands', seed: 8 } });
    expect(host.settings.generation).toBe(1);
    expect(host.state.tick).toBe(0);
    const message = host.advance();
    expect(message.type === 'tick' && message.commands).toEqual([]);
    expect(host.state.entities.find(e => e.id === tc.id)?.dead).not.toBe(true);
  });

  it('defaults auto-reseed for both seats on non-live restart and only P1 on live restart (#394)', () => {
    const shared = new SharedMatch(createGame(42));
    shared.restart(394, 'arabia');
    expect(playerFor(shared.state, 1).autoReseedFarms).toBe(true);
    expect(playerFor(shared.state, 2).autoReseedFarms).toBe(true);
    const expectedBoth = createGame(394);
    playerFor(expectedBoth, 1).autoReseedFarms = true;
    playerFor(expectedBoth, 2).autoReseedFarms = true;
    expect(synchronizationHash(shared.state)).toBe(synchronizationHash(expectedBoth));

    const controller = new LiveController({ createStrategy: () => ({ decide: () => [] }) });
    try {
      const live = new SharedMatch(createGame(42), undefined, controller);
      live.restart(394, 'arabia');
      expect(playerFor(live.state, 1).autoReseedFarms).toBe(true);
      expect(playerFor(live.state, 2).autoReseedFarms).toBeUndefined();
      const expectedLive = createGame(394);
      playerFor(expectedLive, 1).autoReseedFarms = true;
      expect(synchronizationHash(live.state)).toBe(synchronizationHash(expectedLive));
    } finally { controller.stop(); }
  });

  it('keeps an explicit auto-reseed opt-out synchronized across ticks and late rejoin (#394)', () => {
    const host = new SharedMatch(createGame(42));
    host.humanTwo = true;
    host.restart(394, 'arabia');
    const clients: GameState[] = [1, 2].map(() => JSON.parse(JSON.stringify(host.snapshot())).state);
    // Place completed mills for both players via authoritative state setup, then toggle P1 off via command.
    for (const state of [host.state, ...clients]) {
      const rule = state.rules.buildings.mill;
      state.entities.push({
        id: 9001, kind: 'mill', owner: 1, position: { x: 40, y: 40 },
        hp: rule.hp, maxHp: rule.hp, radius: rule.radius, activity: 'idle', order: { kind: 'idle' },
      });
    }
    const rejected: string[] = [];
    host.enqueue(1, { kind: 'reseed', player: 1, buildingId: 9001, enabled: false }, reason => rejected.push(reason));
    for (let i = 0; i < 120; i++) {
      follow(host, ...clients);
      if (i === 50) clients[1] = JSON.parse(JSON.stringify(host.snapshot())).state;
    }
    expect(rejected).toEqual([]);
    for (const state of [host.state, ...clients]) {
      expect(playerFor(state, 1).autoReseedFarms).toBe(false);
      expect(playerFor(state, 2).autoReseedFarms).toBe(true);
      expect(synchronizationHash(state)).toBe(synchronizationHash(host.state));
    }
  });

  it('staggers multi-seat AI ticks deterministically (<=1 AI seat per tick, 10t cadence) while preserving 2-player tick%10===0 (#438)', () => {
    // 1. Multi-seat 5-player co-op match: AI seats 3, 4, 5 run on distinct modulo-10 ticks
    //    `(tick + seat * 3) % 10 === 0` (pre-step tick residues 1, 8, 5 -> post-step tick % 10 === 2, 9, 6),
    //    never colliding with each other or the `tick % 100 === 0` syncHash tick.
    const makeMatch = () => {
      const m = new SharedMatch(createGame(7, FALLBACK_RULES));
      m.humanTwo = true;
      m.restartCampaign(ARABIA_COOP_3V2_ACCOUNT, 'standard', 325);
      return m;
    };
    const hostA = makeMatch();
    const hostB = makeMatch();
    const clientA = JSON.parse(JSON.stringify(hostA.snapshot())).state as GameState;

    const residuesBySeat = new Map<number, Set<number>>();
    let hashTickCommands = 0;
    for (let i = 0; i < 100; i++) {
      const preTick = hostA.state.tick;
      const msgA = JSON.parse(JSON.stringify(hostA.advance())) as ReturnType<SharedMatch['advance']>;
      const msgB = hostB.advance();
      expect(msgA.type).toBe('tick');
      expect(msgB.type).toBe('tick');
      if (msgA.type !== 'tick' || msgB.type !== 'tick') throw new Error('expected tick');
      expect(msgA.commands).toEqual(msgB.commands);
      expect(msgA.hash).toBe(msgB.hash);

      const seatsThisTick = new Set(msgA.commands.map(c => c.player));
      expect(seatsThisTick.size).toBeLessThanOrEqual(1);
      expect(seatsThisTick.has(1)).toBe(false);
      expect(seatsThisTick.has(2)).toBe(false);
      if (msgA.hash !== undefined) hashTickCommands += msgA.commands.length;
      for (const seat of seatsThisTick) {
        const set = residuesBySeat.get(seat) ?? new Set<number>();
        set.add(preTick % 10);
        residuesBySeat.set(seat, set);
      }

      for (const cmd of msgA.commands) expect(applyCommand(clientA, cmd).ok).toBe(true);
      stepGame(clientA);
      if (msgA.hash) expect(synchronizationHash(clientA)).toBe(msgA.hash);
    }

    expect([...(residuesBySeat.get(3) ?? [])]).toEqual([1]);
    expect([...(residuesBySeat.get(4) ?? [])]).toEqual([8]);
    expect([...(residuesBySeat.get(5) ?? [])]).toEqual([5]);
    expect(hashTickCommands).toBe(0);
    expect(synchronizationHash(hostA.state)).toBe(synchronizationHash(hostB.state));
    expect(synchronizationHash(clientA)).toBe(synchronizationHash(hostA.state));

    // 2. Legacy 2-player match (no armies): AI seat 2 stays on exact `preTick % 10 === 0`.
    const twoPlayer = new SharedMatch(createGame(42));
    const twoPlayerResidues = new Set<number>();
    for (let i = 0; i < 60; i++) {
      const preTick = twoPlayer.state.tick;
      const msg = twoPlayer.advance();
      if (msg.type === 'tick' && msg.commands.length > 0) {
        expect(msg.commands.every(c => c.player === 2)).toBe(true);
        twoPlayerResidues.add(preTick % 10);
      }
    }
    expect([...twoPlayerResidues]).toEqual([0]);
  });

  it('forwards optional populationLimit through restartCampaign into state and setup (#444)', () => {
    const match = new SharedMatch(createGame(7, FALLBACK_RULES));
    match.restartCampaign(ARABIA_COOP_3V2_ACCOUNT, 'moderate', 325, 300);
    expect(match.state.populationLimit).toBe(300);
    expect(match.setup).toMatchObject({ map: 'arabia', seed: 325, populationLimit: 300 });
  });

  it('drives multi-seat LiveControllers on seats 3 and 5 in a 3v2 match while keeping built-in AI only on non-LLM seat 4 (#457)', async () => {
    let match!: SharedMatch;
    const c3 = new LiveController({
      commandSeat: 3,
      decisionIntervalMs: 100,
      validateCommand: c => c.player === 3 && validateCommandForState(match.state, c),
      createStrategy: () => ({
        decide: input => {
          const tc = input.observation.entities.find(e => e.owner === 3 && e.kind === 'town-center');
          return tc ? [{ kind: 'train', player: 3, buildingId: tc.id, unit: 'villager' }] : [];
        },
      }),
    });
    const c5 = new LiveController({
      commandSeat: 5,
      decisionIntervalMs: 100,
      validateCommand: c => c.player === 5 && validateCommandForState(match.state, c),
      createStrategy: () => ({
        decide: input => {
          const tc = input.observation.entities.find(e => e.owner === 5 && e.kind === 'town-center');
          return tc ? [{ kind: 'train', player: 5, buildingId: tc.id, unit: 'villager' }] : [];
        },
      }),
    });
    try {
      match = new SharedMatch(createGame(7, FALLBACK_RULES), undefined, { 3: c3, 5: c5 });
      match.humanTwo = true;
      match.restartCampaign(ARABIA_COOP_3V2_ACCOUNT, 'standard', 325);
      expect(match.controlledSeats()).toEqual([3, 5]);
      // Human seats 1 & 2 keep autoReseedFarms while live seats stay controlled by LiveControllers.
      expect(playerFor(match.state, 1).autoReseedFarms).toBe(true);
      expect(playerFor(match.state, 2).autoReseedFarms).toBe(true);

      // Human orders on live-controlled seats 3 & 5 are refused fail-closed.
      const refused: string[] = [];
      match.enqueue(3, { kind: 'stop', player: 3, entityIds: [1] }, reason => refused.push(reason));
      match.enqueue(5, { kind: 'stop', player: 5, entityIds: [1] }, reason => refused.push(reason));
      expect(refused).toEqual([
        'Player 3 is controlled by a live agent',
        'Player 5 is controlled by a live agent',
      ]);

      // Dispatch decisions for seats 3 & 5 and apply them on the very next tick.
      await c3.requestDecision({ type: 'observation', observation: observe(match.state, 3), text: 'P3', rejected: [] }, 0, match.settings.generation);
      await c5.requestDecision({ type: 'observation', observation: observe(match.state, 5), text: 'P5', rejected: [] }, 0, match.settings.generation);
      const firstTick = match.advance();
      expect(firstTick.commands.filter(c => c.player === 3)).toHaveLength(1);
      expect(firstTick.commands.filter(c => c.player === 5)).toHaveLength(1);

      // Stop both live controllers and step 30 ticks: built-in coopAiCommands MUST NOT
      // substitute for live seats 3 or 5, while non-LLM AI seat 4 keeps playing normally!
      c3.stop();
      c5.stop();
      const actedAfterStop = new Set<number>();
      for (let i = 0; i < 30; i++) {
        const msg = match.advance();
        for (const cmd of msg.commands) actedAfterStop.add(cmd.player);
      }
      expect(actedAfterStop.has(1)).toBe(false);
      expect(actedAfterStop.has(2)).toBe(false);
      expect(actedAfterStop.has(3)).toBe(false);
      expect(actedAfterStop.has(4)).toBe(true);
      expect(actedAfterStop.has(5)).toBe(false);

      // With opt-in fallbackAiOnLiveFailure enabled, stopped/failed live seats cleanly
      // fall back to built-in coopAiCommands instead of freezing (#461)!
      match.fallbackAiOnLiveFailure = true;
      const actedWithFallback = new Set<number>();
      for (let i = 0; i < 30; i++) {
        const msg = match.advance();
        for (const cmd of msg.commands) actedWithFallback.add(cmd.player);
      }
      expect(actedWithFallback.has(1)).toBe(false);
      expect(actedWithFallback.has(2)).toBe(false);
      expect(actedWithFallback.has(3)).toBe(true);
      expect(actedWithFallback.has(5)).toBe(true);
    } finally {
      c3.stop();
      c5.stop();
    }
  });
});
