/** Observation-only placement screening. The public command is still final:
 * remembered blockers may be stale and imported profiles can differ from the
 * public default metadata this example strategy knows (as with its prices).
 */
import { BUILDING_RESTRICTION, FALLBACK_RULES, isBuilding, terrainAllows } from './data';
import { elevationAllowsPlacement } from './elevation';
import { decodeObservedTerrain } from '../protocol/terrain';
import type { PlayerObservation } from '../protocol/types';
import type { BuildingKind, Point } from './types';

/** `observeEntity` rounds coordinates to 2 decimal places (`0.01`), so a
 * non-grid obstacle's true position can lie up to 0.005 tiles closer than
 * observed (#369). Exact half-tile grid positions retain exact adjacency. */
const OBSERVATION_ROUNDING_MARGIN = 0.005 + 1e-6;
const onHalfGrid = (p: Point): boolean => Number.isInteger(p.x * 2) && Number.isInteger(p.y * 2);

export function observedBuildingSites(observation: PlayerObservation) {
  const grid = decodeObservedTerrain(observation);
  const maxObs = observation.entities.length + observation.memory.length;
  const obsX = new Float64Array(maxObs);
  const obsY = new Float64Array(maxObs);
  const obsHX = new Float64Array(maxObs);
  const obsHY = new Float64Array(maxObs);
  let obsCount = 0;
  const pushObstacle = (e: { kind: PlayerObservation['entities'][number]['kind']; x: number; y: number; node?: PlayerObservation['entities'][number]['node'] }) => {
    const building = isBuilding(e.kind) ? FALLBACK_RULES.buildings[e.kind] : undefined;
    if (!building && e.kind !== 'resource') return;
    const radius = building?.radius ?? (e.node ? FALLBACK_RULES.nodes[e.node]?.radius : undefined) ?? .5;
    const fp = building?.footprint;
    const margin = onHalfGrid(e) ? 0 : OBSERVATION_ROUNDING_MARGIN;
    obsX[obsCount] = e.x;
    obsY[obsCount] = e.y;
    obsHX[obsCount] = (fp ? fp.x : radius) + margin;
    obsHY[obsCount] = (fp ? fp.y : radius) + margin;
    obsCount++;
  };
  for (let i = 0, len = observation.entities.length; i < len; i++) pushObstacle(observation.entities[i]);
  for (let i = 0, len = observation.memory.length; i < len; i++) pushObstacle(observation.memory[i]);

  return (kind: BuildingKind, at: Point): boolean => {
    if (!grid) return false;
    const rule = FALLBACK_RULES.buildings[kind];
    const fp = rule.footprint;
    const hx = fp ? fp.x : rule.radius;
    const hy = fp ? fp.y : rule.radius;
    if (at.x - hx < 0 || at.y - hy < 0
      || at.x + hx > grid.width || at.y + hy > grid.height) return false;
    const minX = Math.floor(at.x - hx + 1e-6), maxX = Math.ceil(at.x + hx - 1e-6) - 1;
    const minY = Math.floor(at.y - hy + 1e-6), maxY = Math.ceil(at.y + hy - 1e-6) - 1;
    const restriction = rule.terrainRestriction ?? BUILDING_RESTRICTION;
    for (let y = minY; y <= maxY; y++) {
      const rowOffset = y * grid.width;
      for (let x = minX; x <= maxX; x++) {
        const tile = grid.tiles[rowOffset + x];
        // Unknown terrain/elevation is not flat, empty ground.
        if (tile < 0 || !terrainAllows(FALLBACK_RULES, restriction, tile)) return false;
      }
    }
    const half = fp ?? { x: hx, y: hy };
    if (!elevationAllowsPlacement(grid, at, half, rule.hillMode ?? 0)) return false;
    const ax = at.x, ay = at.y;
    for (let i = 0; i < obsCount; i++) {
      if (Math.abs(ax - obsX[i]) < hx + obsHX[i] && Math.abs(ay - obsY[i]) < hy + obsHY[i]) {
        return false;
      }
    }
    return true;
  };
}
