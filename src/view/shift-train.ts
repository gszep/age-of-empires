/**
 * Client-side AoE2:DE Shift+5 training batch planner.
 * Emits standard `train` commands (zero protocol/replay format change),
 * stops gracefully at affordability or queue-limit caps without error spam
 * (including in shared multiplayer), and balances across multi-selected
 * production buildings by shortest queue.
 */
import { isBuilding } from '../sim/data';
import { productionQueuedCount, TRAINING_QUEUE_LIMIT, trainableUnitsAt } from '../sim/game';
import { playerFor } from '../sim/army-teams';
import { unitRulesFor } from '../sim/rules';
import type { BuildingKind, Command, Entity, GameState, PlayerId, ResourceKind, UnitKind } from '../sim/types';

export const BATCH_TRAIN_COUNT = 5;

export interface TrainBatchPlan {
  commands: Extract<Command, { kind: 'train' }>[];
  refusal?: string;
}

const RESOURCE_ORDER: readonly ResourceKind[] = ['food', 'wood', 'stone', 'gold'];

export function planTrainBatch(
  state: GameState,
  owner: PlayerId,
  selection: readonly Entity[],
  unit: UnitKind,
  wanted: number,
): TrainBatchPlan {
  const producers = selection.filter(
    e => !e.dead && e.owner === owner && isBuilding(e.kind) && e.buildProgress === undefined
      && trainableUnitsAt(state, owner, e.kind as BuildingKind).includes(unit),
  );
  if (!producers.length || wanted <= 0) return { commands: [] };

  const cost = unitRulesFor(state, owner, unit).cost;
  const player = playerFor(state, owner);
  const remaining: Record<ResourceKind, number> = {
    food: player.food,
    wood: player.wood,
    stone: player.stone,
    gold: player.gold,
  };
  const depths = producers.map(b => productionQueuedCount(b));
  const commands: Extract<Command, { kind: 'train' }>[] = [];

  for (let i = 0; i < wanted; i++) {
    // Pick the eligible selected building with the shortest queue under the limit.
    let bestIndex = -1;
    let bestDepth = TRAINING_QUEUE_LIMIT;
    for (let p = 0; p < producers.length; p++) {
      if (depths[p] < bestDepth) {
        bestDepth = depths[p];
        bestIndex = p;
      }
    }
    if (bestIndex === -1) {
      return {
        commands,
        refusal: commands.length === 0 ? 'Training queue is full' : undefined,
      };
    }

    const short = RESOURCE_ORDER.find(r => remaining[r] < cost[r]);
    if (short) {
      return {
        commands,
        refusal: commands.length === 0 ? `not enough ${short}` : undefined,
      };
    }

    for (const r of RESOURCE_ORDER) remaining[r] -= cost[r];
    depths[bestIndex]++;
    commands.push({ kind: 'train', player: owner, buildingId: producers[bestIndex].id, unit });
  }

  return { commands };
}
