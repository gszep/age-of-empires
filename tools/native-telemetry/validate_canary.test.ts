import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  EXPECTED_FRAMES,
  EXPECTED_MAGIC,
  EXPECTED_TOTAL_BYTES,
  FRAME_BYTES,
  validateCanaryBuffer,
} from './validate_canary.mjs';

const SCRIPT = fileURLToPath(new URL('./validate_canary.mjs', import.meta.url));
let scratchDir: string | undefined;

afterEach(() => {
  if (scratchDir) {
    rmSync(scratchDir, { recursive: true, force: true });
    scratchDir = undefined;
  }
});

interface RowInput {
  pinnedId: number;
  status: number;
  owner: number;
  objectId: number;
  reserved?: number;
  x: number;
  y: number;
  woodHeld: number;
}

function buildValidStream(mutateFrame?: (seq: number, rows: [RowInput, RowInput, RowInput], header: { magic: number; seq: number; stamp: number; stockWood: number }) => void): Buffer {
  const buf = Buffer.alloc(EXPECTED_TOTAL_BYTES);
  for (let seq = 0; seq < EXPECTED_FRAMES; seq += 1) {
    const header = {
      magic: EXPECTED_MAGIC,
      seq,
      stamp: 2 + seq,
      stockWood: 200 + Math.floor(seq / 10) * 10,
    };
    const rows: [RowInput, RowInput, RowInput] = [
      { pinnedId: 10, status: 1, owner: 1, objectId: 83, reserved: -1, x: 12.5 + seq * 0.05, y: 24.0, woodHeld: seq % 10 },
      { pinnedId: 11, status: seq < 120 ? 1 : 0, owner: seq < 120 ? 1 : -1, objectId: seq < 120 ? 212 : -1, reserved: -1, x: seq < 120 ? 14.0 : -1, y: seq < 120 ? 25.5 : -1, woodHeld: seq < 120 ? (seq * 0.4) % 10 : -1 },
      { pinnedId: 12, status: seq < 150 ? 1 : 2, owner: seq < 150 ? 1 : -1, objectId: seq < 150 ? 218 : -1, reserved: -1, x: seq < 150 ? 15.0 : -1, y: seq < 150 ? 26.0 + seq * 0.02 : -1, woodHeld: seq < 150 ? 4 : -1 },
    ];
    mutateFrame?.(seq, rows, header);

    const base = seq * FRAME_BYTES;
    buf.writeInt32LE(header.magic, base);
    buf.writeInt32LE(header.seq, base + 4);
    buf.writeInt32LE(header.stamp, base + 8);
    buf.writeFloatLE(header.stockWood, base + 12);
    for (let r = 0; r < 3; r += 1) {
      const rOff = base + 16 + r * 32;
      const row = rows[r];
      buf.writeInt32LE(row.pinnedId, rOff);
      buf.writeInt32LE(row.status, rOff + 4);
      buf.writeInt32LE(row.owner, rOff + 8);
      buf.writeInt32LE(row.objectId, rOff + 12);
      buf.writeInt32LE(row.reserved ?? -1, rOff + 16);
      buf.writeFloatLE(row.x, rOff + 20);
      buf.writeFloatLE(row.y, rOff + 24);
      buf.writeFloatLE(row.woodHeld, rOff + 28);
    }
  }
  return buf;
}

describe('OEL349Probe post-exit .xsdat binary validator', () => {
  it('accepts a valid 181x112-byte stream and summarizes wood & position trajectories', () => {
    const result = validateCanaryBuffer(buildValidStream());
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.frames).toHaveLength(181);
    expect(result.summary).toMatchObject({
      bytes: 20272,
      frames: 181,
      magic: 349001,
      seqRange: [0, 180],
      measuredSeconds: { start: 2, end: 182, span: 180, maxStepSeconds: 1, stepsGreaterThan1s: 0 },
      stockWood: { start: 200, end: 380, delta: 180 },
    });
    expect(result.summary!.actors[0]).toMatchObject({
      pinnedId: 10,
      objectIds: [83],
      liveFrames: 181,
      missingFrames: 0,
      foreignFrames: 0,
      woodDepositsObserved: 18,
    });
    expect(result.summary!.actors[0].distanceTiles).toBeCloseTo(9.0, 2);
    expect(result.summary!.actors[1]).toMatchObject({
      pinnedId: 11,
      liveFrames: 120,
      missingFrames: 61,
      foreignFrames: 0,
    });
    expect(result.summary!.actors[2]).toMatchObject({
      pinnedId: 12,
      liveFrames: 150,
      missingFrames: 0,
      foreignFrames: 31,
    });
  });

  it('rejects truncated, empty, overlong, or partial-tail byte streams', () => {
    expect(validateCanaryBuffer(Buffer.alloc(0)).ok).toBe(false);
    expect(validateCanaryBuffer(buildValidStream().subarray(0, 180 * 112)).errors[0]).toMatch(/180 whole frames \+ 0 trailing/);
    expect(validateCanaryBuffer(buildValidStream().subarray(0, 180 * 112 + 56)).errors[0]).toMatch(/180 whole frames \+ 56 trailing/);
    expect(validateCanaryBuffer(Buffer.concat([buildValidStream(), Buffer.alloc(112)])).ok).toBe(false);
  });

  it('rejects bad magic, sequence gaps, non-monotonic timestamps, pin drift, and any non-sentinel reserved/redacted field', () => {
    const badMagic = validateCanaryBuffer(buildValidStream((seq, _rows, h) => {
      if (seq === 42) h.magic = 999999;
    }));
    expect(badMagic.ok).toBe(false);
    expect(badMagic.errors[0]).toMatch(/frame 42: magic=999999/);

    const badSeq = validateCanaryBuffer(buildValidStream((seq, _rows, h) => {
      if (seq === 10) h.seq = 11;
    }));
    expect(badSeq.ok).toBe(false);
    expect(badSeq.errors[0]).toMatch(/frame 10: seq=11/);

    const nonMonotonic = validateCanaryBuffer(buildValidStream((seq, _rows, h) => {
      if (seq === 20) h.stamp = 21; // equal to seq 19's stamp (2 + 19 = 21)
    }));
    expect(nonMonotonic.ok).toBe(false);
    expect(nonMonotonic.errors[0]).toMatch(/frame 20: non-monotonic measuredSeconds=21/);

    const leakedTarget = validateCanaryBuffer(buildValidStream((seq, rows) => {
      if (seq === 51) rows[0].reserved = 11;
    }));
    expect(leakedTarget.ok).toBe(false);
    expect(leakedTarget.errors[0]).toMatch(/frame 51 row 0: field 5 \(reserved\) must be -1, got 11/);

    const leakedForeign = validateCanaryBuffer(buildValidStream((seq, rows) => {
      if (seq === 155) rows[2].owner = 2; // status is 2, owner must be -1
    }));
    expect(leakedForeign.ok).toBe(false);
    expect(leakedForeign.errors[0]).toMatch(/frame 155 row 2: status=2 requires redacted sentinels/);

    const pinDrift = validateCanaryBuffer(buildValidStream((seq, rows) => {
      if (seq === 70) rows[1].pinnedId = 13;
    }));
    expect(pinDrift.ok).toBe(false);
    expect(pinDrift.errors[0]).toMatch(/frame 70: pinnedIds changed/);
  });

  it('runs standalone via CLI in human and --json modes with exit 0/1', () => {
    scratchDir = mkdtempSync(resolve(tmpdir(), 'oel349-canary-'));
    const goodPath = join(scratchDir, 'OEL349Probe.xsdat');
    const badPath = join(scratchDir, 'truncated.xsdat');
    writeFileSync(goodPath, buildValidStream());
    writeFileSync(badPath, buildValidStream().subarray(0, 500));

    const humanOk = spawnSync(process.execPath, [SCRIPT, goodPath], { encoding: 'utf8' });
    expect(humanOk.status).toBe(0);
    expect(humanOk.stdout).toContain('CANARY VALID:');
    expect(humanOk.stdout).toContain('P1 Wood Stock  : 200 -> 380');

    const jsonOk = spawnSync(process.execPath, [SCRIPT, '--json', goodPath], { encoding: 'utf8' });
    expect(jsonOk.status).toBe(0);
    expect(JSON.parse(jsonOk.stdout).ok).toBe(true);

    const badRun = spawnSync(process.execPath, [SCRIPT, badPath], { encoding: 'utf8' });
    expect(badRun.status).toBe(1);
    expect(badRun.stdout).toContain('CANARY INVALID:');
  });
});
