/**
 * The hand-authored two-human cooperative scenario (#316): the smallest
 * complete co-op match this repository can play end to end, built only from
 * shipped pieces — one authoritative army match (#374), one command seat per
 * human, one fixed team split.
 *
 * Control model, the explicit decision #316 asked for: **separate allied
 * seats**, not shared-army control. Each human commands exactly one army —
 * one command seat, one civilisation — and the two humans are fixed allies
 * on team 1. A civilisation cap is not a player-count limit: the seats share
 * one simulation, allied vision and one team outcome through the ordinary
 * roster, never one jointly-steered army. Shared-army control stays outside
 * this slice.
 *
 * The scenario objective: **conquest**. The humans win by eliminating the
 * opposing team under the engine's existing army conquest rule — the last
 * team standing takes `teamVictory`. A human whose economy falls is
 * defeated, but the ally fights on and a defeated seat still shares the
 * team's victory. Regicide and Wonder victory stay unavailable in army
 * matches (`ARMY_DISABLED_SETTINGS`).
 *
 * The board is hand-authored, not re-rolled per play: the fixed seed, map,
 * population ceiling and roster deal the same scenario every time, so the
 * match is replayable and the deterministic tests are stable. Opponents are
 * live-model seats with process-injected strategies — the builtin
 * observation-only example AI in a tool, a scripted fixture in a test —
 * never a silent builtin fallback.
 *
 * Pure shared data: no I/O, no sessions, no credentials. The live host
 * (#380) deals a preset room by dispatching these values as ordinary host
 * lobby actions through the reviewed reducer, so nothing here is a second
 * authority. With the owned import both humans play the authored Britons +
 * Inca pairing; an open-content host substitutes its loaded civilisations
 * so the slice stays playable — the pairing is authored only when both keys
 * are loaded.
 */
import { parseArmyRoster, type ArmyRosterDraft, type ArmySeatDraft, type ParsedArmyRoster, type RosterRules } from './army-roster';
import type { ArmyScenarioOptions, ArmySeatSetup } from '../sim/army-scenario';
import type { PlayerId } from '../sim/types';
import type { LobbyControlAction } from './lobby';

/** The team both human allies play on. */
export const COOP_TEAM_HUMANS = 1;
/** The team the model opponents play on. */
export const COOP_TEAM_OPPONENTS = 2;
/** The authored board: one fixed seed deals the same scenario every time. */
export const COOP_SCENARIO_SEED = 316;
/** The authored civilisation pairing: a Britons player allied with an Inca. */
export const COOP_HUMAN_CIVS = ['britons', 'incas'] as const;

export type CoopScenarioKind = 'coop-2v1' | 'coop-2v2';

/** One hand-authored scenario layout, as frozen data. */
export interface CoopScenario {
  readonly kind: CoopScenarioKind;
  /** Occupied seats: two humans plus one or two model opponents. */
  readonly seatCount: 3 | 4;
  /** Fixed launch seed: the hand-authored board. */
  readonly seed: number;
  readonly map: 'arabia';
  readonly populationLimit: 200;
  /** Human command seats, allied on `humanTeam`. */
  readonly humans: readonly [1, 2];
  /** Opponent seats, allied together on `opponentTeam`. */
  readonly opponents: readonly [3] | readonly [3, 4];
  readonly humanTeam: typeof COOP_TEAM_HUMANS;
  readonly opponentTeam: typeof COOP_TEAM_OPPONENTS;
}

export const COOP_SCENARIOS: Readonly<Record<CoopScenarioKind, CoopScenario>> = Object.freeze({
  'coop-2v1': Object.freeze({
    kind: 'coop-2v1', seatCount: 3, seed: COOP_SCENARIO_SEED, map: 'arabia', populationLimit: 200,
    humans: [1, 2] as const, opponents: [3] as const, humanTeam: COOP_TEAM_HUMANS, opponentTeam: COOP_TEAM_OPPONENTS,
  }),
  'coop-2v2': Object.freeze({
    kind: 'coop-2v2', seatCount: 4, seed: COOP_SCENARIO_SEED, map: 'arabia', populationLimit: 200,
    humans: [1, 2] as const, opponents: [3, 4] as const, humanTeam: COOP_TEAM_HUMANS, opponentTeam: COOP_TEAM_OPPONENTS,
  }),
});

export function isCoopScenarioKind(value: unknown): value is CoopScenarioKind {
  return value === 'coop-2v1' || value === 'coop-2v2';
}

/** The validated scenario layout; unknown kinds are refused, never guessed. */
export function coopScenario(kind: CoopScenarioKind): CoopScenario {
  if (!isCoopScenarioKind(kind)) throw new Error(`unknown co-op scenario ${String(kind)}`);
  return COOP_SCENARIOS[kind];
}

/**
 * The two humans' civilisations in authored order: Britons then Inca when
 * both are loaded. A key that is not loaded is substituted from the same
 * policy the lobby validates against — the first available civilisation —
 * so an open-content host still deals a playable scenario instead of a
 * refusal, and the substitution is visible in the dealt roster.
 */
export function coopCivs(availableCivs: readonly string[]): readonly [string, string] {
  const pick = (authored: string, fallbackIndex: number) =>
    availableCivs.includes(authored) ? authored : availableCivs[fallbackIndex] ?? availableCivs[0] ?? '';
  return [pick(COOP_HUMAN_CIVS[0], 0), pick(COOP_HUMAN_CIVS[1], 1)];
}

/** The enabled model reference an opponent seat plays, or a typed refusal. */
function opponentRef(rules: RosterRules, index: number, seat: number) {
  const ref = rules.enabledModels[index];
  if (!ref) throw new Error(`the co-op scenario needs an enabled model for opponent seat ${seat}`);
  return ref;
}

/**
 * The scenario's roster as an unvalidated draft, exactly as a host would
 * configure it: humans on one team, one or two live-model opponents on the
 * other. Still parse through `parseArmyRoster` before any helper consumes
 * it; this never bypasses the roster contract.
 */
export function coopRosterDraft(scenario: CoopScenario, rules: RosterRules): ArmyRosterDraft {
  const civs = coopCivs(rules.availableCivs);
  const seats: ArmySeatDraft[] = [
    { id: 1, team: scenario.humanTeam, color: 1, civ: civs[0], controller: { kind: 'human' } },
    { id: 2, team: scenario.humanTeam, color: 2, civ: civs[1], controller: { kind: 'human' } },
  ];
  for (const [index, seat] of scenario.opponents.entries()) {
    seats.push({
      id: seat, team: scenario.opponentTeam, color: seat, civ: civs[index % 2],
      controller: { ...opponentRef(rules, index, seat), kind: 'live-model' },
    });
  }
  return { seats };
}

/**
 * The scenario's validated roster. Fail-closed: an unavailable civilisation
 * or a missing opponent model is a thrown error with the issue codes, never
 * a partially dealt match.
 */
export function parseCoopRoster(scenario: CoopScenario, rules: RosterRules): ParsedArmyRoster {
  const parsed = parseArmyRoster(coopRosterDraft(scenario, rules), rules);
  if (!parsed.ok) throw new Error(`the co-op roster is not valid: ${parsed.issues.map(issue => issue.code).join(', ')}`);
  return parsed.roster;
}

/** Neutral launch data for `createArmyGame`: seat, team, civilisation. */
export function coopLaunchSeats(scenario: CoopScenario, rules: RosterRules): readonly ArmySeatSetup[] {
  return parseCoopRoster(scenario, rules).seats.map(seat => ({ id: seat.id as PlayerId, team: seat.team, civ: seat.civ }));
}

/** The scenario's launch options, handed to `createArmyGame` unchanged. */
export function coopScenarioOptions(scenario: CoopScenario): ArmyScenarioOptions {
  return { map: scenario.map, mode: 'random-map', populationLimit: scenario.populationLimit, wonderVictory: false };
}

/**
 * The scenario as ordinary host lobby actions: settings first, then each
 * seat's team, controller and civilisation. A live host dispatches these
 * through the reviewed reducer before any browser connects, so the room
 * opens pre-dealt and a human host could have clicked the same setup. No
 * action here is a new lobby capability.
 */
export function coopLobbyActions(scenario: CoopScenario, rules: RosterRules): LobbyControlAction[] {
  const civs = coopCivs(rules.availableCivs);
  const actions: LobbyControlAction[] = [
    { type: 'seed', value: scenario.seed },
    { type: 'map', value: scenario.map },
    { type: 'populationLimit', value: scenario.populationLimit },
  ];
  for (const [index, seat] of scenario.humans.entries()) {
    actions.push({ type: 'team', seat, value: scenario.humanTeam });
    actions.push({ type: 'civ', seat, value: civs[index] });
  }
  for (const [index, seat] of scenario.opponents.entries()) {
    actions.push({ type: 'team', seat, value: scenario.opponentTeam });
    actions.push({ type: 'controller', seat, value: { ...opponentRef(rules, index, seat), kind: 'live-model' } });
    actions.push({ type: 'civ', seat, value: civs[index % 2] });
  }
  return actions;
}
