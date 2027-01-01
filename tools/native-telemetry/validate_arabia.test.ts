import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { ARABIA_DE_OPENING_BOUNDS } from '../playtest-sweep/lib.mjs';
import {
  ARABIA_EXPECTED_CLUSTERS,
  ARABIA_FRAME_BANDS,
  compareArabiaFrame,
  EXPECTED_FRAMES,
  EXPECTED_MAGIC,
  EXPECTED_TOTAL_BYTES,
  FRAME_BYTES,
  validateArabiaBuffer,
} from './validate_arabia.mjs';

const SCRIPT = fileURLToPath(new URL('./validate_arabia.mjs', import.meta.url));
let scratchDir: string | undefined;

afterEach(() => {
  if (scratchDir) {
    rmSync(scratchDir, { recursive: true, force: true });
    scratchDir = undefined;
  }
});

interface FrameInput {
  magic: number;
  seq: number;
  stamp: number;
  tcStatus: number;
  tcX: number;
  tcY: number;
  stragglerCount: number;
  treeDist: [number, number, number, number, number];
  woodlineDist: number;
  sheepCount: number;
  sheepDist: number;
  berryCount: number;
  berryDist: number;
  goldCount: number;
  goldDist: number;
  stoneCount: number;
  stoneDist: number;
}

/** Synthetic in-bounds opening geometry around a TC at (60, 60):
 * five stragglers at 5.1..7.4 tiles, the nearest woodline at 11.3,
 * four sheep at 9.5 (band [6.0, 14.0]), six berries at 12.3
 * ([8.0, 16.5]), seven gold at 13.7 ([9.0, 17.5]) and five stone at
 * 15.9 ([11.0, 21.0]) - the ARABIA_V5-reconciled layout of
 * stragglers.inc / herdable_starting.inc / starting_resources.inc. */
function defaultFrame(seq: number): FrameInput {
  return {
    magic: EXPECTED_MAGIC,
    seq,
    stamp: 1 + seq,
    tcStatus: 1,
    tcX: 60.0,
    tcY: 60.0,
    stragglerCount: 5,
    treeDist: [5.1, 5.6, 6.2, 6.8, 7.4],
    woodlineDist: 11.3,
    sheepCount: 4,
    sheepDist: 9.5,
    berryCount: 6,
    berryDist: 12.3,
    goldCount: 7,
    goldDist: 13.7,
    stoneCount: 5,
    stoneDist: 15.9,
  };
}

/** A synthetic pre-ARABIA_V5 opening: no stragglers near the TC and
 * every resource cluster outside its reconciled band. */
function preV5Frame(seq: number): FrameInput {
  return {
    magic: EXPECTED_MAGIC,
    seq,
    stamp: 1 + seq,
    tcStatus: 1,
    tcX: 60.0,
    tcY: 60.0,
    stragglerCount: 0,
    treeDist: [9.9, 10.5, 11.0, 12.0, 13.0],
    woodlineDist: 9.9,
    sheepCount: 4,
    sheepDist: 5.5,
    berryCount: 0,
    berryDist: 17.2,
    goldCount: 7,
    goldDist: 8.5,
    stoneCount: 0,
    stoneDist: 24.0,
  };
}

function writeFrame(buf: Buffer, index: number, frame: FrameInput) {
  const base = index * FRAME_BYTES;
  buf.writeInt32LE(frame.magic, base);
  buf.writeInt32LE(frame.seq, base + 4);
  buf.writeInt32LE(frame.stamp, base + 8);
  buf.writeInt32LE(frame.tcStatus, base + 12);
  buf.writeFloatLE(frame.tcX, base + 16);
  buf.writeFloatLE(frame.tcY, base + 20);
  buf.writeInt32LE(frame.stragglerCount, base + 24);
  for (let k = 0; k < 5; k += 1) {
    buf.writeFloatLE(frame.treeDist[k], base + 28 + k * 4);
  }
  buf.writeFloatLE(frame.woodlineDist, base + 48);
  buf.writeInt32LE(frame.sheepCount, base + 52);
  buf.writeFloatLE(frame.sheepDist, base + 56);
  buf.writeInt32LE(frame.berryCount, base + 60);
  buf.writeFloatLE(frame.berryDist, base + 64);
  buf.writeInt32LE(frame.goldCount, base + 68);
  buf.writeFloatLE(frame.goldDist, base + 72);
  buf.writeInt32LE(frame.stoneCount, base + 76);
  buf.writeFloatLE(frame.stoneDist, base + 80);
}

type FrameFactory = (seq: number) => FrameInput;

function buildArabiaStream(
  mutateFrame?: (seq: number, frame: FrameInput) => void,
  frameFactory: FrameFactory = defaultFrame,
): Buffer {
  const buf = Buffer.alloc(EXPECTED_TOTAL_BYTES);
  for (let seq = 0; seq < EXPECTED_FRAMES; seq += 1) {
    const frame = frameFactory(seq);
    mutateFrame?.(seq, frame);
    writeFrame(buf, seq, frame);
  }
  return buf;
}

describe('OEL349ArabiaProbe post-exit .xsdat binary validator', () => {
  it('accepts a valid 10x84-byte stream and reports in-bounds opening geometry', () => {
    const result = validateArabiaBuffer(buildArabiaStream());
    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.frames).toHaveLength(10);
    expect(result.summary).toMatchObject({
      bytes: 840,
      frames: 10,
      magic: 349002,
      seqRange: [0, 9],
      measuredSeconds: { start: 1, end: 10, span: 9, maxStepSeconds: 1, stepsGreaterThan1s: 0 },
      townCenter: { framesWithTc: 10, position: { x: 60, y: 60 }, maxDriftTiles: 0, plausiblePosition: true },
    });
    expect(result.comparison!.allTicksInBounds).toBe(true);
    expect(result.comparison!.ticksInBounds).toBe(10);
    expect(result.comparison!.nearestRanges).toMatchObject({
      sheep: [9.5, 9.5],
      berries: [12.3, 12.3],
      gold: [13.7, 13.7],
      stone: [15.9, 15.9],
      woodline: [11.3, 11.3],
    });
    expect(result.comparison!.counts.sheep).toEqual([4, 4, 4, 4, 4, 4, 4, 4, 4, 4]);
    expect(result.comparison!.expectedClusters).toEqual(ARABIA_EXPECTED_CLUSTERS);
    const tick0 = result.comparison!.perTick[0];
    expect(tick0.tickOk).toBe(true);
    expect(tick0.stragglersOk).toBe(true);
    expect(tick0.bandsOk).toEqual({ sheep: true, berries: true, gold: true, stone: true });
  });

  it('rejects truncated, empty, overlong, and partial-tail byte streams', () => {
    const valid = buildArabiaStream();
    expect(validateArabiaBuffer(Buffer.alloc(0)).ok).toBe(false);
    const truncated = validateArabiaBuffer(valid.subarray(0, 8 * FRAME_BYTES));
    expect(truncated.errors[0]).toMatch(/8 whole frames \+ 0 trailing/);
    const partialTail = validateArabiaBuffer(valid.subarray(0, 9 * FRAME_BYTES + 40));
    expect(partialTail.errors[0]).toMatch(/9 whole frames \+ 40 trailing/);
    expect(validateArabiaBuffer(Buffer.concat([valid, Buffer.alloc(FRAME_BYTES)])).ok).toBe(false);
  });

  it('rejects bad magic, sequence gaps, non-monotonic stamps, and invalid tcStatus', () => {
    const badMagic = validateArabiaBuffer(buildArabiaStream((seq, frame) => {
      if (seq === 4) frame.magic = 999999;
    }));
    expect(badMagic.ok).toBe(false);
    expect(badMagic.errors[0]).toMatch(/frame 4: magic=999999/);

    const badSeq = validateArabiaBuffer(buildArabiaStream((seq, frame) => {
      if (seq === 6) frame.seq = 7;
    }));
    expect(badSeq.errors[0]).toMatch(/frame 6: seq=7, expected 6/);

    const nonMonotonic = validateArabiaBuffer(buildArabiaStream((seq, frame) => {
      if (seq === 5) frame.stamp = 5; // equal to frame 4's stamp (1 + 4)
    }));
    expect(nonMonotonic.errors[0]).toMatch(/frame 5: non-monotonic measuredSeconds=5 after 5/);

    const badTcStatus = validateArabiaBuffer(buildArabiaStream((seq, frame) => {
      if (seq === 3) frame.tcStatus = 2;
    }));
    expect(badTcStatus.errors[0]).toMatch(/frame 3: invalid tcStatus=2/);
  });

  it('rejects a tcStatus=0 frame that leaks any measured value', () => {
    const leaked = validateArabiaBuffer(buildArabiaStream((seq, frame) => {
      if (seq === 7) {
        frame.tcStatus = 0;
        frame.tcX = 60.0; // leak: position must be the -1.0 sentinel
      }
    }));
    expect(leaked.ok).toBe(false);
    expect(leaked.errors[0]).toMatch(/frame 7: tcStatus=0 requires tcX sentinel -1.0, got 60/);

    const leakedCount = validateArabiaBuffer(buildArabiaStream((seq, frame) => {
      if (seq === 7) {
        frame.tcStatus = 0;
        frame.tcX = -1.0;
        frame.tcY = -1.0;
        frame.stragglerCount = 0;
        frame.treeDist = [-1.0, -1.0, -1.0, -1.0, -1.0];
        frame.woodlineDist = -1.0;
        frame.sheepDist = -1.0;
        frame.berryDist = -1.0;
        frame.goldDist = -1.0;
        frame.stoneDist = -1.0;
        frame.sheepCount = 3; // leak: no TC means no reference point
      }
    }));
    expect(leakedCount.ok).toBe(false);
    expect(leakedCount.errors[0]).toMatch(/frame 7: tcStatus=0 requires sheepCount=0, got 3/);

    // A fully redacted tcStatus=0 frame stays valid and simply fails bounds.
    const clean = validateArabiaBuffer(buildArabiaStream((seq, frame) => {
      if (seq === 7) {
        frame.tcStatus = 0;
        frame.tcX = -1.0;
        frame.tcY = -1.0;
        frame.stragglerCount = 0;
        frame.treeDist = [-1.0, -1.0, -1.0, -1.0, -1.0];
        frame.woodlineDist = -1.0;
        frame.sheepCount = 0;
        frame.sheepDist = -1.0;
        frame.berryCount = 0;
        frame.berryDist = -1.0;
        frame.goldCount = 0;
        frame.goldDist = -1.0;
        frame.stoneCount = 0;
        frame.stoneDist = -1.0;
      }
    }));
    expect(clean.ok).toBe(true);
    expect(clean.comparison!.perTick[7].tickOk).toBe(false);
    expect(clean.comparison!.perTick[7].failures).toEqual(['no P1 Town Center this tick']);
    expect(clean.comparison!.allTicksInBounds).toBe(false);
  });

  it('rejects tree-list ordering, sentinel, and straggler-count inconsistencies', () => {
    const nonAscending = validateArabiaBuffer(buildArabiaStream((seq, frame) => {
      if (seq === 2) frame.treeDist = [5.1, 6.8, 6.2, 5.6, 7.4];
    }));
    expect(nonAscending.errors[0]).toMatch(/treeDist not ascending/);

    const sentinelHole = validateArabiaBuffer(buildArabiaStream((seq, frame) => {
      if (seq === 2) frame.treeDist = [5.1, -1.0, 6.2, 6.8, 7.4];
    }));
    expect(sentinelHole.errors.some((e) => e.includes('treeDist[2]=6.2 appears after a sentinel slot'))).toBe(true);

    const countMismatch = validateArabiaBuffer(buildArabiaStream((seq, frame) => {
      if (seq === 8) frame.stragglerCount = 2; // list still holds five within-8 trees
    }));
    expect(countMismatch.errors[0]).toMatch(/stragglerCount=2 but the five-nearest list holds 5/);

    const listMismatch = validateArabiaBuffer(buildArabiaStream((seq, frame) => {
      // Four within-8 trees plus one beyond, but stragglerCount claims five.
      if (seq === 8) {
        frame.treeDist = [5.1, 5.6, 6.2, 6.8, 11.3];
        frame.stragglerCount = 5;
      }
    }));
    expect(listMismatch.errors[0]).toMatch(/stragglerCount=5 but the five-nearest list holds 4/);
  });

  it('rejects woodline distances that contradict the straggler band or the tree list', () => {
    const inBand = validateArabiaBuffer(buildArabiaStream((seq, frame) => {
      if (seq === 1) frame.woodlineDist = 7.5; // must be beyond the 8.0 band
    }));
    expect(inBand.errors[0]).toMatch(/woodlineDist=7.5 must be beyond the 8-tile straggler band/);

    const notNearest = validateArabiaBuffer(buildArabiaStream((seq, frame) => {
      if (seq === 1) {
        frame.treeDist = [5.1, 5.6, 6.2, 6.8, 9.9];
        frame.stragglerCount = 4;
        frame.woodlineDist = 11.3; // nearest beyond-band tree is 9.9
      }
    }));
    expect(notNearest.errors[0]).toMatch(/woodlineDist=11.3 but the nearest beyond-band tree in the list is 9.9/);

    const sentinelWithBeyond = validateArabiaBuffer(buildArabiaStream((seq, frame) => {
      if (seq === 1) {
        frame.treeDist = [5.1, 5.6, 6.2, 6.8, 9.9];
        frame.stragglerCount = 4;
        frame.woodlineDist = -1.0; // the list proves a beyond-band tree exists
      }
    }));
    expect(sentinelWithBeyond.errors[0]).toMatch(/woodlineDist sentinel -1.0 but treeDist lists 9.9 beyond/);
  });

  it('rejects per-type nearest-distance and within-band-count contradictions', () => {
    const sentinelWithCount = validateArabiaBuffer(buildArabiaStream((seq, frame) => {
      if (seq === 0) {
        frame.sheepDist = -1.0;
        frame.sheepCount = 3;
      }
    }));
    expect(sentinelWithCount.errors[0]).toMatch(/sheepDist sentinel -1.0 requires sheepCount=0, got 3/);

    const beyondBandWithCount = validateArabiaBuffer(buildArabiaStream((seq, frame) => {
      if (seq === 0) {
        frame.berryDist = 17.2;
        frame.berryCount = 6; // nothing is within 16.5 if the nearest is 17.2
      }
    }));
    expect(beyondBandWithCount.errors[0]).toMatch(/berryDist=17.2 beyond band 16.5 but berryCount=6/);

    const inBandWithoutCount = validateArabiaBuffer(buildArabiaStream((seq, frame) => {
      if (seq === 0) frame.goldCount = 0; // nearest gold 13.7 is well inside 17.5
    }));
    expect(inBandWithoutCount.errors[0]).toMatch(/goldDist=13.7 inside band 17.5 but goldCount=0/);
  });

  it('flags the pre-ARABIA_V5 opening as OUT OF BOUNDS with named per-band failures', () => {
    const result = validateArabiaBuffer(buildArabiaStream(undefined, preV5Frame));
    expect(result.ok).toBe(true);
    expect(result.comparison!.allTicksInBounds).toBe(false);
    expect(result.comparison!.ticksInBounds).toBe(0);
    const tick = result.comparison!.perTick[0];
    expect(tick.stragglersOk).toBe(false);
    expect(tick.bandsOk).toEqual({ sheep: false, berries: false, gold: false, stone: false });
    const failureText = result.comparison!.failures.join('\n');
    expect(failureText).toContain('stragglers within 8 tiles: 0 < 4');
    expect(failureText).toContain('nearest sheep 5.5 outside band [6, 14]');
    expect(failureText).toContain('nearest berries 17.2 outside band [8, 16.5]');
    expect(failureText).toContain('nearest gold 8.5 outside band [9, 17.5]');
    expect(failureText).toContain('nearest stone 24 outside band [11, 21]');
  });

  it('accepts the reconciled lower band edges as inclusive (sheep 6.0, berries 8.0, gold 9.0, stone 11.0)', () => {
    const edgeStream = buildArabiaStream(undefined, (seq) => ({
      ...defaultFrame(seq),
      stragglerCount: 4,
      treeDist: [6.0, 7.0, 7.5, 8.0, 12.0],
      woodlineDist: 12.0,
      sheepDist: 6.0,
      berryDist: 8.0,
      goldDist: 9.0,
      stoneDist: 11.0,
    }));
    const result = validateArabiaBuffer(edgeStream);
    expect(result.errors).toEqual([]);
    expect(result.comparison!.allTicksInBounds).toBe(true);

    const justOutside = buildArabiaStream((seq, frame) => {
      if (seq === 3) {
        frame.sheepDist = 5.9; // below the reconciled sheep lower band
        frame.goldDist = 8.9; // below the reconciled gold lower band
      }
    }, (seq) => ({
      ...defaultFrame(seq),
      stragglerCount: 4,
      treeDist: [6.0, 7.0, 7.5, 8.0, 12.0],
      woodlineDist: 12.0,
    }));
    const outside = validateArabiaBuffer(justOutside);
    expect(outside.ok).toBe(true);
    expect(outside.comparison!.allTicksInBounds).toBe(false);
    expect(outside.comparison!.perTick[3].bandsOk).toMatchObject({ sheep: false, gold: false });
    expect(outside.comparison!.perTick[3].bandsOk).toMatchObject({ berries: true, stone: true });
  });

  it('compares a single frame against the exact ARABIA_DE_OPENING_BOUNDS constants', () => {
    const frame = defaultFrame(0);
    const verdict = compareArabiaFrame(frame, ARABIA_DE_OPENING_BOUNDS);
    expect(verdict.tickOk).toBe(true);
    expect(verdict.failures).toEqual([]);
    // The frame bands must be the bounds bands' outer edges.
    expect(ARABIA_FRAME_BANDS.sheep).toBe(ARABIA_DE_OPENING_BOUNDS.sheep[1]);
    expect(ARABIA_FRAME_BANDS.berries).toBe(ARABIA_DE_OPENING_BOUNDS.berries[1]);
    expect(ARABIA_FRAME_BANDS.gold).toBe(ARABIA_DE_OPENING_BOUNDS.gold[1]);
    expect(ARABIA_FRAME_BANDS.stone).toBe(ARABIA_DE_OPENING_BOUNDS.stone[1]);
    expect(ARABIA_FRAME_BANDS.straggler).toBe(8.0);
  });

  it('runs standalone via CLI with exit 0 (in bounds), 1 (invalid), 2 (out of bounds), 3 (usage)', () => {
    scratchDir = mkdtempSync(resolve(tmpdir(), 'oel349a-arabia-'));
    const goodPath = join(scratchDir, 'OEL349ArabiaProbe.xsdat');
    const badPath = join(scratchDir, 'truncated.xsdat');
    const outPath = join(scratchDir, 'prev5.xsdat');
    writeFileSync(goodPath, buildArabiaStream());
    writeFileSync(badPath, buildArabiaStream().subarray(0, 500));
    writeFileSync(outPath, buildArabiaStream(undefined, preV5Frame));

    const inBounds = spawnSync(process.execPath, [SCRIPT, goodPath], { encoding: 'utf8' });
    expect(inBounds.status).toBe(0);
    expect(inBounds.stdout).toContain('ARABIA CANARY VALID:');
    expect(inBounds.stdout).toContain('Town Center    : 10/10 ticks measured from (60, 60)');
    expect(inBounds.stdout).toContain('Opening verdict: IN BOUNDS (10/10 ticks)');

    const json = spawnSync(process.execPath, [SCRIPT, '--json', goodPath], { encoding: 'utf8' });
    expect(json.status).toBe(0);
    const parsed = JSON.parse(json.stdout);
    expect(parsed.ok).toBe(true);
    expect(parsed.inBounds).toBe(true);
    expect(parsed.comparison.allTicksInBounds).toBe(true);

    const invalid = spawnSync(process.execPath, [SCRIPT, badPath], { encoding: 'utf8' });
    expect(invalid.status).toBe(1);
    expect(invalid.stdout).toContain('ARABIA CANARY INVALID:');

    const outOfBounds = spawnSync(process.execPath, [SCRIPT, outPath], { encoding: 'utf8' });
    expect(outOfBounds.status).toBe(2);
    expect(outOfBounds.stdout).toContain('ARABIA CANARY VALID:');
    expect(outOfBounds.stdout).toContain('Opening verdict: OUT OF BOUNDS (0/10 ticks)');
    expect(outOfBounds.stdout).toContain('stragglers within 8 tiles: 0 < 4');

    const usage = spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8' });
    expect(usage.status).toBe(3);
    expect(usage.stderr).toContain('Usage: node tools/native-telemetry/validate_arabia.mjs');
  });
});
