/**
 * AoE2:DE Idle-Villager & Idle-Military banner attention states and
 * accessibility tooltips.
 *
 * Pure presentation helpers with zero simulation/replay impact and zero
 * changes to owned `resourcepanel.json` `#resource-panel` geometry.
 */
import { rulesForPlayer } from '../sim/civilizations';
import { isAnimal, isBuilding, isUnit, type UnitRules } from '../sim/data';
import type { DeepReadonly, Entity, PlayerId, ReadonlyGameState, UnitKind } from '../sim/types';

export interface IdleBannerDescriptor {
  count: number;
  alert: boolean;
  dimmed: boolean;
  badgeText: string;
  tooltip: string;
}

export interface IdleHudBanners {
  villagers: IdleBannerDescriptor;
  military: IdleBannerDescriptor;
  combinedTooltip: string;
}

function sanitizeCount(count: number): number {
  return typeof count === 'number' && Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
}

/**
 * Compute visual attention state and accessible tooltip for the Idle Villager
 * indicator (`count > 0` -> `.idle-alert`; `count === 0` -> calm dimmed state).
 */
export function describeIdleVillagerBanner(count: number): IdleBannerDescriptor {
  const safe = sanitizeCount(count);
  if (safe === 0) {
    return {
      count: 0,
      alert: false,
      dimmed: true,
      badgeText: '',
      tooltip: 'No idle villagers',
    };
  }
  const noun = safe === 1 ? 'villager' : 'villagers';
  return {
    count: safe,
    alert: true,
    dimmed: false,
    badgeText: String(safe),
    tooltip: `${safe} idle ${noun} — click or press . to jump, Shift+. to select all`,
  };
}

/**
 * Compute matching attention state and accessible tooltip for Idle Military
 * units (`,` to jump, `Shift+,` to select all).
 */
export function describeIdleMilitaryBanner(count: number): IdleBannerDescriptor {
  const safe = sanitizeCount(count);
  if (safe === 0) {
    return {
      count: 0,
      alert: false,
      dimmed: true,
      badgeText: '',
      tooltip: 'No idle military units',
    };
  }
  const noun = safe === 1 ? 'unit' : 'units';
  return {
    count: safe,
    alert: true,
    dimmed: false,
    badgeText: String(safe),
    tooltip: `${safe} idle military ${noun} — press , to jump, Shift+, to select all`,
  };
}

const NON_MILITARY_KINDS = new Set<string>([
  'villager',
  'trade-cart',
  'trade-cog',
  'fishing-ship',
  'transport-ship',
  'king',
  'dat-unit-83',
  'dat-unit-293',
]);

function hasCombatCapability(unitRules: DeepReadonly<UnitRules> | undefined): boolean {
  if (!unitRules) return false;
  if (unitRules.attacks.some(a => a.amount > 0)) return true;
  if (unitRules.unpacked?.attacks.some(a => a.amount > 0)) return true;
  return Boolean(unitRules.convert || unitRules.heal);
}

/**
 * Count living, non-garrisoned idle villagers owned by `owner` (strictly own
 * seat only — zero enemy fog leakage).
 */
export function countIdleVillagers(
  state: Pick<ReadonlyGameState, 'entities'>,
  owner: PlayerId,
): number {
  const garrisoned = new Set<number>();
  for (const entity of state.entities) {
    if (!entity.garrison) continue;
    for (const passenger of entity.garrison) garrisoned.add(passenger.id);
  }
  let total = 0;
  for (const entity of state.entities) {
    if (entity.dead || entity.owner !== owner || garrisoned.has(entity.id)) continue;
    const kind: string = entity.kind;
    if ((kind === 'villager' || kind.startsWith('villager-')) && entity.order.kind === 'idle') {
      total++;
    }
  }
  return total;
}

/**
 * Count living, non-garrisoned idle military units owned by `owner` (strictly
 * own seat only — zero enemy fog leakage), excluding villagers, trade, fishing,
 * transports, kings, animals, mid-pack engines, buildings, and relic-carrying monks.
 */
export function countIdleMilitaryUnits(
  state: Pick<ReadonlyGameState, 'entities' | 'rules' | 'players'>,
  owner: PlayerId,
): number {
  const garrisoned = new Set<number>();
  for (const entity of state.entities) {
    if (!entity.garrison) continue;
    for (const passenger of entity.garrison) garrisoned.add(passenger.id);
  }

  const ownerRules = rulesForPlayer(state as ReadonlyGameState, owner);
  let total = 0;
  for (const entity of state.entities) {
    if (entity.dead || entity.owner !== owner || garrisoned.has(entity.id)) continue;
    if (entity.order.kind !== 'idle' || (entity.packingTicks ?? 0) > 0) continue;
    const kind: string = entity.kind;
    if (kind === 'resource' || kind === 'relic' || isBuilding(entity.kind)) continue;
    if (!isUnit(entity.kind) || NON_MILITARY_KINDS.has(kind) || kind.startsWith('villager-')) continue;
    if ((entity.relics?.length ?? 0) > 0) continue;
    if (isAnimal(entity.kind, ownerRules)) continue;

    const unitRules = entity.convertedRules ?? ownerRules.units[entity.kind as UnitKind];
    if (!unitRules) continue;
    if (
      unitRules.datClass === 4
      || Boolean(unitRules.gather)
      || (unitRules.foodAmount ?? 0) > 0
      || (unitRules.tradeRatePerSecond ?? 0) > 0
    ) {
      continue;
    }
    if ((unitRules.transportCapacity ?? 0) > 0 && !unitRules.attacks.some(a => a.amount > 0)) {
      continue;
    }
    if (hasCombatCapability(unitRules)) {
      total++;
    }
  }
  return total;
}

/**
 * Compute both Idle Villager and Idle Military banner descriptors for `owner`,
 * plus a combined accessible tooltip for the HUD idle control.
 */
export function describeIdleHudBanners(
  state: Pick<ReadonlyGameState, 'entities' | 'rules' | 'players'>,
  owner: PlayerId,
  idleVillagerCount?: number,
): IdleHudBanners {
  const villagers = describeIdleVillagerBanner(
    idleVillagerCount ?? countIdleVillagers(state, owner),
  );
  const military = describeIdleMilitaryBanner(countIdleMilitaryUnits(state, owner));
  const combinedTooltip = military.alert
    ? `${villagers.tooltip}\n${military.tooltip}`
    : villagers.tooltip;
  return { villagers, military, combinedTooltip };
}
