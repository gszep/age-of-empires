/**
 * Presentation-only top-bar resource gatherer counters and multi-selection
 * portrait click/tooltip helpers. Zero simulation or replay impact.
 */
import { isAnimal } from '../sim/data';
import type { DeepReadonly, Entity, PlayerId, ReadonlyGameState, ResourceKind } from '../sim/types';
import { getSpatialEntities, type SpatialEntityIndex } from '../sim/visibility';

export interface EcoWorkerCounts {
  workers: Record<ResourceKind, number>;
  villagers: number;
  idle: number;
}

export interface SelectionMemberModifiers {
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
}

interface ResIdLookupCache {
  sorted: boolean;
  firstId: number;
  byId?: Map<number, DeepReadonly<Entity>>;
}

const spatialResIdCache = new WeakMap<SpatialEntityIndex, ResIdLookupCache>();

function findSpatialResourceById(
  spatial: SpatialEntityIndex,
  targetId: number,
  requireAlive: boolean,
): DeepReadonly<Entity> | undefined {
  const resCount = spatial.resCount;
  if (resCount === 0) return undefined;
  const resRefs = spatial.resRefs;
  let cache = spatialResIdCache.get(spatial);
  if (cache === undefined) {
    let sorted = true;
    let prevId = resRefs[0].id;
    for (let i = 1; i < resCount; i++) {
      const id = resRefs[i].id;
      if (id <= prevId) {
        sorted = false;
        break;
      }
      prevId = id;
    }
    if (sorted) {
      cache = { sorted: true, firstId: resRefs[0].id };
    } else {
      const byId = new Map<number, DeepReadonly<Entity>>();
      for (let i = 0; i < resCount; i++) {
        const e = resRefs[i];
        if (!byId.has(e.id)) byId.set(e.id, e);
      }
      cache = { sorted: false, firstId: resRefs[0].id, byId };
    }
    spatialResIdCache.set(spatial, cache);
  }

  if (cache.sorted) {
    // O(1) direct-offset probe when resource IDs are dense/contiguous.
    const guess = targetId - cache.firstId;
    if (guess >= 0 && guess < resCount) {
      const direct = resRefs[guess];
      if (direct.id === targetId) return requireAlive && direct.dead ? undefined : direct;
    }
    // O(log N) binary search across strictly ascending Gaia resource IDs.
    let lo = 0;
    let hi = resCount - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const cand = resRefs[mid];
      const id = cand.id;
      if (id === targetId) return requireAlive && cand.dead ? undefined : cand;
      if (id < targetId) lo = mid + 1;
      else hi = mid - 1;
    }
    return undefined;
  }

  const found = cache.byId!.get(targetId);
  if (!found) return undefined;
  if (!requireAlive || !found.dead) return found;
  for (let i = 0; i < resCount; i++) {
    const e = resRefs[i];
    if (e.id === targetId && !e.dead) return e;
  }
  return undefined;
}

function activeGatherResource(
  state: ReadonlyGameState,
  entity: DeepReadonly<Entity>,
  spatial: SpatialEntityIndex,
  nonResById: Map<number, DeepReadonly<Entity>> | undefined,
  nonResLiveById: Map<number, DeepReadonly<Entity>> | undefined,
): ResourceKind | undefined {
  const { order } = entity;
  if (order.kind === 'gather') {
    const targetId = order.targetId;
    const target = nonResById?.get(targetId) ?? findSpatialResourceById(spatial, targetId, false);
    if (target?.resourceKind) return target.resourceKind;
    if (target && isAnimal(target.kind, state.rules)) return 'food';
    return entity.carrying?.kind ?? entity.lastResource;
  }
  // Hunters shooting deer/boar/sheep use an attack order before harvesting the carcass.
  if (order.kind === 'attack' && order.targetId !== undefined) {
    const targetId = order.targetId;
    const target = nonResLiveById?.get(targetId) ?? findSpatialResourceById(spatial, targetId, true);
    if (target && (target.resourceKind === 'food' || isAnimal(target.kind, state.rules))) {
      return 'food';
    }
  }
  // Returning a partial load to a drop site after a node depletes.
  if (entity.activity === 'carrying' && entity.carrying?.kind) {
    return entity.carrying.kind;
  }
  return undefined;
}

/**
 * Count every living villager for `player`, classifying active gatherers
 * (including hunters, shepherds, farmers, fishers, lumberjacks, miners, and
 * returning carriers) into their current resource bucket without double-counting
 * or misclassifying idle/building villagers that happen to hold leftover cargo.
 * Actively trading owned Trade Carts and Trade Cogs also count toward the Gold
 * gatherer counter (matching AoE2:DE, #463) without inflating `villagers` or
 * `idle`. Garrisoned villagers are included in the total `villagers` count.
 */
export function countResourceWorkers(state: ReadonlyGameState, player: PlayerId): EcoWorkerCounts {
  const workers: Record<ResourceKind, number> = { wood: 0, food: 0, gold: 0, stone: 0 };
  let villagers = 0;
  let idle = 0;

  const spatial = getSpatialEntities(state);
  const nonRes = spatial.nonResRefs;

  const countGarrisoned = (entities: readonly DeepReadonly<Entity>[]) => {
    for (let i = 0, len = entities.length; i < len; i++) {
      const host = entities[i];
      if (host.dead || !host.garrison?.length) continue;
      const garrison = host.garrison;
      for (let j = 0, gLen = garrison.length; j < gLen; j++) {
        const member = garrison[j];
        if (!member.dead && member.owner === player && member.kind === 'villager') {
          villagers += 1;
        }
      }
      countGarrisoned(garrison);
    }
  };

  let pendingLookup: DeepReadonly<Entity>[] | undefined;

  for (let i = 0, len = nonRes.length; i < len; i++) {
    const entity = nonRes[i];
    if (entity.dead) continue;
    if (entity.garrison?.length) {
      const garrison = entity.garrison;
      for (let j = 0, gLen = garrison.length; j < gLen; j++) {
        const member = garrison[j];
        if (!member.dead && member.owner === player && member.kind === 'villager') {
          villagers += 1;
        }
      }
      countGarrisoned(garrison);
    }
    if (entity.owner !== player) continue;
    if (entity.kind === 'trade-cart' || entity.kind === 'trade-cog') {
      if (entity.order.kind === 'trade'
        || (entity.activity === 'carrying' && entity.carrying?.kind === 'gold')) {
        workers.gold += 1;
      }
      continue;
    }
    if (entity.kind !== 'villager') continue;
    villagers += 1;
    const order = entity.order;
    if (order.kind === 'gather' || (order.kind === 'attack' && order.targetId !== undefined)) {
      (pendingLookup ??= []).push(entity);
    } else if (entity.activity === 'carrying' && entity.carrying?.kind) {
      workers[entity.carrying.kind] += 1;
    } else if (order.kind === 'idle') {
      idle += 1;
    }
  }

  if (pendingLookup !== undefined) {
    let nonResById: Map<number, DeepReadonly<Entity>> | undefined;
    let nonResLiveById: Map<number, DeepReadonly<Entity>> | undefined;
    const rules = state.rules;
    for (let i = 0, len = nonRes.length; i < len; i++) {
      const e = nonRes[i];
      if (e.resourceKind === undefined && !isAnimal(e.kind, rules)) continue;
      if (nonResById === undefined) nonResById = new Map();
      if (!nonResById.has(e.id)) nonResById.set(e.id, e);
      if (!e.dead) {
        if (nonResLiveById === undefined) nonResLiveById = new Map();
        if (!nonResLiveById.has(e.id)) nonResLiveById.set(e.id, e);
      }
    }
    for (let i = 0, len = pendingLookup.length; i < len; i++) {
      const entity = pendingLookup[i];
      const resource = activeGatherResource(state, entity, spatial, nonResById, nonResLiveById);
      if (resource) {
        workers[resource] += 1;
      } else if (entity.order.kind === 'idle') {
        idle += 1;
      }
    }
  }

  return { workers, villagers, idle };
}

/** Authentic AoE2:DE multi-selection portrait hover tooltip. */
export function selectionMemberTooltip(name: string): string {
  return `Click to select this ${name}. Hold down CTRL and click to unselect. Hold SHIFT and click to select all of this type.`;
}

/**
 * Resolve the next selection when clicking a portrait in a multi-unit selection:
 * - Click: select only the clicked unit.
 * - Ctrl/Meta + Click: remove the clicked unit from the selection.
 * - Shift + Click: keep only units of the clicked unit's kind in the selection.
 * - Ctrl/Meta + Shift + Click: remove all units of the clicked unit's kind.
 */
export function applySelectionMemberClick(
  selectedIds: readonly number[],
  entities: readonly DeepReadonly<Entity>[],
  clickedId: number,
  modifiers: SelectionMemberModifiers = {},
): number[] {
  const byId = new Map<number, DeepReadonly<Entity>>();
  for (const e of entities) {
    if (!e.dead) byId.set(e.id, e);
  }
  const clicked = byId.get(clickedId);
  if (!clicked) return selectedIds.filter(id => byId.has(id));

  const ctrl = Boolean(modifiers.ctrlKey || modifiers.metaKey);
  const shift = Boolean(modifiers.shiftKey);

  if (ctrl && shift) {
    return selectedIds.filter(id => {
      const entity = byId.get(id);
      return entity !== undefined && entity.kind !== clicked.kind;
    });
  }
  if (ctrl) {
    return selectedIds.filter(id => id !== clickedId && byId.has(id));
  }
  if (shift) {
    return selectedIds.filter(id => {
      const entity = byId.get(id);
      return entity !== undefined && entity.kind === clicked.kind;
    });
  }
  return [clickedId];
}
