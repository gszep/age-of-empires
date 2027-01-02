import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter, once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { WebSocket } from 'ws';
import { createServer } from 'vite';
import { addNode, applyCommand, createGame, stepGame } from '../sim/game';
import { FALLBACK_RULES } from '../sim/data';
import { checksumState } from '../sim/checksum';
import { synchronizationHash } from './checksum';
import { SharedMatch } from './match';
import { SharedClient } from './client';
import {
  PERIODIC_SAVE_INTERVAL_MS,
  serializeSnapshotWire,
  serializeStateJson,
  sharedMatchPlugin,
} from './server';
import {
  packBitArray,
  rulesTagOf,
  SHARED_VERSION,
  TICK_HISTORY_LIMIT,
  unpackBitArray,
  type HostMessage,
} from './protocol';
import type { GameState } from '../sim/types';
import { playerFor, visibilityFor } from '../sim/army-teams';

const directories: string[] = [];
function fixture() {
  const directory = mkdtempSync(resolve(tmpdir(), 'empires-sync-opt-'));
  directories.push(directory);
  return { directory, checkpoint: resolve(directory, 'saved-match.json') };
}
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true });
});

describe('lean snapshot wire codec & bit-packed visibility (#443)', () => {
  it('round-trips arbitrary 0/1 visibility grids through base64 bitset packing and falls back on non-binary values', () => {
    for (const length of [0, 1, 7, 8, 9, 15, 16, 17, 1023, 14_400]) {
      const bits = new Array<number>(length);
      for (let i = 0; i < length; i++) bits[i] = ((i * 37 + 13) % 5 === 0) ? 1 : 0;
      const packed = packBitArray(bits);
      expect(packed).toBeDefined();
      const restored = unpackBitArray(packed!, length);
      expect(restored).toEqual(bits);
    }
    expect(packBitArray([0, 1, 2])).toBeUndefined();
    expect(packBitArray([0, null as unknown as number])).toBeUndefined();
  });

  it('produces byte-for-byte identical JSON when lean options are disabled and dramatically smaller wire payloads when enabled', () => {
    const state = createGame(443, FALLBACK_RULES, undefined, 'windsor');
    for (let i = 0; i < 10; i++) stepGame(state);
    const match = new SharedMatch(state, { map: 'windsor', seed: 443 });
    const rulesJson = JSON.stringify(state.rules);
    const rulesTag = rulesTagOf(state.rules, rulesJson);

    // 1. Full non-lean wire JSON is 100% byte-for-byte identical to native JSON.stringify.
    const fullFast = serializeSnapshotWire(match, state.rules, rulesJson, rulesTag, { lean: false });
    const fullNative = JSON.stringify(match.snapshot());
    expect(fullFast).toBe(fullNative);

    // 2. Checkpoint state serialization (omitRules only) is byte-for-byte identical.
    const { rules: _r, ...noRules } = state;
    const { stateJson } = serializeStateJson(state, state.rules, rulesJson, { omitRules: true });
    expect(stateJson).toBe(JSON.stringify(noRules));

    // 3. Lean same-map resync omits rules + terrain/elevation/landIds + bit-packs visibility.
    const leanResync = serializeSnapshotWire(match, state.rules, rulesJson, rulesTag, {
      lean: true,
      omitRules: true,
      omitStaticMap: true,
    });
    expect(Buffer.byteLength(leanResync)).toBeLessThan(Buffer.byteLength(fullNative) * 0.4);
    const parsed = JSON.parse(leanResync) as Record<string, unknown>;
    expect(parsed.rulesOmitted).toBe(true);
    expect(parsed.staticMapOmitted).toBe(true);
    expect(parsed.packedVisibility).toBeDefined();
    const wireState = parsed.state as Record<string, unknown>;
    expect(wireState.rules).toBeUndefined();
    expect(wireState.terrain).toBeUndefined();
    expect(wireState.elevation).toBeUndefined();
    expect(wireState.landIds).toBeUndefined();
  });

  it('invalidates cached entity/memory chunks and pre-zeroed bit-array scratch on every adversarial mutation (#443)', () => {
    const state = createGame(443, FALLBACK_RULES, undefined, 'windsor');
    for (let i = 0; i < 6; i++) stepGame(state);
    // Ensure >= 64 memory entries so chunked memory serialization executes on both Gaia & building entries.
    const vis1 = visibilityFor(state, 1);
    const trees = state.entities.filter(e => e.kind === 'resource' && e.node === 'tree');
    expect(trees.length).toBeGreaterThanOrEqual(80);
    for (let i = 0; i < 72; i++) {
      const t = trees[i];
      vis1.memory[t.id] = {
        id: t.id, kind: t.kind, owner: t.owner, x: t.position.x, y: t.position.y,
        hp: t.hp, maxHp: t.maxHp, lastSeenAt: state.tick,
        resource: t.resourceKind, node: t.node, amount: t.amount,
      };
    }
    const rulesJson = JSON.stringify(state.rules);
    const assertExact = () => {
      const { rules: _r, ...noRules } = state;
      const got = serializeStateJson(state, state.rules, rulesJson, {
        omitRules: true, omitStaticMap: false, packVisibility: false,
      }).stateJson;
      expect(got).toBe(JSON.stringify(noRules));
    };

    // Warm entity, memory, and bit-array caches.
    assertExact();
    assertExact();

    // 1. Mutate cached resource amount, position, raw key order, extra prop, and prototype.
    const targetTree = trees[40] as unknown as Record<string, unknown>;
    targetTree.amount = 63.5;
    assertExact();
    const savedHp = targetTree.hp;
    delete targetTree.hp;
    targetTree.hp = savedHp; // Raw key insertion order changed!
    assertExact();
    targetTree.note = 'café';
    assertExact();
    delete targetTree.note;
    const savedMaxHp = targetTree.maxHp;
    delete targetTree.maxHp;
    Object.setPrototypeOf(targetTree, { maxHp: savedMaxHp });
    assertExact();
    Object.setPrototypeOf(targetTree, Object.prototype);
    targetTree.maxHp = savedMaxHp;
    assertExact();

    // 2. Mutate cached memory entry lastSeenAt, extra prop, raw key order, undefined value, and prototype.
    const memKey = trees[10].id;
    const memItem = vis1.memory[memKey] as unknown as Record<string, unknown>;
    memItem.lastSeenAt = 9999;
    assertExact();
    memItem.extra = 'π';
    assertExact();
    delete memItem.extra;
    const savedMemX = memItem.x;
    delete memItem.x;
    Object.setPrototypeOf(memItem, { x: savedMemX });
    assertExact();
    Object.setPrototypeOf(memItem, Object.prototype);
    memItem.x = savedMemX;
    (vis1.memory as unknown as Record<string, unknown>)[trees[11].id] = undefined;
    assertExact();
    delete (vis1.memory as unknown as Record<string, unknown>)[trees[11].id];

    // 3. Exercise pre-zeroed bit-array scratch cleanup across mixed, small (<=16),
    //    non-0/1 mid-array bailout, and subsequent all-zero arrays (zero stale byte leaks!).
    const savedExplored = vis1.explored;
    const savedVisible = vis1.visible;
    for (const len of [0, 1, 15, 16, 17, 32, 33, 2048, 2065]) {
      vis1.explored = Array.from({ length: len }, (_, i) => ((i * 7 + 3) % 3 === 0 ? 1 : 0));
      vis1.visible = new Array(len).fill(0);
      assertExact();
      if (len >= 20) {
        const poisoned: unknown[] = new Array(len).fill(1);
        poisoned[len - 2] = 2; // Tail non-0/1 bailout
        vis1.explored = poisoned as number[];
        assertExact();
        const midPoison: unknown[] = new Array(len).fill(1);
        midPoison[10] = 0.5; // Mid-chunk non-0/1 bailout
        vis1.explored = midPoison as number[];
        assertExact();
        // Immediately follow bailout with an all-zero array to prove scratch was cleanly reset!
        vis1.explored = new Array(len).fill(0);
        assertExact();
      }
    }
    vis1.explored = savedExplored;
    vis1.visible = savedVisible;
    addNode(state, 'gold', { x: 15.5, y: 15.5 });
    assertExact();
  });
});

describe('bounded rolling tick history ring buffer (#443)', () => {
  it('retains the last 250 ticks across wrap-around, preserves per-tick settings, and clears on restart', () => {
    const match = new SharedMatch(createGame(443));
    match.humanTwo = true;
    const tc = match.state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;

    expect(match.ticksSince(0, 0)).toEqual([]);
    expect(match.ticksSince(1, 0)).toBeUndefined();
    expect(match.ticksSince(0, 1)).toBeUndefined();

    // Advance 310 ticks (> TICK_HISTORY_LIMIT = 250) with a speed change and command inside the tail window.
    for (let i = 1; i <= 310; i++) {
      if (i === 200) match.settings.speed = 4;
      if (i === 250) {
        match.enqueue(1, { kind: 'train', player: 1, buildingId: tc.id, unit: 'villager' }, () => {});
      }
      if (i === 280) match.settings.speed = 1;
      match.advance();
    }
    expect(match.state.tick).toBe(310);
    expect(match.historyLength).toBe(TICK_HISTORY_LIMIT);

    // Ticks older than 310 - 250 = 60 are outside the rolling window -> undefined (snapshot required).
    expect(match.ticksSince(59, 0)).toBeUndefined();
    expect(match.ticksSince(0, 0)).toBeUndefined();

    // Exact boundary tick 60 -> returns all 250 ticks 61..310 contiguously!
    const fullWindow = match.ticksSince(60, 0)!;
    expect(fullWindow).toHaveLength(TICK_HISTORY_LIMIT);
    expect(fullWindow[0].tick).toBe(61);
    expect(fullWindow.at(-1)!.tick).toBe(310);

    // Verify per-tick settings snapshot did not get overwritten by later speed mutation.
    const t199 = fullWindow.find(t => t.tick === 199)!;
    const t200 = fullWindow.find(t => t.tick === 200)!;
    const t250 = fullWindow.find(t => t.tick === 250)!;
    const t280 = fullWindow.find(t => t.tick === 280)!;
    expect(t199.settings.speed).toBe(2);
    expect(t200.settings.speed).toBe(4);
    expect(t250.commands).toHaveLength(1);
    expect(t280.settings.speed).toBe(1);

    // Current tick -> empty array.
    expect(match.ticksSince(310, 0)).toEqual([]);

    // Restart clears history and advances generation.
    match.restart(444, 'arabia');
    expect(match.historyLength).toBe(0);
    expect(match.ticksSince(310, 0)).toBeUndefined();
    expect(match.ticksSince(0, 1)).toEqual([]);
  });
});

describe('live server lean snapshots, command-log catch-up, and non-blocking saves (#443)', () => {
  async function startHost() {
    const { directory, checkpoint } = fixture();
    const server = await createServer({
      root: directory,
      configFile: false,
      logLevel: 'silent',
      server: { host: '127.0.0.1', port: 0 },
      plugins: [sharedMatchPlugin(directory, checkpoint)],
    });
    await server.listen();
    const address = server.httpServer!.address();
    if (!address || typeof address === 'string') throw new Error('missing HTTP address');
    const sockets: WebSocket[] = [];
    const connect = async (query: string) => {
      const socket = new WebSocket(`ws://127.0.0.1:${address.port}/__match/socket?${query}`);
      sockets.push(socket);
      const packets = new EventEmitter();
      socket.on('message', bytes => {
        const raw = bytes.toString();
        const packet = JSON.parse(raw) as Record<string, unknown>;
        packets.emit(packet.type as string, { packet, rawBytes: Buffer.byteLength(raw) });
      });
      await once(socket, 'open', { signal: AbortSignal.timeout(10_000) });
      const request = async (message: object, response: string) => {
        const next = once(packets, response, { signal: AbortSignal.timeout(10_000) });
        socket.send(JSON.stringify(message));
        return (await next)[0] as { packet: Record<string, unknown>; rawBytes: number };
      };
      return { socket, packets, request };
    };
    const close = async () => {
      for (const s of sockets) s.terminate();
      await server.close();
    };
    return { connect, close, checkpoint, port: address.port };
  }

  it('omits rules and static terrain/elevation on lean same-map resyncs and catches up brief gaps via tiny command replay', async () => {
    const host = await startHost();
    try {
      const p1 = await host.connect('player=1');
      // 1. Initial lean join (no cached rules yet): gets rules + rulesTag + packedVisibility.
      const initial = await p1.request({ type: 'join', version: SHARED_VERSION, lean: true }, 'snapshot');
      expect(initial.packet.rulesOmitted).toBeUndefined();
      expect(initial.packet.staticMapOmitted).toBeUndefined();
      expect(typeof initial.packet.rulesTag).toBe('string');
      expect(initial.packet.packedVisibility).toBeDefined();
      const rulesTag = initial.packet.rulesTag as string;

      // Pause and verify a same-map resync omits rules + terrain/elevation/landIds!
      await p1.request({ type: 'settings', paused: true }, 'settings');
      const resyncSnap = await p1.request({ type: 'resync' }, 'snapshot');
      expect(resyncSnap.packet.rulesOmitted).toBe(true);
      expect(resyncSnap.packet.staticMapOmitted).toBe(true);
      expect(resyncSnap.packet.packedVisibility).toBeDefined();
      const resyncState = resyncSnap.packet.state as Record<string, unknown>;
      expect(resyncState.rules).toBeUndefined();
      expect(resyncState.terrain).toBeUndefined();
      expect(resyncState.elevation).toBeUndefined();
      expect(resyncSnap.rawBytes).toBeLessThan(initial.rawBytes * 0.75);

      // 2. Unpause at 5x, let ~10+ ticks advance, then pause and request command-log catch-up from tick 0!
      const baseTick = (resyncState.tick as number);
      p1.socket.send(JSON.stringify({ type: 'settings', paused: false, speed: 4 }));
      const ticksSeen: number[] = [];
      await new Promise<void>((resolveWait, rejectWait) => {
        const timeout = setTimeout(() => rejectWait(new Error('timed out waiting for ticks')), 5000);
        const onTick = ({ packet }: { packet: Record<string, unknown> }) => {
          ticksSeen.push(packet.tick as number);
          if (ticksSeen.length >= 10) {
            clearTimeout(timeout);
            p1.packets.off('tick', onTick);
            resolveWait();
          }
        };
        p1.packets.on('tick', onTick);
      });
      await p1.request({ type: 'settings', paused: true }, 'settings');

      const catchup = await p1.request({
        type: 'resync',
        fromTick: baseTick,
        generation: 0,
      }, 'catchup');
      const catchupTicks = catchup.packet.ticks as { tick: number }[];
      expect(catchupTicks.length).toBeGreaterThanOrEqual(10);
      expect(catchupTicks[0].tick).toBe(baseTick + 1);
      // Catch-up payload is tiny compared to a full snapshot!
      expect(catchup.rawBytes).toBeLessThan(initial.rawBytes / 20);

      // 3. Reconnect with `resumeFrom` + `rulesTag` receives tiny `catchup` instead of a full snapshot!
      const p1Rejoin = await host.connect('player=1');
      const rejoinReply = await p1Rejoin.request({
        type: 'join',
        version: SHARED_VERSION,
        lean: true,
        rulesTag,
        resumeFrom: {
          tick: baseTick,
          generation: 0,
          matchSeed: resyncState.matchSeed,
          width: resyncState.width,
          height: resyncState.height,
        },
      }, 'catchup');
      expect((rejoinReply.packet.ticks as { tick: number }[]).length).toBe(catchupTicks.length);
      expect(rejoinReply.rawBytes).toBeLessThan(initial.rawBytes / 20);

      // 4. Restart changes generation: lean peer receives rulesOmitted=true (same rules!)
      //    but staticMapOmitted=undefined (new map geometry!).
      const restartSnap = await p1.request({ type: 'restart', map: 'islands', seed: 445 }, 'snapshot');
      expect(restartSnap.packet.rulesOmitted).toBe(true);
      expect(restartSnap.packet.staticMapOmitted).toBeUndefined();
      expect((restartSnap.packet.state as Record<string, unknown>).terrain).toBeDefined();
      expect((restartSnap.packet.state as Record<string, unknown>).elevation).toBeDefined();
    } finally {
      await host.close();
    }
  });

  it('hydrates lean snapshots and recovers tick gaps via catchup inside SharedClient with bit-identical synchronizationHash', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    class MockSocket {
      static OPEN = 1;
      static current: MockSocket;
      readyState = MockSocket.OPEN;
      onopen?: () => void;
      onmessage?: (event: { data: string }) => void;
      sent: Record<string, unknown>[] = [];
      close = vi.fn();
      constructor() { MockSocket.current = this; }
      send(raw: string): void { this.sent.push(JSON.parse(raw)); }
      receiveRaw(raw: string): void { this.onmessage?.({ data: raw }); }
      receive(msg: HostMessage): void { this.onmessage?.({ data: JSON.stringify(msg) }); }
    }
    vi.stubGlobal('location', { href: 'http://localhost/' });
    vi.stubGlobal('WebSocket', MockSocket);
    vi.stubGlobal('MessageChannel', class {
      port1 = { onmessage: undefined as ((event: { data: number }) => void) | undefined };
      port2 = { postMessage: (data: number) => setTimeout(() => this.port1.onmessage?.({ data }), 0) };
    });

    const hostState = createGame(443);
    const match = new SharedMatch(hostState, { map: 'arabia', seed: 443 });
    match.humanTwo = true;
    const rulesJson = JSON.stringify(hostState.rules);
    const rulesTag = rulesTagOf(hostState.rules, rulesJson);

    const client = new SharedClient(2);
    const onSnapshot = vi.fn();
    client.onSnapshot = onSnapshot;
    const connected = client.connect();
    const socket = MockSocket.current;
    socket.onopen?.();
    expect(socket.sent[0]).toEqual({ type: 'join', version: SHARED_VERSION, lean: true });

    // Deliver initial lean snapshot (with rules + packed visibility).
    socket.receiveRaw(serializeSnapshotWire(match, hostState.rules, rulesJson, rulesTag, { lean: true }));
    await connected;
    expect(synchronizationHash(client.state)).toBe(synchronizationHash(match.state));
    expect(checksumState(client.state)).toBe(checksumState(match.state));
    expect(onSnapshot).toHaveBeenCalledWith(client.state, true);

    // Advance 5 ticks on host (including a villager train command), deliver ONLY tick 5 to simulate a tick gap!
    const tc2 = match.state.entities.find(e => e.owner === 2 && e.kind === 'town-center')!;
    match.enqueue(2, { kind: 'train', player: 2, buildingId: tc2.id, unit: 'villager' }, () => {});
    let lastTick!: Extract<HostMessage, { type: 'tick' }>;
    for (let i = 0; i < 5; i++) lastTick = match.advance();

    socket.receive(lastTick); // Gap: expected tick 1, received tick 5!
    const resyncReq = socket.sent.at(-1)!;
    expect(resyncReq).toEqual({ type: 'resync', fromTick: 0, generation: 0 });

    // Host fulfills gap with tiny `catchup` from rolling ring buffer.
    const missed = match.ticksSince(0, 0)!;
    expect(missed).toHaveLength(5);
    socket.receive({ type: 'catchup', generation: 0, fromTick: 0, ticks: missed, settings: { ...match.settings } });
    await vi.advanceTimersByTimeAsync(500);

    expect(client.stats.catchups).toBe(1);
    expect(client.stats.snapshots).toBe(1); // No full snapshot needed!
    expect(client.state.tick).toBe(5);
    expect(synchronizationHash(client.state)).toBe(synchronizationHash(match.state));
    expect(playerFor(client.state, 2).food).toBe(playerFor(match.state, 2).food);

    // Now test same-map lean snapshot resync (rulesOmitted + staticMapOmitted + packedVisibility):
    client.requestResync();
    expect(socket.sent.at(-1)).toEqual({ type: 'resync' });
    socket.receiveRaw(serializeSnapshotWire(match, hostState.rules, rulesJson, rulesTag, {
      lean: true,
      omitRules: true,
      omitStaticMap: true,
    }));
    expect(client.stats.snapshots).toBe(2);
    expect(onSnapshot).toHaveBeenLastCalledWith(client.state, false); // Same map preserved!
    expect(synchronizationHash(client.state)).toBe(synchronizationHash(match.state));
  });

  it('persists checkpoint cleanly on pause and atomic shutdown with 60s active cadence', async () => {
    expect(PERIODIC_SAVE_INTERVAL_MS).toBeGreaterThanOrEqual(60_000);
    const host = await startHost();
    try {
      const p1 = await host.connect('player=1');
      await p1.request({ type: 'join', version: SHARED_VERSION, lean: true }, 'snapshot');
      // Advance a few ticks, then pause -> triggers deferred async periodic save off tick path.
      p1.socket.send(JSON.stringify({ type: 'settings', paused: false, speed: 4 }));
      await once(p1.packets, 'tick', { signal: AbortSignal.timeout(5_000) });
      await p1.request({ type: 'settings', paused: true }, 'settings');
      await new Promise(resolve => setTimeout(resolve, 100));
      const saved = JSON.parse(readFileSync(host.checkpoint, 'utf8')) as { state: { tick: number }; settings: { paused: boolean } };
      expect(saved.state.tick).toBeGreaterThanOrEqual(1);
      expect(saved.settings.paused).toBe(true);
    } finally {
      await host.close();
    }
    // Atomic shutdown checkpoint is valid JSON and marked paused.
    const finalSaved = JSON.parse(readFileSync(host.checkpoint, 'utf8')) as { settings: { paused: boolean } };
    expect(finalSaved.settings.paused).toBe(true);
  });
});
