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
  validateGatherBuffer,
} from './validate_gather.mjs';

const SCRIPT = fileURLToPath(new URL('./validate_gather.mjs', import.meta.url));
let scratchDir: string | undefined;

afterEach(() => {
  if (scratchDir) {
    rmSync(scratchDir, { recursive: true, force: true });
    scratchDir = undefined;
  }
});

interface GatherRow {
  pinnedId: number;
  status: number;
  owner: number;
  objectId: number;
  targetId: number;
  targetObjectId: number;
  x: number;
  y: number;
  heldFood: number;
  heldWood: number;
  heldStone: number;
  heldGold: number;
  heldBerries: number;
  targetX: number;
  targetY: number;
}

type GatherHeader = { magic: number; seq: number; stamp: number; bankedFood: number; bankedWood: number; bankedStone: number; bankedGold: number };
type Mutate = (seq: number, rows: [GatherRow, GatherRow, GatherRow, GatherRow, GatherRow, GatherRow, GatherRow, GatherRow], header: GatherHeader) => void;

// The gaia nodes the synthetic canary works: object ids read from the
// owned DAT (gold 66 "GOLDM", stone 102 "STONM", forage 59 "FORAG", oak
// 399 "TREEA"). Two villagers stand 0.75 tiles off their node on
// alternating axes, so each pair's spacing is hypot(0.75, 0.75).
const NODES = [
  { id: 500, objectId: 66, x: 9.0, y: 11.5 },
  { id: 501, objectId: 102, x: 19.0, y: 11.5 },
  { id: 502, objectId: 59, x: 29.0, y: 11.5 },
  { id: 503, objectId: 399, x: 39.0, y: 11.5 },
] as const;

const HELD_SLOT = ['heldGold', 'heldStone', 'heldBerries', 'heldWood'] as const;
const BANKED_SLOT = ['bankedGold', 'bankedStone', 'bankedFood', 'bankedWood'] as const;
const START_BANKED = { bankedFood: 200, bankedWood: 175, bankedStone: 100, bankedGold: 150 };
const PAIR_DEPOSIT = 24; // two villagers dropping a full 12-unit load on the same frame
const CYCLE = 25;

function buildGatherStream(mutateFrame?: Mutate): Buffer {
  const buf = Buffer.alloc(EXPECTED_TOTAL_BYTES);
  for (let seq = 0; seq < EXPECTED_FRAMES; seq += 1) {
    const depositEvents = Math.floor(seq / CYCLE);
    const header: GatherHeader = {
      magic: EXPECTED_MAGIC,
      seq,
      stamp: 2 + seq,
      bankedFood: START_BANKED.bankedFood + depositEvents * PAIR_DEPOSIT,
      bankedWood: START_BANKED.bankedWood + depositEvents * PAIR_DEPOSIT,
      bankedStone: START_BANKED.bankedStone + depositEvents * PAIR_DEPOSIT,
      bankedGold: START_BANKED.bankedGold + depositEvents * PAIR_DEPOSIT,
    };
    const rows = [] as unknown as [GatherRow, GatherRow, GatherRow, GatherRow, GatherRow, GatherRow, GatherRow, GatherRow];
    for (let slot = 0; slot < 8; slot += 1) {
      const node = NODES[Math.floor(slot / 2)];
      const westSide = slot % 2 === 0;
      const held = (seq % CYCLE) * 0.5;
      const row: GatherRow = {
        pinnedId: 10 + slot,
        status: 1,
        owner: 1,
        objectId: slot === 1 ? 212 : 83,
        targetId: node.id,
        targetObjectId: node.objectId,
        x: westSide ? node.x - 0.75 : node.x,
        y: westSide ? node.y : node.y - 0.75,
        heldFood: 0, heldWood: 0, heldStone: 0, heldGold: 0, heldBerries: 0,
        targetX: node.x,
        targetY: node.y,
      };
      row[HELD_SLOT[Math.floor(slot / 2)]] = held;
      rows[slot] = row;
    }
    mutateFrame?.(seq, rows, header);

    const base = seq * FRAME_BYTES;
    buf.writeInt32LE(header.magic, base);
    buf.writeInt32LE(header.seq, base + 4);
    buf.writeInt32LE(header.stamp, base + 8);
    buf.writeFloatLE(header.bankedFood, base + 12);
    buf.writeFloatLE(header.bankedWood, base + 16);
    buf.writeFloatLE(header.bankedStone, base + 20);
    buf.writeFloatLE(header.bankedGold, base + 24);
    for (let r = 0; r < 8; r += 1) {
      const rOff = base + 28 + r * 60;
      const row = rows[r];
      buf.writeInt32LE(row.pinnedId, rOff);
      buf.writeInt32LE(row.status, rOff + 4);
      buf.writeInt32LE(row.owner, rOff + 8);
      buf.writeInt32LE(row.objectId, rOff + 12);
      buf.writeInt32LE(row.targetId, rOff + 16);
      buf.writeInt32LE(row.targetObjectId, rOff + 20);
      buf.writeFloatLE(row.x, rOff + 24);
      buf.writeFloatLE(row.y, rOff + 28);
      buf.writeFloatLE(row.heldFood, rOff + 32);
      buf.writeFloatLE(row.heldWood, rOff + 36);
      buf.writeFloatLE(row.heldStone, rOff + 40);
      buf.writeFloatLE(row.heldGold, rOff + 44);
      buf.writeFloatLE(row.heldBerries, rOff + 48);
      buf.writeFloatLE(row.targetX, rOff + 52);
      buf.writeFloatLE(row.targetY, rOff + 56);
    }
  }
  return buf;
}

describe('OEL349GatherProbe post-exit .xsdat binary validator', () => {
  it('accepts a valid 181x508-byte stream and measures rates, carry, spacing and clearance', () => {
    const result = validateGatherBuffer(buildGatherStream());
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.frames).toHaveLength(181);
    expect(result.summary).toMatchObject({
      bytes: 91948,
      frames: 181,
      magic: 349101,
      seqRange: [0, 180],
      measuredSeconds: { start: 2, end: 182, span: 180, maxStepSeconds: 1, stepsGreaterThan1s: 0 },
    });
    // Per-second banked income: each of the four pairs banks 24 per
    // completed carry cycle, 7 cycles over the run.
    expect(result.summary!.banked.gold).toMatchObject({ start: 150, end: 318, delta: 168, depositSteps: 7 });
    expect(result.summary!.banked.stone).toMatchObject({ start: 100, end: 268, delta: 168, depositSteps: 7 });
    expect(result.summary!.banked.food).toMatchObject({ start: 200, end: 368, delta: 168, depositSteps: 7 });
    expect(result.summary!.banked.wood).toMatchObject({ start: 175, end: 343, delta: 168, depositSteps: 7 });
    // Two villagers per activity for all 181 seconds.
    expect(result.summary!.villagerSeconds).toEqual({ gold: 362, stone: 362, berries: 362, wood: 362, unknown: 0 });
    expect(result.summary!.bankedPerVillagerSecond).toEqual({ gold: 0.464, stone: 0.464, berries: 0.464, wood: 0.464 });
    expect(result.summary!.unknownTargetObjectIds).toEqual([]);
    // Carry transitions: a 12-unit load per cycle, 7 observed deposits.
    const goldMiner = result.summary!.actors[0];
    expect(goldMiner).toMatchObject({
      pinnedId: 10,
      objectIds: [83],
      liveFrames: 181,
      missingFrames: 0,
      foreignFrames: 0,
      targetedFrames: 181,
      targetObjectIds: [66],
      nodeKinds: ['gold'],
      distanceTiles: 0,
    });
    expect(goldMiner.maxHeld).toEqual({ food: 0, wood: 0, stone: 0, gold: 12, berries: 0 });
    expect(goldMiner.deposits).toEqual({ food: 0, wood: 0, stone: 0, gold: 7, berries: 0 });
    expect(result.summary!.actors[1].objectIds).toEqual([212]);
    // Berries stay in storage 16, never folding into the banked-food slot.
    const forager = result.summary!.actors[4];
    expect(forager.maxHeld).toEqual({ food: 0, wood: 0, stone: 0, gold: 0, berries: 12 });
    // Spacing: the closest live pair is each node's two workers at
    // hypot(0.75, 0.75); clearance is the 0.75-tile stand-off.
    expect(result.summary!.spacing.minPairwiseDistance).toBeCloseTo(1.061, 3);
    expect(result.summary!.spacing.pairCountedFrames).toBe(181);
    expect(Object.keys(result.summary!.spacing.minPerPair)).toHaveLength(28);
    expect(result.summary!.actors[0].minClearance).toBeCloseTo(0.75, 3);
    expect(result.summary!.actors[0].meanClearance).toBeCloseTo(0.75, 3);
    // #427 subgroup breakdown: stationary active clearance and same-node vs different-node spacing.
    const sg = result.summary!.subgroups;
    expect(sg.activities.gold.activeWorkingClearance.min).toBeCloseTo(0.75, 3);
    expect(sg.activities.gold.gainingWorkingClearance.min).toBeCloseTo(0.75, 3);
    expect(sg.activities.gold.sameNodeWorkingSpacing.min).toBeCloseTo(1.061, 3);
    expect(sg.pairwise.sameNodeWorking.min).toBeCloseTo(1.061, 3);
    expect(sg.pairwise.differentNodeWorking.min).toBeGreaterThan(8);
    expect(sg.pairwise.moving.count).toBe(0);
  });

  it('separates moving approaches from stationary active-working clearance and excludes dt>1 gaps (#427)', () => {
    const result = validateGatherBuffer(buildGatherStream((seq, rows, header) => {
      // Simulate a 2-second scheduler gap at seq=50, and a walking approach on seq=0..5 for slot 0.
      if (seq >= 50) header.stamp = 3 + seq;
      if (seq <= 5) {
        rows[0].x = NODES[0].x - (3.0 - seq * 0.45);
        rows[0].heldGold = 0;
      }
    }));
    expect(result.ok).toBe(true);
    const goldSub = result.summary!.subgroups.activities.gold;
    // All-targeted clearance includes the walking approach (up to 3.0t),
    // while activeWorkingClearance (disp <= 0.05t) stays anchored at 0.75t.
    expect(goldSub.allTargetedClearance.max).toBeCloseTo(3.0, 2);
    expect(goldSub.activeWorkingClearance.min).toBeCloseTo(0.75, 3);
    expect(goldSub.activeWorkingClearance.max).toBeCloseTo(0.75, 3);
    // Moving pairwise captures the walking approach ticks only.
    expect(result.summary!.subgroups.pairwise.moving.count).toBeGreaterThan(0);
  });

  it('accepts dead and converted pins when their rows carry only sentinels', () => {
    const result = validateGatherBuffer(buildGatherStream((seq, rows) => {
      if (seq >= 120) {
        const dead = rows[7];
        Object.assign(dead, {
          status: 0, owner: -1, objectId: -1, targetId: -1, targetObjectId: -1,
          x: -1, y: -1, heldFood: -1, heldWood: -1, heldStone: -1, heldGold: -1, heldBerries: -1,
          targetX: -1, targetY: -1,
        });
      }
      if (seq >= 150) {
        const converted = rows[3];
        Object.assign(converted, {
          status: 2, owner: -1, objectId: -1, targetId: -1, targetObjectId: -1,
          x: -1, y: -1, heldFood: -1, heldWood: -1, heldStone: -1, heldGold: -1, heldBerries: -1,
          targetX: -1, targetY: -1,
        });
      }
    }));
    expect(result.ok).toBe(true);
    expect(result.summary!.actors[7]).toMatchObject({ liveFrames: 120, missingFrames: 61, foreignFrames: 0, targetedFrames: 120 });
    expect(result.summary!.actors[7].deposits.wood).toBe(4); // cycles at 25/50/75/100 while alive
    expect(result.summary!.actors[3]).toMatchObject({ liveFrames: 150, missingFrames: 0, foreignFrames: 31 });
    expect(result.summary!.actors[3].deposits.stone).toBe(5); // cycles at 25..125 while alive
    expect(result.summary!.spacing.pairCountedFrames).toBe(181);
  });

  it('classifies unlisted target object ids as unknown instead of guessing', () => {
    const result = validateGatherBuffer(buildGatherStream((seq, rows) => {
      if (seq >= 100) rows[6].targetObjectId = 4242; // not in the owned-DAT node table
    }));
    expect(result.ok).toBe(true);
    expect(result.summary!.villagerSeconds.wood).toBe(181 + 100);
    expect(result.summary!.villagerSeconds.unknown).toBe(81);
    expect(result.summary!.unknownTargetObjectIds).toEqual([4242]);
  });

  it('rejects truncated, empty, overlong, or partial-tail byte streams', () => {
    expect(validateGatherBuffer(Buffer.alloc(0)).ok).toBe(false);
    expect(validateGatherBuffer(buildGatherStream().subarray(0, 180 * 508)).errors[0]).toMatch(/180 whole frames \+ 0 trailing/);
    expect(validateGatherBuffer(buildGatherStream().subarray(0, 180 * 508 + 61)).errors[0]).toMatch(/180 whole frames \+ 61 trailing/);
    expect(validateGatherBuffer(Buffer.concat([buildGatherStream(), Buffer.alloc(508)])).ok).toBe(false);
  });

  it('rejects bad magic, sequence gaps and non-monotonic timestamps', () => {
    const badMagic = validateGatherBuffer(buildGatherStream((seq, _rows, h) => {
      if (seq === 42) h.magic = 999999;
    }));
    expect(badMagic.ok).toBe(false);
    expect(badMagic.errors[0]).toMatch(/frame 42: magic=999999/);

    const badSeq = validateGatherBuffer(buildGatherStream((seq, _rows, h) => {
      if (seq === 10) h.seq = 11;
    }));
    expect(badSeq.ok).toBe(false);
    expect(badSeq.errors[0]).toMatch(/frame 10: seq=11/);

    const nonMonotonic = validateGatherBuffer(buildGatherStream((seq, _rows, h) => {
      if (seq === 20) h.stamp = 21; // equal to seq 19's stamp (2 + 19 = 21)
    }));
    expect(nonMonotonic.ok).toBe(false);
    expect(nonMonotonic.errors[0]).toMatch(/frame 20: non-monotonic measuredSeconds=21/);
  });

  it('rejects pin drift, negative banked stocks and negative carried loads', () => {
    const pinDrift = validateGatherBuffer(buildGatherStream((seq, rows) => {
      if (seq === 70) rows[1].pinnedId = 19; // not another pin: pure drift, no duplicate
    }));
    expect(pinDrift.ok).toBe(false);
    expect(pinDrift.errors[0]).toMatch(/frame 70: pinnedIds changed/);

    const negativeBanked = validateGatherBuffer(buildGatherStream((seq, _rows, h) => {
      if (seq === 12) h.bankedStone = -5;
    }));
    expect(negativeBanked.ok).toBe(false);
    expect(negativeBanked.errors[0]).toMatch(/frame 12: invalid bankedstone=-5/);

    const negativeHeld = validateGatherBuffer(buildGatherStream((seq, rows) => {
      if (seq === 30) rows[0].heldGold = -3;
    }));
    expect(negativeHeld.ok).toBe(false);
    expect(negativeHeld.errors[0]).toMatch(/frame 30 row 0: status=1 invalid heldgold=-3/);
  });

  it('rejects foreign-detail leaks and inconsistent target fields', () => {
    const foreignLeak = validateGatherBuffer(buildGatherStream((seq, rows) => {
      if (seq === 51) rows[5].owner = 2; // status is 1, owner must be 1
    }));
    expect(foreignLeak.ok).toBe(false);
    expect(foreignLeak.errors[0]).toMatch(/frame 51 row 5: status=1 requires owner=1/);

    const redactionLeak = validateGatherBuffer(buildGatherStream((seq, rows) => {
      if (seq === 51) {
        Object.assign(rows[2], {
          status: 2, owner: 2, objectId: 83, targetId: 500, targetObjectId: 66,
          x: 8.25, y: 11.5, heldGold: 4, targetX: 9, targetY: 11.5,
        });
      }
    }));
    expect(redactionLeak.ok).toBe(false);
    expect(redactionLeak.errors[0]).toMatch(/frame 51 row 2: status=2 requires redacted sentinels/);

    const halfTarget = validateGatherBuffer(buildGatherStream((seq, rows) => {
      if (seq === 33) rows[0].targetObjectId = -1; // targetId is live but the object id is gone
    }));
    expect(halfTarget.ok).toBe(false);
    expect(halfTarget.errors[0]).toMatch(/frame 33 row 0: targetId=500 requires targetObjectId>=0/);

    const ghostTarget = validateGatherBuffer(buildGatherStream((seq, rows) => {
      if (seq === 33) {
        rows[0].targetId = -1; // no recorded target...
        rows[0].targetObjectId = -1;
        rows[0].targetX = 9.0; // ...but a position survived
      }
    }));
    expect(ghostTarget.ok).toBe(false);
    expect(ghostTarget.errors[0]).toMatch(/frame 33 row 0: no target requires sentinel target fields/);

    const badTargetId = validateGatherBuffer(buildGatherStream((seq, rows) => {
      if (seq === 33) rows[0].targetId = -3;
    }));
    expect(badTargetId.ok).toBe(false);
    expect(badTargetId.errors[0]).toMatch(/frame 33 row 0: invalid targetId=-3/);
  });

  it('runs standalone via CLI in human and --json modes with exit 0/1', () => {
    scratchDir = mkdtempSync(resolve(tmpdir(), 'oel349-gather-'));
    const goodPath = join(scratchDir, 'OEL349GatherProbe.xsdat');
    const badPath = join(scratchDir, 'truncated.xsdat');
    writeFileSync(goodPath, buildGatherStream());
    writeFileSync(badPath, buildGatherStream().subarray(0, 5000));

    const humanOk = spawnSync(process.execPath, [SCRIPT, goodPath], { encoding: 'utf8' });
    expect(humanOk.status).toBe(0);
    expect(humanOk.stdout).toContain('GATHER CANARY VALID:');
    expect(humanOk.stdout).toContain('gold 150 -> 318');
    expect(humanOk.stdout).toContain('min pairwise 1.061 tiles');

    const jsonOk = spawnSync(process.execPath, [SCRIPT, '--json', goodPath], { encoding: 'utf8' });
    expect(jsonOk.status).toBe(0);
    expect(JSON.parse(jsonOk.stdout).ok).toBe(true);

    const badRun = spawnSync(process.execPath, [SCRIPT, badPath], { encoding: 'utf8' });
    expect(badRun.status).toBe(1);
    expect(badRun.stdout).toContain('GATHER CANARY INVALID:');
  });
});
