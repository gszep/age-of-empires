import type { Command } from '../sim/types';
import type { RejectedCommand, StrategyInputMessage } from '../protocol/types';
import type { Strategy } from '../headless/runner';
import { validateCommand } from '../protocol/validate';
import { TICK_SECONDS } from '../sim/data';

export const MAX_LIVE_COMMANDS = 64;
export type LiveControllerStatus =
  | { phase: 'requesting'; tick: number }
  | { phase: 'received'; tick: number; commands: number }
  | { phase: 'discarded'; reason: string }
  | { phase: 'failed'; reason: string }
  | { phase: 'stopped' };

export interface LiveControllerOptions {
  /** A fresh Strategy per lifecycle. stop() is terminal, not a reusable abort API. */
  createStrategy: () => Strategy;
  timeoutMs?: number;
  /** Wall-clock minimum between request starts, independent of simulation speed. */
  decisionIntervalMs?: number;
  onStatus?: (status: LiveControllerStatus) => void;
}

/** One out-of-band P2 request and one bounded batch; never awaited by a tick.
 * Cancellation abandons the result immediately, but retains the physical request
 * lock until decide, explicit physical drain, AND stop settle. An abort race's
 * logical completion is not evidence that its underlying work has ended.
 */
export class LiveController {
  private strategy?: Strategy;
  private inFlight?: { cancel: () => void };
  private stopping?: Promise<void>;
  private buffered?: { generation: number; commands: Command[] };
  private rejected: RejectedCommand[] = [];
  private generation?: number;
  private epoch = 0;
  private active = true;
  private stopped = false;
  private failed = false;
  private drainFailed = false;
  private lastFailureReason?: string;
  private nextRequestAt = -Infinity;
  private readonly timeoutMs: number;
  private readonly intervalMs: number;

  constructor(private readonly options: LiveControllerOptions) {
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.intervalMs = options.decisionIntervalMs ?? 1000;
    if (!Number.isFinite(this.timeoutMs) || this.timeoutMs < 1 || this.timeoutMs > 300_000
      || !Number.isFinite(this.intervalMs) || this.intervalMs < 100 || this.intervalMs > 60_000) {
      throw new Error('Invalid live controller timeout or cadence');
    }
  }

  private report(status: LiveControllerStatus): void {
    if (status.phase === 'failed') this.lastFailureReason = status.reason;
    // Telemetry must not break ownership, cleanup, or the authoritative loop.
    try { this.options.onStatus?.(status); } catch { /* observer only */ }
  }

  /** Terminal failure survives pause/reconnect; only explicit restart clears it. */
  get failureReason(): string | undefined { return this.lastFailureReason; }

  canRequest(): boolean {
    return this.active && !this.stopped && !this.failed && !this.inFlight
      && !this.stopping && !this.buffered && performance.now() >= this.nextRequestAt;
  }

  private disposeStrategy(): void {
    const strategy = this.strategy;
    this.strategy = undefined;
    if (!strategy) return;
    try {
      const stopping = Promise.resolve(strategy.stop?.()).catch(() => {
        this.failed = true;
        this.report({ phase: 'failed', reason: 'Strategy cleanup failed' });
      }).finally(() => {
        if (this.stopping === stopping) this.stopping = undefined;
      });
      this.stopping = stopping;
    } catch {
      this.failed = true;
      this.report({ phase: 'failed', reason: 'Strategy cleanup failed' });
    }
  }

  private invalidate(reason: string): void {
    this.epoch++;
    this.buffered = undefined;
    this.rejected = [];
    this.inFlight?.cancel();
    this.disposeStrategy();
    this.report({ phase: 'discarded', reason });
  }

  reset(generation: number): void {
    if (!this.drainFailed) {
      this.failed = false;
      this.lastFailureReason = undefined;
    }
    this.generation = generation;
    this.invalidate('Match generation changed');
  }

  setActive(active: boolean): void {
    if (active === this.active) return;
    this.active = active;
    if (!active) this.invalidate('Match inactive');
  }

  dequeueCommands(_currentTick: number, generation: number): Command[] {
    const batch = this.buffered;
    this.buffered = undefined;
    if (!batch || !this.active || this.stopped || batch.generation !== generation) return [];
    // A slow decision is valid at the next tick after receipt, not only its
    // observation tick. applyCommand rechecks current-state legality in order.
    return batch.commands;
  }

  /** Only the single dequeued batch (at most MAX_LIVE_COMMANDS) can reject
   * between decisions. Preserve authoritative semantic feedback for Strategy.
   */
  recordRejection(tick: number, command: Command, reason: string): void {
    this.rejected.push({ time: tick * TICK_SECONDS, player: 2, command: structuredClone(command), reason });
  }

  async requestDecision(input: StrategyInputMessage, tick: number, generation: number): Promise<void> {
    if (this.generation !== generation) this.reset(generation);
    if (!this.canRequest()) return;
    this.nextRequestAt = performance.now() + this.intervalMs;
    const epoch = this.epoch;
    let cancel!: () => void;
    const cancelled = new Promise<undefined>(resolve => { cancel = () => resolve(undefined); });
    const flight = { cancel };
    this.inFlight = flight;
    let dispatched = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const fail = (reason: string) => {
      this.failed = true;
      this.buffered = undefined;
      this.disposeStrategy();
      this.report({ phase: 'failed', reason });
    };
    try {
      // Clone before crossing the Strategy boundary, including nested memory.
      const snapshot = structuredClone({ ...input, rejected: [...input.rejected, ...this.rejected] });
      this.rejected = [];
      this.strategy ??= this.options.createStrategy();
      const strategy = this.strategy;
      this.report({ phase: 'requesting', tick });
      dispatched = true;
      const decision = Promise.resolve().then(() => {
        if (epoch !== this.epoch || this.stopped) return undefined;
        return strategy.decide(snapshot);
      });
      const releaseAfterDrain = async () => {
        try {
          if (strategy.drain) await strategy.drain();
          if (this.inFlight === flight) this.inFlight = undefined;
        } catch {
          // Failed drainage cannot establish that physical work ended. Keep
          // the lock even across reset, rather than risk overlapping requests.
          this.drainFailed = true;
          fail('Strategy drain failed');
        }
      };
      void decision.then(releaseAfterDrain, releaseAfterDrain);
      const timeout = Symbol('timeout');
      const result = await Promise.race([
        decision, cancelled,
        new Promise<typeof timeout>(resolve => { timer = setTimeout(() => resolve(timeout), this.timeoutMs); }),
      ]);
      if (epoch !== this.epoch || this.stopped || !this.active || this.failed) return;
      if (result === timeout) { fail('Strategy timed out'); return; }
      if (!Array.isArray(result) || result.length > MAX_LIVE_COMMANDS
        || result.some(command => !validateCommand(command) || command.player !== 2)) {
        fail('Invalid P2 command batch'); return;
      }
      this.buffered = { generation, commands: structuredClone(result) };
      this.report({ phase: 'received', tick, commands: result.length });
    } catch {
      if (epoch === this.epoch && !this.stopped) fail('Strategy decision failed');
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      // A constructor/clone failure never dispatched a physical request.
      if (!dispatched && this.inFlight === flight) this.inFlight = undefined;
    }
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.invalidate('Controller stopped');
    this.report({ phase: 'stopped' });
  }
}
