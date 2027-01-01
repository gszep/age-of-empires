import { distance, entityGrid, isBlocked, nearestFreeTile, terrainLayer, type NavGrid } from './nav';
import type { Entity, GameState, PlayerId, Point } from './types';

/**
 * Chosen clearance (in tiles) beyond the sum of adjacent unit radii in a
 * v19 (`controlFeelVersion`) group-move formation (#333).
 *
 * Chosen geometry, not recovered native AoE2:DE formation rules:
 * - For `r = 0.2` infantry/villagers, slot centres sit `0.52` tiles apart so
 *   adjacent columns span distinct lanes and settle without post-arrival
 *   separation pushes, while a 6-unit (3×2) group stays within `0.59` tiles
 *   of the clicked target (`<= 1.08`).
 */
export const FORMATION_GAP = 0.12;

export interface FormationMember {
  id: number;
  radius: number;
  origin: Point;
}

/**
 * Compute deterministic line/column formation slots centred on `target` for a
 * group of 2+ units sharing one passability grid (#333).
 *
 * - Layout: `columns = ceil(sqrt(N * 1.5))` across the front (perpendicular to
 *   the group-centroid -> target march vector) by `rows = ceil(N / columns)`
 *   deep.
 * - Assignment: units project onto the march axis (front-most ranks first) and
 *   lateral right-hand axis (left-to-right within each rank), breaking ties by
 *   ascending `id` so stacked groups are invariant to selection order while
 *   spread groups wheel or reverse without unnecessary path crossing.
 * - Sizing: per-row depth uses each row's maximum `radius`; per-column lateral
 *   spacing accumulates adjacent `r_a + r_b + FORMATION_GAP` and centres each
 *   row around `0`, keeping mixed-radii groups overlap-free.
 * - Terrain safety: every slot is clamped inside the map and checked against
 *   `grid`; blocked slots fold toward `target` or clamp inside the nearest
 *   reachable free tile near `target`.
 */
export function computeFormationSlots(
  state: Pick<GameState, 'width' | 'height'>,
  members: readonly FormationMember[],
  target: Point,
  grid: NavGrid,
): Map<number, Point> {
  const slots = new Map<number, Point>();
  const count = members.length;
  if (count < 2) return slots;

  const sorted = [...members].sort((a, b) => a.id - b.id);
  let cx = 0;
  let cy = 0;
  for (const member of sorted) {
    cx += member.origin.x;
    cy += member.origin.y;
  }
  cx /= count;
  cy /= count;

  const dx = target.x - cx;
  const dy = target.y - cy;
  const span = Math.hypot(dx, dy);
  const fx = span > 1e-6 ? dx / span : 1;
  const fy = span > 1e-6 ? dy / span : 0;
  const rx = -fy;
  const ry = fx;

  const projected = sorted.map(member => ({
    member,
    forward: (member.origin.x - cx) * fx + (member.origin.y - cy) * fy,
    right: (member.origin.x - cx) * rx + (member.origin.y - cy) * ry,
  }));

  projected.sort((a, b) => {
    const df = b.forward - a.forward;
    return Math.abs(df) > 1e-9 ? df : a.member.id - b.member.id;
  });

  const columns = Math.ceil(Math.sqrt(count * 1.5));
  const rows = Math.ceil(count / columns);
  const rowGroups: (typeof projected)[] = [];
  const rowRadii: number[] = [];

  for (let r = 0; r < rows; r++) {
    const slice = projected.slice(r * columns, (r + 1) * columns);
    slice.sort((a, b) => {
      const dr = a.right - b.right;
      return Math.abs(dr) > 1e-9 ? dr : a.member.id - b.member.id;
    });
    rowGroups.push(slice);
    let maxR = 0;
    for (const item of slice) if (item.member.radius > maxR) maxR = item.member.radius;
    rowRadii.push(maxR);
  }

  const rowDepths: number[] = [0];
  for (let r = 1; r < rows; r++) {
    rowDepths.push(rowDepths[r - 1]! + rowRadii[r - 1]! + rowRadii[r]! + FORMATION_GAP);
  }
  const halfDepth = rowDepths[rows - 1]! / 2;

  const placed: { x: number; y: number; radius: number }[] = [];
  const clampPoint = (x: number, y: number, radius: number): Point => {
    const margin = Math.max(0.25, radius);
    return {
      x: Math.min(state.width - margin, Math.max(margin, x)),
      y: Math.min(state.height - margin, Math.max(margin, y)),
    };
  };
  const anchor = clampPoint(target.x, target.y, 0.25);

  for (let r = 0; r < rows; r++) {
    const group = rowGroups[r]!;
    const laterals: number[] = [0];
    for (let c = 1; c < group.length; c++) {
      laterals.push(
        laterals[c - 1]! + group[c - 1]!.member.radius + group[c]!.member.radius + FORMATION_GAP,
      );
    }
    const midLateral = (laterals[0]! + laterals[group.length - 1]!) / 2;
    const forwardOffset = halfDepth - rowDepths[r]!;

    for (let c = 0; c < group.length; c++) {
      const { member } = group[c]!;
      const rightOffset = laterals[c]! - midLateral;
      const ideal = clampPoint(
        target.x + fx * forwardOffset + rx * rightOffset,
        target.y + fy * forwardOffset + ry * rightOffset,
        member.radius,
      );
      const chosen = resolveWalkableSlot(grid, ideal, anchor, member.radius, placed);
      placed.push({ x: chosen.x, y: chosen.y, radius: member.radius });
      slots.set(member.id, chosen);
    }
  }

  return slots;
}

function resolveWalkableSlot(
  grid: NavGrid,
  ideal: Point,
  anchor: Point,
  radius: number,
  placed: readonly { x: number; y: number; radius: number }[],
): Point {
  if (!isBlocked(grid, Math.floor(ideal.x), Math.floor(ideal.y))) return ideal;

  let fallbackUnblocked: Point | undefined;
  for (const alpha of [0.75, 0.5, 0.25, 0]) {
    const cand = {
      x: anchor.x + (ideal.x - anchor.x) * alpha,
      y: anchor.y + (ideal.y - anchor.y) * alpha,
    };
    if (isBlocked(grid, Math.floor(cand.x), Math.floor(cand.y))) continue;
    fallbackUnblocked ??= cand;
    const clear = placed.every(other => distance(cand, other) >= (radius + other.radius) * 0.85);
    if (clear) return cand;
  }
  if (fallbackUnblocked) return fallbackUnblocked;

  const free = nearestFreeTile(grid, ideal);
  if (free && Math.hypot(free.x + 0.5 - anchor.x, free.y + 0.5 - anchor.y) <= 3.5) {
    const pad = Math.min(0.45, Math.max(0.2, radius));
    return {
      x: Math.min(free.x + 1 - pad, Math.max(free.x + pad, ideal.x)),
      y: Math.min(free.y + 1 - pad, Math.max(free.y + pad, ideal.y)),
    };
  }
  return { ...anchor };
}

/**
 * Partition a multi-unit ground move group by terrain passability restriction
 * so land units and ships each form on legal tiles for their own hull/feet.
 */
export function planGroupFormationSlots(
  state: GameState,
  owner: PlayerId,
  entries: readonly { unit: Entity; origin: Point; restriction: number }[],
  target: Point,
): Map<number, Point> {
  const result = new Map<number, Point>();
  if (entries.length < 2) return result;

  const byRestriction = new Map<number, FormationMember[]>();
  for (const { unit, origin, restriction } of entries) {
    let bucket = byRestriction.get(restriction);
    if (!bucket) {
      bucket = [];
      byRestriction.set(restriction, bucket);
    }
    bucket.push({ id: unit.id, radius: unit.radius, origin });
  }

  for (const [restriction, bucket] of byRestriction) {
    if (bucket.length < 2) continue;
    const layer = terrainLayer(state, restriction, owner);
    const grid = entityGrid(state, undefined, owner, layer);
    for (const [id, point] of computeFormationSlots(state, bucket, target, grid)) {
      result.set(id, point);
    }
  }
  return result;
}

/**
 * Preserve a walker's sub-tile formation lane offset along A* tile-centre
 * waypoints so parallel columns do not collapse onto one shared `+.5` centreline
 * mid-march, clamping away from adjacent blocked walls/water (#333).
 */
export function offsetFormationWaypoints(
  routing: NavGrid,
  waypoints: Point[] | undefined,
  destination: Point,
  radius: number,
): Point[] | undefined {
  if (!waypoints?.length) return waypoints;
  const gx = Math.floor(destination.x);
  const gy = Math.floor(destination.y);
  const last = waypoints[waypoints.length - 1]!;
  if (Math.floor(last.x) !== gx || Math.floor(last.y) !== gy || isBlocked(routing, gx, gy)) {
    return waypoints;
  }
  const subX = destination.x - (gx + 0.5);
  const subY = destination.y - (gy + 0.5);
  if (Math.abs(subX) <= 1e-6 && Math.abs(subY) <= 1e-6) return waypoints;

  const pad = Math.min(0.45, Math.max(0.15, radius));
  return waypoints.map(wp => {
    const tx = Math.floor(wp.x);
    const ty = Math.floor(wp.y);
    let x = Math.min(tx + 0.95, Math.max(tx + 0.05, tx + 0.5 + subX));
    let y = Math.min(ty + 0.95, Math.max(ty + 0.05, ty + 0.5 + subY));
    if (isBlocked(routing, tx - 1, ty)) x = Math.max(x, tx + pad);
    if (isBlocked(routing, tx + 1, ty)) x = Math.min(x, tx + 1 - pad);
    if (isBlocked(routing, tx, ty - 1)) y = Math.max(y, ty + pad);
    if (isBlocked(routing, tx, ty + 1)) y = Math.min(y, ty + 1 - pad);
    return { x, y };
  });
}
