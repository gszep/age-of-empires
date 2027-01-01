/**
 * Presentation-only helpers for building placement ghosts, wall-drag previews,
 * and human-readable placement refusal notices. Zero simulation or replay impact.
 */
import { placementLegal, shortfall } from '../sim/game';
import { buildingLimitReached, buildingRulesFor } from '../sim/rules';
import { playerFor } from '../sim/army-teams';
import { describeBuildingPrerequisites } from './command-help';
import { displayName } from './names';
import type { BuildingKind, GameState, PlayerId, Point, ResourceKind } from '../sim/types';

export const GHOST_LEGAL_TINT = 0x7fff9e;
export const GHOST_ILLEGAL_TINT = 0xff5f5f;

export interface PlacementGhostStatus {
  legal: boolean;
  tint: number;
  reason?: string;
}

export interface WallDragTileStatus {
  tile: Point;
  legal: boolean;
  affordable: boolean;
  tint: number;
  reason?: string;
}

/**
 * Evaluate whether a building ghost at `target` is legal and affordable,
 * returning the preview tint and a concrete refusal reason when illegal.
 */
export function evaluatePlacementGhost(
  state: GameState,
  owner: PlayerId,
  kind: BuildingKind,
  target: Point,
  orientation: 'x' | 'y' = 'x',
  nameOf: (kind: BuildingKind) => string = displayName,
): PlacementGhostStatus {
  const missingPrereqs = describeBuildingPrerequisites(state, owner, kind, nameOf);
  if (missingPrereqs.length) {
    return { legal: false, tint: GHOST_ILLEGAL_TINT, reason: missingPrereqs[0] };
  }
  if (buildingLimitReached(state, owner, kind)) {
    return { legal: false, tint: GHOST_ILLEGAL_TINT, reason: `${nameOf(kind)} limit reached` };
  }
  const legal = placementLegal(state, kind, target, orientation, owner);
  if (!legal.ok) {
    return { legal: false, tint: GHOST_ILLEGAL_TINT, reason: legal.reason ?? 'Cannot build here' };
  }
  const cost = buildingRulesFor(state, owner, kind).cost;
  const short = shortfall(state, owner, cost);
  if (short) {
    return { legal: false, tint: GHOST_ILLEGAL_TINT, reason: `not enough ${short}` };
  }
  return { legal: true, tint: GHOST_LEGAL_TINT };
}

/**
 * Evaluate each tile in a wall drag line for both terrain/obstruction legality
 * and cumulative resource affordability along the dragged line.
 */
export function evaluateWallDragPreview(
  state: GameState,
  owner: PlayerId,
  kind: BuildingKind,
  tiles: readonly Point[],
): WallDragTileStatus[] {
  const cost = buildingRulesFor(state, owner, kind).cost;
  const player = playerFor(state, owner);
  const remaining: Record<ResourceKind, number> = {
    food: player.food,
    wood: player.wood,
    gold: player.gold,
    stone: player.stone,
  };
  const resources: readonly ResourceKind[] = ['food', 'wood', 'stone', 'gold'];

  return tiles.map(tile => {
    const check = placementLegal(state, kind, tile, 'x', owner);
    if (!check.ok) {
      return { tile, legal: false, affordable: true, tint: GHOST_ILLEGAL_TINT, reason: check.reason };
    }
    const short = resources.find(r => remaining[r] < cost[r]);
    if (short) {
      return { tile, legal: true, affordable: false, tint: GHOST_ILLEGAL_TINT, reason: `not enough ${short}` };
    }
    for (const r of resources) remaining[r] -= cost[r];
    return { tile, legal: true, affordable: true, tint: GHOST_LEGAL_TINT };
  });
}
