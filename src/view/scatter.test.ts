import { describe, expect, it } from 'vitest';
import * as THREE from 'three/webgpu';
import { createGame } from '../sim/game';
import { TERRAIN_BEACH, TERRAIN_WATER, TERRAIN_WATER_MEDIUM } from '../sim/mapgen';
import { biomeOf, scatterPlacements, terrainPlantPlacements, createScatter, fillScatter, type ScatterBatchData } from './scatter';
import type { ContentAssets, ImportedTerrain } from './assets';
import { SpriteResidency } from './sprite-residency';
import { visibilityFor } from '../sim/army-teams';

/** Read one instance's placement, scale, UV rect, and shade out of an instanced scatter batch. */
function findInstance(group: THREE.Group, tile: number, shadow: boolean) {
  for (const child of group.children) {
    const batch = child.userData.scatterBatch as ScatterBatchData | undefined;
    if (!batch || batch.shadow !== shadow) continue;
    const idx = batch.tiles.indexOf(tile);
    if (idx === -1) continue;
    const mesh = child as THREE.InstancedMesh;
    const matrix = new THREE.Matrix4();
    mesh.getMatrixAt(idx, matrix);
    const pos = new THREE.Vector3();
    const quat = new THREE.Quaternion();
    const scale = new THREE.Vector3();
    matrix.decompose(pos, quat, scale);
    const shade = (batch.shadeAttr.array as Float32Array)[idx];
    const uvBase = idx * 4;
    const uvArr = batch.uvRectAttr.array as Float32Array;
    return {
      mesh,
      batch,
      idx,
      pos,
      scale,
      shade,
      visible: mesh.visible && idx < mesh.count && shade > 0,
      uvRect: [uvArr[uvBase], uvArr[uvBase + 1], uvArr[uvBase + 2], uvArr[uvBase + 3]] as const,
    };
  }
  return undefined;
}

describe('the aesthetic scatter', () => {
  const ground = (density = 60): ImportedTerrain => ({ terrainId: 0, name: 'Grass', texture: 'g_grs', image: 'ground.png',
    dimensions: [8, 8], blendPriority: 111, blendType: 0, minimapColor: [51, 149, 39],
    scatter: [{ unitId: 1358, density, maskedDensity: 30, centered: false, key: 'grass' },
      { unitId: 411, density: 1000, maskedDensity: 0, centered: true },
      { unitId: 1366, density: 0, maskedDensity: 0, centered: false, key: 'flower' }] });

  it('uses terrain rows on every map with tile-local randomness and no simulation mutation', () => {
    const state = createGame(55, undefined, undefined, 'islands');
    state.terrain.fill(0);
    const before = JSON.stringify(state);
    const first = terrainPlantPlacements(state, { ground: ground() });
    expect(first.length).toBeGreaterThan(0);
    expect(first.every(p => p.key === 'grass')).toBe(true);
    expect(JSON.stringify(state)).toBe(before);
    expect(terrainPlantPlacements(state, { ground: ground() })).toEqual(first);
    state.seed++;
    expect(terrainPlantPlacements(state, { ground: ground() })).toEqual(first);
    const tile = Math.floor(first[0].y) * state.width + Math.floor(first[0].x);
    state.terrain[tile] = 7;
    expect(terrainPlantPlacements(state, { ground: ground() })).toEqual(first.filter(p => Math.floor(p.y) * state.width + Math.floor(p.x) !== tile));
    expect(terrainPlantPlacements(state, {})).toEqual([]);
  });

  it('hides plants beneath known foundations, retains fog memory, and handles unloaded art via instanced batches', () => {
    const state = createGame(55);
    state.terrain.fill(0);
    const home = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    state.entities = [home];
    const slot = ground(1000); slot.scatter![0].centered = true;
    const assets: ContentAssets = { entities: { grass: { category: 'decoration', animations: {}, atlases: {
      idle: { image: 'grass.png', size: [4, 4], framesInFile: 1, scale: 2, frames: [{ x: 0, y: 0, w: 4, h: 4, cx: 2, cy: 2 }] },
      'idle-shadow': { image: 'grass-shadow.png', size: [8, 4], framesInFile: 1, scale: 2, frames: [{ x: 0, y: 0, w: 8, h: 4, cx: 4, cy: 2 }] },
    } } }, terrain: { ground: slot }, ages: [], skins: new Map(), textures: new Map(), playerRamps: new Map(),
      shadows: { profile: 'fixture', strength: 0.7, color: [0.1, 0.2, 0.3] } };
    const group = createScatter(state, assets);
    // 14,400 body + 14,400 shadow placements collapse to 2 InstancedMesh batches (1 shadow, 1 body).
    expect(group.children.length).toBe(2);
    expect(group.children.every(c => c instanceof THREE.InstancedMesh)).toBe(true);
    const totalInstances = group.children.reduce((sum, c) => sum + (c.userData.scatterBatch as ScatterBatchData).count, 0);
    expect(totalInstances).toBe(state.width * state.height * 2);

    const tile = Math.floor(home.position.y) * state.width + Math.floor(home.position.x);
    const plant0 = findInstance(group, tile, false)!;
    const shadow0 = findInstance(group, tile, true)!;
    expect(plant0.scale.x).toBe(2);
    expect(shadow0.scale.x).toBe(4);
    expect(shadow0.pos.toArray()).toEqual(plant0.pos.toArray());
    expect(shadow0.mesh.renderOrder).toBeLessThan(900); // receives ground fog, below bodies
    expect(plant0.mesh.renderOrder).toBeGreaterThan(950); // above ground fog & selection rings
    expect(plant0.mesh.renderOrder).toBeLessThan(1000); // cleanly below dynamic entity sprites

    const visibility = visibilityFor(state, 1); visibility.explored.fill(1); visibility.visible.fill(1);
    expect(fillScatter(group, assets, state)).toBe(true); // both textures still cold
    expect(group.children.every(c => !c.visible)).toBe(true);

    assets.textures.set('grass.png', new THREE.Texture());
    expect(fillScatter(group, assets, state)).toBe(true); // shadow still cold
    expect(findInstance(group, tile, false)!.visible).toBe(false); // covered by TC footprint
    expect(findInstance(group, 0, false)!.visible).toBe(true); // uncovered tile is drawn
    expect(group.children.filter(c => c.userData.shadow).every(c => !c.visible)).toBe(true);

    assets.textures.set('grass-shadow.png', new THREE.Texture());
    expect(fillScatter(group, assets, state)).toBe(false);
    expect(group.children.every(c => c.visible)).toBe(true);
    expect(findInstance(group, tile, true)!.visible).toBe(false); // shadow under TC hidden too

    home.owner = 2; visibility.visible.fill(0);
    visibility.memory[home.id] = { id: home.id, kind: home.kind, owner: 2, x: home.position.x, y: home.position.y,
      hp: home.hp, maxHp: home.maxHp, lastSeenAt: state.tick };
    state.entities = [];
    fillScatter(group, assets, state);
    expect(findInstance(group, tile, false)!.visible).toBe(false);
    expect(findInstance(group, tile, true)!.visible).toBe(false);

    delete visibility.memory[home.id]; visibility.visible.fill(1);
    fillScatter(group, assets, state);
    const plantRevealed = findInstance(group, tile, false)!;
    const shadowRevealed = findInstance(group, tile, true)!;
    expect(plantRevealed.visible).toBe(true);
    expect(plantRevealed.shade).toBe(1);
    expect(shadowRevealed.visible).toBe(true);
    expect(shadowRevealed.shade).toBe(1);
    expect((shadowRevealed.mesh.material as THREE.MeshBasicNodeMaterial).opacity).toBe(0.7);
    expect((shadowRevealed.mesh.material as THREE.MeshBasicNodeMaterial).color.toArray()).toEqual([0.1, 0.2, 0.3]);

    // Explored-but-unseen: body dims to 0.5, shadow keeps full strength & color (not double-dimmed).
    visibility.visible[tile] = 0;
    fillScatter(group, assets, state);
    expect(findInstance(group, tile, false)!.shade).toBe(0.5);
    expect(findInstance(group, tile, true)!.shade).toBe(1);
    expect((shadowRevealed.mesh.material as THREE.MeshBasicNodeMaterial).color.toArray()).toEqual([0.1, 0.2, 0.3]);

    // Terrain change hides both body and shadow instances on that tile.
    state.terrain[tile] = 7;
    fillScatter(group, assets, state);
    expect(findInstance(group, tile, false)!.visible).toBe(false);
    expect(findInstance(group, tile, true)!.visible).toBe(false);
  });

  it('strews the biome\'s own objects, off the water, the woods and the players', () => {
    // All eleven biomes and both blend variants, including the four that
    // share base100. The picture must not disappear or borrow another biome.
    for (const seed of [1, 2, 3, 4, 6, 7, 10, 17, 22, 23, 30, 37, 40]) {
      const state = createGame(seed);
      const biome = biomeOf(state)!;
      const placed = scatterPlacements(state);
      expect(placed.length).toBeGreaterThan(20);
      const wanted = new Set(Object.values(biome.aesthetics!));
      const wood = new Set(state.entities
        .filter(e => e.kind === 'resource' && e.resourceKind === 'wood')
        .map(e => `${Math.floor(e.position.x)},${Math.floor(e.position.y)}`));
      const starts = state.entities.filter(e => e.kind === 'town-center');
      for (const { key, x, y } of placed) {
        expect(wanted.has(key), key).toBe(true);
        const id = state.terrain[Math.floor(y) * state.width + Math.floor(x)];
        expect([TERRAIN_WATER, TERRAIN_WATER_MEDIUM, TERRAIN_BEACH]).not.toContain(id);
        for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) {
          expect(wood.has(`${Math.floor(x) + dx},${Math.floor(y) + dy}`), `a ${key} in the wood at ${x},${y}`).toBe(false);
        }
        for (const s of starts) expect(Math.hypot(x - s.position.x, y - s.position.y)).toBeGreaterThanOrEqual(15);
      }
    }
  });

  it('is the same picture for the same seed and touches no state', () => {
    const a = createGame(11);
    const before = JSON.stringify(a.entities);
    const first = scatterPlacements(a);
    expect(JSON.stringify(a.entities)).toBe(before);
    expect(scatterPlacements(createGame(11))).toEqual(first);
    expect(scatterPlacements(createGame(12))).not.toEqual(first);
  });

  it('does not reveal scenery when ground fog moves beneath whole sprites', () => {
    const state = createGame(3);
    const keys = [...new Set(scatterPlacements(state).map(p => p.key))];
    const assets: ContentAssets = {
      entities: Object.fromEntries(keys.map(key => [key, {
        category: 'scenery', animations: {}, atlases: { idle: { image: 'scatter.png', size: [4, 4], framesInFile: 1,
          frames: [{ x: 0, y: 0, w: 4, h: 4, cx: 2, cy: 2 }] } },
      }])), ages: [], skins: new Map(), terrain: {}, textures: new Map([['scatter.png', new THREE.Texture()]]), playerRamps: new Map(),
    };
    const scatter = createScatter(state, assets);
    expect(scatter.children.length).toBe(1);
    const mesh = scatter.children[0] as THREE.InstancedMesh;
    const batch = mesh.userData.scatterBatch as ScatterBatchData;
    expect(batch.count).toBeGreaterThan(20);

    const visibility = visibilityFor(state, 1);
    visibility.explored.fill(0); visibility.visible.fill(0);
    fillScatter(scatter, assets, state);
    expect(mesh.visible).toBe(false);
    expect(mesh.count).toBe(0);

    const tile = batch.tiles[0];
    visibility.explored[tile] = 1;
    fillScatter(scatter, assets, state);
    expect(mesh.visible).toBe(true);
    expect(mesh.count).toBe(1);
    expect(findInstance(scatter, tile, false)!.shade).toBe(0.5);
    expect((mesh.material as THREE.MeshBasicNodeMaterial).opacity).toBe(1);

    visibility.visible[tile] = 1;
    fillScatter(scatter, assets, state);
    expect(findInstance(scatter, tile, false)!.shade).toBe(1);

    visibility.explored[tile] = 0; visibility.visible[tile] = 0;
    fillScatter(scatter, assets, state);
    expect(mesh.visible).toBe(false);
    expect(mesh.count).toBe(0);

    fillScatter(scatter, assets, state, 1, true);
    expect(mesh.visible).toBe(true);
    expect(mesh.count).toBe(batch.count);
    expect(Array.from(batch.shadeAttr.array as Float32Array).every(s => s === 1)).toBe(true);
  });

  it('touches spriteResidency only for active batches, skips dirty uploads when unchanged, and adapts to BC4 shadows', () => {
    const state = createGame(3);
    state.terrain.fill(0);
    state.entities = [];
    const slot = ground(1000); slot.scatter![0].centered = true;
    let now = 0;
    const textures = new Map<string, THREE.Texture>();
    const bodyTex = new THREE.Texture();
    bodyTex.image = { width: 16, height: 16 };
    const shadowTex = new THREE.Texture();
    shadowTex.image = { width: 16, height: 16 };
    const residency = new SpriteResidency(textures, () => now);
    residency.add('grass.png', bodyTex);
    residency.add('grass-shadow.png', shadowTex);
    const requested: string[] = [];
    const assets: ContentAssets = {
      entities: { grass: { category: 'decoration', animations: {}, atlases: {
        idle: { image: 'grass.png', size: [16, 16], framesInFile: 1, frames: [{ x: 0, y: 0, w: 8, h: 8, cx: 4, cy: 4 }] },
        'idle-shadow': { image: 'grass-shadow.png', size: [16, 16], framesInFile: 1, frames: [{ x: 0, y: 0, w: 8, h: 8, cx: 4, cy: 4 }] },
      } } },
      terrain: { ground: slot },
      ages: [],
      skins: new Map(),
      textures,
      spriteResidency: residency,
      loadTexture: image => { requested.push(image); },
      playerRamps: new Map(),
    };
    const scatter = createScatter(state, assets);
    const visibility = visibilityFor(state, 1);
    visibility.explored.fill(0); visibility.visible.fill(0);

    // Completely unexplored: batches stay hidden and never request or touch textures.
    fillScatter(scatter, assets, state);
    expect(requested).toEqual([]);
    now = 130_000;
    visibility.explored[0] = 1; visibility.visible[0] = 1;
    fillScatter(scatter, assets, state);
    residency.sweep();
    expect(residency.stats.evictions).toBe(0);

    // Calling fillScatter again with unchanged visibility must not bump aShade buffer version.
    const bodyBatch = (scatter.children.find(c => !c.userData.shadow)!.userData.scatterBatch as ScatterBatchData);
    const shadowBatch = (scatter.children.find(c => c.userData.shadow)!.userData.scatterBatch as ScatterBatchData);
    const vBefore = bodyBatch.shadeAttr.version;
    fillScatter(scatter, assets, state);
    expect(bodyBatch.shadeAttr.version).toBe(vBefore);

    // Binding a BC4 (RED_RGTC1_Format) shadow texture switches coverage channel to `.r`.
    expect(shadowBatch.redChannelUniform?.value).toBe(0);
    const bc4Shadow = new THREE.CompressedTexture(
      [{ data: new Uint8Array(8), width: 4, height: 4 }],
      4, 4, THREE.RED_RGTC1_Format, THREE.UnsignedByteType,
    );
    textures.set('grass-shadow.png', bc4Shadow);
    fillScatter(scatter, assets, state);
    expect(shadowBatch.mapNode.value).toBe(bc4Shadow);
    expect(shadowBatch.redChannelUniform?.value).toBe(1);
  });

  it('coalesces high-rate live-tick scatter rescans while staying immediate on force, pending textures, fallow changes, and trailing flush', () => {
    const state = createGame(3);
    state.terrain.fill(0);
    state.entities = [];
    const slot = ground(1000); slot.scatter![0].centered = true;
    const textures = new Map<string, THREE.Texture>([
      ['grass.png', new THREE.Texture()],
      ['grass-shadow.png', new THREE.Texture()],
    ]);
    const assets: ContentAssets = {
      entities: { grass: { category: 'decoration', animations: {}, atlases: {
        idle: { image: 'grass.png', size: [16, 16], framesInFile: 1, frames: [{ x: 0, y: 0, w: 8, h: 8, cx: 4, cy: 4 }] },
        'idle-shadow': { image: 'grass-shadow.png', size: [16, 16], framesInFile: 1, frames: [{ x: 0, y: 0, w: 8, h: 8, cx: 4, cy: 4 }] },
      } } },
      terrain: { ground: slot },
      ages: [],
      skins: new Map(),
      textures,
      playerRamps: new Map(),
    };
    const scatter = createScatter(state, assets);
    const bodyBatch = (scatter.children.find(c => !c.userData.shadow)!.userData.scatterBatch as ScatterBatchData);
    const vis = visibilityFor(state, 1);
    vis.explored.fill(0);
    vis.visible.fill(0);

    let clock = 0;
    let trailingCb: (() => void) | undefined;
    const opts = () => ({
      minSyncIntervalMs: 100,
      now: () => clock,
      schedule: (cb: () => void) => {
        trailingCb = cb;
        return 1 as unknown as ReturnType<typeof setTimeout>;
      },
      cancelSchedule: () => { trailingCb = undefined; },
    });

    // Initial sync: immediate.
    vis.explored[0] = 1; vis.visible[0] = 1;
    fillScatter(scatter, assets, state, 1, false, undefined, undefined, opts());
    const v0 = bodyBatch.shadeAttr.version;
    expect(findInstance(scatter, 0, false)!.shade).toBe(1);

    // Live ticks 1..5 within 100ms coalesce (no aShade GPU buffer upload).
    for (let t = 1; t <= 5; t++) {
      clock = t * 16;
      state.tick = t;
      vis.explored[t] = 1; vis.visible[t] = 1;
      fillScatter(scatter, assets, state, 1, false, undefined, undefined, opts());
    }
    expect(bodyBatch.shadeAttr.version).toBe(v0);
    expect(trailingCb).toBeDefined();

    // Crossing 100ms flushes all accumulated explored tiles in one upload.
    clock = 100;
    state.tick = 6;
    vis.explored[6] = 1; vis.visible[6] = 1;
    fillScatter(scatter, assets, state, 1, false, undefined, undefined, opts());
    expect(bodyBatch.shadeAttr.version).toBe(v0 + 1);
    expect(findInstance(scatter, 6, false)!.shade).toBe(1);

    // Pausing mid-window lets the trailing timer flush tile 7 cleanly.
    clock = 116;
    state.tick = 7;
    vis.explored[7] = 1; vis.visible[7] = 1;
    fillScatter(scatter, assets, state, 1, false, undefined, undefined, opts());
    expect(bodyBatch.shadeAttr.version).toBe(v0 + 1);
    expect(trailingCb).toBeDefined();
    clock = 200;
    trailingCb!();
    expect(bodyBatch.shadeAttr.version).toBe(v0 + 2);
    expect(findInstance(scatter, 7, false)!.shade).toBe(1);

    // Explicit force updates immediately even 1ms later.
    clock = 201;
    state.tick = 8;
    vis.explored[8] = 1; vis.visible[8] = 1;
    fillScatter(scatter, assets, state, 1, false, undefined, undefined, { ...opts(), force: true });
    expect(bodyBatch.shadeAttr.version).toBe(v0 + 3);
    expect(findInstance(scatter, 8, false)!.shade).toBe(1);
  });
});
