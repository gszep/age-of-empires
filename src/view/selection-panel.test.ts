import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { FALLBACK_RULES } from '../sim/data';
import { applyCommand, createGame, stepGame } from '../sim/game';
import type { Entity } from '../sim/types';
import type { UiAssets, UiLayout } from './assets';
import { widgetBox } from './layout';
import {
  Hud,
  detailBoxBelowProgress,
  formatOwnerCultureLabel,
  formatSelectionHp,
  multiSelectionGridBox,
  selectionStatsForEntity,
  type SelectionInfo,
} from './hud';
import './style.css';

class StubElement extends EventTarget {
  id = '';
  className = '';
  innerHTML = '';
  textContent = '';
  hidden = false;
  style: Record<string, string> = {};
  dataset: Record<string, string | undefined> = {};
  attributes: Record<string, string> = {};
  children: StubElement[] = [];

  classList = {
    add: (...names: string[]) => {
      const set = new Set(this.className.split(/\s+/).filter(Boolean));
      for (const name of names) set.add(name);
      this.className = [...set].join(' ');
    },
    toggle: (name: string, force?: boolean) => {
      const set = new Set(this.className.split(/\s+/).filter(Boolean));
      const next = force ?? !set.has(name);
      if (next) set.add(name); else set.delete(name);
      this.className = [...set].join(' ');
      return next;
    },
  };

  constructor(readonly tagName: string) { super(); }

  append(...nodes: StubElement[]): void { this.children.push(...nodes); }
  appendChild(node: StubElement): StubElement { this.children.push(node); return node; }
  replaceChildren(...nodes: StubElement[]): void { this.children = [...nodes]; }
  setAttribute(name: string, value: string): void { this.attributes[name] = value; }
  querySelector(selector: string): StubElement | null {
    for (const child of this.children) {
      if ((selector.startsWith('#') && child.id === selector.slice(1))
        || (selector.startsWith('.') && child.className.split(/\s+/).includes(selector.slice(1)))) {
        return child;
      }
      const nested = child.querySelector(selector);
      if (nested) return nested;
    }
    return null;
  }
  querySelectorAll(): StubElement[] { return []; }
}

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

afterEach(() => vi.unstubAllGlobals());

function mountSelectionHud(placed: boolean) {
  vi.stubGlobal('document', { createElement: (tag: string) => new StubElement(tag) });
  const root = new StubElement('div');
  root.id = 'hud';
  const panel = new StubElement('div');
  panel.id = 'selection-panel';
  const selectionPanel = new StubElement('div');
  selectionPanel.id = 'selection-content';
  const trainingActive = new StubElement('div');
  trainingActive.id = 'training-active';
  const trainingQueue = new StubElement('div');
  trainingQueue.id = 'training-queue';
  panel.append(selectionPanel, trainingActive, trainingQueue);
  root.append(panel);

  const ui: UiAssets | undefined = placed
    ? {
      base: '/imported/aoe2/ui/',
      materials: {},
      icons: { Buildings: {}, Units: {}, Techs: {} },
      layouts: { commandpanel: COMMAND_PANEL_LAYOUT },
    } as unknown as UiAssets
    : undefined;

  const hud = Object.create(Hud.prototype) as Hud;
  Object.assign(hud as unknown as Record<string, unknown>, {
    root,
    ui,
    selectionPanel,
    lastSelectionIdentity: '',
    lastQueueSignature: '',
    commandTooltip: { hide: () => {} },
    callbacks: { onSound: () => {}, onCancelTraining: () => {}, onCancelResearch: () => {}, onSelectMember: () => {} },
  });
  return { hud, panel, selectionPanel, trainingActive, trainingQueue };
}

describe('selection panel formatting and AoE2:DE layout (#415, #416)', () => {
  it('formats fractional maxHp and ceiling hp as compact clamped integers (#415)', () => {
    expect(formatSelectionHp(1750.0004999999999, 1750.0004999999999)).toBe('1750/1750');
    expect(formatSelectionHp(2400, 2400)).toBe('2400/2400');
    expect(formatSelectionHp(733, 750)).toBe('733/750');
    expect(formatSelectionHp(883, 900)).toBe('883/900');
    expect(formatSelectionHp(0.2, 45)).toBe('1/45');
    expect(formatSelectionHp(0, 45)).toBe('0/45');
    expect(formatSelectionHp(-3, 45)).toBe('0/45');
  });

  it('formats top-right owner and civilization labels only for player-owned selections (#416)', () => {
    expect(formatOwnerCultureLabel('Frazzle', 'Britons')).toBe('Frazzle (Britons)');
    expect(formatOwnerCultureLabel('Player 1', 'Incas')).toBe('Player 1 (Incas)');
    expect(formatOwnerCultureLabel('Player 1', undefined)).toBe('Player 1');
    expect(formatOwnerCultureLabel(undefined, 'Britons')).toBeUndefined();
    expect(formatOwnerCultureLabel('   ', 'Britons')).toBeUndefined();
  });

  it('shows 0/capacity garrison stat row on owned garrisonable buildings and carriers while hiding enemy occupancy (#416)', () => {
    const state = createGame(416);
    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    const tcStats = selectionStatsForEntity(state, tc, 1)!;
    expect(tcStats[0]).toEqual({
      icon: 'textures/ingame/staticons/garrison.png',
      value: `0/${FALLBACK_RULES.buildings['town-center'].garrison!.capacity}`,
      title: 'Garrison',
    });
    expect(tcStats.map(s => s.title)).toEqual(['Garrison', 'Attack', 'Armor (melee/pierce)', 'Range']);

    // Garrisoning a villager updates the top stat row dynamically.
    const villager = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
    villager.position = { x: tc.position.x + 2.1, y: tc.position.y };
    expect(applyCommand(state, {
      kind: 'order', player: 1, entityIds: [villager.id], target: tc.position, targetId: tc.id,
    }).ok).toBe(true);
    for (let i = 0; i < 40 && !tc.garrison?.length; i++) stepGame(state);
    expect(selectionStatsForEntity(state, tc, 1)?.[0]?.value)
      .toBe(`1/${FALLBACK_RULES.buildings['town-center'].garrison!.capacity}`);

    // Enemy viewer never sees opponent garrison occupancy.
    const enemyStats = selectionStatsForEntity(state, tc, 2)!;
    expect(enemyStats.some(s => s.title === 'Garrison')).toBe(false);

    // Under-construction garrisonable foundations omit the garrison row until completed.
    const foundationTc: Entity = { ...tc, id: 9001, garrison: undefined, buildProgress: 0.4 };
    expect(selectionStatsForEntity(state, foundationTc, 1)?.some(s => s.title === 'Garrison')).toBe(false);

    // Castle, Watch Tower, Battering Ram, and Transport Ship show 0/capacity; Siege Workshop does not.
    const make = (kind: Entity['kind'], hp = 200): Entity => ({
      id: state.nextId++, kind, owner: 1, position: { x: 20, y: 20 },
      hp, maxHp: hp, radius: 1, activity: 'idle', order: { kind: 'idle' },
    });
    const castle = make('castle', FALLBACK_RULES.buildings.castle.hp);
    const tower = make('watch-tower', FALLBACK_RULES.buildings['watch-tower'].hp);
    const workshop = make('siege-workshop', FALLBACK_RULES.buildings['siege-workshop'].hp);
    const ram = make('battering-ram', FALLBACK_RULES.units['battering-ram'].hp);
    const ship = make('transport-ship', FALLBACK_RULES.units['transport-ship'].hp);
    state.entities.push(castle, tower, workshop, ram, ship);

    expect(selectionStatsForEntity(state, castle, 1)?.[0]).toMatchObject({
      icon: 'textures/ingame/staticons/garrison.png',
      value: `0/${FALLBACK_RULES.buildings.castle.garrison!.capacity}`,
    });
    expect(selectionStatsForEntity(state, tower, 1)?.[0]).toMatchObject({
      icon: 'textures/ingame/staticons/garrison.png',
      value: `0/${FALLBACK_RULES.buildings['watch-tower'].garrison!.capacity}`,
    });
    expect(selectionStatsForEntity(state, ram, 1)?.[0]).toMatchObject({
      icon: 'textures/ingame/staticons/garrison.png',
      value: `0/${FALLBACK_RULES.units['battering-ram'].infantryCapacity}`,
    });
    expect(selectionStatsForEntity(state, ship, 1)?.[0]).toMatchObject({
      icon: 'textures/ingame/staticons/transport.png',
      value: `0/${FALLBACK_RULES.units['transport-ship'].transportCapacity}`,
    });
    expect(selectionStatsForEntity(state, workshop, 1)?.some(s => s.title === 'Garrison')).toBe(false);
  });

  it('renders integer Siege Workshop HP in both placed and fallback selection panels (#415)', () => {
    const info: SelectionInfo = {
      name: 'Siege Workshop',
      ownerLabel: 'Player 1 (Britons)',
      ownerColor: '#4da6ff',
      hp: 1750.0004999999999,
      maxHp: 1750.0004999999999,
      details: [],
    };
    for (const placed of [true, false]) {
      const { hud, selectionPanel } = mountSelectionHud(placed);
      hud.setSelection(info);
      expect(selectionPanel.innerHTML).toContain('<div class="object-hp">1750/1750</div>');
      expect(selectionPanel.innerHTML).not.toContain('1750.0004999999999');
      expect(selectionPanel.innerHTML).not.toContain('1751');
    }
  });

  it('renders Town Center top-right owner/civ, 0/15 garrison stat, and clean research progress without spurious age text (#416)', () => {
    const state = createGame(416);
    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    const { hud, selectionPanel } = mountSelectionHud(true);

    hud.setSelection({
      name: 'Town Center',
      ownerLabel: 'Frazzle (Britons)',
      ownerColor: '#3b64ff',
      hp: 2400,
      maxHp: 2400,
      stats: selectionStatsForEntity(state, tc, 1),
      details: [],
      progress: { label: 'Researching 11%', name: 'Loom', fraction: 0.11 },
      trainingQueue: {
        buildingId: tc.id,
        cancelLabel: 'Click to stop creating this unit.',
        entries: [],
        research: [{ name: 'Loom', icon: "url('loom.png')", cancelLabel: 'Click to stop researching this item.' }],
      },
    });

    const html = selectionPanel.innerHTML;
    // Top-right ObjectOwnerNameCulture carries PlayerName (Civilization) in player color.
    expect(html).toContain('left:calc(390px * var(--ui-scale));top:calc(94px * var(--ui-scale));width:calc(800px * var(--ui-scale));height:calc(40px * var(--ui-scale));"><div class="object-owner" style="color:#3b64ff">Frazzle (Britons)</div>');
    // No spurious Dark Age / Imperial Age detail line above Researching.
    expect(html).not.toContain('object-detail');
    expect(html).not.toContain('Dark Age');
    expect(html).not.toContain('Imperial Age');
    // Compact 2400/2400 HP and 0/15 garrison stat row at ObjectStats (left 200), separated from Progress (left 410) & StatusLabel (left 490).
    expect(html).toContain('<div class="object-hp">2400/2400</div>');
    expect(html).toContain('title="Garrison"');
    expect(html).toContain('<span class="stat-value">0/15</span>');
    expect(html).toContain('left:calc(200px * var(--ui-scale));top:calc(130px * var(--ui-scale));');
    expect(html).toContain('left:calc(490px * var(--ui-scale));top:calc(130px * var(--ui-scale));width:calc(480px * var(--ui-scale));height:calc(128px * var(--ui-scale));"><div class="progress-label training-status">Researching 11%<br>Loom</div>');
    expect(html).toContain('left:calc(410px * var(--ui-scale));top:calc(205px * var(--ui-scale));width:calc(280px * var(--ui-scale));height:calc(20px * var(--ui-scale));"><div class="progress-bar">');
  });

  it('places extra status details into ObjectOwnerStance below ObjectOwnerNameCulture and escapes owner HTML (#416)', () => {
    const { hud, selectionPanel } = mountSelectionHud(true);
    hud.setSelection({
      name: 'Battering Ram',
      ownerLabel: '<img src=x onerror=alert(1)> (Britons)',
      ownerColor: '#ff3b3b" onclick="evil()',
      hp: 175,
      maxHp: 175,
      details: ['1/6 garrisoned'],
    });
    const html = selectionPanel.innerHTML;
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt; (Britons)');
    expect(html).toContain('left:calc(790px * var(--ui-scale));top:calc(130px * var(--ui-scale));width:calc(400px * var(--ui-scale));height:calc(40px * var(--ui-scale));"><div class="object-detail">1/6 garrisoned</div>');
  });

  it('moves the Market rates detail below the progress row while a trade unit is created, clear of Creating % (#437)', () => {
    const { hud, selectionPanel } = mountSelectionHud(true);
    // The exact live rates line the playtest showed colliding with 'Creating 63%'.
    const rates = 'Buy/Sell: Food 130/70 · Wood 130/70 · Stone 169/91';
    hud.setSelection({
      name: 'Market',
      ownerLabel: 'Frazzle (Britons)',
      ownerColor: '#3b64ff',
      hp: 1800,
      maxHp: 1800,
      details: [rates],
      progress: { label: 'Creating 63%', name: 'Trade Cart', fraction: 0.63 },
    });
    const html = selectionPanel.innerHTML;
    // The detail takes its own below-progress row, computed from the same
    // widget geometry the panel places everything else by.
    const clip = widgetBox(COMMAND_PANEL_LAYOUT, 'BackgroundRight', 'Clipped')!;
    const progress = widgetBox(COMMAND_PANEL_LAYOUT, 'BackgroundRight', 'Progress')!;
    const owner = widgetBox(COMMAND_PANEL_LAYOUT, 'BackgroundRight', 'ObjectOwnerNameCulture')!;
    const status = widgetBox(COMMAND_PANEL_LAYOUT, 'BackgroundRight', 'StatusLabel')!;
    const below = detailBoxBelowProgress(clip, progress, owner)!;
    expect(html).toContain(
      `style="left:calc(${below.left}px * var(--ui-scale));top:calc(${below.top}px * var(--ui-scale));`
      + `width:calc(${below.width}px * var(--ui-scale));height:calc(${below.height}px * var(--ui-scale));"`
      + '><div class="object-detail below-progress">',
    );
    expect(html).toContain(`<div class="object-detail below-progress">${rates}</div>`);
    // Its band is strictly below the StatusLabel band and the first queue row,
    // so 'Creating 63% / Trade Cart' and the rates line can never share one.
    expect(below.top).toBeGreaterThanOrEqual(status.top + status.height);
    expect(below.top).toBeGreaterThanOrEqual(progress.top + progress.height + 4 + 70);
    // It ends at the owner label's right margin — inside the parchment, never
    // at the Clipped edge, which runs on across the dark bezel (#437 QA) —
    // and is still wide enough that the long line fits where the 400 px
    // stance box overflowed leftward into the status column.
    expect(below.left + below.width).toBe(owner.left + owner.width);
    expect(below.left + below.width).toBeLessThan(clip.left + clip.width);
    expect(below.width).toBeGreaterThan(
      widgetBox(COMMAND_PANEL_LAYOUT, 'BackgroundRight', 'ObjectOwnerStance')!.width,
    );
    // The status label keeps its own row, and the stale stance box is not used.
    expect(html).toContain('<div class="progress-label training-status">Creating 63%<br>Trade Cart</div>');
    expect(html).not.toContain('left:calc(790px');
  });

  it('keeps the reference stance placement for details while nothing is in progress', () => {
    const { hud, selectionPanel } = mountSelectionHud(true);
    const rates = 'Buy/Sell: Food 130/70 · Wood 130/70 · Stone 169/91';
    hud.setSelection({
      name: 'Market',
      ownerLabel: 'Frazzle (Britons)',
      ownerColor: '#3b64ff',
      hp: 1800,
      maxHp: 1800,
      details: [rates],
    });
    const html = selectionPanel.innerHTML;
    expect(html).not.toContain('below-progress');
    // StatusLabel is empty without a progress, so the stance row is collision-free.
    expect(html).toContain(`<div class="object-detail">${rates}</div>`);
    expect(html).toContain('left:calc(790px * var(--ui-scale))');
    expect(html).not.toContain('progress-label');
  });

  it('keeps the placed ObjectHealth number inside the parchment, clear of the stat column (#437)', () => {
    const css = readFileSync('src/view/style.css', 'utf8');
    const rule = css.match(/#selection-panel\.placed\s+\.object-hp\s*\{([^}]*)\}/);
    expect(rule).not.toBeNull();
    // A 4 px inset keeps the number under the HP bar; 28 px (not 32) keeps a
    // 4-digit '4800/4800' clear of the stat rows that stack at x=200, even
    // in the wider serif fallback of a failed font load (#437 QA).
    expect(rule![1]).toContain('padding-left: calc(4px * var(--ui-scale))');
    expect(rule![1]).toContain('font-size: calc(28px * var(--text-scale))');
  });

  it('renders the AoE2:DE total selected unit count badge only on the first multi-selection icon (#448)', () => {
    const makeMembers = (count: number) => Array.from({ length: count }, (_, idx) => ({
      id: 100 + idx,
      name: 'Villager',
      icon: "url('shepherd.png')",
      hp: 25,
      maxHp: 25,
    }));

    for (const placed of [true, false]) {
      const { hud, selectionPanel } = mountSelectionHud(placed);

      // 10 selected villagers: badge "10" appears once, on the first portrait only.
      hud.setSelection({
        name: 'Villager',
        details: ['10 selected'],
        members: makeMembers(10),
      });
      const html = selectionPanel.innerHTML;
      const badgeMatches = html.match(/class="selection-count"/g) ?? [];
      expect(badgeMatches).toHaveLength(1);
      expect(html).toContain('class="selection-member selection-member-first" data-id="100"');
      expect(html).toContain('<span class="selection-count" aria-label="10 selected">10</span>');
      // Subsequent portraits never carry a count badge or first-member class.
      expect(html).toContain('class="selection-member" data-id="101"');
      expect(html).not.toContain('class="selection-member selection-member-first" data-id="101"');

      // Explicit totalCount overrides displayed portrait count when capped (e.g. 60 selected, 40 portraits shown).
      hud.setSelection({
        name: 'Villager',
        details: ['60 selected'],
        members: makeMembers(40),
        totalCount: 60,
      });
      expect(selectionPanel.innerHTML).toContain('<span class="selection-count" aria-label="60 selected">60</span>');
      expect(selectionPanel.innerHTML.match(/class="selection-count"/g) ?? []).toHaveLength(1);

      // Single-unit selection never shows a multi-selection count badge.
      hud.setSelection({
        name: 'Villager',
        icon: "url('shepherd.png')",
        hp: 25,
        maxHp: 25,
        details: [],
      });
      expect(selectionPanel.innerHTML).not.toContain('selection-count');
    }
  });

  it('bounds the placed multi-selection grid inside the owner right margin and above the bottom bezel (#448)', () => {
    const { hud, selectionPanel } = mountSelectionHud(true);
    const clip = widgetBox(COMMAND_PANEL_LAYOUT, 'BackgroundRight', 'Clipped')!;
    const image = widgetBox(COMMAND_PANEL_LAYOUT, 'BackgroundRight', 'ObjectImage')!;
    const owner = widgetBox(COMMAND_PANEL_LAYOUT, 'BackgroundRight', 'ObjectOwnerNameCulture')!;
    const grid = multiSelectionGridBox(clip, image, owner, COMMAND_PANEL_LAYOUT.viewPort!.height)!;

    expect(grid).toEqual({ left: 70, top: 130, width: 1120, height: 243 });
    expect(grid.left + grid.width).toBe(owner.left + owner.width);
    expect(grid.left + grid.width).toBeLessThan(clip.left + clip.width);
    expect(grid.top + grid.height).toBeLessThan(COMMAND_PANEL_LAYOUT.viewPort!.height);

    hud.setSelection({
      name: 'Villager',
      details: ['10 selected'],
      members: Array.from({ length: 10 }, (_, idx) => ({
        id: 200 + idx,
        name: 'Villager',
        icon: "url('shepherd.png')",
        hp: 25,
        maxHp: 25,
      })),
    });
    expect(selectionPanel.innerHTML).toContain(
      `style="left:calc(${grid.left}px * var(--ui-scale));top:calc(${grid.top}px * var(--ui-scale));`
      + `width:calc(${grid.width}px * var(--ui-scale));height:calc(${grid.height}px * var(--ui-scale));"`,
    );
  });
});
