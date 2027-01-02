import { describe, expect, it } from 'vitest';
import { buildDebugPerfPayload } from '../dev-debug';
import {
  DEFAULT_FRAME_WINDOW,
  DEFAULT_HISTORY_SECONDS,
  DROPPED_FRAME_MS,
  JANK_FRAME_MS,
  PerfOverlay,
  PerfTelemetry,
  SEVERE_HITCH_MS,
  createEmptyRollingSummary,
  formatPerfOverlay,
  formatPerfReport,
  parseFpsUrlParam,
  percentileFromSorted,
  type PerfOverlayElementLike,
} from './perf-telemetry';

/** Minimal DOM stub for PerfOverlay tests with write counters to prove zero-DOM-work when hidden & 4 Hz throttling. */
function makeOverlayStub() {
  let primaryWrites = 0;
  let detailWrites = 0;
  let primaryVal: string | null = '';
  let detailVal: string | null = '';

  const primaryEl = {
    get textContent() { return primaryVal; },
    set textContent(v: string | null) { primaryWrites++; primaryVal = v; },
  };
  const detailEl = {
    get textContent() { return detailVal; },
    set textContent(v: string | null) { detailWrites++; detailVal = v; },
  };

  const element: PerfOverlayElementLike = {
    hidden: true,
    title: '',
    dataset: {},
    querySelector<T extends { textContent: string | null }>(selector: string): T | null {
      if (selector === '[data-perf-primary]') return primaryEl as unknown as T;
      if (selector === '[data-perf-detail]') return detailEl as unknown as T;
      return null;
    },
  };

  return {
    element,
    get primaryText() { return primaryVal; },
    get detailText() { return detailVal; },
    get primaryWrites() { return primaryWrites; },
    get detailWrites() { return detailWrites; },
  };
}

describe('PerfTelemetry rolling ring buffer & exact percentiles (#459)', () => {
  it('returns clean empty defaults before any frame is recorded', () => {
    const telemetry = new PerfTelemetry();
    telemetry.setBackend('webgpu', 'nvidia / lovelace', false);
    const snap = telemetry.snapshot();

    expect(snap.sampleCount).toBe(0);
    expect(snap.windowSize).toBe(DEFAULT_FRAME_WINDOW);
    expect(snap.fps).toBe(0);
    expect(snap.frameMs).toEqual({ avg: 0, p50: 0, p95: 0, p99: 0, max: 0 });
    expect(snap.droppedFrames).toBe(0);
    expect(snap.jankFrames).toBe(0);
    expect(snap.severeHitches).toBe(0);
    expect(snap.topPhase).toBe('render');
    expect(snap.counters.backend).toBe('webgpu');
    expect(snap.counters.adapter).toBe('nvidia / lovelace');
    expect(snap.counters.isFallbackAdapter).toBe(false);
    expect(snap.worstSecond).toBeNull();
    expect(snap.sessionPeak).toBeNull();
    expect(snap.history).toEqual([]);
  });

  it('computes exact nearest-rank p50, p95, p99, max, and FPS across a 100-frame distribution', () => {
    const telemetry = new PerfTelemetry(120, 60);
    // Feed 1..100 ms in reverse order so sorting is genuinely exercised.
    let t = 0;
    for (let ms = 100; ms >= 1; ms--) {
      t += ms;
      telemetry.recordFrame(t, ms, 1, 0.2, 2, 3, 0.5);
    }
    const snap = telemetry.snapshot();
    expect(snap.sampleCount).toBe(100);
    expect(snap.frameMs.p50).toBe(50);
    expect(snap.frameMs.p95).toBe(95);
    expect(snap.frameMs.p99).toBe(99);
    expect(snap.frameMs.max).toBe(100);
    // Mean of 1..100 is 50.5 ms -> FPS = 1000 / 50.5 = 19.80198... -> 19.8
    expect(snap.frameMs.avg).toBe(50.5);
    expect(snap.fps).toBe(19.8);
    // Direct percentileFromSorted edge cases.
    expect(percentileFromSorted([], 0, 0.95)).toBe(0);
    expect(percentileFromSorted([16.5], 1, 0.5)).toBe(16.5);
    expect(percentileFromSorted([10, 20, 30, 40], 4, 0)).toBe(10);
    expect(percentileFromSorted([10, 20, 30, 40], 4, 1)).toBe(40);
  });

  it('rolls over the 120-frame ring cleanly so old hitches age out of the rolling window while session totals stay accurate', () => {
    const telemetry = new PerfTelemetry(120, 60);
    let now = 0;
    // Inject 10 severe hitches (60 ms) first.
    for (let i = 0; i < 10; i++) {
      now += 60;
      telemetry.updateCounters(120, 2400, 150, 45, 5, 2, 0, i + 1);
      telemetry.recordFrame(now, 60, 2, 0.5, 40, 12, 1);
    }
    let snap = telemetry.snapshot();
    expect(snap.sampleCount).toBe(10);
    expect(snap.droppedFrames).toBe(10);
    expect(snap.jankFrames).toBe(10);
    expect(snap.severeHitches).toBe(10);
    expect(snap.topPhase).toBe('views');
    expect(snap.sessionPeak?.frameMs).toBe(60);
    expect(snap.sessionPeak?.topPhase).toBe('views');

    // Now push 120 clean 60 Hz frames (16.6667 ms) so all 10 hitches completely roll out of the window.
    for (let i = 0; i < 120; i++) {
      now += 1000 / 60;
      telemetry.updateCounters(85, 1700, 90, 20, 0, 0, 0, 20 + i);
      telemetry.recordFrame(now, 1000 / 60, 0.8, 0.1, 1.5, 3.2, 0.3);
    }
    snap = telemetry.snapshot();
    expect(snap.sampleCount).toBe(120);
    expect(snap.fps).toBeCloseTo(60, 1);
    expect(snap.frameMs.avg).toBeCloseTo(16.67, 1);
    expect(snap.frameMs.p50).toBeCloseTo(16.67, 1);
    expect(snap.frameMs.p95).toBeCloseTo(16.67, 1);
    expect(snap.frameMs.p99).toBeCloseTo(16.67, 1);
    expect(snap.frameMs.max).toBeCloseTo(16.67, 1);
    expect(snap.droppedFrames).toBe(0);
    expect(snap.jankFrames).toBe(0);
    expect(snap.severeHitches).toBe(0);
    expect(snap.topPhase).toBe('render');
    // Session totals and peak preserve the earlier hitches even after window rollover.
    expect(snap.totals.frames).toBe(130);
    expect(snap.totals.droppedFrames).toBe(10);
    expect(snap.totals.jankFrames).toBe(10);
    expect(snap.totals.severeHitches).toBe(10);
    expect(snap.sessionPeak?.frameMs).toBe(60);
    expect(snap.sessionPeak?.tick).toBe(1);
  });

  it('classifies dropped (>25ms), jank (>33ms), and severe hitch (>50ms) thresholds accurately', () => {
    const telemetry = new PerfTelemetry(20, 60);
    const deltas = [
      16.6,
      DROPPED_FRAME_MS,        // exact 25 ms is NOT dropped (> 25)
      DROPPED_FRAME_MS + 0.5,  // 25.5 ms -> dropped
      JANK_FRAME_MS,           // exact 33 ms -> dropped, NOT jank (> 33)
      JANK_FRAME_MS + 1,       // 34 ms -> dropped + jank
      SEVERE_HITCH_MS,         // exact 50 ms -> dropped + jank, NOT severe (> 50)
      SEVERE_HITCH_MS + 2,     // 52 ms -> dropped + jank + severe
    ];
    let t = 0;
    for (const ms of deltas) {
      t += ms;
      telemetry.recordFrame(t, ms, 1, 0, 1, 1, 0);
    }
    const snap = telemetry.snapshot();
    expect(snap.droppedFrames).toBe(5);
    expect(snap.jankFrames).toBe(3);
    expect(snap.severeHitches).toBe(1);
    expect(snap.totals).toEqual({
      frames: 7,
      droppedFrames: 5,
      jankFrames: 3,
      severeHitches: 1,
    });
  });

  it('identifies each of the 5 phases (render, views, sim, hash, hud) as topPhase when dominant', () => {
    const cases: Array<{ phase: 'render' | 'views' | 'sim' | 'hash' | 'hud'; tuple: [number, number, number, number, number] }> = [
      { phase: 'sim', tuple: [9.5, 0.2, 1.0, 2.0, 0.3] },
      { phase: 'hash', tuple: [0.5, 8.0, 1.0, 2.0, 0.3] },
      { phase: 'views', tuple: [0.5, 0.2, 11.2, 2.0, 0.3] },
      { phase: 'render', tuple: [0.5, 0.2, 1.0, 14.0, 0.3] },
      { phase: 'hud', tuple: [0.5, 0.2, 1.0, 2.0, 12.5] },
    ];
    for (const c of cases) {
      const telemetry = new PerfTelemetry(16, 10);
      const [sim, hash, views, render, hud] = c.tuple;
      telemetry.recordFrame(16.6, 16.6, sim, hash, views, render, hud);
      const snap = telemetry.snapshot();
      expect(snap.topPhase).toBe(c.phase);
      expect(snap.phases[c.phase].avgMs).toBeCloseTo(Math.max(...c.tuple), 1);
      expect(snap.phases[c.phase].maxMs).toBeCloseTo(Math.max(...c.tuple), 1);
    }
  });

  it('handles stepRafDelta, resetFrameAnchor on tab-hide, and ignores invalid/non-positive frame deltas', () => {
    const telemetry = new PerfTelemetry();
    expect(telemetry.stepRafDelta(1000)).toBeNull(); // first frame anchors only
    expect(telemetry.stepRafDelta(1016.5)).toBeCloseTo(16.5, 5);
    expect(telemetry.stepRafDelta(1016.5)).toBeNull(); // zero delta ignored
    expect(telemetry.stepRafDelta(1010)).toBeNull(); // backward clock ignored
    telemetry.resetFrameAnchor();
    expect(telemetry.stepRafDelta(45000)).toBeNull(); // post-background resume does not fake a 44s hitch
    expect(telemetry.stepRafDelta(45016.7)).toBeCloseTo(16.7, 5);

    // Invalid recordFrame inputs are silently ignored without poisoning averages.
    telemetry.recordFrame(100, 0, 1, 1, 1, 1, 1);
    telemetry.recordFrame(100, -5, 1, 1, 1, 1, 1);
    telemetry.recordFrame(100, Number.NaN, 1, 1, 1, 1, 1);
    telemetry.recordFrame(100, Number.POSITIVE_INFINITY, 1, 1, 1, 1, 1);
    expect(telemetry.snapshot().sampleCount).toBe(0);
  });
});

describe('PerfTelemetry 60-second history ring & worst-second tracking (#459)', () => {
  it('commits 1-second buckets, wraps cleanly past 60 seconds in chronological order, and pinpoints worstSecond', () => {
    const telemetry = new PerfTelemetry(120, DEFAULT_HISTORY_SECONDS);
    let now = 0;

    // Simulate 65 full seconds (65 * 50 frames at 20 ms = 1000 ms each).
    // Inject a big sim+hash spike during second #42 (tick 420), and an even bigger
    // early spike during second #2 (which must roll OUT once 65 seconds elapse!).
    for (let sec = 1; sec <= 65; sec++) {
      for (let f = 0; f < 50; f++) {
        const isOldSpikedFrame = sec === 2 && f === 10;
        const isRetainedSpikedFrame = sec === 42 && f === 25;
        const frameMs = isOldSpikedFrame ? 140 : isRetainedSpikedFrame ? 88 : 20;
        now += frameMs;
        telemetry.updateCounters(
          isRetainedSpikedFrame ? 240 : 90,
          1800,
          120,
          60,
          12,
          isRetainedSpikedFrame ? 9 : 1,
          0,
          sec * 10,
        );
        telemetry.recordFrame(
          now,
          frameMs,
          isRetainedSpikedFrame ? 45 : 1,
          isRetainedSpikedFrame ? 25 : 0.2,
          isOldSpikedFrame ? 120 : 2,
          3,
          0.4,
        );
      }
    }

    const snap = telemetry.snapshot();
    // Ring holds exactly 60 seconds (seconds 6..65), strictly oldest -> newest.
    expect(snap.history).toHaveLength(60);
    for (let i = 1; i < snap.history.length; i++) {
      expect(snap.history[i].atMs).toBeGreaterThan(snap.history[i - 1].atMs);
      expect(snap.history[i].tick).toBeGreaterThanOrEqual(snap.history[i - 1].tick);
    }
    expect(snap.history[0].tick).toBeGreaterThanOrEqual(60);
    expect(snap.history[snap.history.length - 1].tick).toBe(650);

    // Worst second in the retained 60s window must be second #42 (tick 420), NOT rolled-out second #2.
    expect(snap.worstSecond).not.toBeNull();
    expect(snap.worstSecond!.tick).toBe(420);
    expect(snap.worstSecond!.maxFrameMs).toBe(88);
    expect(snap.worstSecond!.severeHitches).toBe(1);
    expect(snap.worstSecond!.drawCalls).toBe(240);
    expect(snap.worstSecond!.pendingTicks).toBe(9);
    // Session peak still remembers the all-time 140 ms spike from second #2!
    expect(snap.sessionPeak).not.toBeNull();
    expect(snap.sessionPeak!.frameMs).toBe(140);
    expect(snap.sessionPeak!.topPhase).toBe('views');
  });
});

describe('PerfOverlay formatting, 4 Hz throttling, URL parsing, and zero-DOM-work when hidden (#459)', () => {
  it('parses ?fps URL parameter accurately', () => {
    expect(parseFpsUrlParam('')).toBe(false);
    expect(parseFpsUrlParam('?map=arabia&seed=7')).toBe(false);
    expect(parseFpsUrlParam('?fps=0')).toBe(false);
    expect(parseFpsUrlParam('?fps=false')).toBe(false);
    expect(parseFpsUrlParam('?fps=1')).toBe(true);
    expect(parseFpsUrlParam('?map=arabia&fps=1')).toBe(true);
    expect(parseFpsUrlParam('?fps=true')).toBe(true);
    expect(parseFpsUrlParam('?fps=on')).toBe(true);
    expect(parseFpsUrlParam('?fps')).toBe(true);
  });

  it('formats crisp tabular HUD lines and multi-line console reports across backends & health tiers', () => {
    const summary = createEmptyRollingSummary();
    summary.backend = 'webgpu';
    summary.drawCalls = 92;
    summary.pendingTicks = 1;
    expect(formatPerfOverlay(summary).tier).toBe('idle');
    expect(formatPerfOverlay(summary).primary).toContain('-- FPS');
    expect(formatPerfOverlay(summary).primary).toContain('WebGPU');

    const telemetry = new PerfTelemetry();
    telemetry.setBackend('webgpu', 'nvidia / rtx-5000-ada', false);
    telemetry.updateCounters(92, 1840, 110, 48, 6, 1, 0, 500);
    let now = 0;
    for (let i = 0; i < 60; i++) {
      now += 16.72;
      telemetry.recordFrame(now, 16.72, 0.9, 0.1, 2.1, 3.4, 0.4);
    }
    telemetry.fillSummary(summary);
    const good = formatPerfOverlay(summary);
    expect(good.tier).toBe('good');
    expect(good.primary).toBe('59.8 FPS · p95 16.7ms · WebGPU · 92 dc · sim 0.9 / views 2.1 / gpu 3.4ms · q:1');
    expect(good.detail).toContain('p50 16.7');
    expect(good.detail).toContain('110v 48u 6p');
    expect(good.detail).toContain('top: render');

    // Software fallback WebGPU & resync count surface cleanly.
    summary.isFallbackAdapter = true;
    summary.resyncs = 2;
    summary.fps = 24.5;
    summary.p95Ms = 48.2;
    const bad = formatPerfOverlay(summary);
    expect(bad.tier).toBe('bad');
    expect(bad.primary).toContain('WebGPU (SW)');
    expect(bad.primary).toContain('r:2');

    // Multi-line report includes renderer, phases, hitches, and worst second.
    const report = formatPerfReport(telemetry.snapshot());
    expect(report).toContain('[Perf] 59.8 FPS');
    expect(report).toContain('nvidia / rtx-5000-ada');
    expect(report).toContain('[Phases avg/max ms] top=render');
    expect(report).toContain('[Worst 1s in last 1s]');
    expect(report).toContain('[Session Peak]');
  });

  it('performs zero DOM writes when hidden and strictly throttles visible updates to 4 Hz (250 ms)', () => {
    const telemetry = new PerfTelemetry();
    telemetry.setBackend('webgpu', 'nvidia', false);
    const stub = makeOverlayStub();
    const overlay = new PerfOverlay({ element: stub.element, visible: false, intervalMs: 250 });

    expect(overlay.visible).toBe(false);
    expect(stub.element.hidden).toBe(true);

    // 120 frames while hidden: ZERO DOM updates!
    let now = 0;
    for (let i = 0; i < 120; i++) {
      now += 16.67;
      telemetry.updateCounters(90 + (i % 5), 1800, 100, 30, 0, 0, 0, i);
      telemetry.recordFrame(now, 16.67, 0.8, 0.1, 2.0, 3.0, 0.2);
      expect(overlay.maybeUpdate(now, telemetry)).toBe(false);
    }
    expect(stub.primaryWrites).toBe(0);
    expect(stub.detailWrites).toBe(0);

    // Show overlay: paints immediately once.
    overlay.setVisible(true, telemetry, now);
    expect(stub.element.hidden).toBe(false);
    expect(stub.primaryWrites).toBe(1);
    expect(stub.detailWrites).toBe(1);
    expect(stub.element.dataset.tier).toBe('good');

    // Run 60 more frames over 1000 ms (varying drawCalls so formatted text changes on every refresh):
    // at 250 ms interval, exactly 4 refreshes should trigger (not 60!).
    let refreshed = 0;
    for (let i = 1; i <= 60; i++) {
      now += 16.67;
      telemetry.updateCounters(100 + i, 2000, 100, 30, 0, 0, 0, 120 + i);
      telemetry.recordFrame(now, 16.67, 0.8, 0.1, 2.0, 3.0, 0.2);
      if (overlay.maybeUpdate(now, telemetry)) refreshed++;
    }
    expect(refreshed).toBe(4);
    expect(stub.primaryWrites).toBe(5); // 1 initial + 4 at 4 Hz

    // Dirty check suppresses redundant DOM writes when the rendered metrics are unchanged.
    const writesBeforeSteady = stub.primaryWrites;
    now += 300;
    expect(overlay.maybeUpdate(now, telemetry)).toBe(true);
    expect(stub.primaryWrites).toBe(writesBeforeSteady);

    // HMR re-attach to a fresh DOM element preserves visibility and immediately populates it.
    const freshStub = makeOverlayStub();
    overlay.attach(freshStub.element, telemetry, now);
    expect(freshStub.element.hidden).toBe(false);
    expect(freshStub.primaryWrites).toBe(1);
    expect(freshStub.primaryText).toContain('FPS');

    // Toggling off hides cleanly and resumes zero DOM work.
    expect(overlay.toggle()).toBe(false);
    expect(freshStub.element.hidden).toBe(true);
    now += 500;
    expect(overlay.maybeUpdate(now, telemetry)).toBe(false);
    expect(freshStub.primaryWrites).toBe(1);
  });
});

describe('Zero-allocation steady-state sampling & /__debug perf payload (#459)', () => {
  it('keeps fixed TypedArray backing buffers identical and stays well under 0.05 ms/frame across 50,000 steady-state frames', () => {
    const telemetry = new PerfTelemetry(120, 60);
    telemetry.setBackend('webgpu', 'nvidia / lovelace', false);
    const stub = makeOverlayStub();
    const overlay = new PerfOverlay({ element: stub.element, visible: false });

    // Capture exact TypedArray references before steady-state loop.
    const initialBuffers = telemetry.backingBuffers;
    expect(initialBuffers.length).toBeGreaterThan(10);
    for (const view of initialBuffers) {
      expect(ArrayBuffer.isView(view)).toBe(true);
    }

    const iterations = 50_000;
    const t0 = performance.now();
    let now = 0;
    for (let i = 0; i < iterations; i++) {
      const frameMs = (i & 63) === 0 ? 28.5 : 16.67;
      now += frameMs;
      telemetry.updateCounters(96, 1920, 120, 50, 4, 1, 0, i);
      telemetry.recordFrame(now, frameMs, 0.9, 0.1, 2.1, 3.4, 0.3);
      overlay.maybeUpdate(now, telemetry);
    }
    const elapsedMs = performance.now() - t0;
    const perFrameMs = elapsedMs / iterations;

    // Backing TypedArray instances & underlying ArrayBuffers must never be reallocated.
    const finalBuffers = telemetry.backingBuffers;
    expect(finalBuffers).toHaveLength(initialBuffers.length);
    for (let i = 0; i < initialBuffers.length; i++) {
      expect(finalBuffers[i]).toBe(initialBuffers[i]);
      expect(finalBuffers[i].buffer).toBe(initialBuffers[i].buffer);
    }

    // Must stay far below the 0.05 ms/frame budget even under CI CPU load.
    expect(perFrameMs).toBeLessThan(0.05);
    expect(telemetry.snapshot().totals.frames).toBe(iterations);
    expect(telemetry.snapshot().history).toHaveLength(60);
  });

  it('merges rolling telemetry and 60-second history cleanly into /__debug {"type":"perf"} without dropping existing renderer stats', () => {
    const telemetry = new PerfTelemetry();
    telemetry.setBackend('webgpu', 'nvidia / lovelace', false);
    let now = 0;
    for (let i = 0; i < 65; i++) {
      now += 16.67;
      telemetry.updateCounters(112, 2240, 88, 35, 3, 2, 1, 100 + i);
      telemetry.recordFrame(now, 16.67, 0.9, 0.15, 2.2, 3.1, 0.35);
    }

    const fakeRenderer = {
      backend: { isWebGPUBackend: true },
      info: {
        render: { drawCalls: 112, triangles: 2240 },
        memory: { geometries: 42, textures: 18 },
      },
    } as never;

    const payload = buildDebugPerfPayload(
      fakeRenderer,
      88,
      { adapterDesc: 'nvidia / lovelace', isFallbackAdapter: false },
      telemetry.snapshot(),
    );

    // Existing /__debug perf fields preserved.
    expect(payload.backend).toBe('webgpu');
    expect(payload.drawCalls).toBe(112);
    expect(payload.triangles).toBe(2240);
    expect(payload.viewsCount).toBe(88);
    expect(payload.adapterDesc).toBe('nvidia / lovelace');
    expect(payload.isFallbackAdapter).toBe(false);
    expect(payload.geometries).toBe(42);
    expect(payload.textures).toBe(18);

    // New structured telemetry + history ring fields present.
    expect(payload.fps).toBeCloseTo(60, 0);
    expect(payload.frameMs?.p95).toBeCloseTo(16.67, 1);
    expect(payload.topPhase).toBe('render');
    expect(payload.counters?.pendingTicks).toBe(2);
    expect(payload.counters?.resyncs).toBe(1);
    expect(payload.history?.length).toBe(1);
    expect(payload.worstSecond?.tick).toBeGreaterThanOrEqual(100);
  });
});
