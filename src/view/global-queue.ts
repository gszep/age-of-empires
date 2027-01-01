/**
 * Pure presentation helpers for the top-left global production queue:
 * hover tooltip formatting and right-click cancel resolution (standard
 * `cancel-train` / `cancel-research` commands, zero sim/replay impact).
 */
import type { Command, GameState, PlayerId, ReadonlyGameState } from '../sim/types';

export interface GlobalQueueTileInfo {
  name: string;
  fraction: number;
  pending?: boolean;
  count?: number;
}

/** Format the hover tooltip for a global production queue tile. */
export function formatGlobalQueueTitle(item: GlobalQueueTileInfo): string {
  const pct = Math.round(Math.max(0, Math.min(1, Number.isFinite(item.fraction) ? item.fraction : 0)) * 100);
  const status = item.pending
    ? (item.count && item.count > 1 ? ` (×${item.count})` : ' (queued)')
    : ` (${pct}%)`;
  return `${item.name}${status} — Click to select building · Right-click to cancel`;
}

/**
 * Resolve the standard cancel command for right-clicking a global production
 * queue tile:
 * - Unit tile (`kind` set): cancels the latest waiting `trainingQueue` entry of
 *   that kind (preferring `producerId`, then any owned producer for condensed
 *   row-2 tiles), falling back to the active `training` slot (index 0) on
 *   `producerId` if that kind is currently training.
 * - Research tile (`kind` absent): cancels active research (index 0) on `producerId`.
 */
export function resolveGlobalQueueCancel(
  state: ReadonlyGameState,
  owner: PlayerId,
  producerId: number,
  kind?: string,
): Extract<Command, { kind: 'cancel-train' | 'cancel-research' }> | undefined {
  const primary = state.entities.find(e => e.id === producerId && e.owner === owner && !e.dead);
  if (!kind) {
    if (!primary?.researching && !primary?.researchQueue?.length) return undefined;
    return { kind: 'cancel-research', player: owner, buildingId: primary.id, index: 0 };
  }

  // First try the latest waiting slot of `kind` on the clicked producer, then any other owned producer.
  const ordered = [
    ...(primary ? [primary] : []),
    ...state.entities.filter(e => e.id !== producerId && e.owner === owner && !e.dead),
  ];
  for (const building of ordered) {
    const queue = building.trainingQueue ?? [];
    for (let i = queue.length - 1; i >= 0; i--) {
      if (queue[i] === kind) {
        // `cancel-train` index 0 is active `training`; index `i + 1` is `trainingQueue[i]`.
        return { kind: 'cancel-train', player: owner, buildingId: building.id, index: i + 1 };
      }
    }
  }

  // Fall back to active training slot on primary (or any matching owned building).
  for (const building of ordered) {
    if (building.training?.kind === kind) {
      return { kind: 'cancel-train', player: owner, buildingId: building.id, index: 0 };
    }
  }

  return undefined;
}
