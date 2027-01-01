#!/usr/bin/env node
// validate_gather.mjs - standalone read-only post-exit binary validator and
// parser for OEL349GatherProbe.xs (.xsdat) single-player gather canary
// streams (issue #349).
//
// Enforces the full post-exit contract on raw .xsdat bytes:
//   - exact 181 * 508 = 91,948-byte length (zero header, zero partial tail)
//   - int32LE magic === 349101 on every frame (diagnoses big-endian mismatch)
//   - contiguous int32LE seq 0..180
//   - strictly increasing non-negative int32LE measuredSeconds
//   - finite non-negative float32LE banked food/wood/stone/gold
//   - eight distinct non-negative pinnedIds invariant across all 181 frames
//   - status in {0, 1, 2}; when status !== 1, all 13 detail slots are
//     sentinel -1 / -1.0 (0xffffffff / 0xbf800000) with zero leakage
//   - target consistency: targetId >= 0 implies a non-negative
//     targetObjectId and finite non-negative target position; targetId -1
//     implies all three target slots are sentinel
// and reports the measurements the gather canary exists for:
//   - per-second banked resource trajectories and deposit steps,
//   - carry transitions per villager per storage slot (0 food, 1 wood,
//     2 stone, 3 gold, 16 berries), including max carried and observed
//     deposit drops,
//   - minimum pairwise villager distance over frames where both pins are
//     live, with the frame and the pair that produced it,
//   - node clearance (villager-to-target distance) per villager, and
//     per-activity villager-seconds via the target object id table.
//
// The target object id table is read from the owned pinned DAT (see the
// run record in .local and the .xs header): gold mine 66 "GOLDM", stone
// mine 102 "STONM", forage bush 59 "FORAG" (plus 1059 "FORAGM" / 2599 /
// 2650), and the classic random map tree families (284 "TREETD", 302
// "BUSH", 349..351 "FOAK"/"FPIN"/"FPAL", 399..411 "TREEA".."FORTR",
// 1053/1054/1248/2733). An unlisted target object id is reported as
// 'unknown' and listed in the summary - never silently re-attributed.

import { lstatSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const EXPECTED_MAGIC = 349101;
export const EXPECTED_FRAMES = 181;
export const FRAME_BYTES = 508;
export const EXPECTED_ROWS = 8;
export const EXPECTED_TOTAL_BYTES = EXPECTED_FRAMES * FRAME_BYTES;
const SENTINEL_FLOAT_BITS = 0xbf800000; // IEEE-754 float32(-1.0)

/** Engine storage ids this stream samples (0 food, 1 wood, 2 stone, 3 gold, 16 berries). */
export const STORAGE_IDS = { food: 0, wood: 1, stone: 2, gold: 3, berries: 16 };

/** Native gaia target object ids -> the activity they evidence, from the owned DAT. */
export const NODE_OBJECT_IDS = {
  gold: [66],
  stone: [102],
  berries: [59, 1059, 2599, 2650],
  wood: [
    284, 302, 349, 350, 351,
    399, 400, 401, 402, 403, 404, 405, 406, 407, 408, 409, 410, 411,
    1053, 1054, 1248, 2733,
  ],
};
const OBJECT_ID_TO_ACTIVITY = new Map(
  Object.entries(NODE_OBJECT_IDS).flatMap(([activity, ids]) => ids.map((id) => [id, activity])),
);
export function activityForObjectId(objectId) {
  return OBJECT_ID_TO_ACTIVITY.get(objectId) ?? 'unknown';
}

function round3(value) {
  return Math.round(value * 1000) / 1000;
}

export const ACTIVE_DISPLACEMENT_MAX = 0.05;
export const GAIN_DELTA_MIN = 0.01;
const TRACKED_ACTIVITIES = ['gold', 'stone', 'berries', 'wood'];

function quantile(sorted, p) {
  const index = p * (sorted.length - 1);
  const lo = Math.floor(index);
  const hi = Math.ceil(index);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (index - lo);
}

export function summarizeDistribution(values, extras = {}) {
  const base = { count: values.length, min: null, p05: null, p50: null, mean: null, p90: null, max: null };
  for (const key of Object.keys(extras)) base[key] = 0;
  if (values.length === 0) return base;
  const sorted = [...values].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  base.min = round3(sorted[0]);
  base.p05 = round3(quantile(sorted, 0.05));
  base.p50 = round3(quantile(sorted, 0.5));
  base.mean = round3(sum / sorted.length);
  base.p90 = round3(quantile(sorted, 0.9));
  base.max = round3(sorted[sorted.length - 1]);
  for (const [key, threshold] of Object.entries(extras)) {
    let hits = 0;
    for (const v of sorted) {
      if (v < threshold) hits += 1;
    }
    base[key] = hits;
  }
  return base;
}

export function validateGatherBuffer(buffer) {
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
      errors.push('first 4 bytes match big-endian 349101 rather than little-endian int32');
    }
    return { ok: false, errors, frames: [], summary: null };
  }

  const frames = [];
  let expectedPins = null;

  for (let index = 0; index < EXPECTED_FRAMES; index += 1) {
    const base = index * FRAME_BYTES;
    const magic = buffer.readInt32LE(base);
    if (magic !== EXPECTED_MAGIC) {
      const beHint = buffer.readInt32BE(base) === EXPECTED_MAGIC ? ' (saw big-endian 349101)' : '';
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
    const banked = {
      food: buffer.readFloatLE(base + 12),
      wood: buffer.readFloatLE(base + 16),
      stone: buffer.readFloatLE(base + 20),
      gold: buffer.readFloatLE(base + 24),
    };
    for (const [kind, value] of Object.entries(banked)) {
      if (!Number.isFinite(value) || value < 0) {
        errors.push(`frame ${index}: invalid banked${kind}=${value}`);
      }
    }

    const rows = [];
    for (let r = 0; r < EXPECTED_ROWS; r += 1) {
      const rOff = base + 28 + r * 60;
      const pinnedId = buffer.readInt32LE(rOff);
      const status = buffer.readInt32LE(rOff + 4);
      const owner = buffer.readInt32LE(rOff + 8);
      const objectId = buffer.readInt32LE(rOff + 12);
      const targetId = buffer.readInt32LE(rOff + 16);
      const targetObjectId = buffer.readInt32LE(rOff + 20);
      const x = buffer.readFloatLE(rOff + 24);
      const y = buffer.readFloatLE(rOff + 28);
      const held = {
        food: buffer.readFloatLE(rOff + 32),
        wood: buffer.readFloatLE(rOff + 36),
        stone: buffer.readFloatLE(rOff + 40),
        gold: buffer.readFloatLE(rOff + 44),
        berries: buffer.readFloatLE(rOff + 48),
      };
      const targetX = buffer.readFloatLE(rOff + 52);
      const targetY = buffer.readFloatLE(rOff + 56);
      const heldBits = {
        food: buffer.readUInt32LE(rOff + 32),
        wood: buffer.readUInt32LE(rOff + 36),
        stone: buffer.readUInt32LE(rOff + 40),
        gold: buffer.readUInt32LE(rOff + 44),
        berries: buffer.readUInt32LE(rOff + 48),
      };
      const targetXBits = buffer.readUInt32LE(rOff + 52);
      const targetYBits = buffer.readUInt32LE(rOff + 56);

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
        for (const [kind, value] of Object.entries(held)) {
          if (!Number.isFinite(value) || value < 0) {
            errors.push(`frame ${index} row ${r}: status=1 invalid held${kind}=${value}`);
          }
        }
        if (targetId >= 0) {
          if (targetObjectId < 0) {
            errors.push(`frame ${index} row ${r}: targetId=${targetId} requires targetObjectId>=0, got ${targetObjectId}`);
          }
          if (!Number.isFinite(targetX) || targetX < 0 || !Number.isFinite(targetY) || targetY < 0) {
            errors.push(`frame ${index} row ${r}: recorded target position (${targetX}, ${targetY}) is invalid`);
          }
        } else if (targetId === -1) {
          if (targetObjectId !== -1 || targetXBits !== SENTINEL_FLOAT_BITS || targetYBits !== SENTINEL_FLOAT_BITS) {
            errors.push(
              `frame ${index} row ${r}: no target requires sentinel target fields, got targetObjectId=${targetObjectId}, targetX=${targetX}, targetY=${targetY}`,
            );
          }
        } else {
          errors.push(`frame ${index} row ${r}: invalid targetId=${targetId}`);
        }
      } else {
        if (owner !== -1 || objectId !== -1 || targetId !== -1 || targetObjectId !== -1
            || targetXBits !== SENTINEL_FLOAT_BITS || targetYBits !== SENTINEL_FLOAT_BITS
            || heldBits.food !== SENTINEL_FLOAT_BITS || heldBits.wood !== SENTINEL_FLOAT_BITS
            || heldBits.stone !== SENTINEL_FLOAT_BITS || heldBits.gold !== SENTINEL_FLOAT_BITS
            || heldBits.berries !== SENTINEL_FLOAT_BITS
            || buffer.readUInt32LE(rOff + 24) !== SENTINEL_FLOAT_BITS
            || buffer.readUInt32LE(rOff + 28) !== SENTINEL_FLOAT_BITS) {
          errors.push(
            `frame ${index} row ${r}: status=${status} requires redacted sentinels (-1 / -1.0) on all thirteen detail fields`,
          );
        }
      }
      rows.push({ pinnedId, status, owner, objectId, targetId, targetObjectId, x, y, held, targetX, targetY });
    }

    const pins = rows.map((row) => row.pinnedId);
    if (new Set(pins).size !== EXPECTED_ROWS) {
      errors.push(`frame ${index}: duplicate pinnedIds [${pins.join(', ')}]`);
    }
    if (!expectedPins) {
      expectedPins = pins;
    } else if (pins.some((pin, slot) => pin !== expectedPins[slot])) {
      errors.push(`frame ${index}: pinnedIds changed from [${expectedPins.join(', ')}] to [${pins.join(', ')}]`);
    }

    frames.push({ magic, seq, measuredSeconds, banked, rows });
    if (errors.length >= 32) break;
  }

  if (errors.length > 0) {
    return { ok: false, errors, frames: [], summary: null };
  }

  return { ok: true, errors: [], frames, summary: summarizeGatherFrames(frames) };
}

/** The gather/spacing measurements a validated stream carries. */
export function summarizeGatherFrames(frames) {
  const first = frames[0];
  const last = frames[EXPECTED_FRAMES - 1];
  let maxGapSeconds = 0;
  let gapCount = 0;
  for (let i = 1; i < frames.length; i += 1) {
    const dt = frames[i].measuredSeconds - frames[i - 1].measuredSeconds;
    if (dt > maxGapSeconds) maxGapSeconds = dt;
    if (dt > 1) gapCount += 1;
  }

  const bankedSummary = {};
  for (const kind of ['food', 'wood', 'stone', 'gold']) {
    let min = Infinity;
    let max = -Infinity;
    let depositSteps = 0;
    for (const frame of frames) {
      const value = frame.banked[kind];
      if (value < min) min = value;
      if (value > max) max = value;
    }
    for (let i = 1; i < frames.length; i += 1) {
      if (frames[i].banked[kind] > frames[i - 1].banked[kind]) depositSteps += 1;
    }
    bankedSummary[kind] = {
      start: round3(first.banked[kind]),
      end: round3(last.banked[kind]),
      delta: round3(last.banked[kind] - first.banked[kind]),
      min: round3(min),
      max: round3(max),
      depositSteps,
    };
  }

  const villagerSeconds = { gold: 0, stone: 0, berries: 0, wood: 0, unknown: 0 };
  const unknownTargetObjectIds = new Set();
  const actors = [];
  for (let slot = 0; slot < EXPECTED_ROWS; slot += 1) {
    let liveFrames = 0;
    let missingFrames = 0;
    let foreignFrames = 0;
    let distanceTiles = 0;
    let prevPos = null;
    let firstPos = null;
    let lastPos = null;
    const objectIds = new Set();
    const targetObjectIds = new Set();
    const nodeKinds = new Set();
    let targetedFrames = 0;
    let clearanceSum = 0;
    let minClearance = Infinity;
    const maxHeld = { food: 0, wood: 0, stone: 0, gold: 0, berries: 0 };
    const deposits = { food: 0, wood: 0, stone: 0, gold: 0, berries: 0 };
    const prevHeld = { food: null, wood: null, stone: null, gold: null, berries: null };

    for (const frame of frames) {
      const row = frame.rows[slot];
      if (row.status === 1) {
        liveFrames += 1;
        objectIds.add(row.objectId);
        const pos = { x: round3(row.x), y: round3(row.y) };
        if (!firstPos) firstPos = pos;
        if (prevPos) distanceTiles += Math.hypot(row.x - prevPos.x, row.y - prevPos.y);
        prevPos = { x: row.x, y: row.y };
        lastPos = pos;
        for (const kind of Object.keys(maxHeld)) {
          if (row.held[kind] > maxHeld[kind]) maxHeld[kind] = row.held[kind];
          if (prevHeld[kind] !== null && row.held[kind] + 0.5 < prevHeld[kind]) deposits[kind] += 1;
          prevHeld[kind] = row.held[kind];
        }
        if (row.targetId >= 0) {
          targetedFrames += 1;
          targetObjectIds.add(row.targetObjectId);
          const activity = activityForObjectId(row.targetObjectId);
          nodeKinds.add(activity);
          villagerSeconds[activity] += 1;
          if (activity === 'unknown') unknownTargetObjectIds.add(row.targetObjectId);
          const clearance = Math.hypot(row.x - row.targetX, row.y - row.targetY);
          clearanceSum += clearance;
          if (clearance < minClearance) minClearance = clearance;
        }
      } else {
        if (row.status === 0) missingFrames += 1;
        if (row.status === 2) foreignFrames += 1;
        prevPos = null;
        for (const kind of Object.keys(prevHeld)) prevHeld[kind] = null;
      }
    }

    actors.push({
      slot,
      pinnedId: first.rows[slot].pinnedId,
      objectIds: [...objectIds],
      liveFrames,
      missingFrames,
      foreignFrames,
      firstPosition: firstPos,
      lastPosition: lastPos,
      distanceTiles: round3(distanceTiles),
      maxHeld: Object.fromEntries(Object.entries(maxHeld).map(([k, v]) => [k, round3(v)])),
      deposits,
      targetedFrames,
      targetObjectIds: [...targetObjectIds],
      nodeKinds: [...nodeKinds],
      minClearance: Number.isFinite(minClearance) ? round3(minClearance) : null,
      meanClearance: targetedFrames > 0 ? round3(clearanceSum / targetedFrames) : null,
    });
  }

  // Minimum pairwise live-villager distance: the spacing measurement.
  let minPairwiseDistance = Infinity;
  let minPairwiseFrame = null;
  let minPairwisePair = null;
  let pairCountedFrames = 0;
  const minPerPair = {};
  for (const frame of frames) {
    const live = frame.rows.map((row, slot) => ({ row, slot })).filter((e) => e.row.status === 1);
    if (live.length >= 2) pairCountedFrames += 1;
    for (let i = 0; i < live.length; i += 1) {
      for (let j = i + 1; j < live.length; j += 1) {
        const a = live[i].row;
        const b = live[j].row;
        const distance = Math.hypot(a.x - b.x, a.y - b.y);
        const pairKey = `${live[i].slot}-${live[j].slot}`;
        if (!(pairKey in minPerPair) || distance < minPerPair[pairKey]) minPerPair[pairKey] = round3(distance);
        if (distance < minPairwiseDistance) {
          minPairwiseDistance = distance;
          minPairwiseFrame = frame.seq;
          minPairwisePair = pairKey;
        }
      }
    }
  }

  // Per-activity banked income rate: berry work banks food; the other
  // three activities bank their own stock.
  const bankedKindForActivity = { gold: 'gold', stone: 'stone', wood: 'wood', berries: 'food' };
  const bankedPerVillagerSecond = {};
  for (const [activity, villagerCount] of Object.entries(villagerSeconds)) {
    if (activity === 'unknown') continue;
    const kind = bankedKindForActivity[activity];
    const delta = last.banked[kind] - first.banked[kind];
    bankedPerVillagerSecond[activity] = villagerCount > 0
      ? round3(delta / villagerCount)
      : null;
  }

  // #427 subgroup breakdown: separate walking approach from active-working
  // node clearance and separate moving pairs from same-node / different-node
  // working pairs (adjacent dt === 1s frames only for displacement & gain).
  const subgroupBuckets = Object.fromEntries(
    TRACKED_ACTIVITIES.map((activity) => [activity, {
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
  for (let i = 0; i < frames.length; i += 1) {
    const frame = frames[i];
    const prev = i > 0 ? frames[i - 1] : null;
    const dt = prev ? frame.measuredSeconds - prev.measuredSeconds : null;
    const info = frame.rows.map((row, slot) => {
      if (row.status !== 1) return { live: false };
      const prevRow = prev && prev.rows[slot].status === 1 ? prev.rows[slot] : null;
      const disp = prevRow ? Math.hypot(row.x - prevRow.x, row.y - prevRow.y) : null;
      const rawAct = row.targetId >= 0 ? activityForObjectId(row.targetObjectId) : null;
      const activity = rawAct && rawAct !== 'unknown' ? rawAct : null;
      const prevAct = prevRow && prevRow.targetId >= 0 ? activityForObjectId(prevRow.targetObjectId) : null;
      const clearance = activity ? Math.hypot(row.x - row.targetX, row.y - row.targetY) : null;
      const stationaryWorking = activity !== null && dt === 1 && disp !== null && disp <= ACTIVE_DISPLACEMENT_MAX;
      const gainingWorking = activity !== null && dt === 1 && prevRow !== null
        && prevAct === activity && prevRow.targetId === row.targetId
        && (row.held[activity] - prevRow.held[activity] > GAIN_DELTA_MIN);
      if (activity) {
        const b = subgroupBuckets[activity];
        b.allTargetedClearance.push(clearance);
        if (stationaryWorking) b.activeWorkingClearance.push(clearance);
        if (gainingWorking) b.gainingWorkingClearance.push(clearance);
      }
      return { live: true, row, disp, activity, stationaryWorking, gainingWorking };
    });

    for (let a = 0; a < info.length; a += 1) {
      if (!info[a].live) continue;
      for (let b = a + 1; b < info.length; b += 1) {
        if (!info[b].live) continue;
        const dist = Math.hypot(info[a].row.x - info[b].row.x, info[a].row.y - info[b].row.y);
        pairwiseBuckets.allLive.push(dist);
        if ((info[a].disp !== null && info[a].disp > ACTIVE_DISPLACEMENT_MAX)
            || (info[b].disp !== null && info[b].disp > ACTIVE_DISPLACEMENT_MAX)) {
          pairwiseBuckets.moving.push(dist);
        }
        if (info[a].stationaryWorking && info[b].stationaryWorking) {
          if (info[a].row.targetId === info[b].row.targetId) {
            pairwiseBuckets.sameNodeWorking.push(dist);
            subgroupBuckets[info[a].activity].sameNodeWorkingSpacing.push(dist);
          } else {
            pairwiseBuckets.differentNodeWorking.push(dist);
            if (info[a].activity === info[b].activity) {
              subgroupBuckets[info[a].activity].differentNodeWorkingSpacing.push(dist);
            }
          }
        }
        if (info[a].gainingWorking && info[b].gainingWorking) {
          if (info[a].row.targetId === info[b].row.targetId) {
            pairwiseBuckets.sameNodeGaining.push(dist);
            subgroupBuckets[info[a].activity].sameNodeGainingSpacing.push(dist);
          } else {
            pairwiseBuckets.differentNodeGaining.push(dist);
            if (info[a].activity === info[b].activity) {
              subgroupBuckets[info[a].activity].differentNodeGainingSpacing.push(dist);
            }
          }
        }
      }
    }
  }

  const subgroups = {
    displacementThresholdTiles: ACTIVE_DISPLACEMENT_MAX,
    gainDeltaMin: GAIN_DELTA_MIN,
    activities: Object.fromEntries(
      TRACKED_ACTIVITIES.map((activity) => {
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
    bytes: frames.length * FRAME_BYTES,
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
    banked: bankedSummary,
    villagerSeconds,
    bankedPerVillagerSecond,
    actors,
    spacing: {
      minPairwiseDistance: Number.isFinite(minPairwiseDistance) ? round3(minPairwiseDistance) : null,
      minPairwiseFrame,
      minPairwisePair,
      pairCountedFrames,
      minPerPair,
    },
    subgroups,
    unknownTargetObjectIds: [...unknownTargetObjectIds].sort((a, b) => a - b),
  };
}

export function validateGatherFile(path) {
  const stat = lstatSync(path);
  if (!stat.isFile()) {
    return { ok: false, errors: [`not a regular file: ${path}`], frames: [], summary: null };
  }
  return validateGatherBuffer(readFileSync(path));
}

function formatHumanReport(path, result) {
  if (!result.ok) {
    return [
      `GATHER CANARY INVALID: ${path}`,
      ...result.errors.map((err) => `  - ${err}`),
    ].join('\n');
  }
  const s = result.summary;
  const lines = [
    `GATHER CANARY VALID: ${path}`,
    `  Bytes / Frames : ${s.bytes} B (${s.frames} x ${FRAME_BYTES} B), magic=${s.magic}, seq=${s.seqRange[0]}..${s.seqRange[1]}`,
    `  Measured Time  : ${s.measuredSeconds.start}s -> ${s.measuredSeconds.end}s (span ${s.measuredSeconds.span}s, max step ${s.measuredSeconds.maxStepSeconds}s, gaps>1s: ${s.measuredSeconds.stepsGreaterThan1s})`,
    `  P1 Banked      : food ${s.banked.food.start} -> ${s.banked.food.end} (delta ${s.banked.food.delta}, deposits on ${s.banked.food.depositSteps} frames)`,
    `                  wood ${s.banked.wood.start} -> ${s.banked.wood.end} (delta ${s.banked.wood.delta}, deposits on ${s.banked.wood.depositSteps} frames)`,
    `                  stone ${s.banked.stone.start} -> ${s.banked.stone.end} (delta ${s.banked.stone.delta}, deposits on ${s.banked.stone.depositSteps} frames)`,
    `                  gold ${s.banked.gold.start} -> ${s.banked.gold.end} (delta ${s.banked.gold.delta}, deposits on ${s.banked.gold.depositSteps} frames)`,
    `  Villager-Seconds by activity: gold=${s.villagerSeconds.gold} stone=${s.villagerSeconds.stone} berries=${s.villagerSeconds.berries} wood=${s.villagerSeconds.wood} unknown=${s.villagerSeconds.unknown}`,
    `  Banked / villager-second     : gold=${s.bankedPerVillagerSecond.gold} stone=${s.bankedPerVillagerSecond.stone} berries=${s.bankedPerVillagerSecond.berries} wood=${s.bankedPerVillagerSecond.wood}`,
    `  Spacing        : min pairwise ${s.spacing.minPairwiseDistance} tiles at frame ${s.spacing.minPairwiseFrame} (pair ${s.spacing.minPairwisePair}, over ${s.spacing.pairCountedFrames} frames)`,
  ];
  if (s.unknownTargetObjectIds.length > 0) {
    lines.push(`  Unknown target object ids: ${s.unknownTargetObjectIds.join(', ')} (not re-attributed)`);
  }
  lines.push('  Pinned Villagers:');
  for (const actor of s.actors) {
    const from = actor.firstPosition ? `(${actor.firstPosition.x}, ${actor.firstPosition.y})` : 'n/a';
    const to = actor.lastPosition ? `(${actor.lastPosition.x}, ${actor.lastPosition.y})` : 'n/a';
    lines.push(
      `    [${actor.slot}] pin=${actor.pinnedId} obj=[${actor.objectIds.join(',')}] live=${actor.liveFrames} missing=${actor.missingFrames} foreign=${actor.foreignFrames} pos=${from}->${to} dist=${actor.distanceTiles}t`,
    );
    lines.push(
      `         maxHeld f/w/s/g/b=${actor.maxHeld.food}/${actor.maxHeld.wood}/${actor.maxHeld.stone}/${actor.maxHeld.gold}/${actor.maxHeld.berries} deposits f/w/s/g/b=${actor.deposits.food}/${actor.deposits.wood}/${actor.deposits.stone}/${actor.deposits.gold}/${actor.deposits.berries}`,
    );
    lines.push(
      `         target frames=${actor.targetedFrames} nodes=[${actor.targetObjectIds.join(',')}] kinds=[${actor.nodeKinds.join(',')}] clearance min=${actor.minClearance} mean=${actor.meanClearance}`,
    );
  }
  return lines.join('\n');
}

function main(argv) {
  const jsonMode = argv.includes('--json');
  const positional = argv.filter((arg) => arg !== '--json');
  if (positional.length !== 1 || argv.includes('--help') || argv.includes('-h')) {
    console.error('Usage: node tools/native-telemetry/validate_gather.mjs [--json] <path-to-gather-canary.xsdat>');
    process.exit(2);
  }
  const target = positional[0];
  let result;
  try {
    result = validateGatherFile(target);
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
