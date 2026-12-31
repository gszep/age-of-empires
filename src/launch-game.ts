import { MAX_MAP_SEED, type MatchSetup } from './match-setup';
import type { GameRules } from './sim/data';
import { createGame, GameSetupError } from './sim/game';

/** Safe to display on the wire. Keep the original placement error local. */
export class LaunchError extends Error {}

/** Only new, unpinned games may try another seed. Never retry any part of
 * playback, strategy execution or publishing the new game to an existing host. */
export function launchGame(setup: MatchSetup, rules: GameRules) {
  let seed = setup.seed;
  const limit = setup.randomSeed ? 4 : 1;
  for (let attempt = 1; ; attempt++) {
    try {
      const state = createGame(seed, rules, setup.civilizations, setup.map, setup.mode,
        setup.populationLimit, setup.wonderVictory);
      return { state, setup: { ...setup, seed } };
    } catch (cause) {
      if (cause instanceof GameSetupError) throw cause;
      if (attempt === limit) {
        const tried = setup.randomSeed ? `${limit} seeds starting at ${setup.seed}` : `seed ${seed}`;
        throw new LaunchError(`Could not generate a map with ${tried}. Try a different seed or map.`, { cause });
      }
      seed = seed === MAX_MAP_SEED ? 1 : seed + 1;
    }
  }
}

/** The browser must not clear the current game or save a failed setup. */
export function trySoloLaunch(setup: MatchSetup, rules: GameRules, report: (message: string) => void) {
  try { return launchGame(setup, rules); }
  catch (error) {
    if (!(error instanceof LaunchError || error instanceof GameSetupError)) throw error;
    report(error.message);
    return undefined;
  }
}
