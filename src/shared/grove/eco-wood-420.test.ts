/**
 * Grove wood-relocation regression (#420).
 *
 * On Arabia v5 seed 7 the Grove economy's lumberjack relocation re-proposed
 * the same served tree to a villager the engine had already moved off it, at
 * a measured cadence of exactly 5.0 seconds (204 same-payload orders, the
 * first automatic target change happening in Feudal), clearing the active
 * gather route every time and keeping wood income near zero through the
 * Castle Age. The engine's own automatic retarget (standing space: a sealed
 * or crowded tree has no standable perimeter, `nextSolidNode` hands the
 * worker to an exposed neighbour) is correct behaviour and stays untouched;
 * these tests pin the policy side:
 *
 * - repeated Grove decisions never re-clobber an active woodcutter's route
 *   onto the crowded/unreachable tree it was bounced off;
 * - a genuine relocation (a served patch beyond the engine's continuation
 *   range that pays for its walk) is still issued;
 * - deliberate retasking to a different resource and idle assignment keep
 *   working exactly as before;
 * - the woodcutter keeps gathering productively and banks real wood.
 *
 * Scenes are built from the public simulation alone, after the manner of
 * `resource-edge.test.ts` (#381 proves the interior-tree bounce these tests
 * rely on); observations come from the real `observe`, and the full policy
 * under test is the same `createPolicy` the live seat runs.
 */
import { expect, it } from 'vitest';
import { applyCommand, createGame, stepGame } from '../../sim/game';
import { observe } from '../../sim/observe';
import { playerFor, visibilityFor } from '../../sim/army-teams';
import type { Entity, GameState, Point } from '../../sim/types';
import { createPolicy } from './executor';
import { createWoodRelocations, economy, type EconomyParams } from './eco';
import { OPENING } from './plan';

const SEED = 4207;
const params: EconomyParams = { workerCap: 26, investSmith: true, development: 'balanced' };

function board(home: Point): GameState {
  const state = createGame(SEED);
  state.entities = state.entities.filter(e => e.kind === 'town-center');
  state.terrain.fill(0);
  state.elevation.fill(0);
  const tc = state.entities.find(e => e.owner === 2 && e.kind === 'town-center')!;
  tc.position = { ...home };
  const seen = visibilityFor(state, 2);
  seen.visible.fill(1);
  seen.explored.fill(1);
  // The stripped scene must not inherit the dealt opening's census: a stale
  // population count invites emergency housing, and housing steals the
  // woodcutter as a builder. Pin the census to the workers the scene adds
  // and cap the limit at the Town Center so nothing here ever builds.
  playerFor(state, 2).population = 0;
  state.populationLimit = 5;
  return state;
}

function tree(state: GameState, at: Point, amount = 500): Entity {
  return { id: state.nextId++, kind: 'resource', owner: 0, radius: 0.5, hp: 1, maxHp: 1,
    amount, node: 'tree', resourceKind: 'wood', position: { ...at },
    order: { kind: 'idle' }, activity: 'idle' } as Entity;
}

function gold(state: GameState, at: Point): Entity {
  return { ...tree(state, at, 800), node: 'gold', resourceKind: 'gold' } as Entity;
}

function berries(state: GameState, at: Point): Entity {
  return { ...tree(state, at, 500), node: 'berries', resourceKind: 'food' } as Entity;
}

function worker(state: GameState, at: Point, gathering?: Entity): Entity {
  const rules = state.rules.units.villager;
  return { id: state.nextId++, kind: 'villager', owner: 2, hp: rules.hp, maxHp: rules.hp,
    radius: rules.radius, position: { ...at },
    order: gathering ? { kind: 'gather', targetId: gathering.id } : { kind: 'idle' },
    activity: gathering ? 'gathering' : 'idle' } as Entity;
}

/** A 5x5 solid woodline clump (spacing 1) around `center`, as in the #381
 * interior-tree scene: the centre tree has no standable perimeter. */
function clump(state: GameState, center: Point): Entity[] {
  const trees: Entity[] = [];
  for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++)
    trees.push(tree(state, { x: center.x + dx, y: center.y + dy }));
  return trees;
}

function input(state: GameState) {
  return { ...observe(state, 2), civilization: 'britons' as const };
}

const ordersFor = (commands: ReturnType<typeof economy>, id: number) =>
  commands.filter(c => c.kind === 'order' && c.entityIds.includes(id)) as Array<Extract<typeof commands[number], { kind: 'order' }>>;

/**
 * The #420 scene: a sealed interior tree served by the Town Center, and a
 * villager ordered onto it. The engine must perform its automatic standing-
 * space retarget (front tree), after which the policy must leave the
 * villager's productive route alone while it gathers and banks.
 */
function bouncedScene() {
  const state = board({ x: 49.5, y: 66.5 });
  const food = berries(state, { x: 48, y: 64.5 });
  const grid = clump(state, { x: 46.5, y: 60.5 });
  const centre = grid.find(t => t.position.x === 46.5 && t.position.y === 60.5)!;
  const villager = worker(state, { x: 46.5, y: 55.5 });
  state.entities.push(food, villager, ...grid);
  const player = playerFor(state, 2);
  player.population = 1;
  player.wood = 50; // below the barracks/mill prices: this scene only gathers
  expect(applyCommand(state, { kind: 'order', player: 2, entityIds: [villager.id],
    target: { ...centre.position }, targetId: centre.id }).ok).toBe(true);
  // Walk until the engine's automatic retarget moves the villager off the
  // sealed centre onto an exposed front tree (the first automatic target
  // change of issue #420, standing space rather than stall recovery).
  let bounced = 0;
  for (let t = 0; t < 400 && !bounced; t++) {
    stepGame(state);
    if (villager.order.kind === 'gather'
      && (villager.order as { targetId?: number }).targetId !== centre.id) bounced = t + 1;
  }
  expect(bounced).toBeGreaterThan(0);
  const front = state.entities.find(e => e.id === (villager.order as { targetId: number }).targetId)!;
  return { state, villager, centre, front, food, bounced };
}

it('repeated Grove decisions leave a bounced woodcutter chopping; the wood is cut and banked', () => {
  const { state, villager, centre, front, food } = bouncedScene();
  const policy = createPolicy();
  // The #420 clobber class: an order onto a wood node for a villager that is
  // already gathering or routing to wood. Deliberate retasks (surplus to
  // another resource, idle assignment) remain allowed and are tracked apart.
  const clobbers: { tick: number; targetId?: number }[] = [];
  const retasks: { tick: number; targetId?: number }[] = [];
  let deposited = 0, foodAssigned = 0;
  for (let decision = 0; decision < 320; decision++) {
    const observation = input(state);
    const seen = observation.entities.find(e => e.id === villager.id);
    const seenWood = seen?.order === 'gather' && seen.gatherTargetId !== undefined
      && [...observation.entities, ...observation.memory]
        .some(e => e.id === seen.gatherTargetId && e.resource === 'wood');
    const before = playerFor(state, 2).wood;
    const commands = policy(observation, OPENING, decision * 0.5);
    for (const c of commands) {
      if (c.kind === 'order' && c.entityIds.includes(villager.id)) {
        const at = c.targetId === undefined ? undefined
          : state.entities.find(e => e.id === c.targetId);
        (seenWood && at?.resourceKind === 'wood' ? clobbers : retasks)
          .push({ tick: decision, targetId: c.targetId });
      }
      if (c.kind === 'order' && c.targetId === food.id && !c.entityIds.includes(villager.id))
        foodAssigned++;
      applyCommand(state, c);
    }
    for (let t = 0; t < 10; t++) stepGame(state);
    const after = playerFor(state, 2).wood;
    if (after > before) deposited += after - before;
  }
  // The engine owns the woodcutter's route now: across every repeated decision
  // the policy never re-targets it onto the sealed centre or any other tree.
  // (Before #420 the decision after each automatic target change re-issued
  // one, clearing the active route every time.)
  expect(clobbers).toEqual([]);
  // Deliberate retasking to a different resource is untouched: any other
  // order the villager receives sends it to the food.
  for (const o of retasks) expect(o.targetId).toBe(food.id);
  // Productive: the front tree is being cut and full loads reach the bank.
  expect(front.amount!).toBeLessThan(500);
  expect(deposited).toBeGreaterThanOrEqual(10);
  // The sealed centre keeps its wood: nobody can stand at it.
  expect(centre.amount).toBe(500);
  // Idle assignment to another resource still works: later villagers are
  // sent to the berries by the same allocator.
  expect(foodAssigned).toBeGreaterThan(0);
});

it('a fresh policy never re-proposes the crowded tree, decision after decision', () => {
  const { state, villager } = bouncedScene();
  const policy = createPolicy();
  // The same post-bounce observation, replayed the way a stalled match would
  // see it: 40 consecutive decisions must not produce one route-clobbering
  // order for the woodcutter (before #420 every decision re-issued one).
  for (let decision = 0; decision < 40; decision++) {
    state.tick += 10; // advance the observation clock without moving the frozen scene
    const commands = policy(input(state), OPENING, state.tick / 20);
    for (const c of commands) {
      if (c.kind !== 'order' || !c.entityIds.includes(villager.id)) continue;
      const at = c.targetId === undefined ? undefined
        : state.entities.find(e => e.id === c.targetId);
      expect(at?.resourceKind).not.toBe('wood');
    }
  }
});

it('a lumberjack on an unserved tree is not pulled to a served tree in the same clump', () => {
  const state = board({ x: 33, y: 47 });
  const food = berries(state, { x: 30, y: 49 });
  const unserved = tree(state, { x: 25, y: 40 });        // 10.6 tiles from the bank
  const served = tree(state, { x: 27, y: 42 });          // 7.8 tiles from the bank, 2.8 from the other
  const lumberjack = worker(state, { x: 25.7, y: 40 }, unserved);
  const foragers = [worker(state, { x: 29.3, y: 49 }, food), worker(state, { x: 30.7, y: 49 }, food),
    worker(state, { x: 30, y: 48.3 }, food)];
  state.entities.push(food, unserved, served, lumberjack, ...foragers);
  // The 2.8-tile hop saves 5.6 bank tiles per loaded round trip but clears a
  // productive pose; the engine would walk the lumberjack straight back.
  expect(ordersFor(economy(input(state), params, []), lumberjack.id)).toEqual([]);
});

it('a lumberjack far from any bank still relocates to a genuine served patch', () => {
  const state = board({ x: 33, y: 47 });
  const food = berries(state, { x: 30, y: 49 });
  const far = tree(state, { x: 15, y: 40 });             // 19.3 tiles from the bank
  const patch = tree(state, { x: 29, y: 47 });           // 4.0 tiles from the bank, 15.7 from the far tree
  const lumberjack = worker(state, { x: 15.7, y: 40 }, far);
  const foragers = [worker(state, { x: 29.3, y: 49 }, food), worker(state, { x: 30.7, y: 49 }, food),
    worker(state, { x: 30, y: 48.3 }, food)];
  state.entities.push(food, far, patch, lumberjack, ...foragers);
  const commands = economy(input(state), params, []);
  const orders = ordersFor(commands, lumberjack.id);
  expect(orders).toHaveLength(1);
  expect(orders[0]!.targetId).toBe(patch.id);
});

it('a tree the engine moved a worker off is never re-proposed to that worker', () => {
  const state = board({ x: 33, y: 47 });
  const served = tree(state, { x: 30, y: 44 });          // 4.2 tiles from the bank
  const drifted = tree(state, { x: 30, y: 31 });          // 16.3 tiles out, 13 from the served tree
  const lumberjack = worker(state, { x: 30.7, y: 44 });
  state.entities.push(served, drifted, lumberjack);
  playerFor(state, 2).wood = 50; // below the mill/farm prices: nothing may build here
  const wood = createWoodRelocations();
  // First decision: the idle worker is assigned the served tree.
  const first = economy(input(state), params, [], wood);
  expect(ordersFor(first, lumberjack.id)[0]?.targetId).toBe(served.id);
  expect(wood.proposed.get(lumberjack.id)).toBe(served.id);
  // The engine's automatic continuation moves the worker to a standable
  // neighbour instead (as it does off a crowded or sealed tree).
  lumberjack.order = { kind: 'gather', targetId: drifted.id };
  lumberjack.activity = 'moving';
  lumberjack.position = { x: 30, y: 31.7 };
  // Control: without the bounce ledger the relocation would fire again
  // (13 tiles apart, a 24-tile bank saving, a full load on the tree).
  const control = economy(input(state), params, []);
  const controlOrders = ordersFor(control, lumberjack.id);
  expect(controlOrders).toHaveLength(1);
  expect(controlOrders[0]!.targetId).toBe(served.id);
  // With the ledger, the same decision leaves the worker on its tree.
  const second = economy(input(state), params, [], wood);
  expect(ordersFor(second, lumberjack.id)).toEqual([]);
  expect(wood.bounced.has(`${lumberjack.id}:${served.id}`)).toBe(true);
  // The block is per worker: a fresh idle worker may still be assigned there.
  const recruit = worker(state, { x: 29.3, y: 44 });
  state.entities.push(recruit);
  const third = economy(input(state), params, [], wood);
  const recruitOrders = ordersFor(third, recruit.id);
  expect(recruitOrders).toHaveLength(1);
  expect(recruitOrders[0]!.targetId).toBe(served.id);
  expect(ordersFor(third, lumberjack.id)).toEqual([]);
});

it('an idle villager that parks off a crowded tree is sent to an alternate tree instead of looping (#422)', () => {
  const state = board({ x: 33, y: 47 });
  const crowded = tree(state, { x: 30, y: 44 });         // closest tree to TC
  const alternate = tree(state, { x: 28, y: 42 });       // standable alternate tree in patch
  const lumberjack = worker(state, { x: 31.5, y: 46 });  // idle
  state.entities.push(crowded, alternate, lumberjack);
  playerFor(state, 2).wood = 50; // below building prices
  const wood = createWoodRelocations();

  // First decision: idle villager is proposed the closest tree.
  const first = economy(input(state), params, [], wood);
  expect(ordersFor(first, lumberjack.id)[0]?.targetId).toBe(crowded.id);
  expect(wood.proposed.get(lumberjack.id)).toBe(crowded.id);

  // The villager tries to reach the crowded tree, parks, and bounces back to
  // idle while the tree still holds wood (#422).
  lumberjack.order = { kind: 'idle' };
  lumberjack.activity = 'idle';

  // Control: without the bounce ledger, the idle villager is re-sent to the
  // same crowded tree every decision.
  const control = economy(input(state), params, []);
  expect(ordersFor(control, lumberjack.id)[0]?.targetId).toBe(crowded.id);

  // With the bounce ledger, the parked tree is remembered and the villager is
  // assigned the alternate standable tree instead.
  const second = economy(input(state), params, [], wood);
  expect(wood.bounced.has(`${lumberjack.id}:${crowded.id}`)).toBe(true);
  expect(ordersFor(second, lumberjack.id)[0]?.targetId).toBe(alternate.id);
  expect(wood.proposed.get(lumberjack.id)).toBe(alternate.id);

  // If a proposed tree actually depletes (no wood left), returning to idle is
  // normal depletion, not a standing-space bounce.
  alternate.amount = 0;
  lumberjack.order = { kind: 'idle' };
  lumberjack.activity = 'idle';
  economy(input(state), params, [], wood);
  expect(wood.bounced.has(`${lumberjack.id}:${alternate.id}`)).toBe(false);
});

it('deliberate surplus retasking to a different resource is untouched', () => {
  const state = board({ x: 33, y: 47 });
  const food = berries(state, { x: 30, y: 45 });
  const mine = gold(state, { x: 28, y: 52 });
  const first = tree(state, { x: 35, y: 49 });
  const second = tree(state, { x: 31, y: 49 });
  const woodworker = worker(state, { x: 34.3, y: 49 }, first);
  const spare = worker(state, { x: 31.7, y: 49 }, second);
  const forager = worker(state, { x: 29.3, y: 45 }, food);
  state.entities.push(food, mine, first, second, woodworker, spare, forager);
  playerFor(state, 2).age = 1; // gold becomes desirable with a surplus of wood
  const commands = economy(input(state), params, []);
  // Two woodworkers against one desired: the first in line is retasked to
  // the mine, and the same decision leaves the remaining woodworker alone.
  const retasked = ordersFor(commands, woodworker.id);
  expect(retasked).toHaveLength(1);
  expect(retasked[0]!.targetId).toBe(mine.id);
  expect(ordersFor(commands, spare.id)).toEqual([]);
  expect(ordersFor(commands, forager.id)).toEqual([]);
});
