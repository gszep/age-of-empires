/**
 * Deterministic Auto Scout exploration using strictly player-known fog state.
 *
 * Target selection and routing read only the owning player's explored tiles,
 * terrain on explored tiles, currently visible/allied static obstacles, and
 * fogged memory snapshots — never unexplored terrain or hidden enemy/Gaia
 * entities. Zero simulation RNG is consumed; ties break by tile index.
 */
import { groundAllows, isBuilding, isUnit, NODE_OF_RESOURCE, restrictionOf } from './data';
import { rulesForPlayer } from './civilizations';
import { unitRulesForEntity } from './rules';
import { isEntityVisible, lineOfSightOf } from './visibility';
import { distance, halfExtent, isBlocked, nearestFreeTile, type NavGrid } from './nav';
import { sameSide, visibilityFor } from './army-teams';
import type { BuildingKind, DeepReadonly, Entity, GameState, PlayerId, Point, ReadonlyGameState } from './types';

/** DAT units carrying trait bit 16 (Auto Scout): Scout Cavalry line (448/546/441),
 * Eagle Scout line (751/752/753), Winged Hussar (1707), and Inca Champi Scout
 * line (2550/2588/2552/2554). Checked alongside datClass 47 and civ startingScout
 * without altering FALLBACK_RULES hashes. */
const AUTO_SCOUT_DAT_IDS = new Set([448, 546, 441, 751, 752, 753, 1707, 2550, 2588, 2552, 2554]);
const AUTO_SCOUT_KINDS = new Set<string>([
  'scout-cavalry', 'light-cavalry', 'dat-unit-441',
  'dat-unit-2550', 'dat-unit-2588', 'dat-unit-2552', 'dat-unit-2554',
]);

/** Whether this owned living unit supports the Auto Scout command. */
export function canAutoScout(state: ReadonlyGameState, entity: DeepReadonly<Entity>): boolean {
  if (entity.dead || entity.owner === 0 || !isUnit(entity.kind)) return false;
  if (AUTO_SCOUT_KINDS.has(entity.kind)) return true;
  const rules = unitRulesForEntity(state, entity);
  if (rules.datClass === 47) return true;
  if (rules.datId !== undefined && AUTO_SCOUT_DAT_IDS.has(rules.datId)) return true;
  return rulesForPlayer(state, entity.owner).civilization.startingScout === entity.kind;
}

function stampFootprint(
  grid: NavGrid, x: number, y: number, half: { x: number; y: number },
  gateOpening?: number,
): void {
  const minX = Math.max(0, Math.floor(x - half.x + 1e-6));
  const maxX = Math.min(grid.width - 1, Math.ceil(x + half.x - 1e-6) - 1);
  const minY = Math.max(0, Math.floor(y - half.y + 1e-6));
  const maxY = Math.min(grid.height - 1, Math.ceil(y + half.y - 1e-6) - 1);
  for (let ty = minY; ty <= maxY; ty++) {
    for (let tx = minX; tx <= maxX; tx++) {
      if (gateOpening !== undefined) {
        const along = half.x > half.y ? tx + 0.5 - x : ty + 0.5 - y;
        if (Math.abs(along) < gateOpening) continue;
      }
      grid.blocked[ty * grid.width + tx] = 1;
    }
  }
}

/**
 * Walkability grid built strictly from what `owner` legitimately knows:
 * - Unexplored tiles are treated as blocked (their terrain is never read).
 * - Explored tiles obey the unit's terrain restriction row.
 * - Static obstacles include visible/allied buildings & resources and fogged
 *   remembered buildings & resources; unseen enemy/Gaia entities are ignored.
 */
export function buildKnownNavGrid(state: GameState, owner: PlayerId, restriction: number): NavGrid {
  const width = state.width;
  const height = state.height;
  const size = width * height;
  const blocked = new Uint8Array(size);
  const visibility = visibilityFor(state, owner);
  const explored = visibility.explored;
  const rules = rulesForPlayer(state, owner);
  const hasTerrain = state.terrain.length === size;
  const terrainRefused = new Map<number, boolean>();

  for (let i = 0; i < size; i++) {
    if (explored[i] !== 1) {
      blocked[i] = 1;
      continue;
    }
    if (hasTerrain) {
      const id = state.terrain[i];
      let refused = terrainRefused.get(id);
      if (refused === undefined) {
        refused = !groundAllows(rules, restriction, id);
        terrainRefused.set(id, refused);
      }
      if (refused) blocked[i] = 1;
    }
  }

  const grid: NavGrid = { width, height, blocked };
  const visibleIds = new Set<number>();

  for (const entity of state.entities) {
    if (entity.dead) continue;
    if (!isBuilding(entity.kind) && entity.kind !== 'resource') continue;
    if (!isEntityVisible(state, owner, entity)) continue;
    visibleIds.add(entity.id);
    const building = entity.convertedBuildingRules
      ?? rulesForPlayer(state, entity.owner).buildings[entity.kind as BuildingKind];
    if (building?.passable) continue;
    const open = entity.buildProgress === undefined && building?.passableForOwner && !entity.gateLocked
      && (entity.gateState === 'open' || (sameSide(state, entity.owner, owner) && entity.gateState !== 'blocked'));
    if (open && building.gateOpening === undefined) continue;
    stampFootprint(grid, entity.position.x, entity.position.y, halfExtent(entity),
      open ? building.gateOpening : undefined);
  }

  for (const remembered of Object.values(visibility.memory)) {
    if (visibleIds.has(remembered.id)) continue;
    if (!isBuilding(remembered.kind) && remembered.kind !== 'resource') continue;
    const tx = Math.floor(remembered.x);
    const ty = Math.floor(remembered.y);
    if (tx >= 0 && ty >= 0 && tx < width && ty < height && visibility.visible[ty * width + tx] === 1) continue;
    if (remembered.kind === 'resource') {
      const nodeKind = remembered.node ?? NODE_OF_RESOURCE[remembered.resource ?? 'wood'];
      const radius = rulesForPlayer(state, 0).nodes[nodeKind]?.radius ?? 0.45;
      stampFootprint(grid, remembered.x, remembered.y, { x: radius, y: radius });
    } else {
      const bRules = rulesForPlayer(state, remembered.owner).buildings[remembered.kind as BuildingKind];
      if (bRules?.passable) continue;
      const half = bRules?.footprint ?? { x: bRules?.radius ?? 1, y: bRules?.radius ?? 1 };
      stampFootprint(grid, remembered.x, remembered.y, half);
    }
  }

  return grid;
}

interface BfsWorkspace {
  dist: Int32Array;
  queue: Uint32Array;
  border: Uint8Array;
}

let bfsWorkspace: BfsWorkspace | undefined;
function prepareBfs(size: number): BfsWorkspace {
  if (!bfsWorkspace || bfsWorkspace.dist.length < size) {
    bfsWorkspace = {
      dist: new Int32Array(size),
      queue: new Uint32Array(size),
      border: new Uint8Array(size),
    };
  }
  bfsWorkspace.dist.fill(-1, 0, size);
  bfsWorkspace.border.fill(0, 0, size);
  return bfsWorkspace;
}

/** Deterministic starting heading when a scout has no prior Auto Scout heading. */
function initialHeading(state: GameState, entity: Entity): Point {
  const owner = entity.owner as PlayerId;
  let home: Entity | undefined;
  let best = Infinity;
  for (const candidate of state.entities) {
    if (candidate.dead || candidate.owner !== owner || candidate.kind !== 'town-center') continue;
    const d = distance(entity.position, candidate.position);
    if (d < best || (d === best && home && candidate.id < home.id)) {
      best = d;
      home = candidate;
    }
  }
  if (home && best > 0.5) {
    return {
      x: (entity.position.x - home.position.x) / best,
      y: (entity.position.y - home.position.y) / best,
    };
  }
  const angle = ((entity.id * 2.399963229728653) % (Math.PI * 2));
  return { x: Math.cos(angle), y: Math.sin(angle) };
}

/** Whether standing at `target` still covers at least one unexplored tile within sight. */
export function targetStillReveals(state: GameState, entity: Entity, target: Point): boolean {
  const owner = entity.owner as PlayerId;
  const explored = visibilityFor(state, owner).explored;
  const w = state.width;
  const h = state.height;
  const los = lineOfSightOf(state, entity);
  const losSq = los * los;
  const minX = Math.max(0, Math.floor(target.x - los));
  const maxX = Math.min(w - 1, Math.ceil(target.x + los));
  const minY = Math.max(0, Math.floor(target.y - los));
  const maxY = Math.min(h - 1, Math.ceil(target.y + los));
  for (let y = minY; y <= maxY; y++) {
    for (let x = minX; x <= maxX; x++) {
      if (explored[y * w + x] === 1) continue;
      const dx = x + 0.5 - target.x;
      const dy = y + 0.5 - target.y;
      if (dx * dx + dy * dy <= losSq) return true;
    }
  }
  return false;
}

export interface AutoScoutChoice {
  target: Point;
  heading: Point;
  grid: NavGrid;
}

/**
 * Choose the next reachable frontier tile for an auto-scouting unit using
 * strictly player-known exploration and obstacles.
 *
 * - Tier 1: reachable known-walkable explored tile adjacent (8-connected) to
 *   at least one unexplored tile.
 * - Tier 2 (fallback only when Tier 1 is empty): reachable known-walkable tile
 *   along a shoreline or thin barrier whose line of sight still uncovers at
 *   least one unexplored tile beyond the barrier.
 *
 * Returns `undefined` when no reachable unexplored ground remains.
 */
export function pickAutoScoutTarget(
  state: GameState,
  entity: Entity,
  options?: { excludeVisibleNow?: boolean },
): AutoScoutChoice | undefined {
  const owner = entity.owner as PlayerId;
  const restriction = restrictionOf(rulesForPlayer(state, owner), entity);
  const knownGrid = buildKnownNavGrid(state, owner, restriction);
  const start = nearestFreeTile(knownGrid, entity.position);
  if (!start) return undefined;
  if (distance(entity.position, { x: start.x + 0.5, y: start.y + 0.5 }) > 2.5) return undefined;

  const w = state.width;
  const h = state.height;
  const size = w * h;
  const explored = visibilityFor(state, owner).explored;
  const los = lineOfSightOf(state, entity);
  const losSq = los * los;
  const cx = entity.position.x;
  const cy = entity.position.y;
  const excludeVisibleNow = options?.excludeVisibleNow ?? false;

  const isUnexplored = (x: number, y: number): boolean => {
    const idx = y * w + x;
    if (explored[idx] === 1) return false;
    if (excludeVisibleNow) {
      const dx = x + 0.5 - cx;
      const dy = y + 0.5 - cy;
      if (dx * dx + dy * dy <= losSq) return false;
    }
    return true;
  };

  const failedList = entity.order.kind === 'auto-scout' ? entity.order.failed : undefined;
  const failed = failedList?.length ? new Set(failedList) : undefined;

  // Deterministic spread when multiple owned scouts are auto-scouting concurrently.
  const otherTargets: Point[] = [];
  for (const other of state.entities) {
    if (other.dead || other.id === entity.id || other.owner !== owner) continue;
    if (other.order.kind === 'auto-scout' && other.order.target) {
      otherTargets.push(other.order.target);
    }
  }
  const spreadRadiusSq = (los * 2) * (los * 2);

  const heading = (entity.order.kind === 'auto-scout' && entity.order.heading)
    ? entity.order.heading
    : initialHeading(state, entity);

  const ws = prepareBfs(size);
  const { dist, queue, border } = ws;
  const startIdx = start.y * w + start.x;
  dist[startIdx] = 0;
  let head = 0;
  let tail = 0;
  queue[tail++] = startIdx;

  let bestIdx = -1;
  let bestScore = Infinity;

  while (head < tail) {
    const current = queue[head++];
    const d = dist[current];
    // Lower bound on any future tile's score is `d - 2.5 - 2.0` (dot <= 1,
    // unexploredNeighbors <= 8, otherPenalty >= 0). Stop expanding once no
    // deeper frontier can ever improve `bestScore` (exact equivalence, #423).
    if (bestIdx !== -1 && d > bestScore + 4.5 + 1e-6) break;
    const x = current % w;
    const y = (current - x) / w;
    let unexploredNeighbors = 0;
    let touchesBlocked = false;

    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        if (dx === 0 && dy === 0) continue;
        const nx = x + dx;
        const ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
        if (isUnexplored(nx, ny)) unexploredNeighbors++;
        if (isBlocked(knownGrid, nx, ny)) {
          touchesBlocked = true;
          continue;
        }
        // Match nav.ts: diagonal motion never cuts blocked orthogonal corners.
        if (dx !== 0 && dy !== 0 && (isBlocked(knownGrid, x + dx, y) || isBlocked(knownGrid, x, y + dy))) {
          continue;
        }
        const nIdx = ny * w + nx;
        if (dist[nIdx] !== -1) continue;
        dist[nIdx] = d + 1;
        queue[tail++] = nIdx;
      }
    }

    if (touchesBlocked) border[current] = 1;
    if (d === 0 || unexploredNeighbors === 0 || failed?.has(current)) continue;

    const px = x + 0.5;
    const py = y + 0.5;
    const vx = px - cx;
    const vy = py - cy;
    const len = Math.hypot(vx, vy);
    const dot = len > 1e-6 ? (vx * heading.x + vy * heading.y) / len : 0;
    let otherPenalty = 0;
    for (const target of otherTargets) {
      const ox = px - target.x;
      const oy = py - target.y;
      if (ox * ox + oy * oy <= spreadRadiusSq) {
        otherPenalty = 12;
        break;
      }
    }
    const score = d - dot * 2.5 - unexploredNeighbors * 0.25 + otherPenalty;
    if (score < bestScore - 1e-9 || (Math.abs(score - bestScore) <= 1e-9 && (bestIdx === -1 || current < bestIdx))) {
      bestScore = score;
      bestIdx = current;
    }
  }

  // Tier 2 fallback: only when no direct walkable frontier exists, check
  // shoreline/woodline tiles whose sight ring still reaches unexplored tiles
  // across a thin barrier. Safety margin 0.5 guarantees updateVisibility marks
  // those tiles explored on arrival.
  if (bestIdx === -1 && los >= 1.5) {
    const peekRadius = Math.max(1, los - 0.5);
    const peekSq = peekRadius * peekRadius;
    const rCeil = Math.ceil(peekRadius);
    for (let i = 0; i < tail; i++) {
      const current = queue[i];
      const d = dist[current];
      if (d === 0 || !border[current] || failed?.has(current)) continue;
      const x = current % w;
      const y = (current - x) / w;
      const px = x + 0.5;
      const py = y + 0.5;
      const minX = Math.max(0, x - rCeil);
      const maxX = Math.min(w - 1, x + rCeil);
      const minY = Math.max(0, y - rCeil);
      const maxY = Math.min(h - 1, y + rCeil);
      let reveals = false;
      outer: for (let uy = minY; uy <= maxY; uy++) {
        for (let ux = minX; ux <= maxX; ux++) {
          if (!isUnexplored(ux, uy)) continue;
          const dx = ux + 0.5 - px;
          const dy = uy + 0.5 - py;
          if (dx * dx + dy * dy <= peekSq) {
            reveals = true;
            break outer;
          }
        }
      }
      if (!reveals) continue;
      const vx = px - cx;
      const vy = py - cy;
      const len = Math.hypot(vx, vy);
      const dot = len > 1e-6 ? (vx * heading.x + vy * heading.y) / len : 0;
      let otherPenalty = 0;
      for (const target of otherTargets) {
        const ox = px - target.x;
        const oy = py - target.y;
        if (ox * ox + oy * oy <= spreadRadiusSq) {
          otherPenalty = 12;
          break;
        }
      }
      const score = d - dot * 2.5 + otherPenalty;
      if (score < bestScore - 1e-9 || (Math.abs(score - bestScore) <= 1e-9 && (bestIdx === -1 || current < bestIdx))) {
        bestScore = score;
        bestIdx = current;
      }
    }
  }

  if (bestIdx === -1) return undefined;
  const tx = (bestIdx % w) + 0.5;
  const ty = Math.floor(bestIdx / w) + 0.5;
  const dx = tx - cx;
  const dy = ty - cy;
  const len = Math.hypot(dx, dy);
  const nextHeading = len > 1e-6
    ? { x: Math.round((dx / len) * 1000) / 1000, y: Math.round((dy / len) * 1000) / 1000 }
    : { x: heading.x, y: heading.y };
  return { target: { x: tx, y: ty }, heading: nextHeading, grid: knownGrid };
}
