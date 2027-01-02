import { createGame, useLegacyTrebuchetTargeting } from './game';
import { FALLBACK_RULES, type GameRules } from './data';
import { useLegacyScore } from './score';
import { useLegacyPacking } from './packing';
import { useLegacySiphons } from './fire-charge';
import { assertSeatInvariant, isOccupied } from './army-teams';
import { MATCH_FORMAT_VERSION, type MatchRecord } from '../protocol/types';

export function validRecordedMapgen(record: Pick<MatchRecord, 'version' | 'map' | 'mapgenVersion'>): boolean {
  if (record.mapgenVersion === undefined) return true;
  if (!Number.isInteger(record.version) || record.version > MATCH_FORMAT_VERSION) return false;
  if (record.mapgenVersion === 4) return record.map === 'black-forest' && record.version >= 15;
  // Arabia v5 lands after Batch 12's format 18; Black Forest v5 lands at format 19.
  if (record.mapgenVersion === 5) {
    const map = record.map ?? 'arabia';
    if (map === 'arabia') return record.version >= 18;
    if (map === 'black-forest') return record.version >= 19;
    return false;
  }
  return false;
}

/** Shared browser/headless replay initialization, after boundary validation.
 * Never use this for saved states: their absent markers already select legacy
 * behavior and their embedded rules/timers must not be rewritten. */
export function createReplayGame(record: Pick<MatchRecord, 'version' | 'seed' | 'civilizations'
  | 'map' | 'mode' | 'populationLimit' | 'wonderVictory' | 'mapgenVersion'> & Partial<Pick<MatchRecord, 'commands'>>, rules: GameRules = FALLBACK_RULES) {
  if (!validRecordedMapgen(record)) throw new Error('invalid recorded map generation');
  const state = createGame(record.seed, rules, record.civilizations, record.map ?? 'arabia',
    record.mode, record.populationLimit, record.wonderVictory,
    record.mapgenVersion ?? (record.version >= 12 ? 3 : record.version >= 9 ? 2 : record.version >= 5 ? 1 : 0),
    record.version >= 10 ? 1 : 0);
  if (record.version < 3) delete state.researchQueueVersion;
  if (record.version < 4) useLegacyScore(state);
  if (record.version < 6) useLegacyPacking(state);
  if (record.version < 7) useLegacySiphons(state);
  if (record.version < 8) useLegacyTrebuchetTargeting(state);
  if (record.version < 11) delete state.herdClaimVersion;
  if (record.version < 13) delete state.settlementReseedVersion;
  if (record.version < 14) delete state.farmMotionVersion;
  if (record.version < 15) delete state.attackMotionVersion;
  if (record.version < 16) delete state.movingSeparationVersion;
  else if (record.version === 16) state.movingSeparationVersion = 1;
  if (record.version < 18) {
    delete state.boardingSeparationVersion;
    delete state.meleeSpacingVersion;
  }
  if (record.version < 19) {
    delete state.orderQueueVersion;
    delete state.buildingPrereqVersion;
    delete state.controlFeelVersion;
    delete state.solidResourceVersion;
  } else if (record.version === 19) {
    state.solidResourceVersion = 1;
  } else if (record.version === 20) {
    state.solidResourceVersion = 2;
  }
  assertSeatInvariant(state, true);
  for (const entry of record.commands ?? []) {
    const command = entry?.command;
    if (!isOccupied(state, command?.player) || ('recipient' in command && !isOccupied(state, command.recipient))) {
      throw new Error('Invalid seat reference: replay command');
    }
  }
  return state;
}
