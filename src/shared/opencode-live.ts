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
import type { OpenCodeClient, OpenCodeModelRef } from '../headless/opencode-client';
import { OpenCodeError } from '../headless/opencode-client';
import type { LiveControllerOptions } from './live-controller';

export interface OpenCodeLiveOptions {
  /** Pre-validated OpenCode client. Caller must ensure it's approved for subscription use. */
  client: OpenCodeClient;
  /** Host admission deadline; never shared with subsequent generations. */
  admissionSignal?: AbortSignal;
  /** Only the household host can authorize one fresh, billed cold retry. */
  reverify?: (signal: AbortSignal) => Promise<void>;
  /** Exact model to use for P2 agent. Must exist and be enabled chat. */
  model: OpenCodeModelRef;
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
  const { client, model, lifetimeRequestCap = 4096, authorize } = options;
  if (authorize !== true) {
    throw new Error('OpenCode live agent requires explicit authorization (set authorize: true)');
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

  // Single global budget, never reset across pause/restart
  let requestsUsed = 0;

  function checkBudget() {
    if (requestsUsed >= lifetimeRequestCap) {
      throw new OpenCodeError('request-cap', 'Lifetime request cap exhausted');
    }
  }
  return () => {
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
    const { reverify } = options;
    return {
      client: reverify ? client.withColdRetry(async signal => {
        checkBudget();
        await reverify(signal);
        signal.throwIfAborted();
        claimRequest();
      }) : client,
      model: snapshotModel, match, claimRequest,
      get remaining() { return lifetimeRequestCap - requestsUsed; },
      end() {
        match.end();
        matchController.abort();
      },
    };
  };
}

/** Create directly usable options with a fresh grant per strategy. */
export async function opencodeLiveFactory(options: OpenCodeLiveOptions): Promise<LiveControllerOptions> {
  const { timeoutMs, decisionIntervalMs, onStatus } = options;
  const open = await prepareOpenCodeLive(options);
  return {
    createStrategy: () => {
      const seat = open();
      const strategy = opencodeStrategy({
        player: 2,
        match: seat.match,
        model: seat.model,
        client: seat.client,
        timeoutMs,
        maxRequests: seat.remaining,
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
        seat.claimRequest();
        return originalDecide.call(this, input);
      };

      return strategy;
    },
    timeoutMs,
    decisionIntervalMs,
    onStatus,
  };
}
