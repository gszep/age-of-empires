/**
 * Server-side private lobby room and admission engine for #380 (T4a): the
 * pure room layer that wraps the reviewed lobby reducer (`src/shared/lobby.ts`)
 * for a later `src/shared/server.ts` wiring. The room owns exactly what the
 * reducer deliberately does not — room identity, invitation and session
 * credentials, seat membership, reconnection and the launch handoff — and
 * forwards every lobby action through `reduceLobby`, never around it.
 *
 * Boundaries:
 * - A room is always a real match lobby (`scope: 'match'`); preview lobbies
 *   and simulated grants are refused for every session token, so no client
 *   action can promote a room into or out of preview mode.
 * - Credentials are opaque crypto-random tokens: one host session token, one
 *   invitation token for the room, one reconnect token per assigned guest.
 *   They are compared in constant time, live only inside this server-side
 *   object, never appear in reducer state, snapshots, results or errors, and
 *   no API lists rooms or tokens. A disconnected seat cannot Ready, configure
 *   or launch until it re-authenticates: guests with their reconnect token,
 *   the host with the host session token.
 * - Every broadcast is an isolated, deep-frozen copy of the reducer state,
 *   and every dispatched action is cloned before it is applied, so no caller
 *   can mutate readiness, grants, seats or setup through a shared reference.
 * - Guests join with the invitation token and are assigned to one open human
 *   seat; the host owns seat 1 and may move a guest to any other open human
 *   seat. Occupied, host and model seats are never assignable, and an
 *   interrupted guest reclaims the same seat with their reconnect token.
 * - Roster validity comes only from `parseArmyRoster` (`army-roster.ts`);
 *   real `'server-match-grant'` authorization and live-model status/budget
 *   telemetry are delivered only through the server-only hooks below, which
 *   dispatch as the reviewed `server` actor.
 * - When the host's Start is accepted by the reducer, the room freezes a
 *   launch payload (validated roster, resolved seed, map, mode, population,
 *   Wonder, automatic recording) and closes: further lobby edits, admissions
 *   and deliveries are refused with `room-launched`.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { launchSeed } from '../match-setup';
import type { GameMode } from '../sim/types';
import { parseArmyRoster, SEAT_COUNT_MAX, type ParsedArmyRoster, type RosterRules } from './army-roster';
import { createLobby, lobbyAccess, reduceLobby, type LobbyAction, type LobbyActor, type LobbyControlAction, type LobbyState } from './lobby';
import type { LiveControllerStatus } from './live-controller';

/** The host seat by default; gaia 0 is never a command seat (roster contract). */
export const HOST_SEAT = 1;

/** Action types a session token may dispatch. Server-only delivery
 * (`authorization`, `status`, `disconnect`) and preview actions
 * (`simulateGrant`, `previewStart`) are excluded by construction and re-checked
 * at runtime so a forged message type never reaches the reducer. */
const CLIENT_EDIT_ACTIONS = ['map', 'seed', 'mode', 'populationLimit', 'wonderVictory',
  'team', 'color', 'civ', 'controller', 'inFlight', 'perMinute'] as const;
const CLIENT_ACTIONS: ReadonlySet<string> = new Set<string>([...CLIENT_EDIT_ACTIONS, 'ready', 'start']);

/** Every sanitized refusal the room can return. Static texts only: no
 * untrusted value is ever echoed back. */
export type LobbyRoomError =
  | 'invalid-token'
  | 'room-launched'
  | 'unauthorized-action'
  | 'disconnected'
  | 'humans-absent'
  | 'no-open-seat'
  | 'seat-taken'
  | 'seat-not-human'
  | 'unknown-seat'
  | 'not-a-member'
  | 'seat-ready'
  | 'launch-refused';

export const LOBBY_ROOM_ERRORS: Readonly<Record<LobbyRoomError, string>> = Object.freeze({
  'invalid-token': 'That invitation or session is not valid for this room.',
  'room-launched': 'The match has already launched; this lobby is closed.',
  'unauthorized-action': 'That action is not allowed for this seat.',
  'disconnected': 'Reconnect to this room before acting in the lobby.',
  'humans-absent': 'Every human seat needs a present player to launch.',
  'no-open-seat': 'This room has no open human seat left.',
  'seat-taken': 'That seat is already taken.',
  'seat-not-human': 'Only human seats can be assigned to a player.',
  'unknown-seat': 'That seat is not part of this room.',
  'not-a-member': 'No assigned player occupies that seat.',
  'seat-ready': 'The player must unready before changing seats.',
  'launch-refused': 'The lobby could not hand off a valid match.',
});

export type LobbyRoomResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: LobbyRoomError };
export type LobbyRoomPhase = 'lobby' | 'launched';

const refuse = <T>(error: LobbyRoomError): LobbyRoomResult<T> => ({ ok: false, error });

/** Crypto-random opaque credential: 256 bits, never derived from room data. */
const newSessionToken = (): string => randomBytes(32).toString('hex');
/** Random room identifier: never a secret, never listed publicly. */
const newRoomId = (): string => randomBytes(8).toString('hex');

/** Constant-time credential comparison; a wrong length is refused first. */
function sameToken(presented: string, expected: string): boolean {
  if (typeof presented !== 'string' || presented.length !== expected.length) return false;
  const given = Buffer.from(presented);
  const known = Buffer.from(expected);
  return given.length === known.length && timingSafeEqual(given, known);
}

/** Deep-clone plain lobby data and freeze every level. The reducer freezes
 * only its top level and model slots, so a broadcast must never hand out its
 * live `settings`, `seats`, `ready` or controller references: every result is
 * an isolated copy, and dispatched actions are cloned through the same helper
 * so no caller reference can alias into room state either. */
function frozenClone<T>(value: T): T {
  if (Array.isArray(value)) return Object.freeze((value as unknown[]).map(item => frozenClone(item))) as unknown as T;
  if (value !== null && typeof value === 'object') {
    const clone: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) clone[key] = frozenClone(item);
    return Object.freeze(clone) as unknown as T;
  }
  return value;
}

/** The host session handed to the room creator. */
export interface HostSession {
  readonly seat: 1;
  readonly sessionToken: string;
}

/** Admission answer for one guest: their exclusive seat and reconnect credential. */
export interface GuestAdmission {
  readonly seat: number;
  readonly reconnectToken: string;
}

/** One seat of a broadcast: presence only, never a credential. */
export interface LobbySeatView {
  readonly seat: number;
  readonly controller: 'human' | 'live-model';
  readonly occupied: boolean;
  readonly connected: boolean;
}

/** Sanitized broadcast snapshot for connected clients; no tokens anywhere. */
export interface LobbyRoomSnapshot {
  readonly roomId: string;
  readonly phase: LobbyRoomPhase;
  readonly lobby: LobbyState;
  readonly seats: readonly LobbySeatView[];
}

/** The frozen launch handoff produced once the host's Start is accepted. */
export interface LobbyLaunch {
  readonly roster: ParsedArmyRoster;
  readonly map: string;
  readonly seed: number;
  readonly randomSeed?: true;
  readonly mode: GameMode;
  readonly populationLimit: number;
  readonly wonderVictory: boolean;
  /** Every match is recorded automatically (docs/lobby-spec.md, Recording). */
  readonly recording: true;
}

/** Result of a dispatched action or server delivery: the broadcast snapshot,
 * whether the reviewed reducer accepted the action, and the launch payload
 * when this dispatch started the match. */
export interface LobbyDispatch {
  readonly snapshot: LobbyRoomSnapshot;
  readonly applied: boolean;
  readonly launch?: LobbyLaunch;
}

/** The reviewed access view of `lobbyAccess` for one authenticated actor. */
export type LobbyAccess = ReturnType<typeof lobbyAccess>;

export interface LobbyView {
  readonly actor: LobbyActor;
  readonly access: LobbyAccess;
  readonly snapshot: LobbyRoomSnapshot;
}

/** Everything the room creator needs: the room plus its private credentials.
 * The invitation token is only for building invitation links; it is never
 * broadcast and there is no room listing. */
export interface LobbyRoomCreation {
  readonly room: LobbyRoom;
  readonly host: HostSession;
  readonly inviteToken: string;
}

/** One assigned guest, keyed by seat so a seat is exclusively held while the
 * membership exists — including while disconnected and reclaimable. */
interface GuestMembership {
  readonly seat: number;
  readonly reconnectToken: string;
  connected: boolean;
}

export class LobbyRoom {
  readonly id: string;
  readonly #rules: RosterRules;
  readonly #hostToken: string;
  readonly #inviteToken: string;
  #state: LobbyState;
  #phase: LobbyRoomPhase = 'lobby';
  #launch?: LobbyLaunch;
  #hostConnected = true;
  readonly #guests = new Map<number, GuestMembership>();

  /** Seats the room occupies: 3..5, five by default. A co-op scenario (#316)
   * deals a three- or four-seat room; the roster contract bounds the rest. */
  constructor(rules: RosterRules, hostToken: string, inviteToken: string, seatCount = SEAT_COUNT_MAX) {
    this.#rules = rules;
    this.#hostToken = hostToken;
    this.#inviteToken = inviteToken;
    this.id = newRoomId();
    // A room is only ever a real match lobby; preview mode is refused here.
    this.#state = createLobby(rules, 'match', seatCount);
  }

  get phase(): LobbyRoomPhase { return this.#phase; }
  get currentLaunch(): LobbyLaunch | undefined { return this.#launch; }

  /** Admit a guest holding the room invitation. The server assigns the lowest
   * open human seat exclusively; the host seat is never assignable. */
  admitGuest(inviteToken: string): LobbyRoomResult<GuestAdmission> {
    if (this.#phase !== 'lobby') return refuse('room-launched');
    if (!sameToken(inviteToken, this.#inviteToken)) return refuse('invalid-token');
    const seat = this.#openHumanSeats()[0];
    if (seat === undefined) return refuse('no-open-seat');
    const reconnectToken = newSessionToken();
    this.#guests.set(seat, { seat, reconnectToken, connected: true });
    return { ok: true, value: { seat, reconnectToken } };
  }

  /** Reclaim a disconnected guest's assigned seat. The reconnect token is
   * the only credential; readiness stays cleared until the guest readies. */
  reconnectGuest(reconnectToken: string): LobbyRoomResult<GuestAdmission> {
    if (this.#phase !== 'lobby') return refuse('room-launched');
    const member = [...this.#guests.values()].find(m => sameToken(reconnectToken, m.reconnectToken));
    if (!member) return refuse('invalid-token');
    member.connected = true;
    return { ok: true, value: { seat: member.seat, reconnectToken: member.reconnectToken } };
  }

  /** Reclaim the host session after a disconnect. The host session token is
   * the only credential; readiness stays cleared until the host readies. */
  reconnectHost(hostSessionToken: string): LobbyRoomResult<HostSession> {
    if (this.#phase !== 'lobby') return refuse('room-launched');
    if (!sameToken(hostSessionToken, this.#hostToken)) return refuse('invalid-token');
    this.#hostConnected = true;
    return { ok: true, value: { seat: HOST_SEAT, sessionToken: this.#hostToken } };
  }

  /** Move an assigned guest to another open human seat, keeping their
   * reconnect credential. Occupied, host and model seats are refused. */
  assignSeat(hostSessionToken: string, fromSeat: number, toSeat: number): LobbyRoomResult<LobbyRoomSnapshot> {
    if (this.#phase !== 'lobby') return refuse('room-launched');
    if (!sameToken(hostSessionToken, this.#hostToken)) return refuse('invalid-token');
    // A disconnected host may not reconfigure seats without reclaiming first.
    if (!this.#hostConnected) return refuse('disconnected');
    const member = this.#guests.get(fromSeat);
    if (!member) return refuse('not-a-member');
    const target = this.#state.seats.find(seat => seat.id === toSeat);
    if (!target) return refuse('unknown-seat');
    if (toSeat === HOST_SEAT) return refuse('seat-taken');
    if (target.controller.kind !== 'human') return refuse('seat-not-human');
    if (this.#guests.has(toSeat)) return refuse('seat-taken');
    // Readiness belongs to the seat in the reducer; an open seat must never
    // inherit a moved player's ready flag, so unready before moving.
    if (this.#state.ready.includes(fromSeat)) return refuse('seat-ready');
    this.#guests.delete(fromSeat);
    this.#guests.set(toSeat, { seat: toSeat, reconnectToken: member.reconnectToken, connected: member.connected });
    return { ok: true, value: this.snapshot() };
  }

  /** Dispatch a client lobby action as the authenticated actor. The action
   * always passes through the reviewed reducer; the room only refuses action
   * types no session may carry and role violations `lobbyAccess` already
   * denies, so it never grants anything the reducer would not. `onLaunch`
   * runs inside an accepted Start, before the room closes; if it throws, the
   * Start is rolled back and refused with `launch-refused`. */
  dispatch(sessionToken: string, action: LobbyControlAction,
      onLaunch?: (launch: LobbyLaunch) => void): LobbyRoomResult<LobbyDispatch> {
    if (this.#phase !== 'lobby') return refuse('room-launched');
    const actor = this.#actorFor(sessionToken);
    if (!actor) return refuse('invalid-token');
    // A disconnected session may only look (view); Ready, configuration and
    // Start all need an authenticated reconnect first.
    if (!this.#present(actor)) return refuse('disconnected');
    // A caller's getter can throw or change between reads. Validate only the
    // isolated action that will reach the reducer.
    let isolated: LobbyControlAction;
    try { isolated = frozenClone(action); } catch { return refuse('unauthorized-action'); }
    if (!isolated || typeof isolated !== 'object' || Array.isArray(isolated)
        || !Object.hasOwn(isolated, 'type') || !CLIENT_ACTIONS.has(isolated.type)) return refuse('unauthorized-action');
    const access = lobbyAccess(this.#state, actor, this.#rules);
    if (isolated.type === 'ready') {
      if (!access.canReady(isolated.seat)) return refuse('unauthorized-action');
    } else if (!access.canEdit) {
      // Hosts own all setup and Start; guests are read-only plus their own Ready.
      return refuse('unauthorized-action');
    }
    if (isolated.type === 'start' && !this.#humansPresent()) return refuse('humans-absent');
    return this.#apply(actor, isolated, onLaunch);
  }

  /** Server-only: grant or revoke real generation authorization for a model
   * seat. Dispatches as the reviewed `server` actor through the reducer. */
  authorizeModel(seat: number, granted: boolean): LobbyRoomResult<LobbyDispatch> {
    if (this.#phase !== 'lobby') return refuse('room-launched');
    return this.#apply({ role: 'server' }, { type: 'authorization', seat, grant: granted ? 'server-match-grant' : null });
  }

  /** Server-only: publish live-model status and remaining request budget into
   * reducer state. The reducer remains the authority on phases and bounds. */
  publishModelStatus(seat: number, status: LiveControllerStatus, remaining: number): LobbyRoomResult<LobbyDispatch> {
    if (this.#phase !== 'lobby') return refuse('room-launched');
    const phase = (status as LiveControllerStatus | null | undefined)?.phase;
    if (typeof phase !== 'string') return { ok: true, value: { snapshot: this.snapshot(), applied: false } };
    return this.#apply({ role: 'server' }, { type: 'status', seat, phase: phase as LiveControllerStatus['phase'], remaining });
  }

  /** Server-only: record a seat's disconnect. The seat is marked gone BEFORE
   * the reducer runs, so the returned snapshot immediately shows the
   * disconnection together with the reviewed reducer's readiness clear. The
   * seat stays reserved: guests reclaim with their reconnect token, the host
   * with the host session token. */
  seatDisconnected(seat: number): LobbyRoomResult<LobbyDispatch> {
    if (this.#phase !== 'lobby') return refuse('room-launched');
    if (seat === HOST_SEAT) {
      this.#hostConnected = false;
    } else {
      const member = this.#guests.get(seat);
      if (!member) return refuse('not-a-member');
      member.connected = false;
    }
    return this.#apply({ role: 'server' }, { type: 'disconnect', seat });
  }

  /** Sanitized broadcast snapshot; never contains a credential. Every nested
   * reference is an isolated, deep-frozen copy of the reducer state, so a
   * caller cannot mutate readiness, grants or setup through it. */
  snapshot(): LobbyRoomSnapshot {
    const seats = this.#state.seats.map(seat => {
      const isHostSeat = seat.id === HOST_SEAT;
      const member = isHostSeat ? undefined : this.#guests.get(seat.id);
      const occupied = isHostSeat ? seat.controller.kind === 'human' : member !== undefined;
      const connected = occupied && (isHostSeat ? this.#hostConnected : member!.connected);
      return Object.freeze({ seat: seat.id, controller: seat.controller.kind, occupied, connected });
    });
    return Object.freeze({ roomId: this.id, phase: this.#phase, lobby: frozenClone(this.#state), seats: Object.freeze(seats) });
  }

  /** One actor's reviewed access view, for rendering only. Read-only, so it
   * stays available after launch. */
  view(sessionToken: string): LobbyRoomResult<LobbyView> {
    const actor = this.#actorFor(sessionToken);
    if (!actor) return refuse('invalid-token');
    return { ok: true, value: { actor, access: lobbyAccess(this.#state, actor, this.#rules), snapshot: this.snapshot() } };
  }

  /** Apply one action through the reviewed reducer and reconcile membership. */
  #apply(actor: LobbyActor, action: LobbyAction, onLaunch?: (launch: LobbyLaunch) => void): LobbyRoomResult<LobbyDispatch> {
    const before = this.#state;
    const next = reduceLobby(before, actor, action, this.#rules);
    if (next === before) return { ok: true, value: { snapshot: this.snapshot(), applied: false } };
    this.#state = next;
    // A seat turned into a model seat no longer holds a player; the membership
    // and its credential end so the seat cannot be commanded or reclaimed.
    for (const [seat] of this.#guests) {
      const draft = this.#state.seats.find(s => s.id === seat);
      if (!draft || draft.controller.kind !== 'human') this.#guests.delete(seat);
    }
    if (action.type === 'start') return this.#handOff(before, onLaunch);
    return { ok: true, value: { snapshot: this.snapshot(), applied: true } };
  }

  /** Freeze the launch payload and close the room. Start reached here only
   * after the reducer accepted it, so the roster and settings already passed
   * `lobbyAccess`; parse again anyway so no validity is invented here. */
  #handOff(before: LobbyState, onLaunch?: (launch: LobbyLaunch) => void): LobbyRoomResult<LobbyDispatch> {
    const parsed = parseArmyRoster({ seats: this.#state.seats }, this.#rules);
    if (!parsed.ok) return refuse('launch-refused');
    const { map, seed, mode, populationLimit, wonderVictory } = this.#state.settings;
    // Random resolves once here at launch, through the reviewed launch helper.
    const resolved = seed === 'random' ? launchSeed() : launchSeed(seed);
    const launch: LobbyLaunch = Object.freeze({ roster: parsed.roster, map, ...resolved, mode, populationLimit, wonderVictory, recording: true });
    // Startup transaction (#380 live host): the caller builds its match inside
    // the handoff. If that fails, Start is not consumed: the draft returns to
    // its pre-Start state, readiness included, and the room stays open.
    if (onLaunch) {
      try { onLaunch(launch); } catch { this.#state = before; return refuse('launch-refused'); }
    }
    this.#launch = launch;
    this.#phase = 'launched';
    return { ok: true, value: { snapshot: this.snapshot(), applied: true, launch: this.#launch } };
  }

  /** Open human seats in id order, excluding the host seat and held seats. */
  #openHumanSeats(): number[] {
    const open: number[] = [];
    for (const seat of this.#state.seats) {
      if (seat.id !== HOST_SEAT && seat.controller.kind === 'human' && !this.#guests.has(seat.id)) open.push(seat.id);
    }
    return open.sort((a, b) => a - b);
  }

  /** Map a session credential to its reviewed actor, or nothing. */
  #actorFor(sessionToken: string): LobbyActor | undefined {
    if (sameToken(sessionToken, this.#hostToken)) return { role: 'host', seat: HOST_SEAT };
    const member = [...this.#guests.values()].find(m => sameToken(sessionToken, m.reconnectToken));
    return member ? { role: 'guest', seat: member.seat } : undefined;
  }

  /** A session may act only while its seat is connected. Reconnection is the
   * authenticated way back in: guests with their reconnect token, the host
   * with the host session token. */
  #present(actor: LobbyActor): boolean {
    if (actor.role === 'host') return this.#hostConnected;
    if (actor.role !== 'guest') return false;
    return this.#guests.get(actor.seat)?.connected === true;
  }

  /** Every human seat needs a present player: the connected host on seat 1
   * and an assigned, connected guest elsewhere. Disconnects already clear
   * readiness, so the reducer's Start gate implies this; keep it explicit so
   * Start can never fire while a human seat is unattended. */
  #humansPresent(): boolean {
    for (const seat of this.#state.seats) {
      if (seat.controller.kind !== 'human') continue;
      if (seat.id === HOST_SEAT) {
        if (!this.#hostConnected) return false;
      } else if (this.#guests.get(seat.id)?.connected !== true) return false;
    }
    return true;
  }
}

/** Create a private match-mode room. The creator receives the host session
 * (seat 1 by default) and the opaque invitation token for invitation links.
 * `seatCount` (3..5) occupies the first that many seats; the default five
 * keeps every existing caller unchanged. */
export function createLobbyRoom(rules: RosterRules, seatCount = SEAT_COUNT_MAX): LobbyRoomCreation {
  const hostToken = newSessionToken();
  const inviteToken = newSessionToken();
  return { room: new LobbyRoom(rules, hostToken, inviteToken, seatCount), host: { seat: HOST_SEAT, sessionToken: hostToken }, inviteToken };
}
