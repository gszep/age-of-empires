import { MAX_MAP_SEED, type MatchSetup } from './match-setup';
import type { GameRules } from './sim/data';
import { hasSeat, playerFor } from './sim/army-teams';
import { createGame, GameSetupError } from './sim/game';
import type { GameState, PlayerId } from './sim/types';

/** Safe to display on the wire. Keep the original placement error local. */
export class LaunchError extends Error {}

/** Only new, unpinned games may try another seed. Never retry any part of
 * playback, strategy execution or publishing the new game to an existing host. */
export function launchGame(setup: MatchSetup, rules: GameRules, mapgenVersion?: GameState['mapgenVersion']) {
  let seed = setup.seed;
  const limit = setup.randomSeed ? 4 : 1;
  for (let attempt = 1; ; attempt++) {
    try {
      const state = createGame(seed, rules, setup.civilizations, setup.map, setup.mode,
        setup.populationLimit, setup.wonderVictory, mapgenVersion);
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

/** Human seats for a two-player match given the live-agent-controlled seats.
 * Dual-agent (`agents=2`) matches have no human seats (`[]`), leaving
 * `autoReseedFarms` unset on both players so initial hashes match `launchGame`. */
export function humanSeatsForLive(controlledSeats: Iterable<PlayerId> = []): PlayerId[] {
  const controlled = new Set(controlledSeats);
  return ([1, 2] as const).filter(seat => !controlled.has(seat));
}

/** Fresh human-match defaults: automatic farm reseeding starts enabled for the
 * human seats (#394), leaving core `createGame`/`launchGame`, headless runners,
 * replays, and saved checkpoints untouched. */
export function launchHumanGame(setup: MatchSetup, rules: GameRules, seats: readonly PlayerId[] = [1]) {
  const launched = launchGame(setup, rules);
  for (const seat of seats) {
    if (hasSeat(launched.state.players, seat)) playerFor(launched.state, seat).autoReseedFarms = true;
  }
  return launched;
}

/** The browser must not clear the current game or save a failed setup. */
export function trySoloLaunch(
  setup: MatchSetup,
  rules: GameRules,
  report: (message: string) => void,
  seats: readonly PlayerId[] = [1],
) {
  try { return launchHumanGame(setup, rules, seats); }
  catch (error) {
    if (!(error instanceof LaunchError || error instanceof GameSetupError)) throw error;
    report(error.message);
    return undefined;
  }
}
