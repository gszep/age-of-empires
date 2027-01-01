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
