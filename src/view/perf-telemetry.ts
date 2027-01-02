/**
 * Real-time framerate and frame-budget telemetry for Open Empires Lab (#459).
 *
 * Design goals:
 * - Zero per-frame heap allocations in the steady-state animation loop
 *   (fixed-size pre-allocated TypedArray ring buffers for both the 120-frame
 *   rolling window and the 60-second history ring).
 * - < 0.05 ms/frame total instrumentation overhead.
 * - Unobtrusive AoE2:DE-style F11 HUD overlay updating at 4 Hz (250 ms) only
 *   when visible, with zero DOM work when hidden and zero layout reflow.
 * - 100% presentation/diagnostics only — zero simulation or wire-protocol impact.
 */

export const DEFAULT_FRAME_WINDOW = 120;
export const DEFAULT_HISTORY_SECONDS = 60;
export const DEFAULT_OVERLAY_INTERVAL_MS = 250;

/** Frame delta thresholds in milliseconds. */
export const DROPPED_FRAME_MS = 25;
export const JANK_FRAME_MS = 33;
export const SEVERE_HITCH_MS = 50;

export const PERF_PHASES = ['render', 'views', 'sim', 'hash', 'hud'] as const;
export type PerfPhase = typeof PERF_PHASES[number];
export type PerfBackend = 'webgpu' | 'webgl2';
export type PerfHealthTier = 'idle' | 'good' | 'warn' | 'bad';

export interface PerfPhaseStats {
  avgMs: number;
  maxMs: number;
}

export interface PerfSecondSample {
  /** Monotonic timestamp (ms) when this 1-second window closed. */
  atMs: number;
  /** Simulation tick at the close of this second. */
  tick: number;
  /** Real measured frames per second during this second. */
  fps: number;
  /** Average requestAnimationFrame delta (ms). */
  avgFrameMs: number;
  /** Worst requestAnimationFrame delta (ms) in this second. */
  maxFrameMs: number;
  /** Frames exceeding DROPPED_FRAME_MS (25 ms) in this second. */
  droppedFrames: number;
  /** Frames exceeding JANK_FRAME_MS (33 ms) in this second. */
  jankFrames: number;
  /** Frames exceeding SEVERE_HITCH_MS (50 ms) in this second. */
  severeHitches: number;
  /** Dominant frame-budget contributor during this second. */
  topPhase: PerfPhase;
  /** Per-phase average duration (ms) during this second. */
  phases: {
    simMs: number;
    hashMs: number;
    viewsMs: number;
    renderMs: number;
    hudMs: number;
  };
  /** Peak draw call count observed in this second. */
  drawCalls: number;
  /** Peak pending tick backlog observed in this second. */
  pendingTicks: number;
}

export interface PerfPeakHitch {
  atMs: number;
  tick: number;
  frameMs: number;
  topPhase: PerfPhase;
  drawCalls: number;
  pendingTicks: number;
}

export interface PerfCounters {
  drawCalls: number;
  triangles: number;
  views: number;
  units: number;
  projectiles: number;
  pendingTicks: number;
  resyncs: number;
  tick: number;
  backend: PerfBackend;
  adapter: string;
  isFallbackAdapter: boolean;
}

export interface PerfTelemetrySnapshot {
  sampleCount: number;
  windowSize: number;
  fps: number;
  frameMs: {
    avg: number;
    p50: number;
    p95: number;
    p99: number;
    max: number;
  };
  droppedFrames: number;
  jankFrames: number;
  severeHitches: number;
  totals: {
    frames: number;
    droppedFrames: number;
    jankFrames: number;
    severeHitches: number;
  };
  topPhase: PerfPhase;
  phases: {
    sim: PerfPhaseStats;
    hash: PerfPhaseStats;
    views: PerfPhaseStats;
    render: PerfPhaseStats;
    hud: PerfPhaseStats;
  };
  counters: PerfCounters;
  worstSecond: PerfSecondSample | null;
  sessionPeak: PerfPeakHitch | null;
  history: PerfSecondSample[];
}

export interface PerfFrameSampleInput {
  nowMs: number;
  frameMs: number;
  simMs?: number;
  hashMs?: number;
  viewsMs?: number;
  renderMs?: number;
  hudMs?: number;
  drawCalls?: number;
  triangles?: number;
  views?: number;
  units?: number;
  projectiles?: number;
  pendingTicks?: number;
  resyncs?: number;
  tick?: number;
}

export interface PerfOverlayDisplay {
  primary: string;
  detail: string;
  tier: PerfHealthTier;
}

/** Mutable scratch summary used internally by the 4 Hz HUD overlay to avoid per-update snapshot allocations. */
export interface PerfRollingSummary {
  sampleCount: number;
  fps: number;
  avgMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
  droppedFrames: number;
  jankFrames: number;
  severeHitches: number;
  topPhase: PerfPhase;
  simAvgMs: number;
  simMaxMs: number;
  hashAvgMs: number;
  hashMaxMs: number;
  viewsAvgMs: number;
  viewsMaxMs: number;
  renderAvgMs: number;
  renderMaxMs: number;
  hudAvgMs: number;
  hudMaxMs: number;
  drawCalls: number;
  triangles: number;
  views: number;
  units: number;
  projectiles: number;
  pendingTicks: number;
  resyncs: number;
  tick: number;
  backend: PerfBackend;
  adapter: string;
  isFallbackAdapter: boolean;
}

const round2 = (value: number): number => Math.round(value * 100) / 100;
const sanitizeMs = (value: number): number => (Number.isFinite(value) && value > 0 ? value : 0);
const sanitizeCount = (value: number): number => (Number.isFinite(value) && value > 0 ? Math.round(value) : 0);

/** Nearest-rank percentile on a non-empty ascending numeric array. */
export function percentileFromSorted(sorted: ArrayLike<number>, length: number, fraction: number): number {
  if (length <= 0) return 0;
  const clamped = fraction <= 0 ? 0 : fraction >= 1 ? 1 : fraction;
  const index = Math.min(length - 1, Math.max(0, Math.ceil(clamped * length) - 1));
  return sorted[index];
}

/** Parse `?fps=1` / `?fps=true` / `?fps=on` URL query toggle. */
export function parseFpsUrlParam(search: string): boolean {
  const value = new URLSearchParams(search).get('fps');
  if (value === null) return false;
  const normalized = value.trim().toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'yes' || normalized === 'on' || normalized === '';
}

function pickTopPhaseIdx(render: number, views: number, sim: number, hash: number, hud: number): number {
  let bestIdx = 0;
  let bestVal = render;
  if (views > bestVal) { bestVal = views; bestIdx = 1; }
  if (sim > bestVal) { bestVal = sim; bestIdx = 2; }
  if (hash > bestVal) { bestVal = hash; bestIdx = 3; }
  if (hud > bestVal) { bestVal = hud; bestIdx = 4; }
  return bestIdx;
}

/**
 * Fixed-size, zero-allocation rolling framerate and frame-budget telemetry collector.
 *
 * Hot path: call `stepRafDelta(now)`, `updateCounters(...)`, and `recordFrame(...)`
 * using primitive numbers only — no objects or arrays are allocated per frame or
 * per 1-second history rollover.
 */
export class PerfTelemetry {
  readonly windowSize: number;
  readonly historySize: number;

  // Rolling 120-frame typed ring buffers (zero per-frame allocations).
  private readonly frameBuf: Float32Array;
  private readonly simBuf: Float32Array;
  private readonly hashBuf: Float32Array;
  private readonly viewsBuf: Float32Array;
  private readonly renderBuf: Float32Array;
  private readonly hudBuf: Float32Array;
  private readonly sortScratch: Float32Array;
  private writeIdx = 0;
  private count = 0;

  // rAF delta anchor (reset on tab backgrounding so tab switches never fake a hitch).
  private lastRafMs = -1;

  // Live counters (primitive scalars).
  private drawCalls = 0;
  private triangles = 0;
  private views = 0;
  private units = 0;
  private projectiles = 0;
  private pendingTicks = 0;
  private resyncs = 0;
  private tick = 0;
  private backend: PerfBackend = 'webgl2';
  private adapter = '';
  private isFallbackAdapter = false;

  // Cumulative session counters.
  private totalFrames = 0;
  private totalDropped = 0;
  private totalJank = 0;
  private totalSevere = 0;

  // Single worst frame observed since start/reset.
  private hasSessionPeak = false;
  private peakFrameMs = 0;
  private peakAtMs = 0;
  private peakTick = 0;
  private peakTopPhaseIdx = 0;
  private peakDrawCalls = 0;
  private peakPendingTicks = 0;

  // Current open 1-second bucket accumulators.
  private secStartMs = -1;
  private secFrames = 0;
  private secFrameSum = 0;
  private secMaxFrameMs = 0;
  private secDropped = 0;
  private secJank = 0;
  private secSevere = 0;
  private secSimSum = 0;
  private secHashSum = 0;
  private secViewsSum = 0;
  private secRenderSum = 0;
  private secHudSum = 0;
  private secMaxDrawCalls = 0;
  private secMaxPendingTicks = 0;

  // Fixed-size 60-second history ring backed purely by TypedArrays (zero rollover allocations).
  private readonly histAtMs: Float64Array;
  private readonly histTick: Int32Array;
  private readonly histFps: Float32Array;
  private readonly histAvgMs: Float32Array;
  private readonly histMaxMs: Float32Array;
  private readonly histDropped: Uint16Array;
  private readonly histJank: Uint16Array;
  private readonly histSevere: Uint16Array;
  private readonly histSimMs: Float32Array;
  private readonly histHashMs: Float32Array;
  private readonly histViewsMs: Float32Array;
  private readonly histRenderMs: Float32Array;
  private readonly histHudMs: Float32Array;
  private readonly histDrawCalls: Uint32Array;
  private readonly histPendingTicks: Uint32Array;
  private readonly histTopPhase: Uint8Array;
  private histWriteIdx = 0;
  private histCount = 0;

  constructor(windowSize = DEFAULT_FRAME_WINDOW, historySize = DEFAULT_HISTORY_SECONDS) {
    this.windowSize = Math.max(1, Math.floor(windowSize));
    this.historySize = Math.max(1, Math.floor(historySize));

    this.frameBuf = new Float32Array(this.windowSize);
    this.simBuf = new Float32Array(this.windowSize);
    this.hashBuf = new Float32Array(this.windowSize);
    this.viewsBuf = new Float32Array(this.windowSize);
    this.renderBuf = new Float32Array(this.windowSize);
    this.hudBuf = new Float32Array(this.windowSize);
    this.sortScratch = new Float32Array(this.windowSize);

    this.histAtMs = new Float64Array(this.historySize);
    this.histTick = new Int32Array(this.historySize);
    this.histFps = new Float32Array(this.historySize);
    this.histAvgMs = new Float32Array(this.historySize);
    this.histMaxMs = new Float32Array(this.historySize);
    this.histDropped = new Uint16Array(this.historySize);
    this.histJank = new Uint16Array(this.historySize);
    this.histSevere = new Uint16Array(this.historySize);
    this.histSimMs = new Float32Array(this.historySize);
    this.histHashMs = new Float32Array(this.historySize);
    this.histViewsMs = new Float32Array(this.historySize);
    this.histRenderMs = new Float32Array(this.historySize);
    this.histHudMs = new Float32Array(this.historySize);
    this.histDrawCalls = new Uint32Array(this.historySize);
    this.histPendingTicks = new Uint32Array(this.historySize);
    this.histTopPhase = new Uint8Array(this.historySize);
  }

  /** Set renderer backend and WebGPU adapter metadata once at startup (or on backend change). */
  setBackend(backend: PerfBackend, adapter = '', isFallbackAdapter = false): void {
    this.backend = backend;
    this.adapter = adapter;
    this.isFallbackAdapter = Boolean(isFallbackAdapter);
  }

  /**
   * Compute the raw requestAnimationFrame delta from consecutive rAF timestamps.
   * Returns `null` on the first frame or immediately after `resetFrameAnchor()`.
   */
  stepRafDelta(nowMs: number): number | null {
    if (!Number.isFinite(nowMs)) return null;
    if (this.lastRafMs < 0) {
      this.lastRafMs = nowMs;
      return null;
    }
    const delta = nowMs - this.lastRafMs;
    this.lastRafMs = nowMs;
    return delta > 0 ? delta : null;
  }

  /** Clear the rAF timestamp anchor (e.g. when the page hides) so resume never fakes a hitch. */
  resetFrameAnchor(): void {
    this.lastRafMs = -1;
  }

  /** Update live per-frame counters using primitive numbers (zero allocations). */
  updateCounters(
    drawCalls: number,
    triangles: number,
    views: number,
    units: number,
    projectiles: number,
    pendingTicks: number,
    resyncs: number,
    tick: number,
  ): void {
    this.drawCalls = sanitizeCount(drawCalls);
    this.triangles = sanitizeCount(triangles);
    this.views = sanitizeCount(views);
    this.units = sanitizeCount(units);
    this.projectiles = sanitizeCount(projectiles);
    this.pendingTicks = sanitizeCount(pendingTicks);
    this.resyncs = sanitizeCount(resyncs);
    this.tick = sanitizeCount(tick);
  }

  /**
   * Record one animation frame into the rolling ring buffer and current 1-second bucket.
   * Strictly zero heap allocations (even on 1-second history rollover).
   */
  recordFrame(
    nowMs: number,
    frameMs: number,
    simMs = 0,
    hashMs = 0,
    viewsMs = 0,
    renderMs = 0,
    hudMs = 0,
  ): void {
    if (!Number.isFinite(frameMs) || frameMs <= 0) return;
    const safeNow = Number.isFinite(nowMs) ? nowMs : 0;
    const safeSim = sanitizeMs(simMs);
    const safeHash = sanitizeMs(hashMs);
    const safeViews = sanitizeMs(viewsMs);
    const safeRender = sanitizeMs(renderMs);
    const safeHud = sanitizeMs(hudMs);

    const idx = this.writeIdx;
    this.frameBuf[idx] = frameMs;
    this.simBuf[idx] = safeSim;
    this.hashBuf[idx] = safeHash;
    this.viewsBuf[idx] = safeViews;
    this.renderBuf[idx] = safeRender;
    this.hudBuf[idx] = safeHud;
    this.writeIdx = idx + 1 >= this.windowSize ? 0 : idx + 1;
    if (this.count < this.windowSize) this.count++;

    this.totalFrames++;
    const isDropped = frameMs > DROPPED_FRAME_MS;
    const isJank = frameMs > JANK_FRAME_MS;
    const isSevere = frameMs > SEVERE_HITCH_MS;
    if (isDropped) this.totalDropped++;
    if (isJank) this.totalJank++;
    if (isSevere) this.totalSevere++;

    if (!this.hasSessionPeak || frameMs > this.peakFrameMs) {
      this.hasSessionPeak = true;
      this.peakFrameMs = frameMs;
      this.peakAtMs = safeNow;
      this.peakTick = this.tick;
      this.peakTopPhaseIdx = pickTopPhaseIdx(safeRender, safeViews, safeSim, safeHash, safeHud);
      this.peakDrawCalls = this.drawCalls;
      this.peakPendingTicks = this.pendingTicks;
    }

    // Update current 1-second bucket.
    if (this.secStartMs < 0) {
      this.secStartMs = Math.max(0, safeNow - frameMs);
    } else if (safeNow < this.secStartMs) {
      this.secStartMs = safeNow;
    }

    this.secFrames++;
    this.secFrameSum += frameMs;
    if (frameMs > this.secMaxFrameMs) this.secMaxFrameMs = frameMs;
    if (isDropped) this.secDropped++;
    if (isJank) this.secJank++;
    if (isSevere) this.secSevere++;
    this.secSimSum += safeSim;
    this.secHashSum += safeHash;
    this.secViewsSum += safeViews;
    this.secRenderSum += safeRender;
    this.secHudSum += safeHud;
    if (this.drawCalls > this.secMaxDrawCalls) this.secMaxDrawCalls = this.drawCalls;
    if (this.pendingTicks > this.secMaxPendingTicks) this.secMaxPendingTicks = this.pendingTicks;

    if (safeNow - this.secStartMs >= 1000) {
      this.commitSecondBucket(safeNow);
    }
  }

  /** Named-field convenience wrapper (ideal for unit tests and non-hot callers). */
  recordFrameSample(sample: PerfFrameSampleInput): void {
    this.updateCounters(
      sample.drawCalls ?? this.drawCalls,
      sample.triangles ?? this.triangles,
      sample.views ?? this.views,
      sample.units ?? this.units,
      sample.projectiles ?? this.projectiles,
      sample.pendingTicks ?? this.pendingTicks,
      sample.resyncs ?? this.resyncs,
      sample.tick ?? this.tick,
    );
    this.recordFrame(
      sample.nowMs,
      sample.frameMs,
      sample.simMs ?? 0,
      sample.hashMs ?? 0,
      sample.viewsMs ?? 0,
      sample.renderMs ?? 0,
      sample.hudMs ?? 0,
    );
  }

  private commitSecondBucket(atMs: number): void {
    const frames = this.secFrames;
    if (frames <= 0) {
      this.secStartMs = atMs;
      return;
    }
    const avgMs = this.secFrameSum / frames;
    const fps = avgMs > 0 ? 1000 / avgMs : 0;
    const h = this.histWriteIdx;

    this.histAtMs[h] = atMs;
    this.histTick[h] = this.tick;
    this.histFps[h] = fps;
    this.histAvgMs[h] = avgMs;
    this.histMaxMs[h] = this.secMaxFrameMs;
    this.histDropped[h] = this.secDropped > 65535 ? 65535 : this.secDropped;
    this.histJank[h] = this.secJank > 65535 ? 65535 : this.secJank;
    this.histSevere[h] = this.secSevere > 65535 ? 65535 : this.secSevere;
    this.histSimMs[h] = this.secSimSum / frames;
    this.histHashMs[h] = this.secHashSum / frames;
    this.histViewsMs[h] = this.secViewsSum / frames;
    this.histRenderMs[h] = this.secRenderSum / frames;
    this.histHudMs[h] = this.secHudSum / frames;
    this.histDrawCalls[h] = this.secMaxDrawCalls;
    this.histPendingTicks[h] = this.secMaxPendingTicks;
    this.histTopPhase[h] = pickTopPhaseIdx(
      this.secRenderSum,
      this.secViewsSum,
      this.secSimSum,
      this.secHashSum,
      this.secHudSum,
    );

    this.histWriteIdx = h + 1 >= this.historySize ? 0 : h + 1;
    if (this.histCount < this.historySize) this.histCount++;

    this.secStartMs = atMs;
    this.secFrames = 0;
    this.secFrameSum = 0;
    this.secMaxFrameMs = 0;
    this.secDropped = 0;
    this.secJank = 0;
    this.secSevere = 0;
    this.secSimSum = 0;
    this.secHashSum = 0;
    this.secViewsSum = 0;
    this.secRenderSum = 0;
    this.secHudSum = 0;
    this.secMaxDrawCalls = 0;
    this.secMaxPendingTicks = 0;
  }

  /**
   * Populate a caller-owned `PerfRollingSummary` in place (no snapshot or history
   * object allocations). Used by the 4 Hz HUD overlay.
   */
  fillSummary(out: PerfRollingSummary): PerfRollingSummary {
    const n = this.count;
    out.sampleCount = n;
    out.drawCalls = this.drawCalls;
    out.triangles = this.triangles;
    out.views = this.views;
    out.units = this.units;
    out.projectiles = this.projectiles;
    out.pendingTicks = this.pendingTicks;
    out.resyncs = this.resyncs;
    out.tick = this.tick;
    out.backend = this.backend;
    out.adapter = this.adapter;
    out.isFallbackAdapter = this.isFallbackAdapter;

    if (n === 0) {
      out.fps = 0;
      out.avgMs = 0;
      out.p50Ms = 0;
      out.p95Ms = 0;
      out.p99Ms = 0;
      out.maxMs = 0;
      out.droppedFrames = 0;
      out.jankFrames = 0;
      out.severeHitches = 0;
      out.topPhase = 'render';
      out.simAvgMs = 0; out.simMaxMs = 0;
      out.hashAvgMs = 0; out.hashMaxMs = 0;
      out.viewsAvgMs = 0; out.viewsMaxMs = 0;
      out.renderAvgMs = 0; out.renderMaxMs = 0;
      out.hudAvgMs = 0; out.hudMaxMs = 0;
      return out;
    }

    let frameSum = 0;
    let dropped = 0;
    let jank = 0;
    let severe = 0;
    let simSum = 0, simMax = 0;
    let hashSum = 0, hashMax = 0;
    let viewsSum = 0, viewsMax = 0;
    let renderSum = 0, renderMax = 0;
    let hudSum = 0, hudMax = 0;

    const frameBuf = this.frameBuf;
    const simBuf = this.simBuf;
    const hashBuf = this.hashBuf;
    const viewsBuf = this.viewsBuf;
    const renderBuf = this.renderBuf;
    const hudBuf = this.hudBuf;
    const scratch = this.sortScratch;

    for (let i = 0; i < n; i++) {
      const f = frameBuf[i];
      scratch[i] = f;
      frameSum += f;
      if (f > DROPPED_FRAME_MS) dropped++;
      if (f > JANK_FRAME_MS) jank++;
      if (f > SEVERE_HITCH_MS) severe++;

      const s = simBuf[i]; simSum += s; if (s > simMax) simMax = s;
      const ha = hashBuf[i]; hashSum += ha; if (ha > hashMax) hashMax = ha;
      const v = viewsBuf[i]; viewsSum += v; if (v > viewsMax) viewsMax = v;
      const r = renderBuf[i]; renderSum += r; if (r > renderMax) renderMax = r;
      const hu = hudBuf[i]; hudSum += hu; if (hu > hudMax) hudMax = hu;
    }

    if (n === this.windowSize) {
      scratch.sort();
    } else {
      scratch.subarray(0, n).sort();
    }

    const avgMs = frameSum / n;
    out.avgMs = avgMs;
    out.fps = avgMs > 0 ? 1000 / avgMs : 0;
    out.p50Ms = percentileFromSorted(scratch, n, 0.5);
    out.p95Ms = percentileFromSorted(scratch, n, 0.95);
    out.p99Ms = percentileFromSorted(scratch, n, 0.99);
    out.maxMs = scratch[n - 1];
    out.droppedFrames = dropped;
    out.jankFrames = jank;
    out.severeHitches = severe;
    out.topPhase = PERF_PHASES[pickTopPhaseIdx(renderSum, viewsSum, simSum, hashSum, hudSum)];

    out.simAvgMs = simSum / n; out.simMaxMs = simMax;
    out.hashAvgMs = hashSum / n; out.hashMaxMs = hashMax;
    out.viewsAvgMs = viewsSum / n; out.viewsMaxMs = viewsMax;
    out.renderAvgMs = renderSum / n; out.renderMaxMs = renderMax;
    out.hudAvgMs = hudSum / n; out.hudMaxMs = hudMax;
    return out;
  }

  private readHistoryEntry(slot: number): PerfSecondSample {
    return {
      atMs: round2(this.histAtMs[slot]),
      tick: this.histTick[slot],
      fps: round2(this.histFps[slot]),
      avgFrameMs: round2(this.histAvgMs[slot]),
      maxFrameMs: round2(this.histMaxMs[slot]),
      droppedFrames: this.histDropped[slot],
      jankFrames: this.histJank[slot],
      severeHitches: this.histSevere[slot],
      topPhase: PERF_PHASES[this.histTopPhase[slot]] ?? 'render',
      phases: {
        simMs: round2(this.histSimMs[slot]),
        hashMs: round2(this.histHashMs[slot]),
        viewsMs: round2(this.histViewsMs[slot]),
        renderMs: round2(this.histRenderMs[slot]),
        hudMs: round2(this.histHudMs[slot]),
      },
      drawCalls: this.histDrawCalls[slot],
      pendingTicks: this.histPendingTicks[slot],
    };
  }

  /** Return a complete JSON-serializable snapshot (for `window.__empiresPerf()` and `/__debug {"type":"perf"}`). */
  snapshot(): PerfTelemetrySnapshot {
    const summary = createEmptyRollingSummary();
    this.fillSummary(summary);

    const history: PerfSecondSample[] = [];
    let worstSecond: PerfSecondSample | null = null;
    const hCount = this.histCount;
    const startSlot = hCount < this.historySize ? 0 : this.histWriteIdx;
    for (let i = 0; i < hCount; i++) {
      const slot = (startSlot + i) % this.historySize;
      const entry = this.readHistoryEntry(slot);
      history.push(entry);
      if (
        worstSecond === null
        || entry.maxFrameMs > worstSecond.maxFrameMs
        || (entry.maxFrameMs === worstSecond.maxFrameMs && entry.avgFrameMs >= worstSecond.avgFrameMs)
      ) {
        worstSecond = entry;
      }
    }

    const sessionPeak: PerfPeakHitch | null = this.hasSessionPeak
      ? {
          atMs: round2(this.peakAtMs),
          tick: this.peakTick,
          frameMs: round2(this.peakFrameMs),
          topPhase: PERF_PHASES[this.peakTopPhaseIdx] ?? 'render',
          drawCalls: this.peakDrawCalls,
          pendingTicks: this.peakPendingTicks,
        }
      : null;

    return {
      sampleCount: summary.sampleCount,
      windowSize: this.windowSize,
      fps: round2(summary.fps),
      frameMs: {
        avg: round2(summary.avgMs),
        p50: round2(summary.p50Ms),
        p95: round2(summary.p95Ms),
        p99: round2(summary.p99Ms),
        max: round2(summary.maxMs),
      },
      droppedFrames: summary.droppedFrames,
      jankFrames: summary.jankFrames,
      severeHitches: summary.severeHitches,
      totals: {
        frames: this.totalFrames,
        droppedFrames: this.totalDropped,
        jankFrames: this.totalJank,
        severeHitches: this.totalSevere,
      },
      topPhase: summary.topPhase,
      phases: {
        sim: { avgMs: round2(summary.simAvgMs), maxMs: round2(summary.simMaxMs) },
        hash: { avgMs: round2(summary.hashAvgMs), maxMs: round2(summary.hashMaxMs) },
        views: { avgMs: round2(summary.viewsAvgMs), maxMs: round2(summary.viewsMaxMs) },
        render: { avgMs: round2(summary.renderAvgMs), maxMs: round2(summary.renderMaxMs) },
        hud: { avgMs: round2(summary.hudAvgMs), maxMs: round2(summary.hudMaxMs) },
      },
      counters: {
        drawCalls: summary.drawCalls,
        triangles: summary.triangles,
        views: summary.views,
        units: summary.units,
        projectiles: summary.projectiles,
        pendingTicks: summary.pendingTicks,
        resyncs: summary.resyncs,
        tick: summary.tick,
        backend: summary.backend,
        adapter: summary.adapter,
        isFallbackAdapter: summary.isFallbackAdapter,
      },
      worstSecond,
      sessionPeak,
      history,
    };
  }

  /** Clear all collected samples and history while keeping backend metadata. */
  reset(): void {
    this.writeIdx = 0;
    this.count = 0;
    this.lastRafMs = -1;
    this.totalFrames = 0;
    this.totalDropped = 0;
    this.totalJank = 0;
    this.totalSevere = 0;
    this.hasSessionPeak = false;
    this.peakFrameMs = 0;
    this.peakAtMs = 0;
    this.peakTick = 0;
    this.peakTopPhaseIdx = 0;
    this.peakDrawCalls = 0;
    this.peakPendingTicks = 0;
    this.secStartMs = -1;
    this.secFrames = 0;
    this.secFrameSum = 0;
    this.secMaxFrameMs = 0;
    this.secDropped = 0;
    this.secJank = 0;
    this.secSevere = 0;
    this.secSimSum = 0;
    this.secHashSum = 0;
    this.secViewsSum = 0;
    this.secRenderSum = 0;
    this.secHudSum = 0;
    this.secMaxDrawCalls = 0;
    this.secMaxPendingTicks = 0;
    this.histWriteIdx = 0;
    this.histCount = 0;
  }

  /** Exposed only for allocation/backing-buffer verification in tests. */
  get backingBuffers(): readonly ArrayBufferView[] {
    return [
      this.frameBuf, this.simBuf, this.hashBuf, this.viewsBuf, this.renderBuf, this.hudBuf, this.sortScratch,
      this.histAtMs, this.histTick, this.histFps, this.histAvgMs, this.histMaxMs,
      this.histDropped, this.histJank, this.histSevere,
      this.histSimMs, this.histHashMs, this.histViewsMs, this.histRenderMs, this.histHudMs,
      this.histDrawCalls, this.histPendingTicks, this.histTopPhase,
    ];
  }
}

export function createEmptyRollingSummary(): PerfRollingSummary {
  return {
    sampleCount: 0,
    fps: 0,
    avgMs: 0,
    p50Ms: 0,
    p95Ms: 0,
    p99Ms: 0,
    maxMs: 0,
    droppedFrames: 0,
    jankFrames: 0,
    severeHitches: 0,
    topPhase: 'render',
    simAvgMs: 0, simMaxMs: 0,
    hashAvgMs: 0, hashMaxMs: 0,
    viewsAvgMs: 0, viewsMaxMs: 0,
    renderAvgMs: 0, renderMaxMs: 0,
    hudAvgMs: 0, hudMaxMs: 0,
    drawCalls: 0,
    triangles: 0,
    views: 0,
    units: 0,
    projectiles: 0,
    pendingTicks: 0,
    resyncs: 0,
    tick: 0,
    backend: 'webgl2',
    adapter: '',
    isFallbackAdapter: false,
  };
}

function backendLabel(backend: PerfBackend, isFallbackAdapter: boolean): string {
  if (backend === 'webgpu') return isFallbackAdapter ? 'WebGPU (SW)' : 'WebGPU';
  return 'WebGL2';
}

function healthTier(sampleCount: number, fps: number, p95Ms: number): PerfHealthTier {
  if (sampleCount === 0) return 'idle';
  if (fps >= 55 && p95Ms <= 22) return 'good';
  if (fps >= 30 && p95Ms <= 40) return 'warn';
  return 'bad';
}

/** Format a rolling summary into crisp monospace HUD badge lines. */
export function formatPerfOverlay(summary: PerfRollingSummary): PerfOverlayDisplay {
  const api = backendLabel(summary.backend, summary.isFallbackAdapter);
  const tier = healthTier(summary.sampleCount, summary.fps, summary.p95Ms);
  if (summary.sampleCount === 0) {
    return {
      primary: `-- FPS · p95 --ms · ${api} · ${summary.drawCalls} dc · q:${summary.pendingTicks}`,
      detail: 'sampling frames…',
      tier,
    };
  }
  const resyncSuffix = summary.resyncs > 0 ? ` · r:${summary.resyncs}` : '';
  const primary =
    `${summary.fps.toFixed(1)} FPS · p95 ${summary.p95Ms.toFixed(1)}ms · ${api} · ${summary.drawCalls} dc`
    + ` · sim ${summary.simAvgMs.toFixed(1)} / views ${summary.viewsAvgMs.toFixed(1)} / gpu ${summary.renderAvgMs.toFixed(1)}ms`
    + ` · q:${summary.pendingTicks}${resyncSuffix}`;
  const detail =
    `p50 ${summary.p50Ms.toFixed(1)} · p99 ${summary.p99Ms.toFixed(1)} · max ${summary.maxMs.toFixed(1)}ms`
    + ` · drop ${summary.droppedFrames} · hitch ${summary.severeHitches}`
    + ` · hash ${summary.hashAvgMs.toFixed(1)} / hud ${summary.hudAvgMs.toFixed(1)}ms`
    + ` · ${summary.views}v ${summary.units}u ${summary.projectiles}p · top: ${summary.topPhase}`;
  return { primary, detail, tier };
}

/** Format a multi-line diagnostic report for console / playtest triage (`window.__empiresPerfReport()`). */
export function formatPerfReport(snap: PerfTelemetrySnapshot): string {
  const api = backendLabel(snap.counters.backend, snap.counters.isFallbackAdapter);
  const adapterPart = snap.counters.adapter ? ` (${snap.counters.adapter})` : '';
  const lines = [
    `[Perf] ${snap.fps.toFixed(1)} FPS | avg ${snap.frameMs.avg.toFixed(2)}ms p50 ${snap.frameMs.p50.toFixed(2)}ms p95 ${snap.frameMs.p95.toFixed(2)}ms p99 ${snap.frameMs.p99.toFixed(2)}ms max ${snap.frameMs.max.toFixed(2)}ms (n=${snap.sampleCount}/${snap.windowSize})`,
    `[Renderer] ${api}${adapterPart} | dc=${snap.counters.drawCalls} tri=${snap.counters.triangles} views=${snap.counters.views} units=${snap.counters.units} proj=${snap.counters.projectiles} tick=${snap.counters.tick} q=${snap.counters.pendingTicks} resyncs=${snap.counters.resyncs}`,
    `[Phases avg/max ms] top=${snap.topPhase} | sim=${snap.phases.sim.avgMs}/${snap.phases.sim.maxMs} hash=${snap.phases.hash.avgMs}/${snap.phases.hash.maxMs} views=${snap.phases.views.avgMs}/${snap.phases.views.maxMs} render=${snap.phases.render.avgMs}/${snap.phases.render.maxMs} hud=${snap.phases.hud.avgMs}/${snap.phases.hud.maxMs}`,
    `[Hitches] window: drop(>25ms)=${snap.droppedFrames} jank(>33ms)=${snap.jankFrames} severe(>50ms)=${snap.severeHitches} | session: frames=${snap.totals.frames} drop=${snap.totals.droppedFrames} severe=${snap.totals.severeHitches}`,
  ];
  if (snap.worstSecond) {
    const w = snap.worstSecond;
    lines.push(
      `[Worst 1s in last ${snap.history.length}s] tick=${w.tick} fps=${w.fps.toFixed(1)} avg=${w.avgFrameMs.toFixed(1)}ms max=${w.maxFrameMs.toFixed(1)}ms drop=${w.droppedFrames} severe=${w.severeHitches} top=${w.topPhase} dc=${w.drawCalls} q=${w.pendingTicks}`,
    );
  }
  if (snap.sessionPeak) {
    const p = snap.sessionPeak;
    lines.push(
      `[Session Peak] ${p.frameMs.toFixed(1)}ms at tick=${p.tick} top=${p.topPhase} dc=${p.drawCalls} q=${p.pendingTicks}`,
    );
  }
  return lines.join('\n');
}

/** Minimal DOM surface required by `PerfOverlay` so it stays fully testable without jsdom. */
export interface PerfOverlayElementLike {
  hidden: boolean;
  title?: string;
  dataset: Record<string, string | undefined>;
  querySelector<T extends { textContent: string | null } = { textContent: string | null }>(selector: string): T | null;
}

/**
 * Unobtrusive AoE2:DE-style FPS & frame-budget HUD overlay controller.
 * - Zero DOM work when hidden.
 * - Throttled to 4 Hz (250 ms) when visible.
 * - Dirty-checked `textContent` updates with cached element refs (zero layout reflow).
 */
export class PerfOverlay {
  private element: PerfOverlayElementLike | null = null;
  private primaryEl: { textContent: string | null } | null = null;
  private detailEl: { textContent: string | null } | null = null;
  private shown: boolean;
  private lastRenderMs = -Infinity;
  private lastPrimary = '';
  private lastDetail = '';
  private lastTier: PerfHealthTier | '' = '';
  private readonly summary = createEmptyRollingSummary();
  readonly intervalMs: number;

  constructor(options?: { element?: PerfOverlayElementLike | null; visible?: boolean; intervalMs?: number }) {
    this.shown = Boolean(options?.visible);
    this.intervalMs = Math.max(16, options?.intervalMs ?? DEFAULT_OVERLAY_INTERVAL_MS);
    if (options?.element) this.attach(options.element);
  }

  get visible(): boolean {
    return this.shown;
  }

  /** Bind (or re-bind after HMR HUD rebuild) to the `#perf-overlay` DOM element. */
  attach(element: PerfOverlayElementLike | null, telemetry?: PerfTelemetry, nowMs?: number): void {
    this.element = element;
    this.primaryEl = element?.querySelector('[data-perf-primary]') ?? null;
    this.detailEl = element?.querySelector('[data-perf-detail]') ?? null;
    this.lastPrimary = '';
    this.lastDetail = '';
    this.lastTier = '';
    this.lastRenderMs = -Infinity;
    if (this.element) {
      this.element.hidden = !this.shown;
      this.element.title = 'Live framerate & frame-budget telemetry (F11: Clock + FPS · Shift+F11: FPS only · window.__empiresPerf())';
    }
    if (this.shown && telemetry) {
      this.renderNow(nowMs ?? 0, telemetry);
    }
  }

  /** Show or hide the overlay. Immediately renders on show if `telemetry` is supplied. */
  setVisible(show: boolean, telemetry?: PerfTelemetry, nowMs?: number): boolean {
    this.shown = show;
    if (this.element) this.element.hidden = !this.shown;
    if (this.shown) {
      this.lastRenderMs = -Infinity;
      if (telemetry) this.renderNow(nowMs ?? 0, telemetry);
    }
    return this.shown;
  }

  /** Toggle overlay visibility. */
  toggle(telemetry?: PerfTelemetry, nowMs?: number): boolean {
    return this.setVisible(!this.shown, telemetry, nowMs);
  }

  /**
   * Called every animation frame.
   * Returns `true` only when an actual 4 Hz refresh occurred.
   * Does zero DOM work and zero allocations when hidden or between 250 ms ticks.
   */
  maybeUpdate(nowMs: number, telemetry: PerfTelemetry): boolean {
    if (!this.shown || !this.element) return false;
    if (nowMs - this.lastRenderMs < this.intervalMs) return false;
    return this.renderNow(nowMs, telemetry);
  }

  private renderNow(nowMs: number, telemetry: PerfTelemetry): boolean {
    if (!this.element) return false;
    this.lastRenderMs = nowMs;
    telemetry.fillSummary(this.summary);
    const display = formatPerfOverlay(this.summary);
    if (this.element.hidden) this.element.hidden = false;
    if (display.tier !== this.lastTier) {
      this.lastTier = display.tier;
      this.element.dataset.tier = display.tier;
    }
    if (this.primaryEl && display.primary !== this.lastPrimary) {
      this.lastPrimary = display.primary;
      this.primaryEl.textContent = display.primary;
    }
    if (this.detailEl && display.detail !== this.lastDetail) {
      this.lastDetail = display.detail;
      this.detailEl.textContent = display.detail;
    }
    return true;
  }
}
