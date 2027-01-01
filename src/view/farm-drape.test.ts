import * as THREE from 'three/webgpu';
import { describe, expect, it } from 'vitest';
import { createGame } from '../sim/game';
import type { Entity, GameState } from '../sim/types';
import type { ContentAssets } from './assets';
import { FARM_TILES_PER_SPAN, ELEVATION_PIXELS, createTerrainPatch, elevatedWorldToIso } from './world';
import { worldToIso } from './iso';
import {
  FALLOW_FARM_FALLBACK_TINT, FALLOW_FARM_SLOT, createEntityView, styleGhostPatch, updateEntityView,
} from './sprites';
import { fakeAssets } from './test-helpers/sprite-assets';

const WIDTH = 32;
const HEIGHT = 68;

/** The owner's Ysgramor seed 2989336821 farm cluster, row-major per 3x3 farm. */
const YSGRAMOR_FARMS: { center: [number, number]; rows: string[] }[] = [
  { center: [21.5, 63.5], rows: ['000', '000', '000'] },
  { center: [18.5, 63.5], rows: ['100', '100', '100'] },
  { center: [18.5, 60.5], rows: ['000', '000', '100'] },
  { center: [15.5, 63.5], rows: ['012', '112', '111'] },
  { center: [15.5, 60.5], rows: ['000', '100', '111'] },
  { center: [24.5, 63.5], rows: ['000', '000', '000'] },
];

function farmAssets(options: { blends?: 'none' | 'classic' | 'native'; dead?: boolean } = {}): ContentAssets {
  const assets = fakeAssets();
  const slot = (terrainId: number, image: string, dimensions: [number, number] = [3, 3]) => {
    const texture = new THREE.DataTexture(new Uint8Array(4 * 4 * 4).fill(255), 4, 4);
    texture.needsUpdate = true;
    assets.textures.set(image, texture);
    return {
      terrainId, blendType: 1, image, texture: image, name: image,
      blendPriority: 180, dimensions, minimapColor: [0, 0, 0] as [number, number, number],
    };
  };
  assets.terrain = {
    ground: { ...slot(0, 'g_grs', [10, 10]), blendType: 0, blendPriority: 111 },
    farm: { ...slot(7, 'g_fm1', [6, 6]) },
    'farm-construction': slot(29, 'g_fc1'),
    'farm-construction-2': slot(30, 'g_fc2'),
    'farm-construction-3': slot(31, 'g_fc3'),
    ...(options.dead ? { [FALLOW_FARM_SLOT]: { ...slot(8, 'g_fm2', [6, 6]) } } : {}),
  };
  if (options.blends && options.blends !== 'none') {
    const texture = () => new THREE.DataTexture(new Uint8Array(4), 1, 1);
    assets.blends = {
      tile: [97, 49] as [number, number],
      modes: Array.from({ length: 8 }, texture),
      edges: { '+x': [8, 9, 10, 11], '+y': [0, 1, 2, 3], '-x': [4, 5, 6, 7], '-y': [12, 13, 14, 15] },
      masksPerMode: 32, gutter: 2, solid: 31,
      ...(options.blends === 'native'
        ? { native: { tile: [64, 64] as [number, number], gutter: 2, masksPerMode: 32, modes: { 3: texture() } } }
        : {}),
    } as unknown as ContentAssets['blends'];
  }
  return assets;
}

function terrainState(): GameState {
  const state = createGame(350);
  state.width = WIDTH;
  state.height = HEIGHT;
  state.terrain = new Array(WIDTH * HEIGHT).fill(0);
  state.elevation = new Array(WIDTH * HEIGHT).fill(0);
  for (const { center, rows } of YSGRAMOR_FARMS) {
    const atX = Math.round(center[0] - 1.5), atY = Math.round(center[1] - 1.5);
    rows.forEach((row, r) => [...row].forEach((digit, c) => {
      state.elevation![(atY + r) * WIDTH + atX + c] = Number(digit);
    }));
  }
  return state;
}

function farmEntity(owner: 1 | 2, x: number, y: number, id = 1): Entity {
  return {
    id, kind: 'farm', owner, position: { x, y }, hp: 480, maxHp: 480, radius: 1.5,
    activity: 'idle', order: { kind: 'idle' }, resourceKind: 'food', amount: 175,
  };
}

/** Independent projected ground: the average of the four tiles around a corner. */
function expectedGround(state: GameState, x: number, y: number): { x: number; y: number } {
  let total = 0, count = 0;
  for (const ty of [y - 1, y]) for (const tx of [x - 1, x]) {
    if (tx < 0 || ty < 0 || tx >= state.width || ty >= state.height) continue;
    total += state.elevation![ty * state.width + tx] ?? 0;
    count++;
  }
  const iso = worldToIso(x, y);
  return { x: iso.x, y: iso.y + (count ? total / count : 0) * ELEVATION_PIXELS };
}

function vertexPoints(mesh: THREE.Mesh) {
  mesh.updateWorldMatrix(true, false);
  const positions = mesh.geometry.getAttribute('position');
  const uvs = mesh.geometry.getAttribute('uv');
  const point = new THREE.Vector3();
  const vertices: {
    absX: number; absY: number; exactX: number; exactY: number;
    x: number; y: number; z: number; u: number; v: number;
  }[] = [];
  for (let i = 0; i < positions.count; i++) {
    point.set(positions.getX(i), positions.getY(i), positions.getZ(i)).applyMatrix4(mesh.matrixWorld);
    const u = uvs.getX(i), v = uvs.getY(i);
    const exactX = u * FARM_TILES_PER_SPAN, exactY = v * FARM_TILES_PER_SPAN;
    vertices.push({
      absX: Math.round(exactX), absY: Math.round(exactY), exactX, exactY,
      x: point.x, y: point.y, z: point.z, u, v,
    });
  }
  return { vertices, positions, uvs };
}

/** Each patch vertex against the independently projected ground at its corner. */
function vertexGroundError(mesh: THREE.Mesh, state: GameState) {
  let max = 0, maxDx = 0, maxDy = 0, nonFinite = 0, nonZeroZ = 0;
  const { vertices } = vertexPoints(mesh);
  for (const vertex of vertices) {
    if (!Number.isFinite(vertex.x) || !Number.isFinite(vertex.y) || !Number.isFinite(vertex.z)) nonFinite++;
    if (Math.abs(vertex.z) > 1e-6) nonZeroZ++;
    const expected = expectedGround(state, vertex.absX, vertex.absY);
    const dx = Math.abs(vertex.x - expected.x), dy = Math.abs(vertex.y - expected.y);
    maxDx = Math.max(maxDx, dx);
    maxDy = Math.max(maxDy, dy);
    max = Math.max(max, Math.hypot(dx, dy));
  }
  return { max, maxDx, maxDy, nonFinite, nonZeroZ, count: vertices.length };
}

function patchTints(mesh: THREE.Mesh): number[] {
  const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
  return materials.map(entry => (entry as THREE.MeshBasicMaterial).color.getHex());
}

function expectVerticesOnGround(mesh: THREE.Mesh, state: GameState): void {
  const error = vertexGroundError(mesh, state);
  expect(error.nonFinite).toBe(0);
  expect(error.nonZeroZ).toBe(0);
  expect(error.count).toBeGreaterThan(0);
  expect(error.max, `max vertex-to-ground error ${error.max.toFixed(3)} px (dx ${error.maxDx.toFixed(3)}, dy ${error.maxDy.toFixed(3)})`)
    .toBeLessThan(0.01);
}

describe('farm drape on sloped terrain (#404)', () => {
  it('drapes all six Ysgramor farms on the shared terrain corners without a double lift or per-frame churn', () => {
    const state = terrainState();
    const before = { terrain: [...state.terrain], elevation: [...state.elevation!] };
    const assets = farmAssets();
    const shared = new Map<string, { farm: number; x: number; y: number }[]>();
    const sharedPairs = new Set<string>();
    let crossPlotVertices = 0, maxCrossPlotDx = 0, maxCrossPlotDy = 0;
    for (const [index, { center }] of YSGRAMOR_FARMS.entries()) {
      const entity = farmEntity(index % 2 ? 2 : 1, center[0], center[1], index + 1);
      const at = { x: center[0] - 1.5, y: center[1] - 1.5 };
      const view = createEntityView(assets, entity);
      updateEntityView(view, assets, state, entity, index * 0.1);
      const patch = view.patch!;
      expect(patch).toBeDefined();
      // Mesh anchor stays the absolute patch origin; elevation lives on vertices.
      expect(patch.position.x).toBeCloseTo(worldToIso(at.x, at.y).x, 10);
      expect(patch.position.y).toBeCloseTo(worldToIso(at.x, at.y).y, 10);
      expect(patch.position.z).toBe(0);
      expectVerticesOnGround(patch, state);

      const read = vertexPoints(patch);
      // Compare transformed vertices of distinct farm IDs at shared corners.
      // Dedupe within this farm first so indexed tile duplicates do not count.
      const seenInFarm = new Set<string>();
      for (const vertex of read.vertices) {
        const key = `${vertex.absX},${vertex.absY}`;
        if (seenInFarm.has(key)) continue;
        seenInFarm.add(key);
        const existing = shared.get(key);
        if (existing) {
          for (const entry of existing) {
            expect(entry.farm).not.toBe(index);
            const pair = `${Math.min(entry.farm, index)}-${Math.max(entry.farm, index)}`;
            sharedPairs.add(pair);
            crossPlotVertices++;
            maxCrossPlotDx = Math.max(maxCrossPlotDx, Math.abs(entry.x - vertex.x));
            maxCrossPlotDy = Math.max(maxCrossPlotDy, Math.abs(entry.y - vertex.y));
          }
          existing.push({ farm: index, x: vertex.x, y: vertex.y });
        } else {
          shared.set(key, [{ farm: index, x: vertex.x, y: vertex.y }]);
        }
      }
      // The quad split keeps the ground's N-W-S / N-S-E diagonal.
      const first = read.vertices.slice(0, 6).map(vertex => [vertex.absX, vertex.absY]);
      const [x0, y0] = first[0];
      expect(first).toEqual([
        [x0, y0], [x0 + 1, y0], [x0 + 1, y0 + 1],
        [x0, y0], [x0 + 1, y0 + 1], [x0, y0 + 1],
      ]);

      // Repeated updates reuse the same geometry and keep exact fixed positions.
      const positions = read.positions;
      const firstY = positions.getY(0);
      const anchorY = patch.position.y;
      for (let frame = 0; frame < 4; frame++) updateEntityView(view, assets, state, entity, 10 + frame * 0.1);
      expect(view.patch).toBe(patch);
      expect(patch.geometry.getAttribute('position')).toBe(positions);
      expect(positions.getY(0)).toBe(firstY);
      expect(patch.position.y).toBe(anchorY);
      expectVerticesOnGround(patch, state);
    }
    expect(sharedPairs.has('0-1')).toBe(true);
    expect(sharedPairs.size).toBeGreaterThanOrEqual(8);
    expect(crossPlotVertices).toBeGreaterThanOrEqual(24);
    expect(maxCrossPlotDx, `max cross-plot horizontal difference ${maxCrossPlotDx.toFixed(3)} px`).toBeLessThan(0.001);
    expect(maxCrossPlotDy, `max cross-plot vertical difference ${maxCrossPlotDy.toFixed(3)} px`).toBeLessThan(0.001);
    expect(state.terrain).toEqual(before.terrain);
    expect(state.elevation).toEqual(before.elevation);
  });

  it('drapes construction stages, fallow plots and fallback plots while keeping tints and draw order', () => {
    const state = terrainState();
    const assets = farmAssets({ dead: true });
    const base = farmEntity(1, 15.5, 60.5);
    const stages: [number | undefined, string][] = [
      [0, 'farm-construction'],
      [1 / 3, 'farm-construction-2'],
      [2 / 3, 'farm-construction-3'],
      [undefined, 'farm'],
    ];
    const view = createEntityView(assets, base);
    for (const [buildProgress, slot] of stages) {
      const entity = { ...base, buildProgress };
      updateEntityView(view, assets, state, entity, 0);
      expect(view.patchSlot).toBe(slot);
      expectVerticesOnGround(view.patch!, state);
      expect(patchTints(view.patch!)).toEqual([0xffffff]);
    }
    const grownOrder = view.patch!.renderOrder;

    const depleted = { ...base, dead: true, hp: 1, maxHp: 1, amount: 0 };
    updateEntityView(view, assets, state, depleted, 0);
    expect(view.patchSlot).toBe(FALLOW_FARM_SLOT);
    expect(view.patch!.visible).toBe(true);
    expectVerticesOnGround(view.patch!, state);
    expect(patchTints(view.patch!)).toEqual([0xffffff]);
    expect(view.patch!.renderOrder).toBeLessThan(grownOrder);

    const withoutDead = farmAssets({ dead: false });
    const fallbackView = createEntityView(withoutDead, depleted);
    updateEntityView(fallbackView, withoutDead, state, depleted, 0);
    expect(fallbackView.patchSlot).toBe('farm-construction');
    expect(fallbackView.patch!.visible).toBe(true);
    expectVerticesOnGround(fallbackView.patch!, state);
    expect(patchTints(fallbackView.patch!)).toEqual([FALLOW_FARM_FALLBACK_TINT]);

    const enemy = farmEntity(2, 15.5, 60.5, 99);
    const enemyView = createEntityView(assets, enemy);
    updateEntityView(enemyView, assets, state, enemy, 0);
    expectVerticesOnGround(enemyView.patch!, state);
    expect(patchTints(enemyView.patch!)).toEqual([0xffffff]);
    expect(enemyView.patch!.position.y).toBeCloseTo(worldToIso(14, 59).y, 10);
  });

  it.each(['classic', 'native'] as const)('drapes every solid and %s feather ring vertex onto the terrain', blends => {
    const state = terrainState();
    const assets = farmAssets({ blends });
    const entity = farmEntity(1, 18.5, 60.5);
    const view = createEntityView(assets, entity);
    updateEntityView(view, assets, state, entity, 0);
    const patch = view.patch!;
    expect(patch.geometry.getAttribute('position').count).toBe((blends === 'native' ? 25 : 21) * 6);
    expect((patch.material as THREE.MeshBasicMaterial).alphaMap).toBeTruthy();
    const atX = 17, atY = 59;
    const { vertices } = vertexPoints(patch);
    const ring = vertices.filter(vertex =>
      vertex.absX < atX || vertex.absX >= atX + 3 || vertex.absY < atY || vertex.absY >= atY + 3);
    expect(ring.length).toBeGreaterThan(0);
    expectVerticesOnGround(patch, state);
    // A ring corner outside the farm footprint still lands on the ground.
    const outside = ring[0];
    const expected = expectedGround(state, outside.absX, outside.absY);
    expect(outside.x).toBeCloseTo(expected.x, 4);
    expect(outside.y).toBeCloseTo(expected.y, 4);
  });

  it('keeps edge-of-board ring vertices in bounds and fractional previews on the ground surface', () => {
    const state = terrainState();
    const assets = farmAssets({ blends: 'native' });
    for (const [atX, atY] of [[0, 0], [WIDTH - 3, HEIGHT - 3]] as const) {
      const entity = farmEntity(1, atX + 1.5, atY + 1.5);
      const view = createEntityView(assets, entity);
      updateEntityView(view, assets, state, entity, 0);
      const patch = view.patch!;
      expect(patch).toBeDefined();
      expectVerticesOnGround(patch, state);
      for (const vertex of vertexPoints(patch).vertices) {
        expect(vertex.absX).toBeGreaterThanOrEqual(0);
        expect(vertex.absX).toBeLessThanOrEqual(WIDTH);
        expect(vertex.absY).toBeGreaterThanOrEqual(0);
        expect(vertex.absY).toBeLessThanOrEqual(HEIGHT);
        expect(Number.isFinite(vertex.x) && Number.isFinite(vertex.y)).toBe(true);
      }
    }
    // A fractional placement preview follows the interpolated ground at its origin.
    const preview = farmEntity(1, 15.25, 60.25);
    const view = createEntityView(assets, preview);
    updateEntityView(view, assets, state, preview, 0);
    const patch = view.patch!;
    const at = { x: preview.position.x - 1.5, y: preview.position.y - 1.5 };
    expect(patch.position.x).toBeCloseTo(worldToIso(at.x, at.y).x, 10);
    expect(patch.position.y).toBeCloseTo(worldToIso(at.x, at.y).y, 10);
    expect(patch.position.z).toBe(0);
    let max = 0;
    for (const vertex of vertexPoints(patch).vertices) {
      expect(Number.isFinite(vertex.x) && Number.isFinite(vertex.y)).toBe(true);
      const expected = elevatedWorldToIso(state, vertex.exactX, vertex.exactY);
      max = Math.max(max, Math.hypot(vertex.x - expected.x, vertex.y - expected.y));
    }
    expect(max, `fractional preview max vertex-to-ground error ${max.toFixed(3)} px`).toBeLessThan(0.01);
  });

  it('keeps no-state and non-farm patches flat, including a stateful sloped non-farm', () => {
    const assets = farmAssets();
    const patch = createTerrainPatch(assets, 'farm', 1.5, { x: 2, y: 2 })!;
    const positions = patch.geometry.getAttribute('position');
    const uvs = patch.geometry.getAttribute('uv');
    expect(positions.count).toBe(9 * 6);
    for (let i = 0; i < positions.count; i++) {
      const px = Math.round(uvs.getX(i) * FARM_TILES_PER_SPAN) - 2;
      const py = Math.round(uvs.getY(i) * FARM_TILES_PER_SPAN) - 2;
      const expected = worldToIso(px, py);
      expect(positions.getX(i)).toBeCloseTo(expected.x, 4);
      expect(positions.getY(i)).toBeCloseTo(expected.y, 4);
      expect(positions.getZ(i)).toBe(0);
    }
    const flatNonFarm = createTerrainPatch(assets, 'ground', 1, { x: 14, y: 59 })!;
    expect(flatNonFarm).toBeDefined();
    expect(flatNonFarm.geometry.getAttribute('position').count).toBe(4 * 6);
    const state = terrainState();
    // The chosen non-farm 2x2 patch really crosses a slope (corner at 14,60 rises 6 px).
    expect(expectedGround(state, 14, 60).y).not.toBeCloseTo(worldToIso(14, 60).y, 3);
    const statefulNonFarm = createTerrainPatch(assets, 'ground', 1, { x: 14, y: 59 }, state)!;
    expect(statefulNonFarm).toBeDefined();
    const flatPos = flatNonFarm.geometry.getAttribute('position');
    const statePos = statefulNonFarm.geometry.getAttribute('position');
    expect(statePos.count).toBe(flatPos.count);
    for (let i = 0; i < flatPos.count; i++) {
      expect(statePos.getX(i)).toBe(flatPos.getX(i));
      expect(statePos.getY(i)).toBe(flatPos.getY(i));
      expect(statePos.getZ(i)).toBe(0);
    }
  });

  it('invalidates cached farm patches when local elevation or receiving terrain changes and styles multi-material ghost patches', () => {
    const state = terrainState();
    const assets = farmAssets({ blends: 'classic' });
    // Add a second receiving terrain family (road: blendType 5 -> blendModeFor(5, 1) = 6 != family 3)
    const roadTex = new THREE.DataTexture(new Uint8Array(4 * 4 * 4).fill(200), 4, 4);
    roadTex.needsUpdate = true;
    assets.textures.set('g_road', roadTex);
    assets.terrain.road = {
      terrainId: 24, blendType: 5, image: 'g_road', texture: 'g_road', name: 'g_road',
      blendPriority: 120, dimensions: [3, 3], minimapColor: [168, 125, 78],
    };

    const entity = farmEntity(1, 18.5, 60.5);
    const view = createEntityView(assets, entity);
    updateEntityView(view, assets, state, entity, 0);
    const initialPatch = view.patch!;
    expectVerticesOnGround(initialPatch, state);

    // Steady-state frame keeps the exact cached patch mesh.
    updateEntityView(view, assets, state, entity, 0.1);
    expect(view.patch).toBe(initialPatch);

    // Mutating local elevation under the farm invalidates the cache and re-drapes vertices to the new slope.
    state.elevation![60 * WIDTH + 18] = 3;
    updateEntityView(view, assets, state, entity, 0.2);
    expect(view.patch).not.toBe(initialPatch);
    expectVerticesOnGround(view.patch!, state);

    // Placing a road tile in the farm's 1-tile feather ring produces a multi-material patch;
    // styleGhostPatch tints and sets opacity across every material group without throwing.
    const postSlopePatch = view.patch!;
    state.terrain[58 * WIDTH + 18] = 24;
    updateEntityView(view, assets, state, entity, 0.3);
    expect(view.patch).not.toBe(postSlopePatch);
    expect(Array.isArray(view.patch!.material)).toBe(true);

    styleGhostPatch(view.patch!, 0x7fff9e, 0.55, 5950);
    expect(view.patch!.renderOrder).toBe(5950);
    const mats = view.patch!.material as THREE.MeshBasicMaterial[];
    expect(mats.length).toBeGreaterThan(1);
    for (const mat of mats) {
      expect(mat.opacity).toBeCloseTo(0.55, 5);
      expect(mat.color.getHex()).toBe(0x7fff9e);
    }
  });
});
