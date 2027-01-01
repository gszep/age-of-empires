import { describe, expect, it } from 'vitest';
import { createGame } from '../sim/game';
import type { Entity, GameState, PlayerId, Point } from '../sim/types';
import {
  DOUBLE_CLICK_MS,
  MAX_UNIT_SELECTION,
  doubleClickSelectIds,
  evaluateDoubleClick,
  singleClickSelectIds,
  unitSelectionClass,
} from './unit-selection';

const viewport = (half: number, center: Point) => (point: Point) =>
  Math.abs(point.x - center.x) <= half && Math.abs(point.y - center.y) <= half;

const spawn = (
  state: GameState,
  kind: Entity['kind'],
  owner: PlayerId | 0,
  at: Point,
  extra: Partial<Entity> = {},
): Entity => {
  const entity: Entity = {
    id: state.nextId++,
    kind,
    owner,
    position: { ...at },
    hp: 40,
    maxHp: 40,
    radius: 0.2,
    activity: 'idle',
    order: { kind: 'idle' },
    ...extra,
  };
  state.entities.push(entity);
  return entity;
};

describe('AoE2:DE double-click viewport unit selection', () => {
  it('unifies male, female, and all task-variant villagers into one villager selection class', () => {
    const state = createGame(329);
    state.entities = [];
    const rulesLookup = () => state.rules;

    const femaleIdle = spawn(state, 'villager-female' as Entity['kind'], 1, { x: 40, y: 40 });
    const maleIdle = spawn(state, 'villager', 1, { x: 42, y: 40 });
    const lumberjack = spawn(state, 'villager-lumberjack' as Entity['kind'], 1, { x: 39, y: 41 });
    const femaleBuilder = spawn(state, 'villager-female-builder' as Entity['kind'], 1, { x: 41, y: 39 });
    const datMale = spawn(state, 'dat-unit-83', 1, { x: 43, y: 41 });
    const datFemale = spawn(state, 'dat-unit-293', 1, { x: 38, y: 39 });
    const convertedWorker = spawn(state, 'dat-unit-999', 1, { x: 40, y: 42 }, {
      convertedRules: { ...state.rules.units.villager, datClass: 4 },
    });
    const offScreenVillager = spawn(state, 'villager', 1, { x: 95, y: 95 });
    const nearbyArcher = spawn(state, 'archer', 1, { x: 40.5, y: 40.5 });

    for (const v of [femaleIdle, maleIdle, lumberjack, femaleBuilder, datMale, datFemale, convertedWorker]) {
      expect(unitSelectionClass(v, rulesLookup)).toBe('villager');
    }

    const selected = doubleClickSelectIds({
      entities: state.entities,
      target: femaleIdle,
      player: 1,
      onScreen: viewport(10, { x: 40, y: 40 }),
      rulesForOwner: rulesLookup,
    });

    expect(selected[0]).toBe(femaleIdle.id);
    expect(new Set(selected)).toEqual(new Set([
      femaleIdle.id,
      maleIdle.id,
      lumberjack.id,
      femaleBuilder.id,
      datMale.id,
      datFemale.id,
      convertedWorker.id,
    ]));
    expect(selected).not.toContain(offScreenVillager.id);
    expect(selected).not.toContain(nearbyArcher.id);
  });

  it('unifies packed, mid-pack, and unpacked Trebuchets across viewport double-clicks', () => {
    const state = createGame(330);
    state.entities = [];
    const packed = spawn(state, 'trebuchet', 1, { x: 30, y: 30 }, { unpacked: false });
    const unpacked = spawn(state, 'trebuchet', 1, { x: 32, y: 30 }, { unpacked: true });
    const unpacking = spawn(state, 'trebuchet', 1, { x: 31, y: 31 }, { unpacked: false, packingTicks: 15 });
    const datUnpacked = spawn(state, 'dat-unit-42', 1, { x: 33, y: 31 });
    const ram = spawn(state, 'battering-ram', 1, { x: 30.5, y: 30.5 });

    const fromPacked = doubleClickSelectIds({
      entities: state.entities,
      target: packed,
      player: 1,
      onScreen: viewport(10, { x: 30, y: 30 }),
    });
    expect(fromPacked).toEqual([packed.id, unpacking.id, unpacked.id, datUnpacked.id]);
    expect(fromPacked).not.toContain(ram.id);

    const fromUnpacked = doubleClickSelectIds({
      entities: state.entities,
      target: unpacked,
      player: 1,
      onScreen: viewport(10, { x: 30, y: 30 }),
    });
    expect(fromUnpacked[0]).toBe(unpacked.id);
    expect(new Set(fromUnpacked)).toEqual(new Set([packed.id, unpacking.id, unpacked.id, datUnpacked.id]));
  });

  it('supports Shift + double-click additive unit selection while dropping selected buildings cleanly', () => {
    const state = createGame(331);
    state.entities = [];
    const barracks1 = spawn(state, 'barracks', 1, { x: 20, y: 20 });
    const barracks2 = spawn(state, 'barracks', 1, { x: 24, y: 20 });
    const militia1 = spawn(state, 'militia', 1, { x: 21, y: 22 });
    const militia2 = spawn(state, 'militia', 1, { x: 22, y: 22 });
    const archer1 = spawn(state, 'archer', 1, { x: 21, y: 24 });
    const archer2 = spawn(state, 'archer', 1, { x: 23, y: 24 });

    // Multi-building Shift+click still works for multi-Barracks production
    const twoBarracks = singleClickSelectIds({
      entities: state.entities,
      target: barracks2,
      player: 1,
      shiftKey: true,
      currentSelectedIds: [barracks1.id],
    });
    expect(twoBarracks).toEqual([barracks1.id, barracks2.id]);

    // Shift + double-click on Militia while Barracks are selected drops Barracks and takes Militia
    const afterMilitia = doubleClickSelectIds({
      entities: state.entities,
      target: militia1,
      player: 1,
      onScreen: viewport(10, { x: 22, y: 22 }),
      shiftKey: true,
      currentSelectedIds: twoBarracks,
    });
    expect(afterMilitia).toEqual([militia1.id, militia2.id]);

    // Shift + double-click on Archers appends Archers onto Militia without duplicates
    const combinedArmy = doubleClickSelectIds({
      entities: state.entities,
      target: archer1,
      player: 1,
      onScreen: viewport(10, { x: 22, y: 22 }),
      shiftKey: true,
      currentSelectedIds: afterMilitia,
    });
    expect(combinedArmy).toEqual([militia1.id, militia2.id, archer1.id, archer2.id]);
  });

  it('enforces the 60-unit cap sorted deterministically closest-to-clicked-unit first', () => {
    const state = createGame(332);
    state.entities = [];
    expect(MAX_UNIT_SELECTION).toBe(60);

    // Spawn 75 archers; click the center archer at (50, 50).
    const center = spawn(state, 'archer', 1, { x: 50, y: 50 });
    // Equidistant pair at distance 2 to verify deterministic ascending ID tie-break
    const tieHighPosition = spawn(state, 'archer', 1, { x: 52, y: 50 });
    const tieLowPosition = spawn(state, 'archer', 1, { x: 48, y: 50 });
    for (let i = 3; i <= 74; i++) {
      spawn(state, 'archer', 1, { x: 50 + i * 0.25, y: 50 });
    }

    const selected = doubleClickSelectIds({
      entities: state.entities,
      target: center,
      player: 1,
      onScreen: viewport(30, { x: 50, y: 50 }),
    });
    expect(selected).toHaveLength(60);
    expect(selected[0]).toBe(center.id);

    // Verify monotonic non-decreasing distance from center across all 60 chosen units
    const byId = new Map(state.entities.map(e => [e.id, e]));
    let prevDistSq = 0;
    for (const id of selected) {
      const e = byId.get(id)!;
      const dSq = (e.position.x - 50) ** 2 + (e.position.y - 50) ** 2;
      expect(dSq).toBeGreaterThanOrEqual(prevDistSq - 1e-9);
      prevDistSq = dSq;
    }
    // Equidistant tie-break: tieHighPosition was spawned first (lower ID) than tieLowPosition
    expect(selected.indexOf(tieHighPosition.id)).toBeLessThan(selected.indexOf(tieLowPosition.id));

    // Shift + double-click also caps total combined units at 60
    const extraMilitia = Array.from({ length: 10 }, (_, idx) =>
      spawn(state, 'militia', 1, { x: 50, y: 51 + idx * 0.2 }));
    const shiftCapped = doubleClickSelectIds({
      entities: state.entities,
      target: extraMilitia[0],
      player: 1,
      onScreen: viewport(30, { x: 50, y: 50 }),
      shiftKey: true,
      currentSelectedIds: selected.slice(0, 56),
    });
    expect(shiftCapped).toHaveLength(60);
    expect(shiftCapped.slice(56)).toEqual(extraMilitia.slice(0, 4).map(m => m.id));
  });

  it('never selects dead units, carcasses, garrisoned passengers, or enemy units, and tracks rapid double-clicks accurately', () => {
    const state = createGame(333);
    state.entities = [];
    const alive1 = spawn(state, 'villager', 1, { x: 30, y: 30 });
    const alive2 = spawn(state, 'villager', 1, { x: 31, y: 30 });
    const deadVil = spawn(state, 'villager', 1, { x: 30.5, y: 30 }, { dead: true });
    const sheltered = spawn(state, 'villager', 1, { x: 30, y: 30 });
    spawn(state, 'town-center', 1, { x: 30, y: 30 }, { garrison: [sheltered] });
    const enemyVil = spawn(state, 'villager', 2, { x: 30.2, y: 30.2 });

    const selected = doubleClickSelectIds({
      entities: state.entities,
      target: alive1,
      player: 1,
      onScreen: viewport(10, { x: 30, y: 30 }),
      shiftKey: true,
      currentSelectedIds: [sheltered.id, deadVil.id, enemyVil.id],
    });
    expect(selected).toEqual([alive1.id, alive2.id]);

    // Enemy double-click inspects only that single enemy unit
    expect(doubleClickSelectIds({
      entities: state.entities,
      target: enemyVil,
      player: 1,
      onScreen: viewport(10, { x: 30, y: 30 }),
    })).toEqual([enemyVil.id]);

    // Rapid double-click tracking: same unit or neighboring same-class unit within slop & 350ms
    const first = evaluateDoubleClick(undefined, alive1, 1, 1000, 400, 300);
    expect(first.isDoubleClick).toBe(false);
    const second = evaluateDoubleClick(first.nextLastClick, alive2, 1, 1000 + DOUBLE_CLICK_MS - 20, 410, 305);
    expect(second.isDoubleClick).toBe(true);
    expect(second.nextLastClick).toBeUndefined(); // 3rd click starts fresh

    // Expired past DOUBLE_CLICK_MS -> treated as single click
    const slowFirst = evaluateDoubleClick(undefined, alive1, 1, 2000, 400, 300);
    const slowSecond = evaluateDoubleClick(slowFirst.nextLastClick, alive1, 1, 2000 + DOUBLE_CLICK_MS + 10, 400, 300);
    expect(slowSecond.isDoubleClick).toBe(false);
  });
});
