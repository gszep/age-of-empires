import * as THREE from 'three/webgpu';
import { describe, expect, it } from 'vitest';
import { TILE_H, TILE_W, worldToIso } from './iso';
import { FARM_TILES_PER_SPAN, FOG_EDGE_INNER, FOG_EDGE_OUTER, FOG_EXPLORED, FOG_UNSEEN, SELECTION_OUTLINE_WIDTH, SELECTION_RING_SCALE, SHALLOWS_WETNESS, SHORE_EDGE_INNER, SHORE_EDGE_OUTER, SHROUD_COLOR, SHROUD_COLOR_HEX, blendInfluences, blendMasksFor, blendModeFor, createBattlefieldScene, createFog, fogAlpha, createFootprint, createGround, createSelectionOutline, createSelectionRing, createTerrainPatch, insetConvex, landCrossingWeight, resolveSelectionMarker, shoreWaterAlpha, updateSelectionOutline, updateSelectionRing } from './world';
import { TERRAIN_BEACH, TERRAIN_SHALLOWS, TERRAIN_WATER } from '../sim/mapgen';
import { Minimap } from './minimap';
import { MINIMAP_UNEXPLORED } from './minimap';
import { createGame } from '../sim/game';
import { checksumState } from '../sim/checksum';
import { maskU, nativeMaskLayout, type ContentAssets } from './assets';
import { visibilityFor } from '../sim/army-teams';

/** Perpendicular distance from a point to the infinite line through a and b. */
const lineDistance = (
  point: { x: number; y: number }, a: { x: number; y: number }, b: { x: number; y: number },
): number => Math.abs((b.x - a.x) * (a.y - point.y) - (a.x - point.x) * (b.y - a.y))
  / Math.hypot(b.x - a.x, b.y - a.y);

const diamond = (hx: number, hy: number) => [
  worldToIso(-hx, -hy), worldToIso(hx, -hy), worldToIso(hx, hy), worldToIso(-hx, hy),
];

describe('insetConvex', () => {
  it('keeps a constant band width on the squashed iso diamond', () => {
    // The iso projection halves the vertical axis, so a naive scale toward the
    // centre would make the band thinner on the steep edges than the flat.
    const outer = diamond(1.5, 1.5);
    const inner = insetConvex(outer, 3);
    for (let edge = 0; edge < 4; edge++) {
      const a = outer[edge];
      const b = outer[(edge + 1) % 4];
      expect(lineDistance(inner[edge], a, b)).toBeCloseTo(3, 5);
      expect(lineDistance(inner[(edge + 1) % 4], a, b)).toBeCloseTo(3, 5);
    }
  });

  it('moves every corner inward, including on a gate-thin box', () => {
    const outer = diamond(2, 0.5);
    const inner = insetConvex(outer, 2.5);
    for (let index = 0; index < 4; index++) {
      expect(Math.hypot(inner[index].x, inner[index].y))
        .toBeLessThan(Math.hypot(outer[index].x, outer[index].y));
    }
  });
});

describe('updateSelectionOutline', () => {
  // The geometry stores Float32, so compare to pixel precision.
  const expectCorner = (mesh: THREE.Mesh, vertex: number, world: { x: number; y: number }) => {
    const positions = mesh.geometry.getAttribute('position');
    const iso = worldToIso(world.x, world.y);
    expect(positions.getX(vertex)).toBeCloseTo(iso.x, 3);
    expect(positions.getY(vertex)).toBeCloseTo(iso.y, 3);
  };

  it('lays the band on the outline box iso diamond', () => {
    const mesh = createSelectionOutline(0xffffff);
    updateSelectionOutline(mesh, { x: 1.6, y: 1.6 });
    // First triangle starts at the box's north corner, in iso pixels.
    expectCorner(mesh, 0, { x: -1.6, y: -1.6 });
    expectCorner(mesh, 1, { x: 1.6, y: -1.6 });
  });

  it('reshapes when a pooled mesh is handed a different building', () => {
    const mesh = createSelectionOutline(0xffffff);
    updateSelectionOutline(mesh, { x: 1.6, y: 1.6 });
    updateSelectionOutline(mesh, { x: 2, y: 0.5 });
    expectCorner(mesh, 0, { x: -2, y: -0.5 });
  });
});

describe('resolveSelectionMarker', () => {
  it('uses imported outline radii for round units rather than collision radius or a 0.4 floor', () => {
    const villager = resolveSelectionMarker(
      { kind: 'villager', dead: false, radius: 0.2 },
      { shape: 'round', outline: [0.2, 0.2] },
    );
    const sheep = resolveSelectionMarker(
      { kind: 'sheep', dead: false, radius: 0.3 },
      { shape: 'round', outline: [0.3, 0.3] },
    );
    const scout = resolveSelectionMarker(
      { kind: 'scout-cavalry', dead: false, radius: 0.25 },
      { shape: 'round', outline: [0.4, 0.4] },
    );
    const ram = resolveSelectionMarker(
      { kind: 'battering-ram', dead: false, radius: 0.45 },
      { shape: 'round', outline: [0.8, 0.8] },
    );
    expect(villager).toEqual({ shape: 'round', half: { x: 0.2, y: 0.2 } });
    expect(sheep).toEqual({ shape: 'round', half: { x: 0.3, y: 0.3 } });
    expect(scout).toEqual({ shape: 'round', half: { x: 0.4, y: 0.4 } });
    expect(ram).toEqual({ shape: 'round', half: { x: 0.8, y: 0.8 } });
    expect(scout.half.x / villager.half.x).toBeCloseTo(2, 6);
    expect(ram.half.x / scout.half.x).toBeCloseTo(2, 6);
    expect(sheep.half.x / villager.half.x).toBeCloseTo(1.5, 6);
  });

  it('falls back to entity.radius without a 0.4 floor when no imported selection exists', () => {
    expect(resolveSelectionMarker({ kind: 'villager', dead: false, radius: 0.2 }))
      .toEqual({ shape: 'round', half: { x: 0.2, y: 0.2 } });
    expect(resolveSelectionMarker({ kind: 'scout-cavalry', dead: false, radius: 0.25 }))
      .toEqual({ shape: 'round', half: { x: 0.25, y: 0.25 } });
    expect(resolveSelectionMarker({ kind: 'house', dead: false, radius: 1, footprint: { x: 1, y: 1 } }))
      .toEqual({ shape: 'square', half: { x: 1, y: 1 } });
    expect(resolveSelectionMarker({ kind: 'resource', dead: false, radius: 0.5 }))
      .toEqual({ shape: 'square', half: { x: 0.5, y: 0.5 } });
  });

  it('keeps dead carcass selection overrides and non-square gate outlines', () => {
    const boarSelection = {
      shape: 'round' as const,
      outline: [0.5, 0.5] as [number, number],
      dead: { shape: 'square' as const, outline: [0.5, 0.5] as [number, number] },
    };
    expect(resolveSelectionMarker({ kind: 'boar', dead: false, radius: 0.5 }, boarSelection))
      .toEqual({ shape: 'round', half: { x: 0.5, y: 0.5 } });
    expect(resolveSelectionMarker({ kind: 'boar', dead: true, radius: 0.5 }, boarSelection))
      .toEqual({ shape: 'square', half: { x: 0.5, y: 0.5 } });
    expect(resolveSelectionMarker(
      { kind: 'sheep', dead: true, radius: 0.3 },
      { shape: 'round', outline: [0.3, 0.3] },
    )).toEqual({ shape: 'round', half: { x: 0.3, y: 0.3 } });
    expect(resolveSelectionMarker(
      { kind: 'palisade-gate', dead: false, radius: 1, footprint: { x: 1, y: 0.5 } },
      { shape: 'square', outline: [1, 0.5] },
    )).toEqual({ shape: 'square', half: { x: 1, y: 0.5 } });
  });
});

describe('updateSelectionRing', () => {
  const ringExtents = (mesh: THREE.Mesh) => {
    const positions = mesh.geometry.getAttribute('position');
    let maxX = 0;
    let maxY = 0;
    for (let index = 0; index < positions.count; index++) {
      maxX = Math.max(maxX, Math.abs(positions.getX(index)));
      maxY = Math.max(maxY, Math.abs(positions.getY(index)));
    }
    return { rx: maxX, ry: maxY };
  };

  it('builds exact 2:1 iso ellipse outer semi-axes and constant band width across unit sizes', () => {
    const mesh = createSelectionRing(0xf5f0dc);
    const material = mesh.material as THREE.MeshBasicMaterial;
    expect(material.side).toBe(THREE.DoubleSide);
    expect(material.depthTest).toBe(false);
    expect(material.depthWrite).toBe(false);
    expect(material.transparent).toBe(true);

    const diameters: Record<number, { rx: number; ry: number }> = {};
    for (const radius of [0.2, 0.3, 0.4, 0.8]) {
      updateSelectionRing(mesh, radius);
      const expectedRx = radius * TILE_W * SELECTION_RING_SCALE;
      const expectedRy = expectedRx * (TILE_H / TILE_W);
      const extents = ringExtents(mesh);
      expect(extents.rx).toBeCloseTo(expectedRx, 3);
      expect(extents.ry).toBeCloseTo(expectedRy, 3);
      diameters[radius] = extents;

      const positions = mesh.geometry.getAttribute('position');
      const segments = positions.count / 6;
      for (let segment = 0; segment < segments; segment++) {
        const base = segment * 6;
        const o0 = { x: positions.getX(base), y: positions.getY(base) };
        const o1 = { x: positions.getX(base + 1), y: positions.getY(base + 1) };
        const i1 = { x: positions.getX(base + 2), y: positions.getY(base + 2) };
        const i0 = { x: positions.getX(base + 5), y: positions.getY(base + 5) };
        // Constant perpendicular band width on every segment, including villager (0.2).
        expect(lineDistance(i0, o0, o1)).toBeCloseTo(SELECTION_OUTLINE_WIDTH, 3);
        expect(lineDistance(i1, o0, o1)).toBeCloseTo(SELECTION_OUTLINE_WIDTH, 3);
        // Inner vertices stay strictly inside the outer ellipse with positive radius.
        expect(Math.hypot(i0.x, i0.y)).toBeGreaterThan(0);
        expect(Math.hypot(i0.x, i0.y)).toBeLessThan(Math.hypot(o0.x, o0.y));
        expect((i0.x / expectedRx) ** 2 + (i0.y / expectedRy) ** 2).toBeLessThan(1);
        // Both triangles in every segment are wound counter-clockwise.
        const area1 = (o1.x - o0.x) * (i1.y - o0.y) - (o1.y - o0.y) * (i1.x - o0.x);
        const area2 = (i1.x - o0.x) * (i0.y - o0.y) - (i1.y - o0.y) * (i0.x - o0.x);
        expect(area1).toBeGreaterThan(0);
        expect(area2).toBeGreaterThan(0);
      }
    }
    expect(diameters[0.4].rx / diameters[0.2].rx).toBeCloseTo(2, 5);
    expect(diameters[0.8].rx / diameters[0.4].rx).toBeCloseTo(2, 5);
    expect(diameters[0.3].rx / diameters[0.2].rx).toBeCloseTo(1.5, 5);
  });

  it('clamps band width safely on tiny or degenerate radii without inverting triangles', () => {
    const mesh = createSelectionRing(0xffffff);
    for (const radius of [0, -1, Number.NaN, 0.05, 0.1]) {
      updateSelectionRing(mesh, radius);
      const extents = ringExtents(mesh);
      expect(extents.rx).toBeGreaterThan(0);
      expect(extents.ry).toBeCloseTo(extents.rx * (TILE_H / TILE_W), 3);
      const positions = mesh.geometry.getAttribute('position');
      for (let tri = 0; tri < positions.count; tri += 3) {
        const ax = positions.getX(tri), ay = positions.getY(tri);
        const bx = positions.getX(tri + 1), by = positions.getY(tri + 1);
        const cx = positions.getX(tri + 2), cy = positions.getY(tri + 2);
        expect((bx - ax) * (cy - ay) - (by - ay) * (cx - ax)).toBeGreaterThan(0);
      }
      for (let segment = 0; segment < positions.count / 6; segment++) {
        const base = segment * 6;
        const ox = positions.getX(base), oy = positions.getY(base);
        const ix = positions.getX(base + 5), iy = positions.getY(base + 5);
        expect(Math.hypot(ix, iy)).toBeGreaterThan(0);
        expect(Math.hypot(ix, iy)).toBeLessThan(Math.hypot(ox, oy));
      }
    }
  });

  it('reshapes when a pooled ring moves between scout and villager and skips redundant updates', () => {
    const mesh = createSelectionRing(0xffffff);
    const positions = mesh.geometry.getAttribute('position') as THREE.BufferAttribute;
    updateSelectionRing(mesh, 0.4);
    expect(ringExtents(mesh).rx).toBeCloseTo(0.4 * TILE_W * SELECTION_RING_SCALE, 3);
    const scoutVersion = positions.version;
    updateSelectionRing(mesh, 0.4);
    expect(positions.version).toBe(scoutVersion);

    updateSelectionRing(mesh, 0.2);
    expect(ringExtents(mesh).rx).toBeCloseTo(0.2 * TILE_W * SELECTION_RING_SCALE, 3);
    expect(positions.version).toBeGreaterThan(scoutVersion);
    expect(mesh.geometry.boundingSphere?.radius).toBeCloseTo(0.2 * TILE_W * SELECTION_RING_SCALE, 2);

    updateSelectionRing(mesh, 0.4);
    expect(ringExtents(mesh).rx).toBeCloseTo(0.4 * TILE_W * SELECTION_RING_SCALE, 3);
    expect(mesh.geometry.boundingSphere?.radius).toBeCloseTo(0.4 * TILE_W * SELECTION_RING_SCALE, 2);
  });
});


/**
 * Everything that lies flat on the ground is wound the same way. Under the
 * mirrored projection it was the wrong way round -- a tile quad listed from
 * the north corner came out clockwise and back-facing under the default
 * `FrontSide`; the ground and the footprint set `DoubleSide` and drew, the
 * farm's terrain patch did not, and every farm was invisible (issue #2)
 * with nothing logged and no test failing. With AoE2's own handedness the
 * same listing winds counter-clockwise, and the class still sets
 * `DoubleSide` so that nothing hangs on the winding. This asserts the whole
 * class, and that the winding is what it is said to be.
 */
describe('meshes that lie on the ground', () => {
  /** Signed area of the first triangle; negative is clockwise in scene space. */
  const winding = (mesh: THREE.Mesh): number => {
    const position = mesh.geometry.getAttribute('position');
    const [ax, ay] = [position.getX(0), position.getY(0)];
    const [bx, by] = [position.getX(1), position.getY(1)];
    const [cx, cy] = [position.getX(2), position.getY(2)];
    return (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
  };

  const groundAssets = (): ContentAssets => {
    const textures = new Map<string, THREE.Texture>();
    const slot = (name: string, image: string, id: number) => {
      const texture = new THREE.DataTexture(new Uint8Array(4 * 4 * 4), 4, 4);
      texture.needsUpdate = true;
      textures.set(image, texture);
      return { name, terrainId: id, texture: name, image, dimensions: [6, 6] as [number, number],
        // Priority decides which of two meeting terrains is painted over the
        // other; grass (111) and forest (96) are the DAT's own numbers.
        blendPriority: id === 0 ? 111 : id === 10 ? 96 : 100,
        blendType: 0,
        minimapColor: [160, 159, 158] as [number, number, number] };
    };
    return {
      entities: {},
      terrain: {
        ground: slot('Grass', 'terrain/g_grs.png', 0),
        // The DAT's own differing dimensions for the two farm sheets, which is
        // the thing the farm scale must not be read from.
        farm: { ...slot('Farm1', 'terrain/g_fm1.png', 7), blendType: 1, dimensions: [6, 6] as [number, number] },
        'farm-construction': { ...slot('Farm Cnst1', 'terrain/g_fc1.png', 29), blendType: 1, dimensions: [3, 3] as [number, number] },
      },
      textures,
      playerRamps: new Map(),
      blends: {
        tile: [97, 49] as [number, number],
        modes: [new THREE.DataTexture(new Uint8Array(4), 1, 1)],
        // The four groups blendomatic's masks measure out to.
        edges: { '+x': [8, 9, 10, 11], '+y': [0, 1, 2, 3], '-x': [4, 5, 6, 7], '-y': [12, 13, 14, 15] },
        // Thirty-one owned masks and the solid column past them, each with
        // two pixels of gutter either side.
        masksPerMode: 32,
        gutter: 2,
        solid: 31,
      },
    } as unknown as ContentAssets;
  };

  it('gives surveyed water and roads their own terrain meshes', () => {
    const state = createGame(11);
    state.terrain[0] = 1;
    state.terrain[1] = 24;
    const ground = createGround(state);
    const water = ground.getObjectByName('terrain-water') as THREE.Mesh;
    const road = ground.getObjectByName('terrain-road') as THREE.Mesh;
    expect((water.material as THREE.MeshBasicMaterial).color.getHex()).toBe(0x4f91bd);
    expect((road.material as THREE.MeshBasicMaterial).color.getHex()).toBe(0xb18a58);
  });

  it('raises a surveyed hill while keeping neighbouring tile edges joined', () => {
    const state = createGame(11);
    state.elevation.fill(0);
    state.elevation[0] = 4;
    // One ground everywhere, so this stays a test about elevation: a board
    // dressed in a biome puts tile 0 in whichever terrain the roll dealt.
    state.terrain.fill(0);
    const ground = createGround(state);
    const mesh = ground.getObjectByName('terrain-ground') as THREE.Mesh;
    const positions = mesh.geometry.getAttribute('position');
    expect(positions.getY(0)).toBeGreaterThan(0);
    // East corner of tile 0 is shared with west-side tiles through one averaged
    // vertex height rather than each tile inventing its own cliff edge.
    expect(positions.getY(1)).toBeGreaterThan(worldToIso(1, 0).y);
    const colors = mesh.geometry.getAttribute('color');
    const shades = Array.from({ length: colors.count }, (_, index) => colors.getX(index));
    expect(Math.max(...shades) - Math.min(...shades)).toBeGreaterThan(0.1);
    expect((mesh.material as THREE.MeshBasicMaterial).vertexColors).toBe(true);
  });

  it('never leaves a clockwise ground quad on the culled side', () => {
    const assets = groundAssets();
    const ground = createGround(createGame(11), assets);
    const ring = createSelectionRing(0xffffff);
    updateSelectionRing(ring, 0.2);
    const outline = createSelectionOutline(0xffffff);
    updateSelectionOutline(outline, { x: 1.5, y: 1.5 });
    const meshes: [string, THREE.Mesh][] = [
      ['ground', ground.children[0] as THREE.Mesh],
      ['farm patch', createTerrainPatch(assets, 'farm', 1.5)!],
      ['footprint', createFootprint(1.5)],
      ['selection outline', outline],
      ['selection ring', ring],
    ];
    for (const [name, mesh] of meshes) {
      expect(mesh, `${name} was not built`).toBeDefined();
      if (winding(mesh) >= 0) continue; // counter-clockwise: FrontSide is fine
      const material = mesh.material as THREE.Material;
      expect(material.side, `${name} is wound clockwise and would be culled`)
        .not.toBe(THREE.FrontSide);
    }
  });

  it('lights both screen-right hill faces and shades both left faces at equal altitude', () => {
    const state = createGame(160);
    state.width = state.height = 16;
    state.terrain = new Array(256).fill(0);
    state.elevation = state.terrain.map((_, i) => Math.max(0,
      6 - Math.max(Math.abs(i % 16 + 0.5 - 8), Math.abs(Math.floor(i / 16) + 0.5 - 8))));
    const before = checksumState(state);
    for (const assets of [undefined, groundAssets()]) {
      const ground = createGround(state, assets);
      const mesh = ground.getObjectByName('terrain-ground') as THREE.Mesh;
      const color = mesh.geometry.getAttribute('color');
      const position = mesh.geometry.getAttribute('position');
      const uv = mesh.geometry.getAttribute('uv');
      const shade = (x: number, y: number) => {
        const index = (y * 16 + x) * 6; // north vertex of the requested tile
        const iso = worldToIso(x, y);
        expect(position.getX(index)).toBe(iso.x);
        expect(position.getY(index)).toBe(iso.y + 48); // all four vertices at level 2
        expect(uv.getX(index)).toBeCloseTo(x / (assets ? 6 : 1));
        expect(uv.getY(index)).toBeCloseTo(y / (assets ? 6 : 1));
        return color.getX(index);
      };
      const upperRight = shade(4, 8), lowerRight = shade(8, 12);
      const lowerLeft = shade(12, 8), upperLeft = shade(8, 4);
      expect(lowerRight).toBeGreaterThan(lowerLeft);
      expect(upperRight).toBeGreaterThan(upperLeft);
      expect(upperRight).toBeCloseTo(lowerRight);
      expect(upperLeft).toBeCloseTo(lowerLeft);
      mesh.geometry.dispose();
      (mesh.material as THREE.Material).dispose();
    }
    expect(checksumState(state)).toBe(before);
  });

  it('gives terrain blend vertices the same hillshade as the ground underneath', () => {
    const state = createGame(160);
    state.width = state.height = 16;
    state.terrain = Array.from({ length: 256 }, (_, i) => (i % 16 + Math.floor(i / 16)) % 2 ? 7 : 0);
    state.elevation = state.terrain.map((_, i) => Math.max(0,
      6 - Math.max(Math.abs(i % 16 + 0.5 - 8), Math.abs(Math.floor(i / 16) + 0.5 - 8))));
    const ground = createGround(state, groundAssets());
    const shades = new Map<string, number>();
    const meshes = ground.children as THREE.Mesh[];
    for (const mesh of meshes.filter(m => m.name.startsWith('terrain-'))) {
      const p = mesh.geometry.getAttribute('position'), c = mesh.geometry.getAttribute('color');
      for (let i = 0; i < p.count; i++) shades.set(`${p.getX(i)},${p.getY(i)}`, c.getX(i));
    }
    const blends = meshes.filter(m => m.name.startsWith('blend-'));
    expect(blends.length).toBeGreaterThan(0);
    for (const mesh of blends) {
      const p = mesh.geometry.getAttribute('position'), c = mesh.geometry.getAttribute('color');
      for (let i = 0; i < p.count; i++) expect(c.getX(i)).toBe(shades.get(`${p.getX(i)},${p.getY(i)}`));
    }
    for (const mesh of meshes) {
      mesh.geometry.dispose();
      (mesh.material as THREE.Material).dispose();
    }
  });

  it.each([64, 96])('uses %i-pixel DE shore UVs and preserves classic UVs for old imports', size => {
    const state = createGame(148);
    state.width = state.height = 2;
    state.terrain = [0, 1, 0, 1];
    state.elevation = [0, 0, 0, 0];
    const before = checksumState(state);
    const assets = groundAssets();
    assets.terrain.water = { ...assets.terrain.ground, terrainId: 1, blendType: 3, blendPriority: 200 };
    assets.blends!.native = { tile: [64, 64], gutter: 2, masksPerMode: 32,
      ...(size === 96 ? { tiles: { 1: [96, 96] as [number, number] } } : {}),
      modes: { 1: new THREE.DataTexture(new Uint8Array(4), 1, 1) } };
    const native = createGround(state, assets).getObjectByName('blend-water') as THREE.Mesh;
    const uv = native.geometry.getAttribute('uv1');
    // Tile (0,0) has water across +x: mask 8. Square TL/TR/BR/BL maps
    // to north/west/south/east in the projected world, with PNG v inverted.
    const layout = nativeMaskLayout(assets.blends!, 1)!;
    expect(layout.tile).toEqual([size, size]);
    expect(uv.getX(0)).toBeCloseTo(maskU(layout, 8, 0), 7);
    expect(uv.getX(1)).toBeCloseTo(maskU(layout, 8, 1), 7);
    expect(uv.getY(0)).toBe(1);
    expect(uv.getY(1)).toBe(1);
    expect(uv.getY(2)).toBe(0);
    delete assets.blends!.native;
    const classic = createGround(state, assets).getObjectByName('blend-water') as THREE.Mesh;
    const oldUv = classic.geometry.getAttribute('uv1');
    expect(oldUv.getX(0)).toBeCloseTo(maskU(assets.blends!, 8, 0.5));
    expect(oldUv.getX(1)).toBeCloseTo(maskU(assets.blends!, 8, 0));
    expect(oldUv.getY(1)).toBe(0.5);
    expect(native.geometry.getAttribute('position').array).toEqual(classic.geometry.getAttribute('position').array);
    expect(native.geometry.getAttribute('uv').array).toEqual(classic.geometry.getAttribute('uv').array);
    expect(checksumState(state)).toBe(before);
  });

  it('gives a farm the reference\'s own furrow scale, whatever the sheet says', () => {
    // Issue #22: too many rows. `terrain_dimensions` is 6x6 for the grown farm
    // and 3x3 for the one being built, and both sheets carry the same forty
    // furrows across their span -- so reading it as tiles-per-span drew the
    // grown farm at 3/6 of the span (twenty furrows) and the one under
    // construction at 3/3 (forty), halving the pitch the moment it completed.
    // The owner of the reference reports about twelve furrows across a farm,
    // which over three tiles against forty per span is ten tiles to the span.
    // No masks, so the patch is the farm's own tiles with no fading ring
    // around them: this is a test about the furrow scale, not the edge.
    const assets = { ...groundAssets(), blends: undefined } as unknown as ContentAssets;
    const uvSpan = (slot: string) => {
      const uv = createTerrainPatch(assets, slot, 1.5)!.geometry.getAttribute('uv');
      const us = Array.from({ length: uv.count }, (_, i) => uv.getX(i));
      return Math.max(...us) - Math.min(...us);
    };
    // Three tiles of a ten-tile span, so forty furrows to the span show twelve.
    expect(uvSpan('farm')).toBeCloseTo(3 / FARM_TILES_PER_SPAN, 6);
    expect(40 * uvSpan('farm')).toBeCloseTo(12, 6);
    // And the ground does not change pitch when the crop comes up.
    expect(uvSpan('farm-construction')).toBeCloseTo(uvSpan('farm'), 6);
  });

  it.each([[0, 2], [1, 3], [7, 4], [6, 5], [5, 6]])('uses native land type %i / family %i and falls back per missing family', (type, mode) => {
    const state = createGame(116);
    state.width = state.height = 2;
    state.terrain = [0, 7, 0, 7]; state.elevation = [0, 0, 0, 0];
    const before = checksumState(state), assets = groundAssets();
    assets.terrain.farm.blendType = type; assets.terrain.farm.blendPriority = 200;
    assets.blends!.native = { tile: [64, 64], gutter: 2, masksPerMode: 32,
      modes: { [mode]: new THREE.DataTexture(new Uint8Array(4), 1, 1) } };
    const native = createGround(state, assets).getObjectByName('blend-farm') as THREE.Mesh;
    const uv = native.geometry.getAttribute('uv1');
    const nativeLayout = nativeMaskLayout(assets.blends!, mode)!;
    expect(uv.getX(0)).toBeCloseTo(maskU(nativeLayout, 8, 0));
    expect(uv.getX(1)).toBeCloseTo(maskU(nativeLayout, 8, 1));
    expect(uv.getY(1)).toBe(1);
    delete assets.blends!.native.modes[mode]; // partial old manifest, not only total absence
    const classic = createGround(state, assets).getObjectByName('blend-farm') as THREE.Mesh;
    expect(classic.geometry.getAttribute('uv1').getY(1)).toBe(0.5);
    expect(classic.geometry.getAttribute('position').array).toEqual(native.geometry.getAttribute('position').array);
    expect(checksumState(state)).toBe(before);
  });

  it.each(['farm', 'farm-construction'])('%s uses farmland shapes, native corner tiles and classic fallback', slot => {
    const assets = groundAssets();
    assets.blends!.modes = Array.from({ length: 8 }, () => new THREE.DataTexture(new Uint8Array(4), 1, 1));
    const farmland = new THREE.DataTexture(new Uint8Array(4), 1, 1);
    assets.blends!.native = { tile: [64, 64], gutter: 2, masksPerMode: 32, modes: { 3: farmland } };
    const patch = createTerrainPatch(assets, slot, 1.5, { x: 2, y: 2 })!;
    expect((patch.material as THREE.MeshBasicMaterial).alphaMap).toBe(farmland);
    expect(patch.geometry.getAttribute('position').count).toBe(25 * 6);
    expect(patch.geometry.getAttribute('uv1').getX(0)).toBeCloseTo(maskU(nativeMaskLayout(assets.blends!, 3)!, 17, 0));
    delete assets.blends!.native;
    const classic = createTerrainPatch(assets, slot, 1.5)!;
    expect(classic.geometry.getAttribute('position').count).toBe(21 * 6);
    expect((classic.material as THREE.MeshBasicMaterial).alphaMap).toBe(assets.blends!.modes[3]);
    expect((classic.material as THREE.MeshBasicMaterial).alphaMap).not.toBe(assets.blends!.modes[1]);
  });

  it('chooses farm ring families from the actual receiving terrain without changing state', () => {
    const state = createGame(116), assets = groundAssets();
    state.width = state.height = 8; state.terrain = new Array(64).fill(0); state.elevation = new Array(64).fill(0);
    state.terrain[3 * 8 + 1] = 24; // one road tile along the farm's left edge
    assets.terrain.road = { ...assets.terrain.ground, terrainId: 24, blendType: 5 };
    const farmland = new THREE.DataTexture(new Uint8Array(4), 1, 1), road = farmland.clone();
    assets.blends!.native = { tile: [64, 64], gutter: 2, masksPerMode: 32, modes: { 3: farmland, 6: road } };
    const before = checksumState(state);
    const patch = createTerrainPatch(assets, 'farm', 1.5, { x: 2, y: 2 }, state)!;
    const materials = patch.material as THREE.MeshBasicMaterial[];
    expect(materials.map(m => m.alphaMap)).toEqual([farmland, road]);
    expect(patch.geometry.groups.filter(g => g.materialIndex === 1).reduce((sum, g) => sum + g.count, 0)).toBe(6);
    expect(checksumState(state)).toBe(before);
  });

  it('samples a farm by where it stands, so two are not one picture twice', () => {
    // Every farm drew the identical corner of the sheet, bringing the
    // thirty-six authored frames down to one arrangement.
    const assets = { ...groundAssets(), blends: undefined } as unknown as ContentAssets;
    const first = createTerrainPatch(assets, 'farm', 1.5, { x: 9, y: 12 })!.geometry.getAttribute('uv');
    const second = createTerrainPatch(assets, 'farm', 1.5, { x: 21, y: 30 })!.geometry.getAttribute('uv');
    // The sheet lies as authored: u follows world x and v world y.
    expect(first.getX(0)).toBeCloseTo(9 / FARM_TILES_PER_SPAN, 6);
    expect(second.getX(0)).toBeCloseTo(21 / FARM_TILES_PER_SPAN, 6);
    const differs = Array.from({ length: first.count }, (_, i) =>
      Math.abs(first.getX(i) - second.getX(i)) > 1e-6 || Math.abs(first.getY(i) - second.getY(i)) > 1e-6);
    expect(differs.every(Boolean)).toBe(true);
    // Same ground, same picture: the patch is a function of where it stands.
    const again = createTerrainPatch(assets, 'farm', 1.5, { x: 9, y: 12 })!.geometry.getAttribute('uv');
    expect(again.getX(0)).toBeCloseTo(first.getX(0), 6);
  });

  it('ploughs the farm across the axis the reference ploughs', () => {
    // The furrows in `g_fm1` run along one world axis. Under the mirrored
    // projection the sheet had to be sampled a quarter turn round to plough
    // the way the reference does; with AoE2's own handedness it lies as
    // authored, u along world x and v along world y, and the same screen
    // diagonal comes out of it.
    const assets = { ...groundAssets(), blends: undefined } as unknown as ContentAssets;
    const uv = createTerrainPatch(assets, 'farm', 1.5, { x: 4, y: 7 })!.geometry.getAttribute('uv');
    // North corner of the patch: world (4,7) -> u from x, v from y.
    expect(uv.getX(0)).toBeCloseTo(4 / FARM_TILES_PER_SPAN, 6);
    expect(uv.getY(0)).toBeCloseTo(7 / FARM_TILES_PER_SPAN, 6);
    // Read the first triangle of the first tile straight off the mesh: its
    // three vertices are the tile corners (0,0), (1,0) and (1,1) in world
    // tiles. Stepping one tile along world x moves u and leaves v alone,
    // and along world y the other way about.
    const corner = (i: number) => ({ u: uv.getX(i), v: uv.getY(i) });
    const [origin, alongX, alongXY] = [corner(0), corner(1), corner(2)];
    expect(alongX.u).toBeCloseTo(origin.u + 1 / FARM_TILES_PER_SPAN, 6);
    expect(alongX.v).toBeCloseTo(origin.v, 6);
    expect(alongXY.u).toBeCloseTo(alongX.u, 6);
    expect(alongXY.v).toBeCloseTo(origin.v + 1 / FARM_TILES_PER_SPAN, 6);
    // Three tiles of a ten-tile span: twelve furrows across the farm.
    const us = Array.from({ length: uv.count }, (_, i) => uv.getX(i));
    expect(Math.max(...us) - Math.min(...us)).toBeCloseTo(3 / FARM_TILES_PER_SPAN, 6);
  });

  it('writes each tile into the visibility texture as seen-now and ever-seen', () => {
    // The fog's shape is the GPU sampling this texture bilinearly, so what
    // the update has to get right is one texel per tile with the two flags
    // in the two channels it filters.
    const state = createGame(11);
    const visibility = visibilityFor(state, 1);
    visibility.visible.fill(0);
    visibility.explored.fill(0);
    const at = (x: number, y: number) => y * state.width + x;
    visibility.explored[at(5, 5)] = 1;
    visibility.visible[at(5, 5)] = 1;
    visibility.explored[at(6, 5)] = 1;
    const fog = createFog(state);
    fog.update(state);
    const flags = fog.texture.image.data as Uint8Array;
    expect(fog.texture.image.width).toBe(state.width);
    expect(fog.texture.image.height).toBe(state.height);
    expect(Array.from(flags.subarray(at(5, 5) * 2, at(5, 5) * 2 + 2))).toEqual([255, 255]);
    expect(Array.from(flags.subarray(at(6, 5) * 2, at(6, 5) * 2 + 2))).toEqual([0, 255]);
    expect(Array.from(flags.subarray(at(7, 5) * 2, at(7, 5) * 2 + 2))).toEqual([0, 0]);
    expect(fog.texture.magFilter).toBe(THREE.LinearFilter);
    expect(fog.texture.minFilter).toBe(THREE.LinearFilter);
    // An update after the tile is lost from sight has to reach the GPU:
    // `needsUpdate` is a setter that bumps the version the renderer compares.
    const uploaded = fog.texture.version;
    visibility.visible[at(5, 5)] = 0;
    fog.update(state);
    expect(flags[at(5, 5) * 2]).toBe(0);
    expect(fog.texture.version).toBe(uploaded + 1);
    // The corner of tile (x, y) samples at (x / width, y / height): halfway
    // between the texels of the tiles that meet there, so the sampler's
    // average is the corner's, and the map's edge clamps onto its own tiles.
    const uv = fog.mesh.geometry.getAttribute('uv') as THREE.BufferAttribute;
    const first = at(5, 5) * 6;
    expect(uv.getX(first)).toBeCloseTo(5 / state.width, 6);
    expect(uv.getY(first)).toBeCloseTo(5 / state.height, 6);
    expect(uv.getX(first + 2)).toBeCloseTo(6 / state.width, 6);
    expect(uv.getY(first + 2)).toBeCloseTo(6 / state.height, 6);
  });

  it('snaps the fog edge to a rounded contour rather than a tile-wide ramp', () => {
    // Issue #41. Bilinear sampling of the tile grid is a ramp one tile wide;
    // the edge is where that ramp is snapped. Along a straight run the
    // boundary between a seen tile and an unseen one reads 0.5 at the tile
    // edge, so that is where the fog turns over.
    expect(fogAlpha(1, 1)).toBeCloseTo(0, 6);
    expect(fogAlpha(0, 0)).toBeCloseTo(FOG_UNSEEN, 6);
    expect(fogAlpha(0, 1)).toBeCloseTo(FOG_EXPLORED, 6);
    expect(fogAlpha(0.5, 1)).toBeCloseTo(FOG_EXPLORED / 2, 6);
    expect(fogAlpha(0.5, 0.5)).toBeCloseTo((FOG_UNSEEN + FOG_EXPLORED / 2) / 2, 6);
    // The corner of a staircase: one seen tile of the four that meet there
    // samples a quarter, which is fully fogged, and three of four samples
    // three quarters, which is fully clear. That is the corner cut across --
    // the diamond's points shaved and its notches filled -- and it is what
    // makes a circle of tiles a circle.
    expect(fogAlpha(0.25, 1)).toBeCloseTo(FOG_EXPLORED, 6);
    expect(fogAlpha(0.75, 1)).toBeCloseTo(0, 6);
    // The transition is confined to the band around the midpoint, so it is
    // an edge and not a gradient: the whole ramp outside it is flat.
    expect(fogAlpha(FOG_EDGE_INNER, 1)).toBeCloseTo(FOG_EXPLORED, 6);
    expect(fogAlpha(FOG_EDGE_OUTER, 1)).toBeCloseTo(0, 6);
    expect(FOG_EDGE_OUTER - FOG_EDGE_INNER).toBeLessThan(0.5);
    expect(FOG_EDGE_INNER + FOG_EDGE_OUTER).toBeCloseTo(1, 6);
    // Monotone across the band, so nothing rings.
    let last = fogAlpha(0, 1);
    for (let t = 0.05; t <= 1; t += 0.05) {
      const next = fogAlpha(t, 1);
      expect(next).toBeLessThanOrEqual(last + 1e-9);
      last = next;
    }
  });

  it('fades a terrain into its lower-priority neighbour', () => {
    // Issue #42. A boundary used to stop at the tile edge. The higher
    // `blend_priority` terrain is now drawn over its neighbour through one of
    // blendomatic's own masks, in the mesh's second UV set.
    const state = createGame(11);
    state.terrain.fill(10);                       // forest, priority 96
    const at = (x: number, y: number) => y * state.width + x;
    state.terrain[at(5, 5)] = 0;                  // one tile of grass, priority 111
    const ground = createGround(state, groundAssets());
    const blend = ground.getObjectByName('blend-ground') as THREE.Mesh;
    expect(blend, 'grass should bleed into the forest around it').toBeDefined();
    // Four edge neighbours take an edge mask and four corner neighbours a
    // corner mask, one quad each: two triangles, three vertices.
    expect(blend.geometry.getAttribute('position').count).toBe(8 * 2 * 3);
    // The mask rides in uv1 while the terrain keeps uv.
    const uv1 = blend.geometry.getAttribute('uv1');
    expect(uv1).toBeDefined();
    const us = Array.from({ length: uv1.count }, (_, i) => uv1.getX(i));
    // Every mask column lies inside the atlas, and none spans the whole of
    // it: the eight quads use edge masks 0-15 and corner masks 16-19, so u
    // ranges over at most twenty of the thirty-two columns.
    expect(Math.min(...us)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...us)).toBeLessThanOrEqual(20 / 32 + 1e-6);
    // And a column's u never reaches the gutter between it and the next:
    // the seam sample that drew a dotted line of the terrain underneath
    // along every blended edge stays inside its own mask.
    const blends = groundAssets().blends!;
    const pitch = blends.tile[0] + 2 * blends.gutter;
    for (const u of us) {
      const within = (u * pitch * blends.masksPerMode) % pitch;
      expect(within).toBeGreaterThanOrEqual(blends.gutter - 1e-6);
      expect(within).toBeLessThanOrEqual(blends.gutter + blends.tile[0] + 1e-6);
    }
    const material = blend.material as THREE.MeshBasicNodeMaterial;
    expect(material.opacityNode).toBeTruthy();
    expect(material.transparent).toBe(true);
    // Above the ground it fades into, below anything standing on it.
    expect(blend.renderOrder).toBeGreaterThan(0);
  });

  it('gates a land crossing by both terrains\' overlay masks, and a shore by none', () => {
    // Issue #116. `TerrainBlend_ps` gates the layer by its terrain's
    // `overlay_mask_name` at the tile's own uv; between two land terrains
    // the lower one also reaches back over the higher's tile through its
    // mask, so the crossing is a band rather than a line along the tile.
    // Water keeps the plain shape: the reference's shore is a rim.
    const state = createGame(11);
    state.terrain.fill(10);                       // forest, priority 96
    const at = (x: number, y: number) => y * state.width + x;
    state.terrain[at(5, 5)] = 0;                  // grass, priority 111
    state.terrain[at(20, 20)] = 1;                // water, priority 166
    const assets = groundAssets();
    const more = { forest: [10, 96, 'masks/leaves.png'], water: [1, 166, 'masks/water.png'] } as const;
    for (const [key, [id, blendPriority, overlayMask]] of Object.entries(more)) {
      assets.textures.set(`terrain/${key}.png`, new THREE.Texture());
      assets.terrain[key] = {
        ...assets.terrain.ground, name: key, terrainId: id, image: `terrain/${key}.png`, blendPriority, overlayMask,
      };
    }
    assets.terrain.ground.overlayMask = 'masks/grass.png';
    for (const slot of Object.values(assets.terrain)) {
      if (slot.overlayMask) assets.textures.set(slot.overlayMask, new THREE.Texture());
    }
    const ground = createGround(state, assets);
    const names = ground.children.map(child => child.name);
    // Grass over the forest through its mask, and the forest back over the grass.
    expect(names).toContain('blend-ground');
    expect(names).toContain('blend-forest');
    // The grass tile sees forest on all eight sides: one mask, one quad.
    const forestBack = ground.getObjectByName('blend-forest') as THREE.Mesh;
    expect(forestBack.geometry.getAttribute('position').count).toBe(2 * 3);
    // Water over the forest keeps its shape alone: no forest reaches back
    // over the water tile.
    expect(names.filter(name => name === 'blend-forest')).toHaveLength(1);
    const water = ground.getObjectByName('blend-water') as THREE.Mesh;
    expect(water).toBeDefined();
    // The back pass is drawn under the forward one.
    expect(forestBack.renderOrder).toBeLessThan((ground.getObjectByName('blend-ground') as THREE.Mesh).renderOrder);
  });

  it('picks the reference\'s one mask for a whole neighbourhood', () => {
    // The engine looks at all eight neighbours and draws each higher
    // terrain through the mask for the configuration -- not one mask per
    // edge composited. Numbering is clockwise from the north tip: odd
    // indexes are edges, even are corners.
    const priority = (id: number) => ({ 0: 111, 10: 96, 1: 166 } as Record<number, number>)[id];
    const field = (ids: Partial<Record<string, number>>) =>
      (dx: number, dy: number) => ids[`${dx},${dy}`] ?? 10;
    // Grass across the south-east edge only (+y: +x runs down-left).
    let bits = blendInfluences(10, priority, field({ '0,1': 0 })).get(0)!;
    expect(bits).toBe(0b00001000);
    expect(blendMasksFor(bits, 0, 0)).toEqual([0]);
    expect(blendMasksFor(bits, 1, 0)).toEqual([1]);
    // The same neighbour's corner is covered by its edge and adds nothing.
    bits = blendInfluences(10, priority, field({ '0,1': 0, '-1,1': 0 })).get(0)!;
    expect(bits).toBe(0b00001000);
    // A corner alone is its own mask: the east tip is (-1, +1).
    bits = blendInfluences(10, priority, field({ '-1,1': 0 })).get(0)!;
    expect(bits).toBe(0b00000100);
    expect(blendMasksFor(bits, 0, 0)).toEqual([16]);
    // And across +x, the south-west edge, the south-west masks.
    expect(blendMasksFor(blendInfluences(10, priority, field({ '1,0': 0 })).get(0)!, 0, 0)).toEqual([8]);
    // Two edges, three, four: one mask each, from the table.
    expect(blendMasksFor(0b00100010, 0, 0)).toEqual([20]);
    expect(blendMasksFor(0b10100000, 0, 0)).toEqual([22]);
    expect(blendMasksFor(0b00101010, 0, 0)).toEqual([26]);
    expect(blendMasksFor(0b10101010, 0, 0)).toEqual([30]);
    // Surrounded by grass on every side: one mask, the surrounded one.
    const all: Record<string, number> = {};
    for (const dx of [-1, 0, 1]) for (const dy of [-1, 0, 1]) if (dx || dy) all[`${dx},${dy}`] = 0;
    bits = blendInfluences(10, priority, field(all)).get(0)!;
    expect(bits).toBe(0b10101010);
    // Two terrains out-rank the tile: both are listed, lowest priority first.
    const both = blendInfluences(10, priority, field({ '1,0': 0, '-1,0': 1 }));
    expect([...both.keys()]).toEqual([0, 1]);
    // Nothing out-ranks nothing, and a lower terrain is no influence.
    expect(blendInfluences(0, priority, field({ '1,0': 10 })).size).toBe(0);
    // The mode is looked up from the two blend types: grass on beach and
    // water on beach get different families of edge.
    expect(blendModeFor(2, 0)).toBe(2);
    expect(blendModeFor(2, 3)).toBe(1);
    expect(blendModeFor(0, 1)).toBe(3);
    expect(blendModeFor(3, 3)).toBe(0);
  });

  it('draws no blend where nothing out-ranks anything', () => {
    // One terrain everywhere, and a neighbour of equal priority, are both
    // edges with nothing to fade: the pass must not emit geometry for them.
    const state = createGame(11);
    state.terrain.fill(0);
    const flat = createGround(state, groundAssets());
    expect(flat.children.some(child => child.name.startsWith('blend-'))).toBe(false);
    // Forest beside forest is the same terrain; still nothing.
    state.terrain.fill(10);
    expect(createGround(state, groundAssets()).children
      .some(child => child.name.startsWith('blend-'))).toBe(false);
  });

  it('bleeds a farm into the ground around it', () => {
    // A farm out-ranks the ground it sits in (186 against grass's 111), so in
    // the reference it fades outward through the same masks a terrain edge
    // uses instead of stopping at its own footprint.
    const assets = groundAssets();
    const plain = { ...assets, blends: undefined } as unknown as ContentAssets;
    const bare = createTerrainPatch(plain, 'farm', 1.5, { x: 9, y: 12 })!;
    const fading = createTerrainPatch(assets, 'farm', 1.5, { x: 9, y: 12 })!;
    const quads = (mesh: THREE.Mesh) => mesh.geometry.getAttribute('position').count / 6;
    expect(quads(bare)).toBe(9);
    // Nine tiles of farm, plus the four sides of the ring; the four diagonal
    // tiles touch only at a corner and are left out.
    expect(quads(fading)).toBe(9 + 4 * 3);
    // The farm's own tiles stay solid and only the ring is masked, which is
    // what the extra column in the atlas is for.
    const uv1 = fading.geometry.getAttribute('uv1');
    const us = Array.from({ length: uv1.count }, (_, i) => uv1.getX(i));
    const solidVertices = us.filter(u => u >= maskU(assets.blends!, assets.blends!.solid, 0)).length;
    expect(solidVertices).toBe(9 * 6);
    expect((fading.material as THREE.MeshBasicMaterial).alphaMap).toBeTruthy();
    // And with no masks there is no ring and nothing to mask with.
    expect((bare.material as THREE.MeshBasicMaterial).alphaMap).toBeFalsy();
  });

  it('is wound counter-clockwise at all, so the check above is not vacuous', () => {
    // If the projection's handedness ever changes again this test fails
    // first, and the one above becomes a check of nothing rather than
    // silently passing.
    const ring = createSelectionRing(0xffffff);
    updateSelectionRing(ring, 0.2);
    expect(winding(createFootprint(1.5))).toBeGreaterThan(0);
    expect(winding(ring)).toBeGreaterThan(0);
  });

  it('matches the out-of-map scene background to unexplored shroud black (#403)', () => {
    expect(SHROUD_COLOR).toBe(0x000000);
    expect(SHROUD_COLOR_HEX).toBe('#000000');
    const scene = createBattlefieldScene();
    expect(scene.background).toBeInstanceOf(THREE.Color);
    expect((scene.background as THREE.Color).getHex()).toBe(SHROUD_COLOR);
    expect(`#${(scene.background as THREE.Color).getHexString()}`).toBe(SHROUD_COLOR_HEX);

    const fog = createFog(createGame(11));
    try {
      const material = fog.mesh.material as THREE.MeshBasicNodeMaterial;
      expect(material.color.getHex()).toBe(SHROUD_COLOR);
      expect(fogAlpha(0, 0)).toBe(FOG_UNSEEN);
      expect(FOG_UNSEEN).toBe(1);
    } finally {
      fog.mesh.geometry.dispose();
      (fog.mesh.material as THREE.Material).dispose();
      fog.dispose();
    }

    const shroudRgb = [(SHROUD_COLOR >> 16) & 0xff, (SHROUD_COLOR >> 8) & 0xff, SHROUD_COLOR & 0xff];
    expect([...MINIMAP_UNEXPLORED]).toEqual(shroudRgb);
  });

  it('matches byte-for-byte across 8-tile uniform spans, mixed spans, and odd board sizes while skipping unchanged uploads', () => {
    const state = createGame(11);
    state.width = 23;
    state.height = 19; // 437 tiles (odd size, exercises 8-tile chunks + 2-tile tail + odd tail)
    const size = state.width * state.height;
    state.terrain = new Array(size).fill(0);
    state.elevation = new Array(size).fill(0);
    const vis = visibilityFor(state, 1);
    vis.visible = new Array(size).fill(0);
    vis.explored = new Array(size).fill(0);

    // Uniform explored-unseen span (tiles 16..31)
    for (let i = 16; i < 32; i++) vis.explored[i] = 1;
    // Uniform fully-visible span (tiles 40..55)
    for (let i = 40; i < 56; i++) { vis.explored[i] = 1; vis.visible[i] = 1; }
    // Mixed span + odd tail tile
    vis.explored[65] = 1;
    vis.visible[66] = 1; vis.explored[66] = 1;
    vis.visible[67] = 1; // visible without explored edge case
    vis.explored[size - 1] = 1;
    vis.visible[size - 1] = 1;

    const expected = () => {
      const out = new Uint8Array(size * 2);
      for (let i = 0; i < size; i++) {
        out[i * 2] = vis.visible[i] ? 255 : 0;
        out[i * 2 + 1] = vis.explored[i] ? 255 : 0;
      }
      return out;
    };

    const fog = createFog(state, 1);
    try {
      expect(fog.mesh.matrixAutoUpdate).toBe(false);
      expect(fog.mesh.matrixWorldAutoUpdate).toBe(false);
      expect(fog.texture.image.data as Uint8Array).toEqual(expected());
      const v0 = fog.texture.version;
      fog.update(state);
      expect(fog.texture.version).toBe(v0);

      // Transition uniform visible span -> uniform explored-unseen -> uniform unexplored
      for (let i = 40; i < 56; i++) vis.visible[i] = 0;
      fog.update(state);
      expect(fog.texture.version).toBe(v0 + 1);
      expect(fog.texture.image.data as Uint8Array).toEqual(expected());

      for (let i = 40; i < 56; i++) vis.explored[i] = 0;
      fog.update(state);
      expect(fog.texture.version).toBe(v0 + 2);
      expect(fog.texture.image.data as Uint8Array).toEqual(expected());

      // Flip only the odd last tile
      vis.visible[size - 1] = 0;
      fog.update(state);
      expect(fog.texture.version).toBe(v0 + 3);
      expect(fog.texture.image.data as Uint8Array).toEqual(expected());

      // Flipping nothing again skips GPU upload
      fog.update(state);
      expect(fog.texture.version).toBe(v0 + 3);
    } finally {
      fog.mesh.geometry.dispose();
      (fog.mesh.material as THREE.Material).dispose();
      fog.dispose();
    }
  });

  it('coalesces high-frequency live-tick GPU fog uploads while staying immediate on force, same-tick, pause, and trailing flush', () => {
    const state = createGame(11);
    state.width = 16;
    state.height = 16;
    const size = 256;
    state.terrain = new Array(size).fill(0);
    state.elevation = new Array(size).fill(0);
    const vis = visibilityFor(state, 1);
    vis.visible = new Array(size).fill(0);
    vis.explored = new Array(size).fill(0);

    let clock = 0;
    let scheduledCb: (() => void) | undefined;
    let canceled = 0;
    const fog = createFog(state, 1, {
      minUploadIntervalMs: 100,
      now: () => clock,
      schedule: cb => {
        scheduledCb = cb;
        return 1 as unknown as ReturnType<typeof setTimeout>;
      },
      cancelSchedule: () => {
        canceled++;
        scheduledCb = undefined;
      },
    });
    try {
      const flags = fog.texture.image.data as Uint8Array;
      const v0 = fog.texture.version;

      // Live 60Hz ticks (16ms apart): ticks 1..5 within 100ms coalesce without uploading.
      for (let t = 1; t <= 5; t++) {
        clock = t * 16;
        state.tick = t;
        vis.explored[t] = 1;
        vis.visible[t] = 1;
        fog.update(state);
      }
      expect(fog.texture.version).toBe(v0);
      expect(scheduledCb).toBeDefined();

      // Tick 6 crosses 100ms -> cancels trailing timer, packs all accumulated tiles, and uploads once.
      clock = 100;
      state.tick = 6;
      vis.explored[6] = 1;
      vis.visible[6] = 1;
      fog.update(state);
      expect(fog.texture.version).toBe(v0 + 1);
      expect(canceled).toBe(1);
      expect(flags[6 * 2]).toBe(255);
      expect(flags[1 * 2]).toBe(255);

      // Tick 7 at +16ms coalesces; pausing mid-window lets the trailing timer flush fresh fog.
      clock = 116;
      state.tick = 7;
      vis.explored[7] = 1;
      vis.visible[7] = 1;
      fog.update(state);
      expect(fog.texture.version).toBe(v0 + 1);
      expect(scheduledCb).toBeDefined();

      clock = 200;
      scheduledCb!();
      expect(fog.texture.version).toBe(v0 + 2);
      expect(flags[7 * 2]).toBe(255);

      // Explicit force updates immediately even 1ms after an upload.
      clock = 201;
      state.tick = 8;
      vis.explored[8] = 1;
      vis.visible[8] = 1;
      fog.update(state, true);
      expect(fog.texture.version).toBe(v0 + 3);
      expect(flags[8 * 2]).toBe(255);

      // Same-tick mutation (e.g. unit test / paused inspection) updates immediately too.
      clock = 202;
      vis.visible[8] = 0;
      fog.update(state);
      expect(fog.texture.version).toBe(v0 + 4);
      expect(flags[8 * 2]).toBe(0);

      // Scheduling a trailing flush then disposing cancels the timer cleanly.
      clock = 210;
      state.tick = 9;
      vis.explored[9] = 1;
      fog.update(state);
      expect(scheduledCb).toBeDefined();
      const canceledBeforeDispose = canceled;
      fog.dispose();
      expect(canceled).toBe(canceledBeforeDispose + 1);
      expect(scheduledCb).toBeUndefined();
    } finally {
      fog.mesh.geometry.dispose();
      (fog.mesh.material as THREE.Material).dispose();
      fog.dispose();
    }
  });

  it('smoothly fades diagonal shore water corners to 0 while keeping open-water interior opaque (#431)', () => {
    expect(shoreWaterAlpha(0)).toBe(0);
    expect(shoreWaterAlpha(SHORE_EDGE_INNER)).toBe(0);
    // Protruding 1-of-4 diagonal corner (0.25 wet) is shaved almost to 0;
    // recessed 3-of-4 beach notch (0.75 wet) is filled cleanly to 1.
    expect(shoreWaterAlpha(0.25)).toBeLessThan(0.1);
    expect(shoreWaterAlpha(SHALLOWS_WETNESS)).toBeGreaterThan(0.5);
    expect(shoreWaterAlpha(SHALLOWS_WETNESS)).toBeLessThan(0.75);
    expect(shoreWaterAlpha(0.75)).toBe(1);
    expect(shoreWaterAlpha(SHORE_EDGE_OUTER)).toBe(1);
    expect(shoreWaterAlpha(1)).toBe(1);
    let prev = shoreWaterAlpha(0);
    for (let t = 0.05; t <= 1; t += 0.05) {
      const cur = shoreWaterAlpha(t);
      expect(cur).toBeGreaterThanOrEqual(prev - 1e-9);
      prev = cur;
    }

    // Build a 6x6 board with open water, a shallows ford, beach, and grass.
    const state = createGame(431);
    state.width = 6;
    state.height = 6;
    state.elevation = new Array(36).fill(0);
    state.terrain = new Array(36).fill(0);
    for (let y = 0; y < 6; y++) for (let x = 0; x < 6; x++) {
      const i = y * 6 + x;
      if (y >= 3) state.terrain[i] = TERRAIN_WATER;
      else if (y === 2) state.terrain[i] = TERRAIN_BEACH;
    }
    state.terrain[3 * 6 + 3] = TERRAIN_SHALLOWS;

    const assets = groundAssets();
    const mkTex = () => {
      const t = new THREE.DataTexture(new Uint8Array(16).fill(200), 2, 2);
      t.needsUpdate = true;
      return t;
    };
    assets.textures.set('terrain/beach.png', mkTex());
    assets.textures.set('terrain/water.png', mkTex());
    assets.textures.set('water/surface.png', mkTex());
    assets.textures.set('water/sky.png', mkTex());
    assets.textures.set('water/floor.png', mkTex());
    assets.terrain.beach = {
      ...assets.terrain.ground, name: 'Beach', terrainId: TERRAIN_BEACH, image: 'terrain/beach.png',
      blendPriority: 130, blendType: 2, overlayMask: 'masks/beach_soft.png',
    };
    assets.terrain.water = {
      ...assets.terrain.ground, name: 'Water, Shallow', terrainId: TERRAIN_WATER, image: 'terrain/water.png',
      blendPriority: 166, blendType: 3, waterClass: 'shallow', overlayMask: null,
    };
    assets.terrain.ground.overlayMask = 'masks/grass.png';
    assets.textures.set('masks/beach_soft.png', mkTex());
    assets.textures.set('masks/grass.png', mkTex());
    const preset = {
      name: 'Default', normal: 'water/surface.png', sky: 'water/sky.png', seaFloor: 'water/floor.png',
      mapScale: 0.0045, waveRepeatLength: 20, waveAmplitude: 0.01, waveAnimationSpeed: 2,
      seaFloorScale: 8, seaFloorIntensity: 0.1, skyIntensity: 2, skyRotation: 178.5, skyScale: -0.35,
      skyColor: [1, 1.5, 1.25], waterColor: [1, 1, 1], sunColor: [1, 1, 1], sunDirection: [0.7, -0.68, 0.45],
      specularPower: 1600, specularIntensity: 0.7, normalVelocity: [0.125, 0.125],
      types: {
        shallow: { opacity: 32, reflectivity: 144 },
        normal: { opacity: 32, reflectivity: 144 },
        walkable: { opacity: 24, reflectivity: 64 },
      },
    };
    assets.water = { 0: preset, 3: preset, 6: preset } as unknown as ContentAssets['water'];

    const ground = createGround(state, assets);
    // Shallows slot is synthesized cleanly when absent from manifest.
    const shallowsMesh = ground.getObjectByName('terrain-shallows') as THREE.Mesh;
    expect(shallowsMesh).toBeDefined();
    expect(shallowsMesh.geometry.getAttribute('position').count).toBe(6);

    // Shore overlay tapers surfaceWeight smoothly to 0 on dry outer corners
    // (0 wet neighbours) while retaining positive weight on wet shore corners.
    const blendWater = ground.getObjectByName('blend-water') as THREE.Mesh;
    expect(blendWater).toBeDefined();
    const bwWeights = blendWater.geometry.getAttribute('surfaceWeight') as THREE.BufferAttribute;
    const vals = Array.from({ length: bwWeights.count }, (_, i) => bwWeights.getX(i));
    expect(Math.min(...vals)).toBe(0);
    expect(Math.max(...vals)).toBeGreaterThan(0);
    expect(Math.max(...vals)).toBeLessThan(0.24);

    // Minimap renders TERRAIN_SHALLOWS with a distinct non-grass, non-deep-water colour.
    const ctx = {
      fillStyle: '', fillRect() {}, clearRect() {}, save() {}, restore() {}, setTransform() {}, drawImage() {},
      createImageData: (w: number, h: number) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
      putImageData() {}, strokeStyle: '', lineWidth: 1, beginPath() {}, moveTo() {}, lineTo() {}, closePath() {}, stroke() {},
    };
    const canvas = { width: 24, height: 24, getContext: () => ctx } as unknown as HTMLCanvasElement;
    const prevDoc = globalThis.document;
    (globalThis as unknown as { document: unknown }).document = { createElement: () => canvas };
    try {
      const minimap = new Minimap(canvas, 1);
      minimap.draw(state, { x: 3, y: 3 }, { w: 6, h: 6 }, assets, true);
      const lut = (minimap as unknown as { terrainWordLut: Uint32Array }).terrainWordLut;
      expect(lut[TERRAIN_SHALLOWS * 6]).not.toBe(lut[0]);
      expect(lut[TERRAIN_SHALLOWS * 6]).not.toBe(lut[TERRAIN_WATER * 6]);
    } finally {
      (globalThis as unknown as { document: unknown }).document = prevDoc;
    }
  });

  it('keeps two-way land crossings continuous across tile edges including constant beach_soft (#431)', () => {
    const beachSoft = 149 / 255;
    for (const grass of [0, 0.01, 0.25, 0.5, 0.75, 0.99, 1]) {
      const fwd = landCrossingWeight(grass, beachSoft);
      const back = landCrossingWeight(beachSoft, grass);
      expect(fwd + back).toBeCloseTo(1, 10);
    }
    for (const a of [0, 0.2, 0.5, 0.8, 1]) {
      for (const b of [0, 0.2, 0.5, 0.8, 1]) {
        expect(landCrossingWeight(a, b) + landCrossingWeight(b, a)).toBeCloseTo(1, 10);
      }
    }

    // When only one of two meeting land terrains carries an overlayMask,
    // no mismatched back-pass is emitted (avoids asymmetric tile-edge jumps).
    const state = createGame(431);
    state.width = 4;
    state.height = 4;
    state.elevation = new Array(16).fill(0);
    state.terrain = new Array(16).fill(14);
    state.terrain[5] = TERRAIN_BEACH;
    const assets = groundAssets();
    const t = new THREE.DataTexture(new Uint8Array(16).fill(200), 2, 2);
    t.needsUpdate = true;
    assets.textures.set('terrain/desert.png', t);
    assets.textures.set('terrain/beach.png', t);
    assets.textures.set('masks/beach_soft.png', t);
    assets.terrain.desert = {
      ...assets.terrain.ground, name: 'Desert', terrainId: 14, image: 'terrain/desert.png',
      blendPriority: 86, blendType: 0, overlayMask: null,
    };
    assets.terrain.beach = {
      ...assets.terrain.ground, name: 'Beach', terrainId: TERRAIN_BEACH, image: 'terrain/beach.png',
      blendPriority: 130, blendType: 2, overlayMask: 'masks/beach_soft.png',
    };
    const ground = createGround(state, assets);
    expect(ground.getObjectByName('blend-beach')).toBeDefined();
    expect(ground.getObjectByName('blend-desert')).toBeUndefined();
  });
});
