/**
 * Transport adapter: OpenCode strategy factory for shared live P2 agent.
 *
 * Returns LiveControllerOptions (not a wrapper) that creates OpenCode strategies
 * with explicit authorization, shared lifetime budget across pause/restart cycles,
 * and fail-closed validation.
 *
 * The injected OpenCodeClient must already be approved for subscription use by the caller;
 * this adapter cannot prove or enforce billing model.
 *
 * No auto-discovery, no CLI/UI: caller supplies exact model ref.
 * Validation happens before returning options, preventing any provider requests if
 * the model is unavailable or disabled.
 *
 * createStrategy() is reusable across pause/restart of the same controller.
 * Each invocation creates a fresh Strategy with new grant/controller.
 * Lifetime budget is shared and never reset; once exhausted, all future strategies fail.
 * Strategy.drain is forwarded exactly, preserving transport ownership guarantees.
 */
import type { StrategyInputMessage } from '../protocol/types';
import { opencodeStrategy } from '../headless/opencode-strategy';
import { MatchGrant } from '../agents/protocol';
import { isSeat } from '../sim/army-teams';
import type { PlayerId } from '../sim/types';
import type { OpenCodeClient, OpenCodeModelRef } from '../headless/opencode-client';
import { OpenCodeError } from '../headless/opencode-client';
import type { LiveControllerOptions } from './live-controller';
import type { LiveAiMindHooks } from './live-mind';

export interface OpenCodeLiveOptions {
  /** Pre-validated OpenCode client. Caller must ensure it's approved for subscription use. */
  client: OpenCodeClient;
  /** Host admission deadline; never shared with subsequent generations. */
  admissionSignal?: AbortSignal;
  /** Only the household host can authorize one fresh, billed cold retry. */
  reverify?: (signal: AbortSignal) => Promise<void>;
  /** Optional match-start verification run once before the first outbound LLM call of a restarted match. */
  beforeMatchSend?: (signal: AbortSignal) => Promise<void>;
  /** Optional on-demand OAuth re-verification invoked only if an outbound LLM call fails with an auth error. */
  onAuthError?: (signal: AbortSignal) => Promise<void>;
  /** Command seat for this live agent (#352, #457). Defaults to player 2. */
  player?: PlayerId;
  /** Exact model to use for the live agent. Must exist and be enabled chat. */
  model: OpenCodeModelRef;
  /** Seat this factory's strategies issue commands for (#374). Defaults to
   * the legacy live P2 seat; army seats 3..5 validate replies with the
   * strict opt-in army command schema instead of the two-player wire enum.
   * Private lobby model seats play their own seat through this field (#380). */
  seat?: PlayerId;
  /** Per-call timeout in ms. Defaults to strategy default (30s). */
  timeoutMs?: number;
  /** Global lifetime request cap across all strategies in controller lifecycle.
   * Never reset on pause/restart; once exhausted, all future strategies fail. */
  lifetimeRequestCap?: number;
  /** Explicit authorization required to arm grants and enable provider requests. */
  authorize?: boolean;
  /** Decision interval in ms, wall-clock. Defaults to 1000ms. */
  decisionIntervalMs?: number;
  /** Status telemetry callback. */
  onStatus?: LiveControllerOptions['onStatus'];
  /** Counts grant claims, not routine executions between strategic reviews. */
  onRequest?: (used: number) => void;
  /** Optional privacy-safe telemetry and mid-game player directive hooks (#402). */
  mind?: LiveAiMindHooks;
  /** Optional seat-scoped command validator forwarded to LiveControllerOptions (#457). */
  validateCommand?: LiveControllerOptions['validateCommand'];
}

/**
 * Validate that the chosen model exists in the client's catalogue, is enabled,
 * and is a chat model. Throws OpenCodeError if unavailable, disabled, or type mismatch.
 */
export async function validateModel(
  client: OpenCodeClient,
  model: OpenCodeModelRef,
  signal: AbortSignal,
): Promise<void> {
  let catalogue;
  try {
    catalogue = await client.listModels({ signal });
  } catch (error) {
    if (error instanceof OpenCodeError) throw error;
    throw new OpenCodeError('unavailable', 'Could not reach OpenCode service to validate model');
  }

  const matches = catalogue.filter(e => e.id === model.id && e.providerID === model.providerID);
  const [entry] = matches;
  if (!entry) {
    throw new OpenCodeError('model-not-found', `Model ${model.id} not found in catalogue`);
  }
  if (matches.length !== 1 || entry.enabled !== true) {
    throw new OpenCodeError('unsupported-model', 'Expected one explicitly enabled model');
  }
  if (entry.type !== undefined && entry.type !== 'chat') {
    throw new OpenCodeError('unsupported-model', `Model ${model.id} is not a chat model`);
  }
}

/** Shared admission for command strategies and strategic reviews. One closure
 * per controller lifetime, not per generation or connection. */
export async function prepareOpenCodeLive(options: OpenCodeLiveOptions) {
  const { client, model, lifetimeRequestCap = 4096, authorize, player = 2 } = options;
  const seatId = options.seat ?? player;
  if (authorize !== true) {
    throw new Error('OpenCode live agent requires explicit authorization (set authorize: true)');
  }
  if (!isSeat(player) || !isSeat(seatId)) {
    throw new OpenCodeError('invalid-request', 'Invalid live player seat');
  }
  if (!Number.isInteger(lifetimeRequestCap) || lifetimeRequestCap < 1 || lifetimeRequestCap > 1_000_000) {
    throw new OpenCodeError('invalid-request', 'Invalid lifetime request cap');
  }

  // Snapshot model reference BEFORE async validation to prevent caller mutations.
  // Later requests must stay pinned to this snapshot, not the original.
  const snapshotModel: OpenCodeModelRef = Object.freeze({
    id: model.id,
    providerID: model.providerID,
    ...(model.variant !== undefined && { variant: model.variant }),
  });

  // Validate model once at factory time using snapshot
  await validateModel(client, snapshotModel, options.admissionSignal ?? new AbortController().signal);

  // Per-match request budget: persists across pause/resume, resets cleanly on match restart.
  let requestsUsed = 0;

  function checkBudget() {
    if (requestsUsed >= lifetimeRequestCap) {
      throw new OpenCodeError('request-cap', 'Lifetime request cap exhausted');
    }
  }
  const open = () => {
    checkBudget();
    const matchController = new AbortController();
    const match = new MatchGrant(`live-match-${Date.now()}-${Math.random()}`, matchController.signal);
    match.arm();
    function claimRequest() {
      if (!match.live || match.signal.aborted) throw new OpenCodeError('aborted', 'Strategy stopped');
      checkBudget();
      requestsUsed++;
      options.onRequest?.(requestsUsed);
    }
    const { reverify, beforeMatchSend, onAuthError } = options;
    const needsRecoveryWrapper = Boolean(reverify || beforeMatchSend || onAuthError);
    let matchStartChecked = false;
    return {
      client: needsRecoveryWrapper ? client.withAuthRecovery({
        ...(beforeMatchSend
          ? {
              beforeFirstSend: async signal => {
                if (matchStartChecked) return;
                await beforeMatchSend(signal);
                matchStartChecked = true;
              },
            }
          : {}),
        ...(reverify
          ? {
              onColdModel: async signal => {
                checkBudget();
                await reverify(signal);
                signal.throwIfAborted();
                claimRequest();
              },
            }
          : {}),
        ...(onAuthError
          ? {
              onAuthError: async signal => {
                await onAuthError(signal);
              },
            }
          : {}),
      }) : client,
      model: snapshotModel, match, claimRequest,
      get remaining() { return lifetimeRequestCap - requestsUsed; },
      end() {
        match.end();
        matchController.abort();
      },
    };
  };
  open.resetBudget = () => {
    requestsUsed = 0;
    options.onRequest?.(0);
  };
  return open;
}

/** Create controller options with a fresh grant per strategy. For seats 3..5
 * the caller must also supply LiveControllerOptions.validateCommand bound
 * to the actor and validateCommandForState on the occupied match, as in
 * ArmyMatch. Without that gate the controller refuses army orders. */
export async function opencodeLiveFactory(options: OpenCodeLiveOptions): Promise<LiveControllerOptions> {
  const { timeoutMs, decisionIntervalMs, onStatus, mind } = options;
  const seatId: PlayerId = options.seat ?? options.player ?? 2;
  if (!isSeat(seatId)) throw new OpenCodeError('invalid-request', 'invalid live seat');
  // Seats 1 and 2 keep the exact legacy two-player wire validator; only the
  // army seats 3..5 opt into the widened army command schema.
  const army = seatId !== 1 && seatId !== 2;
  const open = await prepareOpenCodeLive(options);
  return {
    commandSeat: seatId,
    ...(options.validateCommand ? { validateCommand: options.validateCommand } : {}),
    onReset: () => { open.resetBudget(); },
    createStrategy: () => {
      const seat = open();
      let lastReasoning: string | undefined;
      let pendingDirectives: string[] = [];
      const strategy = opencodeStrategy({
        player: seatId,
        match: seat.match,
        model: seat.model,
        client: seat.client,
        timeoutMs,
        maxRequests: seat.remaining,
        consumeDirectives: mind ? () => {
          const drained = pendingDirectives;
          pendingDirectives = [];
          return drained;
        } : undefined,
        onReasoning: mind ? (text) => { lastReasoning = text; } : undefined,
        ...(army ? { army: true } : {}),
      });

      // Wrap strategy.stop to end grant and abort
      const originalStop = strategy.stop;
      strategy.stop = function stop() {
        originalStop?.call(this);
        seat.end();
      };

      // Leave strategy.drain intact: cancellation is not raw settlement.

      // Track requests against global budget
      const originalDecide = strategy.decide;
      strategy.decide = async function decide(input: StrategyInputMessage) {
        if (input.observation.player !== seatId) {
          throw new OpenCodeError('wrong-player', 'refusing to prompt for another seat');
        }
        seat.claimRequest();
        if (!mind) return originalDecide.call(this, input);
        lastReasoning = undefined;
        pendingDirectives = mind.consumeDirectives();
        const consumed = pendingDirectives;
        const started = Date.now();
        const reviewId = mind.onReviewStart({
          gameTime: input.observation.time,
          event: pendingDirectives.length ? 'Player directive' : 'Direct decision',
          ...(pendingDirectives.length ? { directives: pendingDirectives } : {}),
        });
        try {
          const commands = await originalDecide.call(this, input);
          mind.onReviewComplete({
            reviewId,
            gameTime: input.observation.time,
            status: 'accepted',
            durationMs: Date.now() - started,
            thinking: lastReasoning,
            summary: commands.length
              ? `Issued ${commands.length} command${commands.length === 1 ? '' : 's'}: ${commands.slice(0, 4).map(c => c.kind).join(', ')}${commands.length > 4 ? '…' : ''}`
              : 'No commands this turn',
          });
          return commands;
        } catch (error) {
          const code = error instanceof OpenCodeError ? error.code : 'decision-failed';
          // The model never acted on these; give them to the next review.
          mind.requeueDirectives(consumed, reviewId);
          mind.onReviewComplete({
            reviewId,
            gameTime: input.observation.time,
            status: code === 'malformed-reply' ? 'rejected' : 'failed',
            durationMs: Date.now() - started,
            thinking: lastReasoning,
            errorCode: code,
          });
          throw error;
        }
      };

      return strategy;
    },
    timeoutMs,
    decisionIntervalMs,
    onStatus,
  };
}
