import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { createServer as createTcpServer } from 'node:net';
import { createServer } from 'vite';
import { createGame } from '../sim/game';
import { useLegacyPacking } from '../sim/packing';
import { FALLBACK_RULES } from '../sim/data';
import { sharedMatchPlugin } from './server';
import { SHARED_CHECKPOINT_VERSION, SHARED_VERSION } from './protocol';

const directories: string[] = [];
function fixture() {
  const directory = mkdtempSync(resolve(tmpdir(), 'empires-checkpoint-'));
  directories.push(directory);
  return { directory, checkpoint: resolve(directory, 'saved-match.json') };
}
afterEach(() => { for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true }); });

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
