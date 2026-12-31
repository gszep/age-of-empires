/**
 * Deterministic fallback AI-v-AI motion baseline. Example:
 * npx tsx tools/motion_audit.mts [--maps arabia,black-forest] [--seeds 1,2,3]
 *   [--ticks 12000] [--out .local/motion-audit]
 * Exit zero means the measurement completed, not that findings are zero.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { exampleAiCommands } from '../src/sim/ai';
import { FALLBACK_RULES } from '../src/sim/data';
import { applyCommand, createGame } from '../src/sim/game';
import {
  MOTION_CLASSES, MOTION_CLASSIFICATION, MOTION_AUDIT_THRESHOLDS,
  motionCounts, motionExamples, runAuditedMatch, type MotionExample,
} from '../src/sim/motion-audit';
import { observe } from '../src/sim/observe';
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
const counts = motionCounts();
const examples = motionExamples() as Record<typeof MOTION_CLASSES[number], (MotionExample & { map: string; seed: number })[]>;
const nonTravelingByActivity: Record<string, number> = {}, endingNontravelByActivity: Record<string, number> = {};
let separationAboveWalkingStep = 0;
const runs = [];
const startedAt = Date.now();
for (const map of maps) for (const seed of seeds) {
  const state = createGame(seed, FALLBACK_RULES, undefined, map);
  const report = runAuditedMatch(state, ticks, state => {
    if (state.tick % 10 !== 0) return;
    for (const player of [1, 2] as const) {
      for (const command of exampleAiCommands(observe(state, player))) applyCommand(state, command);
    }
  });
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
