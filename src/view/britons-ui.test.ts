/**
 * Britons HUD presentation audit: the civilisation's displayed discounts and
 * ranges must be read from the viewer's own researched rules wherever the HUD
 * shows them — the Castle-Age −50% wood Town Center cost, the Castle/Imperial
 * +1/+1 archer-line range, Yeomen's +1 range and +2 tower attack, and the
 * Warwolf research — in both owned and open-fallback rulesets, through
 * `textContent`-only tooltip rendering (no innerHTML anywhere in the path).
 *
 * The owned block pins the real imported manifest when the depot content is
 * present; the synthetic block rebuilds the same owned node/effect shapes on
 * the fallback rules so CI without owned files verifies the identical view
 * behaviour. No simulation code is under test here: every claim is about what
 * the view functions display.
 */
import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import {
  FALLBACK_RULES,
  rulesFromManifest,
  type BonusTechnology,
  type ContentManifest,
  type Cost,
  type GameRules,
} from '../sim/data';
import { activateAutomaticTechnologies, applyCommand, createGame, stepGame } from '../sim/game';
import { buildingRulesFor, unitRulesFor } from '../sim/rules';
import type { BuildingKind, Entity, GameState, PlayerId, UnitKind } from '../sim/types';
import {
  CommandTooltip,
  costEntriesFor,
  evaluateBuildCommand,
  evaluateResearchCommand,
  researchCommandsForSelection,
  resourceShortfallLines,
  unitHelpStats,
  type CommandTooltipItem,
} from './command-help';
import { gridKey } from './command-grid';
import { selectionStatsForEntity } from './hud';
import { costLabel } from './names';
import { playerFor } from '../sim/army-teams';

const cost = (food = 0, wood = 0, gold = 0, stone = 0): Cost => ({ food, wood, gold, stone });

const ownedManifestPaths = [
  'public/imported/aoe2/manifest.json',
  '/home/gszep/Documents/repos/age-of-empires/public/imported/aoe2/manifest.json',
];
const ownedManifestPath = ownedManifestPaths.find(p => existsSync(p));

type BritonsGame = GameState & { tc: Entity };

/** Walk a seat straight to an age the way the loaded rules resolve. */
function atAge(rules: GameRules, seed: number, age: number, civilization = 'britons'): BritonsGame {
  const state = createGame(seed, rules, { 1: civilization, 2: civilization } as never);
  const player = playerFor(state, 1);
  player.researched.push(...['feudal-age', 'castle-age', 'imperial-age'].slice(0, age));
  player.age = age;
  activateAutomaticTechnologies(state);
  const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center');
  if (!tc) throw new Error('missing Britons Town Center');
  return Object.assign(state, { tc });
}

/** Enough of everything to afford any audited research. */
function fund(state: GameState, owner: PlayerId, amount = 20000): void {
  const player = playerFor(state, owner);
  player.food = amount;
  player.wood = amount;
  player.gold = amount;
  player.stone = amount;
}

/** A completed owned building placed away from the starting town. */
function addCompletedBuilding(state: GameState, owner: PlayerId, kind: BuildingKind, x = 30, y = 30): Entity {
  const rules = buildingRulesFor(state, owner, kind);
  const entity: Entity = {
    id: state.nextId++,
    kind,
    owner,
    position: { x, y },
    hp: rules.hp,
    maxHp: rules.hp,
    radius: rules.radius,
    activity: 'idle',
    order: { kind: 'idle' },
  };
  state.entities.push(entity);
  return entity;
}

/** A hand-built owned unit for the selection-stat readers. */
function addUnit(state: GameState, kind: Entity['kind'], owner: PlayerId, unpacked = false): Entity {
  const rules = unitRulesFor(state, owner, kind as UnitKind);
  const entity: Entity = {
    id: state.nextId++,
    kind,
    owner,
    position: { x: 40, y: 40 },
    hp: rules.hp,
    maxHp: rules.hp,
    radius: rules.radius,
    activity: 'idle',
    order: { kind: 'idle' },
    ...(unpacked ? { unpacked: true } : {}),
  };
  state.entities.push(entity);
  return entity;
}

const rangeStatOf = (stats: ReturnType<typeof selectionStatsForEntity>): string | undefined =>
  stats?.find(s => s.title === 'Range')?.value;
const attackStatOf = (stats: ReturnType<typeof selectionStatsForEntity>, title: string): string | undefined =>
  stats?.find(s => s.title === title || s.title.startsWith(`${title} —`))?.value;
const tooltipRangeOf = (rules: ReturnType<typeof unitRulesFor>): string | undefined =>
  unitHelpStats(rules).find(s => s.kind === 'range')?.value;

/** Apply one paid research through the real command, then finish it this tick. */
function researchNow(state: GameState, owner: PlayerId, building: Entity, tech: string): void {
  fund(state, owner);
  expect(applyCommand(state, { kind: 'research', player: owner, buildingId: building.id, tech }).ok).toBe(true);
  building.researching!.remainingTicks = 0;
  stepGame(state);
}

/** The Britons automatic Castle/Imperial range node as the owned import emits
 * it: +1 range (and sight) per age step to the foot-archer line. */
function britonsRangeNode(datId: number, requiredAgeNode: number): BonusTechnology {
  const footArchers = ['archer', 'crossbowman', 'arbalester', 'longbowman', 'elite-longbowman'];
  return {
    key: `automatic-${datId}`,
    automatic: true,
    requiredTechs: [requiredAgeNode],
    requiredTechCount: 1,
    effects: footArchers.flatMap(unit => [
      { unit, attribute: 'range' as const, operation: 'add' as const, amount: 1 },
      { unit, attribute: 'lineOfSight' as const, operation: 'add' as const, amount: 1 },
    ]),
  };
}

/** The owned node/effect shape for the four audited Britons bonuses, rebuilt
 * on the fallback tables so the view behaviour is verified without owned files. */
function britonsProfileRules(): GameRules {
  const rules = structuredClone(FALLBACK_RULES);
  rules.origin = 'imported';
  rules.civilization = { ...FALLBACK_RULES.civilization, key: 'britons', name: 'Britons', displayName: 'Britons' };
  // The owned import names the deployed form so class/unit effects can target
  // it; the raw fallback table leaves `unpacked.unit` unnamed.
  rules.units.trebuchet = {
    ...rules.units.trebuchet,
    unpacked: { ...rules.units.trebuchet.unpacked!, unit: 'trebuchet-unpacked' },
  };
  rules.technologies['imperial-age'] = {
    techId: 103, name: 'Imperial Age', cost: cost(1000, 0, 800), researchSeconds: 190,
    button: 11, researchedAt: 'town-center', requiresAge: 2, grantsAge: 3, effects: [],
  };
  rules.technologies['yeomen'] = {
    techId: 3, name: 'Yeomen', cost: cost(0, 750, 450), researchSeconds: 60,
    button: 7, researchedAt: 'castle', requiresAge: 2, requiredTechs: [102], requiredTechCount: 1,
    effects: [
      ...['archer', 'crossbowman', 'arbalester', 'longbowman', 'elite-longbowman'].map(unit =>
        ({ unit, attribute: 'range' as const, operation: 'add' as const, amount: 1 })),
      { unit: 'watch-tower', attribute: 'attack', operation: 'add', amount: 2, armorClass: 3 },
    ],
  };
  rules.technologies['warwolf'] = {
    techId: 461, name: 'Warwolf', cost: cost(0, 800, 400), researchSeconds: 40,
    button: 8, researchedAt: 'castle', requiresAge: 3, requiredTechs: [103], requiredTechCount: 1,
    effects: [
      { unit: 'trebuchet-unpacked', attribute: 'blastRadius', operation: 'add', amount: 0.5 },
      { unit: 'trebuchet-unpacked', attribute: 'accuracyPercent', operation: 'set', amount: 100 },
    ],
  };
  rules.civilizationBonuses = {
    treeEffectId: -1,
    teamEffectId: -2,
    nodes: {
      101: { key: 'feudal-age', automatic: false, age: 1, requiredTechs: [], requiredTechCount: 0, effects: [] },
      102: { key: 'castle-age', automatic: false, age: 2, requiredTechs: [], requiredTechCount: 0, effects: [] },
      103: { key: 'imperial-age', automatic: false, age: 3, requiredTechs: [], requiredTechCount: 0, effects: [] },
      381: {
        key: 'automatic-381', automatic: true, requiredTechs: [102], requiredTechCount: 1,
        effects: [{ unit: 'town-center', attribute: 'woodCost', operation: 'multiply', amount: 0.5 }],
      },
      382: britonsRangeNode(382, 102),
      403: britonsRangeNode(403, 103),
    },
  };
  return rules;
}

describe('Britons HUD: Town Center wood discount through the cost readers', () => {
  it.skipIf(!ownedManifestPath)('shows the discounted price only from Castle Age in the real imported rules', () => {
    const rules = rulesFromManifest(JSON.parse(readFileSync(ownedManifestPath!, 'utf8')) as ContentManifest);
    for (const age of [0, 1, 2, 3]) {
      const state = atAge(rules, 42, age);
      const tcCost = buildingRulesFor(state, 1, 'town-center').cost;
      const expectedWood = age >= 2 ? 138 : 275; // 275 × 0.5 rounds like the DAT's per-effect payment
      expect(tcCost.wood).toBe(expectedWood);
      expect(tcCost.stone).toBe(100);
      // The build button label and the tooltip's cost chips read the same price.
      expect(costLabel(tcCost)).toBe(`${expectedWood} wood, 100 stone`);
      expect(costEntriesFor(tcCost, playerFor(state, 1))).toEqual([
        { resource: 'wood', amount: expectedWood, available: 200, short: age < 2 },
        { resource: 'stone', amount: 100, available: 200, short: false },
      ]);
      // With a partial stockpile the shortfall line quotes the discounted price.
      playerFor(state, 1).wood = 100;
      playerFor(state, 1).stone = 100;
      expect(resourceShortfallLines(tcCost, playerFor(state, 1)))
        .toEqual(age >= 2 ? ['Need 38 more wood (100/138)'] : ['Need 175 more wood (100/275)']);
      expect(evaluateBuildCommand(state, 1, 'town-center')).toEqual({ enabled: true });
    }
  });

  it('shows the discounted price through the same readers on the owned node shape', () => {
    const rules = britonsProfileRules();
    for (const age of [0, 1, 2, 3]) {
      const state = atAge(rules, 42, age);
      const tcCost = buildingRulesFor(state, 1, 'town-center').cost;
      expect(tcCost.wood).toBe(age >= 2 ? 138 : 275);
      expect(costEntriesFor(tcCost, playerFor(state, 1)).find(c => c.resource === 'wood')?.amount)
        .toBe(age >= 2 ? 138 : 275);
    }
    // The open fallback never discounts, at any age.
    const open = atAge(structuredClone(FALLBACK_RULES), 42, 3, 'open');
    expect(buildingRulesFor(open, 1, 'town-center').cost).toEqual(cost(0, 275, 0, 100));
    expect(evaluateBuildCommand(open, 1, 'town-center')).toEqual({ enabled: true });
  });
});

describe('Britons HUD: archer-line range in selection stats and tooltips', () => {
  it.skipIf(!ownedManifestPath)('shows +1 in Castle, +1 in Imperial, and Yeomen +1 on top in the real rules', () => {
    const rules = rulesFromManifest(JSON.parse(readFileSync(ownedManifestPath!, 'utf8')) as ContentManifest);
    const expected: Record<string, [number, number, number]> = {
      //              Feudal  Castle  Imperial
      archer: [4, 5, 6],
      crossbowman: [5, 6, 7],
      longbowman: [5, 6, 7],
      'elite-longbowman': [6, 7, 8],
    };
    for (const [kind, [feudal, castle, imperial]] of Object.entries(expected)) {
      for (const [age, range] of [[1, feudal], [2, castle], [3, imperial]] as const) {
        const state = atAge(rules, 42, age);
        expect(unitRulesFor(state, 1, kind as UnitKind).range).toBe(range);
        expect(rangeStatOf(selectionStatsForEntity(state, addUnit(state, kind as Entity['kind'], 1), 1))).toBe(String(range));
        expect(tooltipRangeOf(unitRulesFor(state, 1, kind as UnitKind))).toBe(String(range));
      }
    }
    // Yeomen adds another +1 on top of both age steps, and +2 pierce to towers.
    const state = atAge(rules, 42, 2);
    const castle = addCompletedBuilding(state, 1, 'castle');
    researchNow(state, 1, castle, 'yeomen');
    for (const [kind, range] of [['archer', 6], ['crossbowman', 7], ['longbowman', 7], ['elite-longbowman', 8]] as const) {
      expect(unitRulesFor(state, 1, kind).range).toBe(range);
      expect(rangeStatOf(selectionStatsForEntity(state, addUnit(state, kind, 1), 1))).toBe(String(range));
    }
    const tower = addCompletedBuilding(state, 1, 'watch-tower');
    expect(attackStatOf(selectionStatsForEntity(state, tower, 1), 'Attack')).toBe('7'); // 5 + Yeomen 2
  });

  it('shows the same progression on the owned node shape, and none of it in the fallback', () => {
    const rules = britonsProfileRules();
    const state = atAge(rules, 42, 2);
    for (const [kind, range] of [['archer', 5], ['crossbowman', 6], ['longbowman', 6], ['elite-longbowman', 7]] as const) {
      expect(unitRulesFor(state, 1, kind).range).toBe(range);
      expect(rangeStatOf(selectionStatsForEntity(state, addUnit(state, kind, 1), 1))).toBe(String(range));
    }
    // Yeomen on the synthetic shape too.
    const castle = addCompletedBuilding(state, 1, 'castle');
    researchNow(state, 1, castle, 'yeomen');
    expect(unitRulesFor(state, 1, 'crossbowman').range).toBe(7);
    const tower = addCompletedBuilding(state, 1, 'watch-tower');
    expect(attackStatOf(selectionStatsForEntity(state, tower, 1), 'Attack')).toBe('7'); // 5 + Yeomen 2

    // The fallback keeps its DAT bases at every age — no invented bonus.
    for (const age of [1, 2, 3]) {
      const open = atAge(structuredClone(FALLBACK_RULES), 42, age, 'open');
      for (const [kind, base] of [['archer', 4], ['crossbowman', 5], ['longbowman', 5], ['elite-longbowman', 6]] as const) {
        expect(unitRulesFor(open, 1, kind).range).toBe(base);
        expect(rangeStatOf(selectionStatsForEntity(open, addUnit(open, kind, 1), 1))).toBe(String(base));
      }
    }
    expect(FALLBACK_RULES.civilizationBonuses).toBeUndefined();
  });
});

describe('Britons HUD: Warwolf research tooltip at the Castle', () => {
  it.skipIf(!ownedManifestPath)('offers Warwolf at its DAT price and cell from Imperial Age in the real rules', () => {
    const rules = rulesFromManifest(JSON.parse(readFileSync(ownedManifestPath!, 'utf8')) as ContentManifest);
    // Not offered before Imperial Age.
    const castleState = atAge(rules, 42, 2);
    const earlyCastle = addCompletedBuilding(castleState, 1, 'castle');
    expect(evaluateResearchCommand(castleState, 1, [earlyCastle], 'warwolf')).toMatchObject({
      visible: false, status: 'unmet', cost: cost(0, 800, 400),
    });
    // Offered at Imperial Age, in its DAT cell (button 8) at 800 wood, 400 gold.
    const state = atAge(rules, 42, 3);
    fund(state, 1);
    const castle = addCompletedBuilding(state, 1, 'castle');
    expect(evaluateResearchCommand(state, 1, [castle], 'warwolf'))
      .toMatchObject({ visible: true, canResearch: true, isNextAge: false, cost: cost(0, 800, 400) });
    const descriptor = researchCommandsForSelection(state, 1, [castle]).find(d => d.id === 'research-warwolf')!;
    expect(descriptor.slot).toBe(8);
    expect(gridKey(8)).toBe('d');
    expect(descriptor.label).toBe('Research Warwolf (800 wood, 400 gold)');
    expect(descriptor.tooltip).toMatchObject({
      title: 'Research Warwolf',
      costs: [
        { resource: 'wood', amount: 800, available: 20000, short: false },
        { resource: 'gold', amount: 400, available: 20000, short: false },
      ],
    });
    // Short resources quote the unpaid remainder of the DAT price.
    playerFor(state, 1).wood = 200;
    playerFor(state, 1).gold = 100;
    expect(evaluateResearchCommand(state, 1, [castle], 'warwolf').statusLines)
      .toEqual(['Need 600 more wood (200/800), 300 more gold (100/400)']);
    // After completion the button is gone and the unpacked trebuchet carries
    // Warwolf's blast radius and accuracy through the researched rules.
    playerFor(state, 1).wood = 20000;
    playerFor(state, 1).gold = 20000;
    researchNow(state, 1, castle, 'warwolf');
    expect(evaluateResearchCommand(state, 1, [castle], 'warwolf').visible).toBe(false);
    const trebuchet = unitRulesFor(state, 1, 'trebuchet');
    expect(trebuchet.unpacked?.blastRadius).toBe(0.5);
    expect(trebuchet.unpacked?.accuracyPercent).toBe(100);
    // The deployed and deployed-set-up forms' panels still render
    // (Warwolf changes no stat the panel shows).
    expect(rangeStatOf(selectionStatsForEntity(state, addUnit(state, 'trebuchet', 1), 1))).toBe('16');
    expect(attackStatOf(selectionStatsForEntity(state, addUnit(state, 'trebuchet', 1, true), 1), 'Attack')).toBe('200');
  });

  it('offers Warwolf identically on the owned node shape and never in the fallback', () => {
    const rules = britonsProfileRules();
    const castleState = atAge(rules, 42, 2);
    const earlyCastle = addCompletedBuilding(castleState, 1, 'castle');
    expect(evaluateResearchCommand(castleState, 1, [earlyCastle], 'warwolf').visible).toBe(false);
    const state = atAge(rules, 42, 3);
    fund(state, 1);
    const castle = addCompletedBuilding(state, 1, 'castle');
    expect(evaluateResearchCommand(state, 1, [castle], 'warwolf'))
      .toMatchObject({ visible: true, canResearch: true, cost: cost(0, 800, 400) });
    expect(researchCommandsForSelection(state, 1, [castle]).find(d => d.id === 'research-warwolf')?.slot).toBe(8);
    researchNow(state, 1, castle, 'warwolf');
    const trebuchet = unitRulesFor(state, 1, 'trebuchet');
    expect(trebuchet.unpacked?.blastRadius).toBe(0.5);
    expect(trebuchet.unpacked?.accuracyPercent).toBe(100);

    // The open fallback has neither Warwolf nor Yeomen and invents nothing.
    const open = atAge(structuredClone(FALLBACK_RULES), 42, 3, 'open');
    const openCastle = addCompletedBuilding(open, 1, 'castle');
    expect(evaluateResearchCommand(open, 1, [openCastle], 'warwolf').status).toBe('unavailable');
    expect(evaluateResearchCommand(open, 1, [openCastle], 'yeomen').status).toBe('unavailable');
    expect(researchCommandsForSelection(open, 1, [openCastle]).map(d => d.id))
      .not.toContain('research-warwolf');
  });
});

describe('Britons HUD: tooltips render through textContent with zero innerHTML', () => {
  /** DOM stub for the tooltip path only. Assigning innerHTML throws, so any
   * HTML-string rendering in the audited Britons path fails loudly. */
  class TooltipDomNode extends EventTarget {
    id = '';
    className = '';
    private text = '';
    hidden = false;
    dataset: Record<string, string | undefined> = {};
    attributes: Record<string, string> = {};
    style: Record<string, string> = {};
    children: TooltipDomNode[] = [];
    parentElement: TooltipDomNode | null = null;
    rect = { left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 };
    classList = {
      add: (...names: string[]) => {
        const set = new Set(this.className.split(/\s+/).filter(Boolean));
        for (const name of names) set.add(name);
        this.className = [...set].join(' ');
      },
      contains: (name: string) => this.className.split(/\s+/).includes(name),
    };

    constructor(readonly tagName: string) { super(); }

    /** The audited path must never render through HTML strings. */
    set innerHTML(_value: string) {
      throw new Error('CommandTooltip rendered through innerHTML');
    }

    get textContent(): string {
      return this.children.length ? this.children.map(child => child.textContent).join('') : this.text;
    }

    set textContent(value: string) {
      this.text = value;
      this.children = [];
    }

    get childElementCount(): number { return this.children.length; }

    append(...nodes: TooltipDomNode[]): void {
      for (const node of nodes) {
        node.parentElement = this;
        this.children.push(node);
      }
    }

    replaceChildren(...nodes: TooltipDomNode[]): void {
      this.children = [];
      this.append(...nodes);
    }

    setAttribute(name: string, value: string): void {
      this.attributes[name] = value;
    }

    getAttribute(name: string): string | null {
      return Object.hasOwn(this.attributes, name) ? this.attributes[name] : null;
    }

    getBoundingClientRect() {
      return {
        left: this.rect.left, top: this.rect.top, width: this.rect.width, height: this.rect.height,
        right: this.rect.left + this.rect.width, bottom: this.rect.top + this.rect.height,
      };
    }

    matches(selector: string): boolean {
      if (selector.startsWith('.')) return this.classList.contains(selector.slice(1));
      return this.tagName.toLowerCase() === selector.toLowerCase();
    }

    all(): TooltipDomNode[] {
      return [this, ...this.children.flatMap(child => child.all())];
    }

    querySelector(selector: string): TooltipDomNode | null {
      return this.all().slice(1).find(node => node.matches(selector)) ?? null;
    }

    querySelectorAll(selector: string): TooltipDomNode[] {
      return this.all().slice(1).filter(node => node.matches(selector));
    }
  }

  function stubDom(): void {
    vi.stubGlobal('document', { createElement: (tag: string) => new TooltipDomNode(tag) });
    vi.stubGlobal('innerWidth', 1280);
    vi.stubGlobal('innerHeight', 800);
    vi.stubGlobal('addEventListener', () => {});
    vi.stubGlobal('removeEventListener', () => {});
  }

  function mount(): { element: TooltipDomNode; tooltip: CommandTooltip } {
    const panel = new TooltipDomNode('div');
    panel.rect = { left: 0, top: 590, width: 330, height: 210, right: 330, bottom: 800 };
    const grid = new TooltipDomNode('div');
    panel.append(grid);
    const element = new TooltipDomNode('div');
    element.rect = { left: 0, top: 0, width: 380, height: 160, right: 380, bottom: 160 };
    const tooltip = new CommandTooltip(
      element as unknown as HTMLElement,
      panel as unknown as HTMLElement,
      grid as unknown as HTMLElement,
      { resourceIcon: () => undefined, statIcon: () => undefined },
      () => false,
    );
    return { element, tooltip };
  }

  it('renders the discounted Town Center cost chips and stats as plain text nodes', () => {
    stubDom();
    const { element, tooltip } = mount();
    const state = atAge(britonsProfileRules(), 42, 2);
    const tcCost = buildingRulesFor(state, 1, 'town-center').cost;
    const item: CommandTooltipItem = {
      id: 'build-town-center',
      label: `Build Town Center (${costLabel(tcCost)})`,
      enabled: true,
      tooltip: {
        title: 'Build Town Center',
        costs: costEntriesFor(tcCost, playerFor(state, 1)),
        stats: [
          { kind: 'hp', label: 'HP', value: '2400' },
          { kind: 'range', label: 'Range', value: '6' },
        ],
      },
    };
    tooltip.sync([item]);
    tooltip.showFor('build-town-center');
    expect(element.hidden).toBe(false);
    expect(element.querySelector('.command-tooltip-title')!.textContent).toBe('Build Town Center');
    expect(element.querySelectorAll('.command-tooltip-cost').map(c => c.getAttribute('aria-label')))
      .toEqual(['138 wood', '100 stone']);
    expect(element.querySelectorAll('.command-tooltip-stat').map(s => s.textContent)).toEqual(['HP 2400', 'Range 6']);
    // Every rendered text node is plain: no '<' survives, and innerHTML was
    // never assigned (the stub's setter throws on any attempt).
    for (const node of element.all()) {
      expect(node.textContent).not.toContain('<');
    }
  });

  it('renders the Warwolf research tooltip, including locked shortfall lines, as plain text', () => {
    stubDom();
    const { element, tooltip } = mount();
    const state = atAge(britonsProfileRules(), 42, 3);
    const castle = addCompletedBuilding(state, 1, 'castle');
    playerFor(state, 1).wood = 200;
    playerFor(state, 1).gold = 100;
    const descriptor = researchCommandsForSelection(state, 1, [castle]).find(d => d.id === 'research-warwolf')!;
    expect(descriptor.enabled).toBe(false);
    tooltip.sync([descriptor]);
    tooltip.showFor('research-warwolf');
    expect(element.querySelector('.command-tooltip-title')!.textContent).toBe('Research Warwolf');
    expect(element.querySelectorAll('.command-tooltip-cost').map(c => c.getAttribute('aria-label')))
      .toEqual(['800 wood', '400 gold']);
    expect(element.querySelector('.command-tooltip-status')!.textContent)
      .toBe('Need 600 more wood (200/800), 300 more gold (100/400)');
    for (const node of element.all()) {
      expect(node.textContent).not.toContain('<');
    }
  });

  it('strips AoE2 help markup in the no-icon fallback without emitting any HTML', () => {
    stubDom();
    const { element, tooltip } = mount();
    const item: CommandTooltipItem = {
      id: 'train-longbowman',
      label: 'Train Longbowman',
      enabled: true,
      help: 'The <b>Longbowman</b> outranges other archers.\\n<i>Upgrades: range (Blacksmith).</i>',
    };
    tooltip.sync([item]);
    tooltip.showFor('train-longbowman');
    expect(element.querySelector('.command-tooltip-title')!.textContent).toBe('Train Longbowman');
    expect(element.querySelector('.command-tooltip-body')!.textContent).toBe('The Longbowman outranges other archers.');
    expect(element.querySelector('.command-tooltip-upgrades')!.textContent).toBe('Upgrades: range (Blacksmith).');
    for (const node of element.all()) {
      expect(node.textContent).not.toContain('<');
    }
  });
});
