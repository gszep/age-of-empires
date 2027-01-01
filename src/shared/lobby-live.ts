/**
 * Opt-in private live lobby host (#380): one invitation-only room that really
 * launches and runs one authoritative `ArmyMatch`. Nothing imports this module
 * by default; a process calls `startPrivateLobbyHost` and receives the room's
 * credentials, so there is no anonymous room creation and no listing.
 *
 * Boundaries:
 * - Its own loopback HTTP server on its own port. The household shared match
 *   (`server.ts`) and its checkpoint are not touched or imported.
 * - An upgrade is admitted only on the exact socket path with no query string,
 *   a loopback `Host` for this port and an `Origin` from the configured list.
 * - `createLobbyRoom` stays the lobby authority: every lobby action goes
 *   through `room.dispatch`, and browsers receive `room.snapshot()` copies.
 * - Credentials arrive in the first message. One socket holds a seat; a later
 *   socket with the same credential displaces it, and the displaced socket's
 *   close can no longer disconnect the seat. After launch the room refuses
 *   reconnection, so the same credential is mapped to its seat with the
 *   read-only `room.view`; invitations admit nobody after launch.
 * - Model authority is server-only. A model seat is granted only while its
 *   lobby controller and limits exactly match a seat the process pre-authorized
 *   with an injected strategy factory. Without that option no grant exists and
 *   a room with model seats cannot start. There is no builtin bot fallback.
 * - Unsupported settings are refused before Start is dispatched, and the match
 *   is built inside the room's startup transaction, so a failed launch never
 *   consumes Start.
 * - The loop ticks only after launch and only while a human socket is
 *   attached. Humans command through `ArmyMatch.submitHuman`, bound to the
 *   seat of the authenticated socket. A browser is sent only its own seat's
 *   observation.
 * - Chat (#318) is relayed out of band: sanitized, rate-limited per socket,
 *   routed by the audience — everyone for `all`, only the sender's team for
 *   `team` — and never enqueued as a command, so ticks, hashes, the in-memory
 *   recording and replay playback stay byte-identical.
 * - The authoritative result is read after every tick. The match ends once:
 *   the timer and every model controller stop, every attached browser gets
 *   the result, later commands are refused, and a reconnect is shown the same
 *   terminal state. A fatal internal error ends the match the same way.
 * - Nothing is persisted. `recording()` gives the creating process an
 *   in-memory copy of the launch and the applied command batches. It is not a
 *   saved replay and it is gone when the process stops.
 * - This module writes no logs.
 */
import { createServer } from 'node:http';
import type { IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, WebSocket } from 'ws';
import type { Strategy } from '../headless/runner';
import { ARMY_DISABLED_SETTINGS, type ArmyScenarioOptions, type ArmySeatSetup } from '../sim/army-scenario';
import { sameSide } from '../sim/army-teams';
import { civilizationRules } from '../sim/civilizations';
import { FlareRateLimiter, validateFlareCoords } from './flare';
import { FALLBACK_RULES, TICK_SECONDS, type GameRules } from '../sim/data';
import { validPopulationLimit } from '../sim/population';
import { matchOver } from '../sim/regicide';
import type { Command, GameState, PlayerId } from '../sim/types';
import { ArmyMatch, type AppliedCommandBatch } from './army-match';
import { SEAT_COUNT_MAX, type RosterRules } from './army-roster';
import { coopLobbyActions, coopScenario, type CoopScenarioKind } from './coop-scenario';
import { IN_FLIGHT, PER_MINUTE, type LobbyControlAction, type LobbyState } from './lobby';
import { createLobbyRoom, HOST_SEAT, LOBBY_ROOM_ERRORS, type LobbyLaunch, type LobbyRoomError } from './lobby-room';
import {
  LOBBY_LIVE_PATH, LOBBY_LIVE_REFUSED, LOBBY_LIVE_REPLACED,
  type LiveLaunchInfo, type LiveResult, type LiveServerMessage, type LiveView,
} from './lobby-live-protocol';
import { CHAT_PER_SECOND, ChatRateWindow, chatAudienceOf, chatDeliveredTo, sanitizeChatText, type ChatSeatInfo } from './chat';
import { DEFAULT_GAME_SPEED, SHARED_SPEEDS } from './protocol';

/** Boards `createArmyGame` deals for an army match. */
export const LIVE_MAPS = ['arabia', 'black-forest'];

/** Static refusals of this host; no untrusted value is echoed back. */
export const LIVE_REFUSALS = Object.freeze({
  map: 'Live army matches are dealt on Arabia or Black Forest only.',
  mode: 'That game mode is unavailable in live army matches.',
  population: 'That population limit is unavailable.',
  civ: 'A selected civilisation is not loaded on this host.',
  model: 'A model seat has no pre-authorized controller on this host.',
  notReady: 'Start is not available yet: every human must be Ready and every model seat authorized.',
  notStarted: 'The match has not started.',
  command: 'Invalid command',
  flood: 'Too many orders; slow down.',
  flare: 'Invalid flare: it needs a spot on the map.',
  over: 'The match is over.',
  chat: 'Invalid chat message.',
  chatTeam: 'Team chat needs a seat on a team.',
  chatFlood: 'Too many chat messages; slow down.',
});

const HELLO_TIMEOUT_MS = 5_000;
const MAX_SOCKETS = 16;
const MAX_PAYLOAD = 16 * 1024;
const MAX_BUFFERED = 1024 * 1024;
const MAX_CATCH_UP = 4;
const MAX_COMMANDS_PER_SECOND = 40;

/** One model seat the process authorized before the room opened. */
export interface AuthorizedModelSeat {
  /** Exact model identity the lobby seat must show. */
  readonly ref: { readonly providerID: string; readonly id: string; readonly variant?: string };
  /** Exact lobby limits the grant is valid for. */
  readonly inFlight: number;
  readonly perMinute: number;
  /** Injected strategy factory; this module never builds a model transport. */
  readonly createStrategy: () => Strategy;
}

export interface PrivateLobbyHostOptions {
  /** Lobby roster policy. `enabledModels: []` is an all-human room. */
  readonly rules: RosterRules;
  /** Army seats in the room, 3 to 5 (2v1, 2v2 or 2v3); default five. */
  readonly seats?: number;
  /** Exact `Origin` values of the pages allowed to connect. */
  readonly allowedOrigins: readonly string[];
  /** Explicit bind address; defaults strictly to loopback `127.0.0.1`. */
  readonly host?: string;
  /** Explicit `Host` hostnames/IPs allowed on upgrade when binding a LAN host or proxy. */
  readonly allowedHosts?: readonly string[];
  /** Must be explicitly true (and paired with `allowedHosts`) to bind `0.0.0.0` or `::`. */
  readonly allowWildcardBind?: boolean;
  /** Loopback or LAN port; omitted or 0 picks a free one. */
  readonly port?: number;
  readonly gameRules?: GameRules;
  /** Pre-authorized model seats by seat id. Omitted: no model seat is ever granted. */
  readonly models?: Readonly<Partial<Record<number, AuthorizedModelSeat>>>;
  /** One of `SHARED_SPEEDS`; defaults to the shared default speed. */
  readonly speed?: number;
  /** Ticks between non-blocking model decision requests. */
  readonly decisionIntervalTicks?: number;
  /** Minimum milliseconds between one model seat's decisions. */
  readonly decisionIntervalMs?: number;
  /** Minimum milliseconds between observations sent to a seat. */
  readonly viewIntervalMs?: number;
  /** Hand-authored co-op scenario (#316): the room opens pre-dealt with two
   * allied human seats and one or two live-model opponents, on the scenario's
   * fixed seed and map. The opponents need pre-authorized `models` grants
   * exactly like any model seat; nothing is silently substituted. */
  readonly preset?: CoopScenarioKind;
}

export interface PrivateLobbyHostStatus {
  readonly phase: 'lobby' | 'launched';
  readonly launches: number;
  readonly tick: number | undefined;
  readonly running: boolean;
  readonly connectedSeats: readonly number[];
  /** True once the match has ended. It never runs again. */
  readonly ended: boolean;
  readonly result?: LiveResult;
}

/**
 * In-memory record for the creating process only: the launch and every applied
 * command batch, enough to rebuild the state by replaying the batches over
 * `createArmyGame(seed, rules, launchSeats, scenario)`. It is never sent to a
 * browser and never written to disk here; it is lost when the process stops.
 */
export interface LiveRecording {
  readonly seed: number;
  readonly scenario: ArmyScenarioOptions;
  readonly launchSeats: readonly ArmySeatSetup[];
  readonly batches: readonly AppliedCommandBatch[];
  readonly tick: number;
  /** Synchronization hash at `tick`; the terminal hash once the match ended. */
  readonly hash?: string;
  readonly result?: LiveResult;
}

/** The capability handed to the creating process only. */
export interface PrivateLobbyHost {
  readonly host: string;
  readonly port: number;
  readonly roomId: string;
  readonly hostToken: string;
  readonly inviteToken: string;
  status(): PrivateLobbyHostStatus;
  /** Process-only, in-memory. Undefined before launch. */
  recording(): LiveRecording | undefined;
  close(): Promise<void>;
}

interface Connection {
  readonly ws: WebSocket;
  seat?: number;
  role?: 'host' | 'guest';
  token?: string;
  lastFog?: string;
  windowStart: number;
  commands: number;
  /** #318: chat is rate-limited per socket, out of band from commands. */
  readonly chatWindow: ChatRateWindow;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const WILDCARD_HOSTS = new Set(['0.0.0.0', '::', '[::]', '*']);
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

function normalizeHostname(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) return trimmed.slice(1, -1);
  return trimmed;
}

function validHostToken(raw: string): boolean {
  const h = normalizeHostname(raw);
  return h.length > 0 && !/[\s/?#@\\]/.test(h);
}

function formatHostHeader(hostname: string, port: number): string {
  const norm = normalizeHostname(hostname);
  return norm.includes(':') ? `[${norm}]:${port}` : `${norm}:${port}`;
}

function extractHostHeaderHostname(hostHeader: string): string | undefined {
  const trimmed = hostHeader.trim().toLowerCase();
  if (trimmed.startsWith('[')) {
    const end = trimmed.indexOf(']');
    return end > 1 ? trimmed.slice(1, end) : undefined;
  }
  const colon = trimmed.lastIndexOf(':');
  return colon > 0 ? trimmed.slice(0, colon) : trimmed || undefined;
}

/** Format ready-to-paste human seat join URLs for the private links file. */
export function formatSeatJoinLinks(links: { readonly hostLink: string; readonly inviteLink: string }): string[] {
  return [
    `Seat 1 (Host/Ysgramor): ${links.hostLink}`,
    `Seat 2 (Ally/Artemis): ${links.inviteLink}`,
  ];
}

/** The authoritative terminal result of a state, or nothing while it is live. */
export function liveResult(state: Pick<GameState, 'winner' | 'draw' | 'teamVictory'>): LiveResult | undefined {
  if (!matchOver(state)) return undefined;
  if (state.teamVictory) return { outcome: 'team-victory', team: state.teamVictory.team, seats: [...state.teamVictory.seats] };
  if (state.draw) return { outcome: 'draw' };
  return { outcome: 'victory', winner: state.winner! };
}

/** Enforce the granted per-minute request ceiling in front of the injected
 * strategy. A seat over its ceiling issues nothing until the window moves on. */
function limited(strategy: Strategy, perMinute: number): Strategy {
  const stamps: number[] = [];
  return {
    decide(input) {
      const now = Date.now();
      while (stamps.length && now - stamps[0] >= 60_000) stamps.shift();
      if (stamps.length >= perMinute) return [];
      stamps.push(now);
      return strategy.decide(input);
    },
    ...(strategy.stop ? { stop: () => strategy.stop!() } : {}),
    ...(strategy.drain ? { drain: () => strategy.drain!() } : {}),
  };
}

export async function startPrivateLobbyHost(options: PrivateLobbyHostOptions): Promise<PrivateLobbyHost> {
  const bindHost = (options.host ?? '127.0.0.1').trim();
  if (!validHostToken(bindHost)) throw new Error('invalid lobby host bind address');
  const isWildcard = WILDCARD_HOSTS.has(normalizeHostname(bindHost));
  if (isWildcard && (!options.allowWildcardBind || !options.allowedHosts?.length)) {
    throw new Error('refusing wildcard lobby host bind without explicit allowWildcardBind and allowedHosts');
  }
  const explicitAllowedHosts = (options.allowedHosts ?? []).map(h => {
    if (!validHostToken(h) || WILDCARD_HOSTS.has(normalizeHostname(h))) {
      throw new Error('invalid allowed host entry');
    }
    return normalizeHostname(h);
  });
  const origins = new Set(options.allowedOrigins);
  if (!origins.size || [...origins].some(origin => typeof origin !== 'string' || !/^https?:\/\/[^/\s]+$/.test(origin))) {
    throw new Error('a private lobby host needs explicit page origins');
  }
  const speed = options.speed ?? SHARED_SPEEDS[DEFAULT_GAME_SPEED];
  if (!SHARED_SPEEDS.includes(speed)) throw new Error('unsupported game speed');
  const gameRules = options.gameRules ?? FALLBACK_RULES;
  const models = options.models ?? {};
  for (const [seat, grant] of Object.entries(models)) {
    if (!grant || !Number.isInteger(Number(seat)) || typeof grant.createStrategy !== 'function'
        || !IN_FLIGHT.includes(grant.inFlight) || !PER_MINUTE.includes(grant.perMinute)) {
      throw new Error('invalid pre-authorized model seat');
    }
  }
  const tickMs = TICK_SECONDS * 1000 / speed;
  const decisionTicks = options.decisionIntervalTicks !== undefined
    ? Math.max(1, Math.floor(options.decisionIntervalTicks))
    : options.decisionIntervalMs !== undefined
      ? Math.max(1, Math.min(20, Math.floor(options.decisionIntervalMs / tickMs)))
      : 20;
  const viewIntervalMs = Math.max(10, options.viewIntervalMs ?? 125);
  // A bad scenario name is refused before anything opens.
  const preset = options.preset !== undefined ? coopScenario(options.preset) : undefined;
  const policy: RosterRules = {
    availableCivs: [...options.rules.availableCivs],
    enabledModels: options.rules.enabledModels.map(({ providerID, id, variant }) =>
      ({ providerID, id, ...(variant !== undefined ? { variant } : {}) })),
  };

  const { room, host, inviteToken } = createLobbyRoom(options.rules, preset ? preset.seatCount : options.seats);
  if (preset) {
    // The hand-authored co-op draft (#316) is dealt through the reviewed
    // reducer as ordinary host actions, before any browser connects: the
    // room opens pre-dealt, and a human host could have clicked the same
    // setup. An unfavourable action is a startup error, never a half-dealt
    // room; a no-op (value already dealt) is fine.
    for (const action of coopLobbyActions(preset, options.rules)) {
      const applied = room.dispatch(host.sessionToken, action);
      if (!applied.ok) throw new Error(`the co-op scenario could not be dealt: ${applied.error}`);
    }
    for (const seat of preset.opponents) {
      const grant = Object.hasOwn(models, seat) ? models[seat] : undefined;
      if (!grant) continue;
      for (const action of [
        { type: 'inFlight' as const, seat, value: grant.inFlight },
        { type: 'perMinute' as const, seat, value: grant.perMinute },
      ]) {
        const applied = room.dispatch(host.sessionToken, action);
        if (!applied.ok) throw new Error(`the co-op scenario limits could not be dealt: ${applied.error}`);
      }
    }
  }
  // No browser is attached yet: the host must authenticate like everyone else.
  room.seatDisconnected(HOST_SEAT);

  const all = new Set<Connection>();
  const seats = new Map<number, Connection>();
  const flareLimiter = new FlareRateLimiter();
  let match: ArmyMatch | undefined;
  let launchInfo: LiveLaunchInfo | undefined;
  let launches = 0;
  let timer: ReturnType<typeof setInterval> | undefined;
  let last = 0, backlog = 0, lastViewAt = 0;
  let closed = false;
  let launchScenario: ArmyScenarioOptions | undefined;
  let ended: { result: LiveResult; tick: number; hash?: string } | undefined;

  /** The pre-authorized seat this lobby seat currently matches exactly. */
  const authorizedFor = (lobby: LobbyState, seat: number): AuthorizedModelSeat | undefined => {
    const draft = lobby.seats.find(candidate => candidate.id === seat);
    const slot = lobby.models[seat];
    const grant = Object.hasOwn(models, seat) ? models[seat] : undefined;
    if (!draft || draft.controller.kind !== 'live-model' || !slot || !grant) return undefined;
    const controller = draft.controller;
    return controller.providerID === grant.ref.providerID && controller.id === grant.ref.id
      && controller.variant === grant.ref.variant
      && slot.inFlight === grant.inFlight && slot.perMinute === grant.perMinute ? grant : undefined;
  };

  /** Grant exactly the matching seats and revoke every other one. The grant
   * source is this process's configuration, never a browser message. */
  function reconcileGrants(): void {
    if (room.phase !== 'lobby') return;
    const lobby = room.snapshot().lobby;
    for (const seat of lobby.seats) {
      if (seat.controller.kind !== 'live-model') continue;
      const granted = lobby.models[seat.id]?.grant === 'server-match-grant';
      const allowed = authorizedFor(lobby, seat.id) !== undefined;
      if (granted !== allowed) room.authorizeModel(seat.id, allowed);
    }
  }
  if (preset) reconcileGrants();

  /** Why this draft cannot launch here. Empty means the host can build it. */
  function launchBlockers(lobby: LobbyState): string[] {
    const blockers: string[] = [];
    const { map, mode, populationLimit, wonderVictory } = lobby.settings;
    if (mode === 'regicide') blockers.push(ARMY_DISABLED_SETTINGS.regicide);
    else if (mode !== 'random-map') blockers.push(LIVE_REFUSALS.mode);
    if (wonderVictory) blockers.push(ARMY_DISABLED_SETTINGS.wonderVictory);
    if (!LIVE_MAPS.includes(map)) blockers.push(LIVE_REFUSALS.map);
    if (typeof populationLimit !== 'number' || !validPopulationLimit(populationLimit)) blockers.push(LIVE_REFUSALS.population);
    if (lobby.seats.some(seat => !civilizationRules(gameRules, seat.civ))) blockers.push(LIVE_REFUSALS.civ);
    if (lobby.seats.some(seat => seat.controller.kind === 'live-model' && !authorizedFor(lobby, seat.id))) {
      blockers.push(LIVE_REFUSALS.model);
    }
    return blockers;
  }

  /** Runs inside the room's startup transaction: throwing keeps the lobby open. */
  function buildMatch(launch: LobbyLaunch): { match: ArmyMatch; scenario: ArmyScenarioOptions } {
    const lobby = room.snapshot().lobby;
    if (launchBlockers(lobby).length) throw new Error('unsupported launch');
    const scenario: ArmyScenarioOptions = { map: launch.map, mode: launch.mode, populationLimit: launch.populationLimit,
      wonderVictory: false };
    return { scenario, match: new ArmyMatch({
      roster: launch.roster,
      seed: launch.seed,
      rules: gameRules,
      scenario,
      ...(options.decisionIntervalMs !== undefined ? { decisionIntervalMs: options.decisionIntervalMs } : {}),
      createStrategy: seat => {
        const grant = authorizedFor(lobby, seat);
        if (!grant) throw new Error('unauthorized model seat');
        return limited(grant.createStrategy(), grant.perMinute);
      },
    }) };
  }

  function send(conn: Connection, message: LiveServerMessage): void {
    if (conn.ws.readyState === WebSocket.OPEN) conn.ws.send(JSON.stringify(message));
  }
  const refuse = (conn: Connection, reason: string) => send(conn, { type: 'refused', reason });

  function broadcastLobby(): void {
    const message: LiveServerMessage = { type: 'lobby', snapshot: room.snapshot(),
      blockers: room.phase === 'lobby' ? launchBlockers(room.snapshot().lobby) : [] };
    for (const conn of seats.values()) send(conn, message);
  }

  /** Only this seat's own observation ever leaves the process. */
  function publish(conn: Connection): void {
    if (!match || conn.seat === undefined) return;
    const seat = match.humanSeats.find(id => id === conn.seat);
    if (seat === undefined || conn.ws.bufferedAmount > MAX_BUFFERED || ended?.result.outcome === 'stopped') return;
    let observation: ReturnType<ArmyMatch['inputFor']>['observation'];
    try { observation = match.inputFor(seat).observation; } catch { return; }
    const fog = observation.explored.join('');
    let view: LiveView = observation;
    if (fog === conn.lastFog) {
      const { terrain: _terrain, explored: _explored, ...rest } = observation;
      view = rest;
    } else conn.lastFog = fog;
    send(conn, { type: 'view', tick: match.state.tick, view });
  }

  function pause(): void {
    if (timer) clearInterval(timer);
    timer = undefined;
  }

  /** End exactly once: stop the timer and every model controller, then give
   * each attached seat its final view and the result. Nothing resumes it. */
  function end(result: LiveResult): void {
    if (ended || !match) return;
    pause();
    let hash: string | undefined;
    try { hash = match.hash(); } catch { /* a broken state has no trustworthy hash */ }
    ended = { result, tick: match.state.tick, ...(hash !== undefined ? { hash } : {}) };
    try { match.stop(); } catch { /* controllers are already unusable */ }
    for (const conn of seats.values()) {
      publish(conn);
      send(conn, { type: 'ended', tick: ended.tick, result });
    }
  }

  function step(): void {
    if (!match) return;
    const now = performance.now();
    backlog += now - last;
    last = now;
    let due = Math.floor(backlog / tickMs);
    backlog -= due * tickMs;
    // A stalled process drops its backlog instead of bursting to catch up.
    if (due > MAX_CATCH_UP) { due = MAX_CATCH_UP; backlog = 0; }
    try {
      while (due-- > 0) {
        if (match.state.tick % decisionTicks === 0) {
          // Never awaited: a pending or failing decision delays no tick.
          for (const request of match.requestDecisions()) request.catch(() => undefined);
        }
        match.advance();
        // Read the authoritative result straight after the tick it happened in.
        const result = liveResult(match.state);
        if (result) { end(result); return; }
      }
    } catch {
      // A fatal internal error is terminal: the match is never resumed.
      end({ outcome: 'stopped' });
      return;
    }
    if (now - lastViewAt >= viewIntervalMs) {
      lastViewAt = now;
      for (const conn of seats.values()) publish(conn);
    }
  }

  /** Tick only a launched match that a human is attached to. */
  function resume(): void {
    if (timer || !match || ended || closed || !seats.size) return;
    last = performance.now();
    backlog = 0;
    timer = setInterval(step, Math.max(4, tickMs / 2));
  }

  function detach(conn: Connection): void {
    // Stale-close isolation: a displaced socket no longer owns the seat.
    if (conn.seat === undefined || seats.get(conn.seat) !== conn) return;
    seats.delete(conn.seat);
    if (room.phase === 'lobby') {
      room.seatDisconnected(conn.seat);
      broadcastLobby();
    } else if (!seats.size) pause();
  }

  function hello(conn: Connection, message: Record<string, unknown>): void {
    const fail = (error: LobbyRoomError) => { refuse(conn, LOBBY_ROOM_ERRORS[error]); conn.ws.close(LOBBY_LIVE_REFUSED); };
    if (message.room !== room.id) { fail('invalid-token'); return; }
    let seat: number, token: string, role: 'host' | 'guest', fresh: string | undefined;
    if (message.as === 'guest' && typeof message.invite === 'string' && message.token === undefined) {
      const admitted = room.admitGuest(message.invite);
      if (!admitted.ok) { fail(admitted.error); return; }
      seat = admitted.value.seat;
      token = fresh = admitted.value.reconnectToken;
      role = 'guest';
    } else if ((message.as === 'host' || message.as === 'guest') && typeof message.token === 'string') {
      // Read-only credential lookup; it works in both phases.
      const viewed = room.view(message.token);
      if (!viewed.ok) { fail(viewed.error); return; }
      const actor = viewed.value.actor;
      if ((actor.role !== 'host' && actor.role !== 'guest') || actor.role !== message.as) { fail('invalid-token'); return; }
      seat = actor.seat;
      token = message.token;
      role = actor.role;
      const previous = seats.get(seat);
      if (previous) {
        seats.delete(seat);
        previous.ws.close(LOBBY_LIVE_REPLACED);
      }
      if (room.phase === 'lobby') {
        // A takeover is a disconnect then a reclaim, so readiness is cleared.
        if (previous) room.seatDisconnected(seat);
        const back = role === 'host' ? room.reconnectHost(token) : room.reconnectGuest(token);
        if (!back.ok) { fail(back.error); return; }
      }
    } else { fail('invalid-token'); return; }
    conn.seat = seat;
    conn.role = role;
    conn.token = token;
    seats.set(seat, conn);
    send(conn, { type: 'welcome', room: room.id, role, seat, ...(fresh ? { reconnectToken: fresh } : {}),
      policy, speed, maps: LIVE_MAPS });
    if (match && launchInfo) {
      send(conn, { type: 'launched', launch: launchInfo });
      publish(conn);
      // A finished match stays finished: the seat is shown the same result.
      if (ended) send(conn, { type: 'ended', tick: ended.tick, result: ended.result });
      else resume();
    } else broadcastLobby();
  }

  function lobbyAction(conn: Connection, action: unknown): void {
    if (room.phase !== 'lobby') { refuse(conn, LOBBY_ROOM_ERRORS['room-launched']); return; }
    const starting = isRecord(action) && action.type === 'start';
    if (starting && conn.role === 'host') {
      // Refuse an unsupported draft before Start is dispatched at all.
      const blockers = launchBlockers(room.snapshot().lobby);
      if (blockers.length) { refuse(conn, blockers[0]); return; }
    }
    const built: { launch?: ReturnType<typeof buildMatch> } = {};
    const result = room.dispatch(conn.token!, action as LobbyControlAction, launch => { built.launch = buildMatch(launch); });
    if (!result.ok) {
      refuse(conn, LOBBY_ROOM_ERRORS[result.error]);
      // A failed startup was rolled back: show every seat the restored draft.
      if (result.error === 'launch-refused') broadcastLobby();
      return;
    }
    const launch = result.value.launch;
    if (launch && built.launch) {
      match = built.launch.match;
      launchScenario = built.launch.scenario;
      launches++;
      launchInfo = { map: launch.map, populationLimit: launch.populationLimit,
        seats: launch.roster.seats.map(seat => ({ id: seat.id, team: seat.team, color: seat.color, civ: seat.civ,
          controller: seat.controller.kind })) };
      broadcastLobby();
      for (const seated of seats.values()) {
        send(seated, { type: 'launched', launch: launchInfo });
        publish(seated);
      }
      resume();
      return;
    }
    if (!result.value.applied) {
      if (starting) refuse(conn, LIVE_REFUSALS.notReady);
      send(conn, { type: 'lobby', snapshot: result.value.snapshot, blockers: launchBlockers(result.value.snapshot.lobby) });
      return;
    }
    reconcileGrants();
    broadcastLobby();
  }

  /** One shared per-second admission window for orders and flares (#316):
   * either kind of burst is bounded by the same ceiling. */
  function admit(conn: Connection): boolean {
    const now = Date.now();
    if (now - conn.windowStart >= 1000) { conn.windowStart = now; conn.commands = 0; }
    return ++conn.commands <= MAX_COMMANDS_PER_SECOND;
  }

  function command(conn: Connection, input: unknown): void {
    const reject = (reason: string) => send(conn, { type: 'rejected', reason });
    if (!match) { reject(LIVE_REFUSALS.notStarted); return; }
    if (ended) { reject(LIVE_REFUSALS.over); return; }
    if (!admit(conn)) { reject(LIVE_REFUSALS.flood); return; }
    if (!isRecord(input)) { reject(LIVE_REFUSALS.command); return; }
    // The seat comes from the authenticated socket, never from the message:
    // `submitHuman` refuses an order that names any other seat.
    match.submitHuman(conn.seat as PlayerId, input as unknown as Command, reject);
  }

  function flare(conn: Connection, message: Record<string, unknown>): void {
    const reject = (reason: string) => send(conn, { type: 'rejected', reason });
    if (!match) { reject(LIVE_REFUSALS.notStarted); return; }
    if (ended) { reject(LIVE_REFUSALS.over); return; }
    const coords = validateFlareCoords(message.x, message.y, match.state.width, match.state.height);
    if (!coords) { reject(LIVE_REFUSALS.flare); return; }
    if (!flareLimiter.allow(conn)) { reject('Too many flares'); return; }
    const sender = conn.seat as PlayerId;
    const packet: LiveServerMessage = { type: 'flare', player: sender, x: coords.x, y: coords.y };
    for (const [seatId, targetConn] of seats) {
      if (sameSide(match.state, seatId as PlayerId, sender)) send(targetConn, packet);
    }
  }

  /** Every seat's team as the relay currently knows it: the lobby draft before
   * launch, the launched roster after (#318). Teamless seats stay undefined. */
  function seatTeams(): Map<number, number | undefined> {
    const teams = new Map<number, number | undefined>();
    if (room.phase === 'lobby') {
      for (const seat of room.snapshot().lobby.seats) teams.set(seat.id, seat.team);
    } else if (launchInfo) {
      for (const seat of launchInfo.seats) teams.set(seat.id, seat.team);
    }
    return teams;
  }

  /** Relay one chat line (#318). Out of band by construction: no command is
   * enqueued, so ticks, hashes and `recording()` stay byte-identical. Chat is
   * allowed in both phases and after the match ends — the seats may talk —
   * but only the audience the sender's team covers hears it. */
  function chat(conn: Connection, message: Record<string, unknown>): void {
    const reject = (reason: string) => send(conn, { type: 'rejected', reason });
    const audience = chatAudienceOf(message.audience);
    const text = sanitizeChatText(message.text);
    if (!audience || !text) { reject(LIVE_REFUSALS.chat); return; }
    if (!conn.chatWindow.allows(Date.now())) { reject(LIVE_REFUSALS.chatFlood); return; }
    const teams = seatTeams();
    const sender: ChatSeatInfo = { seat: conn.seat!, team: teams.get(conn.seat!) };
    if (audience === 'team' && sender.team === undefined) { reject(LIVE_REFUSALS.chatTeam); return; }
    for (const [seat, other] of seats) {
      if (!chatDeliveredTo(sender, audience, { seat, team: teams.get(seat) })) continue;
      send(other, { type: 'chat', chat: { from: sender.seat, audience, text } });
    }
  }

  function receive(conn: Connection, message: unknown): void {
    if (!isRecord(message) || typeof message.type !== 'string') { conn.ws.close(LOBBY_LIVE_REFUSED); return; }
    if (conn.seat === undefined) {
      if (message.type === 'hello') hello(conn, message);
      else conn.ws.close(LOBBY_LIVE_REFUSED);
      return;
    }
    if (seats.get(conn.seat) !== conn) return;
    if (message.type === 'lobby') lobbyAction(conn, message.action);
    else if (message.type === 'command') command(conn, message.command);
    else if (message.type === 'flare') flare(conn, message);
    else if (message.type === 'chat') chat(conn, message);
    else conn.ws.close(LOBBY_LIVE_REFUSED);
  }

  const http = createServer((_request, response) => {
    response.writeHead(404, { 'content-type': 'text/plain', 'cache-control': 'no-store' });
    response.end();
  });
  const sockets = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD });
  let port = 0;
  let boundHost = bindHost;
  let allowedHostHeaders = new Set<string>();
  const admissible = (request: IncomingMessage): boolean => {
    if (request.url !== LOBBY_LIVE_PATH) return false;
    const hostHeader = request.headers.host;
    if (typeof hostHeader !== 'string' || !allowedHostHeaders.has(hostHeader.toLowerCase())) return false;
    const origin = request.headers.origin;
    if (typeof origin !== 'string' || !origins.has(origin)) return false;
    let originHost: string;
    try { originHost = normalizeHostname(new URL(origin).hostname); } catch { return false; }
    const reqHost = extractHostHeaderHostname(hostHeader);
    if (!reqHost) return false;
    if (originHost !== reqHost && !(LOOPBACK_HOSTS.has(originHost) && LOOPBACK_HOSTS.has(reqHost))) return false;
    return true;
  };
  http.on('upgrade', (request, socket, head) => {
    if (closed || all.size >= MAX_SOCKETS || !admissible(request)) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    sockets.handleUpgrade(request, socket, head, ws => {
      const conn: Connection = { ws, windowStart: 0, commands: 0, chatWindow: new ChatRateWindow(CHAT_PER_SECOND) };
      all.add(conn);
      const helloTimer = setTimeout(() => { if (conn.seat === undefined) ws.close(LOBBY_LIVE_REFUSED); }, HELLO_TIMEOUT_MS);
      ws.on('message', (bytes, isBinary) => {
        // One misbehaving socket closes itself; the room and match carry on.
        try {
          if (isBinary) throw new Error('binary');
          receive(conn, JSON.parse(bytes.toString()));
        } catch { ws.close(LOBBY_LIVE_REFUSED); }
      });
      ws.on('close', () => {
        clearTimeout(helloTimer);
        all.delete(conn);
        try { detach(conn); } catch { /* another seat's cleanup must not throw here */ }
      });
      ws.on('error', () => ws.terminate());
    });
  });
  await new Promise<void>((resolve, reject) => {
    http.once('error', reject);
    http.listen(options.port ?? 0, bindHost, resolve);
  });
  const address = http.address() as AddressInfo;
  port = address.port;
  boundHost = address.address;
  const hostCandidates = new Set<string>(explicitAllowedHosts);
  if (!isWildcard) hostCandidates.add(normalizeHostname(bindHost));
  if (normalizeHostname(bindHost) === '127.0.0.1' && explicitAllowedHosts.length === 0) {
    hostCandidates.add('localhost');
  }
  allowedHostHeaders = new Set([...hostCandidates].map(h => formatHostHeader(h, port)));
  reconcileGrants();

  return {
    host: boundHost,
    port,
    roomId: room.id,
    hostToken: host.sessionToken,
    inviteToken,
    status: () => ({ phase: room.phase, launches, tick: match?.state.tick, running: timer !== undefined,
      connectedSeats: [...seats.keys()].sort((a, b) => a - b), ended: ended !== undefined,
      ...(ended ? { result: ended.result } : {}) }),
    recording: () => {
      if (!match || !launchScenario) return undefined;
      let hash = ended?.hash;
      if (!ended) { try { hash = match.hash(); } catch { /* no trustworthy hash */ } }
      return structuredClone({ seed: match.seed, scenario: launchScenario, launchSeats: match.launchSeats,
        batches: match.appliedBatches, tick: ended?.tick ?? match.state.tick,
        ...(hash !== undefined ? { hash } : {}), ...(ended ? { result: ended.result } : {}) });
    },
    async close() {
      if (closed) return;
      closed = true;
      pause();
      try { match?.stop(); } catch { /* already stopped */ }
      for (const conn of all) conn.ws.terminate();
      sockets.close();
      await new Promise<void>(resolve => {
        http.close(() => resolve());
        http.closeAllConnections();
      });
    },
  };
}
