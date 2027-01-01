import { describe, expect, it } from 'vitest';
import { MAX_MAP_SEED } from '../match-setup';
import { parseArmyRoster, type RosterRules } from './army-roster';
import { createLobby, loadLobby, lobbyAccess, reduceLobby, type LobbyAction, type LobbyActor, type LobbyState } from './lobby';

const rules: RosterRules = {
  availableCivs: ['britons', 'inca'],
  enabledModels: [{ providerID: 'one', id: 'a' }, { providerID: 'one', id: 'a', variant: 'fast' }, { providerID: 'two', id: 'a' }],
};
const host: LobbyActor = { role: 'host', seat: 1 };
const guest: LobbyActor = { role: 'guest', seat: 2 };
const server: LobbyActor = { role: 'server' };
const preview: LobbyActor = { role: 'preview' };
const actors: readonly LobbyActor[] = [host, guest, server, preview];
const ready = (seat: number): LobbyAction => ({ type: 'ready', seat, value: true });
const grant = (seat: number): LobbyAction => ({ type: 'authorization', seat, grant: 'server-match-grant' });
const simulate = (seat: number): LobbyAction => ({ type: 'simulateGrant', seat, grant: 'preview-simulation' });
const start: LobbyAction = { type: 'start' };
const model = (index: number) => ({ kind: 'live-model' as const, ...rules.enabledModels[index] });
const send = (s: LobbyState, a: LobbyAction, who: LobbyActor = host) => reduceLobby(s, who, a, rules);
function prepared() {
  let state = send(send(createLobby(rules), ready(1)), ready(2), guest);
  for (const id of [3, 4, 5]) state = send(state, grant(id), server);
  return state;
}

describe('private lobby (#380)', () => {
  it('starts with five separate armies, allied humans vs three exact provider/model/variant choices', () => {
    const state = createLobby(rules);
    expect(state.seats.map(s => [s.id, s.team, s.color])).toEqual([[1, 1, 1], [2, 1, 2], [3, 2, 3], [4, 2, 4], [5, 2, 5]]);
    expect(state.seats.map(s => s.controller)).toEqual([{ kind: 'human' }, { kind: 'human' }, model(0), model(1), model(2)]);
    expect(parseArmyRoster({ seats: state.seats }, rules).ok).toBe(true);
    expect(lobbyAccess(state, host, rules)).toMatchObject({ waiting: [1, 2], unauthorized: [3, 4, 5], canStart: false });
    expect(state.settings.seed).toBe('random');
  });

  it('deals smaller co-op rooms (#316) and keeps the roster bounds', () => {
    // The 2v1 co-op shape: two allied humans against one model opponent.
    const three = createLobby(rules, 'match', 3);
    expect(three.seats.map(s => [s.id, s.team, s.controller.kind]))
      .toEqual([[1, 1, 'human'], [2, 1, 'human'], [3, 2, 'live-model']]);
    expect(parseArmyRoster({ seats: three.seats }, rules).ok).toBe(true);
    expect(lobbyAccess(three, host, rules)).toMatchObject({ waiting: [1, 2], unauthorized: [3], canStart: false });
    const four = createLobby(rules, 'match', 4);
    expect(four.seats.map(s => [s.id, s.team])).toEqual([[1, 1], [2, 1], [3, 2], [4, 2]]);
    // A three-seat room readies and starts exactly like a five-seat one.
    let state = three;
    state = send(state, grant(3), server);
    state = send(state, ready(1));
    state = send(state, ready(2), guest);
    expect(lobbyAccess(state, host, rules).canStart).toBe(true);
    expect(send(state, start).startRequested).toBe(true);
    // Out-of-range seat counts and shrunken drafts never launch.
    expect(() => createLobby(rules, 'match', 1)).toThrow('A lobby needs 3 to 5 army seats.');
    expect(() => createLobby(rules, 'match', 6)).toThrow('A lobby needs 3 to 5 army seats.');
    expect(lobbyAccess({ ...three, seats: three.seats.slice(0, 1) }, host, rules).errors)
      .toContain('Three to 5 army seats are required.');
    // An imported draft may carry 3..5 seats, never more.
    expect(loadLobby(JSON.parse(JSON.stringify({ ...three, scope: 'match' })), 'match', rules)!.seats).toHaveLength(3);
    expect(loadLobby(JSON.parse(JSON.stringify({ ...four, scope: 'match' })), 'match', rules)!.seats).toHaveLength(4);
  });

  it('requires every distinct human Ready and each server authorization, then accepts only one host Start', () => {
    let s = createLobby(rules);
    for (const id of [3, 4, 5]) {
      expect(send(s, grant(id))).toBe(s);
      expect(send(s, grant(id), guest)).toBe(s);
      s = send(s, grant(id), server);
    }
    expect(send(s, ready(2))).toBe(s);
    expect(send(s, ready(1), guest)).toBe(s);
    expect(send(s, ready(3), { role: 'guest', seat: 3 })).toBe(s);
    expect(send(s, ready(1), server)).toBe(s);
    s = send(s, ready(2), guest);
    expect(send(s, start)).toBe(s);
    s = send(s, ready(1));
    expect(send(s, start, guest)).toBe(s);
    expect(send(s, start, server)).toBe(s);
    expect(send(s, { type: 'ready', seat: 2, value: false }, guest).ready).toEqual([1]);
    const revoked = send(s, { type: 'authorization', seat: 4, grant: null }, server);
    expect(send(revoked, start)).toBe(revoked);
    const launched = send(s, start);
    expect(launched.startRequested).toBe(true);
    expect(send(launched, start)).toBe(launched);
    expect(send(launched, { type: 'disconnect', seat: 2 }, guest)).toBe(launched);
    expect(send(launched, { type: 'disconnect', seat: 2 }, server)).toMatchObject({ ready: [], startRequested: false });
  });

  it('keeps simulated grants and preview Start separate, even under server actions and status events', () => {
    let s = send(send(createLobby(rules, 'preview'), ready(1)), ready(2), guest);
    const status = { type: 'status', seat: 3, phase: 'received', remaining: 2 } as const;
    for (const seat of [3, 4, 5]) {
      for (const actor of actors) {
        expect(send(s, grant(seat), actor)).toBe(s);
        if (actor.role !== 'preview') expect(send(s, simulate(seat), actor)).toBe(s);
      }
      expect(send(s, { type: 'previewStart' })).toBe(s);
      s = send(s, simulate(seat), preview);
    }
    expect(send(s, status, server)).toBe(s);
    s = send(s, status, preview);
    expect(s.models[3]).toMatchObject({ phase: 'received', grant: 'preview-simulation' });
    expect(lobbyAccess(s, host, rules)).toMatchObject({ canStart: false, canPreviewStart: true });
    expect(send(s, { type: 'previewStart' }, guest)).toBe(s);
    expect(send(s, start)).toBe(s);
    s = send(s, { type: 'previewStart' });
    expect(s).toMatchObject({ scope: 'preview', previewStarted: true, startRequested: false });
    expect(send(s, { type: 'previewStart' })).toBe(s);
    expect(send(s, start)).toBe(s);
    expect(send(s, grant(3), server)).toBe(s);
    expect(send(s, { type: 'authorization', seat: 3, grant: null }, server)).toBe(s);
    expect(send(s, { type: 'simulateGrant', seat: 3, grant: 'server-match-grant' } as unknown as LobbyAction, preview)).toBe(s);
    const revoked = send(s, { type: 'simulateGrant', seat: 3, grant: null }, preview);
    expect(revoked.previewStarted).toBe(false);
    expect(send(revoked, grant(3), server)).toBe(revoked);
    const changed = send(s, { type: 'controller', seat: 3, value: model(2) });
    expect(changed).toMatchObject({ scope: 'preview', ready: [], previewStarted: false, models: { 3: { grant: null } } });
    expect(send(changed, grant(3), server)).toBe(changed);
  });

  it('fails closed on preview actions, simulated data, and forged or legacy grants in a match', () => {
    const s = createLobby(rules);
    for (const actor of actors) expect(send(s, simulate(3), actor)).toBe(s);
    expect(send(s, grant(3), preview)).toBe(s);
    for (const forged of [{ grant: 'preview-simulation' }, { value: true }]) {
      expect(send(s, { type: 'authorization', seat: 3, ...forged } as unknown as LobbyAction, server)).toBe(s);
    }
    const live = prepared();
    expect(send(live, { type: 'previewStart' })).toBe(live);
    expect(send(live, { type: 'status', seat: 3, phase: 'failed', remaining: 0 }, preview)).toBe(live);
    const mixed: LobbyState = { ...live, models: { ...live.models, 4: { ...live.models[4]!, grant: 'preview-simulation' } } };
    expect(lobbyAccess(mixed, host, rules)).toMatchObject({ canStart: false, canPreviewStart: false, unauthorized: [4] });
    expect(send(mixed, start)).toBe(mixed);
    expect(send(mixed, grant(4), server)).toBe(mixed);
    expect(send(mixed, { type: 'status', seat: 4, phase: 'received', remaining: 3 }, server)).toBe(mixed);
    const revoked = send(mixed, { type: 'authorization', seat: 4, grant: null }, server);
    const regranted = send(revoked, grant(4), server);
    expect(send(regranted, start).startRequested).toBe(false);
    expect(revoked).toBe(mixed);
    expect(regranted).toBe(mixed);
    expect(loadLobby(JSON.parse(JSON.stringify(mixed)), 'match', rules)).toBeUndefined();
  });

  it.each(['preview', 'match'] as const)('locks %s scope across all transitions and refuses cross-mode actions', scope => {
    const match = scope === 'match';
    const issuer = match ? server : preview, other = match ? preview : server;
    const issue = match ? grant : simulate;
    const wrongActions: LobbyAction[] = match
      ? [simulate(3), { type: 'simulateGrant', seat: 3, grant: null }, { type: 'previewStart' }]
      : [grant(3), { type: 'authorization', seat: 3, grant: null }, { type: 'disconnect', seat: 1 }, start];
    let state = createLobby(rules, scope);
    function checkMode() {
      expect(Reflect.set(state, 'scope', match ? 'preview' : 'match')).toBe(false);
      expect(state.scope).toBe(scope);
      for (const actor of actors) {
        for (const action of wrongActions) expect(send(state, action, actor)).toBe(state);
      }
      expect(send(state, issue(3), other)).toBe(state);
      expect(send(state, { type: 'status', seat: 3, phase: 'failed', remaining: 0 }, other)).toBe(state);
      expect(send(state, { type: 'disconnect', seat: 1 }, other)).toBe(state);
    }
    checkMode();
    state = send(send(state, ready(1)), ready(2), guest);
    for (const id of [3, 4, 5]) state = send(state, issue(id), issuer);
    expect(Reflect.set(state.models[3]!, 'grant', match ? 'preview-simulation' : 'server-match-grant')).toBe(false);
    expect(lobbyAccess(state, host, rules)).toMatchObject({ canStart: match, canPreviewStart: !match });
    checkMode();
    state = send(state, match ? start : { type: 'previewStart' });
    expect(state).toMatchObject({ startRequested: match, previewStarted: !match });
    checkMode();
    state = send(state, { type: 'perMinute', seat: 3, value: 8 });
    expect(state.models[3]?.grant).toBeNull();
    checkMode();
  });

  it.each(['preview', 'match'] as const)('rejects mixed %s imports before clearing any grant, including on unrelated edits', scope => {
    const match = scope === 'match';
    const other = match ? 'preview' : 'match';
    const issuer = match ? server : preview;
    let state = createLobby(rules, scope);
    for (const id of [3, 4, 5]) state = send(state, match ? grant(id) : simulate(id), issuer);
    state = send(send(state, ready(1)), ready(2), guest);
    const payload = JSON.parse(JSON.stringify(state));
    expect(loadLobby(payload, other, rules)).toBeUndefined();
    const imported = loadLobby(payload, scope, rules)!;
    expect(imported).toMatchObject({ scope, ready: [], models: { 4: { grant: null } } });
    expect(Object.isFrozen(imported)).toBe(true);
    payload.models[4].grant = match ? 'preview-simulation' : 'server-match-grant';
    expect(loadLobby(payload, scope, rules)).toBeUndefined();
    expect(lobbyAccess(payload, host, rules)).toMatchObject({
      canEdit: false, canStart: false, canPreviewStart: false, errors: ['Lobby authorization does not match its mode.'],
    });
    const actions: LobbyAction[] = [
      { type: 'authorization', seat: 4, grant: null }, { type: 'simulateGrant', seat: 4, grant: null },
      grant(4), simulate(4), { type: 'status', seat: 3, phase: 'failed', remaining: 0 },
      { type: 'perMinute', seat: 4, value: 8 }, { type: 'controller', seat: 4, value: { kind: 'human' } },
      { type: 'map', value: 'islands' }, { type: 'ready', seat: 1, value: false }, { type: 'disconnect', seat: 1 },
      start, { type: 'previewStart' },
    ];
    for (const action of actions) {
      for (const actor of actors) expect(send(payload, action, actor)).toBe(payload);
    }
  });

  it('never promotes even an all-human preview into a real launch', () => {
    const humanRules = { ...rules, enabledModels: [] };
    let s = createLobby(humanRules, 'preview');
    for (const { id } of s.seats) s = reduceLobby(s, { role: 'guest', seat: id }, ready(id), humanRules);
    expect(lobbyAccess(s, host, humanRules)).toMatchObject({ canStart: false, canPreviewStart: true });
    expect(reduceLobby(s, host, start, humanRules)).toBe(s);
  });

  const edits: Extract<LobbyAction, { value: unknown }>[] = [
    { type: 'map', value: 'islands' }, { type: 'seed', value: MAX_MAP_SEED }, { type: 'mode', value: 'regicide' },
    { type: 'wonderVictory', value: true }, { type: 'populationLimit', value: 500 },
    { type: 'civ', seat: 2, value: 'inca' }, { type: 'team', seat: 3, value: 5 }, { type: 'color', seat: 2, value: 8 },
    { type: 'controller', seat: 3, value: model(1) }, { type: 'inFlight', seat: 4, value: 2 }, { type: 'perMinute', seat: 4, value: 8 },
  ];
  it.each(edits)('only the host can edit $type, clearing all readiness and any pending start', action => {
    const s = send(prepared(), start);
    expect(send(s, action, guest)).toBe(s);
    expect(send(s, action, server)).toBe(s);
    const next = send(s, action);
    expect(next).toMatchObject({ ready: [], startRequested: false });
    expect(s.ready).toEqual([1, 2]);
    expect(send(next, action)).toBe(next);
    if ('seat' in action) {
      const target = action.type === 'inFlight' || action.type === 'perMinute' ? next.models[action.seat] : next.seats[action.seat - 1];
      expect(target).toMatchObject({ [action.type]: action.value });
    } else expect(next.settings).toMatchObject({ [action.type]: action.value });
  });

  it('revokes only the changed model grant on identity or cap edits and drops telemetry', () => {
    const s = send(prepared(), { type: 'status', seat: 3, phase: 'received', remaining: 3 }, server);
    expect(s.models[3]).toMatchObject({ grant: 'server-match-grant', phase: 'received', remaining: 3 });
    for (const edit of [{ type: 'controller', seat: 3, value: model(1) },
      { type: 'perMinute', seat: 3, value: 12 }, { type: 'inFlight', seat: 3, value: 3 }] as const) {
      const next = send(s, edit);
      expect(lobbyAccess(next, host, rules).unauthorized).toEqual([3]);
      expect(next.models[3]?.phase).toBeUndefined();
      expect(next.models[3]?.remaining).toBeUndefined();
    }
    const capped = send(s, { type: 'perMinute', seat: 3, value: 1 });
    expect(send(capped, { type: 'controller', seat: 3, value: model(2) }).models[3]?.perMinute).toBe(1);
  });

  it('allows a model even in slot 1 and requires new human Ready after changing back', () => {
    const human = { kind: 'human' } as const;
    const s = send(prepared(), { type: 'controller', seat: 1, value: model(2) });
    expect(send(s, ready(1))).toBe(s);
    const all = send(s, { type: 'controller', seat: 2, value: model(0) });
    expect(lobbyAccess(all, host, rules).errors).toContain('a roster needs at least one human-commanded seat');
    const back = send(all, { type: 'controller', seat: 1, value: human });
    expect(back.models[1]).toBeUndefined();
    expect(lobbyAccess(back, host, rules)).toMatchObject({ errors: [], waiting: [1], unauthorized: [2] });
  });

  it('never accepts duplicate colours, unknown choices, out-of-range limits or wrong variants', () => {
    const s = prepared();
    for (const action of [
      { type: 'team', seat: 1, value: 6 }, { type: 'color', seat: 1, value: 3 },
      { type: 'civ', seat: 1, value: 'unknown' }, { type: 'civ', seat: 0, value: 'inca' },
      { type: 'controller', seat: 3, value: { ...model(1), providerID: 'two' } },
      { type: 'inFlight', seat: 3, value: 0 }, { type: 'perMinute', seat: 3, value: -1 },
      { type: 'map', value: 'unknown' }, { type: 'populationLimit', value: 99 },
    ] satisfies LobbyAction[]) expect(send(s, action)).toBe(s);
  });

  it('revalidates the current policy, the three-to-five seat range and opposing teams at start', () => {
    const s = prepared();
    expect(reduceLobby(s, host, start, { ...rules, enabledModels: [] })).toBe(s);
    // Within the 3..5 bounds a four-seat co-op draft starts cleanly (#316).
    const four = { ...s, seats: s.seats.slice(0, 4) };
    expect(parseArmyRoster({ seats: four.seats }, rules).ok).toBe(true);
    expect(send(four, start).startRequested).toBe(true);
    // Two seats is below the household 3..5 room range.
    const fewer = { ...s, seats: s.seats.slice(0, 2), models: {} };
    expect(parseArmyRoster({ seats: fewer.seats }, rules).ok).toBe(false);
    expect(send(fewer, start)).toBe(fewer);
    expect(lobbyAccess(fewer, host, rules).errors).toContain('Three to 5 army seats are required.');
    const oneTeam = { ...s, seats: s.seats.map(seat => ({ ...seat, team: 1 })) };
    expect(send(oneTeam, start)).toBe(oneTeam);
    expect(lobbyAccess(oneTeam, host, rules).errors).toContain('a roster needs at least two teams across its seats');
  });

  it('blocks invalid seeds during entry and clears readiness again on Random', () => {
    for (const value of [0, -1, 2.5, MAX_MAP_SEED + 1]) {
      const s = send(send(send(prepared(), { type: 'seed', value }), ready(1)), ready(2), guest);
      expect(send(s, start)).toBe(s);
      expect(send(s, { type: 'seed', value: 'random' })).toMatchObject({ settings: { seed: 'random' }, ready: [] });
    }
  });

  it('keeps a failed model idle with no raw reason, substitution or trust in client reports', () => {
    const s = prepared();
    const failure = { type: 'status', seat: 4, phase: 'failed', remaining: 0, reason: 'private detail' } as const;
    expect(send(s, failure, guest)).toBe(s);
    expect(send(s, failure)).toBe(s);
    const failed = send(s, failure, server);
    expect(failed.seats[3].controller).toEqual(model(1));
    expect(failed.models[4]).toMatchObject({ grant: null, phase: 'failed', remaining: 0 });
    expect(JSON.stringify(failed)).not.toContain(failure.reason);
    expect(send(failed, start)).toBe(failed);
  });
});

describe('variable household seat counts (2v1, 2v2, 2v3)', () => {
  it.each([[3, 1], [4, 2], [5, 3]])('creates a %i-seat room with two humans on team 1 and %i opposing seat(s)', (count, opponents) => {
    const state = createLobby({ ...rules, enabledModels: rules.enabledModels.slice(0, opponents) }, 'match', count);
    expect(state.seats).toHaveLength(count);
    expect(state.seats.map(seat => seat.team)).toEqual([1, 1, ...Array(opponents).fill(2)]);
    expect(state.seats.slice(0, 2).every(seat => seat.controller.kind === 'human')).toBe(true);
    expect(state.seats.slice(2).every(seat => seat.controller.kind === 'live-model')).toBe(true);
    expect(Object.keys(state.models).map(Number)).toEqual(state.seats.slice(2).map(seat => seat.id));
    expect(lobbyAccess(state, host, rules).errors).toEqual([]);
  });

  it('keeps the default at five seats and refuses a count outside 3 to 5', () => {
    expect(createLobby(rules).seats).toHaveLength(5);
    for (const count of [0, 1, 2, 6, 2.5, Number.NaN]) {
      expect(() => createLobby(rules, 'match', count)).toThrow(/army seats/);
    }
  });

  it('starts a three-seat 2v1 room only after both humans are ready and the model is granted', () => {
    const roomRules = { ...rules, enabledModels: rules.enabledModels.slice(0, 1) };
    const dispatch = (s: LobbyState, a: LobbyAction, who: LobbyActor = host) => reduceLobby(s, who, a, roomRules);
    let s = createLobby(roomRules, 'match', 3);
    expect(dispatch(s, start)).toBe(s);
    s = dispatch(dispatch(s, ready(1)), ready(2), guest);
    expect(dispatch(s, start)).toBe(s);
    s = dispatch(s, grant(3), server);
    expect(dispatch(s, start).startRequested).toBe(true);
  });

  it('loads a saved three-seat draft and rejects sizes outside 3 to 5', () => {
    const state = createLobby({ ...rules, enabledModels: rules.enabledModels.slice(0, 1) }, 'match', 3);
    expect(loadLobby(JSON.parse(JSON.stringify(state)), 'match', { ...rules, enabledModels: rules.enabledModels.slice(0, 1) })?.seats).toHaveLength(3);
    const two = { ...state, seats: state.seats.slice(0, 2), models: {} };
    expect(loadLobby(JSON.parse(JSON.stringify(two)), 'match', rules)).toBeUndefined();
  });
});
