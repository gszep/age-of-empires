import { describe, expect, it } from 'vitest';
import { playerFor, visibilityFor } from './army-teams';
import { synchronizationHash } from '../shared/checksum';
import { FALLBACK_RULES, type GameRules } from './data';
import { addNode, applyCommand, createGame, stepGame } from './game';
import type { BuildingKind, Entity, GameState, PlayerId, Point } from './types';
import { updateVisibility } from './visibility';

function flatArena(seed: number, rules: GameRules = FALLBACK_RULES) {
  const state = createGame(seed, rules);
  const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
  const enemyTc = state.entities.find(e => e.owner === 2 && e.kind === 'town-center')!;
  const villagers = state.entities.filter(e => e.owner === 1 && e.kind === 'villager');
  state.entities = [tc, enemyTc, ...villagers];
  state.terrain.fill(0);
  state.elevation.fill(0);
  tc.position = { x: 20, y: 20 };
  enemyTc.position = { x: 95, y: 95 };
  playerFor(state, 1).food = 2000;
  playerFor(state, 1).wood = 2000;
  playerFor(state, 1).gold = 2000;
  playerFor(state, 1).stone = 2000;
  playerFor(state, 1).populationCap = 40;
  visibilityFor(state, 1).explored.fill(1);
  visibilityFor(state, 1).visible.fill(1);
  updateVisibility(state);
  return { state, tc, enemyTc, villagers };
}

function spawnBuilding(
  state: GameState,
  kind: BuildingKind,
  owner: PlayerId,
  position: Point,
  buildProgress?: number,
): Entity {
  const civRules = state.rules.civilizations?.[playerFor(state, owner).civilization] ?? state.rules;
  const rule = civRules.buildings[kind] ?? state.rules.buildings[kind];
  const entity: Entity = {
    id: state.nextId++,
    kind,
    owner,
    position: { ...position },
    hp: buildProgress === undefined ? rule.hp : Math.max(1, Math.round(rule.hp * buildProgress)),
    maxHp: rule.hp,
    radius: rule.radius,
    ...(rule.footprint ? { footprint: { ...rule.footprint } } : {}),
    ...(buildProgress !== undefined ? { buildProgress } : {}),
    ...(kind === 'farm' && buildProgress === undefined ? { resourceKind: 'food' as const, amount: rule.farmAmount ?? 175 } : {}),
    activity: 'idle',
    order: { kind: 'idle' },
  };
  state.entities.push(entity);
  return entity;
}

function runUntil(state: GameState, maxTicks: number, predicate: () => boolean): boolean {
  for (let i = 0; i < maxTicks; i++) {
    if (predicate()) return true;
    stepGame(state);
  }
  return predicate();
}

describe('#454 — post-construction continuation onto any nearby unfinished foundation', () => {
  it('continues from a completed House onto a nearby unfinished Barracks of a different type', () => {
    const { state, villagers } = flatArena(4541);
    const v = villagers[0]!;
    state.entities = state.entities.filter(e => e.kind === 'town-center' || e.id === v.id);
    const house = spawnBuilding(state, 'house', 1, { x: 30, y: 30 }, 0.999);
    const barracks = spawnBuilding(state, 'barracks', 1, { x: 35, y: 30 }, 0);
    v.position = { x: 28.8, y: 30 };
    updateVisibility(state);

    expect(applyCommand(state, {
      kind: 'order', player: 1, entityIds: [v.id], target: house.position, targetId: house.id,
    })).toEqual({ ok: true });

    stepGame(state);
    expect(house.buildProgress).toBeUndefined();
    expect(v.order).toEqual({ kind: 'build', targetId: barracks.id });

    expect(runUntil(state, 1500, () => barracks.buildProgress === undefined)).toBe(true);
    expect(barracks.hp).toBe(barracks.maxHp);
    expect(v.order.kind).toBe('idle');
  });

  it('chains a single villager through House -> Blacksmith -> Archery Range -> Stone Gate -> Stone Wall without going idle', () => {
    const { state, villagers } = flatArena(4542);
    const v = villagers[0]!;
    state.entities = state.entities.filter(e => e.kind === 'town-center' || e.id === v.id);
    playerFor(state, 1).age = 1;
    // Completed Barracks prerequisite far away so Archery Range is legal without interfering with the chain.
    spawnBuilding(state, 'barracks', 1, { x: 12, y: 20 });
    v.position = { x: 28.8, y: 30 };
    updateVisibility(state);

    // Plain (unshifted) builds in reverse order so the villager starts on the House
    // with no orderQueue and must rely solely on #454 post-build continuation.
    const placements: Array<{ building: BuildingKind; target: Point; orientation?: 'x' | 'y' }> = [
      { building: 'stone-wall', target: { x: 47.5, y: 30.5 } },
      { building: 'stone-gate', target: { x: 44, y: 30.5 }, orientation: 'x' },
      { building: 'archery-range', target: { x: 39.5, y: 30.5 } },
      { building: 'blacksmith', target: { x: 34.5, y: 30.5 } },
      { building: 'house', target: { x: 30, y: 30 } },
    ];
    for (const p of placements) {
      expect(applyCommand(state, {
        kind: 'build', player: 1, builderIds: [v.id],
        building: p.building, target: p.target,
        ...(p.orientation ? { orientation: p.orientation } : {}),
      })).toEqual({ ok: true });
    }
    expect(v.orderQueue).toBeUndefined();

    const chainKinds: BuildingKind[] = ['house', 'blacksmith', 'archery-range', 'stone-gate', 'stone-wall'];
    const sites = chainKinds.map(kind =>
      state.entities.find(e => e.owner === 1 && e.kind === kind && e.buildProgress !== undefined)!,
    );
    expect(sites.every(Boolean)).toBe(true);
    expect(v.order).toEqual({ kind: 'build', targetId: sites[0]!.id });

    const completedOrder: BuildingKind[] = [];
    const seen = new Set<number>();
    let idleTicksWhileUnfinished = 0;

    for (let t = 0; t < 6500 && completedOrder.length < sites.length; t++) {
      stepGame(state);
      for (const s of sites) {
        if (!seen.has(s.id) && s.buildProgress === undefined) {
          seen.add(s.id);
          completedOrder.push(s.kind as BuildingKind);
        }
      }
      if (completedOrder.length < sites.length && v.order.kind === 'idle') {
        idleTicksWhileUnfinished++;
      }
    }

    expect(completedOrder).toEqual(chainKinds);
    expect(idleTicksWhileUnfinished).toBe(0);
    expect(sites.every(s => s.buildProgress === undefined && s.hp === s.maxHp)).toBe(true);
    expect(v.order.kind).toBe('idle');
  });

  it('redirects both on-site and walking co-builders from a finished House onto a nearby unfinished Market', () => {
    const { state, villagers } = flatArena(4543);
    const [v1, v2] = villagers;
    state.entities = state.entities.filter(e => e.kind === 'town-center' || e.id === v1!.id || e.id === v2!.id);
    playerFor(state, 1).age = 1;
    const house = spawnBuilding(state, 'house', 1, { x: 30, y: 30 }, 0.999);
    const market = spawnBuilding(state, 'market', 1, { x: 35, y: 30 }, 0);

    // v1 stands on-site (`building`); v2 walks up from 6 tiles west (`moving`, 11 tiles from market, 5 tiles from house).
    v1!.position = { x: 28.8, y: 30 };
    v2!.position = { x: 24, y: 30 };
    updateVisibility(state);

    expect(applyCommand(state, {
      kind: 'order', player: 1, entityIds: [v1!.id, v2!.id], target: house.position, targetId: house.id,
    })).toEqual({ ok: true });

    stepGame(state);
    expect(house.buildProgress).toBeUndefined();
    expect(v1!.order).toEqual({ kind: 'build', targetId: market.id });
    expect(v2!.order).toEqual({ kind: 'build', targetId: market.id });

    let bothBuilt = false;
    expect(runUntil(state, 2000, () => {
      if (v1!.activity === 'building' && v2!.activity === 'building') bothBuilt = true;
      return market.buildProgress === undefined;
    })).toBe(true);
    expect(bothBuilt).toBe(true);
    expect(market.hp).toBe(market.maxHp);
  });

  it('builds a nearby unfinished House after a Lumber Camp before gathering, while still auto-chopping when no foundation is nearby (#430)', () => {
    // With a nearby unfinished House: builds the House first.
    {
      const { state, villagers } = flatArena(4544);
      const v = villagers[0]!;
      state.entities = state.entities.filter(e => e.kind === 'town-center' || e.id === v.id);
      const camp = spawnBuilding(state, 'lumber-camp', 1, { x: 30, y: 30 }, 0.999);
      const house = spawnBuilding(state, 'house', 1, { x: 30, y: 34 }, 0);
      const tree = addNode(state, 'tree', { x: 33.5, y: 30 });
      const initialWood = tree.amount;
      v.position = { x: 28.8, y: 30 };
      updateVisibility(state);

      expect(applyCommand(state, {
        kind: 'order', player: 1, entityIds: [v.id], target: camp.position, targetId: camp.id,
      })).toEqual({ ok: true });

      stepGame(state);
      expect(camp.buildProgress).toBeUndefined();
      expect(v.order).toEqual({ kind: 'build', targetId: house.id });
      expect(runUntil(state, 1000, () => house.buildProgress === undefined)).toBe(true);
      expect(tree.amount).toBe(initialWood);
    }

    // With NO unfinished foundation nearby: auto-chops wood and banks it (#430).
    {
      const { state, villagers } = flatArena(4545);
      const v = villagers[0]!;
      state.entities = state.entities.filter(e => e.kind === 'town-center' || e.id === v.id);
      const camp = spawnBuilding(state, 'lumber-camp', 1, { x: 30, y: 30 }, 0.999);
      const tree = addNode(state, 'tree', { x: 33.5, y: 30 });
      v.position = { x: 28.8, y: 30 };
      updateVisibility(state);

      expect(applyCommand(state, {
        kind: 'order', player: 1, entityIds: [v.id], target: camp.position, targetId: camp.id,
      })).toEqual({ ok: true });

      stepGame(state);
      expect(camp.buildProgress).toBeUndefined();
      expect(v.order).toEqual({ kind: 'gather', targetId: tree.id });
      const woodBefore = playerFor(state, 1).wood;
      expect(runUntil(state, 1800, () => playerFor(state, 1).wood > woodBefore)).toBe(true);
    }

    // Chained House -> Lumber Camp -> auto-chop wood once the Lumber Camp finishes!
    {
      const { state, villagers } = flatArena(4546);
      const v = villagers[0]!;
      state.entities = state.entities.filter(e => e.kind === 'town-center' || e.id === v.id);
      const house = spawnBuilding(state, 'house', 1, { x: 30, y: 30 }, 0.999);
      const camp = spawnBuilding(state, 'lumber-camp', 1, { x: 34, y: 30 }, 0);
      const tree = addNode(state, 'tree', { x: 37.5, y: 30 });
      v.position = { x: 28.8, y: 30 };
      updateVisibility(state);

      expect(applyCommand(state, {
        kind: 'order', player: 1, entityIds: [v.id], target: house.position, targetId: house.id,
      })).toEqual({ ok: true });

      expect(runUntil(state, 1200, () => camp.buildProgress === undefined)).toBe(true);
      expect(v.order).toEqual({ kind: 'gather', targetId: tree.id });
      const woodBefore = playerFor(state, 1).wood;
      expect(runUntil(state, 1800, () => playerFor(state, 1).wood > woodBefore)).toBe(true);
    }
  });

  it('preserves 1-per-farm distribution for 3 villagers on 3 farms (#436) and sends surplus farm co-builders to any nearby unfinished building', () => {
    // 3 villagers building 3 farms distribute 1-per-farm with 0 idle.
    {
      const { state, tc, villagers } = flatArena(4547);
      spawnBuilding(state, 'mill', 1, { x: tc.position.x + 12, y: tc.position.y });
      villagers.forEach((v, i) => {
        v.position = { x: tc.position.x + 2.8, y: tc.position.y - 1 + i * 0.9 };
      });
      const builderIds = villagers.map(v => v.id);
      const spots: Point[] = [
        { x: tc.position.x, y: tc.position.y - 3.5 },
        { x: tc.position.x, y: tc.position.y + 3.5 },
        { x: tc.position.x + 3.5, y: tc.position.y },
      ];
      for (const spot of spots) {
        expect(applyCommand(state, {
          kind: 'build', player: 1, builderIds, building: 'farm', target: spot,
        })).toEqual({ ok: true });
      }
      const farms = state.entities.filter(e => e.owner === 1 && e.kind === 'farm');
      expect(farms).toHaveLength(3);

      expect(runUntil(state, 3000, () =>
        farms.every(f => f.buildProgress === undefined)
        && villagers.every(v => v.order.kind === 'gather'),
      )).toBe(true);

      const claimedIds = new Set(villagers.map(v => v.order.kind === 'gather' ? v.order.targetId : -1));
      expect(claimedIds.size).toBe(3);
      expect(villagers.filter(v => v.order.kind === 'idle')).toHaveLength(0);
    }

    // 2 villagers finish 1 farm while a House sits unfinished nearby -> 1 farms the farm, 1 builds the House.
    {
      const { state, villagers } = flatArena(4548);
      const [v1, v2] = villagers;
      state.entities = state.entities.filter(e => e.kind === 'town-center' || e.id === v1!.id || e.id === v2!.id);
      const farm = spawnBuilding(state, 'farm', 1, { x: 30, y: 30 }, 0.999);
      const house = spawnBuilding(state, 'house', 1, { x: 34, y: 30 }, 0);
      v1!.position = { x: 29.5, y: 30 };
      v2!.position = { x: 30.5, y: 30 };
      updateVisibility(state);

      expect(applyCommand(state, {
        kind: 'order', player: 1, entityIds: [v1!.id, v2!.id], target: farm.position, targetId: farm.id,
      })).toEqual({ ok: true });

      stepGame(state);
      expect(farm.buildProgress).toBeUndefined();
      expect([v1!, v2!].filter(v => v.order.kind === 'gather' && v.order.targetId === farm.id)).toHaveLength(1);
      expect([v1!, v2!].filter(v => v.order.kind === 'build' && v.order.targetId === house.id)).toHaveLength(1);
      expect(runUntil(state, 1000, () => house.buildProgress === undefined)).toBe(true);
    }
  });

  it('does not trek across the map to an unfinished foundation beyond the 10-tile scan radius', () => {
    const { state, villagers } = flatArena(4549);
    const v = villagers[0]!;
    state.entities = state.entities.filter(e => e.kind === 'town-center' || e.id === v.id);
    const house = spawnBuilding(state, 'house', 1, { x: 30, y: 30 }, 0.999);
    // Just outside 10 tiles from both site (10.5) and builder (11.7), plus one across the map (30).
    const outsideRadius = spawnBuilding(state, 'barracks', 1, { x: 40.5, y: 30 }, 0);
    const acrossMap = spawnBuilding(state, 'house', 1, { x: 60, y: 30 }, 0);
    v.position = { x: 28.8, y: 30 };
    updateVisibility(state);

    expect(applyCommand(state, {
      kind: 'order', player: 1, entityIds: [v.id], target: house.position, targetId: house.id,
    })).toEqual({ ok: true });

    stepGame(state);
    expect(house.buildProgress).toBeUndefined();
    expect(v.order.kind).toBe('idle');
    expect(outsideRadius.buildProgress).toBe(0);
    expect(acrossMap.buildProgress).toBe(0);
  });

  it('keeps explicit Shift-queued orders ahead of post-build auto-continuation (#406)', () => {
    const { state, villagers } = flatArena(4550);
    const v = villagers[0]!;
    state.entities = state.entities.filter(e => e.kind === 'town-center' || e.id === v.id);
    const house = spawnBuilding(state, 'house', 1, { x: 30, y: 30 }, 0.999);
    const nearbyBarracks = spawnBuilding(state, 'barracks', 1, { x: 34, y: 30 }, 0);
    const waypoint: Point = { x: 22, y: 36 };
    v.position = { x: 28.8, y: 30 };
    updateVisibility(state);

    expect(applyCommand(state, {
      kind: 'order', player: 1, entityIds: [v.id], target: house.position, targetId: house.id,
    })).toEqual({ ok: true });
    expect(applyCommand(state, {
      kind: 'order', player: 1, entityIds: [v.id], target: waypoint, queue: true,
    })).toEqual({ ok: true });

    expect(runUntil(state, 1000, () =>
      house.buildProgress === undefined && v.order.kind === 'idle' && v.orderQueue === undefined,
    )).toBe(true);
    expect(Math.hypot(v.position.x - waypoint.x, v.position.y - waypoint.y)).toBeLessThan(0.3);
    expect(nearbyBarracks.buildProgress).toBe(0);
  });

  it('ignores enemy foundations, incompatible builder kinds (fish-trap), and legacy pre-v20 replays, and stays deterministic across JSON', () => {
    // Enemy foundation & fishing-ship-only fish-trap must never attract a villager builder.
    {
      const { state, villagers } = flatArena(4551);
      const v = villagers[0]!;
      state.entities = state.entities.filter(e => e.kind === 'town-center' || e.id === v.id);
      const house = spawnBuilding(state, 'house', 1, { x: 30, y: 30 }, 0.999);
      const enemyBarracks = spawnBuilding(state, 'barracks', 2, { x: 34, y: 30 }, 0);
      const fishTrap = spawnBuilding(state, 'fish-trap', 1, { x: 30, y: 34 }, 0);
      v.position = { x: 28.8, y: 30 };
      updateVisibility(state);

      expect(applyCommand(state, {
        kind: 'order', player: 1, entityIds: [v.id], target: house.position, targetId: house.id,
      })).toEqual({ ok: true });

      stepGame(state);
      expect(house.buildProgress).toBeUndefined();
      expect(v.order.kind).toBe('idle');
      expect(enemyBarracks.buildProgress).toBe(0);
      expect(fishTrap.buildProgress).toBe(0);
    }

    // Legacy pre-v20 replay gating: without solidResourceVersion >= 2, House does NOT continue to Barracks.
    {
      const { state, villagers } = flatArena(4552);
      state.solidResourceVersion = 1;
      const v = villagers[0]!;
      state.entities = state.entities.filter(e => e.kind === 'town-center' || e.id === v.id);
      const house = spawnBuilding(state, 'house', 1, { x: 30, y: 30 }, 0.999);
      const barracks = spawnBuilding(state, 'barracks', 1, { x: 34, y: 30 }, 0);
      v.position = { x: 28.8, y: 30 };
      updateVisibility(state);

      expect(applyCommand(state, {
        kind: 'order', player: 1, entityIds: [v.id], target: house.position, targetId: house.id,
      })).toEqual({ ok: true });

      stepGame(state);
      expect(house.buildProgress).toBeUndefined();
      expect(v.order.kind).toBe('idle');
      expect(barracks.buildProgress).toBe(0);
    }

    // Deterministic across JSON snapshot round-trip.
    const runDeterminism = (roundTrip: boolean) => {
      const { state, villagers } = flatArena(4553);
      const v = villagers[0]!;
      state.entities = state.entities.filter(e => e.kind === 'town-center' || e.id === v.id);
      const house = spawnBuilding(state, 'house', 1, { x: 30, y: 30 }, 0.999);
      const barracks = spawnBuilding(state, 'barracks', 1, { x: 34, y: 30 }, 0);
      const blacksmith = spawnBuilding(state, 'blacksmith', 1, { x: 34, y: 34 }, 0);
      v.position = { x: 28.8, y: 30 };
      updateVisibility(state);

      expect(applyCommand(state, {
        kind: 'order', player: 1, entityIds: [v.id], target: house.position, targetId: house.id,
      })).toEqual({ ok: true });

      stepGame(state);
      expect(house.buildProgress).toBeUndefined();
      expect(v.order).toEqual({ kind: 'build', targetId: barracks.id });

      const active = roundTrip ? JSON.parse(JSON.stringify(state)) as GameState : state;
      const activeBarracks = active.entities.find(e => e.id === barracks.id)!;
      const activeBlacksmith = active.entities.find(e => e.id === blacksmith.id)!;
      expect(runUntil(active, 3000, () =>
        activeBarracks.buildProgress === undefined && activeBlacksmith.buildProgress === undefined,
      )).toBe(true);
      return synchronizationHash(active);
    };

    expect(runDeterminism(true)).toBe(runDeterminism(false));
  });
});
