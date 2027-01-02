import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { OpenCodeClient, OpenCodeError, type OpenCodeTransport } from '../headless/opencode-client';
import { createGame } from '../sim/game';
import { observe } from '../sim/observe';
import { LiveController } from './live-controller';
import { OPENING } from './grove/plan';
import type { StrategyInputMessage } from '../protocol/types';
import { LiveHostError, liveHostOptions, liveLobbySeats, parseLiveHost } from './live-host';

const service = vi.hoisted(() => ({
  discover: vi.fn(), make: vi.fn(), provider: vi.fn(), integrations: vi.fn(), catalogue: vi.fn(),
}));
vi.mock('@opencode/client/service', () => ({ Service: { discover: service.discover, headers: () => ({}) } }));
vi.mock('@opencode/client', () => ({ OpenCode: { make: service.make } }));

const env = { MATCH_LIVE_MODEL: 'openai/test-1.0#high', MATCH_LIVE_AUTHORIZE: '1', MATCH_LIVE_LIMIT: '2' };
const secret = 'private@example.invalid Authorization: Bearer never-print';
const account = (label: string) => ({ type: 'credential', method: 'oauth', label });
const openai = { id: 'openai', name: 'OpenAI', connections: [account(`Pro ${secret}`)] };
const anthropic = { id: 'anthropic', name: 'Anthropic', connections: [account('Claude Max 5x'), account('Claude Max 20x')] };
const google = { id: 'google-ai-plan', name: 'Google AI Ultra plan', connections: [account('private@example.invalid')] };
const gemini = { id: 'google', name: 'Gemini API key', connections: [account('Gemini / Code Assist')] };
const rows = [openai, anthropic, google, gemini];
const model = { id: 'test-1.0', providerID: 'openai', enabled: true, type: 'chat', name: secret };

function fixture(integrations: unknown = rows, catalogue: unknown = { data: [model] }) {
  const generateText = vi.fn<OpenCodeTransport['generateText']>(async () => { throw Error(secret); });
  const listModels = vi.fn(async () => catalogue);
  const client = OpenCodeClient.withTransport({ listModels, generateText });
  const route = vi.fn(async (providerID: string) => ({ providerID, integrationID: providerID, disabled: false, integrations }));
  const discover = vi.fn(async () => ({ client, route }));
  return { discover, route, listModels, generateText };
}

describe('household live opt-in', () => {
  it('does not discover a service or require a clean provider environment for normal play', async () => {
    const { discover } = fixture();
    expect(await liveHostOptions({ MATCH_PORT: '5173', OPENAI_API_KEY: secret }, discover)).toBeUndefined();
    expect(discover).not.toHaveBeenCalled();
  });

  it('recognizes the exact model, optional variant and bounded integer options', () => {
    expect(parseLiveHost(env)).toEqual({
      strategy: 'grove', liveMind: false,
      model: { providerID: 'openai', id: 'test-1.0', variant: 'high' }, lifetimeRequestCap: 2,
    });
    // The AI Mind endpoints are an explicit opt-in (#402).
    expect(parseLiveHost({ ...env, MATCH_LIVE_MIND: '1' })?.liveMind).toBe(true);
    expect(parseLiveHost({ ...env, MATCH_LIVE_MIND: '0' })?.liveMind).toBe(false);
    for (const bad of ['', 'yes', 'true', ' 1']) {
      expect(() => parseLiveHost({ ...env, MATCH_LIVE_MIND: bad })).toThrow('MATCH_LIVE_MIND');
    }
    expect(parseLiveHost({ ...env, MATCH_LIVE_STRATEGY: 'direct', MATCH_LIVE_MODEL: 'anthropic/test', MATCH_LIVE_LIMIT: '4096',
      MATCH_LIVE_INTERVAL_MS: '60000', MATCH_LIVE_TIMEOUT_MS: '300000' })).toEqual({
      strategy: 'direct', liveMind: false, model: { providerID: 'anthropic', id: 'test' }, lifetimeRequestCap: 4096,
      decisionIntervalMs: 60000, timeoutMs: 300000,
    });
  });

  it.each([
    ...Object.keys(env).map(key => Object.fromEntries(Object.entries(env).filter(([k]) => k !== key))),
    { MATCH_LIVE_INTERVAL_MS: '100' }, { MATCH_LIVE_TIMEOUT_MS: '1' }, { MATCH_LIVE_MODEL: '' },
    { ...env, MATCH_LIVE_LIMT: '4' },
    { MATCH_LIVE_STRATEGY: 'direct' }, { ...env, MATCH_LIVE_STRATEGY: 'Grove' },
    { ...env, MATCH_LIVE_STRATEGY: '' }, { ...env, MATCH_LIVE_STRATEGY: ' direct' },
    ...['', '0', 'yes', 'true', secret].map(MATCH_LIVE_AUTHORIZE => ({ ...env, MATCH_LIVE_AUTHORIZE })),
    ...['', 'openai', '/m', 'openai/', 'openai/a/b', 'openai/m#', 'openai/m#x#y', 'openai/ a',
      'openai/m\n', `openai/${secret}`, 'google/gemini', 'unknown/m', 'constructor/m',
      'OpenAI/m', ' openai/m', 'openai /m', 'google-ai-plan/m ', 'GOOGLE/m', 'google /m']
      .map(MATCH_LIVE_MODEL => ({ ...env, MATCH_LIVE_MODEL })),
    ...['', '0', '-1', ' 2', '1.5', '01', '1e2', 'Infinity', 'NaN', '4097'].map(MATCH_LIVE_LIMIT => ({ ...env, MATCH_LIVE_LIMIT })),
    ...['', '99', '60001', '150.5'].map(MATCH_LIVE_INTERVAL_MS => ({ ...env, MATCH_LIVE_INTERVAL_MS })),
    ...['', '0', '300001', '2e3'].map(MATCH_LIVE_TIMEOUT_MS => ({ ...env, MATCH_LIVE_TIMEOUT_MS })),
    ...['OPENAI_API_KEY', 'OPENAI_KEY', 'ANTHROPIC_API_KEY', 'ANTHROPIC_KEY', 'ANTHROPIC_AUTH_TOKEN',
      'CLAUDE_API_KEY', 'GOOGLE_API_KEY', 'GEMINI_API_KEY',
      'GOOGLE_GENERATIVE_AI_API_KEY', 'GOOGLE_AI_PLAN_API_KEY', 'GOOGLE_GENAI_API_KEY',
      'GOOGLE_AI_API_KEY', ' openai_api_key '].map(key => ({ ...env, [key]: secret })),
    { ...env, OPENAI_API_KEY: '' },
  ])('refuses incomplete, malformed or unsafe configuration before discovery (%#)', async bad => {
    const { discover } = fixture();
    const result = liveHostOptions(bad, discover);
    await expect(result).rejects.toBeInstanceOf(LiveHostError);
    await expect(result).rejects.not.toThrow(secret);
    expect(discover).not.toHaveBeenCalled();
  });

  it('allows unrelated host env vars containing token/secret while still refusing real provider API keys (#461)', async () => {
    const f = fixture();
    const benignEnv = {
      ...env,
      GOOGLE_CLIENT_SECRET_JSON_FILE: '/etc/gcloud/client_secret.json',
      CLAUDE_CODE_OAUTH_TOKEN: 'oauth-session-token',
      ANTHROPIC_SESSION_SECRET: 'unrelated-session-secret',
      OPENAI_ORG_TOKEN: 'unrelated-org-token',
    };
    const live = await liveHostOptions(benignEnv, f.discover);
    expect(live?.seat?.modelID).toBe('test-1.0');
  });
});

describe('subscription metadata admission', () => {
  it('checks the connection-list rows and catalogue on one discovered service without ever starting one', async () => {
    service.discover.mockResolvedValueOnce(undefined);
    await expect(liveHostOptions(env)).rejects.toThrow('running OpenCode service');
    expect(service.make).not.toHaveBeenCalled();
    service.discover.mockResolvedValue({ url: 'http://fixture.invalid' });
    service.provider.mockResolvedValue({ data: { id: 'openai', integrationID: 'openai', activation: 'auto' } });
    service.make.mockReturnValue({
      provider: { get: service.provider }, integration: { list: service.integrations }, model: { list: service.catalogue },
    });
    service.integrations.mockResolvedValueOnce({ data: [...rows, {
      id: 'other', connections: [{ type: 'env', name: 'NEW_GEMINI_DEPLOYMENT_KEY_2' }],
    }] });
    await expect(liveHostOptions(env)).rejects.toThrow('API key environment');
    expect(service.catalogue).not.toHaveBeenCalled();
    service.integrations.mockResolvedValue({ data: rows });
    service.catalogue.mockResolvedValueOnce({ data: [model] });
    expect((await liveHostOptions(env))?.seat?.modelID).toBe('test-1.0');
    expect(service.make).toHaveBeenCalledTimes(2);
    expect(service.provider).toHaveBeenCalledWith({ providerID: 'openai' }, { signal: expect.any(AbortSignal) });
    expect(service.integrations).toHaveBeenCalledTimes(2);
    expect(service.catalogue).toHaveBeenCalledTimes(1);
    service.catalogue.mockRejectedValueOnce(Error(secret));
    await expect(liveHostOptions(env)).rejects.toThrow(/catalogue/);
  });

  it.each([openai, anthropic, google])('accepts $id alongside unrelated Gemini API key without generating', async row => {
    const f = fixture(rows, { data: [{ ...model, providerID: row.id }] });
    const live = await liveHostOptions({ ...env, MATCH_LIVE_MODEL: `${row.id}/test-1.0` }, f.discover);
    expect(live?.seat?.requestsUsed()).toBe(0);
    expect(f.listModels).toHaveBeenCalledTimes(1);
    expect(f.generateText).not.toHaveBeenCalled();
  });

  it.each([
    undefined, null, {}, secret, [], [gemini], [openai, openai], [{ ...openai, id: 'OpenAI' }],
    [openai, { ...openai, id: ' openai ' }], [{ ...openai, id: ' openai ' }],
    [{ ...openai, connections: [] }], [{ ...openai, connections: null }],
    ...[null, {}, { type: 'env' }, { ...account('Pro'), status: 'needs_auth' },
      ...['key', 'external', 'KEY', ' key ', 'OAuth', 'oauth ', ' oauth'].map(method => ({ ...account('Pro'), method })),
      { ...account('Pro'), type: 'Credential' }].map(bad => [{ ...openai, connections: [...openai.connections, bad] }]),
  ].map(value => [value] as const))('rejects missing, malformed, ambiguous and non-OAuth rows (%#)', async value => {
    const f = fixture(value ?? null);
    await expect(liveHostOptions(env, f.discover)).rejects.toThrow(/OAuth/);
    expect(f.listModels).not.toHaveBeenCalled();
    expect(f.generateText).not.toHaveBeenCalled();
  });

  it.each([
    [openai, 'Pro personal'], [openai, 'Not Pro'], [openai, 'Plus'], [openai, 'Pro API key'],
    [anthropic, 'Not Max'], [anthropic, 'max@example.invalid'], [anthropic, 'Claude API key'],
    [google, 'Gemini API key'], [google, ''],
  ] as const)('ignores editable names and labels for both OAuth and key credentials (%#)', async (row, label) => {
    const config = { ...env, MATCH_LIVE_MODEL: `${row.id}/test-1.0` };
    const catalogue = { data: [{ ...model, providerID: row.id }] };
    const connection = account(label);
    const renamed = { ...row, name: 'Not a plan', connections: [connection] };
    const f = fixture([renamed], catalogue);
    expect((await liveHostOptions(config, f.discover))?.seat?.providerID).toBe(row.id);
    connection.method = 'key';
    await expect(liveHostOptions(config, f.discover)).rejects.toThrow(/OAuth/);
    expect(f.generateText).not.toHaveBeenCalled();
  });

  it.each([
    { providerID: 'google' }, { integrationID: 'google' }, { integrationID: 'OPENAI' },
    { integrationID: 'openai ' }, { integrationID: '' }, { disabled: true },
  ])('refuses disabled or redirected provider routes (%#)', async fields => {
    const f = fixture();
    f.route.mockResolvedValueOnce({ providerID: 'openai', integrationID: 'openai', disabled: false, integrations: rows, ...fields });
    await expect(liveHostOptions(env, f.discover)).rejects.toThrow(/selected integration/);
    expect(f.generateText).not.toHaveBeenCalled();
  });

  it('rejects Google plan models redirected to the Gemini API key integration', async () => {
    const f = fixture(rows, { data: [{ ...model, providerID: google.id }] });
    f.route.mockResolvedValueOnce({ providerID: google.id, integrationID: gemini.id, disabled: false, integrations: rows });
    await expect(liveHostOptions({ ...env, MATCH_LIVE_MODEL: `${google.id}/test-1.0` }, f.discover))
      .rejects.toThrow(/selected integration/);
    expect(f.generateText).not.toHaveBeenCalled();
  });

  it('sanitizes discovery and connection-list failures', async () => {
    const result = liveHostOptions(env, async () => { throw Error(secret); });
    await expect(result).rejects.toThrow('running OpenCode service');
    await expect(result).rejects.not.toThrow(secret);
  });

  it.each([{}, { data: [] }, { data: [model, model] },
    ...[{ providerID: 'wrong' }, { providerID: 'anthropic' }, { providerID: 'OpenAI' }, { providerID: ' openai ' },
      { id: 'wrong' }, { id: 'TEST-1.0' }, { id: 'test-1.0 ' }, { enabled: false }, { enabled: undefined },
      { enabled: 'true' }, { type: 'embedding' }].map(fields => ({ data: [{ ...model, ...fields }] })),
  ])('refuses unconfirmed enabled chat models (%#)', async catalogue => {
    const f = fixture(rows, catalogue);
    await expect(liveHostOptions(env, f.discover)).rejects.toThrow(/catalogue/);
    expect(f.generateText).not.toHaveBeenCalled();
  });

  it('does not poll OpenCode on local ticks; verifies at startup, match restart, and on-demand auth errors (#461)', async () => {
    const f = fixture();
    f.generateText.mockResolvedValue({ data: { text: JSON.stringify(OPENING) } });
    const live = (await liveHostOptions(env, f.discover))!;
    const startupRouteCalls = f.route.mock.calls.length;
    const startupModelCalls = f.listModels.mock.calls.length;
    expect(startupRouteCalls).toBe(1);
    expect(startupModelCalls).toBe(1);

    const controller = new LiveController(live);
    const baseObs = { ...observe(createGame(374), 2), civilization: 'britons' };
    try {
      // Tick 0 launches the opening review; ticks 1..3 are local routine ticks that MUST NOT poll route/catalogue!
      await controller.requestDecision({ type: 'observation', text: '', rejected: [], observation: baseObs }, 0, 0);
      await vi.waitFor(() => expect(controller.reviewStatus.reviewsAccepted).toBe(1));
      expect(f.route).toHaveBeenCalledTimes(startupRouteCalls);
      expect(f.listModels).toHaveBeenCalledTimes(startupModelCalls);

      // Match restart sets needsMatchStartVerify so the restarted match's first outbound LLM call re-verifies OAuth once.
      controller.reset(1);
      f.route.mockResolvedValueOnce({ providerID: 'openai', integrationID: 'google', disabled: false, integrations: rows });
      await new Promise(r => setTimeout(r, 110));
      await controller.requestDecision({ type: 'observation', text: '', rejected: [], observation: { ...baseObs, time: 0 } }, 0, 1);
      await vi.waitFor(() => expect(controller.failureReason).toBe('route-refused'));
      expect(f.route).toHaveBeenCalledTimes(startupRouteCalls + 1);
      expect(f.generateText).toHaveBeenCalledTimes(1); // Revoked restarted match never reached generateText!
    } finally {
      controller.stop();
    }
  });

  it('tolerates brief OAuth refresh windows on outbound auth errors and refuses genuine revocation (#461)', async () => {
    const f = fixture();
    const live = (await liveHostOptions({ ...env, MATCH_LIVE_LIMIT: '10' }, f.discover))!;
    const baseObs = { ...observe(createGame(374), 2), civilization: 'britons' };

    // Outbound LLM call fails once with provider-authentication while OAuth briefly reports status: 'unavailable',
    // then OAuth recovers on retry -> generation succeeds without failing the seat!
    f.generateText
      .mockRejectedValueOnce({ _tag: 'ProviderRequestError', reason: 'authentication' })
      .mockResolvedValueOnce({ data: { text: JSON.stringify(OPENING) } });
    f.route
      .mockResolvedValueOnce({
        providerID: 'openai', integrationID: 'openai', disabled: false,
        integrations: [{ ...openai, connections: [{ ...account('Pro'), status: 'unavailable' }] }],
      })
      .mockResolvedValueOnce({
        providerID: 'openai', integrationID: 'openai', disabled: false, integrations: rows,
      });

    const controller = new LiveController(live);
    try {
      await controller.requestDecision({ type: 'observation', text: '', rejected: [], observation: baseObs }, 0, 0);
      await vi.waitFor(() => expect(controller.reviewStatus.reviewsAccepted).toBe(1), { timeout: 3000 });
      expect(controller.failureReason).toBeUndefined();
      expect(f.generateText).toHaveBeenCalledTimes(2);

      // Genuine revocation to an API key on a subsequent auth error STILL fails closed with route-refused!
      controller.reset(1);
      f.route.mockResolvedValueOnce({
        providerID: 'openai', integrationID: 'openai', disabled: false,
        integrations: [{ ...openai, connections: [{ type: 'credential', method: 'key' }] }],
      });
      await new Promise(r => setTimeout(r, 110));
      await controller.requestDecision({ type: 'observation', text: '', rejected: [], observation: { ...baseObs, time: 0 } }, 0, 1);
      await vi.waitFor(() => expect(controller.failureReason).toBe('route-refused'), { timeout: 3000 });
    } finally {
      controller.stop();
    }
  });
});

describe('bounded read-only verification', () => {
  const input: StrategyInputMessage = { type: 'observation', text: '', rejected: [],
    observation: { ...observe(createGame(374), 2), civilization: 'britons' } };

  it('retries a startup route outage without requesting a review', async () => {
    const f = fixture();
    f.route.mockRejectedValueOnce(new OpenCodeError('network', secret));
    const live = await liveHostOptions(env, f.discover);
    expect(f.route).toHaveBeenCalledTimes(2);
    expect(live?.seat?.requestsUsed()).toBe(0);
    expect(f.generateText).not.toHaveBeenCalled();
  });

  it('waits for a cold provider and catalogue during admission, without claiming budget', async () => {
    const f = fixture();
    f.route.mockRejectedValueOnce({ _tag: 'ProviderNotFoundError' });
    f.listModels.mockResolvedValueOnce({ data: [] });
    const live = await liveHostOptions(env, f.discover);
    expect(f.route).toHaveBeenCalledTimes(2);
    expect(f.listModels).toHaveBeenCalledTimes(2);
    expect(live?.seat?.requestsUsed()).toBe(0);
    expect(f.generateText).not.toHaveBeenCalled();
  });

  it.each(['recovered', 'still cold', 'revoked', 'cap', 'provider rate-limit'] as const)(
    'cold retry is bounded, reverified and charged; rate-limit is non-fatal on Grove: %s', async mode => {
      const f = fixture();
      const live = (await liveHostOptions({ ...env, MATCH_LIVE_LIMIT: mode === 'cap' ? '1' : '3' }, f.discover))!;
      f.generateText.mockImplementationOnce(async () => {
        if (mode === 'revoked') f.route.mockResolvedValueOnce({
          providerID: 'openai', integrationID: 'other', disabled: false, integrations: rows,
        });
        if (mode === 'provider rate-limit') throw { _tag: 'ProviderRequestError', reason: 'rate_limit' };
        throw { _tag: 'ModelNotFoundError' };
      });
      if (mode === 'still cold') f.generateText.mockRejectedValue({ _tag: 'ProviderNotFoundError' });
      else f.generateText.mockResolvedValue({ data: { text: JSON.stringify(OPENING) } });
      const controller = new LiveController(live);
      await controller.requestDecision(input, 0, 0);
      const expected = { recovered: undefined, 'still cold': 'provider-not-found', revoked: 'route-refused',
        cap: 'request-cap', 'provider rate-limit': undefined }[mode];
      await vi.waitFor(() => {
        if (mode === 'provider rate-limit') {
          expect(f.generateText).toHaveBeenCalledTimes(1);
        } else if (mode === 'recovered') {
          expect(controller.reviewStatus.reviewsAccepted).toBe(1);
        } else {
          expect(controller.failureReason).toBe(expected);
        }
      }, { timeout: 3000 });
      expect(controller.failureReason).toBe(expected);
      expect(controller.reviewStatus.reviewsAccepted).toBe(mode === 'recovered' ? 1 : 0);
      const sends = mode === 'recovered' || mode === 'still cold' ? 2 : 1;
      expect(live.seat?.requestsUsed()).toBe(sends);
      expect(f.generateText).toHaveBeenCalledTimes(sends);
      // Startup checked once; cold retry re-verifies once only when recovering from ModelNotFoundError.
      const checks = mode === 'revoked' || sends === 2 ? 2 : 1;
      expect(f.route).toHaveBeenCalledTimes(checks);
      expect(f.listModels).toHaveBeenCalledTimes(checks);
      if (sends === 2) {
        expect(f.generateText.mock.calls[1][0]).toEqual(f.generateText.mock.calls[0][0]);
        expect(f.route.mock.invocationCallOrder[1]).toBeGreaterThan(f.generateText.mock.invocationCallOrder[0]);
        expect(f.generateText.mock.invocationCallOrder[1]).toBeGreaterThan(f.route.mock.invocationCallOrder[1]);
      }
      controller.stop();
    });

  it.each(['key', 'disabled', 'missing', 'unauthorized', 'timeout', 'unreachable'] as const)(
    'distinguishes refusal from loss of verification (%s) at startup without sending', async mode => {
      const f = fixture();
      const allowed = { providerID: 'openai', integrationID: 'openai', disabled: false, integrations: rows };
      const unavailable = mode === 'timeout' || mode === 'unreachable';
      if (mode === 'key') f.route.mockResolvedValue({ ...allowed,
        integrations: [{ ...openai, connections: [{ type: 'credential', method: 'key' }] }] });
      if (mode === 'disabled') f.route.mockResolvedValue({ ...allowed, disabled: true });
      if (mode === 'missing') f.listModels.mockResolvedValue({ data: [] });
      if (mode === 'unauthorized') f.route.mockRejectedValue(new OpenCodeError('unauthorized', secret));
      if (mode === 'unreachable') f.route.mockRejectedValue(Error(secret));
      if (mode === 'timeout') f.route.mockImplementation(() => new Promise(() => {}));
      const err = await liveHostOptions(env, f.discover).catch(e => e);
      expect(err).toBeInstanceOf(LiveHostError);
      expect((err as LiveHostError).code).toBe(unavailable ? 'verification-unavailable' : 'route-refused');
      expect(f.generateText).not.toHaveBeenCalled();
    });
});

describe('private lobby live seats (#380)', () => {
  it('returns nothing, and discovers nothing, without any MATCH_LIVE option', async () => {
    const { discover } = fixture();
    expect(await liveLobbySeats({ OPENAI_API_KEY: secret }, [3], discover)).toBeUndefined();
    expect(discover).not.toHaveBeenCalled();
  });

  it('admits one OAuth route and returns one exact-limit direct seat per requested lobby seat', async () => {
    const f = fixture();
    const live = await liveLobbySeats({ ...env, MATCH_LIVE_STRATEGY: 'direct' }, [3, 4], f.discover);
    expect(f.discover).toHaveBeenCalledTimes(1);
    expect(Object.keys(live!.models).map(Number)).toEqual([3, 4]);
    expect(live!.enabledModels).toEqual([{ providerID: 'openai', id: 'test-1.0', variant: 'high' }]);
    for (const seat of Object.values(live!.models)) {
      expect(seat).toMatchObject({ inFlight: 1, perMinute: 4, ref: { providerID: 'openai', id: 'test-1.0', variant: 'high' } });
      expect(typeof seat.createStrategy).toBe('function');
    }
    // Admission never issues a generation; no model call exists before a decision.
    expect(f.generateText).not.toHaveBeenCalled();
  });

  it('refuses Grove, seats outside 3 to 5, API-key environments and non-OAuth routes', async () => {
    await expect(liveLobbySeats({ ...env, MATCH_LIVE_STRATEGY: 'grove' }, [3], fixture().discover)).rejects.toThrow(/direct strategy/);
    for (const seats of [[], [2], [6], [3.5]]) {
      await expect(liveLobbySeats(env, seats, fixture().discover)).rejects.toThrow(/seats 3 to 5/);
    }
    await expect(liveLobbySeats({ ...env, OPENAI_API_KEY: secret }, [3], fixture().discover)).rejects.toThrow(/API key/);
    const apiKeyRoute = fixture([{ id: 'openai', name: 'OpenAI', connections: [{ type: 'env', name: 'OPENAI_API_KEY' }] }]);
    await expect(liveLobbySeats(env, [3], apiKeyRoute.discover)).rejects.toThrow();
    expect(apiKeyRoute.generateText).not.toHaveBeenCalled();
  });

  it('rechecks the route before every decision and never falls back to a builtin bot', async () => {
    const f = fixture();
    const live = await liveLobbySeats(env, [3], f.discover);
    const calls = f.route.mock.calls.length;
    const strategy = live!.models[3].createStrategy();
    // Revoke the route after admission: the next decision must fail closed.
    f.route.mockRejectedValue(new OpenCodeError('route-refused', 'revoked'));
    await expect(strategy.decide({ type: 'observation', observation: observe(createGame(380), 2), text: '', rejected: [] })).rejects.toBeDefined();
    expect(f.route.mock.calls.length).toBeGreaterThan(calls);
    expect(f.generateText).not.toHaveBeenCalled();
    await strategy.stop?.();
  });
});

describe('multi-seat co-op live host config & pluggable skills strategy (#457)', () => {
  it('parses MATCH_LIVE_MODEL_1..5, MATCH_LIVE_STRATEGY_1..5 (grove/direct/skills) and MATCH_LIVE_SKILL_LIBRARY fail-closed', () => {
    const parsed = parseLiveHost({
      MATCH_LIVE_MODEL_3: 'openai/test-1.0#high',
      MATCH_LIVE_STRATEGY_3: 'skills',
      MATCH_LIVE_MODEL_5: 'anthropic/claude-opus',
      MATCH_LIVE_STRATEGY_5: 'grove',
      MATCH_LIVE_SKILL_LIBRARY: '.local/ai-skills/library.json',
      MATCH_LIVE_AUTHORIZE: '1',
      MATCH_LIVE_LIMIT: '64',
      MATCH_LIVE_MIND: '1',
    });
    expect(parsed).toEqual({
      agents: 2,
      liveMind: true,
      skillLibraryPath: '.local/ai-skills/library.json',
      seats: {
        3: { strategy: 'skills', model: { providerID: 'openai', id: 'test-1.0', variant: 'high' } },
        5: { strategy: 'grove', model: { providerID: 'anthropic', id: 'claude-opus' } },
      },
      lifetimeRequestCap: 64,
      decisionIntervalMs: undefined,
      timeoutMs: undefined,
    });

    // Rejects mismatched agent count, orphaned strategy without model, invalid library path, mixed MATCH_LIVE_MODEL, and bad strategy.
    for (const bad of [
      { MATCH_LIVE_AGENTS: '3', MATCH_LIVE_MODEL_3: 'openai/m', MATCH_LIVE_MODEL_5: 'anthropic/m', MATCH_LIVE_AUTHORIZE: '1', MATCH_LIVE_LIMIT: '8' },
      { MATCH_LIVE_STRATEGY_3: 'grove', MATCH_LIVE_MODEL_5: 'anthropic/m', MATCH_LIVE_AUTHORIZE: '1', MATCH_LIVE_LIMIT: '8' },
      { MATCH_LIVE_MODEL_3: 'openai/m', MATCH_LIVE_MODEL: 'openai/m', MATCH_LIVE_AUTHORIZE: '1', MATCH_LIVE_LIMIT: '8' },
      { MATCH_LIVE_MODEL_3: 'openai/m', MATCH_LIVE_STRATEGY_3: 'invalid', MATCH_LIVE_AUTHORIZE: '1', MATCH_LIVE_LIMIT: '8' },
      { MATCH_LIVE_MODEL_3: 'openai/m', MATCH_LIVE_SKILL_LIBRARY: '   ', MATCH_LIVE_AUTHORIZE: '1', MATCH_LIVE_LIMIT: '8' },
      { MATCH_LIVE_MODEL_3: 'openai/m', MATCH_LIVE_AUTHORIZE: '0', MATCH_LIVE_LIMIT: '8' },
    ]) {
      expect(() => parseLiveHost(bad)).toThrow(LiveHostError);
    }
  });

  it('refuses skills strategy before discovery unless skillStrategyFactory is provided, and enforces OAuth guards when wired', async () => {
    const multiEnv = {
      MATCH_LIVE_MODEL_3: 'openai/test-1.0',
      MATCH_LIVE_STRATEGY_3: 'skills',
      MATCH_LIVE_MODEL_5: 'anthropic/claude-opus',
      MATCH_LIVE_STRATEGY_5: 'grove',
      MATCH_LIVE_SKILL_LIBRARY: '.local/ai-skills/test.json',
      MATCH_LIVE_AUTHORIZE: '1',
      MATCH_LIVE_LIMIT: '12',
      MATCH_LIVE_MIND: '1',
    };
    const catalogue = {
      data: [
        { id: 'test-1.0', providerID: 'openai', enabled: true, type: 'chat' },
        { id: 'claude-opus', providerID: 'anthropic', enabled: true, type: 'chat' },
      ],
    };

    // Explicitly passing skillStrategyFactory: undefined -> fails closed before any discovery.
    const fNoFactory = fixture(rows, catalogue);
    await expect(liveHostOptions(multiEnv, fNoFactory.discover, { skillStrategyFactory: undefined })).rejects.toThrow(/skillStrategyFactory/);
    expect(fNoFactory.discover).not.toHaveBeenCalled();

    // Default built-in skillCommanderFactory works out-of-the-box with approved OAuth routes (zero paid calls).
    const fBuiltIn = fixture(rows, catalogue);
    const builtInLive = (await liveHostOptions({ ...multiEnv, MATCH_LIVE_SKILL_LIBRARY: undefined }, fBuiltIn.discover))!;
    expect(builtInLive.seats?.[3]?.commandSeat).toBe(3);
    expect(builtInLive.seats?.[3]?.seat).toMatchObject({ providerID: 'openai', modelID: 'test-1.0', strategy: 'skills', requestLimit: 12 });
    expect(builtInLive.seats?.[3]?.liveMind).toBe(true);

    // API key environment variable still fails closed even with factory supplied.
    const factory = vi.fn(async opts => ({
      commandSeat: opts.player,
      createStrategy: () => ({ decide: () => [] }),
    }));
    const fApiKey = fixture(rows, catalogue);
    await expect(liveHostOptions({ ...multiEnv, OPENAI_API_KEY: secret }, fApiKey.discover, { skillStrategyFactory: factory }))
      .rejects.toThrow(/API key/);
    expect(fApiKey.discover).not.toHaveBeenCalled();
    expect(factory).not.toHaveBeenCalled();

    // With approved OAuth routes + factory -> admits Seat 3 (skills) and Seat 5 (grove),
    // forwarding skillLibraryPath, mind store, and per-decision OAuth re-verification!
    const fOk = fixture(rows, catalogue);
    const live = (await liveHostOptions(multiEnv, fOk.discover, { skillStrategyFactory: factory }))!;
    expect(factory).toHaveBeenCalledTimes(1);
    expect(factory.mock.calls[0][0]).toMatchObject({
      player: 3,
      skillLibraryPath: '.local/ai-skills/test.json',
      authorize: true,
    });
    expect(live.seats?.[3]?.commandSeat).toBe(3);
    expect(live.seats?.[3]?.seat).toMatchObject({ providerID: 'openai', modelID: 'test-1.0', strategy: 'skills', requestLimit: 12 });
    expect(live.seats?.[3]?.liveMind).toBe(true);
    expect(live.seats?.[5]?.commandSeat).toBe(5);
    expect(live.seats?.[5]?.seat).toMatchObject({
      providerID: 'anthropic',
      modelID: 'claude-opus',
      strategy: 'grove',
      civilization: 'britons',
      civilizations: ['britons', 'incas', 'inca'],
    });
    expect(live.seats?.[5]?.liveMind).toBe(true);

    // Local skills ticks MUST NOT poll OpenCode route/catalogue on every decide() (#461)!
    const routeCallsBefore = fOk.route.mock.calls.length;
    const skillStrat = live.seats![3]!.createStrategy();
    expect(await skillStrat.decide({} as StrategyInputMessage)).toEqual([]);
    expect(fOk.route).toHaveBeenCalledTimes(routeCallsBefore);
    await skillStrat.stop?.();
    expect(fOk.generateText).not.toHaveBeenCalled();
  });

  it('shares ONE singleton SkillLibrary instance across multiple skills seats (Seats 3, 4, 5) (#461)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shared-skill-lib-'));
    try {
      const libPath = join(dir, 'library.json');
      const multiSkillsEnv = {
        MATCH_LIVE_MODEL_3: 'openai/test-1.0',
        MATCH_LIVE_STRATEGY_3: 'skills',
        MATCH_LIVE_MODEL_4: 'anthropic/claude-opus',
        MATCH_LIVE_STRATEGY_4: 'skills',
        MATCH_LIVE_MODEL_5: 'google-ai-plan/gemini-pro',
        MATCH_LIVE_STRATEGY_5: 'skills',
        MATCH_LIVE_SKILL_LIBRARY: libPath,
        MATCH_LIVE_AUTHORIZE: '1',
        MATCH_LIVE_LIMIT: '32',
      };
      const catalogue = {
        data: [
          { id: 'test-1.0', providerID: 'openai', enabled: true, type: 'chat' },
          { id: 'claude-opus', providerID: 'anthropic', enabled: true, type: 'chat' },
          { id: 'gemini-pro', providerID: 'google-ai-plan', enabled: true, type: 'chat' },
        ],
      };
      const f = fixture(rows, catalogue);
      const live = (await liveHostOptions(multiSkillsEnv, f.discover))!;
      expect(live.seats?.[3]?.timeoutMs).toBe(90_000);
      expect(live.seats?.[4]?.timeoutMs).toBe(90_000);
      expect(live.seats?.[5]?.timeoutMs).toBe(90_000);

      // Verify custom factory also receives the exact same shared library path / singleton across seats.
      const seenLibraries = new Set<unknown>();
      const factory = vi.fn(async opts => {
        seenLibraries.add(opts.skillLibraryPath);
        return { commandSeat: opts.player, createStrategy: () => ({ decide: () => [] }) };
      });
      await liveHostOptions(multiSkillsEnv, fixture(rows, catalogue).discover, { skillStrategyFactory: factory });
      expect(factory).toHaveBeenCalledTimes(3);
      expect(seenLibraries.size).toBe(1);

      // Verify built-in seats 3, 4, 5 hold the exact same SkillLibrary reference in memory.
      const s3 = live.seats![3]!.createStrategy() as unknown as { library: unknown; stop(): Promise<void> };
      const s4 = live.seats![4]!.createStrategy() as unknown as { library: unknown; stop(): Promise<void> };
      const s5 = live.seats![5]!.createStrategy() as unknown as { library: unknown; stop(): Promise<void> };
      expect(s3.library).toBe(s4.library);
      expect(s4.library).toBe(s5.library);
      await Promise.all([s3.stop(), s4.stop(), s5.stop()]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
