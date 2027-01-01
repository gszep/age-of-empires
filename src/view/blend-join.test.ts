import * as THREE from 'three/webgpu';
import { describe, expect, it } from 'vitest';
import { composeNativeWindows, SURROUNDED_BITS, type BlendRamp } from './blend-windows';
import { createGame } from '../sim/game';
import { maskU, nativeMaskLayout, nativeWindowAtlas, type ContentAssets } from './assets';
import { blendInfluences, blendModeFor, createGround, createTerrainPatch } from './world';

/**
 * Adjoining blend windows must agree across shared tile edges (#320): the
 * pale tile-grid seams of #284 were two windows' fades stepping where two
 * blended tiles meet, plus a tile that blended two neighbours compositing
 * its windows over each other where the neighbour across the edge presents
 * the union of the same influences.
 *
 * The composed windows are built from one authored ramp per family, so the
 * alpha along a shared edge is the same function of world position on both
 * sides. These tests enumerate every configuration pair that can adjoin and
 * assert the agreement byte for byte, then walk the production geometry
 * (`createGround`) over a shoreline holding every transition shape and
 * assert the quads it builds carry exactly one composed window each at the
 * mapped column, in the orientation that makes the two sides meet.
 */

/** A deterministic ramp with the authored fades' shape: 0 at the far side,
 * 1 at the blend edge, steepest in the middle, with a slight ripple so a
 * misaligned or mirrored sample cannot pass by symmetry. */
const TEST_RAMP: BlendRamp = Array.from({ length: 64 }, (_, index) => {
  const t = index / 63;
  const base = t * t * (3 - 2 * t);
  return Math.min(1, Math.max(0, base + 0.02 * Math.sin(index * 2.399963)));
});
TEST_RAMP[0] = 0;
TEST_RAMP[63] = 1;

/** One window's alpha along one of its edges, indexed along world +x for
 * the ±y edges and world +y for the ±x edges. The field layout is the
 * window's own: image col = world +x, image row = world +y. */
function edgeOf(field: Uint8Array, tile: number, side: '-x' | '+x' | '-y' | '+y'): Uint8Array {
  const out = new Uint8Array(tile);
  for (let index = 0; index < tile; index++) {
    if (side === '+y') out[index] = field[(tile - 1) * tile + index];
    else if (side === '-y') out[index] = field[index];
    else if (side === '+x') out[index] = field[index * tile + tile - 1];
    else out[index] = field[index * tile];
  }
  return out;
}

/** A two-terrain board: 1 blends over 0 (water over land). */
interface Board {
  at(x: number, y: number): number | undefined;
}

function board(water: Iterable<[number, number]>, width: number, height: number): Board {
  const wet = new Set([...water].map(([x, y]) => `${x},${y}`));
  return {
    at(x: number, y: number) {
      if (x < 0 || y < 0 || x >= width || y >= height) return undefined;
      return wet.has(`${x},${y}`) ? 1 : 0;
    },
  };
}

/** The tile's own influence bits through the shipped rules: which of its
 * eight neighbours draw their terrain over it. */
function bitsOf(state: Board, x: number, y: number): number {
  return blendInfluences(0, id => id, (dx, dy) => state.at(x + dx, y + dy)).get(1) ?? 0;
}

describe('composed blend windows', () => {
  const atlas = composeNativeWindows(TEST_RAMP);

  it('gives every neighbour-bit pattern a column, and the surrounded pattern the hole', () => {
    for (let bits = 1; bits < 256; bits++) {
      const column = atlas.columnOf(bits);
      expect(column).toBeGreaterThanOrEqual(0);
      expect(column).toBeLessThan(atlas.columns.length);
    }
    expect(atlas.columnOf(0)).toBe(-1);
    expect(atlas.columnOf(SURROUNDED_BITS)).toBe(atlas.hole);
    expect(atlas.solid).toBe(atlas.columns.length - 1);
    // The composed hole's edges are exactly opaque, so a surrounded tile
    // meets the water without a seam of its own.
    for (const side of ['-x', '+x', '-y', '+y'] as const) {
      expect(edgeOf(atlas.columns[atlas.hole], atlas.tile, side).every(value => value === 255)).toBe(true);
    }
  });

  it('agrees byte for byte across every shared edge two blended tiles can have', () => {
    // Every water pattern on a 4x3 grid whose two marked tiles are land,
    // for a vertical shared edge (A's +x against B's -x) and a horizontal
    // one (A's -y against B's +y). Together the boards cover every
    // adjoining configuration pair the influence rules can produce.
    const cells: [number, number][] = [];
    for (let x = 0; x < 4; x++) for (let y = 0; y < 3; y++) cells.push([x, y]);
    let joins = 0;
    for (const [ax, ay, bx, by, sideA, sideB] of [
      [1, 1, 2, 1, '+x', '-x'],
      [1, 1, 1, 0, '-y', '+y'],
    ] as const) {
      const pair = new Set([`${ax},${ay}`, `${bx},${by}`]);
      const free = cells.filter(([x, y]) => !pair.has(`${x},${y}`));
      for (let mask = 0; mask < 1 << free.length; mask++) {
        const water: [number, number][] = [];
        free.forEach(([x, y], index) => {
          if (mask & (1 << index)) water.push([x, y]);
        });
        const state = board(water, 4, 3);
        const bitsA = bitsOf(state, ax, ay);
        const bitsB = bitsOf(state, bx, by);
        if (!bitsA || !bitsB) continue;
        joins++;
        const edgeA = edgeOf(atlas.columns[atlas.columnOf(bitsA)], atlas.tile, sideA);
        const edgeB = edgeOf(atlas.columns[atlas.columnOf(bitsB)], atlas.tile, sideB);
        expect([...edgeA], `bits ${bitsA} against ${bitsB} across ${sideA}/${sideB}`)
          .toEqual([...edgeB]);
      }
    }
    expect(joins).toBeGreaterThan(1500);
  });

  it('meets an opaque water tile exactly along every water-shared edge', () => {
    const cells: [number, number][] = [];
    for (let x = 0; x < 4; x++) for (let y = 0; y < 3; y++) cells.push([x, y]);
    for (let mask = 0; mask < 1 << cells.length; mask++) {
      const water: [number, number][] = [];
      cells.forEach(([x, y], index) => {
        if (mask & (1 << index)) water.push([x, y]);
      });
      const state = board(water, 4, 3);
      for (let y = 0; y < 3; y++) for (let x = 0; x < 4; x++) {
        if (state.at(x, y) === 1) continue;
        const bits = bitsOf(state, x, y);
        if (!bits) continue;
        for (const bit of [1, 3, 5, 7]) {
          if (!(bits & (1 << bit))) continue;
          const side = bit === 1 ? '-x' : bit === 3 ? '+y' : bit === 5 ? '+x' : '-y';
          const edge = edgeOf(atlas.columns[atlas.columnOf(bits)], atlas.tile, side);
          expect(edge.every(value => value === 255),
            `bits ${bits} edge ${side}`).toBe(true);
        }
      }
    }
  });

  it('keeps the authored islet hole when the import supplies one', () => {
    // The owned sheets' four-edge window may sit a little short of full
    // opacity along its edges; it only ever meets water, so no land-to-land
    // join depends on it. Its interior must stay a hole, and the composed
    // configurations must be untouched by its presence.
    const authored = new Uint8Array(64 * 64).fill(255);
    for (let y = 6; y < 58; y++) for (let x = 6; x < 58; x++) authored[y * 64 + x] = 20;
    const withHole = composeNativeWindows(TEST_RAMP, authored);
    expect(withHole.columnOf(SURROUNDED_BITS)).toBe(withHole.hole);
    const hole = withHole.columns[withHole.hole];
    expect(hole[32 * 64 + 32]).toBe(20);
    for (const side of ['-x', '+x', '-y', '+y'] as const) {
      expect(edgeOf(hole, 64, side).every(value => value >= 229)).toBe(true);
    }
    expect(withHole.columnOf(8)).toBe(atlas.columnOf(8));
    expect(withHole.columnOf(0b10100000)).toBe(atlas.columnOf(0b10100000));
  });
});

/** Ground assets dressed in grass and water, with the blend families the
 * composed windows need: the classic atlas entry plus the native ramps. */
function shoreAssets(ramps: Record<number, BlendRamp>): ContentAssets {
  const textures = new Map<string, THREE.Texture>();
  const slot = (name: string, id: number, priority: number, type: number) => ({
    name, terrainId: id, texture: `terrain/${name}.png`, image: `terrain/${name}.png`,
    dimensions: [6, 6] as [number, number], blendPriority: priority, blendType: type,
    minimapColor: [160, 159, 158] as [number, number, number], overlayMask: null, waterClass: null,
  });
  const land = slot('Grass', 0, 111, 0);
  const water = slot('Water Shallow', 1, 166, 3);
  for (const image of [land.image, water.image]) {
    const texture = new THREE.DataTexture(new Uint8Array(4 * 4 * 4), 4, 4);
    texture.needsUpdate = true;
    textures.set(image, texture);
  }
  return {
    entities: {},
    terrain: { ground: land, water },
    textures,
    playerRamps: new Map(),
    blends: {
      tile: [97, 49] as [number, number],
      modes: [new THREE.DataTexture(new Uint8Array(4), 1, 1)],
      edges: { '+x': [8, 9, 10, 11], '+y': [0, 1, 2, 3], '-x': [4, 5, 6, 7], '-y': [12, 13, 14, 15] },
      masksPerMode: 32,
      gutter: 2,
      solid: 31,
      native: { ramps },
    },
  } as unknown as ContentAssets;
}

describe('createGround shoreline joins', () => {
  // A coast with every transition shape: a straight run, an inner corner, a
  // two-edge tile beside a corner-only tile and beside a single-edge tile
  // (the exact pair shapes #320 measured at 0.36 alpha), a surrounded tile,
  // and an isolated water with corner-only tiles around it. Land is 0,
  // water 1.
  const WIDTH = 8, HEIGHT = 8;
  const WATER: [number, number][] = [
    [3, 5], [4, 5], [5, 5], [6, 5], [6, 4],            // straight run with an inner corner step
    [2, 6], [3, 6], [2, 7], [3, 7],                     // the block whose outboard corner is diagonal-only
    [7, 2], [7, 3], [6, 1],                             // two-edge tile at (6,2), single at (6,3), corner at (5,2)
    [1, 0], [0, 1], [2, 1], [1, 2],                     // the ring that surrounds land (1,1)
    [6, 6],                                             // an isolated water: corner-only tiles around it
  ];
  const coast = board(WATER, WIDTH, HEIGHT);
  const state = createGame(320);
  state.width = WIDTH;
  state.height = HEIGHT;
  state.terrain = new Array(WIDTH * HEIGHT).fill(0);
  for (const [x, y] of WATER) state.terrain[y * WIDTH + x] = 1;
  state.elevation = new Array(WIDTH * HEIGHT).fill(0);

  const assets = shoreAssets({ 1: TEST_RAMP });
  const ground = createGround(state, assets);
  const blends = assets.blends!;
  const built = nativeWindowAtlas(blends, 1)!;
  const layout = nativeMaskLayout(blends, 1)!;
  const texture = blends.native!.modes[1]! as THREE.DataTexture;
  const blend = ground.children.find(child => child.name === 'blend-water') as THREE.Mesh;

  // Grass meeting water blends through the shore family.
  expect(blendModeFor(0, 3)).toBe(1);

  /** The tile's expected window: its bits through the shipped influence
   * rules and the atlas column they map to. */
  function expectedWindow(x: number, y: number): { bits: number; mu: (t: number) => number } | undefined {
    const bits = bitsOf(coast, x, y);
    if (!bits) return undefined;
    const column = built.columnOf(bits);
    return { bits, mu: (t: number) => maskU(layout, column, t) };
  }

  /** The blend quads as the geometry lays them out: six vertices per tile
   * square, corners in north, west, south, east order (vertices 0,1,2 carry
   * corners 0,1,2 and vertices 3,4,5 corners 0,2,3). Keyed by the tile's
   * north corner in world tiles. */
  function quads(mesh: THREE.Mesh): Map<string, number> {
    const uv = mesh.geometry.getAttribute('uv') as THREE.BufferAttribute;
    const out = new Map<string, number>();
    for (let vertex = 0; vertex < uv.count; vertex += 6) {
      const u = uv.getX(vertex) * 6, v = uv.getY(vertex) * 6;
      out.set(`${Math.round(u)},${Math.round(v)}`, vertex);
    }
    return out;
  }

  it('builds exactly one composed window per blended tile, at the mapped column', () => {
    expect(blend).toBeDefined();
    const drawn = quads(blend);
    const uv1 = blend.geometry.getAttribute('uv1') as THREE.BufferAttribute;
    let blended = 0;
    for (let y = 0; y < HEIGHT; y++) for (let x = 0; x < WIDTH; x++) {
      if (state.terrain[y * WIDTH + x] === 1) continue;
      const expected = expectedWindow(x, y);
      if (!expected) continue;
      blended++;
      const vertex = drawn.get(`${x},${y}`);
      expect(vertex, `tile ${x},${y} draws its water blend`).toBeDefined();
      // Corner order north, west, south, east against the window's own
      // top, right, bottom, left: (0,1), (1,1), (1,0), (0,0). The six
      // vertices carry corners 0,1,2,0,2,3.
      const cornerUv: [number, number][] = [
        [expected.mu(0), 1], [expected.mu(1), 1], [expected.mu(1), 0], [expected.mu(0), 0],
      ];
      const cornerOfVertex = [0, 1, 2, 0, 2, 3];
      for (const [sixth, corner] of cornerOfVertex.entries()) {
        const [u, v] = cornerUv[corner];
        expect(uv1.getX(vertex! + sixth), `tile ${x},${y} vertex ${sixth} u`).toBeCloseTo(u, 5);
        expect(uv1.getY(vertex! + sixth), `tile ${x},${y} vertex ${sixth} v`).toBeCloseTo(v, 5);
      }
    }
    expect(blended).toBeGreaterThan(8);
  });

  it('presents the same alpha along every shared edge between two blended tiles', () => {
    const drawn = quads(blend);
    let joins = 0;
    for (let y = 0; y < HEIGHT; y++) for (let x = 0; x < WIDTH; x++) {
      for (const [dx, dy] of [[1, 0], [0, 1]] as const) {
        const bx = x + dx, by = y + dy;
        if (bx >= WIDTH || by >= HEIGHT) continue;
        if (state.terrain[y * WIDTH + x] === 1 || state.terrain[by * WIDTH + bx] === 1) continue;
        const a = expectedWindow(x, y), b = expectedWindow(bx, by);
        if (!a || !b) continue;
        expect(drawn.get(`${x},${y}`), `quad at ${x},${y}`).toBeDefined();
        expect(drawn.get(`${bx},${by}`), `quad at ${bx},${by}`).toBeDefined();
        joins++;
        const samples = 17;
        for (let step = 0; step < samples; step++) {
          const t = step / (samples - 1);
          if (dy === 0) {
            // Vertical shared edge at world x = x+1: A's +x edge samples its
            // window's right column (u1 = 1) with v running 1 -> 0 as world
            // +y advances; B's -x edge samples its window's left column
            // (u1 = 0) along the same run.
            const alphaA = sampleRed(texture, a.mu(1), 1 - t);
            const alphaB = sampleRed(texture, b.mu(0), 1 - t);
            expect(Math.abs(alphaA - alphaB), `edge x=${x + 1} against ${bx},${by} at t=${t}`)
              .toBeLessThan(1.5 / 255);
          } else {
            // Horizontal shared edge at world y = y+1: A=(x,y) sits below
            // B=(x,y+1), so the edge is A's +y edge and B's -y edge. A's
            // south corner carries v1 = 0 and B's north corner v1 = 1 (the
            // atlas stores its rows flipped, north row last), both with u
            // running 0 -> 1 as world +x advances.
            const alphaA = sampleRed(texture, a.mu(t), 0);
            const alphaB = sampleRed(texture, b.mu(t), 1);
            expect(Math.abs(alphaA - alphaB), `edge y=${y + 1} against ${bx},${by} at t=${t}`)
              .toBeLessThan(1.5 / 255);
          }
        }
      }
    }
    expect(joins).toBeGreaterThan(15);
  });
});

/** Read one texel of an RGBA DataTexture's red channel with the bilinear the
 * renderer's linear filter applies, at continuous (u, v). The atlas stores
 * its rows flipped (texture row y = field row tile-1-y, because a
 * DataTexture does not flip on upload), so field row = tile-1-y. */
function sampleRed(texture: THREE.DataTexture, u: number, v: number): number {
  const image = texture.image as { width: number; height: number; data: Uint8Array };
  const x = u * image.width - 0.5, y = v * image.height - 0.5;
  const ix = Math.floor(x), iy = Math.floor(y), fx = x - ix, fy = y - iy;
  const at = (px: number, py: number) => {
    const cx = Math.max(0, Math.min(image.width - 1, px));
    const cy = Math.max(0, Math.min(image.height - 1, py));
    return image.data[(cy * image.width + cx) * 4] / 255;
  };
  return (1 - fy) * ((1 - fx) * at(ix, iy) + fx * at(ix + 1, iy))
    + fy * ((1 - fx) * at(ix, iy + 1) + fx * at(ix + 1, iy + 1));
}

describe('farm patches on the composed atlas', () => {
  it('draws the ring through the atlas columns and the farm itself through the solid one', () => {
    const assets = shoreAssets({ 1: TEST_RAMP, 3: TEST_RAMP });
    const farm = {
      name: 'Farm1', terrainId: 7, texture: 'terrain/Farm1.png', image: 'terrain/Farm1.png',
      dimensions: [6, 6] as [number, number], blendPriority: 186, blendType: 1,
      minimapColor: [160, 159, 158] as [number, number, number], overlayMask: null,
    };
    (assets.terrain as Record<string, unknown>).farm = farm;
    const farmTexture = new THREE.DataTexture(new Uint8Array(4 * 4 * 4), 4, 4);
    farmTexture.needsUpdate = true;
    assets.textures.set(farm.image, farmTexture);

    const built = nativeWindowAtlas(assets.blends!, 3)!;
    const layout = nativeMaskLayout(assets.blends!, 3)!;
    const patch = createTerrainPatch(assets, 'farm', 1.5, { x: 2, y: 2 })!;
    expect(patch).toBeDefined();
    const uv = patch!.geometry.getAttribute('uv') as THREE.BufferAttribute;
    const uv1 = patch!.geometry.getAttribute('uv1') as THREE.BufferAttribute;
    const span = 10;   // FARM_TILES_PER_SPAN: farms lay ten tiles to the span

    // The patch spans -1..4; its first quad is the ring's north-west
    // diagonal at local (-1,-1), whose only inside neighbour is the farm's
    // (0,0) across its +x/+y diagonal: bits 0b00010000.
    const cornerColumn = built.columnOf(0b00010000);
    expect(uv.getX(0) * span).toBeCloseTo(1, 5);
    expect(uv.getY(0) * span).toBeCloseTo(1, 5);
    expect(uv1.getX(0)).toBeCloseTo(maskU(layout, cornerColumn, 0), 5);
    expect(uv1.getY(0)).toBeCloseTo(1, 5);
    expect(uv1.getX(1)).toBeCloseTo(maskU(layout, cornerColumn, 1), 5);

    // A ring tile along an edge, local (-1,1): the farm lies across its
    // +x edge, and the +x/+y and +x/-y diagonals are suppressed by it:
    // bits 0b00100000.
    const edgeVertex = findQuadVertex(uv, span, 1, 3);
    expect(edgeVertex).toBeGreaterThanOrEqual(0);
    expect(uv1.getX(edgeVertex)).toBeCloseTo(maskU(layout, built.columnOf(0b00100000), 0), 5);

    // The farm's own tiles sample the atlas's solid column.
    const insideVertex = findQuadVertex(uv, span, 3, 3);
    expect(insideVertex).toBeGreaterThanOrEqual(0);
    expect(uv1.getX(insideVertex)).toBeCloseTo(maskU(layout, built.solid, 0), 5);
  });
});

/** The first vertex of the patch quad whose north corner sits at absolute
 * world (x, y): the patch's uv is absolute over the farm span. */
function findQuadVertex(uv: THREE.BufferAttribute, span: number, x: number, y: number): number {
  for (let vertex = 0; vertex < uv.count; vertex += 6) {
    if (Math.abs(uv.getX(vertex) * span - x) < 1e-6 && Math.abs(uv.getY(vertex) * span - y) < 1e-6) return vertex;
  }
  return -1;
}
