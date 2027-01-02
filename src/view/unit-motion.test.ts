import { expect, it } from 'vitest';
import { synchronizationHash } from '../shared/checksum';
import { TickPlayback, PLAYBACK_DELAY_MS } from '../shared/playback';
import { FALLBACK_RULES, TICK_SECONDS } from '../sim/data';
import { createGame, stepGame, swingSeconds } from '../sim/game';
import { createArmyGame } from '../sim/army-scenario';
import { assertSeatInvariant } from '../sim/army-teams';
import { canonicalSnapshot, checksumState } from '../sim/checksum';
import type { Point, Projectile } from '../sim/types';
import { isoToWorld } from './iso';
import { contextTargets, pickTarget } from './selection';
import { createEntityView, createProjectileView, renderShotPosition, updateEntityView } from './sprites';
import { addTextures, atlas, fakeAssets } from './test-helpers/sprite-assets';
import { sharedMotionTime, SlideCounter } from './unit-motion';

function fixture(speed = FALLBACK_RULES.units.villager.speed) {
  const rules = structuredClone(FALLBACK_RULES);
  rules.units.villager.speed = speed;
  const state = createGame(381, rules);
  state.elevation.fill(0);
  const unit = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
  unit.position = { x: 30, y: 30 };
  const assets = fakeAssets();
  const art = assets.entities.villager;
  for (const name of ['idle', 'walk', 'carry', 'work', 'attack']) {
    art.animations[name] = { frames: 20, directions: 8, frameSeconds: .05, mirroringMode: 0 };
    for (const image of [name, `${name}-shadow`]) {
      const sheet = art.atlases[image] = atlas(image);
      sheet.framesInFile = 160;
      sheet.frames = Array(160).fill(sheet.frames[0]);
      addTextures(assets.textures, [image]);
    }
  }
  assets.entities['villager-lumberjack'] = art;
  const view = createEntityView(assets, unit);
  const slides = new SlideCounter();
  const draw = (seconds: number, sample?: Point) => {
    updateEntityView(view, assets, state, unit, state.tick * TICK_SECONDS, undefined, sample, seconds);
    const body = view.body.mesh.position;
    const anchor = isoToWorld(body.x, body.y);
    expect(view.shadow.mesh.position).toEqual(body);
    expect(view.body.mesh.visible && view.shadow.mesh.visible).toBe(true);
    expect(anchor.x).toBeCloseTo(view.motion!.position.x, 10);
    expect(anchor.y).toBeCloseTo(view.motion!.position.y, 10);
    expect(view.body.textureImage).toBe(view.poseAnimation);
    slides.observe(anchor, view.body.textureImage, view.motion!.snapped);
    return anchor;
  };
  return { state, unit, view, assets, draw, slides };
}

it('walks out one 0.24-tile idle nudge, converges and never slides a pose (deterministic trace)', () => {
  function trace() {
    const { state, unit, view, slides, draw } = fixture();
    draw(0);
    const anchor = view.motion!.position;
    unit.position.x += .24;
    const speed = state.rules.units.villager.speed;
    const frames = [];
    let x = 30;
    for (let i = 1; i <= 15; i++) {
      state.tick = Math.ceil(i / 3);
      const before = synchronizationHash(state);
      const at = draw(i / 60);
      expect(synchronizationHash(state)).toBe(before);
      expect(view.motion!.position).toBe(anchor);
      const moved = at.x - x;
      expect(moved).toBeGreaterThanOrEqual(0);
      expect(moved).toBeLessThanOrEqual(speed * 2 / 60 + 1e-10);
      expect(view.body.textureImage).toBe(moved ? 'walk' : 'idle');
      if (i === 1) {
        expect(moved).toBeGreaterThan(0);
        expect(at.x).toBeLessThan(unit.position.x);
      }
      if (i >= 12) expect(at.x).toBeCloseTo(unit.position.x, 10);
      x = at.x;
      frames.push([x, at.y, view.facing, view.motion!.displayFacing, view.frameIndex, view.poseAnimation]);
    }
    expect(view.poseAnimation).toBe('idle');
    expect(slides.count).toBe(0);
    return frames;
  }
  expect(trace()).toEqual(trace());
});

it('adds no delay to ordinary steps, including shared subframes and the final idle arrival', () => {
  const { state, unit, view, slides, draw } = fixture();
  draw(0);
  const step = state.rules.units.villager.speed * TICK_SECONDS;
  unit.activity = 'moving';
  for (let i = 1; i <= 3; i++) {
    state.tick++;
    unit.position.x += step;
    if (i === 3) unit.activity = 'idle';
    for (const alpha of [.17, .63, .9]) {
      const sample = { x: unit.position.x - (1 - alpha) * step, y: 30 };
      draw((i - 1 + alpha) * TICK_SECONDS, sample);
      expect(view.motion!.position).toEqual(sample);
      expect(view.body.textureImage).toBe('walk');
    }
  }
  state.tick++;
  draw(.15);
  expect(view.motion!.position).toEqual(unit.position);
  expect(view.poseAnimation).toBe('walk');
  draw(.16);
  expect(view.poseAnimation).toBe('idle');
  expect(slides.count).toBe(0);
});

it('keeps solo tick steps exact across short frames but limits a small correction to walking speed', () => {
  const { state, unit, view, draw } = fixture();
  draw(0);
  const speed = state.rules.units.villager.speed;
  unit.activity = 'moving';
  state.tick++;
  unit.position.x += speed * TICK_SECONDS;
  draw(.01);
  expect(view.motion!.position).toEqual(unit.position);
  unit.activity = 'idle';
  state.tick++;
  const before = unit.position.x;
  unit.position.x += .06;
  draw(.02);
  expect(view.motion!.position.x - before).toBeCloseTo(speed * .01, 10);
  expect(view.poseAnimation).toBe('walk');
  draw(.1);
  expect(view.motion!.position).toEqual(unit.position);
});

it('never drags a retained idle frame or claims an unloaded walk was drawn', () => {
  const { state, unit, view, assets, draw, slides } = fixture();
  draw(0);
  const texture = assets.textures.get('walk')!;
  assets.textures.delete('walk');
  unit.position.x += .2;
  state.tick++;
  expect(draw(.05).x).toBe(30);
  expect(view.poseAnimation).toBe('idle');
  expect(view.soundPose).toBeUndefined();
  assets.textures.set('walk', texture);
  state.tick++;
  const at = draw(.1);
  expect(at.x).toBeGreaterThan(30);
  expect(at.x).toBeLessThan(unit.position.x);
  expect(view.poseAnimation).toBe('walk');
  expect(slides.count).toBe(0);
});

it.each([
  { speed: .8, period: 5, loadTick: Infinity },
  { speed: 2, period: 4, loadTick: 15 },
])('bounds a cold walk at $speed tiles/s by time or accumulated distance (load tick $loadTick)', ({ speed, period, loadTick }) => {
  const { state, unit, view, assets, draw, slides } = fixture(speed);
  draw(0);
  unit.activity = 'moving';
  const shadow = assets.textures.get('walk-shadow')!;
  assets.textures.delete('walk-shadow');
  let lastSnap = 0, anchor = unit.position.x;
  for (let tick = 1; tick <= 40; tick++) {
    state.tick++;
    unit.position.x += speed * TICK_SECONDS;
    if (tick === loadTick) assets.textures.set('walk-shadow', shadow);
    // Interpolated sample is still on the near side of the distance limit
    // at the fast walker's fourth tick. Check against the simulation instead.
    const sample = { x: unit.position.x - .75 * speed * TICK_SECONDS, y: 30 };
    const at = draw(tick * TICK_SECONDS, sample);
    if (tick < loadTick) {
      expect(view.poseAnimation).toBe('idle');
      expect(view.soundPose).toBeUndefined();
      const expired = tick - lastSnap === period;
      expect(view.motion!.snapped, `tick ${tick}`).toBe(expired);
      if (expired) {
        lastSnap = tick;
        anchor = unit.position.x;
        expect(draw(tick * TICK_SECONDS, sample)).toEqual(at); // no interpolation back
      }
      expect(at.x).toBeCloseTo(anchor, 10);
      expect(unit.position.x - at.x).toBeLessThanOrEqual(1 / 3);
    } else {
      expect(view.motion!.snapped).toBe(false);
      expect(view.poseAnimation).toBe('walk');
      expect(view.shadow.textureImage).toBe('walk-shadow');
      expect(at.x).toBeCloseTo(sample.x, 10);
    }
  }
  expect(slides.count).toBe(0);
});

it('uses the laden work variant, faces travel rather than the tree, and picks at the drawn feet', () => {
  const { state, unit, view, slides, draw } = fixture();
  const tree = state.entities.find(e => e.resourceKind === 'wood')!;
  tree.position = { x: 30, y: 29 };
  unit.activity = 'gathering';
  unit.order = { kind: 'gather', targetId: tree.id };
  unit.carrying = { kind: 'wood', amount: 3 };
  draw(0);
  expect(view.poseAnimation).toBe('work');
  const facing = view.motion!.displayFacing;
  unit.position.x += .2;
  state.tick++;
  const at = draw(.05);
  expect(view.animationState).toBe('villager-lumberjack/carry');
  expect(view.motion!.displayFacing).toBeGreaterThan(facing);
  const neighbour = { ...unit, id: -1, position: { x: at.x + .03, y: at.y } };
  expect(pickTarget([{ entity: unit, remembered: false }, { entity: neighbour, remembered: false }],
    at, 'selection', e => e === unit ? view.motion!.position : e.position)).toBe(unit);
  for (let i = 2; i <= 6; i++) {
    state.tick++;
    draw(i * .05);
  }
  expect(view.motion!.position).toEqual(unit.position);
  expect(view.poseAnimation).toBe('work');
  expect(slides.count).toBe(0);
});

it('picks seat five at the displayed v16 separation step without moving authoritative anchors', () => {
  const state = createArmyGame(381, FALLBACK_RULES, ([1, 2, 3, 4, 5] as const).map(id => ({
    id, team: id <= 2 ? 1 : 2, civ: FALLBACK_RULES.civilization.key,
  })));
  expect(state).toMatchObject({ attackMotionVersion: 1, movingSeparationVersion: 1 });
  const [unit, neighbour] = state.entities.filter(e => e.owner === 5 && e.kind === 'villager');
  const start = { x: 50.5, y: 50.5 };
  unit.position = { ...start };
  neighbour.position = { ...start };
  const { assets } = fixture();
  const view = createEntityView(assets, unit);
  updateEntityView(view, assets, state, unit, 0);
  stepGame(state);
  assertSeatInvariant(state);
  expect(unit.position).not.toEqual(start);
  const before = [canonicalSnapshot(state), checksumState(state), synchronizationHash(state)];
  const sample = { x: (start.x + unit.position.x) / 2, y: (start.y + unit.position.y) / 2 };
  const time = sharedMotionTime(0, state.tick, TICK_SECONDS / 2);
  updateEntityView(view, assets, state, unit, TICK_SECONDS, undefined, sample, time);
  expect(view.motion!.position).toEqual(sample);
  expect(view.poseAnimation).toBe('walk');
  const at = isoToWorld(view.body.mesh.position.x, view.body.mesh.position.y);
  expect(at.x).toBeCloseTo(sample.x, 10);
  expect(at.y).toBeCloseTo(sample.y, 10);
  expect(pickTarget(contextTargets(state, 5), at, 'selection',
    e => e === unit ? view.motion!.position : e.position)).toBe(unit);
  expect([canonicalSnapshot(state), checksumState(state), synchronizationHash(state)]).toEqual(before);
});

it('snaps fresh views after garrison/transport, resyncs even nearby, and ignores stale interpolation', () => {
  const { state, unit, view, assets, draw, slides } = fixture();
  draw(0);
  state.tick++;
  unit.position.y += 8;
  draw(.05, { x: 30, y: 31 });
  expect(view.motion!.snapped).toBe(true);
  expect(view.motion!.position).toEqual(unit.position);
  draw(.06, { x: 30, y: 34 });
  expect(view.motion!.position).toEqual(unit.position);
  expect(slides.count).toBe(0);
  // Same map, same id and tick, new authoritative snapshot.
  const recovered = structuredClone(state);
  const copy = recovered.entities.find(e => e.id === unit.id)!;
  copy.position.y += .15;
  updateEntityView(view, assets, recovered, copy, .07);
  expect(view.motion!.position).toEqual(copy.position);
  expect(view.poseAnimation).toBe('idle');
  // Cargo is absent from game.entities: syncScene retires its view. Unloading
  // nearby must not reuse its old anchor, even with the very same entity id.
  copy.position.x += .2;
  const landed = createEntityView(assets, copy);
  updateEntityView(landed, assets, recovered, copy, .08);
  expect(landed.motion!.position).toEqual(copy.position);
  expect(landed.poseAnimation).toBe('idle');
});

it('bounds the angle to actual travel, including reversals, right angles and the sprite row', () => {
  const { unit, view, draw } = fixture();
  const angle = (a: number, b: number) => Math.abs(Math.atan2(Math.sin(a - b), Math.cos(a - b)));
  let before = draw(0);
  for (let i = 1; i <= 32; i++) {
    const heading = i <= 3 ? [0, Math.PI, Math.PI / 2][i - 1] : i * Math.PI * 17 / 16;
    unit.position.x += .001 * Math.cos(heading);
    unit.position.y += .001 * Math.sin(heading);
    const at = draw(i * .01);
    const dx = at.x - before.x, dy = at.y - before.y;
    expect(Math.hypot(dx, dy)).toBeCloseTo(.001, 10);
    expect(angle(view.motion!.displayFacing, Math.atan2(dy, dx))).toBeLessThanOrEqual(Math.PI / 16 + 1e-9);
    const row = Math.floor(view.frameIndex! / 20);
    expect(view.soundPose!.direction).toBe(row);
    // The dimetric projection can double angular error. Eight rows round by
    // at most another 22.5 degrees. Check the actual bound sprite row too.
    expect(angle(row * Math.PI / 4, Math.atan2((dx + dy) / 2, dy - dx))).toBeLessThan(Math.PI / 4 + 1e-9);
    before = at;
  }
});

it('limits small turns at 720 degrees per second and takes the short arc across the seam', () => {
  const { unit, view, draw } = fixture();
  draw(0);
  unit.position.x += .001;
  unit.position.y += .00018;
  draw(.005);
  expect(view.motion!.displayFacing).toBeCloseTo(4 * Math.PI * .005);
  unit.position.x -= .001;
  draw(.02);
  expect(Math.abs(view.motion!.displayFacing)).toBeCloseTo(Math.PI);
  unit.position.x -= .001;
  unit.position.y -= .00001;
  draw(.03);
  expect(Math.sin(view.motion!.displayFacing)).toBeCloseTo(-.01, 4);
  expect(Math.cos(view.motion!.displayFacing)).toBeCloseTo(-1, 3);
});

it('does not translate a retained walk facing the opposite way while the new pages are cold', () => {
  const { unit, view, assets, draw } = fixture();
  draw(0);
  unit.position.x += .02;
  const at = draw(.05);
  expect(view.poseAnimation).toBe('walk');
  const sheet = assets.entities.villager.atlases['walk-shadow'];
  sheet.pages = [{ image: 'walk-shadow', size: sheet.size }, { image: 'reverse', size: sheet.size }];
  for (let i = 140; i < 160; i++) sheet.frames[i] = { ...sheet.frames[i], page: 1 };
  unit.position.x -= .04;
  expect(draw(.1)).toEqual(at);
  addTextures(assets.textures, ['reverse']);
  expect(draw(.15).x).toBeLessThan(at.x);
  expect(view.shadow.textureImage).toBe('reverse');
  expect(Math.cos(view.motion!.displayFacing)).toBeCloseTo(-1);
});

it('closes existing lag during accelerated shared playback while the walker keeps moving', () => {
  const { state, unit, draw, view } = fixture();
  const playback = new TickPlayback();
  for (let tick = 1; tick <= 40; tick++) playback.enqueue({
    type: 'tick', tick, commands: [], settings: { speed: 0, paused: false, generation: 0 },
  }, 0);
  draw(0);
  let time = 0, previous = unit.position.x;
  for (let frame = 0; frame <= 24; frame++) {
    const now = PLAYBACK_DELAY_MS + frame * 12.5;
    playback.drain(() => now, message => {
      if (message.type !== 'tick') throw Error('unexpected playback settings');
      state.tick = message.tick;
      previous = unit.position.x;
      unit.position.x += state.tick === 1 ? .24 : state.rules.units.villager.speed * TICK_SECONDS;
      unit.activity = state.tick === 1 ? 'idle' : 'moving';
    });
    expect(state.tick).toBe(1 + Math.floor(frame / 2)); // 25ms/tick, twice nominal
    const sample = { x: previous + (unit.position.x - previous) * playback.alpha(now), y: unit.position.y };
    time = sharedMotionTime(time, state.tick, frame ? .0125 : 0);
    draw(time, sample);
    if (frame === 2) expect(sample.x - view.motion!.position.x).toBeGreaterThan(.1);
    if (frame >= 18) expect(view.motion!.position).toEqual(sample);
  }
});

it('snaps a displaced deployed trebuchet once without flashing packed travel art', () => {
  const { state, unit, assets, draw, view } = fixture();
  unit.kind = 'trebuchet';
  unit.unpacked = true;
  assets.entities.trebuchet = assets.entities.villager;
  assets.entities['trebuchet-unpacked'] = assets.entities.villager;
  draw(0);
  unit.position.x += .24;
  state.tick++;
  draw(.05, { x: 30.06, y: 30 });
  expect(view.animationState).toBe('trebuchet-unpacked/idle');
  expect(view.motion!.position).toEqual(unit.position);
  expect(view.motion!.snapped).toBe(true);
  draw(.06, { x: 30.12, y: 30 });
  expect(view.motion!.position).toEqual(unit.position);
  expect(view.poseAnimation).toBe('idle');
});

it('never interpolates idle art across a missing locomotion clip', () => {
  const { state, unit, view, assets, draw, slides } = fixture();
  delete assets.entities.villager.atlases.walk;
  draw(0);
  unit.position.x += .24;
  state.tick++;
  for (const alpha of [.25, .5, .75, 1]) {
    draw(alpha * .05, { x: 30 + .24 * alpha, y: 30 });
    expect(view.motion!.position).toEqual(unit.position);
    expect(view.poseAnimation).toBe('idle');
    expect(view.motion!.translating).toBe(false);
  }
  expect(slides.count).toBe(0);
});

it('places death at the authoritative position even mid-correction', () => {
  const { state, unit, view, assets, draw } = fixture();
  const art = assets.entities.villager;
  art.animations.death = art.animations.idle;
  art.atlases.death = atlas('death');
  addTextures(assets.textures, ['death']);
  draw(0);
  unit.position.x += .24;
  state.tick++;
  expect(draw(.05).x).toBeLessThan(unit.position.x);
  unit.dead = true;
  state.tick++;
  updateEntityView(view, assets, state, unit, .1, false, { x: 30.1, y: 30 });
  expect(view.body.textureImage).toBe('death');
  expect(view.motion!.position).toEqual(unit.position);
  const mesh = view.body.mesh.position;
  expect(isoToWorld(mesh.x, mesh.y).x).toBeCloseTo(unit.position.x, 10);
});

it('holds a pending correction at release without restarting the authoritative swing', () => {
  const { state, unit, view, draw, slides } = fixture();
  unit.activity = 'attacking';
  unit.attackWindup = 1;
  draw(0);
  unit.position.x += .2;
  unit.attackWindup = undefined;
  const rules = state.rules.units.villager;
  unit.attackCooldown = Math.round((rules.attackReloadSeconds - rules.attackReleaseSeconds) / TICK_SECONDS);
  state.tick++;
  expect(draw(.05)).toEqual({ x: 30, y: 30 });
  expect(view.poseAnimation).toBe('attack');
  expect(view.soundPose!.frame).toBe(Math.floor(swingSeconds(state, unit)! / .05));
  expect(draw(.07)).toEqual({ x: 30, y: 30 });
  const shot = { id: 1, shooterId: unit.id, owner: 1 as const, targetId: 2, attacks: [], speed: 4,
    launchHeight: 1, origin: { ...unit.position }, position: { ...unit.position }, aim: { x: 34.2, y: 30 } };
  const arrow = createProjectileView();
  expect(renderShotPosition(arrow, shot, shot.position, view.motion!.position, 0)).toEqual({ x: 30, y: 30 });
  expect(shot.origin).toEqual(unit.position);
  const advanced = { ...shot, position: { x: 30.4, y: 30 } }, launched = createProjectileView();
  expect(renderShotPosition(launched, advanced, advanced.position, view.motion!.position, 0).x).toBeCloseTo(30);
  state.tick++;
  unit.attackCooldown--;
  expect(draw(.1).x).toBeGreaterThan(30);
  expect(view.poseAnimation).toBe('walk');
  for (const alpha of [.1, .5, .99, 1]) {
    expect(renderShotPosition(launched, advanced, advanced.position, view.motion!.position, alpha).x)
      .toBeCloseTo(30 + .4 * alpha, 10); // not tethered to the now moving shooter
  }
  shot.position = { x: 32.2, y: 30 };
  expect(renderShotPosition(arrow, shot, shot.position, view.motion!.position, 0)).toEqual(shot.position);
  expect(renderShotPosition(arrow, shot, shot.aim, view.motion!.position, 1)).toEqual(shot.aim);
  expect(renderShotPosition(createProjectileView(), { ...shot, position: { x: 32, y: 30 } },
    { x: 32, y: 30 }, view.motion!.position, 0).x).toBe(32); // newly visible, not newly launched
  expect(slides.count).toBe(0);
});

it.each([1, 2, 5])('has no residual sideways launch offset on interception at tick %i before the aim', hitTick => {
  const { state, unit } = fixture();
  const blocker = state.entities.find(e => e.kind === 'villager' && e.owner === 2)!;
  state.entities = state.entities.filter(e => e.kind === 'town-center' || e === unit || e === blocker);
  state.terrain.fill(0);
  blocker.position = { x: 30 + hitTick, y: 30.05 };
  const shot: Projectile = {
    id: state.nextId++, shooterId: unit.id, targetId: -1, owner: 1, attacks: [{ class: 3, amount: 5 }],
    origin: { ...unit.position }, position: { ...unit.position }, aim: { x: 40, y: 30 },
    speed: 1 / TICK_SECONDS, launchHeight: 0, interceptRadius: .1,
    impactEffect: 'impact', impactSeconds: .5,
  };
  state.projectiles.push(shot);
  const arrow = createProjectileView(), shooter = { x: 30, y: 30.24 };
  const hp = blocker.hp;
  for (let tick = 1; tick < hitTick; tick++) {
    stepGame(state);
    expect(shot.impact).toBeUndefined();
    expect(blocker.hp).toBe(hp);
    if (tick === 1) {
      for (const alpha of [0, .25, .5, .75, .9999]) {
        const at = renderShotPosition(arrow, shot, shot.position, shooter, alpha);
        expect(at.x).toBeCloseTo(30 + alpha, 10);
        expect(at.y).toBeCloseTo(30 + .24 * (1 - alpha), 10);
      }
    }
  }
  const previous = { ...shot.position };
  const before = { ...renderShotPosition(arrow, shot, previous, shooter, 1) };
  stepGame(state);
  expect(shot.impact?.remainingTicks).toBe(10);
  expect(blocker.hp).toBeLessThan(hp);
  expect(shot.position).toEqual(blocker.position);
  expect(shot.position.x).toBeLessThan(40);
  const hash = synchronizationHash(state);
  if (hitTick === 1) {
    // A shot that never entered flight has no previous shared position.
    expect(renderShotPosition(createProjectileView(), shot, shot.position, shooter, 0)).toEqual(blocker.position);
    expect(synchronizationHash(state)).toBe(hash);
    return;
  }
  // At alpha=0 the impact flag changes but the shared sample does not.
  expect(renderShotPosition(arrow, shot, previous, shooter, 0)).toEqual(before);
  expect(before).toEqual(previous); // no offset to drop on a discrete solo hit either
  for (const alpha of [.1, .5, .999, 1]) {
    const sample = { x: previous.x + alpha * (shot.position.x - previous.x),
      y: previous.y + alpha * (shot.position.y - previous.y) };
    expect(renderShotPosition(arrow, shot, sample, shooter, alpha)).toEqual(sample);
  }
  expect(synchronizationHash(state)).toBe(hash);
});

it('counts actual translated non-locomotion frames, excluding discontinuities and no-ops', () => {
  const counter = new SlideCounter();
  const at = { x: 0, y: 0 };
  for (const pose of ['idle', 'attack', 'carry', 'work', 'walk', 'idle']) {
    at.x += .01;
    counter.observe(at, pose);
    counter.observe(at, pose);
  }
  counter.observe({ x: 9, y: 9 }, 'idle', true);
  expect(counter.count).toBe(3);
});

const shortestAngleDiff = (a: number, b: number): number =>
  Math.abs(Math.atan2(Math.sin(a - b), Math.cos(a - b)));

it.each([
  { label: 'mangonel', kind: 'mangonel' as const, unpacked: undefined, target: { x: 24, y: 36 } },
  { label: 'onager', kind: 'onager' as const, unpacked: undefined, target: { x: 22, y: 22 } },
  { label: 'unpacked trebuchet', kind: 'trebuchet' as const, unpacked: true as const, target: { x: 30, y: 18 } },
])('rotates $label to face order.target on attack-ground without touching sim state (#465)', ({
  kind, unpacked, target,
}) => {
  const { state, unit, assets, view, draw } = fixture();
  unit.kind = kind;
  unit.unpacked = unpacked;
  assets.entities[kind] = assets.entities.villager;
  if (unpacked) assets.entities[`${kind}-unpacked`] = assets.entities.villager;
  // Establish initial East facing (0 rad).
  draw(0);
  expect(view.motion!.displayFacing).toBeCloseTo(0, 6);

  unit.activity = 'attacking';
  unit.order = { kind: 'attack-ground', target };
  const expected = Math.atan2(target.y - unit.position.y, target.x - unit.position.x);

  // Slew across several 60 Hz frames until aligned with the ground target.
  for (let i = 1; i <= 30; i++) {
    state.tick = Math.floor(i / 3);
    const hashBefore = synchronizationHash(state);
    draw(i / 60);
    expect(synchronizationHash(state)).toBe(hashBefore);
  }
  expect(shortestAngleDiff(view.motion!.displayFacing, expected)).toBeLessThan(1e-6);
  expect(shortestAngleDiff(view.facing, expected)).toBeLessThan(1e-6);
});

it('rotates a trebuchet toward its attack or attack-ground target while unpacking, not while re-packing (#465)', () => {
  const { state, unit, assets, view, draw } = fixture();
  unit.kind = 'trebuchet';
  unit.unpacked = undefined;
  assets.entities.trebuchet = assets.entities.villager;
  assets.entities['trebuchet-unpacked'] = assets.entities.villager;
  const enemy = state.entities.find(e => e.owner === 2 && e.kind === 'town-center')!;
  enemy.position = { x: 20, y: 40 }; // South-West (3*pi/4)

  // Establish initial East facing (0 rad) while idle.
  draw(0);
  expect(view.motion!.displayFacing).toBeCloseTo(0, 6);

  // Begin unpacking toward enemy building: sim keeps activity === 'idle' during packingTicks.
  unit.activity = 'idle';
  unit.packingTicks = 222;
  unit.order = { kind: 'attack', targetId: enemy.id };
  const toEnemy = Math.atan2(enemy.position.y - unit.position.y, enemy.position.x - unit.position.x);
  for (let i = 1; i <= 25; i++) {
    state.tick = Math.floor(i / 3);
    draw(i / 60);
  }
  expect(shortestAngleDiff(view.motion!.displayFacing, toEnemy)).toBeLessThan(1e-6);

  // Also works for attack-ground unpacking toward a different bearing (North-West).
  const groundPoint = { x: 18, y: 24 };
  unit.order = { kind: 'attack-ground', target: groundPoint };
  const toGround = Math.atan2(groundPoint.y - unit.position.y, groundPoint.x - unit.position.x);
  for (let i = 26; i <= 55; i++) {
    state.tick = Math.floor(i / 3);
    draw(i / 60);
  }
  expect(shortestAngleDiff(view.motion!.displayFacing, toGround)).toBeLessThan(1e-6);

  // Once unpacked and re-packing (`unpacked: true`, `packingTicks > 0`), the fixed wooden
  // turntable must NOT spin toward a new attack-ground coordinate.
  unit.unpacked = true;
  unit.packingTicks = 222;
  unit.order = { kind: 'attack-ground', target: { x: 45, y: 30 } };
  const beforeRepack = view.motion!.displayFacing;
  for (let i = 56; i <= 70; i++) {
    state.tick = Math.floor(i / 3);
    draw(i / 60);
  }
  expect(shortestAngleDiff(view.motion!.displayFacing, beforeRepack)).toBeLessThan(1e-6);
});

it('rotates a monk to face its target while healing an ally or converting an enemy (#465)', () => {
  const { state, unit, assets, view, draw } = fixture();
  unit.kind = 'monk';
  assets.entities.monk = assets.entities.villager;
  const ally = state.entities.find(e => e.owner === 1 && e.id !== unit.id && e.kind === 'villager')!;
  const enemy = state.entities.find(e => e.owner === 2 && e.kind === 'villager')!;
  ally.position = { x: 30, y: 34 };  // +pi/2
  enemy.position = { x: 26, y: 28 }; // South-North-West

  draw(0);
  expect(view.motion!.displayFacing).toBeCloseTo(0, 6);

  // Healing ally
  unit.activity = 'healing';
  unit.order = { kind: 'heal', targetId: ally.id };
  const toAlly = Math.atan2(ally.position.y - unit.position.y, ally.position.x - unit.position.x);
  for (let i = 1; i <= 20; i++) {
    state.tick = Math.floor(i / 3);
    draw(i / 60);
  }
  expect(shortestAngleDiff(view.motion!.displayFacing, toAlly)).toBeLessThan(1e-6);

  // Converting enemy
  unit.activity = 'converting';
  unit.order = { kind: 'convert', targetId: enemy.id };
  const toEnemy = Math.atan2(enemy.position.y - unit.position.y, enemy.position.x - unit.position.x);
  for (let i = 21; i <= 50; i++) {
    state.tick = Math.floor(i / 3);
    draw(i / 60);
  }
  expect(shortestAngleDiff(view.motion!.displayFacing, toEnemy)).toBeLessThan(1e-6);
});
