import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { FALLBACK_RULES, rulesFromManifest } from '../../src/sim/data';
import { buildOelCombatSamples } from './sim_combat_samples.mts';
import { compareCombat, parseOelCombatSamples } from './compare_combat.mjs';
import {
  EXPECTED_FRAMES,
  EXPECTED_MAGIC,
  EXPECTED_TOTAL_BYTES,
  FRAME_BYTES,
  ROLE_INFANTRY,
  validateCombat272Buffer,
} from './validate_combat_272.mjs';

const SCRIPT = fileURLToPath(new URL('./compare_combat.mjs', import.meta.url));
let scratchDir: string | undefined;

afterEach(() => {
  if (scratchDir) {
    rmSync(scratchDir, { recursive: true, force: true });
    scratchDir = undefined;
  }
});

function buildNativeCombatBuffer(opts: { engaged?: boolean } = {}): Buffer {
  const engaged = opts.engaged ?? false;
  const buf = Buffer.alloc(EXPECTED_TOTAL_BYTES);
  for (let seq = 0; seq < EXPECTED_FRAMES; seq += 1) {
    const base = seq * FRAME_BYTES;
    buf.writeInt32LE(EXPECTED_MAGIC, base);
    buf.writeInt32LE(seq, base + 4);
    buf.writeInt32LE(1 + seq, base + 8);
    const kills = engaged ? (seq < 15 ? 0 : seq < 25 ? 1 : 2) : 0;
    buf.writeFloatLE(kills, base + 12);
    for (let r = 0; r < 2; r += 1) {
      const rOff = base + 16 + r * 32;
      buf.writeInt32LE(4925 + r, rOff);
      buf.writeInt32LE(1, rOff + 4);
      buf.writeInt32LE(1, rOff + 8);
      buf.writeInt32LE(74, rOff + 12);
      buf.writeInt32LE(ROLE_INFANTRY, rOff + 16);
      buf.writeFloatLE(90.5 + r * 9 + (engaged && seq > 0 ? Math.min(seq, 5) * 0.3 : 0), rOff + 20);
      buf.writeFloatLE(65.5 + r * 14, rOff + 24);
      buf.writeFloatLE(engaged ? Math.max(24, 40 - Math.min(seq, 8) * 2) : 40, rOff + 28);
    }
  }
  return buf;
}

function buildActiveMilitiaCombatBuffer(opts: {
  strikeDamage?: number;
  intervalSec?: number;
  kills?: number;
} = {}): Buffer {
  const dmg = opts.strikeDamage ?? 4;
  const interval = opts.intervalSec ?? 2;
  const killsTarget = opts.kills ?? 5;
  const buf = Buffer.alloc(EXPECTED_TOTAL_BYTES);
  const slot0Strikes = new Set([3, 3 + interval, 3 + interval * 2, 3 + interval * 3, 13, 13 + interval, 18]);
  let hp0 = 40;
  let hp1 = 40;
  for (let seq = 0; seq < EXPECTED_FRAMES; seq += 1) {
    const t = 1 + seq;
    if (slot0Strikes.has(t)) hp0 = Math.max(0, hp0 - dmg);
    if (t === 7 || t === 9 || (t >= 10 && t <= 17)) hp1 = Math.max(0, hp1 - dmg);
    const kills = killsTarget === 0 ? 0
      : t < 11 ? 0 : t < 15 ? Math.min(1, killsTarget) : t < 19 ? Math.min(2, killsTarget)
        : t < 20 ? Math.min(3, killsTarget) : t < 24 ? Math.min(4, killsTarget) : killsTarget;
    const base = seq * FRAME_BYTES;
    buf.writeInt32LE(EXPECTED_MAGIC, base);
    buf.writeInt32LE(seq, base + 4);
    buf.writeInt32LE(t, base + 8);
    buf.writeFloatLE(kills, base + 12);

    // Slot 0: stationary 1v1 Militia taking clean single-attacker hits
    const r0 = base + 16;
    buf.writeInt32LE(233, r0);
    buf.writeInt32LE(1, r0 + 4);
    buf.writeInt32LE(1, r0 + 8);
    buf.writeInt32LE(74, r0 + 12);
    buf.writeInt32LE(ROLE_INFANTRY, r0 + 16);
    buf.writeFloatLE(t >= 16 ? 32.6 : 32.1, r0 + 20);
    buf.writeFloatLE(t >= 16 ? 33.3 : 32.65, r0 + 24);
    buf.writeFloatLE(hp0, r0 + 28);

    // Slot 1: Militia decaying 40 -> 36 -> ... -> 0 at t=17, then status=0 redacted
    const r1 = base + 48;
    const live1 = t <= 17;
    buf.writeInt32LE(234, r1);
    buf.writeInt32LE(live1 ? 1 : 0, r1 + 4);
    buf.writeInt32LE(live1 ? 1 : -1, r1 + 8);
    buf.writeInt32LE(live1 ? 74 : -1, r1 + 12);
    buf.writeInt32LE(live1 ? ROLE_INFANTRY : -1, r1 + 16);
    buf.writeFloatLE(live1 ? 32.73 : -1, r1 + 20);
    buf.writeFloatLE(live1 ? 32.96 : -1, r1 + 24);
    buf.writeFloatLE(live1 ? hp1 : -1, r1 + 28);
  }
  return buf;
}

describe('combat-272 canary vs OEL sim comparison', () => {
  it('verifies roster & starting HP parity on a stationary native baseline without faking active combat', () => {
    const native = validateCombat272Buffer(buildNativeCombatBuffer({ engaged: false }));
    expect(native.ok).toBe(true);
    const oel = buildOelCombatSamples({ seed: 272, seconds: 121, roles: ['infantry', 'infantry'], mode: 'engage', rules: FALLBACK_RULES });
    const parsed = parseOelCombatSamples(JSON.parse(JSON.stringify(oel)));
    expect(parsed.ok).toBe(true);

    const report = compareCombat(native.summary!, parsed.samples!);
    expect(report.ok).toBe(true);
    expect(report.engagementCoverage).toBe('native-stationary-baseline');
    for (const actor of report.actors) {
      expect(actor.roleMatch).toBe(true);
      expect(actor.objectIdMatch).toBe(true);
      expect(actor.metrics.startingHp.verdict).toBe('within-tolerance');
      expect(actor.metrics.hpLoss.verdict).toBe('baseline-only');
    }
    expect(report.combat.killsDelta.verdict).toBe('baseline-only');
    expect(report.cadenceAudit!.checks.militiaKillsDeterministically).toBe(true);
    expect(report.cadenceAudit!.nativeAlternateAttackParity).toBe('awaiting-active-de-capture');
  });

  it('compares active combat kills, HP loss, and survival when both streams engage', () => {
    const native = validateCombat272Buffer(buildNativeCombatBuffer({ engaged: true }));
    expect(native.ok).toBe(true);
    const oel = buildOelCombatSamples({ seed: 272, seconds: 121, roles: ['infantry', 'infantry'], mode: 'engage', rules: FALLBACK_RULES });
    const report = compareCombat(native.summary!, oel);
    expect(report.engagementCoverage).toBe('active-combat');
    expect(report.combat.killsDelta.verdict).toBe('within-tolerance');
    expect(report.actors[0].metrics.startingHp.verdict).toBe('within-tolerance');
    expect(['within-tolerance', 'delta']).toContain(report.actors[0].metrics.hpLoss.verdict);
  });

  it('verifies live active DE combat kills, -4 HP per-strike delta, 2.0s cadence, and TTK parity vs OEL', () => {
    const native = validateCombat272Buffer(buildActiveMilitiaCombatBuffer({ strikeDamage: 4, intervalSec: 2, kills: 5 }));
    expect(native.ok).toBe(true);
    const manifestPath = 'public/imported/aoe2/manifest.json';
    const rules = existsSync(manifestPath)
      ? rulesFromManifest(JSON.parse(readFileSync(manifestPath, 'utf8')))
      : FALLBACK_RULES;
    const oel = buildOelCombatSamples({
      seed: 272,
      seconds: 121,
      roles: ['infantry', 'infantry'],
      mode: 'engage',
      rules,
      rulesOrigin: existsSync(manifestPath) ? 'imported' : 'fallback',
    });

    const report = compareCombat(native.summary!, oel);
    expect(report.engagementCoverage).toBe('active-combat');
    expect(report.combat.strikeDamage.verdict).toBe('within-tolerance');
    expect(report.combat.strikeDamage.delta).toBe(0);
    expect(report.combat.strikeIntervalSeconds.verdict).toBe('within-tolerance');
    expect(report.combat.strikeIntervalSeconds.delta).toBe(0);
    expect(report.combat.ttkSeconds.verdict).toBe('within-tolerance');
    expect(report.combat.firstKillSecond.verdict).toBe('within-tolerance');
    expect(report.cadenceAudit!.nativeCombatCadenceVerified).toBe(true);
    expect(report.cadenceAudit!.nativeAlternateAttackParity).toBe('live-verified-cadence');
  });

  it('flags mismatched per-strike damage or cadence honestly instead of falsely passing', () => {
    const badDmg = validateCombat272Buffer(buildActiveMilitiaCombatBuffer({ strikeDamage: 8, intervalSec: 2, kills: 5 }));
    expect(badDmg.ok).toBe(true);
    const oel = buildOelCombatSamples({ seed: 272, seconds: 121, roles: ['infantry', 'infantry'], mode: 'engage', rules: FALLBACK_RULES });
    const report = compareCombat(badDmg.summary!, oel);
    expect(report.engagementCoverage).toBe('active-combat');
    expect(report.combat.strikeDamage.verdict).toBe('delta');
    expect(report.cadenceAudit!.nativeCombatCadenceVerified).toBe(false);
    expect(report.cadenceAudit!.nativeAlternateAttackParity).toBe('active-capture-needs-calibration');
  });

  it('audits real imported alternate-attack and naval recoil cadence when manifest is present', () => {
    const manifestPath = 'public/imported/aoe2/manifest.json';
    if (!existsSync(manifestPath)) return;
    const rules = rulesFromManifest(JSON.parse(readFileSync(manifestPath, 'utf8')));
    const oel = buildOelCombatSamples({ seed: 272, seconds: 121, roles: ['infantry', 'infantry'], mode: 'engage', rules, rulesOrigin: 'imported' });
    const native = validateCombat272Buffer(buildNativeCombatBuffer({ engaged: false }));
    const report = compareCombat(native.summary!, oel);
    expect(report.cadenceAudit!.alternateInfantry.hasSecondAttackGraphic).toBe(true);
    expect(report.cadenceAudit!.checks.infantryAlternationOk).toBe(true);
    expect(report.cadenceAudit!.checks.warshipRecoilAlternationOk).toBe(true);
    expect(report.cadenceAudit!.checks.cannonGalleonAlternationOk).toBe(true);
  });

  it('rejects malformed OEL combat sample JSON', () => {
    expect(parseOelCombatSamples('not json').ok).toBe(false);
    expect(parseOelCombatSamples('{"format":"wrong","samples":[]}').ok).toBe(false);
  });

  it('runs standalone via CLI in human and --json modes with exit 0/1', () => {
    scratchDir = mkdtempSync(resolve(tmpdir(), 'oel272-compare-'));
    const nativePath = join(scratchDir, 'OEL272Combat.xsdat');
    const oelPath = join(scratchDir, 'oel-combat.json');
    const badPath = join(scratchDir, 'bad.xsdat');
    writeFileSync(nativePath, buildNativeCombatBuffer({ engaged: false }));
    writeFileSync(oelPath, JSON.stringify(buildOelCombatSamples({ seed: 272, seconds: 121, rules: FALLBACK_RULES })));
    writeFileSync(badPath, Buffer.alloc(100));

    const human = spawnSync(process.execPath, [SCRIPT, nativePath, oelPath], { encoding: 'utf8' });
    expect(human.status).toBe(0);
    expect(human.stdout).toContain('COMBAT-272 COMPARISON');
    expect(human.stdout).toContain('#272 OEL Cadence Audit');

    const json = spawnSync(process.execPath, [SCRIPT, '--json', nativePath, oelPath], { encoding: 'utf8' });
    expect(json.status).toBe(0);
    expect(JSON.parse(json.stdout).ok).toBe(true);

    const bad = spawnSync(process.execPath, [SCRIPT, badPath, oelPath], { encoding: 'utf8' });
    expect(bad.status).toBe(1);
  });
});
