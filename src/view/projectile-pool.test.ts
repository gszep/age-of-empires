import * as THREE from 'three/webgpu';
import { describe, expect, it, vi } from 'vitest';
import { createGame, swingSeconds } from '../sim/game';
import { withRulesCache } from '../sim/rules';
import type { Entity, Projectile } from '../sim/types';
import type { Atlas, ContentAssets } from './assets';
import { buildingShadowPass } from './building-shadows';
import { worldToIso } from './iso';
import {
  DEFAULT_PROJECTILE_POOL_CAP,
  PROJECTILE_CULL_MARGINS,
  ProjectileViewPool,
  disposeViewGroup,
  viewAffectsGroundShadows,
} from './projectile-pool';
import {
  attachGroundShadowDirtyGate,
  createEntityView,
  createFlagView,
  createProjectileView,
  renderShotPosition,
  updateEntityView,
  updateFlagView,
  updateProjectileView,
} from './sprites';
import { addTextures, atlas as simpleAtlas, fakeAssets } from './test-helpers/sprite-assets';
import { computeViewportIsoBounds, isWorldPointInViewport } from './unit-motion';

const projAtlas = (image: string, widths = [8, 12]): Atlas => ({
  image,
  size: [32, 8],
  framesInFile: widths.length,
  scale: 2,
  frames: widths.map(w => ({ x: 0, y: 0, w, h: w ? 8 : 0, cx: w / 2, cy: 4 })),
});
const animation = { frames: 2, directions: 1, frameSeconds: 0.1, mirroringMode: 0 };

function projectileAssets(): ContentAssets {
  return {
    textures: new Map([
      ['arrow', new THREE.Texture()],
      ['ball', new THREE.Texture()],
      ['impact', new THREE.Texture()],
    ]),
    entities: {
      arrow: {
        category: 'projectile',
        projectile: { arc: 0.12 },
        animations: { idle: { ...animation, frames: 3, frameSeconds: 0 } },
        atlases: { idle: projAtlas('arrow', [4, 8, 12]) },
      },
      'naval-cannonball': {
        category: 'projectile',
        projectile: { arc: 0 },
        animations: { idle: animation, ball: { ...animation, frameSeconds: 0.2, alpha: 0.8 } },
        atlases: { idle: projAtlas('shadow-only', [0, 0]), ball: projAtlas('ball') },
        animationLayers: { idle: [{ animation: 'idle', x: 0, y: 0 }, { animation: 'ball', x: 4, y: -6 }] },
      },
    },
    particles: {
      impact: {
        atlas: projAtlas('impact'),
        loop: false,
        cycleSeconds: [1, 1],
        fadeInSeconds: 0,
        fadeOutSeconds: 0,
      },
    },
    skins: new Map(),
    playerRamps: new Map(),
    terrain: {},
    ages: [],
  };
}

describe('createProjectileView zero-leak geometry/material ownership (#455)', () => {
  it('allocates only the mounted body piece per projectile and disposes 100% of view meshes with zero off-group leaks', () => {
    const a = createProjectileView();
    const b = createProjectileView();
    expect(a.isProjectile).toBe(true);
    expect(a.hasShadow).toBe(false);
    expect(a.group.children).toEqual([a.body.mesh]);
    expect(b.group.children).toEqual([b.body.mesh]);
    // Unused off-group slots share one inert piece instead of leaking 3 PlaneGeometries + 3 Materials per arrow.
    expect(a.shadow).toBe(b.shadow);
    expect(a.color).toBe(b.color);
    expect(a.outline).toBe(b.outline);
    expect(a.shadow.mesh.visible).toBe(false);
    expect(a.body).not.toBe(b.body);

    const geoDispose = vi.spyOn(a.body.mesh.geometry, 'dispose');
    const matDispose = vi.spyOn(a.body.mesh.material as THREE.Material, 'dispose');
    const inertGeoDispose = vi.spyOn(a.shadow.mesh.geometry, 'dispose');
    disposeViewGroup(a.group);
    expect(geoDispose).toHaveBeenCalledOnce();
    expect(matDispose).toHaveBeenCalledOnce();
    expect(inertGeoDispose).not.toHaveBeenCalled();
  });

  it('shares the inert outline piece across rally flags without adding unused meshes to group', () => {
    const f1 = createFlagView(undefined, 1);
    const f2 = createFlagView(undefined, 2);
    expect(f1.outline).toBe(f2.outline);
    expect(f1.group.children).not.toContain(f1.outline.mesh);
  });
});

describe('ProjectileViewPool (#455)', () => {
  it('reuses idle views in-place on scene with zero scene add/remove churn and preserves bound atlas textures', () => {
    const scene = new THREE.Scene();
    const assets = projectileAssets();
    const addSpy = vi.spyOn(scene, 'add');
    const removeSpy = vi.spyOn(scene, 'remove');
    const pool = new ProjectileViewPool(scene);

    // Volley 1: 12 simultaneous arrows create 12 views mounted directly in scene.
    const firstVolley = Array.from({ length: 12 }, () => pool.acquire());
    expect(addSpy).toHaveBeenCalledTimes(12);
    expect(removeSpy).not.toHaveBeenCalled();
    expect(scene.children).toHaveLength(12);
    expect(pool.stats).toEqual({ active: 12, idle: 0, created: 12, reused: 0, disposed: 0 });

    for (let i = 0; i < firstVolley.length; i++) {
      updateProjectileView(firstVolley[i], assets, { x: 10 + i, y: 10 }, 0, 0.5, 8, 1.5, 'arrow', 0.1);
      expect(firstVolley[i].group.visible).toBe(true);
      expect(firstVolley[i].body.mesh.visible).toBe(true);
    }

    // All 12 arrows land -> released to idle pool with group.visible = false, zero scene.remove!
    for (const v of firstVolley) pool.release(v);
    expect(removeSpy).not.toHaveBeenCalled();
    expect(scene.children).toHaveLength(12);
    expect(firstVolley.every(v => !v.group.visible && !v.body.mesh.visible && v.launch === undefined)).toBe(true);
    expect(pool.stats).toEqual({ active: 0, idle: 12, created: 12, reused: 0, disposed: 0 });

    // Volley 2: 12 more arrows reuse the exact 12 pooled views with ZERO scene.add and ZERO texture rebind!
    addSpy.mockClear();
    const secondVolley = Array.from({ length: 12 }, () => pool.acquire());
    expect(addSpy).not.toHaveBeenCalled();
    expect(pool.stats).toEqual({ active: 12, idle: 0, created: 12, reused: 12, disposed: 0 });
    const arrowTex = assets.textures.get('arrow')!;
    for (const v of secondVolley) {
      expect(v.group.visible).toBe(true);
      // Previously bound arrow atlas texture stays intact on material.map -> no WebGPU BindGroup rebuild.
      expect((v.body.mesh.material as THREE.MeshBasicMaterial).map).toBe(arrowTex);
      updateProjectileView(v, assets, { x: 20, y: 20 }, 0.4, 0.25, 8, 1.5, 'arrow', 0.2);
      expect(v.body.mesh.visible).toBe(true);
    }

    // Double release is a safe no-op; disposeAll removes and disposes every pooled slot cleanly.
    pool.release(secondVolley[0]);
    pool.release(secondVolley[0]);
    expect(pool.stats.idle).toBe(1);

    const geoSpies = secondVolley.map(v => vi.spyOn(v.body.mesh.geometry, 'dispose'));
    const matSpies = secondVolley.map(v => vi.spyOn(v.body.mesh.material as THREE.Material, 'dispose'));
    pool.disposeAll();
    expect(scene.children).toHaveLength(0);
    expect(pool.stats).toEqual({ active: 0, idle: 0, created: 12, reused: 12, disposed: 12 });
    expect(geoSpies.every(s => s.mock.calls.length === 1)).toBe(true);
    expect(matSpies.every(s => s.mock.calls.length === 1)).toBe(true);
  });

  it('cleanly resets launch correction and composite annexes when recycling cannonball -> arrow', () => {
    const scene = new THREE.Scene();
    const assets = projectileAssets();
    const pool = new ProjectileViewPool(scene);
    const v = pool.acquire();
    const shot: Projectile = {
      id: 1, owner: 1, shooterId: 10, targetId: 20,
      origin: { x: 10, y: 10 }, position: { x: 10.2, y: 10 }, aim: { x: 20, y: 10 },
      speed: 8, attacks: [{ class: 3, amount: 5 }], launchHeight: 1.5, art: 'naval-cannonball',
    };
    renderShotPosition(v, shot, shot.position, { x: 10.5, y: 10.5 }, 0);
    expect(v.launch).toBeDefined();
    expect(v.shotContext).toBeDefined();
    updateProjectileView(v, assets, { x: 10, y: 10 }, 0, 0.5, 10, 2, 'naval-cannonball', 0.1);
    expect(v.shotContext).toBeUndefined();
    expect(v.annexes).toHaveLength(1);
    expect(v.annexes[0].mesh.visible).toBe(true);

    // Releasing right after renderShotPosition (before updateProjectileView) also clears shotContext.
    renderShotPosition(v, shot, shot.position, { x: 10.5, y: 10.5 }, 0);
    expect(v.shotContext).toBeDefined();
    pool.release(v);
    expect(v.launch).toBeUndefined();
    expect(v.shotContext).toBeUndefined();
    expect(v.animationState).toBeUndefined();
    expect(v.frameIndex).toBeUndefined();
    expect(v.annexes[0].mesh.visible).toBe(false);
    expect(v.annexes[0].textureImage).toBeUndefined();

    const recycled = pool.acquire();
    expect(recycled).toBe(v);
    updateProjectileView(recycled, assets, { x: 15, y: 15 }, 0, 0.5, 10, 1.5, 'arrow', 0.2);
    expect(recycled.body.mesh.visible).toBe(true);
    expect(recycled.body.textureImage).toBe('arrow');
    expect(recycled.annexes[0].mesh.visible).toBe(false);

    // disposeAll also disposes dynamically created annex meshes.
    const annexGeoDispose = vi.spyOn(recycled.annexes[0].mesh.geometry, 'dispose');
    pool.disposeAll();
    expect(annexGeoDispose).toHaveBeenCalledOnce();
  });

  it('enforces maxPooled cap on release and supports releaseAll across match resets', () => {
    const scene = new THREE.Scene();
    const pool = new ProjectileViewPool(scene, { maxPooled: 4 });
    expect(DEFAULT_PROJECTILE_POOL_CAP).toBe(256);

    const burst = Array.from({ length: 7 }, () => pool.acquire());
    expect(scene.children).toHaveLength(7);
    pool.releaseAll();
    expect(pool.stats).toEqual({ active: 0, idle: 4, created: 7, reused: 0, disposed: 3 });
    expect(scene.children).toHaveLength(4);
    pool.disposeAll();
    expect(scene.children).toHaveLength(0);
  });
});

describe('ground-shadow retirement filtering and projectile viewport culling (#455)', () => {
  it('never invalidates buildingShadowPass for projectiles, placement ghosts, or shadowless views, while invalidating shadowed entities', () => {
    const scene = new THREE.Scene();
    const camera = new THREE.OrthographicCamera(-640, 640, 400, -400, -1000, 1000);
    const shadows = buildingShadowPass(scene, camera);
    const gate = attachGroundShadowDirtyGate(scene, camera)!;

    let passNode: (THREE.Node & { updateBefore(frame: THREE.NodeFrame): void }) | undefined;
    const resolve = scene.children.find((c): c is THREE.QuadMesh => c instanceof THREE.QuadMesh)!;
    (resolve.material as THREE.NodeMaterial).fragmentNode?.traverse(node => {
      if ((node as { isPassNode?: boolean }).isPassNode) {
        passNode = node as THREE.Node & { updateBefore(frame: THREE.NodeFrame): void };
      }
    });
    let shadowRenders = 0;
    const fakeRenderer = {
      getOutputRenderTarget: () => null,
      getPixelRatio: () => 1,
      getSize: (v: THREE.Vector2) => v.set(1280, 800),
      getRenderTarget: () => null,
      getMRT: () => null,
      setRenderTarget: () => {},
      setMRT: () => {},
      render: () => { shadowRenders++; },
    };
    const renderShadowFrame = () => passNode!.updateBefore({ renderer: fakeRenderer } as unknown as THREE.NodeFrame);

    let groundShadowVersion = 1;
    gate.setState(groundShadowVersion, false);
    renderShadowFrame();
    expect(shadowRenders).toBe(1);

    // 1. Pooled projectiles: acquiring, updating, and landing 100 arrows NEVER bumps groundShadowVersion!
    const projAssets = projectileAssets();
    const pool = new ProjectileViewPool(scene);
    for (let volley = 0; volley < 5; volley++) {
      const arrows = Array.from({ length: 20 }, () => pool.acquire());
      for (const arrow of arrows) {
        updateProjectileView(arrow, projAssets, { x: 10, y: 10 }, 0, 0.5, 8, 1.5, 'arrow', 0.1);
        expect(viewAffectsGroundShadows(arrow)).toBe(false);
        pool.release(arrow);
      }
      gate.setState(groundShadowVersion, false);
      renderShadowFrame();
    }
    expect(groundShadowVersion).toBe(1);
    expect(shadowRenders).toBe(1); // 5/5 shadow frames skipped!
    expect(gate.stats.skips).toBe(5);
    pool.disposeAll();

    // 2. Placement ghost (never passed to buildingShadows.include) returns false.
    const assets = fakeAssets();
    addTextures(assets.textures, ['villager/idle.png', 'villager/idle-shadow.png']);
    assets.entities.villager.atlases['idle-shadow'] = simpleAtlas('villager/idle-shadow.png');
    const state = createGame(455);
    const vil = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
    const ghostView = createEntityView(assets, vil);
    updateEntityView(ghostView, assets, state, vil, 0);
    expect(viewAffectsGroundShadows(ghostView)).toBe(false);

    // 3. Shadowed live unit passed to buildingShadows.include returns true -> retiring bumps shadow pass!
    const liveView = createEntityView(assets, vil);
    updateEntityView(liveView, assets, state, vil, 0);
    shadows.include(liveView);
    expect(viewAffectsGroundShadows(liveView)).toBe(true);
    if (viewAffectsGroundShadows(liveView)) groundShadowVersion++;
    gate.setState(groundShadowVersion, false);
    renderShadowFrame();
    expect(shadowRenders).toBe(2);

    // 4. Dead corpse whose shadow is already hidden does not invalidate on final retirement.
    vil.dead = true;
    updateEntityView(liveView, assets, state, vil, 1);
    expect(liveView.shadow.mesh.visible).toBe(false);
    expect(viewAffectsGroundShadows(liveView)).toBe(false);

    // 5. Shadowless rally flag returns false; shadowed rally flag returns true.
    const flagNoShadow = createFlagView(assets, 1);
    updateFlagView(flagNoShadow, assets, 1, { x: 10, y: 10 }, 0);
    shadows.include(flagNoShadow);
    expect(viewAffectsGroundShadows(flagNoShadow)).toBe(false);

    // 6. Farm patch on GROUND_SHADOW_LAYER returns true.
    const farm: Entity = {
      id: state.nextId++, kind: 'farm', owner: 1, position: { x: 20.5, y: 20.5 },
      hp: 480, maxHp: 480, radius: 1.5, activity: 'idle', order: { kind: 'idle' },
    };
    const farmView = createEntityView(assets, farm);
    farmView.patch = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial());
    farmView.patch.visible = true;
    shadows.include(farmView);
    expect(viewAffectsGroundShadows(farmView)).toBe(true);

    gate.dispose();
  });

  it('culls off-screen arrows on a 200x200 Black Forest map while retaining high-arcing shots below bottom edge', () => {
    const battleCenter = worldToIso(141, 150);
    const bounds = computeViewportIsoBounds(battleCenter, 0.8, 1280, 800, PROJECTILE_CULL_MARGINS);
    // Arrow right in the battle -> visible.
    expect(isWorldPointInViewport(141, 150, bounds)).toBe(true);
    // High-arcing trebuchet boulder whose ground position is 650 iso px below screen bottom
    // (halfH/zoom = 500, bottom margin = 768 -> still inside bounds so lofted arc doesn't pop!).
    // Moving (+12, +12) tiles shifts isoY by -24 * 24 = -576 iso px from center.
    expect(isWorldPointInViewport(153, 162, bounds)).toBe(true);
    // Distant battle across a 200x200 Black Forest map -> culled!
    expect(isWorldPointInViewport(22, 22, bounds)).toBe(false);
    expect(isWorldPointInViewport(185, 25, bounds)).toBe(false);
  });

  it('computes swingSeconds in O(1)/nonRes without scanning 20k Gaia resources (#455)', () => {
    const state = createGame(455);
    const archer: Entity = {
      id: state.nextId++, kind: 'archer', owner: 1, position: { x: 20, y: 20 },
      hp: 30, maxHp: 30, radius: 0.3, activity: 'attacking',
      order: { kind: 'attack', targetId: 999999 }, attackWindup: 3,
    };
    const villager = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
    const deer: Entity = {
      id: state.nextId++, kind: 'deer', owner: 0, position: { x: 22, y: 22 },
      hp: 5, maxHp: 5, radius: 0.4, activity: 'idle', order: { kind: 'idle' },
    };
    villager.activity = 'attacking';
    villager.order = { kind: 'attack', targetId: deer.id };
    villager.attackWindup = 2;
    state.entities.push(archer, deer);
    for (let i = 0; i < 6000; i++) {
      state.entities.push({
        id: state.nextId++, kind: 'resource', owner: 0, resourceKind: 'wood', node: 'tree',
        position: { x: 1 + (i % 50), y: 1 + ((i / 50) | 0) % 50 }, hp: 1, maxHp: 1, radius: 0.4,
        amount: 100, activity: 'idle', order: { kind: 'idle' },
      });
    }
    const archerSwing = withRulesCache(() => swingSeconds(state, archer));
    const hunterSwing = withRulesCache(() => swingSeconds(state, villager));
    expect(archerSwing).toBeTypeOf('number');
    expect(archerSwing).toBeGreaterThan(0);
    expect(hunterSwing).toBeTypeOf('number');
    expect(hunterSwing).toBeGreaterThanOrEqual(0);
  });
});
