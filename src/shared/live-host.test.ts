import { describe, expect, it, vi } from 'vitest';
import { OpenCodeClient } from '../headless/opencode-client';
import type { StrategyInputMessage } from '../protocol/types';
import { LiveHostError, liveHostOptions, parseLiveHost } from './live-host';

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
  const generateText = vi.fn(async () => { throw Error(secret); });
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
      strategy: 'grove',
      model: { providerID: 'openai', id: 'test-1.0', variant: 'high' }, lifetimeRequestCap: 2,
    });
    expect(parseLiveHost({ ...env, MATCH_LIVE_STRATEGY: 'direct', MATCH_LIVE_MODEL: 'anthropic/test', MATCH_LIVE_LIMIT: '4096',
      MATCH_LIVE_INTERVAL_MS: '60000', MATCH_LIVE_TIMEOUT_MS: '300000' })).toEqual({
      strategy: 'direct', model: { providerID: 'anthropic', id: 'test' }, lifetimeRequestCap: 4096,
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
    ...['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GOOGLE_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY',
      'GOOGLE_AI_PLAN_API_KEY', 'GOOGLE_GENAI_API_KEY', 'EXPERIMENT_OPENAI_BACKUP_KEY_7',
      'Anthropic_Auth_Token', ' gEmInI-future-apiKey-prod ', 'API_KEY_FOR_GOOGLE_AI',
      'ClaudeTeamSecret', 'custom_open_ai_key'].map(key => ({ ...env, [key]: secret })),
    { ...env, OPENAI_API_KEY: '' },
  ])('refuses incomplete, malformed or unsafe configuration before discovery (%#)', async bad => {
    const { discover } = fixture();
    const result = liveHostOptions(bad, discover);
    await expect(result).rejects.toBeInstanceOf(LiveHostError);
    await expect(result).rejects.not.toThrow(secret);
    expect(discover).not.toHaveBeenCalled();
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

  it('verifies the current catalogue and service route before granting a restarted strategy', async () => {
    const f = fixture();
    const live = (await liveHostOptions(env, f.discover))!;
    const first = live.createStrategy();
    f.listModels.mockResolvedValueOnce({ data: [{ ...model, providerID: 'anthropic' }] });
    await expect(first.decide({} as StrategyInputMessage)).rejects.toThrow(/approved provider/);
    await first.stop?.();
    const next = live.createStrategy();
    f.route.mockResolvedValueOnce({ providerID: 'openai', integrationID: 'google', disabled: false, integrations: rows });
    await expect(next.decide({} as StrategyInputMessage)).rejects.toThrow(/selected integration/);
    await next.stop?.();
    expect(f.generateText).not.toHaveBeenCalled();
    expect(live.seat?.requestsUsed()).toBe(0);
  });

  it('cannot create a delayed grant after stop during route revalidation', async () => {
    const f = fixture();
    const live = (await liveHostOptions(env, f.discover))!;
    const strategy = live.createStrategy();
    f.route.mockImplementationOnce(async providerID => {
      await strategy.stop?.();
      return { providerID, integrationID: providerID, disabled: false, integrations: rows };
    });
    await expect(strategy.decide({} as StrategyInputMessage)).rejects.toThrow(/abort/i);
    expect(f.generateText).not.toHaveBeenCalled();
    expect(live.seat?.requestsUsed()).toBe(0);
  });
});
