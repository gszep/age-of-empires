/**
 * Reusable bootstrap for the #374 shared live AI canary: the smallest isolated
 * shared match in which one private human player 1 opposes one live strategy
 * player 2, built on the existing sharedMatchPlugin and opencodeLiveFactory.
 * No new framework and no new production path: callers inject the client.
 *
 * Phase boundary (trusted injected client or caller-built test fake only):
 * - This module never discovers, starts or fakes an OpenCode service, never
 *   calls a CLI, and never substitutes a builtin strategy: admission failures
 *   are terminal, and there is no fallback. A real, approved client must be
 *   injected by its owner; tests inject a fake at the raw transport boundary.
 * - Admission is fail-closed before any catalogue or generation request:
 *   explicit provider/id/variant, explicit owner grant, and a positive finite
 *   small request cap are all required; malformed input is refused.
 * - Loopback alone does not authenticate: any local process could otherwise
 *   join as player 1, read snapshots, unpause and trigger generation. Every
 *   canary host therefore requires an explicit per-launch private owner
 *   capability, checked with the established server-side authorization
 *   pattern from src/agents/server/backend.ts (per-launch randomBytes
 *   capability in a request header, timingSafeEqual, loopback host/peer and
 *   matching-origin rules, and a plain 403 before any upgrade).
 *   The gate wraps the HTTP upgrade path before the shared plugin admits a
 *   peer, so absent or wrong capabilities and unexpected origins can never
 *   receive a snapshot, issue settings or commands, or trigger generation.
 *   The capability lives in memory only: never in URLs, logs, checkpoints,
 *   public config, fixtures or remote provider prompts.
 * - Each canary host binds IPv4 loopback only, on a strict private port
 *   reserved from the OS ephemeral range (never the household development
 *   range), inside a throwaway directory under /tmp/opencode with its own
 *   checkpoint (never a household file). The plugin's version-gated join is
 *   the session admission; player 2 join and commands are refused while a
 *   live agent holds player 2, and no generation starts before the intended
 *   owner joins, so an unattended canary stays idle.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { resolve } from 'node:path';
import { createServer as createNetServer, type AddressInfo } from 'node:net';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { TLSSocket } from 'node:tls';
import { createServer, type Plugin, type ViteDevServer } from 'vite';
import { sharedMatchPlugin } from './server';
import { opencodeLiveFactory } from './opencode-live';
import { SHARED_CHECKPOINT_VERSION } from './protocol';
import { createGame } from '../sim/game';
import { OpenCodeClient } from '../headless/opencode-client';
import type { LiveControllerOptions } from './live-controller';

/** Hard ceiling for canary caps: a canary is a short proof, not a marathon. */
export const LIVE_CANARY_MAX_CAP = 64;
/** Throwaway canary roots live under the approved private temporary prefix. */
const CANARY_TMP = '/tmp/opencode/empires-live-canary-';
/** Household dev and smoke hosts use fixed 5xxx ports; the canary refuses
 * that whole range so it can never occupy or shadow a household service. */
const HOUSEHOLD_PORT_RANGE = [5000, 5999] as const;
/** Owner capability travels in this header, never in a URL. */
export const LIVE_CANARY_CAPABILITY_HEADER = 'x-live-canary-capability';

/** Explicitly selected model: provider, id and variant are all required. */
export interface LiveCanaryModelRef {
  readonly id: string;
  readonly providerID: string;
  readonly variant: string;
}

/** Fail-closed canary admission. Every field is mandatory at runtime. */
export interface LiveCanaryConfig {
  /** Trusted client injected by the intended owner; never discovered here. */
  readonly client: OpenCodeClient;
  readonly model: LiveCanaryModelRef;
  /** Explicit owner grant; nothing runs without grant: true. */
  readonly grant: true;
  /** Positive finite small cap, at most LIVE_CANARY_MAX_CAP. */
  readonly lifetimeRequestCap: number;
  readonly timeoutMs?: number;
  readonly decisionIntervalMs?: number;
  readonly onStatus?: LiveControllerOptions['onStatus'];
}

function refuse(reason: string): never {
  throw new Error(`Live canary admission refused: ${reason}`);
}

/** Validate admission fail-closed, then defer to the reviewed live factory.
 * Never invents a client, model, authorization or fallback; rejection is
 * terminal and happens before any catalogue or generation request. */
export async function liveCanaryOptions(config: LiveCanaryConfig): Promise<LiveControllerOptions> {
  if (!config || typeof config !== 'object') refuse('a configuration object is required');
  if (!(config.client instanceof OpenCodeClient)) {
    refuse('an explicitly injected client is required (this bootstrap never discovers or fakes one)');
  }
  const { id, providerID, variant } = config.model ?? ({} as LiveCanaryModelRef);
  if (typeof id !== 'string' || !id || typeof providerID !== 'string' || !providerID
    || typeof variant !== 'string' || !variant) {
    refuse('model must explicitly select provider, id and variant');
  }
  if (config.grant !== true) refuse('explicit owner grant is required (grant: true)');
  const cap = config.lifetimeRequestCap;
  if (!Number.isInteger(cap) || cap < 1 || cap > LIVE_CANARY_MAX_CAP) {
    refuse(`lifetimeRequestCap must be a positive integer of at most ${LIVE_CANARY_MAX_CAP}`);
  }
  return opencodeLiveFactory({
    client: config.client,
    model: { id, providerID, variant },
    authorize: true,
    lifetimeRequestCap: cap,
    timeoutMs: config.timeoutMs,
    decisionIntervalMs: config.decisionIntervalMs,
    onStatus: config.onStatus,
  });
}

export interface LiveCanaryHostSetup {
  readonly seed?: number;
  readonly tick?: number;
  /** Paused by default: an unattended canary must not run by itself. */
  readonly paused?: boolean;
  /** Speed index into SHARED_SPEEDS; defaults to the fastest private speed. */
  readonly speed?: number;
}

export interface LiveCanaryHost {
  readonly server: ViteDevServer;
  /** Strict private port reserved from the OS ephemeral range on loopback. */
  readonly port: number;
  /** Throwaway root under /tmp/opencode; removed again by close(). */
  readonly root: string;
  readonly checkpoint: string;
  /** Per-launch private owner capability: present it in the
   * LIVE_CANARY_CAPABILITY_HEADER of the match socket upgrade. In-memory
   * only; never in URLs, logs, checkpoints, fixtures or provider prompts. */
  readonly capability: string;
  close(): Promise<void>;
}

/** Reserve a strict private port on IPv4 loopback by asking the OS for an
 * ephemeral one and releasing it immediately before Vite binds it. The port
 * comes from the OS ephemeral range, never the household development range. */
function reserveLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createNetServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => {
        if (port >= HOUSEHOLD_PORT_RANGE[0] && port <= HOUSEHOLD_PORT_RANGE[1]) {
          reject(new Error('Live canary host must use a private port outside the household development range'));
          return;
        }
        resolve(port);
      });
    });
  });
}

type UpgradeHandler = (request: IncomingMessage, socket: Duplex, head: Buffer) => void;

/** Loopback Host header, mirroring the agents backend's local-request rule. */
function loopbackHostHeader(host: string): boolean {
  const hostname = host.replace(/:\d+$/, '');
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]';
}

/** The owner gate for one canary launch. It wraps the dev server's upgrade
 * listeners in a post hook, so it runs before the shared plugin's own
 * upgrade handler can admit a peer. Only /__match/socket is gated; Vite's
 * HMR path is delegated untouched. HTTP reads are also gated: Vite must not
 * expose the throwaway checkpoint through its static root. */
function ownerGatePlugin(capability: string): Plugin {
  const admits = (request: IncomingMessage): boolean => {
    const remote = request.socket.remoteAddress ?? '';
    if (remote !== '127.0.0.1' && remote !== '::1' && remote !== '::ffff:127.0.0.1') return false;
    const host = request.headers.host;
    if (typeof host !== 'string' || !loopbackHostHeader(host)) return false;
    const origin = request.headers.origin;
    // Only the accepted socket establishes transport security; a present
    // Origin must match this loopback host exactly, like the agents backend.
    const scheme = (request.socket as TLSSocket).encrypted === true ? 'https' : 'http';
    if (origin !== undefined && origin !== `${scheme}://${host}`) return false;
    const presented = request.headers[LIVE_CANARY_CAPABILITY_HEADER];
    if (typeof presented !== 'string') return false;
    const given = Buffer.from(presented);
    const expected = Buffer.from(capability);
    return given.length === expected.length && timingSafeEqual(given, expected);
  };
  return {
    name: 'live-canary-owner-gate',
    configureServer(viteServer: ViteDevServer) {
      viteServer.middlewares.use((request, response, next) => {
        if (admits(request)) { next(); return; }
        response.writeHead(403, { 'Content-Length': '0' });
        response.end();
      });
      return () => {
        const httpServer = viteServer.httpServer!;
        const delegates = httpServer.listeners('upgrade') as unknown as UpgradeHandler[];
        httpServer.removeAllListeners('upgrade');
        httpServer.on('upgrade', (request, socket, head) => {
          if (new URL(request.url ?? '/', 'http://127.0.0.1').pathname === '/__match/socket' && !admits(request)) {
            // Established denial shape: plain 403, flushed and closed before
            // any upgrade or protocol message, leaking nothing about the gate.
            socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
            return;
          }
          for (const delegate of delegates) delegate(request, socket, head);
        });
      };
    },
  };
}

/** Start one private loopback-only canary host with explicit root/config and
 * its own throwaway checkpoint. Binds 127.0.0.1 on a strictly reserved private
 * port and requires the per-launch owner capability on the match socket;
 * refuses to return anything reachable from outside loopback. */
export async function startLiveCanaryHost(options: LiveControllerOptions, setup: LiveCanaryHostSetup = {}): Promise<LiveCanaryHost> {
  mkdirSync('/tmp/opencode', { recursive: true });
  const root = mkdtempSync(CANARY_TMP);
  try {
    const checkpoint = resolve(root, 'match.json');
    const seed = setup.seed ?? 374;
    const initial = createGame(seed);
    initial.tick = setup.tick ?? 0;
    const { rules, ...state } = initial;
    writeFileSync(checkpoint, JSON.stringify({
      version: SHARED_CHECKPOINT_VERSION,
      rulesHash: createHash('sha256').update(JSON.stringify(rules)).digest('hex'),
      state,
      settings: { paused: setup.paused ?? true, speed: setup.speed ?? 5, generation: 0 },
      humanTwo: true,
      setup: { map: 'arabia', seed },
    }));
    const port = await reserveLoopbackPort();
    const capability = randomBytes(32).toString('hex');
    const server = await createServer({
      root,
      configFile: false,
      logLevel: 'silent',
      server: { host: '127.0.0.1', port, strictPort: true },
      plugins: [ownerGatePlugin(capability), sharedMatchPlugin(root, checkpoint, options)],
    });
    let closed = false;
    const close = async () => {
      if (closed) return;
      closed = true;
      try { await server.close(); } finally { rmSync(root, { recursive: true, force: true }); }
    };
    try {
      await server.listen();
      const address = server.httpServer!.address();
      if (!address || typeof address === 'string' || address.address !== '127.0.0.1' || address.port !== port) {
        throw new Error('Live canary host must stay bound to the reserved IPv4 loopback port');
      }
      return { server, port: address.port, root, checkpoint, capability, close };
    } catch (error) {
      await close();
      throw error;
    }
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}
