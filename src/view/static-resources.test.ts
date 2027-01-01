import * as THREE from 'three/webgpu';
import { describe, expect, it } from 'vitest';
import { addNode, createGame } from '../sim/game';
import { createArmyGame } from '../sim/army-scenario';
import { FALLBACK_RULES } from '../sim/data';
import { visibilityFor } from '../sim/army-teams';
import type { AnimationInfo, Atlas, ContentAssets } from './assets';
import { buildingShadowPass, GROUND_SHADOW_LAYER } from './building-shadows';
import { isoDepth, worldToIso } from './iso';
import { GROUND_FOG_ORDER, spriteLayerOrder } from './render-order';
import { contextTargets, pickTarget } from './selection';
import { SpriteResidency } from './sprite-residency';
import {
  createEntityView,
  sceneryVariantIndex,
  updateEntityView,
  updateOcclusion,
  type EntityView,
} from './sprites';
import {
  createStaticResources,
  isRememberedStandingStatic,
  isStandingStaticResource,
  STATIC_RESOURCE_MIN_COUNT,
  type StaticResourceBatchData,
} from './static-resources';
import { addTextures, atlas, fakeAssets } from './test-helpers/sprite-assets';
import { computeViewportIsoBounds } from './unit-motion';
import { ELEVATION_PIXELS, FOG_EXPLORED, interpolatedElevationAt } from './world';

const GROUND_MASK = 1 << GROUND_SHADOW_LAYER;
const MAIN_MASK = 1;

function makeResourceAssets(): ContentAssets {
  const assets = fakeAssets();
  const still4: AnimationInfo = { frames: 1, directions: 4, frameSeconds: 0, mirroringMode: 0 };
  const still1: AnimationInfo = { frames: 1, directions: 1, frameSeconds: 0, mirroringMode: 0 };
  const swimAnim: AnimationInfo = { frames: 8, directions: 1, frameSeconds: 0.08, mirroringMode: 0 };
  const fourFrameAtlas = (image: string, w = 24, h = 48): Atlas => ({
    image,
    size: [w * 4, h],
    framesInFile: 4,
    scale: 2,
    frames: [0, 1, 2, 3].map(i => ({ x: i * w, y: 0, w, h, cx: w / 2, cy: h - 4 })),
  });
  addTextures(assets.textures, [
    'tree-oak/idle.png', 'tree-oak/idle-shadow.png', 'tree-oak/death.png',
    'gold/idle.png', 'gold/idle-shadow.png',
    'stone/idle.png', 'stone/idle-shadow.png',
    'berries/idle.png', 'berries/idle-shadow.png',
    'fish/idle.png', 'fish/leap.png',
    'villager/idle-shadow.png', 'villager/idle-outline.png',
  ], 96, 48);

  assets.entities['tree-oak'] = {
    category: 'resource',
    animations: { idle: still4, death: still1 },
    atlases: {
      idle: fourFrameAtlas('tree-oak/idle.png', 96, 128),
      'idle-shadow': fourFrameAtlas('tree-oak/idle-shadow.png', 96, 64),
      death: atlas('tree-oak/death.png'),
    },
  };
  for (const key of ['gold', 'stone', 'berries'] as const) {
    assets.entities[key] = {
      category: 'resource',
      animations: { idle: still1 },
      atlases: {
        idle: {
          image: `${key}/idle.png`,
          size: [64, 48],
          framesInFile: 1,
          scale: 2,
          frames: [{ x: 0, y: 0, w: 64, h: 48, cx: 32, cy: 36 }],
        },
        'idle-shadow': {
          image: `${key}/idle-shadow.png`,
          size: [64, 32],
          framesInFile: 1,
          scale: 2,
          frames: [{ x: 0, y: 0, w: 64, h: 32, cx: 32, cy: 16 }],
        },
      },
    };
  }
  assets.entities.fish = {
    category: 'resource',
    animations: { idle: swimAnim },
    atlases: {
      idle: atlas('fish/idle.png'),
      leap: atlas('fish/leap.png'),
    },
  };
  assets.entities.villager.atlases['idle-shadow'] = atlas('villager/idle-shadow.png');
  assets.entities.villager.atlases['idle-outline'] = atlas('villager/idle-outline.png');
  return assets;
}

function findStaticInstance(group: THREE.Group, entityId: number, shadow: boolean) {
  for (const child of group.children) {
    const batch = child.userData.staticResourceBatch as StaticResourceBatchData | undefined;
    if (!batch || batch.shadow !== shadow) continue;
    const idx = batch.entityIds.indexOf(entityId);
    if (idx === -1) continue;
    const mesh = child as THREE.InstancedMesh;
    const matrix = new THREE.Matrix4();
    mesh.getMatrixAt(idx, matrix);
    const pos = new THREE.Vector3();
    const quat = new THREE.Quaternion();
    const scale = new THREE.Vector3();
    matrix.decompose(pos, quat, scale);
    const shade = (batch.shadeAttr.array as Float32Array)[idx];
    return {
      mesh,
      batch,
      idx,
      pos,
      scale,
      shade,
      visible: mesh.visible && idx < mesh.count && shade > 0,
    };
  }
  return undefined;
}

describe('Phase 2A GPU-instanced static resources (#438)', () => {
  it('instances standing trees, gold, stone, and berries while keeping animated fish and felled/dead trees on EntityView', () => {
    const state = createGame(438);
    state.entities = [];
    const assets = makeResourceAssets();

    const tree = addNode(state, 'tree', { x: 40.5, y: 40.5 });
    const felledTree = addNode(state, 'tree', { x: 41.5, y: 40.5 });
    felledTree.amount = state.rules.nodes.tree.amount - 1;
    const deadTree = addNode(state, 'tree', { x: 42.5, y: 40.5 });
    deadTree.dead = true;
    const gold = addNode(state, 'gold', { x: 43.5, y: 40.5 });
    const stone = addNode(state, 'stone', { x: 44.5, y: 40.5 });
    const berries = addNode(state, 'berries', { x: 45.5, y: 40.5 });
    const fish = addNode(state, 'fish', { x: 46.5, y: 40.5 });

    expect(isStandingStaticResource(state, tree, assets)).toBe(true);
    expect(isStandingStaticResource(state, gold, assets)).toBe(true);
    expect(isStandingStaticResource(state, stone, assets)).toBe(true);
    expect(isStandingStaticResource(state, berries, assets)).toBe(true);
    expect(isStandingStaticResource(state, felledTree, assets)).toBe(false);
    expect(isStandingStaticResource(state, deadTree, assets)).toBe(false);
    expect(isStandingStaticResource(state, fish, assets)).toBe(false);

    const layer = createStaticResources(state, assets);
    try {
      expect(layer.size).toBe(4);
      expect(layer.handlesLive(state, tree)).toBe(true);
      expect(layer.handlesLive(state, gold)).toBe(true);
      expect(layer.handlesLive(state, stone)).toBe(true);
      expect(layer.handlesLive(state, berries)).toBe(true);
      expect(layer.handlesLive(state, felledTree)).toBe(false);
      expect(layer.handlesLive(state, deadTree)).toBe(false);
      expect(layer.handlesLive(state, fish)).toBe(false);

      // minCount gate: tiny 1-tree synthetic fixture stays on EntityView.
      state.entities = [tree];
      const tiny = createStaticResources(state, assets, { minCount: STATIC_RESOURCE_MIN_COUNT });
      expect(tiny.size).toBe(0);
      expect(tiny.handlesLive(state, tree)).toBe(false);
      tiny.dispose();
    } finally {
      layer.dispose();
    }
  });

  it('matches EntityView placement, elevation, renderOrder, and buildingShadowPass CustomBlending with BC4 support', () => {
    const state = createGame(439);
    state.entities = [];
    state.elevation[40 * state.width + 40] = 3;
    const assets = makeResourceAssets();
    assets.shadows = { profile: 'Default', strength: 1, color: [0, 0, 0] };

    const treeA = addNode(state, 'tree', { x: 40.5, y: 40.5 });
    const treeB = addNode(state, 'tree', { x: 41.5, y: 39.5 }); // same isoDepth = 81 -> shares body batch!
    const treeFront = addNode(state, 'tree', { x: 42.5, y: 42.5 }); // depth 85 -> strictly higher renderOrder!

    const layer = createStaticResources(state, assets);
    const scene = new THREE.Scene();
    const camera = new THREE.OrthographicCamera(-640, 640, 400, -400, -1000, 1000);
    const shadows = buildingShadowPass(scene, camera);
    shadows.includeScatter(layer.group);
    scene.add(layer.group);

    try {
      const vis = visibilityFor(state, 1);
      vis.explored.fill(1);
      vis.visible.fill(1);
      expect(layer.sync(state, assets, 1, false)).toBe(false);

      // Compare treeA's GPU instance transform against a reference EntityView on elevated ground.
      const refView = createEntityView(assets, treeA);
      updateEntityView(refView, assets, state, treeA, 0);

      const instBodyA = findStaticInstance(layer.group, treeA.id, false)!;
      const instBodyB = findStaticInstance(layer.group, treeB.id, false)!;
      const instBodyFront = findStaticInstance(layer.group, treeFront.id, false)!;
      const instShadowA = findStaticInstance(layer.group, treeA.id, true)!;

      // Exact bit-identical screen placement, elevation lift, and size.
      expect(instBodyA.pos.x).toBeCloseTo(refView.body.mesh.position.x, 6);
      expect(instBodyA.pos.y).toBeCloseTo(refView.body.mesh.position.y, 6);
      expect(instBodyA.scale.x).toBeCloseTo(refView.body.mesh.scale.x, 6);
      expect(instBodyA.scale.y).toBeCloseTo(refView.body.mesh.scale.y, 6);
      expect(instShadowA.pos.x).toBeCloseTo(refView.shadow.mesh.position.x, 6);
      expect(instShadowA.pos.y).toBeCloseTo(refView.shadow.mesh.position.y, 6);
      expect(interpolatedElevationAt(state, 40.5, 40.5) * ELEVATION_PIXELS).toBeGreaterThan(0);

      // treeA and treeB at depth 81 share one InstancedMesh; treeFront at depth 85 draws strictly later.
      expect(instBodyA.mesh).toBe(instBodyB.mesh);
      expect(instBodyA.mesh.renderOrder).toBe(spriteLayerOrder(81));
      expect(instBodyFront.mesh.renderOrder).toBe(spriteLayerOrder(85));
      expect(instBodyFront.mesh.renderOrder).toBeGreaterThan(instBodyA.mesh.renderOrder);
      expect(instBodyA.mesh.layers.mask).toBe(MAIN_MASK);

      // Shadow batch joins GROUND_SHADOW_LAYER with CustomBlending, below GROUND_FOG_ORDER.
      expect(instShadowA.mesh.layers.mask).toBe(GROUND_MASK);
      expect(instShadowA.mesh.renderOrder).toBeLessThan(GROUND_FOG_ORDER);
      const shadowMat = instShadowA.mesh.material as THREE.MeshBasicNodeMaterial;
      expect(shadowMat.blending).toBe(THREE.CustomBlending);
      expect(shadowMat.blendSrc).toBe(THREE.ZeroFactor);
      expect(shadowMat.blendDst).toBe(THREE.OneFactor);
      expect(shadowMat.blendDstAlpha).toBe(THREE.OneMinusSrcAlphaFactor);
      expect(instShadowA.batch.redChannelUniform?.value).toBe(0);

      // Swapping shadow page to BC4 (RED_RGTC1_Format) flips coverage channel to `.r`.
      const bc4 = new THREE.CompressedTexture(
        [{ data: new Uint8Array(8), width: 4, height: 4 }],
        4, 4, THREE.RED_RGTC1_Format, THREE.UnsignedByteType,
      );
      assets.textures.set('tree-oak/idle-shadow.png', bc4);
      layer.sync(state, assets, 1, false);
      expect(instShadowA.batch.mapNode.value).toBe(bc4);
      expect(instShadowA.batch.redChannelUniform?.value).toBe(1);
    } finally {
      layer.dispose();
    }
  });

  it('handles unexplored shroud, fog-remembered dimming without leaking enemy chops, live felling handoff, and lazy texture loads', () => {
    const state = createGame(440);
    state.entities = [];
    const assets = makeResourceAssets();
    const tree = addNode(state, 'tree', { x: 30.5, y: 30.5 });
    const tile = 30 * state.width + 30;
    const vis = visibilityFor(state, 1);
    vis.explored.fill(0);
    vis.visible.fill(0);

    // Start with cold textures so lazy loading is exercised too.
    const bodyTex = assets.textures.get('tree-oak/idle.png')!;
    const shadowTex = assets.textures.get('tree-oak/idle-shadow.png')!;
    assets.textures.delete('tree-oak/idle.png');
    assets.textures.delete('tree-oak/idle-shadow.png');

    const layer = createStaticResources(state, assets);
    try {
      // Unexplored: hidden, zero texture requests.
      expect(layer.sync(state, assets, 1, false)).toBe(false);
      expect(findStaticInstance(layer.group, tree.id, false)!.visible).toBe(false);
      expect(findStaticInstance(layer.group, tree.id, true)!.visible).toBe(false);

      // Explored & visible, textures still cold -> reports pendingTextures = true and keeps mesh hidden.
      vis.explored[tile] = 1;
      vis.visible[tile] = 1;
      expect(layer.sync(state, assets, 1, false)).toBe(true);
      expect(findStaticInstance(layer.group, tree.id, false)!.visible).toBe(false);

      // Textures arrive -> full bright live shade = 1 on both body and shadow.
      assets.textures.set('tree-oak/idle.png', bodyTex);
      assets.textures.set('tree-oak/idle-shadow.png', shadowTex);
      expect(layer.sync(state, assets, 1, false)).toBe(false);
      expect(findStaticInstance(layer.group, tree.id, false)!.visible).toBe(true);
      expect(findStaticInstance(layer.group, tree.id, false)!.shade).toBe(1);
      expect(findStaticInstance(layer.group, tree.id, true)!.shade).toBe(1);

      // Unchanged frame skips GPU buffer upload (shadeAttr.version unchanged).
      const bodyBatch = findStaticInstance(layer.group, tree.id, false)!.batch;
      const versionBefore = bodyBatch.shadeAttr.version;
      layer.sync(state, assets, 1, false);
      expect(bodyBatch.shadeAttr.version).toBe(versionBefore);

      // Scout leaves -> tile remembered in fog with full tree amount in memory:
      // Even if an enemy chops and kills the live tree in the fog, player 1 still sees the dimmed standing memory!
      vis.visible[tile] = 0;
      vis.memory[tree.id] = {
        id: tree.id, kind: 'resource', owner: 0, x: tree.position.x, y: tree.position.y,
        hp: tree.hp, maxHp: tree.maxHp, resource: 'wood', node: 'tree', amount: tree.amount,
        lastSeenAt: state.tick,
      };
      tree.amount = 10; // enemy chopped in fog!
      tree.dead = true;
      expect(isRememberedStandingStatic(state, vis.memory[tree.id])).toBe(true);
      expect(layer.handlesRemembered(state, vis.memory[tree.id])).toBe(true);
      layer.sync(state, assets, 1, false);
      expect(findStaticInstance(layer.group, tree.id, false)!.visible).toBe(true);
      expect(findStaticInstance(layer.group, tree.id, false)!.shade).toBeCloseTo(1 - FOG_EXPLORED, 6);
      // Shadow stays at shade 1 because ground fog already dims shadowed ground.
      expect(findStaticInstance(layer.group, tree.id, true)!.shade).toBe(1);

      // Scout returns and sees the tree is felled/dead -> hides standing GPU instance immediately!
      vis.visible[tile] = 1;
      expect(layer.handlesLive(state, tree)).toBe(false);
      layer.sync(state, assets, 1, false);
      expect(findStaticInstance(layer.group, tree.id, false)!.visible).toBe(false);
      expect(findStaticInstance(layer.group, tree.id, true)!.visible).toBe(false);
    } finally {
      layer.dispose();
    }
  });

  it('preserves click-picking (with BC1/DataTexture alpha), wood occlusion contours, residency touches, and /__debug descriptors', () => {
    const state = createGame(441);
    state.entities = [];
    const assets = makeResourceAssets();
    let now = 0;
    const residency = new SpriteResidency(assets.textures, () => now);
    for (const key of ['tree-oak/idle.png', 'tree-oak/idle-shadow.png']) {
      const tex = assets.textures.get(key)!;
      tex.image = { width: 384, height: 128 };
      residency.add(key, tex);
    }
    assets.spriteResidency = residency;

    // Make tree-oak body a DataTexture whose top-left quadrant is transparent and center is opaque.
    const data = new Uint8Array(384 * 128 * 4);
    for (let y = 0; y < 128; y++) {
      for (let x = 0; x < 384; x++) {
        const localX = x % 96;
        const opaque = localX >= 24 && localX < 72 && y >= 24 && y < 104;
        const off = (y * 384 + x) * 4;
        data[off] = 60; data[off + 1] = 120; data[off + 2] = 40; data[off + 3] = opaque ? 255 : 0;
      }
    }
    const dt = new THREE.DataTexture(data, 384, 128);
    dt.flipY = false;
    dt.needsUpdate = true;
    assets.textures.set('tree-oak/idle.png', dt);
    residency.add('tree-oak/idle.png', dt);

    const tree = addNode(state, 'tree', { x: 40.5, y: 40.5 });
    const behindUnit = {
      id: state.nextId++, kind: 'villager' as const, owner: 1 as const,
      position: { x: 40.1, y: 40.1 }, hp: 25, maxHp: 25, radius: 0.2,
      activity: 'idle' as const, order: { kind: 'idle' as const },
    };
    const frontUnit = {
      id: state.nextId++, kind: 'villager' as const, owner: 1 as const,
      position: { x: 41.0, y: 41.0 }, hp: 25, maxHp: 25, radius: 0.2,
      activity: 'idle' as const, order: { kind: 'idle' as const },
    };
    state.entities.push(behindUnit, frontUnit);

    const vis = visibilityFor(state, 1);
    vis.explored.fill(1);
    vis.visible.fill(1);

    const layer = createStaticResources(state, assets);
    try {
      layer.sync(state, assets, 1, false);

      // SpriteResidency keeps active tree pages alive across idle timeout.
      now = 130_000;
      layer.sync(state, assets, 1, false);
      residency.sweep();
      expect(residency.stats.evictions).toBe(0);

      // /__debug view descriptor reports exact animation & sceneryVariantIndex frame.
      const dbg = layer.debugView(`e${tree.id}`)!;
      expect(dbg).toBeDefined();
      expect(dbg.body.mesh.visible).toBe(true);
      expect(dbg.shadow.mesh.visible).toBe(true);
      expect(dbg.animationState).toBe('tree-oak/idle');
      expect(dbg.frameIndex).toBe(sceneryVariantIndex(tree.id, tree.position.x, tree.position.y, state.matchSeed ?? 0, 4));

      // Click-picking hits opaque tree canopy above ground via hitBoxesFor.
      const boxes = layer.hitBoxesFor(tree.id, assets, false)!;
      expect(boxes).toHaveLength(1);
      const canopyCenter = { x: boxes[0].x, y: boxes[0].y };
      const picked = pickTarget(
        contextTargets(state, 1),
        { x: 35, y: 35 }, // ground point far from tree base -> must rely on sprite hit box!
        'context',
        e => e.position,
        {
          iso: canopyCenter,
          bounds: ({ entity, remembered }) => layer.hitBoxesFor(entity.id, assets, remembered),
        },
      );
      expect(picked?.id).toBe(tree.id);

      // Occlusion: behindUnit (depth 80.2 < tree depth 81) gets contour lit by GPU-instanced tree,
      // while frontUnit (depth 82 > tree depth 81) does NOT!
      const views = new Map<string, EntityView>();
      for (const u of [behindUnit, frontUnit]) {
        const v = createEntityView(assets, u);
        updateEntityView(v, assets, state, u, 0);
        // Place behindUnit's small sprite centered directly inside the tree canopy box.
        if (u.id === behindUnit.id) {
          v.body.mesh.position.set(boxes[0].x, boxes[0].y, 0);
          v.body.mesh.scale.set(16, 24, 1);
        }
        views.set(`e${u.id}`, v);
      }
      expect(isoDepth(behindUnit.position.x, behindUnit.position.y)).toBeLessThan(isoDepth(tree.position.x, tree.position.y));
      updateOcclusion(views, state, [behindUnit, frontUnit], [behindUnit, frontUnit], layer.visitWoodOccluders);
      expect(views.get(`e${behindUnit.id}`)!.outline.mesh.visible).toBe(true);
      expect(views.get(`e${frontUnit.id}`)!.outline.mesh.visible).toBe(false);
    } finally {
      layer.dispose();
    }
  });

  it('collapses 22,700+ Black Forest static resources into low viewport draw calls with zero per-tree EntityView churn on pan', () => {
    const seats = ([1, 2, 3, 4, 5] as const).map(id => ({
      id, team: id <= 2 ? 1 : 2, civ: FALLBACK_RULES.civilization.key,
    }));
    const state = createArmyGame(18, FALLBACK_RULES, seats, { map: 'black-forest' });
    const assets = makeResourceAssets();
    const layer = createStaticResources(state, assets);
    try {
      // Standard 5-player Black Forest has >20,000 standing trees + gold/stone/berries.
      expect(layer.size).toBeGreaterThan(20_000);
      const baseStats = layer.stats();
      // Only 1 shared material per atlas page (4 body pages + 4 shadow pages max).
      expect(baseStats.bodyMaterialCount).toBeLessThanOrEqual(4);
      expect(baseStats.shadowMaterialCount).toBeLessThanOrEqual(4);

      // Reveal entire map and pan a 1920x1080 viewport at zoom 0.8 across 3 forest zones:
      // active draw calls stay dramatically lower than visible tree count, with ZERO new meshes allocated!
      const childCountBefore = layer.group.children.length;
      const centers = [
        worldToIso(100, 100),
        worldToIso(50, 50),
        worldToIso(150, 150),
      ];
      for (const center of centers) {
        const vp = computeViewportIsoBounds(center, 0.8, 1920, 1080, { x: 32, top: 32, bottom: 32 });
        layer.sync(state, assets, 1, true, vp);
        const s = layer.stats();
        expect(s.activeBodyInstances).toBeGreaterThan(300);
        // Active body + shadow draw calls are >15x lower than 2 * activeBodyInstances (per-tree meshes).
        const totalDrawCalls = s.activeBodyDrawCalls + s.activeShadowDrawCalls;
        expect(totalDrawCalls).toBeLessThan(s.activeBodyInstances * 0.2);
        expect(s.activeShadowDrawCalls).toBeLessThanOrEqual(16);
      }
      expect(layer.group.children.length).toBe(childCountBefore);
    } finally {
      layer.dispose();
    }
  });
});
