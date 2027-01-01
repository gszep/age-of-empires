/**
 * Parity bounds for the headless sim sweep: the named thresholds the opening
 * is judged against and the verdict helpers that turn probe measurements into
 * pass/fail, so `sim-sweep.mjs` carries no bare parity literals. Pure — it
 * imports only the shared invariant math from `lib.mjs` and takes every
 * measurement as an argument — so the unit suite covers each bound without
 * booting a match.
 *
 * Sources of truth:
 * - Arabia geometry (#398/#399): owned DE `Arabia.rms` + `includes/*.inc`
 *   (ARABIA_V5, `mapgenVersion: 5`), re-exported as `ARABIA_DE_OPENING_BOUNDS`
 *   and `evaluateArabiaOpeningBounds` so the sweep has one parity import site.
 * - Lumberjack wood parity (#349/#398): offline single-player DE telemetry
 *   probe OEL349Probe.xsdat (181/181, SHA 51fadede…) — 3 Briton villagers
 *   chopping a TC straggler tree from 59s..182s (123s active) made their first
 *   deposit at 93.0s and banked +100.29 wood total.
 * - Zero stacking / solid-resource standoff (#413/#365): co-miner spacing and
 *   pile-perimeter clearance, with the geometry predicates re-exported from
 *   `lib.mjs`.
 */
import {
  ARABIA_DE_OPENING_BOUNDS,
  evaluateArabiaOpeningBounds,
  isSevereUnitOverlap,
  penetratesSolidResource,
} from './lib.mjs';

export {
  ARABIA_DE_OPENING_BOUNDS,
  evaluateArabiaOpeningBounds,
  isSevereUnitOverlap,
  penetratesSolidResource,
};

/** How far inside a solid pile's footprint still counts as standing off it
 * (#413): a unit penetrates when its clearance is deeper than this slack,
 * mirroring the `penetratesSolidResource` default in `lib.mjs`. */
export const STANDOFF_SLACK_TILES = 0.12;

/** Severe stacking threshold fraction (#413/#365): centre distance below
 * `SEVERE_STACK_FRACTION * (r1 + r2)` is bodies stacked, not brushing past. */
export const SEVERE_STACK_FRACTION = 0.5;

/** Consecutive samples a deep overlap must hold before it is settled rather
 * than a passing stride (#413/#365) — used by the gold crowd probe and by the
 * opening soak's overlap streaks alike. */
export const STACK_STREAK_SAMPLES = 3;

/** Shape of the focused multi-miner gold pile stress test (#413): `miners`
 * villagers ordered across an active gold cluster, sampled `samples` times
 * every `ticksPerSample` ticks (600 ticks = 30 game-seconds at the sim's
 * 20 tps), scouting `pilesScouted` piles so one pile stands between walkers
 * and their target. */
export const GOLD_CROWD_PROBE = {
  miners: 6,
  pilesScouted: 7,
  samples: 120,
  ticksPerSample: 5,
  stackStreakSamples: STACK_STREAK_SAMPLES,
};

/** DE telemetry anchors for the lumberjack parity check (#349/#398): the
 * probe's first deposit may land up to `firstBankCeilingSeconds` (the 93.0s
 * anchor plus 12s of scheduling slack) and its bank must reach `woodFloor`
 * over the `activeSeconds` window. */
export const DE_LUMBERJACK_TELEMETRY = {
  villagers: 3,
  startSeconds: 59,
  activeSeconds: 123,
  firstBankSeconds: 93.0,
  firstBankCeilingSeconds: 105,
  woodBanked: 100.29,
  woodFloor: 80,
};

/** The probe banked its first wood within the DE anchor's ceiling (#349/#398). */
export const lumberjackFirstBankOk = firstBankSeconds =>
  Number.isFinite(firstBankSeconds)
  && firstBankSeconds <= DE_LUMBERJACK_TELEMETRY.firstBankCeilingSeconds;

/** The probe banked at least the DE wood floor over its active window. */
export const lumberjackWoodOk = woodBanked =>
  woodBanked >= DE_LUMBERJACK_TELEMETRY.woodFloor;

/** Both halves of the DE lumberjack telemetry parity check (#349/#398). */
export const lumberjackParityOk = ({ firstBankSeconds, woodBanked }) =>
  lumberjackFirstBankOk(firstBankSeconds) && lumberjackWoodOk(woodBanked);

/** Zero samples inside a solid resource footprint (#413). */
export const noSolidPenetration = result => (result?.penetration ?? []).length === 0;

/** Zero sustained <0.5*(r1+r2) co-miner stacks (#413/#365). */
export const noSevereCoMinerStacking = result => (result?.coMinerOverlap ?? []).length === 0;

/** The gold crowd probe holds both the pile standoff and co-miner spacing. */
export const goldCrowdClean = result =>
  noSolidPenetration(result) && noSevereCoMinerStacking(result);
