import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as THREE from 'three/webgpu';
import { describe, expect, it } from 'vitest';
import { addNode, addStartingEntity, createGame } from '../sim/game';
import type { Entity } from '../sim/types';
import type { AnimationInfo, Atlas, ContentAssets, ImportedTerrain } from './assets';
import { buildingShadowPass, GROUND_SHADOW_LAYER } from './building-shadows';
import { GROUND_FOG_ORDER } from './render-order';
import { createScatter, fillScatter } from './scatter';
import {
  createEntityView, createFlagView, dimFogSnapshot, refreshEntityTextures,
  sceneryVariantIndex, updateEntityView, updateFlagView,
} from './sprites';
import { addTextures, annexedAssets, atlas, fakeAssets } from './test-helpers/sprite-assets';
import { createFog, createGround } from './world';
import { visibilityFor } from '../sim/army-teams';

const GROUND_MASK = 1 << GROUND_SHADOW_LAYER;
const MAIN_MASK = 1;

function expectShadowPassMesh(mesh: THREE.Mesh): void {
  expect(mesh.layers.mask).toBe(GROUND_MASK);
  const material = mesh.material as THREE.MeshBasicMaterial;
  expect(material.blending).toBe(THREE.CustomBlending);
  expect(material.blendSrc).toBe(THREE.ZeroFactor);
  expect(material.blendDst).toBe(THREE.OneFactor);
  expect(material.blendSrcAlpha).toBe(THREE.ZeroFactor);
  expect(material.blendDstAlpha).toBe(THREE.OneMinusSrcAlphaFactor);
}

function expectMainPassMesh(mesh: THREE.Mesh): void {
  expect(mesh.layers.mask).toBe(MAIN_MASK);
  expect((mesh.material as THREE.Material).blending).toBe(THREE.NormalBlending);
}

function expectDynamicShadowPiece(piece: { mesh: THREE.Mesh; dynamicShadowUniform?: { value: number } }): void {
  expectMainPassMesh(piece.mesh);
  expect(piece.dynamicShadowUniform?.value).toBe(1);
}

function makePass() {
  const scene = new THREE.Scene();
  const camera = new THREE.OrthographicCamera(-640, 640, 400, -400, -1000, 1000);
  const shadows = buildingShadowPass(scene, camera);
  return { scene, camera, shadows };
}

describe('shared ground shadow pass (#379, #395, #396)', () => {
  it('preserves building shadow, annex, layer and farm-patch routing without touching body layers', () => {
    const { scene, shadows } = makePass();
    const assets = annexedAssets();
    const tcArt = assets.entities['town-center'];
    addTextures(assets.textures, [
      'tc/idle-shadow.png', 'tc/annex0-idle-shadow.png',
      'tc/extra.png', 'tc/extra-shadow.png', 'tc/idle-damage.png',
      'terrain/farm.png', 'terrain/farm-c1.png',
    ]);
    tcArt.atlases['idle-shadow'] = atlas('tc/idle-shadow.png');
    tcArt.atlases['idle-damage'] = atlas('tc/idle-damage.png');
    tcArt.annexes![0].atlases['annex0-idle-shadow'] = atlas('tc/annex0-idle-shadow.png');
    tcArt.animations.extra = tcArt.animations.idle;
    tcArt.atlases.extra = atlas('tc/extra.png');
    tcArt.atlases['extra-shadow'] = atlas('tc/extra-shadow.png');
    tcArt.animationLayers = {
      idle: [{ animation: 'idle', x: 0, y: 0 }, { animation: 'extra', x: 0, y: 0 }],
    };
    const farmSlot = (image: string, terrainId: number): ImportedTerrain => ({
      terrainId, name: image, texture: image, image, dimensions: [6, 6],
      blendPriority: 186, blendType: 1, minimapColor: [90, 120, 40],
    });
    assets.terrain = {
      farm: farmSlot('terrain/farm.png', 7),
      'farm-construction': farmSlot('terrain/farm-c1.png', 29),
    };

    const state = createGame(379);
    const ground = createGround(state, assets);
    shadows.setGround(ground);
    ground.traverse(obj => expect(obj.layers.mask).toBe(GROUND_MASK));
    ground.traverse(obj => {
      if (obj instanceof THREE.Mesh) expect((obj.material as THREE.Material).blending).toBe(THREE.NormalBlending);
    });

    // Resolve quad sits at renderOrder 0 on main layer 0, opaque, below fog (900).
    const resolveQuad = scene.children[0] as THREE.Mesh;
    expect(resolveQuad.layers.mask).toBe(MAIN_MASK);
    expect(resolveQuad.renderOrder).toBe(0);
    expect((resolveQuad.material as THREE.Material).transparent).toBe(false);

    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    tc.hp = tc.maxHp / 2;
    const tcView = createEntityView(assets, tc);
    updateEntityView(tcView, assets, state, tc, 0);
    shadows.include(tcView);

    expectShadowPassMesh(tcView.shadow.mesh);
    for (const piece of tcView.annexShadows!) expectShadowPassMesh(piece.mesh);
    for (const piece of tcView.layerShadows!) expectShadowPassMesh(piece.mesh);
    expect(tcView.shadow.mesh.visible).toBe(true);
    expect(tcView.annexShadows![0].mesh.visible).toBe(true);
    expect(tcView.layerShadows![1].mesh.visible).toBe(true);

    // Non-shadow pieces remain on main layer 0.
    expectMainPassMesh(tcView.body.mesh);
    expectMainPassMesh(tcView.damage!.mesh);
    for (const piece of tcView.annexes) expectMainPassMesh(piece.mesh);
    for (const piece of tcView.annexColors) expect(piece.mesh.layers.mask).toBe(MAIN_MASK);

    // Farm patches render as ground in layer 1 (NormalBlending) and stay on layer 1 when rebuilt.
    const farmRules = state.rules.buildings.farm;
    const farm: Entity = {
      id: state.nextId++, kind: 'farm', owner: 1, position: { x: 40.5, y: 40.5 },
      hp: farmRules.hp, maxHp: farmRules.hp, radius: farmRules.radius,
      buildProgress: 0.2, activity: 'idle', order: { kind: 'idle' },
    };
    const farmView = createEntityView(assets, farm);
    updateEntityView(farmView, assets, state, farm, 0);
    shadows.include(farmView);
    const constructionPatch = farmView.patch!;
    expect(constructionPatch.layers.mask).toBe(GROUND_MASK);
    expect((constructionPatch.material as THREE.Material).blending).toBe(THREE.NormalBlending);

    farm.buildProgress = undefined;
    updateEntityView(farmView, assets, state, farm, 1);
    expect(farmView.patch).not.toBe(constructionPatch);
    shadows.include(farmView);
    expect(farmView.patch!.layers.mask).toBe(GROUND_MASK);
    expect((farmView.patch!.material as THREE.Material).blending).toBe(THREE.NormalBlending);
  });

  it('includes standing trees across variants, felled trunks, and retires depleted tree shadows (#395)', () => {
    const { shadows } = makePass();
    const assets = fakeAssets();
    const frames = Array.from({ length: 42 }, (_, i) => ({ x: i * 4, y: 0, w: 4, h: 4, cx: 2, cy: 2 }));
    const treeAtlas = (image: string): Atlas => ({ image, size: [168, 4], framesInFile: 42, scale: 2, frames });
    const felledAtlas = (image: string): Atlas => ({
      image, size: [24, 4], framesInFile: 6, scale: 2,
      frames: Array.from({ length: 6 }, (_, i) => ({ x: i * 4, y: 0, w: 4, h: 4, cx: 2, cy: 2 })),
    });
    addTextures(assets.textures, [
      'tree-oak/idle.png', 'tree-oak/idle-shadow.png',
      'tree-oak/death.png', 'tree-oak/death-shadow.png',
    ], 168, 4);
    const still: AnimationInfo = { frames: 1, directions: 42, frameSeconds: 0, mirroringMode: 0 };
    assets.entities['tree-oak'] = {
      category: 'resource',
      animations: { idle: still, death: { ...still, directions: 6 } },
      atlases: {
        idle: treeAtlas('tree-oak/idle.png'),
        'idle-shadow': treeAtlas('tree-oak/idle-shadow.png'),
        death: felledAtlas('tree-oak/death.png'),
        'death-shadow': felledAtlas('tree-oak/death-shadow.png'),
      },
    };

    const state = createGame(7, undefined, undefined, 'black-forest');
    state.nextId = 42 * 100;
    const tree0 = addNode(state, 'tree', { x: 40.5, y: 40.5 });
    state.nextId = 42 * 100 + 16;
    const tree16 = addNode(state, 'tree', { x: 42.5, y: 40.5 });

    const frame0 = sceneryVariantIndex(tree0.id, tree0.position.x, tree0.position.y, state.matchSeed ?? 0, 42);
    const frame16 = sceneryVariantIndex(tree16.id, tree16.position.x, tree16.position.y, state.matchSeed ?? 0, 42);
    expect(frame0).not.toBe(frame16);

    for (const [tree, expectedFrame] of [[tree0, frame0], [tree16, frame16]] as const) {
      const view = createEntityView(assets, tree);
      updateEntityView(view, assets, state, tree, 0);
      shadows.include(view);
      expect(view.frameIndex).toBe(expectedFrame);
      expect(view.shadow.mesh.visible).toBe(true);
      expectShadowPassMesh(view.shadow.mesh);
      expectMainPassMesh(view.body.mesh);
      expect(view.shadow.mesh.renderOrder).toBeLessThan(GROUND_FOG_ORDER);
      expect(view.body.mesh.renderOrder).toBeGreaterThan(950);
    }

    // First chop fells the tree (still casts trunk death-shadow on GROUND_SHADOW_LAYER).
    const view = createEntityView(assets, tree16);
    tree16.amount = state.rules.nodes.tree.amount - 1;
    updateEntityView(view, assets, state, tree16, 1);
    shadows.include(view);
    expect(view.animationState).toBe('tree-oak/death');
    expect(view.shadow.mesh.visible).toBe(true);
    expect(view.shadow.textureImage).toBe('tree-oak/death-shadow.png');
    expectShadowPassMesh(view.shadow.mesh);

    // Depleted/dead tree hides its shadow and cannot be revived by a late texture refresh.
    const delayed = assets.textures.get('tree-oak/death-shadow.png')!;
    assets.textures.delete('tree-oak/death-shadow.png');
    updateEntityView(view, assets, state, tree16, 2);
    expect(view.shadow.pendingTexture).toBe('tree-oak/death-shadow.png');
    tree16.dead = true;
    updateEntityView(view, assets, state, tree16, 3);
    assets.textures.set('tree-oak/death-shadow.png', delayed);
    refreshEntityTextures(view, assets);
    expect(view.shadow.mesh.visible).toBe(false);
    expect(view.shadow.pendingTexture).toBeUndefined();
    expect(view.shadow.textureImage).toBeUndefined();
  });

  it('routes dynamic unit shadows onto main pass above resolve across idle, move, work and attack, and clears them on death (#396, #455)', () => {
    const { shadows } = makePass();
    const assets = fakeAssets();
    const anim: AnimationInfo = { frames: 2, directions: 8, frameSeconds: 0.1, mirroringMode: 0 };
    const unitSheet = (image: string): Atlas => ({
      image, size: [64, 4], framesInFile: 16, scale: 2,
      frames: Array.from({ length: 16 }, (_, i) => ({ x: i * 4, y: 0, w: 4, h: 4, cx: 2, cy: 2 })),
    });
    const addUnitArt = (key: string, names: string[]) => {
      const animations: Record<string, AnimationInfo> = {};
      const atlases: Record<string, Atlas> = {};
      for (const name of names) {
        animations[name] = anim;
        const images = [`${key}/${name}.png`, `${key}/${name}-shadow.png`, `${key}/${name}-playercolor.png`];
        addTextures(assets.textures, images, 64, 4);
        atlases[name] = unitSheet(images[0]);
        atlases[`${name}-shadow`] = unitSheet(images[1]);
        if (!name.startsWith('death')) atlases[`${name}-playercolor`] = unitSheet(images[2]);
      }
      assets.entities[key] = { category: 'unit', animations, atlases };
    };
    addUnitArt('villager', ['idle', 'walk', 'attack', 'death']);
    addUnitArt('villager-lumberjack', ['idle', 'walk', 'work', 'carry', 'death']);
    addUnitArt('scout-cavalry', ['idle', 'walk', 'attack', 'death']);
    addUnitArt('militia', ['idle', 'walk', 'attack', 'death']);
    addUnitArt('archer', ['idle', 'walk', 'attack', 'death']);
    addUnitArt('sheep', ['idle', 'walk', 'death']);

    const state = createGame(396);
    const tree = state.entities.find(e => e.resourceKind === 'wood')!;
    const villager = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
    const scout = state.entities.find(e => e.owner === 1 && e.kind === 'scout-cavalry')!;
    const militia = addStartingEntity(state, 'militia', 1, { x: 42, y: 42 }, state.rules.units.militia);
    const archer = addStartingEntity(state, 'archer', 1, { x: 43, y: 42 }, state.rules.units.archer);
    const sheep = addStartingEntity(state, 'sheep', 1, { x: 44, y: 42 }, state.rules.units.sheep);

    // Villager across idle -> walk -> lumberjack work -> attack
    const vilView = createEntityView(assets, villager);
    expect(vilView.dynamicShadow).toBe(true);
    for (const [pose, mutate] of [
      ['villager/idle', () => { villager.activity = 'idle'; villager.order = { kind: 'idle' }; }],
      ['villager/walk', () => { villager.activity = 'moving'; villager.order = { kind: 'move', target: { x: 50, y: 50 } }; }],
      ['villager-lumberjack/work', () => { villager.activity = 'gathering'; villager.order = { kind: 'gather', targetId: tree.id }; }],
      ['villager/attack', () => { villager.activity = 'attacking'; villager.order = { kind: 'attack', targetId: militia.id }; }],
    ] as const) {
      mutate();
      updateEntityView(vilView, assets, state, villager, 0.05);
      shadows.includeEntity(vilView);
      expect(vilView.animationState).toBe(pose);
      expect(vilView.shadow.mesh.visible).toBe(true);
      expect(vilView.shadow.textureImage).toBe(`${pose}-shadow.png`);
      expectDynamicShadowPiece(vilView.shadow);
      expectMainPassMesh(vilView.body.mesh);
      expect(vilView.color.mesh.layers.mask).toBe(MAIN_MASK);
      expect(vilView.outline.mesh.layers.mask).toBe(MAIN_MASK);
      expect(vilView.shadow.mesh.renderOrder).toBeGreaterThan(0);
      expect(vilView.shadow.mesh.renderOrder).toBeLessThan(GROUND_FOG_ORDER);
      expect(vilView.body.mesh.renderOrder).toBeGreaterThan(950);
    }

    // Scout, militia, archer, sheep
    for (const unit of [scout, militia, archer, sheep]) {
      const view = createEntityView(assets, unit);
      expect(view.dynamicShadow).toBe(true);
      unit.activity = 'moving';
      updateEntityView(view, assets, state, unit, 0.1);
      shadows.includeEntity(view);
      expect(view.shadow.mesh.visible).toBe(true);
      expectDynamicShadowPiece(view.shadow);
      expectMainPassMesh(view.body.mesh);
      expect(view.shadow.mesh.renderOrder).toBeGreaterThan(0);
      expect(view.shadow.mesh.renderOrder).toBeLessThan(GROUND_FOG_ORDER);
    }

    // Switching a previously dynamic view back to static include() must reset dynamicShadowUniform to 0.
    shadows.include(vilView);
    expectShadowPassMesh(vilView.shadow.mesh);
    expect(vilView.shadow.dynamicShadowUniform?.value).toBe(0);
    shadows.includeEntity(vilView);
    expectDynamicShadowPiece(vilView.shadow);

    // Unit death hides shadow immediately and clears texture handles so corpses never cast or revive a shadow.
    villager.dead = true;
    updateEntityView(vilView, assets, state, villager, 1);
    shadows.includeEntity(vilView);
    expect(vilView.shadow.mesh.visible).toBe(false);
    expect(vilView.shadow.pendingTexture).toBeUndefined();
    expect(vilView.shadow.textureImage).toBeUndefined();
  });

  it('routes dynamically created unit layerShadows onto main pass and retires them when leaving layered art', () => {
    const { shadows } = makePass();
    const assets = fakeAssets();
    const anim: AnimationInfo = { frames: 1, directions: 1, frameSeconds: 0.1, mirroringMode: 0 };
    addTextures(assets.textures, [
      'galley/idle.png', 'galley/idle-shadow.png',
      'galley/walk.png', 'galley/walk-shadow.png',
      'galley/sail1.png', 'galley/sail1-shadow.png',
      'galley/sail2.png', 'galley/sail2-shadow.png',
      'galley-plain/idle.png', 'galley-plain/idle-shadow.png',
    ]);
    // Start with 1-layer entity so createEntityView allocates 0 annex/layer pieces initially.
    assets.entities.galley = {
      category: 'unit',
      animations: { idle: anim, walk: anim, sail1: anim, sail2: anim },
      atlases: {
        idle: atlas('galley/idle.png'),
        'idle-shadow': atlas('galley/idle-shadow.png'),
        walk: atlas('galley/walk.png'),
        'walk-shadow': atlas('galley/walk-shadow.png'),
        sail1: atlas('galley/sail1.png'),
        'sail1-shadow': atlas('galley/sail1-shadow.png'),
        sail2: atlas('galley/sail2.png'),
        'sail2-shadow': atlas('galley/sail2-shadow.png'),
      },
    };
    const state = createGame(97);
    const ship = addStartingEntity(state, 'galley', 1, { x: 20, y: 20 }, state.rules.units.galley);
    const view = createEntityView(assets, ship);
    expect(view.layerShadows).toBeUndefined();

    updateEntityView(view, assets, state, ship, 0);
    shadows.includeEntity(view);
    expectDynamicShadowPiece(view.shadow);

    // Upgrade / switch to composite multi-layer animation dynamically.
    assets.entities.galley.animationLayers = {
      walk: [
        { animation: 'walk', x: 0, y: 0 },
        { animation: 'sail1', x: 2, y: -4 },
        { animation: 'sail2', x: -3, y: -8 },
      ],
    };
    ship.activity = 'moving';
    updateEntityView(view, assets, state, ship, 0.2);
    shadows.includeEntity(view);

    expect(view.layerShadows).toHaveLength(2);
    for (const piece of view.layerShadows!) {
      expect(piece.mesh.visible).toBe(true);
      expectDynamicShadowPiece(piece);
      expect(piece.mesh.renderOrder).toBeGreaterThan(0);
      expect(piece.mesh.renderOrder).toBeLessThan(GROUND_FOG_ORDER);
    }
    for (const piece of view.annexes) expectMainPassMesh(piece.mesh);

    // Switch back to an unlayered definition: extra layerShadows must retire cleanly.
    delete assets.entities.galley.animationLayers;
    ship.activity = 'idle';
    updateEntityView(view, assets, state, ship, 0.4);
    shadows.includeEntity(view);
    for (const piece of view.layerShadows!) {
      expect(piece.mesh.visible).toBe(false);
      expect(piece.pendingTexture).toBeUndefined();
      expect(piece.textureImage).toBeUndefined();
    }
  });

  it('routes remembered fog snapshots, delayed shadow loads, rally flags and scatter through the ground pass under fog', () => {
    const { scene, shadows } = makePass();
    const assets = fakeAssets();
    addTextures(assets.textures, [
      'tree-oak/idle.png',
      'rally-flag/idle.png', 'rally-flag/idle-shadow.png', 'rally-flag/idle-playercolor.png',
      'bush/idle.png', 'bush/idle-shadow.png',
    ]);
    const still: AnimationInfo = { frames: 1, directions: 1, frameSeconds: 0.1, mirroringMode: 0 };
    assets.entities['tree-oak'] = {
      category: 'resource',
      animations: { idle: { ...still, frameSeconds: 0 } },
      atlases: {
        idle: atlas('tree-oak/idle.png'),
        'idle-shadow': atlas('tree-oak/idle-shadow.png'), // texture intentionally cold at snapshot time
      },
    };
    assets.entities['rally-flag'] = {
      category: 'effect',
      animations: { idle: still },
      atlases: {
        idle: atlas('rally-flag/idle.png'),
        'idle-shadow': atlas('rally-flag/idle-shadow.png'),
        'idle-playercolor': atlas('rally-flag/idle-playercolor.png'),
      },
    };
    assets.entities.bush = {
      category: 'decoration',
      animations: {},
      atlases: { idle: atlas('bush/idle.png'), 'idle-shadow': atlas('bush/idle-shadow.png') },
    };
    assets.terrain = {
      ground: {
        terrainId: 0, name: 'Grass', texture: 'g_grs', image: 'ground.png',
        dimensions: [8, 8], blendPriority: 111, blendType: 0, minimapColor: [51, 149, 39],
        scatter: [{ unitId: 1358, density: 1000, maskedDensity: 0, centered: true, key: 'bush' }],
      },
    };

    const state = createGame(88);
    state.terrain.fill(0);
    const fog = createFog(state, 1);
    scene.add(fog.mesh);
    // Fog mesh sits on main layer 0 at GROUND_FOG_ORDER (900), above resolve (0) and below markers (950).
    expect(fog.mesh.layers.mask).toBe(MAIN_MASK);
    expect(fog.mesh.renderOrder).toBe(GROUND_FOG_ORDER);
    expect((scene.children[0] as THREE.Mesh).renderOrder).toBeLessThan(fog.mesh.renderOrder);

    // Remembered tree snapshot with cold shadow page (#88 + #395).
    const tree = state.entities.find(e => e.resourceKind === 'wood')!;
    const rememberedView = createEntityView(assets, tree);
    updateEntityView(rememberedView, assets, state, tree, 0);
    shadows.include(rememberedView);
    dimFogSnapshot(rememberedView);

    expect(rememberedView.shadow.mesh.visible).toBe(false);
    expect(rememberedView.shadow.pendingTexture).toBe('tree-oak/idle-shadow.png');
    expectShadowPassMesh(rememberedView.shadow.mesh);
    expect((rememberedView.body.mesh.material as THREE.MeshBasicMaterial).color.r).toBeCloseTo(0.5, 6);

    // Late shadow page arrival reveals the shadow straight onto GROUND_SHADOW_LAYER.
    addTextures(assets.textures, ['tree-oak/idle-shadow.png']);
    refreshEntityTextures(rememberedView, assets);
    expect(rememberedView.shadow.mesh.visible).toBe(true);
    expect(rememberedView.shadow.pendingTexture).toBeUndefined();
    expectShadowPassMesh(rememberedView.shadow.mesh);

    // Rally flag shadow joins GROUND_SHADOW_LAYER while waving flag stays on main layer > 4000.
    const flagView = createFlagView(assets, 1);
    updateFlagView(flagView, assets, 1, { x: 25, y: 25 }, 0);
    shadows.include(flagView);
    expect(flagView.shadow.mesh.visible).toBe(true);
    expectShadowPassMesh(flagView.shadow.mesh);
    expectMainPassMesh(flagView.body.mesh);
    expect(flagView.body.mesh.renderOrder).toBeGreaterThan(4000);

    // Scatter shadows join GROUND_SHADOW_LAYER, respect unexplored fog, and keep CustomBlending when revealed.
    state.entities = [];
    const scatter = createScatter(state, assets);
    shadows.includeScatter(scatter);
    const scatterShadows = scatter.children.filter(c => c.userData.shadow) as THREE.Mesh[];
    const scatterBodies = scatter.children.filter(c => !c.userData.shadow) as THREE.Mesh[];
    expect(scatterShadows.length).toBeGreaterThan(0);
    for (const mesh of scatterShadows) expectShadowPassMesh(mesh);
    for (const mesh of scatterBodies) expectMainPassMesh(mesh);

    visibilityFor(state, 1).explored.fill(0);
    visibilityFor(state, 1).visible.fill(0);
    fillScatter(scatter, assets, state, 1, false);
    expect(scatterShadows.every(m => !m.visible)).toBe(true);

    visibilityFor(state, 1).explored[0] = 1;
    fillScatter(scatter, assets, state, 1, false);
    const tile0Shadow = scatterShadows.find(m => m.userData.tile === 0)!;
    expect(tile0Shadow.visible).toBe(true);
    expectShadowPassMesh(tile0Shadow);
  });

  it('wires live views via static/dynamic split, remembered views, fallow farms, rally flags and scatter in src/main.ts while excluding placement ghosts', () => {
    const mainSource = readFileSync(join(import.meta.dirname, '../main.ts'), 'utf8');
    expect(mainSource).not.toMatch(/if\s*\(\s*isBuilding\([^)]*\)\s*\)\s*buildingShadows\?\.include/);
    expect(mainSource.match(/buildingShadows\?\.includeEntity\(entityView\)/g)).toHaveLength(1);
    expect(mainSource.match(/buildingShadows\?\.include\(entityView\)/g)).toHaveLength(2);
    expect(mainSource.match(/buildingShadows\?\.include\(flagView\)/g)).toHaveLength(1);
    expect(mainSource.match(/buildingShadows\?\.includeScatter\(scatter\)/g)).toHaveLength(2);
    expect(mainSource.match(/buildingShadows\?\.includeScatter\(staticResources\.group\)/g)).toHaveLength(2);
    expect(mainSource).not.toContain('buildingShadows?.include(ghostView');
    expect(mainSource).not.toContain('buildingShadows?.includeEntity(ghostView');
  });

  it('keeps static structural gate shadows on GROUND_SHADOW_LAYER while routing only animated flag shadow layers to layer 0 (P2-5, #466)', () => {
    const { shadows } = makePass();
    const assets = fakeAssets();
    const still: AnimationInfo = { frames: 1, directions: 1, frameSeconds: 0, mirroringMode: 0 };
    const flagAnim: AnimationInfo = { frames: 90, directions: 1, frameSeconds: 0.044444, mirroringMode: 0 };
    const makeSheet = (image: string, count = 1): Atlas => ({
      image, size: [count * 4, 4], framesInFile: count,
      frames: Array.from({ length: count }, (_, i) => ({ x: i * 4, y: 0, w: 4, h: 4, cx: 2, cy: 2 })),
    });
    const gateTextures = [
      'gate/idle.png', 'gate/idle-shadow.png',
      'gate/idle-l1.png', 'gate/idle-l1-shadow.png',
      'gate/idle-l2.png', 'gate/idle-l2-shadow.png',
      'gate/flag1.png', 'gate/flag1-shadow.png',
      'gate/flag2.png', 'gate/flag2-shadow.png',
      'gate/open.png', 'gate/open-shadow.png',
      'gate/open-l1.png', 'gate/open-l1-shadow.png',
      'gate/open-l2.png', 'gate/open-l2-shadow.png',
      'mill/idle.png', 'mill/idle-shadow.png',
    ];
    addTextures(assets.textures, gateTextures);
    assets.entities['stone-gate'] = {
      category: 'building',
      animations: {
        idle: still, 'idle-layer-1': still, 'idle-layer-2': still,
        'idle-layer-3': flagAnim, 'idle-layer-4': flagAnim,
        open: still, 'open-layer-1': still, 'open-layer-2': still,
        'open-layer-3': flagAnim, 'open-layer-4': flagAnim,
      },
      atlases: {
        idle: makeSheet('gate/idle.png'), 'idle-shadow': makeSheet('gate/idle-shadow.png'),
        'idle-layer-1': makeSheet('gate/idle-l1.png'), 'idle-layer-1-shadow': makeSheet('gate/idle-l1-shadow.png'),
        'idle-layer-2': makeSheet('gate/idle-l2.png'), 'idle-layer-2-shadow': makeSheet('gate/idle-l2-shadow.png'),
        'idle-layer-3': makeSheet('gate/flag1.png', 90), 'idle-layer-3-shadow': makeSheet('gate/flag1-shadow.png', 90),
        'idle-layer-4': makeSheet('gate/flag2.png', 90), 'idle-layer-4-shadow': makeSheet('gate/flag2-shadow.png', 90),
        open: makeSheet('gate/open.png'), 'open-shadow': makeSheet('gate/open-shadow.png'),
        'open-layer-1': makeSheet('gate/open-l1.png'), 'open-layer-1-shadow': makeSheet('gate/open-l1-shadow.png'),
        'open-layer-2': makeSheet('gate/open-l2.png'), 'open-layer-2-shadow': makeSheet('gate/open-l2-shadow.png'),
        'open-layer-3': makeSheet('gate/flag1.png', 90), 'open-layer-3-shadow': makeSheet('gate/flag1-shadow.png', 90),
        'open-layer-4': makeSheet('gate/flag2.png', 90), 'open-layer-4-shadow': makeSheet('gate/flag2-shadow.png', 90),
      },
      animationLayers: {
        idle: [
          { animation: 'idle', x: 72, y: -36 },
          { animation: 'idle-layer-1', x: 0, y: 0 },
          { animation: 'idle-layer-2', x: -72, y: 36 },
          { animation: 'idle-layer-3', x: 72, y: -166 },
          { animation: 'idle-layer-4', x: -72, y: -94 },
        ],
        open: [
          { animation: 'open', x: 72, y: -36 },
          { animation: 'open-layer-1', x: 0, y: 0 },
          { animation: 'open-layer-2', x: -72, y: 36 },
          { animation: 'open-layer-3', x: 72, y: -166 },
          { animation: 'open-layer-4', x: -72, y: -94 },
        ],
      },
    };
    assets.entities.mill = {
      category: 'building',
      animations: { idle: { frames: 90, directions: 1, frameSeconds: 0.066667, mirroringMode: 0 } },
      atlases: {
        idle: makeSheet('mill/idle.png', 90),
        'idle-shadow': makeSheet('mill/idle-shadow.png', 90),
      },
    };

    const state = createGame(466);
    const gate: Entity = {
      id: state.nextId++, kind: 'stone-gate', owner: 1, position: { x: 24, y: 24 },
      hp: 2750, maxHp: 2750, radius: 1.5, footprint: { x: 2, y: 0.5 },
      activity: 'idle', order: { kind: 'idle' },
    };
    const mill: Entity = {
      id: state.nextId++, kind: 'mill', owner: 1, position: { x: 30, y: 24 },
      hp: 1000, maxHp: 1000, radius: 1, activity: 'idle', order: { kind: 'idle' },
    };

    const gateView = createEntityView(assets, gate);
    expect(gateView.dynamicShadow).toBe(false);
    updateEntityView(gateView, assets, state, gate, 0);
    shadows.includeEntity(gateView);

    // Base shadow + static pillar/leaf layers stay on GROUND_SHADOW_LAYER (0.375 cap!).
    expectShadowPassMesh(gateView.shadow.mesh);
    expect(gateView.shadow.dynamicShadowUniform?.value).toBe(0);
    expectShadowPassMesh(gateView.layerShadows![0].mesh);
    expect(gateView.layerShadows![0].dynamicShadowUniform?.value).toBe(0);
    expectShadowPassMesh(gateView.layerShadows![1].mesh);
    expect(gateView.layerShadows![1].dynamicShadowUniform?.value).toBe(0);

    // Only the 90-frame animated decorative flags route dynamically onto layer 0!
    expectDynamicShadowPiece(gateView.layerShadows![2]);
    expectDynamicShadowPiece(gateView.layerShadows![3]);

    // Waving flags across subsequent frames MUST NOT dirty the cached static shadow pass.
    const settledShadowVersion = gateView.shadowVersion;
    updateEntityView(gateView, assets, state, gate, 0.1);
    updateEntityView(gateView, assets, state, gate, 0.25);
    expect(gateView.shadowVersion).toBe(settledShadowVersion);

    // Opening the gate swaps the static doorway shadow -> cleanly bumps shadowVersion once.
    gate.gateState = 'open';
    updateEntityView(gateView, assets, state, gate, 0.3);
    shadows.includeEntity(gateView);
    expect(gateView.shadowVersion).toBeGreaterThan(settledShadowVersion ?? 0);
    expectShadowPassMesh(gateView.layerShadows![0].mesh);
    expectDynamicShadowPiece(gateView.layerShadows![2]);

    // A mill whose base idle shadow itself is animated stays view-level dynamic.
    const millView = createEntityView(assets, mill);
    expect(millView.dynamicShadow).toBe(true);
    updateEntityView(millView, assets, state, mill, 0);
    shadows.includeEntity(millView);
    expectDynamicShadowPiece(millView.shadow);
  });
});
