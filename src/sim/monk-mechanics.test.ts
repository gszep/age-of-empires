import { describe, expect, it } from 'vitest';
import { createArmyGame } from './army-scenario';
import { FALLBACK_RULES, TICKS_PER_SECOND } from './data';
import { applyCommand, canHealUnit, createGame, stepGame } from './game';
import { canConvert, rechargeFaith } from './monastery';
import { addRelic } from './relics';
import type { BuildingKind, Entity, GameState, PlayerId, UnitKind } from './types';
import { playerFor } from './army-teams';

function spawnUnit(state: GameState, kind: UnitKind, owner: PlayerId, x: number, y: number, hp?: number): Entity {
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

function spawnBuilding(state: GameState, kind: BuildingKind, owner: PlayerId, x: number, y: number): Entity {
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

describe('monk healing, conversion, and relic lifecycle audit', () => {
  it('heals own and allied co-op injured organic units up to maxHp, rejecting siege, ships, buildings, dead, and enemies', () => {
    const civ = FALLBACK_RULES.civilization.key;
    const state = createArmyGame(801, FALLBACK_RULES, [
      { id: 1, team: 1, civ },
      { id: 2, team: 1, civ },
      { id: 3, team: 2, civ },
    ]);
    const monk = spawnUnit(state, 'monk', 1, 50, 50);
    const allyKnight = spawnUnit(state, 'knight', 2, 52, 50, 85);
    const ownRam = spawnUnit(state, 'battering-ram', 1, 52, 52, 50);
    const ownGalley = spawnUnit(state, 'galley', 1, 52, 54, 50);
    const ownHouse = spawnBuilding(state, 'house', 1, 55, 50);
    ownHouse.hp = 100;
    const enemySoldier = spawnUnit(state, 'militia', 3, 52, 48, 20);
    const deadAlly = spawnUnit(state, 'militia', 2, 52, 46, 0);
    deadAlly.dead = true;

    expect(canHealUnit(state, monk, allyKnight)).toBe(true);
    expect(canHealUnit(state, monk, ownRam)).toBe(false);
    expect(canHealUnit(state, monk, ownGalley)).toBe(false);
    expect(canHealUnit(state, monk, ownHouse)).toBe(false);
    expect(canHealUnit(state, monk, enemySoldier)).toBe(false);
    expect(canHealUnit(state, monk, deadAlly)).toBe(false);

    // Ordering monk onto allied injured knight heals it cleanly up to maxHp without exceeding it.
    expect(applyCommand(state, {
      kind: 'order', player: 1, entityIds: [monk.id], target: allyKnight.position, targetId: allyKnight.id,
    }).ok).toBe(true);
    expect(monk.order).toEqual({ kind: 'heal', targetId: allyKnight.id });

    for (let i = 0; i < 30 * TICKS_PER_SECOND; i++) stepGame(state);
    expect(allyKnight.hp).toBe(allyKnight.maxHp);
    expect(Number.isFinite(allyKnight.hp)).toBe(true);
    expect(monk.order.kind).toBe('idle');
  });

  it('recharges faith 0 -> 100, rejects unconvertible targets, and transfers population cleanly on conversion', () => {
    const state = createGame(802);
    const monk = spawnUnit(state, 'monk', 1, 40, 40);
    const enemyTc = state.entities.find(e => e.owner === 2 && e.kind === 'town-center')!;
    const enemyCastle = spawnBuilding(state, 'castle', 2, 46, 46);
    const enemyMonastery = spawnBuilding(state, 'monastery', 2, 52, 46);
    const enemyWonder = spawnBuilding(state, 'wonder', 2, 58, 46);
    const enemyFarm = spawnBuilding(state, 'farm', 2, 46, 52);
    const enemyKing = spawnUnit(state, 'king', 2, 43, 40);
    const ownVillager = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
    // Spawn enemy knight at 7 tiles (within Monk's 9-tile conversion range, outside Knight's 4-tile LOS).
    const enemyKnight = spawnUnit(state, 'knight', 2, 47, 40);

    // Faith recharge from 0 -> 100.
    monk.faith = 0;
    for (let i = 0; i < 100 * TICKS_PER_SECOND; i++) rechargeFaith(state, monk);
    expect(monk.faith).toBe(100);

    // Unconvertible targets rejected.
    expect(canConvert(state, monk, enemyTc)).toBe(false);
    expect(canConvert(state, monk, enemyCastle)).toBe(false);
    expect(canConvert(state, monk, enemyMonastery)).toBe(false);
    expect(canConvert(state, monk, enemyWonder)).toBe(false);
    expect(canConvert(state, monk, enemyFarm)).toBe(false);
    expect(canConvert(state, monk, enemyKing)).toBe(false);
    expect(canConvert(state, monk, ownVillager)).toBe(false);
    expect(canConvert(state, monk, enemyKnight)).toBe(true);

    // Remove the hostile castle before testing live conversion so it doesn't shoot the monk.
    enemyCastle.dead = true;

    // Convert enemy knight and verify exact population transfer.
    stepGame(state); // sync initial population
    const pop1Before = playerFor(state, 1).population;
    const pop2Before = playerFor(state, 2).population;
    expect(applyCommand(state, {
      kind: 'order', player: 1, entityIds: [monk.id], target: enemyKnight.position, targetId: enemyKnight.id,
    }).ok).toBe(true);

    for (let i = 0; i < 20 * TICKS_PER_SECOND && enemyKnight.owner === 2; i++) stepGame(state);
    expect(enemyKnight.owner).toBe(1);
    expect(monk.faith).toBeLessThan(100);
    expect(playerFor(state, 1).population).toBe(pop1Before + 1);
    expect(playerFor(state, 2).population).toBe(pop2Before - 1);
    expect(playerFor(state, 2).population).toBeGreaterThanOrEqual(0);
  });

  it('drops carried relic cleanly on walkable ground when monk dies, and trickles gold inside a Monastery', () => {
    const state = createGame(803);
    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    const monk = spawnUnit(state, 'monk', 1, tc.position.x + 4, tc.position.y);
    const relic = addRelic(state, { x: tc.position.x + 5, y: tc.position.y });
    const monastery = spawnBuilding(state, 'monastery', 1, tc.position.x + 9, tc.position.y);

    // Monk picks up relic.
    expect(applyCommand(state, {
      kind: 'order', player: 1, entityIds: [monk.id], target: relic.position, targetId: relic.id,
    }).ok).toBe(true);
    for (let i = 0; i < 10 * TICKS_PER_SECOND && !monk.relics?.length; i++) stepGame(state);
    expect(monk.relics?.map(r => r.id)).toEqual([relic.id]);
    expect(state.entities.some(e => e.id === relic.id)).toBe(false);

    // Delete/kill monk -> relic is guaranteed dropped back onto the map (never vanished!).
    expect(applyCommand(state, { kind: 'delete', player: 1, entityIds: [monk.id] }).ok).toBe(true);
    const dropped = state.entities.find(e => e.id === relic.id);
    expect(dropped).toBeDefined();
    expect(dropped!.owner).toBe(0);
    expect(dropped!.dead).toBeFalsy();
    expect(dropped!.position.x).toBeGreaterThanOrEqual(0.5);
    expect(dropped!.position.y).toBeGreaterThanOrEqual(0.5);

    // Second monk picks up dropped relic and deposits in Monastery -> gold trickles cleanly.
    const monk2 = spawnUnit(state, 'monk', 1, dropped!.position.x + 1, dropped!.position.y);
    expect(applyCommand(state, {
      kind: 'order', player: 1, entityIds: [monk2.id], target: dropped!.position, targetId: dropped!.id,
    }).ok).toBe(true);
    for (let i = 0; i < 20 * TICKS_PER_SECOND && !monastery.relics?.length; i++) stepGame(state);
    expect(monastery.relics?.map(r => r.id)).toEqual([relic.id]);

    const goldBefore = playerFor(state, 1).gold;
    for (let i = 0; i < 20 * TICKS_PER_SECOND; i++) stepGame(state);
    expect(playerFor(state, 1).gold).toBeGreaterThan(goldBefore);
    expect(Number.isFinite(playerFor(state, 1).gold)).toBe(true);
  });
});
