#!/usr/bin/env node
/**
 * Deterministic Visual Oracle PNG Baseline Comparator & Regression Detector.
 *
 * Compares two `capture-index.json` directories (e.g. Batch N vs Batch N-1)
 * across all 8 canonical visual-oracle PNGs using pure Node PNG decoding
 * (`node:zlib`, zero external dependencies), computes per-channel MAE / RMSE /
 * changed-pixel-fraction, and flags concrete visual regressions:
 *   - dimension-mismatch
 *   - black-frame-collapse
 *   - hud-strip-corruption
 *   - shroud-non-black-bleed (#000000 off-map void / unexplored shroud)
 *   - water-channel-collapse
 *   - high-pixel-drift
 *
 * CLI:
 *   node tools/playtest-sweep/visual-compare.mjs \
 *     --baseline <dirA> --candidate <dirB> \
 *     [--json <path>] [--md <path>] [--max-mae 20] [--max-changed 0.35]
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync, inflateSync } from 'node:zlib';
import { CANONICAL_CAPTURE_SPECS, readCliArg } from './lib.mjs';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// Precomputed IEEE 802.3 CRC32 table for pure-Node PNG encoding.
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let c = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) c = CRC_TABLE[(c ^ buffer[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/**
 * Pure-Node deterministic PNG decoder supporting 8-bit non-interlaced color
 * types 0 (gray), 2 (RGB), 3 (indexed palette), 4 (gray+alpha), and 6 (RGBA).
 * @param {Buffer | Uint8Array} input
 * @returns {{ width: number, height: number, rgba: Uint8Array }}
 */
export function decodePng(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error('Invalid PNG signature');
  }
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let palette = null;
  let trns = null;
  const idatChunks = [];

  while (offset + 12 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString('ascii');
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buf.length) throw new Error(`Truncated PNG chunk ${type}`);
    const data = buf.subarray(dataStart, dataEnd);
    offset = dataEnd + 4;

    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      const compression = data[10];
      const filter = data[11];
      interlace = data[12];
      if (compression !== 0 || filter !== 0) throw new Error(`Unsupported PNG compression/filter (${compression}/${filter})`);
      if (bitDepth !== 8) throw new Error(`Unsupported PNG bit depth: ${bitDepth}`);
      if (interlace !== 0) throw new Error('Interlaced PNGs are not supported');
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idatChunks.push(data);
    } else if (type === 'IEND') {
      break;
    }
  }

  if (width <= 0 || height <= 0 || idatChunks.length === 0) {
    throw new Error('PNG missing IHDR or IDAT data');
  }

  const bytesPerPixel = ({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 })[colorType];
  if (!bytesPerPixel) throw new Error(`Unsupported PNG color type: ${colorType}`);

  const stride = width * bytesPerPixel;
  const inflated = inflateSync(Buffer.concat(idatChunks));
  const expectedBytes = (stride + 1) * height;
  if (inflated.length < expectedBytes) {
    throw new Error(`PNG IDAT too short: got ${inflated.length}, expected ${expectedBytes}`);
  }

  const raw = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    const filterType = inflated[y * (stride + 1)];
    const srcRow = y * (stride + 1) + 1;
    const dstRow = y * stride;
    const prevRow = (y - 1) * stride;
    for (let x = 0; x < stride; x++) {
      const filt = inflated[srcRow + x];
      const a = x >= bytesPerPixel ? raw[dstRow + x - bytesPerPixel] : 0;
      const b = y > 0 ? raw[prevRow + x] : 0;
      const c = (x >= bytesPerPixel && y > 0) ? raw[prevRow + x - bytesPerPixel] : 0;
      let val;
      if (filterType === 0) val = filt;
      else if (filterType === 1) val = (filt + a) & 0xff;
      else if (filterType === 2) val = (filt + b) & 0xff;
      else if (filterType === 3) val = (filt + ((a + b) >>> 1)) & 0xff;
      else if (filterType === 4) val = (filt + paethPredictor(a, b, c)) & 0xff;
      else throw new Error(`Unsupported PNG filter type: ${filterType}`);
      raw[dstRow + x] = val;
    }
  }

  const rgba = new Uint8Array(width * height * 4);
  if (colorType === 6) {
    rgba.set(raw);
  } else if (colorType === 2) {
    for (let i = 0, j = 0; i < raw.length; i += 3, j += 4) {
      rgba[j] = raw[i];
      rgba[j + 1] = raw[i + 1];
      rgba[j + 2] = raw[i + 2];
      rgba[j + 3] = 255;
    }
  } else if (colorType === 0) {
    for (let i = 0, j = 0; i < raw.length; i++, j += 4) {
      rgba[j] = rgba[j + 1] = rgba[j + 2] = raw[i];
      rgba[j + 3] = 255;
    }
  } else if (colorType === 4) {
    for (let i = 0, j = 0; i < raw.length; i += 2, j += 4) {
      rgba[j] = rgba[j + 1] = rgba[j + 2] = raw[i];
      rgba[j + 3] = raw[i + 1];
    }
  } else if (colorType === 3) {
    if (!palette) throw new Error('Indexed PNG missing PLTE chunk');
    for (let i = 0, j = 0; i < raw.length; i++, j += 4) {
      const idx = raw[i];
      rgba[j] = palette[idx * 3] ?? 0;
      rgba[j + 1] = palette[idx * 3 + 1] ?? 0;
      rgba[j + 2] = palette[idx * 3 + 2] ?? 0;
      rgba[j + 3] = trns && idx < trns.length ? trns[idx] : 255;
    }
  }

  return { width, height, rgba };
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

/**
 * Pure-Node RGBA PNG encoder (color type 6, filter 0). Useful for tests and
 * synthetic fixtures with zero external dependencies.
 * @param {number} width
 * @param {number} height
 * @param {Uint8Array | Buffer} rgba
 * @returns {Buffer}
 */
export function encodePng(width, height, rgba) {
  if (width <= 0 || height <= 0) throw new Error('Invalid PNG dimensions');
  if (rgba.length !== width * height * 4) throw new Error('RGBA buffer length mismatch');
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // None filter
    raw.set(rgba.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  }
  const idat = deflateSync(raw);
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function regionStats(image, x0, y0, x1, y1) {
  const { width, height, rgba } = image;
  const rx0 = Math.max(0, Math.min(width, Math.floor(x0)));
  const ry0 = Math.max(0, Math.min(height, Math.floor(y0)));
  const rx1 = Math.max(rx0, Math.min(width, Math.floor(x1)));
  const ry1 = Math.max(ry0, Math.min(height, Math.floor(y1)));
  const count = (rx1 - rx0) * (ry1 - ry0);
  if (count === 0) {
    return { meanRgb: [0, 0, 0], lumaMean: 0, darkFraction: 1, waterBlueFraction: 0 };
  }
  let sumR = 0, sumG = 0, sumB = 0, dark = 0, waterBlue = 0;
  for (let y = ry0; y < ry1; y++) {
    let idx = (y * width + rx0) * 4;
    for (let x = rx0; x < rx1; x++, idx += 4) {
      const r = rgba[idx], g = rgba[idx + 1], b = rgba[idx + 2];
      sumR += r; sumG += g; sumB += b;
      if (r <= 3 && g <= 3 && b <= 3) dark++;
      if (b > r + 10 && b > 40 && b >= g - 5) waterBlue++;
    }
  }
  const meanR = sumR / count;
  const meanG = sumG / count;
  const meanB = sumB / count;
  const lumaMean = 0.2126 * meanR + 0.7152 * meanG + 0.0722 * meanB;
  return {
    meanRgb: [round3(meanR), round3(meanG), round3(meanB)],
    lumaMean: round3(lumaMean),
    darkFraction: round4(dark / count),
    waterBlueFraction: round4(waterBlue / count),
  };
}

function regionMae(a, b, x0, y0, x1, y1) {
  const { width, height } = a;
  const rx0 = Math.max(0, Math.min(width, Math.floor(x0)));
  const ry0 = Math.max(0, Math.min(height, Math.floor(y0)));
  const rx1 = Math.max(rx0, Math.min(width, Math.floor(x1)));
  const ry1 = Math.max(ry0, Math.min(height, Math.floor(y1)));
  const count = (rx1 - rx0) * (ry1 - ry0);
  if (count === 0) return 0;
  let sum = 0;
  for (let y = ry0; y < ry1; y++) {
    let idx = (y * width + rx0) * 4;
    for (let x = rx0; x < rx1; x++, idx += 4) {
      sum += Math.abs(a.rgba[idx] - b.rgba[idx])
        + Math.abs(a.rgba[idx + 1] - b.rgba[idx + 1])
        + Math.abs(a.rgba[idx + 2] - b.rgba[idx + 2]);
    }
  }
  return round3(sum / (count * 3));
}

const round3 = n => Math.round(n * 1000) / 1000;
const round4 = n => Math.round(n * 10000) / 10000;

export const DEFAULT_THRESHOLDS = {
  pixelThreshold: 4,
  maxMae: 20,
  maxChangedFraction: 0.35,
  shroudTolerance: 3,
  hudMaxMae: 35,
};

/**
 * Compare two decoded RGBA images and compute per-channel MAE, RMSE, changed
 * pixel fraction, and region health summaries.
 */
export function compareImages(baseline, candidate, options = {}) {
  const pixelThreshold = options.pixelThreshold ?? DEFAULT_THRESHOLDS.pixelThreshold;
  const baselineHealth = summarizeImageHealth(baseline);
  const candidateHealth = summarizeImageHealth(candidate);

  if (baseline.width !== candidate.width || baseline.height !== candidate.height) {
    return {
      dimensionsMatch: false,
      baselineSize: [baseline.width, baseline.height],
      candidateSize: [candidate.width, candidate.height],
      mae: null,
      rmse: null,
      changedFraction: 1,
      maxDelta: 255,
      hudTopMae: null,
      hudBottomMae: null,
      baselineHealth,
      candidateHealth,
    };
  }

  const totalPixels = baseline.width * baseline.height;
  const a = baseline.rgba;
  const b = candidate.rgba;
  let absR = 0, absG = 0, absB = 0, absA = 0;
  let sqR = 0, sqG = 0, sqB = 0, sqA = 0;
  let changed = 0;
  let maxDelta = 0;

  for (let i = 0; i < a.length; i += 4) {
    const dr = Math.abs(a[i] - b[i]);
    const dg = Math.abs(a[i + 1] - b[i + 1]);
    const db = Math.abs(a[i + 2] - b[i + 2]);
    const da = Math.abs(a[i + 3] - b[i + 3]);
    absR += dr; absG += dg; absB += db; absA += da;
    sqR += dr * dr; sqG += dg * dg; sqB += db * db; sqA += da * da;
    const peak = dr >= dg ? (dr >= db ? dr : db) : (dg >= db ? dg : db);
    if (peak > pixelThreshold) changed++;
    if (peak > maxDelta) maxDelta = peak;
  }

  const rgbMae = (absR + absG + absB) / (totalPixels * 3);
  const rgbRmse = Math.sqrt((sqR + sqG + sqB) / (totalPixels * 3));
  const topH = Math.max(1, Math.round(baseline.height * 0.06));
  const botY = Math.max(0, Math.round(baseline.height * 0.80));

  return {
    dimensionsMatch: true,
    baselineSize: [baseline.width, baseline.height],
    candidateSize: [candidate.width, candidate.height],
    mae: {
      rgb: round3(rgbMae),
      r: round3(absR / totalPixels),
      g: round3(absG / totalPixels),
      b: round3(absB / totalPixels),
      a: round3(absA / totalPixels),
    },
    rmse: {
      rgb: round3(rgbRmse),
      r: round3(Math.sqrt(sqR / totalPixels)),
      g: round3(Math.sqrt(sqG / totalPixels)),
      b: round3(Math.sqrt(sqB / totalPixels)),
      a: round3(Math.sqrt(sqA / totalPixels)),
    },
    changedFraction: round4(changed / totalPixels),
    maxDelta,
    hudTopMae: regionMae(baseline, candidate, 0, 0, baseline.width, topH),
    hudBottomMae: regionMae(baseline, candidate, 0, botY, baseline.width, baseline.height),
    baselineHealth,
    candidateHealth,
  };
}

export function summarizeImageHealth(image) {
  const { width, height } = image;
  const full = regionStats(image, 0, 0, width, height);
  const hudTop = regionStats(image, 0, 0, width, Math.max(1, Math.round(height * 0.06)));
  const hudBottom = regionStats(image, 0, Math.round(height * 0.80), width, height);
  // Top-center off-map void probe band matching browser-sweep.mjs (#403)
  const voidBand = regionStats(
    image,
    Math.round(width * 0.45),
    Math.round(height * 0.07),
    Math.round(width * 0.55),
    Math.round(height * 0.12),
  );
  return { full, hudTop, hudBottom, voidBand };
}

const FULL_HUD_VIEWS = new Set([
  '01-opening-tc', '02-sloped-farms', '03-gold-camp', '04-forest-pond',
  '06-tc-selection-panel', '07-multi-select-villagers',
]);
const HUD_FOCUS_VIEWS = new Set([
  '06-tc-selection-panel', '07-multi-select-villagers', '08-global-queue-idle',
]);

/**
 * Evaluate deterministic regression rules for one canonical view.
 */
export function detectRegressions(specId, diff, options = {}) {
  const thresholds = { ...DEFAULT_THRESHOLDS, ...options };
  const regressions = [];

  if (!diff.dimensionsMatch) {
    regressions.push({
      code: 'dimension-mismatch',
      detail: `baseline ${diff.baselineSize.join('x')} vs candidate ${diff.candidateSize.join('x')}`,
    });
    return regressions;
  }

  const baseFull = diff.baselineHealth.full;
  const candFull = diff.candidateHealth.full;

  // 1. Black-frame collapse (rendered battlefield/canvas went black).
  if (baseFull.lumaMean >= 12 && (candFull.lumaMean < 4 || candFull.darkFraction > 0.98)) {
    regressions.push({
      code: 'black-frame-collapse',
      detail: `luma ${baseFull.lumaMean} -> ${candFull.lumaMean}, darkFraction ${(candFull.darkFraction * 100).toFixed(1)}%`,
    });
  }

  // 2. HUD strip corruption (top/bottom HUD collapsed to black or spiked on HUD-focused captures).
  if (FULL_HUD_VIEWS.has(specId)) {
    const baseTop = diff.baselineHealth.hudTop;
    const candTop = diff.candidateHealth.hudTop;
    const baseBot = diff.baselineHealth.hudBottom;
    const candBot = diff.candidateHealth.hudBottom;
    if (baseTop.lumaMean >= 12 && candTop.lumaMean < 4) {
      regressions.push({
        code: 'hud-strip-corruption',
        detail: `top HUD strip collapsed: luma ${baseTop.lumaMean} -> ${candTop.lumaMean}`,
      });
    } else if (baseBot.lumaMean >= 12 && candBot.lumaMean < 4) {
      regressions.push({
        code: 'hud-strip-corruption',
        detail: `bottom HUD strip collapsed: luma ${baseBot.lumaMean} -> ${candBot.lumaMean}`,
      });
    }
  }
  if (HUD_FOCUS_VIEWS.has(specId)) {
    const stripMae = specId === '08-global-queue-idle' ? diff.mae.rgb : diff.hudBottomMae;
    if (stripMae > thresholds.hudMaxMae) {
      regressions.push({
        code: 'hud-strip-corruption',
        detail: `HUD region MAE ${stripMae} > ${thresholds.hudMaxMae}`,
      });
    }
  }

  // 3. Shroud / off-map void non-black bleed (#403).
  if (specId === '05-map-edge-shroud') {
    const [r, g, b] = diff.candidateHealth.voidBand.meanRgb;
    const maxCh = Math.max(r, g, b);
    if (maxCh > thresholds.shroudTolerance) {
      regressions.push({
        code: 'shroud-non-black-bleed',
        detail: `void band sRGB [${r}, ${g}, ${b}] exceeds #000000 tolerance ${thresholds.shroudTolerance}`,
      });
    }
  }

  // 4. Water-channel collapse on pond capture (#401).
  if (specId === '04-forest-pond') {
    const baseWater = baseFull.waterBlueFraction;
    const candWater = candFull.waterBlueFraction;
    if (baseWater >= 0.01 && (candWater < 0.002 || candWater < baseWater * 0.4)) {
      regressions.push({
        code: 'water-channel-collapse',
        detail: `blue water pixel share ${(baseWater * 100).toFixed(2)}% -> ${(candWater * 100).toFixed(2)}%`,
      });
    }
  }

  // 5. General high pixel drift.
  if (diff.mae.rgb > thresholds.maxMae || diff.changedFraction > thresholds.maxChangedFraction) {
    regressions.push({
      code: 'high-pixel-drift',
      detail: `RGB MAE ${diff.mae.rgb} (limit ${thresholds.maxMae}), changed ${(diff.changedFraction * 100).toFixed(2)}% (limit ${(thresholds.maxChangedFraction * 100).toFixed(1)}%)`,
    });
  }

  return regressions;
}

/**
 * Compare two `capture-index.json` directories across all 8 canonical views.
 */
export function compareCaptureDirs(baselineDir, candidateDir, options = {}) {
  const baseRoot = resolve(baselineDir);
  const candRoot = resolve(candidateDir);
  const baseIndexPath = resolve(baseRoot, 'capture-index.json');
  const candIndexPath = resolve(candRoot, 'capture-index.json');
  if (!existsSync(baseIndexPath)) throw new Error(`Missing baseline capture-index.json: ${baseIndexPath}`);
  if (!existsSync(candIndexPath)) throw new Error(`Missing candidate capture-index.json: ${candIndexPath}`);

  const baseIndex = JSON.parse(readFileSync(baseIndexPath, 'utf8'));
  const candIndex = JSON.parse(readFileSync(candIndexPath, 'utf8'));
  const baseById = new Map((baseIndex.captures ?? []).map(c => [c.id, c]));
  const candById = new Map((candIndex.captures ?? []).map(c => [c.id, c]));

  const specs = options.specs ?? CANONICAL_CAPTURE_SPECS;
  const views = [];
  let passed = 0;
  let failed = 0;
  let missing = 0;
  let totalRegressions = 0;

  for (const spec of specs) {
    const baseEntry = baseById.get(spec.id);
    const candEntry = candById.get(spec.id);
    const baseFile = baseEntry ? resolve(baseRoot, baseEntry.file) : null;
    const candFile = candEntry ? resolve(candRoot, candEntry.file) : null;

    if (!baseFile || !existsSync(baseFile) || !candFile || !existsSync(candFile)) {
      missing++;
      failed++;
      totalRegressions++;
      views.push({
        id: spec.id,
        file: spec.file,
        status: 'missing',
        diff: null,
        regressions: [{
          code: 'missing-capture',
          detail: `baseline=${Boolean(baseFile && existsSync(baseFile))}, candidate=${Boolean(candFile && existsSync(candFile))}`,
        }],
      });
      continue;
    }

    const baseImg = decodePng(readFileSync(baseFile));
    const candImg = decodePng(readFileSync(candFile));
    const diff = compareImages(baseImg, candImg, options);
    const regressions = detectRegressions(spec.id, diff, options);
    const status = regressions.length === 0 ? 'pass' : 'fail';
    if (status === 'pass') passed++;
    else failed++;
    totalRegressions += regressions.length;

    views.push({
      id: spec.id,
      file: spec.file,
      status,
      diff,
      regressions,
    });
  }

  return {
    schemaVersion: 1,
    kind: 'visual-oracle-comparison',
    baselineDir: baseRoot,
    candidateDir: candRoot,
    baselineMeta: {
      base: baseIndex.base ?? 'unknown',
      map: baseIndex.map ?? 'unknown',
      seed: baseIndex.seed ?? null,
      startedAt: baseIndex.startedAt ?? null,
    },
    candidateMeta: {
      base: candIndex.base ?? 'unknown',
      map: candIndex.map ?? 'unknown',
      seed: candIndex.seed ?? null,
      startedAt: candIndex.startedAt ?? null,
    },
    ok: failed === 0,
    summary: {
      total: specs.length,
      passed,
      failed,
      missing,
      regressions: totalRegressions,
    },
    views,
  };
}

/**
 * Render a GitHub-flavored Markdown visual diff table suitable for PR / batch gates.
 */
export function formatMarkdownReport(report) {
  const lines = [];
  const badge = report.ok ? 'PASS' : 'FAIL';
  lines.push(`## Visual Oracle Comparison — **${badge}**`);
  lines.push('');
  lines.push(`- **Baseline:** \`${report.baselineMeta.base}\` (map \`${report.baselineMeta.map}\`, seed \`${report.baselineMeta.seed}\`)`);
  lines.push(`- **Candidate:** \`${report.candidateMeta.base}\` (map \`${report.candidateMeta.map}\`, seed \`${report.candidateMeta.seed}\`)`);
  lines.push(`- **Summary:** ${report.summary.passed}/${report.summary.total} passed, ${report.summary.failed} failed (${report.summary.missing} missing, ${report.summary.regressions} finding(s))`);
  lines.push('');
  lines.push('| View | Dimensions | RGB MAE | RGB RMSE | Changed % | Max Δ | Status | Findings |');
  lines.push('| --- | --- | ---: | ---: | ---: | ---: | --- | --- |');

  for (const view of report.views) {
    if (!view.diff) {
      lines.push(`| \`${view.id}\` | — | — | — | — | — | **MISSING** | ${view.regressions.map(r => `\`${r.code}\`: ${r.detail}`).join('; ')} |`);
      continue;
    }
    const dims = view.diff.dimensionsMatch
      ? `${view.diff.candidateSize[0]}x${view.diff.candidateSize[1]}`
      : `${view.diff.baselineSize.join('x')} -> ${view.diff.candidateSize.join('x')}`;
    const mae = view.diff.mae ? view.diff.mae.rgb.toFixed(2) : '—';
    const rmse = view.diff.rmse ? view.diff.rmse.rgb.toFixed(2) : '—';
    const changed = `${(view.diff.changedFraction * 100).toFixed(2)}%`;
    const maxDelta = String(view.diff.maxDelta);
    const status = view.status === 'pass' ? 'PASS' : '**FAIL**';
    const findings = view.regressions.length
      ? view.regressions.map(r => `\`${r.code}\`: ${r.detail}`).join('; ')
      : '—';
    lines.push(`| \`${view.id}\` | ${dims} | ${mae} | ${rmse} | ${changed} | ${maxDelta} | ${status} | ${findings} |`);
  }

  return lines.join('\n');
}

function runCli(argv) {
  const baseline = readCliArg(argv, 'baseline');
  const candidate = readCliArg(argv, 'candidate');
  if (!baseline || !candidate) {
    console.error('Usage: node tools/playtest-sweep/visual-compare.mjs --baseline <dir> --candidate <dir> [--json <path>] [--md <path>] [--max-mae <n>] [--max-changed <0..1>]');
    process.exitCode = 2;
    return;
  }
  const maxMaeArg = readCliArg(argv, 'max-mae');
  const maxChangedArg = readCliArg(argv, 'max-changed');
  const options = {
    ...(maxMaeArg !== undefined ? { maxMae: Number(maxMaeArg) } : {}),
    ...(maxChangedArg !== undefined ? { maxChangedFraction: Number(maxChangedArg) } : {}),
  };
  const report = compareCaptureDirs(baseline, candidate, options);
  const md = formatMarkdownReport(report);
  const jsonOut = readCliArg(argv, 'json');
  const mdOut = readCliArg(argv, 'md');
  if (jsonOut) {
    mkdirSync(dirname(resolve(jsonOut)), { recursive: true });
    writeFileSync(resolve(jsonOut), JSON.stringify(report, null, 2) + '\n');
  }
  if (mdOut) {
    mkdirSync(dirname(resolve(mdOut)), { recursive: true });
    writeFileSync(resolve(mdOut), md + '\n');
  }
  console.log(md);
  if (!report.ok) process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli(process.argv.slice(2));
}
