#!/usr/bin/env node
// validate_arabia.mjs - standalone read-only post-exit binary validator and
// ARABIA_V5 comparison report for OEL349ArabiaProbe.xs (.xsdat) single-player
// canary streams (issue #349). Sibling of validate_canary.mjs (magic 349001);
// this tool reads the opening-geometry probe's magic-349002 frames.
//
// Enforces the full post-exit contract on raw .xsdat bytes:
//   - exact 10 * 84 = 840-byte length (zero header, zero partial tail)
//   - int32LE magic === 349002 on every frame (diagnoses big-endian mismatch)
//   - contiguous int32LE seq 0..9
//   - strictly increasing non-negative int32LE measuredSeconds
//   - tcStatus in {0, 1}; when tcStatus !== 1, every float is sentinel
//     -1.0 (0xbf800000) and every count is 0 (no invented geometry)
//   - treeDist list: sentinel or finite >= 0, sentinels only at the tail,
//     non-sentinel entries strictly ordered ascending
//   - stragglerCount agrees with the within-8.0 portion of the tree list
//     (band-edge float32 rounding is tolerated, real drift is not)
//   - woodlineDist is sentinel or beyond the 8.0-tile straggler band, and
//     equals the nearest beyond-band entry whenever the five-nearest list
//     contains one
//   - per resource type: nearest distance and within-band count agree
//     (sentinel nearest => zero count; beyond-band nearest => zero count;
//      in-band nearest => nonzero count)
//   - then compares every tick's geometry against the reconciled OEL
//     ARABIA_V5 opening bounds from tools/playtest-sweep/lib.mjs
//     (minStragglersWithin8 and the sheep/berries/gold/stone distance bands)
//     and reports the verdict. The woodline distance has no band: owned
//     Arabia.rms places the global forest with set_avoid_player_start_areas
//     and no min_distance_to_players, so it is reported as a measurement
//     only, never pass/fail.
//
// Exit codes: 0 = valid stream and every tick inside the ARABIA_V5 bounds;
//             1 = invalid stream (bytes contradict the frame contract);
//             2 = valid stream, but the measured opening is out of bounds.
//
// Edge tolerance: the probe computes distances in double and writes
// float32; values within EDGE_EPS of a band edge are treated as
// at-the-edge rather than clearly inside or outside, so rounding never
// manufactures a pass or a fail.

import { lstatSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ARABIA_DE_OPENING_BOUNDS } from '../playtest-sweep/lib.mjs';

export const EXPECTED_MAGIC = 349002;
export const EXPECTED_FRAMES = 10;
export const FRAME_BYTES = 84;
export const EXPECTED_TOTAL_BYTES = EXPECTED_FRAMES * FRAME_BYTES;
export const EDGE_EPS = 1e-3;
const SENTINEL_FLOAT_BITS = 0xbf800000; // IEEE-754 float32(-1.0)

// Reconciled band edges for the within-band cluster counts, in frame
// field order. Distances are compared against ARABIA_DE_OPENING_BOUNDS
// bands; the counts use the same bands' outer edges so the report can
// verify cluster completeness (expected sizes from the owned DE
// Arabia sources: 4 starting herdables, 6 primary forage bushes,
// 7 primary gold, 5 primary stone).
export const ARABIA_FRAME_BANDS = {
  straggler: 8.0,
  sheep: ARABIA_DE_OPENING_BOUNDS.sheep[1],
  berries: ARABIA_DE_OPENING_BOUNDS.berries[1],
  gold: ARABIA_DE_OPENING_BOUNDS.gold[1],
  stone: ARABIA_DE_OPENING_BOUNDS.stone[1],
};

export const ARABIA_EXPECTED_CLUSTERS = {
  sheep: 4,
  berries: 6,
  gold: 7,
  stone: 5,
};

function round3(value) {
  return Math.round(value * 1000) / 1000;
}

function isSentinelFloat(buffer, offset) {
  return buffer.readUInt32LE(offset) === SENTINEL_FLOAT_BITS;
}

function readFrame(buffer, index) {
  const base = index * FRAME_BYTES;
  const treeDist = [];
  for (let k = 0; k < 5; k += 1) {
    treeDist.push(buffer.readFloatLE(base + 28 + k * 4));
  }
  return {
    magic: buffer.readInt32LE(base),
    seq: buffer.readInt32LE(base + 4),
    measuredSeconds: buffer.readInt32LE(base + 8),
    tcStatus: buffer.readInt32LE(base + 12),
    tcX: buffer.readFloatLE(base + 16),
    tcY: buffer.readFloatLE(base + 20),
    stragglerCount: buffer.readInt32LE(base + 24),
    treeDist,
    woodlineDist: buffer.readFloatLE(base + 48),
    sheepCount: buffer.readInt32LE(base + 52),
    sheepDist: buffer.readFloatLE(base + 56),
    berryCount: buffer.readInt32LE(base + 60),
    berryDist: buffer.readFloatLE(base + 64),
    goldCount: buffer.readInt32LE(base + 68),
    goldDist: buffer.readFloatLE(base + 72),
    stoneCount: buffer.readInt32LE(base + 76),
    stoneDist: buffer.readFloatLE(base + 80),
  };
}

function validateFrameTreeList(frame, index, errors) {
  let sawSentinel = false;
  for (let k = 0; k < 5; k += 1) {
    const d = frame.treeDist[k];
    if (isSentinelFrameValue(d)) {
      sawSentinel = true;
    } else {
      if (sawSentinel) {
        errors.push(`frame ${index}: treeDist[${k}]=${round3(d)} appears after a sentinel slot`);
      }
      if (!Number.isFinite(d) || d < 0) {
        errors.push(`frame ${index}: treeDist[${k}]=${d} is neither sentinel -1.0 nor a finite non-negative distance`);
      } else if (k > 0) {
        const prev = frame.treeDist[k - 1];
        if (!isSentinelFrameValue(prev) && d < prev) {
          errors.push(`frame ${index}: treeDist not ascending (${round3(prev)} at ${k - 1} before ${round3(d)} at ${k})`);
        }
      }
    }
  }
}

function isSentinelFrameValue(value) {
  return Number.isFinite(value) && Math.abs(value + 1) < 1e-6;
}

function validateResourceSlot(frame, index, errors, name, dist, count, band) {
  if (!Number.isFinite(count) || count < 0 || !Number.isInteger(count)) {
    errors.push(`frame ${index}: ${name}Count=${count} is not a non-negative integer`);
    return;
  }
  if (isSentinelFrameValue(dist)) {
    if (count !== 0) {
      errors.push(`frame ${index}: ${name}Dist sentinel -1.0 requires ${name}Count=0, got ${count}`);
    }
    return;
  }
  if (!Number.isFinite(dist) || dist < 0) {
    errors.push(`frame ${index}: ${name}Dist=${dist} is neither sentinel -1.0 nor a finite non-negative distance`);
    return;
  }
  if (dist > band + EDGE_EPS && count !== 0) {
    errors.push(`frame ${index}: ${name}Dist=${round3(dist)} beyond band ${band} but ${name}Count=${count}`);
  }
  if (dist <= band - EDGE_EPS && count === 0) {
    errors.push(`frame ${index}: ${name}Dist=${round3(dist)} inside band ${band} but ${name}Count=0`);
  }
}

function validateFrame(buffer, base, index, frame, previous, errors) {
  if (frame.magic !== EXPECTED_MAGIC) {
    const beHint = buffer.readInt32BE(base) === EXPECTED_MAGIC ? ' (saw big-endian 349002)' : '';
    errors.push(`frame ${index}: magic=${frame.magic}, expected ${EXPECTED_MAGIC}${beHint}`);
  }
  if (frame.seq !== index) {
    errors.push(`frame ${index}: seq=${frame.seq}, expected ${index}`);
  }
  if (frame.measuredSeconds < 0) {
    errors.push(`frame ${index}: negative measuredSeconds=${frame.measuredSeconds}`);
  } else if (index > 0 && frame.measuredSeconds <= previous.measuredSeconds) {
    errors.push(
      `frame ${index}: non-monotonic measuredSeconds=${frame.measuredSeconds} after ${previous.measuredSeconds}`,
    );
  }
  if (frame.tcStatus !== 0 && frame.tcStatus !== 1) {
    errors.push(`frame ${index}: invalid tcStatus=${frame.tcStatus}`);
    return;
  }

  const floatFields = [
    ['tcX', frame.tcX], ['tcY', frame.tcY],
    ['treeDist0', frame.treeDist[0]], ['treeDist1', frame.treeDist[1]],
    ['treeDist2', frame.treeDist[2]], ['treeDist3', frame.treeDist[3]],
    ['treeDist4', frame.treeDist[4]], ['woodlineDist', frame.woodlineDist],
    ['sheepDist', frame.sheepDist], ['berryDist', frame.berryDist],
    ['goldDist', frame.goldDist], ['stoneDist', frame.stoneDist],
  ];
  const countFields = [
    ['stragglerCount', frame.stragglerCount], ['sheepCount', frame.sheepCount],
    ['berryCount', frame.berryCount], ['goldCount', frame.goldCount],
    ['stoneCount', frame.stoneCount],
  ];

  if (frame.tcStatus === 0) {
    for (const [name, value] of floatFields) {
      if (!isSentinelFrameValue(value)) {
        errors.push(`frame ${index}: tcStatus=0 requires ${name} sentinel -1.0, got ${round3(value)}`);
      }
    }
    for (const [name, value] of countFields) {
      if (value !== 0) {
        errors.push(`frame ${index}: tcStatus=0 requires ${name}=0, got ${value}`);
      }
    }
    return;
  }

  if (!Number.isFinite(frame.tcX) || frame.tcX < 0 || !Number.isFinite(frame.tcY) || frame.tcY < 0) {
    errors.push(`frame ${index}: tcStatus=1 invalid TC position (${frame.tcX}, ${frame.tcY})`);
  }
  if (!Number.isInteger(frame.stragglerCount) || frame.stragglerCount < 0) {
    errors.push(`frame ${index}: stragglerCount=${frame.stragglerCount} is not a non-negative integer`);
  } else {
    // The five-nearest list must agree with the within-band count: when
    // fewer than five trees sit within the band, every band tree is in
    // the list; when five or more do, the whole list is within-band.
    // Tolerate one slot of disagreement for entries sitting within
    // EDGE_EPS of the 8.0 band edge (double->float32 rounding).
    const band = ARABIA_FRAME_BANDS.straggler;
    const atEdge = frame.treeDist.some(
      (d) => !isSentinelFrameValue(d) && Number.isFinite(d) && Math.abs(d - band) <= EDGE_EPS,
    );
    let listedInBand = 0;
    for (const d of frame.treeDist) {
      if (!isSentinelFrameValue(d) && Number.isFinite(d) && d <= band + EDGE_EPS) {
        listedInBand += 1;
      }
    }
    const expectedListed = Math.min(frame.stragglerCount, 5);
    const slack = atEdge ? 1 : 0;
    if (Math.abs(listedInBand - expectedListed) > slack) {
      errors.push(
        `frame ${index}: stragglerCount=${frame.stragglerCount} but the five-nearest list holds ${listedInBand} trees within ${band} tiles`,
      );
    }
  }
  validateFrameTreeList(frame, index, errors);
  if (isSentinelFrameValue(frame.woodlineDist)) {
    // No tree beyond the band was found; that is only consistent when the
    // five-nearest list holds no beyond-band entry either.
    const band = ARABIA_FRAME_BANDS.straggler;
    const beyond = frame.treeDist.filter(
      (d) => !isSentinelFrameValue(d) && Number.isFinite(d) && d > band + EDGE_EPS,
    );
    if (beyond.length > 0) {
      errors.push(
        `frame ${index}: woodlineDist sentinel -1.0 but treeDist lists ${round3(beyond[0])} beyond the ${band}-tile band`,
      );
    }
  } else if (!Number.isFinite(frame.woodlineDist) || frame.woodlineDist < 0) {
    errors.push(`frame ${index}: woodlineDist=${frame.woodlineDist} is neither sentinel -1.0 nor a finite non-negative distance`);
  } else {
    const band = ARABIA_FRAME_BANDS.straggler;
    if (frame.woodlineDist <= band - EDGE_EPS) {
      errors.push(`frame ${index}: woodlineDist=${round3(frame.woodlineDist)} must be beyond the ${band}-tile straggler band`);
    }
    const beyond = frame.treeDist.filter(
      (d) => !isSentinelFrameValue(d) && Number.isFinite(d) && d > band + EDGE_EPS,
    );
    if (beyond.length > 0) {
      const nearestBeyond = Math.min(...beyond);
      if (Math.abs(frame.woodlineDist - nearestBeyond) > EDGE_EPS) {
        errors.push(
          `frame ${index}: woodlineDist=${round3(frame.woodlineDist)} but the nearest beyond-band tree in the list is ${round3(nearestBeyond)}`,
        );
      }
    } else if (!isSentinelFrameValue(frame.treeDist[4])) {
      if (frame.woodlineDist < frame.treeDist[4] - EDGE_EPS) {
        errors.push(
          `frame ${index}: woodlineDist=${round3(frame.woodlineDist)} is nearer than the fifth-nearest tree ${round3(frame.treeDist[4])}`,
        );
      }
    }
  }
  validateResourceSlot(frame, index, errors, 'sheep', frame.sheepDist, frame.sheepCount, ARABIA_FRAME_BANDS.sheep);
  validateResourceSlot(frame, index, errors, 'berry', frame.berryDist, frame.berryCount, ARABIA_FRAME_BANDS.berries);
  validateResourceSlot(frame, index, errors, 'gold', frame.goldDist, frame.goldCount, ARABIA_FRAME_BANDS.gold);
  validateResourceSlot(frame, index, errors, 'stone', frame.stoneDist, frame.stoneCount, ARABIA_FRAME_BANDS.stone);
}

function inBand(value, [lo, hi]) {
  return Number.isFinite(value) && value >= lo && value <= hi;
}

/** Compare one parsed frame's geometry against the reconciled OEL
 * ARABIA_V5 opening bounds. A frame without a TC, or with a missing
 * resource type (sentinel distance), fails the affected checks: a
 * missing measurement is never counted as in-bounds. */
export function compareArabiaFrame(frame, bounds = ARABIA_DE_OPENING_BOUNDS) {
  const failures = [];
  if (frame.tcStatus !== 1) {
    failures.push('no P1 Town Center this tick');
    return {
      seq: frame.seq,
      measuredSeconds: frame.measuredSeconds,
      stragglersOk: false,
      bandsOk: { sheep: false, berries: false, gold: false, stone: false },
      allResourcesInBounds: false,
      tickOk: false,
      failures,
    };
  }
  let stragglersOk = frame.stragglerCount >= bounds.minStragglersWithin8;
  if (!stragglersOk) {
    failures.push(
      `stragglers within 8 tiles: ${frame.stragglerCount} < ${bounds.minStragglersWithin8}`,
    );
  }
  const nearest = {
    sheep: frame.sheepDist,
    berries: frame.berryDist,
    gold: frame.goldDist,
    stone: frame.stoneDist,
  };
  const bandsOk = {};
  for (const key of ['sheep', 'berries', 'gold', 'stone']) {
    bandsOk[key] = inBand(nearest[key], bounds[key]);
    if (!bandsOk[key]) {
      const d = nearest[key];
      const shown = Number.isFinite(d) && d >= 0 ? round3(d) : 'absent';
      failures.push(`nearest ${key} ${shown} outside band [${bounds[key][0]}, ${bounds[key][1]}]`);
    }
  }
  const allResourcesInBounds = bandsOk.sheep && bandsOk.berries && bandsOk.gold && bandsOk.stone;
  return {
    seq: frame.seq,
    measuredSeconds: frame.measuredSeconds,
    stragglersOk,
    bandsOk,
    allResourcesInBounds,
    tickOk: frame.tcStatus === 1 && stragglersOk && allResourcesInBounds,
    failures,
  };
}

function compareStream(frames, bounds) {
  const perTick = frames.map((frame) => compareArabiaFrame(frame, bounds));
  const failures = [];
  for (const tick of perTick) {
    for (const failure of tick.failures) {
      failures.push(`tick ${tick.measuredSeconds}s: ${failure}`);
    }
  }
  const rangeOf = (values) => {
    const finite = values.filter((v) => Number.isFinite(v) && v >= 0);
    if (finite.length === 0) return null;
    return [round3(Math.min(...finite)), round3(Math.max(...finite))];
  };
  return {
    bounds,
    perTick,
    allTicksInBounds: perTick.every((tick) => tick.tickOk),
    ticksInBounds: perTick.filter((tick) => tick.tickOk).length,
    failures,
    nearestRanges: {
      sheep: rangeOf(frames.map((f) => f.sheepDist)),
      berries: rangeOf(frames.map((f) => f.berryDist)),
      gold: rangeOf(frames.map((f) => f.goldDist)),
      stone: rangeOf(frames.map((f) => f.stoneDist)),
      woodline: rangeOf(frames.map((f) => f.woodlineDist)),
    },
    counts: {
      sheep: frames.map((f) => f.sheepCount),
      berries: frames.map((f) => f.berryCount),
      gold: frames.map((f) => f.goldCount),
      stone: frames.map((f) => f.stoneCount),
    },
    expectedClusters: ARABIA_EXPECTED_CLUSTERS,
  };
}

export function validateArabiaBuffer(buffer, bounds = ARABIA_DE_OPENING_BOUNDS) {
  const errors = [];
  if (!Buffer.isBuffer(buffer)) {
    return { ok: false, errors: ['input must be a Buffer'], frames: [], summary: null, comparison: null };
  }
  if (buffer.length !== EXPECTED_TOTAL_BYTES) {
    const complete = Math.floor(buffer.length / FRAME_BYTES);
    const remainder = buffer.length % FRAME_BYTES;
    errors.push(
      `expected exactly ${EXPECTED_TOTAL_BYTES} bytes (${EXPECTED_FRAMES} x ${FRAME_BYTES}), got ${buffer.length} bytes (${complete} whole frames + ${remainder} trailing bytes)`,
    );
    if (buffer.length >= 4 && buffer.readInt32BE(0) === EXPECTED_MAGIC && buffer.readInt32LE(0) !== EXPECTED_MAGIC) {
      errors.push('first 4 bytes match big-endian 349002 rather than little-endian int32');
    }
    return { ok: false, errors, frames: [], summary: null, comparison: null };
  }

  const frames = [];
  for (let index = 0; index < EXPECTED_FRAMES; index += 1) {
    const base = index * FRAME_BYTES;
    const frame = readFrame(buffer, index);
    validateFrame(buffer, base, index, frame, index > 0 ? frames[index - 1] : null, errors);
    frames.push(frame);
    if (errors.length >= 32) break;
  }

  if (errors.length > 0) {
    return { ok: false, errors, frames: [], summary: null, comparison: null };
  }

  const first = frames[0];
  const last = frames[EXPECTED_FRAMES - 1];
  let maxGapSeconds = 0;
  let gapCount = 0;
  for (let i = 1; i < frames.length; i += 1) {
    const dt = frames[i].measuredSeconds - frames[i - 1].measuredSeconds;
    if (dt > maxGapSeconds) maxGapSeconds = dt;
    if (dt > 1) gapCount += 1;
  }

  const tcFrames = frames.filter((f) => f.tcStatus === 1);
  let maxTcDrift = 0;
  if (tcFrames.length > 0) {
    for (const f of tcFrames) {
      const drift = Math.hypot(f.tcX - tcFrames[0].tcX, f.tcY - tcFrames[0].tcY);
      if (drift > maxTcDrift) maxTcDrift = drift;
    }
  }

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
    townCenter: {
      framesWithTc: tcFrames.length,
      position: tcFrames.length ? { x: round3(tcFrames[0].tcX), y: round3(tcFrames[0].tcY) } : null,
      maxDriftTiles: round3(maxTcDrift),
      plausiblePosition: tcFrames.length > 0 && tcFrames.every((f) => f.tcX <= 1000 && f.tcY <= 1000),
    },
  };

  const comparison = compareStream(frames, bounds);
  return { ok: true, errors: [], frames, summary, comparison };
}

export function validateArabiaFile(path, bounds = ARABIA_DE_OPENING_BOUNDS) {
  const stat = lstatSync(path);
  if (!stat.isFile()) {
    return { ok: false, errors: [`not a regular file: ${path}`], frames: [], summary: null, comparison: null };
  }
  return validateArabiaBuffer(readFileSync(path), bounds);
}

function formatDist(value) {
  if (value === null) return 'n/a';
  if (!Number.isFinite(value) || value < 0) return 'absent';
  return round3(value).toFixed(1);
}

function formatBand([lo, hi]) {
  return `[${lo.toFixed(1)}, ${hi.toFixed(1)}]`;
}

function formatHumanReport(path, result) {
  if (!result.ok) {
    return [
      `ARABIA CANARY INVALID: ${path}`,
      ...result.errors.map((err) => `  - ${err}`),
    ].join('\n');
  }
  const s = result.summary;
  const c = result.comparison;
  const lines = [
    `ARABIA CANARY VALID: ${path}`,
    `  Bytes / Frames : ${s.bytes} B (${s.frames} x ${FRAME_BYTES} B), magic=${s.magic}, seq=${s.seqRange[0]}..${s.seqRange[1]}`,
    `  Measured Time  : ${s.measuredSeconds.start}s -> ${s.measuredSeconds.end}s (span ${s.measuredSeconds.span}s, max step ${s.measuredSeconds.maxStepSeconds}s, gaps>1s: ${s.measuredSeconds.stepsGreaterThan1s})`,
    `  Town Center    : ${s.townCenter.framesWithTc}/${s.frames} ticks measured from (${s.townCenter.position?.x}, ${s.townCenter.position?.y}) with max drift ${s.townCenter.maxDriftTiles}t${s.townCenter.plausiblePosition ? '' : ' [WARNING: position beyond 1000 tiles - confirm tile-space positions]'}`,
    '  Per-tick opening geometry (Euclidean tiles from TC):',
    '    tick  stragg  trees[5 nearest]                    woodline  sheep(cnt)   berries(cnt) gold(cnt)    stone(cnt)',
  ];
  for (const frame of result.frames) {
    const trees = frame.treeDist.map((d) => (isSentinelFrameValue(d) ? '  -  ' : d.toFixed(1))).join(' ');
    lines.push(
      `    ${String(frame.measuredSeconds).padStart(4)}s  ${String(frame.stragglerCount).padStart(6)}  ${trees}  ${formatDist(frame.woodlineDist).padStart(8)}  `
      + `${formatDist(frame.sheepDist).padStart(5)}(${frame.sheepCount})  ${formatDist(frame.berryDist).padStart(5)}(${frame.berryCount})  `
      + `${formatDist(frame.goldDist).padStart(5)}(${frame.goldCount})  ${formatDist(frame.stoneDist).padStart(5)}(${frame.stoneCount})`,
    );
  }
  lines.push(`  ARABIA_V5 bounds (ARABIA_DE_OPENING_BOUNDS, tools/playtest-sweep/lib.mjs):`);
  lines.push(
    `    stragglers >= ${c.bounds.minStragglersWithin8} within 8.0t : ${c.perTick.every((t) => t.stragglersOk) ? 'PASS' : 'FAIL'}`,
  );
  for (const key of ['sheep', 'berries', 'gold', 'stone']) {
    const ok = c.perTick.every((t) => t.bandsOk[key]);
    const range = c.nearestRanges[key];
    lines.push(
      `    ${key.padEnd(8)} ${formatBand(c.bounds[key])} : ${ok ? 'PASS' : 'FAIL'} (nearest ${range ? `${range[0]}..${range[1]}` : 'absent'})`,
    );
  }
  lines.push(
    `    woodline (no band; measured only)  : ${c.nearestRanges.woodline ? `${c.nearestRanges.woodline[0]}..${c.nearestRanges.woodline[1]}` : 'absent'}`,
  );
  const expected = c.expectedClusters;
  lines.push(
    `    cluster counts within band edges   : sheep ${c.counts.sheep[0]}..${c.counts.sheep.at(-1)} (expect ${expected.sheep}), `
    + `berries ${c.counts.berries[0]}..${c.counts.berries.at(-1)} (expect ${expected.berries}), `
    + `gold ${c.counts.gold[0]}..${c.counts.gold.at(-1)} (expect ${expected.gold}), `
    + `stone ${c.counts.stone[0]}..${c.counts.stone.at(-1)} (expect ${expected.stone})`,
  );
  if (c.allTicksInBounds) {
    lines.push(`  Opening verdict: IN BOUNDS (${c.ticksInBounds}/${c.perTick.length} ticks)`);
  } else {
    lines.push(`  Opening verdict: OUT OF BOUNDS (${c.ticksInBounds}/${c.perTick.length} ticks)`);
    for (const failure of c.failures.slice(0, 20)) {
      lines.push(`    - ${failure}`);
    }
    if (c.failures.length > 20) {
      lines.push(`    - ... and ${c.failures.length - 20} more`);
    }
  }
  return lines.join('\n');
}

function main(argv) {
  const jsonMode = argv.includes('--json');
  const positional = argv.filter((arg) => arg !== '--json');
  if (positional.length !== 1 || argv.includes('--help') || argv.includes('-h')) {
    console.error('Usage: node tools/native-telemetry/validate_arabia.mjs [--json] <path-to-OEL349ArabiaProbe.xsdat>');
    console.error('Exit codes: 0 valid+in-bounds, 1 invalid stream, 2 valid+out-of-bounds.');
    process.exit(3);
  }
  const target = positional[0];
  let result;
  try {
    result = validateArabiaFile(target);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    result = { ok: false, errors: [message], frames: [], summary: null, comparison: null };
  }
  if (jsonMode) {
    console.log(JSON.stringify({
      ok: result.ok,
      inBounds: result.ok ? result.comparison.allTicksInBounds : null,
      errors: result.errors,
      summary: result.summary,
      comparison: result.ok ? result.comparison : null,
    }, null, 2));
  } else {
    console.log(formatHumanReport(target, result));
  }
  if (!result.ok) process.exit(1);
  if (!result.comparison.allTicksInBounds) process.exit(2);
  process.exit(0);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2));
}
