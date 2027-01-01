import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { createServer } from 'vite';
import { applyCommand, createGame, stepGame } from '../sim/game';
import { checksumState } from '../sim/checksum';
import { synchronizationHash } from './checksum';
import type { GameState } from '../sim/types';
import { sharedMatchPlugin, type SharedLiveOptions } from './server';
import { SHARED_CHECKPOINT_VERSION, SHARED_VERSION, type HostMessage } from './protocol';
import { playerFor } from '../sim/army-teams';

const directories: string[] = [];
function fixture() {
  const directory = mkdtempSync(resolve(tmpdir(), 'empires-checkpoint-'));
  directories.push(directory);
  return { directory, checkpoint: resolve(directory, 'saved-match.json') };
}
afterEach(() => { for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true }); });

describe('shared host creation-time auto-reseed defaults (#394)', () => {
  class WirePeer {
    readonly messages: HostMessage[] = [];
    replica?: GameState;
    readonly replayErrors: string[] = [];
    private listeners = new Set<() => void>();
    constructor(readonly socket: WebSocket) {
      socket.on('message', bytes => {
        const message = JSON.parse(bytes.toString()) as HostMessage;
        this.messages.push(message);
        if (message.type === 'snapshot') this.replica = structuredClone(message.state);
        if (message.type === 'tick' && this.replica) {
          if (message.tick !== this.replica.tick + 1) this.replayErrors.push('tick discontinuity');
          for (const command of message.commands) {
            if (!applyCommand(this.replica, command).ok) this.replayErrors.push('command refused');
          }
          stepGame(this.replica);
          if (message.hash && synchronizationHash(this.replica) !== message.hash) this.replayErrors.push('hash mismatch');
        }
        for (const listener of this.listeners) listener();
      });
    }
    send(message: object) { this.socket.send(JSON.stringify(message)); }
    wait<T extends HostMessage['type']>(type: T, predicate: (m: Extract<HostMessage, { type: T }>) => boolean = () => true) {
      return new Promise<Extract<HostMessage, { type: T }>>((yes, no) => {
        const timer = setTimeout(() => { this.listeners.delete(check); no(new Error(`No ${type} packet`)); }, 10_000);
        const check = () => {
          const index = this.messages.findIndex(
            (m): m is Extract<HostMessage, { type: T }> => m.type === type && predicate(m as Extract<HostMessage, { type: T }>));
          if (index < 0) return;
          const packet = this.messages.splice(index, 1)[0] as Extract<HostMessage, { type: T }>;
          clearTimeout(timer); this.listeners.delete(check); yes(packet);
        };
        this.listeners.add(check); check();
      });
    }
    request<T extends HostMessage['type']>(message: object, type: T) {
      const next = this.wait(type); this.send(message); return next;
    }
  }

  async function startServer(directory: string, checkpoint: string, live?: SharedLiveOptions) {
    const server = await createServer({ root: directory, configFile: false, logLevel: 'silent',
      server: { host: '127.0.0.1', port: 0 }, plugins: [sharedMatchPlugin(directory, checkpoint, live)] });
    await server.listen();
    const address = server.httpServer!.address();
    if (!address || typeof address === 'string') throw new Error('missing address');
    const sockets: WebSocket[] = [];
    const connect = async (player: 1 | 2) => {
      const socket = new WebSocket(`ws://127.0.0.1:${address.port}/__match/socket?player=${player}`);
      sockets.push(socket);
      const peer = new WirePeer(socket);
      await once(socket, 'open', { signal: AbortSignal.timeout(10_000) });
      return peer;
    };
    const close = async () => {
      for (const s of sockets) s.terminate();
      await server.close();
    };
    return { connect, close };
  }

  it('enables P1 and P2 on pristine host, keeps delayed P2 join hash-synchronized without mutation, and matches after restart', async () => {
    const { directory, checkpoint } = fixture();
    const host = await startServer(directory, checkpoint);
    try {
      const p1 = await host.connect(1);
      const snap1 = await p1.request({ type: 'join', version: SHARED_VERSION }, 'snapshot');
      expect(playerFor(snap1.state, 1).autoReseedFarms).toBe(true);
      expect(playerFor(snap1.state, 2).autoReseedFarms).toBe(true);
      // Run P1 ahead past a hash tick before P2 joins.
      const unpaused = p1.wait('settings', s => !s.settings.paused && s.settings.speed === 5);
      p1.send({ type: 'settings', speed: 5, paused: false });
      await unpaused;
      await p1.wait('tick', t => t.tick >= 100 && t.hash !== undefined);
      const paused1 = p1.wait('settings', s => s.settings.paused);
      p1.send({ type: 'settings', paused: true });
      await paused1;

      const p2 = await host.connect(2);
      const snap2 = await p2.request({ type: 'join', version: SHARED_VERSION }, 'snapshot');
      expect(playerFor(snap2.state, 1).autoReseedFarms).toBe(true);
      expect(playerFor(snap2.state, 2).autoReseedFarms).toBe(true);
      // Confirm no join-time mutation diverged P1's replica from the host snapshot sent to P2.
      if (p1.replica!.tick < snap2.state.tick) await p1.wait('tick', t => t.tick === snap2.state.tick);
      expect(p1.replica!.tick).toBe(snap2.state.tick);
      expect(synchronizationHash(p1.replica!)).toBe(synchronizationHash(snap2.state));

      // Advance together past the next hash tick and verify both replicas stay identical.
      const resumed = p1.wait('settings', s => !s.settings.paused);
      p1.send({ type: 'settings', speed: 5, paused: false });
      await resumed;
      const targetTick = Math.ceil((snap2.state.tick + 1) / 100) * 100;
      const hashTick1 = await p1.wait('tick', t => t.tick >= targetTick && t.hash !== undefined);
      const paused2 = p1.wait('settings', s => s.settings.paused);
      const paused2Peer = p2.wait('settings', s => s.settings.paused);
      p1.send({ type: 'settings', paused: true });
      await Promise.all([paused2, paused2Peer]);
      expect(p1.replica!.tick).toBeGreaterThanOrEqual(hashTick1.tick);
      expect(p2.replica!.tick).toBe(p1.replica!.tick);
      expect(p1.replayErrors).toEqual([]);
      expect(p2.replayErrors).toEqual([]);
      expect(synchronizationHash(p1.replica!)).toBe(synchronizationHash(p2.replica!));

      // Shared restart keeps both seats enabled with matching hashes.
      const restart1 = await p1.request({ type: 'restart', map: 'arabia', seed: 394 }, 'snapshot');
      const restart2 = await p2.wait('snapshot', s => s.settings.generation === restart1.settings.generation);
      expect(playerFor(restart1.state, 1).autoReseedFarms).toBe(true);
      expect(playerFor(restart1.state, 2).autoReseedFarms).toBe(true);
      expect(playerFor(restart2.state, 1).autoReseedFarms).toBe(true);
      expect(playerFor(restart2.state, 2).autoReseedFarms).toBe(true);
      expect(synchronizationHash(restart1.state)).toBe(synchronizationHash(restart2.state));
      const expected = createGame(394);
      playerFor(expected, 1).autoReseedFarms = true;
      playerFor(expected, 2).autoReseedFarms = true;
      expect(synchronizationHash(restart1.state)).toBe(synchronizationHash(expected));
    } finally { await host.close(); }
  });

  it('enables both seats on pristine P2-first join and shares the exact state with later P1', async () => {
    const { directory, checkpoint } = fixture();
    const host = await startServer(directory, checkpoint);
    try {
      const p2 = await host.connect(2);
      const snap2 = await p2.request({ type: 'join', version: SHARED_VERSION }, 'snapshot');
      expect(playerFor(snap2.state, 1).autoReseedFarms).toBe(true);
      expect(playerFor(snap2.state, 2).autoReseedFarms).toBe(true);
      const paused = p2.wait('settings', s => s.settings.paused);
      p2.send({ type: 'settings', paused: true });
      await paused;

      const p1 = await host.connect(1);
      const snap1 = await p1.request({ type: 'join', version: SHARED_VERSION }, 'snapshot');
      expect(playerFor(snap1.state, 1).autoReseedFarms).toBe(true);
      expect(playerFor(snap1.state, 2).autoReseedFarms).toBe(true);
      expect(synchronizationHash(snap1.state)).toBe(synchronizationHash(p2.replica!));
    } finally { await host.close(); }
  });

  it('enables only P1 on a pristine live-controller host and after restart, keeping live P2 unset', async () => {
    const { directory, checkpoint } = fixture();
    const host = await startServer(directory, checkpoint, { createStrategy: () => ({ decide: () => [] }) });
    try {
      const p1 = await host.connect(1);
      const snap = await p1.request({ type: 'join', version: SHARED_VERSION }, 'snapshot');
      expect(playerFor(snap.state, 1).autoReseedFarms).toBe(true);
      expect(playerFor(snap.state, 2).autoReseedFarms).toBeUndefined();
      const reset = await p1.request({ type: 'restart', map: 'arabia', seed: 394 }, 'snapshot');
      expect(playerFor(reset.state, 1).autoReseedFarms).toBe(true);
      expect(playerFor(reset.state, 2).autoReseedFarms).toBeUndefined();
      const expected = createGame(394);
      playerFor(expected, 1).autoReseedFarms = true;
      expect(synchronizationHash(reset.state)).toBe(synchronizationHash(expected));
    } finally { await host.close(); }
  });

  it('persists an explicit opt-out across ticks, rejoin and checkpoint reload', async () => {
    const { directory, checkpoint } = fixture();
    // Seed a fresh human-defaulted state with a completed Mill so P1 can opt out on the wire.
    const initial = createGame(394);
    playerFor(initial, 1).autoReseedFarms = true;
    playerFor(initial, 2).autoReseedFarms = true;
    const millRule = initial.rules.buildings.mill;
    const millId = initial.nextId++;
    initial.entities.push({
      id: millId, kind: 'mill', owner: 1, position: { x: 40, y: 40 },
      hp: millRule.hp, maxHp: millRule.hp, radius: millRule.radius, activity: 'idle', order: { kind: 'idle' },
    });
    const host1 = await startServer(directory, checkpoint);
    try {
      const p1 = await host1.connect(1);
      const joined = await p1.request({
        type: 'join', version: SHARED_VERSION, resume: initial, setup: { map: 'arabia', seed: 394 },
      }, 'snapshot');
      expect(playerFor(joined.state, 1).autoReseedFarms).toBe(true);
      expect(playerFor(joined.state, 2).autoReseedFarms).toBe(true);
      p1.send({ type: 'command', command: { kind: 'reseed', player: 1, buildingId: millId, enabled: false } });
      const tick = await p1.wait('tick', t => t.commands.some(c => c.kind === 'reseed'));
      expect(tick.commands).toContainEqual({ kind: 'reseed', player: 1, buildingId: millId, enabled: false });
      await p1.request({ type: 'settings', paused: true }, 'settings');
      const resynced = await p1.request({ type: 'resync' }, 'snapshot');
      expect(playerFor(resynced.state, 1).autoReseedFarms).toBe(false);
      expect(playerFor(resynced.state, 2).autoReseedFarms).toBe(true);
      // Rejoin on a fresh socket while the server is still up.
      const p1Again = await host1.connect(1);
      const rejoined = await p1Again.request({ type: 'join', version: SHARED_VERSION }, 'snapshot');
      expect(playerFor(rejoined.state, 1).autoReseedFarms).toBe(false);
      expect(playerFor(rejoined.state, 2).autoReseedFarms).toBe(true);
    } finally { await host1.close(); }

    // Reload from the saved JSON checkpoint on a brand-new server instance.
    const saved = JSON.parse(readFileSync(checkpoint, 'utf8'));
    expect(playerFor(saved.state, 1).autoReseedFarms).toBe(false);
    expect(playerFor(saved.state, 2).autoReseedFarms).toBe(true);
    const host2 = await startServer(directory, checkpoint);
    try {
      const p1 = await host2.connect(1);
      const reloaded = await p1.request({ type: 'join', version: SHARED_VERSION }, 'snapshot');
      expect(playerFor(reloaded.state, 1).autoReseedFarms).toBe(false);
      expect(playerFor(reloaded.state, 2).autoReseedFarms).toBe(true);
      const p2 = await host2.connect(2);
      const reloaded2 = await p2.request({ type: 'join', version: SHARED_VERSION }, 'snapshot');
      expect(playerFor(reloaded2.state, 1).autoReseedFarms).toBe(false);
      expect(playerFor(reloaded2.state, 2).autoReseedFarms).toBe(true);
    } finally { await host2.close(); }
  });

  it.each([
    { label: 'omitted (legacy)', p1: undefined, p2: undefined },
    { label: 'explicitly false', p1: false, p2: false },
    { label: 'mixed false/omitted', p1: false, p2: undefined },
  ])('preserves autoReseedFarms untouched on checkpoint load and pristine P1 handover: $label', async ({ p1: flag1, p2: flag2 }) => {
    const makeState = () => {
      const state = createGame(394);
      if (flag1 !== undefined) playerFor(state, 1).autoReseedFarms = flag1;
      if (flag2 !== undefined) playerFor(state, 2).autoReseedFarms = flag2;
      return state;
    };

    // 1. Saved checkpoint load preserves exact flags and checksum on P1 and P2 join.
    {
      const { directory, checkpoint } = fixture();
      const original = makeState();
      const { rules, ...state } = original;
      writeFileSync(checkpoint, JSON.stringify({
        version: SHARED_CHECKPOINT_VERSION,
        rulesHash: createHash('sha256').update(JSON.stringify(rules)).digest('hex'),
        state, settings: { paused: true, speed: 1, generation: 0 }, humanTwo: false,
        setup: { map: 'arabia', seed: 394 },
      }));
      const host = await startServer(directory, checkpoint);
      try {
        const p1 = await host.connect(1);
        const snap1 = await p1.request({ type: 'join', version: SHARED_VERSION }, 'snapshot');
        expect(playerFor(snap1.state, 1).autoReseedFarms).toBe(flag1);
        expect(playerFor(snap1.state, 2).autoReseedFarms).toBe(flag2);
        expect(checksumState(snap1.state)).toBe(checksumState(original));
        const p2 = await host.connect(2);
        const snap2 = await p2.request({ type: 'join', version: SHARED_VERSION }, 'snapshot');
        expect(playerFor(snap2.state, 1).autoReseedFarms).toBe(flag1);
        expect(playerFor(snap2.state, 2).autoReseedFarms).toBe(flag2);
        expect(checksumState(snap2.state)).toBe(checksumState(original));
      } finally { await host.close(); }
    }

    // 2. Pristine server P1 handover resume preserves exact flags and checksum without join-time mutation.
    {
      const { directory, checkpoint } = fixture();
      const resume = makeState();
      const host = await startServer(directory, checkpoint);
      try {
        const p1 = await host.connect(1);
        const snap1 = await p1.request({
          type: 'join', version: SHARED_VERSION, resume, setup: { map: 'arabia', seed: 394 },
        }, 'snapshot');
        expect(playerFor(snap1.state, 1).autoReseedFarms).toBe(flag1);
        expect(playerFor(snap1.state, 2).autoReseedFarms).toBe(flag2);
        expect(checksumState(snap1.state)).toBe(checksumState(resume));
        const paused = p1.wait('settings', s => s.settings.paused);
        p1.send({ type: 'settings', paused: true });
        await paused;
        const p2 = await host.connect(2);
        const snap2 = await p2.request({ type: 'join', version: SHARED_VERSION }, 'snapshot');
        expect(playerFor(snap2.state, 1).autoReseedFarms).toBe(flag1);
        expect(playerFor(snap2.state, 2).autoReseedFarms).toBe(flag2);
        expect(p2.replica!.tick).toBe(p1.replica!.tick);
        expect(synchronizationHash(snap2.state)).toBe(synchronizationHash(p1.replica!));
        expect(p1.replayErrors).toEqual([]);
      } finally { await host.close(); }
    }
  });
});
