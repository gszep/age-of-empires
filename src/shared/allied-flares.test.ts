import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'vite';
import { WebSocket } from 'ws';
import { FlareRateLimiter, MAX_FLARES_PER_SECOND, validateFlareCoords } from './flare';
import { sharedMatchPlugin } from './server';
import { SHARED_CHECKPOINT_VERSION, SHARED_VERSION, type HostMessage } from './protocol';
import { startPrivateLobbyHost } from './lobby-live';
import { LOBBY_LIVE_PATH, type LiveServerMessage } from './lobby-live-protocol';
import { FALLBACK_RULES } from '../sim/data';
import { createGame } from '../sim/game';
import { synchronizationHash } from './checksum';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe('flare validation and rate limiter', () => {
  it('validates map bounds, rejects NaN/Infinity/out-of-range, and rounds to 2 decimals', () => {
    expect(validateFlareCoords(12.346, 56.784, 120, 120)).toEqual({ x: 12.35, y: 56.78 });
    expect(validateFlareCoords(0, 0, 120, 120)).toEqual({ x: 0, y: 0 });
    expect(validateFlareCoords(-0.1, 10, 120, 120)).toBeUndefined();
    expect(validateFlareCoords(120, 10, 120, 120)).toBeUndefined();
    expect(validateFlareCoords(NaN, 10, 120, 120)).toBeUndefined();
    expect(validateFlareCoords(10, Infinity, 120, 120)).toBeUndefined();
    expect(validateFlareCoords('10', 10, 120, 120)).toBeUndefined();
  });

  it('enforces MAX_FLARES_PER_SECOND per connection and resets after 1s', () => {
    let now = 1000;
    const limiter = new FlareRateLimiter(MAX_FLARES_PER_SECOND, () => now);
    const connA = {};
    const connB = {};
    expect(limiter.allow(connA)).toBe(true);
    expect(limiter.allow(connA)).toBe(true);
    expect(limiter.allow(connA)).toBe(false);
    expect(limiter.allow(connB)).toBe(true);
    now += 1000;
    expect(limiter.allow(connA)).toBe(true);
  });
});

describe('team-scoped allied flares on private lobby host (multi-seat teams)', () => {
  async function connectLobbySeat(url: string, origin: string, hello: object) {
    const ws = new WebSocket(url, { headers: { origin } });
    const messages: LiveServerMessage[] = [];
    const waiters: (() => void)[] = [];
    ws.on('message', raw => {
      messages.push(JSON.parse(raw.toString()) as LiveServerMessage);
      for (const wake of waiters.splice(0)) wake();
    });
    await once(ws, 'open', { signal: AbortSignal.timeout(5000) });
    ws.send(JSON.stringify(hello));
    const wait = <T extends LiveServerMessage['type']>(type: T, timeoutMs = 4000) =>
      new Promise<Extract<LiveServerMessage, { type: T }>>((resolvePromise, rejectPromise) => {
        const timer = setTimeout(() => rejectPromise(new Error(`Timed out waiting for ${type}`)), timeoutMs);
        const check = () => {
          const idx = messages.findIndex(m => m.type === type);
          if (idx >= 0) {
            clearTimeout(timer);
            resolvePromise(messages.splice(idx, 1)[0] as Extract<LiveServerMessage, { type: T }>);
          } else {
            waiters.push(check);
          }
        };
        check();
      });
    return { ws, messages, wait };
  }

  it('delivers flares strictly to same-team allies, hides them from opponents, and never alters sim commands', async () => {
    const origin = 'http://127.0.0.1:5173';
    const host = await startPrivateLobbyHost({
      rules: { availableCivs: [FALLBACK_RULES.civilization.key], enabledModels: [] },
      allowedOrigins: [origin],
    });
    cleanups.push(() => host.close());
    const url = `ws://127.0.0.1:${host.port}${LOBBY_LIVE_PATH}`;

    // Connect 5 human seats: Team 1 = seats 1 & 2, Team 2 = seats 3, 4, 5.
    const seat1 = await connectLobbySeat(url, origin, { type: 'hello', room: host.roomId, as: 'host', token: host.hostToken });
    await seat1.wait('welcome');
    // Convert seats 3..5 to human so all 5 connect as human sockets on their respective teams.
    for (const s of [3, 4, 5]) {
      seat1.ws.send(JSON.stringify({ type: 'lobby', action: { type: 'controller', seat: s, value: 'human' } }));
    }
    const guests = [];
    for (let i = 0; i < 4; i++) {
      const g = await connectLobbySeat(url, origin, { type: 'hello', room: host.roomId, as: 'guest', invite: host.inviteToken });
      await g.wait('welcome');
      guests.push(g);
    }
    const [seat2, seat3, seat4, seat5] = guests;
    cleanups.push(async () => {
      for (const s of [seat1, seat2, seat3, seat4, seat5]) s.ws.terminate();
    });

    // Ready all 5 seats and launch!
    for (const [idx, s] of [seat1, seat2, seat3, seat4, seat5].entries()) {
      s.ws.send(JSON.stringify({ type: 'lobby', action: { type: 'ready', seat: idx + 1, value: true } }));
    }
    await new Promise(r => setTimeout(r, 50));
    seat1.ws.send(JSON.stringify({ type: 'lobby', action: { type: 'start' } }));
    await Promise.all([seat1, seat2, seat3, seat4, seat5].map(s => s.wait('launched')));
    await seat1.wait('view');

    // Seat 1 (Team 1) drops a flare at (42.345, 67.891)
    seat1.ws.send(JSON.stringify({ type: 'flare', x: 42.345, y: 67.891 }));
    const [f1, f2] = await Promise.all([seat1.wait('flare'), seat2.wait('flare')]);
    expect(f1).toEqual({ type: 'flare', player: 1, x: 42.35, y: 67.89 });
    expect(f2).toEqual({ type: 'flare', player: 1, x: 42.35, y: 67.89 });

    // Seat 1 invalid coordinates are rejected
    seat1.ws.send(JSON.stringify({ type: 'flare', x: -5, y: 9999 }));
    const rej = await seat1.wait('rejected');
    expect(rej.reason).toContain('Invalid flare');

    // Seat 1 rate limit (2nd valid flare succeeds, 3rd within 1s is rejected)
    seat1.ws.send(JSON.stringify({ type: 'flare', x: 10, y: 10 }));
    await seat2.wait('flare');
    seat1.ws.send(JSON.stringify({ type: 'flare', x: 11, y: 11 }));
    const flood = await seat1.wait('rejected');
    expect(flood.reason).toContain('Too many flares');

    // Opponents on Team 2 (seats 3, 4, 5) MUST NEVER receive Team 1's flares!
    expect(seat3.messages.some(m => m.type === 'flare')).toBe(false);
    expect(seat4.messages.some(m => m.type === 'flare')).toBe(false);
    expect(seat5.messages.some(m => m.type === 'flare')).toBe(false);

    // Zero recorded sim commands from flare messages
    expect((host.recording()?.batches ?? []).flatMap(b => b.commands)).toEqual([]);
  });
});

describe('team-scoped allied flares on sharedMatchPlugin', () => {
  it('relays flares to same-side sockets only and rejects opponent leaks and out-of-bounds coords', async () => {
    mkdirSync('/tmp/opencode', { recursive: true });
    const root = mkdtempSync('/tmp/opencode/empires-flares-');
    const checkpoint = resolve(root, 'match.json');
    const initial = createGame(402);
    const { rules, ...state } = initial;
    writeFileSync(checkpoint, JSON.stringify({
      version: SHARED_CHECKPOINT_VERSION,
      rulesHash: createHash('sha256').update(JSON.stringify(rules)).digest('hex'),
      state,
      settings: { paused: true, speed: 2, generation: 0 },
      humanTwo: true,
      setup: { map: 'arabia', seed: 402 },
    }));
    const server = await createServer({
      root,
      configFile: false,
      logLevel: 'silent',
      server: { host: '127.0.0.1', port: 0 },
      plugins: [sharedMatchPlugin(root, checkpoint)],
    });
    cleanups.push(async () => {
      await server.close();
      rmSync(root, { recursive: true, force: true });
    });
    await server.listen();
    const addr = server.httpServer!.address();
    if (!addr || typeof addr === 'string') throw new Error('Missing port');

    const join = async (player: 1 | 2) => {
      const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/__match/socket?player=${player}`);
      const msgs: HostMessage[] = [];
      const waiters: (() => void)[] = [];
      ws.on('message', raw => {
        msgs.push(JSON.parse(raw.toString()) as HostMessage);
        for (const w of waiters.splice(0)) w();
      });
      await once(ws, 'open', { signal: AbortSignal.timeout(5000) });
      ws.send(JSON.stringify({ type: 'join', version: SHARED_VERSION }));
      const wait = <T extends HostMessage['type']>(type: T) =>
        new Promise<Extract<HostMessage, { type: T }>>((yes, no) => {
          const timer = setTimeout(() => no(new Error(`No ${type}`)), 4000);
          const check = () => {
            const idx = msgs.findIndex(m => m.type === type);
            if (idx >= 0) { clearTimeout(timer); yes(msgs.splice(idx, 1)[0] as Extract<HostMessage, { type: T }>); }
            else waiters.push(check);
          };
          check();
        });
      await wait('snapshot');
      return { ws, msgs, wait };
    };

    const p1a = await join(1);
    const p1b = await join(1);
    const p2 = await join(2);
    cleanups.push(async () => { p1a.ws.terminate(); p1b.ws.terminate(); p2.ws.terminate(); });

    const hashBefore = synchronizationHash(initial);
    p1a.ws.send(JSON.stringify({ type: 'flare', x: 25.5, y: 30.25 }));
    const [r1a, r1b] = await Promise.all([p1a.wait('flare'), p1b.wait('flare')]);
    expect(r1a).toEqual({ type: 'flare', player: 1, x: 25.5, y: 30.25 });
    expect(r1b).toEqual({ type: 'flare', player: 1, x: 25.5, y: 30.25 });

    // Resync proves zero checksum drift on authoritative state
    p1a.ws.send(JSON.stringify({ type: 'resync' }));
    const afterSnap = await p1a.wait('snapshot');
    expect(synchronizationHash(afterSnap.state)).toBe(hashBefore);

    // Opponent P2 must NOT see P1's flare
    p2.ws.send(JSON.stringify({ type: 'flare', x: -1, y: 5 }));
    const err = await p2.wait('error');
    expect(err.reason).toContain('Invalid flare');
    expect(p2.msgs.some(m => m.type === 'flare')).toBe(false);
  });
});
