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
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  BUILDER_OBJECT_IDS,
  decodeCollisionFrame,
  EXPECTED_TOTAL_BYTES as COLLISION_BYTES,
  FRAME_BYTES as COLLISION_FRAME_BYTES,
} from './validate_collision.mjs';
import { EXPECTED_TOTAL_BYTES as INCA_BYTES } from './validate_inca.mjs';
import { EXPECTED_TOTAL_BYTES as RANGED_BYTES } from './validate_ranged.mjs';

export const EXPECTED_BYTES = {
  OEL349ArabiaProbe: 840,
  OEL272Combat: 9680,
  OEL349GatherProbe: 91948,
  OEL349Probe: 20272,
  OEL439CollisionProbe: COLLISION_BYTES,
  OEL322IncaProbe: INCA_BYTES,
  OEL272Ranged: RANGED_BYTES,
};

/** Verified 1920x1200 AoE2:DE menu anchor coordinates (build 188329). */
export const DE_MENU_COORDS_1920x1200 = {
  singlePlayer: [368, 400],
  skirmish: [730, 764],
  p1CivButton: [922, 450],
  civSearchBox: [180, 210],
  civFirstMatchTile: [631, 315],
  civConfirm: [658, 1070],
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

/** Verified 1920x1200 in-game HUD & viewport anchors for hands-free scripts. */
export const DE_INGAME_COORDS_1920x1200 = {
  tcCenter: [960, 560],
  hudGridCol0Row0: [42, 1054],   // Build Economic / House / Barracks
  hudGridCol1Row0: [92, 1054],   // Build Military / Mill
  hudGridCol2Row0: [142, 1054],  // Stop / Mining Camp
};

/** Project an AoE2:DE XS world tile delta (dx, dy) from TC center into
 * 1920x1200 screen pixels. Empirically verified on Steam DE build 188329:
 * +x runs up-right (+HALF_W, -HALF_H) and +y runs down-right (+HALF_W, +HALF_H),
 * with default EGP zoom ≈ 1.0 corresponding to ~88x44 px per half-tile step. */
export function tileDeltaToScreen(dx, dy, geom, zoom = 1.0) {
  const [cx, cy] = scaleCoord(DE_INGAME_COORDS_1920x1200.tcCenter, geom.width, geom.height);
  const scaleX = (geom.width / 1920) * 88 * zoom;
  const scaleY = (geom.height / 1200) * 44 * zoom;
  const px = Math.round(cx + (dx + dy) * scaleX);
  const py = Math.round(cy + (dy - dx) * scaleY);
  const minX = Math.round(geom.width * 0.06);
  const maxX = Math.round(geom.width * 0.94);
  const minY = Math.round(geom.height * 0.08);
  const maxY = Math.round(geom.height * 0.80);
  return [
    Math.max(minX, Math.min(maxX, px)),
    Math.max(minY, Math.min(maxY, py)),
  ];
}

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

async function clickAt(display, wid, coord, geom, afterMs, button = '1') {
  const [x, y] = scaleCoord(coord, geom.width, geom.height);
  try { xdo(['windowactivate', '--sync', wid], display); } catch { /* already focused */ }
  xdo(['mousemove', '--sync', String(x), String(y)], display);
  await sleep(140);
  xdo(['click', button], display);
  await sleep(afterMs);
}

async function clickRaw(display, wid, [x, y], afterMs, button = '1') {
  try { xdo(['windowactivate', '--sync', wid], display); } catch { /* already focused */ }
  xdo(['mousemove', '--sync', String(x), String(y)], display);
  await sleep(100);
  xdo(['click', button], display);
  await sleep(afterMs);
}

async function dragBox(display, wid, fromCoord, toCoord, geom, modKey = null) {
  const [x1, y1] = scaleCoord(fromCoord, geom.width, geom.height);
  const [x2, y2] = scaleCoord(toCoord, geom.width, geom.height);
  try { xdo(['windowactivate', '--sync', wid], display); } catch { /* already focused */ }
  xdo(['mousemove', '--sync', String(x1), String(y1)], display);
  await sleep(80);
  if (modKey) {
    xdo(['keydown', modKey], display);
    await sleep(60);
  }
  xdo(['mousedown', '1'], display);
  for (let step = 1; step <= 4; step += 1) {
    const mx = Math.round(x1 + ((x2 - x1) * step) / 4);
    const my = Math.round(y1 + ((y2 - y1) * step) / 4);
    await sleep(45);
    xdo(['mousemove', '--sync', String(mx), String(my)], display);
  }
  await sleep(60);
  xdo(['mouseup', '1'], display);
  if (modKey) {
    await sleep(60);
    xdo(['keyup', modKey], display);
  }
  await sleep(200);
}

function readLatestCollisionFrame(profileDir, stem) {
  const info = probeXsdatSize(profileDir, stem);
  if (!info || info.bytes < COLLISION_FRAME_BYTES) return null;
  try {
    const buf = readFileSync(info.path);
    const whole = Math.floor(buf.length / COLLISION_FRAME_BYTES);
    if (whole <= 0) return null;
    return { whole, frame: decodeCollisionFrame(buf, whole - 1) };
  } catch {
    return null;
  }
}

/** Closed-loop hands-free in-game choreography for OEL439CollisionProbe:
 *  (a) 4-6 villagers build the same Barracks/House foundation;
 *  (b) 2 Militia walk repeatedly across stationary villagers & local sheep;
 *  (c) 6 villagers gather the same Gold resource pile. */
async function runCollision439Script({ display, wid, geom, profileDir, stem, deadline, isChildExited, shot }) {
  // Wait for frame 0 so the match is live and TC/actor anchors are available.
  let latest = null;
  while (Date.now() < deadline && !isChildExited()) {
    latest = readLatestCollisionFrame(profileDir, stem);
    if (latest && latest.whole >= 1) break;
    await sleep(1000);
  }
  if (!latest || isChildExited()) return;

  await sleep(1200);
  try { xdo(['windowactivate', '--sync', wid], display); } catch { /* ignore */ }
  xdo(['key', 'h'], display);
  await sleep(400);
  // Zoom out smoothly so TC, 6 villagers, 2 militia, 4 sheep, open grass, and
  // 6-7 tile resource clusters all sit cleanly inside the playable viewport.
  const [cx, cy] = scaleCoord(DE_INGAME_COORDS_1920x1200.tcCenter, geom.width, geom.height);
  xdo(['mousemove', '--sync', String(cx), String(cy)], display);
  for (let z = 0; z < 8; z += 1) {
    xdo(['click', '5'], display);
    await sleep(70);
  }
  await sleep(400);
  captureShot(display, shot('03b-game-start'));

  const hud = DE_INGAME_COORDS_1920x1200;
  // ---- Phase (a): place a shared foundation and send all 6 villagers to build it ----
  // Wide-open grass offsets clearly outside the 4x4 Town Center footprint.
  const buildSpots = [
    [1460, 560], [1380, 740], [1380, 290], [500, 720], [500, 300], [1540, 400], [960, 760], [960, 220],
  ];
  const hasActiveFoundation = (cur) => Boolean(
    cur && (
      cur.frame.foundationId >= 0
      || cur.frame.rows.slice(0, 6).some((r) => r.status === 1 && r.targetId >= 0 && BUILDER_OBJECT_IDS.has(r.objectId))
    ),
  );
  const tryPlaceBuilding = async (useAltDrag, menuBtn, bldgBtn) => {
    await dragBox(display, wid, useAltDrag ? [380, 140] : [680, 310], useAltDrag ? [1540, 880] : [1240, 680], geom, useAltDrag ? 'Alt_L' : null);
    for (const spot of buildSpots) {
      if (Date.now() >= deadline || isChildExited()) return false;
      await clickAt(display, wid, menuBtn, geom, 260);
      await clickAt(display, wid, bldgBtn, geom, 260);
      await clickAt(display, wid, spot, geom, 1800);
      const cur = readLatestCollisionFrame(profileDir, stem);
      if (hasActiveFoundation(cur)) return true;
    }
    return false;
  };

  let placed = await tryPlaceBuilding(true, hud.hudGridCol1Row0, hud.hudGridCol0Row0); // Alt+Drag -> Barracks
  if (!placed) {
    xdo(['key', 'Escape'], display);
    await sleep(200);
    placed = await tryPlaceBuilding(true, hud.hudGridCol0Row0, hud.hudGridCol0Row0); // Alt+Drag -> House
  }
  if (!placed) {
    xdo(['key', 'Escape'], display);
    await sleep(200);
    placed = await tryPlaceBuilding(false, hud.hudGridCol0Row0, hud.hudGridCol0Row0); // Tight drag -> House
  }
  await sleep(3000);
  captureShot(display, shot('03c-phase-build'));

  // Wait until seq ~48 so all 6 builders hammer the foundation together.
  while (Date.now() < deadline && !isChildExited()) {
    const cur = readLatestCollisionFrame(profileDir, stem);
    if (cur && cur.whole >= 48) break;
    await sleep(1500);
  }
  if (isChildExited()) return;

  // ---- Phase (b): march the 2 Militia repeatedly through stationary villagers & local sheep ----
  xdo(['key', 'h'], display);
  await sleep(400);
  // Stop villagers cleanly if any are still moving.
  await dragBox(display, wid, [300, 120], [1620, 920], geom, 'Alt_L');
  xdo(['key', 'g'], display);
  await sleep(400);
  captureShot(display, shot('03d-phase-passage'));

  // Normal wide drag selects military (the 2 Militia) preferentially over villagers!
  await dragBox(display, wid, [120, 70], [1800, 950], geom, null);
  // After 8 wheel-down clicks, empirically measured scale is ~54x27 px/half-tile (zoom ≈ 0.61).
  const zoomedOutScale = 0.61;
  let leg = 0;
  while (Date.now() < deadline && !isChildExited()) {
    const cur = readLatestCollisionFrame(profileDir, stem);
    if (cur && cur.whole >= 70) break;
    if (cur && cur.frame.tcX >= 0) {
      const f = cur.frame;
      const vils = f.rows.slice(0, 6).filter((r) => r.status === 1);
      const movers = f.rows.slice(6, 8).filter((r) => r.status === 1);
      const sheep = f.rows.slice(8, 12).filter((r) => r.status === 1);
      const mx = movers.length ? movers.reduce((s, r) => s + r.x, 0) / movers.length : f.tcX;
      const my = movers.length ? movers.reduce((s, r) => s + r.y, 0) / movers.length : f.tcY;
      // Alternate aiming straight past a sheep and straight past a stationary villager.
      const pool = leg % 2 === 0 ? sheep : vils;
      const targetActor = pool.length ? pool[Math.floor(leg / 2) % pool.length] : null;
      if (targetActor) {
        const vx = targetActor.x - mx;
        const vy = targetActor.y - my;
        const vlen = Math.hypot(vx, vy) || 1;
        const destX = targetActor.x + (vx / vlen) * 2.5;
        const destY = targetActor.y + (vy / vlen) * 2.5;
        const screenPt = tileDeltaToScreen(destX - f.tcX, destY - f.tcY, geom, zoomedOutScale);
        await clickRaw(display, wid, screenPt, 3500, '3');
      } else {
        await sleep(2500);
      }
      leg += 1;
    } else {
      await sleep(1500);
    }
  }
  if (isChildExited()) return;

  // ---- Phase (c): task all 6 villagers onto the same Gold resource pile ----
  xdo(['key', 'h'], display);
  await sleep(350);
  // Start Alt+Drag well inside the open playfield (clear of the top-left chat overlay)
  // so the Town Center selected by `h` is cleanly replaced by all 6 villagers.
  await clickAt(display, wid, [220, 140], geom, 180);
  await dragBox(display, wid, [220, 140], [1720, 920], geom, 'Alt_L');
  const attempts = [
    [0.57, -20], [0.57, 0], [0.61, -20], [0.61, 0], [0.53, -15], [0.57, 20], [0.65, 0],
  ];
  for (const [z, dyPx] of attempts) {
    if (Date.now() >= deadline || isChildExited()) break;
    const cur = readLatestCollisionFrame(profileDir, stem);
    if (!cur || cur.frame.tcX < 0 || cur.frame.goldX < 0) break;
    const gx = cur.frame.goldX - cur.frame.tcX;
    const gy = cur.frame.goldY - cur.frame.tcY;
    const [px, py] = tileDeltaToScreen(gx, gy, geom, z);
    await clickRaw(display, wid, [px, Math.max(80, Math.min(940, py + dyPx))], 1500, '3');
    const after = readLatestCollisionFrame(profileDir, stem);
    const targetedVils = after
      ? after.frame.rows.slice(0, 6).filter((r) => r.status === 1 && r.targetId >= 0 && r.targetObjectId === 66).length
      : 0;
    if (targetedVils >= 4) break;
  }
  await sleep(5000);
  captureShot(display, shot('03e-phase-gather'));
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

export function parseArgs(argv) {
  const opts = {
    stem: '',
    profile: '76561197982128763',
    hostRms: '/tmp/opencode/lunaroute-sprint/arabia-flat.rms',
    receiptsDir: resolve(import.meta.dirname, '../../.local/native-telemetry'),
    display: process.env.DISPLAY || ':0',
    expectedBytes: 0,
    timeoutSec: 360,
    screenshotsDir: '',
    script: '',
    p1Civ: '',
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
    else if (a === '--script') opts.script = argv[++i];
    else if (a === '--p1-civ') opts.p1Civ = argv[++i];
    else if (a === '--skip-auto-exit') opts.skipAutoExit = true;
    else if (!a.startsWith('-')) opts.stem = a;
    else throw new Error(`Unknown flag: ${a}`);
  }
  if (!opts.stem) throw new Error('Usage: x11_menu_driver.mjs <probeStem> [--host-rms <path>] [--p1-civ <civ>] [--profile <id>] [--receipts-dir <dir>]');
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

  // 2. Navigate strictly private Single Player -> Skirmish -> optional P1 Civ -> Custom -> <stem>Host -> Start Game.
  await clickAt(opts.display, wid, c.singlePlayer, geom, 1500);
  await clickAt(opts.display, wid, c.skirmish, geom, 2000);
  if (opts.p1Civ) {
    await clickAt(opts.display, wid, c.p1CivButton, geom, 1200);
    await clickAt(opts.display, wid, c.civSearchBox, geom, 300);
    xdo(['type', '--delay', '35', opts.p1Civ], opts.display);
    await sleep(600);
    await clickAt(opts.display, wid, c.civFirstMatchTile, geom, 500);
    await clickAt(opts.display, wid, c.civConfirm, geom, 1000);
  }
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

  // 3. Optional hands-free in-game choreography, then poll until all expected bytes flush.
  const deadline = Date.now() + opts.timeoutSec * 1000;
  if (opts.script === 'collision439' && !childExited) {
    await runCollision439Script({
      display: opts.display,
      wid,
      geom,
      profileDir,
      stem: opts.stem,
      deadline,
      isChildExited: () => childExited,
      shot,
    });
  }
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
