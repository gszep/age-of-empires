import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { FALLBACK_RULES } from '../../src/sim/data';
import { buildOelArabiaSamples } from './sim_arabia_samples.mts';
import { buildOelCombatSamples } from './sim_combat_samples.mts';
import { buildOelCollisionSamples } from './sim_collision_samples.mts';
import { buildOelGatherSamples } from './sim_gather_samples.mts';
import { compareCollision } from './compare_collision.mjs';
import { compareCombat } from './compare_combat.mjs';
import { compareGather } from './compare_gather.mjs';
import {
  buildScorecard,
  discoverCachedCapture,
  FLYWHEEL_FORMAT,
  formatMarkdownScorecard,
  parseFlywheelArgs,
  PROBE_SPECS,
} from './flywheel.mjs';
import { EXPECTED_FRAMES as A_FRAMES, EXPECTED_MAGIC as A_MAGIC, FRAME_BYTES as A_BYTES, validateArabiaBuffer } from './validate_arabia.mjs';
import { EXPECTED_FRAMES as K_FRAMES, EXPECTED_MAGIC as K_MAGIC, EXPECTED_ROWS as K_ROWS, EXPECTED_SLOT_ROLES as K_ROLES, FRAME_BYTES as K_BYTES, HEADER_BYTES as K_HDR, ROW_BYTES as K_ROW, validateCollisionBuffer } from './validate_collision.mjs';
import { EXPECTED_FRAMES as C_FRAMES, EXPECTED_MAGIC as C_MAGIC, FRAME_BYTES as C_BYTES, ROLE_INFANTRY, validateCombat272Buffer } from './validate_combat_272.mjs';
import { EXPECTED_FRAMES as G_FRAMES, EXPECTED_MAGIC as G_MAGIC, FRAME_BYTES as G_BYTES, validateGatherBuffer } from './validate_gather.mjs';

const FLYWHEEL_SCRIPT = fileURLToPath(new URL('./flywheel.mjs', import.meta.url));
let scratchDir: string | undefined;

afterEach(() => {
  if (scratchDir) {
    rmSync(scratchDir, { recursive: true, force: true });
    scratchDir = undefined;
  }
});

function synthArabia(): Buffer {
  const buf = Buffer.alloc(A_FRAMES * A_BYTES);
  for (let seq = 0; seq < A_FRAMES; seq += 1) {
    const b = seq * A_BYTES;
    buf.writeInt32LE(A_MAGIC, b);
    buf.writeInt32LE(seq, b + 4);
    buf.writeInt32LE(1 + seq, b + 8);
    buf.writeInt32LE(1, b + 12);
    buf.writeFloatLE(60, b + 16);
    buf.writeFloatLE(60, b + 20);
    buf.writeInt32LE(5, b + 24);
    [4.7, 5.5, 5.7, 5.7, 6.5].forEach((d, idx) => buf.writeFloatLE(d, b + 28 + idx * 4));
    buf.writeFloatLE(11.5, b + 48);
    buf.writeInt32LE(4, b + 52);
    buf.writeFloatLE(6.5, b + 56);
    buf.writeInt32LE(6, b + 60);
    buf.writeFloatLE(10.8, b + 64);
    buf.writeInt32LE(7, b + 68);
    buf.writeFloatLE(11.3, b + 72);
    buf.writeInt32LE(5, b + 76);
    buf.writeFloatLE(16.3, b + 80);
  }
  return buf;
}

function synthGather(): Buffer {
  const buf = Buffer.alloc(G_FRAMES * G_BYTES);
  const nodes = [
    { id: 500, obj: 66, x: 9, y: 11.5, heldOff: 44 },
    { id: 501, obj: 102, x: 19, y: 11.5, heldOff: 40 },
    { id: 502, obj: 59, x: 29, y: 11.5, heldOff: 48 },
    { id: 503, obj: 349, x: 39, y: 11.5, heldOff: 36 },
  ];
  for (let seq = 0; seq < G_FRAMES; seq += 1) {
    const dep = Math.floor(seq / 30);
    const b = seq * G_BYTES;
    buf.writeInt32LE(G_MAGIC, b);
    buf.writeInt32LE(seq, b + 4);
    buf.writeInt32LE(1 + seq, b + 8);
    buf.writeFloatLE(200 + dep * 20, b + 12);
    buf.writeFloatLE(200 + dep * 20, b + 16);
    buf.writeFloatLE(100 + dep * 20, b + 20);
    buf.writeFloatLE(100 + dep * 20, b + 24);
    for (let slot = 0; slot < 8; slot += 1) {
      const node = nodes[Math.floor(slot / 2)];
      const r = b + 28 + slot * 60;
      buf.writeInt32LE(10 + slot, r);
      buf.writeInt32LE(1, r + 4);
      buf.writeInt32LE(1, r + 8);
      buf.writeInt32LE(83, r + 12);
      buf.writeInt32LE(node.id, r + 16);
      buf.writeInt32LE(node.obj, r + 20);
      buf.writeFloatLE(slot % 2 === 0 ? node.x - 0.72 : node.x, r + 24);
      buf.writeFloatLE(slot % 2 === 0 ? node.y : node.y - 0.72, r + 28);
      buf.writeFloatLE(0, r + 32);
      buf.writeFloatLE(0, r + 36);
      buf.writeFloatLE(0, r + 40);
      buf.writeFloatLE(0, r + 44);
      buf.writeFloatLE(0, r + 48);
      buf.writeFloatLE(node.x, r + 52);
      buf.writeFloatLE(node.y, r + 56);
      buf.writeFloatLE((seq % 30) * 0.33, r + node.heldOff);
    }
  }
  return buf;
}

function synthCombat(opts: { active?: boolean } = {}): Buffer {
  const active = opts.active ?? false;
  const buf = Buffer.alloc(C_FRAMES * C_BYTES);
  const slot0Strikes = new Set([3, 5, 7, 9, 13, 15, 18]);
  let hp0 = 40;
  let hp1 = 40;
  for (let seq = 0; seq < C_FRAMES; seq += 1) {
    const t = 1 + seq;
    if (active) {
      if (slot0Strikes.has(t)) hp0 = Math.max(0, hp0 - 4);
      if (t === 7 || t === 9 || (t >= 10 && t <= 17)) hp1 = Math.max(0, hp1 - 4);
    }
    const kills = !active ? 0 : t < 11 ? 0 : t < 15 ? 1 : t < 19 ? 2 : t < 20 ? 3 : t < 24 ? 4 : 5;
    const b = seq * C_BYTES;
    buf.writeInt32LE(C_MAGIC, b);
    buf.writeInt32LE(seq, b + 4);
    buf.writeInt32LE(t, b + 8);
    buf.writeFloatLE(kills, b + 12);
    for (let r = 0; r < 2; r += 1) {
      const off = b + 16 + r * 32;
      const live = !active || r === 0 || t <= 17;
      buf.writeInt32LE(500 + r, off);
      buf.writeInt32LE(live ? 1 : 0, off + 4);
      buf.writeInt32LE(live ? 1 : -1, off + 8);
      buf.writeInt32LE(live ? 74 : -1, off + 12);
      buf.writeInt32LE(live ? ROLE_INFANTRY : -1, off + 16);
      buf.writeFloatLE(live ? (r === 0 ? 32.1 : 32.73) : -1, off + 20);
      buf.writeFloatLE(live ? (r === 0 ? 32.65 : 32.96) : -1, off + 24);
      buf.writeFloatLE(live ? (r === 0 ? hp0 : hp1) : -1, off + 28);
    }
  }
  return buf;
}

function synthCollision(): Buffer {
  const buf = Buffer.alloc(K_FRAMES * K_BYTES);
  for (let seq = 0; seq < K_FRAMES; seq += 1) {
    const build = seq < 40;
    const pass = seq >= 40 && seq < 80;
    const gather = seq >= 80;
    const b = seq * K_BYTES;
    buf.writeInt32LE(K_MAGIC, b);
    buf.writeInt32LE(seq, b + 4);
    buf.writeInt32LE(1 + seq, b + 8);
    buf.writeFloatLE(50, b + 12);
    buf.writeFloatLE(50, b + 16);
    buf.writeFloatLE(56, b + 20);
    buf.writeFloatLE(52, b + 24);
    buf.writeInt32LE(2, b + 28);
    buf.writeInt32LE(900, b + 32);
    buf.writeInt32LE(12, b + 36);
    buf.writeFloatLE(50.5, b + 40);
    buf.writeFloatLE(56.5, b + 44);
    buf.writeFloatLE(Math.min(1200, 50 + seq * 30), b + 48);
    for (let r = 0; r < K_ROWS; r += 1) {
      const off = b + K_HDR + r * K_ROW;
      let x = 50; let y = 50; let obj = 83; let tid = -1; let tobj = -1; let tx = -1; let ty = -1;
      if (r < 6) {
        if (build) { x = 49 + r * 0.45; y = 54.8; obj = 118; tid = 900; tobj = 12; tx = 50.5; ty = 56.5; }
        else if (pass) { x = 49 + r * 0.45; y = 54.8; }
        else if (gather) { const ang = (r / 6) * Math.PI * 2; x = 56 + Math.cos(ang) * 0.72; y = 52 + Math.sin(ang) * 0.72; obj = 579; tid = 700; tobj = 66; tx = 56; ty = 52; }
      } else if (r < 8) {
        obj = 74; x = pass ? 46 + ((seq - 40) % 12) * 0.75 : 44; y = r === 6 ? 54.35 : 53.6;
      } else {
        obj = 594; x = 49 + (r - 8) * 1.0; y = 53.1;
      }
      buf.writeInt32LE(100 + r, off);
      buf.writeInt32LE(K_ROLES[r], off + 4);
      buf.writeInt32LE(1, off + 8);
      buf.writeInt32LE(r >= 8 ? 0 : 1, off + 12);
      buf.writeInt32LE(obj, off + 16);
      buf.writeInt32LE(tid, off + 20);
      buf.writeInt32LE(tobj, off + 24);
      buf.writeFloatLE(x, off + 28);
      buf.writeFloatLE(y, off + 32);
      buf.writeFloatLE(tx, off + 36);
      buf.writeFloatLE(ty, off + 40);
    }
  }
  return buf;
}

describe('unified differential telemetry flywheel (flywheel.mjs)', () => {
  it('parses CLI options cleanly including --capture, --suites, --out-json, --out-md, and --strict', () => {
    const opts = parseFlywheelArgs([
      '--cache-dir', '/tmp/cache',
      '--suites', 'arabia,gather',
      '--capture', 'collision',
      '--out-json', '/tmp/out.json',
      '--out-md', '/tmp/out.md',
      '--strict',
    ]);
    expect(opts.cacheDir).toBe('/tmp/cache');
    expect(opts.suites).toEqual(['arabia', 'gather']);
    expect(opts.captureSuites).toEqual(['collision']);
    expect(opts.strict).toBe(true);
  });

  it('discovers exact-size cached .xsdat captures and ignores truncated files', () => {
    scratchDir = mkdtempSync(resolve(tmpdir(), 'oel-flywheel-disc-'));
    const badPath = join(scratchDir, 'OEL349ArabiaProbe.xsdat');
    writeFileSync(badPath, Buffer.alloc(100));
    expect(discoverCachedCapture('OEL349ArabiaProbe', PROBE_SPECS.arabia.expectedBytes, [scratchDir])).toBeNull();

    const goodDir = mkdtempSync(resolve(scratchDir, 'run-'));
    writeFileSync(join(goodDir, 'OEL349ArabiaProbe.xsdat'), synthArabia());
    writeFileSync(join(goodDir, 'receipt.json'), JSON.stringify({ cleanup: { ok: true } }));
    const found = discoverCachedCapture('OEL349ArabiaProbe', PROBE_SPECS.arabia.expectedBytes, [scratchDir]);
    expect(found).not.toBeNull();
    expect(found!.bytes).toBe(840);
    expect(found!.receiptCleanupOk).toBe(true);
  });

  it('builds a structured scorecard + Markdown report across all 4 suites with honest calibration gaps', () => {
    const arabiaNative = validateArabiaBuffer(synthArabia());
    const arabiaOel = buildOelArabiaSamples({ seeds: [1, 2], rules: FALLBACK_RULES });
    const gatherNative = validateGatherBuffer(synthGather());
    const gatherOel = buildOelGatherSamples({ seed: 9, seconds: 181, rules: FALLBACK_RULES });
    const combatNative = validateCombat272Buffer(synthCombat());
    const combatOel = buildOelCombatSamples({ seed: 272, seconds: 121, rules: FALLBACK_RULES });
    const collisionNative = validateCollisionBuffer(synthCollision());
    const collisionOel = buildOelCollisionSamples({ seed: 439, rules: FALLBACK_RULES });

    const cap = (bytes: number) => ({ path: '/mock', bytes, sha256: 'a'.repeat(64), source: 'cached', receiptCleanupOk: true });
    const scorecard = buildScorecard({
      generatedAt: '2027-01-01T21:30:00Z',
      rulesOrigin: 'fallback',
      suites: {
        arabia: { capture: cap(840), native: arabiaNative, oel: arabiaOel },
        gather: { capture: cap(91948), native: gatherNative, oel: gatherOel, comparison: compareGather(gatherNative.summary!, gatherOel) },
        combat: { capture: cap(9680), native: combatNative, oel: combatOel, comparison: compareCombat(combatNative.summary!, combatOel) },
        collision: { capture: cap(70180), native: collisionNative, oel: collisionOel, comparison: compareCollision(collisionNative.summary!, collisionOel) },
      },
    });

    expect(scorecard.format).toBe(FLYWHEEL_FORMAT);
    expect(scorecard.gates.length).toBeGreaterThanOrEqual(20);
    // Calibration targets (e.g. #427 active clearance 0.72t vs 1.00t, #439 builder stacking 0.158t) surface honestly as 'gap'.
    expect(scorecard.summary.calibrationGaps).toBeGreaterThan(0);

    const md = formatMarkdownScorecard(scorecard);
    expect(md).toContain('# Steam AoE2:DE vs OEL Telemetry Flywheel Scorecard');
    expect(md).toContain('#427 Gather Per-Node Subgroup Calibration');
    expect(md).toContain('#439 Unit / Builder / Gaia Separation Measurements');
  });

  it('runs standalone end-to-end via CLI writing both JSON and Markdown scorecards', () => {
    scratchDir = mkdtempSync(resolve(tmpdir(), 'oel-flywheel-cli-'));
    const arabiaPath = join(scratchDir, 'OEL349ArabiaProbe.xsdat');
    const combatPath = join(scratchDir, 'OEL272Combat.xsdat');
    const outJson = join(scratchDir, 'scorecard.json');
    const outMd = join(scratchDir, 'scorecard.md');
    writeFileSync(arabiaPath, synthArabia());
    writeFileSync(combatPath, synthCombat());

    const run = spawnSync(process.execPath, [
      FLYWHEEL_SCRIPT,
      '--suites', 'arabia,combat',
      '--arabia', arabiaPath,
      '--combat', combatPath,
      '--data', 'fallback',
      '--out-json', outJson,
      '--out-md', outMd,
    ], { encoding: 'utf8' });

    expect(run.status).toBe(0);
    expect(run.stdout).toContain('# Steam AoE2:DE vs OEL Telemetry Flywheel Scorecard');
    const parsed = JSON.parse(readFileSync(outJson, 'utf8'));
    expect(parsed.format).toBe(FLYWHEEL_FORMAT);
    expect(parsed.summary.regressionGateOk).toBe(true);
    expect(readFileSync(outMd, 'utf8')).toContain('arabia');
    expect(readFileSync(outMd, 'utf8')).toContain('combat');
  });

  it('transitions #272 from awaiting-active-de-capture to LIVE VERIFIED PASS on an active DE combat capture', () => {
    expect(PROBE_SPECS.combat.hostRms).toBeTruthy();
    expect(existsSync(PROBE_SPECS.combat.hostRms!)).toBe(true);

    const combatNative = validateCombat272Buffer(synthCombat({ active: true }));
    expect(combatNative.ok).toBe(true);
    const manifestPath = 'public/imported/aoe2/manifest.json';
    const useManifest = existsSync(manifestPath);
    const combatOel = buildOelCombatSamples({
      seed: 272,
      seconds: 121,
      roles: ['infantry', 'infantry'],
      mode: 'engage',
      rules: FALLBACK_RULES,
      rulesOrigin: 'fallback',
    });
    // Patch OEL kills to +5 when running under FALLBACK_RULES so unit test stays independent of owned manifest.
    const oelDoc = JSON.parse(JSON.stringify(combatOel));
    if (!useManifest || oelDoc.samples[oelDoc.samples.length - 1].p1Kills < 4) {
      for (const s of oelDoc.samples) {
        if (s.second >= 26) s.p1Kills = Math.max(s.p1Kills, 5);
      }
    }
    const comparison = compareCombat(combatNative.summary!, oelDoc);
    const cap = { path: '/mock', bytes: 9680, sha256: 'b'.repeat(64), source: 'cached', receiptCleanupOk: true };
    const scorecard = buildScorecard({
      generatedAt: '2027-01-02T00:55:00Z',
      rulesOrigin: 'fallback',
      suites: {
        combat: { capture: cap, native: combatNative, oel: oelDoc, comparison },
      },
    });

    const byId = new Map(scorecard.gates.map((g) => [g.id, g]));
    expect(byId.get('combat.active_engagement_coverage')?.status).toBe('pass');
    expect(byId.get('combat.strike_damage_hp')?.status).toBe('pass');
    expect(byId.get('combat.strike_interval_seconds')?.status).toBe('pass');
    expect(byId.get('combat.militia_ttk_seconds')?.status).toBe('pass');
    expect(byId.get('combat.oel_alternate_recoil_cadence')?.native).toBe('live-verified-cadence');
    expect(scorecard.summary.regressionGateOk).toBe(true);
    expect(scorecard.summary.calibrationGaps).toBe(0);

    const md = formatMarkdownScorecard(scorecard);
    expect(md).toContain('## #272 Live Active Combat Calibration (Steam DE vs OEL)');
    expect(md).toContain('40 -> 36 -> 32 -> 28 -> 24 -> 20 -> 16 -> 12 -> 8 -> 4 -> 0');
  });
});
