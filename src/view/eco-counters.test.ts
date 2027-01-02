import { describe, expect, it } from 'vitest';
import { addNode, createGame } from '../sim/game';
import { FALLBACK_RULES, isAnimal } from '../sim/data';
import { getSpatialEntities } from '../sim/visibility';
import type { Entity, PlayerId, ReadonlyGameState, ResourceKind } from '../sim/types';
import {
  applySelectionMemberClick,
  countResourceWorkers,
  selectionMemberTooltip,
} from './eco-counters';

function bruteForceCountResourceWorkers(state: ReadonlyGameState, player: PlayerId) {
  const workers: Record<ResourceKind, number> = { wood: 0, food: 0, gold: 0, stone: 0 };
  let villagers = 0;
  let idle = 0;
  const countGar = (entities: readonly Entity[]) => {
    for (const host of entities) {
      if (host.dead || !host.garrison?.length) continue;
      for (const m of host.garrison) {
        if (!m.dead && m.owner === player && m.kind === 'villager') villagers += 1;
      }
      countGar(host.garrison);
    }
  };
  countGar(state.entities as readonly Entity[]);
  for (const entity of state.entities) {
    if (entity.owner !== player || entity.dead || entity.kind !== 'villager') continue;
    villagers += 1;
    let res: ResourceKind | undefined;
    if (entity.order.kind === 'gather') {
      const targetId = entity.order.targetId;
      const target = state.entities.find(e => e.id === targetId);
      if (target?.resourceKind) res = target.resourceKind;
      else if (target && isAnimal(target.kind, state.rules)) res = 'food';
      else res = entity.carrying?.kind ?? entity.lastResource;
    } else if (entity.order.kind === 'attack' && entity.order.targetId !== undefined) {
      const targetId = entity.order.targetId;
      const target = state.entities.find(e => e.id === targetId && !e.dead);
      if (target && (target.resourceKind === 'food' || isAnimal(target.kind, state.rules))) res = 'food';
    }
    if (!res && entity.activity === 'carrying' && entity.carrying?.kind) res = entity.carrying.kind;
    if (res) workers[res] += 1;
    else if (entity.order.kind === 'idle') idle += 1;
  }
  return { workers, villagers, idle };
}

function makeVillager(id: number, overrides: Partial<Entity> = {}): Entity {
  const rule = FALLBACK_RULES.units.villager;
  return {
    id,
    kind: 'villager',
    owner: 1,
    position: { x: 20, y: 20 },
    hp: rule.hp,
    maxHp: rule.hp,
    radius: rule.radius,
    activity: 'idle',
    order: { kind: 'idle' },
    ...overrides,
  };
}

describe('top-bar resource gatherer counters', () => {
  it('counts active gatherers accurately across all 4 resources, hunting, carrying return, and garrisoned villagers without double-counting', () => {
    const state = createGame(402, FALLBACK_RULES);
    state.entities = state.entities.filter(e => e.owner === 2 || e.kind === 'town-center');
    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;

    const tree = addNode(state, 'tree', { x: 25, y: 20 });
    const gold = addNode(state, 'gold', { x: 28, y: 20 });
    const stone = addNode(state, 'stone', { x: 30, y: 20 });
    const deer: Entity = {
      id: state.nextId++,
      kind: 'deer',
      owner: 0,
      position: { x: 22, y: 25 },
      hp: 5,
      maxHp: 5,
      radius: 0.3,
      resourceKind: 'food',
      amount: 140,
      activity: 'idle',
      order: { kind: 'idle' },
    };
    state.entities.push(deer);

    // 1. Lumberjack actively chopping tree
    const vWood = makeVillager(state.nextId++, { activity: 'gathering', order: { kind: 'gather', targetId: tree.id } });
    // 2. Gold miner carrying leftover wood from prior task -> must count as GOLD, not wood!
    const vGold = makeVillager(state.nextId++, {
      activity: 'moving',
      carrying: { kind: 'wood', node: 'tree', task: 'lumberjack', amount: 4 },
      order: { kind: 'gather', targetId: gold.id },
    });
    // 3. Stone miner returning with full stone load after node disappeared -> must count as STONE!
    const vStoneReturn = makeVillager(state.nextId++, {
      activity: 'carrying',
      carrying: { kind: 'stone', node: 'stone', task: 'stonemason', amount: 10 },
      order: { kind: 'gather', targetId: 999_999 },
    });
    // 4. Hunter attacking living deer -> must count as FOOD!
    const vHunter = makeVillager(state.nextId++, {
      activity: 'attacking',
      order: { kind: 'attack', targetId: deer.id },
    });
    // 5. Idle villager holding leftover food -> must count as IDLE, not food!
    const vIdleWithCargo = makeVillager(state.nextId++, {
      activity: 'idle',
      carrying: { kind: 'food', node: 'berries', task: 'forager', amount: 3 },
      order: { kind: 'idle' },
    });
    // 6. Builder carrying wood while building -> neither idle nor wood gatherer!
    const vBuilder = makeVillager(state.nextId++, {
      activity: 'building',
      carrying: { kind: 'wood', node: 'tree', task: 'lumberjack', amount: 5 },
      order: { kind: 'build', targetId: tc.id },
    });
    // 7. Garrisoned villager inside TC -> counted in total villagers, not idle/gathering!
    const vGarrisoned = makeVillager(state.nextId++);
    tc.garrison = [vGarrisoned];

    // Unused stone node reference kept live in state
    expect(stone.resourceKind).toBe('stone');
    state.entities.push(vWood, vGold, vStoneReturn, vHunter, vIdleWithCargo, vBuilder);

    const counts = countResourceWorkers(state, 1);
    expect(counts.villagers).toBe(7);
    expect(counts.workers).toEqual({ wood: 1, food: 1, gold: 1, stone: 1 });
    expect(counts.idle).toBe(1);
    expect(counts).toEqual(bruteForceCountResourceWorkers(state, 1));
  });

  it('matches brute-force counts on a 22k-tree board in <0.2ms per call and handles unsorted resource IDs', () => {
    const state = createGame(402, FALLBACK_RULES);
    state.entities = state.entities.filter(e => e.kind === 'town-center');
    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;

    // Populate 22,000 trees + gold + stone nodes + dead deer carcass + living boar.
    const resourceIds: number[] = [];
    const baseId = state.nextId;
    for (let i = 0; i < 22_000; i++) {
      const id = baseId + i;
      resourceIds.push(id);
      state.entities.push({
        id,
        kind: 'resource',
        owner: 0,
        position: { x: (i % (state.width - 2)) + 1.5, y: (Math.floor(i / (state.width - 2)) % (state.height - 2)) + 1.5 },
        hp: 1,
        maxHp: 1,
        radius: 0.4,
        resourceKind: i % 100 === 0 ? 'gold' : i % 100 === 1 ? 'stone' : 'wood',
        node: i % 100 === 0 ? 'gold' : i % 100 === 1 ? 'stone' : 'tree',
        amount: 100,
        activity: 'idle',
        order: { kind: 'idle' },
      });
    }
    state.nextId = baseId + 22_000;

    const deadDeer: Entity = {
      id: state.nextId++,
      kind: 'deer',
      owner: 0,
      position: { x: 24, y: 24 },
      hp: 0,
      maxHp: 5,
      dead: true,
      radius: 0.3,
      resourceKind: 'food',
      amount: 120,
      activity: 'idle',
      order: { kind: 'idle' },
    };
    const liveBoar: Entity = {
      id: state.nextId++,
      kind: 'boar',
      owner: 0,
      position: { x: 26, y: 24 },
      hp: 75,
      maxHp: 75,
      radius: 0.4,
      resourceKind: 'food',
      amount: 340,
      activity: 'idle',
      order: { kind: 'idle' },
    };
    state.entities.push(deadDeer, liveBoar);

    // 60 villagers spanning wood, gold, stone, carcass gather, boar hunt, returning carrier, and idle.
    for (let i = 0; i < 60; i++) {
      let vil: Entity;
      if (i < 25) {
        vil = makeVillager(state.nextId++, { activity: 'gathering', order: { kind: 'gather', targetId: resourceIds[i * 800 + 2] } });
      } else if (i < 35) {
        vil = makeVillager(state.nextId++, { activity: 'gathering', order: { kind: 'gather', targetId: resourceIds[i * 100] } });
      } else if (i < 45) {
        vil = makeVillager(state.nextId++, { activity: 'gathering', order: { kind: 'gather', targetId: resourceIds[i * 100 + 1] } });
      } else if (i < 50) {
        vil = makeVillager(state.nextId++, { activity: 'gathering', order: { kind: 'gather', targetId: deadDeer.id } });
      } else if (i < 55) {
        vil = makeVillager(state.nextId++, { activity: 'attacking', order: { kind: 'attack', targetId: liveBoar.id } });
      } else {
        vil = makeVillager(state.nextId++, { activity: 'idle', order: { kind: 'idle' } });
      }
      state.entities.push(vil);
    }
    tc.garrison = [makeVillager(state.nextId++), makeVillager(state.nextId++)];
    state.tick = 100;
    getSpatialEntities(state);

    const expected = bruteForceCountResourceWorkers(state, 1);
    expect(countResourceWorkers(state, 1)).toEqual(expected);

    // Warmup + measure steady-state runtime on 22k trees: must be well under 0.2ms/call.
    for (let i = 0; i < 10; i++) countResourceWorkers(state, 1);
    const iters = 50;
    const t0 = performance.now();
    for (let i = 0; i < iters; i++) countResourceWorkers(state, 1);
    const avgMs = (performance.now() - t0) / iters;
    expect(avgMs).toBeLessThan(0.2);

    // Verify unsorted Gaia resource IDs fallback matches brute-force identically too.
    const unsorted = createGame(403, FALLBACK_RULES);
    const tA = addNode(unsorted, 'gold', { x: 12, y: 12 });
    const tB = addNode(unsorted, 'stone', { x: 14, y: 12 });
    tA.id = 9000;
    tB.id = 8000; // descending IDs exercise Map fallback
    unsorted.entities.push(
      makeVillager(unsorted.nextId++, { activity: 'gathering', order: { kind: 'gather', targetId: tA.id } }),
      makeVillager(unsorted.nextId++, { activity: 'gathering', order: { kind: 'gather', targetId: tB.id } }),
    );
    expect(countResourceWorkers(unsorted, 1)).toEqual(bruteForceCountResourceWorkers(unsorted, 1));
  });

  it('counts actively trading owned Trade Carts and Trade Cogs in Gold workers without double-counting, inflating villagers/idle, or leaking enemies (#463)', () => {
    const state = createGame(463, FALLBACK_RULES);
    state.entities = state.entities.filter(e => e.kind === 'town-center');
    const goldNode = addNode(state, 'gold', { x: 24, y: 20 });

    const miner = makeVillager(state.nextId++, {
      activity: 'gathering',
      order: { kind: 'gather', targetId: goldNode.id },
    });
    const makeTrader = (
      kind: 'trade-cart' | 'trade-cog',
      owner: 1 | 2,
      overrides: Partial<Entity> = {},
    ): Entity => ({
      id: state.nextId++,
      kind,
      owner,
      position: { x: 22, y: 22 },
      hp: 70,
      maxHp: 70,
      radius: 0.4,
      activity: 'moving',
      order: { kind: 'trade', targetId: 999 },
      ...overrides,
    });

    state.entities.push(
      miner,
      // Active outbound trade cart (empty, heading to ally market) -> +1 gold
      makeTrader('trade-cart', 1, { activity: 'moving', order: { kind: 'trade', targetId: 500 } }),
      // Active return trade cart (carrying gold + trade order) -> +1 gold (no double-count!)
      makeTrader('trade-cart', 1, {
        activity: 'carrying',
        carrying: { kind: 'gold', amount: 34 },
        order: { kind: 'trade', targetId: 500 },
      }),
      // Active trade cog -> +1 gold
      makeTrader('trade-cog', 1, { activity: 'moving', order: { kind: 'trade', targetId: 501 } }),
      // Returning trade cog carrying gold after order cleared -> +1 gold
      makeTrader('trade-cog', 1, {
        activity: 'carrying',
        carrying: { kind: 'gold', amount: 28 },
        order: { kind: 'idle' },
      }),
      // Idle trade cart & idle trade cog -> must NOT count toward gold, villagers, or idle!
      makeTrader('trade-cart', 1, { activity: 'idle', order: { kind: 'idle' } }),
      makeTrader('trade-cog', 1, { activity: 'idle', order: { kind: 'idle' } }),
      // Dead trade cart -> must NOT count!
      makeTrader('trade-cart', 1, { dead: true, hp: 0, order: { kind: 'trade', targetId: 500 } }),
      // Enemy active trade cart & trade cog -> must NOT leak into player 1!
      makeTrader('trade-cart', 2, { activity: 'moving', order: { kind: 'trade', targetId: 502 } }),
      makeTrader('trade-cog', 2, { activity: 'moving', order: { kind: 'trade', targetId: 503 } }),
    );

    const p1 = countResourceWorkers(state, 1);
    expect(p1.workers).toEqual({ wood: 0, food: 0, gold: 5, stone: 0 });
    expect(p1.villagers).toBe(1);
    expect(p1.idle).toBe(0);

    const p2 = countResourceWorkers(state, 2);
    expect(p2.workers).toEqual({ wood: 0, food: 0, gold: 2, stone: 0 });
    expect(p2.villagers).toBe(0);
    expect(p2.idle).toBe(0);
  });
});

describe('multi-selection portrait tooltips and Ctrl/Shift click filtering', () => {
  it('formats authentic AoE2:DE selection member tooltip text', () => {
    const tip = selectionMemberTooltip('Villager');
    expect(tip).toContain('Click to select this Villager.');
    expect(tip).toContain('Hold down CTRL and click to unselect.');
    expect(tip).toContain('Hold SHIFT and click to select all of this type.');
  });

  it('supports single select, Ctrl+click unselect, Shift+click filter by type, and Ctrl+Shift+click remove type', () => {
    const entities: Entity[] = [
      makeVillager(1),
      makeVillager(2),
      { ...makeVillager(3), kind: 'archer' },
      { ...makeVillager(4), kind: 'archer' },
    ];
    const group = [1, 2, 3, 4];

    // Normal click: select single member
    expect(applySelectionMemberClick(group, entities, 3)).toEqual([3]);
    // Ctrl+click: remove single member
    expect(applySelectionMemberClick(group, entities, 2, { ctrlKey: true })).toEqual([1, 3, 4]);
    // Meta+click: remove single member
    expect(applySelectionMemberClick(group, entities, 3, { metaKey: true })).toEqual([1, 2, 4]);
    // Shift+click: keep only same unit kind
    expect(applySelectionMemberClick(group, entities, 3, { shiftKey: true })).toEqual([3, 4]);
    // Ctrl+Shift+click: remove all of that unit kind
    expect(applySelectionMemberClick(group, entities, 1, { ctrlKey: true, shiftKey: true })).toEqual([3, 4]);
  });
});
