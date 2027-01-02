/**
 * Pure presentation helper for AoE2:DE topbar resource-slot eco-breakdown
 * hover tooltips (`Wood`, `Food`, `Gold`, `Stone`).
 * Strictly inspects local `owner`'s own entities only — zero enemy leakage.
 *
 * 100% presentation-only; zero simulation/replay impact.
 */

import { playerFor } from '../sim/army-teams';
import { resourceTargetsById, scannerSpatialIndex } from './cues';
import type { Entity, PlayerId, ReadonlyGameState, ResourceKind } from '../sim/types';

export type FoodSubRole = 'farmer' | 'shepherd' | 'forager' | 'hunter' | 'fisher' | 'gatherer';
type ReadonlyEntity = ReadonlyGameState['entities'][number];

function plural(count: number, singular: string, pluralForm = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : pluralForm}`;
}

function foodRoleForTarget(target: ReadonlyEntity | undefined, workerKind: string): FoodSubRole {
  if (workerKind === 'fishing-ship') return 'fisher';
  if (!target) return 'gatherer';
  if (target.kind === 'farm') return 'farmer';
  if (target.kind === 'sheep') return 'shepherd';
  if (target.kind === 'boar' || target.kind === 'deer') return 'hunter';
  if (target.kind === 'resource') {
    if (target.node === 'berries') return 'forager';
    if (target.node === 'fish' || target.node === 'shore-fish') return 'fisher';
  }
  return 'gatherer';
}

function resourceOfGatherer(
  entity: ReadonlyEntity,
  targetOf: (id: number) => ReadonlyEntity | undefined,
): { resource: ResourceKind; target?: ReadonlyEntity } | undefined {
  if (entity.order.kind === 'gather') {
    const target = targetOf(entity.order.targetId);
    if (target?.kind === 'farm' || target?.kind === 'sheep' || target?.kind === 'boar' || target?.kind === 'deer') {
      return { resource: 'food', target };
    }
    if (target?.resourceKind) return { resource: target.resourceKind, target };
  }
  if (entity.carrying) return { resource: entity.carrying.kind };
  return undefined;
}

/**
 * Build concise eco-breakdown hover tooltips for Wood, Food, Gold, and Stone
 * strictly for `owner`'s own living economy.
 */
export function resourceSlotTooltips(
  state: ReadonlyGameState,
  owner: PlayerId,
): Record<ResourceKind, string> {
  const player = playerFor(state, owner);
  // #438: the owner's economy is never a Gaia resource node, so the cached
  // spatial index's non-resource list carries the whole tally; gather targets
  // that are resource nodes (berry bushes, fish) resolve per id through the
  // index's cached resource map instead of rebuilding an id map over the
  // ~22,000 trees of a large board on every hover.
  const spatial = scannerSpatialIndex(state);
  const nonRes = spatial.nonResRefs;
  const byId = new Map<number, ReadonlyEntity>();
  for (const entity of nonRes) byId.set(entity.id, entity);
  let resourceById: Map<number, { index: number; entity: Entity }> | undefined;
  const targetOf = (id: number): ReadonlyEntity | undefined =>
    byId.get(id) ?? (resourceById ??= resourceTargetsById(spatial)).get(id)?.entity;

  const workers: Record<ResourceKind, number> = { wood: 0, food: 0, gold: 0, stone: 0 };
  const carrying: Record<ResourceKind, number> = { wood: 0, food: 0, gold: 0, stone: 0 };
  const foodRoles: Record<FoodSubRole, number> = {
    farmer: 0,
    shepherd: 0,
    forager: 0,
    hunter: 0,
    fisher: 0,
    gatherer: 0,
  };
  let tradeCarts = 0;
  let tradeCogs = 0;
  let storedRelics = 0;

  for (const entity of nonRes) {
    if (entity.dead || entity.owner !== owner) continue;
    if (entity.kind === 'trade-cart') tradeCarts++;
    else if (entity.kind === 'trade-cog') tradeCogs++;
    if (entity.kind === 'monastery' && entity.buildProgress === undefined && entity.relics?.length) {
      storedRelics += entity.relics.length;
    }
    if (entity.carrying && entity.carrying.amount > 0) {
      carrying[entity.carrying.kind] += entity.carrying.amount;
    }
    if (entity.kind === 'villager' || entity.kind === 'fishing-ship') {
      const assigned = resourceOfGatherer(entity, targetOf);
      if (assigned) {
        workers[assigned.resource]++;
        if (assigned.resource === 'food') {
          foodRoles[foodRoleForTarget(assigned.target, entity.kind)]++;
        }
      }
    }
  }

  const formatCarried = (amount: number): string => {
    const whole = Math.floor(amount);
    return whole > 0 ? ` (carrying ${whole})` : '';
  };

  const woodAmount = Math.floor(player?.wood ?? 0);
  const foodAmount = Math.floor(player?.food ?? 0);
  const goldAmount = Math.floor(player?.gold ?? 0);
  const stoneAmount = Math.floor(player?.stone ?? 0);

  const foodParts: string[] = [];
  for (const role of ['farmer', 'shepherd', 'forager', 'hunter', 'fisher', 'gatherer'] as const) {
    if (foodRoles[role] > 0) foodParts.push(plural(foodRoles[role], role));
  }
  const foodWorkerText = foodParts.length ? foodParts.join(', ') : '0 gatherers';

  const goldExtras: string[] = [];
  if (tradeCarts > 0) goldExtras.push(plural(tradeCarts, 'trade cart'));
  if (tradeCogs > 0) goldExtras.push(plural(tradeCogs, 'trade cog'));
  if (storedRelics > 0) goldExtras.push(plural(storedRelics, 'Relic'));
  const goldSuffix = goldExtras.length ? ` · ${goldExtras.join(' · ')}` : '';

  return {
    wood: `Wood: ${woodAmount} — ${plural(workers.wood, 'lumberjack')}${formatCarried(carrying.wood)}`,
    food: `Food: ${foodAmount} — ${foodWorkerText}${formatCarried(carrying.food)}`,
    gold: `Gold: ${goldAmount} — ${plural(workers.gold, 'miner')}${formatCarried(carrying.gold)}${goldSuffix}`,
    stone: `Stone: ${stoneAmount} — ${plural(workers.stone, 'miner')}${formatCarried(carrying.stone)}`,
  };
}
