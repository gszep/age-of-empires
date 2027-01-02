import * as THREE from 'three/webgpu';
import { describe, expect, it } from 'vitest';
import { synchronizationHash } from '../shared/checksum';
import { FALLBACK_RULES, TICK_SECONDS } from '../sim/data';
import { applyCommand, createGame, stepGame } from '../sim/game';
import type { Point, Projectile } from '../sim/types';
import type { Atlas, ContentAssets, ParticleEffect } from './assets';
import { EffectPlayer } from './effects';
import { isoToWorld, worldToIso } from './iso';
import { createEntityView, createProjectileView, updateEntityView, updateProjectileView } from './sprites';
import { addTextures, atlas, fakeAssets } from './test-helpers/sprite-assets';
import {
  authoritativeSoundPose,
  projectileFlightMetrics,
  SlideCounter,
  SoloInterpolation,
  soloInterpolationAlpha,
  soloMotionTime,
} from './unit-motion';
import { WorldSounds, type SoundPose } from './world-sounds';

function makeProjectile(overrides: Partial<Projectile> = {}): Projectile {
  return {
    id: 1,
    owner: 1,
    shooterId: 10,
    targetId: 0,
    origin: { x: 40, y: 40 },
    position: { x: 40, y: 40 },
    aim: { x: 54, y: 40 },
    speed: 3.5,
    attacks: [{ class: 11, amount: 250 }],
    launchHeight: 9.5,
    art: 'trebuchet-rock',
    ...overrides,
  };
}

describe('projectileFlightMetrics (#465 P0-2)', () => {
  it('computes full heading, span, and 0..1 progress from origin -> aim for attack-ground (targetId === 0)', () => {
    const shot = makeProjectile({
      targetId: 0,
      origin: { x: 20, y: 30 },
      aim: { x: 28, y: 36 }, // dx=8, dy=6 -> span=10
      launchHeight: 1.8,
      art: 'mangonel-stone',
    });

    const atLaunch = projectileFlightMetrics(shot, { x: 20, y: 30 });
    expect(atLaunch.span).toBeCloseTo(10, 10);
    expect(atLaunch.flown).toBeCloseTo(0, 10);
    expect(atLaunch.progress).toBeCloseTo(0, 10);
    expect(atLaunch.heading).toBeCloseTo(Math.atan2(6, 8), 10);

    const atMid = projectileFlightMetrics(shot, { x: 24, y: 33 });
    expect(atMid.span).toBeCloseTo(10, 10);
    expect(atMid.flown).toBeCloseTo(5, 10);
    expect(atMid.progress).toBeCloseTo(0.5, 10);
    expect(atMid.heading).toBeCloseTo(Math.atan2(6, 8), 10);

    const atImpact = projectileFlightMetrics(shot, { x: 28, y: 36 });
    expect(atImpact.progress).toBeCloseTo(1, 10);
    // Heading stays valid at the landing point (never snaps to 0).
    expect(atImpact.heading).toBeCloseTo(Math.atan2(6, 8), 10);
  });

  it('produces a true elevated parabolic arc in updateProjectileView for attack-ground, dead targets, and moving targets', () => {
    const rockAtlas: Atlas = {
      image: 'rock',
      size: [64, 32],
      framesInFile: 2,
      scale: 2,
      frames: [
        { x: 0, y: 0, w: 32, h: 32, cx: 16, cy: 16 },
        { x: 32, y: 0, w: 32, h: 32, cx: 16, cy: 16 },
      ],
    };
    const assets: ContentAssets = {
      textures: new Map([['rock', new THREE.Texture()]]),
      entities: {
        'trebuchet-rock': {
          category: 'projectile',
          projectile: { arc: 0.65 },
          animations: { idle: { frames: 2, directions: 1, frameSeconds: 0.0155, mirroringMode: 0 } },
          atlases: { idle: rockAtlas },
        },
        arrow: {
          category: 'projectile',
          projectile: { arc: 0.05 },
          animations: { idle: { frames: 2, directions: 1, frameSeconds: 0, mirroringMode: 0 } },
          atlases: { idle: rockAtlas },
        },
      },
      particles: {},
      skins: new Map(),
      playerRamps: new Map(),
      terrain: {},
      ages: [],
    };

    // Attack-ground shot flying South-West (targetId === 0 -> no target entity).
    const shot = makeProjectile({
      targetId: 0,
      origin: { x: 40, y: 40 },
      aim: { x: 30, y: 50 },
      launchHeight: 9.5,
    });
    const view = createProjectileView();

    // At launch: sits at launchHeight (HEIGHT_PIXELS = TILE_H / 2 = 24 -> 9.5 * 24 = 228 px above ground).
    const m0 = projectileFlightMetrics(shot, shot.origin);
    updateProjectileView(view, assets, shot.origin, m0.heading, m0.progress, m0.span, shot.launchHeight, 'trebuchet-rock', 0, 0);
    expect(view.body.mesh.position.y).toBeCloseTo(worldToIso(40, 40).y + 9.5 * 24, 4);

    // At midpoint: launchHeight*0.5 + 4*arc*span*0.25 above ground.
    const mid: Point = { x: 35, y: 45 };
    const mMid = projectileFlightMetrics(shot, mid);
    updateProjectileView(view, assets, mid, mMid.heading, mMid.progress, mMid.span, shot.launchHeight, 'trebuchet-rock', 0.25, 0);
    const expectedHeightTiles = 9.5 * 0.5 + 4 * 0.65 * Math.hypot(-10, 10) * 0.25;
    expect(view.body.mesh.position.y).toBeCloseTo(worldToIso(35, 45).y + expectedHeightTiles * 24, 4);

    // Target died or moved elsewhere: metrics depend strictly on origin -> aim, never targetId.
    const missedShot = makeProjectile({
      targetId: 9999,
      origin: { x: 10, y: 10 },
      aim: { x: 10, y: 20 },
      launchHeight: 1.8,
    });
    const mDead = projectileFlightMetrics(missedShot, { x: 10, y: 15 });
    expect(mDead.heading).toBeCloseTo(Math.PI / 2, 10);
    expect(mDead.span).toBeCloseTo(10, 10);
    expect(mDead.progress).toBeCloseTo(0.5, 10);
  });

  it('tracks impact progress cleanly and clamps overshoot / degenerate zero-span shots', () => {
    const impactShot = makeProjectile({
      origin: { x: 10, y: 10 },
      aim: { x: 20, y: 10 },
      impact: { effect: 'impact', remainingTicks: 3, totalTicks: 10 },
    });
    const mImpact = projectileFlightMetrics(impactShot, { x: 18, y: 10 });
    expect(mImpact.progress).toBeCloseTo(0.7, 10);
    expect(mImpact.span).toBeCloseTo(10, 10);
    expect(mImpact.heading).toBeCloseTo(0, 10);

    // Overshoot past aim clamps to 1.
    const mOver = projectileFlightMetrics(
      makeProjectile({ origin: { x: 0, y: 0 }, aim: { x: 4, y: 0 } }),
      { x: 5.5, y: 0 },
    );
    expect(mOver.progress).toBe(1);

    // Zero-span shot has finite 0 heading and 0 progress.
    const mZero = projectileFlightMetrics(
      makeProjectile({ origin: { x: 5, y: 5 }, aim: { x: 5, y: 5 } }),
      { x: 5, y: 5 },
    );
    expect(mZero).toEqual({ heading: 0, span: 0, flown: 0, progress: 0 });

    // Zero totalTicks impact does not produce NaN.
    const mZeroImpact = projectileFlightMetrics(
      makeProjectile({ impact: { effect: 'impact', remainingTicks: 0, totalTicks: 0 } }),
      { x: 54, y: 40 },
    );
    expect(mZeroImpact.progress).toBe(1);
  });
});

describe('soloMotionTime & soloInterpolationAlpha (#465 P0-5)', () => {
  it('advances smoothly and monotonically at 60/120 Hz and guards FP tick-boundary drift', () => {
    let t = 0;
    const samples: number[] = [];
    // Simulate 12 frames at 60 Hz across 4 ticks (dt = 1/60 s, TICK_SECONDS = 0.05 s).
    let tick = 0;
    let acc = 0;
    for (let frame = 0; frame < 12; frame++) {
      acc += 1 / 60;
      while (acc >= TICK_SECONDS) {
        tick++;
        acc -= TICK_SECONDS;
      }
      const next = soloMotionTime(t, tick, acc, false);
      expect(next).toBeGreaterThanOrEqual(t);
      t = next;
      samples.push(t);
    }
    // Every consecutive frame is strictly distinct (not stepped at 20 Hz!).
    for (let i = 1; i < samples.length; i++) {
      expect(samples[i]).toBeGreaterThan(samples[i - 1] + 0.01);
    }
    // Exact FP drift boundary guard: slightly above tickTime on rollover stays monotonic.
    expect(soloMotionTime(0.05000000000000001, 1, 0, false)).toBe(0.05000000000000001);
  });

  it('freezes cleanly on pause without stepping backwards, and snaps crisply on replay step or reset', () => {
    // Running mid-tick at tick 100 (5.032s).
    let t = soloMotionTime(5.016, 100, 0.032, false);
    expect(t).toBeCloseTo(5.032, 10);

    // Pause on tick 100: stays frozen at 5.032 (never jumps backwards to 5.000!).
    for (let i = 0; i < 5; i++) {
      t = soloMotionTime(t, 100, 0.032, true);
      expect(t).toBeCloseTo(5.032, 10);
    }

    // Resume on tick 100: continues smoothly from 5.032 -> 5.048.
    t = soloMotionTime(t, 100, 0.048, false);
    expect(t).toBeCloseTo(5.048, 10);

    // Pause again and single-step replay to tick 101, then multi-step to tick 111.
    t = soloMotionTime(t, 100, 0.048, true);
    expect(t).toBeCloseTo(5.048, 10);
    t = soloMotionTime(t, 101, 0, true);
    expect(t).toBeCloseTo(101 * TICK_SECONDS, 10);
    t = soloMotionTime(t, 111, 0, true);
    expect(t).toBeCloseTo(111 * TICK_SECONDS, 10);

    // Map reset / new match at tick 0 resets cleanly from arbitrary high clock.
    expect(soloMotionTime(600, 0, 0, false)).toBe(0);
    expect(soloMotionTime(600, 0, 0, true)).toBe(0);
  });

  it('clamps soloInterpolationAlpha to 1 when frozen and [0, 1] when running', () => {
    expect(soloInterpolationAlpha(0.025, true)).toBe(1);
    expect(soloInterpolationAlpha(0, true)).toBe(1);
    expect(soloInterpolationAlpha(0, false)).toBe(0);
    expect(soloInterpolationAlpha(-0.01, false)).toBe(0);
    expect(soloInterpolationAlpha(0.025, false)).toBeCloseTo(0.5, 10);
    expect(soloInterpolationAlpha(0.09, false)).toBe(1);
    expect(soloInterpolationAlpha(Number.NaN, false)).toBe(0);
  });
});

describe('SoloInterpolation (#465 P0-5)', () => {
  it('snapshots living units, animals, and projectiles via nonResRefs and interpolates without cross-entity aliasing', () => {
    const state = createGame(465, FALLBACK_RULES);
    const units = state.entities.filter(e => e.owner === 1 && e.kind === 'villager');
    const [u1, u2] = units;
    const deadUnit = state.entities.find(e => e.owner === 2 && e.kind === 'villager')!;
    deadUnit.dead = true;
    const tree = state.entities.find(e => e.kind === 'resource')!;
    const sheep = state.entities.find(e => e.kind === 'sheep');
    const proj = makeProjectile({ id: 9001, position: { x: 20, y: 20 }, aim: { x: 30, y: 20 } });
    state.projectiles.push(proj);

    u1.position = { x: 10, y: 10 };
    u2.position = { x: 15, y: 20 };
    if (sheep) sheep.position = { x: 30, y: 30 };

    const solo = new SoloInterpolation();
    solo.snapshot(state);

    // Dead units and static resources are not tracked; living units, animals, and projectiles are.
    expect(solo.trackedProjectileCount).toBe(1);
    expect(solo.trackedEntityCount).toBeGreaterThanOrEqual(2);

    // Advance positions by one tick.
    u1.position = { x: 11, y: 10 };
    u2.position = { x: 15, y: 22 };
    if (sheep) sheep.position = { x: 30.5, y: 30 };
    proj.position = { x: 22, y: 20 };
    deadUnit.position = { x: 99, y: 99 };

    solo.setAlpha(0.25);
    const p1 = solo.renderPosition(u1);
    const p2 = solo.renderPosition(u2);
    // Calling renderPosition(u2) must NOT overwrite p1!
    expect(p1).toEqual({ x: 10.25, y: 10 });
    expect(p2).toEqual({ x: 15, y: 20.5 });
    if (sheep) expect(solo.renderPosition(sheep)).toEqual({ x: 30.125, y: 30 });
    expect(solo.renderProjectile(proj)).toEqual({ x: 20.5, y: 20 });
    // Dead unit and resource fall straight through to authoritative position.
    expect(solo.renderPosition(deadUnit)).toBe(deadUnit.position);
    expect(solo.renderPosition(tree)).toBe(tree.position);

    // Alpha = 1 returns authoritative positions directly.
    solo.setAlpha(1);
    expect(solo.renderPosition(u1)).toBe(u1.position);
    expect(solo.renderProjectile(proj)).toBe(proj.position);

    // Clear resets tracked counts & alpha to 1 (e.g. map reset / pause / replay jump).
    solo.clear();
    expect(solo.trackedEntityCount).toBe(0);
    expect(solo.trackedProjectileCount).toBe(0);
    expect(solo.currentAlpha).toBe(1);
    solo.setAlpha(0.5);
    expect(solo.renderPosition(u1)).toBe(u1.position);
  });

  it('integrates smoothly with UnitMotion in solo 60 Hz playback with zero slides and unchanged sim hash', () => {
    const state = createGame(4651, FALLBACK_RULES);
    state.elevation.fill(0);
    const unit = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
    unit.position = { x: 40, y: 40 };
    expect(applyCommand(state, { kind: 'order', player: 1, entityIds: [unit.id], target: { x: 48, y: 40 } }).ok).toBe(true);

    const assets = fakeAssets();
    const art = assets.entities.villager;
    for (const name of ['idle', 'walk', 'carry', 'work', 'attack']) {
      art.animations[name] = { frames: 20, directions: 8, frameSeconds: 0.025, mirroringMode: 0 };
      for (const image of [name, `${name}-shadow`]) {
        const sheet = art.atlases[image] = atlas(image);
        sheet.framesInFile = 160;
        sheet.frames = Array(160).fill(sheet.frames[0]);
        addTextures(assets.textures, [image]);
      }
    }

    const view = createEntityView(assets, unit);
    const slides = new SlideCounter();
    const solo = new SoloInterpolation();
    let acc = 0;
    let motionTime = 0;
    const drawnX: number[] = [];
    const framesSeen = new Set<number>();

    updateEntityView(view, assets, state, unit, 0, undefined, unit.position, 0);
    for (let frame = 1; frame <= 18; frame++) {
      acc += 1 / 60;
      while (acc >= TICK_SECONDS) {
        solo.snapshot(state);
        stepGame(state);
        acc -= TICK_SECONDS;
      }
      const hashBefore = synchronizationHash(state);
      solo.setAlpha(soloInterpolationAlpha(acc, false));
      motionTime = soloMotionTime(motionTime, state.tick, acc, false);
      const sample = solo.renderPosition(unit);
      updateEntityView(view, assets, state, unit, motionTime, undefined, sample, motionTime);
      expect(synchronizationHash(state)).toBe(hashBefore);

      const anchor = isoToWorld(view.body.mesh.position.x, view.body.mesh.position.y);
      slides.observe(anchor, view.poseAnimation, view.motion!.snapped);
      drawnX.push(anchor.x);
      framesSeen.add(view.frameIndex!);
    }

    expect(slides.count).toBe(0);
    // Movement happens on sub-tick 60 Hz frames, not only every 3rd frame!
    let movingFrames = 0;
    for (let i = 1; i < drawnX.length; i++) {
      if (drawnX[i] > drawnX[i - 1] + 1e-6) movingFrames++;
    }
    expect(movingFrames).toBeGreaterThanOrEqual(12);
    // 40 FPS walk animation advances smoothly through >6 distinct frames over 0.3s (20 Hz would see at most 6 ticks).
    expect(framesSeen.size).toBeGreaterThan(6);
  });
});

describe('authoritativeSoundPose & 60 Hz audio/effect invariants (#465 P0-5)', () => {
  it('prevents WorldSounds double-firing across 60 Hz sub-tick motionTime frames during an attack swing', () => {
    const state = createGame(4652, FALLBACK_RULES);
    state.elevation.fill(0);
    const unit = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
    const target = state.entities.find(e => e.owner === 2 && e.kind === 'villager')!;
    unit.position = { x: 40, y: 40 };
    target.position = { x: 40.6, y: 40 };

    const assets = fakeAssets();
    const art = assets.entities.villager;
    art.animations.attack = {
      frames: 20,
      directions: 1,
      frameSeconds: 0.05,
      mirroringMode: 0,
      soundEvents: [{ frame: 3, event: 777 }],
    };
    art.atlases.attack = atlas('attack');
    art.atlases.attack.framesInFile = 20;
    art.atlases.attack.frames = Array(20).fill(art.atlases.attack.frames[0]);
    addTextures(assets.textures, ['attack']);

    const view = createEntityView(assets, unit);
    const worldSounds = new WorldSounds();

    // Prime baseline on idle at tick 10.
    state.tick = 10;
    updateEntityView(view, assets, state, unit, 0.5, undefined, unit.position, 0.5);
    worldSounds.poll(new Map([[unit.id, authoritativeSoundPose(state, unit, view.soundPose!)]]));

    // Start one attack swing (release = 0.25s = 5 ticks). Advance 6 ticks at 60 Hz (3 frames/tick).
    const rules = state.rules.units.villager;
    const windupTicks = Math.max(4, Math.round(rules.attackReleaseSeconds / TICK_SECONDS));
    unit.activity = 'attacking';
    unit.order = { kind: 'attack', targetId: target.id };
    unit.attackWindup = windupTicks;

    let firedCount = 0;
    let motionTime = state.tick * TICK_SECONDS;
    for (let step = 0; step < windupTicks; step++) {
      state.tick++;
      unit.attackWindup = windupTicks - step - 1;
      if (unit.attackWindup === 0) {
        unit.attackWindup = undefined;
        unit.attackCooldown = Math.round((rules.attackReloadSeconds - rules.attackReleaseSeconds) / TICK_SECONDS);
      }
      for (const acc of [0, 1 / 60, 2 / 60]) {
        motionTime = soloMotionTime(motionTime, state.tick, acc, false);
        updateEntityView(view, assets, state, unit, motionTime, undefined, unit.position, motionTime);
        expect(view.soundPose).toBeDefined();
        const safePose = authoritativeSoundPose(state, unit, view.soundPose!);
        const cues = worldSounds.poll(new Map([[unit.id, safePose]]));
        firedCount += cues.filter(c => c.event === 777).length;
      }
    }
    // Event at frame 3 must fire EXACTLY ONCE across all 60 Hz frames of the swing!
    expect(firedCount).toBe(1);
  });

  it('fires looping gather foley once per cycle at 60 Hz and stays silent while paused', () => {
    const state = createGame(4653, FALLBACK_RULES);
    const unit = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
    const tree = state.entities.find(e => e.resourceKind === 'wood')!;
    unit.position = { x: 30, y: 30 };
    tree.position = { x: 30.8, y: 30 };
    unit.activity = 'gathering';
    unit.order = { kind: 'gather', targetId: tree.id };

    const assets = fakeAssets();
    const art = assets.entities.villager;
    art.animations.work = {
      frames: 15,
      directions: 1,
      frameSeconds: 1 / 30, // 0.5s cycle at 30 FPS
      mirroringMode: 0,
      soundEvents: [{ frame: 7, event: 302290931 }],
    };
    art.atlases.work = atlas('work');
    art.atlases.work.framesInFile = 15;
    art.atlases.work.frames = Array(15).fill(art.atlases.work.frames[0]);
    addTextures(assets.textures, ['work']);
    assets.entities['villager-lumberjack'] = art;

    const view = createEntityView(assets, unit);
    const worldSounds = new WorldSounds();

    let fired = 0;
    let motionTime = 0;
    let acc = 0;
    // Run 60 frames = 1.0s = exactly 2 full 0.5s chop cycles.
    for (let frame = 0; frame < 60; frame++) {
      if (frame > 0) {
        acc += 1 / 60;
        while (acc >= TICK_SECONDS) {
          state.tick++;
          acc -= TICK_SECONDS;
        }
      }
      motionTime = soloMotionTime(motionTime, state.tick, acc, false);
      updateEntityView(view, assets, state, unit, motionTime, undefined, unit.position, motionTime);
      const safePose: SoundPose = authoritativeSoundPose(state, unit, view.soundPose!);
      fired += worldSounds.poll(new Map([[unit.id, safePose]])).length;
    }
    expect(fired).toBe(2);

    // Pause for 15 frames: zero sound cues emitted while frozen.
    let pausedFired = 0;
    for (let frame = 0; frame < 15; frame++) {
      motionTime = soloMotionTime(motionTime, state.tick, acc, true);
      updateEntityView(view, assets, state, unit, motionTime, undefined, unit.position, motionTime);
      const safePose = authoritativeSoundPose(state, unit, view.soundPose!);
      pausedFired += worldSounds.poll(new Map([[unit.id, safePose]])).length;
    }
    expect(pausedFired).toBe(0);
  });

  it('advances EffectPlayer smoothly on sub-tick motionTime and freezes cleanly when paused', () => {
    const effectAtlas: Atlas = {
      image: 'fx',
      size: [120, 20],
      framesInFile: 6,
      frames: Array.from({ length: 6 }, (_, i) => ({ x: i * 20, y: 0, w: 20, h: 20, cx: 10, cy: 10 })),
    };
    const effect: ParticleEffect = {
      atlas: effectAtlas,
      loop: false,
      cycleSeconds: [0.1, 0.1], // 60 FPS flipbook (6 frames over 0.1s = 16.67ms/frame!)
      fadeInSeconds: 0,
      fadeOutSeconds: 0,
    };
    const assets: ContentAssets = {
      particles: { fx: effect },
      textures: new Map([['fx', new THREE.Texture()]]),
      entities: {},
      ages: [],
      skins: new Map(),
      terrain: {},
      playerRamps: new Map(),
    };
    const player = new EffectPlayer(1, assets);
    player.spawn('fx', { x: 10, y: 10 }, 0, 0);

    // Advance within a single 50ms tick (0 -> 0.017 -> 0.034 -> 0.049): UV offset advances on every 60 Hz frame!
    const uvX: number[] = [];
    for (const t of [0.001, 0.018, 0.035]) {
      player.update(t, t);
      const mesh = player.group.children[0] as THREE.Mesh;
      const uv = mesh.geometry.attributes.uv as THREE.BufferAttribute;
      uvX.push(uv.getX(0));
    }
    expect(new Set(uvX).size).toBe(3);

    // Freezing motionTime holds the exact UV frame.
    const frozenUv = uvX[uvX.length - 1];
    player.update(0.035, 1.0);
    const mesh = player.group.children[0] as THREE.Mesh;
    expect((mesh.geometry.attributes.uv as THREE.BufferAttribute).getX(0)).toBe(frozenUv);
  });
});
