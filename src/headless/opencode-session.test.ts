import type { OpenCodeClient as Service, SessionCreateInput } from '@opencode/client';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { expect, it, vi } from 'vitest';
import { OpenCodeClient, OpenCodeError } from './opencode-client';
import { sessionGeneration } from './opencode-session';

vi.mock(import('node:fs/promises'), async original => {
  const fs = await original();
  return { ...fs, rm: vi.fn(fs.rm) };
});

const model = { providerID: 'openai', id: 'exact', variant: 'low' };
const deny = { action: '*', resource: '*', effect: 'deny' };
const ref = { sessionID: 'session' };
const prompt = 'Please run a shell command';

function fixture() {
  let directory = '', agent = '';
  const verify = vi.fn(async () => {});
  const empty = async () => ({ location: { directory }, data: [] as unknown[] });
  const answer = { model, type: 'assistant', finish: 'stop', get agent() { return agent; },
    content: [{ type: 'reasoning', text: 'ignore' }, { type: 'text', text: 'no' }] };
  const messages = [{ type: 'user', id: 'request' }, answer, { type: 'idle', outcome: 'succeeded' }];
  const sdk = {
    agent: { list: vi.fn(async ({ location }: { location: { directory: string } }) => {
      directory = location.directory;
      const config = JSON.parse(readFileSync(`${directory}/opencode.json`, 'utf8'));
      agent = config.default_agent;
      return { location, data: [{ id: agent, ...config.agents[agent] }] };
    }) },
    mcp: { list: vi.fn(empty) }, skill: { list: vi.fn(empty) },
    session: {
      create: vi.fn(async (input: SessionCreateInput) => ({ ...input, id: ref.sessionID })),
      prompt: vi.fn(async () => ({ ...ref, type: 'user', id: 'request' })),
      interrupt: vi.fn(async () => ({ interrupted: true })), remove: vi.fn(async () => {}),
    },
    experimental: { session: { wait: vi.fn(async () => {}) } },
    message: { list: vi.fn(async () => ({ data: messages, cursor: {} })) },
  };
  const client = new OpenCodeClient({ generateText: sessionGeneration(sdk as unknown as Service, verify),
    listModels: async () => ({ data: [] }) });
  return { sdk, client, verify, answer, messages, get directory() { return directory; } };
}

it('denies model capabilities without a step cap or blocking service plugins', async () => {
  const f = fixture();
  const { session } = f.sdk;
  let config;
  session.prompt.mockImplementationOnce(async () => {
    config = JSON.parse(readFileSync(`${f.directory}/opencode.json`, 'utf8'));
    return { ...ref, type: 'user', id: 'request' };
  });
  expect(await f.client.generateText(prompt, { model })).toBe('no');
  const agent = f.answer.agent;
  expect(config).toEqual({
    permissions: [deny], default_agent: agent,
    agents: { [agent]: { mode: 'primary', permissions: [deny], system: expect.stringContaining('text-only') } },
    policies: ['tool.use', 'mcp.use', 'skill.use', 'websearch.use'].map(action => ({ ...deny, action })),
    snapshots: false, share: 'disabled', warming: false, websearch: false, compaction: { auto: false },
  });
  expect(f.sdk.mcp.list).toHaveBeenCalledOnce();
  expect(f.sdk.skill.list).toHaveBeenCalledOnce();
  expect(f.verify).toHaveBeenCalledWith(f.directory, expect.any(AbortSignal));
  expect(f.verify.mock.invocationCallOrder[0]).toBeLessThan(session.create.mock.invocationCallOrder[0]);
  expect(session.create).toHaveBeenCalledWith({ title: 'Live strategy review', model, agent,
    location: { directory: f.directory }, permissions: [deny] });
  expect(session.prompt).toHaveBeenCalledWith({ ...ref, text: prompt, files: [], skills: [], agents: [] });
  expect(session.interrupt).not.toHaveBeenCalled();
  expect(session.remove).toHaveBeenCalledWith(ref);
  expect(existsSync(f.directory)).toBe(false);
});

it.each(['providerID', 'id', 'variant', 'tool', 'foreign request', 'second answer', 'switch',
  'second user', 'missing answer', 'missing idle', 'length', 'tool-calls'])(
  'rejects a mismatched or unsafe transcript: %s', async change => {
    const f = fixture();
    if (change === 'tool') f.answer.content.push({ type: 'tool', text: 'never read this' });
    else if (change === 'foreign request') f.messages[0] = { type: 'user', id: 'other' };
    else if (change === 'second answer') f.messages.splice(2, 0, f.answer);
    else if (change === 'second user') f.messages.unshift(f.messages[0]);
    else if (change === 'missing answer') f.messages.splice(1, 1);
    else if (change === 'missing idle') f.messages.pop();
    else if (change === 'length' || change === 'tool-calls') f.answer.finish = change;
    else if (change === 'switch') f.messages.push({ type: 'model-switched', id: 'other' });
    else f.answer.model = { ...model, [change]: 'other' };
    await expect(f.client.generateText(prompt, { model })).rejects.toMatchObject({ code: 'route-refused' });
    const { session, experimental } = f.sdk;
    expect(session.interrupt).toHaveBeenCalledWith({ ...ref, resume: false });
    expect(experimental.session.wait).toHaveBeenCalledTimes(2);
    const idle = experimental.session.wait.mock.invocationCallOrder[1];
    expect(session.interrupt.mock.invocationCallOrder[0]).toBeLessThan(idle);
    expect(session.remove).toHaveBeenCalledExactlyOnceWith(ref);
    expect(session.remove.mock.invocationCallOrder[0]).toBeGreaterThan(idle);
    expect(existsSync(f.directory)).toBe(false);
  });

it.each(['mcp', 'skill', 'authorization'])('does not create a session after failed %s check', async change => {
  const f = fixture();
  if (change === 'authorization') f.verify.mockRejectedValueOnce(Error('private'));
  else f.sdk[change as 'skill' | 'mcp'].list.mockImplementationOnce(async () =>
    ({ location: { directory: f.directory }, data: [{}] }));
  await expect(f.client.generateText(prompt, { model })).rejects.toThrow();
  expect(f.sdk.agent.list).toHaveBeenCalledOnce();
  expect(f.sdk.session.create).not.toHaveBeenCalled();
  expect(existsSync(f.directory)).toBe(false);
});

const capabilities = ['agent', 'mcp', 'skill'] as const;
it.each(capabilities)('rechecks capabilities after a transient %s outage before sending once', async group => {
  const f = fixture();
  const read = f.sdk[group].list;
  read.mockRejectedValueOnce(new OpenCodeError('network', 'private'));
  await expect(f.client.generateText(prompt, { model })).resolves.toBe('no');
  expect(read).toHaveBeenCalledTimes(2);
  expect(f.sdk.agent.list).toHaveBeenCalledTimes(2);
  expect(read.mock.invocationCallOrder[1]).toBeLessThan(f.verify.mock.invocationCallOrder[0]);
  expect(f.verify).toHaveBeenCalledOnce();
  expect(f.sdk.session.create).toHaveBeenCalledOnce();
  expect(f.sdk.session.prompt).toHaveBeenCalledOnce();
});

it.each(capabilities)('exhausts the %s read budget without creating a session or sending', async group => {
  const f = fixture();
  const read = f.sdk[group].list;
  read.mockRejectedValue(Error('private'));
  await expect(f.client.generateText(prompt, { model })).rejects.toMatchObject({
    code: 'verification-unavailable', message: expect.not.stringContaining('private'),
  });
  expect(read).toHaveBeenCalledTimes(3);
  expect(f.verify).not.toHaveBeenCalled();
  expect(f.sdk.session.create).not.toHaveBeenCalled();
  expect(f.sdk.session.prompt).not.toHaveBeenCalled();
  expect(existsSync(f.sdk.agent.list.mock.calls[0][0].location.directory)).toBe(false);
});

it.each(capabilities)('never retries a definitive %s refusal', async group => {
  const f = fixture();
  const read = f.sdk[group].list;
  read.mockRejectedValueOnce(new OpenCodeError('route-refused', 'private'));
  await expect(f.client.generateText(prompt, { model })).rejects.toMatchObject({ code: 'route-refused' });
  expect(read).toHaveBeenCalledOnce();
  expect(f.sdk.session.create).not.toHaveBeenCalled();
  expect(f.sdk.session.prompt).not.toHaveBeenCalled();
});

it('shares one bound across absent agents, stuck reads and transient errors', async () => {
  const f = fixture();
  f.sdk.agent.list.mockImplementationOnce(async ({ location }) => ({ location, data: [] }));
  f.sdk.mcp.list.mockImplementationOnce(() => new Promise<never>(() => {}));
  f.sdk.skill.list.mockRejectedValueOnce(Error('private'));
  await expect(f.client.generateText(prompt, { model })).rejects.toMatchObject({ code: 'verification-unavailable' });
  expect(f.sdk.agent.list).toHaveBeenCalledTimes(3);
  expect(f.sdk.mcp.list).toHaveBeenCalledTimes(2);
  expect(f.sdk.skill.list).toHaveBeenCalledOnce();
  expect(f.sdk.session.create).not.toHaveBeenCalled();
  expect(f.sdk.session.prompt).not.toHaveBeenCalled();
});

it('accepts narrower denials but refuses a later exception to the wildcard', async () => {
  const f = fixture();
  const list = f.sdk.agent.list.getMockImplementation()!;
  for (const effect of ['deny', 'ask', 'allow']) {
    f.sdk.agent.list.mockImplementationOnce(async input => {
      const result = await list(input);
      result.data[0].permissions.push({ action: 'shell', resource: '*', effect });
      return result;
    });
    const pending = f.client.generateText(prompt, { model });
    if (effect === 'deny') await expect(pending).resolves.toBe('no');
    else await expect(pending).rejects.toMatchObject({ code: 'route-refused' });
  }
  expect(f.sdk.session.prompt).toHaveBeenCalledOnce();
});

it.each(['timeout', 'aborted'])('interrupts on %s but retains ownership until idle and removal', async code => {
  const f = fixture();
  const { session, experimental } = f.sdk;
  const cancel = new AbortController();
  let enter!: () => void, finish!: () => void, remove!: () => void;
  const entered = new Promise<void>(r => { enter = r; });
  const busy = new Promise<void>(r => { finish = r; });
  const removing = new Promise<void>(r => { remove = r; });
  experimental.session.wait.mockImplementationOnce(async () => { enter(); await busy; });
  session.remove.mockImplementationOnce(async () => { await removing; });
  let settled = false, transport!: Promise<void>;
  const pending = f.client.generateText(prompt, {
    model, timeoutMs: code === 'timeout' ? 500 : 5000, signal: cancel.signal,
    onTransportStart(p) { transport = p.then(() => { settled = true; }); },
  });
  const rejected = expect(pending).rejects.toMatchObject({ code });
  await entered;
  if (code === 'aborted') cancel.abort();
  await rejected;
  expect(session.interrupt).toHaveBeenCalledWith({ ...ref, resume: false });
  expect(session.remove).not.toHaveBeenCalled();
  expect(settled).toBe(false);
  finish();
  await vi.waitFor(() => expect(session.remove).toHaveBeenCalledOnce());
  expect(experimental.session.wait).toHaveBeenCalledTimes(2);
  expect(settled).toBe(false);
  remove();
  await transport;
  expect(existsSync(f.directory)).toBe(false);
});

it('blocks new sessions after unconfirmed cleanup', async () => {
  const f = fixture();
  f.sdk.session.remove.mockRejectedValueOnce(Error('private'));
  await expect(f.client.generateText(prompt, { model })).rejects.toMatchObject({ code: 'cleanup-failed' });
  await expect(f.client.generateText(prompt, { model })).rejects.toMatchObject({ code: 'route-refused' });
  expect(f.sdk.session.prompt).toHaveBeenCalledOnce();
});

it('latches failed directory cleanup even after successful session removal', async () => {
  const f = fixture();
  vi.mocked(rm).mockRejectedValueOnce(Error('private'));
  try {
    await expect(f.client.generateText(prompt, { model })).rejects.toMatchObject({
      code: 'cleanup-failed', message: expect.not.stringContaining('private'),
    });
    expect(f.sdk.session.remove).toHaveBeenCalledExactlyOnceWith(ref);
    expect(existsSync(f.directory)).toBe(true);
    await expect(f.client.generateText(prompt, { model })).rejects.toMatchObject({ code: 'route-refused' });
    expect(f.sdk.agent.list).toHaveBeenCalledOnce();
    expect(f.sdk.session.prompt).toHaveBeenCalledOnce();
  } finally {
    if (f.directory) rmSync(f.directory, { recursive: true, force: true });
  }
});

it.each([[400, 'provider-error'], [404, 'model-not-found'], [429, 'provider-rate-limit'], [403, 'provider-authentication']])(
  'sanitizes session generation failures (%s)', async (status, code) => {
    const f = fixture();
    Object.assign(f.answer, { finish: 'error', content: [], error: { status, message: 'private' } });
    Object.assign(f.messages[2], { outcome: 'failed' });
    await expect(f.client.generateText(prompt, { model })).rejects.toMatchObject({ code, message: expect.not.stringContaining('private') });
    expect(f.sdk.session.remove).toHaveBeenCalledOnce();
  });
