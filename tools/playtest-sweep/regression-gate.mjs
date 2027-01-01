#!/usr/bin/env node
/**
 * Playtest regression gate (#378 / #132): one command that wires the headless
 * sim sweep, the private-browser sweep and a pure-Node PNG visual diff into a
 * single pass/fail decision with a JSON + Markdown scorecard.
 *
 * Run:  node --import tsx tools/playtest-sweep/regression-gate.mjs
 *           [--maps=arabia,black-forest] [--seeds=7,13] [--minutes=15]
 *           [--map=arabia] [--seed=7] [--public=/path/to/public]
 *           [--baseline=.local/playtest-sweep/baseline]
 *           [--max-mae=2] [--max-changed=1]
 *           [--out=.local/playtest-sweep/regression-gate.json]
 *           [--scorecard=.local/playtest-sweep/regression-gate.md]
 *
 * Both sweeps run as children, each writing its own JSON report (and, for
 * browser-sweep, the 8 canonical capture PNGs) under the gate's work
 * directory — `<out> minus its extension` (default
 * `.local/playtest-sweep/regression-gate/`) — so gate runs never clobber the
 * standalone sweeps' own default reports. The gate then decodes every
 * capture in pure Node — zlib inflate plus the five
 * scanline filters, no image dependency — and diffs each view against the
 * same-named PNG in an optional `--baseline` directory (a previous
 * browser-sweep `--capture-dir` output from a known-good revision; promote
 * one with `cp -r <captures> <baseline>`).
 *
 * A view passes when its mean absolute error over the three 8-bit RGB
 * channels (alpha is dropped: captures are opaque composites) is at most
 * `--max-mae` AND the percentage of pixels with any changed RGB channel is at
 * most `--max-changed`. Both thresholds are required with `--baseline` and
 * must be finite and positive; `--max-changed` is a percent, so also <= 100.
 * Without `--baseline` the visual section is a finding (absent), not a
 * failure — captures are still written so they can become the next baseline.
 *
 * Exit codes: 0 the gate passed, 1 at least one check failed, 2 bad
 * invocation (bad thresholds or a missing baseline directory).
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { deflateSync, inflateSync } from 'node:zlib';
import {
  CANONICAL_CAPTURE_SPECS,
  check,
  formatReport,
  isFailure,
  readCliArg,
  summarize,
} from './lib.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const SIM_SCRIPT = fileURLToPath(new URL('./sim-sweep.mjs', import.meta.url));
const BROWSER_SCRIPT = fileURLToPath(new URL('./browser-sweep.mjs', import.meta.url));
const PNG_SIGNATURE = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);
const CHANNELS_BY_COLOR_TYPE = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
const round6 = value => Math.round(value * 1e6) / 1e6;

// ── pure-Node PNG codec ────────────────────────────────────────────────────

/** CRC-32 as PNG chunks require (IEEE 802.3 polynomial, initial/final xor). */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let bit = 0; bit < 8; bit++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** One serialized PNG chunk: length, type, data, CRC over type + data. */
export function pngChunk(type, data) {
  if (type.length !== 4) throw new Error(`pngChunk: type must be 4 ASCII characters, got "${type}"`);
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

/** The Paeth predictor of the PNG spec, used by scanline filter type 4. */
const paethPredictor = (a, b, c) => {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
};

/**
 * Decode an 8-bit non-interlaced PNG into `{width, height, rgb}`, where `rgb`
 * is a width*height*3 Uint8Array of channel bytes. Alpha is dropped — the
 * gate diffs opaque page composites — and grayscale/palette input expands to
 * RGB triples. Only Node builtins are used: zlib inflate plus the five
 * scanline filters, no image dependency. Anything a Chromium screenshot
 * never is (16-bit, Adam7) is rejected with a named reason.
 */
export function decodePng(bytes) {
  if (!(bytes instanceof Uint8Array)) throw new Error('decodePng: input must be a Uint8Array of PNG bytes');
  if (bytes.length < 8 || !PNG_SIGNATURE.every((byte, index) => bytes[index] === byte)) {
    throw new Error('decodePng: not a PNG (bad signature)');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ascii = (start, end) => String.fromCharCode(...bytes.subarray(start, end));
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let compressionMethod = 0;
  let filterMethod = 0;
  let interlace = 0;
  let palette = null;
  const idat = [];
  let offset = 8;
  while (offset + 12 <= bytes.length) {
    const length = view.getUint32(offset);
    const type = ascii(offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > bytes.length) {
      throw new Error(`decodePng: truncated ${type} chunk (declares ${length} bytes)`);
    }
    if (crc32(bytes.subarray(offset + 4, dataEnd)) !== view.getUint32(dataEnd)) {
      throw new Error(`decodePng: CRC mismatch in ${type} chunk`);
    }
    const data = bytes.subarray(dataStart, dataEnd);
    if (type === 'IHDR') {
      if (length !== 13) throw new Error(`decodePng: IHDR must be 13 bytes, got ${length}`);
      width = view.getUint32(dataStart);
      height = view.getUint32(dataStart + 4);
      bitDepth = bytes[dataStart + 8];
      colorType = bytes[dataStart + 9];
      compressionMethod = bytes[dataStart + 10];
      filterMethod = bytes[dataStart + 11];
      interlace = bytes[dataStart + 12];
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    offset = dataEnd + 4;
  }
  if (bitDepth !== 8) {
    throw new Error(`decodePng: unsupported bit depth ${bitDepth} (only 8-bit, which is all Chromium writes)`);
  }
  if (!(colorType in CHANNELS_BY_COLOR_TYPE)) {
    throw new Error(`decodePng: unsupported color type ${colorType}`);
  }
  if (compressionMethod !== 0 || filterMethod !== 0) {
    throw new Error(`decodePng: unknown compression ${compressionMethod} or filter method ${filterMethod}`);
  }
  if (interlace !== 0) throw new Error('decodePng: interlaced (Adam7) PNGs are not supported');
  if (!width || !height) throw new Error(`decodePng: zero-sized ${width}x${height} image`);
  if (colorType === 3 && !palette) throw new Error('decodePng: palette color type without a PLTE chunk');
  if (palette && palette.length % 3 !== 0) {
    throw new Error(`decodePng: PLTE length ${palette.length} is not a multiple of 3`);
  }
  if (!idat.length) throw new Error('decodePng: no IDAT chunks');
  const channels = CHANNELS_BY_COLOR_TYPE[colorType];
  const stride = width * channels;
  const expected = height * (stride + 1);
  let raw;
  try {
    raw = inflateSync(Buffer.concat(idat.map(part => Buffer.from(part))));
  } catch (error) {
    throw new Error(`decodePng: IDAT inflate failed: ${error?.message ?? error}`);
  }
  if (raw.length !== expected) {
    throw new Error(`decodePng: inflated ${raw.length} bytes, expected ${expected}`
      + ` for ${width}x${height} ${channels}-channel pixels`);
  }
  const pixels = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    const filter = raw[rowStart];
    const sourceStart = rowStart + 1;
    const rowOffset = y * stride;
    for (let i = 0; i < stride; i++) {
      const left = i >= channels ? pixels[rowOffset + i - channels] : 0;
      const above = y > 0 ? pixels[rowOffset - stride + i] : 0;
      const aboveLeft = y > 0 && i >= channels ? pixels[rowOffset - stride + i - channels] : 0;
      const value = raw[sourceStart + i];
      if (filter === 0) pixels[rowOffset + i] = value;
      else if (filter === 1) pixels[rowOffset + i] = (value + left) & 0xff;
      else if (filter === 2) pixels[rowOffset + i] = (value + above) & 0xff;
      else if (filter === 3) pixels[rowOffset + i] = (value + ((left + above) >> 1)) & 0xff;
      else if (filter === 4) pixels[rowOffset + i] = (value + paethPredictor(left, above, aboveLeft)) & 0xff;
      else throw new Error(`decodePng: unknown scanline filter ${filter} on row ${y}`);
    }
  }
  const rgb = new Uint8Array(width * height * 3);
  for (let p = 0; p < width * height; p++) {
    const target = p * 3;
    if (colorType === 2 || colorType === 6) {
      const source = p * channels;
      rgb[target] = pixels[source];
      rgb[target + 1] = pixels[source + 1];
      rgb[target + 2] = pixels[source + 2];
    } else if (colorType === 0 || colorType === 4) {
      const luminance = pixels[p * channels];
      rgb[target] = luminance;
      rgb[target + 1] = luminance;
      rgb[target + 2] = luminance;
    } else {
      const index = pixels[p];
      const entries = palette.length / 3;
      if (index >= entries) {
        throw new Error(`decodePng: palette index ${index} out of range (${entries} entries)`);
      }
      const source = index * 3;
      rgb[target] = palette[source];
      rgb[target + 1] = palette[source + 1];
      rgb[target + 2] = palette[source + 2];
    }
  }
  return { width, height, rgb };
}

/**
 * Encode an 8-bit RGB or RGBA image as a non-interlaced, filter-None PNG.
 * The gate's decoder round-trips it and the unit test builds fixtures with
 * it; it is deliberately not a general-purpose encoder.
 */
export function pngEncode(width, height, pixels, { channels = 3 } = {}) {
  if (channels !== 3 && channels !== 4) {
    throw new Error(`pngEncode: channels must be 3 or 4, got ${channels}`);
  }
  if (!(pixels instanceof Uint8Array)) throw new Error('pngEncode: pixels must be a Uint8Array');
  if (pixels.length !== width * height * channels) {
    throw new Error(`pngEncode: need ${width * height * channels} bytes`
      + ` for ${width}x${height} ${channels}-channel pixels, got ${pixels.length}`);
  }
  const stride = width * channels;
  const raw = new Uint8Array(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    raw.set(pixels.subarray(y * stride, (y + 1) * stride), rowStart + 1);
  }
  const ihdr = new Uint8Array(13);
  const header = new DataView(ihdr.buffer);
  header.setUint32(0, width);
  header.setUint32(4, height);
  ihdr[8] = 8;
  ihdr[9] = channels === 3 ? 2 : 6;
  return Buffer.concat([
    Buffer.from(PNG_SIGNATURE),
    Buffer.from(pngChunk('IHDR', ihdr)),
    Buffer.from(pngChunk('IDAT', deflateSync(raw))),
    Buffer.from(pngChunk('IEND', new Uint8Array(0))),
  ]);
}

// ── the visual diff ───────────────────────────────────────────────────────

/**
 * Mean absolute error and changed-pixel percentage of two decoded images,
 * over the three 8-bit RGB channels. A pixel counts as changed when any RGB
 * channel differs at all: captures of a deterministic render should be
 * byte-identical, and thresholds absorb whatever animated slack a setup has.
 * Size-mismatched or missing images are not comparable and say why.
 */
export function diffRgb(current, baseline) {
  if (!current || !baseline) {
    return { comparable: false, mae: null, changedPct: null, reason: 'missing image' };
  }
  if (current.width !== baseline.width || current.height !== baseline.height) {
    return {
      comparable: false,
      mae: null,
      changedPct: null,
      reason: `size mismatch: current ${current.width}x${current.height}`
        + ` vs baseline ${baseline.width}x${baseline.height}`,
    };
  }
  const pixels = current.width * current.height;
  const a = current.rgb;
  const b = baseline.rgb;
  let absoluteSum = 0;
  let changedPixels = 0;
  for (let p = 0; p < pixels; p++) {
    let changed = false;
    for (let c = 0; c < 3; c++) {
      const delta = Math.abs(a[p * 3 + c] - b[p * 3 + c]);
      absoluteSum += delta;
      if (delta > 0) changed = true;
    }
    if (changed) changedPixels++;
  }
  return {
    comparable: true,
    mae: absoluteSum / (pixels * 3),
    changedPct: (changedPixels * 100) / pixels,
  };
}

/** A finite positive number as a CLI threshold, or a named error. */
export function parsePositiveNumber(raw, name) {
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`--${name} must be a finite positive number, got "${raw}"`);
  }
  return value;
}

/**
 * The gate's diff thresholds. Any provided value must already be finite and
 * positive; `--max-changed` is a percent, so also <= 100. With a baseline
 * both are required — the gate never guesses a laxity that could mask a
 * regression. Without a baseline they are unused and the result is null.
 */
export function resolveThresholds({ baseline, maxMae, maxChanged }) {
  const thresholds = {};
  if (maxMae !== undefined) thresholds.maxMae = parsePositiveNumber(maxMae, 'max-mae');
  if (maxChanged !== undefined) {
    thresholds.maxChanged = parsePositiveNumber(maxChanged, 'max-changed');
    if (thresholds.maxChanged > 100) {
      throw new Error(`--max-changed is a percentage of pixels, so it must be <= 100, got "${maxChanged}"`);
    }
  }
  if (baseline) {
    if (thresholds.maxMae === undefined) {
      throw new Error('--baseline needs --max-mae: the finite positive per-view MAE bound');
    }
    if (thresholds.maxChanged === undefined) {
      throw new Error('--baseline needs --max-changed: the finite positive percent of pixels that may differ');
    }
  }
  return baseline ? thresholds : null;
}

/**
 * One canonical view's verdict, pure: bytes in, scorecard row out. `current`
 * and `baseline` are raw PNG bytes (or null when the file is absent);
 * `captureDir`/`baselineDir` are display paths for the details only.
 */
export function assessView({ id, file, current, baseline, captureDir, baselineDir, maxMae, maxChanged }) {
  const view = {
    id,
    file,
    status: 'absent',
    mae: null,
    changedPct: null,
    currentSize: null,
    baselineSize: null,
    detail: '',
  };
  if (!baselineDir) {
    view.detail = `no --baseline provided; captures under ${captureDir} can be promoted`
      + ' to a baseline (cp -r <captures> <baseline>) and diffed on the next gate run';
    return view;
  }
  const fail = detail => {
    view.status = 'fail';
    view.detail = detail;
    return view;
  };
  if (!current) return fail(`current capture missing: browser sweep did not write ${file} under ${captureDir}`);
  if (!baseline) return fail(`baseline PNG missing: ${baselineDir}/${file}`);
  let currentImage;
  try {
    currentImage = decodePng(current);
  } catch (error) {
    return fail(`current capture failed to decode: ${error.message}`);
  }
  view.currentSize = `${currentImage.width}x${currentImage.height}`;
  let baselineImage;
  try {
    baselineImage = decodePng(baseline);
  } catch (error) {
    return fail(`baseline failed to decode: ${error.message}`);
  }
  view.baselineSize = `${baselineImage.width}x${baselineImage.height}`;
  const diff = diffRgb(currentImage, baselineImage);
  if (!diff.comparable) return fail(diff.reason);
  view.mae = round6(diff.mae);
  view.changedPct = round6(diff.changedPct);
  const breaches = [];
  if (diff.mae > maxMae) breaches.push(`MAE ${view.mae} > ${maxMae}`);
  if (diff.changedPct > maxChanged) breaches.push(`changed ${view.changedPct}% > ${maxChanged}%`);
  if (breaches.length) return fail(`above thresholds: ${breaches.join(' and ')}`);
  view.status = 'pass';
  view.detail = `MAE ${view.mae} <= ${maxMae}, changed ${view.changedPct}% <= ${maxChanged}%`;
  return view;
}

// ── child sweep wiring ─────────────────────────────────────────────────────

/** sim-sweep's argv from the gate's options; every value is passed verbatim. */
export function buildSimArgs({ maps, seeds, minutes, publicDir, out }) {
  return [
    `--maps=${maps}`,
    `--seeds=${seeds}`,
    `--minutes=${minutes}`,
    `--public=${publicDir}`,
    `--out=${out}`,
  ];
}

/** browser-sweep's argv; the gate always asks for the 8 canonical captures. */
export function buildBrowserArgs({ map, seed, publicDir, out, captureDir }) {
  return [
    `--map=${map}`,
    `--seed=${seed}`,
    `--public=${publicDir}`,
    `--capture-dir=${captureDir}`,
    `--out=${out}`,
  ];
}

/** A child sweep's JSON report, or null when it never wrote one. */
export function readSweepReport(path) {
  try {
    const report = JSON.parse(readFileSync(path, 'utf8'));
    return report && typeof report === 'object' ? report : null;
  } catch {
    return null;
  }
}

/** The scorecard's per-stage record: exit code plus the child's own counts. */
export function summarizeStage({ script, exitCode, signal = null, reportPath, report }) {
  return {
    script,
    exitCode: exitCode ?? null,
    signal,
    reportPath,
    headline: report?.headline ?? null,
    pass: Number.isFinite(report?.pass) ? report.pass : null,
    fail: Number.isFinite(report?.fail) ? report.fail : null,
    absent: Number.isFinite(report?.absent) ? report.absent : null,
  };
}

// ── the Markdown scorecard ─────────────────────────────────────────────────

/**
 * The human half of the scorecard: one stage table, one per-view table with
 * MAE / changed% / status, and the failing checks spelled out. Plain
 * Markdown so a handoff bundle or a phone can read it without a viewer.
 */
export function renderScorecardMd(report) {
  const number = value => (value === null || value === undefined ? '—' : Number(value).toFixed(3));
  const failing = report.results.filter(result => isFailure(result));
  const lines = [];
  lines.push('# Playtest regression gate');
  lines.push('');
  lines.push(`base \`${report.base}\` · started ${report.startedAt} · ${report.wallSeconds}s`);
  lines.push('');
  lines.push(`**Gate: ${failing.length ? 'FAIL' : 'PASS'}** —`
    + ` ${report.pass} pass, ${report.fail} fail, ${report.absent} absent`);
  lines.push('');
  lines.push('| Stage | exit | pass | fail | absent |');
  lines.push('|---|---:|---:|---:|---:|');
  for (const stage of [report.sim, report.browser]) {
    lines.push(`| ${stage.script} | ${stage.exitCode ?? '—'} | ${stage.pass ?? '—'}`
      + ` | ${stage.fail ?? '—'} | ${stage.absent ?? '—'} |`);
  }
  lines.push('');
  lines.push(`- sim report: \`${report.sim.reportPath}\``);
  lines.push(`- browser report: \`${report.browser.reportPath}\``);
  lines.push(`- captures: \`${report.visual.captureDir}\``);
  lines.push('');
  const visual = report.visual;
  if (!visual.baselineDir) {
    lines.push('## Visual diff — skipped (no --baseline provided)');
    lines.push('');
    lines.push(`Captures under \`${visual.captureDir}\` are ready to become a baseline:`
      + ' `cp -r <captures> <baseline>`, then re-run with `--baseline` and both thresholds.');
  } else {
    lines.push(`## Visual diff — baseline \`${visual.baselineDir}\``);
    lines.push('');
    lines.push(`thresholds: MAE <= ${number(visual.maxMae)} · changed <= ${number(visual.maxChanged)}%`
      + ' (a pixel is changed when any RGB channel differs at all)');
    lines.push('');
    lines.push('| View | MAE | Changed % | Status |');
    lines.push('|---|---:|---:|---|');
    for (const view of visual.views) {
      lines.push(`| ${view.id} | ${number(view.mae)} | ${number(view.changedPct)} | ${view.status} |`);
    }
  }
  lines.push('');
  if (failing.length) {
    lines.push('## Failing checks');
    lines.push('');
    for (const failure of failing) {
      lines.push(`- **${failure.group} — ${failure.name}** ${failure.detail}`);
    }
  } else {
    lines.push('All gate checks passed.');
  }
  return lines.join('\n');
}

// ── the gate itself ────────────────────────────────────────────────────────

/** The Markdown scorecard path derived from the JSON report path. */
export function scorecardPathFor(out) {
  return out.endsWith('.json') ? `${out.slice(0, -5)}.md` : `${out}.md`;
}

const gitHead = () => {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'],
      { encoding: 'utf8', timeout: 2000 }).trim();
  } catch {
    return process.env.BASE_LABEL ?? 'checkout HEAD';
  }
};

/** Repo-relative when the path lives inside the checkout, absolute otherwise. */
const displayPath = path => {
  const rel = relative(REPO_ROOT, path);
  return rel && !rel.startsWith('..') ? rel : path;
};

const runChild = (script, args, baseLabel) => {
  const startedAt = performance.now();
  const run = spawnSync(process.execPath, ['--import', 'tsx', script, ...args], {
    cwd: REPO_ROOT,
    stdio: 'inherit',
    env: { ...process.env, BASE_LABEL: baseLabel },
  });
  const seconds = Math.round((performance.now() - startedAt) / 1000);
  const outcome = run.status === null ? `signal ${run.signal ?? 'unknown'}` : `exit ${run.status}`;
  console.error(`regression-gate: ${basename(script)} ${outcome} in ${seconds}s`);
  return { exitCode: run.status, signal: run.signal ?? null };
};

const stageDetail = stage => {
  const outcome = stage.exitCode === null ? `signal ${stage.signal ?? 'unknown'}` : `exit ${stage.exitCode}`;
  return stage.pass !== null
    ? `${outcome}: ${stage.pass} pass, ${stage.fail} fail, ${stage.absent} absent — ${stage.reportPath}`
    : `${outcome}; JSON report unreadable at ${stage.reportPath}`;
};

const main = () => {
  const argument = (name, fallback) => readCliArg(process.argv, name, fallback);
  const maps = argument('maps', 'arabia,black-forest');
  const seeds = argument('seeds', '7,13');
  const minutes = argument('minutes', '15');
  const map = argument('map', 'arabia');
  const seed = argument('seed', '7');
  const baselineArg = argument('baseline', undefined);
  const publicDir = resolve(argument('public', process.env.OWNED_PUBLIC ?? `${REPO_ROOT}/public`));
  const out = resolve(argument('out', '.local/playtest-sweep/regression-gate.json'));
  const scorecard = resolve(argument('scorecard', scorecardPathFor(out)));
  let thresholds;
  try {
    thresholds = resolveThresholds({
      baseline: baselineArg !== undefined,
      maxMae: argument('max-mae', undefined),
      maxChanged: argument('max-changed', undefined),
    });
  } catch (error) {
    console.error(`regression-gate: ${error.message}`);
    process.exitCode = 2;
    return;
  }
  const baselineDir = baselineArg !== undefined ? resolve(baselineArg) : null;
  if (baselineDir && !existsSync(baselineDir)) {
    console.error(`regression-gate: --baseline directory does not exist: ${baselineDir}`);
    process.exitCode = 2;
    return;
  }

  const outDir = dirname(out);
  const workDir = resolve(outDir, basename(out, extname(out)));
  const simReportPath = resolve(workDir, 'sim-sweep.json');
  const browserReportPath = resolve(workDir, 'browser-sweep.json');
  const captureDir = resolve(workDir, 'captures');
  mkdirSync(workDir, { recursive: true });

  const baseLabel = gitHead();
  const startedAt = new Date().toISOString();
  const wallStart = performance.now();
  const results = [];
  const add = (group, name, ok, detail = '', status) => results.push(check(group, name, ok, detail, status));

  console.error(`regression-gate: running sim-sweep (maps=${maps} seeds=${seeds} minutes=${minutes})`);
  const simRun = runChild(SIM_SCRIPT, buildSimArgs({
    maps, seeds, minutes, publicDir, out: simReportPath,
  }), baseLabel);
  const sim = summarizeStage({
    script: 'sim-sweep.mjs',
    exitCode: simRun.exitCode,
    signal: simRun.signal,
    reportPath: displayPath(simReportPath),
    report: readSweepReport(simReportPath),
  });
  add('sim sweep', 'sim-sweep exits 0 with a readable report',
    sim.exitCode === 0 && sim.pass !== null, stageDetail(sim));

  console.error(`regression-gate: running browser-sweep (map=${map} seed=${seed})`);
  const browserRun = runChild(BROWSER_SCRIPT, buildBrowserArgs({
    map, seed, publicDir, out: browserReportPath, captureDir,
  }), baseLabel);
  const browser = summarizeStage({
    script: 'browser-sweep.mjs',
    exitCode: browserRun.exitCode,
    signal: browserRun.signal,
    reportPath: displayPath(browserReportPath),
    report: readSweepReport(browserReportPath),
  });
  add('browser sweep', 'browser-sweep exits 0 with a readable report',
    browser.exitCode === 0 && browser.pass !== null, stageDetail(browser));

  const views = [];
  for (const spec of CANONICAL_CAPTURE_SPECS) {
    const currentPath = resolve(captureDir, spec.file);
    const current = existsSync(currentPath) ? readFileSync(currentPath) : null;
    const baselinePath = baselineDir ? resolve(baselineDir, spec.file) : null;
    const baselineBytes = baselinePath && existsSync(baselinePath) ? readFileSync(baselinePath) : null;
    const view = assessView({
      id: spec.id,
      file: spec.file,
      current,
      baseline: baselineBytes,
      captureDir: displayPath(captureDir),
      baselineDir: baselineDir ? displayPath(baselineDir) : null,
      maxMae: thresholds ? thresholds.maxMae : undefined,
      maxChanged: thresholds ? thresholds.maxChanged : undefined,
    });
    views.push(view);
    add('visual diff', `${spec.file} within thresholds`,
      view.status === 'pass', view.detail, view.status);
  }

  const gateReport = {
    kind: 'regression-gate',
    headline: 'playtest regression gate: sim sweep + browser sweep + visual diff',
    base: baseLabel,
    maps: maps.split(','),
    seeds: seeds.split(',').map(Number),
    browserView: { map, seed: Number(seed) },
    startedAt,
    wallSeconds: Math.round((performance.now() - wallStart) / 1000),
    sim,
    browser: { ...browser, captureDir: displayPath(captureDir) },
    visual: {
      baselineDir: baselineDir ? displayPath(baselineDir) : null,
      captureDir: displayPath(captureDir),
      maxMae: thresholds ? thresholds.maxMae : null,
      maxChanged: thresholds ? thresholds.maxChanged : null,
      views,
    },
    results,
    ...summarize(results),
  };
  console.log(formatReport(gateReport));
  writeFileSync(out, `${JSON.stringify(gateReport, null, 2)}\n`);
  writeFileSync(scorecard, `${renderScorecardMd(gateReport)}\n`);
  console.log(`json scorecard: ${displayPath(out)}`);
  console.log(`markdown scorecard: ${displayPath(scorecard)}`);
  process.exitCode = results.some(isFailure) ? 1 : 0;
};

const invoked = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invoked) {
  main();
}
