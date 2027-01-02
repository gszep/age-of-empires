/**
 * AoE2:DE Idle-Villager & Idle-Military banner attention states and
 * accessibility tooltips.
 *
 * Pure presentation helpers with zero simulation/replay impact and zero
 * changes to owned `resourcepanel.json` `#resource-panel` geometry.
 */
import type { DeepReadonly, Entity, PlayerId, ReadonlyGameState } from '../sim/types';
import { collectGarrisonedIds, isIdleMilitaryUnit } from './building-cycle';
import { scannerSpatialIndex } from './cues';

function nonResourceEntitiesForIdle(
  state: Pick<ReadonlyGameState, 'entities'> & Partial<Pick<ReadonlyGameState, 'width' | 'height' | 'nextId'>>,
): readonly DeepReadonly<Entity>[] {
  if (typeof state.width === 'number' && typeof state.height === 'number' && typeof state.nextId === 'number') {
    return scannerSpatialIndex(state as Pick<ReadonlyGameState, 'width' | 'height' | 'entities' | 'nextId'>).nonResRefs;
  }
  return state.entities;
}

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

/**
 * Count living, non-garrisoned idle villagers owned by `owner` (strictly own
 * seat only — zero enemy fog leakage).
 */
export function countIdleVillagers(
  state: Pick<ReadonlyGameState, 'entities'>,
  owner: PlayerId,
): number {
  const entities = nonResourceEntitiesForIdle(state);
  const garrisoned = collectGarrisonedIds(entities);
  let total = 0;
  for (let i = 0, len = entities.length; i < len; i++) {
    const entity = entities[i];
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
 * transports, kings, animals, mid-pack engines, buildings, and relic-carrying
 * monks. Delegates to the same classifier as `,` (cycle) and `Shift+,`
 * (select all) so the HUD banner count and the cycling selection can never
 * disagree (#378).
 */
export function countIdleMilitaryUnits(
  state: Pick<ReadonlyGameState, 'entities' | 'rules' | 'players'>,
  owner: PlayerId,
): number {
  const entities = nonResourceEntitiesForIdle(state);
  const garrisoned = collectGarrisonedIds(entities);
  let total = 0;
  for (let i = 0, len = entities.length; i < len; i++) {
    if (isIdleMilitaryUnit(state, owner, entities[i], garrisoned)) total++;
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
