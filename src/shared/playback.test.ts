import { describe, expect, it } from 'vitest';
import {
  TickPlayback,
  PLAYBACK_BUDGET_MS,
  PLAYBACK_DELAY_MS,
  PLAYBACK_MAX_DELAY_MS,
  PLAYBACK_MIN_DELAY_MS,
} from './playback';
import type { Command } from '../sim/types';
import type { HostMessage } from './protocol';

const tick = (number: number, speed = 0, commands?: Command[], hash?: string): Extract<HostMessage, { type: 'tick' }> => ({
  type: 'tick', tick: number, commands: commands ?? [], settings: { speed, paused: false, generation: 0 }, hash,
});

describe('bounded network playback', () => {
  it('paces a packet burst and interpolates between simulation ticks', () => {
    const playback = new TickPlayback();
    const applied: number[] = [];
    for (let i = 1; i <= 4; i++) playback.enqueue(tick(i), 0);
    let now = 0;
    const drain = () => playback.drain(() => now, message => { if (message.type === 'tick') applied.push(message.tick); });
    expect(drain()).toBe(PLAYBACK_DELAY_MS);
    expect(applied).toEqual([]);
    now = PLAYBACK_DELAY_MS; drain();
    expect(applied).toEqual([1]);
    // 3 ticks left (150 ms) exceed 25 ms + 50 ms nominal -> catch-up halves nominal (25 ms).
    expect(playback.alpha(PLAYBACK_DELAY_MS + 12.5)).toBe(0.5);
    now = PLAYBACK_DELAY_MS + 25; drain();
    expect(applied).toEqual([1, 2]);
    now = PLAYBACK_DELAY_MS + 150; drain();
    expect(applied).toEqual([1, 2, 3, 4]);
    expect(playback.pendingTicks).toBe(0);
  });

  it('uses the same wall-clock jitter buffer at fast-forward and yields during expensive catch-up', () => {
    const playback = new TickPlayback();
    for (let i = 1; i <= 100; i++) playback.enqueue(tick(i, 5), 0);
    let now = PLAYBACK_DELAY_MS - 1;
    let count = 0;
    expect(playback.drain(() => now, () => count++)).toBe(1);
    now = 1000;
    playback.drain(() => now, () => { count++; now += 4; });
    // 3 ticks * 4 ms = 12 ms >= 10 ms budget -> yields instead of draining all 100 ticks.
    expect(count).toBe(Math.ceil(PLAYBACK_BUDGET_MS / 4));
    expect(playback.pendingTicks).toBe(100 - count);
  });

  it('drains pre-pause ticks in order and starts a fresh buffer after a long pause', () => {
    const playback = new TickPlayback();
    const applied: string[] = [];
    playback.enqueue(tick(1), 0);
    playback.enqueue({ type: 'settings', settings: { speed: 0, paused: true, generation: 0 } }, 10);
    const consume = (message: { type: string }) => applied.push(message.type);
    playback.drain(() => PLAYBACK_DELAY_MS - 1, consume);
    expect(applied).toEqual([]);
    playback.drain(() => PLAYBACK_DELAY_MS, consume);
    expect(applied).toEqual(['tick', 'settings']);
    expect(playback.alpha(PLAYBACK_DELAY_MS)).toBe(1);
    playback.enqueue(tick(2), 10_000);
    expect(playback.drain(() => 10_000, consume)).toBe(PLAYBACK_DELAY_MS);
    playback.drain(() => 10_000 + PLAYBACK_DELAY_MS, consume);
    expect(applied).toEqual(['tick', 'settings', 'tick']);
  });

  it('can abandon a failed stream during delivery without executing queued stale commands', () => {
    const playback = new TickPlayback();
    playback.enqueue(tick(1), 0); playback.enqueue(tick(2), 0);
    let applied = 0;
    playback.drain(() => 1000, () => { applied++; playback.clear(); });
    expect(applied).toBe(1);
    expect(playback.pendingTicks).toBe(0);
  });

  it('adapts interval when speed changes mid-stream without losing order', () => {
    const playback = new TickPlayback();
    const applied: number[] = [];

    playback.enqueue(tick(1, 0), 0);
    playback.enqueue({ type: 'settings', settings: { speed: 2, paused: false, generation: 0 } }, 50);
    playback.enqueue(tick(2, 2), 50);

    let now = 0;
    const consume = (message: HostMessage) => {
      if (message.type === 'tick') applied.push(message.tick);
    };

    playback.drain(() => now, consume);
    now = PLAYBACK_DELAY_MS;
    playback.drain(() => now, consume);
    expect(applied).toEqual([1]);

    // Tick 1 interval was 50ms (1.0x). Due after tick 1 = PLAYBACK_DELAY_MS + 50.
    now = PLAYBACK_DELAY_MS + 50;
    playback.drain(() => now, consume);
    expect(applied).toEqual([1, 2]);
  });

  it('pause/resume resets due anchor and applies pause message in order', () => {
    const playback = new TickPlayback();
    const applied: string[] = [];

    playback.enqueue(tick(1), 0);
    playback.enqueue({ type: 'settings', settings: { speed: 0, paused: true, generation: 0 } }, 50);
    playback.enqueue(tick(2), 10_000);

    let now = 0;
    playback.drain(() => now, () => {});
    now = PLAYBACK_DELAY_MS;
    playback.drain(() => now, message => applied.push(message.type === 'tick' ? 'T' : 'P'));
    expect(applied).toEqual(['T', 'P']);

    // Tick 2 arrives at 10,000, due at 10,000 + PLAYBACK_DELAY_MS.
    now = 10_000 + PLAYBACK_DELAY_MS;
    playback.drain(() => now, message => applied.push(message.type === 'tick' ? 'T' : 'P'));
    expect(applied).toEqual(['T', 'P', 'T']);
  });

  it('respects 10ms budget and 32-tick max per drain call', () => {
    const playback = new TickPlayback();
    for (let i = 1; i <= 100; i++) playback.enqueue(tick(i), 0);

    let now = 200;
    let consumed = 0;
    playback.drain(() => now, () => { consumed++; now += 3; });

    expect(PLAYBACK_BUDGET_MS).toBe(10);
    expect(consumed).toBe(4); // 4 * 3ms = 12ms >= 10ms budget, yields cleanly
    expect(playback.pendingTicks).toBe(96);
  });

  it('applies bounded interpolation with correct alpha between ticks', () => {
    const playback = new TickPlayback();
    const applied: number[] = [];

    // Enqueue 2 ticks spaced by nominal 50ms so no catch-up acceleration triggers.
    playback.enqueue(tick(1), 0);
    playback.enqueue(tick(2), 50);

    let now = 0;
    playback.drain(() => now, () => {});
    now = PLAYBACK_DELAY_MS;
    playback.drain(() => now, message => { if (message.type === 'tick') applied.push(message.tick); });

    expect(applied).toEqual([1]);
    expect(playback.alpha(PLAYBACK_DELAY_MS)).toBe(0);
    expect(playback.alpha(PLAYBACK_DELAY_MS + 25)).toBe(0.5);
    expect(playback.alpha(PLAYBACK_DELAY_MS + 50)).toBeCloseTo(1, 5);
  });

  it('caps zero-cost drains at 32 messages, including settings', () => {
    const playback = new TickPlayback();
    for (let i = 1; i <= 50; i++) {
      playback.enqueue(tick(i), 0);
      playback.enqueue({ type: 'settings', settings: tick(i).settings }, 0);
    }
    let consumed = 0;
    expect(playback.drain(() => 10_000, () => consumed++)).toBe(0);
    expect(consumed).toBe(32);
    expect(playback.pendingTicks).toBe(34);
  });

  it('schedules catch-up before yielding a full budget consume and interpolates on that deadline', () => {
    const playback = new TickPlayback();
    for (let i = 1; i <= 34; i++) playback.enqueue(tick(i, 2), 0);
    let now = PLAYBACK_DELAY_MS;
    let consumed = 0;
    const delay = playback.drain(() => now, () => { consumed++; now += PLAYBACK_BUDGET_MS; });
    const catchUpInterval = 50 / 1.7 / 2;
    expect(consumed).toBe(1);
    expect(delay).toBeCloseTo(catchUpInterval - PLAYBACK_BUDGET_MS);
    expect(playback.alpha(PLAYBACK_DELAY_MS)).toBe(0);
    expect(playback.alpha(PLAYBACK_DELAY_MS + catchUpInterval / 2)).toBeCloseTo(0.5);
    expect(playback.alpha(PLAYBACK_DELAY_MS + catchUpInterval)).toBeCloseTo(1);
    expect(playback.alpha(0)).toBe(0);
    expect(playback.alpha(1000)).toBe(1);
    playback.clear();
    playback.enqueue(tick(35), 1000);
    expect(playback.drain(() => 1000, () => consumed++)).toBe(PLAYBACK_DELAY_MS);
    expect(playback.alpha(1000)).toBe(1);
    expect(consumed).toBe(1);
  });

  it('does not count settings or ticks after a pause as current backlog', () => {
    const playback = new TickPlayback();
    playback.enqueue(tick(1), 0);
    playback.enqueue(tick(2), 0);
    for (let i = 0; i < 50; i++) playback.enqueue({ type: 'settings', settings: tick(1).settings }, 0);
    playback.enqueue({ type: 'settings', settings: { ...tick(1).settings, paused: true } }, 0);
    for (let i = 3; i < 100; i++) playback.enqueue(tick(i, 5), 10_000);
    let now = PLAYBACK_DELAY_MS;
    const applied: number[] = [];
    const delay = playback.drain(() => now, message => {
      if (message.type === 'tick') applied.push(message.tick);
      now += PLAYBACK_BUDGET_MS;
    });
    expect(applied).toEqual([1]);
    expect(delay).toBe(50 - PLAYBACK_BUDGET_MS);
    expect(playback.alpha(PLAYBACK_DELAY_MS + 25)).toBe(0.5);
  });

  it('adapts smoothly: starts at 25ms on clean LAN, widens up to 100ms under WAN jitter, and tightens back down', () => {
    const playback = new TickPlayback();
    const nominal = 50 / 1.7;
    expect(playback.targetDelayMs).toBe(PLAYBACK_MIN_DELAY_MS);
    expect(PLAYBACK_MIN_DELAY_MS).toBe(25);
    expect(PLAYBACK_MAX_DELAY_MS).toBe(100);

    // 1. Clean LAN stream (16ms host-timer quantization: alternating 32/32/16 ms around 29.41 ms): stays at 25 ms!
    let t = 0;
    let seq = 1;
    const lanGaps = [32, 32, 16];
    for (let i = 0; i < 60; i++) {
      playback.enqueue(tick(seq++, 2), t);
      playback.drain(() => t + 25, () => {});
      t += lanGaps[i % lanGaps.length];
    }
    expect(playback.targetDelayMs).toBe(PLAYBACK_MIN_DELAY_MS);

    // 2. Heavy TCP/WAN jitter (packets delayed up to +65 ms with monotonic arrival): widens toward 100 ms!
    const wanOffsets = [0, 55, 5, 65, 0, 50];
    let base = t;
    let prevArrived = t;
    for (let i = 0; i < 40; i++) {
      const arrived = Math.max(prevArrived, base + wanOffsets[i % wanOffsets.length]);
      prevArrived = arrived;
      playback.enqueue(tick(seq++, 2), arrived);
      playback.drain(() => arrived + 10, () => {});
      base += nominal;
    }
    expect(playback.targetDelayMs).toBeGreaterThanOrEqual(75);
    expect(playback.targetDelayMs).toBeLessThanOrEqual(PLAYBACK_MAX_DELAY_MS);

    // 3. Link recovers to clean LAN: smoothly tightens back down to 25 ms!
    t = prevArrived + nominal;
    for (let i = 0; i < 120; i++) {
      playback.enqueue(tick(seq++, 2), t);
      playback.drain(() => t + 100, () => {});
      t += nominal;
    }
    expect(playback.targetDelayMs).toBe(PLAYBACK_MIN_DELAY_MS);
  });

  it('steps at most one heavy 8ms tick per slice during deep-backlog catch-up and keeps chaining', () => {
    const playback = new TickPlayback();
    for (let i = 1; i <= 40; i++) playback.enqueue(tick(i, 2), 0);
    let now = 1000; // Deep backlog: every deadline is already far in the past.
    const perSlice: number[] = [];
    const delays: number[] = [];
    while (playback.pendingTicks > 0) {
      let stepped = 0;
      const delay = playback.drain(() => now, message => {
        if (message.type === 'tick') { stepped++; now += 8; } // 8 ms stepGame
      });
      perSlice.push(stepped);
      if (delay === undefined) break;
      delays.push(delay);
      if (delay > 0) now += delay;
    }
    // Never 2-3 heavy ticks in one slice: the old budget let 8+8=16 ms slip
    // through and stacked the next backlog behind it.
    expect(perSlice).toEqual(Array.from({ length: 40 }, () => 1));
    // Every slice reschedules immediately, so a genuinely deep backlog still
    // drains tick-by-tick instead of freezing the timeline.
    expect(delays.every(value => value === 0)).toBe(true);
    expect(playback.pendingTicks).toBe(0);
  });

  it('never couples the periodic 15ms hash verification onto a slice that already stepped a tick', () => {
    const playback = new TickPlayback();
    for (let i = 1; i <= 30; i++) playback.enqueue(tick(i, 2, [], i % 10 === 0 ? 'host-hash' : undefined), 0);
    let now = 1000;
    const slices: number[][] = [];
    while (playback.pendingTicks > 0) {
      const slice: number[] = [];
      const delay = playback.drain(() => now, message => {
        if (message.type === 'tick') {
          slice.push(message.tick);
          // 8 ms stepGame plus a 15 ms synchronizationHash on every 10th tick.
          now += message.hash !== undefined ? 8 + 15 : 8;
        }
      });
      if (slice.length) slices.push(slice);
      if (delay === undefined) break;
      if (delay > 0) now += delay;
    }
    // Every hash tick gets its own slice: the worst frame is one tick plus
    // its hash, never several ticks plus the hash (the old 31-45 ms stall).
    expect(slices.every(slice => slice.length === 1)).toBe(true);
    expect(slices.flat()).toEqual(Array.from({ length: 30 }, (_, index) => index + 1));
    expect(playback.pendingTicks).toBe(0);
  });
});
