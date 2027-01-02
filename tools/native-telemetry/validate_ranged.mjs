#!/usr/bin/env node
// validate_ranged.mjs - standalone read-only post-exit binary validator for
// OEL272Ranged.xs (.xsdat) single-player #272/#349 ranged Archer telemetry.
//
// Enforces the full post-exit contract on raw .xsdat bytes:
//   - exact 61 * 164 = 10,004-byte length (zero header, zero partial tail)
//   - int32LE magic === 272002 on every frame (diagnoses big-endian mismatch)
//   - contiguous int32LE seq 0..60
//   - strictly increasing non-negative int32LE measuredSeconds
//   - non-negative int32LE p1AliveArchers and constant p1InitialArchers === 5
//   - finite non-negative, non-decreasing float32LE p1Kills
//   - five distinct non-negative pinnedIds invariant across all 61 frames
//   - status in {0, 1, 2}; when status === 1: owner === 1, objectId >= 0,
//     finite non-negative pos & hp
//   - when status !== 1, all 5 detail slots are sentinel -1 / -1.0
//     (0xffffffff / 0xbf800000) with zero foreign leakage
//   - extracts per-arrow HP deltas (distinguishing non-lethal single-arrow
//     hits from 2->0 killing blows and multi-arrow volleys), first-hit
//     latency, single-attacker reload cadence (~2.0s), miss-gap cadence
//     (~4.0s at 80% accuracy), effective hit interval, and implied 1v1 TTK.

import { lstatSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const EXPECTED_MAGIC = 272002;
export const EXPECTED_FRAMES = 61;
export const PIN_COUNT = 5;
export const HEADER_BYTES = 24;
export const ROW_BYTES = 28;
export const FRAME_BYTES = HEADER_BYTES + PIN_COUNT * ROW_BYTES; // 164
export const EXPECTED_TOTAL_BYTES = EXPECTED_FRAMES * FRAME_BYTES; // 10,004
export const ARCHER_OBJECT_ID = 4;
const SENTINEL_FLOAT_BITS = 0xbf800000; // IEEE-754 float32(-1.0)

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

/** Infer per-arrow HP damage from non-lethal hit deltas, tolerating multi-arrow
 *  focus-fire volleys (e.g. -8 = 2 arrows of -4) and final killing blows (-2). */
function estimateSingleArrowDamage(nonLethalDeltas, allDeltas) {
  const pool = nonLethalDeltas.length > 0 ? nonLethalDeltas : allDeltas;
  if (pool.length === 0) return null;
  // Count quantized damage frequencies; prefer the smallest frequent damage quantum
  // so 2-arrow (-8) or 3-arrow (-12) stacked volleys do not inflate single-arrow damage.
  const counts = new Map();
  for (const d of pool) {
    const key = round3(d);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const unique = [...counts.keys()].sort((a, b) => a - b);
  // If the smallest non-lethal delta divides the majority of larger deltas (e.g. 4 divides 8, 12)
  // and occurs at least twice (or is the only value), it is the single-arrow quantum.
  const smallest = unique[0];
  if (unique.length === 1) return smallest;
  const multiplesCount = pool.filter((d) => {
    const ratio = d / smallest;
    return ratio >= 0.95 && Math.abs(ratio - Math.round(ratio)) <= 0.1;
  }).length;
  if ((counts.get(smallest) ?? 0) >= 2 && multiplesCount / pool.length >= 0.7) {
    return smallest;
  }
  // Fallback: median of non-lethal deltas.
  return median(pool);
}

export function validateRangedBuffer(buffer) {
  const errors = [];
  if (!Buffer.isBuffer(buffer)) {
    return { ok: false, errors: ['input must be a Buffer'], frames: [], summary: null };
  }
  if (buffer.length !== EXPECTED_TOTAL_BYTES) {
    const complete = Math.floor(buffer.length / FRAME_BYTES);
    const remainder = buffer.length % FRAME_BYTES;
    errors.push(
      `expected exactly ${EXPECTED_TOTAL_BYTES} bytes (${EXPECTED_FRAMES} x ${FRAME_BYTES}), got ${buffer.length} bytes (${complete} whole frames + ${remainder} trailing bytes)`,
    );
    if (buffer.length >= 4 && buffer.readInt32BE(0) === EXPECTED_MAGIC && buffer.readInt32LE(0) !== EXPECTED_MAGIC) {
      errors.push(`first 4 bytes match big-endian ${EXPECTED_MAGIC} rather than little-endian int32`);
    }
    return { ok: false, errors, frames: [], summary: null };
  }

  const frames = [];
  let expectedPins = null;

  for (let index = 0; index < EXPECTED_FRAMES; index += 1) {
    const base = index * FRAME_BYTES;
    const magic = buffer.readInt32LE(base);
    if (magic !== EXPECTED_MAGIC) {
      const beHint = buffer.readInt32BE(base) === EXPECTED_MAGIC ? ` (saw big-endian ${EXPECTED_MAGIC})` : '';
      errors.push(`frame ${index}: magic=${magic}, expected ${EXPECTED_MAGIC}${beHint}`);
    }
    const seq = buffer.readInt32LE(base + 4);
    if (seq !== index) {
      errors.push(`frame ${index}: seq=${seq}, expected ${index}`);
    }
    const measuredSeconds = buffer.readInt32LE(base + 8);
    if (measuredSeconds < 0) {
      errors.push(`frame ${index}: negative measuredSeconds=${measuredSeconds}`);
    } else if (index > 0 && measuredSeconds <= frames[index - 1].measuredSeconds) {
      errors.push(
        `frame ${index}: non-monotonic measuredSeconds=${measuredSeconds} after ${frames[index - 1].measuredSeconds}`,
      );
    }
    const p1AliveArchers = buffer.readInt32LE(base + 12);
    if (p1AliveArchers < 0) {
      errors.push(`frame ${index}: negative p1AliveArchers=${p1AliveArchers}`);
    }
    const p1InitialArchers = buffer.readInt32LE(base + 16);
    if (p1InitialArchers !== PIN_COUNT) {
      errors.push(`frame ${index}: p1InitialArchers=${p1InitialArchers}, expected ${PIN_COUNT}`);
    }
    const p1Kills = buffer.readFloatLE(base + 20);
    if (!Number.isFinite(p1Kills) || p1Kills < 0) {
      errors.push(`frame ${index}: invalid p1Kills=${p1Kills}`);
    } else if (index > 0 && p1Kills + 1e-6 < frames[index - 1].p1Kills) {
      errors.push(`frame ${index}: decreasing p1Kills=${p1Kills} after ${frames[index - 1].p1Kills}`);
    }

    const rows = [];
    for (let r = 0; r < PIN_COUNT; r += 1) {
      const rOff = base + HEADER_BYTES + r * ROW_BYTES;
      const pinnedId = buffer.readInt32LE(rOff);
      const status = buffer.readInt32LE(rOff + 4);
      const owner = buffer.readInt32LE(rOff + 8);
      const objectId = buffer.readInt32LE(rOff + 12);
      const x = buffer.readFloatLE(rOff + 16);
      const y = buffer.readFloatLE(rOff + 20);
      const hp = buffer.readFloatLE(rOff + 24);
      const xBits = buffer.readUInt32LE(rOff + 16);
      const yBits = buffer.readUInt32LE(rOff + 20);
      const hpBits = buffer.readUInt32LE(rOff + 24);

      if (pinnedId < 0) {
        errors.push(`frame ${index} row ${r}: negative pinnedId=${pinnedId}`);
      }
      if (status !== 0 && status !== 1 && status !== 2) {
        errors.push(`frame ${index} row ${r}: invalid status=${status}`);
      } else if (status === 1) {
        if (owner !== 1) errors.push(`frame ${index} row ${r}: status=1 requires owner=1, got ${owner}`);
        if (objectId < 0) errors.push(`frame ${index} row ${r}: status=1 requires objectId>=0, got ${objectId}`);
        if (!Number.isFinite(x) || x < 0 || !Number.isFinite(y) || y < 0) {
          errors.push(`frame ${index} row ${r}: status=1 invalid position (${x}, ${y})`);
        }
        if (!Number.isFinite(hp) || hp < 0) {
          errors.push(`frame ${index} row ${r}: status=1 invalid hp=${hp}`);
        }
      } else {
        if (owner !== -1 || objectId !== -1 || xBits !== SENTINEL_FLOAT_BITS
            || yBits !== SENTINEL_FLOAT_BITS || hpBits !== SENTINEL_FLOAT_BITS) {
          errors.push(
            `frame ${index} row ${r}: status=${status} requires redacted sentinels (-1 / -1.0), got owner=${owner}, objectId=${objectId}, x=${x}, y=${y}, hp=${hp}`,
          );
        }
      }
      rows.push({ pinnedId, status, owner, objectId, x, y, hp });
    }

    const pins = rows.map((row) => row.pinnedId);
    if (new Set(pins).size !== PIN_COUNT) {
      errors.push(`frame ${index}: duplicate pinnedIds [${pins.join(', ')}]`);
    }
    if (!expectedPins) {
      expectedPins = pins;
    } else if (pins.some((p, i) => p !== expectedPins[i])) {
      errors.push(`frame ${index}: pinnedIds changed from [${expectedPins.join(', ')}] to [${pins.join(', ')}]`);
    }

    frames.push({ magic, seq, measuredSeconds, p1AliveArchers, p1InitialArchers, p1Kills, rows });
    if (errors.length >= 32) break;
  }

  if (errors.length > 0) {
    return { ok: false, errors, frames: [], summary: null };
  }

  const first = frames[0];
  const last = frames[EXPECTED_FRAMES - 1];
  let maxGapSeconds = 0;
  let gapCount = 0;
  const killEventSeconds = [];
  const p1DeathEventSeconds = [];
  let minAlive = first.p1AliveArchers;

  for (let i = 1; i < frames.length; i += 1) {
    const dt = frames[i].measuredSeconds - frames[i - 1].measuredSeconds;
    if (dt > maxGapSeconds) maxGapSeconds = dt;
    if (dt > 1) gapCount += 1;
    if (frames[i].p1Kills > frames[i - 1].p1Kills + 0.5) {
      const gained = Math.round(frames[i].p1Kills - frames[i - 1].p1Kills);
      for (let k = 0; k < gained; k += 1) killEventSeconds.push(frames[i].measuredSeconds);
    }
    if (frames[i].p1AliveArchers < frames[i - 1].p1AliveArchers) {
      const lost = frames[i - 1].p1AliveArchers - frames[i].p1AliveArchers;
      for (let d = 0; d < lost; d += 1) p1DeathEventSeconds.push(frames[i].measuredSeconds);
    }
    if (frames[i].p1AliveArchers < minAlive) minAlive = frames[i].p1AliveArchers;
  }

  const actors = Array.from({ length: PIN_COUNT }, (_, slot) => {
    const pin = first.rows[slot].pinnedId;
    let liveFrames = 0;
    let aliveHpFrames = 0;
    let missingFrames = 0;
    let foreignFrames = 0;
    let distanceTiles = 0;
    let maxDisplacementTiles = 0;
    let stationarySamples = 0;
    let prevPos = null;
    let firstPos = null;
    let lastPos = null;
    let firstHp = null;
    let lastHp = null;
    let minHp = Infinity;
    let maxHp = -Infinity;
    const objectIds = new Set();
    const hpSequence = [];
    const hitEvents = [];
    let prevHp = null;
    let deathSecond = null;
    let wasEverLive = false;
    const liveSteps = [];

    for (let fIdx = 0; fIdx < frames.length; fIdx += 1) {
      const frame = frames[fIdx];
      const row = frame.rows[slot];
      if (row.status === 1) {
        liveFrames += 1;
        wasEverLive = true;
        objectIds.add(row.objectId);
        const pos = { x: round3(row.x), y: round3(row.y) };
        if (!firstPos) firstPos = pos;
        let step = 0;
        if (prevPos) {
          step = Math.hypot(row.x - prevPos.x, row.y - prevPos.y);
          distanceTiles += step;
          if (step <= 0.05) stationarySamples += 1;
        }
        const disp = Math.hypot(row.x - firstPos.x, row.y - firstPos.y);
        if (disp > maxDisplacementTiles) maxDisplacementTiles = disp;
        liveSteps.push({ frameIndex: fIdx, second: frame.measuredSeconds, step });
        prevPos = { x: row.x, y: row.y };
        lastPos = pos;

        const hpVal = round3(row.hp);
        if (hpVal > 0) aliveHpFrames += 1;
        if (firstHp === null) firstHp = hpVal;
        lastHp = hpVal;
        if (hpSequence.length === 0 || Math.abs(hpSequence[hpSequence.length - 1] - hpVal) > 1e-3) {
          hpSequence.push(hpVal);
        }
        if (prevHp !== null && hpVal < prevHp - 1e-3) {
          hitEvents.push({
            frameIndex: fIdx,
            second: frame.measuredSeconds,
            fromHp: prevHp,
            toHp: hpVal,
            damage: round3(prevHp - hpVal),
            lethal: hpVal <= 1e-3,
          });
        }
        if (hpVal <= 0 && deathSecond === null) {
          deathSecond = frame.measuredSeconds;
        }
        prevHp = hpVal;
        if (row.hp < minHp) minHp = row.hp;
        if (row.hp > maxHp) maxHp = row.hp;
      } else {
        if (row.status === 0) {
          missingFrames += 1;
          if (wasEverLive && deathSecond === null) {
            deathSecond = frame.measuredSeconds;
          }
        }
        if (row.status === 2) foreignFrames += 1;
        prevPos = null;
        prevHp = null;
      }
    }

    const stepByFrame = new Map(liveSteps.map((entry) => [entry.frameIndex, entry.step]));
    const hitSeconds = hitEvents.map((ev) => ev.second);
    const deltas = hitEvents.map((ev) => ev.damage);
    const nonLethalDeltas = hitEvents.filter((ev) => !ev.lethal).map((ev) => ev.damage);
    const rawIntervals = [];
    const stationaryIntervals = [];
    const reloadIntervals = [];
    const missGapIntervals = [];

    for (let i = 1; i < hitEvents.length; i += 1) {
      const prevEv = hitEvents[i - 1];
      const curEv = hitEvents[i];
      const dt = curEv.second - prevEv.second;
      rawIntervals.push(dt);
      let stayedStationary = true;
      for (let fi = prevEv.frameIndex + 1; fi <= curEv.frameIndex; fi += 1) {
        const st = stepByFrame.get(fi);
        if (st === undefined || st > 0.25) {
          stayedStationary = false;
          break;
        }
      }
      // Stationary ranged intervals up to 5s capture both consecutive hits (~2.0s)
      // and single-miss gaps (~4.0s under 80% accuracy), while excluding long retarget pauses.
      if (stayedStationary && dt > 0 && dt <= 5) {
        stationaryIntervals.push(dt);
        if (dt >= 1.5 && dt <= 3.0) reloadIntervals.push(dt);
        else if (dt > 3.0 && dt <= 5.0) missGapIntervals.push(dt);
      }
    }

    return {
      slot,
      pinnedId: pin,
      objectIds: [...objectIds],
      liveFrames,
      aliveHpFrames,
      missingFrames,
      foreignFrames,
      firstPosition: firstPos,
      lastPosition: lastPos,
      distanceTiles: round3(distanceTiles),
      maxDisplacementTiles: round3(maxDisplacementTiles),
      stationarySamples,
      startingHp: firstHp !== null ? round3(firstHp) : null,
      endingHp: lastHp !== null ? round3(lastHp) : null,
      hpLoss: firstHp !== null && Number.isFinite(minHp) ? round3(Math.max(0, firstHp - minHp)) : null,
      hpRange: liveFrames > 0 ? { min: round3(minHp), max: round3(maxHp) } : null,
      hpSequence,
      deathSecond,
      hits: {
        count: hitEvents.length,
        firstHitSecond: hitSeconds[0] ?? null,
        seconds: hitSeconds,
        deltas,
        nonLethalDeltas,
        singleArrowDamage: estimateSingleArrowDamage(nonLethalDeltas, deltas),
        medianVolleyDelta: median(nonLethalDeltas.length > 0 ? nonLethalDeltas : deltas),
        minDelta: deltas.length > 0 ? round3(Math.min(...deltas)) : null,
        maxDelta: deltas.length > 0 ? round3(Math.max(...deltas)) : null,
        rawIntervals,
        stationaryIntervals,
        reloadIntervals,
        missGapIntervals,
        medianReloadInterval: median(reloadIntervals),
        meanReloadInterval: mean(reloadIntervals),
        meanEffectiveInterval: mean(stationaryIntervals),
      },
    };
  });

  const allDeltas = actors.flatMap((a) => a.hits.deltas);
  const allNonLethalDeltas = actors.flatMap((a) => a.hits.nonLethalDeltas);
  const perArrowDamage = estimateSingleArrowDamage(allNonLethalDeltas, allDeltas);
  const allFirstHits = actors.map((a) => a.hits.firstHitSecond).filter((v) => v !== null);
  const firstHitSecond = allFirstHits.length > 0 ? Math.min(...allFirstHits) : null;
  const firstHitLatencySeconds = firstHitSecond !== null
    ? round3(firstHitSecond - first.measuredSeconds)
    : null;

  const singleAttackerReloadIntervals = [];
  const singleAttackerEffectiveIntervals = [];
  const singleAttackerSourceSlots = [];
  let missGapCount = 0;

  for (const actor of actors) {
    // Clean single-attacker ranged stream: avoid 2v1 focus-fire slots whose
    // stationary median is <= 1.25s and require at least 2 stationary intervals.
    const stMed = median(actor.hits.stationaryIntervals);
    if (actor.hits.stationaryIntervals.length >= 2 && (stMed ?? 0) >= 1.5) {
      singleAttackerSourceSlots.push(actor.slot);
      singleAttackerReloadIntervals.push(...actor.hits.reloadIntervals);
      singleAttackerEffectiveIntervals.push(...actor.hits.stationaryIntervals);
      missGapCount += actor.hits.missGapIntervals.length;
    }
  }
  // Fallback: if all slots experienced partial focus fire late, still harvest any
  // clean single-arrow reload intervals on stationary actors whose deltas match perArrowDamage.
  if (singleAttackerReloadIntervals.length === 0) {
    for (const actor of actors) {
      if (actor.hits.reloadIntervals.length >= 1) {
        singleAttackerSourceSlots.push(actor.slot);
        singleAttackerReloadIntervals.push(...actor.hits.reloadIntervals);
        singleAttackerEffectiveIntervals.push(...actor.hits.stationaryIntervals);
        missGapCount += actor.hits.missGapIntervals.length;
      }
    }
  }

  const singleAttackerIntervalSeconds = median(singleAttackerReloadIntervals);
  const effectiveHitIntervalSeconds = mean(singleAttackerEffectiveIntervals);
  const empiricalHitRateEstimate = singleAttackerIntervalSeconds !== null
    && effectiveHitIntervalSeconds !== null
    && effectiveHitIntervalSeconds > 0
    ? round3(Math.min(1, singleAttackerIntervalSeconds / effectiveHitIntervalSeconds))
    : null;

  const startingHpRef = actors.find((a) => a.startingHp !== null)?.startingHp ?? null;
  const hitsToKill = startingHpRef !== null && perArrowDamage !== null && perArrowDamage > 0
    ? Math.ceil(startingHpRef / perArrowDamage)
    : null;
  const implied1v1MinTtkSeconds = hitsToKill !== null && singleAttackerIntervalSeconds !== null
    ? round3((hitsToKill - 1) * singleAttackerIntervalSeconds + (firstHitLatencySeconds ?? 0))
    : null;
  const implied1v1EffectiveTtkSeconds = hitsToKill !== null && effectiveHitIntervalSeconds !== null
    ? round3((hitsToKill - 1) * effectiveHitIntervalSeconds + (firstHitLatencySeconds ?? 0))
    : null;

  const deathToZeroObserved = actors.some(
    (a) => a.hpSequence.length > 1 && a.hpSequence[a.hpSequence.length - 1] <= 0,
  );
  const maxArcherDisplacementTiles = round3(
    Math.max(0, ...actors.map((a) => a.maxDisplacementTiles)),
  );
  const totalHpLost = round3(actors.reduce((sum, a) => sum + (a.hpLoss ?? 0), 0));

  const summary = {
    bytes: buffer.length,
    frames: frames.length,
    magic: EXPECTED_MAGIC,
    seqRange: [first.seq, last.seq],
    measuredSeconds: {
      start: first.measuredSeconds,
      end: last.measuredSeconds,
      span: last.measuredSeconds - first.measuredSeconds,
      maxStepSeconds: maxGapSeconds,
      stepsGreaterThan1s: gapCount,
    },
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
      totalHpLost,
      firstHitSecond,
      firstHitLatencySeconds,
      perArrowDamage,
      medianVolleyDelta: median(allNonLethalDeltas.length > 0 ? allNonLethalDeltas : allDeltas),
      minHitDelta: allDeltas.length > 0 ? round3(Math.min(...allDeltas)) : null,
      maxHitDelta: allDeltas.length > 0 ? round3(Math.max(...allDeltas)) : null,
      singleAttackerIntervalSeconds,
      singleAttackerIntervalMean: mean(singleAttackerReloadIntervals),
      singleAttackerIntervalSamples: singleAttackerReloadIntervals.length,
      singleAttackerSourceSlots,
      effectiveHitIntervalSeconds,
      effectiveIntervalSamples: singleAttackerEffectiveIntervals.length,
      missGapCount,
      empiricalHitRateEstimate,
      deathToZeroObserved,
      firstKillSecond: killEventSeconds[0] ?? null,
      medianKillSecond: median(killEventSeconds),
      firstP1DeathSecond: p1DeathEventSeconds[0] ?? null,
      medianP1DeathSecond: median(p1DeathEventSeconds),
      hitsToKill,
      implied1v1MinTtkSeconds,
      implied1v1EffectiveTtkSeconds,
      maxArcherDisplacementTiles,
    },
  };

  return { ok: true, errors: [], frames, summary };
}

export function validateRangedFile(path) {
  const stat = lstatSync(path);
  if (!stat.isFile()) {
    return { ok: false, errors: [`not a regular file: ${path}`], frames: [], summary: null };
  }
  return validateRangedBuffer(readFileSync(path));
}

function formatHumanReport(path, result) {
  if (!result.ok) {
    return [
      `RANGED-272 INVALID: ${path}`,
      ...result.errors.map((err) => `  - ${err}`),
    ].join('\n');
  }
  const s = result.summary;
  const rc = s.rangedCadence;
  const lines = [
    `RANGED-272 VALID: ${path}`,
    `  Bytes / Frames : ${s.bytes} B (${s.frames} x ${FRAME_BYTES} B), magic=${s.magic}, seq=${s.seqRange[0]}..${s.seqRange[1]}`,
    `  Measured Time  : ${s.measuredSeconds.start}s -> ${s.measuredSeconds.end}s (span ${s.measuredSeconds.span}s, max step ${s.measuredSeconds.maxStepSeconds}s, gaps>1s: ${s.measuredSeconds.stepsGreaterThan1s})`,
    `  P1 Archers     : alive ${s.p1AliveArchers.start} -> ${s.p1AliveArchers.end} (casualties=${s.p1AliveArchers.casualties}, deaths=[${s.p1AliveArchers.deathEventSeconds.join(',')}])`,
    `  P1 Kills       : ${s.p1Kills.start} -> ${s.p1Kills.end} (delta +${s.p1Kills.delta}, events=[${s.p1Kills.killEventSeconds.join(',')}])`,
    `  Ranged Cadence : hits=${rc.totalHitEvents} dmg=${rc.perArrowDamage ?? 'n/a'}HP/arrow firstHit=${rc.firstHitSecond ?? 'n/a'}s(lat=${rc.firstHitLatencySeconds ?? 'n/a'}s) reload=${rc.singleAttackerIntervalSeconds ?? 'n/a'}s(n=${rc.singleAttackerIntervalSamples}) effInt=${rc.effectiveHitIntervalSeconds ?? 'n/a'}s(misses=${rc.missGapCount},hitRate~${rc.empiricalHitRateEstimate ?? 'n/a'}) 1v1TTK=${rc.implied1v1EffectiveTtkSeconds ?? 'n/a'}s(min=${rc.implied1v1MinTtkSeconds ?? 'n/a'}s) maxDisp=${rc.maxArcherDisplacementTiles}t`,
    '  Pinned P1 Archers:',
  ];
  for (const actor of s.actors) {
    const from = actor.firstPosition ? `(${actor.firstPosition.x}, ${actor.firstPosition.y})` : 'n/a';
    const to = actor.lastPosition ? `(${actor.lastPosition.x}, ${actor.lastPosition.y})` : 'n/a';
    const hpPath = actor.hpSequence.length > 0 ? actor.hpSequence.join('->') : 'n/a';
    lines.push(
      `    [${actor.slot}] pin=${actor.pinnedId} obj=[${actor.objectIds.join(',')}] live=${actor.liveFrames}(hp>0:${actor.aliveHpFrames}) miss=${actor.missingFrames} pos=${from}->${to} disp=${actor.maxDisplacementTiles}t hp=[${hpPath}] hits=${actor.hits.count}(1st=${actor.hits.firstHitSecond ?? 'n/a'}s,dmg=${actor.hits.singleArrowDamage ?? 'n/a'}HP,dt=${actor.hits.medianReloadInterval ?? 'n/a'}s)`,
    );
  }
  return lines.join('\n');
}

function main(argv) {
  const jsonMode = argv.includes('--json');
  const positional = argv.filter((arg) => arg !== '--json');
  if (positional.length !== 1 || argv.includes('--help') || argv.includes('-h')) {
    console.error('Usage: node tools/native-telemetry/validate_ranged.mjs [--json] <path-to-OEL272Ranged.xsdat>');
    process.exit(2);
  }
  const target = positional[0];
  let result;
  try {
    result = validateRangedFile(target);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    result = { ok: false, errors: [message], frames: [], summary: null };
  }
  if (jsonMode) {
    console.log(JSON.stringify({ ok: result.ok, errors: result.errors, summary: result.summary }, null, 2));
  } else {
    console.log(formatHumanReport(target, result));
  }
  process.exit(result.ok ? 0 : 1);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2));
}
