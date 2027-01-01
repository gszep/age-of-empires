import { describe, expect, it } from 'vitest';
import { createArmyGame } from './army-scenario';
import { FALLBACK_RULES } from './data';
import { applyCommand, isTradePartner, stepGame } from './game';
import { selectionStatsForEntity } from '../view/hud';
import type { BuildingKind, Entity, GameState, PlayerId, UnitKind } from './types';
import { playerFor } from './army-teams';

function make2v1(seed = 601): GameState {
  const civ = FALLBACK_RULES.civilization.key;
  return createArmyGame(seed, FALLBACK_RULES, [
    { id: 1, team: 1, civ },
    { id: 2, team: 1, civ },
    { id: 3, team: 2, civ },
  ]);
}

function addBuilding(
  state: GameState,
  kind: BuildingKind,
  owner: PlayerId,
  x: number,
  y: number,
  buildProgress?: number,
): Entity {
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
    ...(buildProgress !== undefined ? { buildProgress } : {}),
  };
  state.entities.push(entity);
  return entity;
}

function addUnit(state: GameState, kind: UnitKind, owner: PlayerId, x: number, y: number): Entity {
  const rules = state.rules.units[kind];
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

describe('co-op allied trade routes (2v1)', () => {
  it('accepts allied teammates completed Markets and rejects own, enemy, incomplete, and destroyed Markets', () => {
    const state = make2v1(601);
    const cart = addUnit(state, 'trade-cart', 1, 50, 50);
    const ownMarket = addBuilding(state, 'market', 1, 54, 50);
    const allyMarket = addBuilding(state, 'market', 2, 66, 50);
    const allyFoundation = addBuilding(state, 'market', 2, 66, 56, 0.5);
    const enemyMarket = addBuilding(state, 'market', 3, 70, 50);
    const deadAllyMarket = addBuilding(state, 'market', 2, 66, 62);
    deadAllyMarket.dead = true;

    expect(isTradePartner(state, cart, allyMarket)).toBe(true);
    expect(isTradePartner(state, cart, ownMarket)).toBe(false);
    expect(isTradePartner(state, cart, allyFoundation)).toBe(false);
    expect(isTradePartner(state, cart, enemyMarket)).toBe(false);
    expect(isTradePartner(state, cart, deadAllyMarket)).toBe(false);

    // Ordering onto enemy market is a plain walk, NOT a trade order.
    expect(applyCommand(state, {
      kind: 'order', player: 1, entityIds: [cart.id], target: enemyMarket.position, targetId: enemyMarket.id,
    }).ok).toBe(true);
    expect(cart.order.kind).not.toBe('trade');

    // Ordering onto allied teammate's completed market starts a trade route.
    expect(applyCommand(state, {
      kind: 'order', player: 1, entityIds: [cart.id], target: allyMarket.position, targetId: allyMarket.id,
    }).ok).toBe(true);
    expect(cart.order).toEqual({ kind: 'trade', targetId: allyMarket.id });
  });

  it('scales gold payout by route distance, shuttles smoothly, and displays carried gold in selection HUD', () => {
    const runRoute = (distanceTiles: number): { earned: number; sawCarryStat: boolean } => {
      const state = make2v1(602);
      const startGold = playerFor(state, 1).gold;
      addBuilding(state, 'market', 1, 40, 50);
      const allyMarket = addBuilding(state, 'market', 2, 40 + distanceTiles, 50);
      const cart = addUnit(state, 'trade-cart', 1, 43, 50);
      expect(applyCommand(state, {
        kind: 'order', player: 1, entityIds: [cart.id], target: allyMarket.position, targetId: allyMarket.id,
      }).ok).toBe(true);

      let sawCarryStat = false;
      for (let tick = 0; tick < 1200; tick++) {
        stepGame(state);
        if (cart.carrying && cart.carrying.amount > 0) {
          const stats = selectionStatsForEntity(state, cart, 1) ?? [];
          if (stats.some(s => s.title.startsWith('Carrying') && s.icon.endsWith('gold.png') && Number(s.value) > 0)) {
            sawCarryStat = true;
          }
        }
        if (playerFor(state, 1).gold > startGold) break;
      }
      return { earned: playerFor(state, 1).gold - startGold, sawCarryStat };
    };

    const shortRun = runRoute(12);
    const longRun = runRoute(28);
    expect(shortRun.earned).toBeGreaterThan(0);
    expect(longRun.earned).toBeGreaterThan(shortRun.earned);
    expect(shortRun.sawCarryStat).toBe(true);
    expect(longRun.sawCarryStat).toBe(true);
  });

  it('reroutes cleanly when an allied partner Market or home Market is destroyed, and idles without NaN when none remain', () => {
    const state = make2v1(603);
    const homeA = addBuilding(state, 'market', 1, 40, 50);
    const homeB = addBuilding(state, 'market', 1, 40, 62);
    const allyA = addBuilding(state, 'market', 2, 58, 50);
    const allyB = addBuilding(state, 'market', 2, 58, 62);
    const cart = addUnit(state, 'trade-cart', 1, 43, 50);

    expect(applyCommand(state, {
      kind: 'order', player: 1, entityIds: [cart.id], target: allyA.position, targetId: allyA.id,
    }).ok).toBe(true);
    for (let i = 0; i < 10; i++) stepGame(state);

    // Destroy allyA mid-trip -> cart reroutes smoothly to allyB.
    allyA.dead = true;
    stepGame(state);
    expect(cart.order).toEqual({ kind: 'trade', targetId: allyB.id });

    // Let cart load gold at allyB, then destroy homeA -> cart returns to homeB and banks gold.
    const startGold = playerFor(state, 1).gold;
    for (let i = 0; i < 400 && !cart.carrying; i++) stepGame(state);
    expect(cart.carrying?.kind).toBe('gold');
    homeA.dead = true;
    for (let i = 0; i < 600 && playerFor(state, 1).gold === startGold; i++) stepGame(state);
    expect(playerFor(state, 1).gold).toBeGreaterThan(startGold);
    expect(Number.isFinite(playerFor(state, 1).gold)).toBe(true);

    // Destroy remaining allyB -> cart idles cleanly without NaN.
    allyB.dead = true;
    stepGame(state);
    expect(cart.order.kind).toBe('idle');
    expect(Number.isFinite(playerFor(state, 1).gold)).toBe(true);
    expect(homeB.dead).not.toBe(true);
  });
});
