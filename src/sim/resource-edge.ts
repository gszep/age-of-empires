/**
 * Solid resource stand-off for v19 matches (#413, #381).
 *
 * A villager mining, foraging or chopping wood stands outside every gold,
 * stone, berries and tree disc — resource radius plus villager radius — while
 * it approaches, works and walks its load home, and keeps disc contact with
 * every co-worker that is already gathering. Nothing here runs for a state
 * without `solidResourceVersion`: herd, farms, fish and hunts keep the v17
 * anchored-gatherer rules, and so does every replayed or restored older game.
 *
 * Every decision is a pure function of visible state. Standable perimeter
 * slots are enumerated in a fixed order and allocated by legal approach cost
 * with deterministic ties, so a save, a replay and a live match all pick the same
 * one; a worker that starts inside a disc (a loaded save) walks out again
 * over legal steps rather than being teleported.
 */
import { NODE_OF_RESOURCE, TICK_SECONDS, isBuilding, isUnit, restrictionOf, type NodeKind } from './data';
import { rulesForPlayer } from './civilizations';
import {
  distance, findPath, findPathWithinRange, halfExtent, indexForPiles, isSolidCellBlocked as isBlocked,
  navObstacleEpoch, solidPileById, solidPilesFor, someSolidPileInBox, terrainLayer, tileOf, violatesSolidPile,
  type NavGrid, type SolidPile,
} from './nav';
import { getSpatialEntities, isEntityVisible, isTileVisible } from './visibility';
import type { Entity, GameState, PlayerId, Point } from './types';

export type SolidNodeKind = 'gold' | 'stone' | 'berries' | 'tree';

/** The node kinds whose piles are solid ground to a villager (#413, #381). */
export const isSolidNodeKind = (
  node: NodeKind | undefined, version: GameState['solidResourceVersion'] = 3,
): node is SolidNodeKind =>
  !!version && (node === 'gold' || node === 'stone' || node === 'berries' || (version >= 2 && node === 'tree'));

/** The solid mining/foraging/wood node this entity is, if it is one. */
export function solidNodeOf(
  entity: Entity | undefined, version: GameState['solidResourceVersion'] = 3,
): SolidNodeKind | undefined {
  if (!entity || entity.kind !== 'resource') return undefined;
  const node = entity.node ?? NODE_OF_RESOURCE[entity.resourceKind ?? 'wood'];
  return isSolidNodeKind(node, version) ? node : undefined;
}

/** Solid piles and live unit references for this tick: one pass over the
 * entity list, shared by every gatherer, never a per-unit board scan. The
 * unit references are read live — poses and eligibility are current, so no
 * stale snapshot can admit an overlap. A coarse 4x4 flat spatial grid buckets
 * units lazily on first query (queried with >= 1.0 tile movement margin). */
export interface SolidContext {
  piles: SolidPile[];
  units: Entity[];
  villagers?: Entity[];
  version?: 1 | 2 | 3;
  entitiesLen?: number;
  width?: number;
  height?: number;
  unitGridBuilt?: boolean;
  unitGridCols?: number;
  unitGridRows?: number;
  unitCellHead?: Int32Array;
  unitCellNext?: Int32Array;
  maxUnitRadius?: number;
}

const UNIT_CELL_SHIFT = 2; // 4x4 tile cells
const EMPTY_CONTEXT: SolidContext = {
  piles: [], units: [], villagers: [], entitiesLen: 0, width: 0, height: 0,
  unitGridBuilt: false, unitGridCols: 0, unitGridRows: 0, maxUnitRadius: 0,
};
const contextCache = new WeakMap<GameState, { tick: number; context: SolidContext }>();
const unitGridPool = new WeakMap<GameState, { head: Int32Array; next: Int32Array; touched: Int32Array; touchedCount: number }>();

function ensureUnitSpatialIndex(state: GameState, ctx: SolidContext): boolean {
  if (ctx.unitGridBuilt) return ctx.unitCellHead !== undefined;
  ctx.unitGridBuilt = true;
  const units = ctx.units;
  const len = units.length;
  const width = ctx.width ?? 0;
  const height = ctx.height ?? 0;
  if (len <= 24 || width <= 0 || height <= 0) return false;
  const cols = (width >> UNIT_CELL_SHIFT) + 2;
  const rows = (height >> UNIT_CELL_SHIFT) + 2;
  const totalCells = cols * rows;
  let pool = unitGridPool.get(state);
  if (!pool) {
    pool = {
      head: new Int32Array(totalCells).fill(-1),
      next: new Int32Array(Math.max(256, len)),
      touched: new Int32Array(Math.max(256, len)),
      touchedCount: 0,
    };
    unitGridPool.set(state, pool);
  } else {
    if (pool.head.length < totalCells) {
      pool.head = new Int32Array(totalCells).fill(-1);
      pool.touchedCount = 0;
    } else {
      const h = pool.head, t = pool.touched;
      for (let i = 0, tc = pool.touchedCount; i < tc; i++) h[t[i]!] = -1;
      pool.touchedCount = 0;
    }
    if (pool.next.length < len) {
      let cap = pool.next.length * 2;
      while (cap < len) cap *= 2;
      pool.next = new Int32Array(cap);
    }
    if (pool.touched.length < len) {
      let cap = pool.touched.length * 2;
      while (cap < len) cap *= 2;
      pool.touched = new Int32Array(cap);
    }
  }
  const head = pool.head, next = pool.next, touched = pool.touched;
  let touchedCount = 0;
  let maxR = 0;
  for (let i = 0; i < len; i++) {
    const u = units[i]!;
    if (u.radius > maxR) maxR = u.radius;
    const cx = Math.max(0, Math.min(cols - 1, Math.floor(u.position.x) >> UNIT_CELL_SHIFT));
    const cy = Math.max(0, Math.min(rows - 1, Math.floor(u.position.y) >> UNIT_CELL_SHIFT));
    const cell = cy * cols + cx;
    const prev = head[cell]!;
    if (prev === -1) touched[touchedCount++] = cell;
    next[i] = prev;
    head[cell] = i;
  }
  pool.touchedCount = touchedCount;
  ctx.unitGridCols = cols;
  ctx.unitGridRows = rows;
  ctx.unitCellHead = head;
  ctx.unitCellNext = next;
  ctx.maxUnitRadius = maxR;
  return true;
}

export function solidContext(state: GameState, candidates?: readonly Entity[]): SolidContext {
  if (!state.solidResourceVersion) return EMPTY_CONTEXT;
  const piles = solidPilesFor(state);
  const entitiesLen = state.entities.length;
  let cached = contextCache.get(state);
  if (!cached || cached.tick !== state.tick || cached.context.piles !== piles
    || cached.context.version !== state.solidResourceVersion
    || cached.context.entitiesLen !== entitiesLen) {
    let units: Entity[];
    let villagers: Entity[];
    if (cached && cached.tick === state.tick && cached.context.entitiesLen === entitiesLen && !candidates) {
      cached.context.piles = piles;
      return cached.context;
    }
    units = [];
    villagers = [];
    const src = candidates ?? state.entities;
    for (let i = 0, len = src.length; i < len; i++) {
      const entity = src[i];
      if (!entity.dead && entity.kind !== 'resource' && isUnit(entity.kind)) {
        units.push(entity);
        if (entity.kind === 'villager') villagers.push(entity);
      }
    }
    cached = {
      tick: state.tick,
      context: {
        piles, units, villagers, version: state.solidResourceVersion,
        entitiesLen, width: state.width, height: state.height,
        unitGridBuilt: false, unitGridCols: 0, unitGridRows: 0, maxUnitRadius: 0,
      },
    };
    contextCache.set(state, cached);
  }
  return cached.context;
}

/** The stand-off distance between a villager and one pile: both radii. */
const standOff = (pile: { radius: number }, worker: { radius: number }): number => pile.radius + worker.radius;

/**
 * Whether this worker stands at a legal mining or foraging pose: on ground it
 * can stand on, outside every pile's stand-off disc, within the reach it
 * could always work from, and out of disc contact with every visible worker
 * already gathering. Anchored workers never move, so a pose another gatherer
 * holds is not legal for this one — that pair would sit overlapped for the
 * whole job. Planning sees only what the worker's side can see; physical
 * contact with anything hidden stays the separation system's to resolve.
 */
export function solidWorkLegal(
  state: GameState, grid: NavGrid, entity: Entity, node: Entity, ctx: SolidContext,
): boolean {
  const reach = standOff(node, entity);
  const d = distance(entity.position, node.position);
  if (d < reach - 1e-9 || d > reach + 0.3 + 1e-9) return false;
  if (isBlocked(grid, Math.floor(entity.position.x), Math.floor(entity.position.y))) return false;
  if (violatesSolidPile(ctx.piles, entity.position.x, entity.position.y, entity.radius)) return false;
  // Finish the assigned approach before starting work. Otherwise a worker
  // routed to the far side stops at the first legal near-side pose, stealing
  // the short slot reserved for a later returner and invalidating its route.
  if (entity.pathGoal) {
    const goalRange = distance(entity.pathGoal, node.position);
    if (goalRange >= reach - 1e-9 && goalRange <= reach + 0.3 + 1e-9
      && distance(entity.position, entity.pathGoal) > 1e-7) return false;
  }
  const owner = entity.owner as PlayerId;   // a gatherer is always a seated player
  const ex = entity.position.x, ey = entity.position.y, er = entity.radius;
  const units = ctx.units;
  if (ensureUnitSpatialIndex(state, ctx)) {
    const head = ctx.unitCellHead!, next = ctx.unitCellNext!;
    const cols = ctx.unitGridCols!, rows = ctx.unitGridRows!;
    const reachBox = er + (ctx.maxUnitRadius ?? 0) + 1.0; // >= 1.0 tile margin covers any mid-tick unit motion
    const c0 = Math.max(0, Math.floor(ex - reachBox) >> UNIT_CELL_SHIFT);
    const c1 = Math.min(cols - 1, Math.floor(ex + reachBox) >> UNIT_CELL_SHIFT);
    const r0 = Math.max(0, Math.floor(ey - reachBox) >> UNIT_CELL_SHIFT);
    const r1 = Math.min(rows - 1, Math.floor(ey + reachBox) >> UNIT_CELL_SHIFT);
    for (let r = r0; r <= r1; r++) {
      const rowBase = r * cols;
      for (let c = c0; c <= c1; c++) {
        for (let idx = head[rowBase + c]!; idx !== -1; idx = next[idx]!) {
          const other = units[idx]!;
          if (other.activity === 'gathering' && !other.dead && other.id !== entity.id) {
            const need = er + other.radius - 1e-7;
            const dx = other.position.x - ex;
            if (dx < need && dx > -need) {
              const dy = other.position.y - ey;
              if (dy < need && dy > -need && dx * dx + dy * dy < need * need && isEntityVisible(state, owner, other)) {
                return false;
              }
            }
          }
        }
      }
    }
    return true;
  }
  for (let i = 0, len = units.length; i < len; i++) {
    const other = units[i];
    if (other.activity !== 'gathering' || other.dead || other.id === entity.id) continue;
    const need = er + other.radius - 1e-7;
    const dx = other.position.x - ex;
    if (dx >= need || dx <= -need) continue;
    const dy = other.position.y - ey;
    if (dy >= need || dy <= -need) continue;
    if (dx * dx + dy * dy >= need * need) continue;
    if (!isEntityVisible(state, owner, other)) continue;
    return false;
  }
  return true;
}

/** Candidate rings around the node: at contact, and at the far edge of the
 * working reach, so a crowded perimeter has a second row before anybody has
 * to walk away. Both stay inside the reach a gatherer could always work from. */
const SLOT_DIRECTIONS = 64;
const SLOT_COS = new Float64Array(SLOT_DIRECTIONS);
const SLOT_SIN = new Float64Array(SLOT_DIRECTIONS);
for (let k = 0; k < SLOT_DIRECTIONS; k++) {
  const angle = k * (Math.PI * 2 / SLOT_DIRECTIONS);
  SLOT_COS[k] = Math.cos(angle);
  SLOT_SIN[k] = Math.sin(angle);
}

const RING16_SIDES = 16;
const RING16_COS_HALF = Math.cos(Math.PI / RING16_SIDES);
const RING16_COS = new Float64Array(RING16_SIDES);
const RING16_SIN = new Float64Array(RING16_SIDES);
for (let k = 0; k < RING16_SIDES; k++) {
  const angle = k * Math.PI * 2 / RING16_SIDES;
  RING16_COS[k] = Math.cos(angle);
  RING16_SIN[k] = Math.sin(angle);
}

export interface SolidSlot {
  /** The chosen standable position, or nothing when every one is taken. */
  point?: Point;
  /** Whether the node has any standable perimeter position at all, ignoring
   * who stands there: a busy perimeter is waited on, a sealed one is a
   * blocked approach. */
  standing: boolean;
}

const localPx = new Float64Array(416);
const localPy = new Float64Array(416);
const localCosts = new Float64Array(416);
const localVisited = new Uint8Array(416);

/** A bounded local visibility graph, not a board search per candidate.
 * Circumscribed rings provide legal chords around nearby discs; every edge
 * is swept against the real grid and all supplied piles. Long or crowded
 * routes retain the existing grid fallback. This estimates slot costs only,
 * never authorizes movement or declares a global route unreachable. */
function localApproachCosts(
  grid: NavGrid, from: Point, goals: Point[], radius: number, piles: SolidPile[], sealCorners = true,
) {
  const goalCount = goals.length;
  let nPoints = 1 + goalCount;
  if (nPoints > 400) return undefined;
  let minX = from.x, maxX = from.x, minY = from.y, maxY = from.y;
  localPx[0] = from.x;
  localPy[0] = from.y;
  for (let i = 0; i < goalCount; i++) {
    const g = goals[i]!;
    const gx = g.x, gy = g.y;
    localPx[i + 1] = gx;
    localPy[i + 1] = gy;
    if (gx < minX) minX = gx;
    if (gx > maxX) maxX = gx;
    if (gy < minY) minY = gy;
    if (gy > maxY) maxY = gy;
  }
  minX -= radius + 1;
  maxX += radius + 1;
  minY -= radius + 1;
  maxY += radius + 1;
  if (maxX - minX > 16 || maxY - minY > 16) return undefined;
  const nearby: SolidPile[] = [];
  someSolidPileInBox(piles, minX, minY, maxX, maxY, 0, pile => {
    if (pile.x + pile.radius >= minX && pile.x - pile.radius <= maxX
      && pile.y + pile.radius >= minY && pile.y - pile.radius <= maxY) nearby.push(pile);
    return false;
  });
  if (nearby.length > 80) return undefined;
  for (let p = 0, pLen = nearby.length; p < pLen; p++) {
    const pile = nearby[p]!;
    const ring = (pile.radius + radius) / RING16_COS_HALF + 1e-3;
    const bx = pile.x, by = pile.y;
    for (let k = 0; k < RING16_SIDES; k++) {
      const px = bx + RING16_COS[k]! * ring;
      const py = by + RING16_SIN[k]! * ring;
      if (!isBlocked(grid, Math.floor(px), Math.floor(py))
        && !violatesSolidPile(piles, px, py, radius)) {
        if (nPoints >= 400) return undefined;
        localPx[nPoints] = px;
        localPy[nPoints] = py;
        nPoints++;
      }
    }
  }
  for (let i = 0; i < nPoints; i++) {
    localCosts[i] = Infinity;
    localVisited[i] = 0;
  }
  localCosts[0] = 0;
  let unvisitedGoals = goalCount;
  for (let count = 0; count < nPoints; count++) {
    let next = -1;
    let nextCost = Infinity;
    for (let i = 0; i < nPoints; i++) {
      if (localVisited[i] === 0) {
        const c = localCosts[i]!;
        if (next < 0 || c < nextCost) { next = i; nextCost = c; }
      }
    }
    if (next < 0 || !Number.isFinite(nextCost)) break;
    localVisited[next] = 1;
    if (next >= 1 && next <= goalCount && --unvisitedGoals === 0) break;
    const nx = localPx[next]!, ny = localPy[next]!;
    for (let i = 1; i < nPoints; i++) {
      if (localVisited[i] !== 0) continue;
      const curCost = localCosts[i]!;
      if (nextCost >= curCost - 1e-9) continue;
      const dx = localPx[i]! - nx, dy = localPy[i]! - ny;
      const adx = dx < 0 ? -dx : dx, ady = dy < 0 ? -dy : dy;
      if (nextCost + (adx >= ady ? adx : ady) >= curCost - 1e-9) continue;
      const cost = nextCost + Math.hypot(dx, dy);
      if (cost >= curCost - 1e-9
        || !solidSegmentClearXY(grid, nx, ny, localPx[i]!, localPy[i]!, radius, piles, undefined, sealCorners)) continue;
      localCosts[i] = cost;
    }
  }
  const out = new Array<number>(goalCount);
  for (let i = 0; i < goalCount; i++) out[i] = localCosts[i + 1]!;
  return out;
}

/** A route's solid destination is not a standing pose. For advance slot
 * planning, start on its near-side boundary rather than inside the building.
 * This is a planning point only; movement never uses this to exit a wall. */
function approachOrigin(grid: NavGrid, home: Point, toward: Point): Point {
  const dx = toward.x - home.x, dy = toward.y - home.y;
  let at = { ...home };
  for (let cells = 0; cells < 16 && isBlocked(grid, Math.floor(at.x), Math.floor(at.y)); cells++) {
    const tx = dx ? ((dx > 0 ? Math.floor(at.x) + 1 : Math.ceil(at.x) - 1) - at.x) / dx : Infinity;
    const ty = dy ? ((dy > 0 ? Math.floor(at.y) + 1 : Math.ceil(at.y) - 1) - at.y) / dy : Infinity;
    const t = Math.min(tx, ty) + 1e-7;
    if (!Number.isFinite(t)) break;
    at = { x: at.x + dx * t, y: at.y + dy * t };
  }
  return at;
}

function hasFreeExitXY(
  grid: NavGrid, px: number, py: number, radius: number, planningPiles: SolidPile[], checkExit: boolean,
  checkEntry = false,
): boolean {
  if (!checkExit) return true;
  const cx = Math.floor(px), cy = Math.floor(py);
  const width = grid.width, height = grid.height, blocked = grid.blocked;
  if (cx >= 0 && cy >= 0 && cx < width && cy < height && blocked[cy * width + cx] === 0) {
    return true;
  }
  for (let dy = -1; dy <= 1; dy++) {
    const ny = cy + dy;
    if (ny < 0 || ny >= height) continue;
    const row = ny * width;
    for (let dx = -1; dx <= 1; dx++) {
      const nx = cx + dx;
      if (nx < 0 || nx >= width) continue;
      if (blocked[row + nx] !== 0) continue;
      if (solidSegmentClearXY(grid, px, py, nx + 0.5, ny + 0.5, radius, planningPiles)
        && (!checkEntry || solidSegmentClearXY(grid, nx + 0.5, ny + 0.5, px, py, radius, planningPiles))) {
        return true;
      }
    }
  }
  return false;
}

/** Fast boolean check matching `solidWorkSlot(...).standing`: stops at the
 * first clear perimeter point without scanning units, reservations, or running
 * `localApproachCosts`. Falls back to `solidWorkSlot` only if no ring point is
 * clear and the worker already holds a goal on this node's reach band. */
export function solidWorkStanding(
  state: GameState, grid: NavGrid, entity: Entity, node: Entity, ctx: SolidContext,
): boolean {
  const reach = standOff(node, entity);
  const owner = entity.owner as PlayerId;
  const nx = node.position.x, ny = node.position.y;
  const er = entity.radius;
  const scope = reach + 2.5;
  const nearPiles: SolidPile[] = [];
  someSolidPileInBox(ctx.piles, nx - scope, ny - scope, nx + scope, ny + scope, 0, pile => {
    if (pile.id === node.id) return false;
    const maxD = scope + pile.radius;
    const dx = pile.x - nx, dy = pile.y - ny;
    if (dx > maxD || dx < -maxD || dy > maxD || dy < -maxD) return false;
    if (Math.hypot(dx, dy) > maxD) return false;
    if (!isTileVisible(state, owner, pile.x, pile.y)) return false;
    nearPiles.push(pile);
    return false;
  });
  const checkExit = (state.solidResourceVersion ?? 0) >= 2;
  const checkEntry = (state.solidResourceVersion ?? 0) >= 3;
  let planningPiles: SolidPile[] | undefined;
  const r0 = reach + 1e-3, r1 = reach + 0.3;
  for (let ring = 0; ring < 2; ring++) {
    const radius = ring === 0 ? r0 : r1;
    for (let k = 0; k < SLOT_DIRECTIONS; k++) {
      const x = nx + SLOT_COS[k]! * radius;
      const y = ny + SLOT_SIN[k]! * radius;
      if (isBlocked(grid, Math.floor(x), Math.floor(y))) continue;
      let ok = true;
      for (let p = 0, pLen = nearPiles.length; p < pLen; p++) {
        const pile = nearPiles[p]!;
        const dx = x - pile.x, dy = y - pile.y;
        const need = pile.radius + er + 1e-3;
        if (dx * dx + dy * dy < need * need) { ok = false; break; }
      }
      if (!ok) continue;
      if (checkExit) {
        const cx = Math.floor(x), cy = Math.floor(y);
        if (!(cx >= 0 && cy >= 0 && cx < grid.width && cy < grid.height && grid.blocked[cy * grid.width + cx] === 0)) {
          planningPiles ??= [{ id: node.id, x: nx, y: ny, radius: node.radius }, ...nearPiles];
          if (!hasFreeExitXY(grid, x, y, er, planningPiles, true, checkEntry)) continue;
        }
      }
      return true;
    }
  }
  const goal = entity.pathGoal;
  if (goal) {
    const gd = Math.hypot(goal.x - nx, goal.y - ny);
    if (gd >= reach - 1e-9 && gd <= reach + 0.3 + 1e-9) {
      return solidWorkSlot(state, grid, entity, node, ctx).standing;
    }
  }
  return false;
}

/**
 * Standable perimeter positions for this worker around its node: outside
 * every pile's disc, on ground the grid lets it stand on, and out of disc
 * contact with every other unit. Existing route claims are kept; new claims
 * consider the longer banking trips first, then prefer short legal approaches.
 * Ties break on ring then direction, so the same state picks the same slot.
 */
export function solidWorkSlot(
  state: GameState, grid: NavGrid, entity: Entity, node: Entity, ctx: SolidContext,
): SolidSlot {
  const reach = standOff(node, entity);
  // Include the existing reach boundary itself. For an unsnapped legacy
  // pile, its rasterized footprint can occupy both adjacent tiles; stopping
  // 0.01 short incorrectly declares all of its legal boundary poses sealed.
  const owner = entity.owner as PlayerId;
  const er = entity.radius;
  const nx = node.position.x, ny = node.position.y;
  const scope = reach + 2.5;
  const checkExit = (state.solidResourceVersion ?? 0) >= 2;
  const checkEntry = (state.solidResourceVersion ?? 0) >= 3;

  // Fast path: if the worker already holds a legal, uncontested slot on this
  // node's reach band, validate it directly via a tight box around `goal`
  // without scanning the full scope box, sorting piles, or allocating arrays.
  const goal = entity.pathGoal;
  if (goal) {
    const gx = goal.x, gy = goal.y;
    const gd = Math.hypot(gx - nx, gy - ny);
    if (gd >= reach - 1e-9 && gd <= reach + 0.3 + 1e-9
      && !isBlocked(grid, Math.floor(gx), Math.floor(gy))) {
      let goalOk = !someSolidPileInBox(ctx.piles, gx, gy, gx, gy, er, pile => {
        if (pile.id === node.id) return false;
        if (Math.hypot(gx - pile.x, gy - pile.y) >= pile.radius + er) return false;
        if (Math.hypot(pile.x - nx, pile.y - ny) > scope + pile.radius) return false;
        return isTileVisible(state, owner, pile.x, pile.y);
      });
      if (goalOk && checkExit) {
        const cx = Math.floor(gx), cy = Math.floor(gy);
        if (!(cx >= 0 && cy >= 0 && cx < grid.width && cy < grid.height && grid.blocked[cy * grid.width + cx] === 0)) {
          const goalPiles: SolidPile[] = [{ id: node.id, x: nx, y: ny, radius: node.radius }];
          someSolidPileInBox(ctx.piles, nx - scope, ny - scope, nx + scope, ny + scope, 0, pile => {
            if (pile.id === node.id) return false;
            const maxD = scope + pile.radius;
            const dx = pile.x - nx, dy = pile.y - ny;
            if (dx > maxD || dx < -maxD || dy > maxD || dy < -maxD) return false;
            if (Math.hypot(dx, dy) > maxD) return false;
            if (!isTileVisible(state, owner, pile.x, pile.y)) return false;
            goalPiles.push(pile);
            return false;
          });
          goalOk = hasFreeExitXY(grid, gx, gy, er, goalPiles, true, checkEntry);
        }
      }
      if (goalOk) {
        const units = ctx.units;
        if (ensureUnitSpatialIndex(state, ctx)) {
          const head = ctx.unitCellHead!, next = ctx.unitCellNext!;
          const cols = ctx.unitGridCols!, rows = ctx.unitGridRows!;
          const reachBox = er + (ctx.maxUnitRadius ?? 0) + 1.01;
          const c0 = Math.max(0, Math.floor(gx - reachBox) >> UNIT_CELL_SHIFT);
          const c1 = Math.min(cols - 1, Math.floor(gx + reachBox) >> UNIT_CELL_SHIFT);
          const r0 = Math.max(0, Math.floor(gy - reachBox) >> UNIT_CELL_SHIFT);
          const r1 = Math.min(rows - 1, Math.floor(gy + reachBox) >> UNIT_CELL_SHIFT);
          outerGoal: for (let r = r0; r <= r1; r++) {
            const rowBase = r * cols;
            for (let c = c0; c <= c1; c++) {
              for (let idx = head[rowBase + c]!; idx !== -1; idx = next[idx]!) {
                const unit = units[idx]!;
                if (unit.activity === 'gathering' && !unit.dead && unit.id !== entity.id) {
                  const need = unit.radius + er + 1e-3;
                  const dx = gx - unit.position.x, dy = gy - unit.position.y;
                  if (dx < need && dx > -need && dy < need && dy > -need
                    && Math.hypot(dx, dy) < need && isEntityVisible(state, owner, unit)) {
                    goalOk = false;
                    break outerGoal;
                  }
                }
              }
            }
          }
          if (goalOk) {
            const vils = ctx.villagers ?? ctx.units;
            for (let i = 0, len = vils.length; i < len; i++) {
              const unit = vils[i]!;
              if (unit.dead || unit.id === entity.id || unit.owner !== owner) continue;
              if (unit.order.kind !== 'gather' || !unit.pathGoal || unit.solidReturnTarget !== undefined
                || (unit.activity !== 'moving' && unit.activity !== 'carrying')) continue;
              const need = unit.radius + er + 1e-3;
              const hx = unit.pathGoal.x, hy = unit.pathGoal.y;
              const dx = gx - hx, dy = gy - hy;
              if (dx < need && dx > -need && dy < need && dy > -need && Math.hypot(dx, dy) < need) {
                const target = solidPileById(ctx.piles, unit.order.targetId);
                if (target) {
                  const range = target.radius + unit.radius;
                  const d = Math.hypot(target.x - hx, target.y - hy);
                  if (d >= range - 1e-9 && d <= range + 0.3 + 1e-9
                    && !violatesSolidPile(ctx.piles, hx, hy, unit.radius)
                    && !isBlocked(grid, Math.floor(hx), Math.floor(hy))) {
                    goalOk = false;
                    break;
                  }
                }
              }
            }
          }
        } else {
          for (let i = 0, len = units.length; i < len; i++) {
            const unit = units[i]!;
            if (unit.dead || unit.id === entity.id) continue;
            const need = unit.radius + er + 1e-3;
            if (unit.activity === 'gathering') {
              const dx = gx - unit.position.x, dy = gy - unit.position.y;
              if (dx < need && dx > -need && dy < need && dy > -need
                && Math.hypot(dx, dy) < need && isEntityVisible(state, owner, unit)) {
                goalOk = false;
                break;
              }
            }
            if (unit.owner === owner && unit.order.kind === 'gather' && unit.pathGoal
              && unit.solidReturnTarget === undefined
              && (unit.activity === 'moving' || unit.activity === 'carrying')) {
              const hx = unit.pathGoal.x, hy = unit.pathGoal.y;
              const dx = gx - hx, dy = gy - hy;
              if (dx < need && dx > -need && dy < need && dy > -need && Math.hypot(dx, dy) < need) {
                const target = solidPileById(ctx.piles, unit.order.targetId);
                if (target) {
                  const range = target.radius + unit.radius;
                  const d = Math.hypot(target.x - hx, target.y - hy);
                  if (d >= range - 1e-9 && d <= range + 0.3 + 1e-9
                    && !violatesSolidPile(ctx.piles, hx, hy, unit.radius)
                    && !isBlocked(grid, Math.floor(hx), Math.floor(hy))) {
                    goalOk = false;
                    break;
                  }
                }
              }
            }
          }
        }
      }
      if (goalOk) return { point: { x: gx, y: gy }, standing: true };
    }
  }

  const nearPileEntries: { index: number; pile: SolidPile }[] = [];
  someSolidPileInBox(ctx.piles, nx - scope, ny - scope, nx + scope, ny + scope, 0, (pile, index) => {
    if (pile.id === node.id) return false; // the rings are built at its stand-off
    const maxD = scope + pile.radius;
    const dx = pile.x - nx, dy = pile.y - ny;
    if (dx > maxD || dx < -maxD || dy > maxD || dy < -maxD) return false;
    if (Math.hypot(dx, dy) > maxD) return false;
    if (!isTileVisible(state, owner, pile.x, pile.y)) return false;
    nearPileEntries.push({ index, pile });
    return false;
  });

  nearPileEntries.sort((a, b) => a.index - b.index);
  const nearPiles = new Array<SolidPile>(nearPileEntries.length);
  for (let i = 0, len = nearPileEntries.length; i < len; i++) nearPiles[i] = nearPileEntries[i]!.pile;

  const nearUnits: Entity[] = [];
  // Slots a fellow solid gatherer is already walking to are reserved: its
  // pathGoal is authoritative state, so the first workers spread out at the
  // first pick instead of converging on one point and shuffling late.
  // Only holds that can actually overlap this node's outer reach ring matter.
  const reserved: { x: number; y: number; radius: number }[] = [];
  const ringMax = reach + 0.3;
  const units = ctx.units;
  if (ensureUnitSpatialIndex(state, ctx)) {
    const head = ctx.unitCellHead!, next = ctx.unitCellNext!;
    const cols = ctx.unitGridCols!, rows = ctx.unitGridRows!;
    const reachBox = scope + (ctx.maxUnitRadius ?? 0) + 1.0;
    const c0 = Math.max(0, Math.floor(nx - reachBox) >> UNIT_CELL_SHIFT);
    const c1 = Math.min(cols - 1, Math.floor(nx + reachBox) >> UNIT_CELL_SHIFT);
    const r0 = Math.max(0, Math.floor(ny - reachBox) >> UNIT_CELL_SHIFT);
    const r1 = Math.min(rows - 1, Math.floor(ny + reachBox) >> UNIT_CELL_SHIFT);
    for (let r = r0; r <= r1; r++) {
      const rowBase = r * cols;
      for (let c = c0; c <= c1; c++) {
        for (let idx = head[rowBase + c]!; idx !== -1; idx = next[idx]!) {
          const unit = units[idx]!;
          if (!unit.dead && unit.id !== entity.id) {
            const maxNear = scope + unit.radius;
            const udx = unit.position.x - nx, udy = unit.position.y - ny;
            if (udx <= maxNear && udx >= -maxNear && udy <= maxNear && udy >= -maxNear
              && Math.hypot(udx, udy) <= maxNear && isEntityVisible(state, owner, unit)) {
              nearUnits.push(unit);
            }
          }
        }
      }
    }
    const vils = ctx.villagers ?? ctx.units;
    for (let i = 0, len = vils.length; i < len; i++) {
      const unit = vils[i]!;
      if (unit.dead || unit.id === entity.id || unit.owner !== owner) continue;
      const unitOrder = unit.order;
      if (unitOrder.kind !== 'gather' || !unit.pathGoal) continue;
      if (unit.solidReturnTarget !== undefined
        || (unit.activity !== 'moving' && unit.activity !== 'carrying')) continue;
      const ur = unit.radius;
      const hx = unit.pathGoal.x, hy = unit.pathGoal.y;
      const maxRes = ringMax + ur + er + 1e-2;
      const rdx = hx - nx, rdy = hy - ny;
      if (rdx > maxRes || rdx < -maxRes || rdy > maxRes || rdy < -maxRes) continue;
      const target = solidPileById(ctx.piles, unitOrder.targetId);
      if (!target) continue;
      const range = target.radius + ur, d = Math.hypot(target.x - hx, target.y - hy);
      if (d < range - 1e-9 || d > range + 0.3 + 1e-9
        || violatesSolidPile(ctx.piles, hx, hy, ur)
        || isBlocked(grid, Math.floor(hx), Math.floor(hy))) continue;
      reserved.push({ x: hx, y: hy, radius: ur });
    }
  } else {
    for (let i = 0, len = units.length; i < len; i++) {
      const unit = units[i]!;
      if (unit.dead || unit.id === entity.id) continue;
      const ur = unit.radius;
      const maxNear = scope + ur;
      const udx = unit.position.x - nx, udy = unit.position.y - ny;
      if (udx <= maxNear && udx >= -maxNear && udy <= maxNear && udy >= -maxNear
        && Math.hypot(udx, udy) <= maxNear && isEntityVisible(state, owner, unit)) {
        nearUnits.push(unit);
      }
      // Even a visible opponent's orders and path goals are private.
      if (unit.owner !== owner) continue;
      const unitOrder = unit.order;
      if (unitOrder.kind !== 'gather' || !unit.pathGoal) continue;
      if (unit.solidReturnTarget !== undefined
        || (unit.activity !== 'moving' && unit.activity !== 'carrying')) continue;
      const hx = unit.pathGoal.x, hy = unit.pathGoal.y;
      const maxRes = ringMax + ur + er + 1e-2;
      const rdx = hx - nx, rdy = hy - ny;
      if (rdx > maxRes || rdx < -maxRes || rdy > maxRes || rdy < -maxRes) continue;
      const target = solidPileById(ctx.piles, unitOrder.targetId);
      if (!target) continue;
      const range = target.radius + ur, d = Math.hypot(target.x - hx, target.y - hy);
      if (d < range - 1e-9 || d > range + 0.3 + 1e-9
        || violatesSolidPile(ctx.piles, hx, hy, ur)
        || isBlocked(grid, Math.floor(hx), Math.floor(hy))) continue;
      reserved.push({ x: hx, y: hy, radius: ur });
    }
  }
  const planningPiles: SolidPile[] = [{ id: node.id, x: nx, y: ny, radius: node.radius }, ...nearPiles];
  const candidates: Point[] = [];
  let standing = false;
  let ring0Count = 0;
  const preferInnerRing = (state.solidResourceVersion ?? 0) >= 3;
  const r0 = reach + 1e-3, r1 = reach + 0.3;
  for (let ring = 0; ring < 2; ring++) {
    const radius = ring === 0 ? r0 : r1;
    for (let k = 0; k < SLOT_DIRECTIONS; k++) {
      const x = nx + SLOT_COS[k]! * radius;
      const y = ny + SLOT_SIN[k]! * radius;
      if (isBlocked(grid, Math.floor(x), Math.floor(y))) continue;
      let ok = true;
      for (let p = 0, pLen = nearPiles.length; p < pLen; p++) {
        const pile = nearPiles[p]!;
        const dx = x - pile.x, dy = y - pile.y;
        const need = pile.radius + er + 1e-3;
        if (dx * dx + dy * dy < need * need) { ok = false; break; }
      }
      if (!ok || !hasFreeExitXY(grid, x, y, er, planningPiles, checkExit, checkEntry)) continue;
      standing = true;
      for (let u = 0, uLen = nearUnits.length; u < uLen; u++) {
        const unit = nearUnits[u]!;
        const dx = x - unit.position.x, dy = y - unit.position.y;
        const need = unit.radius + er + 1e-3;
        if (dx * dx + dy * dy < need * need) { ok = false; break; }
      }
      if (ok) for (let h = 0, hLen = reserved.length; h < hLen; h++) {
        const hold = reserved[h]!;
        const dx = x - hold.x, dy = y - hold.y;
        const need = hold.radius + er + 1e-3;
        if (dx * dx + dy * dy < need * need) { ok = false; break; }
      }
      if (!ok) continue;
      candidates.push({ x, y });
    }
    if (ring === 0) ring0Count = candidates.length;
  }
  if (!candidates.length) return { standing };
  // Allocate the free perimeter to the returning cohort, not to whichever
  // worker happens to reach it first. A loaded worker already walking home
  // still needs a slot on this same target. Its serialized route identifies
  // that detour; giving the longest outstanding journey first choice keeps
  // early returners from monopolising the short approaches on every trip.
  const queue: { unit: Entity; origin: Point; remaining: number }[] = [];
  const contenderSrc = entity.kind === 'villager' ? (ctx.villagers ?? units) : units;
  for (let i = 0, len = contenderSrc.length; i < len; i++) {
    const unit = contenderSrc[i]!;
    if (unit.dead || unit.id === entity.id || unit.kind !== entity.kind || unit.owner !== owner
      || unit.radius !== er || unit.order.kind !== 'gather'
      || unit.order.targetId !== node.id || unit.solidReturnTarget !== undefined
      || unit.activity !== 'carrying' || !unit.carrying || !unit.pathGoal) continue;
    if (distance(unit.pathGoal, node.position) <= ringMax) continue;
    queue.push({
      unit,
      origin: approachOrigin(grid, unit.pathGoal, node.position),
      remaining: distance(unit.position, unit.pathGoal),
    });
  }
  if (queue.length > 1) queue.sort((a, b) => b.remaining - a.remaining || a.unit.id - b.unit.id);
  queue.push({ unit: entity, origin: entity.position, remaining: 0 });
  const allocated: Point[] = [];
  const allocNeed = er * 2 + 1e-3;
  const allocNeedSq = allocNeed * allocNeed;
  // Several returners often share a drop site. Reuse only pure, call-local
  // estimates: no hidden reservation state or per-slot global A*.
  const costByOrigin = new Map<string, number[] | undefined>();
  for (let q = 0; q < queue.length; q++) {
    const entry = queue[q]!;
    let best: Point | undefined, bestKey = Infinity;
    const key = `${entry.origin.x},${entry.origin.y}`;
    let costs: number[] | undefined;
    if (costByOrigin.has(key)) {
      costs = costByOrigin.get(key);
    } else {
      costs = localApproachCosts(grid, entry.origin, candidates, er, planningPiles, checkExit);
      costByOrigin.set(key, costs);
    }
    let useLocal = false;
    const availIndices: number[] = [];
    for (let i = 0, cLen = candidates.length; i < cLen; i++) {
      const pt = candidates[i]!;
      let taken = false;
      for (let a = 0, aLen = allocated.length; a < aLen; a++) {
        const hold = allocated[a]!;
        const dx = hold.x - pt.x, dy = hold.y - pt.y;
        if (dx * dx + dy * dy < allocNeedSq) { taken = true; break; }
      }
      if (taken) continue;
      availIndices.push(i);
      if (costs && Number.isFinite(costs[i])) useLocal = true;
    }
    // #427 (v21, solidResourceVersion >= 3): prefer the inner working rim
    // (Ring 0, r0 = reach + 1e-3 ~ 0.701t) over the outer overflow ring
    // (Ring 1, r1 = reach + 0.30 = 1.000t). A 0.45t cost bias strictly
    // overcomes Ring 1's 0.30t radial head start (and adjacent-slot chord
    // offset) on open nodes so co-gatherers work on Ring 0 matching DE's
    // 0.70-0.76t clearance, while letting unobstructed near-side Ring 1 slots
    // win over a >0.45t detour around an adjacent pile in a clustered bank.
    const ring1Penalty = preferInnerRing ? 0.45 : 0;
    // No local connection is not a global navigation failure (e.g. a worker
    // recovering from a water tile). Leave the existing grid walker a goal.
    for (let a = 0, aLen = availIndices.length; a < aLen; a++) {
      const i = availIndices[a]!;
      const point = candidates[i]!;
      const base = useLocal ? costs![i]! : distance(point, entry.origin);
      const k = i >= ring0Count ? base + ring1Penalty : base;
      if (k < bestKey - 1e-9) { best = point; bestKey = k; }
    }
    if (entry.unit.id === entity.id) return { point: best, standing };
    if (best) allocated.push(best);
    else return { standing }; // the finite perimeter is already allocated
  }
  return { standing };
}

export function clearSolidPath(entity: Entity): void {
  // JSON omits undefined keys. Delete the completed route so restoring a
  // working miner cannot change where its next route is inserted in a legacy
  // raw-JSON checksum. Older movement keeps its original serialization.
  delete entity.path;
  delete entity.pathGoal;
  entity.stuckTicks = 0;
}

type StepResult = 'arrived' | 'moved' | 'held';

/** Continuous final-approach clearance for an unsnapped drop-off building
 * (#413): when a building's fractional coordinates rasterize into an extra
 * border tile beyond its real footprint, returning miners/foragers may cross
 * that empty spillover ground up to the building's real physical box (while
 * still respecting terrain, other obstacles, and every solid pile disc). */
export interface SolidDropApproach {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  cells: Set<number>;
}

interface CachedDropApproachEntry {
  x: number;
  y: number;
  hx: number;
  hy: number;
  value: SolidDropApproach | undefined;
}
const dropApproachCache = new WeakMap<GameState, { epoch: number; entries: Map<number, CachedDropApproachEntry> }>();

export function solidDropApproach(state: GameState, entity: Entity, drop: Entity): SolidDropApproach | undefined {
  const half = halfExtent(drop);
  const minX = drop.position.x - half.x;
  const maxX = drop.position.x + half.x;
  const minY = drop.position.y - half.y;
  const maxY = drop.position.y + half.y;
  const tileMinX = Math.max(0, Math.floor(minX + 1e-6));
  const tileMaxX = Math.min(state.width - 1, Math.ceil(maxX - 1e-6) - 1);
  const tileMinY = Math.max(0, Math.floor(minY + 1e-6));
  const tileMaxY = Math.min(state.height - 1, Math.ceil(maxY - 1e-6) - 1);
  // Snapped footprints align with their rasterized cells: zero spillover.
  if (tileMinX >= minX - 1e-6 && tileMaxX + 1 <= maxX + 1e-6
    && tileMinY >= minY - 1e-6 && tileMaxY + 1 <= maxY + 1e-6) {
    return undefined;
  }
  const restriction = restrictionOf(rulesForPlayer(state, entity.owner), entity);
  const epoch = navObstacleEpoch(state);
  const key = (drop.id * 1024) + (entity.owner * 64) + restriction;
  let cached = dropApproachCache.get(state);
  if (!cached || cached.epoch !== epoch) {
    cached = { epoch, entries: new Map() };
    dropApproachCache.set(state, cached);
  }
  const existing = cached.entries.get(key);
  if (existing && existing.x === drop.position.x && existing.y === drop.position.y
    && existing.hx === half.x && existing.hy === half.y) {
    return existing.value;
  }

  const layer = terrainLayer(state, restriction, entity.owner);
  const cells = new Set<number>();
  for (let y = tileMinY; y <= tileMaxY; y++) {
    for (let x = tileMinX; x <= tileMaxX; x++) {
      if (x >= minX - 1e-6 && x + 1 <= maxX + 1e-6 && y >= minY - 1e-6 && y + 1 <= maxY + 1e-6) continue;
      const idx = y * state.width + x;
      if (layer[idx] === 1) continue;
      cells.add(idx);
    }
  }
  if (cells.size > 0) {
    // Check only non-resource entities (~200) plus resources bucketed into this
    // drop site's tile bounding box, rather than scanning thousands of trees (#423).
    const spatial = getSpatialEntities(state);
    const eraseObstacle = (other: Entity) => {
      if (other.dead || other.id === drop.id) return;
      if (!isBuilding(other.kind) && other.kind !== 'resource') return;
      const building = other.convertedBuildingRules
        ?? rulesForPlayer(state, other.owner).buildings[other.kind as keyof typeof state.rules.buildings];
      if (building?.passable) return;
      const open = other.buildProgress === undefined && building?.passableForOwner && other.gateState === 'open';
      if (open && building.gateOpening === undefined) return;
      const otherNode = other.node ?? NODE_OF_RESOURCE[other.resourceKind ?? 'wood'];
      if (other.kind === 'resource' && (other.amount ?? 0) > 0 && isSolidNodeKind(otherNode, state.solidResourceVersion)) return;
      const oh = halfExtent(other);
      const ox0 = Math.max(tileMinX, Math.floor(other.position.x - oh.x + 1e-6));
      const ox1 = Math.min(tileMaxX, Math.ceil(other.position.x + oh.x - 1e-6) - 1);
      const oy0 = Math.max(tileMinY, Math.floor(other.position.y - oh.y + 1e-6));
      const oy1 = Math.min(tileMaxY, Math.ceil(other.position.y + oh.y - 1e-6) - 1);
      for (let y = oy0; y <= oy1; y++) {
        for (let x = ox0; x <= ox1; x++) {
          const along = oh.x > oh.y ? x + 0.5 - other.position.x : y + 0.5 - other.position.y;
          if (open && Math.abs(along) < building.gateOpening!) continue;
          cells.delete(y * state.width + x);
        }
      }
    };
    const nonRes = spatial.nonResRefs;
    for (let i = 0, len = nonRes.length; i < len && cells.size > 0; i++) {
      eraseObstacle(nonRes[i]);
    }
    if (cells.size > 0) {
      const scanMinX = Math.max(0, tileMinX - 2);
      const scanMaxX = Math.min(state.width - 1, tileMaxX + 2);
      const scanMinY = Math.max(0, tileMinY - 2);
      const scanMaxY = Math.min(state.height - 1, tileMaxY + 2);
      const { tileHead, resNext, resRefs } = spatial;
      for (let y = scanMinY; y <= scanMaxY && cells.size > 0; y++) {
        const row = y * state.width;
        for (let x = scanMinX; x <= scanMaxX && cells.size > 0; x++) {
          for (let k = tileHead[row + x]; k !== -1 && cells.size > 0; k = resNext[k]) {
            eraseObstacle(resRefs[k]);
          }
        }
      }
    }
  }
  const result = cells.size > 0 ? { minX, maxX, minY, maxY, cells } : undefined;
  cached.entries.set(key, { x: drop.position.x, y: drop.position.y, hx: half.x, hy: half.y, value: result });
  return result;
}

function segmentHitsBoxXY(fx: number, fy: number, tx: number, ty: number, box: SolidDropApproach): boolean {
  const dx = tx - fx, dy = ty - fy;
  let t0 = 0, t1 = 1;
  if (Math.abs(dx) < 1e-12) {
    if (fx < box.minX || fx > box.maxX) return false;
  } else {
    let a = (box.minX - fx) / dx, b = (box.maxX - fx) / dx;
    if (a > b) { const tmp = a; a = b; b = tmp; }
    t0 = Math.max(t0, a); t1 = Math.min(t1, b);
    if (t0 > t1) return false;
  }
  if (Math.abs(dy) < 1e-12) {
    if (fy < box.minY || fy > box.maxY) return false;
  } else {
    let a = (box.minY - fy) / dy, b = (box.maxY - fy) / dy;
    if (a > b) { const tmp = a; a = b; b = tmp; }
    t0 = Math.max(t0, a); t1 = Math.min(t1, b);
    if (t0 > t1) return false;
  }
  return t0 <= t1;
}

function gridCellBlocked(grid: NavGrid, cx: number, cy: number, drop: SolidDropApproach | undefined): boolean {
  if (!isBlocked(grid, cx, cy)) return false;
  if (drop === undefined) return true;
  return !(cx >= 0 && cy >= 0 && cx < grid.width && cy < grid.height && drop.cells.has(cy * grid.width + cx));
}

function gridSegmentClearXY(
  grid: NavGrid, fx: number, fy: number, tx: number, ty: number, dx: number, dy: number, drop?: SolidDropApproach,
): boolean {
  let x = Math.floor(fx), y = Math.floor(fy);
  const gx = Math.floor(tx), gy = Math.floor(ty);
  if ((x !== gx || y !== gy) && gridCellBlocked(grid, gx, gy, drop)) return false;
  const sx = Math.sign(dx), sy = Math.sign(dy);
  const deltaX = dx ? 1 / Math.abs(dx) : Infinity, deltaY = dy ? 1 / Math.abs(dy) : Infinity;
  let crossX = dx ? ((sx > 0 ? x + 1 : x) - fx) / dx : Infinity;
  let crossY = dy ? ((sy > 0 ? y + 1 : y) - fy) / dy : Infinity;
  if (drop === undefined) {
    while (x !== gx || y !== gy) {
      if (Math.min(crossX, crossY) >= 1 - 1e-12) {
        if (x !== gx && y !== gy && Math.abs(crossX - crossY) < 1e-12
          && (isBlocked(grid, gx, y) || isBlocked(grid, x, gy))) return false;
        return !isBlocked(grid, gx, gy);
      }
      if (Math.abs(crossX - crossY) < 1e-12) {
        if (isBlocked(grid, x + sx, y) || isBlocked(grid, x, y + sy)) return false;
        x += sx; y += sy; crossX += deltaX; crossY += deltaY;
      } else if (crossX < crossY) { x += sx; crossX += deltaX; }
      else { y += sy; crossY += deltaY; }
      if (isBlocked(grid, x, y)) return false;
    }
    return true;
  }
  while (x !== gx || y !== gy) {
    // At a negative-direction endpoint exactly on a tile boundary, floor(to)
    // is still the cell we reached, not the cell beyond that endpoint.
    if (Math.min(crossX, crossY) >= 1 - 1e-12) {
      if (x !== gx && y !== gy && Math.abs(crossX - crossY) < 1e-12
        && (gridCellBlocked(grid, gx, y, drop) || gridCellBlocked(grid, x, gy, drop))) return false;
      return !gridCellBlocked(grid, gx, gy, drop);
    }
    if (Math.abs(crossX - crossY) < 1e-12) {
      if (gridCellBlocked(grid, x + sx, y, drop) || gridCellBlocked(grid, x, y + sy, drop)) return false;
      x += sx; y += sy; crossX += deltaX; crossY += deltaY;
    } else if (crossX < crossY) { x += sx; crossX += deltaX; }
    else { y += sy; crossY += deltaY; }
    if (gridCellBlocked(grid, x, y, drop)) return false;
  }
  return true;
}

const cornerScratch: SolidPile[] = [];

function solidSegmentClearXY(
  grid: NavGrid, fx: number, fy: number, tx: number, ty: number, radius: number, piles: SolidPile[],
  drop?: SolidDropApproach, sealCorners = true,
): boolean {
  if (drop && segmentHitsBoxXY(fx, fy, tx, ty, drop)) return false;
  const dx = tx - fx, dy = ty - fy, squared = dx * dx + dy * dy;
  if (!gridSegmentClearXY(grid, fx, fy, tx, ty, dx, dy, drop)) return false;
  const pLen = piles.length;
  if (pLen === 0) return true;
  const minX = fx < tx ? fx : tx, maxX = fx > tx ? fx : tx;
  const minY = fy < ty ? fy : ty, maxY = fy > ty ? fy : ty;
  const checkCorner = sealCorners && radius > 0 && squared > 0;
  let cornerCount = 0;

  if (pLen <= 32) {
    for (let i = 0; i < pLen; i++) {
      const pile = piles[i]!;
      const t = squared ? Math.max(0, Math.min(1, ((pile.x - fx) * dx + (pile.y - fy) * dy) / squared)) : 0;
      const need = pile.radius + radius - 1e-9;
      const ddx = fx + dx * t - pile.x;
      const ddy = fy + dy * t - pile.y;
      const distSq = ddx * ddx + ddy * ddy;
      if (distSq < need * need) return false;
      if (checkCorner) {
        const cn = need + 0.05;
        if (distSq <= cn * cn) cornerScratch[cornerCount++] = pile;
      }
    }
  } else {
    const idx = indexForPiles(piles);
    const reach = idx.maxRadius + radius + (sealCorners ? 0.05 : 0);
    const c0 = Math.max(0, Math.floor(minX - reach) - idx.ox);
    const c1 = Math.min(idx.cols - 1, Math.floor(maxX + reach) - idx.ox);
    const r0 = Math.max(0, Math.floor(minY - reach) - idx.oy);
    const r1 = Math.min(idx.rows - 1, Math.floor(maxY + reach) - idx.oy);
    const head = idx.head!, next = idx.next!;
    for (let r = r0; r <= r1; r++) {
      const rowBase = r * idx.cols;
      for (let c = c0; c <= c1; c++) {
        for (let i = head[rowBase + c]!; i !== -1; i = next[i]!) {
          const pile = piles[i]!;
          const t = squared ? Math.max(0, Math.min(1, ((pile.x - fx) * dx + (pile.y - fy) * dy) / squared)) : 0;
          const need = pile.radius + radius - 1e-9;
          const ddx = fx + dx * t - pile.x;
          const ddy = fy + dy * t - pile.y;
          const distSq = ddx * ddx + ddy * ddy;
          if (distSq < need * need) return false;
          if (checkCorner) {
            const cn = need + 0.05;
            if (distSq <= cn * cn) cornerScratch[cornerCount++] = pile;
          }
        }
      }
    }
  }
  if (!sealCorners || cornerCount < 2) return true;
  // Two diagonally touching piles/trees seal their shared corner on the grid;
  // do not slip through the sub-0.02 gap between their inscribed discs.
  for (let i = 0; i < cornerCount; i++) {
    const a = cornerScratch[i]!;
    for (let j = i + 1; j < cornerCount; j++) {
      const b = cornerScratch[j]!;
      const abx = b.x - a.x, aby = b.y - a.y;
      if (Math.abs(abx) <= 1e-6 || Math.abs(aby) <= 1e-6) continue;
      const span = a.radius + b.radius + 1e-6;
      if (Math.abs(abx) > span || Math.abs(aby) > span) continue;
      if (Math.hypot(abx, aby) >= a.radius + b.radius + radius * 2 + 0.05) continue;
      const c1 = dx * (a.y - fy) - dy * (a.x - fx);
      const c2 = dx * (b.y - fy) - dy * (b.x - fx);
      if (c1 * c2 >= -1e-12) continue;
      const c3 = abx * (fy - a.y) - aby * (fx - a.x);
      const c4 = abx * (ty - a.y) - aby * (tx - a.x);
      if (c3 * c4 < -1e-12 || (Math.abs(c4) <= 1e-12 && Math.abs(c3) > 1e-12)) return false;
    }
  }
  return true;
}

/** A shortcut is legal only when the entire segment clears both the grid
 * and every pile disc, including diagonal corner seams between touching trees
 * or piles. Tile traversal is linear in crossed cells; a blocked start may
 * exit, never enter another obstacle. */
export function solidSegmentClear(
  grid: NavGrid, from: Point, to: Point, radius: number, piles: SolidPile[], drop?: SolidDropApproach,
  sealCorners = true,
): boolean {
  return solidSegmentClearXY(grid, from.x, from.y, to.x, to.y, radius, piles, drop, sealCorners);
}

function blockingStationaryGatherer(
  units: readonly Entity[], entity: Entity, px: number, py: number,
): Entity | undefined {
  let best: Entity | undefined;
  let bestDistSq = Infinity;
  let bestId = Infinity;
  const er = entity.radius, owner = entity.owner, eid = entity.id;
  for (let i = 0, len = units.length; i < len; i++) {
    const u = units[i]!;
    if (u.dead || u.id === eid || u.owner !== owner || u.activity !== 'gathering') continue;
    const need = er + u.radius - 1e-9;
    const dx = px - u.position.x;
    if (dx >= need || dx <= -need) continue;
    const dy = py - u.position.y;
    if (dy >= need || dy <= -need) continue;
    const distSq = dx * dx + dy * dy;
    if (distSq < need * need && (distSq < bestDistSq - 1e-12
      || (Math.abs(distSq - bestDistSq) <= 1e-12 && u.id < bestId))) {
      best = u;
      bestDistSq = distSq;
      bestId = u.id;
    }
  }
  return best;
}

/**
 * One clearance-checked step. A step may enter the tile it already stands on
 * (a worker recovering from inside a footprint keeps moving), never a tile
 * the grid blocks, and never a solid pile's stand-off disc; when the straight
 * step is refused the step slides along one axis, which is what skirts a
 * disc's edge instead of walking on the spot.
 */
function stepToward(
  grid: NavGrid, entity: Entity, target: Point, step: number, piles: SolidPile[], drop?: SolidDropApproach,
  sealCorners = true, avoidUnits?: readonly Entity[],
): StepResult {
  const from = entity.position;
  const dx = target.x - from.x, dy = target.y - from.y;
  const d = Math.hypot(dx, dy);
  const length = Math.min(step, d);
  if (length <= 1e-12) return 'arrived';
  const accept = (x: number, y: number): boolean => {
    // All fallbacks obey the same swept segment/corner check, not merely
    // endpoint clearance. A diagonal cannot slip through two blocked cells.
    if (!solidSegmentClearXY(grid, from.x, from.y, x, y, entity.radius, piles, drop, sealCorners)) return false;
    entity.position.x = x;
    entity.position.y = y;
    return true;
  };
  const straightX = from.x + dx / d * length, straightY = from.y + dy / d * length;
  if (solidSegmentClearXY(grid, from.x, from.y, straightX, straightY, entity.radius, piles, drop, sealCorners)) {
    // #427/#439 (v21): when walking past a stationary same-owner co-gatherer
    // on a tight Ring 0 rim, skirt tangentially around their disc instead of
    // clipping through their shoulder, requiring strict forward progress toward
    // `target` so units never orbit or deadlock crowded woodlines/corridors.
    if (avoidUnits) {
      const blocker = blockingStationaryGatherer(avoidUnits, entity, straightX, straightY);
      if (blocker) {
        const bx = blocker.position.x, by = blocker.position.y;
        const nx = from.x - bx, ny = from.y - by;
        const nl = Math.hypot(nx, ny);
        const dNext = Math.hypot(straightX - bx, straightY - by);
        if (nl > 1e-9 && dNext < nl - 1e-9) {
          const contact = entity.radius + blocker.radius;
          const radial = nl < contact ? Math.min(Math.SQRT1_2, (contact - nl) / length) : 0;
          const tangential = Math.sqrt(1 - radial * radial);
          const ux = nx / nl, uy = ny / nl;
          const minForward = 0.15 * length * d;
          const sides = [1, -1].map(sign => {
            const x = from.x + (ux * radial - uy * sign * tangential) * length;
            const y = from.y + (uy * radial + ux * sign * tangential) * length;
            return { sign, x, y, key: (x - target.x) ** 2 + (y - target.y) ** 2 };
          }).sort((a, b) => a.key - b.key || a.sign - b.sign);
          for (const side of sides) {
            if ((side.x - from.x) * dx + (side.y - from.y) * dy > minForward
              && !blockingStationaryGatherer(avoidUnits, entity, side.x, side.y)
              && accept(side.x, side.y)) {
              return 'moved';
            }
          }
        }
      }
    }
    entity.position.x = straightX;
    entity.position.y = straightY;
    return d <= step ? 'arrived' : 'moved';
  }
  // Skirt the disc the straight step would enter: step along its rim,
  // toward whichever side heads at the target. One stride around the edge
  // covers what an axis staircase pays sqrt(2) for.
  let blocking: SolidPile | undefined;
  let blockingScore = Infinity;
  let blockingIndex = Infinity;
  someSolidPileInBox(piles, straightX, straightY, straightX, straightY, entity.radius, (pile, index) => {
    const pdx = straightX - pile.x, pdy = straightY - pile.y;
    const need = pile.radius + entity.radius - 1e-9;
    const score = pdx * pdx + pdy * pdy;
    if (score < need * need && (score < blockingScore - 1e-12
      || (Math.abs(score - blockingScore) <= 1e-12 && index < blockingIndex))) {
      blocking = pile;
      blockingScore = score;
      blockingIndex = index;
    }
    return false;
  });
  if (blocking) {
    const nx = from.x - blocking.x, ny = from.y - blocking.y;
    const nl = Math.hypot(nx, ny) || 1;
    // On the rim this is a pure tangent; further out it spirals in while it
    // circles, up to half a stride, so a distant walker closes on the edge
    // instead of orbiting it. The blend is a unit stride either way.
    const inward = Math.min(Math.SQRT1_2, Math.max(0, nl - blocking.radius - entity.radius) / step);
    const tangential = Math.sqrt(1 - inward * inward);
    const sides = [1, -1].map(sign => {
      const x = from.x + (nx / nl * -inward - ny / nl * sign * tangential) * step;
      const y = from.y + (ny / nl * -inward + nx / nl * sign * tangential) * step;
      return { sign, x, y, key: (x - target.x) ** 2 + (y - target.y) ** 2 };
    }).sort((a, b) => a.key - b.key || a.sign - b.sign);
    if (avoidUnits) {
      for (const side of sides) {
        if ((side.x - from.x) * dx + (side.y - from.y) * dy > 0
          && !blockingStationaryGatherer(avoidUnits, entity, side.x, side.y)
          && accept(side.x, side.y)) {
          return 'moved';
        }
      }
    }
    for (const side of sides) if (accept(side.x, side.y)) return 'moved';
  }
  const sx = Math.sign(dx), sy = Math.sign(dy);
  if (sx && accept(from.x + sx * Math.min(length, Math.abs(dx)), from.y)) return 'moved';
  if (sy && accept(from.x, from.y + sy * Math.min(length, Math.abs(dy)))) return 'moved';
  return 'held';
}

/**
 * Walk a worker that starts inside a pile's stand-off — a save loaded from a
 * clipped position — back out over legal steps, never a teleport. Every
 * accepted step must strictly reduce the total violation, and the axis
 * fallbacks leave even the seam between two touching piles, where the
 * gradient cancels.
 */
export function escapeSolidPiles(grid: NavGrid, entity: Entity, step: number, piles: SolidPile[]): boolean {
  const from = { x: entity.position.x, y: entity.position.y };
  const margin = step + entity.radius;
  const localEntries: { index: number; pile: SolidPile }[] = [];
  someSolidPileInBox(
    piles, from.x - margin, from.y - margin, from.x + margin, from.y + margin, 0,
    (pile, index) => { localEntries.push({ index, pile }); return false; },
  );
  localEntries.sort((a, b) => a.index - b.index);
  const local = localEntries.map(entry => entry.pile);
  const violation = (x: number, y: number): number => {
    let total = 0;
    for (const pile of local) {
      const gap = pile.radius + entity.radius - 1e-9 - Math.hypot(x - pile.x, y - pile.y);
      if (gap > 0) total += gap * gap;
    }
    return total;
  };
  const before = violation(from.x, from.y);
  if (before <= 0) return false;
  const accept = (x: number, y: number): boolean => {
    if (!solidSegmentClear(grid, from, { x, y }, 0, [])) return false;
    // Escape an existing overlap, never create a new one with another pile.
    for (const pile of local) {
      const need = pile.radius + entity.radius - 1e-9;
      if (Math.hypot(from.x - pile.x, from.y - pile.y) >= need
        && !solidSegmentClear(grid, from, { x, y }, entity.radius, [pile])) return false;
    }
    if (violation(x, y) >= before - 1e-12) return false;
    entity.position.x = x;
    entity.position.y = y;
    return true;
  };
  // The outward gradient, plus a per-worker tilt so the seam between two
  // touching piles never cancels it exactly; ties resolve by axis order.
  let gx = 0, gy = 0;
  for (const pile of local) {
    const dx = from.x - pile.x, dy = from.y - pile.y;
    const d = Math.hypot(dx, dy);
    const gap = pile.radius + entity.radius - 1e-9 - d;
    if (gap <= 0) continue;
    gx += dx / (d || 1) * gap;
    gy += dy / (d || 1) * gap;
  }
  const phase = entity.id * 2.399963229728653;
  gx += Math.cos(phase) * 1e-3;
  gy += Math.sin(phase) * 1e-3;
  const gradient = Math.hypot(gx, gy);
  if (gradient > 0 && accept(from.x + gx / gradient * step, from.y + gy / gradient * step)) return true;
  for (const [ax, ay] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
    if (accept(from.x + ax * step, from.y + ay * step)) return true;
  }
  return false;
}

/**
 * Grid navigation for a v19 solid gatherer: the same path following and
 * repathing discipline as the shared walker, with every accepted step also
 * checked against the pile stand-off, and a recovering walk out of any disc
 * it starts inside. Returns 'arrived' when the destination is reached or the
 * ground refuses to take the walker closer, 'held' when no legal step exists.
 */
export function moveSolidGatherer(
  grid: NavGrid, entity: Entity, destination: Point, speed: number, ctx: SolidContext, directRange = 0,
  drop?: SolidDropApproach,
): StepResult {
  const step = speed * TICK_SECONDS;
  const piles = ctx.piles;
  const v2 = (ctx.version ?? 2) >= 2;
  const avoidUnits = (ctx.version ?? 0) >= 3 ? (ctx.villagers ?? ctx.units) : undefined;
  if (violatesSolidPile(piles, entity.position.x, entity.position.y, entity.radius)) {
    const escaped = escapeSolidPiles(grid, entity, step, piles);
    entity.stuckTicks = escaped ? 0 : (entity.stuckTicks ?? 0) + 1;
    return escaped ? 'moved' : 'held';
  }
  // A clear route to an exact work slot needs no tile-centre detour, even
  // before the final-approach radius. Check the entire route, not just this
  // tick's endpoint; the direct-range fallback below can still skirt a rim.
  if (solidSegmentClear(grid, entity.position, destination, entity.radius, piles, drop, v2)) {
    delete entity.path;
    delete entity.pathGoal;
    entity.pathGoal = { ...destination };
    const result = stepToward(grid, entity, destination, step, piles, drop, v2, avoidUnits);
    entity.stuckTicks = result === 'held' ? (entity.stuckTicks ?? 0) + 1 : 0;
    // Keep the slot claim until the task actually starts work. Separation
    // runs after movement and may nudge an arriving worker off the boundary.
    // Dropping the claim here made that worker abandon its slot next tick.
    return result;
  }
  // A drop site's centre is solid, so a centre-to-centre visibility test
  // can never shortcut its grid route. Test the near-side final-approach
  // point instead; the caller still owns the unchanged deposit reach.
  // The actual stride is checked again against every cell and pile.
  const remaining = distance(entity.position, destination);
  if (directRange > 0 && remaining > directRange
    && isBlocked(grid, Math.floor(destination.x), Math.floor(destination.y))) {
    const fraction = (remaining - directRange) / remaining;
    const approach = {
      x: entity.position.x + (destination.x - entity.position.x) * fraction,
      y: entity.position.y + (destination.y - entity.position.y) * fraction,
    };
    if (solidSegmentClear(grid, entity.position, approach, entity.radius, piles, drop, v2)) {
      const result = stepToward(grid, entity, destination, step, piles, drop, v2, avoidUnits);
      if (result !== 'held') {
        delete entity.path;
        delete entity.pathGoal;
        entity.pathGoal = { ...destination };
        entity.stuckTicks = 0;
        return result;
      }
    }
  }
  // Final approach straight at the target, as the shared walker takes it:
  // still clearance-checked, so a disc on the line slides around it rather
  // than walking a staircase or walking on the spot. A held direct step falls
  // through to the grid route instead of freezing on the spot.
  if (directRange > 0 && distance(entity.position, destination) <= directRange) {
    const result = stepToward(grid, entity, destination, step, piles, drop, v2, avoidUnits);
    if (result === 'arrived') {
      delete entity.path;
      delete entity.pathGoal;
      entity.pathGoal = { ...destination };
      entity.stuckTicks = 0;
      return 'arrived';
    }
    if (result === 'moved') {
      delete entity.path;
      delete entity.pathGoal;
      entity.pathGoal = { ...destination };
      entity.stuckTicks = 0;
      return 'moved';
    }
    entity.stuckTicks = (entity.stuckTicks ?? 0) + 1;
  }
  const routing = grid.routing ?? grid;
  const goalChanged = !entity.pathGoal
    || Math.abs(entity.pathGoal.x - destination.x) > 0.5 || Math.abs(entity.pathGoal.y - destination.y) > 0.5;
  const nextBlocked = entity.path?.length
    ? isBlocked(routing, Math.floor(entity.path[0]!.x), Math.floor(entity.path[0]!.y))
    : false;
  // One fresh search per stall, never a repath every tick: repeated finds on
  // the same tiles answer from the tick's path cache anyway, and the stall
  // counter is left alone so a caller's bounded-failure window still fires.
  if (goalChanged || nextBlocked || !entity.path || (entity.stuckTicks ?? 0) === 30) {
    // A command may leave an undefined route property behind. Normalize just
    // these v19 route keys before inserting them, including after JSON load.
    delete entity.path;
    delete entity.pathGoal;
    let path = findPath(routing, entity.position, destination);
    if (v2 && directRange > 0
      && (!path || !path.length || distance(path[path.length - 1]!, destination) > directRange)) {
      const tightRange = Math.max(1.5, directRange - 0.6);
      const detour = findPathWithinRange(routing, entity.position, destination, tightRange)
        ?? findPathWithinRange(routing, entity.position, destination, directRange);
      if (detour) path = detour;
    }
    entity.path = path;
    entity.pathGoal = { ...destination };
    if (!entity.path) {
      // Remember a failed search as an empty route. Clearing it also cleared
      // stuckTicks and repeated the same failed search every tick forever.
      entity.path = [];
    }
  }
  const before = { ...entity.position };
  while (entity.path.length && distance(entity.position, entity.path[0]) <= 0.12) entity.path.shift();
  // The grid's centres are routing hints, not mandatory detours. In the
  // observed return leg they made workers walk away from the mill to a cell
  // centre even though the next segment was already clear.
  while (entity.path.length > 1
    && solidSegmentClear(grid, entity.position, entity.path[1]!, entity.radius, piles, drop, v2)) entity.path.shift();
  let result: StepResult;
  if (!entity.path.length) {
    const tile = tileOf(destination);
    if (isBlocked(grid, tile.x, tile.y)) {
      entity.stuckTicks = (entity.stuckTicks ?? 0) + 1;
      return 'held';
    }
    result = stepToward(grid, entity, destination, step, piles, drop, v2, avoidUnits);
  } else {
    result = stepToward(grid, entity, entity.path[0], step, piles, drop, v2, avoidUnits);
  }
  if (result === 'arrived' && !entity.path.length) {
    delete entity.path;
    entity.stuckTicks = 0;
    return 'arrived';
  }
  const closer = v2 && distance(entity.position, destination) < distance(before, destination) - 1e-6;
  if (distance(before, entity.position) < step * 0.5 || (v2 && !entity.path?.length && !closer)) {
    entity.stuckTicks = (entity.stuckTicks ?? 0) + 1;
  } else {
    entity.stuckTicks = 0;
  }
  return result;
}
