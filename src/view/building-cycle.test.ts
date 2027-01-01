import { describe, expect, it } from 'vitest';
import { createGame } from '../sim/game';
import type { BuildingKind, Entity, GameState, PlayerId } from '../sim/types';
import type { HotkeyProfile } from './assets';
import {
  cycleIdleMilitary,
  cycleOwnedBuilding,
  DEFAULT_BUILDING_KEYS,
  isIdleMilitaryUnit,
  listIdleMilitary,
  listOwnedCompletedBuildings,
  matchBuildingHotkey,
  matchGotoTownCenterHotkey,
  matchIdleMilitaryHotkey,
  selectAllOwnedBuildings,
} from './building-cycle';

function spawnEntity(
  state: GameState,
  kind: Entity['kind'],
  owner: PlayerId | 0,
  x: number,
  y: number,
  extra: Partial<Entity> = {},
): Entity {
  const entity: Entity = {
    id: state.nextId++,
    kind,
    owner,
    position: { x, y },
    hp: 100,
    maxHp: 100,
    radius: 0.5,
    activity: 'idle',
    order: { kind: 'idle' },
    ...extra,
  };
  state.entities.push(entity);
  return entity;
}

describe('AoE2:DE deterministic building-type cycling', () => {
  it('cycles completed owned buildings in ascending ID order regardless of state.entities array order, wrapping cleanly and skipping foundations/dead/enemies', () => {
    const state = createGame(350);
    state.entities = [];

    // Allocate IDs in ascending order, then shuffle state.entities to verify strict ascending-ID cycling!
    const tc1 = spawnEntity(state, 'town-center', 1, 20, 20);
    const tc2 = spawnEntity(state, 'town-center', 1, 40, 25);
    const tc3 = spawnEntity(state, 'town-center', 1, 60, 30);
    const tcFoundation = spawnEntity(state, 'town-center', 1, 80, 35, { buildProgress: 0.5 });
    const tcDead = spawnEntity(state, 'town-center', 1, 90, 35, { dead: true });
    const tcEnemy = spawnEntity(state, 'town-center', 2, 100, 35);

    state.entities = [tcEnemy, tc3, tcFoundation, tc1, tcDead, tc2];

    expect(listOwnedCompletedBuildings(state, 1, 'town-center').map(b => b.id)).toEqual([
      tc1.id,
      tc2.id,
      tc3.id,
    ]);

    // Nothing selected -> picks lowest ID (tc1)
    const step1 = cycleOwnedBuilding(state, 1, 'town-center', []);
    expect(step1?.id).toBe(tc1.id);
    expect(step1?.position).toEqual({ x: 20, y: 20 });

    // tc1 selected -> advances to tc2
    const step2 = cycleOwnedBuilding(state, 1, 'town-center', [tc1.id]);
    expect(step2?.id).toBe(tc2.id);
    expect(step2?.position).toEqual({ x: 40, y: 25 });

    // tc2 selected -> advances to tc3
    const step3 = cycleOwnedBuilding(state, 1, 'town-center', [tc2.id]);
    expect(step3?.id).toBe(tc3.id);
    expect(step3?.position).toEqual({ x: 60, y: 30 });

    // tc3 selected -> wraps around to tc1
    const step4 = cycleOwnedBuilding(state, 1, 'town-center', [tc3.id]);
    expect(step4?.id).toBe(tc1.id);

    // After Select-All ([tc1, tc2, tc3]), cycling wraps cleanly back to tc1
    expect(cycleOwnedBuilding(state, 1, 'town-center', [tc1.id, tc2.id, tc3.id])?.id).toBe(tc1.id);

    // Destroy tc2 -> cycling from tc1 skips directly to tc3
    tc2.dead = true;
    expect(cycleOwnedBuilding(state, 1, 'town-center', [tc1.id])?.id).toBe(tc3.id);
  });

  it('cycles every standard AoE2:DE production and tech building kind independently and returns undefined when none are completed', () => {
    const state = createGame(351);
    state.entities = [];
    const kinds: readonly BuildingKind[] = [
      'barracks',
      'archery-range',
      'stable',
      'siege-workshop',
      'blacksmith',
      'market',
      'monastery',
      'university',
      'castle',
      'dock',
    ];

    for (const kind of kinds) {
      expect(cycleOwnedBuilding(state, 1, kind, [])).toBeUndefined();
      const foundation = spawnEntity(state, kind, 1, 10, 10, { buildProgress: 0.25 });
      expect(cycleOwnedBuilding(state, 1, kind, [foundation.id])).toBeUndefined();

      const first = spawnEntity(state, kind, 1, 20, 20);
      const second = spawnEntity(state, kind, 1, 30, 30);
      expect(cycleOwnedBuilding(state, 1, kind, [])?.id).toBe(first.id);
      expect(cycleOwnedBuilding(state, 1, kind, [first.id])?.id).toBe(second.id);
      expect(cycleOwnedBuilding(state, 1, kind, [second.id])?.id).toBe(first.id);
    }
  });
});

describe('AoE2:DE idle military classifier & cycling consistency', () => {
  it('includes living non-garrisoned idle combat/monk/siege units while excluding villagers, trade, fishing, transports, kings, relic-monks, busy units, and buildings', () => {
    const state = createGame(352);
    state.entities = [];

    // Included idle military units
    const militia = spawnEntity(state, 'militia', 1, 20, 20);
    const archer = spawnEntity(state, 'archer', 1, 22, 20);
    const monkIdle = spawnEntity(state, 'monk', 1, 24, 20);
    const packedTreb = spawnEntity(state, 'trebuchet', 1, 26, 20, { unpacked: false });
    const galley = spawnEntity(state, 'galley', 1, 28, 20);

    // Excluded entities
    const villager = spawnEntity(state, 'villager', 1, 30, 20);
    const femaleVil = spawnEntity(state, 'villager-female' as Entity['kind'], 1, 31, 20);
    const convertedWorker = spawnEntity(state, 'militia', 1, 32, 20, {
      convertedRules: { ...state.rules.units.villager, datClass: 4 },
    });
    const tradeCart = spawnEntity(state, 'trade-cart', 1, 33, 20);
    const tradeCog = spawnEntity(state, 'trade-cog', 1, 34, 20);
    const fishingShip = spawnEntity(state, 'fishing-ship', 1, 35, 20);
    const transportShip = spawnEntity(state, 'transport-ship', 1, 36, 20);
    const king = spawnEntity(state, 'king', 1, 37, 20);
    const sheep = spawnEntity(state, 'sheep', 1, 38, 20);
    const relicObj = spawnEntity(state, 'relic', 0, 39, 20);
    const relicMonk = spawnEntity(state, 'monk', 1, 40, 20, { relics: [relicObj] });
    const unpackingTreb = spawnEntity(state, 'trebuchet', 1, 41, 20, { packingTicks: 10 });
    const movingArcher = spawnEntity(state, 'archer', 1, 42, 20, {
      order: { kind: 'move', target: { x: 50, y: 50 } },
    });
    const deadArcher = spawnEntity(state, 'archer', 1, 43, 20, { dead: true });
    const enemyArcher = spawnEntity(state, 'archer', 2, 44, 20);
    const garrisonedSoldier = spawnEntity(state, 'militia', 1, 45, 20);
    const castle = spawnEntity(state, 'castle', 1, 46, 20, { garrison: [garrisonedSoldier] });

    for (const excluded of [
      villager,
      femaleVil,
      convertedWorker,
      tradeCart,
      tradeCog,
      fishingShip,
      transportShip,
      king,
      sheep,
      relicObj,
      relicMonk,
      unpackingTreb,
      movingArcher,
      deadArcher,
      enemyArcher,
      castle,
    ]) {
      expect(isIdleMilitaryUnit(state, 1, excluded), excluded.kind).toBe(false);
    }

    // Shuffle state.entities to confirm deterministic ascending-ID ordering
    state.entities.reverse();

    const listed = listIdleMilitary(state, 1);
    const expectedIds = [militia.id, archer.id, monkIdle.id, packedTreb.id, galley.id];
    expect(listed.map(e => e.id)).toEqual(expectedIds);
    expect(listed.map(e => e.id)).not.toContain(garrisonedSoldier.id);

    // Shift+, (selectAll: true) and , (single cycle) agree 100% on the exact same unit list!
    const allResult = cycleIdleMilitary(state, 1, [], { selectAll: true })!;
    expect(allResult.ids).toEqual(expectedIds);
    expect(allResult.id).toBe(militia.id);

    const visited: number[] = [];
    let currentSel: number[] = [];
    for (let i = 0; i < expectedIds.length + 1; i++) {
      const step = cycleIdleMilitary(state, 1, currentSel)!;
      visited.push(step.id);
      currentSel = step.ids;
    }
    expect(visited).toEqual([...expectedIds, militia.id]);
  });

  it('matches comma, Shift+comma (<), and H hotkeys across open-content defaults and owned Left-Handed profiles', () => {
    const key = (
      k: string,
      mods: { code?: string; shiftKey?: boolean; ctrlKey?: boolean; altKey?: boolean; metaKey?: boolean } = {},
    ) => ({
      key: k,
      code: mods.code ?? '',
      shiftKey: mods.shiftKey ?? false,
      ctrlKey: mods.ctrlKey ?? false,
      altKey: mods.altKey ?? false,
      metaKey: mods.metaKey ?? false,
    });

    // Open-content defaults: ',' cycles, Shift+',' ('<' on US layout) selects all, 'H' goes to TC
    expect(matchIdleMilitaryHotkey(key(',', { code: 'Comma' }))).toEqual({ selectAll: false });
    expect(matchIdleMilitaryHotkey(key('<', { code: 'Comma', shiftKey: true }))).toEqual({ selectAll: true });
    expect(matchIdleMilitaryHotkey(key(',', { shiftKey: true }))).toEqual({ selectAll: true });
    expect(matchGotoTownCenterHotkey(key('h'))).toBe(true);
    expect(matchGotoTownCenterHotkey(key('h', { ctrlKey: true }))).toBe(false);

    // Owned Left-Handed profile: NEXT_IDLE_MILITARY_UNIT = 'B', GOTO_TOWN_CENTER = 'G'
    const leftHanded: HotkeyProfile = {
      goto: {},
      selectAll: {},
      commands: {},
      actions: {},
      names: {
        NEXT_IDLE_MILITARY_UNIT: { key: 'B' },
        SELECT_ALL_IDLE_MILITARY: { key: 'OEM_COMMA', shift: true },
        GOTO_TOWN_CENTER: { key: 'G' },
      },
    };
    expect(matchIdleMilitaryHotkey(key('b'), leftHanded)).toEqual({ selectAll: false });
    expect(matchIdleMilitaryHotkey(key(','), leftHanded)).toBeUndefined();
    expect(matchIdleMilitaryHotkey(key('<', { code: 'Comma', shiftKey: true }), leftHanded)).toEqual({ selectAll: true });
    expect(matchGotoTownCenterHotkey(key('g'), leftHanded)).toBe(true);
    expect(matchGotoTownCenterHotkey(key('h'), leftHanded)).toBe(false);
  });
});

describe('AoE2:DE select-all and building macro hotkeys (merged from select-all-buildings.test.ts, #378)', () => {
  it('selects all completed owned buildings of a kind and excludes foundations, dead, and enemy buildings', () => {
    const state = createGame(91);
    const b1 = spawnEntity(state, 'barracks', 1, 30, 30);
    const b2 = spawnEntity(state, 'barracks', 1, 35, 30);
    spawnEntity(state, 'barracks', 1, 40, 30, { buildProgress: 0.5 }); // incomplete foundation
    spawnEntity(state, 'barracks', 1, 45, 30, { dead: true }); // destroyed
    spawnEntity(state, 'barracks', 2, 50, 30); // enemy

    expect(selectAllOwnedBuildings(state, 1, 'barracks')).toEqual([b1.id, b2.id]);
    expect(selectAllOwnedBuildings(state, 1, 'castle')).toEqual([]);
  });

  it('matches all DE fallback Ctrl+<letter> (cycle) and Ctrl+Shift+<letter> (select-all) without owned profile', () => {
    const keyEvent = (key: string, shiftKey: boolean) => ({
      key: shiftKey ? key.toUpperCase() : key,
      ctrlKey: true,
      metaKey: false,
      altKey: false,
      shiftKey,
    });

    for (const [kind, letter] of Object.entries(DEFAULT_BUILDING_KEYS)) {
      expect(matchBuildingHotkey(keyEvent(letter!, false))).toEqual({ kind, selectAll: false });
      expect(matchBuildingHotkey(keyEvent(letter!, true))).toEqual({ kind, selectAll: true });
    }

    // Without Ctrl, plain letters must NOT trigger building macro hotkeys
    expect(matchBuildingHotkey({ key: 'b', ctrlKey: false, metaKey: false, altKey: false, shiftKey: false }))
      .toBeUndefined();
  });

  it('prefers imported profile bindings over fallback defaults when present', () => {
    const custom = {
      goto: { barracks: { key: 'x', control: true } },
      selectAll: { barracks: { key: 'x', control: true, shift: true } },
    };
    expect(matchBuildingHotkey({ key: 'X', ctrlKey: true, metaKey: false, altKey: false, shiftKey: true }, custom))
      .toEqual({ kind: 'barracks', selectAll: true });
    expect(matchBuildingHotkey({ key: 'B', ctrlKey: true, metaKey: false, altKey: false, shiftKey: true }, custom))
      .toBeUndefined();
  });
});
