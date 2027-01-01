/**
 * Opt-in local launcher for the private live lobby (#380). Nothing starts it
 * by default and no package script points at it:
 *
 *   npx tsx tools/lobby_live.mts              five human seats
 *   npx tsx tools/lobby_live.mts --fixture    two humans + three idle TEST FIXTURES
 *   npx tsx tools/lobby_live.mts --coop-2v1   two allied humans vs one builtin AI opponent
 *   npx tsx tools/lobby_live.mts --coop-2v2   two allied humans vs two builtin AI opponents
 *   npx tsx tools/lobby_live.mts --seats 3 --live-model openai/gpt-6-astra --live-limit 200
 *                                             household 2v1: two humans vs one LIVE model
 *                                             (needs MATCH_LIVE_AUTHORIZE=1; --seats 3|4|5)
 *   npx tsx tools/lobby_live.mts --port 5486  private Vite port (default 5486)
 *
 * What it starts (127.0.0.1 by default; explicit --host <ip> for household LAN):
 * - a private Vite dev server with this repository's explicit root and
 *   `vite.config.ts`, open content only (`publicDir: false`), on the chosen port;
 * - one `startPrivateLobbyHost` room on its own free port.
 *
 * The host link and the guest invitation carry their capability in the URL
 * fragment. They are written to one owner-only file (mode 0600) in a fresh
 * `mkdtemp` directory under the system temporary directory, outside the
 * repository and outside Vite's root. Only that file's path is printed; no
 * link or credential reaches the console or a server log. The file and its
 * directory are deleted when the launcher stops.
 *
 * Seats are all human by default. `--fixture` gives explicit idle test fixtures:
 * they contact no provider, cost nothing and never issue an order.
 * `--coop-2v1` / `--coop-2v2` (#316) deal the hand-authored two-human co-op
 * preset with the repository's builtin observation-only example AI.
 * `--live-model provider/model` (with MATCH_LIVE_AUTHORIZE=1 and `--live-limit`)
 * seats real OpenCode models instead, after the shared host's fail-closed route
 * admission: approved OAuth provider, no API-key environment, one enabled chat
 * model, rechecked before every decision. There is never a builtin fallback, and
 * no credential reaches a browser or the console.
 *
 * Nothing is saved: the room and match live in this process's memory, and
 * stopping the launcher (q, Esc, Ctrl+C, or closing the terminal) ends them.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer, type ViteDevServer } from 'vite';
import { formatSeatJoinLinks, startPrivateLobbyHost, type AuthorizedModelSeat, type PrivateLobbyHost } from '../src/shared/lobby-live';
import { formatLiveBudget, liveLobbySeats, type LiveLobbyBudget } from '../src/shared/live-host';
import type { CoopScenarioKind } from '../src/shared/coop-scenario';
import type { Strategy } from '../src/headless/runner';
import { exampleAiCommands } from '../src/sim/ai';
import { FALLBACK_RULES } from '../src/sim/data';
export { formatLiveBudget, formatSeatJoinLinks };

export const root = fileURLToPath(new URL('../', import.meta.url));
export const DEFAULT_PORT = 5486;
export const DEFAULT_HOST = '127.0.0.1';
const WILDCARD_HOSTS = new Set(['0.0.0.0', '::', '[::]', '*']);

function isValidHostArg(raw: string): boolean {
  const value = raw.trim();
  return value.length > 0 && !value.startsWith('--') && !/[\s/?#@\\]/.test(value);
}

function formatHostForUrl(host: string): string {
  const trimmed = host.trim();
  if (trimmed.includes(':') && !trimmed.startsWith('[')) return `[${trimmed}]`;
  return trimmed;
}

/** Model identities of the idle test fixtures. Not provider models. */
export const FIXTURE_REFS = [3, 4, 5].map(seat => ({ providerID: 'lab-test-fixture', id: `idle-seat-${seat}` }));

/** Explicit idle test fixtures for seats 3 to 5: no provider, no order, ever. */
export function idleFixtures(seats = 5): Record<number, AuthorizedModelSeat> {
  return Object.fromEntries(FIXTURE_REFS.slice(0, Math.max(0, seats - 2)).map((ref, index) =>
    [index + 3, { ref, inFlight: 1, perMinute: 4, createStrategy: () => ({ decide: () => [] }) }]));
}

/** Model identities of the co-op scenarios' builtin opponents. Not provider models. */
export const COOP_REFS = [3, 4].map(seat => ({ providerID: 'lab-builtin-ai', id: `example-ai-${seat}` }));

/** The repository's observation-only example strategy as the co-op
 * opponents (#316): deterministic, local, no provider and no cost. It sees
 * only its own seat's observation and acts only through public commands. */
export function builtinOpponents(count: 1 | 2): Record<number, AuthorizedModelSeat> {
  return Object.fromEntries(COOP_REFS.slice(0, count).map((ref, index) =>
    [index + 3, { ref, inFlight: 1, perMinute: 60, createStrategy: (): Strategy => ({ decide: input => exampleAiCommands(input.observation) }) }]));
}

/** Live OpenCode seats, already admitted by `liveLobbySeats`. */
export interface LiveSeats {
  readonly enabledModels: readonly { providerID: string; id: string; variant?: string }[];
  readonly models: Record<number, AuthorizedModelSeat>;
  readonly decisionIntervalMs?: number;
  readonly budget?: LiveLobbyBudget;
}

/** Parse launcher arguments. Pure, so the flag contract is unit-tested. */
export function parseLauncherArgs(args: readonly string[], env: NodeJS.ProcessEnv = {}): {
  fixture: boolean; coop?: CoopScenarioKind; port: number; seats: number; host: string; publicHost?: string; allowWildcard: boolean; liveEnv?: NodeJS.ProcessEnv;
} | { error: string; help: boolean } {
  let fixture = false, port = DEFAULT_PORT, seats = 5, host = DEFAULT_HOST, publicHost: string | undefined, allowWildcard = false;
  let coop: CoopScenarioKind | undefined;
  let liveModel: string | undefined, liveLimit: string | undefined;
  const usage = 'Usage: npx tsx tools/lobby_live.mts [--fixture | --coop-2v1 | --coop-2v2 | --live-model <provider/model> --live-limit <n>] [--seats <3|4|5>] [--port <1024-65535>] [--host <ip>] [--public-host <hostname-or-ip>] [--allow-wildcard]';
  for (let index = 0; index < args.length; index++) {
    const value = args[index + 1] ?? '';
    if (args[index] === '--fixture') fixture = true;
    else if (args[index] === '--coop-2v1') { coop = 'coop-2v1'; seats = 3; }
    else if (args[index] === '--coop-2v2') { coop = 'coop-2v2'; seats = 4; }
    else if (args[index] === '--allow-wildcard') allowWildcard = true;
    else if (args[index] === '--port' && /^\d+$/.test(value)) { port = Number(value); index++; }
    else if (args[index] === '--seats' && /^[345]$/.test(value)) { seats = Number(value); index++; }
    else if (args[index] === '--host' && isValidHostArg(value)) { host = value.trim(); index++; }
    else if (args[index] === '--public-host' && isValidHostArg(value)) { publicHost = value.trim(); index++; }
    else if (args[index] === '--live-model' && value && !value.startsWith('--')) { liveModel = value; index++; }
    else if (args[index] === '--live-limit' && /^\d+$/.test(value)) { liveLimit = value; index++; }
    else return { error: usage, help: args[index] === '--help' };
  }
  const isWildcard = WILDCARD_HOSTS.has(host.toLowerCase());
  if (isWildcard && (!allowWildcard || !publicHost)) {
    return {
      error: `Refusing wildcard bind ${host}: pass a concrete LAN IP with --host <ip> (or explicitly pass --allow-wildcard --public-host <lan-ip>).`,
      help: false,
    };
  }
  if (publicHost && WILDCARD_HOSTS.has(publicHost.toLowerCase())) {
    return { error: '--public-host must be a concrete hostname or IP, not a wildcard.', help: false };
  }
  const modes = Number(fixture) + Number(coop !== undefined) + Number(liveModel !== undefined);
  if (modes > 1) return { error: 'Choose at most one of --fixture, --coop-*, or --live-model.', help: false };
  if (liveModel === undefined && liveLimit !== undefined) return { error: '--live-limit needs --live-model.', help: false };
  if (liveModel !== undefined && seats < 3) return { error: 'A live model needs --seats 3, 4 or 5.', help: false };
  const base = {
    fixture,
    ...(coop !== undefined ? { coop } : {}),
    port,
    seats,
    host,
    ...(publicHost !== undefined ? { publicHost } : {}),
    allowWildcard,
  };
  if (liveModel === undefined) return base;
  // Only MATCH_LIVE_* options travel to the admission check, and only those the
  // caller set explicitly: authorization is never implied by a flag.
  const liveEnv: NodeJS.ProcessEnv = { ...env, MATCH_LIVE_MODEL: liveModel, ...(liveLimit !== undefined ? { MATCH_LIVE_LIMIT: liveLimit } : {}) };
  return { ...base, liveEnv };
}

export interface LobbyLive {
  readonly lobby: PrivateLobbyHost;
  readonly server: ViteDevServer;
  readonly fixture: boolean;
  readonly coop: CoopScenarioKind | undefined;
  readonly seats: number;
  readonly liveModels: boolean;
  readonly host: string;
  readonly publicHost: string;
  readonly origin: string;
  readonly budget?: LiveLobbyBudget;
  /** Page address without any capability. */
  readonly base: string;
  /** Private: carries the host capability in its fragment. */
  readonly hostLink: string;
  /** Private: carries the room invitation in its fragment. */
  readonly inviteLink: string;
  close(): Promise<void>;
}

/** Start the private Vite server and one lobby room. Shared with the smoke. */
export async function startLobbyLive({
  fixture = false,
  coop,
  port = DEFAULT_PORT,
  seats = 5,
  host = DEFAULT_HOST,
  publicHost,
  allowWildcard = false,
  live,
}: {
  fixture?: boolean;
  coop?: CoopScenarioKind;
  port?: number;
  seats?: number;
  host?: string;
  publicHost?: string;
  allowWildcard?: boolean;
  live?: LiveSeats;
} = {}): Promise<LobbyLive> {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Choose a private port from 1024 to 65535.');
  const modes = Number(fixture) + Number(coop !== undefined) + Number(live !== undefined);
  if (modes > 1) throw new Error('Choose at most one of idle fixtures, a co-op preset, or live models.');
  const bindHost = host.trim();
  const isWildcard = WILDCARD_HOSTS.has(bindHost.toLowerCase());
  if (!isValidHostArg(bindHost)) throw new Error('Choose a valid bind host.');
  if (isWildcard && (!allowWildcard || !publicHost)) {
    throw new Error('Refusing wildcard bind without explicit allowWildcard and publicHost.');
  }
  const effectivePublicHost = (publicHost ?? bindHost).trim();
  if (!isValidHostArg(effectivePublicHost) || WILDCARD_HOSTS.has(effectivePublicHost.toLowerCase())) {
    throw new Error('Choose a concrete public host.');
  }
  process.env.OPEN_CONTENT_ONLY = '1';
  const origin = `http://${formatHostForUrl(effectivePublicHost)}:${port}`;
  const allowedHosts = new Set<string>([effectivePublicHost]);
  if (!isWildcard) allowedHosts.add(bindHost);
  if (bindHost === '127.0.0.1' && effectivePublicHost === '127.0.0.1') allowedHosts.add('localhost');
  const effectiveSeats = coop === 'coop-2v1' ? 3 : coop === 'coop-2v2' ? 4 : seats;
  const opponents = coop === 'coop-2v1' ? 1 : coop === 'coop-2v2' ? 2 : 0;
  const modelCount = Math.max(0, effectiveSeats - 2);
  const enabledModels = live ? Array.from({ length: modelCount }, () => live.enabledModels[0])
    : fixture ? FIXTURE_REFS.slice(0, modelCount)
      : opponents ? COOP_REFS.slice(0, opponents) : [];
  const lobby = await startPrivateLobbyHost({
    rules: { availableCivs: [FALLBACK_RULES.civilization.key], enabledModels },
    host: bindHost,
    allowedHosts: [...allowedHosts],
    allowWildcardBind: allowWildcard,
    allowedOrigins: [origin],
    seats: effectiveSeats,
    ...(coop ? { preset: coop } : {}),
    ...(live?.decisionIntervalMs !== undefined ? { decisionIntervalMs: live.decisionIntervalMs } : {}),
    ...(fixture ? { models: idleFixtures(effectiveSeats) } : {}),
    ...(opponents ? { models: builtinOpponents(opponents) } : {}),
    ...(live ? { models: live.models } : {}),
  });
  let server: ViteDevServer;
  try {
    server = await createServer({ root, configFile: join(root, 'vite.config.ts'), logLevel: 'error', clearScreen: false,
      publicDir: false, server: { host: bindHost, port, strictPort: true } });
    await server.listen();
  } catch (error) {
    await lobby.close();
    throw error;
  }
  const base = `${origin}/lobby-live.html?port=${lobby.port}&room=${lobby.roomId}`;
  let closing: Promise<void> | undefined;
  return {
    lobby, server, fixture, coop, seats: effectiveSeats, liveModels: live !== undefined, host: bindHost, publicHost: effectivePublicHost, origin,
    ...(live?.budget ? { budget: live.budget } : {}),
    base,
    hostLink: `${base}#host=${lobby.hostToken}`,
    inviteLink: `${base}#invite=${lobby.inviteToken}`,
    close: () => closing ??= (async () => {
      await server.close();
      await lobby.close();
    })(),
  };
}

/** Write the private links to a fresh owner-only file outside the repository. */
export function writePrivateLinks(live: LobbyLive): { path: string; remove(): void } {
  const base = resolve(tmpdir());
  if (`${base}${sep}`.startsWith(resolve(root) + sep)) throw new Error('The temporary directory must be outside the repository.');
  // mkdtemp creates a new 0700 directory with a random name, so nothing that
  // already exists is reused or overwritten; `wx` refuses an existing file.
  const directory = mkdtempSync(join(base, 'lobby-live-'));
  const path = join(directory, 'links.txt');
  const count = live.seats;
  const seats = live.liveModels
    ? `Seats 1 and 2 are human. Seats 3 to ${count} are LIVE OpenCode models (fail-closed OAuth route, no builtin fallback).`
    : live.fixture
      ? `Seats 1 and 2 are human. Seats 3 to ${count} are idle TEST FIXTURES, not live models.`
      : live.coop === 'coop-2v1'
        ? 'Co-op 2v1 (#316): seats 1 and 2 are allied humans on team 1. Seat 3 plays the builtin example AI opponent.'
        : live.coop === 'coop-2v2'
          ? 'Co-op 2v2 (#316): seats 1 and 2 are allied humans on team 1. Seats 3 and 4 play the builtin example AI opponents.'
          : `All ${count} seats are human: the host and ${count - 1} guests.`;
  const [hostJoinLine, allyJoinLine] = formatSeatJoinLinks(live);
  writeFileSync(path, [
    'Open Empires Lab · private live lobby links',
    'Keep this file private. It is deleted when the launcher stops.',
    seats,
    ...(live.budget ? [formatLiveBudget(live.budget)] : []),
    '',
    'Human seat join URLs:',
    hostJoinLine,
    allyJoinLine,
    '',
    'A tab keeps its seat across reloads. Use a separate tab or profile per player.',
    '',
  ].join('\n'), { mode: 0o600, flag: 'wx' });
  let removed = false;
  return { path, remove: () => { if (!removed) { removed = true; rmSync(directory, { recursive: true, force: true }); } } };
}

async function main(): Promise<void> {
  const parsed = parseLauncherArgs(process.argv.slice(2), process.env);
  if ('error' in parsed) {
    console.error(parsed.error);
    process.exit(parsed.help ? 0 : 2);
  }
  const { fixture, coop, port, seats, host, publicHost, allowWildcard, liveEnv } = parsed;
  // Admission (route, OAuth, model catalogue) completes before any listener opens.
  const liveSeats = liveEnv
    ? await liveLobbySeats(liveEnv, Array.from({ length: seats - 2 }, (_, index) => index + 3))
    : undefined;
  // Vite's dev server installs its own SIGTERM handler that exits with 143 and
  // would race this launcher's cleanup. Shutdown belongs to `stop` below, so
  // drop only the listeners Vite added while starting.
  const inherited = process.listeners('SIGTERM');
  const live = await startLobbyLive({
    fixture, port, seats, host, allowWildcard,
    ...(coop !== undefined ? { coop } : {}),
    ...(publicHost !== undefined ? { publicHost } : {}),
    ...(liveSeats ? { live: liveSeats } : {}),
  });
  for (const listener of process.listeners('SIGTERM')) {
    if (!inherited.includes(listener)) process.off('SIGTERM', listener);
  }
  const links = writePrivateLinks(live);
  let stopping: Promise<void> | undefined;
  const stop = () => stopping ??= (async () => {
    links.remove();
    if (process.stdin.isTTY) process.stdin.setRawMode(false);
    await live.close().catch(() => undefined);
    process.exit(0);
  })();
  // Last resort for an exit that bypassed `stop`: never leave the links behind.
  process.on('exit', () => links.remove());
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, () => void stop());
  if (process.stdin.isTTY) {
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.on('data', key => {
      if (['q', 'Q', '\u001b', '\u0003', '\u0004'].includes(key.toString())) void stop();
    });
    process.stdin.on('end', () => void stop());
  }
  const scopeLabel = live.host === '127.0.0.1' && live.publicHost === '127.0.0.1'
    ? 'this machine only'
    : `bound ${live.host}, public ${live.publicHost}`;
  console.log([
    `Open Empires Lab · private live lobby (opt-in, ${scopeLabel}, open content)`,
    liveSeats
      ? `LIVE MODE: seats 1-2 are human; seats 3-${seats} are live OpenCode models on the approved OAuth route.`
        + ' There is no builtin fallback; a failed model seat simply stops issuing orders.'
      : fixture
        ? `FIXTURE MODE: seats 1-2 are human; seats 3-${seats} are idle TEST FIXTURES. They are not live models:`
          + ' no provider is contacted, nothing is billed, and they never issue an order.'
        : coop
          ? `CO-OP ${coop === 'coop-2v1' ? '2v1' : '2v2'} (#316): seats 1 and 2 are allied humans on team 1.`
            + ' The opponent seats play the repository\'s builtin example AI: local, deterministic, no provider.'
          : `Seats: ${seats} humans. Every seat must join and press Ready before the host can start.`,
    ...(liveSeats ? [formatLiveBudget(liveSeats.budget)] : []),
    `Room URL (without tokens): ${live.base}`,
    `Private seat join links (owner-only file, deleted when this stops): ${links.path}`,
    'Memory only: nothing is saved to disk. Stopping this launcher ends the room and the match.',
    'Stop: press q, Esc or Ctrl+C.',
  ].join('\n'));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : 'The private lobby could not start.');
    process.exit(1);
  });
}
