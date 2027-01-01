import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MatchRecord } from '../protocol/types';
import { checksumState } from '../sim/checksum';
import { applyCommand, createGame, stepGame } from '../sim/game';
import { matchOver } from '../sim/regicide';
import {
  REPLAY_SPEEDS,
  REPLAY_STEP_TICKS,
  ReplayControls,
  advanceReplayTicks,
  firstOccupiedReplaySeat,
  formatReplayClock,
  formatReplayReadout,
  formatReplaySpeedLabel,
  occupiedReplaySeats,
  parseReplayJsonText,
  replayProgressFraction,
  type ReplayPov,
} from './replay-controls';

class DomNode extends EventTarget {
  id = '';
  className = '';
  private _text = '';
  title = '';
  type = '';
  value = '';
  hidden = false;
  disabled = false;
  files?: { text(): Promise<string> }[];
  dataset: Record<string, string | undefined> = {};
  attributes: Record<string, string> = {};
  style: Record<string, string> = {};
  children: DomNode[] = [];
  parentElement: DomNode | null = null;
  classList = {
    add: (...names: string[]) => {
      const set = new Set(this.className.split(/\s+/).filter(Boolean));
      for (const n of names) set.add(n);
      this.className = [...set].join(' ');
    },
    remove: (...names: string[]) => {
      const set = new Set(this.className.split(/\s+/).filter(Boolean));
      for (const n of names) set.delete(n);
      this.className = [...set].join(' ');
    },
    toggle: (name: string, force?: boolean) => {
      const has = this.classList.contains(name);
      const want = force ?? !has;
      if (want) this.classList.add(name); else this.classList.remove(name);
      return want;
    },
    contains: (name: string) => this.className.split(/\s+/).includes(name),
  };

  constructor(readonly tagName: string) { super(); }

  get textContent(): string {
    return this.children.length ? this.children.map(child => child.textContent).join('') : this._text;
  }

  set textContent(value: string) {
    this._text = value;
    for (const child of this.children) child.parentElement = null;
    this.children = [];
  }

  append(...nodes: DomNode[]): void {
    for (const node of nodes) {
      node.parentElement = this;
      this.children.push(node);
    }
  }

  replaceChildren(...nodes: DomNode[]): void {
    for (const child of this.children) child.parentElement = null;
    this.children = [];
    this.append(...nodes);
  }

  remove(): void {
    if (!this.parentElement) return;
    this.parentElement.children = this.parentElement.children.filter(c => c !== this);
    this.parentElement = null;
  }

  click(): void {
    this.dispatchEvent(new Event('click'));
  }

  setAttribute(name: string, value: string): void {
    this.attributes[name] = value;
    if (name === 'title') this.title = value;
  }

  getAttribute(name: string): string | null {
    return Object.hasOwn(this.attributes, name) ? this.attributes[name] : null;
  }

  matches(selector: string): boolean {
    if (selector.startsWith('.')) return this.classList.contains(selector.slice(1));
    if (selector.startsWith('#')) return this.id === selector.slice(1);
    const attr = /^\[([a-z-]+)(?:="([^"]*)")?\]$/.exec(selector);
    if (attr) {
      const [, key, val] = attr;
      const actual = key.startsWith('data-')
        ? this.dataset[key.slice(5).replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())]
        : this.getAttribute(key) ?? undefined;
      return val === undefined ? actual !== undefined : actual === val;
    }
    return this.tagName.toLowerCase() === selector.toLowerCase();
  }

  all(): DomNode[] {
    return [this, ...this.children.flatMap(c => c.all())];
  }

  querySelector(selector: string): DomNode | null {
    return this.all().slice(1).find(node => node.matches(selector)) ?? null;
  }

  querySelectorAll(selector: string): DomNode[] {
    return this.all().slice(1).filter(node => node.matches(selector));
  }
}

afterEach(() => vi.unstubAllGlobals());

describe('replay clock, progress readout, seat discovery, and JSON guard', () => {
  it('formats replay clocks, speeds, progress fractions, and tick/verification readouts cleanly', () => {
    expect(REPLAY_SPEEDS).toEqual([0.5, 1, 1.7, 2, 4, 8]);
    expect(REPLAY_STEP_TICKS).toBe(200);

    expect(formatReplayClock(-5)).toBe('00:00');
    expect(formatReplayClock(Number.NaN)).toBe('00:00');
    expect(formatReplayClock(85.9)).toBe('01:25');
    expect(formatReplayClock(3665)).toBe('1:01:05');

    expect(formatReplaySpeedLabel(0.5)).toBe('0.5x');
    expect(formatReplaySpeedLabel(1.7)).toBe('1.7x');
    expect(formatReplaySpeedLabel(8)).toBe('8x');

    expect(replayProgressFraction(0, 0)).toBe(0);
    expect(replayProgressFraction(500, 2000)).toBe(0.25);
    expect(replayProgressFraction(2500, 2000)).toBe(1);

    expect(formatReplayReadout({ tick: 1700, totalTicks: 6000 })).toBe('01:25 / 05:00 (1700/6000t)');
    expect(formatReplayReadout({
      tick: 6000,
      totalTicks: 6000,
      verified: 3,
      totalChecksums: 3,
      failed: false,
    })).toBe('05:00 / 05:00 (6000/6000t) · Verified');
    expect(formatReplayReadout({
      tick: 1200,
      totalTicks: 6000,
      verified: 1,
      totalChecksums: 3,
      failed: true,
    })).toBe('01:00 / 05:00 (1200/6000t) · Desync');
  });

  it('discovers occupied replay seats across legacy 1v1 and sparse multi-seat army matches', () => {
    const legacy = createGame(42);
    expect(occupiedReplaySeats(legacy, id => `#c${id}`)).toEqual([
      { id: 1, label: 'P1', color: '#c1' },
      { id: 2, label: 'P2', color: '#c2' },
    ]);
    expect(firstOccupiedReplaySeat(legacy)).toBe(1);

    const sparseArmy = {
      players: legacy.players,
      armies: {
        seats: [
          { id: 2 as const, team: 1, civilization: 'britons', defeated: false },
          { id: 4 as const, team: 2, civilization: 'incas', defeated: false },
          { id: 5 as const, team: 2, civilization: 'britons', defeated: false },
        ],
      },
    };
    expect(occupiedReplaySeats(sparseArmy as never)).toEqual([
      { id: 2, label: 'P2', color: undefined },
      { id: 4, label: 'P4', color: undefined },
      { id: 5, label: 'P5', color: undefined },
    ]);
    expect(firstOccupiedReplaySeat(sparseArmy as never)).toBe(2);
  });

  it('rejects empty, malformed, or structurally invalid replay JSON cleanly without throwing', () => {
    for (const bad of [
      '',
      '   ',
      '{not-json',
      'null',
      '42',
      '[]',
      '{"version": 2}',
      '{"version": "2", "seed": 1, "commands": [], "checksums": []}',
      '{"version": 2.5, "seed": 1, "commands": [], "checksums": []}',
      '{"version": 2, "seed": 1, "commands": {}, "checksums": []}',
      '{"version": 2, "seed": 1, "commands": [], "checksums": null}',
    ]) {
      expect(parseReplayJsonText(bad)).toEqual({ ok: false, error: 'Not a valid replay file' });
    }

    const valid = JSON.stringify({
      version: 19,
      seed: 253,
      rulesOrigin: 'fallback',
      commands: [],
      checksums: [{ tick: 100, hash: 'deadbeef' }],
    });
    const parsed = parseReplayJsonText(valid);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.record.seed).toBe(253);
    }
  });
});

describe('deterministic replay stepping & +10s fast-forward', () => {
  it('advances +10s batches bit-identically to single-tick playback and verifies or flags checksums', () => {
    const reference = createGame(309);
    const tc = reference.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    const scheduled: MatchRecord['commands'] = [
      { tick: 0, command: { kind: 'train', player: 1, buildingId: tc.id, unit: 'villager' } },
      { tick: 45, command: { kind: 'research', player: 1, buildingId: tc.id, tech: 'loom' } },
    ];
    const checksums = new Map<number, string>();
    for (let t = 0; t < 250; t++) {
      for (const entry of scheduled) {
        if (entry.tick === reference.tick) applyCommand(reference, entry.command);
      }
      stepGame(reference);
      if (reference.tick === 100 || reference.tick === 250) {
        checksums.set(reference.tick, checksumState(reference));
      }
    }

    const replayGame = createGame(309);
    const queue = structuredClone(scheduled);

    // Step +10s (200 ticks) in one jump, then step another +10s (clamped to remaining 50 ticks)
    const first = advanceReplayTicks({
      game: replayGame,
      commands: queue,
      checksums,
      lastTick: 250,
      steps: REPLAY_STEP_TICKS,
      verified: 0,
      failed: false,
      apply: applyCommand,
      step: stepGame,
      checksum: checksumState,
      isOver: matchOver,
    });
    expect(first).toEqual({
      advanced: 200,
      verified: 1,
      failed: false,
      desyncTick: undefined,
      completedJustNow: false,
    });
    expect(replayGame.tick).toBe(200);

    const second = advanceReplayTicks({
      game: replayGame,
      commands: queue,
      checksums,
      lastTick: 250,
      steps: REPLAY_STEP_TICKS,
      verified: first.verified,
      failed: first.failed,
      apply: applyCommand,
      step: stepGame,
      checksum: checksumState,
      isOver: matchOver,
    });
    expect(second).toEqual({
      advanced: 50,
      verified: 2,
      failed: false,
      desyncTick: undefined,
      completedJustNow: true,
    });
    expect(replayGame.tick).toBe(250);
    expect(checksumState(replayGame)).toBe(checksumState(reference));

    // Tampered checksum reports exact desync tick
    const desyncGame = createGame(309);
    const badChecksums = new Map<number, string>([[10, 'wrong-hash']]);
    const desync = advanceReplayTicks({
      game: desyncGame,
      commands: [],
      checksums: badChecksums,
      lastTick: 20,
      steps: 20,
      verified: 0,
      failed: false,
      apply: applyCommand,
      step: stepGame,
      checksum: checksumState,
      isOver: matchOver,
    });
    expect(desync.failed).toBe(true);
    expect(desync.desyncTick).toBe(10);
    expect(desync.completedJustNow).toBe(false);
  });
});

describe('ReplayControls pure-DOM toolbar lifecycle and interactions', () => {
  it('stays hidden during live play/modals, wires Play/Pause, 0.5x..8x speeds, +10s step, P1/P2/Reveal All POV, and guarded file loading with zero innerHTML', async () => {
    vi.stubGlobal('document', { createElement: (tag: string) => new DomNode(tag) });
    const parent = new DomNode('div');
    let paused = false;
    let speed = 1.7;
    let pov: ReplayPov = 1;
    const stepped: number[] = [];
    const loadedRecords: unknown[] = [];
    const errors: string[] = [];

    const controls = new ReplayControls(parent as unknown as HTMLElement, {
      onTogglePause: () => { paused = !paused; },
      onSetSpeed: mult => { speed = mult; },
      onStepForward: ticks => stepped.push(ticks),
      onSelectPov: next => { pov = next; },
      onLoadReplayRecord: rec => loadedRecords.push(rec),
      onError: msg => errors.push(msg),
    });

    const toolbar = parent.querySelector('#replay-toolbar')!;
    // Hidden by default so live matches and existing HUD smokes are untouched.
    expect(toolbar.hidden).toBe(true);

    controls.update({
      active: false,
      paused: false,
      speed: 1.7,
      tick: 0,
      totalTicks: 1000,
      pov: 1,
      seats: [{ id: 1, label: 'P1' }, { id: 2, label: 'P2' }],
    });
    expect(toolbar.hidden).toBe(true);

    // Active replay -> visible with exact controls
    const xssLabel = '<img src=x onerror=alert(1)>P2';
    const sync = (overrides: Partial<Parameters<typeof controls.update>[0]> = {}) =>
      controls.update({
        active: true,
        paused,
        speed,
        tick: 400,
        totalTicks: 1000,
        pov,
        seats: [
          { id: 1, label: 'P1', color: '#1a6cff' },
          { id: 2, label: xssLabel, color: '#e02b2b' },
        ],
        verified: 1,
        totalChecksums: 2,
        failed: false,
        ...overrides,
      });

    sync();
    expect(toolbar.hidden).toBe(false);
    // Zero injected <img> or <script> tags
    expect(toolbar.all().some(node => node.tagName === 'img' || node.tagName === 'script')).toBe(false);

    // Blocked while pause menu / modal / start screen is up -> hidden
    sync({ blocked: true });
    expect(toolbar.hidden).toBe(true);
    sync({ blocked: false });
    expect(toolbar.hidden).toBe(false);

    // Play / Pause toggle
    const playBtn = toolbar.querySelector('[data-replay-action="toggle-play"]')!;
    expect(playBtn.textContent).toBe('Pause');
    playBtn.click();
    expect(paused).toBe(true);
    sync();
    expect(playBtn.textContent).toBe('Play');

    // Speed buttons (0.5x, 1x, 1.7x, 2x, 4x, 8x)
    const speedBtns = toolbar.querySelectorAll('.replay-speed-btn');
    expect(speedBtns.map(b => b.textContent)).toEqual(['0.5x', '1x', '1.7x', '2x', '4x', '8x']);
    expect(toolbar.querySelector('[data-replay-speed="1.7"]')!.classList.contains('active')).toBe(true);
    toolbar.querySelector('[data-replay-speed="4"]')!.click();
    expect(speed).toBe(4);
    sync();
    expect(toolbar.querySelector('[data-replay-speed="4"]')!.classList.contains('active')).toBe(true);
    expect(toolbar.querySelector('[data-replay-speed="1.7"]')!.classList.contains('active')).toBe(false);

    // +10s fast-forward step
    const stepBtn = toolbar.querySelector('[data-replay-action="step-10s"]')!;
    stepBtn.click();
    expect(stepped).toEqual([200]);

    // POV switcher: P1, P2, Reveal All
    const povBtns = toolbar.querySelectorAll('.replay-pov-btn');
    expect(povBtns.map(b => b.dataset.replayPov)).toEqual(['1', '2', 'all']);
    expect(povBtns[0].classList.contains('active')).toBe(true);
    povBtns[1].click();
    expect(pov).toBe(2);
    sync();
    expect(povBtns[1].classList.contains('active')).toBe(true);
    povBtns[2].click();
    expect(pov).toBe('all');
    sync();
    expect(povBtns[2].classList.contains('active')).toBe(true);

    // Progress bar & readout
    expect(toolbar.querySelector('.replay-progress-fill')!.style.width).toBe('40%');
    expect(toolbar.querySelector('.replay-readout')!.textContent).toBe('00:20 / 00:50 (400/1000t)');

    // At replay end, Play and +10s disable cleanly and Verified shows
    sync({ tick: 1000, totalTicks: 1000, verified: 2, totalChecksums: 2 });
    expect(playBtn.disabled).toBe(true);
    expect(playBtn.textContent).toBe('Ended');
    expect(stepBtn.disabled).toBe(true);
    expect(toolbar.querySelector('.replay-readout')!.textContent).toBe('00:50 / 00:50 (1000/1000t) · Verified');

    // Corrupted JSON file rejected cleanly via onError; valid JSON forwarded to onLoadReplayRecord
    expect(await controls.handleReplayFile({ text: async () => '{corrupt' })).toBe(false);
    expect(errors).toEqual(['Not a valid replay file']);
    expect(loadedRecords).toEqual([]);

    const validJson = JSON.stringify({ version: 19, seed: 77, commands: [], checksums: [] });
    expect(await controls.handleReplayFile({ text: async () => validJson })).toBe(true);
    expect(loadedRecords).toHaveLength(1);

    // reset() hides the toolbar cleanly (e.g. when returning to live play via resetMatchView)
    controls.reset();
    expect(toolbar.hidden).toBe(true);
  });
});
