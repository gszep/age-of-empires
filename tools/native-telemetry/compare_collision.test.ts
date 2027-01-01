import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { FALLBACK_RULES } from '../../src/sim/data';
import { buildOelCollisionSamples } from './sim_collision_samples.mts';
import { compareCollision, oelCollisionMetrics, parseOelCollisionSamples } from './compare_collision.mjs';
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

const SCRIPT = fileURLToPath(new URL('./compare_collision.mjs', import.meta.url));
let scratchDir: string | undefined;

afterEach(() => {
  if (scratchDir) {
    rmSync(scratchDir, { recursive: true, force: true });
    scratchDir = undefined;
  }
});

function buildSyntheticNativeCollision(): Buffer {
  const buf = Buffer.alloc(EXPECTED_TOTAL_BYTES);
  for (let seq = 0; seq < EXPECTED_FRAMES; seq += 1) {
    const build = seq < 40;
    const pass = seq >= 40 && seq < 80;
    const gather = seq >= 80;
    const base = seq * FRAME_BYTES;
    buf.writeInt32LE(EXPECTED_MAGIC, base);
    buf.writeInt32LE(seq, base + 4);
    buf.writeInt32LE(seq + 1, base + 8);
    buf.writeFloatLE(50, base + 12);
    buf.writeFloatLE(50, base + 16);
    buf.writeFloatLE(56, base + 20);
    buf.writeFloatLE(52, base + 24);
    buf.writeInt32LE(2, base + 28);
    buf.writeInt32LE(900, base + 32);
    buf.writeInt32LE(12, base + 36);
    buf.writeFloatLE(50.5, base + 40);
    buf.writeFloatLE(56.5, base + 44);
    buf.writeFloatLE(Math.min(1200, 50 + seq * 30), base + 48);
    for (let r = 0; r < EXPECTED_ROWS; r += 1) {
      const rOff = base + HEADER_BYTES + r * ROW_BYTES;
      let x = 50;
      let y = 50;
      let obj = 83;
      let tid = -1;
      let tobj = -1;
      let tx = -1;
      let ty = -1;
      if (r < 6) {
        if (build) {
          x = 49.0 + r * 0.45;
          y = 54.8;
          obj = 118;
          tid = 900;
          tobj = 12;
          tx = 50.5;
          ty = 56.5;
        } else if (pass) {
          x = 49.0 + r * 0.45;
          y = 54.8;
        } else if (gather) {
          const ang = (r / 6) * Math.PI * 2;
          x = 56 + Math.cos(ang) * 0.72;
          y = 52 + Math.sin(ang) * 0.72;
          obj = 579;
          tid = 700;
          tobj = 66;
          tx = 56;
          ty = 52;
        }
      } else if (r < 8) {
        obj = 74;
        x = pass ? 46.0 + ((seq - 40) % 12) * 0.75 : 44.0;
        y = r === 6 ? 54.35 : 53.6;
      } else {
        obj = 594;
        x = 49.0 + (r - 8) * 1.0;
        y = 53.1;
      }
      buf.writeInt32LE(100 + r, rOff);
      buf.writeInt32LE(EXPECTED_SLOT_ROLES[r], rOff + 4);
      buf.writeInt32LE(1, rOff + 8);
      buf.writeInt32LE(r >= 8 ? 0 : 1, rOff + 12);
      buf.writeInt32LE(obj, rOff + 16);
      buf.writeInt32LE(tid, rOff + 20);
      buf.writeInt32LE(tobj, rOff + 24);
      buf.writeFloatLE(x, rOff + 28);
      buf.writeFloatLE(y, rOff + 32);
      buf.writeFloatLE(tx, rOff + 36);
      buf.writeFloatLE(ty, rOff + 40);
    }
  }
  return buf;
}

describe('collision-439 canary vs OEL sim comparison', () => {
  it('measures all three #439 regimes on the real OEL simulation and compares cleanly against native DE', () => {
    const oel = buildOelCollisionSamples({ seed: 439, rules: FALLBACK_RULES });
    const parsed = parseOelCollisionSamples(JSON.parse(JSON.stringify(oel)));
    expect(parsed.ok).toBe(true);

    const oelMetrics = oelCollisionMetrics(parsed.samples!);
    expect(oelMetrics.foundation.observed).toBe(true);
    expect(oelMetrics.foundation.maxConcurrentBuilders).toBeGreaterThanOrEqual(4);
    expect(oelMetrics.regimes.buildersSameFoundationStationary.count).toBeGreaterThan(0);
    expect(oelMetrics.regimes.moverVsStationaryVillagerClose.count).toBeGreaterThan(0);
    expect(oelMetrics.regimes.moverVsSheepClose.count).toBeGreaterThan(0);
    expect(oelMetrics.regimes.sameResourcePileStationary.count).toBeGreaterThan(0);

    const native = validateCollisionBuffer(buildSyntheticNativeCollision());
    expect(native.ok).toBe(true);
    const report = compareCollision(native.summary!, parsed.samples!);
    expect(report.ok).toBe(true);
    for (const metric of Object.values(report.metrics)) {
      expect(['within-tolerance', 'delta']).toContain(metric.verdict);
    }
  });

  it('rejects malformed OEL collision JSON and runs standalone via CLI', () => {
    expect(parseOelCollisionSamples('bad').ok).toBe(false);
    expect(parseOelCollisionSamples('{"format":"wrong","samples":[]}').ok).toBe(false);

    scratchDir = mkdtempSync(resolve(tmpdir(), 'oel439-compare-'));
    const nativePath = join(scratchDir, 'OEL439CollisionProbe.xsdat');
    const oelPath = join(scratchDir, 'oel-collision.json');
    writeFileSync(nativePath, buildSyntheticNativeCollision());
    writeFileSync(oelPath, JSON.stringify(buildOelCollisionSamples({ seed: 439, rules: FALLBACK_RULES })));

    const human = spawnSync(process.execPath, [SCRIPT, nativePath, oelPath], { encoding: 'utf8' });
    expect(human.status).toBe(0);
    expect(human.stdout).toContain('COLLISION-439 COMPARISON');

    const json = spawnSync(process.execPath, [SCRIPT, '--json', nativePath, oelPath], { encoding: 'utf8' });
    expect(json.status).toBe(0);
    expect(JSON.parse(json.stdout).ok).toBe(true);
  });
});
