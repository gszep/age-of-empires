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
export function distance(a: Point, b: Point): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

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
  lastStepTick: number;
  dirty: boolean;
  dirtyFull: boolean;
  dirtyEntities: Entity[];
  version: number;
  entitiesRef: Entity[];
  entitiesLen: number;
  candidates: Entity[];
  candPiles: SolidPile[];
  candPilePos: Int32Array;
  candIdxById: Int32Array;
  candIdxOverflow: Map<number, number>;
  expiredCount: number;
  piles: SolidPile[];
  ids: Set<number>;
}
const solidPileCache = new WeakMap<GameState, CachedSolidPiles>();
const NAV_FULL_RES_SCAN_LIMIT = 512;
const PILE_DENSE_ID_LIMIT = 262144;

export interface PileIndex {
  readonly byId: Map<number, SolidPile>;
  byIdArr?: (SolidPile | undefined)[];
  byIdOverflow?: Map<number, SolidPile>;
  len: number;
  firstRef?: SolidPile;
  midRef?: SolidPile;
  lastRef?: SolidPile;
  ox: number;
  oy: number;
  cols: number;
  rows: number;
  maxRadius: number;
  head?: Int32Array;
  next?: Int32Array;
  px?: Float64Array;
  py?: Float64Array;
  pr?: Float64Array;
}

const pileIndexCache = new WeakMap<SolidPile[], PileIndex>();
/** 1-slot MRU avoiding WeakMap hashing across thousands of solid-pile queries per tick. */
let lastPilesRef: SolidPile[] | undefined;
let lastPileIndex: PileIndex | undefined;

function isPileIndexCurrent(cached: PileIndex, piles: SolidPile[], len: number): boolean {
  if (cached.len !== len) return false;
  if (len > 32 && cached.head === undefined) return false;
  if (len === 0) return true;
  return cached.firstRef === piles[0]
    && cached.midRef === piles[len >> 1]
    && cached.lastRef === piles[len - 1];
}

/** Drop any cached spatial index for a mutable `SolidPile[]` scratch array. */
export function invalidatePileIndex(piles: SolidPile[]): void {
  if (lastPilesRef === piles) {
    lastPilesRef = undefined;
    lastPileIndex = undefined;
  }
  pileIndexCache.delete(piles);
}

function makePileIndexObj(
  piles: SolidPile[],
  byIdArr: (SolidPile | undefined)[] | undefined,
  byIdOverflow: Map<number, SolidPile> | undefined,
  len: number,
  firstRef: SolidPile | undefined,
  midRef: SolidPile | undefined,
  lastRef: SolidPile | undefined,
  ox: number, oy: number, cols: number, rows: number, maxRadius: number,
  head?: Int32Array, next?: Int32Array, px?: Float64Array, py?: Float64Array, pr?: Float64Array,
): PileIndex {
  let materializedMap: Map<number, SolidPile> | undefined;
  return {
    get byId(): Map<number, SolidPile> {
      if (materializedMap === undefined) {
        materializedMap = new Map<number, SolidPile>();
        for (let i = 0; i < len; i++) {
          const p = piles[i];
          if (p !== undefined) materializedMap.set(p.id, p);
        }
      }
      return materializedMap;
    },
    byIdArr, byIdOverflow, len, firstRef, midRef, lastRef, ox, oy, cols, rows, maxRadius, head, next, px, py, pr,
  };
}

export function indexForPiles(piles: SolidPile[]): PileIndex {
  const len = piles.length;
  if (piles === lastPilesRef && lastPileIndex !== undefined && isPileIndexCurrent(lastPileIndex, piles, len)) {
    return lastPileIndex;
  }
  let cached = pileIndexCache.get(piles);
  if (cached && isPileIndexCurrent(cached, piles, len)) {
    lastPilesRef = piles;
    lastPileIndex = cached;
    return cached;
  }
  const firstRef = len > 0 ? piles[0] : undefined;
  const midRef = len > 0 ? piles[len >> 1] : undefined;
  const lastRef = len > 0 ? piles[len - 1] : undefined;
  if (len <= 32) {
    let maxRadius = 0;
    let maxId = -1;
    for (let i = 0; i < len; i++) {
      const pile = piles[i]!;
      if (pile.radius > maxRadius) maxRadius = pile.radius;
      const id = pile.id;
      if (id >= 0 && id < PILE_DENSE_ID_LIMIT && (id | 0) === id && id > maxId) maxId = id;
    }
    const byIdArr = maxId >= 0 ? new Array<SolidPile | undefined>(maxId + 1) : undefined;
    let byIdOverflow: Map<number, SolidPile> | undefined;
    for (let i = 0; i < len; i++) {
      const pile = piles[i]!;
      const id = pile.id;
      if (byIdArr !== undefined && id >= 0 && id < byIdArr.length && (id | 0) === id) byIdArr[id] = pile;
      else (byIdOverflow ??= new Map()).set(id, pile);
    }
    cached = makePileIndexObj(piles, byIdArr, byIdOverflow, len, firstRef, midRef, lastRef, 0, 0, 0, 0, maxRadius);
    pileIndexCache.set(piles, cached);
    lastPilesRef = piles;
    lastPileIndex = cached;
    return cached;
  }
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity, maxRadius = 0, maxId = -1;
  const px = new Float64Array(len);
  const py = new Float64Array(len);
  const pr = new Float64Array(len);
  for (let i = 0; i < len; i++) {
    const pile = piles[i]!;
    const x = pile.x, y = pile.y, r = pile.radius, id = pile.id;
    px[i] = x;
    py[i] = y;
    pr[i] = r;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    if (r > maxRadius) maxRadius = r;
    if (id >= 0 && id < PILE_DENSE_ID_LIMIT && (id | 0) === id && id > maxId) maxId = id;
  }
  const byIdArr = maxId >= 0 ? new Array<SolidPile | undefined>(maxId + 1) : undefined;
  let byIdOverflow: Map<number, SolidPile> | undefined;
  for (let i = 0; i < len; i++) {
    const pile = piles[i]!;
    const id = pile.id;
    if (byIdArr !== undefined && id >= 0 && id < byIdArr.length && (id | 0) === id) byIdArr[id] = pile;
    else (byIdOverflow ??= new Map()).set(id, pile);
  }
  const ox = Math.floor(minX) - 1;
  const oy = Math.floor(minY) - 1;
  const cols = Math.max(1, Math.ceil(maxX) - ox + 2);
  const rows = Math.max(1, Math.ceil(maxY) - oy + 2);
  const head = new Int32Array(cols * rows).fill(-1);
  const next = new Int32Array(len);
  for (let i = 0; i < len; i++) {
    const cell = (Math.floor(py[i]) - oy) * cols + (Math.floor(px[i]) - ox);
    next[i] = head[cell]!;
    head[cell] = i;
  }
  cached = makePileIndexObj(
    piles, byIdArr, byIdOverflow, len, firstRef, midRef, lastRef,
    ox, oy, cols, rows, maxRadius, head, next, px, py, pr,
  );
  pileIndexCache.set(piles, cached);
  lastPilesRef = piles;
  lastPileIndex = cached;
  return cached;
}

export function solidPileById(piles: SolidPile[], id: number): SolidPile | undefined {
  if (piles.length === 0) return undefined;
  const idx = indexForPiles(piles);
  const arr = idx.byIdArr;
  if (arr !== undefined && id >= 0 && id < arr.length && (id | 0) === id) return arr[id];
  return idx.byIdOverflow?.get(id);
}

/** Visit every pile whose center can lie within `pile.radius + extraRadius` of
 * `[minX, maxX] x [minY, maxY]`. Stops early and returns true when `test`
 * returns true. */
export function someSolidPileInBox(
  piles: SolidPile[], minX: number, minY: number, maxX: number, maxY: number, extraRadius: number,
  test: (pile: SolidPile, index: number) => boolean,
): boolean {
  const len = piles.length;
  if (len <= 32) {
    for (let i = 0; i < len; i++) {
      const pile = piles[i];
      if (pile !== undefined && test(pile, i)) return true;
    }
    return false;
  }
  const idx = indexForPiles(piles);
  const reach = idx.maxRadius + extraRadius;
  const ox = idx.ox, oy = idx.oy, cols = idx.cols;
  const c0 = Math.max(0, Math.floor(minX - reach) - ox);
  const c1 = Math.min(cols - 1, Math.floor(maxX + reach) - ox);
  const r0 = Math.max(0, Math.floor(minY - reach) - oy);
  const r1 = Math.min(idx.rows - 1, Math.floor(maxY + reach) - oy);
  const head = idx.head!, next = idx.next!;
  for (let r = r0; r <= r1; r++) {
    const rowBase = r * cols;
    for (let c = c0; c <= c1; c++) {
      for (let i = head[rowBase + c]!; i !== -1; i = next[i]!) {
        const pile = piles[i];
        if (pile !== undefined && test(pile, i)) return true;
      }
    }
  }
  return false;
}

/** Drop the current tick's solid-pile snapshot when a resource dies or depletes mid-tick.
 * Passing the depleted/dead `entity` lets large maps update just that single tile & pile
 * incrementally instead of rescanning and re-rasterizing 22k+ trees. */
export function invalidateSolidPiles(state: GameState, entity?: Entity): void {
  if (navStepState === state) navStepSolidCache = undefined;
  const cached = solidPileCache.get(state);
  if (cached) {
    cached.tick = -1;
    cached.dirty = true;
    if (entity !== undefined && !cached.dirtyFull) {
      cached.dirtyEntities.push(entity);
    } else {
      cached.dirtyFull = true;
      cached.dirtyEntities.length = 0;
    }
  }
  const rg = resourceGridCache.get(state.entities);
  if (rg) {
    rg.resDirty = true;
    if (entity !== undefined && !rg.resDirtyFull) {
      rg.dirtyResEntities.push(entity);
    } else {
      rg.resDirtyFull = true;
      rg.dirtyResEntities.length = 0;
    }
  }
  invalidateNavStep(state);
}

function validSolidCandidateAt(cached: CachedSolidPiles, k: number): boolean {
  const entity = cached.candidates[k];
  const alive = !entity.dead && (entity.amount ?? 0) > 0;
  const pIdx = cached.candPilePos[k];
  if (!alive) return pIdx === -1;
  if (pIdx === -1) return false;
  const p = cached.piles[pIdx];
  return p.id === entity.id && p.x === entity.position.x && p.y === entity.position.y && p.radius === entity.radius;
}

function ensureSolidPileCache(state: GameState): CachedSolidPiles | undefined {
  const version = state.solidResourceVersion;
  if (!version) return undefined;
  const entities = state.entities;
  const inStep = navStepState === state;
  if (inStep && navStepSolidCache !== undefined && !navStepSolidCache.dirty
    && navStepSolidCache.tick === state.tick && navStepSolidCache.version === version
    && navStepSolidCache.entitiesRef === entities) {
    if (navStepSolidCache.entitiesLen === entities.length) return navStepSolidCache;
    if (entities.length > navStepSolidCache.entitiesLen) {
      let solidAdded = false;
      for (let i = navStepSolidCache.entitiesLen, len = entities.length; i < len; i++) {
        const entity = entities[i];
        if (entity.kind === 'resource' && isSolidCandidateResource(entity, version)) {
          solidAdded = true;
          break;
        }
      }
      if (!solidAdded) {
        navStepSolidCache.entitiesLen = entities.length;
        return navStepSolidCache;
      }
    }
  }
  let cached = solidPileCache.get(state);
  if (cached && !cached.dirty && cached.tick === state.tick && cached.version === version
    && cached.entitiesRef === entities && cached.entitiesLen === entities.length) {
    if (inStep) navStepSolidCache = cached;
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
  // hits its MRU/WeakMap in O(1) instead of rebuilding a 392x392 grid every tick.
  // Under solidResourceVersion >= 2 on steady stepGame ticks (tick > 1) with >512
  // candidates, every resource death/depletion/blast calls invalidateSolidPiles(),
  // so O(1) 9-point sentinel verification replaces scanning 22k+ trees per tick.
  if (cached && candidatesUnchanged) {
    const cLen = candidates.length;
    if (
      inStep
      && version >= 2
      && !cached.dirty
      && state.tick > 1
      && (state.tick === cached.lastStepTick || state.tick === cached.lastStepTick + 1)
      && cLen > NAV_FULL_RES_SCAN_LIMIT
      && cached.candPilePos.length === cLen
      && validSolidCandidateAt(cached, 0)
      && validSolidCandidateAt(cached, 1)
      && validSolidCandidateAt(cached, 2)
      && validSolidCandidateAt(cached, cLen >> 3)
      && validSolidCandidateAt(cached, cLen >> 2)
      && validSolidCandidateAt(cached, cLen >> 1)
      && validSolidCandidateAt(cached, (cLen * 3) >> 2)
      && validSolidCandidateAt(cached, cLen - 2)
      && validSolidCandidateAt(cached, cLen - 1)
    ) {
      cached.tick = state.tick;
      cached.lastStepTick = state.tick;
      cached.entitiesLen = entities.length;
      navStepSolidCache = cached;
      return cached;
    }
    // Incremental single-/few-entity update when invalidateSolidPiles(state, entity) was called
    // on a large steady-step map: avoids allocating 21k SolidPile objects + rebuilding a 21k Set.
    if (
      inStep
      && version >= 2
      && cached.dirty
      && !cached.dirtyFull
      && cached.dirtyEntities.length > 0
      && state.tick > 1
      && (state.tick === cached.lastStepTick || state.tick === cached.lastStepTick + 1)
      && cLen > NAV_FULL_RES_SCAN_LIMIT
      && cached.candPilePos.length === cLen
      && cached.candPiles.length === cLen
    ) {
      const dirtyList = cached.dirtyEntities;
      const candIdxById = cached.candIdxById;
      const candIdxOv = cached.candIdxOverflow;
      const candPilePos = cached.candPilePos;
      const candPiles = cached.candPiles;
      const ids = cached.ids;
      let canPatch = true;
      let changed = false;
      const removedPositions: number[] = [];
      for (let d = 0, dLen = dirtyList.length; d < dLen; d++) {
        const e = dirtyList[d];
        const eid = e.id;
        const ci = eid >= 0 && eid < candIdxById.length ? candIdxById[eid] : (candIdxOv.get(eid) ?? -1);
        if (ci < 0 || candidates[ci] !== e) {
          if (e.kind === 'resource' && isSolidCandidateResource(e, version)) { canPatch = false; break; }
          continue;
        }
        const alive = !e.dead && (e.amount ?? 0) > 0;
        const prevPos = candPilePos[ci];
        if (!alive) {
          if (prevPos !== -1) {
            candPilePos[ci] = -1;
            ids.delete(eid);
            removedPositions.push(prevPos);
            changed = true;
          }
        } else {
          if (prevPos === -1) { canPatch = false; break; }
          const p = candPiles[ci];
          if (p.x !== e.position.x || p.y !== e.position.y || p.radius !== e.radius) {
            canPatch = false;
            break;
          }
        }
      }
      if (canPatch) {
        dirtyList.length = 0;
        if (changed) {
          const prevPiles = cached.piles;
          const prevLen = prevPiles.length;
          if (removedPositions.length === 1) {
            const rPos = removedPositions[0];
            const nextPiles = new Array<SolidPile>(prevLen - 1);
            for (let i = 0; i < rPos; i++) nextPiles[i] = prevPiles[i];
            for (let i = rPos + 1; i < prevLen; i++) nextPiles[i - 1] = prevPiles[i];
            cached.piles = nextPiles;
            for (let i = 0; i < cLen; i++) {
              if (candPilePos[i] > rPos) candPilePos[i]--;
            }
          } else {
            const nextPiles: SolidPile[] = [];
            for (let i = 0; i < cLen; i++) {
              if (candPilePos[i] !== -1) {
                candPilePos[i] = nextPiles.length;
                nextPiles.push(candPiles[i]);
              }
            }
            cached.piles = nextPiles;
          }
        }
        cached.tick = state.tick;
        cached.lastStepTick = state.tick;
        cached.dirty = false;
        cached.dirtyFull = false;
        cached.entitiesLen = entities.length;
        navStepSolidCache = cached;
        return cached;
      }
    }
    const prevPiles = cached.piles;
    let pIdx = 0;
    let same = true;
    for (let i = 0; i < cLen; i++) {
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
      cached.lastStepTick = inStep ? state.tick : -2;
      cached.dirty = false;
      cached.dirtyFull = false;
      cached.dirtyEntities.length = 0;
      cached.entitiesLen = entities.length;
      if (inStep) navStepSolidCache = cached;
      return cached;
    }
  }
  const cLen = candidates.length;
  const candPilePos = new Int32Array(cLen);
  const reuseCandPiles = cached && candidatesUnchanged && cached.candPiles.length === cLen ? cached.candPiles : undefined;
  const candPiles = reuseCandPiles ?? new Array<SolidPile>(cLen);
  const piles: SolidPile[] = [];
  const ids = new Set<number>();
  let maxCandId = -1;
  for (let i = 0; i < cLen; i++) {
    const entity = candidates[i];
    const eid = entity.id;
    if (eid >= 0 && eid < PILE_DENSE_ID_LIMIT && (eid | 0) === eid && eid > maxCandId) maxCandId = eid;
    let p = reuseCandPiles ? candPiles[i] : undefined;
    if (p === undefined || p.id !== eid || p.x !== entity.position.x || p.y !== entity.position.y || p.radius !== entity.radius) {
      p = { id: eid, x: entity.position.x, y: entity.position.y, radius: entity.radius };
      candPiles[i] = p;
    }
    if (entity.dead || (entity.amount ?? 0) <= 0) {
      candPilePos[i] = -1;
      continue;
    }
    candPilePos[i] = piles.length;
    piles.push(p);
    ids.add(eid);
  }
  let candIdxById: Int32Array;
  let candIdxOverflow: Map<number, number>;
  if (cached && candidatesUnchanged && cached.candIdxById.length > maxCandId) {
    candIdxById = cached.candIdxById;
    candIdxOverflow = cached.candIdxOverflow;
  } else {
    candIdxById = new Int32Array(maxCandId >= 0 ? maxCandId + 1 : 0).fill(-1);
    candIdxOverflow = new Map<number, number>();
    for (let i = 0; i < cLen; i++) {
      const eid = candidates[i].id;
      if (eid >= 0 && eid < candIdxById.length && (eid | 0) === eid) candIdxById[eid] = i;
      else candIdxOverflow.set(eid, i);
    }
  }
  cached = {
    tick: state.tick,
    lastStepTick: inStep ? state.tick : -2,
    dirty: false,
    dirtyFull: false,
    dirtyEntities: [],
    version,
    entitiesRef: entities,
    entitiesLen: entities.length,
    candidates,
    candPiles,
    candPilePos,
    candIdxById,
    candIdxOverflow,
    expiredCount: 0,
    piles,
    ids,
  };
  solidPileCache.set(state, cached);
  if (inStep) navStepSolidCache = cached;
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
  const ox = idx.ox, oy = idx.oy, cols = idx.cols;
  const c0 = Math.max(0, Math.floor(x - reach) - ox);
  const c1 = Math.min(cols - 1, Math.floor(x + reach) - ox);
  const r0 = Math.max(0, Math.floor(y - reach) - oy);
  const r1 = Math.min(idx.rows - 1, Math.floor(y + reach) - oy);
  const head = idx.head!, next = idx.next!;
  const px = idx.px!, py = idx.py!, pr = idx.pr!;
  for (let r = r0; r <= r1; r++) {
    const rowBase = r * cols;
    for (let c = c0; c <= c1; c++) {
      for (let i = head[rowBase + c]!; i !== -1; i = next[i]!) {
        const dx = x - px[i], dy = y - py[i];
        const need = pr[i] + radius - 1e-9;
        if (dx * dx + dy * dy < need * need) return true;
      }
    }
  }
  return false;
}

export function halfExtent(entity: Entity): { x: number; y: number } {
  return entity.footprint ?? { x: entity.radius, y: entity.radius };
}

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
let lastTerrainRef: number[] | undefined;
let lastTerrainTrRef: GameRules['terrainRestrictions'] | undefined;
let lastTerrainRestriction = -1;
let lastTerrainLayer: Uint8Array | undefined;

export function terrainLayer(state: GameState, restriction: number, owner: Entity['owner'] = 0): Uint8Array {
  const terrain = state.terrain;
  const rules = rulesForPlayer(state, owner);
  const tr = rules.terrainRestrictions;
  if (terrain === lastTerrainRef && tr === lastTerrainTrRef && restriction === lastTerrainRestriction && lastTerrainLayer !== undefined) {
    return lastTerrainLayer;
  }
  let tables = terrainLayers.get(terrain);
  if (!tables) {
    tables = new WeakMap();
    terrainLayers.set(terrain, tables);
  }
  let rows = tables.get(tr);
  if (!rows) {
    rows = new Map();
    tables.set(tr, rows);
  }
  let layer = rows.get(restriction);
  if (layer) {
    lastTerrainRef = terrain;
    lastTerrainTrRef = tr;
    lastTerrainRestriction = restriction;
    lastTerrainLayer = layer;
    return layer;
  }
  // Rows that agree over this board's terrains share one layer object -- the
  // scout's row 28 and the villager's row 7 differ only on shores no board
  // paints -- so a caller keying on the layer sees one map, not three.
  const allowed = tr[restriction];
  for (const [other, built] of rows) {
    const otherAllowed = tr[other];
    const same = allowed === otherAllowed
      || (allowed !== undefined && otherAllowed !== undefined
        && allowed.length === otherAllowed.length && allowed.every(id => otherAllowed.includes(id)));
    if (same) {
      rows.set(restriction, built);
      lastTerrainRef = terrain;
      lastTerrainTrRef = tr;
      lastTerrainRestriction = restriction;
      lastTerrainLayer = built;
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
  lastTerrainRef = terrain;
  lastTerrainTrRef = tr;
  lastTerrainRestriction = restriction;
  lastTerrainLayer = layer;
  return layer;
}

/** Snapshot of living building obstruction state used to cache complete
 * terrain+resource+building `NavGrid` layers across ticks when no building
 * or resource changed (#438). */
interface BuildingSnapshot {
  rulesRef: object;
  armiesRef: object | undefined;
  ownerRules: (object | undefined)[];
  nonResLen: number;
  nonResKinds: string[];
  /** 0: non-building, 1: living building, 2: dead building */
  nonResKindTag: Uint8Array;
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
  resKById: Int32Array;
  resKOverflow: Map<number, number>;
  /** 1 when the resource's node kind is a solid candidate (gold/stone/berries). */
  resSolidCandidate: Uint8Array;
  /** 0: living non-solid, 1: dead, 2: living solid pile active. */
  resState: Uint8Array;
  resX: Float64Array;
  resY: Float64Array;
  nonResIndices: number[];
  nonResRefs: Entity[];
  resourceBlocked: Uint8Array;
  resourceSolidMask?: Uint8Array;
  resTileCount: Uint16Array;
  resNonSolidCount: Uint16Array;
  obstacleEpoch: number;
  resDirty: boolean;
  resDirtyFull: boolean;
  dirtyResEntities: Entity[];
  tombstoneCount: number;
  lastStepTick: number;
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
let navStepSolidCache: CachedSolidPiles | undefined;

export function beginNavStep(state: GameState): void {
  navStepState = state;
  navStepCached = undefined;
  navStepEntitiesRef = undefined;
  navStepEntitiesLen = -1;
  navStepSolidVersion = -1;
  navStepSolidCache = undefined;
}

export function endNavStep(): void {
  navStepState = undefined;
  navStepCached = undefined;
  navStepEntitiesRef = undefined;
  navStepEntitiesLen = -1;
  navStepSolidVersion = -1;
  navStepSolidCache = undefined;
}

export function invalidateNavStep(state: GameState): void {
  if (navStepState === state) {
    navStepCached = undefined;
  }
  if ((state.solidResourceVersion ?? 0) < 2) {
    const rg = resourceGridCache.get(state.entities);
    if (rg) {
      rg.resDirty = true;
      rg.resDirtyFull = true;
      rg.dirtyResEntities.length = 0;
    }
  }
}

/** Migrate cached resource-grid and solid-pile caches across an in-step entity
 * compaction/removal (garrison boarding or dead corpse/stump expiry). */
export function migrateNavCachesOnCompaction(
  state: GameState,
  prevEntities: Entity[],
  nextEntities: Entity[],
  firstRemovedIdx: number,
  removedIndices: readonly number[],
  removedEntities: readonly Entity[],
  resourceRemoved: boolean,
): void {
  const nextLen = nextEntities.length;
  const remCount = removedEntities.length;
  if (remCount === 0 || remCount > 16) return;

  const rg = resourceGridCache.get(prevEntities);
  if (rg !== undefined && rg.entitiesLen === prevEntities.length) {
    let lastResIdx = -1;
    const rgResIndices = rg.resIndices;
    for (let k = rg.resCount - 1; k >= 0; k--) {
      if (rgResIndices[k] !== -1) { lastResIdx = rgResIndices[k]; break; }
    }
    if (!resourceRemoved && lastResIdx < firstRemovedIdx) {
      let hasResTail = false;
      for (let i = firstRemovedIdx; i < nextLen; i++) {
        if (nextEntities[i].kind === 'resource') { hasResTail = true; break; }
      }
      if (!hasResTail) {
        const nonResIndices = rg.nonResIndices;
        const nonResRefs = rg.nonResRefs;
        let keep = nonResIndices.length;
        while (keep > 0 && nonResIndices[keep - 1] >= firstRemovedIdx) keep--;
        nonResIndices.length = keep;
        nonResRefs.length = keep;
        for (let i = firstRemovedIdx; i < nextLen; i++) {
          nonResIndices.push(i);
          nonResRefs.push(nextEntities[i]);
        }
        rg.entitiesLen = nextLen;
        resourceGridCache.set(nextEntities, rg);
        if (navStepState === state && navStepCached === rg) {
          navStepEntitiesRef = nextEntities;
          navStepEntitiesLen = nextLen;
        }
      }
    } else {
      // Tombstone path: dead resource stumps or early non-resources removed before last resource.
      let canMigrate = true;
      const deadResKs: number[] = [];
      for (let i = 0; i < remCount; i++) {
        const rem = removedEntities[i];
        if (rem.kind !== 'resource') continue;
        const eid = rem.id;
        const k = eid >= 0 && eid < rg.resKById.length ? rg.resKById[eid] : (rg.resKOverflow.get(eid) ?? -1);
        // Only migrate when the removed resource is already dead (contributed 0 to blocked/solid masks).
        if (k < 0 || rg.resRefs[k] !== rem || rg.resState[k] !== 1) {
          canMigrate = false;
          break;
        }
        deadResKs.push(k);
      }
      if (canMigrate && rg.tombstoneCount + deadResKs.length <= 256) {
        const resIndices = rg.resIndices;
        for (let i = 0; i < deadResKs.length; i++) {
          const k = deadResKs[i];
          const eid = rg.resRefs[k].id;
          resIndices[k] = -1;
          if (eid >= 0 && eid < rg.resKById.length && rg.resKById[eid] === k) rg.resKById[eid] = -1;
          else rg.resKOverflow.delete(eid);
        }
        rg.tombstoneCount += deadResKs.length;
        const rc = rg.resCount;
        if (remCount === 1) {
          const r0 = removedIndices[0];
          for (let k = 0; k < rc; k++) {
            const idx = resIndices[k];
            if (idx > r0) resIndices[k] = idx - 1;
          }
        } else {
          for (let k = 0; k < rc; k++) {
            const idx = resIndices[k];
            if (idx <= firstRemovedIdx) continue;
            let shift = 0;
            for (let r = 0; r < remCount; r++) {
              if (removedIndices[r] < idx) shift++;
              else break;
            }
            resIndices[k] = idx - shift;
          }
        }
        const nonResIndices = rg.nonResIndices;
        const nonResRefs = rg.nonResRefs;
        const removedSet = remCount === 1 ? undefined : new Set(removedEntities);
        const singleRem = remCount === 1 ? removedEntities[0] : undefined;
        let w = 0;
        for (let i = 0, nLen = nonResIndices.length; i < nLen; i++) {
          const e = nonResRefs[i];
          if (singleRem !== undefined ? e === singleRem : removedSet!.has(e)) continue;
          let idx = nonResIndices[i];
          if (idx > firstRemovedIdx) {
            if (remCount === 1) idx -= 1;
            else {
              let shift = 0;
              for (let r = 0; r < remCount; r++) {
                if (removedIndices[r] < idx) shift++;
                else break;
              }
              idx -= shift;
            }
          }
          nonResIndices[w] = idx;
          nonResRefs[w] = e;
          w++;
        }
        nonResIndices.length = w;
        nonResRefs.length = w;
        rg.entitiesLen = nextLen;
        resourceGridCache.set(nextEntities, rg);
        if (navStepState === state && navStepCached === rg) {
          navStepEntitiesRef = nextEntities;
          navStepEntitiesLen = nextLen;
        }
      }
    }
  }

  const solid = solidPileCache.get(state);
  if (solid !== undefined && solid.entitiesRef === prevEntities && solid.entitiesLen === prevEntities.length) {
    if (!resourceRemoved) {
      solid.entitiesRef = nextEntities;
      solid.entitiesLen = nextLen;
    } else {
      let ok = true;
      let deadCandCount = 0;
      for (let i = 0; i < remCount; i++) {
        const rem = removedEntities[i];
        if (rem.kind !== 'resource') continue;
        const eid = rem.id;
        const ci = eid >= 0 && eid < solid.candIdxById.length
          ? solid.candIdxById[eid] : (solid.candIdxOverflow.get(eid) ?? -1);
        if (ci >= 0) {
          if (solid.candPilePos[ci] !== -1 || !rem.dead) { ok = false; break; }
          deadCandCount++;
        }
      }
      if (ok && solid.expiredCount + deadCandCount <= 256) {
        solid.expiredCount += deadCandCount;
        solid.entitiesRef = nextEntities;
        solid.entitiesLen = nextLen;
      }
    }
  }
}

function sameBuildingObstacles(a: BuildingSnapshot, b: BuildingSnapshot): boolean {
  if (a.count !== b.count || a.hasOpenableGate !== b.hasOpenableGate
    || a.rulesRef !== b.rulesRef || a.armiesRef !== b.armiesRef) return false;
  const oLen = Math.max(a.ownerRules.length, b.ownerRules.length);
  for (let i = 0; i < oLen; i++) {
    if (a.ownerRules[i] !== b.ownerRules[i]) return false;
  }
  const n = a.count;
  for (let i = 0; i < n; i++) {
    if (a.refs[i] !== b.refs[i] || a.kinds[i] !== b.kinds[i] || a.owners[i] !== b.owners[i]
      || a.convertedRules[i] !== b.convertedRules[i] || a.completed[i] !== b.completed[i]
      || a.gateLocked[i] !== b.gateLocked[i] || a.gateStates[i] !== b.gateStates[i]
      || a.xs[i] !== b.xs[i] || a.ys[i] !== b.ys[i] || a.hxs[i] !== b.hxs[i] || a.hys[i] !== b.hys[i]) {
      return false;
    }
  }
  return true;
}

function applyDirtyResourceUpdates(
  cached: CachedResourceGrid, entities: Entity[], width: number, height: number, solidVersion: number,
): boolean {
  if (cached.width !== width || cached.height !== height || cached.solidVersion !== solidVersion
    || entities.length < cached.entitiesLen || cached.resDirtyFull) {
    return false;
  }
  const dirty = cached.dirtyResEntities;
  const dLen = dirty.length;
  if (dLen === 0) return false;
  const {
    resIndices, resRefs, resKById, resKOverflow, resSolidCandidate, resState, resX, resY,
    resourceBlocked, resourceSolidMask, resTileCount, resNonSolidCount,
  } = cached;
  let anyChanged = false;
  for (let d = 0; d < dLen; d++) {
    const e = dirty[d];
    if (e.kind !== 'resource') continue;
    const eid = e.id;
    const k = eid >= 0 && eid < resKById.length ? resKById[eid] : (resKOverflow.get(eid) ?? -1);
    if (k < 0 || resRefs[k] !== e || entities[resIndices[k]] !== e) return false;
    const oldState = resState[k];
    const newState = e.dead ? 1 : (resSolidCandidate[k] && (e.amount ?? 0) > 0 ? 2 : 0);
    if (newState === oldState) continue;
    if (oldState !== 1 && (e.position.x !== resX[k] || e.position.y !== resY[k])) return false;
    const px = oldState !== 1 ? resX[k] : e.position.x;
    const py = oldState !== 1 ? resY[k] : e.position.y;
    const fp = e.footprint;
    const hx = fp ? fp.x : e.radius;
    const hy = fp ? fp.y : e.radius;
    const minX = Math.max(0, Math.floor(px - hx + 1e-6));
    const maxX = Math.min(width - 1, Math.ceil(px + hx - 1e-6) - 1);
    const minY = Math.max(0, Math.floor(py - hy + 1e-6));
    const maxY = Math.min(height - 1, Math.ceil(py + hy - 1e-6) - 1);
    const dTotal = (newState !== 1 ? 1 : 0) - (oldState !== 1 ? 1 : 0);
    const dNonSolid = (newState === 0 ? 1 : 0) - (oldState === 0 ? 1 : 0);
    for (let y = minY; y <= maxY; y++) {
      const row = y * width;
      for (let x = minX; x <= maxX; x++) {
        const at = row + x;
        const cnt = resTileCount[at] + dTotal;
        const ns = resNonSolidCount[at] + dNonSolid;
        resTileCount[at] = cnt;
        resNonSolidCount[at] = ns;
        resourceBlocked[at] = cnt > 0 ? 1 : 0;
        if (resourceSolidMask) resourceSolidMask[at] = cnt > 0 && ns === 0 ? 1 : 0;
      }
    }
    resState[k] = newState;
    if (newState !== 1) { resX[k] = e.position.x; resY[k] = e.position.y; }
    anyChanged = true;
  }
  dirty.length = 0;
  if (anyChanged) {
    cached.obstacleEpoch = nextObstacleEpoch++;
    cached.layerGrids.clear();
    cached.routedGrids.clear();
  }
  return true;
}

function validBuildingSnapshot(state: GameState, nonRes: Entity[], snap: BuildingSnapshot): boolean {
  if (snap.rulesRef !== state.rules || snap.armiesRef !== state.armies) return false;
  const ownerRules = snap.ownerRules;
  for (let owner = 0; owner < ownerRules.length; owner++) {
    const expected = ownerRules[owner];
    if (expected !== undefined && rulesForPlayer(state, owner as Entity['owner']) !== expected) return false;
  }
  const {
    nonResLen, nonResKinds, nonResKindTag,
    count, refs, kinds, owners, convertedRules, completed, gateLocked, gateStates, xs, ys, hxs, hys,
  } = snap;
  const len = nonRes.length;
  const prefix = len < nonResLen ? len : nonResLen;
  let k = 0;
  for (let i = 0; i < prefix; i++) {
    const entity = nonRes[i];
    const tag = nonResKindTag[i];
    if (tag === 0) {
      if (!entity.dead && entity.kind !== nonResKinds[i] && isBuilding(entity.kind)) return false;
      continue;
    }
    if (tag === 2) {
      if (!entity.dead && isBuilding(entity.kind)) return false;
      continue;
    }
    if (entity.dead) return false;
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
  for (let i = prefix; i < len; i++) {
    const entity = nonRes[i];
    if (!entity.dead && isBuilding(entity.kind)) return false;
  }
  return k === count;
}

function buildBuildingSnapshot(state: GameState, nonRes: Entity[]): BuildingSnapshot {
  const nLen = nonRes.length;
  const nonResKinds = new Array<string>(nLen);
  const nonResKindTag = new Uint8Array(nLen);
  let count = 0;
  for (let i = 0; i < nLen; i++) {
    const entity = nonRes[i];
    nonResKinds[i] = entity.kind;
    if (isBuilding(entity.kind)) {
      if (entity.dead) {
        nonResKindTag[i] = 2;
      } else {
        nonResKindTag[i] = 1;
        count++;
      }
    }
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
  for (let i = 0; i < nLen; i++) {
    if (nonResKindTag[i] !== 1) continue;
    const entity = nonRes[i];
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
    nonResLen: nLen,
    nonResKinds,
    nonResKindTag,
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
  const inStep = navStepState === state;
  if (
    inStep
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
  const steadyTick = inStep
    && solidVersion >= 2
    && cached !== undefined
    && state.tick > 1
    && (state.tick === cached.lastStepTick || state.tick === cached.lastStepTick + 1);
  if (cached && steadyTick && cached.resDirty && !cached.resDirtyFull && cached.dirtyResEntities.length > 0) {
    if (applyDirtyResourceUpdates(cached, entities, width, height, solidVersion)
      && validResourceGridCache(cached, entities, width, height, solidVersion, false)) {
      cached.resDirty = false;
    } else {
      cached = buildResourceGridCache(entities, width, height, solidVersion);
      resourceGridCache.set(entities, cached);
    }
  } else {
    const steadyStep = steadyTick && !cached!.resDirty;
    if (!cached || !validResourceGridCache(cached, entities, width, height, solidVersion, !steadyStep)) {
      cached = buildResourceGridCache(entities, width, height, solidVersion);
      resourceGridCache.set(entities, cached);
    }
  }
  cached.resDirty = false;
  cached.resDirtyFull = false;
  cached.dirtyResEntities.length = 0;
  cached.lastStepTick = inStep ? state.tick : -2;
  if (!cached.buildingSnap || !validBuildingSnapshot(state, cached.nonResRefs, cached.buildingSnap)) {
    const prevSnap = cached.buildingSnap;
    const nextSnap = buildBuildingSnapshot(state, cached.nonResRefs);
    cached.buildingSnap = nextSnap;
    if (!prevSnap || !sameBuildingObstacles(prevSnap, nextSnap)) {
      cached.obstacleEpoch = nextObstacleEpoch++;
      cached.layerGrids.clear();
      cached.routedGrids.clear();
    }
  }
  if (inStep) {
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

function validResourceAt(cached: CachedResourceGrid, entities: Entity[], k: number): boolean {
  const idx = cached.resIndices[k];
  if (idx === -1) return true;
  const e = entities[idx];
  if (e !== cached.resRefs[k]) return false;
  if (e.dead) return cached.resState[k] === 1;
  const stateBits = cached.resSolidCandidate[k] && (e.amount ?? 0) > 0 ? 2 : 0;
  if (stateBits !== cached.resState[k]) return false;
  const pos = e.position;
  return pos.x === cached.resX[k] && pos.y === cached.resY[k];
}

function validResourceGridCache(
  cached: CachedResourceGrid, entities: Entity[], width: number, height: number, solidVersion: number,
  fullResScan = true,
): boolean {
  if (
    cached.width !== width
    || cached.height !== height
    || cached.solidVersion !== solidVersion
    || entities.length < cached.entitiesLen
    || cached.tombstoneCount > 256
  ) {
    return false;
  }
  const { resCount, resIndices, resRefs, resSolidCandidate, resState, resX, resY, nonResIndices, nonResRefs } = cached;
  if (fullResScan || resCount <= NAV_FULL_RES_SCAN_LIMIT) {
    for (let k = 0; k < resCount; k++) {
      const idx = resIndices[k];
      if (idx === -1) continue;
      const e = entities[idx];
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
  } else {
    if (!validResourceAt(cached, entities, 0)
      || !validResourceAt(cached, entities, 1)
      || !validResourceAt(cached, entities, 2)
      || !validResourceAt(cached, entities, resCount >> 3)
      || !validResourceAt(cached, entities, resCount >> 2)
      || !validResourceAt(cached, entities, resCount >> 1)
      || !validResourceAt(cached, entities, (resCount * 3) >> 2)
      || !validResourceAt(cached, entities, resCount - 2)
      || !validResourceAt(cached, entities, resCount - 1)) {
      return false;
    }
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
  let maxResId = -1;
  for (let i = 0; i < len; i++) {
    const e = entities[i];
    if (e.kind === 'resource') {
      resCount++;
      const eid = e.id;
      if (eid >= 0 && eid < PILE_DENSE_ID_LIMIT && (eid | 0) === eid && eid > maxResId) maxResId = eid;
    }
  }
  const resIndices = new Int32Array(resCount);
  const resRefs = new Array<Entity>(resCount);
  const resKById = new Int32Array(maxResId >= 0 ? maxResId + 1 : 0).fill(-1);
  const resKOverflow = new Map<number, number>();
  const resSolidCandidate = new Uint8Array(resCount);
  const resState = new Uint8Array(resCount);
  const resX = new Float64Array(resCount);
  const resY = new Float64Array(resCount);
  const nonResIndices: number[] = [];
  const nonResRefs: Entity[] = [];
  const area = width * height;
  const resourceBlocked = new Uint8Array(area);
  const resourceSolidMask = solidVersion ? new Uint8Array(area) : undefined;
  const resTileCount = new Uint16Array(area);
  const resNonSolidCount = new Uint16Array(area);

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
    const eid = entity.id;
    if (eid >= 0 && eid < resKById.length && (eid | 0) === eid) resKById[eid] = k;
    else resKOverflow.set(eid, k);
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
      resTileCount[at]++;
      if (!solid) resNonSolidCount[at]++;
      if (resourceSolidMask) {
        resourceSolidMask[at] = resNonSolidCount[at] === 0 ? 1 : 0;
      }
      resourceBlocked[at] = 1;
    } else {
      for (let y = minY; y <= maxY; y++) {
        const row = y * width;
        for (let x = minX; x <= maxX; x++) {
          const at = row + x;
          resTileCount[at]++;
          if (!solid) resNonSolidCount[at]++;
          if (resourceSolidMask) {
            resourceSolidMask[at] = resNonSolidCount[at] === 0 ? 1 : 0;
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
    resKById,
    resKOverflow,
    resSolidCandidate,
    resState,
    resX,
    resY,
    nonResIndices,
    nonResRefs,
    resourceBlocked,
    resourceSolidMask,
    resTileCount,
    resNonSolidCount,
    obstacleEpoch: nextObstacleEpoch++,
    resDirty: false,
    resDirtyFull: false,
    dirtyResEntities: [],
    tombstoneCount: 0,
    lastStepTick: -2,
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

export function isBlocked(grid: NavGrid, x: number, y: number): boolean {
  return x < 0 || y < 0 || x >= grid.width || y >= grid.height || grid.blocked[y * grid.width + x] === 1;
}

/** For full-disc resource movement only; ordinary grid routing is unchanged. */
export function isSolidCellBlocked(grid: NavGrid, x: number, y: number): boolean {
  const width = grid.width;
  if (x < 0 || y < 0 || x >= width || y >= grid.height) return true;
  const at = y * width + x;
  if (grid.blocked[at] !== 1) return false;
  const only = grid.solidOnly;
  if (only === undefined) return true;
  return only instanceof Uint8Array ? only[at] !== 1 : !only.has(at);
}

function nearestFreeTileIndex(grid: NavGrid, tx: number, ty: number): number {
  const startX = Math.floor(tx);
  const startY = Math.floor(ty);
  const width = grid.width;
  const height = grid.height;
  const blocked = grid.blocked;
  if (startX >= 0 && startY >= 0 && startX < width && startY < height) {
    const startIdx = startY * width + startX;
    if (blocked[startIdx] === 0) return startIdx;
  }
  const maxRadius = width >= height ? width : height;
  for (let radius = 1; radius <= maxRadius; radius++) {
    let bestIdx = -1;
    let bestDistance = Infinity;
    const minX = startX - radius < 0 ? 0 : startX - radius;
    const maxX = startX + radius >= width ? width - 1 : startX + radius;

    // Top row: dy = -radius, dx = -radius..radius
    const topY = startY - radius;
    if (topY >= 0 && topY < height) {
      const row = topY * width;
      const dyTop = topY + 0.5 - ty;
      const dySq = dyTop * dyTop;
      for (let x = minX; x <= maxX; x++) {
        if (blocked[row + x] === 1) continue;
        const dx = x + 0.5 - tx;
        const d = dx * dx + dySq;
        if (d < bestDistance) { bestDistance = d; bestIdx = row + x; }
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
      const leftDx = leftX + 0.5 - tx;
      const rightDx = rightX + 0.5 - tx;
      const leftDxSq = leftIn ? leftDx * leftDx : 0;
      const rightDxSq = rightIn ? rightDx * rightDx : 0;
      for (let y = minMidY; y <= maxMidY; y++) {
        const row = y * width;
        const dyMid = y + 0.5 - ty;
        const dySq = dyMid * dyMid;
        if (leftIn && blocked[row + leftX] === 0) {
          const d = leftDxSq + dySq;
          if (d < bestDistance) { bestDistance = d; bestIdx = row + leftX; }
        }
        if (rightIn && blocked[row + rightX] === 0) {
          const d = rightDxSq + dySq;
          if (d < bestDistance) { bestDistance = d; bestIdx = row + rightX; }
        }
      }
    }

    // Bottom row: dy = +radius, dx = -radius..radius
    const botY = startY + radius;
    if (botY >= 0 && botY < height) {
      const row = botY * width;
      const dyBot = botY + 0.5 - ty;
      const dySq = dyBot * dyBot;
      for (let x = minX; x <= maxX; x++) {
        if (blocked[row + x] === 1) continue;
        const dx = x + 0.5 - tx;
        const d = dx * dx + dySq;
        if (d < bestDistance) { bestDistance = d; bestIdx = row + x; }
      }
    }

    if (bestIdx !== -1) return bestIdx;
  }
  return -1;
}

/** Nearest free tile to a target, by ring search with deterministic ordering. */
export function nearestFreeTile(grid: NavGrid, target: Point): { x: number; y: number } | undefined {
  const idx = nearestFreeTileIndex(grid, target.x, target.y);
  if (idx === -1) return undefined;
  const width = grid.width;
  const y = (idx / width) | 0;
  return { x: idx - y * width, y };
}

const SQRT2 = Math.SQRT2;
const OCTILE_DIAG = SQRT2 - 1;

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
      const pf = fs[parent];
      if (f > pf + 1e-9) break;
      const ph = hs[parent];
      const pn = nodes[parent];
      if (f >= pf - 1e-9) {
        if (h > ph + 1e-9) break;
        if (h >= ph - 1e-9 && node >= pn) break;
      }
      nodes[at] = pn;
      fs[at] = pf;
      hs[at] = ph;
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
      const left = (at << 1) + 1;
      if (left >= last) break;
      let child = left;
      let cf = fs[left];
      let ch = hs[left];
      let cn = nodes[left];
      const right = left + 1;
      if (right < last) {
        const rf = fs[right];
        if (rf < cf - 1e-9) {
          child = right; cf = rf; ch = hs[right]; cn = nodes[right];
        } else if (rf <= cf + 1e-9) {
          const rh = hs[right];
          if (rh < ch - 1e-9 || (rh <= ch + 1e-9 && nodes[right] < cn)) {
            child = right; cf = rf; ch = rh; cn = nodes[right];
          }
        }
      }
      if (cf > f + 1e-9) break;
      if (cf >= f - 1e-9) {
        if (ch > h + 1e-9) break;
        if (ch >= h - 1e-9 && cn >= node) break;
      }
      nodes[at] = cn;
      fs[at] = cf;
      hs[at] = ch;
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
  const goalIndex = nearestFreeTileIndex(grid, to.x, to.y);
  if (goalIndex === -1) return undefined;
  const startIndex = nearestFreeTileIndex(grid, from.x, from.y);
  if (startIndex === -1 || startIndex === goalIndex) return undefined;
  let cache = pathCache.get(grid);
  if (!cache) { cache = new Map(); pathCache.set(grid, cache); }
  const size = grid.width * grid.height;
  const key = startIndex * size + goalIndex;
  if (cache.has(key)) return copyPath(cache.get(key));
  const path = searchPath(grid, startIndex, goalIndex);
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
  const startIndex = nearestFreeTileIndex(grid, from.x, from.y);
  if (startIndex === -1) return undefined;
  const width = grid.width;
  const height = grid.height;
  const startY = (startIndex / width) | 0;
  const startX = startIndex - startY * width;
  let cache = rangePathCache.get(grid);
  if (!cache) { cache = new Map(); rangePathCache.set(grid, cache); }
  const destX = destination.x;
  const destY = destination.y;
  const key = `${startX},${startY}|${Math.round(destX * 10)},${Math.round(destY * 10)}|${Math.round(maxRange * 10)}`;
  if (cache.has(key)) return copyPath(cache.get(key));

  const blocked = grid.blocked;
  const r = Math.ceil(maxRange);
  const minX = Math.max(0, Math.floor(destX - r));
  const maxX = Math.min(width - 1, Math.floor(destX + r));
  const minY = Math.max(0, Math.floor(destY - r));
  const maxY = Math.min(height - 1, Math.floor(destY + r));
  const goals = new Set<number>();
  for (let y = minY; y <= maxY; y++) {
    const row = y * width;
    const dy = y + 0.5 - destY;
    for (let x = minX; x <= maxX; x++) {
      if (blocked[row + x] === 1) continue;
      if (Math.hypot(x + 0.5 - destX, dy) <= maxRange) {
        goals.add(row + x);
      }
    }
  }
  if (!goals.size || goals.has(startIndex)) {
    cache.set(key, undefined);
    return undefined;
  }

  const size = width * height;
  const scratch = prepareSearch(size);
  const { gScore, parent, seen, closed, stamp } = scratch;
  const open = searchHeap;
  open.clear();

  seen[startIndex] = stamp;
  gScore[startIndex] = 0;
  parent[startIndex] = -1;
  const startH = Math.max(0, Math.hypot(Math.abs(startX + 0.5 - destX), Math.abs(startY + 0.5 - destY)) - maxRange);
  open.push(startIndex, startH, startH);

  let reached = -1;
  while (open.size) {
    const current = open.pop();
    if (goals.has(current)) { reached = current; break; }
    if (closed[current] === stamp) continue;
    closed[current] = stamp;
    const cy = (current / width) | 0;
    const cx = current - cy * width;
    const baseG = gScore[current];
    for (let dy = -1; dy <= 1; dy++) {
      const ny = cy + dy;
      if (ny < 0 || ny >= height) continue;
      const nRow = ny * width;
      for (let dx = -1; dx <= 1; dx++) {
        if (dx === 0 && dy === 0) continue;
        const nx = cx + dx;
        if (nx < 0 || nx >= width) continue;
        const neighbor = nRow + nx;
        if (blocked[neighbor] === 1) continue;
        if (dx !== 0 && dy !== 0 && (blocked[cy * width + nx] === 1 || blocked[nRow + cx] === 1)) continue;
        if (closed[neighbor] === stamp) continue;
        const cost = baseG + (dx !== 0 && dy !== 0 ? SQRT2 : 1);
        if (seen[neighbor] !== stamp || cost < gScore[neighbor] - 1e-9) {
          seen[neighbor] = stamp;
          gScore[neighbor] = cost;
          parent[neighbor] = current;
          const h = Math.max(0, Math.hypot(Math.abs(nx + 0.5 - destX), Math.abs(ny + 0.5 - destY)) - maxRange);
          open.push(neighbor, cost + h, h);
        }
      }
    }
  }

  let path: Point[] | undefined;
  if (reached !== -1) {
    let count = 0;
    for (let node = reached; node !== -1; node = parent[node]) count++;
    if (count > 1) {
      path = new Array<Point>(count - 1);
      for (let node = reached, idx = count - 2; idx >= 0; node = parent[node], idx--) {
        const ny = (node / width) | 0;
        path[idx] = { x: (node - ny * width) + 0.5, y: ny + 0.5 };
      }
    } else {
      const ny = (reached / width) | 0;
      path = [{ x: (reached - ny * width) + 0.5, y: ny + 0.5 }];
    }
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

function searchPath(grid: NavGrid, startIndex: number, goalIndex: number): Point[] | undefined {
  const width = grid.width;
  const height = grid.height;
  const size = width * height;
  const blocked = grid.blocked;
  const scratch = prepareSearch(size);
  const { gScore, parent, seen, closed, stamp } = scratch;
  const startY = (startIndex / width) | 0;
  const startX = startIndex - startY * width;
  const goalY = (goalIndex / width) | 0;
  const goalX = goalIndex - goalY * width;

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
      if (blocked[neighbor] === 0 && closed[neighbor] !== stamp
        && (seen[neighbor] !== stamp || diagCost < gScore[neighbor] - 1e-9)) {
        seen[neighbor] = stamp;
        gScore[neighbor] = diagCost;
        parent[neighbor] = current;
        const dx = cx - 1 >= goalX ? cx - 1 - goalX : goalX - (cx - 1);
        const dy = cy - 1 >= goalY ? cy - 1 - goalY : goalY - (cy - 1);
        const h = dx >= dy ? dx + OCTILE_DIAG * dy : dy + OCTILE_DIAG * dx;
        open.push(neighbor, diagCost + h, h);
      }
    }
    // 2. N (0, -1)
    if (!bN) {
      const neighbor = current - width;
      if (closed[neighbor] !== stamp
        && (seen[neighbor] !== stamp || orthoCost < gScore[neighbor] - 1e-9)) {
        seen[neighbor] = stamp;
        gScore[neighbor] = orthoCost;
        parent[neighbor] = current;
        const dx = cx >= goalX ? cx - goalX : goalX - cx;
        const dy = cy - 1 >= goalY ? cy - 1 - goalY : goalY - (cy - 1);
        const h = dx >= dy ? dx + OCTILE_DIAG * dy : dy + OCTILE_DIAG * dx;
        open.push(neighbor, orthoCost + h, h);
      }
    }
    // 3. NE (+1, -1)
    if (!bN && !bE) {
      const neighbor = current - width + 1;
      if (blocked[neighbor] === 0 && closed[neighbor] !== stamp
        && (seen[neighbor] !== stamp || diagCost < gScore[neighbor] - 1e-9)) {
        seen[neighbor] = stamp;
        gScore[neighbor] = diagCost;
        parent[neighbor] = current;
        const dx = cx + 1 >= goalX ? cx + 1 - goalX : goalX - (cx + 1);
        const dy = cy - 1 >= goalY ? cy - 1 - goalY : goalY - (cy - 1);
        const h = dx >= dy ? dx + OCTILE_DIAG * dy : dy + OCTILE_DIAG * dx;
        open.push(neighbor, diagCost + h, h);
      }
    }
    // 4. W (-1, 0)
    if (!bW) {
      const neighbor = current - 1;
      if (closed[neighbor] !== stamp
        && (seen[neighbor] !== stamp || orthoCost < gScore[neighbor] - 1e-9)) {
        seen[neighbor] = stamp;
        gScore[neighbor] = orthoCost;
        parent[neighbor] = current;
        const dx = cx - 1 >= goalX ? cx - 1 - goalX : goalX - (cx - 1);
        const dy = cy >= goalY ? cy - goalY : goalY - cy;
        const h = dx >= dy ? dx + OCTILE_DIAG * dy : dy + OCTILE_DIAG * dx;
        open.push(neighbor, orthoCost + h, h);
      }
    }
    // 5. E (+1, 0)
    if (!bE) {
      const neighbor = current + 1;
      if (closed[neighbor] !== stamp
        && (seen[neighbor] !== stamp || orthoCost < gScore[neighbor] - 1e-9)) {
        seen[neighbor] = stamp;
        gScore[neighbor] = orthoCost;
        parent[neighbor] = current;
        const dx = cx + 1 >= goalX ? cx + 1 - goalX : goalX - (cx + 1);
        const dy = cy >= goalY ? cy - goalY : goalY - cy;
        const h = dx >= dy ? dx + OCTILE_DIAG * dy : dy + OCTILE_DIAG * dx;
        open.push(neighbor, orthoCost + h, h);
      }
    }
    // 6. SW (-1, +1)
    if (!bS && !bW) {
      const neighbor = current + width - 1;
      if (blocked[neighbor] === 0 && closed[neighbor] !== stamp
        && (seen[neighbor] !== stamp || diagCost < gScore[neighbor] - 1e-9)) {
        seen[neighbor] = stamp;
        gScore[neighbor] = diagCost;
        parent[neighbor] = current;
        const dx = cx - 1 >= goalX ? cx - 1 - goalX : goalX - (cx - 1);
        const dy = cy + 1 >= goalY ? cy + 1 - goalY : goalY - (cy + 1);
        const h = dx >= dy ? dx + OCTILE_DIAG * dy : dy + OCTILE_DIAG * dx;
        open.push(neighbor, diagCost + h, h);
      }
    }
    // 7. S (0, +1)
    if (!bS) {
      const neighbor = current + width;
      if (closed[neighbor] !== stamp
        && (seen[neighbor] !== stamp || orthoCost < gScore[neighbor] - 1e-9)) {
        seen[neighbor] = stamp;
        gScore[neighbor] = orthoCost;
        parent[neighbor] = current;
        const dx = cx >= goalX ? cx - goalX : goalX - cx;
        const dy = cy + 1 >= goalY ? cy + 1 - goalY : goalY - (cy + 1);
        const h = dx >= dy ? dx + OCTILE_DIAG * dy : dy + OCTILE_DIAG * dx;
        open.push(neighbor, orthoCost + h, h);
      }
    }
    // 8. SE (+1, +1)
    if (!bS && !bE) {
      const neighbor = current + width + 1;
      if (blocked[neighbor] === 0 && closed[neighbor] !== stamp
        && (seen[neighbor] !== stamp || diagCost < gScore[neighbor] - 1e-9)) {
        seen[neighbor] = stamp;
        gScore[neighbor] = diagCost;
        parent[neighbor] = current;
        const dx = cx + 1 >= goalX ? cx + 1 - goalX : goalX - (cx + 1);
        const dy = cy + 1 >= goalY ? cy + 1 - goalY : goalY - (cy + 1);
        const h = dx >= dy ? dx + OCTILE_DIAG * dy : dy + OCTILE_DIAG * dx;
        open.push(neighbor, diagCost + h, h);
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

function isTraveling(entity: { activity?: Entity['activity'] }): boolean {
  return entity.activity === 'moving' || entity.activity === 'carrying';
}

/**
 * A unit that has reached its target and started swinging holds its ground.
 * Nudging it outward crosses the attack range margin, which discards the swing
 * in progress, so a tight group would trade hits for shoving.
 */
function isEngaged(entity: Entity): boolean {
  return entity.activity === 'attacking';
}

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

function isTaskWorking(activity: Entity['activity']): boolean {
  return activity === 'building' || activity === 'repairing' || activity === 'healing' || activity === 'converting';
}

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

interface Walker {
  unit: Entity;
  from: StepStart;
  id: number;
  owner: Entity['owner'];
  posX: number;
  posY: number;
  radius: number;
  left: number;
  solidGath: boolean;
  targetId: number;
  settling: boolean;
  working: boolean;
  taskWorking: boolean;
  nonSolidGather: boolean;
  anchored: boolean;
  resting: boolean;
  traveling: boolean;
  engaged: boolean;
  evasive: boolean;
  severe: boolean;
  severeRatio: number;
  dx: number;
  dy: number;
  x: number;
  y: number;
  obsX: number;
  obsY: number;
  obsCount: number;
  obsTieId: number;
  obsSkipPath: boolean;
  obsSameTarget: boolean;
  obsOther: boolean;
  passX: number;
  passY: number;
  passSign: number;
  passCount: number;
  passNeedSin: number;
}

const walkerPool: Walker[] = [];
const activeWalkers: Walker[] = [];
const walkerSortBuf: Walker[] = [];

/** Stable in-JS hybrid insertion + bottom-up merge sort on `walkers[0..n-1]`,
 * matching `a.left - b.left || a.id - b.id` without V8 ArrayTimSort -> JS
 * comparator boundary overhead. */
function sortWalkers(walkers: Walker[], n: number): void {
  const RUN = 16;
  for (let start = 0; start < n; start += RUN) {
    const end = start + RUN < n ? start + RUN : n;
    for (let i = start + 1; i < end; i++) {
      const cur = walkers[i]!;
      const curLeft = cur.left;
      const curId = cur.id;
      let j = i - 1;
      while (j >= start) {
        const prev = walkers[j]!;
        if (prev.left < curLeft || (prev.left === curLeft && prev.id <= curId)) break;
        walkers[j + 1] = prev;
        j--;
      }
      walkers[j + 1] = cur;
    }
  }
  if (n <= RUN) return;
  let src = walkers;
  let dst = walkerSortBuf;
  for (let width = RUN; width < n; width <<= 1) {
    const step = width << 1;
    for (let left = 0; left < n; left += step) {
      const mid = left + width < n ? left + width : n;
      const right = left + step < n ? left + step : n;
      let i = left;
      let j = mid;
      let k = left;
      while (i < mid && j < right) {
        const a = src[i]!;
        const b = src[j]!;
        if (a.left < b.left || (a.left === b.left && a.id <= b.id)) {
          dst[k++] = a;
          i++;
        } else {
          dst[k++] = b;
          j++;
        }
      }
      while (i < mid) dst[k++] = src[i++]!;
      while (j < right) dst[k++] = src[j++]!;
    }
    const tmp = src;
    src = dst;
    dst = tmp;
  }
  if (src !== walkers) {
    for (let i = 0; i < n; i++) walkers[i] = src[i]!;
  }
}

function isSolidGathererUnit(
  unit: Entity, solidPileIds: ReadonlySet<number> | undefined, includeTrees: boolean,
): boolean {
  if (unit.kind !== 'villager') return false;
  const order = unit.order;
  if (order.kind === 'gather' && solidPileIds !== undefined && solidPileIds.has(order.targetId)) return true;
  const load = unit.carrying?.node;
  return load === 'gold' || load === 'stone' || load === 'berries' || (includeTrees && load === 'tree');
}

function refusesSolidPileCheck(
  solidPiles: SolidPile[], includeTrees: boolean, isSolidGath: boolean,
  fromX: number, fromY: number, radius: number, px: number, py: number,
): boolean {
  if (solidPiles.length === 0) return false;
  return (isSolidGath || (includeTrees && !violatesSolidPile(solidPiles, fromX, fromY, radius)))
    && violatesSolidPile(solidPiles, px, py, radius);
}

function arrivingAtSolidSlotCheck(w: Walker): boolean {
  if (!w.solidGath) return false;
  const goal = w.unit.pathGoal;
  if (!goal) return false;
  const gdx = w.posX - goal.x;
  const gdy = w.posY - goal.y;
  return gdx * gdx + gdy * gdy <= 0.45 * 0.45;
}

function addPassContribution(
  w: Walker, other: Walker, ox: number, oy: number, sx: number, sy: number, share: number,
  bothSolidGath: boolean, latNeed: number, contact: number,
): void {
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
    const wdx = other.posX - wp0.x, wdy = other.posY - wp0.y;
    const cover = contact + 0.15;
    if (wdx * wdx + wdy * wdy <= cover * cover) w.obsSkipPath = true;
  }
}

function computeSidePenalty(
  state: GameState, walkers: Walker[], wLen: number, wIdx: number,
  px: number, py: number, mover: Entity, g: NavGrid,
): number {
  let penalty = 0;
  if (isBlocked(g, Math.floor(px), Math.floor(py))) penalty += 1.5;
  const mOwner = mover.owner;
  const mRad = mover.radius;
  for (let k = wIdx - 1; k >= 0; k--) {
    const o = walkers[k]!;
    const oPos = o.unit.position;
    if (px - (oPos.x + o.radius) > 1.3) break;
    if (o.traveling) continue;
    if (!sameSide(state, mOwner, o.owner) && o.owner !== 0) continue;
    const d = Math.hypot(px - oPos.x, py - oPos.y);
    const margin = mRad + o.radius + 0.65;
    if (d < margin) penalty += margin - d;
  }
  for (let k = wIdx + 1; k < wLen; k++) {
    const o = walkers[k]!;
    if (o.left - px > 1.3) break;
    if (o.traveling) continue;
    if (!sameSide(state, mOwner, o.owner) && o.owner !== 0) continue;
    const oPos = o.unit.position;
    const d = Math.hypot(px - oPos.x, py - oPos.y);
    const margin = mRad + o.radius + 0.65;
    if (d < margin) penalty += margin - d;
  }
  return penalty;
}

function isCellBlockedForAvoid(g: NavGrid, isSolidGath: boolean, tx: number, ty: number): boolean {
  return isSolidGath ? isSolidCellBlocked(g, tx, ty) : isBlocked(g, tx, ty);
}

const AVOID_SCAN_CAP = 32;
const avoidScanMin = new Float64Array(AVOID_SCAN_CAP);
const avoidScanMax = new Float64Array(AVOID_SCAN_CAP);
const avoidScanRad = new Float64Array(AVOID_SCAN_CAP);
const avoidScanOther = new Uint8Array(AVOID_SCAN_CAP);

/**
 * Target-centered open-arc side selector (#445).
 * When an approaching worker (gatherer/builder/repairer) is blocked head-on or
 * flanked by 2+ stationary co-workers around its task target, scan CCW and CW
 * around the target's ring for the nearest open angle (clear of stationary
 * blockers and terrain/solid piles). Because the blocked arc is fixed in target
 * polar coordinates, stepping toward the nearer open end monotonically shrinks
 * its angular distance each tick and eliminates left/right saddle ping-pong.
 */
function findOpenTargetArcSide(
  state: GameState, walkers: Walker[], wLen: number, wi: number,
  w: Walker, target: Entity, fromX: number, fromY: number, hx: number, hy: number,
  solidPiles: SolidPile[], includeTrees: boolean, g: NavGrid,
): number | undefined {
  const tx0 = target.position.x, ty0 = target.position.y;
  const rx0 = fromX - tx0, ry0 = fromY - ty0;
  const rFrom = Math.hypot(rx0, ry0);
  if (rFrom < 1e-4 || rFrom > 3.6) return undefined;
  const uRad = w.radius, mOwner = w.owner, targetId = w.targetId, isSolidGath = w.solidGath;
  const rRing = Math.max(target.radius + uRad + 0.12, Math.min(rFrom, target.radius + uRad + 0.32));
  const theta0 = Math.atan2(ry0, rx0);

  // Collect nearby stationary blockers around the target ring into scratch arrays.
  let bCount = 0;
  const ringReach = Math.max(rRing, rFrom) + uRad + 0.65;
  const addB = (o: Walker) => {
    if (bCount >= AVOID_SCAN_CAP || o.traveling || o.id === targetId) return;
    if (!sameSide(state, mOwner, o.owner) && o.owner !== 0) return;
    const dx = o.posX - tx0, dy = o.posY - ty0;
    if (dx > ringReach || dx < -ringReach || dy > ringReach || dy < -ringReach) return;
    avoidScanMin[bCount] = o.posX;
    avoidScanMax[bCount] = o.posY;
    avoidScanRad[bCount] = uRad + o.radius - 0.02;
    avoidScanOther[bCount] = (o.targetId === targetId && (o.working || o.taskWorking)) ? 0 : 1;
    bCount++;
  };
  for (let k = wi - 1; k >= 0; k--) {
    const o = walkers[k]!;
    if (tx0 - o.left > ringReach + 1.0) break;
    addB(o);
  }
  for (let k = wi + 1; k < wLen; k++) {
    const o = walkers[k]!;
    if (o.left - tx0 > ringReach) break;
    addB(o);
  }

  const STEP_RAD = Math.PI / 24; // 7.5 deg
  const fromTx = Math.floor(fromX), fromTy = Math.floor(fromY);
  const pointBlocked = (px: number, py: number): boolean => {
    if (refusesSolidPileCheck(solidPiles, includeTrees, isSolidGath, fromX, fromY, uRad, px, py)) return true;
    const gx = Math.floor(px), gy = Math.floor(py);
    if (gx === fromTx && gy === fromTy) return false;
    return isSolidCellBlocked(g, gx, gy);
  };
  const scanArc = (dir: 1 | -1): number => {
    for (let stepIdx = 1; stepIdx <= 47; stepIdx++) {
      const ang = theta0 + dir * stepIdx * STEP_RAD;
      const cosA = Math.cos(ang), sinA = Math.sin(ang);
      // Check both the current approach radius (to ensure path around the ring
      // isn't walled off by a tree/building) and the seating ring itself.
      const ax = tx0 + cosA * rFrom, ay = ty0 + sinA * rFrom;
      if (pointBlocked(ax, ay)) return Infinity;
      // Ensure the immediate approach step along `rFrom` does not cut through
      // a stationary sheep or unrelated blocker standing outside `rRing` (#445).
      if (stepIdx === 1) {
        let hitApproach = false;
        for (let i = 0; i < bCount; i++) {
          if (!avoidScanOther[i]) continue;
          const bx = avoidScanMin[i]!, by = avoidScanMax[i]!, br = avoidScanRad[i]!;
          const dx = ax - bx, dy = ay - by;
          if (dx * dx + dy * dy < br * br) { hitApproach = true; break; }
        }
        if (hitApproach) return Infinity;
      }
      const px = tx0 + cosA * rRing, py = ty0 + sinA * rRing;
      if (pointBlocked(px, py)) continue;
      let blocked = false;
      for (let i = 0; i < bCount; i++) {
        const bx = avoidScanMin[i]!, by = avoidScanMax[i]!, br = avoidScanRad[i]!;
        const dx = px - bx, dy = py - by;
        if (dx * dx + dy * dy < br * br) { blocked = true; break; }
      }
      if (!blocked) return stepIdx;
    }
    return Infinity;
  };

  const ccw = scanArc(1);
  const cw = scanArc(-1);
  if (!Number.isFinite(ccw) && !Number.isFinite(cw)) return undefined;
  let arcDir: 1 | -1;
  if (ccw < cw) arcDir = 1;
  else if (cw < ccw) arcDir = -1;
  else arcDir = (w.id & 1) ? 1 : -1;
  // Project target-ring tangent onto mover's +L = (-hy, hx) to obtain avoid sign.
  const tanX = -arcDir * (ry0 / rFrom);
  const tanY = arcDir * (rx0 / rFrom);
  const dotL = tanX * (-hy) + tanY * hx;
  return dotL >= 0 ? 1 : -1;
}

/** Total and worst single-pair disc penetration of `(cx, cy)` against nearby stationary walkers. */
let overlapMaxSingle = 0;
function stationaryOverlapSum(
  state: GameState, walkers: Walker[], wLen: number, wi: number,
  w: Walker, cx: number, cy: number,
): number {
  const uRad = w.radius, mOwner = w.owner, targetId = w.targetId;
  let sum = 0;
  let worst = 0;
  for (let k = wi - 1; k >= 0; k--) {
    const o = walkers[k]!;
    if (cx - (o.posX + o.radius) > uRad + 0.5) break;
    if (o.traveling || o.id === targetId) continue;
    if (!sameSide(state, mOwner, o.owner) && o.owner !== 0) continue;
    const need = uRad + o.radius;
    const d = Math.hypot(cx - o.posX, cy - o.posY);
    if (d < need) {
      const pen = need - d;
      sum += pen;
      if (pen > worst) worst = pen;
    }
  }
  for (let k = wi + 1; k < wLen; k++) {
    const o = walkers[k]!;
    if (o.left - cx > uRad + 0.5) break;
    if (o.traveling || o.id === targetId) continue;
    if (!sameSide(state, mOwner, o.owner) && o.owner !== 0) continue;
    const need = uRad + o.radius;
    const d = Math.hypot(cx - o.posX, cy - o.posY);
    if (d < need) {
      const pen = need - d;
      sum += pen;
      if (pen > worst) worst = pen;
    }
  }
  overlapMaxSingle = worst;
  return sum;
}

/** Max extra disc penetration created against any stationary neighbour by stepping from `(fromX,fromY)` to `(cx,cy)`. */
function maxNewStationaryIntrusion(
  state: GameState, walkers: Walker[], wLen: number, wi: number,
  w: Walker, fromX: number, fromY: number, cx: number, cy: number,
): number {
  const uRad = w.radius, mOwner = w.owner, targetId = w.targetId;
  let worst = 0;
  for (let k = wi - 1; k >= 0; k--) {
    const o = walkers[k]!;
    if (cx - (o.posX + o.radius) > uRad + 0.5) break;
    if (o.traveling || o.id === targetId) continue;
    if (!sameSide(state, mOwner, o.owner) && o.owner !== 0) continue;
    const need = uRad + o.radius;
    const dAfter = Math.hypot(cx - o.posX, cy - o.posY);
    if (dAfter >= need) continue;
    const dBefore = Math.hypot(fromX - o.posX, fromY - o.posY);
    const intr = Math.min(need, dBefore) - dAfter;
    if (intr > worst) worst = intr;
  }
  for (let k = wi + 1; k < wLen; k++) {
    const o = walkers[k]!;
    if (o.left - cx > uRad + 0.5) break;
    if (o.traveling || o.id === targetId) continue;
    if (!sameSide(state, mOwner, o.owner) && o.owner !== 0) continue;
    const need = uRad + o.radius;
    const dAfter = Math.hypot(cx - o.posX, cy - o.posY);
    if (dAfter >= need) continue;
    const dBefore = Math.hypot(fromX - o.posX, fromY - o.posY);
    const intr = Math.min(need, dBefore) - dAfter;
    if (intr > worst) worst = intr;
  }
  return worst;
}

function isValidTaskPosition(
  solidPiles: SolidPile[], includeTrees: boolean, isSolidGath: boolean,
  fromX: number, fromY: number, fromTx: number, fromTy: number,
  radius: number, step: number, tx0: number, ty0: number, maxReach: number,
  g: NavGrid, cx: number, cy: number,
): boolean {
  if (Math.hypot(cx - fromX, cy - fromY) > step + 1e-9) return false;
  if (Math.hypot(cx - tx0, cy - ty0) > maxReach + 1e-9) return false;
  if (refusesSolidPileCheck(solidPiles, includeTrees, isSolidGath, fromX, fromY, radius, cx, cy)) return false;
  const gx = Math.floor(cx), gy = Math.floor(cy);
  if ((gx !== fromTx || gy !== fromTy) && isCellBlockedForAvoid(g, isSolidGath, gx, gy)) return false;
  return true;
}

let avoidChosenX = 0;
let avoidChosenY = 0;

function tryAvoidVec(
  solidPiles: SolidPile[], includeTrees: boolean, isSolidGath: boolean,
  fromX: number, fromY: number, fromTx: number, fromTy: number, uRad: number,
  hx: number, hy: number, walked: number, g: NavGrid,
  fwdC: number, latC: number, sign: number,
): boolean {
  const px = fromX + (hx * fwdC - hy * sign * latC) * walked;
  const py = fromY + (hy * fwdC + hx * sign * latC) * walked;
  if (refusesSolidPileCheck(solidPiles, includeTrees, isSolidGath, fromX, fromY, uRad, px, py)) return false;
  const tx = Math.floor(px), ty = Math.floor(py);
  if ((tx !== fromTx || ty !== fromTy) && isCellBlockedForAvoid(g, isSolidGath, tx, ty)) return false;
  avoidChosenX = px;
  avoidChosenY = py;
  return true;
}

/** v16. Resolve from the proposed steps, not from a sequence of already
 * displaced neighbours. A walker steers rather than taking an extra step;
 * idle units and gatherers may walk out of a pile after arrival. Strikes
 * stay anchored. Nothing here changes a path, a task or the RNG. */
const steerSameSideMask = new Uint8Array(6);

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

  const walkers = activeWalkers;
  let wLen = 0;
  let nonResRefsCache: Entity[] | undefined;
  let nonResPresentSet: Set<Entity> | undefined;
  let presenceChecks = 0;

  try {
    for (let i = 0, uLen = units.length; i < uLen; i++) {
      const unit = units[i], from = starts[i];
      if (unit.dead || unit.unpacked || unit.packingTicks !== undefined) continue;
      const act = unit.activity;
      const engaged = meleeSpacing && act === 'attacking';
      const taskWorking = generalAvoidance && isTaskWorking(act);
      const orderKind = unit.order.kind;
      const waitingIdle = generalAvoidance && !engaged && !taskWorking
        && act === 'idle' && orderKind !== 'idle';
      const settling = (orderKind === 'idle' && act === 'idle')
        || act === 'gathering' || taskWorking;
      const traveling = act === 'moving' || act === 'carrying';
      if (!settling && !traveling && !engaged && !waitingIdle) continue;
      const posX = unit.position.x, posY = unit.position.y;
      const dx = posX - from.x, dy = posY - from.y;
      if (!settling && !engaged && !waitingIdle && !dx && !dy) continue;
      if (settling && (dx || dy)) {
        // A final short step still walks. Boarding is a transfer, not a step.
        if (nonResRefsCache === undefined) {
          if (navStepState === state && navStepCached !== undefined
            && navStepEntitiesRef === state.entities && navStepEntitiesLen === state.entities.length) {
            nonResRefsCache = navStepCached.nonResRefs;
          } else {
            nonResRefsCache = state.entities;
          }
        }
        presenceChecks++;
        let present: boolean;
        if (nonResPresentSet !== undefined) {
          present = nonResPresentSet.has(unit);
        } else if (presenceChecks >= 4 && nonResRefsCache.length <= 2048) {
          nonResPresentSet = new Set(nonResRefsCache);
          present = nonResPresentSet.has(unit);
        } else {
          const len = nonResRefsCache.length;
          const tailFloor = len > 512 ? len - 512 : 0;
          present = false;
          for (let k = len - 1; k >= tailFloor; k--) {
            if (nonResRefsCache[k] === unit) { present = true; break; }
          }
          if (!present && tailFloor > 0) {
            const headCeil = tailFloor < 64 ? tailFloor : 64;
            for (let k = 0; k < headCeil; k++) {
              if (nonResRefsCache[k] === unit) { present = true; break; }
            }
            if (!present) {
              for (let k = headCeil; k < tailFloor; k++) {
                if (nonResRefsCache[k] === unit) { present = true; break; }
              }
            }
          }
        }
        if (!present) continue;
        unit.activity = 'moving';
      }
      const working = unit.activity === 'gathering';
      const solidGath = isSolidGathererUnit(unit, solidPileIds, includeTrees);
      const nonSolidGather = generalAvoidance && working && !solidGath
        && unit.kind === 'villager' && orderKind === 'gather' && unit.lastWorked !== 'farm';
      // Allow arriving gatherers to finish spreading out, but never restart
      // travel for a worker at rest or keep pushing a loaded worker out of
      // reach. Their discs still give incoming workers something to steer by.
      const resting = holdGround && settling && !taskWorking && !nonSolidGather && !dx && !dy && !isTraveling(from);
      const anchored = (holdGround && working && !nonSolidGather && (resting || !!unit.carrying)) || engaged || waitingIdle;
      const radius = unit.radius;
      const left = posX - radius;
      const targetId = generalAvoidance ? (orderTargetId(unit.order) ?? -1) : -1;
      let w = walkerPool[wLen];
      if (w === undefined) {
        w = {
          unit, from, id: unit.id, owner: unit.owner, posX, posY, radius, left, solidGath, targetId,
          settling, working, taskWorking, nonSolidGather, anchored, resting, traveling, engaged,
          evasive: false, severe: false, severeRatio: 0, dx, dy, x: 0, y: 0,
          obsX: 0, obsY: 0, obsCount: 0, obsTieId: 0, obsSkipPath: false, obsSameTarget: false, obsOther: false,
          passX: 0, passY: 0, passSign: 0, passCount: 0, passNeedSin: 0,
        };
        walkerPool[wLen] = w;
      } else {
        w.unit = unit; w.from = from; w.id = unit.id; w.owner = unit.owner;
        w.posX = posX; w.posY = posY; w.radius = radius; w.left = left;
        w.solidGath = solidGath; w.targetId = targetId;
        w.settling = settling; w.working = working; w.taskWorking = taskWorking; w.nonSolidGather = nonSolidGather;
        w.anchored = anchored; w.resting = resting; w.traveling = traveling; w.engaged = engaged;
        w.evasive = false; w.severe = false; w.severeRatio = 0; w.dx = dx; w.dy = dy; w.x = 0; w.y = 0;
        w.obsX = 0; w.obsY = 0; w.obsCount = 0; w.obsTieId = 0; w.obsSkipPath = false; w.obsSameTarget = false; w.obsOther = false;
        w.passX = 0; w.passY = 0; w.passSign = 0; w.passCount = 0; w.passNeedSin = 0;
      }
      walkers[wLen++] = w;
    }
    walkers.length = wLen;
    if (wLen < 2) return;

    // Sweep the proposed discs; distant pairs don't need a contact test.
    sortWalkers(walkers, wLen);
    // Precompute 6-seat sameSide bitmask once per tick instead of calling sameSide per pair.
    const sameSideMask = steerSameSideMask;
    for (let a = 0; a <= 5; a++) {
      let mask = 0;
      for (let b = 0; b <= 5; b++) {
        if (sameSide(state, a as Entity['owner'], b as Entity['owner'])) mask |= (1 << b);
      }
      sameSideMask[a] = mask;
    }
    const isSameSideFast = (a: number, b: number): boolean =>
      a >= 0 && a <= 5 && b >= 0 && b <= 5 ? ((sameSideMask[a] & (1 << b)) !== 0) : sameSide(state, a as Entity['owner'], b as Entity['owner']);
    const sweepPad = generalAvoidance ? AVOID_OBS_PAD : 0;
    for (let i = 0; i < wLen; i++) {
      const a = walkers[i];
      const aPosX = a.posX, aPosY = a.posY, aRad = a.radius;
      const right = aPosX + aRad + sweepPad;
      for (let j = i + 1; j < wLen; j++) {
        const b = walkers[j];
        if (b.left >= right) break;
        const dy = b.posY - aPosY;
        const contact = aRad + b.radius;
        const maxContact = contact + sweepPad;
        if (dy >= maxContact || dy <= -maxContact) continue;
        const dx = b.posX - aPosX;
        const squared = dx * dx + dy * dy;
        if (squared >= maxContact * maxContact) continue;

        // v18: an engaged allied strike anchors its ground while incoming
        // same-side walkers steer around it instead of stacking on the target.
        const anchoredPair = a.engaged || b.engaged;
        let solo: Walker | undefined;
        let pairMode: 'legacy' | 'obs' | 'pass' | 'task' = 'legacy';
        if (anchoredPair) {
          if (a.engaged && b.engaged) continue;
          const other = a.engaged ? b : a;
          if (!other.traveling || !isSameSideFast(a.owner, b.owner)) continue;
          solo = other;
        } else if (generalAvoidance && (a.traveling !== b.traveling)) {
          // #439(b1/b2): moving unit passing a stationary ally or Gaia unit.
          const mover = a.traveling ? a : b;
          const obs = a.traveling ? b : a;
          if (!isSameSideFast(mover.owner, obs.owner) && obs.owner !== 0) continue;
          if (mover.targetId === obs.id) continue;
          if (obstacleAtMoveGoal(state, mover.unit, obs.unit, contact)) continue;
          // A solid gatherer navigating a tight resource cluster beside a
          // stationary co-gatherer already respects solidWorkSlot / solidWorkLegal
          // spacing; avoid deflecting it off the cluster rim or drop-off path.
          if (obs.working && mover.solidGath && obs.solidGath) continue;
          solo = mover;
          pairMode = 'obs';
        } else if (generalAvoidance && a.traveling && b.traveling
          && (a.dx * b.dx + a.dy * b.dy <= 0)) {
          // Friendly opposing/crossing traffic, or a mover passing a moving Gaia animal.
          const friendly = isSameSideFast(a.owner, b.owner);
          const aGaia = a.owner === 0, bGaia = b.owner === 0;
          if (!friendly && !aGaia && !bGaia) continue;
          if (a.targetId === b.id || b.targetId === a.id) continue;
          if (friendly && (arrivingAtSolidSlotCheck(a) || arrivingAtSolidSlotCheck(b))) continue;
          if (friendly && a.solidGath && b.solidGath) {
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
        } else if (generalAvoidance && (a.taskWorking || b.taskWorking || a.nonSolidGather || b.nonSolidGather)) {
          // #439(a) & #445: co-builders/repairers/healers/converters and
          // non-solid gatherers (sheep/deer/boar/fish) separate within work
          // reach around their target instead of being shoved outside reach.
          const aWork = a.taskWorking || a.nonSolidGather;
          const bWork = b.taskWorking || b.nonSolidGather;
          if (aWork && bWork) {
            // Resolve co-worker pairs mutually so already-arrived workers sitting
            // near maxReach yield tangentially when another worker arrives rather
            // than pinning newcomers in a wedge at the outer rim (#439, #445).
            pairMode = 'task';
          } else {
            const worker = aWork ? a : b;
            const other = aWork ? b : a;
            if (!isSameSideFast(worker.owner, other.owner) && other.owner !== 0) continue;
            if (worker.targetId === other.id) continue;
            // Gaia animals and anchored gatherers stay put while the worker adjusts.
            if (other.owner === 0 || other.working || other.anchored) {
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
            && (!isSameSideFast(a.owner, b.owner) || a.dx * b.dx + a.dy * b.dy <= 0))) continue;
        }
        const effContact = pairMode === 'obs' ? maxContact : contact;
        if (pairMode !== 'obs' && sweepPad !== 0 && squared >= contact * contact) continue;
        const gap = effContact - Math.sqrt(squared);
        if (gap < (solo ? 1e-5 : 2e-5)) continue;
        // Retain the #83 symmetry breaker, without choosing a fixed axis.
        const bias = 1e-6;
        const idA = a.id;
        const idB = b.id;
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
            const toObsX = obs.posX - mover.from.x;
            const toObsY = obs.posY - mover.from.y;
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
          mover.obsTieId ^= obs.id;
          if (mover.targetId >= 0 && obs.targetId === mover.targetId && (obs.working || obs.taskWorking)) {
            mover.obsSameTarget = true;
          } else if (gap > AVOID_OBS_PAD * 0.5) {
            mover.obsOther = true;
          }
          // If this stationary unit sits on top of mover's next intermediate A*
          // tile-center waypoint, mark it so mover skips straight to path[1]
          // instead of diving back into obs just to tag the obstructed center.
          const wp0 = mover.unit.path && mover.unit.path.length > 1 ? mover.unit.path[0] : undefined;
          if (wp0) {
            const wdx = obs.posX - wp0.x, wdy = obs.posY - wp0.y;
            const cover = contact + 0.15;
            if (wdx * wdx + wdy * wdy <= cover * cover) mover.obsSkipPath = true;
          }
          continue;
        }
        if (pairMode === 'pass') {
          const bothSolidGath = a.solidGath && b.solidGath;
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
          if (solo === a) addPassContribution(a, b, -rx, -ry, -steerX, -steerY, gap, bothSolidGath, latNeed, contact);
          else if (solo === b) addPassContribution(b, a, rx, ry, steerX, steerY, gap, bothSolidGath, latNeed, contact);
          else {
            const halfGap = gap / 2;
            addPassContribution(a, b, -rx, -ry, -steerX, -steerY, halfGap, bothSolidGath, latNeed, contact);
            addPassContribution(b, a, rx, ry, steerX, steerY, halfGap, bothSolidGath, latNeed, contact);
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
        // A pair of solid gatherers overlapped past half of contact smoothly
        // unstacks across [0.50, 0.70] of contact from quarter-stride to full
        // stride so there is no discontinuous step cliff at contact/2 (#365, #413, #445).
        if (severeUnstack && !solo && gap + gap > contact
          && a.solidGath && b.solidGath) {
          const ratio = gap / contact;
          a.severe = true; b.severe = true;
          if (ratio > a.severeRatio) a.severeRatio = ratio;
          if (ratio > b.severeRatio) b.severeRatio = ratio;
        }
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
    const gridIsFn = typeof grid === 'function';
    let nonResById: Map<number, Entity> | undefined;
    let siteCompleting: Map<number, boolean> | undefined;

    for (let wi = 0; wi < wLen; wi++) {
      const w = walkers[wi]!;
      const x = w.x, y = w.y, obsCount = w.obsCount, passCount = w.passCount;
      if (w.anchored || (!x && !y && !obsCount && !passCount)) continue;
      const unit = w.unit, from = w.from;
      const dx = w.dx, dy = w.dy;
      const settling = w.settling, taskWorking = w.taskWorking;
      const walked = Math.hypot(dx, dy);
      const step = settling
        ? (v20ArcCap ? Math.max(unitRulesForEntity(state, unit).speed * TICK_SECONDS, walked)
          : unitRulesForEntity(state, unit).speed * TICK_SECONDS)
        : walked;
      if (!step) continue;
      if (taskWorking || w.nonSolidGather) {
        // #439(a) & #445: spread co-builders/repairers/healers/converters and
        // non-solid gatherers cleanly to full disc contact without pushing them
        // out of work reach or into walls. Hysteresis prevents sub-millitile
        // micro-nudges from flickering a settled worker between work and walk.
        const pushLen = Math.hypot(x, y);
        const minPush = w.nonSolidGather
          ? (isTraveling(from) ? 2e-3 : 2.5e-2)
          : (isTraveling(from) ? 1.5e-3 : 4e-3);
        if (pushLen < minPush) continue;
        const targetId = w.targetId;
        if (targetId < 0) continue;
        if (nonResById === undefined) {
          nonResById = new Map();
          const nonRes = nonResRefsCache ?? ensureSyncedObstacleCache(state).nonResRefs;
          for (let i = 0, len = nonRes.length; i < len; i++) {
            const e = nonRes[i]!;
            nonResById.set(e.id, e);
          }
        }
        let target = nonResById.get(targetId);
        if (!target && w.nonSolidGather) {
          // Shore fish lives in the resource list rather than nonResRefs.
          const allEntities = state.entities;
          for (let i = 0, len = allEntities.length; i < len; i++) {
            if (allEntities[i]!.id === targetId) { target = allEntities[i]!; break; }
          }
        }
        if (!target || (target.dead && !(w.nonSolidGather && (target.amount ?? 0) > 0))) continue;
        if (w.nonSolidGather && target.kind === 'farm') continue;
        // Do not flip `activity` from `building` to `moving` on the exact tick a
        // foundation completes, or post-separation farm-claim and #79/#430
        // `workAfterBuilding()` handoffs will skip participating builders.
        if (unit.order.kind === 'build' && target.buildProgress !== undefined) {
          if (siteCompleting === undefined) siteCompleting = new Map();
          let done = siteCompleting.get(target.id);
          if (done === undefined) {
            let builders = 0;
            for (let k = 0; k < wLen; k++) {
              const o = walkers[k]!;
              if (o.taskWorking && o.unit.order.kind === 'build' && o.targetId === target.id) builders++;
            }
            const seconds = buildingRulesFor(state, target.owner, target.kind as BuildingKind).buildSeconds;
            const delta = builders > 0 && seconds > 0 ? TICK_SECONDS * (builders + 2) / (3 * seconds) : 0;
            done = target.buildProgress + delta >= 1 - 1e-12;
            siteCompleting.set(target.id, done);
          }
          if (done) continue;
        }
        const tx0 = target.position.x, ty0 = target.position.y;
        const rFrom = Math.hypot(from.x - tx0, from.y - ty0);
        const orderKind = unit.order.kind;
        const maxReach = orderKind === 'gather'
          ? w.radius + target.radius + 0.3 - 1e-4
          : orderKind === 'build' || orderKind === 'repair'
            ? w.radius + target.radius + 0.4 - 1e-4
            : orderKind === 'heal'
              ? Math.max(rFrom, w.radius + target.radius + (unitRulesForEntity(state, unit).heal?.range ?? 0) + target.radius - 1e-4)
              : rFrom; // converting: never increase distance beyond current in-range distance
        const g = gridIsFn ? (grid as (entity: Entity) => NavGrid)(unit) : (grid as NavGrid);
        const fromX = from.x, fromY = from.y;
        const fromTx = Math.floor(fromX), fromTy = Math.floor(fromY);
        const uRad = w.radius, uSolidGath = w.solidGath;
        const moveLen = Math.min(step, pushLen);
        let chosenX: number | undefined, chosenY: number | undefined;
        const directX = fromX + (x / pushLen) * moveLen;
        const directY = fromY + (y / pushLen) * moveLen;
        if (isValidTaskPosition(solidPiles, includeTrees, uSolidGath, fromX, fromY, fromTx, fromTy, uRad, step, tx0, ty0, maxReach, g, directX, directY)) {
          chosenX = directX; chosenY = directY;
        } else {
          // First try radial projection onto the reach boundary if the direct
          // step only spilled outside maxReach and preserves meaningful motion.
          const pdx = directX - tx0, pdy = directY - ty0;
          const pd = Math.hypot(pdx, pdy);
          if (pd > maxReach && pd > 1e-9) {
            let cx = tx0 + pdx * (maxReach / pd);
            let cy = ty0 + pdy * (maxReach / pd);
            let sLen = Math.hypot(cx - fromX, cy - fromY);
            if (sLen > step) {
              cx = fromX + (cx - fromX) * (step / sLen);
              cy = fromY + (cy - fromY) * (step / sLen);
              sLen = step;
            }
            const projMin = w.nonSolidGather ? Math.max(minPush, moveLen * 0.45) : 1e-4;
            if (sLen >= projMin && isValidTaskPosition(solidPiles, includeTrees, uSolidGath, fromX, fromY, fromTx, fromTy, uRad, step, tx0, ty0, maxReach, g, cx, cy)) {
              chosenX = cx; chosenY = cy;
            }
          }
          // Otherwise slide tangentially around the foundation/target perimeter.
          // Require strict overlap reduction without stepping deeper into any
          // neighbour so a worker wedged between two fixed blockers stays seated
          // rather than bouncing left/right (#445).
          if (chosenX === undefined && rFrom > 1e-6) {
            const baseOverlap = stationaryOverlapSum(state, walkers, wLen, wi, w, fromX, fromY);
            const baseMax = overlapMaxSingle;
            const rx = (fromX - tx0) / rFrom, ry = (fromY - ty0) / rFrom;
            const txv = -ry, tyv = rx;
            const pTan = x * txv + y * tyv;
            const prefSign = Math.abs(pTan) > 1e-5 ? (pTan > 0 ? 1 : -1) : ((w.id & 1) ? 1 : -1);
            const targetR = Math.min(rFrom, maxReach);
            const improvesOverlap = (qx: number, qy: number): boolean => {
              const nextSum = stationaryOverlapSum(state, walkers, wLen, wi, w, qx, qy);
              return nextSum < baseOverlap - 1e-5 && overlapMaxSingle <= baseMax + 1e-5;
            };
            for (let si = 0; si < 2; si++) {
              const sign = si === 0 ? prefSign : -prefSign;
              let cx = fromX + txv * sign * moveLen;
              let cy = fromY + tyv * sign * moveLen;
              const cd = Math.hypot(cx - tx0, cy - ty0);
              if (cd > targetR && cd > 1e-9) {
                cx = tx0 + (cx - tx0) * (targetR / cd);
                cy = ty0 + (cy - ty0) * (targetR / cd);
              }
              const sLen = Math.hypot(cx - fromX, cy - fromY);
              if (sLen > step) {
                cx = fromX + (cx - fromX) * (step / sLen);
                cy = fromY + (cy - fromY) * (step / sLen);
              }
              if (sLen > 1e-4
                && isValidTaskPosition(solidPiles, includeTrees, uSolidGath, fromX, fromY, fromTx, fromTy, uRad, step, tx0, ty0, maxReach, g, cx, cy)
                && improvesOverlap(cx, cy)) {
                chosenX = cx; chosenY = cy; break;
              }
              // Also try angling slightly outward along the corner if hugging the footprint edge.
              const ox = txv * sign * 0.8 + rx * 0.6;
              const oy = tyv * sign * 0.8 + ry * 0.6;
              let bx = fromX + ox * moveLen;
              let by = fromY + oy * moveLen;
              const bd = Math.hypot(bx - tx0, by - ty0);
              if (bd > maxReach && bd > 1e-9) {
                bx = tx0 + (bx - tx0) * (maxReach / bd);
                by = ty0 + (by - ty0) * (maxReach / bd);
              }
              const bLen = Math.hypot(bx - fromX, by - fromY);
              if (bLen > step) {
                bx = fromX + (bx - fromX) * (step / bLen);
                by = fromY + (by - fromY) * (step / bLen);
              }
              if (bLen > 1e-4
                && isValidTaskPosition(solidPiles, includeTrees, uSolidGath, fromX, fromY, fromTx, fromTy, uRad, step, tx0, ty0, maxReach, g, bx, by)
                && improvesOverlap(bx, by)) {
                chosenX = bx; chosenY = by; break;
              }
            }
          }
        }
        if (chosenX === undefined || chosenY === undefined) continue;
        if (w.nonSolidGather) {
          const finalLen = Math.hypot(chosenX - fromX, chosenY - fromY);
          if (finalLen < minPush) continue;
          // Critically damp chain propagation around a crowded ring: if stepping
          // at full `finalLen` intrudes deeply into an adjacent stationary worker
          // ahead, damp once so the wave transmits smoothly without bouncing
          // back and forth between neighbours (#445).
          if (maxNewStationaryIntrusion(state, walkers, wLen, wi, w, fromX, fromY, chosenX, chosenY) > 5e-3) {
            const dxC = chosenX - fromX, dyC = chosenY - fromY;
            const dampedX = fromX + dxC * 0.45, dampedY = fromY + dyC * 0.45;
            if (finalLen * 0.45 >= minPush
              && isValidTaskPosition(solidPiles, includeTrees, uSolidGath, fromX, fromY, fromTx, fromTy, uRad, step, tx0, ty0, maxReach, g, dampedX, dampedY)) {
              chosenX = dampedX; chosenY = dampedY;
            }
          }
        }
        const proposed = separationObserver ? { ...unit.position } : undefined;
        unit.position.x = chosenX;
        unit.position.y = chosenY;
        unit.activity = 'moving';
        if (proposed) notifyMotionObserver(separationObserver!, state, {
          entityId: w.id, from: proposed, to: { x: chosenX, y: chosenY },
        });
        continue;
      }
      if (w.evasive) {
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
        if (refusesSolidPileCheck(solidPiles, includeTrees, w.solidGath, from.x, from.y, w.radius, px, py)) continue;
        const tx = Math.floor(px), ty = Math.floor(py);
        if ((tx !== Math.floor(from.x) || ty !== Math.floor(from.y))
          && isBlocked(gridIsFn ? (grid as (entity: Entity) => NavGrid)(unit) : (grid as NavGrid), tx, ty)) continue;
        const proposed = separationObserver ? { ...unit.position } : undefined;
        unit.position.x = px;
        unit.position.y = py;
        if (proposed) notifyMotionObserver(separationObserver!, state, {
          entityId: w.id, from: proposed, to: { x: px, y: py },
        });
        continue;
      }
      if ((obsCount > 0 || passCount > 0) && walked > 1e-12) {
        // #439(b1/b2), #427 moving-pairs & #445 anti-flicker: steer smoothly
        // around stationary units/Gaia and opposing friendly movers while
        // maintaining forward progress and strictly obeying both net-step and
        // separation-chord caps without halo-edge or two-obstacle ping-pong.
        const hx = dx / walked, hy = dy / walked;
        const g = gridIsFn ? (grid as (entity: Entity) => NavGrid)(unit) : (grid as NavGrid);
        const fromX = from.x, fromY = from.y;
        const fromTx = Math.floor(fromX), fromTy = Math.floor(fromY);
        const uRad = w.radius, isSolidGath = w.solidGath;
        // Keep stationary obstacle avoidance pure so co-traveller pushes never
        // flip which side of a sheep or seated worker the mover skirts (#445).
        const ox = obsCount > 0 ? (w.obsX + w.passX) : (w.passX + x * 0.25);
        const oy = obsCount > 0 ? (w.obsY + w.passY) : (w.passY + y * 0.25);
        const olen = Math.hypot(ox, oy);
        let chosenX: number | undefined, chosenY: number | undefined;
        if (olen > 1e-12) {
          const rnX = ox / olen, rnY = oy / olen;
          const dotHO = hx * rnX + hy * rnY;
          const lat = hx * rnY - hy * rnX;
          const passNeedSin = w.passNeedSin;
          // Smooth deflection ramp across the outer AVOID_OBS_PAD halo so grazing
          // the halo curves gently instead of snapping 0 deg <-> 60 deg every tick.
          let needSin: number;
          if (obsCount === 0 && passNeedSin > 0) {
            needSin = passNeedSin;
          } else if (obsCount > 0) {
            // A solid gatherer already stepping onto its uncontested slot need
            // only avoid true physical contact, not a soft halo from a nearby sheep.
            const nearSolidSlot = isSolidGath && arrivingAtSolidSlotCheck(w)
              && unit.pathGoal !== undefined
              && Math.hypot(fromX - unit.pathGoal.x, fromY - unit.pathGoal.y) <= 0.25;
            if (nearSolidSlot && olen <= AVOID_OBS_PAD) {
              needSin = passNeedSin;
            } else {
              const rampWidth = AVOID_OBS_PAD * 0.25;
              const haloRamp = Math.min(1, olen / rampWidth);
              const pen = Math.max(0, olen - rampWidth);
              const obsNeed = dotHO < 0
                ? (-dotHO) * haloRamp + Math.min(1, pen / walked)
                : Math.min(1, pen / walked);
              needSin = Math.max(passNeedSin, obsNeed);
            }
          } else {
            needSin = Math.max(passNeedSin, Math.max(0, -dotHO + Math.min(1, olen / walked)));
          }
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
              // When blocked at the work perimeter by stationary co-workers on
              // the same gather/build/repair target, pick the nearer open arc
              // around the target perimeter consistently (no |lat| handoff
              // boundary that can flip-flop on alternate ticks, #445).
              const orderKind = unit.order.kind;
              let arcSide: number | undefined;
              if (w.obsSameTarget && !w.obsOther && w.targetId >= 0
                && (orderKind === 'gather' || orderKind === 'build' || orderKind === 'repair')) {
                if (nonResById === undefined) {
                  nonResById = new Map();
                  const nonRes = nonResRefsCache ?? ensureSyncedObstacleCache(state).nonResRefs;
                  for (let i = 0, len = nonRes.length; i < len; i++) {
                    const e = nonRes[i]!;
                    nonResById.set(e.id, e);
                  }
                }
                const target = nonResById.get(w.targetId);
                if (target) {
                  arcSide = findOpenTargetArcSide(
                    state, walkers, wLen, wi, w, target, fromX, fromY, hx, hy, solidPiles, includeTrees, g,
                  );
                }
              }
              if (arcSide !== undefined) {
                prefSign = arcSide;
              } else if (Math.abs(lat) >= 0.04) {
                // Once off-center by >= 0.04 (~1 step), commit monotonically to
                // the clear lateral side so passing a sheep or stationary ally
                // never flips across its center (#439, #445).
                prefSign = lat > 0 ? 1 : -1;
              } else {
                const lx = -hy, ly = hx;
                const aheadX = fromX + hx * 0.4, aheadY = fromY + hy * 0.4;
                const leftPen = computeSidePenalty(state, walkers, wLen, wi, aheadX + lx * 0.55, aheadY + ly * 0.55, unit, g);
                const rightPen = computeSidePenalty(state, walkers, wLen, wi, aheadX - lx * 0.55, aheadY - ly * 0.55, unit, g);
                if (Math.abs(leftPen - rightPen) > 0.05) prefSign = leftPen < rightPen ? 1 : -1;
                else if (Math.abs(lat) > 0.01) prefSign = lat > 0 ? 1 : -1;
                else prefSign = (w.id & 1) ? 1 : -1;
              }
            } else {
              prefSign = w.passSign !== 0 ? (w.passSign > 0 ? 1 : -1) : 1;
            }
            let picked = false;
            const steep = obsCount > 0 && !isSolidGath && dotHO < -0.60 && olen > AVOID_OBS_PAD;
            // Try gentler angles on the chosen side before ever flipping 120 deg
            // to the opposite side (#445).
            if (steep) {
              picked = tryAvoidVec(solidPiles, includeTrees, isSolidGath, fromX, fromY, fromTx, fromTy, uRad, hx, hy, walked, g, AVOID_STEEP_FWD, AVOID_STEEP_LAT, prefSign)
                || tryAvoidVec(solidPiles, includeTrees, isSolidGath, fromX, fromY, fromTx, fromTy, uRad, hx, hy, walked, g, cosA, sinA, prefSign)
                || tryAvoidVec(solidPiles, includeTrees, isSolidGath, fromX, fromY, fromTx, fromTy, uRad, hx, hy, walked, g, AVOID_COS30, AVOID_SIN30, prefSign)
                || tryAvoidVec(solidPiles, includeTrees, isSolidGath, fromX, fromY, fromTx, fromTy, uRad, hx, hy, walked, g, AVOID_STEEP_FWD, AVOID_STEEP_LAT, -prefSign)
                || tryAvoidVec(solidPiles, includeTrees, isSolidGath, fromX, fromY, fromTx, fromTy, uRad, hx, hy, walked, g, cosA, sinA, -prefSign)
                || tryAvoidVec(solidPiles, includeTrees, isSolidGath, fromX, fromY, fromTx, fromTy, uRad, hx, hy, walked, g, AVOID_COS30, AVOID_SIN30, -prefSign);
            } else {
              picked = tryAvoidVec(solidPiles, includeTrees, isSolidGath, fromX, fromY, fromTx, fromTy, uRad, hx, hy, walked, g, cosA, sinA, prefSign)
                || (sinA > AVOID_SIN30 && tryAvoidVec(solidPiles, includeTrees, isSolidGath, fromX, fromY, fromTx, fromTy, uRad, hx, hy, walked, g, AVOID_COS30, AVOID_SIN30, prefSign))
                || tryAvoidVec(solidPiles, includeTrees, isSolidGath, fromX, fromY, fromTx, fromTy, uRad, hx, hy, walked, g, cosA, sinA, -prefSign)
                || (sinA > AVOID_SIN30 && tryAvoidVec(solidPiles, includeTrees, isSolidGath, fromX, fromY, fromTx, fromTy, uRad, hx, hy, walked, g, AVOID_COS30, AVOID_SIN30, -prefSign));
            }
            if (picked) {
              chosenX = avoidChosenX;
              chosenY = avoidChosenY;
            }
          }
        }
        if (chosenX !== undefined && chosenY !== undefined) {
          // Advance past an obstructed intermediate A* tile-center waypoint when
          // path[1] is directly reachable without corner-cutting, so the mover
          // glides past the stationary unit instead of turning back into it.
          if (w.obsSkipPath && unit.path && unit.path.length > 1) {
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
            entityId: w.id, from: proposed, to: { x: chosenX, y: chosenY },
          });
          continue;
        }
        if (!x && !y) continue;
      }
      // A stacked v20 gatherer unstacks smoothly across [0.25, 0.50] contact
      // overlap from its proposed walking endpoint (#365, #413, #445) while
      // never cancelling forward motion into a backward heading snap.
      if (severeUnstack && w.severe && !settling) {
        const push = Math.hypot(x, y);
        const stride = unitRulesForEntity(state, unit).speed * TICK_SECONDS;
        if (push > 1e-12 && walked < stride + 1e-12) {
          const ux = x / push, uy = y / push;
          const along = dx * ux + dy * uy;
          const room = Math.max(0, along * along + stride * stride - walked * walked);
          const blend = Math.min(1, Math.max(0, (w.severeRatio - 0.50) / 0.20));
          const maxYield = stride * (0.25 + 0.75 * blend);
          let give = Math.min(push, maxYield, -along + Math.sqrt(room));
          // Avoid pushing straight backward through the walking vector, which
          // cancels net displacement to ~0 and flips facing backward for 1 tick.
          if (along < -1e-9 && walked > 1e-9) {
            const maxBack = (walked * 0.65) / (-along / walked);
            if (give > maxBack) give = maxBack;
          }
          if (give > 1e-12) {
            const px = unit.position.x + ux * give, py = unit.position.y + uy * give;
            const tx = Math.floor(px), ty = Math.floor(py);
            const g = gridIsFn ? (grid as (entity: Entity) => NavGrid)(unit) : (grid as NavGrid);
            const blockedTile = (tx !== Math.floor(from.x) || ty !== Math.floor(from.y))
              && isCellBlockedForAvoid(g, w.solidGath, tx, ty);
            if (!blockedTile && !refusesSolidPileCheck(solidPiles, includeTrees, w.solidGath, from.x, from.y, w.radius, px, py)) {
              const proposed = separationObserver ? { ...unit.position } : undefined;
              unit.position.x = px;
              unit.position.y = py;
              if (proposed) notifyMotionObserver(separationObserver!, state, {
                entityId: w.id, from: proposed, to: { x: px, y: py },
              });
              continue;
            }
          }
        }
      }
      // Do not knock a solid gatherer off its final sub-2-millitile slot tap (#445).
      if (generalAvoidance && w.solidGath && !settling && walked < 2e-3 && arrivingAtSolidSlotCheck(w)) continue;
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
      if (w.resting) {
        if (length < step) continue;
        const r = w.radius;
        if (length < r / 2) {
          const g = gridIsFn ? (grid as (entity: Entity) => NavGrid)(unit) : (grid as NavGrid);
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
      if (refusesSolidPileCheck(solidPiles, includeTrees, w.solidGath, from.x, from.y, w.radius, px, py)) continue;
      // A spawn can be outside a footprint yet inside its rasterized tile.
      // As in moveDirect, allow motion within that tile, not into a new one.
      const tx = Math.floor(px), ty = Math.floor(py);
      if ((tx !== Math.floor(from.x) || ty !== Math.floor(from.y))
        && isBlocked(gridIsFn ? (grid as (entity: Entity) => NavGrid)(unit) : (grid as NavGrid), tx, ty)) continue;
      const proposed = separationObserver ? { ...unit.position } : undefined;
      unit.position.x = px;
      unit.position.y = py;
      if (settling && !w.engaged) unit.activity = 'moving';
      if (proposed) notifyMotionObserver(separationObserver!, state, {
        entityId: w.id, from: proposed, to: { x: px, y: py },
      });
    }
  } finally {
    // Release entity/start references so the module-level pool never retains dead GameStates.
    for (let i = 0; i < wLen; i++) {
      const w = walkers[i]!;
      w.unit = undefined as unknown as Entity;
      w.from = undefined as unknown as StepStart;
    }
    walkers.length = 0;
    if (walkerSortBuf.length > 0) walkerSortBuf.length = 0;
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
