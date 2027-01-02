import { TICK_SECONDS } from '../sim/data';
import { SHARED_SPEEDS, type HostMessage } from './protocol';

type PlaybackMessage = Extract<HostMessage, { type: 'tick' | 'settings' }>;
type PlaybackSegment = { milliseconds: number };
/**
 * Adaptive wall-clock jitter allowance, independent of game speed (#443).
 * Starts at a snappy 25 ms floor for clean LAN/Tailscale links, smoothly
 * widens up to 100 ms when observed arrival jitter warrants it, and smoothly
 * tightens back down once arrivals stabilize.
 * Engineering policy, not a gameplay rule. Timers drain bounded batches and
 * yield to rendering.
 */
export const PLAYBACK_DELAY_MS = 25;
export const PLAYBACK_MIN_DELAY_MS = PLAYBACK_DELAY_MS;
export const PLAYBACK_MAX_DELAY_MS = 100;
export const PLAYBACK_BUDGET_MS = 10;
/**
 * Measured per-tick drain cost at or above this level marks the stream as
 * CPU-heavy: a second back-to-back tick would overrun a 60 fps frame slice,
 * so each pump steps at most one tick and immediately reschedules. The
 * MessageChannel yield keeps deep-backlog catch-up moving one tick per
 * macrotask while rendering gets an opportunity between pumps, instead of
 * spiralling into multi-tick stall frames. Cheaper streams keep batching
 * ticks inside PLAYBACK_BUDGET_MS exactly as before.
 */
export const PLAYBACK_HEAVY_TICK_MS = 6;

const JITTER_DEADBAND_MS = 12;
const JITTER_GAIN = 2.5;
const JITTER_ATTACK = 0.25;
const JITTER_DECAY = 0.05;
const STALL_REANCHOR_MS = 250;

export class TickPlayback {
  // Sum tick durations at their own speeds, not queue entries. Pause separates
  // timelines: future resumed ticks must not accelerate pre-pause playback.
  private segment: PlaybackSegment = { milliseconds: 0 };
  private queue: { message: PlaybackMessage; arrived: number; segment: PlaybackSegment }[] = [];
  private head = 0;
  private due?: number;
  private previousDue?: number;
  private interval = TICK_SECONDS * 1000;
  private jitterMs = 0;
  /** Exponential moving average of one tick's consume cost (step + any hash). */
  private tickCostEmaMs = 0;
  private expectedArrival?: number;
  private _targetDelayMs = PLAYBACK_MIN_DELAY_MS;
  pendingTicks = 0;

  /** Current adaptive jitter buffer target in milliseconds (`[25, 100]`). */
  get targetDelayMs(): number {
    return this._targetDelayMs;
  }

  private recomputeTargetDelay(): void {
    const excess = Math.max(0, this.jitterMs - JITTER_DEADBAND_MS);
    this._targetDelayMs = Math.max(
      PLAYBACK_MIN_DELAY_MS,
      Math.min(PLAYBACK_MAX_DELAY_MS, PLAYBACK_MIN_DELAY_MS + excess * JITTER_GAIN),
    );
  }

  /**
   * Minimum-envelope transit-jitter estimator (RFC 3550 inspired):
   * tracks the zero-jitter arrival line `expectedArrival` so TCP head-of-line
   * coalescing still measures true packet queuing delay while harmless 16 ms
   * host-timer quantization and <= 12 ms LAN jitter stay pinned at 25 ms.
   */
  private observeArrival(nominal: number, arrived: number): void {
    if (this.expectedArrival === undefined) {
      this.expectedArrival = arrived;
      return;
    }
    this.expectedArrival += nominal;
    const rawOffset = arrived - this.expectedArrival;
    if (rawOffset > STALL_REANCHOR_MS) {
      // Isolated browser freeze or long pause recovery: re-anchor baseline
      // without poisoning steady-state network jitter estimation.
      this.expectedArrival = arrived;
      return;
    }
    let sampleJitter = 0;
    if (rawOffset < 0) {
      // Earlier arrival reveals a cleaner transit envelope (or burst arrival).
      this.expectedArrival = arrived;
    } else {
      sampleJitter = Math.min(PLAYBACK_MAX_DELAY_MS, rawOffset);
      // Slowly track gentle positive clock drift so long sessions stay anchored.
      this.expectedArrival += Math.min(rawOffset, 1.5);
    }
    const rate = sampleJitter > this.jitterMs ? JITTER_ATTACK : JITTER_DECAY;
    this.jitterMs += (sampleJitter - this.jitterMs) * rate;
    this.recomputeTargetDelay();
  }

  enqueue(message: PlaybackMessage, arrived: number): void {
    this.queue.push({ message, arrived, segment: this.segment });
    if (message.type === 'tick') {
      const nominal = TICK_SECONDS * 1000 / SHARED_SPEEDS[message.settings.speed];
      this.pendingTicks++;
      this.segment.milliseconds += nominal;
      this.observeArrival(nominal, arrived);
    } else if (message.settings.paused) {
      this.segment = { milliseconds: 0 };
      this.expectedArrival = undefined;
    }
  }

  clear(): void {
    this.queue = []; this.head = 0; this.pendingTicks = 0;
    this.segment = { milliseconds: 0 };
    this.due = undefined; this.previousDue = undefined;
    this.jitterMs = 0;
    this.expectedArrival = undefined;
    this.tickCostEmaMs = 0;
    this._targetDelayMs = PLAYBACK_MIN_DELAY_MS;
  }

  /** Returns the delay until the next batch, or undefined when nothing remains. */
  drain(clock: () => number, consume: (message: PlaybackMessage) => void): number | undefined {
    const started = clock();
    let count = 0;
    let ticks = 0;
    while (this.head < this.queue.length) {
      const entry = this.queue[this.head];
      const message = entry.message;
      const elapsed = clock() - started;
      if (count && (elapsed >= PLAYBACK_BUDGET_MS || count >= 32)) break;
      // A synchronizationHash pass is a second full sweep over authoritative
      // state, and it must hash exactly the state its own tick produced. Never
      // couple it onto a slice that already stepped the simulation: a hash
      // tick always opens a fresh slice, so the worst frame is one tick plus
      // its hash verification instead of several ticks plus the hash.
      if (ticks && message.type === 'tick' && message.hash !== undefined) break;
      // Heavy boards (>= PLAYBACK_HEAVY_TICK_MS per step) yield after one
      // tick: breaking before a predicted overrun keeps catch-up chaining
      // through immediate rescheduling without multi-tick stall cascades.
      if (count && message.type === 'tick' && this.tickCostEmaMs >= PLAYBACK_HEAVY_TICK_MS
        && elapsed + this.tickCostEmaMs > PLAYBACK_BUDGET_MS) break;
      if (message.type === 'tick') {
        const delayTarget = this._targetDelayMs;
        this.due ??= entry.arrived + delayTarget;
        if (clock() < this.due) break;
        // True network underrun (queue ran dry and a single late packet arrived
        // past its deadline): re-anchor to arrival so subsequent packets don't
        // starve immediately. Never re-anchor during multi-tick backlog catch-up.
        if (this.pendingTicks === 1 && entry.arrived > this.due) {
          this.due = entry.arrived;
        }
        this.previousDue = this.due;
        const nominal = TICK_SECONDS * 1000 / SHARED_SPEEDS[message.settings.speed];
        entry.segment.milliseconds = Math.max(0, entry.segment.milliseconds - nominal);
        // Keep the adaptive buffer plus one tick of packetization tolerance.
        // Catch up at at most 2x the authoritative speed, without changing sim
        // time or skipping messages. Set the NEXT deadline here, before the
        // budget check can yield; correcting only on early pumps never works
        // with the client's single timer.
        const excess = Math.max(0, entry.segment.milliseconds - delayTarget - nominal);
        let step = nominal - Math.min(nominal / 2, excess);
        if (excess === 0 && delayTarget > PLAYBACK_MIN_DELAY_MS) {
          const currentLead = this.due - entry.arrived;
          const deficit = delayTarget - currentLead;
          if (deficit > 5) {
            step += Math.min(nominal * 0.12, deficit * 0.25);
          }
        }
        this.interval = step;
        this.due += this.interval;
        this.pendingTicks--;
      } else if (message.settings.paused) {
        // Pause arrives after the last tick. Resume gets a fresh wall-clock anchor.
        this.due = undefined; this.previousDue = undefined;
      }
      const queue = this.queue;
      const before = clock();
      this.head++;
      count++;
      consume(message);
      if (message.type === 'tick') {
        ticks++;
        // Track the real frame cost of one tick (step, plus any hash pass) so
        // the next drain can predict a heavy step before it stalls a slice.
        // A consume that abandoned this stream via clear() must not seed the
        // next stream's estimate.
        if (this.queue === queue) {
          const sample = clock() - before;
          this.tickCostEmaMs = this.tickCostEmaMs === 0
            ? sample
            : this.tickCostEmaMs + (sample - this.tickCostEmaMs) * 0.5;
        }
      }
    }
    if (this.head === this.queue.length) { this.queue = []; this.head = 0; return; }
    if (this.head > 256) { this.queue.splice(0, this.head); this.head = 0; }
    return this.queue[this.head].message.type === 'tick'
      ? Math.max(0, (this.due ?? clock()) - clock()) : 0;
  }

  alpha(now: number): number {
    return this.previousDue === undefined ? 1 : Math.max(0, Math.min(1, (now - this.previousDue) / this.interval));
  }
}
