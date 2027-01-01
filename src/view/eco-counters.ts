/**
 * Presentation-only top-bar resource gatherer counters and multi-selection
 * portrait click/tooltip helpers. Zero simulation or replay impact.
 */
import { isAnimal } from '../sim/data';
import type { DeepReadonly, Entity, PlayerId, ReadonlyGameState, ResourceKind } from '../sim/types';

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

function activeGatherResource(state: ReadonlyGameState, entity: DeepReadonly<Entity>): ResourceKind | undefined {
  const { order } = entity;
  if (order.kind === 'gather') {
    const targetId = order.targetId;
    const target = state.entities.find(e => e.id === targetId);
    if (target?.resourceKind) return target.resourceKind;
    if (target && isAnimal(target.kind, state.rules)) return 'food';
    return entity.carrying?.kind ?? entity.lastResource;
  }
  // Hunters shooting deer/boar/sheep use an attack order before harvesting the carcass.
  if (order.kind === 'attack' && order.targetId !== undefined) {
    const targetId = order.targetId;
    const target = state.entities.find(e => e.id === targetId && !e.dead);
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
 * Garrisoned villagers are included in the total `villagers` count.
 */
export function countResourceWorkers(state: ReadonlyGameState, player: PlayerId): EcoWorkerCounts {
  const workers: Record<ResourceKind, number> = { wood: 0, food: 0, gold: 0, stone: 0 };
  let villagers = 0;
  let idle = 0;

  const countGarrisoned = (entities: readonly DeepReadonly<Entity>[]) => {
    for (const host of entities) {
      if (host.dead || !host.garrison?.length) continue;
      for (const member of host.garrison) {
        if (!member.dead && member.owner === player && member.kind === 'villager') {
          villagers += 1;
        }
      }
      countGarrisoned(host.garrison);
    }
  };
  countGarrisoned(state.entities);

  for (const entity of state.entities) {
    if (entity.owner !== player || entity.dead || entity.kind !== 'villager') continue;
    villagers += 1;
    const resource = activeGatherResource(state, entity);
    if (resource) {
      workers[resource] += 1;
    } else if (entity.order.kind === 'idle') {
      idle += 1;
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
