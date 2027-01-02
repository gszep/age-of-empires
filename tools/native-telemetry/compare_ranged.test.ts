import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { FALLBACK_RULES, rulesFromManifest } from '../../src/sim/data';
import { buildOelRangedSamples } from './sim_ranged_samples.mts';
import { compareRanged, parseOelRangedSamples } from './compare_ranged.mjs';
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

const SCRIPT = fileURLToPath(new URL('./compare_ranged.mjs', import.meta.url));
let scratchDir: string | undefined;

afterEach(() => {
  if (scratchDir) {
    rmSync(scratchDir, { recursive: true, force: true });
    scratchDir = undefined;
  }
});

function buildNativeRangedBuffer(opts: {
  engaged?: boolean;
  perArrowDamage?: number;
  intervalSec?: number;
  kills?: number;
  displacement?: number;
} = {}): Buffer {
  const engaged = opts.engaged ?? true;
  const dmg = opts.perArrowDamage ?? 4;
  const interval = opts.intervalSec ?? 2;
  const killsTarget = opts.kills ?? 4;
  const disp = opts.displacement ?? 0;

  const buf = Buffer.alloc(EXPECTED_TOTAL_BYTES);
  const slot0Hits = new Set([2, 2 + interval, 2 + interval * 2, 2 + interval * 3, 2 + interval * 5, 2 + interval * 6, 2 + interval * 7, 2 + interval * 8]);
  const slot1Hits = new Set([2, 2 + interval, 2 + interval * 2, 2 + interval * 3, 2 + interval * 4, 2 + interval * 5, 2 + interval * 6, 2 + interval * 7]);
  let hp0 = 30;
  let hp1 = 30;
  let hp2 = 30;

  for (let seq = 0; seq < EXPECTED_FRAMES; seq += 1) {
    const t = 1 + seq;
    if (engaged) {
      if (slot0Hits.has(t)) hp0 = Math.max(0, hp0 - dmg);
      if (slot1Hits.has(t)) hp1 = Math.max(0, hp1 - dmg);
      if (t === 4 || t === 6 || t === 8) hp2 = Math.max(0, hp2 - dmg);
    }
    const aliveCount = engaged
      ? (hp0 > 0 ? 1 : 0) + (hp1 > 0 ? 1 : 0) + 3
      : 5;
    const kills = !engaged || killsTarget === 0 ? 0
      : t < 16 ? 0 : t < 18 ? Math.min(1, killsTarget) : t < 20 ? Math.min(2, killsTarget)
        : t < 22 ? Math.min(3, killsTarget) : killsTarget;

    const base = seq * FRAME_BYTES;
    buf.writeInt32LE(EXPECTED_MAGIC, base);
    buf.writeInt32LE(seq, base + 4);
    buf.writeInt32LE(t, base + 8);
    buf.writeInt32LE(aliveCount, base + 12);
    buf.writeInt32LE(PIN_COUNT, base + 16);
    buf.writeFloatLE(kills, base + 20);

    const hps = [hp0, hp1, hp2, 30, 30];
    const deadAt = [hp0 <= 0 && t > 20, hp1 <= 0 && t > 18, false, false, false];
    for (let r = 0; r < PIN_COUNT; r += 1) {
      const rOff = base + HEADER_BYTES + r * ROW_BYTES;
      const missing = engaged && deadAt[r];
      buf.writeInt32LE(500 + r, rOff);
      buf.writeInt32LE(missing ? 0 : 1, rOff + 4);
      buf.writeInt32LE(missing ? -1 : 1, rOff + 8);
      buf.writeInt32LE(missing ? -1 : ARCHER_OBJECT_ID, rOff + 12);
      buf.writeFloatLE(missing ? -1 : 30.5 + (seq > 2 ? disp : 0), rOff + 16);
      buf.writeFloatLE(missing ? -1 : 30.5 + r, rOff + 20);
      buf.writeFloatLE(missing ? -1 : hps[r], rOff + 24);
    }
  }
  return buf;
}

describe('ranged-272 telemetry vs OEL sim comparison', () => {
  const oelFallback = buildOelRangedSamples({ seed: 272, seconds: 61, rules: FALLBACK_RULES });
  const manifestPath = 'public/imported/aoe2/manifest.json';
  const hasManifest = existsSync(manifestPath);
  const oelImported = hasManifest
    ? buildOelRangedSamples({
      seed: 272,
      seconds: 61,
      rules: rulesFromManifest(JSON.parse(readFileSync(manifestPath, 'utf8'))),
      rulesOrigin: 'imported',
    })
    : oelFallback;

  it('verifies roster & starting HP parity on a stationary native baseline without faking active ranged combat', () => {
    const native = validateRangedBuffer(buildNativeRangedBuffer({ engaged: false }));
    expect(native.ok).toBe(true);
    const parsed = parseOelRangedSamples(JSON.parse(JSON.stringify(oelFallback)));
    expect(parsed.ok).toBe(true);

    const report = compareRanged(native.summary!, parsed.samples!);
    expect(report.ok).toBe(true);
    expect(report.engagementCoverage).toBe('native-stationary-baseline');
    expect(report.gates.find((g) => g.id === 'ranged.roster_hp_parity')?.status).toBe('pass');
    expect(report.gates.find((g) => g.id === 'ranged.oel_projectile_cadence')?.status).toBe('pass');
    expect(report.gates.find((g) => g.id === 'ranged.active_engagement_coverage')?.status).toBe('gap');
    expect(report.cadenceAudit!.nativeRangedParity).toBe('awaiting-active-de-capture');
  });

  it('verifies live active ranged Archer damage (-4 HP), 2.0s reload cadence, first-hit latency, corridor seal, and TTK parity vs OEL', () => {
    const native = validateRangedBuffer(buildNativeRangedBuffer({ engaged: true, perArrowDamage: 4, intervalSec: 2, kills: 4 }));
    expect(native.ok).toBe(true);

    const report = compareRanged(native.summary!, oelImported);
    expect(report.engagementCoverage).toBe('active-ranged-combat');
    expect(report.ranged.perArrowDamage.verdict).toBe('within-tolerance');
    expect(report.ranged.perArrowDamage.delta).toBe(0);
    expect(report.ranged.firingIntervalSeconds.verdict).toBe('within-tolerance');
    expect(report.ranged.firstHitLatencySeconds.verdict).toBe('within-tolerance');
    expect(report.ranged.ttkSeconds.verdict).toBe('within-tolerance');
    expect(report.cadenceAudit!.nativeRangedCadenceVerified).toBe(true);
    expect(report.cadenceAudit!.nativeRangedParity).toBe('live-verified-ranged');
    expect(report.gateSummary.regressionGateOk).toBe(true);
  });

  it('flags mismatched per-arrow damage, wrong firing interval, or broken corridor containment honestly', () => {
    const badDmg = validateRangedBuffer(buildNativeRangedBuffer({ engaged: true, perArrowDamage: 7, intervalSec: 2 }));
    const dmgReport = compareRanged(badDmg.summary!, oelFallback);
    expect(dmgReport.ranged.perArrowDamage.verdict).toBe('delta');
    expect(dmgReport.gateSummary.regressionGateOk).toBe(false);
    expect(dmgReport.gates.find((g) => g.id === 'ranged.per_arrow_damage_hp')?.status).toBe('fail');

    const walkedMelee = validateRangedBuffer(buildNativeRangedBuffer({ engaged: true, perArrowDamage: 4, displacement: 4.0 }));
    const dispReport = compareRanged(walkedMelee.summary!, oelFallback);
    expect(dispReport.gateSummary.regressionGateOk).toBe(false);
    expect(dispReport.gates.find((g) => g.id === 'ranged.sealed_corridor_no_melee')?.status).toBe('fail');
  });

  it('audits real imported Archer 80% accuracy, 0.35s frame delay, 7.0t/s flight, and Archer-vs-Militia 3 HP damage when manifest is present', () => {
    if (!hasManifest) return;
    expect(oelImported.cadence.archer1v1.accuracyPercent).toBe(80);
    expect(oelImported.cadence.archer1v1.attackReleaseSeconds).toBeCloseTo(0.35, 2);
    expect(oelImported.cadence.archer1v1.projectileSpeed).toBe(7);
    expect(oelImported.cadence.archer1v1.perArrowDamage).toBe(4);
    expect(oelImported.cadence.archerVsMilitia.perArrowDamage).toBe(3);
    expect(oelImported.cadence.archerMultiSeed1v1.meanEmpiricalHitRate).toBeLessThan(1.0);
    expect(oelImported.cadence.archerMultiSeed1v1.meanEmpiricalHitRate).toBeGreaterThan(0.75);
  });

  it('rejects malformed OEL ranged sample JSON', () => {
    expect(parseOelRangedSamples('not json').ok).toBe(false);
    expect(parseOelRangedSamples('{"format":"wrong","samples":[]}').ok).toBe(false);
  });

  it('runs standalone via CLI in human and --json modes with exit 0/1', () => {
    scratchDir = mkdtempSync(resolve(tmpdir(), 'oel272-ranged-cmp-'));
    const nativePath = join(scratchDir, 'OEL272Ranged.xsdat');
    const oelPath = join(scratchDir, 'oel-ranged.json');
    const badPath = join(scratchDir, 'bad.xsdat');
    writeFileSync(nativePath, buildNativeRangedBuffer({ engaged: true }));
    writeFileSync(oelPath, JSON.stringify(oelFallback));
    writeFileSync(badPath, Buffer.alloc(100));

    const human = spawnSync(process.execPath, [SCRIPT, nativePath, oelPath], { encoding: 'utf8' });
    expect(human.status).toBe(0);
    expect(human.stdout).toContain('RANGED-272 COMPARISON');
    expect(human.stdout).toContain('Gates:');

    const json = spawnSync(process.execPath, [SCRIPT, '--json', nativePath, oelPath], { encoding: 'utf8' });
    expect(json.status).toBe(0);
    const parsed = JSON.parse(json.stdout);
    expect(parsed.ok).toBe(true);
    expect(parsed.gateSummary.regressionGateOk).toBe(true);

    const bad = spawnSync(process.execPath, [SCRIPT, badPath, oelPath], { encoding: 'utf8' });
    expect(bad.status).toBe(1);
  });
});
