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
  distance, findPath, findPathWithinRange, halfExtent, isSolidCellBlocked as isBlocked, solidPileById, solidPilesFor,
  someSolidPileInBox, terrainLayer, tileOf, violatesSolidPile, type NavGrid, type SolidPile,
} from './nav';
import { getSpatialEntities, isEntityVisible, isTileVisible } from './visibility';
import type { Entity, GameState, PlayerId, Point } from './types';

export type SolidNodeKind = 'gold' | 'stone' | 'berries' | 'tree';

/** The node kinds whose piles are solid ground to a villager (#413, #381). */
export const isSolidNodeKind = (
  node: NodeKind | undefined, version: GameState['solidResourceVersion'] = 2,
): node is SolidNodeKind =>
  !!version && (node === 'gold' || node === 'stone' || node === 'berries' || (version >= 2 && node === 'tree'));

/** The solid mining/foraging/wood node this entity is, if it is one. */
export function solidNodeOf(
  entity: Entity | undefined, version: GameState['solidResourceVersion'] = 2,
): SolidNodeKind | undefined {
  if (!entity || entity.kind !== 'resource') return undefined;
  const node = entity.node ?? NODE_OF_RESOURCE[entity.resourceKind ?? 'wood'];
  return isSolidNodeKind(node, version) ? node : undefined;
}

/** Solid piles and live unit references for this tick: one pass over the
 * entity list, shared by every gatherer, never a per-unit board scan. The
 * unit references are read live — poses and eligibility are current, so no
 * stale snapshot can admit an overlap. */
export interface SolidContext {
  piles: SolidPile[];
  units: Entity[];
  version?: 1 | 2;
}

const EMPTY_CONTEXT: SolidContext = { piles: [], units: [] };
const contextCache = new WeakMap<GameState, { tick: number; context: SolidContext }>();

export function solidContext(state: GameState, candidates?: readonly Entity[]): SolidContext {
  if (!state.solidResourceVersion) return EMPTY_CONTEXT;
  const piles = solidPilesFor(state);
  let cached = contextCache.get(state);
  if (!cached || cached.tick !== state.tick || cached.context.piles !== piles
    || cached.context.version !== state.solidResourceVersion) {
    let units: Entity[];
    if (cached && cached.tick === state.tick && !candidates) {
      units = cached.context.units;
    } else {
      units = [];
      const src = candidates ?? state.entities;
      for (let i = 0, len = src.length; i < len; i++) {
        const entity = src[i];
        if (!entity.dead && entity.kind !== 'resource' && isUnit(entity.kind)) units.push(entity);
      }
    }
    cached = { tick: state.tick, context: { piles, units, version: state.solidResourceVersion } };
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
  for (const other of ctx.units) {
    if (other.id === entity.id || other.dead || other.activity !== 'gathering') continue;
    if (!isEntityVisible(state, owner, other)) continue;
    const dx = other.position.x - entity.position.x;
    const dy = other.position.y - entity.position.y;
    const need = entity.radius + other.radius - 1e-7;
    if (dx * dx + dy * dy < need * need) return false;
  }
  return true;
}

/** Candidate rings around the node: at contact, and at the far edge of the
 * working reach, so a crowded perimeter has a second row before anybody has
 * to walk away. Both stay inside the reach a gatherer could always work from. */
const SLOT_DIRECTIONS = 64;

export interface SolidSlot {
  /** The chosen standable position, or nothing when every one is taken. */
  point?: Point;
  /** Whether the node has any standable perimeter position at all, ignoring
   * who stands there: a busy perimeter is waited on, a sealed one is a
   * blocked approach. */
  standing: boolean;
}

/** A bounded local visibility graph, not a board search per candidate.
 * Circumscribed rings provide legal chords around nearby discs; every edge
 * is swept against the real grid and all supplied piles. Long or crowded
 * routes retain the existing grid fallback. This estimates slot costs only,
 * never authorizes movement or declares a global route unreachable. */
function localApproachCosts(
  grid: NavGrid, from: Point, goals: Point[], radius: number, piles: SolidPile[], sealCorners = true,
) {
  const points = [from, ...goals];
  const minX = Math.min(...points.map(p => p.x)) - radius - 1;
  const maxX = Math.max(...points.map(p => p.x)) + radius + 1;
  const minY = Math.min(...points.map(p => p.y)) - radius - 1;
  const maxY = Math.max(...points.map(p => p.y)) + radius + 1;
  if (maxX - minX > 16 || maxY - minY > 16) return undefined;
  const nearby: SolidPile[] = [];
  someSolidPileInBox(piles, minX, minY, maxX, maxY, 0, pile => {
    if (pile.x + pile.radius >= minX && pile.x - pile.radius <= maxX
      && pile.y + pile.radius >= minY && pile.y - pile.radius <= maxY) nearby.push(pile);
    return false;
  });
  if (nearby.length > 80) return undefined;
  const sides = 16;
  for (const pile of nearby) {
    const ring = (pile.radius + radius) / Math.cos(Math.PI / sides) + 1e-3;
    for (let k = 0; k < sides; k++) {
      const angle = k * Math.PI * 2 / sides;
      const point = { x: pile.x + Math.cos(angle) * ring, y: pile.y + Math.sin(angle) * ring };
      if (!isBlocked(grid, Math.floor(point.x), Math.floor(point.y))
        && !violatesSolidPile(piles, point.x, point.y, radius)) {
        points.push(point);
        if (points.length > 400) return undefined;
      }
    }
  }
  const costs = points.map(() => Infinity);
  const visited = new Set<number>();
  costs[0] = 0;
  for (let count = 0; count < points.length; count++) {
    let next = -1;
    for (let i = 0; i < points.length; i++) {
      if (!visited.has(i) && (next < 0 || costs[i]! < costs[next]!)) next = i;
    }
    if (next < 0 || !Number.isFinite(costs[next])) break;
    visited.add(next);
    for (let i = 1; i < points.length; i++) {
      if (visited.has(i)) continue;
      const cost = costs[next]! + distance(points[next]!, points[i]!);
      if (cost >= costs[i]! - 1e-9
        || !solidSegmentClear(grid, points[next]!, points[i]!, radius, piles, undefined, sealCorners)) continue;
      costs[i] = cost;
    }
  }
  return costs.slice(1, goals.length + 1);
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
  const rings = [reach + 1e-3, reach + 0.3];
  const scope = reach + 2.5;
  const nearPileEntries: { index: number; pile: SolidPile }[] = [];
  const nearUnits: Entity[] = [];
  const nx = node.position.x, ny = node.position.y;
  someSolidPileInBox(ctx.piles, nx - scope, ny - scope, nx + scope, ny + scope, 0, (pile, index) => {
    if (pile.id === node.id) return false; // the rings are built at its stand-off
    if (!isTileVisible(state, entity.owner as PlayerId, pile.x, pile.y)) return false;
    if (distance(pile, node.position) <= scope + pile.radius) nearPileEntries.push({ index, pile });
    return false;
  });
  nearPileEntries.sort((a, b) => a.index - b.index);
  const nearPiles = nearPileEntries.map(entry => entry.pile);
  for (const unit of ctx.units) {
    if (unit.dead || unit.id === entity.id) continue;
    if (!isEntityVisible(state, entity.owner as PlayerId, unit)) continue;   // public knowledge only
    if (distance(unit.position, node.position) <= scope + unit.radius) nearUnits.push(unit);
  }
  // Slots a fellow solid gatherer is already walking to are reserved: its
  // pathGoal is authoritative state, so the first workers spread out at the
  // first pick instead of converging on one point and shuffling late.
  const reserved: { x: number; y: number; radius: number }[] = [];
  for (const unit of ctx.units) {
    if (unit.dead || unit.id === entity.id) continue;
    // Even a visible opponent's orders and path goals are private.
    if (unit.owner !== entity.owner) continue;
    const unitOrder = unit.order;
    if (unitOrder.kind !== 'gather' || !unit.pathGoal) continue;
    if (unit.solidReturnTarget !== undefined
      || (unit.activity !== 'moving' && unit.activity !== 'carrying')) continue;
    const target = solidPileById(ctx.piles, unitOrder.targetId);
    if (!target) continue;
    const range = target.radius + unit.radius, d = distance(target, unit.pathGoal);
    if (d < range - 1e-9 || d > range + 0.3 + 1e-9
      || violatesSolidPile(ctx.piles, unit.pathGoal.x, unit.pathGoal.y, unit.radius)
      || isBlocked(grid, Math.floor(unit.pathGoal.x), Math.floor(unit.pathGoal.y))) continue;
    reserved.push({ x: unit.pathGoal.x, y: unit.pathGoal.y, radius: unit.radius });
  }
  const planningPiles = [{ id: node.id, ...node.position, radius: node.radius }, ...nearPiles];
  const checkExit = (state.solidResourceVersion ?? 0) >= 2;
  const hasFreeExit = (pt: Point): boolean => {
    if (!checkExit) return true;
    const cx = Math.floor(pt.x), cy = Math.floor(pt.y);
    if (cx >= 0 && cy >= 0 && cx < grid.width && cy < grid.height && grid.blocked[cy * grid.width + cx] === 0) {
      return true;
    }
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const nx = cx + dx, ny = cy + dy;
        if (nx < 0 || ny < 0 || nx >= grid.width || ny >= grid.height) continue;
        if (grid.blocked[ny * grid.width + nx] !== 0) continue;
        if (solidSegmentClear(grid, pt, { x: nx + 0.5, y: ny + 0.5 }, entity.radius, planningPiles)) return true;
      }
    }
    return false;
  };
  const goal = entity.pathGoal;
  if (goal && distance(goal, node.position) >= reach - 1e-9
    && distance(goal, node.position) <= reach + 0.3 + 1e-9
    && !isBlocked(grid, Math.floor(goal.x), Math.floor(goal.y))
    && !nearPiles.some(pile => distance(goal, pile) < pile.radius + entity.radius)
    && hasFreeExit(goal)
    && !nearUnits.some(unit => unit.activity === 'gathering'
      && distance(goal, unit.position) < unit.radius + entity.radius + 1e-3)
    && !reserved.some(hold => distance(goal, hold) < hold.radius + entity.radius + 1e-3)) {
    return { point: { ...goal }, standing: true };
  }
  const candidates: Point[] = [];
  let standing = false;
  for (let ring = 0; ring < rings.length; ring++) {
    const radius = rings[ring]!;
    for (let k = 0; k < SLOT_DIRECTIONS; k++) {
      const angle = k * (Math.PI * 2 / SLOT_DIRECTIONS);
      const x = node.position.x + Math.cos(angle) * radius;
      const y = node.position.y + Math.sin(angle) * radius;
      if (isBlocked(grid, Math.floor(x), Math.floor(y))) continue;
      let ok = true;
      for (const pile of nearPiles) {
        const dx = x - pile.x, dy = y - pile.y;
        const need = pile.radius + entity.radius + 1e-3;
        if (dx * dx + dy * dy < need * need) { ok = false; break; }
      }
      if (!ok || !hasFreeExit({ x, y })) continue;
      standing = true;
      for (const unit of nearUnits) {
        const dx = x - unit.position.x, dy = y - unit.position.y;
        const need = unit.radius + entity.radius + 1e-3;
        if (dx * dx + dy * dy < need * need) { ok = false; break; }
      }
      if (ok) for (const hold of reserved) {
        const dx = x - hold.x, dy = y - hold.y;
        const need = hold.radius + entity.radius + 1e-3;
        if (dx * dx + dy * dy < need * need) { ok = false; break; }
      }
      if (!ok) continue;
      candidates.push({ x, y });
    }
  }
  if (!candidates.length) return { standing };
  // Allocate the free perimeter to the returning cohort, not to whichever
  // worker happens to reach it first. A loaded worker already walking home
  // still needs a slot on this same target. Its serialized route identifies
  // that detour; giving the longest outstanding journey first choice keeps
  // early returners from monopolising the short approaches on every trip.
  const contenders = ctx.units.filter(unit =>
    !unit.dead && unit.id !== entity.id && unit.kind === entity.kind && unit.owner === entity.owner
      && unit.radius === entity.radius && unit.order.kind === 'gather'
      && unit.order.targetId === node.id && unit.solidReturnTarget === undefined
      && unit.activity === 'carrying' && unit.carrying && unit.pathGoal
      && distance(unit.pathGoal, node.position) > reach + 0.3);
  const queue = contenders.map(unit => ({ unit, origin: approachOrigin(grid, unit.pathGoal!, node.position),
    remaining: distance(unit.position, unit.pathGoal!) }))
    .sort((a, b) => b.remaining - a.remaining || a.unit.id - b.unit.id);
  queue.push({ unit: entity, origin: entity.position, remaining: 0 });
  const allocated: Point[] = [];
  // Several returners often share a drop site. Reuse only pure, call-local
  // estimates: no hidden reservation state or per-slot global A*.
  const costByOrigin = new Map<string, number[] | undefined>();
  for (const entry of queue) {
    let best: Point | undefined, bestKey = Infinity;
    const key = `${entry.origin.x},${entry.origin.y}`;
    if (!costByOrigin.has(key)) costByOrigin.set(key,
      localApproachCosts(grid, entry.origin, candidates, entity.radius, planningPiles, checkExit));
    const costs = costByOrigin.get(key);
    const available = candidates.map((point, i) => ({ point, i }))
      .filter(({ point }) => !allocated.some(hold => distance(hold, point) < entity.radius * 2 + 1e-3));
    // No local connection is not a global navigation failure (e.g. a worker
    // recovering from a water tile). Leave the existing grid walker a goal.
    const useLocal = costs && available.some(({ i }) => Number.isFinite(costs[i]));
    for (const { i, point } of available) {
      const key = useLocal ? costs[i]! : distance(point, entry.origin);
      if (key < bestKey - 1e-9) { best = point; bestKey = key; }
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

const dropApproachCache = new WeakMap<GameState, { tick: number; entries: Map<string, SolidDropApproach | undefined> }>();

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
  const key = `${drop.id}:${entity.owner}:${restriction}`;
  let cached = dropApproachCache.get(state);
  if (!cached || cached.tick !== state.tick) {
    cached = { tick: state.tick, entries: new Map() };
    dropApproachCache.set(state, cached);
  }
  if (cached.entries.has(key)) return cached.entries.get(key);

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
  cached.entries.set(key, result);
  return result;
}

function segmentHitsBox(from: Point, to: Point, box: SolidDropApproach): boolean {
  const dx = to.x - from.x, dy = to.y - from.y;
  let t0 = 0, t1 = 1;
  if (Math.abs(dx) < 1e-12) {
    if (from.x < box.minX || from.x > box.maxX) return false;
  } else {
    let a = (box.minX - from.x) / dx, b = (box.maxX - from.x) / dx;
    if (a > b) { const tmp = a; a = b; b = tmp; }
    t0 = Math.max(t0, a); t1 = Math.min(t1, b);
    if (t0 > t1) return false;
  }
  if (Math.abs(dy) < 1e-12) {
    if (from.y < box.minY || from.y > box.maxY) return false;
  } else {
    let a = (box.minY - from.y) / dy, b = (box.maxY - from.y) / dy;
    if (a > b) { const tmp = a; a = b; b = tmp; }
    t0 = Math.max(t0, a); t1 = Math.min(t1, b);
    if (t0 > t1) return false;
  }
  return t0 <= t1;
}

function gridSegmentClear(
  grid: NavGrid, from: Point, to: Point, dx: number, dy: number, drop?: SolidDropApproach,
): boolean {
  const cellBlocked = (cx: number, cy: number): boolean =>
    isBlocked(grid, cx, cy) && !(drop !== undefined && cx >= 0 && cy >= 0 && cx < grid.width && cy < grid.height
      && drop.cells.has(cy * grid.width + cx));
  let x = Math.floor(from.x), y = Math.floor(from.y);
  const gx = Math.floor(to.x), gy = Math.floor(to.y), sx = Math.sign(dx), sy = Math.sign(dy);
  const deltaX = dx ? 1 / Math.abs(dx) : Infinity, deltaY = dy ? 1 / Math.abs(dy) : Infinity;
  let crossX = dx ? ((sx > 0 ? x + 1 : x) - from.x) / dx : Infinity;
  let crossY = dy ? ((sy > 0 ? y + 1 : y) - from.y) / dy : Infinity;
  while (x !== gx || y !== gy) {
    // At a negative-direction endpoint exactly on a tile boundary, floor(to)
    // is still the cell we reached, not the cell beyond that endpoint.
    if (Math.min(crossX, crossY) >= 1 - 1e-12) {
      if (x !== gx && y !== gy && Math.abs(crossX - crossY) < 1e-12
        && (cellBlocked(gx, y) || cellBlocked(x, gy))) return false;
      return !cellBlocked(gx, gy);
    }
    if (Math.abs(crossX - crossY) < 1e-12) {
      if (cellBlocked(x + sx, y) || cellBlocked(x, y + sy)) return false;
      x += sx; y += sy; crossX += deltaX; crossY += deltaY;
    } else if (crossX < crossY) { x += sx; crossX += deltaX; }
    else { y += sy; crossY += deltaY; }
    if (cellBlocked(x, y)) return false;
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
  if (drop && segmentHitsBox(from, to, drop)) return false;
  const dx = to.x - from.x, dy = to.y - from.y, squared = dx * dx + dy * dy;
  if (!gridSegmentClear(grid, from, to, dx, dy, drop)) return false;
  const minX = Math.min(from.x, to.x), maxX = Math.max(from.x, to.x);
  const minY = Math.min(from.y, to.y), maxY = Math.max(from.y, to.y);
  const corners: SolidPile[] = [];
  const hitDisc = someSolidPileInBox(piles, minX, minY, maxX, maxY, radius + (sealCorners ? 0.05 : 0), pile => {
    const t = squared ? Math.max(0, Math.min(1, ((pile.x - from.x) * dx + (pile.y - from.y) * dy) / squared)) : 0;
    const need = pile.radius + radius - 1e-9;
    const distSq = (from.x + dx * t - pile.x) ** 2 + (from.y + dy * t - pile.y) ** 2;
    if (distSq < need * need) return true;
    if (sealCorners && radius > 0 && squared > 0 && distSq <= (need + 0.05) ** 2) corners.push(pile);
    return false;
  });
  if (hitDisc) return false;
  if (!sealCorners) return true;
  // Two diagonally touching piles/trees seal their shared corner on the grid;
  // do not slip through the sub-0.02 gap between their inscribed discs.
  for (let i = 0; i < corners.length; i++) {
    const a = corners[i]!;
    for (let j = i + 1; j < corners.length; j++) {
      const b = corners[j]!;
      const abx = b.x - a.x, aby = b.y - a.y;
      if (Math.abs(abx) <= 1e-6 || Math.abs(aby) <= 1e-6) continue;
      const span = a.radius + b.radius + 1e-6;
      if (Math.abs(abx) > span || Math.abs(aby) > span) continue;
      if (Math.hypot(abx, aby) >= a.radius + b.radius + radius * 2 + 0.05) continue;
      const c1 = dx * (a.y - from.y) - dy * (a.x - from.x);
      const c2 = dx * (b.y - from.y) - dy * (b.x - from.x);
      if (c1 * c2 >= -1e-12) continue;
      const c3 = abx * (from.y - a.y) - aby * (from.x - a.x);
      const c4 = abx * (to.y - a.y) - aby * (to.x - a.x);
      if (c3 * c4 < -1e-12 || (Math.abs(c4) <= 1e-12 && Math.abs(c3) > 1e-12)) return false;
    }
  }
  return true;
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
  sealCorners = true,
): StepResult {
  const from = entity.position;
  const dx = target.x - from.x, dy = target.y - from.y;
  const d = Math.hypot(dx, dy);
  const length = Math.min(step, d);
  if (length <= 1e-12) return 'arrived';
  const accept = (x: number, y: number): boolean => {
    // All fallbacks obey the same swept segment/corner check, not merely
    // endpoint clearance. A diagonal cannot slip through two blocked cells.
    if (!solidSegmentClear(grid, from, { x, y }, entity.radius, piles, drop, sealCorners)) return false;
    entity.position.x = x;
    entity.position.y = y;
    return true;
  };
  if (accept(from.x + dx / d * length, from.y + dy / d * length)) return d <= step ? 'arrived' : 'moved';
  // Skirt the disc the straight step would enter: step along its rim,
  // toward whichever side heads at the target. One stride around the edge
  // covers what an axis staircase pays sqrt(2) for.
  let blocking: SolidPile | undefined;
  let blockingScore = Infinity;
  let blockingIndex = Infinity;
  const straightX = from.x + dx / d * length, straightY = from.y + dy / d * length;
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
    const result = stepToward(grid, entity, destination, step, piles, drop, v2);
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
      const result = stepToward(grid, entity, destination, step, piles, drop, v2);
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
    const result = stepToward(grid, entity, destination, step, piles, drop, v2);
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
    result = stepToward(grid, entity, destination, step, piles, drop, v2);
  } else {
    result = stepToward(grid, entity, entity.path[0], step, piles, drop, v2);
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
