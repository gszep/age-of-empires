import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { FALLBACK_RULES, rulesFromManifest, type ContentManifest, type GameRules, type VillagerGatherTask } from './data';
import { addNode, applyCommand, carryCapacityFor, createGame, planContextCommand, stepGame } from './game';
import { checksumState } from './checksum';
import type { BuildingKind, Entity, GameState, ResourceKind } from './types';
import { playerFor } from './army-teams';

const manifest: ContentManifest | undefined = existsSync('public/imported/aoe2/manifest.json')
  ? JSON.parse(readFileSync('public/imported/aoe2/manifest.json', 'utf8')) : undefined;
const imported = manifest && rulesFromManifest(manifest);
function arena(rules: GameRules): GameState {
  const state = createGame(52, rules);
  state.entities = state.entities.filter(e => e.owner !== 0);
  state.terrain.fill(0); state.elevation.fill(0);
  return state;
}
function building(state: GameState, kind: BuildingKind, x: number, owner: 1 | 2 = 1): Entity {
  const rules = state.rules.buildings[kind];
  const e: Entity = { id: state.nextId++, kind, owner, position: { x, y: 60 }, hp: rules.hp, maxHp: rules.hp,
    radius: rules.radius, activity: 'idle', order: { kind: 'idle' } };
  state.entities.push(e); return e;
}
function loaded(state: GameState, task: VillagerGatherTask, resource: ResourceKind): Entity {
  const worker = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
  worker.position = { x: 42, y: 60 };
  worker.carrying = { kind: resource, amount: carryCapacityFor(state, 1, task), task,
    node: task === 'fisher' ? 'shore-fish' : resource === 'food' ? 'berries' : resource === 'wood' ? 'tree' : resource };
  const source = addNode(state, worker.carrying.node!, { x: 50.5, y: 60.5 });
  expect(applyCommand(state, { kind: 'order', player: 1, entityIds: [worker.id], target: source.position, targetId: source.id }).ok).toBe(true);
  // Returning after the source disappeared must use the load's remembered task.
  state.entities = state.entities.filter(e => e.id !== source.id);
  return worker;
}
function bank(state: GameState, worker: Entity, resource: ResourceKind): number {
  const before = playerFor(state, 1)[resource];
  for (let tick = 0; tick < 600 && playerFor(state, 1)[resource] === before; tick++) stepGame(state);
  expect(worker.carrying).toBeUndefined();
  return playerFor(state, 1)[resource] - before;
}

for (const [mode, rules] of [['fallback', FALLBACK_RULES], ['owned', imported]] as const) {
  describe.skipIf(!rules)(`${mode} drop-site routing`, () => {
    it.each([
      ['forager', 'food', 'mill'], ['farmer', 'food', 'mill'], ['hunter', 'food', 'mill'], ['shepherd', 'food', 'mill'],
      ['lumberjack', 'wood', 'lumber-camp'], ['goldminer', 'gold', 'mining-camp'], ['stonemason', 'stone', 'mining-camp'],
    ] as const)('banks %s loads at %s-compatible sites rather than the nearer dock', (task, resource, kind) => {
      const state = arena(rules!);
      building(state, 'dock', 40);
      const site = building(state, kind, 46);
      const worker = loaded(state, task, resource);
      const amount = worker.carrying!.amount, before = playerFor(state, 1)[resource];
      stepGame(state);
      expect(playerFor(state, 1)[resource]).toBe(before);
      expect(bank(state, worker, resource)).toBe(amount);
      expect(Math.hypot(worker.position.x - site.position.x, worker.position.y - site.position.y))
        .toBeLessThanOrEqual(worker.radius + site.radius + 0.3);
    });

    it('lets the fisherman bank fish at the dock and replays the deposit across JSON', () => {
      const state = arena(rules!);
      building(state, 'dock', 40);
      const worker = loaded(state, 'fisher', 'food');
      const amount = worker.carrying!.amount, before = playerFor(state, 1).food;
      const resumed = JSON.parse(JSON.stringify(state)) as GameState;
      stepGame(state); stepGame(resumed);
      expect(playerFor(state, 1).food - before).toBe(amount);
      expect(worker.carrying).toBeUndefined();
      expect(checksumState(resumed)).toBe(checksumState(state));
    });

    it('does not deposit at an enemy site or an unfinished one', () => {
      const state = arena(rules!);
      building(state, 'mill', 40, 2);
      building(state, 'mill', 44).buildProgress = 0.5;
      const worker = loaded(state, 'forager', 'food');
      const amount = worker.carrying!.amount;
      expect(bank(state, worker, 'food')).toBe(amount);
      const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
      expect(Math.hypot(worker.position.x - tc.position.x, worker.position.y - tc.position.y))
        .toBeLessThanOrEqual(worker.radius + tc.radius + 0.3);
    });
  });
}

it.skipIf(!manifest)('honours imported empty acceptance and empty worker sites instead of open defaults', () => {
  const data = structuredClone(manifest!);
  data.entities.mill.accepts = [];
  const state = arena(rulesFromManifest(data));
  building(state, 'mill', 40);
  const worker = loaded(state, 'forager', 'food');
  const before = playerFor(state, 1).food;
  stepGame(state);
  expect(playerFor(state, 1).food).toBe(before);
  expect(bank(state, worker, 'food')).toBe(10);
  data.entities['villager-forager'].gather!.dropSites = [];
  const blocked = arena(rulesFromManifest(data));
  building(blocked, 'mill', 40);
  const waiting = loaded(blocked, 'forager', 'food');
  const initial = playerFor(blocked, 1).food;
  for (let tick = 0; tick < 10; tick++) stepGame(blocked);
  expect(playerFor(blocked, 1).food).toBe(initial);
  expect(waiting.carrying?.amount).toBe(10);
  expect(waiting.order.kind).toBe('idle');
});

it.skipIf(!imported)('matches the open acceptance sets for shared buildings and gathering tasks', () => {
  for (const [kind, rule] of Object.entries(FALLBACK_RULES.buildings)) {
    expect([...imported!.buildings[kind as BuildingKind].accepts].sort(), kind).toEqual([...rule.accepts].sort());
  }
  // Imported tasks also name the Inca-only Settlement (DAT dropsites.json lists
  // 2556); the shared comparison covers the buildings the open rules carry.
  const shared = new Set(Object.keys(FALLBACK_RULES.buildings));
  for (const [task, rule] of Object.entries(FALLBACK_RULES.villagerGather)) {
    expect([...(imported!.villagerGather[task as VillagerGatherTask].dropSites ?? [])].filter(kind => shared.has(kind)).sort(), task)
      .toEqual([...(rule.dropSites ?? [])].sort());
  }
});

for (const [mode, rules] of [['fallback', FALLBACK_RULES], ['owned', imported]] as const) {
  describe.skipIf(!rules)(`${mode} manual force-drop at a clicked drop-off (#414)`, () => {
    /** A villager that has genuinely gathered a few units of `resource` from
     * `source`, standing next to it, still ordered onto it. */
    const gatherer = (state: GameState, resource: ResourceKind, node: Parameters<typeof addNode>[1]) => {
      const worker = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
      const source = addNode(state, node, { x: 50.5, y: 60.5 });
      worker.position = { x: 51.4, y: 60.5 };
      expect(applyCommand(state, { kind: 'order', player: 1, entityIds: [worker.id], target: source.position, targetId: source.id }).ok).toBe(true);
      for (let tick = 0; tick < 800 && (worker.carrying?.amount ?? 0) < 3; tick++) stepGame(state);
      expect(worker.carrying?.kind).toBe(resource);
      expect(worker.carrying!.amount).toBeGreaterThan(0);
      return { worker, source };
    };

    /** The right-click a player makes on the building: the same pure plan the
     * view dispatches, then the applied command. */
    const rightClick = (state: GameState, selection: Entity[], site: Entity) => {
      const command = planContextCommand(state, 1, selection, { ...site.position }, site);
      expect(command?.kind).toBe('order');
      expect(command && 'targetId' in command && command.targetId).toBe(site.id);
      expect(applyCommand(state, command!)).toEqual({ ok: true });
    };

    it.each([
      ['food', 'mill', 'berries'], ['wood', 'lumber-camp', 'tree'],
      ['gold', 'mining-camp', 'gold'], ['stone', 'mining-camp', 'stone'],
    ] as const)('banks a carried %s load at a right-clicked %s and resumes that gather', (resource, kind, node) => {
      const state = arena(rules!);
      const site = building(state, kind, 40);
      const { worker, source } = gatherer(state, resource, node);
      const carried = worker.carrying!.amount, before = playerFor(state, 1)[resource];
      rightClick(state, [worker], site);
      expect(worker.order).toEqual({ kind: 'drop', targetId: site.id, resumeId: source.id });
      for (let tick = 0; tick < 1200 && worker.carrying; tick++) stepGame(state);
      expect(worker.carrying).toBeUndefined();
      expect(playerFor(state, 1)[resource] - before).toBe(carried);
      // And the interrupted gather is taken back up: the worker walks back to
      // the very node it was working and gathers again.
      expect(worker.order).toEqual({ kind: 'gather', targetId: source.id });
      for (let tick = 0; tick < 800 && (worker.carrying?.amount ?? 0) < 1; tick++) stepGame(state);
      expect(worker.carrying?.kind).toBe(resource);
    });

    it('drops at a right-clicked town center instead of garrisoning, and leaves the empty-villager garrison alone', () => {
      const state = arena(rules!);
      const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
      const { worker, source } = gatherer(state, 'food', 'berries');
      const carried = worker.carrying!.amount, before = playerFor(state, 1).food;
      rightClick(state, [worker], tc);
      expect(worker.order).toEqual({ kind: 'drop', targetId: tc.id, resumeId: source.id });
      for (let tick = 0; tick < 1200 && worker.carrying; tick++) stepGame(state);
      expect(worker.carrying).toBeUndefined();
      expect(playerFor(state, 1).food - before).toBe(carried);
      expect(worker.order).toEqual({ kind: 'gather', targetId: source.id });
      // An empty villager still garrisons by right-click, as before.
      applyCommand(state, { kind: 'stop', player: 1, entityIds: [worker.id] });
      expect(applyCommand(state, { kind: 'order', player: 1, entityIds: [worker.id], target: tc.position, targetId: tc.id }).ok).toBe(true);
      expect(worker.order).toEqual({ kind: 'garrison', targetId: tc.id });
    });

    it('does not drop a load the building does not take, and drops a fishing load at the dock', () => {
      const state = arena(rules!);
      building(state, 'mill', 40);
      const dock = building(state, 'dock', 44);
      // Wood at a mill is not an accepted load: the click stays an ordinary move.
      const woodWorker = state.entities.filter(e => e.owner === 1 && e.kind === 'villager')[1]!;
      woodWorker.position = { x: 42, y: 60 };
      woodWorker.carrying = { kind: 'wood', amount: 4, task: 'lumberjack', node: 'tree' };
      const command = planContextCommand(state, 1, [woodWorker], { x: 40, y: 60 },
        state.entities.find(e => e.kind === 'mill' && e.owner === 1)!);
      expect(applyCommand(state, command!)).toEqual({ ok: true });
      expect(woodWorker.order.kind).not.toBe('drop');
      expect(woodWorker.carrying?.amount).toBe(4);

      // A fishing ship's fish load goes to the dock it clicked and back to work.
      const ship = state.entities.find(e => e.owner === 1 && e.kind === 'fishing-ship')
        ?? state.entities[state.entities.push({ id: state.nextId++, kind: 'fishing-ship', owner: 1,
          position: { x: 46, y: 60 }, hp: 50, maxHp: 50, radius: 0.4, activity: 'idle', order: { kind: 'idle' } }) - 1];
      const fish = addNode(state, 'shore-fish', { x: 48.5, y: 60.5 });
      ship.carrying = { kind: 'food', amount: 7, node: 'shore-fish' };
      expect(applyCommand(state, { kind: 'order', player: 1, entityIds: [ship.id], target: fish.position, targetId: fish.id }).ok).toBe(true);
      expect(ship.order).toEqual({ kind: 'gather', targetId: fish.id });
      const before = playerFor(state, 1).food;
      rightClick(state, [ship], dock);
      expect(ship.order).toEqual({ kind: 'drop', targetId: dock.id, resumeId: fish.id });
      for (let tick = 0; tick < 1200 && ship.carrying; tick++) stepGame(state);
      expect(ship.carrying).toBeUndefined();
      expect(playerFor(state, 1).food - before).toBe(7);
      expect(ship.order).toEqual({ kind: 'gather', targetId: fish.id });
    });

    it('refuses an enemy or unfinished site and keeps the load', () => {
      const state = arena(rules!);
      building(state, 'mill', 40, 2);
      const unfinished = building(state, 'mill', 44);
      unfinished.buildProgress = 0.5;
      const { worker, source } = gatherer(state, 'food', 'berries');
      const carried = worker.carrying!.amount, before = playerFor(state, 1).food;
      rightClick(state, [worker], state.entities.find(e => e.kind === 'mill' && e.owner === 2)!);
      expect(worker.carrying?.amount).toBe(carried);
      expect(playerFor(state, 1).food).toBe(before);
      expect(worker.order.kind).not.toBe('drop');
      // The unfinished own mill is a build order, as before.
      applyCommand(state, { kind: 'order', player: 1, entityIds: [worker.id], target: source.position, targetId: source.id });
      for (let tick = 0; tick < 800 && (worker.carrying?.amount ?? 0) < 1; tick++) stepGame(state);
      rightClick(state, [worker], unfinished);
      expect(worker.order.kind).toBe('build');
      expect(worker.carrying?.amount).toBeGreaterThan(0);
    });

    it('runs a shift-queued move after the drop instead of resuming the old gather (#414)', () => {
      const state = arena(rules!);
      const site = building(state, 'mill', 40);
      const { worker, source } = gatherer(state, 'food', 'berries');
      const carried = worker.carrying!.amount, before = playerFor(state, 1).food;
      rightClick(state, [worker], site);
      expect(worker.order).toEqual({ kind: 'drop', targetId: site.id, resumeId: source.id });
      // A shift-clicked move queues behind the running drop...
      const waypoint = { x: 34, y: 60 };
      expect(applyCommand(state, {
        kind: 'order', player: 1, entityIds: [worker.id], target: waypoint, queue: true,
      })).toEqual({ ok: true });
      expect(worker.orderQueue).toEqual([{ target: waypoint }]);
      // ...the drop still banks the whole load at the mill...
      for (let tick = 0; tick < 1200 && worker.carrying; tick++) stepGame(state);
      expect(worker.carrying).toBeUndefined();
      expect(playerFor(state, 1).food - before).toBe(carried);
      // ...and the queued move then runs instead of the automatic return to
      // the berries the resume would have taken.
      for (let tick = 0; tick < 600 && worker.order.kind !== 'move'; tick++) stepGame(state);
      expect(worker.order).toEqual({ kind: 'move', target: waypoint });
      expect(worker.orderQueue).toBeUndefined();
      for (let tick = 0; tick < 600 && worker.order.kind !== 'idle'; tick++) stepGame(state);
      expect(worker.order).toEqual({ kind: 'idle' });
      expect(Math.hypot(worker.position.x - waypoint.x, worker.position.y - waypoint.y)).toBeLessThan(2);
      // It never went back to the berries it was interrupted on.
      expect(Math.hypot(worker.position.x - source.position.x, worker.position.y - source.position.y)).toBeGreaterThan(4);
      expect(worker.orderQueue).toBeUndefined();
    });

    it('replays the deposit across a JSON round-trip', () => {
      const state = arena(rules!);
      const site = building(state, 'mill', 40);
      const { worker } = gatherer(state, 'food', 'berries');
      rightClick(state, [worker], site);
      // Copy once the drop walk holds a route, as the banking-walk test does:
      // a snapshot taken while a cleared `path` key still exists-but-undefined
      // re-appends the key after a JSON round-trip and reorders the entity.
      stepGame(state);
      const resumed = JSON.parse(JSON.stringify(state)) as GameState;
      stepGame(state); stepGame(resumed);
      expect(checksumState(resumed)).toBe(checksumState(state));
    });
  });
}

it('keeps the pre-v19 resolution for legacy matches', () => {
  const state = arena(FALLBACK_RULES);
  // A recording from before the bump carries no version marker, so the old
  // right-click meaning survives byte for byte.
  delete (state as { controlFeelVersion?: 1 }).controlFeelVersion;
  const site = building(state, 'mill', 40);
  const worker = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
  worker.position = { x: 42, y: 60 };
  worker.carrying = { kind: 'food', amount: 5, task: 'forager', node: 'berries' };
  const command = planContextCommand(state, 1, [worker], { x: 40, y: 60 }, site);
  expect(applyCommand(state, command!)).toEqual({ ok: true });
  expect(worker.order.kind).not.toBe('drop');
  expect(worker.carrying?.amount).toBe(5);
});
