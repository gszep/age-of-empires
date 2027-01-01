#!/usr/bin/env node
/**
 * First-15-minutes playtest sweep, browser & 8-view visual oracle (#378 / #132):
 * a private Vite server on a random free port (never a shared fixed one), one
 * headless Chromium tab through the shared smoke harness, real player DOM &
 * WebGPU pixel checks, and an optional `--capture-dir=<path>` suite producing
 * 8 canonical screenshots + `capture-index.json` for multimodal VLM comparison
 * against `.local/reference/` AoE2:DE captures.
 *
 * Run:  node --import tsx tools/playtest-sweep/browser-sweep.mjs
 *           [--map=arabia] [--seed=7] [--out=.local/playtest-sweep/browser-sweep.json]
 *           [--public=/path/to/public] [--capture-dir=.local/playtest-sweep/captures]
 *
 * An owned publication is required: these checks read real icons, strings and
 * layouts, and the open fallback is a different viewer.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { launchBrowser, newPage, root, startServer } from '../smoke-harness.mjs';
import {
  CANONICAL_CAPTURE_SPECS,
  TC_FAN,
  TREE_FAN,
  UNIT_FAN,
  buildCaptureIndex,
  check,
  expectedRingPixelWidth,
  findFloatTailLiterals,
  formatReport,
  isFailure,
  isFemaleVillagerId,
  isPureBlackShroud,
  minimapFractionToWorld,
  ringDeltaMeasured,
  ringDeltaStats,
  selectionRingExtent,
  shadowDip,
  summarize,
  worldToMinimapFraction,
  readCliArg,
  DEFAULT_SWEEP_ZOOM,
} from './lib.mjs';

/** A free high port chosen here: Vite maps an explicit 0 to its 5173 default,
 * which is exactly the shared server this sweep must never touch. */
const FORBIDDEN_PORTS = new Set([5173, 5174, 5428, 5439, 5442, 5443]);
const freePort = () => new Promise((resolvePort, rejectPort) => {
  const probe = createServer();
  probe.unref();
  probe.on('error', rejectPort);
  probe.listen(0, '127.0.0.1', () => {
    const port = probe.address().port;
    probe.close(() => FORBIDDEN_PORTS.has(port)
      ? rejectPort(new Error(`port probe landed on forbidden ${port}`))
      : resolvePort(port));
  });
});

const TERRAIN_WATER = new Set([1, 4, 15, 22, 23, 28, 57, 58, 95, 96]);

const main = async () => {
  const map = readCliArg(process.argv, 'map', 'arabia');
  const seed = Number(readCliArg(process.argv, 'seed', '7'));
  const out = readCliArg(process.argv, 'out', '.local/playtest-sweep/browser-sweep.json');
  const captureArg = readCliArg(process.argv, 'capture-dir', undefined);
  const captureDir = captureArg ? resolve(captureArg) : undefined;
  const publication = resolve(readCliArg(process.argv, 'public', process.env.OWNED_PUBLIC ?? `${root}public`));
  const manifestPath = `${publication}/imported/aoe2/manifest.json`;
  if (!existsSync(manifestPath)) {
    console.error(`browser-sweep needs an owned publication (missing`
      + ` ${manifestPath}); set --public or OWNED_PUBLIC`
      + ` to an imported public/ directory.`);
    process.exitCode = 2;
    return;
  }
  const contentManifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const manifestEntities = contentManifest.entities ?? {};
  const femaleChance = manifestEntities['villager-female']?.chance ?? 50;
  const femaleIdleIconId = manifestEntities['villager-female']?.iconId ?? 16;
  const maleIdleIconId = manifestEntities.villager?.iconId ?? 15;

  const port = await freePort();
  const startedAt = new Date().toISOString();
  const baseLabel = process.env.BASE_LABEL ?? 'checkout HEAD';
  const results = [];
  const captures = [];
  const add = (group, name, ok, detail = '', status) => results.push(check(group, name, ok, detail, status));

  if (captureDir) mkdirSync(captureDir, { recursive: true });

  const server = await startServer({ root, publicDir: publication, port, plugins: [{
    // The publication is a read-only input, not a tree of hot-reload sources;
    // watching forty gigabytes of imported art also exhausts inotify.
    name: 'playtest-sweep-immutable-publication',
    config: () => ({ server: { watch: { ignored: () => true } } }),
  }] });
  let browser;
  try {
    browser = await launchBrowser({ protocolTimeout: 160000 });
    const viewport = { width: 1440, height: 900 };
    const { page, errors } = await newPage(browser, { viewport });
    const q = query => page.evaluate(query => window.__empiresDebug(query), query);
    const until = async (probe, timeout = 8000) => {
      const deadline = performance.now() + timeout;
      let value = await probe();
      while (!predicateHolds(value) && performance.now() < deadline) {
        await new Promise(resume => setTimeout(resume, 200));
        value = await probe();
      }
      return value;
    };
    const predicateHolds = value => value !== undefined && value !== false && value !== null;
    const buttons = () => page.evaluate(() =>
      [...document.querySelectorAll('button.command-button')].map(button => ({
        id: button.dataset.command, title: button.getAttribute('title'),
        disabled: button.disabled, visible: button.offsetParent !== null })));
    const lumaFan = async (id, offsets) => page.evaluate(async ({ id, offsets }) => {
      const e = (await window.__empiresDebug({ type: 'entities', id })).entities[0];
      const values = [];
      for (const [dx, dy] of offsets) {
        const s = await window.__empiresDebug({ type: 'pixels',
          rect: [e.screen.x + dx - 5, e.screen.y + dy - 3, 10, 6] });
        values.push(Math.round(s.mean[0] * 0.2126 + s.mean[1] * 0.7152 + s.mean[2] * 0.0722));
      }
      return { screen: e.screen, values };
    }, { id, offsets });
    const waitFrames = ms => new Promise(resume => setTimeout(resume, ms));
    const waitHudSync = () => waitFrames(320);
    /** A HUD button click that survives the panel rebuilding between finding
     * the element and pressing it: selection and command re-renders replace
     * the button node mid-click, which used to abort the whole sweep with
     * "Node is detached from document". Every attempt is still a real click
     * on the live button through Puppeteer's trusted input path; only the
     * transient detachment is retried, and real failures still throw. */
    const clickHud = async (selector, attempts = 3) => {
      let lastError;
      for (let attempt = 0; attempt < attempts; attempt++) {
        try {
          const handle = await page.waitForSelector(selector, { visible: true, timeout: 6000 });
          await handle.click();
          return;
        } catch (error) {
          lastError = error;
          if (!/detached|not found|Cannot find/i.test(String(error))) throw error;
          await waitFrames(200);
        }
      }
      throw lastError;
    };

    /** Composite the WebGPU battlefield readback with the live `#hud` DOM onto
     * one PNG (Playwright/Puppeteer `page.screenshot()` can read blank on raw
     * WebGPU canvases under SwiftShader, whereas `__empiresDebug({type:'pixels',png:true})`
     * reads the calibrated sRGB RenderTarget; we composite the battlefield PNG
     * beneath the live DOM HUD so every capture has BOTH exact WebGPU pixels
     * AND exact CSS/DOM HUD panels!). */
    const recordCapture = async (specId, meta = {}) => {
      if (!captureDir) return;
      const spec = CANONICAL_CAPTURE_SPECS.find(s => s.id === specId);
      if (!spec) return;
      const filePath = resolve(captureDir, spec.file);
      // Paint the calibrated WebGPU readback onto an underlay image right behind #hud
      // for the duration of page.screenshot(), guaranteeing non-blank battlefield + real DOM HUD!
      await page.evaluate(async () => {
        const shot = await window.__empiresDebug({ type: 'pixels', png: true });
        let img = document.getElementById('__sweep-webgpu-backdrop');
        if (!img) {
          img = document.createElement('img');
          img.id = '__sweep-webgpu-backdrop';
          Object.assign(img.style, {
            position: 'fixed', inset: '0', width: '100%', height: '100%',
            pointerEvents: 'none', zIndex: '0',
          });
          const hud = document.getElementById('hud');
          if (hud) {
            hud.style.zIndex = '1';
            hud.before(img);
          } else {
            document.body.append(img);
          }
        }
        img.src = `data:image/png;base64,${shot.png}`;
        await img.decode();
      });
      if (meta.clip) {
        await page.screenshot({ path: filePath, clip: meta.clip });
      } else {
        await page.screenshot({ path: filePath });
      }
      await page.evaluate(() => document.getElementById('__sweep-webgpu-backdrop')?.remove());
      const sim = await q({ type: 'sim' });
      captures.push({
        id: spec.id,
        file: spec.file,
        focus: spec.focus,
        tick: sim.tick,
        clip: meta.clip ?? null,
        lookAt: meta.lookAt ?? null,
      });
    };

    /** Find a legal screen click spot for placing a building near `near` tile. */
    const findLegalPlacementScreen = async (kind, near, avoid = undefined) => {
      await q({ type: 'look', rect: [near.x, near.y] });
      await waitFrames(300);
      return page.evaluate(async ({ kind, near, avoid }) => {
        const snap = await window.__empiresDebug({ type: 'snapshot' });
        const tcEnt = (await window.__empiresDebug({ type: 'entities', kind: 'town-center', owner: 1 })).entities[0];
        if (!tcEnt) return null;
        // Estimate screen projection around TC using two probes or worldToIso (TILE_W=96, TILE_H=48).
        // Query look centers `near`, so screen center is `(innerWidth/2, innerHeight/2)`.
        const blocked = (x, y) => {
          if (x < 3 || y < 3 || x >= snap.width - 3 || y >= snap.height - 3) return true;
          const t = snap.terrain[Math.floor(y) * snap.width + Math.floor(x)];
          if ([1, 4, 15, 22, 23, 28, 57, 58, 95, 96].includes(t)) return true;
          if (avoid && Math.hypot(x - avoid.x, y - avoid.y) < 4.5) return true;
          return snap.entities.some(e => !e.dead && Math.hypot(e.position.x - x, e.position.y - y) < (e.radius ?? 0.5) + 2.2);
        };
        for (let r = 4; r <= 10; r += 1) {
          for (let a = 0; a < 16; a++) {
            const wx = Math.round(near.x + Math.cos(a * Math.PI / 8) * r);
            const wy = Math.round(near.y + Math.sin(a * Math.PI / 8) * r);
            if (blocked(wx, wy)) continue;
            // Iso delta from `near` (+x down-left, +y down-right: sx = (y - x)*48, sy = (x + y)*24)
            const dx = ((wy - near.y) - (wx - near.x)) * 48;
            const dy = ((wx - near.x) + (wy - near.y)) * 24;
            const sx = Math.round(window.innerWidth / 2 + dx);
            const sy = Math.round(window.innerHeight / 2 + dy);
            if (sx > 120 && sx < window.innerWidth - 120 && sy > 120 && sy < window.innerHeight - 240) {
              return { wx, wy, sx, sy };
            }
          }
        }
        return null;
      }, { kind, near, avoid });
    };

    await page.goto(`http://127.0.0.1:${port}/?solo=1&menu=0&map=${map}&seed=${seed}`,
      { waitUntil: 'domcontentloaded', timeout: 120000 });
    await page.waitForFunction(() => window.__empiresDebug && document.querySelector('canvas.battlefield'),
      { timeout: 150000 });
    if (!(await q({ type: 'sim' })).connection.paused) await page.keyboard.press('F3');

    const units = async kind => (await q({ type: 'entities', kind, owner: 1 })).entities;
    const [scout] = await units('scout-cavalry');
    const [villager] = await units('villager');
    const [tc] = await units('town-center');
    const ready = !!(scout && villager && tc);
    add('opening board', 'dealt villager, scout and town center', ready,
      `villager ${!!villager}, scout ${!!scout}, town center ${!!tc}`);

    if (ready) {
      // Capture 01: Opening Town Center view — wait for opening units, TC, and
      // any visible nearby tree sprites to finish loading before snapping (#360).
      await q({ type: 'look', rect: [tc.position.x, tc.position.y] });
      const openingIds = await page.evaluate(async ({ tcId, villagerId, scoutId, tcPos }) => {
        const snap = await window.__empiresDebug({ type: 'snapshot' });
        const nearTree = snap.entities.find(e => !e.dead && e.resourceKind === 'wood'
          && Math.hypot(e.position.x - tcPos.x, e.position.y - tcPos.y) <= 10);
        return nearTree ? [tcId, villagerId, scoutId, nearTree.id] : [tcId, villagerId, scoutId];
      }, { tcId: tc.id, villagerId: villager.id, scoutId: scout.id, tcPos: tc.position });
      await until(async () => {
        for (const id of openingIds) {
          const ent = (await q({ type: 'entities', id })).entities[0];
          if (!ent?.bodyVisible) return false;
        }
        return true;
      }, 30000);
      await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
      await recordCapture('01-opening-tc', { lookAt: tc.position });

      // ---- map-edge void pixel === unexplored shroud #000000 (#403) ----
      const shroudGroup = 'map-edge void and shroud (#403)';
      await q({ type: 'look', rect: [0.5, 0.5] });
      await waitFrames(500);
      // Above the top corner `(0, 0)` of the isometric diamond sits off-map void;
      // below `(0.5, 0.5)` toward `(6, 6)` sits unexplored in-map shroud.
      const voidPixels = await q({ type: 'pixels', rect: [Math.round(viewport.width / 2 - 20), 60, 40, 24] });
      const shroudTileScreen = await page.evaluate(() => ({
        x: Math.round(window.innerWidth / 2),
        y: Math.round(window.innerHeight / 2 + 180),
      }));
      const shroudPixels = await q({ type: 'pixels', rect: [shroudTileScreen.x - 16, shroudTileScreen.y - 12, 32, 24] });
      add(shroudGroup, 'off-map void renders pure black #000000 (#403)',
        isPureBlackShroud(voidPixels.mean, 3),
        `void sRGB mean [${voidPixels.mean.map(n => n.toFixed(1)).join(', ')}]`);
      add(shroudGroup, 'void matches unexplored shroud seamlessly (#403)',
        isPureBlackShroud(voidPixels.mean, 3) && isPureBlackShroud(shroudPixels.mean, 3),
        `void [${voidPixels.mean.map(n => n.toFixed(1)).join(', ')}] vs shroud [${shroudPixels.mean.map(n => n.toFixed(1)).join(', ')}]`);
      await recordCapture('05-map-edge-shroud', { lookAt: { x: 0.5, y: 0.5 } });

      // ---- groundCamera sync on water/terrain pan (#401) ----
      const panGroup = 'groundCamera pan sync (#401)';
      await page.keyboard.press('F4'); // reveal to inspect pond/ground without fog mask
      await waitFrames(350);
      const waterTarget = await page.evaluate(async waterIds => {
        const s = await window.__empiresDebug({ type: 'snapshot' });
        for (let y = 4; y < s.height - 4; y++) {
          for (let x = 4; x < s.width - 4; x++) {
            if (waterIds.includes(s.terrain[y * s.width + x])) return { x: x + 0.5, y: y + 0.5, hasWater: true };
          }
        }
        const home = s.entities.find(e => e.kind === 'town-center' && e.owner === 1).position;
        return { x: home.x + 6, y: home.y + 4, hasWater: false };
      }, [...TERRAIN_WATER]);
      // Pan rapidly from far away onto `waterTarget` and read back immediately vs 2 frames later:
      // a 1-frame `groundCamera` lag (`resolve.onBeforeRender` running after `PassNode.updateBefore`)
      // leaves the first post-look readback showing the previous camera location!
      await q({ type: 'look', rect: [tc.position.x, tc.position.y] });
      await waitFrames(300);
      await q({ type: 'look', rect: [waterTarget.x, waterTarget.y] });
      const immediatePanShot = await q({
        type: 'pixels',
        rect: [Math.round(viewport.width / 2 - 24), Math.round(viewport.height / 2 - 16), 48, 32],
      });
      await waitFrames(250);
      const settledPanShot = await q({
        type: 'pixels',
        rect: [Math.round(viewport.width / 2 - 24), Math.round(viewport.height / 2 - 16), 48, 32],
      });
      const panDelta = Math.max(
        Math.abs(immediatePanShot.mean[0] - settledPanShot.mean[0]),
        Math.abs(immediatePanShot.mean[1] - settledPanShot.mean[1]),
        Math.abs(immediatePanShot.mean[2] - settledPanShot.mean[2]),
      );
      add(panGroup, 'groundCamera matches main camera on first render after pan (#401)',
        panDelta <= 4,
        `first-frame vs settled sRGB max channel delta ${panDelta.toFixed(2)}`
        + ` (target ${waterTarget.x.toFixed(1)},${waterTarget.y.toFixed(1)}, water=${waterTarget.hasWater})`);
      await recordCapture('04-forest-pond', { lookAt: waterTarget });
      await page.keyboard.press('F4'); // restore normal fog
      await waitFrames(250);

      // ---- minimap right-click movement, shift queue, context menu ----
      const group = 'minimap move orders';
      const canvasBox = await page.$eval('#minimap-canvas', e => ({
        rect: e.getBoundingClientRect().toJSON(), width: e.width, height: e.height }));
      const rect = canvasBox.rect;
      const board = await q({ type: 'snapshot' });
      await page.evaluate(() => {
        window.sweepMenu = [];
        document.addEventListener('contextmenu',
          event => window.sweepMenu.push([event.target.id, event.defaultPrevented]));
      });
      const ids = [villager.id, scout.id];
      await q({ type: 'select', ids });
      const orders = () => page.evaluate(async ids => (await window.__empiresDebug({ type: 'snapshot' }))
        .entities.filter(e => ids.includes(e.id))
        .map(e => ({ id: e.id, order: e.order, queue: e.orderQueue ?? [] })), ids);
      const firstAim = worldToMinimapFraction(scout.position.x, scout.position.y,
        board.width, board.height, canvasBox.width, canvasBox.height);
      const secondWorld = { x: scout.position.x + 3, y: scout.position.y + 2 };
      const secondAim = worldToMinimapFraction(secondWorld.x, secondWorld.y,
        board.width, board.height, canvasBox.width, canvasBox.height);
      const anchor = (await units('scout-cavalry'))[0].screen;
      await page.mouse.click(rect.x + firstAim.fx * rect.width, rect.y + firstAim.fy * rect.height,
        { button: 'right' });
      const primary = await orders();
      add(group, 'right-click issues a move order to the selected units',
        primary.length === ids.length && primary.every(entry => entry.order.kind === 'move'
          && Math.hypot(entry.order.target.x - scout.position.x,
            entry.order.target.y - scout.position.y) < 1.5),
        `villager ${primary[0]?.order?.kind}, scout ${primary[1]?.order?.kind};`
        + ` aim ${scout.position.x.toFixed(1)},${scout.position.y.toFixed(1)}`);
      const scoutNow = (await units('scout-cavalry'))[0].screen;
      add(group, 'right-click does not jump the camera to the order target',
        Math.abs(scoutNow.x - anchor.x) < 2 && Math.abs(scoutNow.y - anchor.y) < 2,
        `scout screen ${JSON.stringify(anchor)} -> ${JSON.stringify(scoutNow)};`
        + ` #391: no camera jump when the click orders movement`);
      const menuEvents = await page.evaluate(() => window.sweepMenu);
      add(group, 'context menu suppressed on the minimap',
        menuEvents.length > 0 && menuEvents.every(([, prevented]) => prevented),
        JSON.stringify(menuEvents));
      await page.keyboard.down('Shift');
      await page.mouse.click(rect.x + secondAim.fx * rect.width, rect.y + secondAim.fy * rect.height,
        { button: 'right' });
      await page.keyboard.up('Shift');
      const queued = await orders();
      add(group, 'shift right-click queues the second order',
        queued.length === ids.length && queued.every(entry => entry.queue.length >= 1
          && Math.hypot(entry.queue[0].target.x - secondWorld.x,
            entry.queue[0].target.y - secondWorld.y) < 2.5),
        `queues ${JSON.stringify(queued.map(entry => entry.queue))} (#391: the minimap right-click`
        + ` must queue like the battlefield's)`);
      const before = (await units('villager'))[0].position;
      if ((await q({ type: 'sim' })).connection.paused) await page.keyboard.press('F3');
      const tickAt = (await q({ type: 'sim' })).tick;
      await until(async () => (await q({ type: 'sim' })).tick >= tickAt + 25, 20000);
      if (!(await q({ type: 'sim' })).connection.paused) await page.keyboard.press('F3');
      const after = (await units('villager'))[0].position;
      add(group, 'the ordered units actually move',
        Math.hypot(after.x - before.x, after.y - before.y) > 0.05,
        `villager moved ${Math.hypot(after.x - before.x, after.y - before.y).toFixed(2)} tiles in 25 ticks`
        + ` (needs #391's minimap order first)`);

      // ---- build-menu subpage reset (#409) + Shift+build / right-click exit (#406) ----
      const buildFlow = 'build menu & Shift-build queueing (#409/#406)';
      const allVillagers = await units('villager');
      const vBuild = allVillagers[0];
      const vOther = allVillagers[1] ?? vBuild;
      await q({ type: 'command', command: { kind: 'stop', player: 1, entityIds: allVillagers.map(v => v.id) } });
      await q({ type: 'select', ids: [vBuild.id] });
      await until(async () => !!(await page.$('[data-command="page-economic"]')), 6000);
      await clickHud('[data-command="page-economic"]');
      await until(async () => !!(await page.$('[data-command="build-house"]')), 6000);

      // #409 check 1: re-selecting another villager resets buildPage back to root (`page-economic` visible).
      await q({ type: 'select', ids: [vOther.id] });
      const rootOnReselect = await until(async () =>
        !!(await page.$('[data-command="page-economic"]'))
        && !(await page.$('[data-command="page-back"]')), 4000);
      add(buildFlow, 're-selecting a villager resets build menu to root (#409)',
        rootOnReselect,
        `page-economic=${!!(await page.$('[data-command="page-economic"]'))}, page-back=${!!(await page.$('[data-command="page-back"]'))}`);

      // #406 check 1: right-click while `buildMode` is active exits `buildMode` cleanly (`[data-command="cancel"]` gone).
      await q({ type: 'select', ids: [vBuild.id] });
      await until(async () => !!(await page.$('[data-command="page-economic"]')), 6000);
      await clickHud('[data-command="page-economic"]');
      await until(async () => !!(await page.$('[data-command="build-house"]')), 6000);
      await clickHud('[data-command="build-house"]');
      await until(async () => !!(await page.$('[data-command="cancel"]')), 6000);
      await q({ type: 'look', rect: [tc.position.x, tc.position.y] });
      await waitFrames(300);
      await page.mouse.click(Math.round(viewport.width / 2 + 120), Math.round(viewport.height / 2 + 40), { button: 'right' });
      // The exit clears the cancel button on the next HUD tick; wait for the
      // final state instead of racing a single 320 ms read.
      const rightClickExitedBuildMode = await until(async () =>
        !(await page.$('[data-command="cancel"]')), 4000);
      add(buildFlow, 'right-click exits active buildMode cleanly (#406)',
        rightClickExitedBuildMode,
        `cancel button still present: ${!rightClickExitedBuildMode}`);

      // #409 check 2: non-Shift building placement resets buildPage back to root.
      // Give ample wood via public state or check available wood (opening wood = 200, enough for 8 houses!).
      const spotA = await findLegalPlacementScreen('house', tc.position);
      const spotB = spotA && await findLegalPlacementScreen('house', tc.position, { x: spotA.wx, y: spotA.wy });
      if (spotA) {
        if (await page.$('[data-command="cancel"]')) {
          await page.keyboard.press('Escape');
          await waitHudSync();
        }
        await q({ type: 'select', ids: [vBuild.id] });
        await waitHudSync();
        if (!(await page.$('[data-command="build-house"]'))) {
          await until(async () => !!(await page.$('[data-command="page-economic"]')), 6000);
          await page.evaluate(() => document.querySelector('[data-command="page-economic"]')?.click());
          await until(async () => !!(await page.$('[data-command="build-house"]')), 6000);
        }
        await page.evaluate(() => document.querySelector('[data-command="build-house"]')?.click());
        await until(async () => !!(await page.$('[data-command="cancel"]')), 6000);
        await page.mouse.click(spotA.sx, spotA.sy);
        const resetAfterPlace = await until(async () =>
          !!(await page.$('[data-command="page-economic"]'))
          && !(await page.$('[data-command="cancel"]')), 4000);
        add(buildFlow, 'non-Shift building placement resets build menu to root (#409)',
          resetAfterPlace,
          `page-economic=${!!(await page.$('[data-command="page-economic"]'))}, cancel=${!!(await page.$('[data-command="cancel"]'))}`);
      } else {
        add(buildFlow, 'non-Shift building placement resets build menu to root (#409)', false, 'no legal house spot found');
      }

      // #406 check 2: Shift+place building + Shift+right-click queues onto `orderQueue` and exits `buildMode`.
      const spotC = spotB && await findLegalPlacementScreen('house', tc.position, { x: spotA.wx, y: spotA.wy });
      if (spotC) {
        if (await page.$('[data-command="cancel"]')) {
          await page.keyboard.press('Escape');
          await waitHudSync();
        }
        await q({ type: 'select', ids: [vBuild.id] });
        await waitHudSync();
        if (!(await page.$('[data-command="build-house"]'))) {
          await until(async () => !!(await page.$('[data-command="page-economic"]')), 6000);
          await page.evaluate(() => document.querySelector('[data-command="page-economic"]')?.click());
          await until(async () => !!(await page.$('[data-command="build-house"]')), 6000);
        }
        await page.evaluate(() => document.querySelector('[data-command="build-house"]')?.click());
        await until(async () => !!(await page.$('[data-command="cancel"]')), 6000);
        await page.keyboard.down('Shift');
        await page.mouse.click(spotC.sx, spotC.sy);
        await waitHudSync();
        // Shift+right-click a ground waypoint after Shift-placing:
        await page.mouse.click(Math.round(viewport.width / 2 + 110), Math.round(viewport.height / 2 - 40), { button: 'right' });
        await page.keyboard.up('Shift');
        // The queued orders are visible immediately; buildMode's clear lands
        // on the next HUD tick, so wait for the cancel button to go.
        await until(async () => !(await page.$('[data-command="cancel"]')), 4000);
        const builderSnap = await page.evaluate(async id => {
          const s = await window.__empiresDebug({ type: 'snapshot' });
          const u = s.entities.find(e => e.id === id);
          return { order: u?.order, queue: u?.orderQueue ?? [] };
        }, vBuild.id);
        const shiftBuildQueued = builderSnap.order?.kind === 'build'
          && builderSnap.queue.length >= 2
          && !(await page.$('[data-command="cancel"]'));
        add(buildFlow, 'Shift+build then Shift+right-click queues orders and clears buildMode (#406)',
          shiftBuildQueued,
          `order=${builderSnap.order?.kind}, queueLen=${builderSnap.queue.length}, cancelPresent=${!!(await page.$('[data-command="cancel"]'))}`);
      } else {
        add(buildFlow, 'Shift+build then Shift+right-click queues orders and clears buildMode (#406)', false, 'no second house spot found');
      }

      // ---- one-shot flare, battlefield and minimap, Escape cancel ----
      const flares = 'flare';
      await page.evaluate(() => {
        window.sweepRing = [];
        const ctx = document.getElementById('minimap-canvas').getContext('2d');
        const arc = ctx.arc;
        ctx.arc = function (x, y, r, ...rest) {
          if (r >= 3 && r <= 9 && this.lineWidth === 2) {
            window.sweepRing.push({ x: x / this.canvas.width, y: y / this.canvas.height });
          }
          return arc.call(this, x, y, r, ...rest);
        };
      });
      const armed = () => page.$eval('[data-map="flare"]', e => e.classList.contains('active'));
      const ensureArmed = async () => { if (!(await armed())) await clickHud('[data-map="flare"]'); };
      const disarm = async () => { if (await armed()) await clickHud('[data-map="flare"]'); };
      const ringsNear = async world => {
        const shape = await q({ type: 'snapshot' });
        const aim = worldToMinimapFraction(world.x, world.y, shape.width, shape.height,
          canvasBox.width, canvasBox.height);
        const toleranceX = 3 / canvasBox.width;
        const toleranceY = 3 / canvasBox.height;
        return (await page.evaluate(() => window.sweepRing)).some(ring =>
          Math.abs(ring.x - aim.fx) < toleranceX && Math.abs(ring.y - aim.fy) < toleranceY);
      };
      await disarm();
      await q({ type: 'look', rect: [tc.position.x, tc.position.y] });
      await waitFrames(400);
      await ensureArmed();
      const hashBefore = (await q({ type: 'sim' })).synchronizationHash;
      const aimed = { fx: firstAim.fx, fy: firstAim.fy };
      await page.mouse.click(rect.x + aimed.fx * rect.width, rect.y + aimed.fy * rect.height);
      await waitFrames(500);
      const aimedWorld = minimapFractionToWorld(aimed.fx, aimed.fy, board.width, board.height);
      add(flares, 'minimap flare drops and disarms in one shot',
        !(await armed()) && await ringsNear(aimedWorld),
        `still armed: ${await armed()}, ring at the aimed tile: ${await ringsNear(aimedWorld)}`);
      add(flares, 'flare is presentation only',
        (await q({ type: 'sim' })).synchronizationHash === hashBefore,
        'the synchronization hash must not move');
      await q({ type: 'look', rect: [scout.position.x, scout.position.y] });
      await waitFrames(400);
      await ensureArmed();
      const selectedBefore = (await q({ type: 'sim' })).selected;
      const screen = (await units('scout-cavalry'))[0].screen;
      await page.mouse.click(screen.x, screen.y);
      await waitFrames(500);
      const scoutHere = (await units('scout-cavalry'))[0].position;
      add(flares, 'battlefield flare drops and disarms in one shot',
        !(await armed()) && await ringsNear(scoutHere),
        `still armed: ${await armed()}, ring at the scout: ${await ringsNear(scoutHere)} (#389)`);
      add(flares, 'battlefield flare click neither selects nor orders',
        JSON.stringify((await q({ type: 'sim' })).selected) === JSON.stringify(selectedBefore),
        `selection ${JSON.stringify(selectedBefore)} -> ${JSON.stringify((await q({ type: 'sim' })).selected)}`);
      await q({ type: 'select', ids: [villager.id] });
      if (await page.$('[data-command="page-back"]')) await clickHud('[data-command="page-back"]');
      await clickHud('[data-command="page-economic"]');
      await clickHud('[data-command="build-house"]');
      await until(async () => !!(await page.$('[data-command="cancel"]')), 6000);
      await ensureArmed();
      await page.keyboard.press('Escape');
      await waitFrames(300);
      add(flares, 'Escape cancels the armed flare', !(await armed()),
        `still armed after Escape: ${await armed()}`);
      await until(async () => !(await page.$('[data-command="cancel"]')), 4000);
      add(flares, 'Escape still cancels the pending placement',
        !(await page.$('[data-command="cancel"]')), 'placement cancel button should be gone');
      await disarm();
      await q({ type: 'look', rect: [1, 1] });
      await waitFrames(400);
      await ensureArmed();
      await page.mouse.click(720, 200);
      add(flares, 'off-board click does not consume an armed flare', await armed(),
        `armed after the void click: ${await armed()}`);
      await disarm();

      // ---- pause menu close X: sizing and click ----
      const pause = 'pause menu close X';
      for (const [width, height] of [[1440, 900], [1920, 1080]]) {
        await page.setViewport({ width, height });
        await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
        await page.keyboard.press('F10');
        const close = await page.waitForSelector('#menu-dialog.native-pause:not(.hidden) .menu-close',
          { visible: true, timeout: 8000 });
        const style = await close.evaluate(e => {
          const computed = getComputedStyle(e);
          return { width: parseFloat(computed.width), height: parseFloat(computed.height),
            backgroundSize: computed.backgroundSize, backgroundRepeat: computed.backgroundRepeat };
        });
        const scale = Math.max(0.24, Math.min(height / 2160, width / 3840));
        add(pause, `close X sized to the native widget at ${width}x${height}`,
          Math.abs(style.width - 85 * scale) <= 2 && Math.abs(style.height - 87 * scale) <= 2,
          `computed ${style.width}x${style.height}, expected ${85 * scale}x${87 * scale}`);
        add(pause, `close X art sized and non-repeating at ${width}x${height}`,
          !style.backgroundSize.startsWith('auto') && style.backgroundRepeat.startsWith('no-repeat'),
          `background-size "${style.backgroundSize}", repeat "${style.backgroundRepeat}"`);
        await close.click();
        await page.waitForSelector('#menu-dialog.hidden', { timeout: 5000 });
        add(pause, `close X click closes the menu at ${width}x${height}`, true);
        await page.mouse.move(650, 420);
      }
      await page.setViewport(viewport);

      // ---- Town Center next-age button & selection panel (#392 / #415 / #416) ----
      const age = 'town center next age';
      await q({ type: 'select', ids: [tc.id] });
      await until(async () => !!(await page.$('[data-command="train-villager"]')), 6000);
      const list = await buttons();
      const ageButton = list.find(b => b.id.startsWith('research-') && /age/.test(b.id));
      const shape = await q({ type: 'snapshot' });
      const feudal = shape.rules.technologies['feudal-age'];
      const nodes = shape.rules.civilizationBonuses?.nodes ?? {};
      const node = nodes[String(feudal?.techId)];
      if (!ageButton) {
        const gate = (node?.requiredTechs ?? []).map(id => {
          const required = nodes[String(id)];
          return `${id}:${required ? (required.disabled ? 'disabled' : shape.players[1].researched.includes(required.key) ? 'researched' : 'unmet') : 'missing'}`;
        });
        const met = (node?.requiredTechs ?? []).filter(id => {
          const required = nodes[String(id)];
          return required && !required.disabled && (shape.players[1].researched.includes(required.key)
            || (required.age !== undefined && shape.players[1].age >= required.age));
        }).length;
        add(age, 'Feudal Age button offered at the town center', false,
          `the imported gating hides it: node ${feudal?.techId} needs ${node?.requiredTechCount ?? '?'}`
          + ` of [${gate.join(', ')}], ${met} met`);
      } else {
        // #392: on Dark Age opening with 0 qualifying buildings, Feudal Age is
        // visible in a locked/disabled state with a hover tooltip naming the requirement.
        add(age, 'Feudal Age button offered at the town center',
          ageButton.visible, JSON.stringify(ageButton));
        const element = await page.$(`[data-command="${ageButton.id}"]`);
        await element.hover();
        await waitFrames(600);
        const hover = await page.evaluate(id => ({
          tooltip: [...document.querySelectorAll('[role="tooltip"], .tooltip, #tooltip, .command-tooltip, [data-tooltip], [data-help]')]
            .map(e => e.textContent?.trim()).filter(Boolean).join(' | '),
          title: document.querySelector(`[data-command="${id}"]`)?.getAttribute('title'),
        }), ageButton.id);
        add(age, 'hover shows the in-game tooltip', hover.tooltip.length > 0,
          hover.tooltip ? hover.tooltip.slice(0, 90) : 'no tooltip element appeared on hover');
        add(age, 'no native title attribute on the button', hover.title === null,
          hover.title ? `title="${hover.title.slice(0, 60)}…"` : 'no title attribute');
        await page.mouse.move(10, 10);
      }
      await q({ type: 'look', rect: [tc.position.x, tc.position.y] });
      await waitHudSync();
      await recordCapture('06-tc-selection-panel', { lookAt: tc.position });

      // ---- Global production queue row-2 condensing (#411) & HUD float-tail check (#415) ----
      const hudPolish = 'HUD production queue & text formatting (#411/#415)';
      // Queue 4 villagers at TC (1 active in row 1 + 3 pending in row 2; starting food=200 covers 4 when food is topped up or 4x50=200!).
      let queuedTrains = 0;
      for (let i = 0; i < 4; i++) {
        const tr = await q({ type: 'command', command: { kind: 'train', player: 1, buildingId: tc.id, unit: 'villager' } });
        if (tr.ok) queuedTrains++;
      }
      // Make at least 1 villager idle so `.idle-count` renders for capture 08:
      await q({ type: 'command', command: { kind: 'stop', player: 1, entityIds: [villager.id] } });
      await until(async () => page.evaluate(() =>
        document.querySelectorAll('#global-production .production-row:nth-child(2) .production-item').length > 0), 5000);
      await waitHudSync();
      const prodDom = await page.evaluate(() => {
        const rows = [...document.querySelectorAll('#global-production .production-row')];
        return rows.map(row => [...row.querySelectorAll('.production-item')].map(btn => ({
          title: btn.getAttribute('title'),
          count: btn.querySelector('.production-count')?.textContent ?? '',
          pending: btn.classList.contains('pending'),
        })));
      });
      const pendingVillagersCount = Math.max(0, queuedTrains - 1);
      if (pendingVillagersCount >= 2) {
        const row2 = prodDom[1] ?? [];
        add(hudPolish, 'row 2 condenses identical queued villagers into 1 icon with combined count (#411)',
          row2.length === 1 && row2[0].count === String(pendingVillagersCount),
          `queued ${pendingVillagersCount} waiting villagers -> row 2 has ${row2.length} tile(s): ${JSON.stringify(row2)}`);
      } else {
        add(hudPolish, 'row 2 condenses identical queued villagers into 1 icon with combined count (#411)',
          false, `only queued ${queuedTrains} total villagers at TC (need >= 3 to test condensing)`);
      }
      await recordCapture('08-global-queue-idle', {
        lookAt: tc.position,
        clip: { x: 0, y: 0, width: Math.min(760, viewport.width), height: Math.min(260, viewport.height) },
      });
      // Clean up queued villagers so food returns for any later interactions.
      for (let i = 0; i < queuedTrains; i++) {
        await q({ type: 'command', command: { kind: 'cancel-train', player: 1, buildingId: tc.id } });
      }

      // #415: check visible HUD text across resource bar, selection panel, global queue & score panel for `/\d+\.\d{3,}/` float tails.
      const hudTexts = await page.evaluate(() =>
        [...document.querySelectorAll('#resource-panel, #selection-panel, #global-production, #score-panel')]
          .map(el => el.textContent ?? ''));
      const floatTails = findFloatTailLiterals(hudTexts);
      add(hudPolish, 'zero floating-point tails (/\\.\\d{3,}/) in HUD text (#415)',
        floatTails.length === 0,
        floatTails.length ? `found raw float tails: ${floatTails.slice(0, 4).join(', ')}` : 'clean integer HUD text');

      // ---- Female villager portrait icon matches deterministic skin roll (#407) ----
      const portraitsGroup = 'villager HUD portraits (#407)';
      const snapForSkin = await q({ type: 'snapshot' });
      const matchSeed = snapForSkin.matchSeed ?? seed;
      // Ensure at least one female and one male villager exist by training if all 3 opening IDs rolled the same gender.
      let vList = await units('villager');
      const femalePad = String(femaleIdleIconId).padStart(3, '0');
      const malePad = String(maleIdleIconId).padStart(3, '0');
      const femaleEnt = vList.find(v => isFemaleVillagerId(v.id, matchSeed, femaleChance));
      const maleEnt = vList.find(v => !isFemaleVillagerId(v.id, matchSeed, femaleChance));
      await q({ type: 'command', command: { kind: 'stop', player: 1, entityIds: vList.map(v => v.id) } });
      if (femaleEnt) {
        const readPortraitBg = () => page.evaluate(() => {
          const el = document.querySelector('#selection-content .portrait, #selection-content [style*="textures/ingame/units/"]');
          return el ? (el.getAttribute('style') ?? '') : document.querySelector('#selection-content')?.innerHTML ?? '';
        });
        /** The panel rebuild is signature-gated and lands on a HUD tick, so a
         * fresh data URI can still be the PREVIOUS selection's portrait. Wait
         * for a portrait that DIFFERS from whatever was shown before the
         * selection — that is the newly selected villager's own icon. */
        const portraitAfterReselect = async previous => {
          const settled = await until(async () => {
            const style = await readPortraitBg();
            return style.includes('data:image/png;base64,') && style !== previous ? style : false;
          }, 4000);
          return settled ?? (await readPortraitBg());
        };
        const styleBefore = await readPortraitBg();
        await q({ type: 'select', ids: [femaleEnt.id] });
        const femaleBg = await portraitAfterReselect(styleBefore);
        let maleBg = '';
        if (maleEnt) {
          await q({ type: 'select', ids: [maleEnt.id] });
          maleBg = await portraitAfterReselect(femaleBg);
        }
        const usesFemaleIcon = (femaleBg.includes(`/${femalePad}_`) && !femaleBg.includes(`/${malePad}_`))
          || (femaleBg.includes('data:image/png;base64,') && maleBg.includes('data:image/png;base64,') && femaleBg !== maleBg);
        add(portraitsGroup, 'idle female villager displays female HUD portrait (#407)',
          usesFemaleIcon,
          `villager #${femaleEnt.id} (seed ${matchSeed}) female!=male: ${femaleBg !== maleBg},`
            + ` male portrait rendered: ${maleBg.includes('data:image/png;base64,')}, style: ${femaleBg.slice(0, 90)}`);
      } else {
        add(portraitsGroup, 'idle female villager displays female HUD portrait (#407)',
          false,
          `none of the ${vList.length} opening villagers [${vList.map(v => v.id).join(',')}] rolled female on matchSeed ${matchSeed}`,
          'absent');
      }
      await q({ type: 'select', ids: vList.map(v => v.id) });
      await waitHudSync();
      await recordCapture('07-multi-select-villagers', { lookAt: tc.position });

      // ---- selection ring size ratio ----
      const rings = 'selection ring size';
      /** Matched cream-pixel mask of the readback window, as a row-major
       * 0/1 string the lib helpers can diff. */
      const ringMask = async id => page.evaluate(async id => {
        const info = (await window.__empiresDebug({ type: 'entities', id })).entities[0];
        const shot = await window.__empiresDebug({
          type: 'pixels',
          rect: [Math.round(info.screen.x - 64), Math.round(info.screen.y - 36), 128, 72],
          png: true,
        });
        const image = new Image();
        image.src = `data:image/png;base64,${shot.png}`;
        await image.decode();
        const canvas = document.createElement('canvas');
        canvas.width = shot.width;
        canvas.height = shot.height;
        const context = canvas.getContext('2d');
        context.drawImage(image, 0, 0);
        const data = context.getImageData(0, 0, shot.width, shot.height).data;
        let mask = '';
        for (let i = 0; i < data.length; i += 4) {
          mask += data[i + 3] > 0 && Math.abs(data[i] - 245) <= 24
            && Math.abs(data[i + 1] - 240) <= 24 && Math.abs(data[i + 2] - 220) <= 24 ? '1' : '0';
        }
        return { mask, width: shot.width, height: shot.height };
      }, id);
      /** Measure one unit's ring as the selected-vs-unselected delta: the
       * paused scene is static, so terrain scatter, house plaster and farm
       * furrows cancel out and only the ring appears. */
      const ringDelta = async id => {
        await q({ type: 'select', ids: [] });
        const entity = (await q({ type: 'entities', id })).entities[0];
        await q({ type: 'look', rect: [entity.position.x, entity.position.y] });
        await waitFrames(700);
        const before = await ringMask(id);
        await q({ type: 'select', ids: [id] });
        await waitFrames(700);
        const after = await ringMask(id);
        const extent = id === villager.id ? villagerExtent : scoutExtent;
        return ringDeltaStats(before.mask, after.mask, before.width, before.height,
          extent, DEFAULT_SWEEP_ZOOM);
      };
      // Measure on controlled bare ground. The opening houses, and later the
      // staged mill and farms, put cream plaster and tan furrows inside the
      // wide readback window, where they masquerade as ring pixels and wreck
      // the ratio. Park both units on a verified empty grass spot first, via
      // real move orders, and measure only once both stand idle there.
      const ringStage = await page.evaluate(home => window.__empiresDebug({ type: 'snapshot' }).then(s => {
        const water = [1, 4, 15, 22, 23, 28, 57, 58, 95, 96];
        for (let ring = 5; ring <= 9; ring += 0.5) {
          for (let a = 0; a < 16; a++) {
            const wx = Math.round(home.x + Math.cos(a * Math.PI / 8) * ring);
            const wy = Math.round(home.y + Math.sin(a * Math.PI / 8) * ring);
            if (wx < 4 || wy < 4 || wx > s.width - 4 || wy > s.height - 4) continue;
            let wet = false;
            for (let ty = wy - 2; ty <= wy + 2; ty++)
              for (let tx = wx - 2; tx <= wx + 2; tx++)
                if (water.includes(s.terrain[ty * s.width + tx])) wet = true;
            if (wet) continue;
            if (s.entities.some(e => !e.dead
              && Math.hypot(e.position.x - wx, e.position.y - wy) < 2.5)) continue;
            return { x: wx + 0.5, y: wy + 0.5 };
          }
        }
        return null;
      }), tc.position);
      let ringsStaged = false;
      if (ringStage) {
        await q({ type: 'command', command:
          { kind: 'stop', player: 1, entityIds: [villager.id, scout.id] } });
        const staged = await q({ type: 'command', command:
          { kind: 'order', player: 1, entityIds: [villager.id, scout.id], target: ringStage } });
        if (staged?.ok) {
          if ((await q({ type: 'sim' })).connection.paused) await page.keyboard.press('F3');
          ringsStaged = await until(async () => {
            const pair = (await q({ type: 'entities', owner: 1 })).entities
              .filter(e => [villager.id, scout.id].includes(e.id));
            return pair.length === 2 && pair.every(e => e.order === 'idle'
              && Math.hypot(e.position.x - ringStage.x, e.position.y - ringStage.y) <= 1.2);
          }, 60000);
          if (!(await q({ type: 'sim' })).connection.paused) await page.keyboard.press('F3');
        }
      }
      // Extents first: the delta measurement verifies each ring against its
      // own outline extent.
      const unitRules = await q({ type: 'snapshot' });
      const [villagerRadius, scoutRadius] = ['villager', 'scout-cavalry']
        .map(kind => unitRules.rules.units[kind].radius);
      const villagerSelection = manifestEntities.villager?.selection;
      const scoutSelection = manifestEntities['scout-cavalry']?.selection;
      const villagerExtent = selectionRingExtent(villagerSelection, villagerRadius);
      const scoutExtent = selectionRingExtent(scoutSelection, scoutRadius);
      const villagerRing = await ringDelta(villager.id);
      const scoutRing = await ringDelta(scout.id);
      add(rings, 'rings measured on both units', ringDeltaMeasured(villagerRing) && ringDeltaMeasured(scoutRing),
        `staged on bare ground: ${ringsStaged ? `yes at ${JSON.stringify(ringStage)}` : 'no (measured in place)'};`
        + ` villager delta ${villagerRing.inAnnulus}/${villagerRing.deltaCount} px in annulus,`
        + ` scout delta ${scoutRing.inAnnulus}/${scoutRing.deltaCount} px`);
      add(rings, 'each selection ring renders at its selection outline extent',
        ringDeltaMeasured(villagerRing) && ringDeltaMeasured(scoutRing)
        && Math.abs(villagerRing.width - villagerRing.expectedWidth) <= 4
        && Math.abs(scoutRing.width - scoutRing.expectedWidth) <= 4,
        `villager ring ${villagerRing.width}px (expected ${villagerRing.expectedWidth.toFixed(1)}),`
        + ` scout ring ${scoutRing.width}px (expected ${scoutRing.expectedWidth.toFixed(1)}),`
        + ` outlines ${villagerExtent} villager, ${scoutExtent} scout`);

      // ---- standing tree and unit shadows ----
      const shadows = 'shadows';
      await q({ type: 'select', ids: [] });
      await q({ type: 'look', rect: [tc.position.x, tc.position.y] });
      await waitFrames(800);
      const tcFan = await lumaFan(tc.id, TC_FAN);
      const tcDip = shadowDip(tcFan.values);
      add(shadows, 'shadow method reads the town center shadow', tcDip.dip >= 24,
        `fan dip ${tcDip.dip} (median ${tcDip.median}, min ${tcDip.min}); a failed read here`
        + ` means the method, not the tree`);
      await page.keyboard.press('F4');
      await waitFrames(400);
      const tree = await page.evaluate(async () => {
        const s = await window.__empiresDebug({ type: 'snapshot' });
        const home = s.entities.find(e => e.kind === 'town-center' && e.owner === 1).position;
        return s.entities.filter(e => !e.dead && e.kind === 'resource' && e.node === 'tree')
          .map(t => ({ id: t.id, position: t.position,
            d: Math.hypot(t.position.x - home.x, t.position.y - home.y) }))
          .sort((a, b) => a.d - b.d)[0] ?? null;
      });
      if (tree) {
        await q({ type: 'look', rect: [tree.position.x, tree.position.y] });
        await waitFrames(800);
        const treeFan = await lumaFan(tree.id, TREE_FAN);
        const treeDip = shadowDip(treeFan.values);
        add(shadows, 'standing tree casts a shadow', treeDip.dip >= 20,
          `fan dip ${treeDip.dip} (median ${treeDip.median}, min ${treeDip.min})`);
      } else add(shadows, 'standing tree casts a shadow', false, 'no tree found to measure');
      const [villagerNow] = await units('villager');
      const shadowVillager = villagerNow ?? villager;
      await q({ type: 'look', rect: [shadowVillager.position.x, shadowVillager.position.y] });
      await waitFrames(500);
      const villagerFan = await lumaFan(shadowVillager.id, UNIT_FAN);
      const villagerDip = shadowDip(villagerFan.values);
      add(shadows, 'villager casts a shadow', villagerDip.dip >= 15,
        `fan dip ${villagerDip.dip} (median ${villagerDip.median}, min ${villagerDip.min})`);
      await page.keyboard.press('F4');
      // ---- Captures 02 (sloped farms) & 03 (gold camp) for the 8-view Visual Oracle ----
      // Batch 16A found both focuses degraded: 02 framed bare ground because no
      // farm entity exists at tick 26, and 03 centred on pond/forest instead of
      // the gold pile. Both are fixed by playing the game through its public
      // command surface first — a real Mill (the farm's #405 prerequisite)
      // built beside the Town Center, real farms raised around it, and
      // villagers genuinely tasked to the nearest player-1 gold pile — so each
      // capture frames the scene it is named for. Wood is topped up with the
      // sim's own testing resource cheat (the Ctrl+Alt+R command) because the
      // sections above spend the opening 200; the scene itself is built by
      // real builders at legal sites.
      if (captureDir) {
        const farmGroup = 'visual oracle farm capture (02)';
        const workers = await units('villager');
        await q({ type: 'command', command: { kind: 'stop', player: 1, entityIds: workers.map(v => v.id) } });
        await q({ type: 'command', command: { kind: 'cheat-resources', player: 1 } });
        /** Candidate .5-grid sites: the sweep only pre-filters water and
         * standing blockers; the sim's own `placementLegal` stays the single
         * judge through the real build command. */
        const siteCandidates = (centerX, centerY, minRing, maxRing) => page.evaluate(
          ({ home, minRing, maxRing }) => window.__empiresDebug({ type: 'snapshot' }).then(s => {
            const water = [1, 4, 15, 22, 23, 28, 57, 58, 95, 96];
            const blockers = s.entities.filter(e => !e.dead && e.kind !== 'villager'
              && e.kind !== 'scout-cavalry' && e.kind !== 'sheep')
              .map(e => ({ x: e.position.x, y: e.position.y, r: Math.max(e.radius ?? 0.5, 0.5) }));
            const spots = [];
            for (let ring = minRing; ring <= maxRing; ring += 0.5) {
              for (let a = 0; a < 16; a++) {
                const wx = Math.round(home.x + Math.cos(a * Math.PI / 8) * ring) + 0.5;
                const wy = Math.round(home.y + Math.sin(a * Math.PI / 8) * ring) + 0.5;
                if (wx < 3 || wy < 3 || wx > s.width - 3 || wy > s.height - 3) continue;
                let wet = false;
                for (let ty = Math.floor(wy - 1.6); ty <= Math.ceil(wy + 1.6); ty++) {
                  for (let tx = Math.floor(wx - 1.6); tx <= Math.ceil(wx + 1.6); tx++) {
                    if (water.includes(s.terrain[ty * s.width + tx])) wet = true;
                  }
                }
                if (wet) continue;
                // Footprint-overlap box test (candidate half-extent 1.5), the
                // same shape `placementLegal` judges with, so mill-adjacent
                // farm clusters stay in the candidate list.
                if (blockers.some(b => Math.abs(b.x - wx) < b.r + 1.5
                  && Math.abs(b.y - wy) < b.r + 1.5)) continue;
                spots.push({ x: wx, y: wy });
              }
            }
            return spots;
          }), { home: { x: centerX, y: centerY }, minRing, maxRing });
        /** Try candidates in order until the sim accepts one; the first
         * accepted build wins and later candidates stay untouched. The
         * pre-filter mirrors the sim's own footprint-overlap box test
         * (farm half-extent 1.5) instead of a loose Euclidean ring, so
         * classic mill-adjacent farm clusters stay candidates while true
         * overlaps are skipped; `placementLegal` still judges for real. */
        const stageBuilding = async (building, builderIds, minRing, maxRing, around) => {
          for (const spot of await siteCandidates(around.x, around.y, minRing, maxRing)) {
            const result = await q({ type: 'command', command:
              { kind: 'build', player: 1, builderIds, building, target: spot } });
            if (result?.ok) return spot;
          }
          return null;
        };
        /** Completed means `buildProgress === undefined` again; construction
         * advances only on ticks, so wait in real time at the match's speed. */
        const constructionsSettled = async (kind, spots) => spots.length ? until(async () => {
          const built = (await q({ type: 'entities', kind, owner: 1 })).entities
            .filter(f => !f.dead);
          return built.length >= spots.length
            && built.every(f => f.buildProgress === undefined) ? built : false;
        }, 120000) : null;
        if ((await q({ type: 'sim' })).connection.paused) await page.keyboard.press('F3');
        // The mill first, and COMPLETED before any farm: a farm's build
        // command is refused while its mill prerequisite is still a
        // foundation (#405 — unfinished foundations do not satisfy it).
        const millBuilders = workers.slice(0, 2).map(v => v.id);
        const millSpot = millBuilders.length
          ? await stageBuilding('mill', millBuilders, 4, 8, tc.position) : null;
        const millSettled = millSpot ? await constructionsSettled('mill', [millSpot]) : null;
        // Farms cluster round the mill like a real camp, TC in frame.
        const farmAround = millSpot ?? { x: tc.position.x + 3, y: tc.position.y + 3 };
        const farmSpots = [];
        const spotA = millSpot && millSettled && millBuilders.length
          ? await stageBuilding('farm', millBuilders, 2, 4.5, farmAround) : null;
        if (spotA) farmSpots.push(spotA);
        const rearBuilders = workers.slice(2).map(v => v.id);
        const spotB = millSpot && millSettled && rearBuilders.length
          ? await stageBuilding('farm', rearBuilders, 2, 5, farmAround) : null;
        if (spotB) farmSpots.push(spotB);
        const farmsSettled = await constructionsSettled('farm', farmSpots);
        // A farmer working the nearest finished farm makes the scene live.
        if (farmSpots.length) {
          const [farmer] = await units('villager');
          if (farmer) {
            await q({ type: 'command', command: { kind: 'order', player: 1, entityIds: [farmer.id],
              target: farmSpots[0], targetId: (await q({ type: 'entities', kind: 'farm', owner: 1 })).entities
                .filter(f => !f.dead && f.buildProgress === undefined)[0]?.id } });
            await waitFrames(1500);
          }
        }
        const sceneCenter = farmSpots.length && millSpot
          ? {
            x: (tc.position.x + millSpot.x + farmSpots.reduce((sum, p) => sum + p.x, 0) / farmSpots.length) / 3,
            y: (tc.position.y + millSpot.y + farmSpots.reduce((sum, p) => sum + p.y, 0) / farmSpots.length) / 3,
          }
          : { x: tc.position.x + 3, y: tc.position.y + 3 };
        await q({ type: 'look', rect: [sceneCenter.x, sceneCenter.y] });
        await waitFrames(400);
        const farmsInView = (await q({ type: 'entities', kind: 'farm', owner: 1 })).entities
          .filter(f => !f.dead);
        await recordCapture('02-sloped-farms', { lookAt: sceneCenter });
        add(farmGroup, '02-sloped-farms shows a real completed mill and farms beside the town center',
          !!millSpot && !!millSettled && farmSpots.length > 0 && !!farmsSettled,
          millSpot
            ? `mill at ${JSON.stringify(millSpot)} ${millSettled ? 'complete' : 'UNFINISHED'};`
              + ` farms ${JSON.stringify(farmSpots)} ${farmsSettled ? 'complete' : farmSpots.length ? 'UNFINISHED' : 'none accepted'}`
            : 'no legal mill site accepted by the sim near the town center'
              + ' (farms are refused without a completed mill, #405)');
        add(farmGroup, '02-sloped-farms frames the farm terrain on screen at the look center',
          farmsInView.some(f => f.onScreen && (f.patchVisible || f.bodyVisible)),
          `${farmsInView.filter(f => f.onScreen).length}/${farmsInView.length} farm(s) on screen;`
            + ` patches ${JSON.stringify(farmsInView.map(f => [f.patchSlot ?? null, f.patchVisible ?? null]))}`);

        // ---- capture 03: villagers genuinely mining the nearest player gold ----
        const goldGroup = 'visual oracle gold capture (03)';
        await page.keyboard.press('F4');
        await waitFrames(250);
        const goldPile = await page.evaluate(async () => {
          const s = await window.__empiresDebug({ type: 'snapshot' });
          const home = s.entities.find(e => e.kind === 'town-center' && e.owner === 1).position;
          return s.entities
            .filter(e => !e.dead && e.kind === 'resource' && e.node === 'gold' && (e.amount ?? 0) > 0)
            .map(g => ({ id: g.id, position: g.position, radius: g.radius ?? 1.5,
              d: Math.hypot(g.position.x - home.x, g.position.y - home.y) }))
            .sort((a, b) => a.d - b.d)[0] ?? null;
        });
        const minerIds = workers.slice(0, 2).map(v => v.id);
        let goldOrder = null;
        if (goldPile && minerIds.length) {
          await q({ type: 'command', command: { kind: 'stop', player: 1, entityIds: minerIds } });
          goldOrder = await q({ type: 'command', command: {
            kind: 'order', player: 1, entityIds: minerIds,
            target: goldPile.position, targetId: goldPile.id } });
        }
        // On the pile means at it AND mid-gather. `entities[].order` is the
        // order kind as a string; the stand-off is measured from the pile's
        // centre plus its own radius, since miners stand at its edge.
        const minersMining = goldOrder?.ok ? await until(async () => {
          const atPile = (await q({ type: 'entities', kind: 'villager', owner: 1 })).entities
            .filter(m => minerIds.includes(m.id) && m.order === 'gather'
              && Math.hypot(m.position.x - goldPile.position.x,
                m.position.y - goldPile.position.y) <= goldPile.radius + 1.2);
          return atPile.length >= minerIds.length ? atPile : false;
        }, 30000) : null;
        const goldFocus = goldPile ? goldPile.position
          : (await page.evaluate(async () => {
            const s = await window.__empiresDebug({ type: 'snapshot' });
            return s.entities.find(e => e.kind === 'town-center' && e.owner === 1).position;
          }));
        await q({ type: 'look', rect: [goldFocus.x, goldFocus.y] });
        await waitFrames(450);
        const goldEntity = goldPile
          ? (await q({ type: 'entities', id: goldPile.id })).entities[0] : null;
        const minersInView = (await q({ type: 'entities', kind: 'villager', owner: 1 })).entities
          .filter(m => minerIds.includes(m.id));
        await recordCapture('03-gold-camp', { lookAt: goldFocus });
        add(goldGroup, '03-gold-camp has villagers tasked to the nearest player gold pile',
          !!goldPile && goldOrder?.ok === true,
          goldPile ? `gold #${goldPile.id} at ${goldPile.position.x.toFixed(1)},${goldPile.position.y.toFixed(1)}`
            + ` (${goldPile.d.toFixed(1)} tiles from TC); order ${JSON.stringify(goldOrder)}`
            : 'no gold pile found near the town center');
        add(goldGroup, '03-gold-camp frames villagers mining at the gold pile',
          !!minersMining && minersInView.filter(m => m.onScreen && (m.bodyVisible || m.rendered)).length > 0
          && goldEntity?.onScreen === true,
          minersMining
            ? `${minersMining.length} villager(s) gathering within ${(goldPile.radius + 1.2).toFixed(1)} tiles of gold #${goldPile.id};`
              + ` ${minersInView.filter(m => m.onScreen).length} on screen`
            : 'miners never settled on the pile in time');
        await page.keyboard.press('F4');
        await waitFrames(250);
        if (!(await q({ type: 'sim' })).connection.paused) await page.keyboard.press('F3');
      }

      // ---- Batch 16B flagship UX keys, driven by real keyboard & mouse only ----
      // F1 hotkey guide, F2 tech tree, F11 match clock, and Ctrl+1/1 control
      // groups are the wave's headline features; every action here is the
      // player's own input (key presses and clicks), with the debug protocol
      // used only to read state back and select nothing for the user (#328).
      const ux = 'Batch 16B UX keyboard features';
      const errorsBeforeUx = errors.length;
      /** Split "the key never reached the page" from "the handler ignored it":
       * a raw document-level listener records every keydown, independent of
       * the game's own handler, and `elementFromPoint` names whatever actually
       * sits under a battlefield click. */
      await page.evaluate(() => {
        window.__sweepKeys = [];
        document.addEventListener('keydown', event => window.__sweepKeys.push(event.key), true);
      });
      /** Everything that can swallow a keypress: an open `<dialog>` modal or
       * the pause menu. Found open means a finding in its own right, and the
       * recovery below uses the player's own keys (F10, Escape) — never a
       * DOM hack. */
      const inputBlockers = () => page.evaluate(() => ({
        dialogs: [...document.querySelectorAll('dialog')].filter(d => d.open).map(d => d.id),
        menu: !document.getElementById('menu-dialog')?.classList.contains('hidden'),
      }));
      const stuck = await inputBlockers();
      add(ux, 'no modal is stuck open entering the keyboard checks',
        !stuck.menu && stuck.dialogs.length === 0,
        stuck.menu || stuck.dialogs.length
          ? `menu=${stuck.menu}, dialogs=${JSON.stringify(stuck.dialogs)}`
          : 'clean');
      if (stuck.menu) { await page.keyboard.press('F10'); await waitFrames(350); }
      for (let i = 0; i < stuck.dialogs.length; i++) {
        await page.keyboard.press('Escape');
        await waitFrames(280);
      }
      const dialogState = id => page.evaluate(dialogId => {
        const dialog = document.getElementById(dialogId);
        if (!(dialog instanceof HTMLDialogElement)) return null;
        return { open: dialog.open, height: dialog.getBoundingClientRect().height,
          text: (dialog.textContent ?? '').replace(/\s+/g, ' ').trim(),
          rows: dialog.querySelectorAll('.hotkey-guide-row, .techtree-node').length };
      }, id);

      // F1: Quick Controls & Hotkeys reference modal.
      await page.keyboard.press('F1');
      const guideOpen = await until(async () =>
        !!(await dialogState('hotkey-guide-dialog'))?.open, 5000);
      const keysSeen = await page.evaluate(() => window.__sweepKeys);
      const guideBody = (await dialogState('hotkey-guide-dialog'));
      add(ux, 'F1 opens the Quick Controls & Hotkeys modal (visible, non-empty)',
        !!guideOpen && !!guideBody && guideBody.height > 0 && guideBody.rows >= 20
        && guideBody.text.length > 100,
        guideBody ? `${guideBody.rows} hotkey rows, ${guideBody.text.length} chars,`
          + ` "${guideBody.text.slice(0, 60)}…"` : `the dialog never opened; keys seen at document:`
            + ` ${JSON.stringify(keysSeen)}`);
      if (guideOpen) {
        await page.keyboard.press('Escape');
        const guideClosed = await until(async () =>
          !(await dialogState('hotkey-guide-dialog'))?.open, 5000);
        add(ux, 'Escape closes the Quick Controls & Hotkeys modal', !!guideClosed,
          `still open after Escape: ${(await dialogState('hotkey-guide-dialog'))?.open ?? 'no dialog'}`);
      }

      // F2: Technology Tree modal (owned publication ships per-civ trees).
      await page.keyboard.press('F2');
      const treeOpen = await until(async () =>
        !!(await dialogState('techtree-dialog'))?.open, 6000);
      const treeBody = (await dialogState('techtree-dialog'));
      add(ux, 'F2 opens the Tech Tree modal (visible, non-empty)',
        !!treeOpen && !!treeBody && treeBody.height > 0 && treeBody.rows >= 10
        && treeBody.text.length > 100,
        treeBody ? `${treeBody.rows} tech-tree nodes, ${treeBody.text.length} chars,`
          + ` "${treeBody.text.slice(0, 60)}…"` : 'the dialog never opened'
            + ' (missing owned tech-tree data or civ key)');
      if (treeOpen) {
        await page.keyboard.press('Escape');
        const treeClosed = await until(async () =>
          !(await dialogState('techtree-dialog'))?.open, 5000);
        add(ux, 'Escape closes the Tech Tree modal', !!treeClosed,
          `still open after Escape: ${(await dialogState('techtree-dialog'))?.open ?? 'no dialog'}`);
      }
      add(ux, 'F1/F2 modal round-trips add zero page errors',
        errors.length === errorsBeforeUx, errors.length
          ? errors.slice(errorsBeforeUx, errorsBeforeUx + 3).join(' | ') : 'none');

      // F11: Match Clock & Speed HUD readout, on then off again.
      await page.keyboard.press('F11');
      await waitHudSync();
      const clockShown = await page.evaluate(() => {
        const panel = document.getElementById('match-clock');
        if (!panel) return null;
        return { hidden: panel.hidden,
          time: panel.querySelector('[data-clock-time]')?.textContent ?? '',
          speed: panel.querySelector('[data-clock-speed]')?.textContent ?? '' };
      });
      add(ux, 'F11 shows the Match Clock & Speed HUD readout',
        !!clockShown && clockShown.hidden === false && clockShown.time.length > 0
        && /\dx/.test(clockShown.speed),
        clockShown ? `hidden=${clockShown.hidden}, "${clockShown.time} ${clockShown.speed}"`
          : 'no #match-clock element');
      await page.keyboard.press('F11');
      await waitHudSync();
      const clockHidden = await page.evaluate(() =>
        document.getElementById('match-clock')?.hidden ?? null);
      add(ux, 'F11 hides the Match Clock & Speed HUD readout again', clockHidden === true,
        `hidden after second F11: ${String(clockHidden)}`);

      // Control groups: a real click selects the Town Center, Ctrl+1 assigns
      // group 1, a click on open ground deselects, and 1 recalls the group.
      await q({ type: 'look', rect: [tc.position.x, tc.position.y] });
      await waitFrames(400);
      const tcScreen = (await q({ type: 'entities', id: tc.id })).entities[0]?.screen;
      if (tcScreen && tcScreen.x > 0 && tcScreen.x < viewport.width
        && tcScreen.y > 0 && tcScreen.y < viewport.height) {
        const topAtTc = await page.evaluate(({ x, y }) => {
          const element = document.elementFromPoint(x, y);
          return element ? `${element.tagName}${element.id ? `#${element.id}` : ''}`
            + `${element.className && typeof element.className === 'string' ? `.${element.className.split(' ')[0]}` : ''}` : 'none';
        }, tcScreen);
        await page.mouse.click(tcScreen.x, tcScreen.y);
        const picked = await until(async () =>
          (await q({ type: 'sim' })).selected.includes(tc.id), 5000);
        add(ux, 'clicking the Town Center selects it', !!picked,
          `selected ${JSON.stringify((await q({ type: 'sim' })).selected)};`
            + ` element at the TC point: ${topAtTc}`);
        await page.keyboard.down('Control');
        await page.keyboard.press('1');
        await page.keyboard.up('Control');
        await waitHudSync();
        const assignToast = await page.evaluate(() =>
          [...document.querySelectorAll('#game-message .message-lines div')]
            .map(line => line.textContent ?? '').join(' | '));
        add(ux, 'Ctrl+1 creates control group 1 from the Town Center selection',
          /Control group 1 assigned/.test(assignToast), `toast "${assignToast.slice(0, 90)}"`);
        // Deselect on genuinely empty ground: candidate points are screened
        // against every entity's position in tile space, then projected with
        // the sweep zoom, and a wrong guess simply retries elsewhere.
        const groundClick = async () => {
          const spots = await page.evaluate((home, zoom) =>
            window.__empiresDebug({ type: 'snapshot' }).then(s => {
              const taken = s.entities.filter(e => !e.dead)
                .map(e => ({ x: e.position.x, y: e.position.y }));
              const out = [];
              for (let ring = 2; ring <= 7; ring += 1) {
                for (let a = 0; a < 12; a++) {
                  const wx = Math.round(home.x + Math.cos(a * Math.PI / 6) * ring) + 0.5;
                  const wy = Math.round(home.y + Math.sin(a * Math.PI / 6) * ring) + 0.5;
                  if (wx < 2 || wy < 2 || wx > s.width - 2 || wy > s.height - 2) continue;
                  if (taken.some(t => Math.hypot(t.x - wx, t.y - wy) < 1.4)) continue;
                  const sx = Math.round(window.innerWidth / 2
                    + ((wy - home.y) - (wx - home.x)) * 48 * zoom);
                  const sy = Math.round(window.innerHeight / 2
                    + ((wx - home.x) + (wy - home.y)) * 24 * zoom);
                  if (sx > 60 && sx < window.innerWidth - 60
                    && sy > 140 && sy < window.innerHeight - 260) out.push({ x: sx, y: sy });
                }
              }
              return out;
            }), tc.position, DEFAULT_SWEEP_ZOOM);
          for (const spot of spots) {
            await page.mouse.click(spot.x, spot.y);
            await waitFrames(150);
            if ((await q({ type: 'sim' })).selected.length === 0) return spot;
          }
          return null;
        };
        const clearedAt = await groundClick();
        add(ux, 'clicking open ground deselects the Town Center', !!clearedAt,
          clearedAt ? `cleared by a click at ${JSON.stringify(clearedAt)}`
            : `selection stuck at ${JSON.stringify((await q({ type: 'sim' })).selected)}`);
        await page.keyboard.press('1');
        const recalled = await until(async () =>
          (await q({ type: 'sim' })).selected.includes(tc.id), 5000);
        add(ux, 'pressing 1 re-selects the Town Center from control group 1', !!recalled,
          `selected after 1: ${JSON.stringify((await q({ type: 'sim' })).selected)}`);
        if (recalled) {
          const badge = await until(async () =>
            (await page.evaluate(() =>
              document.querySelector('#selection-panel .control-group-badge, #selection-content .control-group-badge')?.textContent ?? null))
            || false, 4000);
          add(ux, 'the recalled Town Center wears its control-group-1 portrait badge', badge === '1',
            `selection-panel badge ${JSON.stringify(badge)}`);
        }
      } else {
        add(ux, 'control groups: Town Center selectable on screen', false,
          `town center screen ${JSON.stringify(tcScreen)} is outside the viewport`);
      }
      add(ux, 'keyboard UX session adds zero page errors',
        errors.length === errorsBeforeUx, errors.length
          ? errors.slice(errorsBeforeUx, errorsBeforeUx + 3).join(' | ') : 'none');

    }

    if (captureDir) {
      // Order captures deterministically 01..08 matching CANONICAL_CAPTURE_SPECS.
      const ordered = CANONICAL_CAPTURE_SPECS
        .map(spec => captures.find(c => c.id === spec.id))
        .filter(Boolean);
      const indexDoc = buildCaptureIndex({
        map, seed, base: baseLabel,
        viewport: { width: 1440, height: 900 },
        startedAt,
        captures: ordered,
      });
      writeFileSync(resolve(captureDir, 'capture-index.json'), `${JSON.stringify(indexDoc, null, 2)}\n`);
      add('visual oracle captures', 'wrote 8 canonical views and capture-index.json',
        ordered.length === CANONICAL_CAPTURE_SPECS.length,
        `${ordered.length}/${CANONICAL_CAPTURE_SPECS.length} PNGs under ${captureDir}`);
    }

    add('page health', 'zero uncaught page errors', errors.length === 0,
      errors.length ? errors.slice(0, 3).join(' | ') : 'none');
  } finally {
    if (browser) await browser.close();
    await server.close();
  }

  const report = {
    kind: 'browser-sweep',
    headline: `private-browser interaction sweep on ${map} seed ${seed}`,
    base: baseLabel, maps: [map], seeds: [seed],
    captureDir: captureDir ?? null,
    startedAt, results, ...summarize(results),
  };
  console.log(formatReport(report));
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
  console.log(`json report: ${out}`);
  process.exitCode = results.some(isFailure) ? 1 : 0;
};

const invoked = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invoked) {
  main().catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}
