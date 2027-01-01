/**
 * Authoritative per-player visibility: explored tiles, currently-visible
 * tiles recomputed from line of sight, and last-seen memory of non-owned
 * entities. Observations and the viewer read only this state.
 */
import { isBuilding, isUnit, lingersInFog } from './data';
import { activeRulesStepEpoch, buildingRulesForEntity, playerAttributeFor, unitRulesForEntity, withRulesCache } from './rules';
import { rulesForPlayer } from './civilizations';
import { hasGarrisonFlag } from './garrison';
import { armySeat, isOccupied, occupiedSeats, sameSide, seatRecords, seatValue, visibilityFor } from './army-teams';
import type { Entity, GameState, PlayerId, SeatMap } from './types';

export interface RememberedEntity {
  id: number;
  kind: Entity['kind'];
  owner: Entity['owner'];
  x: number;
  y: number;
  hp: number;
  maxHp: number;
  resource?: Entity['resourceKind'];
  node?: Entity['node'];
  amount?: number;
  buildProgress?: number;
  lastSeenAt: number; // tick
  /** Last-seen occupancy flag, including stored relics; never live hidden contents. */
  hasGarrison?: boolean;
}

export interface PlayerVisibility {
  explored: number[]; // width*height, 0/1
  visible: number[]; // width*height, 0/1, recomputed every tick
  memory: Record<number, RememberedEntity>;
}

export function createVisibility(state: GameState): SeatMap<PlayerVisibility> {
  const size = state.width * state.height;
  // One fog per occupied seat, ascending: legacy games get exactly seats 1
  // and 2 in this order (snapshots and checksums unchanged); an army match
  // (#374) gets one per roster seat.
  return seatRecords(occupiedSeats(state), () => ({
    explored: new Array(size).fill(0), visible: new Array(size).fill(0), memory: {},
  }));
}

export function lineOfSightOf(state: GameState, entity: Entity): number {
  // Researched rules, not the base table: Town Watch is a lineOfSight effect
  // on every building, and reading state.rules here left it doing nothing
  // (issue #29 -- the same shape as #26, where combat read the base table).
  if (isUnit(entity.kind)) {
    return unitRulesForEntity(state, entity).lineOfSight;
  }
  // A foundation is a claim on the ground, not a garrison: it sees nothing
  // until it is finished. The DAT carries one `line_of_sight` per unit and no
  // construction-time variant, so this rule is the reference's observed
  // behaviour rather than an imported number -- see docs/ledger.md.
  if (isBuilding(entity.kind)) {
    if (entity.buildProgress !== undefined) return 0;
    return buildingRulesForEntity(state, entity).lineOfSight;
  }
  return 0;
}

const tileIndex = (state: GameState, x: number, y: number) => y * state.width + x;

/** RememberedEntity snapshots created with canonical property order (`remember()`). */
const canonicalMemObj = new WeakSet<RememberedEntity>();
/** Verified clean Gaia resource RememberedEntity objects (matching x/y/maxHp/resource/node/owner=0/kind='resource'/no bp/no gar). */
const cleanGaiaMemObj = new WeakSet<RememberedEntity>();

function buildRememberedSnapshot(
  tick: number,
  entity: Entity,
  rx: number,
  ry: number,
  hp: number,
  amt: number | undefined,
  bp: number | undefined,
  hasGar: boolean,
): RememberedEntity {
  const snapshot: RememberedEntity = {
    id: entity.id,
    kind: entity.kind,
    owner: entity.owner,
    x: rx,
    y: ry,
    hp,
    maxHp: entity.maxHp,
    lastSeenAt: tick,
  };
  if (entity.resourceKind) snapshot.resource = entity.resourceKind;
  if (entity.node) snapshot.node = entity.node;
  if (amt !== undefined) snapshot.amount = amt;
  if (bp !== undefined) snapshot.buildProgress = bp;
  if (hasGar) snapshot.hasGarrison = true;
  canonicalMemObj.add(snapshot);
  return snapshot;
}

/** Tile-bucketed spatial index of in-bounds Gaia `kind === 'resource'` entities
 * (`owner === 0`) alongside all remaining entities in ascending `state.entities`
 * order. Validated once per step epoch (and on every call outside `withRulesCache`)
 * so mid-tick or external position/owner/kind/array mutations immediately rebuild. */
export interface SpatialEntityIndex {
  width: number;
  height: number;
  entitiesLen: number;
  resCount: number;
  resIndices: Int32Array;
  resRefs: Entity[];
  resX: Float64Array;
  resY: Float64Array;
  tileHead: Int32Array;
  resNext: Int32Array;
  nonResIndices: number[];
  nonResRefs: Entity[];
}

interface CachedSpatialEntry {
  index: SpatialEntityIndex;
  validatedEpoch: number;
  lastTick: number;
  resTile: Int32Array;
  resRx: Float64Array;
  resRy: Float64Array;
  lingersRules: GameState['rules'] | undefined;
  resLingers: Uint8Array | undefined;
}

const spatialIndexCache = new WeakMap<readonly Entity[], CachedSpatialEntry>();
const spatialMetaByIndex = new WeakMap<SpatialEntityIndex, CachedSpatialEntry>();
/** Above this resource count, static Gaia resources use O(1) 9-point sentinel checks on steady ticks (>1)
 * while non-resources and appended tails are always verified in full (#438). */
const SPATIAL_FULL_RES_SCAN_LIMIT = 512;

function validResAt(cached: SpatialEntityIndex, entities: readonly Entity[], k: number): boolean {
  const e = entities[cached.resIndices[k]];
  if (e !== cached.resRefs[k] || e.owner !== 0 || e.kind !== 'resource') return false;
  const pos = e.position;
  return pos.x === cached.resX[k] && pos.y === cached.resY[k];
}

function validSpatialEntityIndex(
  cached: SpatialEntityIndex,
  entities: readonly Entity[],
  width: number,
  height: number,
  fullResScan: boolean,
): boolean {
  if (cached.width !== width || cached.height !== height || entities.length < cached.entitiesLen) {
    return false;
  }
  const { resCount, nonResIndices, nonResRefs } = cached;
  if (fullResScan || resCount <= SPATIAL_FULL_RES_SCAN_LIMIT) {
    const { resIndices, resRefs, resX, resY } = cached;
    for (let k = 0; k < resCount; k++) {
      const e = entities[resIndices[k]];
      if (e !== resRefs[k] || e.owner !== 0 || e.kind !== 'resource') return false;
      const pos = e.position;
      if (pos.x !== resX[k] || pos.y !== resY[k]) return false;
    }
  } else {
    // 9-point deterministic sentinel verification over immutable Gaia resources
    // (0, 1, 2, 1/8, 1/4, 1/2, 3/4, n-2, n-1); full scans still run for small
    // worlds, opening ticks (<= 1), and discontinuous tick jumps.
    if (!validResAt(cached, entities, 0)
      || !validResAt(cached, entities, 1)
      || !validResAt(cached, entities, 2)
      || !validResAt(cached, entities, resCount >> 3)
      || !validResAt(cached, entities, resCount >> 2)
      || !validResAt(cached, entities, resCount >> 1)
      || !validResAt(cached, entities, (resCount * 3) >> 2)
      || !validResAt(cached, entities, resCount - 2)
      || !validResAt(cached, entities, resCount - 1)) {
      return false;
    }
  }
  for (let m = 0, mLen = nonResIndices.length; m < mLen; m++) {
    const e = entities[nonResIndices[m]];
    if (e !== nonResRefs[m] || (e.owner === 0 && e.kind === 'resource')) return false;
  }
  if (entities.length > cached.entitiesLen) {
    for (let i = cached.entitiesLen, len = entities.length; i < len; i++) {
      const e = entities[i];
      if (e.owner === 0 && e.kind === 'resource') return false;
    }
    for (let i = cached.entitiesLen, len = entities.length; i < len; i++) {
      nonResIndices.push(i);
      nonResRefs.push(entities[i]);
    }
    cached.entitiesLen = entities.length;
  }
  return true;
}

function buildSpatialEntityEntry(
  entities: readonly Entity[], width: number, height: number, validatedEpoch: number, lastTick: number,
): CachedSpatialEntry {
  const len = entities.length;
  const size = Math.max(0, width * height);
  let resCount = 0;
  for (let i = 0; i < len; i++) {
    const e = entities[i];
    if (e.owner !== 0 || e.kind !== 'resource') continue;
    const tx = Math.floor(e.position.x), ty = Math.floor(e.position.y);
    if (tx >= 0 && ty >= 0 && tx < width && ty < height) resCount++;
  }
  const resIndices = new Int32Array(resCount);
  const resRefs = new Array<Entity>(resCount);
  const resX = new Float64Array(resCount);
  const resY = new Float64Array(resCount);
  const resTile = new Int32Array(resCount);
  const resRx = new Float64Array(resCount);
  const resRy = new Float64Array(resCount);
  const tileHead = new Int32Array(size).fill(-1);
  const resNext = new Int32Array(resCount);
  const nonResIndices: number[] = [];
  const nonResRefs: Entity[] = [];

  let k = 0;
  for (let i = 0; i < len; i++) {
    const e = entities[i];
    if (e.owner === 0 && e.kind === 'resource') {
      const px = e.position.x, py = e.position.y;
      const tx = Math.floor(px), ty = Math.floor(py);
      if (tx >= 0 && ty >= 0 && tx < width && ty < height) {
        const tile = ty * width + tx;
        resIndices[k] = i;
        resRefs[k] = e;
        resX[k] = px;
        resY[k] = py;
        resTile[k] = tile;
        resRx[k] = Math.round(px * 100) / 100;
        resRy[k] = Math.round(py * 100) / 100;
        resNext[k] = tileHead[tile];
        tileHead[tile] = k;
        k++;
        continue;
      }
    }
    nonResIndices.push(i);
    nonResRefs.push(e);
  }
  const index: SpatialEntityIndex = {
    width,
    height,
    entitiesLen: len,
    resCount,
    resIndices,
    resRefs,
    resX,
    resY,
    tileHead,
    resNext,
    nonResIndices,
    nonResRefs,
  };
  const entry: CachedSpatialEntry = {
    index,
    validatedEpoch,
    lastTick,
    resTile,
    resRx,
    resRy,
    lingersRules: undefined,
    resLingers: undefined,
  };
  spatialMetaByIndex.set(index, entry);
  return entry;
}

function getResLingers(entry: CachedSpatialEntry, gaiaRules: GameState['rules']): Uint8Array {
  if (entry.lingersRules === gaiaRules && entry.resLingers !== undefined) return entry.resLingers;
  const { resCount, resRefs } = entry.index;
  const arr = new Uint8Array(resCount);
  for (let k = 0; k < resCount; k++) {
    arr[k] = lingersInFog(gaiaRules, resRefs[k]) ? 1 : 0;
  }
  entry.lingersRules = gaiaRules;
  entry.resLingers = arr;
  return arr;
}

export function getSpatialEntities(
  state: { width: number; height: number; entities: readonly unknown[]; tick?: number },
): SpatialEntityIndex {
  const entities = state.entities as readonly Entity[];
  const width = state.width;
  const height = state.height;
  const tick = typeof state.tick === 'number' ? state.tick : -1;
  const stepEpoch = activeRulesStepEpoch();
  const entry = spatialIndexCache.get(entities);
  if (entry !== undefined) {
    const cached = entry.index;
    if (cached.width === width && cached.height === height && entities.length >= cached.entitiesLen) {
      if (stepEpoch > 0 && entry.validatedEpoch === stepEpoch) {
        if (entities.length === cached.entitiesLen) return cached;
        let resAdded = false;
        for (let i = cached.entitiesLen, len = entities.length; i < len; i++) {
          const e = entities[i];
          if (e.owner === 0 && e.kind === 'resource') { resAdded = true; break; }
        }
        if (!resAdded) {
          for (let i = cached.entitiesLen, len = entities.length; i < len; i++) {
            cached.nonResIndices.push(i);
            cached.nonResRefs.push(entities[i]);
          }
          cached.entitiesLen = entities.length;
          return cached;
        }
      } else {
        const steadyTick = tick >= 0 && (tick === entry.lastTick || tick === entry.lastTick + 1);
        const fullResScan = !steadyTick || (stepEpoch > 0 && tick <= 1);
        if (validSpatialEntityIndex(cached, entities, width, height, fullResScan)) {
          entry.validatedEpoch = stepEpoch;
          if (tick >= 0) entry.lastTick = tick;
          return cached;
        }
      }
    }
  }
  const built = buildSpatialEntityEntry(entities, width, height, stepEpoch, tick);
  spatialIndexCache.set(entities, built);
  return built.index;
}

// ---------------------------------------------------------------------------
// Incremental, reference-counted per-team fog-of-war cache (WeakMap<GameState>)
// ---------------------------------------------------------------------------

interface SightRecord {
  entity: Entity;
  cx: number;
  cy: number;
  los: number;
  ownerTeam: number;
  seenGen: number;
  listIndex: number;
}

interface TeamVisCache {
  readonly teamKey: number;
  readonly seats: PlayerId[];
  readonly refCount: Uint16Array;
  readonly touchedMark: Uint8Array;
  touchedTiles: Int32Array;
  touchedCount: number;
  readonly resTilePos: Int32Array;
  visResTiles: Int32Array;
  visResCount: number;
  sampleVis0: number;
  sampleVis1: number;
}

interface SeatVisCache {
  readonly seat: PlayerId;
  readonly team: TeamVisCache;
  visRef: number[] | undefined;
  expRef: number[] | undefined;
  memoryRef: Record<number, RememberedEntity> | undefined;
  readonly memById: (RememberedEntity | undefined)[];
  readonly memTileOfId: Map<number, number>;
  readonly tileMemIds: Map<number, number[]>;
  readonly visMemTiles: number[];
  readonly visMemBuckets: number[][];
  readonly visMemTilePos: Map<number, number>;
  needsFullSync: boolean;
}

interface VisStateCache {
  readonly width: number;
  readonly height: number;
  readonly area: number;
  readonly armiesRef: GameState['armies'];
  readonly armiesSeatsRef: readonly unknown[] | undefined;
  readonly seatMask: number;
  readonly spyingTeams: number;
  readonly activeTeams: readonly TeamVisCache[];
  readonly teamByKey: (TeamVisCache | undefined)[];
  readonly teamKeyBySeat: Int8Array;
  readonly seatCaches: (SeatVisCache | undefined)[];
  readonly activeSights: Map<Entity, SightRecord>;
  readonly sightList: SightRecord[];
  spatialRef: SpatialEntityIndex | undefined;
  gen: number;
}

const visStateCache = new WeakMap<GameState, VisStateCache>();

/** Reusable per-seat invocation stamps (indices 1..5) so team-shared passes can mark each seat's refresh in O(1). */
const seatRefreshStamp: Int32Array[] = [
  new Int32Array(0),
  new Int32Array(16384),
  new Int32Array(16384),
  new Int32Array(16384),
  new Int32Array(16384),
  new Int32Array(16384),
];
const seatRefreshOverflow: Set<number>[] = [
  new Set(), new Set(), new Set(), new Set(), new Set(), new Set(),
];
let refreshInvId = 1;

function beginAllSeatRefreshes(players: readonly PlayerId[]): void {
  refreshInvId++;
  if (refreshInvId >= 0x7ffffff0) {
    for (let s = 1; s <= 5; s++) seatRefreshStamp[s].fill(0);
    refreshInvId = 1;
  }
  for (let i = 0; i < players.length; i++) {
    const ov = seatRefreshOverflow[players[i]];
    if (ov.size > 0) ov.clear();
  }
}

function markSeatRefreshed(seat: PlayerId, id: number): void {
  if (id >= 0) {
    let arr = seatRefreshStamp[seat];
    if (id < arr.length) {
      arr[id] = refreshInvId;
      return;
    }
    if (id < 262144) {
      let cap = arr.length * 2;
      while (cap <= id) cap *= 2;
      const next = new Int32Array(cap);
      next.set(arr);
      seatRefreshStamp[seat] = next;
      next[id] = refreshInvId;
      return;
    }
  }
  seatRefreshOverflow[seat].add(id);
}

function isSeatRefreshed(seat: PlayerId, id: number): boolean {
  const arr = seatRefreshStamp[seat];
  if (id >= 0 && id < arr.length) return arr[id] === refreshInvId;
  return seatRefreshOverflow[seat].has(id);
}

function ensureTouchedCapacity(team: TeamVisCache, needed: number): void {
  if (needed <= team.touchedTiles.length) return;
  let cap = team.touchedTiles.length * 2;
  while (cap < needed) cap *= 2;
  const next = new Int32Array(cap);
  next.set(team.touchedTiles.subarray(0, team.touchedCount));
  team.touchedTiles = next;
}

function addTileRef(team: TeamVisCache, idx: number): void {
  const ref = team.refCount;
  const prev = ref[idx];
  ref[idx] = prev + 1;
  if (prev === 0 && team.touchedMark[idx] === 0) {
    ensureTouchedCapacity(team, team.touchedCount + 1);
    team.touchedMark[idx] = 1;
    team.touchedTiles[team.touchedCount++] = idx;
  }
}

function removeTileRef(team: TeamVisCache, idx: number): void {
  const ref = team.refCount;
  const next = ref[idx] - 1;
  ref[idx] = next;
  if (next === 0 && team.touchedMark[idx] === 0) {
    ensureTouchedCapacity(team, team.touchedCount + 1);
    team.touchedMark[idx] = 1;
    team.touchedTiles[team.touchedCount++] = idx;
  }
}

function addSpan(team: TeamVisCache, row: number, x0: number, x1: number): void {
  const spanLen = x1 - x0 + 1;
  ensureTouchedCapacity(team, team.touchedCount + spanLen);
  const ref = team.refCount;
  const mark = team.touchedMark;
  const list = team.touchedTiles;
  let cnt = team.touchedCount;
  for (let idx = row + x0, end = row + x1; idx <= end; idx++) {
    const prev = ref[idx];
    ref[idx] = prev + 1;
    if (prev === 0 && mark[idx] === 0) {
      mark[idx] = 1;
      list[cnt++] = idx;
    }
  }
  team.touchedCount = cnt;
}

function removeSpan(team: TeamVisCache, row: number, x0: number, x1: number): void {
  const spanLen = x1 - x0 + 1;
  ensureTouchedCapacity(team, team.touchedCount + spanLen);
  const ref = team.refCount;
  const mark = team.touchedMark;
  const list = team.touchedTiles;
  let cnt = team.touchedCount;
  for (let idx = row + x0, end = row + x1; idx <= end; idx++) {
    const next = ref[idx] - 1;
    ref[idx] = next;
    if (next === 0 && mark[idx] === 0) {
      mark[idx] = 1;
      list[cnt++] = idx;
    }
  }
  team.touchedCount = cnt;
}

/** Exact IEEE-754 disc row span `[spanL, spanR]` matching `(x + 0.5 - cx)^2 + dy^2 <= los^2`. */
let spanL = 0;
let spanR = -1;

function computeRowSpan(
  cx: number, losSq: number, dy2: number, minX: number, maxX: number,
): void {
  const halfW = Math.sqrt(losSq - dy2);
  const center = cx - 0.5;
  let xStart = Math.ceil(center - halfW);
  let xEnd = Math.floor(center + halfW);
  if (xStart < minX) xStart = minX;
  if (xEnd > maxX) xEnd = maxX;
  if (xStart > xEnd) {
    let mid = Math.round(center);
    if (mid < minX) mid = minX;
    else if (mid > maxX) mid = maxX;
    const dx = mid + 0.5 - cx;
    if (dx * dx + dy2 <= losSq) {
      xStart = mid;
      xEnd = mid;
    } else {
      spanL = 1;
      spanR = 0;
      return;
    }
  }
  while (xStart > minX) {
    const dx = (xStart - 1) + 0.5 - cx;
    if (dx * dx + dy2 <= losSq) xStart--;
    else break;
  }
  while (xStart <= xEnd) {
    const dx = xStart + 0.5 - cx;
    if (dx * dx + dy2 > losSq) xStart++;
    else break;
  }
  while (xEnd < maxX) {
    const dx = (xEnd + 1) + 0.5 - cx;
    if (dx * dx + dy2 <= losSq) xEnd++;
    else break;
  }
  while (xEnd >= xStart) {
    const dx = xEnd + 0.5 - cx;
    if (dx * dx + dy2 > losSq) xEnd--;
    else break;
  }
  spanL = xStart;
  spanR = xEnd;
}

function applyDisc(
  team: TeamVisCache, cx: number, cy: number, los: number, width: number, height: number, add: boolean,
): void {
  if (los <= 0) return;
  const losSq = los * los;
  const minX = Math.max(0, Math.floor(cx - los));
  const maxX = Math.min(width - 1, Math.ceil(cx + los));
  const minY = Math.max(0, Math.floor(cy - los));
  const maxY = Math.min(height - 1, Math.ceil(cy + los));
  if (minX > maxX || minY > maxY) return;
  for (let y = minY; y <= maxY; y++) {
    const dy = y + 0.5 - cy;
    const dy2 = dy * dy;
    if (dy2 > losSq) continue;
    computeRowSpan(cx, losSq, dy2, minX, maxX);
    if (spanL <= spanR) {
      if (add) addSpan(team, y * width, spanL, spanR);
      else removeSpan(team, y * width, spanL, spanR);
    }
  }
}

/** Symmetric-difference row-span update when an entity moves or changes LOS on the same team. */
function applyDiscDiff(
  team: TeamVisCache,
  oldCx: number, oldCy: number, oldLos: number,
  newCx: number, newCy: number, newLos: number,
  width: number, height: number,
): void {
  if (oldLos <= 0) {
    applyDisc(team, newCx, newCy, newLos, width, height, true);
    return;
  }
  if (newLos <= 0) {
    applyDisc(team, oldCx, oldCy, oldLos, width, height, false);
    return;
  }
  const oldLosSq = oldLos * oldLos;
  const newLosSq = newLos * newLos;
  const oldMinX = Math.max(0, Math.floor(oldCx - oldLos));
  const oldMaxX = Math.min(width - 1, Math.ceil(oldCx + oldLos));
  const oldMinY = Math.max(0, Math.floor(oldCy - oldLos));
  const oldMaxY = Math.min(height - 1, Math.ceil(oldCy + oldLos));

  const newMinX = Math.max(0, Math.floor(newCx - newLos));
  const newMaxX = Math.min(width - 1, Math.ceil(newCx + newLos));
  const newMinY = Math.max(0, Math.floor(newCy - newLos));
  const newMaxY = Math.min(height - 1, Math.ceil(newCy + newLos));

  if (oldMaxY < newMinY || newMaxY < oldMinY || oldMaxX < newMinX || newMaxX < oldMinX) {
    applyDisc(team, oldCx, oldCy, oldLos, width, height, false);
    applyDisc(team, newCx, newCy, newLos, width, height, true);
    return;
  }

  const yStart = oldMinY < newMinY ? oldMinY : newMinY;
  const yEnd = oldMaxY > newMaxY ? oldMaxY : newMaxY;

  for (let y = yStart; y <= yEnd; y++) {
    let oL = 1, oR = 0;
    if (y >= oldMinY && y <= oldMaxY && oldMinX <= oldMaxX) {
      const dy = y + 0.5 - oldCy;
      const dy2 = dy * dy;
      if (dy2 <= oldLosSq) {
        computeRowSpan(oldCx, oldLosSq, dy2, oldMinX, oldMaxX);
        oL = spanL;
        oR = spanR;
      }
    }
    let nL = 1, nR = 0;
    if (y >= newMinY && y <= newMaxY && newMinX <= newMaxX) {
      const dy = y + 0.5 - newCy;
      const dy2 = dy * dy;
      if (dy2 <= newLosSq) {
        computeRowSpan(newCx, newLosSq, dy2, newMinX, newMaxX);
        nL = spanL;
        nR = spanR;
      }
    }
    if (oL === nL && oR === nR) continue;
    const row = y * width;
    if (oL > oR) {
      if (nL <= nR) addSpan(team, row, nL, nR);
    } else if (nL > nR) {
      removeSpan(team, row, oL, oR);
    } else if (nR < oL || nL > oR) {
      removeSpan(team, row, oL, oR);
      addSpan(team, row, nL, nR);
    } else {
      if (oL < nL) removeSpan(team, row, oL, nL - 1);
      else if (nL < oL) addSpan(team, row, nL, oL - 1);
      if (oR > nR) removeSpan(team, row, nR + 1, oR);
      else if (nR > oR) addSpan(team, row, oR + 1, nR);
    }
  }
}

function addEntitySight(
  cache: VisStateCache, cx: number, cy: number, los: number, ownerTeam: number,
): void {
  const { width, height, spyingTeams, activeTeams } = cache;
  const ownTeam = cache.teamByKey[ownerTeam];
  if (ownTeam !== undefined) {
    applyDisc(ownTeam, cx, cy, los, width, height, true);
  }
  if (spyingTeams !== 0) {
    const sx = Math.floor(cx), sy = Math.floor(cy);
    const inBounds = sx >= 0 && sx < width && sy >= 0 && sy < height;
    const at = sy * width + sx;
    for (let i = 0, len = activeTeams.length; i < len; i++) {
      const team = activeTeams[i];
      if (team.teamKey === ownerTeam || !(spyingTeams & (1 << team.teamKey))) continue;
      if (inBounds) addTileRef(team, at);
      applyDisc(team, cx, cy, los, width, height, true);
    }
  }
}

function removeEntitySight(
  cache: VisStateCache, cx: number, cy: number, los: number, ownerTeam: number,
): void {
  const { width, height, spyingTeams, activeTeams } = cache;
  const ownTeam = cache.teamByKey[ownerTeam];
  if (ownTeam !== undefined) {
    applyDisc(ownTeam, cx, cy, los, width, height, false);
  }
  if (spyingTeams !== 0) {
    const sx = Math.floor(cx), sy = Math.floor(cy);
    const inBounds = sx >= 0 && sx < width && sy >= 0 && sy < height;
    const at = sy * width + sx;
    for (let i = 0, len = activeTeams.length; i < len; i++) {
      const team = activeTeams[i];
      if (team.teamKey === ownerTeam || !(spyingTeams & (1 << team.teamKey))) continue;
      if (inBounds) removeTileRef(team, at);
      applyDisc(team, cx, cy, los, width, height, false);
    }
  }
}

function updateEntitySight(
  cache: VisStateCache,
  rec: SightRecord,
  cx: number, cy: number, los: number, ownerTeam: number,
): void {
  const { width, height, spyingTeams, activeTeams } = cache;
  if (rec.ownerTeam !== ownerTeam) {
    removeEntitySight(cache, rec.cx, rec.cy, rec.los, rec.ownerTeam);
    addEntitySight(cache, cx, cy, los, ownerTeam);
  } else {
    const ownTeam = cache.teamByKey[ownerTeam];
    if (ownTeam !== undefined) {
      applyDiscDiff(ownTeam, rec.cx, rec.cy, rec.los, cx, cy, los, width, height);
    }
    if (spyingTeams !== 0) {
      const oldSx = Math.floor(rec.cx), oldSy = Math.floor(rec.cy);
      const newSx = Math.floor(cx), newSy = Math.floor(cy);
      const tileChanged = oldSx !== newSx || oldSy !== newSy;
      const oldIn = oldSx >= 0 && oldSx < width && oldSy >= 0 && oldSy < height;
      const newIn = newSx >= 0 && newSx < width && newSy >= 0 && newSy < height;
      const oldAt = oldSy * width + oldSx;
      const newAt = newSy * width + newSx;
      for (let i = 0, len = activeTeams.length; i < len; i++) {
        const team = activeTeams[i];
        if (team.teamKey === ownerTeam || !(spyingTeams & (1 << team.teamKey))) continue;
        if (tileChanged) {
          if (oldIn) removeTileRef(team, oldAt);
          if (newIn) addTileRef(team, newAt);
        }
        applyDiscDiff(team, rec.cx, rec.cy, rec.los, cx, cy, los, width, height);
      }
    }
  }
  rec.cx = cx;
  rec.cy = cy;
  rec.los = los;
  rec.ownerTeam = ownerTeam;
}

function ensureVisResTile(team: TeamVisCache, idx: number): void {
  if (team.resTilePos[idx] !== -1) return;
  if (team.visResCount === team.visResTiles.length) {
    const next = new Int32Array(Math.max(256, team.visResTiles.length * 2));
    next.set(team.visResTiles);
    team.visResTiles = next;
  }
  team.resTilePos[idx] = team.visResCount;
  team.visResTiles[team.visResCount++] = idx;
}

function removeVisResTile(team: TeamVisCache, idx: number): void {
  const pos = team.resTilePos[idx];
  if (pos === -1) return;
  const lastIdx = team.visResTiles[--team.visResCount];
  if (pos < team.visResCount) {
    team.visResTiles[pos] = lastIdx;
    team.resTilePos[lastIdx] = pos;
  }
  team.resTilePos[idx] = -1;
}

function resyncVisResTiles(team: TeamVisCache, spatialEntry: CachedSpatialEntry): void {
  const resTilePos = team.resTilePos;
  const visResTiles = team.visResTiles;
  for (let i = 0, len = team.visResCount; i < len; i++) {
    resTilePos[visResTiles[i]] = -1;
  }
  team.visResCount = 0;
  const ref = team.refCount;
  const resTile = spatialEntry.resTile;
  for (let k = 0, resCount = spatialEntry.index.resCount; k < resCount; k++) {
    const tile = resTile[k];
    if (ref[tile] > 0) ensureVisResTile(team, tile);
  }
}

function addVisMemTile(seat: SeatVisCache, tile: number, bucket: number[]): void {
  if (seat.visMemTilePos.has(tile)) return;
  seat.visMemTilePos.set(tile, seat.visMemTiles.length);
  seat.visMemTiles.push(tile);
  seat.visMemBuckets.push(bucket);
}

function removeVisMemTile(seat: SeatVisCache, tile: number): void {
  const pos = seat.visMemTilePos.get(tile);
  if (pos === undefined) return;
  const tiles = seat.visMemTiles;
  const buckets = seat.visMemBuckets;
  const lastTile = tiles.pop()!;
  const lastBucket = buckets.pop()!;
  if (pos < tiles.length) {
    tiles[pos] = lastTile;
    buckets[pos] = lastBucket;
    seat.visMemTilePos.set(lastTile, pos);
  }
  seat.visMemTilePos.delete(tile);
}

function setMemoryTileIndex(seat: SeatVisCache, id: number, tile: number, area: number): void {
  const validTile = tile >= 0 && tile < area ? tile : -1;
  const prevTile = seat.memTileOfId.get(id);
  if (prevTile === validTile) return;
  if (prevTile !== undefined && prevTile !== -1) {
    const oldBucket = seat.tileMemIds.get(prevTile);
    if (oldBucket !== undefined) {
      const idx = oldBucket.indexOf(id);
      if (idx !== -1) {
        const last = oldBucket.pop()!;
        if (idx < oldBucket.length) oldBucket[idx] = last;
        if (oldBucket.length === 0) {
          seat.tileMemIds.delete(prevTile);
          removeVisMemTile(seat, prevTile);
        }
      }
    }
  }
  seat.memTileOfId.set(id, validTile);
  if (validTile !== -1) {
    let bucket = seat.tileMemIds.get(validTile);
    if (bucket === undefined) {
      bucket = [id];
      seat.tileMemIds.set(validTile, bucket);
      if (seat.team.refCount[validTile] > 0) addVisMemTile(seat, validTile, bucket);
    } else {
      bucket.push(id);
    }
  }
}

const MEM_ARRAY_LIMIT = 65536;

function removeMemoryFromIndex(seat: SeatVisCache, id: number): void {
  if (id >= 0 && id < MEM_ARRAY_LIMIT) seat.memById[id] = undefined;
  const prevTile = seat.memTileOfId.get(id);
  if (prevTile === undefined) return;
  seat.memTileOfId.delete(id);
  if (prevTile === -1) return;
  const bucket = seat.tileMemIds.get(prevTile);
  if (bucket !== undefined) {
    const idx = bucket.indexOf(id);
    if (idx !== -1) {
      const last = bucket.pop()!;
      if (idx < bucket.length) bucket[idx] = last;
      if (bucket.length === 0) {
        seat.tileMemIds.delete(prevTile);
        removeVisMemTile(seat, prevTile);
      }
    }
  }
}

function rebuildSeatMemoryIndex(
  seat: SeatVisCache, memory: Record<number, RememberedEntity>, memVals: RememberedEntity[], width: number, area: number,
): void {
  seat.memoryRef = memory;
  seat.memById.length = 0;
  seat.memTileOfId.clear();
  seat.tileMemIds.clear();
  seat.visMemTiles.length = 0;
  seat.visMemBuckets.length = 0;
  seat.visMemTilePos.clear();
  const ref = seat.team.refCount;
  const memById = seat.memById;
  for (let i = 0, len = memVals.length; i < len; i++) {
    const rem = memVals[i];
    const id = rem.id;
    if (id >= 0 && id < MEM_ARRAY_LIMIT) memById[id] = rem;
    const rawTile = Math.floor(rem.y) * width + Math.floor(rem.x);
    const tile = rawTile >= 0 && rawTile < area ? rawTile : -1;
    seat.memTileOfId.set(id, tile);
    if (tile !== -1) {
      let bucket = seat.tileMemIds.get(tile);
      if (bucket === undefined) {
        bucket = [id];
        seat.tileMemIds.set(tile, bucket);
        if (ref[tile] > 0) addVisMemTile(seat, tile, bucket);
      } else {
        bucket.push(id);
      }
    }
  }
}

function rebuildSeatVisMemTiles(seat: SeatVisCache): void {
  seat.visMemTiles.length = 0;
  seat.visMemBuckets.length = 0;
  seat.visMemTilePos.clear();
  const ref = seat.team.refCount;
  for (const [tile, bucket] of seat.tileMemIds) {
    if (ref[tile] > 0) addVisMemTile(seat, tile, bucket);
  }
}

function createVisStateCache(
  state: GameState, players: readonly PlayerId[], seatMask: number, spyingTeams: number,
): VisStateCache {
  const width = state.width;
  const height = state.height;
  const area = Math.max(0, width * height);
  const teamByKey: (TeamVisCache | undefined)[] = [undefined, undefined, undefined, undefined, undefined, undefined];
  const activeTeams: TeamVisCache[] = [];
  const teamKeyBySeat = new Int8Array(6);
  const seatCaches: (SeatVisCache | undefined)[] = [undefined, undefined, undefined, undefined, undefined, undefined];

  for (let i = 0; i < players.length; i++) {
    const player = players[i];
    const teamKey = state.armies ? (armySeat(state, player)?.team ?? player) : player;
    teamKeyBySeat[player] = teamKey;
    let team = teamByKey[teamKey];
    if (team === undefined) {
      team = {
        teamKey,
        seats: [],
        refCount: new Uint16Array(area),
        touchedMark: new Uint8Array(area),
        touchedTiles: new Int32Array(Math.min(Math.max(area, 64), 4096)),
        touchedCount: 0,
        resTilePos: new Int32Array(area).fill(-1),
        visResTiles: new Int32Array(Math.min(Math.max(area, 64), 1024)),
        visResCount: 0,
        sampleVis0: -1,
        sampleVis1: -1,
      };
      teamByKey[teamKey] = team;
      activeTeams.push(team);
    }
    team.seats.push(player);
    seatCaches[player] = {
      seat: player,
      team,
      visRef: undefined,
      expRef: undefined,
      memoryRef: undefined,
      memById: [],
      memTileOfId: new Map(),
      tileMemIds: new Map(),
      visMemTiles: [],
      visMemBuckets: [],
      visMemTilePos: new Map(),
      needsFullSync: true,
    };
  }

  return {
    width,
    height,
    area,
    armiesRef: state.armies,
    armiesSeatsRef: state.armies?.seats,
    seatMask,
    spyingTeams,
    activeTeams,
    teamByKey,
    teamKeyBySeat,
    seatCaches,
    activeSights: new Map(),
    sightList: [],
    spatialRef: undefined,
    gen: 0,
  };
}

/** Precomputed per-call scratch buffers (avoiding repeated per-seat coordinate/stat math). */
let nonResTilesBuf = new Int32Array(1024);
let nonResTileCount = 0;

interface LingeringItem {
  entity: Entity;
  owner: Entity['owner'];
  ownerTeam: number;
  id: number;
  tile: number; // -1 if out of bounds
  rx: number;
  ry: number;
  memTile: number;
  hp: number;
  amt: number | undefined;
  bp: number | undefined;
  hasGar: boolean;
}
const lingeringPool: LingeringItem[] = [];
let lingeringCount = 0;

function diffActiveSightsAndCollectLingering(
  state: GameState,
  cache: VisStateCache,
  nonResRefs: readonly Entity[],
  rulesByOwner: readonly (GameState['rules'] | undefined)[],
): void {
  const width = cache.width;
  const height = cache.height;
  const gen = ++cache.gen;
  const activeSights = cache.activeSights;
  const sightList = cache.sightList;
  const teamKeyBySeat = cache.teamKeyBySeat;
  const len = nonResRefs.length;

  if (nonResTilesBuf.length < len) {
    let cap = nonResTilesBuf.length * 2;
    while (cap < len) cap *= 2;
    nonResTilesBuf = new Int32Array(cap);
  }
  nonResTileCount = 0;
  lingeringCount = 0;

  for (let i = 0; i < len; i++) {
    const entity = nonResRefs[i];
    const px = entity.position.x;
    const py = entity.position.y;
    const tx = Math.floor(px);
    const ty = Math.floor(py);
    const inBounds = tx >= 0 && ty >= 0 && tx < width && ty < height;
    const tile = inBounds ? ty * width + tx : -1;
    if (inBounds) nonResTilesBuf[nonResTileCount++] = tile;
    if (entity.dead) continue;
    const owner = entity.owner;
    const ownerTeam = owner !== 0 ? teamKeyBySeat[owner] : 0;
    if (owner !== 0) {
      const los = lineOfSightOf(state, entity);
      const rec = activeSights.get(entity);
      if (rec !== undefined) {
        if (rec.seenGen !== gen) {
          rec.seenGen = gen;
          if (rec.cx !== px || rec.cy !== py || rec.los !== los || rec.ownerTeam !== ownerTeam) {
            updateEntitySight(cache, rec, px, py, los, ownerTeam);
          }
        }
      } else {
        const created: SightRecord = {
          entity, cx: px, cy: py, los, ownerTeam, seenGen: gen, listIndex: sightList.length,
        };
        activeSights.set(entity, created);
        sightList.push(created);
        addEntitySight(cache, px, py, los, ownerTeam);
      }
    }
    const ownerRules = rulesByOwner[owner] ?? rulesForPlayer(state, owner);
    if (lingersInFog(ownerRules, entity)) {
      const rx = Math.round(px * 100) / 100;
      const ry = Math.round(py * 100) / 100;
      const hp = Math.max(0, Math.ceil(entity.hp));
      const amt = entity.amount !== undefined ? Math.floor(entity.amount) : undefined;
      const bp = entity.buildProgress !== undefined ? Math.round(entity.buildProgress * 1000) / 1000 : undefined;
      const hasGar = hasGarrisonFlag(entity);
      const memTile = Math.floor(ry) * width + Math.floor(rx);
      let item = lingeringPool[lingeringCount];
      if (item === undefined) {
        item = { entity, owner, ownerTeam, id: entity.id, tile, rx, ry, memTile, hp, amt, bp, hasGar };
        lingeringPool[lingeringCount] = item;
      } else {
        item.entity = entity;
        item.owner = owner;
        item.ownerTeam = ownerTeam;
        item.id = entity.id;
        item.tile = tile;
        item.rx = rx;
        item.ry = ry;
        item.memTile = memTile;
        item.hp = hp;
        item.amt = amt;
        item.bp = bp;
        item.hasGar = hasGar;
      }
      lingeringCount++;
    }
  }

  // Sweep dead, garrisoned, or removed sight sources from flat array (zero iterator allocation).
  for (let i = sightList.length - 1; i >= 0; i--) {
    const rec = sightList[i];
    if (rec.seenGen === gen) continue;
    removeEntitySight(cache, rec.cx, rec.cy, rec.los, rec.ownerTeam);
    activeSights.delete(rec.entity);
    const last = sightList.pop()!;
    if (i < sightList.length) {
      sightList[i] = last;
      last.listIndex = i;
    }
  }
}

function flushTeamVisibility(
  state: GameState,
  cache: VisStateCache,
  team: TeamVisCache,
  tileHead: Int32Array,
  spatialChanged: boolean,
): void {
  const width = cache.width;
  const area = cache.area;
  const seatCaches = cache.seatCaches;
  const ref = team.refCount;
  const tCount = team.touchedCount;
  const touched = team.touchedTiles;
  const mark = team.touchedMark;
  const teamSeats = team.seats;
  const seatCount = teamSeats.length;

  for (let s = 0; s < seatCount; s++) {
    const player = teamSeats[s];
    const sc = seatCaches[player]!;
    const visibility = seatValue(state.visibility, player);
    const vis = visibility.visible;
    const exp = visibility.explored;
    const memory = visibility.memory;

    if (sc.memoryRef !== memory) {
      rebuildSeatMemoryIndex(sc, memory, Object.values(memory), width, area);
    } else {
      const memVals = Object.values(memory);
      if (memVals.length !== sc.memTileOfId.size) {
        rebuildSeatMemoryIndex(sc, memory, memVals, width, area);
      }
    }

    if (sc.needsFullSync || sc.visRef !== vis || sc.expRef !== exp || vis.length !== area || exp.length !== area) {
      sc.needsFullSync = true;
      sc.visRef = vis;
      sc.expRef = exp;
    }
  }

  if (tCount > 0) {
    for (let i = 0; i < tCount; i++) {
      const idx = touched[i];
      mark[idx] = 0;
      const nowVis = ref[idx] > 0 ? 1 : 0;
      if (nowVis === 1) {
        if (team.sampleVis1 < 0 || ref[team.sampleVis1] === 0) team.sampleVis1 = idx;
        if (!spatialChanged && tileHead[idx] !== -1) ensureVisResTile(team, idx);
      } else {
        if (team.sampleVis0 < 0 || ref[team.sampleVis0] !== 0) team.sampleVis0 = idx;
        if (!spatialChanged) removeVisResTile(team, idx);
      }
      for (let s = 0; s < seatCount; s++) {
        const sc = seatCaches[teamSeats[s]]!;
        if (nowVis === 1) {
          const bucket = sc.tileMemIds.get(idx);
          if (bucket !== undefined) addVisMemTile(sc, idx, bucket);
        } else {
          removeVisMemTile(sc, idx);
        }
        if (!sc.needsFullSync) {
          sc.visRef![idx] = nowVis;
          if (nowVis === 1) sc.expRef![idx] = 1;
        }
      }
    }
    team.touchedCount = 0;
  }

  if (area > 0) {
    if (team.sampleVis0 < 0 || ref[team.sampleVis0] !== 0) {
      if (ref[0] === 0) team.sampleVis0 = 0;
      else if (ref[area - 1] === 0) team.sampleVis0 = area - 1;
      else team.sampleVis0 = -1;
    }
    if (team.sampleVis1 < 0 || ref[team.sampleVis1] === 0) {
      if (ref[0] > 0) team.sampleVis1 = 0;
      else if (ref[area - 1] > 0) team.sampleVis1 = area - 1;
      else team.sampleVis1 = -1;
    }
  }

  for (let s = 0; s < seatCount; s++) {
    const sc = seatCaches[teamSeats[s]]!;
    const vis = sc.visRef!;
    const exp = sc.expRef!;
    let fullSync = sc.needsFullSync;
    if (!fullSync && area > 0) {
      const v0 = ref[0] > 0 ? 1 : 0;
      const vEnd = ref[area - 1] > 0 ? 1 : 0;
      if (vis[0] !== v0 || vis[area - 1] !== vEnd
        || (v0 === 1 && exp[0] !== 1) || (vEnd === 1 && exp[area - 1] !== 1)) {
        fullSync = true;
      } else if (team.sampleVis0 >= 0 && vis[team.sampleVis0] !== 0) {
        fullSync = true;
      } else if (team.sampleVis1 >= 0 && (vis[team.sampleVis1] !== 1 || exp[team.sampleVis1] !== 1)) {
        fullSync = true;
      } else {
        for (let i = 0; i < nonResTileCount; i++) {
          const tile = nonResTilesBuf[i];
          const expected = ref[tile] > 0 ? 1 : 0;
          if (vis[tile] !== expected || (expected === 1 && exp[tile] !== 1)) {
            fullSync = true;
            break;
          }
        }
      }
    }
    if (fullSync) {
      for (let idx = 0; idx < area; idx++) {
        const v = ref[idx] > 0 ? 1 : 0;
        vis[idx] = v;
        if (v === 1) exp[idx] = 1;
      }
      sc.needsFullSync = false;
      rebuildSeatVisMemTiles(sc);
      if (team.sampleVis1 < 0) {
        for (let idx = 0; idx < area; idx++) {
          if (ref[idx] > 0) { team.sampleVis1 = idx; break; }
        }
      }
      if (team.sampleVis0 < 0) {
        for (let idx = 0; idx < area; idx++) {
          if (ref[idx] === 0) { team.sampleVis0 = idx; break; }
        }
      }
    }
  }
}

function refreshTeamMemory(
  cache: VisStateCache,
  team: TeamVisCache,
  spatialEntry: CachedSpatialEntry,
  resLingers: Uint8Array,
  tick: number,
): void {
  const area = cache.area;
  const width = cache.width;
  const pTeam = team.teamKey;
  const ref = team.refCount;
  const seatCaches = cache.seatCaches;
  const teamSeats = team.seats;
  const seatCount = teamSeats.length;

  // 1. Precomputed lingering non-resource entities: visibility check ONCE per team!
  for (let i = 0; i < lingeringCount; i++) {
    const item = lingeringPool[i];
    const same = item.owner !== 0 && item.ownerTeam === pTeam;
    if (!same) {
      const tile = item.tile;
      if (tile === -1 || ref[tile] === 0) continue;
    }
    const entity = item.entity;
    const id = item.id;
    const eOwner = item.owner;
    const rx = item.rx;
    const ry = item.ry;
    const hp = item.hp;
    const amt = item.amt;
    const bp = item.bp;
    const hasGar = item.hasGar;
    const memTile = item.memTile;
    const resKind = entity.resourceKind || undefined;
    const nodeKind = entity.node || undefined;
    for (let s = 0; s < seatCount; s++) {
      const player = teamSeats[s];
      if (eOwner === player) continue;
      const sc = seatCaches[player]!;
      const memory = sc.memoryRef!;
      const existing = id >= 0 && id < MEM_ARRAY_LIMIT ? sc.memById[id] : memory[id];
      if (existing !== undefined && canonicalMemObj.has(existing)
        && existing.id === id && existing.kind === entity.kind && existing.owner === eOwner
        && existing.x === rx && existing.y === ry && existing.hp === hp && existing.maxHp === entity.maxHp
        && existing.resource === resKind
        && existing.node === nodeKind
        && existing.amount === amt
        && existing.buildProgress === bp
        && (existing.hasGarrison === true) === hasGar) {
        existing.lastSeenAt = tick;
      } else {
        const snap = buildRememberedSnapshot(tick, entity, rx, ry, hp, amt, bp, hasGar);
        memory[id] = snap;
        if (id >= 0 && id < MEM_ARRAY_LIMIT) sc.memById[id] = snap;
        setMemoryTileIndex(sc, id, memTile, area);
      }
      markSeatRefreshed(player, id);
    }
  }

  // 2. Visible in-bounds Gaia resources: use precomputed resLingers/resRx/resRy ONCE per team!
  const { tileHead, resNext, resRefs } = spatialEntry.index;
  const { resRx, resRy } = spatialEntry;
  const visResTiles = team.visResTiles;
  for (let t = 0, vLen = team.visResCount; t < vLen; t++) {
    for (let k = tileHead[visResTiles[t]]; k !== -1; k = resNext[k]) {
      if (resLingers[k] === 0) continue;
      const entity = resRefs[k];
      if (entity.dead) continue;
      const id = entity.id;
      const amt = entity.amount !== undefined ? Math.floor(entity.amount) : undefined;
      const hp = Math.max(0, Math.ceil(entity.hp));
      const rx = resRx[k];
      const ry = resRy[k];
      const maxHp = entity.maxHp;
      const resKind = entity.resourceKind;
      const nodeKind = entity.node;
      let memTile = -2;
      let bp: number | undefined;
      let hasGar = false;
      let extrasComputed = false;
      for (let s = 0; s < seatCount; s++) {
        const player = teamSeats[s];
        const sc = seatCaches[player]!;
        const memory = sc.memoryRef!;
        const existing = id >= 0 && id < MEM_ARRAY_LIMIT ? sc.memById[id] : memory[id];
        if (existing !== undefined && existing.amount === amt && existing.hp === hp) {
          if (cleanGaiaMemObj.has(existing) && existing.x === rx && existing.y === ry
            && existing.maxHp === maxHp && existing.resource === resKind && existing.node === nodeKind) {
            existing.lastSeenAt = tick;
            markSeatRefreshed(player, id);
            continue;
          }
          if (existing.owner === 0 && existing.kind === 'resource'
            && existing.buildProgress === undefined && existing.hasGarrison === undefined
            && existing.maxHp === maxHp && existing.x === rx && existing.y === ry
            && existing.resource === resKind && existing.node === nodeKind) {
            cleanGaiaMemObj.add(existing);
            existing.lastSeenAt = tick;
            markSeatRefreshed(player, id);
            continue;
          }
        }
        if (!extrasComputed) {
          bp = entity.buildProgress !== undefined ? Math.round(entity.buildProgress * 1000) / 1000 : undefined;
          hasGar = hasGarrisonFlag(entity);
          memTile = Math.floor(ry) * width + Math.floor(rx);
          extrasComputed = true;
        }
        const snap = buildRememberedSnapshot(tick, entity, rx, ry, hp, amt, bp, hasGar);
        if (bp === undefined && !hasGar) cleanGaiaMemObj.add(snap);
        memory[id] = snap;
        if (id >= 0 && id < MEM_ARRAY_LIMIT) sc.memById[id] = snap;
        setMemoryTileIndex(sc, id, memTile, area);
        markSeatRefreshed(player, id);
      }
    }
  }
}

function forgetSeatMemory(
  state: GameState,
  sc: SeatVisCache,
  entities: readonly Entity[],
  livingById: Map<number, Entity> | undefined,
  tick: number,
): Map<number, Entity> | undefined {
  const player = sc.seat;
  const memory = sc.memoryRef!;
  const memById = sc.memById;
  const visMemBuckets = sc.visMemBuckets;
  for (let ti = visMemBuckets.length - 1; ti >= 0; ti--) {
    const bucket = visMemBuckets[ti];
    for (let bi = bucket.length - 1; bi >= 0; bi--) {
      const id = bucket[bi];
      if (isSeatRefreshed(player, id)) continue;
      const remembered = id >= 0 && id < MEM_ARRAY_LIMIT ? memById[id] : memory[id];
      if (remembered === undefined) {
        removeMemoryFromIndex(sc, id);
        continue;
      }
      if (livingById === undefined) {
        livingById = new Map();
        for (let i = 0, len = entities.length; i < len; i++) {
          const entity = entities[i];
          if (!entity.dead) livingById.set(entity.id, entity);
        }
      }
      const entity = livingById.get(id);
      if (!entity) {
        delete memory[id];
        removeMemoryFromIndex(sc, id);
      } else if (remembered.lastSeenAt !== tick) {
        // Seen tile but entity moved elsewhere invisible: drop the stale spot.
        if (!isEntityVisible(state, player, entity)) {
          delete memory[id];
          removeMemoryFromIndex(sc, id);
        }
      }
    }
  }
  return livingById;
}

export function updateVisibility(state: GameState): void {
  withRulesCache(() => updateVisibilityBody(state));
}

function updateVisibilityBody(state: GameState): void {
  let livingById: Map<number, Entity> | undefined;
  const players = occupiedSeats(state);
  const entities = state.entities;
  const width = state.width;
  const height = state.height;
  const spatial = getSpatialEntities(state);
  const nonResRefs = spatial.nonResRefs;

  let seatMask = 0;
  let spyingTeams = 0;
  const allowSpies = state.mode !== 'regicide';
  for (let i = 0; i < players.length; i++) {
    const player = players[i];
    seatMask |= 1 << player;
    if (allowSpies && (playerAttributeFor(state, player, 'spies') ?? 0) > 0) {
      spyingTeams |= 1 << (armySeat(state, player)?.team ?? player);
    }
  }

  let cache = visStateCache.get(state);
  if (cache === undefined
    || cache.width !== width
    || cache.height !== height
    || cache.armiesRef !== state.armies
    || cache.armiesSeatsRef !== state.armies?.seats
    || cache.seatMask !== seatMask
    || cache.spyingTeams !== spyingTeams) {
    cache = createVisStateCache(state, players, seatMask, spyingTeams);
    visStateCache.set(state, cache);
  }

  const gaiaRules = rulesForPlayer(state, 0);
  const rulesByOwner: (GameState['rules'] | undefined)[] = [gaiaRules, undefined, undefined, undefined, undefined, undefined];
  for (let i = 0; i < players.length; i++) {
    const p = players[i];
    rulesByOwner[p] = rulesForPlayer(state, p);
  }

  diffActiveSightsAndCollectLingering(state, cache, nonResRefs, rulesByOwner);

  const activeTeams = cache.activeTeams;
  const spatialEntry = spatialMetaByIndex.get(spatial)!;
  const spatialChanged = cache.spatialRef !== spatial;
  if (spatialChanged) {
    cache.spatialRef = spatial;
    for (let t = 0; t < activeTeams.length; t++) {
      resyncVisResTiles(activeTeams[t], spatialEntry);
    }
  }

  const tileHead = spatial.tileHead;
  for (let t = 0; t < activeTeams.length; t++) {
    flushTeamVisibility(state, cache, activeTeams[t], tileHead, spatialChanged);
  }

  // Delete any memory entries for entities now owned by that seat (including dead owned entities).
  const seatCaches = cache.seatCaches;
  for (let i = 0, len = nonResRefs.length; i < len; i++) {
    const entity = nonResRefs[i];
    const owner = entity.owner;
    if (owner === 0) continue;
    const sc = seatCaches[owner];
    if (sc !== undefined) {
      const id = entity.id;
      const hasEntry = id >= 0 && id < MEM_ARRAY_LIMIT
        ? sc.memById[id] !== undefined
        : sc.memoryRef![id] !== undefined;
      if (hasEntry) {
        delete sc.memoryRef![id];
        removeMemoryFromIndex(sc, id);
      }
    }
  }

  const tick = state.tick;
  const resLingers = getResLingers(spatialEntry, gaiaRules);
  beginAllSeatRefreshes(players);
  for (let t = 0; t < activeTeams.length; t++) {
    refreshTeamMemory(cache, activeTeams[t], spatialEntry, resLingers, tick);
  }
  for (let p = 0; p < players.length; p++) {
    livingById = forgetSeatMemory(state, seatCaches[players[p]]!, entities, livingById, tick);
  }
}

export function isTileVisible(state: GameState, player: PlayerId, x: number, y: number): boolean {
  return isOccupied(state, player) && tileVisible(state, visibilityFor(state, player), x, y);
}

function tileVisible(state: GameState, visibility: PlayerVisibility, x: number, y: number): boolean {
  if (x < 0 || y < 0 || x >= state.width || y >= state.height) return false;
  return visibility.visible[tileIndex(state, Math.floor(x), Math.floor(y))] === 1;
}

export function isTileExplored(state: GameState, player: PlayerId, x: number, y: number): boolean {
  if (!isOccupied(state, player)) return false;
  if (x < 0 || y < 0 || x >= state.width || y >= state.height) return false;
  return visibilityFor(state, player).explored[tileIndex(state, Math.floor(x), Math.floor(y))] === 1;
}

export function isEntityVisible(state: GameState, player: PlayerId, entity: Entity): boolean {
  if (!isOccupied(state, player)) return false;
  // What an ally owns is always in this player's picture (#374): the ally
  // sees its own things, and allied vision is shared.
  if (entity.owner !== 0 && sameSide(state, player, entity.owner)) return true;
  return tileVisible(state, visibilityFor(state, player), entity.position.x, entity.position.y);
}
