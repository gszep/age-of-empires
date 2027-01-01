import { afterEach, describe, expect, it, vi } from 'vitest';
import type { UiAssets } from './assets';
import {
  Hud,
  condensePendingProductionItems,
  idleBadgeBox,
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
    expect(row2Buttons[0].title).toBe('Villager');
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
    expect(row2[0].title).toBe('Villager');
    expect(row2[0].querySelector('.production-count')!.textContent).toBe('3');
    expect(row2[0].dataset.producer).toBe('10');
    expect(row2[1].title).toBe('Archer');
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
    expect(reseedTile.title).toContain('Farm (5)');

    const click = new Event('click');
    Object.defineProperty(click, 'shiftKey', { value: true });
    reseedTile.dispatchEvent(click);
    expect(cancelledReseeds).toEqual([{ buildingId: 42, shift: true }]);
  });
});
