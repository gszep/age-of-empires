import { describe, expect, it } from 'vitest';
import { addNode, createGame, stepGame } from './game';
import { FALLBACK_RULES } from './data';
import type { BuildingKind, Entity, GameState } from './types';
import { playerFor } from './army-teams';

function lumberHouseFixture(legacy = false) {
  const state = createGame(941, FALLBACK_RULES);
  if (legacy) delete state.solidResourceVersion;
  state.entities = state.entities.filter(e => e.owner === 1);
  state.terrain.fill(0);
  state.elevation.fill(0);

  const placeBuilding = (kind: BuildingKind, x: number, y: number): Entity => {
    const rule = state.rules.buildings[kind];
    const entity: Entity = {
      id: state.nextId++,
      kind,
      owner: 2,
      position: { x, y },
      hp: rule.hp,
      maxHp: rule.hp,
      radius: rule.radius,
      activity: 'idle',
      order: { kind: 'idle' },
    };
    state.entities.push(entity);
    return entity;
  };

  // Exact #370 geometry: TC at (90,60), Monastery at (94,58), House at (94,61),
  // plus a blocker sealing the 1-tile east pocket (92,60) while the south,
  // west, and north faces of the TC remain wide open.
  const tc = placeBuilding('town-center', 90, 60);
  placeBuilding('monastery', 94, 58);
  placeBuilding('house', 94, 61);
  addNode(state, 'tree', { x: 92.5, y: 61.5 });
  const distantTree = addNode(state, 'tree', { x: 102.5, y: 60.5 });

  playerFor(state, 2).wood = 15;
  const vilRule = state.rules.units.villager;
  const workers: Entity[] = [];
  for (let i = 0; i < 10; i++) {
    const villager: Entity = {
      id: state.nextId++,
      kind: 'villager',
      owner: 2,
      position: { x: 95.5 + (i % 2) * 0.3, y: 60.3 + Math.floor(i / 2) * 0.1 },
      hp: vilRule.hp,
      maxHp: vilRule.hp,
      radius: vilRule.radius,
      activity: 'carrying',
      carrying: { kind: 'wood', node: 'tree', task: 'lumberjack', amount: 10 },
      order: { kind: 'gather', targetId: distantTree.id },
    };
    state.entities.push(villager);
    workers.push(villager);
  }
  return { state, tc, workers, distantTree };
}

describe('#370: loaded lumberjacks detour around blocking house to bank wood', () => {
  it('routes all ten loaded lumberjacks around the house, preserves cargo, and credits wood exactly once', () => {
    const { state, workers } = lumberHouseFixture(false);
    const startWood = playerFor(state, 2).wood;
    const bankedIds = new Set<number>();

    for (let tick = 0; tick < 600 && bankedIds.size < workers.length; tick++) {
      for (const w of workers) {
        if (!w.carrying) bankedIds.add(w.id);
      }
      stepGame(state);
      for (const w of workers) {
        if (!w.carrying) bankedIds.add(w.id);
      }
    }

    expect(bankedIds.size).toBe(10);
    // Every worker carried 10 wood and banked exactly once (+100 wood), with no double credit or loss.
    expect(playerFor(state, 2).wood).toBe(startWood + 100);
    // No worker remains stacked beside the house at x ~ 95.02.
    expect(workers.every(w => !(Math.abs(w.position.x - 95.02) < 0.05 && Math.abs(w.position.y - 60.45) < 0.1))).toBe(true);
  });

  it('routes north around the monastery when both east pocket and south corridor are sealed', () => {
    const { state, workers } = lumberHouseFixture(false);
    // Seal the south corridor beneath the house as well, leaving only the north detour around the monastery.
    for (let x = 92; x <= 95; x++) addNode(state, 'tree', { x: x + 0.5, y: 62.5 });
    const startWood = playerFor(state, 2).wood;
    const bankedIds = new Set<number>();

    for (let tick = 0; tick < 800 && bankedIds.size < workers.length; tick++) {
      stepGame(state);
      for (const w of workers) {
        if (!w.carrying) bankedIds.add(w.id);
      }
    }

    expect(bankedIds.size).toBe(10);
    expect(playerFor(state, 2).wood).toBe(startWood + 100);
  });

  it('preserves legacy (< v19) replay behavior when solidResourceVersion is absent', () => {
    const { state, workers } = lumberHouseFixture(true);
    // Seal the south corridor so the only open detour is north around the monastery:
    // legacy nearestFreeTile((90,60)) picks enclosed pocket (92,60) and closest=(95,60),
    // stalling all 10 workers beside the house at x ~ 95.02 with wood stuck at 15.
    for (let x = 92; x <= 95; x++) addNode(state, 'tree', { x: x + 0.5, y: 62.5 });
    for (let tick = 0; tick < 200; tick++) stepGame(state);
    expect(playerFor(state, 2).wood).toBe(15);
    expect(workers.every(w => w.carrying?.amount === 10)).toBe(true);
  });
});
