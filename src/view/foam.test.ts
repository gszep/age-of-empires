import * as THREE from 'three/webgpu';
import { describe, expect, it } from 'vitest';
import { createGame } from '../sim/game';
import { TERRAIN_BEACH, TERRAIN_WATER } from '../sim/mapgen';
import type { ContentAssets } from './assets';
import { createFoam, MIN_SURF_TILES } from './foam';
import { TILE_H, TILE_W, worldToIso } from './iso';
import { createGround, ELEVATION_PIXELS } from './world';

const foamAssets = (): ContentAssets => {
  const textures = new Map<string, THREE.Texture>();
  const diag = [1, 2, 3, 4].map(i => `water/foam/atlas_v1_diag_${i}.png`);
  const ortho = [1, 2, 3, 4].map(i => `water/foam/atlas_v1_ortho_${i}.png`);
  for (const image of [...diag, ...ortho]) textures.set(image, new THREE.Texture());
  return { textures, foam: { diag, ortho, frameSize: 256, framesPerRow: 8 } } as unknown as ContentAssets;
};

const quadsOf = (foam: THREE.Group) => {
  const mesh = foam.getObjectByName('foam') as THREE.Mesh;
  const position = mesh.geometry.getAttribute('position');
  const uv = mesh.geometry.getAttribute('uv');
  const kind = mesh.geometry.getAttribute('kind');
  const quads = [];
  for (let i = 0; i < position.count; i += 6) {
    quads.push({
      xs: [0, 1, 2, 5].map(k => position.getX(i + k)), ys: [0, 1, 2, 5].map(k => position.getY(i + k)),
      uvs: [0, 1, 2, 5].map(k => [uv.getX(i + k), uv.getY(i + k)]), kind: kind.getX(i),
    });
  }
  return quads;
};

describe('shore foam', () => {
  it('draws one frame in the water tile\'s own screen rectangle per shore edge, turned to the land\'s side', () => {
    // Issue #89. The frame's crest arrives 82 texels from its centre, which
    // in the tile's 96x48 rectangle is three pixels short of the tile edge;
    // unturned it serves land at +x, and the other sides are the frame
    // turned over. Land on two adjacent sides with water on the flanking
    // diagonals is a stair-step, drawn once with the `ortho` crest.
    const state = createGame(11);
    state.terrain.fill(TERRAIN_WATER);
    state.elevation?.fill(0);
    const at = (x: number, y: number) => y * state.width + x;
    for (let y = 0; y < state.height; y++) for (let x = 0; x < state.width; x++) {
      // A land quadrant, and a stair-stepped shore across the top-left corner.
      if ((x >= 20 && y >= 20) || x + y <= 10) state.terrain[at(x, y)] = TERRAIN_BEACH;
    }
    const foam = createFoam(state, foamAssets())!;
    const quads = quadsOf(foam);
    const rect = (x: number, y: number) => {
      const c = worldToIso(x + 0.5, y + 0.5);
      return quads.filter(q => q.xs[0] === c.x - TILE_W / 2 && q.ys[0] === c.y - TILE_H / 2);
    };
    // (19, 25): land at +x alone, the frame unturned in the tile's rectangle.
    const plusX = rect(19, 25);
    expect(plusX).toHaveLength(1);
    const c = worldToIso(19.5, 25.5);
    expect(plusX[0].xs).toEqual([c.x - TILE_W / 2, c.x + TILE_W / 2, c.x + TILE_W / 2, c.x - TILE_W / 2]);
    expect(plusX[0].ys).toEqual([c.y - TILE_H / 2, c.y - TILE_H / 2, c.y + TILE_H / 2, c.y + TILE_H / 2]);
    expect(plusX[0].kind).toBeLessThan(4);
    expect(plusX[0].uvs).toEqual([[0, 1], [1, 1], [1, 0], [0, 0]]);
    // (25, 19): land at +y alone, the frame mirrored left to right.
    const plusY = rect(25, 19);
    expect(plusY).toHaveLength(1);
    expect(plusY[0].uvs.map(([u]) => u)).toEqual([1, 0, 0, 1]);
    expect(plusY[0].uvs.map(([, v]) => v)).toEqual([1, 1, 0, 0]);
    // (19, 19): land on the diagonal only, no shore edge, no frame.
    expect(rect(19, 19)).toHaveLength(0);
    // (5, 6): land on -x and -y with water on the flanks, a stair-step with
    // the land above: one `ortho` frame turned over, its arrival at the top.
    const above = rect(5, 6);
    expect(above).toHaveLength(1);
    expect(above[0].kind).toBeGreaterThanOrEqual(4);
    expect(above[0].uvs.map(([, v]) => v)).toEqual([0, 0, 1, 1]);
    expect((foam.getObjectByName('foam') as THREE.Mesh).renderOrder).toBe(400);
  });

  it('leaves a tile tucked into a corner, and a one-tile channel, without foam', () => {
    // The reference's cove and inward bend carry none. Use a >= MIN_SURF_TILES
    // L-shaped one-tile channel so pond surf suppression (#401) is not what hides it.
    const state = createGame(11);
    state.terrain.fill(TERRAIN_BEACH);
    const at = (x: number, y: number) => y * state.width + x;
    // (10, 10) is tucked in with land on -x, -y and flanking diagonals, and
    // both arms (33 + 32 = 65 >= MIN_SURF_TILES tiles) are one-tile channels.
    for (let y = 10; y <= 42; y++) state.terrain[at(10, y)] = TERRAIN_WATER;
    for (let x = 11; x <= 42; x++) state.terrain[at(x, 10)] = TERRAIN_WATER;
    expect(createFoam(state, foamAssets())).toBeUndefined();
    // Widen the bend to two tiles and its outer edges are shore again.
    for (const [x, y] of [[11, 11], [12, 11], [11, 12]]) state.terrain[at(x, y)] = TERRAIN_WATER;
    expect(createFoam(state, foamAssets())).toBeDefined();
  });

  it('suppresses coastal surf quads on small inland ponds while keeping sea surf (#401)', () => {
    // Owned includes/water_preset.inc sets enable_waves 0 on WATER_POND.
    // Arabia seed 2989336821 carries 46 water tiles across small ponds (<=18 tiles).
    const arabia = createGame(2989336821);
    expect(createFoam(arabia, foamAssets())).toBeUndefined();

    // A board with both an 8x8 (MIN_SURF_TILES) basin and a separate 2x3 forest
    // puddle draws surf only around the basin, never inside the puddle.
    const state = createGame(11);
    state.terrain.fill(TERRAIN_BEACH);
    state.elevation?.fill(0);
    const at = (x: number, y: number) => y * state.width + x;
    for (let y = 10; y < 18; y++) for (let x = 10; x < 18; x++) {
      state.terrain[at(x, y)] = TERRAIN_WATER;
    }
    for (let y = 40; y < 42; y++) for (let x = 40; x < 43; x++) {
      state.terrain[at(x, y)] = TERRAIN_WATER;
    }
    expect(8 * 8).toBe(MIN_SURF_TILES);
    const quads = quadsOf(createFoam(state, foamAssets())!);
    expect(quads.length).toBeGreaterThan(0);
    for (let y = 40; y < 42; y++) for (let x = 40; x < 43; x++) {
      const c = worldToIso(x + 0.5, y + 0.5);
      expect(quads.some(q => Math.abs(q.xs[0] - (c.x - TILE_W / 2)) < 1e-3
        && Math.abs(q.ys[0] - (c.y - TILE_H / 2)) < 1e-3)).toBe(false);
    }
  });

  it('lifts shore foam vertices with corner elevation to match the water mesh without tearing (#401)', () => {
    const state = createGame(11);
    state.terrain.fill(TERRAIN_WATER);
    state.elevation!.fill(0);
    const at = (x: number, y: number) => y * state.width + x;
    // Elevated beach plateau along x >= 20 (E = 1..2) beside open water x < 20.
    for (let y = 10; y <= 20; y++) for (let x = 20; x <= 25; x++) {
      state.terrain[at(x, y)] = TERRAIN_BEACH;
      state.elevation![at(x, y)] = y >= 15 ? 2 : 1;
    }
    const foam = createFoam(state, foamAssets())!;
    const quads = quadsOf(foam);
    const ground = createGround(state);
    const waterMesh = ground.getObjectByName('terrain-water') as THREE.Mesh;
    const waterPos = waterMesh.geometry.getAttribute('position');

    // Check elevated shoreline tile (19, 16), whose +x shore borders E = 2 beach:
    // its West (20, 16) and South (20, 17) corners both sit at E = 1 (+24 px),
    // while North (19, 16) and East (19, 17) sit at E = 0.
    const c = worldToIso(19.5, 16.5);
    const quad = quads.find(q => Math.abs(q.xs[0] - (c.x - TILE_W / 2)) < 1e-3)!;
    expect(quad).toBeDefined();
    // Coplanar quad: LB + RT === RB + LT.
    expect(quad.ys[0] + quad.ys[2]).toBeCloseTo(quad.ys[1] + quad.ys[3], 5);
    // Shore-side LB corner (-1, -1) lifts by (hW + hS - hC) * ELEVATION_PIXELS = 1.5 * 24 = +36 px,
    // placing the +x waterline midpoint (-0.5, -0.5) at exact +1.0 * ELEVATION_PIXELS (+24 px).
    const flatYs = [c.y - TILE_H / 2, c.y - TILE_H / 2, c.y + TILE_H / 2, c.y + TILE_H / 2];
    const lifts = quad.ys.map((y, i) => y - flatYs[i]);
    expect(lifts).toEqual([1.5 * ELEVATION_PIXELS, 0.5 * ELEVATION_PIXELS, -0.5 * ELEVATION_PIXELS, 0.5 * ELEVATION_PIXELS]);
    const foamShoreMidY = 0.5 * quad.ys[0] + 0.25 * (quad.ys[1] + quad.ys[3]);

    // Match against the actual West-South shore edge midpoint in createGround's terrain-water mesh.
    const westIso = worldToIso(20, 16);
    const southIso = worldToIso(20, 17);
    let westY: number | undefined;
    let southY: number | undefined;
    for (let i = 0; i < waterPos.count; i++) {
      const px = waterPos.getX(i);
      if (Math.abs(px - westIso.x) < 1e-3 && Math.abs(waterPos.getY(i) - (westIso.y + ELEVATION_PIXELS)) < 1e-3) {
        westY = waterPos.getY(i);
      }
      if (Math.abs(px - southIso.x) < 1e-3 && Math.abs(waterPos.getY(i) - (southIso.y + ELEVATION_PIXELS)) < 1e-3) {
        southY = waterPos.getY(i);
      }
    }
    expect(westY).toBeDefined();
    expect(southY).toBeDefined();
    expect(foamShoreMidY).toBeCloseTo((westY! + southY!) / 2, 4);
  });

  it('turns a side-stepped run a quarter, with the roll arriving at the land\'s side', () => {
    const state = createGame(11);
    state.terrain.fill(TERRAIN_WATER);
    state.elevation?.fill(0);
    const at = (x: number, y: number) => y * state.width + x;
    // Land down-left and up-left of (10, 10): a shore stepped down the screen with the land on the left.
    state.terrain[at(11, 10)] = TERRAIN_BEACH;
    state.terrain[at(10, 9)] = TERRAIN_BEACH;
    const quads = quadsOf(createFoam(state, foamAssets())!);
    const c = worldToIso(10.5, 10.5);
    const left = quads.find(q => q.kind >= 4 && q.xs[0] === c.x - TILE_W / 2)!;
    expect(left).toBeDefined();
    // The roll's v runs along screen x, 1 at the left edge; the crest's u along screen y.
    expect(left.uvs).toEqual([[0, 1], [0, 0], [1, 0], [1, 1]]);
  });

  it('rolls a coast together: neighbouring tiles are a fiftieth of the roll apart', () => {
    // A coin per tile made each tile's crest leap on its own; the reference
    // shows a stretch at one point of the roll.
    const state = createGame(11);
    state.terrain.fill(TERRAIN_WATER);
    state.elevation?.fill(0);
    const at = (x: number, y: number) => y * state.width + x;
    for (let y = 5; y < 15; y++) state.terrain[at(20, y)] = TERRAIN_BEACH;   // a straight shore along y
    const mesh = createFoam(state, foamAssets())!.getObjectByName('foam') as THREE.Mesh;
    const phase = mesh.geometry.getAttribute('phase');
    const kind = mesh.geometry.getAttribute('kind');
    const position = mesh.geometry.getAttribute('position');
    // The water tiles at x = 19, land at +x: one quad each; read their phases in y order.
    const phases: number[] = [];
    for (let y = 5; y < 15; y++) {
      const c = worldToIso(19.5, y + 0.5);
      for (let i = 0; i < position.count; i += 6) {
        if (Math.abs(position.getX(i) - (c.x - TILE_W / 2)) < 1e-3 && Math.abs(position.getY(i) - (c.y - TILE_H / 2)) < 1e-3) {
          phases.push(phase.getX(i));
          break;
        }
      }
    }
    expect(phases.length).toBeGreaterThan(5);
    for (let i = 1; i < phases.length; i++) {
      const step = ((phases[i] - phases[i - 1]) % 1 + 1) % 1;
      expect(step).toBeCloseTo(1 / 50, 6);
    }
    // And the pair holds along a dozen tiles.
    expect(new Set(Array.from({ length: kind.count }, (_, i) => kind.getX(i))).size).toBeLessThanOrEqual(2);
  });

  it('is nothing without the atlases or a shore', () => {
    const state = createGame(11);
    state.terrain.fill(TERRAIN_WATER);
    expect(createFoam(state, foamAssets())).toBeUndefined();
    state.terrain[0] = TERRAIN_BEACH;
    expect(createFoam(state, undefined)).toBeUndefined();
    expect(createFoam(state, foamAssets())).toBeDefined();
  });
});
