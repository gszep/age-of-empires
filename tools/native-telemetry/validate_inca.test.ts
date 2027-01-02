import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CHAMPI_SCOUT_OBJECT_ID,
  EXPECTED_FRAMES,
  EXPECTED_MAGIC,
  EXPECTED_TOTAL_BYTES,
  FRAME_BYTES,
  INCA_CIV_ID,
  INFANTRY_CLASS,
  TC_OBJECT_ID,
  VILLAGER_SLOT_COUNT,
  validateIncaBuffer,
  validateIncaFile,
} from './validate_inca.mjs';

const SCRIPT = fileURLToPath(new URL('./validate_inca.mjs', import.meta.url));
const CHECKS_SCRIPT = fileURLToPath(new URL('./inca_checks.mjs', import.meta.url));
const XS_PATH = fileURLToPath(new URL('./OEL322IncaProbe.xs', import.meta.url));
const GOLDEN_XSDAT = resolve(fileURLToPath(new URL('../..', import.meta.url)), '.local/native-telemetry/golden/OEL322Inca.xsdat');
let scratchDir: string | undefined;

afterEach(() => {
  if (scratchDir) {
    rmSync(scratchDir, { recursive: true, force: true });
    scratchDir = undefined;
  }
});

interface IncaFrameSpec {
  magic: number;
  seq: number;
  stamp: number;
  p1Civ: number;
  food: number;
  wood: number;
  gold: number;
  stone: number;
  popHeadroom: number;
  popCurrent: number;
  tcPopSupport: number;
  housePopSupport: number;
  settlementPopSupport: number;
  tcStatus: number;
  tcId: number;
  tcObj: number;
  tcX: number;
  tcY: number;
  tcHp: number;
  vilCount: number;
  vils: Array<{ id: number; obj: number; x: number; y: number; dist: number }>;
  p1LiveCount: number;
  llamaCount: number;
  llamaId: number;
  llamaObj: number;
  llamaOwner: number;
  llamaX: number;
  llamaY: number;
  llamaDist: number;
  llamaHp: number;
  llamaSpeed: number;
  llamaLos: number;
  scoutCount: number;
  scoutId: number;
  scoutObj: number;
  scoutCls: number;
  scoutX: number;
  scoutY: number;
  scoutDist: number;
  scoutHp: number;
  scoutMaxHp: number;
  scoutShownAtk: number;
  scoutMeleeAtk: number;
  scoutMeleeArm: number;
  scoutPierceArm: number;
  scoutSpeed: number;
  scoutLos: number;
  scoutReload: number;
}

function defaultFrame(seq: number): IncaFrameSpec {
  return {
    magic: EXPECTED_MAGIC,
    seq,
    stamp: 1 + seq,
    p1Civ: INCA_CIV_ID,
    food: 200,
    wood: 200,
    gold: 100,
    stone: 200,
    popHeadroom: 1,
    popCurrent: 4,
    tcPopSupport: 5,
    housePopSupport: 10,
    settlementPopSupport: 10,
    tcStatus: 1,
    tcId: 921,
    tcObj: TC_OBJECT_ID,
    tcX: 28,
    tcY: 50,
    tcHp: 2400,
    vilCount: 3,
    vils: [
      { id: 934, obj: 83, x: 28.5, y: 45.5, dist: Math.hypot(0.5, -4.5) },
      { id: 935, obj: 293, x: 22.5, y: 45.5, dist: Math.hypot(-5.5, -4.5) },
      { id: 936, obj: 83, x: 32.5, y: 45.5, dist: Math.hypot(4.5, -4.5) },
      { id: -1, obj: -1, x: -1, y: -1, dist: -1 },
    ],
    p1LiveCount: 1,
    llamaCount: 1,
    llamaId: 927,
    llamaObj: 1963,
    llamaOwner: 1,
    llamaX: 25.69,
    llamaY: 52.31,
    llamaDist: Math.hypot(-2.31, 2.31),
    llamaHp: 7,
    llamaSpeed: 0.7,
    llamaLos: 2,
    scoutCount: 1,
    scoutId: 940,
    scoutObj: CHAMPI_SCOUT_OBJECT_ID,
    scoutCls: INFANTRY_CLASS,
    scoutX: 26.5,
    scoutY: 43.5,
    scoutDist: Math.hypot(-1.5, -6.5),
    scoutHp: 35,
    scoutMaxHp: 35,
    scoutShownAtk: 3,
    scoutMeleeAtk: 3,
    scoutMeleeArm: 0,
    scoutPierceArm: 2,
    scoutSpeed: 1,
    scoutLos: 5,
    scoutReload: 2,
  };
}

function buildValidIncaStream(mutate?: (seq: number, frame: IncaFrameSpec) => void): Buffer {
  const buf = Buffer.alloc(EXPECTED_TOTAL_BYTES);
  for (let seq = 0; seq < EXPECTED_FRAMES; seq += 1) {
    const f = defaultFrame(seq);
    mutate?.(seq, f);
    let off = seq * FRAME_BYTES;
    const wInt = (v: number) => { buf.writeInt32LE(v, off); off += 4; };
    const wFlt = (v: number) => { buf.writeFloatLE(v, off); off += 4; };

    wInt(f.magic);
    wInt(f.seq);
    wInt(f.stamp);
    wInt(f.p1Civ);
    wFlt(f.food);
    wFlt(f.wood);
    wFlt(f.gold);
    wFlt(f.stone);
    wFlt(f.popHeadroom);
    wFlt(f.popCurrent);
    wFlt(f.tcPopSupport);
    wFlt(f.housePopSupport);
    wFlt(f.settlementPopSupport);

    wInt(f.tcStatus);
    wInt(f.tcId);
    wInt(f.tcObj);
    wFlt(f.tcX);
    wFlt(f.tcY);
    wFlt(f.tcHp);

    wInt(f.vilCount);
    for (let s = 0; s < VILLAGER_SLOT_COUNT; s += 1) {
      const v = f.vils[s];
      wInt(v.id);
      wInt(v.obj);
      wFlt(v.x);
      wFlt(v.y);
      wFlt(v.dist);
    }

    wInt(f.p1LiveCount);
    wInt(f.llamaCount);
    wInt(f.llamaId);
    wInt(f.llamaObj);
    wInt(f.llamaOwner);
    wFlt(f.llamaX);
    wFlt(f.llamaY);
    wFlt(f.llamaDist);
    wFlt(f.llamaHp);
    wFlt(f.llamaSpeed);
    wFlt(f.llamaLos);

    wInt(f.scoutCount);
    wInt(f.scoutId);
    wInt(f.scoutObj);
    wInt(f.scoutCls);
    wFlt(f.scoutX);
    wFlt(f.scoutY);
    wFlt(f.scoutDist);
    wFlt(f.scoutHp);
    wFlt(f.scoutMaxHp);
    wFlt(f.scoutShownAtk);
    wFlt(f.scoutMeleeAtk);
    wFlt(f.scoutMeleeArm);
    wFlt(f.scoutPierceArm);
    wFlt(f.scoutSpeed);
    wFlt(f.scoutLos);
    wFlt(f.scoutReload);
  }
  return buf;
}

describe('OEL322IncaProbe.xs safety & binary validator (#322, #349)', () => {
  it('enforces single-player read-only XS conventions and passes inca_checks.mjs', () => {
    const source = readFileSync(XS_PATH, 'utf8');
    const codeOnly = source.replace(/\/\/.*$/gm, '');
    expect(source).toContain('SINGLE PLAYER ONLY');
    expect(codeOnly).toContain('OEL322_MAGIC = 322001');
    expect(codeOnly).toContain('OEL322_LAST_SEQ = 30');
    expect(codeOnly).toContain('xsSetContextPlayer(OEL322_PLAYER)');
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

    const checks = spawnSync(process.execPath, [CHECKS_SCRIPT], { encoding: 'utf8' });
    expect(checks.status).toBe(0);
    expect(checks.stdout).toContain('checks passed');
  });

  it('validates a complete 31x268-byte Dark Age Inca opening stream', () => {
    const res = validateIncaBuffer(buildValidIncaStream());
    expect(res.ok).toBe(true);
    expect(res.errors).toEqual([]);
    const s = res.summary!;
    expect(s.bytes).toBe(EXPECTED_TOTAL_BYTES);
    expect(s.civilization).toEqual({ p1Civ: 21, observedIds: [21], isInca: true });
    expect(s.initialResources).toEqual({ food: 200, wood: 200, gold: 100, stone: 200 });
    expect(s.population).toMatchObject({
      initialCurrent: 4,
      initialHeadroom: 1,
      initialPopCap: 5,
      tcPopSupport: 5,
      housePopSupport: 10,
      settlementPopSupport: 10,
    });
    expect(s.tc).toMatchObject({ id: 921, objectId: 109, hp: 2400, presentFrames: 31 });
    expect(s.villagers.initialCount).toBe(3);
    expect(s.llama).toMatchObject({
      observed: true,
      maxCount: 1,
      objectId: 1963,
      owner: 1,
      angleDeg: 135,
      hp: 7,
      speed: 0.7,
      los: 2,
    });
    expect(s.llama.distFromTc).toBeCloseTo(3.267, 2);
    expect(s.scout).toMatchObject({
      observed: true,
      objectId: 2550,
      unitClass: 906,
      isChampiScout: true,
      hp: 35,
      meleeAttack: 3,
      meleeArmor: 0,
      pierceArmor: 2,
      speed: 1,
      los: 5,
      reloadTime: 2,
    });
  });

  it('rejects truncated, bad-magic, non-monotonic, unsorted-villager, bad-llama, and sentinel-leak streams', () => {
    expect(validateIncaBuffer(Buffer.alloc(0)).ok).toBe(false);
    expect(validateIncaBuffer(buildValidIncaStream().subarray(0, 30 * FRAME_BYTES + 12)).errors[0])
      .toMatch(/30 whole frames \+ 12 trailing/);

    const badMagic = validateIncaBuffer(buildValidIncaStream((seq, f) => {
      if (seq === 2) f.magic = 999;
    }));
    expect(badMagic.ok).toBe(false);

    const nonMono = validateIncaBuffer(buildValidIncaStream((seq, f) => {
      if (seq === 5) f.stamp = 5;
    }));
    expect(nonMono.ok).toBe(false);

    const unsortedVils = validateIncaBuffer(buildValidIncaStream((seq, f) => {
      if (seq === 0) {
        const tmp = f.vils[0];
        f.vils[0] = f.vils[1];
        f.vils[1] = tmp;
      }
    }));
    expect(unsortedVils.ok).toBe(false);
    expect(unsortedVils.errors[0]).toMatch(/not strictly ascending/);

    const badLlamaObj = validateIncaBuffer(buildValidIncaStream((seq, f) => {
      if (seq === 4) f.llamaObj = 594; // sheep is not llama
    }));
    expect(badLlamaObj.ok).toBe(false);

    const leakedLlama = validateIncaBuffer(buildValidIncaStream((seq, f) => {
      if (seq === 3) {
        f.llamaId = -1;
        f.llamaCount = 0;
        f.llamaObj = -1;
        f.llamaOwner = -1;
        f.llamaX = 12; // leaked!
      }
    }));
    expect(leakedLlama.ok).toBe(false);
    expect(leakedLlama.errors[0]).toMatch(/absent llama id=-1/);
  });

  it('runs standalone via CLI in human and --json modes with exit 0/1', () => {
    scratchDir = mkdtempSync(resolve(tmpdir(), 'oel322-validate-'));
    const okPath = join(scratchDir, 'OEL322Inca.xsdat');
    const badPath = join(scratchDir, 'bad.xsdat');
    writeFileSync(okPath, buildValidIncaStream());
    writeFileSync(badPath, Buffer.alloc(64));

    const human = spawnSync(process.execPath, [SCRIPT, okPath], { encoding: 'utf8' });
    expect(human.status).toBe(0);
    expect(human.stdout).toContain('INCA-322 VALID:');

    const json = spawnSync(process.execPath, [SCRIPT, '--json', okPath], { encoding: 'utf8' });
    expect(json.status).toBe(0);
    expect(JSON.parse(json.stdout).ok).toBe(true);

    const bad = spawnSync(process.execPath, [SCRIPT, badPath], { encoding: 'utf8' });
    expect(bad.status).toBe(1);
  });

  it.skipIf(!existsSync(GOLDEN_XSDAT))('validates the archived live Steam DE golden OEL322Inca.xsdat artifact', () => {
    const res = validateIncaFile(GOLDEN_XSDAT);
    expect(res.ok).toBe(true);
    expect(res.summary!.civilization.isInca).toBe(true);
    expect(res.summary!.llama.observed).toBe(true);
    expect(res.summary!.scout.isChampiScout).toBe(true);
    expect(res.summary!.population.housePopSupport).toBe(10);
    expect(res.summary!.population.tcPopSupport).toBe(5);
  });
});
