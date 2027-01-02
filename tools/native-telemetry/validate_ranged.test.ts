import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ARCHER_OBJECT_ID,
  EXPECTED_FRAMES,
  EXPECTED_MAGIC,
  EXPECTED_TOTAL_BYTES,
  FRAME_BYTES,
  HEADER_BYTES,
  PIN_COUNT,
  ROW_BYTES,
  validateRangedBuffer,
} from './validate_ranged.mjs';

const SCRIPT = fileURLToPath(new URL('./validate_ranged.mjs', import.meta.url));
const CHECKS_SCRIPT = fileURLToPath(new URL('./ranged_checks.mjs', import.meta.url));
const XS_PATH = fileURLToPath(new URL('./OEL272Ranged.xs', import.meta.url));
const FIXTURE_RMS_PATH = fileURLToPath(new URL('./ranged_fixture.rms', import.meta.url));
let scratchDir: string | undefined;

afterEach(() => {
  if (scratchDir) {
    rmSync(scratchDir, { recursive: true, force: true });
    scratchDir = undefined;
  }
});

interface ArcherRow {
  pinnedId: number;
  status: number;
  owner: number;
  objectId: number;
  x: number;
  y: number;
  hp: number;
}

interface RangedHeader {
  magic: number;
  seq: number;
  stamp: number;
  p1AliveArchers: number;
  p1InitialArchers: number;
  p1Kills: number;
}

function buildValidRangedStream(
  mutateFrame?: (seq: number, rows: ArcherRow[], header: RangedHeader) => void,
): Buffer {
  const buf = Buffer.alloc(EXPECTED_TOTAL_BYTES);
  const slot0Hits = new Set([2, 4, 6, 8, 12, 14, 16, 18]); // includes one 4s miss gap (8->12)
  const slot1Hits = new Set([2, 4, 6, 8, 10, 12, 14, 16]); // pure 2.0s cadence -> dies at t=16
  let hp0 = 30;
  let hp1 = 30;

  for (let seq = 0; seq < EXPECTED_FRAMES; seq += 1) {
    const t = 1 + seq;
    if (slot0Hits.has(t)) hp0 = Math.max(0, hp0 - 4);
    if (slot1Hits.has(t)) hp1 = Math.max(0, hp1 - 4);
    const aliveCount = (hp0 > 0 ? 1 : 0) + (hp1 > 0 ? 1 : 0) + (t < 45 ? 3 : 2);
    const header: RangedHeader = {
      magic: EXPECTED_MAGIC,
      seq,
      stamp: t,
      p1AliveArchers: aliveCount,
      p1InitialArchers: PIN_COUNT,
      p1Kills: t < 16 ? 0 : t < 18 ? 1 : t < 20 ? 2 : t < 23 ? 3 : 4,
    };
    const rows: ArcherRow[] = [
      {
        pinnedId: 301,
        status: t <= 18 ? 1 : 0,
        owner: t <= 18 ? 1 : -1,
        objectId: t <= 18 ? ARCHER_OBJECT_ID : -1,
        x: t <= 18 ? 30.5 : -1,
        y: t <= 18 ? 30.5 : -1,
        hp: t <= 18 ? hp0 : -1,
      },
      {
        pinnedId: 302,
        status: t <= 16 ? 1 : 0,
        owner: t <= 16 ? 1 : -1,
        objectId: t <= 16 ? ARCHER_OBJECT_ID : -1,
        x: t <= 16 ? 30.5 : -1,
        y: t <= 16 ? 31.5 : -1,
        hp: t <= 16 ? hp1 : -1,
      },
      {
        pinnedId: 303,
        status: 1,
        owner: 1,
        objectId: ARCHER_OBJECT_ID,
        x: 30.5,
        y: 32.5,
        hp: t >= 5 ? 22 : 30,
      },
      {
        pinnedId: 304,
        status: 1,
        owner: 1,
        objectId: ARCHER_OBJECT_ID,
        x: 30.5,
        y: 33.5,
        hp: 30,
      },
      {
        pinnedId: 305,
        status: t < 45 ? 1 : 2,
        owner: t < 45 ? 1 : -1,
        objectId: t < 45 ? ARCHER_OBJECT_ID : -1,
        x: t < 45 ? 30.5 : -1,
        y: t < 45 ? 34.5 : -1,
        hp: t < 45 ? 26 : -1,
      },
    ];
    mutateFrame?.(seq, rows, header);

    const base = seq * FRAME_BYTES;
    buf.writeInt32LE(header.magic, base);
    buf.writeInt32LE(header.seq, base + 4);
    buf.writeInt32LE(header.stamp, base + 8);
    buf.writeInt32LE(header.p1AliveArchers, base + 12);
    buf.writeInt32LE(header.p1InitialArchers, base + 16);
    buf.writeFloatLE(header.p1Kills, base + 20);
    for (let r = 0; r < PIN_COUNT; r += 1) {
      const rOff = base + HEADER_BYTES + r * ROW_BYTES;
      const row = rows[r];
      buf.writeInt32LE(row.pinnedId, rOff);
      buf.writeInt32LE(row.status, rOff + 4);
      buf.writeInt32LE(row.owner, rOff + 8);
      buf.writeInt32LE(row.objectId, rOff + 12);
      buf.writeFloatLE(row.x, rOff + 16);
      buf.writeFloatLE(row.y, rOff + 20);
      buf.writeFloatLE(row.hp, rOff + 24);
    }
  }
  return buf;
}

describe('OEL272Ranged.xs read-only safety & binary contract (#272 + #349)', () => {
  it('passes static & mock-XS safety verification in ranged_checks.mjs', () => {
    const res = spawnSync(process.execPath, [CHECKS_SCRIPT], { encoding: 'utf8' });
    expect(res.status, res.stderr || res.stdout).toBe(0);
    expect(res.stdout).toContain('ranged_checks:');
    expect(res.stdout).toContain('checks passed');
  });

  it('enforces single-player read-only XS conventions with no forbidden mutations or short-circuit operators', () => {
    const source = readFileSync(XS_PATH, 'utf8');
    const codeOnly = source.replace(/\/\/.*$/gm, '');
    expect(source).toContain('SINGLE PLAYER ONLY');
    expect(codeOnly).toContain('OEL272R_MAGIC = 272002');
    expect(codeOnly).toContain('OEL272R_ARCHER_CLASS = 900');
    expect(codeOnly).toContain('OEL272R_LAST_SEQ = 60');
    expect(codeOnly).toContain('xsSetContextPlayer(OEL272R_PLAYER)');
    expect(codeOnly).toContain('xsSetContextPlayer(-1)');
    expect(codeOnly).toContain('xsCreateFile(true)');
    expect(codeOnly).toContain('xsCloseFile()');
    expect(codeOnly).not.toMatch(/&&|\|\|/);
    for (const forbidden of [
      'xsTask', 'xsCreateUnit', 'xsRemoveUnit', 'xsEffectAmount', 'xsSetDiplomacy',
      'xsSetPlayerAttribute', 'xsResearchTechnology', 'xsSetUnitHitpoints',
      'xsSetUnitPosition', 'xsGetRandomNumber', 'xsSendChat', 'xsDeclareVictory',
    ]) {
      expect(codeOnly, `forbidden mutating/RNG call ${forbidden}`).not.toContain(forbidden);
    }
  });

  it('accepts a valid 61x164-byte ranged stream and extracts per-arrow damage, reload cadence, miss gaps, and TTK', () => {
    const result = validateRangedBuffer(buildValidRangedStream());
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.frames).toHaveLength(61);
    expect(result.summary).toMatchObject({
      bytes: 10004,
      frames: 61,
      magic: 272002,
      seqRange: [0, 60],
      measuredSeconds: { start: 1, end: 61, span: 60, maxStepSeconds: 1, stepsGreaterThan1s: 0 },
      p1AliveArchers: { start: 5, end: 2, casualties: 3 },
      p1Kills: { start: 0, end: 4, delta: 4, killEventSeconds: [16, 18, 20, 23] },
    });
    expect(result.summary!.actors[0].hpSequence).toEqual([30, 26, 22, 18, 14, 10, 6, 2, 0]);
    expect(result.summary!.actors[0].deathSecond).toBe(18);
    expect(result.summary!.actors[0].hits.missGapIntervals).toEqual([4]);
    expect(result.summary!.actors[1].hpSequence).toEqual([30, 26, 22, 18, 14, 10, 6, 2, 0]);
    expect(result.summary!.actors[1].deathSecond).toBe(16);
    expect(result.summary!.rangedCadence).toMatchObject({
      perArrowDamage: 4,
      firstHitSecond: 2,
      firstHitLatencySeconds: 1,
      singleAttackerIntervalSeconds: 2,
      missGapCount: 1,
      deathToZeroObserved: true,
      hitsToKill: 8,
      implied1v1MinTtkSeconds: 15,
      maxArcherDisplacementTiles: 0,
    });
    expect(result.summary!.rangedCadence.effectiveHitIntervalSeconds).toBeGreaterThan(2);
    expect(result.summary!.rangedCadence.empiricalHitRateEstimate).toBeLessThan(1);
  });

  it('rejects truncated, big-endian, bad-magic, decreasing-kills, pin-drift, and foreign-leak streams', () => {
    expect(validateRangedBuffer(Buffer.alloc(0)).ok).toBe(false);
    expect(validateRangedBuffer(buildValidRangedStream().subarray(0, 60 * FRAME_BYTES + 20)).errors[0])
      .toMatch(/60 whole frames \+ 20 trailing/);

    const beBuf = Buffer.alloc(16);
    beBuf.writeInt32BE(EXPECTED_MAGIC, 0);
    expect(validateRangedBuffer(beBuf).errors.join('\n')).toMatch(/big-endian 272002/);

    const badMagic = validateRangedBuffer(buildValidRangedStream((seq, _rows, h) => {
      if (seq === 10) h.magic = 999999;
    }));
    expect(badMagic.ok).toBe(false);
    expect(badMagic.errors[0]).toMatch(/frame 10: magic=999999/);

    const badKills = validateRangedBuffer(buildValidRangedStream((seq, _rows, h) => {
      if (seq === 30) h.p1Kills = 0;
    }));
    expect(badKills.ok).toBe(false);
    expect(badKills.errors[0]).toMatch(/decreasing p1Kills/);

    const leakedForeign = validateRangedBuffer(buildValidRangedStream((seq, rows) => {
      if (seq === 50) rows[4].objectId = ARCHER_OBJECT_ID;
    }));
    expect(leakedForeign.ok).toBe(false);
    expect(leakedForeign.errors[0]).toMatch(/status=2 requires redacted sentinels/);

    const pinDrift = validateRangedBuffer(buildValidRangedStream((seq, rows) => {
      if (seq === 25) rows[2].pinnedId = 999;
    }));
    expect(pinDrift.ok).toBe(false);
    expect(pinDrift.errors[0]).toMatch(/pinnedIds changed/);
  });

  it('runs standalone via CLI in human and --json modes with exit 0/1', () => {
    scratchDir = mkdtempSync(resolve(tmpdir(), 'oel272-ranged-'));
    const goodPath = join(scratchDir, 'OEL272Ranged.xsdat');
    const badPath = join(scratchDir, 'truncated.xsdat');
    writeFileSync(goodPath, buildValidRangedStream());
    writeFileSync(badPath, buildValidRangedStream().subarray(0, 200));

    const humanOk = spawnSync(process.execPath, [SCRIPT, goodPath], { encoding: 'utf8' });
    expect(humanOk.status).toBe(0);
    expect(humanOk.stdout).toContain('RANGED-272 VALID:');
    expect(humanOk.stdout).toContain('P1 Kills       : 0 -> 4');

    const jsonOk = spawnSync(process.execPath, [SCRIPT, '--json', goodPath], { encoding: 'utf8' });
    expect(jsonOk.status).toBe(0);
    expect(JSON.parse(jsonOk.stdout).ok).toBe(true);

    const badRun = spawnSync(process.execPath, [SCRIPT, badPath], { encoding: 'utf8' });
    expect(badRun.status).toBe(1);
    expect(badRun.stdout).toContain('RANGED-272 INVALID:');
  });

  it('ships a self-contained single-player ranged_fixture.rms forest-barrier corridor for hands-free capture', () => {
    const rms = readFileSync(FIXTURE_RMS_PATH, 'utf8');
    expect(rms).toContain('override_map_size 64');
    expect(rms).toContain('base_terrain FOREST');
    expect(rms).toContain('#const OEL_ARCHER 4');
    expect(rms).toContain('#const OEL_OAKTREE 349');
    expect(rms).toContain('find_closest_to_map_center');
    expect(rms).toContain('avoid_actor_area 105');
  });
});
