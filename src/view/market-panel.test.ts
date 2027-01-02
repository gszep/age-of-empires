import { afterEach, describe, expect, it, vi } from 'vitest';
import { FALLBACK_RULES } from '../sim/data';
import { applyCommand, createGame, stepGame } from '../sim/game';
import { marketQuote } from '../sim/market';
import type { Entity, GameState } from '../sim/types';
import { placeCommands } from './command-grid';
import { matchEnabledCommandHotkey } from './command-help';
import { detailBoxBelowProgress, Hud } from './hud';
import { widgetBox } from './layout';
import type { UiAssets, UiLayout } from './assets';
import { playerFor } from '../sim/army-teams';
import {
  buildMarketCommandButtons,
  formatMarketRatesSummary,
  marketFeePercent,
} from './market-panel';

/** Pure DOM element stub with zero innerHTML and zero external runtime dependencies. */
class CmdDomStub extends EventTarget {
  id = '';
  className = '';
  innerHTML = '';
  private _text = '';
  title = '';
  type = '';
  hidden = false;
  disabled = false;
  dataset: Record<string, string | undefined> = {};
  attributes: Record<string, string> = {};
  style: Record<string, string> = {};
  children: CmdDomStub[] = [];
  parentElement: CmdDomStub | null = null;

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

  get childElementCount(): number { return this.children.length; }

  append(...nodes: CmdDomStub[]): void {
    for (const node of nodes) {
      node.parentElement = this;
      this.children.push(node);
    }
  }

  appendChild(node: CmdDomStub): CmdDomStub {
    this.append(node);
    return node;
  }

  replaceChildren(...nodes: CmdDomStub[]): void {
    for (const child of this.children) child.parentElement = null;
    this.children = [];
    this._text = '';
    this.append(...nodes);
  }

  remove(): void {
    if (!this.parentElement) return;
    this.parentElement.children = this.parentElement.children.filter(c => c !== this);
    this.parentElement = null;
  }

  setAttribute(name: string, value: string): void {
    this.attributes[name] = value;
    if (name === 'title') this.title = value;
  }

  getAttribute(name: string): string | null {
    return Object.hasOwn(this.attributes, name) ? this.attributes[name] : null;
  }

  removeAttribute(name: string): void {
    delete this.attributes[name];
    if (name === 'title') this.title = '';
  }

  matches(selector: string): boolean {
    if (selector.startsWith('.')) return this.classList.contains(selector.slice(1));
    if (selector.startsWith('#')) return this.id === selector.slice(1);
    const attr = selector.match(/^\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]$/);
    if (attr) {
      const [, key, val] = attr;
      const actual = key.startsWith('data-')
        ? this.dataset[key.slice(5).replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())]
        : this.getAttribute(key) ?? undefined;
      return val === undefined ? actual !== undefined : actual === val;
    }
    return this.tagName.toLowerCase() === selector.toLowerCase();
  }

  all(): CmdDomStub[] {
    return [this, ...this.children.flatMap(c => c.all())];
  }

  querySelector(selector: string): CmdDomStub | null {
    return this.all().slice(1).find(n => n.matches(selector)) ?? null;
  }

  querySelectorAll(selector: string): CmdDomStub[] {
    return this.all().slice(1).filter(n => n.matches(selector));
  }
}

function marketFixture(): { state: GameState; market: Entity } {
  const state = createGame(138, structuredClone(FALLBACK_RULES));
  Object.assign(playerFor(state, 1), { age: 3, food: 1000, wood: 1000, gold: 1000, stone: 1000 });
  const rule = state.rules.buildings.market;
  const market: Entity = {
    id: state.nextId++,
    kind: 'market',
    owner: 1,
    position: { x: 30, y: 30 },
    hp: rule.hp,
    maxHp: rule.hp,
    radius: rule.radius,
    activity: 'idle',
    order: { kind: 'idle' },
  };
  state.entities.push(market);
  return { state, market };
}

function mountCommandGridHud() {
  vi.stubGlobal('document', { createElement: (tag: string) => new CmdDomStub(tag) });
  const root = new CmdDomStub('div');
  root.id = 'hud';
  const commandGrid = new CmdDomStub('div');
  commandGrid.id = 'command-grid';
  root.append(commandGrid);

  const hud = Object.create(Hud.prototype) as Hud;
  Object.assign(hud as unknown as Record<string, unknown>, {
    root,
    ui: undefined,
    commandGrid,
    buttons: new Map<string, CmdDomStub>(),
    lastCommandSignature: '',
    lastCommandLayout: '',
    commandTooltip: {
      activeCommandId: undefined,
      showFor: () => {},
      hide: () => {},
      sync: () => {},
    },
  });
  return { hud, commandGrid };
}

/** The shipped command-panel geometry numbers (see selection-panel.test.ts):
 * StatusLabel and Progress are the rows a live training writes into. */
const COMMAND_PANEL_LAYOUT: UiLayout = {
  viewPort: { xorigin: 0, yorigin: 0, width: 2404, height: 413 },
  widgets: [
    {
      Name: 'BackgroundRight',
      ViewPort: { alignment: 'TopRight', xorigin: 0, yorigin: 0, width: 1888, height: 413 },
      ChildWidgets: [
        {
          Name: 'Clipped',
          ViewPort: { alignment: 'TopLeft', xorigin: 10, yorigin: 70, width: 1300, height: 400 },
          ChildWidgets: [
            { Name: 'ObjectName', ViewPort: { alignment: 'CentreLeft', xorigin: 58, yorigin: 44, width: 500, height: 42 } },
            { Name: 'ObjectImage', ViewPort: { alignment: 'TopLeft', xorigin: 60, yorigin: 60, width: 120, height: 120 } },
            { Name: 'HPProgress', ViewPort: { alignment: 'TopLeft', xorigin: 62, yorigin: 184, width: 116, height: 10 } },
            { Name: 'ObjectHealth', ViewPort: { alignment: 'CentreLeft', xorigin: 55, yorigin: 225, width: 200, height: 40 } },
            { Name: 'ObjectOwnerNameCulture', ViewPort: { alignment: 'CentreLeft', xorigin: 380, yorigin: 44, width: 800, height: 40 } },
            { Name: 'ObjectOwnerStance', ViewPort: { alignment: 'CentreLeft', xorigin: 780, yorigin: 80, width: 400, height: 40 } },
            { Name: 'ObjectStats', Anchor: { xorigin: 190, yorigin: 60 } },
            { Name: 'StatusLabel', ViewPort: { alignment: 'TopLeft', xorigin: 480, yorigin: 60, width: 480, height: 128 } },
            { Name: 'Progress', ViewPort: { alignment: 'TopLeft', xorigin: 400, yorigin: 135, width: 280, height: 20 } },
            { Name: 'QueueButtons', Anchor: { xorigin: 0, yorigin: 0 } },
          ],
        },
      ],
    },
  ],
};

function mountPlacedSelectionHud() {
  vi.stubGlobal('document', { createElement: (tag: string) => new CmdDomStub(tag) });
  const root = new CmdDomStub('div');
  root.id = 'hud';
  const panel = new CmdDomStub('div');
  panel.id = 'selection-panel';
  const selectionContent = new CmdDomStub('div');
  selectionContent.id = 'selection-content';
  const trainingActive = new CmdDomStub('div');
  trainingActive.id = 'training-active';
  const trainingQueue = new CmdDomStub('div');
  trainingQueue.id = 'training-queue';
  panel.append(selectionContent, trainingActive, trainingQueue);
  root.append(panel);

  const ui = {
    base: '/imported/aoe2/ui/',
    materials: {},
    icons: { Buildings: {}, Units: {}, Techs: {} },
    layouts: { commandpanel: COMMAND_PANEL_LAYOUT },
  } as unknown as UiAssets;

  const hud = Object.create(Hud.prototype) as Hud;
  Object.assign(hud as unknown as Record<string, unknown>, {
    root,
    ui,
    selectionPanel: selectionContent,
    lastSelectionIdentity: '',
    lastQueueSignature: '',
    commandTooltip: { hide: () => {} },
    callbacks: {
      onSound: () => {},
      onCancelTraining: () => {},
      onCancelResearch: () => {},
      onSelectMember: () => {},
    },
  });
  return { hud, selectionContent, ui };
}

afterEach(() => vi.unstubAllGlobals());

describe('AoE2:DE Market Buy/Sell panel, live dynamic prices, Guilds fee, and Shift-500 batch trading', () => {
  it('displays live Buy/Sell prices for Food, Wood, and Stone and updates dynamically across 100 and Shift-500 batch trades', () => {
    const { state, market } = marketFixture();
    expect(marketFeePercent(state, 1)).toBe(30);
    expect(formatMarketRatesSummary(state, 1)).toBe('Buy/Sell: Food 130/70 · Wood 130/70 · Stone 169/91');

    const initial = buildMarketCommandButtons(state, 1);
    const byId = (btns: ReturnType<typeof buildMarketCommandButtons>, id: string) => btns.find(b => b.id === id)!;

    expect(byId(initial, 'exchange-sell-wood').slot).toBe(7);
    expect(byId(initial, 'exchange-sell-food').slot).toBe(8);
    expect(byId(initial, 'exchange-sell-stone').slot).toBe(9);
    expect(byId(initial, 'exchange-buy-wood').slot).toBe(12);
    expect(byId(initial, 'exchange-buy-food').slot).toBe(13);
    expect(byId(initial, 'exchange-buy-stone').slot).toBe(14);
    expect(byId(initial, 'market-tribute').slot).toBe(5);

    expect(byId(initial, 'exchange-buy-wood').marketBadge).toEqual({ side: 'buy', gold: 130 });
    expect(byId(initial, 'exchange-sell-wood').marketBadge).toEqual({ side: 'sell', gold: 70 });
    expect(byId(initial, 'exchange-buy-stone').marketBadge).toEqual({ side: 'buy', gold: 169 });
    expect(byId(initial, 'exchange-sell-stone').marketBadge).toEqual({ side: 'sell', gold: 91 });

    // Tooltip states exact spend/receive for both 100 (click) and sequential 500 (Shift+click) at 30% fee.
    const buyWoodTip = byId(initial, 'exchange-buy-wood').tooltip!;
    expect(buyWoodTip.title).toBe('Buy 100 Wood');
    expect(buyWoodTip.costs).toEqual([{ resource: 'gold', amount: 130, available: 1000, short: false }]);
    expect(buyWoodTip.body).toEqual([
      'Click: Spend 130 gold to receive 100 wood (30% fee).',
      'Shift+click: Spend 690 gold to receive 500 wood.',
    ]);

    // Execute a Shift+click 500-unit Buy Wood batch -> spends exact 690 gold, grants 500 wood, advances base wood price by +15 (100 -> 115).
    expect(applyCommand(state, {
      kind: 'exchange', player: 1, marketId: market.id, resource: 'wood', side: 'buy', amount: 500,
    })).toEqual({ ok: true });
    expect(playerFor(state, 1).gold).toBe(310);
    expect(playerFor(state, 1).wood).toBe(1500);

    const afterBuy500 = buildMarketCommandButtons(state, 1);
    const nextBuyGold = marketQuote(state, 1, 'wood', 'buy', 100).gold; // ceil(115 * 1.3) = 150
    const nextSellGold = marketQuote(state, 1, 'wood', 'sell', 100).gold; // floor(115 * 0.7) = 80
    expect(nextBuyGold).toBe(150);
    expect(nextSellGold).toBe(80);
    expect(byId(afterBuy500, 'exchange-buy-wood').marketBadge).toEqual({ side: 'buy', gold: 150 });
    expect(byId(afterBuy500, 'exchange-sell-wood').marketBadge).toEqual({ side: 'sell', gold: 80 });
    expect(formatMarketRatesSummary(state, 1)).toBe('Buy/Sell: Food 130/70 · Wood 150/80 · Stone 169/91');
    // With 310 gold remaining, 100-unit buy (150 gold) is still enabled, while Shift-500 line notes exact gold shortfall.
    expect(byId(afterBuy500, 'exchange-buy-wood').enabled).toBe(true);
    expect(byId(afterBuy500, 'exchange-buy-wood').tooltip!.body![1]).toContain('need 480 more gold');
  });

  it('applies Guilds 15% fee reduction to live badges and 100/500 tooltips, and dims unaffordable Buy/Sell buttons cleanly', () => {
    const { state, market } = marketFixture();
    // Research Guilds -> tradeVigRate drops from 30% to 15%.
    expect(applyCommand(state, { kind: 'research', player: 1, buildingId: market.id, tech: 'guilds' }).ok).toBe(true);
    for (let i = 0; i <= state.rules.technologies.guilds.researchSeconds * 20 + 2; i++) stepGame(state);
    expect(playerFor(state, 1).researched).toContain('guilds');
    expect(marketFeePercent(state, 1)).toBe(15);

    // Leave player short on gold (110 < 115), wood (60 < 100), and stone (0 < 100), but able to sell food (250 >= 100).
    Object.assign(playerFor(state, 1), { gold: 110, wood: 60, food: 250, stone: 0 });
    const buttons = buildMarketCommandButtons(state, 1);
    const byId = (id: string) => buttons.find(b => b.id === id)!;

    // Guilds quotes: Buy 100 Food/Wood = 115 gold, Sell 100 Food/Wood = 85 gold.
    expect(byId('exchange-buy-food').marketBadge).toEqual({ side: 'buy', gold: 115 });
    expect(byId('exchange-sell-food').marketBadge).toEqual({ side: 'sell', gold: 85 });
    expect(byId('exchange-sell-food').tooltip!.body![0]).toBe('Click: Spend 100 food to receive 85 gold (15% fee).');

    // Unaffordable Buy buttons (110 < 115 gold) are disabled/dimmed with locked status and crimson shortfall pill.
    for (const buyId of ['exchange-buy-wood', 'exchange-buy-food', 'exchange-buy-stone']) {
      const btn = byId(buyId);
      expect(btn.enabled).toBe(false);
      expect(btn.statusKind).toBe('locked');
      expect(btn.tooltip!.costs![0].short).toBe(true);
      expect(btn.tooltip!.statusTone).toBe('locked');
      expect(btn.tooltip!.statusLines![0]).toMatch(/^Need \d+ more gold/);
    }

    // Sell Wood (60 < 100) and Sell Stone (0 < 100) are disabled/dimmed; Sell Food (250 >= 100) stays enabled!
    expect(byId('exchange-sell-wood').enabled).toBe(false);
    expect(byId('exchange-sell-wood').tooltip!.statusLines).toEqual(['Need 40 more wood (60/100)']);
    expect(byId('exchange-sell-stone').enabled).toBe(false);
    expect(byId('exchange-sell-food').enabled).toBe(true);
  });

  it('matches Shift+<hotkey> for 500-unit Market batch trades and updates DOM price badges in-place with zero innerHTML', () => {
    const { state, market } = marketFixture();
    const { hud, commandGrid } = mountCommandGridHud();

    const buttons0 = buildMarketCommandButtons(state, 1);
    const placedWithHotkeys = placeCommands(buttons0).flatMap((btn, idx) =>
      btn ? [{ ...btn, slot: idx + 1, hotkey: ['q', 'w', 'e', 'r', 't', 'a', 's', 'd', 'f', 'g', 'z', 'x', 'c', 'v', 'b'][idx] }] : [],
    );

    // Slot 7 -> 's' (exchange-sell-wood), Slot 12 -> 'x' (exchange-buy-wood). Both normal key and Shift+key match when enabled!
    expect(matchEnabledCommandHotkey(placedWithHotkeys, {
      key: 'x', code: 'KeyX', ctrlKey: false, altKey: false, shiftKey: false, metaKey: false,
    })?.id).toBe('exchange-buy-wood');
    expect(matchEnabledCommandHotkey(placedWithHotkeys, {
      key: 'X', code: 'KeyX', ctrlKey: false, altKey: false, shiftKey: true, metaKey: false,
    })?.id).toBe('exchange-buy-wood');

    // Render into Hud commandGrid: verifies zero innerHTML and live in-place .market-price updates after trading.
    hud.setCommands(placedWithHotkeys);
    for (const node of commandGrid.all()) expect(node.innerHTML).toBe('');

    const buyWoodEl = commandGrid.querySelector('[data-command="exchange-buy-wood"]')!;
    expect(buyWoodEl.disabled).toBe(false);
    expect(buyWoodEl.querySelector('.market-side')!.textContent).toBe('BUY');
    expect(buyWoodEl.querySelector('.market-price')!.textContent).toBe('130');

    // Perform a 100-unit wood buy, drain gold to 10, and refresh setCommands -> same DOM button updates price to 134 and dims!
    expect(applyCommand(state, {
      kind: 'exchange', player: 1, marketId: market.id, resource: 'wood', side: 'buy', amount: 100,
    }).ok).toBe(true);
    playerFor(state, 1).gold = 10;
    const buttons1 = placeCommands(buildMarketCommandButtons(state, 1)).flatMap((btn, idx) =>
      btn ? [{ ...btn, slot: idx + 1, hotkey: ['q', 'w', 'e', 'r', 't', 'a', 's', 'd', 'f', 'g', 'z', 'x', 'c', 'v', 'b'][idx] }] : [],
    );
    hud.setCommands(buttons1);

    const buyWoodAfter = commandGrid.querySelector('[data-command="exchange-buy-wood"]')!;
    expect(buyWoodAfter).toBe(buyWoodEl); // updated in-place without destroying button!
    expect(buyWoodAfter.querySelector('.market-price')!.textContent).toBe('134');
    expect(buyWoodAfter.disabled).toBe(true);
    expect(buyWoodAfter.dataset.status).toBe('locked');
    // Disabled unaffordable button no longer matches Shift+X hotkey.
    expect(matchEnabledCommandHotkey(buttons1, {
      key: 'X', code: 'KeyX', ctrlKey: false, altKey: false, shiftKey: true, metaKey: false,
    })).toBeUndefined();
  });

  it('renders the live rates summary below the trade progress row, never across Creating % (#437)', () => {
    const { state } = marketFixture();
    const rates = formatMarketRatesSummary(state, 1);
    expect(rates).toBe('Buy/Sell: Food 130/70 · Wood 130/70 · Stone 169/91');

    const { hud, selectionContent, ui } = mountPlacedSelectionHud();
    hud.setSelection({
      name: 'Market',
      ownerLabel: 'Player 1 (Britons)',
      ownerColor: '#4da6ff',
      hp: 1800,
      maxHp: 1800,
      details: [rates],
      progress: { label: 'Creating 63%', name: 'Trade Cart', fraction: 0.63 },
    });

    const html = selectionContent.innerHTML;
    // The exact line the playtest showed colliding with 'Creating 63%' now has
    // its own below-progress row.
    expect(html).toContain(`<div class="object-detail below-progress">${rates}</div>`);
    // Placed below the Progress bar and the first queue row, ending at the
    // owner label's right margin — inside the parchment, never at the Clipped
    // edge, which runs on across the dark bezel (#437 QA).
    const clip = widgetBox(ui.layouts.commandpanel, 'BackgroundRight', 'Clipped')!;
    const progress = widgetBox(ui.layouts.commandpanel, 'BackgroundRight', 'Progress')!;
    const owner = widgetBox(ui.layouts.commandpanel, 'BackgroundRight', 'ObjectOwnerNameCulture')!;
    const status = widgetBox(ui.layouts.commandpanel, 'BackgroundRight', 'StatusLabel')!;
    const below = detailBoxBelowProgress(clip, progress, owner)!;
    expect(below.top).toBeGreaterThanOrEqual(status.top + status.height);
    expect(below.top).toBeGreaterThanOrEqual(progress.top + progress.height + 4 + 70);
    expect(below.left + below.width).toBe(owner.left + owner.width);
    expect(below.left + below.width).toBeLessThan(clip.left + clip.width);
    expect(html).toContain('width:calc(780px * var(--ui-scale))');
    expect(html).toContain('top:calc(301px * var(--ui-scale))');
    expect(html).toContain('Creating 63%<br>Trade Cart');
    expect(html).not.toContain('left:calc(790px');

    // Without a live progress the reference stance placement stands (the
    // StatusLabel row is empty, so no collision there).
    hud.setSelection({
      name: 'Market',
      ownerLabel: 'Player 1 (Britons)',
      ownerColor: '#4da6ff',
      hp: 1800,
      maxHp: 1800,
      details: [rates],
    });
    const idleHtml = selectionContent.innerHTML;
    expect(idleHtml).not.toContain('below-progress');
    expect(idleHtml).toContain(`<div class="object-detail">${rates}</div>`);
    expect(idleHtml).toContain('left:calc(790px * var(--ui-scale))');
  });
});
