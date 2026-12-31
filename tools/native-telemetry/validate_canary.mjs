#!/usr/bin/env node
// validate_canary.mjs - standalone read-only post-exit binary validator for
// OEL349Probe.xs (.xsdat) single-player canary streams (issue #349).
//
// Enforces the full post-exit contract on raw .xsdat bytes:
//   - exact 181 * 112 = 20,272-byte length (zero header, zero partial tail)
//   - int32LE magic === 349001 on every frame (diagnoses big-endian mismatch)
//   - contiguous int32LE seq 0..180
//   - strictly increasing non-negative int32LE measuredSeconds
//   - finite non-negative float32LE stockWood
//   - three distinct non-negative pinnedIds invariant across all 181 frames
//   - row field 5 (reserved target slot) === int32LE -1 (0xffffffff) always
//   - status in {0, 1, 2}; when status !== 1, all 6 detail slots are sentinel
//     -1 / -1.0 (0xffffffff / 0xbf800000) with zero foreign leakage
//   - reports wood stock & per-villager position/woodHeld trajectories.

import { lstatSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const EXPECTED_MAGIC = 349001;
export const EXPECTED_FRAMES = 181;
export const FRAME_BYTES = 112;
export const EXPECTED_TOTAL_BYTES = EXPECTED_FRAMES * FRAME_BYTES;
const SENTINEL_FLOAT_BITS = 0xbf800000; // IEEE-754 float32(-1.0)

function round3(value) {
  return Math.round(value * 1000) / 1000;
}

export function validateCanaryBuffer(buffer) {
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
      errors.push('first 4 bytes match big-endian 349001 rather than little-endian int32');
    }
    return { ok: false, errors, frames: [], summary: null };
  }

  const frames = [];
  let expectedPins = null;

  for (let index = 0; index < EXPECTED_FRAMES; index += 1) {
    const base = index * FRAME_BYTES;
    const magic = buffer.readInt32LE(base);
    if (magic !== EXPECTED_MAGIC) {
      const beHint = buffer.readInt32BE(base) === EXPECTED_MAGIC ? ' (saw big-endian 349001)' : '';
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
    const stockWood = buffer.readFloatLE(base + 12);
    if (!Number.isFinite(stockWood) || stockWood < 0) {
      errors.push(`frame ${index}: invalid stockWood=${stockWood}`);
    }

    const rows = [];
    for (let r = 0; r < 3; r += 1) {
      const rOff = base + 16 + r * 32;
      const pinnedId = buffer.readInt32LE(rOff);
      const status = buffer.readInt32LE(rOff + 4);
      const owner = buffer.readInt32LE(rOff + 8);
      const objectId = buffer.readInt32LE(rOff + 12);
      const reserved = buffer.readInt32LE(rOff + 16);
      const x = buffer.readFloatLE(rOff + 20);
      const y = buffer.readFloatLE(rOff + 24);
      const woodHeld = buffer.readFloatLE(rOff + 28);
      const xBits = buffer.readUInt32LE(rOff + 20);
      const yBits = buffer.readUInt32LE(rOff + 24);
      const woodBits = buffer.readUInt32LE(rOff + 28);

      if (pinnedId < 0) {
        errors.push(`frame ${index} row ${r}: negative pinnedId=${pinnedId}`);
      }
      if (reserved !== -1) {
        errors.push(`frame ${index} row ${r}: field 5 (reserved) must be -1, got ${reserved}`);
      }
      if (status !== 0 && status !== 1 && status !== 2) {
        errors.push(`frame ${index} row ${r}: invalid status=${status}`);
      } else if (status === 1) {
        if (owner !== 1) errors.push(`frame ${index} row ${r}: status=1 requires owner=1, got ${owner}`);
        if (objectId < 0) errors.push(`frame ${index} row ${r}: status=1 requires objectId>=0, got ${objectId}`);
        if (!Number.isFinite(x) || x < 0 || !Number.isFinite(y) || y < 0) {
          errors.push(`frame ${index} row ${r}: status=1 invalid position (${x}, ${y})`);
        }
        if (!Number.isFinite(woodHeld) || woodHeld < 0) {
          errors.push(`frame ${index} row ${r}: status=1 invalid woodHeld=${woodHeld}`);
        }
      } else {
        if (owner !== -1 || objectId !== -1 || xBits !== SENTINEL_FLOAT_BITS
            || yBits !== SENTINEL_FLOAT_BITS || woodBits !== SENTINEL_FLOAT_BITS) {
          errors.push(
            `frame ${index} row ${r}: status=${status} requires redacted sentinels (-1 / -1.0), got owner=${owner}, objectId=${objectId}, x=${x}, y=${y}, woodHeld=${woodHeld}`,
          );
        }
      }
      rows.push({ pinnedId, status, owner, objectId, reserved, x, y, woodHeld });
    }

    const pins = rows.map((row) => row.pinnedId);
    if (new Set(pins).size !== 3) {
      errors.push(`frame ${index}: duplicate pinnedIds [${pins.join(', ')}]`);
    }
    if (!expectedPins) {
      expectedPins = pins;
    } else if (pins[0] !== expectedPins[0] || pins[1] !== expectedPins[1] || pins[2] !== expectedPins[2]) {
      errors.push(`frame ${index}: pinnedIds changed from [${expectedPins.join(', ')}] to [${pins.join(', ')}]`);
    }

    frames.push({ magic, seq, measuredSeconds, stockWood, rows });
    if (errors.length >= 32) break;
  }

  if (errors.length > 0) {
    return { ok: false, errors, frames: [], summary: null };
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

  const actors = [0, 1, 2].map((slot) => {
    const pin = first.rows[slot].pinnedId;
    let liveFrames = 0;
    let missingFrames = 0;
    let foreignFrames = 0;
    let distanceTiles = 0;
    let prevPos = null;
    let firstPos = null;
    let lastPos = null;
    let maxWoodHeld = 0;
    let depositsObserved = 0;
    let prevWood = null;
    const objectIds = new Set();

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
        if (row.woodHeld > maxWoodHeld) maxWoodHeld = row.woodHeld;
        if (prevWood !== null && row.woodHeld + 0.5 < prevWood) depositsObserved += 1;
        prevWood = row.woodHeld;
      } else {
        if (row.status === 0) missingFrames += 1;
        if (row.status === 2) foreignFrames += 1;
        prevPos = null;
        prevWood = null;
      }
    }

    return {
      slot,
      pinnedId: pin,
      objectIds: [...objectIds],
      liveFrames,
      missingFrames,
      foreignFrames,
      firstPosition: firstPos,
      lastPosition: lastPos,
      distanceTiles: round3(distanceTiles),
      maxWoodHeld: round3(maxWoodHeld),
      woodDepositsObserved: depositsObserved,
    };
  });

  let minWood = Infinity;
  let maxWood = -Infinity;
  for (const frame of frames) {
    if (frame.stockWood < minWood) minWood = frame.stockWood;
    if (frame.stockWood > maxWood) maxWood = frame.stockWood;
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
    stockWood: {
      start: round3(first.stockWood),
      end: round3(last.stockWood),
      delta: round3(last.stockWood - first.stockWood),
      min: round3(minWood),
      max: round3(maxWood),
    },
    actors,
  };

  return { ok: true, errors: [], frames, summary };
}

export function validateCanaryFile(path) {
  const stat = lstatSync(path);
  if (!stat.isFile()) {
    return { ok: false, errors: [`not a regular file: ${path}`], frames: [], summary: null };
  }
  return validateCanaryBuffer(readFileSync(path));
}

function formatHumanReport(path, result) {
  if (!result.ok) {
    return [
      `CANARY INVALID: ${path}`,
      ...result.errors.map((err) => `  - ${err}`),
    ].join('\n');
  }
  const s = result.summary;
  const lines = [
    `CANARY VALID: ${path}`,
    `  Bytes / Frames : ${s.bytes} B (${s.frames} x ${FRAME_BYTES} B), magic=${s.magic}, seq=${s.seqRange[0]}..${s.seqRange[1]}`,
    `  Measured Time  : ${s.measuredSeconds.start}s -> ${s.measuredSeconds.end}s (span ${s.measuredSeconds.span}s, max step ${s.measuredSeconds.maxStepSeconds}s, gaps>1s: ${s.measuredSeconds.stepsGreaterThan1s})`,
    `  P1 Wood Stock  : ${s.stockWood.start} -> ${s.stockWood.end} (delta ${s.stockWood.delta >= 0 ? '+' : ''}${s.stockWood.delta}, min ${s.stockWood.min}, max ${s.stockWood.max})`,
    '  Pinned Villagers (field 5 reserved === -1 across all 543 rows):',
  ];
  for (const actor of s.actors) {
    const from = actor.firstPosition ? `(${actor.firstPosition.x}, ${actor.firstPosition.y})` : 'n/a';
    const to = actor.lastPosition ? `(${actor.lastPosition.x}, ${actor.lastPosition.y})` : 'n/a';
    lines.push(
      `    [${actor.slot}] pin=${actor.pinnedId} obj=[${actor.objectIds.join(',')}] live=${actor.liveFrames} missing=${actor.missingFrames} foreign=${actor.foreignFrames} pos=${from}->${to} dist=${actor.distanceTiles}t maxWoodHeld=${actor.maxWoodHeld} deposits=${actor.woodDepositsObserved}`,
    );
  }
  return lines.join('\n');
}

function main(argv) {
  const jsonMode = argv.includes('--json');
  const positional = argv.filter((arg) => arg !== '--json');
  if (positional.length !== 1 || argv.includes('--help') || argv.includes('-h')) {
    console.error('Usage: node tools/native-telemetry/validate_canary.mjs [--json] <path-to-OEL349Probe.xsdat>');
    process.exit(2);
  }
  const target = positional[0];
  let result;
  try {
    result = validateCanaryFile(target);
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
