/** Private lobby draft (#380). The caller supplies the authenticated actor and
 * current catalogue, never a role, grant or model secret from the draft. */
import { MAX_MAP_SEED, validMatchSetup, type MatchSetup } from '../match-setup';
import { parseArmyRoster, SEAT_COUNT_MAX, SEAT_COUNT_MIN, type ArmySeatDraft, type RosterRules, type SeatController } from './army-roster';
import type { LiveControllerStatus } from './live-controller';

type Settings = Readonly<Required<Pick<MatchSetup, 'map' | 'mode' | 'populationLimit' | 'wonderVictory'>> & {
  seed: number | 'random';
}>;
// Lab choices, not provider limits. An eventual host must enforce both caps.
export const IN_FLIGHT = [1, 2, 3, 4];
export const PER_MINUTE = [1, 2, 4, 8, 12, 30, 60];
type Limits = { readonly inFlight: number; readonly perMinute: number };
type Phase = LiveControllerStatus['phase'];
// Provenance only; the host keeps the actual MatchGrant out of lobby data.
type GrantSource = 'server-match-grant' | 'preview-simulation';
interface ModelSlot extends Limits {
  readonly grant: GrantSource | null;
  readonly phase?: Phase;
  readonly remaining?: number;
}
export interface LobbyState {
  /** Fixed at creation. No transition imports a preview into a match. */
  readonly scope: 'match' | 'preview';
  readonly settings: Settings;
  readonly seats: readonly ArmySeatDraft[];
  readonly ready: readonly number[];
  readonly models: Readonly<Partial<Record<number, ModelSlot>>>;
  readonly startRequested: boolean;
  readonly previewStarted: boolean;
}
export type LobbyActor = { role: 'host' | 'guest'; seat: number } | { role: 'server' } | { role: 'preview' };
type Change<T> = { [K in keyof T]: { type: K; value: T[K] } }[keyof T];
export type LobbyControlAction =
  | Change<Settings>
  | ({ seat: number } & Change<Pick<ArmySeatDraft, 'team' | 'color' | 'civ' | 'controller'> & Limits>)
  | { type: 'ready'; seat: number; value: boolean }
  | { type: 'start' }
  | { type: 'previewStart' }
  | { type: 'simulateGrant'; seat: number; grant: 'preview-simulation' | null };
export type LobbyAction = LobbyControlAction
  | { type: 'disconnect'; seat: number }
  | { type: 'authorization'; seat: number; grant: 'server-match-grant' | null }
  | { type: 'status'; seat: number; phase: Phase; remaining: number };

const newSlot = (limits?: Limits): ModelSlot =>
  ({ inFlight: limits?.inFlight ?? 1, perMinute: limits?.perMinute ?? 4, grant: null });

/** Check the entire draft, not just the seat being changed. A bad grant must
 * not be laundered by revoking it, editing limits or replacing a controller. */
function consistentScope(state: LobbyState): boolean {
  if (state.scope !== 'match' && state.scope !== 'preview') return false;
  if (state.scope === 'match' ? state.previewStarted !== false : state.startRequested !== false) return false;
  const source = state.scope === 'match' ? 'server-match-grant' : 'preview-simulation';
  return !!state.models && typeof state.models === 'object' && !Array.isArray(state.models)
    && Object.values(state.models).every(slot => slot && (slot.grant === null || slot.grant === source));
}

/** Scope and grant sources are immutable at runtime, not just in TypeScript. */
function snapshot(state: LobbyState): LobbyState {
  const models: Record<number, ModelSlot> = {};
  for (const [id, slot] of Object.entries(state.models)) {
    if (slot) models[Number(id)] = Object.freeze({ ...slot });
  }
  return Object.freeze({ ...state, models: Object.freeze(models) });
}

/** A household room can launch 2v1 (three seats), 2v2 (four) or 2v3 (five). */
export const LOBBY_SEATS_MIN = 3;
export const LOBBY_SEATS_MAX = SEAT_COUNT_MAX;
const validSeatCount = (count: number): boolean =>
  Number.isInteger(count) && count >= LOBBY_SEATS_MIN && count <= LOBBY_SEATS_MAX;

export function createLobby(rules: RosterRules, scope: LobbyState['scope'] = 'match', seatCount = SEAT_COUNT_MAX): LobbyState {
  if (scope !== 'match' && scope !== 'preview') throw new Error('Unknown lobby scope.');
  if (!validSeatCount(seatCount)) throw new Error(`A lobby needs ${LOBBY_SEATS_MIN} to ${LOBBY_SEATS_MAX} army seats.`);
  const models: Record<number, ModelSlot> = {};
  const seats = Array.from({ length: seatCount }, (_, index): ArmySeatDraft => {
    const id = index + 1;
    const ref = rules.enabledModels[index - 2];
    if (ref) models[id] = newSlot();
    return { id, color: id, team: id <= 2 ? 1 : 2, civ: rules.availableCivs[0] ?? '',
      controller: ref ? { ...ref, kind: 'live-model' } : { kind: 'human' } };
  });
  return snapshot({ scope, seats, models, ready: [], startRequested: false, previewStarted: false,
    settings: { map: 'arabia', seed: 'random', mode: 'random-map', populationLimit: 200, wonderVictory: false } });
}

function validSettings(settings: Settings): boolean {
  // Random stays unresolved until launch; only validate the other fields here.
  return settings.mode !== undefined && settings.populationLimit !== undefined && settings.wonderVictory !== undefined
    && validMatchSetup({ ...settings, seed: settings.seed === 'random' ? 1 : settings.seed });
}

function validLimits(slot: Limits): boolean {
  return IN_FLIGHT.includes(slot.inFlight) && PER_MINUTE.includes(slot.perMinute);
}

/** Import an external JSON draft into the caller's fixed scope. Check provenance
 * BEFORE rebuilding. External data is never authority for readiness, grants,
 * telemetry or a pending Start; a future host must establish those separately. */
export function loadLobby(input: unknown, scope: LobbyState['scope'], rules: RosterRules): LobbyState | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return;
  const draft = input as LobbyState;
  if (draft.scope !== scope || !consistentScope(draft) || !draft.settings || !validSettings(draft.settings)) return;
  const parsed = parseArmyRoster({ seats: draft.seats }, rules);
  if (!parsed.ok || !validSeatCount(parsed.roster.seats.length)) return;
  const models: Record<number, ModelSlot> = {};
  for (const { id, controller } of parsed.roster.seats) {
    if (controller.kind === 'human') continue;
    const slot = draft.models[id];
    if (!slot || !validLimits(slot)) return;
    models[id] = newSlot(slot);
  }
  if (Object.keys(models).length !== Object.keys(draft.models).length) return;
  const { map, seed, mode, populationLimit, wonderVictory } = draft.settings;
  return snapshot({ scope, seats: parsed.roster.seats, models, settings: { map, seed, mode, populationLimit, wonderVictory },
    ready: [], startRequested: false, previewStarted: false });
}

/** Same gate for display and dispatch. Only contract messages and known text
 * cross the UI boundary, never rejected values or raw controller failures. */
export function lobbyAccess(state: LobbyState, actor: LobbyActor, rules: RosterRules) {
  const parsed = parseArmyRoster({ seats: state.seats }, rules);
  const errors = parsed.ok ? [] : parsed.issues.map(issue => issue.message);
  const consistent = consistentScope(state);
  if (!consistent) errors.push('Lobby authorization does not match its mode.');
  if (!validSeatCount(state.seats.length)) errors.push(`Three to ${LOBBY_SEATS_MAX} army seats are required.`);
  if (!validSettings(state.settings)) errors.push(`Check the game settings. Use Random or a seed from 1 to ${MAX_MAP_SEED}.`);
  const required = state.scope === 'preview' ? 'preview-simulation' : 'server-match-grant';
  const waiting: number[] = [], unauthorized: number[] = [];
  for (const seat of state.seats) {
    if (seat.controller.kind === 'human') {
      if (!state.ready.includes(seat.id)) waiting.push(seat.id);
    } else {
      const slot = state.models[seat.id];
      if (!slot || !validLimits(slot)) errors.push('Choose request limits for each model.');
      if (slot?.grant !== required) unauthorized.push(seat.id);
    }
  }
  const canEdit = consistent && actor.role === 'host';
  const canReady = (id: number) => consistent && (actor.role === 'host' || actor.role === 'guest') && actor.seat === id
    && state.seats.some(seat => seat.id === id && seat.controller.kind === 'human');
  const eligible = canEdit && !errors.length && !waiting.length && !unauthorized.length;
  return { errors, waiting, unauthorized, canEdit, canReady,
    isMatchServer: consistent && state.scope === 'match' && actor.role === 'server',
    canSimulate: consistent && state.scope === 'preview' && actor.role === 'preview',
    canStart: state.scope === 'match' && eligible && !state.startRequested,
    canPreviewStart: state.scope === 'preview' && eligible && !state.previewStarted };
}

function sameController(a: SeatController, b: SeatController): boolean {
  return a.kind === 'human' ? b.kind === 'human' : b.kind === 'live-model'
    && a.providerID === b.providerID && a.id === b.id && a.variant === b.variant;
}

/** Illegal actions and no-ops preserve identity. Drafts may temporarily lack a
 * second team or human, but never accept an unknown controller or repeat colour. */
export function reduceLobby(state: LobbyState, actor: LobbyActor, action: LobbyAction, rules: RosterRules): LobbyState {
  if (!consistentScope(state)) return state;
  const next = transition(state, actor, action, rules);
  return next === state ? state : snapshot(next);
}

function transition(state: LobbyState, actor: LobbyActor, action: LobbyAction, rules: RosterRules): LobbyState {
  const access = lobbyAccess(state, actor, rules);
  if (action.type === 'start') return access.canStart ? { ...state, startRequested: true } : state;
  if (action.type === 'previewStart') return access.canPreviewStart ? { ...state, previewStarted: true } : state;
  const reset = { ...state, startRequested: false, previewStarted: false };
  const changed = { ...reset, ready: [] };
  if (action.type === 'map' || action.type === 'seed' || action.type === 'mode'
      || action.type === 'populationLimit' || action.type === 'wonderVictory') {
    if (!access.canEdit || state.settings[action.type] === action.value) return state;
    const settings = { ...state.settings, [action.type]: action.value };
    // Keep an out-of-range numeric seed visible while editing, blocking Start.
    if (action.type === 'seed') {
      if (action.value !== 'random' && !Number.isFinite(action.value)) return state;
    } else if (!validSettings({ ...settings, seed: 'random' })) return state;
    return { ...changed, settings };
  }
  const seat = state.seats.find(s => s.id === action.seat);
  if (!seat) return state;
  const id = seat.id, slot = state.models[id];
  if (action.type === 'ready') {
    if (!access.canReady(id) || typeof action.value !== 'boolean' || state.ready.includes(id) === action.value) return state;
    return { ...reset, ready: action.value ? [...state.ready, id] : state.ready.filter(n => n !== id) };
  }
  if (action.type === 'disconnect') return access.isMatchServer && seat.controller.kind === 'human' ? changed : state;
  if (action.type === 'authorization' || action.type === 'simulateGrant') {
    if (!slot || seat.controller.kind !== 'live-model' || slot.grant === action.grant) return state;
    const real = action.type === 'authorization';
    if (real ? !access.isMatchServer : !access.canSimulate) return state;
    const source = real ? 'server-match-grant' : 'preview-simulation';
    if (action.grant !== null && (action.grant !== source || slot.grant !== null)) return state;
    return { ...reset, models: { ...state.models, [id]: { ...newSlot(slot), grant: action.grant } } };
  }
  if (action.type === 'status') {
    if (!slot || seat.controller.kind !== 'live-model') return state;
    if (!(access.isMatchServer && slot.grant === 'server-match-grant')
        && !(access.canSimulate && slot.grant === 'preview-simulation')) return state;
    const { phase, remaining } = action;
    if (!['requesting', 'received', 'discarded', 'failed', 'stopped'].includes(phase)
        || !Number.isInteger(remaining) || remaining < 0 || remaining > slot.perMinute) return state;
    const stopped = phase === 'failed' || phase === 'stopped';
    return { ...(stopped ? reset : state),
      models: { ...state.models, [id]: { ...slot, phase, remaining, grant: stopped ? null : slot.grant } } };
  }
  if (!access.canEdit) return state;
  if (action.type === 'inFlight' || action.type === 'perMinute') {
    if (!slot || slot[action.type] === action.value) return state;
    const updated = { ...newSlot(slot), [action.type]: action.value };
    return validLimits(updated) ? { ...changed, models: { ...state.models, [id]: updated } } : state;
  }
  if (!['controller', 'team', 'color', 'civ'].includes(action.type)) return state;
  if (action.type === 'controller') {
    if (!action.value || sameController(seat.controller, action.value)) return state;
  } else if (seat[action.type] === action.value) return state;
  const value = action.type === 'controller' ? { ...action.value } : action.value;
  const seats = state.seats.map(s => s !== seat ? s : { ...s, [action.type]: value });
  const result = parseArmyRoster({ seats }, rules);
  if (!result.ok && result.issues.some(i => i.code !== 'too-few-teams' && i.code !== 'no-human-seat')) return state;
  const models = { ...state.models };
  if (action.type === 'controller') {
    if (action.value.kind === 'live-model') models[id] = newSlot(slot);
    else delete models[id];
  }
  return { ...changed, seats, models };
}
