import type { PlayerObservation } from '../../protocol/types';
import type { Point } from '../../sim/types';

/** Grove's duel boundary. A team version must also project a duel view for
 * the existing routine, which treats all other non-Gaia owners as hostile. */
export function opposition(o: PlayerObservation) {
  const other = o.player === 1 ? 2 : 1;
  return {
    enemy: (e: { owner: number; hp: number }) => e.owner === other && e.hp > 0,
    score: o.scores?.[other],
    estimate: (home: Point) => ({ x: o.mapWidth - home.x, y: home.y }),
    routine: o,
    brief: (frozen: boolean) => frozen
      ? `Black Forest Britons mirror, player ${o.player}. Lab objective: lose your TC = lose; destroy enemy TC.\nBoth players use this SAME deterministic executor`
      : `Shared match, Britons player ${o.player}. Protect your TC and destroy the enemy TC.\nYou control a deterministic executor`,
  };
}
