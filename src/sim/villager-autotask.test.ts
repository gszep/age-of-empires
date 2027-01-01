/**
 * Villager automatic tasking audit (#79-family continuation, #413 solid
 * families): what a worker does when its node runs out and when its building
 * finishes. These tests pin the gates the audit confirmed — same-family first
 * for solid gold/stone/berries, nearest same-resource for everything else, a
 * 3×LOS search bound, owned visibility, and standable reach — without changing
 * any of them: historical replays replay the same ticks as before.
 *
 * Scenes are built from the public simulation alone, after the manner of
 * `resource-edge.test.ts`; nothing here reads private fixtures.
 */
import { expect, it } from 'vitest';
import { applyCommand, createGame, stepGame } from './game';
import { type NodeKind } from './data';
import { distance } from './nav';
import { isEntityVisible, updateVisibility } from './visibility';
import type { Entity, GameState, Point } from './types';

const SEED = 791144423;
/** The auto-continue bound: a villager's LOS 4 × 3 (docs/ledger.md). */
const CONTINUE_RANGE = 12;

interface Scene { state: GameState; workers: Entity[]; piles: Entity[]; camp: Entity }

function scene(
  first: { node: NodeKind; at: Point; amount?: number },
  rest: Array<{ node: NodeKind; at: Point; amount?: number }> = [],
  workers = 1,
): Scene {
  const state = createGame(SEED);
  state.entities = state.entities.filter(e => e.kind === 'town-center');
  state.terrain.fill(0);
  state.elevation.fill(0);
  const rules = state.rules.units.villager;
  const made = Array.from({ length: workers }, (_, i): Entity =>
    ({ id: state.nextId++, kind: 'villager', owner: 1, hp: rules.hp, maxHp: rules.hp,
      radius: rules.radius, position: { x: 31.5, y: 66.5 + i * 2 }, order: { kind: 'idle' },
      activity: 'idle' } as Entity));
  const venue = first.node === 'berries' ? 'mill' : 'mining-camp';
  const building = state.rules.buildings[venue];
  const camp = { ...made[0]!, id: state.nextId++, kind: venue, hp: building.hp,
    maxHp: building.hp, radius: building.radius, position: { x: 28, y: 66 } } as Entity;
  const piles = [first, ...rest].map(({ node, at, amount }, i): Entity =>
    ({ ...made[0]!, id: state.nextId++, kind: 'resource', owner: 0, radius: 0.5,
      amount: amount ?? 10000, node, resourceKind: node === 'berries' ? 'food' : node,
      position: at }) as Entity);
  state.entities.push(camp, ...piles, ...made);
  updateVisibility(state);
  return { state, workers: made, piles, camp };
}

const order = (scene_: Scene, target: Entity) => {
  expect(applyCommand(scene_.state, { kind: 'order', player: 1,
    entityIds: scene_.workers.map(w => w.id), target: { ...target.position }, targetId: target.id }).ok).toBe(true);
};

const other = (node: 'gold' | 'stone'): 'gold' | 'stone' => node === 'gold' ? 'stone' : 'gold';

it.each(['gold', 'stone'] as const)('a spent %s pile continues on its own family, never a nearer foreign pile', kind => {
  const spent = scene({ node: kind, at: { x: 33.5, y: 66.5 }, amount: 4 }, [
    // The foreign pile stands between the worker and the family pile: a search
    // that ignored the family would stop here first.
    { node: other(kind), at: { x: 34.5, y: 65.9 } },
    { node: kind, at: { x: 34.8, y: 67.2 } },
  ]);
  const [worker, family, foreign, next] = [spent.workers[0]!, spent.piles[0]!, spent.piles[1]!, spent.piles[2]!];
  order(spent, family);
  let retargeted = 0;
  for (let t = 0; t < 1400 && !retargeted; t++) {
    stepGame(spent.state);
    const target = (worker.order as { targetId?: number }).targetId;
    if (worker.order.kind === 'gather' && target !== family.id) retargeted = t + 1;
    expect(target).not.toBe(foreign.id);
  }
  expect(retargeted).toBeGreaterThan(0);
  expect((worker.order as { targetId?: number }).targetId).toBe(next.id);
  for (let t = retargeted; t < 900; t++) stepGame(spent.state);
  expect(worker.order.kind).toBe('gather');
});

it('a pre-solid mine continues by resource kind through the shared search', () => {
  const spent = scene({ node: 'gold', at: { x: 33.5, y: 66.5 }, amount: 4 }, [
    { node: 'stone', at: { x: 34.5, y: 65.9 } },
    { node: 'gold', at: { x: 34.8, y: 67.2 } },
  ]);
  delete spent.state.solidResourceVersion;
  const [worker, family, foreign, next] = [spent.workers[0]!, spent.piles[0]!, spent.piles[1]!, spent.piles[2]!];
  order(spent, family);
  let retargeted = 0;
  for (let t = 0; t < 1400 && !retargeted; t++) {
    stepGame(spent.state);
    const target = (worker.order as { targetId?: number }).targetId;
    if (worker.order.kind === 'gather' && target !== family.id) retargeted = t + 1;
    expect(target).not.toBe(foreign.id);
  }
  expect(retargeted).toBeGreaterThan(0);
  expect((worker.order as { targetId?: number }).targetId).toBe(next.id);
});

it('an unscouted pile within reach is never auto-continued; the worker parks instead', () => {
  const spent = scene({ node: 'gold', at: { x: 33.5, y: 66.5 }, amount: 4 }, [
    // In range of the working spot, outside every friendly line of sight.
    { node: 'gold', at: { x: 44, y: 68.5 } },
  ]);
  const [worker, family, hidden] = [spent.workers[0]!, spent.piles[0]!, spent.piles[1]!];
  order(spent, family);
  expect(isEntityVisible(spent.state, 1, hidden)).toBe(false);
  let parked = 0;
  for (let t = 0; t < 1400 && !parked; t++) {
    stepGame(spent.state);
    expect((worker.order as { targetId?: number }).targetId).not.toBe(hidden.id);
    if (worker.order.kind === 'idle') parked = t + 1;
  }
  expect(parked).toBeGreaterThan(0);
});

it('a visible pile beyond the continuation bound does not pull the worker across the map', () => {
  const spent = scene({ node: 'gold', at: { x: 33.5, y: 66.5 }, amount: 4 }, [
    { node: 'gold', at: { x: 47.5, y: 66.5 } },
  ], 2);
  const [worker, mate, family, distant] = [spent.workers[0]!, spent.workers[1]!,
    spent.piles[0]!, spent.piles[1]!];
  // The mate's own sight makes the distant pile visible; the worker's bound
  // is what refuses it.
  mate.position = { x: 46.3, y: 66.5 };
  updateVisibility(spent.state);
  order(spent, family);
  expect(isEntityVisible(spent.state, 1, distant)).toBe(true);
  for (let t = 0; t < 1400; t++) {
    stepGame(spent.state);
    expect(distance(worker.position, distant.position)).toBeGreaterThan(CONTINUE_RANGE);
    expect((worker.order as { targetId?: number }).targetId).not.toBe(distant.id);
  }
  expect(['idle', 'carrying']).toContain(worker.order.kind);
});
