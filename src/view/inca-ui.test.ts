/**
 * Inca HUD presentation audit (#199 view seam).
 *
 * The Inca civilisation's visible numbers are DAT-derived twice over: the
 * importer turns the civ-bonus techs (158 Town Center stone, 495 housing,
 * 519 building stone) into per-civilisation rules, and the HUD renders those
 * rules through `costEntriesFor`/`costLabel` and the structured tooltip. These
 * tests hold that seam for the Inca-specific entries -- the -15% stone
 * discount, the ten-population House and Settlement, the Kamayuk/Slinger
 * roster and the Andean Sling and Fabric Shields upgrades -- against the
 * owned import when it is present, and against the open fallback everywhere.
 *
 * `src/main.ts` is a browser entry whose import boots the whole view, so its
 * wiring is asserted against its source, as command-help.test.ts does.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { FALLBACK_RULES, rulesFromManifest, type ContentManifest } from '../sim/data';
import { activateAutomaticTechnologies, createGame, trainableUnitsAt } from '../sim/game';
import { buildingRulesFor, unitRulesFor } from '../sim/rules';
import type { BuildingKind, Entity, GameState, PlayerId } from '../sim/types';
import { buildMenu, pageOf } from './build-menu';
import {
  costEntriesFor,
  describeBuildingPrerequisites,
  evaluateBuildCommand,
  parseHelpMarkup,
  researchCommandsForSelection,
  unitHelpStats,
} from './command-help';
import { costLabel, displayName } from './names';
import { playerFor } from '../sim/army-teams';

const ownedManifestPaths = [
  'public/imported/aoe2/manifest.json',
  '/home/gszep/Documents/repos/age-of-empires/public/imported/aoe2/manifest.json',
];
const ownedManifestPath = ownedManifestPaths.find(p => existsSync(p));

const SIDES = { 1: 'incas', 2: 'britons' } as const;

/** The owned strings the view's `ImportedEntity` carries; the sim's manifest
 * type does not model entity text, so the audit reads it through this shape. */
type EntityText = { text?: { name?: string; create?: string; help?: string } };

function addCompletedBuilding(state: GameState, owner: PlayerId, kind: BuildingKind, x = 60, y = 60): Entity {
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

describe.skipIf(!ownedManifestPath)('Inca HUD presentation with the owned import (#199)', () => {
  let imported: ReturnType<typeof rulesFromManifest>;
  let base: GameState;
  let incaText: Record<string, EntityText>;

  beforeAll(() => {
    const manifest = JSON.parse(readFileSync(ownedManifestPath!, 'utf8')) as ContentManifest;
    imported = rulesFromManifest(manifest);
    base = createGame(499, imported, SIDES);
    incaText = manifest.civilizations!.incas.entities as unknown as Record<string, EntityText>;
  });

  it('shows the DAT-derived -15% stone discount on the villager build menu', () => {
    // Inca nodes: 519 discounts every building's stone (the TC forms
    // reciprocally excluded) and 158 discounts the Town Center once a
    // completed TC stands; the reference table is 100->85, 125->106,
    // 650->553, 5->4, 30->26.
    expect(playerFor(base, 1).researched).toContain('automatic-519');
    expect(playerFor(base, 1).researched).toContain('automatic-158');

    const expectedInca: Array<[BuildingKind, string]> = [
      ['town-center', '275 wood, 85 stone'],
      ['watch-tower', '35 wood, 106 stone'],
      ['castle', '553 stone'],
      ['stone-wall', '4 stone'],
      ['stone-gate', '26 stone'],
      ['fortified-wall', '4 stone'],
      ['fortified-gate', '26 stone'],
    ];
    for (const [kind, label] of expectedInca) {
      expect(costLabel(buildingRulesFor(base, 1, kind).cost), kind).toBe(label);
    }
    // The neighbouring civilisation pays full price for the same buildings.
    const expectedBritons: Array<[BuildingKind, string]> = [
      ['town-center', '275 wood, 100 stone'],
      ['watch-tower', '35 wood, 125 stone'],
      ['castle', '650 stone'],
      ['stone-wall', '5 stone'],
      ['stone-gate', '30 stone'],
    ];
    for (const [kind, label] of expectedBritons) {
      expect(costLabel(buildingRulesFor(base, 2, kind).cost), kind).toBe(label);
    }

    // Tooltip chips render the same live cost, wood before stone.
    playerFor(base, 1).wood = 400;
    playerFor(base, 1).stone = 200;
    expect(costEntriesFor(buildingRulesFor(base, 1, 'watch-tower').cost, playerFor(base, 1)).map(chip => ({
      resource: chip.resource, amount: chip.amount, short: chip.short,
    }))).toEqual([
      { resource: 'wood', amount: 35, short: false },
      { resource: 'stone', amount: 106, short: false },
    ]);
  });

  it('replaces the Mill with the Settlement on the economic page and routes Farm and Market through it', () => {
    const inca = imported.civilizations!.incas;
    const researched = playerFor(base, 1).researched;
    // The Inca tree disables Mill/Lumber/Mining Camps and the Stable, and the
    // Settlement takes the Mill's economic slot. Page membership is checked at
    // Castle Age, where every compared building has reached its DAT age gate.
    const economic = buildMenu(inca, 2, 'economic', researched);
    expect(economic).toContain('settlement');
    expect(economic).not.toContain('mill');
    expect(economic).not.toContain('lumber-camp');
    expect(economic).not.toContain('mining-camp');
    expect(pageOf('settlement')).toBe('economic');
    expect(buildingRulesFor(base, 1, 'settlement').buildButton).toBe(2);
    const military = buildMenu(inca, 2, 'military', researched);
    expect(military).toContain('stone-wall');
    expect(military).toContain('stone-gate');
    expect(military).toContain('castle');
    expect(military).not.toContain('stable');

    // Farm and Market prerequisites name the Settlement for the Inca and the
    // Mill for the Britons, from each side's own rules.
    expect(describeBuildingPrerequisites(base, 1, 'market')).toEqual(['Requires: Settlement (0/1)']);
    expect(describeBuildingPrerequisites(base, 1, 'farm')).toEqual(['Requires: Settlement (0/1)']);
    expect(describeBuildingPrerequisites(base, 2, 'market')).toEqual(['Requires: Mill (0/1)']);
    expect(describeBuildingPrerequisites(base, 2, 'farm')).toEqual(['Requires: Mill (0/1)']);

    // The locked build command shows the same line, with no invented shortfall.
    playerFor(base, 1).wood = 500;
    const evaluation = evaluateBuildCommand(base, 1, 'market', displayName);
    expect(evaluation.enabled).toBe(false);
    expect(evaluation.statusKind).toBe('locked');
    expect(evaluation.statusLines).toEqual(['Requires: Settlement (0/1)']);
  });

  it('shows the Inca House and Settlement supporting ten population in the tooltip', () => {
    // Tech 495 gives Inca Houses and Settlements +5 over the string's base 5.
    expect(buildingRulesFor(base, 1, 'house').popSupport).toBe(10);
    expect(buildingRulesFor(base, 1, 'settlement').popSupport).toBe(10);
    expect(buildingRulesFor(base, 2, 'house').popSupport).toBe(5);

    const house = buildingRulesFor(base, 1, 'house');
    const body = parseHelpMarkup(incaText['house']?.text?.help, 'Build House', house.cost, house.popSupport).body;
    expect(body).toContain('Provides 10 population. Your current/supportable population is shown at the top of the screen.');

    // The Settlement's population sentence shares its line with the deposit
    // and prerequisite prose, which the parser keeps as the italic block.
    const settlement = buildingRulesFor(base, 1, 'settlement');
    const settlementHelp = parseHelpMarkup(incaText['settlement']?.text?.help, 'Build Settlement', settlement.cost, settlement.popSupport);
    const sentences = [...settlementHelp.body, ...settlementHelp.upgrades].join(' ');
    expect(sentences).toContain('Provides 10 population. Build near resources to gather faster. Required for Farm, Market.');

    // Where the live value agrees with the string (Britons' House) the text
    // is untouched, and a caller without a live value keeps the owned text.
    const britonHouse = buildingRulesFor(base, 2, 'house');
    expect(parseHelpMarkup(incaText['house']?.text?.help, 'Build House', britonHouse.cost, britonHouse.popSupport).body)
      .toContain('Provides 5 population. Your current/supportable population is shown at the top of the screen.');
    expect(parseHelpMarkup(incaText['house']?.text?.help, 'Build House', house.cost).body)
      .toContain('Provides 5 population. Your current/supportable population is shown at the top of the screen.');
  });

  it('offers the Kamayuk and Slinger with the Inca food-discounted costs across ages', () => {
    const state = createGame(501, imported, SIDES);
    // Nodes 152-155 chain the military food discount by age; the display must
    // track the same cascade the simulation charges (per-effect rounding,
    // recorded in docs/ledger.md).
    const kamayuk = 'dat-unit-879' as const;
    const slinger = 'dat-unit-185' as const;
    // Per-age rows of [Kamayuk, Slinger] food: Dark, Feudal, Castle, Imperial.
    const expectedFood = new Map<PlayerId, number[][]>([
      [1, [[60, 43], [56, 40], [53, 38], [49, 35]]],
      // The Britons' roster never receives the discount: base food stands.
      [2, [[70, 50], [70, 50], [70, 50], [70, 50]]],
    ]);
    for (const [owner, ladder] of expectedFood) {
      for (const age of [0, 1, 2, 3] as const) {
        playerFor(state, owner).age = age;
        activateAutomaticTechnologies(state);
        expect(unitRulesFor(state, owner, kamayuk).cost.food, `Kamayuk food ${owner}@${age}`).toBe(ladder[age][0]);
        expect(unitRulesFor(state, owner, slinger).cost.food, `Slinger food ${owner}@${age}`).toBe(ladder[age][1]);
      }
    }
    expect(costLabel(unitRulesFor(state, 1, kamayuk).cost)).toBe('49 food, 30 gold');
    expect(costLabel(unitRulesFor(state, 1, slinger).cost)).toBe('35 food, 25 wood');
    // The Inca military page carries no Stable, so the Slinger's archery-range
    // cell and the Castle's Kamayuk cell are where the roster is met.
    expect(trainableUnitsAt(state, 1, 'castle')).toContain(kamayuk);
    expect(trainableUnitsAt(state, 1, 'archery-range')).toContain(slinger);
    expect(trainableUnitsAt(state, 2, 'castle')).not.toContain(kamayuk);
    expect(trainableUnitsAt(state, 2, 'archery-range')).not.toContain(slinger);
    // Buttons read their title from the owned per-civilisation strings.
    expect(incaText[kamayuk]?.text?.create).toBe('Create Kamayuk');
    expect(incaText[slinger]?.text?.create).toBe('Create Slinger');
  });

  it('applies Andean Sling and Fabric Shields to the displayed unit stats', () => {
    const state = createGame(503, imported, SIDES);
    playerFor(state, 1).age = 2;
    activateAutomaticTechnologies(state);
    const kamayuk = unitHelpStats(unitRulesFor(state, 1, 'dat-unit-879'));
    expect(kamayuk.find(stat => stat.kind === 'armor')?.value).toBe('1');
    expect(kamayuk.find(stat => stat.kind === 'pierceArmor')?.value).toBe('0');
    const slinger = unitRulesFor(state, 1, 'dat-unit-185');
    expect(slinger.minRange).toBe(1);
    expect(unitHelpStats(slinger).find(stat => stat.kind === 'pierceAttack')?.value).toBe('4');

    // The researched upgrades flow into the same stats the tooltip renders.
    playerFor(state, 1).researched.push('andean-sling');
    const slung = unitRulesFor(state, 1, 'dat-unit-185');
    expect(slung.minRange).toBe(0);
    expect(unitHelpStats(slung).find(stat => stat.kind === 'pierceAttack')?.value).toBe('5');
    playerFor(state, 1).researched.push('fabric-shields');
    const shielded = unitHelpStats(unitRulesFor(state, 1, 'dat-unit-879'));
    expect(shielded.find(stat => stat.kind === 'armor')?.value).toBe('2');
    expect(shielded.find(stat => stat.kind === 'pierceArmor')?.value).toBe('1');
  });

  it('research commands at the Inca Castle carry the DAT costs, slots and icons', () => {
    const state = createGame(507, imported, SIDES);
    const castle = addCompletedBuilding(state, 1, 'castle');
    playerFor(state, 1).food = 2000;
    playerFor(state, 1).gold = 2000;

    // Before Castle Age the Castle Age unique tech is hidden, not locked.
    expect(researchCommandsForSelection(state, 1, [castle], displayName).find(d => d.id === 'research-andean-sling'))
      .toBeUndefined();

    playerFor(state, 1).researched.push('feudal-age', 'castle-age');
    playerFor(state, 1).age = 2;
    activateAutomaticTechnologies(state);
    const andean = researchCommandsForSelection(state, 1, [castle], displayName).find(d => d.id === 'research-andean-sling');
    expect(andean?.label).toBe('Research Andean Sling (200 food, 300 gold)');
    expect(andean?.slot).toBe(7);
    expect(andean?.enabled).toBe(true);
    expect(andean?.iconId).toBe(33);
    expect(andean?.tooltip.costs?.map(chip => [chip.resource, chip.amount])).toEqual([['food', 200], ['gold', 300]]);
    expect(andean?.tooltip.statusLines).toBeUndefined();
    expect(andean?.tooltip.body).toContain('Skirmishers and Slingers no minimum range; Slingers +1 attack.');
    // Fabric Shields and the Elite Kamayuk upgrade are Imperial Age
    // technologies: hidden at Castle Age, not locked.
    expect(researchCommandsForSelection(state, 1, [castle], displayName).find(d => d.id === 'research-fabric-shields'))
      .toBeUndefined();
    expect(researchCommandsForSelection(state, 1, [castle], displayName).find(d => d.id === 'research-elite-kamayuk'))
      .toBeUndefined();

    playerFor(state, 1).researched.push('imperial-age');
    playerFor(state, 1).age = 3;
    activateAutomaticTechnologies(state);
    const fabric = researchCommandsForSelection(state, 1, [castle], displayName).find(d => d.id === 'research-fabric-shields');
    expect(fabric?.label).toBe('Research Fabric Shields (600 food, 600 gold)');
    expect(fabric?.slot).toBe(8);
    expect(fabric?.iconId).toBe(107);
    expect(fabric?.tooltip.costs?.map(chip => [chip.resource, chip.amount])).toEqual([['food', 600], ['gold', 600]]);
    const elite = researchCommandsForSelection(state, 1, [castle], displayName).find(d => d.id === 'research-elite-kamayuk');
    expect(elite?.label).toBe('Research Elite Kamayuk (900 food, 500 gold)');
    expect(elite?.slot).toBe(6);
  });

  it('keeps the audited presentation seam free of innerHTML', () => {
    // The Inca numbers reach the screen through CommandTooltip's
    // createElement/textContent construction and the grid's aria labels.
    // These are the files that seam runs through; hud.ts's pre-existing
    // static scaffold and selection panel are separate, older markup.
    for (const file of [
      'src/view/command-help.ts',
      'src/view/command-grid.ts',
      'src/view/names.ts',
      'src/view/build-menu.ts',
      'src/main.ts',
    ]) {
      const source = readFileSync(join(import.meta.dirname, '../..', file), 'utf8');
      expect(source, file).not.toMatch(/\binnerHTML\b|\bouterHTML\b|\binsertAdjacentHTML\b/);
    }
  });

  it('wires the displayed Inca costs through the same live rules the simulation charges', () => {
    // Spend and display both resolve `buildingRulesFor`/`unitRulesFor`, so a
    // bonus can never show one price and charge another. Pin that wiring
    // because src/main.ts cannot be imported here.
    const mainSource = readFileSync(join(import.meta.dirname, '../main.ts'), 'utf8');
    expect(mainSource).toContain('const building = buildingRulesFor(game, localPlayer, kind);');
    expect(mainSource).toContain('label: `${title} (${costLabel(building.cost)})`,');
    expect(mainSource).toContain('costs: costEntriesFor(building.cost, player),');
    expect(mainSource).toContain('const unitRules = unitRulesFor(game, localPlayer, kind);');
    expect(mainSource).toContain('label: `${title} (${costLabel(unitRules.cost)})`,');
    expect(mainSource).toContain('costs: costEntriesFor(unitRules.cost, player),');
    // The tooltip body substitutes the live population support (#199 Inca
    // housing), which is what keeps the owned "Provides 5 population."
    // string honest for the ten-population House and Settlement.
    expect(mainSource)
      .toContain('parseHelpMarkup(importedEntity(kind)?.text?.help, title, building.cost, building.popSupport)');
    expect(mainSource).toContain('for (const descriptor of researchCommandsForSelection(game, localPlayer, selection, displayName)) {');
  });
});

describe('Inca HUD presentation under the open fallback', () => {
  it('keeps Inca content out of the fallback build menu and costs undiscounted', () => {
    expect(FALLBACK_RULES.buildings.settlement.buildable).toBe(false);
    expect(buildMenu(FALLBACK_RULES, 3, 'economic')).not.toContain('settlement');
    expect(buildMenu(FALLBACK_RULES, 3, 'economic')).toContain('mill');
    expect(buildMenu(FALLBACK_RULES, 3, 'military')).toContain('stable');

    const state = createGame(499, FALLBACK_RULES);
    const expected: Array<[BuildingKind, string]> = [
      ['town-center', '275 wood, 100 stone'],
      ['watch-tower', '25 wood, 125 stone'],
      ['castle', '650 stone'],
      ['house', '25 wood'],
    ];
    for (const [kind, label] of expected) {
      expect(costLabel(buildingRulesFor(state, 1, kind).cost), kind).toBe(label);
    }
    expect(buildingRulesFor(state, 1, 'house').popSupport).toBe(5);
    // Without the owned strings the slug spells itself; the Settlement is a
    // placeholder the menu never offers. The bundle's dat-unit naming table
    // curates the selected civilisations' uniques (Kamayuk) while uncurated
    // slugs still spell themselves.
    expect(displayName('settlement')).toBe('Settlement');
    expect(displayName('dat-unit-879')).toBe('Kamayuk');
    expect(displayName('dat-unit-83')).toBe('Dat Unit 83');
  });

  it('substitutes population support only when a live value is supplied', () => {
    const help = 'Build <b>House<b> (<cost>)\\nProvides 5 population. More text.';
    // No live value: the owned text stands.
    expect(parseHelpMarkup(help, 'Build House', { food: 0, wood: 25, gold: 0, stone: 0 }).body)
      .toEqual(['Provides 5 population. More text.']);
    // A live value that agrees changes nothing observable.
    expect(parseHelpMarkup(help, 'Build House', { food: 0, wood: 25, gold: 0, stone: 0 }, 5).body)
      .toEqual(['Provides 5 population. More text.']);
    // A civilisation bonus raises it, in both the body and the italic block.
    const shared = 'Used to deposit resources. Provides 5 population.<i><GREY> note';
    const raised = parseHelpMarkup(shared, 'Build Settlement', { food: 0, wood: 125, gold: 0, stone: 0 }, 10);
    expect([...raised.body, ...raised.upgrades].join(' ')).toContain('Provides 10 population.');
    expect([...raised.body, ...raised.upgrades].join(' ')).not.toContain('Provides 5 population.');
    // Markup is still stripped, never interpreted: the sentence stays text.
    const hostile = 'Provides 5 population.<script>alert(1)</script>';
    expect(parseHelpMarkup(hostile, 'Build House', undefined, 10).body).toEqual(['Provides 10 population.<script>alert(1)</script>']);
  });
});
