/**
 * OpenCode V2 client boundary for live agent matches (#352).
 *
 * Ordinary headless clients use only two stateless V2 endpoints, per the
 * verified V2 contract: GET /api/model replies `{location, data: Model.Info[]}`
 * and POST /api/experimental/generate/text takes `{prompt, model: Model.Ref}`
 * and replies `{data: {text}}`. Household live play instead uses isolated,
 * deny-all sessions and verifies routing and connection methods (not values).
 *
 * Everything that leaves this module is sanitized: model summaries copy only
 * allowlisted fields, and every failure is a typed `OpenCodeError` whose
 * message never contains request headers, raw transport payloads, or service
 * credentials. Transport failures are classified from allowlisted shapes
 * only (declared error `_tag`s, the generated client's reason words, and bare
 * status numbers) instead of stringifying whatever was thrown.
 */
import { OpenCode } from '@opencode/client';
import { Service } from '@opencode/client/service';
import { setTimeout as delay } from 'node:timers/promises';

/** Catalogue of typed, sanitized failures the backend can surface. */
export type OpenCodeErrorCode =
  | 'route-refused' | 'verification-unavailable' | 'cleanup-failed'
  /** No healthy registered OpenCode service was found (discovery never starts one). */
  | 'unavailable'
  /** The OpenCode service rejected our authentication. */
  | 'unauthorized'
  /** The OpenCode service rejected the request shape. */
  | 'invalid-request'
  /** The selected model is not in the service's catalogue. */
  | 'model-not-found'
  /** The selected model's provider is unknown to the service. */
  | 'provider-not-found'
  /** The service knows the model but cannot generate with it. */
  | 'unsupported-model'
  /** The upstream model provider rejected our credentials. */
  | 'provider-authentication'
  /** The upstream model provider rate-limited the request. */
  | 'provider-rate-limit'
  /** The upstream model provider failed for another reason. */
  | 'provider-error'
  /** The OpenCode service reported itself unavailable. */
  | 'service-unavailable'
  /** The call exceeded its per-call timeout. */
  | 'timeout'
  /** The call was cancelled through an abort signal. */
  | 'aborted'
  /** The request could not reach the OpenCode service. */
  | 'network'
  /** A reply arrived but did not match the documented shape. */
  | 'malformed-reply'
  /** An HTTP status this backend does not classify. */
  | 'http-error'
  /** The strategy is not authorized to call the model (no live match signal). */
  | 'no-live-match'
  /** The player exhausted its per-player request-count cap. */
  | 'request-cap'
  /** The model replied for another observation time than the one sent. */
  | 'stale-reply'
  /** The model replied with a command for another player. */
  | 'wrong-player'
  /** Unclassified failure; details intentionally not propagated. */
  | 'unknown';

export class OpenCodeError extends Error {
  constructor(readonly code: OpenCodeErrorCode, message: string) {
    super(`opencode ${code}: ${message}`);
    this.name = 'OpenCodeError';
  }
}

/** Selected model, mirroring the V2 `Model.Ref` request field. */
export interface OpenCodeModelRef {
  id: string;
  providerID: string;
  variant?: string;
}

/**
 * Sanitized catalogue entry. Copied field by field from `Model.Info`, so
 * provider `headers`, request `body` templates and provider settings can never
 * reach a spectator even if the service sends them.
 */
export interface OpenCodeModelSummary {
  id: string;
  providerID: string;
  name: string;
  type?: string;
  enabled?: boolean;
}

/**
 * The OpenCode connection boundary, injectable so tests run end to end with a
 * fake and no live service. Replies are the documented V2 wire shapes, kept
 * as `unknown` so this module validates instead of trusting.
 */
export interface OpenCodeTransport {
  /** GET /api/model -> `{location, data: Model.Info[]}`. */
  listModels(signal: AbortSignal): Promise<unknown>;
  /** POST /api/experimental/generate/text -> `{data: {text}}`. */
  generateText(request: { prompt: string; model: OpenCodeModelRef }, signal: AbortSignal): Promise<unknown>;
}

const MAX_REPLY_TEXT = 64 * 1024;

const CODE_BY_ERROR_TAG: Record<string, OpenCodeErrorCode> = {
  UnauthorizedError: 'unauthorized',
  ForbiddenError: 'unauthorized',
  ServiceUnavailableError: 'service-unavailable',
  InvalidRequestError: 'invalid-request',
  ModelNotFoundError: 'model-not-found',
  ProviderNotFoundError: 'provider-not-found',
  UnsupportedModelError: 'unsupported-model',
  LocationNotFoundError: 'unavailable',
};

/** Map a thrown transport failure onto the typed catalogue, without leaking. */
export function toOpenCodeError(error: unknown): OpenCodeError {
  if (error instanceof OpenCodeError) return error;
  if (typeof error !== 'object' || error === null) {
    return new OpenCodeError('unknown', 'OpenCode request failed without a recognized error shape');
  }
  const shape = error as { _tag?: string; name?: string; message?: string; reason?: unknown };
  const tag = shape._tag ?? shape.name ?? '';
  const declared = Object.hasOwn(CODE_BY_ERROR_TAG, tag) ? CODE_BY_ERROR_TAG[tag] : undefined;
  if (declared) return new OpenCodeError(declared, 'service rejected the request (details redacted)');
  if (tag === 'ProviderRequestError') {
    const reason = (error as { reason?: unknown }).reason;
    const code: OpenCodeErrorCode = reason === 'authentication' ? 'provider-authentication'
      : reason === 'rate_limit' ? 'provider-rate-limit'
      : 'provider-error';
    return new OpenCodeError(code, 'provider rejected the request (details redacted)');
  }
  // The generated promise client throws ClientError with a reason word; its
  // message may embed a fetch cause, so only the reason and a bare status
  // number are ever propagated.
  const clientReason = (error as { reason?: unknown }).reason;
  if (clientReason === 'UnexpectedStatus') {
    const status = /^UnexpectedStatus: (\d+)$/.exec(shape.message ?? '')?.[1];
    const code: OpenCodeErrorCode = status === '401' || status === '403' ? 'unauthorized'
      : status === '503' ? 'service-unavailable'
      : 'http-error';
    return new OpenCodeError(code, status ? `HTTP ${status}` : 'unexpected HTTP status');
  }
  if (clientReason === 'Transport') return new OpenCodeError('network', 'could not reach the OpenCode service');
  if (clientReason === 'MalformedResponse' || clientReason === 'UnsupportedContentType') {
    return new OpenCodeError('malformed-reply', 'the OpenCode service replied with an unusable body');
  }
  return new OpenCodeError('unknown', 'OpenCode request failed without a recognized error shape');
}

function catalogueOf(raw: unknown): OpenCodeModelSummary[] {
  if (typeof raw !== 'object' || raw === null || !Array.isArray((raw as { data?: unknown }).data)) {
    throw new OpenCodeError('malformed-reply', 'model catalogue reply had no data list');
  }
  // All-or-nothing: a shape change must surface, not silently drop entries.
  return ((raw as { data: unknown[] }).data).map(summaryOf);
}

function summaryOf(raw: unknown): OpenCodeModelSummary {
  if (typeof raw !== 'object' || raw === null) {
    throw new OpenCodeError('malformed-reply', 'model catalogue entry was not an object');
  }
  const { id, providerID, name, type, enabled } = raw as Record<string, unknown>;
  if (typeof id !== 'string' || !id || typeof providerID !== 'string' || !providerID) {
    throw new OpenCodeError('malformed-reply', 'model catalogue entry lacked a model or provider id');
  }
  return {
    id,
    providerID,
    name: typeof name === 'string' && name ? name : id,
    ...(typeof type === 'string' && type ? { type } : {}),
    ...(typeof enabled === 'boolean' ? { enabled } : {}),
  };
}

function textOf(raw: unknown): string {
  const data = typeof raw === 'object' && raw !== null ? (raw as { data?: unknown }).data : undefined;
  const text = typeof data === 'object' && data !== null ? (data as { text?: unknown }).text : undefined;
  if (typeof text !== 'string' || !text) {
    throw new OpenCodeError('malformed-reply', 'generation reply had no text');
  }
  if (text.length > MAX_REPLY_TEXT) {
    throw new OpenCodeError('malformed-reply', `generation reply exceeded ${MAX_REPLY_TEXT} characters`);
  }
  return text;
}

function reasoningOf(raw: unknown): string | undefined {
  const data = typeof raw === 'object' && raw !== null ? (raw as { data?: unknown }).data : undefined;
  if (typeof data !== 'object' || data === null) return undefined;
  const obj = data as { reasoning?: unknown; thinking?: unknown; content?: unknown };
  const direct = typeof obj.reasoning === 'string' && obj.reasoning
    ? obj.reasoning
    : (typeof obj.thinking === 'string' && obj.thinking ? obj.thinking : undefined);
  if (direct) return direct.length <= MAX_REPLY_TEXT ? direct : direct.slice(0, MAX_REPLY_TEXT);
  if (Array.isArray(obj.content)) {
    const joined = obj.content
      .filter((part): part is { type: string; text?: unknown; thinking?: unknown } =>
        Boolean(part) && typeof part === 'object'
        && ((part as { type?: unknown }).type === 'reasoning' || (part as { type?: unknown }).type === 'thinking'))
      .map(part => (typeof part.text === 'string' ? part.text : (typeof part.thinking === 'string' ? part.thinking : '')))
      .filter(Boolean)
      .join('\n');
    if (joined) return joined.length <= MAX_REPLY_TEXT ? joined : joined.slice(0, MAX_REPLY_TEXT);
  }
  return undefined;
}

export interface OpenCodeCallOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface OpenCodeGenerationOptions extends OpenCodeCallOptions {
  model: OpenCodeModelRef;
  /** Ownership notification for the raw transport's lifetime, NOT the
   * abort/timeout-bounded caller promise. Resolves only when that transport
   * fulfills or rejects; carries neither its payload nor its error.
   */
  onTransportStart?: (settlement: Promise<void>) => void;
  /** Optional sanitized model reasoning/thinking observer (#402). */
  onReasoning?: (reasoning: string) => void;
}

export async function callTransport<T>(
  run: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<T> {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 3_600_000) {
    throw new OpenCodeError('invalid-request', 'timeout must be an integer from 1 to 3600000ms');
  }
  const controller = new AbortController();
  let timedOut = false;
  const onAbort = () => controller.abort();
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
  signal?.addEventListener('abort', onAbort, { once: true });
  if (signal?.aborted) controller.abort();
  const abortError = () => new OpenCodeError(timedOut ? 'timeout' : 'aborted', timedOut ? `no reply within ${timeoutMs}ms` : 'request cancelled');
  let rejectAbort: () => void = () => {};
  try {
    if (controller.signal.aborted) throw abortError();
    const cancelled = new Promise<never>((_, reject) => {
      rejectAbort = () => reject(abortError());
      controller.signal.addEventListener('abort', rejectAbort, { once: true });
    });
    // Do not rely on an injected transport (or discovery) honoring its signal.
    let pending: Promise<T>;
    try { pending = run(controller.signal); }
    catch (error) { pending = Promise.reject(error); }
    return await Promise.race([pending, cancelled]);
  } catch (error) {
    if (controller.signal.aborted) throw abortError();
    throw toOpenCodeError(error);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    controller.signal.removeEventListener('abort', rejectAbort);
  }
}

/** The sanitized, timeout-bounded client used by strategies and the host. */
export class OpenCodeClient {
  constructor(
    private readonly transport: OpenCodeTransport,
    private readonly defaults: { timeoutMs?: number; listTimeoutMs?: number } = {},
  ) {}

  static withTransport(transport: OpenCodeTransport, defaults?: { timeoutMs?: number; listTimeoutMs?: number }): OpenCodeClient {
    return new OpenCodeClient(transport, defaults);
  }

  /** One logical deadline and physical drain cover both attempts. A missing
   * model after verification can mean a cold service. Never retry any other
   * failure, or retry without another verification and paid grant claim. */
  withColdRetry(recheckAndClaim: (signal: AbortSignal) => Promise<void>) {
    return this.withAuthRecovery({ onColdModel: recheckAndClaim });
  }

  /**
   * Wrap outbound `generateText` calls with optional match-start verification,
   * cold-service model retry, and on-demand OAuth recovery when an outbound
   * call fails with an authentication error (`unauthorized` or
   * `provider-authentication`). Never runs on local JS ticks.
   */
  withAuthRecovery(hooks: {
    beforeFirstSend?: (signal: AbortSignal) => Promise<void>;
    onColdModel?: (signal: AbortSignal) => Promise<void>;
    onAuthError?: (signal: AbortSignal) => Promise<void>;
  }): OpenCodeClient {
    return new OpenCodeClient({
      listModels: signal => this.transport.listModels(signal),
      generateText: async (request, signal) => {
        if (hooks.beforeFirstSend) {
          await hooks.beforeFirstSend(signal);
          signal.throwIfAborted();
        }
        try { return await this.transport.generateText(request, signal); }
        catch (error) {
          const { code } = toOpenCodeError(error);
          if ((code === 'model-not-found' || code === 'provider-not-found') && hooks.onColdModel) {
            await delay(800, undefined, { signal });
            await hooks.onColdModel(signal);
            signal.throwIfAborted();
            return this.transport.generateText(request, signal);
          }
          if ((code === 'unauthorized' || code === 'provider-authentication') && hooks.onAuthError) {
            await hooks.onAuthError(signal);
            signal.throwIfAborted();
            return this.transport.generateText(request, signal);
          }
          throw error;
        }
      },
    }, this.defaults);
  }

  async listModels(options: OpenCodeCallOptions = {}): Promise<OpenCodeModelSummary[]> {
    const timeoutMs = options.timeoutMs ?? this.defaults.listTimeoutMs ?? 10_000;
    const raw = await callTransport(signal => this.transport.listModels(signal), timeoutMs, options.signal);
    return catalogueOf(raw);
  }

  async generateText(
    prompt: string,
    options: OpenCodeGenerationOptions,
  ): Promise<string> {
    const timeoutMs = options.timeoutMs ?? this.defaults.timeoutMs ?? 30_000;
    const raw = await callTransport(
      signal => {
        const pending = this.transport.generateText({ prompt, model: options.model }, signal);
        options.onTransportStart?.(pending.then(() => {}, () => {}));
        // The original promise still supplies the result/error to callTransport.
        // Abort can end that caller's wait, never this ownership notification.
        return pending;
      },
      timeoutMs,
      options.signal,
    );
    const reasoning = reasoningOf(raw);
    if (reasoning && options.onReasoning) {
      try { options.onReasoning(reasoning); } catch { /* observer only */ }
    }
    return textOf(raw);
  }
}

/** Adapt an official generated client to the transport boundary. */
export function officialClientTransport(client: ReturnType<typeof OpenCode.make>): OpenCodeTransport {
  return {
    async listModels(signal) {
      return client.model.list(undefined, { signal });
    },
    async generateText(request, signal) {
      // The generated client already unwraps the `{data: {text}}` envelope;
      // re-wrap so the transport keeps the documented V2 wire shape.
      return { data: await client.experimental.generate.text(
        { prompt: request.prompt, model: request.model },
        { signal },
      ) };
    },
  };
}

/**
 * Discover the shared local OpenCode service and wrap it in the sanitized
 * client. Discovery never starts a service (`Service.ensure` is deliberately
 * not used); when none is registered the explicit `unavailable` state is
 * thrown for the caller to surface. The endpoint's credentials stay inside
 * the generated client and are never exposed or logged.
 */
async function discoverService() {
  const endpoint = await callTransport(() => Service.discover(), 10_000, undefined);
  if (!endpoint) {
    throw new OpenCodeError('unavailable', 'no healthy registered OpenCode service found');
  }
  return OpenCode.make({
    baseUrl: endpoint.url,
    headers: Service.headers(endpoint),
  });
}

export async function discoverOpenCodeClient(): Promise<OpenCodeClient> {
  return new OpenCodeClient(officialClientTransport(await discoverService()));
}

/** Keep routing checks and generation on the same service. Never consult
 * editable account labels or the credential API. Return only route IDs and
 * connection methods/status, never provider settings, headers or values. */
export interface HouseholdService {
  client: OpenCodeClient;
  route(providerID: string, signal: AbortSignal): Promise<{
    providerID: string; integrationID?: string; disabled: boolean; integrations: unknown;
  }>;
}
export type VerifyLocation = (scope: HouseholdService, signal: AbortSignal) => Promise<void>;

export async function discoverHouseholdClient(verify: VerifyLocation): Promise<HouseholdService> {
  return householdService(await discoverService(), verify);
}

export async function householdService(service: ReturnType<typeof OpenCode.make>, verify: VerifyLocation): Promise<HouseholdService> {
  const { sessionGeneration } = await import('./opencode-session');
  const generateText = sessionGeneration(service, (directory, signal) => verify(scope({ directory }), signal));
  const scope = (location?: { directory: string }): HouseholdService => ({
    client: new OpenCodeClient({
      async listModels(signal) {
        const result = await service.model.list(location ? { location } : undefined, { signal });
        if (location && result.location.directory !== location.directory) throw new OpenCodeError('route-refused', 'Wrong catalogue location');
        return result;
      },
      generateText,
    }),
    route: (providerID: string, signal: AbortSignal) => callTransport(async bounded => {
      const { data: provider, location: routed } = await service.provider.get({ providerID, location }, { signal: bounded });
      const { data, location: connected } = await service.integration.list(location ? { location } : undefined, { signal: bounded });
      if (location && (routed.directory !== location.directory || connected.directory !== location.directory)) {
        throw new OpenCodeError('route-refused', 'Wrong provider location');
      }
      return {
        providerID: provider.id, integrationID: provider.integrationID, disabled: provider.activation === 'disabled',
        integrations: data.map(({ id, connections }) => ({
          id, connections: connections.map(connection => connection.type === 'credential'
            ? { type: connection.type, method: connection.method, status: connection.status === undefined ? undefined : 'unavailable' }
            : { type: connection.type, name: connection.name }),
        })),
      };
    }, 10_000, signal),
  });
  return scope();
}
