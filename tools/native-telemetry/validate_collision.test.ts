import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  EXPECTED_FRAMES,
  EXPECTED_MAGIC,
  EXPECTED_ROWS,
  EXPECTED_SLOT_ROLES,
  EXPECTED_TOTAL_BYTES,
  FRAME_BYTES,
  HEADER_BYTES,
  ROW_BYTES,
  validateCollisionBuffer,
} from './validate_collision.mjs';

const SCRIPT = fileURLToPath(new URL('./validate_collision.mjs', import.meta.url));
const XS_PATH = fileURLToPath(new URL('./OEL439CollisionProbe.xs', import.meta.url));
let scratchDir: string | undefined;

afterEach(() => {
  if (scratchDir) {
    rmSync(scratchDir, { recursive: true, force: true });
    scratchDir = undefined;
  }
});

interface CollisionRowSpec {
  pinnedId: number;
  role: number;
  status: number;
  owner: number;
  objectId: number;
  targetId: number;
  targetObjectId: number;
  x: number;
  y: number;
  targetX: number;
  targetY: number;
}

interface CollisionHeaderSpec {
  magic: number;
  seq: number;
  stamp: number;
  tcX: number;
  tcY: number;
  goldX: number;
  goldY: number;
  bldgCount: number;
  foundId: number;
  foundObj: number;
  foundX: number;
  foundY: number;
  foundHp: number;
}

function buildValidCollisionStream(
  mutate?: (seq: number, rows: CollisionRowSpec[], header: CollisionHeaderSpec) => void,
): Buffer {
  const buf = Buffer.alloc(EXPECTED_TOTAL_BYTES);
  for (let seq = 0; seq < EXPECTED_FRAMES; seq += 1) {
    const buildingPhase = seq >= 5 && seq < 45;
    const passagePhase = seq >= 45 && seq < 85;
    const gatherPhase = seq >= 85;
    const header: CollisionHeaderSpec = {
      magic: EXPECTED_MAGIC,
      seq,
      stamp: 1 + seq,
      tcX: 50,
      tcY: 50,
      goldX: 56,
      goldY: 52,
      bldgCount: seq >= 5 ? 2 : 1,
      foundId: seq >= 5 ? 900 : -1,
      foundObj: seq >= 5 ? 12 : -1,
      foundX: seq >= 5 ? 50.5 : -1,
      foundY: seq >= 5 ? 56.5 : -1,
      foundHp: seq >= 5 ? Math.min(1200, 10 + (seq - 5) * 40) : -1,
    };

    const rows: CollisionRowSpec[] = [];
    // 6 villagers (slots 0..5)
    for (let v = 0; v < 6; v += 1) {
      let x = 48.0 + v * 0.6;
      let y = 53.0;
      let obj = 83;
      let targetId = -1;
      let targetObj = -1;
      let tx = -1;
      let ty = -1;
      if (buildingPhase) {
        // 6 builders spread along south perimeter of Barracks (50.5, 56.5) with 0.50t spacing.
        x = 49.25 + v * 0.5;
        y = 54.8;
        obj = 118;
        targetId = 900;
        targetObj = 12;
        tx = 50.5;
        ty = 56.5;
      } else if (passagePhase) {
        x = 49.25 + v * 0.5;
        y = 54.8;
      } else if (gatherPhase) {
        const angle = (v / 6) * Math.PI * 2;
        x = 56 + Math.cos(angle) * 0.75;
        y = 52 + Math.sin(angle) * 0.75;
        obj = 579;
        targetId = 700;
        targetObj = 66;
        tx = 56;
        ty = 52;
      }
      rows.push({
        pinnedId: 100 + v,
        role: EXPECTED_SLOT_ROLES[v],
        status: 1,
        owner: 1,
        objectId: obj,
        targetId,
        targetObjectId: targetObj,
        x,
        y,
        targetX: tx,
        targetY: ty,
      });
    }
    // 2 movers (slots 6..7)
    for (let m = 0; m < 2; m += 1) {
      const mx = passagePhase ? 46.0 + ((seq - 45) % 14) * 0.7 : 45.0;
      const my = m === 0 ? 54.3 : 53.6;
      rows.push({
        pinnedId: 200 + m,
        role: EXPECTED_SLOT_ROLES[6 + m],
        status: 1,
        owner: 1,
        objectId: 74,
        targetId: -1,
        targetObjectId: -1,
        x: mx,
        y: my,
        targetX: -1,
        targetY: -1,
      });
    }
    // 4 sheep (slots 8..11) — mix of Gaia (owner 0) and P1 claimed (owner 1).
    for (let s = 0; s < 4; s += 1) {
      rows.push({
        pinnedId: 300 + s,
        role: EXPECTED_SLOT_ROLES[8 + s],
        status: 1,
        owner: s < 2 ? 0 : 1,
        objectId: 594,
        targetId: -1,
        targetObjectId: -1,
        x: 49.0 + s * 1.1,
        y: 53.1,
        targetX: -1,
        targetY: -1,
      });
    }

    mutate?.(seq, rows, header);
    const base = seq * FRAME_BYTES;
    buf.writeInt32LE(header.magic, base);
    buf.writeInt32LE(header.seq, base + 4);
    buf.writeInt32LE(header.stamp, base + 8);
    buf.writeFloatLE(header.tcX, base + 12);
    buf.writeFloatLE(header.tcY, base + 16);
    buf.writeFloatLE(header.goldX, base + 20);
    buf.writeFloatLE(header.goldY, base + 24);
    buf.writeInt32LE(header.bldgCount, base + 28);
    buf.writeInt32LE(header.foundId, base + 32);
    buf.writeInt32LE(header.foundObj, base + 36);
    buf.writeFloatLE(header.foundX, base + 40);
    buf.writeFloatLE(header.foundY, base + 44);
    buf.writeFloatLE(header.foundHp, base + 48);
    for (let r = 0; r < EXPECTED_ROWS; r += 1) {
      const rOff = base + HEADER_BYTES + r * ROW_BYTES;
      const row = rows[r];
      buf.writeInt32LE(row.pinnedId, rOff);
      buf.writeInt32LE(row.role, rOff + 4);
      buf.writeInt32LE(row.status, rOff + 8);
      buf.writeInt32LE(row.owner, rOff + 12);
      buf.writeInt32LE(row.objectId, rOff + 16);
      buf.writeInt32LE(row.targetId, rOff + 20);
      buf.writeInt32LE(row.targetObjectId, rOff + 24);
      buf.writeFloatLE(row.x, rOff + 28);
      buf.writeFloatLE(row.y, rOff + 32);
      buf.writeFloatLE(row.targetX, rOff + 36);
      buf.writeFloatLE(row.targetY, rOff + 40);
    }
  }
  return buf;
}

describe('OEL439CollisionProbe.xs safety & binary validator (#439)', () => {
  it('enforces single-player read-only XS conventions with no forbidden mutations or short-circuit operators', () => {
    const source = readFileSync(XS_PATH, 'utf8');
    const codeOnly = source.replace(/\/\/.*$/gm, '');
    expect(source).toContain('SINGLE PLAYER ONLY');
    expect(codeOnly).toContain('OEL439_MAGIC = 439001');
    expect(codeOnly).toContain('OEL439_LAST_SEQ = 120');
    expect(codeOnly).toContain('xsSetContextPlayer(OEL439_PLAYER)');
    expect(codeOnly).toContain('xsSetContextPlayer(-1)');
    expect(codeOnly).toContain('xsCreateFile(true)');
    expect(codeOnly).toContain('xsCloseFile()');
    expect(codeOnly).not.toMatch(/&&|\|\|/);
    for (const forbidden of [
      'xsTask', 'xsBuildUnit', 'xsCreateUnit', 'xsRemoveUnit', 'xsEffectAmount',
      'xsSetDiplomacy', 'xsSetPlayerAttribute', 'xsResearchTechnology',
      'xsSetUnitHitpoints', 'xsSetUnitPosition', 'xsGetRandomNumber', 'xsSendChat',
    ]) {
      expect(codeOnly, `forbidden mutating/RNG call ${forbidden}`).not.toContain(forbidden);
    }
  });

  it('validates a complete 121x580-byte stream and measures all three #439 regimes', () => {
    const res = validateCollisionBuffer(buildValidCollisionStream());
    expect(res.ok).toBe(true);
    expect(res.errors).toEqual([]);
    expect(res.summary!.bytes).toBe(EXPECTED_TOTAL_BYTES);
    expect(res.summary!.foundation.observed).toBe(true);
    expect(res.summary!.foundation.maxConcurrentBuilders).toBe(6);
    expect(res.summary!.foundation.growingFrames).toBeGreaterThan(20);
    expect(res.summary!.gathering.maxConcurrentSameNodeGatherers).toBe(6);

    const reg = res.summary!.regimes;
    // (a) Builders spaced 0.50t apart along foundation edge
    expect(reg.buildersSameFoundationStationary.min).toBeCloseTo(0.5, 3);
    // (b) Movers passing close to stationary villagers (y=54.3 vs 54.8 -> min ~0.50t) and sheep (y=53.6 vs 53.1 -> min ~0.50t)
    expect(reg.moverVsStationaryVillagerClose.count).toBeGreaterThan(20);
    expect(reg.moverVsStationaryVillagerClose.min).toBeGreaterThanOrEqual(0.49);
    expect(reg.moverVsSheepClose.count).toBeGreaterThan(20);
    expect(reg.moverVsSheepClose.min).toBeGreaterThanOrEqual(0.49);
    // (c) 6 gatherers evenly spaced on r=0.75 circle around gold -> chord = 0.75t
    expect(reg.sameResourcePileStationary.min).toBeCloseTo(0.75, 2);
  });

  it('rejects truncated, bad-magic, foreign-owner leak, pin-drift, and non-redacted status=2 streams', () => {
    expect(validateCollisionBuffer(Buffer.alloc(0)).ok).toBe(false);
    expect(validateCollisionBuffer(buildValidCollisionStream().subarray(0, 120 * FRAME_BYTES + 12)).errors[0])
      .toMatch(/120 whole frames \+ 12 trailing/);

    const badMagic = validateCollisionBuffer(buildValidCollisionStream((seq, _r, h) => {
      if (seq === 3) h.magic = 12345;
    }));
    expect(badMagic.ok).toBe(false);

    const badOwner = validateCollisionBuffer(buildValidCollisionStream((seq, rows) => {
      if (seq === 10) rows[0].owner = 0; // villager must be P1 (1), not Gaia (0)
    }));
    expect(badOwner.ok).toBe(false);
    expect(badOwner.errors[0]).toMatch(/invalid owner=0 for role=1/);

    const badSheepOwner = validateCollisionBuffer(buildValidCollisionStream((seq, rows) => {
      if (seq === 10) rows[8].owner = 2; // sheep owned by P2 must be status=2 redacted!
    }));
    expect(badSheepOwner.ok).toBe(false);

    const leakRedacted = validateCollisionBuffer(buildValidCollisionStream((seq, rows) => {
      if (seq === 20) {
        rows[8].status = 2;
        rows[8].owner = 2; // leaked!
      }
    }));
    expect(leakRedacted.ok).toBe(false);
    expect(leakRedacted.errors[0]).toMatch(/requires redacted sentinels/);

    const pinDrift = validateCollisionBuffer(buildValidCollisionStream((seq, rows) => {
      if (seq === 50) rows[7].pinnedId = 9999;
    }));
    expect(pinDrift.ok).toBe(false);
  });

  it('runs standalone via CLI in human and --json modes with exit 0/1', () => {
    scratchDir = mkdtempSync(resolve(tmpdir(), 'oel439-validate-'));
    const okPath = join(scratchDir, 'OEL439CollisionProbe.xsdat');
    const badPath = join(scratchDir, 'bad.xsdat');
    writeFileSync(okPath, buildValidCollisionStream());
    writeFileSync(badPath, Buffer.alloc(64));

    const human = spawnSync(process.execPath, [SCRIPT, okPath], { encoding: 'utf8' });
    expect(human.status).toBe(0);
    expect(human.stdout).toContain('COLLISION-439 VALID:');

    const json = spawnSync(process.execPath, [SCRIPT, '--json', okPath], { encoding: 'utf8' });
    expect(json.status).toBe(0);
    expect(JSON.parse(json.stdout).ok).toBe(true);

    const bad = spawnSync(process.execPath, [SCRIPT, badPath], { encoding: 'utf8' });
    expect(bad.status).toBe(1);
  });
});
