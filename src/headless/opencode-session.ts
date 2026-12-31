import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { OpenCodeClient as Service, SessionMessageInfo } from '@opencode/client';
import { callTransport, OpenCodeError, type OpenCodeModelRef, type OpenCodeTransport } from './opencode-client';

const deny = { action: '*', resource: '*', effect: 'deny' } as const;
const system = 'You are a text-only strategy engine. Return only the requested answer. Never take actions.';
// Leave the service's sign-in plugins running. Their tools are still denied.
const policies = ['tool.use', 'mcp.use', 'skill.use', 'websearch.use'].map(action =>
  ({ action, resource: '*', effect: 'deny' }));

function refuse(): never {
  throw new OpenCodeError('route-refused', 'Unverified session, capabilities or model');
}

function pinned(actual: OpenCodeModelRef | undefined, model: OpenCodeModelRef) {
  if (actual?.providerID !== model.providerID || actual.id !== model.id
    || (model.variant !== undefined && actual.variant !== model.variant)) refuse();
}

function denied(rule?: { action: string; resource: string; effect: string }) {
  return rule?.action === '*' && rule.resource === '*' && rule.effect === 'deny';
}

/** Retry the read-only capability snapshot as a unit, never session creation
 * or a prompt. A cold agent and a failed read share the same three attempts. */
async function verifyCapabilities(service: Service, directory: string, agent: string, signal: AbortSignal) {
  const location = { directory };
  const read = async (bounded: AbortSignal) => {
    const agents = await service.agent.list({ location }, { signal: bounded });
    if (agents.location.directory !== directory) refuse();
    const selected = agents.data.find(a => a.id === agent);
    if (!selected) return false;
    // Last match wins. The service appends narrower denies of its own.
    const wildcard = selected.permissions.map(denied).lastIndexOf(true);
    if (selected.mode !== 'primary' || selected.system !== system
      || wildcard < 0 || selected.permissions.slice(wildcard).some(rule => rule.effect !== 'deny')) refuse();
    // Check each result before the next read: an outage cannot mask a refusal.
    bounded.throwIfAborted();
    const mcp = await service.mcp.list({ location }, { signal: bounded });
    if (mcp.location.directory !== directory || mcp.data.length) refuse();
    bounded.throwIfAborted();
    const skills = await service.skill.list({ location }, { signal: bounded });
    if (skills.location.directory !== directory || skills.data.length) refuse();
    return true;
  };
  const warmup = [600, 1000];
  for (let attempt = 0; ; attempt++) {
    let wait = warmup[attempt];
    try {
      if (await callTransport(read, 800, signal)) return;
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof OpenCodeError && [
        'route-refused', 'unauthorized', 'provider-authentication', 'unsupported-model', 'invalid-request',
      ].includes(error.code)) refuse();
      wait = 400;
    }
    if (attempt === warmup.length) throw new OpenCodeError('verification-unavailable', 'Cannot verify session capabilities');
    await delay(wait, undefined, { signal });
  }
}

function reply(messages: SessionMessageInfo[], userID: string, agent: string, model: OpenCodeModelRef) {
  const [user, answer, idle] = messages;
  if (messages.length !== 3 || user?.type !== 'user' || user.id !== userID
    || user.files?.length || user.agents?.length || user.skills?.length
    || answer?.type !== 'assistant' || answer.agent !== agent || idle?.type !== 'idle'
    || answer.content.some(part => part.type !== 'text' && part.type !== 'reasoning')) refuse();
  pinned(answer.model, model);
  const error = answer.error ?? idle.error;
  if (error || idle.outcome === 'failed' || answer.finish === 'error') {
    const code = error?.status === 429 ? 'provider-rate-limit'
      : error?.status === 401 || error?.status === 403 ? 'provider-authentication'
      : error?.type === 'ProviderNotFoundError' ? 'provider-not-found'
      : error?.status === 404 || error?.type === 'ModelNotFoundError' ? 'model-not-found' : 'provider-error';
    throw new OpenCodeError(code, 'Session generation failed');
  }
  if (idle.outcome !== 'succeeded' || answer.finish !== 'stop') refuse();
  return { data: { text: answer.content.filter(part => part.type === 'text').map(part => part.text).join('') } };
}

/** One new location and one single-turn session. Never inherit repository
 * agents. Check the effective agent and catalogues, not just the file we
 * wrote: a cold service initially returns only its built-in agents. */
export function sessionGeneration(service: Service, verify: (directory: string, signal: AbortSignal) => Promise<void>):
  OpenCodeTransport['generateText'] {
  let unsafe = false;
  function cleanupFailed(): never {
    unsafe = true;
    throw new OpenCodeError('cleanup-failed', 'Could not retire live session');
  }
  return async ({ prompt, model }, signal) => {
    if (unsafe) refuse();
    const directory = await mkdtemp(join(tmpdir(), 'empires-seat-'));
    const location = { directory };
    const agent = `seat-${directory.slice(-6).toLowerCase()}`;
    const permissions = [deny];
    try {
      await writeFile(join(directory, 'opencode.json'), JSON.stringify({
        // A one-step cap adds an assistant prefill rejected by Claude and Gemini.
        // Instead, enforce the single turn on the stored transcript below.
        permissions, policies, default_agent: agent, agents: { [agent]: { mode: 'primary', permissions, system } },
        snapshots: false, share: 'disabled', warming: false, websearch: false, compaction: { auto: false },
      }), { mode: 0o600 });
      await verifyCapabilities(service, directory, agent, signal);
      await verify(directory, signal);
      signal.throwIfAborted();
      // Don't lose the session ID by racing creation against cancellation.
      const session = await service.session.create({ title: 'Live strategy review', location, agent, model, permissions });
      const ref = { sessionID: session.id };
      let active = false;
      let interruption: Promise<boolean> | undefined;
      const interrupt = () => {
        interruption ??= service.session.interrupt({ ...ref, resume: false })
          .then(result => result.interrupted, () => false);
      };
      try {
        pinned(session.model, model);
        if (session.location.directory !== directory || session.agent !== agent
          || session.permissions?.length !== 1 || !denied(session.permissions[0])) refuse();
        signal.throwIfAborted();
        active = true;
        // Interrupt even if the enqueue acknowledgement or wait is stuck.
        // Keep the original operations in the physical transport lifetime.
        signal.addEventListener('abort', interrupt, { once: true });
        const user = await service.session.prompt({ ...ref, text: prompt, files: [], agents: [], skills: [] });
        if (user.sessionID !== session.id || user.type !== 'user') refuse();
        signal.throwIfAborted();
        await service.experimental.session.wait(ref, { signal });
        signal.throwIfAborted();
        // Cursors also mark page boundaries on a complete result. Ask for one
        // more than the only valid sequence: user, assistant, idle.
        const messages = await service.message.list({ ...ref, order: 'asc', limit: 4 }, { signal });
        signal.throwIfAborted();
        const result = reply(messages.data, user.id, agent, model);
        active = false; // Unverified transcripts still require interruption.
        return result;
      } finally {
        signal.removeEventListener('abort', interrupt);
        // Cleanup deliberately outlives the caller's timeout. The transport
        // settlement passed to drain() includes interruption, idle and removal.
        try {
          try {
            if (active || interruption) {
              // An abort racing enqueue can find nothing to interrupt yet.
              if (!await interruption) await service.session.interrupt({ ...ref, resume: false });
              await service.experimental.session.wait(ref);
            }
          } finally { await service.session.remove(ref); }
        } catch { cleanupFailed(); }
      }
    } finally {
      try { await rm(directory, { recursive: true, force: true }); }
      catch { cleanupFailed(); }
    }
  };
}
