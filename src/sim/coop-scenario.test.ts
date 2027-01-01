/**
 * End-to-end deterministic coverage of the hand-authored two-human
 * cooperative scenario (#316) on the real engine: the authored 2v1 board,
 * an ally-shared sighting deciding a real engagement, one ally falling
 * while the team fights on, and the one shared team victory. Public
 * commands only; no test mutates HP, owners, rules or victory flags.
 *
 * Cost split: the authored Arabia board is 200×200 with ~1,700 entities
 * (≈4 ms per tick, ≈40 ms per synchronization hash), so the long 2v1
 * battle below runs one state with the ally-shared sighting, the kill and
 * both concessions asserted in place; the 2v2 test carries the lockstep
 * replay proof on the same authored seed; and `lobby-live.test.ts` replays
 * the authored scenario's own recorded batches from the fixed seed to the
 * same terminal hash.
 */
import { expect, it } from 'vitest';
import { validateCommandForState } from '../protocol/validate';
import { synchronizationHash } from '../shared/checksum';
import type { RosterRules } from '../shared/army-roster';
import { COOP_SCENARIO_SEED, coopLaunchSeats, coopScenario, coopScenarioOptions } from '../shared/coop-scenario';
import { createArmyGame } from './army-scenario';
import { assertSeatInvariant } from './army-teams';
import { FALLBACK_RULES, isBuilding, rulesFromManifest, type ContentManifest, type GameRules } from './data';
import { applyCommand, stepGame } from './game';
import { describeObservation, observe } from './observe';
import { matchOver } from './regicide';
import type { Command, GameState, PlayerId } from './types';
import { isEntityVisible, isTileExplored, isTileVisible, lineOfSightOf } from './visibility';
import { playerFor } from './army-teams';

// Synthetic plumbing fixtures for the authored civilisation pairing, not
// Inca balance data: the importer owns calibration. The keys match the
// imported content — 'britons' as the loaded root civilisation, 'incas' as
// its profile — so the scenario is dealt exactly as the owned ruleset
// deals it.
function coopRules(): GameRules {
  const manifest: ContentManifest = {
    civilization: { ...structuredClone(FALLBACK_RULES.civilization), key: 'britons' },
    entities: {},
    civilizations: { incas: { civilization: { ...structuredClone(FALLBACK_RULES.civilization), key: 'incas' }, entities: {} } },
  };
  return rulesFromManifest(manifest);
}

const rosterRules = (opponents = 1): RosterRules => ({
  availableCivs: ['britons', 'incas'],
  enabledModels: Array.from({ length: opponents }, (_, index) => ({ providerID: 'lab-fixture', id: `opponent-${index}` })),
});

const scenario = coopScenario('coop-2v1');
const game = () => createArmyGame(COOP_SCENARIO_SEED, coopRules(),
  coopLaunchSeats(scenario, rosterRules()), coopScenarioOptions(scenario));

it('deals the authored 2v1 board and shares allied vision from tick zero', () => {
  const s = game();
  expect(s.armies!.seats.map(seat => [seat.id, seat.team])).toEqual([[1, 1], [2, 1], [3, 2]]);
  expect(Object.keys(s.players).map(Number)).toEqual([1, 2, 3]);
  expect([1, 2, 3].map(seat => playerFor(s, seat as PlayerId).civilization)).toEqual(['britons', 'incas', 'britons']);
  assertSeatInvariant(s);

  const townOf = (owner: PlayerId) => s.entities.find(e => e.owner === owner && e.kind === 'town-center')!;
  const [own, ally, foe] = [townOf(1), townOf(2), townOf(3)];
  // Allies share one arc and the foe holds the arc opposite: both far
  // beyond one seat's own sight, so a tile at the ally's town is invisible
  // to this human without shared vision.
  expect(Math.hypot(ally.position.x - own.position.x, ally.position.y - own.position.y)).toBeGreaterThan(40);
  expect(Math.hypot(foe.position.x - own.position.x, foe.position.y - own.position.y)).toBeGreaterThan(40);
  const tile = { x: Math.floor(ally.position.x), y: Math.floor(ally.position.y) };
  const withinSightOf = (owner: PlayerId) => s.entities.some(e => e.owner === owner && !e.dead
    && Math.hypot(tile.x + 0.5 - e.position.x, tile.y + 0.5 - e.position.y) <= lineOfSightOf(s, e));
  expect(withinSightOf(1)).toBe(false);                    // the control: seat 1 alone cannot see it
  expect(isTileVisible(s, 1, tile.x, tile.y)).toBe(true);  // the ally's sight is shared
  expect(isTileExplored(s, 1, tile.x, tile.y)).toBe(true);
  expect(isTileVisible(s, 3, tile.x, tile.y)).toBe(false); // the enemy's is not
  expect(isEntityVisible(s, 1, ally)).toBe(true);
  expect(isEntityVisible(s, 3, own)).toBe(false);

  const first = observe(s, 1), second = observe(s, 2), enemy = observe(s, 3);
  expect(first.allies).toEqual([2]);
  expect(second.allies).toEqual([1]);
  expect(first.enemies).toEqual([3]);
  expect(first.explored).toEqual(second.explored); // one shared team picture
  expect(first.entities.some(e => e.owner === 2)).toBe(true); // the ally's army is in my view
  expect(enemy.entities.some(e => e.owner === 1 || e.owner === 2)).toBe(false);
  expect(describeObservation(first)).toContain('allies: p2 | enemies: p3');
}, 60_000);

it('plays the authored 2v1 to one shared team victory: an ally-shared sighting decides the engagement, a fallen ally’s team fights on', () => {
  const live = game();
  const walkers = (player: PlayerId) => observe(live, player).entities
    .filter(e => e.owner === player && e.kind !== 'town-center').map(e => e.id);
  const townOf = (player: PlayerId) => live.entities.find(e => e.owner === player && e.kind === 'town-center')!;
  const foeStart = townOf(3).position;
  // A TC deletion is a public concession under Lab conquest, not a test
  // shortcut mutating HP, owners, rules or victory flags.
  const concede = (player: PlayerId): Command => ({ kind: 'delete', player, entityIds: [townOf(player).id] });
  const probePoint = { x: foeStart.x + 6, y: foeStart.y };

  const issue = (command: Command) => {
    expect(validateCommandForState(live, command)).toBe(true);
    expect(applyCommand(live, command)).toEqual({ ok: true });
  };
  let engaged = false, victimId = -1, victimDied = false;
  let allyFellAt: number | undefined, fallChecked = false, foeFell = false;
  for (let tick = 0; !matchOver(live); tick++) {
    expect(tick).toBeLessThan(9000); // the authored battle's budget

    // A phase completed in an earlier tick: assert it held.
    if (allyFellAt !== undefined && !fallChecked && tick === allyFellAt + 1) {
      fallChecked = true;
      expect(observe(live, 2).defeated).toEqual([1]); // the fall is public to the ally
      expect(matchOver(live)).toBe(false);           // the team is not over while the ally stands
      expect(applyCommand(live, { kind: 'stop', player: 1, entityIds: walkers(1).slice(0, 1) }))
        .toEqual({ ok: false, reason: 'player is defeated' }); // the fallen seat commands nothing
    }

    if (tick === 0) {
      // Only the ally rides out: a public point order needs no sight, and
      // seat 2 keeps every unit home so the first enemy it ever observes
      // can only arrive through allied vision.
      issue({ kind: 'order', player: 1, entityIds: walkers(1), target: probePoint });
    } else if (!engaged && tick % 200 === 0) {
      // Keep the probe alive: re-issue the march to any walker that stopped.
      issue({ kind: 'order', player: 1, entityIds: walkers(1), target: probePoint });
    }
    if (!engaged && tick % 10 === 0) {
      const seen = observe(live, 2).entities.find(e => e.owner === 3 && e.hp > 0 && !isBuilding(e.kind));
      if (seen) {
        engaged = true;
        victimId = seen.id;
        // The sighting is ally-shared: when it arrived, no unit seat 2 owns
        // was anywhere near its own sight of the victim.
        const withinOwnSight = live.entities.some(e => e.owner === 2 && !e.dead
          && Math.hypot(seen.x - e.position.x, seen.y - e.position.y) <= lineOfSightOf(live, e));
        expect(withinOwnSight).toBe(false);
        // Seat 2 addresses the enemy by id — legitimate only because the
        // ally's eyes put it in the observation — and its walkers engage.
        issue({ kind: 'order', player: 2, entityIds: walkers(2), target: { x: seen.x, y: seen.y }, targetId: seen.id });
        const probe = live.entities.find(e => e.owner === 1 && e.kind === 'scout-cavalry' && !e.dead);
        if (probe) issue({ kind: 'order', player: 1, entityIds: [probe.id], target: { x: seen.x, y: seen.y }, targetId: seen.id });
      }
    }
    if (engaged && !victimDied && live.entities.find(e => e.id === victimId)?.dead) victimDied = true;
    if (victimDied && allyFellAt === undefined) {
      allyFellAt = tick;
      // One human falls mid-scenario; the team fights on.
      issue(concede(1));
    }
    if (fallChecked && !foeFell) {
      foeFell = true;
      // The scripted opponent's concession: the humans' objective completes.
      issue(concede(3));
    }

    stepGame(live);
    if (tick % 100 === 0) assertSeatInvariant(live);
  }

  expect(victimDied).toBe(true);   // the engagement through the shared sighting was real
  expect(fallChecked).toBe(true);  // the fallen ally was seen to fall, mid-match
  expect(live.teamVictory).toEqual({ team: 1, seats: [1, 2] }); // the fallen ally shares the win
  expect(live.winner).toBeUndefined();
  expect(matchOver(live)).toBe(true);
  assertSeatInvariant(live);
  expect(describeObservation(observe(live, 1))).toContain('result: victory');
  expect(describeObservation(observe(live, 2))).toContain('result: victory');
  expect(describeObservation(observe(live, 3))).toContain('result: defeat');
}, 90_000);

it('deals the authored 2v2 board the same way: both opponents conceding share one team victory, lockstep with a replay', () => {
  const twoVtwo = coopScenario('coop-2v2');
  const live = createArmyGame(COOP_SCENARIO_SEED, coopRules(),
    coopLaunchSeats(twoVtwo, rosterRules(2)), coopScenarioOptions(twoVtwo));
  const replay = createArmyGame(COOP_SCENARIO_SEED, coopRules(),
    coopLaunchSeats(twoVtwo, rosterRules(2)), coopScenarioOptions(twoVtwo));
  expect(live.armies!.seats.map(seat => [seat.id, seat.team])).toEqual([[1, 1], [2, 1], [3, 2], [4, 2]]);
  assertSeatInvariant(live);

  // Both opponents concede in one tick, applied to two states dealt from
  // the same authored seed: the humans share one team victory, and the
  // replay rebuilds it with the same hash at every step.
  const concessions = ([3, 4] as const).map(seat => ({ kind: 'delete', player: seat,
    entityIds: [live.entities.find(e => e.owner === seat && e.kind === 'town-center')!.id] }) as Command);
  for (const state of [live, replay]) {
    for (const command of concessions) {
      const copy = JSON.parse(JSON.stringify(command)) as Command;
      expect(validateCommandForState(state, copy)).toBe(true);
      expect(applyCommand(state, copy)).toEqual({ ok: true });
    }
    stepGame(state);
  }
  expect(synchronizationHash(replay)).toBe(synchronizationHash(live));
  expect(live.teamVictory).toEqual({ team: 1, seats: [1, 2] });
  expect(live.draw).toBeUndefined();
  expect(matchOver(live)).toBe(true);
  assertSeatInvariant(live);
  expect(synchronizationHash(replay)).toBe(synchronizationHash(live));
}, 60_000);
