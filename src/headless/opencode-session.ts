import { existsSync, rmSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { ConfigEntry, OpenCodeClient as Service, SessionMessageInfo } from '@opencode/client';
import { callTransport, OpenCodeError, type OpenCodeModelRef, type OpenCodeTransport } from './opencode-client';

const liveSeatDirs = new Set<string>();
let exitCleanupRegistered = false;

function registerTempDirForExitCleanup(directory: string): void {
  liveSeatDirs.add(directory);
  if (exitCleanupRegistered) return;
  exitCleanupRegistered = true;
  process.once('exit', () => {
    for (const dir of liveSeatDirs) {
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort exit cleanup */ }
    }
    liveSeatDirs.clear();
  });
}

const deny = { action: '*', resource: '*', effect: 'deny' } as const;
const system = 'You are a text-only strategy engine. Return only the requested answer. Never take actions.';
// Leave the service's sign-in plugins running. Their tools are still denied.
const policyActions = ['tool.use', 'mcp.use', 'skill.use', 'websearch.use'] as const;
const requiredPolicyActions = ['tool.use', 'mcp.use', 'skill.use'] as const;
const policies = policyActions.map(action => ({ action, resource: '*', effect: 'deny' }));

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

function strictWildcardDeny(rules: ReadonlyArray<{ action: string; resource: string; effect: string }> | undefined): boolean {
  if (!Array.isArray(rules)) return false;
  // Last match wins. The service appends narrower denies of its own.
  const wildcard = rules.map(denied).lastIndexOf(true);
  return wildcard >= 0 && !rules.slice(wildcard).some(rule => rule?.effect !== 'deny');
}

function isExternalSkillPath(skillPath: string, directory: string): boolean {
  if (/^skill:\/\/[^/\s]+\/.+/.test(skillPath)) return true;
  if (!isAbsolute(skillPath)) return false;
  const rel = relative(resolve(directory), resolve(skillPath));
  return rel !== '' && (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel));
}

function verifyEffectiveConfig(configs: ReadonlyArray<ConfigEntry>, directory: string, agent: string): boolean {
  if (!Array.isArray(configs)) refuse();
  const seatPath = resolve(directory, 'opencode.json');
  const seatIndex = configs.findIndex(entry => entry?.type === 'document' && Boolean(entry.path) && resolve(entry.path!) === seatPath);
  if (seatIndex < 0) refuse();
  const seatEntry = configs[seatIndex];
  if (seatEntry?.type !== 'document') refuse();
  const seat = seatEntry.info;
  if (!seat || seat.default_agent !== agent || seat.share !== 'disabled' || seat.websearch !== false
    || seat.skills?.length || Object.keys(seat.mcp?.servers ?? {}).length
    || !strictWildcardDeny(seat.permissions)
    || !strictWildcardDeny(seat.agents?.[agent]?.permissions)) refuse();

  for (const higher of configs.slice(seatIndex + 1)) {
    if (higher?.type !== 'document') continue;
    const info = higher.info;
    if (!info) refuse();
    if ((info.websearch !== undefined && info.websearch !== false)
      || (info.share !== undefined && info.share !== 'disabled')
      || (info.default_agent !== undefined && info.default_agent !== agent)
      || info.skills?.length || Object.keys(info.mcp?.servers ?? {}).length
      || info.permissions?.some((rule: { effect?: string }) => rule?.effect !== 'deny')
      || info.agents?.[agent]?.permissions?.some((rule: { effect?: string }) => rule?.effect !== 'deny')) refuse();
  }

  type PolicyLike = { action?: string; resource?: string; effect?: string };
  const rulesOf = (entry: ConfigEntry): PolicyLike[] => entry?.type === 'document'
    ? [...(entry.info?.policies ?? []), ...(entry.info?.experimental?.policies ?? [])] : [];
  if (configs.slice(seatIndex).flatMap(rulesOf).some(rule => rule?.effect !== 'deny')) refuse();

  const allPolicies = configs.flatMap(rulesOf);
  const policyDenied = (action: string) => {
    const last = allPolicies.map(rule => rule?.action === action && rule.resource === '*' && rule.effect === 'deny').lastIndexOf(true);
    return last >= 0 && !allPolicies.slice(last).some(rule =>
      (rule?.action === action || rule?.action === '*') && rule?.effect !== 'deny');
  };
  // OpenCode 2.0.x parses config without the `policies` field at all: the
  // service strips it (and `experimental`) from every returned layer, so an
  // empty policy list alone cannot distinguish an absent schema from a
  // censored one. There, the wildcard-deny permissions on the seat, the agent
  // and the effective agent above, plus `websearch: false`, `share:
  // 'disabled'` and the seat-local skill/MCP checks, carry the invariant; any
  // visible policy layer re-enables the strict schema. Fail closed: when the
  // caller reports catalogues, zero listed MCP servers are additionally
  // required because `mcp.use` cannot be re-asserted.
  const policiesEnforced = allPolicies.length > 0
    || seat.policies !== undefined || seat.experimental?.policies !== undefined;
  if (policiesEnforced) {
    for (const action of requiredPolicyActions) {
      if (!policyDenied(action)) refuse();
    }
    // OpenCode >=2.5 includes websearch.use in policies; 2.2.x enforces websearch: false above.
    if (allPolicies.some(rule => rule?.action === 'websearch.use') && !policyDenied('websearch.use')) refuse();
  }
  return policiesEnforced;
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
    if (selected.mode !== 'primary' || selected.system !== system || !strictWildcardDeny(selected.permissions)) refuse();
    // Check each result before the next read: an outage cannot mask a refusal.
    bounded.throwIfAborted();
    const configs = await service.config.get({ location }, { signal: bounded });
    const policiesEnforced = verifyEffectiveConfig(configs, directory, agent);
    bounded.throwIfAborted();
    // Host-global MCP/skill catalogues may remain visible on hosts with user
    // skills (~/.agents/skills, ~/.claude/skills, ~/.config/opencode/skills)
    // or global MCP configs, provided effective agent permissions and location
    // policies strictly deny *, tool.use, mcp.use, skill.use and websearch,
    // and zero seat-local skills or MCP servers exist in `directory`. When the
    // service cannot parse policies (OpenCode 2.0.x), the wildcard-deny
    // permissions carry that invariant instead and skills stay permitted, but
    // no MCP server may be listed at all: `mcp.use` cannot be re-asserted
    // against one, so fail closed on any catalogue entry.
    const mcp = await service.mcp.list({ location }, { signal: bounded });
    if (mcp.location.directory !== directory || !Array.isArray(mcp.data)
      || mcp.data.some(server => !server || typeof server.name !== 'string' || !server.name
        || typeof server.status?.status !== 'string')) refuse();
    if (!policiesEnforced && mcp.data.length) refuse();
    bounded.throwIfAborted();
    const skills = await service.skill.list({ location }, { signal: bounded });
    if (skills.location.directory !== directory || !Array.isArray(skills.data)
      || skills.data.some(skill => !skill || typeof skill.id !== 'string' || !skill.id
        || typeof skill.path !== 'string' || !isExternalSkillPath(skill.path, directory))) refuse();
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

const ALLOWED_METADATA_TRANSCRIPT_TYPES = new Set([
  'system',
  'synthetic',
  'compaction',
  'usage',
]);

const MESSAGE_LIST_LIMIT = 16;

type AssistantContentPartLike = {
  type?: unknown;
  text?: unknown;
  thinking?: unknown;
};

function reply(messages: SessionMessageInfo[], userID: string, agent: string, model: OpenCodeModelRef) {
  if (!Array.isArray(messages)) refuse();
  let user: Extract<SessionMessageInfo, { type: 'user' }> | undefined;
  let answer: Extract<SessionMessageInfo, { type: 'assistant' }> | undefined;
  let idle: Extract<SessionMessageInfo, { type: 'idle' }> | undefined;

  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') refuse();
    const type = (msg as { type?: unknown }).type;
    if (typeof type !== 'string') refuse();
    if (type === 'user') {
      if (user) refuse();
      user = msg as Extract<SessionMessageInfo, { type: 'user' }>;
    } else if (type === 'assistant') {
      if (answer) refuse();
      answer = msg as Extract<SessionMessageInfo, { type: 'assistant' }>;
    } else if (type === 'idle') {
      if (idle) refuse();
      idle = msg as Extract<SessionMessageInfo, { type: 'idle' }>;
    } else if (!ALLOWED_METADATA_TRANSCRIPT_TYPES.has(type)) {
      // Fail closed on any unexpected/unknown/executable transcript message type.
      refuse();
    }
  }

  if (!user || !answer || !idle
    || user.id !== userID
    || user.files?.length || user.agents?.length || user.skills?.length
    || answer.agent !== agent
    || !Array.isArray(answer.content)) refuse();

  const parts = answer.content as ReadonlyArray<AssistantContentPartLike>;
  if (parts.some(part => !part || (part.type !== 'text' && part.type !== 'reasoning' && part.type !== 'thinking'))) {
    refuse();
  }
  pinned(answer.model, model);

  const error = answer.error ?? idle.error;
  if (error || idle.outcome === 'failed' || answer.finish === 'error') {
    const code = error?.status === 429 ? 'provider-rate-limit'
      : error?.status === 401 || error?.status === 403 ? 'provider-authentication'
      : error?.type === 'ProviderNotFoundError' ? 'provider-not-found'
      : error?.status === 404 || error?.type === 'ModelNotFoundError' ? 'model-not-found' : 'provider-error';
    throw new OpenCodeError(code, 'Session generation failed');
  }

  if (answer.finish === 'tool-calls' || idle.outcome !== 'succeeded') refuse();

  const text = parts
    .filter(part => part.type === 'text' && typeof part.text === 'string')
    .map(part => part.text as string)
    .join('');
  const reasoning = parts
    .filter(part => part.type === 'reasoning' || part.type === 'thinking')
    .map(part => (typeof part.text === 'string' ? part.text : (typeof part.thinking === 'string' ? part.thinking : '')))
    .filter(Boolean)
    .join('\n');

  if (answer.finish === 'stop') {
    return { data: { text, ...(reasoning ? { reasoning } : {}) } };
  }
  // Truncated (`length`) or non-tool finish: NEVER throw fatal `route-refused`!
  // Return extracted text/reasoning so complete JSON succeeds, truncated JSON
  // becomes retryable `malformed-reply`, and empty text with reasoning still
  // surfaces reasoning before `OpenCodeClient` throws retryable `malformed-reply`.
  if (text || reasoning) {
    return { data: { text, ...(reasoning ? { reasoning } : {}) } };
  }
  throw new OpenCodeError('malformed-reply', 'Session generation did not produce a text reply');
}

interface VerifiedSeatDir {
  readonly directory: string;
  readonly agent: string;
}

function isAbortError(error: unknown): boolean {
  return (error instanceof OpenCodeError && error.code === 'aborted')
    || (error instanceof Error && error.name === 'AbortError');
}

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(new OpenCodeError('aborted', 'request cancelled'));
  }
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(new OpenCodeError('aborted', 'request cancelled'));
    signal.addEventListener('abort', onAbort, { once: true });
  });
  return Promise.race([promise, aborted]).finally(() => {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  });
}

/**
 * Isolated deny-all session generator. Verifies the deny-all seat directory
 * and capabilities ONCE per host/generator instance and reuses that verified
 * directory across subsequent single-turn LLM sessions, avoiding per-call temp
 * dir + 8-RPC capability storms and never poisoning seats on cleanup glitches.
 */
export function sessionGeneration(service: Service, verify: (directory: string, signal: AbortSignal) => Promise<void>):
  OpenCodeTransport['generateText'] {
  const permissions = [deny];
  let verifiedSeat: VerifiedSeatDir | undefined;
  let pendingInit: Promise<VerifiedSeatDir> | undefined;

  async function initVerifiedSeat(signal: AbortSignal): Promise<VerifiedSeatDir> {
    const directory = await mkdtemp(join(tmpdir(), 'empires-seat-'));
    const agent = `seat-${directory.slice(-6).toLowerCase()}`;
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
      const seat: VerifiedSeatDir = { directory, agent };
      verifiedSeat = seat;
      registerTempDirForExitCleanup(directory);
      return seat;
    } catch (error) {
      try { await rm(directory, { recursive: true, force: true }); } catch { /* ignore cleanup error */ }
      throw error;
    }
  }

  async function ensureVerifiedSeat(signal: AbortSignal): Promise<VerifiedSeatDir> {
    while (true) {
      signal.throwIfAborted();
      if (verifiedSeat && existsSync(join(verifiedSeat.directory, 'opencode.json'))) {
        return verifiedSeat;
      }
      if (pendingInit) {
        const inFlight = pendingInit;
        try {
          return await raceWithAbort(inFlight, signal);
        } catch (error) {
          signal.throwIfAborted();
          if (isAbortError(error)) continue;
          throw error;
        }
      }
      const init = initVerifiedSeat(signal).finally(() => {
        if (pendingInit === init) pendingInit = undefined;
      });
      pendingInit = init;
      return await init;
    }
  }

  return async ({ prompt, model }, signal) => {
    signal.throwIfAborted();
    const { directory, agent } = await ensureVerifiedSeat(signal);
    const location = { directory };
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
      const messages = await service.message.list({ ...ref, order: 'asc', limit: MESSAGE_LIST_LIMIT }, { signal });
      signal.throwIfAborted();
      // Fail closed if the transcript page was truncated or hit the page ceiling.
      if (messages.cursor?.next || !Array.isArray(messages.data) || messages.data.length >= MESSAGE_LIST_LIMIT) refuse();
      const result = reply(messages.data, user.id, agent, model);
      active = false; // Unverified transcripts still require interruption.
      return result;
    } finally {
      signal.removeEventListener('abort', interrupt);
      // Cleanup deliberately outlives the caller's timeout. The transport
      // settlement passed to drain() includes interruption, idle and removal.
      // Never fail a completed call or poison other seats on a cleanup glitch.
      try {
        if (active || interruption) {
          // An abort racing enqueue can find nothing to interrupt yet.
          if (!await interruption) await service.session.interrupt({ ...ref, resume: false });
          await service.experimental.session.wait(ref);
        }
      } catch { /* best-effort interrupt/wait cleanup */ }
      try {
        await service.session.remove(ref);
      } catch { /* best-effort session removal; never poison seats */ }
    }
  };
}
