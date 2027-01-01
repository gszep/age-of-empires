import { describe, expect, it, vi } from 'vitest';
import { addNode, createGame } from '../sim/game';
import type { Entity, GameState } from '../sim/types';
import type { ContentAssets, ImportedEntity, UiAssets } from './assets';
import { Hud, type SelectionInfo } from './hud';
import { skinFamilies, type SkinFamily } from './skins';
import { artKey, chooseAnimation, portraitIconId } from './sprites';
import { fakeAssets } from './test-helpers/sprite-assets';

function makeImportedEntity(iconId: number | undefined, extra: Partial<ImportedEntity> = {}): ImportedEntity {
  return {
    category: 'unit',
    ...(iconId !== undefined ? { iconId } : {}),
    animations: {},
    atlases: {},
    ...extra,
  };
}

/** Synthetic imported content assets carrying all DAT male & female villager task icons. */
function villagerPortraitAssets(): ContentAssets {
  const assets = fakeAssets();
  const entities: Record<string, ImportedEntity> = {
    villager: makeImportedEntity(15, { text: { name: 'Villager (Male)' } }),
    'villager-builder': makeImportedEntity(330, { category: 'unit-variant', text: { name: 'Builder' } }),
    'villager-farmer': makeImportedEntity(332, { category: 'unit-variant', text: { name: 'Farmer' } }),
    'villager-fisher': makeImportedEntity(332, { category: 'unit-variant', text: { name: 'Fisherman' } }),
    'villager-forager': makeImportedEntity(332, { category: 'unit-variant', text: { name: 'Forager' } }),
    'villager-goldminer': makeImportedEntity(334, { category: 'unit-variant', text: { name: 'Gold Miner' } }),
    'villager-hunter': makeImportedEntity(332, { category: 'unit-variant', text: { name: 'Hunter' } }),
    'villager-lumberjack': makeImportedEntity(339, { category: 'unit-variant', text: { name: 'Lumberjack' } }),
    'villager-shepherd': makeImportedEntity(332, { category: 'unit-variant', text: { name: 'Shepherd' } }),
    'villager-stonemason': makeImportedEntity(336, { category: 'unit-variant', text: { name: 'Stone Miner' } }),
    'villager-female': makeImportedEntity(16, {
      skinOf: 'villager', skin: 'female', chance: 50, text: { name: 'Villager (Female)' },
    }),
    'villager-female-builder': makeImportedEntity(329, {
      category: 'unit-variant', skinOf: 'villager-builder', skin: 'female', text: { name: 'Builder' },
    }),
    'villager-female-farmer': makeImportedEntity(331, {
      category: 'unit-variant', skinOf: 'villager-farmer', skin: 'female', text: { name: 'Farmer' },
    }),
    'villager-female-fisher': makeImportedEntity(331, {
      category: 'unit-variant', skinOf: 'villager-fisher', skin: 'female', text: { name: 'Fisherman' },
    }),
    'villager-female-forager': makeImportedEntity(331, {
      category: 'unit-variant', skinOf: 'villager-forager', skin: 'female', text: { name: 'Forager' },
    }),
    'villager-female-goldminer': makeImportedEntity(333, {
      category: 'unit-variant', skinOf: 'villager-goldminer', skin: 'female', text: { name: 'Gold Miner' },
    }),
    'villager-female-hunter': makeImportedEntity(331, {
      category: 'unit-variant', skinOf: 'villager-hunter', skin: 'female', text: { name: 'Hunter' },
    }),
    'villager-female-lumberjack': makeImportedEntity(338, {
      category: 'unit-variant', skinOf: 'villager-lumberjack', skin: 'female', text: { name: 'Lumberjack' },
    }),
    'villager-female-shepherd': makeImportedEntity(331, {
      category: 'unit-variant', skinOf: 'villager-shepherd', skin: 'female', text: { name: 'Shepherd' },
    }),
    'villager-female-stonemason': makeImportedEntity(335, {
      category: 'unit-variant', skinOf: 'villager-stonemason', skin: 'female', text: { name: 'Stone Miner' },
    }),
    militia: makeImportedEntity(8, { text: { name: 'Militia' } }),
    monk: makeImportedEntity(33, { text: { name: 'Monk' } }),
    'monk-relic': makeImportedEntity(33, { category: 'relic-carrier', text: { name: 'Monk with Relic' } }),
    trebuchet: makeImportedEntity(29, { text: { name: 'Trebuchet (Packed)' } }),
    'trebuchet-unpacked': makeImportedEntity(28, { category: 'unit-variant', text: { name: 'Trebuchet' } }),
    'town-center': makeImportedEntity(28, { category: 'building', text: { name: 'Town Center' } }),
    'palisade-gate-y': makeImportedEntity(44, { category: 'building', text: { name: 'Palisade Gate (down.)' } }),
  };
  assets.entities = entities;
  assets.skins = skinFamilies(entities);
  return assets;
}

function villagerWithSkin(state: GameState, assets: ContentAssets, wantFemale: boolean): Entity {
  const salt = state.matchSeed ?? 0;
  for (let id = 1; id <= 500; id++) {
    const candidate: Entity = {
      id, kind: 'villager', owner: 1, position: { x: 20, y: 20 },
      hp: 25, maxHp: 25, radius: 0.25, activity: 'idle', order: { kind: 'idle' },
    };
    const isFemale = artKey(assets, candidate, 'villager', salt) === 'villager-female';
    if (isFemale === wantFemale) return candidate;
  }
  throw new Error(`no villager id matched female=${wantFemale}`);
}

describe('female and task-specific villager HUD portraits (#407)', () => {
  it('selects matching female vs male idle and task-specific iconIds from the same skin roll as sprites', () => {
    const state = createGame(407);
    const assets = villagerPortraitAssets();
    const female = villagerWithSkin(state, assets, true);
    const male = villagerWithSkin(state, assets, false);

    // Idle base villager: female 16 vs male 15
    expect(portraitIconId(assets, state, female)).toBe(16);
    expect(portraitIconId(assets, state, male)).toBe(15);

    const tree = addNode(state, 'tree', { x: 22, y: 20 });
    const berries = addNode(state, 'berries', { x: 23, y: 20 });
    const gold = addNode(state, 'gold', { x: 24, y: 20 });
    const stone = addNode(state, 'stone', { x: 25, y: 20 });
    const fish = addNode(state, 'fish', { x: 26, y: 20 });
    const farm: Entity = {
      id: state.nextId++, kind: 'farm', owner: 1, position: { x: 27, y: 20 },
      hp: 480, maxHp: 480, radius: 1.5, activity: 'idle', order: { kind: 'idle' },
      resourceKind: 'food', amount: 175,
    };
    const houseFoundation: Entity = {
      id: state.nextId++, kind: 'house', owner: 1, position: { x: 28, y: 20 },
      hp: 10, maxHp: 550, radius: 1, activity: 'idle', order: { kind: 'idle' },
      buildProgress: 0.2,
    };
    const sheep: Entity = {
      id: state.nextId++, kind: 'sheep', owner: 1, position: { x: 29, y: 20 },
      hp: 7, maxHp: 7, radius: 0.25, activity: 'idle', order: { kind: 'idle' },
      resourceKind: 'food', amount: 100,
    };
    const deerCarcass: Entity = {
      id: state.nextId++, kind: 'deer', owner: 0, position: { x: 30, y: 20 },
      hp: 0, maxHp: 5, radius: 0.25, dead: true, activity: 'idle', order: { kind: 'idle' },
      resourceKind: 'food', amount: 140,
    };
    state.entities.push(farm, houseFoundation, sheep, deerCarcass);

    const taskCases: Array<{
      label: string;
      order: Entity['order'];
      activity: Entity['activity'];
      femaleKey: string;
      femaleIcon: number;
      maleKey: string;
      maleIcon: number;
    }> = [
      { label: 'builder', order: { kind: 'build', targetId: houseFoundation.id }, activity: 'building',
        femaleKey: 'villager-female-builder', femaleIcon: 329, maleKey: 'villager-builder', maleIcon: 330 },
      { label: 'repairer', order: { kind: 'repair', targetId: farm.id }, activity: 'repairing',
        femaleKey: 'villager-female-builder', femaleIcon: 329, maleKey: 'villager-builder', maleIcon: 330 },
      { label: 'forager', order: { kind: 'gather', targetId: berries.id }, activity: 'gathering',
        femaleKey: 'villager-female-forager', femaleIcon: 331, maleKey: 'villager-forager', maleIcon: 332 },
      { label: 'farmer', order: { kind: 'gather', targetId: farm.id }, activity: 'gathering',
        femaleKey: 'villager-female-farmer', femaleIcon: 331, maleKey: 'villager-farmer', maleIcon: 332 },
      { label: 'fisher', order: { kind: 'gather', targetId: fish.id }, activity: 'gathering',
        femaleKey: 'villager-female-fisher', femaleIcon: 331, maleKey: 'villager-fisher', maleIcon: 332 },
      { label: 'shepherd', order: { kind: 'gather', targetId: sheep.id }, activity: 'gathering',
        femaleKey: 'villager-female-shepherd', femaleIcon: 331, maleKey: 'villager-shepherd', maleIcon: 332 },
      { label: 'hunter (gathering)', order: { kind: 'gather', targetId: deerCarcass.id }, activity: 'gathering',
        femaleKey: 'villager-female-hunter', femaleIcon: 331, maleKey: 'villager-hunter', maleIcon: 332 },
      { label: 'goldminer', order: { kind: 'gather', targetId: gold.id }, activity: 'gathering',
        femaleKey: 'villager-female-goldminer', femaleIcon: 333, maleKey: 'villager-goldminer', maleIcon: 334 },
      { label: 'stonemason', order: { kind: 'gather', targetId: stone.id }, activity: 'gathering',
        femaleKey: 'villager-female-stonemason', femaleIcon: 335, maleKey: 'villager-stonemason', maleIcon: 336 },
      { label: 'lumberjack', order: { kind: 'gather', targetId: tree.id }, activity: 'gathering',
        femaleKey: 'villager-female-lumberjack', femaleIcon: 338, maleKey: 'villager-lumberjack', maleIcon: 339 },
    ];

    for (const tc of taskCases) {
      const f: Entity = { ...female, order: tc.order, activity: tc.activity };
      const m: Entity = { ...male, order: tc.order, activity: tc.activity };
      const salt = state.matchSeed ?? 0;
      expect(artKey(assets, f, chooseAnimation(state, f).key, salt), tc.label).toBe(tc.femaleKey);
      expect(artKey(assets, m, chooseAnimation(state, m).key, salt), tc.label).toBe(tc.maleKey);
      expect(portraitIconId(assets, state, f), `female ${tc.label}`).toBe(tc.femaleIcon);
      expect(portraitIconId(assets, state, m), `male ${tc.label}`).toBe(tc.maleIcon);
    }
  });

  it('resolves civilization-profile skins, falls back to the skinned base icon if a task lacks one, and handles non-villagers cleanly', () => {
    const state = createGame(99);
    const assets = villagerPortraitAssets();
    const female = villagerWithSkin(state, assets, true);
    const tree = addNode(state, 'tree', { x: 22, y: 20 });

    // If a task variant entry has no iconId of its own, falls back to `villager-female` (16), never male `villager` (15).
    delete assets.entities['villager-female-lumberjack'].iconId;
    const choppingFemale: Entity = { ...female, order: { kind: 'gather', targetId: tree.id }, activity: 'gathering' };
    expect(portraitIconId(assets, state, choppingFemale)).toBe(16);

    // Civilization-qualified entities & skin maps work identically (including seats 3..5).
    const civEntities: Record<string, ImportedEntity> = {
      villager: makeImportedEntity(15),
      'villager-female': makeImportedEntity(16, { skinOf: 'villager', skin: 'female', chance: 50 }),
    };
    assets.civilizationForOwner = owner => owner === 4 ? 'incas' : undefined;
    assets.civilizationSkins = { incas: skinFamilies(civEntities) as Map<string, SkinFamily[]> };
    assets.entities['civilizations/incas/villager'] = civEntities.villager;
    assets.entities['civilizations/incas/villager-female'] = { ...civEntities['villager-female'], iconId: 416 };
    expect(portraitIconId(assets, state, { ...female, owner: 4 })).toBe(416);

    // Packed vs unpacked trebuchet, buildings, resources, and open-content (undefined assets).
    const treb: Entity = {
      id: 70, kind: 'trebuchet', owner: 1, position: { x: 10, y: 10 },
      hp: 150, maxHp: 150, radius: 0.5, activity: 'idle', order: { kind: 'idle' },
    };
    expect(portraitIconId(assets, state, treb)).toBe(29);
    expect(portraitIconId(assets, state, { ...treb, unpacked: true })).toBe(28);
    const gateY: Entity = {
      id: 71, kind: 'palisade-gate', owner: 1, position: { x: 12, y: 12 },
      hp: 400, maxHp: 400, radius: 1, footprint: { x: 0.5, y: 2 }, activity: 'idle', order: { kind: 'idle' },
    };
    expect(portraitIconId(assets, state, gateY)).toBe(44);
    expect(portraitIconId(assets, state, tree)).toBeUndefined();
    expect(portraitIconId(undefined, state, female)).toBeUndefined();
  });

  it('renders female and male portrait URLs into both single-selection and multi-selection HUD panels', () => {
    const state = createGame(2989336821);
    const assets = villagerPortraitAssets();
    const ui: UiAssets = {
      base: '/imported/aoe2/ui/',
      layouts: {
        commandpanel: {
          viewPort: { xorigin: 0, yorigin: 0, width: 400, height: 200 },
          widgets: [{
            Name: 'BackgroundRight',
            ViewPort: { xorigin: 0, yorigin: 0, width: 400, height: 200, alignment: 'TopLeft' },
            ChildWidgets: [
              { Name: 'Clipped', ViewPort: { xorigin: 0, yorigin: 0, width: 400, height: 200, alignment: 'TopLeft' } },
              { Name: 'ObjectName', ViewPort: { xorigin: 10, yorigin: 4, width: 200, height: 24, alignment: 'TopLeft' } },
              { Name: 'ObjectImage', ViewPort: { xorigin: 10, yorigin: 32, width: 80, height: 80, alignment: 'TopLeft' } },
              { Name: 'HPProgress', ViewPort: { xorigin: 10, yorigin: 116, width: 80, height: 10, alignment: 'TopLeft' } },
              { Name: 'ObjectHealth', ViewPort: { xorigin: 10, yorigin: 130, width: 80, height: 20, alignment: 'TopLeft' } },
            ],
          }],
        },
      },
      materials: {
        UnitIcons01550730: { type: 'Atlas', blend: 'InverseAlpha', texture: 'icons/male-idle.png' },
        UnitIcons01650730: { type: 'Atlas', blend: 'InverseAlpha', texture: 'icons/female-idle.png' },
        UnitIcons33850730: { type: 'Atlas', blend: 'InverseAlpha', texture: 'icons/female-lumberjack.png' },
        UnitIcons33950730: { type: 'Atlas', blend: 'InverseAlpha', texture: 'icons/male-lumberjack.png' },
      },
      icons: {
        Units: {
          '015': 'UnitIcons01550730',
          '016': 'UnitIcons01650730',
          '338': 'UnitIcons33850730',
          '339': 'UnitIcons33950730',
        },
        Buildings: {},
        Techs: {},
      },
    };

    const female = villagerWithSkin(state, assets, true);
    const male = villagerWithSkin(state, assets, false);
    const tree = addNode(state, 'tree', { x: 22, y: 20 });

    const selectionPanel = {
      innerHTML: '',
      querySelectorAll: () => [] as HTMLElement[],
      querySelector: () => null,
    };
    const panelWrapper = {
      style: { display: '' },
      classList: { toggle: vi.fn() },
    };
    const hideTooltip = vi.fn();
    const fakeHud = Object.create(Hud.prototype) as Hud;
    Object.assign(fakeHud as unknown as Record<string, unknown>, {
      ui,
      playerColors: undefined,
      selectionPanel,
      lastSelectionIdentity: '',
      lastQueueSignature: '',
      commandTooltip: { hide: hideTooltip },
      setTrainingQueue: vi.fn(),
      root: {
        querySelector: (selector: string) => selector === '#selection-panel' ? panelWrapper : null,
      },
    });

    // 1. Single female villager selection renders female portrait URL, never male.
    const femaleIcon = fakeHud.iconFor('Units', portraitIconId(assets, state, female), female.owner);
    expect(femaleIcon).toBe("url('/imported/aoe2/ui/icons/female-idle.png')");
    const singleInfo: SelectionInfo = {
      name: 'Villager',
      icon: femaleIcon,
      hp: 25,
      maxHp: 25,
      details: [],
    };
    fakeHud.setSelection(singleInfo);
    expect(selectionPanel.innerHTML).toContain("url('/imported/aoe2/ui/icons/female-idle.png')");
    expect(selectionPanel.innerHTML).not.toContain("icons/male-idle.png");

    // 2. Multi-selection with a female villager and a male lumberjack renders each member's matching portrait.
    const maleLumberjack: Entity = { ...male, order: { kind: 'gather', targetId: tree.id }, activity: 'gathering' };
    const groupInfo: SelectionInfo = {
      name: 'Villager',
      icon: femaleIcon,
      hp: 25,
      maxHp: 25,
      details: ['2 selected'],
      members: [
        {
          id: female.id,
          name: 'Villager',
          icon: fakeHud.iconFor('Units', portraitIconId(assets, state, female), female.owner),
          hp: 25,
          maxHp: 25,
        },
        {
          id: maleLumberjack.id,
          name: 'Lumberjack',
          icon: fakeHud.iconFor('Units', portraitIconId(assets, state, maleLumberjack), maleLumberjack.owner),
          hp: 25,
          maxHp: 25,
        },
      ],
    };
    fakeHud.setSelection(groupInfo);
    expect(selectionPanel.innerHTML).toContain("url('/imported/aoe2/ui/icons/female-idle.png')");
    expect(selectionPanel.innerHTML).toContain("url('/imported/aoe2/ui/icons/male-lumberjack.png')");

    // 3. When the selected female villager begins chopping wood, her group portrait updates to female-lumberjack.
    const femaleLumberjack: Entity = { ...female, order: { kind: 'gather', targetId: tree.id }, activity: 'gathering' };
    hideTooltip.mockClear();
    fakeHud.setSelection({
      ...groupInfo,
      members: [
        {
          id: femaleLumberjack.id,
          name: 'Lumberjack',
          icon: fakeHud.iconFor('Units', portraitIconId(assets, state, femaleLumberjack), femaleLumberjack.owner),
          hp: 25,
          maxHp: 25,
        },
        groupInfo.members![1],
      ],
    });
    expect(selectionPanel.innerHTML).toContain("url('/imported/aoe2/ui/icons/female-lumberjack.png')");
    expect(selectionPanel.innerHTML).not.toContain('female-idle.png');
    expect(hideTooltip).toHaveBeenCalledTimes(1);
  });
});
