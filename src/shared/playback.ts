import { TICK_SECONDS } from '../sim/data';
import { SHARED_SPEEDS, type HostMessage } from './protocol';

type PlaybackMessage = Extract<HostMessage, { type: 'tick' | 'settings' }>;
type PlaybackSegment = { milliseconds: number };
/** Wall-clock jitter allowance, independent of game speed. Engineering policy,
 * not a gameplay rule. Timers drain bounded batches and yield to rendering. */
export const PLAYBACK_DELAY_MS = 100;
export const PLAYBACK_BUDGET_MS = 4;

export class TickPlayback {
  // Sum tick durations at their own speeds, not queue entries. Pause separates
  // timelines: future resumed ticks must not accelerate pre-pause playback.
  private segment: PlaybackSegment = { milliseconds: 0 };
  private queue: { message: PlaybackMessage; arrived: number; segment: PlaybackSegment }[] = [];
  private head = 0;
  private due?: number;
  private previousDue?: number;
  private interval = TICK_SECONDS * 1000;
  pendingTicks = 0;

  enqueue(message: PlaybackMessage, arrived: number): void {
    this.queue.push({ message, arrived, segment: this.segment });
    if (message.type === 'tick') {
      this.pendingTicks++;
      this.segment.milliseconds += TICK_SECONDS * 1000 / SHARED_SPEEDS[message.settings.speed];
    } else if (message.settings.paused) this.segment = { milliseconds: 0 };
  }

  clear(): void {
    this.queue = []; this.head = 0; this.pendingTicks = 0;
    this.segment = { milliseconds: 0 };
    this.due = undefined; this.previousDue = undefined;
  }

  /** Returns the delay until the next batch, or undefined when nothing remains. */
  drain(clock: () => number, consume: (message: PlaybackMessage) => void): number | undefined {
    const started = clock();
    let count = 0;
    while (this.head < this.queue.length) {
      if (count && (clock() - started >= PLAYBACK_BUDGET_MS || count >= 32)) break;
      const entry = this.queue[this.head];
      if (entry.message.type === 'tick') {
        this.due ??= entry.arrived + PLAYBACK_DELAY_MS;
        if (clock() < this.due) break;
        this.previousDue = this.due;
        const nominal = TICK_SECONDS * 1000 / SHARED_SPEEDS[entry.message.settings.speed];
        entry.segment.milliseconds = Math.max(0, entry.segment.milliseconds - nominal);
        // Keep the 100 ms buffer plus one tick of packetization tolerance.
        // Catch up at at most 2x the authoritative speed, without changing sim
        // time or skipping messages. Set the NEXT deadline here, before the
        // budget check can yield; correcting only on early pumps never works
        // with the client's single timer (especially a 4 ms consume).
        const excess = Math.max(0, entry.segment.milliseconds - PLAYBACK_DELAY_MS - nominal);
        this.interval = nominal - Math.min(nominal / 2, excess);
        this.due += this.interval;
        this.pendingTicks--;
      } else if (entry.message.settings.paused) {
        // Pause arrives after the last tick. Resume gets a fresh wall-clock anchor.
        this.due = undefined; this.previousDue = undefined;
      }
      this.head++;
      count++;
      consume(entry.message);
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
