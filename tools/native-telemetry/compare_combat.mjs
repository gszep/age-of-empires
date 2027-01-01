#!/usr/bin/env node
// compare_combat.mjs - comparison of a validated OEL272Combat.xs (.xsdat)
// stream against OEL simulation combat & alternate-attack samples (issue #272).
//
//   node tools/native-telemetry/compare_combat.mjs [--json] \
//     <OEL272Combat.xsdat> <oel-combat-samples.json>
//
// Compares:
//   - pinned actor roles (infantry/warship), DAT objectIds, starting HP,
//     HP loss trajectory, live survival frames, and movement / stationary
//     combat windows;
//   - P1 kill deltas and kill-event timing;
//   - explicitly distinguishes a stationary baseline capture (kills=0,
//     hpLoss=0, dist=0) from an active combat capture so missing combat
//     evidence is never misrepresented as parity;
//   - includes OEL's deterministic #272 alternate-attack & naval-recoil
//     cadence audit (reload period, graphic alternation, Stop/re-task
//     sequence retention) for automated regression gating.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { validateCombat272File } from './validate_combat_272.mjs';

export const OEL_COMBAT_FORMAT = 'oel-combat-samples/1';

export const COMBAT_TOLERANCES = {
  startingHp: { relative: 0.0, absolute: 0.01 },
  hpLoss: { relative: 0.25, absolute: 5 },
  killsDelta: { relative: 0.25, absolute: 1 },
  firstKillSecond: { relative: 0.25, absolute: 5 },
  liveFrames: { relative: 0.15, absolute: 10 },
};

function round3(value) {
  return Math.round(value * 1000) / 1000;
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

/** Parse and shape-check the 'oel-combat-samples/1' JSON document. */
export function parseOelCombatSamples(input) {
  const errors = [];
  let parsed = input;
  if (typeof input === 'string') {
    try {
      parsed = JSON.parse(input);
    } catch (error) {
      return { ok: false, errors: [`OEL combat samples JSON is not parseable: ${error.message}`], samples: null };
    }
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { ok: false, errors: ['OEL combat samples must be a JSON object'], samples: null };
  }
  if (parsed.format !== OEL_COMBAT_FORMAT) {
    errors.push(`OEL combat samples format must be ${OEL_COMBAT_FORMAT}, got ${String(parsed.format)}`);
  }
  if (!Array.isArray(parsed.samples) || parsed.samples.length < 2) {
    errors.push('OEL combat samples must hold a samples array with at least two samples');
  }
  if (errors.length > 0) return { ok: false, errors, samples: null };

  for (const [index, sample] of parsed.samples.entries()) {
    const where = `sample ${index}`;
    if (!isFiniteNumber(sample.seq) || !isFiniteNumber(sample.second)) {
      errors.push(`${where}: seq and second must be numbers`);
    }
    if (!isFiniteNumber(sample.p1Kills) || sample.p1Kills < 0) {
      errors.push(`${where}: p1Kills must be a non-negative number`);
    }
    if (!Array.isArray(sample.actors) || sample.actors.length !== 2) {
      errors.push(`${where}: actors must be an array of length 2`);
    } else {
      for (const [slot, actor] of sample.actors.entries()) {
        const aWhere = `${where} actor ${slot}`;
        if (!isFiniteNumber(actor.id)) errors.push(`${aWhere}: id must be a number`);
        if (actor.role !== 'infantry' && actor.role !== 'warship') {
          errors.push(`${aWhere}: role must be 'infantry' or 'warship'`);
        }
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

/** Compute summary metrics from an OEL combat sample stream in the same shape as validateCombat272. */
export function oelCombatMetrics(doc) {
  const first = doc.samples[0];
  const last = doc.samples[doc.samples.length - 1];
  const killEventSeconds = [];
  for (let i = 1; i < doc.samples.length; i += 1) {
    if (doc.samples[i].p1Kills > doc.samples[i - 1].p1Kills + 0.5) {
      killEventSeconds.push(doc.samples[i].second);
    }
  }
  const actors = [0, 1].map((slot) => {
    let liveFrames = 0;
    let missingFrames = 0;
    let distanceTiles = 0;
    let stationarySamples = 0;
    let prevPos = null;
    let firstHp = null;
    let lastHp = null;
    let minHp = Infinity;
    let maxHp = -Infinity;
    const objectIds = new Set();
    for (const sample of doc.samples) {
      const a = sample.actors[slot];
      objectIds.add(a.objectId);
      if (a.missing === true) {
        missingFrames += 1;
        prevPos = null;
        continue;
      }
      liveFrames += 1;
      if (firstHp === null) firstHp = a.hp;
      lastHp = a.hp;
      if (a.hp < minHp) minHp = a.hp;
      if (a.hp > maxHp) maxHp = a.hp;
      if (prevPos) {
        const step = Math.hypot(a.x - prevPos.x, a.y - prevPos.y);
        distanceTiles += step;
        if (step <= 0.05) stationarySamples += 1;
      }
      prevPos = { x: a.x, y: a.y };
    }
    return {
      slot,
      role: first.actors[slot].role,
      objectIds: [...objectIds],
      liveFrames,
      missingFrames,
      distanceTiles: round3(distanceTiles),
      stationarySamples,
      startingHp: firstHp !== null ? round3(firstHp) : null,
      endingHp: lastHp !== null ? round3(lastHp) : null,
      hpLoss: firstHp !== null && Number.isFinite(minHp) ? round3(Math.max(0, firstHp - minHp)) : null,
      attrHeld: liveFrames > 0 ? { min: round3(minHp), max: round3(maxHp) } : null,
    };
  });

  return {
    secondsSpan: last.second - first.second,
    frames: doc.samples.length,
    mode: doc.mode ?? 'unknown',
    rulesOrigin: doc.rulesOrigin ?? 'unknown',
    p1Kills: {
      start: round3(first.p1Kills),
      end: round3(last.p1Kills),
      delta: round3(last.p1Kills - first.p1Kills),
      killEventSeconds,
    },
    actors,
    cadence: doc.cadence ?? null,
  };
}

function nativeCombatMetrics(summary) {
  return {
    secondsSpan: summary.measuredSeconds.span,
    frames: summary.frames,
    p1Kills: summary.p1Kills,
    actors: summary.actors.map((actor) => {
      const startHp = actor.attrHeld ? actor.attrHeld.max : null;
      const hpLoss = actor.attrHeld ? round3(Math.max(0, actor.attrHeld.max - actor.attrHeld.min)) : null;
      return {
        slot: actor.slot,
        role: actor.role,
        objectIds: actor.objectIds,
        liveFrames: actor.liveFrames,
        missingFrames: actor.missingFrames,
        distanceTiles: actor.distanceTiles,
        stationarySamples: actor.stationarySamples,
        startingHp: startHp,
        hpLoss,
        attrHeld: actor.attrHeld,
      };
    }),
  };
}

function verdictFor(metric, nativeValue, oelValue) {
  const tol = COMBAT_TOLERANCES[metric];
  if (nativeValue === null || oelValue === null || nativeValue === undefined || oelValue === undefined) {
    return { delta: null, verdict: 'missing-coverage' };
  }
  const delta = round3(nativeValue - oelValue);
  const allowed = Math.max(tol.absolute, tol.relative * Math.abs(oelValue));
  return { delta, verdict: Math.abs(delta) <= allowed ? 'within-tolerance' : 'delta' };
}

function isEngaged(side) {
  if (side.p1Kills.delta > 0) return true;
  return side.actors.some((a) => (a.hpLoss ?? 0) > 0 || a.missingFrames > 0 || a.distanceTiles > 0.1);
}

/** Compare a validated native OEL272Combat summary against parsed OEL combat samples. */
export function compareCombat(nativeSummary, oelDoc) {
  const native = nativeCombatMetrics(nativeSummary);
  const oel = oelCombatMetrics(oelDoc);

  const nativeEngaged = isEngaged(native);
  const oelEngaged = isEngaged(oel);
  let engagementCoverage = 'both-stationary-baseline';
  if (nativeEngaged && oelEngaged) engagementCoverage = 'active-combat';
  else if (!nativeEngaged && oelEngaged) engagementCoverage = 'native-stationary-baseline';
  else if (nativeEngaged && !oelEngaged) engagementCoverage = 'native-only-combat';

  const actors = [0, 1].map((slot) => {
    const n = native.actors[slot];
    const o = oel.actors[slot];
    const roleMatch = n.role === o.role;
    const objectIdMatch = n.objectIds.some((id) => o.objectIds.includes(id));
    return {
      slot,
      roleMatch,
      objectIdMatch,
      native: n,
      oel: o,
      metrics: {
        startingHp: verdictFor('startingHp', n.startingHp, o.startingHp),
        hpLoss: engagementCoverage === 'active-combat'
          ? verdictFor('hpLoss', n.hpLoss, o.hpLoss)
          : { delta: n.hpLoss !== null && o.hpLoss !== null ? round3(n.hpLoss - o.hpLoss) : null, verdict: 'baseline-only' },
        liveFrames: engagementCoverage === 'active-combat'
          ? verdictFor('liveFrames', n.liveFrames, o.liveFrames)
          : { delta: n.liveFrames - o.liveFrames, verdict: 'baseline-only' },
      },
    };
  });

  const nativeFirstKill = native.p1Kills.killEventSeconds[0] ?? null;
  const oelFirstKill = oel.p1Kills.killEventSeconds[0] ?? null;
  const killsMetric = engagementCoverage === 'active-combat'
    ? verdictFor('killsDelta', native.p1Kills.delta, oel.p1Kills.delta)
    : { delta: round3(native.p1Kills.delta - oel.p1Kills.delta), verdict: 'baseline-only' };
  const firstKillMetric = engagementCoverage === 'active-combat'
    ? verdictFor('firstKillSecond', nativeFirstKill, oelFirstKill)
    : { delta: null, verdict: 'missing-coverage' };

  const cadenceAudit = oel.cadence ? {
    rulesOrigin: oel.rulesOrigin,
    militiaDuel: oel.cadence.militiaDuel,
    alternateInfantry: oel.cadence.alternateInfantry,
    warshipRecoil: oel.cadence.warshipRecoil,
    cannonGalleon: oel.cadence.cannonGalleon,
    checks: {
      militiaKillsDeterministically: oel.cadence.militiaDuel.timeToKillSeconds !== null,
      infantryAlternationOk: !oel.cadence.alternateInfantry.hasSecondAttackGraphic
        || (oel.cadence.alternateInfantry.alternationObserved
            && oel.cadence.alternateInfantry.stopRetaskPreservesSequence === true),
      warshipRecoilAlternationOk: !oel.cadence.warshipRecoil.hasSecondAttackGraphic
        || oel.cadence.warshipRecoil.alternationObserved,
      cannonGalleonAlternationOk: !oel.cadence.cannonGalleon.hasSecondAttackGraphic
        || oel.cadence.cannonGalleon.alternationObserved,
    },
    nativeAlternateAttackParity: engagementCoverage === 'active-combat'
      ? 'needs-frame-video-pairing'
      : 'awaiting-active-de-capture',
  } : null;

  return {
    ok: true,
    engagementCoverage,
    tolerances: COMBAT_TOLERANCES,
    native,
    oel,
    actors,
    combat: {
      killsDelta: killsMetric,
      firstKillSecond: firstKillMetric,
    },
    cadenceAudit,
  };
}

function formatHumanReport(report) {
  const lines = [
    `COMBAT-272 COMPARISON [${report.engagementCoverage}]:`,
    `  Span    : Native ${report.native.secondsSpan}s (${report.native.frames} frames) vs OEL ${report.oel.secondsSpan}s (${report.oel.frames} frames, mode=${report.oel.mode}, rules=${report.oel.rulesOrigin})`,
    `  Kills   : Native +${report.native.p1Kills.delta} (events=[${report.native.p1Kills.killEventSeconds.join(',')}]) vs OEL +${report.oel.p1Kills.delta} (events=[${report.oel.p1Kills.killEventSeconds.join(',')}]) -> ${report.combat.killsDelta.verdict}`,
  ];
  for (const a of report.actors) {
    lines.push(
      `  Slot ${a.slot}  : role=${a.native.role}/${a.oel.role} (${a.roleMatch ? 'match' : 'mismatch'}) obj=[${a.native.objectIds.join(',')}]/[${a.oel.objectIds.join(',')}] (${a.objectIdMatch ? 'match' : 'mismatch'}) startHP=${a.native.startingHp}/${a.oel.startingHp} (${a.metrics.startingHp.verdict}) hpLoss=${a.native.hpLoss}/${a.oel.hpLoss} (${a.metrics.hpLoss.verdict}) live=${a.native.liveFrames}/${a.oel.liveFrames}`,
    );
  }
  if (report.cadenceAudit) {
    const c = report.cadenceAudit;
    lines.push(`  #272 OEL Cadence Audit (${c.rulesOrigin}; native=${c.nativeAlternateAttackParity}):`);
    lines.push(`    militia duel       : HP=${c.militiaDuel.initialHp} reload=${c.militiaDuel.attackReloadSeconds}s hits=${c.militiaDuel.hitTicks.length} meanInt=${c.militiaDuel.meanIntervalSeconds}s TTK=${c.militiaDuel.timeToKillSeconds}s`);
    lines.push(`    alternate infantry : ${c.alternateInfantry.unitKind}(obj=${c.alternateInfantry.datId}) alt=${c.alternateInfantry.alternationObserved} seq=[${c.alternateInfantry.attackAnimations.join(',')}] stopRetask=${c.alternateInfantry.stopRetaskPreservesSequence}`);
    lines.push(`    warship recoil     : ${c.warshipRecoil.unitKind}(obj=${c.warshipRecoil.datId}) reload=${c.warshipRecoil.attackReloadSeconds}s alt=${c.warshipRecoil.alternationObserved} seq=[${c.warshipRecoil.attackAnimations.join(',')}]`);
    lines.push(`    cannon galleon     : obj=${c.cannonGalleon.datId} reload=${c.cannonGalleon.attackReloadSeconds}s alt=${c.cannonGalleon.alternationObserved} seq=[${c.cannonGalleon.attackAnimations.join(',')}]`);
  }
  return lines.join('\n');
}

function main(argv) {
  const jsonMode = argv.includes('--json');
  const positional = argv.filter((arg) => arg !== '--json');
  if (positional.length !== 2 || argv.includes('--help') || argv.includes('-h')) {
    console.error('Usage: node tools/native-telemetry/compare_combat.mjs [--json] <OEL272Combat.xsdat> <oel-combat-samples.json>');
    process.exit(2);
  }
  const [combatPath, oelPath] = positional;
  const native = validateCombat272File(combatPath);
  if (!native.ok) {
    console.error(`combat canary is not a valid complete stream: ${combatPath}`);
    for (const error of native.errors) console.error(`  - ${error}`);
    process.exit(1);
  }
  const oel = parseOelCombatSamples(readFileSync(oelPath, 'utf8'));
  if (!oel.ok) {
    console.error(`OEL combat samples are not valid: ${oelPath}`);
    for (const error of oel.errors) console.error(`  - ${error}`);
    process.exit(1);
  }
  const report = compareCombat(native.summary, oel.samples);
  if (jsonMode) console.log(JSON.stringify(report, null, 2));
  else console.log(formatHumanReport(report));
  process.exit(0);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2));
}
