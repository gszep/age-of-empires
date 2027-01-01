import { describe, expect, it } from 'vitest';
import { applyCommand, createGame, stepGame } from './game';
import { cachedGame } from './test-helpers/game-cache';
import { playerFor } from './army-teams';

const game = () => cachedGame('random-map|arabia|42', () => createGame());

describe('order queue and shift-click continuations', () => {
  it('queues a shift-clicked order behind the one it is doing', () => {
    // Issue #38. The reference's shift-click: a route laid without waiting for
    // each leg, and each leg decided when the unit gets there.
    const state = game();
    const unit = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
    const first = { x: unit.position.x + 4, y: unit.position.y };
    const second = { x: unit.position.x + 4, y: unit.position.y + 4 };
    expect(applyCommand(state, { kind: 'order', player: 1, entityIds: [unit.id], target: first })).toEqual({ ok: true });
    expect(applyCommand(state, {
      kind: 'order', player: 1, entityIds: [unit.id], target: second, queue: true,
    })).toEqual({ ok: true });
    // The first is what it is doing; the second is waiting.
    expect(unit.order).toEqual({ kind: 'move', target: first });
    expect(unit.orderQueue).toHaveLength(1);

    // Walk until it takes the second leg of its own accord.
    let took = false;
    for (let i = 0; i < 2000 && !took; i++) {
      stepGame(state);
      took = unit.order.kind === 'move'
        && Math.abs(unit.order.target.y - second.y) < 1e-9;
    }
    expect(took, 'never went on to the queued waypoint').toBe(true);
    expect(unit.orderQueue).toBeUndefined();
  });

  it('throws the queue away on a fresh order or a stop', () => {
    const state = game();
    const unit = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
    const away = { x: unit.position.x + 4, y: unit.position.y };
    const queue = () => applyCommand(state, {
      kind: 'order', player: 1, entityIds: [unit.id], target: away, queue: true,
    });
    applyCommand(state, { kind: 'order', player: 1, entityIds: [unit.id], target: away });
    queue(); queue();
    expect(unit.orderQueue).toHaveLength(2);
    // An unshifted order replaces the whole plan, not just the current step.
    applyCommand(state, { kind: 'order', player: 1, entityIds: [unit.id], target: away });
    expect(unit.orderQueue).toBeUndefined();
    queue();
    applyCommand(state, { kind: 'stop', player: 1, entityIds: [unit.id] });
    expect(unit.orderQueue).toBeUndefined();
  });

  it('gives an idle unit a shift-clicked order straight away', () => {
    // Nothing to queue behind: the first click of a route must simply go.
    const state = game();
    const unit = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
    applyCommand(state, { kind: 'stop', player: 1, entityIds: [unit.id] });
    const away = { x: unit.position.x + 4, y: unit.position.y };
    applyCommand(state, { kind: 'order', player: 1, entityIds: [unit.id], target: away, queue: true });
    expect(unit.order).toEqual({ kind: 'move', target: away });
    expect(unit.orderQueue).toBeUndefined();
  });

  it('processes all queued orders sequentially (#290: regression test for shift-queue continuation)', () => {
    // Issue #290: shift click queueing villager actions has stopped working.
    // When multiple shift-clicked orders are queued, each should be taken
    // from the queue and executed after the previous one completes.
    const state = game();
    const unit = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;

    const p1 = { x: unit.position.x + 4, y: unit.position.y };
    const p2 = { x: unit.position.x + 8, y: unit.position.y };
    const p3 = { x: unit.position.x + 8, y: unit.position.y + 4 };

    // Queue three waypoints: one normal order, two shift-clicked
    expect(applyCommand(state, { kind: 'order', player: 1, entityIds: [unit.id], target: p1 })).toEqual({ ok: true });
    expect(applyCommand(state, { kind: 'order', player: 1, entityIds: [unit.id], target: p2, queue: true })).toEqual({ ok: true });
    expect(applyCommand(state, { kind: 'order', player: 1, entityIds: [unit.id], target: p3, queue: true })).toEqual({ ok: true });

    // Verify the queue is set up correctly
    expect(unit.order).toEqual({ kind: 'move', target: p1 });
    expect(unit.orderQueue).toHaveLength(2);

    // Walk through first leg
    let reachedP2 = false;
    for (let i = 0; i < 2000 && !reachedP2; i++) {
      stepGame(state);
      reachedP2 = unit.order.kind === 'move'
        && Math.abs(unit.order.target.x - p2.x) < 1e-9
        && Math.abs(unit.order.target.y - p2.y) < 1e-9;
    }
    expect(reachedP2, 'never went to second waypoint').toBe(true);
    expect(unit.orderQueue).toHaveLength(1);

    // Walk through second leg
    let reachedP3 = false;
    for (let i = 0; i < 2000 && !reachedP3; i++) {
      stepGame(state);
      reachedP3 = unit.order.kind === 'move'
        && Math.abs(unit.order.target.x - p3.x) < 1e-9
        && Math.abs(unit.order.target.y - p3.y) < 1e-9;
    }
    expect(reachedP3, 'never went to third waypoint').toBe(true);
    expect(unit.orderQueue).toBeUndefined();
  });

  it('continues queued orders when a dequeued order becomes idle during assignment (#290)', () => {
    // Issue #290 asked whether shift-queued orders still run. The simulation
    // queue drain does work (verified tick-by-tick); this test pins that
    // contract: a queued order taken while the unit is mid-order executes to
    // completion, and the queue drains completely.
    const state = game();
    const unit = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;

    const p1 = { x: unit.position.x + 4, y: unit.position.y };
    const p2 = { x: unit.position.x + 8, y: unit.position.y };

    // Give the unit a move order
    expect(applyCommand(state, { kind: 'order', player: 1, entityIds: [unit.id], target: p1 })).toEqual({ ok: true });
    expect(unit.order.kind).toBe('move');

    // Queue a second move order
    expect(applyCommand(state, { kind: 'order', player: 1, entityIds: [unit.id], target: p2, queue: true })).toEqual({ ok: true });
    expect(unit.orderQueue).toHaveLength(1);
    const queuedTarget = unit.orderQueue![0].target;

    // Walk until first order completes and the queued one finishes too.
    // The queued order executed iff the unit ends idle at its target.
    let reachedQueuedTarget = false;
    for (let i = 0; i < 2100 && !reachedQueuedTarget; i++) {
      stepGame(state);
      reachedQueuedTarget = unit.order.kind === 'idle'
        && Math.abs(unit.position.x - queuedTarget.x) < 1e-9
        && Math.abs(unit.position.y - queuedTarget.y) < 1e-9;
    }
    expect(reachedQueuedTarget, 'queued order was not executed after the previous order completed').toBe(true);

    // The queue drained completely: no leftover orders.
    expect(unit.orderQueue).toBeUndefined();
  });

  describe('orderQueue preemption over automatic worker continuations (#406)', () => {
    const setupOpenArena = () => {
      const state = game();
      // Keep both town centers -- without player 2's, the match is over on the
      // first tick and the whole sim freezes (isDefeated: no TC => defeated).
      // Everything else (gaia, stray resources) goes, for a deterministic arena.
      state.entities = state.entities.filter(e =>
        (e.owner === 1 && e.kind === 'villager') || e.kind === 'town-center');
      state.terrain.fill(0);
      state.elevation.fill(0);
      playerFor(state, 1).wood = 500;
      playerFor(state, 1).food = 500;
      playerFor(state, 1).stone = 500;
      const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
      tc.position = { x: 20, y: 20 };
      state.entities.find(e => e.owner === 2 && e.kind === 'town-center')!.position = { x: 90.5, y: 90.5 };
      // A finished Mill, so the farm scenarios keep building farms once #405's
      // building prerequisites land and a farm needs one.
      const millRules = state.rules.buildings.mill;
      state.entities.push({
        id: state.nextId++, kind: 'mill', owner: 1, position: { x: 15.5, y: 20.5 },
        radius: millRules.radius, hp: millRules.hp, maxHp: millRules.hp,
        activity: 'idle', order: { kind: 'idle' },
      });
      const workers = state.entities.filter(e => e.owner === 1 && e.kind === 'villager');
      workers[0].position = { x: 24, y: 20 };
      workers.slice(1).forEach((w, idx) => { w.position = { x: 10, y: 10 + idx * 2 }; });
      return { state, tc, worker: workers[0], worker2: workers[1] };
    };

    it.each([
      'gather-depletion',
      'farm-completion',
      'farm-depletion-with-auto-reseed',
      'two-houses-then-tree',
    ] as const)('preempts automatic continuation in scenario: %s', scenario => {
      const { state, worker } = setupOpenArena();
      const waypoint = { x: 32, y: 20 };

      if (scenario === 'gather-depletion') {
        // Two adjacent trees: without a queue, depleting treeA auto-continues to treeB via nextToWork.
        // With a Shift-queued order, worker banks the wood from treeA and goes to the queued waypoint instead.
        const treeA = {
          id: state.nextId++, kind: 'resource' as const, owner: 0 as const,
          position: { x: 24.5, y: 20 }, radius: 0.4, hp: 1, maxHp: 1,
          resourceKind: 'wood' as const, amount: 3, activity: 'idle' as const, order: { kind: 'idle' as const },
        };
        const treeB = {
          id: state.nextId++, kind: 'resource' as const, owner: 0 as const,
          position: { x: 24.5, y: 21 }, radius: 0.4, hp: 1, maxHp: 1,
          resourceKind: 'wood' as const, amount: 100, activity: 'idle' as const, order: { kind: 'idle' as const },
        };
        state.entities.push(treeA, treeB);
        const woodBefore = playerFor(state, 1).wood;

        expect(applyCommand(state, { kind: 'order', player: 1, entityIds: [worker.id], target: treeA.position, targetId: treeA.id })).toEqual({ ok: true });
        expect(applyCommand(state, { kind: 'order', player: 1, entityIds: [worker.id], target: waypoint, queue: true })).toEqual({ ok: true });

        for (let i = 0; i < 1500 && !(worker.order.kind === 'idle' && worker.orderQueue === undefined); i++) {
          stepGame(state);
        }
        expect(treeA.amount).toBe(0);
        expect(treeB.amount).toBe(100);
        expect(playerFor(state, 1).wood).toBe(woodBefore + 3);
        expect(worker.orderQueue).toBeUndefined();
        expect(Math.hypot(worker.position.x - waypoint.x, worker.position.y - waypoint.y)).toBeLessThan(0.2);
      } else if (scenario === 'farm-completion') {
        // Without a queue, finishing a farm auto-transitions the builder into gathering that farm.
        // With a Shift-queued order behind the farm build, the villager finishes the farm and moves on.
        expect(applyCommand(state, {
          kind: 'build', player: 1, builderIds: [worker.id], building: 'farm', target: { x: 25.5, y: 20.5 },
        })).toEqual({ ok: true });
        const farm = state.entities.find(e => e.kind === 'farm' && e.owner === 1)!;
        const farmFood = state.rules.buildings.farm.farmAmount!;
        expect(applyCommand(state, {
          kind: 'order', player: 1, entityIds: [worker.id], target: waypoint, queue: true,
        })).toEqual({ ok: true });

        for (let i = 0; i < 1500 && !(worker.order.kind === 'idle' && worker.orderQueue === undefined); i++) {
          stepGame(state);
        }
        expect(farm.buildProgress).toBeUndefined();
        expect(farm.amount).toBe(farmFood);
        expect(worker.orderQueue).toBeUndefined();
        expect(Math.hypot(worker.position.x - waypoint.x, worker.position.y - waypoint.y)).toBeLessThan(0.2);
      } else if (scenario === 'farm-depletion-with-auto-reseed') {
        // Even with autoReseedFarms enabled and plenty of wood, a Shift-queued order preempts reseedFarm.
        playerFor(state, 1).autoReseedFarms = true;
        expect(applyCommand(state, {
          kind: 'build', player: 1, builderIds: [worker.id], building: 'farm', target: { x: 24.5, y: 20.5 },
        })).toEqual({ ok: true });
        const farm = state.entities.find(e => e.kind === 'farm' && e.owner === 1)!;
        for (let i = 0; i < 1000 && farm.buildProgress !== undefined; i++) stepGame(state);
        expect(farm.buildProgress).toBeUndefined();
        expect(worker.order).toEqual({ kind: 'gather', targetId: farm.id });
        farm.amount = 2;
        const woodAfterInitialFarm = playerFor(state, 1).wood;
        const foodBeforeHarvest = playerFor(state, 1).food;

        expect(applyCommand(state, {
          kind: 'order', player: 1, entityIds: [worker.id], target: waypoint, queue: true,
        })).toEqual({ ok: true });

        for (let i = 0; i < 1500 && !(worker.order.kind === 'idle' && worker.orderQueue === undefined); i++) {
          stepGame(state);
        }
        expect(farm.dead).toBe(true);
        expect(state.entities.filter(e => e.kind === 'farm' && !e.dead)).toHaveLength(0);
        expect(playerFor(state, 1).wood).toBe(woodAfterInitialFarm);
        expect(playerFor(state, 1).food).toBe(foodBeforeHarvest + 2);
        expect(worker.orderQueue).toBeUndefined();
        expect(Math.hypot(worker.position.x - waypoint.x, worker.position.y - waypoint.y)).toBeLessThan(0.2);
      } else {
        // Shift-build two separated houses, then Shift-gather a tree.
        const tree = {
          id: state.nextId++, kind: 'resource' as const, owner: 0 as const,
          position: { x: 33, y: 20 }, radius: 0.4, hp: 1, maxHp: 1,
          resourceKind: 'wood' as const, amount: 50, activity: 'idle' as const, order: { kind: 'idle' as const },
        };
        state.entities.push(tree);
        expect(applyCommand(state, {
          kind: 'build', player: 1, builderIds: [worker.id], building: 'house', target: { x: 25, y: 20 }, queue: true,
        })).toEqual({ ok: true });
        expect(applyCommand(state, {
          kind: 'build', player: 1, builderIds: [worker.id], building: 'house', target: { x: 30, y: 20 }, queue: true,
        })).toEqual({ ok: true });
        expect(applyCommand(state, {
          kind: 'order', player: 1, entityIds: [worker.id], target: tree.position, targetId: tree.id, queue: true,
        })).toEqual({ ok: true });

        const houses = state.entities.filter(e => e.kind === 'house' && e.owner === 1);
        expect(houses).toHaveLength(2);
        for (let i = 0; i < 3000 && tree.amount === 50; i++) {
          stepGame(state);
        }
        expect(houses[0].buildProgress).toBeUndefined();
        expect(houses[1].buildProgress).toBeUndefined();
        expect(tree.amount).toBeLessThan(50);
        expect(worker.orderQueue).toBeUndefined();
      }
    });

    it('does not retarget to a reachable neighbour while a queued order waits behind an unreachable node', () => {
      // A tree sealed off by water: walked as far as the ground allows and
      // still out of reach, the base rules hand the worker to the nearest
      // reachable same-kind node. A Shift-queued plan keeps the worker on its
      // own plan instead (#406's unreachable-node guard).
      const exercise = (legacy: boolean) => {
        const { state, worker } = setupOpenArena();
        if (legacy) delete state.orderQueueVersion;
        // A four-by-four water patch around the island tree, so the shore is
        // as far as any walker gets.
        for (let y = 19; y < 23; y++) for (let x = 29; x < 33; x++) state.terrain[y * state.width + x] = 23;
        const islandTree = {
          id: state.nextId++, kind: 'resource' as const, owner: 0 as const,
          position: { x: 30.5, y: 20.5 }, radius: 0.4, hp: 1, maxHp: 1,
          resourceKind: 'wood' as const, amount: 100, activity: 'idle' as const, order: { kind: 'idle' as const },
        };
        const nearTree = {
          id: state.nextId++, kind: 'resource' as const, owner: 0 as const,
          position: { x: 26.5, y: 20.5 }, radius: 0.4, hp: 1, maxHp: 1,
          resourceKind: 'wood' as const, amount: 100, activity: 'idle' as const, order: { kind: 'idle' as const },
        };
        state.entities.push(islandTree, nearTree);
        const waypoint = { x: 20, y: 26 };
        expect(applyCommand(state, { kind: 'order', player: 1, entityIds: [worker.id], target: islandTree.position, targetId: islandTree.id })).toEqual({ ok: true });
        expect(applyCommand(state, { kind: 'order', player: 1, entityIds: [worker.id], target: waypoint, queue: true })).toEqual({ ok: true });
        for (let i = 0; i < 3000 && !(worker.order.kind === 'idle' && worker.orderQueue === undefined); i++) stepGame(state);
        return { state, worker, islandTree, nearTree, waypoint };
      };

      // Current rules: the worker banks nothing, keeps its plan and ends at the
      // waypoint; both trees stand untouched.
      const current = exercise(false);
      expect(current.worker.orderQueue).toBeUndefined();
      expect(Math.hypot(current.worker.position.x - current.waypoint.x, current.worker.position.y - current.waypoint.y)).toBeLessThan(0.2);
      expect(current.islandTree.amount).toBe(100);
      expect(current.nearTree.amount).toBe(100);

      // Legacy rules: the unreachable node hands the worker to its reachable
      // neighbour, and the queued waypoint never runs.
      const legacy = exercise(true);
      expect(legacy.nearTree.amount).toBeLessThan(100);
      expect(Math.hypot(legacy.worker.position.x - legacy.waypoint.x, legacy.worker.position.y - legacy.waypoint.y)).toBeGreaterThan(1);
    });

    it('a plain build replaces the whole plan, while a legacy plain build leaves the queue standing', () => {
      const exercise = (legacy: boolean) => {
        const { state, worker } = setupOpenArena();
        if (legacy) delete state.orderQueueVersion;
        const first = { x: 28, y: 20 };
        const second = { x: 32, y: 20 };
        expect(applyCommand(state, { kind: 'order', player: 1, entityIds: [worker.id], target: first })).toEqual({ ok: true });
        expect(applyCommand(state, { kind: 'order', player: 1, entityIds: [worker.id], target: second, queue: true })).toEqual({ ok: true });
        expect(worker.orderQueue).toHaveLength(1);
        const result = applyCommand(state, {
          kind: 'build', player: 1, builderIds: [worker.id], building: 'house', target: { x: 26, y: 24 },
        });
        expect(result).toEqual({ ok: true });
        expect(worker.order.kind).toBe('build');
        const queueAfterBuild = worker.orderQueue;
        for (let i = 0; i < 2000; i++) stepGame(state);
        return { worker, queueAfterBuild, second };
      };

      // Current rules: the plain build clears the queue, and after the house
      // completes nothing is left to run: the worker stays by its house.
      const current = exercise(false);
      expect(current.queueAfterBuild).toBeUndefined();
      expect(Math.hypot(current.worker.position.x - current.second.x, current.worker.position.y - current.second.y)).toBeGreaterThan(1);
      expect(current.worker.orderQueue).toBeUndefined();

      // Legacy rules: the plain build never touched the queue, so the queued
      // waypoint resumes once the house is finished.
      const legacy = exercise(true);
      expect(legacy.queueAfterBuild).toHaveLength(1);
      expect(legacy.worker.orderQueue).toBeUndefined();
      expect(Math.hypot(legacy.worker.position.x - legacy.second.x, legacy.worker.position.y - legacy.second.y)).toBeLessThan(0.2);
    });

    it('a queued build entry is skipped, not garrisoned, when another builder finished the site', () => {
      // The review's late-builder case: an idle villager builds the Shift-placed
      // watch tower at once while a busy one holds the same foundation in its
      // queue. When the busy villager's work ends the tower is already
      // finished, and the stale build entry must not become a garrison order.
      const { state, worker, worker2 } = setupOpenArena();
      playerFor(state, 1).age = 1;
      const farPoint = { x: 60, y: 20 };
      const afterTower = { x: 26, y: 28 };
      // Worker 2 walks a long leg first, so the tower is finished long before
      // it becomes free; worker (idle) starts the tower immediately.
      expect(applyCommand(state, { kind: 'order', player: 1, entityIds: [worker2.id], target: farPoint })).toEqual({ ok: true });
      expect(applyCommand(state, {
        kind: 'build', player: 1, builderIds: [worker.id, worker2.id], building: 'watch-tower', target: { x: 28, y: 24 }, queue: true,
      })).toEqual({ ok: true });
      expect(applyCommand(state, { kind: 'order', player: 1, entityIds: [worker2.id], target: afterTower, queue: true })).toEqual({ ok: true });
      const tower = state.entities.find(e => e.kind === 'watch-tower')!;
      expect(tower.buildProgress).toBe(0);
      // The idle builder took the site now; the busy one queued it, tagged as a build.
      expect(worker.order).toEqual({ kind: 'build', targetId: tower.id });
      expect(worker2.orderQueue).toEqual([
        { target: { x: 28, y: 24 }, targetId: tower.id, build: true },
        { target: afterTower, targetId: undefined },
      ]);

      // The tower is finished by worker alone, while worker2 is still walking.
      for (let i = 0; i < 1500 && tower.buildProgress !== undefined; i++) stepGame(state);
      expect(tower.buildProgress).toBeUndefined();
      expect(Math.hypot(worker2.position.x - farPoint.x, worker2.position.y - farPoint.y)).toBeGreaterThan(1);
      expect(state.entities.includes(worker2)).toBe(true);

      // Worker2's long leg ends after the tower is up: the stale build entry
      // is dropped without garrisoning, and the next queued order runs.
      for (let i = 0; i < 3000 && !(worker2.order.kind === 'idle' && worker2.orderQueue === undefined); i++) stepGame(state);
      expect(tower.garrison).toBeUndefined();
      expect(state.entities.includes(worker2)).toBe(true);
      expect(worker2.orderQueue).toBeUndefined();
      expect(Math.hypot(worker2.position.x - afterTower.x, worker2.position.y - afterTower.y)).toBeLessThan(0.2);
    });
  });
});
