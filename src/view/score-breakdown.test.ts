import { afterEach, describe, expect, it, vi } from 'vitest';
import { createArmyGame } from '../sim/army-scenario';
import { FALLBACK_RULES } from '../sim/data';
import { createGame } from '../sim/game';
import { calculateScore } from '../sim/score';
import type { BuildingKind, Entity, GameState, PlayerId } from '../sim/types';
import { Hud, matchScoreRows } from './hud';
import { playerFor } from '../sim/army-teams';
import {
  attachScoreBreakdownTooltips,
  canViewScoreBreakdown,
  formatScoreRowTooltip,
  visibleScoreBreakdown,
} from './score-breakdown';

class DomNode extends EventTarget {
  id = '';
  className = '';
  private _text = '';
  title = '';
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
    return this.children.length ? this.children.map(c => c.textContent).join('') : this._text;
  }

  set textContent(value: string) {
    this._text = value;
    for (const child of this.children) child.parentElement = null;
    this.children = [];
  }

  append(...nodes: (DomNode | string)[]): void {
    for (const node of nodes) {
      if (typeof node === 'string') {
        const textSpan = new DomNode('#text');
        textSpan.textContent = node;
        textSpan.parentElement = this;
        this.children.push(textSpan);
      } else {
        node.parentElement = this;
        this.children.push(node);
      }
    }
  }

  replaceChildren(...nodes: DomNode[]): void {
    for (const child of this.children) child.parentElement = null;
    this.children = [];
    this.append(...nodes);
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

function addBuilding(state: GameState, owner: PlayerId, kind: BuildingKind, x = 25, y = 25): Entity {
  const rule = state.rules.buildings[kind];
  const entity: Entity = {
    id: state.nextId++,
    kind,
    owner,
    position: { x, y },
    hp: rule.hp,
    maxHp: rule.hp,
    radius: rule.radius,
    activity: 'idle',
    order: { kind: 'idle' },
  };
  state.entities.push(entity);
  return entity;
}

afterEach(() => vi.unstubAllGlobals());

describe('AoE2:DE fog-safe live scoreboard sub-score breakdown tooltips', () => {
  it('exposes Military, Economy, Tech, and Society sub-scores for own seat while hiding enemy sub-scores in 1v1', () => {
    const state = createGame(359, FALLBACK_RULES);
    // Give P1 and P2 distinct non-zero Military, Economy, Tech, and Society sub-scores
    playerFor(state, 1).scoreKilledValue = 85;
    playerFor(state, 1).scoreSpentOnResearch = 300;
    addBuilding(state, 1, 'castle', 30, 30);

    playerFor(state, 2).scoreKilledValue = 444;
    playerFor(state, 2).food = 9990;
    playerFor(state, 2).scoreSpentOnResearch = 1500;
    addBuilding(state, 2, 'wonder', 80, 80);

    expect(canViewScoreBreakdown(state, 1, 1)).toBe(true);
    expect(canViewScoreBreakdown(state, 1, 2)).toBe(false);
    expect(visibleScoreBreakdown(state, 1, 2)).toBeUndefined();

    const p1Raw = calculateScore(state, 1);
    const p2Raw = calculateScore(state, 2);
    const p1Breakdown = visibleScoreBreakdown(state, 1, 1)!;
    expect(p1Breakdown).toEqual({
      military: Math.floor(p1Raw.military),
      economy: Math.floor(p1Raw.economy),
      technology: Math.floor(p1Raw.technology),
      society: Math.floor(p1Raw.society),
      total: p1Raw.total,
    });
    expect(p1Breakdown.military).toBe(85);
    expect(p1Breakdown.society).toBeGreaterThan(0);

    const rows = attachScoreBreakdownTooltips(
      state,
      1,
      matchScoreRows(state, 1, id => ({ name: id === 1 ? 'Ysgramor' : 'Enemy AI' })),
    );

    expect(rows[0].scoreTooltip).toBe(
      `Ysgramor: ${p1Raw.total} — Military ${p1Breakdown.military} · Economy ${p1Breakdown.economy} · Tech ${p1Breakdown.technology} · Society ${p1Breakdown.society}`,
    );
    // Enemy tooltip shows ONLY public total score — zero Military/Economy/Tech/Society leakage!
    expect(rows[1].scoreTooltip).toBe(`Enemy AI: ${p2Raw.total}`);
    expect(rows[1].scoreTooltip).not.toMatch(/Military|Economy|Tech|Society/);
    expect(rows[1].scoreTooltip).not.toContain('444');
  });

  it('shares sub-score breakdown with allied co-op teammates while keeping all opposing team seats fog-safe', () => {
    const state = createArmyGame(360, FALLBACK_RULES, [
      { id: 1, team: 1, civ: FALLBACK_RULES.civilization.key },
      { id: 2, team: 1, civ: FALLBACK_RULES.civilization.key },
      { id: 3, team: 2, civ: FALLBACK_RULES.civilization.key },
      { id: 4, team: 2, civ: FALLBACK_RULES.civilization.key },
    ]);
    playerFor(state, 2)!.scoreKilledValue = 120;
    playerFor(state, 3)!.scoreKilledValue = 777;
    state.armies!.seats[3].defeated = true; // seat 4 defeated

    // Seat 1 (Team 1) can inspect own (1) and ally (2), never enemies (3, 4)
    expect(canViewScoreBreakdown(state, 1, 1)).toBe(true);
    expect(canViewScoreBreakdown(state, 1, 2)).toBe(true);
    expect(canViewScoreBreakdown(state, 1, 3)).toBe(false);
    expect(canViewScoreBreakdown(state, 1, 4)).toBe(false);

    const rows = attachScoreBreakdownTooltips(
      state,
      1,
      matchScoreRows(state, 1, id => ({ name: id === 1 ? 'Ysgramor' : id === 2 ? 'Artemis' : `Raider ${id}` })),
    );

    expect(rows[0].scoreTooltip).toContain('Military ');
    expect(rows[1].scoreTooltip).toContain('Artemis:');
    expect(rows[1].scoreTooltip).toContain('Military 120');
    expect(rows[2].scoreTooltip).toBe(`Raider 3: ${calculateScore(state, 3).total}`);
    expect(rows[2].scoreTooltip).not.toMatch(/Military|Economy|Tech|Society/);
    expect(rows[3].scoreTooltip).toBe(`Raider 4 was defeated — Score: ${calculateScore(state, 4).total}`);
    expect(rows[3].scoreTooltip).not.toMatch(/Military|Economy|Tech|Society/);

    // Spectator/replay revealAll: true unlocks breakdown for every seat
    const revealedEnemy = formatScoreRowTooltip(state, 1, rows[2], { revealAll: true });
    expect(revealedEnemy).toContain('Military 777');
  });

  it('wires scoreTooltip into #score-panel DOM rows via title and aria-label with zero innerHTML', () => {
    vi.stubGlobal('document', { createElement: (tag: string) => new DomNode(tag) });
    const root = new DomNode('div');
    const scorePanel = new DomNode('div');
    scorePanel.id = 'score-panel';
    root.append(scorePanel);

    const fakeHud = Object.create(Hud.prototype) as Hud;
    Object.assign(fakeHud as unknown as Record<string, unknown>, {
      root,
      strings: {},
      texture: () => 'none',
    });

    const state = createGame(361, FALLBACK_RULES);
    const rows = attachScoreBreakdownTooltips(
      state,
      1,
      matchScoreRows(state, 1, id => ({ name: id === 1 ? 'Ysgramor' : 'Computer' })),
    );
    fakeHud.updateScore(rows);

    const rendered = scorePanel.querySelectorAll('.score-row');
    expect(rendered).toHaveLength(2);
    expect(rendered[0].title).toContain('Military ');
    expect(rendered[0].getAttribute('aria-label')).toBe(rendered[0].title);
    expect(rendered[1].title).toBe(`Computer: ${rows[1].score}`);
    expect(rendered[1].title).not.toMatch(/Military|Economy|Tech|Society/);
  });
});
