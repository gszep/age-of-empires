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
import { buildingRulesFor, unitRulesForEntity } from './rules';
import type { BuildingKind, Entity, GameState, PlayerId, Point } from './types';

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

/** A living gold, stone, berries or tree resource (#413, #381): its disc is
 * solid ground to a v19 villager, which stands off from it while approaching,
 * working and banking. Position and radius only, never mutable state. */
export interface SolidPile {
  id: number;
  x: number;
  y: number;
  radius: number;
}

const NO_SOLID_PILES: SolidPile[] = [];
const NO_SOLID_PILE_IDS: ReadonlySet<number> = new Set<number>();
interface CachedSolidPiles {
  tick: number;
  version: number;
  entitiesRef: Entity[];
  entitiesLen: number;
  candidates: Entity[];
  piles: SolidPile[];
  ids: Set<number>;
}
const solidPileCache = new WeakMap<GameState, CachedSolidPiles>();

export interface PileIndex {
  byId: Map<number, SolidPile>;
  ox: number;
  oy: number;
  cols: number;
  rows: number;
  maxRadius: number;
  head?: Int32Array;
  next?: Int32Array;
}

const pileIndexCache = new WeakMap<SolidPile[], PileIndex>();

export function indexForPiles(piles: SolidPile[]): PileIndex {
  let cached = pileIndexCache.get(piles);
  if (cached) return cached;
  const byId = new Map<number, SolidPile>();
  if (piles.length <= 32) {
    let maxRadius = 0;
    for (const pile of piles) {
      byId.set(pile.id, pile);
      if (pile.radius > maxRadius) maxRadius = pile.radius;
    }
    cached = { byId, ox: 0, oy: 0, cols: 0, rows: 0, maxRadius };
    pileIndexCache.set(piles, cached);
    return cached;
  }
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity, maxRadius = 0;
  for (const pile of piles) {
    byId.set(pile.id, pile);
    if (pile.x < minX) minX = pile.x;
    if (pile.x > maxX) maxX = pile.x;
    if (pile.y < minY) minY = pile.y;
    if (pile.y > maxY) maxY = pile.y;
    if (pile.radius > maxRadius) maxRadius = pile.radius;
  }
  const ox = Math.floor(minX) - 1;
  const oy = Math.floor(minY) - 1;
  const cols = Math.max(1, Math.ceil(maxX) - ox + 2);
  const rows = Math.max(1, Math.ceil(maxY) - oy + 2);
  const head = new Int32Array(cols * rows).fill(-1);
  const next = new Int32Array(piles.length);
  for (let i = 0; i < piles.length; i++) {
    const pile = piles[i]!;
    const cell = (Math.floor(pile.y) - oy) * cols + (Math.floor(pile.x) - ox);
    next[i] = head[cell]!;
    head[cell] = i;
  }
  cached = { byId, ox, oy, cols, rows, maxRadius, head, next };
  pileIndexCache.set(piles, cached);
  return cached;
}

export const solidPileById = (piles: SolidPile[], id: number): SolidPile | undefined =>
  piles.length === 0 ? undefined : indexForPiles(piles).byId.get(id);

/** Visit every pile whose center can lie within `pile.radius + extraRadius` of
 * `[minX, maxX] x [minY, maxY]`. Stops early and returns true when `test`
 * returns true. */
export function someSolidPileInBox(
  piles: SolidPile[], minX: number, minY: number, maxX: number, maxY: number, extraRadius: number,
  test: (pile: SolidPile, index: number) => boolean,
): boolean {
  if (piles.length <= 32) {
    for (let i = 0; i < piles.length; i++) {
      if (test(piles[i]!, i)) return true;
    }
    return false;
  }
  const idx = indexForPiles(piles);
  const reach = idx.maxRadius + extraRadius;
  const c0 = Math.max(0, Math.floor(minX - reach) - idx.ox);
  const c1 = Math.min(idx.cols - 1, Math.floor(maxX + reach) - idx.ox);
  const r0 = Math.max(0, Math.floor(minY - reach) - idx.oy);
  const r1 = Math.min(idx.rows - 1, Math.floor(maxY + reach) - idx.oy);
  const head = idx.head!, next = idx.next!;
  for (let r = r0; r <= r1; r++) {
    const rowBase = r * idx.cols;
    for (let c = c0; c <= c1; c++) {
      for (let i = head[rowBase + c]!; i !== -1; i = next[i]!) {
        if (test(piles[i]!, i)) return true;
      }
    }
  }
  return false;
}

/** Drop the current tick's solid-pile snapshot when a resource dies or depletes mid-tick. */
export function invalidateSolidPiles(state: GameState): void {
  const cached = solidPileCache.get(state);
  if (cached) cached.tick = -1;
  invalidateNavStep(state);
}

function ensureSolidPileCache(state: GameState): CachedSolidPiles | undefined {
  const version = state.solidResourceVersion;
  if (!version) return undefined;
  const entities = state.entities;
  let cached = solidPileCache.get(state);
  if (cached && cached.tick === state.tick && cached.version === version
    && cached.entitiesRef === entities && cached.entitiesLen === entities.length) {
    return cached;
  }
  let candidates: Entity[];
  let candidatesUnchanged = false;
  if (cached && cached.version === version && cached.entitiesRef === entities && cached.entitiesLen === entities.length) {
    candidates = cached.candidates;
    candidatesUnchanged = true;
  } else if (cached && cached.version === version && cached.entitiesRef === entities && cached.entitiesLen < entities.length) {
    candidates = cached.candidates;
    const prevLen = candidates.length;
    for (let i = cached.entitiesLen, len = entities.length; i < len; i++) {
      const entity = entities[i];
      if (entity.kind === 'resource' && isSolidCandidateResource(entity, version)) candidates.push(entity);
    }
    candidatesUnchanged = candidates.length === prevLen;
  } else {
    candidates = [];
    for (let i = 0, len = entities.length; i < len; i++) {
      const entity = entities[i];
      if (entity.kind === 'resource' && isSolidCandidateResource(entity, version)) candidates.push(entity);
    }
  }
  // Fast path (#423): if no candidate died, depleted, spawned, or moved since
  // the last tick, keep the exact same `piles` array reference so `indexForPiles`
  // hits its WeakMap in O(1) instead of rebuilding a 392x392 grid every tick.
  if (cached && candidatesUnchanged) {
    const prevPiles = cached.piles;
    let pIdx = 0;
    let same = true;
    for (let i = 0, len = candidates.length; i < len; i++) {
      const entity = candidates[i];
      if (entity.dead || (entity.amount ?? 0) <= 0) continue;
      if (pIdx >= prevPiles.length) { same = false; break; }
      const p = prevPiles[pIdx++];
      if (p.id !== entity.id || p.x !== entity.position.x || p.y !== entity.position.y || p.radius !== entity.radius) {
        same = false;
        break;
      }
    }
    if (same && pIdx === prevPiles.length) {
      cached.tick = state.tick;
      cached.entitiesLen = entities.length;
      return cached;
    }
  }
  const piles: SolidPile[] = [];
  const ids = new Set<number>();
  for (let i = 0, len = candidates.length; i < len; i++) {
    const entity = candidates[i];
    if (entity.dead || (entity.amount ?? 0) <= 0) continue;
    piles.push({ id: entity.id, x: entity.position.x, y: entity.position.y, radius: entity.radius });
    ids.add(entity.id);
  }
  cached = { tick: state.tick, version, entitiesRef: entities, entitiesLen: entities.length, candidates, piles, ids };
  solidPileCache.set(state, cached);
  return cached;
}

/** Every live solid pile, collected once per tick: caches the solid resource
 * candidate references across ticks (re-scanning state.entities only when its
 * reference, length or solidResourceVersion changes) and filters their live
 * dead/amount state once per tick (#413, #381). */
export function solidPilesFor(state: GameState): SolidPile[] {
  return ensureSolidPileCache(state)?.piles ?? NO_SOLID_PILES;
}

function solidPileIdsFor(state: GameState): ReadonlySet<number> {
  return ensureSolidPileCache(state)?.ids ?? NO_SOLID_PILE_IDS;
}

/** Exact disc contact is legal; tolerate only numerical roundoff. */
export function violatesSolidPile(piles: SolidPile[], x: number, y: number, radius: number): boolean {
  const len = piles.length;
  if (len === 0) return false;
  if (len <= 32) {
    for (let i = 0; i < len; i++) {
      const pile = piles[i]!;
      const dx = x - pile.x, dy = y - pile.y;
      const need = pile.radius + radius - 1e-9;
      if (dx * dx + dy * dy < need * need) return true;
    }
    return false;
  }
  const idx = indexForPiles(piles);
  const reach = idx.maxRadius + radius;
  const c0 = Math.max(0, Math.floor(x - reach) - idx.ox);
  const c1 = Math.min(idx.cols - 1, Math.floor(x + reach) - idx.ox);
  const r0 = Math.max(0, Math.floor(y - reach) - idx.oy);
  const r1 = Math.min(idx.rows - 1, Math.floor(y + reach) - idx.oy);
  const head = idx.head!, next = idx.next!;
  for (let r = r0; r <= r1; r++) {
    const rowBase = r * idx.cols;
    for (let c = c0; c <= c1; c++) {
      for (let i = head[rowBase + c]!; i !== -1; i = next[i]!) {
        const pile = piles[i]!;
        const dx = x - pile.x, dy = y - pile.y;
        const need = pile.radius + radius - 1e-9;
        if (dx * dx + dy * dy < need * need) return true;
      }
    }
  }
  return false;
}

export const halfExtent = (entity: Entity): { x: number; y: number } =>
  entity.footprint ?? { x: entity.radius, y: entity.radius };

export interface NavGrid {
  /** Cells blocked solely by solid-resource rasterization, not terrain or
   * another obstruction. Continuous resource motion checks their full discs. */
  solidOnly?: Set<number> | Uint8Array;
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
const terrainLayerIds = new WeakMap<Uint8Array, number>();
let nextTerrainLayerId = 1;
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
  terrainLayerIds.set(layer, nextTerrainLayerId++);
  rows.set(restriction, layer);
  return layer;
}

/** Snapshot of living building obstruction state used to cache complete
 * terrain+resource+building `NavGrid` layers across ticks when no building
 * or resource changed (#438). */
interface BuildingSnapshot {
  rulesRef: object;
  armiesRef: object | undefined;
  ownerRules: (object | undefined)[];
  count: number;
  refs: Entity[];
  kinds: string[];
  owners: number[];
  convertedRules: (object | undefined)[];
  completed: Uint8Array;
  gateLocked: Uint8Array;
  gateStates: (string | undefined)[];
  xs: Float64Array;
  ys: Float64Array;
  hxs: Float64Array;
  hys: Float64Array;
  hasOpenableGate: boolean;
}

/** Cached static resource rasterization + derived building-stamped nav layers.
 * Resource `footprint` and `radius` are invariant after creation;
 * `validResourceGridCache` checks reference identity, `dead`, solid-pile
 * `amount > 0`, and `position` (`x, y`), plus any non-resource tail growth. */
interface CachedResourceGrid {
  width: number;
  height: number;
  solidVersion: number;
  entitiesLen: number;
  resCount: number;
  resIndices: Int32Array;
  resRefs: Entity[];
  /** 1 when the resource's node kind is a solid candidate (gold/stone/berries). */
  resSolidCandidate: Uint8Array;
  /** Bit 0: dead; bit 1: solid pile active. */
  resState: Uint8Array;
  resX: Float64Array;
  resY: Float64Array;
  nonResIndices: number[];
  nonResRefs: Entity[];
  resourceBlocked: Uint8Array;
  resourceSolidMask?: Uint8Array;
  obstacleEpoch: number;
  buildingSnap?: BuildingSnapshot;
  layerGrids: Map<string, NavGrid>;
  routedGrids: Map<string, NavGrid>;
}

const resourceGridCache = new WeakMap<Entity[], CachedResourceGrid>();
let nextObstacleEpoch = 1;

/** Scoped within `stepGameBody` so repeated queries (`sharedEntityGrid`,
 * `navObstacleEpoch`, `solidDropApproach`) validate resources & buildings once
 * per tick and re-validate immediately whenever a mid-tick mutation fires. */
let navStepState: GameState | undefined;
let navStepEntitiesRef: Entity[] | undefined;
let navStepEntitiesLen = -1;
let navStepCached: CachedResourceGrid | undefined;
let navStepSolidVersion = -1;

export function beginNavStep(state: GameState): void {
  navStepState = state;
  navStepCached = undefined;
  navStepEntitiesRef = undefined;
  navStepEntitiesLen = -1;
  navStepSolidVersion = -1;
}

export function endNavStep(): void {
  navStepState = undefined;
  navStepCached = undefined;
  navStepEntitiesRef = undefined;
  navStepEntitiesLen = -1;
  navStepSolidVersion = -1;
}

export function invalidateNavStep(state: GameState): void {
  if (navStepState === state) {
    navStepCached = undefined;
  }
}

function validBuildingSnapshot(state: GameState, nonRes: Entity[], snap: BuildingSnapshot): boolean {
  if (snap.rulesRef !== state.rules || snap.armiesRef !== state.armies) return false;
  const ownerRules = snap.ownerRules;
  for (let owner = 0; owner < ownerRules.length; owner++) {
    const expected = ownerRules[owner];
    if (expected !== undefined && rulesForPlayer(state, owner as Entity['owner']) !== expected) return false;
  }
  const {
    count, refs, kinds, owners, convertedRules, completed, gateLocked, gateStates, xs, ys, hxs, hys,
  } = snap;
  let k = 0;
  for (let i = 0, len = nonRes.length; i < len; i++) {
    const entity = nonRes[i];
    if (entity.dead || !isBuilding(entity.kind)) continue;
    if (k >= count || refs[k] !== entity || kinds[k] !== entity.kind || owners[k] !== entity.owner) return false;
    if (entity.convertedBuildingRules !== convertedRules[k]) return false;
    if ((entity.buildProgress === undefined ? 1 : 0) !== completed[k]) return false;
    if ((entity.gateLocked ? 1 : 0) !== gateLocked[k]) return false;
    if (entity.gateState !== gateStates[k]) return false;
    const pos = entity.position;
    if (pos.x !== xs[k] || pos.y !== ys[k]) return false;
    const fp = entity.footprint;
    const hx = fp ? fp.x : entity.radius;
    const hy = fp ? fp.y : entity.radius;
    if (hx !== hxs[k] || hy !== hys[k]) return false;
    k++;
  }
  return k === count;
}

function buildBuildingSnapshot(state: GameState, nonRes: Entity[]): BuildingSnapshot {
  let count = 0;
  for (let i = 0, len = nonRes.length; i < len; i++) {
    const entity = nonRes[i];
    if (!entity.dead && isBuilding(entity.kind)) count++;
  }
  const ownerRules: (object | undefined)[] = [];
  const refs = new Array<Entity>(count);
  const kinds = new Array<string>(count);
  const owners = new Array<number>(count);
  const convertedRules = new Array<object | undefined>(count);
  const completed = new Uint8Array(count);
  const gateLocked = new Uint8Array(count);
  const gateStates = new Array<string | undefined>(count);
  const xs = new Float64Array(count);
  const ys = new Float64Array(count);
  const hxs = new Float64Array(count);
  const hys = new Float64Array(count);
  let hasOpenableGate = false;
  let k = 0;
  for (let i = 0, len = nonRes.length; i < len; i++) {
    const entity = nonRes[i];
    if (entity.dead || !isBuilding(entity.kind)) continue;
    let pRules = ownerRules[entity.owner] as ReturnType<typeof rulesForPlayer> | undefined;
    if (!pRules) {
      pRules = rulesForPlayer(state, entity.owner);
      ownerRules[entity.owner] = pRules;
    }
    const rule = entity.convertedBuildingRules
      ?? pRules.buildings[entity.kind as keyof typeof state.rules.buildings];
    refs[k] = entity;
    kinds[k] = entity.kind;
    owners[k] = entity.owner;
    convertedRules[k] = entity.convertedBuildingRules;
    completed[k] = entity.buildProgress === undefined ? 1 : 0;
    gateLocked[k] = entity.gateLocked ? 1 : 0;
    gateStates[k] = entity.gateState;
    xs[k] = entity.position.x;
    ys[k] = entity.position.y;
    const fp = entity.footprint;
    hxs[k] = fp ? fp.x : entity.radius;
    hys[k] = fp ? fp.y : entity.radius;
    if (rule?.passableForOwner) hasOpenableGate = true;
    k++;
  }
  return {
    rulesRef: state.rules,
    armiesRef: state.armies,
    ownerRules,
    count,
    refs,
    kinds,
    owners,
    convertedRules,
    completed,
    gateLocked,
    gateStates,
    xs,
    ys,
    hxs,
    hys,
    hasOpenableGate,
  };
}

function ensureSyncedObstacleCache(state: GameState): CachedResourceGrid {
  const entities = state.entities;
  const width = state.width;
  const height = state.height;
  const solidVersion = state.solidResourceVersion ?? 0;
  if (
    navStepState === state
    && navStepCached !== undefined
    && navStepEntitiesRef === entities
    && navStepEntitiesLen === entities.length
    && navStepSolidVersion === solidVersion
    && navStepCached.width === width
    && navStepCached.height === height
  ) {
    return navStepCached;
  }
  let cached = resourceGridCache.get(entities);
  if (!cached || !validResourceGridCache(cached, entities, width, height, solidVersion)) {
    cached = buildResourceGridCache(entities, width, height, solidVersion);
    resourceGridCache.set(entities, cached);
  }
  if (!cached.buildingSnap || !validBuildingSnapshot(state, cached.nonResRefs, cached.buildingSnap)) {
    cached.buildingSnap = buildBuildingSnapshot(state, cached.nonResRefs);
    cached.obstacleEpoch = nextObstacleEpoch++;
    cached.layerGrids.clear();
    cached.routedGrids.clear();
  }
  if (navStepState === state) {
    navStepCached = cached;
    navStepEntitiesRef = entities;
    navStepEntitiesLen = entities.length;
    navStepSolidVersion = solidVersion;
  }
  return cached;
}

/** Monotonic obstacle signature combining resources and buildings; bumps
 * whenever any resource or building obstruction state changes. */
export function navObstacleEpoch(state: GameState): number {
  return ensureSyncedObstacleCache(state).obstacleEpoch;
}

function isSolidCandidateResource(entity: Entity, solidVersion: number): boolean {
  if (!solidVersion) return false;
  const node = entity.node ?? NODE_OF_RESOURCE[entity.resourceKind ?? 'wood'];
  return node === 'gold' || node === 'stone' || node === 'berries' || (solidVersion >= 2 && node === 'tree');
}

function isSolidResourcePile(entity: Entity, solidVersion: number): boolean {
  return (entity.amount ?? 0) > 0 && isSolidCandidateResource(entity, solidVersion);
}

function validResourceGridCache(
  cached: CachedResourceGrid, entities: Entity[], width: number, height: number, solidVersion: number,
): boolean {
  if (
    cached.width !== width
    || cached.height !== height
    || cached.solidVersion !== solidVersion
    || entities.length < cached.entitiesLen
  ) {
    return false;
  }
  const { resCount, resIndices, resRefs, resSolidCandidate, resState, resX, resY, nonResIndices, nonResRefs } = cached;
  for (let k = 0; k < resCount; k++) {
    const e = entities[resIndices[k]];
    if (e !== resRefs[k]) return false;
    if (e.dead) {
      if (resState[k] !== 1) return false;
      continue;
    }
    const stateBits = resSolidCandidate[k] && (e.amount ?? 0) > 0 ? 2 : 0;
    if (stateBits !== resState[k]) return false;
    const pos = e.position;
    if (pos.x !== resX[k] || pos.y !== resY[k]) return false;
  }
  for (let m = 0, mLen = nonResIndices.length; m < mLen; m++) {
    const e = entities[nonResIndices[m]];
    if (e !== nonResRefs[m] || e.kind === 'resource') return false;
  }
  if (entities.length > cached.entitiesLen) {
    for (let i = cached.entitiesLen, len = entities.length; i < len; i++) {
      if (entities[i].kind === 'resource') return false;
    }
    for (let i = cached.entitiesLen, len = entities.length; i < len; i++) {
      nonResIndices.push(i);
      nonResRefs.push(entities[i]);
    }
    cached.entitiesLen = entities.length;
  }
  return true;
}

function buildResourceGridCache(
  entities: Entity[], width: number, height: number, solidVersion: number,
): CachedResourceGrid {
  const len = entities.length;
  let resCount = 0;
  for (let i = 0; i < len; i++) {
    if (entities[i].kind === 'resource') resCount++;
  }
  const resIndices = new Int32Array(resCount);
  const resRefs = new Array<Entity>(resCount);
  const resSolidCandidate = new Uint8Array(resCount);
  const resState = new Uint8Array(resCount);
  const resX = new Float64Array(resCount);
  const resY = new Float64Array(resCount);
  const nonResIndices: number[] = [];
  const nonResRefs: Entity[] = [];
  const resourceBlocked = new Uint8Array(width * height);
  const resourceSolidMask = solidVersion ? new Uint8Array(width * height) : undefined;

  let k = 0;
  for (let i = 0; i < len; i++) {
    const entity = entities[i];
    if (entity.kind !== 'resource') {
      nonResIndices.push(i);
      nonResRefs.push(entity);
      continue;
    }
    resIndices[k] = i;
    resRefs[k] = entity;
    const candidate = isSolidCandidateResource(entity, solidVersion);
    if (candidate) resSolidCandidate[k] = 1;
    if (entity.dead) {
      resState[k] = 1;
      k++;
      continue;
    }
    const solid = candidate && (entity.amount ?? 0) > 0;
    resState[k] = solid ? 2 : 0;
    const fp = entity.footprint;
    const hx = fp ? fp.x : entity.radius;
    const hy = fp ? fp.y : entity.radius;
    resX[k] = entity.position.x;
    resY[k] = entity.position.y;
    k++;

    const minX = Math.max(0, Math.floor(entity.position.x - hx + 1e-6));
    const maxX = Math.min(width - 1, Math.ceil(entity.position.x + hx - 1e-6) - 1);
    const minY = Math.max(0, Math.floor(entity.position.y - hy + 1e-6));
    const maxY = Math.min(height - 1, Math.ceil(entity.position.y + hy - 1e-6) - 1);
    if (minX === maxX && minY === maxY) {
      const at = minY * width + minX;
      if (resourceSolidMask) {
        if (!solid) resourceSolidMask[at] = 0;
        else if (!resourceBlocked[at] || resourceSolidMask[at] === 1) resourceSolidMask[at] = 1;
      }
      resourceBlocked[at] = 1;
    } else {
      for (let y = minY; y <= maxY; y++) {
        const row = y * width;
        for (let x = minX; x <= maxX; x++) {
          const at = row + x;
          if (resourceSolidMask) {
            if (!solid) resourceSolidMask[at] = 0;
            else if (!resourceBlocked[at] || resourceSolidMask[at] === 1) resourceSolidMask[at] = 1;
          }
          resourceBlocked[at] = 1;
        }
      }
    }
  }

  return {
    width,
    height,
    solidVersion,
    entitiesLen: len,
    resCount,
    resIndices,
    resRefs,
    resSolidCandidate,
    resState,
    resX,
    resY,
    nonResIndices,
    nonResRefs,
    resourceBlocked,
    resourceSolidMask,
    obstacleEpoch: nextObstacleEpoch++,
    layerGrids: new Map(),
    routedGrids: new Map(),
  };
}

function stampBuildingOntoGrid(
  state: GameState, entity: Entity, width: number, height: number,
  forOwner: PlayerId | undefined, planGateApproach: boolean,
  blocked: Uint8Array, solidOnly: Uint8Array | undefined,
): void {
  const building = entity.convertedBuildingRules ?? rulesForPlayer(state, entity.owner).buildings[entity.kind as keyof typeof state.rules.buildings];
  // A farm is a building nothing walks round, for either side and whether or
  // not it is finished — the DAT gives it no collision height and no
  // obstruction class (issue #40).
  if (building?.passable) return;
  const open = entity.buildProgress === undefined && building?.passableForOwner && !entity.gateLocked
    && (entity.gateState === 'open' || (planGateApproach && forOwner !== undefined
      && sameSide(state, entity.owner, forOwner) && entity.gateState !== 'blocked'));
  if (open && building.gateOpening === undefined) return;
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
      if (solidOnly) solidOnly[at] = 0;
      blocked[at] = 1;
    }
  }
}

function buildStampedLayerGrid(
  state: GameState, cached: CachedResourceGrid, forOwner: PlayerId | undefined,
  base: Uint8Array | undefined, planGateApproach: boolean,
): NavGrid {
  const width = cached.width;
  const height = cached.height;
  const size = width * height;
  const blocked = new Uint8Array(cached.resourceBlocked);
  let solidOnly: Uint8Array | undefined;
  if (cached.solidVersion) solidOnly = new Uint8Array(cached.resourceSolidMask!);
  if (base) {
    if ((base.byteOffset & 3) === 0) {
      const words = size >> 2;
      const dst32 = new Uint32Array(blocked.buffer, 0, words);
      const src32 = new Uint32Array(base.buffer, base.byteOffset, words);
      if (solidOnly) {
        const sol32 = new Uint32Array(solidOnly.buffer, 0, words);
        for (let i = 0; i < words; i++) {
          const b = src32[i];
          dst32[i] |= b;
          sol32[i] &= ~b;
        }
        for (let i = words << 2; i < size; i++) {
          if (base[i]) { blocked[i] = 1; solidOnly[i] = 0; }
        }
      } else {
        for (let i = 0; i < words; i++) dst32[i] |= src32[i];
        for (let i = words << 2; i < size; i++) blocked[i] |= base[i];
      }
    } else if (solidOnly) {
      for (let i = 0; i < size; i++) {
        if (base[i]) { blocked[i] = 1; solidOnly[i] = 0; }
      }
    } else {
      for (let i = 0; i < size; i++) blocked[i] |= base[i];
    }
  }
  const snap = cached.buildingSnap;
  if (snap) {
    const refs = snap.refs;
    for (let i = 0, bLen = snap.count; i < bLen; i++) {
      stampBuildingOntoGrid(state, refs[i], width, height, forOwner, planGateApproach, blocked, solidOnly);
    }
  } else {
    const nonRes = cached.nonResRefs;
    for (let i = 0, nLen = nonRes.length; i < nLen; i++) {
      const entity = nonRes[i];
      if (entity.dead || !isBuilding(entity.kind)) continue;
      stampBuildingOntoGrid(state, entity, width, height, forOwner, planGateApproach, blocked, solidOnly);
    }
  }
  return solidOnly ? { width, height, blocked, solidOnly } : { width, height, blocked };
}

function getCachedLayerGrid(
  state: GameState, cached: CachedResourceGrid, forOwner: PlayerId | undefined,
  base: Uint8Array | undefined, baseId: number, planGateApproach: boolean,
): NavGrid {
  const gateRelevant = planGateApproach && !!cached.buildingSnap?.hasOpenableGate && forOwner !== undefined;
  const key = gateRelevant ? `${baseId}:1:${forOwner}` : `${baseId}:0:0`;
  let grid = cached.layerGrids.get(key);
  if (!grid) {
    grid = buildStampedLayerGrid(state, cached, gateRelevant ? forOwner : undefined, base, gateRelevant);
    cached.layerGrids.set(key, grid);
  }
  return grid;
}

/** Read-only cached static+building `NavGrid` for `stepGameBody` (#438).
 * Callers must NEVER mutate `.blocked`, `.solidOnly`, or `.routing` on the
 * returned grid; reusing the same object across unchanged ticks avoids
 * re-stamping 392x392 grids AND preserves `pathCache` hits across ticks. */
export function sharedEntityGrid(
  state: GameState, forOwner: PlayerId | undefined, base: Uint8Array | undefined,
  withOwnerRouting: boolean,
): NavGrid {
  const cached = ensureSyncedObstacleCache(state);
  const baseId = base ? (terrainLayerIds.get(base) ?? -1) : 0;
  if (baseId < 0) {
    const built = buildStampedLayerGrid(state, cached, forOwner, base, false);
    if (withOwnerRouting && forOwner) built.routing = buildStampedLayerGrid(state, cached, forOwner, base, true);
    return built;
  }
  const collision = getCachedLayerGrid(state, cached, forOwner, base, baseId, false);
  if (!withOwnerRouting || !forOwner) return collision;
  const routedKey = `${baseId}:${forOwner}`;
  let pair = cached.routedGrids.get(routedKey);
  if (!pair) {
    const routing = getCachedLayerGrid(state, cached, forOwner, base, baseId, true);
    pair = collision.solidOnly
      ? { width: collision.width, height: collision.height, blocked: collision.blocked, solidOnly: collision.solidOnly, routing }
      : { width: collision.width, height: collision.height, blocked: collision.blocked, routing };
    cached.routedGrids.set(routedKey, pair);
  }
  return pair;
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
  const size = width * height;
  const solidVersion = state.solidResourceVersion ?? 0;
  const entities = state.entities;

  if (ignoreEntityId === undefined && (!base || base.length === size)) {
    const baseId = base ? (terrainLayerIds.get(base) ?? -1) : 0;
    if (baseId >= 0) {
      const cached = ensureSyncedObstacleCache(state);
      const grid = getCachedLayerGrid(state, cached, forOwner, base, baseId, planGateApproach);
      const blocked = new Uint8Array(grid.blocked);
      return grid.solidOnly
        ? { width, height, blocked, solidOnly: new Uint8Array(grid.solidOnly) }
        : { width, height, blocked };
    }
    let cached = resourceGridCache.get(entities);
    if (!cached || !validResourceGridCache(cached, entities, width, height, solidVersion)) {
      cached = buildResourceGridCache(entities, width, height, solidVersion);
      resourceGridCache.set(entities, cached);
    }
    return buildStampedLayerGrid(state, cached, forOwner, base, planGateApproach);
  }

  const blocked = base ? new Uint8Array(base) : new Uint8Array(size);
  const solidOnly = solidVersion ? new Uint8Array(size) : undefined;
  const grid: NavGrid = solidOnly ? { width, height, blocked, solidOnly } : { width, height, blocked };
  for (let i = 0, len = entities.length; i < len; i++) {
    const entity = entities[i];
    if (entity.dead || entity.id === ignoreEntityId) continue;
    if (entity.kind === 'resource') {
      const solid = isSolidResourcePile(entity, solidVersion);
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
          if (!solid) solidOnly[at] = 0;
          else if (!blocked[at] || solidOnly[at] === 1) solidOnly[at] = 1;
        }
        blocked[at] = 1;
      } else {
        for (let y = minY; y <= maxY; y++) {
          const row = y * width;
          for (let x = minX; x <= maxX; x++) {
            const at = row + x;
            if (solidOnly) {
              if (!solid) solidOnly[at] = 0;
              else if (!blocked[at] || solidOnly[at] === 1) solidOnly[at] = 1;
            }
            blocked[at] = 1;
          }
        }
      }
      continue;
    }
    if (!isBuilding(entity.kind)) continue;
    stampBuildingOntoGrid(state, entity, width, height, forOwner, planGateApproach, blocked, solidOnly);
  }
  return grid;
}

export const isBlocked = (grid: NavGrid, x: number, y: number): boolean =>
  x < 0 || y < 0 || x >= grid.width || y >= grid.height || grid.blocked[index(grid, x, y)] === 1;

/** For full-disc resource movement only; ordinary grid routing is unchanged. */
export const isSolidCellBlocked = (grid: NavGrid, x: number, y: number): boolean => {
  if (x < 0 || y < 0 || x >= grid.width || y >= grid.height) return true;
  const at = index(grid, x, y);
  if (grid.blocked[at] !== 1) return false;
  const only = grid.solidOnly;
  return only instanceof Uint8Array ? only[at] !== 1 : !only?.has(at);
};

/** Nearest free tile to a target, by ring search with deterministic ordering. */
export function nearestFreeTile(grid: NavGrid, target: Point): { x: number; y: number } | undefined {
  const startX = Math.floor(target.x);
  const startY = Math.floor(target.y);
  const width = grid.width;
  const height = grid.height;
  const blocked = grid.blocked;
  if (startX >= 0 && startY >= 0 && startX < width && startY < height && blocked[startY * width + startX] === 0) {
    return { x: startX, y: startY };
  }
  const maxRadius = width >= height ? width : height;
  const tx = target.x;
  const ty = target.y;
  for (let radius = 1; radius <= maxRadius; radius++) {
    let bestX = -1;
    let bestY = -1;
    let bestDistance = Infinity;
    const minX = startX - radius < 0 ? 0 : startX - radius;
    const maxX = startX + radius >= width ? width - 1 : startX + radius;

    // Top row: dy = -radius, dx = -radius..radius
    const topY = startY - radius;
    if (topY >= 0 && topY < height) {
      const row = topY * width;
      const dySq = (topY + 0.5 - ty) ** 2;
      for (let x = minX; x <= maxX; x++) {
        if (blocked[row + x] === 1) continue;
        const d = (x + 0.5 - tx) ** 2 + dySq;
        if (d < bestDistance) { bestDistance = d; bestX = x; bestY = topY; }
      }
    }

    // Side rows: dy = -radius + 1 .. radius - 1, dx = -radius then +radius
    const leftX = startX - radius;
    const rightX = startX + radius;
    const leftIn = leftX >= 0 && leftX < width;
    const rightIn = rightX >= 0 && rightX < width;
    if (leftIn || rightIn) {
      const minMidY = startY - radius + 1 < 0 ? 0 : startY - radius + 1;
      const maxMidY = startY + radius - 1 >= height ? height - 1 : startY + radius - 1;
      const leftDxSq = leftIn ? (leftX + 0.5 - tx) ** 2 : 0;
      const rightDxSq = rightIn ? (rightX + 0.5 - tx) ** 2 : 0;
      for (let y = minMidY; y <= maxMidY; y++) {
        const row = y * width;
        const dySq = (y + 0.5 - ty) ** 2;
        if (leftIn && blocked[row + leftX] === 0) {
          const d = leftDxSq + dySq;
          if (d < bestDistance) { bestDistance = d; bestX = leftX; bestY = y; }
        }
        if (rightIn && blocked[row + rightX] === 0) {
          const d = rightDxSq + dySq;
          if (d < bestDistance) { bestDistance = d; bestX = rightX; bestY = y; }
        }
      }
    }

    // Bottom row: dy = +radius, dx = -radius..radius
    const botY = startY + radius;
    if (botY >= 0 && botY < height) {
      const row = botY * width;
      const dySq = (botY + 0.5 - ty) ** 2;
      for (let x = minX; x <= maxX; x++) {
        if (blocked[row + x] === 1) continue;
        const d = (x + 0.5 - tx) ** 2 + dySq;
        if (d < bestDistance) { bestDistance = d; bestX = x; bestY = botY; }
      }
    }

    if (bestDistance < Infinity) return { x: bestX, y: bestY };
  }
  return undefined;
}

const SQRT2 = Math.SQRT2;
const OCTILE_DIAG = SQRT2 - 1;

const heapBefore = (an: number, af: number, ah: number, bn: number, bf: number, bh: number): boolean => {
  if (af < bf - 1e-9) return true;
  if (af > bf + 1e-9) return false;
  if (ah < bh - 1e-9) return true;
  if (ah > bh + 1e-9) return false;
  return an < bn;
};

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
  poppedH = 0;

  get size(): number { return this.count; }
  clear(): void { this.count = 0; }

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
    const nodes = this.nodes, fs = this.f, hs = this.h;
    let at = this.count++;
    // Move a hole up instead of swapping all three fields at every level.
    // Compare the same entries in the same order, including the old epsilon.
    while (at > 0) {
      const parent = (at - 1) >> 1;
      if (!heapBefore(node, f, h, nodes[parent], fs[parent], hs[parent])) break;
      nodes[at] = nodes[parent];
      fs[at] = fs[parent];
      hs[at] = hs[parent];
      at = parent;
    }
    nodes[at] = node;
    fs[at] = f;
    hs[at] = h;
  }

  pop(): number {
    const nodes = this.nodes, fs = this.f, hs = this.h;
    const top = nodes[0];
    this.poppedH = hs[0];
    const last = --this.count;
    if (last === 0) return top;
    const node = nodes[last], f = fs[last], h = hs[last];
    let at = 0;
    for (;;) {
      const left = at * 2 + 1;
      if (left >= last) break;
      const right = left + 1;
      const child = right < last && heapBefore(
        nodes[right], fs[right], hs[right], nodes[left], fs[left], hs[left],
      ) ? right : left;
      if (!heapBefore(nodes[child], fs[child], hs[child], node, f, h)) break;
      nodes[at] = nodes[child];
      fs[at] = fs[child];
      hs[at] = hs[child];
      at = child;
    }
    nodes[at] = node;
    fs[at] = f;
    hs[at] = h;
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
const pathCache = new WeakMap<NavGrid, Map<number, Point[] | undefined>>();

/** Its own copy, because the caller shifts waypoints off the front as it walks. */
function copyPath(path: Point[] | undefined): Point[] | undefined {
  if (!path) return undefined;
  const len = path.length;
  const out = new Array<Point>(len);
  for (let i = 0; i < len; i++) {
    const p = path[i];
    out[i] = { x: p.x, y: p.y };
  }
  return out;
}

export function findPath(grid: NavGrid, from: Point, to: Point): Point[] | undefined {
  const goalTile = nearestFreeTile(grid, to);
  if (!goalTile) return undefined;
  const startTile = nearestFreeTile(grid, from);
  if (!startTile) return undefined;
  let cache = pathCache.get(grid);
  if (!cache) { cache = new Map(); pathCache.set(grid, cache); }
  const width = grid.width;
  const size = width * grid.height;
  const key = (startTile.y * width + startTile.x) * size + (goalTile.y * width + goalTile.x);
  if (cache.has(key)) return copyPath(cache.get(key));
  const path = searchPath(grid, startTile, goalTile);
  if (cache.size >= 4096) cache.clear();
  cache.set(key, path);
  return copyPath(path);
}

const rangePathCache = new WeakMap<NavGrid, Map<string, Point[] | undefined>>();

/**
 * Multi-goal 8-connected A* from `from` to the nearest reachable unblocked tile
 * within `maxRange` of `destination` (#370). Used as a fallback when the single
 * tile chosen by `nearestFreeTile(grid, destination)` is an enclosed pocket
 * while another face of the target (e.g. a drop-off TC) is accessible.
 */
export function findPathWithinRange(
  grid: NavGrid,
  from: Point,
  destination: Point,
  maxRange: number,
): Point[] | undefined {
  const startTile = nearestFreeTile(grid, from);
  if (!startTile) return undefined;
  const startIndex = index(grid, startTile.x, startTile.y);
  let cache = rangePathCache.get(grid);
  if (!cache) { cache = new Map(); rangePathCache.set(grid, cache); }
  const key = `${startTile.x},${startTile.y}|${Math.round(destination.x * 10)},${Math.round(destination.y * 10)}|${Math.round(maxRange * 10)}`;
  if (cache.has(key)) return copyPath(cache.get(key));

  const r = Math.ceil(maxRange);
  const minX = Math.max(0, Math.floor(destination.x - r));
  const maxX = Math.min(grid.width - 1, Math.floor(destination.x + r));
  const minY = Math.max(0, Math.floor(destination.y - r));
  const maxY = Math.min(grid.height - 1, Math.floor(destination.y + r));
  const goals = new Set<number>();
  for (let y = minY; y <= maxY; y++) {
    for (let x = minX; x <= maxX; x++) {
      if (isBlocked(grid, x, y)) continue;
      if (Math.hypot(x + 0.5 - destination.x, y + 0.5 - destination.y) <= maxRange) {
        goals.add(index(grid, x, y));
      }
    }
  }
  if (!goals.size || goals.has(startIndex)) {
    cache.set(key, undefined);
    return undefined;
  }

  const width = grid.width;
  const size = width * grid.height;
  const scratch = prepareSearch(size);
  const { gScore, parent, seen, closed, stamp } = scratch;
  const open = searchHeap;
  open.clear();
  const heuristic = (i: number) => {
    const iy = (i / width) | 0;
    const ix = i - iy * width;
    const dx = Math.abs(ix + 0.5 - destination.x);
    const dy = Math.abs(iy + 0.5 - destination.y);
    return Math.max(0, Math.hypot(dx, dy) - maxRange);
  };

  seen[startIndex] = stamp;
  gScore[startIndex] = 0;
  parent[startIndex] = -1;
  const startH = heuristic(startIndex);
  open.push(startIndex, startH, startH);

  let reached = -1;
  while (open.size) {
    const current = open.pop();
    if (goals.has(current)) { reached = current; break; }
    if (closed[current] === stamp) continue;
    closed[current] = stamp;
    const cy = (current / width) | 0;
    const cx = current - cy * width;
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        if (dx === 0 && dy === 0) continue;
        const nx = cx + dx;
        const ny = cy + dy;
        if (isBlocked(grid, nx, ny)) continue;
        if (dx !== 0 && dy !== 0 && (isBlocked(grid, cx + dx, cy) || isBlocked(grid, cx, cy + dy))) continue;
        const neighbor = ny * width + nx;
        if (closed[neighbor] === stamp) continue;
        const cost = gScore[current] + (dx !== 0 && dy !== 0 ? SQRT2 : 1);
        const prevG = seen[neighbor] === stamp ? gScore[neighbor] : Infinity;
        if (cost < prevG - 1e-9) {
          seen[neighbor] = stamp;
          gScore[neighbor] = cost;
          parent[neighbor] = current;
          const h = heuristic(neighbor);
          open.push(neighbor, cost + h, h);
        }
      }
    }
  }

  let path: Point[] | undefined;
  if (reached !== -1) {
    const tiles: number[] = [];
    for (let node = reached; node !== -1; node = parent[node]) tiles.push(node);
    tiles.reverse();
    path = tiles.map(node => ({
      x: (node % width) + 0.5,
      y: ((node / width) | 0) + 0.5,
    }));
    if (path.length > 1) path.shift();
  }
  if (cache.size >= 2048) cache.clear();
  cache.set(key, path);
  return copyPath(path);
}

interface SearchWorkspace {
  gScore: Float64Array;
  parent: Int32Array;
  seen: Uint32Array;
  closed: Uint32Array;
  stamp: number;
}

// Searches are synchronous and return independent waypoint objects. One
// workspace per JS realm can therefore serve every grid/match; retaining only
// the largest capacity bounds storage when matches alternate map sizes (#166),
// and generation stamps avoid per-search clearing loops across large frontiers.
let workspace: SearchWorkspace | undefined;
function prepareSearch(size: number): SearchWorkspace {
  if (!workspace || workspace.gScore.length < size) {
    workspace = {
      gScore: new Float64Array(size),
      parent: new Int32Array(size),
      seen: new Uint32Array(size),
      closed: new Uint32Array(size),
      stamp: 1,
    };
  } else {
    const next = (workspace.stamp + 1) >>> 0;
    if (next === 0) {
      workspace.seen.fill(0);
      workspace.closed.fill(0);
      workspace.stamp = 1;
    } else {
      workspace.stamp = next;
    }
  }
  return workspace;
}

function searchPath(grid: NavGrid, startTile: Point, goal: Point): Point[] | undefined {
  const width = grid.width;
  const height = grid.height;
  const size = width * height;
  const blocked = grid.blocked;
  const scratch = prepareSearch(size);
  const { gScore, parent, seen, closed, stamp } = scratch;
  const startX = startTile.x;
  const startY = startTile.y;
  const goalX = goal.x;
  const goalY = goal.y;
  const startIndex = startY * width + startX;
  const goalIndex = goalY * width + goalX;

  const sdx = startX >= goalX ? startX - goalX : goalX - startX;
  const sdy = startY >= goalY ? startY - goalY : goalY - startY;
  const startH = sdx >= sdy ? sdx + OCTILE_DIAG * sdy : sdy + OCTILE_DIAG * sdx;

  // The open list is a binary heap ordered by the same total order the search
  // has always used: f, then h, then tile index. No two entries compare equal
  // unless they are the same tile, so the node it pops is exactly the one a
  // linear scan of the whole list would have found — which is what this used
  // to do, and what made the search quadratic in the size of its own frontier.
  // On a 32x18 board nobody could tell; on 120x120 one villager looking for a
  // way into a wood could cost a whole tick.
  const open = searchHeap;
  open.clear();
  seen[startIndex] = stamp;
  gScore[startIndex] = 0;
  parent[startIndex] = -1;
  open.push(startIndex, startH, startH);
  // The best the search actually reached, in case the goal is walled off.
  let closest = startIndex;
  let closestH = startH;

  while (open.size) {
    const current = open.pop();
    if (current === goalIndex) break;
    if (closed[current] === stamp) continue;
    closed[current] = stamp;
    const currentH = open.poppedH;
    if (currentH < closestH - 1e-9 || (Math.abs(currentH - closestH) <= 1e-9 && current < closest)) {
      closest = current;
      closestH = currentH;
    }

    const cy = (current / width) | 0;
    const cx = current - cy * width;
    const bN = cy === 0 || blocked[current - width] === 1;
    const bS = cy + 1 >= height || blocked[current + width] === 1;
    const bW = cx === 0 || blocked[current - 1] === 1;
    const bE = cx + 1 >= width || blocked[current + 1] === 1;
    const baseG = gScore[current];
    const orthoCost = baseG + 1;
    const diagCost = baseG + SQRT2;

    // 1. NW (-1, -1)
    if (!bN && !bW) {
      const neighbor = current - width - 1;
      if (blocked[neighbor] === 0 && closed[neighbor] !== stamp) {
        const prevG = seen[neighbor] === stamp ? gScore[neighbor] : Infinity;
        if (diagCost < prevG - 1e-9) {
          seen[neighbor] = stamp;
          gScore[neighbor] = diagCost;
          parent[neighbor] = current;
          const dx = Math.abs(cx - 1 - goalX);
          const dy = Math.abs(cy - 1 - goalY);
          const h = dx >= dy ? dx + OCTILE_DIAG * dy : dy + OCTILE_DIAG * dx;
          open.push(neighbor, diagCost + h, h);
        }
      }
    }
    // 2. N (0, -1)
    if (!bN) {
      const neighbor = current - width;
      if (closed[neighbor] !== stamp) {
        const prevG = seen[neighbor] === stamp ? gScore[neighbor] : Infinity;
        if (orthoCost < prevG - 1e-9) {
          seen[neighbor] = stamp;
          gScore[neighbor] = orthoCost;
          parent[neighbor] = current;
          const dx = Math.abs(cx - goalX);
          const dy = Math.abs(cy - 1 - goalY);
          const h = dx >= dy ? dx + OCTILE_DIAG * dy : dy + OCTILE_DIAG * dx;
          open.push(neighbor, orthoCost + h, h);
        }
      }
    }
    // 3. NE (+1, -1)
    if (!bN && !bE) {
      const neighbor = current - width + 1;
      if (blocked[neighbor] === 0 && closed[neighbor] !== stamp) {
        const prevG = seen[neighbor] === stamp ? gScore[neighbor] : Infinity;
        if (diagCost < prevG - 1e-9) {
          seen[neighbor] = stamp;
          gScore[neighbor] = diagCost;
          parent[neighbor] = current;
          const dx = Math.abs(cx + 1 - goalX);
          const dy = Math.abs(cy - 1 - goalY);
          const h = dx >= dy ? dx + OCTILE_DIAG * dy : dy + OCTILE_DIAG * dx;
          open.push(neighbor, diagCost + h, h);
        }
      }
    }
    // 4. W (-1, 0)
    if (!bW) {
      const neighbor = current - 1;
      if (closed[neighbor] !== stamp) {
        const prevG = seen[neighbor] === stamp ? gScore[neighbor] : Infinity;
        if (orthoCost < prevG - 1e-9) {
          seen[neighbor] = stamp;
          gScore[neighbor] = orthoCost;
          parent[neighbor] = current;
          const dx = Math.abs(cx - 1 - goalX);
          const dy = Math.abs(cy - goalY);
          const h = dx >= dy ? dx + OCTILE_DIAG * dy : dy + OCTILE_DIAG * dx;
          open.push(neighbor, orthoCost + h, h);
        }
      }
    }
    // 5. E (+1, 0)
    if (!bE) {
      const neighbor = current + 1;
      if (closed[neighbor] !== stamp) {
        const prevG = seen[neighbor] === stamp ? gScore[neighbor] : Infinity;
        if (orthoCost < prevG - 1e-9) {
          seen[neighbor] = stamp;
          gScore[neighbor] = orthoCost;
          parent[neighbor] = current;
          const dx = Math.abs(cx + 1 - goalX);
          const dy = Math.abs(cy - goalY);
          const h = dx >= dy ? dx + OCTILE_DIAG * dy : dy + OCTILE_DIAG * dx;
          open.push(neighbor, orthoCost + h, h);
        }
      }
    }
    // 6. SW (-1, +1)
    if (!bS && !bW) {
      const neighbor = current + width - 1;
      if (blocked[neighbor] === 0 && closed[neighbor] !== stamp) {
        const prevG = seen[neighbor] === stamp ? gScore[neighbor] : Infinity;
        if (diagCost < prevG - 1e-9) {
          seen[neighbor] = stamp;
          gScore[neighbor] = diagCost;
          parent[neighbor] = current;
          const dx = Math.abs(cx - 1 - goalX);
          const dy = Math.abs(cy + 1 - goalY);
          const h = dx >= dy ? dx + OCTILE_DIAG * dy : dy + OCTILE_DIAG * dx;
          open.push(neighbor, diagCost + h, h);
        }
      }
    }
    // 7. S (0, +1)
    if (!bS) {
      const neighbor = current + width;
      if (closed[neighbor] !== stamp) {
        const prevG = seen[neighbor] === stamp ? gScore[neighbor] : Infinity;
        if (orthoCost < prevG - 1e-9) {
          seen[neighbor] = stamp;
          gScore[neighbor] = orthoCost;
          parent[neighbor] = current;
          const dx = Math.abs(cx - goalX);
          const dy = Math.abs(cy + 1 - goalY);
          const h = dx >= dy ? dx + OCTILE_DIAG * dy : dy + OCTILE_DIAG * dx;
          open.push(neighbor, orthoCost + h, h);
        }
      }
    }
    // 8. SE (+1, +1)
    if (!bS && !bE) {
      const neighbor = current + width + 1;
      if (blocked[neighbor] === 0 && closed[neighbor] !== stamp) {
        const prevG = seen[neighbor] === stamp ? gScore[neighbor] : Infinity;
        if (diagCost < prevG - 1e-9) {
          seen[neighbor] = stamp;
          gScore[neighbor] = diagCost;
          parent[neighbor] = current;
          const dx = Math.abs(cx + 1 - goalX);
          const dy = Math.abs(cy + 1 - goalY);
          const h = dx >= dy ? dx + OCTILE_DIAG * dy : dy + OCTILE_DIAG * dx;
          open.push(neighbor, diagCost + h, h);
        }
      }
    }
  }

  const reached = seen[goalIndex] === stamp ? goalIndex : closest;
  if (reached === startIndex) return undefined;
  let count = 0;
  for (let node = reached; node !== -1; node = parent[node]) count++;
  // Walk from the exact current position; drop the start-tile center.
  const waypoints = new Array<Point>(count - 1);
  for (let node = reached, idx = count - 2; idx >= 0; node = parent[node], idx--) {
    const ny = (node / width) | 0;
    waypoints[idx] = { x: (node - ny * width) + 0.5, y: ny + 0.5 };
  }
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

const GOLDEN_ANGLE = 2.399963229728653;
const MAX_CACHED_PHASE_ID = 262144;
let phaseCosTable = new Float64Array(4096);
let phaseSinTable = new Float64Array(4096);
let phaseReadyTable = new Uint8Array(4096);

function ensurePhase(id: number): void {
  if (id >= phaseReadyTable.length) {
    let cap = phaseReadyTable.length * 2;
    while (cap <= id) cap *= 2;
    const nextCos = new Float64Array(cap); nextCos.set(phaseCosTable); phaseCosTable = nextCos;
    const nextSin = new Float64Array(cap); nextSin.set(phaseSinTable); phaseSinTable = nextSin;
    const nextReady = new Uint8Array(cap); nextReady.set(phaseReadyTable); phaseReadyTable = nextReady;
  }
  const phase = id * GOLDEN_ANGLE;
  phaseCosTable[id] = Math.cos(phase);
  phaseSinTable[id] = Math.sin(phase);
  phaseReadyTable[id] = 1;
}

function unitPhaseCos(id: number): number {
  if (id >= 0 && id < MAX_CACHED_PHASE_ID && (id | 0) === id) {
    if (!phaseReadyTable[id]) ensurePhase(id);
    return phaseCosTable[id];
  }
  return Math.cos(id * GOLDEN_ANGLE);
}

function unitPhaseSin(id: number): number {
  if (id >= 0 && id < MAX_CACHED_PHASE_ID && (id | 0) === id) {
    if (!phaseReadyTable[id]) ensurePhase(id);
    return phaseSinTable[id];
  }
  return Math.sin(id * GOLDEN_ANGLE);
}

/** Check whether `unit` is still in `entities`, probing the tail and starter
 * slots before scanning tens of thousands of middle forest entities. */
function entityStillPresent(entities: Entity[], unit: Entity): boolean {
  const len = entities.length;
  const tailFloor = len > 512 ? len - 512 : 0;
  for (let i = len - 1; i >= tailFloor; i--) {
    if (entities[i] === unit) return true;
  }
  const headCeil = tailFloor < 64 ? tailFloor : 64;
  for (let i = 0; i < headCeil; i++) {
    if (entities[i] === unit) return true;
  }
  for (let i = headCeil; i < tailFloor; i++) {
    if (entities[i] === unit) return true;
  }
  return false;
}

type UnitGrid = NavGrid | ((entity: Entity) => NavGrid);
type StepStart = Point & { activity?: Entity['activity'] };

/** Rotate `(px, py)` around `from` at its existing radius `<= step` so the
 * separation chord from `proposed` never exceeds `step` (#371, #381). */
function clampSeparationArc(from: Point, proposed: Point, px: number, py: number, step: number): Point {
  const sep = Math.hypot(px - proposed.x, py - proposed.y);
  if (sep <= step) return { x: px, y: py };
  const dx = proposed.x - from.x, dy = proposed.y - from.y;
  const ox = px - from.x, oy = py - from.y;
  const d0 = Math.hypot(dx, dy), r1 = Math.hypot(ox, oy);
  if (d0 <= 1e-12 || r1 <= 1e-12) return { x: px, y: py };
  const cap = step * (1 - 1e-12);
  const cos = Math.max(-1, Math.min(1, (d0 * d0 + r1 * r1 - cap * cap) / (2 * d0 * r1)));
  const sin = Math.sqrt(Math.max(0, 1 - cos * cos)) * (dx * oy - dy * ox < 0 ? -1 : 1);
  const ux = dx / d0, uy = dy / d0;
  return {
    x: from.x + (ux * cos - uy * sin) * r1,
    y: from.y + (ux * sin + uy * cos) * r1,
  };
}

const isTaskWorking = (activity: Entity['activity']): boolean =>
  activity === 'building' || activity === 'repairing' || activity === 'healing' || activity === 'converting';

function orderTargetId(order: Entity['order']): number | undefined {
  switch (order.kind) {
    case 'relic':
    case 'gather':
    case 'build':
    case 'attack':
    case 'trade':
    case 'heal':
    case 'convert':
    case 'repair':
    case 'drop':
    case 'garrison':
    case 'cross-wall':
      return order.targetId;
    case 'attack-move':
    case 'patrol':
      return order.engageTargetId;
    default:
      return undefined;
  }
}

/** True when `obstacle` sits on or inside the arrival pile of `mover`'s plain
 * move destination, so `mover` must close to finish its move order rather than
 * orbiting an already-parked neighbour forever. */
function obstacleAtMoveGoal(state: GameState, mover: Entity, obstacle: Entity, contact: number): boolean {
  if (mover.order.kind !== 'move') return false;
  const goal = mover.order.target;
  const ogx = obstacle.position.x - goal.x, ogy = obstacle.position.y - goal.y;
  const ogSq = ogx * ogx + ogy * ogy;
  const direct = contact + 0.05;
  if (ogSq <= direct * direct) return true;
  if (obstacle.order.kind === 'idle' && obstacle.activity === 'idle'
    && sameSide(state, mover.owner, obstacle.owner) && ogSq <= 0.75 * 0.75) {
    const mgx = mover.position.x - goal.x, mgy = mover.position.y - goal.y;
    if (mgx * mgx + mgy * mgy <= 1.15 * 1.15) return true;
  }
  return false;
}

const AVOID_COS60 = 0.501;
const AVOID_SIN60 = Math.sqrt(1 - AVOID_COS60 * AVOID_COS60);
const AVOID_COS30 = 0.8660254037844386;
const AVOID_SIN30 = 0.5;
// Steep 75 deg slow-slide inside the exact step/chord intersection lens:
// |(0.12, 0.46) - (1, 0)| = 0.993 < 1 and |(0.12, 0.46)| = 0.475 < 1.
const AVOID_STEEP_FWD = 0.12;
const AVOID_STEEP_LAT = 0.46;
const AVOID_OBS_PAD = 0.08;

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
  const solidPileIds = solidPiles.length ? solidPileIdsFor(state) : undefined;
  const includeTrees = (state.solidResourceVersion ?? 0) >= 2;
  // v20 motion: co-mining/foraging/chopping co-travellers whose discs overlap
  // past half the contact distance are stacked on top of each other (#365,
  // #413), not brushing past. The quarter-stride contribution let a
  // gold-disc rim funnel hold two co-miners at 0.158 tiles for over a
  // second, where native DE keeps >= 0.2968 tiles between moving
  // villagers (#349 telemetry). Such a pair now unstacks by yielding from
  // its proposed walking endpoint (#371 discipline: never more than one
  // walking step of separation, never more than one stride of net
  // displacement). Formats through 19 keep their recorded steering
  // byte-identically; non-gatherer traffic keeps brushing past as before.
  const severeUnstack = !!state.controlFeelVersion && (state.solidResourceVersion ?? 0) >= 2;
  // #439 Steam DE collision calibration (v20): include builders, repairers,
  // healers and converters in separation; steer moving units tangentially
  // around stationary allies and Gaia animals (sheep/deer/etc.); and gently
  // pass opposing friendly traffic without deadlocking in narrow corridors.
  const generalAvoidance = severeUnstack;
  const solidGatherer = (unit: Entity): boolean => {
    if (unit.kind !== 'villager') return false;
    const order = unit.order;
    if (order.kind === 'gather' && solidPileIds?.has(order.targetId)) return true;
    const load = unit.carrying?.node;
    return load === 'gold' || load === 'stone' || load === 'berries' || (includeTrees && load === 'tree');
  };
  const refusesSolidPile = (unit: Entity, from: Point, px: number, py: number): boolean =>
    (solidGatherer(unit) || (includeTrees && !violatesSolidPile(solidPiles, from.x, from.y, unit.radius)))
    && violatesSolidPile(solidPiles, px, py, unit.radius);
  interface Walker {
    unit: Entity; from: StepStart; settling: boolean; working: boolean; taskWorking: boolean;
    anchored: boolean; resting: boolean; traveling: boolean; engaged: boolean; evasive: boolean;
    severe: boolean; dx: number; dy: number; left: number; x: number; y: number;
    obsX: number; obsY: number; obsCount: number; obsTieId: number; obsSkipPath: boolean;
    passX: number; passY: number; passSign: number; passCount: number; passNeedSin: number;
  }
  const arrivingAtSolidSlot = (unit: Entity): boolean => {
    if (!solidGatherer(unit) || !unit.pathGoal) return false;
    const gdx = unit.position.x - unit.pathGoal.x;
    const gdy = unit.position.y - unit.pathGoal.y;
    return gdx * gdx + gdy * gdy <= 0.45 * 0.45;
  };
  const walkers: Walker[] = [];
  for (let i = 0; i < units.length; i++) {
    const unit = units[i], from = starts[i];
    if (unit.dead || unit.unpacked || unit.packingTicks !== undefined) continue;
    const engaged = meleeSpacing && unit.activity === 'attacking';
    const taskWorking = generalAvoidance && isTaskWorking(unit.activity);
    const waitingIdle = generalAvoidance && !engaged && !taskWorking
      && unit.activity === 'idle' && unit.order.kind !== 'idle';
    const settling = (unit.order.kind === 'idle' && unit.activity === 'idle')
      || unit.activity === 'gathering' || taskWorking;
    const traveling = isTraveling(unit);
    if (!settling && !traveling && !engaged && !waitingIdle) continue;
    const dx = unit.position.x - from.x, dy = unit.position.y - from.y;
    if (!settling && !engaged && !waitingIdle && !dx && !dy) continue;
    if (settling && (dx || dy)) {
      // A final short step still walks. Boarding is a transfer, not a step.
      if (!entityStillPresent(state.entities, unit)) continue;
      unit.activity = 'moving';
    }
    const working = unit.activity === 'gathering';
    // Allow arriving gatherers to finish spreading out, but never restart
    // travel for a worker at rest or keep pushing a loaded worker out of
    // reach. Their discs still give incoming workers something to steer by.
    const resting = holdGround && settling && !taskWorking && !dx && !dy && !isTraveling(from);
    const anchored = (holdGround && working && (resting || !!unit.carrying)) || engaged || waitingIdle;
    walkers.push({
      unit, from, settling, working, taskWorking, anchored, resting, traveling, engaged,
      evasive: false, severe: false, dx, dy, left: unit.position.x - unit.radius, x: 0, y: 0,
      obsX: 0, obsY: 0, obsCount: 0, obsTieId: 0, obsSkipPath: false,
      passX: 0, passY: 0, passSign: 0, passCount: 0, passNeedSin: 0,
    });
  }
  // Sweep the proposed discs; distant pairs don't need a contact test.
  walkers.sort((a, b) => a.left - b.left || a.unit.id - b.unit.id);
  const sweepPad = generalAvoidance ? AVOID_OBS_PAD : 0;
  for (let i = 0; i < walkers.length; i++) {
    const a = walkers[i], right = a.unit.position.x + a.unit.radius + sweepPad;
    for (let j = i + 1; j < walkers.length; j++) {
      const b = walkers[j];
      if (b.left >= right) break;
      // v18: an engaged allied strike anchors its ground while incoming
      // same-side walkers steer around it instead of stacking on the target.
      const anchoredPair = a.engaged || b.engaged;
      let solo: Walker | undefined;
      let pairMode: 'legacy' | 'obs' | 'pass' | 'task' = 'legacy';
      if (anchoredPair) {
        if (a.engaged && b.engaged) continue;
        const other = a.engaged ? b : a;
        if (!other.traveling || !sameSide(state, a.unit.owner, b.unit.owner)) continue;
        solo = other;
      } else if (generalAvoidance && (a.traveling !== b.traveling)) {
        // #439(b1/b2): moving unit passing a stationary ally or Gaia unit.
        const mover = a.traveling ? a : b;
        const obs = a.traveling ? b : a;
        if (!sameSide(state, mover.unit.owner, obs.unit.owner) && obs.unit.owner !== 0) continue;
        if (orderTargetId(mover.unit.order) === obs.unit.id) continue;
        if (obstacleAtMoveGoal(state, mover.unit, obs.unit, a.unit.radius + b.unit.radius)) continue;
        // A solid gatherer navigating a tight resource cluster beside a
        // stationary co-gatherer already respects solidWorkSlot / solidWorkLegal
        // spacing; avoid deflecting it off the cluster rim or drop-off path.
        if (obs.working && solidGatherer(mover.unit) && solidGatherer(obs.unit)) continue;
        solo = mover;
        pairMode = 'obs';
      } else if (generalAvoidance && a.traveling && b.traveling
        && (a.dx * b.dx + a.dy * b.dy <= 0)) {
        // Friendly opposing/crossing traffic, or a mover passing a moving Gaia animal.
        const friendly = sameSide(state, a.unit.owner, b.unit.owner);
        const aGaia = a.unit.owner === 0, bGaia = b.unit.owner === 0;
        if (!friendly && !aGaia && !bGaia) continue;
        if (orderTargetId(a.unit.order) === b.unit.id || orderTargetId(b.unit.order) === a.unit.id) continue;
        if (friendly && (arrivingAtSolidSlot(a.unit) || arrivingAtSolidSlot(b.unit))) continue;
        if (friendly && solidGatherer(a.unit) && solidGatherer(b.unit)) {
          // Two solid gatherers curving around the same resource cluster at ~90 deg
          // are not counter-flowing traffic; only sidestep genuinely opposing paths.
          const lenA = Math.hypot(a.dx, a.dy), lenB = Math.hypot(b.dx, b.dy);
          if (a.dx * b.dx + a.dy * b.dy > -0.25 * lenA * lenB) continue;
        }
        if (!friendly) {
          if (aGaia && bGaia) continue;
          solo = aGaia ? b : a;
        }
        pairMode = 'pass';
      } else if (generalAvoidance && (a.taskWorking || b.taskWorking)) {
        // #439(a): co-builders/repairers/healers/converters separating around
        // their work site, and clearing stationary neighbours / Gaia sheep.
        if (a.taskWorking && b.taskWorking) {
          // Always resolve co-worker pairs mutually so already-arrived builders
          // sitting near maxReach yield inward/tangentially when another
          // builder arrives rather than pinning newcomers at the outer rim.
          pairMode = 'task';
        } else {
          const worker = a.taskWorking ? a : b;
          const other = a.taskWorking ? b : a;
          if (!sameSide(state, worker.unit.owner, other.unit.owner) && other.unit.owner !== 0) continue;
          if (orderTargetId(worker.unit.order) === other.unit.id) continue;
          // Gaia animals and anchored gatherers stay put while the builder adjusts.
          if (other.unit.owner === 0 || other.working || other.anchored) {
            solo = worker;
          } else if (!isTraveling(worker.from) && isTraveling(other.from)) {
            solo = other;
          } else {
            solo = worker;
          }
          pairMode = 'task';
        }
      } else {
        // Only steer co-travellers. Crossing traffic and an enemy chasing
        // a moving target must still be able to close to weapon contact.
        if (a.settling !== b.settling || (holdGround && a.working !== b.working) || (!a.settling
          && (!sameSide(state, a.unit.owner, b.unit.owner) || a.dx * b.dx + a.dy * b.dy <= 0))) continue;
      }
      const dx = b.unit.position.x - a.unit.position.x;
      const dy = b.unit.position.y - a.unit.position.y;
      const contact = a.unit.radius + b.unit.radius;
      const effContact = pairMode === 'obs' ? contact + AVOID_OBS_PAD : contact;
      const squared = dx * dx + dy * dy;
      if (squared >= effContact * effContact) continue;
      const gap = effContact - Math.sqrt(squared);
      if (gap < (solo ? 1e-5 : 2e-5)) continue;
      // Retain the #83 symmetry breaker, without choosing a fixed axis.
      const bias = 1e-6;
      const idA = a.unit.id;
      const idB = b.unit.id;
      const nx = dx + (unitPhaseCos(idB) - unitPhaseCos(idA)) * bias;
      const ny = dy + (unitPhaseSin(idB) - unitPhaseSin(idA)) * bias;
      const normal = Math.hypot(nx, ny) || 1;
      if (pairMode === 'obs') {
        const mover = solo!;
        const obs = mover === a ? b : a;
        // If a plain move-ordered unit started this tick already adjacent to an
        // idle stationary neighbour and its ordered step strictly increases
        // separation (perpendicular or moving away), let it depart cleanly
        // along its ordered heading without a sideways deflection kick.
        if (mover.unit.order.kind === 'move' && !obs.taskWorking && !obs.working) {
          const toObsX = obs.unit.position.x - mover.from.x;
          const toObsY = obs.unit.position.y - mover.from.y;
          const fromDistSq = toObsX * toObsX + toObsY * toObsY;
          const departFloor = contact * 0.85;
          if (fromDistSq >= departFloor * departFloor && fromDistSq < contact * contact
            && squared > fromDistSq && toObsX * mover.dx + toObsY * mover.dy <= 0) {
            continue;
          }
        }
        const sign = mover === a ? -1 : 1;
        const scale = gap / normal;
        mover.obsX += sign * nx * scale;
        mover.obsY += sign * ny * scale;
        mover.obsCount++;
        mover.obsTieId ^= obs.unit.id;
        // If this stationary unit sits on top of mover's next intermediate A*
        // tile-center waypoint, mark it so mover skips straight to path[1]
        // instead of diving back into obs just to tag the obstructed center.
        const wp0 = mover.unit.path && mover.unit.path.length > 1 ? mover.unit.path[0] : undefined;
        if (wp0) {
          const wdx = obs.unit.position.x - wp0.x, wdy = obs.unit.position.y - wp0.y;
          const cover = contact + 0.15;
          if (wdx * wdx + wdy * wdy <= cover * cover) mover.obsSkipPath = true;
        }
        continue;
      }
      if (pairMode === 'pass') {
        const bothSolidGath = solidGatherer(a.unit) && solidGatherer(b.unit);
        let latNeed = 0;
        let steerX = nx / normal, steerY = ny / normal; // a -> b
        if (bothSolidGath) {
          // Velocity-obstacle (CPA) check for counter-flowing solid-gatherer
          // streams: skip once past closest approach or already clearing target
          // lane spacing, and steer away from the predicted CPA vector so
          // off-axis passes keep 94-99% forward speed.
          const rvx = b.dx - a.dx, rvy = b.dy - a.dy;
          const dotRV = dx * rvx + dy * rvy;
          if (dotRV >= 0) continue;
          const rv2 = rvx * rvx + rvy * rvy;
          latNeed = gap * 0.5;
          if (rv2 > 1e-12) {
            const rv = Math.sqrt(rv2);
            const cpa = Math.abs(dx * rvy - dy * rvx) / rv;
            const cpaClear = contact * 0.76;
            if (cpa >= cpaClear) continue;
            const tRaw = -dotRV / rv2;
            const tCpa = Math.max(1, tRaw);
            latNeed = ((cpaClear - cpa) * 0.5) / tCpa;
            const cx = dx + rvx * tRaw, cy = dy + rvy * tRaw;
            const cLen = Math.hypot(cx, cy);
            if (cLen > 1e-5) { steerX = cx / cLen; steerY = cy / cLen; }
          }
        }
        const rx = nx / normal, ry = ny / normal; // points from a to b
        const addPass = (w: Walker, other: Walker, ox: number, oy: number, sx: number, sy: number, share: number) => {
          const wLen = Math.hypot(w.dx, w.dy) || 1;
          const hx = w.dx / wLen, hy = w.dy / wLen;
          const lat = hx * sy - hy * sx;
          const side = bothSolidGath
            ? (Math.abs(lat) > 1e-4 ? (lat > 0 ? 1 : -1) : 1)
            : (Math.abs(lat) > 0.05 ? (lat > 0 ? 1 : -1) : 1);
          w.passX += ox * share;
          w.passY += oy * share;
          w.passSign += side * share;
          w.passCount++;
          if (bothSolidGath) {
            const sinReq = Math.min(1, latNeed / wLen);
            if (sinReq > w.passNeedSin) w.passNeedSin = sinReq;
          }
          const wp0 = w.unit.order.kind === 'move' && other.unit.order.kind === 'move'
            && w.unit.path && w.unit.path.length > 1 ? w.unit.path[0] : undefined;
          if (wp0) {
            const wdx = other.unit.position.x - wp0.x, wdy = other.unit.position.y - wp0.y;
            const cover = contact + 0.15;
            if (wdx * wdx + wdy * wdy <= cover * cover) w.obsSkipPath = true;
          }
        };
        if (solo === a) addPass(a, b, -rx, -ry, -steerX, -steerY, gap);
        else if (solo === b) addPass(b, a, rx, ry, steerX, steerY, gap);
        else {
          addPass(a, b, -rx, -ry, -steerX, -steerY, gap / 2);
          addPass(b, a, rx, ry, steerX, steerY, gap / 2);
        }
        continue;
      }
      if (pairMode === 'task') {
        // Use half-gap damping even for solo task-worker pushes so a worker
        // wedged between a fixed obstacle (sheep/gatherer) and a co-builder
        // converges monotonically instead of bouncing with period 2.
        const scale = (gap / 2) / normal;
        if (solo === a) { a.x -= nx * scale; a.y -= ny * scale; }
        else if (solo === b) { b.x += nx * scale; b.y += ny * scale; }
        else {
          a.x -= nx * scale; a.y -= ny * scale;
          b.x += nx * scale; b.y += ny * scale;
        }
        continue;
      }
      // A pair of solid gatherers overlapped past half the contact
      // distance is bodies stacked on top of each other (#365), not a
      // passing stride: remember it so the commit below makes these
      // co-travellers yield apart in v20 matches. The evasive sidestep
      // already commits at full strength, and non-gatherer traffic keeps
      // the recorded quarter-stride steering.
      if (severeUnstack && !solo && gap + gap > contact
        && solidGatherer(a.unit) && solidGatherer(b.unit)) { a.severe = true; b.severe = true; }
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
  const v20ArcCap = !!state.controlFeelVersion && includeTrees;
  let nonResById: Map<number, Entity> | undefined;
  const findTarget = (id: number): Entity | undefined => {
    if (!nonResById) {
      nonResById = new Map();
      const nonRes = ensureSyncedObstacleCache(state).nonResRefs;
      for (let i = 0, len = nonRes.length; i < len; i++) {
        const e = nonRes[i]!;
        nonResById.set(e.id, e);
      }
    }
    return nonResById.get(id);
  };
  let siteCompleting: Map<number, boolean> | undefined;
  const completesThisTick = (site: Entity): boolean => {
    if (site.buildProgress === undefined) return false;
    if (!siteCompleting) siteCompleting = new Map();
    const cached = siteCompleting.get(site.id);
    if (cached !== undefined) return cached;
    let builders = 0;
    for (let k = 0; k < walkers.length; k++) {
      const o = walkers[k]!;
      if (o.taskWorking && o.unit.order.kind === 'build' && o.unit.order.targetId === site.id) builders++;
    }
    const seconds = buildingRulesFor(state, site.owner, site.kind as BuildingKind).buildSeconds;
    const delta = builders > 0 && seconds > 0 ? TICK_SECONDS * (builders + 2) / (3 * seconds) : 0;
    const done = site.buildProgress + delta >= 1 - 1e-12;
    siteCompleting.set(site.id, done);
    return done;
  };
  const sidePenalty = (wIdx: number, px: number, py: number, mover: Entity, g: NavGrid): number => {
    let penalty = 0;
    if (isBlocked(g, Math.floor(px), Math.floor(py))) penalty += 1.5;
    for (let k = wIdx - 1; k >= 0; k--) {
      const o = walkers[k]!;
      if (px - (o.unit.position.x + o.unit.radius) > 1.3) break;
      if (o.traveling) continue;
      if (!sameSide(state, mover.owner, o.unit.owner) && o.unit.owner !== 0) continue;
      const d = Math.hypot(px - o.unit.position.x, py - o.unit.position.y);
      const margin = mover.radius + o.unit.radius + 0.65;
      if (d < margin) penalty += margin - d;
    }
    for (let k = wIdx + 1; k < walkers.length; k++) {
      const o = walkers[k]!;
      if (o.left - px > 1.3) break;
      if (o.traveling) continue;
      if (!sameSide(state, mover.owner, o.unit.owner) && o.unit.owner !== 0) continue;
      const d = Math.hypot(px - o.unit.position.x, py - o.unit.position.y);
      const margin = mover.radius + o.unit.radius + 0.65;
      if (d < margin) penalty += margin - d;
    }
    return penalty;
  };
  for (let wi = 0; wi < walkers.length; wi++) {
    const w = walkers[wi]!;
    const {
      unit, from, settling, taskWorking, anchored, resting, engaged, evasive, severe,
      dx, dy, x, y, obsX, obsY, obsCount, obsTieId, obsSkipPath, passX, passY, passSign, passCount, passNeedSin,
    } = w;
    if (anchored || (!x && !y && !obsCount && !passCount)) continue;
    const walked = Math.hypot(dx, dy);
    const step = settling
      ? (v20ArcCap ? Math.max(unitRulesForEntity(state, unit).speed * TICK_SECONDS, walked)
        : unitRulesForEntity(state, unit).speed * TICK_SECONDS)
      : walked;
    if (!step) continue;
    if (taskWorking) {
      // #439(a): spread co-builders/repairers/healers/converters cleanly to
      // full disc contact without pushing them out of work reach or into walls.
      // Hysteresis prevents sub-millitile Zeno micro-nudges from flickering a
      // settled worker between build and walk poses: a worker already settled
      // wakes only for meaningful overlap (>= 0.004t push), while an actively
      // spreading worker finishes cleanly down to < 0.0015t (~0.397t spacing).
      const pushLen = Math.hypot(x, y);
      const minPush = isTraveling(from) ? 1.5e-3 : 4e-3;
      if (pushLen < minPush) continue;
      const targetId = orderTargetId(unit.order);
      const target = targetId !== undefined ? findTarget(targetId) : undefined;
      if (!target || target.dead) continue;
      // Do not flip `activity` from `building` to `moving` on the exact tick a
      // foundation completes, or post-separation farm-claim and #79/#430
      // `workAfterBuilding()` handoffs will skip participating builders.
      if (unit.order.kind === 'build' && completesThisTick(target)) continue;
      const tx0 = target.position.x, ty0 = target.position.y;
      const rFrom = Math.hypot(from.x - tx0, from.y - ty0);
      const orderKind = unit.order.kind;
      const maxReach = orderKind === 'build' || orderKind === 'repair'
        ? unit.radius + target.radius + 0.4 - 1e-4
        : orderKind === 'heal'
          ? Math.max(rFrom, unit.radius + target.radius + (unitRulesForEntity(state, unit).heal?.range ?? 0) + target.radius - 1e-4)
          : rFrom; // converting: never increase distance beyond current in-range distance
      const g = typeof grid === 'function' ? grid(unit) : grid;
      const fromTx = Math.floor(from.x), fromTy = Math.floor(from.y);
      const validTaskPos = (cx: number, cy: number): boolean => {
        if (Math.hypot(cx - from.x, cy - from.y) > step + 1e-9) return false;
        if (Math.hypot(cx - tx0, cy - ty0) > maxReach + 1e-9) return false;
        if (refusesSolidPile(unit, from, cx, cy)) return false;
        const gx = Math.floor(cx), gy = Math.floor(cy);
        if ((gx !== fromTx || gy !== fromTy) && isBlocked(g, gx, gy)) return false;
        return true;
      };
      const moveLen = Math.min(step, pushLen);
      let chosenX: number | undefined, chosenY: number | undefined;
      const directX = from.x + (x / pushLen) * moveLen;
      const directY = from.y + (y / pushLen) * moveLen;
      if (validTaskPos(directX, directY)) {
        chosenX = directX; chosenY = directY;
      } else {
        // First try radial projection onto the reach boundary if the direct
        // step only spilled outside maxReach.
        const pdx = directX - tx0, pdy = directY - ty0;
        const pd = Math.hypot(pdx, pdy);
        if (pd > maxReach && pd > 1e-9) {
          let cx = tx0 + pdx * (maxReach / pd);
          let cy = ty0 + pdy * (maxReach / pd);
          const sLen = Math.hypot(cx - from.x, cy - from.y);
          if (sLen > step) {
            cx = from.x + (cx - from.x) * (step / sLen);
            cy = from.y + (cy - from.y) * (step / sLen);
          }
          if (sLen > 1e-4 && validTaskPos(cx, cy)) { chosenX = cx; chosenY = cy; }
        }
        // Otherwise slide tangentially around the foundation/target perimeter.
        if (chosenX === undefined && rFrom > 1e-6) {
          const rx = (from.x - tx0) / rFrom, ry = (from.y - ty0) / rFrom;
          const txv = -ry, tyv = rx;
          const pTan = x * txv + y * tyv;
          const prefSign = Math.abs(pTan) > 1e-5 ? (pTan > 0 ? 1 : -1) : ((unit.id & 1) ? 1 : -1);
          const targetR = Math.min(rFrom, maxReach);
          for (const sign of [prefSign, -prefSign]) {
            let cx = from.x + txv * sign * moveLen;
            let cy = from.y + tyv * sign * moveLen;
            const cd = Math.hypot(cx - tx0, cy - ty0);
            if (cd > targetR && cd > 1e-9) {
              cx = tx0 + (cx - tx0) * (targetR / cd);
              cy = ty0 + (cy - ty0) * (targetR / cd);
            }
            const sLen = Math.hypot(cx - from.x, cy - from.y);
            if (sLen > step) {
              cx = from.x + (cx - from.x) * (step / sLen);
              cy = from.y + (cy - from.y) * (step / sLen);
            }
            if (sLen > 1e-4 && validTaskPos(cx, cy)) { chosenX = cx; chosenY = cy; break; }
            // Also try angling slightly outward along the corner if hugging the footprint edge.
            const ox = txv * sign * 0.8 + rx * 0.6;
            const oy = tyv * sign * 0.8 + ry * 0.6;
            let bx = from.x + ox * moveLen;
            let by = from.y + oy * moveLen;
            const bd = Math.hypot(bx - tx0, by - ty0);
            if (bd > maxReach && bd > 1e-9) {
              bx = tx0 + (bx - tx0) * (maxReach / bd);
              by = ty0 + (by - ty0) * (maxReach / bd);
            }
            const bLen = Math.hypot(bx - from.x, by - from.y);
            if (bLen > step) {
              bx = from.x + (bx - from.x) * (step / bLen);
              by = from.y + (by - from.y) * (step / bLen);
            }
            if (bLen > 1e-4 && validTaskPos(bx, by)) { chosenX = bx; chosenY = by; break; }
          }
        }
      }
      if (chosenX === undefined || chosenY === undefined) continue;
      const proposed = separationObserver ? { ...unit.position } : undefined;
      unit.position.x = chosenX;
      unit.position.y = chosenY;
      unit.activity = 'moving';
      if (proposed) notifyMotionObserver(separationObserver!, state, {
        entityId: unit.id, from: proposed, to: { x: chosenX, y: chosenY },
      });
      continue;
    }
    if (evasive) {
      // Resolve a contact with an anchored strike from the proposed endpoint,
      // capped to one walking step. This slides around the ally without the
      // forced full-stride jitter that would keep guard-blocking the swing.
      let px = unit.position.x + x, py = unit.position.y + y;
      const ox = px - from.x, oy = py - from.y;
      const length = Math.hypot(ox, oy);
      if (length > step) { px = from.x + ox * step / length; py = from.y + oy * step / length; }
      if (v20ArcCap) {
        ({ x: px, y: py } = clampSeparationArc(from, unit.position, px, py, step));
      }
      // This v18 sidestep commits before ordinary steering's pile guard.
      if (refusesSolidPile(unit, from, px, py)) continue;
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
    if ((obsCount > 0 || passCount > 0) && walked > 1e-12) {
      // #439(b1/b2) & #427 moving-pairs: steer smoothly around stationary
      // units/Gaia and opposing friendly movers while maintaining forward
      // progress and strictly obeying both net-step and separation-chord caps.
      const hx = dx / walked, hy = dy / walked;
      const g = typeof grid === 'function' ? grid(unit) : grid;
      const fromTx = Math.floor(from.x), fromTy = Math.floor(from.y);
      const canStep = (px: number, py: number): boolean => {
        if (refusesSolidPile(unit, from, px, py)) return false;
        const tx = Math.floor(px), ty = Math.floor(py);
        return (tx === fromTx && ty === fromTy) || !isBlocked(g, tx, ty);
      };
      const ox = obsX + passX + x * 0.25;
      const oy = obsY + passY + y * 0.25;
      const olen = Math.hypot(ox, oy);
      let chosenX: number | undefined, chosenY: number | undefined;
      if (olen > 1e-12) {
        const rnX = ox / olen, rnY = oy / olen;
        const dotHO = hx * rnX + hy * rnY;
        const lat = hx * rnY - hy * rnX;
        const isSolidGath = solidGatherer(unit);
        // Exact tangent-plus-recovery deflection angle for stationary obstacles
        // (capped at ~60 deg so the separation chord stays <= `walked <= step`),
        // and exact CPA lateral deflection (`passNeedSin`) for passing movers so
        // off-axis passes keep 94-99% forward speed while head-on passes turn 45 deg.
        const needSin = obsCount === 0 && passNeedSin > 0
          ? passNeedSin
          : Math.max(passNeedSin, Math.max(0, -dotHO + Math.min(1, olen / walked)));
        if (needSin > 1e-4) {
          // Solid gatherers keep full 60 deg avoidance around stationary
          // obstacles (sheep/builders/idle) and cap opposing gatherer passes at
          // 45 deg so dense resource streams keep moving cleanly.
          const maxSin = isSolidGath && obsCount === 0 ? Math.SQRT1_2 : AVOID_SIN60;
          const minCos = isSolidGath && obsCount === 0 ? Math.SQRT1_2 : AVOID_COS60;
          const sinA = Math.min(maxSin, needSin);
          const cosA = Math.sqrt(Math.max(minCos * minCos, 1 - sinA * sinA));
          let prefSign: number;
          if (obsCount > 0) {
            // Never override a clear lateral side (`|lat| >= 0.12`) — turning
            // the opposite way cuts back across the obstacle's center and can
            // sawtooth between adjacent obstacles. Use sidePenalty only to break
            // true near-head-on ties (`|lat| < 0.12`).
            if (Math.abs(lat) >= 0.12) {
              prefSign = lat > 0 ? 1 : -1;
            } else {
              const lx = -hy, ly = hx;
              const aheadX = from.x + hx * 0.4, aheadY = from.y + hy * 0.4;
              const leftPen = sidePenalty(wi, aheadX + lx * 0.55, aheadY + ly * 0.55, unit, g);
              const rightPen = sidePenalty(wi, aheadX - lx * 0.55, aheadY - ly * 0.55, unit, g);
              if (Math.abs(leftPen - rightPen) > 0.05) prefSign = leftPen < rightPen ? 1 : -1;
              else if (Math.abs(lat) > 0.02) prefSign = lat > 0 ? 1 : -1;
              else prefSign = ((unit.id ^ obsTieId) & 1) ? 1 : -1;
            }
          } else {
            prefSign = passSign !== 0 ? (passSign > 0 ? 1 : -1) : 1;
          }
          const tryStepVec = (fwdC: number, latC: number, sign: number): boolean => {
            const px = from.x + (hx * fwdC - hy * sign * latC) * walked;
            const py = from.y + (hy * fwdC + hx * sign * latC) * walked;
            if (!canStep(px, py)) return false;
            chosenX = px; chosenY = py;
            return true;
          };
          const steep = obsCount > 0 && !isSolidGath && dotHO < -0.60 && olen > AVOID_OBS_PAD;
          if (steep) {
            if (!tryStepVec(AVOID_STEEP_FWD, AVOID_STEEP_LAT, prefSign)
              && !tryStepVec(AVOID_STEEP_FWD, AVOID_STEEP_LAT, -prefSign)
              && !tryStepVec(cosA, sinA, prefSign)
              && !tryStepVec(cosA, sinA, -prefSign)
              && !tryStepVec(AVOID_COS30, AVOID_SIN30, prefSign)) {
              tryStepVec(AVOID_COS30, AVOID_SIN30, -prefSign);
            }
          } else if (!tryStepVec(cosA, sinA, prefSign)
            && !tryStepVec(cosA, sinA, -prefSign)
            && (sinA > AVOID_SIN30
              ? !tryStepVec(AVOID_COS30, AVOID_SIN30, prefSign) && !tryStepVec(AVOID_COS30, AVOID_SIN30, -prefSign)
              : true)) {
            // Narrow 1-tile corridor completely blocked on both sides: let the
            // walker finish its unblocked forward step instead of stalling.
          }
        }
      }
      if (chosenX !== undefined && chosenY !== undefined) {
        // Advance past an obstructed intermediate A* tile-center waypoint when
        // path[1] is directly reachable without corner-cutting, so the mover
        // glides past the stationary unit instead of turning back into it.
        if (obsSkipPath && unit.path && unit.path.length > 1) {
          const wp1 = unit.path[1]!;
          const cx0 = Math.floor(chosenX), cy0 = Math.floor(chosenY);
          const cx1 = Math.floor(wp1.x), cy1 = Math.floor(wp1.y);
          if (Math.abs(cx1 - cx0) <= 2 && Math.abs(cy1 - cy0) <= 2
            && !isBlocked(g, cx1, cy1)
            && !isBlocked(g, cx0, cy1) && !isBlocked(g, cx1, cy0)) {
            unit.path.shift();
          }
        }
        const proposed = separationObserver ? { ...unit.position } : undefined;
        unit.position.x = chosenX;
        unit.position.y = chosenY;
        if (proposed) notifyMotionObserver(separationObserver!, state, {
          entityId: unit.id, from: proposed, to: { x: chosenX, y: chosenY },
        });
        continue;
      }
      if (!x && !y) continue;
    }
    // A stacked v20 gatherer unstacks by yielding from its proposed walking
    // endpoint, never by a budget-breaking stride: the correction rides the
    // accumulated push direction, capped both to one walking step of
    // separation from the proposed endpoint and to one stride of net
    // displacement from the tick start (#371), so a solid-disc rim funnel
    // cannot hold the pair overlapped while both keep walking (#365, #413).
    // A push with no room left (a full stride sideways) falls through to
    // the ordinary gentle steering below; settling keeps its own commit.
    if (severeUnstack && severe && !settling) {
      const push = Math.hypot(x, y);
      const stride = unitRulesForEntity(state, unit).speed * TICK_SECONDS;
      if (push > 1e-12 && walked < stride + 1e-12) {
        const ux = x / push, uy = y / push;
        const along = dx * ux + dy * uy;
        const room = Math.max(0, along * along + stride * stride - walked * walked);
        const give = Math.min(push, stride, -along + Math.sqrt(room));
        if (give > 1e-12) {
          const px = unit.position.x + ux * give, py = unit.position.y + uy * give;
          const tx = Math.floor(px), ty = Math.floor(py);
          const blockedTile = (tx !== Math.floor(from.x) || ty !== Math.floor(from.y))
            && isBlocked(typeof grid === 'function' ? grid(unit) : grid, tx, ty);
          if (!blockedTile && !refusesSolidPile(unit, from, px, py)) {
            const proposed = separationObserver ? { ...unit.position } : undefined;
            unit.position.x = px;
            unit.position.y = py;
            if (proposed) notifyMotionObserver(separationObserver!, state, {
              entityId: unit.id, from: proposed, to: { x: px, y: py },
            });
            continue;
          }
        }
      }
    }
    // Turn by at most a quarter-step and lose at most 5% of the stride.
    const weight = settling ? 1 : Math.min(1, step / 4 / Math.hypot(x, y));
    const vx = dx + x * weight, vy = dy + y * weight;
    const length = Math.hypot(vx, vy);
    if (v20ArcCap && settling && !dx && !dy && length < 1e-4) continue;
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
    let px = from.x + vx * scale, py = from.y + vy * scale;
    if (v20ArcCap && settling && (dx || dy)) {
      ({ x: px, y: py } = clampSeparationArc(from, unit.position, px, py, step));
    }
    // Never steer a solid gatherer (or, in v20+, any unit outside a pile) into
    // a pile's stand-off (#413, #381).
    if (refusesSolidPile(unit, from, px, py)) continue;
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
      const idA = a.id;
      const idB = b.id;
      const nx = dx + (unitPhaseCos(idB) - unitPhaseCos(idA)) * 1e-6;
      const ny = dy + (unitPhaseSin(idB) - unitPhaseSin(idA)) * 1e-6;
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
