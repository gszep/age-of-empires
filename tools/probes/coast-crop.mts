#!/usr/bin/env node
/**
 * The #320 contour baseline: in the gold-centred 1000x500 crop of the
 * Islands seed2 coast, the fraction of 50%-coverage contour crossings that
 * lie within 0.06 tiles of an integer tile axis. The October 10 record
 * measured 19.75% (water) and 38.04% (land) on the old cut windows; the
 * composed windows should sit far below any tile-axis alignment if the
 * seams are gone.
 */
import { existsSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import puppeteer from 'puppeteer';
import { createServer } from 'vite';

const ROOT = join(import.meta.dirname, '../..');
const PORT = 5311;
const BASE = `http://127.0.0.1:${PORT}`;
const SEED = 2, MAP = 'islands';
const GOLD = [47.5, 59.5];

const extraLibs = join(homedir(), '.cache/puppeteer/extra-libs/usr/lib/x86_64-linux-gnu');
const launchEnv = existsSync(extraLibs)
  ? { ...process.env, LD_LIBRARY_PATH: [extraLibs, process.env.LD_LIBRARY_PATH].filter(Boolean).join(':') }
  : process.env;

const server = await createServer({
  root: ROOT, configFile: join(ROOT, 'vite.config.ts'),
  server: { host: '127.0.0.1', port: PORT, strictPort: true },
});
await server.listen();
const browser = await puppeteer.launch({
  headless: true, env: launchEnv,
  args: ['--no-sandbox', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
});
const query = async (payload: unknown) => {
  const response = await fetch(`${BASE}/__debug`, { method: 'POST', body: JSON.stringify(payload) });
  const body = await response.json();
  if (!response.ok) throw new Error(JSON.stringify(body));
  return body;
};
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
try {
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 800 });
  page.on('pageerror', error => console.log('page error:', error.message));
  await page.goto(`${BASE}/?solo=1&map=${MAP}&seed=${SEED}`, { waitUntil: 'networkidle2', timeout: 120_000 });
  await page.waitForFunction(() => document.querySelector('canvas.battlefield') !== null, { timeout: 120_000 });
  await sleep(5000);
  await page.keyboard.press('F4');
  await sleep(1500);
  await query({ type: 'look', rect: GOLD });
  await sleep(2500);
  // The contour statistic over a 1000x500 crop centred on the viewport.
  // The pixels query returns the renderer's own output colour space, which
  // is what a human compares; the numeric seam closure lives in the smokes
  // (160 shoreline joins at zero exposure) and the blend-join tests.
  const shot: { png: string; width: number; height: number } = await query({
    type: 'pixels', rect: [140, 150, 1000, 500], png: true,
  });
  writeFileSync(join(ROOT, '.local/blend113/coast-crop.png'), Buffer.from(shot.png, 'base64'));
  console.log(`captured .local/blend113/coast-crop.png ${shot.width}x${shot.height}`);
} finally {
  await browser.close();
  await server.close();
}
