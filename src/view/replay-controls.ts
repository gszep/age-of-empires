/**
 * Replay & Spectator Playback Toolbar.
 *
 * Pure-DOM (`createElement` + `textContent`, zero `innerHTML`) compact floating
 * playback bar shown strictly during replay mode, providing Play/Pause, speed
 * presets (`0.5x`, `1x`, `1.7x`, `2x`, `4x`, `8x`), `+10s` fast-forward step,
 * occupied-seat POV switcher (`P1`, `P2`, ... + `Reveal All`), progress bar
 * with `MM:SS / MM:SS` (`tick/totalTicks`) readout, and guarded `.json` loader.
 */
import type { MatchRecord } from '../protocol/types';
import { hasSeat } from '../sim/army-teams';
import { TICK_SECONDS } from '../sim/data';
import type { GameState, PlayerId, ReadonlyGameState } from '../sim/types';

export const REPLAY_SPEEDS = [0.5, 1, 1.7, 2, 4, 8] as const;
export type ReplaySpeed = (typeof REPLAY_SPEEDS)[number];

export const REPLAY_STEP_SECONDS = 10;
export const REPLAY_STEP_TICKS = Math.round(REPLAY_STEP_SECONDS / TICK_SECONDS);

export type ReplayPov = PlayerId | 'all';

export interface ReplaySeatOption {
  id: PlayerId;
  label: string;
  color?: string;
}

export interface ReplayToolbarSnapshot {
  active: boolean;
  blocked?: boolean;
  paused: boolean;
  speed: number;
  tick: number;
  totalTicks: number;
  tickSeconds?: number;
  pov: ReplayPov;
  seats: readonly ReplaySeatOption[];
  verified?: number;
  totalChecksums?: number;
  failed?: boolean;
}

export interface ReplayControlsCallbacks {
  onTogglePause(): void;
  onSetSpeed(multiplier: number): void;
  onStepForward(ticks: number): void;
  onSelectPov(pov: ReplayPov): void;
  onLoadReplayRecord(record: unknown): void;
  onError(message: string): void;
  onSound?(alias: string): void;
}

const ALL_SEAT_IDS: readonly PlayerId[] = [1, 2, 3, 4, 5];

export function occupiedReplaySeats(
  state: Pick<ReadonlyGameState, 'players' | 'armies'>,
  seatColor?: (seat: PlayerId) => string | undefined,
): ReplaySeatOption[] {
  if (state.armies?.seats?.length) {
    return state.armies.seats.map(seat => ({
      id: seat.id,
      label: `P${seat.id}`,
      color: seatColor?.(seat.id),
    }));
  }
  const seats: ReplaySeatOption[] = [];
  for (const id of ALL_SEAT_IDS) {
    if (hasSeat(state.players, id)) {
      seats.push({ id, label: `P${id}`, color: seatColor?.(id) });
    }
  }
  return seats.length ? seats : [{ id: 1, label: 'P1', color: seatColor?.(1) }];
}

export function firstOccupiedReplaySeat(state: Pick<ReadonlyGameState, 'players' | 'armies'>): PlayerId {
  return occupiedReplaySeats(state)[0]?.id ?? 1;
}

export function formatReplayClock(seconds: number): string {
  const safe = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0;
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return hrs > 0 ? `${hrs}:${pad(mins)}:${pad(secs)}` : `${pad(mins)}:${pad(secs)}`;
}

export function formatReplaySpeedLabel(multiplier: number): string {
  if (!Number.isFinite(multiplier) || multiplier <= 0) return '1x';
  const rounded = Math.round(multiplier * 100) / 100;
  return `${rounded}x`;
}

export function replayProgressFraction(tick: number, totalTicks: number): number {
  const safeTick = Number.isFinite(tick) && tick > 0 ? tick : 0;
  const safeTotal = Number.isFinite(totalTicks) && totalTicks > 0 ? totalTicks : 0;
  if (safeTotal <= 0) return safeTick > 0 ? 1 : 0;
  return Math.max(0, Math.min(1, safeTick / safeTotal));
}

export function formatReplayReadout(
  snapshot: Pick<
    ReplayToolbarSnapshot,
    'tick' | 'totalTicks' | 'tickSeconds' | 'failed' | 'verified' | 'totalChecksums'
  >,
): string {
  const dt = snapshot.tickSeconds && snapshot.tickSeconds > 0 ? snapshot.tickSeconds : TICK_SECONDS;
  const safeTick = Math.max(0, Math.floor(Number.isFinite(snapshot.tick) ? snapshot.tick : 0));
  const safeTotal = Math.max(safeTick, Math.floor(Number.isFinite(snapshot.totalTicks) ? snapshot.totalTicks : 0));
  const clock = `${formatReplayClock(safeTick * dt)} / ${formatReplayClock(safeTotal * dt)}`;
  const ticks = `${safeTick}/${safeTotal}t`;
  let suffix = '';
  if (snapshot.failed) {
    suffix = ' · Desync';
  } else if (
    (snapshot.totalChecksums ?? 0) > 0
    && safeTick >= safeTotal
    && (snapshot.verified ?? 0) >= (snapshot.totalChecksums ?? 0)
  ) {
    suffix = ' · Verified';
  }
  return `${clock} (${ticks})${suffix}`;
}

export type ParsedReplayJson =
  | { ok: true; record: Record<string, unknown> }
  | { ok: false; error: string };

/**
 * Validate and parse untrusted `.json` text before passing to `startReplay`.
 * Rejects malformed JSON, non-objects, arrays, and missing core replay fields
 * cleanly with `'Not a valid replay file'`.
 */
export function parseReplayJsonText(rawText: string): ParsedReplayJson {
  if (typeof rawText !== 'string' || !rawText.trim()) {
    return { ok: false, error: 'Not a valid replay file' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { ok: false, error: 'Not a valid replay file' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: 'Not a valid replay file' };
  }
  const obj = parsed as Record<string, unknown>;
  if (
    typeof obj.version !== 'number'
    || !Number.isInteger(obj.version)
    || typeof obj.seed !== 'number'
    || !Number.isFinite(obj.seed)
    || !Array.isArray(obj.commands)
    || !Array.isArray(obj.checksums)
  ) {
    return { ok: false, error: 'Not a valid replay file' };
  }
  return { ok: true, record: obj };
}

export interface AdvanceReplayTicksOptions {
  game: GameState;
  commands: MatchRecord['commands'];
  checksums: ReadonlyMap<number, string>;
  lastTick: number;
  steps: number;
  verified: number;
  failed: boolean;
  apply(state: GameState, command: MatchRecord['commands'][number]['command']): unknown;
  step(state: GameState): void;
  checksum(state: GameState): string;
  isOver(state: GameState): boolean;
}

export interface AdvanceReplayTicksOutcome {
  advanced: number;
  verified: number;
  failed: boolean;
  desyncTick?: number;
  completedJustNow: boolean;
}

/**
 * Deterministically step up to `steps` replay ticks, draining scheduled
 * commands and verifying recorded checksums identically for both frame-loop
 * playback and `+10s` fast-forward jumps.
 */
export function advanceReplayTicks(options: AdvanceReplayTicksOptions): AdvanceReplayTicksOutcome {
  const targetSteps = Math.max(0, Math.floor(Number.isFinite(options.steps) ? options.steps : 0));
  let advanced = 0;
  let verified = options.verified;
  let failed = options.failed;
  let desyncTick: number | undefined;
  let completedJustNow = false;

  while (advanced < targetSteps && options.game.tick < options.lastTick && !options.isOver(options.game)) {
    while (options.commands.length > 0 && options.commands[0].tick === options.game.tick) {
      const next = options.commands.shift()!;
      options.apply(options.game, next.command);
    }
    options.step(options.game);
    advanced++;

    const expected = options.checksums.get(options.game.tick);
    if (expected !== undefined && !failed) {
      if (options.checksum(options.game) === expected) {
        verified++;
      } else {
        failed = true;
        desyncTick = options.game.tick;
      }
    }
    if (options.game.tick === options.lastTick && !failed) {
      completedJustNow = true;
    }
  }

  return { advanced, verified, failed, desyncTick, completedJustNow };
}

export class ReplayControls {
  readonly element: HTMLElement;
  private playButton: HTMLButtonElement;
  private stepButton: HTMLButtonElement;
  private speedButtons = new Map<number, HTMLButtonElement>();
  private povGroup: HTMLElement;
  private povSignature = '';
  private povButtons = new Map<string, HTMLButtonElement>();
  private progressBar: HTMLElement;
  private progressFill: HTMLElement;
  private readoutEl: HTMLElement;
  private loadButton: HTMLButtonElement;
  private fileInput: HTMLInputElement;
  private lastSignature = '';

  constructor(parent: HTMLElement, private callbacks: ReplayControlsCallbacks) {
    this.element = document.createElement('div');
    this.element.id = 'replay-toolbar';
    this.element.className = 'replay-toolbar';
    this.element.setAttribute('role', 'region');
    this.element.setAttribute('aria-label', 'Replay controls');
    this.element.hidden = true;

    // Prevent clicks/drags/wheels on the floating bar from reaching the battlefield canvas.
    this.element.addEventListener('pointerdown', event => event.stopPropagation());
    this.element.addEventListener('wheel', event => event.stopPropagation());

    const badge = document.createElement('span');
    badge.className = 'replay-badge';
    badge.textContent = 'REPLAY';

    this.playButton = document.createElement('button');
    this.playButton.type = 'button';
    this.playButton.className = 'replay-btn replay-play-btn';
    this.playButton.dataset.replayAction = 'toggle-play';
    this.playButton.textContent = 'Pause';
    this.playButton.addEventListener('click', () => {
      this.callbacks.onSound?.('button_ui');
      this.callbacks.onTogglePause();
    });

    this.stepButton = document.createElement('button');
    this.stepButton.type = 'button';
    this.stepButton.className = 'replay-btn replay-step-btn';
    this.stepButton.dataset.replayAction = 'step-10s';
    this.stepButton.textContent = '+10s';
    this.stepButton.title = 'Fast-forward 10 game seconds (200 ticks)';
    this.stepButton.setAttribute('aria-label', this.stepButton.title);
    this.stepButton.addEventListener('click', () => {
      if (this.stepButton.disabled) return;
      this.callbacks.onSound?.('button_ui');
      this.callbacks.onStepForward(REPLAY_STEP_TICKS);
    });

    const speedGroup = document.createElement('div');
    speedGroup.className = 'replay-group replay-speed-group';
    speedGroup.setAttribute('role', 'group');
    speedGroup.setAttribute('aria-label', 'Replay playback speed');
    for (const speed of REPLAY_SPEEDS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'replay-btn replay-speed-btn';
      btn.dataset.replaySpeed = String(speed);
      btn.textContent = formatReplaySpeedLabel(speed);
      btn.title = `Playback speed ${formatReplaySpeedLabel(speed)}`;
      btn.setAttribute('aria-pressed', 'false');
      btn.addEventListener('click', () => {
        this.callbacks.onSound?.('button_ui');
        this.callbacks.onSetSpeed(speed);
      });
      this.speedButtons.set(speed, btn);
      speedGroup.append(btn);
    }

    this.povGroup = document.createElement('div');
    this.povGroup.className = 'replay-group replay-pov-group';
    this.povGroup.setAttribute('role', 'group');
    this.povGroup.setAttribute('aria-label', 'Spectator perspective');

    const progressWrap = document.createElement('div');
    progressWrap.className = 'replay-progress-wrap';

    this.progressBar = document.createElement('div');
    this.progressBar.className = 'replay-progress';
    this.progressBar.setAttribute('role', 'progressbar');
    this.progressBar.setAttribute('aria-valuemin', '0');
    this.progressBar.setAttribute('aria-valuemax', '0');
    this.progressBar.setAttribute('aria-valuenow', '0');

    this.progressFill = document.createElement('div');
    this.progressFill.className = 'replay-progress-fill';
    this.progressBar.append(this.progressFill);

    this.readoutEl = document.createElement('span');
    this.readoutEl.className = 'replay-readout';
    this.readoutEl.textContent = '00:00 / 00:00 (0/0t)';
    progressWrap.append(this.progressBar, this.readoutEl);

    this.loadButton = document.createElement('button');
    this.loadButton.type = 'button';
    this.loadButton.className = 'replay-btn replay-load-btn';
    this.loadButton.dataset.replayAction = 'load-replay';
    this.loadButton.textContent = 'Load .json';
    this.loadButton.title = 'Load replay recording (.json)';
    this.loadButton.addEventListener('click', () => {
      this.callbacks.onSound?.('button_ui');
      this.fileInput.click();
    });

    this.fileInput = document.createElement('input');
    this.fileInput.type = 'file';
    this.fileInput.className = 'replay-file-input';
    this.fileInput.setAttribute('accept', '.json,application/json');
    this.fileInput.hidden = true;
    this.fileInput.addEventListener('change', async event => {
      const target = event.target as HTMLInputElement | null;
      const file = target?.files?.[0];
      if (!file) return;
      if (target) target.value = '';
      await this.handleReplayFile(file);
    });

    this.element.append(
      badge,
      this.playButton,
      this.stepButton,
      speedGroup,
      this.povGroup,
      progressWrap,
      this.loadButton,
      this.fileInput,
    );
    parent.append(this.element);
  }

  async handleReplayFile(file: { text(): Promise<string> }): Promise<boolean> {
    let rawText: string;
    try {
      rawText = await file.text();
    } catch {
      this.callbacks.onError('Not a valid replay file');
      return false;
    }
    const parsed = parseReplayJsonText(rawText);
    if (!parsed.ok) {
      this.callbacks.onError(parsed.error);
      return false;
    }
    this.callbacks.onLoadReplayRecord(parsed.record);
    return true;
  }

  update(snapshot: ReplayToolbarSnapshot): void {
    if (!snapshot.active || snapshot.blocked) {
      this.element.hidden = true;
      this.lastSignature = '';
      return;
    }

    const signature = JSON.stringify(snapshot);
    if (!this.element.hidden && signature === this.lastSignature) return;
    this.lastSignature = signature;

    const atEnd = snapshot.totalTicks > 0 && snapshot.tick >= snapshot.totalTicks;
    this.playButton.textContent = atEnd ? 'Ended' : snapshot.paused ? 'Play' : 'Pause';
    this.playButton.disabled = atEnd;
    this.playButton.setAttribute('aria-label', atEnd ? 'Replay finished' : snapshot.paused ? 'Resume replay' : 'Pause replay');

    this.stepButton.disabled = snapshot.tick >= snapshot.totalTicks;

    for (const [speed, btn] of this.speedButtons) {
      const isMatch = Math.abs(snapshot.speed - speed) < 0.01;
      btn.classList.toggle('active', isMatch);
      btn.setAttribute('aria-pressed', isMatch ? 'true' : 'false');
    }

    this.syncPovButtons(snapshot.seats, snapshot.pov);

    const safeTick = Math.max(0, Math.floor(Number.isFinite(snapshot.tick) ? snapshot.tick : 0));
    const safeTotal = Math.max(safeTick, Math.floor(Number.isFinite(snapshot.totalTicks) ? snapshot.totalTicks : 0));
    const pct = Math.round(replayProgressFraction(safeTick, safeTotal) * 1000) / 10;
    this.progressFill.style.width = `${pct}%`;
    this.progressBar.setAttribute('aria-valuemax', String(safeTotal));
    this.progressBar.setAttribute('aria-valuenow', String(safeTick));
    this.readoutEl.textContent = formatReplayReadout(snapshot);
    this.readoutEl.classList.toggle('desync', Boolean(snapshot.failed));

    this.element.hidden = false;
  }

  private syncPovButtons(seats: readonly ReplaySeatOption[], activePov: ReplayPov): void {
    const nextSig = seats.map(s => `${s.id}:${s.label}:${s.color ?? ''}`).join('|');
    if (nextSig !== this.povSignature) {
      this.povSignature = nextSig;
      this.povButtons.clear();
      const nodes: HTMLElement[] = [];
      for (const seat of seats) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'replay-btn replay-pov-btn';
        btn.dataset.replayPov = String(seat.id);
        btn.title = `View Player ${seat.id} perspective`;
        if (seat.color) {
          const dot = document.createElement('span');
          dot.className = 'replay-seat-dot';
          dot.style.backgroundColor = seat.color;
          dot.setAttribute('aria-hidden', 'true');
          btn.append(dot);
        }
        const text = document.createElement('span');
        text.textContent = seat.label;
        btn.append(text);
        btn.addEventListener('click', () => {
          this.callbacks.onSound?.('button_ui');
          this.callbacks.onSelectPov(seat.id);
        });
        this.povButtons.set(String(seat.id), btn);
        nodes.push(btn);
      }
      const revealBtn = document.createElement('button');
      revealBtn.type = 'button';
      revealBtn.className = 'replay-btn replay-pov-btn';
      revealBtn.dataset.replayPov = 'all';
      revealBtn.textContent = 'Reveal All';
      revealBtn.title = 'Reveal entire battlefield without fog of war';
      revealBtn.addEventListener('click', () => {
        this.callbacks.onSound?.('button_ui');
        this.callbacks.onSelectPov('all');
      });
      this.povButtons.set('all', revealBtn);
      nodes.push(revealBtn);
      this.povGroup.replaceChildren(...nodes);
    }

    const activeKey = String(activePov);
    for (const [key, btn] of this.povButtons) {
      const selected = key === activeKey;
      btn.classList.toggle('active', selected);
      btn.setAttribute('aria-pressed', selected ? 'true' : 'false');
    }
  }

  reset(): void {
    this.lastSignature = '';
    this.element.hidden = true;
  }

  destroy(): void {
    this.reset();
    this.element.remove();
  }
}
