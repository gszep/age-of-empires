import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  EXPECTED_FRAMES,
  EXPECTED_MAGIC,
  EXPECTED_TOTAL_BYTES,
  FRAME_BYTES,
  ROLE_INFANTRY,
  ROLE_WARSHIP,
  validateCombat272Buffer,
} from './validate_combat_272.mjs';

const SCRIPT = fileURLToPath(new URL('./validate_combat_272.mjs', import.meta.url));
const XS_PATH = fileURLToPath(new URL('./OEL272Combat.xs', import.meta.url));
const FIXTURE_RMS_PATH = fileURLToPath(new URL('./combat_fixture.rms', import.meta.url));
let scratchDir: string | undefined;

afterEach(() => {
  if (scratchDir) {
    rmSync(scratchDir, { recursive: true, force: true });
    scratchDir = undefined;
  }
});

interface ActorRow {
  pinnedId: number;
  status: number;
  owner: number;
  objectId: number;
  slotRole: number;
  x: number;
  y: number;
  attrHeld: number;
}

function buildValidCombatStream(
  mutateFrame?: (
    seq: number,
    rows: [ActorRow, ActorRow],
    header: { magic: number; seq: number; stamp: number; p1Kills: number },
  ) => void,
): Buffer {
  const buf = Buffer.alloc(EXPECTED_TOTAL_BYTES);
  for (let seq = 0; seq < EXPECTED_FRAMES; seq += 1) {
    const header = {
      magic: EXPECTED_MAGIC,
      seq,
      stamp: 5 + seq,
      p1Kills: seq < 30 ? 0 : seq < 75 ? 1 : 2,
    };
    const infLive = seq < 100;
    const shipLive = seq < 110;
    const rows: [ActorRow, ActorRow] = [
      {
        pinnedId: 401,
        status: infLive ? 1 : 0,
        owner: infLive ? 1 : -1,
        objectId: infLive ? 75 : -1,
        slotRole: infLive ? ROLE_INFANTRY : -1,
        x: infLive ? (seq < 20 ? 18.0 + seq * 0.2 : 22.0) : -1,
        y: infLive ? 30.5 : -1,
        attrHeld: infLive ? Math.max(5, 45 - Math.floor(seq / 4)) : -1,
      },
      {
        pinnedId: 502,
        status: shipLive ? 1 : 2,
        owner: shipLive ? 1 : -1,
        objectId: shipLive ? 539 : -1,
        slotRole: shipLive ? ROLE_WARSHIP : -1,
        x: shipLive ? 48.0 : -1,
        y: shipLive ? (seq < 15 ? 40.0 + seq * 0.3 : 44.5) : -1,
        attrHeld: shipLive ? 120 : -1,
      },
    ];
    mutateFrame?.(seq, rows, header);

    const base = seq * FRAME_BYTES;
    buf.writeInt32LE(header.magic, base);
    buf.writeInt32LE(header.seq, base + 4);
    buf.writeInt32LE(header.stamp, base + 8);
    buf.writeFloatLE(header.p1Kills, base + 12);
    for (let r = 0; r < 2; r += 1) {
      const rOff = base + 16 + r * 32;
      const row = rows[r];
      buf.writeInt32LE(row.pinnedId, rOff);
      buf.writeInt32LE(row.status, rOff + 4);
      buf.writeInt32LE(row.owner, rOff + 8);
      buf.writeInt32LE(row.objectId, rOff + 12);
      buf.writeInt32LE(row.slotRole, rOff + 16);
      buf.writeFloatLE(row.x, rOff + 20);
      buf.writeFloatLE(row.y, rOff + 24);
      buf.writeFloatLE(row.attrHeld, rOff + 28);
    }
  }
  return buf;
}

describe('OEL272Combat.xs read-only safety & binary contract (#272)', () => {
  it('enforces single-player read-only XS conventions with no forbidden mutations or short-circuit operators', () => {
    const source = readFileSync(XS_PATH, 'utf8');
    const codeOnly = source.replace(/\/\/.*$/gm, '');
    expect(source).toContain('SINGLE PLAYER ONLY');
    expect(codeOnly).toContain('OEL272_MAGIC = 272001');
    expect(codeOnly).toContain('OEL272_LAST_SEQ = 120');
    expect(codeOnly).toContain('xsSetContextPlayer(OEL272_PLAYER)');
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

  it('accepts a valid 121x80-byte combat stream and summarizes kill events and stationary firing windows', () => {
    const result = validateCombat272Buffer(buildValidCombatStream());
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.frames).toHaveLength(121);
    expect(result.summary).toMatchObject({
      bytes: 9680,
      frames: 121,
      magic: 272001,
      seqRange: [0, 120],
      measuredSeconds: { start: 5, end: 125, span: 120, maxStepSeconds: 1, stepsGreaterThan1s: 0 },
      p1Kills: { start: 0, end: 2, delta: 2, killEventSeconds: [35, 80] },
    });
    expect(result.summary!.actors[0]).toMatchObject({
      pinnedId: 401,
      role: 'infantry',
      objectIds: [75],
      liveFrames: 100,
      missingFrames: 21,
      foreignFrames: 0,
      stationarySamples: 79,
    });
    expect(result.summary!.actors[1]).toMatchObject({
      pinnedId: 502,
      role: 'warship',
      objectIds: [539],
      liveFrames: 110,
      missingFrames: 0,
      foreignFrames: 11,
      stationarySamples: 94,
    });
  });

  it('rejects truncated, overlong, big-endian, bad-magic, decreasing-kills, pin-drift, and redacted-leak streams', () => {
    expect(validateCombat272Buffer(Buffer.alloc(0)).ok).toBe(false);
    expect(validateCombat272Buffer(buildValidCombatStream().subarray(0, 120 * 80 + 40)).errors[0])
      .toMatch(/120 whole frames \+ 40 trailing/);

    const beBuf = Buffer.alloc(16);
    beBuf.writeInt32BE(EXPECTED_MAGIC, 0);
    expect(validateCombat272Buffer(beBuf).errors.join('\n')).toMatch(/big-endian 272001/);

    const badMagic = validateCombat272Buffer(buildValidCombatStream((seq, _rows, h) => {
      if (seq === 12) h.magic = 123456;
    }));
    expect(badMagic.ok).toBe(false);
    expect(badMagic.errors[0]).toMatch(/frame 12: magic=123456/);

    const badKills = validateCombat272Buffer(buildValidCombatStream((seq, _rows, h) => {
      if (seq === 40) h.p1Kills = 0;
    }));
    expect(badKills.ok).toBe(false);
    expect(badKills.errors[0]).toMatch(/decreasing p1Kills/);

    const badRole = validateCombat272Buffer(buildValidCombatStream((seq, rows) => {
      if (seq === 10) rows[0].slotRole = 99;
    }));
    expect(badRole.ok).toBe(false);
    expect(badRole.errors[0]).toMatch(/slotRole in \{1, 2\}/);

    const leakedForeign = validateCombat272Buffer(buildValidCombatStream((seq, rows) => {
      if (seq === 115) rows[1].slotRole = ROLE_WARSHIP;
    }));
    expect(leakedForeign.ok).toBe(false);
    expect(leakedForeign.errors[0]).toMatch(/status=2 requires redacted sentinels/);

    const pinDrift = validateCombat272Buffer(buildValidCombatStream((seq, rows) => {
      if (seq === 50) rows[1].pinnedId = 999;
    }));
    expect(pinDrift.ok).toBe(false);
    expect(pinDrift.errors[0]).toMatch(/pinnedIds changed/);
  });

  it('runs standalone via CLI in human and --json modes with exit 0/1', () => {
    scratchDir = mkdtempSync(resolve(tmpdir(), 'oel272-combat-'));
    const goodPath = join(scratchDir, 'OEL272Combat.xsdat');
    const badPath = join(scratchDir, 'truncated.xsdat');
    writeFileSync(goodPath, buildValidCombatStream());
    writeFileSync(badPath, buildValidCombatStream().subarray(0, 200));

    const humanOk = spawnSync(process.execPath, [SCRIPT, goodPath], { encoding: 'utf8' });
    expect(humanOk.status).toBe(0);
    expect(humanOk.stdout).toContain('COMBAT-272 VALID:');
    expect(humanOk.stdout).toContain('P1 Kills       : 0 -> 2');

    const jsonOk = spawnSync(process.execPath, [SCRIPT, '--json', goodPath], { encoding: 'utf8' });
    expect(jsonOk.status).toBe(0);
    expect(JSON.parse(jsonOk.stdout).ok).toBe(true);

    const badRun = spawnSync(process.execPath, [SCRIPT, badPath], { encoding: 'utf8' });
    expect(badRun.status).toBe(1);
    expect(badRun.stdout).toContain('COMBAT-272 INVALID:');
  });

  it('extracts per-strike HP decay (40->36->...->0), 2.0s single-attacker cadence, and implied 1v1 TTK', () => {
    const slot0Strikes = new Set([3, 5, 7, 9, 13, 15, 18]);
    let hp0 = 40;
    let hp1 = 40;
    const buf = buildValidCombatStream((seq, rows, header) => {
      const t = 1 + seq;
      header.stamp = t;
      header.p1Kills = t < 11 ? 0 : t < 15 ? 1 : t < 19 ? 2 : t < 20 ? 3 : t < 24 ? 4 : 5;
      if (slot0Strikes.has(t)) hp0 = Math.max(0, hp0 - 4);
      if (t === 7 || t === 9 || (t >= 10 && t <= 17)) hp1 = Math.max(0, hp1 - 4);
      rows[0] = {
        pinnedId: 233,
        status: 1,
        owner: 1,
        objectId: 74,
        slotRole: ROLE_INFANTRY,
        x: t >= 16 ? 32.6 : 32.1,
        y: t >= 16 ? 33.3 : 32.65,
        attrHeld: hp0,
      };
      const live1 = t <= 17;
      rows[1] = {
        pinnedId: 234,
        status: live1 ? 1 : 0,
        owner: live1 ? 1 : -1,
        objectId: live1 ? 74 : -1,
        slotRole: live1 ? ROLE_INFANTRY : -1,
        x: live1 ? 32.73 : -1,
        y: live1 ? 32.96 : -1,
        attrHeld: live1 ? hp1 : -1,
      };
    });

    const result = validateCombat272Buffer(buf);
    expect(result.ok).toBe(true);
    expect(result.summary!.actors[0].hpSequence).toEqual([40, 36, 32, 28, 24, 20, 16, 12]);
    expect(result.summary!.actors[0].strikes.stationaryIntervals).toEqual([2, 2, 2, 2]);
    expect(result.summary!.actors[0].strikes.medianInterval).toBe(2);
    expect(result.summary!.actors[1].hpSequence).toEqual([40, 36, 32, 28, 24, 20, 16, 12, 8, 4, 0]);
    expect(result.summary!.actors[1].deathSecond).toBe(17);
    expect(result.summary!.combatCadence).toMatchObject({
      totalStrikes: 17,
      medianStrikeDamage: 4,
      allDeltasConsistent: true,
      singleAttackerIntervalSeconds: 2,
      singleAttackerSourceSlots: [0],
      deathToZeroObserved: true,
      firstKillSecond: 11,
      medianKillSecond: 19,
      hitsToKill: 10,
      implied1v1TtkSeconds: 18,
    });
  });

  it('ships a self-contained single-player combat_fixture.rms gladiator pit for hands-free capture', () => {
    const rms = readFileSync(FIXTURE_RMS_PATH, 'utf8');
    expect(rms).toContain('override_map_size 64');
    expect(rms).toContain('#const OEL_MILITIA 74');
    expect(rms).toContain('#const OEL_OAKTREE 349');
    expect(rms).toContain('find_closest_to_map_center');
    expect(rms).toContain('avoid_actor_area 101');
  });
});
