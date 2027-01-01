import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter, once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { WebSocket } from 'ws';
import { createServer } from 'vite';
import { createGame, stepGame } from '../sim/game';
import { SharedClient } from './client';
import { sharedMatchPlugin, type SharedPacingOptions } from './server';
import {
  ACK_INTERVAL_TICKS,
  CLIENT_READY_TIMEOUT_MS,
  CLIENT_STALL_TIMEOUT_MS,
  SHARED_SPEEDS,
  SHARED_VERSION,
  maxClientLeadTicks,
  type HostMessage,
} from './protocol';

const directories: string[] = [];
function fixture() {
  const directory = mkdtempSync(resolve(tmpdir(), 'empires-pacing-'));
  directories.push(directory);
  return { directory, checkpoint: resolve(directory, 'saved-match.json') };
}
afterEach(() => { for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true }); });

async function startHost(pacing?: SharedPacingOptions) {
  const { directory, checkpoint } = fixture();
  const server = await createServer({
    root: directory,
    configFile: false,
    logLevel: 'silent',
    server: { host: '127.0.0.1', port: 0 },
    plugins: [sharedMatchPlugin(directory, checkpoint, undefined, pacing)],
  });
  await server.listen();
  const address = server.httpServer!.address();
  if (!address || typeof address === 'string') throw new Error('missing HTTP address');
  const sockets: WebSocket[] = [];
  const connect = async (query: string) => {
    const socket = new WebSocket(`ws://127.0.0.1:${address.port}/__match/socket?${query}`);
    sockets.push(socket);
    const packets = new EventEmitter();
    const ticks: number[] = [];
    socket.on('message', bytes => {
      const packet = JSON.parse(bytes.toString());
      if (packet.type === 'tick') ticks.push(packet.tick);
      packets.emit(packet.type, packet);
    });
    await once(socket, 'open', { signal: AbortSignal.timeout(10_000) });
    const request = async (message: object, response: string) => {
      const next = once(packets, response, { signal: AbortSignal.timeout(10_000) });
      socket.send(JSON.stringify(message));
      return (await next)[0] as Record<string, unknown>;
    };
    return { socket, packets, ticks, request };
  };
  const close = async () => {
    for (const s of sockets) s.terminate();
    await server.close();
  };
  return { connect, close };
}

describe('shared multiplayer lockstep pacing and ready gate (#375)', () => {
  it('computes bounded lead windows across every game speed', () => {
    for (let speed = 0; speed < SHARED_SPEEDS.length; speed++) {
      const lead = maxClientLeadTicks(speed);
      expect(lead).toBeGreaterThanOrEqual(12);
      expect(lead).toBeLessThanOrEqual(60);
    }
    // Normal speed (1.7x, index 2) keeps lead under 0.6s of sim time.
    expect(maxClientLeadTicks(2)).toBe(19);
    // Fast-forward (10x, index 5) allows 60 ticks (~300ms) for smooth bursts.
    expect(maxClientLeadTicks(5)).toBe(60);
    expect(CLIENT_READY_TIMEOUT_MS).toBeGreaterThanOrEqual(15_000);
    expect(CLIENT_STALL_TIMEOUT_MS).toBeGreaterThanOrEqual(10_000);
  });

  it('holds ticks on join and restart until flow-controlled players send ready, then bounds lead via ack', async () => {
    const host = await startHost();
    try {
      const p1 = await host.connect('player=1');
      const snap = await p1.request({ type: 'join', version: SHARED_VERSION, flowControl: true }, 'snapshot');
      expect((snap.state as { tick: number }).tick).toBe(0);

      // While p1 is still loading/building the map (no `ready` sent), host must not flood ticks.
      await new Promise(resolve => setTimeout(resolve, 180));
      expect(p1.ticks).toEqual([]);

      // Sending ready releases ticks immediately.
      const firstTickP = once(p1.packets, 'tick', { signal: AbortSignal.timeout(5_000) });
      p1.socket.send(JSON.stringify({ type: 'ready', tick: 0 }));
      const [firstTick] = await firstTickP;
      expect((firstTick as { tick: number }).tick).toBe(1);

      // Without sending any `ack`, host caps emitted ticks strictly at maxClientLeadTicks(speed).
      const speed = (snap.settings as { speed: number }).speed;
      const maxLead = maxClientLeadTicks(speed);
      // Run at 10x briefly? Keep default speed (1.7x -> 19 ticks = ~560ms); wait until capped.
      const capDeadline = Date.now() + 3000;
      while (p1.ticks.length < maxLead && Date.now() < capDeadline) {
        await new Promise(resolve => setTimeout(resolve, 30));
      }
      expect(p1.ticks.length).toBe(maxLead);
      // Wait an extra 200ms with no ack: host must stay capped, never racing ahead.
      await new Promise(resolve => setTimeout(resolve, 200));
      expect(p1.ticks.length).toBe(maxLead);

      // Acking progress immediately releases the matching window of ticks.
      const ackTarget = Math.min(maxLead, 8);
      p1.socket.send(JSON.stringify({ type: 'ack', tick: ackTarget }));
      const resumeDeadline = Date.now() + 2000;
      while (p1.ticks.length < maxLead + ackTarget && Date.now() < resumeDeadline) {
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      expect(p1.ticks.length).toBe(maxLead + ackTarget);

      // Restart puts flow-controlled players back into awaitingReady until `ready` returns.
      const restartSnap = await p1.request({ type: 'restart', map: 'arabia', seed: 375 }, 'snapshot');
      expect((restartSnap.state as { tick: number }).tick).toBe(0);
      const countAfterRestart = p1.ticks.length;
      await new Promise(resolve => setTimeout(resolve, 180));
      expect(p1.ticks.length).toBe(countAfterRestart);

      const postRestartTick = once(p1.packets, 'tick', { signal: AbortSignal.timeout(5_000) });
      p1.socket.send(JSON.stringify({ type: 'ready', tick: 0 }));
      expect(((await postRestartTick)[0] as { tick: number }).tick).toBe(1);
    } finally {
      await host.close();
    }
  });

  it('never lets a spectator block or pace active flow-controlled players', async () => {
    const host = await startHost();
    try {
      const p1 = await host.connect('player=1');
      const spec = await host.connect('spectator=1');
      await p1.request({ type: 'join', version: SHARED_VERSION, flowControl: true }, 'snapshot');
      // Spectator joins and never sends `ready` or `ack`.
      await spec.request({ type: 'join', version: SHARED_VERSION }, 'snapshot');

      p1.socket.send(JSON.stringify({ type: 'ready', tick: 0 }));
      const tickP = once(p1.packets, 'tick', { signal: AbortSignal.timeout(5_000) });
      expect(((await tickP)[0] as { tick: number }).tick).toBe(1);
    } finally {
      await host.close();
    }
  });

  it('does not falsely terminate a player after a pause longer than stallTimeoutMs', async () => {
    const host = await startHost({ readyTimeoutMs: 5_000, stallTimeoutMs: 120 });
    try {
      const p1 = await host.connect('player=1');
      await p1.request({ type: 'join', version: SHARED_VERSION, flowControl: true }, 'snapshot');
      p1.socket.send(JSON.stringify({ type: 'ready', tick: 0 }));
      await p1.request({ type: 'settings', paused: true }, 'settings');

      // Wait longer than stallTimeoutMs while paused.
      await new Promise(resolve => setTimeout(resolve, 250));
      expect(p1.socket.readyState).toBe(WebSocket.OPEN);

      // Unpausing works normally and delivers ticks without closing the socket.
      const resumed = once(p1.packets, 'tick', { signal: AbortSignal.timeout(5_000) });
      p1.socket.send(JSON.stringify({ type: 'settings', paused: false }));
      await resumed;
      expect(p1.socket.readyState).toBe(WebSocket.OPEN);
    } finally {
      await host.close();
    }
  });

  it('terminates a frozen flow-controlled client that ignores ready/ack past timeout and pauses the match', async () => {
    const host = await startHost({ readyTimeoutMs: 150, stallTimeoutMs: 150 });
    try {
      const p1 = await host.connect('player=1');
      await p1.request({ type: 'join', version: SHARED_VERSION, flowControl: true }, 'snapshot');
      // Never send `ready`: host terminates socket after readyTimeoutMs.
      await once(p1.socket, 'close', { signal: AbortSignal.timeout(3_000) });
      expect(p1.ticks).toEqual([]);

      // Rejoin, send ready, unpause, then stall at maxLead with zero acks -> terminated after stallTimeoutMs.
      const p2 = await host.connect('player=1');
      await p2.request({ type: 'join', version: SHARED_VERSION, flowControl: true }, 'snapshot');
      p2.socket.send(JSON.stringify({ type: 'ready', tick: 0 }));
      p2.socket.send(JSON.stringify({ type: 'settings', paused: false, speed: 5 }));
      await once(p2.socket, 'close', { signal: AbortSignal.timeout(5_000) });
      expect(p2.ticks.length).toBeGreaterThanOrEqual(maxClientLeadTicks(5));
    } finally {
      await host.close();
    }
  });

  it('defers SharedClient ready until markReady(), sends ready after subsequent onSnapshot, and emits periodic acks', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    class MockSocket {
      static OPEN = 1;
      static current: MockSocket;
      readyState = MockSocket.OPEN;
      onopen?: () => void;
      onmessage?: (event: { data: string }) => void;
      sent: Record<string, unknown>[] = [];
      constructor() { MockSocket.current = this; }
      send(raw: string): void { this.sent.push(JSON.parse(raw)); }
      receive(msg: HostMessage): void { this.onmessage?.({ data: JSON.stringify(msg) }); }
      close(): void {}
    }
    vi.stubGlobal('location', { href: 'http://localhost/' });
    vi.stubGlobal('WebSocket', MockSocket);
    vi.stubGlobal('MessageChannel', class {
      port1 = { onmessage: undefined as ((event: { data: number }) => void) | undefined };
      port2 = { postMessage: (data: number) => setTimeout(() => this.port1.onmessage?.({ data }), 0) };
    });
    try {
      const host = createGame(375);
      const client = new SharedClient(1, false, true, undefined, true);
      const events: string[] = [];
      client.onSnapshot = () => {
        events.push(`onSnapshot:${MockSocket.current.sent.filter(m => m.type === 'ready').length}`);
      };
      const connected = client.connect();
      const socket = MockSocket.current;
      socket.onopen?.();
      expect(socket.sent).toEqual([{ type: 'join', version: SHARED_VERSION, lean: true, flowControl: true }]);

      const settings = { paused: false, speed: 2, generation: 0 };
      socket.receive({ type: 'snapshot', state: host, settings });
      await connected;
      // Initial ready is deferred until main finishes presentation setup and calls markReady().
      expect(socket.sent.filter(m => m.type === 'ready')).toEqual([]);
      client.markReady();
      expect(socket.sent.at(-1)).toEqual({ type: 'ready', tick: 0 });

      // Subsequent snapshots (e.g. restart/resync) must run onSnapshot BEFORE sending ready.
      socket.receive({ type: 'snapshot', state: host, settings: { ...settings, generation: 1 } });
      expect(events).toEqual(['onSnapshot:0', 'onSnapshot:1']);
      expect(socket.sent.filter(m => m.type === 'ready')).toHaveLength(2);

      // Consuming ticks emits periodic acks matching ACK_INTERVAL_TICKS / drained queue.
      for (let i = 0; i < ACK_INTERVAL_TICKS + 2; i++) {
        stepGame(host);
        socket.receive({ type: 'tick', tick: host.tick, commands: [], settings: { ...settings, generation: 1 } });
      }
      await vi.advanceTimersByTimeAsync(400);
      const acks = socket.sent.filter(m => m.type === 'ack') as { type: 'ack'; tick: number }[];
      expect(acks.length).toBeGreaterThanOrEqual(1);
      expect(acks.at(-1)?.tick).toBe(ACK_INTERVAL_TICKS + 2);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });
});
