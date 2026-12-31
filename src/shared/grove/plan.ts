import { parsePlan, type Plan } from './base';

export interface Strategy extends Plan {
  development: 'boom' | 'balanced' | 'pressure';
  formation: 'focus' | 'screen' | 'preserve';
}

/** Fixed-plan trial opening from grove-pair/match. Not a model failure fallback. */
export const OPENING: Strategy = {
  workerCap: 26, stance: 'hold', investSmith: true, gatherStone: false,
  scout: 'ring', wave: 6, development: 'balanced', formation: 'focus',
};

export function parseStrategy(raw: unknown): Strategy {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error('Expected a strategic order');
  const { development, formation, ...ordinary } = raw as Strategy;
  if (!['boom', 'balanced', 'pressure'].includes(development) || !['focus', 'screen', 'preserve'].includes(formation))
    throw Error('The new order requires both development and formation');
  return { ...parsePlan(ordinary), development, formation };
}
