import { describe, expect, it } from 'vitest';
import { playerFor, visibilityFor } from './army-teams';
import { checksumState } from './checksum';
import { TICKS_PER_SECOND, type NodeKind } from './data';
import { addNode, applyCommand, createGame, stepGame } from './game';
import type { BuildingKind, Entity, GameState, PlayerId, Point, ResourceKind, UnitKind } from './types';
import { isEntityVisible, updateVisibility } from './visibility';
import { classifyRallyDestination, collectRallyOverlays } from '../view/rally-overlay';
import { rallyFlagPosition } from '../view/selection';

function flatArena(seed: number) {
  const state = createGame(seed);
  const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
  const enemyTc = state.entities.find(e => e.owner === 2 && e.kind === 'town-center')!;
  const villagers = state.entities.filter(e => e.owner === 1 && e.kind === 'villager');
  state.entities = [tc, enemyTc, ...villagers];
  state.terrain.fill(0);
  state.elevation.fill(0);
  tc.position = { x: 30, y: 30 };
  enemyTc.position = { x: 95, y: 95 };
  playerFor(state, 1).food = 1000;
  playerFor(state, 1).wood = 1000;
  playerFor(state, 1).gold = 1000;
  playerFor(state, 1).stone = 1000;
  playerFor(state, 1).populationCap = 40;
  updateVisibility(state);
  return { state, tc, enemyTc, villagers };
}

function spawnUnit(state: GameState, kind: UnitKind, owner: PlayerId, position: Point): Entity {
  const rule = state.rules.units[kind];
  const entity: Entity = {
    id: state.nextId++,
    kind,
    owner,
    position: { ...position },
    hp: rule.hp,
    maxHp: rule.hp,
    radius: rule.radius,
    ...(rule.foodAmount !== undefined ? { resourceKind: 'food' as const, amount: rule.foodAmount } : {}),
    activity: 'idle',
    order: { kind: 'idle' },
  };
  state.entities.push(entity);
  return entity;
}

function spawnBuilding(state: GameState, kind: BuildingKind, owner: PlayerId, position: Point): Entity {
  const rule = state.rules.buildings[kind];
  const entity: Entity = {
    id: state.nextId++,
    kind,
    owner,
    position: { ...position },
    hp: rule.hp,
    maxHp: rule.hp,
    radius: rule.radius,
    ...(rule.footprint ? { footprint: { ...rule.footprint } } : {}),
    ...(kind === 'farm' ? { resourceKind: 'food' as const, amount: rule.farmAmount ?? 175 } : {}),
    activity: 'idle',
    order: { kind: 'idle' },
  };
  state.entities.push(entity);
  return entity;
}

function trainAndWaitUnit(
  state: GameState, building: Entity, unit: 'villager' | 'fishing-ship' = 'villager',
): Entity {
  const before = new Set(state.entities.map(e => e.id));
  expect(applyCommand(state, { kind: 'train', player: 1, buildingId: building.id, unit })).toEqual({ ok: true });
  const limit = Math.round(state.rules.units[unit].trainSeconds * TICKS_PER_SECOND) + 40;
  for (let i = 0; i < limit; i++) {
    stepGame(state);
    const spawned = state.entities.find(e => !before.has(e.id) && e.owner === 1 && e.kind === unit && !e.dead);
    if (spawned) return spawned;
  }
  throw new Error(`${unit} did not spawn within ${limit} ticks`);
}

function runUntil(state: GameState, maxTicks: number, predicate: () => boolean): boolean {
  for (let i = 0; i < maxTicks; i++) {
    if (predicate()) return true;
    stepGame(state);
  }
  return predicate();
}

describe('#451 — TC/Dock resource rally persistence & mid-walk retargeting', () => {
  it('keeps TC tree rally active across chopped woodline, keeps flag & gather highlight, dispatches new villagers, and stays JSON-deterministic', () => {
    const runScenario = (roundTrip: boolean) => {
      const { state, tc, villagers } = flatArena(45101);
      const chopper = villagers[0];
      state.entities = state.entities.filter(e => e.kind === 'town-center' || e.id === chopper.id);

      const tree1 = addNode(state, 'tree', { x: 35.5, y: 30.5 });
      tree1.amount = 2;
      const tree2 = addNode(state, 'tree', { x: 36.5, y: 30.5 });
      const tree3 = addNode(state, 'tree', { x: 37.5, y: 30.5 });
      chopper.position = { x: 34.5, y: 30.5 };
      updateVisibility(state);

      expect(applyCommand(state, {
        kind: 'rally', player: 1, buildingId: tc.id, target: tree1.position, targetId: tree1.id,
      })).toEqual({ ok: true });
      expect(tc.rally).toEqual({ target: tree1.position, targetId: tree1.id });
      expect(classifyRallyDestination(state, 1, tc).kind).toBe('gather');
      expect(rallyFlagPosition(state, 1, tc)).toEqual(tree1.position);

      // Chop tree1 down completely.
      expect(applyCommand(state, {
        kind: 'order', player: 1, entityIds: [chopper.id], target: tree1.position, targetId: tree1.id,
      })).toEqual({ ok: true });
      expect(runUntil(state, 600, () => (tree1.amount ?? 0) <= 0)).toBe(true);
      expect(applyCommand(state, { kind: 'stop', player: 1, entityIds: [chopper.id] })).toEqual({ ok: true });

      // Rally must immediately retarget to adjacent tree2 with visible flag & gather overlay styling.
      expect(tc.rally).toEqual({ target: tree2.position, targetId: tree2.id });
      expect(rallyFlagPosition(state, 1, tc)).toEqual(tree2.position);
      expect(classifyRallyDestination(state, 1, tc).kind).toBe('gather');
      const overlays = collectRallyOverlays(state, 1, [tc.id]);
      expect(overlays).toHaveLength(1);
      expect(overlays[0].showFlag).toBe(true);
      expect(overlays[0].destinationKind).toBe('gather');
      expect(overlays[0].toWorld).toEqual(tree2.position);

      // Wait until tree1 decays and is swept completely out of state.entities.
      expect(runUntil(state, 120, () => !state.entities.some(e => e.id === tree1.id))).toBe(true);
      expect(tc.rally).toEqual({ target: tree2.position, targetId: tree2.id });

      const active = roundTrip ? JSON.parse(JSON.stringify(state)) as GameState : state;
      const activeTc = active.entities.find(e => e.id === tc.id)!;
      const activeTree2 = active.entities.find(e => e.id === tree2.id)!;
      const activeTree3 = active.entities.find(e => e.id === tree3.id)!;

      // Newly trained villager automatically chops tree2 and banks wood.
      const fresh = trainAndWaitUnit(active, activeTc, 'villager');
      expect(fresh.order).toEqual({ kind: 'gather', targetId: activeTree2.id });
      const woodAfterTrain = playerFor(active, 1).wood;
      expect(runUntil(active, 2000, () => playerFor(active, 1).wood > woodAfterTrain)).toBe(true);
      expect(activeTree2.amount!).toBeLessThan(state.rules.nodes.tree.amount);

      // Chain depletion: once tree2 is also felled, rally advances onto tree3!
      activeTree2.amount = 1;
      expect(runUntil(active, 1200, () => (activeTree2.amount ?? 0) <= 0)).toBe(true);
      expect(activeTc.rally).toEqual({ target: activeTree3.position, targetId: activeTree3.id });
      expect(rallyFlagPosition(active, 1, activeTc)).toEqual(activeTree3.position);
      expect(classifyRallyDestination(active, 1, activeTc).kind).toBe('gather');

      return { hash: checksumState(active), wood: playerFor(active, 1).wood };
    };

    const direct = runScenario(false);
    const restored = runScenario(true);
    expect(restored).toEqual(direct);
  });

  it('seamlessly retargets a villager walking toward a distant rallied tree that gets chopped mid-walk without hijacking to a closer straggler', () => {
    const { state, tc, villagers } = flatArena(45102);
    const chopper = villagers[0];
    state.entities = state.entities.filter(e => e.kind === 'town-center' || e.id === chopper.id);

    // Distant woodline > 16 tiles east of TC + lumber camp nearby for fast banking.
    const tree1 = addNode(state, 'tree', { x: 50.5, y: 30.5 });
    tree1.amount = 1;
    const tree2 = addNode(state, 'tree', { x: 51.5, y: 30.5 });
    // Straggler tree much closer to the walking villager near TC: must NOT hijack the walker.
    const stragglerNearTc = addNode(state, 'tree', { x: 35.5, y: 34.5 });
    spawnBuilding(state, 'lumber-camp', 1, { x: 48, y: 33 });
    chopper.position = { x: 49.5, y: 30.5 };
    updateVisibility(state);

    expect(applyCommand(state, {
      kind: 'rally', player: 1, buildingId: tc.id, target: tree1.position, targetId: tree1.id,
    })).toEqual({ ok: true });

    // Train walker while tree1 is still standing; walker spawns ~18 tiles west of tree1.
    const walker = trainAndWaitUnit(state, tc, 'villager');
    expect(walker.order).toEqual({ kind: 'gather', targetId: tree1.id });

    // While walker is mid-walk (> 14 tiles away from tree1), chopper fells tree1.
    expect(applyCommand(state, {
      kind: 'order', player: 1, entityIds: [chopper.id], target: tree1.position, targetId: tree1.id,
    })).toEqual({ ok: true });
    expect(runUntil(state, 400, () => (tree1.amount ?? 0) <= 0)).toBe(true);
    expect(applyCommand(state, { kind: 'stop', player: 1, entityIds: [chopper.id] })).toEqual({ ok: true });
    stepGame(state);

    // Both TC rally and mid-walk villager must retarget directly onto adjacent tree2.
    expect(tc.rally).toEqual({ target: tree2.position, targetId: tree2.id });
    expect(walker.order).toEqual({ kind: 'gather', targetId: tree2.id });

    const woodBefore = playerFor(state, 1).wood;
    expect(runUntil(state, 2500, () => playerFor(state, 1).wood > woodBefore)).toBe(true);
    expect(tree2.amount!).toBeLessThan(state.rules.nodes.tree.amount);
    expect(stragglerNearTc.amount).toBe(state.rules.nodes.tree.amount);
  });

  it.each([
    ['gold', 'gold', 'stone'],
    ['stone', 'stone', 'gold'],
    ['berries', 'food', 'tree'],
  ] as [NodeKind, ResourceKind, NodeKind][])(
    'retargets TC %s rally onto the next %s node (never a closer %s decoy) and banks %s',
    (nodeKind, resource, decoyKind) => {
      const { state, tc, villagers } = flatArena(45103);
      const worker = villagers[0];
      state.entities = state.entities.filter(e => e.kind === 'town-center' || e.id === worker.id);

      const first = addNode(state, nodeKind, { x: 34.5, y: 30.5 });
      first.amount = 2;
      // Closer foreign decoy (distance 1.0) must be ignored in favor of matching family (distance 2.0).
      const decoy = addNode(state, decoyKind, { x: 35.5, y: 30.5 });
      const next = addNode(state, nodeKind, { x: 34.5, y: 32.5 });
      const decoySheep = nodeKind === 'berries'
        ? spawnUnit(state, 'sheep', 1, { x: 34.5, y: 31.5 })
        : undefined;
      worker.position = { x: 33.5, y: 30.5 };
      updateVisibility(state);

      expect(applyCommand(state, {
        kind: 'rally', player: 1, buildingId: tc.id, target: first.position, targetId: first.id,
      })).toEqual({ ok: true });
      expect(applyCommand(state, {
        kind: 'order', player: 1, entityIds: [worker.id], target: first.position, targetId: first.id,
      })).toEqual({ ok: true });

      expect(runUntil(state, 600, () => (first.amount ?? 0) <= 0)).toBe(true);
      expect(applyCommand(state, { kind: 'stop', player: 1, entityIds: [worker.id] })).toEqual({ ok: true });
      stepGame(state);

      expect(tc.rally).toEqual({ target: next.position, targetId: next.id });
      expect(rallyFlagPosition(state, 1, tc)).toEqual(next.position);
      expect(classifyRallyDestination(state, 1, tc).kind).toBe('gather');

      const fresh = trainAndWaitUnit(state, tc, 'villager');
      expect(fresh.order).toEqual({ kind: 'gather', targetId: next.id });
      const bankAfterTrain = playerFor(state, 1)[resource];
      expect(runUntil(state, 2000, () => playerFor(state, 1)[resource] > bankAfterTrain)).toBe(true);
      expect(next.amount!).toBeLessThan(state.rules.nodes[nodeKind].amount);
      expect(decoy.amount).toBe(state.rules.nodes[decoyKind].amount);
      if (decoySheep) {
        expect(decoySheep.dead).toBeFalsy();
        expect(decoySheep.amount).toBe(state.rules.units.sheep.foodAmount);
      }
    },
  );

  it('retargets TC shore-fish rally to shore-fish, Dock fish rally to fish, and TC farm rally to a nearby free owned farm', () => {
    // 1. TC shore-fish -> next shore-fish (ignoring closer deep ocean fish).
    {
      const { state, tc, villagers } = flatArena(45104);
      const fisher = villagers[0];
      state.entities = state.entities.filter(e => e.kind === 'town-center' || e.id === fisher.id);
      for (let y = 28; y <= 34; y++) {
        for (let x = 35; x <= 38; x++) state.terrain[y * state.width + x] = 1;
      }
      const shore1 = addNode(state, 'shore-fish', { x: 35.5, y: 30.5 });
      shore1.amount = 2;
      addNode(state, 'fish', { x: 36.5, y: 30.5 });
      const shore2 = addNode(state, 'shore-fish', { x: 35.5, y: 32.5 });
      fisher.position = { x: 34.5, y: 30.5 };
      updateVisibility(state);

      expect(applyCommand(state, {
        kind: 'rally', player: 1, buildingId: tc.id, target: shore1.position, targetId: shore1.id,
      })).toEqual({ ok: true });
      expect(applyCommand(state, {
        kind: 'order', player: 1, entityIds: [fisher.id], target: shore1.position, targetId: shore1.id,
      })).toEqual({ ok: true });
      expect(runUntil(state, 600, () => (shore1.amount ?? 0) <= 0)).toBe(true);
      expect(applyCommand(state, { kind: 'stop', player: 1, entityIds: [fisher.id] })).toEqual({ ok: true });
      stepGame(state);

      expect(tc.rally).toEqual({ target: shore2.position, targetId: shore2.id });
      const fresh = trainAndWaitUnit(state, tc, 'villager');
      expect(fresh.order).toEqual({ kind: 'gather', targetId: shore2.id });
    }

    // 2. Dock fish rally -> next nearby fish for fishing ships.
    {
      const { state } = flatArena(45105);
      state.entities = state.entities.filter(e => e.kind === 'town-center');
      for (let y = 20; y <= 40; y++) {
        for (let x = 20; x <= 50; x++) state.terrain[y * state.width + x] = 1;
      }
      const dock = spawnBuilding(state, 'dock', 1, { x: 20.5, y: 30.5 });
      const ship = spawnUnit(state, 'fishing-ship', 1, { x: 24.5, y: 30.5 });
      const fish1 = addNode(state, 'fish', { x: 26.5, y: 30.5 });
      fish1.amount = 2;
      const fish2 = addNode(state, 'fish-salmon', { x: 26.5, y: 33.5 });
      updateVisibility(state);

      expect(applyCommand(state, {
        kind: 'rally', player: 1, buildingId: dock.id, target: fish1.position, targetId: fish1.id,
      })).toEqual({ ok: true });
      expect(applyCommand(state, {
        kind: 'order', player: 1, entityIds: [ship.id], target: fish1.position, targetId: fish1.id,
      })).toEqual({ ok: true });
      expect(runUntil(state, 600, () => (fish1.amount ?? 0) <= 0)).toBe(true);
      expect(applyCommand(state, { kind: 'stop', player: 1, entityIds: [ship.id] })).toEqual({ ok: true });
      stepGame(state);

      expect(dock.rally).toEqual({ target: fish2.position, targetId: fish2.id });
      const freshShip = trainAndWaitUnit(state, dock, 'fishing-ship');
      expect(freshShip.order).toEqual({ kind: 'gather', targetId: fish2.id });
    }

    // 3. TC farm rally -> skips occupied farm and picks nearby free owned farm.
    {
      const { state, tc, villagers } = flatArena(45106);
      const [farmer1, busyFarmer] = villagers;
      state.entities = state.entities.filter(
        e => e.kind === 'town-center' || e.id === farmer1.id || e.id === busyFarmer.id,
      );
      playerFor(state, 1).autoReseedFarms = false;

      const farm1 = spawnBuilding(state, 'farm', 1, { x: 34.5, y: 30.5 });
      farm1.amount = 2;
      const occupiedFarm = spawnBuilding(state, 'farm', 1, { x: 34.5, y: 33.5 });
      const freeFarm = spawnBuilding(state, 'farm', 1, { x: 30.5, y: 34.5 });
      farmer1.position = { x: 34.5, y: 30.5 };
      busyFarmer.position = { x: 34.5, y: 33.5 };
      updateVisibility(state);

      expect(applyCommand(state, {
        kind: 'rally', player: 1, buildingId: tc.id, target: farm1.position, targetId: farm1.id,
      })).toEqual({ ok: true });
      expect(applyCommand(state, {
        kind: 'order', player: 1, entityIds: [busyFarmer.id], target: occupiedFarm.position, targetId: occupiedFarm.id,
      })).toEqual({ ok: true });
      expect(applyCommand(state, {
        kind: 'order', player: 1, entityIds: [farmer1.id], target: farm1.position, targetId: farm1.id,
      })).toEqual({ ok: true });

      expect(runUntil(state, 600, () => (farm1.amount ?? 0) <= 0)).toBe(true);
      expect(applyCommand(state, { kind: 'stop', player: 1, entityIds: [farmer1.id] })).toEqual({ ok: true });

      expect(tc.rally).toEqual({ target: freeFarm.position, targetId: freeFarm.id });
      const fresh = trainAndWaitUnit(state, tc, 'villager');
      expect(fresh.order).toEqual({ kind: 'gather', targetId: freeFarm.id });
    }
  });

  it('keeps rally flag anchored and walks villagers to idle cleanly when no valid nearby trees remain', () => {
    const { state, tc, villagers } = flatArena(45107);
    const chopper = villagers[0];
    state.entities = state.entities.filter(e => e.kind === 'town-center' || e.id === chopper.id);

    const loneTree = addNode(state, 'tree', { x: 35.5, y: 30.5 });
    loneTree.amount = 2;
    // Unscouted tree 8 tiles away: must never be leaked through fog.
    const hiddenTree = addNode(state, 'tree', { x: 43.5, y: 30.5 });
    // Visible distant enemy forest 27 tiles away: beyond the 12-tile woodline bound.
    const enemyForestTree = addNode(state, 'tree', { x: 62.5, y: 30.5 });
    spawnUnit(state, 'scout-cavalry', 1, { x: 60.5, y: 30.5 });
    chopper.position = { x: 34.5, y: 30.5 };
    updateVisibility(state);

    expect(isEntityVisible(state, 1, enemyForestTree)).toBe(true);
    expect(isEntityVisible(state, 1, hiddenTree)).toBe(false);

    expect(applyCommand(state, {
      kind: 'rally', player: 1, buildingId: tc.id, target: loneTree.position, targetId: loneTree.id,
    })).toEqual({ ok: true });
    expect(applyCommand(state, {
      kind: 'order', player: 1, entityIds: [chopper.id], target: loneTree.position, targetId: loneTree.id,
    })).toEqual({ ok: true });

    // Chop loneTree down and wait for it to be swept out of state.entities.
    expect(runUntil(state, 700, () => !state.entities.some(e => e.id === loneTree.id))).toBe(true);
    expect(applyCommand(state, { kind: 'stop', player: 1, entityIds: [chopper.id] })).toEqual({ ok: true });

    // Rally stays anchored at loneTree's position (never erased, never jumped to enemy forest or hidden tree).
    expect(tc.rally).toBeDefined();
    expect(tc.rally?.target).toEqual(loneTree.position);
    expect(tc.rally?.targetId).not.toBe(enemyForestTree.id);
    expect(tc.rally?.targetId).not.toBe(hiddenTree.id);
    expect(rallyFlagPosition(state, 1, tc)).toEqual(loneTree.position);
    expect(classifyRallyDestination(state, 1, tc).kind).toBe('ground');

    // Newly trained villager walks to the rallied spot and goes idle cleanly.
    const fresh = trainAndWaitUnit(state, tc, 'villager');
    expect(fresh.order).toEqual({ kind: 'move', target: loneTree.position });
    expect(runUntil(state, 600, () => fresh.order.kind === 'idle')).toBe(true);
    expect(Math.hypot(fresh.position.x - loneTree.position.x, fresh.position.y - loneTree.position.y)).toBeLessThan(0.6);
    expect(enemyForestTree.amount).toBe(state.rules.nodes.tree.amount);
    expect(hiddenTree.amount).toBe(state.rules.nodes.tree.amount);
  });

  it('honors fog privacy, supports explored-fog woodline fallback, and gates off on pre-v20 replays', () => {
    // 1. Fog privacy: a rallied tree destroyed out of sight in fog MUST NOT retarget or leak enemy action.
    {
      const { state, tc } = flatArena(45108);
      state.entities = state.entities.filter(e => e.kind === 'town-center');
      const fogTree1 = addNode(state, 'tree', { x: 48.5, y: 30.5 });
      const fogTree2 = addNode(state, 'tree', { x: 49.5, y: 30.5 });
      updateVisibility(state);
      const vis = visibilityFor(state, 1);
      for (const tree of [fogTree1, fogTree2]) {
        vis.explored[Math.floor(tree.position.y) * state.width + Math.floor(tree.position.x)] = 1;
        vis.memory[tree.id] = {
          id: tree.id, kind: 'resource', owner: 0,
          x: tree.position.x, y: tree.position.y,
          hp: 1, maxHp: 1, resource: 'wood', node: 'tree', amount: tree.amount, lastSeenAt: 0,
        };
      }
      expect(isEntityVisible(state, 1, fogTree1)).toBe(false);
      expect(applyCommand(state, {
        kind: 'rally', player: 1, buildingId: tc.id, target: fogTree1.position, targetId: fogTree1.id,
      })).toEqual({ ok: true });

      fogTree1.amount = 0;
      stepGame(state);
      expect(tc.rally?.targetId).toBe(fogTree1.id);
    }

    // 2. Explored-fog fallback: chopping a visible straggler retargets onto an explored woodline tree 7 tiles away.
    {
      const { state, tc, villagers } = flatArena(45109);
      const chopper = villagers[0];
      state.entities = state.entities.filter(e => e.kind === 'town-center' || e.id === chopper.id);
      const straggler = addNode(state, 'tree', { x: 35.5, y: 30.5 });
      straggler.amount = 2;
      const scoutedWood = addNode(state, 'tree', { x: 42.5, y: 30.5 });
      chopper.position = { x: 34.5, y: 30.5 };
      updateVisibility(state);

      expect(isEntityVisible(state, 1, scoutedWood)).toBe(false);
      const vis = visibilityFor(state, 1);
      vis.explored[Math.floor(scoutedWood.position.y) * state.width + Math.floor(scoutedWood.position.x)] = 1;
      vis.memory[scoutedWood.id] = {
        id: scoutedWood.id, kind: 'resource', owner: 0,
        x: scoutedWood.position.x, y: scoutedWood.position.y,
        hp: 1, maxHp: 1, resource: 'wood', node: 'tree', amount: scoutedWood.amount, lastSeenAt: 0,
      };

      expect(applyCommand(state, {
        kind: 'rally', player: 1, buildingId: tc.id, target: straggler.position, targetId: straggler.id,
      })).toEqual({ ok: true });
      expect(applyCommand(state, {
        kind: 'order', player: 1, entityIds: [chopper.id], target: straggler.position, targetId: straggler.id,
      })).toEqual({ ok: true });

      expect(runUntil(state, 600, () => (straggler.amount ?? 0) <= 0)).toBe(true);
      expect(applyCommand(state, { kind: 'stop', player: 1, entityIds: [chopper.id] })).toEqual({ ok: true });
      stepGame(state);

      expect(tc.rally).toEqual({ target: scoutedWood.position, targetId: scoutedWood.id });
      expect(rallyFlagPosition(state, 1, tc)).toEqual(scoutedWood.position);
      expect(classifyRallyDestination(state, 1, tc).kind).toBe('gather');

      const fresh = trainAndWaitUnit(state, tc, 'villager');
      expect(fresh.order).toEqual({ kind: 'gather', targetId: scoutedWood.id });
      const woodAfterTrain = playerFor(state, 1).wood;
      expect(runUntil(state, 2500, () => playerFor(state, 1).wood > woodAfterTrain)).toBe(true);
      expect(scoutedWood.amount!).toBeLessThan(state.rules.nodes.tree.amount);
    }

    // 3. Pre-v20 legacy gating: without solidResourceVersion >= 2, rally does NOT retarget.
    {
      const { state, tc } = flatArena(45110);
      state.solidResourceVersion = 1;
      const tree1 = addNode(state, 'tree', { x: 35.5, y: 30.5 });
      addNode(state, 'tree', { x: 36.5, y: 30.5 });
      updateVisibility(state);
      expect(applyCommand(state, {
        kind: 'rally', player: 1, buildingId: tc.id, target: tree1.position, targetId: tree1.id,
      })).toEqual({ ok: true });
      tree1.amount = 0;
      tree1.dead = true;
      tree1.decayTicks = 20;
      stepGame(state);
      expect(tc.rally?.targetId).toBe(tree1.id);
    }
  });
});
