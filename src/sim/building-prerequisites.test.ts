import { describe, expect, it } from 'vitest';
import { exampleAiCommands } from './ai';
import { DEFAULT_BUILDING_PREREQUISITES, FALLBACK_RULES, type GameRules } from './data';
import {
  activateAutomaticTechnologies,
  applyCommand,
  buildingPrerequisiteClauses,
  buildingPrerequisitesMet,
  createGame,
  placementLegal,
  stepGame,
  unmetBuildingPrerequisites,
} from './game';
import { createReplayGame } from './replay';
import { observe } from './observe';
import { buildingRulesFor } from './rules';
import type { BuildingKind, Entity, GameState, PlayerId, Point } from './types';
import { techTreeModel, type TechTreeData } from '../view/techtree';
import { playerFor } from './army-teams';

function freeSpot(state: GameState, building: BuildingKind, near: Point, owner: PlayerId = 1): Point {
  for (let r = 1; r <= 24; r++) {
    for (let dy = -r; dy <= r; dy++) {
      for (let dx = -r; dx <= r; dx++) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
        const p = { x: Math.round(near.x) + dx, y: Math.round(near.y) + dy };
        if (placementLegal(state, building, p, 'x', owner).ok) return p;
      }
    }
  }
  throw new Error(`no legal spot for ${building}`);
}

function addBuilding(
  state: GameState,
  owner: PlayerId,
  kind: BuildingKind,
  options: { buildProgress?: number; position?: Point } = {},
): Entity {
  const rules = buildingRulesFor(state, owner, kind);
  const tc = state.entities.find(e => !e.dead && e.owner === owner && e.kind === 'town-center');
  const position = options.position ?? freeSpot(state, kind, tc?.position ?? { x: 16, y: 16 }, owner);
  const entity: Entity = {
    id: state.nextId++,
    kind,
    owner,
    position,
    hp: options.buildProgress !== undefined ? Math.max(1, Math.round(rules.hp * options.buildProgress)) : rules.hp,
    maxHp: rules.hp,
    radius: rules.radius,
    ...(options.buildProgress !== undefined ? { buildProgress: options.buildProgress } : {}),
    activity: 'idle',
    order: { kind: 'idle' },
  };
  state.entities.push(entity);
  return entity;
}

function importedTriggerRules(options: { inca?: boolean; khmer?: boolean } = {}): GameRules {
  const rules = structuredClone(FALLBACK_RULES);
  rules.origin = 'imported';
  rules.buildings.mill.datId = 68;
  rules.buildings.barracks.datId = 12;
  rules.buildings['archery-range'].datId = 87;
  rules.buildings.stable.datId = 101;
  rules.buildings.market.datId = 84;
  rules.buildings.blacksmith.datId = 103;
  rules.buildings['siege-workshop'].datId = 49;
  rules.buildings.settlement = {
    ...structuredClone(rules.buildings.mill),
    datId: 2556,
    buildable: !options.inca ? false : true,
  };
  if (options.inca) {
    rules.civilization.key = 'incas';
    rules.civilization.name = 'Incas';
    rules.civilization.unavailable.buildings = [68, 101];
    rules.buildings.mill.buildable = false;
    rules.buildings.stable.buildable = false;
  } else {
    rules.civilization.unavailable.buildings = [2556];
  }
  rules.civilizationBonuses = {
    treeEffectId: 1,
    teamEffectId: 2,
    nodes: {
      106: { key: 'automatic-106', automatic: true, requiredTechs: [], requiredTechCount: 1, triggeredByBuildings: ['blacksmith'], effects: [] },
      110: { key: 'automatic-110', automatic: true, requiredTechs: [], requiredTechCount: 1, triggeredByBuildings: ['mill'], effects: [] },
      122: { key: 'automatic-122', automatic: true, requiredTechs: [], requiredTechCount: 1, triggeredByBuildings: ['barracks'], effects: [] },
      1357: { key: 'automatic-1357', automatic: true, requiredTechs: [], requiredTechCount: 1, triggeredByBuildings: ['settlement'], effects: [] },
      638: { key: 'automatic-638', automatic: true, disabled: !options.khmer, requiredTechs: [], requiredTechCount: 0, effects: [] },
    },
  };
  return rules;
}

describe('building prerequisite chains (#405)', () => {
  it('defines the five DAT tier-two prerequisite chains', () => {
    expect(DEFAULT_BUILDING_PREREQUISITES).toEqual({
      'archery-range': [['barracks']],
      stable: [['barracks']],
      market: [['mill', 'settlement']],
      farm: [['mill', 'settlement']],
      'siege-workshop': [['blacksmith']],
    });
    expect(buildingPrerequisiteClauses(FALLBACK_RULES, 'house')).toEqual([]);
    expect(buildingPrerequisiteClauses(FALLBACK_RULES, 'barracks')).toEqual([]);
    expect(buildingPrerequisiteClauses(FALLBACK_RULES, 'blacksmith')).toEqual([]);
    // Zero extra enumerable properties on FALLBACK_RULES.buildings so frozen rulesHash stays intact.
    for (const building of Object.values(FALLBACK_RULES.buildings)) {
      expect(Object.hasOwn(building, 'requiresBuildings')).toBe(false);
    }
  });

  it('refuses Archery Range, Stable, Market, Farm, and Siege Workshop until their own prerequisite building finishes', () => {
    const state = createGame(405);
    playerFor(state, 1).age = 2;
    playerFor(state, 1).wood = 2000;
    playerFor(state, 1).food = 2000;
    playerFor(state, 1).gold = 2000;
    playerFor(state, 1).stone = 2000;
    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    const builders = state.entities.filter(e => e.owner === 1 && e.kind === 'villager').map(e => e.id);

    // Enemy completed buildings never satisfy player 1's prerequisites.
    addBuilding(state, 2, 'barracks');
    addBuilding(state, 2, 'mill');
    addBuilding(state, 2, 'blacksmith');

    for (const [kind, prereq] of [
      ['archery-range', 'barracks'],
      ['stable', 'barracks'],
      ['market', 'mill'],
      ['farm', 'mill'],
      ['siege-workshop', 'blacksmith'],
    ] as const) {
      expect(buildingPrerequisitesMet(state, 1, kind)).toBe(false);
      expect(unmetBuildingPrerequisites(state, 1, kind)).toEqual([[prereq]]);
      const refused = applyCommand(state, {
        kind: 'build',
        player: 1,
        builderIds: builders,
        building: kind,
        target: freeSpot(state, kind, tc.position),
      });
      expect(refused).toEqual({ ok: false, reason: `${kind} needs ${prereq} first` });
    }

    // Unfinished foundations (buildProgress !== undefined) still block dependents.
    const barracksSite = addBuilding(state, 1, 'barracks', { buildProgress: 0.5 });
    const millSite = addBuilding(state, 1, 'mill', { buildProgress: 0.25 });
    const smithSite = addBuilding(state, 1, 'blacksmith', { buildProgress: 0.9 });

    for (const kind of ['archery-range', 'stable', 'market', 'farm', 'siege-workshop'] as const) {
      expect(buildingPrerequisitesMet(state, 1, kind)).toBe(false);
      const refused = applyCommand(state, {
        kind: 'build',
        player: 1,
        builderIds: builders,
        building: kind,
        target: freeSpot(state, kind, tc.position),
      });
      expect(refused.ok).toBe(false);
    }

    // Completing Barracks unlocks Archery Range and Stable, while Market, Farm & Siege Workshop stay gated.
    barracksSite.buildProgress = undefined;
    barracksSite.hp = barracksSite.maxHp;
    expect(buildingPrerequisitesMet(state, 1, 'archery-range')).toBe(true);
    expect(buildingPrerequisitesMet(state, 1, 'stable')).toBe(true);
    expect(buildingPrerequisitesMet(state, 1, 'market')).toBe(false);
    expect(buildingPrerequisitesMet(state, 1, 'farm')).toBe(false);
    expect(buildingPrerequisitesMet(state, 1, 'siege-workshop')).toBe(false);

    expect(applyCommand(state, {
      kind: 'build',
      player: 1,
      builderIds: [builders[0]],
      building: 'archery-range',
      target: freeSpot(state, 'archery-range', tc.position),
    }).ok).toBe(true);
    expect(applyCommand(state, {
      kind: 'build',
      player: 1,
      builderIds: [builders[1]],
      building: 'stable',
      target: freeSpot(state, 'stable', tc.position),
    }).ok).toBe(true);

    // Completing Mill unlocks Market and Farm; completing Blacksmith unlocks Siege Workshop.
    millSite.buildProgress = undefined;
    smithSite.buildProgress = undefined;
    expect(applyCommand(state, {
      kind: 'build',
      player: 1,
      builderIds: [builders[2]],
      building: 'market',
      target: freeSpot(state, 'market', tc.position),
    }).ok).toBe(true);
    expect(applyCommand(state, {
      kind: 'build',
      player: 1,
      builderIds: [builders[1]],
      building: 'farm',
      target: freeSpot(state, 'farm', tc.position),
    }).ok).toBe(true);
    expect(applyCommand(state, {
      kind: 'build',
      player: 1,
      builderIds: [builders[0]],
      building: 'siege-workshop',
      target: freeSpot(state, 'siege-workshop', tc.position),
    }).ok).toBe(true);
  });

  it('keeps unlocked tiers permanently available after a completed prerequisite building is razed', () => {
    const state = createGame(406, importedTriggerRules());
    playerFor(state, 1).age = 2;
    playerFor(state, 1).wood = 2000;
    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    const builders = state.entities.filter(e => e.owner === 1 && e.kind === 'villager').map(e => e.id);

    const barracks = addBuilding(state, 1, 'barracks');
    stepGame(state); // activates automatic-122 via triggeredByBuildings
    expect(playerFor(state, 1).researched).toContain('automatic-122');

    // Raze the Barracks; Archery Range and Stable remain unlocked per DE initiate_tech semantics.
    expect(applyCommand(state, { kind: 'delete', player: 1, entityIds: [barracks.id] }).ok).toBe(true);
    expect(state.entities.some(e => !e.dead && e.owner === 1 && e.kind === 'barracks')).toBe(false);
    expect(buildingPrerequisitesMet(state, 1, 'archery-range')).toBe(true);
    expect(buildingPrerequisitesMet(state, 1, 'stable')).toBe(true);
    expect(applyCommand(state, {
      kind: 'build',
      player: 1,
      builderIds: [builders[0]],
      building: 'archery-range',
      target: freeSpot(state, 'archery-range', tc.position),
    }).ok).toBe(true);
  });

  it('resolves Inca Market prerequisite to Settlement and supports Khmer automatic-638 bypass', () => {
    const incaState = createGame(407, importedTriggerRules({ inca: true }));
    playerFor(incaState, 1).age = 1;
    playerFor(incaState, 1).wood = 1000;
    const tc = incaState.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    const builders = incaState.entities.filter(e => e.owner === 1 && e.kind === 'villager').map(e => e.id);

    expect(unmetBuildingPrerequisites(incaState, 1, 'market')).toEqual([['settlement']]);
    expect(unmetBuildingPrerequisites(incaState, 1, 'farm')).toEqual([['settlement']]);
    const refused = applyCommand(incaState, {
      kind: 'build',
      player: 1,
      builderIds: builders,
      building: 'market',
      target: freeSpot(incaState, 'market', tc.position),
    });
    expect(refused).toEqual({ ok: false, reason: 'market needs settlement first' });

    addBuilding(incaState, 1, 'settlement');
    activateAutomaticTechnologies(incaState);
    expect(buildingPrerequisitesMet(incaState, 1, 'market')).toBe(true);
    expect(buildingPrerequisitesMet(incaState, 1, 'farm')).toBe(true);
    expect(applyCommand(incaState, {
      kind: 'build',
      player: 1,
      builderIds: builders,
      building: 'market',
      target: freeSpot(incaState, 'market', tc.position),
    }).ok).toBe(true);
    expect(applyCommand(incaState, {
      kind: 'build',
      player: 1,
      builderIds: [builders[0]],
      building: 'farm',
      target: freeSpot(incaState, 'farm', tc.position),
    }).ok).toBe(true);

    // Khmer bypasses building gates once automatic-638 activates.
    const khmerState = createGame(408, importedTriggerRules({ khmer: true }));
    playerFor(khmerState, 1).age = 2;
    activateAutomaticTechnologies(khmerState);
    expect(playerFor(khmerState, 1).researched).toContain('automatic-638');
    expect(buildingPrerequisitesMet(khmerState, 1, 'archery-range')).toBe(true);
    expect(buildingPrerequisitesMet(khmerState, 1, 'stable')).toBe(true);
    expect(buildingPrerequisitesMet(khmerState, 1, 'market')).toBe(true);
    expect(buildingPrerequisitesMet(khmerState, 1, 'siege-workshop')).toBe(true);
  });

  it('marks unmet dependent buildings locked in techTreeModel and waits for Barracks completion in exampleAiCommands', () => {
    const state = createGame(409);
    state.entities = state.entities.filter(e => e.kind === 'town-center' || e.kind === 'villager');
    state.terrain.fill(0);
    playerFor(state, 1).age = 1;
    playerFor(state, 1).researched = ['feudal-age', 'loom'];
    Object.assign(playerFor(state, 1), { food: 0, wood: 175, gold: 100, populationCap: 15 });
    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    addBuilding(state, 1, 'lumber-camp', { position: { x: tc.position.x + 16, y: tc.position.y + 12 } });
    addBuilding(state, 1, 'mill', { position: { x: tc.position.x + 20, y: tc.position.y + 12 } });
    addBuilding(state, 1, 'mining-camp', { position: { x: tc.position.x + 24, y: tc.position.y + 12 } });
    addBuilding(state, 1, 'house', { position: { x: tc.position.x - 12, y: tc.position.y + 12 } });
    addBuilding(state, 1, 'house', { position: { x: tc.position.x - 16, y: tc.position.y + 12 } });
    addBuilding(state, 1, 'farm', { position: { x: tc.position.x - 6, y: tc.position.y - 6 } });
    stepGame(state);

    const tree: TechTreeData = {
      civId: 'BRITONS',
      nodes: [
        { nodeId: 12, buildingId: 12, ageId: 1, useType: 'Building', nodeStatus: 'ResearchedCompleted', iconId: 0, nameStringId: 0, helpStringId: 0, name: 'Barracks', prerequisites: [] },
        { nodeId: 87, buildingId: 87, ageId: 2, useType: 'Building', nodeStatus: 'ResearchRequired', iconId: 0, nameStringId: 0, helpStringId: 0, name: 'Archery Range', prerequisites: [] },
      ],
    };
    state.rules = structuredClone(FALLBACK_RULES);
    state.rules.buildings.barracks.datId = 12;
    state.rules.buildings['archery-range'].datId = 87;

    expect(techTreeModel(tree, state, 1).nodes.map(n => [n.simKey, n.status])).toEqual([
      ['barracks', 'available'],
      ['archery-range', 'locked'],
    ]);

    // While Barracks is still under construction, AI must not emit an invalid archery-range build command.
    const barracks = addBuilding(state, 1, 'barracks', {
      buildProgress: 0.4,
      position: { x: tc.position.x + 12, y: tc.position.y + 12 },
    });
    stepGame(state);
    const whileBuilding = exampleAiCommands(observe(state, 1));
    expect(whileBuilding.some(c => c.kind === 'build' && c.building === 'archery-range')).toBe(false);

    // Once Barracks completes, both Tech Tree and AI see Archery Range as available.
    barracks.buildProgress = undefined;
    barracks.hp = barracks.maxHp;
    stepGame(state); // refresh visibility so observe(state, 1) sees the newly added Barracks
    expect(techTreeModel(tree, state, 1).nodes.map(n => [n.simKey, n.status])).toEqual([
      ['barracks', 'available'],
      ['archery-range', 'available'],
    ]);
    const afterComplete = exampleAiCommands(observe(state, 1));
    expect(afterComplete.some(c => c.kind === 'build' && c.building === 'archery-range')).toBe(true);
  });

  it('keeps replay formats through 18 on legacy prerequisite-free construction and enforces format 19', () => {
    for (const version of [17, 18] as const) {
      const state = createReplayGame({
        version, seed: 405, civilizations: { 1: 'open', 2: 'open' }, mode: 'random-map',
      }, importedTriggerRules());
      expect(state.buildingPrereqVersion).toBeUndefined();
      playerFor(state, 1).age = 2;
      playerFor(state, 1).wood = 2000;
      const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
      const builders = state.entities.filter(e => e.owner === 1 && e.kind === 'villager').map(e => e.id);
      expect(applyCommand(state, {
        kind: 'build', player: 1, builderIds: [builders[0]], building: 'archery-range',
        target: freeSpot(state, 'archery-range', tc.position),
      }).ok).toBe(true);
      expect(applyCommand(state, {
        kind: 'build', player: 1, builderIds: [builders[1]], building: 'farm',
        target: freeSpot(state, 'farm', tc.position),
      }).ok).toBe(true);
    }
    const current = createReplayGame({
      version: 19, seed: 405, civilizations: { 1: 'open', 2: 'open' }, mode: 'random-map',
    }, importedTriggerRules());
    expect(current.buildingPrereqVersion).toBe(1);
    playerFor(current, 1).age = 2;
    playerFor(current, 1).wood = 2000;
    const tc = current.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    const builders = current.entities.filter(e => e.owner === 1 && e.kind === 'villager').map(e => e.id);
    expect(applyCommand(current, {
      kind: 'build', player: 1, builderIds: [builders[0]], building: 'archery-range',
      target: freeSpot(current, 'archery-range', tc.position),
    })).toEqual({ ok: false, reason: 'archery-range needs barracks first' });
    expect(applyCommand(current, {
      kind: 'build', player: 1, builderIds: [builders[1]], building: 'farm',
      target: freeSpot(current, 'farm', tc.position),
    })).toEqual({ ok: false, reason: 'farm needs mill first' });
  });
});
