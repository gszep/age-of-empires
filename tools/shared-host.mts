import { createServer } from 'vite';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { sharedMatchPlugin, SharedCheckpointError } from '../src/shared/server.ts';
import { liveHostOptions, LiveHostError } from '../src/shared/live-host.ts';
import { immutableWatch } from './vite-watch.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const releasePath = `${root}release.json`;
function verifyRelease() {
  const release = JSON.parse(readFileSync(releasePath, 'utf8'));
  for (const [path, expected] of Object.entries(release.files)) {
    const hash = createHash('sha256').update(readFileSync(`${root}${path}`)).digest('hex');
    if (hash !== expected) { console.error(`Release file changed: ${path}`); process.exit(78); }
  }
  const dependencyHash = createHash('sha256').update(readFileSync(release.dependencies)).digest('hex');
  if (dependencyHash !== release.files['package-lock.json']) {
    console.error('Release dependencies changed; prepare and verify a new release.'); process.exit(78);
  }
  console.log(`Shared release ${release.fingerprint} (${release.revision})`);
}

export async function startSharedHost(env: NodeJS.ProcessEnv, discover?: Parameters<typeof liveHostOptions>[1]) {
  const pinned = existsSync(releasePath);
  if (pinned) verifyRelease();
  const live = await liveHostOptions(env, discover);
  const checkpoint = env.MATCH_CHECKPOINT ?? (live ? resolve(root, '.local/shared-live-match.json') : undefined);
  const server = await createServer({ root, configFile: `${root}vite.config.ts`,
    ...(pinned ? { cacheDir: `${root}.local/vite-cache` } : {}),
    plugins: [sharedMatchPlugin(root, checkpoint, live)],
    server: { ...(env.MATCH_PORT ? { port: Number(env.MATCH_PORT) } : {}),
      ...(pinned ? { watch: immutableWatch, hmr: false } : {}) },
  });
  try {
    await server.listen();
    return { server, live: !!live };
  } catch (error) {
    await server.close();
    throw error;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { server, live } = await startSharedHost(process.env).catch(error => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(error instanceof SharedCheckpointError || error instanceof LiveHostError ? error.exitCode : 1);
  });
  server.printUrls();
  console.log(live ? 'Shared match hosted here; live player 2 reserved.'
    : 'Shared match hosted here; Artemis joins through its local gateway.');
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, async () => { await server.close(); process.exit(0); });
}
