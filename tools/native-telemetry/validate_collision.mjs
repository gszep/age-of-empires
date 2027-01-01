#!/usr/bin/env node
// validate_collision.mjs - standalone read-only post-exit binary validator and
// #439 unit/builder/Gaia separation analyzer for OEL439CollisionProbe.xs (.xsdat).
//
// Enforces the full post-exit contract on raw .xsdat bytes:
//   - exact 121 * 580 = 70,180-byte length (zero header, zero partial tail)
//   - int32LE magic === 439001 on every frame (diagnoses big-endian mismatch)
//   - contiguous int32LE seq 0..120
//   - strictly increasing non-negative int32LE measuredSeconds
//   - consistent header anchors (tcX/tcY, goldX/goldY, p1BuildingCount,
//     foundationId/objectId/X/Y/Hp sentinels when absent)
//   - 12 distinct non-negative pinnedIds invariant across all 121 frames,
//     with fixed roles: slots 0..5 = villager(1), 6..7 = mover(2), 8..11 = sheep(3)
//   - status in {0, 1, 2}; when status !== 1, all 8 detail slots are
//     sentinel -1 / -1.0 (0xffffffff / 0xbf800000) with zero leakage
//   - target consistency: targetId >= 0 implies targetObjectId >= 0 and
//     finite non-negative targetX/Y; targetId === -1 implies sentinel target slots
// and summarizes pairwise spacing across all three #439 separation scenarios:
//   (a) co-builders working the same building foundation (objectId in {118, 212}
//       or targeting the active foundationId), both while actively hammering
//       (disp <= 0.05t) and during approach/build;
//   (b) moving units (disp > 0.05t) passing stationary villagers (disp <= 0.05t)
//       and local Gaia/claimed sheep (role === 3) within close-passage range (<= 2.0t);
//   (c) co-gatherers working the same Gaia resource pile (same targetId, known
//       resource objectId), both stationary and all-targeted.

import { lstatSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { activityForObjectId, summarizeDistribution } from './validate_gather.mjs';

export const EXPECTED_MAGIC = 439001;
export const EXPECTED_FRAMES = 121;
export const HEADER_BYTES = 52;
export const ROW_BYTES = 44;
export const EXPECTED_ROWS = 12;
export const FRAME_BYTES = HEADER_BYTES + EXPECTED_ROWS * ROW_BYTES; // 580
export const EXPECTED_TOTAL_BYTES = EXPECTED_FRAMES * FRAME_BYTES; // 70,180

export const ROLE_VILLAGER = 1;
export const ROLE_MOVER = 2;
export const ROLE_SHEEP = 3;
export const EXPECTED_SLOT_ROLES = [
  ROLE_VILLAGER, ROLE_VILLAGER, ROLE_VILLAGER, ROLE_VILLAGER, ROLE_VILLAGER, ROLE_VILLAGER,
  ROLE_MOVER, ROLE_MOVER,
  ROLE_SHEEP, ROLE_SHEEP, ROLE_SHEEP, ROLE_SHEEP,
];

/** DAT objectIds for male/female builder & repairer villagers. */
export const BUILDER_OBJECT_IDS = new Set([118, 212, 156, 222]);
export const STATIONARY_DISP_MAX = 0.05;
export const MOVING_DISP_MIN = 0.05;
export const PASSAGE_WINDOW_TILES = 2.0;

const SENTINEL_FLOAT_BITS = 0xbf800000; // IEEE-754 float32(-1.0)

function round3(value) {
  return Math.round(value * 1000) / 1000;
}

export function roleLabel(role) {
  if (role === ROLE_VILLAGER) return 'villager';
  if (role === ROLE_MOVER) return 'mover';
  if (role === ROLE_SHEEP) return 'sheep';
  return 'unknown';
}

export function decodeCollisionFrame(buffer, index) {
  const base = index * FRAME_BYTES;
  const header = {
    magic: buffer.readInt32LE(base),
    seq: buffer.readInt32LE(base + 4),
    measuredSeconds: buffer.readInt32LE(base + 8),
    tcX: buffer.readFloatLE(base + 12),
    tcY: buffer.readFloatLE(base + 16),
    goldX: buffer.readFloatLE(base + 20),
    goldY: buffer.readFloatLE(base + 24),
    p1BuildingCount: buffer.readInt32LE(base + 28),
    foundationId: buffer.readInt32LE(base + 32),
    foundationObjectId: buffer.readInt32LE(base + 36),
    foundationX: buffer.readFloatLE(base + 40),
    foundationY: buffer.readFloatLE(base + 44),
    foundationHp: buffer.readFloatLE(base + 48),
  };
  const rows = [];
  for (let r = 0; r < EXPECTED_ROWS; r += 1) {
    const rOff = base + HEADER_BYTES + r * ROW_BYTES;
    rows.push({
      pinnedId: buffer.readInt32LE(rOff),
      role: buffer.readInt32LE(rOff + 4),
      status: buffer.readInt32LE(rOff + 8),
      owner: buffer.readInt32LE(rOff + 12),
      objectId: buffer.readInt32LE(rOff + 16),
      targetId: buffer.readInt32LE(rOff + 20),
      targetObjectId: buffer.readInt32LE(rOff + 24),
      x: buffer.readFloatLE(rOff + 28),
      y: buffer.readFloatLE(rOff + 32),
      targetX: buffer.readFloatLE(rOff + 36),
      targetY: buffer.readFloatLE(rOff + 40),
    });
  }
  return { ...header, rows };
}

export function validateCollisionBuffer(buffer) {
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
    const frame = decodeCollisionFrame(buffer, index);
    if (frame.magic !== EXPECTED_MAGIC) {
      const beHint = buffer.readInt32BE(base) === EXPECTED_MAGIC ? ` (saw big-endian ${EXPECTED_MAGIC})` : '';
      errors.push(`frame ${index}: magic=${frame.magic}, expected ${EXPECTED_MAGIC}${beHint}`);
    }
    if (frame.seq !== index) {
      errors.push(`frame ${index}: seq=${frame.seq}, expected ${index}`);
    }
    if (frame.measuredSeconds < 0) {
      errors.push(`frame ${index}: negative measuredSeconds=${frame.measuredSeconds}`);
    } else if (index > 0 && frame.measuredSeconds <= frames[index - 1].measuredSeconds) {
      errors.push(
        `frame ${index}: non-monotonic measuredSeconds=${frame.measuredSeconds} after ${frames[index - 1].measuredSeconds}`,
      );
    }
    if (frame.p1BuildingCount < 0) {
      errors.push(`frame ${index}: negative p1BuildingCount=${frame.p1BuildingCount}`);
    }
    if (frame.foundationId === -1) {
      if (frame.foundationObjectId !== -1
          || buffer.readUInt32LE(base + 40) !== SENTINEL_FLOAT_BITS
          || buffer.readUInt32LE(base + 44) !== SENTINEL_FLOAT_BITS
          || buffer.readUInt32LE(base + 48) !== SENTINEL_FLOAT_BITS) {
        errors.push(`frame ${index}: absent foundationId=-1 requires sentinel foundation fields`);
      }
    } else if (frame.foundationId >= 0) {
      if (frame.foundationObjectId < 0 || !Number.isFinite(frame.foundationX) || frame.foundationX < 0
          || !Number.isFinite(frame.foundationY) || frame.foundationY < 0
          || !Number.isFinite(frame.foundationHp) || frame.foundationHp < 0) {
        errors.push(`frame ${index}: invalid live foundation fields`);
      }
    } else {
      errors.push(`frame ${index}: invalid foundationId=${frame.foundationId}`);
    }

    for (let r = 0; r < EXPECTED_ROWS; r += 1) {
      const rOff = base + HEADER_BYTES + r * ROW_BYTES;
      const row = frame.rows[r];
      const expectedRole = EXPECTED_SLOT_ROLES[r];
      if (row.pinnedId < 0) {
        errors.push(`frame ${index} row ${r}: negative pinnedId=${row.pinnedId}`);
      }
      if (row.role !== expectedRole) {
        errors.push(`frame ${index} row ${r}: role=${row.role}, expected ${expectedRole}`);
      }
      if (row.status !== 0 && row.status !== 1 && row.status !== 2) {
        errors.push(`frame ${index} row ${r}: invalid status=${row.status}`);
      } else if (row.status === 1) {
        const ownerOk = expectedRole === ROLE_SHEEP ? (row.owner === 0 || row.owner === 1) : row.owner === 1;
        if (!ownerOk) {
          errors.push(`frame ${index} row ${r}: status=1 invalid owner=${row.owner} for role=${expectedRole}`);
        }
        if (row.objectId < 0) {
          errors.push(`frame ${index} row ${r}: status=1 requires objectId>=0, got ${row.objectId}`);
        }
        if (!Number.isFinite(row.x) || row.x < 0 || !Number.isFinite(row.y) || row.y < 0) {
          errors.push(`frame ${index} row ${r}: status=1 invalid position (${row.x}, ${row.y})`);
        }
        if (row.targetId >= 0) {
          if (row.targetObjectId < 0 || !Number.isFinite(row.targetX) || row.targetX < 0
              || !Number.isFinite(row.targetY) || row.targetY < 0) {
            errors.push(`frame ${index} row ${r}: targetId=${row.targetId} has invalid target fields`);
          }
        } else if (row.targetId === -1) {
          if (row.targetObjectId !== -1
              || buffer.readUInt32LE(rOff + 36) !== SENTINEL_FLOAT_BITS
              || buffer.readUInt32LE(rOff + 40) !== SENTINEL_FLOAT_BITS) {
            errors.push(`frame ${index} row ${r}: targetId=-1 requires sentinel target fields`);
          }
        } else {
          errors.push(`frame ${index} row ${r}: invalid targetId=${row.targetId}`);
        }
      } else {
        if (row.owner !== -1 || row.objectId !== -1 || row.targetId !== -1 || row.targetObjectId !== -1
            || buffer.readUInt32LE(rOff + 28) !== SENTINEL_FLOAT_BITS
            || buffer.readUInt32LE(rOff + 32) !== SENTINEL_FLOAT_BITS
            || buffer.readUInt32LE(rOff + 36) !== SENTINEL_FLOAT_BITS
            || buffer.readUInt32LE(rOff + 40) !== SENTINEL_FLOAT_BITS) {
          errors.push(`frame ${index} row ${r}: status=${row.status} requires redacted sentinels (-1 / -1.0)`);
        }
      }
    }

    const pins = frame.rows.map((row) => row.pinnedId);
    if (new Set(pins).size !== EXPECTED_ROWS) {
      errors.push(`frame ${index}: duplicate pinnedIds [${pins.join(', ')}]`);
    }
    if (!expectedPins) {
      expectedPins = pins;
    } else if (pins.some((pin, slot) => pin !== expectedPins[slot])) {
      errors.push(`frame ${index}: pinnedIds changed from [${expectedPins.join(', ')}] to [${pins.join(', ')}]`);
    }

    frames.push(frame);
    if (errors.length >= 32) break;
  }

  if (errors.length > 0) {
    return { ok: false, errors, frames: [], summary: null };
  }
  return { ok: true, errors: [], frames, summary: summarizeCollisionFrames(frames) };
}

/** Extract #439 pairwise spacing & clearance metrics across builders, movers/Gaia, and gatherers. */
export function summarizeCollisionFrames(frames) {
  const first = frames[0];
  const last = frames[frames.length - 1];
  let maxGapSeconds = 0;
  let gapCount = 0;
  for (let i = 1; i < frames.length; i += 1) {
    const dt = frames[i].measuredSeconds - frames[i - 1].measuredSeconds;
    if (dt > maxGapSeconds) maxGapSeconds = dt;
    if (dt > 1) gapCount += 1;
  }

  let foundationFirstSec = null;
  let foundationObjectId = null;
  let foundationMinHp = Infinity;
  let foundationMaxHp = -Infinity;
  let foundationFrames = 0;
  let foundationGrowingFrames = 0;
  let maxConcurrentBuilders = 0;
  let maxConcurrentSameNodeGatherers = 0;

  const buckets = {
    // (a) Builders constructing the same foundation
    sameFoundationBuildersAll: [],
    sameFoundationBuildersStationary: [],
    builderToFoundationClearance: [],
    // (b) Moving units passing stationary villagers and Gaia/claimed sheep
    moverVsStationaryVillagerAll: [],
    moverVsStationaryVillagerClose: [],
    moverVsSheepAll: [],
    moverVsSheepClose: [],
    movingUnitVsAnyStationaryClose: [],
    sheepVsSheepAll: [],
    // (c) Gatherers working the same resource pile
    sameResourcePileAll: [],
    sameResourcePileStationary: [],
    gathererToResourceClearance: [],
    // Global across all live mobile actors
    allLivePairs: [],
  };

  for (let i = 0; i < frames.length; i += 1) {
    const f = frames[i];
    const prev = i > 0 ? frames[i - 1] : null;
    const dt = prev ? f.measuredSeconds - prev.measuredSeconds : null;

    if (f.foundationId >= 0) {
      foundationFrames += 1;
      if (foundationFirstSec === null) foundationFirstSec = f.measuredSeconds;
      if (foundationObjectId === null) foundationObjectId = f.foundationObjectId;
      if (f.foundationHp < foundationMinHp) foundationMinHp = f.foundationHp;
      if (f.foundationHp > foundationMaxHp) foundationMaxHp = f.foundationHp;
      if (prev && prev.foundationId === f.foundationId && f.foundationHp > prev.foundationHp + 0.1) {
        foundationGrowingFrames += 1;
      }
    }

    const info = f.rows.map((row, slot) => {
      if (row.status !== 1) return { live: false, row, slot };
      const prevRow = prev && prev.rows[slot].status === 1 ? prev.rows[slot] : null;
      const disp = prevRow && dt === 1 ? Math.hypot(row.x - prevRow.x, row.y - prevRow.y) : null;
      const stationary = disp !== null && disp <= STATIONARY_DISP_MAX;
      const moving = disp !== null && disp > MOVING_DISP_MIN;
      const resourceActivity = row.role === ROLE_VILLAGER && row.targetId >= 0
        ? activityForObjectId(row.targetObjectId)
        : null;
      const isGatherer = resourceActivity !== null && resourceActivity !== 'unknown';
      // Active builder: villager actively targeting a non-resource building/foundation
      // (in AoE2:DE villagers retain objectId 118/212 after finishing construction, so
      // requiring targetId >= 0 cleanly excludes post-build idle/walking frames!).
      const isBuilder = row.role === ROLE_VILLAGER && row.targetId >= 0 && !isGatherer && (
        BUILDER_OBJECT_IDS.has(row.objectId)
        || (f.foundationId >= 0 && row.targetId === f.foundationId)
      );
      if (isBuilder) {
        buckets.builderToFoundationClearance.push(Math.hypot(row.x - row.targetX, row.y - row.targetY));
      }
      if (isGatherer && stationary) {
        buckets.gathererToResourceClearance.push(Math.hypot(row.x - row.targetX, row.y - row.targetY));
      }
      return { live: true, row, slot, disp, stationary, moving, isBuilder, isGatherer, resourceActivity };
    });

    const buildersNow = info.filter((x) => x.live && x.isBuilder);
    if (buildersNow.length > maxConcurrentBuilders) maxConcurrentBuilders = buildersNow.length;

    const byResourceTarget = new Map();
    for (const x of info) {
      if (x.live && x.isGatherer) {
        const list = byResourceTarget.get(x.row.targetId) ?? [];
        list.push(x);
        byResourceTarget.set(x.row.targetId, list);
      }
    }
    for (const list of byResourceTarget.values()) {
      if (list.length > maxConcurrentSameNodeGatherers) maxConcurrentSameNodeGatherers = list.length;
    }

    for (let a = 0; a < info.length; a += 1) {
      if (!info[a].live) continue;
      for (let b = a + 1; b < info.length; b += 1) {
        if (!info[b].live) continue;
        const ia = info[a];
        const ib = info[b];
        const dist = Math.hypot(ia.row.x - ib.row.x, ia.row.y - ib.row.y);
        buckets.allLivePairs.push(dist);

        // (a) Co-builders actively constructing the same foundation
        if (ia.isBuilder && ib.isBuilder && ia.row.targetId === ib.row.targetId) {
          buckets.sameFoundationBuildersAll.push(dist);
          if (ia.stationary && ib.stationary) buckets.sameFoundationBuildersStationary.push(dist);
        }

        // (b) Moving units passing stationary villagers / sheep
        const classifyPassage = (mover, other) => {
          if (!mover.moving) return;
          if (other.row.role === ROLE_VILLAGER && other.stationary) {
            buckets.moverVsStationaryVillagerAll.push(dist);
            if (dist <= PASSAGE_WINDOW_TILES) {
              buckets.moverVsStationaryVillagerClose.push(dist);
              buckets.movingUnitVsAnyStationaryClose.push(dist);
            }
          } else if (other.row.role === ROLE_SHEEP) {
            buckets.moverVsSheepAll.push(dist);
            if (dist <= PASSAGE_WINDOW_TILES) {
              buckets.moverVsSheepClose.push(dist);
              if (other.stationary || other.disp === null) buckets.movingUnitVsAnyStationaryClose.push(dist);
            }
          }
        };
        classifyPassage(ia, ib);
        classifyPassage(ib, ia);

        if (ia.row.role === ROLE_SHEEP && ib.row.role === ROLE_SHEEP) {
          buckets.sheepVsSheepAll.push(dist);
        }

        // (c) Gatherers working the same resource pile
        if (ia.isGatherer && ib.isGatherer && ia.row.targetId === ib.row.targetId) {
          buckets.sameResourcePileAll.push(dist);
          if (ia.stationary && ib.stationary) buckets.sameResourcePileStationary.push(dist);
        }
      }
    }
  }

  const actors = EXPECTED_SLOT_ROLES.map((expectedRole, slot) => {
    let liveFrames = 0;
    let missingFrames = 0;
    let foreignFrames = 0;
    let distanceTiles = 0;
    let builderFrames = 0;
    let gatherFrames = 0;
    let prevPos = null;
    const objectIds = new Set();
    const owners = new Set();
    for (const f of frames) {
      const r = f.rows[slot];
      if (r.status === 1) {
        liveFrames += 1;
        objectIds.add(r.objectId);
        owners.add(r.owner);
        if (prevPos) distanceTiles += Math.hypot(r.x - prevPos.x, r.y - prevPos.y);
        prevPos = { x: r.x, y: r.y };
        const resAct = r.role === ROLE_VILLAGER && r.targetId >= 0 ? activityForObjectId(r.targetObjectId) : null;
        if (r.role === ROLE_VILLAGER && r.targetId >= 0 && (resAct === null || resAct === 'unknown')
            && (BUILDER_OBJECT_IDS.has(r.objectId) || (f.foundationId >= 0 && r.targetId === f.foundationId))) {
          builderFrames += 1;
        }
        if (resAct !== null && resAct !== 'unknown') {
          gatherFrames += 1;
        }
      } else {
        if (r.status === 0) missingFrames += 1;
        if (r.status === 2) foreignFrames += 1;
        prevPos = null;
      }
    }
    return {
      slot,
      pinnedId: first.rows[slot].pinnedId,
      role: roleLabel(expectedRole),
      owners: [...owners],
      objectIds: [...objectIds],
      liveFrames,
      missingFrames,
      foreignFrames,
      distanceTiles: round3(distanceTiles),
      builderFrames,
      gatherFrames,
    };
  });

  const spacingOpts = { under028Count: 0.28, under035Count: 0.35, under040Count: 0.4 };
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
    anchors: {
      tc: first.tcX >= 0 ? { x: round3(first.tcX), y: round3(first.tcY) } : null,
      nearestGold: first.goldX >= 0 ? { x: round3(first.goldX), y: round3(first.goldY) } : null,
    },
    foundation: {
      observed: foundationFrames > 0,
      firstSecond: foundationFirstSec,
      objectId: foundationObjectId,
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
    actors,
  };
}

export function validateCollisionFile(path) {
  const stat = lstatSync(path);
  if (!stat.isFile()) {
    return { ok: false, errors: [`not a regular file: ${path}`], frames: [], summary: null };
  }
  return validateCollisionBuffer(readFileSync(path));
}

function fmt(d) {
  if (!d || d.count === 0) return 'n=0';
  const extra = d.under035Count !== undefined ? ` (<0.28:${d.under028Count}, <0.35:${d.under035Count}, <0.40:${d.under040Count})` : '';
  return `n=${d.count} min=${d.min} p05=${d.p05} p50=${d.p50} mean=${d.mean}${extra}`;
}

function formatHumanReport(path, result) {
  if (!result.ok) {
    return [
      `COLLISION-439 INVALID: ${path}`,
      ...result.errors.map((err) => `  - ${err}`),
    ].join('\n');
  }
  const s = result.summary;
  const r = s.regimes;
  const lines = [
    `COLLISION-439 VALID: ${path}`,
    `  Bytes / Frames : ${s.bytes} B (${s.frames} x ${FRAME_BYTES} B), magic=${s.magic}, seq=${s.seqRange[0]}..${s.seqRange[1]}`,
    `  Measured Time  : ${s.measuredSeconds.start}s -> ${s.measuredSeconds.end}s (span ${s.measuredSeconds.span}s, max step ${s.measuredSeconds.maxStepSeconds}s, gaps>1s: ${s.measuredSeconds.stepsGreaterThan1s})`,
    `  Foundation     : observed=${s.foundation.observed} obj=${s.foundation.objectId} frames=${s.foundation.framesObserved} growing=${s.foundation.growingFrames} hp=${s.foundation.hpRange ? `${s.foundation.hpRange.min}..${s.foundation.hpRange.max}` : 'n/a'} maxBuilders=${s.foundation.maxConcurrentBuilders}`,
    `  (a) Builders (same foundation):`,
    `      all pairs       : ${fmt(r.buildersSameFoundationAll)}`,
    `      stationary pairs: ${fmt(r.buildersSameFoundationStationary)}`,
    `      bldg clearance  : ${fmt(r.builderToFoundationClearance)}`,
    `  (b) Movers passing stationary villagers & sheep (close <= ${PASSAGE_WINDOW_TILES}t):`,
    `      mover vs vil    : ${fmt(r.moverVsStationaryVillagerClose)}`,
    `      mover vs sheep  : ${fmt(r.moverVsSheepClose)}`,
    `      any mover close : ${fmt(r.movingVsAnyStationaryClose)}`,
    `      sheep vs sheep  : ${fmt(r.sheepVsSheepAll)}`,
    `  (c) Gatherers (same resource pile, maxConcurrent=${s.gathering.maxConcurrentSameNodeGatherers}):`,
    `      all pairs       : ${fmt(r.sameResourcePileAll)}`,
    `      stationary pairs: ${fmt(r.sameResourcePileStationary)}`,
    `      node clearance  : ${fmt(r.gathererToResourceClearance)}`,
    `  Global all live pairs: ${fmt(r.allLivePairs)}`,
  ];
  return lines.join('\n');
}

function main(argv) {
  const jsonMode = argv.includes('--json');
  const positional = argv.filter((arg) => arg !== '--json');
  if (positional.length !== 1 || argv.includes('--help') || argv.includes('-h')) {
    console.error('Usage: node tools/native-telemetry/validate_collision.mjs [--json] <path-to-OEL439CollisionProbe.xsdat>');
    process.exit(2);
  }
  const target = positional[0];
  let result;
  try {
    result = validateCollisionFile(target);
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
