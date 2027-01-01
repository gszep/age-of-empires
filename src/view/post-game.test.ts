import { afterEach, describe, expect, it, vi } from 'vitest';
import { createGame } from '../sim/game';
import { createArmyGame } from '../sim/army-scenario';
import { FALLBACK_RULES } from '../sim/data';
import { buildPostGameSummary, copyTextToClipboard, formatMatchDuration, renderPostGameSummary } from './post-game';
import { playerFor } from '../sim/army-teams';

class StubNode extends EventTarget {
  className = '';
  type = '';
  hidden = false;
  dataset: Record<string, string | undefined> = {};
  children: StubNode[] = [];
  private _text = '';
  constructor(readonly tagName: string) { super(); }
  get textContent(): string {
    return this.children.length ? this.children.map(c => c.textContent).join('') : this._text;
  }
  set textContent(v: string) { this._text = v; this.children = []; }
  append(...nodes: StubNode[]): void { this.children.push(...nodes); }
  appendChild(node: StubNode): StubNode { this.children.push(node); return node; }
  all(): StubNode[] { return [this, ...this.children.flatMap(c => c.all())]; }
}

afterEach(() => vi.unstubAllGlobals());

describe('post-game summary & replay/seed report (#postgame)', () => {
  it('formats match durations cleanly in mm:ss and h:mm:ss', () => {
    expect(formatMatchDuration(0)).toBe('0:00');
    expect(formatMatchDuration(65)).toBe('1:05');
    expect(formatMatchDuration(3661)).toBe('1:01:01');
  });

  it('builds 1v1 post-game summary with score breakdown, living unit counts, banked resources, and seed report', () => {
    const state = createGame(402, FALLBACK_RULES);
    state.tick = 12_400; // 620s = 10:20
    state.winner = 1;
    playerFor(state, 1).age = 2;
    playerFor(state, 1).food = 512.7;
    playerFor(state, 1).wood = 340.2;
    playerFor(state, 1).gold = 210.9;
    playerFor(state, 1).stone = 125.0;

    const summary = buildPostGameSummary(state, { map: 'arabia', seed: 402, mode: 'random-map' });
    expect(summary.durationLabel).toBe('10:20');
    expect(summary.tick).toBe(12_400);
    expect(summary.map).toBe('arabia');
    expect(summary.seed).toBe(402);
    expect(summary.rows).toHaveLength(2);

    const p1 = summary.rows.find(r => r.seat === 1)!;
    const p2 = summary.rows.find(r => r.seat === 2)!;
    expect(p1.winner).toBe(true);
    expect(p1.defeated).toBe(false);
    expect(p1.finalAge).toBe('Castle Age');
    expect(p1.livingVillagers).toBeGreaterThanOrEqual(3);
    expect(p1.livingMilitary).toBeGreaterThanOrEqual(1);
    expect(p1.banked).toEqual({ food: 512, wood: 340, gold: 210, stone: 125 });
    expect(p1.totalScore).toBeGreaterThan(0);
    expect(p2.winner).toBe(false);
    expect(p2.defeated).toBe(true);

    expect(summary.reportText).toContain('map=arabia seed=402 mode=random-map tick=12400 time=10:20');
    expect(summary.reportText).toContain('P1 ');
    expect(summary.reportText).toContain('P2 ');
  });

  it('groups multi-seat co-op army teams and marks team winners/defeated seats', () => {
    const state = createArmyGame(77, FALLBACK_RULES, [
      { id: 1, team: 1, civ: FALLBACK_RULES.civilization.key },
      { id: 2, team: 1, civ: FALLBACK_RULES.civilization.key },
      { id: 3, team: 2, civ: FALLBACK_RULES.civilization.key },
    ]);
    state.tick = 6000;
    state.armies!.seats[2].defeated = true;
    state.teamVictory = { team: 1, seats: [1, 2] };

    const summary = buildPostGameSummary(state, { map: 'arabia', seed: 77 });
    expect(summary.rows.map(r => r.team)).toEqual([1, 1, 2]);
    expect(summary.rows.filter(r => r.team === 1).every(r => r.winner && !r.defeated)).toBe(true);
    expect(summary.rows.find(r => r.seat === 3)).toMatchObject({ winner: false, defeated: true });
    expect(summary.reportText).toContain('P1[T1]');
    expect(summary.reportText).toContain('P2[T1]');
    expect(summary.reportText).toContain('P3[T2]');
  });

  it('renders the AoE2 statistics table and handles Copy Match Info button cleanly', async () => {
    vi.stubGlobal('document', { createElement: (tag: string) => new StubNode(tag) });
    const state = createGame(99, FALLBACK_RULES);
    state.tick = 2400;
    state.winner = 1;
    const summary = buildPostGameSummary(state, { map: 'black-forest', seed: 99 });

    const container = new StubNode('div');
    const copied: string[] = [];
    const sound = vi.fn();
    renderPostGameSummary(container as unknown as HTMLElement, summary, {
      onCopy: text => { copied.push(text); return true; },
      onSound: sound,
    });

    expect(container.hidden).toBe(false);
    expect(container.textContent).toContain('Map: black-forest');
    expect(container.textContent).toContain('Seed: 99');
    expect(container.textContent).toContain('Player 1');
    expect(container.textContent).toContain('Player 2');

    const copyBtn = container.all().find(n => n.dataset.postgameCopy !== undefined)!;
    copyBtn.dispatchEvent(new Event('click'));
    await Promise.resolve();
    expect(sound).toHaveBeenCalledTimes(1);
    expect(copied).toEqual([summary.reportText]);
    expect(copyBtn.textContent).toBe('Copied!');
  });

  it('falls back to a transient textarea and execCommand when navigator.clipboard is unavailable (LAN HTTP)', async () => {
    const appended: { value: string; removed: boolean }[] = [];
    const field = { value: '', style: {} as Record<string, string>, removed: false,
      setAttribute: () => undefined, select: () => undefined, remove() { this.removed = true; } };
    vi.stubGlobal('navigator', {});
    vi.stubGlobal('document', {
      activeElement: null,
      createElement: () => field,
      body: { appendChild: (node: typeof field) => { appended.push({ value: node.value, removed: false }); } },
      execCommand: (command: string) => command === 'copy',
    });
    expect(await copyTextToClipboard('match report')).toBe(true);
    expect(appended).toEqual([{ value: 'match report', removed: false }]);
    expect(field.removed).toBe(true);

    vi.stubGlobal('document', { ...{ activeElement: null, createElement: () => field, body: { appendChild: () => undefined } }, execCommand: () => false });
    expect(await copyTextToClipboard('x')).toBe(false);
    vi.stubGlobal('document', {});
    expect(await copyTextToClipboard('x')).toBe(false);
  });
});
