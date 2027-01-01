import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CANONICAL_CAPTURE_SPECS, buildCaptureIndex } from './lib.mjs';
import {
  compareCaptureDirs,
  compareImages,
  decodePng,
  detectRegressions,
  encodePng,
  formatMarkdownReport,
} from './visual-compare.mjs';

function makeImage(width, height, fillRgba) {
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b, a = 255] = typeof fillRgba === 'function' ? fillRgba(x, y) : fillRgba;
      const idx = (y * width + x) * 4;
      rgba[idx] = r;
      rgba[idx + 1] = g;
      rgba[idx + 2] = b;
      rgba[idx + 3] = a;
    }
  }
  return { width, height, rgba };
}

function makeHealthyCapture(specId, width = 80, height = 60) {
  if (specId === '05-map-edge-shroud') {
    // Top half pure black #000000 void/shroud, bottom half green terrain
    return makeImage(width, height, (_x, y) => (y < height * 0.5 ? [0, 0, 0, 255] : [60, 110, 45, 255]));
  }
  if (specId === '04-forest-pond') {
    // Top/bottom HUD strips + green forest + blue water pond in the middle
    return makeImage(width, height, (x, y) => {
      if (y < height * 0.06 || y >= height * 0.80) return [120, 95, 60, 255];
      if (x >= width * 0.3 && x <= width * 0.7 && y >= height * 0.3 && y <= height * 0.65) {
        return [35, 85, 165, 255];
      }
      return [65, 115, 50, 255];
    });
  }
  // Standard battlefield + HUD strips
  return makeImage(width, height, (_x, y) => {
    if (y < height * 0.06 || y >= height * 0.80) return [120, 95, 60, 255];
    return [80, 120, 55, 255];
  });
}

function writeCaptureDir(dir, baseLabel, overrides = {}) {
  const captures = [];
  for (const spec of CANONICAL_CAPTURE_SPECS) {
    if (overrides[spec.id] === null) continue; // omit to test missing capture
    const img = overrides[spec.id] ?? makeHealthyCapture(spec.id);
    writeFileSync(join(dir, spec.file), encodePng(img.width, img.height, img.rgba));
    captures.push({ id: spec.id, file: spec.file, focus: spec.focus, tick: 0 });
  }
  const index = buildCaptureIndex({
    map: 'arabia',
    seed: 7,
    base: baseLabel,
    viewport: { width: 80, height: 60 },
    startedAt: '2027-01-01T00:00:00.000Z',
    captures,
  });
  writeFileSync(join(dir, 'capture-index.json'), JSON.stringify(index, null, 2));
}

describe('visual-compare PNG codec and comparator', () => {
  it('round-trips RGBA images bit-identically through pure-Node PNG encode/decode', () => {
    const original = makeImage(37, 29, (x, y) => [(x * 7) & 255, (y * 11) & 255, ((x + y) * 5) & 255, 255]);
    const decoded = decodePng(encodePng(original.width, original.height, original.rgba));
    expect(decoded.width).toBe(37);
    expect(decoded.height).toBe(29);
    expect(Buffer.from(decoded.rgba).equals(Buffer.from(original.rgba))).toBe(true);
  });

  it('computes exact MAE, RMSE, changedFraction and maxDelta on synthetic deltas', () => {
    const a = makeImage(10, 10, [100, 100, 100, 255]);
    const b = makeImage(10, 10, (x) => (x < 2 ? [110, 100, 100, 255] : [100, 100, 100, 255]));
    const diff = compareImages(a, b);
    expect(diff.dimensionsMatch).toBe(true);
    expect(diff.changedFraction).toBe(0.2); // 20 of 100 pixels shifted by 10 > threshold 4
    expect(diff.maxDelta).toBe(10);
    expect(diff.mae.r).toBeCloseTo(2, 3);
    expect(diff.mae.g).toBe(0);
    expect(diff.mae.rgb).toBeCloseTo(2 / 3, 2);
    expect(diff.rmse.r).toBeCloseTo(Math.sqrt(20), 2);
  });

  it('passes all 8 canonical views when baseline and candidate match', () => {
    const root = mkdtempSync(join(tmpdir(), 'visual-oracle-pass-'));
    const baseDir = mkdtempSync(join(root, 'base-'));
    const candDir = mkdtempSync(join(root, 'cand-'));
    try {
      writeCaptureDir(baseDir, 'batch-14');
      writeCaptureDir(candDir, 'batch-15');
      const report = compareCaptureDirs(baseDir, candDir);
      expect(report.ok).toBe(true);
      expect(report.summary).toEqual({ total: 8, passed: 8, failed: 0, missing: 0, regressions: 0 });
      const md = formatMarkdownReport(report);
      expect(md).toContain('Visual Oracle Comparison — **PASS**');
      expect(md).toContain('`01-opening-tc`');
      expect(md).toContain('`08-global-queue-idle`');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('flags black-frame collapse, HUD strip corruption, shroud bleed, water collapse, dimension mismatch and missing captures', () => {
    const root = mkdtempSync(join(tmpdir(), 'visual-oracle-fail-'));
    const baseDir = mkdtempSync(join(root, 'base-'));
    const candDir = mkdtempSync(join(root, 'cand-'));
    try {
      writeCaptureDir(baseDir, 'batch-14');
      writeCaptureDir(candDir, 'batch-15', {
        '01-opening-tc': makeImage(80, 60, [0, 0, 0, 255]), // black-frame-collapse + hud-strip-corruption
        '02-sloped-farms': makeImage(64, 48, [80, 120, 55, 255]), // dimension-mismatch
        '04-forest-pond': makeImage(80, 60, (_x, y) => (y < 4 || y >= 48 ? [120, 95, 60, 255] : [65, 115, 50, 255])), // water-channel-collapse
        '05-map-edge-shroud': makeImage(80, 60, (_x, y) => (y < 30 ? [18, 22, 28, 255] : [60, 110, 45, 255])), // shroud-non-black-bleed
        '06-tc-selection-panel': makeImage(80, 60, (_x, y) => (y >= 48 ? [240, 20, 20, 255] : (y < 4 ? [120, 95, 60, 255] : [80, 120, 55, 255]))), // hud-strip-corruption
        '08-global-queue-idle': null, // missing-capture
      });

      const report = compareCaptureDirs(baseDir, candDir);
      expect(report.ok).toBe(false);
      expect(report.summary.missing).toBe(1);
      expect(report.summary.failed).toBe(6);

      const codes = (id: string) => report.views.find(v => v.id === id)!.regressions.map(r => r.code);
      expect(codes('01-opening-tc')).toContain('black-frame-collapse');
      expect(codes('02-sloped-farms')).toEqual(['dimension-mismatch']);
      expect(codes('04-forest-pond')).toContain('water-channel-collapse');
      expect(codes('05-map-edge-shroud')).toContain('shroud-non-black-bleed');
      expect(codes('06-tc-selection-panel')).toContain('hud-strip-corruption');
      expect(codes('08-global-queue-idle')).toEqual(['missing-capture']);
      expect(codes('03-gold-camp')).toEqual([]);
      expect(codes('07-multi-select-villagers')).toEqual([]);

      const md = formatMarkdownReport(report);
      expect(md).toContain('Visual Oracle Comparison — **FAIL**');
      expect(md).toContain('`black-frame-collapse`');
      expect(md).toContain('`shroud-non-black-bleed`');
      expect(md).toContain('`water-channel-collapse`');
      expect(md).toContain('**MISSING**');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('respects configurable MAE and changed-fraction thresholds', () => {
    const a = makeImage(40, 40, [100, 100, 100, 255]);
    const b = makeImage(40, 40, [112, 112, 112, 255]); // MAE = 12, changed = 100%
    const diff = compareImages(a, b);
    expect(detectRegressions('03-gold-camp', diff, { maxMae: 20, maxChangedFraction: 0.35 }).map(r => r.code))
      .toContain('high-pixel-drift');
    expect(detectRegressions('03-gold-camp', diff, { maxMae: 20, maxChangedFraction: 1.0 }))
      .toEqual([]);
  });
});
