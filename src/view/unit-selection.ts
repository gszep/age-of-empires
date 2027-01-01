/**
 * AoE2:DE double-click & Shift-click viewport unit selection helpers.
 *
 * Unifies male, female, and task-variant villagers into one `'villager'`
 * selection class, unifies packed and unpacked siege counterparts (Trebuchets),
 * supports `Shift + double-click` additive selection without mixing buildings
 * and units, excludes dead/garrisoned/enemy entities, and enforces AoE2:DE's
 * 60-unit selection cap sorted deterministically closest-to-clicked-unit first.
 */
import { isBuilding, isUnit, type GameRules, type UnitRules } from '../sim/data';
import { isCarcass } from '../sim/game';
import type { DeepReadonly, Entity, PlayerId, Point, UnitKind } from '../sim/types';

export const MAX_UNIT_SELECTION = 60;
export const DOUBLE_CLICK_MS = 350;
export const DOUBLE_CLICK_SLOP_PX = 24;

export interface ClickMemory {
  id: number;
  at: number;
  x: number;
  y: number;
  owner: PlayerId | 0;
  selectionClass?: string;
}

export type OwnerUnitRulesLookup = (
  owner: PlayerId | 0,
) => DeepReadonly<Pick<GameRules, 'units'>> | undefined;

function unitRulesOf(
  entity: DeepReadonly<Pick<Entity, 'kind' | 'owner' | 'convertedRules'>>,
  rulesForOwner?: OwnerUnitRulesLookup,
): DeepReadonly<UnitRules> | undefined {
  if (entity.convertedRules) return entity.convertedRules;
  const rules = rulesForOwner?.(entity.owner);
  return rules?.units[entity.kind as UnitKind];
}

export function isVillagerVariantKind(
  kind: string,
  unitRules?: DeepReadonly<Pick<UnitRules, 'datClass'>>,
): boolean {
  return (
    kind === 'villager'
    || kind.startsWith('villager-')
    || kind === 'dat-unit-83'
    || kind === 'dat-unit-293'
    || unitRules?.datClass === 4
  );
}

export function isTrebuchetVariantKind(
  kind: string,
  unitRules?: DeepReadonly<Pick<UnitRules, 'unpacked'>>,
): boolean {
  return (
    kind === 'trebuchet'
    || kind === 'dat-unit-42'
    || kind === 'dat-unit-331'
    || Boolean(unitRules?.unpacked && kind === 'trebuchet')
  );
}

export function isSelectableMobileUnit(
  entity: DeepReadonly<Pick<Entity, 'kind' | 'owner' | 'dead' | 'convertedRules'>>,
  rulesForOwner?: OwnerUnitRulesLookup,
): boolean {
  if (entity.dead) return false;
  const kind: string = entity.kind;
  if (kind === 'resource' || kind === 'relic' || isBuilding(entity.kind)) {
    return false;
  }
  if (isUnit(entity.kind) || kind.startsWith('villager-')) {
    return true;
  }
  const unitRules = unitRulesOf(entity, rulesForOwner);
  return unitRules !== undefined;
}

/**
 * Resolve the logical AoE2:DE double-click selection class for a living mobile
 * unit, or `undefined` for buildings, resources, relics, and dead entities.
 *
 * - Male villagers, female villagers, all villager task variants
 *   (`villager-builder`, `villager-female-lumberjack`, etc.), DAT villager IDs
 *   (`83`, `293`), and DAT class-4 workers all unify to `'villager'`.
 * - Packed, unpacking/packing, and unpacked Trebuchets (`trebuchet`,
 *   `dat-unit-42`, `dat-unit-331`) all unify to `'trebuchet'`.
 */
export function unitSelectionClass(
  entity: DeepReadonly<Pick<Entity, 'kind' | 'owner' | 'dead' | 'unpacked' | 'packingTicks' | 'convertedRules'>>,
  rulesForOwner?: OwnerUnitRulesLookup,
): string | undefined {
  if (!isSelectableMobileUnit(entity, rulesForOwner)) return undefined;
  const unitRules = unitRulesOf(entity, rulesForOwner);
  if (isVillagerVariantKind(entity.kind, unitRules)) return 'villager';
  if (isTrebuchetVariantKind(entity.kind, unitRules)) return 'trebuchet';
  return entity.kind;
}

export function collectGarrisonedEntityIds(
  entities: readonly DeepReadonly<Pick<Entity, 'garrison'>>[],
): Set<number> {
  const ids = new Set<number>();
  for (const entity of entities) {
    if (!entity.garrison) continue;
    for (const passenger of entity.garrison) {
      ids.add(passenger.id);
    }
  }
  return ids;
}

function filterOwnedLivingUnitIds(
  entitiesById: ReadonlyMap<number, DeepReadonly<Entity>>,
  candidateIds: readonly number[],
  player: PlayerId,
  garrisonedIds: ReadonlySet<number>,
  rulesForOwner?: OwnerUnitRulesLookup,
  maxSelection = MAX_UNIT_SELECTION,
): number[] {
  const kept: number[] = [];
  const seen = new Set<number>();
  for (const id of candidateIds) {
    if (seen.has(id) || garrisonedIds.has(id)) continue;
    const entity = entitiesById.get(id);
    if (!entity || entity.dead || entity.owner !== player) continue;
    if (!isSelectableMobileUnit(entity, rulesForOwner)) continue;
    seen.add(id);
    kept.push(id);
    if (kept.length >= maxSelection) break;
  }
  return kept;
}

function filterOwnedLivingBuildingIds(
  entitiesById: ReadonlyMap<number, DeepReadonly<Entity>>,
  candidateIds: readonly number[],
  player: PlayerId,
): number[] {
  const kept: number[] = [];
  const seen = new Set<number>();
  for (const id of candidateIds) {
    if (seen.has(id)) continue;
    const entity = entitiesById.get(id);
    if (!entity || entity.dead || entity.owner !== player || !isBuilding(entity.kind)) continue;
    seen.add(id);
    kept.push(id);
  }
  return kept;
}

export interface DoubleClickSelectOptions {
  entities: readonly DeepReadonly<Entity>[];
  target: DeepReadonly<Entity>;
  player: PlayerId;
  onScreen: (point: Point, entity: DeepReadonly<Entity>) => boolean;
  positionOf?: (entity: DeepReadonly<Entity>) => Point;
  rulesForOwner?: OwnerUnitRulesLookup;
  shiftKey?: boolean;
  currentSelectedIds?: readonly number[];
  maxSelection?: number;
}

/**
 * Compute the selected entity IDs for an AoE2:DE double-click on `target`:
 * - Owned living mobile units select all on-screen living, non-garrisoned owned
 *   units sharing `unitSelectionClass(target)`, sorted deterministically
 *   closest-to-`target` first (`target.id` guaranteed first, tie-broken by
 *   ascending `id`) and capped at `maxSelection` (default `60`).
 * - With `shiftKey: true`, appends those matched units onto existing selected
 *   owned living mobile units (dropping any selected buildings, enemy units,
 *   dead units, or garrisoned units so buildings and units never mix), capped
 *   at `maxSelection`.
 * - Enemy units, Gaia entities/carcasses, and buildings do not multi-select
 *   across the screen.
 */
export function doubleClickSelectIds(options: DoubleClickSelectOptions): number[] {
  const max = Math.max(1, Math.floor(options.maxSelection ?? MAX_UNIT_SELECTION));
  const posOf = options.positionOf ?? (entity => entity.position);
  const garrisoned = collectGarrisonedEntityIds(options.entities);
  const byId = new Map<number, DeepReadonly<Entity>>();
  for (const entity of options.entities) byId.set(entity.id, entity);

  const target = options.target;
  if (garrisoned.has(target.id) || (target.dead && !isCarcass(target as Entity))) {
    return options.shiftKey
      ? filterOwnedLivingUnitIds(byId, options.currentSelectedIds ?? [], options.player, garrisoned, options.rulesForOwner, max)
      : [];
  }

  const targetClass = target.owner === options.player
    ? unitSelectionClass(target, options.rulesForOwner)
    : undefined;

  if (targetClass === undefined) {
    if (options.shiftKey && target.owner === options.player && !target.dead && isBuilding(target.kind)) {
      const existingUnits = filterOwnedLivingUnitIds(
        byId,
        options.currentSelectedIds ?? [],
        options.player,
        garrisoned,
        options.rulesForOwner,
        max,
      );
      if (existingUnits.length > 0) return existingUnits;
      const existingBuildings = filterOwnedLivingBuildingIds(byId, options.currentSelectedIds ?? [], options.player);
      return existingBuildings.includes(target.id) ? existingBuildings : [...existingBuildings, target.id];
    }
    return [target.id];
  }

  const origin = posOf(target);
  const matches: { entity: DeepReadonly<Entity>; distSq: number }[] = [];
  for (const entity of options.entities) {
    if (entity.dead || entity.owner !== options.player || garrisoned.has(entity.id)) continue;
    if (unitSelectionClass(entity, options.rulesForOwner) !== targetClass) continue;
    const pos = posOf(entity);
    if (entity.id !== target.id && !options.onScreen(pos, entity)) continue;
    const dx = pos.x - origin.x;
    const dy = pos.y - origin.y;
    matches.push({ entity, distSq: dx * dx + dy * dy });
  }

  if (!matches.some(entry => entry.entity.id === target.id)) {
    matches.push({ entity: target, distSq: 0 });
  }

  matches.sort((a, b) => {
    if (a.entity.id === target.id) return -1;
    if (b.entity.id === target.id) return 1;
    if (a.distSq !== b.distSq) return a.distSq - b.distSq;
    return a.entity.id - b.entity.id;
  });

  if (!options.shiftKey) {
    return matches.slice(0, max).map(entry => entry.entity.id);
  }

  const combined = filterOwnedLivingUnitIds(
    byId,
    options.currentSelectedIds ?? [],
    options.player,
    garrisoned,
    options.rulesForOwner,
    max,
  );
  const seen = new Set<number>(combined);
  for (const entry of matches) {
    if (combined.length >= max) break;
    if (seen.has(entry.entity.id)) continue;
    seen.add(entry.entity.id);
    combined.push(entry.entity.id);
  }
  return combined;
}

export interface SingleClickSelectOptions {
  entities: readonly DeepReadonly<Entity>[];
  target: DeepReadonly<Entity> | undefined;
  player: PlayerId;
  rulesForOwner?: OwnerUnitRulesLookup;
  shiftKey?: boolean;
  currentSelectedIds?: readonly number[];
  maxSelection?: number;
}

/**
 * Compute the selected entity IDs for a single left-click on `target`,
 * keeping unit selections and building selections cleanly separated under
 * `Shift+click` and respecting `MAX_UNIT_SELECTION`.
 */
export function singleClickSelectIds(options: SingleClickSelectOptions): number[] | undefined {
  const max = Math.max(1, Math.floor(options.maxSelection ?? MAX_UNIT_SELECTION));
  const target = options.target;
  if (!target) {
    return options.shiftKey ? undefined : [];
  }
  const garrisoned = collectGarrisonedEntityIds(options.entities);
  if (garrisoned.has(target.id) || (target.dead && !isCarcass(target as Entity))) {
    return options.shiftKey ? undefined : [];
  }
  if (!options.shiftKey || target.owner !== options.player || target.dead) {
    return [target.id];
  }

  const byId = new Map<number, DeepReadonly<Entity>>();
  for (const entity of options.entities) byId.set(entity.id, entity);

  if (isSelectableMobileUnit(target, options.rulesForOwner)) {
    const existingUnits = filterOwnedLivingUnitIds(
      byId,
      options.currentSelectedIds ?? [],
      options.player,
      garrisoned,
      options.rulesForOwner,
      max,
    );
    if (existingUnits.includes(target.id)) return existingUnits;
    return existingUnits.length < max ? [...existingUnits, target.id] : existingUnits;
  }

  if (isBuilding(target.kind)) {
    const existingBuildings = filterOwnedLivingBuildingIds(byId, options.currentSelectedIds ?? [], options.player);
    if (existingBuildings.length > 0) {
      return existingBuildings.includes(target.id) ? existingBuildings : [...existingBuildings, target.id];
    }
    const existingUnits = filterOwnedLivingUnitIds(
      byId,
      options.currentSelectedIds ?? [],
      options.player,
      garrisoned,
      options.rulesForOwner,
      max,
    );
    if (existingUnits.length > 0) return existingUnits;
    return [target.id];
  }

  return [target.id];
}

/**
 * Decide whether a click on `target` at `(clientX, clientY)` at `now` forms a
 * double-click with `lastClick`, and return `{ isDoubleClick, nextLastClick }`.
 */
export function evaluateDoubleClick(
  lastClick: ClickMemory | undefined,
  target: DeepReadonly<Entity> | undefined,
  player: PlayerId,
  now: number,
  clientX: number,
  clientY: number,
  rulesForOwner?: OwnerUnitRulesLookup,
): { isDoubleClick: boolean; nextLastClick: ClickMemory | undefined } {
  if (!target) {
    return { isDoubleClick: false, nextLastClick: undefined };
  }
  const selectionClass = target.owner === player
    ? unitSelectionClass(target, rulesForOwner)
    : undefined;

  const withinWindow = lastClick !== undefined && now - lastClick.at >= 0 && now - lastClick.at <= DOUBLE_CLICK_MS;
  const sameEntity = withinWindow && lastClick!.id === target.id;
  const sameMovingSquadClass = withinWindow
    && selectionClass !== undefined
    && lastClick!.owner === player
    && lastClick!.selectionClass === selectionClass
    && Math.hypot(clientX - lastClick!.x, clientY - lastClick!.y) <= DOUBLE_CLICK_SLOP_PX;

  if (sameEntity || sameMovingSquadClass) {
    return { isDoubleClick: true, nextLastClick: undefined };
  }

  return {
    isDoubleClick: false,
    nextLastClick: {
      id: target.id,
      at: now,
      x: clientX,
      y: clientY,
      owner: target.owner,
      selectionClass,
    },
  };
}
