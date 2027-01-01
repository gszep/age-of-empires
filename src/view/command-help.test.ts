import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { activateAutomaticTechnologies, applyCommand, createGame } from '../sim/game';
import { FALLBACK_RULES, rulesFromManifest, type ContentManifest, type Cost, type GameRules } from '../sim/data';
import { buildingRulesFor, unitRulesFor } from '../sim/rules';
import type { BuildingKind, Entity, GameState, PlayerId } from '../sim/types';
import {
  CommandTooltip,
  buildingHelpStats,
  clampTooltipPosition,
  costEntriesFor,
  describeBuildingPrerequisites,
  describeTechnologyPrerequisites,
  evaluateBuildCommand,
  evaluateResearchCommand,
  formatCommandAriaLabel,
  formatHelpStatValue,
  matchEnabledCommandHotkey,
  parseHelpMarkup,
  researchCommandsForSelection,
  resourceShortfallLines,
  unitHelpStats,
  type CommandHelp,
  type CommandTooltipItem,
} from './command-help';
import { displayName } from './names';
import { placeCommands } from './command-grid';
import type { ImportedEntity, UiAssets } from './assets';
import { Hud, type CommandButton } from './hud';
import { playerFor } from '../sim/army-teams';

const cost = (food = 0, wood = 0, gold = 0, stone = 0): Cost => ({ food, wood, gold, stone });

function findOwned(state: GameState, owner: PlayerId, kind: Entity['kind']): Entity {
  const entity = state.entities.find(e => !e.dead && e.owner === owner && e.kind === kind);
  if (!entity) throw new Error(`missing ${kind} for player ${owner}`);
  return entity;
}

function addCompletedBuilding(state: GameState, owner: PlayerId, kind: BuildingKind, x = 20, y = 20): Entity {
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

/**
 * Synthetic imported-style ruleset mirroring the real DAT age prerequisite
 * node graph (nodes 104/659/120, 101/660/135, 102/661/142/359/266, 638, 1357)
 * so CI and open-content runs verify the exact graph behavior without owned files.
 */
function importedStyleRules(options: { incaStyle?: boolean } = {}): GameRules {
  const rules = structuredClone(FALLBACK_RULES);
  rules.origin = 'imported';
  // Give key buildings distinct DAT ids for civHas filtering.
  const buildingIds: Partial<Record<BuildingKind, number>> = {
    mill: 68,
    'lumber-camp': 562,
    'mining-camp': 584,
    dock: 45,
    barracks: 12,
    'archery-range': 87,
    stable: 101,
    blacksmith: 103,
    market: 84,
    university: 209,
    'siege-workshop': 49,
    monastery: 104,
    castle: 82,
    house: 70,
    'town-center': 109,
  };
  for (const [kind, id] of Object.entries(buildingIds)) {
    rules.buildings[kind as BuildingKind].datId = id;
  }
  Object.defineProperty(rules.buildings, 'settlement', {
    enumerable: true,
    configurable: true,
    writable: true,
    value: {
      ...structuredClone(rules.buildings.mill),
      datId: 2556,
      buildable: true,
    },
  });
  rules.civilization.unavailable.buildings = options.incaStyle
    ? [68, 562, 584, 101] // Incas: no Mill/Lumber/Mining/Stable; Settlement enabled
    : [2556]; // Britons: Settlement unavailable

  rules.technologies['feudal-age'] = {
    ...rules.technologies['feudal-age'],
    requiredTechs: [104, 659],
    requiredTechCount: 2,
    help: 'Advance to <b>Feudal Age<b> (<cost>; two Dark Age buildings)\\nImproves your civilization.',
  };
  rules.technologies['castle-age'] = {
    ...rules.technologies['castle-age'],
    requiredTechs: [101, 660],
    requiredTechCount: 2,
    help: 'Advance to <b>Castle Age<b> (<cost>; two Feudal Age buildings)\\nUnlocks Castle Age buildings.',
  };
  rules.technologies['imperial-age'] = {
    techId: 103,
    name: 'Imperial Age',
    cost: cost(1000, 0, 800),
    researchSeconds: 190,
    button: 11,
    researchedAt: 'town-center',
    requiresAge: 2,
    grantsAge: 3,
    requiredTechs: [102, 661],
    requiredTechCount: 2,
    effects: [],
    help: 'Advance to <b>Imperial Age<b> (<cost>; two Castle Age buildings or a Castle)\\nFinal age.',
  };
  rules.civilizationBonuses = {
    treeEffectId: 1,
    teamEffectId: 2,
    nodes: {
      101: { key: 'feudal-age', automatic: false, age: 1, requiredTechs: [104, 659], requiredTechCount: 2, effects: [] },
      102: { key: 'castle-age', automatic: false, age: 2, requiredTechs: [101, 660], requiredTechCount: 2, effects: [] },
      103: { key: 'imperial-age', automatic: false, age: 3, requiredTechs: [102, 661], requiredTechCount: 2, effects: [] },
      104: { key: 'automatic-104', automatic: true, age: 0, requiredTechs: [], requiredTechCount: 0, effects: [] },
      638: { key: 'automatic-638', automatic: true, disabled: true, requiredTechs: [], requiredTechCount: 0, effects: [] },
      659: { key: 'automatic-659', automatic: true, requiredTechs: [120, 638, 1357], requiredTechCount: 1, effects: [] },
      120: { key: 'automatic-120', automatic: true, requiredTechs: [110, 258, 1221, 122, 282, 1358], requiredTechCount: 2, effects: [] },
      110: { key: 'automatic-110', automatic: true, requiredTechs: [], requiredTechCount: 1, triggeredByBuildings: ['mill'], effects: [] },
      258: { key: 'automatic-258', automatic: true, requiredTechs: [], requiredTechCount: 1, triggeredByBuildings: ['lumber-camp'], effects: [] },
      108: { key: 'automatic-108', automatic: true, requiredTechs: [], requiredTechCount: 1, triggeredByBuildings: ['dock'], effects: [] },
      1222: { key: 'automatic-1222', automatic: false, requiredTechs: [], requiredTechCount: 0, effects: [] },
      1221: { key: 'automatic-1221', automatic: true, requiredTechs: [108, 1222], requiredTechCount: 1, effects: [] },
      122: { key: 'automatic-122', automatic: true, requiredTechs: [], requiredTechCount: 1, triggeredByBuildings: ['barracks'], effects: [] },
      282: { key: 'automatic-282', automatic: true, requiredTechs: [], requiredTechCount: 1, triggeredByBuildings: ['mining-camp'], effects: [] },
      933: { key: 'automatic-933', automatic: true, requiredTechs: [], requiredTechCount: 1, effects: [] },
      1357: { key: 'automatic-1357', automatic: true, requiredTechs: [], requiredTechCount: 1, triggeredByBuildings: ['settlement'], effects: [] },
      1358: { key: 'automatic-1358', automatic: true, requiredTechs: [933, 1357], requiredTechCount: 1, effects: [] },
      660: { key: 'automatic-660', automatic: true, requiredTechs: [135, 638], requiredTechCount: 1, effects: [] },
      135: { key: 'automatic-135', automatic: true, requiredTechs: [132, 106, 130, 1218, 128, 1141], requiredTechCount: 2, effects: [] },
      132: { key: 'automatic-132', automatic: true, requiredTechs: [], requiredTechCount: 1, triggeredByBuildings: ['archery-range'], effects: [] },
      106: { key: 'automatic-106', automatic: true, requiredTechs: [], requiredTechCount: 1, triggeredByBuildings: ['blacksmith'], effects: [] },
      130: { key: 'automatic-130', automatic: true, requiredTechs: [], requiredTechCount: 1, triggeredByBuildings: ['stable'], effects: [] },
      295: { key: 'automatic-295', automatic: true, disabled: true, requiredTechs: [138], requiredTechCount: 1, effects: [] },
      1218: { key: 'automatic-1218', automatic: true, requiredTechs: [295], requiredTechCount: 1, effects: [] },
      128: { key: 'automatic-128', automatic: true, requiredTechs: [], requiredTechCount: 1, triggeredByBuildings: ['market'], effects: [] },
      1141: { key: 'automatic-1141', automatic: false, requiredTechs: [], requiredTechCount: 0, effects: [] },
      661: { key: 'automatic-661', automatic: true, requiredTechs: [142, 638], requiredTechCount: 1, effects: [] },
      142: { key: 'automatic-142', automatic: true, requiredTechs: [359, 266, 292], requiredTechCount: 1, effects: [] },
      359: { key: 'automatic-359', automatic: true, requiredTechs: [138, 107, 146, 266], requiredTechCount: 2, effects: [] },
      138: { key: 'automatic-138', automatic: true, requiredTechs: [], requiredTechCount: 1, triggeredByBuildings: ['siege-workshop'], effects: [] },
      107: { key: 'automatic-107', automatic: true, requiredTechs: [], requiredTechCount: 1, triggeredByBuildings: ['monastery'], effects: [] },
      146: { key: 'automatic-146', automatic: true, requiredTechs: [], requiredTechCount: 1, triggeredByBuildings: ['university'], effects: [] },
      266: { key: 'automatic-266', automatic: true, requiredTechs: [], requiredTechCount: 1, triggeredByBuildings: ['castle'], effects: [] },
      292: { key: 'automatic-292', automatic: true, requiredTechs: [], requiredTechCount: 1, effects: [] },
    },
  };
  return rules;
}

describe('next-age visibility, prerequisites, and research gating (#392)', () => {
  it('shows only the immediate next age under fallback rules without inventing building requirements', () => {
    const state = createGame(392, FALLBACK_RULES);
    const tc = findOwned(state, 1, 'town-center');
    playerFor(state, 1).food = 200;
    playerFor(state, 1).gold = 50;

    const dark = researchCommandsForSelection(state, 1, [tc]);
    const feudal = dark.find(d => d.id === 'research-feudal-age');
    expect(feudal).toBeDefined();
    expect(dark.find(d => d.id === 'research-castle-age')).toBeUndefined();
    expect(feudal!.slot).toBe(11);
    expect(feudal!.enabled).toBe(false);
    expect(feudal!.statusKind).toBe('locked');
    expect(feudal!.tooltip.title).toBe('Advance to Feudal Age');
    expect(feudal!.tooltip.costs).toEqual([{ resource: 'food', amount: 500, available: 200, short: true }]);
    // Fallback rules have no building prerequisites — never fabricate them.
    expect(feudal!.tooltip.statusLines).toEqual(['Need 300 more food (200/500)']);
    expect(feudal!.tooltip.statusLines!.join(' ')).not.toMatch(/building/i);

    // Meeting food enables Feudal Age immediately in fallback rules.
    playerFor(state, 1).food = 500;
    const ready = researchCommandsForSelection(state, 1, [tc]).find(d => d.id === 'research-feudal-age')!;
    expect(ready.enabled).toBe(true);
    expect(ready.statusKind).toBeUndefined();
    expect(ready.tooltip.statusLines).toBeUndefined();

    // Advance to Feudal Age: Feudal disappears, Castle Age appears in slot 11.
    playerFor(state, 1).age = 1;
    playerFor(state, 1).researched.push('feudal-age');
    playerFor(state, 1).food = 300;
    playerFor(state, 1).gold = 50;
    const feudalCommands = researchCommandsForSelection(state, 1, [tc]);
    expect(feudalCommands.find(d => d.id === 'research-feudal-age')).toBeUndefined();
    const castle = feudalCommands.find(d => d.id === 'research-castle-age')!;
    expect(castle).toBeDefined();
    expect(castle.slot).toBe(11);
    expect(castle.enabled).toBe(false);
    expect(castle.tooltip.statusLines).toEqual(['Need 500 more food (300/800), 150 more gold (50/200)']);

    // Fallback rules cap at Castle Age: no Imperial Age button at max age.
    playerFor(state, 1).age = 2;
    playerFor(state, 1).researched.push('castle-age');
    const maxAgeCommands = researchCommandsForSelection(state, 1, [tc]);
    expect(maxAgeCommands.some(d => d.id.endsWith('-age'))).toBe(false);
  });

  it('keeps the next age visible and disabled while researching, queued, or blocked by a busy legacy TC', () => {
    const state = createGame(392, FALLBACK_RULES);
    const tc = findOwned(state, 1, 'town-center');
    playerFor(state, 1).food = 1000;
    playerFor(state, 1).gold = 200;

    // Queue Feudal Age behind Loom.
    expect(applyCommand(state, { kind: 'research', player: 1, buildingId: tc.id, tech: 'loom' }).ok).toBe(true);
    expect(applyCommand(state, { kind: 'research', player: 1, buildingId: tc.id, tech: 'feudal-age' }).ok).toBe(true);

    const queuedCommands = researchCommandsForSelection(state, 1, [tc]);
    expect(queuedCommands.find(d => d.id === 'research-loom')).toBeUndefined();
    const queuedAge = queuedCommands.find(d => d.id === 'research-feudal-age')!;
    expect(queuedAge).toBeDefined();
    expect(queuedAge.enabled).toBe(false);
    expect(queuedAge.statusKind).toBe('queued');
    expect(queuedAge.tooltip.statusTone).toBe('queued');
    expect(queuedAge.tooltip.statusLines).toEqual(['Queued for research']);
    expect(evaluateResearchCommand(state, 1, [tc], 'feudal-age').canResearch).toBe(false);

    // Cancel Loom so Feudal Age promotes to active research.
    expect(applyCommand(state, { kind: 'cancel-research', player: 1, buildingId: tc.id, index: 0 }).ok).toBe(true);
    const activeAge = researchCommandsForSelection(state, 1, [tc]).find(d => d.id === 'research-feudal-age')!;
    expect(activeAge.enabled).toBe(false);
    expect(activeAge.statusKind).toBe('researching');
    expect(activeAge.tooltip.statusTone).toBe('active');
    expect(activeAge.tooltip.statusLines?.[0]).toMatch(/^Currently researching \(\d+%\)$/);
    expect(evaluateResearchCommand(state, 1, [tc], 'feudal-age').canResearch).toBe(false);

    // Legacy match without researchQueueVersion: busy TC blocks starting Feudal Age.
    const legacy = createGame(392, FALLBACK_RULES);
    legacy.researchQueueVersion = undefined;
    const legacyTc = findOwned(legacy, 1, 'town-center');
    playerFor(legacy, 1).food = 1000;
    playerFor(legacy, 1).gold = 200;
    expect(applyCommand(legacy, { kind: 'research', player: 1, buildingId: legacyTc.id, tech: 'loom' }).ok).toBe(true);
    const busyEval = evaluateResearchCommand(legacy, 1, [legacyTc], 'feudal-age');
    expect(busyEval.visible).toBe(true);
    expect(busyEval.canResearch).toBe(false);
    expect(busyEval.status).toBe('busy');
    expect(busyEval.statusLines?.[0]).toContain('Loom');
  });

  it('never offers or permits next-age research on enemy, incomplete, dead, or unavailable Town Centers', () => {
    const state = createGame(392, FALLBACK_RULES);
    playerFor(state, 1).food = 1000;
    const enemyTc = findOwned(state, 2, 'town-center');
    expect(researchCommandsForSelection(state, 1, [enemyTc])).toEqual([]);
    expect(evaluateResearchCommand(state, 1, [enemyTc], 'feudal-age')).toMatchObject({ visible: false, canResearch: false });

    const ownTc = findOwned(state, 1, 'town-center');
    ownTc.buildProgress = 0.4;
    expect(researchCommandsForSelection(state, 1, [ownTc])).toEqual([]);
    expect(evaluateResearchCommand(state, 1, [ownTc], 'feudal-age')).toMatchObject({ visible: false, canResearch: false });

    ownTc.buildProgress = undefined;
    ownTc.dead = true;
    expect(researchCommandsForSelection(state, 1, [ownTc])).toEqual([]);
    expect(evaluateResearchCommand(state, 1, [ownTc], 'feudal-age')).toMatchObject({ visible: false, canResearch: false });

    // Unavailable in civ tech tree -> hidden and rejected.
    const lockedRules = structuredClone(FALLBACK_RULES);
    lockedRules.civilization.unavailable.technologies.push(101);
    const lockedCiv = createGame(392, lockedRules);
    const tc = findOwned(lockedCiv, 1, 'town-center');
    playerFor(lockedCiv, 1).food = 1000;
    expect(researchCommandsForSelection(lockedCiv, 1, [tc]).find(d => d.id === 'research-feudal-age')).toBeUndefined();
    expect(evaluateResearchCommand(lockedCiv, 1, [tc], 'feudal-age')).toMatchObject({ visible: false, canResearch: false });
  });

  it('derives real DAT building-node progress (Britons style) without naive Dark-building counting', () => {
    const rules = importedStyleRules({ incaStyle: false });
    const state = createGame(392, rules);
    const tc = findOwned(state, 1, 'town-center');
    playerFor(state, 1).food = 500;
    activateAutomaticTechnologies(state);

    // 0 qualifying buildings -> disabled, lists qualifying buildings (not Settlement).
    let feudal = researchCommandsForSelection(state, 1, [tc]).find(d => d.id === 'research-feudal-age')!;
    expect(feudal.enabled).toBe(false);
    expect(feudal.tooltip.statusLines?.[0]).toContain('0/2');
    expect(feudal.tooltip.statusLines?.[0]).toContain('Mill');
    expect(feudal.tooltip.statusLines?.[0]).toContain('Lumber Camp');
    expect(feudal.tooltip.statusLines?.[0]).not.toContain('Settlement');

    // Houses do NOT satisfy Dark Age building nodes (never count all Dark buildings!).
    addCompletedBuilding(state, 1, 'house', 15, 15);
    addCompletedBuilding(state, 1, 'house', 18, 15);
    activateAutomaticTechnologies(state);
    feudal = researchCommandsForSelection(state, 1, [tc]).find(d => d.id === 'research-feudal-age')!;
    expect(feudal.enabled).toBe(false);
    expect(feudal.tooltip.statusLines?.[0]).toContain('0/2');

    // Duplicate Lumber Camps only trigger node 258 once -> 1/2, still locked!
    addCompletedBuilding(state, 1, 'lumber-camp', 22, 15);
    addCompletedBuilding(state, 1, 'lumber-camp', 25, 15);
    activateAutomaticTechnologies(state);
    feudal = researchCommandsForSelection(state, 1, [tc]).find(d => d.id === 'research-feudal-age')!;
    expect(feudal.enabled).toBe(false);
    expect(feudal.tooltip.statusLines?.[0]).toContain('1/2');
    expect(feudal.tooltip.statusLines?.[0]).toContain('Lumber Camp');
    expect(feudal.tooltip.statusLines?.[0]).toContain('need 1 more');

    // Adding a Mill satisfies node 110 -> node 120 -> node 659.
    addCompletedBuilding(state, 1, 'mill', 28, 15);
    activateAutomaticTechnologies(state);
    playerFor(state, 1).food = 300;
    feudal = researchCommandsForSelection(state, 1, [tc]).find(d => d.id === 'research-feudal-age')!;
    expect(feudal.enabled).toBe(false);
    expect(feudal.tooltip.statusLines).toEqual(['Need 200 more food (300/500)']);

    playerFor(state, 1).food = 500;
    feudal = researchCommandsForSelection(state, 1, [tc]).find(d => d.id === 'research-feudal-age')!;
    expect(feudal.enabled).toBe(true);
    expect(feudal.tooltip.statusLines).toBeUndefined();

    // Castle Age -> Imperial Age: shows Castle (0/1) or 2 Castle-age buildings (0/2 -> 1/2 -> unlocked by Castle).
    playerFor(state, 1).age = 2;
    playerFor(state, 1).researched.push('feudal-age', 'castle-age');
    playerFor(state, 1).food = 1000;
    playerFor(state, 1).gold = 800;
    activateAutomaticTechnologies(state);
    let imperial = researchCommandsForSelection(state, 1, [tc]).find(d => d.id === 'research-imperial-age')!;
    expect(imperial.enabled).toBe(false);
    expect(imperial.tooltip.statusLines?.[0]).toContain('Castle (0/1)');
    expect(imperial.tooltip.statusLines?.[0]).toContain('0/2');
    expect(imperial.tooltip.statusLines?.[0]).toContain('University');

    addCompletedBuilding(state, 1, 'university', 30, 15);
    activateAutomaticTechnologies(state);
    imperial = researchCommandsForSelection(state, 1, [tc]).find(d => d.id === 'research-imperial-age')!;
    expect(imperial.enabled).toBe(false);
    expect(imperial.tooltip.statusLines?.[0]).toContain('1/2');
    expect(imperial.tooltip.statusLines?.[0]).toContain('University');

    addCompletedBuilding(state, 1, 'castle', 34, 15);
    activateAutomaticTechnologies(state);
    imperial = researchCommandsForSelection(state, 1, [tc]).find(d => d.id === 'research-imperial-age')!;
    expect(imperial.enabled).toBe(true);

    // At Imperial Age (max age): no age button offered.
    playerFor(state, 1).age = 3;
    playerFor(state, 1).researched.push('imperial-age');
    expect(researchCommandsForSelection(state, 1, [tc]).some(d => d.id.endsWith('-age'))).toBe(false);
  });

  it('derives civ-specific alternatives for Inca-style rules (Settlement shortcut and no Stable)', () => {
    const rules = importedStyleRules({ incaStyle: true });
    const state = createGame(392, rules);
    const tc = findOwned(state, 1, 'town-center');
    playerFor(state, 1).food = 500;
    activateAutomaticTechnologies(state);

    let feudal = researchCommandsForSelection(state, 1, [tc]).find(d => d.id === 'research-feudal-age')!;
    expect(feudal.enabled).toBe(false);
    const req = feudal.tooltip.statusLines?.[0] ?? '';
    expect(req).toContain('Settlement (0/1)');
    expect(req).toContain('0/2');
    expect(req).toContain('Dock');
    expect(req).toContain('Barracks');
    expect(req).not.toContain('Mill');

    // One Settlement satisfies node 1357 -> node 659 directly.
    addCompletedBuilding(state, 1, 'settlement', 22, 22);
    activateAutomaticTechnologies(state);
    feudal = researchCommandsForSelection(state, 1, [tc]).find(d => d.id === 'research-feudal-age')!;
    expect(feudal.enabled).toBe(true);

    // In Feudal Age, Castle prerequisites omit unavailable Stable.
    playerFor(state, 1).age = 1;
    playerFor(state, 1).researched.push('feudal-age');
    activateAutomaticTechnologies(state);
    const castle = researchCommandsForSelection(state, 1, [tc]).find(d => d.id === 'research-castle-age')!;
    expect(castle.enabled).toBe(false);
    expect(castle.tooltip.statusLines?.[0]).toContain('Archery Range');
    expect(castle.tooltip.statusLines?.[0]).not.toContain('Stable');
  });

  it('gates hotkey dispatch on enabled state so disabled next age cannot fire via hotkey', () => {
    const state = createGame(392, importedStyleRules());
    const tc = findOwned(state, 1, 'town-center');
    playerFor(state, 1).food = 500;
    activateAutomaticTechnologies(state);

    const buildCommands = () => researchCommandsForSelection(state, 1, [tc]).map(d => ({
      ...d,
      hotkey: d.slot === 11 ? 'z' : 'a',
    }));

    const keyZ = { key: 'z', code: 'KeyZ', ctrlKey: false, altKey: false, shiftKey: false, metaKey: false };
    expect(matchEnabledCommandHotkey(buildCommands(), keyZ)).toBeUndefined();

    // Unlock Feudal Age -> hotkey Z now matches!
    addCompletedBuilding(state, 1, 'mill', 20, 20);
    addCompletedBuilding(state, 1, 'lumber-camp', 24, 20);
    activateAutomaticTechnologies(state);
    expect(matchEnabledCommandHotkey(buildCommands(), keyZ)?.id).toBe('research-feudal-age');

    // Start researching -> hotkey Z is gated off again!
    expect(applyCommand(state, { kind: 'research', player: 1, buildingId: tc.id, tech: 'feudal-age' }).ok).toBe(true);
    expect(matchEnabledCommandHotkey(buildCommands(), keyZ)).toBeUndefined();
  });

  const ownedManifestPaths = [
    'public/imported/aoe2/manifest.json',
    '/home/gszep/Documents/repos/age-of-empires/public/imported/aoe2/manifest.json',
  ];
  const ownedManifestPath = ownedManifestPaths.find(p => existsSync(p));

  it.skipIf(!ownedManifestPath)('evaluates real imported Britons, Incas, and Byzantines age rules accurately', () => {
    const manifest = JSON.parse(readFileSync(ownedManifestPath!, 'utf8')) as ContentManifest;
    const rules = rulesFromManifest(manifest);

    // Britons Dark -> Feudal
    const britons = createGame(392, rules, { 1: 'britons', 2: 'britons' });
    const btc = findOwned(britons, 1, 'town-center');
    playerFor(britons, 1).food = 500;
    activateAutomaticTechnologies(britons);
    const bFeudal = researchCommandsForSelection(britons, 1, [btc]).find(d => d.id === 'research-feudal-age')!;
    expect(bFeudal.slot).toBe(11);
    expect(bFeudal.enabled).toBe(false);
    expect(bFeudal.tooltip.statusLines?.[0]).toContain('0/2');
    expect(bFeudal.tooltip.statusLines?.[0]).not.toContain('Settlement');

    // Incas Dark -> Feudal (Settlement available, Mill/Lumber/Mining unavailable)
    const incas = createGame(392, rules, { 1: 'incas', 2: 'britons' });
    const itc = findOwned(incas, 1, 'town-center');
    playerFor(incas, 1).food = 500;
    activateAutomaticTechnologies(incas);
    const iFeudalLocked = researchCommandsForSelection(incas, 1, [itc]).find(d => d.id === 'research-feudal-age')!;
    expect(iFeudalLocked.enabled).toBe(false);
    expect(iFeudalLocked.tooltip.statusLines?.[0]).toContain('Settlement (0/1)');
    addCompletedBuilding(incas, 1, 'settlement', 22, 22);
    activateAutomaticTechnologies(incas);
    const iFeudalReady = researchCommandsForSelection(incas, 1, [itc]).find(d => d.id === 'research-feudal-age')!;
    expect(iFeudalReady.enabled).toBe(true);

    // Byzantines Castle -> Imperial keeps real discounted cost (670 food, 536 gold)
    const byz = createGame(392, rules, { 1: 'byzantines', 2: 'britons' });
    const byzTc = findOwned(byz, 1, 'town-center');
    playerFor(byz, 1).age = 2;
    playerFor(byz, 1).researched.push('feudal-age', 'castle-age');
    playerFor(byz, 1).food = 500;
    playerFor(byz, 1).gold = 500;
    activateAutomaticTechnologies(byz);
    const byzImp = researchCommandsForSelection(byz, 1, [byzTc]).find(d => d.id === 'research-imperial-age')!;
    expect(byzImp.tooltip.costs).toEqual([
      { resource: 'food', amount: 670, available: 500, short: true },
      { resource: 'gold', amount: 536, available: 500, short: true },
    ]);
    expect(describeTechnologyPrerequisites(byz, 1, byz.rules.civilizations!.byzantines.technologies['imperial-age'])[0])
      .toContain('Castle (0/1)');
  });
});

describe('help markup parsing, live stats, and viewport clamping (#392)', () => {
  it('parses AoE2 help text into body and muted italic upgrades without repeating headings or raw stat tags', () => {
    const raw = 'Create <b>Archer<b> (<cost>)\\nAll-purpose Foot Archer. Strong vs. units at long range.'
      + '\\n<GREY><i>Upgrades: attack, range, armor (Blacksmith).<i><DEFAULT>'
      + '\\n<hp> <attack> <armor> <piercearmor> <range>';
    expect(parseHelpMarkup(raw, 'Create Archer', cost(0, 25, 45))).toEqual({
      body: ['All-purpose Foot Archer. Strong vs. units at long range.'],
      upgrades: ['Upgrades: attack, range, armor (Blacksmith).'],
    });
  });

  it('extracts real unit and building stats dynamically from current rules', () => {
    const state = createGame(392, FALLBACK_RULES);
    const archer = unitRulesFor(state, 1, 'archer');
    expect(unitHelpStats(archer)).toEqual([
      { kind: 'hp', label: 'HP', value: String(Math.round(archer.hp)) },
      { kind: 'pierceAttack', label: 'Attack', value: String(archer.attacks.find(a => a.class === 3)!.amount) },
      { kind: 'armor', label: 'Melee armor', value: String(archer.armors.find(a => a.class === 4)?.amount ?? 0) },
      { kind: 'pierceArmor', label: 'Pierce armor', value: String(archer.armors.find(a => a.class === 3)?.amount ?? 0) },
      { kind: 'range', label: 'Range', value: String(archer.range) },
    ]);

    const tower = buildingRulesFor(state, 1, 'watch-tower');
    const towerStats = buildingHelpStats(tower);
    expect(towerStats.find(s => s.kind === 'hp')?.value).toBe(String(Math.round(tower.hp)));
    expect(towerStats.find(s => s.kind === 'range')?.value).toBe(String(tower.attack!.range));
  });

  it('clamps tooltip coordinates inside both normal and cramped viewports', () => {
    // Anchored left above bottom command panel on 1280x800
    expect(clampTooltipPosition(
      { left: 0, top: 590, width: 330, height: 210 },
      { width: 380, height: 160 },
      { width: 1280, height: 800 },
    )).toEqual({ left: 10, top: 420 });

    // Clamped on a very short/narrow viewport
    expect(clampTooltipPosition(
      { left: 200, top: 80, width: 300, height: 200 },
      { width: 360, height: 180 },
      { width: 320, height: 220 },
    )).toEqual({ left: 10, top: 10 });

    // Right-edge & bottom-edge clamping + non-finite fallback guards
    expect(clampTooltipPosition(
      { left: 1050, top: 760, width: 300, height: 200 },
      { width: 380, height: 160 },
      { width: 1280, height: 800 },
    )).toEqual({ left: 890, top: 590 });
    expect(clampTooltipPosition(
      { left: Number.NaN, top: Number.NaN, width: 0, height: 0 },
      { width: Number.NaN, height: -10 },
      { width: 1280, height: 800 },
    )).toEqual({ left: 10, top: 450 });
  });

  it('eliminates float tails in stats, cost pills, and shortfall lines while preserving half-tile ranges', () => {
    expect(formatHelpStatValue(4.000000000000001)).toBe('4');
    expect(formatHelpStatValue(2.5)).toBe('2.5');
    expect(formatHelpStatValue(2.4999999999999996)).toBe('2.5');
    expect(formatHelpStatValue(-0)).toBe('0');
    expect(formatHelpStatValue(Number.NaN)).toBe('0');

    const state = createGame(392, FALLBACK_RULES);
    const floatingArcher = structuredClone(unitRulesFor(state, 1, 'archer'));
    floatingArcher.hp = 30.000000000000004;
    floatingArcher.range = 2.5;
    floatingArcher.attacks = [{ class: 3, amount: 4.000000000000001 }];
    floatingArcher.armors = [{ class: 4, amount: 0 }, { class: 3, amount: 1.0000000000000002 }];
    expect(unitHelpStats(floatingArcher)).toEqual([
      { kind: 'hp', label: 'HP', value: '30' },
      { kind: 'pierceAttack', label: 'Attack', value: '4' },
      { kind: 'armor', label: 'Melee armor', value: '0' },
      { kind: 'pierceArmor', label: 'Pierce armor', value: '1' },
      { kind: 'range', label: 'Range', value: '2.5' },
    ]);

    const floatingTower = structuredClone(buildingRulesFor(state, 1, 'watch-tower'));
    floatingTower.hp = 1750.0004999999999;
    floatingTower.attack = { ...floatingTower.attack!, range: 8.000000000000002, attacks: [{ class: 3, amount: 5.000000000000001 }] };
    const towerStats = buildingHelpStats(floatingTower);
    expect(towerStats.find(s => s.kind === 'hp')?.value).toBe('1750');
    expect(towerStats.find(s => s.kind === 'pierceAttack')?.value).toBe('5');
    expect(towerStats.find(s => s.kind === 'range')?.value).toBe('8');

    const discountedCost = cost(670.0000000000001, 0, 535.9999999999999);
    const wallet = { food: 199.99999999999997, wood: 0, gold: 536, stone: 0 };
    expect(costEntriesFor(discountedCost, wallet)).toEqual([
      { resource: 'food', amount: 670, available: 200, short: true },
      { resource: 'gold', amount: 536, available: 536, short: false },
    ]);
    expect(resourceShortfallLines(discountedCost, wallet)).toEqual([
      'Need 470 more food (200/670)',
    ]);
  });

  it('cleans owned AoE2 markup quirks (<static_cost>, click.To, duplicated Upgrades:, and parenthetical headings)', () => {
    expect(parseHelpMarkup(
      'Research <b>Treason<b> (spy on enemy Kings) (<static_cost=Gold,400>)\\nReveals enemy Kings briefly.',
      'Research Treason',
    )).toEqual({
      body: ['Reveals enemy Kings briefly.'],
      upgrades: [],
    });

    expect(parseHelpMarkup(
      'Sell 100 Food\\nThe price may change with each click.To sell lots of 500, hold SHIFT.',
      'Sell 100 Food (100: 70 gold)',
    )).toEqual({
      body: ['The price may change with each click. To sell lots of 500, hold SHIFT.'],
      upgrades: [],
    });

    expect(parseHelpMarkup(
      'Upgrade to <b>Dragon Ship<b> (<cost>)\\nFires stream of fire.\\n<GREY><i>Upgrades: Upgrades: armor, speed (University).<i><DEFAULT>',
      'Upgrade to Dragon Ship',
      cost(0, 300, 250),
    )).toEqual({
      body: ['Fires stream of fire.'],
      upgrades: ['Upgrades: armor, speed (University).'],
    });
  });
});

// Lightweight DOM stub (matching techtree.test.ts / lobby-screen.test.ts) to
// test CommandTooltip and Hud command-grid behavior without WebGPU/browser.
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
  rect = { left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 };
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

  getBoundingClientRect() {
    return {
      left: this.rect.left,
      top: this.rect.top,
      width: this.rect.width,
      height: this.rect.height,
      right: this.rect.left + this.rect.width,
      bottom: this.rect.top + this.rect.height,
    };
  }

  matches(selector: string): boolean {
    if (selector.startsWith('.')) return this.classList.contains(selector.slice(1));
    if (selector.startsWith('#')) return this.id === selector.slice(1);
    if (selector === '[data-command]') return this.dataset.command !== undefined;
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

describe('in-game CommandTooltip DOM behavior and safety (#392)', () => {
  function mountTooltip(options: { withIcons?: boolean; blocked?: () => boolean } = {}) {
    vi.stubGlobal('document', { createElement: (tag: string) => new DomNode(tag) });
    vi.stubGlobal('innerWidth', 1280);
    vi.stubGlobal('innerHeight', 800);
    const blurListeners: (() => void)[] = [];
    vi.stubGlobal('addEventListener', (type: string, fn: () => void) => {
      if (type === 'blur') blurListeners.push(fn);
    });
    vi.stubGlobal('removeEventListener', (type: string, fn: () => void) => {
      if (type === 'blur') {
        const idx = blurListeners.indexOf(fn);
        if (idx >= 0) blurListeners.splice(idx, 1);
      }
    });

    const panel = new DomNode('div');
    panel.id = 'command-panel';
    panel.rect = { left: 0, top: 590, width: 330, height: 210, right: 330, bottom: 800 };

    const grid = new DomNode('div');
    grid.id = 'command-grid';
    panel.append(grid);

    const tooltipEl = new DomNode('div');
    tooltipEl.id = 'command-tooltip';
    tooltipEl.rect = { left: 0, top: 0, width: 380, height: 150, right: 380, bottom: 150 };

    let blocked = false;
    const tooltip = new CommandTooltip(
      tooltipEl as unknown as HTMLElement,
      panel as unknown as HTMLElement,
      grid as unknown as HTMLElement,
      {
        resourceIcon: resource => options.withIcons ? `/ui/staticons/${resource}.png` : undefined,
        statIcon: kind => options.withIcons ? `/ui/staticons/${kind}.png` : undefined,
      },
      options.blocked ?? (() => blocked),
    );

    const addButton = (item: CommandTooltipItem, rect: { left: number; top: number; width: number; height: number }) => {
      const btn = new DomNode('button');
      btn.className = 'command-button';
      btn.dataset.command = item.id;
      btn.disabled = !item.enabled;
      btn.setAttribute('aria-label', formatCommandAriaLabel(item));
      btn.rect = { ...rect, right: rect.left + rect.width, bottom: rect.top + rect.height };
      grid.append(btn);
      return btn;
    };

    return {
      panel,
      grid,
      tooltipEl,
      tooltip,
      addButton,
      setBlocked: (value: boolean) => { blocked = value; },
      fireBlur: () => blurListeners.forEach(fn => fn()),
    };
  }

  it('renders visual hierarchy in order, supports disabled-button hit-testing, clamps inside viewport, and hides cleanly', () => {
    const { grid, tooltipEl, tooltip, addButton, setBlocked, fireBlur } = mountTooltip({ withIcons: true });
    const archerHelp: CommandHelp = {
      title: 'Create Archer',
      costs: costEntriesFor(cost(0, 25, 45), { food: 100, wood: 10, gold: 100, stone: 0 }),
      body: ['All-purpose Foot Archer.'],
      upgrades: ['Upgrades: attack, range (Blacksmith).'],
      stats: [
        { kind: 'hp', label: 'HP', value: '30' },
        { kind: 'pierceAttack', label: 'Attack', value: '4' },
        { kind: 'range', label: 'Range', value: '4' },
      ],
      hotkey: 'q',
    };
    const ageHelp: CommandHelp = {
      title: 'Advance to Feudal Age',
      costs: costEntriesFor(cost(500), { food: 200, wood: 200, gold: 100, stone: 200 }),
      statusTone: 'locked',
      statusLines: ['Requires: 2 qualifying buildings (0/2: Mill or Lumber Camp)', 'Need 300 more food (200/500)'],
      body: ['Improves your civilization.'],
      hotkey: 'z',
    };
    const archerItem: CommandTooltipItem = { id: 'train-archer', label: 'Create Archer (25 wood, 45 gold)', enabled: true, hotkey: 'q', tooltip: archerHelp };
    const ageItem: CommandTooltipItem = { id: 'research-feudal-age', label: 'Advance to Feudal Age (500 food)', enabled: false, hotkey: 'z', tooltip: ageHelp };

    const archerBtn = addButton(archerItem, { left: 20, top: 610, width: 40, height: 40 });
    const ageBtn = addButton(ageItem, { left: 20, top: 710, width: 40, height: 40 });
    tooltip.sync(placeCommands([{ ...archerItem, slot: 1 }, { ...ageItem, slot: 11 }]));

    // No native browser title attribute on command buttons; accessible aria-label preserved.
    expect(archerBtn.getAttribute('title')).toBeNull();
    expect(ageBtn.getAttribute('title')).toBeNull();
    expect(ageBtn.getAttribute('aria-label')).toContain('Advance to Feudal Age (500 food) (Z)');
    expect(ageBtn.getAttribute('aria-label')).toContain('Need 300 more food');

    // Hover enabled button -> renders sections in exact owner order.
    tooltip.showFor('train-archer');
    expect(tooltipEl.hidden).toBe(false);
    expect(tooltipEl.children.map(c => c.className)).toEqual([
      'command-tooltip-header',
      'command-tooltip-body',
      'command-tooltip-upgrades',
      'command-tooltip-stats',
      'command-tooltip-hotkey',
    ]);
    expect(tooltipEl.querySelector('.command-tooltip-title')!.textContent).toBe('Create Archer');
    expect(tooltipEl.querySelector('.command-tooltip-key')!.textContent).toBe('Q');
    const costChips = tooltipEl.querySelectorAll('.command-tooltip-cost');
    expect(costChips.map(c => [c.getAttribute('aria-label'), c.classList.contains('short')])).toEqual([
      ['25 wood', true],
      ['45 gold', false],
    ]);
    expect(tooltipEl.querySelector('.command-tooltip-upgrades')!.textContent).toBe('Upgrades: attack, range (Blacksmith).');
    expect(tooltipEl.querySelectorAll('.command-tooltip-stat').map(s => s.getAttribute('aria-label'))).toEqual([
      'HP: 30',
      'Attack: 4',
      'Range: 4',
    ]);
    expect(tooltipEl.querySelector('.command-tooltip-hotkey')!.textContent).toBe('Hotkey: Q');
    expect(tooltipEl.style.left).toBe('10px');
    expect(tooltipEl.style.top).toBe('430px');

    // Hover DISABLED button via grid-level pointermove (browsers suppress events on <button disabled>).
    const moveOverDisabled = Object.assign(new Event('pointermove'), { clientX: 35, clientY: 725 });
    grid.dispatchEvent(moveOverDisabled);
    expect(tooltip.activeCommandId).toBe('research-feudal-age');
    expect(tooltipEl.hidden).toBe(false);
    expect(tooltipEl.children.map(c => c.className)).toEqual([
      'command-tooltip-header',
      'command-tooltip-status tone-locked',
      'command-tooltip-body',
      'command-tooltip-hotkey',
    ]);

    // Live refresh when food updates (no stale info).
    const updatedAge: CommandTooltipItem = {
      ...ageItem,
      tooltip: { ...ageHelp, statusLines: ['Requires: 2 qualifying buildings (1/2 — built: Mill; need 1 more: Lumber Camp)'] },
    };
    tooltip.sync(placeCommands([{ ...archerItem, slot: 1 }, { ...updatedAge, slot: 11 }]));
    expect(tooltipEl.querySelector('.command-tooltip-status')!.textContent).toContain('1/2');

    // Pointer move onto empty grid area hides tooltip.
    grid.dispatchEvent(Object.assign(new Event('pointermove'), { clientX: 250, clientY: 610 }));
    expect(tooltipEl.hidden).toBe(true);

    // Show again, then pointerleave hides it.
    tooltip.showFor('research-feudal-age');
    expect(tooltipEl.hidden).toBe(false);
    grid.dispatchEvent(new Event('pointerleave'));
    expect(tooltipEl.hidden).toBe(true);

    // Show again, then context change (command disappears from grid) hides it.
    tooltip.showFor('research-feudal-age');
    tooltip.sync(placeCommands([]));
    expect(tooltipEl.hidden).toBe(true);

    // Blocked when menu/modal is open.
    tooltip.sync(placeCommands([{ ...archerItem, slot: 1 }]));
    setBlocked(true);
    tooltip.showFor('train-archer');
    expect(tooltipEl.hidden).toBe(true);

    // Window blur hides an open tooltip.
    setBlocked(false);
    tooltip.showFor('train-archer');
    expect(tooltipEl.hidden).toBe(false);
    fireBlur();
    expect(tooltipEl.hidden).toBe(true);
  });

  it('escapes untrusted strings safely via textContent with zero raw HTML injection', () => {
    const { tooltipEl, tooltip } = mountTooltip({ withIcons: false });
    const xss = '<img src=x onerror=alert(1)><script>window.pwn=1</script>';
    const item: CommandTooltipItem = {
      id: 'research-test',
      label: xss,
      enabled: false,
      hotkey: 'q',
      tooltip: {
        title: xss,
        costs: [{ resource: 'food', amount: 50, available: 0, short: true }],
        statusTone: 'locked',
        statusLines: [`Requires ${xss}`],
        body: parseHelpMarkup(`Body ${xss}\\n<i>Upgrades: ${xss}<i>`, xss).body,
        upgrades: parseHelpMarkup(`Body ${xss}\\n<i>Upgrades: ${xss}<i>`, xss).upgrades,
        hotkey: xss,
      },
    };
    tooltip.sync(placeCommands([{ ...item, slot: 1 }]));
    tooltip.showFor('research-test');

    expect(tooltipEl.hidden).toBe(false);
    // Zero injected <img> or <script> DOM elements!
    expect(tooltipEl.all().some(el => el.tagName === 'img' || el.tagName === 'script')).toBe(false);
    expect(tooltipEl.querySelector('.command-tooltip-title')!.textContent).toBe(xss);
    expect(tooltipEl.querySelector('.command-tooltip-status-line')!.textContent).toBe(`Requires ${xss}`);
    expect(tooltipEl.querySelector('.command-tooltip-paragraph')!.textContent).toBe(`Body ${xss}`);
    expect(tooltipEl.querySelector('.command-tooltip-upgrades')!.textContent).toBe(`Upgrades: ${xss}`);
    // Open fallback mode without icon URLs renders explicit resource name.
    expect(tooltipEl.querySelector('.command-tooltip-amount')!.textContent).toBe('50 food');
  });

  it('updates command buttons in place without native title and hides tooltip on selection change in Hud', () => {
    const { panel, grid, tooltipEl, tooltip } = mountTooltip({ withIcons: false });
    const fakeHud = Object.create(Hud.prototype) as Record<string, unknown>;
    Object.assign(fakeHud, {
      ui: undefined,
      commandGrid: grid,
      commandTooltip: tooltip,
      buttons: new Map<string, HTMLButtonElement>(),
      lastCommandSignature: '',
      lastCommandLayout: '',
      lastSelectionIdentity: '',
      lastQueueSignature: '',
      root: panel,
      selectionPanel: new DomNode('div'),
    });

    const lockedAge: CommandButton = {
      id: 'research-feudal-age',
      label: 'Advance to Feudal Age (500 food)',
      slot: 11,
      hotkey: 'z',
      enabled: false,
      statusKind: 'locked',
      tooltip: {
        title: 'Advance to Feudal Age',
        costs: [{ resource: 'food', amount: 500, available: 200, short: true }],
        statusTone: 'locked',
        statusLines: ['Need 300 more food (200/500)'],
        hotkey: 'z',
      },
    };
    (fakeHud as unknown as Hud).setCommands([lockedAge]);
    const ageBtn = grid.querySelector('.command-button')!;
    expect(ageBtn.disabled).toBe(true);
    expect(ageBtn.getAttribute('title')).toBeNull();
    expect(ageBtn.getAttribute('aria-label')).toBe('Advance to Feudal Age (500 food) (Z) — Need 300 more food (200/500)');
    expect(ageBtn.dataset.status).toBe('locked');

    // Hovering updates via pointerenter on the button itself.
    ageBtn.dispatchEvent(new Event('pointerenter'));
    expect(tooltipEl.hidden).toBe(false);
    expect(tooltipEl.querySelector('.command-tooltip-status')!.textContent).toBe('Need 300 more food (200/500)');

    // Resource update mutates the existing button DOM node in place and refreshes tooltip live.
    const readyAge: CommandButton = {
      ...lockedAge,
      enabled: true,
      statusKind: undefined,
      tooltip: {
        title: 'Advance to Feudal Age',
        costs: [{ resource: 'food', amount: 500, available: 500, short: false }],
        hotkey: 'z',
      },
    };
    (fakeHud as unknown as Hud).setCommands([readyAge]);
    expect(grid.querySelector('.command-button')).toBe(ageBtn);
    expect(ageBtn.disabled).toBe(false);
    expect(ageBtn.getAttribute('title')).toBeNull();
    expect(ageBtn.dataset.status).toBeUndefined();
    expect(tooltipEl.querySelector('.command-tooltip-status')).toBeNull();

    // Pointer leave on the button hides tooltip cleanly.
    ageBtn.dispatchEvent(new Event('pointerleave'));
    expect(tooltipEl.hidden).toBe(true);
  });

  it('locks dependent villager build buttons with in-game prerequisite tooltip, zero native title, and intact rulesHash (#405)', () => {
    const state = createGame(405, importedStyleRules());
    playerFor(state, 1).age = 2;
    playerFor(state, 1).wood = 100; // 75 wood short of 175-wood Archery Range / Stable / Market

    // Archery Range is locked before Barracks; Barracks itself stays enabled even when wood is short (#70).
    expect(evaluateBuildCommand(state, 1, 'barracks')).toEqual({ enabled: true });
    const lockedRange = evaluateBuildCommand(state, 1, 'archery-range');
    expect(lockedRange).toEqual({
      enabled: false,
      statusKind: 'locked',
      statusTone: 'locked',
      statusLines: [
        'Requires: Barracks (0/1)',
        'Need 75 more wood (100/175)',
      ],
    });
    expect(describeBuildingPrerequisites(state, 1, 'stable')).toEqual(['Requires: Barracks (0/1)']);
    expect(describeBuildingPrerequisites(state, 1, 'market')).toEqual(['Requires: Mill (0/1)']);
    expect(describeBuildingPrerequisites(state, 1, 'farm')).toEqual(['Requires: Mill (0/1)']);
    expect(describeBuildingPrerequisites(state, 1, 'siege-workshop')).toEqual(['Requires: Blacksmith (0/1)']);

    // Under-construction Barracks reports live percentage in tooltip status line and stays locked.
    const foundation = addCompletedBuilding(state, 1, 'barracks', 22, 22);
    foundation.buildProgress = 0.45;
    expect(describeBuildingPrerequisites(state, 1, 'archery-range')).toEqual([
      'Requires: Barracks (0/1 — under construction, 45%)',
    ]);

    // Mount real Hud command grid & CommandTooltip: verify locked button has disabled=true, zero native title,
    // hotkey refusal, and live in-game tooltip update upon Barracks completion.
    const { panel, grid, tooltipEl, tooltip } = mountTooltip({ withIcons: false });
    const fakeHud = Object.create(Hud.prototype) as Record<string, unknown>;
    Object.assign(fakeHud, {
      ui: undefined,
      commandGrid: grid,
      commandTooltip: tooltip,
      buttons: new Map<string, HTMLButtonElement>(),
      lastCommandSignature: '',
      lastCommandLayout: '',
      lastSelectionIdentity: '',
      lastQueueSignature: '',
      root: panel,
      selectionPanel: new DomNode('div'),
    });

    const buildButtonFor = (kind: BuildingKind, hotkey: string): CommandButton => {
      const building = buildingRulesFor(state, 1, kind);
      const evaluation = evaluateBuildCommand(state, 1, kind);
      return {
        id: `build-${kind}`,
        label: `Build ${kind} (${building.cost.wood} wood)`,
        slot: building.buildButton,
        hotkey,
        enabled: evaluation.enabled,
        statusKind: evaluation.statusKind,
        tooltip: {
          title: `Build ${kind}`,
          costs: costEntriesFor(building.cost, playerFor(state, 1)),
          statusTone: evaluation.statusTone,
          statusLines: evaluation.statusLines,
          stats: buildingHelpStats(building),
          hotkey,
        },
      };
    };

    const lockedButtons = [buildButtonFor('barracks', 'b'), buildButtonFor('archery-range', 'a')];
    (fakeHud as unknown as Hud).setCommands(lockedButtons);
    const rangeBtn = [...grid.querySelectorAll('.command-button')].find(el => el.dataset.command === 'build-archery-range')!;
    expect(rangeBtn.disabled).toBe(true);
    expect(rangeBtn.dataset.status).toBe('locked');
    expect(rangeBtn.getAttribute('title')).toBeNull();
    expect(matchEnabledCommandHotkey(lockedButtons, {
      key: 'a', code: 'KeyA', ctrlKey: false, altKey: false, shiftKey: false, metaKey: false,
    })).toBeUndefined();

    rangeBtn.dispatchEvent(new Event('pointerenter'));
    expect(tooltipEl.hidden).toBe(false);
    expect(tooltipEl.querySelector('.command-tooltip-status')!.textContent)
      .toContain('Requires: Barracks (0/1 — under construction, 45%)');

    // Completing Barracks unlocks Archery Range immediately in place (even with 100/175 wood, per #70).
    foundation.buildProgress = undefined;
    const unlockedButtons = [buildButtonFor('barracks', 'b'), buildButtonFor('archery-range', 'a')];
    (fakeHud as unknown as Hud).setCommands(unlockedButtons);
    expect(rangeBtn.disabled).toBe(false);
    expect(rangeBtn.dataset.status).toBeUndefined();
    expect(rangeBtn.getAttribute('title')).toBeNull();
    expect(tooltipEl.querySelector('.command-tooltip-status')).toBeNull();
    expect(matchEnabledCommandHotkey(unlockedButtons, {
      key: 'a', code: 'KeyA', ctrlKey: false, altKey: false, shiftKey: false, metaKey: false,
    })?.id).toBe('build-archery-range');

    // Inca Market names Settlement (not Mill).
    const incaState = createGame(405, importedStyleRules({ incaStyle: true }));
    playerFor(incaState, 1).age = 1;
    expect(describeBuildingPrerequisites(incaState, 1, 'market')).toEqual(['Requires: Settlement (0/1)']);

    // If local imported manifest is present, rulesFromManifest mirrors the manifest's requiresBuildings presence
    // (preserving zero extra keys when absent, and carrying DAT prerequisites when freshly imported)
    // and enforces prerequisites across both Britons and Incas.
    const manifestPath = 'public/imported/aoe2/manifest.json';
    if (existsSync(manifestPath)) {
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as ContentManifest;
      const imported = rulesFromManifest(manifest);
      expect(Object.hasOwn(imported.buildings['archery-range'], 'requiresBuildings'))
        .toBe(Object.hasOwn(manifest.entities['archery-range'], 'requiresBuildings'));
      const liveMatch = createGame(405, imported, { 1: 'britons', 2: 'incas' });
      playerFor(liveMatch, 1).age = 2;
      playerFor(liveMatch, 2).age = 2;
      expect(describeBuildingPrerequisites(liveMatch, 1, 'archery-range')).toEqual(['Requires: Barracks (0/1)']);
      expect(describeBuildingPrerequisites(liveMatch, 1, 'market')).toEqual(['Requires: Mill (0/1)']);
      expect(describeBuildingPrerequisites(liveMatch, 1, 'farm')).toEqual(['Requires: Mill (0/1)']);
      expect(describeBuildingPrerequisites(liveMatch, 2, 'market')).toEqual(['Requires: Settlement (0/1)']);
      expect(describeBuildingPrerequisites(liveMatch, 2, 'farm')).toEqual(['Requires: Settlement (0/1)']);
      expect(describeBuildingPrerequisites(liveMatch, 2, 'siege-workshop')).toEqual(['Requires: Blacksmith (0/1)']);
    }
  });

  it('wires villager build buttons and the runUiCommand refusal through the #405 evaluators in src/main.ts', () => {
    // `src/main.ts` is a browser entry whose import boots the whole view, so
    // its wiring is asserted against its source, as the shadow pass does.
    // Both call sites must go through the same tested evaluators rather than
    // a hand-built copy of their output.
    const mainSource = readFileSync(join(import.meta.dirname, '../main.ts'), 'utf8');
    // currentCommands(): every build button's enabled/status state comes from
    // evaluateBuildCommand, never a hardcoded `enabled: true`.
    expect(mainSource).toContain('const evaluation = evaluateBuildCommand(game, localPlayer, kind, displayName);');
    expect(mainSource).toContain('enabled: evaluation.enabled,');
    expect(mainSource).toContain('statusKind: evaluation.statusKind,');
    expect(mainSource).toContain('statusTone: evaluation.statusTone,');
    expect(mainSource).toContain('statusLines: evaluation.statusLines,');
    // The old shape put a hardcoded `enabled: true` right after the build
    // button's slot; the fish-trap's own `enabled: true` is a dock command
    // with no building prerequisite and stays as it was.
    expect(mainSource).not.toMatch(/slot:\s*building\.buildButton,\s*\n\s*enabled:\s*true,/);
    // runUiCommand(): a locked build command is refused with the same
    // prerequisite line the tooltip shows, before any placement begins.
    expect(mainSource)
      .toContain('const missingPrereqs = describeBuildingPrerequisites(game, localPlayer, kind, displayName);');
    expect(mainSource).toContain('if (missingPrereqs.length) { reject(missingPrereqs[0]); return; }');
  });

  it('resets stale tooltip left/top before measuring in reposition() and omits keycap badge when hotkey is absent', () => {
    const { panel, tooltipEl, tooltip, addButton } = mountTooltip({ withIcons: true });
    let measuredLeftBeforeClamp = '';
    let measuredMaxWidth = '';
    const origGetRect = tooltipEl.getBoundingClientRect.bind(tooltipEl);
    tooltipEl.getBoundingClientRect = () => {
      measuredLeftBeforeClamp = tooltipEl.style.left;
      measuredMaxWidth = tooltipEl.style.maxWidth;
      return origGetRect();
    };

    const marketSell: CommandTooltipItem = {
      id: 'exchange-sell-food',
      label: 'Sell 100 Food (100: 70 gold)',
      enabled: true,
      tooltip: {
        title: 'Sell 100 Food (100: 70 gold)',
        costs: costEntriesFor(cost(100), { food: 40, wood: 100, gold: 50, stone: 0 }),
        body: ['Click to sell 100 food for gold.'],
      },
    };
    addButton(marketSell, { left: 20, top: 610, width: 40, height: 40 });
    panel.rect = { left: 1020, top: 590, width: 250, height: 210, right: 1270, bottom: 800 };
    tooltipEl.style.left = '990px';
    tooltip.sync(placeCommands([{ ...marketSell, slot: 6 }]));
    tooltip.showFor('exchange-sell-food');

    expect(measuredLeftBeforeClamp).toBe('0px');
    expect(measuredMaxWidth).toBe('440px');
    expect(tooltipEl.style.left).toBe('890px');
    expect(tooltipEl.querySelector('.command-tooltip-key')).toBeNull();
    expect(tooltipEl.querySelector('.command-tooltip-hotkey')).toBeNull();
    const chip = tooltipEl.querySelector('.command-tooltip-cost')!;
    expect(chip.classList.contains('short')).toBe(true);
    expect(chip.getAttribute('aria-label')).toBe('100 food');
  });

  const auditManifestPaths = [
    'public/imported/aoe2/manifest.json',
    '/home/gszep/Documents/repos/age-of-empires/public/imported/aoe2/manifest.json',
  ];
  const auditManifestPath = auditManifestPaths.find(p => existsSync(p));

  it.skipIf(!auditManifestPath)('produces clean, leak-free tooltips across all Britons and Inca units, buildings, and techs', () => {
    const manifest = JSON.parse(readFileSync(auditManifestPath!, 'utf8')) as ContentManifest & {
      entities: Record<string, ImportedEntity | undefined>;
    };
    const rules = rulesFromManifest(manifest);
    const floatTailPattern = /\d+\.\d{3,}/;
    const rawIdPattern = /\b(?:dat-unit-\d+|Dat Unit \d+|tech-\d+|unit-\d+|building-\d+)\b/;

    for (const civ of ['britons', 'incas'] as const) {
      const state = createGame(410, rules, { 1: civ, 2: 'britons' });
      const civRules = state.rules.civilizations?.[civ] ?? state.rules;
      playerFor(state, 1).food = 50;
      playerFor(state, 1).wood = 50;
      playerFor(state, 1).gold = 50;
      playerFor(state, 1).stone = 50;

      for (const [unitKey, unit] of Object.entries(civRules.units)) {
        if (!unit.trainedAt) continue;
        const entityText = manifest.entities[unitKey]?.text;
        const name = displayName(unitKey, entityText?.name);
        expect(name, `${civ} unit ${unitKey} title`).not.toMatch(rawIdPattern);
        // Also verify fallback displayName(unitKey) without imported text never leaks raw dat-unit-*
        expect(displayName(unitKey), `${civ} unit ${unitKey} fallback`).not.toMatch(rawIdPattern);
        const parsed = parseHelpMarkup(entityText?.help, `Train ${name}`, unit.cost);
        const stats = unitHelpStats(unit);
        const costs = costEntriesFor(unit.cost, playerFor(state, 1));
        for (const text of [name, ...parsed.body, ...parsed.upgrades, ...stats.map(s => s.value)]) {
          expect(text, `${civ} unit ${unitKey}`).not.toMatch(floatTailPattern);
          expect(text, `${civ} unit ${unitKey}`).not.toMatch(/<[a-z_/]/i);
          expect(text, `${civ} unit ${unitKey}`).not.toContain('()');
        }
        for (const entry of costs) {
          expect(Number.isInteger(entry.amount)).toBe(true);
          expect(entry.short).toBe(playerFor(state, 1)[entry.resource] < unit.cost[entry.resource]);
        }
      }

      for (const [bKey, building] of Object.entries(civRules.buildings)) {
        if (!building.buildable) continue;
        const kind = bKey as BuildingKind;
        const entityText = manifest.entities[bKey]?.text;
        const name = displayName(bKey, entityText?.name);
        expect(name, `${civ} building ${bKey} title`).not.toMatch(rawIdPattern);
        const evalBuild = evaluateBuildCommand(state, 1, kind, k =>
          displayName(k, manifest.entities[k]?.text?.name));
        const parsed = parseHelpMarkup(entityText?.help, `Build ${name}`, building.cost);
        const stats = buildingHelpStats(building);
        for (const text of [
          name,
          ...(evalBuild.statusLines ?? []),
          ...parsed.body,
          ...parsed.upgrades,
          ...stats.map(s => s.value),
        ]) {
          expect(text, `${civ} building ${bKey}`).not.toMatch(floatTailPattern);
          expect(text, `${civ} building ${bKey}`).not.toMatch(rawIdPattern);
          expect(text, `${civ} building ${bKey}`).not.toMatch(/<[a-z_/]/i);
          expect(text, `${civ} building ${bKey}`).not.toContain('()');
        }
      }

      for (const [tKey, tech] of Object.entries(civRules.technologies)) {
        const prereqs = describeTechnologyPrerequisites(state, 1, tech, k =>
          displayName(k, manifest.entities[k]?.text?.name));
        const parsed = parseHelpMarkup(tech.help, `Research ${tech.name}`, tech.cost);
        const shortfalls = resourceShortfallLines(tech.cost, playerFor(state, 1));
        for (const text of [tech.name, ...prereqs, ...shortfalls, ...parsed.body, ...parsed.upgrades]) {
          expect(text, `${civ} tech ${tKey}`).not.toMatch(floatTailPattern);
          expect(text, `${civ} tech ${tKey}`).not.toMatch(rawIdPattern);
          expect(text, `${civ} tech ${tKey}`).not.toMatch(/<[a-z_/]/i);
          expect(text, `${civ} tech ${tKey}`).not.toContain('()');
        }
      }
    }
  });
});
