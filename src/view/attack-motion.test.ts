import { expect, it } from 'vitest';
import { TickPlayback, PLAYBACK_DELAY_MS } from '../shared/playback';
import { FALLBACK_RULES, TICK_SECONDS } from '../sim/data';
import { applyCommand, createGame, stepGame } from '../sim/game';
import { unitRulesFor } from '../sim/rules';
import type { Entity, GameState, PlayerId, Point, UnitKind } from '../sim/types';
import { updateVisibility } from '../sim/visibility';
import type { Atlas, ContentAssets } from './assets';
import { isoToWorld, worldToIso } from './iso';
import { chooseAnimation, createEntityView, updateEntityView } from './sprites';
import { fakeAssets, atlas, addTextures } from './test-helpers/sprite-assets';
import { sharedMotionTime, SlideCounter } from './unit-motion';
import { playerFor, visibilityFor } from '../sim/army-teams';

function fixture() {
  const state = createGame(91), assets = fakeAssets();
  const animation = { frames: 20, directions: 1, frameSeconds: .1, mirroringMode: 0 };
  assets.entities['scout-cavalry'] = { category: 'unit',
    animations: { idle: animation, walk: animation, attack: animation },
    atlases: Object.fromEntries(['idle', 'walk', 'attack'].map(name => [name, atlas(name)])) };
  addTextures(assets.textures, ['idle', 'walk', 'attack']);
  const attacker = state.entities.find(e => e.owner === 2 && e.kind === 'scout-cavalry')!;
  const prey = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
  attacker.position = { x: 59.5, y: 60.5 };
  prey.position = { x: 60.5, y: 60.5 };
  const view = createEntityView(assets, attacker);
  return { state, assets, attacker, prey, view };
}

it('never translates an attack pose across pursuit/strike transitions and interpolated frames', () => {
  const { state, assets, attacker, prey, view } = fixture();
  applyCommand(state, { kind: 'order', player: 1, entityIds: [prey.id], target: { x: 100.5, y: 60.5 } });
  applyCommand(state, { kind: 'order', player: 2, entityIds: [attacker.id], target: prey.position, targetId: prey.id });
  updateEntityView(view, assets, state, attacker, 0);
  let attacks = 0, walks = 0;
  for (let i = 0; i < 120; i++) {
    const previous = { ...attacker.position };
    stepGame(state);
    // The shared client supplies current activity with previous->current
    // position interpolation. Deliberately omit alpha=1 before the next tick.
    for (const alpha of [0, .25, .75]) {
      const position = { x: previous.x + (attacker.position.x - previous.x) * alpha,
        y: previous.y + (attacker.position.y - previous.y) * alpha };
      const before = view.body.mesh.position.clone();
      updateEntityView(view, assets, state, { ...attacker, position }, (i + alpha) / 20);
      if (view.body.textureImage === 'attack') {
        attacks++;
        expect(view.body.mesh.position, `tick ${state.tick}, alpha ${alpha}`).toEqual(before);
      }
      if (view.body.textureImage === 'walk') walks++;
    }
  }
  expect(attacks).toBeGreaterThan(0);
  expect(walks).toBeGreaterThan(0);
});

it('retains a cold attack pose at its anchor, not sliding it while walk pages load', () => {
  const { state, assets, attacker, view } = fixture();
  attacker.activity = 'attacking';
  attacker.attackWindup = 7;
  updateEntityView(view, assets, state, attacker, 0);
  expect(view.body.textureImage).toBe('attack');
  const anchor = view.body.mesh.position.clone();
  const walk = assets.textures.get('walk')!;
  assets.textures.delete('walk');
  attacker.activity = 'moving';
  for (let i = 1; i <= 3; i++) {
    attacker.position.x += .06;
    updateEntityView(view, assets, state, attacker, i / 20);
    expect(view.body.mesh.visible).toBe(true);
    expect(view.body.textureImage).toBe('attack');
    expect(view.body.mesh.position).toEqual(anchor);
    expect(view.soundPose).toBeUndefined();
  }
  // Simulation may reach its next strike before the requested walk arrives.
  // Do not jump the retained attack directly to that new anchor either.
  attacker.activity = 'attacking';
  updateEntityView(view, assets, state, attacker, .19);
  expect(view.body.mesh.position).toEqual(anchor);
  expect(view.soundPose).toBeUndefined();
  assets.textures.set('walk', walk);
  updateEntityView(view, assets, state, attacker, .2);
  expect(view.body.textureImage).toBe('walk');
  expect(view.body.mesh.position).not.toEqual(anchor);
  updateEntityView(view, assets, state, attacker, .21);
  expect(view.body.textureImage).toBe('attack');
});

it('keeps legacy presentation unchanged for an old moving attack snapshot', () => {
  const { state, assets, attacker, view } = fixture();
  delete state.attackMotionVersion;
  attacker.activity = 'attacking';
  attacker.attackWindup = 7;
  updateEntityView(view, assets, state, attacker, 0);
  attacker.position.x += .06;
  updateEntityView(view, assets, state, attacker, .05);
  expect(view.body.textureImage).toBe('attack');
});

/** Build directional sprite sheets whose frames vary in size and hotspot (cx, cy)
 * so world-hotspot extraction tests real hotspot anchoring, not centred boxes. */
function combatAssets(keys: string[]): ContentAssets {
  const assets = fakeAssets();
  const makeSheet = (image: string, framesPerDir: number, directions: number): Atlas => {
    const total = framesPerDir * directions;
    return {
      image,
      size: [256, 256],
      framesInFile: total,
      frames: Array.from({ length: total }, (_, idx) => {
        const w = 18 + (idx % 5) * 4;
        const h = 22 + (idx % 3) * 6;
        return { x: 0, y: 0, w, h, cx: 7 + (idx % 4) * 3, cy: 11 + (idx % 3) * 4 };
      }),
    };
  };
  for (const key of keys) {
    const animations: ContentAssets['entities'][string]['animations'] = {};
    const atlases: ContentAssets['entities'][string]['atlases'] = {};
    for (const clip of ['idle', 'walk', 'carry', 'work', 'attack']) {
      const frames = clip === 'attack' ? 16 : 10;
      animations[clip] = { frames, directions: 8, frameSeconds: 0.06, mirroringMode: 0 };
      for (const suffix of ['', '-shadow']) {
        const image = `${key}/${clip}${suffix}`;
        atlases[`${clip}${suffix}`] = makeSheet(image, frames, 8);
        addTextures(assets.textures, [image]);
      }
    }
    assets.entities[key] = { category: 'unit', animations, atlases };
  }
  return assets;
}

/** Recover the exact world coordinate at which applyFrame placed a piece's hotspot. */
function drawnHotspotWorld(view: ReturnType<typeof createEntityView>): Point {
  const key = view.animationState!;
  const [entityKey, clip] = key.split('/');
  expect(entityKey && clip).toBeTruthy();
  // With flat elevation (0), mesh.position = iso + (w/2 - cx, -h/2 + cy).
  return isoToWorld(
    view.body.mesh.position.x - view.body.mesh.scale.x / 2 + currentFrameCx(view),
    view.body.mesh.position.y + view.body.mesh.scale.y / 2 - currentFrameCy(view),
  );
}

function currentFrameCx(view: ReturnType<typeof createEntityView>): number {
  const idx = view.frameIndex ?? 0;
  return 7 + (idx % 4) * 3;
}

function currentFrameCy(view: ReturnType<typeof createEntityView>): number {
  const idx = view.frameIndex ?? 0;
  return 11 + (idx % 3) * 4;
}

function flatCombatBoard(seed = 376) {
  const rules = structuredClone(FALLBACK_RULES);
  rules.technologies.ballistics = {
    ...rules.technologies.loom,
    effects: [{ unit: 'arrow', attribute: 'leadsTarget', operation: 'set', amount: 1 }],
  };
  const state = createGame(seed, rules);
  state.entities = state.entities.filter(e => e.kind === 'town-center');
  state.terrain.fill(0);
  state.elevation.fill(0);
  for (const player of [1, 2] as const) {
    visibilityFor(state, player).explored.fill(1);
    playerFor(state, player).age = 3;
    playerFor(state, player).researched.push('ballistics');
  }
  state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!.position = { x: 12.5, y: 12.5 };
  state.entities.find(e => e.owner === 2 && e.kind === 'town-center')!.position = { x: 108.5, y: 108.5 };
  return state;
}

function putUnit(state: GameState, kind: UnitKind, owner: PlayerId | 0, x: number, y: number, hp?: number): Entity {
  const stats = owner === 0 ? state.rules.units[kind] : unitRulesFor(state, owner, kind);
  const entity: Entity = {
    id: state.nextId++,
    kind,
    owner,
    position: { x, y },
    hp: hp ?? stats.hp,
    maxHp: hp ?? stats.hp,
    radius: stats.radius,
    activity: 'idle',
    order: { kind: 'idle' },
    ...(stats.foodAmount !== undefined ? { resourceKind: 'food', amount: stats.foodAmount } : {}),
  };
  state.entities.push(entity);
  return entity;
}

it.each([
  // Melee (including Seat 1 overtaking fleeing Seat 2 target)
  { label: 'melee militia chase (P1->P2)', kind: 'militia' as UnitKind, owner: 1 as PlayerId, preyKind: 'villager' as UnitKind, flee: true },
  { label: 'melee pikeman vs standing target', kind: 'pikeman' as UnitKind, owner: 2 as PlayerId, preyKind: 'knight' as UnitKind, flee: false },
  // Ranged
  { label: 'ranged archer chase (P1->P2)', kind: 'archer' as UnitKind, owner: 1 as PlayerId, preyKind: 'villager' as UnitKind, flee: true },
  { label: 'ranged skirmisher', kind: 'skirmisher' as UnitKind, owner: 2 as PlayerId, preyKind: 'villager' as UnitKind, flee: false },
  // Cavalry (Seat 1 fast cavalry overtaking fleeing Seat 2 villager — catches post-release follow-through strobing!)
  { label: 'cavalry P1 scout overtaking fleeing P2 villager', kind: 'scout-cavalry' as UnitKind, owner: 1 as PlayerId, preyKind: 'villager' as UnitKind, flee: true },
  { label: 'cavalry P1 knight overtaking fleeing P2 villager', kind: 'knight' as UnitKind, owner: 1 as PlayerId, preyKind: 'villager' as UnitKind, flee: true },
  { label: 'cavalry-archer chase', kind: 'cavalry-archer' as UnitKind, owner: 2 as PlayerId, preyKind: 'villager' as UnitKind, flee: true },
  // Villager fighting (with carried wood load)
  { label: 'villager fighting enemy while carrying wood', kind: 'villager' as UnitKind, owner: 1 as PlayerId, preyKind: 'battering-ram' as UnitKind, flee: true },
  // Villager hunting (with carried wood load -> hunter bow walk/attack -> carcass gather)
  { label: 'villager hunting startled deer', kind: 'villager' as UnitKind, owner: 1 as PlayerId, preyKind: 'deer' as UnitKind, flee: false },
  { label: 'villager hunting retaliating boar', kind: 'villager' as UnitKind, owner: 1 as PlayerId, preyKind: 'boar' as UnitKind, flee: false },
])('proves zero attack-pose displacement across shared interpolation and per-swing anchors: $label', ({
  kind, owner, preyKind, flee,
}) => {
  const state = flatCombatBoard(500 + owner);
  const assets = combatAssets([
    kind, 'villager', 'villager-hunter', 'villager-lumberjack', preyKind,
  ]);
  const stats = unitRulesFor(state, owner, kind);
  const hunting = preyKind === 'deer' || preyKind === 'boar';
  const preyOwner: PlayerId | 0 = hunting ? 0 : (owner === 1 ? 2 : 1);
  const reach = hunting ? (stats.hunt?.range ?? 3) : (stats.range ?? 0);
  const gap = Math.max(0.8, reach + (stats.minRange ?? 0) + 0.8);

  const first = owner === 1
    ? putUnit(state, kind, 1, 46.5, 60.5, 250)
    : putUnit(state, preyKind, preyOwner, 46.5 + gap, 60.5, 220);
  const second = owner === 1
    ? putUnit(state, preyKind, preyOwner, 46.5 + gap, 60.5, preyKind === 'boar' ? 14 : hunting ? undefined : 220)
    : putUnit(state, kind, 2, 46.5, 60.5, 250);
  const attacker = owner === 1 ? first : second;
  const prey = owner === 1 ? second : first;
  if (kind === 'villager') {
    attacker.carrying = { kind: 'wood', amount: 4, task: 'lumberjack', node: 'tree' };
  }
  updateVisibility(state);

  if (flee && preyOwner !== 0) {
    expect(applyCommand(state, {
      kind: 'order', player: preyOwner, entityIds: [prey.id], target: { x: 105.5, y: 60.5 },
    }).ok).toBe(true);
  }
  expect(applyCommand(state, {
    kind: 'order', player: owner, entityIds: [attacker.id], target: prey.position, targetId: prey.id,
  }).ok).toBe(true);

  const view = createEntityView(assets, attacker);
  const slides = new SlideCounter();
  updateEntityView(view, assets, state, attacker, 0, undefined, attacker.position, 0);

  let motionClock = 0;
  let attackFrames = 0;
  let walkFrames = 0;
  let activeSwingKey: string | undefined;
  let activeSwingAnchor: Point | undefined;

  for (let step = 0; step < 220 && !(hunting ? prey.dead && attacker.activity === 'gathering' : prey.dead); step++) {
    const previousPos = { ...attacker.position };
    stepGame(state);
    const tickTime = state.tick * TICK_SECONDS;
    // Exercise SharedClient sub-tick interpolation (deliberately omitting alpha=1, as in 60Hz vs 20Hz).
    for (const alpha of [0, 0.17, 0.5, 0.83]) {
      const sample = {
        x: previousPos.x + (attacker.position.x - previousPos.x) * alpha,
        y: previousPos.y + (attacker.position.y - previousPos.y) * alpha,
      };
      motionClock = sharedMotionTime(motionClock, state.tick, alpha === 0 ? 0.008 : 0.016);
      updateEntityView(view, assets, state, attacker, tickTime, undefined, sample, motionClock);

      const hotspot = drawnHotspotWorld(view);
      expect(hotspot.x).toBeCloseTo(view.motion!.position.x, 9);
      expect(hotspot.y).toBeCloseTo(view.motion!.position.y, 9);
      // Shadow hotspot tracks body hotspot with zero drift.
      const shadowIso = worldToIso(hotspot.x, hotspot.y);
      expect(view.shadow.mesh.position.x - view.shadow.mesh.scale.x / 2 + currentFrameCx(view))
        .toBeCloseTo(shadowIso.x, 9);

      slides.observe(hotspot, view.poseAnimation, view.motion!.snapped);

      if (kind === 'villager' && attacker.order.kind === 'attack') {
        const chosen = chooseAnimation(state, attacker, view.motion!.translating);
        expect(chosen.key).toBe(hunting ? 'villager-hunter' : 'villager');
        expect(chosen.name).not.toBe('carry');
      }

      if (view.poseAnimation?.startsWith('attack')) {
        attackFrames++;
        const swingKey = view.soundPose?.key ?? view.animationState!;
        if (swingKey !== activeSwingKey) {
          activeSwingKey = swingKey;
          activeSwingAnchor = { ...hotspot };
        } else {
          // Entire swing (windup + release + follow-through) holds ONE immutable world anchor!
          expect(Math.hypot(hotspot.x - activeSwingAnchor!.x, hotspot.y - activeSwingAnchor!.y),
            `${kind} glided mid-swing (${swingKey}) at tick ${state.tick} alpha ${alpha}`).toBeLessThanOrEqual(1e-9);
        }
      } else if (view.poseAnimation === 'walk' || view.poseAnimation === 'carry') {
        walkFrames++;
      }
    }
  }

  expect(slides.count).toBe(0);
  expect(walkFrames).toBeGreaterThan(0);
  expect(attackFrames).toBeGreaterThan(0);
});

it('holds per-swing anchors during 2x accelerated TickPlayback catch-up drains', () => {
  const state = flatCombatBoard(777);
  const assets = combatAssets(['scout-cavalry', 'villager']);
  const scout = putUnit(state, 'scout-cavalry', 1, 50.5, 60.5);
  const prey = putUnit(state, 'villager', 2, 52.5, 60.5, 120);
  updateVisibility(state);
  applyCommand(state, { kind: 'order', player: 2, entityIds: [prey.id], target: { x: 100.5, y: 60.5 } });
  applyCommand(state, { kind: 'order', player: 1, entityIds: [scout.id], target: prey.position, targetId: prey.id });

  const playback = new TickPlayback();
  for (let tick = 1; tick <= 120; tick++) {
    playback.enqueue({
      type: 'tick', tick, commands: [], settings: { speed: 0, paused: false, generation: 0 },
    }, 0);
  }

  const view = createEntityView(assets, scout);
  const slides = new SlideCounter();
  updateEntityView(view, assets, state, scout, 0, undefined, scout.position, 0);

  let previousPos = { ...scout.position };
  let motionClock = 0;
  let swingKey: string | undefined;
  let swingAnchor: Point | undefined;
  let attackFrames = 0;

  for (let frame = 0; frame < 200 && state.tick < 120; frame++) {
    const now = PLAYBACK_DELAY_MS + frame * 16;
    playback.drain(() => now, message => {
      if (message.type === 'tick') {
        previousPos = { ...scout.position };
        stepGame(state);
      }
    });
    const alpha = playback.alpha(now);
    const sample = {
      x: previousPos.x + (scout.position.x - previousPos.x) * alpha,
      y: previousPos.y + (scout.position.y - previousPos.y) * alpha,
    };
    motionClock = sharedMotionTime(motionClock, state.tick, frame ? 0.016 : 0);
    updateEntityView(view, assets, state, scout, state.tick * TICK_SECONDS, undefined, sample, motionClock);
    const hotspot = drawnHotspotWorld(view);
    slides.observe(hotspot, view.poseAnimation, view.motion!.snapped);
    if (view.poseAnimation === 'attack') {
      attackFrames++;
      const key = view.soundPose?.key!;
      if (key !== swingKey) {
        swingKey = key;
        swingAnchor = { ...hotspot };
      } else {
        expect(Math.hypot(hotspot.x - swingAnchor!.x, hotspot.y - swingAnchor!.y)).toBeLessThanOrEqual(1e-9);
      }
    }
  }
  expect(slides.count).toBe(0);
  expect(attackFrames).toBeGreaterThan(0);
});

it('falls back missing attack-2/attack-special clips to attack and syncs composite attack layers to swingSeconds', () => {
  const state = flatCombatBoard(888);
  state.rules.units.militia.attackReleaseSeconds = 0.2;
  state.rules.units.militia.secondAttackReleaseSeconds = 0.3;
  state.rules.units.militia.attackReloadSeconds = 2.0;
  const militia = putUnit(state, 'militia', 1, 50.5, 60.5);
  militia.activity = 'attacking';
  militia.attackAnimation = 1;
  militia.attackWindup = 2; // 4 ticks into a 6-tick (0.3s) second swing -> 0.20s

  const assets = combatAssets(['militia']);
  const art = assets.entities.militia;
  // Add a composite upper layer on 'attack' (without an 'attack-2' clip in assets).
  art.animations['attack-overlay'] = { frames: 16, directions: 8, frameSeconds: 0.05, mirroringMode: 0 };
  art.atlases['attack-overlay'] = { ...art.atlases.attack, image: 'militia/attack-overlay' };
  addTextures(assets.textures, ['militia/attack-overlay']);
  art.animationLayers = {
    attack: [{ animation: 'attack', x: 0, y: 0 }, { animation: 'attack-overlay', x: 3, y: -5 }],
  };

  const view = createEntityView(assets, militia);
  // Render at arbitrary wall time 42s (simulating mid-swing JSON reload): both body and overlay must read swingSeconds (0.20s).
  updateEntityView(view, assets, state, militia, 42, undefined, militia.position, 42);
  expect(view.poseAnimation).toBe('attack');
  expect(view.body.textureImage).toBe('militia/attack');
  expect(view.annexes[0].mesh.visible).toBe(true);
  expect(view.annexes[0].textureImage).toBe('militia/attack-overlay');
  // At swing = 0.20s: body (0.06s/frame) is frame 3 in its direction; overlay (0.05s/frame) is frame 4.
  expect((view.frameIndex ?? 0) % 16).toBe(3);
});

it('stands a unit without any attack clip on the looping idle clock, not the frozen swing clock (#376)', () => {
  const state = flatCombatBoard(889);
  const militia = putUnit(state, 'militia', 1, 50.5, 60.5);
  militia.activity = 'attacking';
  militia.attackWindup = undefined;
  militia.attackCooldown = 10;

  const assets = combatAssets(['militia']);
  const art = assets.entities.militia;
  delete art.animations.attack; delete art.atlases.attack; delete art.atlases['attack-shadow'];

  const view = createEntityView(assets, militia);
  const frames = [0, 0.18, 0.42].map(time => {
    updateEntityView(view, assets, state, militia, time, undefined, militia.position, time);
    expect(view.poseAnimation).toBe('idle');
    return view.frameIndex ?? 0;
  });
  // Idle is 10 frames at 0.06 s: the frame keeps advancing with the view clock.
  expect(new Set(frames).size).toBeGreaterThan(1);
});
