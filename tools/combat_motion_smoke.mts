/** #350: private paused Chromium, real combat clocks, rendered UVs and death pixels.
 * OWNED_PUBLIC points at an existing read-only publication; no import/checkpoint.
 * RECORD_FRAMES=1 saves a fixed-camera crop on every tick. Evidence is private.
 * No baseline exemption: every run enforces the same acceptance. */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { MeshBasicMaterial, Object3D } from 'three';
import { launchBrowser, newPage, root, startServer } from './smoke-harness.mjs';
import { immutableWatch } from './vite-watch.ts';
import { applyCommand, createGame, stepGame, rulesForPlayer, swingSeconds, corpseAgeSeconds } from '../src/sim/game.ts';
import { unitRulesForEntity } from '../src/sim/rules.ts';
import { updateVisibility, isTileVisible } from '../src/sim/visibility.ts';
import { synchronizationHash } from '../src/shared/checksum.ts';
import { SNAPSHOT_VERSION } from '../src/dev-session.ts';
import { rulesFromManifest, TICK_SECONDS } from '../src/sim/data.ts';
import type { Command, Entity, UnitKind } from '../src/sim/types.ts';
import type { DebugContext } from '../src/dev-debug.ts';
import type { EntityView } from '../src/view/sprites.ts';
import type { ContentAssets } from '../src/view/assets.ts';

type Context = Omit<DebugContext, 'views' | 'assets'> & { views: Map<string, EntityView>; assets: ContentAssets };
type SimReply = { tick: number; synchronizationHash: string; connection: { paused: boolean } };
declare global {
  interface Window {
    __combatContext: Context;
    __combatStep(): void;
    __combatClock: { swing: typeof swingSeconds; corpse: typeof corpseAgeSeconds };
    __combatPixels(rect: [number, number, number, number]): Promise<{ data: Uint8ClampedArray; w: number; h: number }>;
    __empiresDebug(q: object): Promise<unknown>;
  }
}

const publicDir = resolve(process.env.OWNED_PUBLIC ?? join(root, 'public'));
const rules = rulesFromManifest(JSON.parse(readFileSync(join(publicDir, 'imported/aoe2/manifest.json'), 'utf8')));
const record = process.env.RECORD_FRAMES === '1';
mkdirSync(join(root, '.local'), { recursive: true });
const out = mkdtempSync(join(root, '.local', 'combat350-acceptance-'));
console.log('OUTPUT', out);
const state = createGame(350, rules);
state.terrain.fill(0); state.elevation.fill(0);
function spawnUnit(kind: UnitKind, owner: 1 | 2, x: number, y: number): Entity {
  const r = rulesForPlayer(state, owner).units[kind];
  assert(r, `No rules for ${kind}`);
  const unit: Entity = { id: state.nextId++, kind, owner, position: { x, y }, hp: r.hp, maxHp: r.hp,
    radius: r.radius, activity: 'idle', order: { kind: 'idle' } };
  state.entities.push(unit);
  return unit;
}
const archer = spawnUnit('archer', 1, 20.5, 20.5);
const guard = spawnUnit('militia', 1, 15.5, 15.5);
const victim = spawnUnit('villager', 2, 24.5, 20.5);
victim.hp = 5; // Retain the prior fixture; require >=3 real swings, not frame decreases.
// Town centres retain both players after the victim dies; they are away from combat.
state.entities = state.entities.filter(e => e.kind === 'town-center' || [archer.id, guard.id, victim.id].includes(e.id));
updateVisibility(state);
const { rules: ignored, ...saved } = state;
const command: Command = { kind: 'order', player: 1, entityIds: [archer.id], target: victim.position, targetId: victim.id };
const combat = unitRulesForEntity(state, archer);
const releaseTicks = Math.max(1, Math.round(combat.attackReleaseSeconds / TICK_SECONDS));
const cooldownTicks = Math.max(1, Math.round(combat.attackReloadSeconds / TICK_SECONDS) - releaseTicks);
const cadenceTicks = releaseTicks + cooldownTicks;
const port = 5382;
const checks: Record<string, boolean> = {};
const networkErrors: string[] = [], consoleErrors: string[] = [], browserErrors: string[] = [];
const rows: Sample[] = [];
const pixels: PixelSample[] = [];
const holds: { tick: number; frame: number; heldFrame: number; uv: number[]; heldUV: number[]; hash: string }[] = [];
let crop: { x: number; y: number; width: number; height: number } | undefined;
let failure: string | undefined;
let deathTick: number | undefined;
let stopAge: number | undefined;
const compactSamples = (samples: Sample[]) => {
  const artAnimations: Record<string, Pose['animations']> = Object.create(null);
  const compact = (pose: Pose) => {
    const { animations, info, ...rest } = pose;
    // Keep unexpected metadata changes inline so a failing trace stays lossless.
    const lookup = artAnimations[pose.key] ??= animations;
    return isDeepStrictEqual(lookup, animations) && isDeepStrictEqual(lookup[pose.animation], info) ? rest : pose;
  };
  return { artAnimations, rows: samples.map(r => ({ ...r, archer: compact(r.archer), victim: compact(r.victim) })) };
};

const persist = () => {
  writeFileSync(join(out, 'samples.json'), JSON.stringify({
    summary: { mode: 'ACCEPTANCE', seed: 350, publicDir, command, archer: archer.id, victim: victim.id,
      guard: guard.id, releaseTicks, cooldownTicks, cadenceTicks, deathTick, stopAge,
      decayCoverage: 'first three source-timed phases, not the 30-second decay terminal',
      checks, failed: Object.keys(checks).filter(k => !checks[k]), failure,
      networkErrors, consoleErrors, browserErrors, crop, samples: rows.length },
    ...compactSamples(rows), pixels, holds,
  }));
};
function check(name: string, passed: boolean): void {
  checks[name] = (checks[name] ?? true) && passed;
}

// Measure production mesh attributes and bound textures, not just frameIndex.
function measure(id: number) {
  const c = window.__combatContext, g = c.game();
  const e = g.entities.find(e => e.id === id), v = c.views.get(`e${id}`);
  if (!e || !v || !v.animationState || v.frameIndex === undefined) throw Error(`missing entity/view ${id}`);
  const cut = v.animationState.lastIndexOf('/'), key = v.animationState.slice(0, cut);
  const animation = v.animationState.slice(cut + 1), art = c.assets.entities[key];
  const info = art.animations[animation], frame = v.frameIndex;
  const piece = (name: 'body' | 'shadow' | 'color', sheet: string) => {
    const p = v[name], mesh = p.mesh, material = mesh.material as MeshBasicMaterial;
    const atlas = art.atlases[sheet], f = atlas?.frames[frame];
    let visible = material.visible && material.opacity > 0;
    for (let parent: Object3D | null = mesh; parent; parent = parent.parent) visible &&= parent.visible;
    const uv = mesh.geometry.getAttribute('uv');
    const actualUV = Array.from({ length: 4 }, (_, i) => [uv.getX(i), uv.getY(i)]).flat();
    const page = f && (atlas.pages?.[f.page ?? 0] ?? atlas);
    const expectedUV = f && page ? [
      (f.x + .5) / page.size[0], 1 - (f.y + .5) / page.size[1],
      (f.x + f.w - .5) / page.size[0], 1 - (f.y + .5) / page.size[1],
      (f.x + .5) / page.size[0], 1 - (f.y + f.h - .5) / page.size[1],
      (f.x + f.w - .5) / page.size[0], 1 - (f.y + f.h - .5) / page.size[1],
    ] : [];
    const scale = atlas?.scale ?? 1, anchor = mesh.position.clone();
    if (f) { anchor.x -= f.w / (2 * scale) - f.cx / scale; anchor.y -= -f.h / (2 * scale) + f.cy / scale; }
    mesh.parent?.localToWorld(anchor);
    const screen = anchor.clone().project(c.camera), canvas = c.renderer.domElement;
    const bound = p.mapNode?.value ?? material.map;
    return { visible, meshVisible: mesh.visible, nonempty: !!f && f.w > 0 && f.h > 0,
      ready: !!page && !p.pendingTexture && p.textureImage === page.image && !!bound && bound === c.assets.textures.get(page.image),
      actualUV, expectedUV, uvError: expectedUV.length ? Math.max(...actualUV.map((n, i) => Math.abs(n - expectedUV[i]))) : null,
      texture: p.textureImage, size: mesh.scale.toArray(), frameBox: f, anchor: { x: anchor.x, y: anchor.y },
      screen: { x: (screen.x + 1) * canvas.clientWidth / 2, y: (1 - screen.y) * canvas.clientHeight / 2 },
      inViewport: screen.x > -1 && screen.x < 1 && screen.y > -1 && screen.y < 1 && screen.z >= -1 && screen.z <= 1 };
  };
  return { tick: g.tick, id, position: { ...e.position }, hp: e.hp, dead: !!e.dead, activity: e.activity,
    windup: e.attackWindup, cooldown: e.attackCooldown,
    swing: window.__combatClock.swing(g, e), corpseAge: window.__combatClock.corpse(g, e),
    tileVisible: g.visibility[1].visible[Math.floor(e.position.y) * g.width + Math.floor(e.position.x)] === 1,
    animation, key, frame, frameInCycle: frame % info.frames, info, animations: art.animations,
    animationStartedAt: v.animationStartedAt, body: piece('body', animation),
    shadow: piece('shadow', `${animation}-shadow`), color: piece('color', `${animation}-playercolor`),
    zoom: c.zoom(), camera: c.camera.position.toArray() };
}
type Pose = ReturnType<typeof measure>;
type Sample = { tick: number; simHash: string; nodeHash: string; archer: Pose; victim: Pose;
  nodeSwing?: number; nodeCorpseAge?: number; startsSwing: boolean; launched: number[];
  impacts: number[]; hpLoss: number; projectiles: typeof state.projectiles };

async function pixelDelta({ id, layer }: { id: number; layer: 'body' | 'shadow' }) {
  const w = window, c = w.__combatContext, v = c.views.get(`e${id}`)!;
  const mesh = v[layer].mesh, center = mesh.getWorldPosition(mesh.position.clone()).project(c.camera);
  const canvas = c.renderer.domElement;
  const width = Math.ceil(Math.abs(mesh.scale.x * c.zoom())) + 8, height = Math.ceil(Math.abs(mesh.scale.y * c.zoom())) + 8;
  const rect: [number, number, number, number] = [Math.floor((center.x + 1) * canvas.clientWidth / 2 - width / 2),
    Math.floor((1 - center.y) * canvas.clientHeight / 2 - height / 2), width, height];
  const before = await w.__empiresDebug({ type: 'sim' }) as SimReply;
  const materials = (layer === 'body' ? [v.body, v.color] : [v.shadow]).map(p => p.mesh.material as MeshBasicMaterial);
  const visible = materials.map(m => m.visible);
  const on = await w.__combatPixels(rect);
  let off: Awaited<ReturnType<Window['__combatPixels']>>;
  try { materials.forEach(m => { m.visible = false; }); off = await w.__combatPixels(rect); }
  finally { materials.forEach((m, i) => { m.visible = visible[i]; }); }
  const restored = await w.__combatPixels(rect), after = await w.__empiresDebug({ type: 'sim' }) as SimReply;
  let changed = 0, darkened = 0, brightened = 0, restoreMax = 0;
  for (let i = 0; i < on.data.length; i += 4) {
    const delta = [0, 1, 2].map(ch => off.data[i + ch] - on.data[i + ch]);
    if (delta.some(n => Math.abs(n) > 1)) changed++;
    const luma = delta[0] * .299 + delta[1] * .587 + delta[2] * .114;
    if (luma > 1) darkened++; if (luma < -1) brightened++;
    for (let ch = 0; ch < 3; ch++) restoreMax = Math.max(restoreMax, Math.abs(restored.data[i + ch] - on.data[i + ch]));
  }
  return { id, layer, tick: after.tick, rect, colorSpace: String(c.renderer.outputColorSpace), changed, darkened,
    brightened, restoreMax, beforeHash: before.synchronizationHash, afterHash: after.synchronizationHash };
}
type PixelSample = Awaited<ReturnType<typeof pixelDelta>> & { phase: string };

const server = await startServer({ root, configFile: join(root, 'vite.config.ts'), publicDir, port, plugins: [{
  name: 'combat-motion-measurement', enforce: 'pre',
  config: () => ({ server: { watch: immutableWatch } }),
  transform(code, file) {
    if (file.endsWith('/src/main.ts')) {
      const anchor = 'renderer.setAnimationLoop(now => {';
      assert(code.includes('let paused = false;') && code.includes(anchor));
      return `import { swingSeconds as probeSwing, corpseAgeSeconds as probeCorpse } from './sim/game';\n`
        + code.replace('let paused = false;', 'let paused = true;').replace(anchor,
          `window.__combatClock = { swing: probeSwing, corpse: probeCorpse };\n`
          + `window.__combatStep = () => { if (!paused || shared) throw Error('not paused solo'); stepGame(game); };\n${anchor}`);
    }
    if (file.endsWith('/src/dev-debug.ts')) {
      const anchor = 'const hot = import.meta.hot!;';
      assert(code.includes(anchor));
      return code.replace(anchor, `Object.assign(globalThis, { __combatContext: context, __combatPixels: capturePixels }); ${anchor}`);
    }
  },
}] });
try {
  const browser = await launchBrowser();
  const handles = { node: process.pid, chromium: browser.process()?.pid, port, closed: false };
  writeFileSync(join(out, 'process.json'), JSON.stringify(handles));
  try {
    const { page } = await newPage(browser);
    page.on('pageerror', error => browserErrors.push(String(error)));
    // Suppress only the browser's optional favicon request, not any game asset.
    await page.evaluateOnNewDocument(() => {
      document.addEventListener('DOMContentLoaded', () => {
        const icon = document.createElement('link'); icon.rel = 'icon'; icon.href = 'data:,'; document.head.append(icon);
      });
    });
    page.on('console', msg => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });
    page.on('response', response => { if (response.status() >= 400) networkErrors.push(`${response.status()} ${response.url()}`); });
    page.on('requestfailed', request => networkErrors.push(`${request.failure()?.errorText} ${request.url()}`));
    await page.evaluateOnNewDocument('globalThis.__name = f => f');
    await page.evaluateOnNewDocument(snapshot => sessionStorage.setItem('open-empires-lab:dev-session', JSON.stringify(snapshot)),
      { version: SNAPSHOT_VERSION, rulesOrigin: rules.origin, state: saved });
    await page.goto(`http://127.0.0.1:${port}/?solo=1`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!window.__combatContext && !!window.__combatStep, { timeout: 120_000, polling: 100 });
    const sim = () => page.evaluate(async () => await window.__empiresDebug({ type: 'sim' }) as SimReply);
    const initial = await sim();
    assert.equal(initial.tick, 0); assert.equal(initial.connection.paused, true);
    assert.equal(initial.synchronizationHash, synchronizationHash(state), 'exact fixture resumed');
    await page.evaluate(id => window.__empiresDebug({ type: 'look', entity: id }), archer.id);
    assert.deepEqual(await page.evaluate(command => window.__empiresDebug({ type: 'command', command }), command), applyCommand(state, command));

    // Bounded failure deadline only. Success follows actual death/decay art.
    for (let i = 0; i < 500; i++) {
      const oldWindup = archer.attackWindup, oldCooldown = archer.attackCooldown ?? 0;
      const oldHp = victim.hp, priorShots = structuredClone(state.projectiles);
      stepGame(state);
      await page.evaluate(async () => {
        window.__combatStep();
        await new Promise(requestAnimationFrame); await new Promise(requestAnimationFrame);
      });
      // Pause both clocks while cold art arrives; never skip a sample or accept
      // the retained previous pose. Both living and dead victim are required.
      await page.waitForFunction(ids => ids.every(id => {
        const c = window.__combatContext, v = c.views.get(`e${id}`), e = c.game().entities.find(e => e.id === id);
        if (!v?.animationState || v.frameIndex === undefined || !e) return false;
        const cut = v.animationState.lastIndexOf('/'), name = v.animationState.slice(cut + 1);
        const art = c.assets.entities[v.animationState.slice(0, cut)];
        return (['body', 'shadow', 'color'] as const).every(piece => {
          if (piece !== 'body' && e.dead) return true; // Production hides death masks; assert below.
          const key = piece === 'body' ? name : `${name}-${piece === 'color' ? 'playercolor' : 'shadow'}`;
          const atlas = art.atlases[key];
          if (!atlas) return piece === 'color';
          const f = atlas.frames[v.frameIndex!], p = v[piece];
          return !!f && (!f.w || !f.h || (!p.pendingTexture && p.textureImage === (atlas.pages?.[f.page ?? 0] ?? atlas).image));
        });
      }), { timeout: 30_000, polling: 50 }, [archer.id, victim.id]).catch(async error => {
        const poses = await Promise.allSettled([page.evaluate(measure, archer.id), page.evaluate(measure, victim.id)]);
        writeFileSync(join(out, 'loader-failure.json'), JSON.stringify({ tick: state.tick, poses }, null, 2));
        await page.screenshot({ path: join(out, 'loader-failure.png'), ...(crop ? { clip: crop } : {}) });
        throw error;
      });
      const a = await page.evaluate(measure, archer.id), v = await page.evaluate(measure, victim.id);
      const s = await sim(), hash = synchronizationHash(state);
      const launched = state.projectiles.filter(p => p.shooterId === archer.id && !priorShots.some(old => old.id === p.id)).map(p => p.id);
      const impacts = priorShots.filter(p => p.shooterId === archer.id && !p.impact
        && (!state.projectiles.some(next => next.id === p.id) || state.projectiles.find(next => next.id === p.id)?.impact)).map(p => p.id);
      const startsSwing = oldWindup === undefined && oldCooldown === 0 && archer.attackWindup !== undefined;
      rows.push({ tick: state.tick, simHash: s.synchronizationHash, nodeHash: hash, archer: a, victim: v,
        nodeSwing: swingSeconds(state, archer), nodeCorpseAge: corpseAgeSeconds(state, victim),
        startsSwing, launched, impacts, hpLoss: oldHp - victim.hp, projectiles: structuredClone(state.projectiles) });
      check('synchronizedEveryTick', s.tick === state.tick && s.connection.paused && s.synchronizationHash === hash
        && a.tick === state.tick && v.tick === state.tick && a.swing === swingSeconds(state, archer)
        && v.corpseAge === corpseAgeSeconds(state, victim) && a.windup === archer.attackWindup && a.cooldown === archer.attackCooldown);
      check('bothBodiesVisible', [a, v].every(p => p.body.visible && p.body.inViewport && p.body.nonempty));
      check('realBoundUVs', [a, v].every(p => p.body.ready && p.body.uvError !== null && p.body.uvError < 1e-6
        && (p.dead ? !p.color.visible : !p.color.nonempty || (p.color.visible && p.color.ready && p.color.uvError !== null && p.color.uvError < 1e-6))));
      check('victimNotInFogIncludingDeath', v.tileVisible && isTileVisible(state, 1, victim.position.x, victim.position.y));
      check('livingShadowsThenHidden', a.shadow.visible && a.shadow.ready && a.shadow.uvError !== null && a.shadow.uvError < 1e-6
        && (v.dead ? !v.shadow.visible && !v.shadow.meshVisible : v.shadow.visible && v.shadow.ready && v.shadow.uvError !== null && v.shadow.uvError < 1e-6));
      const attack = a.animations.attack;
      assert(attack && attack.frameSeconds > 0 && attack.frames > 1, 'real timed attack art required');
      if (a.swing !== undefined) {
        const active = a.swing < attack.frames * attack.frameSeconds;
        check('attackOnSimulationClock', a.animation === (active ? 'attack' : 'idle')
          && (!active || a.frameInCycle === Math.min(attack.frames - 1, Math.floor(a.swing / attack.frameSeconds))));
      }
      if (launched.length) check('releaseOnSimulationClock', a.swing === releaseTicks * TICK_SECONDS
        && a.windup === undefined && a.cooldown === cooldownTicks && a.animation === 'attack');
      if (oldHp !== victim.hp) check('damageOnlyOnProjectileImpact', oldHp > victim.hp && impacts.length > 0);
      if (v.dead) {
        deathTick ??= state.tick;
        const dying = v.animations.death, decay = v.animations.decay;
        assert(dying && decay && dying.frameSeconds > 0 && decay.frameSeconds > 0 && decay.frames >= 3);
        const duration = dying.frames * dying.frameSeconds, age = v.corpseAge!;
        stopAge ??= duration + 2 * decay.frameSeconds + TICK_SECONDS;
        const isDeath = age < duration, info = isDeath ? dying : decay;
        const expected = Math.min(info.frames - 1, Math.floor((isDeath ? age : age - duration) / info.frameSeconds));
        check('deathAndCorpseOnSimulationClock', age !== undefined && v.animation === (isDeath ? 'death' : 'decay') && v.frameInCycle === expected);
      }
      crop ??= { x: Math.floor(Math.min(a.body.screen.x, v.body.screen.x) - 110),
        y: Math.floor(Math.min(a.body.screen.y, v.body.screen.y) - 180),
        width: Math.ceil(Math.abs(a.body.screen.x - v.body.screen.x) + 220),
        height: Math.ceil(Math.abs(a.body.screen.y - v.body.screen.y) + 270) };
      check('fixedCamera', a.zoom === rows[0].archer.zoom && JSON.stringify(a.camera) === JSON.stringify(rows[0].archer.camera));
      const deathDuration = v.animations.death.frames * v.animations.death.frameSeconds;
      const finalDeathSample = v.animation === 'death' && v.corpseAge! + TICK_SECONDS >= deathDuration;
      const phase = !v.dead ? 'living' : v.animation !== 'death' ? 'corpse'
        : finalDeathSample ? 'death-end' : v.corpseAge! >= deathDuration / 2 ? 'death-mid' : 'death';
      if (!pixels.some(p => p.phase === phase)) {
        for (const layer of ['body', 'shadow'] as const) {
          const p = await page.evaluate(pixelDelta, { id: victim.id, layer });
          pixels.push({ phase, ...p });
          check('pixelProbesPreserveState', p.tick === state.tick && p.beforeHash === hash && p.afterHash === hash && p.restoreMax === 0 && p.colorSpace === 'srgb');
          check(`${phase}-${layer}-pixels`, layer === 'body' ? p.changed >= 4
            : phase === 'living' ? p.darkened >= 4 && p.brightened === 0 : p.changed === 0);
        }
        await page.screenshot({ path: join(out, `${phase}.png`), clip: crop });
      }
      if (record) await page.screenshot({ path: join(out, `frame-${String(state.tick).padStart(4, '0')}.png`), clip: crop });
      if (finalDeathSample) {
        // 20 Hz simulation samples 30 fps female death art: frame 44 is between
        // ticks, so the final reachable pose is 43. Do not invent an extra sim
        // tick or require an unsampled frame. Verify the actual terminal phase
        // remains fixed over additional renders, then transitions to decay.
        await page.evaluate(async () => { await new Promise(requestAnimationFrame); await new Promise(requestAnimationFrame); });
        const held = await page.evaluate(measure, victim.id), heldSim = await sim();
        holds.push({ tick: v.tick, frame: v.frameInCycle, heldFrame: held.frameInCycle,
          uv: v.body.actualUV, heldUV: held.body.actualUV, hash: heldSim.synchronizationHash });
        check('deathTerminalPhaseHolds', heldSim.synchronizationHash === hash && held.tick === v.tick
          && held.body.visible && held.animation === 'death' && held.frame === v.frame
          && JSON.stringify(held.body.actualUV) === JSON.stringify(v.body.actualUV));
      }
      persist();
      if (v.dead && stopAge !== undefined && v.corpseAge! >= stopAge) break;
    }
    const starts = rows.filter(r => r.startsSwing), releases = rows.filter(r => r.launched.length);
    const deaths = rows.filter(r => r.victim.animation === 'death'), corpses = rows.filter(r => r.victim.animation === 'decay');
    check('threeGenuineSwings', starts.length >= 3 && releases.length === starts.length);
    check('measuredAttackCadence', starts.slice(1).every((r, i) => r.tick - starts[i].tick === cadenceTicks)
      && releases.every((r, i) => r.tick - starts[i].tick === releaseTicks - 1));
    check('idleBetweenSwings', starts.slice(1).every((r, i) => rows.some(p => p.tick > starts[i].tick && p.tick < r.tick
      && p.archer.animation === 'idle' && p.archer.activity === 'attacking')));
    check('continuousWithinGenuineSwing', starts.every((start, i) => {
      const attackRows = rows.filter(r => r.tick >= start.tick && r.tick < (starts[i + 1]?.tick ?? Infinity) && r.archer.animation === 'attack');
      return attackRows.length > 5 && new Set(attackRows.map(r => JSON.stringify(r.archer.body.actualUV))).size > 5
        && attackRows.slice(1).every((r, j) => r.tick === attackRows[j].tick + 1 && r.archer.frameInCycle >= attackRows[j].archer.frameInCycle
          && r.archer.frameInCycle - attackRows[j].archer.frameInCycle <= Math.ceil(TICK_SECONDS / r.archer.info.frameSeconds));
    }));
    check('victimDiedFromImpact', deathTick !== undefined && rows.some(r => r.tick === deathTick && r.hpLoss > 0 && r.impacts.length > 0));
    const lastDeath = deaths.at(-1)?.victim, firstCorpse = corpses[0]?.victim;
    // The final sampled death frame must be exactly the last tick before the
    // imported duration, not an arbitrary early pose or a wrapped animation.
    const dyingDuration = lastDeath ? lastDeath.info.frames * lastDeath.info.frameSeconds : 0;
    check('visibleDeathProgressAndSampledTerminal', deaths.length > 5 && deaths[0].victim.frameInCycle === 0
      && new Set(deaths.map(r => JSON.stringify(r.victim.body.actualUV))).size > 5
      && !!lastDeath && !!firstCorpse && holds.length === 1
      && lastDeath.corpseAge! < dyingDuration && lastDeath.corpseAge! + TICK_SECONDS >= dyingDuration
      && firstCorpse.tick === lastDeath.tick + 1 && firstCorpse.corpseAge! >= dyingDuration
      && lastDeath.frameInCycle === Math.min(lastDeath.info.frames - 1, Math.floor(lastDeath.corpseAge! / lastDeath.info.frameSeconds))
      && deaths.slice(1).every((r, i) => r.victim.frameInCycle >= deaths[i].victim.frameInCycle));
    check('meaningfulCorpseProgressAndHold', corpses.length > 2 && corpses[0].victim.frameInCycle === 0
      && new Set(corpses.map(r => JSON.stringify(r.victim.body.actualUV))).size >= 3
      && corpses.at(-1)!.victim.frameInCycle === 2 && corpses.at(-2)!.victim.frameInCycle === 2
      && corpses.slice(1).every((r, i) => r.victim.frameInCycle >= corpses[i].victim.frameInCycle));
    check('completedArtDrivenWindow', stopAge !== undefined && (rows.at(-1)?.victim.corpseAge ?? -1) >= stopAge);
    check('denseTicks', rows.every((r, i) => r.tick === i + 1));
    check('browserErrors', browserErrors.length === 0 && consoleErrors.length === 0);
    check('noNetworkFailures', networkErrors.length === 0);
    persist();
    console.log(JSON.stringify({ samples: rows.length, starts: starts.map(r => r.tick), releases: releases.map(r => r.tick),
      impacts: rows.filter(r => r.hpLoss > 0).map(r => ({ tick: r.tick, damage: r.hpLoss })), deathTick, stopAge, checks }, null, 2));
    assert(Object.values(checks).every(Boolean), `failed: ${Object.keys(checks).filter(k => !checks[k]).join(', ')}; ${out}/samples.json`);
    console.log('COMBAT MOTION SMOKE PASS');
  } catch (error) {
    failure = error instanceof Error ? error.stack : String(error); persist(); throw error;
  } finally {
    await browser.close(); handles.closed = true;
    writeFileSync(join(out, 'process.json'), JSON.stringify(handles));
  }
} finally { await server.close(); }
