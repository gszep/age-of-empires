import { describe, expect, it } from 'vitest';
import { TICKS_PER_SECOND } from './data';
import { applyCommand, createGame, placementLegal, stepGame, ungarrisonAll, volleyArrows } from './game';
import { distance } from './nav';
import type { BuildingKind, Entity, GameState, UnitKind } from './types';

function spawnUnit(state: GameState, kind: UnitKind, owner: 1 | 2, x: number, y: number, hp?: number): Entity {
  const rules = state.rules.units[kind];
  const entity: Entity = {
    id: state.nextId++,
    kind,
    owner,
    position: { x, y },
    hp: hp ?? rules.hp,
    maxHp: rules.hp,
    radius: rules.radius,
    activity: 'idle',
    order: { kind: 'idle' },
  };
  state.entities.push(entity);
  return entity;
}

function freeSpot(state: GameState, kind: BuildingKind, near: { x: number; y: number }) {
  for (let r = 4; r <= 18; r += 0.5) {
    for (let step = 0; step < 16; step++) {
      const angle = step * Math.PI / 8;
      const spot = { x: near.x + Math.cos(angle) * r, y: near.y + Math.sin(angle) * r };
      if (placementLegal(state, kind, spot).ok) return spot;
    }
  }
  throw new Error(`no legal spot for ${kind}`);
}

function spawnBuilding(state: GameState, kind: BuildingKind, owner: 1 | 2, near: { x: number; y: number }): Entity {
  const rules = state.rules.buildings[kind];
  const entity: Entity = {
    id: state.nextId++,
    kind,
    owner,
    position: freeSpot(state, kind, near),
    hp: rules.hp,
    maxHp: rules.hp,
    radius: rules.radius,
    activity: 'idle',
    order: { kind: 'idle' },
  };
  state.entities.push(entity);
  return entity;
}

describe('garrison mechanics audit (extra arrows, healing, ungarrison)', () => {
  it('computes extra arrows across TC, Towers, and Castle with mixed unit types and never produces NaN', () => {
    const state = createGame(701);
    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    const tower = spawnBuilding(state, 'watch-tower', 1, tc.position);
    const guardTower = spawnBuilding(state, 'guard-tower', 1, tc.position);
    const keep = spawnBuilding(state, 'keep', 1, tc.position);
    const castle = spawnBuilding(state, 'castle', 1, tc.position);

    // Empty baselines: TC fires 0, towers fire 1, castle fires 5.
    expect(volleyArrows(state, tc)).toBe(0);
    expect(volleyArrows(state, tower)).toBe(1);
    expect(volleyArrows(state, guardTower)).toBe(1);
    expect(volleyArrows(state, keep)).toBe(1);
    expect(volleyArrows(state, castle)).toBe(5);

    // Mixed garrison (villagers + archers + militia + dead unit) in TC, Tower, and Castle.
    const deadArcher = spawnUnit(state, 'archer', 1, tc.position.x, tc.position.y);
    deadArcher.dead = true;
    tc.garrison = [
      spawnUnit(state, 'villager', 1, tc.position.x, tc.position.y),
      spawnUnit(state, 'archer', 1, tc.position.x, tc.position.y),
      spawnUnit(state, 'militia', 1, tc.position.x, tc.position.y),
      deadArcher,
    ];
    const tcArrows = volleyArrows(state, tc);
    expect(Number.isInteger(tcArrows)).toBe(true);
    expect(tcArrows).toBeGreaterThanOrEqual(1);
    expect(tcArrows).toBeLessThanOrEqual(10);

    // Capped at max (TC = 10, Watch Tower = 5, Castle = 21).
    tc.garrison = Array.from({ length: 15 }, () => spawnUnit(state, 'archer', 1, tc.position.x, tc.position.y));
    expect(volleyArrows(state, tc)).toBe(10);

    tower.garrison = Array.from({ length: 5 }, () => spawnUnit(state, 'archer', 1, tower.position.x, tower.position.y));
    expect(volleyArrows(state, tower)).toBe(5);

    // 20 unupgraded Arbalesters (3.0 DPS each vs Castle 5.5 DPS -> floor(5 + 60/5.5) = 15).
    castle.garrison = Array.from({ length: 20 }, () => spawnUnit(state, 'arbalester', 1, castle.position.x, castle.position.y));
    expect(volleyArrows(state, castle)).toBe(15);
    // High-DPS garrison clamps strictly to Castle's DAT max of 21 arrows.
    castle.garrison = Array.from({ length: 40 }, () => spawnUnit(state, 'elite-longbowman', 1, castle.position.x, castle.position.y));
    expect(volleyArrows(state, castle)).toBe(21);
  });

  it('heals injured units fastest in Castles, clamps strictly to maxHp, and never heals dead units or ram passengers', () => {
    const state = createGame(702);
    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    const tower = spawnBuilding(state, 'watch-tower', 1, tc.position);
    const castle = spawnBuilding(state, 'castle', 1, tc.position);
    const ram = spawnUnit(state, 'battering-ram', 1, tc.position.x + 3, tc.position.y);

    const inTc = spawnUnit(state, 'villager', 1, tc.position.x, tc.position.y, 10);
    const inTower = spawnUnit(state, 'archer', 1, tower.position.x, tower.position.y, 10);
    const inCastle = spawnUnit(state, 'knight', 1, castle.position.x, castle.position.y, 10);
    const almostFull = spawnUnit(state, 'villager', 1, castle.position.x, castle.position.y, 24);
    const deadUnit = spawnUnit(state, 'villager', 1, castle.position.x, castle.position.y, 0);
    deadUnit.dead = true;
    const inRam = spawnUnit(state, 'militia', 1, ram.position.x, ram.position.y, 10);

    // Move units into garrisons (remove from active map list).
    const garrisonedIds = new Set([inTc.id, inTower.id, inCastle.id, almostFull.id, deadUnit.id, inRam.id]);
    state.entities = state.entities.filter(e => !garrisonedIds.has(e.id));
    tc.garrison = [inTc];
    tower.garrison = [inTower];
    castle.garrison = [inCastle, almostFull, deadUnit];
    ram.garrison = [inRam];

    // Simulate 20 game seconds.
    for (let i = 0; i < 20 * TICKS_PER_SECOND; i++) stepGame(state);

    expect(inTc.hp).toBeGreaterThan(10);
    expect(inTower.hp).toBeGreaterThan(10);
    // Castle heals faster than TC and Watch Tower.
    expect(inCastle.hp).toBeGreaterThan(inTc.hp);
    expect(inCastle.hp).toBeGreaterThan(inTower.hp);
    // Strictly clamped to maxHp.
    expect(almostFull.hp).toBe(almostFull.maxHp);
    // Dead unit never revived.
    expect(deadUnit.hp).toBe(0);
    expect(deadUnit.dead).toBe(true);
    // Battering Ram passengers never heal.
    expect(inRam.hp).toBe(10);
  });

  it('ungarrisons units onto legal free ground without stranding inside solid trees/buildings and restores Town Bell gather work', () => {
    const state = createGame(703);
    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    const worker = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
    const tree = state.entities.find(e => e.kind === 'resource' && e.resourceKind === 'wood' && !e.dead)!;

    // Task worker to gather wood, then ring Town Bell on -> worker shelters.
    state.entities = state.entities.filter(e => e.owner !== 1 || e.kind !== 'villager' || e.id === worker.id);
    expect(applyCommand(state, {
      kind: 'order', player: 1, entityIds: [worker.id], target: tree.position, targetId: tree.id,
    }).ok).toBe(true);
    expect(applyCommand(state, { kind: 'town-bell', player: 1, buildingId: tc.id, enabled: true }).ok).toBe(true);
    for (let i = 0; i < 15 * TICKS_PER_SECOND && !tc.garrison?.length; i++) stepGame(state);
    expect(tc.garrison?.map(u => u.id)).toEqual([worker.id]);

    // Ring Town Bell off -> worker exits onto free ground and resumes gathering wood.
    expect(applyCommand(state, { kind: 'town-bell', player: 1, buildingId: tc.id, enabled: false }).ok).toBe(true);
    expect(tc.garrison).toBeUndefined();
    expect(state.entities.some(e => e.id === worker.id)).toBe(true);
    expect(worker.order).toEqual({ kind: 'gather', targetId: tree.id });
    // Must not overlap TC footprint.
    expect(distance(worker.position, tc.position)).toBeGreaterThan(tc.radius);

    // Manual ungarrison also places units on free ground without overlapping obstacles.
    const extra = spawnUnit(state, 'archer', 1, tc.position.x, tc.position.y);
    state.entities = state.entities.filter(e => e.id !== extra.id);
    tc.garrison = [extra];
    const released = ungarrisonAll(state, tc);
    expect(released.map(u => u.id)).toEqual([extra.id]);
    expect(distance(extra.position, tc.position)).toBeGreaterThan(tc.radius);
  });
});
