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
}

/**
 * Validate that the chosen model exists in the client's catalogue, is enabled,
 * and is a chat model. Throws OpenCodeError if unavailable, disabled, or type mismatch.
 */
async function validateModel(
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

  const entry = catalogue.find(e => e.id === model.id && e.providerID === model.providerID);
  if (!entry) {
    throw new OpenCodeError('model-not-found', `Model ${model.id} not found in catalogue`);
  }
  if (entry.enabled === false) {
    throw new OpenCodeError('unsupported-model', `Model ${model.id} is disabled`);
  }
  if (entry.type !== undefined && entry.type !== 'chat') {
    throw new OpenCodeError('unsupported-model', `Model ${model.id} is not a chat model`);
  }
}

/**
 * Create live controller options with OpenCode strategy factory.
 * Returns LiveControllerOptions directly (not wrapped).
 *
 * createStrategy is reusable: each call produces a fresh Strategy with new grant/controller.
 * Lifetime budget is shared across all invocations and never reset on pause/restart.
 * Model validation happens at factory time, not strategy creation time.
 * Model reference is snapshotted before validation to prevent caller mutations.
 */
export async function opencodeLiveFactory(options: OpenCodeLiveOptions): Promise<LiveControllerOptions> {
  const {
    client,
    model,
    timeoutMs,
    lifetimeRequestCap = 4096,
    authorize = false,
    decisionIntervalMs,
    onStatus,
  } = options;

  if (!authorize) {
    throw new Error('OpenCode live agent requires explicit authorization (set authorize: true)');
  }

  // Snapshot model reference BEFORE async validation to prevent caller mutations.
  // Later requests must stay pinned to this snapshot, not the original.
  const snapshotModel: OpenCodeModelRef = {
    id: model.id,
    providerID: model.providerID,
    ...(model.variant !== undefined && { variant: model.variant }),
  };

  // Validate model once at factory time using snapshot
  const controller = new AbortController();
  await validateModel(client, snapshotModel, controller.signal);

  // Single global budget, never reset across pause/restart
  let requestsUsed = 0;

  return {
    createStrategy: () => {
      if (requestsUsed >= lifetimeRequestCap) {
        throw new Error('OpenCode live agent lifetime request cap exhausted');
      }

      const matchController = new AbortController();
      const matchGrant = new MatchGrant(`live-match-${Date.now()}-${Math.random()}`, matchController.signal);

      const strategy = opencodeStrategy({
        player: 2,
        match: matchGrant,
        model: snapshotModel, // Use pinned snapshot, not original
        client,
        timeoutMs,
        maxRequests: lifetimeRequestCap - requestsUsed, // Remaining budget for this strategy
      });

      // Wrap strategy.stop to end grant and abort
      const originalStop = strategy.stop;
      strategy.stop = function stop() {
        originalStop?.call(this);
        matchGrant.end();
        matchController.abort();
      };

      // Leave strategy.drain intact: cancellation is not raw settlement.

      // Track requests against global budget
      const originalDecide = strategy.decide;
      strategy.decide = async function decide(input: StrategyInputMessage) {
        requestsUsed++;
        if (requestsUsed > lifetimeRequestCap) {
          throw new OpenCodeError('request-cap', 'Lifetime request cap exhausted');
        }
        return originalDecide.call(this, input);
      };

      // Explicit arm by caller
      matchGrant.arm();

      return strategy;
    },
    timeoutMs,
    decisionIntervalMs,
    onStatus,
  };
}
