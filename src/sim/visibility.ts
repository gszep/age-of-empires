/**
 * Authoritative per-player visibility: explored tiles, currently-visible
 * tiles recomputed from line of sight, and last-seen memory of non-owned
 * entities. Observations and the viewer read only this state.
 */
import { isBuilding, isUnit, lingersInFog } from './data';
import { buildingRulesForEntity, playerAttributeFor, unitRulesForEntity, withRulesCache } from './rules';
import { rulesForPlayer } from './civilizations';
import { hasGarrisonFlag } from './garrison';
import { armySeat, isOccupied, occupiedSeats, sameSide, seatRecords, seatValue, visibilityFor } from './army-teams';
import type { BuildingKind, Entity, GameState, PlayerId, SeatMap } from './types';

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

function remember(state: GameState, player: PlayerId, entity: Entity): void {
  const snapshot: RememberedEntity = {
    id: entity.id,
    kind: entity.kind,
    owner: entity.owner,
    x: Math.round(entity.position.x * 100) / 100,
    y: Math.round(entity.position.y * 100) / 100,
    hp: Math.max(0, Math.ceil(entity.hp)),
    maxHp: entity.maxHp,
    lastSeenAt: state.tick,
  };
  if (entity.resourceKind) snapshot.resource = entity.resourceKind;
  if (entity.node) snapshot.node = entity.node;
  if (entity.amount !== undefined) snapshot.amount = Math.floor(entity.amount);
  if (entity.buildProgress !== undefined) snapshot.buildProgress = Math.round(entity.buildProgress * 1000) / 1000;
  if (hasGarrisonFlag(entity)) snapshot.hasGarrison = true;
  visibilityFor(state, player).memory[entity.id] = snapshot;
}

/** Tile-bucketed spatial index of in-bounds Gaia `kind === 'resource'` entities
 * (`owner === 0`) alongside all remaining entities in ascending `state.entities`
 * order. Validated on every `updateVisibility` and `observe` call so mid-tick
 * position/owner/kind/array mutations immediately rebuild. */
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

const spatialIndexCache = new WeakMap< readonly Entity[], SpatialEntityIndex>();

function validSpatialEntityIndex(
  cached: SpatialEntityIndex, entities: readonly Entity[], width: number, height: number,
): boolean {
  if (cached.width !== width || cached.height !== height || entities.length < cached.entitiesLen) {
    return false;
  }
  const { resCount, resIndices, resRefs, resX, resY, nonResIndices, nonResRefs } = cached;
  for (let k = 0; k < resCount; k++) {
    const e = entities[resIndices[k]];
    if (e !== resRefs[k] || e.kind !== 'resource' || e.owner !== 0) return false;
    const pos = e.position;
    if (pos.x !== resX[k] || pos.y !== resY[k]) return false;
  }
  for (let m = 0, mLen = nonResIndices.length; m < mLen; m++) {
    if (entities[nonResIndices[m]] !== nonResRefs[m]) return false;
  }
  if (entities.length > cached.entitiesLen) {
    for (let i = cached.entitiesLen, len = entities.length; i < len; i++) {
      const e = entities[i];
      if (e.kind === 'resource' && e.owner === 0) return false;
    }
    for (let i = cached.entitiesLen, len = entities.length; i < len; i++) {
      nonResIndices.push(i);
      nonResRefs.push(entities[i]);
    }
    cached.entitiesLen = entities.length;
  }
  return true;
}

function buildSpatialEntityIndex(
  entities: readonly Entity[], width: number, height: number,
): SpatialEntityIndex {
  const len = entities.length;
  const size = Math.max(0, width * height);
  let resCount = 0;
  for (let i = 0; i < len; i++) {
    const e = entities[i];
    if (e.kind !== 'resource' || e.owner !== 0) continue;
    const tx = Math.floor(e.position.x), ty = Math.floor(e.position.y);
    if (tx >= 0 && ty >= 0 && tx < width && ty < height) resCount++;
  }
  const resIndices = new Int32Array(resCount);
  const resRefs = new Array<Entity>(resCount);
  const resX = new Float64Array(resCount);
  const resY = new Float64Array(resCount);
  const tileHead = new Int32Array(size).fill(-1);
  const resNext = new Int32Array(resCount);
  const nonResIndices: number[] = [];
  const nonResRefs: Entity[] = [];

  let k = 0;
  for (let i = 0; i < len; i++) {
    const e = entities[i];
    if (e.kind === 'resource' && e.owner === 0) {
      const px = e.position.x, py = e.position.y;
      const tx = Math.floor(px), ty = Math.floor(py);
      if (tx >= 0 && ty >= 0 && tx < width && ty < height) {
        const tile = ty * width + tx;
        resIndices[k] = i;
        resRefs[k] = e;
        resX[k] = px;
        resY[k] = py;
        resNext[k] = tileHead[tile];
        tileHead[tile] = k;
        k++;
        continue;
      }
    }
    nonResIndices.push(i);
    nonResRefs.push(e);
  }
  return {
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
}

export function getSpatialEntities(
  state: { width: number; height: number; entities: readonly unknown[] },
): SpatialEntityIndex {
  const entities = state.entities as readonly Entity[];
  const width = state.width;
  const height = state.height;
  let cached = spatialIndexCache.get(entities);
  if (!cached || !validSpatialEntityIndex(cached, entities, width, height)) {
    cached = buildSpatialEntityIndex(entities, width, height);
    spatialIndexCache.set(entities, cached);
  }
  return cached;
}

let stampedVisTiles = new Int32Array(4096);

export function updateVisibility(state: GameState): void {
  withRulesCache(() => updateVisibilityBody(state));
}

function updateVisibilityBody(state: GameState): void {
  // Only stale memories need a living-entity lookup. Most updates merely
  // refresh visible objects, so defer indexing the whole map until needed.
  // Keep both the index and refresh marks local to this invocation: commands
  // can remove/claim entities between updates in the same tick (#165).
  let livingById: Map<number, Entity> | undefined;
  const players = occupiedSeats(state);
  const entities = state.entities;
  const width = state.width;
  const height = state.height;
  const area = width * height;
  if (stampedVisTiles.length < area) stampedVisTiles = new Int32Array(area);
  const spatial = getSpatialEntities(state);
  const nonResRefs = spatial.nonResRefs;
  const tileHead = spatial.tileHead;
  const resNext = spatial.resNext;
  const resRefs = spatial.resRefs;
  // Collect living non-Gaia sight sources from the ~80 non-resources instead
  // of scanning tens of thousands of Gaia trees, and compute each entity's
  // line of sight once instead of per seat (#423).
  const sightSources: Entity[] = [];
  const sightLos: number[] = [];
  for (let i = 0, len = nonResRefs.length; i < len; i++) {
    const entity = nonResRefs[i];
    if (!entity.dead && entity.owner !== 0) {
      sightSources.push(entity);
      sightLos.push(lineOfSightOf(state, entity));
    }
  }
  // Share the sight granted by Spies too, not the research journal. Team
  // numbers are bounded 1..5, so no per-player sets or nested research scans.
  // Every sameSide/armySeat answer below is the cached roster index of
  // army-teams.ts (#374 review): O(1) per seat and entity, built once per
  // roster object, never re-allocated per tick and never serialized.
  let spyingTeams = 0;
  if (state.mode !== 'regicide') for (const player of players) {
    if ((playerAttributeFor(state, player, 'spies') ?? 0) > 0) {
      spyingTeams |= 1 << (armySeat(state, player)?.team ?? player);
    }
  }
  // Allied seats share identical visible tiles, so rasterize LOS discs once
  // per team group and replay the stamped tile list onto teammates (#423).
  const teamStamped = new Map<number, Int32Array>();
  for (const player of players) {
    const visibility = seatValue(state.visibility, player);
    const vis = visibility.visible;
    const exp = visibility.explored;
    const memory = visibility.memory;
    const refreshed = new Set<number>();
    vis.fill(0);
    let stampedCount = 0;
    const teamKey = armySeat(state, player)?.team ?? player;
    const spies = spyingTeams & (1 << teamKey);
    const cachedGroup = state.armies ? teamStamped.get(teamKey) : undefined;
    if (cachedGroup) {
      stampedCount = cachedGroup.length;
      for (let t = 0; t < stampedCount; t++) {
        const idx = cachedGroup[t];
        vis[idx] = 1;
        exp[idx] = 1;
        stampedVisTiles[t] = idx;
      }
    } else {
      for (let i = 0, n = sightSources.length; i < n; i++) {
        const entity = sightSources[i];
        const friendly = sameSide(state, player, entity.owner);
        const spying = spies && !friendly;
        // Allies share vision in an army match (#374): an ally's line of
        // sight reveals and explores tiles for this player exactly as an
        // owned unit's does.
        if (!friendly && !spying) continue;
        const cx = entity.position.x;
        const cy = entity.position.y;
        if (spying) {
          const sx = Math.floor(cx), sy = Math.floor(cy);
          const at = sy * width + sx;
          if (vis[at] !== 1) {
            vis[at] = 1;
            if (sx >= 0 && sx < width && sy >= 0 && sy < height) {
              stampedVisTiles[stampedCount++] = at;
            }
          }
          exp[at] = 1;
        }
        const los = sightLos[i];
        if (los <= 0) continue;
        const losSquared = los * los;
        const minX = Math.max(0, Math.floor(cx - los));
        const maxX = Math.min(width - 1, Math.ceil(cx + los));
        const minY = Math.max(0, Math.floor(cy - los));
        const maxY = Math.min(height - 1, Math.ceil(cy + los));
        for (let y = minY; y <= maxY; y++) {
          const dy = y + 0.5 - cy;
          const dy2 = dy * dy;
          if (dy2 > losSquared) continue;
          const row = y * width;
          for (let x = minX; x <= maxX; x++) {
            const dx = x + 0.5 - cx;
            if (dx * dx + dy2 > losSquared) continue;
            const idx = row + x;
            if (vis[idx] !== 1) {
              vis[idx] = 1;
              stampedVisTiles[stampedCount++] = idx;
            }
            exp[idx] = 1;
          }
        }
      }
      if (state.armies) {
        teamStamped.set(teamKey, stampedVisTiles.slice(0, stampedCount));
      }
    }

    // Refresh or create memory for visible non-owned entities that the fog
    // keeps. Non-resources (~80 items) are checked directly; in-bounds Gaia
    // resources are queried only on the `stampedCount` visible tiles.
    const gaiaRules = rulesForPlayer(state, 0);
    for (let i = 0, len = nonResRefs.length; i < len; i++) {
      const entity = nonResRefs[i];
      if (entity.owner === player) {
        if (memory[entity.id] !== undefined) delete memory[entity.id];
        continue;
      }
      if (entity.dead) continue;
      const px = entity.position.x, py = entity.position.y;
      const tx = Math.floor(px), ty = Math.floor(py);
      if (!sameSide(state, player, entity.owner)) {
        if (tx < 0 || ty < 0 || tx >= width || ty >= height || vis[ty * width + tx] !== 1) continue;
      }
      const ownerRules = entity.owner === 0 ? gaiaRules : rulesForPlayer(state, entity.owner);
      if (!lingersInFog(ownerRules, entity)) continue;
      remember(state, player, entity);
      refreshed.add(entity.id);
    }
    for (let t = 0; t < stampedCount; t++) {
      for (let k = tileHead[stampedVisTiles[t]]; k !== -1; k = resNext[k]) {
        const entity = resRefs[k];
        if (entity.dead) continue;
        const existing = memory[entity.id];
        if (existing && existing.owner === 0 && existing.kind === 'resource'
          && existing.buildProgress === undefined && existing.hasGarrison === undefined) {
          const amt = entity.amount !== undefined ? Math.floor(entity.amount) : undefined;
          const hp = Math.max(0, Math.ceil(entity.hp));
          const px = entity.position.x, py = entity.position.y;
          if (existing.amount === amt && existing.hp === hp && existing.maxHp === entity.maxHp
            && existing.x === Math.round(px * 100) / 100 && existing.y === Math.round(py * 100) / 100
            && existing.resource === entity.resourceKind && existing.node === entity.node
            && lingersInFog(gaiaRules, entity)) {
            existing.lastSeenAt = state.tick;
            refreshed.add(entity.id);
            continue;
          }
        }
        if (!lingersInFog(gaiaRules, entity)) continue;
        remember(state, player, entity);
        refreshed.add(entity.id);
      }
    }
    // Forget remembered entities whose last position is seen empty.
    for (const key in memory) {
      const remembered = memory[Number(key)];
      if (refreshed.has(remembered.id)) continue;
      const index = Math.floor(remembered.y) * width + Math.floor(remembered.x);
      if (!vis[index]) continue;
      if (!livingById) {
        livingById = new Map();
        for (let i = 0, len = entities.length; i < len; i++) {
          const entity = entities[i];
          if (!entity.dead) livingById.set(entity.id, entity);
        }
      }
      const entity = livingById.get(remembered.id);
      if (!entity) delete memory[Number(key)];
      else if (remembered.lastSeenAt !== state.tick) {
        // Seen tile but entity moved elsewhere invisible: drop the stale spot.
        if (!isEntityVisible(state, player, entity)) delete memory[Number(key)];
      }
    }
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
