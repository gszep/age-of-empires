import { MAPS } from './sim/mapgen';
import type { GameMode } from './sim/types';
import { validPopulationLimit } from './sim/population';
import { validWonderVictory } from './sim/wonder';

export type MatchPresetId = '1v1' | '2v1' | '2v2';

/** Match-launch metadata, separate from authoritative state and replay hashes. */
export interface MatchSetup { map: string; seed: number; randomSeed?: true; mode?: GameMode; populationLimit?: number; wonderVictory?: boolean; civilizations?: { 1: string; 2: string }; preset?: MatchPresetId }
export const validGameMode = (mode: unknown): mode is GameMode | undefined => mode === undefined || mode === 'random-map' || mode === 'regicide';
export const validRecordedMode = (version: unknown, mode: unknown): boolean => version === 1 ? mode === undefined
  : (version === 2 || version === 3 || version === 4 || version === 5 || version === 6 || version === 7 || version === 8 || version === 9 || version === 10 || version === 11 || version === 12 || version === 13 || version === 14 || version === 15 || version === 16 || version === 17 || version === 18 || version === 19 || version === 20 || version === 21) && (mode === 'random-map' || mode === 'regicide');
export const MAX_MAP_SEED = 0xffffffff;

/** Draw once at launch, never in simulation, replay, join or resume. Store the
 * actual input, not the mixed matchSeed or the advancing simulation RNG. */
export function launchSeed(explicit?: number): Pick<MatchSetup, 'seed' | 'randomSeed'> {
  return explicit === undefined
    ? { seed: 1 + Math.floor(Math.random() * MAX_MAP_SEED), randomSeed: true }
    : { seed: explicit };
}

/** Older saved setups have no provenance, so keep their restart deterministic. */
export function restartSetup(setup: MatchSetup): MatchSetup {
  return setup.randomSeed ? { ...setup, ...launchSeed() } : setup;
}

export function validMatchSetup(value: unknown): value is MatchSetup {
  if (!value || typeof value !== 'object') return false;
  const setup = value as Partial<MatchSetup>;
  return typeof setup.map === 'string' && Object.hasOwn(MAPS, setup.map)
    && validGameMode(setup.mode)
    && validPopulationLimit(setup.populationLimit)
    && validWonderVictory(setup.wonderVictory)
    && (setup.randomSeed === undefined || setup.randomSeed === true)
    && typeof setup.seed === 'number' && Number.isInteger(setup.seed) && setup.seed > 0 && setup.seed <= MAX_MAP_SEED
    && (setup.preset === undefined || setup.preset === '1v1' || setup.preset === '2v1' || setup.preset === '2v2')
    && (setup.civilizations === undefined || (!!setup.civilizations && typeof setup.civilizations === 'object'
      && [1, 2].every(player => typeof setup.civilizations![player as 1 | 2] === 'string'
        && setup.civilizations![player as 1 | 2].length > 0)));
}

const PREFERENCE = 'open-empires-lab:map-setup';

export function loadMapPreference(): MatchSetup | undefined {
  try {
    const setup: unknown = JSON.parse(localStorage.getItem(PREFERENCE) ?? 'null');
    return validMatchSetup(setup) ? setup : undefined;
  } catch { return; }
}

export function saveMapPreference(setup: MatchSetup): void {
  try { localStorage.setItem(PREFERENCE, JSON.stringify(setup)); } catch { /* optional preference */ }
}

export function mapChoices(strings: Record<string, string>): { id: string; label: string }[] {
  const names: Record<string, string | undefined> = {
    arabia: strings.mapArabia, 'black-forest': strings.mapBlackForest, islands: strings.mapIslands,
    senlac: 'Senlac Hill (1066)', windsor: 'Windsor (1216)',
  };
  return Object.keys(MAPS).map(id => ({
    id, label: names[id] ?? id.split('-').map(word => word[0].toUpperCase() + word.slice(1)).join(' '),
  }));
}
