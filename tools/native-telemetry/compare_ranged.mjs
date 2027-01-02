#!/usr/bin/env node
// compare_ranged.mjs - differential comparison of a validated OEL272Ranged.xs
// (.xsdat) stream against OEL simulation ranged Archer samples (#272 + #349).
//
//   node tools/native-telemetry/compare_ranged.mjs [--json] \
//     <OEL272Ranged.xsdat> <oel-ranged-samples.json>
//
// Compares:
//   - P1 Archer DAT objectId (4) & starting HP (30) parity across all 5 slots;
//   - sealed firing corridor invariant (zero melee walk / bounded displacement);
//   - per-arrow HP damage (4 HP vs 0 pierce armor), first-hit latency (frame
//     delay + projectile flight), single-attacker firing interval (~2.0s),
//     effective hit interval including 80% accuracy miss gaps, 1v1 TTK, and
//     5v5 P1 kills & P1 casualties (P2 kills);
//   - flywheel-compatible two-tier gates (`regression-gate` vs
//     `calibration-target`) ready for flywheel.mjs integration.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ARCHER_OBJECT_ID, PIN_COUNT, validateRangedFile } from './validate_ranged.mjs';

export const OEL_RANGED_FORMAT = 'oel-ranged-samples/1';

export const RANGED_TOLERANCES = {
  startingHp: { relative: 0.0, absolute: 0.01 },
  perArrowDamage: { relative: 0.05, absolute: 0.5 },
  firingIntervalSeconds: { relative: 0.15, absolute: 0.35 },
  firstHitLatencySeconds: { relative: 0.5, absolute: 1.5 },
  effectiveHitIntervalSeconds: { relative: 0.25, absolute: 0.6 },
  ttkSeconds: { relative: 0.25, absolute: 3.5 },
  killsDelta: { relative: 0.4, absolute: 2 },
  maxDisplacementTiles: { relative: 0.5, absolute: 1.25 },
};

function round3(value) {
  return Math.round(value * 1000) / 1000;
}

function median(values) {
  if (!values || values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? round3(sorted[mid])
    : round3((sorted[mid - 1] + sorted[mid]) / 2);
}

function mean(values) {
  if (!values || values.length === 0) return null;
  return round3(values.reduce((sum, v) => sum + v, 0) / values.length);
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function estimateSingleArrowDamage(nonLethalDeltas, allDeltas) {
  const pool = nonLethalDeltas.length > 0 ? nonLethalDeltas : allDeltas;
  if (pool.length === 0) return null;
  const counts = new Map();
  for (const d of pool) {
    const key = round3(d);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const unique = [...counts.keys()].sort((a, b) => a - b);
  const smallest = unique[0];
  if (unique.length === 1) return smallest;
  const multiplesCount = pool.filter((d) => {
    const ratio = d / smallest;
    return ratio >= 0.95 && Math.abs(ratio - Math.round(ratio)) <= 0.1;
  }).length;
  if ((counts.get(smallest) ?? 0) >= 2 && multiplesCount / pool.length >= 0.7) {
    return smallest;
  }
  return median(pool);
}

/** Parse and shape-check the 'oel-ranged-samples/1' JSON document. */
export function parseOelRangedSamples(input) {
  const errors = [];
  let parsed = input;
  if (typeof input === 'string') {
    try {
      parsed = JSON.parse(input);
    } catch (error) {
      return { ok: false, errors: [`OEL ranged samples JSON is not parseable: ${error.message}`], samples: null };
    }
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { ok: false, errors: ['OEL ranged samples must be a JSON object'], samples: null };
  }
  if (parsed.format !== OEL_RANGED_FORMAT) {
    errors.push(`OEL ranged samples format must be ${OEL_RANGED_FORMAT}, got ${String(parsed.format)}`);
  }
  if (!Array.isArray(parsed.samples) || parsed.samples.length < 2) {
    errors.push('OEL ranged samples must hold a samples array with at least two samples');
  }
  if (errors.length > 0) return { ok: false, errors, samples: null };

  for (const [index, sample] of parsed.samples.entries()) {
    const where = `sample ${index}`;
    if (!isFiniteNumber(sample.seq) || !isFiniteNumber(sample.second)) {
      errors.push(`${where}: seq and second must be numbers`);
    }
    if (!isFiniteNumber(sample.p1AliveArchers) || sample.p1AliveArchers < 0) {
      errors.push(`${where}: p1AliveArchers must be a non-negative number`);
    }
    if (!isFiniteNumber(sample.p1InitialArchers) || sample.p1InitialArchers !== PIN_COUNT) {
      errors.push(`${where}: p1InitialArchers must be ${PIN_COUNT}`);
    }
    if (!isFiniteNumber(sample.p1Kills) || sample.p1Kills < 0) {
      errors.push(`${where}: p1Kills must be a non-negative number`);
    }
    if (!Array.isArray(sample.actors) || sample.actors.length !== PIN_COUNT) {
      errors.push(`${where}: actors must be an array of length ${PIN_COUNT}`);
    } else {
      for (const [slot, actor] of sample.actors.entries()) {
        const aWhere = `${where} actor ${slot}`;
        if (!isFiniteNumber(actor.id)) errors.push(`${aWhere}: id must be a number`);
        if (!isFiniteNumber(actor.objectId) || actor.objectId < 0) {
          errors.push(`${aWhere}: objectId must be a non-negative number`);
        }
        if (actor.missing === true) continue;
        if (!isFiniteNumber(actor.x) || !isFiniteNumber(actor.y)) {
          errors.push(`${aWhere}: x and y must be numbers`);
        }
        if (!isFiniteNumber(actor.hp) || actor.hp < 0) {
          errors.push(`${aWhere}: hp must be a non-negative number`);
        }
      }
    }
    if (errors.length >= 32) break;
  }
  if (errors.length > 0) return { ok: false, errors, samples: null };
  return { ok: true, errors: [], samples: parsed };
}

/** Compute summary metrics from an OEL ranged sample stream in the same shape as validateRanged. */
export function oelRangedMetrics(doc) {
  const first = doc.samples[0];
  const last = doc.samples[doc.samples.length - 1];
  const killEventSeconds = [];
  const p1DeathEventSeconds = [];
  let minAlive = first.p1AliveArchers;

  for (let i = 1; i < doc.samples.length; i += 1) {
    if (doc.samples[i].p1Kills > doc.samples[i - 1].p1Kills + 0.5) {
      const gained = Math.round(doc.samples[i].p1Kills - doc.samples[i - 1].p1Kills);
      for (let k = 0; k < gained; k += 1) killEventSeconds.push(doc.samples[i].second);
    }
    if (doc.samples[i].p1AliveArchers < doc.samples[i - 1].p1AliveArchers) {
      const lost = doc.samples[i - 1].p1AliveArchers - doc.samples[i].p1AliveArchers;
      for (let d = 0; d < lost; d += 1) p1DeathEventSeconds.push(doc.samples[i].second);
    }
    if (doc.samples[i].p1AliveArchers < minAlive) minAlive = doc.samples[i].p1AliveArchers;
  }

  const actors = Array.from({ length: PIN_COUNT }, (_, slot) => {
    let liveFrames = 0;
    let aliveHpFrames = 0;
    let missingFrames = 0;
    let distanceTiles = 0;
    let maxDisplacementTiles = 0;
    let stationarySamples = 0;
    let firstPos = null;
    let prevPos = null;
    let firstHp = null;
    let lastHp = null;
    let minHp = Infinity;
    let maxHp = -Infinity;
    let prevHp = null;
    let deathSecond = null;
    let wasEverLive = false;
    const objectIds = new Set();
    const hpSequence = [];
    const hitEvents = [];
    const stepByFrame = new Map();

    for (let sIdx = 0; sIdx < doc.samples.length; sIdx += 1) {
      const sample = doc.samples[sIdx];
      const a = sample.actors[slot];
      objectIds.add(a.objectId);
      if (a.missing === true) {
        missingFrames += 1;
        if (wasEverLive && deathSecond === null) {
          deathSecond = sample.second;
          if (prevHp !== null && prevHp > 0) {
            hitEvents.push({
              frameIndex: sIdx,
              second: sample.second,
              fromHp: prevHp,
              toHp: 0,
              damage: round3(prevHp),
              lethal: true,
            });
            hpSequence.push(0);
            minHp = 0;
          }
        }
        prevPos = null;
        prevHp = null;
        continue;
      }
      liveFrames += 1;
      wasEverLive = true;
      const hpVal = round3(a.hp);
      if (hpVal > 0) aliveHpFrames += 1;
      if (firstHp === null) firstHp = hpVal;
      lastHp = hpVal;
      if (hpVal < minHp) minHp = hpVal;
      if (hpVal > maxHp) maxHp = hpVal;
      if (!firstPos) firstPos = { x: a.x, y: a.y };
      let step = 0;
      if (prevPos) {
        step = Math.hypot(a.x - prevPos.x, a.y - prevPos.y);
        distanceTiles += step;
        if (step <= 0.05) stationarySamples += 1;
      }
      const disp = Math.hypot(a.x - firstPos.x, a.y - firstPos.y);
      if (disp > maxDisplacementTiles) maxDisplacementTiles = disp;
      stepByFrame.set(sIdx, step);
      prevPos = { x: a.x, y: a.y };
      if (hpSequence.length === 0 || Math.abs(hpSequence[hpSequence.length - 1] - hpVal) > 1e-3) {
        hpSequence.push(hpVal);
      }
      if (prevHp !== null && hpVal < prevHp - 1e-3) {
        hitEvents.push({
          frameIndex: sIdx,
          second: sample.second,
          fromHp: prevHp,
          toHp: hpVal,
          damage: round3(prevHp - hpVal),
          lethal: hpVal <= 1e-3,
        });
      }
      if (hpVal <= 0 && deathSecond === null) deathSecond = sample.second;
      prevHp = hpVal;
    }

    const deltas = hitEvents.map((ev) => ev.damage);
    const nonLethalDeltas = hitEvents.filter((ev) => !ev.lethal).map((ev) => ev.damage);
    const stationaryIntervals = [];
    const reloadIntervals = [];
    for (let i = 1; i < hitEvents.length; i += 1) {
      const prevEv = hitEvents[i - 1];
      const curEv = hitEvents[i];
      const dt = curEv.second - prevEv.second;
      let stayedStationary = true;
      for (let fi = prevEv.frameIndex + 1; fi <= curEv.frameIndex; fi += 1) {
        const st = stepByFrame.get(fi);
        if (st !== undefined && st > 0.25) {
          stayedStationary = false;
          break;
        }
      }
      if (stayedStationary && dt > 0 && dt <= 5) {
        stationaryIntervals.push(dt);
        if (dt >= 1.5 && dt <= 3.0) reloadIntervals.push(dt);
      }
    }

    return {
      slot,
      objectIds: [...objectIds],
      liveFrames,
      aliveHpFrames,
      missingFrames,
      distanceTiles: round3(distanceTiles),
      maxDisplacementTiles: round3(maxDisplacementTiles),
      stationarySamples,
      startingHp: firstHp !== null ? round3(firstHp) : null,
      endingHp: lastHp !== null ? round3(lastHp) : null,
      hpLoss: firstHp !== null && Number.isFinite(minHp) ? round3(Math.max(0, firstHp - minHp)) : null,
      hpSequence,
      deathSecond,
      hits: {
        count: hitEvents.length,
        firstHitSecond: hitEvents[0]?.second ?? null,
        deltas,
        nonLethalDeltas,
        singleArrowDamage: estimateSingleArrowDamage(nonLethalDeltas, deltas),
        reloadIntervals,
        stationaryIntervals,
        medianReloadInterval: median(reloadIntervals),
        meanEffectiveInterval: mean(stationaryIntervals),
      },
    };
  });

  const allDeltas = actors.flatMap((a) => a.hits.deltas);
  const allNonLethalDeltas = actors.flatMap((a) => a.hits.nonLethalDeltas);
  const streamPerArrowDamage = estimateSingleArrowDamage(allNonLethalDeltas, allDeltas);
  const firstHits = actors.map((a) => a.hits.firstHitSecond).filter((v) => v !== null);
  const streamFirstHitSecond = firstHits.length > 0 ? Math.min(...firstHits) : null;
  const streamFirstHitLatency = streamFirstHitSecond !== null
    ? round3(streamFirstHitSecond - first.second)
    : null;

  const ensemble = doc.cadence?.archerMultiSeed1v1 ?? null;
  const duel1v1 = doc.cadence?.archer1v1 ?? null;
  const perArrowDamage = ensemble?.perArrowDamage ?? duel1v1?.perArrowDamage ?? streamPerArrowDamage;
  const singleAttackerIntervalSeconds = ensemble?.meanShotIntervalSeconds
    ?? duel1v1?.meanShotIntervalSeconds
    ?? median(actors.flatMap((a) => a.hits.reloadIntervals));
  const effectiveHitIntervalSeconds = ensemble?.meanHitIntervalSeconds
    ?? duel1v1?.meanHitIntervalSeconds
    ?? mean(actors.flatMap((a) => a.hits.stationaryIntervals));
  const firstHitLatencySeconds = ensemble?.meanFirstHitSeconds
    ?? duel1v1?.firstHitSeconds
    ?? streamFirstHitLatency;
  const ttkSeconds = ensemble?.meanTtkSeconds ?? duel1v1?.timeToKillSeconds ?? null;
  const maxArcherDisplacementTiles = round3(
    Math.max(0, ...actors.map((a) => a.maxDisplacementTiles)),
  );

  return {
    secondsSpan: last.second - first.second,
    frames: doc.samples.length,
    rulesOrigin: doc.rulesOrigin ?? 'unknown',
    separationTiles: doc.separationTiles ?? 3.0,
    p1AliveArchers: {
      start: first.p1AliveArchers,
      end: last.p1AliveArchers,
      min: minAlive,
      initial: first.p1InitialArchers,
      casualties: Math.max(0, first.p1AliveArchers - last.p1AliveArchers),
      deathEventSeconds: p1DeathEventSeconds,
    },
    p1Kills: {
      start: round3(first.p1Kills),
      end: round3(last.p1Kills),
      delta: round3(last.p1Kills - first.p1Kills),
      killEventSeconds,
    },
    actors,
    rangedCadence: {
      totalHitEvents: allDeltas.length,
      perArrowDamage,
      streamPerArrowDamage,
      firstHitSecond: streamFirstHitSecond,
      firstHitLatencySeconds,
      streamFirstHitLatency,
      singleAttackerIntervalSeconds,
      effectiveHitIntervalSeconds,
      empiricalHitRateEstimate: ensemble?.meanEmpiricalHitRate ?? duel1v1?.empiricalHitRate ?? null,
      deathToZeroObserved: actors.some((a) => a.deathSecond !== null),
      firstKillSecond: killEventSeconds[0] ?? null,
      medianKillSecond: median(killEventSeconds),
      ttkSeconds,
      maxArcherDisplacementTiles,
    },
    cadence: doc.cadence ?? null,
  };
}

function nativeRangedMetrics(summary) {
  return {
    secondsSpan: summary.measuredSeconds.span,
    frames: summary.frames,
    p1AliveArchers: summary.p1AliveArchers,
    p1Kills: summary.p1Kills,
    actors: summary.actors.map((actor) => ({
      slot: actor.slot,
      objectIds: actor.objectIds,
      liveFrames: actor.liveFrames,
      aliveHpFrames: actor.aliveHpFrames,
      missingFrames: actor.missingFrames,
      distanceTiles: actor.distanceTiles,
      maxDisplacementTiles: actor.maxDisplacementTiles,
      stationarySamples: actor.stationarySamples,
      startingHp: actor.startingHp,
      endingHp: actor.endingHp,
      hpLoss: actor.hpLoss,
      hpSequence: actor.hpSequence ?? [],
      deathSecond: actor.deathSecond ?? null,
      hits: actor.hits ?? null,
    })),
    rangedCadence: summary.rangedCadence ?? null,
  };
}

function verdictFor(metric, nativeValue, oelValue) {
  const tol = RANGED_TOLERANCES[metric];
  if (nativeValue === null || oelValue === null || nativeValue === undefined || oelValue === undefined) {
    return { native: nativeValue ?? null, oel: oelValue ?? null, delta: null, verdict: 'missing-coverage' };
  }
  const delta = round3(nativeValue - oelValue);
  const allowed = Math.max(tol.absolute, tol.relative * Math.abs(oelValue));
  return {
    native: round3(nativeValue),
    oel: round3(oelValue),
    delta,
    verdict: Math.abs(delta) <= allowed ? 'within-tolerance' : 'delta',
  };
}

function isRangedEngaged(side) {
  if (side.p1Kills.delta > 0) return true;
  if (side.p1AliveArchers.casualties > 0) return true;
  return side.actors.some((a) => (a.hpLoss ?? 0) > 0 || a.missingFrames > 0);
}

/** Compare a validated native OEL272Ranged summary against parsed OEL ranged samples. */
export function compareRanged(nativeSummary, oelDoc) {
  const native = nativeRangedMetrics(nativeSummary);
  const oel = oelRangedMetrics(oelDoc);

  const nativeEngaged = isRangedEngaged(native);
  const oelEngaged = isRangedEngaged(oel);
  let engagementCoverage = 'both-stationary-baseline';
  if (nativeEngaged && oelEngaged) engagementCoverage = 'active-ranged-combat';
  else if (!nativeEngaged && oelEngaged) engagementCoverage = 'native-stationary-baseline';
  else if (nativeEngaged && !oelEngaged) engagementCoverage = 'native-only-combat';

  const actors = Array.from({ length: PIN_COUNT }, (_, slot) => {
    const n = native.actors[slot];
    const o = oel.actors[slot];
    const objectIdMatch = n.objectIds.some((id) => o.objectIds.includes(id))
      && n.objectIds.includes(ARCHER_OBJECT_ID);
    return {
      slot,
      objectIdMatch,
      native: n,
      oel: o,
      metrics: {
        startingHp: verdictFor('startingHp', n.startingHp, o.startingHp),
        maxDisplacementTiles: verdictFor('maxDisplacementTiles', n.maxDisplacementTiles, o.maxDisplacementTiles),
      },
    };
  });

  const nrc = native.rangedCadence;
  const orc = oel.rangedCadence;
  const active = engagementCoverage === 'active-ranged-combat';

  const killsMetric = active
    ? verdictFor('killsDelta', native.p1Kills.delta, oel.p1Kills.delta)
    : { native: native.p1Kills.delta, oel: oel.p1Kills.delta, delta: round3(native.p1Kills.delta - oel.p1Kills.delta), verdict: 'baseline-only' };
  const damageMetric = active
    ? verdictFor('perArrowDamage', nrc?.perArrowDamage ?? null, orc?.perArrowDamage ?? null)
    : { native: null, oel: orc?.perArrowDamage ?? null, delta: null, verdict: 'missing-coverage' };
  const firingIntervalMetric = active
    ? verdictFor('firingIntervalSeconds', nrc?.singleAttackerIntervalSeconds ?? null, orc?.singleAttackerIntervalSeconds ?? null)
    : { native: null, oel: orc?.singleAttackerIntervalSeconds ?? null, delta: null, verdict: 'missing-coverage' };
  const firstHitLatencyMetric = active
    ? verdictFor('firstHitLatencySeconds', nrc?.firstHitLatencySeconds ?? null, orc?.firstHitLatencySeconds ?? null)
    : { native: null, oel: orc?.firstHitLatencySeconds ?? null, delta: null, verdict: 'missing-coverage' };
  const effectiveIntervalMetric = active
    ? verdictFor('effectiveHitIntervalSeconds', nrc?.effectiveHitIntervalSeconds ?? null, orc?.effectiveHitIntervalSeconds ?? null)
    : { native: null, oel: orc?.effectiveHitIntervalSeconds ?? null, delta: null, verdict: 'missing-coverage' };
  const nativeTtk = nrc?.implied1v1EffectiveTtkSeconds ?? nrc?.medianKillSecond ?? null;
  const oelTtk = orc?.ttkSeconds ?? null;
  const ttkMetric = active
    ? verdictFor('ttkSeconds', nativeTtk, oelTtk)
    : { native: null, oel: oelTtk, delta: null, verdict: 'missing-coverage' };
  const displacementMetric = verdictFor(
    'maxDisplacementTiles',
    nrc?.maxArcherDisplacementTiles ?? null,
    orc?.maxArcherDisplacementTiles ?? null,
  );

  const rosterOk = actors.every(
    (a) => a.objectIdMatch && a.metrics.startingHp.verdict === 'within-tolerance',
  );
  const sealedCorridorOk = (nrc?.maxArcherDisplacementTiles ?? Infinity) <= 2.5
    && (orc?.maxArcherDisplacementTiles ?? Infinity) <= 2.5;

  const oelDuel = oel.cadence?.archer1v1 ?? null;
  const oelVsMil = oel.cadence?.archerVsMilitia ?? null;
  const oelChecks = oel.cadence ? {
    archer1v1KillsDeterministically: oelDuel?.timeToKillSeconds !== null,
    archerPerArrowDamageExact: oelDuel?.perArrowDamage === 4,
    archerReloadExact: oelDuel?.meanShotIntervalSeconds !== null
      && Math.abs(oelDuel.meanShotIntervalSeconds - 2.0) <= 0.1,
    archerReleaseAndFlightPositive: (oelDuel?.firstShotSeconds ?? 0) >= 0.3
      && (oelDuel?.projectileFlightSeconds ?? 0) >= 0.3,
    archerVsMilitiaArmorSubtracted: oelVsMil?.perArrowDamage === 3
      && oelVsMil?.timeToKillSeconds !== null,
  } : null;
  const oelCadenceOk = oelChecks
    ? Object.values(oelChecks).every(Boolean)
    : false;

  const liveRangedCadenceVerified = active
    && (native.p1Kills.delta >= 1 || native.p1AliveArchers.casualties >= 1)
    && damageMetric.verdict === 'within-tolerance'
    && firingIntervalMetric.verdict === 'within-tolerance'
    && sealedCorridorOk;

  // Flywheel-compatible two-tier gates (`regression-gate` vs `calibration-target`)
  const gates = [
    {
      id: 'ranged.roster_hp_parity',
      suite: 'ranged',
      issue: '#272',
      tier: 'regression-gate',
      metric: 'Archer DAT id (4) & starting HP (30) parity across 5 slots',
      native: `${native.actors.filter((a) => a.objectIds.includes(ARCHER_OBJECT_ID)).length}/${PIN_COUNT}@${native.actors[0]?.startingHp ?? '?'}HP`,
      oel: `${oel.actors.filter((a) => a.objectIds.includes(ARCHER_OBJECT_ID)).length}/${PIN_COUNT}@${oel.actors[0]?.startingHp ?? '?'}HP`,
      delta: 0,
      threshold: 'all 5 slots obj=4 & HP=30',
      status: rosterOk ? 'pass' : 'fail',
    },
    {
      id: 'ranged.oel_projectile_cadence',
      suite: 'ranged',
      issue: '#272',
      tier: 'regression-gate',
      metric: 'OEL Archer 1v1 & Archer-vs-Militia ranged cadence invariants',
      native: active ? (liveRangedCadenceVerified ? 'live-verified-ranged' : 'active-needs-calibration') : 'awaiting-active-de-capture',
      oel: oelDuel
        ? `dmg=${oelDuel.perArrowDamage}HP reload=${oelDuel.meanShotIntervalSeconds}s flight=${oelDuel.projectileFlightSeconds}s vsMil=${oelVsMil?.perArrowDamage}HP`
        : 'n/a',
      delta: null,
      threshold: 'all 5 OEL ranged invariants true',
      status: oelCadenceOk ? 'pass' : 'fail',
    },
    {
      id: 'ranged.sealed_corridor_no_melee',
      suite: 'ranged',
      issue: '#272',
      tier: 'regression-gate',
      metric: 'Sealed ranged corridor max displacement (t, zero melee walk)',
      native: nrc?.maxArcherDisplacementTiles ?? null,
      oel: orc?.maxArcherDisplacementTiles ?? null,
      delta: displacementMetric.delta,
      threshold: 'DE & OEL <= 2.5t (no melee overlap)',
      status: sealedCorridorOk ? 'pass' : 'fail',
    },
    {
      id: 'ranged.per_arrow_damage_hp',
      suite: 'ranged',
      issue: '#272',
      tier: 'regression-gate',
      metric: 'Archer per-arrow HP damage (HP/arrow)',
      native: damageMetric.native,
      oel: damageMetric.oel,
      delta: damageMetric.delta,
      threshold: 'within 5% + 0.5 HP (4 HP/arrow vs 0 pierce armor)',
      status: !active ? 'missing' : (damageMetric.verdict === 'within-tolerance' ? 'pass' : 'fail'),
    },
    {
      id: 'ranged.firing_interval_seconds',
      suite: 'ranged',
      issue: '#272',
      tier: 'regression-gate',
      metric: 'Archer single-attacker reload firing interval (s)',
      native: firingIntervalMetric.native,
      oel: firingIntervalMetric.oel,
      delta: firingIntervalMetric.delta,
      threshold: 'within 15% + 0.35s (~2.0s)',
      status: !active ? 'missing' : (firingIntervalMetric.verdict === 'within-tolerance' ? 'pass' : 'fail'),
    },
    {
      id: 'ranged.first_hit_latency_seconds',
      suite: 'ranged',
      issue: '#272',
      tier: 'calibration-target',
      metric: 'First-hit latency (frame delay + projectile flight, s)',
      native: firstHitLatencyMetric.native,
      oel: firstHitLatencyMetric.oel,
      delta: firstHitLatencyMetric.delta,
      threshold: 'within 50% + 1.5s of OEL (~0.75s, 1 Hz quantized)',
      status: !active ? 'missing'
        : firstHitLatencyMetric.verdict === 'within-tolerance' ? 'pass'
          : firstHitLatencyMetric.verdict === 'missing-coverage' ? 'missing' : 'gap',
    },
    {
      id: 'ranged.effective_hit_interval_seconds',
      suite: 'ranged',
      issue: '#349',
      tier: 'calibration-target',
      metric: 'Effective hit interval incl. 80% accuracy misses (s)',
      native: effectiveIntervalMetric.native,
      oel: effectiveIntervalMetric.oel,
      delta: effectiveIntervalMetric.delta,
      threshold: 'within 25% + 0.6s of OEL',
      status: !active ? 'missing'
        : effectiveIntervalMetric.verdict === 'within-tolerance' ? 'pass'
          : effectiveIntervalMetric.verdict === 'missing-coverage' ? 'missing' : 'gap',
    },
    {
      id: 'ranged.archer_1v1_ttk_seconds',
      suite: 'ranged',
      issue: '#272',
      tier: 'calibration-target',
      metric: 'Archer 1v1 implied TTK (s)',
      native: ttkMetric.native,
      oel: ttkMetric.oel,
      delta: ttkMetric.delta,
      threshold: 'within 25% + 3.5s of OEL',
      status: !active ? 'missing'
        : ttkMetric.verdict === 'within-tolerance' ? 'pass'
          : ttkMetric.verdict === 'missing-coverage' ? 'missing' : 'gap',
    },
    {
      id: 'ranged.active_engagement_coverage',
      suite: 'ranged',
      issue: '#272',
      tier: 'calibration-target',
      metric: 'DE active ranged duel kills, casualties & cadence coverage',
      native: active
        ? `active (kills=+${native.p1Kills.delta}, lost=${native.p1AliveArchers.casualties}, -${nrc?.perArrowDamage ?? '?'}HP@${nrc?.singleAttackerIntervalSeconds ?? '?'}s)`
        : `${engagementCoverage} (kills=+${native.p1Kills.delta})`,
      oel: `kills=+${oel.p1Kills.delta}, lost=${oel.p1AliveArchers.casualties}, -${orc?.perArrowDamage ?? '?'}HP@${orc?.singleAttackerIntervalSeconds ?? '?'}s`,
      delta: killsMetric.delta,
      threshold: 'active ranged combat with kills/casualties, -4HP/arrow & ~2.0s cadence',
      status: liveRangedCadenceVerified ? 'pass' : 'gap',
    },
  ];

  const regressionFailed = gates.filter((g) => g.tier === 'regression-gate' && g.status === 'fail').length;
  const calibrationGaps = gates.filter((g) => g.tier === 'calibration-target' && g.status === 'gap').length;

  return {
    ok: true,
    engagementCoverage,
    tolerances: RANGED_TOLERANCES,
    native,
    oel,
    actors,
    ranged: {
      killsDelta: killsMetric,
      perArrowDamage: damageMetric,
      firingIntervalSeconds: firingIntervalMetric,
      firstHitLatencySeconds: firstHitLatencyMetric,
      effectiveHitIntervalSeconds: effectiveIntervalMetric,
      ttkSeconds: ttkMetric,
      maxDisplacementTiles: displacementMetric,
    },
    cadenceAudit: oel.cadence ? {
      rulesOrigin: oel.rulesOrigin,
      archer1v1: oel.cadence.archer1v1,
      archerMultiSeed1v1: oel.cadence.archerMultiSeed1v1,
      archerVsMilitia: oel.cadence.archerVsMilitia,
      checks: oelChecks,
      nativeRangedCadenceVerified: liveRangedCadenceVerified,
      nativeRangedParity: !active
        ? 'awaiting-active-de-capture'
        : (liveRangedCadenceVerified ? 'live-verified-ranged' : 'active-capture-needs-calibration'),
    } : null,
    gates,
    gateSummary: {
      regressionGateOk: regressionFailed === 0,
      regressionFailed,
      calibrationGaps,
    },
  };
}

function formatHumanReport(report) {
  const nrc = report.native.rangedCadence;
  const orc = report.oel.rangedCadence;
  const lines = [
    `RANGED-272 COMPARISON [${report.engagementCoverage}]:`,
    `  Span       : Native ${report.native.secondsSpan}s (${report.native.frames} frames) vs OEL ${report.oel.secondsSpan}s (${report.oel.frames} frames, rules=${report.oel.rulesOrigin})`,
    `  P1 Archers : Native alive ${report.native.p1AliveArchers.start}->${report.native.p1AliveArchers.end} (lost=${report.native.p1AliveArchers.casualties}) vs OEL alive ${report.oel.p1AliveArchers.start}->${report.oel.p1AliveArchers.end} (lost=${report.oel.p1AliveArchers.casualties})`,
    `  P1 Kills   : Native +${report.native.p1Kills.delta} (events=[${report.native.p1Kills.killEventSeconds.join(',')}]) vs OEL +${report.oel.p1Kills.delta} (events=[${report.oel.p1Kills.killEventSeconds.join(',')}]) -> ${report.ranged.killsDelta.verdict}`,
    `  Cadence    : dmg=${nrc?.perArrowDamage ?? 'n/a'}/${orc?.perArrowDamage ?? 'n/a'}HP (${report.ranged.perArrowDamage.verdict}) reload=${nrc?.singleAttackerIntervalSeconds ?? 'n/a'}s/${orc?.singleAttackerIntervalSeconds ?? 'n/a'}s (${report.ranged.firingIntervalSeconds.verdict}) effInt=${nrc?.effectiveHitIntervalSeconds ?? 'n/a'}s/${orc?.effectiveHitIntervalSeconds ?? 'n/a'}s (${report.ranged.effectiveHitIntervalSeconds.verdict}) 1stHitLat=${nrc?.firstHitLatencySeconds ?? 'n/a'}s/${orc?.firstHitLatencySeconds ?? 'n/a'}s (${report.ranged.firstHitLatencySeconds.verdict}) 1v1TTK=${nrc?.implied1v1EffectiveTtkSeconds ?? 'n/a'}s/${orc?.ttkSeconds ?? 'n/a'}s (${report.ranged.ttkSeconds.verdict})`,
    `  Corridor   : maxDisp Native ${nrc?.maxArcherDisplacementTiles ?? 'n/a'}t vs OEL ${orc?.maxArcherDisplacementTiles ?? 'n/a'}t`,
  ];
  for (const a of report.actors) {
    const nHpPath = a.native.hpSequence?.length ? a.native.hpSequence.join('->') : 'n/a';
    lines.push(
      `  Slot ${a.slot}     : obj=[${a.native.objectIds.join(',')}]/[${a.oel.objectIds.join(',')}] (${a.objectIdMatch ? 'match' : 'mismatch'}) startHP=${a.native.startingHp}/${a.oel.startingHp} disp=${a.native.maxDisplacementTiles}t deHP=[${nHpPath}]`,
    );
  }
  lines.push('  Gates:');
  for (const g of report.gates) {
    lines.push(`    [${g.status.toUpperCase()}] (${g.tier}) ${g.id}: native=${g.native} oel=${g.oel} delta=${g.delta ?? 'n/a'}`);
  }
  return lines.join('\n');
}

function main(argv) {
  const jsonMode = argv.includes('--json');
  const positional = argv.filter((arg) => arg !== '--json');
  if (positional.length !== 2 || argv.includes('--help') || argv.includes('-h')) {
    console.error('Usage: node tools/native-telemetry/compare_ranged.mjs [--json] <OEL272Ranged.xsdat> <oel-ranged-samples.json>');
    process.exit(2);
  }
  const [rangedPath, oelPath] = positional;
  const native = validateRangedFile(rangedPath);
  if (!native.ok) {
    console.error(`ranged telemetry is not a valid complete stream: ${rangedPath}`);
    for (const error of native.errors) console.error(`  - ${error}`);
    process.exit(1);
  }
  const oel = parseOelRangedSamples(readFileSync(oelPath, 'utf8'));
  if (!oel.ok) {
    console.error(`OEL ranged samples are not valid: ${oelPath}`);
    for (const error of oel.errors) console.error(`  - ${error}`);
    process.exit(1);
  }
  const report = compareRanged(native.summary, oel.samples);
  if (jsonMode) console.log(JSON.stringify(report, null, 2));
  else console.log(formatHumanReport(report));
  process.exit(0);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2));
}
