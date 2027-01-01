/**
 * The shared launch for browser smokes: a private Vite server on the script's
 * own port -- fixed, or 0 to ask the OS for a free one -- headless Chrome on
 * SwiftShader, and a page that records its errors. Plain ESM so tsx-run
 * `.mts` smokes and `node`-run `.mjs` ones share it.
 * Script-specific plugins, waits and timeouts stay in each script.
 */
import { existsSync, readFileSync } from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer';
import { createServer } from 'vite';

export const root = fileURLToPath(new URL('../', import.meta.url));

/** Shared dev/service ports that ephemeral browser smokes must never claim. */
const FORBIDDEN_PORTS = new Set([5173, 5174, 5428, 5439, 5442, 5443]);

/**
 * Ask the OS for a free localhost TCP port outside `FORBIDDEN_PORTS`.
 * Vite treats `server.port: 0` as falsy and falls back to 5173, so `startServer`
 * resolves `port: 0` through this probe before passing the port to Vite (#358).
 * @returns {Promise<number>}
 */
export function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createNetServer();
    probe.unref();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      probe.close(error => {
        if (error) reject(error);
        else if (!port || FORBIDDEN_PORTS.has(port)) freePort().then(resolve, reject);
        else resolve(port);
      });
    });
  });
}

// WSL2/CI have no GPU. SwiftShader's WebGPU device dies spontaneously under this
// app, so WebGPU is disabled and three's WebGL2 fallback renders via SwiftShader.
export const chromeArgs = ['--no-sandbox', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--disable-features=WebGPU'];

// Minimal systems (e.g. fresh WSL2) lack Chrome's NSS libraries and may have no
// sudo; `apt-get download libnspr4 libnss3` + `dpkg-deb -x` into this directory
// makes Chrome runnable without root.
const libs = `${homedir()}/.cache/puppeteer/extra-libs/usr/lib/x86_64-linux-gnu`;
export const launchEnv = () => existsSync(libs) ? { ...process.env, LD_LIBRARY_PATH: libs } : process.env;

/** The owned import's manifest, parsed; `base` selects another checkout. */
export const ownedManifest = (base = root) => JSON.parse(readFileSync(`${base}public/imported/aoe2/manifest.json`, 'utf8'));

/**
 * A listening private dev server. Only one tab may attach to it: the debug
 * bridge answers from whichever page replies first.
 * Pass `port: 0` (or omit `port`) to allocate a free OS port safely (#358).
 * @param {{ port?: number, strictPort?: boolean, root?: string } & import('vite').InlineConfig} [options]
 */
export async function startServer({ port = 0, strictPort = true, root: base = root, ...options } = {}) {
  const resolvedPort = port || await freePort();
  const server = await createServer({ root: base, configFile: `${base}vite.config.ts`, logLevel: 'error',
    ...options, server: { host: '127.0.0.1', port: resolvedPort, strictPort } });
  await server.listen();
  return server;
}

/**
 * The port a started server actually listens on. `startServer({ port: 0 })`
 * asks the OS for a free one, so two smokes can run at once and a stray
 * listener left by a killed run can no longer fail the next (#358).
 * @param {import('vite').ViteDevServer} server
 */
export const portOf = (server) => {
  const address = server.httpServer?.address();
  return typeof address === 'object' && address ? address.port : server.config.server.port;
};

/** @param {import('puppeteer').LaunchOptions} [options] */
export const launchBrowser = ({ args = chromeArgs, ...options } = {}) =>
  puppeteer.launch({ headless: true, env: launchEnv(), args, ...options });

/**
 * A new page at the given viewport whose uncaught errors collect in `errors`.
 * @param {import('puppeteer').Browser} browser
 * @param {{ viewport?: import('puppeteer').Viewport }} [options]
 */
export async function newPage(browser, { viewport = { width: 1280, height: 800 } } = {}) {
  const page = await browser.newPage();
  await page.setViewport(viewport);
  /** @type {string[]} */
  const errors = [];
  page.on('pageerror', error => errors.push(String(error)));
  return { page, errors };
}

/** Open-content mode: every owned asset request fails with 404. */
export async function blockImported(page) {
  await page.setRequestInterception(true);
  page.on('request', request => { void (request.url().includes('/imported/') ? request.respond({ status: 404, body: '' }) : request.continue()); });
}
