import * as THREE from 'three/webgpu';
import { describe, expect, it } from 'vitest';
import { createGame } from '../sim/game';
import { elevationAt } from '../sim/elevation';
import { synchronizationHash } from '../shared/checksum';
import type { Atlas } from './assets';
import { worldToIso } from './iso';
import { createGround, elevatedWorldToIso, elevatedIsoToWorld, interpolatedElevationAt, ELEVATION_PIXELS } from './world';
import { createEntityView, createFlagView, updateEntityView, updateFlagView } from './sprites';
import { pickTarget } from './selection';
import { EffectPlayer } from './effects';
import { createScatter, fillScatter, type ScatterBatchData } from './scatter';
import { fakeAssets } from './test-helpers/sprite-assets';
import { visibilityFor } from '../sim/army-teams';

function terrain(elevation = [0, 0, 0, 4], width = 2, height = 2) {
  const state = createGame(350);
  state.width = width; state.height = height;
  state.terrain = Array(width * height).fill(0);
  state.elevation = elevation;
  return state;
}

// Distinct x2 crop/hotspot for each layer and frame, with opaque pixels.
function sheet(image: string, cx: number, cy: number): Atlas {
  return { image, size: [32, 16], scale: 2, framesInFile: 2,
    frames: [0, 1].map(i => ({ x: i * 16, y: 0, w: 12 + i * 2, h: 10 + i * 2, cx: cx + i, cy: cy + i })) };
}
function walkingAssets() {
  const assets = fakeAssets(), art = assets.entities.villager;
  assets.shadows = { profile: 'fixture', strength: .7, color: [.1, .2, .3] };
  for (const name of ['idle', 'walk', 'extra']) {
    art.animations[name] = { frames: 2, directions: 1, frameSeconds: .1, mirroringMode: 0 };
    for (const [i, suffix] of ['', '-shadow', '-playercolor', '-outline'].entries()) {
      const key = name + suffix;
      art.atlases[key] = sheet(key, 3 + i, 5 + i);
      assets.textures.set(key, new THREE.DataTexture(new Uint8Array(32 * 16 * 4).fill(255), 32, 16));
    }
  }
  art.animationLayers = { walk: [{ animation: 'walk', x: 0, y: 0 }, { animation: 'extra', x: 7, y: -9 }] };
  return assets;
}
function hotspot(mesh: THREE.Mesh, atlas: Atlas, frame: number) {
  const f = atlas.frames[frame], scale = atlas.scale ?? 1;
  return { x: mesh.position.x - f.w / scale / 2 + f.cx / scale,
    y: mesh.position.y + f.h / scale / 2 - f.cy / scale };
}

describe('rendered terrain height (#350)', () => {
  it.each([0, 3, 5])('keeps uniform height %i, including all four clamped rims', level => {
    const state = terrain(Array(4).fill(level));
    for (const x of [-1, 0, .3, 1, 1.7, 2, 3]) for (const y of [-1, 0, .7, 1, 2, 3]) {
      expect(interpolatedElevationAt(state, x, y)).toBeCloseTo(level, 12);
    }
  });

  it('agrees with actual noncoplanar ground triangles, not bilinear or the opposite diagonal', () => {
    const state = terrain(), ground = createGround(state);
    const mesh = ground.getObjectByName('terrain-ground') as THREE.Mesh;
    const p = mesh.geometry.getAttribute('position'), uv = mesh.geometry.getAttribute('uv');
    for (let triangle = 0; triangle < p.count; triangle += 3) {
      for (const weights of [[.2, .3, .5], [.6, .3, .1], [1, 0, 0], [0, 0, 1]]) {
        let x = 0, y = 0, sx = 0, sy = 0;
        weights.forEach((w, i) => {
          x += w * uv.getX(triangle + i); y += w * uv.getY(triangle + i);
          sx += w * p.getX(triangle + i); sy += w * p.getY(triangle + i);
        });
        const actual = elevatedWorldToIso(state, x, y);
        expect(actual.x).toBeCloseTo(sx, 10); expect(actual.y).toBeCloseTo(sy, 10);
      }
    }
    // Corners of tile (0,0) are N=0, W=0, S=1, E=0.
    expect(interpolatedElevationAt(state, .75, .25)).toBe(.25);
    expect(interpolatedElevationAt(state, .25, .75)).toBe(.25);
    expect(interpolatedElevationAt(state, .5, .5)).toBe(.5);
    expect(elevationAt(state, .75, .25)).toBe(0); // simulation remains discrete
  });

  it('is continuous across both diagonals, tile seams and exact outer edges', () => {
    const state = terrain(), eps = 1e-7;
    for (const [x, y] of [[.75, .25], [.25, .75], [.4, .4], [1, .4], [.4, 1],
      [0, 1.4], [2, 1.4], [1.4, 0], [1.4, 2], [2, 2]]) {
      const height = interpolatedElevationAt(state, x, y);
      for (const [dx, dy] of [[eps, 0], [-eps, 0], [0, eps], [0, -eps]]) {
        expect(Math.abs(interpolatedElevationAt(state, x + dx, y + dy) - height)).toBeLessThan(1e-6);
      }
    }
    expect(interpolatedElevationAt(state, 2, .25)).toBe(.5);
    expect(interpolatedElevationAt(state, 3, .25)).toBe(.5);
    expect(interpolatedElevationAt(state, .25, 2)).toBe(.5);
  });

  it.each([[0, 10, 2.5], [10, 0, 7.5]])('preserves the exact uphill/downhill planar gradient %j', (a, b, expected) => {
    expect(interpolatedElevationAt(terrain([a, b], 2, 1), .5, 0)).toBe(expected);
  });

  it('round-trips picking on slopes and clamped rims without a two-pass residual', () => {
    // A nonfolding, noncoplanar surface; steep folded faces are tested separately.
    const state = terrain([0, .2, .1, .6]);
    for (const x of [-.2, 0, .25, .75, 1, 1.5, 2, 2.2]) for (const y of [0, .25, .75, 1, 1.8, 2]) {
      const iso = elevatedWorldToIso(state, x, y), point = elevatedIsoToWorld(state, iso.x, iso.y);
      expect(point.x).toBeCloseTo(x, 10); expect(point.y).toBeCloseTo(y, 10);
    }
    const entity = state.entities.find(e => e.kind === 'villager' && e.owner === 1)!;
    entity.position = { x: .75, y: .25 };
    const marker = elevatedWorldToIso(state, entity.position.x, entity.position.y);
    expect(pickTarget([{ entity, remembered: false }], elevatedIsoToWorld(state, marker.x, marker.y), 'selection')).toBe(entity);
  });

  it('picks the frontmost surface where steep projected triangles overlap', () => {
    const state = terrain([0, 0, 0, 4]);
    const point = elevatedIsoToWorld(state, 0, -12);
    expect(point).toEqual({ x: 1.5, y: 1.5 }); // front actual triangle, not its off-map extension
    expect(elevatedWorldToIso(state, point.x, point.y)).toEqual({ x: 0, y: -12 });
  });
});

describe('sprite slope anchors (#350)', () => {
  it.each([false, true])('advances walking frames while all layers follow the exact surface (farmer=%s)', farmer => {
    const state = terrain(), assets = walkingAssets();
    const entity = state.entities.find(e => e.kind === 'villager' && e.owner === 1)!;
    entity.activity = 'moving'; entity.order = { kind: 'move', target: { x: 1.8, y: .25 } };
    if (farmer) {
      assets.entities['villager-farmer'] = assets.entities.villager;
      const farm = { ...entity, id: state.nextId++, kind: 'farm' as const };
      state.entities.push(farm);
      entity.order = { kind: 'gather', targetId: farm.id };
    }
    const view = createEntityView(assets, entity), frames = new Set<number>();
    const before = synchronizationHash(state);
    // Cross the seam at walking speed (0.8 tiles/s), not a correction that
    // would deliberately leave the displayed anchor behind the sample.
    const positions = [.74, .75, .76, .84, .92, .99, 1, 1.01];
    positions.forEach((x, i) => {
      const drawn = { ...entity, position: { x, y: .25 } };
      for (let repeat = 0; repeat < 4; repeat++) {
        updateEntityView(view, assets, state, drawn, i * .11);
        const index = view.frameIndex!; frames.add(index);
        const expected = worldToIso(x, .25);
        // Independent planes: tile0 min(x,y); tile1 NSE has N=0, S=2, E=1.
        expected.y += (x < 1 ? .25 : x - 1 + .25) * ELEVATION_PIXELS;
        for (const [piece, key, dx, dy] of [
          [view.body, 'walk', 0, 0], [view.shadow, 'walk-shadow', 0, 0], [view.color, 'walk-playercolor', 0, 0],
          [view.annexes[0], 'extra', 7, 9], [view.annexColors[0], 'extra-playercolor', 7, 9],
          [view.layerShadows![0], 'extra-shadow', 7, 9],
        ] as const) {
          expect(piece.mesh.visible).toBe(true);
          const atlas = assets.entities.villager.atlases[key], frame = atlas.frames[index];
          expect(piece.mesh.scale.x).toBe(frame.w / atlas.scale!);
          expect(piece.mesh.geometry.getAttribute('uv').getX(0)).toBeCloseTo((frame.x + .5) / atlas.size[0], 8);
          const anchor = hotspot(piece.mesh, atlas, index);
          expect(anchor.x).toBeCloseTo(expected.x + dx, 10);
          expect(anchor.y).toBeCloseTo(expected.y + dy, 10);
        }
        const outline = hotspot(view.outline.mesh, assets.entities.villager.atlases['walk-outline'], index);
        expect(outline.y).toBeCloseTo(expected.y, 10);
        const shadow = view.shadow.mesh.material as THREE.MeshBasicMaterial;
        expect(shadow.opacity).toBe(.7); expect(shadow.color.toArray()).toEqual([.1, .2, .3]);
        expect(view.shadow.mesh.renderOrder).toBeLessThan(view.body.mesh.renderOrder);
      }
    });
    expect(frames.size).toBe(2);
    expect(view.animationStartedAt).toBe(0);
    expect(synchronizationHash(state)).toBe(before);
  });

  it('raises damage, flame, leap and garrison overlays exactly once per render', () => {
    const state = terrain(), assets = walkingAssets(), art = assets.entities.villager;
    const entity = { ...state.entities.find(e => e.kind === 'villager' && e.owner === 1)!,
      kind: 'barracks' as const, position: { x: .75, y: .25 }, hp: 50, maxHp: 100 };
    assets.entities.barracks = art;
    art.atlases['idle-damage'] = art.atlases.idle;
    art.atlases.leap = art.atlases.idle;
    art.garrisonFlags = { idle: [{ animation: 'extra', x: 13, y: -17 }] };
    art.damageStages = { idle: [{ percent: 25, flames: [{ effect: 'fire', offset: [7, -11] }] }] };
    assets.particles = { fire: { atlas: art.atlases.idle, loop: true, cycleSeconds: [1, 1], fadeInSeconds: 0, fadeOutSeconds: 0 } };
    const view = createEntityView(assets, entity), anchor = worldToIso(.75, .25);
    for (let i = 0; i < 10; i++) {
      updateEntityView(view, assets, state, entity, 0, true);
      for (const [piece, key, dx, dy] of [
        [view.damage!, 'idle', 0, 0], [view.leap!, 'idle', 0, 0], [view.flames[0], 'idle', 7, 11],
        [view.garrisonFlags![0], 'extra', 13, 17], [view.garrisonColors![0], 'extra-playercolor', 13, 17],
      ] as const) {
        expect(piece.mesh.visible).toBe(true);
        const at = hotspot(piece.mesh, art.atlases[key], 0);
        expect(at.x).toBeCloseTo(anchor.x + dx, 10); expect(at.y).toBeCloseTo(anchor.y + 6 + dy, 10);
      }
    }
    // Disabled pieces must not accumulate an invisible elevation every frame.
    entity.hp = entity.maxHp;
    updateEntityView(view, assets, state, entity, 0, false);
    const hidden = view.damage!.mesh.position.clone();
    for (let i = 0; i < 10; i++) updateEntityView(view, assets, state, entity, 0, false);
    expect(view.damage!.mesh.visible).toBe(false); expect(view.damage!.mesh.position).toEqual(hidden);
  });

  it.each([false, true])('retains a cold pose at its displayed height without accumulating offsets, then resumes its animation (legacy=%s)', legacy => {
    const state = terrain(), assets = walkingAssets(), art = assets.entities.villager;
    if (legacy) delete state.attackMotionVersion;
    const entity = state.entities.find(e => e.kind === 'villager' && e.owner === 1)!;
    entity.position = { x: .7, y: .25 };
    const view = createEntityView(assets, entity);
    updateEntityView(view, assets, state, entity, 0);
    const texture = assets.textures.get('walk-shadow')!; assets.textures.delete('walk-shadow');
    entity.activity = 'moving';
    for (const x of [.75, .99, 1, 1.01, 1.01]) {
      entity.position = { x, y: .25 };
      updateEntityView(view, assets, state, entity, .11);
      for (const [piece, key] of [[view.body, 'idle'], [view.shadow, 'idle-shadow'], [view.color, 'idle-playercolor']] as const) {
        expect(piece.mesh.visible).toBe(true);
        // A retained idle pose used to slide across this slope. Only the
        // legacy presentation follows the raw sample before the walk loads.
        expect(hotspot(piece.mesh, art.atlases[key], 0).y).toBeCloseTo(elevatedWorldToIso(state, legacy ? x : .7, .25).y, 10);
      }
    }
    assets.textures.set('walk-shadow', texture);
    updateEntityView(view, assets, state, entity, .22);
    expect(view.body.textureImage).toBe('walk'); expect(view.frameIndex).toBe(1);
    if (!legacy) {
      expect(hotspot(view.shadow.mesh, art.atlases['walk-shadow'], 1).y)
        .toBeCloseTo(elevatedWorldToIso(state, .86, .25).y, 10);
      updateEntityView(view, assets, state, entity, .32);
    }
    expect(hotspot(view.shadow.mesh, art.atlases['walk-shadow'], view.frameIndex!).y)
      .toBeCloseTo(elevatedWorldToIso(state, 1.01, .25).y, 10);
  });

  it('raises every rally flag layer, including repeated renders and empty shadow frames', () => {
    const state = terrain(), assets = walkingAssets();
    assets.entities['rally-flag'] = assets.entities.villager;
    const view = createFlagView(assets, 1), point = { x: .75, y: .25 };
    const raise = interpolatedElevationAt(state, point.x, point.y) * ELEVATION_PIXELS;
    for (const time of [0, .11, .11, .22]) {
      updateFlagView(view, assets, 1, point, time, raise);
      for (const [piece, key] of [[view.body, 'idle'], [view.shadow, 'idle-shadow'], [view.color, 'idle-playercolor']] as const) {
        expect(piece.mesh.visible).toBe(true);
        expect(hotspot(piece.mesh, assets.entities.villager.atlases[key], Math.floor(time / .1) % 2).y)
          .toBeCloseTo(worldToIso(point.x, point.y).y + 6, 10);
      }
    }
    assets.entities.villager.atlases['idle-shadow'].frames[1].w = 0;
    updateFlagView(view, assets, 1, point, .11, raise);
    const hidden = view.shadow.mesh.position.clone();
    for (let i = 0; i < 20; i++) updateFlagView(view, assets, 1, point, .11, raise);
    expect(view.shadow.mesh.visible).toBe(false); expect(view.shadow.mesh.position).toEqual(hidden);
  });

  it('places effects at the same continuous anchor without render accumulation', () => {
    const state = terrain(), assets = walkingAssets();
    assets.particles = { glow: { atlas: sheet('idle', 3, 5), loop: true, cycleSeconds: [1, 1], fadeInSeconds: 0, fadeOutSeconds: 0 } };
    const effects = new EffectPlayer(350, assets), point = { x: .75, y: .25 };
    effects.spawn('glow', point, 0);
    for (let i = 0; i < 5; i++) {
      effects.update(.1, .1, undefined, p => interpolatedElevationAt(state, p.x, p.y) * ELEVATION_PIXELS);
      const mesh = effects.group.children[0] as THREE.Mesh;
      expect(mesh.visible).toBe(true);
      expect(hotspot(mesh, assets.particles.glow.atlas, 0).y).toBeCloseTo(worldToIso(.75, .25).y + 6, 10);
    }
  });

  it('anchors visible terrain plants and their shadows on the same noncoplanar triangle', () => {
    const state = terrain(), assets = walkingAssets();
    state.entities = [];
    visibilityFor(state, 1).visible.fill(1); visibilityFor(state, 1).explored.fill(1);
    assets.entities.grass = assets.entities.villager;
    assets.terrain.ground = { terrainId: 0, name: 'Grass', image: 'ground', texture: 'ground',
      dimensions: [1, 1], blendPriority: 1, blendType: 0, minimapColor: [0, 0, 0],
      scatter: [{ unitId: 1358, density: 1000, maskedDensity: 0, centered: true, key: 'grass' }] };
    const scatter = createScatter(state, assets);
    const matrix = new THREE.Matrix4();
    const pos = new THREE.Vector3();
    for (let i = 0; i < 5; i++) {
      fillScatter(scatter, assets, state);
      const pieces = scatter.children.filter(c => {
        const batch = c.userData.scatterBatch as ScatterBatchData | undefined;
        return batch ? batch.tiles.indexOf(0) !== -1 : c.userData.tile === 0;
      });
      expect(pieces).toHaveLength(2);
      for (const piece of pieces) {
        const batch = piece.userData.scatterBatch as ScatterBatchData;
        const idx = batch.tiles.indexOf(0);
        const instanced = piece as THREE.InstancedMesh;
        expect(instanced.visible).toBe(true);
        expect(idx).toBeLessThan(instanced.count);
        expect((batch.shadeAttr.array as Float32Array)[idx]).toBe(1);
        instanced.getMatrixAt(idx, matrix);
        pos.setFromMatrixPosition(matrix);
        const atlas = assets.entities.grass.atlases[batch.shadow ? 'idle-shadow' : 'idle'];
        const f = atlas.frames[0], scale = atlas.scale ?? 1;
        const at = { x: pos.x - f.w / scale / 2 + f.cx / scale, y: pos.y + f.h / scale / 2 - f.cy / scale };
        expect(at.x).toBe(0); expect(at.y).toBe(-12); // (-24) + averaged triangle height .5 * 24
      }
    }
  });
});
