/**
 * AoE2:DE Villager / Trade / Fishing / Relic Carry-Capacity Readout Helpers.
 *
 * Computes exact current carried load and effective carry capacity (respecting
 * Wheelbarrow, Hand Cart, Heavy Plow, and DAT unit/task rules via `unitRulesFor`
 * and `carryCapacityFor` / `holdOf`), strictly gated to own & allied (`sameSide`)
 * units so enemy carry stockpiles never leak through selection stats.
 */
import { isOccupied, sameSide } from '../sim/army-teams';
import { isUnit, type VillagerGatherTask } from '../sim/data';
import { carryCapacityFor, holdOf } from '../sim/game';
import { unitRulesFor, unitRulesForEntity } from '../sim/rules';
import type {
  Entity,
  GameState,
  PlayerId,
  ReadonlyGameState,
  ResourceKind,
  UnitKind,
} from '../sim/types';

export type CarryDisplayRole = 'gatherer' | 'trader' | 'relic-carrier';

export type CarryResourceLabel = 'Food' | 'Wood' | 'Gold' | 'Stone' | 'Relic';

export interface CarryDisplayInfo {
  role: CarryDisplayRole;
  resource?: ResourceKind;
  resourceLabel: CarryResourceLabel;
  amount: number;
  /** Effective max carry capacity (including Wheelbarrow / Hand Cart / DAT rules). */
  capacity?: number;
  /** True for capacity-bounded gatherers (`"7 / 10 Wood"`, `"9 / 15 Food"`). */
  showCapacityRatio: boolean;
  /** Human-readable detail readout: `"7 / 10 Wood"`, `"24 Gold"`, or `"Carrying Relic"`. */
  label: string;
  /** Compact `ObjectStats` value beside the resource icon (`"7 / 10"`, `"24"`, `"Relic"`). */
  statValue: string;
  /** Relative UI stat icon path under `textures/ingame/staticons/`. */
  statIcon: string;
  /** Accessible hover title for the stat row. */
  statTitle: string;
}

const RESOURCE_LABELS: Readonly<Record<ResourceKind, 'Food' | 'Wood' | 'Gold' | 'Stone'>> = {
  food: 'Food',
  wood: 'Wood',
  gold: 'Gold',
  stone: 'Stone',
};

const RESOURCE_FALLBACK_TASK: Readonly<Record<ResourceKind, VillagerGatherTask>> = {
  food: 'forager',
  wood: 'lumberjack',
  gold: 'goldminer',
  stone: 'stonemason',
};

/**
 * Strictly restricts carry-load disclosure to the viewer's own units and allied
 * co-op teammates (`sameSide`), unless explicit spectator `revealAll` is passed.
 */
export function canViewUnitCarry(
  state: ReadonlyGameState,
  entity: { readonly owner: PlayerId | 0 },
  viewer: PlayerId,
  options: { revealAll?: boolean } = {},
): boolean {
  if (options.revealAll) return true;
  if (!isOccupied(state, viewer)) return false;
  if (entity.owner === 0) return false;
  return sameSide(state, viewer, entity.owner);
}

/**
 * Computes effective integer carry capacity for a living player-owned unit,
 * respecting Wheelbarrow, Hand Cart, Heavy Plow, Fishing Ship gather rules,
 * Trade Cart / Trade Cog `tradeCapacity`, and DAT task rules.
 */
export function effectiveCarryCapacity(
  state: ReadonlyGameState,
  entity: Entity,
): number | undefined {
  if (entity.dead || entity.owner === 0 || !isUnit(entity.kind)) return undefined;
  const game = state as GameState;
  const unitRules = entity.convertedRules
    ? unitRulesForEntity(game, entity)
    : unitRulesFor(game, entity.owner, entity.kind as UnitKind);

  if ((entity.relics?.length ?? 0) > 0) {
    return Math.max(1, entity.relics!.length);
  }
  if (unitRules.tradeCapacity !== undefined && !unitRules.gather && entity.kind !== 'villager') {
    const cap = Math.round(unitRules.tradeCapacity);
    return cap > 0 ? cap : undefined;
  }
  if (unitRules.gather) {
    const raw = holdOf(game, entity);
    const resolved = Number.isFinite(raw) && raw > 0 ? raw : unitRules.gather.capacity;
    return Number.isFinite(resolved) && resolved > 0
      ? Math.max(1, Math.ceil(resolved - 1e-9))
      : undefined;
  }
  // Villager & task-gatherer capacity (Wheelbarrow / Hand Cart / Heavy Plow).
  if (entity.kind === 'villager' || unitRules.datClass === 4) {
    let raw: number;
    if (entity.order.kind === 'gather') {
      raw = holdOf(game, entity);
    } else {
      const task =
        entity.carrying?.task
        ?? (entity.carrying ? RESOURCE_FALLBACK_TASK[entity.carrying.kind] : 'forager');
      raw = carryCapacityFor(game, entity.owner, task);
    }
    return Number.isFinite(raw) && raw > 0 ? Math.max(1, Math.ceil(raw - 1e-9)) : undefined;
  }
  return undefined;
}

/**
 * Produces a structured, fog-safe carry descriptor for Villagers, Fishing Ships,
 * Trade Carts / Trade Cogs, and Relic-carrying Monks.
 */
export function describeCarryDisplay(
  state: ReadonlyGameState,
  entity: Entity,
  viewer: PlayerId,
  options: { revealAll?: boolean } = {},
): CarryDisplayInfo | undefined {
  if (entity.dead || !isUnit(entity.kind)) return undefined;
  if (!canViewUnitCarry(state, entity, viewer, options)) return undefined;

  const game = state as GameState;
  const icons = 'textures/ingame/staticons/';

  if (entity.relics && entity.relics.length > 0) {
    const count = entity.relics.length;
    const label = count === 1 ? 'Carrying Relic' : `Carrying ${count} Relics`;
    const statValue = count === 1 ? 'Relic' : `${count} Relics`;
    return {
      role: 'relic-carrier',
      resourceLabel: 'Relic',
      amount: count,
      capacity: count,
      showCapacityRatio: false,
      label,
      statValue,
      statIcon: `${icons}gold.png`,
      statTitle: label,
    };
  }

  const carrying = entity.carrying;
  if (!carrying || !Number.isFinite(carrying.amount)) return undefined;
  const amount = Math.round(carrying.amount);
  if (amount <= 0) return undefined;

  const resource = carrying.kind;
  const resourceLabel = RESOURCE_LABELS[resource];
  if (!resourceLabel) return undefined;

  const unitRules = entity.convertedRules
    ? unitRulesForEntity(game, entity)
    : unitRulesFor(game, entity.owner, entity.kind as UnitKind);
  const isTrader =
    (unitRules.tradeCapacity !== undefined && !unitRules.gather && entity.kind !== 'villager')
    || entity.kind === 'trade-cart'
    || entity.kind === 'trade-cog';
  const capacity = effectiveCarryCapacity(state, entity);

  if (isTrader) {
    const label = `${amount} ${resourceLabel}`;
    return {
      role: 'trader',
      resource,
      resourceLabel,
      amount,
      capacity,
      showCapacityRatio: false,
      label,
      statValue: String(amount),
      statIcon: `${icons}${resource}.png`,
      statTitle: `Carrying: ${label}`,
    };
  }

  const showCapacityRatio = capacity !== undefined && capacity > 0;
  const label = showCapacityRatio
    ? `${amount} / ${capacity} ${resourceLabel}`
    : `${amount} ${resourceLabel}`;
  const statValue = showCapacityRatio ? `${amount} / ${capacity}` : String(amount);

  return {
    role: 'gatherer',
    resource,
    resourceLabel,
    amount,
    capacity,
    showCapacityRatio,
    label,
    statValue,
    statIcon: `${icons}${resource}.png`,
    statTitle: `Carrying: ${label}`,
  };
}

/** Concise selection detail readout (`"7 / 10 Wood"`, `"24 Gold"`, `"Carrying Relic"`). */
export function formatCarryReadout(
  state: ReadonlyGameState,
  entity: Entity,
  viewer: PlayerId,
  options: { revealAll?: boolean } = {},
): string | undefined {
  return describeCarryDisplay(state, entity, viewer, options)?.label;
}

/** Selection `ObjectStats` entry for HUD portrait stats, or `undefined` when hidden/empty. */
export function carryStatForSelection(
  state: ReadonlyGameState,
  entity: Entity,
  viewer: PlayerId,
  options: { revealAll?: boolean } = {},
): { icon: string; value: string; title: string } | undefined {
  const info = describeCarryDisplay(state, entity, viewer, options);
  if (!info) return undefined;
  return {
    icon: info.statIcon,
    value: info.statValue,
    title: info.statTitle,
  };
}
