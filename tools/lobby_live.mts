/**
 * Opt-in local launcher for the private live lobby (#380). Nothing starts it
 * by default and no package script points at it:
 *
 *   npx tsx tools/lobby_live.mts              five human seats
 *   npx tsx tools/lobby_live.mts --fixture    two humans + three idle TEST FIXTURES
 *   npx tsx tools/lobby_live.mts --port 5486  private Vite port (default 5486)
 *
 * What it starts, all on 127.0.0.1 only:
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
 * Seats are all human by default. `--fixture` is the only way to get model
 * seats here, and those are explicit idle test fixtures: they contact no
 * provider, cost nothing and never issue an order. There is no live-model
 * option and no silent substitution.
 *
 * Nothing is saved: the room and match live in this process's memory, and
 * stopping the launcher (q, Esc, Ctrl+C, or closing the terminal) ends them.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer, type ViteDevServer } from 'vite';
import { startPrivateLobbyHost, type AuthorizedModelSeat, type PrivateLobbyHost } from '../src/shared/lobby-live';
import { FALLBACK_RULES } from '../src/sim/data';

export const root = fileURLToPath(new URL('../', import.meta.url));
export const DEFAULT_PORT = 5486;

/** Model identities of the idle test fixtures. Not provider models. */
export const FIXTURE_REFS = [3, 4, 5].map(seat => ({ providerID: 'lab-test-fixture', id: `idle-seat-${seat}` }));

/** Explicit idle test fixtures for seats 3 to 5: no provider, no order, ever. */
export function idleFixtures(): Record<number, AuthorizedModelSeat> {
  return Object.fromEntries(FIXTURE_REFS.map((ref, index) =>
    [index + 3, { ref, inFlight: 1, perMinute: 4, createStrategy: () => ({ decide: () => [] }) }]));
}

export interface LobbyLive {
  readonly lobby: PrivateLobbyHost;
  readonly server: ViteDevServer;
  readonly fixture: boolean;
  readonly origin: string;
  /** Page address without any capability. */
  readonly base: string;
  /** Private: carries the host capability in its fragment. */
  readonly hostLink: string;
  /** Private: carries the room invitation in its fragment. */
  readonly inviteLink: string;
  close(): Promise<void>;
}

/** Start the private Vite server and one lobby room. Shared with the smoke. */
export async function startLobbyLive({ fixture = false, port = DEFAULT_PORT }: { fixture?: boolean; port?: number } = {}): Promise<LobbyLive> {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Choose a private port from 1024 to 65535.');
  process.env.OPEN_CONTENT_ONLY = '1';
  const origin = `http://127.0.0.1:${port}`;
  const lobby = await startPrivateLobbyHost({
    rules: { availableCivs: [FALLBACK_RULES.civilization.key], enabledModels: fixture ? FIXTURE_REFS : [] },
    allowedOrigins: [origin],
    ...(fixture ? { models: idleFixtures() } : {}),
  });
  let server: ViteDevServer;
  try {
    server = await createServer({ root, configFile: join(root, 'vite.config.ts'), logLevel: 'error', clearScreen: false,
      publicDir: false, server: { host: '127.0.0.1', port, strictPort: true } });
    await server.listen();
  } catch (error) {
    await lobby.close();
    throw error;
  }
  const base = `${origin}/lobby-live.html?port=${lobby.port}&room=${lobby.roomId}`;
  let closing: Promise<void> | undefined;
  return {
    lobby, server, fixture, origin, base,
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
  const seats = live.fixture
    ? 'Seats 1 and 2 are human. Seats 3 to 5 are idle TEST FIXTURES, not live models.'
    : 'All five seats are human: the host and four guests.';
  writeFileSync(path, [
    'Open Empires Lab · private live lobby links',
    'Keep this file private. It is deleted when the launcher stops.',
    seats,
    '',
    'Host (seat 1). Open in one browser tab on this machine:',
    live.hostLink,
    '',
    'Guest invitation. Each tab that opens it takes the next open human seat:',
    live.inviteLink,
    '',
    'A tab keeps its seat across reloads. Use a separate tab or profile per player.',
    '',
  ].join('\n'), { mode: 0o600, flag: 'wx' });
  let removed = false;
  return { path, remove: () => { if (!removed) { removed = true; rmSync(directory, { recursive: true, force: true }); } } };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  let fixture = false, port = DEFAULT_PORT;
  for (let index = 0; index < args.length; index++) {
    if (args[index] === '--fixture') fixture = true;
    else if (args[index] === '--port' && /^\d+$/.test(args[index + 1] ?? '')) port = Number(args[++index]);
    else {
      console.error('Usage: npx tsx tools/lobby_live.mts [--fixture] [--port <1024-65535>]');
      process.exit(args[index] === '--help' ? 0 : 2);
    }
  }
  // Vite's dev server installs its own SIGTERM handler that exits with 143 and
  // would race this launcher's cleanup. Shutdown belongs to `stop` below, so
  // drop only the listeners Vite added while starting.
  const inherited = process.listeners('SIGTERM');
  const live = await startLobbyLive({ fixture, port });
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
  console.log([
    'Open Empires Lab · private live lobby (opt-in, this machine only, open content)',
    fixture
      ? 'FIXTURE MODE: seats 1-2 are human; seats 3-5 are idle TEST FIXTURES. They are not live models:'
        + ' no provider is contacted, nothing is billed, and they never issue an order.'
      : 'Seats: five humans. Every seat must join and press Ready before the host can start.',
    `Private links (owner-only file, deleted when this stops): ${links.path}`,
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
