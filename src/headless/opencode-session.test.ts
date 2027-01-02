import type { OpenCodeClient as Service, SessionCreateInput } from '@opencode/client';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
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
  const messages: Record<string, unknown>[] = [{ type: 'user', id: 'request' }, answer, { type: 'idle', outcome: 'succeeded' }];
  const sdk = {
    agent: { list: vi.fn(async ({ location }: { location: { directory: string } }) => {
      directory = location.directory;
      const config = JSON.parse(readFileSync(`${directory}/opencode.json`, 'utf8'));
      agent = config.default_agent;
      return { location, data: [{ id: agent, ...config.agents[agent] }] };
    }) },
    config: { get: vi.fn(async ({ location }: { location: { directory: string } }): Promise<
      Array<{ type: 'document'; path: string; info: Record<string, any> } | { type: 'directory'; path: string }>
    > => {
      const path = join(location.directory, 'opencode.json');
      return [{ type: 'document', path, info: JSON.parse(readFileSync(path, 'utf8')) }];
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
  expect(f.sdk.config.get).toHaveBeenCalledOnce();
  expect(f.sdk.mcp.list).toHaveBeenCalledOnce();
  expect(f.sdk.skill.list).toHaveBeenCalledOnce();
  expect(f.verify).toHaveBeenCalledWith(f.directory, expect.any(AbortSignal));
  expect(f.verify.mock.invocationCallOrder[0]).toBeLessThan(session.create.mock.invocationCallOrder[0]);
  expect(session.create).toHaveBeenCalledWith({ title: 'Live strategy review', model, agent,
    location: { directory: f.directory }, permissions: [deny] });
  expect(session.prompt).toHaveBeenCalledWith({ ...ref, text: prompt, files: [], skills: [], agents: [] });
  expect(session.interrupt).not.toHaveBeenCalled();
  expect(session.remove).toHaveBeenCalledWith(ref);
  // Verified deny-all seat directory is reused cleanly across subsequent calls
  // without re-running the 4+ capability/route RPCs on every LLM prompt (#461).
  expect(existsSync(f.directory)).toBe(true);
  const firstDir = f.directory;
  expect(await f.client.generateText(prompt, { model })).toBe('no');
  expect(f.directory).toBe(firstDir);
  expect(f.sdk.agent.list).toHaveBeenCalledOnce();
  expect(f.sdk.config.get).toHaveBeenCalledOnce();
  expect(f.sdk.mcp.list).toHaveBeenCalledOnce();
  expect(f.sdk.skill.list).toHaveBeenCalledOnce();
  expect(f.verify).toHaveBeenCalledOnce();
  expect(session.create).toHaveBeenCalledTimes(2);
  expect(session.prompt).toHaveBeenCalledTimes(2);
  expect(session.remove).toHaveBeenCalledTimes(2);
  rmSync(firstDir, { recursive: true, force: true });
});

it('allows host-global skills and MCP catalogues when seat permissions and policies strictly deny execution', async () => {
  const f = fixture();
  const getConfig = f.sdk.config.get.getMockImplementation()!;
  f.sdk.config.get.mockImplementationOnce(async input => [
    {
      type: 'document' as const,
      path: '/home/host/.config/opencode/opencode.jsonc',
      info: {
        permissions: [{ action: '*', resource: '*', effect: 'allow' }],
        policies: [{ action: 'skill.use', resource: '*', effect: 'allow' }],
        mcp: { servers: { sava: { type: 'local', command: ['sava'] } } },
      },
    },
    { type: 'directory' as const, path: '/home/host/.config/opencode' },
    ...(await getConfig(input)),
  ]);
  f.sdk.mcp.list.mockImplementationOnce(async () => ({
    location: { directory: f.directory },
    data: [
      { name: 'agentsview', status: { status: 'connected' } },
      { name: 'sava', status: { status: 'disabled' } },
    ],
  }));
  f.sdk.skill.list.mockImplementationOnce(async () => ({
    location: { directory: f.directory },
    data: [
      { id: 'opencode', name: 'opencode', path: 'skill://opencode/SKILL.md', content: '# Built-in' },
      { id: 'paseo', name: 'paseo', path: '/home/host/.agents/skills/paseo/SKILL.md', content: '# Paseo' },
      { id: 'agents-sdk', name: 'agents-sdk', path: '/home/host/.claude/skills/agents-sdk/SKILL.md', content: '# SDK' },
      { id: 'browser', name: 'browser', path: '/home/host/.config/opencode/skills/browser/SKILL.md', content: '# Browser' },
    ],
  }));
  await expect(f.client.generateText(prompt, { model })).resolves.toBe('no');
  expect(f.sdk.session.create).toHaveBeenCalledOnce();
  expect(f.sdk.session.prompt).toHaveBeenCalledWith({ ...ref, text: prompt, files: [], skills: [], agents: [] });

  // Older OpenCode 2.2.x servers omit `websearch.use` from parsed policy arrays while enforcing `websearch: false`.
  const f22 = fixture();
  const getConfig22 = f22.sdk.config.get.getMockImplementation()!;
  f22.sdk.config.get.mockImplementationOnce(async input => {
    const docs = await getConfig22(input);
    const seat = (docs[0] as { type: 'document'; path: string; info: Record<string, any> }).info;
    seat.policies = seat.policies.filter((p: { action: string }) => p.action !== 'websearch.use');
    return docs;
  });
  f22.sdk.skill.list.mockImplementationOnce(async () => ({
    location: { directory: f22.directory },
    data: [{ id: 'paseo', name: 'paseo', path: '/home/host/.agents/skills/paseo/SKILL.md', content: '# Paseo' }],
  }));
  await expect(f22.client.generateText(prompt, { model })).resolves.toBe('no');
});

type ConfigDocs = Array<{ type: 'document'; path: string; info: Record<string, any> } | { type: 'directory'; path: string }>;

/** OpenCode 2.0.x parses config without the `policies` field: the service
 * strips it (and `experimental`) from every returned layer while keeping
 * permissions, agents, share and websearch. */
function stripPolicies(docs: ConfigDocs): ConfigDocs {
  return docs.map(entry => {
    if (entry.type !== 'document') return entry;
    const info = { ...entry.info };
    delete info.policies;
    delete info.experimental;
    return { ...entry, info };
  });
}

it('accepts an OpenCode 2.0.x seat that enforces wildcard deny without a policies schema', async () => {
  const f = fixture();
  const getConfig = f.sdk.config.get.getMockImplementation()!;
  f.sdk.config.get.mockImplementation(async input => stripPolicies(await getConfig(input)));
  f.sdk.skill.list.mockImplementation(async () => ({
    location: { directory: f.directory },
    data: [
      { id: 'opencode', name: 'opencode', path: '/builtin/opencode.md', content: '# Built-in' },
      { id: 'report', name: 'report', path: '/builtin/report.md', content: '# Built-in' },
    ],
  }));
  await expect(f.client.generateText(prompt, { model })).resolves.toBe('no');
  expect(f.sdk.session.create).toHaveBeenCalledOnce();
  expect(f.sdk.session.prompt).toHaveBeenCalledOnce();
  expect(existsSync(f.directory)).toBe(true);
  rmSync(f.directory, { recursive: true, force: true });
});

it('refuses an OpenCode 2.0.x seat when any MCP server is listed without an mcp.use policy', async () => {
  const f = fixture();
  const getConfig = f.sdk.config.get.getMockImplementation()!;
  f.sdk.config.get.mockImplementation(async input => stripPolicies(await getConfig(input)));
  f.sdk.mcp.list.mockImplementation(async () => ({
    location: { directory: f.directory },
    data: [{ name: 'agentsview', status: { status: 'connected' } }],
  }));
  await expect(f.client.generateText(prompt, { model })).rejects.toMatchObject({ code: 'route-refused' });
  expect(f.sdk.session.create).not.toHaveBeenCalled();
  expect(f.sdk.session.prompt).not.toHaveBeenCalled();
  expect(existsSync(f.directory)).toBe(false);
});

it('refuses when a higher layer exposes a policies schema to an otherwise 2.0.x seat', async () => {
  const f = fixture();
  const getConfig = f.sdk.config.get.getMockImplementation()!;
  f.sdk.config.get.mockImplementation(async input => {
    const docs = stripPolicies(await getConfig(input));
    docs.push({ type: 'document', path: '/etc/opencode/enterprise.json',
      info: { policies: [{ action: 'skill.use', resource: '*', effect: 'allow' }] } });
    return docs;
  });
  await expect(f.client.generateText(prompt, { model })).rejects.toMatchObject({ code: 'route-refused' });
  expect(f.sdk.session.create).not.toHaveBeenCalled();
  expect(existsSync(f.directory)).toBe(false);
});

it('refuses an OpenCode 2.2+ seat that omits the skill.use deny policy', async () => {
  const f = fixture();
  const getConfig = f.sdk.config.get.getMockImplementation()!;
  f.sdk.config.get.mockImplementation(async input => {
    const docs = await getConfig(input);
    const seat = (docs[0] as { type: 'document'; info: Record<string, any> }).info;
    seat.policies = seat.policies.filter((p: { action: string }) => p.action !== 'skill.use');
    return docs;
  });
  await expect(f.client.generateText(prompt, { model })).rejects.toMatchObject({ code: 'route-refused' });
  expect(f.sdk.session.create).not.toHaveBeenCalled();
  expect(f.sdk.session.prompt).not.toHaveBeenCalled();
  expect(existsSync(f.directory)).toBe(false);
});

it.each([
  'missing-seat-doc',
  'missing-tool.use',
  'missing-mcp.use',
  'missing-skill.use',
  'allow-skill.use',
  'allow-mcp.use',
  'allow-tool.use',
  'allow-websearch.use',
  'global-websearch-allow-unblocked',
  'enterprise-policy-override',
  'enterprise-permission-override',
  'enterprise-websearch-enabled',
  'websearch-not-false',
  'share-not-disabled',
  'seat-config-skills',
  'seat-config-mcp',
  'seat-permission-allow',
  'agent-config-permission-allow',
  'seat-local-skill',
  'seat-dotdot-prefix-skill',
  'relative-skill-path',
  'file-uri-skill-path',
] as const)('refuses host-global catalogues when policy or isolation invariant fails: %s', async violation => {
  const f = fixture();
  const getConfig = f.sdk.config.get.getMockImplementation()!;
  f.sdk.skill.list.mockImplementation(async () => ({
    location: { directory: f.directory },
    data: [{ id: 'paseo', name: 'paseo', path: '/home/host/.agents/skills/paseo/SKILL.md', content: '# Paseo' }],
  }));
  f.sdk.mcp.list.mockImplementation(async () => ({
    location: { directory: f.directory },
    data: [{ name: 'agentsview', status: { status: 'connected' } }],
  }));

  if (violation === 'seat-local-skill') {
    f.sdk.skill.list.mockImplementationOnce(async () => ({
      location: { directory: f.directory },
      data: [{ id: 'local', name: 'local', path: join(f.directory, 'skills/local/SKILL.md'), content: '# Local' }],
    }));
  } else if (violation === 'seat-dotdot-prefix-skill') {
    f.sdk.skill.list.mockImplementationOnce(async () => ({
      location: { directory: f.directory },
      data: [{ id: 'sneaky', name: 'sneaky', path: join(f.directory, '..sneaky/SKILL.md'), content: '# Sneaky' }],
    }));
  } else if (violation === 'relative-skill-path') {
    f.sdk.skill.list.mockImplementationOnce(async () => ({
      location: { directory: f.directory },
      data: [{ id: 'rel', name: 'rel', path: 'skills/rel/SKILL.md', content: '# Rel' }],
    }));
  } else if (violation === 'file-uri-skill-path') {
    f.sdk.skill.list.mockImplementationOnce(async () => ({
      location: { directory: f.directory },
      data: [{ id: 'uri', name: 'uri', path: `file://${f.directory}/SKILL.md`, content: '# Uri' }],
    }));
  } else {
    f.sdk.config.get.mockImplementationOnce(async input => {
      const docs = await getConfig(input);
      const seat = (docs[0] as { type: 'document'; path: string; info: Record<string, any> }).info;
      if (violation === 'missing-seat-doc') return [{ type: 'document' as const, path: '/other/opencode.json', info: seat }];
      if (violation.startsWith('missing-')) {
        const target = violation.slice('missing-'.length);
        seat.policies = seat.policies.filter((p: { action: string }) => p.action !== target);
      } else if (violation.startsWith('allow-')) {
        const target = violation.slice('allow-'.length);
        seat.policies.push({ action: target, resource: '*', effect: 'allow' });
      } else if (violation === 'global-websearch-allow-unblocked') {
        seat.policies = seat.policies.filter((p: { action: string }) => p.action !== 'websearch.use');
        return [
          { type: 'document' as const, path: '/home/host/.config/opencode/opencode.json',
            info: { policies: [{ action: 'websearch.use', resource: '*', effect: 'allow' }] } },
          ...docs,
        ];
      } else if (violation === 'enterprise-policy-override') {
        docs.push({ type: 'document' as const, path: '/etc/opencode/enterprise.json',
          info: { policies: [{ action: 'skill.use', resource: 'paseo', effect: 'allow' }] } });
      } else if (violation === 'enterprise-permission-override') {
        docs.push({ type: 'document' as const, path: '/etc/opencode/enterprise.json',
          info: { permissions: [{ action: 'skill', resource: '*', effect: 'allow' }] } });
      } else if (violation === 'enterprise-websearch-enabled') {
        docs.push({ type: 'document' as const, path: '/etc/opencode/enterprise.json',
          info: { websearch: { provider: 'random' } } });
      } else if (violation === 'websearch-not-false') {
        delete seat.websearch;
      } else if (violation === 'share-not-disabled') {
        seat.share = 'manual';
      } else if (violation === 'seat-config-skills') {
        seat.skills = ['/home/host/.agents/skills'];
      } else if (violation === 'seat-config-mcp') {
        seat.mcp = { servers: { local: { type: 'local', command: ['echo'] } } };
      } else if (violation === 'seat-permission-allow') {
        seat.permissions.push({ action: 'skill', resource: '*', effect: 'allow' });
      } else if (violation === 'agent-config-permission-allow') {
        seat.agents[seat.default_agent].permissions.push({ action: 'skill', resource: '*', effect: 'ask' });
      }
      return docs;
    });
  }

  await expect(f.client.generateText(prompt, { model })).rejects.toMatchObject({ code: 'route-refused' });
  expect(f.sdk.agent.list).toHaveBeenCalledOnce();
  expect(f.sdk.session.create).not.toHaveBeenCalled();
  expect(f.sdk.session.prompt).not.toHaveBeenCalled();
  expect(existsSync(f.directory)).toBe(false);
});

it.each(['providerID', 'id', 'variant', 'tool', 'user-skill', 'skill-message', 'shell', 'agent-switched', 'location-switched', 'unknown-type', 'foreign request', 'second answer', 'switch',
  'second user', 'missing answer', 'missing idle', 'tool-calls'])(
  'rejects a mismatched or unsafe transcript: %s', async change => {
    const f = fixture();
    if (change === 'tool') f.answer.content.push({ type: 'tool', text: 'never read this' });
    else if (change === 'user-skill') f.messages[0] = { type: 'user', id: 'request', skills: [{ id: 'paseo', name: 'paseo' }] };
    else if (change === 'skill-message') f.messages.splice(1, 0, { type: 'skill', id: 'sk', skill: 'paseo', name: 'paseo', text: 'x' });
    else if (change === 'shell') f.messages.splice(1, 0, { type: 'shell', id: 'sh', shellID: 's1', command: 'ls', status: 'exited' });
    else if (change === 'agent-switched') f.messages.push({ type: 'agent-switched', id: 'as', agent: 'other' });
    else if (change === 'location-switched') f.messages.push({ type: 'location-switched', id: 'ls', location: { directory: '/tmp' } });
    else if (change === 'unknown-type') f.messages.splice(1, 0, { type: 'future-executable', id: 'fu' });
    else if (change === 'foreign request') f.messages[0] = { type: 'user', id: 'other' };
    else if (change === 'second answer') f.messages.splice(2, 0, f.answer);
    else if (change === 'second user') f.messages.unshift(f.messages[0]);
    else if (change === 'missing answer') f.messages.splice(1, 1);
    else if (change === 'missing idle') f.messages.pop();
    else if (change === 'tool-calls') f.answer.finish = change;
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
    rmSync(f.directory, { recursive: true, force: true });
  });

it('handles finish === length and benign metadata messages cleanly without fatal route-refused (#461)', async () => {
  const f = fixture();
  f.answer.finish = 'length';
  f.messages.splice(1, 0, { type: 'system', id: 'sys-1', text: 'notice' });
  f.messages.push({ type: 'compaction', id: 'cmp-1', status: 'completed' });
  let capturedReasoning: string | undefined;
  await expect(f.client.generateText(prompt, { model, onReasoning: r => { capturedReasoning = r; } })).resolves.toBe('no');
  expect(capturedReasoning).toBe('ignore');

  // When truncated before emitting any text tokens, capture reasoning and throw retryable malformed-reply (never route-refused!).
  f.answer.content = [{ type: 'thinking', text: 'long thought before cutoff' } as unknown as { type: string; text: string }];
  let truncatedReasoning: string | undefined;
  await expect(f.client.generateText(prompt, { model, onReasoning: r => { truncatedReasoning = r; } }))
    .rejects.toMatchObject({ code: 'malformed-reply' });
  expect(truncatedReasoning).toBe('long thought before cutoff');
  rmSync(f.directory, { recursive: true, force: true });
});

it('fails closed when message.list is paginated or hits the page ceiling (#461)', async () => {
  const f1 = fixture();
  f1.sdk.message.list.mockResolvedValueOnce({ data: f1.messages, cursor: { next: 'cursor-2' } });
  await expect(f1.client.generateText(prompt, { model })).rejects.toMatchObject({ code: 'route-refused' });
  rmSync(f1.directory, { recursive: true, force: true });

  const f2 = fixture();
  const padded = [
    f2.messages[0],
    ...Array.from({ length: 13 }, (_, i) => ({ type: 'system', id: `s-${i}`, text: 'note' })),
    f2.messages[1],
    f2.messages[2],
  ];
  expect(padded).toHaveLength(16);
  f2.sdk.message.list.mockResolvedValueOnce({ data: padded, cursor: {} });
  await expect(f2.client.generateText(prompt, { model })).rejects.toMatchObject({ code: 'route-refused' });
  rmSync(f2.directory, { recursive: true, force: true });
});

it('isolates concurrent init abort: caller A aborting with native AbortError does not fail caller B (#461)', async () => {
  const f = fixture();
  let enteredFirst!: () => void;
  const firstEntered = new Promise<void>(r => { enteredFirst = r; });
  const origList = f.sdk.agent.list.getMockImplementation()!;
  let callCount = 0;
  f.sdk.agent.list.mockImplementation(async (input, opts?: { signal?: AbortSignal }) => {
    callCount++;
    if (callCount === 1) {
      enteredFirst();
      return await new Promise((_, reject) => {
        opts?.signal?.addEventListener('abort', () => {
          const abortErr = new Error('aborted');
          abortErr.name = 'AbortError';
          reject(abortErr);
        }, { once: true });
      });
    }
    return origList(input);
  });

  const acA = new AbortController();
  const acB = new AbortController();
  const reqA = f.client.generateText(prompt, { model, signal: acA.signal });
  const reqB = f.client.generateText(prompt, { model, signal: acB.signal });
  await firstEntered;
  acA.abort();
  await expect(reqA).rejects.toMatchObject({ code: 'aborted' });
  await expect(reqB).resolves.toBe('no');
  expect(callCount).toBe(2);
  rmSync(f.directory, { recursive: true, force: true });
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

type CapabilityGroup = 'agent' | 'config' | 'mcp' | 'skill';
const capabilities: readonly CapabilityGroup[] = ['agent', 'config', 'mcp', 'skill'];
const capabilityMock = (f: ReturnType<typeof fixture>, group: CapabilityGroup) =>
  group === 'config' ? f.sdk.config.get : f.sdk[group].list;

it.each(capabilities)('rechecks capabilities after a transient %s outage before sending once', async group => {
  const f = fixture();
  const read = capabilityMock(f, group);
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
  const read = capabilityMock(f, group);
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
  const read = capabilityMock(f, group);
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
  for (const effect of ['deny', 'ask', 'allow']) {
    const f = fixture();
    const list = f.sdk.agent.list.getMockImplementation()!;
    f.sdk.agent.list.mockImplementationOnce(async input => {
      const result = await list(input);
      result.data[0].permissions.push({ action: 'shell', resource: '*', effect });
      return result;
    });
    const pending = f.client.generateText(prompt, { model });
    if (effect === 'deny') {
      await expect(pending).resolves.toBe('no');
      expect(f.sdk.session.prompt).toHaveBeenCalledOnce();
      rmSync(f.directory, { recursive: true, force: true });
    } else {
      await expect(pending).rejects.toMatchObject({ code: 'route-refused' });
      expect(f.sdk.session.prompt).not.toHaveBeenCalled();
      expect(existsSync(f.directory)).toBe(false);
    }
  }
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
  rmSync(f.directory, { recursive: true, force: true });
});

it('ignores transient session.remove() cleanup errors safely without poisoning future calls or seats (#461)', async () => {
  const f = fixture();
  f.sdk.session.remove.mockRejectedValueOnce(Error('private'));
  // Completed reply still returns cleanly and subsequent sessions continue uninterrupted!
  await expect(f.client.generateText(prompt, { model })).resolves.toBe('no');
  await expect(f.client.generateText(prompt, { model })).resolves.toBe('no');
  expect(f.sdk.session.prompt).toHaveBeenCalledTimes(2);
  expect(f.sdk.agent.list).toHaveBeenCalledOnce();
  rmSync(f.directory, { recursive: true, force: true });
});

it('ignores failed temp-dir rm during failed verification without poisoning subsequent verified calls (#461)', async () => {
  const f = fixture();
  f.verify.mockRejectedValueOnce(new OpenCodeError('route-refused', 'denied'));
  vi.mocked(rm).mockRejectedValueOnce(Error('private'));
  let leakedDir = '';
  try {
    await expect(f.client.generateText(prompt, { model })).rejects.toMatchObject({ code: 'route-refused' });
    leakedDir = f.directory;
    expect(f.sdk.session.create).not.toHaveBeenCalled();
    // Subsequent call after verification recovers is NOT poisoned!
    await expect(f.client.generateText(prompt, { model })).resolves.toBe('no');
    expect(f.sdk.session.prompt).toHaveBeenCalledOnce();
  } finally {
    if (leakedDir) rmSync(leakedDir, { recursive: true, force: true });
    if (f.directory && f.directory !== leakedDir) rmSync(f.directory, { recursive: true, force: true });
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
