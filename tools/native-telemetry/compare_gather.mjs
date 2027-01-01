#!/usr/bin/env node
// compare_gather.mjs - comparison of a validated OEL349GatherProbe canary
// stream against OEL simulation samples (issue #349).
//
//   node tools/native-telemetry/compare_gather.mjs [--json] \
//     <gather-canary.xsdat> <oel-gather-samples.json>
//
// The native side is the .xsdat written by OEL349GatherProbe.xs in a
// private single-player canary (validated here with validate_gather.mjs;
// no Steam is touched by this script). The OEL side is the
// 'oel-gather-samples/1' JSON that sim_gather_samples.mts produces from
// the shared TypeScript simulation.
//
// For each activity - gold mining, stone mining, berry foraging and
// lumberjacking - it compares:
//   - banked income per villager-second spent on that activity,
//   - observed carry transitions (deposit drops) and the largest
//     carried load (capacity evidence),
//   - node clearance while targeting (mean, min),
// plus the global minimum pairwise villager distance over frames where
// both villagers are live.
//
// Verdicts are REPORTING thresholds, not parity claims: the native game
// and the OEL simulation legitimately differ in drop-site layout, walk
// distances, engine rounding and gather-task details, so a 'delta' flags
// an interesting magnitude for calibration, never a defect by itself.
// An activity missing on either side is reported as missing-coverage and
// never invented. Exit code 0 means a comparison was produced; 1 means
// an input failed validation and nothing was compared.
//
// Attribution notes:
//   - berry work banks food on both sides (the engine normalizes berry
//     storage 16 to food on deposit; the OEL sim carries normalized
//     'food'), so the berries activity compares against banked food.
//   - OEL deposit drops are attributed to the activity of the carried
//     resource kind; a farmer's food deposit would count as berries, so
//     OEL sample sets for this comparison must contain only the four
//     canary activities (the sampler guarantees that).

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { validateGatherFile } from './validate_gather.mjs';

export const OEL_GATHER_FORMAT = 'oel-gather-samples/1';
export const ACTIVITIES = ['gold', 'stone', 'berries', 'wood'];
const BANKED_KIND_FOR_ACTIVITY = { gold: 'gold', stone: 'stone', wood: 'wood', berries: 'food' };
const OEL_NODE_FOR_ACTIVITY = { gold: 'gold', stone: 'stone', wood: 'tree', berries: 'berries' };

/** Reporting thresholds; documented above, not parity claims. */
export const TOLERANCES = {
  bankedPerVillagerSecond: { relative: 0.25, absolute: 0.05 },
  deposits: { relative: 0.5, absolute: 2 },
  maxHeld: { relative: 0.25, absolute: 2 },
  clearanceMean: { relative: 0.25, absolute: 0.5 },
  minPairwiseDistance: { relative: 0.25, absolute: 0.5 },
};

function round3(value) {
  return Math.round(value * 1000) / 1000;
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

/** Parse and shape-check the OEL samples JSON. */
export function parseOelGatherSamples(input) {
  const errors = [];
  let parsed = input;
  if (typeof input === 'string') {
    try {
      parsed = JSON.parse(input);
    } catch (error) {
      return { ok: false, errors: [`OEL samples JSON is not parseable: ${error.message}`], samples: null };
    }
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { ok: false, errors: ['OEL samples must be a JSON object'], samples: null };
  }
  if (parsed.format !== OEL_GATHER_FORMAT) {
    errors.push(`OEL samples format must be ${OEL_GATHER_FORMAT}, got ${String(parsed.format)}`);
  }
  if (!Array.isArray(parsed.samples) || parsed.samples.length < 2) {
    errors.push('OEL samples must hold a samples array with at least two samples');
  }
  if (errors.length > 0) {
    return { ok: false, errors, samples: null };
  }
  for (const [index, sample] of parsed.samples.entries()) {
    const where = `sample ${index}`;
    if (!isFiniteNumber(sample.seq) || !isFiniteNumber(sample.second)) {
      errors.push(`${where}: seq and second must be numbers`);
    }
    for (const kind of ['food', 'wood', 'gold', 'stone']) {
      if (!isFiniteNumber(sample.banked?.[kind]) || sample.banked[kind] < 0) {
        errors.push(`${where}: banked.${kind} must be a non-negative number`);
      }
    }
    if (!Array.isArray(sample.villagers)) {
      errors.push(`${where}: villagers must be an array`);
    } else {
      for (const [vIndex, villager] of sample.villagers.entries()) {
        const vWhere = `${where} villager ${vIndex}`;
        if (!isFiniteNumber(villager.id)) {
          errors.push(`${vWhere}: id must be a number`);
        }
        if (villager.missing === true) continue;
        if (!isFiniteNumber(villager.x) || !isFiniteNumber(villager.y)) {
          errors.push(`${vWhere}: x and y must be numbers`);
        }
        for (const kind of ['food', 'wood', 'gold', 'stone']) {
          if (!isFiniteNumber(villager.held?.[kind]) || villager.held[kind] < 0) {
            errors.push(`${vWhere}: held.${kind} must be a non-negative number`);
          }
        }
        const target = villager.target;
        if (target !== null && target !== undefined) {
          if (!isFiniteNumber(target.id) || typeof target.node !== 'string'
            || !isFiniteNumber(target.x) || !isFiniteNumber(target.y)) {
            errors.push(`${vWhere}: target must be null or {id, node, x, y}`);
          }
        }
      }
    }
    if (errors.length >= 32) break;
  }
  if (errors.length > 0) {
    return { ok: false, errors, samples: null };
  }
  return { ok: true, errors: [], samples: parsed };
}

/** Fold the native validator summary into per-activity metrics. */
export function nativeActivityMetrics(summary) {
  const activities = {};
  for (const activity of ACTIVITIES) {
    const storage = activity;
    const bankedKind = BANKED_KIND_FOR_ACTIVITY[activity];
    const relevant = summary.actors.filter((actor) => actor.nodeKinds.includes(activity));
    let deposits = 0;
    let maxHeld = 0;
    let clearanceMin = null;
    let clearanceMean = null;
    for (const actor of summary.actors) {
      deposits += actor.deposits[storage] ?? 0;
      maxHeld = Math.max(maxHeld, actor.maxHeld[storage] ?? 0);
    }
    const withClearance = relevant.filter((actor) => actor.meanClearance !== null);
    if (withClearance.length > 0) {
      clearanceMin = Math.min(...withClearance.map((actor) => actor.minClearance));
      clearanceMean = round3(withClearance.reduce((sum, actor) => sum + actor.meanClearance, 0) / withClearance.length);
    }
    const villagerSeconds = summary.villagerSeconds[activity] ?? 0;
    const bankedDelta = summary.banked[bankedKind].delta;
    activities[activity] = {
      villagerSeconds,
      bankedDelta,
      bankedPerVillagerSecond: villagerSeconds > 0 ? summary.bankedPerVillagerSecond[activity] : null,
      deposits,
      maxHeld: round3(maxHeld),
      clearanceMin,
      clearanceMean,
    };
  }
  return {
    secondsSpan: summary.measuredSeconds.span,
    activities,
    minPairwiseDistance: summary.spacing.minPairwiseDistance,
  };
}

/** Compute the same per-activity metrics from OEL simulation samples. */
export function oelActivityMetrics(samples) {
  const first = samples.samples[0];
  const last = samples.samples[samples.samples.length - 1];
  const bankedDelta = {};
  for (const kind of ['food', 'wood', 'gold', 'stone']) {
    bankedDelta[kind] = last.banked[kind] - first.banked[kind];
  }

  const villagerSeconds = Object.fromEntries(ACTIVITIES.map((a) => [a, 0]));
  const deposits = Object.fromEntries(ACTIVITIES.map((a) => [a, 0]));
  const maxHeld = Object.fromEntries(ACTIVITIES.map((a) => [a, 0]));
  const clearance = Object.fromEntries(ACTIVITIES.map((a) => [a, { count: 0, min: Infinity, sum: 0 }]));
  let minPairwiseDistance = Infinity;

  const activityForHeldKind = { gold: 'gold', stone: 'stone', wood: 'wood', food: 'berries' };
  const activityForNode = Object.fromEntries(
    ACTIVITIES.map((a) => [OEL_NODE_FOR_ACTIVITY[a], a]),
  );

  for (const [sIndex, sample] of samples.samples.entries()) {
    const live = [];
    for (const villager of sample.villagers) {
      if (villager.missing === true) continue;
      live.push(villager);
      if (villager.target && activityForNode[villager.target.node] !== undefined) {
        const activity = activityForNode[villager.target.node];
        villagerSeconds[activity] += 1;
        const clearanceEntry = clearance[activity];
        const distance = Math.hypot(villager.x - villager.target.x, villager.y - villager.target.y);
        clearanceEntry.count += 1;
        clearanceEntry.sum += distance;
        if (distance < clearanceEntry.min) clearanceEntry.min = distance;
      }
      const previous = samples.samples[sIndex - 1]
        ?.villagers.find((candidate) => candidate.id === villager.id && candidate.missing !== true);
      for (const [kind, amount] of Object.entries(villager.held)) {
        const activity = activityForHeldKind[kind];
        if (amount > maxHeld[activity]) maxHeld[activity] = amount;
        if (previous && previous.held[kind] - amount >= 0.5) {
          deposits[activity] += 1;
        }
      }
    }
    for (let i = 0; i < live.length; i += 1) {
      for (let j = i + 1; j < live.length; j += 1) {
        const distance = Math.hypot(live[i].x - live[j].x, live[i].y - live[j].y);
        if (distance < minPairwiseDistance) minPairwiseDistance = distance;
      }
    }
  }

  const activities = {};
  for (const activity of ACTIVITIES) {
    const entry = clearance[activity];
    activities[activity] = {
      villagerSeconds: villagerSeconds[activity],
      bankedDelta: round3(bankedDelta[BANKED_KIND_FOR_ACTIVITY[activity]]),
      bankedPerVillagerSecond: villagerSeconds[activity] > 0
        ? round3(bankedDelta[BANKED_KIND_FOR_ACTIVITY[activity]] / villagerSeconds[activity])
        : null,
      deposits: deposits[activity],
      maxHeld: round3(maxHeld[activity]),
      clearanceMin: entry.count > 0 ? round3(entry.min) : null,
      clearanceMean: entry.count > 0 ? round3(entry.sum / entry.count) : null,
    };
  }
  return {
    secondsSpan: last.second - first.second,
    activities,
    minPairwiseDistance: Number.isFinite(minPairwiseDistance) ? round3(minPairwiseDistance) : null,
  };
}

function verdictFor(metric, nativeValue, oelValue) {
  const tolerance = TOLERANCES[metric];
  if (nativeValue === null || oelValue === null || nativeValue === undefined || oelValue === undefined) {
    return { delta: null, verdict: 'missing-coverage' };
  }
  const delta = round3(nativeValue - oelValue);
  const allowed = Math.max(tolerance.absolute, tolerance.relative * Math.abs(oelValue));
  return { delta, verdict: Math.abs(delta) <= allowed ? 'within-tolerance' : 'delta' };
}

/** Compare a validated native summary with parsed OEL samples. */
export function compareGather(nativeSummary, oelSamples) {
  const native = nativeActivityMetrics(nativeSummary);
  const oel = oelActivityMetrics(oelSamples);
  const activities = {};
  for (const activity of ACTIVITIES) {
    const n = native.activities[activity];
    const o = oel.activities[activity];
    const coverage = n.villagerSeconds > 0
      ? (o.villagerSeconds > 0 ? 'both' : 'native-only')
      : (o.villagerSeconds > 0 ? 'oel-only' : 'neither');
    activities[activity] = {
      coverage,
      native: n,
      oel: o,
      metrics: {
        bankedPerVillagerSecond: verdictFor('bankedPerVillagerSecond', n.bankedPerVillagerSecond, o.bankedPerVillagerSecond),
        deposits: verdictFor('deposits', n.deposits, o.deposits),
        maxHeld: verdictFor('maxHeld', n.maxHeld, o.maxHeld),
        clearanceMean: verdictFor('clearanceMean', n.clearanceMean, o.clearanceMean),
      },
    };
  }
  return {
    ok: true,
    tolerances: TOLERANCES,
    native: { secondsSpan: native.secondsSpan, activities: native.activities, minPairwiseDistance: native.minPairwiseDistance },
    oel: { secondsSpan: oel.secondsSpan, activities: oel.activities, minPairwiseDistance: oel.minPairwiseDistance },
    activities,
    spacing: verdictFor('minPairwiseDistance', native.minPairwiseDistance, oel.minPairwiseDistance),
  };
}

function formatHumanReport(report) {
  const lines = [
    'GATHER COMPARISON (reporting thresholds, not parity claims):',
    `  Native span ${report.native.secondsSpan}s vs OEL span ${report.oel.secondsSpan}s; tolerances rate=${Math.round(report.tolerances.bankedPerVillagerSecond.relative * 100)}%+${report.tolerances.bankedPerVillagerSecond.absolute}, deposits=±${report.tolerances.deposits.absolute}, capacity=${Math.round(report.tolerances.maxHeld.relative * 100)}%+${report.tolerances.maxHeld.absolute}, clearance=±${report.tolerances.clearanceMean.absolute}t, spacing=±${report.tolerances.minPairwiseDistance.absolute}t`,
  ];
  for (const [activity, entry] of Object.entries(report.activities)) {
    const n = entry.native;
    const o = entry.oel;
    lines.push(`  ${activity} [${entry.coverage}]:`);
    if (entry.coverage === 'both' || entry.coverage === 'native-only') {
      lines.push(`    native : vs=${n.villagerSeconds} rate=${n.bankedPerVillagerSecond}/vs deposits=${n.deposits} capacity=${n.maxHeld} clearance=${n.clearanceMin}/${n.clearanceMean}`);
    }
    if (entry.coverage === 'both' || entry.coverage === 'oel-only') {
      lines.push(`    oel    : vs=${o.villagerSeconds} rate=${o.bankedPerVillagerSecond}/vs deposits=${o.deposits} capacity=${o.maxHeld} clearance=${o.clearanceMin}/${o.clearanceMean}`);
    }
    if (entry.coverage === 'both') {
      for (const [metric, result] of Object.entries(entry.metrics)) {
        lines.push(`    ${metric.padEnd(24)} delta=${result.delta} ${result.verdict}`);
      }
    }
  }
  lines.push(`  spacing: native min ${report.native.minPairwiseDistance}t vs oel min ${report.oel.minPairwiseDistance}t -> delta=${report.spacing.delta} ${report.spacing.verdict}`);
  return lines.join('\n');
}

function main(argv) {
  const jsonMode = argv.includes('--json');
  const positional = argv.filter((arg) => arg !== '--json');
  if (positional.length !== 2 || argv.includes('--help') || argv.includes('-h')) {
    console.error('Usage: node tools/native-telemetry/compare_gather.mjs [--json] <gather-canary.xsdat> <oel-gather-samples.json>');
    process.exit(2);
  }
  const [canaryPath, oelPath] = positional;
  const canary = validateGatherFile(canaryPath);
  if (!canary.ok) {
    console.error(`gather canary is not a valid complete stream: ${canaryPath}`);
    for (const error of canary.errors) console.error(`  - ${error}`);
    process.exit(1);
  }
  const oel = parseOelGatherSamples(readFileSync(oelPath, 'utf8'));
  if (!oel.ok) {
    console.error(`OEL samples are not valid: ${oelPath}`);
    for (const error of oel.errors) console.error(`  - ${error}`);
    process.exit(1);
  }
  const report = compareGather(canary.summary, oel.samples);
  if (jsonMode) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatHumanReport(report));
  }
  process.exit(0);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2));
}
