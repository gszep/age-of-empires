import { afterEach, describe, expect, it, vi } from 'vitest';
import { createGame } from '../sim/game';
import { FALLBACK_RULES, TICK_SECONDS } from '../sim/data';
import type { UiAssets } from './assets';
import type { GlyphArray } from './sdf-text';
import {
  Hud,
  condensePendingProductionItems,
  idleBadgeBox,
  menuTechtreeMaterial,
  minimapDiamondBox,
  type ProductionItem,
} from './hud';
import { widgetBox } from './layout';
import './style.css';

/** Lightweight DOM stub (matching command-help.test.ts) with zero Node fs/IO so test-selection stays non-opaque. */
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

  get childElementCount(): number { return this.children.length; }

  append(...nodes: DomNode[]): void {
    for (const node of nodes) {
      node.parentElement = this;
      this.children.push(node);
    }
  }

  appendChild(node: DomNode): DomNode {
    this.append(node);
    return node;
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

  removeAttribute(name: string): void {
    delete this.attributes[name];
    if (name === 'title') this.title = '';
  }

  remove(): void {
    if (this.parentElement) {
      this.parentElement.children = this.parentElement.children.filter(c => c !== this);
      this.parentElement = null;
    }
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

function mountProductionHud() {
  vi.stubGlobal('document', { createElement: (tag: string) => new DomNode(tag) });
  const root = new DomNode('div');
  root.id = 'hud';

  const popValue = new DomNode('span');
  popValue.dataset.value = 'population';
  root.append(popValue);

  const popFlash = new DomNode('div');
  popFlash.id = 'population-flash';
  popFlash.hidden = true;
  root.append(popFlash);

  const warning = new DomNode('div');
  warning.id = 'production-warning';
  warning.hidden = true;
  const warningText = new DomNode('span');
  warningText.className = 'warning-text';
  warning.append(warningText);
  root.append(warning);

  const queue = new DomNode('div');
  queue.id = 'global-production';
  queue.hidden = true;
  root.append(queue);

  const selectedProducers: number[] = [];
  queue.addEventListener('click', event => {
    const target = event.target as DomNode | null;
    const id = target?.closest('[data-producer]')?.dataset.producer;
    if (id) selectedProducers.push(Number(id));
  });

  const fakeHud = Object.create(Hud.prototype) as Hud;
  Object.assign(fakeHud as unknown as Record<string, unknown>, {
    root,
    strings: {},
    productionSignature: '',
  });
  return { hud: fakeHud, root, queue, warning, popValue, popFlash, selectedProducers };
}

describe('global production queue condensing (#411)', () => {
  it('condenses identical queued units in row 2 into one icon with the combined count while keeping active row 1 entries distinct', () => {
    const { hud, queue, selectedProducers } = mountProductionHud();
    const items: ProductionItem[] = [
      // Active villager in row 1
      { producer: 10, kind: 'villager', name: 'Villager', icon: "url('villager.png')", fraction: 0.4, blocked: false, count: 1 },
      // 3 upcoming queued villagers in row 2
      { producer: 10, kind: 'villager', name: 'Villager', icon: "url('villager.png')", fraction: 0, blocked: false, pending: true, count: 1 },
      { producer: 10, kind: 'villager', name: 'Villager', icon: "url('villager.png')", fraction: 0, blocked: false, pending: true, count: 1 },
      { producer: 10, kind: 'villager', name: 'Villager', icon: "url('villager.png')", fraction: 0, blocked: false, pending: true, count: 1 },
    ];

    hud.updateProduction(items);

    expect(queue.hidden).toBe(false);
    const rows = queue.querySelectorAll('.production-row');
    expect(rows).toHaveLength(2);

    // Row 1: active training unit with count 1 and 40% progress fill.
    const row1Buttons = rows[0].querySelectorAll('.production-item');
    expect(row1Buttons).toHaveLength(1);
    expect(row1Buttons[0].dataset.producer).toBe('10');
    expect(row1Buttons[0].querySelector('.production-count')!.textContent).toBe('1');
    expect(row1Buttons[0].querySelector('.production-progress')!.style.height).toBe('40%');

    // Row 2: 3 queued villagers condensed into 1 pending tile displaying "3".
    const row2Buttons = rows[1].querySelectorAll('.production-item');
    expect(row2Buttons).toHaveLength(1);
    expect(row2Buttons[0].classList.contains('pending')).toBe(true);
    expect(row2Buttons[0].dataset.producer).toBe('10');
    expect(row2Buttons[0].dataset.kind).toBe('villager');
    expect(row2Buttons[0].title).toBe('Villager (×3) — Click to select building · Right-click to cancel');
    expect(row2Buttons[0].getAttribute('aria-label')).toBe('Villager');
    expect(row2Buttons[0].querySelector('.production-count')!.textContent).toBe('3');

    // Clicking the condensed row-2 button still dispatches producer selection cleanly.
    const click = new Event('click');
    Object.defineProperty(click, 'target', { value: row2Buttons[0] });
    queue.dispatchEvent(click);
    expect(selectedProducers).toEqual([10]);
  });

  it('condenses mixed pending queues across one or multiple buildings by unit kind in first-seen order', () => {
    const { hud, queue, selectedProducers } = mountProductionHud();
    const items: ProductionItem[] = [
      // Active row 1: two separate TCs and two Archery Ranges all show individually in row 1
      { producer: 10, kind: 'villager', name: 'Villager', icon: "url('vil.png')", fraction: 0.5, blocked: false, count: 1 },
      { producer: 11, kind: 'villager', name: 'Villager', icon: "url('vil.png')", fraction: 0.2, blocked: false, count: 1 },
      { producer: 20, kind: 'archer', name: 'Archer', icon: "url('arch.png')", fraction: 0.75, blocked: false, count: 1 },
      // Pending row 2: 2 villagers at TC 10, 1 archer at Range 20, 1 villager at TC 11, 1 archer at Range 21
      { producer: 10, kind: 'villager', name: 'Villager', icon: "url('vil.png')", fraction: 0, blocked: false, pending: true, count: 1 },
      { producer: 10, kind: 'villager', name: 'Villager', icon: "url('vil.png')", fraction: 0, blocked: false, pending: true, count: 1 },
      { producer: 20, kind: 'archer', name: 'Archer', icon: "url('arch.png')", fraction: 0, blocked: false, pending: true, count: 1 },
      { producer: 11, kind: 'villager', name: 'Villager', icon: "url('vil.png')", fraction: 0, blocked: false, pending: true, count: 1 },
      { producer: 21, kind: 'archer', name: 'Archer', icon: "url('arch.png')", fraction: 0, blocked: false, pending: true, count: 1 },
    ];

    const condensed = condensePendingProductionItems(items);
    expect(condensed.map(item => ({ producer: item.producer, kind: item.kind, count: item.count }))).toEqual([
      { producer: 10, kind: 'villager', count: 3 },
      { producer: 20, kind: 'archer', count: 2 },
    ]);

    hud.updateProduction(items);
    const rows = queue.querySelectorAll('.production-row');
    // Row 1 keeps all 3 active producers distinct.
    expect(rows[0].querySelectorAll('.production-item')).toHaveLength(3);

    // Row 2 has two condensed icons: Villager (3) and Archer (2).
    const row2 = rows[1].querySelectorAll('.production-item');
    expect(row2).toHaveLength(2);
    expect(row2[0].title).toBe('Villager (×3) — Click to select building · Right-click to cancel');
    expect(row2[0].getAttribute('aria-label')).toBe('Villager');
    expect(row2[0].querySelector('.production-count')!.textContent).toBe('3');
    expect(row2[0].dataset.producer).toBe('10');
    expect(row2[1].title).toBe('Archer (×2) — Click to select building · Right-click to cancel');
    expect(row2[1].getAttribute('aria-label')).toBe('Archer');
    expect(row2[1].querySelector('.production-count')!.textContent).toBe('2');
    expect(row2[1].dataset.producer).toBe('20');

    const clickArcher = new Event('click');
    Object.defineProperty(clickArcher, 'target', { value: row2[1] });
    queue.dispatchEvent(clickArcher);
    expect(selectedProducers).toEqual([20]);
  });

  it('supports fallback name+icon grouping when kind is omitted and preserves housed warning state', () => {
    const { hud, warning, popValue, popFlash, queue } = mountProductionHud();
    hud.updateProduction([
      { producer: 7, name: 'Loom', icon: "url('loom.png')", fraction: 0.9, blocked: false },
      { producer: 7, name: 'Villager (Male)', icon: "url('v.png')", fraction: 0, blocked: true, count: 1 },
      { producer: 7, name: 'Villager (Male)', icon: "url('v.png')", fraction: 0, blocked: false, pending: true, count: 1 },
      { producer: 7, name: 'Villager (Male)', icon: "url('v.png')", fraction: 0, blocked: false, pending: true, count: 1 },
    ]);

    expect(warning.hidden).toBe(false);
    expect(popFlash.hidden).toBe(false);
    expect(popValue.classList.contains('production-blocked')).toBe(true);
    const rows = queue.querySelectorAll('.production-row');
    expect(rows[0].querySelectorAll('.production-item')).toHaveLength(2);
    const pending = rows[1].querySelectorAll('.production-item');
    expect(pending).toHaveLength(1);
    expect(pending[0].querySelector('.production-count')!.textContent).toBe('2');
  });
});

describe('idle villager badge placement (#412)', () => {
  const resourcePanelUi: UiAssets = {
    base: '/imported/aoe2/ui/',
    layouts: {
      resourcepanel: {
        viewPort: { xorigin: 0, yorigin: 0, width: 1750, height: 276, alignment: 'TopLeft' },
        widgets: [{
          Name: 'Background',
          ViewPort: { xorigin: 0, yorigin: 0, width: 1750, height: 276, alignment: 'TopLeft' },
          ChildWidgets: [
            {
              Name: 'Idle',
              ViewPort: { xorigin: 1080, yorigin: 57, width: 70, height: 70, alignment: 'CentreCentre' },
            },
            {
              Name: 'IdleWorkers',
              ViewPort: { xorigin: 1044, yorigin: 56, width: 60, height: 32, alignment: 'TopLeft' },
            },
          ],
        }],
      },
    },
    materials: {},
    icons: { Units: {}, Buildings: {}, Techs: {} },
  };

  it('centers the idle-count box on the Idle icon dark circular cutout across UI scales', () => {
    const resources = resourcePanelUi.layouts.resourcepanel;
    const idle = widgetBox(resources, 'Background', 'Idle')!;
    const legacy = widgetBox(resources, 'Background', 'IdleWorkers')!;
    expect(idle).toEqual({ left: 1045, top: 22, width: 70, height: 70 });

    const badge = idleBadgeBox(idle, legacy)!;
    // In textures/ingame/icons/idle-villager_normal.png (50x50 -> 70x70 at 1045,22),
    // the black circular cutout interior spans [1085.6, 1108.4] x [59.8, 82.2]
    // with centre (1096.5, 71.0). The resolved 24x24 badge box must centre on it.
    expect(badge.width).toBeCloseTo(24, 5);
    expect(badge.height).toBeCloseTo(24, 5);
    expect(badge.left + badge.width / 2).toBeCloseTo(1096.5, 5);
    expect(badge.top + badge.height / 2).toBeCloseTo(71.0, 5);

    // Scales uniformly at every --ui-scale (e.g. 0.24 mobile, 1/3 720p, 0.5 1080p, 2/3 1440p, 1.0 4K).
    for (const scale of [0.24, 1 / 3, 0.5, 2 / 3, 1]) {
      const cx = (badge.left + badge.width / 2) * scale;
      const cy = (badge.top + badge.height / 2) * scale;
      expect(cx).toBeCloseTo((idle.left + (51.5 / 70) * idle.width) * scale, 5);
      expect(cy).toBeCloseTo((idle.top + (49 / 70) * idle.height) * scale, 5);
    }

    // Falls back cleanly when Idle widget geometry is absent.
    expect(idleBadgeBox(undefined, legacy)).toEqual(legacy);
    expect(idleBadgeBox(undefined, undefined)).toBeUndefined();
  });

  it('applies scaled idle-count box placement in Hud.placeFromWidgets', () => {
    vi.stubGlobal('document', { createElement: (tag: string) => new DomNode(tag) });
    const root = new DomNode('div');
    const resourcePanel = new DomNode('div');
    resourcePanel.id = 'resource-panel';
    const idleCount = new DomNode('span');
    idleCount.className = 'workers idle-count';
    const idleButton = new DomNode('button');
    idleButton.className = 'idle-villager';
    resourcePanel.append(idleCount, idleButton);
    root.append(resourcePanel);

    const fakeHud = Object.create(Hud.prototype) as Hud;
    Object.assign(fakeHud as unknown as Record<string, unknown>, {
      ui: resourcePanelUi,
      root,
      civilizationName: 'Britons',
      updateMinimapButtons: () => {},
      texture: () => 'none',
    });

    (fakeHud as unknown as { placeFromWidgets(): void }).placeFromWidgets();

    expect(resourcePanel.classList.contains('placed')).toBe(true);
    expect(idleButton.style).toMatchObject({
      position: 'absolute',
      left: 'calc(1045px * var(--ui-scale))',
      top: 'calc(22px * var(--ui-scale))',
      width: 'calc(70px * var(--ui-scale))',
      height: 'calc(70px * var(--ui-scale))',
    });
    expect(idleCount.style).toMatchObject({
      position: 'absolute',
      left: 'calc(1084.5px * var(--ui-scale))',
      top: 'calc(59px * var(--ui-scale))',
      width: 'calc(24px * var(--ui-scale))',
      height: 'calc(24px * var(--ui-scale))',
    });
  });
});

describe('Mill farm reseed queue command badge and selection queue portrait (#345)', () => {
  it('renders and clears the .command-count badge on [data-command="reseed-farm"] and renders the refundable queue portrait', () => {
    vi.stubGlobal('document', { createElement: (tag: string) => new DomNode(tag) });
    const root = new DomNode('div');
    root.id = 'hud';
    const commandGrid = new DomNode('div');
    commandGrid.id = 'command-grid';
    const selectionPanel = new DomNode('div');
    selectionPanel.id = 'selection-panel';
    const selectionContent = new DomNode('div');
    selectionContent.id = 'selection-content';
    selectionPanel.append(selectionContent);
    const trainingActive = new DomNode('div');
    trainingActive.id = 'training-active';
    trainingActive.hidden = true;
    const trainingQueue = new DomNode('div');
    trainingQueue.id = 'training-queue';
    trainingQueue.hidden = true;
    root.append(commandGrid, selectionPanel, trainingActive, trainingQueue);

    const cancelledReseeds: Array<{ buildingId: number; shift: boolean }> = [];
    const fakeHud = Object.create(Hud.prototype) as Hud;
    Object.assign(fakeHud as unknown as Record<string, unknown>, {
      root,
      commandGrid,
      selectionPanel: selectionContent,
      buttons: new Map(),
      commandTooltip: { showFor: () => {}, hide: () => {}, sync: () => {}, activeCommandId: undefined },
      lastCommandSignature: '',
      lastCommandLayout: '',
      lastSelectionIdentity: '',
      lastQueueSignature: '',
      texture: () => 'none',
      callbacks: {
        onSound: () => {},
        onCancelTraining: () => {},
        onCancelReseed: (buildingId: number, shift = false) => cancelledReseeds.push({ buildingId, shift }),
      },
    });

    // 1. Command grid shows .command-count = "5" alongside active auto-reseed toggle, then clears badge when count drops to 0.
    fakeHud.setCommands([
      { id: 'reseed-farm', label: 'Reseed Farm (60 wood)', slot: 4, count: 5, hotkey: 'r', enabled: true },
      { id: 'reseed', label: 'Auto-reseed farms: on', slot: 5, hotkey: 't', enabled: true, active: true },
    ]);
    const addBtn = commandGrid.querySelector('[data-command="reseed-farm"]')!;
    const toggleBtn = commandGrid.querySelector('[data-command="reseed"]')!;
    expect(addBtn.querySelector('.command-count')?.textContent).toBe('5');
    expect(addBtn.querySelector('.hotkey')?.textContent).toBe('R');
    expect(toggleBtn.classList.contains('active')).toBe(true);

    fakeHud.setCommands([
      { id: 'reseed-farm', label: 'Reseed Farm (60 wood)', slot: 4, hotkey: 'r', enabled: true },
      { id: 'reseed', label: 'Auto-reseed farms: off', slot: 5, hotkey: 't', enabled: true, active: false },
    ]);
    expect(addBtn.querySelector('.command-count')).toBeNull();
    expect(toggleBtn.classList.contains('active')).toBe(false);

    // 2. Selection panel #training-queue displays the queued Farm tile with count badge "5", and clicking refunds.
    fakeHud.setSelection({
      name: 'Mill',
      hp: 600,
      maxHp: 600,
      details: [],
      trainingQueue: {
        buildingId: 42,
        cancelLabel: 'Click to stop creating this unit.',
        entries: [],
        reseed: {
          count: 5,
          name: 'Farm',
          icon: "url('farm.png')",
          cancelLabel: 'Click to subtract from the queue of farms to reseed.',
        },
      },
    });
    expect(trainingQueue.hidden).toBe(false);
    expect(trainingActive.hidden).toBe(true);
    const reseedTile = trainingQueue.querySelector('.reseed-portrait')!;
    expect(reseedTile.querySelector('.queue-count')?.textContent).toBe('5');
    // Re-baselined onto the queue-progress polish's uniform 100%-refund tooltip.
    expect(reseedTile.title).toBe('Farm ×5 — click to cancel (100% refund)');

    const click = new Event('click');
    Object.defineProperty(click, 'shiftKey', { value: true });
    reseedTile.dispatchEvent(click);
    expect(cancelledReseeds).toEqual([{ buildingId: 42, shift: true }]);
  });
});

describe('HUD polish: topbar height, minimap diamond inset, idle button state, menu buttons, and flare art', () => {
  it('insets minimapDiamondBox strictly inside Civ*MapPanel wooden bezel while scaling proportionally', () => {
    const mapView = { left: 112, top: 16, width: 720, height: 400 };
    const diamond = minimapDiamondBox(mapView)!;
    expect(diamond).toEqual({ left: 134.5, top: 36, width: 690, height: 372 });
    expect(diamond.left + diamond.width / 2).toBeCloseTo(479.5, 5);
    expect(diamond.top + diamond.height / 2).toBeCloseTo(222.0, 5);
    // Fits strictly inside both WEST (133..826 x 33..408) and ANDE (132..828 x 35..409) inner diamond cutouts.
    expect(diamond.left).toBeGreaterThan(133);
    expect(diamond.left + diamond.width).toBeLessThan(826);
    expect(diamond.top).toBeGreaterThan(35);
    expect(diamond.top + diamond.height).toBeLessThanOrEqual(408);

    expect(minimapDiamondBox(undefined)).toBeUndefined();
    expect(minimapDiamondBox({ left: 0, top: 0, width: 0, height: 400 })).toEqual({ left: 0, top: 0, width: 0, height: 400 });
  });

  it('places #topbar-strip at 52px, #bottombar-strip at 73px, and #minimap-canvas at minimapDiamondBox in placeFromWidgets', () => {
    vi.stubGlobal('document', { createElement: (tag: string) => new DomNode(tag) });
    const root = new DomNode('div');
    const topStrip = new DomNode('div');
    topStrip.id = 'topbar-strip';
    const bottomStrip = new DomNode('div');
    bottomStrip.id = 'bottombar-strip';
    const mapPanel = new DomNode('div');
    mapPanel.id = 'map-panel';
    const minimapCanvas = new DomNode('canvas');
    minimapCanvas.id = 'minimap-canvas';
    mapPanel.append(minimapCanvas);
    root.append(topStrip, bottomStrip, mapPanel);

    const ui: UiAssets = {
      base: '/imported/aoe2/ui/',
      layouts: {
        blanktoppanel: { viewPort: { xorigin: 1920, yorigin: 0, width: 3840, height: 52 }, widgets: [] },
        blankbottompanel: { viewPort: { xorigin: 1920, yorigin: 2160, width: 3840, height: 73 }, widgets: [] },
        mappanel: {
          viewPort: { xorigin: 3839, yorigin: 2159, width: 1940, height: 413 },
          widgets: [{
            Name: 'Background',
            ViewPort: { xorigin: 1080, yorigin: 0, width: 860, height: 413, alignment: 'TopLeft' },
            ChildWidgets: [{
              Name: 'MapView',
              ViewPort: { xorigin: 472, yorigin: 216, width: 720, height: 400, alignment: 'CentreCentre' },
            }],
          }],
        },
      },
      materials: {},
      icons: { Units: {}, Buildings: {}, Techs: {} },
    };

    const fakeHud = Object.create(Hud.prototype) as Hud;
    Object.assign(fakeHud as unknown as Record<string, unknown>, {
      ui,
      root,
      civilizationName: 'Britons',
      updateMinimapButtons: () => {},
    });

    (fakeHud as unknown as { placeFromWidgets(): void }).placeFromWidgets();

    expect(topStrip.style.height).toBe('calc(52px * var(--ui-scale))');
    expect(bottomStrip.style.height).toBe('calc(73px * var(--ui-scale))');
    expect(minimapCanvas.style).toMatchObject({
      position: 'absolute',
      left: 'calc(134.5px * var(--ui-scale))',
      top: 'calc(36px * var(--ui-scale))',
      width: 'calc(690px * var(--ui-scale))',
      height: 'calc(372px * var(--ui-scale))',
    });
  });

  it('toggles .idle-villager attention state (idle-alert vs idle-calm) in updateResources', () => {
    vi.stubGlobal('innerWidth', 1920);
    vi.stubGlobal('innerHeight', 1080);
    vi.stubGlobal('devicePixelRatio', 1);
    const root = new DomNode('div');
    const resourceValues: Record<string, DomNode> = {};
    for (const r of ['wood', 'food', 'gold', 'stone', 'population']) {
      const val = new DomNode('span');
      val.dataset.value = r;
      resourceValues[r] = val;
      root.append(val);
    }
    for (const w of ['wood', 'food', 'gold', 'stone', 'villagers', 'idle']) {
      const count = new DomNode('span');
      count.dataset.workers = w;
      root.append(count);
    }
    const idleButton = new DomNode('button');
    idleButton.className = 'idle-villager';
    const ageShield = new DomNode('div');
    ageShield.dataset.ageShield = '';
    const ageText = new DomNode('div');
    ageText.dataset.ageText = '';
    const ageFill = new DomNode('div');
    ageFill.className = 'age-fill';
    root.append(idleButton, ageShield, ageText, ageFill);

    const ui: UiAssets = {
      base: '/imported/aoe2/ui/',
      layouts: {},
      materials: {
        IdleVillagerNormal: { type: 'Atlas', blend: 'InverseAlpha', texture: 'icons/idle-normal.png' },
        IdleVillagerDisabled: { type: 'Atlas', blend: 'InverseAlpha', texture: 'icons/idle-disabled.png' },
        'ButtonsShieldDark-AgeNormal': { type: 'Atlas', blend: 'InverseAlpha', texture: 'icons/dark-age.png' },
      },
      icons: { Units: {}, Buildings: {}, Techs: {} },
    };

    const sdfStyles = new Map<unknown, unknown>();
    for (const el of [...Object.values(resourceValues), ageText]) {
      sdfStyles.set(el, { size: 34, outline: 0.025, treatment: { threshold: 0.5, edgeScale: 1 } });
    }

    const fakeHud = Object.create(Hud.prototype) as Hud;
    Object.assign(fakeHud as unknown as Record<string, unknown>, {
      ui,
      root,
      resourceValues,
      sdfStyles,
      sdfLabels: {
        resize: () => {},
        set: (el: DomNode, text: string) => { el.textContent = text; },
      },
    });

    const state = createGame(352);
    // 3 idle villagers: attention highlight, enabled, count "3"
    fakeHud.updateResources(state, 1, {
      workers: { wood: 0, food: 0, gold: 0, stone: 0 },
      villagers: 3,
      idle: 3,
      ageName: 'Dark Age',
      ageShield: 'ButtonsShieldDark-AgeNormal',
      ageProgress: 0,
    });
    expect(idleButton.disabled).toBe(false);
    expect(idleButton.classList.contains('idle-alert')).toBe(true);
    expect(idleButton.classList.contains('idle-calm')).toBe(false);
    expect(root.querySelector('[data-workers="idle"]')!.textContent).toBe('3');
    expect(idleButton.title).toContain('3 idle villagers');

    // 0 idle villagers (all 3 chopping wood): calm dimmed state, blank count,
    // still clickable (re-baselined onto the idle-banners attention contract).
    fakeHud.updateResources(state, 1, {
      workers: { wood: 3, food: 0, gold: 0, stone: 0 },
      villagers: 3,
      idle: 0,
      ageName: 'Dark Age',
      ageShield: 'ButtonsShieldDark-AgeNormal',
      ageProgress: 0.45,
    });
    expect(idleButton.disabled).toBe(false);
    expect(idleButton.classList.contains('idle-alert')).toBe(false);
    expect(idleButton.classList.contains('idle-calm')).toBe(true);
    expect(root.querySelector('[data-workers="idle"]')!.textContent).toBe('');
    expect(root.querySelector('[data-workers="wood"]')!.textContent).toBe('3');
    expect(ageFill.style.width).toBe('45.0%');
  });

  it('syncs menu button Normal/Disabled textures, civilization crests (Britons vs Incas), and flare button active texture', () => {
    const ui: UiAssets = {
      base: '/imported/aoe2/ui/',
      layouts: {},
      materials: {
        IconsMenuTechtreeBritons: { type: 'Atlas', blend: 'InverseAlpha', texture: 'icons/techtree-britons.png' },
        IncasIcon: { type: 'Atlas', blend: 'InverseAlpha', texture: 'icons/civ-incas.png' },
        MenuObjectivesDisabled: { type: 'Atlas', blend: 'InverseAlpha', texture: 'icons/objectives-disabled.png' },
        MenuObjectivesNormal: { type: 'Atlas', blend: 'InverseAlpha', texture: 'icons/objectives-normal.png' },
        MinimapFlareNormal: { type: 'Atlas', blend: 'InverseAlpha', texture: 'icons/flare-normal.png' },
        MinimapFlareActive: { type: 'Atlas', blend: 'InverseAlpha', texture: 'icons/flare-active.png' },
      },
      icons: { Units: {}, Buildings: {}, Techs: {} },
    };

    expect(menuTechtreeMaterial(ui, 'Britons')).toBe('IconsMenuTechtreeBritons');
    expect(menuTechtreeMaterial(ui, 'Incas')).toBe('IncasIcon');
    expect(menuTechtreeMaterial(ui, 'UnknownCiv')).toBe('IconsMenuTechtreeBritons');

    const root = new DomNode('div');
    const menuPanel = new DomNode('div');
    menuPanel.id = 'menu-panel';
    const techBtn = new DomNode('button');
    techBtn.className = 'menu-button';
    techBtn.dataset.icon = 'techtree';
    techBtn.disabled = true;
    const objBtn = new DomNode('button');
    objBtn.className = 'menu-button';
    objBtn.dataset.icon = 'objectives';
    objBtn.disabled = true;
    menuPanel.append(techBtn, objBtn);

    const flareBtn = new DomNode('button');
    flareBtn.className = 'map-button active';
    flareBtn.dataset.map = 'flare';
    flareBtn.style.backgroundImage = "url('/imported/aoe2/ui/icons/flare-active.png')";
    root.append(menuPanel, flareBtn);

    const fakeHud = Object.create(Hud.prototype) as Hud;
    Object.assign(fakeHud as unknown as Record<string, unknown>, {
      ui,
      root,
      civilizationName: 'Britons',
      flareArm: true,
    });

    (fakeHud as unknown as { syncMenuButtons(): void }).syncMenuButtons();
    expect(techBtn.style.backgroundImage).toBe("url('/imported/aoe2/ui/icons/techtree-britons.png')");
    expect(objBtn.style.backgroundImage).toBe("url('/imported/aoe2/ui/icons/objectives-disabled.png')");

    // Enabling objectives updates both disabled=false, title, AND MenuObjectivesNormal texture.
    fakeHud.setMenuButtonEnabled('objectives', true, 'Objectives');
    expect(objBtn.disabled).toBe(false);
    expect(objBtn.title).toBe('Objectives');
    expect(objBtn.style.backgroundImage).toBe("url('/imported/aoe2/ui/icons/objectives-normal.png')");

    // Switching civilization to Incas updates the techtree crest to IncasIcon.
    (fakeHud as unknown as { civilizationName: string }).civilizationName = 'Incas';
    fakeHud.setMenuButtonEnabled('techtree', true, 'Technology Tree');
    expect(techBtn.disabled).toBe(false);
    expect(techBtn.style.backgroundImage).toBe("url('/imported/aoe2/ui/icons/civ-incas.png')");

    // consumeFlare() clears both .active and restores MinimapFlareNormal artwork.
    expect(fakeHud.consumeFlare()).toBe(true);
    expect(flareBtn.classList.contains('active')).toBe(false);
    expect(flareBtn.style.backgroundImage).toBe("url('/imported/aoe2/ui/icons/flare-normal.png')");
    expect(fakeHud.consumeFlare()).toBe(false);
  });
});

describe('topbar advancing age banner SDF fitting (#440)', () => {
  it('fits the advancing banner PointSize to the AgeBar width and restores 44 pt for plain age names', () => {
    vi.stubGlobal('innerWidth', 1920);
    vi.stubGlobal('innerHeight', 1080);
    vi.stubGlobal('devicePixelRatio', 1);
    vi.stubGlobal('document', { createElement: (tag: string) => new DomNode(tag) });
    const root = new DomNode('div');
    const resourceValues: Record<string, DomNode> = {};
    for (const resource of ['wood', 'food', 'gold', 'stone', 'population']) {
      const value = new DomNode('span');
      value.dataset.value = resource;
      resourceValues[resource] = value;
      root.append(value);
    }
    for (const workers of ['wood', 'food', 'gold', 'stone', 'villagers', 'idle']) {
      const count = new DomNode('span');
      count.dataset.workers = workers;
      root.append(count);
    }
    const idleButton = new DomNode('button');
    idleButton.className = 'idle-villager';
    const ageShield = new DomNode('div');
    ageShield.dataset.ageShield = '';
    const ageText = new DomNode('div');
    ageText.dataset.ageText = '';
    const ageBar = new DomNode('div');
    ageBar.className = 'age-bar';
    const ageFill = new DomNode('div');
    ageFill.className = 'age-fill';
    root.append(idleButton, ageShield, ageText, ageBar, ageFill);

    // The shipped resourcepanel geometry: AgeBar is 378 reference px wide.
    const ui: UiAssets = {
      base: '/imported/aoe2/ui/',
      layouts: {
        resourcepanel: {
          viewPort: { xorigin: 0, yorigin: 0, width: 1750, height: 276, alignment: 'TopLeft' },
          widgets: [{
            Name: 'Background',
            ViewPort: { xorigin: 0, yorigin: 0, width: 1750, height: 276, alignment: 'TopLeft' },
            ChildWidgets: [{
              Name: 'AgeBar',
              ViewPort: { alignment: 'CentreLeft', xorigin: 1250, yorigin: 57, width: 378, height: 52 },
            }],
          }],
        },
      },
      materials: {
        'ButtonsShieldDark-AgeNormal': { type: 'Atlas', blend: 'InverseAlpha', texture: 'icons/dark-age.png' },
      },
      icons: { Units: {}, Buildings: {}, Techs: {} },
    };
    expect(widgetBox(ui.layouts.resourcepanel, 'Background', 'AgeBar')!.width).toBe(378);
    // Uniform 24/64-em advance: 'Advancing to Feudal Age (64%)' = 29 glyphs = 696.
    const glyphs: Record<string, GlyphArray> = {};
    for (const char of 'Advancing to Feudal Age (64%)Dark') {
      glyphs[String(char.codePointAt(0))] = [10, 10, 0, 0, 0, 0, 0, 0, 0, 24];
    }
    ui.sdfFont = { sourceSize: 64, pages: ['fonts/hud-msdf.png'], glyphs };

    const sdfStyles = new Map<unknown, unknown>();
    for (const element of [...Object.values(resourceValues), ageText]) {
      sdfStyles.set(element, { size: 44, outline: 0.025, treatment: { threshold: 0.5, edgeScale: 1 } });
    }
    const drawn: Array<{ text: string; size: number }> = [];
    const fakeHud = Object.create(Hud.prototype) as Hud;
    Object.assign(fakeHud as unknown as Record<string, unknown>, {
      ui,
      root,
      resourceValues,
      sdfStyles,
      sdfLabels: {
        resize: () => {},
        set: (element: DomNode, text: string, size: number) => { drawn.push({ text, size }); element.textContent = text; },
      },
    });

    const state = createGame(440, FALLBACK_RULES);
    const townCenter = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    const totalTicks = FALLBACK_RULES.technologies['feudal-age'].researchSeconds / TICK_SECONDS;
    townCenter.researching = { tech: 'feudal-age', remainingTicks: totalTicks * (1 - 0.649) };
    const status = {
      workers: { wood: 0, food: 0, gold: 0, stone: 0 },
      villagers: 3,
      idle: 0,
      ageName: 'Dark Age',
      ageShield: 'ButtonsShieldDark-AgeNormal',
      ageProgress: 0,
    };

    // 64.9% through Feudal: the 29-char banner draws at the fitted PointSize.
    fakeHud.updateResources(state, 1, status);
    expect(drawn.at(-1)).toEqual({ text: 'Advancing to Feudal Age (64%)', size: 30 });
    expect(696 * 30 / 64).toBeLessThanOrEqual(378 - 48); // >= 24 px clear at both ends
    expect(ageBar.classList.contains('age-advancing')).toBe(true);

    // Research done: the plain age name is back at the widget's own 44 pt.
    townCenter.researching = undefined;
    state.tick++; // the resources dirty-check signature keys on the tick
    fakeHud.updateResources(state, 1, status);
    expect(drawn.at(-1)).toEqual({ text: 'Dark Age', size: 44 });
    expect(ageBar.classList.contains('age-advancing')).toBe(false);
  });
});
