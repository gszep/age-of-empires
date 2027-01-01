import { isUnit } from '../sim/data';
import { canRamBoardUnit, isCarcass, isRamCarrier, isRepairable, planContextCommand, resolveUnitOrder,
  unitRulesForEntity, type CommandResult } from '../sim/game';
import type { Command, Entity, GameState, PlayerId, Point } from '../sim/types';

export interface PointerOrderMode {
  queue?: boolean;
  groundOnly?: boolean;
  repair?: boolean;
  /** Opt in only for an armed Garrison click or Alt on the canvas. */
  boardRam?: boolean;
}

/** The cursor and the actual click use the same cohorts. Only new player
 * gestures opt into boarding; replayed unmarked orders keep their old meaning. */
export function planPointerOrders(
  game: GameState, player: PlayerId, selection: Entity[], point: Point, target?: Entity, mode: PointerOrderMode = {},
): Command[] {
  const plan = (actors: Entity[], entity?: Entity, boardRam = false): Command[] => {
    const command = planContextCommand(game, player, actors, point, entity, mode.queue, boardRam);
    return command ? [command] : [];
  };
  if (mode.groundOnly) return plan(selection.filter(e => isUnit(e.kind)));
  if (mode.repair) return target ? plan(selection.filter(e => e.owner === player && !e.dead
    && e.kind === 'villager' && isRepairable(game, e, target)), target) : [];
  if (mode.boardRam) return plan(selection, target, true);
  if (target?.owner === player && isRamCarrier(game, target)) {
    // Preserve the first participating unit's cohort and the order within
    // each cohort. A repairer must not turn the others' clicks into moves.
    const cohorts = new Map<boolean, Entity[]>();
    for (const actor of selection) {
      if (actor.owner !== player || !canRamBoardUnit(game, actor)) continue;
      const board = !isRepairable(game, actor, target);
      if (!cohorts.has(board)) cohorts.set(board, []);
      cohorts.get(board)!.push(actor);
    }
    if (cohorts.size) return [...cohorts].flatMap(([board, actors]) => plan(actors, target, board));
  }
  return plan(selection, target);
}

/** Submit each cohort through the normal local/shared command boundary. A
 * full ram rejects boarding without suppressing a separate repair order. */
export function dispatchPointerOrders(
  game: GameState, player: PlayerId, selection: Entity[], point: Point, target: Entity | undefined,
  mode: PointerOrderMode, apply: (game: GameState, command: Command) => CommandResult,
) {
  return planPointerOrders(game, player, selection, point, target, mode).map(command => ({
    command, groundMove: hasGroundMove(game, command, selection), result: apply(game, command),
  }));
}

/** Read the same pure per-unit resolution as the sim, before applying the
 * planned command. An 'order' can also gather, garrison or clear tower targets.
 */
export function hasGroundMove(game: GameState, command: Command, selection: readonly Entity[]): boolean {
  if (command.kind !== 'order' || command.boardRam) return false;
  const ids = new Set(command.entityIds);
  const target = command.targetId === undefined ? undefined
    : game.entities.find(e => e.id === command.targetId && (!e.dead || isCarcass(e)));
  return selection.some(e => ids.has(e.id) && e.owner === command.player && !e.dead
    && isUnit(e.kind) && unitRulesForEntity(game, e).speed > 0
    && resolveUnitOrder(game, e, command.target, target).kind === 'move');
}
