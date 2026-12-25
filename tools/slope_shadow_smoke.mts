/** #350: paused Chromium traversal, production mesh/hotspot and shadow pixels.
 * OWNED_PUBLIC is an existing read-only publication. No import or shared server.
 * REPORT_BASELINE=1 reports failed visual acceptance, never labels it PASS.
 * RECORD_FRAMES=1 saves private, fixed-camera PNG crops for before/after review. */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { launchBrowser, newPage, root, startServer } from './smoke-harness.mjs';
import { immutableWatch } from './vite-watch.ts';
import { applyCommand, createGame, stepGame } from '../src/sim/game.ts';
import { updateVisibility } from '../src/sim/visibility.ts';
import { synchronizationHash } from '../src/shared/checksum.ts';
import { SNAPSHOT_VERSION } from '../src/dev-session.ts';
import { rulesFromManifest, TICK_SECONDS } from '../src/sim/data.ts';
import type { Command } from '../src/sim/types.ts';

const publicDir = resolve(process.env.OWNED_PUBLIC ?? join(root, 'public'));
const rules = rulesFromManifest(JSON.parse(readFileSync(join(publicDir, 'imported/aoe2/manifest.json'), 'utf8')));
const baseline = process.env.REPORT_BASELINE === '1';
const record = process.env.RECORD_FRAMES === '1';
mkdirSync(join(root, '.local'), { recursive: true });
const out = mkdtempSync(join(root, '.local', `slope350-${baseline ? 'baseline' : 'acceptance'}-`));
console.log('OUTPUT', out);
const state = createGame(350, rules);
state.terrain.fill(0); state.elevation.fill(0);
const unit = state.entities.find(e => e.kind === 'villager' && e.owner === 1)!;
assert(unit && state.width > 48 && state.height > 44);
state.entities = state.entities.filter(e => e.id === unit.id || e.kind === 'town-center');
unit.position = { x: 40.5, y: 40.5 }; unit.order = { kind: 'idle' }; unit.activity = 'idle';
// Wide plateau: the straight path crosses both ramps, with flat endpoints.
for (let y = 37; y <= 44; y++) for (let x = 42; x <= 44; x++) state.elevation[y * state.width + x] = 1;
assert(state.entities.every(e => e.id === unit.id || Math.hypot(e.position.x - 43.5, e.position.y - 40.5) > 8));
updateVisibility(state);
const { rules: ignored, ...saved } = state;
const command: Command = { kind: 'order', player: 1, entityIds: [unit.id], target: { x: 46.5, y: 40.5 } };
const port = 5378;
const server = await startServer({ root, publicDir, port, plugins: [{
  name: 'slope-shadow-measurement', enforce: 'pre',
  config: () => ({ server: { watch: immutableWatch } }),
  transform(code, file) {
    if (file.endsWith('/src/main.ts')) {
      const anchor = 'renderer.setAnimationLoop(now => {';
      assert(code.includes('let paused = false;') && code.includes(anchor));
      return code.replace('let paused = false;', 'let paused = true;').replace(anchor,
        `window.__slopeStep = () => { if (!paused || shared) throw Error('not paused solo'); stepGame(game); };\n${anchor}`);
    }
    if (file.endsWith('/src/dev-debug.ts')) {
      const anchor = 'const hot = import.meta.hot!;';
      assert(code.includes(anchor));
      return code.replace(anchor, `Object.assign(globalThis, { __slopeContext: context, __slopePixels: capturePixels }); ${anchor}`);
    }
  },
}] });
try {
  const browser = await launchBrowser();
  writeFileSync(join(out, 'process.json'), JSON.stringify({ node: process.pid, chromium: browser.process()?.pid, port }));
  try {
    const { page, errors } = await newPage(browser);
    const consoleErrors: string[] = [];
    page.on('console', msg => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });
    await page.evaluateOnNewDocument('globalThis.__name = f => f');
    await page.evaluateOnNewDocument(snapshot => sessionStorage.setItem('open-empires-lab:dev-session', JSON.stringify(snapshot)),
      { version: SNAPSHOT_VERSION, rulesOrigin: rules.origin, state: saved });
    await page.goto(`http://127.0.0.1:${port}/?solo=1`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!(window as any).__slopeContext && !!(window as any).__slopeStep,
      { timeout: 120_000, polling: 100 });
    const query = (q: object): Promise<any> => page.evaluate(q => (window as any).__empiresDebug(q), q);
    const initial = await query({ type: 'sim' });
    assert.equal(initial.tick, 0); assert.equal(initial.connection.paused, true);
    assert.equal(initial.synchronizationHash, synchronizationHash(state), 'exact fixture resumed');
    await query({ type: 'look', entity: unit.id });
    assert.deepEqual(await query({ type: 'command', command }), applyCommand(state, command));
    const rows: any[] = [], pixels: any[] = [];
    let crop: { x: number; y: number; width: number; height: number } | undefined;
    for (let i = 0; i < 400; i++) {
      stepGame(state);
      await page.evaluate(async () => {
        (window as any).__slopeStep();
        await new Promise(requestAnimationFrame); await new Promise(requestAnimationFrame);
      });
      // No simulation ticks pass while asynchronous art arrives. Never accept a
      // retained cold pose as the current frame, or drop a discontinuity sample.
      await page.waitForFunction(id => {
        const c = (window as any).__slopeContext, v = c.views.get(`e${id}`);
        if (!v?.body.mesh.visible || v.frameIndex === undefined || !v.animationState) return false;
        const cut = v.animationState.lastIndexOf('/'), name = v.animationState.slice(cut + 1);
        const art = c.assets.entities[v.animationState.slice(0, cut)];
        // animationState changes before coherentUnit can replace its old pose.
        // pendingTexture alone does not detect that retained previous frame.
        return [['body', name], ['shadow', `${name}-shadow`], ['color', `${name}-playercolor`]].every(([piece, key]) => {
          const atlas = art.atlases[key];
          if (!atlas) return piece === 'color';
          const f = atlas.frames[v.frameIndex];
          return f && (!f.w || !f.h || (v[piece].mesh.visible && !v[piece].pendingTexture
            && v[piece].textureImage === (atlas.pages?.[f.page ?? 0] ?? atlas).image));
        });
      }, { timeout: 30_000, polling: 50 }, unit.id);
      const row = await page.evaluate(id => {
        const c = (window as any).__slopeContext, g = c.game();
        const e = g.entities.find((e: any) => e.id === id), v = c.views.get(`e${id}`);
        const cut = v.animationState.lastIndexOf('/');
        const key = v.animationState.slice(0, cut), animation = v.animationState.slice(cut + 1);
        const art = c.assets.entities[key], frame = v.frameIndex;
        const piece = (name: string, sheet: string) => {
          const mesh = v[name].mesh, atlas = art.atlases[sheet];
          if (!atlas) throw Error(`missing ${key}/${sheet}`);
          const f = atlas.frames[Math.min(frame, atlas.frames.length - 1)], scale = atlas.scale ?? 1;
          // Undo the *drawn frame's* crop/hotspot, not a guessed feet offset.
          const anchor = mesh.position.clone();
          anchor.x -= f.w / (2 * scale) - f.cx / scale;
          anchor.y -= -f.h / (2 * scale) + f.cy / scale;
          mesh.parent.localToWorld(anchor);
          const screen = anchor.clone().project(c.camera), canvas = c.renderer.domElement;
          return { anchor: { x: anchor.x, y: anchor.y },
            screen: { x: (screen.x + 1) * canvas.clientWidth / 2, y: (1 - screen.y) * canvas.clientHeight / 2 },
            mesh: mesh.position.toArray(), size: mesh.scale.toArray(), hotspot: [f.cx, f.cy], scale,
            visible: mesh.visible && mesh.material.visible, texture: v[name].textureImage };
        };
        return { tick: g.tick, position: { ...e.position }, activity: e.activity, order: e.order.kind,
          animation, frame, frameInCycle: frame % art.animations[animation].frames,
          animationStartedAt: v.animationStartedAt,
          cycleFrames: art.animations[animation].frames, frameSeconds: art.animations[animation].frameSeconds,
          level: g.elevation[Math.floor(e.position.y) * g.width + Math.floor(e.position.x)],
          body: piece('body', animation), shadow: piece('shadow', `${animation}-shadow`), zoom: c.zoom() };
      }, unit.id);
      const sim = await query({ type: 'sim' });
      assert.equal(sim.tick, state.tick);
      assert.equal(sim.connection.paused, true);
      assert.equal(sim.synchronizationHash, synchronizationHash(state), `rendering must not alter authoritative sim at tick ${state.tick}`);
      rows.push({ ...row, simHash: sim.synchronizationHash,
        raise: row.body.anchor.y + (row.position.x + row.position.y) * 24,
        lockError: Math.hypot(row.body.anchor.x - row.shadow.anchor.x, row.body.anchor.y - row.shadow.anchor.y) });
      crop ??= { x: Math.floor(row.body.screen.x - 350), y: Math.floor(row.body.screen.y - 230), width: 600, height: 350 };
      if (record) await page.screenshot({ path: join(out, `frame-${String(i).padStart(4, '0')}.png`) as `${string}.png`, clip: crop });
      const zone = row.position.x < 41 ? 'low-before'
        : row.position.x > 41.75 && row.position.x < 42 ? 'ramp-up'
        : row.position.x > 43 && row.position.x < 44 ? 'high'
        : row.position.x > 44.75 && row.position.x < 45 ? 'ramp-down'
        : row.position.x > 46 ? 'low-after' : undefined;
      if (zone && !pixels.some(p => p.zone === zone)) {
        const delta = await page.evaluate(async id => {
          const w = window as any, c = w.__slopeContext, mesh = c.views.get(`e${id}`).shadow.mesh;
          const center = mesh.getWorldPosition(mesh.position.clone()).project(c.camera), canvas = c.renderer.domElement;
          const width = Math.ceil(Math.abs(mesh.scale.x * c.zoom())) + 4, height = Math.ceil(Math.abs(mesh.scale.y * c.zoom())) + 4;
          const rect = [Math.floor((center.x + 1) * canvas.clientWidth / 2 - width / 2),
            Math.floor((1 - center.y) * canvas.clientHeight / 2 - height / 2), width, height];
          const before = await w.__empiresDebug({ type: 'sim' }), visible = mesh.material.visible;
          const on = await w.__slopePixels(rect);
          let off: any;
          try { mesh.material.visible = false; off = await w.__slopePixels(rect); }
          finally { mesh.material.visible = visible; }
          const restored = await w.__slopePixels(rect), after = await w.__empiresDebug({ type: 'sim' });
          let darkened = 0, brightened = 0, sum = 0, restoreMax = 0;
          const rgb = [0, 0, 0];
          for (let p = 0; p < on.data.length; p += 4) {
            const d = [0, 1, 2].map(ch => off.data[p + ch] - on.data[p + ch]);
            const luma = d[0] * .299 + d[1] * .587 + d[2] * .114;
            if (luma > 1) darkened++; if (luma < -1) brightened++; sum += luma;
            for (let ch = 0; ch < 3; ch++) { rgb[ch] += d[ch]; restoreMax = Math.max(restoreMax, Math.abs(restored.data[p + ch] - on.data[p + ch])); }
          }
          return { rect, colorSpace: String(c.renderer.outputColorSpace), darkened, brightened,
            meanLumaDelta: sum / (on.w * on.h), meanRGBDelta: rgb.map(n => n / (on.w * on.h)), restoreMax,
            beforeHash: before.synchronizationHash, afterHash: after.synchronizationHash, tick: after.tick };
        }, unit.id);
        pixels.push({ zone, ...delta });
        assert.equal(delta.colorSpace, 'srgb');
        assert.equal(delta.beforeHash, sim.synchronizationHash); assert.equal(delta.afterHash, sim.synchronizationHash);
        assert.equal(delta.tick, row.tick);
        console.log('PIXELS', zone, JSON.stringify(delta));
      }
      if (row.order === 'idle') break;
    }
    const moving = rows.filter(r => r.activity === 'moving');
    const adjacent = rows.slice(1).map((r, i) => ({ tick: r.tick,
      raiseDelta: Math.abs(r.raise - rows[i].raise), anchorDelta: Math.abs(r.body.anchor.y - rows[i].body.anchor.y),
      distance: Math.hypot(r.position.x - rows[i].position.x, r.position.y - rows[i].position.y) }));
    const maxRaiseDelta = Math.max(...adjacent.map(r => r.raiseDelta));
    const maxStep = Math.max(...adjacent.map(r => r.distance));
    // A one-level ramp over a tile cannot jump 24px in one ~0.04-tile tick.
    // 2x the continuous slope bound permits terrain triangulation, not steps.
    const continuityLimit = 2 * 24 * maxStep + 1e-6;
    const checks = {
      arrived: rows.at(-1)?.order === 'idle' && Math.hypot(rows.at(-1).position.x - command.target.x, rows.at(-1).position.y - command.target.y) < .1,
      dense: rows.length > 80 && rows.every((r, i) => r.tick === i + 1) && maxStep < .1,
      hill: JSON.stringify(rows.map(r => r.level).filter((level, i, a) => !i || level !== a[i - 1])) === '[0,1,0]',
      // Smooth but flat rendering is not a fix: actual anchors must climb and
      // descend, and remain above the correct projected horizontal position.
      followsHill: rows.every(r => Math.abs(r.body.anchor.x - (r.position.y - r.position.x) * 48) < 1e-6
        && r.raise >= -1e-6 && r.raise <= 24 + 1e-6
        && (r.position.x > 43 && r.position.x < 44 ? Math.abs(r.raise - 24) < 1e-6 : true)
        && (r.position.x < 41 || r.position.x > 46 ? Math.abs(r.raise) < 1e-6 : true)),
      walk: moving.length > 80 && moving.every(r => r.animation.includes('walk') && r.body.visible) && new Set(moving.map(r => r.frame)).size > 4,
      walkContinuous: moving.every(r => r.frameInCycle === Math.floor((r.tick * TICK_SECONDS - r.animationStartedAt) / r.frameSeconds) % r.cycleFrames)
        && moving.slice(1).every((r, i) => (r.frameInCycle - moving[i].frameInCycle + r.cycleFrames) % r.cycleFrames <= Math.ceil(TICK_SECONDS / r.frameSeconds)),
      shadowLocked: rows.every(r => r.shadow.visible && r.lockError < 1e-6),
      shadowDarkens: pixels.length === 5 && pixels.every(p => p.darkened >= 4 && p.meanLumaDelta > .05 && p.brightened === 0 && p.restoreMax === 0),
      continuousHeight: maxRaiseDelta <= continuityLimit,
      browserErrors: errors.length === 0,
    };
    const summary = { mode: baseline ? 'BASELINE (not acceptance)' : 'ACCEPTANCE', seed: 350, unit: unit.id, command,
      samples: rows.length, moving: moving.length, walkFrames: new Set(moving.map(r => r.frame)).size,
      maxRaiseDelta, maxAnchorDelta: Math.max(...adjacent.map(r => r.anchorDelta)), continuityLimit,
      maxLockError: Math.max(...rows.map(r => r.lockError)), checks, failed: Object.keys(checks).filter(k => !checks[k as keyof typeof checks]),
      simulation: 'every browser tick matches independent Node stepping; pixel toggles preserve hashes', errors, consoleErrors, crop, publicDir };
    writeFileSync(join(out, 'samples.json'), JSON.stringify({ summary, pixels, rows, adjacent }, null, 2));
    console.log(JSON.stringify(summary, null, 2));
    // Baseline waives only the visual regressions it explicitly records.
    for (const [name, passed] of Object.entries(checks)) {
      if (baseline && ['continuousHeight', 'shadowDarkens', 'shadowLocked'].includes(name)) continue;
      assert(passed, `${name} failed; evidence: ${out}/samples.json`);
    }
    console.log(baseline ? 'BASELINE RECORDED — see failed checks; not an acceptance PASS' : 'SLOPE SHADOW SMOKE PASS');
  } finally { await browser.close(); }
} finally { await server.close(); }
