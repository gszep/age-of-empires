/**
 * Test-only harness for the #374 live canary: peers, owner-capability
 * connection and upgrade-denial probes, plus deadline polling. Never imported
 * by production code and never shipped in a build; the reusable boundary lives
 * in ./live-canary. All peers here are the intended harness owner: they
 * present the per-launch capability in a header (never in a URL), and the
 * shared plugin's version-gated join remains the session admission.
 */
import { once } from 'node:events';
import type { ClientRequest, IncomingMessage } from 'node:http';
import { WebSocket } from 'ws';
import { SHARED_VERSION, type HostMessage } from './protocol';
import { LIVE_CANARY_CAPABILITY_HEADER, type LiveCanaryHost } from './live-canary';

function matchSocketUrl(host: LiveCanaryHost, player: 1 | 2): string {
  return `ws://127.0.0.1:${host.port}/__match/socket?player=${player}`;
}

/** Real WebSocket peer for the canary wire: the plugin and transport are real. */
export class LiveCanaryPeer {
  private readonly messages: HostMessage[] = [];
  /** Every packet ever received, for whole-run invariants. */
  readonly history: HostMessage[] = [];
  /** Latest snapshot packet (set by a successful join or resync). */
  snapshot?: Extract<HostMessage, { type: 'snapshot' }>;
  private readonly listeners = new Set<() => void>();

  constructor(readonly socket: WebSocket) {
    socket.on('message', bytes => {
      const message = JSON.parse(bytes.toString()) as HostMessage;
      this.messages.push(message);
      this.history.push(message);
      if (message.type === 'snapshot') this.snapshot = message;
      for (const listener of this.listeners) listener();
    });
  }

  send(message: object): void {
    this.socket.send(JSON.stringify(message));
  }

  wait<T extends HostMessage['type']>(type: T, condition: (message: Extract<HostMessage, { type: T }>) => boolean = () => true) {
    return new Promise<Extract<HostMessage, { type: T }>>((yes, no) => {
      const check = () => {
        const index = this.messages.findIndex(m => m.type === type && condition(m as Extract<HostMessage, { type: T }>));
        if (index < 0) return;
        clearTimeout(timer);
        this.listeners.delete(check);
        yes(this.messages.splice(index, 1)[0] as Extract<HostMessage, { type: T }>);
      };
      const timer = setTimeout(() => {
        this.listeners.delete(check);
        no(new Error(`No ${type} packet`));
      }, 5000);
      this.listeners.add(check);
      check();
    });
  }

  request<T extends HostMessage['type']>(message: object, type: T) {
    const next = this.wait(type);
    this.send(message);
    return next;
  }
}

/** Connect as the intended harness owner: the per-launch capability travels in
 * the owner header, never in the URL, and no Origin is sent. Pass join=false
 * to stay an unadmitted spectator (for player 2 refusal checks). */
export async function connectLiveCanaryPeer(host: LiveCanaryHost, player: 1 | 2, join = true): Promise<LiveCanaryPeer> {
  const socket = new WebSocket(matchSocketUrl(host, player), {
    headers: { [LIVE_CANARY_CAPABILITY_HEADER]: host.capability },
  });
  const peer = new LiveCanaryPeer(socket);
  await once(socket, 'open', { signal: AbortSignal.timeout(5000) });
  if (join) await peer.request({ type: 'join', version: SHARED_VERSION }, 'snapshot');
  return peer;
}

export interface UpgradeProbe {
  /** Present this capability instead of the real per-launch one. */
  readonly capability?: string;
  /** Present this Origin header; only a matching loopback origin is expected. */
  readonly origin?: string;
}

/** Probe the owner gate expecting an HTTP denial, never a WebSocket upgrade.
 * Installing unexpected-response transfers handshake cleanup to this caller:
 * ws remains CONNECTING until we abort it, even after the HTTP response ends. */
export async function probeDeniedUpgrade(host: LiveCanaryHost, player: 1 | 2, probe: UpgradeProbe = {}): Promise<number> {
  const headers: Record<string, string> = {};
  if (probe.capability !== undefined) headers[LIVE_CANARY_CAPABILITY_HEADER] = probe.capability;
  if (probe.origin !== undefined) headers.origin = probe.origin;
  const socket = new WebSocket(matchSocketUrl(host, player), { headers });
  // A denied or stray probe never crashes the harness: ws emits 'error' on
  // never-established sockets while they are being cleaned up.
  socket.on('error', () => {});
  try {
    return await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('No upgrade denial received')), 5000);
      const fail = (error: Error) => { clearTimeout(timer); reject(error); };
      socket.once('error', fail);
      socket.once('open', () => fail(new Error('Denied peer unexpectedly upgraded')));
      socket.once('message', () => fail(new Error('Denied peer received a protocol message')));
      socket.once('unexpected-response', (_request: ClientRequest, response: IncomingMessage) => {
        clearTimeout(timer);
        socket.off('error', fail);
        response.resume();
        resolve(response.statusCode ?? 0);
      });
    });
  } finally {
    // terminate emits an asynchronous error when still CONNECTING; the
    // permanent error listener above handles that expected cleanup event.
    if (socket.readyState === WebSocket.CONNECTING || socket.readyState === WebSocket.OPEN) {
      const closed = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Upgrade probe did not close')), 5000);
        socket.once('close', () => { clearTimeout(timer); resolve(); });
      });
      socket.terminate();
      await closed;
    }
  }
}

/** Deadline-bounded poll for canary harness conditions. */
export async function until(description: string, check: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${description}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}
