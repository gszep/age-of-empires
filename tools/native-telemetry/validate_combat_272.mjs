#!/usr/bin/env node
// validate_combat_272.mjs - standalone read-only post-exit binary validator for
// OEL272Combat.xs (.xsdat) single-player #272 combat telemetry streams.
//
// Enforces the full post-exit contract on raw .xsdat bytes:
//   - exact 121 * 80 = 9,680-byte length (zero header, zero partial tail)
//   - int32LE magic === 272001 on every frame (diagnoses big-endian mismatch)
//   - contiguous int32LE seq 0..120
//   - strictly increasing non-negative int32LE measuredSeconds
//   - finite non-negative, non-decreasing float32LE p1Kills
//   - two distinct non-negative pinnedIds invariant across all 121 frames
//   - status in {0, 1, 2}; when status === 1: owner === 1, objectId >= 0,
//     slotRole in {1, 2} invariant while live, finite non-negative pos & attrHeld
//   - when status !== 1, all 6 detail slots are sentinel -1 / -1.0
//     (0xffffffff / 0xbf800000) with zero foreign leakage
//   - summarizes kill-event timestamps and stationary combat windows for
//     pairing with private video/frame captures of #272 attack & naval recoil.

import { lstatSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const EXPECTED_MAGIC = 272001;
export const EXPECTED_FRAMES = 121;
export const FRAME_BYTES = 80;
export const EXPECTED_TOTAL_BYTES = EXPECTED_FRAMES * FRAME_BYTES;
export const ROLE_INFANTRY = 1;
export const ROLE_WARSHIP = 2;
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

function roleLabel(role) {
  if (role === ROLE_INFANTRY) return 'infantry';
  if (role === ROLE_WARSHIP) return 'warship';
  return 'unknown';
}

export function validateCombat272Buffer(buffer) {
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
  const expectedRoles = [null, null];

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
    const p1Kills = buffer.readFloatLE(base + 12);
    if (!Number.isFinite(p1Kills) || p1Kills < 0) {
      errors.push(`frame ${index}: invalid p1Kills=${p1Kills}`);
    } else if (index > 0 && p1Kills + 1e-6 < frames[index - 1].p1Kills) {
      errors.push(`frame ${index}: decreasing p1Kills=${p1Kills} after ${frames[index - 1].p1Kills}`);
    }

    const rows = [];
    for (let r = 0; r < 2; r += 1) {
      const rOff = base + 16 + r * 32;
      const pinnedId = buffer.readInt32LE(rOff);
      const status = buffer.readInt32LE(rOff + 4);
      const owner = buffer.readInt32LE(rOff + 8);
      const objectId = buffer.readInt32LE(rOff + 12);
      const slotRole = buffer.readInt32LE(rOff + 16);
      const x = buffer.readFloatLE(rOff + 20);
      const y = buffer.readFloatLE(rOff + 24);
      const attrHeld = buffer.readFloatLE(rOff + 28);
      const xBits = buffer.readUInt32LE(rOff + 20);
      const yBits = buffer.readUInt32LE(rOff + 24);
      const attrBits = buffer.readUInt32LE(rOff + 28);

      if (pinnedId < 0) {
        errors.push(`frame ${index} row ${r}: negative pinnedId=${pinnedId}`);
      }
      if (status !== 0 && status !== 1 && status !== 2) {
        errors.push(`frame ${index} row ${r}: invalid status=${status}`);
      } else if (status === 1) {
        if (owner !== 1) errors.push(`frame ${index} row ${r}: status=1 requires owner=1, got ${owner}`);
        if (objectId < 0) errors.push(`frame ${index} row ${r}: status=1 requires objectId>=0, got ${objectId}`);
        if (slotRole !== ROLE_INFANTRY && slotRole !== ROLE_WARSHIP) {
          errors.push(`frame ${index} row ${r}: status=1 requires slotRole in {1, 2}, got ${slotRole}`);
        } else if (expectedRoles[r] === null) {
          expectedRoles[r] = slotRole;
        } else if (expectedRoles[r] !== slotRole) {
          errors.push(`frame ${index} row ${r}: slotRole changed from ${expectedRoles[r]} to ${slotRole}`);
        }
        if (!Number.isFinite(x) || x < 0 || !Number.isFinite(y) || y < 0) {
          errors.push(`frame ${index} row ${r}: status=1 invalid position (${x}, ${y})`);
        }
        if (!Number.isFinite(attrHeld) || attrHeld < 0) {
          errors.push(`frame ${index} row ${r}: status=1 invalid attrHeld=${attrHeld}`);
        }
      } else {
        if (owner !== -1 || objectId !== -1 || slotRole !== -1 || xBits !== SENTINEL_FLOAT_BITS
            || yBits !== SENTINEL_FLOAT_BITS || attrBits !== SENTINEL_FLOAT_BITS) {
          errors.push(
            `frame ${index} row ${r}: status=${status} requires redacted sentinels (-1 / -1.0), got owner=${owner}, objectId=${objectId}, slotRole=${slotRole}, x=${x}, y=${y}, attrHeld=${attrHeld}`,
          );
        }
      }
      rows.push({ pinnedId, status, owner, objectId, slotRole, x, y, attrHeld });
    }

    const pins = rows.map((row) => row.pinnedId);
    if (pins[0] === pins[1]) {
      errors.push(`frame ${index}: duplicate pinnedIds [${pins.join(', ')}]`);
    }
    if (!expectedPins) {
      expectedPins = pins;
    } else if (pins[0] !== expectedPins[0] || pins[1] !== expectedPins[1]) {
      errors.push(`frame ${index}: pinnedIds changed from [${expectedPins.join(', ')}] to [${pins.join(', ')}]`);
    }

    frames.push({ magic, seq, measuredSeconds, p1Kills, rows });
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
  for (let i = 1; i < frames.length; i += 1) {
    const dt = frames[i].measuredSeconds - frames[i - 1].measuredSeconds;
    if (dt > maxGapSeconds) maxGapSeconds = dt;
    if (dt > 1) gapCount += 1;
    if (frames[i].p1Kills > frames[i - 1].p1Kills + 0.5) {
      killEventSeconds.push(frames[i].measuredSeconds);
    }
  }

  const actors = [0, 1].map((slot) => {
    const pin = first.rows[slot].pinnedId;
    let liveFrames = 0;
    let missingFrames = 0;
    let foreignFrames = 0;
    let distanceTiles = 0;
    let stationarySamples = 0;
    let prevPos = null;
    let firstPos = null;
    let lastPos = null;
    let minAttr = Infinity;
    let maxAttr = -Infinity;
    const objectIds = new Set();
    const hpSequence = [];
    const strikeEvents = [];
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
        liveSteps.push({ frameIndex: fIdx, second: frame.measuredSeconds, step });
        prevPos = { x: row.x, y: row.y };
        lastPos = pos;
        const hpVal = round3(row.attrHeld);
        if (hpSequence.length === 0 || Math.abs(hpSequence[hpSequence.length - 1] - hpVal) > 1e-3) {
          hpSequence.push(hpVal);
        }
        if (prevHp !== null && hpVal < prevHp - 1e-3) {
          strikeEvents.push({
            frameIndex: fIdx,
            second: frame.measuredSeconds,
            fromHp: prevHp,
            toHp: hpVal,
            damage: round3(prevHp - hpVal),
          });
        }
        if (hpVal <= 0 && deathSecond === null) {
          deathSecond = frame.measuredSeconds;
        }
        prevHp = hpVal;
        if (row.attrHeld < minAttr) minAttr = row.attrHeld;
        if (row.attrHeld > maxAttr) maxAttr = row.attrHeld;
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
    const strikeSeconds = strikeEvents.map((ev) => ev.second);
    const strikeDeltas = strikeEvents.map((ev) => ev.damage);
    const rawIntervals = [];
    const stationaryIntervals = [];
    for (let i = 1; i < strikeEvents.length; i += 1) {
      const prevEv = strikeEvents[i - 1];
      const curEv = strikeEvents[i];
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
      // Exclude >3s multi-second target-switch pauses (e.g. after an attacker dies).
      if (stayedStationary && dt > 0 && dt <= 3) {
        stationaryIntervals.push(dt);
      }
    }

    return {
      slot,
      pinnedId: pin,
      role: roleLabel(expectedRoles[slot]),
      objectIds: [...objectIds],
      liveFrames,
      missingFrames,
      foreignFrames,
      firstPosition: firstPos,
      lastPosition: lastPos,
      distanceTiles: round3(distanceTiles),
      stationarySamples,
      attrHeld: liveFrames > 0 ? { min: round3(minAttr), max: round3(maxAttr) } : null,
      hpSequence,
      deathSecond,
      strikes: {
        count: strikeEvents.length,
        seconds: strikeSeconds,
        deltas: strikeDeltas,
        medianDamage: median(strikeDeltas),
        minDamage: strikeDeltas.length > 0 ? round3(Math.min(...strikeDeltas)) : null,
        maxDamage: strikeDeltas.length > 0 ? round3(Math.max(...strikeDeltas)) : null,
        rawIntervals,
        stationaryIntervals,
        medianInterval: median(stationaryIntervals),
        meanInterval: mean(stationaryIntervals),
      },
    };
  });

  const allStrikeDeltas = actors.flatMap((a) => a.strikes.deltas);
  const singleAttackerIntervals = [];
  const singleAttackerSourceSlots = [];
  for (const actor of actors) {
    // Identify clean single-attacker melee cadence (excludes stacked 2v1 focus fire <= 1.25s).
    if (actor.strikes.stationaryIntervals.length >= 2 && (actor.strikes.medianInterval ?? 0) >= 1.5) {
      singleAttackerSourceSlots.push(actor.slot);
      singleAttackerIntervals.push(...actor.strikes.stationaryIntervals);
    }
  }
  const medianStrikeDamage = median(allStrikeDeltas);
  const singleAttackerIntervalSeconds = median(singleAttackerIntervals);
  const startingHpRef = actors.find((a) => a.attrHeld !== null)?.attrHeld.max ?? null;
  const hitsToKill = startingHpRef !== null && medianStrikeDamage !== null && medianStrikeDamage > 0
    ? Math.ceil(startingHpRef / medianStrikeDamage)
    : null;
  const implied1v1TtkSeconds = hitsToKill !== null && singleAttackerIntervalSeconds !== null
    ? round3((hitsToKill - 1) * singleAttackerIntervalSeconds)
    : null;
  const deathToZeroObserved = actors.some(
    (a) => a.hpSequence.length > 1 && a.hpSequence[a.hpSequence.length - 1] <= 0,
  );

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
    p1Kills: {
      start: round3(first.p1Kills),
      end: round3(last.p1Kills),
      delta: round3(last.p1Kills - first.p1Kills),
      killEventSeconds,
    },
    actors,
    combatCadence: {
      totalStrikes: allStrikeDeltas.length,
      medianStrikeDamage,
      minStrikeDamage: allStrikeDeltas.length > 0 ? round3(Math.min(...allStrikeDeltas)) : null,
      maxStrikeDamage: allStrikeDeltas.length > 0 ? round3(Math.max(...allStrikeDeltas)) : null,
      allDeltasConsistent: allStrikeDeltas.length > 0
        && Math.min(...allStrikeDeltas) === Math.max(...allStrikeDeltas),
      singleAttackerIntervalSeconds,
      singleAttackerIntervalMean: mean(singleAttackerIntervals),
      singleAttackerIntervalSamples: singleAttackerIntervals.length,
      singleAttackerSourceSlots,
      deathToZeroObserved,
      firstKillSecond: killEventSeconds[0] ?? null,
      medianKillSecond: median(killEventSeconds),
      hitsToKill,
      implied1v1TtkSeconds,
    },
  };

  return { ok: true, errors: [], frames, summary };
}

export function validateCombat272File(path) {
  const stat = lstatSync(path);
  if (!stat.isFile()) {
    return { ok: false, errors: [`not a regular file: ${path}`], frames: [], summary: null };
  }
  return validateCombat272Buffer(readFileSync(path));
}

function formatHumanReport(path, result) {
  if (!result.ok) {
    return [
      `COMBAT-272 INVALID: ${path}`,
      ...result.errors.map((err) => `  - ${err}`),
    ].join('\n');
  }
  const s = result.summary;
  const cc = s.combatCadence;
  const lines = [
    `COMBAT-272 VALID: ${path}`,
    `  Bytes / Frames : ${s.bytes} B (${s.frames} x ${FRAME_BYTES} B), magic=${s.magic}, seq=${s.seqRange[0]}..${s.seqRange[1]}`,
    `  Measured Time  : ${s.measuredSeconds.start}s -> ${s.measuredSeconds.end}s (span ${s.measuredSeconds.span}s, max step ${s.measuredSeconds.maxStepSeconds}s, gaps>1s: ${s.measuredSeconds.stepsGreaterThan1s})`,
    `  P1 Kills       : ${s.p1Kills.start} -> ${s.p1Kills.end} (delta +${s.p1Kills.delta}, events=[${s.p1Kills.killEventSeconds.join(',')}])`,
    `  Combat Cadence : strikes=${cc.totalStrikes} dmg=${cc.medianStrikeDamage ?? 'n/a'}HP/hit interval=${cc.singleAttackerIntervalSeconds ?? 'n/a'}s (n=${cc.singleAttackerIntervalSamples}, slots=[${cc.singleAttackerSourceSlots.join(',')}]) implied1v1TTK=${cc.implied1v1TtkSeconds ?? 'n/a'}s deathToZero=${cc.deathToZeroObserved}`,
    '  Pinned Combat Actors:',
  ];
  for (const actor of s.actors) {
    const from = actor.firstPosition ? `(${actor.firstPosition.x}, ${actor.firstPosition.y})` : 'n/a';
    const to = actor.lastPosition ? `(${actor.lastPosition.x}, ${actor.lastPosition.y})` : 'n/a';
    const attr = actor.attrHeld ? `${actor.attrHeld.min}..${actor.attrHeld.max}` : 'n/a';
    const hpPath = actor.hpSequence.length > 0 ? actor.hpSequence.join('->') : 'n/a';
    lines.push(
      `    [${actor.slot}] pin=${actor.pinnedId} role=${actor.role} obj=[${actor.objectIds.join(',')}] live=${actor.liveFrames} missing=${actor.missingFrames} foreign=${actor.foreignFrames} pos=${from}->${to} dist=${actor.distanceTiles}t stationary=${actor.stationarySamples} attr=${attr} hp=[${hpPath}] strikes=${actor.strikes.count}(med=${actor.strikes.medianDamage ?? 'n/a'}HP,dt=${actor.strikes.medianInterval ?? 'n/a'}s)`,
    );
  }
  return lines.join('\n');
}

function main(argv) {
  const jsonMode = argv.includes('--json');
  const positional = argv.filter((arg) => arg !== '--json');
  if (positional.length !== 1 || argv.includes('--help') || argv.includes('-h')) {
    console.error('Usage: node tools/native-telemetry/validate_combat_272.mjs [--json] <path-to-OEL272Combat.xsdat>');
    process.exit(2);
  }
  const target = positional[0];
  let result;
  try {
    result = validateCombat272File(target);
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
