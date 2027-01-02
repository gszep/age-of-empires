import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { callTransport, discoverHouseholdClient, OpenCodeError, type HouseholdService, type OpenCodeModelRef, type VerifyLocation } from '../headless/opencode-client';
import { VerificationError, type LiveControllerOptions } from './live-controller';
import { LiveAiMindStore } from './live-mind';
import { opencodeLiveFactory, validateModel, type OpenCodeLiveOptions } from './opencode-live';
import { groveLiveFactory } from './grove/seat';
import { SkillCommander, skillCommanderFactory } from './skills/coder';
import { SkillLibrary } from './skills/library';
import type { PersistedSeatMemory } from './skills/types';
import type { LiveSeatOutboundSink, SharedLiveOptions, SharedLiveSeatOptions } from './server';
import type { AuthorizedModelSeat } from './lobby-live';
import type { Strategy } from '../headless/runner';
import { PLAYER_IDS, type PlayerId } from '../sim/types';

export class LiveHostError extends VerificationError {
  readonly exitCode = 78;
  constructor(message: string, code: VerificationError['code'] = 'route-refused') { super(message, code); }
}

const singleOptions = ['MATCH_LIVE_MODEL', 'MATCH_LIVE_AUTHORIZE', 'MATCH_LIVE_LIMIT',
  'MATCH_LIVE_INTERVAL_MS', 'MATCH_LIVE_TIMEOUT_MS', 'MATCH_LIVE_STRATEGY', 'MATCH_LIVE_MIND',
  'MATCH_LIVE_SKILL_LIBRARY'];
const multiOptions = [
  'MATCH_LIVE_AGENTS',
  'MATCH_LIVE_MODEL_1', 'MATCH_LIVE_MODEL_2', 'MATCH_LIVE_MODEL_3', 'MATCH_LIVE_MODEL_4', 'MATCH_LIVE_MODEL_5',
  'MATCH_LIVE_STRATEGY_1', 'MATCH_LIVE_STRATEGY_2', 'MATCH_LIVE_STRATEGY_3', 'MATCH_LIVE_STRATEGY_4', 'MATCH_LIVE_STRATEGY_5',
  'MATCH_LIVE_AUTHORIZE', 'MATCH_LIVE_LIMIT', 'MATCH_LIVE_INTERVAL_MS', 'MATCH_LIVE_TIMEOUT_MS',
  'MATCH_LIVE_STRATEGY', 'MATCH_LIVE_MIND', 'MATCH_LIVE_SKILL_LIBRARY',
];
const modelPattern = /^([a-z0-9-]+)\/([a-zA-Z0-9][a-zA-Z0-9._-]*)(?:#([a-zA-Z0-9][a-zA-Z0-9._-]*))?$/;

export type LiveSeatStrategyKind = 'grove' | 'direct' | 'skills';
export interface ParsedLiveSeat {
  strategy: LiveSeatStrategyKind;
  model: OpenCodeModelRef;
}
export interface ParsedSingleLiveHost extends ParsedLiveSeat {
  liveMind?: boolean;
  skillLibraryPath?: string;
  lifetimeRequestCap: number;
  decisionIntervalMs?: number;
  timeoutMs?: number;
}
export interface ParsedDualLiveHost {
  agents: 2;
  liveMind?: boolean;
  skillLibraryPath?: string;
  seats: { 1: ParsedLiveSeat; 2: ParsedLiveSeat };
  lifetimeRequestCap: number;
  decisionIntervalMs?: number;
  timeoutMs?: number;
}
export interface ParsedMultiLiveHost {
  agents: number;
  liveMind?: boolean;
  skillLibraryPath?: string;
  seats: Partial<Record<PlayerId, ParsedLiveSeat>>;
  lifetimeRequestCap: number;
  decisionIntervalMs?: number;
  timeoutMs?: number;
}

export interface SkillStrategyFactoryOptions extends OpenCodeLiveOptions {
  player: PlayerId;
  skillLibraryPath?: string;
  /** Shared singleton SkillLibrary across all live skill seats on this host (#461). */
  skillLibrary?: SkillLibrary;
  outbound?: LiveSeatOutboundSink;
  /** Optional lazy reader for persistent seat memory restored from checkpoint sidecar (#462). */
  getInitialMemory?: () => PersistedSeatMemory | undefined;
}

export type SkillStrategyFactory = (options: SkillStrategyFactoryOptions) => Promise<LiveControllerOptions>;

export interface LiveHostExtraOptions {
  /** Optional pluggable factory for `'skills'` strategy seats (#457). */
  skillStrategyFactory?: SkillStrategyFactory;
}

function parseModelRef(raw: string | undefined, varName: string): OpenCodeModelRef {
  const match = modelPattern.exec(raw ?? '');
  if (!match) throw new LiveHostError(`Set ${varName}=provider/model or provider/model#variant`);
  const [, providerID, id, variant] = match;
  return { providerID, id, ...(variant ? { variant } : {}) };
}

function parseStrategyKind(raw: string | undefined, varName = 'MATCH_LIVE_STRATEGY'): LiveSeatStrategyKind {
  const strategy = raw ?? 'grove';
  if (strategy !== 'grove' && strategy !== 'direct' && strategy !== 'skills') {
    throw new LiveHostError(`Set ${varName} to grove, direct or skills`);
  }
  return strategy;
}

function parseSkillLibraryPath(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed !== raw || /[\u0000-\u001F\u007F]/.test(trimmed)) {
    throw new LiveHostError('Set MATCH_LIVE_SKILL_LIBRARY to a valid non-empty file path');
  }
  return trimmed;
}

export function parseLiveHost(env: NodeJS.ProcessEnv): ParsedSingleLiveHost | ParsedDualLiveHost | ParsedMultiLiveHost | undefined {
  const keys = Object.keys(env).filter(key => key.startsWith('MATCH_LIVE'));
  if (!keys.length) return undefined;
  if (env.MATCH_LIVE_MIND !== undefined && env.MATCH_LIVE_MIND !== '0' && env.MATCH_LIVE_MIND !== '1') {
    throw new LiveHostError('Set MATCH_LIVE_MIND to 1 or 0');
  }
  const skillLibraryPath = parseSkillLibraryPath(env.MATCH_LIVE_SKILL_LIBRARY);
  const integer = (key: string, min: number, max: number) => {
    const raw = env[key] ?? '';
    if (!/^[1-9]\d*$/.test(raw) || Number(raw) < min || Number(raw) > max) {
      throw new LiveHostError(`Set ${key} to an integer from ${min} to ${max}`);
    }
    return Number(raw);
  };
  const perSeatRequested = keys.some(key =>
    key === 'MATCH_LIVE_AGENTS'
    || /^MATCH_LIVE_MODEL_[1-5]$/.test(key)
    || /^MATCH_LIVE_STRATEGY_[1-5]$/.test(key));
  if (perSeatRequested) {
    if ('MATCH_LIVE_MODEL' in env) {
      throw new LiveHostError('Use MATCH_LIVE_MODEL_1..5 instead of MATCH_LIVE_MODEL for multi-seat mode');
    }
    if (keys.some(key => !multiOptions.includes(key))) throw new LiveHostError('Unknown MATCH_LIVE option');
    const hasHighSeat = keys.some(key => /^MATCH_LIVE_(?:MODEL|STRATEGY)_[3-5]$/.test(key));
    const configuredSeats = PLAYER_IDS.filter(seat => `MATCH_LIVE_MODEL_${seat}` in env);
    const strategyOnlySeat = PLAYER_IDS.find(seat =>
      `MATCH_LIVE_STRATEGY_${seat}` in env && !(`MATCH_LIVE_MODEL_${seat}` in env));
    if (strategyOnlySeat !== undefined) {
      throw new LiveHostError(`Set MATCH_LIVE_MODEL_${strategyOnlySeat} alongside MATCH_LIVE_STRATEGY_${strategyOnlySeat}`);
    }
    // Preserve exact dual-agent spectator validation when MATCH_LIVE_AGENTS=2 or only seats 1..2 with MATCH_LIVE_AGENTS.
    if (!hasHighSeat && ('MATCH_LIVE_AGENTS' in env)) {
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
        ...('MATCH_LIVE_MIND' in env ? { liveMind: env.MATCH_LIVE_MIND === '1' } : {}),
        ...(skillLibraryPath !== undefined ? { skillLibraryPath } : {}),
        seats: { 1: { strategy: strategy1, model: model1 }, 2: { strategy: strategy2, model: model2 } },
        lifetimeRequestCap: integer('MATCH_LIVE_LIMIT', 1, 4096),
        decisionIntervalMs: 'MATCH_LIVE_INTERVAL_MS' in env ? integer('MATCH_LIVE_INTERVAL_MS', 100, 60_000) : undefined,
        timeoutMs: 'MATCH_LIVE_TIMEOUT_MS' in env ? integer('MATCH_LIVE_TIMEOUT_MS', 1, 300_000) : undefined,
      };
    }
    if (!configuredSeats.length) {
      throw new LiveHostError('Set at least one MATCH_LIVE_MODEL_1..5 for multi-seat live mode');
    }
    if ('MATCH_LIVE_AGENTS' in env) {
      const requestedAgents = integer('MATCH_LIVE_AGENTS', 2, 5);
      if (requestedAgents !== configuredSeats.length) {
        throw new LiveHostError(`MATCH_LIVE_AGENTS=${requestedAgents} requires exactly ${requestedAgents} MATCH_LIVE_MODEL_1..5 entries`);
      }
    }
    const baseStrategy = 'MATCH_LIVE_STRATEGY' in env ? parseStrategyKind(env.MATCH_LIVE_STRATEGY) : undefined;
    const seats: Partial<Record<PlayerId, ParsedLiveSeat>> = {};
    for (const seat of configuredSeats) {
      const modelVar = `MATCH_LIVE_MODEL_${seat}`;
      const strategyVar = `MATCH_LIVE_STRATEGY_${seat}`;
      const model = parseModelRef(env[modelVar], modelVar);
      const strategy = strategyVar in env
        ? parseStrategyKind(env[strategyVar], strategyVar)
        : (baseStrategy ?? 'grove');
      seats[seat] = { strategy, model };
    }
    if (env.MATCH_LIVE_AUTHORIZE !== '1') throw new LiveHostError('Live agents require MATCH_LIVE_AUTHORIZE=1');
    return {
      agents: configuredSeats.length,
      ...('MATCH_LIVE_MIND' in env ? { liveMind: env.MATCH_LIVE_MIND === '1' } : {}),
      ...(skillLibraryPath !== undefined ? { skillLibraryPath } : {}),
      seats,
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
    ...(skillLibraryPath !== undefined ? { skillLibraryPath } : {}),
    model,
    lifetimeRequestCap: integer('MATCH_LIVE_LIMIT', 1, 4096),
    decisionIntervalMs: 'MATCH_LIVE_INTERVAL_MS' in env ? integer('MATCH_LIVE_INTERVAL_MS', 100, 60_000) : undefined,
    timeoutMs: 'MATCH_LIVE_TIMEOUT_MS' in env ? integer('MATCH_LIVE_TIMEOUT_MS', 1, 300_000) : undefined,
  };
}

// The SDK has no immutable plan tier. The separate Gemini API key integration
// can also have an OAuth login: only the plan-specific Google route qualifies.
const providers = new Set(['openai', 'anthropic', 'google-ai-plan']);
const PROVIDER_API_KEY_VARS = new Set([
  'OPENAI_API_KEY',
  'OPENAI_KEY',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_GENERATIVE_AI_API_KEY',
  'GOOGLE_GENAI_API_KEY',
  'GOOGLE_AI_PLAN_API_KEY',
  'GOOGLE_AI_API_KEY',
]);
const PROVIDER_ENV_CONNECTION_PATTERN = /openai|anthropic|claude|google|gemini/i;
function apiKey(key: string): boolean {
  return PROVIDER_API_KEY_VARS.has(key.trim().toUpperCase());
}
function isProviderEnvConnection(provider: string, rowId: unknown, connName: unknown): boolean {
  const name = typeof connName === 'string' ? connName.trim() : '';
  const id = typeof rowId === 'string' ? rowId.trim() : '';
  if (name) {
    return apiKey(name) || PROVIDER_ENV_CONNECTION_PATTERN.test(name) || PROVIDER_ENV_CONNECTION_PATTERN.test(id);
  }
  // Unnamed `{ type: 'env' }` on the selected provider is refused by the OAuth
  // check below; on any other provider row refuse it here as an API-key env risk.
  return id.toLowerCase() !== provider && PROVIDER_ENV_CONNECTION_PATTERN.test(id);
}
const removeKeys = 'Remove OpenAI, Anthropic, Google and Gemini API key environment variables before live play';

class OAuthRefreshingError extends Error {
  constructor() { super('OAuth connection is temporarily refreshing'); }
}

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
function checkConnections(provider: string, integrations: unknown, allowRefreshRetry = false) {
  // A long-running service can have a different environment from this host.
  if (Array.isArray(integrations) && integrations.some(row => Array.isArray(row?.connections)
    && row.connections.some((c: { type?: string; name?: string }) =>
      c?.type === 'env' && isProviderEnvConnection(provider, row?.id, c.name)))) {
    throw new LiveHostError(removeKeys);
  }
  const rows = Array.isArray(integrations) ? integrations.filter(row =>
    typeof row?.id === 'string' && row.id.trim().toLowerCase() === provider) : [];
  const [row] = rows;
  if (rows.length !== 1 || row.id !== provider || !Array.isArray(row.connections) || !row.connections.length) {
    throw new LiveHostError('Expected one connected OAuth integration for the selected provider');
  }
  for (const connection of row.connections) {
    if (connection?.type !== 'credential' || connection.method !== 'oauth') {
      throw new LiveHostError('Every connection on the selected provider must be a healthy OAuth sign-in');
    }
    if (connection.status !== undefined) {
      if (allowRefreshRetry) throw new OAuthRefreshingError();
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

export async function liveHostOptions(
  env: NodeJS.ProcessEnv,
  discover: Discover = discoverHouseholdClient,
  extra?: LiveHostExtraOptions,
): Promise<SharedLiveOptions | undefined> {
  const config = parseLiveHost(env);
  if (!config) return undefined;
  const seatConfigs: [PlayerId, ParsedLiveSeat][] = 'agents' in config
    ? (() => {
      const seatsMap: Partial<Record<PlayerId, ParsedLiveSeat>> = config.seats;
      return PLAYER_IDS.flatMap(seat => seatsMap[seat] ? [[seat, seatsMap[seat]!] as [PlayerId, ParsedLiveSeat]] : []);
    })()
    : [[2, config]];
  // Share ONE singleton SkillLibrary per resolved libraryPath across all seats on this host
  // so concurrent seats never clobber each other's saved skills on disk (#461).
  const sharedSkillLibraries = new Map<string, SkillLibrary>();
  const getSharedSkillLibrary = (libraryPath?: string): SkillLibrary => {
    const key = libraryPath !== undefined ? resolve(libraryPath) : '__memory__';
    let lib = sharedSkillLibraries.get(key);
    if (!lib) {
      lib = new SkillLibrary(libraryPath !== undefined ? { filePath: libraryPath } : {});
      sharedSkillLibraries.set(key, lib);
    }
    return lib;
  };
  const useCustomSkillFactory = Boolean(extra && 'skillStrategyFactory' in extra);
  const skillFactory: SkillStrategyFactory | undefined =
    useCustomSkillFactory
      ? extra!.skillStrategyFactory
      : (opts => skillCommanderFactory({
          ...opts,
          fallbackBaseline: true,
          library: opts.skillLibrary ?? getSharedSkillLibrary(opts.skillLibraryPath),
          ...(opts.skillLibraryPath !== undefined ? { libraryPath: opts.skillLibraryPath } : {}),
          ...(opts.outbound
            ? {
                onChatReply: (text, _gameTime, audience, targetSeat) => {
                  opts.outbound?.onChatReply?.(text, audience, targetSeat);
                },
                onFlare: flare => { opts.outbound?.onFlare?.(flare.x, flare.y); },
              }
            : {}),
          ...(opts.getInitialMemory ? { getInitialMemory: opts.getInitialMemory } : {}),
          ...(opts.mind && 'updateSkills' in opts.mind && typeof (opts.mind as LiveAiMindStore).updateSkills === 'function'
            ? {
                onSkillTelemetry: telemetry => {
                  (opts.mind as LiveAiMindStore).updateSkills(telemetry);
                },
              }
            : {}),
        }));
  for (const [, seatConfig] of seatConfigs) {
    if (!providers.has(seatConfig.model.providerID)) {
      throw new LiveHostError('Live provider must be openai, anthropic or google-ai-plan');
    }
    if (seatConfig.strategy === 'skills' && !skillFactory) {
      throw new LiveHostError('Skill strategy requires a skillStrategyFactory on this host');
    }
  }
  if (Object.keys(env).some(apiKey)) throw new LiveHostError(removeKeys);

  const checkRouteFor = async (
    model: OpenCodeModelRef,
    scope: HouseholdService,
    signal?: AbortSignal,
    cold = false,
    tolerateRefresh = false,
  ) => {
    const { providerID } = model;
    const refreshDelays = tolerateRefresh ? [250, 500] : [];
    for (let refreshAttempt = 0; ; refreshAttempt++) {
      const route = await verify(async bounded => {
        if (signal) await validateModel(scope.client, model, bounded);
        return scope.route(providerID, bounded);
      }, 'Cannot verify OpenCode routing and model on the approved provider', signal, cold);
      if (route.providerID !== providerID || route.integrationID !== providerID || route.disabled !== false) {
        throw new LiveHostError('OpenCode provider does not resolve to the selected integration');
      }
      if (Object.keys(env).some(apiKey)) throw new LiveHostError(removeKeys);
      try {
        checkConnections(providerID, route.integrations, refreshAttempt < refreshDelays.length);
        return;
      } catch (error) {
        if (error instanceof OAuthRefreshingError && refreshAttempt < refreshDelays.length) {
          await delay(refreshDelays[refreshAttempt], undefined, { signal });
          continue;
        }
        if (error instanceof LiveHostError) throw error;
        throw new LiveHostError('Every connection on the selected provider must be a healthy OAuth sign-in');
      }
    }
  };
  const reverifyFor = async (
    model: OpenCodeModelRef,
    scope: HouseholdService,
    signal: AbortSignal,
    cold = false,
    tolerateRefresh = false,
  ) => {
    try { await checkRouteFor(model, scope, signal, cold, tolerateRefresh); }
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
      await reverifyFor(seatConfig.model, scope, signal, true, false);
    }
  }), 'Cannot reach the running OpenCode service or list its connections');
  const { client } = service;

  const admitSeat = async (
    player: PlayerId,
    seatConfig: ParsedLiveSeat,
    modelVar: string,
    enableMindHttp: boolean,
    attachInternalMind: boolean,
  ): Promise<SharedLiveSeatOptions> => {
    const { providerID, id } = seatConfig.model;
    await checkRouteFor(seatConfig.model, service, undefined, true, false);
    const grove = seatConfig.strategy === 'grove';
    const skills = seatConfig.strategy === 'skills';
    const outbound: LiveSeatOutboundSink | undefined = skills ? {} : undefined;
    let requestsUsed = 0;
    let restoredMemory: PersistedSeatMemory | undefined;
    let activeCommander: SkillCommander | undefined;
    // Startup admission already verified OAuth & catalogue for generation 0.
    // Match restarts flip this true so the next match's first outbound LLM
    // call re-verifies OAuth once (never on local 3-second JS skill ticks!).
    let needsMatchStartVerify = false;
    const mind = (enableMindHttp || attachInternalMind) ? new LiveAiMindStore({
      seat: player,
      strategy: seatConfig.strategy,
      providerID,
      modelID: id,
      requestLimit: config.lifetimeRequestCap,
      requestsUsed: () => requestsUsed,
    }) : undefined;
    const sharedLibrary = skills && !useCustomSkillFactory
      ? getSharedSkillLibrary(config.skillLibraryPath)
      : undefined;
    const controller = await verify(admissionSignal => {
      const baseOpts: OpenCodeLiveOptions = {
        player,
        seat: player,
        model: seatConfig.model,
        lifetimeRequestCap: config.lifetimeRequestCap,
        decisionIntervalMs: config.decisionIntervalMs,
        timeoutMs: config.timeoutMs,
        client,
        authorize: true,
        admissionSignal,
        reverify: signal => reverifyFor(seatConfig.model, service, signal, false, false),
        beforeMatchSend: async signal => {
          if (!needsMatchStartVerify) return;
          await reverifyFor(seatConfig.model, service, signal, false, true);
          needsMatchStartVerify = false;
        },
        onAuthError: signal => reverifyFor(seatConfig.model, service, signal, false, true),
        onRequest(used) { requestsUsed = used; },
        mind,
      };
      if (skills) {
        return skillFactory!({
          ...baseOpts,
          player,
          ...(sharedLibrary ? { skillLibrary: sharedLibrary } : {}),
          ...(outbound ? { outbound } : {}),
          ...(config.skillLibraryPath !== undefined ? { skillLibraryPath: config.skillLibraryPath } : {}),
          getInitialMemory: () => restoredMemory,
        });
      }
      return grove ? groveLiveFactory(baseOpts) : opencodeLiveFactory(baseOpts);
    }, `Cannot verify one enabled chat model in the OpenCode catalogue; check service and ${modelVar}`, undefined, true);
    return {
      ...controller,
      commandSeat: player,
      timeoutMs: Math.min(300_000, controller.timeoutMs ?? 30_000),
      onReset(generation) {
        needsMatchStartVerify = true;
        restoredMemory = undefined;
        activeCommander = undefined;
        controller.onReset?.(generation);
      },
      // Do NOT poll OpenCode on every local 3-second JS/Grove tick. Startup and
      // match-start admission + on-demand auth-error recovery enforce OAuth only.
      createStrategy(onReview) {
        const created = controller.createStrategy(onReview);
        activeCommander = created instanceof SkillCommander ? created : undefined;
        return created;
      },
      ...(skills
        ? {
            exportMemory: () => activeCommander?.exportMemory() ?? restoredMemory,
            importMemory: (data: unknown) => {
              if (data && typeof data === 'object' && !Array.isArray(data)) {
                restoredMemory = structuredClone(data as PersistedSeatMemory);
              }
            },
          }
        : {}),
      seat: {
        providerID,
        modelID: id,
        strategy: seatConfig.strategy,
        requestLimit: config.lifetimeRequestCap,
        requestsUsed: () => requestsUsed,
        ...(mind ? { activeSkills: () => mind.currentActiveSkillNames() } : {}),
        ...(grove ? { civilization: 'britons', civilizations: ['britons', 'incas', 'inca'] } : {}),
      },
      ...(mind ? { mind, ...(enableMindHttp ? { liveMind: true } : {}) } : {}),
      ...(outbound ? { outbound } : {}),
    };
  };

  if (!('agents' in config)) {
    const admitted = await admitSeat(2, config, 'MATCH_LIVE_MODEL', Boolean(config.liveMind), config.strategy === 'skills');
    const { commandSeat: _commandSeat, ...legacy } = admitted;
    return legacy;
  }

  const admittedSeats: Partial<Record<PlayerId, SharedLiveSeatOptions>> = {};
  const hasCoopSeat = seatConfigs.some(([seat]) => seat >= 3);
  for (const [seat, seatConfig] of seatConfigs) {
    // Enable HTTP AI Mind endpoints on every configured seat when MATCH_LIVE_MIND=1
    // (preserving legacy dual-agent behavior when MATCH_LIVE_MIND is omitted).
    const enableMindHttp = Boolean(config.liveMind);
    const attachInternalMind = hasCoopSeat || seatConfig.strategy === 'skills';
    admittedSeats[seat] = await admitSeat(seat, seatConfig, `MATCH_LIVE_MODEL_${seat}`, enableMindHttp, attachInternalMind);
  }
  const primarySeat = admittedSeats[2] ? 2 : seatConfigs[0][0];
  const primary = admittedSeats[primarySeat]!;
  return {
    ...primary,
    seats: admittedSeats,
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
