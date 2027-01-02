import { existsSync, readFileSync } from 'node:fs';
import * as THREE from 'three/webgpu';
import { describe, expect, it } from 'vitest';
import { createGame } from '../sim/game';
import type { Entity, GameState } from '../sim/types';
import { atlasPage, type AnimationInfo, type Atlas, type ContentAssets, type ImportedEntity } from './assets';
import { expandAtlasFrames } from './atlas-metadata';
import { worldToIso } from './iso';
import { ELEVATION_PIXELS } from './world';
import {
  chooseAnimation, createEntityView, createFlagView, gateBoxKey, updateEntityView, refreshEntityTextures,
  updateFlagView, wallShape, WALL_JOINT, WALL_POST, WALL_RUN_X, WALL_RUN_Y, type EntityView,
} from './sprites';
import { fakeAssets, annexedAssets, atlas, addTextures } from './test-helpers/sprite-assets';
import { playerFor } from '../sim/army-teams';

describe('TC mixed cast-shadow/body deltas (#199)', () => {
  function fixture() {
    const assets = annexedAssets(), tcArt = assets.entities['town-center'];
    const idle = tcArt.animations.idle;
    const atlas = (image: string): Atlas => ({ image, size: [16, 12], scale: 2, framesInFile: 1,
      frames: [{ x: 0, y: 0, w: 16, h: 12, cx: 5, cy: 7 }] });
    tcArt.animationLayers = {};
    for (const age of ['feudal', 'castle', 'imperial']) {
      const name = `idle-${age}`, lower = `${name}-cast-body`;
      tcArt.animations[name] = tcArt.animations[lower] = idle;
      for (const key of [name, lower, `${name}-shadow`, `${lower}-shadow`, `${lower}-playercolor`, `${lower}-damage`]) {
        tcArt.atlases[key] = atlas(key);
        assets.textures.set(key, new THREE.Texture());
      }
      tcArt.animationLayers[name] = [{ animation: name, x: 0, y: 0 },
        { animation: lower, x: 0, y: 0, belowBody: true, shadow: false }];
    }
    const state = createGame(199);
    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    // A plateau, not one raised tile whose mesh corners average its neighbours.
    state.elevation.fill(2);
    return { assets, tcArt, state, tc, view: createEntityView(assets, tc) };
  }

  it('draws both colour sources, all annexes and exactly one cast shadow in every age', () => {
    const { assets, state, tc, view } = fixture();
    expect(view.annexes).toHaveLength(2); // annex + extra graphic, not one replacing the other
    updateEntityView(view, assets, state, tc, 0);
    expect(view.annexes[0].mesh.visible).toBe(true);
    expect(view.annexes[1].mesh.visible).toBe(false);
    for (const [index, age] of ['feudal', 'castle', 'imperial'].entries()) {
      playerFor(state, 1).age = index + 1;
      updateEntityView(view, assets, state, tc, index + 1);
      const lower = view.annexes[1], color = view.annexColors[1];
      expect(lower.textureImage).toBe(`idle-${age}-cast-body`);
      expect(view.body.textureImage).toBe(`idle-${age}`);
      expect(view.annexes[0].textureImage).toBe('tc/annex0-idle.png');
      expect([lower, color, view.body, view.annexes[0], view.annexColors[0], view.shadow]
        .every(p => p.mesh.visible)).toBe(true);
      expect(lower.mesh.scale.toArray()).toEqual([8, 6, 1]);
      const origin = worldToIso(tc.position.x, tc.position.y);
      expect(lower.mesh.position.toArray()).toEqual([origin.x + 1.5, origin.y + .5 + 2 * ELEVATION_PIXELS, 0]);
      expect(lower.mesh.position).toEqual(view.body.mesh.position);
      expect(view.shadow.mesh.renderOrder).toBeLessThan(lower.mesh.renderOrder);
      expect(lower.mesh.renderOrder).toBeLessThan(color.mesh.renderOrder);
      expect(color.mesh.renderOrder).toBeLessThan(view.body.mesh.renderOrder);
      expect(view.body.mesh.renderOrder).toBeLessThan(view.annexes[0].mesh.renderOrder);
      expect(view.shadow.textureImage).toBe(`idle-${age}-shadow`);
      expect(view.layerShadows!.every(p => !p.mesh.visible)).toBe(true); // no double darkening
    }
  });

  it('uses the existing building soot rule on the extra body, without painting over the TC back', () => {
    const { assets, state, tc, view } = fixture();
    playerFor(state, 1).age = 1;
    tc.hp = tc.maxHp / 4;
    updateEntityView(view, assets, state, tc, 0);
    const soot = view.layerDamage![1];
    expect(soot.mesh.visible).toBe(true);
    expect(soot.textureImage).toBe('idle-feudal-cast-body-damage');
    expect((soot.mesh.material as THREE.MeshBasicMaterial).opacity).toBe(.75);
    expect((soot.mesh.material as THREE.MeshBasicMaterial).color.getHex()).toBe(0);
    expect(soot.mesh.position).toEqual(view.annexes[1].mesh.position);
    expect(soot.mesh.renderOrder).toBeGreaterThan(view.annexColors[1].mesh.renderOrder);
    expect(soot.mesh.renderOrder).toBeLessThan(view.body.mesh.renderOrder);
    tc.hp = tc.maxHp;
    updateEntityView(view, assets, state, tc, 1);
    expect(soot.mesh.visible).toBe(false);
    expect(soot.pendingTexture).toBeUndefined();
  });

  it.each(['construction', 'death', 'dark-age'] as const)('retires pending lower-body pages on %s without fog resurrection', transition => {
    const { assets, state, tc, view, tcArt } = fixture();
    playerFor(state, 1).age = 1;
    tc.hp = tc.maxHp / 2;
    const image = 'idle-feudal-cast-body', texture = assets.textures.get(image)!;
    assets.textures.delete(image);
    const sootImage = image + '-damage', sootTexture = assets.textures.get(sootImage)!;
    assets.textures.delete(sootImage);
    updateEntityView(view, assets, state, tc, 0);
    const lower = view.annexes[1];
    expect(lower.pendingTexture).toBe(image);
    expect(view.layerDamage![1].pendingTexture).toBe(sootImage);
    if (transition === 'construction') {
      tc.buildProgress = .5;
      tcArt.animations.construction = tcArt.animations.idle;
      tcArt.atlases.construction = tcArt.atlases.idle;
    } else if (transition === 'death') tc.dead = true;
    else playerFor(state, 1).age = 0;
    updateEntityView(view, assets, state, tc, 1);
    assets.textures.set(image, texture);
    assets.textures.set(sootImage, sootTexture);
    refreshEntityTextures(view, assets);
    expect(lower.pendingTexture).toBeUndefined();
    expect(lower.mesh.visible).toBe(false);
    expect(view.annexColors[1].mesh.visible).toBe(false);
    expect(view.layerDamage![1].mesh.visible).toBe(false);
    expect(view.layerDamage![1].pendingTexture).toBeUndefined();
    expect(view.shadow.mesh.visible).toBe(false);
    if (transition === 'dark-age') expect(view.annexes[0].mesh.visible).toBe(true);
  });
});

describe("the Enhanced Graphics Pack's x2 art", () => {
  /** The villager's idle at x2: an 8x8 frame with its hotspot at (4, 6), on
   * the second of two pages, beside the x1 sheet's 4x4 at (2, 3). */
  function x1Assets(): ContentAssets {
    const assets = fakeAssets();
    assets.entities.villager.atlases.idle.frames = [{ x: 0, y: 0, w: 4, h: 4, cx: 2, cy: 3 }];
    return assets;
  }
  function x2Assets(): ContentAssets {
    const assets = x1Assets();
    addTextures(assets.textures, ['villager/idle-p1.png', 'villager/idle-playercolor-p1.png'], 16, 16);
    const paged = (image: string): Atlas => ({
      image, size: [8, 8], framesInFile: 1, scale: 2,
      frames: [{ x: 4, y: 4, w: 8, h: 8, cx: 4, cy: 6, page: 1 }],
      pages: [{ image, size: [8, 8] }, { image: image.replace('.png', '-p1.png'), size: [16, 16] }],
    });
    assets.entities.villager.atlases = {
      idle: paged('villager/idle.png'), 'idle-playercolor': paged('villager/idle-playercolor.png'),
    };
    return assets;
  }

  it('draws at half size, anchored where the x1 frame anchors', () => {
    const state = createGame();
    const villager = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
    const x1 = createEntityView(x1Assets(), villager);
    updateEntityView(x1, x1Assets(), state, villager, 0);
    const x2 = createEntityView(x2Assets(), villager);
    updateEntityView(x2, x2Assets(), state, villager, 0);
    expect(x2.body.mesh.scale.x).toBe(4);
    expect(x2.body.mesh.scale.y).toBe(4);
    expect(x2.body.mesh.position.x).toBe(x1.body.mesh.position.x);
    expect(x2.body.mesh.position.y).toBe(x1.body.mesh.position.y);
  });

  it('samples the page the frame is on, in that page\'s pixels', () => {
    const state = createGame();
    const villager = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
    const assets = x2Assets();
    const view = createEntityView(assets, villager);
    updateEntityView(view, assets, state, villager, 0);
    expect((view.body.mesh.material as THREE.MeshBasicMaterial).map).toBe(assets.textures.get('villager/idle-p1.png'));
    expect(view.color?.mapNode?.value).toBe(assets.textures.get('villager/idle-playercolor-p1.png'));
    // The frame's box on a 16x16 page, half a texel in: (4..12)/16.
    const uv = view.body.mesh.geometry.getAttribute('uv') as THREE.BufferAttribute;
    expect(uv.getX(0)).toBeCloseTo(4 / 16 + 0.5 / 16);
    expect(uv.getX(1)).toBeCloseTo(12 / 16 - 0.5 / 16);
    expect(uv.getY(0)).toBeCloseTo(1 - 4 / 16 - 0.5 / 16);
    expect(uv.getY(2)).toBeCloseTo(1 - 12 / 16 + 0.5 / 16);
  });
});

describe('what a building wears in each age', () => {
  /** A barracks with Dark and Castle art but nothing for the Feudal Age. */
  function agedAssets(present: string[]): ContentAssets {
    const assets = fakeAssets();
    const frames = [{ x: 0, y: 0, w: 4, h: 4, cx: 2, cy: 2 }];
    const atlas = (image: string): Atlas => ({ image, size: [4, 4], framesInFile: 1, frames });
    const still = { frames: 1, directions: 1, frameSeconds: 0, mirroringMode: 0 };
    const animations: Record<string, typeof still> = {};
    const atlases: Record<string, Atlas> = {};
    for (const name of present) {
      const image = `barracks/${name}.png`;
      const texture = new THREE.DataTexture(new Uint8Array(4 * 4 * 4), 4, 4);
      texture.needsUpdate = true;
      assets.textures.set(image, texture);
      animations[name] = still;
      atlases[name] = atlas(image);
    }
    assets.entities['barracks'] = { category: 'building', animations, atlases };
    return assets;
  }

  const barracksOf = (state: GameState): Entity => {
    const rules = state.rules.buildings.barracks;
    const entity: Entity = {
      id: state.nextId++, kind: 'barracks', owner: 1, position: { x: 30.5, y: 30.5 },
      hp: rules.hp, maxHp: rules.hp, radius: rules.radius,
      activity: 'idle', order: { kind: 'idle' },
    };
    state.entities.push(entity);
    return entity;
  };

  it('names the age its owner has reached', () => {
    // Ageing up in AoE2 replaces the building with the next age's unit, so
    // what it draws is a question about the owner's age (issue #13).
    const state = createGame(70);
    const barracks = barracksOf(state);
    playerFor(state, 1).age = 0;
    expect(chooseAnimation(state, barracks).name).toBe('idle');
    playerFor(state, 1).age = 1;
    expect(chooseAnimation(state, barracks).name).toBe('idle-feudal');
    playerFor(state, 1).age = 2;
    expect(chooseAnimation(state, barracks).name).toBe('idle-castle');
    playerFor(state, 1).age = 3;
    expect(chooseAnimation(state, barracks).name).toBe('idle-imperial');
  });

  it('falls back through the older ages, not straight to the base art', () => {
    // Not every building is restyled in every age — a market first exists in
    // the Feudal Age and changes only in the Castle — so a missing variant has
    // to drop to the newest one that exists, and only then to `idle`.
    const state = createGame(71);
    const barracks = barracksOf(state);

    const sparse = agedAssets(['idle', 'idle-castle']);
    playerFor(state, 1).age = 1;
    const a = createEntityView(sparse, barracks);
    updateEntityView(a, sparse, state, barracks, 0);
    expect(a.animationState).toBe('barracks/idle');
    playerFor(state, 1).age = 2;
    updateEntityView(a, sparse, state, barracks, 1);
    expect(a.animationState).toBe('barracks/idle-castle');

    // Feudal art but no Castle art: the Castle Age keeps wearing the Feudal.
    const older = agedAssets(['idle', 'idle-feudal']);
    playerFor(state, 1).age = 2;
    const b = createEntityView(older, barracks);
    updateEntityView(b, older, state, barracks, 0);
    expect(b.animationState).toBe('barracks/idle-feudal');
  });

  it('falls as the age it stands in, and leaves that age\'s rubble', () => {
    // A razed Feudal house played the Dark Age collapse whatever the age
    // (issue #61). The variant the age technology upgrades a building into
    // carries its own dying graphic and rubble unit, so both follow the
    // owner's age -- and fall back through the older ages exactly as the
    // standing art does, because an age that reuses the previous sheet is
    // not imported twice.
    const state = createGame(72);
    const barracks = barracksOf(state);
    const assets = agedAssets(['idle', 'idle-feudal', 'death', 'death-feudal', 'decay', 'decay-feudal']);
    assets.entities['barracks'].animations['death'] = { frames: 2, directions: 1, frameSeconds: 1, mirroringMode: 0 };
    assets.entities['barracks'].animations['death-feudal'] = { frames: 2, directions: 1, frameSeconds: 1, mirroringMode: 0 };
    barracks.dead = true;
    barracks.activity = 'dying';

    playerFor(state, 1).age = 1;
    expect(chooseAnimation(state, barracks).name).toBe('death-feudal');
    const feudal = createEntityView(assets, barracks);
    updateEntityView(feudal, assets, state, barracks, 10);
    expect(feudal.animationState).toBe('barracks/death-feudal');
    updateEntityView(feudal, assets, state, barracks, 12.5);
    expect(feudal.animationState).toBe('barracks/decay-feudal');

    // Castle Age with no Castle collapse: the Feudal one, not the Dark Age one.
    playerFor(state, 1).age = 2;
    expect(chooseAnimation(state, barracks).name).toBe('death-castle');
    const castle = createEntityView(assets, barracks);
    updateEntityView(castle, assets, state, barracks, 20);
    expect(castle.animationState).toBe('barracks/death-feudal');
    updateEntityView(castle, assets, state, barracks, 22.5);
    expect(castle.animationState).toBe('barracks/decay-feudal');

    // And in the Dark Age, the Dark Age art.
    playerFor(state, 1).age = 0;
    const dark = createEntityView(assets, barracks);
    updateEntityView(dark, assets, state, barracks, 30);
    expect(dark.animationState).toBe('barracks/death');
    updateEntityView(dark, assets, state, barracks, 32.5);
    expect(dark.animationState).toBe('barracks/decay');
  });

  /**
   * A house as the DAT gives it: three models in every age, and no frame
   * duration, because they are alternatives rather than a sequence.
   */
  function houseAssets(): ContentAssets {
    const assets = fakeAssets();
    const frames = [
      { x: 0, y: 0, w: 4, h: 4, cx: 2, cy: 2 },
      { x: 4, y: 0, w: 4, h: 4, cx: 2, cy: 2 },
      { x: 8, y: 0, w: 4, h: 4, cx: 2, cy: 2 },
    ];
    const animations: Record<string, AnimationInfo> = {};
    const atlases: Record<string, Atlas> = {};
    for (const name of ['idle', 'idle-feudal']) {
      const image = `house/${name}.png`;
      const texture = new THREE.DataTexture(new Uint8Array(12 * 4 * 4), 12, 4);
      texture.needsUpdate = true;
      assets.textures.set(image, texture);
      animations[name] = { frames: 3, directions: 1, frameSeconds: 0, mirroringMode: 0 };
      atlases[name] = { image, size: [12, 4], framesInFile: 3, frames };
    }
    assets.entities['house'] = { category: 'building', animations, atlases };
    return assets;
  }

  const houseOf = (state: GameState, x: number): Entity => {
    const rules = state.rules.buildings.house;
    const entity: Entity = {
      id: state.nextId++, kind: 'house', owner: 1, position: { x, y: 30.5 },
      hp: rules.hp, maxHp: rules.hp, radius: rules.radius,
      activity: 'idle', order: { kind: 'idle' },
    };
    state.entities.push(entity);
    return entity;
  };

  it('keeps one of the three house models for the life of the house', () => {
    // Issue #20: the rule that picks a variation was keyed on the literal name
    // `idle`, so a Feudal house drawing `idle-feudal` fell through to the
    // animation path -- where a zero frame time takes the 0.1s default -- and
    // cycled all three models three times a second.
    const assets = houseAssets();
    const state = createGame(72);
    const house = houseOf(state, 30.5);
    const view = createEntityView(assets, house);

    for (const age of [0, 1]) {
      playerFor(state, 1).age = age;
      updateEntityView(view, assets, state, house, 0);
      const first = view.frameIndex;
      expect(first).toBeLessThan(3);
      for (const time of [0.1, 0.35, 5]) {
        updateEntityView(view, assets, state, house, time);
        expect(view.frameIndex).toBe(first);
      }
    }
  });

  it('does not give every house on the street the same model', () => {
    const assets = houseAssets();
    const state = createGame(73);
    playerFor(state, 1).age = 1;
    const drawn = new Set<number | undefined>();
    for (let i = 0; i < 6; i++) {
      const house = houseOf(state, 30.5 + i);
      const view = createEntityView(assets, house);
      updateEntityView(view, assets, state, house, 0);
      drawn.add(view.frameIndex);
    }
    expect(drawn.size).toBeGreaterThan(1);
  });

  it('still reads a foundation\'s frames as the stages of going up', () => {
    // The variation rule sits behind the construction rule for this reason:
    // a palisade foundation also has three frames and no frame duration, and
    // they are stages, not alternatives.
    const assets = houseAssets();
    const state = createGame(74);
    const house = houseOf(state, 30.5);
    assets.entities['house'].animations['construction'] =
      { frames: 3, directions: 1, frameSeconds: 0, mirroringMode: 0 };
    assets.entities['house'].atlases['construction'] =
      assets.entities['house'].atlases['idle'];
    const view = createEntityView(assets, house);
    house.buildProgress = 0;
    updateEntityView(view, assets, state, house, 0);
    expect(view.frameIndex).toBe(0);
    house.buildProgress = 0.9;
    updateEntityView(view, assets, state, house, 1);
    expect(view.frameIndex).toBe(2);
  });
});

describe('a building on fire', () => {
  /** A barracks with a soot layer and the DAT's three stages of flames. */
  function burningAssets(): ContentAssets {
    const assets = fakeAssets();
    const frames = [{ x: 0, y: 0, w: 4, h: 4, cx: 2, cy: 2 }];
    const atlas = (image: string): Atlas => ({ image, size: [4, 4], framesInFile: 1, frames });
    addTextures(assets.textures, ['barracks/idle.png', 'barracks/idle-damage.png', 'particles/fire_small_left.png']);
    const still = { frames: 1, directions: 1, frameSeconds: 0, mirroringMode: 0 };
    assets.entities['barracks'] = {
      category: 'building',
      animations: { idle: still },
      atlases: { idle: atlas('barracks/idle.png'), 'idle-damage': atlas('barracks/idle-damage.png') },
      damageStages: {
        idle: [
          { percent: 25, flames: [{ effect: 'fire_small_left', offset: [10, -20] }] },
          { percent: 50, flames: [{ effect: 'fire_small_left', offset: [10, -20] }, { effect: 'fire_small_left', offset: [-30, 5] }] },
          { percent: 75, flames: [{ effect: 'fire_small_left', offset: [0, 0] }, { effect: 'fire_small_left', offset: [1, 1] }, { effect: 'fire_small_left', offset: [2, 2] }] },
        ],
      },
    };
    assets.particles = {
      fire_small_left: {
        atlas: { image: 'particles/fire_small_left.png', size: [4, 4], framesInFile: 1, frames },
        loop: true, cycleSeconds: [2.9, 3.1], fadeInSeconds: 0.75, fadeOutSeconds: 0.75,
      },
    };
    return assets;
  }

  const barracksOf = (state: GameState): Entity => {
    const entity: Entity = {
      id: state.nextId++, kind: 'barracks', owner: 1, position: { x: 30.5, y: 30.5 },
      hp: 1200, maxHp: 1200, radius: 1.5, activity: 'idle', order: { kind: 'idle' },
    };
    state.entities.push(entity);
    return entity;
  };
  const lit = (view: EntityView) => view.flames.filter(piece => piece.mesh.visible).length;
  const soot = (view: EntityView) => view.damage!.mesh.visible
    ? (view.damage!.mesh.material as THREE.MeshBasicMaterial).opacity : 0;

  it('blackens by the hit points lost and lights the stage the DAT names', () => {
    // Issue #73: the SLD damage layer is soot drawn at the fraction lost;
    // `damage_graphics` light flames past 25, 50 and 75 percent lost.
    const assets = burningAssets();
    const state = createGame(75);
    const barracks = barracksOf(state);
    const view = createEntityView(assets, barracks);

    updateEntityView(view, assets, state, barracks, 0);
    expect(soot(view)).toBe(0);
    expect(lit(view)).toBe(0);

    barracks.hp = 840;   // 30% lost
    updateEntityView(view, assets, state, barracks, 1);
    expect(soot(view)).toBeCloseTo(0.3, 6);
    expect(lit(view)).toBe(1);
    // The flame sits where the DAT puts it: its offset from the hotspot in
    // sprite pixels, y down, so -20 is twenty pixels up the screen.
    const at = view.flames[0].mesh.position;
    const iso = worldToIso(barracks.position.x, barracks.position.y);
    expect(at.x - iso.x).toBeCloseTo(10, 6);
    expect(at.y - iso.y).toBeCloseTo(20, 6);

    barracks.hp = 500;   // 58% lost
    updateEntityView(view, assets, state, barracks, 2);
    expect(lit(view)).toBe(2);
    barracks.hp = 100;   // 92% lost
    updateEntityView(view, assets, state, barracks, 3);
    expect(lit(view)).toBe(3);
    expect(soot(view)).toBeCloseTo(1 - 100 / 1200, 6);
  });

  it('fades a new stage in over the effect\'s own seconds', () => {
    const assets = burningAssets();
    const state = createGame(76);
    const barracks = barracksOf(state);
    const view = createEntityView(assets, barracks);
    barracks.hp = 840;
    updateEntityView(view, assets, state, barracks, 10);
    const opacity = () => (view.flames[0].mesh.material as THREE.MeshBasicMaterial).opacity;
    expect(opacity()).toBe(0);
    updateEntityView(view, assets, state, barracks, 10.375);
    expect(opacity()).toBeCloseTo(0.5, 6);
    updateEntityView(view, assets, state, barracks, 11);
    expect(opacity()).toBe(1);
  });

  it('shows nothing on a foundation, a corpse, or after repair', () => {
    const assets = burningAssets();
    const state = createGame(77);
    const barracks = barracksOf(state);
    const view = createEntityView(assets, barracks);
    barracks.hp = 300;
    barracks.buildProgress = 0.25;
    updateEntityView(view, assets, state, barracks, 0);
    expect(lit(view)).toBe(0);
    expect(soot(view)).toBe(0);
    barracks.buildProgress = undefined;
    updateEntityView(view, assets, state, barracks, 1);
    expect(lit(view)).toBe(3);
    barracks.hp = 1200;
    updateEntityView(view, assets, state, barracks, 2);
    expect(lit(view)).toBe(0);
    expect(soot(view)).toBe(0);
    barracks.hp = 300;
    barracks.dead = true;
    updateEntityView(view, assets, state, barracks, 3);
    expect(lit(view)).toBe(0);
  });
});

describe('garrison flag overlays (#137)', () => {
  it('uses owned age offsets and x2 scale, colours the flag, and hides it when empty or dead', () => {
    const assets = annexedAssets();
    const state = createGame();
    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    const worker = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
    const source = assets.entities['town-center'];
    source.animations.flag = { frames: 1, directions: 1, frameSeconds: 0.1, mirroringMode: 0 };
    const atlas: Atlas = { image: 'flag.png', scale: 2, size: [8, 8], framesInFile: 1,
      frames: [{ x: 0, y: 0, w: 8, h: 8, cx: 4, cy: 4 }] };
    source.atlases.flag = atlas;
    source.atlases['flag-playercolor'] = { ...atlas, image: 'flag-color.png' };
    assets.textures.set('flag.png', new THREE.Texture());
    assets.textures.set('flag-color.png', new THREE.Texture());
    source.garrisonFlags = { idle: [{ animation: 'flag', x: 12, y: -40 }],
      'idle-feudal': [{ animation: 'flag', x: -7, y: -80 }, { animation: 'flag', x: 21, y: -65 }] };
    tc.garrison = [worker];
    const view = createEntityView(assets, tc);
    const before = JSON.stringify(state);
    updateEntityView(view, assets, state, tc, 0);
    const iso = worldToIso(tc.position.x, tc.position.y);
    expect(view.garrisonFlags![0].mesh.visible).toBe(true);
    expect(view.garrisonFlags![0].mesh.scale.x).toBe(4);
    expect(view.garrisonFlags![0].mesh.position.x).toBe(iso.x + 12);
    expect(view.garrisonFlags![0].mesh.position.y).toBe(iso.y + 40);
    expect(view.garrisonColors![0].mesh.visible).toBe(true);
    expect(JSON.stringify(state)).toBe(before);
    playerFor(state, 1).age = 1;
    updateEntityView(view, assets, state, tc, 1);
    expect(view.garrisonFlags!.filter(p => p.mesh.visible)).toHaveLength(2);
    expect(view.garrisonFlags![0].mesh.position.y).toBe(iso.y + 80);
    tc.garrison = undefined;
    updateEntityView(view, assets, state, tc, 2);
    expect(view.garrisonFlags!.every(p => !p.mesh.visible)).toBe(true);
    expect(view.garrisonColors!.every(p => !p.mesh.visible)).toBe(true);
    // A remembered occupancy flag is independent of the unseen live count.
    updateEntityView(view, assets, state, tc, 0, true);
    expect(view.garrisonFlags!.filter(p => p.mesh.visible)).toHaveLength(2);
    tc.dead = true;
    updateEntityView(view, assets, state, tc, 3, true);
    expect(view.garrisonFlags!.every(p => !p.mesh.visible)).toBe(true);
  });

  it.each([true, false])('shows stored relic occupancy with imported assets=%s (#291)', imported => {
    const assets = annexedAssets();
    const state = createGame();
    const relic: Entity = { id: state.nextId++, kind: 'relic', owner: 0, position: { x: 40, y: 40 },
      hp: 100, maxHp: 100, radius: .5, activity: 'idle', order: { kind: 'idle' } };
    const monastery: Entity = { ...relic, id: state.nextId++, kind: 'monastery', owner: 1,
      radius: 1.5, relics: [relic] };
    state.entities.push(monastery);
    // A real monastery asset entry, not the TC-only annex fixture.
    const source = assets.entities.monastery = { ...assets.entities['town-center'], annexes: undefined };
    source.animations.flag = { frames: 1, directions: 1, frameSeconds: 0.1, mirroringMode: 0 };
    const atlas: Atlas = { image: 'flag.png', scale: 2, size: [8, 8], framesInFile: 1,
      frames: [{ x: 0, y: 0, w: 8, h: 8, cx: 4, cy: 4 }] };
    source.atlases.flag = atlas;
    source.atlases['flag-playercolor'] = { ...atlas, image: 'flag-color.png' };
    assets.textures.set('flag.png', new THREE.Texture());
    assets.textures.set('flag-color.png', new THREE.Texture());
    source.garrisonFlags = { idle: [{ animation: 'flag', x: -74, y: -221 }] };
    const content = imported ? assets : undefined;
    const view = createEntityView(content, monastery);
    const before = JSON.stringify(state);
    updateEntityView(view, content, state, monastery, 0);
    expect(view.garrisonFlags?.filter(p => p.mesh.visible)).toHaveLength(1);
    expect(JSON.stringify(state)).toBe(before);
    if (imported) {
      const iso = worldToIso(monastery.position.x, monastery.position.y);
      expect(view.garrisonFlags![0].mesh.position.x).toBe(iso.x - 74);
      expect(view.garrisonFlags![0].mesh.position.y).toBe(iso.y + 221);
      expect(view.garrisonColors![0].mesh.visible).toBe(true);
    }
    // Explicit fog memory must override even live stored relics.
    updateEntityView(view, content, state, monastery, 0, false);
    expect(view.garrisonFlags!.every(p => !p.mesh.visible)).toBe(true);
    monastery.relics = [];
    updateEntityView(view, content, state, monastery, 1, true);
    expect(view.garrisonFlags!.filter(p => p.mesh.visible)).toHaveLength(1);
    updateEntityView(view, content, state, monastery, 2);
    expect(view.garrisonFlags!.every(p => !p.mesh.visible)).toBe(true);
    expect(view.garrisonColors!.every(p => !p.mesh.visible)).toBe(true);
    monastery.relics = [relic];
    monastery.buildProgress = .5;
    updateEntityView(view, content, state, monastery, 3);
    expect(view.garrisonFlags!.every(p => !p.mesh.visible)).toBe(true);
    monastery.buildProgress = undefined;
    monastery.dead = true;
    updateEntityView(view, content, state, monastery, 4);
    expect(view.garrisonFlags!.every(p => !p.mesh.visible)).toBe(true);
    const monk: Entity = { ...monastery, kind: 'monk', dead: false };
    const monkView = createEntityView(undefined, monk);
    updateEntityView(monkView, undefined, state, monk, 0);
    expect(monkView.garrisonFlags ?? []).toHaveLength(0);
  });
});

describe('wall connection shapes', () => {
  const wallAt = (state: GameState, x: number, y: number) => {
    const rules = state.rules.buildings['palisade-wall'];
    const entity: Entity = {
      id: state.nextId++, kind: 'palisade-wall', owner: 1, position: { x, y },
      hp: rules.hp, maxHp: rules.hp, radius: rules.radius,
      activity: 'idle', order: { kind: 'idle' },
    };
    state.entities.push(entity);
    return entity;
  };

  it('draws a lone post, a straight run, and a corner differently', () => {
    const state = createGame(61);
    const alone = wallAt(state, 20.5, 4.5);
    const post = wallShape(state, alone);

    const state2 = createGame(61);
    const middle = wallAt(state2, 20.5, 4.5);
    wallAt(state2, 21.5, 4.5);
    wallAt(state2, 19.5, 4.5);
    const straight = wallShape(state2, middle);

    const state3 = createGame(61);
    const bend = wallAt(state3, 20.5, 4.5);
    wallAt(state3, 21.5, 4.5);
    wallAt(state3, 20.5, 5.5);
    const corner = wallShape(state3, bend);

    for (const shape of [post, straight, corner]) {
      expect(shape).toBeGreaterThanOrEqual(0);
      expect(shape).toBeLessThan(5);
    }
    expect(new Set([post, straight, corner]).size).toBe(3);
  });

  it('indexes frames the imported palisade actually has', () => {
    // The renderer clamps the shape to the atlas (`Math.min(framesInFile - 1,
    // ...)`), so a mapping that ran off the end would quietly collapse the
    // corner and the post onto the same picture rather than fail. Which delta
    // means what is a measurement -- each was composited into the arrangement
    // it has to serve -- and this asserts the numbers still land somewhere.
    const path = 'public/imported/aoe2/manifest.json';
    if (!existsSync(path)) return; // open-content checkout: nothing to check
    const manifest = JSON.parse(readFileSync(path, 'utf8')) as {
      entities: Record<string, { atlases: Record<string, { framesInFile: number }> }>;
    };
    const frames = manifest.entities['palisade-wall'].atlases['idle'].framesInFile;
    const shapes = [WALL_RUN_X, WALL_RUN_Y, WALL_JOINT, WALL_POST];
    for (const shape of shapes) expect(shape).toBeLessThan(frames);
    expect(new Set(shapes).size).toBe(shapes.length);
  });

  it('reads the two axes as different runs, and joins only its own walls', () => {
    const east = createGame(62);
    const alongX = wallAt(east, 20.5, 4.5);
    wallAt(east, 21.5, 4.5);
    wallAt(east, 19.5, 4.5);

    const south = createGame(62);
    const alongY = wallAt(south, 20.5, 4.5);
    wallAt(south, 20.5, 5.5);
    wallAt(south, 20.5, 3.5);
    expect(wallShape(east, alongX)).not.toBe(wallShape(south, alongY));

    // A neighbour belonging to somebody else is a wall to walk round, not to
    // join: AoE2 does not connect a palisade to an enemy's.
    const mixed = createGame(63);
    const mine = wallAt(mixed, 20.5, 4.5);
    const theirs = wallAt(mixed, 21.5, 4.5);
    theirs.owner = 2;
    expect(wallShape(mixed, mine)).toBe(wallShape(createGame(63), wallAt(createGame(63), 20.5, 4.5)));
  });
});

describe('gates', () => {
  const gateAt = (state: GameState, x: number, y: number, along: 'x' | 'y'): Entity => {
    const rules = state.rules.buildings['palisade-gate'];
    const entity: Entity = {
      id: state.nextId++, kind: 'palisade-gate', owner: 1, position: { x, y },
      hp: rules.hp, maxHp: rules.hp, radius: rules.radius,
      footprint: along === 'x' ? { x: 1, y: 0.5 } : { x: 0.5, y: 1 },
      activity: 'idle', order: { kind: 'idle' },
    };
    state.entities.push(entity);
    return entity;
  };

  it('draws the gate unit whose stakes run the way the wall does', () => {
    // Issue #15. The projection has AoE2's own handedness (+x down-left),
    // so the unit that obstructs 2x1 along x (789, `..._ne_closed`, stakes
    // down-left) is also the one whose art lies along an x run; while the
    // projection was mirrored the two questions had different answers.
    const state = createGame(64);
    expect(chooseAnimation(state, gateAt(state, 20, 4.5, 'x')).key).toBe('palisade-gate');
    expect(chooseAnimation(state, gateAt(state, 24.5, 8, 'y')).key).toBe('palisade-gate-y');
    expect(gateBoxKey(gateAt(state, 20, 4.5, 'x'))).toBe('palisade-gate');
    expect(gateBoxKey(gateAt(state, 24.5, 8, 'y'))).toBe('palisade-gate-y');
  });

  it('draws only the authoritative gate state, regardless of nearby units', () => {
    const state = createGame(65);
    // Somewhere nobody starts, so only the units this test places are near.
    const gate = gateAt(state, 26, 26.5, 'x');
    expect(chooseAnimation(state, gate).name).toBe('idle');

    const mine = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
    mine.position = { x: 26.5, y: 26.5 };
    expect(chooseAnimation(state, gate).name).toBe('idle');
    gate.gateState = 'open';
    expect(chooseAnimation(state, gate).name).toBe('open');

    mine.position = { x: 40, y: 40 };
    const theirs = state.entities.find(e => e.owner === 2 && e.kind === 'villager')!;
    theirs.position = { x: 26.5, y: 26.5 };
    expect(chooseAnimation(state, gate).name).toBe('open');
    gate.gateState = 'blocked';
    expect(chooseAnimation(state, gate).name).toBe('idle');
  });

  it('is a foundation before it is a gate, however close its owner stands', () => {
    const state = createGame(66);
    const gate = gateAt(state, 26, 26.5, 'x');
    gate.buildProgress = 0.4;
    const mine = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
    mine.position = { x: 26.5, y: 26.5 };
    expect(chooseAnimation(state, gate).name).toBe('construction');
  });

  it('counts as part of the run the walls beside it draw', () => {
    const state = createGame(67);
    // A wall at (24.5, 30.5) with a gate covering (25, 26) of the same row.
    const wall = {
      id: state.nextId++, kind: 'palisade-wall' as const, owner: 1 as const,
      position: { x: 24.5, y: 30.5 }, hp: 1, maxHp: 1, radius: 0.5,
      activity: 'idle' as const, order: { kind: 'idle' as const },
    };
    state.entities.push(wall);
    expect(wallShape(state, wall)).toBe(WALL_POST);
    gateAt(state, 26, 30.5, 'x');
    expect(wallShape(state, wall)).toBe(WALL_RUN_X);
  });

  function hotspotOf(mesh: THREE.Mesh, sheet: Atlas, frameIndex = 0): { x: number; y: number } {
    const frame = sheet.frames[Math.min(frameIndex, sheet.frames.length - 1)];
    const scale = sheet.scale ?? 1;
    return {
      x: mesh.position.x - frame.w / scale / 2 + frame.cx / scale,
      y: mesh.position.y + frame.h / scale / 2 - frame.cy / scale,
    };
  }

  it.each(['x', 'y'] as const)(
    'aligns composite stone-gate layer 0 back pillar, shadow, colour, damage and both flags along %s (#449)',
    axis => {
      const assets = fakeAssets();
      const sign = axis === 'x' ? 1 : -1;
      const artKeyName = axis === 'x' ? 'stone-gate' : 'stone-gate-y';
      const still: AnimationInfo = { frames: 1, directions: 1, frameSeconds: 0, mirroringMode: 0 };
      const flagAnim: AnimationInfo = { frames: 2, directions: 1, frameSeconds: 0.05, mirroringMode: 0 };
      const collapseAnim: AnimationInfo = { frames: 2, directions: 1, frameSeconds: 0.1, mirroringMode: 0 };
      const x2Sheet = (image: string, w: number, h: number, cx: number, cy: number, frames = 1): Atlas => ({
        image, size: [w * frames, h], scale: 2, framesInFile: frames,
        frames: Array.from({ length: frames }, (_, i) => ({ x: i * w, y: 0, w, h, cx, cy })),
      });
      const animations: Record<string, AnimationInfo> = {
        construction: { frames: 1, directions: 3, frameSeconds: 0, mirroringMode: 0 },
        idle: still,
        'idle-layer-1': still,
        'idle-layer-2': still,
        'idle-layer-3': flagAnim,
        'idle-layer-4': flagAnim,
        open: still,
        'open-layer-1': still,
        'open-layer-2': still,
        'open-layer-3': flagAnim,
        'open-layer-4': flagAnim,
        death: collapseAnim,
        'death-layer-1': collapseAnim,
        'death-layer-2': collapseAnim,
        decay: still,
        'decay-layer-1': still,
        'decay-layer-2': still,
      };
      const atlases: Record<string, Atlas> = {};
      const addAtlas = (name: string, w: number, h: number, cx: number, cy: number, frames = 1) => {
        const image = `${artKeyName}/${name}.png`;
        atlases[name] = x2Sheet(image, w, h, cx, cy, frames);
        addTextures(assets.textures, [image]);
      };
      addAtlas('construction', 484, 372, 248, 252, 3);
      for (const pose of ['idle', 'open'] as const) {
        for (const suffix of ['', '-shadow', '-playercolor', '-damage']) {
          addAtlas(`${pose}${suffix}`, 200, 352, 100, 304);
          addAtlas(`${pose}-layer-2${suffix}`, 200, 352, 100, 304);
        }
        for (const suffix of ['', '-shadow', '-damage']) {
          addAtlas(`${pose}-layer-1${suffix}`, 228, 308, 112, 260);
        }
        for (const idx of [3, 4]) {
          for (const suffix of ['', '-shadow', '-playercolor']) {
            addAtlas(`${pose}-layer-${idx}${suffix}`, 92, 132, 4, 128, 2);
          }
        }
      }
      for (const [name, frames] of [['death', 2], ['decay', 1]] as const) {
        for (const suffix of ['', '-playercolor']) {
          addAtlas(`${name}${suffix}`, 200, 352, 100, 304, frames);
          addAtlas(`${name}-layer-2${suffix}`, 200, 352, 100, 304, frames);
        }
        addAtlas(`${name}-layer-1`, 228, 308, 112, 260, frames);
      }
      const makeLayers = (pose: 'idle' | 'open') => [
        { animation: pose, x: 72 * sign, y: -36 },
        { animation: `${pose}-layer-1`, x: 0, y: 0 },
        { animation: `${pose}-layer-2`, x: -72 * sign, y: 36 },
        { animation: `${pose}-layer-3`, x: 72 * sign, y: -166 },
        { animation: `${pose}-layer-4`, x: -72 * sign, y: -94 },
      ];
      const makeRuinLayers = (pose: 'death' | 'decay') => [
        { animation: pose, x: 72 * sign, y: -36 },
        { animation: `${pose}-layer-1`, x: 0, y: 0 },
        { animation: `${pose}-layer-2`, x: -72 * sign, y: 36 },
      ];
      assets.entities[artKeyName] = {
        category: 'building',
        animations,
        atlases,
        animationLayers: {
          construction: [{ animation: 'construction', x: 0, y: 0 }],
          idle: makeLayers('idle'),
          open: makeLayers('open'),
          death: makeRuinLayers('death'),
          decay: makeRuinLayers('decay'),
        },
      };

      const state = createGame(449);
      state.elevation.fill(2);
      const rules = state.rules.buildings['stone-gate'];
      const pos = axis === 'x' ? { x: 20, y: 20.5 } : { x: 20.5, y: 20 };
      const gate: Entity = {
        id: state.nextId++, kind: 'stone-gate', owner: 1, position: pos,
        hp: rules.hp / 2, maxHp: rules.hp, radius: rules.radius,
        footprint: axis === 'x' ? { x: 2, y: 0.5 } : { x: 0.5, y: 2 },
        gateState: 'closed', activity: 'idle', order: { kind: 'idle' },
      };
      state.entities.push(gate);
      const view = createEntityView(assets, gate);
      const origin = worldToIso(pos.x, pos.y);
      const raise = 2 * ELEVATION_PIXELS;

      for (const pose of ['idle', 'open'] as const) {
        gate.gateState = pose === 'open' ? 'open' : 'closed';
        updateEntityView(view, assets, state, gate, 0);

        const backPillar = hotspotOf(view.body.mesh, atlases[pose]);
        const backShadow = hotspotOf(view.shadow.mesh, atlases[`${pose}-shadow`]);
        const backColor = hotspotOf(view.color.mesh, atlases[`${pose}-playercolor`]);
        const backDamage = hotspotOf(view.damage!.mesh, atlases[`${pose}-damage`]);
        const doorway = hotspotOf(view.annexes[0].mesh, atlases[`${pose}-layer-1`]);
        const frontPillar = hotspotOf(view.annexes[1].mesh, atlases[`${pose}-layer-2`]);
        const backFlag = hotspotOf(view.annexes[2].mesh, atlases[`${pose}-layer-3`]);
        const frontFlag = hotspotOf(view.annexes[3].mesh, atlases[`${pose}-layer-4`]);

        // Back pillar (layer 0) lands at ±1.5 tiles along the gate axis, never at (0, 0).
        const expectedBack = { x: origin.x + 72 * sign, y: origin.y + 36 + raise };
        const expectedFront = { x: origin.x - 72 * sign, y: origin.y - 36 + raise };
        expect(backPillar).toEqual(expectedBack);
        expect(backShadow).toEqual(expectedBack);
        expect(backColor).toEqual(expectedBack);
        expect(backDamage).toEqual(expectedBack);
        expect(doorway).toEqual({ x: origin.x, y: origin.y + raise });
        expect(frontPillar).toEqual(expectedFront);

        // Both flags sit directly atop their respective stone pillars with identical offsets.
        expect(backFlag.x - backPillar.x).toBe(0);
        expect(backFlag.y - backPillar.y).toBe(130);
        expect(frontFlag.x - frontPillar.x).toBe(0);
        expect(frontFlag.y - frontPillar.y).toBe(130);

        // Back-to-front painter order: shadow < back pillar < doorway < front pillar < flags.
        expect(view.shadow.mesh.renderOrder).toBeLessThan(view.body.mesh.renderOrder);
        expect(view.body.mesh.renderOrder).toBeLessThan(view.color.mesh.renderOrder);
        expect(view.color.mesh.renderOrder).toBeLessThan(view.damage!.mesh.renderOrder);
        expect(view.damage!.mesh.renderOrder).toBeLessThan(view.annexes[0].mesh.renderOrder);
        expect(view.annexes[0].mesh.renderOrder).toBeLessThan(view.annexes[1].mesh.renderOrder);
        expect(view.annexes[1].mesh.renderOrder).toBeLessThan(view.annexes[2].mesh.renderOrder);
        expect(view.annexes[2].mesh.renderOrder).toBeLessThan(view.annexes[3].mesh.renderOrder);
      }

      // Under construction: single full-gate sprite resets layer-0 offset to (0, 0).
      gate.buildProgress = 0.5;
      updateEntityView(view, assets, state, gate, 0.2);
      expect(hotspotOf(view.body.mesh, atlases.construction)).toEqual({ x: origin.x, y: origin.y + raise });
      expect(view.annexes.every(p => !p.mesh.visible)).toBe(true);
      expect(view.layerShadows!.every(p => !p.mesh.visible)).toBe(true);

      // Destruction and rubble preserve back/front pillar alignment with no flags or player colour.
      gate.buildProgress = undefined;
      gate.dead = true;
      updateEntityView(view, assets, state, gate, 1);
      expect(view.animationState).toBe(`${artKeyName}/death`);
      expect(hotspotOf(view.body.mesh, atlases.death)).toEqual({ x: origin.x + 72 * sign, y: origin.y + 36 + raise });
      expect(hotspotOf(view.annexes[0].mesh, atlases['death-layer-1'])).toEqual({ x: origin.x, y: origin.y + raise });
      expect(hotspotOf(view.annexes[1].mesh, atlases['death-layer-2'])).toEqual({ x: origin.x - 72 * sign, y: origin.y - 36 + raise });
      expect(view.annexes[2].mesh.visible).toBe(false);
      expect(view.annexes[3].mesh.visible).toBe(false);
      expect(view.color.mesh.visible).toBe(false);
      expect(view.annexColors.every(p => !p.mesh.visible)).toBe(true);

      updateEntityView(view, assets, state, gate, 5);
      expect(view.animationState).toBe(`${artKeyName}/decay`);
      expect(hotspotOf(view.body.mesh, atlases.decay)).toEqual({ x: origin.x + 72 * sign, y: origin.y + 36 + raise });
      expect(hotspotOf(view.annexes[0].mesh, atlases['decay-layer-1'])).toEqual({ x: origin.x, y: origin.y + raise });
      expect(hotspotOf(view.annexes[1].mesh, atlases['decay-layer-2'])).toEqual({ x: origin.x - 72 * sign, y: origin.y - 36 + raise });
    },
  );

  it('aligns owned Britons and Inca stone, fortified and palisade gates across both axes and poses (#449)', () => {
    const path = 'public/imported/aoe2/manifest.json';
    if (!existsSync(path)) return; // open-content checkout: nothing to check
    const manifest = expandAtlasFrames(JSON.parse(readFileSync(path, 'utf8')) as {
      entities: Record<string, ImportedEntity>;
      civilizations?: Record<string, { entities?: Record<string, ImportedEntity> }>;
      atlasFrames?: Record<string, unknown[]>;
    });
    const gateKeys = [
      'palisade-gate', 'palisade-gate-y',
      'stone-gate', 'stone-gate-y',
      'fortified-gate', 'fortified-gate-y',
    ];
    const assets = fakeAssets();
    const register = (key: string, entity: ImportedEntity | undefined) => {
      if (!entity) return;
      assets.entities[key] = entity;
      for (const sheet of Object.values(entity.atlases ?? {})) {
        for (const frame of sheet.frames) {
          const image = atlasPage(sheet, frame).image;
          if (!assets.textures.has(image)) addTextures(assets.textures, [image]);
        }
      }
    };
    for (const key of gateKeys) {
      register(key, manifest.entities[key]);
      register(`civilizations/incas/${key}`, manifest.civilizations?.incas?.entities?.[key]);
    }

    for (const civ of ['britons', 'incas'] as const) {
      assets.civilizationForOwner = owner => (owner === 1 ? civ : undefined);
      const state = createGame(449);
      state.elevation.fill(0);

      for (const kind of ['stone-gate', 'fortified-gate'] as const) {
        for (const axis of ['x', 'y'] as const) {
          const pos = axis === 'x' ? { x: 24, y: 24.5 } : { x: 24.5, y: 24 };
          const rules = state.rules.buildings[kind];
          const gate: Entity = {
            id: state.nextId++, kind, owner: 1, position: pos,
            hp: rules.hp / 2, maxHp: rules.hp, radius: rules.radius,
            footprint: axis === 'x' ? { x: 2, y: 0.5 } : { x: 0.5, y: 2 },
            gateState: 'closed', activity: 'idle', order: { kind: 'idle' },
          };
          state.entities.push(gate);
          const view = createEntityView(assets, gate);
          const baseKey = axis === 'x' ? kind : `${kind}-y`;
          const imported = assets.entities[`civilizations/${civ}/${baseKey}`] ?? assets.entities[baseKey];
          expect(imported, `${civ}/${baseKey}`).toBeDefined();
          const expectedBack = axis === 'x'
            ? worldToIso(pos.x - 1.5, pos.y)
            : worldToIso(pos.x, pos.y - 1.5);
          const expectedCenter = worldToIso(pos.x, pos.y);
          const expectedFront = axis === 'x'
            ? worldToIso(pos.x + 1.5, pos.y)
            : worldToIso(pos.x, pos.y + 1.5);

          for (const pose of ['idle', 'open'] as const) {
            gate.gateState = pose === 'open' ? 'open' : 'closed';
            updateEntityView(view, assets, state, gate, 0);

            const backPillar = hotspotOf(view.body.mesh, imported.atlases[pose]);
            const backShadow = hotspotOf(view.shadow.mesh, imported.atlases[`${pose}-shadow`]);
            const backColor = hotspotOf(view.color.mesh, imported.atlases[`${pose}-playercolor`]);
            const doorway = hotspotOf(view.annexes[0].mesh, imported.atlases[`${pose}-layer-1`]);
            const frontPillar = hotspotOf(view.annexes[1].mesh, imported.atlases[`${pose}-layer-2`]);
            const backFlag = hotspotOf(view.annexes[2].mesh, imported.atlases[`${pose}-layer-3`]);
            const frontFlag = hotspotOf(view.annexes[3].mesh, imported.atlases[`${pose}-layer-4`]);

            expect(backPillar).toEqual(expectedBack);
            expect(backShadow).toEqual(expectedBack);
            expect(backColor).toEqual(expectedBack);
            expect(doorway).toEqual(expectedCenter);
            expect(frontPillar).toEqual(expectedFront);

            // Back flag and front flag sit at the exact same offset atop their respective pillars.
            expect(backFlag.x - backPillar.x).toBe(frontFlag.x - frontPillar.x);
            expect(backFlag.y - backPillar.y).toBe(frontFlag.y - frontPillar.y);
            expect(Math.abs(backFlag.x - backPillar.x)).toBeLessThanOrEqual(4);
            expect(backFlag.y - backPillar.y).toBeGreaterThanOrEqual(115);
            expect(backFlag.y - backPillar.y).toBeLessThanOrEqual(150);
          }

          // Destruction and rubble keep both corner pillars symmetrically bracketing the doorway.
          gate.dead = true;
          updateEntityView(view, assets, state, gate, 1);
          expect(hotspotOf(view.body.mesh, imported.atlases.death)).toEqual(expectedBack);
          expect(hotspotOf(view.annexes[0].mesh, imported.atlases['death-layer-1'])).toEqual(expectedCenter);
          expect(hotspotOf(view.annexes[1].mesh, imported.atlases['death-layer-2'])).toEqual(expectedFront);
          updateEntityView(view, assets, state, gate, 20);
          expect(hotspotOf(view.body.mesh, imported.atlases.decay)).toEqual(expectedBack);
          expect(hotspotOf(view.annexes[0].mesh, imported.atlases['decay-layer-1'])).toEqual(expectedCenter);
          expect(hotspotOf(view.annexes[1].mesh, imported.atlases['decay-layer-2'])).toEqual(expectedFront);
        }
      }

      // Palisade gates (single-layer doorway art) remain centered on both axes and poses.
      for (const axis of ['x', 'y'] as const) {
        const pos = axis === 'x' ? { x: 18, y: 18.5 } : { x: 18.5, y: 18 };
        const gate = gateAt(state, pos.x, pos.y, axis);
        const view = createEntityView(assets, gate);
        const baseKey = axis === 'x' ? 'palisade-gate' : 'palisade-gate-y';
        const imported = assets.entities[`civilizations/${civ}/${baseKey}`] ?? assets.entities[baseKey];
        const expectedCenter = worldToIso(pos.x, pos.y);
        for (const pose of ['idle', 'open'] as const) {
          gate.gateState = pose === 'open' ? 'open' : 'closed';
          updateEntityView(view, assets, state, gate, 0);
          expect(hotspotOf(view.body.mesh, imported.atlases[pose])).toEqual(expectedCenter);
          expect(hotspotOf(view.shadow.mesh, imported.atlases[`${pose}-shadow`])).toEqual(expectedCenter);
          expect(view.annexes).toHaveLength(0);
        }
      }
    }
  });
});

describe('the gather-point flag', () => {
  function flagAssets(): ContentAssets {
    const assets = fakeAssets();
    const frames = [
      { x: 0, y: 0, w: 4, h: 4, cx: 2, cy: 2 },
      { x: 4, y: 0, w: 4, h: 4, cx: 2, cy: 2 },
    ];
    addTextures(assets.textures, ['rally-flag/idle.png', 'rally-flag/idle-playercolor.png'], 8, 4);
    const atlas = (image: string): Atlas => ({ image, size: [8, 4], framesInFile: 2, frames });
    assets.entities['rally-flag'] = {
      category: 'effect',
      animations: { idle: { frames: 2, directions: 1, frameSeconds: 0.1, mirroringMode: 0 } },
      atlases: {
        idle: atlas('rally-flag/idle.png'),
        'idle-playercolor': atlas('rally-flag/idle-playercolor.png'),
      },
    };
    return assets;
  }

  it('waves the owner\'s flag where the rally point is', () => {
    const assets = flagAssets();
    const view = createFlagView(assets, 1);
    updateFlagView(view, assets, 1, { x: 4, y: 6 }, 0);
    expect(view.group.visible).toBe(true);
    expect(view.body.mesh.visible).toBe(true);
    // Player colour on the cloth, through the same ramp a unit gets.
    expect(view.color.mapNode?.value).toBe(assets.textures.get('rally-flag/idle-playercolor.png'));
    // Over every sprite: a building between the camera and the flag must not
    // swallow the marker.
    expect(view.body.mesh.renderOrder).toBeGreaterThan(4000);
    const first = view.body.mesh.geometry.getAttribute('uv').getX(0);
    updateFlagView(view, assets, 1, { x: 4, y: 6 }, 0.15);
    expect(view.body.mesh.geometry.getAttribute('uv').getX(0)).not.toBe(first);
  });

  it('draws nothing without the imported flag', () => {
    const assets = fakeAssets();
    const view = createFlagView(assets, 1);
    updateFlagView(view, assets, 1, { x: 4, y: 6 }, 0);
    expect(view.group.visible).toBe(false);
  });
});

describe('directional wall construction & house death/decay variant preservation (#466)', () => {
  it('keeps stone-wall and fortified-wall construction locked to their true wallShape across all 4 stages (P1-1)', () => {
    const assets = fakeAssets();
    const makeWallAtlas = (image: string, count: number): Atlas => ({
      image, size: [count * 4, 4], framesInFile: count,
      frames: Array.from({ length: count }, (_, i) => ({ x: i * 4, y: 0, w: 4, h: 4, cx: 2, cy: 2 })),
    });
    addTextures(assets.textures, ['stone-wall/idle.png', 'stone-wall/construction.png', 'fortified-wall/construction.png', 'palisade-wall/construction.png']);
    assets.entities['stone-wall'] = {
      category: 'building',
      animations: {
        idle: { frames: 1, directions: 5, frameSeconds: 0, mirroringMode: 0 },
        construction: { frames: 4, directions: 5, frameSeconds: 0, mirroringMode: 0 },
      },
      atlases: {
        idle: makeWallAtlas('stone-wall/idle.png', 5),
        construction: makeWallAtlas('stone-wall/construction.png', 20),
      },
    };
    assets.entities['fortified-wall'] = {
      category: 'building',
      animations: {
        idle: { frames: 1, directions: 5, frameSeconds: 0, mirroringMode: 0 },
        construction: { frames: 4, directions: 5, frameSeconds: 0, mirroringMode: 0 },
      },
      atlases: {
        idle: makeWallAtlas('stone-wall/idle.png', 5),
        construction: makeWallAtlas('fortified-wall/construction.png', 20),
      },
    };
    assets.entities['palisade-wall'] = {
      category: 'building',
      animations: {
        idle: { frames: 1, directions: 5, frameSeconds: 0, mirroringMode: 0 },
        construction: { frames: 1, directions: 3, frameSeconds: 0, mirroringMode: 0 },
      },
      atlases: {
        idle: makeWallAtlas('stone-wall/idle.png', 5),
        construction: makeWallAtlas('palisade-wall/construction.png', 3),
      },
    };

    const makeWall = (state: GameState, kind: 'stone-wall' | 'fortified-wall' | 'palisade-wall', x: number, y: number, progress?: number): Entity => ({
      id: state.nextId++, kind, owner: 1, position: { x, y },
      hp: 100, maxHp: 900, radius: 0.5, buildProgress: progress,
      activity: 'idle', order: { kind: 'idle' },
    });

    // Test all 5 orientations: X-run (0), Y-run (1), lone post (2), diag-H (3), diag-V (4).
    const arrangements: [number, [number, number][]][] = [
      [0, [[21.5, 20.5]]], // along +x
      [1, [[20.5, 21.5]]], // along +y
      [2, []],             // lone post / joint
      [3, [[21.5, 19.5]]], // diag-H (+x, -y)
      [4, [[21.5, 21.5]]], // diag-V (+x, +y)
    ];
    for (const kind of ['stone-wall', 'fortified-wall'] as const) {
      for (const [expectedShape, neighbors] of arrangements) {
        const state = createGame(466);
        state.entities = [];
        const wall = makeWall(state, kind, 20.5, 20.5, 0);
        state.entities.push(wall);
        for (const [nx, ny] of neighbors) state.entities.push(makeWall(state, kind, nx, ny));
        expect(wallShape(state, wall)).toBe(expectedShape);

        const view = createEntityView(assets, wall);
        const observed: number[] = [];
        for (const p of [0.0, 0.3, 0.6, 0.95]) {
          wall.buildProgress = p;
          updateEntityView(view, assets, state, wall, p);
          observed.push(view.frameIndex!);
        }
        expect(observed).toEqual([
          expectedShape * 4 + 0,
          expectedShape * 4 + 1,
          expectedShape * 4 + 2,
          expectedShape * 4 + 3,
        ]);
      }
    }

    // Palisade-wall (1f x 3d) keeps its 3-stage flat progression.
    const palState = createGame(466);
    palState.entities = [];
    const pal = makeWall(palState, 'palisade-wall', 20.5, 20.5, 0);
    palState.entities.push(pal);
    const palView = createEntityView(assets, pal);
    const palStages = [0.0, 0.5, 0.95].map(p => {
      pal.buildProgress = p;
      updateEntityView(palView, assets, palState, pal, p);
      return palView.frameIndex;
    });
    expect(palStages).toEqual([0, 1, 2]);
  });

  it('preserves each house’s exact standing variant through death (100f/3d) and decay (1f/3d) for both owners (P1-8)', () => {
    const assets = fakeAssets();
    const makeSheet = (image: string, count: number): Atlas => ({
      image, size: [count * 4, 4], framesInFile: count,
      frames: Array.from({ length: count }, (_, i) => ({ x: i * 4, y: 0, w: 4, h: 4, cx: 2, cy: 2 })),
    });
    addTextures(assets.textures, ['house/idle.png', 'house/death.png', 'house/decay.png']);
    assets.entities.house = {
      category: 'building',
      animations: {
        idle: { frames: 3, directions: 1, frameSeconds: 0, mirroringMode: 0 },
        death: { frames: 100, directions: 3, frameSeconds: 0.083333, mirroringMode: 0 },
        decay: { frames: 1, directions: 3, frameSeconds: 0, mirroringMode: 0 },
      },
      atlases: {
        idle: makeSheet('house/idle.png', 3),
        death: makeSheet('house/death.png', 300),
        decay: makeSheet('house/decay.png', 3),
      },
    };

    const state = createGame(466);
    const seenVariants = new Set<number>();
    for (const owner of [1, 2] as const) {
      for (let i = 0; i < 9; i++) {
        const house: Entity = {
          id: state.nextId++, kind: 'house', owner,
          position: { x: 12.5 + i * 3, y: 15.5 + owner * 4 },
          hp: 550, maxHp: 550, radius: 1, activity: 'idle', order: { kind: 'idle' },
        };
        const view = createEntityView(assets, house);
        updateEntityView(view, assets, state, house, 0);
        const standingVariant = view.frameIndex!;
        seenVariants.add(standingVariant);

        // Collapsing house must animate within the exact same variant's 100-frame slice!
        house.dead = true;
        house.hp = 0;
        updateEntityView(view, assets, state, house, 2.0);
        expect(view.animationState).toBe('house/death');
        expect(Math.floor(view.frameIndex! / 100)).toBe(standingVariant);

        // Decayed rubble after 100 * 0.083333s (~8.33s) keeps the exact same variant!
        updateEntityView(view, assets, state, house, 12.0);
        expect(view.animationState).toBe('house/decay');
        expect(view.frameIndex).toBe(standingVariant);
      }
    }
    // Exercise all 3 house variants so the test isn't vacuously passing on variant 0.
    expect(seenVariants.size).toBe(3);
  });
});
