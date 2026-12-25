/** #350: three public-command walkers turn, climb and stop in paused Chromium.
 * OWNED_PUBLIC is read-only; RECORD_FRAMES=1 saves private fixed-camera crops.
 * Instrumentation exposes stepping/readback only; production motion/art is unmodified. */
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
import type { Command, Point } from '../src/sim/types.ts';
import type { DebugContext } from '../src/dev-debug.ts';
import type { EntityView } from '../src/view/sprites.ts';

declare global {
  interface Window {
    __groupContext: Omit<DebugContext, 'views'> & { views: Map<string, EntityView> };
    __groupStep(): void;
    __groupPixels(rect: [number, number, number, number]): Promise<{ data: number[]; w: number; h: number }>;
    __empiresDebug(q: object): Promise<unknown>;
  }
}
const publicDir = resolve(process.env.OWNED_PUBLIC ?? join(root, 'public'));
const rules = rulesFromManifest(JSON.parse(readFileSync(join(publicDir, 'imported/aoe2/manifest.json'), 'utf8')));
const record = process.env.RECORD_FRAMES === '1', port = 5500;
mkdirSync(join(root, '.local'), { recursive: true });
const out = mkdtempSync(join(root, '.local', 'group350-acceptance-'));
const started = Date.now();
console.log('OUTPUT', out);
const state = createGame(350, rules);
state.terrain.fill(0); state.elevation.fill(0);
const units = state.entities.filter(e => e.kind === 'villager' && e.owner === 1).slice(0, 3);
assert.equal(units.length, 3);
assert(state.width > 48 && state.height > 48);
// Keep the group separated through the stop: nav.ts intentionally separates
// overlapping stationary units; that is not a locomotion/animation discontinuity.
units.forEach((u, i) => { u.position = { x: 41, y: 38.5 + 2 * i }; u.order = { kind: 'idle' }; u.activity = 'idle'; });
const ids = units.map(u => u.id);
state.entities = state.entities.filter(e => ids.includes(e.id) || e.kind === 'town-center');
assert(state.entities.every(e => ids.includes(e.id) || Math.hypot(e.position.x - 43.5, e.position.y - 40.5) > 8));
for (let y = 37; y <= 46; y++) for (let x = 42; x <= 44; x++) state.elevation[y * state.width + x] = 1;
updateVisibility(state);
const { rules: ignored, ...saved } = state;
const turnTick = 30, stopTick = 45, lastTick = 51;
const move: Command = { kind: 'order', player: 1, entityIds: ids, target: { x: 46.5, y: 40.5 } };
const turn: Command = { kind: 'order', player: 1, entityIds: ids, target: { x: 43.5, y: 46.5 } };
const stop: Command = { kind: 'stop', player: 1, entityIds: ids };
const server = await startServer({ root, publicDir, port, plugins: [{
  name: 'group-slope-measurement', enforce: 'pre',
  config: () => ({ server: { watch: immutableWatch } }),
  // No favicon is published; avoid an unrelated automatic /favicon.ico 404.
  transformIndexHtml: html => html.replace('<head>', '<head><link rel="icon" href="data:,">'),
  transform(code, file) {
    if (file.endsWith('/src/main.ts')) {
      const anchor = 'renderer.setAnimationLoop(now => {';
      assert(code.includes('let paused = false;') && code.includes(anchor));
      return code.replace('let paused = false;', 'let paused = true;').replace(anchor,
        `window.__groupStep = () => { if (!paused || shared) throw Error('not paused solo'); stepGame(game); };\n${anchor}`);
    }
    if (file.endsWith('/src/dev-debug.ts')) {
      const anchor = 'const hot = import.meta.hot!;'; assert(code.includes(anchor));
      return code.replace(anchor, `Object.assign(globalThis, { __groupContext: context, __groupPixels: capturePixels }); ${anchor}`);
    }
  },
}] });
try {
  const browser = await launchBrowser();
  writeFileSync(join(out, 'process.json'), JSON.stringify({ node: process.pid, chromium: browser.process()?.pid, port }));
  try {
    const { page, errors } = await newPage(browser);
    const consoleErrors: { text: string; url?: string }[] = [];
    page.on('console', msg => { if (msg.type() === 'error') consoleErrors.push({ text: msg.text(), url: msg.location().url }); });
    await page.evaluateOnNewDocument('globalThis.__name = f => f');
    await page.evaluateOnNewDocument(snapshot => sessionStorage.setItem('open-empires-lab:dev-session', JSON.stringify(snapshot)),
      { version: SNAPSHOT_VERSION, rulesOrigin: rules.origin, state: saved });
    await page.goto(`http://127.0.0.1:${port}/?solo=1`, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    await page.waitForFunction(() => !!window.__groupContext && !!window.__groupStep, { timeout: 60_000 });
    const query = (q: object) => page.evaluate(q => window.__empiresDebug(q), q);
    const checkSim = async () => {
      const sim = await query({ type: 'sim' }) as { tick: number; connection: { paused: boolean }; synchronizationHash: string };
      assert.equal(sim.tick, state.tick); assert.equal(sim.connection.paused, true);
      assert.equal(sim.synchronizationHash, synchronizationHash(state), `independent sim at tick ${state.tick}`);
      return sim.synchronizationHash;
    };
    await checkSim(); // Includes exact snapshot resumption, before any commands.
    await query({ type: 'look', entity: ids[1] });
    const settle = async () => {
      await page.evaluate(async () => { await new Promise(requestAnimationFrame); await new Promise(requestAnimationFrame); });
      await page.waitForFunction(ids => ids.every(id => {
        const c = window.__groupContext, v = c.views.get(`e${id}`);
        if (!v?.animationState || v.frameIndex === undefined) return false;
        const cut = v.animationState.lastIndexOf('/'), name = v.animationState.slice(cut + 1);
        const art = c.assets?.entities[v.animationState.slice(0, cut)];
        return (['body', 'shadow', 'color'] as const).every(piece => {
          const atlas = art?.atlases[name + (piece === 'body' ? '' : piece === 'shadow' ? '-shadow' : '-playercolor')];
          if (!atlas) return piece === 'color';
          const f = atlas.frames[v.frameIndex!], p = v[piece];
          return f && (piece === 'color' && (!f.w || !f.h) || (f.w > 0 && f.h > 0 && p.mesh.visible
            && !Array.isArray(p.mesh.material) && p.mesh.material.visible && !p.pendingTexture && p.textureImage === (atlas.pages?.[f.page ?? 0] ?? atlas).image));
        });
      }), { timeout: 30_000, polling: 50 }, ids);
    };
    const collect = async () => {
      await settle();
      const simHash = await checkSim();
      const data = await page.evaluate(ids => {
        const c = window.__groupContext, g = c.game();
        return ids.map(id => {
          const e = g.entities.find(e => e.id === id)!, v = c.views.get(`e${id}`)!;
          const cut = v.animationState!.lastIndexOf('/'), animation = v.animationState!.slice(cut + 1);
          const art = c.assets!.entities[v.animationState!.slice(0, cut)], frame = v.frameIndex!;
          const piece = (name: 'body' | 'shadow') => {
            const p = v[name], mesh = p.mesh, atlas = art.atlases[animation + (name === 'shadow' ? '-shadow' : '')];
            if (Array.isArray(mesh.material)) throw Error('unexpected multi-material sprite');
            const f = atlas.frames[frame], scale = atlas.scale ?? 1;
            const anchor = mesh.position.clone();
            anchor.x -= (f.w / 2 - f.cx) / scale; anchor.y -= (-f.h / 2 + f.cy) / scale;
            mesh.parent!.localToWorld(anchor);
            const screen = anchor.clone().project(c.camera), canvas = c.renderer.domElement;
            return { anchor: { x: anchor.x, y: anchor.y }, mesh: mesh.position.toArray(), size: mesh.scale.toArray(),
              hotspot: [f.cx, f.cy], scale, texture: p.textureImage, visible: mesh.visible && mesh.material.visible,
              opacity: mesh.material.opacity, screen: { x: (screen.x + 1) * canvas.clientWidth / 2, y: (1 - screen.y) * canvas.clientHeight / 2 } };
          };
          const body = piece('body'), shadow = piece('shadow');
          return { id, position: { ...e.position }, activity: e.activity, order: e.order.kind, facing: v.facing, groupVisible: v.group.visible,
            animation, animationState: v.animationState!, animationStartedAt: v.animationStartedAt!, frame,
            cycleFrames: art.animations[animation].frames, frameSeconds: art.animations[animation].frameSeconds,
            direction: Math.floor(frame / art.animations[animation].frames), frameInCycle: frame % art.animations[animation].frames,
            level: g.elevation[Math.floor(e.position.y) * g.width + Math.floor(e.position.x)], body, shadow,
            raise: body.anchor.y + (e.position.x + e.position.y) * 24,
            lockError: Math.hypot(body.anchor.x - shadow.anchor.x, body.anchor.y - shadow.anchor.y), zoom: c.zoom() };
        });
      }, ids);
      return { tick: state.tick, simHash, units: data };
    };
    const rows: Awaited<ReturnType<typeof collect>>[] = [], boundaries: typeof rows = [];
    const commands: { tick: number; command: Command; hash: string }[] = [], pixels: object[] = [];
    let summary: object = { status: 'INCOMPLETE' };
    const persist = () => writeFileSync(join(out, 'samples.json'), JSON.stringify({ summary, commands, rows, boundaries, pixels, errors, consoleErrors }, null, 2));
    const send = async (command: Command) => {
      const result = await query({ type: 'command', command });
      assert.deepEqual(result, { ok: true }); assert.deepEqual(result, applyCommand(state, command));
      commands.push({ tick: state.tick, command, hash: await checkSim() });
      boundaries.push(await collect());
    };
    try {
      rows.push(await collect());
      await send(move);
      const crop = { x: 250, y: 180, width: 780, height: 460 };
      for (let tick = 1; tick <= lastTick; tick++) {
        stepGame(state); await page.evaluate(() => window.__groupStep());
        const row = await collect(); rows.push(row);
        if (record) await page.screenshot({ path: join(out, `frame-${String(tick).padStart(3, '0')}.png`) as `${string}.png`, clip: crop });
        // Quantitative rendered contribution, not just visible flags. Toggle materials
        // (not mesh.visible, which the live renderer refreshes), restore and compare.
        if ([turnTick, turnTick + 1, lastTick].includes(tick)) for (const id of ids) for (const layer of ['body', 'shadow'] as const) {
          const p = await page.evaluate(async (id, layer) => {
            const c = window.__groupContext, v = c.views.get(`e${id}`)!;
            const mesh = v[layer].mesh, canvas = c.renderer.domElement;
            const center = mesh.getWorldPosition(mesh.position.clone()).project(c.camera);
            const width = Math.ceil(Math.abs(mesh.scale.x * c.zoom())) + 4, height = Math.ceil(Math.abs(mesh.scale.y * c.zoom())) + 4;
            const rect: [number, number, number, number] = [Math.floor((center.x + 1) * canvas.clientWidth / 2 - width / 2),
              Math.floor((1 - center.y) * canvas.clientHeight / 2 - height / 2), width, height];
            if (rect.some(n => !Number.isFinite(n)) || rect[0] < 0 || rect[1] < 0 || rect[0] + width > canvas.clientWidth || rect[1] + height > canvas.clientHeight) throw Error('invalid/offscreen pixel crop');
            const materials = (layer === 'body' ? [v.body, v.color] : [v.shadow]).map(p => {
              if (Array.isArray(p.mesh.material)) throw Error('unexpected multi-material sprite');
              return p.mesh.material;
            });
            const visibility = materials.map(m => m.visible), on = await window.__groupPixels(rect);
            let off: typeof on;
            try { materials.forEach(m => { m.visible = false; }); off = await window.__groupPixels(rect); }
            finally { materials.forEach((m, i) => { m.visible = visibility[i]; }); }
            const restored = await window.__groupPixels(rect);
            let changed = 0, darkened = 0, brightened = 0, sum = 0, restoreMax = 0;
            for (let i = 0; i < on.data.length; i += 4) {
              const d = [0, 1, 2].map(ch => off.data[i + ch] - on.data[i + ch]);
              const luma = d[0] * .299 + d[1] * .587 + d[2] * .114;
              if (Math.max(...d.map(Math.abs)) > 1) changed++;
              if (luma > 1) darkened++; if (luma < -1) brightened++; sum += luma;
              for (let ch = 0; ch < 4; ch++) restoreMax = Math.max(restoreMax, Math.abs(restored.data[i + ch] - on.data[i + ch]));
            }
            return { id, layer, rect, changed, darkened, brightened, meanLumaDelta: sum / (on.w * on.h), restoreMax, colorSpace: String(c.renderer.outputColorSpace) };
          }, id, layer);
          pixels.push({ tick, hash: await checkSim(), ...p }); persist();
          assert.equal(p.colorSpace, 'srgb'); assert(p.changed >= 4 && p.restoreMax === 0, `visible/restored ${layer} ${id}`);
          assert(Number.isFinite(p.meanLumaDelta));
          if (layer === 'shadow') assert(p.darkened >= 4 && p.brightened === 0 && p.meanLumaDelta > .05, `shadow darkens ${id}`);
        }
        if (tick === turnTick || tick === stopTick) {
          assert(row.units.every(u => u.activity === 'moving' && u.order === 'move' && u.raise > 0 && u.raise < 24), 'command interrupts walking on the rise');
          for (let a = 0; a < units.length; a++) for (let b = a + 1; b < units.length; b++) {
            assert(Math.hypot(row.units[a].position.x - row.units[b].position.x, row.units[a].position.y - row.units[b].position.y)
              > units[a].radius + units[b].radius, 'fixture must not trigger stationary overlap separation');
          }
          await send(tick === turnTick ? turn : stop);
        }
        persist();
      }
      const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
      const angle = (a: number, b: number) => Math.abs(Math.atan2(Math.sin(a - b), Math.cos(a - b)));
      const metrics = ids.map((id, index) => {
        const samples = rows.map(r => r.units[index]), moving = samples.slice(1, stopTick + 1), idle = samples.slice(stopTick + 1);
        const before = samples[turnTick], after = samples[turnTick + 1], stopped = boundaries[2].units[index];
        const steps = samples.slice(1).map((u, i) => distance(u.position, samples[i].position));
        const raises = samples.slice(1).map((u, i) => Math.abs(u.raise - samples[i].raise));
        // Include same-tick command boundaries: stop must not teleport a mesh or
        // retain its moving art. Turn must change actual velocity AND facing/frame row.
        for (const u of [...samples, ...boundaries.map(r => r.units[index])]) {
          assert([u.position.x, u.position.y, u.facing, u.frame, u.frameSeconds, u.cycleFrames, u.animationStartedAt,
            u.raise, u.lockError, ...u.body.mesh, ...u.shadow.mesh, ...u.body.size, ...u.shadow.size,
            u.body.anchor.x, u.body.anchor.y, u.shadow.anchor.x, u.shadow.anchor.y, u.body.opacity, u.shadow.opacity].every(Number.isFinite), `finite ${id}`);
          assert(u.groupVisible && u.body.visible && u.shadow.visible && u.body.opacity > 0 && u.shadow.opacity > 0 && u.lockError < 1e-6, `registered/visible ${id}`);
          assert(Math.abs(u.body.anchor.x - (u.position.y - u.position.x) * 48) < 1e-6);
          // Independent analytic height for this wide east-facing one-level ramp.
          assert(Math.abs(u.raise - Math.max(0, Math.min(24, (u.position.x - 41) * 12))) < 1e-6, `follows rise ${id}`);
        }
        assert.equal(samples[0].level, 0); assert.equal(samples[stopTick].level, 1);
        assert(samples[0].raise === 0 && samples[stopTick].raise > 12 && samples[stopTick].raise < 24);
        assert(moving.length === stopTick && idle.length === 6);
        assert(moving.every(u => u.activity === 'moving' && u.order === 'move' && u.animation.includes('walk')));
        assert(new Set(moving.map(u => u.frameInCycle)).size > 4);
        moving.forEach((u, i) => {
          assert.equal(u.animationStartedAt, moving[0].animationStartedAt, `unreset walk clock ${id} tick ${i + 1}`);
          assert(u.frameSeconds > 0 && u.cycleFrames > 1);
          assert.equal(u.frameInCycle, Math.floor(((i + 1) * TICK_SECONDS - u.animationStartedAt) / u.frameSeconds) % u.cycleFrames);
          assert(steps[i] > 0 && steps[i] < .1);
          assert(angle(u.facing, Math.atan2(u.position.y - samples[i].position.y, u.position.x - samples[i].position.x)) < 1e-6);
          if (i) assert((u.frameInCycle - moving[i - 1].frameInCycle + u.cycleFrames) % u.cycleFrames <= Math.ceil(TICK_SECONDS / u.frameSeconds));
        });
        const headingChange = angle(before.facing, after.facing);
        assert(headingChange > .5 && before.direction !== after.direction, `actual turn ${id} ${turnTick}->${turnTick + 1}`);
        assert.equal(before.animationState, after.animationState); assert.equal(before.animationStartedAt, after.animationStartedAt);
        for (const u of [stopped, ...idle]) {
          assert(u.order === 'idle' && u.activity === 'idle' && u.animation.includes('idle'), `idle ${id}`);
          assert.equal(distance(u.position, samples[stopTick].position), 0);
          assert(distance(u.body.anchor, samples[stopTick].body.anchor) < 1e-6);
          assert.equal(u.animationStartedAt, stopTick * TICK_SECONDS);
        }
        const maxStep = Math.max(...steps), maxRaiseDelta = Math.max(...raises), continuityLimit = 2 * 24 * maxStep + 1e-6;
        assert(maxRaiseDelta <= continuityLimit, `continuous rendered height ${id}`);
        return { id, headingChange, turnFrames: [before.frame, after.frame], walkStartedAt: before.animationStartedAt,
          idleStartedAt: stopped.animationStartedAt, levels: [samples[0].level, samples[stopTick].level],
          endRaise: stopped.raise, maxStep, maxRaiseDelta, continuityLimit, maxLockError: Math.max(...samples.map(u => u.lockError)), idleSamples: idle.length };
      });
      assert(rows.length === lastTick + 1 && rows.every((r, i) => r.tick === i));
      assert.equal(pixels.length, 18); assert.deepEqual(errors, []); assert.deepEqual(consoleErrors, []);
      summary = { status: 'PASS', seed: 350, ids, turnTick, turnAppliedTick: turnTick + 1, stopTick, lastTick,
        samples: rows.length, metrics, pixelChecks: pixels.length, crop, publicDir, seconds: (Date.now() - started) / 1000,
        simulation: 'every tick and command boundary matches independent Node state; pixel toggles preserve hashes' };
      console.log(JSON.stringify(summary, null, 2)); console.log('GROUP SLOPE SMOKE PASS');
    } catch (error) {
      summary = { status: 'FAIL', error: String(error), tick: state.tick, seconds: (Date.now() - started) / 1000 };
      throw error;
    } finally { persist(); }
  } finally { await browser.close(); }
} finally { await server.close(); }
