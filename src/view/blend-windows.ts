/**
 * Composed blend windows, built from a family's own authored fade ramp.
 *
 * The owned DE terrain-blend sheets carry their fades as border bands. The
 * renderer used to cut one fixed window per configuration out of those
 * sheets; the cuts did not agree across shared tile edges (#320): two
 * windows taken from different parts of a sheet realize the fade at
 * different depths, so where a beach tile drawing a two-edge window met a
 * beach tile drawing a corner window the alpha stepped 0.36 across their
 * common edge, and a two-edge window against a plain single-edge window
 * stepped 0.36 for landland the same way (#284's pale tile-grid seams). A
 * tile blending two neighbours of one family composited its windows over
 * each other, where the neighbour across the edge presents the union of the
 * same influences, so those joins stepped too.
 *
 * The fix keeps only what the sheets author and composes the rest: one
 * canonical ramp per family, read from the sheet's complete border bands,
 * and every configuration's window built from it.
 *
 *   edge fade for a water edge in direction d:   alpha = r(distance from that edge)
 *   wedge for a diagonal water neighbour:        product of its two bordering edge fades
 *   a configuration's field:                     the maximum over its contributions
 *
 * The maximum is the union of the influences, which is why the engine's
 * corner rule (a corner neighbour ignored when either edge beside it already
 * blends) becomes a redundancy here rather than a loss: a wedge is the
 * product of two edge fades, so it never exceeds either of them. One window
 * per configuration also means a tile never composites two windows of one
 * family, which is what let the union and the over-composite disagree at a
 * shared edge.
 *
 * Both sides of every shared tile edge then evaluate the same world-anchored
 * field: a water rectangle that matters along an edge lies within a tile of
 * it, so it neighbours both tiles, and each side's configuration sees it
 * with the same rectangle geometry. The edges agree byte for byte; the
 * `blend-join` test enumerates every adjoining configuration pair to prove
 * it. The ramp is authored content; nothing is smoothed, remapped or
 * synthesized.
 */

/** The authored fade of one family: `ramp[t]` is the overlay alpha at the
 * fraction `t` of the way from a tile's far side to its blend edge, so
 * `ramp[0]` is 0 and `ramp[ramp.length - 1]` is 1. The length is the
 * family's window size in pixels (64, or 96 for the shore family). */
export type BlendRamp = number[];

/** Neighbour bits as `world.ts` numbers them: 0 north tip, 1 north-east
 * edge, 2 east tip, 3 south-east edge, 4 south tip, 5 south-west edge, 6
 * west tip, 7 north-west edge, as world offsets. Edges are the odd bits. */
const EDGE_BITS = [1, 3, 5, 7] as const;
const CORNER_BITS = [0, 2, 4, 6] as const;
/** Each corner's two bordering edge bits. */
const CORNER_EDGES: Record<number, [number, number]> = { 0: [7, 1], 2: [1, 3], 4: [5, 3], 6: [5, 7] };
/** The pattern whose four edge neighbours all blend: the authored hole. */
export const SURROUNDED_BITS = 0b10101010;

/**
 * The overlay alpha of the composed window for `bits`, as `tile x tile`
 * bytes, row-major with image row 0 at the tile's -y side: index
 * `y * tile + x`, where image col is world +x and image row is world +y.
 */
export function windowField(bits: number, ramp: BlendRamp): Uint8Array {
  const tile = ramp.length;
  const out = new Uint8Array(tile * tile);
  for (let y = 0; y < tile; y++) {
    const v = y / (tile - 1);
    for (let x = 0; x < tile; x++) {
      const u = x / (tile - 1);
      let alpha = 0;
      for (const bit of EDGE_BITS) {
        if (bits & (1 << bit)) alpha = Math.max(alpha, ramp[rampIndex(edgeSample(bit, u, v), tile)]);
      }
      for (const bit of CORNER_BITS) {
        if (bits & (1 << bit)) {
          const [a, b] = CORNER_EDGES[bit];
          alpha = Math.max(alpha, ramp[rampIndex(edgeSample(a, u, v), tile)] * ramp[rampIndex(edgeSample(b, u, v), tile)]);
        }
      }
      out[y * tile + x] = Math.round(alpha * 255);
    }
  }
  return out;
}

/** The ramp fraction an edge fade reads at (u, v) for its bit: the
 * distance from the tile's far side to its blend edge. A fade rising
 * toward +x (the +x edge, bit 5) reads r(u); toward -x, r(1 - u); the
 * same for +y reading r(v) and -y reading r(1 - v). */
function edgeSample(bit: number, u: number, v: number): number {
  return bit === 1 ? 1 - u : bit === 3 ? v : bit === 5 ? u : 1 - v;
}

function rampIndex(fraction: number, tile: number): number {
  return Math.round(Math.min(1, Math.max(0, fraction)) * (tile - 1));
}

/** One family's native window atlas: the composed fields laid left to
 * right, then the authored four-edge hole, then the solid window. */
export interface NativeWindowAtlas {
  /** Column index per neighbour-bit pattern; -1 where nothing blends. */
  columnOf: (bits: number) => number;
  /** The window's side in pixels (the ramp's length). */
  tile: number;
  /** Pixels of replicated gutter either side of every column. */
  gutter: number;
  /** The columns in atlas order, each `tile` tall. */
  columns: Uint8Array[];
  /** The whole-window column (the four-edge hole). */
  hole: number;
  /** The opaque column. */
  solid: number;
}

/**
 * Compose every neighbour-bit pattern's window over `ramp`, deduplicate
 * byte-identical fields into columns, and reserve the last two columns for
 * the authored four-edge hole and the solid window. Patterns carrying all
 * four edge bits take the hole, whose authored interior keeps a surrounded
 * tile's centre (an islet) rather than the union's mid-fade middle.
 */
export function composeNativeWindows(ramp: BlendRamp, hole?: Uint8Array): NativeWindowAtlas {
  const tile = ramp.length;
  const gutter = 2;
  const columns: Uint8Array[] = [];
  const map = new Int16Array(256).fill(-1);
  for (let bits = 1; bits < 256; bits++) {
    if ((bits & SURROUNDED_BITS) === SURROUNDED_BITS) continue; // takes the hole
    const field = windowField(bits, ramp);
    let column = -1;
    for (let existing = 0; existing < columns.length; existing++) {
      if (bytesEqual(field, columns[existing])) {
        column = existing;
        break;
      }
    }
    if (column < 0) {
      column = columns.length;
      columns.push(field);
    }
    map[bits] = column;
  }
  const holeField = hole && hole.length === tile * tile ? hole : windowField(SURROUNDED_BITS, ramp);
  const holeColumn = columns.length;
  columns.push(holeField);
  const solidColumn = columns.length;
  columns.push(new Uint8Array(tile * tile).fill(255));
  return {
    columnOf: (bits: number) => ((bits & SURROUNDED_BITS) === SURROUNDED_BITS ? holeColumn : map[bits & 0xff]),
    tile, gutter, columns, hole: holeColumn, solid: solidColumn,
  };
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
