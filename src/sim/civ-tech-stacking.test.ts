import { describe, expect, it } from 'vitest';
import {
  FALLBACK_RULES,
  rulesFromManifest,
  type BonusTechnology,
  type CivilizationBonuses,
  type ContentManifest,
  type GameRules,
  type TechEffect,
} from './data';
import {
  activateAutomaticTechnologies,
  applyCommand,
  computeDamage,
  createGame,
  holdOf,
  placementLegal,
  rateOn,
  recalculatePopulation,
  stepGame,
} from './game';
import {
  buildingRulesFor,
  buildingRulesForEntity,
  inheritConvertedUnit,
  playerAttributeFor,
  unitRulesFor,
  unitRulesForEntity,
  withRulesCache,
} from './rules';
import { rulesForPlayer } from './civilizations';
import { checksumState } from './checksum';
import { updateVisibility } from './visibility';
import type { BuildingKind, Entity, GameState, PlayerId, UnitKind } from './types';
import { playerFor } from './army-teams';

const eff = (
  unit: string,
  attribute: TechEffect['attribute'],
  amount: number,
  operation: TechEffect['operation'] = 'add',
  armorClass?: number,
): TechEffect => ({
  unit,
  attribute,
  amount,
  operation,
  ...(armorClass !== undefined ? { armorClass } : {}),
});

function autoNode(
  id: number,
  effects: TechEffect[] = [],
  requiredTechs: number[] = [],
  requiredTechCount = requiredTechs.length,
): BonusTechnology {
  return { key: `automatic-${id}`, automatic: true, requiredTechs, requiredTechCount, effects };
}

const FOOT_ARCHERS = ['archer', 'crossbowman', 'arbalester', 'longbowman', 'elite-longbowman'] as const;
const SKIRMISHERS = ['skirmisher', 'elite-skirmisher'] as const;
const TOWERS = ['watch-tower', 'guard-tower', 'keep'] as const;
const INFANTRY_UNITS = [
  'militia',
  'man-at-arms',
  'spearman',
  'pikeman',
  'dat-unit-879',
  'dat-unit-881',
  'dat-unit-2550',
  'dat-unit-2552',
  'dat-unit-2554',
] as const;
const VILLAGER_VARIANTS = [
  'villager',
  'villager-builder',
  'villager-forager',
  'villager-fisher',
  'villager-farmer',
  'villager-lumberjack',
  'villager-goldminer',
  'villager-stonemason',
  'villager-hunter',
  'villager-shepherd',
] as const;

function buildBritonsIncaRules(): GameRules {
  const baseEntity = { hitPoints: 600, collision: [1, 1] as [number, number], lineOfSight: 6 };
  const sharedEntities: ContentManifest['entities'] = {
    'town-center': {
      ...baseEntity,
      id: 109,
      category: 'building',
      hitPoints: 2400,
      cost: { wood: 275, stone: 100 },
      popSupport: 5,
      build: { builderId: 83, seconds: 0.4, button: 1, sourceId: 109, additionalAge: 2 },
      accepts: ['food', 'wood', 'gold', 'stone'],
    },
    house: {
      ...baseEntity,
      id: 70,
      category: 'building',
      hitPoints: 550,
      cost: { wood: 25 },
      popSupport: 5,
      build: { builderId: 83, seconds: 0.2, button: 1 },
    },
    settlement: {
      ...baseEntity,
      id: 2556,
      category: 'building',
      hitPoints: 800,
      cost: { wood: 125 },
      popSupport: 5,
      build: { builderId: 83, seconds: 0.2, button: 2 },
      accepts: ['food', 'wood', 'gold', 'stone'],
    },
    barracks: { ...baseEntity, id: 12, category: 'building', cost: { wood: 175 } },
    'archery-range': { ...baseEntity, id: 87, category: 'building', cost: { wood: 175 } },
    stable: { ...baseEntity, id: 101, category: 'building', cost: { wood: 175 } },
    blacksmith: { ...baseEntity, id: 103, category: 'building', cost: { wood: 150 } },
    castle: {
      ...baseEntity,
      id: 82,
      category: 'building',
      hitPoints: 4800,
      cost: { stone: 650 },
      popSupport: 20,
      build: { builderId: 83, seconds: 0.4, button: 8 },
    },
    'watch-tower': {
      ...baseEntity,
      id: 79,
      category: 'building',
      hitPoints: 850,
      collision: [0.5, 0.5],
      cost: { wood: 35, stone: 125 },
      build: { builderId: 83, seconds: 0.3, button: 9 },
      garrison: {
        capacity: 5,
        types: 11,
        healRate: 0.1,
        volley: {
          base: 1,
          max: 5,
          arrowSpeed: 7,
          arrowUnitId: 505,
          arrowAttacks: [
            { class: 3, amount: 5 },
            { class: 16, amount: 5 },
          ],
        },
      },
      combat: {
        reloadSeconds: 2,
        frameDelay: 7,
        minimumRange: 1,
        maximumRange: 8,
        projectileUnitId: 505,
        projectileSpeed: 7,
        launchOffset: [0, 0, 5],
        accuracyPercent: 100,
        attacks: [
          { class: 3, amount: 5 },
          { class: 16, amount: 5 },
        ],
        armors: [],
      },
    },
    'guard-tower': {
      ...baseEntity,
      id: 234,
      category: 'building',
      hitPoints: 1500,
      collision: [0.5, 0.5],
      cost: { wood: 35, stone: 125 },
      garrison: {
        capacity: 5,
        types: 11,
        healRate: 0.1,
        volley: {
          base: 1,
          max: 5,
          arrowSpeed: 7,
          arrowUnitId: 505,
          arrowAttacks: [
            { class: 3, amount: 5 },
            { class: 16, amount: 5 },
          ],
        },
      },
      combat: {
        reloadSeconds: 2,
        frameDelay: 2,
        minimumRange: 1,
        maximumRange: 8,
        projectileUnitId: 505,
        projectileSpeed: 7,
        launchOffset: [0, 0, 5],
        accuracyPercent: 100,
        attacks: [
          { class: 3, amount: 7 },
          { class: 16, amount: 7 },
        ],
        armors: [],
      },
    },
    keep: {
      ...baseEntity,
      id: 235,
      category: 'building',
      hitPoints: 2250,
      collision: [0.5, 0.5],
      cost: { wood: 35, stone: 125 },
      garrison: {
        capacity: 5,
        types: 11,
        healRate: 0.1,
        volley: {
          base: 1,
          max: 5,
          arrowSpeed: 7,
          arrowUnitId: 505,
          arrowAttacks: [
            { class: 3, amount: 5 },
            { class: 16, amount: 5 },
          ],
        },
      },
      combat: {
        reloadSeconds: 2,
        frameDelay: 2,
        minimumRange: 1,
        maximumRange: 8,
        projectileUnitId: 505,
        projectileSpeed: 7,
        launchOffset: [0, 0, 5],
        accuracyPercent: 100,
        attacks: [
          { class: 3, amount: 8 },
          { class: 16, amount: 8 },
        ],
        armors: [],
      },
    },
    'stone-wall': {
      ...baseEntity,
      id: 117,
      category: 'building',
      hitPoints: 1080,
      collision: [0.5, 0.5],
      cost: { stone: 5 },
      build: { builderId: 83, seconds: 0.2, button: 10 },
    },
    'stone-gate': {
      ...baseEntity,
      id: 487,
      category: 'building',
      gate: true,
      hitPoints: 1375,
      collision: [2, 0.5],
      cost: { stone: 30 },
      build: { builderId: 83, seconds: 0.2, button: 11 },
    },
    'villager-shepherd': {
      ...baseEntity,
      id: 592,
      gather: { resource: 'food', ratePerSecond: 0.33, capacity: 10, dropSites: [109] },
    },
    longbowman: {
      ...baseEntity,
      id: 8,
      category: 'unit',
      class: 0,
      hitPoints: 35,
      collision: [0.2, 0.2],
      speedTilesPerSecond: 0.96,
      garrisonFirepower: 1,
      cost: { wood: 35, gold: 40 },
      train: { buildingId: 82, seconds: 0.2, button: 1 },
      combat: {
        reloadSeconds: 2,
        frameDelay: 7,
        maximumRange: 5,
        projectileSpeed: 7,
        accuracyPercent: 70,
        attacks: [{ class: 3, amount: 6 }],
        armors: [
          { class: 4, amount: 0 },
          { class: 3, amount: 0 },
        ],
      },
    },
    'elite-longbowman': {
      ...baseEntity,
      id: 530,
      category: 'unit',
      class: 0,
      hitPoints: 40,
      collision: [0.2, 0.2],
      speedTilesPerSecond: 0.96,
      garrisonFirepower: 1,
      cost: { wood: 35, gold: 40 },
      train: { buildingId: 82, seconds: 0.2, button: 1 },
      combat: {
        reloadSeconds: 2,
        frameDelay: 7,
        maximumRange: 6,
        projectileSpeed: 7,
        accuracyPercent: 80,
        attacks: [{ class: 3, amount: 7 }],
        armors: [
          { class: 4, amount: 0 },
          { class: 3, amount: 1 },
        ],
      },
    },
    trebuchet: {
      ...baseEntity,
      id: 42,
      category: 'unit',
      class: 51,
      packingWork: 1.8,
      hitPoints: 150,
      collision: [0.4, 0.4],
      speedTilesPerSecond: 0.8,
      cost: { wood: 200, gold: 200 },
      train: { buildingId: 82, seconds: 0.2, button: 4 },
      combat: {
        reloadSeconds: 10,
        frameDelay: 10,
        attacks: [],
        armors: [
          { class: 4, amount: 2 },
          { class: 3, amount: 8 },
        ],
      },
    },
    'trebuchet-unpacked': {
      ...baseEntity,
      id: 331,
      category: 'unit',
      class: 54,
      workRate: 4.5,
      lineOfSight: 19,
      hitPoints: 150,
      collision: [0.4, 0.4],
      combat: {
        reloadSeconds: 10,
        frameDelay: 10,
        minimumRange: 4,
        maximumRange: 16,
        projectileSpeed: 3.5,
        launchOffset: [0, 0, 9.5],
        blastRadius: 0,
        blastAttackLevel: 1,
        accuracyPercent: 15,
        accuracyDispersion: 0.2,
        attacks: [
          { class: 11, amount: 250 },
          { class: 3, amount: 200 },
        ],
        armors: [
          { class: 4, amount: 1 },
          { class: 3, amount: 150 },
        ],
      },
    },
    'dat-unit-185': {
      ...baseEntity,
      id: 185,
      category: 'unit',
      class: 0,
      hitPoints: 40,
      collision: [0.2, 0.2],
      speedTilesPerSecond: 0.96,
      cost: { food: 40, gold: 40 },
      train: { buildingId: 87, seconds: 0.2, button: 3 },
      combat: {
        reloadSeconds: 2,
        frameDelay: 7,
        minimumRange: 1,
        maximumRange: 5,
        projectileSpeed: 5.5,
        accuracyPercent: 90,
        attacks: [
          { class: 3, amount: 4 },
          { class: 1, amount: 10 },
        ],
        armors: [
          { class: 4, amount: 0 },
          { class: 3, amount: 0 },
          { class: 15, amount: 0 },
        ],
      },
    },
    'dat-unit-879': {
      ...baseEntity,
      id: 879,
      category: 'unit',
      class: 6,
      hitPoints: 70,
      collision: [0.2, 0.2],
      speedTilesPerSecond: 1,
      cost: { food: 65, gold: 30 },
      train: { buildingId: 82, seconds: 0.2, button: 1 },
      combat: {
        reloadSeconds: 2,
        frameDelay: 8,
        maximumRange: 1,
        attacks: [
          { class: 4, amount: 7 },
          { class: 8, amount: 8 },
          { class: 5, amount: 20 },
        ],
        armors: [
          { class: 1, amount: 0 },
          { class: 4, amount: 1 },
          { class: 3, amount: 0 },
        ],
      },
    },
    'dat-unit-881': {
      ...baseEntity,
      id: 881,
      category: 'unit',
      class: 6,
      hitPoints: 80,
      collision: [0.2, 0.2],
      speedTilesPerSecond: 1,
      cost: { food: 65, gold: 30 },
      train: { buildingId: 82, seconds: 0.2, button: 1 },
      combat: {
        reloadSeconds: 2,
        frameDelay: 8,
        maximumRange: 1,
        attacks: [
          { class: 4, amount: 8 },
          { class: 8, amount: 12 },
          { class: 5, amount: 20 },
        ],
        armors: [
          { class: 1, amount: 0 },
          { class: 4, amount: 1 },
          { class: 3, amount: 1 },
        ],
      },
    },
    'dat-unit-2550': {
      ...baseEntity,
      id: 2550,
      category: 'unit',
      class: 6,
      hitPoints: 45,
      collision: [0.2, 0.2],
      speedTilesPerSecond: 1.1,
      cost: { food: 25, gold: 50 },
      train: { buildingId: 12, seconds: 0.2, button: 3 },
      combat: {
        reloadSeconds: 2,
        frameDelay: 7,
        attacks: [{ class: 4, amount: 4 }],
        armors: [
          { class: 1, amount: 0 },
          { class: 4, amount: 0 },
          { class: 3, amount: 2 },
        ],
      },
    },
    'dat-unit-2552': {
      ...baseEntity,
      id: 2552,
      category: 'unit',
      class: 6,
      hitPoints: 55,
      collision: [0.2, 0.2],
      speedTilesPerSecond: 1.15,
      cost: { food: 25, gold: 50 },
      train: { buildingId: 12, seconds: 0.2, button: 3 },
      combat: {
        reloadSeconds: 2,
        frameDelay: 7,
        attacks: [{ class: 4, amount: 9 }],
        armors: [
          { class: 1, amount: 0 },
          { class: 4, amount: 0 },
          { class: 3, amount: 3 },
        ],
      },
    },
    'dat-unit-2554': {
      ...baseEntity,
      id: 2554,
      category: 'unit',
      class: 6,
      hitPoints: 60,
      collision: [0.2, 0.2],
      speedTilesPerSecond: 1.2,
      cost: { food: 25, gold: 50 },
      train: { buildingId: 12, seconds: 0.2, button: 3 },
      combat: {
        reloadSeconds: 2,
        frameDelay: 7,
        attacks: [{ class: 4, amount: 11 }],
        armors: [
          { class: 1, amount: 0 },
          { class: 4, amount: 0 },
          { class: 3, amount: 4 },
        ],
      },
    },
  };

  const archerUpgradeEffects = (): TechEffect[] => [
    ...[...FOOT_ARCHERS, ...SKIRMISHERS, 'dat-unit-185', ...TOWERS].flatMap(u => [
      eff(u, 'attack', 1, 'add', 3),
      eff(u, 'range', 1, 'add'),
    ]),
    eff('dat-projectile-505', 'attack', 1, 'add', 3),
    eff('town-center', 'attack', 1, 'add', 3),
  ];

  const sharedTechs: NonNullable<ContentManifest['technologies']> = {
    'feudal-age': {
      techId: 101,
      name: 'Feudal Age',
      researchedAt: 109,
      requiresAge: 0,
      grantsAge: 1,
      researchSeconds: 0.1,
      cost: { food: 500 },
      effects: [],
    },
    'castle-age': {
      techId: 102,
      name: 'Castle Age',
      researchedAt: 109,
      requiresAge: 1,
      grantsAge: 2,
      researchSeconds: 0.1,
      cost: { food: 800, gold: 200 },
      effects: [],
    },
    'imperial-age': {
      techId: 103,
      name: 'Imperial Age',
      researchedAt: 109,
      requiresAge: 2,
      grantsAge: 3,
      researchSeconds: 0.1,
      cost: { food: 1000, gold: 800 },
      effects: [],
    },
    fletching: {
      techId: 199,
      name: 'Fletching',
      researchedAt: 103,
      requiresAge: 1,
      researchSeconds: 0.1,
      cost: { food: 100, gold: 50 },
      effects: archerUpgradeEffects(),
    },
    'bodkin-arrow': {
      techId: 200,
      name: 'Bodkin Arrow',
      researchedAt: 103,
      requiresAge: 2,
      requires: ['fletching'],
      researchSeconds: 0.1,
      cost: { food: 200, gold: 100 },
      effects: archerUpgradeEffects(),
    },
    bracer: {
      techId: 201,
      name: 'Bracer',
      researchedAt: 103,
      requiresAge: 3,
      requires: ['bodkin-arrow'],
      researchSeconds: 0.1,
      cost: { food: 300, gold: 200 },
      effects: archerUpgradeEffects(),
    },
    forging: {
      techId: 67,
      name: 'Forging',
      researchedAt: 103,
      requiresAge: 1,
      researchSeconds: 0.1,
      cost: { food: 150 },
      effects: INFANTRY_UNITS.map(u => eff(u, 'attack', 1, 'add', 4)),
    },
    'iron-casting': {
      techId: 68,
      name: 'Iron Casting',
      researchedAt: 103,
      requiresAge: 2,
      requires: ['forging'],
      researchSeconds: 0.1,
      cost: { food: 220, gold: 120 },
      effects: INFANTRY_UNITS.map(u => eff(u, 'attack', 1, 'add', 4)),
    },
    'blast-furnace': {
      techId: 75,
      name: 'Blast Furnace',
      researchedAt: 103,
      requiresAge: 3,
      requires: ['iron-casting'],
      researchSeconds: 0.1,
      cost: { food: 275, gold: 225 },
      effects: INFANTRY_UNITS.map(u => eff(u, 'attack', 2, 'add', 4)),
    },
    'scale-mail-armor': {
      techId: 74,
      name: 'Scale Mail Armor',
      researchedAt: 103,
      requiresAge: 1,
      researchSeconds: 0.1,
      cost: { food: 100 },
      effects: INFANTRY_UNITS.flatMap(u => [
        eff(u, 'armor', 1, 'add', 4),
        eff(u, 'armor', 1, 'add', 3),
      ]),
    },
    'chain-mail-armor': {
      techId: 76,
      name: 'Chain Mail Armor',
      researchedAt: 103,
      requiresAge: 2,
      requires: ['scale-mail-armor'],
      researchSeconds: 0.1,
      cost: { food: 200, gold: 100 },
      effects: INFANTRY_UNITS.flatMap(u => [
        eff(u, 'armor', 1, 'add', 4),
        eff(u, 'armor', 1, 'add', 3),
      ]),
    },
    'plate-mail-armor': {
      techId: 77,
      name: 'Plate Mail Armor',
      researchedAt: 103,
      requiresAge: 3,
      requires: ['chain-mail-armor'],
      researchSeconds: 0.1,
      cost: { food: 300, gold: 150 },
      effects: INFANTRY_UNITS.flatMap(u => [
        eff(u, 'armor', 1, 'add', 4),
        eff(u, 'armor', 2, 'add', 3),
      ]),
    },
    crossbowman: {
      techId: 100,
      name: 'Crossbowman',
      researchedAt: 87,
      requiresAge: 2,
      researchSeconds: 0.1,
      cost: { food: 175, gold: 125 },
      upgrades: [{ from: 'archer', to: 'crossbowman' }],
      effects: [],
    },
    arbalester: {
      techId: 237,
      name: 'Arbalester',
      researchedAt: 87,
      requiresAge: 3,
      requires: ['crossbowman'],
      researchSeconds: 0.1,
      cost: { food: 450, gold: 400 },
      upgrades: [{ from: 'crossbowman', to: 'arbalester' }],
      effects: [],
    },
    'elite-skirmisher': {
      techId: 98,
      name: 'Elite Skirmisher',
      researchedAt: 87,
      requiresAge: 2,
      researchSeconds: 0.1,
      cost: { wood: 230, gold: 130 },
      upgrades: [{ from: 'skirmisher', to: 'elite-skirmisher' }],
      effects: [],
    },
    'elite-longbowman': {
      techId: 360,
      name: 'Elite Longbowman',
      researchedAt: 82,
      requiresAge: 3,
      researchSeconds: 0.1,
      cost: { food: 850, gold: 850 },
      upgrades: [{ from: 'longbowman', to: 'elite-longbowman' }],
      effects: [],
    },
    'guard-tower': {
      techId: 140,
      name: 'Guard Tower',
      researchedAt: 103,
      requiresAge: 2,
      researchSeconds: 0.1,
      cost: { food: 100, wood: 250 },
      upgrades: [{ from: 'watch-tower', to: 'guard-tower' }],
      effects: [],
    },
    keep: {
      techId: 63,
      name: 'Keep',
      researchedAt: 103,
      requiresAge: 3,
      requires: ['guard-tower'],
      researchSeconds: 0.1,
      cost: { food: 500, wood: 350 },
      upgrades: [{ from: 'guard-tower', to: 'keep' }],
      effects: [],
    },
    yeomen: {
      techId: 3,
      name: 'Yeomen',
      researchedAt: 82,
      requiresAge: 2,
      researchSeconds: 0.1,
      cost: { wood: 750, gold: 450 },
      effects: [
        ...[...FOOT_ARCHERS, ...SKIRMISHERS].flatMap(u => [
          eff(u, 'range', 1, 'add'),
          eff(u, 'lineOfSight', 1, 'add'),
          eff(u, 'searchRadius', 1, 'add'),
        ]),
        ...TOWERS.map(b => eff(b, 'attack', 2, 'add', 3)),
        eff('dat-projectile-505', 'attack', 2, 'add', 3),
      ],
    },
    warwolf: {
      techId: 461,
      name: 'Warwolf',
      researchedAt: 82,
      requiresAge: 3,
      researchSeconds: 0.1,
      cost: { wood: 800, gold: 400 },
      effects: [
        eff('trebuchet-unpacked', 'blastRadius', 0.5, 'add'),
        eff('trebuchet-unpacked', 'accuracyPercent', 100, 'set'),
      ],
    },
    'andean-sling': {
      techId: 516,
      name: 'Andean Sling',
      researchedAt: 82,
      requiresAge: 2,
      researchSeconds: 0.1,
      cost: { food: 200, gold: 300 },
      effects: [
        eff('skirmisher', 'minRange', 0, 'set'),
        eff('elite-skirmisher', 'minRange', 0, 'set'),
        eff('dat-unit-185', 'minRange', 0, 'set'),
        eff('dat-unit-185', 'attack', 1, 'add', 3),
      ],
    },
    'fabric-shields': {
      techId: 517,
      name: 'Fabric Shields',
      researchedAt: 82,
      requiresAge: 3,
      researchSeconds: 0.1,
      cost: { food: 600, gold: 600 },
      effects: ['dat-unit-879', 'dat-unit-881', 'dat-unit-185', 'dat-unit-2550', 'dat-unit-2552', 'dat-unit-2554'].flatMap(u => [
        eff(u, 'armor', 1, 'add', 4),
        eff(u, 'armor', 2, 'add', 3),
      ]),
    },
    'elite-kamayuk': {
      techId: 509,
      name: 'Elite Kamayuk',
      researchedAt: 82,
      requiresAge: 3,
      researchSeconds: 0.1,
      cost: { food: 900, gold: 500 },
      upgrades: [{ from: 'dat-unit-879', to: 'dat-unit-881' }],
      effects: [],
    },
  };

  const baseNodes = (): CivilizationBonuses['nodes'] => ({
    104: { ...autoNode(104), age: 0 },
    307: autoNode(307),
    101: { ...autoNode(101), key: 'feudal-age', automatic: false, age: 1 },
    102: { ...autoNode(102), key: 'castle-age', automatic: false, age: 2 },
    103: { ...autoNode(103), key: 'imperial-age', automatic: false, age: 3 },
  });

  const britonNodes: CivilizationBonuses['nodes'] = {
    ...baseNodes(),
    383: autoNode(383, [eff('villager-shepherd', 'workRate', 1.25, 'multiply')]),
    381: autoNode(381, [eff('town-center', 'woodCost', 0.5, 'multiply')], [102]),
    382: autoNode(
      382,
      [...FOOT_ARCHERS, ...SKIRMISHERS].flatMap(u => [
        eff(u, 'range', 1, 'add'),
        eff(u, 'lineOfSight', 1, 'add'),
        ...(u.includes('skirmisher')
          ? [eff(u, 'range', -1, 'add'), eff(u, 'lineOfSight', -1, 'add')]
          : []),
      ]),
      [102],
    ),
    403: autoNode(
      403,
      [...FOOT_ARCHERS, ...SKIRMISHERS].flatMap(u => [
        eff(u, 'range', 1, 'add'),
        eff(u, 'lineOfSight', 1, 'add'),
        ...(u.includes('skirmisher')
          ? [eff(u, 'range', -1, 'add'), eff(u, 'lineOfSight', -1, 'add')]
          : []),
      ]),
      [103],
    ),
  };

  const incaNodes: CivilizationBonuses['nodes'] = {
    ...baseNodes(),
    67: { ...autoNode(67), key: 'forging', automatic: false },
    68: { ...autoNode(68), key: 'iron-casting', automatic: false },
    75: { ...autoNode(75), key: 'blast-furnace', automatic: false },
    74: { ...autoNode(74), key: 'scale-mail-armor', automatic: false },
    76: { ...autoNode(76), key: 'chain-mail-armor', automatic: false },
    77: { ...autoNode(77), key: 'plate-mail-armor', automatic: false },
    113: autoNode(113, [], [102]),
    474: autoNode(474, VILLAGER_VARIANTS.map(u => eff(u, 'attack', 1, 'add', 4)), [67, 113]),
    475: autoNode(475, VILLAGER_VARIANTS.map(u => eff(u, 'attack', 1, 'add', 4)), [68, 113]),
    476: autoNode(476, VILLAGER_VARIANTS.map(u => eff(u, 'attack', 2, 'add', 4)), [75, 113]),
    477: autoNode(
      477,
      VILLAGER_VARIANTS.flatMap(u => [eff(u, 'armor', 1, 'add', 4), eff(u, 'armor', 1, 'add', 3)]),
      [74, 113],
    ),
    478: autoNode(
      478,
      VILLAGER_VARIANTS.flatMap(u => [eff(u, 'armor', 1, 'add', 4), eff(u, 'armor', 1, 'add', 3)]),
      [76, 113],
    ),
    479: autoNode(
      479,
      VILLAGER_VARIANTS.flatMap(u => [eff(u, 'armor', 1, 'add', 4), eff(u, 'armor', 2, 'add', 3)]),
      [77, 113],
    ),
    495: autoNode(495, [
      eff('house', 'populationSupport', 5, 'add'),
      eff('settlement', 'populationSupport', 5, 'add'),
    ]),
    519: autoNode(519, [
      ...['town-center', 'castle', 'watch-tower', 'guard-tower', 'keep', 'stone-wall', 'stone-gate'].map(b =>
        eff(b, 'stoneCost', 0.85, 'multiply'),
      ),
      eff('town-center', 'stoneCost', 1.17647, 'multiply'),
    ]),
    158: autoNode(158, [eff('town-center', 'stoneCost', 0.85, 'multiply')], [307]),
  };

  const britonCiv: GameRules['civilization'] = {
    ...structuredClone(FALLBACK_RULES.civilization),
    key: 'britons',
    name: 'Britons',
    unavailable: { units: [185, 879, 881, 2550, 2552, 2554], buildings: [2556], technologies: [509, 516, 517] },
  };
  const incaCiv: GameRules['civilization'] = {
    ...structuredClone(FALLBACK_RULES.civilization),
    key: 'incas',
    name: 'Inca',
    startingScout: 'dat-unit-2550',
    unavailable: { units: [8, 530], buildings: [], technologies: [3, 360, 461] },
  };

  const manifest: ContentManifest = {
    civilization: britonCiv,
    civilizationBonuses: { treeEffectId: 254, teamEffectId: 399, nodes: britonNodes },
    entities: structuredClone(sharedEntities),
    technologies: structuredClone(sharedTechs),
    civilizations: {
      incas: {
        civilization: incaCiv,
        civilizationBonuses: { treeEffectId: 3, teamEffectId: 4, nodes: incaNodes },
        entities: structuredClone(sharedEntities),
        technologies: structuredClone(sharedTechs),
      },
    },
  };

  const built = rulesFromManifest(manifest);
  for (const profile of [built, built.civilizations!.incas]) {
    for (const kind of ['archer', 'skirmisher', 'villager'] as const) {
      profile.units[kind].trainSeconds = 0.2;
    }
  }
  return built;
}

const FIXTURE_RULES = buildBritonsIncaRules();

function createMatch(): GameState {
  const state = createGame(376, structuredClone(FIXTURE_RULES), { 1: 'britons', 2: 'incas' });
  state.entities = state.entities.filter(e => e.owner !== 0);
  state.terrain.fill(0);
  state.elevation.fill(0);
  for (const owner of [1, 2] as const) {
    Object.assign(playerFor(state, owner), { food: 50000, wood: 50000, gold: 50000, stone: 50000 });
  }
  updateVisibility(state);
  return state;
}

const run = (state: GameState, ticks: number): void => {
  for (let i = 0; i < ticks; i++) stepGame(state);
};

function placeEntity(
  state: GameState,
  kind: UnitKind | BuildingKind,
  owner: PlayerId,
  x: number,
  y: number,
): Entity {
  const own = rulesForPlayer(state, owner);
  const resolved = kind in own.units
    ? unitRulesFor(state, owner, kind as UnitKind)
    : buildingRulesFor(state, owner, kind as BuildingKind);
  const entity: Entity = {
    id: state.nextId++,
    kind,
    owner,
    position: { x, y },
    hp: resolved.hp,
    maxHp: resolved.hp,
    radius: resolved.radius,
    activity: 'idle',
    order: { kind: 'idle' },
  };
  state.entities.push(entity);
  recalculatePopulation(state);
  return entity;
}

function immobilizePassive(state: GameState, entity: Entity): Entity {
  entity.convertedRules = {
    ...structuredClone(unitRulesFor(state, entity.owner, entity.kind as UnitKind)),
    speed: 0,
    attacks: [],
  };
  return entity;
}

function researchViaBuilding(state: GameState, owner: PlayerId, techKey: string): void {
  const own = rulesForPlayer(state, owner);
  const tech = own.technologies[techKey];
  expect(tech, `missing technology ${techKey}`).toBeDefined();
  let venue = state.entities.find(
    e => !e.dead && e.owner === owner && e.kind === tech.researchedAt && e.buildProgress === undefined && !e.researching,
  );
  if (!venue) {
    venue = placeEntity(state, tech.researchedAt, owner, owner === 1 ? 14 : 94, 14 + (state.nextId % 30));
  }
  expect(applyCommand(state, { kind: 'research', player: owner, buildingId: venue.id, tech: techKey })).toEqual({
    ok: true,
  });
  const ticks = Math.ceil(tech.researchSeconds * 20) + 2;
  run(state, ticks);
  expect(playerFor(state, owner).researched).toContain(techKey);
}

function trainUnitAt(state: GameState, owner: PlayerId, buildingKind: BuildingKind, unitKind: UnitKind, x: number, y: number): Entity {
  const venue = placeEntity(state, buildingKind, owner, x, y);
  const beforeIds = new Set(state.entities.map(e => e.id));
  expect(applyCommand(state, { kind: 'train', player: owner, buildingId: venue.id, unit: unitKind })).toEqual({
    ok: true,
  });
  const trainSeconds = unitRulesFor(state, owner, unitKind).trainSeconds;
  run(state, Math.ceil(trainSeconds * 20) + 3);
  const created = state.entities.find(e => e.owner === owner && e.kind === unitKind && !beforeIds.has(e.id));
  expect(created, `expected newly trained ${unitKind}`).toBeDefined();
  return created!;
}

const attackAmount = (attacks: readonly { class: number; amount: number }[], cls: number): number =>
  attacks.find(a => a.class === cls)?.amount ?? 0;

const armorAmount = (armors: readonly { class: number; amount: number }[], cls: number): number =>
  armors.find(a => a.class === cls)?.amount ?? 0;

describe('Britons & Inca tech-stacking, unique techs, and JSON save/reload non-doubling', () => {
  it('applies Britons +25% shepherd rate and Castle-Age -50% wood Town Center without leaking or doubling across JSON reload', () => {
    const state = createMatch();
    const britonVillager = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
    const incaVillager = state.entities.find(e => e.owner === 2 && e.kind === 'villager')!;
    const carcass = placeEntity(state, 'sheep', 1, 20, 20);
    Object.assign(carcass, { dead: true, amount: 100, resourceKind: 'food', decayTicks: 10000 });

    expect(rateOn(state, britonVillager, carcass)).toBeCloseTo(0.33 * 1.25, 6);
    expect(rateOn(state, incaVillager, carcass)).toBeCloseTo(0.33, 6);

    // Pre-Castle Town Center replacement charges full 275 wood, 100 stone for Britons.
    expect(buildingRulesFor(state, 1, 'town-center').cost).toEqual({ food: 0, wood: 275, gold: 0, stone: 100 });

    // Advance Britons through Feudal -> Castle Age via real TC research.
    researchViaBuilding(state, 1, 'feudal-age');
    expect(buildingRulesFor(state, 1, 'town-center').cost.wood).toBe(275);
    researchViaBuilding(state, 1, 'castle-age');
    expect(buildingRulesFor(state, 1, 'town-center').cost).toEqual({ food: 0, wood: 138, gold: 0, stone: 100 });

    // Actual build command deducts 138 wood and 100 stone.
    const site = { x: 35, y: 35 };
    britonVillager.position = { x: 32, y: 35 };
    updateVisibility(state);
    expect(placementLegal(state, 'town-center', site, 'x', 1).ok).toBe(true);
    const woodBefore = playerFor(state, 1).wood;
    const stoneBefore = playerFor(state, 1).stone;
    expect(
      applyCommand(state, { kind: 'build', player: 1, building: 'town-center', builderIds: [britonVillager.id], target: site }),
    ).toEqual({ ok: true });
    expect(woodBefore - playerFor(state, 1).wood).toBe(138);
    expect(stoneBefore - playerFor(state, 1).stone).toBe(100);

    // JSON save/reload + repeated activateAutomaticTechnologies never doubles shepherd rate or TC wood discount.
    const reloaded = JSON.parse(JSON.stringify(state)) as GameState;
    activateAutomaticTechnologies(reloaded);
    run(state, 5);
    run(reloaded, 5);
    expect(checksumState(reloaded)).toBe(checksumState(state));
    const reloadedVillager = reloaded.entities.find(e => e.id === britonVillager.id)!;
    const reloadedCarcass = reloaded.entities.find(e => e.id === carcass.id)!;
    expect(rateOn(reloaded, reloadedVillager, reloadedCarcass)).toBeCloseTo(0.4125, 6);
    expect(buildingRulesFor(reloaded, 1, 'town-center').cost).toEqual({ food: 0, wood: 138, gold: 0, stone: 100 });
  });

  it('stacks Britons age range (+1/+2), Fletching/Bodkin/Bracer, and Yeomen on existing, garrisoned, and newly trained archers and towers across JSON reloads', () => {
    const state = createMatch();
    placeEntity(state, 'house', 1, 22, 22);
    placeEntity(state, 'house', 1, 25, 22);

    // Train an Archer and Skirmisher and build a Watch Tower in Feudal Age.
    researchViaBuilding(state, 1, 'feudal-age');
    const existingArcher = trainUnitAt(state, 1, 'archery-range', 'archer', 24, 28);
    const existingSkirm = trainUnitAt(state, 1, 'archery-range', 'skirmisher', 28, 28);
    const existingTower = placeEntity(state, 'watch-tower', 1, 32, 48);

    // Garrison a second Archer before Castle Age + Blacksmith + Yeomen.
    const garrisonedArcher = trainUnitAt(state, 1, 'archery-range', 'archer', 32, 28);
    existingTower.garrison = [garrisonedArcher];
    state.entities = state.entities.filter(e => e.id !== garrisonedArcher.id);

    expect(unitRulesForEntity(state, existingArcher).range).toBe(4);
    researchViaBuilding(state, 1, 'fletching');
    expect(unitRulesForEntity(state, existingArcher).range).toBe(5);
    expect(attackAmount(unitRulesForEntity(state, existingArcher).attacks, 3)).toBe(5);

    // Castle Age (+1 foot-archer range, +0 skirmisher range) + Crossbowman + Longbowman + Bodkin + Yeomen + Guard Tower.
    researchViaBuilding(state, 1, 'castle-age');
    const existingLongbow = trainUnitAt(state, 1, 'castle', 'longbowman', 36, 28);
    expect(unitRulesForEntity(state, existingLongbow).range).toBe(7); // 5 base + 1 Fletching + 1 Castle civ

    researchViaBuilding(state, 1, 'crossbowman');
    researchViaBuilding(state, 1, 'elite-skirmisher');
    researchViaBuilding(state, 1, 'bodkin-arrow');
    researchViaBuilding(state, 1, 'yeomen');
    researchViaBuilding(state, 1, 'guard-tower');

    expect(existingArcher.kind).toBe('crossbowman');
    expect(garrisonedArcher.kind).toBe('crossbowman');
    expect(existingTower.kind).toBe('guard-tower');
    // Castle Crossbowman & Longbowman: 5 base + 1 Castle civ + 2 BS + 1 Yeomen = 9.
    expect(unitRulesForEntity(state, existingArcher).range).toBe(9);
    expect(unitRulesForEntity(state, existingLongbow).range).toBe(9);
    // Briton Elite Skirmisher: 5 base + 0 civ (+1 -1) + 2 BS + 1 Yeomen = 8.
    expect(unitRulesForEntity(state, existingSkirm).range).toBe(8);

    // Save/reload mid-game via JSON before Imperial Age.
    const midReload = JSON.parse(JSON.stringify(state)) as GameState;
    activateAutomaticTechnologies(midReload);

    // Imperial Age (+1 more foot-archer range -> +2 total) + Bracer + Arbalester + Elite Longbowman + Keep.
    researchViaBuilding(midReload, 1, 'imperial-age');
    researchViaBuilding(midReload, 1, 'bracer');
    researchViaBuilding(midReload, 1, 'arbalester');
    researchViaBuilding(midReload, 1, 'elite-longbowman');
    researchViaBuilding(midReload, 1, 'keep');

    // Ungarrison the promoted archer and train brand-new Elite Longbowman, Arbalester, and Keep.
    const reloadedTower = midReload.entities.find(e => e.id === existingTower.id)!;
    expect(applyCommand(midReload, { kind: 'ungarrison', player: 1, buildingId: reloadedTower.id })).toEqual({
      ok: true,
    });
    const freshEliteLongbow = trainUnitAt(midReload, 1, 'castle', 'elite-longbowman', 42, 28);
    const freshArbalester = trainUnitAt(midReload, 1, 'archery-range', 'arbalester', 46, 28);
    const freshKeep = placeEntity(midReload, 'keep', 1, 36, 48);

    // Second JSON save/reload round-trip + cached vs uncached parity check.
    const finalState = JSON.parse(JSON.stringify(midReload)) as GameState;
    activateAutomaticTechnologies(finalState);

    for (const id of [existingArcher.id, garrisonedArcher.id, freshArbalester.id]) {
      const unit = finalState.entities.find(e => e.id === id)!;
      expect(unit.kind).toBe('arbalester');
      const uncached = unitRulesForEntity(finalState, unit);
      const cached = withRulesCache(() => unitRulesForEntity(finalState, unit));
      // Arbalester: 5 base + 2 civ + 3 BS + 1 Yeomen = 11 range; 6 base + 3 BS = 9 pierce attack.
      expect(uncached.range).toBe(11);
      expect(cached.range).toBe(11);
      expect(attackAmount(uncached.attacks, 3)).toBe(9);
    }

    for (const id of [existingLongbow.id, freshEliteLongbow.id]) {
      const unit = finalState.entities.find(e => e.id === id)!;
      expect(unit.kind).toBe('elite-longbowman');
      const uncached = unitRulesForEntity(finalState, unit);
      const cached = withRulesCache(() => unitRulesForEntity(finalState, unit));
      // Elite Longbowman: 6 base + 2 civ + 3 BS + 1 Yeomen = 12 range; 7 base + 3 BS = 10 pierce attack.
      expect(uncached.range).toBe(12);
      expect(cached.range).toBe(12);
      expect(attackAmount(uncached.attacks, 3)).toBe(10);
    }

    const finalSkirm = finalState.entities.find(e => e.id === existingSkirm.id)!;
    expect(unitRulesForEntity(finalState, finalSkirm).range).toBe(9); // 5 + 3 BS + 1 Yeomen

    // Keep (upgraded existing Watch Tower AND newly built Keep): 8 + 3 BS = 11 range;
    // primary attack 8 + 3 BS + 2 Yeomen = 13; volley arrow (505) 5 + 3 BS + 2 Yeomen = 10.
    for (const id of [reloadedTower.id, freshKeep.id]) {
      const keep = finalState.entities.find(e => e.id === id)!;
      expect(keep.kind).toBe('keep');
      const rules = buildingRulesForEntity(finalState, keep);
      expect(rules.attack?.range).toBe(11);
      expect(attackAmount(rules.attack?.attacks ?? [], 3)).toBe(13);
      expect(attackAmount(rules.garrison?.volley?.arrowAttacks ?? [], 3)).toBe(10);
    }

    // Live combat verification: Elite Longbowman shoots stationary target at 12.0 tiles without stepping.
    const shooter = finalState.entities.find(e => e.id === freshEliteLongbow.id)!;
    shooter.position = { x: 40, y: 80 };
    const dummy = immobilizePassive(finalState, placeEntity(finalState, 'villager', 2, 52.2, 80));
    dummy.hp = dummy.maxHp = 500;
    updateVisibility(finalState);
    expect(
      applyCommand(finalState, { kind: 'order', player: 1, entityIds: [shooter.id], target: dummy.position, targetId: dummy.id }),
    ).toEqual({ ok: true });
    run(finalState, 50);
    expect(shooter.position.x).toBeCloseTo(40, 6);
    expect(dummy.hp).toBeLessThan(500);
  });

  it('applies Warwolf blast radius (0.5) and 100% accuracy to existing unpacked, existing packed, and newly trained Trebuchets without doubling across JSON reload', () => {
    const state = createMatch();
    placeEntity(state, 'house', 1, 20, 20);
    researchViaBuilding(state, 1, 'feudal-age');
    researchViaBuilding(state, 1, 'castle-age');
    researchViaBuilding(state, 1, 'imperial-age');

    const deployedTreb = trainUnitAt(state, 1, 'castle', 'trebuchet', 24, 30);
    const packedTreb = trainUnitAt(state, 1, 'castle', 'trebuchet', 28, 30);
    const foreignTreb = placeEntity(state, 'trebuchet', 1, 16, 30);
    inheritConvertedUnit(state, foreignTreb, 2);
    inheritConvertedUnit(state, foreignTreb, 1); // Locked donor snapshot before Warwolf.

    expect(applyCommand(state, { kind: 'pack', player: 1, entityIds: [deployedTreb.id], unpacked: true })).toEqual({
      ok: true,
    });
    run(state, 20);
    expect(deployedTreb.unpacked).toBe(true);
    expect(unitRulesForEntity(state, deployedTreb).unpacked?.blastRadius).toBe(0);
    expect(unitRulesForEntity(state, deployedTreb).unpacked?.accuracyPercent).toBe(15);

    researchViaBuilding(state, 1, 'warwolf');
    const freshTreb = trainUnitAt(state, 1, 'castle', 'trebuchet', 32, 30);

    for (const treb of [deployedTreb, packedTreb, freshTreb]) {
      const setup = unitRulesForEntity(state, treb).unpacked!;
      expect(setup.blastRadius).toBe(0.5);
      expect(setup.accuracyPercent).toBe(100);
    }
    // Converted trebuchet retains its locked pre-Warwolf snapshot.
    expect(unitRulesForEntity(state, foreignTreb).unpacked?.blastRadius).toBe(0);
    expect(unitRulesForEntity(state, foreignTreb).unpacked?.accuracyPercent).toBe(15);

    // Live Warwolf shot hits primary victim AND bystander within 0.5-tile splash across JSON save/reload.
    deployedTreb.position = { x: 40, y: 70 };
    const primary = immobilizePassive(state, placeEntity(state, 'villager', 2, 50, 70));
    const bystander = immobilizePassive(state, placeEntity(state, 'villager', 2, 50, 70.55));
    const outsideSplash = immobilizePassive(state, placeEntity(state, 'villager', 2, 50, 71.2));
    for (const target of [primary, bystander, outsideSplash]) {
      target.hp = target.maxHp = 500;
    }
    updateVisibility(state);
    expect(
      applyCommand(state, { kind: 'order', player: 1, entityIds: [deployedTreb.id], target: primary.position, targetId: primary.id }),
    ).toEqual({ ok: true });
    for (let i = 0; i < 40 && state.projectiles.length === 0; i++) stepGame(state);
    expect(state.projectiles.length).toBe(1);

    const reloaded = JSON.parse(JSON.stringify(state)) as GameState;
    activateAutomaticTechnologies(reloaded);
    run(state, 80);
    run(reloaded, 80);
    expect(checksumState(reloaded)).toBe(checksumState(state));
    expect(primary.hp).toBeLessThan(500);
    expect(bystander.hp).toBeLessThan(500);
    expect(outsideSplash.hp).toBe(500);
    expect(unitRulesFor(reloaded, 1, 'trebuchet').unpacked?.blastRadius).toBe(0.5);
  });

  it('grants Inca +10 pop Houses and Settlements and -15% stone buildings without leaking to Britons or doubling across JSON reload', () => {
    const state = createMatch();
    const britonStartCap = playerFor(state, 1).populationCap;
    const incaStartCap = playerFor(state, 2).populationCap;

    expect(buildingRulesFor(state, 1, 'house').popSupport).toBe(5);
    expect(buildingRulesFor(state, 2, 'house').popSupport).toBe(10);
    expect(buildingRulesFor(state, 2, 'settlement').popSupport).toBe(10);

    // Exact float32-rounded -15% stone prices on Inca stone buildings.
    expect(buildingRulesFor(state, 2, 'town-center').cost.stone).toBe(85);
    expect(buildingRulesFor(state, 2, 'castle').cost.stone).toBe(553);
    expect(buildingRulesFor(state, 2, 'watch-tower').cost.stone).toBe(106);
    expect(buildingRulesFor(state, 2, 'stone-wall').cost.stone).toBe(4);
    expect(buildingRulesFor(state, 2, 'stone-gate').cost.stone).toBe(26);
    expect(buildingRulesFor(state, 1, 'castle').cost.stone).toBe(650);
    expect(buildingRulesFor(state, 1, 'watch-tower').cost.stone).toBe(125);

    // Build an Inca House, Settlement, Watch Tower, and Castle via real villager build commands.
    researchViaBuilding(state, 2, 'feudal-age');
    researchViaBuilding(state, 2, 'castle-age');
    const builder = state.entities.find(e => e.owner === 2 && e.kind === 'villager')!;
    updateVisibility(state);

    const buildAndFinish = (building: BuildingKind, x: number, y: number): Entity => {
      builder.position = { x: x - 1.5, y };
      expect(placementLegal(state, building, { x, y }, 'x', 2).ok).toBe(true);
      const stoneBefore = playerFor(state, 2).stone;
      expect(
        applyCommand(state, { kind: 'build', player: 2, building, builderIds: [builder.id], target: { x, y } }),
      ).toEqual({ ok: true });
      const site = state.entities.at(-1)!;
      for (let i = 0; i < 60 && site.buildProgress !== undefined; i++) stepGame(state);
      expect(site.buildProgress).toBeUndefined();
      expect(stoneBefore - playerFor(state, 2).stone).toBe(buildingRulesFor(state, 2, building).cost.stone);
      return site;
    };

    const house = buildAndFinish('house', 70, 50);
    expect(playerFor(state, 2).populationCap).toBe(incaStartCap + 10);
    const settlement = buildAndFinish('settlement', 76, 50);
    expect(playerFor(state, 2).populationCap).toBe(incaStartCap + 20);
    buildAndFinish('watch-tower', 82, 50);
    buildAndFinish('castle', 88, 56);
    expect(playerFor(state, 2).populationCap).toBe(incaStartCap + 40); // +20 Castle popSupport
    expect(playerFor(state, 1).populationCap).toBe(britonStartCap);

    // JSON save/reload preserves populationCap and discounted costs without double-applying +5 pop or 0.85 stone.
    const reloaded = JSON.parse(JSON.stringify(state)) as GameState;
    activateAutomaticTechnologies(reloaded);
    recalculatePopulation(reloaded);
    expect(playerFor(reloaded, 2).populationCap).toBe(incaStartCap + 40);
    expect(buildingRulesFor(reloaded, 2, 'castle').cost.stone).toBe(553);
    expect(buildingRulesFor(reloaded, 2, 'house').popSupport).toBe(10);
    expect(buildingRulesFor(reloaded, 2, 'settlement').popSupport).toBe(10);

    // Deleting the Settlement & House removes 10 popSupport each immediately.
    expect(applyCommand(reloaded, { kind: 'delete', player: 2, entityIds: [settlement.id] })).toEqual({ ok: true });
    expect(playerFor(reloaded, 2).populationCap).toBe(incaStartCap + 30);
    expect(applyCommand(reloaded, { kind: 'delete', player: 2, entityIds: [house.id] })).toEqual({ ok: true });
    expect(playerFor(reloaded, 2).populationCap).toBe(incaStartCap + 20);
  });

  it('applies Blacksmith infantry attack and armor to Inca Villagers only from Castle Age onward regardless of research order and across JSON reload', () => {
    const state = createMatch();
    const existingIncaVillager = state.entities.find(e => e.owner === 2 && e.kind === 'villager')!;
    const britonVillager = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;

    // Advance both civs to Feudal Age and research Forging + Scale Mail Armor.
    for (const owner of [1, 2] as const) {
      researchViaBuilding(state, owner, 'feudal-age');
      researchViaBuilding(state, owner, 'forging');
      researchViaBuilding(state, owner, 'scale-mail-armor');
    }

    // Feudal Age: Inca infantry gets +1 attack / +1/+1 armor, but Inca Villagers MUST remain at base 3 attack, 0/0 armor!
    expect(attackAmount(unitRulesFor(state, 2, 'dat-unit-2550').attacks, 4)).toBe(5);
    expect(attackAmount(unitRulesForEntity(state, existingIncaVillager).attacks, 4)).toBe(3);
    expect(armorAmount(unitRulesForEntity(state, existingIncaVillager).armors, 4)).toBe(0);
    expect(armorAmount(unitRulesForEntity(state, existingIncaVillager).armors, 3)).toBe(0);

    // JSON save/reload in Feudal keeps Inca villagers unbuffed.
    const feudalReload = JSON.parse(JSON.stringify(state)) as GameState;
    activateAutomaticTechnologies(feudalReload);
    expect(attackAmount(unitRulesFor(feudalReload, 2, 'villager').attacks, 4)).toBe(3);

    // Reaching Castle Age unlocks automatic-474 & automatic-477 retroactively for existing AND new Inca villagers,
    // while Britons villagers stay at 3 attack, 0/0 armor.
    researchViaBuilding(feudalReload, 1, 'castle-age');
    researchViaBuilding(feudalReload, 2, 'castle-age');
    expect(attackAmount(unitRulesFor(feudalReload, 2, 'villager').attacks, 4)).toBe(4);
    expect(armorAmount(unitRulesFor(feudalReload, 2, 'villager').armors, 4)).toBe(1);
    expect(armorAmount(unitRulesFor(feudalReload, 2, 'villager').armors, 3)).toBe(1);
    expect(attackAmount(unitRulesFor(feudalReload, 1, 'villager').attacks, 4)).toBe(3);
    expect(armorAmount(unitRulesFor(feudalReload, 1, 'villager').armors, 4)).toBe(0);

    // Research remaining Blacksmith upgrades AFTER Castle/Imperial Age across another JSON reload.
    researchViaBuilding(feudalReload, 2, 'iron-casting');
    researchViaBuilding(feudalReload, 2, 'chain-mail-armor');
    const castleReload = JSON.parse(JSON.stringify(feudalReload)) as GameState;
    activateAutomaticTechnologies(castleReload);
    researchViaBuilding(castleReload, 2, 'imperial-age');
    researchViaBuilding(castleReload, 2, 'blast-furnace');
    researchViaBuilding(castleReload, 2, 'plate-mail-armor');

    placeEntity(castleReload, 'house', 2, 75, 25);
    const freshIncaVillager = trainUnitAt(castleReload, 2, 'town-center', 'villager', 80, 25);
    const reloadedExisting = castleReload.entities.find(e => e.id === existingIncaVillager.id)!;
    const reloadedBriton = castleReload.entities.find(e => e.id === britonVillager.id)!;

    for (const v of [reloadedExisting, freshIncaVillager]) {
      const rules = unitRulesForEntity(castleReload, v);
      // Base 3 + 1 Forging + 1 Iron Casting + 2 Blast Furnace = 7 melee attack; +3 melee / +4 pierce armor.
      expect(attackAmount(rules.attacks, 4)).toBe(7);
      expect(armorAmount(rules.armors, 4)).toBe(3);
      expect(armorAmount(rules.armors, 3)).toBe(4);
    }
    expect(attackAmount(unitRulesForEntity(castleReload, reloadedBriton).attacks, 4)).toBe(3);

    // Damage verification: buffed Inca villager deals 7 melee damage to a 0-armor Briton villager, taking only max(1, 3 - 3) = 1 back.
    expect(
      computeDamage(unitRulesForEntity(castleReload, freshIncaVillager).attacks, unitRulesForEntity(castleReload, reloadedBriton).armors),
    ).toBe(7);
    expect(
      computeDamage(unitRulesForEntity(castleReload, reloadedBriton).attacks, unitRulesForEntity(castleReload, freshIncaVillager).armors),
    ).toBe(1);
  });

  it('applies Andean Sling, Fabric Shields, and Kamayuk 1-tile melee reach + anti-cavalry bonus across existing and new units and JSON reloads', () => {
    const state = createMatch();
    placeEntity(state, 'house', 2, 75, 20);
    placeEntity(state, 'house', 2, 78, 20);
    researchViaBuilding(state, 2, 'feudal-age');
    researchViaBuilding(state, 2, 'castle-age');

    const slinger = trainUnitAt(state, 2, 'archery-range', 'dat-unit-185', 74, 30);
    const skirm = trainUnitAt(state, 2, 'archery-range', 'skirmisher', 78, 30);
    const kamayuk = trainUnitAt(state, 2, 'castle', 'dat-unit-879', 82, 30);
    const champi = immobilizePassive(state, placeEntity(state, 'dat-unit-2552', 2, 50.0, 60.0));

    // Before Andean Sling: Slinger and Skirmisher have minRange 1 and hold fire at point-blank (0.65 center distance).
    slinger.position = { x: 40.0, y: 50.0 };
    skirm.position = { x: 40.0, y: 54.0 };
    const closeFoe1 = immobilizePassive(state, placeEntity(state, 'villager', 1, 40.65, 50.0));
    const closeFoe2 = immobilizePassive(state, placeEntity(state, 'villager', 1, 40.65, 54.0));
    for (const foe of [closeFoe1, closeFoe2]) {
      foe.hp = foe.maxHp = 200;
    }
    updateVisibility(state);
    expect(applyCommand(state, { kind: 'order', player: 2, entityIds: [slinger.id], target: closeFoe1.position, targetId: closeFoe1.id }).ok).toBe(true);
    expect(applyCommand(state, { kind: 'order', player: 2, entityIds: [skirm.id], target: closeFoe2.position, targetId: closeFoe2.id }).ok).toBe(true);
    run(state, 30);
    expect(closeFoe1.hp).toBe(200);
    expect(closeFoe2.hp).toBe(200);

    // Research Andean Sling: minRange -> 0 on Skirmisher, Elite Skirmisher, and Slinger; Slinger pierce attack 4 -> 5.
    researchViaBuilding(state, 2, 'andean-sling');
    expect(unitRulesForEntity(state, slinger).minRange).toBe(0);
    expect(unitRulesForEntity(state, skirm).minRange).toBe(0);
    expect(unitRulesFor(state, 2, 'elite-skirmisher').minRange).toBe(0);
    expect(attackAmount(unitRulesForEntity(state, slinger).attacks, 3)).toBe(5);

    // Both point-blank shooters now loose projectiles and damage their adjacent foes!
    expect(applyCommand(state, { kind: 'order', player: 2, entityIds: [slinger.id], target: closeFoe1.position, targetId: closeFoe1.id }).ok).toBe(true);
    expect(applyCommand(state, { kind: 'order', player: 2, entityIds: [skirm.id], target: closeFoe2.position, targetId: closeFoe2.id }).ok).toBe(true);
    run(state, 40);
    expect(closeFoe1.hp).toBeLessThan(200);
    expect(closeFoe2.hp).toBeLessThan(200);

    // Kamayuk 1-tile melee reach + anti-cavalry bonus: stands at x=50.8 behind friendly Champi blocker at x=50.0
    // and strikes enemy Knight at x=49.45 without moving, dealing (7 - 2) + 8 = 13 damage!
    champi.position = { x: 50.0, y: 60.0 };
    kamayuk.position = { x: 50.8, y: 60.0 };
    const enemyKnight = immobilizePassive(state, placeEntity(state, 'knight', 1, 49.45, 60.0));
    enemyKnight.hp = enemyKnight.maxHp = 300;
    updateVisibility(state);
    expect(
      applyCommand(state, { kind: 'order', player: 2, entityIds: [kamayuk.id], target: enemyKnight.position, targetId: enemyKnight.id }),
    ).toEqual({ ok: true });
    run(state, 20);
    expect(kamayuk.position.x).toBeCloseTo(50.8, 6);
    expect(300 - enemyKnight.hp).toBe(13);

    // Advance to Imperial Age, stack full Blacksmith + Fletching/Bodkin/Bracer + Elite Kamayuk + Fabric Shields, and reload JSON.
    researchViaBuilding(state, 2, 'imperial-age');
    for (const tech of [
      'fletching',
      'bodkin-arrow',
      'bracer',
      'forging',
      'iron-casting',
      'blast-furnace',
      'scale-mail-armor',
      'chain-mail-armor',
      'plate-mail-armor',
      'elite-kamayuk',
      'fabric-shields',
    ]) {
      researchViaBuilding(state, 2, tech);
    }

    const reloaded = JSON.parse(JSON.stringify(state)) as GameState;
    activateAutomaticTechnologies(reloaded);

    const freshEliteKamayuk = trainUnitAt(reloaded, 2, 'castle', 'dat-unit-881', 86, 30);
    const freshSlinger = trainUnitAt(reloaded, 2, 'archery-range', 'dat-unit-185', 86, 36);
    const freshChampi = trainUnitAt(reloaded, 2, 'barracks', 'dat-unit-2554', 86, 42);
    const promotedKamayuk = reloaded.entities.find(e => e.id === kamayuk.id)!;
    const existingSlingerReloaded = reloaded.entities.find(e => e.id === slinger.id)!;

    // Elite Kamayuk (existing promoted + newly trained): base 1/1 armor + 3/4 BS + 1/2 Fabric Shields = 5 melee / 7 pierce armor;
    // base 8 melee + 4 BS = 12 melee attack, +12 anti-cavalry -> deals (12 - 2) + 12 = 22 damage per strike vs base Knight!
    for (const k of [promotedKamayuk, freshEliteKamayuk]) {
      expect(k.kind).toBe('dat-unit-881');
      const rules = unitRulesForEntity(reloaded, k);
      expect(rules.range).toBe(1);
      expect(attackAmount(rules.attacks, 4)).toBe(12);
      expect(attackAmount(rules.attacks, 8)).toBe(12);
      expect(armorAmount(rules.armors, 4)).toBe(5);
      expect(armorAmount(rules.armors, 3)).toBe(7);
      expect(computeDamage(rules.attacks, unitRulesFor(reloaded, 1, 'knight').armors)).toBe(22);
    }

    // Slinger (existing + newly trained): minRange 0; pierce attack 4 + 1 Andean Sling + 3 BS = 8; armor 0/0 + 1/2 Fabric Shields = 1/2.
    for (const s of [existingSlingerReloaded, freshSlinger]) {
      const rules = unitRulesForEntity(reloaded, s);
      expect(rules.minRange).toBe(0);
      expect(attackAmount(rules.attacks, 3)).toBe(8);
      expect(armorAmount(rules.armors, 4)).toBe(1);
      expect(armorAmount(rules.armors, 3)).toBe(2);
    }

    // Elite Champi Warrior: base 0/4 armor + 3/4 BS + 1/2 Fabric Shields = 4 melee / 10 pierce armor.
    const champiRules = unitRulesForEntity(reloaded, freshChampi);
    expect(armorAmount(champiRules.armors, 4)).toBe(4);
    expect(armorAmount(champiRules.armors, 3)).toBe(10);
  });

  it('prevents stat doubling on duplicate deserialized researched keys and guards against non-finite tech effect amounts', () => {
    const state = createMatch();
    playerFor(state, 1).age = 3;
    playerFor(state, 2).age = 3;
    activateAutomaticTechnologies(state);
    playerFor(state, 1).researched.push('fletching', 'bodkin-arrow', 'bracer', 'yeomen', 'warwolf');
    playerFor(state, 2).researched.push('forging', 'scale-mail-armor', 'andean-sling', 'fabric-shields');
    activateAutomaticTechnologies(state);

    const cleanLongbow = structuredClone(unitRulesFor(state, 1, 'elite-longbowman'));
    const cleanKeep = structuredClone(buildingRulesFor(state, 1, 'keep'));
    const cleanTreb = structuredClone(unitRulesFor(state, 1, 'trebuchet'));
    const cleanHouse = structuredClone(buildingRulesFor(state, 2, 'house'));
    const cleanCastle = structuredClone(buildingRulesFor(state, 2, 'castle'));
    const cleanKamayuk = structuredClone(unitRulesFor(state, 2, 'dat-unit-881'));
    const britonVillager = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
    const carcass = placeEntity(state, 'sheep', 1, 20, 20);
    Object.assign(carcass, { dead: true, amount: 100, resourceKind: 'food', decayTicks: 10000 });
    const cleanShepherdRate = rateOn(state, britonVillager, carcass);
    const cleanCarry = holdOf(state, britonVillager, carcass);

    // Simulate a corrupted/duplicated JSON save array containing repeated automatic and paid tech keys.
    const duplicated = JSON.parse(JSON.stringify(state)) as GameState;
    playerFor(duplicated, 1).researched.push(
      'automatic-383',
      'automatic-381',
      'automatic-382',
      'automatic-403',
      'fletching',
      'yeomen',
      'warwolf',
    );
    playerFor(duplicated, 2).researched.push(
      'automatic-495',
      'automatic-519',
      'automatic-158',
      'automatic-474',
      'automatic-477',
      'forging',
      'fabric-shields',
    );

    withRulesCache(() => {
      expect(unitRulesFor(duplicated, 1, 'elite-longbowman')).toEqual(cleanLongbow);
      expect(buildingRulesFor(duplicated, 1, 'keep')).toEqual(cleanKeep);
      expect(unitRulesFor(duplicated, 1, 'trebuchet').unpacked).toEqual(cleanTreb.unpacked);
      expect(buildingRulesFor(duplicated, 2, 'house')).toEqual(cleanHouse);
      expect(buildingRulesFor(duplicated, 2, 'castle')).toEqual(cleanCastle);
      expect(unitRulesFor(duplicated, 2, 'dat-unit-881')).toEqual(cleanKamayuk);
    });
    const dupVillager = duplicated.entities.find(e => e.id === britonVillager.id)!;
    const dupCarcass = duplicated.entities.find(e => e.id === carcass.id)!;
    expect(rateOn(duplicated, dupVillager, dupCarcass)).toBe(cleanShepherdRate);
    expect(holdOf(duplicated, dupVillager, dupCarcass)).toBe(cleanCarry);

    // Malformed non-finite effect amounts (NaN / Infinity) leave unit, building, cost, and player attributes finite.
    duplicated.rules.technologies['nan-fixture'] = {
      techId: 99991,
      name: 'NaN fixture',
      researchedAt: 'castle',
      requiresAge: 0,
      researchSeconds: 0.1,
      cost: { food: 0, wood: 0, gold: 0, stone: 0 },
      effects: [
        eff('elite-longbowman', 'range', Number.NaN, 'add'),
        eff('elite-longbowman', 'attack', Number.POSITIVE_INFINITY, 'add', 3),
        eff('town-center', 'woodCost', Number.NaN, 'multiply'),
        { resource: 'farmFoodAmount', operation: 'add', amount: Number.NaN },
      ],
    };
    playerFor(duplicated, 1).researched.push('nan-fixture');
    expect(unitRulesFor(duplicated, 1, 'elite-longbowman').range).toBe(cleanLongbow.range);
    expect(attackAmount(unitRulesFor(duplicated, 1, 'elite-longbowman').attacks, 3)).toBe(
      attackAmount(cleanLongbow.attacks, 3),
    );
    expect(buildingRulesFor(duplicated, 1, 'town-center').cost.wood).toBe(138);
    expect(Number.isFinite(playerAttributeFor(duplicated, 1, 'farmFoodAmount') ?? 0)).toBe(true);
  });
});
