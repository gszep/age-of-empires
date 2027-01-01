import { describe, expect, it } from 'vitest';
import { TICKS_PER_SECOND } from './data';
import { applyCommand, createGame, stepGame } from './game';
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

function spawnBuilding(state: GameState, kind: BuildingKind, owner: 1 | 2, x: number, y: number): Entity {
  const rules = state.rules.buildings[kind];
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

describe('siege mechanics audit (ram, trebuchet, mangonel, scorpion)', () => {
  it('boosts Battering Ram speed & anti-building damage with infantry, never heals passengers, and ejects them safely on death', () => {
    const state = createGame(1001);
    state.entities = state.entities.filter(e => e.kind === 'town-center');
    state.terrain.fill(0);

    const emptyRam = spawnUnit(state, 'battering-ram', 1, 30, 40);
    const loadedRam = spawnUnit(state, 'battering-ram', 1, 30, 46);
    const inf1 = spawnUnit(state, 'militia', 1, 30, 46, 15);
    const inf2 = spawnUnit(state, 'militia', 1, 30, 46, 15);
    const inf3 = spawnUnit(state, 'militia', 1, 30, 46, 15);
    state.entities = state.entities.filter(e => ![inf1.id, inf2.id, inf3.id].includes(e.id));
    loadedRam.garrison = [inf1, inf2, inf3];

    // Move both rams 15 tiles east: loaded ram moves strictly faster.
    applyCommand(state, { kind: 'order', player: 1, entityIds: [emptyRam.id], target: { x: 45, y: 40 } });
    applyCommand(state, { kind: 'order', player: 1, entityIds: [loadedRam.id], target: { x: 45, y: 46 } });
    for (let i = 0; i < 40; i++) stepGame(state);
    expect(loadedRam.position.x).toBeGreaterThan(emptyRam.position.x);
    // Passengers inside a Battering Ram NEVER heal.
    expect(inf1.hp).toBe(15);

    // Anti-building damage: loaded ram deals more damage per hit to an identical house than an empty ram.
    const houseA = spawnBuilding(state, 'house', 2, emptyRam.position.x + 2, emptyRam.position.y);
    const houseB = spawnBuilding(state, 'house', 2, loadedRam.position.x + 2, loadedRam.position.y);
    applyCommand(state, { kind: 'order', player: 1, entityIds: [emptyRam.id], target: houseA.position, targetId: houseA.id });
    applyCommand(state, { kind: 'order', player: 1, entityIds: [loadedRam.id], target: houseB.position, targetId: houseB.id });
    for (let i = 0; i < 120 && (houseA.hp === houseA.maxHp || houseB.hp === houseB.maxHp); i++) stepGame(state);
    expect(houseA.maxHp - houseA.hp).toBeGreaterThan(0);
    expect(houseB.maxHp - houseB.hp).toBeGreaterThan(houseA.maxHp - houseA.hp);

    // Destroying the loaded ram safely ejects all 3 infantry onto walkable ground.
    expect(applyCommand(state, { kind: 'delete', player: 1, entityIds: [loadedRam.id] }).ok).toBe(true);
    expect(loadedRam.dead).toBe(true);
    for (const inf of [inf1, inf2, inf3]) {
      expect(state.entities.some(e => e.id === inf.id && !e.dead)).toBe(true);
      expect(Number.isFinite(inf.position.x)).toBe(true);
      expect(Number.isFinite(inf.position.y)).toBe(true);
    }
  });

  it('transitions Trebuchet packed -> unpacked -> firing -> packed cleanly, refuses minRange, and handles mid-pack death', () => {
    const state = createGame(1002);
    state.entities = state.entities.filter(e => e.kind === 'town-center');
    state.terrain.fill(0);

    const treb = spawnUnit(state, 'trebuchet', 1, 40, 40);
    expect(treb.unpacked).toBeFalsy();

    // Unpack command starts packingTicks (> 0, finite) and transitions to unpacked.
    expect(applyCommand(state, { kind: 'pack', player: 1, entityIds: [treb.id], unpacked: true })).toEqual({ ok: true });
    expect(treb.packingTicks).toBeGreaterThan(0);
    for (let i = 0; i < 15 * TICKS_PER_SECOND && !treb.unpacked; i++) stepGame(state);
    expect(treb.unpacked).toBe(true);
    expect(treb.packingTicks).toBeUndefined();

    // Target inside minRange (2 tiles away) must NOT be fired upon.
    const tooCloseHouse = spawnBuilding(state, 'house', 2, 42, 40);
    applyCommand(state, { kind: 'order', player: 1, entityIds: [treb.id], target: tooCloseHouse.position, targetId: tooCloseHouse.id });
    for (let i = 0; i < 60; i++) stepGame(state);
    expect(tooCloseHouse.hp).toBe(tooCloseHouse.maxHp);

    // Target at valid range (10 tiles away) gets fired on and damaged.
    const farHouse = spawnBuilding(state, 'house', 2, 50, 40);
    applyCommand(state, { kind: 'order', player: 1, entityIds: [treb.id], target: farHouse.position, targetId: farHouse.id });
    for (let i = 0; i < 15 * TICKS_PER_SECOND && farHouse.hp === farHouse.maxHp; i++) stepGame(state);
    expect(farHouse.hp).toBeLessThan(farHouse.maxHp);

    // Start repacking, then kill mid-pack -> cleanly dies with zero crash/NaN.
    expect(applyCommand(state, { kind: 'pack', player: 1, entityIds: [treb.id], unpacked: false })).toEqual({ ok: true });
    expect(treb.packingTicks).toBeGreaterThan(0);
    expect(applyCommand(state, { kind: 'delete', player: 1, entityIds: [treb.id] })).toEqual({ ok: true });
    stepGame(state);
    expect(treb.dead).toBe(true);
  });

  it('enforces Mangonel & Scorpion minimum range and handles splash/pass-through safely without dead-unit NaN', () => {
    const state = createGame(1003);
    state.entities = state.entities.filter(e => e.kind === 'town-center');
    state.terrain.fill(0);

    const mangonel = spawnUnit(state, 'mangonel', 1, 30, 30);
    const closeEnemy = spawnUnit(state, 'archer', 2, 31.5, 30);
    applyCommand(state, { kind: 'order', player: 1, entityIds: [mangonel.id], target: closeEnemy.position, targetId: closeEnemy.id });
    const shotsBefore = state.projectiles.length;
    for (let i = 0; i < 15; i++) stepGame(state);
    // Target is inside Mangonel minRange (3): no projectile fired at point-blank.
    expect(state.projectiles.length).toBe(shotsBefore);
    expect(closeEnemy.hp).toBe(closeEnemy.maxHp);

    // Mangonel attack-ground splash damages clustered stationary enemies without NaN or crashing on already-dead units.
    const victim1 = spawnUnit(state, 'villager', 2, 36, 30, 10);
    const victim2 = spawnUnit(state, 'villager', 2, 36.4, 30.2, 10);
    const alreadyDead = spawnUnit(state, 'villager', 2, 36.2, 30.1, 0);
    alreadyDead.dead = true;
    expect(applyCommand(state, {
      kind: 'attack-ground', player: 1, entityIds: [mangonel.id], target: { x: 36, y: 30 },
    })).toEqual({ ok: true });
    for (let i = 0; i < 8 * TICKS_PER_SECOND && (!victim1.dead || !victim2.dead); i++) stepGame(state);
    expect(victim1.dead).toBe(true);
    expect(victim2.dead).toBe(true);
    expect(Number.isFinite(victim1.hp)).toBe(true);
    expect(Number.isFinite(victim2.hp)).toBe(true);

    // Scorpion pass-through bolt hits enemies in line once each without NaN.
    const scorpion = spawnUnit(state, 'scorpion', 1, 30, 50);
    const line1 = spawnUnit(state, 'villager', 2, 35, 50);
    const line2 = spawnUnit(state, 'villager', 2, 37, 50);
    expect(distance(scorpion.position, line1.position)).toBeGreaterThan(2);
    applyCommand(state, { kind: 'order', player: 1, entityIds: [scorpion.id], target: line1.position, targetId: line1.id });
    for (let i = 0; i < 6 * TICKS_PER_SECOND && (line1.hp === line1.maxHp || line2.hp === line2.maxHp); i++) stepGame(state);
    expect(line1.hp).toBeLessThan(line1.maxHp);
    expect(line2.hp).toBeLessThan(line2.maxHp);
    expect(Number.isFinite(line1.hp) && Number.isFinite(line2.hp)).toBe(true);
  });
});
