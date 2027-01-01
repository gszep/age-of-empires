import { afterEach, describe, expect, it, vi } from 'vitest';
import { createGame } from '../sim/game';
import type { Entity, GameState, PlayerId } from '../sim/types';
import { Hud } from './hud';
import {
  countIdleMilitaryUnits,
  countIdleVillagers,
  describeIdleHudBanners,
  describeIdleMilitaryBanner,
  describeIdleVillagerBanner,
} from './idle-banners';

class DomNode extends EventTarget {
  id = '';
  className = '';
  private _text = '';
  title = '';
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
    return this.children.length ? this.children.map(c => c.textContent).join('') : this._text;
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
}

function spawn(
  state: GameState,
  kind: Entity['kind'],
  owner: PlayerId | 0,
  extra: Partial<Entity> = {},
): Entity {
  const entity: Entity = {
    id: state.nextId++,
    kind,
    owner,
    position: { x: 25, y: 25 },
    hp: 40,
    maxHp: 40,
    radius: 0.2,
    activity: 'idle',
    order: { kind: 'idle' },
    ...extra,
  };
  state.entities.push(entity);
  return entity;
}

afterEach(() => vi.unstubAllGlobals());

describe('AoE2:DE idle-villager and idle-military banner descriptors & HUD sync', () => {
  it('formats singular, plural, zero, and malformed counts cleanly for both idle villagers and idle military', () => {
    expect(describeIdleVillagerBanner(0)).toEqual({
      count: 0,
      alert: false,
      dimmed: true,
      badgeText: '',
      tooltip: 'No idle villagers',
    });
    expect(describeIdleVillagerBanner(-3).tooltip).toBe('No idle villagers');
    expect(describeIdleVillagerBanner(Number.NaN).tooltip).toBe('No idle villagers');

    expect(describeIdleVillagerBanner(1)).toEqual({
      count: 1,
      alert: true,
      dimmed: false,
      badgeText: '1',
      tooltip: '1 idle villager — click or press . to jump, Shift+. to select all',
    });
    expect(describeIdleVillagerBanner(4)).toEqual({
      count: 4,
      alert: true,
      dimmed: false,
      badgeText: '4',
      tooltip: '4 idle villagers — click or press . to jump, Shift+. to select all',
    });

    expect(describeIdleMilitaryBanner(0)).toEqual({
      count: 0,
      alert: false,
      dimmed: true,
      badgeText: '',
      tooltip: 'No idle military units',
    });
    expect(describeIdleMilitaryBanner(1)).toEqual({
      count: 1,
      alert: true,
      dimmed: false,
      badgeText: '1',
      tooltip: '1 idle military unit — press , to jump, Shift+, to select all',
    });
    expect(describeIdleMilitaryBanner(5)).toEqual({
      count: 5,
      alert: true,
      dimmed: false,
      badgeText: '5',
      tooltip: '5 idle military units — press , to jump, Shift+, to select all',
    });
  });

  it('counts strictly own non-garrisoned idle villagers and idle military without leaking enemy units', () => {
    const state = createGame(377);
    state.entities = [];

    spawn(state, 'villager', 1);
    spawn(state, 'villager', 1, { order: { kind: 'move', target: { x: 40, y: 40 } } });
    const shelteredVil = spawn(state, 'villager', 1);
    spawn(state, 'town-center', 1, { garrison: [shelteredVil] });

    spawn(state, 'militia', 1);
    spawn(state, 'archer', 1);
    spawn(state, 'monk', 1); // unladen monk -> support military
    const relic = spawn(state, 'relic', 0);
    spawn(state, 'monk', 1, { relics: [relic] }); // relic-carrying monk excluded
    spawn(state, 'trade-cart', 1);
    spawn(state, 'transport-ship', 1);
    spawn(state, 'king', 1);
    spawn(state, 'militia', 2); // enemy idle soldier -> strictly excluded
    spawn(state, 'villager', 2); // enemy idle villager -> strictly excluded

    expect(countIdleVillagers(state, 1)).toBe(1);
    expect(countIdleMilitaryUnits(state, 1)).toBe(3);

    const banners = describeIdleHudBanners(state, 1);
    expect(banners.villagers.count).toBe(1);
    expect(banners.military.count).toBe(3);
    expect(banners.combinedTooltip).toBe(
      '1 idle villager — click or press . to jump, Shift+. to select all\n'
      + '3 idle military units — press , to jump, Shift+, to select all',
    );
  });

  it('syncs .idle-alert / .idle-calm classes, dataset counters, and accessible tooltips in Hud.updateResources without altering layout geometry', () => {
    vi.stubGlobal('document', { createElement: (tag: string) => new DomNode(tag) });
    vi.stubGlobal('innerWidth', 1920);
    vi.stubGlobal('innerHeight', 1080);
    vi.stubGlobal('devicePixelRatio', 1);

    const root = new DomNode('div');
    const idleBadge = new DomNode('span');
    idleBadge.className = 'workers idle-count';
    idleBadge.dataset.workers = 'idle';
    const idleBtn = new DomNode('button');
    idleBtn.className = 'idle-villager';
    idleBtn.dataset.command = 'idle-villager';
    root.append(idleBadge, idleBtn);

    const fakeHud = Object.create(Hud.prototype) as Hud;
    const resourceValues: Record<string, DomNode> = {
      wood: new DomNode('span'),
      food: new DomNode('span'),
      gold: new DomNode('span'),
      stone: new DomNode('span'),
      population: new DomNode('span'),
    };
    Object.assign(fakeHud as unknown as Record<string, unknown>, {
      root,
      resourceValues,
      sdfLabels: { resize() {} },
      setResourceText() {},
      texture: () => 'none',
    });

    const state = createGame(378);
    // Fresh createGame has 3 idle villagers + 1 idle scout for player 1
    fakeHud.updateResources(state, 1, {
      workers: { food: 0, wood: 0, gold: 0, stone: 0 },
      villagers: 3,
      idle: 3,
      ageShield: 'AgeDark',
      ageName: 'Dark Age',
      ageProgress: 0,
    });

    expect(idleBtn.classList.contains('idle-alert')).toBe(true);
    expect(idleBtn.classList.contains('idle-calm')).toBe(false);
    expect(idleBadge.classList.contains('idle-alert')).toBe(true);
    expect(idleBadge.textContent).toBe('3');
    expect(idleBtn.dataset.idleVillagers).toBe('3');
    expect(idleBtn.dataset.idleMilitary).toBe('1');
    expect(idleBtn.title).toContain('3 idle villagers — click or press . to jump, Shift+. to select all');
    expect(idleBtn.title).toContain('1 idle military unit — press , to jump, Shift+, to select all');
    expect(idleBtn.getAttribute('aria-label')).toBe(idleBtn.title);

    // Clear all owned idle units -> switches cleanly to calm state ("No idle villagers")
    for (const e of state.entities) {
      if (e.owner === 1 && e.order.kind === 'idle') {
        e.order = { kind: 'move', target: { x: 10, y: 10 } };
      }
    }
    fakeHud.updateResources(state, 1, {
      workers: { food: 2, wood: 1, gold: 0, stone: 0 },
      villagers: 3,
      idle: 0,
      ageShield: 'AgeDark',
      ageName: 'Dark Age',
      ageProgress: 0,
    });

    expect(idleBtn.classList.contains('idle-alert')).toBe(false);
    expect(idleBtn.classList.contains('idle-calm')).toBe(true);
    expect(idleBadge.classList.contains('idle-alert')).toBe(false);
    expect(idleBadge.textContent).toBe('');
    expect(idleBtn.dataset.idleVillagers).toBe('0');
    expect(idleBtn.dataset.idleMilitary).toBe('0');
    expect(idleBtn.title).toBe('No idle villagers');
    // Inline placement styles remain untouched (zero geometry mutation)
    expect(idleBtn.style.left).toBeUndefined();
    expect(idleBtn.disabled).toBe(false);
  });
});
