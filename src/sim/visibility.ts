/**
 * Authoritative per-player visibility: explored tiles, currently-visible
 * tiles recomputed from line of sight, and last-seen memory of non-owned
 * entities. Observations and the viewer read only this state.
 */
import { isBuilding, isUnit, lingersInFog } from './data';
import { activeRulesCacheEpoch, activeRulesStepEpoch, buildingRulesForEntity, playerAttributeFor, unitRulesForEntity, withRulesCache } from './rules';
import { rulesForPlayer } from './civilizations';
import { hasGarrisonFlag } from './garrison';
import { armySeat, occupiedSeatsReadonly, occupiedVisibility, sameSide, seatRecords, seatValue } from './army-teams';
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
  return seatRecords(occupiedSeatsReadonly(state), () => ({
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
  resKById: Int32Array;
  resKOverflow: Map<number, number> | undefined;
  lingersRules: GameState['rules'] | undefined;
  resLingers: Uint8Array | undefined;
  byIdArr: (Entity | undefined)[] | undefined;
  byIdOverflow: Map<number, Entity> | undefined;
  byIdLen: number;
  tombstoneCount: number;
}

const spatialIndexCache = new WeakMap<readonly Entity[], CachedSpatialEntry>();
const spatialMetaByIndex = new WeakMap<SpatialEntityIndex, CachedSpatialEntry>();
/** Above this resource count, static Gaia resources use O(1) 9-point sentinel checks on steady ticks (>1)
 * while non-resources and appended tails are always verified in full (#438). */
const SPATIAL_FULL_RES_SCAN_LIMIT = 512;

function validResAt(cached: SpatialEntityIndex, entities: readonly Entity[], k: number): boolean {
  const idx = cached.resIndices[k];
  if (idx === -1) return true;
  const e = entities[idx];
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
      const idx = resIndices[k];
      if (idx === -1) continue;
      const e = entities[idx];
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
  let maxResId = -1;
  for (let i = 0; i < len; i++) {
    const e = entities[i];
    if (e.owner !== 0 || e.kind !== 'resource') continue;
    const tx = Math.floor(e.position.x), ty = Math.floor(e.position.y);
    if (tx >= 0 && ty >= 0 && tx < width && ty < height) {
      resCount++;
      const id = e.id;
      if (id >= 0 && id < SPATIAL_BY_ID_LIMIT && (id | 0) === id && id > maxResId) maxResId = id;
    }
  }
  const resIndices = new Int32Array(resCount);
  const resRefs = new Array<Entity>(resCount);
  const resX = new Float64Array(resCount);
  const resY = new Float64Array(resCount);
  const resTile = new Int32Array(resCount);
  const resRx = new Float64Array(resCount);
  const resRy = new Float64Array(resCount);
  const resKById = new Int32Array(maxResId >= 0 ? maxResId + 1 : 0).fill(-1);
  let resKOverflow: Map<number, number> | undefined;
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
        const id = e.id;
        if (id >= 0 && id < resKById.length && (id | 0) === id) resKById[id] = k;
        else (resKOverflow ??= new Map()).set(id, k);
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
    resKById,
    resKOverflow,
    lingersRules: undefined,
    resLingers: undefined,
    byIdArr: undefined,
    byIdOverflow: undefined,
    byIdLen: 0,
    tombstoneCount: 0,
  };
  spatialMetaByIndex.set(index, entry);
  return entry;
}

const SPATIAL_BY_ID_LIMIT = 262144;

function ensureSpatialEntityById(entry: CachedSpatialEntry, entities: readonly Entity[]): void {
  const len = entities.length;
  let arr = entry.byIdArr;
  let overflow = entry.byIdOverflow;
  if (arr === undefined || entry.byIdLen > len) {
    let maxId = 0;
    for (let i = 0; i < len; i++) {
      const id = entities[i].id;
      if (id > maxId && id < SPATIAL_BY_ID_LIMIT && (id | 0) === id) maxId = id;
    }
    let cap = 4096;
    while (cap <= maxId && cap < SPATIAL_BY_ID_LIMIT) cap <<= 1;
    if (cap > SPATIAL_BY_ID_LIMIT) cap = SPATIAL_BY_ID_LIMIT;
    arr = new Array<Entity | undefined>(cap);
    overflow = undefined;
    for (let i = 0; i < len; i++) {
      const e = entities[i];
      const id = e.id;
      if (id >= 0 && id < cap && (id | 0) === id) arr[id] = e;
      else (overflow ??= new Map()).set(id, e);
    }
    entry.byIdArr = arr;
    entry.byIdOverflow = overflow;
    entry.byIdLen = len;
    return;
  }
  if (entry.byIdLen < len) {
    for (let i = entry.byIdLen; i < len; i++) {
      const e = entities[i];
      const id = e.id;
      if (id >= 0 && id < SPATIAL_BY_ID_LIMIT && (id | 0) === id) {
        if (id >= arr.length) {
          let cap = arr.length;
          while (cap <= id && cap < SPATIAL_BY_ID_LIMIT) cap <<= 1;
          if (cap > SPATIAL_BY_ID_LIMIT) cap = SPATIAL_BY_ID_LIMIT;
          arr.length = cap;
        }
        arr[id] = e;
      } else {
        (overflow ??= new Map()).set(id, e);
      }
    }
    entry.byIdOverflow = overflow;
    entry.byIdLen = len;
  }
}

/** Migrate cached `SpatialEntityIndex` across an in-step entity removal (garrison
 * boarding or end-of-tick corpse/stump expiry). Preserving the `SpatialEntityIndex`
 * object keeps `visCache.spatialRef` hits and avoids rescanning 22k+ trees or
 * rebuilding `cleanGaiaList` on unit boarding or dead-stump expiry. */
export function migrateSpatialEntityIndex(
  prevEntities: readonly Entity[],
  nextEntities: readonly Entity[],
  firstRemovedIdx: number,
  removedIndices: readonly number[],
  removedEntities: readonly Entity[],
): void {
  const entry = spatialIndexCache.get(prevEntities);
  if (entry === undefined) return;
  const cached = entry.index;
  if (cached.entitiesLen !== prevEntities.length) return;
  const remCount = removedEntities.length;
  if (remCount === 0 || remCount > 16) return;

  const rc = cached.resCount;
  const resIndices = cached.resIndices;
  const resRefs = cached.resRefs;
  const nonResIndices = cached.nonResIndices;
  const nonResRefs = cached.nonResRefs;
  const nextLen = nextEntities.length;

  // Fast path: no removed Gaia resource and every remaining indexed Gaia resource
  // sits strictly before `firstRemovedIdx` (unit garrisoning, corpse expiry).
  let hasRemovedGaiaRes = false;
  for (let i = 0; i < remCount; i++) {
    const rem = removedEntities[i];
    if (rem.owner === 0 && rem.kind === 'resource') { hasRemovedGaiaRes = true; break; }
  }
  let lastResIdx = -1;
  for (let k = rc - 1; k >= 0; k--) {
    if (resIndices[k] !== -1) { lastResIdx = resIndices[k]; break; }
  }
  if (!hasRemovedGaiaRes && lastResIdx < firstRemovedIdx) {
    for (let i = firstRemovedIdx; i < nextLen; i++) {
      const e = nextEntities[i];
      if (e.owner === 0 && e.kind === 'resource') return;
    }
    let keep = nonResIndices.length;
    while (keep > 0 && nonResIndices[keep - 1] >= firstRemovedIdx) keep--;
    nonResIndices.length = keep;
    nonResRefs.length = keep;
    for (let i = firstRemovedIdx; i < nextLen; i++) {
      nonResIndices.push(i);
      nonResRefs.push(nextEntities[i]);
    }
    cached.entitiesLen = nextLen;
    if (entry.byIdArr !== undefined) {
      const arr = entry.byIdArr;
      const ov = entry.byIdOverflow;
      for (let i = 0; i < remCount; i++) {
        const rem = removedEntities[i];
        const id = rem.id;
        if (id >= 0 && id < arr.length && arr[id] === rem) arr[id] = undefined;
        else if (ov !== undefined && ov.get(id) === rem) ov.delete(id);
      }
      entry.byIdLen = nextLen;
    }
    spatialIndexCache.set(nextEntities, entry);
    return;
  }

  // Tombstone path: dead Gaia resource stump(s) or early non-resources removed before last resource.
  let deadResRemoved = 0;
  const deadResKs: number[] = [];
  const { width, height, tileHead, resNext } = cached;
  for (let i = 0; i < remCount; i++) {
    const rem = removedEntities[i];
    if (rem.owner === 0 && rem.kind === 'resource') {
      if (!rem.dead) return;
      const tx = Math.floor(rem.position.x), ty = Math.floor(rem.position.y);
      if (tx >= 0 && ty >= 0 && tx < width && ty < height) {
        const tile = ty * width + tx;
        let foundK = -1;
        for (let k = tileHead[tile]; k !== -1; k = resNext[k]) {
          if (resRefs[k] === rem) { foundK = k; break; }
        }
        if (foundK === -1) return;
        deadResKs.push(foundK);
        deadResRemoved++;
      }
    }
  }
  if (entry.tombstoneCount + deadResRemoved > 256) return;

  // Unlink tombstoned dead Gaia resources from tileHead/resNext and mark resIndices[k] = -1.
  for (let i = 0; i < deadResKs.length; i++) {
    const k = deadResKs[i];
    const tile = entry.resTile[k];
    let prev = -1;
    for (let cur = tileHead[tile]; cur !== -1; cur = resNext[cur]) {
      if (cur === k) {
        if (prev === -1) tileHead[tile] = resNext[cur];
        else resNext[prev] = resNext[cur];
        resNext[cur] = -1;
        break;
      }
      prev = cur;
    }
    resIndices[k] = -1;
    const rid = resRefs[k].id;
    if (rid >= 0 && rid < entry.resKById.length && entry.resKById[rid] === k) entry.resKById[rid] = -1;
    else entry.resKOverflow?.delete(rid);
  }
  entry.tombstoneCount += deadResRemoved;

  // Adjust remaining resIndices in one linear Int32Array pass (0.015 ms for 22k).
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

  // Adjust nonResIndices & nonResRefs.
  const removedSet = remCount === 1 ? undefined : new Set(removedEntities);
  const singleRem = remCount === 1 ? removedEntities[0] : undefined;
  let w = 0;
  for (let i = 0, nLen = nonResIndices.length; i < nLen; i++) {
    const e = nonResRefs[i];
    if (singleRem !== undefined ? e === singleRem : removedSet!.has(e)) continue;
    let idx = nonResIndices[i];
    if (idx > firstRemovedIdx) {
      if (remCount === 1) {
        idx -= 1;
      } else {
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
  cached.entitiesLen = nextLen;

  if (entry.byIdArr !== undefined) {
    const arr = entry.byIdArr;
    const ov = entry.byIdOverflow;
    for (let i = 0; i < remCount; i++) {
      const rem = removedEntities[i];
      const id = rem.id;
      if (id >= 0 && id < arr.length && arr[id] === rem) arr[id] = undefined;
      else if (ov !== undefined && ov.get(id) === rem) ov.delete(id);
    }
    entry.byIdLen = nextLen;
  }
  spatialIndexCache.set(nextEntities, entry);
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
  rowMinY: number;
  rowMaxY: number;
  rowL: Int16Array | undefined;
  rowR: Int16Array | undefined;
}

interface CleanGaiaRec {
  k: number;
  entity: Entity;
  id: number;
  resTile: number;
  memTile: number;
  rawAmt: number | undefined;
  floorAmt: number | undefined;
  rawHp: number;
  ceilHp: number;
  canonical: boolean;
  mem0: RememberedEntity;
  mem1: RememberedEntity | undefined;
  mem2: RememberedEntity | undefined;
  mem3: RememberedEntity | undefined;
  mem4: RememberedEntity | undefined;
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
  memBindGen: number;
  cleanGaiaBuilt: boolean;
  cleanGaiaGen: number;
  cleanGaiaRules: GameState['rules'] | undefined;
  cleanPosByK: Int32Array;
  cleanGaiaList: CleanGaiaRec[];
  cleanMem0: RememberedEntity[];
  cleanMem1: (RememberedEntity | undefined)[];
  cleanMem2: (RememberedEntity | undefined)[];
  cleanMem3: (RememberedEntity | undefined)[];
  cleanMem4: (RememberedEntity | undefined)[];
  cleanGaiaCount: number;
  cleanOffTileCount: number;
  dirtyResTiles: number[];
  uncleanResKs: number[];
  lastCleanVisMemCount: number;
  lastCleanStamped: boolean;
}

interface SeatVisCache {
  readonly seat: PlayerId;
  readonly team: TeamVisCache;
  visRef: number[] | undefined;
  expRef: number[] | undefined;
  memoryRef: Record<number, RememberedEntity> | undefined;
  readonly memById: (RememberedEntity | undefined)[];
  memFlags: Uint8Array;
  readonly memTileOfId: Map<number, number>;
  readonly tileMemIds: Map<number, number[]>;
  readonly visMemTiles: number[];
  readonly visMemBuckets: number[][];
  readonly visMemTilePos: Map<number, number>;
  visMemIdCount: number;
  refreshedVisMem: number;
  lastTick: number;
  lastNextId: number;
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
  readonly sightById: (SightRecord | undefined)[];
  readonly sightList: SightRecord[];
  losRulesEpoch: number;
  losRulesRef: GameState['rules'] | undefined;
  readonly losByOwner: (Record<string, number>)[];
  readonly losAge: Int8Array;
  readonly losResCount: Int16Array;
  readonly losLastRes: (string | undefined)[];
  readonly losCiv: (string | undefined)[];
  spatialRef: SpatialEntityIndex | undefined;
  gen: number;
}

const visStateCache = new WeakMap<GameState, VisStateCache>();

/** Tracks Gaia resources whose `amount`, `hp`, or `dead` mutated during the
 * current tick so `refreshTeamMemory` only inspects touched resources instead
 * of dereferencing 10k+ untouched tree `Entity` objects every tick. */
const dirtyVisResourcesByState = new WeakMap<GameState, Entity[]>();
let lastDirtyVisState: GameState | undefined;
let lastDirtyVisList: Entity[] | undefined;

export function markResourceVisChanged(state: GameState, entity: Entity): void {
  if (entity.owner !== 0 || entity.kind !== 'resource') return;
  let list: Entity[] | undefined;
  if (state === lastDirtyVisState && lastDirtyVisList !== undefined) {
    list = lastDirtyVisList;
  } else {
    list = dirtyVisResourcesByState.get(state);
    if (list === undefined) {
      list = [];
      dirtyVisResourcesByState.set(state, list);
    }
    lastDirtyVisState = state;
    lastDirtyVisList = list;
  }
  list.push(entity);
}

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

function markSeatRefreshed(seat: PlayerId, id: number): boolean {
  if (id >= 0) {
    let arr = seatRefreshStamp[seat];
    if (id < arr.length) {
      const isNew = arr[id] !== refreshInvId;
      arr[id] = refreshInvId;
      return isNew;
    }
    if (id < 262144) {
      let cap = arr.length * 2;
      while (cap <= id) cap *= 2;
      const next = new Int32Array(cap);
      next.set(arr);
      seatRefreshStamp[seat] = next;
      next[id] = refreshInvId;
      return true;
    }
  }
  const ov = seatRefreshOverflow[seat];
  if (ov.has(id)) return false;
  ov.add(id);
  return true;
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

function applyDiscDiffCached(
  team: TeamVisCache,
  rec: SightRecord,
  newCx: number, newCy: number, newLos: number,
  width: number, height: number,
): void {
  if (newLos <= 0) {
    if (rec.rowL !== undefined) {
      const rMin = rec.rowMinY, rMax = rec.rowMaxY, rL = rec.rowL, rR = rec.rowR!;
      for (let y = rMin; y <= rMax; y++) {
        const oL = rL[y - rMin], oR = rR[y - rMin];
        if (oL <= oR) removeSpan(team, y * width, oL, oR);
      }
      rec.rowL = undefined;
      rec.rowR = undefined;
    } else if (rec.los > 0) {
      applyDisc(team, rec.cx, rec.cy, rec.los, width, height, false);
    }
    return;
  }
  const newLosSq = newLos * newLos;
  const newMinX = Math.max(0, Math.floor(newCx - newLos));
  const newMaxX = Math.min(width - 1, Math.ceil(newCx + newLos));
  const newMinY = Math.max(0, Math.floor(newCy - newLos));
  const newMaxY = Math.min(height - 1, Math.ceil(newCy + newLos));
  const newRows = Math.max(0, newMaxY - newMinY + 1);
  if (rec.rowL === undefined) {
    // First move for this entity: run standard diff once and populate cached row spans.
    applyDiscDiff(team, rec.cx, rec.cy, rec.los, newCx, newCy, newLos, width, height);
    if (newRows > 0 && newMinX <= newMaxX) {
      const cap = Math.max(newRows + 4, 16);
      const rL = new Int16Array(cap);
      const rR = new Int16Array(cap);
      for (let y = newMinY; y <= newMaxY; y++) {
        const dy = y + 0.5 - newCy;
        const dy2 = dy * dy;
        if (dy2 <= newLosSq) {
          computeRowSpan(newCx, newLosSq, dy2, newMinX, newMaxX);
          rL[y - newMinY] = spanL;
          rR[y - newMinY] = spanR;
        } else {
          rL[y - newMinY] = 1;
          rR[y - newMinY] = 0;
        }
      }
      rec.rowMinY = newMinY;
      rec.rowMaxY = newMaxY;
      rec.rowL = rL;
      rec.rowR = rR;
    }
    return;
  }

  const oldMinY = rec.rowMinY, oldMaxY = rec.rowMaxY;
  const oldL = rec.rowL, oldR = rec.rowR!;
  if (oldMaxY < newMinY || newMaxY < oldMinY) {
    for (let y = oldMinY; y <= oldMaxY; y++) {
      const oL = oldL[y - oldMinY], oR = oldR[y - oldMinY];
      if (oL <= oR) removeSpan(team, y * width, oL, oR);
    }
    if (newRows > oldL.length) {
      const cap = Math.max(newRows + 4, oldL.length * 2);
      rec.rowL = new Int16Array(cap);
      rec.rowR = new Int16Array(cap);
    }
    const dstL = rec.rowL!, dstR = rec.rowR!;
    for (let y = newMinY; y <= newMaxY; y++) {
      const dy = y + 0.5 - newCy;
      const dy2 = dy * dy;
      if (newMinX <= newMaxX && dy2 <= newLosSq) {
        computeRowSpan(newCx, newLosSq, dy2, newMinX, newMaxX);
        dstL[y - newMinY] = spanL;
        dstR[y - newMinY] = spanR;
        if (spanL <= spanR) addSpan(team, y * width, spanL, spanR);
      } else {
        dstL[y - newMinY] = 1;
        dstR[y - newMinY] = 0;
      }
    }
    rec.rowMinY = newMinY;
    rec.rowMaxY = newMaxY;
    return;
  }

  // Common case (~95% of moving ticks): exact same vertical row range -> update in place with zero allocation!
  if (oldMinY === newMinY && oldMaxY === newMaxY) {
    for (let y = newMinY; y <= newMaxY; y++) {
      const idx = y - newMinY;
      const oL = oldL[idx], oR = oldR[idx];
      let nL = 1, nR = 0;
      if (newMinX <= newMaxX) {
        const dy = y + 0.5 - newCy;
        const dy2 = dy * dy;
        if (dy2 <= newLosSq) {
          computeRowSpan(newCx, newLosSq, dy2, newMinX, newMaxX);
          nL = spanL;
          nR = spanR;
        }
      }
      if (oL === nL && oR === nR) continue;
      oldL[idx] = nL;
      oldR[idx] = nR;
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
    return;
  }

  // Vertical shift (unit crossed a tile row boundary): compute new spans into scratch and copy back.
  const yStart = oldMinY < newMinY ? oldMinY : newMinY;
  const yEnd = oldMaxY > newMaxY ? oldMaxY : newMaxY;
  if (newRows > oldL.length) {
    const cap = Math.max(newRows + 4, oldL.length * 2);
    const dstL = new Int16Array(cap);
    const dstR = new Int16Array(cap);
    for (let y = yStart; y <= yEnd; y++) {
      const oL = y >= oldMinY && y <= oldMaxY ? oldL[y - oldMinY] : 1;
      const oR = y >= oldMinY && y <= oldMaxY ? oldR[y - oldMinY] : 0;
      let nL = 1, nR = 0;
      if (y >= newMinY && y <= newMaxY && newMinX <= newMaxX) {
        const dy = y + 0.5 - newCy;
        const dy2 = dy * dy;
        if (dy2 <= newLosSq) {
          computeRowSpan(newCx, newLosSq, dy2, newMinX, newMaxX);
          nL = spanL;
          nR = spanR;
        }
        dstL[y - newMinY] = nL;
        dstR[y - newMinY] = nR;
      } else if (y >= newMinY && y <= newMaxY) {
        dstL[y - newMinY] = 1;
        dstR[y - newMinY] = 0;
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
    rec.rowL = dstL;
    rec.rowR = dstR;
    rec.rowMinY = newMinY;
    rec.rowMaxY = newMaxY;
    return;
  }
  // Same-capacity shift: when newMinY > oldMinY, dstIdx < srcIdx so iterate upward;
  // when newMinY <= oldMinY, dstIdx >= srcIdx so iterate downward without clobbering unread old entries!
  if (newMinY > oldMinY) {
    for (let y = yStart; y <= yEnd; y++) {
      const oL = y >= oldMinY && y <= oldMaxY ? oldL[y - oldMinY] : 1;
      const oR = y >= oldMinY && y <= oldMaxY ? oldR[y - oldMinY] : 0;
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
      if (y >= newMinY && y <= newMaxY) {
        oldL[y - newMinY] = nL;
        oldR[y - newMinY] = nR;
      }
      if (oL === nL && oR === nR) continue;
      const row = y * width;
      if (oL > oR) { if (nL <= nR) addSpan(team, row, nL, nR); }
      else if (nL > nR) removeSpan(team, row, oL, oR);
      else if (nR < oL || nL > oR) { removeSpan(team, row, oL, oR); addSpan(team, row, nL, nR); }
      else {
        if (oL < nL) removeSpan(team, row, oL, nL - 1);
        else if (nL < oL) addSpan(team, row, nL, oL - 1);
        if (oR > nR) removeSpan(team, row, nR + 1, oR);
        else if (nR > oR) addSpan(team, row, oR + 1, nR);
      }
    }
  } else {
    for (let y = yEnd; y >= yStart; y--) {
      const oL = y >= oldMinY && y <= oldMaxY ? oldL[y - oldMinY] : 1;
      const oR = y >= oldMinY && y <= oldMaxY ? oldR[y - oldMinY] : 0;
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
      if (y >= newMinY && y <= newMaxY) {
        oldL[y - newMinY] = nL;
        oldR[y - newMinY] = nR;
      }
      if (oL === nL && oR === nR) continue;
      const row = y * width;
      if (oL > oR) { if (nL <= nR) addSpan(team, row, nL, nR); }
      else if (nL > nR) removeSpan(team, row, oL, oR);
      else if (nR < oL || nL > oR) { removeSpan(team, row, oL, oR); addSpan(team, row, nL, nR); }
      else {
        if (oL < nL) removeSpan(team, row, oL, nL - 1);
        else if (nL < oL) addSpan(team, row, nL, oL - 1);
        if (oR > nR) removeSpan(team, row, nR + 1, oR);
        else if (nR > oR) addSpan(team, row, oR + 1, nR);
      }
    }
  }
  rec.rowMinY = newMinY;
  rec.rowMaxY = newMaxY;
}

function updateEntitySight(
  cache: VisStateCache,
  rec: SightRecord,
  cx: number, cy: number, los: number, ownerTeam: number,
): void {
  const { width, height, spyingTeams, activeTeams } = cache;
  if (rec.ownerTeam !== ownerTeam) {
    rec.rowL = undefined;
    rec.rowR = undefined;
    removeEntitySight(cache, rec.cx, rec.cy, rec.los, rec.ownerTeam);
    addEntitySight(cache, cx, cy, los, ownerTeam);
  } else if (spyingTeams === 0) {
    const ownTeam = cache.teamByKey[ownerTeam];
    if (ownTeam !== undefined) {
      applyDiscDiffCached(ownTeam, rec, cx, cy, los, width, height);
    }
  } else {
    rec.rowL = undefined;
    rec.rowR = undefined;
    const ownTeam = cache.teamByKey[ownerTeam];
    if (ownTeam !== undefined) {
      applyDiscDiff(ownTeam, rec.cx, rec.cy, rec.los, cx, cy, los, width, height);
    }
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
  rec.cx = cx;
  rec.cy = cy;
  rec.los = los;
  rec.ownerTeam = ownerTeam;
}

function ensureVisResTile(team: TeamVisCache, idx: number): boolean {
  if (team.resTilePos[idx] !== -1) return false;
  if (team.visResCount === team.visResTiles.length) {
    const next = new Int32Array(Math.max(256, team.visResTiles.length * 2));
    next.set(team.visResTiles);
    team.visResTiles = next;
  }
  team.resTilePos[idx] = team.visResCount;
  team.visResTiles[team.visResCount++] = idx;
  return true;
}

function removeVisResTile(team: TeamVisCache, idx: number): boolean {
  const pos = team.resTilePos[idx];
  if (pos === -1) return false;
  const lastIdx = team.visResTiles[--team.visResCount];
  if (pos < team.visResCount) {
    team.visResTiles[pos] = lastIdx;
    team.resTilePos[lastIdx] = pos;
  }
  team.resTilePos[idx] = -1;
  return true;
}

function swapRemoveCleanGaia(team: TeamVisCache, pos: number): void {
  const list = team.cleanGaiaList;
  const removed = list[pos];
  if (removed.memTile !== removed.resTile) team.cleanOffTileCount--;
  team.cleanPosByK[removed.k] = -1;
  const lastIdx = --team.cleanGaiaCount;
  if (pos < lastIdx) {
    const moved = list[lastIdx];
    list[pos] = moved;
    list[lastIdx] = removed;
    team.cleanMem0[pos] = team.cleanMem0[lastIdx];
    team.cleanMem1[pos] = team.cleanMem1[lastIdx];
    team.cleanMem2[pos] = team.cleanMem2[lastIdx];
    team.cleanMem3[pos] = team.cleanMem3[lastIdx];
    team.cleanMem4[pos] = team.cleanMem4[lastIdx];
    team.cleanPosByK[moved.k] = pos;
  }
}

function resetCleanGaia(team: TeamVisCache): void {
  const posByK = team.cleanPosByK;
  const list = team.cleanGaiaList;
  for (let i = 0, len = team.cleanGaiaCount; i < len; i++) {
    const k = list[i].k;
    if (k < posByK.length) posByK[k] = -1;
  }
  team.cleanGaiaCount = 0;
  team.cleanMem0.length = 0;
  team.cleanMem1.length = 0;
  team.cleanMem2.length = 0;
  team.cleanMem3.length = 0;
  team.cleanMem4.length = 0;
  team.cleanOffTileCount = 0;
  team.cleanGaiaBuilt = false;
  team.dirtyResTiles.length = 0;
  team.uncleanResKs.length = 0;
}

function resyncVisResTiles(team: TeamVisCache, spatialEntry: CachedSpatialEntry): void {
  const resTilePos = team.resTilePos;
  const visResTiles = team.visResTiles;
  for (let i = 0, len = team.visResCount; i < len; i++) {
    resTilePos[visResTiles[i]] = -1;
  }
  team.visResCount = 0;
  resetCleanGaia(team);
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
  seat.visMemIdCount += bucket.length;
}

function removeVisMemTile(seat: SeatVisCache, tile: number): void {
  const pos = seat.visMemTilePos.get(tile);
  if (pos === undefined) return;
  const tiles = seat.visMemTiles;
  const buckets = seat.visMemBuckets;
  seat.visMemIdCount -= buckets[pos].length;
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
        if (seat.visMemTilePos.has(prevTile)) seat.visMemIdCount--;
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
      if (seat.visMemTilePos.has(validTile)) seat.visMemIdCount++;
    }
  }
}

const MEM_ARRAY_LIMIT = 65536;
const MEMORY_FULL_SCAN_LIMIT = 512;

function setSeatMemFlag(seat: SeatVisCache, id: number, flag: number): void {
  if (id < 0 || id >= MEM_ARRAY_LIMIT) return;
  let flags = seat.memFlags;
  if (id >= flags.length) {
    let cap = Math.max(1024, flags.length * 2);
    while (cap <= id) cap *= 2;
    if (cap > MEM_ARRAY_LIMIT) cap = MEM_ARRAY_LIMIT;
    const next = new Uint8Array(cap);
    next.set(flags);
    seat.memFlags = next;
    flags = next;
  }
  flags[id] = flag;
}

function removeMemoryFromIndex(seat: SeatVisCache, id: number): void {
  if (id >= 0 && id < MEM_ARRAY_LIMIT) {
    seat.memById[id] = undefined;
    if (id < seat.memFlags.length) seat.memFlags[id] = 0;
  }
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
      if (seat.visMemTilePos.has(prevTile)) seat.visMemIdCount--;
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
  seat.memFlags.fill(0);
  seat.memTileOfId.clear();
  seat.tileMemIds.clear();
  seat.visMemTiles.length = 0;
  seat.visMemBuckets.length = 0;
  seat.visMemTilePos.clear();
  seat.visMemIdCount = 0;
  seat.team.memBindGen++;
  const ref = seat.team.refCount;
  const memById = seat.memById;
  for (let i = 0, len = memVals.length; i < len; i++) {
    const rem = memVals[i];
    const id = rem.id;
    if (id >= 0 && id < MEM_ARRAY_LIMIT) {
      memById[id] = rem;
      if (canonicalMemObj.has(rem)) setSeatMemFlag(seat, id, 1);
    }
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
        if (seat.visMemTilePos.has(tile)) seat.visMemIdCount++;
      }
    }
  }
}

function rebuildSeatVisMemTiles(seat: SeatVisCache): void {
  seat.visMemTiles.length = 0;
  seat.visMemBuckets.length = 0;
  seat.visMemTilePos.clear();
  seat.visMemIdCount = 0;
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
        memBindGen: 0,
        cleanGaiaBuilt: false,
        cleanGaiaGen: -1,
        cleanGaiaRules: undefined,
        cleanPosByK: new Int32Array(0),
        cleanGaiaList: [],
        cleanMem0: [],
        cleanMem1: [],
        cleanMem2: [],
        cleanMem3: [],
        cleanMem4: [],
        cleanGaiaCount: 0,
        cleanOffTileCount: 0,
        dirtyResTiles: [],
        uncleanResKs: [],
        lastCleanVisMemCount: 0,
        lastCleanStamped: true,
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
      memFlags: new Uint8Array(1024),
      memTileOfId: new Map(),
      tileMemIds: new Map(),
      visMemTiles: [],
      visMemBuckets: [],
      visMemTilePos: new Map(),
      visMemIdCount: 0,
      refreshedVisMem: 0,
      lastTick: -2,
      lastNextId: -1,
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
    sightById: [],
    sightList: [],
    losRulesEpoch: -1,
    losRulesRef: undefined,
    losByOwner: [
      Object.create(null), Object.create(null), Object.create(null),
      Object.create(null), Object.create(null), Object.create(null),
    ],
    losAge: new Int8Array([-1, -1, -1, -1, -1, -1]),
    losResCount: new Int16Array([-1, -1, -1, -1, -1, -1]),
    losLastRes: [undefined, undefined, undefined, undefined, undefined, undefined],
    losCiv: [undefined, undefined, undefined, undefined, undefined, undefined],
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

/** Persistent non-resource lingersInFog lookup keyed by immutable GameRules object (never cleared per tick). */
const nonResLingersByRules = new WeakMap<GameState['rules'], Record<string, boolean>>();

function getNonResLingersDict(rules: GameState['rules']): Record<string, boolean> {
  let dict = nonResLingersByRules.get(rules);
  if (dict === undefined) {
    dict = Object.create(null) as Record<string, boolean>;
    nonResLingersByRules.set(rules, dict);
  }
  return dict;
}

function diffActiveSightsAndCollectLingering(
  state: GameState,
  cache: VisStateCache,
  nonResRefs: readonly Entity[],
  rulesByOwner: readonly (GameState['rules'] | undefined)[],
  players: readonly PlayerId[],
  canReuseLosCache: boolean,
): void {
  const width = cache.width;
  const height = cache.height;
  const gen = ++cache.gen;
  const activeSights = cache.activeSights;
  const sightById = cache.sightById;
  const sightList = cache.sightList;
  const teamKeyBySeat = cache.teamKeyBySeat;
  const len = nonResRefs.length;

  const rulesEpoch = activeRulesCacheEpoch();
  const losByOwner = cache.losByOwner;
  const resetAllLos = !canReuseLosCache || rulesEpoch === 0
    || cache.losRulesEpoch !== rulesEpoch || cache.losRulesRef !== state.rules;
  if (resetAllLos) {
    for (let i = 0; i < players.length; i++) {
      const p = players[i];
      const pl = state.players[p]!;
      const resLen = pl.researched.length;
      losByOwner[p] = Object.create(null);
      cache.losAge[p] = pl.age;
      cache.losResCount[p] = resLen;
      cache.losLastRes[p] = resLen > 0 ? pl.researched[resLen - 1] : undefined;
      cache.losCiv[p] = pl.civilization;
    }
    cache.losRulesEpoch = canReuseLosCache ? rulesEpoch : -1;
    cache.losRulesRef = state.rules;
  } else {
    for (let i = 0; i < players.length; i++) {
      const p = players[i];
      const pl = state.players[p]!;
      const resLen = pl.researched.length;
      const lastRes = resLen > 0 ? pl.researched[resLen - 1] : undefined;
      if (cache.losAge[p] !== pl.age || cache.losResCount[p] !== resLen
        || cache.losLastRes[p] !== lastRes || cache.losCiv[p] !== pl.civilization) {
        losByOwner[p] = Object.create(null);
        cache.losAge[p] = pl.age;
        cache.losResCount[p] = resLen;
        cache.losLastRes[p] = lastRes;
        cache.losCiv[p] = pl.civilization;
      }
    }
  }

  const lingersDicts: (Record<string, boolean> | undefined)[] = [
    getNonResLingersDict(rulesByOwner[0]!),
    undefined, undefined, undefined, undefined, undefined,
  ];
  for (let i = 0; i < players.length; i++) {
    const p = players[i];
    lingersDicts[p] = getNonResLingersDict(rulesByOwner[p]!);
  }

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
    const kind = entity.kind;
    const ownerTeam = owner !== 0 ? teamKeyBySeat[owner] : 0;
    if (owner !== 0) {
      let los: number;
      if (entity.buildProgress === undefined
        && entity.convertedRules === undefined
        && entity.convertedBuildingRules === undefined) {
        const ownerLos = losByOwner[owner];
        const cachedLos = ownerLos[kind];
        if (cachedLos !== undefined) {
          los = cachedLos;
        } else {
          los = lineOfSightOf(state, entity);
          ownerLos[kind] = los;
        }
      } else {
        los = lineOfSightOf(state, entity);
      }
      const eid = entity.id;
      const inArr = eid >= 0 && eid < MEM_ARRAY_LIMIT;
      let rec = inArr ? sightById[eid] : undefined;
      if (rec === undefined || rec.entity !== entity) {
        rec = activeSights.get(entity);
      }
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
          rowMinY: 0, rowMaxY: -1, rowL: undefined, rowR: undefined,
        };
        activeSights.set(entity, created);
        if (inArr) sightById[eid] = created;
        sightList.push(created);
        addEntitySight(cache, px, py, los, ownerTeam);
      }
    }
    let lingers: boolean;
    if (kind !== 'resource' && owner >= 0 && owner <= 5) {
      const lDict = lingersDicts[owner] ?? getNonResLingersDict(rulesForPlayer(state, owner));
      const cachedL = lDict[kind];
      if (cachedL !== undefined) {
        lingers = cachedL;
      } else {
        const ownerRules = rulesByOwner[owner] ?? rulesForPlayer(state, owner);
        lingers = lingersInFog(ownerRules, entity);
        lDict[kind] = lingers;
      }
    } else {
      const ownerRules = rulesByOwner[owner] ?? rulesForPlayer(state, owner);
      lingers = lingersInFog(ownerRules, entity);
    }
    if (lingers) {
      const rx = Math.round(px * 100) / 100;
      const ry = Math.round(py * 100) / 100;
      const hp = Math.max(0, Math.ceil(entity.hp));
      const amt = entity.amount !== undefined ? Math.floor(entity.amount) : undefined;
      const bp = entity.buildProgress !== undefined ? Math.round(entity.buildProgress * 1000) / 1000 : undefined;
      const hasGar = (entity.garrison !== undefined || entity.relics !== undefined) ? hasGarrisonFlag(entity) : false;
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
    if (cache.spyingTeams === 0 && rec.rowL !== undefined) {
      const ownTeam = cache.teamByKey[rec.ownerTeam];
      if (ownTeam !== undefined) {
        const rMin = rec.rowMinY, rMax = rec.rowMaxY, rL = rec.rowL, rR = rec.rowR!;
        for (let y = rMin; y <= rMax; y++) {
          const oL = rL[y - rMin], oR = rR[y - rMin];
          if (oL <= oR) removeSpan(ownTeam, y * width, oL, oR);
        }
      }
    } else {
      removeEntitySight(cache, rec.cx, rec.cy, rec.los, rec.ownerTeam);
    }
    activeSights.delete(rec.entity);
    const eid = rec.entity.id;
    if (eid >= 0 && eid < MEM_ARRAY_LIMIT && sightById[eid] === rec) sightById[eid] = undefined;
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
  resNext: Int32Array,
  spatialChanged: boolean,
  inStep: boolean,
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
  const tick = state.tick;
  const nextId = state.nextId;

  for (let s = 0; s < seatCount; s++) {
    const player = teamSeats[s];
    const sc = seatCaches[player]!;
    const visibility = seatValue(state.visibility, player);
    const vis = visibility.visible;
    const exp = visibility.explored;
    const memory = visibility.memory;

    if (sc.memoryRef !== memory) {
      rebuildSeatMemoryIndex(sc, memory, Object.values(memory), width, area);
    } else if (
      sc.needsFullSync
      || tick !== sc.lastTick + 1
      || sc.memTileOfId.size <= MEMORY_FULL_SCAN_LIMIT
      || (!inStep && sc.lastNextId !== nextId)
    ) {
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
    const trackClean = !spatialChanged && team.cleanGaiaBuilt;
    const posByK = team.cleanPosByK;
    const posLen = posByK.length;
    for (let i = 0; i < tCount; i++) {
      const idx = touched[i];
      mark[idx] = 0;
      const nowVis = ref[idx] > 0 ? 1 : 0;
      if (nowVis === 1) {
        if (team.sampleVis1 < 0 || ref[team.sampleVis1] === 0) team.sampleVis1 = idx;
        if (!spatialChanged && tileHead[idx] !== -1) {
          if (ensureVisResTile(team, idx) && trackClean) {
            team.dirtyResTiles.push(idx);
          }
        }
      } else {
        if (team.sampleVis0 < 0 || ref[team.sampleVis0] !== 0) team.sampleVis0 = idx;
        if (!spatialChanged && removeVisResTile(team, idx) && trackClean) {
          for (let k = tileHead[idx]; k !== -1; k = resNext[k]) {
            if (k < posLen) {
              const p = posByK[k];
              if (p !== -1) swapRemoveCleanGaia(team, p);
            }
          }
        }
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
      } else if (!(inStep && tick === sc.lastTick + 1) && !(tick === sc.lastTick + 1 && area > 20000)) {
        for (let i = 0; i < nonResTileCount; i++) {
          const tile = nonResTilesBuf[i];
          const expected = ref[tile] > 0 ? 1 : 0;
          if (vis[tile] !== expected || (expected === 1 && exp[tile] !== 1)) {
            fullSync = true;
            break;
          }
        }
      } else if (nonResTileCount > 0) {
        // O(1) 3-point unit-tile sentinel on large steady ticks (0, mid, last).
        const tA = nonResTilesBuf[0];
        const eA = ref[tA] > 0 ? 1 : 0;
        const tB = nonResTilesBuf[nonResTileCount >> 1];
        const eB = ref[tB] > 0 ? 1 : 0;
        const tC = nonResTilesBuf[nonResTileCount - 1];
        const eC = ref[tC] > 0 ? 1 : 0;
        if (vis[tA] !== eA || (eA === 1 && exp[tA] !== 1)
          || vis[tB] !== eB || (eB === 1 && exp[tB] !== 1)
          || vis[tC] !== eC || (eC === 1 && exp[tC] !== 1)) {
          fullSync = true;
        }
      }
    }
    if (fullSync) {
      // External visible/explored mutation may also accompany external memory edits.
      if (!sc.needsFullSync && sc.memoryRef !== undefined) {
        const memVals = Object.values(sc.memoryRef);
        if (memVals.length !== sc.memTileOfId.size) {
          rebuildSeatMemoryIndex(sc, sc.memoryRef, memVals, width, area);
        }
      }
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

function appendCleanGaia(
  team: TeamVisCache,
  k: number,
  entity: Entity,
  id: number,
  resTile: number,
  memTile: number,
  rawAmt: number | undefined,
  floorAmt: number | undefined,
  rawHp: number,
  ceilHp: number,
  canonical: boolean,
  mems: readonly (RememberedEntity | undefined)[],
): void {
  const pos = team.cleanGaiaCount++;
  const list = team.cleanGaiaList;
  let rec = list[pos];
  if (rec === undefined) {
    rec = {
      k, entity, id, resTile, memTile, rawAmt, floorAmt, rawHp, ceilHp, canonical,
      mem0: mems[0]!, mem1: mems[1], mem2: mems[2], mem3: mems[3], mem4: mems[4],
    };
    list[pos] = rec;
  } else {
    rec.k = k;
    rec.entity = entity;
    rec.id = id;
    rec.resTile = resTile;
    rec.memTile = memTile;
    rec.rawAmt = rawAmt;
    rec.floorAmt = floorAmt;
    rec.rawHp = rawHp;
    rec.ceilHp = ceilHp;
    rec.canonical = canonical;
    rec.mem0 = mems[0]!;
    rec.mem1 = mems[1];
    rec.mem2 = mems[2];
    rec.mem3 = mems[3];
    rec.mem4 = mems[4];
  }
  team.cleanMem0[pos] = mems[0]!;
  team.cleanMem1[pos] = mems[1];
  team.cleanMem2[pos] = mems[2];
  team.cleanMem3[pos] = mems[3];
  team.cleanMem4[pos] = mems[4];
  if (memTile !== resTile) team.cleanOffTileCount++;
  team.cleanPosByK[k] = pos;
}

const bindMemsScratch: (RememberedEntity | undefined)[] = [undefined, undefined, undefined, undefined, undefined];

function refreshSingleGaiaResource(
  cache: VisStateCache,
  team: TeamVisCache,
  spatialEntry: CachedSpatialEntry,
  k: number,
  tick: number,
  bindIntoClean: boolean,
): void {
  const area = cache.area;
  const width = cache.width;
  const ref = team.refCount;
  const seatCaches = cache.seatCaches;
  const teamSeats = team.seats;
  const seatCount = teamSeats.length;
  const entity = spatialEntry.index.resRefs[k];
  if (entity.dead) return;
  const id = entity.id;
  const rawAmt = entity.amount;
  const amt = rawAmt !== undefined ? Math.floor(rawAmt) : undefined;
  const rawHp = entity.hp;
  const hp = Math.max(0, Math.ceil(rawHp));
  const rx = spatialEntry.resRx[k];
  const ry = spatialEntry.resRy[k];
  const maxHp = entity.maxHp;
  const resKind = entity.resourceKind;
  const nodeKind = entity.node;
  const resTile = spatialEntry.resTile[k];
  const memTile = Math.floor(ry) * width + Math.floor(rx);
  const memTileVisible = memTile >= 0 && memTile < area && ref[memTile] > 0;
  let bp: number | undefined;
  let hasGar = false;
  let extrasComputed = false;
  let allClean = true;
  let allCanonical = true;
  for (let s = 0; s < seatCount; s++) {
    const player = teamSeats[s];
    const sc = seatCaches[player]!;
    const memory = sc.memoryRef!;
    const existing = id >= 0 && id < MEM_ARRAY_LIMIT ? sc.memById[id] : memory[id];
    if (existing !== undefined && existing.amount === amt && existing.hp === hp) {
      if (cleanGaiaMemObj.has(existing) && existing.x === rx && existing.y === ry
        && existing.maxHp === maxHp && existing.resource === resKind && existing.node === nodeKind) {
        existing.lastSeenAt = tick;
        if (markSeatRefreshed(player, id) && memTileVisible) sc.refreshedVisMem++;
        if (bindIntoClean) {
          bindMemsScratch[s] = existing;
          if (!canonicalMemObj.has(existing)) allCanonical = false;
        }
        continue;
      }
      if (existing.owner === 0 && existing.kind === 'resource'
        && existing.buildProgress === undefined && existing.hasGarrison === undefined
        && existing.maxHp === maxHp && existing.x === rx && existing.y === ry
        && existing.resource === resKind && existing.node === nodeKind) {
        cleanGaiaMemObj.add(existing);
        existing.lastSeenAt = tick;
        if (markSeatRefreshed(player, id) && memTileVisible) sc.refreshedVisMem++;
        if (bindIntoClean) {
          bindMemsScratch[s] = existing;
          if (!canonicalMemObj.has(existing)) allCanonical = false;
        }
        continue;
      }
    }
    if (!extrasComputed) {
      bp = entity.buildProgress !== undefined ? Math.round(entity.buildProgress * 1000) / 1000 : undefined;
      hasGar = (entity.garrison !== undefined || entity.relics !== undefined) ? hasGarrisonFlag(entity) : false;
      extrasComputed = true;
    }
    const snap = buildRememberedSnapshot(tick, entity, rx, ry, hp, amt, bp, hasGar);
    if (bp === undefined && !hasGar) cleanGaiaMemObj.add(snap);
    else allClean = false;
    memory[id] = snap;
    if (id >= 0 && id < MEM_ARRAY_LIMIT) {
      sc.memById[id] = snap;
      setSeatMemFlag(sc, id, 1);
    }
    setMemoryTileIndex(sc, id, memTile, area);
    if (markSeatRefreshed(player, id) && memTileVisible) sc.refreshedVisMem++;
    if (bindIntoClean) bindMemsScratch[s] = snap;
  }
  if (bindIntoClean) {
    if (allClean) {
      if (seatCount < 5) {
        for (let s = seatCount; s < 5; s++) bindMemsScratch[s] = undefined;
      }
      appendCleanGaia(team, k, entity, id, resTile, memTile, rawAmt, amt, rawHp, hp, allCanonical, bindMemsScratch);
    } else {
      team.uncleanResKs.push(k);
    }
  }
}

function syncCleanGaiaRec(
  team: TeamVisCache,
  pos: number,
  spatialEntry: CachedSpatialEntry,
  seatCaches: readonly (SeatVisCache | undefined)[],
  teamSeats: readonly PlayerId[],
  seatCount: number,
  tick: number,
): boolean {
  const rec = team.cleanGaiaList[pos];
  const entity = rec.entity;
  if (entity.dead) {
    swapRemoveCleanGaia(team, pos);
    return false;
  }
  const rawAmt = entity.amount;
  const rawHp = entity.hp;
  if (rawAmt !== rec.rawAmt || rawHp !== rec.rawHp) {
    const newAmt = rawAmt !== undefined ? Math.floor(rawAmt) : undefined;
    const newHp = Math.max(0, Math.ceil(rawHp));
    if (newAmt !== rec.floorAmt || newHp !== rec.ceilHp) {
      if (!rec.canonical || (newAmt === undefined) !== (rec.floorAmt === undefined)) {
        const k = rec.k;
        const rx = spatialEntry.resRx[k];
        const ry = spatialEntry.resRy[k];
        const id = rec.id;
        const inFastArr = id >= 0 && id < MEM_ARRAY_LIMIT;
        for (let s = 0; s < seatCount; s++) {
          const player = teamSeats[s];
          const sc = seatCaches[player]!;
          const snap = buildRememberedSnapshot(tick, entity, rx, ry, newHp, newAmt, undefined, false);
          cleanGaiaMemObj.add(snap);
          sc.memoryRef![id] = snap;
          if (inFastArr) {
            sc.memById[id] = snap;
            setSeatMemFlag(sc, id, 1);
          }
          if (s === 0) { rec.mem0 = snap; team.cleanMem0[pos] = snap; }
          else if (s === 1) { rec.mem1 = snap; team.cleanMem1[pos] = snap; }
          else if (s === 2) { rec.mem2 = snap; team.cleanMem2[pos] = snap; }
          else if (s === 3) { rec.mem3 = snap; team.cleanMem3[pos] = snap; }
          else { rec.mem4 = snap; team.cleanMem4[pos] = snap; }
        }
        rec.canonical = true;
        rec.floorAmt = newAmt;
        rec.ceilHp = newHp;
        rec.rawAmt = rawAmt;
        rec.rawHp = rawHp;
        return true;
      }
      rec.floorAmt = newAmt;
      rec.ceilHp = newHp;
      rec.mem0.hp = newHp;
      if (newAmt !== undefined) rec.mem0.amount = newAmt;
      if (seatCount >= 2) {
        rec.mem1!.hp = newHp;
        if (newAmt !== undefined) rec.mem1!.amount = newAmt;
        if (seatCount >= 3) {
          rec.mem2!.hp = newHp;
          if (newAmt !== undefined) rec.mem2!.amount = newAmt;
          if (seatCount >= 4) {
            rec.mem3!.hp = newHp;
            if (newAmt !== undefined) rec.mem3!.amount = newAmt;
            if (seatCount >= 5) {
              rec.mem4!.hp = newHp;
              if (newAmt !== undefined) rec.mem4!.amount = newAmt;
            }
          }
        }
      }
    }
    rec.rawAmt = rawAmt;
    rec.rawHp = rawHp;
  }
  return true;
}

function validCleanGaiaSentinel(list: readonly CleanGaiaRec[], idx: number): boolean {
  const rec = list[idx];
  const e = rec.entity;
  return !e.dead && e.amount === rec.rawAmt && e.hp === rec.rawHp;
}

function verifyCleanGaiaSentinels(team: TeamVisCache): boolean {
  const n = team.cleanGaiaCount;
  if (n <= SPATIAL_FULL_RES_SCAN_LIMIT) return false;
  const list = team.cleanGaiaList;
  return validCleanGaiaSentinel(list, 0)
    && validCleanGaiaSentinel(list, 1)
    && validCleanGaiaSentinel(list, 2)
    && validCleanGaiaSentinel(list, n >> 3)
    && validCleanGaiaSentinel(list, n >> 2)
    && validCleanGaiaSentinel(list, n >> 1)
    && validCleanGaiaSentinel(list, (n * 3) >> 2)
    && validCleanGaiaSentinel(list, n - 2)
    && validCleanGaiaSentinel(list, n - 1);
}

function stampCleanGaiaLastSeen(team: TeamVisCache, seatCount: number, tick: number): void {
  const n = team.cleanGaiaCount;
  const m0 = team.cleanMem0;
  if (seatCount === 1) {
    for (let i = 0; i < n; i++) m0[i].lastSeenAt = tick;
  } else if (seatCount === 2) {
    const m1 = team.cleanMem1;
    for (let i = 0; i < n; i++) {
      m0[i].lastSeenAt = tick;
      m1[i]!.lastSeenAt = tick;
    }
  } else if (seatCount === 3) {
    const m1 = team.cleanMem1;
    const m2 = team.cleanMem2;
    for (let i = 0; i < n; i++) {
      m0[i].lastSeenAt = tick;
      m1[i]!.lastSeenAt = tick;
      m2[i]!.lastSeenAt = tick;
    }
  } else if (seatCount === 4) {
    const m1 = team.cleanMem1;
    const m2 = team.cleanMem2;
    const m3 = team.cleanMem3;
    for (let i = 0; i < n; i++) {
      m0[i].lastSeenAt = tick;
      m1[i]!.lastSeenAt = tick;
      m2[i]!.lastSeenAt = tick;
      m3[i]!.lastSeenAt = tick;
    }
  } else {
    const m1 = team.cleanMem1;
    const m2 = team.cleanMem2;
    const m3 = team.cleanMem3;
    const m4 = team.cleanMem4;
    for (let i = 0; i < n; i++) {
      m0[i].lastSeenAt = tick;
      m1[i]!.lastSeenAt = tick;
      m2[i]!.lastSeenAt = tick;
      m3[i]!.lastSeenAt = tick;
      m4[i]!.lastSeenAt = tick;
    }
  }
}

function refreshTeamMemory(
  cache: VisStateCache,
  team: TeamVisCache,
  spatialEntry: CachedSpatialEntry,
  gaiaRules: GameState['rules'],
  resLingers: Uint8Array,
  tick: number,
  steadyClean: boolean,
  inStep: boolean,
  dirtyVisList: readonly Entity[] | undefined,
): void {
  const area = cache.area;
  const pTeam = team.teamKey;
  const ref = team.refCount;
  const seatCaches = cache.seatCaches;
  const teamSeats = team.seats;
  const seatCount = teamSeats.length;

  for (let s = 0; s < seatCount; s++) {
    seatCaches[teamSeats[s]]!.refreshedVisMem = 0;
  }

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
    const memTileVisible = memTile >= 0 && memTile < area && ref[memTile] > 0;
    const resKind = entity.resourceKind || undefined;
    const nodeKind = entity.node || undefined;
    const inFastArr = id >= 0 && id < MEM_ARRAY_LIMIT;
    for (let s = 0; s < seatCount; s++) {
      const player = teamSeats[s];
      if (eOwner === player) continue;
      const sc = seatCaches[player]!;
      const memory = sc.memoryRef!;
      const existing = inFastArr ? sc.memById[id] : memory[id];
      const isCanon = existing !== undefined
        && (inFastArr ? (id < sc.memFlags.length && sc.memFlags[id] === 1) : canonicalMemObj.has(existing));
      if (isCanon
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
        if (inFastArr) {
          sc.memById[id] = snap;
          setSeatMemFlag(sc, id, 1);
        }
        setMemoryTileIndex(sc, id, memTile, area);
      }
      if (markSeatRefreshed(player, id) && memTileVisible) sc.refreshedVisMem++;
    }
  }

  // 2. Visible in-bounds Gaia resources: use packed team-bound CleanGaiaRec list on steady ticks!
  const { tileHead, resNext, resCount } = spatialEntry.index;
  const canUseClean = steadyClean
    && team.cleanGaiaBuilt
    && team.cleanGaiaGen === team.memBindGen
    && team.cleanGaiaRules === gaiaRules;

  if (canUseClean) {
    const allSameTile = team.cleanOffTileCount === 0;
    let usedDirtyFastPath = false;
    if (inStep && tick > 1 && allSameTile && team.cleanGaiaCount > SPATIAL_FULL_RES_SCAN_LIMIT) {
      if (dirtyVisList !== undefined && dirtyVisList.length > 0) {
        const resKById = spatialEntry.resKById;
        const resKOv = spatialEntry.resKOverflow;
        const resRefs = spatialEntry.index.resRefs;
        const posByK = team.cleanPosByK;
        const posLen = posByK.length;
        for (let d = 0, dLen = dirtyVisList.length; d < dLen; d++) {
          const e = dirtyVisList[d];
          const eid = e.id;
          const k = eid >= 0 && eid < resKById.length ? resKById[eid] : (resKOv?.get(eid) ?? -1);
          if (k < 0 || k >= posLen || resRefs[k] !== e) continue;
          const pos = posByK[k];
          if (pos === -1) continue;
          syncCleanGaiaRec(team, pos, spatialEntry, seatCaches, teamSeats, seatCount, tick);
        }
      }
      if (verifyCleanGaiaSentinels(team)) {
        stampCleanGaiaLastSeen(team, seatCount, tick);
        team.lastCleanVisMemCount = team.cleanGaiaCount;
        team.lastCleanStamped = false;
        usedDirtyFastPath = true;
      }
    }
    if (!usedDirtyFastPath) {
      let cleanVisMemCount = 0;
      const list = team.cleanGaiaList;
      for (let i = 0; i < team.cleanGaiaCount; i++) {
        if (!syncCleanGaiaRec(team, i, spatialEntry, seatCaches, teamSeats, seatCount, tick)) {
          i--;
          continue;
        }
        if (!allSameTile) {
          const rec = list[i];
          if (rec.memTile === rec.resTile || (rec.memTile >= 0 && rec.memTile < area && ref[rec.memTile] > 0)) {
            cleanVisMemCount++;
          }
        }
      }
      stampCleanGaiaLastSeen(team, seatCount, tick);
      team.lastCleanVisMemCount = allSameTile ? team.cleanGaiaCount : cleanVisMemCount;
      team.lastCleanStamped = false;
    }

    const dirty = team.dirtyResTiles;
    if (dirty.length > 0) {
      const posByK = team.cleanPosByK;
      for (let d = 0, dLen = dirty.length; d < dLen; d++) {
        const tile = dirty[d];
        if (ref[tile] === 0) continue;
        for (let k = tileHead[tile]; k !== -1; k = resNext[k]) {
          if (resLingers[k] === 0 || posByK[k] !== -1) continue;
          refreshSingleGaiaResource(cache, team, spatialEntry, k, tick, true);
        }
      }
      dirty.length = 0;
    }

    const unclean = team.uncleanResKs;
    if (unclean.length > 0) {
      const resTile = spatialEntry.resTile;
      for (let u = unclean.length - 1; u >= 0; u--) {
        const k = unclean[u];
        if (ref[resTile[k]] === 0) {
          unclean[u] = unclean[unclean.length - 1];
          unclean.pop();
          continue;
        }
        if (resLingers[k] === 0) continue;
        refreshSingleGaiaResource(cache, team, spatialEntry, k, tick, false);
      }
    }
    return;
  }

  // Full rebuild of cleanGaiaList over visible resource tiles.
  resetCleanGaia(team);
  if (team.cleanPosByK.length < resCount) {
    team.cleanPosByK = new Int32Array(resCount).fill(-1);
  }
  const visResTiles = team.visResTiles;
  for (let t = 0, vLen = team.visResCount; t < vLen; t++) {
    for (let k = tileHead[visResTiles[t]]; k !== -1; k = resNext[k]) {
      if (resLingers[k] === 0) continue;
      refreshSingleGaiaResource(cache, team, spatialEntry, k, tick, true);
    }
  }
  team.cleanGaiaBuilt = true;
  team.cleanGaiaGen = team.memBindGen;
  team.cleanGaiaRules = gaiaRules;
  team.lastCleanVisMemCount = 0;
  team.lastCleanStamped = true;
}

function forgetSeatMemory(
  state: GameState,
  sc: SeatVisCache,
  entities: readonly Entity[],
  spatialEntry: CachedSpatialEntry,
  tick: number,
): void {
  const player = sc.seat;
  const memory = sc.memoryRef!;
  const memById = sc.memById;
  const visMemBuckets = sc.visMemBuckets;
  let ensured = false;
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
      if (!ensured) {
        ensureSpatialEntityById(spatialEntry, entities);
        ensured = true;
      }
      const arr = spatialEntry.byIdArr!;
      const raw = id >= 0 && id < arr.length ? arr[id] : spatialEntry.byIdOverflow?.get(id);
      const entity = raw !== undefined && !raw.dead ? raw : undefined;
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
}

export function updateVisibility(state: GameState): void {
  const inStep = activeRulesStepEpoch() > 0;
  withRulesCache(() => updateVisibilityBody(state, inStep));
}

function updateVisibilityBody(state: GameState, inStep: boolean): void {
  const players = occupiedSeatsReadonly(state);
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

  diffActiveSightsAndCollectLingering(state, cache, nonResRefs, rulesByOwner, players, inStep && allowSpies);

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
  const resNext = spatial.resNext;
  for (let t = 0; t < activeTeams.length; t++) {
    flushTeamVisibility(state, cache, activeTeams[t], tileHead, resNext, spatialChanged, inStep);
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
        sc.team.memBindGen++;
      }
    }
  }

  const tick = state.tick;
  const nextId = state.nextId;
  const resLingers = getResLingers(spatialEntry, gaiaRules);
  const dirtyVisList = state === lastDirtyVisState ? lastDirtyVisList : dirtyVisResourcesByState.get(state);
  beginAllSeatRefreshes(players);
  for (let t = 0; t < activeTeams.length; t++) {
    const team = activeTeams[t];
    const leadSc = seatCaches[team.seats[0]]!;
    const steadyClean = inStep || tick === leadSc.lastTick + 1;
    refreshTeamMemory(cache, team, spatialEntry, gaiaRules, resLingers, tick, steadyClean, inStep, dirtyVisList);
  }
  if (dirtyVisList !== undefined && dirtyVisList.length > 0) dirtyVisList.length = 0;
  for (let p = 0; p < players.length; p++) {
    const player = players[p];
    const sc = seatCaches[player]!;
    sc.lastTick = tick;
    sc.lastNextId = nextId;
    const team = sc.team;
    if (sc.refreshedVisMem + team.lastCleanVisMemCount === sc.visMemIdCount) continue;
    if (!team.lastCleanStamped) {
      const list = team.cleanGaiaList;
      for (let i = 0, len = team.cleanGaiaCount; i < len; i++) {
        markSeatRefreshed(player, list[i].id);
      }
    }
    forgetSeatMemory(state, sc, entities, spatialEntry, tick);
  }
}

export function isTileVisible(state: GameState, player: PlayerId, x: number, y: number): boolean {
  const vis = occupiedVisibility(state, player);
  if (vis === undefined || x < 0 || y < 0 || x >= state.width || y >= state.height) return false;
  return vis.visible[Math.floor(y) * state.width + Math.floor(x)] === 1;
}

export function isTileExplored(state: GameState, player: PlayerId, x: number, y: number): boolean {
  const vis = occupiedVisibility(state, player);
  if (vis === undefined || x < 0 || y < 0 || x >= state.width || y >= state.height) return false;
  return vis.explored[Math.floor(y) * state.width + Math.floor(x)] === 1;
}

export function isEntityVisible(state: GameState, player: PlayerId, entity: Entity): boolean {
  const vis = occupiedVisibility(state, player);
  if (vis === undefined) return false;
  // What an ally owns is always in this player's picture (#374): the ally
  // sees its own things, and allied vision is shared.
  if (entity.owner !== 0 && sameSide(state, player, entity.owner)) return true;
  const x = entity.position.x;
  const y = entity.position.y;
  if (x < 0 || y < 0 || x >= state.width || y >= state.height) return false;
  return vis.visible[Math.floor(y) * state.width + Math.floor(x)] === 1;
}
