import { afterEach, describe, expect, it, vi } from 'vitest';
import * as relics from '../sim/relic-placement';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { createServer as createTcpServer } from 'node:net';
import type { Socket } from 'node:net';
import { EventEmitter, once } from 'node:events';
import { WebSocket } from 'ws';
import { createServer } from 'vite';
import { applyCommand, createGame, stepGame } from '../sim/game';
import { checksumState } from '../sim/checksum';
import { synchronizationHash } from './checksum';
import { useLegacyScore } from '../sim/score';
import { useLegacyPacking } from '../sim/packing';
import { entitiesWithGarrison } from '../sim/garrison';
import type { GameState } from '../sim/types';
import { ARABIA_ADDED_TERRAINS, FALLBACK_RULES } from '../sim/data';
import { sharedMatchPlugin, type SharedLiveOptions } from './server';
import { SHARED_CHECKPOINT_VERSION, SHARED_VERSION, type HostMessage } from './protocol';

const directories: string[] = [];
function fixture() {
  const directory = mkdtempSync(resolve(tmpdir(), 'empires-checkpoint-'));
  directories.push(directory);
  return { directory, checkpoint: resolve(directory, 'saved-match.json') };
}
afterEach(() => { for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true }); });

it('carries Regicide/Treason over the real wire, rejects old clients and bad modes, and restores mode after restart/checkpoint', async () => {
  const { directory, checkpoint } = fixture();
  const { rules: ignored, ...state } = createGame(130, FALLBACK_RULES, undefined, 'arabia', 'regicide');
  state.players[1].gold = 900;
  const castle = state.entities.find(e => e.owner === 1 && e.kind === 'castle')!;
  writeFileSync(checkpoint, JSON.stringify({ version: SHARED_CHECKPOINT_VERSION,
    rulesHash: createHash('sha256').update(JSON.stringify(FALLBACK_RULES)).digest('hex'), state,
    settings: { paused: true, speed: 1, generation: 0 }, humanTwo: true, setup: { map: 'arabia', seed: 130, mode: 'regicide' } }));
  for (const restored of [false, true]) {
    const server = await createServer({ root: directory, configFile: false, logLevel: 'silent',
      server: { host: '127.0.0.1', port: 0 }, plugins: [sharedMatchPlugin(directory, checkpoint)] });
    await server.listen();
    const address = server.httpServer!.address();
    if (!address || typeof address === 'string') throw new Error('missing address');
    const socket = new WebSocket(`ws://127.0.0.1:${address.port}/__match/socket?player=1`);
    const packets = new EventEmitter();
    socket.on('message', bytes => { const p = JSON.parse(bytes.toString()); packets.emit(p.type, p); });
    await once(socket, 'open');
    const request = async (message: object, response: string) => {
      const next = once(packets, response, { signal: AbortSignal.timeout(10000) });
      socket.send(JSON.stringify(message)); return (await next)[0];
    };
    try {
      const joined = await request({ type: 'join', version: SHARED_VERSION }, 'snapshot');
      expect(joined.state.mode).toBe('regicide'); expect(joined.setup.mode).toBe('regicide');
      if (restored) {
        expect(joined.setup.map).toBe('islands'); expect(joined.setup.seed).toBe(131);
        expect(joined.setup.populationLimit).toBe(25); expect(joined.state.populationLimit).toBe(25);
        expect(joined.setup.wonderVictory).toBe(true); expect(joined.state.wonderVictory).toBe(true);
        continue;
      }
      socket.send(JSON.stringify({ type: 'command', command: { kind: 'treason', player: 1, castleId: castle.id } }));
      const tick = await request({ type: 'settings', paused: false }, 'tick');
      expect(tick.commands).toContainEqual({ kind: 'treason', player: 1, castleId: castle.id });
      await request({ type: 'settings', paused: true }, 'settings');
      const paid = await request({ type: 'resync' }, 'snapshot');
      expect(paid.state.players[1].gold).toBe(500); expect(paid.state.treasonUntil['1']).toBeGreaterThan(paid.state.tick);
      expect((await request({ type: 'restart', map: 'islands', seed: 131, mode: 'king-hunt' }, 'error')).reason).toContain('Invalid');
      expect((await request({ type: 'restart', map: 'islands', seed: 131, populationLimit: 26 }, 'error')).reason).toContain('Invalid');
      // A genuine late placement exception must not overwrite the live
      // board, generation or checkpoint. The same socket can retry.
      const place = vi.spyOn(relics, 'placeMapRelics');
      try {
        const fail = () => { throw new Error('forced relic placement failure'); };
        const launch = { type: 'restart', map: 'black-forest', seed: 351 };
        place.mockImplementationOnce(fail);
        const refused = await request(launch, 'error');
        expect(refused.reason).toContain('seed 351');
        expect(place).toHaveBeenCalledTimes(1);
        const unchanged = await request({ type: 'resync' }, 'snapshot');
        expect(unchanged.settings).toEqual(paid.settings);
        expect(unchanged.setup).toEqual(paid.setup);
        expect(checksumState(unchanged.state)).toBe(checksumState(paid.state));
        expect(JSON.parse(readFileSync(checkpoint, 'utf8')).setup).toEqual(paid.setup);
        place.mockImplementationOnce(fail);
        const retried = await request({ ...launch, randomSeed: true }, 'snapshot');
        expect(place).toHaveBeenCalledTimes(3);
        expect(retried.setup).toMatchObject({ seed: 352, randomSeed: true });
        expect(retried.settings.generation).toBe(paid.settings.generation + 1);
        expect(JSON.parse(readFileSync(checkpoint, 'utf8')).setup).toEqual(retried.setup);
        expect(retried.state.players[1].autoReseedFarms).toBe(true);
        expect(retried.state.players[2].autoReseedFarms).toBe(true);
        const expectedRetried = createGame(352, FALLBACK_RULES, undefined, 'black-forest');
        expectedRetried.players[1].autoReseedFarms = true;
        expectedRetried.players[2].autoReseedFarms = true;
        expect(checksumState(retried.state)).toBe(checksumState(expectedRetried));
      } finally { place.mockRestore(); }
      const reset = await request({ type: 'restart', map: 'islands', seed: 131, mode: 'regicide', populationLimit: 25, wonderVictory: true }, 'snapshot');
      expect(reset.state.populationLimit).toBe(25); expect(reset.setup.populationLimit).toBe(25);
      expect(reset.state.mode).toBe('regicide'); expect(reset.state.treasonUntil).toBeUndefined();
      expect(reset.state.entities.filter((e: any) => e.kind === 'king')).toHaveLength(2);
      const legacy = new WebSocket(`ws://127.0.0.1:${address.port}/__match/socket?player=2`);
      await once(legacy, 'open');
      const refused = once(legacy, 'message'); const closed = once(legacy, 'close');
      legacy.send(JSON.stringify({ type: 'join', version: SHARED_VERSION - 1 }));
      expect(JSON.parse(String((await refused)[0])).reason).toContain('version mismatch'); await closed;
    } finally { socket.close(); await once(socket, 'close'); await server.close(); }
  }
});

it('rejects v4 simulators while preserving a marker-less v4 checkpoint and its legacy research rules (#293)', async () => {
  const { directory, checkpoint } = fixture();
  const original = createGame(293, undefined, undefined, 'arabia', undefined, undefined, undefined, 0);
  delete original.researchQueueVersion;
  useLegacyScore(original);
  for (const player of Object.values(original.players)) {
    delete player.scoreSpentOnResearch;
    delete player.scoreKilledValue;
  }
  const expectScoreless = (state: GameState) => {
    expect(state).not.toHaveProperty('scoreVersion');
    for (const player of Object.values(state.players)) {
      expect(player).not.toHaveProperty('scoreSpentOnResearch');
      expect(player).not.toHaveProperty('scoreKilledValue');
    }
    for (const entity of entitiesWithGarrison(state.entities)) {
      expect(entity).not.toHaveProperty('scorePaidCost');
      expect(entity).not.toHaveProperty('scoreConverted');
    }
  };
  expectScoreless(original);
  original.tick = 123;
  original.players[1].food = 2000;
  const buildingId = original.entities.find(e => e.owner === 1 && e.kind === 'town-center')!.id;
  expect(applyCommand(original, { kind: 'research', player: 1, buildingId, tech: 'loom' }).ok).toBe(true);
  const { rules, ...state } = original;
  const saved = { version: 4, rulesHash: createHash('sha256').update(JSON.stringify(rules)).digest('hex'), state,
    settings: { speed: 1, paused: true, generation: 7 }, humanTwo: true, setup: { map: 'arabia', seed: 293 } };
  writeFileSync(checkpoint, JSON.stringify(saved));
  // Reopen after the first save as well: only the checkpoint envelope advances
  // to v5, never the old match's state, paid research, setup or rule marker.
  for (const reopen of [false, true]) {
    const beforeStartup = readFileSync(checkpoint, 'utf8');
    const server = await createServer({ root: directory, configFile: false, logLevel: 'silent',
      server: { host: '127.0.0.1', port: 0 }, plugins: [sharedMatchPlugin(directory, checkpoint)] });
    try {
      await server.listen();
      expect(readFileSync(checkpoint, 'utf8')).toBe(beforeStartup);
      const address = server.httpServer!.address();
      if (!address || typeof address === 'string') throw new Error('Missing HTTP address');
      const url = `ws://127.0.0.1:${address.port}/__match/socket?player=1`;
      const config = await fetch(`http://127.0.0.1:${address.port}/__match/config`).then(r => r.json());
      expect(config.version).toBe(SHARED_VERSION);
      if (!reopen) {
        const stale = new WebSocket(url), received: string[] = [];
        stale.on('message', bytes => received.push(JSON.parse(String(bytes)).type));
        await once(stale, 'open', { signal: AbortSignal.timeout(10_000) });
        try {
          const refused = once(stale, 'message', { signal: AbortSignal.timeout(10_000) });
          const closed = once(stale, 'close', { signal: AbortSignal.timeout(10_000) });
          stale.send(JSON.stringify({ type: 'join', version: 4 }));
          expect(JSON.parse(String((await refused)[0]))).toEqual({ type: 'error', reason: 'Match protocol version mismatch' });
          await closed;
          expect(received).toEqual(['error']); // no snapshot/admission
        } finally { stale.terminate(); }
      }
      const client = new WebSocket(url);
      await once(client, 'open', { signal: AbortSignal.timeout(10_000) });
      try {
        const response = once(client, 'message', { signal: AbortSignal.timeout(10_000) });
        client.send(JSON.stringify({ type: 'join', version: SHARED_VERSION }));
        const snapshot = JSON.parse(String((await response)[0]));
        expect(snapshot.type).toBe('snapshot');
        expect(snapshot.state).not.toHaveProperty('researchQueueVersion');
        expect(snapshot.state).not.toHaveProperty('mapgenVersion');
        expectScoreless(snapshot.state);
        expect(checksumState(snapshot.state)).toBe(checksumState(original));
        expect(snapshot.settings).toEqual(saved.settings); expect(snapshot.setup).toEqual(saved.setup);
        const beforeCommand = checksumState(snapshot.state);
        expect(applyCommand(snapshot.state, { kind: 'research', player: 1, buildingId, tech: 'feudal-age' }))
          .toEqual({ ok: false, reason: 'building is already researching' });
        expect(checksumState(snapshot.state)).toBe(beforeCommand);
        // Continue the actual wire-decoded legacy state through completion,
        // not just startup: neither research nor production injects counters.
        const resumed: GameState = snapshot.state;
        const building = resumed.entities.find(e => e.id === buildingId)!;
        const trainedId = resumed.nextId;
        expect(applyCommand(resumed, { kind: 'train', player: 1, buildingId, unit: 'villager' }).ok).toBe(true);
        for (let i = 0; i < 1000 && (building.researching || building.training); i++) stepGame(resumed);
        expect(resumed.players[1].researched).toContain('loom');
        expect(building.researching).toBeUndefined();
        expect(building.training).toBeUndefined();
        expect(resumed.entities.find(e => e.id === trainedId)?.kind).toBe('villager');
        expectScoreless(resumed);
        expectScoreless(JSON.parse(JSON.stringify(resumed)));
      } finally { client.close(); await once(client, 'close'); }
    } finally { await server.close(); }
    expect(JSON.parse(readFileSync(checkpoint, 'utf8'))).toEqual(JSON.parse(JSON.stringify({ ...saved, version: SHARED_CHECKPOINT_VERSION })));
  }
});

it.each([0, 1] as const)('rejects old peers and resumes a v5 checkpoint with Arabia generation %s intact (#305/#118)', async mapgenVersion => {
  const { directory, checkpoint } = fixture();
  const original = createGame(305, undefined, undefined, 'arabia', undefined, undefined, undefined, mapgenVersion);
  delete original.settlementReseedVersion; // pre-#321 v5 checkpoint, not a new match
  const buildingId = original.entities.find(e => e.owner === 1 && e.kind === 'town-center')!.id;
  expect(applyCommand(original, { kind: 'research', player: 1, buildingId, tech: 'loom' })).toEqual({ ok: true });
  expect(applyCommand(original, { kind: 'train', player: 1, buildingId, unit: 'villager' })).toEqual({ ok: true });
  const { rules, ...state } = original;
  const saved = { version: 5, rulesHash: createHash('sha256').update(JSON.stringify(rules)).digest('hex'), state,
    settings: { paused: true, speed: 1, generation: 3 }, humanTwo: true, setup: { map: 'arabia', seed: 305 } };
  const currentRulesHash = saved.rulesHash;
  // Isolate the terrain-only exception with current packing rules. The actual
  // frozen pre-118 hash now also differs in packing and is refused below.
  if (mapgenVersion === 0) {
    const prior = structuredClone(rules);
    for (const row in prior.terrainRestrictions) {
      prior.terrainRestrictions[row] = prior.terrainRestrictions[row].filter(id => !ARABIA_ADDED_TERRAINS.includes(id));
    }
    saved.rulesHash = createHash('sha256').update(JSON.stringify(prior)).digest('hex');
  }
  let bytes = JSON.stringify(saved);
  writeFileSync(checkpoint, bytes);
  expect(SHARED_VERSION).toBeGreaterThan(7);
  expect(SHARED_CHECKPOINT_VERSION).toBe(5);
  for (const reopen of [false, true]) {
    const server = await createServer({ root: directory, configFile: false, logLevel: 'silent',
      server: { host: '127.0.0.1', port: 0 }, plugins: [sharedMatchPlugin(directory, checkpoint)] });
    try {
      await server.listen();
      expect(readFileSync(checkpoint, 'utf8')).toBe(bytes);
      const address = server.httpServer!.address();
      if (!address || typeof address === 'string') throw new Error('Missing HTTP address');
      const url = `ws://127.0.0.1:${address.port}/__match/socket?player=1`;
      if (!reopen) for (const version of [6, 7]) {
        const stale = new WebSocket(url), packets: unknown[] = [];
        stale.on('message', raw => packets.push(JSON.parse(String(raw))));
        try {
          await once(stale, 'open', { signal: AbortSignal.timeout(10_000) });
          const closed = once(stale, 'close', { signal: AbortSignal.timeout(10_000) });
          stale.send(JSON.stringify({ type: 'join', version }));
          await closed;
          expect(packets).toEqual([{ type: 'error', reason: 'Match protocol version mismatch' }]);
        } finally { stale.terminate(); }
      }
      const client = new WebSocket(url);
      try {
        await once(client, 'open', { signal: AbortSignal.timeout(10_000) });
        const response = once(client, 'message', { signal: AbortSignal.timeout(10_000) });
        client.send(JSON.stringify({ type: 'join', version: SHARED_VERSION }));
        const snapshot = JSON.parse(String((await response)[0]));
        expect(snapshot.type).toBe('snapshot');
        expect(snapshot.settings).toEqual(saved.settings);
        expect(snapshot.setup).toEqual(saved.setup);
        expect(checksumState(snapshot.state)).toBe(checksumState(original));
        const expected: GameState = JSON.parse(JSON.stringify(original));
        const resumed: GameState = snapshot.state;
        expect(resumed.mapgenVersion).toBe(mapgenVersion || undefined);
        expect(resumed).not.toHaveProperty('settlementReseedVersion');
        for (let i = 0; i < 600; i++) { stepGame(expected); stepGame(resumed); }
        expect(resumed.players[1].researched).toContain('loom');
        expect(resumed.entities.filter(e => e.owner === 1 && e.kind === 'villager')).toHaveLength(4);
        for (const p of Object.values(resumed.players)) expect(p).not.toHaveProperty('retainedHousing');
        expect(checksumState(resumed)).toBe(checksumState(expected));
      } finally { client.close(); await once(client, 'close'); }
    } finally { await server.close(); }
    // Saving adopts the equivalent terrain-table extension, never upgrades the
    // generated map/marker or any simulation state. Reopen this saved file too.
    bytes = JSON.stringify({ ...saved, rulesHash: currentRulesHash });
    expect(readFileSync(checkpoint, 'utf8')).toBe(bytes);
  }
});

function host(checkpoint: string, port = 0) {
  return spawnSync(process.execPath, [createRequire(import.meta.url).resolve('tsx/cli'), 'tools/shared-host.mts'], {
    env: { ...process.env, MATCH_CHECKPOINT: checkpoint, MATCH_PORT: String(port) },
    encoding: 'utf8', timeout: 20_000,
  });
}

describe('shared host startup failure policy', () => {
  it('preserves an otherwise compatible checkpoint with an unoccupied owner', async () => {
    // Use an empty fixture root: a local imported manifest would make the
    // fallback checkpoint fail the rules hash before reaching seat validation.
    const { directory, checkpoint } = fixture();
    const { rules, ...state } = createGame(42);
    state.entities[0].owner = 3;
    const bytes = JSON.stringify({ version: SHARED_CHECKPOINT_VERSION, state,
      rulesHash: createHash('sha256').update(JSON.stringify(rules)).digest('hex'),
      settings: { paused: true, speed: 1, generation: 0 }, humanTwo: true });
    writeFileSync(checkpoint, bytes);
    await expect(createServer({ root: directory, configFile: false, logLevel: 'silent',
      server: { watch: null, hmr: false }, plugins: [sharedMatchPlugin(directory, checkpoint)] }))
      .rejects.toMatchObject({ exitCode: 78, message: expect.stringContaining('invalid seat reference') });
    expect(readFileSync(checkpoint, 'utf8')).toBe(bytes);
  });

  it.each([false, true])('refuses a pre-calibration packing hash without rewriting the checkpoint (pre-biomes=%s)', preBiomes => {
    const { checkpoint } = fixture();
    const original = createGame(259);
    useLegacyPacking(original);
    const { rules, ...state } = original;
    if (preBiomes) delete state.mapgenVersion;
    const rulesHash = preBiomes ? '6468a1958aed242623b46f3a31b50152f8db42696df2c3bc841a7980cae6da40'
      : createHash('sha256').update(JSON.stringify(rules)).digest('hex');
    expect(rulesHash).not.toBe(createHash('sha256').update(JSON.stringify(FALLBACK_RULES)).digest('hex'));
    const bytes = JSON.stringify({ version: SHARED_CHECKPOINT_VERSION, rulesHash, state,
      settings: { paused: true, speed: 1, generation: 0 }, humanTwo: true });
    writeFileSync(checkpoint, bytes);
    const result = host(checkpoint);
    expect(result.error).toBeUndefined(); expect(result.status).toBe(78);
    expect(result.stderr).toContain('different rules/version');
    expect(readFileSync(checkpoint, 'utf8')).toBe(bytes);
  });

  it.each([
    JSON.stringify({ version: -1, rulesHash: 'old-rules', state: { tick: 123 } }),
    JSON.stringify({ version: SHARED_CHECKPOINT_VERSION, rulesHash: 'old-rules', state: { tick: 123 } }),
    '{interrupted JSON',
  ])('exits without retry status and preserves incompatible checkpoint bytes: %s', bytes => {
    const { checkpoint } = fixture();
    writeFileSync(checkpoint, bytes);
    const result = host(checkpoint);
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(78);
    expect(result.stderr).toContain(checkpoint);
    expect(result.stderr).toContain('Saved match preserved');
    expect(readFileSync(checkpoint, 'utf8')).toBe(bytes);
  });

  it('keeps a transient port conflict retryable', async () => {
    const { checkpoint } = fixture();
    const occupied = createTcpServer();
    await new Promise<void>(resolve => occupied.listen(0, '127.0.0.1', resolve));
    try {
      const address = occupied.address();
      if (!address || typeof address === 'string') throw new Error('Missing TCP address');
      const result = host(checkpoint, address.port);
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('already in use');
    } finally { await new Promise<void>(resolve => occupied.close(() => resolve())); }
  });

  it.each([false, true])('restores a compatible checkpoint without upgrading Siphons/trebuchet policies (legacy=%s)', async legacy => {
    const { directory, checkpoint } = fixture();
    const { rules: ignored, ...state } = createGame(157);
    if (legacy) delete state.siphonsVersion;
    if (legacy) delete state.trebuchetTargetingVersion;
    state.tick = 123;
    const rulesHash = createHash('sha256').update(JSON.stringify(FALLBACK_RULES)).digest('hex');
    const saved = { version: SHARED_CHECKPOINT_VERSION, rulesHash, state,
      settings: { speed: 1, paused: true, generation: 2 }, humanTwo: true, setup: { map: 'arabia', seed: 157 } };
    writeFileSync(checkpoint, JSON.stringify(saved));
    const server = await createServer({ root: directory, configFile: false, logLevel: 'silent',
      server: { host: '127.0.0.1', port: 0 }, plugins: [sharedMatchPlugin(directory, checkpoint)] });
    try {
      await server.listen();
      const address = server.httpServer!.address();
      if (!address || typeof address === 'string') throw new Error('Missing HTTP address');
      const response = await fetch(`http://127.0.0.1:${address.port}/__match/config`);
      expect(await response.json()).toMatchObject({ enabled: true, version: SHARED_VERSION });
    } finally { await server.close(); }
    expect(JSON.parse(readFileSync(checkpoint, 'utf8'))).toEqual(saved);
  });
});

it('compresses real host snapshots but leaves a large command tick plain (#174)', async () => {
  const { directory, checkpoint } = fixture();
  const { rules: ignored, ...state } = createGame(174, FALLBACK_RULES, undefined, 'windsor');
  const settings = { paused: true, speed: 1, generation: 0 };
  writeFileSync(checkpoint, JSON.stringify({ version: SHARED_CHECKPOINT_VERSION,
    rulesHash: createHash('sha256').update(JSON.stringify(FALLBACK_RULES)).digest('hex'),
    state, settings, humanTwo: true, setup: { map: 'windsor', seed: 174 } }));
  const server = await createServer({ root: directory, configFile: false, logLevel: 'silent',
    server: { host: '127.0.0.1', port: 0 }, plugins: [sharedMatchPlugin(directory, checkpoint)] });
  let plain: string | undefined;
  try {
    await server.listen();
    const address = server.httpServer!.address();
    if (!address || typeof address === 'string') throw new Error('missing HTTP address');
    for (const negotiate of [false, true]) {
      const client = new WebSocket(`ws://127.0.0.1:${address.port}/__match/socket?player=1`, { perMessageDeflate: negotiate });
      const packets = new EventEmitter();
      let transport: Socket;
      client.on('upgrade', response => { transport = response.socket; });
      client.on('error', error => packets.emit('error', error));
      client.on('message', bytes => {
        const raw = bytes.toString();
        const message = JSON.parse(raw);
        packets.emit(`packet:${message.type}`, { raw, message, wireAt: transport.bytesRead });
      });
      await once(client, 'open', { signal: AbortSignal.timeout(10_000) });
      try {
        const before = transport!.bytesRead;
        const response = once(packets, 'packet:snapshot', { signal: AbortSignal.timeout(10_000) });
        client.send(JSON.stringify({ type: 'join', version: SHARED_VERSION }));
        const [snapshot] = await response;
        if (!negotiate) plain = snapshot.raw;
        else {
          expect(snapshot.raw).toBe(plain);
          expect(client.extensions).toContain('permessage-deflate');
          expect(snapshot.wireAt - before).toBeLessThan(Buffer.byteLength(snapshot.raw) / 4);
          client.send(JSON.stringify({ type: 'ready' }));
          const worker = state.entities.find(e => e.kind === 'villager' && e.owner === 1)!;
          const nextTick = once(packets, 'packet:tick', { signal: AbortSignal.timeout(10_000) });
          for (let i = 0; i < 50; i++) client.send(JSON.stringify({ type: 'command',
            command: { kind: 'stop', player: 1, entityIds: [worker.id] } }));
          const controlStart = transport!.bytesRead;
          client.send(JSON.stringify({ type: 'settings', paused: false }));
          const [tick] = await nextTick;
          expect(tick.message.commands).toHaveLength(50);
          expect(Buffer.byteLength(tick.raw)).toBeGreaterThan(1024);
          expect(tick.wireAt - controlStart).toBeGreaterThanOrEqual(Buffer.byteLength(tick.raw));
        }
      } finally { client.close(); await once(client, 'close'); }
    }
  } finally { await server.close(); }
});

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
      expect(snap1.state.players[1].autoReseedFarms).toBe(true);
      expect(snap1.state.players[2].autoReseedFarms).toBe(true);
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
      expect(snap2.state.players[1].autoReseedFarms).toBe(true);
      expect(snap2.state.players[2].autoReseedFarms).toBe(true);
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
      expect(restart1.state.players[1].autoReseedFarms).toBe(true);
      expect(restart1.state.players[2].autoReseedFarms).toBe(true);
      expect(restart2.state.players[1].autoReseedFarms).toBe(true);
      expect(restart2.state.players[2].autoReseedFarms).toBe(true);
      expect(synchronizationHash(restart1.state)).toBe(synchronizationHash(restart2.state));
      const expected = createGame(394);
      expected.players[1].autoReseedFarms = true;
      expected.players[2].autoReseedFarms = true;
      expect(synchronizationHash(restart1.state)).toBe(synchronizationHash(expected));
    } finally { await host.close(); }
  });

  it('enables both seats on pristine P2-first join and shares the exact state with later P1', async () => {
    const { directory, checkpoint } = fixture();
    const host = await startServer(directory, checkpoint);
    try {
      const p2 = await host.connect(2);
      const snap2 = await p2.request({ type: 'join', version: SHARED_VERSION }, 'snapshot');
      expect(snap2.state.players[1].autoReseedFarms).toBe(true);
      expect(snap2.state.players[2].autoReseedFarms).toBe(true);
      const paused = p2.wait('settings', s => s.settings.paused);
      p2.send({ type: 'settings', paused: true });
      await paused;

      const p1 = await host.connect(1);
      const snap1 = await p1.request({ type: 'join', version: SHARED_VERSION }, 'snapshot');
      expect(snap1.state.players[1].autoReseedFarms).toBe(true);
      expect(snap1.state.players[2].autoReseedFarms).toBe(true);
      expect(synchronizationHash(snap1.state)).toBe(synchronizationHash(p2.replica!));
    } finally { await host.close(); }
  });

  it('enables only P1 on a pristine live-controller host and after restart, keeping live P2 unset', async () => {
    const { directory, checkpoint } = fixture();
    const host = await startServer(directory, checkpoint, { createStrategy: () => ({ decide: () => [] }) });
    try {
      const p1 = await host.connect(1);
      const snap = await p1.request({ type: 'join', version: SHARED_VERSION }, 'snapshot');
      expect(snap.state.players[1].autoReseedFarms).toBe(true);
      expect(snap.state.players[2].autoReseedFarms).toBeUndefined();
      const reset = await p1.request({ type: 'restart', map: 'arabia', seed: 394 }, 'snapshot');
      expect(reset.state.players[1].autoReseedFarms).toBe(true);
      expect(reset.state.players[2].autoReseedFarms).toBeUndefined();
      const expected = createGame(394);
      expected.players[1].autoReseedFarms = true;
      expect(synchronizationHash(reset.state)).toBe(synchronizationHash(expected));
    } finally { await host.close(); }
  });

  it('persists an explicit opt-out across ticks, rejoin and checkpoint reload', async () => {
    const { directory, checkpoint } = fixture();
    // Seed a fresh human-defaulted state with a completed Mill so P1 can opt out on the wire.
    const initial = createGame(394);
    initial.players[1].autoReseedFarms = true;
    initial.players[2].autoReseedFarms = true;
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
      expect(joined.state.players[1].autoReseedFarms).toBe(true);
      expect(joined.state.players[2].autoReseedFarms).toBe(true);
      p1.send({ type: 'command', command: { kind: 'reseed', player: 1, buildingId: millId, enabled: false } });
      const tick = await p1.wait('tick', t => t.commands.some(c => c.kind === 'reseed'));
      expect(tick.commands).toContainEqual({ kind: 'reseed', player: 1, buildingId: millId, enabled: false });
      await p1.request({ type: 'settings', paused: true }, 'settings');
      const resynced = await p1.request({ type: 'resync' }, 'snapshot');
      expect(resynced.state.players[1].autoReseedFarms).toBe(false);
      expect(resynced.state.players[2].autoReseedFarms).toBe(true);
      // Rejoin on a fresh socket while the server is still up.
      const p1Again = await host1.connect(1);
      const rejoined = await p1Again.request({ type: 'join', version: SHARED_VERSION }, 'snapshot');
      expect(rejoined.state.players[1].autoReseedFarms).toBe(false);
      expect(rejoined.state.players[2].autoReseedFarms).toBe(true);
    } finally { await host1.close(); }

    // Reload from the saved JSON checkpoint on a brand-new server instance.
    const saved = JSON.parse(readFileSync(checkpoint, 'utf8'));
    expect(saved.state.players[1].autoReseedFarms).toBe(false);
    expect(saved.state.players[2].autoReseedFarms).toBe(true);
    const host2 = await startServer(directory, checkpoint);
    try {
      const p1 = await host2.connect(1);
      const reloaded = await p1.request({ type: 'join', version: SHARED_VERSION }, 'snapshot');
      expect(reloaded.state.players[1].autoReseedFarms).toBe(false);
      expect(reloaded.state.players[2].autoReseedFarms).toBe(true);
      const p2 = await host2.connect(2);
      const reloaded2 = await p2.request({ type: 'join', version: SHARED_VERSION }, 'snapshot');
      expect(reloaded2.state.players[1].autoReseedFarms).toBe(false);
      expect(reloaded2.state.players[2].autoReseedFarms).toBe(true);
    } finally { await host2.close(); }
  });

  it.each([
    { label: 'omitted (legacy)', p1: undefined, p2: undefined },
    { label: 'explicitly false', p1: false, p2: false },
    { label: 'mixed false/omitted', p1: false, p2: undefined },
  ])('preserves autoReseedFarms untouched on checkpoint load and pristine P1 handover: $label', async ({ p1: flag1, p2: flag2 }) => {
    const makeState = () => {
      const state = createGame(394);
      if (flag1 !== undefined) state.players[1].autoReseedFarms = flag1;
      if (flag2 !== undefined) state.players[2].autoReseedFarms = flag2;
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
        expect(snap1.state.players[1].autoReseedFarms).toBe(flag1);
        expect(snap1.state.players[2].autoReseedFarms).toBe(flag2);
        expect(checksumState(snap1.state)).toBe(checksumState(original));
        const p2 = await host.connect(2);
        const snap2 = await p2.request({ type: 'join', version: SHARED_VERSION }, 'snapshot');
        expect(snap2.state.players[1].autoReseedFarms).toBe(flag1);
        expect(snap2.state.players[2].autoReseedFarms).toBe(flag2);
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
        expect(snap1.state.players[1].autoReseedFarms).toBe(flag1);
        expect(snap1.state.players[2].autoReseedFarms).toBe(flag2);
        expect(checksumState(snap1.state)).toBe(checksumState(resume));
        const paused = p1.wait('settings', s => s.settings.paused);
        p1.send({ type: 'settings', paused: true });
        await paused;
        const p2 = await host.connect(2);
        const snap2 = await p2.request({ type: 'join', version: SHARED_VERSION }, 'snapshot');
        expect(snap2.state.players[1].autoReseedFarms).toBe(flag1);
        expect(snap2.state.players[2].autoReseedFarms).toBe(flag2);
        expect(p2.replica!.tick).toBe(p1.replica!.tick);
        expect(synchronizationHash(snap2.state)).toBe(synchronizationHash(p1.replica!));
        expect(p1.replayErrors).toEqual([]);
      } finally { await host.close(); }
    }
  });
});
