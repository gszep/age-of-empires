import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter, once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { WebSocket } from 'ws';
import { createServer } from 'vite';
import { createGame, stepGame } from '../sim/game';
import { checksumState } from '../sim/checksum';
import { synchronizationHash } from './checksum';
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
  return { connect, close, port: address.port };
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

  it('keeps pendingTicks bounded, orders responsive, and 0 resyncs over 400+ ticks under realistic Artemis↔Ysgramor LAN jitter (30ms RTT ± 15ms, 2.0x, 30ms pauses)', async () => {
    const host = await startHost();
    const timers = new Set<ReturnType<typeof setTimeout>>();

    // Deterministic LCG for reproducible 30ms RTT ± 15ms jitter (one-way 15ms ± 7.5ms).
    let rng = 0x51a7_0375;
    const nextUnit = () => {
      rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
      return rng / 0x1_0000_0000;
    };
    const nextOneWayMs = () => 7.5 + nextUnit() * 15; // [7.5, 22.5] ms -> [15, 45] ms RTT

    let p2PausedUntil = 0;
    let p2PauseCount = 0;
    const wireHostHashes = new Map<number, string>();
    const wireCommandsSeen: { tick: number; player: number; x: number; y: number }[] = [];

    class LanJitterWebSocket {
      static OPEN = 1;
      readyState = 0;
      onopen?: () => void;
      onmessage?: (event: { data: string }) => void;
      onclose?: () => void;
      onerror?: () => void;
      private readonly raw: WebSocket;
      private readonly isLanPeer: boolean;
      private closed = false;
      private sendTail = 0;
      private recvTail = 0;
      private readonly sendQueue: { deliverAt: number; data: string }[] = [];
      private readonly recvQueue: { deliverAt: number; text: string }[] = [];
      private sendTimer?: ReturnType<typeof setTimeout>;
      private recvTimer?: ReturnType<typeof setTimeout>;

      constructor(url: string | URL) {
        const href = String(url);
        this.isLanPeer = href.includes('player=2');
        this.raw = new WebSocket(href);
        this.raw.on('open', () => {
          this.readyState = LanJitterWebSocket.OPEN;
          if (!this.closed) this.onopen?.();
        });
        this.raw.on('message', bytes => {
          const text = bytes.toString();
          if (!this.isLanPeer) {
            try {
              const parsed = JSON.parse(text) as HostMessage;
              if (parsed.type === 'tick') {
                if (parsed.hash) wireHostHashes.set(parsed.tick, parsed.hash);
                for (const cmd of parsed.commands) {
                  if (cmd.kind === 'order' && cmd.target) {
                    wireCommandsSeen.push({
                      tick: parsed.tick, player: cmd.player, x: cmd.target.x, y: cmd.target.y,
                    });
                  }
                }
              }
            } catch { /* ignore */ }
          }
          const now = performance.now();
          const delay = this.isLanPeer ? nextOneWayMs() : 1;
          const deliverAt = Math.max(this.recvTail, now + delay);
          this.recvTail = deliverAt;
          this.recvQueue.push({ deliverAt, text });
          this.pumpRecv();
        });
        this.raw.on('close', () => {
          this.readyState = 3;
          if (!this.closed) this.onclose?.();
        });
        this.raw.on('error', () => {
          if (!this.closed) this.onerror?.();
        });
      }

      private pumpRecv(): void {
        if (this.closed || this.recvTimer !== undefined || this.recvQueue.length === 0) return;
        const now = performance.now();
        const head = this.recvQueue[0];
        const due = this.isLanPeer ? Math.max(head.deliverAt, p2PausedUntil) : head.deliverAt;
        const wait = Math.max(0, due - now);
        const id = setTimeout(() => {
          timers.delete(id);
          this.recvTimer = undefined;
          if (this.closed) return;
          while (!this.closed && this.recvQueue.length > 0) {
            const cur = performance.now();
            const next = this.recvQueue[0];
            const nextDue = this.isLanPeer ? Math.max(next.deliverAt, p2PausedUntil) : next.deliverAt;
            if (nextDue > cur + 0.5) break;
            this.recvQueue.shift();
            this.onmessage?.({ data: next.text });
          }
          this.pumpRecv();
        }, wait);
        timers.add(id);
        this.recvTimer = id;
      }

      private pumpSend(): void {
        if (this.closed || this.sendTimer !== undefined || this.sendQueue.length === 0) return;
        const wait = Math.max(0, this.sendQueue[0].deliverAt - performance.now());
        const id = setTimeout(() => {
          timers.delete(id);
          this.sendTimer = undefined;
          if (this.closed) return;
          while (!this.closed && this.sendQueue.length > 0) {
            if (this.sendQueue[0].deliverAt > performance.now() + 0.5) break;
            const next = this.sendQueue.shift()!;
            if (this.raw.readyState === WebSocket.OPEN) this.raw.send(next.data);
          }
          this.pumpSend();
        }, wait);
        timers.add(id);
        this.sendTimer = id;
      }

      send(data: string): void {
        if (this.closed) return;
        const now = performance.now();
        const delay = this.isLanPeer ? nextOneWayMs() : 1;
        const deliverAt = Math.max(this.sendTail, now + delay);
        this.sendTail = deliverAt;
        this.sendQueue.push({ deliverAt, data });
        this.pumpSend();
      }

      close(): void {
        this.closed = true;
        this.readyState = 3;
        if (this.recvTimer !== undefined) { clearTimeout(this.recvTimer); timers.delete(this.recvTimer); this.recvTimer = undefined; }
        if (this.sendTimer !== undefined) { clearTimeout(this.sendTimer); timers.delete(this.sendTimer); this.sendTimer = undefined; }
        this.raw.close();
      }
    }

    vi.stubGlobal('location', { href: `http://127.0.0.1:${host.port}/`, protocol: 'http:' });
    vi.stubGlobal('WebSocket', LanJitterWebSocket);

    const p1 = new SharedClient(1, false, true, undefined, true);
    const p2 = new SharedClient(2, false, true, undefined, true);
    try {
      await Promise.all([p1.connect(), p2.connect()]);
      p1.markReady();
      p2.markReady();

      const speed2x = 3; // SHARED_SPEEDS[3] === 2.0x (25 ms/tick)
      expect(SHARED_SPEEDS[speed2x]).toBe(2);
      const maxLead = maxClientLeadTicks(speed2x);
      p1.send({ type: 'settings', paused: false, speed: speed2x });

      const v1 = p1.state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
      const v2 = p2.state.entities.find(e => e.owner === 2 && e.kind === 'villager')!;
      expect(v1).toBeDefined();
      expect(v2).toBeDefined();

      interface SentOrder {
        id: number;
        player: 1 | 2;
        unitId: number;
        x: number;
        y: number;
        sentAt: number;
        appliedAtP1?: number;
        appliedAtP2?: number;
      }
      const orders: SentOrder[] = [];
      let nextOrderTick = 20;
      let nextPauseTick = 50;
      let maxPendingP1 = 0;
      let maxPendingP2 = 0;
      let p1Hash400 = '';
      let p2Hash400 = '';

      const observeOrderApply = (client: SharedClient, isP1: boolean) => {
        const now = performance.now();
        if (isP1) maxPendingP1 = Math.max(maxPendingP1, client.pendingTicks);
        else maxPendingP2 = Math.max(maxPendingP2, client.pendingTicks);
        if (client.state.tick === 400) {
          if (isP1) p1Hash400 = synchronizationHash(client.state);
          else p2Hash400 = synchronizationHash(client.state);
        }
        for (const o of orders) {
          if (isP1 && o.appliedAtP1 !== undefined) continue;
          if (!isP1 && o.appliedAtP2 !== undefined) continue;
          const ent = client.state.entities.find(e => e.id === o.unitId);
          if (ent?.order.kind === 'move' && ent.order.target.x === o.x && ent.order.target.y === o.y) {
            if (isP1) o.appliedAtP1 = now;
            else o.appliedAtP2 = now;
          }
        }
      };

      const TARGET_TICKS = 415;
      p1.onSettings = () => {
        observeOrderApply(p1, true);
        // Issue alternating right-click move commands from both seats every 30 ticks.
        if (p1.state.tick >= nextOrderTick && p1.state.tick <= 390) {
          const seq = orders.length;
          const step = ((seq % 4) + 1) * 1.5;
          const x1 = Math.max(4, Math.min(p1.state.width - 4, Math.round((v1.position.x + step) * 2) / 2));
          const y1 = Math.max(4, Math.min(p1.state.height - 4, Math.round((v1.position.y + (seq % 2 ? 1.5 : -1.5)) * 2) / 2));
          const x2 = Math.max(4, Math.min(p2.state.width - 4, Math.round((v2.position.x - step) * 2) / 2));
          const y2 = Math.max(4, Math.min(p2.state.height - 4, Math.round((v2.position.y + (seq % 2 ? -1.5 : 1.5)) * 2) / 2));
          const now = performance.now();
          expect(p1.command({ kind: 'order', player: 1, entityIds: [v1.id], target: { x: x1, y: y1 } })).toEqual({ ok: true });
          orders.push({ id: orders.length + 1, player: 1, unitId: v1.id, x: x1, y: y1, sentAt: now });
          expect(p2.command({ kind: 'order', player: 2, entityIds: [v2.id], target: { x: x2, y: y2 } })).toEqual({ ok: true });
          orders.push({ id: orders.length + 1, player: 2, unitId: v2.id, x: x2, y: y2, sentAt: now });
          nextOrderTick += 30;
        }
      };
      p2.onSettings = () => {
        observeOrderApply(p2, false);
        // Inject periodic 30ms client pauses on Artemis every 50 ticks (8 pauses across 400+ ticks).
        if (p2.state.tick >= nextPauseTick && p2.state.tick <= 400) {
          p2PausedUntil = Math.max(p2PausedUntil, performance.now() + 30);
          p2PauseCount++;
          nextPauseTick += 50;
        }
      };

      const deadline = performance.now() + 22_000;
      while ((p1.state.tick < TARGET_TICKS || p2.state.tick < TARGET_TICKS) && performance.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      expect(p1.state.tick).toBeGreaterThanOrEqual(TARGET_TICKS);
      expect(p2.state.tick).toBeGreaterThanOrEqual(TARGET_TICKS);

      // Pause cleanly and wait for both clients to drain to the exact same tick.
      p1.send({ type: 'settings', paused: true });
      const drainDeadline = performance.now() + 3_000;
      while ((p1.pendingTicks > 0 || p2.pendingTicks > 0 || p1.state.tick !== p2.state.tick)
        && performance.now() < drainDeadline) {
        await new Promise(resolve => setTimeout(resolve, 20));
      }

      // 1. Both clients reached >= 415 ticks with 0 resyncs, 4+ verified host hash checks,
      //    and bit-identical synchronizationHash & checksumState across host, p1, and p2.
      expect(p1.state.tick).toBe(p2.state.tick);
      expect(p1.stats.resyncs).toBe(0);
      expect(p2.stats.resyncs).toBe(0);
      expect(p1.stats.checks).toBeGreaterThanOrEqual(4);
      expect(p2.stats.checks).toBeGreaterThanOrEqual(4);
      expect(p2PauseCount).toBeGreaterThanOrEqual(7);
      expect(wireHostHashes.get(400)).toBeDefined();
      expect(p1Hash400).toBe(wireHostHashes.get(400));
      expect(p2Hash400).toBe(wireHostHashes.get(400));
      expect(synchronizationHash(p1.state)).toBe(synchronizationHash(p2.state));
      expect(checksumState(p1.state)).toBe(checksumState(p2.state));

      // 2. pendingTicks never grew unboundedly: strictly bounded within maxClientLeadTicks(2.0x).
      expect(Math.max(maxPendingP1, p1.stats.maxQueuedTicks)).toBeLessThanOrEqual(maxLead);
      expect(Math.max(maxPendingP2, p2.stats.maxQueuedTicks)).toBeLessThanOrEqual(maxLead);

      // 3. Zero dropped orders, zero piled-up burst orders, and bounded low apply latency.
      expect(orders.length).toBeGreaterThanOrEqual(20);
      expect(wireCommandsSeen.length).toBe(orders.length);
      const ordersPerPlayerTick = new Map<string, number>();
      for (const seen of wireCommandsSeen) {
        const key = `${seen.player}:${seen.tick}`;
        ordersPerPlayerTick.set(key, (ordersPerPlayerTick.get(key) ?? 0) + 1);
      }
      expect(Math.max(...ordersPerPlayerTick.values())).toBe(1);

      const p1Latencies = orders.filter(o => o.player === 1).map(o => {
        expect(o.appliedAtP1).toBeDefined();
        expect(o.appliedAtP2).toBeDefined();
        return o.appliedAtP1! - o.sentAt;
      });
      const p2Latencies = orders.filter(o => o.player === 2).map(o => {
        expect(o.appliedAtP1).toBeDefined();
        expect(o.appliedAtP2).toBeDefined();
        return o.appliedAtP2! - o.sentAt;
      });
      p1Latencies.sort((a, b) => a - b);
      p2Latencies.sort((a, b) => a - b);
      const p1MaxMs = p1Latencies[p1Latencies.length - 1];
      const p2P50Ms = p2Latencies[p2Latencies.length >> 1];
      const p2MaxMs = p2Latencies[p2Latencies.length - 1];
      expect(p1MaxMs).toBeLessThan(300);
      expect(p2P50Ms).toBeLessThan(200);
      expect(p2MaxMs).toBeLessThan(400);
      console.info(JSON.stringify({
        test: '#375-lan-jitter',
        ticks: p1.state.tick,
        maxLead,
        maxPendingP1: Math.max(maxPendingP1, p1.stats.maxQueuedTicks),
        maxPendingP2: Math.max(maxPendingP2, p2.stats.maxQueuedTicks),
        p2Pauses: p2PauseCount,
        orders: orders.length,
        p1MaxLatencyMs: +p1MaxMs.toFixed(1),
        p2P50LatencyMs: +p2P50Ms.toFixed(1),
        p2MaxLatencyMs: +p2MaxMs.toFixed(1),
        resyncs: [p1.stats.resyncs, p2.stats.resyncs],
        hash400: p1Hash400,
      }));
    } finally {
      p1.close();
      p2.close();
      for (const id of timers) clearTimeout(id);
      timers.clear();
      vi.unstubAllGlobals();
      await host.close();
    }
  });
});
