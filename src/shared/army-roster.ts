/**
 * Army roster contract for original Empires Lab private unranked games
 * (#374/#380, first slice): the command seats a match occupies before a
 * simulation launches — for example two allied humans facing independent
 * live-model armies.
 *
 * Pure shared data for server and GUI. No I/O, no sessions, no credentials:
 * the simulation stays the only authority once launched, so this module is
 * not a parallel mutable state and reuses none of the auth/session
 * machinery. Live-model seats select their model with the existing
 * `OpenCodeModelRef` shape and no auth material; model and provider ids are
 * opaque data here (no provider catalogue is hardcoded). Selection is
 * separate from generation: the enabled-model allowlist below only permits
 * choosing a model for a seat, while actual model requests remain gated by
 * the existing per-match authorization (`MatchGrant` in
 * `src/agents/protocol.ts`).
 *
 * Validation is fail-closed. Unknown input, unexpected fields (so neither
 * credentials nor spectator lists can ride along), missing fields, sparse
 * or holey arrays (seats and policy lists alike), invalid or duplicate
 * army ids and player colors, empty or unknown civilization keys, models
 * outside the allowlist, spectator seats, fewer than two teams and rosters
 * without a human seat all produce typed issues — never a partial roster.
 * Issues carry static text only: paths name known fields and numeric
 * indices, and messages never echo untrusted field names or values, so a
 * malformed payload cannot smuggle text into logs or the GUI. Enabled
 * models match by exact id/providerID/variant fields, never by an
 * ambiguous concatenation. A valid roster yields a deterministic,
 * deep-frozen snapshot sorted by army id, rebuilt from fresh values so
 * later caller mutation cannot change what server and GUI agreed on, and
 * helpers accept only the parsed `ParsedArmyRoster` handle — unvalidated
 * drafts are structurally incompatible with it.
 *
 * First-slice bounds: army ids 1..5 (0 is gaia and never a command seat),
 * 2..5 occupied seats, any team split with at least two teams and at least
 * one human seat. Nothing here changes or extends the running two-player
 * simulation: a five-seat roster is launch metadata, not a claim that a
 * five-player simulation exists.
 */
import type { OpenCodeModelRef } from '../headless/opencode-client';

export const ARMY_ID_MIN = 1;
export const ARMY_ID_MAX = 5;
export const TEAM_ID_MIN = 1;
export const TEAM_ID_MAX = 5;
export const PLAYER_COLOR_MIN = 1;
export const PLAYER_COLOR_MAX = 8;
export const SEAT_COUNT_MIN = 2;
export const SEAT_COUNT_MAX = 5;

/** Stable numeric command-army id. 0 is gaia and never a roster seat. */
export type ArmyId = number;
/** Team number grouping armies into allies (1..5); only the split matters. */
export type TeamId = number;
/** AoE2-style player color number (1..8), unique per seat. */
export type PlayerColor = number;
/** Civilization key, valid only when the supplied rules offer it. */
export type CivKey = string;

/** A seat commanded by a live model: the existing model reference shape plus the kind discriminant, no auth material. */
export interface LiveModelController extends Readonly<OpenCodeModelRef> {
  readonly kind: 'live-model';
}

/** Who commands a seat: a human player or a live model. Spectators are not command seats. */
export type SeatController = { readonly kind: 'human' } | LiveModelController;

/** One unvalidated command seat as a typed caller builds it; parse accepts `unknown`. */
export interface ArmySeatDraft {
  readonly id: ArmyId;
  readonly team: TeamId;
  readonly color: PlayerColor;
  readonly civ: CivKey;
  readonly controller: SeatController;
}

/** Unvalidated roster input: 2..5 occupied seats before launch. Always parse before use. */
export interface ArmyRosterDraft {
  readonly seats: readonly ArmySeatDraft[];
}

/** Server-supplied policy the roster is validated against, itself checked fail-closed. */
export interface RosterRules {
  /** Civilization keys the content table currently offers. */
  readonly availableCivs: readonly CivKey[];
  /**
   * Model references selectable for live-model seats, derived by the caller
   * from its catalogue's enabled entries. Selection only; generation
   * authorization stays with the existing per-match grant.
   */
  readonly enabledModels: readonly OpenCodeModelRef[];
}

/** Typed, sanitized validation failure: static path and message text only; untrusted field names and values are never echoed. */
export interface RosterIssue {
  readonly code: RosterIssueCode;
  readonly path: string;
  readonly message: string;
}

export type RosterIssueCode =
  | 'not-an-object'
  | 'unexpected-field'
  | 'missing-field'
  | 'invalid-field'
  | 'duplicate-id'
  | 'duplicate-color'
  | 'unknown-civ'
  | 'model-not-enabled'
  | 'spectator-seat'
  | 'seat-count'
  | 'no-human-seat'
  | 'too-few-teams';

/** Deterministic sanitized seat of a parsed roster. */
export interface ArmySeat {
  readonly id: ArmyId;
  readonly team: TeamId;
  readonly color: PlayerColor;
  readonly civ: CivKey;
  readonly controller: SeatController;
}

/** Deterministic sanitized roster: seats sorted by army id and deep-frozen. */
export interface ArmyRoster {
  readonly seats: readonly ArmySeat[];
}

/** Phantom marker satisfied only by values `parseArmyRoster` returns. */
declare const parsedRosterMarker: unique symbol;

/** Validated roster handle; unvalidated drafts are structurally incompatible and cannot reach helpers. */
export type ParsedArmyRoster = ArmyRoster & { readonly [parsedRosterMarker]: true };

/** Fail-closed parse outcome: either a frozen roster, or every issue found in deterministic order. */
export type ArmyRosterResult =
  | { readonly ok: true; readonly roster: ParsedArmyRoster }
  | { readonly ok: false; readonly issues: readonly RosterIssue[] };

const ROSTER_KEYS = ['seats'];
const RULES_KEYS = ['availableCivs', 'enabledModels'];
const SEAT_KEYS = ['id', 'team', 'color', 'civ', 'controller'];
const HUMAN_KEYS = ['kind'];
const MODEL_REF_KEYS = ['id', 'providerID', 'variant'];
const MODEL_KEYS = ['kind', 'id', 'providerID', 'variant'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A dense array has every index occupied and no extra own fields; holes and stray properties are rejected. */
function isDenseArray(value: unknown): value is unknown[] {
  if (!Array.isArray(value)) return false;
  // The only own keys allowed are every index plus the built-in length.
  // Counting alone misses holes balanced by named properties; ownKeys also
  // includes non-enumerable and symbol properties that Object.keys omits.
  if (Reflect.ownKeys(value).length !== value.length + 1) return false;
  for (let index = 0; index < value.length; index++) {
    if (!Object.hasOwn(value, index)) return false;
  }
  return true;
}

function isIdInRange(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

/** Freezes `values` in place and returns it typed as a readonly array. */
function frozenArray<T>(values: T[]): ReadonlyArray<T> {
  Object.freeze(values);
  return values;
}

function frozenController(controller: SeatController): SeatController {
  Object.freeze(controller);
  return controller;
}

function frozenSeat(seat: ArmySeat): ArmySeat {
  Object.freeze(seat);
  return seat;
}

function frozenIssues(issues: RosterIssue[]): ReadonlyArray<RosterIssue> {
  return frozenArray(issues.map(issue => Object.freeze(issue)));
}

/**
 * Reports every field outside `allowed`, one issue per field, at the
 * parent's static path. Neither the path nor the message names the
 * unexpected field: its name and value are untrusted text and are never
 * echoed. Unexpected fields never reach a roster; they could only smuggle
 * extra data or secrets.
 */
function rejectUnexpectedKeys(record: Record<string, unknown>, allowed: readonly string[], path: string, issues: RosterIssue[]): number {
  let unexpected = 0;
  for (const key of Object.keys(record).sort()) {
    if (!allowed.includes(key)) {
      unexpected++;
      issues.push({ code: 'unexpected-field', path, message: `unexpected field present; this contract accepts only ${allowed.join(', ')}` });
    }
  }
  return unexpected;
}

interface RuleSets {
  readonly civKeys: ReadonlySet<string>;
  readonly enabledModels: readonly OpenCodeModelRef[];
}

/** Fail-closed rules check: a malformed or sparse allowlist must never half-apply. */
function collectRules(rules: unknown, issues: RosterIssue[]): RuleSets | undefined {
  if (!isRecord(rules)) {
    issues.push({ code: 'not-an-object', path: 'rules', message: 'roster rules must be an object' });
    return undefined;
  }
  rejectUnexpectedKeys(rules, RULES_KEYS, 'rules', issues);
  const civKeys = new Set<string>();
  const rawCivs = rules['availableCivs'];
  if (!isDenseArray(rawCivs)) {
    issues.push({ code: 'invalid-field', path: 'rules.availableCivs', message: 'availableCivs must be a dense array of civilization keys without holes or extra fields' });
  } else {
    rawCivs.forEach((key, index) => {
      if (isNonEmptyString(key)) civKeys.add(key);
      else issues.push({ code: 'invalid-field', path: `rules.availableCivs[${index}]`, message: 'civilization keys must be non-empty strings' });
    });
  }
  const enabledModels: OpenCodeModelRef[] = [];
  const rawModels = rules['enabledModels'];
  if (!isDenseArray(rawModels)) {
    issues.push({ code: 'invalid-field', path: 'rules.enabledModels', message: 'enabledModels must be a dense array of model references without holes or extra fields' });
  } else {
    rawModels.forEach((model, index) => {
      const path = `rules.enabledModels[${index}]`;
      if (!isRecord(model)) {
        issues.push({ code: 'invalid-field', path, message: 'enabled model entries must be objects' });
        return;
      }
      rejectUnexpectedKeys(model, MODEL_REF_KEYS, path, issues);
      const id = model['id'];
      const providerID = model['providerID'];
      const variant = model['variant'];
      if (!isNonEmptyString(id) || !isNonEmptyString(providerID)) {
        issues.push({ code: 'invalid-field', path, message: 'enabled model entries need non-empty id and providerID' });
        return;
      }
      if (variant === undefined) enabledModels.push({ id, providerID });
      else if (isNonEmptyString(variant)) enabledModels.push({ id, providerID, variant });
      else issues.push({ code: 'invalid-field', path, message: 'enabled model variant must be a non-empty string' });
    });
  }
  return issues.length > 0 ? undefined : { civKeys, enabledModels };
}

/** True when an allowlist entry matches the controller's exact id, providerID and variant fields — never a concatenation. */
function isEnabledModel(enabledModels: readonly OpenCodeModelRef[], controller: LiveModelController): boolean {
  return enabledModels.some(entry => entry.id === controller.id && entry.providerID === controller.providerID && entry.variant === controller.variant);
}

/** Validates one controller, rebuilding a fresh sanitized controller on success. */
function checkController(raw: Record<string, unknown>, path: string, enabledModels: readonly OpenCodeModelRef[], issues: RosterIssue[]): SeatController | undefined {
  const kind = raw['kind'];
  if (kind === 'human') {
    if (rejectUnexpectedKeys(raw, HUMAN_KEYS, `${path}.controller`, issues) > 0) return undefined;
    return { kind: 'human' };
  }
  if (kind === 'live-model') {
    if (rejectUnexpectedKeys(raw, MODEL_KEYS, `${path}.controller`, issues) > 0) return undefined;
    const id = raw['id'];
    const providerID = raw['providerID'];
    if (!isNonEmptyString(id) || !isNonEmptyString(providerID)) {
      issues.push({ code: 'invalid-field', path: `${path}.controller`, message: 'live-model controller needs non-empty model id and providerID strings' });
      return undefined;
    }
    const variant = raw['variant'];
    let controller: LiveModelController;
    if (variant === undefined) controller = { kind: 'live-model', id, providerID };
    else if (isNonEmptyString(variant)) controller = { kind: 'live-model', id, providerID, variant };
    else {
      issues.push({ code: 'invalid-field', path: `${path}.controller`, message: 'live-model variant must be a non-empty string' });
      return undefined;
    }
    if (!isEnabledModel(enabledModels, controller)) {
      issues.push({ code: 'model-not-enabled', path: `${path}.controller`, message: 'model is not in the enabled model allowlist' });
      return undefined;
    }
    return controller;
  }
  if (kind === 'spectator') {
    issues.push({ code: 'spectator-seat', path: `${path}.controller`, message: 'spectators watch a match; they are not command seats' });
    return undefined;
  }
  issues.push({ code: 'invalid-field', path: `${path}.controller`, message: 'controller kind must be "human" or "live-model"' });
  return undefined;
}

/**
 * Parses untrusted roster input against explicit rules, fail-closed. Any
 * issue yields `{ ok: false }` with every problem found in deterministic
 * order; success yields a deep-frozen snapshot sorted by army id, typed as
 * a `ParsedArmyRoster` so only parsed rosters reach helpers.
 */
export function parseArmyRoster(input: unknown, rules: RosterRules): ArmyRosterResult {
  const issues: RosterIssue[] = [];
  const sets = collectRules(rules, issues);
  if (!sets) return { ok: false, issues: frozenIssues(issues) };

  if (!isRecord(input)) {
    issues.push({ code: 'not-an-object', path: 'roster', message: 'roster must be an object with a seats array' });
    return { ok: false, issues: frozenIssues(issues) };
  }
  rejectUnexpectedKeys(input, ROSTER_KEYS, 'roster', issues);
  const rawSeats = input['seats'];
  if (rawSeats === undefined) {
    issues.push({ code: 'missing-field', path: 'roster.seats', message: 'roster needs a seats array' });
    return { ok: false, issues: frozenIssues(issues) };
  }
  if (!Array.isArray(rawSeats)) {
    issues.push({ code: 'invalid-field', path: 'roster.seats', message: 'seats must be an array' });
    return { ok: false, issues: frozenIssues(issues) };
  }
  if (!isDenseArray(rawSeats)) {
    issues.push({ code: 'invalid-field', path: 'roster.seats', message: 'seats must be a dense array without holes or extra fields; holes are not occupied seats' });
    return { ok: false, issues: frozenIssues(issues) };
  }
  if (rawSeats.length < SEAT_COUNT_MIN || rawSeats.length > SEAT_COUNT_MAX) {
    issues.push({ code: 'seat-count', path: 'roster.seats', message: `a roster occupies ${SEAT_COUNT_MIN}..${SEAT_COUNT_MAX} seats, got ${rawSeats.length}` });
  }

  const seenIds = new Set<number>();
  const seenColors = new Set<number>();
  const seats: ArmySeat[] = [];
  rawSeats.forEach((raw, index) => {
    const path = `seats[${index}]`;
    if (!isRecord(raw)) {
      issues.push({ code: 'not-an-object', path, message: 'each seat must be an object' });
      return;
    }
    let valid = true;
    for (const key of SEAT_KEYS) {
      if (!(key in raw)) {
        issues.push({ code: 'missing-field', path: `${path}.${key}`, message: `seat needs a "${key}" field` });
        valid = false;
      }
    }
    rejectUnexpectedKeys(raw, SEAT_KEYS, path, issues);

    let id: ArmyId | undefined;
    if ('id' in raw) {
      const candidate = raw['id'];
      if (isIdInRange(candidate, ARMY_ID_MIN, ARMY_ID_MAX)) {
        if (seenIds.has(candidate)) {
          issues.push({ code: 'duplicate-id', path: `${path}.id`, message: `army id ${candidate} is already taken` });
          valid = false;
        } else {
          seenIds.add(candidate);
          id = candidate;
        }
      } else {
        issues.push({ code: 'invalid-field', path: `${path}.id`, message: `army id must be an integer ${ARMY_ID_MIN}..${ARMY_ID_MAX}; 0 is gaia and never a command seat` });
        valid = false;
      }
    }
    let team: TeamId | undefined;
    if ('team' in raw) {
      const candidate = raw['team'];
      if (isIdInRange(candidate, TEAM_ID_MIN, TEAM_ID_MAX)) team = candidate;
      else {
        issues.push({ code: 'invalid-field', path: `${path}.team`, message: `team must be an integer ${TEAM_ID_MIN}..${TEAM_ID_MAX}` });
        valid = false;
      }
    }
    let color: PlayerColor | undefined;
    if ('color' in raw) {
      const candidate = raw['color'];
      if (isIdInRange(candidate, PLAYER_COLOR_MIN, PLAYER_COLOR_MAX)) {
        if (seenColors.has(candidate)) {
          issues.push({ code: 'duplicate-color', path: `${path}.color`, message: `player color ${candidate} is already taken` });
          valid = false;
        } else {
          seenColors.add(candidate);
          color = candidate;
        }
      } else {
        issues.push({ code: 'invalid-field', path: `${path}.color`, message: `player color must be an integer ${PLAYER_COLOR_MIN}..${PLAYER_COLOR_MAX}` });
        valid = false;
      }
    }
    let civ: CivKey | undefined;
    if ('civ' in raw) {
      const candidate = raw['civ'];
      if (isNonEmptyString(candidate)) {
        if (sets.civKeys.has(candidate)) civ = candidate;
        else {
          issues.push({ code: 'unknown-civ', path: `${path}.civ`, message: 'civilization is not an available civilization key' });
          valid = false;
        }
      } else {
        issues.push({ code: 'invalid-field', path: `${path}.civ`, message: 'civilization must be a non-empty string key' });
        valid = false;
      }
    }
    let controller: SeatController | undefined;
    if ('controller' in raw) {
      const candidate = raw['controller'];
      if (isRecord(candidate)) controller = checkController(candidate, path, sets.enabledModels, issues);
      else issues.push({ code: 'invalid-field', path: `${path}.controller`, message: 'controller must be an object with kind "human" or "live-model"' });
    }
    if (!controller) valid = false;
    if (valid && id !== undefined && team !== undefined && color !== undefined && civ !== undefined && controller !== undefined) {
      seats.push(frozenSeat({ id, team, color, civ, controller: frozenController(controller) }));
    }
  });

  if (seats.length > 0) {
    if (!seats.some(seat => seat.controller.kind === 'human')) {
      issues.push({ code: 'no-human-seat', path: 'roster', message: 'a roster needs at least one human-commanded seat' });
    }
    if (new Set(seats.map(seat => seat.team)).size < 2) {
      issues.push({ code: 'too-few-teams', path: 'roster', message: 'a roster needs at least two teams across its seats' });
    }
  }

  if (issues.length > 0) return { ok: false, issues: frozenIssues(issues) };

  const ordered = [...seats].sort((left, right) => left.id - right.id);
  const roster = Object.freeze({ seats: frozenArray(ordered) }) as ParsedArmyRoster;
  return { ok: true, roster };
}

function seatByArmyId(roster: ParsedArmyRoster, armyId: ArmyId): ArmySeat {
  const seat = roster.seats.find(seat => seat.id === armyId);
  if (!seat) throw new Error(`army ${armyId} is not a command seat in this roster`);
  return seat;
}

/** Occupied army ids in stable id order. */
export function armyIds(roster: ParsedArmyRoster): readonly ArmyId[] {
  return roster.seats.map(seat => seat.id);
}

/** The seat commanding `armyId`; fails closed on unknown ids, including gaia. */
export function seatOf(roster: ParsedArmyRoster, armyId: ArmyId): ArmySeat {
  return seatByArmyId(roster, armyId);
}

/** The team `armyId` belongs to. */
export function teamOfSeat(roster: ParsedArmyRoster, armyId: ArmyId): TeamId {
  return seatByArmyId(roster, armyId).team;
}

/** Allied army ids — the same team, excluding the seat itself — in id order. */
export function alliesOf(roster: ParsedArmyRoster, armyId: ArmyId): readonly ArmyId[] {
  const seat = seatByArmyId(roster, armyId);
  return roster.seats.filter(other => other.team === seat.team && other.id !== seat.id).map(other => other.id);
}

/** Enemy army ids — every other team — in id order. */
export function enemiesOf(roster: ParsedArmyRoster, armyId: ArmyId): readonly ArmyId[] {
  const seat = seatByArmyId(roster, armyId);
  return roster.seats.filter(other => other.team !== seat.team).map(other => other.id);
}

/** Army ids commanded by a human player. */
export function humanSeatIds(roster: ParsedArmyRoster): readonly ArmyId[] {
  return roster.seats.filter(seat => seat.controller.kind === 'human').map(seat => seat.id);
}

/** Army ids commanded by a live model. */
export function liveModelSeatIds(roster: ParsedArmyRoster): readonly ArmyId[] {
  return roster.seats.filter(seat => seat.controller.kind === 'live-model').map(seat => seat.id);
}

/**
 * Army ids whose commands `armyId` may issue. One army per command seat in
 * this slice, so a seat commands exactly itself; the helper keeps callers
 * stable if multi-army control is ever designed.
 */
export function commandableSeatIds(roster: ParsedArmyRoster, armyId: ArmyId): readonly ArmyId[] {
  seatByArmyId(roster, armyId);
  return frozenArray([armyId]);
}

/**
 * The legacy two-human roster as explicit data, matching the shipped 1v1
 * launch setup (`MatchSetup.civilizations`): armies 1 and 2 oppose each
 * other, both human-commanded. Civilization keys stay per-game data, and
 * the returned draft must still pass through `parseArmyRoster` before any
 * helper consumes it.
 */
export function legacyTwoHumanRoster(civs: readonly [CivKey, CivKey]): ArmyRosterDraft {
  const [civOne, civTwo] = civs;
  return {
    seats: [
      { id: 1, team: 1, color: 1, civ: civOne, controller: { kind: 'human' } },
      { id: 2, team: 2, color: 2, civ: civTwo, controller: { kind: 'human' } },
    ],
  };
}
