import { afterEach, describe, expect, it, vi } from 'vitest';
import { Hud } from './hud';
import { formatMatchClock, formatMatchClockDisplay, formatPauseBanner, formatSpeedMultiplier } from './match-clock';

/** Minimal DOM mock matching `src/view/hud.test.ts` for verifying Hud clock & pause banner state. */
class MiniNode {
  tagName: string;
  id = '';
  className = '';
  hidden = false;
  title = '';
  textContent = '';
  dataset: Record<string, string> = {};
  attrs = new Map<string, string>();
  children: MiniNode[] = [];
  parent: MiniNode | null = null;
  classList = {
    contains: (token: string) => this.className.split(/\s+/).includes(token),
    add: (...tokens: string[]) => {
      const set = new Set(this.className.split(/\s+/).filter(Boolean));
      for (const t of tokens) set.add(t);
      this.className = [...set].join(' ');
    },
    remove: (...tokens: string[]) => {
      const set = new Set(this.className.split(/\s+/).filter(Boolean));
      for (const t of tokens) set.delete(t);
      this.className = [...set].join(' ');
    },
    toggle: (token: string, force?: boolean) => {
      const has = this.classList.contains(token);
      const next = force ?? !has;
      if (next) this.classList.add(token);
      else this.classList.remove(token);
      return next;
    },
  };

  constructor(tagName: string) {
    this.tagName = tagName.toUpperCase();
  }

  append(...nodes: MiniNode[]): void {
    for (const node of nodes) {
      node.parent = this;
      this.children.push(node);
    }
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
    if (name === 'id') this.id = value;
  }

  matches(selector: string): boolean {
    if (selector.startsWith('#')) return this.id === selector.slice(1);
    if (selector.startsWith('.')) return this.classList.contains(selector.slice(1));
    const attrMatch = selector.match(/^\[([^\]]+)\]$/);
    if (attrMatch) return this.attrs.has(attrMatch[1]);
    return false;
  }

  querySelector(selector: string): MiniNode | null {
    for (const child of this.children) {
      if (child.matches(selector)) return child;
      const found = child.querySelector(selector);
      if (found) return found;
    }
    return null;
  }
}

function mountClockAndPauseHud() {
  const root = new MiniNode('div');
  root.id = 'hud';

  const clock = new MiniNode('div');
  clock.id = 'match-clock';
  clock.hidden = true;
  const timeEl = new MiniNode('span');
  timeEl.setAttribute('data-clock-time', '');
  const speedEl = new MiniNode('span');
  speedEl.setAttribute('data-clock-speed', '');
  const detailEl = new MiniNode('span');
  detailEl.setAttribute('data-clock-detail', '');
  clock.append(timeEl, speedEl, detailEl);

  const banner = new MiniNode('div');
  banner.id = 'pause-banner';
  banner.hidden = true;
  const pauseText = new MiniNode('span');
  pauseText.setAttribute('data-pause-text', '');
  banner.append(pauseText);

  root.append(clock, banner);

  const hud = Object.create(Hud.prototype) as Hud;
  Object.assign(hud as unknown as Record<string, unknown>, {
    root,
    clockShown: false,
    lastClockSignature: '',
    lastPauseSignature: '',
  });
  return { hud, clock, timeEl, speedEl, detailEl, banner, pauseText };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('AoE2:DE match clock (F11) & pause banner (F3)', () => {
  it('formats elapsed match time as HH:MM:SS and clamps invalid/negative values', () => {
    expect(formatMatchClock(0)).toBe('00:00:00');
    expect(formatMatchClock(-15)).toBe('00:00:00');
    expect(formatMatchClock(Number.NaN)).toBe('00:00:00');
    expect(formatMatchClock(65.9)).toBe('00:01:05');
    expect(formatMatchClock(3661)).toBe('01:01:01');
    expect(formatMatchClock(37234)).toBe('10:20:34');
  });

  it('formats speed multipliers and complete F11 summary with age, pop, and paused state', () => {
    expect(formatSpeedMultiplier(1)).toBe('1.0x');
    expect(formatSpeedMultiplier(1.5)).toBe('1.5x');
    expect(formatSpeedMultiplier(1.7)).toBe('1.7x');
    expect(formatSpeedMultiplier(2)).toBe('2.0x');
    expect(formatSpeedMultiplier(0)).toBe('1.0x');

    const active = formatMatchClockDisplay({
      elapsedSeconds: 872,
      speedMultiplier: 1.7,
      speedLabel: 'Normal',
      ageLabel: 'Feudal Age',
      population: 28,
      populationCap: 35,
      paused: false,
    });
    expect(active.time).toBe('00:14:32');
    expect(active.speed).toBe('1.7x');
    expect(active.detail).toBe('Feudal Age · Pop 28/35');
    expect(active.line).toBe('00:14:32 · 1.7x · Feudal Age · Pop 28/35');

    const pausedDisplay = formatMatchClockDisplay({
      elapsedSeconds: 872,
      speedMultiplier: 2,
      speedLabel: 'Fast',
      ageLabel: 'Castle Age',
      population: 64,
      populationCap: 75,
      paused: true,
    });
    expect(pausedDisplay.speed).toBe('2.0x');
    expect(pausedDisplay.detail).toBe('Castle Age · Pop 64/75 · Paused');
  });

  it('formats unmistakable pause banner text for solo and shared play and hides once match ends', () => {
    expect(formatPauseBanner(false, false, false)).toEqual({ visible: false, text: '' });
    expect(formatPauseBanner(true, false, false)).toEqual({
      visible: true,
      text: 'Game Paused (F3 to resume)',
    });
    expect(formatPauseBanner(true, true, false)).toEqual({
      visible: true,
      text: 'Shared Match — Game Paused (F3 to resume)',
    });
    // Match end dialog takes precedence over the pause banner.
    expect(formatPauseBanner(true, false, true)).toEqual({ visible: false, text: '' });
    expect(formatPauseBanner(true, true, true)).toEqual({ visible: false, text: '' });
  });

  it('toggles #match-clock visibility on F11 and updates #match-clock + #pause-banner DOM cleanly', () => {
    const { hud, clock, timeEl, speedEl, detailEl, banner, pauseText } = mountClockAndPauseHud();
    expect(hud.clockVisible).toBe(false);
    expect(clock.hidden).toBe(true);
    expect(banner.hidden).toBe(true);

    // Toggle F11 on and push a live snapshot.
    expect(hud.toggleClock()).toBe(true);
    expect(clock.hidden).toBe(false);
    hud.updateMatchClock({
      elapsedSeconds: 125,
      speedMultiplier: 1.7,
      speedLabel: 'Normal',
      ageLabel: 'Dark Age',
      population: 12,
      populationCap: 15,
      paused: false,
    });
    expect(timeEl.textContent).toBe('00:02:05');
    expect(speedEl.textContent).toBe('1.7x');
    expect(detailEl.textContent).toBe('Dark Age · Pop 12/15');
    expect(clock.classList.contains('paused')).toBe(false);

    // Pause in shared/co-op mode: pause banner appears and clock marks paused.
    hud.updatePauseBanner(true, true, false);
    hud.updateMatchClock({
      elapsedSeconds: 125,
      speedMultiplier: 1.7,
      speedLabel: 'Normal',
      ageLabel: 'Dark Age',
      population: 12,
      populationCap: 15,
      paused: true,
      shared: true,
    });
    expect(banner.hidden).toBe(false);
    expect(pauseText.textContent).toBe('Shared Match — Game Paused (F3 to resume)');
    expect(clock.classList.contains('paused')).toBe(true);

    // Resume clears the pause banner; toggling F11 off hides the clock cleanly.
    hud.updatePauseBanner(false, true, false);
    expect(banner.hidden).toBe(true);
    expect(hud.toggleClock()).toBe(false);
    expect(clock.hidden).toBe(true);
  });
});
