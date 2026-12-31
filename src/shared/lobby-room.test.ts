import { describe, expect, it } from 'vitest';
import { MAX_MAP_SEED } from '../match-setup';
import { parseArmyRoster, type RosterRules } from './army-roster';
import type { LiveControllerStatus } from './live-controller';
import type { LobbyAction, LobbyControlAction, LobbyState } from './lobby';
import {
  createLobbyRoom, HOST_SEAT, LOBBY_ROOM_ERRORS,
  type LobbyDispatch, type LobbyLaunch, type LobbyRoomResult,
} from './lobby-room';

const rules: RosterRules = {
  availableCivs: ['britons', 'inca'],
  enabledModels: [{ providerID: 'one', id: 'a' }, { providerID: 'one', id: 'a', variant: 'fast' }, { providerID: 'two', id: 'a' }],
};
/** All five seats human: a room that can hold four guests. */
const humanRules: RosterRules = { availableCivs: rules.availableCivs, enabledModels: [] };

const must = <T>(result: LobbyRoomResult<T>): T => {
  if (!result.ok) throw new Error(`unexpected refusal: ${result.error}`);
  return result.value;
};
const launchOf = (result: LobbyRoomResult<LobbyDispatch>): LobbyLaunch => {
  const launch = must(result).launch;
  if (!launch) throw new Error('expected a launch payload');
  return launch;
};

/** Create a room and name its credentials for the assertions below. */
function created(ruleset: RosterRules = rules) {
  const creation = createLobbyRoom(ruleset);
  return { creation, room: creation.room, host: creation.host.sessionToken, invite: creation.inviteToken };
}

/** A guest must be readied, the host readied and every model granted. */
function launchable() {
  const made = created();
  const guest = must(made.room.admitGuest(made.invite));
  must(made.room.dispatch(made.host, { type: 'ready', seat: HOST_SEAT, value: true }));
  must(made.room.dispatch(guest.reconnectToken, { type: 'ready', seat: guest.seat, value: true }));
  for (const seat of [3, 4, 5]) must(made.room.authorizeModel(seat, true));
  return { ...made, guest };
}

const asControl = (action: LobbyAction): LobbyControlAction => action as unknown as LobbyControlAction;
const control = (action: unknown): LobbyControlAction => action as LobbyControlAction;

describe('private lobby room (#380)', () => {
  it('creates a private match-mode room with unguessable, unlisted credentials', () => {
    const { room, host, invite, creation } = created();
    const other = created();
    expect(room.id).toMatch(/^[0-9a-f]{16}$/);
    expect(host).toMatch(/^[0-9a-f]{64}$/);
    expect(invite).toMatch(/^[0-9a-f]{64}$/);
    expect(host).not.toBe(invite);
    expect(room.id).not.toBe(other.room.id);
    expect(invite).not.toBe(other.invite);
    expect(creation.host).toEqual({ seat: HOST_SEAT, sessionToken: host });
    expect(room.phase).toBe('lobby');
    expect(room.currentLaunch).toBeUndefined();
    const snapshot = room.snapshot();
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(Object.keys(snapshot)).toEqual(['roomId', 'phase', 'lobby', 'seats']);
    expect(snapshot.lobby).toMatchObject({ scope: 'match', startRequested: false, previewStarted: false });
    expect(snapshot.lobby.settings.seed).toBe('random');
    expect(snapshot.seats.map(seat => [seat.seat, seat.controller, seat.occupied, seat.connected]))
      .toEqual([[1, 'human', true, true], [2, 'human', false, false],
        [3, 'live-model', false, false], [4, 'live-model', false, false], [5, 'live-model', false, false]]);
    expect(Object.keys(snapshot.seats[0])).toEqual(['seat', 'controller', 'occupied', 'connected']);
  });

  it('admits guests only with the live invitation token, one exclusive seat each', () => {
    const { room, host, invite } = created();
    // Same length, different last character: always a wrong token.
    const flipped = invite.slice(0, 63) + (invite.endsWith('0') ? '1' : '0');
    for (const wrong of ['not-the-invite', '', flipped, invite.toUpperCase(), null, 42]) {
      expect(room.admitGuest(wrong as string)).toEqual({ ok: false, error: 'invalid-token' });
    }
    expect(LOBBY_ROOM_ERRORS['invalid-token']).not.toContain('not-the-invite');
    // The invitation is not a session credential either.
    expect(room.dispatch(invite, { type: 'ready', seat: 2, value: true })).toEqual({ ok: false, error: 'invalid-token' });
    expect(room.view(invite)).toEqual({ ok: false, error: 'invalid-token' });
    const guest = must(room.admitGuest(invite));
    expect(guest.seat).toBe(2);
    expect(guest.reconnectToken).toMatch(/^[0-9a-f]{64}$/);
    expect(guest.reconnectToken).not.toBe(invite);
    expect(room.snapshot().seats[1]).toMatchObject({ seat: 2, occupied: true, connected: true });
    // With the only other human seat held, the room is full.
    expect(room.admitGuest(invite)).toEqual({ ok: false, error: 'no-open-seat' });
    expect(must(room.view(host)).access.canEdit).toBe(true);
  });

  it('fills every open human seat once, in id order, and refuses a full room', () => {
    const { room, invite } = created(humanRules);
    const admitted = [2, 3, 4, 5].map(() => must(room.admitGuest(invite)));
    expect(admitted.map(guest => guest.seat)).toEqual([2, 3, 4, 5]);
    expect(new Set(admitted.map(guest => guest.reconnectToken)).size).toBe(4);
    expect(room.admitGuest(invite)).toEqual({ ok: false, error: 'no-open-seat' });
    expect(room.snapshot().seats.every(seat => seat.occupied && seat.connected)).toBe(true);
  });

  it('reassigns a guest only across open human seats, never host or model seats', () => {
    const { room, host, invite } = created();
    const first = must(room.admitGuest(invite));
    expect(room.assignSeat(host, first.seat, 3)).toEqual({ ok: false, error: 'seat-not-human' });
    expect(room.assignSeat(host, first.seat, 9)).toEqual({ ok: false, error: 'unknown-seat' });
    expect(room.assignSeat(host, first.seat, HOST_SEAT)).toEqual({ ok: false, error: 'seat-taken' });
    expect(room.assignSeat(first.reconnectToken, first.seat, 2)).toEqual({ ok: false, error: 'invalid-token' });
    expect(room.assignSeat(host, 5, 2)).toEqual({ ok: false, error: 'not-a-member' });
    must(room.dispatch(host, { type: 'controller', seat: 4, value: { kind: 'human' } }));
    expect(must(room.assignSeat(host, first.seat, 4)).seats.map(seat => [seat.seat, seat.occupied]))
      .toEqual([[1, true], [2, false], [3, false], [4, true], [5, false]]);
    // The same reconnect token now reclaims the moved seat; seat 2 reopened.
    expect(must(room.reconnectGuest(first.reconnectToken)).seat).toBe(4);
    const second = must(room.admitGuest(invite));
    expect(second.seat).toBe(2);
    // A ready player must unready first: an open seat never inherits readiness.
    must(room.dispatch(host, { type: 'controller', seat: 5, value: { kind: 'human' } }));
    must(room.dispatch(second.reconnectToken, { type: 'ready', seat: 2, value: true }));
    expect(room.assignSeat(host, second.seat, 5)).toEqual({ ok: false, error: 'seat-ready' });
    expect(room.assignSeat(host, second.seat, 4)).toEqual({ ok: false, error: 'seat-taken' });
    must(room.dispatch(second.reconnectToken, { type: 'ready', seat: 2, value: false }));
    expect(must(room.assignSeat(host, second.seat, 5)).seats[4]).toMatchObject({ seat: 5, occupied: true });
    expect(must(room.reconnectGuest(second.reconnectToken)).seat).toBe(5);
  });

  it('reconnects a disconnected guest to the same reserved seat by token only', () => {
    const { room, invite } = created();
    const guest = must(room.admitGuest(invite));
    must(room.dispatch(guest.reconnectToken, { type: 'ready', seat: guest.seat, value: true }));
    expect(room.snapshot().lobby.ready).toEqual([2]);
    // The disconnect result immediately reports the seat gone and readiness cleared.
    const dropped = must(room.seatDisconnected(guest.seat));
    expect(dropped.applied).toBe(true);
    expect(dropped.snapshot.lobby.ready).toEqual([]);
    expect(dropped.snapshot.seats[1]).toMatchObject({ seat: 2, occupied: true, connected: false });
    expect(room.seatDisconnected(3)).toEqual({ ok: false, error: 'not-a-member' });
    expect(room.seatDisconnected(9)).toEqual({ ok: false, error: 'not-a-member' });
    // A disconnected guest cannot Ready, configure or launch until reconnected.
    for (const refused of [
      room.dispatch(guest.reconnectToken, { type: 'ready', seat: guest.seat, value: true }),
      room.dispatch(guest.reconnectToken, { type: 'start' }),
      room.dispatch(guest.reconnectToken, { type: 'map', value: 'islands' }),
    ]) expect(refused).toEqual({ ok: false, error: 'disconnected' });
    // The read-only view still answers for rendering.
    expect(must(room.view(guest.reconnectToken)).actor).toEqual({ role: 'guest', seat: 2 });
    // Invalid or forged reconnect credentials are refused cleanly.
    expect(room.reconnectGuest('forged-' + guest.reconnectToken)).toEqual({ ok: false, error: 'invalid-token' });
    expect(room.reconnectGuest('')).toEqual({ ok: false, error: 'invalid-token' });
    expect(room.reconnectGuest(null as unknown as string)).toEqual({ ok: false, error: 'invalid-token' });
    // The disconnected seat stays reserved: nobody else can claim it.
    expect(room.admitGuest(invite)).toEqual({ ok: false, error: 'no-open-seat' });
    expect(must(room.reconnectGuest(guest.reconnectToken)).seat).toBe(2);
    expect(room.snapshot().seats[1]).toMatchObject({ occupied: true, connected: true });
    // Readiness was cleared by the disconnect; the returning guest readies again.
    expect(room.snapshot().lobby.ready).toEqual([]);
    expect(must(room.dispatch(guest.reconnectToken, { type: 'ready', seat: guest.seat, value: true })).snapshot.lobby.ready).toEqual([2]);
  });

  it('tracks host disconnect and reclaim, blocking host actions until reconnected', () => {
    const { room, host, invite } = created();
    const guest = must(room.admitGuest(invite));
    must(room.dispatch(host, { type: 'ready', seat: HOST_SEAT, value: true }));
    must(room.dispatch(guest.reconnectToken, { type: 'ready', seat: guest.seat, value: true }));
    for (const seat of [3, 4, 5]) must(room.authorizeModel(seat, true));
    const dropped = must(room.seatDisconnected(HOST_SEAT));
    expect(dropped.applied).toBe(true);
    // The result snapshot immediately reports the host gone and readiness cleared.
    expect(dropped.snapshot.seats[0]).toMatchObject({ seat: HOST_SEAT, occupied: true, connected: false });
    expect(dropped.snapshot.lobby.ready).toEqual([]);
    // A disconnected host cannot Ready, configure, assign seats or launch.
    for (const refused of [
      room.dispatch(host, { type: 'start' }),
      room.dispatch(host, { type: 'map', value: 'islands' }),
      room.dispatch(host, { type: 'ready', seat: HOST_SEAT, value: true }),
      room.assignSeat(host, guest.seat, 4),
    ]) expect(refused).toEqual({ ok: false, error: 'disconnected' });
    expect(room.reconnectHost('forged')).toEqual({ ok: false, error: 'invalid-token' });
    expect(room.reconnectHost(invite)).toEqual({ ok: false, error: 'invalid-token' });
    expect(must(room.reconnectHost(host))).toEqual({ seat: HOST_SEAT, sessionToken: host });
    expect(room.snapshot().seats[0]).toMatchObject({ seat: HOST_SEAT, occupied: true, connected: true });
    // Readiness was cleared by the disconnect: everyone readies again, then Start launches.
    must(room.dispatch(guest.reconnectToken, { type: 'ready', seat: guest.seat, value: true }));
    must(room.dispatch(host, { type: 'ready', seat: HOST_SEAT, value: true }));
    const launch = launchOf(room.dispatch(host, { type: 'start' }));
    expect(launch.recording).toBe(true);
    expect(room.phase).toBe('launched');
  });

  it('isolates every broadcast reference: results cannot mutate lobby state', () => {
    const { room, host, invite } = created();
    const guest = must(room.admitGuest(invite));
    must(room.dispatch(host, { type: 'ready', seat: HOST_SEAT, value: true }));
    must(room.dispatch(guest.reconnectToken, { type: 'ready', seat: guest.seat, value: true }));
    must(room.authorizeModel(3, true));
    must(room.publishModelStatus(3, { phase: 'received', tick: 2, commands: 1 }, 2));
    const view = room.snapshot();
    expect([view, view.lobby, view.lobby.settings, view.lobby.seats, view.lobby.seats[0],
      view.lobby.seats[2].controller, view.lobby.ready, view.lobby.models, view.lobby.models[3],
      view.seats, view.seats[0]].every(Object.isFrozen)).toBe(true);
    // Frozen levels refuse writes (strict mode throws); swallowing that must
    // leave the room's own state untouched either way.
    const attempt = (mutate: () => void) => { try { mutate(); } catch { /* frozen */ } };
    attempt(() => { (view.lobby.settings as { map?: string }).map = 'cheated'; });
    attempt(() => { (view.lobby.ready as number[]).push(9); });
    attempt(() => { (view.lobby.seats as unknown as unknown[]).pop(); });
    attempt(() => { (view.lobby.seats[0] as { civ?: string }).civ = 'cheated'; });
    attempt(() => { (view.lobby.seats[2].controller as { id?: string }).id = 'cheated'; });
    attempt(() => { (view.lobby.models[3] as unknown as { grant?: string }).grant = 'preview-simulation'; });
    attempt(() => { (view.seats as unknown as unknown[]).push({}); });
    attempt(() => { (view as { phase?: string }).phase = 'launched'; });
    const fresh = room.snapshot();
    expect(fresh.lobby).toEqual(view.lobby);
    expect(fresh.lobby.settings.map).toBe('arabia');
    expect(fresh.lobby.ready).toEqual([1, 2]);
    expect(fresh.lobby.models[3]).toMatchObject({ grant: 'server-match-grant', phase: 'received', remaining: 2 });
    expect(fresh.lobby.seats[0].civ).toBe('britons');
    expect(fresh.seats).toEqual(view.seats);
  });

  it('never aliases a dispatched action into lobby state', () => {
    const { room, host } = created();
    const hostile = { kind: 'live-model', ...rules.enabledModels[0] };
    const action = control({ type: 'controller', seat: 5, value: hostile });
    const result = must(room.dispatch(host, action));
    // Mutating the caller's action and controller objects afterwards changes
    // nothing the room stored or already broadcast.
    hostile.id = 'mutated-after';
    (action as { seat: number }).seat = 2;
    expect(result.snapshot.lobby.seats[4].controller).toEqual({ kind: 'live-model', ...rules.enabledModels[0] });
    expect(room.snapshot().lobby.seats[4].controller).toEqual({ kind: 'live-model', ...rules.enabledModels[0] });
    expect(room.snapshot().lobby.seats[1].controller).toEqual({ kind: 'human' });
  });

  it('safely refuses null and malformed client actions without mutating or throwing', () => {
    const { room, host, invite } = created();
    const guest = must(room.admitGuest(invite));
    const before = room.snapshot().lobby;
    const malformed: unknown[] = [null, undefined, 'start', 42, true, () => {}, [], {},
      { type: 'cheat' }, { type: 'authorization', seat: 3, grant: 'server-match-grant' },
      { type: 'simulateGrant', seat: 3, grant: 'preview-simulation' },
      { type: 'status', seat: 3, phase: 'received', remaining: 1 },
      { type: 'ready', value: true }];
    for (const action of malformed) {
      for (const token of [host, guest.reconnectToken]) {
        expect(room.dispatch(token, action as LobbyControlAction)).toEqual({ ok: false, error: 'unauthorized-action' });
      }
    }
    // Structurally valid but semantically malformed values are safe reducer no-ops.
    expect(room.dispatch(host, control({ type: 'map' }))).toMatchObject({ ok: true, value: { applied: false } });
    expect(room.dispatch(guest.reconnectToken, control({ type: 'ready', seat: 2 })))
      .toMatchObject({ ok: true, value: { applied: false } });
    expect(room.dispatch(guest.reconnectToken, control({ type: 'ready', seat: 2, value: 'yes' })))
      .toMatchObject({ ok: true, value: { applied: false } });
    expect(room.dispatch(host, control({ type: 'seed', value: 'not-a-seed' })))
      .toMatchObject({ ok: true, value: { applied: false } });
    expect(room.snapshot().lobby).toEqual(before);
  });

  it('refuses a throwing type getter without changing a launchable room', () => {
    const { room, host, guest } = launchable();
    const before = room.snapshot();
    const action = control({ get type() { throw new Error('unreadable action type'); } });
    for (const token of [host, guest.reconnectToken]) {
      expect(room.dispatch(token, action)).toEqual({ ok: false, error: 'unauthorized-action' });
      expect(room.snapshot()).toEqual(before);
      expect(room.currentLaunch).toBeUndefined();
    }
  });

  it('checks the isolated action type without rereading a getter that changes to Start', () => {
    const { room, host } = launchable();
    const before = room.snapshot();
    let reads = 0;
    const action = control({ get type() { return ++reads === 1 ? 'disconnect' : 'start'; } });
    expect(room.dispatch(host, action)).toEqual({ ok: false, error: 'unauthorized-action' });
    expect(reads).toBe(1);
    expect(room.snapshot()).toEqual(before);
    expect(room.currentLaunch).toBeUndefined();
  });

  it('refuses forged, simulated and preview actions from every session token', () => {
    const { room, host, invite } = created();
    const guest = must(room.admitGuest(invite));
    const before: LobbyState = room.snapshot().lobby;
    const forged: LobbyAction[] = [
      { type: 'authorization', seat: 3, grant: 'server-match-grant' },
      { type: 'authorization', seat: 3, grant: null },
      { type: 'simulateGrant', seat: 3, grant: 'preview-simulation' },
      { type: 'status', seat: 3, phase: 'received', remaining: 1 },
      { type: 'disconnect', seat: 2 },
      { type: 'previewStart' },
    ];
    for (const action of forged) {
      for (const token of [host, guest.reconnectToken]) {
        expect(room.dispatch(token, asControl(action))).toEqual({ ok: false, error: 'unauthorized-action' });
      }
    }
    expect(room.dispatch(host, control({ type: 'cheat' }))).toEqual({ ok: false, error: 'unauthorized-action' });
    expect(room.dispatch(host, control({}))).toEqual({ ok: false, error: 'unauthorized-action' });
    expect(room.snapshot().lobby).toEqual(before);
    expect(before.models[3]?.grant).toBeNull();
  });

  it('keeps guests read-only: only their own seat Ready reaches the reducer', () => {
    const { room, host, invite } = created();
    const guest = must(room.admitGuest(invite));
    const before: LobbyState = room.snapshot().lobby;
    const hostOnly: LobbyControlAction[] = [
      { type: 'map', value: 'islands' },
      { type: 'seed', value: 123 },
      { type: 'mode', value: 'regicide' },
      { type: 'populationLimit', value: 300 },
      { type: 'wonderVictory', value: true },
      { type: 'civ', seat: 2, value: 'inca' },
      { type: 'color', seat: 2, value: 8 },
      { type: 'team', seat: 3, value: 5 },
      { type: 'controller', seat: 3, value: { kind: 'human' } },
      { type: 'inFlight', seat: 3, value: 2 },
      { type: 'perMinute', seat: 3, value: 8 },
      { type: 'start' },
      { type: 'ready', seat: HOST_SEAT, value: true },
    ];
    for (const action of hostOnly) {
      expect(room.dispatch(guest.reconnectToken, action)).toEqual({ ok: false, error: 'unauthorized-action' });
    }
    // An unknown session, and nobody readies another player's seat.
    expect(room.dispatch('no-such-session', { type: 'map', value: 'islands' })).toEqual({ ok: false, error: 'invalid-token' });
    expect(room.dispatch(guest.reconnectToken, { type: 'ready', seat: HOST_SEAT, value: true }))
      .toEqual({ ok: false, error: 'unauthorized-action' });
    expect(room.dispatch(host, { type: 'ready', seat: guest.seat, value: true }))
      .toEqual({ ok: false, error: 'unauthorized-action' });
    expect(room.snapshot().lobby).toEqual(before);
    const readied = must(room.dispatch(guest.reconnectToken, { type: 'ready', seat: guest.seat, value: true }));
    expect(readied.applied).toBe(true);
    expect(readied.snapshot.lobby.ready).toEqual([2]);
    const edited = must(room.dispatch(host, { type: 'map', value: 'islands' }));
    expect(edited.applied).toBe(true);
    expect(edited.snapshot.lobby.settings.map).toBe('islands');
  });

  it('gives each seat its own reviewed access view of the lobby', () => {
    const { room, host, invite } = created();
    const guest = must(room.admitGuest(invite));
    const hostView = must(room.view(host));
    const guestView = must(room.view(guest.reconnectToken));
    expect(hostView.actor).toEqual({ role: 'host', seat: HOST_SEAT });
    expect(guestView.actor).toEqual({ role: 'guest', seat: 2 });
    expect(hostView.access.canEdit).toBe(true);
    expect(guestView.access.canEdit).toBe(false);
    expect(guestView.access.canReady(2)).toBe(true);
    expect(guestView.access.canReady(1)).toBe(false);
    expect(guestView.access.canStart).toBe(false);
    expect(guestView.snapshot).toEqual(hostView.snapshot);
  });

  it('clears all readiness when the host changes any setting', () => {
    const { room, host, invite } = created();
    const guest = must(room.admitGuest(invite));
    must(room.dispatch(host, { type: 'ready', seat: HOST_SEAT, value: true }));
    must(room.dispatch(guest.reconnectToken, { type: 'ready', seat: guest.seat, value: true }));
    expect(room.snapshot().lobby.ready).toEqual([1, 2]);
    for (const edit of [{ type: 'seed', value: 777 }, { type: 'map', value: 'islands' }] as const) {
      const cleared = must(room.dispatch(host, edit));
      expect(cleared.applied).toBe(true);
      expect(cleared.snapshot.lobby.ready).toEqual([]);
      must(room.dispatch(host, { type: 'ready', seat: HOST_SEAT, value: true }));
      must(room.dispatch(guest.reconnectToken, { type: 'ready', seat: guest.seat, value: true }));
    }
    expect(room.snapshot().lobby.settings).toMatchObject({ seed: 777, map: 'islands' });
  });

  it('delivers real server grants and live-model telemetry only through server hooks', () => {
    const { room } = created();
    // A human seat never holds a grant; the reducer refuses it.
    expect(must(room.authorizeModel(2, true)).applied).toBe(false);
    expect(room.snapshot().lobby.models[2]).toBeUndefined();
    expect(must(room.authorizeModel(3, true)).snapshot.lobby.models[3])
      .toMatchObject({ grant: 'server-match-grant' });
    // Telemetry requires the grant and stays bounded by the host-set cap.
    expect(must(room.publishModelStatus(3, { phase: 'requesting', tick: 4 }, 9)).applied).toBe(false);
    const status = must(room.publishModelStatus(3, { phase: 'received', tick: 4, commands: 2 }, 4));
    expect(status.applied).toBe(true);
    expect(status.snapshot.lobby.models[3]).toMatchObject({ phase: 'received', remaining: 4, grant: 'server-match-grant' });
    expect(must(room.publishModelStatus(3, { phase: 'weird' } as unknown as LiveControllerStatus, 1)).applied).toBe(false);
    expect(must(room.publishModelStatus(3, null as unknown as LiveControllerStatus, 1)).applied).toBe(false);
    // Failure revokes the grant and keeps the seat idle, without a raw reason.
    const failed = must(room.publishModelStatus(3, { phase: 'failed', reason: 'provider secret' }, 0));
    expect(failed.snapshot.lobby.models[3]).toMatchObject({ grant: null, phase: 'failed', remaining: 0 });
    expect(JSON.stringify(failed)).not.toContain('provider secret');
    expect(must(room.publishModelStatus(3, { phase: 'received', tick: 5, commands: 1 }, 1)).applied).toBe(false);
    // Granting and revoking remain server-only and repeatable.
    expect(must(room.authorizeModel(3, true)).snapshot.lobby.models[3]).toMatchObject({ grant: 'server-match-grant' });
    expect(must(room.authorizeModel(3, false)).snapshot.lobby.models[3]).toMatchObject({ grant: null });
    expect(must(room.authorizeModel(3, true)).applied).toBe(true);
  });

  it('sanitizes every broadcast: no session, invitation or reconnect token leaves the room', () => {
    const { room, host, invite } = created();
    const guest = must(room.admitGuest(invite));
    const hostReady = must(room.dispatch(host, { type: 'ready', seat: HOST_SEAT, value: true }));
    const guestReady = must(room.dispatch(guest.reconnectToken, { type: 'ready', seat: guest.seat, value: true }));
    const granted = must(room.authorizeModel(4, true));
    const status = must(room.publishModelStatus(4, { phase: 'requesting', tick: 1 }, 2));
    const hostView = must(room.view(host));
    const guestView = must(room.view(guest.reconnectToken));
    const broadcast = JSON.stringify([room.snapshot(), hostReady, guestReady, granted, status, hostView, guestView]);
    for (const secret of [host, invite, guest.reconnectToken]) expect(broadcast).not.toContain(secret);
    expect(broadcast).not.toContain('token');
    // Admission answers carry only the admitted player's own credential.
    const admissions = JSON.stringify([room.admitGuest('forged'), room.reconnectGuest('forged'),
      room.reconnectGuest(guest.reconnectToken), room.seatDisconnected(guest.seat)]);
    expect(admissions).not.toContain(host);
    expect(admissions).not.toContain(invite);
    // The room object itself is never a broadcast artifact.
    expect(JSON.stringify(room)).not.toContain(invite);
    expect(JSON.stringify(room)).not.toContain(host);
    expect(JSON.stringify(room)).not.toContain(guest.reconnectToken);
  });

  it('evicts a guest whose seat the host turns into a model seat', () => {
    const { room, host, invite } = created();
    const guest = must(room.admitGuest(invite));
    const changed = must(room.dispatch(host, { type: 'controller', seat: guest.seat, value: { kind: 'live-model', ...rules.enabledModels[0] } }));
    expect(changed.applied).toBe(true);
    expect(room.reconnectGuest(guest.reconnectToken)).toEqual({ ok: false, error: 'invalid-token' });
    expect(room.dispatch(guest.reconnectToken, { type: 'ready', seat: guest.seat, value: true }))
      .toEqual({ ok: false, error: 'invalid-token' });
    expect(room.view(guest.reconnectToken)).toEqual({ ok: false, error: 'invalid-token' });
    expect(room.snapshot().seats[1]).toMatchObject({ controller: 'live-model', occupied: false, connected: false });
    // The seat reopens for a new guest once it is human again.
    must(room.dispatch(host, { type: 'controller', seat: guest.seat, value: { kind: 'human' } }));
    expect(must(room.admitGuest(invite)).seat).toBe(2);
  });

  it('hands off a frozen launch payload when the host Start is accepted, then closes the lobby', () => {
    const early = created();
    // An open human seat keeps Start blocked: every human seat needs a present player.
    expect(early.room.dispatch(early.host, { type: 'start' })).toEqual({ ok: false, error: 'humans-absent' });
    expect(early.room.phase).toBe('lobby');
    // With every human seated and connected, a missing model grant is a plain reducer no-op.
    const pending = created();
    const pendingGuest = must(pending.room.admitGuest(pending.invite));
    must(pending.room.dispatch(pending.host, { type: 'ready', seat: HOST_SEAT, value: true }));
    must(pending.room.dispatch(pendingGuest.reconnectToken, { type: 'ready', seat: pendingGuest.seat, value: true }));
    must(pending.room.authorizeModel(3, true));
    must(pending.room.authorizeModel(4, true));
    const pendingStart = pending.room.dispatch(pending.host, { type: 'start' });
    expect(pendingStart).toMatchObject({ ok: true, value: { applied: false } });
    expect(must(pendingStart).launch).toBeUndefined();
    expect(pending.room.phase).toBe('lobby');
    const { room, host, invite, guest } = launchable();
    // A guest never starts the match.
    expect(room.dispatch(guest.reconnectToken, { type: 'start' })).toEqual({ ok: false, error: 'unauthorized-action' });
    expect(room.phase).toBe('lobby');
    const started = room.dispatch(host, { type: 'start' });
    const launch = launchOf(started);
    expect(must(started).applied).toBe(true);
    expect(Object.isFrozen(launch)).toBe(true);
    expect(launch.recording).toBe(true);
    expect(launch.roster.seats.map(seat => seat.id)).toEqual([1, 2, 3, 4, 5]);
    expect(parseArmyRoster({ seats: launch.roster.seats }, rules).ok).toBe(true);
    expect(launch).toMatchObject({ map: 'arabia', mode: 'random-map', populationLimit: 200, wonderVictory: false });
    expect(launch.seed).toBeGreaterThanOrEqual(1);
    expect(launch.seed).toBeLessThanOrEqual(MAX_MAP_SEED);
    expect(launch.randomSeed).toBe(true);
    expect(room.phase).toBe('launched');
    expect(room.currentLaunch).toBe(launch);
    expect(room.snapshot().phase).toBe('launched');
    // The lobby is closed: edits, admissions, reconnections and deliveries stop.
    for (const refused of [
      room.dispatch(host, { type: 'map', value: 'islands' }),
      room.dispatch(host, { type: 'ready', seat: HOST_SEAT, value: false }),
      room.dispatch(guest.reconnectToken, { type: 'ready', seat: guest.seat, value: false }),
      room.admitGuest(invite),
      room.reconnectGuest(guest.reconnectToken),
      room.assignSeat(host, guest.seat, 2),
      room.authorizeModel(3, false),
      room.publishModelStatus(3, { phase: 'requesting', tick: 9 }, 1),
      room.seatDisconnected(guest.seat),
    ]) expect(refused).toEqual({ ok: false, error: 'room-launched' });
    // Read-only views still describe the closed lobby.
    const after = must(room.view(host));
    expect(after.snapshot.phase).toBe('launched');
    expect(after.access.canStart).toBe(false);
  });

  it('launches with the host-confirmed seed and roster, resolving Random exactly once', () => {
    const { room, host, guest } = launchable();
    must(room.dispatch(host, { type: 'seed', value: 4242 }));
    must(room.dispatch(host, { type: 'ready', seat: HOST_SEAT, value: true }));
    must(room.dispatch(guest.reconnectToken, { type: 'ready', seat: guest.seat, value: true }));
    const launch = launchOf(room.dispatch(host, { type: 'start' }));
    expect(launch.seed).toBe(4242);
    expect(launch.randomSeed).toBeUndefined();
    expect(launch.roster.seats.map(seat => [seat.id, seat.team, seat.controller.kind]))
      .toEqual([[1, 1, 'human'], [2, 1, 'human'], [3, 2, 'live-model'], [4, 2, 'live-model'], [5, 2, 'live-model']]);
    expect(room.currentLaunch).toBe(launch);
  });
});
