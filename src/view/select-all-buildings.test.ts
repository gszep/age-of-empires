import { describe, expect, it } from 'vitest';
import { createGame } from '../sim/game';
import type { BuildingKind, Entity } from '../sim/types';
import {
  cycleOwnedBuilding,
  DEFAULT_BUILDING_KEYS,
  matchBuildingHotkey,
  selectAllOwnedBuildings,
} from './select-all-buildings';

function addBuilding(
  state: ReturnType<typeof createGame>,
  kind: BuildingKind,
  owner: 1 | 2,
  x: number,
  y: number,
  extra: Partial<Entity> = {},
): Entity {
  const rule = state.rules.buildings[kind];
  const entity: Entity = {
    id: state.nextId++,
    kind,
    owner,
    position: { x, y },
    hp: rule.hp,
    maxHp: rule.hp,
    radius: rule.radius,
    activity: 'idle',
    order: { kind: 'idle' },
    ...extra,
  };
  state.entities.push(entity);
  return entity;
}

describe('AoE2:DE select-all and cycle production building hotkeys', () => {
  it('selects all completed owned buildings of a kind and excludes foundations, dead, and enemy buildings', () => {
    const state = createGame(91);
    const b1 = addBuilding(state, 'barracks', 1, 30, 30);
    const b2 = addBuilding(state, 'barracks', 1, 35, 30);
    addBuilding(state, 'barracks', 1, 40, 30, { buildProgress: 0.5 }); // incomplete foundation
    addBuilding(state, 'barracks', 1, 45, 30, { dead: true }); // destroyed
    addBuilding(state, 'barracks', 2, 50, 30); // enemy

    expect(selectAllOwnedBuildings(state, 1, 'barracks')).toEqual([b1.id, b2.id]);
    expect(selectAllOwnedBuildings(state, 1, 'castle')).toEqual([]);
  });

  it('cycles owned buildings one at a time wrapping around cleanly', () => {
    const state = createGame(92);
    const r1 = addBuilding(state, 'archery-range', 1, 20, 20);
    const r2 = addBuilding(state, 'archery-range', 1, 25, 20);
    const r3 = addBuilding(state, 'archery-range', 1, 30, 20);

    const step1 = cycleOwnedBuilding(state, 1, 'archery-range', [])!;
    expect(step1.id).toBe(r1.id);
    const step2 = cycleOwnedBuilding(state, 1, 'archery-range', [step1.id])!;
    expect(step2.id).toBe(r2.id);
    const step3 = cycleOwnedBuilding(state, 1, 'archery-range', [step2.id])!;
    expect(step3.id).toBe(r3.id);
    const wrap = cycleOwnedBuilding(state, 1, 'archery-range', [step3.id])!;
    expect(wrap.id).toBe(r1.id);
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
