import { describe, expect, it } from 'vitest';
import { TickPlayback, PLAYBACK_DELAY_MS } from './playback';
import type { Command } from '../sim/types';
import type { HostMessage } from './protocol';

const tick = (number: number, speed = 0, commands?: Command[]): Extract<HostMessage, { type: 'tick' }> => ({
  type: 'tick', tick: number, commands: commands ?? [], settings: { speed, paused: false, generation: 0 },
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
    now = 100; drain();
    expect(applied).toEqual([1]);
    expect(playback.alpha(125)).toBe(0.5);
    now = 150; drain();
    expect(applied).toEqual([1, 2]);
    now = 250; drain();
    expect(applied).toEqual([1, 2, 3, 4]);
    expect(playback.pendingTicks).toBe(0);
  });

  it('uses the same wall-clock jitter buffer at fast-forward and yields during expensive catch-up', () => {
    const playback = new TickPlayback();
    for (let i = 1; i <= 100; i++) playback.enqueue(tick(i, 5), 0);
    let now = 99;
    let count = 0;
    expect(playback.drain(() => now, () => count++)).toBe(1);
    now = 1000;
    playback.drain(() => now, () => { count++; now += 3; });
    expect(count).toBe(2); // yield after crossing the 4 ms budget, not all 100 ticks
    expect(playback.pendingTicks).toBe(98);
  });

  it('drains pre-pause ticks in order and starts a fresh buffer after a long pause', () => {
    const playback = new TickPlayback();
    const applied: string[] = [];
    playback.enqueue(tick(1), 0);
    playback.enqueue({ type: 'settings', settings: { speed: 0, paused: true, generation: 0 } }, 10);
    const consume = (message: { type: string }) => applied.push(message.type);
    playback.drain(() => 99, consume);
    expect(applied).toEqual([]);
    playback.drain(() => 100, consume);
    expect(applied).toEqual(['tick', 'settings']);
    expect(playback.alpha(100)).toBe(1);
    playback.enqueue(tick(2), 10_000);
    expect(playback.drain(() => 10_000, consume)).toBe(100);
    playback.drain(() => 10_100, consume);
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
    // Scenario: Speed metadata changes during playback; interval must follow.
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
    now = 100;
    playback.drain(() => now, consume);
    expect(applied).toEqual([1]); // Tick 1 consumed at t=100

    // Tick 1 interval was 50ms (1.0x). Due after tick 1 = 100 + 50 = 150.
    now = 150;
    playback.drain(() => now, consume);
    expect(applied).toEqual([1, 2]); // Tick 2 consumed at t=150
  });

  it('pause/resume resets due anchor and applies pause message in order', () => {
    const playback = new TickPlayback();
    const applied: string[] = [];

    playback.enqueue(tick(1), 0);
    playback.enqueue({ type: 'settings', settings: { speed: 0, paused: true, generation: 0 } }, 50);
    playback.enqueue(tick(2), 10_000);

    let now = 0;
    playback.drain(() => now, () => {});
    now = 100;
    playback.drain(() => now, message => applied.push(message.type === 'tick' ? 'T' : 'P'));
    expect(applied).toEqual(['T', 'P']);

    // Tick 2 arrives at 10,000, due at 10,000 + 100 = 10,100.
    now = 10_100;
    playback.drain(() => now, message => applied.push(message.type === 'tick' ? 'T' : 'P'));
    expect(applied).toEqual(['T', 'P', 'T']);
  });

  it('respects 4ms budget and 32-tick max per drain call', () => {
    // Scenario: 100 ticks enqueued at t=0 (arrive at t=0), all due at t=100.
    // Drain at t=200 where multiple ticks are due. Consume advances clock by 3ms per tick.
    // At 2 ticks consumed, 6ms elapsed > 4ms budget, so drain stops.
    const playback = new TickPlayback();
    for (let i = 1; i <= 100; i++) playback.enqueue(tick(i), 0);

    let now = 200; // Well past initial due time of 100ms
    let consumed = 0;
    playback.drain(() => now, () => { consumed++; now += 3; });

    expect(consumed).toBe(2); // yield after crossing the 4 ms budget, not all 100 ticks
    expect(playback.pendingTicks).toBeGreaterThan(90);
  });

  it('applies bounded interpolation with correct alpha between ticks', () => {
    const playback = new TickPlayback();
    const applied: number[] = [];

    for (let i = 1; i <= 3; i++) playback.enqueue(tick(i), 0);

    let now = 0;
    playback.drain(() => now, () => {});
    now = 100;
    playback.drain(() => now, message => { if (message.type === 'tick') applied.push(message.tick); });

    // Tick 1 consumed at t=100 (due was 0+100, previousDue set to 100, interval=50 at 1.0x).
    // Alpha formula: (now - previousDue) / interval = (now - 100) / 50
    expect(playback.alpha(100)).toBe(0); // At consumption time
    expect(playback.alpha(125)).toBe(0.5); // Halfway to next tick
    expect(playback.alpha(150)).toBeCloseTo(1, 5); // At next tick boundary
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

  it('schedules catch-up before yielding a full 4ms consume and interpolates on that deadline', () => {
    const playback = new TickPlayback();
    for (let i = 1; i <= 34; i++) playback.enqueue(tick(i, 2), 0);
    let now = 100;
    let consumed = 0;
    const delay = playback.drain(() => now, () => { consumed++; now += 4; });
    const catchUpInterval = 50 / 1.7 / 2;
    expect(consumed).toBe(1);
    expect(delay).toBeCloseTo(catchUpInterval - 4);
    expect(playback.alpha(100)).toBe(0);
    expect(playback.alpha(100 + catchUpInterval / 2)).toBeCloseTo(0.5);
    expect(playback.alpha(100 + catchUpInterval)).toBeCloseTo(1);
    expect(playback.alpha(0)).toBe(0);
    expect(playback.alpha(1000)).toBe(1);
    playback.clear();
    playback.enqueue(tick(35), 1000);
    expect(playback.drain(() => 1000, () => consumed++)).toBe(100);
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
    let now = 100;
    const applied: number[] = [];
    const delay = playback.drain(() => now, message => {
      if (message.type === 'tick') applied.push(message.tick);
      now += 4;
    });
    expect(applied).toEqual([1]);
    expect(delay).toBe(46);
    expect(playback.alpha(125)).toBe(0.5);
  });
});
