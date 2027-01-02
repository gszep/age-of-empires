import type { Command, PlayerId } from '../sim/types';
import type { RejectedCommand, StrategyInputMessage } from '../protocol/types';
import type { Strategy } from '../headless/runner';
import { OpenCodeError } from '../headless/opencode-client';
import { validateCommand } from '../protocol/validate';
import { isSeat } from '../sim/army-teams';
import { TICK_SECONDS } from '../sim/data';

export const MAX_LIVE_COMMANDS = 64;
const INVALID_REVIEW_LIMIT = 3;
type VerificationFailure = 'verification-unavailable' | 'route-refused';
export class VerificationError extends Error {
  constructor(message: string, readonly code: VerificationFailure) { super(message); }
}

/**
 * Error codes that represent unrecoverable auth, configuration, or budget
 * revocation and therefore warrant terminal seat failure. Transient LLM /
 * transport errors (timeouts, 429 rate limits, 503s, network blips, provider
 * glitches, malformed/stale replies) are NEVER terminal for background-review
 * strategies so verified local JS skills keep running uninterrupted.
 */
export const TERMINAL_LIVE_ERROR_CODES: ReadonlySet<string> = new Set([
  'route-refused',
  'unauthorized',
  'provider-authentication',
  'request-cap',
  'model-not-found',
  'provider-not-found',
  'unsupported-model',
  'invalid-request',
  'no-live-match',
  'wrong-player',
]);

export function isTerminalLiveError(code: string): boolean {
  return TERMINAL_LIVE_ERROR_CODES.has(code);
}

// Never copy an exception message, model text, or an unchecked error code to the wire.
function failureCode(error: unknown) {
  if (error instanceof VerificationError) {
    return error.code === 'verification-unavailable' ? error.code : 'route-refused';
  }
  if (error instanceof OpenCodeError) {
    switch (error.code) {
      case 'route-refused': case 'verification-unavailable': case 'cleanup-failed':
      case 'request-cap': case 'timeout': case 'provider-rate-limit':
      case 'provider-authentication': case 'provider-error': case 'unauthorized':
      case 'network': case 'service-unavailable': case 'malformed-reply':
      // The service can reject generation even after a successful catalogue
      // check. Distinguish this from a refusal before the request was sent.
      case 'model-not-found': case 'provider-not-found': case 'unsupported-model':
      case 'wrong-player': case 'stale-reply': return error.code;
      default: return 'request-failed';
    }
  }
  return 'decision-failed';
}

export type ReviewResult = 'accepted' | 'rejected' | 'draft-rejected' | OpenCodeError;
export type LiveControllerStatus =
  | { phase: 'requesting'; tick: number }
  | { phase: 'received'; tick: number; commands: number }
  | { phase: 'discarded'; reason: string }
  | { phase: 'failed'; reason: string }
  | { phase: 'stopped' };

/** Ordinary decisions own their transport until drain. A synchronous routine
 * may instead serialize its own background reviews, provided retirement
 * cancels them and drains the physical transport before another seat starts. */
export type LiveStrategy = (Strategy & { backgroundReviews?: false }) | {
  backgroundReviews: true;
  decide(input: StrategyInputMessage): Command[];
  stop(): Promise<void>;
  drain(): Promise<void>;
};

export interface LiveControllerOptions {
  /** A fresh Strategy per lifecycle. stop() is terminal, not a reusable abort API. */
  createStrategy: (onReview?: (result: ReviewResult) => void) => LiveStrategy;
  /** Optional callback invoked when the controller resets for a new match generation (match restart). */
  onReset?: (generation: number) => void;
  timeoutMs?: number;
  /** Wall-clock minimum between request starts, independent of simulation speed. */
  decisionIntervalMs?: number;
  /** Optional additional simulation-time minimum for scripted routines. */
  decisionIntervalTicks?: number;
  onStatus?: (status: LiveControllerStatus) => void;
  /** Command seat this controller speaks for (#374 army matches). Defaults
   * to the legacy live P2 seat, so every existing caller is unchanged.
   * Named commandSeat because the server's SharedLiveOptions.seat already
   * means the live model's seat configuration. */
  commandSeat?: PlayerId;
  /** Scoped per-seat command gate for one batch. Defaults to the legacy
   * two-player wire validator bound to the command seat — which refuses
   * army seats 3..5, so an army match must inject its own state-scoped
   * gate. The gate sees only the candidate command; callers bind their own
   * state. */
  validateCommand?: (command: Command) => boolean;
}

/** One out-of-band P2 request and one bounded batch; never awaited by a tick.
 * Cancellation abandons the result immediately, but retains the physical request
 * lock until decide, explicit physical drain, AND stop settle. An abort race's
 * logical completion is not evidence that its underlying work has ended.
 */
export class LiveController {
  private strategy?: LiveStrategy;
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
  private accepted = 0;
  private invalid = 0;
  private consecutiveInvalid = 0;
  private nextRequestAt = -Infinity;
  private nextDecisionTick = 0;
  private readonly timeoutMs: number;
  private readonly intervalMs: number;
  private readonly commandSeat: PlayerId;
  private readonly validCommand: (command: Command) => boolean;

  constructor(private readonly options: LiveControllerOptions) {
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.intervalMs = options.decisionIntervalMs ?? 1000;
    this.commandSeat = options.commandSeat ?? 2;
    this.validCommand = options.validateCommand
      ?? (command => validateCommand(command) && command.player === this.commandSeat);
    const ticks = options.decisionIntervalTicks ?? 0;
    if (!isSeat(this.commandSeat)
      || !Number.isSafeInteger(ticks) || ticks < 0
      || !Number.isFinite(this.timeoutMs) || this.timeoutMs < 1 || this.timeoutMs > 300_000
      || !Number.isFinite(this.intervalMs) || this.intervalMs < 100 || this.intervalMs > 60_000) {
      throw new Error('Invalid live controller seat, timeout or cadence');
    }
  }

  private report(status: LiveControllerStatus): void {
    if (status.phase === 'failed') this.lastFailureReason = status.reason;
    // Telemetry must not break ownership, cleanup, or the authoritative loop.
    try { this.options.onStatus?.(status); } catch { /* observer only */ }
  }

  /** Terminal failure survives pause/reconnect; only explicit restart clears it. */
  get failureReason(): string | undefined { return this.lastFailureReason; }
  get isStopped(): boolean { return this.stopped; }
  get isFailed(): boolean { return this.failed; }
  get reviewStatus() {
    return {
      reviewsAccepted: this.accepted, reviewsRejected: this.invalid,
      reason: this.failureReason ?? (this.consecutiveInvalid ? 'reply-invalid' : null),
    };
  }

  canRequest(tick?: number): boolean {
    return this.active && !this.stopped && !this.failed && !this.inFlight
      && (tick === undefined || tick >= this.nextDecisionTick)
      && !this.stopping && !this.buffered && performance.now() >= this.nextRequestAt;
  }

  private disposeStrategy(): void {
    const strategy = this.strategy;
    this.strategy = undefined;
    if (!strategy) return;
    try {
      const stopped = strategy.stop?.();
      const cleanup = strategy.backgroundReviews ? Promise.all([stopped, strategy.drain()]) : stopped;
      const stopping = Promise.resolve(cleanup).then(() => {}, () => {
        // Log cleanup issues without permanently bricking the seat across restarts.
        this.report({ phase: 'discarded', reason: 'cleanup-failed' });
      }).finally(() => {
        if (this.stopping === stopping) this.stopping = undefined;
      });
      this.stopping = stopping;
    } catch {
      this.report({ phase: 'discarded', reason: 'cleanup-failed' });
    }
  }

  private invalidate(reason: string): void {
    this.epoch++;
    this.nextDecisionTick = 0;
    this.buffered = undefined;
    this.rejected = [];
    this.inFlight?.cancel();
    this.disposeStrategy();
    this.report({ phase: 'discarded', reason });
  }

  reset(generation: number): void {
    const isRestart = this.generation !== undefined && this.generation !== generation;
    this.consecutiveInvalid = 0;
    // Match restart always starts fresh; never let a prior drain/cleanup glitch brick restarts.
    this.drainFailed = false;
    this.failed = false;
    this.lastFailureReason = undefined;
    this.generation = generation;
    if (isRestart) {
      try { this.options.onReset?.(generation); } catch { /* observer only */ }
    }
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
    if (!batch || !this.active || this.stopped || this.failed || batch.generation !== generation) return [];
    // A slow decision is valid at the next tick after receipt, not only its
    // observation tick. applyCommand rechecks current-state legality in order.
    return batch.commands;
  }

  /** Only the single dequeued batch (at most MAX_LIVE_COMMANDS) can reject
   * between decisions. Preserve authoritative semantic feedback for Strategy.
   */
  recordRejection(tick: number, command: Command, reason: string): void {
    this.rejected.push({ time: tick * TICK_SECONDS, player: this.commandSeat, command: structuredClone(command), reason });
  }

  async requestDecision(input: StrategyInputMessage, tick: number, generation: number): Promise<void> {
    if (this.generation !== generation) this.reset(generation);
    if (!this.canRequest(tick)) return;
    this.nextRequestAt = performance.now() + this.intervalMs;
    if (this.options.decisionIntervalTicks) this.nextDecisionTick = tick + this.options.decisionIntervalTicks;
    const epoch = this.epoch;
    let cancel!: () => void;
    const cancelled = new Promise<undefined>(resolve => { cancel = () => resolve(undefined); });
    const flight = { cancel };
    this.inFlight = flight;
    let dispatched = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let strategy: LiveStrategy | undefined;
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
      this.strategy ??= this.options.createStrategy(result => {
        if (this.epoch !== epoch || this.stopped || this.failed) return;
        if (result === 'accepted') {
          this.accepted++;
          this.consecutiveInvalid = 0;
        } else if (result === 'draft-rejected') {
          // Safely-rejected JS skill drafts never count as fatal strikes or trip INVALID_REVIEW_LIMIT.
          this.invalid++;
          this.report({ phase: 'discarded', reason: 'verification-failed' });
        } else if (result === 'rejected') {
          this.invalid++;
          if (++this.consecutiveInvalid >= INVALID_REVIEW_LIMIT) fail('replies-invalid');
          else this.report({ phase: 'discarded', reason: 'reply-invalid' });
        } else {
          const code = failureCode(result);
          if (isTerminalLiveError(code)) fail(code);
          else this.report({ phase: 'discarded', reason: code });
        }
      });
      strategy = this.strategy;
      this.report({ phase: 'requesting', tick });
      dispatched = true;
      const decision = Promise.resolve().then(() => {
        if (epoch !== this.epoch || this.stopped) return undefined;
        return strategy!.decide(snapshot);
      });
      const releaseAfterDrain = async () => {
        try {
          if (!strategy!.backgroundReviews && strategy!.drain) await strategy!.drain();
        } catch {
          // Report drain failure without permanently bricking future restarts.
          this.drainFailed = true;
          this.report({ phase: 'discarded', reason: 'drain-failed' });
        } finally {
          if (this.inFlight === flight) this.inFlight = undefined;
        }
      };
      void decision.then(releaseAfterDrain, releaseAfterDrain);
      const timeout = Symbol('timeout');
      const result = await Promise.race([
        decision, cancelled,
        new Promise<typeof timeout>(resolve => { timer = setTimeout(() => resolve(timeout), this.timeoutMs); }),
      ]);
      if (epoch !== this.epoch || this.stopped || !this.active || this.failed) return;
      if (result === timeout) {
        if (strategy.backgroundReviews) {
          this.report({ phase: 'discarded', reason: 'timeout' });
        } else {
          fail('timeout');
        }
        return;
      }
      if (!Array.isArray(result)) {
        this.report({ phase: 'discarded', reason: 'invalid-command-batch' });
        return;
      }
      const validCommands: Command[] = [];
      let dropped = 0;
      for (const command of result) {
        if (validCommands.length >= MAX_LIVE_COMMANDS) {
          dropped++;
          continue;
        }
        if (this.validCommand(command)) validCommands.push(command);
        else dropped++;
      }
      if (dropped > 0) {
        this.report({ phase: 'discarded', reason: 'invalid-command-dropped' });
      }
      if (validCommands.length > 0 || result.length === 0) {
        this.buffered = { generation, commands: structuredClone(validCommands) };
        this.report({ phase: 'received', tick, commands: validCommands.length });
      }
    } catch (error) {
      if (epoch === this.epoch && !this.stopped && !this.failed) {
        const code = failureCode(error);
        const transientOpenCode = error instanceof OpenCodeError
          && !isTerminalLiveError(code)
          && (strategy?.backgroundReviews === true || code !== 'timeout');
        if (transientOpenCode) this.report({ phase: 'discarded', reason: code });
        else fail(code);
      }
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
