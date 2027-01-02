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
  distance, findPath, findPathWithinRange, halfExtent, indexForPiles, invalidatePileIndex,
  isSolidCellBlocked as isBlocked, navObstacleEpoch, solidPileById, solidPilesFor, someSolidPileInBox,
  terrainLayer, tileOf, violatesSolidPile,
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
interface UnitGridPoolEntry {
  head: Int32Array;
  next: Int32Array;
  touched: Int32Array;
  touchedCount: number;
}

export interface SolidContext {
  piles: SolidPile[];
  units: Entity[];
  villagers?: Entity[];
  villagersByOwner?: (Entity[] | undefined)[];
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
  unitGridPoolEntry?: UnitGridPoolEntry;
}

const UNIT_CELL_SHIFT = 2; // 4x4 tile cells
const EMPTY_CONTEXT: SolidContext = {
  piles: [], units: [], villagers: [], entitiesLen: 0, width: 0, height: 0,
  unitGridBuilt: false, unitGridCols: 0, unitGridRows: 0, maxUnitRadius: 0,
};
const contextCache = new WeakMap<GameState, { tick: number; context: SolidContext }>();
const unitGridPool = new WeakMap<GameState, UnitGridPoolEntry>();

function ensureUnitSpatialIndex(state: GameState | undefined, ctx: SolidContext): boolean {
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
  let pool = ctx.unitGridPoolEntry ?? (state !== undefined ? unitGridPool.get(state) : undefined);
  if (!pool) {
    pool = {
      head: new Int32Array(totalCells).fill(-1),
      next: new Int32Array(Math.max(256, len)),
      touched: new Int32Array(Math.max(256, len)),
      touchedCount: 0,
    };
    if (state !== undefined) unitGridPool.set(state, pool);
    ctx.unitGridPoolEntry = pool;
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
  const maxCol = cols - 1, maxRow = rows - 1;
  for (let i = 0; i < len; i++) {
    const u = units[i]!;
    if (u.radius > maxR) maxR = u.radius;
    const ux = u.position.x, uy = u.position.y;
    let cx = ux < 0 ? 0 : (ux | 0) >> UNIT_CELL_SHIFT;
    if (cx > maxCol) cx = maxCol;
    let cy = uy < 0 ? 0 : (uy | 0) >> UNIT_CELL_SHIFT;
    if (cy > maxRow) cy = maxRow;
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
    const villagersByOwner: (Entity[] | undefined)[] = [undefined, undefined, undefined, undefined, undefined, undefined];
    const src = candidates ?? getSpatialEntities(state).nonResRefs;
    for (let i = 0, len = src.length; i < len; i++) {
      const entity = src[i]!;
      if (!entity.dead && entity.kind !== 'resource' && isUnit(entity.kind)) {
        units.push(entity);
        if (entity.kind === 'villager') {
          villagers.push(entity);
          const o = entity.owner;
          if (o >= 1 && o <= 5) {
            let bucket = villagersByOwner[o];
            if (bucket === undefined) { bucket = []; villagersByOwner[o] = bucket; }
            bucket.push(entity);
          }
        }
      }
    }
    let pool = unitGridPool.get(state);
    if (!pool && state.width > 0 && state.height > 0) {
      const cols = (state.width >> UNIT_CELL_SHIFT) + 2;
      const rows = (state.height >> UNIT_CELL_SHIFT) + 2;
      pool = {
        head: new Int32Array(cols * rows).fill(-1),
        next: new Int32Array(Math.max(256, units.length)),
        touched: new Int32Array(Math.max(256, units.length)),
        touchedCount: 0,
      };
      unitGridPool.set(state, pool);
    }
    cached = {
      tick: state.tick,
      context: {
        piles, units, villagers, villagersByOwner, version: state.solidResourceVersion,
        entitiesLen, width: state.width, height: state.height,
        unitGridBuilt: false, unitGridCols: 0, unitGridRows: 0, maxUnitRadius: 0,
        unitGridPoolEntry: pool,
      },
    };
    contextCache.set(state, cached);
  }
  return cached.context;
}

/** The stand-off distance between a villager and one pile: both radii. */
const standOff = (pile: { radius: number }, worker: { radius: number }): number => pile.radius + worker.radius;

/** Fast inline equivalent of `isSolidCellBlocked(grid, x, y)` without cross-module overhead. */
function isCellBlockedFast(
  width: number, height: number, blocked: Uint8Array,
  onlyU8: Uint8Array | undefined, onlySet: Set<number> | undefined,
  x: number, y: number,
): boolean {
  if (x < 0 || y < 0 || x >= width || y >= height) return true;
  const at = y * width + x;
  if (blocked[at] !== 1) return false;
  if (onlyU8 !== undefined) return onlyU8[at] !== 1;
  if (onlySet !== undefined) return !onlySet.has(at);
  return true;
}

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
  const reach = node.radius + entity.radius;
  const ex = entity.position.x, ey = entity.position.y, er = entity.radius;
  const nx = node.position.x, ny = node.position.y;
  const maxReach = reach + 0.3 + 1e-9;
  const ndx = ex - nx, ndy = ey - ny;
  if (ndx > maxReach || ndx < -maxReach || ndy > maxReach || ndy < -maxReach) return false;
  const d = Math.hypot(ndx, ndy);
  if (d < reach - 1e-9 || d > maxReach) return false;
  const only = grid.solidOnly;
  if (isCellBlockedFast(
    grid.width, grid.height, grid.blocked,
    only instanceof Uint8Array ? only : undefined,
    only instanceof Uint8Array ? undefined : only,
    Math.floor(ex), Math.floor(ey),
  )) return false;
  if (violatesSolidPile(ctx.piles, ex, ey, er)) return false;
  // Finish the assigned approach before starting work. Otherwise a worker
  // routed to the far side stops at the first legal near-side pose, stealing
  // the short slot reserved for a later returner and invalidating its route.
  const goal = entity.pathGoal;
  if (goal) {
    const goalRange = Math.hypot(goal.x - nx, goal.y - ny);
    const goalTol = (ctx.version ?? 0) >= 3 ? 2e-3 : 1e-7;
    if (goalRange >= reach - 1e-9 && goalRange <= reach + 0.3 + 1e-9
      && Math.hypot(ex - goal.x, ey - goal.y) > goalTol) return false;
  }
  const owner = entity.owner as PlayerId;   // a gatherer is always a seated player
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
const localNearbyX = new Float64Array(84);
const localNearbyY = new Float64Array(84);
const localNearbyR = new Float64Array(84);
const localPileX = new Float64Array(128);
const localPileY = new Float64Array(128);
const localPileR = new Float64Array(128);
const localCornerIdx = new Int32Array(128);
const localAvailOrder = new Int32Array(128);
const localAvailDist = new Float64Array(128);
const localAvailEff = new Float64Array(128);
const localAvailFlag = new Uint8Array(128);

// Reusable non-reentrant scratch buffers for `solidWorkSlot` (zero per-call array/object churn).
const nearPileIdxScratch = new Int32Array(256);
const nearPileRefScratch: SolidPile[] = [];
const planningPilesScratch: SolidPile[] = [];
const planXScratch = new Float64Array(260);
const planYScratch = new Float64Array(260);
const planRScratch = new Float64Array(260);
const nearUnitsScratch: Entity[] = [];
const nearUnitXScratch = new Float64Array(128);
const nearUnitYScratch = new Float64Array(128);
const nearUnitRScratch = new Float64Array(128);
const resXScratch = new Float64Array(128);
const resYScratch = new Float64Array(128);
const resRScratch = new Float64Array(128);
const candXScratch = new Float64Array(128);
const candYScratch = new Float64Array(128);
const availIdxScratch = new Int32Array(128);
const allocXScratch = new Float64Array(64);
const allocYScratch = new Float64Array(64);
const standingNearScratch: SolidPile[] = [];

/** Flat-array segment clearance specialized for `localApproachCosts` (`drop === undefined`). */
function localSegmentClearFlat(
  width: number, height: number, blocked: Uint8Array,
  onlyU8: Uint8Array | undefined, onlySet: Set<number> | undefined,
  fx: number, fy: number, tx: number, ty: number,
  radius: number, piles: SolidPile[], pCount: number, sealCorners: boolean,
): boolean {
  const dx = tx - fx, dy = ty - fy;
  const squared = dx * dx + dy * dy;
  // Fast pile-disc rejection first for small local pile lists (woodline chords fail on discs
  // even when tree tiles are `solidOnly` passable in the grid DDA).
  if (pCount > 0 && pCount <= 32) {
    const minX = fx < tx ? fx : tx, maxX = fx > tx ? fx : tx;
    const minY = fy < ty ? fy : ty, maxY = fy > ty ? fy : ty;
    const checkCorner = sealCorners && radius > 0 && squared > 0;
    const cornerExtra = checkCorner ? 0.05 : 0;
    let cornerCount = 0;
    for (let i = 0; i < pCount; i++) {
      const px = localPileX[i]!, py = localPileY[i]!, pr = localPileR[i]!;
      const reach = pr + radius + cornerExtra;
      if (px + reach < minX || px - reach > maxX || py + reach < minY || py - reach > maxY) continue;
      const t = squared ? Math.max(0, Math.min(1, ((px - fx) * dx + (py - fy) * dy) / squared)) : 0;
      const need = pr + radius - 1e-9;
      const ddx = fx + dx * t - px;
      const ddy = fy + dy * t - py;
      const distSq = ddx * ddx + ddy * ddy;
      if (distSq < need * need) return false;
      if (checkCorner) {
        const cn = need + 0.05;
        if (distSq <= cn * cn) localCornerIdx[cornerCount++] = i;
      }
    }
    if (!gridSegmentClearFast(width, height, blocked, onlyU8, onlySet, fx, fy, tx, ty, dx, dy)) return false;
    if (cornerCount < 2) return true;
    for (let i = 0; i < cornerCount; i++) {
      const ai = localCornerIdx[i]!;
      const ax = localPileX[ai]!, ay = localPileY[ai]!, ar = localPileR[ai]!;
      for (let j = i + 1; j < cornerCount; j++) {
        const bi = localCornerIdx[j]!;
        const bx = localPileX[bi]!, by = localPileY[bi]!, br = localPileR[bi]!;
        const abx = bx - ax, aby = by - ay;
        const aabx = abx < 0 ? -abx : abx, aaby = aby < 0 ? -aby : aby;
        if (aabx <= 1e-6 || aaby <= 1e-6) continue;
        const span = ar + br + 1e-6;
        if (aabx > span || aaby > span) continue;
        if (Math.hypot(abx, aby) >= ar + br + radius * 2 + 0.05) continue;
        const c1 = dx * (ay - fy) - dy * (ax - fx);
        const c2 = dx * (by - fy) - dy * (bx - fx);
        if (c1 * c2 >= -1e-12) continue;
        const c3 = abx * (fy - ay) - aby * (fx - ax);
        const c4 = abx * (ty - ay) - aby * (tx - ax);
        if (c3 * c4 < -1e-12 || (Math.abs(c4) <= 1e-12 && Math.abs(c3) > 1e-12)) return false;
      }
    }
    return true;
  }
  return solidSegmentClearXY(
    { width, height, blocked, solidOnly: onlyU8 ?? onlySet },
    fx, fy, tx, ty, radius, piles, undefined, sealCorners,
  );
}

/** A bounded local visibility graph, not a board search per candidate.
 * Circumscribed rings provide legal chords around nearby discs; every edge
 * is swept against the real grid and all supplied piles. Long or crowded
 * routes retain the existing grid fallback. This estimates slot costs only,
 * never authorizes movement or declares a global route unreachable.
 *
 * When `availCount > 0` (the caller only selects the minimum-effective-cost
 * available goal and does not reuse this origin for another queue entry),
 * Dijkstra terminates as soon as `nextCost > bestEff + 1e-5` and tests
 * available goals at `from` in ascending Euclidean order first — 100%
 * bit-identical to full all-goals Dijkstra while pruning >95% of segments. */
function localApproachCosts(
  grid: NavGrid, fromX: number, fromY: number,
  goalX: Float64Array, goalY: Float64Array, goalCount: number,
  radius: number, piles: SolidPile[], sealCorners: boolean,
  availIndices: Int32Array | undefined, availCount: number,
  ring0Count: number, ring1Penalty: number,
): Float64Array | undefined {
  let nPoints = 1 + goalCount;
  if (nPoints > 400) return undefined;
  let minX = fromX, maxX = fromX, minY = fromY, maxY = fromY;
  localPx[0] = fromX;
  localPy[0] = fromY;
  for (let i = 0; i < goalCount; i++) {
    const gx = goalX[i]!, gy = goalY[i]!;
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

  const pLen = piles.length;
  let nearbyCount = 0;
  if (pLen <= 32) {
    for (let i = 0; i < pLen; i++) {
      const pile = piles[i]!;
      const px = pile.x, py = pile.y, pr = pile.radius;
      localPileX[i] = px;
      localPileY[i] = py;
      localPileR[i] = pr;
      if (px + pr >= minX && px - pr <= maxX && py + pr >= minY && py - pr <= maxY) {
        localNearbyX[nearbyCount] = px;
        localNearbyY[nearbyCount] = py;
        localNearbyR[nearbyCount] = pr;
        nearbyCount++;
      }
    }
  } else {
    someSolidPileInBox(piles, minX, minY, maxX, maxY, 0, pile => {
      if (pile.x + pile.radius >= minX && pile.x - pile.radius <= maxX
        && pile.y + pile.radius >= minY && pile.y - pile.radius <= maxY) {
        if (nearbyCount < 81) {
          localNearbyX[nearbyCount] = pile.x;
          localNearbyY[nearbyCount] = pile.y;
          localNearbyR[nearbyCount] = pile.radius;
        }
        nearbyCount++;
      }
      return false;
    });
  }
  if (nearbyCount > 80) return undefined;

  const width = grid.width, height = grid.height, blocked = grid.blocked;
  const solidOnly = grid.solidOnly;
  const onlyU8 = solidOnly instanceof Uint8Array ? solidOnly : undefined;
  const onlySet = solidOnly instanceof Uint8Array ? undefined : solidOnly;

  for (let p = 0; p < nearbyCount; p++) {
    const bx = localNearbyX[p]!, by = localNearbyY[p]!, br = localNearbyR[p]!;
    const ring = (br + radius) / RING16_COS_HALF + 1e-3;
    for (let k = 0; k < RING16_SIDES; k++) {
      const px = bx + RING16_COS[k]! * ring;
      const py = by + RING16_SIN[k]! * ring;
      if (isCellBlockedFast(width, height, blocked, onlyU8, onlySet, Math.floor(px), Math.floor(py))) continue;
      let violated = false;
      if (pLen <= 32) {
        for (let j = 0; j < pLen; j++) {
          const ddx = px - localPileX[j]!, ddy = py - localPileY[j]!;
          const need = localPileR[j]! + radius - 1e-9;
          if (ddx * ddx + ddy * ddy < need * need) { violated = true; break; }
        }
      } else {
        violated = violatesSolidPile(piles, px, py, radius);
      }
      if (!violated) {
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

  // Bounded early-exit Dijkstra when caller only needs the winning available goal.
  if (availIndices !== undefined && availCount > 0) {
    for (let i = 0; i < goalCount; i++) localAvailFlag[i] = 0;
    // Order available goals by Euclidean effective cost from `from` so the very first
    // unobstructed near-side slot immediately tightens `bestEff` before scanning rings.
    for (let a = 0; a < availCount; a++) {
      const gi = availIndices[a]!;
      localAvailFlag[gi] = 1;
      const d = Math.hypot(localPx[gi + 1]! - fromX, localPy[gi + 1]! - fromY);
      const eff = gi >= ring0Count ? d + ring1Penalty : d;
      let pos = a;
      while (pos > 0 && localAvailEff[pos - 1]! > eff) {
        localAvailEff[pos] = localAvailEff[pos - 1]!;
        localAvailDist[pos] = localAvailDist[pos - 1]!;
        localAvailOrder[pos] = localAvailOrder[pos - 1]!;
        pos--;
      }
      localAvailEff[pos] = eff;
      localAvailDist[pos] = d;
      localAvailOrder[pos] = gi;
    }

    const MARGIN = 1e-5; // >> 128 * 1e-9: preserves every possible tie chain bit-identically
    let bestEff = Infinity;
    localVisited[0] = 1;
    // Expand vertex 0 (`from`): available goals first (tightens `bestEff` immediately).
    for (let a = 0; a < availCount; a++) {
      const eff = localAvailEff[a]!;
      if (eff > bestEff + MARGIN) break;
      const gi = localAvailOrder[a]!;
      const idx = gi + 1;
      localAvailFlag[gi] = 2; // mark as tested from `from` (still !== 0 for availability checks)
      if (localSegmentClearFlat(
        width, height, blocked, onlyU8, onlySet,
        fromX, fromY, localPx[idx]!, localPy[idx]!, radius, piles, pLen, sealCorners,
      )) {
        localCosts[idx] = localAvailDist[a]!;
        if (eff < bestEff) bestEff = eff;
      }
    }
    // Expand remaining vertices from `from` within `bestEff + MARGIN`.
    // Only skip goals already tested in loop 1 (`=== 2`): untested Ring-1 goals with
    // `d <= cut0 < d + ring1Penalty` must still expand as intermediate stepping stones.
    const cut0 = bestEff + MARGIN;
    const cut0Sq = Number.isFinite(cut0) ? (cut0 + 1e-9) * (cut0 + 1e-9) : Infinity;
    for (let i = 1; i < nPoints; i++) {
      if (i <= goalCount && localAvailFlag[i - 1] === 2) continue;
      const dx = localPx[i]! - fromX, dy = localPy[i]! - fromY;
      if (dx > cut0 || dx < -cut0 || dy > cut0 || dy < -cut0) continue;
      if (dx * dx + dy * dy > cut0Sq) continue;
      const cost = Math.hypot(dx, dy);
      if (cost > cut0) continue;
      if (localSegmentClearFlat(
        width, height, blocked, onlyU8, onlySet,
        fromX, fromY, localPx[i]!, localPy[i]!, radius, piles, pLen, sealCorners,
      )) {
        localCosts[i] = cost;
      }
    }

    let unvisitedAvail = availCount;
    for (let count = 1; count < nPoints; count++) {
      let next = -1;
      let nextCost = Infinity;
      for (let i = 1; i < nPoints; i++) {
        if (localVisited[i] === 0) {
          const c = localCosts[i]!;
          if (c < nextCost) { next = i; nextCost = c; }
        }
      }
      if (next < 0 || nextCost > bestEff + MARGIN) break;
      localVisited[next] = 1;
      if (next <= goalCount && localAvailFlag[next - 1] !== 0) {
        const eff = (next - 1) >= ring0Count ? nextCost + ring1Penalty : nextCost;
        if (eff < bestEff) bestEff = eff;
        if (--unvisitedAvail === 0) break;
      }
      const nx = localPx[next]!, ny = localPy[next]!;
      const cutLimit = bestEff + MARGIN;
      for (let i = 1; i < nPoints; i++) {
        if (localVisited[i] !== 0) continue;
        const curCost = localCosts[i]!;
        const cap = curCost < cutLimit ? curCost : cutLimit;
        const rem = cap - nextCost;
        if (rem <= -1e-9) continue;
        const dx = localPx[i]! - nx, dy = localPy[i]! - ny;
        const adx = dx < 0 ? -dx : dx, ady = dy < 0 ? -dy : dy;
        const bound = rem + 1e-9;
        if (adx > bound || ady > bound) continue;
        if (dx * dx + dy * dy > bound * bound) continue;
        const cost = nextCost + Math.hypot(dx, dy);
        if (cost >= curCost - 1e-9 || cost > cutLimit) continue;
        if (!localSegmentClearFlat(
          width, height, blocked, onlyU8, onlySet,
          nx, ny, localPx[i]!, localPy[i]!, radius, piles, pLen, sealCorners,
        )) continue;
        localCosts[i] = cost;
        if (i <= goalCount && localAvailFlag[i - 1] !== 0) {
          const eff = (i - 1) >= ring0Count ? cost + ring1Penalty : cost;
          if (eff < bestEff) bestEff = eff;
        }
      }
    }
    return localCosts;
  }

  // Full all-goals Dijkstra (only when multiple queue entries share this exact origin).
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
      const rem = curCost - nextCost;
      if (adx >= rem - 1e-9 || ady >= rem - 1e-9) continue;
      const cost = nextCost + Math.hypot(dx, dy);
      if (cost >= curCost - 1e-9
        || !localSegmentClearFlat(
          width, height, blocked, onlyU8, onlySet,
          nx, ny, localPx[i]!, localPy[i]!, radius, piles, pLen, sealCorners,
        )) continue;
      localCosts[i] = cost;
    }
  }
  return localCosts;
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
  standingNearScratch.length = 0;
  someSolidPileInBox(ctx.piles, nx - scope, ny - scope, nx + scope, ny + scope, 0, pile => {
    if (pile.id === node.id) return false;
    const maxD = scope + pile.radius;
    const dx = pile.x - nx, dy = pile.y - ny;
    if (dx > maxD || dx < -maxD || dy > maxD || dy < -maxD) return false;
    if (Math.hypot(dx, dy) > maxD) return false;
    if (!isTileVisible(state, owner, pile.x, pile.y)) return false;
    standingNearScratch.push(pile);
    return false;
  });
  const checkExit = (state.solidResourceVersion ?? 0) >= 2;
  const checkEntry = (state.solidResourceVersion ?? 0) >= 3;
  const width = grid.width, height = grid.height, blocked = grid.blocked;
  const solidOnly = grid.solidOnly;
  const onlyU8 = solidOnly instanceof Uint8Array ? solidOnly : undefined;
  const onlySet = solidOnly instanceof Uint8Array ? undefined : solidOnly;
  let planningPiles: SolidPile[] | undefined;
  const r0 = reach + 1e-3, r1 = reach + 0.3;
  const npLen = standingNearScratch.length;
  for (let ring = 0; ring < 2; ring++) {
    const radius = ring === 0 ? r0 : r1;
    for (let k = 0; k < SLOT_DIRECTIONS; k++) {
      const x = nx + SLOT_COS[k]! * radius;
      const y = ny + SLOT_SIN[k]! * radius;
      const cx = Math.floor(x), cy = Math.floor(y);
      if (isCellBlockedFast(width, height, blocked, onlyU8, onlySet, cx, cy)) continue;
      let ok = true;
      for (let p = 0; p < npLen; p++) {
        const pile = standingNearScratch[p]!;
        const dx = x - pile.x, dy = y - pile.y;
        const need = pile.radius + er + 1e-3;
        if (dx * dx + dy * dy < need * need) { ok = false; break; }
      }
      if (!ok) continue;
      if (checkExit) {
        if (!(cx >= 0 && cy >= 0 && cx < width && cy < height && blocked[cy * width + cx] === 0)) {
          planningPiles ??= [{ id: node.id, x: nx, y: ny, radius: node.radius }, ...standingNearScratch];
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
  const width = grid.width, height = grid.height, blocked = grid.blocked;
  const solidOnly = grid.solidOnly;
  const onlyU8 = solidOnly instanceof Uint8Array ? solidOnly : undefined;
  const onlySet = solidOnly instanceof Uint8Array ? undefined : solidOnly;
  const goal = entity.pathGoal;
  if (goal) {
    const gx = goal.x, gy = goal.y;
    const gdx = gx - nx, gdy = gy - ny;
    const maxBand = reach + 0.3 + 1e-9;
    const gd = (gdx <= maxBand && gdx >= -maxBand && gdy <= maxBand && gdy >= -maxBand)
      ? Math.hypot(gdx, gdy) : Infinity;
    const gcx = Math.floor(gx), gcy = Math.floor(gy);
    if (gd >= reach - 1e-9 && gd <= maxBand
      && !isCellBlockedFast(width, height, blocked, onlyU8, onlySet, gcx, gcy)) {
      let goalOk = true;
      const allPiles = ctx.piles;
      const apLen = allPiles.length;
      if (apLen <= 32) {
        for (let i = 0; i < apLen; i++) {
          const pile = allPiles[i]!;
          if (pile.id === node.id) continue;
          const pr = pile.radius;
          const need = pr + er;
          const pdx = gx - pile.x, pdy = gy - pile.y;
          if (pdx >= need || pdx <= -need || pdy >= need || pdy <= -need) continue;
          if (Math.hypot(pdx, pdy) >= need) continue;
          if (Math.hypot(pile.x - nx, pile.y - ny) > scope + pr) continue;
          if (isTileVisible(state, owner, pile.x, pile.y)) { goalOk = false; break; }
        }
      } else {
        const idx = indexForPiles(allPiles);
        const boxReach = idx.maxRadius + er;
        const c0 = Math.max(0, Math.floor(gx - boxReach) - idx.ox);
        const c1 = Math.min(idx.cols - 1, Math.floor(gx + boxReach) - idx.ox);
        const r0 = Math.max(0, Math.floor(gy - boxReach) - idx.oy);
        const r1 = Math.min(idx.rows - 1, Math.floor(gy + boxReach) - idx.oy);
        const head = idx.head!, next = idx.next!;
        const pxArr = idx.px!, pyArr = idx.py!, prArr = idx.pr!;
        outerGoalPile: for (let r = r0; r <= r1; r++) {
          const rowBase = r * idx.cols;
          for (let c = c0; c <= c1; c++) {
            for (let i = head[rowBase + c]!; i !== -1; i = next[i]!) {
              const px = pxArr[i]!, py = pyArr[i]!, pr = prArr[i]!;
              const need = pr + er;
              const pdx = gx - px, pdy = gy - py;
              if (pdx >= need || pdx <= -need || pdy >= need || pdy <= -need) continue;
              if (Math.hypot(pdx, pdy) >= need) continue;
              if (allPiles[i]!.id === node.id) continue;
              if (Math.hypot(px - nx, py - ny) > scope + pr) continue;
              if (isTileVisible(state, owner, px, py)) { goalOk = false; break outerGoalPile; }
            }
          }
        }
      }
      if (goalOk && checkExit) {
        if (!(gcx >= 0 && gcy >= 0 && gcx < width && gcy < height && blocked[gcy * width + gcx] === 0)) {
          invalidatePileIndex(planningPilesScratch);
          planningPilesScratch.length = 0;
          planningPilesScratch.push({ id: node.id, x: nx, y: ny, radius: node.radius });
          someSolidPileInBox(allPiles, nx - scope, ny - scope, nx + scope, ny + scope, 0, pile => {
            if (pile.id === node.id) return false;
            const maxD = scope + pile.radius;
            const dx = pile.x - nx, dy = pile.y - ny;
            if (dx > maxD || dx < -maxD || dy > maxD || dy < -maxD) return false;
            if (Math.hypot(dx, dy) > maxD) return false;
            if (!isTileVisible(state, owner, pile.x, pile.y)) return false;
            planningPilesScratch.push(pile);
            return false;
          });
          goalOk = hasFreeExitXY(grid, gx, gy, er, planningPilesScratch, true, checkEntry);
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
            const vils = (owner >= 1 && owner <= 5 ? ctx.villagersByOwner?.[owner] : undefined) ?? ctx.villagers ?? ctx.units;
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

  let nearPileCount = 0;
  let overflowEntries: { index: number; pile: SolidPile }[] | undefined;
  someSolidPileInBox(ctx.piles, nx - scope, ny - scope, nx + scope, ny + scope, 0, (pile, index) => {
    if (pile.id === node.id) return false; // the rings are built at its stand-off
    const maxD = scope + pile.radius;
    const dx = pile.x - nx, dy = pile.y - ny;
    if (dx > maxD || dx < -maxD || dy > maxD || dy < -maxD) return false;
    if (Math.hypot(dx, dy) > maxD) return false;
    if (!isTileVisible(state, owner, pile.x, pile.y)) return false;
    if (overflowEntries !== undefined) {
      overflowEntries.push({ index, pile });
    } else if (nearPileCount < 256) {
      // Insertion-sort in-place by original pile index (typically 2-12 nearby piles).
      let pos = nearPileCount;
      while (pos > 0 && nearPileIdxScratch[pos - 1]! > index) {
        nearPileIdxScratch[pos] = nearPileIdxScratch[pos - 1]!;
        nearPileRefScratch[pos] = nearPileRefScratch[pos - 1]!;
        pos--;
      }
      nearPileIdxScratch[pos] = index;
      nearPileRefScratch[pos] = pile;
      nearPileCount++;
    } else {
      overflowEntries = new Array<{ index: number; pile: SolidPile }>(nearPileCount + 1);
      for (let i = 0; i < nearPileCount; i++) {
        overflowEntries[i] = { index: nearPileIdxScratch[i]!, pile: nearPileRefScratch[i]! };
      }
      overflowEntries[nearPileCount] = { index, pile };
    }
    return false;
  });

  invalidatePileIndex(planningPilesScratch);
  planningPilesScratch.length = 0;
  planningPilesScratch.push({ id: node.id, x: nx, y: ny, radius: node.radius });
  if (overflowEntries !== undefined) {
    overflowEntries.sort((a, b) => a.index - b.index);
    for (let i = 0, len = overflowEntries.length; i < len; i++) {
      planningPilesScratch.push(overflowEntries[i]!.pile);
    }
  } else {
    for (let i = 0; i < nearPileCount; i++) {
      planningPilesScratch.push(nearPileRefScratch[i]!);
    }
  }
  const planLen = planningPilesScratch.length;

  nearUnitsScratch.length = 0;
  let reservedCount = 0;
  let overflowReserved: { x: number; y: number; radius: number }[] | undefined;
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
              nearUnitsScratch.push(unit);
            }
          }
        }
      }
    }
    const vils = (owner >= 1 && owner <= 5 ? ctx.villagersByOwner?.[owner] : undefined) ?? ctx.villagers ?? ctx.units;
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
        || isCellBlockedFast(width, height, blocked, onlyU8, onlySet, Math.floor(hx), Math.floor(hy))) continue;
      if (reservedCount < 128) {
        resXScratch[reservedCount] = hx;
        resYScratch[reservedCount] = hy;
        resRScratch[reservedCount] = ur;
        reservedCount++;
      } else {
        overflowReserved ??= [];
        overflowReserved.push({ x: hx, y: hy, radius: ur });
      }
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
        nearUnitsScratch.push(unit);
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
        || isCellBlockedFast(width, height, blocked, onlyU8, onlySet, Math.floor(hx), Math.floor(hy))) continue;
      if (reservedCount < 128) {
        resXScratch[reservedCount] = hx;
        resYScratch[reservedCount] = hy;
        resRScratch[reservedCount] = ur;
        reservedCount++;
      } else {
        overflowReserved ??= [];
        overflowReserved.push({ x: hx, y: hy, radius: ur });
      }
    }
  }

  let candCount = 0;
  let standing = false;
  let ring0Count = 0;
  const preferInnerRing = (state.solidResourceVersion ?? 0) >= 3;
  const r0 = reach + 1e-3, r1 = reach + 0.3;
  const nearUnitsLen = nearUnitsScratch.length;
  const flatPiles = planLen <= 260;
  if (flatPiles) {
    for (let p = 1; p < planLen; p++) {
      const pile = planningPilesScratch[p]!;
      planXScratch[p] = pile.x;
      planYScratch[p] = pile.y;
      planRScratch[p] = pile.radius + er + 1e-3;
    }
  }
  const flatUnits = nearUnitsLen <= 128;
  if (flatUnits) {
    for (let u = 0; u < nearUnitsLen; u++) {
      const unit = nearUnitsScratch[u]!;
      nearUnitXScratch[u] = unit.position.x;
      nearUnitYScratch[u] = unit.position.y;
      nearUnitRScratch[u] = unit.radius + er + 1e-3;
    }
  }
  for (let ring = 0; ring < 2; ring++) {
    const radius = ring === 0 ? r0 : r1;
    for (let k = 0; k < SLOT_DIRECTIONS; k++) {
      const x = nx + SLOT_COS[k]! * radius;
      const y = ny + SLOT_SIN[k]! * radius;
      const cx = Math.floor(x), cy = Math.floor(y);
      if (isCellBlockedFast(width, height, blocked, onlyU8, onlySet, cx, cy)) continue;
      let ok = true;
      if (flatPiles) {
        for (let p = 1; p < planLen; p++) {
          const dx = x - planXScratch[p]!, dy = y - planYScratch[p]!;
          const need = planRScratch[p]!;
          if (dx * dx + dy * dy < need * need) { ok = false; break; }
        }
      } else {
        for (let p = 1; p < planLen; p++) {
          const pile = planningPilesScratch[p]!;
          const dx = x - pile.x, dy = y - pile.y;
          const need = pile.radius + er + 1e-3;
          if (dx * dx + dy * dy < need * need) { ok = false; break; }
        }
      }
      if (!ok) continue;
      if (checkExit) {
        if (!(cx >= 0 && cy >= 0 && cx < width && cy < height && blocked[cy * width + cx] === 0)
          && !hasFreeExitXY(grid, x, y, er, planningPilesScratch, true, checkEntry)) continue;
      }
      standing = true;
      if (flatUnits) {
        for (let u = 0; u < nearUnitsLen; u++) {
          const dx = x - nearUnitXScratch[u]!, dy = y - nearUnitYScratch[u]!;
          const need = nearUnitRScratch[u]!;
          if (dx * dx + dy * dy < need * need) { ok = false; break; }
        }
      } else {
        for (let u = 0; u < nearUnitsLen; u++) {
          const unit = nearUnitsScratch[u]!;
          const dx = x - unit.position.x, dy = y - unit.position.y;
          const need = unit.radius + er + 1e-3;
          if (dx * dx + dy * dy < need * need) { ok = false; break; }
        }
      }
      if (ok) {
        for (let h = 0; h < reservedCount; h++) {
          const dx = x - resXScratch[h]!, dy = y - resYScratch[h]!;
          const need = resRScratch[h]! + er + 1e-3;
          if (dx * dx + dy * dy < need * need) { ok = false; break; }
        }
        if (ok && overflowReserved !== undefined) {
          for (let h = 0, hLen = overflowReserved.length; h < hLen; h++) {
            const hold = overflowReserved[h]!;
            const dx = x - hold.x, dy = y - hold.y;
            const need = hold.radius + er + 1e-3;
            if (dx * dx + dy * dy < need * need) { ok = false; break; }
          }
        }
      }
      if (!ok) continue;
      candXScratch[candCount] = x;
      candYScratch[candCount] = y;
      candCount++;
    }
    if (ring === 0) ring0Count = candCount;
  }
  if (candCount === 0) return { standing };
  // Allocate the free perimeter to the returning cohort, not to whichever
  // worker happens to reach it first. A loaded worker already walking home
  // still needs a slot on this same target. Its serialized route identifies
  // that detour; giving the longest outstanding journey first choice keeps
  // early returners from monopolising the short approaches on every trip.
  let queue: { unit: Entity; originX: number; originY: number; remaining: number }[] | undefined;
  const contenderSrc = entity.kind === 'villager'
    ? ((owner >= 1 && owner <= 5 ? ctx.villagersByOwner?.[owner] : undefined) ?? ctx.villagers ?? units)
    : units;
  for (let i = 0, len = contenderSrc.length; i < len; i++) {
    const unit = contenderSrc[i]!;
    if (unit.dead || unit.id === entity.id || unit.kind !== entity.kind || unit.owner !== owner
      || unit.radius !== er || unit.order.kind !== 'gather'
      || unit.order.targetId !== node.id || unit.solidReturnTarget !== undefined
      || unit.activity !== 'carrying' || !unit.carrying || !unit.pathGoal) continue;
    if (Math.hypot(unit.pathGoal.x - nx, unit.pathGoal.y - ny) <= ringMax) continue;
    const orig = approachOrigin(grid, unit.pathGoal, node.position);
    queue ??= [];
    queue.push({
      unit,
      originX: orig.x,
      originY: orig.y,
      remaining: Math.hypot(unit.position.x - unit.pathGoal.x, unit.position.y - unit.pathGoal.y),
    });
  }

  const ring1Penalty = preferInnerRing ? 0.45 : 0;
  // Common single-worker fast path (>90% of calls): zero queue/Map/Point/cost-copy allocations
  // and full bounded early-exit Dijkstra.
  if (queue === undefined) {
    for (let i = 0; i < candCount; i++) availIdxScratch[i] = i;
    const ox = entity.position.x, oy = entity.position.y;
    const costs = localApproachCosts(
      grid, ox, oy, candXScratch, candYScratch, candCount, er, planningPilesScratch, checkExit,
      availIdxScratch, candCount, ring0Count, ring1Penalty,
    );
    let useLocal = false;
    if (costs !== undefined) {
      for (let i = 0; i < candCount; i++) {
        if (Number.isFinite(costs[i + 1]!)) { useLocal = true; break; }
      }
    }
    let bestIdx = -1, bestKey = Infinity;
    for (let i = 0; i < candCount; i++) {
      const base = useLocal ? costs![i + 1]! : Math.hypot(candXScratch[i]! - ox, candYScratch[i]! - oy);
      const k = i >= ring0Count ? base + ring1Penalty : base;
      if (k < bestKey - 1e-9) { bestIdx = i; bestKey = k; }
    }
    return bestIdx >= 0
      ? { point: { x: candXScratch[bestIdx]!, y: candYScratch[bestIdx]! }, standing }
      : { standing };
  }

  if (queue.length > 1) queue.sort((a, b) => b.remaining - a.remaining || a.unit.id - b.unit.id);
  queue.push({ unit: entity, originX: entity.position.x, originY: entity.position.y, remaining: 0 });
  let allocCount = 0;
  let overflowAlloc: Point[] | undefined;
  const allocNeed = er * 2 + 1e-3;
  const allocNeedSq = allocNeed * allocNeed;
  // Several returners often share a drop site. Reuse only pure, call-local
  // estimates: no hidden reservation state or per-slot global A*.
  const cachedOrigins: { x: number; y: number; costs: Float64Array | undefined }[] = [];
  for (let q = 0, qLen = queue.length; q < qLen; q++) {
    const entry = queue[q]!;
    const ox = entry.originX, oy = entry.originY;
    let availCount = 0;
    for (let i = 0; i < candCount; i++) {
      const px = candXScratch[i]!, py = candYScratch[i]!;
      let taken = false;
      for (let a = 0; a < allocCount; a++) {
        const dx = allocXScratch[a]! - px, dy = allocYScratch[a]! - py;
        if (dx * dx + dy * dy < allocNeedSq) { taken = true; break; }
      }
      if (!taken && overflowAlloc !== undefined) {
        for (let a = 0, oLen = overflowAlloc.length; a < oLen; a++) {
          const hold = overflowAlloc[a]!;
          const dx = hold.x - px, dy = hold.y - py;
          if (dx * dx + dy * dy < allocNeedSq) { taken = true; break; }
        }
      }
      if (!taken) availIdxScratch[availCount++] = i;
    }

    let costs: Float64Array | undefined;
    let foundCached = false;
    for (let c = 0, cLen = cachedOrigins.length; c < cLen; c++) {
      const co = cachedOrigins[c]!;
      if (co.x === ox && co.y === oy) {
        costs = co.costs;
        foundCached = true;
        break;
      }
    }
    if (!foundCached) {
      let sameOriginLater = 0;
      for (let q2 = q + 1; q2 < qLen; q2++) {
        if (queue[q2]!.originX === ox && queue[q2]!.originY === oy) sameOriginLater++;
      }
      // Early-exit Dijkstra prunes >95% of segments; only fall back to caching a full
      // all-goals Dijkstra when >=4 returning workers share the exact same drop origin.
      const cacheFull = sameOriginLater >= 3;
      const rawCosts = localApproachCosts(
        grid, ox, oy, candXScratch, candYScratch, candCount, er, planningPilesScratch, checkExit,
        cacheFull ? undefined : availIdxScratch, cacheFull ? 0 : availCount,
        ring0Count, ring1Penalty,
      );
      if (cacheFull) {
        costs = rawCosts !== undefined ? rawCosts.slice(0, candCount + 1) : undefined;
        cachedOrigins.push({ x: ox, y: oy, costs });
      } else {
        costs = rawCosts;
      }
    }

    let useLocal = false;
    if (costs !== undefined) {
      for (let a = 0; a < availCount; a++) {
        if (Number.isFinite(costs[availIdxScratch[a]! + 1]!)) { useLocal = true; break; }
      }
    }
    let bestIdx = -1, bestKey = Infinity;
    for (let a = 0; a < availCount; a++) {
      const i = availIdxScratch[a]!;
      const base = useLocal ? costs![i + 1]! : Math.hypot(candXScratch[i]! - ox, candYScratch[i]! - oy);
      const k = i >= ring0Count ? base + ring1Penalty : base;
      if (k < bestKey - 1e-9) { bestIdx = i; bestKey = k; }
    }
    if (entry.unit.id === entity.id) {
      return bestIdx >= 0
        ? { point: { x: candXScratch[bestIdx]!, y: candYScratch[bestIdx]! }, standing }
        : { standing };
    }
    if (bestIdx >= 0) {
      const bx = candXScratch[bestIdx]!, by = candYScratch[bestIdx]!;
      if (allocCount < 64) {
        allocXScratch[allocCount] = bx;
        allocYScratch[allocCount] = by;
        allocCount++;
      } else {
        overflowAlloc ??= [];
        overflowAlloc.push({ x: bx, y: by });
      }
    } else {
      return { standing }; // the finite perimeter is already allocated
    }
  }
  return { standing };
}

export function clearSolidPath(entity: Entity): void {
  // JSON omits undefined keys. Delete the completed route so restoring a
  // working miner cannot change where its next route is inserted in a legacy
  // raw-JSON checksum. Older movement keeps its original serialization.
  if ('path' in entity) delete entity.path;
  if ('pathGoal' in entity) delete entity.pathGoal;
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
    const dropX = drop.position.x, dropY = drop.position.y;
    const quickSpanX = half.x + 6, quickSpanY = half.y + 6;
    const eraseObstacle = (other: Entity) => {
      if (other.dead || other.id === drop.id) return;
      const dx = other.position.x - dropX;
      if (dx > quickSpanX || dx < -quickSpanX) return;
      const dy = other.position.y - dropY;
      if (dy > quickSpanY || dy < -quickSpanY) return;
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

function gridCellBlockedFast(
  width: number, height: number, blocked: Uint8Array,
  onlyU8: Uint8Array | undefined, onlySet: Set<number> | undefined,
  cx: number, cy: number, drop: SolidDropApproach,
): boolean {
  if (!isCellBlockedFast(width, height, blocked, onlyU8, onlySet, cx, cy)) return false;
  return !(cx >= 0 && cy >= 0 && cx < width && cy < height && drop.cells.has(cy * width + cx));
}

function gridSegmentClearFast(
  width: number, height: number, blocked: Uint8Array,
  onlyU8: Uint8Array | undefined, onlySet: Set<number> | undefined,
  fx: number, fy: number, tx: number, ty: number, dx: number, dy: number,
): boolean {
  let x = Math.floor(fx), y = Math.floor(fy);
  const gx = Math.floor(tx), gy = Math.floor(ty);
  if ((x !== gx || y !== gy) && isCellBlockedFast(width, height, blocked, onlyU8, onlySet, gx, gy)) return false;
  const sx = dx > 0 ? 1 : dx < 0 ? -1 : 0;
  const sy = dy > 0 ? 1 : dy < 0 ? -1 : 0;
  const deltaX = dx ? 1 / (dx < 0 ? -dx : dx) : Infinity;
  const deltaY = dy ? 1 / (dy < 0 ? -dy : dy) : Infinity;
  let crossX = dx ? ((sx > 0 ? x + 1 : x) - fx) / dx : Infinity;
  let crossY = dy ? ((sy > 0 ? y + 1 : y) - fy) / dy : Infinity;
  while (x !== gx || y !== gy) {
    const minC = crossX < crossY ? crossX : crossY;
    const diff = crossX - crossY;
    const adiff = diff < 0 ? -diff : diff;
    if (minC >= 1 - 1e-12) {
      if (x !== gx && y !== gy && adiff < 1e-12
        && (isCellBlockedFast(width, height, blocked, onlyU8, onlySet, gx, y)
          || isCellBlockedFast(width, height, blocked, onlyU8, onlySet, x, gy))) return false;
      return !isCellBlockedFast(width, height, blocked, onlyU8, onlySet, gx, gy);
    }
    if (adiff < 1e-12) {
      if (isCellBlockedFast(width, height, blocked, onlyU8, onlySet, x + sx, y)
        || isCellBlockedFast(width, height, blocked, onlyU8, onlySet, x, y + sy)) return false;
      x += sx; y += sy; crossX += deltaX; crossY += deltaY;
    } else if (crossX < crossY) { x += sx; crossX += deltaX; }
    else { y += sy; crossY += deltaY; }
    if (isCellBlockedFast(width, height, blocked, onlyU8, onlySet, x, y)) return false;
  }
  return true;
}

function gridSegmentClearXY(
  grid: NavGrid, fx: number, fy: number, tx: number, ty: number, dx: number, dy: number, drop?: SolidDropApproach,
): boolean {
  const width = grid.width, height = grid.height, blocked = grid.blocked;
  const solidOnly = grid.solidOnly;
  const onlyU8 = solidOnly instanceof Uint8Array ? solidOnly : undefined;
  const onlySet = solidOnly instanceof Uint8Array ? undefined : solidOnly;
  if (drop === undefined) {
    return gridSegmentClearFast(width, height, blocked, onlyU8, onlySet, fx, fy, tx, ty, dx, dy);
  }
  let x = Math.floor(fx), y = Math.floor(fy);
  const gx = Math.floor(tx), gy = Math.floor(ty);
  if ((x !== gx || y !== gy) && gridCellBlockedFast(width, height, blocked, onlyU8, onlySet, gx, gy, drop)) return false;
  const sx = dx > 0 ? 1 : dx < 0 ? -1 : 0;
  const sy = dy > 0 ? 1 : dy < 0 ? -1 : 0;
  const deltaX = dx ? 1 / (dx < 0 ? -dx : dx) : Infinity;
  const deltaY = dy ? 1 / (dy < 0 ? -dy : dy) : Infinity;
  let crossX = dx ? ((sx > 0 ? x + 1 : x) - fx) / dx : Infinity;
  let crossY = dy ? ((sy > 0 ? y + 1 : y) - fy) / dy : Infinity;
  while (x !== gx || y !== gy) {
    // At a negative-direction endpoint exactly on a tile boundary, floor(to)
    // is still the cell we reached, not the cell beyond that endpoint.
    const minC = crossX < crossY ? crossX : crossY;
    const diff = crossX - crossY;
    const adiff = diff < 0 ? -diff : diff;
    if (minC >= 1 - 1e-12) {
      if (x !== gx && y !== gy && adiff < 1e-12
        && (gridCellBlockedFast(width, height, blocked, onlyU8, onlySet, gx, y, drop)
          || gridCellBlockedFast(width, height, blocked, onlyU8, onlySet, x, gy, drop))) return false;
      return !gridCellBlockedFast(width, height, blocked, onlyU8, onlySet, gx, gy, drop);
    }
    if (adiff < 1e-12) {
      if (gridCellBlockedFast(width, height, blocked, onlyU8, onlySet, x + sx, y, drop)
        || gridCellBlockedFast(width, height, blocked, onlyU8, onlySet, x, y + sy, drop)) return false;
      x += sx; y += sy; crossX += deltaX; crossY += deltaY;
    } else if (crossX < crossY) { x += sx; crossX += deltaX; }
    else { y += sy; crossY += deltaY; }
    if (gridCellBlockedFast(width, height, blocked, onlyU8, onlySet, x, y, drop)) return false;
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
  const cornerExtra = checkCorner ? 0.05 : 0;
  let cornerCount = 0;

  if (pLen <= 32) {
    for (let i = 0; i < pLen; i++) {
      const pile = piles[i]!;
      const px = pile.x, py = pile.y, pr = pile.radius;
      const reach = pr + radius + cornerExtra;
      if (px + reach < minX || px - reach > maxX || py + reach < minY || py - reach > maxY) continue;
      const t = squared ? Math.max(0, Math.min(1, ((px - fx) * dx + (py - fy) * dy) / squared)) : 0;
      const need = pr + radius - 1e-9;
      const ddx = fx + dx * t - px;
      const ddy = fy + dy * t - py;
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
    const pxArr = idx.px!, pyArr = idx.py!, prArr = idx.pr!;
    for (let r = r0; r <= r1; r++) {
      const rowBase = r * idx.cols;
      for (let c = c0; c <= c1; c++) {
        for (let i = head[rowBase + c]!; i !== -1; i = next[i]!) {
          const px = pxArr[i]!, py = pyArr[i]!, pr = prArr[i]!;
          const pReach = pr + radius + cornerExtra;
          if (px + pReach < minX || px - pReach > maxX || py + pReach < minY || py - pReach > maxY) continue;
          const t = squared ? Math.max(0, Math.min(1, ((px - fx) * dx + (py - fy) * dy) / squared)) : 0;
          const need = pr + radius - 1e-9;
          const ddx = fx + dx * t - px;
          const ddy = fy + dy * t - py;
          const distSq = ddx * ddx + ddy * ddy;
          if (distSq < need * need) return false;
          if (checkCorner) {
            const cn = need + 0.05;
            if (distSq <= cn * cn) cornerScratch[cornerCount++] = piles[i]!;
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
  units: readonly Entity[], entity: Entity, px: number, py: number, ctx?: SolidContext,
): Entity | undefined {
  let best: Entity | undefined;
  let bestDistSq = Infinity;
  let bestId = Infinity;
  const er = entity.radius, owner = entity.owner, eid = entity.id;
  if (ctx !== undefined && ensureUnitSpatialIndex(undefined, ctx)) {
    const allUnits = ctx.units;
    const head = ctx.unitCellHead!, next = ctx.unitCellNext!;
    const cols = ctx.unitGridCols!, rows = ctx.unitGridRows!;
    const reachBox = er + (ctx.maxUnitRadius ?? 0) + 1.0;
    const c0 = Math.max(0, Math.floor(px - reachBox) >> UNIT_CELL_SHIFT);
    const c1 = Math.min(cols - 1, Math.floor(px + reachBox) >> UNIT_CELL_SHIFT);
    const r0 = Math.max(0, Math.floor(py - reachBox) >> UNIT_CELL_SHIFT);
    const r1 = Math.min(rows - 1, Math.floor(py + reachBox) >> UNIT_CELL_SHIFT);
    const restrictVillager = ctx.villagers !== undefined && units === ctx.villagers;
    for (let r = r0; r <= r1; r++) {
      const rowBase = r * cols;
      for (let c = c0; c <= c1; c++) {
        for (let idx = head[rowBase + c]!; idx !== -1; idx = next[idx]!) {
          const u = allUnits[idx]!;
          if (u.dead || u.id === eid || u.owner !== owner || u.activity !== 'gathering') continue;
          if (restrictVillager && u.kind !== 'villager') continue;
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
      }
    }
    return best;
  }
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
  sealCorners = true, avoidUnits?: readonly Entity[], ctx?: SolidContext, straightKnownClear = false,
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
  if (straightKnownClear || solidSegmentClearXY(grid, from.x, from.y, straightX, straightY, entity.radius, piles, drop, sealCorners)) {
    // #427/#439 (v21): when walking past a stationary same-owner co-gatherer
    // on a tight Ring 0 rim, skirt tangentially around their disc instead of
    // clipping through their shoulder, requiring strict forward progress toward
    // `target` so units never orbit or deadlock crowded woodlines/corridors.
    if (avoidUnits) {
      const blocker = blockingStationaryGatherer(avoidUnits, entity, straightX, straightY, ctx);
      if (blocker) {
        const bx = blocker.position.x, by = blocker.position.y;
        const nx = from.x - bx, ny = from.y - by;
        const nl = Math.hypot(nx, ny);
        const dNext = Math.hypot(straightX - bx, straightY - by);
        if (nl > 1e-9 && dNext < nl - 1e-9) {
          const contact = entity.radius + blocker.radius + 1e-3;
          // Law-of-cosines grazing angle: glide onto the exact contact circle
          // instead of snapping 60 deg to a pure perpendicular tangent (#445).
          const radial = nl < contact
            ? Math.min(Math.SQRT1_2, (contact - nl) / length)
            : Math.max(-Math.SQRT1_2, Math.min(0, (contact * contact - nl * nl - length * length) / (2 * nl * length)));
          const tangential = Math.sqrt(Math.max(0, 1 - radial * radial));
          const ux = nx / nl, uy = ny / nl;
          const minForward = 0.15 * length * d;
          const xPos = from.x + (ux * radial - uy * tangential) * length;
          const yPos = from.y + (uy * radial + ux * tangential) * length;
          const kPos = (xPos - target.x) * (xPos - target.x) + (yPos - target.y) * (yPos - target.y);
          const xNeg = from.x + (ux * radial + uy * tangential) * length;
          const yNeg = from.y + (uy * radial - ux * tangential) * length;
          const kNeg = (xNeg - target.x) * (xNeg - target.x) + (yNeg - target.y) * (yNeg - target.y);
          const posFirst = kPos < kNeg;
          const x0 = posFirst ? xPos : xNeg, y0 = posFirst ? yPos : yNeg;
          const x1 = posFirst ? xNeg : xPos, y1 = posFirst ? yNeg : yPos;
          if ((x0 - from.x) * dx + (y0 - from.y) * dy > minForward
            && !blockingStationaryGatherer(avoidUnits, entity, x0, y0, ctx)
            && accept(x0, y0)) {
            return 'moved';
          }
          if ((x1 - from.x) * dx + (y1 - from.y) * dy > minForward
            && !blockingStationaryGatherer(avoidUnits, entity, x1, y1, ctx)
            && accept(x1, y1)) {
            return 'moved';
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
    const ux = nx / nl, uy = ny / nl;
    const xPos = from.x + (ux * -inward - uy * tangential) * step;
    const yPos = from.y + (uy * -inward + ux * tangential) * step;
    const kPos = (xPos - target.x) * (xPos - target.x) + (yPos - target.y) * (yPos - target.y);
    const xNeg = from.x + (ux * -inward + uy * tangential) * step;
    const yNeg = from.y + (uy * -inward - ux * tangential) * step;
    const kNeg = (xNeg - target.x) * (xNeg - target.x) + (yNeg - target.y) * (yNeg - target.y);
    const posFirst = kPos < kNeg;
    const x0 = posFirst ? xPos : xNeg, y0 = posFirst ? yPos : yNeg;
    const x1 = posFirst ? xNeg : xPos, y1 = posFirst ? yNeg : yPos;
    if (avoidUnits) {
      if ((x0 - from.x) * dx + (y0 - from.y) * dy > 0
        && !blockingStationaryGatherer(avoidUnits, entity, x0, y0, ctx)
        && accept(x0, y0)) {
        return 'moved';
      }
      if ((x1 - from.x) * dx + (y1 - from.y) * dy > 0
        && !blockingStationaryGatherer(avoidUnits, entity, x1, y1, ctx)
        && accept(x1, y1)) {
        return 'moved';
      }
    }
    if (accept(x0, y0)) return 'moved';
    if (accept(x1, y1)) return 'moved';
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
    if ('path' in entity) delete entity.path;
    if ('pathGoal' in entity) delete entity.pathGoal;
    entity.pathGoal = { ...destination };
    const result = stepToward(grid, entity, destination, step, piles, drop, v2, avoidUnits, ctx, true);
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
      const result = stepToward(grid, entity, destination, step, piles, drop, v2, avoidUnits, ctx);
      if (result !== 'held') {
        if ('path' in entity) delete entity.path;
        if ('pathGoal' in entity) delete entity.pathGoal;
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
    const result = stepToward(grid, entity, destination, step, piles, drop, v2, avoidUnits, ctx);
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
    result = stepToward(grid, entity, destination, step, piles, drop, v2, avoidUnits, ctx);
  } else {
    result = stepToward(grid, entity, entity.path[0], step, piles, drop, v2, avoidUnits, ctx);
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
