import { isAnimal, isUnit, isFishKind } from '../sim/data';
import { rulesForPlayer } from '../sim/civilizations';
import { canGarrison, resolveUnitOrder } from '../sim/game';
import type { Entity, GameState, PlayerId, Point, ReadonlyGameState, DeepReadonly } from '../sim/types';
import type { UiAssets } from './assets';
import { planPointerOrders } from './move-feedback';

export type ContextCursor = 'default' | 'attack' | 'hunt' | 'chop' | 'mine_gold' | 'mine_stone'
  | 'gather' | 'gather_meat' | 'fish' | 'build' | 'repair' | 'heal' | 'convert'
  | 'garrison' | 'board' | 'unboard' | 'flag' | 'action' | 'not-allowed';

/** Unit target cursors follow the context command without reserving its target.
 * A producer's right-click rally shortcut does not arm the flag targeting mode.
 * Mixed selections use the first unit, matching the command dispatcher order.
 */
export function contextCursor(
  state: ReadonlyGameState, player: PlayerId, selection: readonly DeepReadonly<Entity>[], point: Point,
  target?: DeepReadonly<Entity>, mode: { build?: boolean; repair?: boolean; unload?: boolean; rally?: boolean; replay?: boolean; boardRam?: boolean; attackGround?: boolean } = {},
): ContextCursor {
  if (mode.replay) return 'default';
  if (mode.attackGround) return 'attack';
  if (mode.build) return 'build';
  if (mode.unload) return 'unboard';
  if (mode.rally) return 'flag';
  // The sim classification helpers below are pure; the view only reads them.
  const game = state as GameState, selected = selection as Entity[], entity = target as Entity | undefined;
  const commands = planPointerOrders(game, player, selected, point, entity, mode);
  if (!commands.length) return mode.repair || mode.boardRam ? 'not-allowed' : 'default';
  const [command] = commands;
  if (command.kind !== 'order') return 'default';
  const first = selected.find(e => command.entityIds.includes(e.id));
  if (!first) return 'default';
  const targetEntity = command.targetId === entity?.id ? entity : undefined;
  if (command.boardRam) {
    if (targetEntity && canGarrison(game, first, targetEntity, true)) return 'garrison';
    // A full ram can still be repaired by the other cohort.
    return commands.length > 1 ? 'repair' : 'not-allowed';
  }
  if (!isUnit(first.kind)) return targetEntity ? 'attack' : 'default';
  const order = resolveUnitOrder(game, first, point, targetEntity);
  switch (order.kind) {
    case 'attack': return first.kind === 'villager' && targetEntity && isAnimal(targetEntity.kind, rulesForPlayer(state, targetEntity.owner)) ? 'hunt' : 'attack';
    case 'build': return 'build';
    case 'repair': return 'repair';
    case 'heal': return 'heal';
    case 'convert': return 'convert';
    case 'trade': return 'action';
    case 'drop': return 'action';
    case 'relic': return targetEntity?.kind === 'monastery' ? 'garrison' : 'action';
    case 'cross-wall': return 'unboard';
    case 'garrison': return targetEntity && isUnit(targetEntity.kind)
      && rulesForPlayer(game, targetEntity.owner).units[targetEntity.kind].transportCapacity ? 'board' : 'garrison';
    case 'gather': {
      const node = order.targetId === targetEntity?.id ? targetEntity : game.entities.find(e => e.id === order.targetId);
      if (node && isAnimal(node.kind, rulesForPlayer(state, node.owner))) return 'gather_meat';
      if (node?.kind === 'fish-trap' || isFishKind(node?.node)) return 'fish';
      return node?.resourceKind === 'wood' ? 'chop' : node?.resourceKind === 'gold' ? 'mine_gold'
        : node?.resourceKind === 'stone' ? 'mine_stone' : 'gather';
    }
    default: return 'default';
  }
}

export function cursorCss(ui: UiAssets | undefined, cursor: ContextCursor): string {
  if (cursor === 'not-allowed') return 'not-allowed';
  const asset = ui?.cursors?.[cursor];
  return asset ? `url("${ui!.base}${asset.image}") ${asset.hotspot[0]} ${asset.hotspot[1]}, default` : 'default';
}
