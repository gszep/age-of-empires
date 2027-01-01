import { afterEach, describe, expect, it, vi } from 'vitest';
import { createGame } from '../sim/game';
import type { HotkeyProfile, UiAssets } from './assets';
import { Hud } from './hud';
import { minimapShowsEntity } from './minimap';
import {
  MINIMAP_COLOR_MATERIALS,
  MINIMAP_FILTER_LABELS,
  MINIMAP_FILTER_MATERIALS,
  cycleMinimapColorMode,
  cycleMinimapFilter,
  formatMinimapColorTitle,
  formatMinimapFilterTitle,
  isHotkeyBoundInProfile,
  matchMinimapHotkey,
} from './minimap-modes';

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

  querySelectorAll(selector: string): DomNode[] {
    return this.all().slice(1).filter(node => node.matches(selector));
  }
}

const keyEvent = (
  key: string,
  mods: { altKey?: boolean; ctrlKey?: boolean; metaKey?: boolean; shiftKey?: boolean } = {},
) => ({
  key,
  altKey: mods.altKey ?? false,
  ctrlKey: mods.ctrlKey ?? false,
  metaKey: mods.metaKey ?? false,
  shiftKey: mods.shiftKey ?? false,
});

afterEach(() => vi.unstubAllGlobals());

describe('AoE2:DE minimap filter & terrain mode cycling and hotkeys', () => {
  it('cycles Normal -> Combat -> Economic forward and in reverse cleanly', () => {
    expect(cycleMinimapFilter('all')).toBe('military');
    expect(cycleMinimapFilter('military')).toBe('economy');
    expect(cycleMinimapFilter('economy')).toBe('all');

    expect(cycleMinimapFilter('all', true)).toBe('economy');
    expect(cycleMinimapFilter('economy', true)).toBe('military');
    expect(cycleMinimapFilter('military', true)).toBe('all');

    expect(cycleMinimapColorMode('color')).toBe('grayscale');
    expect(cycleMinimapColorMode('grayscale')).toBe('noterrain');
    expect(cycleMinimapColorMode('noterrain')).toBe('color');
    expect(cycleMinimapColorMode('color', true)).toBe('noterrain');

    expect(MINIMAP_FILTER_LABELS).toEqual({
      all: 'Normal',
      military: 'Combat',
      economy: 'Economic',
    });
    expect(formatMinimapFilterTitle('military')).toBe('Mini-map mode: Combat (Alt+C · Alt+M or click to cycle)');
    expect(formatMinimapFilterTitle('military', true)).toContain('requires reimporting owned minimap mode icons');
    expect(formatMinimapColorTitle('grayscale')).toBe('Mini-map terrain: Simple Terrain (click to cycle)');
  });

  it('matches Alt+N/C/R/F and Alt+M cycle hotkeys while honoring profile overrides and explicit unbound nulls', () => {
    // Open-content defaults (no profile loaded)
    expect(matchMinimapHotkey(keyEvent('n', { altKey: true }))).toEqual({ kind: 'set-filter', filter: 'all' });
    expect(matchMinimapHotkey(keyEvent('c', { altKey: true }))).toEqual({ kind: 'set-filter', filter: 'military' });
    expect(matchMinimapHotkey(keyEvent('r', { altKey: true }))).toEqual({ kind: 'set-filter', filter: 'economy' });
    expect(matchMinimapHotkey(keyEvent('f', { altKey: true }))).toEqual({ kind: 'flare' });
    expect(matchMinimapHotkey(keyEvent('m', { altKey: true }))).toEqual({ kind: 'cycle-filter', reverse: false });
    expect(matchMinimapHotkey(keyEvent('M', { altKey: true, shiftKey: true }))).toEqual({ kind: 'cycle-filter', reverse: true });

    // Ctrl+Alt+R (resource cheat) must NOT trigger Economic minimap mode
    expect(matchMinimapHotkey(keyEvent('r', { altKey: true, ctrlKey: true }))).toBeUndefined();
    expect(matchMinimapHotkey(keyEvent('m'))).toBeUndefined();

    // Left-handed shipped profile: MINI_MAP_* bound to Alt+N/C/R, FLARE explicitly null (unbound)
    const leftHanded: HotkeyProfile = {
      goto: {},
      selectAll: {},
      commands: {},
      actions: {},
      names: {
        MINI_MAP_NORMAL_MODE: { key: 'N', alt: true },
        MINI_MAP_COMBAT_MODE: { key: 'C', alt: true },
        MINI_MAP_RESOURCE_MODE: { key: 'R', alt: true },
        FLARE: null,
      },
    };
    expect(matchMinimapHotkey(keyEvent('c', { altKey: true }), leftHanded)).toEqual({
      kind: 'set-filter',
      filter: 'military',
    });
    expect(matchMinimapHotkey(keyEvent('f', { altKey: true }), leftHanded)).toBeUndefined();
    expect(matchMinimapHotkey(keyEvent('m', { altKey: true }), leftHanded)).toEqual({
      kind: 'cycle-filter',
      reverse: false,
    });

    // If a custom profile binds Alt+M to another command, Alt+M yields to the profile
    const customAltM: HotkeyProfile = {
      ...leftHanded,
      commands: { 'build-market': { key: 'M', alt: true } },
    };
    expect(isHotkeyBoundInProfile(customAltM, keyEvent('m', { altKey: true }))).toBe(true);
    expect(matchMinimapHotkey(keyEvent('m', { altKey: true }), customAltM)).toBeUndefined();
  });

  it('syncs Hud minimap filter/color/flare buttons across owned Active/Hover/Normal materials, right-click reverse cycle, and fallback labels', () => {
    const materials: UiAssets['materials'] = {};
    for (const group of [MINIMAP_FILTER_MATERIALS, MINIMAP_COLOR_MATERIALS]) {
      for (const state of Object.values(group)) {
        materials[state.normal] = { type: 'Atlas', texture: `${state.normal}.png` };
        materials[state.hover] = { type: 'Atlas', texture: `${state.hover}.png` };
        materials[state.active] = { type: 'Atlas', texture: `${state.active}.png` };
      }
    }
    materials.MinimapFlareNormal = { type: 'Atlas', texture: 'MinimapFlareNormal.png' };
    materials.MinimapFlareHover = { type: 'Atlas', texture: 'MinimapFlareHover.png' };
    materials.MinimapFlareActive = { type: 'Atlas', texture: 'MinimapFlareActive.png' };

    const ui: UiAssets = {
      base: '/ui/',
      layouts: {},
      materials,
      icons: { Units: {}, Buildings: {}, Techs: {} },
    };

    const root = new DomNode('div');
    const mapPanel = new DomNode('div');
    mapPanel.id = 'map-panel';
    const filterBtn = new DomNode('button');
    filterBtn.className = 'map-button';
    filterBtn.dataset.map = 'filter';
    const colorBtn = new DomNode('button');
    colorBtn.className = 'map-button';
    colorBtn.dataset.map = 'color';
    const flareBtn = new DomNode('button');
    flareBtn.className = 'map-button';
    flareBtn.dataset.map = 'flare';
    mapPanel.append(flareBtn, colorBtn, filterBtn);
    root.append(mapPanel);

    const sounds: string[] = [];
    const minimap = { filter: 'all' as const, colorMode: 'color' as const };
    const fakeHud = Object.create(Hud.prototype) as Hud;
    Object.assign(fakeHud as unknown as Record<string, unknown>, {
      ui,
      root,
      minimap,
      flareArm: false,
      scoresShown: true,
      callbacks: { onSound: (s: string) => sounds.push(s) },
      texture: (name: string) => materials[name] ? `url('/ui/${materials[name].texture}')` : 'none',
    });

    // Initial sync: Normal + Full Terrain
    (fakeHud as unknown as { updateMinimapButtons(): void }).updateMinimapButtons();
    expect(filterBtn.dataset.mode).toBe('all');
    expect(filterBtn.classList.contains('active')).toBe(false);
    expect(filterBtn.style.backgroundImage).toContain('MinimapFilterAllNormal.png');

    // Cycle forward -> Combat ('military'), Active icon + .active class
    expect(fakeHud.cycleMinimapFilter(false)).toBe('military');
    expect(filterBtn.dataset.mode).toBe('military');
    expect(filterBtn.classList.contains('active')).toBe(true);
    expect(filterBtn.style.backgroundImage).toContain('MinimapFilterMilitaryActive.png');
    expect(filterBtn.title).toContain('Combat');

    // Direct set -> Economic ('economy')
    expect(fakeHud.setMinimapFilter('economy')).toBe('economy');
    expect(filterBtn.dataset.mode).toBe('economy');
    expect(filterBtn.style.backgroundImage).toContain('MinimapFilterEconomyActive.png');

    // Reverse cycle -> back to Combat ('military'), then Normal ('all')
    expect(fakeHud.cycleMinimapFilter(true)).toBe('military');
    expect(fakeHud.cycleMinimapFilter(true)).toBe('all');
    expect(filterBtn.classList.contains('active')).toBe(false);
    expect(filterBtn.style.backgroundImage).toContain('MinimapFilterAllNormal.png');

    // Terrain color mode sync + reverse cycle
    expect(fakeHud.cycleMinimapColorMode(false)).toBe('grayscale');
    expect(colorBtn.dataset.mode).toBe('grayscale');
    expect(colorBtn.classList.contains('active')).toBe(true);
    expect(colorBtn.style.backgroundImage).toContain('MinimapColorGreyscaleActive.png');
    expect(fakeHud.cycleMinimapColorMode(true)).toBe('color');
    expect(colorBtn.classList.contains('active')).toBe(false);

    // Flare toggle & consume syncs Active/Normal materials
    expect(fakeHud.toggleFlare()).toBe(true);
    expect(flareBtn.classList.contains('active')).toBe(true);
    expect(flareBtn.style.backgroundImage).toContain('MinimapFlareActive.png');
    expect(fakeHud.consumeFlare()).toBe(true);
    expect(flareBtn.classList.contains('active')).toBe(false);
    expect(flareBtn.style.backgroundImage).toContain('MinimapFlareNormal.png');

    // Open-content fallback writes readable mode text on the buttons
    Object.assign(fakeHud as unknown as Record<string, unknown>, { ui: undefined });
    fakeHud.setMinimapFilter('military');
    expect(filterBtn.textContent).toBe('Combat');
  });

  it('filters Britons and Inca units, buildings, and resources across Normal, Combat, and Economic modes', () => {
    const state = createGame(138);
    // Normal ('all'): terrain + resources + villagers + military + buildings
    for (const kind of ['villager', 'militia', 'archer', 'resource', 'relic', 'town-center', 'market'] as const) {
      expect(minimapShowsEntity({ kind, owner: 1, order: { kind: 'idle' } }, state, 1, 'all')).toBe(true);
    }
    // Combat ('military'): combat/support units only, hiding trees/resources/villagers/trade
    expect(minimapShowsEntity({ kind: 'archer', owner: 1, order: { kind: 'idle' } }, state, 1, 'military')).toBe(true);
    expect(minimapShowsEntity({ kind: 'monk', owner: 2, order: { kind: 'idle' } }, state, 1, 'military')).toBe(true);
    expect(minimapShowsEntity({ kind: 'villager', owner: 1, order: { kind: 'idle' } }, state, 1, 'military')).toBe(false);
    expect(minimapShowsEntity({ kind: 'resource', owner: 0 }, state, 1, 'military')).toBe(false);
    // Economic ('economy'): own idle villagers, own trade units, and trade buildings while hiding military
    expect(minimapShowsEntity({ kind: 'villager', owner: 1, order: { kind: 'idle' } }, state, 1, 'economy')).toBe(true);
    expect(minimapShowsEntity({ kind: 'trade-cart', owner: 1, order: { kind: 'idle' } }, state, 1, 'economy')).toBe(true);
    expect(minimapShowsEntity({ kind: 'market', owner: 2, order: { kind: 'idle' } }, state, 1, 'economy')).toBe(true);
    expect(minimapShowsEntity({ kind: 'archer', owner: 1, order: { kind: 'idle' } }, state, 1, 'economy')).toBe(false);
  });

  it('disables mode buttons gracefully with a reimport notice when owned Normal icons are incomplete', () => {
    const partialUi: UiAssets = {
      base: '/ui/',
      layouts: {},
      materials: {
        MinimapFilterAllNormal: { type: 'Atlas', texture: 'MinimapFilterAllNormal.png' },
        // Missing Military & Economy Normal icons!
        MinimapColorFullNormal: { type: 'Atlas', texture: 'MinimapColorFullNormal.png' },
      },
      icons: { Units: {}, Buildings: {}, Techs: {} },
    };
    const root = new DomNode('div');
    const filterBtn = new DomNode('button');
    filterBtn.className = 'map-button';
    filterBtn.dataset.map = 'filter';
    const colorBtn = new DomNode('button');
    colorBtn.className = 'map-button';
    colorBtn.dataset.map = 'color';
    root.append(colorBtn, filterBtn);

    const fakeHud = Object.create(Hud.prototype) as Hud;
    Object.assign(fakeHud as unknown as Record<string, unknown>, {
      ui: partialUi,
      root,
      minimap: { filter: 'all', colorMode: 'color' },
      texture: () => 'none',
    });

    (fakeHud as unknown as { updateMinimapButtons(): void }).updateMinimapButtons();
    expect(filterBtn.disabled).toBe(true);
    expect(filterBtn.title).toContain('requires reimporting owned minimap mode icons');
    expect(colorBtn.disabled).toBe(true);
    expect(colorBtn.title).toContain('requires reimporting owned minimap mode icons');
  });
});
