/**
 * Pure coverage of the hand-authored co-op scenario data (#316): both
 * presets, the civilisation pairing and its honest substitution, the
 * fail-closed roster, and the pre-dealt lobby actions a live host
 * dispatches. The engine and socket paths are covered by
 * `src/sim/coop-scenario.test.ts` and `src/shared/lobby-live.test.ts`.
 */
import { describe, expect, it } from 'vitest';
import type { RosterRules } from './army-roster';
import {
  COOP_SCENARIOS, COOP_HUMAN_CIVS, COOP_SCENARIO_SEED, COOP_TEAM_HUMANS, COOP_TEAM_OPPONENTS,
  coopCivs, coopLaunchSeats, coopLobbyActions, coopRosterDraft, coopScenario, coopScenarioOptions,
  isCoopScenarioKind, parseCoopRoster,
} from './coop-scenario';

const refs = [{ providerID: 'lab-fixture', id: 'opponent-a' }, { providerID: 'lab-fixture', id: 'opponent-b' }];
const rules = (availableCivs: readonly string[], enabledModels = refs): RosterRules => ({ availableCivs, enabledModels });
const authored = rules(['britons', 'incas']);

describe('the hand-authored co-op scenario (#316)', () => {
  it('defines both presets: two allied humans against one or two model opponents on one fixed board', () => {
    expect(COOP_HUMAN_CIVS).toEqual(['britons', 'incas']);
    expect(COOP_SCENARIO_SEED).toBe(316);
    expect(COOP_SCENARIOS['coop-2v1']).toMatchObject({
      kind: 'coop-2v1', seatCount: 3, seed: COOP_SCENARIO_SEED, map: 'arabia', populationLimit: 200,
      humans: [1, 2], opponents: [3], humanTeam: COOP_TEAM_HUMANS, opponentTeam: COOP_TEAM_OPPONENTS,
    });
    expect(COOP_SCENARIOS['coop-2v2']).toMatchObject({
      kind: 'coop-2v2', seatCount: 4, opponents: [3, 4],
    });
    expect(coopScenario('coop-2v2').seed).toBe(COOP_SCENARIO_SEED);
    expect(isCoopScenarioKind('coop-2v1')).toBe(true);
    expect(isCoopScenarioKind('coop-3v3')).toBe(false);
    expect(() => coopScenario('coop-3v3' as never)).toThrow('unknown co-op scenario');
  });

  it('pairs Britons with Inca in authored order when both are loaded, and substitutes honestly when not', () => {
    expect(coopCivs(['britons', 'incas'])).toEqual(['britons', 'incas']);
    expect(coopCivs(['incas', 'britons'])).toEqual(['britons', 'incas']);
    expect(coopCivs(['incas'])).toEqual(['incas', 'incas']);
    expect(coopCivs(['open'])).toEqual(['open', 'open']);
    expect(coopCivs([])).toEqual(['', '']);
  });

  it('deals a fail-closed roster and neutral launch seats for the engine', () => {
    const roster = parseCoopRoster(coopScenario('coop-2v1'), authored);
    expect(roster.seats.map(seat => [seat.id, seat.team, seat.civ, seat.controller.kind])).toEqual([
      [1, 1, 'britons', 'human'],
      [2, 1, 'incas', 'human'],
      [3, 2, 'britons', 'live-model'],
    ]);
    expect(coopLaunchSeats(coopScenario('coop-2v2'), authored)).toEqual([
      { id: 1, team: 1, civ: 'britons' },
      { id: 2, team: 1, civ: 'incas' },
      { id: 3, team: 2, civ: 'britons' },
      { id: 4, team: 2, civ: 'incas' },
    ]);
    expect(coopScenarioOptions(coopScenario('coop-2v1')))
      .toEqual({ map: 'arabia', mode: 'random-map', populationLimit: 200, wonderVictory: false });
    // No opponent model, no civilisation policy: refused, never half-dealt.
    expect(() => coopLaunchSeats(coopScenario('coop-2v1'), rules(['britons'], [])))
      .toThrow('the co-op scenario needs an enabled model for opponent seat 3');
    expect(() => coopLaunchSeats(coopScenario('coop-2v2'), rules(['britons'], refs.slice(0, 1))))
      .toThrow('the co-op scenario needs an enabled model for opponent seat 4');
    expect(() => parseCoopRoster(coopScenario('coop-2v1'), rules([]))).toThrow('the co-op roster is not valid');
    // The draft is ordinary roster data: parsing it through the shared
    // contract is what makes it launchable.
    expect(coopRosterDraft(coopScenario('coop-2v1'), authored).seats).toHaveLength(3);
  });

  it('pre-deals the room from ordinary host lobby actions only', () => {
    const actions = coopLobbyActions(coopScenario('coop-2v1'), authored);
    expect(actions).toEqual([
      { type: 'seed', value: 316 },
      { type: 'map', value: 'arabia' },
      { type: 'populationLimit', value: 200 },
      { type: 'team', seat: 1, value: 1 },
      { type: 'civ', seat: 1, value: 'britons' },
      { type: 'team', seat: 2, value: 1 },
      { type: 'civ', seat: 2, value: 'incas' },
      { type: 'team', seat: 3, value: 2 },
      { type: 'controller', seat: 3, value: { kind: 'live-model', ...refs[0] } },
      { type: 'civ', seat: 3, value: 'britons' },
    ]);
    for (const action of coopLobbyActions(coopScenario('coop-2v2'), authored)) {
      expect(['seed', 'map', 'populationLimit', 'team', 'civ', 'controller']).toContain(action.type);
    }
    expect(() => coopLobbyActions(coopScenario('coop-2v1'), rules(['britons'], []))).toThrow('enabled model');
  });
});
