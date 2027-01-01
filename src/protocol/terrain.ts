import type { PlayerId, ReadonlyGameState } from '../sim/types';
import type { PlayerObservation, TerrainRun } from './types';
import { seatValue } from '../sim/army-teams';

/** Row runs keep large unexplored surveyed maps compact. Unknown terrain and
 * elevation both use -1; no hidden neighbour participates in the encoding.
 */
export function observedTerrain(state: ReadonlyGameState, player: PlayerId): TerrainRun[][] {
  seatValue(state.players, player);
  const width = state.width;
  const height = state.height;
  const rows: TerrainRun[][] = new Array(height);
  const explored = seatValue(state.visibility, player).explored;
  const terrainGrid = state.terrain;
  const elevationGrid = state.elevation;
  for (let y = 0; y < height; y++) {
    const row: TerrainRun[] = [];
    if (width > 0) {
      const rowOffset = y * width;
      const k0 = explored[rowOffset] && terrainGrid[rowOffset] !== undefined;
      let runLen = 1;
      let runTerrain = k0 ? terrainGrid[rowOffset] : -1;
      let runHeight = k0 ? (elevationGrid ? (elevationGrid[rowOffset] ?? 0) : 0) : -1;
      for (let x = 1; x < width; x++) {
        const index = rowOffset + x;
        const known = explored[index] && terrainGrid[index] !== undefined;
        const terrain = known ? terrainGrid[index] : -1;
        const level = known ? (elevationGrid ? (elevationGrid[index] ?? 0) : 0) : -1;
        if (terrain === runTerrain && level === runHeight) {
          runLen++;
        } else {
          row.push([runLen, runTerrain, runHeight]);
          runLen = 1;
          runTerrain = terrain;
          runHeight = level;
        }
      }
      row.push([runLen, runTerrain, runHeight]);
    }
    rows[y] = row;
  }
  return rows;
}

export interface TerrainGrid { width: number; height: number; tiles: Int32Array; elevation: Float64Array }

export function decodeObservedTerrain(observation: Pick<PlayerObservation, 'mapWidth' | 'mapHeight' | 'terrain'>): TerrainGrid | undefined {
  const { mapWidth: width, mapHeight: height, terrain } = observation;
  if (!terrain || !Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0 || terrain.length !== height) return;
  const tiles = new Int32Array(width * height).fill(-1);
  const elevation = new Float64Array(width * height).fill(-1);
  for (let y = 0; y < height; y++) {
    let x = 0;
    const rowOffset = y * width;
    const rowRuns = terrain[y];
    for (let i = 0, rLen = rowRuns.length; i < rLen; i++) {
      const [length, tile, level] = rowRuns[i];
      if (!Number.isInteger(length) || length < 1 || x + length > width || !Number.isInteger(tile) || tile < -1 || !Number.isFinite(level)) return;
      const start = rowOffset + x;
      const end = start + length;
      if (tile !== -1) tiles.fill(tile, start, end);
      if (level !== -1) elevation.fill(level, start, end);
      x += length;
    }
    if (x !== width) return;
  }
  return { width, height, tiles, elevation };
}
