import { afterEach, describe, expect, it, vi } from 'vitest';
import { createGame } from '../sim/game';
import { calculateScore } from '../sim/score';
import { Hud, matchScoreRows } from './hud';
import { playerFor } from '../sim/army-teams';
import {
  SPECTATOR_READ_ONLY_REASON,
  buildSpectatorHeaderModel,
  formatSpectatorAiBadge,
  guardSpectatorAction,
  parseSpectatorPerspective,
  resolveSpectatorPerspective,
  type SpectatorPerspective,
} from './spectator';

class DomNode extends EventTarget {
  id = '';
  className = '';
  private _text = '';
  title = '';
  type = '';
  hidden = false;
  disabled = false;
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

  setAttribute(name: string, value: string): void {
    this.attributes[name] = value;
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

  closest(selector: string): DomNode | null {
    let cursor: DomNode | null = this;
    while (cursor) {
      if (cursor.matches(selector)) return cursor;
      cursor = cursor.parentElement;
    }
    return null;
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

function mountSpectatorHud(onSpectatorPerspective?: (perspective: SpectatorPerspective) => void) {
  vi.stubGlobal('document', { createElement: (tag: string) => new DomNode(tag) });
  const root = new DomNode('div');
  root.id = 'hud';

  const bar = new DomNode('div');
  bar.id = 'spectator-bar';
  bar.hidden = true;
  const badge = new DomNode('span');
  badge.className = 'spectator-badge';
  badge.dataset.spectatorMode = '';
  bar.append(badge);

  const seats = new DomNode('div');
  seats.className = 'spectator-seats';
  for (const seat of ['1', '2'] as const) {
    const node = new DomNode('div');
    node.className = 'spectator-seat';
    node.dataset.spectatorSeat = seat;
    const name = new DomNode('span');
    name.className = 'spectator-seat-name';
    const meta = new DomNode('span');
    meta.className = 'spectator-seat-meta';
    const ai = new DomNode('span');
    ai.className = 'spectator-seat-ai';
    ai.hidden = true;
    node.append(name, meta, ai);
    seats.append(node);
  }
  bar.append(seats);

  const perspectives = new DomNode('div');
  perspectives.className = 'spectator-perspectives';
  for (const [key, label] of [['1', 'P1'], ['2', 'P2'], ['all', 'Reveal All']] as const) {
    const btn = new DomNode('button');
    btn.dataset.perspective = key;
    btn.textContent = label;
    perspectives.append(btn);
  }
  bar.append(perspectives);
  root.append(bar);

  const sounds: string[] = [];
  root.addEventListener('click', event => {
    const target = event.target as DomNode | null;
    const choice = parseSpectatorPerspective(target?.closest('[data-perspective]')?.dataset.perspective);
    if (choice !== undefined) {
      sounds.push('button_ui');
      onSpectatorPerspective?.(choice);
    }
  });

  const hud = Object.create(Hud.prototype) as Hud;
  Object.assign(hud as unknown as Record<string, unknown>, {
    root,
    lastSpectatorSignature: '',
  });
  return { hud, root, bar, sounds };
}

describe('spectator perspective and read-only guard (#352)', () => {
  it('parses and resolves P1, P2 and Reveal All perspectives cleanly', () => {
    expect(parseSpectatorPerspective('1')).toBe(1);
    expect(parseSpectatorPerspective('2')).toBe(2);
    expect(parseSpectatorPerspective('all')).toBe('all');
    expect(parseSpectatorPerspective('3')).toBeUndefined();
    expect(parseSpectatorPerspective(null)).toBeUndefined();
    expect(parseSpectatorPerspective(undefined)).toBeUndefined();

    expect(resolveSpectatorPerspective(1, 2)).toEqual({ viewer: 1, revealAll: false });
    expect(resolveSpectatorPerspective(2, 1)).toEqual({ viewer: 2, revealAll: false });
    expect(resolveSpectatorPerspective('all', 1)).toEqual({ viewer: 1, revealAll: true });
    expect(resolveSpectatorPerspective('all', 2)).toEqual({ viewer: 2, revealAll: true });
  });

  it('blocks player command execution fail-closed when spectator mode is active', () => {
    const execute = vi.fn(() => ({ ok: true as const }));
    const refused = { ok: false as const, reason: SPECTATOR_READ_ONLY_REASON };

    expect(guardSpectatorAction(true, execute, refused)).toEqual(refused);
    expect(execute).not.toHaveBeenCalled();

    expect(guardSpectatorAction(false, execute, refused)).toEqual({ ok: true });
    expect(execute).toHaveBeenCalledOnce();
  });

  it('formats live AI status badges across idle, thinking, active, stopped and failed phases', () => {
    expect(formatSpectatorAiBadge(undefined)).toBeUndefined();
    expect(formatSpectatorAiBadge({
      providerID: 'openai', modelID: 'gpt-5', phase: 'idle', requestsUsed: 0, requestLimit: 100,
    })).toBe('openai/gpt-5 · Idle 0/100');
    expect(formatSpectatorAiBadge({
      providerID: 'anthropic', modelID: 'claude-4', phase: 'requesting', requestsUsed: 3, requestLimit: 50,
    })).toBe('anthropic/claude-4 · Thinking 3/50');
    expect(formatSpectatorAiBadge({
      providerID: 'google-ai-plan', modelID: 'gemini-2.5', phase: 'received', requestsUsed: 8, requestLimit: 64,
    })).toBe('google-ai-plan/gemini-2.5 · Active 8/64');
    expect(formatSpectatorAiBadge({
      providerID: 'openai', modelID: 'gpt-5', phase: 'failed', reason: 'request-cap', requestsUsed: 10, requestLimit: 10,
    })).toBe('openai/gpt-5 · Failed (request-cap) 10/10');
    expect(formatSpectatorAiBadge({
      providerID: 'openai', modelID: 'gpt-5', phase: 'stopped',
    })).toBe('openai/gpt-5 · Stopped');
  });

  it('builds live spectator header models from authoritative scores, ages and dual-seat AI telemetry', () => {
    const state = createGame(352);
    playerFor(state, 2).age = 1;
    const rows = matchScoreRows(state, 1);
    const model = buildSpectatorHeaderModel(state, rows, 'all', 'Spectator', {
      1: { providerID: 'openai', modelID: 'model-a', phase: 'requesting', requestsUsed: 2, requestLimit: 20 },
      2: { providerID: 'anthropic', modelID: 'model-b', phase: 'received', requestsUsed: 1, requestLimit: 20 },
    });

    expect(model.modeLabel).toBe('Spectator');
    expect(model.perspective).toBe('all');
    expect(model.seats[1]).toEqual({
      seat: 1,
      name: 'openai/model-a',
      color: '#ffffff',
      ageName: 'Dark Age',
      score: calculateScore(state, 1).total,
      aiBadge: 'openai/model-a · Thinking 2/20',
      aiPhase: 'requesting',
    });
    expect(model.seats[2]).toEqual({
      seat: 2,
      name: 'anthropic/model-b',
      color: '#ffffff',
      ageName: 'Feudal Age',
      score: calculateScore(state, 2).total,
      aiBadge: 'anthropic/model-b · Active 1/20',
      aiPhase: 'received',
    });
  });

  it('renders HUD spectator bar, updates AI phase/score badges and switches P1 / P2 / Reveal All', () => {
    const state = createGame(352);
    const rows = matchScoreRows(state, 1);
    const chosen: SpectatorPerspective[] = [];
    const { hud, root, bar, sounds } = mountSpectatorHud(next => chosen.push(next));

    expect(bar.hidden).toBe(true);
    expect(root.classList.contains('spectator-mode')).toBe(false);

    hud.updateSpectator(buildSpectatorHeaderModel(state, rows, 'all', 'Spectator', {
      1: { providerID: 'openai', modelID: 'm1', phase: 'requesting', requestsUsed: 1, requestLimit: 10 },
      2: { providerID: 'anthropic', modelID: 'm2', phase: 'failed', reason: 'timeout', requestsUsed: 2, requestLimit: 10 },
    }));

    expect(bar.hidden).toBe(false);
    expect(root.classList.contains('spectator-mode')).toBe(true);
    expect(bar.querySelector('[data-spectator-mode]')!.textContent).toBe('Spectator · Read-only');
    expect(bar.querySelector('[data-spectator-seat="1"]')?.querySelector('.spectator-seat-ai')?.textContent)
      .toBe('openai/m1 · Thinking 1/10');
    expect(bar.querySelector('[data-spectator-seat="1"]')?.querySelector('.spectator-seat-ai')?.dataset.phase)
      .toBe('requesting');
    expect(bar.querySelector('[data-spectator-seat="2"]')?.querySelector('.spectator-seat-ai')?.textContent)
      .toBe('anthropic/m2 · Failed (timeout) 2/10');
    expect(bar.querySelector('[data-spectator-seat="2"]')?.querySelector('.spectator-seat-ai')?.dataset.phase)
      .toBe('failed');
    expect(bar.querySelector('[data-perspective="all"]')?.classList.contains('active')).toBe(true);
    expect(bar.querySelector('[data-perspective="all"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(bar.querySelector('[data-perspective="1"]')?.getAttribute('aria-pressed')).toBe('false');

    for (const key of ['1', '2', 'all'] as const) {
      const btn = bar.querySelector(`[data-perspective="${key}"]`)!;
      const click = new Event('click');
      Object.defineProperty(click, 'target', { value: btn });
      root.dispatchEvent(click);
    }
    expect(chosen).toEqual([1, 2, 'all']);
    expect(sounds).toHaveLength(3);

    hud.updateSpectator(buildSpectatorHeaderModel(state, rows, 2, 'Replay'));
    expect(bar.querySelector('[data-spectator-mode]')!.textContent).toBe('Replay · Read-only');
    expect(bar.querySelector('[data-perspective="2"]')?.classList.contains('active')).toBe(true);
    expect(bar.querySelector('[data-perspective="all"]')?.classList.contains('active')).toBe(false);
    expect(bar.querySelector('[data-spectator-seat="1"]')?.querySelector('.spectator-seat-ai')?.hidden).toBe(true);

    hud.updateSpectator(undefined);
    expect(bar.hidden).toBe(true);
    expect(root.classList.contains('spectator-mode')).toBe(false);
  });
});
