#!/usr/bin/env node
// compare_inca.mjs - flywheel-compatible differential comparison of a
// validated OEL322IncaProbe.xs (.xsdat) stream against OEL Dark Age Inca
// opening samples (issues #322, #349).
//
// Usage:
//   node tools/native-telemetry/compare_inca.mjs [--json] [--strict] \
//     <OEL322Inca.xsdat> <oel-inca-samples.json>
//   node tools/native-telemetry/compare_inca.mjs [--json] [--strict] [--data <manifest|fallback>]
//     (defaults to .local/native-telemetry/golden/OEL322Inca.xsdat and runs
//      sim_inca_samples.mts via tsx)

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CHAMPI_SCOUT_OBJECT_ID,
  INCA_CIV_ID,
  LLAMA_OBJECT_IDS,
  TC_OBJECT_ID,
  validateIncaFile,
} from './validate_inca.mjs';

export const OEL_INCA_FORMAT = 'oel-inca-samples/1';
export const COMPARE_INCA_FORMAT = 'oel-inca-comparison/1';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '../..');

export const INCA_TOLERANCES = {
  resources: { relative: 0.0, absolute: 0.01 },
  population: { relative: 0.0, absolute: 0.01 },
  tcHp: { relative: 0.0, absolute: 0.01 },
  villagerCount: { relative: 0.0, absolute: 0.0 },
  villagerMeanDist: { relative: 0.25, absolute: 1.5 },
  llamaCount: { relative: 0.0, absolute: 0.0 },
  llamaDistFromTc: { relative: 0.15, absolute: 0.5 },
  llamaHp: { relative: 0.0, absolute: 0.01 },
  llamaSpeed: { relative: 0.02, absolute: 0.02 },
  llamaLos: { relative: 0.0, absolute: 0.05 },
  scoutCount: { relative: 0.0, absolute: 0.0 },
  scoutDistFromTc: { relative: 0.3, absolute: 2.5 },
  scoutHp: { relative: 0.0, absolute: 0.01 },
  scoutAttack: { relative: 0.0, absolute: 0.01 },
  scoutArmor: { relative: 0.0, absolute: 0.01 },
  scoutSpeed: { relative: 0.02, absolute: 0.02 },
  scoutLos: { relative: 0.0, absolute: 0.05 },
  scoutReloadTime: { relative: 0.05, absolute: 0.05 },
};

function round3(value) {
  return Math.round(value * 1000) / 1000;
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

/** Parse and shape-check an 'oel-inca-samples/1' JSON document. */
export function parseOelIncaSamples(input) {
  const errors = [];
  let parsed = input;
  if (typeof input === 'string') {
    try {
      parsed = JSON.parse(input);
    } catch (error) {
      return { ok: false, errors: [`OEL inca samples JSON is not parseable: ${error.message}`], samples: null };
    }
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { ok: false, errors: ['OEL inca samples must be a JSON object'], samples: null };
  }
  if (parsed.format !== OEL_INCA_FORMAT) {
    errors.push(`OEL inca samples format must be ${OEL_INCA_FORMAT}, got ${String(parsed.format)}`);
  }
  if (!Array.isArray(parsed.samples) || parsed.samples.length < 1) {
    errors.push('OEL inca samples must hold a samples array with at least one sample');
  }
  if (errors.length > 0) return { ok: false, errors, samples: null };

  for (const [index, sample] of parsed.samples.entries()) {
    const where = `sample ${index}`;
    if (!isFiniteNumber(sample.seq) || !isFiniteNumber(sample.second)) {
      errors.push(`${where}: seq and second must be numbers`);
    }
    if (!sample.resources || !isFiniteNumber(sample.resources.food) || !isFiniteNumber(sample.resources.wood)
        || !isFiniteNumber(sample.resources.gold) || !isFiniteNumber(sample.resources.stone)) {
      errors.push(`${where}: resources must provide finite food/wood/gold/stone`);
    }
    if (!sample.population || !isFiniteNumber(sample.population.current) || !isFiniteNumber(sample.population.headroom)
        || !isFiniteNumber(sample.population.totalCap) || !isFiniteNumber(sample.population.tcPopSupport)
        || !isFiniteNumber(sample.population.housePopSupport)) {
      errors.push(`${where}: population fields must be finite numbers`);
    }
    if (!sample.tc || !isFiniteNumber(sample.tc.status)) {
      errors.push(`${where}: tc object missing`);
    }
    if (!sample.villagers || !isFiniteNumber(sample.villagers.count) || !Array.isArray(sample.villagers.slots)) {
      errors.push(`${where}: villagers must provide count and slots array`);
    }
    if (!sample.llama || !isFiniteNumber(sample.llama.count)) {
      errors.push(`${where}: llama object missing`);
    }
    if (!sample.scout || !isFiniteNumber(sample.scout.count)) {
      errors.push(`${where}: scout object missing`);
    }
    if (errors.length >= 32) break;
  }
  if (errors.length > 0) return { ok: false, errors, samples: null };
  return { ok: true, errors: [], samples: parsed };
}

/** Summarize an 'oel-inca-samples/1' document in the same shape as validateIncaBuffer().summary. */
export function oelIncaMetrics(doc) {
  const frames = doc.samples;
  const first = frames[0];
  const last = frames[frames.length - 1];
  const firstVils = first.villagers.slots ?? [];
  const vilDists = firstVils.map((v) => v.distFromTc).filter(isFiniteNumber);
  const firstLlama = frames.find((f) => f.llama.id >= 0) ?? null;
  const firstScout = frames.find((f) => f.scout.id >= 0) ?? null;

  return {
    secondsSpan: last.second - first.second,
    frames: frames.length,
    rulesOrigin: doc.rulesOrigin ?? 'unknown',
    seed: doc.seed ?? null,
    civilization: {
      p1Civ: first.p1Civ ?? INCA_CIV_ID,
      key: first.civilizationKey ?? 'incas',
      isInca: (first.p1Civ ?? INCA_CIV_ID) === INCA_CIV_ID,
    },
    initialResources: {
      food: round3(first.resources.food),
      wood: round3(first.resources.wood),
      gold: round3(first.resources.gold),
      stone: round3(first.resources.stone),
    },
    population: {
      initialHeadroom: round3(first.population.headroom),
      initialCurrent: round3(first.population.current),
      initialPopCap: round3(first.population.totalCap),
      tcPopSupport: round3(first.population.tcPopSupport),
      housePopSupport: round3(first.population.housePopSupport),
      settlementPopSupport: isFiniteNumber(first.population.settlementPopSupport)
        ? round3(first.population.settlementPopSupport)
        : null,
    },
    tc: first.tc.status === 1
      ? {
          presentFrames: frames.filter((f) => f.tc.status === 1).length,
          id: first.tc.id,
          objectId: first.tc.objectId,
          x: round3(first.tc.x),
          y: round3(first.tc.y),
          hp: round3(first.tc.hp),
        }
      : { presentFrames: 0, id: null, objectId: null, x: null, y: null, hp: null },
    villagers: {
      initialCount: first.villagers.count,
      minCount: Math.min(...frames.map((f) => f.villagers.count)),
      maxCount: Math.max(...frames.map((f) => f.villagers.count)),
      meanDistFromTc: vilDists.length > 0 ? round3(vilDists.reduce((a, b) => a + b, 0) / vilDists.length) : null,
      minDistFromTc: vilDists.length > 0 ? round3(Math.min(...vilDists)) : null,
      maxDistFromTc: vilDists.length > 0 ? round3(Math.max(...vilDists)) : null,
      slots: firstVils,
    },
    llama: firstLlama
      ? {
          observed: true,
          presentFrames: frames.filter((f) => f.llama.id >= 0).length,
          firstSeenSecond: firstLlama.second,
          initialCount: first.llama.count,
          maxCount: Math.max(...frames.map((f) => f.llama.count)),
          p1LivestockCount: firstLlama.llama.p1LivestockCount,
          id: firstLlama.llama.id,
          objectId: firstLlama.llama.objectId,
          owner: firstLlama.llama.owner,
          position: { x: round3(firstLlama.llama.x), y: round3(firstLlama.llama.y) },
          distFromTc: round3(firstLlama.llama.distFromTc),
          angleDeg: firstLlama.llama.angleDeg ?? null,
          hp: round3(firstLlama.llama.hp),
          speed: round3(firstLlama.llama.speed),
          los: round3(firstLlama.llama.los),
        }
      : {
          observed: false,
          presentFrames: 0,
          firstSeenSecond: null,
          initialCount: 0,
          maxCount: 0,
          p1LivestockCount: first.llama.p1LivestockCount ?? 0,
          id: null,
          objectId: null,
          owner: null,
          position: null,
          distFromTc: null,
          angleDeg: null,
          hp: null,
          speed: null,
          los: null,
        },
    scout: firstScout
      ? {
          observed: true,
          presentFrames: frames.filter((f) => f.scout.id >= 0).length,
          initialCount: first.scout.count,
          id: firstScout.scout.id,
          objectId: firstScout.scout.objectId,
          unitClass: firstScout.scout.unitClass,
          isChampiScout: firstScout.scout.objectId === CHAMPI_SCOUT_OBJECT_ID,
          position: { x: round3(firstScout.scout.x), y: round3(firstScout.scout.y) },
          distFromTc: round3(firstScout.scout.distFromTc),
          angleDeg: firstScout.scout.angleDeg ?? null,
          hp: round3(firstScout.scout.hp),
          maxHp: round3(firstScout.scout.maxHp),
          shownAttack: round3(firstScout.scout.shownAttack),
          meleeAttack: round3(firstScout.scout.meleeAttack),
          meleeArmor: round3(firstScout.scout.meleeArmor),
          pierceArmor: round3(firstScout.scout.pierceArmor),
          speed: round3(firstScout.scout.speed),
          los: round3(firstScout.scout.los),
          reloadTime: round3(firstScout.scout.reloadTime),
        }
      : {
          observed: false,
          presentFrames: 0,
          initialCount: 0,
          id: null,
          objectId: null,
          unitClass: null,
          isChampiScout: false,
          position: null,
          distFromTc: null,
          angleDeg: null,
          hp: null,
          maxHp: null,
          shownAttack: null,
          meleeAttack: null,
          meleeArmor: null,
          pierceArmor: null,
          speed: null,
          los: null,
          reloadTime: null,
        },
    seedPanel: Array.isArray(doc.seedPanel) ? doc.seedPanel : [],
  };
}

function verdictFor(tolKey, nativeVal, oelVal) {
  const tol = INCA_TOLERANCES[tolKey];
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

/** Build flywheel-compatible regression-gate and calibration-target gates for Suite 5. */
export function buildIncaGates(nativeSummary, oel, metrics) {
  const gates = [];
  const push = (g) => gates.push({ suite: 'inca', issue: '#322', ...g });

  // 1. Regression gates (hard invariants)
  push({
    id: 'inca.native_stream_valid',
    issue: '#349',
    tier: 'regression-gate',
    metric: 'DE Inca capture valid (31 frames, P1=Inca 21)',
    native: `${nativeSummary.frames}f (civ=${nativeSummary.civilization.p1Civ}, span=${nativeSummary.measuredSeconds.span}s)`,
    oel: `${oel.frames}f (${oel.civilization.key})`,
    delta: 0,
    threshold: 'valid 8,308 B stream, p1Civ === 21',
    status: nativeSummary.civilization.isInca && nativeSummary.frames === 31 ? 'pass' : 'fail',
  });

  const resOk = ['food', 'wood', 'gold', 'stone'].every((k) => metrics.resources[k].verdict === 'within-tolerance');
  push({
    id: 'inca.starting_resources',
    tier: 'regression-gate',
    metric: 'Inca Dark Age starting resources (F/W/G/S)',
    native: `${nativeSummary.initialResources.food}/${nativeSummary.initialResources.wood}/${nativeSummary.initialResources.gold}/${nativeSummary.initialResources.stone}`,
    oel: `${oel.initialResources.food}/${oel.initialResources.wood}/${oel.initialResources.gold}/${oel.initialResources.stone}`,
    delta: resOk ? 0 : null,
    threshold: 'exact 200/200/100/200 match',
    status: resOk ? 'pass' : 'fail',
  });

  const popOk = ['initialCurrent', 'initialHeadroom', 'initialPopCap', 'tcPopSupport', 'housePopSupport']
    .every((k) => metrics.population[k].verdict === 'within-tolerance');
  push({
    id: 'inca.population_headroom',
    tier: 'regression-gate',
    metric: 'Inca pop cap & House/TC support (cur/headroom/cap, TC/House)',
    native: `${nativeSummary.population.initialCurrent}/${nativeSummary.population.initialHeadroom}/${nativeSummary.population.initialPopCap} (TC+${nativeSummary.population.tcPopSupport}, H+${nativeSummary.population.housePopSupport})`,
    oel: `${oel.population.initialCurrent}/${oel.population.initialHeadroom}/${oel.population.initialPopCap} (TC+${oel.population.tcPopSupport}, H+${oel.population.housePopSupport})`,
    delta: popOk ? 0 : null,
    threshold: 'exact 4/1/5 & TC +5, Inca House +10',
    status: popOk ? 'pass' : 'fail',
  });

  const tcVilOk = nativeSummary.tc.objectId === TC_OBJECT_ID
    && oel.tc.objectId === TC_OBJECT_ID
    && metrics.tc.hp.verdict === 'within-tolerance'
    && metrics.villagers.count.verdict === 'within-tolerance';
  push({
    id: 'inca.tc_and_villagers',
    tier: 'regression-gate',
    metric: 'Andean TC (109, 2400 HP) & starting villager count',
    native: `TC#${nativeSummary.tc.objectId}@${nativeSummary.tc.hp}HP, ${nativeSummary.villagers.initialCount} vils`,
    oel: `TC#${oel.tc.objectId}@${oel.tc.hp}HP, ${oel.villagers.initialCount} vils`,
    delta: metrics.villagers.count.delta,
    threshold: 'exact TC obj 109, 2400 HP & 3 villagers',
    status: tcVilOk ? 'pass' : 'fail',
  });

  const llamaIdOk = nativeSummary.llama.observed
    && oel.llama.observed
    && LLAMA_OBJECT_IDS.has(nativeSummary.llama.objectId)
    && LLAMA_OBJECT_IDS.has(oel.llama.objectId)
    && nativeSummary.llama.owner === 1
    && oel.llama.owner === 1
    && metrics.llama.count.verdict === 'within-tolerance'
    && metrics.llama.hp.verdict === 'within-tolerance'
    && metrics.llama.speed.verdict === 'within-tolerance';
  push({
    id: 'inca.llama_grant',
    tier: 'regression-gate',
    metric: 'Inca starting Llama grant (count, P1 owner, DAT 305/1963, HP, speed)',
    native: `${nativeSummary.llama.maxCount}x obj=${nativeSummary.llama.objectId} P${nativeSummary.llama.owner} ${nativeSummary.llama.hp}HP spd=${nativeSummary.llama.speed}`,
    oel: `${oel.llama.maxCount}x obj=${oel.llama.objectId} P${oel.llama.owner} ${oel.llama.hp}HP spd=${oel.llama.speed}`,
    delta: metrics.llama.count.delta,
    threshold: '1 P1-owned Llama (305/1963), 7 HP, 0.7 t/s',
    status: llamaIdOk ? 'pass' : 'fail',
  });

  const scoutStatsOk = nativeSummary.scout.observed
    && oel.scout.observed
    && nativeSummary.scout.objectId === oel.scout.objectId
    && nativeSummary.scout.unitClass === oel.scout.unitClass
    && ['count', 'hp', 'meleeAttack', 'meleeArmor', 'pierceArmor', 'speed', 'los', 'reloadTime']
      .every((k) => metrics.scout[k].verdict === 'within-tolerance');
  push({
    id: 'inca.champi_scout_stats',
    tier: 'regression-gate',
    metric: 'Champi Scout DAT ID, class & stats (HP/atk/arm/spd/LOS/reload)',
    native: `obj=${nativeSummary.scout.objectId}(c${nativeSummary.scout.unitClass}) ${nativeSummary.scout.hp}HP ${nativeSummary.scout.meleeAttack}atk ${nativeSummary.scout.meleeArmor}/${nativeSummary.scout.pierceArmor}arm spd=${nativeSummary.scout.speed} los=${nativeSummary.scout.los} rld=${nativeSummary.scout.reloadTime}s`,
    oel: `obj=${oel.scout.objectId}(c${oel.scout.unitClass}) ${oel.scout.hp}HP ${oel.scout.meleeAttack}atk ${oel.scout.meleeArmor}/${oel.scout.pierceArmor}arm spd=${oel.scout.speed} los=${oel.scout.los} rld=${oel.scout.reloadTime}s`,
    delta: scoutStatsOk ? 0 : null,
    threshold: 'exact Champi Scout (2550, class 906) stats parity',
    status: scoutStatsOk ? 'pass' : 'fail',
  });

  // 2. Calibration targets (track DE-vs-OEL opening geometry & build-188329 DAT deltas)
  const calStatus = (entry) => (
    entry.verdict === 'within-tolerance' ? 'pass'
      : entry.verdict === 'missing-coverage' ? 'missing' : 'gap'
  );

  push({
    id: 'inca.llama_spawn_distance',
    tier: 'calibration-target',
    metric: 'Inca free Llama spawn distance from TC (t)',
    native: nativeSummary.llama.distFromTc,
    oel: oel.llama.distFromTc,
    delta: metrics.llama.distFromTc.delta,
    threshold: 'within 15% + 0.50t of DE',
    status: calStatus(metrics.llama.distFromTc),
  });

  push({
    id: 'inca.llama_los',
    tier: 'calibration-target',
    metric: 'Llama line of sight (tiles, build 188329 DAT)',
    native: nativeSummary.llama.los,
    oel: oel.llama.los,
    delta: metrics.llama.los.delta,
    threshold: 'exact ±0.05 tiles',
    status: calStatus(metrics.llama.los),
  });

  push({
    id: 'inca.villager_spawn_distance',
    tier: 'calibration-target',
    metric: 'Starting villagers mean spawn distance from TC (t)',
    native: nativeSummary.villagers.meanDistFromTc,
    oel: oel.villagers.meanDistFromTc,
    delta: metrics.villagers.meanDistFromTc.delta,
    threshold: 'within 25% + 1.50t of DE',
    status: calStatus(metrics.villagers.meanDistFromTc),
  });

  push({
    id: 'inca.scout_spawn_distance',
    tier: 'calibration-target',
    metric: 'Starting Champi Scout spawn distance from TC (t)',
    native: nativeSummary.scout.distFromTc,
    oel: oel.scout.distFromTc,
    delta: metrics.scout.distFromTc.delta,
    threshold: 'within 30% + 2.50t of DE',
    status: calStatus(metrics.scout.distFromTc),
  });

  return gates;
}

/** Compare validated native #322 Inca summary against parsed OEL Inca samples. */
export function compareInca(nativeSummary, oelDoc) {
  const oel = oelIncaMetrics(oelDoc);
  const metrics = {
    resources: {
      food: verdictFor('resources', nativeSummary.initialResources.food, oel.initialResources.food),
      wood: verdictFor('resources', nativeSummary.initialResources.wood, oel.initialResources.wood),
      gold: verdictFor('resources', nativeSummary.initialResources.gold, oel.initialResources.gold),
      stone: verdictFor('resources', nativeSummary.initialResources.stone, oel.initialResources.stone),
    },
    population: {
      initialCurrent: verdictFor('population', nativeSummary.population.initialCurrent, oel.population.initialCurrent),
      initialHeadroom: verdictFor('population', nativeSummary.population.initialHeadroom, oel.population.initialHeadroom),
      initialPopCap: verdictFor('population', nativeSummary.population.initialPopCap, oel.population.initialPopCap),
      tcPopSupport: verdictFor('population', nativeSummary.population.tcPopSupport, oel.population.tcPopSupport),
      housePopSupport: verdictFor('population', nativeSummary.population.housePopSupport, oel.population.housePopSupport),
      settlementPopSupport: verdictFor(
        'population',
        nativeSummary.population.settlementPopSupport,
        oel.population.settlementPopSupport,
      ),
    },
    tc: {
      objectIdMatch: nativeSummary.tc.objectId === oel.tc.objectId,
      hp: verdictFor('tcHp', nativeSummary.tc.hp, oel.tc.hp),
    },
    villagers: {
      count: verdictFor('villagerCount', nativeSummary.villagers.initialCount, oel.villagers.initialCount),
      meanDistFromTc: verdictFor('villagerMeanDist', nativeSummary.villagers.meanDistFromTc, oel.villagers.meanDistFromTc),
    },
    llama: {
      count: verdictFor('llamaCount', nativeSummary.llama.maxCount, oel.llama.maxCount),
      ownerMatch: nativeSummary.llama.owner === oel.llama.owner,
      variantValid: LLAMA_OBJECT_IDS.has(nativeSummary.llama.objectId) && LLAMA_OBJECT_IDS.has(oel.llama.objectId),
      distFromTc: verdictFor('llamaDistFromTc', nativeSummary.llama.distFromTc, oel.llama.distFromTc),
      hp: verdictFor('llamaHp', nativeSummary.llama.hp, oel.llama.hp),
      speed: verdictFor('llamaSpeed', nativeSummary.llama.speed, oel.llama.speed),
      los: verdictFor('llamaLos', nativeSummary.llama.los, oel.llama.los),
    },
    scout: {
      count: verdictFor('scoutCount', nativeSummary.scout.initialCount, oel.scout.initialCount),
      objectIdMatch: nativeSummary.scout.objectId === oel.scout.objectId,
      unitClassMatch: nativeSummary.scout.unitClass === oel.scout.unitClass,
      distFromTc: verdictFor('scoutDistFromTc', nativeSummary.scout.distFromTc, oel.scout.distFromTc),
      hp: verdictFor('scoutHp', nativeSummary.scout.hp, oel.scout.hp),
      meleeAttack: verdictFor('scoutAttack', nativeSummary.scout.meleeAttack, oel.scout.meleeAttack),
      meleeArmor: verdictFor('scoutArmor', nativeSummary.scout.meleeArmor, oel.scout.meleeArmor),
      pierceArmor: verdictFor('scoutArmor', nativeSummary.scout.pierceArmor, oel.scout.pierceArmor),
      speed: verdictFor('scoutSpeed', nativeSummary.scout.speed, oel.scout.speed),
      los: verdictFor('scoutLos', nativeSummary.scout.los, oel.scout.los),
      reloadTime: verdictFor('scoutReloadTime', nativeSummary.scout.reloadTime, oel.scout.reloadTime),
    },
  };

  const gates = buildIncaGates(nativeSummary, oel, metrics);
  const regressionGates = gates.filter((g) => g.tier === 'regression-gate');
  const calibrationGates = gates.filter((g) => g.tier === 'calibration-target');
  const regressionPassed = regressionGates.filter((g) => g.status === 'pass').length;
  const regressionFailed = regressionGates.filter((g) => g.status === 'fail').length;
  const calibrationAligned = calibrationGates.filter((g) => g.status === 'pass').length;
  const calibrationGaps = calibrationGates.filter((g) => g.status === 'gap').length;
  const missingCaptures = gates.filter((g) => g.status === 'missing').length;

  return {
    ok: true,
    format: COMPARE_INCA_FORMAT,
    tolerances: INCA_TOLERANCES,
    native: {
      secondsSpan: nativeSummary.measuredSeconds.span,
      frames: nativeSummary.frames,
      civilization: nativeSummary.civilization,
      initialResources: nativeSummary.initialResources,
      population: nativeSummary.population,
      tc: nativeSummary.tc,
      villagers: nativeSummary.villagers,
      llama: nativeSummary.llama,
      scout: nativeSummary.scout,
    },
    oel,
    metrics,
    gates,
    summary: {
      regressionPassed,
      regressionFailed,
      calibrationAligned,
      calibrationGaps,
      missingCaptures,
      regressionGateOk: regressionFailed === 0,
      allCalibrationAligned: regressionFailed === 0 && calibrationGaps === 0 && missingCaptures === 0,
    },
  };
}

function formatHumanReport(report) {
  const n = report.native;
  const o = report.oel;
  const s = report.summary;
  const lines = [
    'INCA-322 COMPARISON (Real Steam AoE2:DE vs OEL):',
    `  Span & Rules  : Native ${n.secondsSpan}s (${n.frames}f, civ=${n.civilization.p1Civ}) vs OEL ${o.secondsSpan}s (${o.frames}f, rules=${o.rulesOrigin})`,
    `  Resources     : DE(${n.initialResources.food}/${n.initialResources.wood}/${n.initialResources.gold}/${n.initialResources.stone}) vs OEL(${o.initialResources.food}/${o.initialResources.wood}/${o.initialResources.gold}/${o.initialResources.stone})`,
    `  Population    : DE(${n.population.initialCurrent}/${n.population.initialPopCap} headroom=${n.population.initialHeadroom}, TC=+${n.population.tcPopSupport}, House=+${n.population.housePopSupport}, Settlement=+${n.population.settlementPopSupport}) vs OEL(${o.population.initialCurrent}/${o.population.initialPopCap} headroom=${o.population.initialHeadroom}, TC=+${o.population.tcPopSupport}, House=+${o.population.housePopSupport}, Settlement=+${o.population.settlementPopSupport})`,
    `  Andean TC     : DE(obj=${n.tc.objectId}, hp=${n.tc.hp}) vs OEL(obj=${o.tc.objectId}, hp=${o.tc.hp})`,
    `  Villagers     : DE(count=${n.villagers.initialCount}, meanDist=${n.villagers.meanDistFromTc}t) vs OEL(count=${o.villagers.initialCount}, meanDist=${o.villagers.meanDistFromTc}t) -> dist delta=${report.metrics.villagers.meanDistFromTc.delta}t`,
    `  Llama (#322)  : DE(count=${n.llama.maxCount}, obj=${n.llama.objectId}, P${n.llama.owner}, dist=${n.llama.distFromTc}t@${n.llama.angleDeg}deg, hp=${n.llama.hp}, spd=${n.llama.speed}, los=${n.llama.los}) vs OEL(count=${o.llama.maxCount}, obj=${o.llama.objectId}, P${o.llama.owner}, dist=${o.llama.distFromTc}t@${o.llama.angleDeg}deg, hp=${o.llama.hp}, spd=${o.llama.speed}, los=${o.llama.los})`,
    `  Champi Scout  : DE(obj=${n.scout.objectId}, cls=${n.scout.unitClass}, dist=${n.scout.distFromTc}t, ${n.scout.hp}HP, ${n.scout.meleeAttack}atk, ${n.scout.meleeArmor}/${n.scout.pierceArmor}arm, spd=${n.scout.speed}, los=${n.scout.los}, rld=${n.scout.reloadTime}s) vs OEL(obj=${o.scout.objectId}, cls=${o.scout.unitClass}, dist=${o.scout.distFromTc}t, ${o.scout.hp}HP, ${o.scout.meleeAttack}atk, ${o.scout.meleeArmor}/${o.scout.pierceArmor}arm, spd=${o.scout.speed}, los=${o.scout.los}, rld=${o.scout.reloadTime}s)`,
    `  Gates Summary : regression=${s.regressionPassed}/${s.regressionPassed + s.regressionFailed} (${s.regressionGateOk ? 'PASS' : 'FAIL'}), calibration=${s.calibrationAligned} aligned / ${s.calibrationGaps} gaps`,
  ];
  for (const g of report.gates) {
    lines.push(`    [${g.status.toUpperCase()}] (${g.tier}) ${g.id}: DE=${g.native} | OEL=${g.oel} | delta=${g.delta ?? '-'}`);
  }
  return lines.join('\n');
}

function runOelSampler(dataArg) {
  const scriptPath = join(HERE, 'sim_inca_samples.mts');
  const args = ['tsx', scriptPath];
  if (dataArg) args.push('--data', dataArg);
  const res = spawnSync(
    process.platform === 'win32' ? 'npx.cmd' : 'npx',
    args,
    { cwd: REPO_ROOT, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
  );
  if (res.status !== 0) {
    throw new Error(`sim_inca_samples.mts failed (exit ${res.status}): ${res.stderr || res.stdout}`);
  }
  return JSON.parse(res.stdout);
}

function main(argv) {
  const jsonMode = argv.includes('--json');
  const strictMode = argv.includes('--strict');
  if (argv.includes('--help') || argv.includes('-h')) {
    console.error(
      'Usage: node tools/native-telemetry/compare_inca.mjs [--json] [--strict] [--data <manifest|fallback>] [<OEL322Inca.xsdat> <oel-inca-samples.json>]',
    );
    process.exit(2);
  }
  let dataArg = null;
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--json' || a === '--strict') continue;
    if (a === '--data') { dataArg = argv[++i]; continue; }
    if (a.startsWith('-')) {
      console.error(`Unknown flag: ${a}`);
      process.exit(2);
    }
    positional.push(a);
  }
  if (positional.length !== 0 && positional.length !== 2) {
    console.error('Expected either 0 positional args (golden + live sim_inca_samples) or 2 (<xsdat> <oel-json>)');
    process.exit(2);
  }

  const nativePath = positional[0] ?? join(REPO_ROOT, '.local', 'native-telemetry', 'golden', 'OEL322Inca.xsdat');
  if (!existsSync(nativePath)) {
    console.error(`Inca golden capture not found: ${nativePath}`);
    process.exit(1);
  }
  const native = validateIncaFile(nativePath);
  if (!native.ok) {
    console.error(`inca probe is not a valid complete stream: ${nativePath}`);
    for (const err of native.errors) console.error(`  - ${err}`);
    process.exit(1);
  }

  const oelRaw = positional[1] ? readFileSync(positional[1], 'utf8') : runOelSampler(dataArg);
  const oel = parseOelIncaSamples(oelRaw);
  if (!oel.ok) {
    console.error('OEL inca samples are not valid:');
    for (const err of oel.errors) console.error(`  - ${err}`);
    process.exit(1);
  }

  const report = compareInca(native.summary, oel.samples);
  if (jsonMode) console.log(JSON.stringify(report, null, 2));
  else console.log(formatHumanReport(report));

  if (!report.summary.regressionGateOk) process.exit(1);
  if (strictMode && !report.summary.allCalibrationAligned) process.exit(1);
  process.exit(0);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2));
}
