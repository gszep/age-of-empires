import { setTimeout as delay } from 'node:timers/promises';
import { callTransport, discoverHouseholdClient, OpenCodeError, type HouseholdService, type OpenCodeModelRef, type VerifyLocation } from '../headless/opencode-client';
import { VerificationError, type LiveStrategy } from './live-controller';
import { LiveAiMindStore } from './live-mind';
import { opencodeLiveFactory, validateModel } from './opencode-live';
import { groveLiveFactory } from './grove/seat';
import type { SharedLiveOptions, SharedLiveSeatOptions } from './server';
import type { AuthorizedModelSeat } from './lobby-live';
import type { Strategy } from '../headless/runner';

export class LiveHostError extends VerificationError {
  readonly exitCode = 78;
  constructor(message: string, code: VerificationError['code'] = 'route-refused') { super(message, code); }
}

const singleOptions = ['MATCH_LIVE_MODEL', 'MATCH_LIVE_AUTHORIZE', 'MATCH_LIVE_LIMIT',
  'MATCH_LIVE_INTERVAL_MS', 'MATCH_LIVE_TIMEOUT_MS', 'MATCH_LIVE_STRATEGY', 'MATCH_LIVE_MIND'];
const dualOptions = ['MATCH_LIVE_AGENTS', 'MATCH_LIVE_MODEL_1', 'MATCH_LIVE_MODEL_2', 'MATCH_LIVE_AUTHORIZE',
  'MATCH_LIVE_LIMIT', 'MATCH_LIVE_INTERVAL_MS', 'MATCH_LIVE_TIMEOUT_MS', 'MATCH_LIVE_STRATEGY',
  'MATCH_LIVE_STRATEGY_1', 'MATCH_LIVE_STRATEGY_2', 'MATCH_LIVE_MIND'];
const modelPattern = /^([a-z0-9-]+)\/([a-zA-Z0-9][a-zA-Z0-9._-]*)(?:#([a-zA-Z0-9][a-zA-Z0-9._-]*))?$/;

export type LiveSeatStrategyKind = 'grove' | 'direct';
export interface ParsedLiveSeat {
  strategy: LiveSeatStrategyKind;
  model: OpenCodeModelRef;
}
export interface ParsedSingleLiveHost extends ParsedLiveSeat {
  liveMind?: boolean;
  lifetimeRequestCap: number;
  decisionIntervalMs?: number;
  timeoutMs?: number;
}
export interface ParsedDualLiveHost {
  agents: 2;
  liveMind?: boolean;
  seats: { 1: ParsedLiveSeat; 2: ParsedLiveSeat };
  lifetimeRequestCap: number;
  decisionIntervalMs?: number;
  timeoutMs?: number;
}

function parseModelRef(raw: string | undefined, varName: string): OpenCodeModelRef {
  const match = modelPattern.exec(raw ?? '');
  if (!match) throw new LiveHostError(`Set ${varName}=provider/model or provider/model#variant`);
  const [, providerID, id, variant] = match;
  return { providerID, id, ...(variant ? { variant } : {}) };
}

function parseStrategyKind(raw: string | undefined, varName = 'MATCH_LIVE_STRATEGY'): LiveSeatStrategyKind {
  const strategy = raw ?? 'grove';
  if (strategy !== 'grove' && strategy !== 'direct') throw new LiveHostError(`Set ${varName} to grove or direct`);
  return strategy;
}

export function parseLiveHost(env: NodeJS.ProcessEnv): ParsedSingleLiveHost | ParsedDualLiveHost | undefined {
  const keys = Object.keys(env).filter(key => key.startsWith('MATCH_LIVE'));
  if (!keys.length) return undefined;
  if (env.MATCH_LIVE_MIND !== undefined && env.MATCH_LIVE_MIND !== '0' && env.MATCH_LIVE_MIND !== '1') {
    throw new LiveHostError('Set MATCH_LIVE_MIND to 1 or 0');
  }
  const integer = (key: string, min: number, max: number) => {
    const raw = env[key] ?? '';
    if (!/^[1-9]\d*$/.test(raw) || Number(raw) < min || Number(raw) > max) {
      throw new LiveHostError(`Set ${key} to an integer from ${min} to ${max}`);
    }
    return Number(raw);
  };
  const dualRequested = keys.some(key =>
    key === 'MATCH_LIVE_AGENTS' || key === 'MATCH_LIVE_MODEL_1' || key === 'MATCH_LIVE_MODEL_2'
    || key === 'MATCH_LIVE_STRATEGY_1' || key === 'MATCH_LIVE_STRATEGY_2');
  if (dualRequested) {
    if ('MATCH_LIVE_MODEL' in env) {
      throw new LiveHostError('Use MATCH_LIVE_MODEL_1 and MATCH_LIVE_MODEL_2 when MATCH_LIVE_AGENTS=2');
    }
    if (keys.some(key => !dualOptions.includes(key))) throw new LiveHostError('Unknown MATCH_LIVE option');
    if (env.MATCH_LIVE_AGENTS !== '2') throw new LiveHostError('Set MATCH_LIVE_AGENTS=2 for dual-agent spectator mode');
    const model1 = parseModelRef(env.MATCH_LIVE_MODEL_1, 'MATCH_LIVE_MODEL_1');
    const model2 = parseModelRef(env.MATCH_LIVE_MODEL_2, 'MATCH_LIVE_MODEL_2');
    if (env.MATCH_LIVE_AUTHORIZE !== '1') throw new LiveHostError('Live agents require MATCH_LIVE_AUTHORIZE=1');
    const baseStrategy = 'MATCH_LIVE_STRATEGY' in env ? parseStrategyKind(env.MATCH_LIVE_STRATEGY) : undefined;
    const strategy1 = 'MATCH_LIVE_STRATEGY_1' in env
      ? parseStrategyKind(env.MATCH_LIVE_STRATEGY_1, 'MATCH_LIVE_STRATEGY_1')
      : (baseStrategy ?? 'grove');
    const strategy2 = 'MATCH_LIVE_STRATEGY_2' in env
      ? parseStrategyKind(env.MATCH_LIVE_STRATEGY_2, 'MATCH_LIVE_STRATEGY_2')
      : (baseStrategy ?? 'grove');
    return {
      agents: 2,
      seats: { 1: { strategy: strategy1, model: model1 }, 2: { strategy: strategy2, model: model2 } },
      lifetimeRequestCap: integer('MATCH_LIVE_LIMIT', 1, 4096),
      decisionIntervalMs: 'MATCH_LIVE_INTERVAL_MS' in env ? integer('MATCH_LIVE_INTERVAL_MS', 100, 60_000) : undefined,
      timeoutMs: 'MATCH_LIVE_TIMEOUT_MS' in env ? integer('MATCH_LIVE_TIMEOUT_MS', 1, 300_000) : undefined,
    };
  }
  if (keys.some(key => !singleOptions.includes(key))) throw new LiveHostError('Unknown MATCH_LIVE option');
  const model = parseModelRef(env.MATCH_LIVE_MODEL, 'MATCH_LIVE_MODEL');
  if (env.MATCH_LIVE_AUTHORIZE !== '1') throw new LiveHostError('Live player 2 requires MATCH_LIVE_AUTHORIZE=1');
  const strategy = parseStrategyKind(env.MATCH_LIVE_STRATEGY);
  return {
    strategy,
    liveMind: env.MATCH_LIVE_MIND === '1',
    model,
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

export type Discover = (verify: VerifyLocation) => Promise<HouseholdService>;
export type { VerifyLocation, HouseholdService };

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

/** Preflight synchronously so a lobby can reject the entire request before
 * discovering anything. Each connect owns one session generator (including
 * its cleanup latch) and verifies only its pinned model in temporary scopes. */
export function prepareLiveRoute(
  env: NodeJS.ProcessEnv,
  ref: OpenCodeModelRef,
  discover: Discover = discoverHouseholdClient,
) {
  const model = Object.freeze({ ...ref });
  const { providerID } = model;
  if (!providers.has(providerID)) throw new LiveHostError('Live provider must be openai, anthropic or google-ai-plan');
  if (Object.keys(env).some(apiKey)) throw new LiveHostError(removeKeys);

  const checkRoute = async (scope: HouseholdService, signal?: AbortSignal, cold = false) => {
    const route = await verify(async bounded => {
      if (signal) await validateModel(scope.client, model, bounded);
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
  return async function connect() {
    if (Object.keys(env).some(apiKey)) throw new LiveHostError(removeKeys);
    const service = await verify(() => discover((scope, signal) => reverify(scope, signal, true)),
      'Cannot reach the running OpenCode service or list its connections');
    await checkRoute(service, undefined, true);
    return {
      client: service.client,
      checkRoute: (signal: AbortSignal) => checkRoute(service, signal),
      reverify: (signal: AbortSignal) => reverify(service, signal),
    };
  };
}

/** Complete admission before creating the HTTP listener. Never propagate
 * service diagnostics, connection labels, catalogue names or owner input. */
/** Fail-closed route admission shared by the household host and private lobby
 * seats: approved provider, no API-key environment, healthy OAuth sign-in, and
 * one enabled chat model, verified before any listener opens and again before
 * every decision. */
async function admitRoute(env: NodeJS.ProcessEnv, config: ParsedSingleLiveHost, discover: Discover) {
  const { providerID } = config.model;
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
  return { service, client, checkRoute, reverify: (signal: AbortSignal) => reverify(service, signal) };
}

export async function liveHostOptions(env: NodeJS.ProcessEnv, discover: Discover = discoverHouseholdClient): Promise<SharedLiveOptions | undefined> {
  const config = parseLiveHost(env);
  if (!config) return undefined;
  const seatConfigs: [1 | 2, ParsedLiveSeat][] = 'agents' in config
    ? [[1, config.seats[1]], [2, config.seats[2]]]
    : [[2, config]];
  for (const [, seatConfig] of seatConfigs) {
    if (!providers.has(seatConfig.model.providerID)) {
      throw new LiveHostError('Live provider must be openai, anthropic or google-ai-plan');
    }
  }
  if (Object.keys(env).some(apiKey)) throw new LiveHostError(removeKeys);

  const checkRouteFor = async (model: OpenCodeModelRef, scope: HouseholdService, signal?: AbortSignal, cold = false) => {
    const { providerID } = model;
    const route = await verify(async bounded => {
      // Startup validates the catalogue in the factory below. During play,
      // repeat both reads on every attempt, not just the one that failed.
      if (signal) await validateModel(scope.client, model, bounded);
      return scope.route(providerID, bounded);
    }, 'Cannot verify OpenCode routing and model on the approved provider', signal, cold);
    if (route.providerID !== providerID || route.integrationID !== providerID || route.disabled !== false) {
      throw new LiveHostError('OpenCode provider does not resolve to the selected integration');
    }
    if (Object.keys(env).some(apiKey)) throw new LiveHostError(removeKeys);
    checkConnections(providerID, route.integrations);
  };
  const reverifyFor = async (model: OpenCodeModelRef, scope: HouseholdService, signal: AbortSignal, cold = false) => {
    try { await checkRouteFor(model, scope, signal, cold); }
    catch (error) {
      signal.throwIfAborted();
      throw new OpenCodeError(error instanceof LiveHostError ? error.code : 'route-refused', 'Live authorization failed');
    }
  };
  const service = await verify(() => discover(async (scope, signal) => {
    const checked = new Set<string>();
    for (const [, seatConfig] of seatConfigs) {
      if (checked.has(seatConfig.model.providerID)) continue;
      checked.add(seatConfig.model.providerID);
      await reverifyFor(seatConfig.model, scope, signal, true);
    }
  }), 'Cannot reach the running OpenCode service or list its connections');
  const { client } = service;

  const admitSeat = async (player: 1 | 2, seatConfig: ParsedLiveSeat, modelVar: string, enableMind: boolean): Promise<SharedLiveSeatOptions> => {
    const { providerID, id } = seatConfig.model;
    await checkRouteFor(seatConfig.model, service, undefined, true);
    const grove = seatConfig.strategy === 'grove';
    const createLiveSeat = grove ? groveLiveFactory : opencodeLiveFactory;
    let requestsUsed = 0;
    const mind = enableMind ? new LiveAiMindStore({
      strategy: grove ? 'grove' : 'direct',
      providerID,
      modelID: id,
      requestLimit: config.lifetimeRequestCap,
      requestsUsed: () => requestsUsed,
    }) : undefined;
    const controller = await verify(admissionSignal => createLiveSeat({
      player,
      model: seatConfig.model,
      lifetimeRequestCap: config.lifetimeRequestCap,
      decisionIntervalMs: config.decisionIntervalMs,
      timeoutMs: config.timeoutMs,
      client,
      authorize: true,
      admissionSignal,
      reverify: signal => reverifyFor(seatConfig.model, service, signal),
      onRequest(used) { requestsUsed = used; },
      mind,
    }), `Cannot verify one enabled chat model in the OpenCode catalogue; check service and ${modelVar}`, undefined, true);
    return {
      ...controller,
      commandSeat: player,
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
            await checkRouteFor(seatConfig.model, service, signal);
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
      seat: {
        providerID,
        modelID: id,
        requestLimit: config.lifetimeRequestCap,
        requestsUsed: () => requestsUsed,
        ...(grove ? { civilization: 'britons' } : {}),
      },
      ...(mind ? { mind, liveMind: true } : {}),
    };
  };

  if (!('agents' in config)) {
    const admitted = await admitSeat(2, config, 'MATCH_LIVE_MODEL', Boolean(config.liveMind));
    const { commandSeat: _commandSeat, ...legacy } = admitted;
    return legacy;
  }

  const seat1 = await admitSeat(1, config.seats[1], 'MATCH_LIVE_MODEL_1', false);
  const seat2 = await admitSeat(2, config.seats[2], 'MATCH_LIVE_MODEL_2', Boolean(config.liveMind));
  return {
    ...seat2,
    seats: { 1: seat1, 2: seat2 },
  };
}

/** Live OpenCode seats for a private household lobby (#380): the same fail-closed
 * route admission as the shared host (approved OAuth provider, no API-key
 * environment, one enabled chat model, rechecked before every decision), with
 * one direct-strategy seat per requested lobby seat. Returns undefined without
 * any `MATCH_LIVE_*` option, so an unset environment can never create a model
 * seat. Grove plans are Briton/P2-specific and are refused here. */
export interface LiveLobbyBudget {
  readonly seatCount: number;
  readonly perSeatLimit: number;
  readonly totalLimit: number;
}

/** Format the per-seat and combined live model request budget for startup display. */
export function formatLiveBudget(budget: LiveLobbyBudget): string {
  const plural = budget.seatCount === 1 ? 'seat' : 'seats';
  return `Live request budget: ${budget.seatCount} live ${plural} × ${budget.perSeatLimit} = ${budget.totalLimit} max requests (MATCH_LIVE_LIMIT=${budget.perSeatLimit} per seat).`;
}

export interface LiveLobbySeatsResult {
  readonly enabledModels: readonly { providerID: string; id: string; variant?: string }[];
  readonly models: Record<number, AuthorizedModelSeat>;
  readonly decisionIntervalMs?: number;
  readonly budget: LiveLobbyBudget;
}

export async function liveLobbySeats(env: NodeJS.ProcessEnv, seatIds: readonly number[], discover: Discover = discoverHouseholdClient): Promise<LiveLobbySeatsResult | undefined> {
  const config = parseLiveHost(env);
  if (!config) return undefined;
  // Dual-agent spectator mode is the shared host's own shape (#352); a lobby's
  // model seats are single-model, so a dual environment is refused fail-closed.
  if ('agents' in config) {
    throw new LiveHostError('Lobby model seats use the single-seat MATCH_LIVE_MODEL environment; dual-agent mode belongs to the shared host');
  }
  if (env.MATCH_LIVE_STRATEGY !== undefined && config.strategy !== 'direct') {
    throw new LiveHostError('Lobby model seats use the direct strategy: set MATCH_LIVE_STRATEGY=direct or leave it unset');
  }
  if (!seatIds.length || seatIds.some(seat => !Number.isInteger(seat) || seat < 3 || seat > 5)) {
    throw new LiveHostError('Model seats must be among seats 3 to 5');
  }
  const { providerID, id, variant } = config.model;
  const { service, client, checkRoute, reverify } = await admitRoute(env, config, discover);
  const ref = { providerID, id, ...(variant !== undefined ? { variant } : {}) };
  const models: Record<number, AuthorizedModelSeat> = {};
  for (const seat of seatIds) {
    const options = await verify(admissionSignal => opencodeLiveFactory({ ...config, client, authorize: true, admissionSignal,
      seat: seat as 3 | 4 | 5, reverify }),
      'Cannot verify one enabled chat model in the OpenCode catalogue; check service and MATCH_LIVE_MODEL', undefined, true);
    models[seat] = {
      ref, inFlight: 1, perMinute: 4,
      createStrategy: (): Strategy => {
        // Deferred until the first fresh route check; never a cached approval.
        const lifecycle = new AbortController();
        const { signal } = lifecycle;
        let strategy: Strategy | undefined;
        return {
          async decide(input) {
            await checkRoute(service, signal);
            signal.throwIfAborted();
            strategy ??= options.createStrategy() as Strategy;
            return strategy.decide(input);
          },
          async stop() { lifecycle.abort(); await strategy?.stop?.(); },
          async drain() { await strategy?.drain?.(); },
        };
      },
    };
  }
  return {
    enabledModels: [ref],
    models,
    ...(config.decisionIntervalMs !== undefined ? { decisionIntervalMs: config.decisionIntervalMs } : {}),
    budget: {
      seatCount: seatIds.length,
      perSeatLimit: config.lifetimeRequestCap,
      totalLimit: seatIds.length * config.lifetimeRequestCap,
    },
  };
}
