import { afterEach, describe, expect, it, vi } from 'vitest';
import * as relics from '../sim/relic-placement';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import type { Socket } from 'node:net';
import { EventEmitter, once } from 'node:events';
import { WebSocket } from 'ws';
import { createServer } from 'vite';
import { applyCommand, createGame, stepGame } from '../sim/game';
import { checksumState } from '../sim/checksum';
import { useLegacyScore } from '../sim/score';
import { entitiesWithGarrison } from '../sim/garrison';
import type { GameState } from '../sim/types';
import { ARABIA_ADDED_TERRAINS, FALLBACK_RULES } from '../sim/data';
import { sharedMatchPlugin } from './server';
import { SharedMatch } from './match';
import { SHARED_CHECKPOINT_VERSION, SHARED_VERSION } from './protocol';
import { occupiedSeats, playerFor, teamOfSeat } from '../sim/army-teams';
import { ARABIA_COOP_3V2_ACCOUNT } from '../sim/battle-account';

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
  playerFor(state, 1).gold = 900;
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
      expect(playerFor(paid.state, 1).gold).toBe(500); expect(paid.state.treasonUntil['1']).toBeGreaterThan(paid.state.tick);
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
        expect(playerFor(retried.state, 1).autoReseedFarms).toBe(true);
        expect(playerFor(retried.state, 2).autoReseedFarms).toBe(true);
        const expectedRetried = createGame(352, FALLBACK_RULES, undefined, 'black-forest');
        playerFor(expectedRetried, 1).autoReseedFarms = true;
        playerFor(expectedRetried, 2).autoReseedFarms = true;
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
  playerFor(original, 1).food = 2000;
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
        expect(playerFor(resumed, 1).researched).toContain('loom');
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
        // Shared building queue (#456) runs Loom (500 ticks) then Villager (500 ticks) serially.
        for (let i = 0; i < 1100; i++) { stepGame(expected); stepGame(resumed); }
        expect(playerFor(resumed, 1).researched).toContain('loom');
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

describe('in-game chat relay (#318)', () => {
  it('delivers all chat with the sender from the socket, refuses team chat without teams, sanitizes and rate-limits, and leaves state, tick commands, hash and checkpoint untouched', async () => {
    const { directory, checkpoint } = fixture();
    const server = await createServer({ root: directory, configFile: false, logLevel: 'silent',
      server: { host: '127.0.0.1', port: 0 }, plugins: [sharedMatchPlugin(directory, checkpoint)] });
    await server.listen();
    const address = server.httpServer!.address();
    if (!address || typeof address === 'string') throw new Error('missing address');
    const sockets: WebSocket[] = [];
    const connect = async (player: 1 | 2) => {
      const socket = new WebSocket(`ws://127.0.0.1:${address.port}/__match/socket?player=${player}`);
      sockets.push(socket);
      const packets = new EventEmitter();
      const chats: Record<string, unknown>[] = [];
      socket.on('message', bytes => {
        const packet = JSON.parse(bytes.toString());
        if (packet.type === 'chat') chats.push(packet.chat);
        packets.emit(packet.type, packet);
      });
      await once(socket, 'open', { signal: AbortSignal.timeout(10_000) });
      const request = async (message: object, response: string) => {
        const next = once(packets, response, { signal: AbortSignal.timeout(10_000) });
        socket.send(JSON.stringify(message));
        return (await next)[0] as Record<string, unknown>;
      };
      return { socket, packets, chats, request };
    };
    try {
      const one = await connect(1);
      const two = await connect(2);
      await one.request({ type: 'join', version: SHARED_VERSION }, 'snapshot');
      await two.request({ type: 'join', version: SHARED_VERSION }, 'snapshot');
      await one.request({ type: 'settings', paused: true }, 'settings');
      const before = (await one.request({ type: 'resync' }, 'snapshot')).state as GameState;
      const checksumBefore = checksumState(before);

      // All chat reaches both players, trimmed, with the socket's own seat.
      const firstOne = once(one.packets, 'chat');
      const firstTwo = once(two.packets, 'chat');
      one.socket.send(JSON.stringify({ type: 'chat', audience: 'all', text: '  gl hf  ' }));
      const echoed = (await firstOne)[0] as Record<string, unknown>;
      expect(echoed.chat).toEqual({ from: 1, audience: 'all', text: 'gl hf' });
      expect(((await firstTwo)[0] as Record<string, unknown>).chat).toEqual(echoed.chat);

      // A legacy household 1v1 has no army marker, so there is no team to hear team chat.
      expect(((await two.request({ type: 'chat', audience: 'team', text: 'secret' }, 'error')).reason as string))
        .toContain('Team chat needs a team match');
      // Unknown audiences and empty text are refused, not relayed.
      expect(((await one.request({ type: 'chat', audience: 'everyone', text: 'hi' }, 'error')).reason as string))
        .toBe('Invalid chat message');
      expect(((await one.request({ type: 'chat', audience: 'all', text: '   ' }, 'error')).reason as string))
        .toBe('Invalid chat message');
      // Oversized text is sanitized at the relay: capped in code points, then relayed.
      const cappedOne = once(one.packets, 'chat');
      const cappedTwo = once(two.packets, 'chat');
      one.socket.send(JSON.stringify({ type: 'chat', audience: 'all', text: 'a'.repeat(250) }));
      expect((((await cappedOne)[0] as Record<string, unknown>).chat as Record<string, unknown>).text)
        .toHaveLength(200);
      expect((((await cappedTwo)[0] as Record<string, unknown>).chat as Record<string, unknown>).text)
        .toHaveLength(200);
      expect(one.chats).toHaveLength(2);
      expect(two.chats).toHaveLength(2);

      // The exchange mutated nothing: same state checksum at the same tick.
      const after = (await one.request({ type: 'resync' }, 'snapshot')).state as GameState;
      expect(after.tick).toBe(before.tick);
      expect(checksumState(after)).toBe(checksumBefore);

      // Chat is rate-limited per socket: a fresh tab gets its five, then is refused.
      const flood = await connect(1);
      await flood.request({ type: 'join', version: SHARED_VERSION }, 'snapshot');
      const floodError = once(flood.packets, 'error');
      for (let i = 0; i < 5; i++) flood.socket.send(JSON.stringify({ type: 'chat', audience: 'all', text: `burst ${i}` }));
      flood.socket.send(JSON.stringify({ type: 'chat', audience: 'all', text: 'one too many' }));
      expect((((await floodError)[0] as Record<string, unknown>).reason as string)).toContain('slow down');
      expect(flood.chats).toHaveLength(5); // the five that passed, echoed back; the sixth never relayed
      expect(flood.chats.every(chat => (chat as Record<string, unknown>).from === 1)).toBe(true);

      // The last player-two socket leaving pauses and saves: chat never reached the checkpoint.
      const pausedByClose = once(one.packets, 'settings');
      two.socket.close();
      await once(two.socket, 'close');
      await pausedByClose;
      const saved = JSON.parse(readFileSync(checkpoint, 'utf8')) as Record<string, unknown>;
      expect(JSON.stringify(saved)).not.toContain('gl hf');
      expect(JSON.stringify(saved)).not.toContain('burst');
      expect(saved.chat).toBeUndefined();

      // Unpausing shows the tick stream never turned chat into a command.
      const nextTick = once(one.packets, 'tick');
      one.socket.send(JSON.stringify({ type: 'settings', paused: false }));
      expect((((await nextTick)[0] as Record<string, unknown>).commands as unknown[])).toEqual([]);
    } finally {
      for (const socket of sockets) { socket.terminate(); }
      await server.close();
    }
  });
});

describe('shared multi-seat 3v2 / 2v3 co-op matches', () => {
  it('lets host Player 1 launch a 5-seat 3v2 co-op match for two humans + 3 AIs, routes team chat/flares, drives AI seats 3-5 only, and survives checkpoint restart', async () => {
    const { directory, checkpoint } = fixture();
    const server = await createServer({ root: directory, configFile: false, logLevel: 'silent',
      server: { host: '127.0.0.1', port: 0 }, plugins: [sharedMatchPlugin(directory, checkpoint)] });
    await server.listen();
    const address = server.httpServer!.address();
    if (!address || typeof address === 'string') throw new Error('missing address');
    const sockets: WebSocket[] = [];
    const connect = async (player: 1 | 2) => {
      const socket = new WebSocket(`ws://127.0.0.1:${address.port}/__match/socket?player=${player}`);
      sockets.push(socket);
      const packets = new EventEmitter();
      socket.on('message', bytes => {
        const packet = JSON.parse(bytes.toString());
        packets.emit(packet.type, packet);
      });
      await once(socket, 'open', { signal: AbortSignal.timeout(10_000) });
      const request = async (message: object, response: string) => {
        const next = once(packets, response, { signal: AbortSignal.timeout(10_000) });
        socket.send(JSON.stringify(message));
        return (await next)[0] as Record<string, unknown>;
      };
      return { socket, packets, request };
    };
    try {
      const one = await connect(1);
      const two = await connect(2);
      await one.request({ type: 'join', version: SHARED_VERSION }, 'snapshot');
      await two.request({ type: 'join', version: SHARED_VERSION }, 'snapshot');

      // Guest (Seat 2) cannot launch a co-op match, and invalid battle accounts fail closed.
      const guestErr = await two.request({ type: 'restart-campaign', account: ARABIA_COOP_3V2_ACCOUNT, difficulty: 'standard' }, 'error');
      expect(guestErr.reason).toContain('Only Player 1');
      const badErr = await one.request({ type: 'restart-campaign', account: { id: 'bad' }, difficulty: 'standard' }, 'error');
      expect(badErr.reason).toContain('Invalid co-op battle account');
      const badPopErr = await one.request({ type: 'restart-campaign', account: ARABIA_COOP_3V2_ACCOUNT, difficulty: 'standard', populationLimit: 999 }, 'error');
      expect(badPopErr.reason).toContain('Invalid population limit');

      // Host launches 5-seat 3v2 (Team 1: seats 1, 2, 3; Team 2: seats 4, 5) with explicit populationLimit.
      const snapOneP = once(one.packets, 'snapshot', { signal: AbortSignal.timeout(15_000) });
      const snapTwoP = once(two.packets, 'snapshot', { signal: AbortSignal.timeout(15_000) });
      one.socket.send(JSON.stringify({ type: 'restart-campaign', account: ARABIA_COOP_3V2_ACCOUNT, difficulty: 'standard', populationLimit: 300 }));
      const snapOne = (await snapOneP)[0] as { state: GameState; setup?: { populationLimit?: number } };
      const snapTwo = (await snapTwoP)[0] as { state: GameState; setup?: { populationLimit?: number } };
      expect(snapOne.state.populationLimit).toBe(300);
      expect(snapTwo.state.populationLimit).toBe(300);
      expect(snapOne.setup?.populationLimit).toBe(300);
      expect(occupiedSeats(snapOne.state)).toEqual([1, 2, 3, 4, 5]);
      expect(occupiedSeats(snapTwo.state)).toEqual([1, 2, 3, 4, 5]);
      expect([1, 2, 3].map(s => teamOfSeat(snapOne.state, s as 1 | 2 | 3))).toEqual([1, 1, 1]);
      expect([4, 5].map(s => teamOfSeat(snapOne.state, s as 4 | 5))).toEqual([2, 2]);
      expect(playerFor(snapOne.state, 1).autoReseedFarms).toBe(true);
      expect(playerFor(snapOne.state, 2).autoReseedFarms).toBe(true);

      // Team chat and allied flares both deliver between Seat 1 and Seat 2.
      const teamChatTwo = once(two.packets, 'chat', { signal: AbortSignal.timeout(10_000) });
      one.socket.send(JSON.stringify({ type: 'chat', audience: 'team', text: 'pushing west with seat 3' }));
      expect(((await teamChatTwo)[0] as { chat: unknown }).chat)
        .toEqual({ from: 1, audience: 'team', text: 'pushing west with seat 3' });

      const flareTwo = once(two.packets, 'flare', { signal: AbortSignal.timeout(10_000) });
      one.socket.send(JSON.stringify({ type: 'flare', x: 12.5, y: 18.5 }));
      expect((await flareTwo)[0]).toMatchObject({ type: 'flare', player: 1, x: 12.5, y: 18.5 });

      // Disconnect both sockets to flush checkpoint, then verify reload restores all 5 seats cleanly.
      one.socket.close();
      two.socket.close();
      await Promise.all([once(one.socket, 'close'), once(two.socket, 'close')]);
    } finally {
      for (const socket of sockets) socket.terminate();
      await server.close();
    }

    // Reopen server from saved 5-seat checkpoint and confirm seats 1..5 survive intact.
    const restarted = await createServer({ root: directory, configFile: false, logLevel: 'silent',
      server: { host: '127.0.0.1', port: 0 }, plugins: [sharedMatchPlugin(directory, checkpoint)] });
    await restarted.listen();
    const addr2 = restarted.httpServer!.address();
    if (!addr2 || typeof addr2 === 'string') throw new Error('missing restarted address');
    const rejoin = new WebSocket(`ws://127.0.0.1:${addr2.port}/__match/socket?player=1`);
    try {
      const packets = new EventEmitter();
      rejoin.on('message', bytes => { const p = JSON.parse(bytes.toString()); packets.emit(p.type, p); });
      await once(rejoin, 'open', { signal: AbortSignal.timeout(10_000) });
      const snapP = once(packets, 'snapshot', { signal: AbortSignal.timeout(10_000) });
      rejoin.send(JSON.stringify({ type: 'join', version: SHARED_VERSION }));
      const restored = ((await snapP)[0] as { state: GameState }).state;
      expect(occupiedSeats(restored)).toEqual([1, 2, 3, 4, 5]);
    } finally {
      rejoin.terminate();
      await restarted.close();
    }

    // Directly prove SharedMatch.advance() drives AI on seats 3, 4, 5 and never steals human seats 1 or 2.
    const match = new SharedMatch(createGame(7, FALLBACK_RULES));
    match.humanTwo = true;
    match.restartCampaign(ARABIA_COOP_3V2_ACCOUNT, 'standard', 325);
    const acted = new Set<number>();
    for (let i = 0; i < 40; i++) {
      const tick = match.advance();
      if (tick.type === 'tick') {
        for (const cmd of tick.commands) acted.add(cmd.player);
      }
    }
    expect(acted.has(1)).toBe(false);
    expect(acted.has(2)).toBe(false);
    expect(acted.has(3)).toBe(true);
    expect(acted.has(4)).toBe(true);
    expect(acted.has(5)).toBe(true);
  });
});
