#!/usr/bin/env node
// compare_collision.mjs - comparison of a validated OEL439CollisionProbe.xs
// (.xsdat) stream against OEL simulation separation samples (issue #439).
//
//   node tools/native-telemetry/compare_collision.mjs [--json] \
//     <OEL439CollisionProbe.xsdat> <oel-collision-samples.json>
//
// Compares real AoE2:DE vs OEL pairwise unit spacing across the three #439
// regimes:
//   (a) 4-6 villagers constructing the same building foundation (stationary & all);
//   (b) moving units passing stationary villagers and Gaia/claimed sheep (close <= 2t);
//   (c) gathered villagers working the same resource pile (stationary & all).

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  BUILDER_OBJECT_IDS,
  MOVING_DISP_MIN,
  PASSAGE_WINDOW_TILES,
  STATIONARY_DISP_MAX,
  validateCollisionFile,
} from './validate_collision.mjs';
import { activityForObjectId, summarizeDistribution } from './validate_gather.mjs';

export const OEL_COLLISION_FORMAT = 'oel-collision-samples/1';

export const COLLISION_TOLERANCES = {
  buildersSameFoundationStationaryMin: { relative: 0.25, absolute: 0.1 },
  buildersSameFoundationAllMin: { relative: 0.25, absolute: 0.1 },
  moverVsStationaryVillagerCloseMin: { relative: 0.25, absolute: 0.1 },
  moverVsSheepCloseMin: { relative: 0.25, absolute: 0.12 },
  sameResourcePileStationaryMin: { relative: 0.25, absolute: 0.1 },
  allLivePairsMin: { relative: 0.25, absolute: 0.1 },
};

function round3(value) {
  return Math.round(value * 1000) / 1000;
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

/** Parse and shape-check an 'oel-collision-samples/1' JSON document. */
export function parseOelCollisionSamples(input) {
  const errors = [];
  let parsed = input;
  if (typeof input === 'string') {
    try {
      parsed = JSON.parse(input);
    } catch (error) {
      return { ok: false, errors: [`OEL collision samples JSON is not parseable: ${error.message}`], samples: null };
    }
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { ok: false, errors: ['OEL collision samples must be a JSON object'], samples: null };
  }
  if (parsed.format !== OEL_COLLISION_FORMAT) {
    errors.push(`OEL collision samples format must be ${OEL_COLLISION_FORMAT}, got ${String(parsed.format)}`);
  }
  if (!Array.isArray(parsed.samples) || parsed.samples.length < 2) {
    errors.push('OEL collision samples must hold a samples array with at least two samples');
  }
  if (errors.length > 0) return { ok: false, errors, samples: null };

  for (const [index, sample] of parsed.samples.entries()) {
    const where = `sample ${index}`;
    if (!isFiniteNumber(sample.seq) || !isFiniteNumber(sample.second)) {
      errors.push(`${where}: seq and second must be numbers`);
    }
    if (!Array.isArray(sample.actors) || sample.actors.length < 2) {
      errors.push(`${where}: actors must be an array of at least 2 entries`);
    } else {
      for (const [aIndex, actor] of sample.actors.entries()) {
        const aWhere = `${where} actor ${aIndex}`;
        if (!isFiniteNumber(actor.id)) errors.push(`${aWhere}: id must be a number`);
        if (actor.role !== 'villager' && actor.role !== 'mover' && actor.role !== 'sheep') {
          errors.push(`${aWhere}: role must be villager|mover|sheep`);
        }
        if (actor.missing === true) continue;
        if (!isFiniteNumber(actor.x) || !isFiniteNumber(actor.y)) {
          errors.push(`${aWhere}: x and y must be numbers`);
        }
      }
    }
    if (errors.length >= 32) break;
  }
  if (errors.length > 0) return { ok: false, errors, samples: null };
  return { ok: true, errors: [], samples: parsed };
}

/** Compute the exact same #439 regime summary on OEL collision samples. */
export function oelCollisionMetrics(doc) {
  const frames = doc.samples;
  const first = frames[0];
  const last = frames[frames.length - 1];

  let foundationFrames = 0;
  let foundationGrowingFrames = 0;
  let foundationMinHp = Infinity;
  let foundationMaxHp = -Infinity;
  let maxConcurrentBuilders = 0;
  let maxConcurrentSameNodeGatherers = 0;

  const buckets = {
    sameFoundationBuildersAll: [],
    sameFoundationBuildersStationary: [],
    builderToFoundationClearance: [],
    moverVsStationaryVillagerAll: [],
    moverVsStationaryVillagerClose: [],
    moverVsSheepAll: [],
    moverVsSheepClose: [],
    movingUnitVsAnyStationaryClose: [],
    sheepVsSheepAll: [],
    sameResourcePileAll: [],
    sameResourcePileStationary: [],
    gathererToResourceClearance: [],
    allLivePairs: [],
  };

  for (let i = 0; i < frames.length; i += 1) {
    const f = frames[i];
    const prev = i > 0 ? frames[i - 1] : null;
    const dt = prev ? f.second - prev.second : null;
    const prevById = new Map();
    if (prev) {
      for (const a of prev.actors) {
        if (a.missing !== true) prevById.set(a.id, a);
      }
    }

    if (f.foundationId >= 0) {
      foundationFrames += 1;
      if (f.foundationHp < foundationMinHp) foundationMinHp = f.foundationHp;
      if (f.foundationHp > foundationMaxHp) foundationMaxHp = f.foundationHp;
      if (prev && prev.foundationId === f.foundationId && f.foundationHp > prev.foundationHp + 0.1) {
        foundationGrowingFrames += 1;
      }
    }

    const info = f.actors.map((a) => {
      if (a.missing === true) return { live: false, a };
      const p = prevById.get(a.id) ?? null;
      const disp = p && dt === 1 ? Math.hypot(a.x - p.x, a.y - p.y) : null;
      const stationary = disp !== null && disp <= STATIONARY_DISP_MAX;
      const moving = disp !== null && disp > MOVING_DISP_MIN;
      const resAct = a.role === 'villager' && a.targetId >= 0 && a.targetObjectId >= 0
        ? activityForObjectId(a.targetObjectId)
        : null;
      const isGatherer = resAct !== null && resAct !== 'unknown';
      const isBuilder = a.role === 'villager' && a.targetId >= 0 && !isGatherer && (
        a.activity === 'building'
        || BUILDER_OBJECT_IDS.has(a.objectId)
        || (f.foundationId >= 0 && a.targetId === f.foundationId)
      );
      if (isBuilder) {
        buckets.builderToFoundationClearance.push(Math.hypot(a.x - a.targetX, a.y - a.targetY));
      }
      if (isGatherer && stationary) {
        buckets.gathererToResourceClearance.push(Math.hypot(a.x - a.targetX, a.y - a.targetY));
      }
      return { live: true, a, disp, stationary, moving, isBuilder, isGatherer };
    });

    const buildersNow = info.filter((x) => x.live && x.isBuilder);
    if (buildersNow.length > maxConcurrentBuilders) maxConcurrentBuilders = buildersNow.length;

    const byTarget = new Map();
    for (const x of info) {
      if (x.live && x.isGatherer) {
        const list = byTarget.get(x.a.targetId) ?? [];
        list.push(x);
        byTarget.set(x.a.targetId, list);
      }
    }
    for (const list of byTarget.values()) {
      if (list.length > maxConcurrentSameNodeGatherers) maxConcurrentSameNodeGatherers = list.length;
    }

    for (let iA = 0; iA < info.length; iA += 1) {
      if (!info[iA].live) continue;
      for (let iB = iA + 1; iB < info.length; iB += 1) {
        if (!info[iB].live) continue;
        const ia = info[iA];
        const ib = info[iB];
        const dist = Math.hypot(ia.a.x - ib.a.x, ia.a.y - ib.a.y);
        buckets.allLivePairs.push(dist);

        if (ia.isBuilder && ib.isBuilder && ia.a.targetId === ib.a.targetId) {
          buckets.sameFoundationBuildersAll.push(dist);
          if (ia.stationary && ib.stationary) buckets.sameFoundationBuildersStationary.push(dist);
        }

        const classifyPassage = (mover, other) => {
          if (!mover.moving) return;
          if (other.a.role === 'villager' && other.stationary) {
            buckets.moverVsStationaryVillagerAll.push(dist);
            if (dist <= PASSAGE_WINDOW_TILES) {
              buckets.moverVsStationaryVillagerClose.push(dist);
              buckets.movingUnitVsAnyStationaryClose.push(dist);
            }
          } else if (other.a.role === 'sheep') {
            buckets.moverVsSheepAll.push(dist);
            if (dist <= PASSAGE_WINDOW_TILES) {
              buckets.moverVsSheepClose.push(dist);
              if (other.stationary || other.disp === null) buckets.movingUnitVsAnyStationaryClose.push(dist);
            }
          }
        };
        classifyPassage(ia, ib);
        classifyPassage(ib, ia);

        if (ia.a.role === 'sheep' && ib.a.role === 'sheep') {
          buckets.sheepVsSheepAll.push(dist);
        }

        if (ia.isGatherer && ib.isGatherer && ia.a.targetId === ib.a.targetId) {
          buckets.sameResourcePileAll.push(dist);
          if (ia.stationary && ib.stationary) buckets.sameResourcePileStationary.push(dist);
        }
      }
    }
  }

  const spacingOpts = { under028Count: 0.28, under035Count: 0.35, under040Count: 0.4 };
  return {
    secondsSpan: last.second - first.second,
    frames: frames.length,
    rulesOrigin: doc.rulesOrigin ?? 'unknown',
    foundation: {
      observed: foundationFrames > 0,
      framesObserved: foundationFrames,
      growingFrames: foundationGrowingFrames,
      hpRange: foundationFrames > 0 ? { min: round3(foundationMinHp), max: round3(foundationMaxHp) } : null,
      maxConcurrentBuilders,
    },
    gathering: {
      maxConcurrentSameNodeGatherers,
    },
    regimes: {
      buildersSameFoundationAll: summarizeDistribution(buckets.sameFoundationBuildersAll, spacingOpts),
      buildersSameFoundationStationary: summarizeDistribution(buckets.sameFoundationBuildersStationary, spacingOpts),
      builderToFoundationClearance: summarizeDistribution(buckets.builderToFoundationClearance),
      moverVsStationaryVillagerAll: summarizeDistribution(buckets.moverVsStationaryVillagerAll, spacingOpts),
      moverVsStationaryVillagerClose: summarizeDistribution(buckets.moverVsStationaryVillagerClose, spacingOpts),
      moverVsSheepAll: summarizeDistribution(buckets.moverVsSheepAll, spacingOpts),
      moverVsSheepClose: summarizeDistribution(buckets.moverVsSheepClose, spacingOpts),
      movingVsAnyStationaryClose: summarizeDistribution(buckets.movingUnitVsAnyStationaryClose, spacingOpts),
      sheepVsSheepAll: summarizeDistribution(buckets.sheepVsSheepAll, spacingOpts),
      sameResourcePileAll: summarizeDistribution(buckets.sameResourcePileAll, spacingOpts),
      sameResourcePileStationary: summarizeDistribution(buckets.sameResourcePileStationary, spacingOpts),
      gathererToResourceClearance: summarizeDistribution(buckets.gathererToResourceClearance),
      allLivePairs: summarizeDistribution(buckets.allLivePairs, spacingOpts),
    },
  };
}

function verdictFor(metricKey, nativeVal, oelVal) {
  const tol = COLLISION_TOLERANCES[metricKey];
  if (nativeVal === null || oelVal === null || nativeVal === undefined || oelVal === undefined) {
    return { native: nativeVal ?? null, oel: oelVal ?? null, delta: null, verdict: 'missing-coverage' };
  }
  const delta = round3(nativeVal - oelVal);
  const allowed = Math.max(tol.absolute, tol.relative * Math.abs(nativeVal));
  return {
    native: nativeVal,
    oel: oelVal,
    delta,
    verdict: Math.abs(delta) <= allowed ? 'within-tolerance' : 'delta',
  };
}

/** Compare validated native #439 summary against parsed OEL collision samples. */
export function compareCollision(nativeSummary, oelDoc) {
  const oel = oelCollisionMetrics(oelDoc);
  const nr = nativeSummary.regimes;
  const or = oel.regimes;

  const metrics = {
    buildersSameFoundationStationaryMin: verdictFor(
      'buildersSameFoundationStationaryMin',
      nr.buildersSameFoundationStationary?.min ?? null,
      or.buildersSameFoundationStationary?.min ?? null,
    ),
    buildersSameFoundationAllMin: verdictFor(
      'buildersSameFoundationAllMin',
      nr.buildersSameFoundationAll?.min ?? null,
      or.buildersSameFoundationAll?.min ?? null,
    ),
    moverVsStationaryVillagerCloseMin: verdictFor(
      'moverVsStationaryVillagerCloseMin',
      nr.moverVsStationaryVillagerClose?.min ?? null,
      or.moverVsStationaryVillagerClose?.min ?? null,
    ),
    moverVsSheepCloseMin: verdictFor(
      'moverVsSheepCloseMin',
      nr.moverVsSheepClose?.min ?? null,
      or.moverVsSheepClose?.min ?? null,
    ),
    sameResourcePileStationaryMin: verdictFor(
      'sameResourcePileStationaryMin',
      nr.sameResourcePileStationary?.min ?? null,
      or.sameResourcePileStationary?.min ?? null,
    ),
    allLivePairsMin: verdictFor(
      'allLivePairsMin',
      nr.allLivePairs?.min ?? null,
      or.allLivePairs?.min ?? null,
    ),
  };

  return {
    ok: true,
    tolerances: COLLISION_TOLERANCES,
    native: {
      secondsSpan: nativeSummary.measuredSeconds.span,
      frames: nativeSummary.frames,
      foundation: nativeSummary.foundation,
      gathering: nativeSummary.gathering,
      regimes: nr,
    },
    oel,
    metrics,
  };
}

function fmtDist(d) {
  if (!d || d.count === 0) return 'n=0';
  const c = d.under028Count !== undefined ? ` (<0.28:${d.under028Count}, <0.35:${d.under035Count})` : '';
  return `n=${d.count} min=${d.min} p05=${d.p05} p50=${d.p50}${c}`;
}

function formatHumanReport(report) {
  const nr = report.native.regimes;
  const or = report.oel.regimes;
  const m = report.metrics;
  const lines = [
    'COLLISION-439 COMPARISON (Real Steam AoE2:DE vs OEL):',
    `  Span        : Native ${report.native.secondsSpan}s vs OEL ${report.oel.secondsSpan}s (rules=${report.oel.rulesOrigin})`,
    `  Builders    : Native maxBuilders=${report.native.foundation.maxConcurrentBuilders} vs OEL maxBuilders=${report.oel.foundation.maxConcurrentBuilders}`,
    `    same-found stationary : DE(${fmtDist(nr.buildersSameFoundationStationary)}) vs OEL(${fmtDist(or.buildersSameFoundationStationary)}) -> delta=${m.buildersSameFoundationStationaryMin.delta} ${m.buildersSameFoundationStationaryMin.verdict}`,
    `    same-found all        : DE(${fmtDist(nr.buildersSameFoundationAll)}) vs OEL(${fmtDist(or.buildersSameFoundationAll)}) -> delta=${m.buildersSameFoundationAllMin.delta} ${m.buildersSameFoundationAllMin.verdict}`,
    `  Passages (close <= ${PASSAGE_WINDOW_TILES}t):`,
    `    mover vs stat vil     : DE(${fmtDist(nr.moverVsStationaryVillagerClose)}) vs OEL(${fmtDist(or.moverVsStationaryVillagerClose)}) -> delta=${m.moverVsStationaryVillagerCloseMin.delta} ${m.moverVsStationaryVillagerCloseMin.verdict}`,
    `    mover vs sheep/Gaia   : DE(${fmtDist(nr.moverVsSheepClose)}) vs OEL(${fmtDist(or.moverVsSheepClose)}) -> delta=${m.moverVsSheepCloseMin.delta} ${m.moverVsSheepCloseMin.verdict}`,
    `  Same Resource Pile (maxGatherers DE=${report.native.gathering.maxConcurrentSameNodeGatherers} / OEL=${report.oel.gathering.maxConcurrentSameNodeGatherers}):`,
    `    same-pile stationary  : DE(${fmtDist(nr.sameResourcePileStationary)}) vs OEL(${fmtDist(or.sameResourcePileStationary)}) -> delta=${m.sameResourcePileStationaryMin.delta} ${m.sameResourcePileStationaryMin.verdict}`,
    `  Global all live pairs   : DE(${fmtDist(nr.allLivePairs)}) vs OEL(${fmtDist(or.allLivePairs)}) -> delta=${m.allLivePairsMin.delta} ${m.allLivePairsMin.verdict}`,
  ];
  return lines.join('\n');
}

function main(argv) {
  const jsonMode = argv.includes('--json');
  const positional = argv.filter((arg) => arg !== '--json');
  if (positional.length !== 2 || argv.includes('--help') || argv.includes('-h')) {
    console.error('Usage: node tools/native-telemetry/compare_collision.mjs [--json] <OEL439CollisionProbe.xsdat> <oel-collision-samples.json>');
    process.exit(2);
  }
  const [nativePath, oelPath] = positional;
  const native = validateCollisionFile(nativePath);
  if (!native.ok) {
    console.error(`collision probe is not a valid complete stream: ${nativePath}`);
    for (const err of native.errors) console.error(`  - ${err}`);
    process.exit(1);
  }
  const oel = parseOelCollisionSamples(readFileSync(oelPath, 'utf8'));
  if (!oel.ok) {
    console.error(`OEL collision samples are not valid: ${oelPath}`);
    for (const err of oel.errors) console.error(`  - ${err}`);
    process.exit(1);
  }
  const report = compareCollision(native.summary, oel.samples);
  if (jsonMode) console.log(JSON.stringify(report, null, 2));
  else console.log(formatHumanReport(report));
  process.exit(0);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2));
}
