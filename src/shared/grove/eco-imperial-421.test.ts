/**
 * Grove Feudal/Castle progression invariants (#421).
 *
 * Verifies the general macro fixes that keep balanced Grove advancing
 * cleanly through Feudal -> Castle -> Imperial on Arabia without touching
 * the frozen Dark Age regression trace:
 * - auto-places unserved Lumber Camp (and then Mining Camp) once ageing
 *   to Feudal or beyond instead of waiting on baseline proposals;
 * - places Feudal gate producers (Archery Range / Blacksmith) directly
 *   once the food bridge is established, without delaying Blacksmith until
 *   Archery Range finishes constructing;
 * - researches Double-Bit Axe promptly in Feudal even while banking for
 *   Castle Age;
 * - preserves emergency defender training when enemies threaten home.
 */
import { describe, expect, it } from 'vitest';
import { createGame } from '../../sim/game';
import { observe } from '../../sim/observe';
import { playerFor, visibilityFor } from '../../sim/army-teams';
import type { BuildingKind, Entity, GameState, Point } from '../../sim/types';
import { economy, type EconomyParams } from './eco';

const SEED = 4217;
const balanced: EconomyParams = { workerCap: 26, investSmith: true, development: 'balanced' };

function scene(home: Point): GameState {
  const state = createGame(SEED);
  state.entities = state.entities.filter(e => e.kind === 'town-center');
  state.terrain.fill(0);
  state.elevation.fill(0);
  const tc = state.entities.find(e => e.owner === 2 && e.kind === 'town-center')!;
  tc.position = { ...home };
  const vis = visibilityFor(state, 2);
  vis.visible.fill(1);
  vis.explored.fill(1);
  playerFor(state, 2).population = 0;
  state.populationLimit = 30;
  return state;
}

function building(state: GameState, kind: BuildingKind, at: Point, underConstruction = false): Entity {
  const rules = state.rules.buildings[kind];
  return {
    id: state.nextId++, kind, owner: 2, hp: rules.hp, maxHp: rules.hp, radius: rules.radius,
    position: { ...at }, order: { kind: 'idle' }, activity: 'idle',
    ...(underConstruction ? { buildProgress: 0.25 } : {}),
  } as Entity;
}

function resource(state: GameState, node: 'tree' | 'gold', resourceKind: 'wood' | 'gold', at: Point): Entity {
  return {
    id: state.nextId++, kind: 'resource', owner: 0, radius: 0.5, hp: 1, maxHp: 1,
    amount: 500, node, resourceKind, position: { ...at },
    order: { kind: 'idle' }, activity: 'idle',
  } as Entity;
}

function worker(state: GameState, at: Point, gather?: Entity): Entity {
  const rules = state.rules.units.villager;
  return {
    id: state.nextId++, kind: 'villager', owner: 2, hp: rules.hp, maxHp: rules.hp, radius: rules.radius,
    position: { ...at },
    order: gather ? { kind: 'gather', targetId: gather.id } : { kind: 'idle' },
    activity: gather ? 'gathering' : 'idle',
  } as Entity;
}

const obs = (state: GameState) => ({ ...observe(state, 2), civilization: 'britons' as const });

describe('Grove Feudal/Castle progression (#421)', () => {
  it('places a lumber camp on an unserved Feudal woodline, then a mining camp on unserved gold', () => {
    const state = scene({ x: 40, y: 40 });
    const p2 = playerFor(state, 2);
    p2.age = 1;
    p2.wood = 120;
    const farTree = resource(state, 'tree', 'wood', { x: 54, y: 40 });
    const farGold = resource(state, 'gold', 'gold', { x: 40, y: 54 });
    const lumberjack = worker(state, { x: 53.3, y: 40 }, farTree);
    const miner = worker(state, { x: 40, y: 53.3 }, farGold);
    const free = worker(state, { x: 42, y: 42 });
    state.entities.push(farTree, farGold, lumberjack, miner, free);

    // First: lumber camp placed before mining camp on unserved woodline.
    const first = economy(obs(state), balanced, []);
    const lc = first.find(c => c.kind === 'build' && c.building === 'lumber-camp');
    expect(lc).toBeDefined();

    // Once lumber camp exists, mining camp is placed near the unserved gold.
    state.entities.push(building(state, 'lumber-camp', { x: 52, y: 40 }));
    const second = economy(obs(state), balanced, []);
    const mc = second.find(c => c.kind === 'build' && c.building === 'mining-camp');
    expect(mc).toBeDefined();
  });

  it('places Blacksmith in parallel while Archery Range is under construction once farms are established', () => {
    const state = scene({ x: 40, y: 40 });
    const p2 = playerFor(state, 2);
    p2.age = 1;
    p2.wood = 180;
    const bks = building(state, 'barracks', { x: 35, y: 40 });
    const rangeFoundation = building(state, 'archery-range', { x: 35, y: 45 }, true);
    const mill = building(state, 'mill', { x: 45, y: 40 });
    const lc = building(state, 'lumber-camp', { x: 48, y: 40 });
    const mc = building(state, 'mining-camp', { x: 40, y: 48 });
    const farms = [
      building(state, 'farm', { x: 43, y: 44 }),
      building(state, 'farm', { x: 46, y: 44 }),
      building(state, 'farm', { x: 43, y: 47 }),
    ];
    const idle = worker(state, { x: 38, y: 38 });
    state.entities.push(bks, rangeFoundation, mill, lc, mc, ...farms, idle);

    const commands = economy(obs(state), balanced, []);
    expect(commands.some(c => c.kind === 'build' && c.building === 'blacksmith')).toBe(true);
  });

  it('researches Double-Bit Axe in Feudal even while saving for Castle Age', () => {
    const state = scene({ x: 40, y: 40 });
    const p2 = playerFor(state, 2);
    p2.age = 1;
    p2.food = 250;
    p2.wood = 100;
    p2.gold = 100;
    const lc = building(state, 'lumber-camp', { x: 46, y: 40 });
    const mill = building(state, 'mill', { x: 34, y: 40 });
    state.entities.push(lc, mill);
    p2.wood = 150;
    for (let i = 0; i < 18; i++) {
      state.entities.push(worker(state, { x: 36 + (i % 6), y: 35 + Math.floor(i / 6) }));
    }
    p2.population = 18;

    const commands = economy(obs(state), balanced, []);
    expect(commands.some(c => c.kind === 'research' && c.tech === 'double-bit-axe')).toBe(true);
  });

  it('bypasses age-banking to train defenders during a home emergency', () => {
    const state = scene({ x: 40, y: 40 });
    const p2 = playerFor(state, 2);
    p2.age = 1;
    p2.food = 200;
    p2.wood = 100;
    p2.gold = 100;
    const barracks = building(state, 'barracks', { x: 36, y: 40 });
    const militiaRules = state.rules.units.militia;
    const raider: Entity = {
      id: state.nextId++, kind: 'militia', owner: 1, hp: militiaRules.hp, maxHp: militiaRules.hp,
      radius: militiaRules.radius, position: { x: 44, y: 40 },
      order: { kind: 'idle' }, activity: 'idle',
    } as Entity;
    state.entities.push(barracks, raider);
    const baselineTrain = [{ kind: 'train' as const, player: 2 as const, buildingId: barracks.id, unit: 'militia' as const }];

    const commands = economy(obs(state), balanced, baselineTrain);
    expect(commands.some(c => c.kind === 'train' && c.unit === 'militia')).toBe(true);
  });
});
