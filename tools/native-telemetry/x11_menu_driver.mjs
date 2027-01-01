#!/usr/bin/env node
/**
 * Hands-free X11 menu driver for private single-player AoE2:DE XS telemetry
 * captures (#349, #272). Delegates ALL staging, safety guards, VFS overlay
 * cleanup, and receipt archival to `run_private_probe.mjs --execute`.
 *
 * Strictly private single-player only (Single Player -> Skirmish -> Custom RMS).
 * Verified at 1920x1200 X11 (`DISPLAY=:0`) with `xdotool` and ImageMagick `import`.
 */
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export const EXPECTED_BYTES = {
  OEL349ArabiaProbe: 840,
  OEL272Combat: 9680,
  OEL349GatherProbe: 91948,
  OEL349Probe: 20272,
};

/** Verified 1920x1200 AoE2:DE menu anchor coordinates (build 188329). */
export const DE_MENU_COORDS_1920x1200 = {
  singlePlayer: [368, 400],
  skirmish: [730, 764],
  locationButton: [1510, 442],
  mapStyleDropdown: [1375, 272],
  mapStyleCustom: [1350, 365],
  mapSearchBox: [515, 272],
  firstMapTile: [368, 400],
  applyLocation: [950, 1012],
  startGame: [988, 988],
  quitCurrentGame: [960, 468],
  confirmYes: [800, 646],
  returnToMainMenu: [402, 986],
  exitToDesktop: [368, 1074],
  modalOk: [960, 738],
};

export function scaleCoord([x, y], width, height) {
  return [Math.round((x / 1920) * width), Math.round((y / 1200) * height)];
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function xdo(args, display) {
  return execFileSync('xdotool', args, {
    env: { ...process.env, DISPLAY: display },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
}

function getDisplayGeometry(display) {
  const out = xdo(['getdisplaygeometry'], display);
  const [w, h] = out.split(/\s+/).map(Number);
  return { width: w || 1920, height: h || 1200 };
}

function findDeWindow(display) {
  try {
    const out = xdo(['search', '--name', 'Age of Empires II'], display);
    const ids = out.split('\n').map((s) => s.trim()).filter(Boolean);
    for (const id of ids) {
      try {
        const geom = xdo(['getwindowgeometry', '--shell', id], display);
        const w = Number(geom.match(/WIDTH=(\d+)/)?.[1] ?? 0);
        const h = Number(geom.match(/HEIGHT=(\d+)/)?.[1] ?? 0);
        // Skip the small centered splash window; require the real fullscreen game window.
        if (w >= 1000 && h >= 600) return id;
      } catch { /* transient splash window closed */ }
    }
    return null;
  } catch {
    return null;
  }
}

/** Sample RGB at one root-window pixel via ImageMagick `import` + `txt:-`. */
function samplePixelRgb(display, x, y) {
  try {
    const out = execFileSync('import', ['-window', 'root', '-crop', `1x1+${x}+${y}`, '+repage', 'txt:-'], {
      env: { ...process.env, DISPLAY: display },
      encoding: 'utf8',
    });
    const m = out.match(/srgb\((\d+),(\d+),(\d+)\)/i) ?? out.match(/#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})/i);
    if (!m) return null;
    if (out.includes('srgb(')) return [Number(m[1]), Number(m[2]), Number(m[3])];
    return [parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16)];
  } catch {
    return null;
  }
}

function captureShot(display, path) {
  if (!path) return;
  try {
    execFileSync('import', ['-window', 'root', path], {
      env: { ...process.env, DISPLAY: display },
    });
  } catch { /* non-fatal diagnostic screenshot */ }
}

async function clickAt(display, wid, coord, geom, afterMs) {
  const [x, y] = scaleCoord(coord, geom.width, geom.height);
  try { xdo(['windowactivate', '--sync', wid], display); } catch { /* already focused */ }
  xdo(['mousemove', '--sync', String(x), String(y)], display);
  await sleep(160);
  xdo(['click', '1'], display);
  await sleep(afterMs);
}

function probeXsdatSize(profileDir, stem) {
  for (const name of [`${stem}Host.xsdat`, `${stem}.xsdat`]) {
    const p = join(profileDir, 'profile', name);
    if (existsSync(p)) {
      try { return { path: p, bytes: statSync(p).size }; } catch { /* retry */ }
    }
  }
  return null;
}

function parseArgs(argv) {
  const opts = {
    stem: '',
    profile: '76561197982128763',
    hostRms: '/tmp/opencode/lunaroute-sprint/arabia-flat.rms',
    receiptsDir: resolve(import.meta.dirname, '../../.local/native-telemetry'),
    display: process.env.DISPLAY || ':0',
    expectedBytes: 0,
    timeoutSec: 360,
    screenshotsDir: '',
    skipAutoExit: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--profile') opts.profile = argv[++i];
    else if (a === '--host-rms') opts.hostRms = argv[++i];
    else if (a === '--receipts-dir') opts.receiptsDir = argv[++i];
    else if (a === '--display') opts.display = argv[++i];
    else if (a === '--expected-bytes') opts.expectedBytes = Number(argv[++i]);
    else if (a === '--timeout-sec') opts.timeoutSec = Number(argv[++i]);
    else if (a === '--screenshots-dir') opts.screenshotsDir = argv[++i];
    else if (a === '--skip-auto-exit') opts.skipAutoExit = true;
    else if (!a.startsWith('-')) opts.stem = a;
    else throw new Error(`Unknown flag: ${a}`);
  }
  if (!opts.stem) throw new Error('Usage: x11_menu_driver.mjs <probeStem> [--host-rms <path>] [--profile <id>] [--receipts-dir <dir>]');
  if (!opts.expectedBytes) opts.expectedBytes = EXPECTED_BYTES[opts.stem] ?? 0;
  if (!opts.expectedBytes) throw new Error(`Unknown expectedBytes for ${opts.stem}; pass --expected-bytes`);
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const runnerPath = resolve(import.meta.dirname, 'run_private_probe.mjs');
  const gamesRoot = join(
    homedir(),
    '.local/share/Steam/steamapps/compatdata/813780/pfx/drive_c/users/steamuser/Games/Age of Empires 2 DE',
  );
  const profileDir = join(gamesRoot, opts.profile);
  const geom = getDisplayGeometry(opts.display);
  if (opts.screenshotsDir) mkdirSync(opts.screenshotsDir, { recursive: true });
  const shot = (name) => opts.screenshotsDir ? join(opts.screenshotsDir, `${opts.stem}-${name}.png`) : '';

  const runnerArgs = [
    runnerPath, '--execute', '--json',
    '--receipts-dir', opts.receiptsDir,
    '--profile', opts.profile,
    '--host-rms', opts.hostRms,
    opts.stem,
  ];
  const child = spawn(process.execPath, runnerArgs, {
    env: { ...process.env, DISPLAY: opts.display },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => { stdout += d.toString(); });
  child.stderr.on('data', (d) => { stderr += d.toString(); });
  let childExited = false;
  const exitPromise = new Promise((resolveExit) => {
    child.on('close', (code) => { childExited = true; resolveExit(code ?? 1); });
  });

  // 1. Wait for the fullscreen AoE2:DE X11 window (ignoring the small splash window).
  let wid = null;
  const winDeadline = Date.now() + 120_000;
  while (Date.now() < winDeadline && !childExited) {
    wid = findDeWindow(opts.display);
    if (wid) break;
    await sleep(1500);
  }
  if (childExited) {
    const code = await exitPromise;
    console.error('run_private_probe exited early:', code, stderr || stdout);
    process.exit(code || 1);
  }
  if (!wid) throw new Error('Timed out waiting for fullscreen AoE2:DE X11 window');

  // Wait until the Main Menu's red Single Player button is actually rendered
  // (red channel > 70 and red > 2*blue), avoiding premature clicks during intro/fade-in.
  const c = DE_MENU_COORDS_1920x1200;
  const [spX, spY] = scaleCoord(c.singlePlayer, geom.width, geom.height);
  const menuDeadline = Date.now() + 60_000;
  while (Date.now() < menuDeadline && !childExited) {
    const rgb = samplePixelRgb(opts.display, spX, spY);
    if (rgb && rgb[0] >= 70 && rgb[0] > rgb[2] * 2) break;
    await sleep(1000);
  }
  await sleep(1500);
  captureShot(opts.display, shot('01-main-menu'));

  // 2. Navigate strictly private Single Player -> Skirmish -> Custom -> <stem>Host -> Start Game.
  await clickAt(opts.display, wid, c.singlePlayer, geom, 1500);
  await clickAt(opts.display, wid, c.skirmish, geom, 2000);
  await clickAt(opts.display, wid, c.locationButton, geom, 1200);
  await clickAt(opts.display, wid, c.mapStyleDropdown, geom, 800);
  await clickAt(opts.display, wid, c.mapStyleCustom, geom, 1000);

  // Filter Custom maps with the Search box so the first tile is always `<stem>Host`.
  await clickAt(opts.display, wid, c.mapSearchBox, geom, 300);
  xdo(['type', '--delay', '35', `${opts.stem}Host`], opts.display);
  await sleep(800);
  captureShot(opts.display, shot('02-custom-search'));
  await clickAt(opts.display, wid, c.firstMapTile, geom, 600);
  await clickAt(opts.display, wid, c.applyLocation, geom, 900);
  captureShot(opts.display, shot('03-lobby-ready'));
  await clickAt(opts.display, wid, c.startGame, geom, 1500);

  // 3. Poll profile/<stem>Host.xsdat until all expected bytes are written and stable.
  const deadline = Date.now() + opts.timeoutSec * 1000;
  let reached = null;
  while (Date.now() < deadline && !childExited) {
    const info = probeXsdatSize(profileDir, opts.stem);
    if (info && info.bytes >= opts.expectedBytes) {
      reached = info;
      break;
    }
    await sleep(2000);
  }
  await sleep(2000);
  captureShot(opts.display, shot('04-probe-done'));

  // 4. Gracefully quit to desktop so buffered .xsdat flushes cleanly (never SIGKILL).
  if (!opts.skipAutoExit && !childExited) {
    const curWid = findDeWindow(opts.display) ?? wid;
    try { xdo(['windowactivate', '--sync', curWid], opts.display); } catch { /* ignore */ }
    if (!reached) {
      // Dismiss any XS compiler / script modal dialog before opening the F10 menu.
      await clickAt(opts.display, curWid, c.modalOk, geom, 800);
      await clickAt(opts.display, curWid, c.modalOk, geom, 800);
    }
    xdo(['key', 'F10'], opts.display);
    await sleep(1200);
    await clickAt(opts.display, curWid, c.quitCurrentGame, geom, 1200);
    await clickAt(opts.display, curWid, c.confirmYes, geom, 3000);
    await clickAt(opts.display, curWid, c.returnToMainMenu, geom, 2500);
    await clickAt(opts.display, curWid, c.exitToDesktop, geom, 2000);
  }

  const exitCode = await exitPromise;
  if (stdout.trim()) process.stdout.write(stdout);
  if (stderr.trim()) process.stderr.write(stderr);
  if (!reached) {
    console.error(`x11_menu_driver: probe ${opts.stem} did not reach ${opts.expectedBytes} bytes before timeout`);
    process.exit(exitCode || 1);
  }
  process.exit(exitCode);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
