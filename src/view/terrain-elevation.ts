/**
 * Terrain elevation sampling shared by the ground mesh, shore foam and the
 * sprite/effects views: one authoritative corner and interpolated height, and
 * the pixel lift of one terrain level. Extracted from `world.ts` so `foam.ts`
 * can share it without a `world.ts <-> foam.ts` import cycle (#378).
 */
import { TILE_H } from './iso';
import type { ReadonlyGameState } from '../sim/types';

// One terrain level uses the same vertical scale as one world-height unit for
// projectiles: half a tile face in this dimetric projection.
export const ELEVATION_PIXELS = TILE_H / 2;

export function cornerElevation(state: ReadonlyGameState, x: number, y: number): number {
  const { width, height, elevation } = state;
  if (!elevation || elevation.length === 0) return 0;
  let total = 0;
  let count = 0;
  const y0 = y - 1;
  const x0 = x - 1;
  if (y0 >= 0 && y0 < height) {
    const row0 = y0 * width;
    if (x0 >= 0 && x0 < width) { total += elevation[row0 + x0] ?? 0; count++; }
    if (x >= 0 && x < width) { total += elevation[row0 + x] ?? 0; count++; }
  }
  if (y >= 0 && y < height) {
    const row1 = y * width;
    if (x0 >= 0 && x0 < width) { total += elevation[row1 + x0] ?? 0; count++; }
    if (x >= 0 && x < width) { total += elevation[row1 + x] ?? 0; count++; }
  }
  return count ? total / count : 0;
}

/**
 * Piecewise planar height interpolation using triangle-based linear
 * interpolation. Renders smooth slopes within each tile's two triangles:
 * - Triangle 1 (NWS): corners (x,y), (x+1,y), (x+1,y+1)
 * - Triangle 2 (NSE): corners (x,y), (x+1,y+1), (x,y+1)
 * Each triangle is a planar surface; height is linear within it.
 * Uses corner elevation averages, same as terrain mesh vertex heights.
 */
export function interpolatedElevationAt(
  state: ReadonlyGameState, px: number, py: number,
): number {
  if (state.width <= 0 || state.height <= 0 || !state.elevation || state.elevation.length === 0) return 0;
  // Keep the last tile at the exact right/bottom edge, with fraction 1.
  // Outside the board extend its rim height, never a tile-centre step.
  const x = Math.max(0, Math.min(state.width, px));
  const y = Math.max(0, Math.min(state.height, py));
  const tx = Math.min(Math.floor(x), state.width - 1);
  const ty = Math.min(Math.floor(y), state.height - 1);
  const fx = x - tx;
  const fy = y - ty;

  // Get the four corner elevations for this tile
  const h00 = cornerElevation(state, tx, ty);        // (0, 0) corner
  const h10 = cornerElevation(state, tx + 1, ty);    // (1, 0) corner
  const h11 = cornerElevation(state, tx + 1, ty + 1); // (1, 1) corner
  const h01 = cornerElevation(state, tx, ty + 1);    // (0, 1) corner

  // Determine which triangle contains the point and interpolate linearly
  if (fx >= fy) {
    // Triangle 1: vertices (0,0,h00), (1,0,h10), (1,1,h11)
    // Plane equation: z = h00 + (h10 - h00)*fx + (h11 - h10)*fy
    return h00 + (h10 - h00) * fx + (h11 - h10) * fy;
  } else {
    // Triangle 2: vertices (0,0,h00), (1,1,h11), (0,1,h01)
    // Plane equation: z = h00 + (h11 - h01)*fx + (h01 - h00)*fy
    return h00 + (h11 - h01) * fx + (h01 - h00) * fy;
  }
}
