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
import {
  ACTIVE_DISPLACEMENT_MAX,
  GAIN_DELTA_MIN,
  summarizeDistribution,
  validateGatherFile,
} from './validate_gather.mjs';

export const OEL_GATHER_FORMAT = 'oel-gather-samples/1';
export const ACTIVITIES = ['gold', 'stone', 'berries', 'wood'];
const BANKED_KIND_FOR_ACTIVITY = { gold: 'gold', stone: 'stone', wood: 'wood', berries: 'food' };
const OEL_NODE_FOR_ACTIVITY = { gold: 'gold', stone: 'stone', wood: 'tree', berries: 'berries' };
const OEL_HELD_KIND_FOR_ACTIVITY = { gold: 'gold', stone: 'stone', wood: 'wood', berries: 'food' };

/** Reporting thresholds; documented above, not parity claims. */
export const TOLERANCES = {
  bankedPerVillagerSecond: { relative: 0.25, absolute: 0.05 },
  deposits: { relative: 0.5, absolute: 2 },
  maxHeld: { relative: 0.25, absolute: 2 },
  clearanceMean: { relative: 0.25, absolute: 0.5 },
  minPairwiseDistance: { relative: 0.25, absolute: 0.5 },
  activeClearanceMin: { relative: 0.15, absolute: 0.1 },
  activeClearanceMean: { relative: 0.2, absolute: 0.15 },
  sameNodeWorkingMin: { relative: 0.25, absolute: 0.12 },
  differentNodeWorkingMin: { relative: 0.25, absolute: 0.5 },
  movingSpacingMin: { relative: 0.25, absolute: 0.1 },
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
    subgroups: summary.subgroups ?? null,
  };
}

/** Compute the same per-activity metrics and #427 subgroups from OEL simulation samples. */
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

  const subgroupBuckets = Object.fromEntries(
    ACTIVITIES.map((activity) => [activity, {
      allTargetedClearance: [],
      activeWorkingClearance: [],
      gainingWorkingClearance: [],
      sameNodeWorkingSpacing: [],
      sameNodeGainingSpacing: [],
      differentNodeWorkingSpacing: [],
      differentNodeGainingSpacing: [],
    }]),
  );
  const pairwiseBuckets = {
    allLive: [],
    moving: [],
    sameNodeWorking: [],
    sameNodeGaining: [],
    differentNodeWorking: [],
    differentNodeGaining: [],
  };

  for (const [sIndex, sample] of samples.samples.entries()) {
    const prevSample = sIndex > 0 ? samples.samples[sIndex - 1] : null;
    const dt = prevSample ? sample.second - prevSample.second : null;
    const prevById = new Map();
    if (prevSample) {
      for (const candidate of prevSample.villagers) {
        if (candidate.missing !== true) prevById.set(candidate.id, candidate);
      }
    }
    const live = [];
    for (const villager of sample.villagers) {
      if (villager.missing === true) continue;
      const previous = prevById.get(villager.id) ?? null;
      const disp = previous ? Math.hypot(villager.x - previous.x, villager.y - previous.y) : null;
      const activity = villager.target && activityForNode[villager.target.node] !== undefined
        ? activityForNode[villager.target.node]
        : null;
      const prevActivity = previous?.target && activityForNode[previous.target.node] !== undefined
        ? activityForNode[previous.target.node]
        : null;
      let stationaryWorking = false;
      let gainingWorking = false;
      if (activity !== null) {
        villagerSeconds[activity] += 1;
        const clearanceEntry = clearance[activity];
        const distance = Math.hypot(villager.x - villager.target.x, villager.y - villager.target.y);
        clearanceEntry.count += 1;
        clearanceEntry.sum += distance;
        if (distance < clearanceEntry.min) clearanceEntry.min = distance;
        const heldKey = OEL_HELD_KIND_FOR_ACTIVITY[activity];
        stationaryWorking = dt === 1 && disp !== null && disp <= ACTIVE_DISPLACEMENT_MAX;
        gainingWorking = dt === 1 && previous !== null && prevActivity === activity
          && previous.target?.id === villager.target.id
          && (villager.held[heldKey] - previous.held[heldKey] > GAIN_DELTA_MIN);
        const b = subgroupBuckets[activity];
        b.allTargetedClearance.push(distance);
        if (stationaryWorking) b.activeWorkingClearance.push(distance);
        if (gainingWorking) b.gainingWorkingClearance.push(distance);
      }
      for (const [kind, amount] of Object.entries(villager.held)) {
        const heldActivity = activityForHeldKind[kind];
        if (amount > maxHeld[heldActivity]) maxHeld[heldActivity] = amount;
        if (previous && previous.held[kind] - amount >= 0.5) {
          deposits[heldActivity] += 1;
        }
      }
      live.push({ villager, disp, activity, stationaryWorking, gainingWorking });
    }
    for (let i = 0; i < live.length; i += 1) {
      for (let j = i + 1; j < live.length; j += 1) {
        const a = live[i];
        const b = live[j];
        const distance = Math.hypot(a.villager.x - b.villager.x, a.villager.y - b.villager.y);
        if (distance < minPairwiseDistance) minPairwiseDistance = distance;
        pairwiseBuckets.allLive.push(distance);
        if ((a.disp !== null && a.disp > ACTIVE_DISPLACEMENT_MAX)
            || (b.disp !== null && b.disp > ACTIVE_DISPLACEMENT_MAX)) {
          pairwiseBuckets.moving.push(distance);
        }
        if (a.stationaryWorking && b.stationaryWorking) {
          if (a.villager.target.id === b.villager.target.id) {
            pairwiseBuckets.sameNodeWorking.push(distance);
            subgroupBuckets[a.activity].sameNodeWorkingSpacing.push(distance);
          } else {
            pairwiseBuckets.differentNodeWorking.push(distance);
            if (a.activity === b.activity) {
              subgroupBuckets[a.activity].differentNodeWorkingSpacing.push(distance);
            }
          }
        }
        if (a.gainingWorking && b.gainingWorking) {
          if (a.villager.target.id === b.villager.target.id) {
            pairwiseBuckets.sameNodeGaining.push(distance);
            subgroupBuckets[a.activity].sameNodeGainingSpacing.push(distance);
          } else {
            pairwiseBuckets.differentNodeGaining.push(distance);
            if (a.activity === b.activity) {
              subgroupBuckets[a.activity].differentNodeGainingSpacing.push(distance);
            }
          }
        }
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

  const subgroups = {
    displacementThresholdTiles: ACTIVE_DISPLACEMENT_MAX,
    gainDeltaMin: GAIN_DELTA_MIN,
    activities: Object.fromEntries(
      ACTIVITIES.map((activity) => {
        const b = subgroupBuckets[activity];
        return [activity, {
          allTargetedClearance: summarizeDistribution(b.allTargetedClearance),
          activeWorkingClearance: summarizeDistribution(b.activeWorkingClearance),
          gainingWorkingClearance: summarizeDistribution(b.gainingWorkingClearance),
          sameNodeWorkingSpacing: summarizeDistribution(b.sameNodeWorkingSpacing, { under040Count: 0.4 }),
          sameNodeGainingSpacing: summarizeDistribution(b.sameNodeGainingSpacing, { under040Count: 0.4 }),
          differentNodeWorkingSpacing: summarizeDistribution(b.differentNodeWorkingSpacing),
          differentNodeGainingSpacing: summarizeDistribution(b.differentNodeGainingSpacing),
        }];
      }),
    ),
    pairwise: {
      allLive: summarizeDistribution(pairwiseBuckets.allLive, { under028Count: 0.28 }),
      moving: summarizeDistribution(pairwiseBuckets.moving, { under028Count: 0.28 }),
      sameNodeWorking: summarizeDistribution(pairwiseBuckets.sameNodeWorking, { under040Count: 0.4 }),
      sameNodeGaining: summarizeDistribution(pairwiseBuckets.sameNodeGaining, { under040Count: 0.4 }),
      differentNodeWorking: summarizeDistribution(pairwiseBuckets.differentNodeWorking),
      differentNodeGaining: summarizeDistribution(pairwiseBuckets.differentNodeGaining),
    },
  };

  return {
    secondsSpan: last.second - first.second,
    activities,
    minPairwiseDistance: Number.isFinite(minPairwiseDistance) ? round3(minPairwiseDistance) : null,
    subgroups,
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
    const nSub = native.subgroups?.activities?.[activity] ?? null;
    const oSub = oel.subgroups?.activities?.[activity] ?? null;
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
      subgroups: {
        native: nSub,
        oel: oSub,
        metrics: {
          activeClearanceMin: verdictFor('activeClearanceMin', nSub?.activeWorkingClearance?.min ?? null, oSub?.activeWorkingClearance?.min ?? null),
          activeClearanceMean: verdictFor('activeClearanceMean', nSub?.activeWorkingClearance?.mean ?? null, oSub?.activeWorkingClearance?.mean ?? null),
          gainingClearanceMin: verdictFor('activeClearanceMin', nSub?.gainingWorkingClearance?.min ?? null, oSub?.gainingWorkingClearance?.min ?? null),
          sameNodeWorkingMin: verdictFor('sameNodeWorkingMin', nSub?.sameNodeWorkingSpacing?.min ?? null, oSub?.sameNodeWorkingSpacing?.min ?? null),
          sameNodeGainingMin: verdictFor('sameNodeWorkingMin', nSub?.sameNodeGainingSpacing?.min ?? null, oSub?.sameNodeGainingSpacing?.min ?? null),
          differentNodeWorkingMin: verdictFor('differentNodeWorkingMin', nSub?.differentNodeWorkingSpacing?.min ?? null, oSub?.differentNodeWorkingSpacing?.min ?? null),
        },
      },
    };
  }
  const nPair = native.subgroups?.pairwise ?? null;
  const oPair = oel.subgroups?.pairwise ?? null;
  const pairwiseSubgroups = {
    native: nPair,
    oel: oPair,
    metrics: {
      movingMin: verdictFor('movingSpacingMin', nPair?.moving?.min ?? null, oPair?.moving?.min ?? null),
      sameNodeWorkingMin: verdictFor('sameNodeWorkingMin', nPair?.sameNodeWorking?.min ?? null, oPair?.sameNodeWorking?.min ?? null),
      sameNodeGainingMin: verdictFor('sameNodeWorkingMin', nPair?.sameNodeGaining?.min ?? null, oPair?.sameNodeGaining?.min ?? null),
      differentNodeWorkingMin: verdictFor('differentNodeWorkingMin', nPair?.differentNodeWorking?.min ?? null, oPair?.differentNodeWorking?.min ?? null),
    },
  };
  return {
    ok: true,
    tolerances: TOLERANCES,
    native: {
      secondsSpan: native.secondsSpan,
      activities: native.activities,
      minPairwiseDistance: native.minPairwiseDistance,
      subgroups: native.subgroups,
    },
    oel: {
      secondsSpan: oel.secondsSpan,
      activities: oel.activities,
      minPairwiseDistance: oel.minPairwiseDistance,
      subgroups: oel.subgroups,
    },
    activities,
    spacing: verdictFor('minPairwiseDistance', native.minPairwiseDistance, oel.minPairwiseDistance),
    pairwiseSubgroups,
  };
}

function fmtStat(dist) {
  if (!dist || dist.count === 0) return 'n=0';
  return `n=${dist.count} min=${dist.min} p50=${dist.p50} mean=${dist.mean}`;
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
      const nSub = entry.subgroups?.native;
      const oSub = entry.subgroups?.oel;
      if (nSub && oSub) {
        lines.push(`    #427 active clearance  : DE(${fmtStat(nSub.activeWorkingClearance)}) vs OEL(${fmtStat(oSub.activeWorkingClearance)}) -> minDelta=${entry.subgroups.metrics.activeClearanceMin.delta} ${entry.subgroups.metrics.activeClearanceMin.verdict}`);
        lines.push(`    #427 gaining clearance : DE(${fmtStat(nSub.gainingWorkingClearance)}) vs OEL(${fmtStat(oSub.gainingWorkingClearance)}) -> minDelta=${entry.subgroups.metrics.gainingClearanceMin.delta} ${entry.subgroups.metrics.gainingClearanceMin.verdict}`);
        lines.push(`    #427 same-node spacing : DE(${fmtStat(nSub.sameNodeWorkingSpacing)}) vs OEL(${fmtStat(oSub.sameNodeWorkingSpacing)}) -> minDelta=${entry.subgroups.metrics.sameNodeWorkingMin.delta} ${entry.subgroups.metrics.sameNodeWorkingMin.verdict}`);
      }
    }
  }
  lines.push(`  spacing: native min ${report.native.minPairwiseDistance}t vs oel min ${report.oel.minPairwiseDistance}t -> delta=${report.spacing.delta} ${report.spacing.verdict}`);
  const ps = report.pairwiseSubgroups;
  if (ps?.native && ps?.oel) {
    lines.push('  #427 Pairwise Spacing Subgroups:');
    lines.push(`    moving pairs          : DE(${fmtStat(ps.native.moving)}, <0.28t:${ps.native.moving.under028Count}) vs OEL(${fmtStat(ps.oel.moving)}, <0.28t:${ps.oel.moving.under028Count}) -> delta=${ps.metrics.movingMin.delta} ${ps.metrics.movingMin.verdict}`);
    lines.push(`    same-node working     : DE(${fmtStat(ps.native.sameNodeWorking)}) vs OEL(${fmtStat(ps.oel.sameNodeWorking)}) -> delta=${ps.metrics.sameNodeWorkingMin.delta} ${ps.metrics.sameNodeWorkingMin.verdict}`);
    lines.push(`    same-node gaining     : DE(${fmtStat(ps.native.sameNodeGaining)}) vs OEL(${fmtStat(ps.oel.sameNodeGaining)}) -> delta=${ps.metrics.sameNodeGainingMin.delta} ${ps.metrics.sameNodeGainingMin.verdict}`);
    lines.push(`    different-node working: DE(${fmtStat(ps.native.differentNodeWorking)}) vs OEL(${fmtStat(ps.oel.differentNodeWorking)}) -> delta=${ps.metrics.differentNodeWorkingMin.delta} ${ps.metrics.differentNodeWorkingMin.verdict}`);
  }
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
