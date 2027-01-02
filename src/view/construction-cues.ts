import type { PlayerId, ReadonlyGameState } from '../sim/types';
import { getSpatialEntities } from '../sim/visibility';

/** Read-only completion detection, including off-screen owned foundations.
 * Starting/reconnecting establishes a baseline; existing buildings stay quiet.
 */
export class ConstructionCues {
  private foundations = new Set<number>();
  private nextFoundations = new Set<number>();

  poll(state: ReadonlyGameState, player: PlayerId): number[] {
    const completed: number[] = [];
    const prev = this.foundations;
    const next = this.nextFoundations;
    next.clear();
    const hasPrev = prev.size > 0;
    const nonRes = getSpatialEntities(state).nonResRefs;
    for (let i = 0, len = nonRes.length; i < len; i++) {
      const entity = nonRes[i];
      if (entity.owner !== player || entity.dead) continue;
      if (entity.buildProgress !== undefined) next.add(entity.id);
      else if (hasPrev && prev.has(entity.id)) completed.push(entity.id);
    }
    this.foundations = next;
    this.nextFoundations = prev;
    return completed;
  }
}
