import { afterEach, describe, expect, it, vi } from 'vitest';
import { createArmyGame } from '../sim/army-scenario';
import { FALLBACK_RULES, type GameRules } from '../sim/data';
import { applyCommand, createGame, stepGame } from '../sim/game';
import type { Entity, GameState, PlayerId } from '../sim/types';
import type { UiAssets, UiLayout } from './assets';
import { Hud, matchScoreRows, type SelectionInfo } from './hud';
import { TechTreeDialog, techTreeModel, type TechTreeData, type TechTreeNode } from './techtree';

/** Pure DOM stub for view tests (no browser globals or filesystem reads). */
class DomStub extends EventTarget {
  id = '';
  className = '';
  innerHTML = '';
  private _text = '';
  title = '';
  type = '';
  scope = '';
  open = false;
  isConnected = true;
  hidden = false;
  disabled = false;
  dataset: Record<string, string | undefined> = {};
  attributes: Record<string, string> = {};
  style: Record<string, string> = {};
  children: DomStub[] = [];
  parentElement: DomStub | null = null;
  focus = vi.fn();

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

  append(...nodes: (DomStub | string)[]): void {
    for (const item of nodes) {
      if (typeof item === 'string') {
        if (this.children.length === 0) {
          this._text += item;
        } else {
          const textNode = new DomStub('#text');
          textNode.textContent = item;
          textNode.parentElement = this;
          this.children.push(textNode);
        }
      } else {
        item.parentElement = this;
        this.children.push(item);
      }
    }
  }

  appendChild(node: DomStub): DomStub {
    this.append(node);
    return node;
  }

  replaceChildren(...nodes: DomStub[]): void {
    for (const child of this.children) child.parentElement = null;
    this.children = [];
    this._text = '';
    this.append(...nodes);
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

  showModal(): void { this.open = true; }
  close(): void { this.open = false; }

  matches(selector: string): boolean {
    if (selector.startsWith('.')) return this.classList.contains(selector.slice(1));
    if (selector.startsWith('#')) return this.id === selector.slice(1);
    const attr = selector.match(/^\[([a-z-]+)(?:="([^"]*)")?\]$/);
    if (attr) {
      const [, key, val] = attr;
      const actual = key.startsWith('data-')
        ? this.dataset[key.slice(5).replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())]
        : this.getAttribute(key) ?? undefined;
      return val === undefined ? actual !== undefined : actual === val;
    }
    return this.tagName.toLowerCase() === selector.toLowerCase();
  }

  all(): DomStub[] {
    return [this, ...this.children.flatMap(c => c.all())];
  }

  querySelector(selector: string): DomStub | null {
    return this.all().slice(1).find(n => n.matches(selector)) ?? null;
  }

  querySelectorAll(selector: string): DomStub[] {
    return this.all().slice(1).filter(n => n.matches(selector));
  }
}

/** Minimal dialog element stub that wires TechTreeDialog's static innerHTML template slots. */
class TechDialogStub extends DomStub {
  private readonly slots = new Map<string, DomStub>();

  override querySelector(selector: string): DomStub | null {
    const found = super.querySelector(selector);
    if (found) return found;
    if (!this.slots.has(selector)) {
      const created = new DomStub(selector.startsWith('[') ? 'button' : selector);
      this.slots.set(selector, created);
    }
    return this.slots.get(selector)!;
  }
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

function britonsAndIncasRules(): GameRules {
  const britons = structuredClone(FALLBACK_RULES);
  britons.civilization = {
    ...britons.civilization,
    key: 'britons',
    name: 'Britons',
    displayName: 'Britons',
  };
  const incas = structuredClone(FALLBACK_RULES);
  incas.civilization = {
    ...incas.civilization,
    key: 'incas',
    name: 'Incas',
    displayName: 'Incas',
  };
  britons.civilizations = { britons, incas };
  return britons;
}

function mountScoreHud() {
  vi.stubGlobal('document', { createElement: (tag: string) => new DomStub(tag) });
  const root = new DomStub('div');
  root.id = 'hud';
  const scorePanel = new DomStub('div');
  scorePanel.id = 'score-panel';
  root.append(scorePanel);
  const hud = Object.create(Hud.prototype) as Hud;
  Object.assign(hud as unknown as Record<string, unknown>, {
    root,
    ui: undefined,
    strings: {},
  });
  return { hud, scorePanel };
}

function mountGarrisonHud(
  placed: boolean,
  onUngarrisonUnit: (buildingId: number, unitId: number) => void = () => {},
) {
  vi.stubGlobal('document', { createElement: (tag: string) => new DomStub(tag) });
  const root = new DomStub('div');
  root.id = 'hud';
  const panel = new DomStub('div');
  panel.id = 'selection-panel';
  const selectionContent = new DomStub('div');
  selectionContent.id = 'selection-content';
  const trainingActive = new DomStub('div');
  trainingActive.id = 'training-active';
  const trainingQueue = new DomStub('div');
  trainingQueue.id = 'training-queue';
  const garrisonPanel = new DomStub('div');
  garrisonPanel.id = 'garrison-panel';
  garrisonPanel.hidden = true;
  panel.append(selectionContent, trainingActive, trainingQueue, garrisonPanel);
  root.append(panel);

  const ui: UiAssets | undefined = placed
    ? {
      base: '/imported/aoe2/ui/',
      materials: {},
      icons: { Buildings: {}, Units: {}, Techs: {} },
      layouts: { commandpanel: COMMAND_PANEL_LAYOUT },
    } as unknown as UiAssets
    : undefined;

  const sounds: string[] = [];
  const hud = Object.create(Hud.prototype) as Hud;
  Object.assign(hud as unknown as Record<string, unknown>, {
    root,
    ui,
    selectionPanel: selectionContent,
    lastSelectionIdentity: '',
    lastQueueSignature: '',
    lastGarrisonSignature: '',
    commandTooltip: { hide: () => {} },
    callbacks: {
      onSound: (alias: string) => sounds.push(alias),
      onCancelTraining: () => {},
      onCancelResearch: () => {},
      onSelectMember: () => {},
      onUngarrisonUnit,
    },
  });
  return { hud, panel, selectionContent, garrisonPanel, sounds };
}

afterEach(() => vi.unstubAllGlobals());

describe('co-op multi-seat team scoreboard (2v1 and 2v3)', () => {
  it('groups allied teammates ahead of enemies with [1]/[2] badges, colors, Britons/Incas civ names, and defeated dimming in 2v3', () => {
    const rules = britonsAndIncasRules();
    const state = createArmyGame(380, rules, [
      { id: 1, team: 1, civ: 'britons' },
      { id: 2, team: 1, civ: 'incas' },
      { id: 3, team: 2, civ: 'britons' },
      { id: 4, team: 2, civ: 'incas' },
      { id: 5, team: 2, civ: 'britons' },
    ]);
    // Eliminate one ally and one enemy to verify defeated strikethrough/dimming on both teams.
    state.armies!.seats[1].defeated = true; // seat 2 (Incas ally)
    state.armies!.seats[4].defeated = true; // seat 5 (Britons enemy)

    const rowsForP1 = matchScoreRows(state, 1, seat => ({
      name: seat === 1 ? 'Ysgramor' : seat === 2 ? 'Artemis' : `Raider ${seat}`,
      civIcon: seat % 2 === 0 ? 'IncasIcon' : 'BritonsIcon',
    }));
    expect(rowsForP1.map(r => [r.number, r.team, r.allied, r.civilization, r.defeated])).toEqual([
      [1, 1, true, 'Britons', false],
      [2, 1, true, 'Incas', true],
      [3, 2, false, 'Britons', false],
      [4, 2, false, 'Incas', false],
      [5, 2, false, 'Britons', true],
    ]);

    const { hud, scorePanel } = mountScoreHud();
    hud.updateScore(rowsForP1);

    expect(scorePanel.classList.contains('team-match')).toBe(true);
    const groups = scorePanel.querySelectorAll('.score-team-group');
    expect(groups).toHaveLength(2);
    expect(groups[0].dataset.team).toBe('1');
    expect(groups[0].dataset.stance).toBe('ally');
    expect(groups[0].classList.contains('ally')).toBe(true);
    expect(groups[0].querySelector('.score-team-total')!.textContent).toMatch(/^\[1\] Team 1 \(Allies\): \d+$/);

    expect(groups[1].dataset.team).toBe('2');
    expect(groups[1].dataset.stance).toBe('enemy');
    expect(groups[1].classList.contains('enemy')).toBe(true);
    expect(groups[1].querySelector('.score-team-total')!.textContent).toMatch(/^\[2\] Team 2 \(Enemies\): \d+$/);

    const allyRows = groups[0].querySelectorAll('.score-row');
    expect(allyRows).toHaveLength(2);
    expect(allyRows[0].classList.contains('own')).toBe(true);
    expect(allyRows[0].classList.contains('ally')).toBe(true);
    expect(allyRows[0].querySelector('.score-badge')!.textContent).toBe('1');
    expect(allyRows[0].querySelector('.score-badge')!.style.backgroundColor).toBe(rowsForP1[0].color);
    expect(allyRows[0].querySelector('.score-team')!.textContent).toBe('[1]');
    expect(allyRows[0].querySelector('.score-name')!.textContent).toBe('Ysgramor');
    expect(allyRows[0].querySelector('.score-civ-name')!.textContent).toBe('Britons');

    // Defeated ally seat 2 stays visible in Team 1 with defeated class + tooltip + Incas label.
    expect(allyRows[1].classList.contains('defeated')).toBe(true);
    expect(allyRows[1].title).toBe('Artemis was defeated');
    expect(allyRows[1].querySelector('.score-civ-name')!.textContent).toBe('Incas');

    const enemyRows = groups[1].querySelectorAll('.score-row');
    expect(enemyRows).toHaveLength(3);
    expect(enemyRows.map(r => r.querySelector('.score-team')!.textContent)).toEqual(['[2]', '[2]', '[2]']);
    expect(enemyRows.map(r => r.querySelector('.score-civ-name')!.textContent)).toEqual(['Britons', 'Incas', 'Britons']);
    expect(enemyRows[2].classList.contains('defeated')).toBe(true);
    expect(enemyRows[2].title).toBe('Raider 5 was defeated');

    // Viewing from Team 2 (seat 4) puts Team 2 (Allies) first and Team 1 (Enemies) second.
    const rowsForP4 = matchScoreRows(state, 4);
    hud.updateScore(rowsForP4);
    const flipped = scorePanel.querySelectorAll('.score-team-group');
    expect(flipped.map(g => [g.dataset.team, g.dataset.stance])).toEqual([
      ['2', 'ally'],
      ['1', 'enemy'],
    ]);
    expect(flipped[0].querySelector('.score-team-total')!.textContent).toMatch(/^\[2\] Team 2 \(Allies\): \d+$/);
    expect(flipped[1].querySelector('.score-team-total')!.textContent).toMatch(/^\[1\] Team 1 \(Enemies\): \d+$/);
  });

  it('renders 2v1 sparse 3-seat co-op teams and preserves legacy 1v1 scoreboard structure', () => {
    const rules = britonsAndIncasRules();
    const coop2v1 = createArmyGame(201, rules, [
      { id: 1, team: 1, civ: 'britons' },
      { id: 2, team: 1, civ: 'incas' },
      { id: 4, team: 2, civ: 'incas' },
    ]);
    const { hud, scorePanel } = mountScoreHud();
    hud.updateScore(matchScoreRows(coop2v1, 2));
    const groups = scorePanel.querySelectorAll('.score-team-group');
    expect(groups).toHaveLength(2);
    expect(groups[0].querySelectorAll('.score-row').map(r => r.dataset.player)).toEqual(['1', '2']);
    expect(groups[1].querySelectorAll('.score-row').map(r => r.dataset.player)).toEqual(['4']);
    expect(groups[1].querySelector('.score-civ-name')!.textContent).toBe('Incas');

    // Legacy 1v1 keeps direct .score-row children with Name: Score and no .team-match wrapper.
    const legacy = createGame(138, FALLBACK_RULES) as GameState;
    hud.updateScore(matchScoreRows(legacy, 1, id => ({ name: id === 1 ? 'Player 1' : 'Computer' })));
    expect(scorePanel.classList.contains('team-match')).toBe(false);
    expect(scorePanel.querySelectorAll('.score-team-group')).toHaveLength(0);
    const directRows = scorePanel.querySelectorAll('.score-row');
    expect(directRows).toHaveLength(2);
    expect(directRows[1].querySelector('.score-name')!.textContent).toMatch(/^Computer: \d+$/);
  });
});

describe('Britons and Inca Tech Tree modal sanitization, Escape close, and hotkey isolation', () => {
  const mkNode = (values: Partial<TechTreeNode>): TechTreeNode => ({
    nodeId: 22,
    buildingId: 109,
    ageId: 1,
    useType: 'Tech',
    nodeType: 'Research',
    nodeStatus: 'ResearchedCompleted',
    iconId: 6,
    nameStringId: 17022,
    helpStringId: 107022,
    prerequisites: [],
    ...values,
  });

  it('renders Britons and Inca tech trees with zero undefined/NaN labels or styles and expands <cost> and <static_cost>', () => {
    const rules = britonsAndIncasRules();
    rules.buildings['town-center'].datId = 109;
    rules.buildings['archery-range'].datId = 87;
    rules.buildings.castle.datId = 82;
    rules.units.villager.datId = 83;
    rules.units.archer.datId = 4;
    rules.civilizations!.britons.buildings['town-center'].datId = 109;
    rules.civilizations!.britons.buildings['archery-range'].datId = 87;
    rules.civilizations!.britons.buildings.castle.datId = 82;
    rules.civilizations!.britons.units.archer.datId = 4;
    rules.civilizations!.incas.buildings['town-center'].datId = 109;
    rules.civilizations!.incas.buildings['archery-range'].datId = 87;
    rules.civilizations!.incas.buildings.castle.datId = 82;
    rules.civilizations!.incas.units.archer.datId = 4;

    const state = createArmyGame(314, rules, [
      { id: 1, team: 1, civ: 'britons' },
      { id: 2, team: 2, civ: 'incas' },
    ]);

    const sampleNodes: TechTreeNode[] = [
      mkNode({ useType: 'Building', nodeId: 109, buildingId: 109, nameStringId: 1001, helpStringId: 2001 }),
      mkNode({ useType: 'Building', nodeId: 82, buildingId: 82, ageId: 3, nameStringId: 1002, helpStringId: 2002 }),
      mkNode({ useType: 'Tech', nodeId: 22, buildingId: 109, nameStringId: 17022, helpStringId: 107022 }),
      mkNode({ useType: 'Unit', nodeId: 4, buildingId: 87, ageId: 2, nameStringId: 1004, helpStringId: 2004 }),
      // Edge cases: missing localized entries, "undefined"/"NaN" strings, and static gold cost tags.
      mkNode({ useType: 'Tech', nodeId: 408, buildingId: 82, ageId: 4, nameStringId: 9001, helpStringId: 9002, name: 'Spies' }),
      mkNode({ useType: 'Unit', nodeId: 185, buildingId: 87, ageId: 3, nameStringId: 9003, helpStringId: 9004, name: undefined, help: 'undefined' }),
    ];
    const strings: Record<string, string> = {
      '1001': '<b>Town Center<b>',
      '2001': 'Build <b>Town Center<b> (<cost>)\\nTrains Villagers. <hp> <attack> <armor> <piercearmor> <range> <garrison>',
      '1002': 'Castle',
      '2002': 'Build Castle (<cost>)\\n<i>Stronghold.<i>',
      '17022': 'Loom',
      '107022': 'Research <b>Loom<b> (<cost>)\\nVillagers +15 HP.',
      '1004': 'Archer',
      '2004': 'Create Archer (<cost>)\\n<GREY>Foot archer.<DEFAULT>',
      '9001': 'undefined',
      '9002': 'Research Spies (<static_cost=Gold,200> per enemy villager)\\nSee enemy views.',
      '9003': 'NaN',
    };

    for (const [seat, civKey, expectedCiv] of [
      [1 as PlayerId, 'BRITONS', 'Britons'],
      [2 as PlayerId, 'INCAS', 'Incas'],
    ] as const) {
      const data: TechTreeData = { civId: civKey, nodes: sampleNodes };
      const model = techTreeModel(data, state, seat, strings);
      expect(model.civilization).toBe(expectedCiv);

      // Test both missing techTreeLayout and degenerate zero-dimension layout for NaN immunity.
      for (const badUi of [
        undefined,
        { techTreeLayout: { width: 0, height: 0, ageWidth: 0, ages: [], title: 'undefined', close: 'NaN' } } as unknown as UiAssets,
      ]) {
        const root = new DomStub('div');
        vi.stubGlobal('document', {
          activeElement: new DomStub('button'),
          createElement: (tag: string) => tag === 'dialog' ? new TechDialogStub('dialog') : new DomStub(tag),
        });
        const dialog = new TechTreeDialog(root as unknown as HTMLElement, badUi, () => undefined);
        dialog.show(model);
        expect(dialog.open).toBe(true);

        const dialogEl = dialog.element as unknown as TechDialogStub;
        const tbody = dialogEl.querySelector('tbody')!;
        expect(tbody.children).toHaveLength(4); // Dark, Feudal, Castle, Imperial fallback rows

        // Click each rendered button to exercise preview description too.
        const buttons = tbody.querySelectorAll('.techtree-node');
        expect(buttons).toHaveLength(sampleNodes.length);
        for (const btn of buttons) {
          btn.dispatchEvent(new Event('click'));
          const checkClean = (value: string | null | undefined) => {
            expect(value ?? '').not.toMatch(/\bundefined\b/i);
            expect(value ?? '').not.toMatch(/\bNaN\b/);
            expect(value ?? '').not.toContain('<cost>');
            expect(value ?? '').not.toContain('<static_cost');
            expect(value ?? '').not.toContain('()');
          };
          checkClean(btn.textContent);
          checkClean(btn.title);
          checkClean(btn.getAttribute('aria-label'));
          checkClean(dialogEl.querySelector('.techtree-preview')!.textContent);
        }

        // Verify Spies static cost and Loom rule cost expanded cleanly.
        const spiesBtn = buttons.find(b => b.dataset.node === 'Tech:408')!;
        expect(spiesBtn.title).toContain('200 gold');
        const loomBtn = buttons.find(b => b.dataset.node === 'Tech:22')!;
        expect(loomBtn.title).toContain('50 gold');

        // Verify zero NaN/undefined in inline styles and headings.
        expect(dialogEl.style.aspectRatio ?? '').not.toMatch(/NaN|undefined/);
        expect(dialogEl.querySelector('h2')!.textContent).toBe(`Technology Tree — ${expectedCiv}`);
        expect(dialogEl.querySelector('[data-techtree-close]')!.textContent).toBe('Back');
        for (const node of tbody.all()) {
          for (const val of Object.values(node.style)) {
            expect(val).not.toMatch(/NaN|undefined/);
          }
        }
      }
    }
  });

  it('closes cleanly on Escape keydown, restores focus, and isolates all battlefield hotkeys while open', () => {
    const opener = new DomStub('button');
    const root = new DomStub('div');
    const dialogStub = new TechDialogStub('dialog');
    root.append(dialogStub);
    vi.stubGlobal('document', {
      activeElement: opener,
      createElement: (tag: string) => tag === 'dialog' ? dialogStub : new DomStub(tag),
    });

    const leakedKeys: string[] = [];
    root.addEventListener('keydown', e => leakedKeys.push((e as KeyboardEvent).key));
    root.addEventListener('keypress', e => leakedKeys.push(`press:${(e as KeyboardEvent).key}`));

    const sounds: number[] = [];
    const dialog = new TechTreeDialog(root as unknown as HTMLElement, undefined, () => undefined, () => sounds.push(1));
    const state = createGame(138, FALLBACK_RULES);
    dialog.show(techTreeModel({ civId: 'BRITONS', nodes: [mkNode({})] }, state, 1));
    expect(dialog.open).toBe(true);

    // Battlefield hotkeys fired inside the modal never propagate to parent/window listeners.
    for (const key of ['Delete', '.', 'F3', 'F10', 'q', ' ']) {
      const kd = Object.assign(new Event('keydown', { bubbles: true, cancelable: true }), { key });
      const kp = Object.assign(new Event('keypress', { bubbles: true, cancelable: true }), { key });
      dialog.element.dispatchEvent(kd);
      dialog.element.dispatchEvent(kp);
      expect(dialog.open).toBe(true);
    }
    expect(leakedKeys).toEqual([]);

    // Pressing Escape inside the modal closes it, plays feedback, prevents duplicate cancel, and restores focus.
    const esc = Object.assign(new Event('keydown', { bubbles: true, cancelable: true }), { key: 'Escape' });
    dialog.element.dispatchEvent(esc);
    expect(esc.defaultPrevented).toBe(true);
    expect(dialog.open).toBe(false);
    expect(opener.focus).toHaveBeenCalledOnce();
    expect(sounds).toHaveLength(1);
    expect(leakedKeys).toEqual([]);
  });
});

describe('TC, Castle, and Ram garrison panel icons and click-to-ungarrison individual unit', () => {
  function spawnPassenger(state: GameState, kind: Entity['kind'], hp: number, maxHp: number): Entity {
    return {
      id: state.nextId++,
      kind,
      owner: 1,
      position: { x: 10, y: 10 },
      hp,
      maxHp,
      radius: 0.2,
      activity: 'idle',
      order: { kind: 'idle' },
    };
  }

  it('displays garrisoned unit icons with HP bars and ungarrisons only the clicked unit from a Town Center, Castle, or Ram', () => {
    const state = createGame(420, FALLBACK_RULES);
    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    const v1 = spawnPassenger(state, 'villager', 18, 25);
    const archer = spawnPassenger(state, 'archer', 30, 30);
    const v2 = spawnPassenger(state, 'villager', 25, 25);
    v1.bellReturn = { townCenterId: tc.id, order: { kind: 'idle' } };
    archer.bellReturn = { townCenterId: tc.id, order: { kind: 'idle' } };
    tc.garrison = [v1, archer, v2];

    const buildGarrisonInfo = (carrier: Entity, activeTraining = false): SelectionInfo => ({
      name: carrier.kind,
      hp: carrier.hp,
      maxHp: carrier.maxHp,
      details: [`${carrier.garrison?.length ?? 0} garrisoned`],
      ...(activeTraining ? { progress: { label: 'Creating 40%', name: 'Villager', fraction: 0.4 } } : {}),
      garrison: carrier.garrison?.length ? {
        buildingId: carrier.id,
        ungarrisonLabel: 'Click to ungarrison this unit.',
        units: carrier.garrison.map(u => ({
          id: u.id,
          kind: u.kind,
          name: u.kind === 'archer' ? 'Archer' : 'Villager',
          icon: u.kind === 'archer' ? "url('archer.png')" : undefined,
          hp: u.hp,
          maxHp: u.maxHp,
          hpColor: '#44dd66',
        })),
      } : undefined,
    });

    const clicked: [number, number][] = [];
    const { hud, garrisonPanel, sounds } = mountGarrisonHud(true, (buildingId, unitId) => {
      clicked.push([buildingId, unitId]);
      const res = applyCommand(state, { kind: 'ungarrison', player: 1, buildingId, unitId });
      expect(res.ok).toBe(true);
      hud.setSelection(buildGarrisonInfo(tc));
    });

    // When active production is present, placed garrison panel shifts right of Progress (#training-active).
    hud.setSelection(buildGarrisonInfo(tc, true));
    expect(garrisonPanel.hidden).toBe(false);
    expect(garrisonPanel.style.left).toBe('calc(760px * var(--ui-scale))');

    // When idle, placed garrison panel spans the full right parchment area.
    hud.setSelection(buildGarrisonInfo(tc, false));
    expect(garrisonPanel.style.left).toBe('calc(410px * var(--ui-scale))');

    const buttons = garrisonPanel.querySelectorAll('.garrison-unit');
    expect(buttons).toHaveLength(3);
    expect(buttons.map(b => [b.dataset.unitId, b.dataset.kind])).toEqual([
      [String(v1.id), 'villager'],
      [String(archer.id), 'archer'],
      [String(v2.id), 'villager'],
    ]);
    // Injured villager shows 72.0% HP fill and fallback text label; Archer shows icon background.
    expect(buttons[0].querySelector('.member-hp-fill')!.style.width).toBe('72.0%');
    expect(buttons[0].querySelector('.member-hp-fill')!.style.background).toBe('#44dd66');
    expect(buttons[0].querySelector('.garrison-unit-fallback')!.textContent).toBe('Villager');
    expect(buttons[1].title).toBe('Archer (30/30)\nClick to ungarrison this unit.');
    expect(buttons[1].querySelector('.member-portrait')!.style.backgroundImage).toContain("url('archer.png')");

    // Click ONLY the middle Archer icon -> only Archer ungarrisons onto the map; both Villagers stay garrisoned!
    buttons[1].dispatchEvent(new Event('click'));
    expect(sounds).toEqual(['button_ui']);
    expect(clicked).toEqual([[tc.id, archer.id]]);
    expect(tc.garrison?.map(u => u.id)).toEqual([v1.id, v2.id]);
    expect(state.entities.some(e => e.id === archer.id && !e.dead)).toBe(true);
    expect(archer.bellReturn).toBeUndefined();
    expect(v1.bellReturn).toEqual({ townCenterId: tc.id, order: { kind: 'idle' } });
    expect(garrisonPanel.querySelectorAll('.garrison-unit').map(b => b.dataset.unitId)).toEqual([
      String(v1.id),
      String(v2.id),
    ]);

    // Rejects unknown unitId without disturbing remaining passengers.
    expect(applyCommand(state, { kind: 'ungarrison', player: 1, buildingId: tc.id, unitId: 999999 }).ok).toBe(false);
    expect(tc.garrison?.map(u => u.id)).toEqual([v1.id, v2.id]);

    // Also works for Castle and Battering Ram carriers (and hides panel once last passenger exits).
    for (const kind of ['castle', 'battering-ram'] as const) {
      const hp = kind === 'castle' ? FALLBACK_RULES.buildings.castle.hp : FALLBACK_RULES.units['battering-ram'].hp;
      const carrier: Entity = {
        id: state.nextId++,
        kind,
        owner: 1,
        position: { x: tc.position.x + 6, y: tc.position.y },
        hp,
        maxHp: hp,
        radius: 1,
        activity: 'idle',
        order: { kind: 'idle' },
      };
      const p1 = spawnPassenger(state, 'spearman', 45, 45);
      const p2 = spawnPassenger(state, 'militia', 40, 40);
      carrier.garrison = [p1, p2];
      state.entities.push(carrier);
      stepGame(state);

      const fallbackHud = mountGarrisonHud(false, (buildingId, unitId) => {
        expect(applyCommand(state, { kind: 'ungarrison', player: 1, buildingId, unitId }).ok).toBe(true);
        fallbackHud.hud.setSelection(buildGarrisonInfo(carrier));
      });
      fallbackHud.hud.setSelection(buildGarrisonInfo(carrier));
      expect(fallbackHud.garrisonPanel.hidden).toBe(false);
      expect(fallbackHud.garrisonPanel.querySelectorAll('.garrison-unit')).toHaveLength(2);

      // Click first passenger -> p1 exits, p2 remains inside carrier.
      fallbackHud.garrisonPanel.querySelectorAll('.garrison-unit')[0].dispatchEvent(new Event('click'));
      expect(carrier.garrison?.map(u => u.id)).toEqual([p2.id]);
      expect(fallbackHud.garrisonPanel.querySelectorAll('.garrison-unit')).toHaveLength(1);

      // Click second passenger -> carrier empties and #garrison-panel hides cleanly.
      fallbackHud.garrisonPanel.querySelectorAll('.garrison-unit')[0].dispatchEvent(new Event('click'));
      expect(carrier.garrison).toBeUndefined();
      expect(fallbackHud.garrisonPanel.hidden).toBe(true);
    }
  });
});
