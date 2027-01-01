/**
 * Deterministic grid navigation for the AoE slice.
 *
 * A tile-grid obstruction map plus 8-connected A* with strict tie-breaking,
 * following the algorithmic approach of OpenRA/0 A.D. grid pathfinders
 * (referenced, not copied). Evaluated alternative: recast-navigation-js; its
 * navmesh/crowd model is built for free-space 3D movement and does not
 * reproduce AoE tile/clearance behavior deterministically, so the smallest
 * grid search is implemented instead (see docs/library-strategy.md).
 */
import { groundAllows, isBuilding, LAND_RESTRICTION, NODE_OF_RESOURCE, TICK_SECONDS, type GameRules } from './data';
import { rulesForPlayer } from './civilizations';
import { sameSide } from './army-teams';
import { unitRulesForEntity } from './rules';
import type { Entity, GameState, PlayerId, Point } from './types';

/** Diagnostic only: accepted displacement, not a collision candidate. Never retained in state. */
export interface SeparationDisplacement {
  entityId: number;
  from: Readonly<Point>;
  to: Readonly<Point>;
}
export type SeparationObserver = (state: Readonly<GameState>, event: SeparationDisplacement) => void;
let separationObserver: SeparationObserver | undefined;
/** Shared diagnostic boundary: never put observer failures in authoritative state. */
interface ObserverErrors { first?: { error: unknown } }
let observerErrors: ObserverErrors | undefined;
export class MotionObserverError extends Error {
  constructor(cause: unknown) {
    super('Motion observer failed; the simulation operation has completed (do not retry it)', { cause });
    this.name = 'MotionObserverError';
  }
}
export const hasSeparationObserver = (): boolean => separationObserver !== undefined;
export const motionObserverBoundaryActive = (): boolean => observerErrors !== undefined;

/** Nested operations share the first error; only the outer completed operation reports it. */
export function withMotionObserverErrors<T>(run: () => T): T {
  if (observerErrors) return run();
  const errors: ObserverErrors = {};
  observerErrors = errors;
  let result: T;
  try { result = run(); }
  catch (error) {
    if (errors.first) throw new AggregateError([error, new MotionObserverError(errors.first.error)],
      'Simulation and motion observer both failed');
    throw error;
  } finally { observerErrors = undefined; }
  if (errors.first) throw new MotionObserverError(errors.first.error);
  return result;
}

/** Call only after the observed change commits. Keep running after any callback exception. */
export function notifyMotionObserver<Event>(
  observer: (state: Readonly<GameState>, event: Event) => void,
  state: Readonly<GameState>, event: Event,
): void {
  try { observer(state, event); }
  catch (error) {
    if (!observerErrors) throw new MotionObserverError(error);
    observerErrors.first ??= { error };
  }
}
/** Observers must be passive and synchronous. Returns the previous observer for scoped restoration. */
export function setSeparationObserver(observer: SeparationObserver | undefined): SeparationObserver | undefined {
  const previous = separationObserver;
  separationObserver = observer;
  return previous;
}

/** A building's half-extents in tiles: square unless it says otherwise. */
/** Euclidean distance between two points, in tiles. */
export const distance = (a: Point, b: Point): number => Math.hypot(a.x - b.x, a.y - b.y);

/** A living gold, stone or berries pile (#413): its disc is solid ground to a
 * v19 villager, which stands off from it while approaching, working and
 * banking. Position and radius only, never mutable state. */
export interface SolidPile {
  id: number;
  x: number;
  y: number;
  radius: number;
}

const NO_SOLID_PILES: SolidPile[] = [];
const solidPileCache = new WeakMap<GameState, {
  tick: number;
  entitiesRef: Entity[];
  entitiesLen: number;
  candidates: Entity[];
  piles: SolidPile[];
}>();

/** Every live solid pile, collected once per tick: caches the ~30 gold/stone/
 * berries candidate references across ticks (re-scanning state.entities only
 * when its reference or length changes) and filters their live dead/amount
 * state once per tick. Games without the v19 marker answer an empty list (#413). */
export function solidPilesFor(state: GameState): SolidPile[] {
  if (!state.solidResourceVersion) return NO_SOLID_PILES;
  const entities = state.entities;
  let cached = solidPileCache.get(state);
  if (cached && cached.tick === state.tick && cached.entitiesRef === entities && cached.entitiesLen === entities.length) {
    return cached.piles;
  }
  let candidates: Entity[];
  if (cached && cached.entitiesRef === entities && cached.entitiesLen === entities.length) {
    candidates = cached.candidates;
  } else if (cached && cached.entitiesRef === entities && cached.entitiesLen < entities.length) {
    candidates = cached.candidates;
    for (let i = cached.entitiesLen, len = entities.length; i < len; i++) {
      const entity = entities[i];
      if (entity.kind !== 'resource') continue;
      const node = entity.node ?? NODE_OF_RESOURCE[entity.resourceKind ?? 'wood'];
      if (node === 'gold' || node === 'stone' || node === 'berries') candidates.push(entity);
    }
  } else {
    candidates = [];
    for (let i = 0, len = entities.length; i < len; i++) {
      const entity = entities[i];
      if (entity.kind !== 'resource') continue;
      const node = entity.node ?? NODE_OF_RESOURCE[entity.resourceKind ?? 'wood'];
      if (node === 'gold' || node === 'stone' || node === 'berries') candidates.push(entity);
    }
  }
  const piles: SolidPile[] = [];
  for (let i = 0, len = candidates.length; i < len; i++) {
    const entity = candidates[i];
    if (entity.dead || (entity.amount ?? 0) <= 0) continue;
    piles.push({ id: entity.id, x: entity.position.x, y: entity.position.y, radius: entity.radius });
  }
  cached = { tick: state.tick, entitiesRef: entities, entitiesLen: entities.length, candidates, piles };
  solidPileCache.set(state, cached);
  return piles;
}

/** Exact disc contact is legal; tolerate only numerical roundoff. */
export const violatesSolidPile = (piles: SolidPile[], x: number, y: number, radius: number): boolean => {
  for (const pile of piles) {
    const dx = x - pile.x, dy = y - pile.y;
    const need = pile.radius + radius - 1e-9;
    if (dx * dx + dy * dy < need * need) return true;
  }
  return false;
};

export const halfExtent = (entity: Entity): { x: number; y: number } =>
  entity.footprint ?? { x: entity.radius, y: entity.radius };

export interface NavGrid {
  /** Cells blocked solely by solid-resource rasterization, not terrain or
   * another obstruction. Continuous resource motion checks their full discs. */
  solidOnly?: Set<number>;
  width: number;
  height: number;
  /** 1 where something stands, 0 where a unit may walk. */
  blocked: Uint8Array;
  /** Owner route through gates that can open on approach, never collision. */
  routing?: NavGrid;
}

const index = (grid: NavGrid, x: number, y: number) => y * grid.width + x;
export const tileOf = (p: Point) => ({ x: Math.floor(p.x), y: Math.floor(p.y) });

/**
 * Static obstructions: the ground itself, then complete buildings,
 * foundations, and resource nodes.
 *
 * Gates use their authoritative state, shared by every player. `forOwner`
 * selects the player's terrain rules. `restriction` is the
 * DAT row the walker obeys -- which terrains it may stand on -- so a pond is
 * a wall to a villager on row 7 and, one day, a road to a ship on row 3.
 */
export function buildNavGrid(
  state: GameState, ignoreEntityId?: number, forOwner?: PlayerId,
  restriction: number = LAND_RESTRICTION,
): NavGrid {
  return entityGrid(state, ignoreEntityId, forOwner, terrainLayer(state, restriction, forOwner ?? 0));
}

/**
 * The ground a restriction row may not stand on, 1 per refused tile. The
 * terrain is fixed for the match, so each row's layer is computed once per
 * board and kept against the board's own array; building it per tick for
 * every row in play doubled the tick.
 */
const terrainLayers = new WeakMap<number[], WeakMap<GameRules['terrainRestrictions'], Map<number, Uint8Array>>>();
export function terrainLayer(state: GameState, restriction: number, owner: Entity['owner'] = 0): Uint8Array {
  const terrain = state.terrain;
  const rules = rulesForPlayer(state, owner);
  let tables = terrainLayers.get(terrain);
  if (!tables) {
    tables = new WeakMap();
    terrainLayers.set(terrain, tables);
  }
  let rows = tables.get(rules.terrainRestrictions);
  if (!rows) {
    rows = new Map();
    tables.set(rules.terrainRestrictions, rows);
  }
  let layer = rows.get(restriction);
  if (layer) return layer;
  // Rows that agree over this board's terrains share one layer object -- the
  // scout's row 28 and the villager's row 7 differ only on shores no board
  // paints -- so a caller keying on the layer sees one map, not three.
  const allowed = rules.terrainRestrictions[restriction];
  for (const [other, built] of rows) {
    const otherAllowed = rules.terrainRestrictions[other];
    const same = allowed === otherAllowed
      || (allowed !== undefined && otherAllowed !== undefined
        && allowed.length === otherAllowed.length && allowed.every(id => otherAllowed.includes(id)));
    if (same) {
      rows.set(restriction, built);
      return built;
    }
  }
  layer = new Uint8Array(state.width * state.height);
  // A board dealt before the grid existed has no terrain and is all land.
  if (terrain.length === layer.length) {
    // Terrain ids repeat across thousands of tiles, so the row is asked once
    // per id rather than once per tile.
    const refused = new Map<number, boolean>();
    for (let tile = 0; tile < terrain.length; tile++) {
      const id = terrain[tile];
      let blocked = refused.get(id);
      if (blocked === undefined) {
        blocked = !groundAllows(rules, restriction, id);
        refused.set(id, blocked);
      }
      if (blocked) layer[tile] = 1;
    }
  }
  rows.set(restriction, layer);
  return layer;
}

/**
 * The obstructions entities make, for one walker, scanned onto `base` -- a
 * terrain layer, or nothing for a board that is all land. Starting from a
 * copy of the layer is a memcpy; laying it over afterwards was a pass over
 * the board that cost a twentieth of the tick.
 */
export function entityGrid(
  state: GameState, ignoreEntityId?: number, forOwner?: PlayerId, base?: Uint8Array,
  planGateApproach = false,
): NavGrid {
  const width = state.width;
  const height = state.height;
  const blocked = base ? new Uint8Array(base) : new Uint8Array(width * height);
  const solidOnly = state.solidResourceVersion ? new Set<number>() : undefined;
  const grid: NavGrid = solidOnly ? { width, height, blocked, solidOnly } : { width, height, blocked };
  const entities = state.entities;
  for (let i = 0, len = entities.length; i < len; i++) {
    const entity = entities[i];
    if (entity.dead || entity.id === ignoreEntityId) continue;
    if (entity.kind === 'resource') {
      const node = entity.node ?? NODE_OF_RESOURCE[entity.resourceKind ?? 'wood'];
      const solid = (entity.amount ?? 0) > 0
        && (node === 'gold' || node === 'stone' || node === 'berries');
      const fp = entity.footprint;
      const hx = fp ? fp.x : entity.radius;
      const hy = fp ? fp.y : entity.radius;
      const minX = Math.max(0, Math.floor(entity.position.x - hx + 1e-6));
      const maxX = Math.min(width - 1, Math.ceil(entity.position.x + hx - 1e-6) - 1);
      const minY = Math.max(0, Math.floor(entity.position.y - hy + 1e-6));
      const maxY = Math.min(height - 1, Math.ceil(entity.position.y + hy - 1e-6) - 1);
      if (minX === maxX && minY === maxY) {
        const at = minY * width + minX;
        if (solidOnly) {
          if (!solid) { if (solidOnly.size) solidOnly.delete(at); }
          else if (!blocked[at] || solidOnly.has(at)) solidOnly.add(at);
        }
        blocked[at] = 1;
      } else {
        for (let y = minY; y <= maxY; y++) {
          const row = y * width;
          for (let x = minX; x <= maxX; x++) {
            const at = row + x;
            if (solidOnly) {
              if (!solid) { if (solidOnly.size) solidOnly.delete(at); }
              else if (!blocked[at] || solidOnly.has(at)) solidOnly.add(at);
            }
            blocked[at] = 1;
          }
        }
      }
      continue;
    }
    if (!isBuilding(entity.kind)) continue;
    const building = entity.convertedBuildingRules ?? rulesForPlayer(state, entity.owner).buildings[entity.kind as keyof typeof state.rules.buildings];
    // A farm is a building nothing walks round, for either side and whether or
    // not it is finished — the DAT gives it no collision height and no
    // obstruction class (issue #40).
    if (building?.passable) continue;
    const open = entity.buildProgress === undefined && building?.passableForOwner
      && (entity.gateState === 'open' || (planGateApproach && forOwner !== undefined
        && sameSide(state, entity.owner, forOwner) && entity.gateState !== 'blocked'));
    if (open && building.gateOpening === undefined) {
      continue;
    }
    const fp = entity.footprint;
    const hx = fp ? fp.x : entity.radius;
    const hy = fp ? fp.y : entity.radius;
    const minX = Math.max(0, Math.floor(entity.position.x - hx + 1e-6));
    const maxX = Math.min(width - 1, Math.ceil(entity.position.x + hx - 1e-6) - 1);
    const minY = Math.max(0, Math.floor(entity.position.y - hy + 1e-6));
    const maxY = Math.min(height - 1, Math.ceil(entity.position.y + hy - 1e-6) - 1);
    for (let y = minY; y <= maxY; y++) {
      const row = y * width;
      for (let x = minX; x <= maxX; x++) {
        if (open) {
          const along = hx > hy ? x + 0.5 - entity.position.x : y + 0.5 - entity.position.y;
          if (Math.abs(along) < building.gateOpening!) continue;
        }
        const at = row + x;
        if (solidOnly && solidOnly.size) solidOnly.delete(at);
        blocked[at] = 1;
      }
    }
  }
  return grid;
}

export const isBlocked = (grid: NavGrid, x: number, y: number): boolean =>
  x < 0 || y < 0 || x >= grid.width || y >= grid.height || grid.blocked[index(grid, x, y)] === 1;

/** For full-disc resource movement only; ordinary grid routing is unchanged. */
export const isSolidCellBlocked = (grid: NavGrid, x: number, y: number): boolean =>
  x < 0 || y < 0 || x >= grid.width || y >= grid.height
  || (grid.blocked[index(grid, x, y)] === 1 && !grid.solidOnly?.has(index(grid, x, y)));

/** Nearest free tile to a target, by ring search with deterministic ordering. */
export function nearestFreeTile(grid: NavGrid, target: Point): { x: number; y: number } | undefined {
  const start = tileOf(target);
  if (!isBlocked(grid, start.x, start.y)) return start;
  for (let radius = 1; radius <= Math.max(grid.width, grid.height); radius++) {
    let best: { x: number; y: number } | undefined;
    let bestDistance = Infinity;
    for (let dy = -radius; dy <= radius; dy++) {
      for (let dx = -radius; dx <= radius; dx++) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== radius) continue;
        const x = start.x + dx;
        const y = start.y + dy;
        if (isBlocked(grid, x, y)) continue;
        const d = (x + 0.5 - target.x) ** 2 + (y + 0.5 - target.y) ** 2;
        if (d < bestDistance) { bestDistance = d; best = { x, y }; }
      }
    }
    if (best) return best;
  }
  return undefined;
}

const SQRT2 = Math.SQRT2;

/**
 * Minimum-first binary heap of (tile, f, h), ordered by f then h then tile.
 * The tile index makes the order total, so the minimum is unique and the pop
 * sequence is fixed — which is what a deterministic simulation needs from its
 * pathfinder, and what a heap keyed on f alone would not give.
 */
class Heap {
  private nodes = new Uint32Array(1024);
  private f = new Float64Array(1024);
  private h = new Float64Array(1024);
  private count = 0;

  get size(): number { return this.count; }
  clear(): void { this.count = 0; }

  private before(an: number, af: number, ah: number, bn: number, bf: number, bh: number): boolean {
    if (af < bf - 1e-9) return true;
    if (af > bf + 1e-9) return false;
    if (ah < bh - 1e-9) return true;
    if (ah > bh + 1e-9) return false;
    return an < bn;
  }

  private grow(): void {
    // Improved scores leave stale entries in the frontier, so capacity must
    // grow by entries rather than being capped at the number of grid tiles.
    const capacity = this.nodes.length * 2;
    const nodes = new Uint32Array(capacity); nodes.set(this.nodes); this.nodes = nodes;
    const f = new Float64Array(capacity); f.set(this.f); this.f = f;
    const h = new Float64Array(capacity); h.set(this.h); this.h = h;
  }

  push(node: number, f: number, h: number): void {
    if (this.count === this.nodes.length) this.grow();
    let at = this.count++;
    // Move a hole up instead of swapping all three fields at every level.
    // Compare the same entries in the same order, including the old epsilon.
    while (at > 0) {
      const parent = (at - 1) >> 1;
      if (!this.before(node, f, h, this.nodes[parent], this.f[parent], this.h[parent])) break;
      this.nodes[at] = this.nodes[parent];
      this.f[at] = this.f[parent];
      this.h[at] = this.h[parent];
      at = parent;
    }
    this.nodes[at] = node;
    this.f[at] = f;
    this.h[at] = h;
  }

  pop(): number {
    const top = this.nodes[0];
    const last = --this.count;
    if (last === 0) return top;
    const node = this.nodes[last], f = this.f[last], h = this.h[last];
    let at = 0;
    for (;;) {
      const left = at * 2 + 1;
      if (left >= this.count) break;
      const right = left + 1;
      const child = right < this.count && this.before(
        this.nodes[right], this.f[right], this.h[right], this.nodes[left], this.f[left], this.h[left],
      ) ? right : left;
      if (!this.before(this.nodes[child], this.f[child], this.h[child], node, f, h)) break;
      this.nodes[at] = this.nodes[child];
      this.f[at] = this.f[child];
      this.h[at] = this.h[child];
      at = child;
    }
    this.nodes[at] = node;
    this.f[at] = f;
    this.h[at] = h;
    return top;
  }
}

// Like the search workspace, retain only the largest synchronous frontier.
const searchHeap = new Heap();

/**
 * 8-connected A* from a start tile to a goal tile. Diagonal moves may not cut
 * blocked corners. Ties break on f, then h, then tile index, so equal-cost
 * paths are stable across runs and platforms.
 *
 * A goal that cannot be reached — a market sealed in by trees, a villager that
 * hunted its way into a wood line — returns the path to the reachable tile
 * closest to it rather than nothing. Returning nothing made the caller report
 * "arrived", and a unit that believes it has arrived somewhere it never left
 * walks on the spot for the rest of the match.
 */
/**
 * Paths already found against *this* grid, which lives for exactly one tick.
 * A group ordered to one point asks the same question once per unit, and the
 * answer is the same whenever both ends reduce to the same tiles -- the search
 * is over tiles and nothing else.
 *
 * Resolve blocked endpoints with `nearestFreeTile` BEFORE forming the key:
 * its ties depend on fractional positions, but the subsequent search depends
 * only on the resolved tiles. This also shares failed searches to blocked
 * goals without conflating positions on opposite sides of an obstruction.
 * A `WeakMap` on the grid means entries go when the tick's grid does, with
 * nothing to invalidate across changing buildings, gates or terrain rules.
 */
const pathCache = new WeakMap<NavGrid, Map<string, Point[] | undefined>>();

/** Its own copy, because the caller shifts waypoints off the front as it walks. */
const copyPath = (path: Point[] | undefined) => path?.map(point => ({ ...point }));

export function findPath(grid: NavGrid, from: Point, to: Point): Point[] | undefined {
  const goalTile = nearestFreeTile(grid, to);
  if (!goalTile) return undefined;
  const startTile = nearestFreeTile(grid, from);
  if (!startTile) return undefined;
  let cache = pathCache.get(grid);
  if (!cache) { cache = new Map(); pathCache.set(grid, cache); }
  const key = `${startTile.x},${startTile.y}|${goalTile.x},${goalTile.y}`;
  if (cache.has(key)) return copyPath(cache.get(key));
  const path = searchPath(grid, startTile, goalTile);
  cache.set(key, path);
  return copyPath(path);
}

interface SearchWorkspace {
  gScore: Float64Array;
  parent: Int32Array;
  closed: Uint8Array;
  touched: Uint32Array;
  used: number;
}

// Searches are synchronous and return independent waypoint objects. One
// workspace per JS realm can therefore serve every grid/match; retaining only
// the largest capacity bounds storage when matches alternate map sizes (#166).
let workspace: SearchWorkspace | undefined;
function prepareSearch(size: number): SearchWorkspace {
  if (!workspace || workspace.gScore.length < size) {
    workspace = {
      gScore: new Float64Array(size).fill(Infinity),
      parent: new Int32Array(size).fill(-1),
      closed: new Uint8Array(size),
      touched: new Uint32Array(size),
      used: 0,
    };
  } else {
    // A short walk on a 392x392 map should clear dozens of cells, not allocate
    // and initialize two megabytes. Every discovered/closed cell is touched.
    for (let i = 0; i < workspace.used; i++) {
      const tile = workspace.touched[i];
      workspace.gScore[tile] = Infinity;
      workspace.parent[tile] = -1;
      workspace.closed[tile] = 0;
    }
    workspace.used = 0;
  }
  return workspace;
}

function searchPath(grid: NavGrid, startTile: Point, goal: Point): Point[] | undefined {
  const size = grid.width * grid.height;
  const scratch = prepareSearch(size);
  const { gScore, parent, closed, touched } = scratch;
  const startIndex = index(grid, startTile.x, startTile.y);
  const goalIndex = index(grid, goal.x, goal.y);

  const heuristic = (i: number) => {
    const dx = Math.abs((i % grid.width) - goal.x);
    const dy = Math.abs(Math.floor(i / grid.width) - goal.y);
    return Math.max(dx, dy) + (SQRT2 - 1) * Math.min(dx, dy);
  };

  // The open list is a binary heap ordered by the same total order the search
  // has always used: f, then h, then tile index. No two entries compare equal
  // unless they are the same tile, so the node it pops is exactly the one a
  // linear scan of the whole list would have found — which is what this used
  // to do, and what made the search quadratic in the size of its own frontier.
  // On a 32x18 board nobody could tell; on 120x120 one villager looking for a
  // way into a wood could cost a whole tick.
  const open = searchHeap;
  open.clear();
  touched[scratch.used++] = startIndex;
  gScore[startIndex] = 0;
  open.push(startIndex, heuristic(startIndex), heuristic(startIndex));
  // The best the search actually reached, in case the goal is walled off.
  let closest = startIndex;
  let closestH = heuristic(startIndex);

  while (open.size) {
    const current = open.pop();
    if (current === goalIndex) break;
    if (closed[current]) continue;
    closed[current] = 1;
    const currentH = heuristic(current);
    if (currentH < closestH - 1e-9 || (Math.abs(currentH - closestH) <= 1e-9 && current < closest)) {
      closest = current;
      closestH = currentH;
    }
    const cx = current % grid.width;
    const cy = Math.floor(current / grid.width);
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        if (dx === 0 && dy === 0) continue;
        const nx = cx + dx;
        const ny = cy + dy;
        if (isBlocked(grid, nx, ny)) continue;
        // No corner cutting through blocked orthogonal neighbors.
        if (dx !== 0 && dy !== 0 && (isBlocked(grid, cx + dx, cy) || isBlocked(grid, cx, cy + dy))) continue;
        const neighbor = index(grid, nx, ny);
        if (closed[neighbor]) continue;
        const cost = gScore[current] + (dx !== 0 && dy !== 0 ? SQRT2 : 1);
        if (cost < gScore[neighbor] - 1e-9) {
          if (gScore[neighbor] === Infinity) touched[scratch.used++] = neighbor;
          gScore[neighbor] = cost;
          parent[neighbor] = current;
          const h = heuristic(neighbor);
          open.push(neighbor, cost + h, h);
        }
      }
    }
  }

  const reached = parent[goalIndex] !== -1 || goalIndex === startIndex ? goalIndex : closest;
  if (reached === startIndex) return undefined;
  const tiles: number[] = [];
  for (let node = reached; node !== -1; node = parent[node]) tiles.push(node);
  tiles.reverse();
  const waypoints = tiles.map(node => ({
    x: (node % grid.width) + 0.5,
    y: Math.floor(node / grid.width) + 0.5,
  }));
  // Walk from the exact current position; drop the start-tile center.
  if (waypoints.length > 1) waypoints.shift();
  return waypoints;
}

const isTraveling = (entity: { activity?: Entity['activity'] }): boolean =>
  entity.activity === 'moving' || entity.activity === 'carrying';

/**
 * A unit that has reached its target and started swinging holds its ground.
 * Nudging it outward crosses the attack range margin, which discards the swing
 * in progress, so a tight group would trade hits for shoving.
 */
const isEngaged = (entity: Entity): boolean => entity.activity === 'attacking';

type UnitGrid = NavGrid | ((entity: Entity) => NavGrid);
type StepStart = Point & { activity?: Entity['activity'] };

/** v16. Resolve from the proposed steps, not from a sequence of already
 * displaced neighbours. A walker steers rather than taking an extra step;
 * idle units and gatherers may walk out of a pile after arrival. Strikes
 * stay anchored. Nothing here changes a path, a task or the RNG. */
function steerUnits(state: GameState, units: Entity[], grid: UnitGrid, starts: StepStart[]): void {
  const holdGround = state.movingSeparationVersion === 2;
  const meleeSpacing = !!state.meleeSpacingVersion;
  // v19 solid piles, once per tick: a steer that would land a solid gatherer
  // inside a stand-off disc is refused below (#413); older games have none,
  // and no other unit's steering is touched.
  const solidPiles = solidPilesFor(state);
  const solidGatherer = (unit: Entity): boolean => {
    if (unit.kind !== 'villager') return false;
    const order = unit.order;
    if (order.kind === 'gather') {
      for (const pile of solidPiles) if (pile.id === order.targetId) return true;
    }
    const load = unit.carrying?.node;
    return load === 'gold' || load === 'stone' || load === 'berries';
  };
  const walkers: {
    unit: Entity; from: StepStart; settling: boolean; working: boolean; anchored: boolean;
    resting: boolean; traveling: boolean; engaged: boolean; evasive: boolean;
    dx: number; dy: number; left: number; x: number; y: number;
  }[] = [];
  for (let i = 0; i < units.length; i++) {
    const unit = units[i], from = starts[i];
    if (unit.dead || unit.unpacked || unit.packingTicks !== undefined) continue;
    const engaged = meleeSpacing && unit.activity === 'attacking';
    const settling = (unit.order.kind === 'idle' && unit.activity === 'idle') || unit.activity === 'gathering';
    const traveling = isTraveling(unit);
    if (!settling && !traveling && !engaged) continue;
    const dx = unit.position.x - from.x, dy = unit.position.y - from.y;
    if (!settling && !engaged && !dx && !dy) continue;
    if (settling && (dx || dy)) {
      // A final short step still walks. Boarding is a transfer, not a step.
      if (!state.entities.includes(unit)) continue;
      unit.activity = 'moving';
    }
    const working = unit.activity === 'gathering';
    // Allow arriving gatherers to finish spreading out, but never restart
    // travel for a worker at rest or keep pushing a loaded worker out of
    // reach. Their discs still give incoming workers something to steer by.
    const resting = holdGround && settling && !dx && !dy && !isTraveling(from);
    const anchored = (holdGround && working && (resting || !!unit.carrying)) || engaged;
    walkers.push({
      unit, from, settling, working, anchored, resting, traveling, engaged, evasive: false,
      dx, dy, left: unit.position.x - unit.radius, x: 0, y: 0,
    });
  }
  // Sweep the proposed discs; distant pairs don't need a contact test.
  walkers.sort((a, b) => a.left - b.left || a.unit.id - b.unit.id);
  for (let i = 0; i < walkers.length; i++) {
    const a = walkers[i], right = a.unit.position.x + a.unit.radius;
    for (let j = i + 1; j < walkers.length; j++) {
      const b = walkers[j];
      if (b.left >= right) break;
      // v18: an engaged allied strike anchors its ground while incoming
      // same-side walkers steer around it instead of stacking on the target.
      const anchoredPair = a.engaged || b.engaged;
      let solo: typeof a | undefined;
      if (anchoredPair) {
        if (a.engaged && b.engaged) continue;
        const other = a.engaged ? b : a;
        if (!other.traveling || !sameSide(state, a.unit.owner, b.unit.owner)) continue;
        solo = other;
      } else {
        // Only steer co-travellers. Crossing traffic and an enemy chasing
        // a moving target must still be able to close to weapon contact.
        if (a.settling !== b.settling || (holdGround && a.working !== b.working) || (!a.settling
          && (!sameSide(state, a.unit.owner, b.unit.owner) || a.dx * b.dx + a.dy * b.dy <= 0))) continue;
      }
      const dx = b.unit.position.x - a.unit.position.x;
      const dy = b.unit.position.y - a.unit.position.y;
      const contact = a.unit.radius + b.unit.radius;
      const squared = dx * dx + dy * dy;
      if (squared >= contact * contact) continue;
      const gap = contact - Math.sqrt(squared);
      if (gap < (solo ? 1e-5 : 2e-5)) continue;
      // Retain the #83 symmetry breaker, without choosing a fixed axis.
      const bias = 1e-6;
      const phaseA = a.unit.id * 2.399963229728653;
      const phaseB = b.unit.id * 2.399963229728653;
      const nx = dx + (Math.cos(phaseB) - Math.cos(phaseA)) * bias;
      const ny = dy + (Math.sin(phaseB) - Math.sin(phaseA)) * bias;
      const normal = Math.hypot(nx, ny) || 1;
      const scale = (solo ? gap : gap / 2) / normal;
      if (solo === a) {
        a.x -= nx * scale; a.y -= ny * scale;
        a.evasive = true;
      } else if (solo === b) {
        b.x += nx * scale; b.y += ny * scale;
        b.evasive = true;
      } else {
        a.x -= nx * scale; a.y -= ny * scale;
        b.x += nx * scale; b.y += ny * scale;
      }
    }
  }
  for (const { unit, from, settling, anchored, resting, engaged, evasive, dx, dy, x, y } of walkers) {
    if (anchored || (!x && !y)) continue;
    const step = settling ? unitRulesForEntity(state, unit).speed * TICK_SECONDS : Math.hypot(dx, dy);
    if (!step) continue;
    if (evasive) {
      // Resolve a contact with an anchored strike from the proposed endpoint,
      // capped to one walking step. This slides around the ally without the
      // forced full-stride jitter that would keep guard-blocking the swing.
      let px = unit.position.x + x, py = unit.position.y + y;
      const ox = px - from.x, oy = py - from.y;
      const length = Math.hypot(ox, oy);
      if (length > step) { px = from.x + ox * step / length; py = from.y + oy * step / length; }
      // This v18 sidestep commits before ordinary steering's pile guard.
      if (solidGatherer(unit) && violatesSolidPile(solidPiles, px, py, unit.radius)) continue;
      const tx = Math.floor(px), ty = Math.floor(py);
      if ((tx !== Math.floor(from.x) || ty !== Math.floor(from.y))
        && isBlocked(typeof grid === 'function' ? grid(unit) : grid, tx, ty)) continue;
      const proposed = separationObserver ? { ...unit.position } : undefined;
      unit.position.x = px;
      unit.position.y = py;
      if (proposed) notifyMotionObserver(separationObserver!, state, {
        entityId: unit.id, from: proposed, to: { x: px, y: py },
      });
      continue;
    }
    // Turn by at most a quarter-step and lose at most 5% of the stride.
    const weight = settling ? 1 : Math.min(1, step / 4 / Math.hypot(x, y));
    const vx = dx + x * weight, vy = dy + y * weight;
    const length = Math.hypot(vx, vy);
    // Don't start a new idle walk for a sub-step correction. Against a
    // wall, pressure can change direction each tick as neighbours settle
    // (notably a herd at a TC). Only restart there for deep overlap: half
    // a radius of push means equal discs overlap by a radius. Walks in
    // progress still finish normally, including a short final step.
    if (resting) {
      if (length < step) continue;
      const r = unit.radius;
      if (length < r / 2) {
        const g = typeof grid === 'function' ? grid(unit) : grid;
        const tx = Math.floor(from.x), ty = Math.floor(from.y);
        if (isBlocked(g, Math.floor(from.x - r), ty) || isBlocked(g, Math.floor(from.x + r), ty)
          || isBlocked(g, tx, Math.floor(from.y - r)) || isBlocked(g, tx, Math.floor(from.y + r))) continue;
      }
    }
    const scale = settling ? Math.min(1, step / length) : Math.max(step * .95, Math.min(step, length)) / length;
    const px = from.x + vx * scale, py = from.y + vy * scale;
    // Never steer a solid gatherer into a pile's stand-off: its own steps
    // keep the stand-off, and a push must not undo them (#413). Ordinary
    // units and combat traffic are not touched by this.
    if (solidGatherer(unit) && violatesSolidPile(solidPiles, px, py, unit.radius)) continue;
    // A spawn can be outside a footprint yet inside its rasterized tile.
    // As in moveDirect, allow motion within that tile, not into a new one.
    const tx = Math.floor(px), ty = Math.floor(py);
    if ((tx !== Math.floor(from.x) || ty !== Math.floor(from.y))
      && isBlocked(typeof grid === 'function' ? grid(unit) : grid, tx, ty)) continue;
    const proposed = separationObserver ? { ...unit.position } : undefined;
    unit.position.x = px;
    unit.position.y = py;
    if (settling && !engaged) unit.activity = 'moving';
    if (proposed) notifyMotionObserver(separationObserver!, state, {
      entityId: unit.id, from: proposed, to: { x: px, y: py },
    });
  }
}

/**
 * Legacy deterministic pairwise separation so stationary units do not stack.
 * Traveling units pass through others (AoE2 lets crossing groups overlap in
 * motion); they spread out once they stop.
 */
export function separateUnits(state: GameState, movable: Entity[], grid: UnitGrid, starts: StepStart[]): void {
  if (separationObserver && !motionObserverBoundaryActive()) {
    return withMotionObserverErrors(() => separateUnits(state, movable, grid, starts));
  }
  if (state.movingSeparationVersion) return steerUnits(state, movable, grid, starts);
  for (let i = 0; i < movable.length; i++) {
    for (let j = i + 1; j < movable.length; j++) {
      const a = movable[i];
      const b = movable[j];
      if (isTraveling(a) || isTraveling(b)) continue;
      if (isEngaged(a) || isEngaged(b)) continue;
      const dx = b.position.x - a.position.x;
      const dy = b.position.y - a.position.y;
      const minDistance = a.radius + b.radius;
      const d = Math.hypot(dx, dy);
      if (d >= minDistance) continue;
      const push = (minDistance - d) / 2;
      // A shared destination makes positions exactly equal. An axis-only
      // tie-break traps every later arrival in the same line (#83). Give the
      // collision normal a tiny, stable two-dimensional perturbation instead;
      // it consumes no simulation RNG and never changes the contact distance.
      // Golden-angle phases avoid a short repeating sequence of directions.
      const phaseA = a.id * 2.399963229728653;
      const phaseB = b.id * 2.399963229728653;
      const nx = dx + (Math.cos(phaseB) - Math.cos(phaseA)) * 1e-6;
      const ny = dy + (Math.sin(phaseB) - Math.sin(phaseA)) * 1e-6;
      const normalLength = Math.hypot(nx, ny);
      const ux = nx / normalLength;
      const uy = ny / normalLength;
      tryNudge(typeof grid === 'function' ? grid(a) : grid, a, -ux * push, -uy * push, state);
      tryNudge(typeof grid === 'function' ? grid(b) : grid, b, ux * push, uy * push, state);
    }
  }
}

function tryNudge(grid: NavGrid, entity: Entity, dx: number, dy: number, state: GameState): void {
  const x = Math.min(state.width - 0.2, Math.max(0.2, entity.position.x + dx));
  const y = Math.min(state.height - 0.2, Math.max(0.2, entity.position.y + dy));
  if (!isBlocked(grid, Math.floor(x), Math.floor(y))) {
    const from = separationObserver ? { ...entity.position } : undefined;
    entity.position.x = x;
    entity.position.y = y;
    if (from) notifyMotionObserver(separationObserver!, state, { entityId: entity.id, from, to: { x, y } });
  }
}
