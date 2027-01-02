import { afterEach, describe, expect, it, vi } from 'vitest';
import { createGame } from '../sim/game';
import { createArmyGame } from '../sim/army-scenario';
import { FALLBACK_RULES } from '../sim/data';
import { checksumState } from '../sim/checksum';
import { playerFor } from '../sim/army-teams';
import {
  MatchStatsTracker,
  POST_GAME_TABS,
  buildPostGameSummary,
  copyTextToClipboard,
  formatMatchDuration,
  renderPostGameSummary,
  type PostGameTimelineSample,
} from './post-game';

class StubNode extends EventTarget {
  id = '';
  className = '';
  type = '';
  title = '';
  hidden = false;
  dataset: Record<string, string | undefined> = {};
  attributes: Record<string, string> = {};
  style: Record<string, string> = {};
  children: StubNode[] = [];
  private _text = '';
  constructor(readonly tagName: string) { super(); }
  get textContent(): string {
    return this.children.length ? this.children.map(c => c.textContent).join('') : this._text;
  }
  set textContent(v: string) { this._text = v; this.children = []; }
  setAttribute(name: string, value: string): void {
    this.attributes[name] = value;
    if (name === 'class') this.className = value;
    if (name === 'id') this.id = value;
  }
  getAttribute(name: string): string | null {
    return Object.hasOwn(this.attributes, name) ? this.attributes[name] : null;
  }
  focus(): void { /* noop */ }
  append(...nodes: StubNode[]): void { this.children.push(...nodes); }
  appendChild(node: StubNode): StubNode { this.children.push(node); return node; }
  all(): StubNode[] { return [this, ...this.children.flatMap(c => c.all())]; }
}

function stubDom(): void {
  vi.stubGlobal('document', {
    createElement: (tag: string) => new StubNode(tag),
    createElementNS: (_ns: string, tag: string) => new StubNode(tag),
  });
}

afterEach(() => vi.unstubAllGlobals());

describe('post-game summary, 6 official AoE2:DE statistics tabs & live tracker (#458)', () => {
  it('formats match durations cleanly in mm:ss and h:mm:ss', () => {
    expect(formatMatchDuration(0)).toBe('0:00');
    expect(formatMatchDuration(65)).toBe('1:05');
    expect(formatMatchDuration(3661)).toBe('1:01:01');
  });

  it('builds 1v1 post-game summary with score breakdown, living units, banked resources, tech count, explored %, and seed report without mutating state', () => {
    const state = createGame(402, FALLBACK_RULES);
    state.tick = 12_400; // 620s = 10:20
    state.winner = 1;
    playerFor(state, 1).age = 2;
    playerFor(state, 1).food = 512.7;
    playerFor(state, 1).wood = 340.2;
    playerFor(state, 1).gold = 210.9;
    playerFor(state, 1).stone = 125.0;
    playerFor(state, 1).researched.push('automatic-104', 'feudal-age', 'loom', 'castle-age');

    const beforeHash = checksumState(state);
    const summary = buildPostGameSummary(state, { map: 'arabia', seed: 402, mode: 'random-map' });
    expect(checksumState(state)).toBe(beforeHash);

    expect(summary.durationLabel).toBe('10:20');
    expect(summary.tick).toBe(12_400);
    expect(summary.map).toBe('arabia');
    expect(summary.mapLabel).toBe('Arabia');
    expect(summary.seed).toBe(402);
    expect(summary.rows).toHaveLength(2);
    expect(summary.hasLiveTracking).toBe(false);
    expect(summary.hasLiveTimeline).toBe(false);

    const p1 = summary.rows.find(r => r.seat === 1)!;
    const p2 = summary.rows.find(r => r.seat === 2)!;
    expect(p1.winner).toBe(true);
    expect(p1.defeated).toBe(false);
    expect(p1.finalAge).toBe('Castle Age');
    expect(p1.ageIndex).toBe(2);
    expect(p1.livingVillagers).toBeGreaterThanOrEqual(3);
    expect(p1.livingMilitary).toBeGreaterThanOrEqual(1);
    expect(p1.banked).toEqual({ food: 512, wood: 340, gold: 210, stone: 125 });
    expect(p1.totalScore).toBeGreaterThan(0);
    expect(p1.technologiesResearched).toBe(3); // excludes automatic-104
    expect(p1.exploredPercent).toBeGreaterThan(0);
    // Cold snapshot leaves historical combat deltas honestly undefined (rendered as `—`).
    expect(p1.unitsKilled).toBeUndefined();
    expect(p1.unitsLost).toBeUndefined();
    expect(p1.buildingsRazed).toBeUndefined();
    expect(p1.tradeProfit).toBeUndefined();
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

    const summary = buildPostGameSummary(state, { map: 'black-forest', seed: 77 });
    expect(summary.rows.map(r => r.team)).toEqual([1, 1, 2]);
    expect(summary.rows.filter(r => r.team === 1).every(r => r.winner && !r.defeated)).toBe(true);
    expect(summary.rows.find(r => r.seat === 3)).toMatchObject({ winner: false, defeated: true });
    expect(summary.reportText).toContain('P1[T1]');
    expect(summary.reportText).toContain('P2[T1]');
    expect(summary.reportText).toContain('P3[T2]');
  });

  it('tracks live timeline samples, age-up times, combat kills/losses, tributes, and high-water marks with zero GameState checksum impact', () => {
    const state = createGame(808, FALLBACK_RULES);
    const tracker = new MatchStatsTracker();

    const hash0 = checksumState(state);
    tracker.observe(state);
    expect(checksumState(state)).toBe(hash0);
    expect(tracker.hasFullHistory).toBe(true);

    // Advance time: P1 gathers food, advances to Feudal at 10:00 (tick 12000), kills a P2 villager, sends tribute.
    state.tick = 12_000;
    playerFor(state, 1).age = 1;
    playerFor(state, 1).food += 450;
    playerFor(state, 1).scoreKilledValue = (playerFor(state, 1).scoreKilledValue ?? 0) + 10;
    const p2Vil = state.entities.find(e => e.owner === 2 && e.kind === 'villager')!;
    p2Vil.dead = true;
    tracker.recordTribute(1, 2, [{ resource: 'wood', amount: 100, fee: 30 }]);

    const hash1 = checksumState(state);
    tracker.observe(state);
    expect(checksumState(state)).toBe(hash1);

    // Advance again: P1 reaches Castle Age at 20:00 (tick 24000), P2 reaches Feudal at 20:00.
    state.tick = 24_000;
    playerFor(state, 1).age = 2;
    playerFor(state, 2).age = 1;
    state.winner = 1;

    const summary = buildPostGameSummary(state, { map: 'black-forest', seed: 808 }, { tracker });
    expect(summary.hasLiveTracking).toBe(true);
    expect(summary.hasLiveTimeline).toBe(true);
    expect(summary.timeline.length).toBeGreaterThanOrEqual(3);

    const p1 = summary.rows.find(r => r.seat === 1)!;
    const p2 = summary.rows.find(r => r.seat === 2)!;
    expect(p1.feudalAgeSeconds).toBe(600);
    expect(p1.castleAgeSeconds).toBe(1200);
    expect(p2.feudalAgeSeconds).toBe(1200);
    expect(p1.unitsKilled).toBe(1);
    expect(p2.unitsLost).toBe(1);
    expect(p1.tributeSent).toBe(130);
    expect(p2.tributeReceived).toBe(100);
    expect(p1.collected?.food).toBeGreaterThanOrEqual(450);
  });

  it('renders all 6 official AoE2:DE tabs, gold column leaders, fastest age highlight, SVG Timeline, and Copy Match Info (#copy-match-info)', async () => {
    stubDom();
    const state = createArmyGame(524, FALLBACK_RULES, [
      { id: 1, team: 1, civ: FALLBACK_RULES.civilization.key },
      { id: 2, team: 1, civ: FALLBACK_RULES.civilization.key },
      { id: 3, team: 2, civ: FALLBACK_RULES.civilization.key },
    ]);
    state.tick = 70_088;
    state.armies!.seats[2].defeated = true;
    state.teamVictory = { team: 1, seats: [1, 2] };
    playerFor(state, 1).age = 3;
    playerFor(state, 1).food = 2023;
    playerFor(state, 1).scoreKilledValue = 1024;
    playerFor(state, 1).researched.push('feudal-age', 'castle-age', 'imperial-age', 'loom');
    playerFor(state, 2).age = 2;
    playerFor(state, 2).wood = 3820;

    const timeline: PostGameTimelineSample[] = [
      { tick: 0, seconds: 0, pop: { 1: 4, 2: 4, 3: 4 }, score: { 1: 120, 2: 120, 3: 120 } },
      { tick: 35_000, seconds: 1750, pop: { 1: 42, 2: 38, 3: 24 }, score: { 1: 4100, 2: 3200, 3: 1800 } },
      { tick: 70_088, seconds: 3504, pop: { 1: 79, 2: 78, 3: 10 }, score: { 1: 8149, 2: 5656, 3: 1100 } },
    ];
    const summary = buildPostGameSummary(state, { map: 'black-forest', seed: 524 }, { timeline });
    summary.rows.find(r => r.seat === 1)!.feudalAgeSeconds = 610;
    summary.rows.find(r => r.seat === 2)!.feudalAgeSeconds = 740;

    const container = new StubNode('div');
    const copied: string[] = [];
    const sound = vi.fn();
    renderPostGameSummary(container as unknown as HTMLElement, summary, {
      onCopy: text => { copied.push(text); return true; },
      onSound: sound,
    });

    expect(container.hidden).toBe(false);
    expect(container.textContent).toContain('Map: black-forest');
    expect(container.textContent).toContain('Seed: 524');
    expect(container.textContent).toContain('Player 1');
    expect(container.textContent).toContain('Player 2');

    // All 6 official AoE2:DE tabs are rendered.
    const tabs = container.all().filter(n => n.dataset.postgameTab !== undefined);
    expect(tabs.map(t => t.dataset.postgameTab)).toEqual(POST_GAME_TABS.map(t => t.id));
    expect(tabs[0].dataset.active).toBe('true');

    // Overall tab highlights highest Military / Total Score cells with data-leader="true" + star icon + team totals.
    const overallLeaders = container.all().filter(n => n.dataset.leader === 'true');
    expect(overallLeaders.length).toBeGreaterThanOrEqual(2);
    expect(container.all().some(n => n.dataset.teamTotal === '1')).toBe(true);
    expect(container.all().some(n => n.dataset.teamTotal === '2')).toBe(true);

    // Switch to Military tab -> shows Military Score, Units Killed (honest `—` on cold snapshot), Largest Army.
    const milTab = tabs.find(t => t.dataset.postgameTab === 'military')!;
    milTab.dispatchEvent(new Event('click'));
    expect(milTab.dataset.active).toBe('true');
    expect(container.textContent).toContain('Military Score');
    expect(container.textContent).toContain('Units Killed');
    expect(container.textContent).toContain('Largest Army');
    expect(container.textContent).toContain('—');

    // Switch to Economy tab -> shows Economy Score, Food/Wood/Gold/Stone, Villagers, Trade Profit, Tribute.
    const ecoTab = tabs.find(t => t.dataset.postgameTab === 'economy')!;
    ecoTab.dispatchEvent(new Event('click'));
    expect(container.textContent).toContain('Economy Score');
    expect(container.textContent).toContain('Trade Profit');
    expect(container.textContent).toContain('3,820');

    // Switch to Technology tab -> highlights fastest Feudal Age (P1 at 10:10 vs P2 at 12:20).
    const techTab = tabs.find(t => t.dataset.postgameTab === 'technology')!;
    techTab.dispatchEvent(new Event('click'));
    expect(container.textContent).toContain('Technology Score');
    expect(container.textContent).toContain('10:10');
    expect(container.textContent).toContain('% Map Explored');
    const feudalLeaders = container.all().filter(n => n.dataset.col === 'feudal-age' && n.dataset.leader === 'true');
    expect(feudalLeaders).toHaveLength(1);
    expect(feudalLeaders[0].textContent).toContain('10:10');

    // Switch to Society tab -> Castles Built, Wonders Built, Relics Captured.
    const socTab = tabs.find(t => t.dataset.postgameTab === 'society')!;
    socTab.dispatchEvent(new Event('click'));
    expect(container.textContent).toContain('Society Score');
    expect(container.textContent).toContain('Castles Built');
    expect(container.textContent).toContain('Relics Captured');

    // Switch to Timeline tab -> renders SVG stacked area polygons + Age-up marker II + mode toggle.
    const timelineTab = tabs.find(t => t.dataset.postgameTab === 'timeline')!;
    timelineTab.dispatchEvent(new Event('click'));
    const svg = container.all().find(n => n.tagName === 'svg');
    expect(svg).toBeDefined();
    const polygons = container.all().filter(n => n.tagName === 'polygon');
    expect(polygons).toHaveLength(3);
    const ageMarkers = container.all().filter(n => n.getAttribute('data-age-marker') === 'II');
    expect(ageMarkers.length).toBeGreaterThanOrEqual(2);

    // Toggle Timeline metric to Score Share.
    const scoreModeBtn = container.all().find(n => n.dataset.timelineMetric === 'score')!;
    scoreModeBtn.dispatchEvent(new Event('click'));
    expect(container.all().find(n => n.dataset.timelineMetric === 'score')!.className).toContain('active');

    // Keyboard ArrowRight wraps from Timeline back to Overall.
    const arrowRight = new Event('keydown', { cancelable: true }) as Event & { key?: string };
    arrowRight.key = 'ArrowRight';
    timelineTab.dispatchEvent(arrowRight);
    expect(tabs[0].dataset.active).toBe('true');

    // Copy Match Info button preserves both #copy-match-info and [data-postgame-copy].
    const copyBtn = container.all().find(n => n.id === 'copy-match-info' && n.dataset.postgameCopy !== undefined)!;
    expect(copyBtn).toBeDefined();
    copyBtn.dispatchEvent(new Event('click'));
    await Promise.resolve();
    expect(copied).toEqual([summary.reportText]);
    expect(copyBtn.textContent).toBe('Copied!');
    expect(sound.mock.calls.length).toBeGreaterThanOrEqual(7);
  });

  it('gracefully renders final-state proportional bars on Timeline tab when opened from a cold snapshot without prior samples', () => {
    stubDom();
    const state = createGame(99, FALLBACK_RULES);
    state.tick = 12_000;
    state.winner = 1;
    const summary = buildPostGameSummary(state, { map: 'arabia', seed: 99 });
    expect(summary.hasLiveTimeline).toBe(false);

    const container = new StubNode('div');
    renderPostGameSummary(container as unknown as HTMLElement, summary, { initialTab: 'timeline' });
    const svg = container.all().find(n => n.tagName === 'svg');
    expect(svg).toBeDefined();
    expect(container.all().filter(n => n.tagName === 'polygon')).toHaveLength(0);
    expect(container.all().filter(n => n.tagName === 'rect').length).toBeGreaterThanOrEqual(4);
    expect(container.textContent).toContain('Snapshot Share');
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
