/**
 * Focused tests for the server-only multi-seat OpenCode lobby adapter (#374).
 *
 * Every test drives the real adapter, the real household route checks, the
 * real grant/budget machinery and one real `ArmyMatch` (or one real
 * `startPrivateLobbyHost` admission) through a fake transport or SDK —
 * never a live service, never the OpenCode CLI, never a real provider.
 */
import type { OpenCodeClient as Service } from '@opencode/client';
import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { householdService, OpenCodeClient } from '../headless/opencode-client';
import type { OpenCodeTransport, OpenCodeModelRef } from '../headless/opencode-client';
import { declaredError, fakeOpenCodeTransport, promptObservation, textWire, type RecordedCall } from '../headless/opencode-fake';
import { ArmyMatch } from './army-match';
import { parseArmyRoster, type ParsedArmyRoster, type RosterRules } from './army-roster';
import type { Strategy } from '../headless/runner';
import { validateCommandForState } from '../protocol/validate';
import { LiveController, type LiveControllerStatus } from './live-controller';
import { LiveHostError, type Discover } from './live-host';
import { opencodeLiveFactory } from './opencode-live';
import { startPrivateLobbyHost } from './lobby-live';
import { opencodeLobbySeats, type LobbyModelSeat } from './lobby-opencode';
import { FALLBACK_RULES } from '../sim/data';
import type { GameState, PlayerId } from '../sim/types';

const service = vi.hoisted(() => ({ discover: vi.fn(), make: vi.fn() }));
vi.mock('@opencode/client/service', () => ({ Service: { discover: service.discover, headers: () => ({}) } }));
vi.mock('@opencode/client', () => ({ OpenCode: { make: service.make } }));

/** Distinct model identity per seat, one per allowlisted subscription provider. */
const refs: readonly OpenCodeModelRef[] = [
  { providerID: 'openai', id: 'lobby-m3' },
  { providerID: 'anthropic', id: 'lobby-m4' },
  { providerID: 'google-ai-plan', id: 'lobby-m5', variant: 'low' },
];
const catalogue = { data: refs.map(ref => ({ ...ref, type: 'chat', enabled: true })) };
const oauth = (id: string) => ({ id, connections: [{ type: 'credential', method: 'oauth' }] });
const integrations = [oauth('openai'), oauth('anthropic'), oauth('google-ai-plan')];
const civ = FALLBACK_RULES.civilization.key;
const rules: RosterRules = { availableCivs: [civ], enabledModels: [...refs] };

interface Household {
  readonly transport: OpenCodeTransport & { calls: RecordedCall[] };
  readonly client: OpenCodeClient;
  readonly route: ReturnType<typeof vi.fn>;
  readonly discover: ReturnType<typeof vi.fn>;
}

function household(
  generate: (call: RecordedCall) => unknown | Promise<unknown>,
  overrides: { integrations?: unknown; route?: ReturnType<typeof vi.fn> } = {},
): Household {
  const transport = fakeOpenCodeTransport({ catalogue, generate });
  const client = OpenCodeClient.withTransport(transport);
  const rows = overrides.integrations ?? integrations;
  const route = overrides.route ?? vi.fn(async (providerID: string) => ({
    providerID, integrationID: providerID, disabled: false, integrations: rows,
  }));
  const discover = vi.fn(async () => ({ client, route }));
  return { transport, client, route, discover };
}

const seatRequest = (seat: number, ref: OpenCodeModelRef, over: { perMinute?: number; lifetimeRequestCap?: number } = {}): LobbyModelSeat =>
  ({ seat, ref, inFlight: 1, perMinute: over.perMinute ?? 60, lifetimeRequestCap: over.lifetimeRequestCap ?? 8 });
const seats = (over: { perMinute?: number; lifetimeRequestCap?: number } = {}): LobbyModelSeat[] =>
  [seatRequest(3, refs[0], over), seatRequest(4, refs[1], over), seatRequest(5, refs[2], over)];

/** The canonical five-seat roster: seats 1,2 human, seats 3,4,5 live models. */
function roster(): ParsedArmyRoster {
  const result = parseArmyRoster({ seats: [
    { id: 1, team: 1, color: 1, civ, controller: { kind: 'human' } },
    { id: 2, team: 1, color: 2, civ, controller: { kind: 'human' } },
    { id: 3, team: 2, color: 3, civ, controller: { kind: 'live-model', ...refs[0] } },
    { id: 4, team: 2, color: 4, civ, controller: { kind: 'live-model', ...refs[1] } },
    { id: 5, team: 2, color: 5, civ, controller: { kind: 'live-model', ...refs[2] } },
  ] }, rules);
  if (!result.ok) throw new Error(`fixture roster rejected: ${result.issues.map(issue => issue.code).join(',')}`);
  return result.roster;
}

const townCenterOf = (state: GameState, seat: PlayerId) =>
  state.entities.find(entity => entity.owner === seat && entity.kind === 'town-center' && !entity.dead)!;

/** A genuinely applicable model order built only from the seat's own prompt. */
const trainOrder = (prompt: string, player: PlayerId, time: number) => {
  const seen = promptObservation(prompt);
  const own = seen.entities.find(entity => entity.owner === player && entity.kind === 'town-center');
  return JSON.stringify({ type: 'commands', time,
    commands: own ? [{ kind: 'train', player, unit: 'villager', buildingId: own.id }] : [] });
};
const trainReply = (call: RecordedCall) => textWire(trainOrder(call.prompt, call.player, call.time));

type SeatStatus = [number, LiveControllerStatus];
const failures = (statuses: SeatStatus[], seat: number) =>
  statuses.filter(([seatId, status]) => seatId === seat && status.phase === 'failed')
    .map(([, status]) => (status as { phase: 'failed'; reason: string }).reason);

const cadence = () => new Promise<void>(resolve => setTimeout(resolve, 130));

/** One real ArmyMatch over the granted seats; `bind` maps a seat to its strategy. */
function matchOver(statuses: SeatStatus[], bind: (seat: number) => Strategy) {
  return new ArmyMatch({ roster: roster(), seed: 374, decisionIntervalMs: 100, timeoutMs: 5000,
    onStatus: (seat, status) => statuses.push([seat, status]),
    createStrategy: seat => bind(seat) });
}

describe('explicit seat admission', () => {
  it('requires explicit process-owner authorization before anything else', async () => {
    const f = household(trainReply);
    await expect(opencodeLobbySeats({
      // @ts-expect-error deliberately bypassing the literal type for the runtime guard
      authorize: false,
      env: {}, seats: seats(), discover: f.discover,
    })).rejects.toThrow('require explicit authorization');
    expect(f.discover).not.toHaveBeenCalled();
    expect(f.transport.calls).toHaveLength(0);
  });

  it('refuses an empty seat list before discovery', async () => {
    const f = household(trainReply);
    await expect(opencodeLobbySeats({ authorize: true, env: {}, seats: [], discover: f.discover }))
      .rejects.toThrow('at least one explicit seat');
    expect(f.discover).not.toHaveBeenCalled();
  });

  it.each([
    ['seat 0', [seatRequest(0, refs[0])]],
    ['seat 6', [seatRequest(6, refs[0])]],
    ['fractional seat', [seatRequest(2.5, refs[0])]],
    ['duplicate seats', [seatRequest(3, refs[0]), seatRequest(3, refs[1])]],
    ['unknown inFlight', [{ ...seatRequest(3, refs[0]), inFlight: 5 }]],
    ['unknown perMinute', [{ ...seatRequest(3, refs[0]), perMinute: 3 }]],
    ['empty model id', [seatRequest(3, { id: '', providerID: 'openai' })]],
    ['missing provider', [seatRequest(3, { id: 'm' } as OpenCodeModelRef)]],
    ['malformed id', [seatRequest(3, { ...refs[0], id: 'm#variant' })]],
    ['empty variant', [seatRequest(3, { ...refs[0], variant: '' })]],
    ['blank variant', [seatRequest(3, { ...refs[0], variant: '   ' })]],
    ['malformed variant', [seatRequest(3, { ...refs[0], variant: ' high' })]],
    ['non-string variant', [seatRequest(3, { ...refs[0], variant: 1 } as unknown as OpenCodeModelRef)]],
    ['extra ref field', [seatRequest(3, { ...refs[0], other: true } as OpenCodeModelRef)]],
    ['last seat invalid cap', [seatRequest(3, refs[0]), seatRequest(4, refs[1], { lifetimeRequestCap: 0 })]],
  ])('refuses %s before discovery or any prompt', async (_name, bad) => {
    const f = household(trainReply);
    await expect(opencodeLobbySeats({ authorize: true, env: {}, seats: bad, discover: f.discover }))
      .rejects.toThrow();
    expect(f.discover).not.toHaveBeenCalled();
    expect(f.transport.calls).toHaveLength(0);
  });

  it('refuses disallowed providers and API-key environments before discovery', async () => {
    const f = household(trainReply);
    const geminiKey = [seatRequest(3, { providerID: 'google', id: 'gemini-api' })];
    await expect(opencodeLobbySeats({ authorize: true, env: {}, seats: geminiKey, discover: f.discover }))
      .rejects.toBeInstanceOf(LiveHostError);
    const unknown = [seatRequest(3, refs[0]), seatRequest(4, { providerID: 'unknown', id: 'm' })];
    await expect(opencodeLobbySeats({ authorize: true, env: {}, seats: unknown, discover: f.discover }))
      .rejects.toThrow('Live provider must be openai, anthropic or google-ai-plan');
    await expect(opencodeLobbySeats({ authorize: true, env: { OPENAI_API_KEY: 'secret' }, seats: seats(), discover: f.discover }))
      .rejects.toThrow(/API key/);
    expect(f.discover).not.toHaveBeenCalled();
    expect(f.transport.calls).toHaveLength(0);
  });

  it('pins seats, exact refs, limits and telemetry before the first discovery yields', async () => {
    const f = household(trainReply);
    const usage = vi.fn(), replacement = vi.fn();
    const request = { seat: 5, ref: { ...refs[2] }, inFlight: 1, perMinute: 2, lifetimeRequestCap: 1 };
    const options = { authorize: true as const, env: {}, seats: [request], discover: f.discover, onRequest: usage };
    const pending = opencodeLobbySeats(options);
    Object.assign(request.ref, { ...refs[0], variant: 'high' });
    Object.assign(request, { seat: 3, perMinute: 60, inFlight: 4, lifetimeRequestCap: 8 });
    options.seats.push({ ...request, seat: 4 });
    options.onRequest = replacement;
    const grants = await pending;
    expect(Object.keys(grants)).toEqual(['5']);
    const grant = grants[5]!;
    expect(grant).toMatchObject({ ref: refs[2], inFlight: 1, perMinute: 2 });
    expect([grants, grant, grant.ref].every(Object.isFrozen)).toBe(true);
    const match = matchOver([], () => grant.createStrategy());
    const strategy = grant.createStrategy();
    try {
      await expect(strategy.decide(match.inputFor(5))).resolves.toHaveLength(1);
      await expect(strategy.decide(match.inputFor(5))).rejects.toMatchObject({ code: 'request-cap' });
      expect(f.transport.calls.map(call => [call.player, call.model])).toEqual([[5, refs[2]]]);
      expect(usage).toHaveBeenCalledExactlyOnceWith(5, 1);
      expect(replacement).not.toHaveBeenCalled();
      expect(f.route.mock.calls.every(([provider]) => provider === refs[2].providerID)).toBe(true);
    } finally { strategy.stop?.(); match.stop(); }
  });

  it('keeps the rolling window and telemetry pinned after the caller edits the admitted seat', async () => {
    const f = household(trainReply);
    const request = { ...seatRequest(3, refs[0], { perMinute: 1 }) };
    const usage = vi.fn();
    const grants = await opencodeLobbySeats({ authorize: true, env: {}, seats: [request], discover: f.discover, onRequest: usage });
    Object.assign(request, { seat: 4, perMinute: 60 });
    const match = matchOver([], () => grants[3]!.createStrategy());
    const strategy = grants[3]!.createStrategy();
    try {
      await expect(strategy.decide(match.inputFor(3))).resolves.toHaveLength(1);
      await expect(strategy.decide(match.inputFor(3))).resolves.toEqual([]);
      expect(f.transport.calls).toHaveLength(1);
      expect(usage).toHaveBeenCalledExactlyOnceWith(3, 1);
    } finally { strategy.stop?.(); match.stop(); }
  });
});

describe('household route admission', () => {
  it('refuses non-OAuth connections, disabled and redirected routes without ever sending', async () => {
    const keyRow = [{ id: 'openai', connections: [{ type: 'credential', method: 'key' }] },
      oauth('anthropic'), oauth('google-ai-plan')];
    const f = household(trainReply, { integrations: keyRow });
    await expect(opencodeLobbySeats({ authorize: true, env: {}, seats: seats(), discover: f.discover }))
      .rejects.toThrow(/OAuth/);

    const disabled = vi.fn(async (providerID: string) => ({ providerID, integrationID: providerID, disabled: true, integrations }));
    const f2 = household(trainReply, { route: disabled });
    await expect(opencodeLobbySeats({ authorize: true, env: {}, seats: seats(), discover: f2.discover }))
      .rejects.toThrow(/selected integration/);

    const redirected = vi.fn(async (providerID: string) => ({
      providerID, integrationID: providerID === 'anthropic' ? 'google' : providerID, disabled: false, integrations,
    }));
    const f3 = household(trainReply, { route: redirected });
    await expect(opencodeLobbySeats({ authorize: true, env: {}, seats: seats(), discover: f3.discover }))
      .rejects.toThrow(/selected integration/);
    for (const fixture of [f, f2, f3]) expect(fixture.transport.calls).toHaveLength(0);
    // Sequential, fail fast: only the redirected case reaches seat 4.
    expect(f.discover).toHaveBeenCalledOnce();
    expect(f2.discover).toHaveBeenCalledOnce();
    expect(f3.discover).toHaveBeenCalledTimes(2);
  });

  it('refuses a seat whose model is absent from the catalogue, without sending', async () => {
    const generate = vi.fn(trainReply);
    const f = household(generate);
    const transport = fakeOpenCodeTransport({ catalogue: { data: [catalogue.data[0]] }, generate });
    const client = OpenCodeClient.withTransport(transport);
    const discover = vi.fn(async () => ({ client, route: f.route }));
    await expect(opencodeLobbySeats({ authorize: true, env: {}, seats: seats(), discover }))
      .rejects.toThrow(/Cannot verify OpenCode routing and model|catalogue/);
    expect(transport.calls).toHaveLength(0);
  });

  it('refuses global service key environments even outside the selected integration', async () => {
    const f = household(trainReply, { integrations: [...integrations,
      { id: 'other', connections: [{ type: 'env', name: 'GOOGLE_API_KEY' }] }] });
    await expect(opencodeLobbySeats({ authorize: true, env: {}, seats: seats(), discover: f.discover }))
      .rejects.toThrow(/API key/);
    expect(f.transport.calls).toHaveLength(0);
  });

  it('still refuses every seat if a provider key appears in the host environment after admission', async () => {
    const f = household(trainReply);
    const env: NodeJS.ProcessEnv = {};
    const grants = await opencodeLobbySeats({ authorize: true, env, seats: seats(), discover: f.discover });
    const statuses: SeatStatus[] = [];
    const match = matchOver(statuses, seat => grants[seat]!.createStrategy());
    env.ANTHROPIC_API_KEY = '';
    try {
      await Promise.all(match.requestDecisions());
      expect(match.advance().commands).toEqual([]);
      expect(f.transport.calls).toHaveLength(0);
      for (const seat of [3, 4, 5]) expect(failures(statuses, seat)).toEqual(['route-refused']);
    } finally { match.stop(); }
  });

  it('discovers separately even when two seats choose an identical model', async () => {
    const f = household(trainReply);
    await opencodeLobbySeats({ authorize: true, env: {}, discover: f.discover,
      seats: [seatRequest(3, refs[0]), seatRequest(4, refs[0])] });
    expect(f.discover).toHaveBeenCalledTimes(2);
    expect(f.discover.mock.calls[0][0]).not.toBe(f.discover.mock.calls[1][0]);
    expect(f.transport.calls).toHaveLength(0);
  });

  it('reverifies only the bound provider at each discovered session location', async () => {
    const f = household(trainReply);
    const locations: string[][] = [];
    const discover: Discover = async verify => {
      const routed: string[] = [];
      locations.push(routed);
      await verify({ client: f.client, route: (id, signal) => {
        routed.push(id);
        return f.route(id, signal);
      } }, new AbortController().signal);
      return { client: f.client, route: f.route };
    };
    await opencodeLobbySeats({ authorize: true, env: {}, seats: seats(), discover });
    expect(locations).toEqual([['openai'], ['anthropic'], ['google-ai-plan']]);
    expect(f.transport.calls).toHaveLength(0);
  });
});

function latch() {
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  return { ready, release };
}

/** Fake only the SDK. In particular, discovery must create the real
 * householdService/sessionGeneration closures over the SAME backend. */
function sessionHousehold(mode: 'hold' | 'revoke' | 'cleanup') {
  type Location = { directory: string };
  type Scope = { location: Location };
  type Session = Scope & { agent: string; model: OpenCodeModelRef };
  type Ref = { sessionID: string };
  const locations = new Map<string, { agent: string; models: number; routes: string[]; integrations: number }>();
  const created = new Map<string, Session>();
  const prompts = new Map<string, { player: PlayerId; reply: string }>();
  const removed: string[] = [], interrupted: string[] = [];
  const entered = latch(), release = latch();
  const empty = async ({ location }: Scope) => ({ location, data: [] });
  const sdk = {
    agent: { async list({ location }: Scope) {
      const config = JSON.parse(readFileSync(`${location.directory}/opencode.json`, 'utf8'));
      const agent = config.default_agent;
      locations.set(location.directory, { agent, models: 0, routes: [], integrations: 0 });
      return { location, data: [{ id: agent, ...config.agents[agent] }] };
    } },
    config: { async get({ location }: Scope) {
      const path = `${location.directory}/opencode.json`;
      return [{ type: 'document', path, info: JSON.parse(readFileSync(path, 'utf8')) }];
    } },
    mcp: { list: empty }, skill: { list: empty },
    model: { async list(scope?: Scope) {
      if (scope) locations.get(scope.location.directory)!.models++;
      return { location: scope?.location, ...catalogue };
    } },
    provider: { async get({ providerID, location }: { providerID: string; location?: Location }) {
      if (location) locations.get(location.directory)!.routes.push(providerID);
      return { location, data: { id: providerID, integrationID: providerID, activation: 'auto' } };
    } },
    integration: { async list(scope?: Scope) {
      if (scope) locations.get(scope.location.directory)!.integrations++;
      // Unscoped admission and decision reads always succeed. Only the
      // ephemeral locations see that the Anthropic sign-in needs attention.
      const data = scope && mode === 'revoke' ? integrations.map(row => row.id !== 'anthropic' ? row :
        { id: row.id, connections: [{ ...row.connections[0], status: 'needs_auth' }] }) : integrations;
      return { location: scope?.location, data };
    } },
    session: {
      async create(input: Session) {
        const id = `session-${created.size}`;
        created.set(id, input);
        return { ...input, id };
      },
      async prompt({ sessionID, text }: Ref & { text: string }) {
        const { player, time } = promptObservation(text);
        prompts.set(sessionID, { player, reply: trainOrder(text, player, time) });
        if (prompts.size === 3) entered.release();
        if (mode === 'hold') await release.ready;
        return { sessionID, type: 'user', id: sessionID };
      },
      async interrupt({ sessionID }: Ref) { interrupted.push(sessionID); return { interrupted: true }; },
      async remove({ sessionID }: Ref) {
        removed.push(sessionID);
        if (mode === 'cleanup' && created.get(sessionID)!.model.providerID === 'anthropic') throw Error('unconfirmed');
      },
    },
    experimental: { session: { wait: async () => {} } },
    message: { async list({ sessionID }: Ref) {
      const { model, agent } = created.get(sessionID)!;
      return { data: [
        { type: 'user', id: sessionID },
        { type: 'assistant', agent, model, finish: 'stop', content: [{ type: 'text', text: prompts.get(sessionID)!.reply }] },
        { type: 'idle', outcome: 'succeeded' },
      ] };
    } },
  };
  const discover: Discover = verify => householdService(sdk as unknown as Service, verify);
  function assertRetired(players: number[]) {
    expect([...prompts.values()].map(p => p.player).sort()).toEqual(players);
    expect(created.size).toBe(players.length);
    expect(removed.slice().sort()).toEqual([...created.keys()].sort());
    expect(new Set([...locations.values()].map(l => l.agent)).size).toBe(locations.size);
    for (const directory of locations.keys()) expect(existsSync(directory)).toBe(false);
    for (const [sessionID, { location, model, agent }] of created) {
      expect(model).toEqual(refs[prompts.get(sessionID)!.player - 3]);
      expect(locations.get(location.directory)).toEqual({ agent, models: 1, routes: [model.providerID], integrations: 1 });
    }
  }
  return { discover, entered, release, created, removed, interrupted, locations, assertRetired };
}

describe('household sessions in one ArmyMatch', () => {
  it.each(['play', 'stop'] as const)('overlaps three isolated prompts and retires them on %s', async mode => {
    const f = sessionHousehold('hold');
    const grants = await opencodeLobbySeats({ authorize: true, env: {}, seats: seats(), discover: f.discover });
    const statuses: SeatStatus[] = [], strategies: Strategy[] = [];
    const match = matchOver(statuses, seat => {
      const strategy = grants[seat]!.createStrategy();
      strategies.push(strategy);
      return strategy;
    });
    const finished = Promise.all(match.requestDecisions());
    try {
      // No prompt can return until all three have entered the SDK together.
      await Promise.race([f.entered.ready, finished]);
      expect(f.created.size).toBe(3);
      expect(f.locations.size).toBe(3);
      expect(f.removed).toEqual([]);
      for (const dir of f.locations.keys()) expect(existsSync(dir)).toBe(true);
      if (mode === 'stop') match.stop();
      f.release.release();
      await finished;
      await Promise.all(strategies.map(strategy => strategy.drain?.()));
      const expected = mode === 'play' ? [3, 4, 5] : [];
      expect(match.advance().commands.map(c => c.player)).toEqual(expected);
      for (const seat of [3, 4, 5] as const) {
        expect(townCenterOf(match.state, seat).training?.kind).toBe(mode === 'play' ? 'villager' : undefined);
      }
      expect(statuses.filter(([, status]) => status.phase === 'failed')).toEqual([]);
      expect(statuses.filter(([, status]) => status.phase === 'received')).toHaveLength(expected.length);
      expect(f.interrupted.sort()).toEqual(mode === 'stop' ? [...f.created.keys()].sort() : []);
      f.assertRetired([3, 4, 5]);
    } finally {
      match.stop();
      f.release.release();
      await finished;
      await Promise.all(strategies.map(strategy => strategy.drain?.()));
    }
  });

  it('refuses local-only revoked OAuth before seat 4 creates a session, without blocking 3 or 5', async () => {
    const f = sessionHousehold('revoke');
    const grants = await opencodeLobbySeats({ authorize: true, env: {}, seats: seats(), discover: f.discover });
    const statuses: SeatStatus[] = [];
    const match = matchOver(statuses, seat => grants[seat]!.createStrategy());
    try {
      await Promise.all(match.requestDecisions());
      expect(match.advance().commands.map(c => c.player)).toEqual([3, 5]);
      expect(townCenterOf(match.state, 4).training).toBeUndefined();
      expect(statuses.filter(([, s]) => s.phase === 'failed')).toEqual([[4, { phase: 'failed', reason: 'route-refused' }]]);
      expect([...f.locations.values()].map(l => l.routes).sort()).toEqual([['anthropic'], ['google-ai-plan'], ['openai']]);
      f.assertRetired([3, 5]);
    } finally { match.stop(); }
  });

  it('latches unconfirmed session removal only on the affected seat, including fresh grants', async () => {
    const f = sessionHousehold('cleanup');
    const grants = await opencodeLobbySeats({ authorize: true, env: {}, seats: seats(), discover: f.discover });
    const statuses: SeatStatus[] = [];
    const match = matchOver(statuses, seat => grants[seat]!.createStrategy());
    try {
      await Promise.all(match.requestDecisions());
      expect(match.advance().commands.map(c => c.player)).toEqual([3, 5]);
      expect(failures(statuses, 4)).toEqual(['cleanup-failed']);
      for (const seat of [4, 3, 5] as const) {
        const fresh = grants[seat]!.createStrategy();
        try {
          const decision = fresh.decide(match.inputFor(seat));
          if (seat === 4) await expect(decision).rejects.toMatchObject({ code: 'route-refused' });
          else await expect(decision).resolves.toMatchObject([{ player: seat }]);
        } finally { fresh.stop?.(); }
      }
      f.assertRetired([3, 3, 4, 5, 5]);
    } finally { match.stop(); }
  });
});

describe('granted seats through one real ArmyMatch', () => {
  it('admits the grants through startPrivateLobbyHost and applies each seat\'s own orders to the right army', async () => {
    const generate = vi.fn(trainReply);
    const f = household(generate);
    const usage: [number, number][] = [];
    const grants = await opencodeLobbySeats({ authorize: true, env: {}, seats: seats(), discover: f.discover,
      onRequest: (seat, used) => usage.push([seat, used]) });
    // The exact grant objects are usable by the private lobby host as-is.
    const host = await startPrivateLobbyHost({ rules, allowedOrigins: ['http://127.0.0.1:5999'], port: 0, models: grants });
    expect(host.status().phase).toBe('lobby');
    await host.close();

    const statuses: SeatStatus[] = [];
    const match = matchOver(statuses, seat => {
      const grant = grants[seat];
      if (!grant) throw new Error(`no grant for seat ${seat}`);
      return grant.createStrategy();
    });
    await Promise.all(match.requestDecisions());
    match.advance();
    // Nonempty valid public commands, each applied to its own army.
    for (const seat of [3, 4, 5] as const) expect(townCenterOf(match.state, seat).training?.kind).toBe('villager');
    expect(match.appliedBatches.flatMap(batch => batch.commands).map(command => command.player).sort())
      .toEqual([3, 4, 5]);
    // Exclusive inputs: every send saw only its own seat's observation, pinned
    // to its own distinct model; no cross-seat prompt content anywhere.
    expect(f.transport.calls).toHaveLength(3);
    for (const call of f.transport.calls) {
      expect(call.model.id).toBe(`lobby-m${call.player}`);
      expect(promptObservation(call.prompt).player).toBe(call.player);
    }
    expect(new Set(f.transport.calls.map(call => call.player)).size).toBe(3);
    expect(new Set(f.transport.calls.map(call => call.model.id)).size).toBe(3);
    // Independent per-seat budget claims: one per send, none shared.
    expect(usage).toEqual(expect.arrayContaining([[3, 1], [4, 1], [5, 1]]));
    expect(statuses.filter(([, status]) => status.phase === 'failed')).toEqual([]);
    match.stop();
  });

  it('idles a seat at its per-minute ceiling without sending, failing or touching other seats', async () => {
    const f = household(trainReply);
    const grants = await opencodeLobbySeats({ authorize: true, env: {}, seats: seats({ perMinute: 1 }), discover: f.discover });
    const statuses: SeatStatus[] = [];
    const match = matchOver(statuses, seat => grants[seat]!.createStrategy());
    await Promise.all(match.requestDecisions());
    match.advance();
    expect(f.transport.calls).toHaveLength(3); // one send per seat
    await cadence();
    await Promise.all(match.requestDecisions());
    match.advance();
    expect(f.transport.calls).toHaveLength(3); // windows full: zero new sends
    expect(statuses.filter(([, status]) => status.phase === 'failed')).toEqual([]);
    match.stop();
  });

  it('charges a cold retry to the route re-verification and the per-minute window, then idles the seat', async () => {
    let failedOnce = false;
    const generate = vi.fn((call: RecordedCall) => {
      if (call.player === 5 && !failedOnce) {
        failedOnce = true;
        return Promise.reject(declaredError('ModelNotFoundError', 'cold service'));
      }
      return trainReply(call);
    });
    const f = household(generate);
    const used: Record<number, number> = {};
    const grants = await opencodeLobbySeats({ authorize: true, env: {}, seats: seats({ perMinute: 2 }), discover: f.discover,
      onRequest: (seat, count) => { used[seat] = count; } });
    const statuses: SeatStatus[] = [];
    const match = matchOver(statuses, seat => grants[seat]!.createStrategy());
    await Promise.all(match.requestDecisions());
    match.advance();
    const seat5 = f.transport.calls.filter(call => call.player === 5);
    expect(seat5).toHaveLength(2); // original send plus the re-verified cold retry
    expect(seat5[0].time).toBe(seat5[1].time); // the same observation retried
    expect(used[5]).toBe(2); // the retry claimed the seat's own budget too
    expect(townCenterOf(match.state, 5).training?.kind).toBe('villager'); // recovered
    // The whole route was re-verified between the two physical sends.
    const seat5Sends = generate.mock.invocationCallOrder.filter(
      (_, index) => generate.mock.calls[index][0].player === 5);
    const firstSend = seat5Sends[0];
    const retrySend = seat5Sends[1];
    const between = f.route.mock.calls.filter((_, index) => {
      const order = f.route.mock.invocationCallOrder[index];
      return order > firstSend && order < retrySend;
    });
    expect(between.map(([provider]) => provider)).toEqual([refs[2].providerID]);
    await cadence();
    await Promise.all(match.requestDecisions());
    match.advance();
    expect(f.transport.calls.filter(call => call.player === 5)).toHaveLength(2); // window full: idle
    expect(f.transport.calls.filter(call => call.player === 3)).toHaveLength(2); // unaffected
    expect(failures(statuses, 5)).toEqual([]);
    match.stop();
  });

  it('refuses a cold retry at the per-minute ceiling, failing only that seat', async () => {
    const generate = vi.fn((call: RecordedCall) => call.player === 3
      ? Promise.reject(declaredError('ModelNotFoundError', 'cold service'))
      : trainReply(call));
    const f = household(generate);
    const grants = await opencodeLobbySeats({ authorize: true, env: {}, seats: seats({ perMinute: 1 }), discover: f.discover });
    const statuses: SeatStatus[] = [];
    const match = matchOver(statuses, seat => grants[seat]!.createStrategy());
    await Promise.all(match.requestDecisions());
    match.advance();
    expect(f.transport.calls.filter(call => call.player === 3)).toHaveLength(1); // no retry send
    expect(failures(statuses, 3)).toEqual(['request-cap']);
    // The other seats decided normally and their orders applied.
    expect(townCenterOf(match.state, 4).training?.kind).toBe('villager');
    expect(townCenterOf(match.state, 5).training?.kind).toBe('villager');
    expect(failures(statuses, 4)).toEqual([]);
    expect(failures(statuses, 5)).toEqual([]);
    match.stop();
  });

  it('exhausting one seat\'s independent lifetime cap fails only that seat', async () => {
    const f = household(trainReply);
    const grants = await opencodeLobbySeats({ authorize: true, env: {}, discover: f.discover, seats: [
      seatRequest(3, refs[0]), seatRequest(4, refs[1], { lifetimeRequestCap: 1 }), seatRequest(5, refs[2]),
    ] });
    const statuses: SeatStatus[] = [];
    const match = matchOver(statuses, seat => grants[seat]!.createStrategy());
    await Promise.all(match.requestDecisions());
    match.advance();
    await cadence();
    await Promise.all(match.requestDecisions());
    match.advance();
    expect(failures(statuses, 4)).toEqual(['request-cap']);
    expect(f.transport.calls.filter(call => call.player === 4)).toHaveLength(1); // capped: no new send
    expect(f.transport.calls.filter(call => call.player === 3)).toHaveLength(2); // independent caps
    expect(f.transport.calls.filter(call => call.player === 5)).toHaveLength(2);
    expect(failures(statuses, 3)).toEqual([]);
    expect(failures(statuses, 5)).toEqual([]);
    match.stop();
  });

  it('revoking one seat\'s route mid-match fails only that seat, with zero new sends', async () => {
    const f = household(trainReply);
    const grants = await opencodeLobbySeats({ authorize: true, env: {}, seats: seats(), discover: f.discover });
    const statuses: SeatStatus[] = [];
    const match = matchOver(statuses, seat => grants[seat]!.createStrategy());
    await Promise.all(match.requestDecisions());
    match.advance();
    // Mid-match revocation: the anthropic subscription route (seat 4) is gone.
    f.route.mockImplementation(async (providerID: string) => ({
      providerID, integrationID: providerID === 'anthropic' ? 'google' : providerID, disabled: false, integrations,
    }));
    await cadence();
    await Promise.all(match.requestDecisions());
    match.advance();
    expect(failures(statuses, 4)).toEqual(['route-refused']);
    expect(f.transport.calls.filter(call => call.player === 4)).toHaveLength(1); // zero new sends
    expect(f.transport.calls.filter(call => call.player === 3)).toHaveLength(2); // isolation
    expect(f.transport.calls.filter(call => call.player === 5)).toHaveLength(2);
    expect(failures(statuses, 3)).toEqual([]);
    expect(failures(statuses, 5)).toEqual([]);
    match.stop();
  });

  it('refuses a mis-bound seat before any prompt: the wrong actor sends nothing', async () => {
    const f = household(trainReply);
    const grants = await opencodeLobbySeats({ authorize: true, env: {}, seats: seats(), discover: f.discover });
    const statuses: SeatStatus[] = [];
    // Every model seat is wired to seat 3's grant: seats 4 and 5 are mis-bound.
    const match = matchOver(statuses, () => grants[3]!.createStrategy());
    await Promise.all(match.requestDecisions());
    match.advance();
    expect(f.transport.calls).toHaveLength(1); // only the correctly bound seat prompted
    expect(f.transport.calls[0].player).toBe(3);
    expect(failures(statuses, 4)).toEqual(['wrong-player']);
    expect(failures(statuses, 5)).toEqual(['wrong-player']);
    expect(townCenterOf(match.state, 3).training?.kind).toBe('villager');
    expect(townCenterOf(match.state, 4).training).toBeUndefined();
    match.stop();
  });

  it('refuses another army observation before charging or sending in the direct factory', async () => {
    const f = household(trainReply);
    const onRequest = vi.fn();
    const direct = await opencodeLiveFactory({ seat: 3, client: f.client, model: refs[0], authorize: true,
      lifetimeRequestCap: 1, onRequest });
    const strategy = direct.createStrategy();
    const match = matchOver([], () => strategy);
    try {
      await expect(strategy.decide(match.inputFor(4))).rejects.toMatchObject({ code: 'wrong-player' });
      expect(onRequest).not.toHaveBeenCalled();
      expect(f.transport.calls).toHaveLength(0);
      await expect(strategy.decide(match.inputFor(3))).resolves.toMatchObject([{ player: 3 }]);
      expect(onRequest).toHaveBeenCalledExactlyOnceWith(1);
      expect(f.transport.calls.map(call => promptObservation(call.prompt).player)).toEqual([3]);
    } finally { await strategy.stop?.(); match.stop(); }
  });

  it('keeps the admitted observation even if the caller changes the input during route verification', async () => {
    const f = household(trainReply);
    const grants = await opencodeLobbySeats({ authorize: true, env: {}, seats: seats(), discover: f.discover });
    const strategy = grants[3]!.createStrategy();
    const match = matchOver([], () => strategy);
    try {
      const input = match.inputFor(3);
      const pending = strategy.decide(input);
      Object.assign(input, match.inputFor(4));
      await expect(pending).resolves.toMatchObject([{ player: 3 }]);
      expect(f.transport.calls.map(call => promptObservation(call.prompt).player)).toEqual([3]);
    } finally { strategy.stop?.(); match.stop(); }
  });

  it('never papers over a model reply that commands another seat', async () => {
    const f = household(call => call.player === 3
      ? textWire(JSON.stringify({ type: 'commands', time: call.time,
        commands: [{ kind: 'stop', player: 4, entityIds: [1] }] }))
      : trainReply(call));
    const grants = await opencodeLobbySeats({ authorize: true, env: {}, seats: seats(), discover: f.discover });
    const statuses: SeatStatus[] = [];
    const match = matchOver(statuses, seat => grants[seat]!.createStrategy());
    await Promise.all(match.requestDecisions());
    match.advance();
    expect(failures(statuses, 3)).toEqual(['wrong-player']);
    expect(match.appliedBatches.flatMap(batch => batch.commands).map(command => command.player).sort())
      .toEqual([4, 5]); // seat 3's forged order was never applied
    match.stop();
  });

  it('sends nothing and issues no model commands after the match closes', async () => {
    const f = household(trainReply);
    const grants = await opencodeLobbySeats({ authorize: true, env: {}, seats: seats(), discover: f.discover });
    const statuses: SeatStatus[] = [];
    const match = matchOver(statuses, seat => grants[seat]!.createStrategy());
    await Promise.all(match.requestDecisions());
    match.advance();
    match.stop();
    const sends = f.transport.calls.length;
    const batches = match.appliedBatches.length;
    await cadence();
    await Promise.all(match.requestDecisions());
    const batch = match.advance();
    expect(f.transport.calls).toHaveLength(sends); // zero sends post-close
    expect(batch.commands).toEqual([]); // no model orders post-close
    expect(match.appliedBatches).toHaveLength(batches + 1);
  });
});

describe('direct factory through LiveController', () => {
  it('accepts seat 1 orders through the default two-player gate', async () => {
    const f = household(trainReply);
    const match = matchOver([], () => ({ decide: () => [] }));
    const controller = new LiveController(await opencodeLiveFactory({
      seat: 1, client: f.client, model: refs[0], authorize: true,
    }));
    try {
      await controller.requestDecision(match.inputFor(1), 0, 0);
      expect(controller.failureReason).toBeUndefined();
      expect(controller.dequeueCommands(0, 0)).toEqual([
        { kind: 'train', player: 1, buildingId: townCenterOf(match.state, 1).id, unit: 'villager' },
      ]);
    } finally { controller.stop(); match.stop(); }
  });

  it('accepts a state-scoped army order and attributes rejection feedback to its actor', async () => {
    const f = household(trainReply);
    const match = matchOver([], () => ({ decide: () => [] }));
    const options = await opencodeLiveFactory({ seat: 3, client: f.client, model: refs[0],
      authorize: true, decisionIntervalMs: 100 });
    const controller = new LiveController({
      ...options,
      validateCommand: command => command.player === 3 && validateCommandForState(match.state, command),
    });
    try {
      await controller.requestDecision(match.inputFor(3), 0, 0);
      const orders = controller.dequeueCommands(0, 0);
      expect(orders).toEqual([{ kind: 'train', player: 3, buildingId: townCenterOf(match.state, 3).id, unit: 'villager' }]);
      controller.recordRejection(0, orders[0], 'queue full');
      await cadence();
      await controller.requestDecision(match.inputFor(3), 1, 0);
      expect(controller.failureReason).toBeUndefined();
      expect(f.transport.calls.map(call => call.player)).toEqual([3, 3]);
      const prefix = 'Your previously rejected commands, do not repeat them: ';
      const feedback = f.transport.calls[1].prompt.split('\n').find(line => line.startsWith(prefix));
      expect(JSON.parse(feedback!.slice(prefix.length))).toEqual([
        { time: 0, player: 3, command: orders[0], reason: 'queue full' },
      ]);
    } finally { controller.stop(); match.stop(); }
  });

  it.each([3, 4, 5] as const)('refuses seat %i orders without an explicit occupied-state gate', async seat => {
    const f = household(trainReply);
    const match = matchOver([], () => ({ decide: () => [] }));
    const controller = new LiveController(await opencodeLiveFactory({
      seat, client: f.client, model: refs[seat - 3], authorize: true,
    }));
    try {
      await controller.requestDecision(match.inputFor(seat), 0, 0);
      expect(f.transport.calls.map(call => call.player)).toEqual([seat]);
      expect(controller.failureReason).toBe('invalid-command-batch');
      expect(controller.dequeueCommands(0, 0)).toEqual([]);
    } finally { controller.stop(); match.stop(); }
  });
});

describe('explicit army grants on the legacy seats 1 and 2', () => {
  it('accepts a tribute to an occupied seat 3 for an army seat 1 grant, which the unchanged legacy P2 validator still refuses', async () => {
    const reply = (call: RecordedCall) => textWire(JSON.stringify({ type: 'commands', time: call.time,
      commands: [{ kind: 'tribute-batch', player: call.player, recipient: 3, amounts: { food: 25 } }] }));
    const f = household(reply);
    const grants = await opencodeLobbySeats({ authorize: true, env: {}, seats: [seatRequest(1, refs[0])], discover: f.discover });
    const match = new ArmyMatch({ roster: roster(), seed: 374, createStrategy: () => ({ decide: () => [] }) });
    // Acting in an army, seat 1 may tribute the occupied seats 3..5.
    const strategy = grants[1]!.createStrategy();
    await expect(strategy.decide(match.inputFor(1))).resolves.toEqual([
      { kind: 'tribute-batch', player: 1, recipient: 3, amounts: { food: 25 } }]);
    expect(f.transport.calls[0].player).toBe(1);
    expect(promptObservation(f.transport.calls[0].prompt).player).toBe(1);
    strategy.stop?.();
    // The legacy P2 factory (default seat 2) keeps its exact two-player
    // validator: the same widened order stays a malformed reply there.
    const legacy = await opencodeLiveFactory({ client: f.client, model: refs[0], authorize: true });
    const legacyStrategy = legacy.createStrategy();
    await expect(legacyStrategy.decide(match.inputFor(2))).rejects.toMatchObject({ code: 'malformed-reply' });
    legacyStrategy.stop?.();
    match.stop();
  });
});
