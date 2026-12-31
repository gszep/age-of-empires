/**
 * Deterministic fallback AI-v-AI motion baseline. Example:
 * npx tsx tools/motion_audit.mts [--maps arabia,black-forest] [--seeds 1,2,3]
 *   [--ticks 12000] [--out .local/motion-audit] [--episodes]
 * Exit zero means the measurement completed, not that findings are zero.
 *
 * --episodes replaces the class audit with a traveling-episode report: maximal
 * runs of consecutive end-of-tick traveling activities (moving/carrying) that
 * begin and end in a non-traveling activity, histogrammed by duration and cause.
 * It sets the locomotion/separation/teleport observers itself, so it cannot run
 * inside the same process as the MotionAuditor classes; same inputs, same loop.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { exampleAiCommands } from '../src/sim/ai';
import { FALLBACK_RULES, isUnit } from '../src/sim/data';
import {
  applyCommand, createGame, setLocomotionObserver, setUnitTeleportObserver, stepGame,
} from '../src/sim/game';
import {
  MOTION_CLASSES, MOTION_CLASSIFICATION, MOTION_AUDIT_THRESHOLDS,
  motionCounts, motionExamples, runAuditedMatch, type MotionExample,
} from '../src/sim/motion-audit';
import { distance, setSeparationObserver, type SeparationDisplacement } from '../src/sim/nav';
import { matchOver } from '../src/sim/regicide';
import { observe } from '../src/sim/observe';
import type { Activity, Entity, GameState } from '../src/sim/types';
import { MATCH_FORMAT_VERSION } from '../src/protocol/types';

const argv = process.argv.slice(2);
const value = (key: string, fallback: string) => {
  const at = argv.indexOf(`--${key}`);
  if (at < 0) return fallback;
  if (!argv[at + 1] || argv[at + 1].startsWith('--')) throw new Error(`Missing --${key} value`);
  return argv[at + 1];
};
const maps = value('maps', 'arabia,black-forest').split(',');
const seeds = value('seeds', '1,2,3').split(',').map(Number);
const ticks = Number(value('ticks', '12000'));
if (!Number.isSafeInteger(ticks) || ticks <= 0) throw new Error('Invalid --ticks');
if (!seeds.length || seeds.some(seed => !Number.isSafeInteger(seed) || seed <= 0)) throw new Error('Invalid --seeds');
if (maps.some(map => !['arabia', 'black-forest'].includes(map))) throw new Error('Unsupported --maps');

const beforeStep = (state: GameState) => {
  if (state.tick % 10 !== 0) return;
  for (const player of [1, 2] as const) {
    for (const command of exampleAiCommands(observe(state, player))) applyCommand(state, command);
  }
};

if (argv.includes('--episodes')) {
  // #378 experiment. Cause taxonomy: 'ordered move' = at least one engine
  // locomotion step during the episode (an order/task walked the unit);
  // 'separation' = no locomotion, at least one separation step (moved only by
  // the v16 steering/nudge path, including the settling walk flip); 'other' =
  // neither (teleport-only, or an activity flip with no recorded steps).
  // Only count actual displacements on traveling ticks, not a zero-length
  // attempt or a step belonging to the next (non-traveling) activity.
  const traveling = (activity: Activity) => activity === 'moving' || activity === 'carrying';
  interface EpisodeSteps { locomotion: number; separation: number; teleport: number }
  interface Episode {
    unitId: number; kind: string; owner: number; startTick: number; endTick: number;
    priorActivity: Activity | undefined; postActivity: Activity | undefined;
    orders: Partial<Record<string, number>>; steps: EpisodeSteps;
    firstActivity: Activity; droppedLoad: boolean;
  }
  type Cause = 'ordered move' | 'separation' | 'other';
  const causeOf = (steps: EpisodeSteps): Cause =>
    steps.locomotion > 0 ? 'ordered move' : steps.separation > 0 && !steps.teleport ? 'separation' : 'other';
  const emptySteps = (): EpisodeSteps => ({ locomotion: 0, separation: 0, teleport: 0 });

  /** Same run loop as runAuditedMatch, with the raw observers captured per tick. */
  const travelEpisodes = (state: GameState, ticks: number): Episode[] => {
    const open = new Map<number, Episode>();
    const closed: Episode[] = [];
    const lastActivity = new Map<number, Activity>();
    const loaded = new Set<number>();
    const tickSteps = new Map<number, EpisodeSteps>();
    const count = (key: keyof EpisodeSteps) => (s: Readonly<GameState>, { entityId, from, to }: SeparationDisplacement) => {
      if (s !== state) return;
      if (key !== 'teleport' && distance(from, to) <= MOTION_AUDIT_THRESHOLDS.epsilon) return;
      const steps = tickSteps.get(entityId) ?? emptySteps();
      steps[key]++; tickSteps.set(entityId, steps);
    };
    const restoreLocomotion = setLocomotionObserver(count('locomotion'));
    const restoreSeparation = setSeparationObserver(count('separation'));
    const restoreTeleport = setUnitTeleportObserver(count('teleport'));
    try {
      while (state.tick < ticks && !matchOver(state)) {
        tickSteps.clear();
        beforeStep(state);
        if (matchOver(state)) break;
        const tick = state.tick;
        stepGame(state);
        if (state.tick <= tick) throw new Error(`Simulation did not advance from tick ${tick}`);
        const alive = new Map<number, Entity>();
        for (const entity of state.entities) if (!entity.dead && isUnit(entity.kind)) alive.set(entity.id, entity);
        const addSteps = (episode: Episode, id: number) => {
          const steps = tickSteps.get(id);
          if (!steps) return;
          episode.steps.locomotion += steps.locomotion;
          episode.steps.separation += steps.separation;
          episode.steps.teleport += steps.teleport;
        };
        for (const [id, entity] of alive) {
          const activity = entity.activity;
          const episode = open.get(id);
          if (traveling(activity)) {
            const current: Episode = episode ?? {
              unitId: id, kind: entity.kind, owner: entity.owner, startTick: tick, endTick: tick,
              priorActivity: lastActivity.get(id), postActivity: undefined,
              firstActivity: activity, droppedLoad: loaded.has(id) && !entity.carrying,
              orders: {}, steps: emptySteps(),
            };
            open.set(id, current);
            current.endTick = tick;
            current.orders[entity.order.kind] = (current.orders[entity.order.kind] ?? 0) + 1;
            addSteps(current, id);
          } else {
            if (episode) {
              episode.postActivity = activity;
              open.delete(id);
              closed.push(episode);
            }
            lastActivity.set(id, activity);
            if (entity.carrying) loaded.add(id); else loaded.delete(id);
          }
        }
        for (const [id, episode] of open) if (!alive.has(id)) {
          open.delete(id);
          closed.push(episode);
        }
        // Mirror MotionAuditor: per-unit tracking does not survive disappearance.
        for (const id of lastActivity.keys()) if (!alive.has(id)) {
          lastActivity.delete(id);
          loaded.delete(id);
        }
      }
    } finally {
      setLocomotionObserver(restoreLocomotion);
      setSeparationObserver(restoreSeparation);
      setUnitTeleportObserver(restoreTeleport);
    }
    return closed.concat([...open.values()]);
  };

  const runs = [];
  const included: (Episode & { map: string; seed: number; duration: number; cause: Cause })[] = [];
  const causes: Cause[] = ['ordered move', 'separation', 'other'];
  let excludedNoStart = 0, excludedNoEnd = 0;
  const startedAt = Date.now();
  for (const map of maps) for (const seed of seeds) {
    const state = createGame(seed, FALLBACK_RULES, undefined, map);
    const all = travelEpisodes(state, ticks);
    const runIncluded = [];
    for (const episode of all) {
      const beginsNonTraveling = episode.priorActivity !== undefined && !traveling(episode.priorActivity);
      const endsNonTraveling = episode.postActivity !== undefined && !traveling(episode.postActivity);
      if (!beginsNonTraveling) { excludedNoStart++; continue; }
      if (!endsNonTraveling) { excludedNoEnd++; continue; }
      const record = { ...episode, map, seed, duration: episode.endTick - episode.startTick + 1, cause: causeOf(episode.steps) };
      runIncluded.push(record);
      included.push(record);
    }
    runs.push({ map, seed, ticks: state.tick, endedEarly: state.tick < ticks, winner: state.winner,
      episodes: runIncluded.length,
      byCause: Object.fromEntries(causes.map(cause =>
        [cause, runIncluded.filter(e => e.cause === cause).length])) });
    console.log(`${map} seed ${seed}: tick ${state.tick}; ${runIncluded.length} traveling episodes`);
  }
  const histogram: Record<Cause, Record<number, number>> = { 'ordered move': {}, separation: {}, other: {} };
  for (const episode of included) histogram[episode.cause][episode.duration] =
    (histogram[episode.cause][episode.duration] ?? 0) + 1;
  const short = included.filter(episode => episode.duration < 6)
    .sort((a, b) => a.duration - b.duration || a.seed - b.seed || a.startTick - b.startTick || a.unitId - b.unitId);
  const report = {
    episodeReportVersion: 1, matchFormat: MATCH_FORMAT_VERSION,
    args: { maps, seeds, ticks, aiInterval: 10, rules: 'FALLBACK_RULES', ai: 'exampleAiCommands via observe for both players' },
    definition: {
      episode: 'maximal run of consecutive end-of-tick moving/carrying activities for one unit; tick labels are pre-step',
      included: 'episodes whose immediately preceding and following observed activities are both non-traveling',
      cause: { 'ordered move': '>=1 locomotion step during the episode',
        separation: 'no locomotion or teleport, >=1 separation step',
        other: 'no locomotion and either a teleport or no separation step' },
      stepsWindow: 'traveling ticks only; ignore motion <= audit epsilon, count all teleport events',
      droppedLoad: 'carrying before the first traveling tick but not after it',
      shortTickLimit: 6, shortSeconds: '0.3 game seconds (TICK_SECONDS = 0.05)',
    },
    totals: { episodes: included.length,
      byCause: Object.fromEntries((Object.keys(histogram) as Cause[]).map(cause =>
        [cause, included.filter(e => e.cause === cause).length])),
      excludedEpisodes: { noNonTravelingStart: excludedNoStart, noNonTravelingEnd: excludedNoEnd },
      shorterThan6Ticks: short.length },
    histogram, runs, shortEpisodes: short,
  };
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const out = path.resolve(root, value('out', '.local/motion-audit'));
  mkdirSync(out, { recursive: true });
  writeFileSync(path.join(out, 'travel-episodes.json'), `${JSON.stringify(report, null, 2)}\n`);
  console.log(`Wrote ${out}/travel-episodes.json; ${short.length} episodes shorter than 6 ticks; `
    + `runtime ${((Date.now() - startedAt) / 1000).toFixed(1)}s`);
  process.exit(0);
}

const counts = motionCounts();
const examples = motionExamples() as Record<typeof MOTION_CLASSES[number], (MotionExample & { map: string; seed: number })[]>;
const nonTravelingByActivity: Record<string, number> = {}, endingNontravelByActivity: Record<string, number> = {};
let separationAboveWalkingStep = 0;
const runs = [];
const startedAt = Date.now();
for (const map of maps) for (const seed of seeds) {
  const state = createGame(seed, FALLBACK_RULES, undefined, map);
  const report = runAuditedMatch(state, ticks, beforeStep);
  for (const cls of MOTION_CLASSES) {
    counts[cls] += report.counts[cls];
    for (const example of report.examples[cls]) if (examples[cls].length < 5) examples[cls].push({ map, seed, ...example });
  }
  for (const [activity, count] of Object.entries(report.nonTravelingByActivity)) nonTravelingByActivity[activity] = (nonTravelingByActivity[activity] ?? 0) + count;
  for (const [activity, count] of Object.entries(report.endingNontravelByActivity)) endingNontravelByActivity[activity] = (endingNontravelByActivity[activity] ?? 0) + count;
  separationAboveWalkingStep += report.separationAboveWalkingStep;
  runs.push({ map, seed, ticks: state.tick, endedEarly: state.tick < ticks,
    winner: state.winner, ...report });
  console.log(`${map} seed ${seed}: tick ${state.tick}; ${JSON.stringify(report.counts)}`);
}
const report = {
  auditVersion: 2, matchFormat: MATCH_FORMAT_VERSION,
  args: { maps, seeds, ticks, aiInterval: 10, rules: 'FALLBACK_RULES', ai: 'exampleAiCommands via observe for both players' },
  thresholds: MOTION_AUDIT_THRESHOLDS, classification: MOTION_CLASSIFICATION,
  counts, separationAboveWalkingStep, nonTravelingByActivity, endingNontravelByActivity, examples, runs,
  totals: { runs: runs.length, ticksObserved: runs.reduce((n, r) => n + r.observedTicks, 0),
    unitsObserved: runs.reduce((n, r) => n + r.observedUnits, 0) },
};
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.resolve(root, value('out', '.local/motion-audit'));
mkdirSync(out, { recursive: true });
writeFileSync(path.join(out, 'motion-audit.json'), `${JSON.stringify(report, null, 2)}\n`);
console.log(`Wrote ${out}/motion-audit.json; runtime ${((Date.now() - startedAt) / 1000).toFixed(1)}s`);
