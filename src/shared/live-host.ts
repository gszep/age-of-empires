import { setTimeout as delay } from 'node:timers/promises';
import { callTransport, discoverHouseholdClient, OpenCodeError, type HouseholdService, type VerifyLocation } from '../headless/opencode-client';
import { VerificationError, type LiveStrategy } from './live-controller';
import { opencodeLiveFactory, validateModel } from './opencode-live';
import { groveLiveFactory } from './grove/seat';
import type { SharedLiveOptions } from './server';

export class LiveHostError extends VerificationError {
  readonly exitCode = 78;
  constructor(message: string, code: VerificationError['code'] = 'route-refused') { super(message, code); }
}

const options = ['MATCH_LIVE_MODEL', 'MATCH_LIVE_AUTHORIZE', 'MATCH_LIVE_LIMIT',
  'MATCH_LIVE_INTERVAL_MS', 'MATCH_LIVE_TIMEOUT_MS', 'MATCH_LIVE_STRATEGY'];

export function parseLiveHost(env: NodeJS.ProcessEnv) {
  const keys = Object.keys(env).filter(key => key.startsWith('MATCH_LIVE'));
  if (!keys.length) return undefined;
  if (keys.some(key => !options.includes(key))) throw new LiveHostError('Unknown MATCH_LIVE option');
  const model = /^([a-z0-9-]+)\/([a-zA-Z0-9][a-zA-Z0-9._-]*)(?:#([a-zA-Z0-9][a-zA-Z0-9._-]*))?$/.exec(env.MATCH_LIVE_MODEL ?? '');
  if (!model) throw new LiveHostError('Set MATCH_LIVE_MODEL=provider/model or provider/model#variant');
  if (env.MATCH_LIVE_AUTHORIZE !== '1') throw new LiveHostError('Live player 2 requires MATCH_LIVE_AUTHORIZE=1');
  const strategy = env.MATCH_LIVE_STRATEGY ?? 'grove';
  if (strategy !== 'grove' && strategy !== 'direct') throw new LiveHostError('Set MATCH_LIVE_STRATEGY to grove or direct');
  const integer = (key: string, min: number, max: number) => {
    const raw = env[key] ?? '';
    if (!/^[1-9]\d*$/.test(raw) || Number(raw) < min || Number(raw) > max) {
      throw new LiveHostError(`Set ${key} to an integer from ${min} to ${max}`);
    }
    return Number(raw);
  };
  const [, providerID, id, variant] = model;
  return {
    strategy,
    model: { providerID, id, ...(variant ? { variant } : {}) },
    lifetimeRequestCap: integer('MATCH_LIVE_LIMIT', 1, 4096),
    decisionIntervalMs: 'MATCH_LIVE_INTERVAL_MS' in env ? integer('MATCH_LIVE_INTERVAL_MS', 100, 60_000) : undefined,
    timeoutMs: 'MATCH_LIVE_TIMEOUT_MS' in env ? integer('MATCH_LIVE_TIMEOUT_MS', 1, 300_000) : undefined,
  };
}

// The SDK has no immutable plan tier. The separate Gemini API key integration
// can also have an OAuth login: only the plan-specific Google route qualifies.
const providers = new Set(['openai', 'anthropic', 'google-ai-plan']);
function apiKey(key: string) {
  const compact = key.replace(/[^a-z0-9]/gi, '');
  return /openai|anthropic|claude|google|gemini/i.test(compact) && /key|token|secret/i.test(compact);
}
const removeKeys = 'Remove OpenAI, Anthropic, Google and Gemini API key environment variables before live play';

type Discover = (verify: VerifyLocation) => Promise<HouseholdService>;

// Only retry read-only metadata. Never include grant creation or generation
// in this loop. A negative answer is conclusive, not an outage.
const attempts = 3, readMs = 1000, retryMs = 100;
async function verify<T>(read: (signal: AbortSignal) => Promise<T>, message: string, signal?: AbortSignal, cold = false) {
  for (let i = 1; ; i++) {
    try { return await callTransport(read, cold ? 800 : readMs, signal); }
    catch (error) {
      signal?.throwIfAborted();
      if (error instanceof OpenCodeError) {
        const missing = error.code === 'model-not-found' || error.code === 'provider-not-found';
        if ((missing && (!cold || i === attempts)) || [
          'route-refused', 'unsupported-model', 'unauthorized', 'provider-authentication',
        ].includes(error.code)) throw new LiveHostError(message);
      }
      if (i === attempts) throw new LiveHostError(message, 'verification-unavailable');
      await delay(cold ? 400 : retryMs, undefined, { signal });
    }
  }
}

/** Accept the connection list only if *every* possible account on the chosen
 * route qualifies. Do not guess which one will be active during the match. */
function checkConnections(provider: string, integrations: unknown) {
  // A long-running service can have a different environment from this host.
  if (Array.isArray(integrations) && integrations.some(row => Array.isArray(row?.connections)
    && row.connections.some((c: { type?: string; name?: string }) => c?.type === 'env' && apiKey(c.name ?? '')))) {
    throw new LiveHostError(removeKeys);
  }
  const rows = Array.isArray(integrations) ? integrations.filter(row =>
    typeof row?.id === 'string' && row.id.trim().toLowerCase() === provider) : [];
  const [row] = rows;
  if (rows.length !== 1 || row.id !== provider || !Array.isArray(row.connections) || !row.connections.length) {
    throw new LiveHostError('Expected one connected OAuth integration for the selected provider');
  }
  for (const connection of row.connections) {
    if (connection?.type !== 'credential' || connection.method !== 'oauth' || connection.status !== undefined) {
      throw new LiveHostError('Every connection on the selected provider must be a healthy OAuth sign-in');
    }
  }
}

/** Complete admission before creating the HTTP listener. Never propagate
 * service diagnostics, connection labels, catalogue names or owner input. */
export async function liveHostOptions(env: NodeJS.ProcessEnv, discover: Discover = discoverHouseholdClient): Promise<SharedLiveOptions | undefined> {
  const config = parseLiveHost(env);
  if (!config) return undefined;
  const { providerID, id } = config.model;
  if (!providers.has(providerID)) throw new LiveHostError('Live provider must be openai, anthropic or google-ai-plan');
  if (Object.keys(env).some(apiKey)) throw new LiveHostError(removeKeys);
  const checkRoute = async (scope: HouseholdService, signal?: AbortSignal, cold = false) => {
    const route = await verify(async bounded => {
      // Startup validates the catalogue in the factory below. During play,
      // repeat both reads on every attempt, not just the one that failed.
      if (signal) await validateModel(scope.client, config.model, bounded);
      return scope.route(providerID, bounded);
    }, 'Cannot verify OpenCode routing and model on the approved provider', signal, cold);
    if (route.providerID !== providerID || route.integrationID !== providerID || route.disabled !== false) {
      throw new LiveHostError('OpenCode provider does not resolve to the selected integration');
    }
    if (Object.keys(env).some(apiKey)) throw new LiveHostError(removeKeys);
    checkConnections(providerID, route.integrations);
  };
  const reverify = async (scope: HouseholdService, signal: AbortSignal, cold = false) => {
    try { await checkRoute(scope, signal, cold); }
    catch (error) {
      signal.throwIfAborted();
      throw new OpenCodeError(error instanceof LiveHostError ? error.code : 'route-refused', 'Live authorization failed');
    }
  };
  const service = await verify(() => discover((scope, signal) => reverify(scope, signal, true)),
    'Cannot reach the running OpenCode service or list its connections');
  const { client } = service;
  await checkRoute(service, undefined, true);
  const grove = config.strategy === 'grove';
  const createLiveSeat = grove ? groveLiveFactory : opencodeLiveFactory;
  let requestsUsed = 0;
  const controller = await verify(admissionSignal => createLiveSeat({ ...config, client, authorize: true, admissionSignal,
    reverify: signal => reverify(service, signal),
    onRequest(used) { requestsUsed = used; },
  }), 'Cannot verify one enabled chat model in the OpenCode catalogue; check service and MATCH_LIVE_MODEL', undefined, true);
  return {
    ...controller,
    // The adapter still enforces the configured generation timeout. Give
    // metadata its own bounded window even for very short model deadlines.
    timeoutMs: Math.min(300_000, (controller.timeoutMs ?? 30_000) + attempts * readMs + (attempts - 1) * retryMs),
    createStrategy(onReview) {
      // The controller's factory is synchronous. Defer creation of the real
      // strategy (and its armed grant) until the first fresh check succeeds.
      // No cached approval: repeat before every decision, including restarts.
      const lifecycle = new AbortController();
      const { signal } = lifecycle;
      let strategy: LiveStrategy | undefined;
      return {
        async decide(input) {
          await checkRoute(service, signal);
          signal.throwIfAborted();
          strategy ??= controller.createStrategy(onReview);
          return strategy.decide(input);
        },
        async stop() {
          lifecycle.abort();
          const stopped = strategy?.stop?.();
          if (strategy?.backgroundReviews) await Promise.all([stopped, strategy.drain()]);
          else await stopped;
        },
        // The wrapper is async; Grove routines must not wait for a background
        // review between decisions. Retirement above still owns its raw drain.
        async drain() { if (!strategy?.backgroundReviews) await strategy?.drain?.(); },
      };
    },
    seat: { providerID, modelID: id, requestLimit: config.lifetimeRequestCap, requestsUsed: () => requestsUsed,
      ...(grove ? { civilization: 'britons' } : {}) },
  };
}
