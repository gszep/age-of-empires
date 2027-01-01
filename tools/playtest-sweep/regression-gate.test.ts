import { afterAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';
import { check } from './lib.mjs';
import {
  assessView,
  buildBrowserArgs,
  buildSimArgs,
  crc32,
  decodePng,
  diffRgb,
  pngChunk,
  pngEncode,
  readSweepReport,
  renderScorecardMd,
  resolveThresholds,
  scorecardPathFor,
  summarizeStage,
} from './regression-gate.mjs';

// ── fixture helpers ───────────────────────────────────────────────────────

const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const ihdr = (
  width: number,
  height: number,
  { bitDepth = 8, colorType = 2, interlace = 0 }: {
    bitDepth?: number;
    colorType?: number;
    interlace?: number;
  } = {},
) => {
  const out = new Uint8Array(13);
  const view = new DataView(out.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  out[8] = bitDepth;
  out[9] = colorType;
  out[10] = 0;
  out[11] = 0;
  out[12] = interlace;
  return out;
};

/** A whole PNG from hand-built (already-filtered) scanlines, one per row. */
const pngFromScanlines = (
  width: number,
  height: number,
  scanlines: Uint8Array[],
  {
    bitDepth,
    colorType,
    interlace,
    extraChunks = [],
  }: {
    bitDepth?: number;
    colorType?: number;
    interlace?: number;
    extraChunks?: [string, Uint8Array][];
  } = {},
) => Buffer.concat([
  signature,
  Buffer.from(pngChunk('IHDR', ihdr(width, height, { bitDepth, colorType, interlace }))),
  ...extraChunks.map(([type, data]) => Buffer.from(pngChunk(type, data))),
  Buffer.from(pngChunk('IDAT', deflateSync(Buffer.concat(scanlines.map(row => Buffer.from(row)))))),
  Buffer.from(pngChunk('IEND', new Uint8Array(0))),
]);

const image = (width: number, height: number, rgb: Uint8Array) => ({ width, height, rgb });

const rgbImage = (
  width: number,
  height: number,
  fill: (pixel: number) => [number, number, number],
) => {
  const rgb = new Uint8Array(width * height * 3);
  for (let p = 0; p < width * height; p++) {
    const [r, g, b] = fill(p);
    rgb[p * 3] = r;
    rgb[p * 3 + 1] = g;
    rgb[p * 3 + 2] = b;
  }
  return image(width, height, rgb);
};

const flat = (value: number) => () => [value, value, value] as [number, number, number];

const encoded = (width: number, height: number, fill: (pixel: number) => [number, number, number]) => {
  const source = rgbImage(width, height, fill);
  return pngEncode(width, height, source.rgb);
};

// ── the pure-Node PNG codec ────────────────────────────────────────────────

describe('the pure-Node PNG decoder', () => {
  it('computes the chunk CRC-32 against the spec test vector', () => {
    expect(crc32(new Uint8Array(0))).toBe(0);
    expect(crc32(Buffer.from('123456789', 'ascii'))).toBe(0xcbf43926);
  });

  it('undoes every scanline filter exactly (None/Sub/Up/Average/Paeth)', () => {
    // A 2x2 RGB image, each row hand-filtered below; the decoder must return
    // exactly these pixels: P00=(10,20,30) P01=(40,50,60) P10=(70,80,90)
    // P11=(110,120,130). The expectations are hand math from the PNG spec,
    // independent of the encoder and decoder implementations.
    const expected = [10, 20, 30, 40, 50, 60, 70, 80, 90, 110, 120, 130];
    const filtered = {
      none: [
        Uint8Array.from([0, 10, 20, 30, 40, 50, 60]),
        Uint8Array.from([0, 70, 80, 90, 110, 120, 130]),
      ],
      sub: [
        Uint8Array.from([1, 10, 20, 30, 30, 30, 30]),
        Uint8Array.from([1, 70, 80, 90, 40, 40, 40]),
      ],
      up: [
        Uint8Array.from([2, 10, 20, 30, 40, 50, 60]),
        Uint8Array.from([2, 60, 60, 60, 70, 70, 70]),
      ],
      average: [
        Uint8Array.from([3, 10, 20, 30, 35, 40, 45]),
        Uint8Array.from([3, 65, 70, 75, 55, 55, 55]),
      ],
      paeth: [
        Uint8Array.from([4, 10, 20, 30, 30, 30, 30]),
        Uint8Array.from([4, 60, 60, 60, 40, 40, 40]),
      ],
    };
    for (const rows of Object.values(filtered)) {
      const decoded = decodePng(pngFromScanlines(2, 2, rows));
      expect(decoded.width).toBe(2);
      expect(decoded.height).toBe(2);
      expect([...decoded.rgb]).toEqual(expected);
    }
  });

  it('expands palette and grayscale color types to RGB and drops alpha', () => {
    const palette = new Uint8Array([255, 0, 0, 0, 255, 0, 0, 0, 255]);
    const indexed = decodePng(pngFromScanlines(2, 2,
      [Uint8Array.from([0, 0, 1]), Uint8Array.from([0, 2, 1])],
      { colorType: 3, extraChunks: [['PLTE', palette]] }));
    expect([...indexed.rgb]).toEqual([255, 0, 0, 0, 255, 0, 0, 0, 255, 0, 255, 0]);

    const gray = decodePng(pngFromScanlines(2, 1, [Uint8Array.from([0, 100, 200])], { colorType: 0 }));
    expect([...gray.rgb]).toEqual([100, 100, 100, 200, 200, 200]);

    const grayAlpha = decodePng(pngFromScanlines(2, 1,
      [Uint8Array.from([0, 100, 255, 200, 0])], { colorType: 4 }));
    expect([...grayAlpha.rgb]).toEqual([100, 100, 100, 200, 200, 200]);
  });

  it('round-trips pngEncode through decodePng for RGB and RGBA', () => {
    for (const channels of [3, 4] as const) {
      const width = 37;
      const height = 11;
      const pixels = new Uint8Array(width * height * channels);
      for (let p = 0; p < width * height; p++) {
        for (let c = 0; c < channels; c++) pixels[p * channels + c] = (p * 7 + c * 41 + 3) % 256;
      }
      const decoded = decodePng(pngEncode(width, height, pixels, { channels }));
      expect(decoded.width).toBe(width);
      expect(decoded.height).toBe(height);
      const expected = new Uint8Array(width * height * 3);
      for (let p = 0; p < width * height; p++) {
        expected[p * 3] = pixels[p * channels];
        expected[p * 3 + 1] = pixels[p * channels + 1];
        expected[p * 3 + 2] = pixels[p * channels + 2];
      }
      expect([...decoded.rgb]).toEqual([...expected]);
    }
  });

  it('rejects corrupt and unsupported PNGs with named reasons', () => {
    expect(() => decodePng(new Uint8Array(64).fill(7))).toThrow(/not a PNG/);
    expect(() => decodePng(pngFromScanlines(1, 1, [Uint8Array.from([0, 255])], { interlace: 1 })))
      .toThrow(/interlaced/);
    expect(() => decodePng(pngFromScanlines(1, 1, [Uint8Array.from([0, 255])], { bitDepth: 16 })))
      .toThrow(/bit depth 16/);
    expect(() => decodePng(pngFromScanlines(1, 1, [Uint8Array.from([0, 255])], { colorType: 5 })))
      .toThrow(/color type 5/);
    expect(() => decodePng(pngFromScanlines(1, 1, [Uint8Array.from([5, 255, 0, 0])])))
      .toThrow(/unknown scanline filter 5/);
    const valid = pngEncode(2, 2, new Uint8Array(12));
    expect(() => decodePng(valid.subarray(0, 20))).toThrow(/truncated/);
    const corrupt = Uint8Array.from(valid);
    corrupt[41] ^= 0xff; // first byte of IDAT data: signature 8 + IHDR chunk 25 + 8
    expect(() => decodePng(corrupt)).toThrow(/CRC mismatch in IDAT/);
    const noIdat = Buffer.concat([
      signature,
      Buffer.from(pngChunk('IHDR', ihdr(1, 1))),
      Buffer.from(pngChunk('IEND', new Uint8Array(0))),
    ]);
    expect(() => decodePng(noIdat)).toThrow(/no IDAT/);
    const badPalette = pngFromScanlines(1, 1, [Uint8Array.from([0, 3])],
      { colorType: 3, extraChunks: [['PLTE', new Uint8Array([1, 2, 3])]] });
    expect(() => decodePng(badPalette)).toThrow(/palette index 3 out of range/);
  });
});

// ── the diff math and thresholds ───────────────────────────────────────────

describe('the visual diff', () => {
  it('measures per-view MAE and changed-pixel percentage', () => {
    const base = rgbImage(2, 2, flat(0));
    expect(diffRgb(base, base)).toEqual({ comparable: true, mae: 0, changedPct: 0 });
    // One pixel's red channel +30: 30 over 12 channel samples, 1 of 4 pixels.
    const bumped = rgbImage(2, 2, p => (p === 1 ? [30, 0, 0] : [0, 0, 0]));
    const diff = diffRgb(bumped, base);
    expect(diff.comparable).toBe(true);
    expect(diff.mae).toBeCloseTo(2.5, 6);
    expect(diff.changedPct).toBeCloseTo(25, 6);
    const mismatch = diffRgb(rgbImage(3, 1, flat(0)), base);
    expect(mismatch.comparable).toBe(false);
    expect(mismatch.mae).toBeNull();
    expect(mismatch.reason).toMatch(/size mismatch/);
    expect(diffRgb(null, base).comparable).toBe(false);
  });

  it('requires finite positive thresholds and both of them with a baseline', () => {
    expect(resolveThresholds({ baseline: true, maxMae: '2', maxChanged: '1' }))
      .toEqual({ maxMae: 2, maxChanged: 1 });
    expect(resolveThresholds({ baseline: true, maxMae: '0.5', maxChanged: '100' }))
      .toEqual({ maxMae: 0.5, maxChanged: 100 });
    expect(resolveThresholds({ baseline: false, maxMae: '2', maxChanged: '1' })).toBeNull();
    expect(() => resolveThresholds({ baseline: true, maxMae: undefined, maxChanged: '1' }))
      .toThrow(/--max-mae/);
    expect(() => resolveThresholds({ baseline: true, maxMae: '2', maxChanged: undefined }))
      .toThrow(/--max-changed/);
    for (const bad of ['0', '-1', 'abc', 'NaN', 'Infinity', '']) {
      expect(() => resolveThresholds({ baseline: true, maxMae: bad, maxChanged: '1' }))
        .toThrow(/finite positive/);
      expect(() => resolveThresholds({ baseline: true, maxMae: '2', maxChanged: bad }))
        .toThrow(/finite positive/);
    }
    expect(() => resolveThresholds({ baseline: true, maxMae: '2', maxChanged: '101' }))
      .toThrow(/percent/);
    // An invalid threshold is rejected even without a baseline to apply it to.
    expect(() => resolveThresholds({ baseline: false, maxMae: '0', maxChanged: '1' }))
      .toThrow(/finite positive/);
  });
});

// ── per-view assessment ─────────────────────────────────────────────────────

describe('the per-view assessment', () => {
  const view = (overrides: Record<string, unknown>) => assessView({
    id: '01-opening-tc',
    file: '01-opening-tc.png',
    captureDir: '.local/playtest-sweep/regression-gate/captures',
    baselineDir: '.local/playtest-sweep/baseline',
    maxMae: 2,
    maxChanged: 1,
    ...overrides,
  } as never);

  it('marks every view absent when no baseline dir is given', () => {
    const absent = view({ baselineDir: null, baseline: null, current: encoded(4, 4, flat(120)) });
    expect(absent.status).toBe('absent');
    expect(absent.mae).toBeNull();
    expect(absent.changedPct).toBeNull();
    expect(absent.detail).toContain('no --baseline');
    expect(absent.detail).toContain('cp -r');
  });

  it('passes identical captures with zero MAE and zero changed pixels', () => {
    const same = encoded(4, 4, flat(120));
    const identical = view({ current: same, baseline: same });
    expect(identical.status).toBe('pass');
    expect(identical.mae).toBe(0);
    expect(identical.changedPct).toBe(0);
    expect(identical.currentSize).toBe('4x4');
    expect(identical.baselineSize).toBe('4x4');
    expect(identical.detail).toContain('MAE 0 <= 2');
    expect(identical.detail).toContain('changed 0% <= 1%');
  });

  it('names exactly the breached metric when a view exceeds thresholds', () => {
    // 4x4 with every channel +100: MAE 100 > 2 and 100% changed > 1%.
    const both = view({
      current: encoded(4, 4, flat(220)),
      baseline: encoded(4, 4, flat(120)),
    });
    expect(both.status).toBe('fail');
    expect(both.mae).toBe(100);
    expect(both.changedPct).toBe(100);
    expect(both.detail).toContain('MAE 100 > 2');
    expect(both.detail).toContain('changed 100% > 1%');

    // 10x10 with one pixel +200 in every channel: MAE 2 <= 3, but 1% > 0.5%.
    const spike = assessView({
      id: '02-sloped-farms',
      file: '02-sloped-farms.png',
      captureDir: 'cap',
      baselineDir: 'base',
      maxMae: 3,
      maxChanged: 0.5,
      current: encoded(10, 10, p => (p === 0 ? [200, 200, 200] : [0, 0, 0])),
      baseline: encoded(10, 10, flat(0)),
    });
    expect(spike.status).toBe('fail');
    expect(spike.mae).toBe(2);
    expect(spike.detail).toContain('changed 1% > 0.5%');
    expect(spike.detail).not.toContain('MAE');

    // 10x10 with 50 pixels +1 in red: changed 50% <= 60, but MAE 0.166667 > 0.1.
    const grain = assessView({
      id: '03-gold-camp',
      file: '03-gold-camp.png',
      captureDir: 'cap',
      baselineDir: 'base',
      maxMae: 0.1,
      maxChanged: 60,
      current: encoded(10, 10, p => (p % 2 === 0 ? [1, 0, 0] : [0, 0, 0])),
      baseline: encoded(10, 10, flat(0)),
    });
    expect(grain.status).toBe('fail');
    expect(grain.changedPct).toBe(50);
    expect(grain.detail).toContain('MAE 0.166667 > 0.1');
    expect(grain.detail).not.toContain('changed');
  });

  it('fails missing files, undecodable bytes and size mismatches with the reason', () => {
    const good = encoded(4, 4, flat(10));
    expect(view({ current: null, baseline: good }).detail).toMatch(/current capture missing/);
    expect(view({ current: good, baseline: null }).detail).toMatch(/baseline PNG missing/);
    expect(view({ current: Buffer.from('not a png at all'), baseline: good }).detail)
      .toMatch(/current capture failed to decode/);
    expect(view({ current: encoded(3, 3, flat(10)), baseline: good }).detail).toMatch(/size mismatch/);
  });
});

// ── wiring, stage summaries and scorecards ─────────────────────────────────

describe('the gate wiring and scorecards', () => {
  mkdirSync('/tmp/opencode', { recursive: true });
  const tmp = mkdtempSync('/tmp/opencode/regression-gate-test-');
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));

  it('forwards gate flags to both sweeps verbatim', () => {
    expect(buildSimArgs({
      maps: 'arabia,black-forest', seeds: '7,13', minutes: '15',
      publicDir: '/pub', out: '/o/sim-sweep.json',
    })).toEqual([
      '--maps=arabia,black-forest',
      '--seeds=7,13',
      '--minutes=15',
      '--public=/pub',
      '--out=/o/sim-sweep.json',
    ]);
    expect(buildBrowserArgs({
      map: 'arabia', seed: '7', publicDir: '/pub',
      out: '/o/browser-sweep.json', captureDir: '/o/captures',
    })).toEqual([
      '--map=arabia',
      '--seed=7',
      '--public=/pub',
      '--capture-dir=/o/captures',
      '--out=/o/browser-sweep.json',
    ]);
  });

  it('derives the markdown scorecard path from the JSON report path', () => {
    expect(scorecardPathFor('.local/playtest-sweep/regression-gate.json'))
      .toBe('.local/playtest-sweep/regression-gate.md');
    expect(scorecardPathFor('report.txt')).toBe('report.txt.md');
  });

  it('summarizes a child sweep from its JSON report, or from its crash', () => {
    const reportPath = `${tmp}/sim-sweep.json`;
    writeFileSync(reportPath, JSON.stringify({
      kind: 'sim-sweep', pass: 41, fail: 0, absent: 1,
      headline: 'headless opening-15-minute sweep', results: [],
    }));
    expect(summarizeStage({
      script: 'sim-sweep.mjs', exitCode: 0, reportPath, report: readSweepReport(reportPath),
    })).toEqual({
      script: 'sim-sweep.mjs', exitCode: 0, signal: null, reportPath,
      headline: 'headless opening-15-minute sweep', pass: 41, fail: 0, absent: 1,
    });
    const crashed = summarizeStage({
      script: 'sim-sweep.mjs', exitCode: null, signal: 'SIGKILL',
      reportPath, report: readSweepReport(`${tmp}/missing.json`),
    });
    expect(crashed.pass).toBeNull();
    expect(crashed.fail).toBeNull();
    expect(crashed.absent).toBeNull();
    expect(crashed.headline).toBeNull();
    expect(crashed.exitCode).toBeNull();
    expect(crashed.signal).toBe('SIGKILL');
  });

  it('reads child JSON reports tolerantly', () => {
    writeFileSync(`${tmp}/broken.json`, '{not json');
    expect(readSweepReport(`${tmp}/broken.json`)).toBeNull();
    expect(readSweepReport(`${tmp}/missing.json`)).toBeNull();
    expect(readSweepReport(`${tmp}/sim-sweep.json`)).toMatchObject({ pass: 41, fail: 0, absent: 1 });
  });

  it('renders the scorecard with per-view MAE/changed%/status and the gate verdict', () => {
    const stage = (
      script: string,
      exitCode: number,
      counts: { pass: number; fail: number; absent: number },
      reportPath: string,
    ) => summarizeStage({
      script, exitCode, reportPath,
      report: { ...counts, headline: `${script} headline` },
    });
    const views = [
      {
        id: '01-opening-tc', file: '01-opening-tc.png', status: 'pass',
        mae: 0.4, changedPct: 0.31, currentSize: '1440x900', baselineSize: '1440x900',
        detail: 'MAE 0.4 <= 2, changed 0.31% <= 1%',
      },
      {
        id: '03-gold-camp', file: '03-gold-camp.png', status: 'fail',
        mae: 5, changedPct: 3, currentSize: '1440x900', baselineSize: '1440x900',
        detail: 'above thresholds: MAE 5 > 2 and changed 3 > 1',
      },
    ];
    const results = [
      check('sim sweep', 'sim-sweep exits 0 with a readable report', true,
        'exit 0: 41 pass, 0 fail, 1 absent'),
      check('browser sweep', 'browser-sweep exits 0 with a readable report', true,
        'exit 0: 18 pass, 0 fail, 0 absent'),
      check('visual diff', '01-opening-tc.png within thresholds', true, views[0].detail, 'pass'),
      check('visual diff', '03-gold-camp.png within thresholds', false, views[1].detail, 'fail'),
    ];
    const report = {
      kind: 'regression-gate',
      headline: 'playtest regression gate: sim sweep + browser sweep + visual diff',
      base: 'abc1234',
      maps: ['arabia'],
      seeds: [7],
      startedAt: '2027-01-01T00:00:00.000Z',
      wallSeconds: 42,
      sim: stage('sim-sweep.mjs', 0, { pass: 41, fail: 0, absent: 1 }, '.local/gate/sim-sweep.json'),
      browser: {
        ...stage('browser-sweep.mjs', 0, { pass: 18, fail: 0, absent: 0 }, '.local/gate/browser-sweep.json'),
        captureDir: '.local/gate/captures',
      },
      visual: {
        baselineDir: '.local/playtest-sweep/baseline',
        captureDir: '.local/gate/captures',
        maxMae: 2,
        maxChanged: 1,
        views,
      },
      results,
      pass: 3,
      fail: 1,
      absent: 0,
    };
    const md = renderScorecardMd(report);
    expect(md).toContain('**Gate: FAIL** — 3 pass, 1 fail, 0 absent');
    expect(md).toContain('| sim-sweep.mjs | 0 | 41 | 0 | 1 |');
    expect(md).toContain('| browser-sweep.mjs | 0 | 18 | 0 | 0 |');
    expect(md).toContain('## Visual diff — baseline `.local/playtest-sweep/baseline`');
    expect(md).toContain('thresholds: MAE <= 2.000 · changed <= 1.000%');
    expect(md).toContain('| 01-opening-tc | 0.400 | 0.310 | pass |');
    expect(md).toContain('| 03-gold-camp | 5.000 | 3.000 | fail |');
    expect(md).toContain('- **visual diff — 03-gold-camp.png within thresholds**'
      + ' above thresholds: MAE 5 > 2 and changed 3 > 1');

    const clean = renderScorecardMd({
      ...report,
      results: results.slice(0, 2),
      pass: 2,
      fail: 0,
      absent: 0,
      visual: {
        baselineDir: null,
        captureDir: '.local/gate/captures',
        maxMae: null,
        maxChanged: null,
        views: [assessView({
          id: '01-opening-tc',
          file: '01-opening-tc.png',
          current: null,
          baseline: null,
          captureDir: '.local/gate/captures',
          baselineDir: null,
          maxMae: 2,
          maxChanged: 1,
        })],
      },
    });
    expect(clean).toContain('**Gate: PASS**');
    expect(clean).toContain('Visual diff — skipped (no --baseline provided)');
    expect(clean).toContain('All gate checks passed.');
  });
});
