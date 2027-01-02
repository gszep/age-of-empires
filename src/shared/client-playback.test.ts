import { afterEach, expect, it, vi } from 'vitest';
import { applyCommand, createGame, stepGame } from '../sim/game';
import type { Command } from '../sim/types';
import { TICK_SECONDS } from '../sim/data';
import { SharedClient } from './client';
import { synchronizationHash } from './checksum';
import { PLAYBACK_BUDGET_MS, PLAYBACK_DELAY_MS } from './playback';
import { SHARED_SPEEDS, SHARED_VERSION, type HostMessage, type MatchSettings } from './protocol';

/** Real SharedClient scheduler, fake browser task queue. Socket arrivals keep
 * their independent cadence; consuming a tick blocks delivery, not the wire.
 * Only the client may schedule pumps: never poll drain or advance its timer on
 * arrival. MessageChannel is a yielding task, not nested setTimeout(0).
 */
class BrowserClock {
  now = 0;
  nextId = 0;
  maxPumps = 0;
  /** Ticks applied by the SharedClient so far; pump tasks record their per-slice tick count. */
  countTicks: () => number = () => 0;
  pumpTicks: number[] = [];
  tasks: { id: number; at: number; run: () => void; pump: boolean }[] = [];
  add(at: number, run: () => void, pump = false): number {
    const id = ++this.nextId;
    if (pump) {
      const clock = this;
      const inner = run;
      run = () => {
        const before = clock.countTicks();
        inner();
        clock.pumpTicks.push(clock.countTicks() - before);
      };
    }
    this.tasks.push({ id, at, run, pump });
    this.maxPumps = Math.max(this.maxPumps, this.tasks.filter(task => task.pump).length);
    return id;
  }
  run(until: number): void {
    for (let steps = 0; steps < 50_000; steps++) {
      this.tasks.sort((a, b) => a.at - b.at || a.id - b.id);
      const next = this.tasks[0];
      if (!next || next.at > until) { this.now = Math.max(this.now, until); return; }
      this.tasks.shift();
      this.now = Math.max(this.now, next.at);
      next.run();
    }
    throw new Error('scheduler starvation / unbounded task loop');
  }
  install(): void {
    vi.stubGlobal('performance', { now: () => this.now });
    vi.stubGlobal('setTimeout', (run: () => void, delay = 0) =>
      this.add(this.now + Math.max(0, delay), run, true));
    vi.stubGlobal('clearTimeout', (id: number) => { this.tasks = this.tasks.filter(task => task.id !== id); });
    const clock = this;
    vi.stubGlobal('MessageChannel', class {
      port1 = { onmessage: undefined as ((event: { data: number }) => void) | undefined };
      port2 = { postMessage: (data: number) =>
        clock.add(clock.now, () => this.port1.onmessage?.({ data }), true) };
    });
  }
}

class Socket {
  static OPEN = 1;
  static current: Socket;
  readyState = Socket.OPEN;
  onmessage?: (event: { data: string }) => void;
  sent: object[] = [];
  constructor() { Socket.current = this; }
  send(text: string): void { this.sent.push(JSON.parse(text)); }
  receive(message: HostMessage): void { this.onmessage?.({ data: JSON.stringify(message) }); }
}

type Delivery = { at: number; message: Extract<HostMessage, { type: 'tick' | 'settings' }> };
const settings = (speed: number, paused = false): MatchSettings => ({ speed, paused, generation: 0 });
const interval = (speed: number) => TICK_SECONDS * 1000 / SHARED_SPEEDS[speed];
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

async function stream(cost: number) {
  const clock = new BrowserClock();
  clock.install();
  vi.stubGlobal('location', { href: 'http://localhost/' });
  vi.stubGlobal('WebSocket', Socket);
  const host = createGame(123);
  const client = new SharedClient(2);
  clock.countTicks = () => client.stats.ticksApplied;
  const connected = client.connect();
  const socket = Socket.current;
  socket.receive({ type: 'snapshot', state: host, settings: settings(2) });
  await connected;
  const worker = host.entities.find(entity => entity.owner === 2 && entity.kind === 'villager');
  expect(worker).toBeDefined();
  const deliveries: Delivery[] = [];
  const applied: { tick: number; at: number; settings: MatchSettings }[] = [];
  client.onSettings = value => {
    applied.push({ tick: client.state.tick, at: clock.now, settings: value });
    clock.now += cost; // Included in drain's budget.
  };
  function sendTick(at: number, speed = 2, hashOverride?: string): void {
    const commands: Command[] = host.tick % 25 === 0 ? [
      { kind: 'order', player: 2, entityIds: [worker!.id], target: { x: worker!.position.x + 1, y: worker!.position.y } },
      { kind: 'order', player: 2, entityIds: [worker!.id], target: { x: worker!.position.x + 2, y: worker!.position.y }, queue: true },
    ] : host.tick % 25 === 12 ? [{ kind: 'stop', player: 2, entityIds: [worker!.id] }] : [];
    for (const command of commands) expect(applyCommand(host, command)).toEqual({ ok: true });
    stepGame(host);
    const message: Delivery['message'] = {
      type: 'tick', tick: host.tick, commands, settings: settings(speed),
      hash: hashOverride ?? synchronizationHash(host),
    };
    deliveries.push({ at, message });
    clock.add(at, () => socket.receive(message));
  }
  function sendSettings(at: number, speed: number, paused = false): void {
    const message: Delivery['message'] = { type: 'settings', settings: settings(speed, paused) };
    deliveries.push({ at, message });
    clock.add(at, () => socket.receive(message));
  }
  function verify(): void {
    // Exact full sequence, including settings, not merely an ordered prefix.
    let tick = 0;
    expect(applied.map(value => ({ tick: value.tick, settings: value.settings }))).toEqual(
      deliveries.map(({ message }) => {
        if (message.type === 'tick') tick = message.tick;
        return { tick, settings: message.settings };
      }),
    );
    expect(client.stats.ticksApplied).toBe(host.tick);
    expect(client.stats.checks).toBe(host.tick); // A real state checksum on EVERY tick.
    expect(client.stats.resyncs).toBe(0);
    expect(client.stats.lastChecksumMismatch).toBeUndefined();
    expect(synchronizationHash(client.state)).toBe(synchronizationHash(host));
    expect(socket.sent).toEqual([{ type: 'ready' }]);
    expect(client.pendingTicks).toBe(0);
    expect(clock.maxPumps).toBe(1);
    expect(clock.tasks).toEqual([]);
  }
  function latencies(from: number, to: number): number[] {
    return deliveries.filter(delivery => delivery.message.type === 'tick' && delivery.at >= from && delivery.at <= to)
      .map(delivery => {
        const message = delivery.message as Extract<HostMessage, { type: 'tick' }>;
        const application = applied.find(value => value.tick === message.tick);
        expect(application).toBeDefined();
        return application!.at - delivery.at;
      });
  }
  return { clock, client, host, socket, sendTick, sendSettings, verify, latencies, applied };
}

for (const cost of [0, 1, 4]) {
  for (const initial of [true, false]) {
    it(`converges a ${initial ? 'snapshot' : 'mid-stream'} 34-tick burst with live arrivals and ${cost}ms consumption`, async () => {
      const run = await stream(cost);
      const burstAt = initial ? 0 : 500;
      if (!initial) for (let at = 0; at < burstAt; at += interval(2)) run.sendTick(at);
      for (let i = 0; i < 34; i++) run.sendTick(burstAt);
      // First new tick is ONE interval after the burst, not 34 intervals later.
      for (let i = 1; i <= 100; i++) run.sendTick(burstAt + i * interval(2));
      let heartbeats = 0;
      let maxHeartbeatGap = 0;
      let previous = 0;
      for (let at = 16; at <= burstAt + 3000; at += 16) run.clock.add(at, () => {
        maxHeartbeatGap = Math.max(maxHeartbeatGap, run.clock.now - previous);
        previous = run.clock.now; heartbeats++;
      });
      run.clock.run(burstAt + 5000);
      run.verify();
      const latency = run.latencies(burstAt + 1500, burstAt + 2900);
      expect(latency.length).toBeGreaterThan(40);
      expect(Math.max(...latency)).toBeLessThanOrEqual(PLAYBACK_DELAY_MS + 2 * interval(2) + cost);
      expect(Math.min(...latency)).toBeGreaterThanOrEqual(PLAYBACK_DELAY_MS - interval(2));
      expect(heartbeats).toBe(Math.floor((burstAt + 3000) / 16));
      const maxBatchMs = cost === 0 ? 0 : Math.ceil(PLAYBACK_BUDGET_MS / cost) * cost;
      expect(maxHeartbeatGap).toBeLessThanOrEqual(16 + maxBatchMs);
      console.info(JSON.stringify({ scenario: initial ? 'snapshot' : 'mid-stream', cost,
        steadyLatencyMs: [Math.min(...latency), Math.max(...latency)], maxHeartbeatGap }));
    });
  }
}

it('retains a healthy low-latency buffer at 10x, including many settings messages', async () => {
  const run = await stream(0);
  for (let at = 0; at <= 300; at += 5) {
    run.sendTick(at, 5);
    run.sendSettings(at, 5);
  }
  run.clock.run(PLAYBACK_DELAY_MS - 1);
  expect(run.applied).toEqual([]);
  expect(run.client.pendingTicks).toBe(Math.floor(PLAYBACK_DELAY_MS / 5));
  run.clock.run(1000);
  run.verify();
  for (const latency of run.latencies(0, 300)) expect(latency).toBeCloseTo(PLAYBACK_DELAY_MS, 6);
});

it('absorbs normal LAN arrival jitter at 1.7x without accelerating the healthy timeline', async () => {
  const run = await stream(4);
  for (let i = 0; i < 40; i++) run.sendTick(i * interval(2) + (i % 3) * 7);
  run.clock.run(2000);
  run.verify();
  for (let i = 0; i < run.applied.length; i++) {
    expect(run.applied[i].at).toBeCloseTo(PLAYBACK_DELAY_MS + i * interval(2), 6);
  }
});

it('recovers an event-loop stall, speed transitions and pause/resume without changing authoritative order', async () => {
  const run = await stream(4);
  for (let at = 0; at < 500; at += interval(2)) run.sendTick(at);
  run.clock.add(500, () => { run.clock.now += 600; }); // Browser blocked; arrivals still accumulate independently.
  for (let at = 500; at < 2000; at += interval(2)) run.sendTick(at);
  run.sendSettings(2000, 5);
  for (let at = 2000; at < 2300; at += interval(5)) run.sendTick(at, 5);
  run.sendSettings(2300, 0);
  for (let at = 2300; at < 2600; at += interval(0)) run.sendTick(at, 0);
  run.sendSettings(2600, 0, true);
  run.sendSettings(4000, 2);
  for (let i = 0; i < 40; i++) run.sendTick(4000 + i * interval(2));
  run.clock.run(3900);
  expect(run.applied.at(-1)?.settings.paused).toBe(true);
  expect(run.client.pendingTicks).toBe(0);
  run.clock.run(6000);
  run.verify();
  for (const latency of run.latencies(4000, 5200)) expect(latency).toBeCloseTo(PLAYBACK_DELAY_MS, 6);
  expect(Math.max(...run.latencies(1600, 1900))).toBeLessThanOrEqual(PLAYBACK_DELAY_MS + 2 * interval(2) + 4);
});

/** A poisoned hash on tick 10 with two further ticks queued behind it. The
 * mismatch evidence must not depend on how expensive each tick was. */
async function divergence(cost: number) {
  const run = await stream(cost);
  for (let i = 0; i < 9; i++) run.sendTick(i * interval(2));
  const queued = 9 * interval(2) + 5; // Before tick 10's due time, after tick 9's arrival.
  run.sendTick(queued, 2, 'corrupted-host-hash');
  const actualHash = synchronizationHash(run.host); // True state hash at tick 10.
  run.sendTick(queued, 2);
  run.sendTick(queued, 2);
  run.clock.run(1500);
  const { client, host } = run;
  expect(client.stats.resyncs).toBe(1);
  expect(client.state.tick).toBe(10);
  expect(client.pendingTicks).toBe(0); // The poisoned stream discarded its queued ticks.
  run.socket.receive({ type: 'snapshot', state: host, settings: settings(2) });
  run.sendTick(2000); // Host steps to 13; the client re-enters lockstep.
  run.clock.run(2200);
  expect(client.stats.checks).toBe(11); // Nine clean, one rejected, one after recovery.
  expect(synchronizationHash(client.state)).toBe(synchronizationHash(host));
  return { client, host, actualHash };
}

it('paces heavy 8ms ticks one step per pump through deep backlog and still catches up', async () => {
  const run = await stream(8);
  for (let at = 0; at < 500; at += interval(2)) run.sendTick(at);
  run.clock.add(500, () => { run.clock.now += 600; }); // Main thread frozen 600ms; arrivals queue independently.
  for (let at = 500; at < 2000; at += interval(2)) run.sendTick(at);
  run.clock.run(6000);
  run.verify();
  // No pump ever stepped two heavy ticks: the 600ms backlog drains one 8ms
  // step per pump with immediate rescheduling, not 2-3-tick stall frames.
  expect(Math.max(...run.clock.pumpTicks)).toBe(1);
  expect(run.clock.pumpTicks.every(ticks => ticks <= 1)).toBe(true);
  // The stream stays caught up afterwards: bounded steady latency, zero resyncs.
  const latency = run.latencies(1500, 1900);
  expect(latency.length).toBeGreaterThanOrEqual(10);
  expect(Math.max(...latency)).toBeLessThanOrEqual(PLAYBACK_DELAY_MS + 2 * interval(2) + 8);
  expect(Math.min(...latency)).toBeGreaterThanOrEqual(PLAYBACK_DELAY_MS - interval(2));
});

it('catches a poisoned checksum under heavy single-tick pacing exactly like a cheap stream', async () => {
  const heavy = await divergence(8);
  const light = await divergence(0);
  const evidence = {
    version: SHARED_VERSION, player: 2, generation: 0, matchSeed: heavy.host.matchSeed,
    hostTick: 10, localTick: 10, receivedTick: 12, pendingTicks: 2,
    expectedHash: 'corrupted-host-hash', actualHash: heavy.actualHash,
  };
  expect(heavy.client.stats.lastChecksumMismatch).toEqual(evidence);
  // Identical desync detection regardless of per-tick cost.
  expect(light.client.stats.lastChecksumMismatch).toEqual(evidence);
  expect(synchronizationHash(light.client.state)).toBe(synchronizationHash(light.host));
});
