import { AGE_NAMES, isUnit, isAnimal } from '../../sim/data';
import { calculateScore } from '../../sim/score';
import { rulesForPlayer } from '../../sim/civilizations';
import { seatValue } from '../../sim/army-teams';
import type { ReadonlyGameState, PlayerId } from '../../sim/types';

export interface SpectatorStats {
  age: string;
  score: number;
  population: number;
  cap: number;
  villagers: number;
  military: number;
  food: number;
  wood: number;
  gold: number;
  stone: number;
}

/** Live unit counts include nested cargo; population and housing remain sim-owned. */
export function spectatorStats(state: ReadonlyGameState, player: PlayerId): SpectatorStats {
  const p = seatValue(state.players, player);
  const rules = rulesForPlayer(state, player);
  let villagers = 0;
  let military = 0;

  const visit = (entities: ReadonlyGameState['entities']): void => {
    for (const e of entities) {
      if (e.dead) continue;
      // Buildings and foreign carriers can hold this player's units.
      if (e.garrison) visit(e.garrison);
      if (e.owner !== player || !isUnit(e.kind)) continue;
      if (isAnimal(e.kind, rules)) continue;

      const unit = e.convertedRules ?? rules.units[e.kind];
      // Match minimapShowsEntity's class/capability definition without view imports.
      if (unit.datClass === 4) villagers++;
      else if (!unit.gather && !unit.foodAmount &&
        (unit.attacks.some(a => a.amount > 0) || unit.convert || unit.heal)) military++;
    }
  };

  visit(state.entities);

  return {
    age: AGE_NAMES[p.age] ?? 'Dark Age',
    score: calculateScore(state, player).total,
    population: p.population,
    cap: p.populationCap,
    villagers,
    military,
    food: p.food,
    wood: p.wood,
    gold: p.gold,
    stone: p.stone,
  };
}
