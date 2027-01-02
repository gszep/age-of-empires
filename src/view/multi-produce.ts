/**
 * AoE2:DE multi-building production queue load-balancing & multi-building
 * right-click rally-point helpers.
 *
 * Pure presentation-side command planners emitting standard `train` and `rally`
 * commands with zero simulation or protocol changes.
 */
import { hasSeat, hostileTarget } from '../sim/army-teams';
import { rulesForPlayer } from '../sim/civilizations';
import { isBuilding, isUnit } from '../sim/data';
import { TRAINING_QUEUE_LIMIT, isLivingHerdable, productionQueuedCount, trainableUnitsAt } from '../sim/game';
import type { BuildingKind, Command, Entity, GameState, PlayerId, Point, UnitKind } from '../sim/types';

/**
 * Return all living, completed, owned selected buildings capable of training
 * `unitKind`, sorted deterministically by ascending entity ID.
 */
export function eligibleProducersForUnit(
  state: GameState,
  owner: PlayerId,
  selectedIds: readonly number[],
  unitKind: UnitKind,
): Entity[] {
  if (!hasSeat(state.players, owner) || selectedIds.length === 0) return [];
  const selected = new Set<number>(selectedIds);
  const producers: Entity[] = [];
  for (const entity of state.entities) {
    if (entity.dead || entity.owner !== owner || !selected.has(entity.id)) continue;
    if (!isBuilding(entity.kind) || entity.buildProgress !== undefined) continue;
    if (!trainableUnitsAt(state, owner, entity.kind as BuildingKind).includes(unitKind)) continue;
    producers.push(entity);
  }
  producers.sort((a, b) => a.id - b.id);
  return producers;
}

/**
 * Pick the living, completed, owned selected building capable of training
 * `unitKind` with the shortest active production queue strictly below
 * `TRAINING_QUEUE_LIMIT`, tie-breaking deterministically by lowest building ID.
 */
export function pickBalancedProducer(
  state: GameState,
  owner: PlayerId,
  selectedIds: readonly number[],
  unitKind: UnitKind,
): Entity | undefined {
  const producers = eligibleProducersForUnit(state, owner, selectedIds, unitKind);
  let best: Entity | undefined;
  let bestDepth = TRAINING_QUEUE_LIMIT;
  for (const building of producers) {
    const depth = productionQueuedCount(building);
    if (depth < bestDepth) {
      bestDepth = depth;
      best = building;
    }
  }
  return best;
}

function canBuildingShoot(state: GameState, entity: Entity): boolean {
  if (!isBuilding(entity.kind) || entity.buildProgress !== undefined) return false;
  const rules = entity.convertedBuildingRules ?? rulesForPlayer(state, entity.owner).buildings[entity.kind];
  return rules?.attack !== undefined;
}

export interface MultiRallyMode {
  groundOnly?: boolean;
  repair?: boolean;
  boardRam?: boolean;
}

/**
 * Plan `rally` commands for all living, completed, owned selected production
 * buildings on a battlefield right-click, sorted deterministically by ascending
 * building ID.
 *
 * Yields (`[]`) whenever:
 * - `groundOnly` (minimap right-click), `repair`, or `boardRam` mode is active,
 * - any living owned mobile unit is selected (units take movement/context orders),
 * - any selected defensive/shooting building takes a target-set or target-clear
 *   order (`hostile` enemy target on TC/Castle/Tower, or non-production Tower).
 */
export function planMultiBuildingRallyCommands(
  state: GameState,
  owner: PlayerId,
  selectedIds: readonly number[],
  point: Point,
  targetEntity?: Entity,
  mode: MultiRallyMode = {},
): Extract<Command, { kind: 'rally' }>[] {
  if (!hasSeat(state.players, owner) || selectedIds.length === 0) return [];
  if (mode.groundOnly || mode.repair || mode.boardRam) return [];

  const selected = new Set<number>(selectedIds);
  const own = state.entities.filter(e => !e.dead && e.owner === owner && selected.has(e.id));
  if (!own.length) return [];
  if (own.some(e => isUnit(e.kind))) return [];

  const hostile = targetEntity !== undefined && hostileTarget(state, owner, targetEntity.owner)
    && !isLivingHerdable(state, targetEntity);
  const hasTowerOrder = own.some(
    e => canBuildingShoot(state, e)
      && (hostile || trainableUnitsAt(state, owner, e.kind as BuildingKind).length === 0),
  );
  if (hasTowerOrder) return [];

  const producers = own
    .filter(
      e => isBuilding(e.kind)
        && e.buildProgress === undefined
        && trainableUnitsAt(state, owner, e.kind as BuildingKind).length > 0,
    )
    .sort((a, b) => a.id - b.id);

  if (!producers.length) return [];

  const rallyTarget = targetEntity ? { x: targetEntity.position.x, y: targetEntity.position.y } : { x: point.x, y: point.y };
  return producers.map(building => ({
    kind: 'rally',
    player: owner,
    buildingId: building.id,
    target: { ...rallyTarget },
    ...(targetEntity ? { targetId: targetEntity.id } : {}),
  }));
}
