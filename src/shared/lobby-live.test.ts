/**
 * Real-WebSocket coverage for the opt-in private live lobby host (#380).
 * Every model seat here is a scripted fixture: no provider, no model call.
 */
import { request } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import type { Strategy } from '../headless/runner';
import { ARMY_DISABLED_SETTINGS, createArmyGame } from '../sim/army-scenario';
import { FALLBACK_RULES } from '../sim/data';
import { applyCommand, stepGame } from '../sim/game';
import type { Command, PlayerId } from '../sim/types';
import { ArmyMatch } from './army-match';
import { parseArmyRoster, type RosterRules } from './army-roster';
import { synchronizationHash } from './checksum';
import {
  LIVE_REFUSALS, liveResult, startPrivateLobbyHost,
  type AuthorizedModelSeat, type PrivateLobbyHost, type PrivateLobbyHostOptions,
} from './lobby-live';
import { LOBBY_LIVE_PATH, LOBBY_LIVE_REFUSED, LOBBY_LIVE_REPLACED, type LiveServerMessage } from './lobby-live-protocol';
import { createLobbyRoom, LOBBY_ROOM_ERRORS } from './lobby-room';

const ORIGIN = 'http://127.0.0.1:5999';
const civ = FALLBACK_RULES.civilization.key;
const refs = [
  { providerID: 'lab-fixture', id: 'scripted-a' },
  { providerID: 'lab-fixture', id: 'scripted-b' },
  { providerID: 'lab-fixture', id: 'scripted-c' },
];
/** Default lobby: seats 1 and 2 human on team 1, seats 3 to 5 models on team 2. */
const rules: RosterRules = { availableCivs: [civ], enabledModels: refs };
const idle = (): Strategy => ({ decide: () => [] });
const fixtures = (create: (seat: number) => Strategy = idle): Record<number, AuthorizedModelSeat> =>
  Object.fromEntries(refs.map((ref, index) =>
    [index + 3, { ref, inFlight: 1, perMinute: 4, createStrategy: () => create(index + 3) }]));

type Of<T extends LiveServerMessage['type']> = Extract<LiveServerMessage, { type: T }>;

class Client {
  readonly messages: LiveServerMessage[] = [];
  readonly raw: string[] = [];
  closed?: number;
  private wake: (() => void)[] = [];
  constructor(readonly ws: WebSocket) {
    ws.on('message', data => {
      const text = data.toString();
      this.raw.push(text);
      this.messages.push(JSON.parse(text) as LiveServerMessage);
      this.notify();
    });
    ws.on('close', code => { this.closed = code; this.notify(); });
    ws.on('error', () => undefined);
  }
  private notify() { for (const wake of this.wake.splice(0)) wake(); }
  send(message: unknown) { this.ws.send(typeof message === 'string' ? message : JSON.stringify(message)); }
  all<T extends LiveServerMessage['type']>(type: T): Of<T>[] {
    return this.messages.filter((message): message is Of<T> => message.type === type);
  }
  last<T extends LiveServerMessage['type']>(type: T): Of<T> | undefined {
    const found = this.all(type);
    return found[found.length - 1];
  }
  async until<T>(pick: () => T | undefined | false | null, ms = 15_000): Promise<T> {
    const deadline = Date.now() + ms;
    for (;;) {
      const value = pick();
      if (value) return value;
      if (Date.now() > deadline) throw new Error('timed out waiting for the host');
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, 40);
        this.wake.push(() => { clearTimeout(timer); resolve(); });
      });
    }
  }
  ready() { return this.last('lobby')?.snapshot.lobby.ready ?? []; }
  refusals() { return this.all('refused').map(message => message.reason); }
}

const hosts: PrivateLobbyHost[] = [];
const clients: Client[] = [];
afterEach(async () => {
  for (const client of clients.splice(0)) client.ws.terminate();
  for (const host of hosts.splice(0)) await host.close();
});

async function start(overrides: Partial<PrivateLobbyHostOptions> = {}) {
  const host = await startPrivateLobbyHost({ rules, allowedOrigins: [ORIGIN], speed: 10, viewIntervalMs: 25,
    models: fixtures(), ...overrides });
  hosts.push(host);
  return host;
}

function open(host: PrivateLobbyHost): Promise<Client> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${host.port}${LOBBY_LIVE_PATH}`, { origin: ORIGIN });
    const client = new Client(ws);
    clients.push(client);
    ws.once('open', () => resolve(client));
    ws.once('error', reject);
  });
}

/** Raw upgrade attempt: 101 when admitted, otherwise the refusal status. */
function upgrade(port: number, { path = LOBBY_LIVE_PATH, origin, hostHeader }: { path?: string; origin?: string; hostHeader?: string }): Promise<number> {
  return new Promise((resolve, reject) => {
    const attempt = request({ host: '127.0.0.1', port, path, headers: {
      Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13',
      'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
      ...(origin ? { Origin: origin } : {}), ...(hostHeader ? { Host: hostHeader } : {}),
    } });
    attempt.on('response', response => { response.resume(); resolve(response.statusCode ?? 0); });
    attempt.on('upgrade', (_response, socket) => { socket.destroy(); resolve(101); });
    attempt.on('error', reject);
    attempt.end();
  });
}

async function asHost(host: PrivateLobbyHost) {
  const client = await open(host);
  client.send({ type: 'hello', room: host.roomId, as: 'host', token: host.hostToken });
  await client.until(() => client.last('welcome'));
  return client;
}

async function asGuest(host: PrivateLobbyHost) {
  const client = await open(host);
  client.send({ type: 'hello', room: host.roomId, as: 'guest', invite: host.inviteToken });
  const welcome = await client.until(() => client.last('welcome'));
  return { client, seat: welcome.seat, token: welcome.reconnectToken! };
}

const lobby = (client: Client, action: unknown) => client.send({ type: 'lobby', action });
const ready = (client: Client, seat: number, value = true) => lobby(client, { type: 'ready', seat, value });

async function launched(overrides: Partial<PrivateLobbyHostOptions> = {}) {
  const host = await start(overrides);
  const h = await asHost(host);
  const g = await asGuest(host);
  ready(h, 1);
  ready(g.client, g.seat);
  await h.until(() => h.ready().length === 2);
  lobby(h, { type: 'start' });
  await h.until(() => h.last('launched'));
  await g.client.until(() => g.client.last('launched'));
  return { host, h, g };
}

/** Order one own villager away from its town centre and wait for it to move. */
async function moveOwnVillager(client: Client, seat: number, pick?: number) {
  const first = await client.until(() => client.last('view'));
  const unit = first.view.entities.find(entity => entity.owner === seat
    && (pick === undefined ? entity.kind === 'villager' : entity.id === pick))!;
  const centre = first.view.entities.find(entity => entity.owner === seat && entity.kind === 'town-center')!;
  let dx = unit.x - centre.x, dy = unit.y - centre.y;
  if (!dx && !dy) dx = 1;
  const length = Math.hypot(dx, dy);
  const target = { x: unit.x + dx / length * 4, y: unit.y + dy / length * 4 };
  client.send({ type: 'command', command: { kind: 'order', player: seat, entityIds: [unit.id], target } });
  const moved = await client.until(() => {
    const now = client.last('view')!.view.entities.find(entity => entity.id === unit.id);
    return now && Math.hypot(now.x - unit.x, now.y - unit.y) > 1 ? now : undefined;
  });
  return { unit, moved, ticks: client.last('view')!.tick - first.tick };
}

/** The entity sits at exactly one position in every view across `ticks` ticks. */
async function holdsStill(observer: Client, id: number, ticks: number) {
  const from = observer.all('view').length;
  const start = observer.last('view')!;
  const origin = start.view.entities.find(entity => entity.id === id)!;
  await observer.until(() => observer.last('view')!.tick >= start.tick + ticks);
  const seen = observer.all('view').slice(from);
  expect(seen.length).toBeGreaterThan(1);
  for (const message of seen) {
    const now = message.view.entities.find(entity => entity.id === id);
    expect(now && [now.x, now.y]).toEqual([origin.x, origin.y]);
  }
}

const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

describe('private live lobby host', () => {
  it('admits only the exact loopback path, Host and Origin, and only valid credentials', async () => {
    const host = await start();
    expect(await upgrade(host.port, { origin: ORIGIN })).toBe(101);
    expect(await upgrade(host.port, {})).toBe(403);
    expect(await upgrade(host.port, { origin: 'http://127.0.0.1:5173' })).toBe(403);
    expect(await upgrade(host.port, { origin: ORIGIN, hostHeader: `evil.example:${host.port}` })).toBe(403);
    expect(await upgrade(host.port, { origin: ORIGIN, path: `${LOBBY_LIVE_PATH}?token=${'0'.repeat(64)}` })).toBe(403);
    expect(await upgrade(host.port, { origin: ORIGIN, path: '/__match/socket' })).toBe(403);
    const plain = await fetch(`http://127.0.0.1:${host.port}/`);
    expect(plain.status).toBe(404);
    await expect(startPrivateLobbyHost({ rules, allowedOrigins: [] })).rejects.toThrow();

    // A lobby action before hello closes that socket.
    const silent = await open(host);
    lobby(silent, { type: 'ready', seat: 1, value: true });
    await silent.until(() => silent.closed);
    expect(silent.closed).toBe(LOBBY_LIVE_REFUSED);

    const attempts: Record<string, unknown>[] = [
      { type: 'hello', room: host.roomId, as: 'host', token: 'f'.repeat(64) },
      { type: 'hello', room: host.roomId, as: 'guest', invite: 'f'.repeat(64) },
      { type: 'hello', room: 'f'.repeat(16), as: 'host', token: host.hostToken },
      // The host credential is not a guest credential, nor an invitation.
      { type: 'hello', room: host.roomId, as: 'guest', token: host.hostToken },
      { type: 'hello', room: host.roomId, as: 'guest', invite: host.hostToken },
      { type: 'hello', room: host.roomId, as: 'host', invite: host.inviteToken },
    ];
    for (const attempt of attempts) {
      const client = await open(host);
      client.send(attempt);
      await client.until(() => client.closed);
      expect(client.closed).toBe(LOBBY_LIVE_REFUSED);
      expect(client.refusals()).toEqual([LOBBY_ROOM_ERRORS['invalid-token']]);
      expect(client.all('welcome')).toEqual([]);
    }
    expect(host.status()).toMatchObject({ phase: 'lobby', launches: 0, tick: undefined, running: false, connectedSeats: [] });
  });

  it('keeps host and guest permissions, resets readiness, and launches exactly once', async () => {
    const host = await start();
    const h = await asHost(host);
    expect(h.last('welcome')).toMatchObject({ role: 'host', seat: 1 });
    expect(h.last('welcome')!.reconnectToken).toBeUndefined();
    const g = await asGuest(host);
    expect(g.seat).toBe(2);
    await h.until(() => h.last('lobby')?.snapshot.seats.find(seat => seat.seat === 2)?.connected);
    // The injected fixtures are the only grant source, and they are granted.
    const models = h.last('lobby')!.snapshot.lobby.models;
    expect([3, 4, 5].map(seat => models[seat]?.grant)).toEqual(['server-match-grant', 'server-match-grant', 'server-match-grant']);

    // No open human seat is left: models hold 3 to 5.
    const extra = await open(host);
    extra.send({ type: 'hello', room: host.roomId, as: 'guest', invite: host.inviteToken });
    await extra.until(() => extra.closed);
    expect(extra.refusals()).toEqual([LOBBY_ROOM_ERRORS['no-open-seat']]);

    // A guest is read-only except for their own Ready.
    lobby(g.client, { type: 'map', value: 'black-forest' });
    lobby(g.client, { type: 'ready', seat: 1, value: true });
    lobby(g.client, { type: 'start' });
    lobby(g.client, { type: 'authorization', seat: 3, grant: 'server-match-grant' });
    await g.client.until(() => g.client.refusals().length === 4);
    expect(new Set(g.client.refusals())).toEqual(new Set([LOBBY_ROOM_ERRORS['unauthorized-action']]));
    expect(h.last('lobby')!.snapshot.lobby.settings.map).toBe('arabia');

    // Disconnect clears readiness and keeps the seat for the same credential.
    ready(g.client, 2);
    await h.until(() => h.ready().includes(2));
    g.client.ws.close();
    await h.until(() => h.last('lobby')!.snapshot.seats.find(seat => seat.seat === 2)?.connected === false);
    expect(h.ready()).toEqual([]);
    const back = await open(host);
    back.send({ type: 'hello', room: host.roomId, as: 'guest', token: g.token });
    expect((await back.until(() => back.last('welcome'))).seat).toBe(2);

    // Regicide is a valid lobby mode but not an army match: Start is refused
    // before it is consumed, and both Ready flags survive the refusal.
    lobby(h, { type: 'mode', value: 'regicide' });
    await h.until(() => h.last('lobby')!.snapshot.lobby.settings.mode === 'regicide');
    expect(h.last('lobby')!.blockers).toEqual([ARMY_DISABLED_SETTINGS.regicide]);
    ready(h, 1);
    ready(back, 2);
    await h.until(() => h.ready().length === 2);
    lobby(h, { type: 'start' });
    await h.until(() => h.refusals().includes(ARMY_DISABLED_SETTINGS.regicide));
    expect(host.status()).toMatchObject({ phase: 'lobby', launches: 0, tick: undefined, running: false });
    ready(h, 1, false);
    await h.until(() => h.ready().length === 1);
    expect(h.ready()).toEqual([2]);
    expect(h.last('lobby')!.snapshot.lobby.startRequested).toBe(false);

    // Editing settings clears every Ready; a supported draft then launches once.
    lobby(h, { type: 'mode', value: 'random-map' });
    await h.until(() => h.last('lobby')!.snapshot.lobby.settings.mode === 'random-map');
    expect(h.ready()).toEqual([]);
    lobby(h, { type: 'start' });
    await h.until(() => h.refusals().includes(LIVE_REFUSALS.notReady));
    ready(h, 1);
    ready(back, 2);
    await h.until(() => h.ready().length === 2);
    lobby(h, { type: 'start' });
    lobby(h, { type: 'start' });
    await h.until(() => h.refusals().includes(LOBBY_ROOM_ERRORS['room-launched']));
    await back.until(() => back.last('launched'));
    expect(h.all('launched')).toHaveLength(1);
    expect(back.all('launched')).toHaveLength(1);
    expect(host.status()).toMatchObject({ phase: 'launched', launches: 1 });
    expect(h.last('launched')!.launch.seats.map(seat => [seat.id, seat.team, seat.color, seat.controller])).toEqual([
      [1, 1, 1, 'human'], [2, 1, 2, 'human'], [3, 2, 3, 'live-model'], [4, 2, 4, 'live-model'], [5, 2, 5, 'live-model']]);

    // No fresh join after launch.
    const late = await open(host);
    late.send({ type: 'hello', room: host.roomId, as: 'guest', invite: host.inviteToken });
    await late.until(() => late.closed);
    expect(late.refusals()).toEqual([LOBBY_ROOM_ERRORS['room-launched']]);
  });

  it('never grants a model seat the process did not pre-authorize exactly', async () => {
    const bare = await start({ models: undefined });
    const h = await asHost(bare);
    const g = await asGuest(bare);
    const grants = (client: Client) => [3, 4, 5].map(seat => client.last('lobby')!.snapshot.lobby.models[seat]?.grant ?? null);
    ready(h, 1);
    ready(g.client, g.seat);
    await h.until(() => h.ready().length === 2);
    expect(grants(h)).toEqual([null, null, null]);
    expect(h.last('lobby')!.blockers).toEqual([LIVE_REFUSALS.model]);
    lobby(h, { type: 'start' });
    await h.until(() => h.refusals().includes(LIVE_REFUSALS.model));
    expect(bare.status()).toMatchObject({ phase: 'lobby', launches: 0 });
    expect(h.ready()).toEqual([1, 2]);

    // A changed limit or model no longer matches the authorization.
    const exact = await start();
    const owner = await asHost(exact);
    await owner.until(() => owner.last('lobby'));
    expect(grants(owner)).toEqual(['server-match-grant', 'server-match-grant', 'server-match-grant']);
    lobby(owner, { type: 'perMinute', seat: 3, value: 8 });
    await owner.until(() => owner.last('lobby')!.snapshot.lobby.models[3]?.perMinute === 8);
    expect(grants(owner)).toEqual([null, 'server-match-grant', 'server-match-grant']);
    lobby(owner, { type: 'controller', seat: 4, value: { kind: 'live-model', ...refs[0] } });
    await owner.until(() => owner.last('lobby')!.snapshot.lobby.models[4]?.grant === null);
    lobby(owner, { type: 'perMinute', seat: 3, value: 4 });
    await owner.until(() => owner.last('lobby')!.snapshot.lobby.models[3]?.perMinute === 4);
    expect(grants(owner)).toEqual(['server-match-grant', null, 'server-match-grant']);
  });

  it('runs one match: movement, cross-seat denial, fog, and same-seat reload', async () => {
    const { host, h, g } = await launched();
    const first = await h.until(() => h.last('view'));
    // Fog: nothing of the enemy team is visible at the start, most of the
    // board is unexplored, and only this seat's own observation arrives.
    expect(first.view.player).toBe(1);
    expect(first.view.entities.some(entity => [3, 4, 5].includes(entity.owner))).toBe(false);
    expect(first.view.explored!.some(row => row.includes('0'))).toBe(true);
    expect((await g.client.until(() => g.client.last('view'))).view.player).toBe(2);
    await h.until(() => h.last('view')!.tick > first.tick + 5);

    // Valid owner first. The ticks this real move needed set the span that
    // every denial below must hold still for.
    const { unit, moved, ticks } = await moveOwnVillager(h, 1);
    expect(h.all('rejected')).toEqual([]);
    expect(ticks).toBeGreaterThan(0);
    const span = ticks * 2;

    // A second host villager that nobody has ordered: idle before any forgery.
    const idleUnit = h.last('view')!.view.entities.find(entity =>
      entity.owner === 1 && entity.kind === 'villager' && entity.id !== unit.id)!;
    const target = { x: idleUnit.x + 3, y: idleUnit.y + 3 };
    await holdsStill(h, idleUnit.id, span);
    const stock = () => {
      const { food, wood, gold, stone } = g.client.last('view')!.view;
      return { food, wood, gold, stone };
    };
    const resources = stock();

    /** One forged command from the guest: exactly one refusal with exactly
     * this reason, and the host's idle unit stays put for the whole span. */
    const denied = async (command: unknown, reason: string) => {
      const before = g.client.all('rejected').length;
      g.client.send({ type: 'command', command });
      await g.client.until(() => g.client.all('rejected').length > before);
      await holdsStill(h, idleUnit.id, span);
      expect(g.client.all('rejected').slice(before).map(message => message.reason)).toEqual([reason]);
    };
    // Forged seat: the guest names the host's seat.
    await denied({ kind: 'order', player: 1, entityIds: [idleUnit.id], target }, 'this order belongs to another seat');
    // Forged unit: the guest's own seat with the allied host unit's id.
    await denied({ kind: 'order', player: 2, entityIds: [idleUnit.id], target }, 'no owned units matched');
    await denied({ kind: 'delete', player: 2, entityIds: [idleUnit.id] }, 'nothing of yours was named');
    // Malformed, and a command the schema does not list.
    await denied('cheat-resources', 'Invalid command');
    await denied({ kind: 'cheat-resources', player: 2 }, 'Invalid command');
    expect(stock()).toEqual(resources);
    expect(h.all('rejected')).toEqual([]);

    // The same idle unit moves for its real owner, and the guest moves its own.
    await moveOwnVillager(h, 1, idleUnit.id);
    expect(h.all('rejected')).toEqual([]);
    await moveOwnVillager(g.client, 2);

    // A second socket with the same credential displaces the first; the stale
    // close does not disconnect the seat.
    const takeover = await open(host);
    takeover.send({ type: 'hello', room: host.roomId, as: 'host', token: host.hostToken });
    await h.until(() => h.closed);
    expect(h.closed).toBe(LOBBY_LIVE_REPLACED);
    await takeover.until(() => takeover.last('view'));
    await pause(120);
    expect(host.status().connectedSeats).toEqual([1, 2]);

    // Reload: both sockets go away, the match stops ticking, and the same
    // credentials rejoin the same running game on the same seats.
    const before = takeover.last('view')!.tick;
    takeover.ws.close();
    g.client.ws.close();
    await takeover.until(() => takeover.closed);
    await g.client.until(() => g.client.closed);
    await pause(100);
    expect(host.status()).toMatchObject({ running: false, connectedSeats: [], launches: 1 });
    const frozen = host.status().tick!;
    await pause(200);
    expect(host.status().tick).toBe(frozen);
    expect(frozen).toBeGreaterThanOrEqual(before);

    const reload = await asHost(host);
    expect(reload.last('welcome')).toMatchObject({ role: 'host', seat: 1 });
    await reload.until(() => reload.last('launched'));
    const resumed = await reload.until(() => reload.last('view'));
    expect(resumed.tick).toBeGreaterThanOrEqual(frozen);
    expect(resumed.view.explored).toBeDefined();
    const same = resumed.view.entities.find(entity => entity.id === unit.id)!;
    expect(Math.hypot(same.x - unit.x, same.y - unit.y)).toBeGreaterThan(1);
    expect(Math.hypot(same.x - moved.x, same.y - moved.y)).toBeLessThan(6);
    await reload.until(() => reload.last('view')!.tick > frozen + 5);
    const guestAgain = await open(host);
    guestAgain.send({ type: 'hello', room: host.roomId, as: 'guest', token: g.token });
    expect((await guestAgain.until(() => guestAgain.last('welcome'))).seat).toBe(2);
    expect((await guestAgain.until(() => guestAgain.last('view'))).view.player).toBe(2);
    expect(host.status().launches).toBe(1);

    // No credential or authoritative field crosses the wire.
    const secrets = [host.hostToken, host.inviteToken, g.token];
    for (const client of [h, takeover, reload]) {
      expect(secrets.filter(secret => client.raw.some(text => text.includes(secret)))).toEqual([]);
    }
    for (const client of [g.client, guestAgain]) {
      expect([host.hostToken, host.inviteToken].filter(secret => client.raw.some(text => text.includes(secret)))).toEqual([]);
    }
    expect(g.client.raw.filter(text => text.includes(g.token))).toHaveLength(1);
    expect(guestAgain.raw.some(text => text.includes(g.token))).toBe(false);
    for (const client of [h, g.client, reload]) {
      const keys = new Set(client.all('view').flatMap(message => Object.keys(message.view)));
      for (const hidden of ['seed', 'rules', 'visibility', 'players', 'armies', 'nextId']) expect(keys.has(hidden)).toBe(false);
      expect(JSON.stringify(client.all('launched'))).not.toContain('seed');
    }
  });

  it('keeps playing when a model fixture or one socket fails', async () => {
    const decided: number[] = [];
    const { host, h } = await launched({ decisionIntervalTicks: 1, models: {
      ...fixtures(seat => ({ decide: () => { decided.push(seat); if (seat === 5) throw new Error('fixture failure'); return []; } })),
      4: { ref: refs[1], inFlight: 1, perMinute: 4, createStrategy: () => { throw new Error('fixture factory failure'); } },
    } });
    const noisy = await open(host);
    noisy.send('not json');
    await noisy.until(() => noisy.closed);
    expect(noisy.closed).toBe(LOBBY_LIVE_REFUSED);
    const broken = await open(host);
    broken.send({ type: 'hello', room: host.roomId, as: 'host', token: host.hostToken, invite: host.inviteToken });
    await broken.until(() => broken.last('welcome'));
    await h.until(() => h.closed);
    broken.send({ type: 'unknown' });
    await broken.until(() => broken.closed);
    const again = await asHost(host);
    await again.until(() => decided.includes(3) && decided.includes(5));
    const tick = (await again.until(() => again.last('view'))).tick;
    await again.until(() => again.last('view')!.tick > tick + 10);
    await moveOwnVillager(again, 1);
    expect(host.status()).toMatchObject({ phase: 'launched', launches: 1, running: true });
    expect(again.refusals()).toEqual([]);
  });

  it('seats five real humans when the room is configured all-human', async () => {
    const host = await start({ rules: { availableCivs: [civ], enabledModels: [] }, models: undefined });
    const h = await asHost(host);
    const guests = [];
    for (let index = 0; index < 4; index++) guests.push(await asGuest(host));
    expect(guests.map(guest => guest.seat)).toEqual([2, 3, 4, 5]);
    expect(new Set(guests.map(guest => guest.token)).size).toBe(4);
    lobby(h, { type: 'map', value: 'black-forest' });
    lobby(h, { type: 'populationLimit', value: 75 });
    await h.until(() => h.last('lobby')?.snapshot.lobby.settings.populationLimit === 75);
    ready(h, 1);
    for (const guest of guests) ready(guest.client, guest.seat);
    await h.until(() => h.ready().length === 5);
    lobby(h, { type: 'start' });
    await h.until(() => h.last('launched'));
    expect(h.last('launched')!.launch).toMatchObject({ map: 'black-forest', populationLimit: 75 });
    for (const [index, guest] of guests.entries()) {
      const view = await guest.client.until(() => guest.client.last('view'));
      expect(view.view.player).toBe(index + 2);
      expect(view.view.populationLimit).toBe(75);
    }
    expect(host.status()).toMatchObject({ phase: 'launched', launches: 1, connectedSeats: [1, 2, 3, 4, 5] });
  });

  it('ends once on the authoritative result and stays ended', async () => {
    const decided: number[] = [];
    let created = 0, stopped = 0;
    const { host, h, g } = await launched({ decisionIntervalMs: 100, models: fixtures(seat => {
      created++;
      return { decide: () => { decided.push(seat); return []; }, stop: () => { stopped++; } };
    }) });
    await h.until(() => h.last('view'));
    await g.client.until(() => g.client.last('view'));
    await h.until(() => new Set(decided).size === 3);
    // Living owned entities only: a deleted sheep leaves a zero-HP harvestable
    // carcass with owner===seat that cannot be deleted again and does not block defeat.
    const everything = (view: Of<'view'>, seat: number) =>
      view.view.entities.filter(entity => entity.owner === seat && entity.hp > 0).map(entity => entity.id);

    // Conquest through the public command surface: seat 1 deletes all it owns.
    // Re-issue only if a nearby herdable flips ownership in the ticks between
    // the view snapshot and the WebSocket command arriving at 10x speed.
    // Its ally still stands, so the match is not over yet.
    const deleteAllOwned = async (client: Client, seat: number) => {
      let sent = '';
      await client.until(() => {
        const ids = everything(client.last('view')!, seat);
        if (!ids.length) return true;
        const key = ids.join(',');
        if (key !== sent) {
          sent = key;
          client.send({ type: 'command', command: { kind: 'delete', player: seat, entityIds: ids } });
        }
        return false;
      });
    };
    await deleteAllOwned(h, 1);
    expect(host.status()).toMatchObject({ ended: false, running: true });
    expect(h.all('ended')).toEqual([]);

    // Seat 2 follows: team 1 is gone and the result arrives in both browsers.
    await deleteAllOwned(g.client, 2);
    const end = await h.until(() => h.last('ended'));
    await g.client.until(() => g.client.last('ended'));
    expect(end.result).toEqual({ outcome: 'team-victory', team: 2, seats: [3, 4, 5] });
    expect(g.client.last('ended')).toEqual(end);
    expect(h.last('view')!.tick).toBe(end.tick);
    expect((h.last('view')!.view as { teamVictory?: unknown }).teamVictory).toEqual({ team: 2, seats: [3, 4, 5] });
    expect(host.status()).toMatchObject({ phase: 'launched', launches: 1, ended: true, running: false,
      tick: end.tick, result: end.result });

    // Controllers and the timer are stopped: no decision and no tick follows.
    expect(created).toBe(3);
    expect(stopped).toBe(3);
    const decisions = decided.length;
    await pause(350);
    expect(decided.length).toBe(decisions);
    expect(host.status().tick).toBe(end.tick);

    // Late commands are refused, and each socket was told exactly once.
    for (const [client, seat] of [[h, 1], [g.client, 2]] as const) {
      const before = client.all('rejected').length;
      client.send({ type: 'command', command: { kind: 'order', player: seat, entityIds: [1], target: { x: 5, y: 5 } } });
      await client.until(() => client.all('rejected').length > before);
      expect(client.all('rejected').slice(before).map(message => message.reason)).toEqual([LIVE_REFUSALS.over]);
      expect(client.all('ended')).toHaveLength(1);
    }

    // Reconnecting shows the same terminal state and restarts nothing.
    const again = await asHost(host);
    await again.until(() => again.last('ended'));
    expect(again.last('launched')).toBeDefined();
    expect(again.last('ended')).toEqual(end);
    again.send({ type: 'command', command: { kind: 'order', player: 1, entityIds: [1], target: { x: 5, y: 5 } } });
    await again.until(() => again.last('rejected'));
    expect(again.last('rejected')!.reason).toBe(LIVE_REFUSALS.over);
    await pause(150);
    expect(host.status()).toMatchObject({ launches: 1, ended: true, running: false, tick: end.tick });
    expect(decided.length).toBe(decisions);

    // The process-only record is enough to rebuild the terminal state, and
    // none of it reached a browser.
    const recording = host.recording()!;
    expect(recording).toMatchObject({ tick: end.tick, result: end.result,
      scenario: { map: 'arabia', mode: 'random-map', populationLimit: 200 } });
    expect(recording.launchSeats.map(seat => seat.id)).toEqual([1, 2, 3, 4, 5]);
    expect(recording.batches).toHaveLength(end.tick);
    expect(recording.batches.flatMap(batch => batch.commands).filter(command => command.kind === 'delete')
      .map(command => command.player)).toEqual([1, 2]);
    const replay = createArmyGame(recording.seed, FALLBACK_RULES, recording.launchSeats, recording.scenario);
    for (const batch of recording.batches) {
      for (const command of batch.commands) applyCommand(replay, command);
      stepGame(replay);
    }
    expect(recording.hash).toBe(synchronizationHash(replay));
    expect(liveResult(replay)).toEqual(end.result);
    for (const client of [h, g.client, again]) {
      // The lobby draft legitimately carries its own `seed` setting; here it
      // stayed unresolved. No other message may carry any recording field.
      expect(client.all('lobby').every(message => message.snapshot.lobby.settings.seed === 'random')).toBe(true);
      const others = JSON.stringify(client.messages.filter(message => message.type !== 'lobby'));
      expect(/"(batches|launchSeats|hash|seed)":/.test(others)).toBe(false);
      expect(/"(batches|launchSeats|hash)":/.test(client.raw.join('\n'))).toBe(false);
      expect(client.raw.some(text => text.includes(String(recording.seed)) && !text.includes('"type":"view"'))).toBe(false);
    }
  });

  it('maps every authoritative terminal state, draw included', () => {
    expect(liveResult({})).toBeUndefined();
    expect(liveResult({ draw: true })).toEqual({ outcome: 'draw' });
    expect(liveResult({ winner: 2 })).toEqual({ outcome: 'victory', winner: 2 });
    expect(liveResult({ teamVictory: { team: 1, seats: [1, 2] } })).toEqual({ outcome: 'team-victory', team: 1, seats: [1, 2] });

    // A real simultaneous elimination: every seat of an all-human army match
    // deletes everything it owns in one tick, and the sim itself calls a draw.
    const parsed = parseArmyRoster({ seats: [1, 2, 3, 4, 5].map(id =>
      ({ id, team: id <= 2 ? 1 : 2, color: id, civ, controller: { kind: 'human' as const } })) },
      { availableCivs: [civ], enabledModels: [] });
    if (!parsed.ok) throw new Error('fixture roster rejected');
    const match = new ArmyMatch({ roster: parsed.roster, createStrategy: idle, seed: 380 });
    expect(liveResult(match.state)).toBeUndefined();
    const refused: string[] = [];
    for (const seat of match.humanSeats) {
      const entityIds = match.state.entities.filter(entity => entity.owner === seat).map(entity => entity.id);
      match.submitHuman(seat, { kind: 'delete', player: seat, entityIds }, reason => refused.push(reason));
    }
    match.advance();
    expect(refused).toEqual([]);
    expect(match.state.draw).toBe(true);
    expect(liveResult(match.state)).toEqual({ outcome: 'draw' });
  });

  it('ends on a fatal internal error and never resumes', async () => {
    const broken = { ...FALLBACK_RULES };
    const { host, h, g } = await launched({ gameRules: broken });
    const first = await h.until(() => h.last('view'));
    await h.until(() => h.last('view')!.tick > first.tick + 5);
    // The test owns this rules object: breaking it makes the next tick throw
    // inside the simulation, with no hook in the host.
    (broken as { units: unknown }).units = new Proxy({}, { get() { throw new Error('fixture rules failure'); } });
    const end = await h.until(() => h.last('ended'));
    await g.client.until(() => g.client.last('ended'));
    expect(end.result).toEqual({ outcome: 'stopped' });
    expect(g.client.last('ended')).toEqual(end);
    expect(host.status()).toMatchObject({ ended: true, running: false, launches: 1, result: { outcome: 'stopped' } });
    const tick = host.status().tick;
    await pause(150);
    expect(host.status().tick).toBe(tick);

    // A reconnect is told the match stopped; it does not start ticking again.
    const again = await asHost(host);
    await again.until(() => again.last('ended'));
    expect(again.last('ended')).toEqual(end);
    again.send({ type: 'command', command: { kind: 'order', player: 1, entityIds: [1], target: { x: 5, y: 5 } } });
    await again.until(() => again.last('rejected'));
    expect(again.last('rejected')!.reason).toBe(LIVE_REFUSALS.over);
    await pause(150);
    expect(host.status()).toMatchObject({ ended: true, running: false, tick });
    expect(h.all('ended')).toHaveLength(1);
    expect(g.client.all('ended')).toHaveLength(1);
  });

  it('rolls a failed startup back and lets the host retry', async () => {
    // Room level: a throwing startup callback does not consume Start.
    const { room, host: owner, inviteToken } = createLobbyRoom(rules);
    const admitted = room.admitGuest(inviteToken);
    if (!admitted.ok) throw new Error(admitted.error);
    for (const seat of [3, 4, 5]) room.authorizeModel(seat, true);
    room.dispatch(owner.sessionToken, { type: 'ready', seat: 1, value: true });
    room.dispatch(admitted.value.reconnectToken, { type: 'ready', seat: 2, value: true });
    expect(room.dispatch(owner.sessionToken, { type: 'start' }, () => { throw new Error('fixture startup failure'); }))
      .toEqual({ ok: false, error: 'launch-refused' });
    expect(room.phase).toBe('lobby');
    expect(room.currentLaunch).toBeUndefined();
    expect(room.snapshot().lobby).toMatchObject({ ready: [1, 2], startRequested: false });
    let handed = 0;
    const retried = room.dispatch(owner.sessionToken, { type: 'start' }, () => { handed++; });
    expect(retried.ok && retried.value.launch).toBeTruthy();
    expect(handed).toBe(1);
    expect(room.phase).toBe('launched');

    // Host level, over sockets: these rules cannot deal the board, so building
    // the match throws inside the startup transaction.
    const fragile = { ...FALLBACK_RULES, nodes: {} as typeof FALLBACK_RULES.nodes };
    const host = await start({ gameRules: fragile });
    const h = await asHost(host);
    const g = await asGuest(host);
    ready(h, 1);
    ready(g.client, g.seat);
    await h.until(() => h.ready().length === 2);
    const seen = h.all('lobby').length;
    lobby(h, { type: 'start' });
    await h.until(() => h.refusals().includes(LOBBY_ROOM_ERRORS['launch-refused']));
    await h.until(() => h.all('lobby').length > seen);
    expect(host.status()).toMatchObject({ phase: 'lobby', launches: 0, tick: undefined, running: false, ended: false });
    expect(h.last('lobby')!.snapshot).toMatchObject({ phase: 'lobby', lobby: { ready: [1, 2], startRequested: false } });
    expect(h.all('launched')).toEqual([]);
    expect(host.recording()).toBeUndefined();

    // With the rules repaired the same Ready flags launch on the next Start.
    fragile.nodes = FALLBACK_RULES.nodes;
    lobby(h, { type: 'start' });
    await h.until(() => h.last('launched'));
    await g.client.until(() => g.client.last('view'));
    expect(host.status()).toMatchObject({ phase: 'launched', launches: 1, ended: false });
  });

  it('holds model seats to their granted rate and one decision in flight', async () => {
    const granted: Record<number, number> = { 3: 1, 4: 4, 5: 60 };
    const entered: Record<number, number> = { 3: 0, 4: 0, 5: 0 };
    let inFlight = 0, most = 0;
    let release: (() => void) | undefined;
    const fixture = (seat: number): Strategy => ({ decide: () => {
      entered[seat]++;
      if (seat !== 5) return [];
      inFlight++;
      most = Math.max(most, inFlight);
      if (entered[5] > 1) { inFlight--; return []; }
      // The first decision of seat 5 stays pending until the test releases it.
      return new Promise<Command[]>(resolve => { release = () => { inFlight--; resolve([]); }; });
    } });
    const models = Object.fromEntries(refs.map((ref, index) =>
      [index + 3, { ref, inFlight: 1, perMinute: granted[index + 3], createStrategy: () => fixture(index + 3) }]));
    const host = await start({ models, decisionIntervalMs: 100, decisionIntervalTicks: 1 });
    const h = await asHost(host);
    const g = await asGuest(host);
    // A seat is authorized only once the lobby shows exactly its granted limit.
    lobby(h, { type: 'perMinute', seat: 3, value: 1 });
    lobby(h, { type: 'perMinute', seat: 5, value: 60 });
    await h.until(() => {
      const slots = h.last('lobby')?.snapshot.lobby.models;
      return slots && [3, 4, 5].every(seat => slots[seat]?.grant === 'server-match-grant' && slots[seat]?.perMinute === granted[seat]);
    });
    ready(h, 1);
    ready(g.client, g.seat);
    await h.until(() => h.ready().length === 2);
    lobby(h, { type: 'start' });
    await h.until(() => h.last('launched'));

    // One in flight: while seat 5's first decision is pending, the match keeps
    // ticking through many decision intervals and no second one is started.
    await h.until(() => release);
    const tick = (await h.until(() => h.last('view'))).tick;
    await h.until(() => h.last('view')!.tick > tick + 100);
    expect(entered[5]).toBe(1);
    expect(inFlight).toBe(1);
    release!();

    // Rate: with at least twelve opportunities, each seat decided at least
    // once and never more often than it was granted per minute.
    await h.until(() => entered[5] >= 12);
    expect(most).toBe(1);
    expect(entered[3]).toBe(1);
    expect(entered[4]).toBe(4);
    for (const seat of [3, 4, 5]) {
      expect(entered[seat]).toBeGreaterThan(0);
      expect(entered[seat]).toBeLessThanOrEqual(granted[seat]);
    }
  });

  it('deals the authored 2v1 co-op preset: allied vision, allied flares and one shared team victory', async () => {
    // The scripted opponent plays the scenario's concession through its
    // strategy boundary, from its own observation only — but not in the
    // opening seconds, so the allied-vision and flare section below runs
    // against a live match, not a finished one.
    const conceded: number[] = [];
    const conceding = (seat: number): Strategy => {
      let spent = false;
      return { decide: input => {
        if (spent || input.observation.time < 30) return [];
        const town = input.observation.entities.find(entity =>
          entity.owner === seat && entity.kind === 'town-center');
        if (!town) return [];
        spent = true;
        conceded.push(seat);
        return [{ kind: 'delete', player: seat as PlayerId, entityIds: [town.id] }];
      } };
    };
    const host = await start({ preset: 'coop-2v1', decisionIntervalTicks: 1, models: {
      3: { ref: refs[0], inFlight: 1, perMinute: 60, createStrategy: () => conceding(3) } } });
    const h = await asHost(host);
    const g = await asGuest(host);

    // Flares wait for the match. A flare refusal is a command-level
    // rejection, so it arrives as `rejected`, not the lobby's `refused`.
    h.send({ type: 'flare', x: 4, y: 4 });
    await h.until(() => h.last('rejected')?.reason === LIVE_REFUSALS.notStarted);
    expect(h.all('rejected').map(message => message.reason)).toEqual([LIVE_REFUSALS.notStarted]);

    // The room opened pre-dealt as the hand-authored scenario (#316): two
    // allied humans against one model opponent, on the authored board.
    const seats = () => h.last('lobby')!.snapshot.lobby.seats;
    await h.until(() => seats().length === 3);
    expect(seats().map(seat => [seat.id, seat.team, seat.controller.kind]))
      .toEqual([[1, 1, 'human'], [2, 1, 'human'], [3, 2, 'live-model']]);
    expect(h.last('lobby')!.snapshot.lobby.settings)
      .toMatchObject({ seed: 316, map: 'arabia', populationLimit: 200 });
    // Pre-dealt co-op opponents align with their pre-authorized grant out of
    // the box so two humans can Ready and Start without manually tuning rate caps.
    expect(h.last('lobby')!.snapshot.lobby.models[3]?.grant).toBe('server-match-grant');
    expect(h.last('lobby')!.snapshot.lobby.models[3]?.perMinute).toBe(60);
    expect(h.last('lobby')!.blockers).toEqual([]);
    ready(h, 1);
    ready(g.client, g.seat);
    await h.until(() => h.ready().length === 2);
    lobby(h, { type: 'start' });
    const launch = await h.until(() => h.last('launched'));
    await g.client.until(() => g.client.last('launched'));
    expect(launch.launch.map).toBe('arabia');
    expect(launch.launch.seats.map(seat => [seat.id, seat.team, seat.controller]))
      .toEqual([[1, 1, 'human'], [2, 1, 'human'], [3, 2, 'live-model']]);
    expect(g.client.last('launched')!.launch.seats).toEqual(launch.launch.seats);

    // Allied vision over the wire: each human's own view carries the ally's
    // army, and neither sees the opponent before scouting.
    const first = await h.until(() => h.last('view'));
    const second = await g.client.until(() => g.client.last('view'));
    expect(first.view.player).toBe(1);
    expect(first.view.allies).toEqual([2]);
    expect(first.view.defeated).toEqual([]);
    expect(first.view.entities.some(entity => entity.owner === 2)).toBe(true);
    expect(second.view.entities.some(entity => entity.owner === 1)).toBe(true);
    expect(first.view.entities.some(entity => entity.owner === 3)).toBe(false);

    // Allied flares: the guest signals a spot; both allied screens —
    // including the sender's — see the same flare with the sender named.
    g.client.send({ type: 'flare', x: 10.5, y: 42.25 });
    await h.until(() => h.last('flare'));
    expect(h.last('flare')).toEqual({ type: 'flare', player: 2, x: 10.5, y: 42.25 });
    await g.client.until(() => g.client.last('flare'));
    expect(g.client.last('flare')).toEqual({ type: 'flare', player: 2, x: 10.5, y: 42.25 });
    // The host answers; off-board and malformed spots are refused without
    // closing the socket.
    h.send({ type: 'flare', x: 1, y: 2 });
    await g.client.until(() => g.client.last('flare')!.player === 1);
    expect(g.client.last('flare')).toEqual({ type: 'flare', player: 1, x: 1, y: 2 });
    for (const bad of [{ x: -3, y: 4 }, { x: 4, y: -3 }, { x: 999, y: 4 }, { x: 'no', y: 4 }, { x: 4, y: null }]) {
      h.send({ type: 'flare', ...(bad as { x: number; y: number }) });
    }
    await h.until(() => h.all('rejected').filter(message => message.reason === LIVE_REFUSALS.flare).length === 5);
    expect(h.all('flare')).toHaveLength(2); // the guest's flare and the host's own echo: no bad spot was admitted

    // The scripted opponent concedes through its strategy: one shared team
    // victory ends the match for both allies.
    await h.until(() => conceded.includes(3), 30_000);
    const end = await h.until(() => h.last('ended'), 30_000);
    await g.client.until(() => g.client.last('ended'), 30_000);
    expect(end.result).toEqual({ outcome: 'team-victory', team: 1, seats: [1, 2] });
    expect(g.client.last('ended')).toEqual(end);
    expect(h.last('view')!.view.teamVictory).toEqual({ team: 1, seats: [1, 2] });
    expect(host.status()).toMatchObject({ ended: true, running: false, result: end.result });

    // The match never resumes: orders and flares are closed.
    for (const [client, seat] of [[h, 1], [g.client, 2]] as const) {
      client.send({ type: 'flare', x: 4, y: 4 });
      await client.until(() => client.all('rejected').some(message => message.reason === LIVE_REFUSALS.over));
      client.send({ type: 'command', command: { kind: 'order', player: seat, entityIds: [1], target: { x: 5, y: 5 } } });
      await client.until(() => client.all('rejected').filter(message => message.reason === LIVE_REFUSALS.over).length === 2);
    }

    // The authored record: the fixed seed and the three launch seats.
    const recording = host.recording()!;
    expect(recording.seed).toBe(316);
    expect(recording.scenario).toMatchObject({ map: 'arabia', populationLimit: 200 });
    expect(recording.launchSeats.map(seat => [seat.id, seat.team])).toEqual([[1, 1], [2, 1], [3, 2]]);
    expect(recording.result).toEqual(end.result);

    // And the authored scenario is replayable: the fixed seed plus the
    // recorded batches rebuild the terminal state, hash for hash.
    const rebuilt = createArmyGame(recording.seed, FALLBACK_RULES, recording.launchSeats, recording.scenario);
    for (const batch of recording.batches) {
      for (const command of batch.commands) applyCommand(rebuilt, command);
      stepGame(rebuilt);
    }
    expect(recording.hash).toBe(synchronizationHash(rebuilt));
    expect(liveResult(rebuilt)).toEqual(end.result);
  });

  it('shares a flare with the sender’s team only', async () => {
    const all: RosterRules = { availableCivs: [civ], enabledModels: [] };
    const host = await start({ rules: all, models: undefined });
    const h = await asHost(host);
    const guests: Awaited<ReturnType<typeof asGuest>>[] = [];
    for (let index = 0; index < 4; index++) guests.push(await asGuest(host));
    expect(guests.map(guest => guest.seat)).toEqual([2, 3, 4, 5]);
    ready(h, 1);
    for (const guest of guests) ready(guest.client, guest.seat);
    await h.until(() => h.ready().length === 5);
    lobby(h, { type: 'start' });
    await h.until(() => h.last('launched'));

    // Default teams: seats 1-2 against seats 3-5. Seat 3 flares: only its
    // team may learn the spot.
    guests[1].client.send({ type: 'flare', x: 42, y: 42 });
    await guests[2].client.until(() => guests[2].client.last('flare'));
    await guests[3].client.until(() => guests[3].client.last('flare'));
    expect(guests[2].client.last('flare')).toEqual({ type: 'flare', player: 3, x: 42, y: 42 });
    expect(guests[3].client.last('flare')).toEqual(guests[2].client.last('flare'));
    await pause(150);
    expect(h.all('flare')).toEqual([]);
    expect(guests[0].client.all('flare')).toEqual([]);

    // And the other direction: the host's team sees it, the enemy does not.
    h.send({ type: 'flare', x: 1, y: 2 });
    await guests[0].client.until(() => guests[0].client.last('flare')?.player === 1);
    await pause(150);
    for (const enemy of guests.slice(1)) {
      expect(enemy.client.all('flare').some(flare => flare.player === 1)).toBe(false);
    }
  });
});

describe('household 2v1 private room (#380)', () => {
  it('launches three seats: two humans on team 1 against one pre-authorized model', async () => {
    const one = refs.slice(0, 1);
    const host = await start({ seats: 3, rules: { availableCivs: [civ], enabledModels: one }, models: { 3: fixtures()[3] } });
    const h = await asHost(host);
    const g = await asGuest(host);
    expect(g.seat).toBe(2);
    // A third human cannot join: the only other seat is a model.
    const third = await open(host);
    third.send({ type: 'hello', room: host.roomId, as: 'guest', invite: host.inviteToken });
    await third.until(() => third.refusals().length > 0 || third.closed !== undefined);
    expect(third.last('welcome')).toBeUndefined();
    ready(h, 1);
    ready(g.client, g.seat);
    await h.until(() => h.ready().length === 2);
    lobby(h, { type: 'start' });
    const launch = await h.until(() => h.last('launched'));
    expect(launch.launch.seats.map(seat => [seat.id, seat.team])).toEqual([[1, 1], [2, 1], [3, 2]]);
    const view = await g.client.until(() => g.client.last('view'));
    expect(view.view.player).toBe(2);
    expect(host.status()).toMatchObject({ phase: 'launched', launches: 1, connectedSeats: [1, 2] });
  });

  it('refuses a seat count outside 3 to 5 before listening', async () => {
    for (const seats of [2, 6]) {
      await expect(startPrivateLobbyHost({ rules, allowedOrigins: [ORIGIN], seats })).rejects.toThrow();
    }
  });
});

describe('in-room chat relay (#318)', () => {
  /** All five seats human: teams 1,1 and 2,2,2, so a connected seat sits on
   * each side and team routing is observable over the real wire. */
  const humanRules: RosterRules = { availableCivs: [civ], enabledModels: [] };

  const heard = (client: Client, from: number, text: string | RegExp) =>
    client.until(() => client.all('chat').find(message =>
      message.chat.from === from
      && (typeof text === 'string' ? message.chat.text === text : text.test(message.chat.text))));
  const heardNo = (client: Client, text: string) =>
    !client.all('chat').some(message => message.chat.text === text);

  it('routes lobby chat by the draft teams, sanitizes, and rate-limits per socket', async () => {
    const host = await start({ rules: humanRules, models: {} });
    const h = await asHost(host);   // seat 1, team 1
    const a = await asGuest(host); // seat 2, team 1
    const b = await asGuest(host); // seat 3, team 2
    const c = await asGuest(host); // seat 4, team 2

    // All chat reaches every seat with the sender from the authenticated socket.
    h.send({ type: 'chat', audience: 'all', text: '  everyone hears this  ' });
    expect((await heard(h, 1, 'everyone hears this')).chat)
      .toEqual({ from: 1, audience: 'all', text: 'everyone hears this' });
    await heard(a.client, 1, 'everyone hears this');
    await heard(b.client, 1, 'everyone hears this');
    await heard(c.client, 1, 'everyone hears this');

    // Team chat stays inside the sender's team: seats 3 and 4 never see team one's line.
    h.send({ type: 'chat', audience: 'team', text: 'team one only' });
    await heard(h, 1, 'team one only');
    await heard(a.client, 1, 'team one only');
    b.client.send({ type: 'chat', audience: 'all', text: 'b confirms order' }); // b's own echo proves b's queue passed the team line
    await heard(b.client, 3, 'b confirms order');
    expect(heardNo(b.client, 'team one only')).toBe(true);
    expect(heardNo(c.client, 'team one only')).toBe(true);

    // A team-two sender reaches only itself here: no other team-two seat is connected.
    b.client.send({ type: 'chat', audience: 'team', text: 'team two plans' });
    await heard(b.client, 3, 'team two plans');
    a.client.send({ type: 'chat', audience: 'all', text: 'a confirms order' });
    await heard(a.client, 2, 'a confirms order');
    expect(heardNo(a.client, 'team two plans')).toBe(true);
    expect(heardNo(h, 'team two plans')).toBe(true);

    // Unknown audiences and empty text are refused; the room stays a lobby.
    h.send({ type: 'chat', audience: 'spectators', text: 'x' });
    h.send({ type: 'chat', audience: 'all', text: '   ' });
    await h.until(() => h.all('rejected').filter(message => message.reason === LIVE_REFUSALS.chat).length >= 2);
    // Control characters are stripped and the code-point cap applied at the relay.
    h.send({ type: 'chat', audience: 'all', text: `line\u0000break ${'y'.repeat(300)}` });
    const sanitized = await heard(h, 1, /^linebreak y+$/);
    expect(sanitized.chat.text).toHaveLength(200);
    expect(host.status().phase).toBe('lobby');

    // Five messages in one second pass; the sixth is refused until the window rolls.
    for (let i = 0; i < 5; i++) c.client.send({ type: 'chat', audience: 'all', text: `burst ${i}` });
    c.client.send({ type: 'chat', audience: 'all', text: 'one too many' });
    await c.client.until(() => c.client.last('rejected')?.reason === LIVE_REFUSALS.chatFlood);
    expect(c.client.all('chat').filter(message => message.chat.text.startsWith('burst'))).toHaveLength(5);
    expect(heardNo(c.client, 'one too many')).toBe(true);
  });

  it('keeps launched chat inside teams and out of the command recording', async () => {
    const host = await start({ rules: humanRules, models: {} });
    const h = await asHost(host);   // seat 1, team 1
    const seats = [await asGuest(host), await asGuest(host), await asGuest(host), await asGuest(host)];
    ready(h, 1);
    for (const guest of seats) ready(guest.client, guest.seat);
    await h.until(() => h.ready().length === 5);
    lobby(h, { type: 'start' });
    await h.until(() => h.last('launched'));
    for (const guest of seats) await guest.client.until(() => guest.client.last('launched'));
    const [a, b, c, d] = seats; // seats 2 (team 1), 3-5 (team 2)

    // One real command first, so an unchanged recording is a meaningful claim.
    await moveOwnVillager(h, 1);
    const batchesBefore = structuredClone(host.recording()!.batches);
    expect(batchesBefore.length).toBeGreaterThan(0);

    // All chat reaches every seat after launch too.
    h.send({ type: 'chat', audience: 'all', text: 'gg everyone' });
    for (const client of [h, a.client, b.client, c.client, d.client]) await heard(client, 1, 'gg everyone');

    // Team one's line reaches team one only, across the launched roster.
    h.send({ type: 'chat', audience: 'team', text: 'team one talk' });
    await heard(h, 1, 'team one talk');
    await heard(a.client, 1, 'team one talk');
    b.client.send({ type: 'chat', audience: 'all', text: 'b sees the board' });
    await heard(b.client, 3, 'b sees the board');
    expect(heardNo(b.client, 'team one talk')).toBe(true);
    expect(heardNo(c.client, 'team one talk')).toBe(true);
    expect(heardNo(d.client, 'team one talk')).toBe(true);

    // Team two's own line reaches its three seats only.
    c.client.send({ type: 'chat', audience: 'team', text: 'team two talk' });
    await heard(c.client, 4, 'team two talk');
    await heard(b.client, 4, 'team two talk');
    await heard(d.client, 4, 'team two talk');
    a.client.send({ type: 'chat', audience: 'all', text: 'a still here' });
    await heard(a.client, 2, 'a still here');
    expect(heardNo(a.client, 'team two talk')).toBe(true);
    expect(heardNo(h, 'team two talk')).toBe(true);

    // Chat is out of band: the command recording kept its earlier batches
    // exactly, and no chat text ever entered the command log (the match
    // keeps ticking meanwhile, so later empty batches are no evidence).
    const recording = host.recording()!;
    expect(recording.batches.slice(0, batchesBefore.length)).toEqual(batchesBefore);
    expect(JSON.stringify(recording.batches)).not.toContain('gg everyone');
    expect(JSON.stringify(recording.batches)).not.toContain('team one talk');
    expect(JSON.stringify(recording.batches)).not.toContain('team two talk');
    for (const chat of h.all('chat')) {
      expect(Object.keys(chat.chat).sort()).toEqual(['audience', 'from', 'text']);
    }
  });
});
