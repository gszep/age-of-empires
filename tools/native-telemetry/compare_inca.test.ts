import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { rulesFromManifest } from '../../src/sim/data';
import { buildFallbackIncaRules, buildOelIncaSamples } from './sim_inca_samples.mts';
import { compareInca, oelIncaMetrics, parseOelIncaSamples } from './compare_inca.mjs';
import {
  CHAMPI_SCOUT_OBJECT_ID,
  EXPECTED_FRAMES,
  EXPECTED_MAGIC,
  EXPECTED_TOTAL_BYTES,
  FRAME_BYTES,
  INCA_CIV_ID,
  INFANTRY_CLASS,
  TC_OBJECT_ID,
  validateIncaBuffer,
} from './validate_inca.mjs';

const SCRIPT = fileURLToPath(new URL('./compare_inca.mjs', import.meta.url));
const MANIFEST_PATH = resolve(fileURLToPath(new URL('../..', import.meta.url)), 'public/imported/aoe2/manifest.json');
let scratchDir: string | undefined;

afterEach(() => {
  if (scratchDir) {
    rmSync(scratchDir, { recursive: true, force: true });
    scratchDir = undefined;
  }
});

function buildSyntheticNativeInca(): Buffer {
  const buf = Buffer.alloc(EXPECTED_TOTAL_BYTES);
  for (let seq = 0; seq < EXPECTED_FRAMES; seq += 1) {
    let off = seq * FRAME_BYTES;
    const wInt = (v: number) => { buf.writeInt32LE(v, off); off += 4; };
    const wFlt = (v: number) => { buf.writeFloatLE(v, off); off += 4; };
    wInt(EXPECTED_MAGIC);
    wInt(seq);
    wInt(1 + seq);
    wInt(INCA_CIV_ID);
    wFlt(200);
    wFlt(200);
    wFlt(100);
    wFlt(200);
    wFlt(1);
    wFlt(4);
    wFlt(5);
    wFlt(10);
    wFlt(10);
    wInt(1);
    wInt(921);
    wInt(TC_OBJECT_ID);
    wFlt(28);
    wFlt(50);
    wFlt(2400);
    wInt(3);
    const vils = [
      [934, 83, 28.5, 45.5, 4.528],
      [935, 293, 22.5, 45.5, 7.106],
      [936, 83, 32.5, 45.5, 6.364],
      [-1, -1, -1, -1, -1],
    ];
    for (const [id, obj, x, y, d] of vils) {
      wInt(id); wInt(obj); wFlt(x); wFlt(y); wFlt(d);
    }
    wInt(1);
    wInt(1);
    wInt(927);
    wInt(1963);
    wInt(1);
    wFlt(25.69);
    wFlt(52.31);
    wFlt(3.267);
    wFlt(7);
    wFlt(0.7);
    wFlt(2);
    wInt(1);
    wInt(940);
    wInt(CHAMPI_SCOUT_OBJECT_ID);
    wInt(INFANTRY_CLASS);
    wFlt(26.5);
    wFlt(43.5);
    wFlt(6.671);
    wFlt(35);
    wFlt(35);
    wFlt(3);
    wFlt(3);
    wFlt(0);
    wFlt(2);
    wFlt(1);
    wFlt(5);
    wFlt(2);
  }
  return buf;
}

describe('inca-322 native DE vs OEL sim comparison', () => {
  it('measures the Dark Age Inca opening on OEL and emits flywheel-compatible regression & calibration gates', () => {
    const oel = buildOelIncaSamples({ seed: 1, rules: buildFallbackIncaRules(), rulesOrigin: 'fallback' });
    const parsed = parseOelIncaSamples(JSON.parse(JSON.stringify(oel)));
    expect(parsed.ok).toBe(true);

    const oelSummary = oelIncaMetrics(parsed.samples!);
    expect(oelSummary.initialResources).toEqual({ food: 200, wood: 200, gold: 100, stone: 200 });
    expect(oelSummary.population).toMatchObject({
      initialCurrent: 4,
      initialHeadroom: 1,
      initialPopCap: 5,
      tcPopSupport: 5,
      housePopSupport: 10,
      settlementPopSupport: 10,
    });
    expect(oelSummary.villagers.initialCount).toBe(3);
    expect(oelSummary.llama.observed).toBe(true);
    expect(oelSummary.llama.owner).toBe(1);
    expect([305, 1963]).toContain(oelSummary.llama.objectId);
    expect(oelSummary.scout.isChampiScout).toBe(true);

    const native = validateIncaBuffer(buildSyntheticNativeInca());
    expect(native.ok).toBe(true);
    const report = compareInca(native.summary!, parsed.samples!);
    expect(report.ok).toBe(true);
    expect(report.summary.regressionGateOk).toBe(true);
    expect(report.summary.regressionFailed).toBe(0);
    // Calibration targets explicitly surface real DE-vs-OEL gaps (Llama dist/LOS, Villager spawn dist).
    expect(report.summary.calibrationGaps).toBeGreaterThanOrEqual(2);
    for (const gate of report.gates) {
      expect(gate.suite).toBe('inca');
      expect(['regression-gate', 'calibration-target']).toContain(gate.tier);
      expect(['pass', 'gap', 'fail', 'missing']).toContain(gate.status);
    }
  });

  it.skipIf(!existsSync(MANIFEST_PATH))('passes all regression gates on OEL owned imported manifest rules', () => {
    const manifest = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'));
    const rules = rulesFromManifest(manifest);
    const oel = buildOelIncaSamples({ seed: 1, rules, rulesOrigin: 'imported' });
    const parsed = parseOelIncaSamples(oel);
    expect(parsed.ok).toBe(true);
    expect(oel.seedPanel.map((s) => s.llamaObjectId)).toEqual(expect.arrayContaining([305, 1963]));

    const native = validateIncaBuffer(buildSyntheticNativeInca());
    expect(native.ok).toBe(true);
    const report = compareInca(native.summary!, parsed.samples!);
    expect(report.summary.regressionGateOk).toBe(true);
    expect(report.metrics.scout.objectIdMatch).toBe(true);
    expect(report.metrics.population.housePopSupport.verdict).toBe('within-tolerance');
    expect(report.metrics.population.tcPopSupport.verdict).toBe('within-tolerance');
  });

  it('rejects malformed OEL inca JSON and runs standalone via CLI', () => {
    expect(parseOelIncaSamples('bad').ok).toBe(false);
    expect(parseOelIncaSamples('{"format":"wrong","samples":[]}').ok).toBe(false);

    scratchDir = mkdtempSync(resolve(tmpdir(), 'oel322-compare-'));
    const nativePath = join(scratchDir, 'OEL322Inca.xsdat');
    const oelPath = join(scratchDir, 'oel-inca.json');
    writeFileSync(nativePath, buildSyntheticNativeInca());
    writeFileSync(
      oelPath,
      JSON.stringify(buildOelIncaSamples({ seed: 1, rules: buildFallbackIncaRules(), rulesOrigin: 'fallback' })),
    );

    const human = spawnSync(process.execPath, [SCRIPT, nativePath, oelPath], { encoding: 'utf8' });
    expect(human.status).toBe(0);
    expect(human.stdout).toContain('INCA-322 COMPARISON');

    const json = spawnSync(process.execPath, [SCRIPT, '--json', nativePath, oelPath], { encoding: 'utf8' });
    expect(json.status).toBe(0);
    const parsed = JSON.parse(json.stdout);
    expect(parsed.ok).toBe(true);
    expect(parsed.summary.regressionGateOk).toBe(true);

    // --strict exits 1 when open calibration-target gaps remain
    const strict = spawnSync(process.execPath, [SCRIPT, '--strict', nativePath, oelPath], { encoding: 'utf8' });
    expect(strict.status).toBe(1);
  });
});
