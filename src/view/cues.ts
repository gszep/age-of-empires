/**
 * Feedback cues the game raises for itself: an alert when something of yours is
 * being hit, a chime when a technology lands, the sound of a spent farm.
 *
 * These are read out of observed state rather than raised from inside the
 * simulation, which never knows about audio. That keeps the sound layer on the
 * view's side of the boundary and makes it testable in Node: the watcher takes
 * the state it can already see and answers with the aliases to play.
 */
import { carryCapacityFor, shortfall } from '../sim/game';
import { buildingRulesFor } from '../sim/rules';
import { isBuilding } from '../sim/data';
import { rulesForPlayer } from '../sim/civilizations';
import type { TechKey } from '../sim/data';
import type { GameState, PlayerId, ReadonlyGameState } from '../sim/types';
import { seatValue, armySeat } from '../sim/army-teams';
import { matchOver } from '../sim/regicide';

/** How a finished match reads for one seat: a team result is the whole
 * roster's (#374), so an eliminated seat on the winning team still won. */
export type MatchOutcome = 'victory' | 'defeat' | 'draw';

/** The result for a viewer once the match is over, and nothing while it plays.
 * A team victory covers its whole roster; a legacy winner covers only itself;
 * a draw belongs to nobody and so announces itself as one. */
export function matchOutcome(
  state: Pick<ReadonlyGameState, 'winner' | 'draw' | 'teamVictory' | 'armies'>,
  viewer: PlayerId,
): MatchOutcome | undefined {
  if (state.teamVictory) return armySeat(state, viewer)?.team === state.teamVictory.team ? 'victory' : 'defeat';
  if (state.winner !== undefined) return state.winner === viewer ? 'victory' : 'defeat';
  if (state.draw) return 'draw';
  return undefined;
}

/** The occupied seats an army match has already eliminated (#374). Legacy
 * matches have no roster, so nobody is ever eliminated by it. */
export function defeatedSeats(state: Pick<ReadonlyGameState, 'armies'>): PlayerId[] {
  return state.armies ? state.armies.seats.filter(seat => seat.defeated).map(seat => seat.id) : [];
}

/** Alert names, matching the aliases `sounds.json` gives these events. */
export type Cue =
  | 'under_attack' | 'under_attack_town' | 'pop_capped' | 'farm_depleted'
  | 'age_up' | 'tech_researched' | 'victory' | 'defeat';

export interface CueWatcher {
  /** Hit points seen last poll, per owned entity. */
  hp: Map<number, number>;
  /** Farms seen with food left, and where they stand, so their emptying can
   * be noticed and the ground they leave behind watched. */
  farms: Map<number, { x: number; y: number }>;
  /**
   * Ground that has just gone fallow, and the game second it did.
   *
   * A farm is not replaced in the same tick it empties: the villager that
   * worked it out finds its node gone on the *next* tick and only then sows
   * again. Announcing the moment the food ran out therefore cried about every
   * automatically re-sown farm, which is the one case the player asked not to
   * be told about (issue #33). Holding the news for a moment lets the new
   * foundation take the ground in silence, and still tells the player when
   * nothing does — a re-sowing that could not be paid for is exactly when they
   * need to know.
   */
  fallow: Map<number, { x: number; y: number; since: number }>;
  researched: number;
  capped: boolean;
  ended: boolean;
  /** The viewer's own seat has been eliminated (#374) while the match plays
   * on; the elimination is announced once, not every poll. */
  defeated: boolean;
  /**
   * Game seconds each owned thing was last seen losing hit points, per entity.
   *
   * Per entity is the whole point. A single timer for the whole player says
   * "something of yours was attacked recently", which gets both halves wrong:
   * a building under sustained attack re-announces itself every time the timer
   * lapses, and a *second* building attacked while the timer is still running
   * is never announced at all. That second half is the worse one -- it is
   * exactly the moment a player needs telling.
   */
  hitAt: Map<number, number>;
  started: boolean;
}

/**
 * How long a thing has to go unhurt before being hit again is news.
 *
 * Nothing in the owned files states it: `sounds.json` names the cue but not
 * its rearm, and the behaviour lives in the closed runtime. Ten seconds is an
 * approximation of AoE2's feel and is recorded as one in `docs/ledger.md`.
 */
export const ALERT_INTERVAL = 10;

/**
 * How long fallow ground is given to be sown again before the player is told
 * about it.
 *
 * Nothing in the owned files states this either — `sounds.json` names the cue
 * and not when it fires. It only has to outlast the single tick between a farm
 * emptying and its villager sowing again; half a second is ten of those and is
 * imperceptible as a delay on the alert itself.
 */
export const RESEED_GRACE = 0.5;

export const createCueWatcher = (): CueWatcher => ({
  hp: new Map(),
  farms: new Map(),
  fallow: new Map(),
  researched: 0,
  capped: false,
  ended: false,
  defeated: false,
  hitAt: new Map(),
  started: false,
});

/**
 * Cues to play for what changed since the last poll. The first poll only
 * records the world: a match resumed from a snapshot must not alert for every
 * unit that was already damaged.
 */
export function pollCues(
  watcher: CueWatcher, state: ReadonlyGameState, player: PlayerId, seconds: number,
): Cue[] {
  const self = seatValue(state.players, player);
  const cues: Cue[] = [];
  const hp = new Map<number, number>();
  const farms = new Map<number, { x: number; y: number }>();
  // Ground a farm of this player's still stands on, counting one being built
  // but not one that has been worked out: a spent farm is what we are
  // watching leave, so it cannot be its own replacement.
  const standing = new Set<string>();
  // When the final unit of food fills the farmer's arms, `updateGatherer`
  // walks home to bank that load before calling `reseedFarm` (#408). Hold the
  // grace clock while auto-reseed is on, affordable, and that farmer is still
  // bound to the spent farm on its banking trip (or on the single banking tick
  // immediately before `reseedFarm` runs).
  const canReseed = (self.reseedQueue ?? 0) > 0
    || (Boolean(self.autoReseedFarms)
      && !shortfall(state as GameState, player, buildingRulesFor(state as GameState, player, 'farm').cost));
  const farmCapacity = canReseed ? carryCapacityFor(state as GameState, player, 'farmer') : 0;
  const spentFarms = new Set<number>();
  const pendingReseedTargets = new Set<number>();
  const pendingReseedGrounds = new Set<string>();
  const ground = (at: { x: number; y: number }): string => `${at.x},${at.y}`;
  const hitAt = new Map<number, number>();
  let attacked: 'under_attack' | 'under_attack_town' | undefined;

  for (const entity of state.entities) {
    if (entity.owner !== player) continue;
    if (!entity.dead) {
      hp.set(entity.id, entity.hp);
      const previous = watcher.hp.get(entity.id);
      const lastHit = watcher.hitAt.get(entity.id);
      if (previous !== undefined && entity.hp < previous) {
        hitAt.set(entity.id, seconds);
        // News only if this one has been left alone for a while: a fight that
        // goes on is one alert, not a siren, and something else being hit
        // meanwhile is its own alert however loud the first one was.
        if (lastHit === undefined || seconds - lastHit >= ALERT_INTERVAL) {
          // A building being hit is the one worth interrupting for.
          if (isBuilding(entity.kind)) attacked = 'under_attack_town';
          else attacked ??= 'under_attack';
        }
      } else if (lastHit !== undefined) {
        hitAt.set(entity.id, lastHit);
      }
      if (canReseed && entity.kind === 'villager' && entity.order.kind === 'gather') {
        const carried = entity.carrying?.amount ?? 0;
        if (carried === 0 || carried >= farmCapacity) {
          pendingReseedTargets.add(entity.order.targetId);
        }
        // v19 (#410): outer farms remember their fallow plot on the returning
        // farmer past corpse expiry, so hold the alert while that memory lives.
        if (entity.fallowFarm) {
          pendingReseedGrounds.add(ground(entity.fallowFarm));
        }
      }
    }
    if (entity.kind !== 'farm') continue;
    if (entity.dead) {
      spentFarms.add(entity.id);
      continue;
    }
    if ((entity.amount ?? 0) > 0) farms.set(entity.id, { ...entity.position });
    else if (entity.buildProgress === undefined) spentFarms.add(entity.id);
    if ((entity.amount ?? 0) > 0 || entity.buildProgress !== undefined) standing.add(ground(entity.position));
  }
  const fallow = new Map<number, { x: number; y: number; since: number }>();
  for (const [id, entry] of watcher.fallow) fallow.set(id, { ...entry });
  for (const [id, at] of watcher.farms) {
    if (!farms.has(id) && !fallow.has(id)) fallow.set(id, { ...at, since: seconds });
  }
  for (const [id, entry] of fallow) {
    // Something took the ground: sown again, and no news.
    if (standing.has(ground(entry))) fallow.delete(id);
    else if ((spentFarms.has(id) && pendingReseedTargets.has(id))
      || pendingReseedGrounds.has(ground(entry))) entry.since = seconds;
    else if (seconds - entry.since >= RESEED_GRACE) {
      cues.push('farm_depleted');
      fallow.delete(id);
    }
  }

  // One sound however many were hit at once; the next one to be hit after a
  // quiet spell gets its own.
  if (watcher.started && attacked) cues.push(attacked);

  if (watcher.started) {
    for (const key of self.researched.slice(watcher.researched)) {
      if (!rulesForPlayer(state, player).technologies[key as TechKey]) continue;
      cues.push(rulesForPlayer(state, player).technologies[key as TechKey]?.grantsAge !== undefined
        ? 'age_up' : 'tech_researched');
    }
    const capped = self.populationCap > 0 && self.population >= self.populationCap;
    if (capped && !watcher.capped) cues.push('pop_capped');
    watcher.capped = capped;
    // #374: a seat can fall while an ally plays on, and the end of a team
    // match is a team result. Both are read from the roster, never guessed.
    const outcome = matchOutcome(state, player);
    // A final tick can eliminate the viewer too. Only the result sounds
    // then (nothing for a draw), not a second seat-level defeat.
    if (!outcome && !watcher.defeated && armySeat(state, player)?.defeated) cues.push('defeat');
    if (outcome && outcome !== 'draw' && !watcher.ended) cues.push(outcome);
  } else {
    watcher.capped = self.populationCap > 0 && self.population >= self.populationCap;
  }

  watcher.hp = hp;
  watcher.farms = farms;
  watcher.fallow = fallow;
  // Rebuilt from what is still standing, so the map does not grow without end.
  watcher.hitAt = hitAt;
  watcher.researched = self.researched.length;
  watcher.defeated = armySeat(state, player)?.defeated === true;
  watcher.ended = matchOver(state);
  watcher.started = true;
  return cues;
}
