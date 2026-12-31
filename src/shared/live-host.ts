import { discoverHouseholdClient, type OpenCodeClient } from '../headless/opencode-client';
import type { LiveStrategy } from './live-controller';
import { opencodeLiveFactory, validateModel } from './opencode-live';
import { groveLiveFactory } from './grove/seat';
import type { SharedLiveOptions } from './server';

export class LiveHostError extends Error {
  readonly exitCode = 78;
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

interface HouseholdService {
  client: OpenCodeClient;
  route(providerID: string, signal: AbortSignal): Promise<{
    providerID: string; integrationID?: string; disabled: boolean; integrations: unknown;
  }>;
}
type Discover = () => Promise<HouseholdService>;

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
  const service = await discover().catch(() => {
    throw new LiveHostError('Cannot reach the running OpenCode service or list its connections');
  });
  const { client } = service;
  const checkRoute = async (signal: AbortSignal) => {
    const route = await service.route(providerID, signal).catch(() => {
      throw new LiveHostError('Cannot verify OpenCode provider routing and connections');
    });
    if (route.providerID !== providerID || route.integrationID !== providerID || route.disabled !== false) {
      throw new LiveHostError('OpenCode provider does not resolve to the selected integration');
    }
    if (Object.keys(env).some(apiKey)) throw new LiveHostError(removeKeys);
    checkConnections(providerID, route.integrations);
  };
  await checkRoute(new AbortController().signal);
  const grove = config.strategy === 'grove';
  const createLiveSeat = grove ? groveLiveFactory : opencodeLiveFactory;
  let requestsUsed = 0;
  const controller = await createLiveSeat({ ...config, client, authorize: true,
    onRequest(used) { requestsUsed = used; },
  }).catch(() => {
    throw new LiveHostError('Cannot verify one enabled chat model in the OpenCode catalogue; check service and MATCH_LIVE_MODEL');
  });
  return {
    ...controller,
    createStrategy(reviewFailed) {
      // The controller's factory is synchronous. Defer creation of the real
      // strategy (and its armed grant) until the first fresh check succeeds.
      // No cached approval: repeat before every decision, including restarts.
      const lifecycle = new AbortController();
      const { signal } = lifecycle;
      let strategy: LiveStrategy | undefined;
      return {
        async decide(input) {
          await validateModel(client, config.model, signal).catch(() => {
            throw new LiveHostError('Live model no longer available on the approved provider');
          });
          await checkRoute(signal);
          signal.throwIfAborted();
          strategy ??= controller.createStrategy(reviewFailed);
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
