import { describe, expect, it } from 'vitest';
import { createGame } from './game';
import { createVisibility, getSpatialEntities, updateVisibility } from './visibility';
import { observe } from './observe';
import type { Entity } from './types';
import { visibilityFor } from './army-teams';

describe('last-seen building occupancy (#291)', () => {
  it.each(['relics', 'garrison'] as const)('remembers %s without exposing hidden changes or contents', storage => {
    const state = createGame(291);
    const scout = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
    const payload: Entity = { id: state.nextId++, kind: storage === 'relics' ? 'relic' : 'monk',
      owner: storage === 'relics' ? 0 : 2, position: { x: 40, y: 40 }, hp: 30, maxHp: 30,
      radius: .5, activity: 'idle', order: { kind: 'idle' } };
    const monastery: Entity = { ...payload, id: state.nextId++, kind: 'monastery', owner: 2, radius: 1.5 };
    state.entities = [scout, monastery];
    state.visibility = createVisibility(state);
    scout.position = { x: 40, y: 40 };
    const refresh = () => { state.tick++; updateVisibility(state); };
    const visible = () => observe(state, 1).entities.find(e => e.id === monastery.id)!;
    const remembered = () => observe(state, 1).memory.find(e => e.id === monastery.id)!;
    refresh();
    expect(visible().hasGarrison).toBeUndefined();
    monastery[storage] = [payload];
    refresh();
    expect(visible().hasGarrison).toBe(true);
    expect(visible()).not.toHaveProperty('relics');
    expect(visible()).not.toHaveProperty('garrisoned');
    expect(observe(state, 2).entities.find(e => e.id === monastery.id))
      .toHaveProperty(storage === 'relics' ? 'relics' : 'garrisoned', 1);
    expect(visibilityFor(state, 1).memory[monastery.id].hasGarrison).toBe(true);
    scout.position = { x: 90, y: 90 };
    refresh();
    const lastSeen = structuredClone(remembered());
    expect(lastSeen.hasGarrison).toBe(true);
    monastery[storage] = [];
    refresh();
    expect(visible()).toBeUndefined();
    expect(remembered()).toEqual(lastSeen);
    expect(remembered()).not.toHaveProperty('relics');
    expect(remembered()).not.toHaveProperty('garrison');
    scout.position = { x: 40, y: 40 };
    refresh();
    expect(visible().hasGarrison).toBeUndefined();
    expect(visibilityFor(state, 1).memory[monastery.id].hasGarrison).toBeUndefined();
    scout.position = { x: 90, y: 90 };
    refresh();
    const empty = structuredClone(remembered());
    monastery[storage] = [payload];
    refresh();
    expect(remembered()).toEqual(empty);
    expect(remembered().hasGarrison).toBeUndefined();
    scout.position = { x: 40, y: 40 };
    refresh();
    expect(visible().hasGarrison).toBe(true);
  });
});

describe('fog-memory lookup lifetime (#165)', () => {
  function fixture() {
    const state = createGame(11);
    const scouts = [1, 2].map(owner => state.entities.find(e => e.kind === 'villager' && e.owner === owner)!);
    const sheep = state.entities.find(e => e.kind === 'sheep')!;
    state.entities = [...scouts, sheep];
    for (const entity of state.entities) entity.position = { x: 40, y: 40 };
    state.visibility = createVisibility(state);
    updateVisibility(state);
    for (const player of [1, 2] as const) expect(visibilityFor(state, player).memory[sheep.id]).toBeDefined();
    return { state, sheep, scouts };
  }

  it.each(['dead', 'removed'] as const)('forgets a %s entity even when called again in the same tick', change => {
    const { state, sheep } = fixture();
    const tick = state.tick;
    if (change === 'dead') sheep.dead = true;
    else state.entities = state.entities.filter(e => e !== sheep);
    updateVisibility(state);
    expect(state.tick).toBe(tick);
    for (const player of [1, 2] as const) expect(visibilityFor(state, player).memory[sheep.id]).toBeUndefined();
  });

  it('drops moved/claimed memories independently for both players without retaining a stale entity reference', () => {
    const { state, sheep } = fixture();
    const replacement = { ...sheep, position: { x: 90, y: 90 }, owner: 1 as const };
    state.entities[state.entities.indexOf(sheep)] = replacement;
    state.tick++;
    updateVisibility(state);
    expect(visibilityFor(state, 1).memory[sheep.id]).toBeUndefined();
    expect(visibilityFor(state, 2).memory[sheep.id]).toBeUndefined();
  });

  it('keeps a disappeared object remembered until its old tile is seen again', () => {
    const { state, sheep, scouts } = fixture();
    for (const scout of scouts) scout.position = { x: 90, y: 90 };
    state.entities = state.entities.filter(e => e !== sheep);
    state.tick++;
    updateVisibility(state);
    for (const player of [1, 2] as const) expect(visibilityFor(state, player).memory[sheep.id]).toBeDefined();
    scouts[0].position = { x: 40, y: 40 };
    updateVisibility(state);
    expect(visibilityFor(state, 1).memory[sheep.id]).toBeUndefined();
    expect(visibilityFor(state, 2).memory[sheep.id]).toBeDefined();
  });

  it('refreshes visible objects and forgets a removed neighbour in the same tick', () => {
    const { state, sheep } = fixture();
    const neighbour = { ...sheep, id: state.nextId++, position: { x: 41, y: 40 }, amount: 100 };
    state.entities.push(neighbour);
    updateVisibility(state);
    state.entities = state.entities.filter(entity => entity !== sheep);
    neighbour.hp -= 1;
    neighbour.amount = 12;
    updateVisibility(state);
    for (const player of [1, 2] as const) {
      expect(visibilityFor(state, player).memory[sheep.id]).toBeUndefined();
      expect(visibilityFor(state, player).memory[neighbour.id]).toMatchObject({
        hp: neighbour.hp, amount: 12, x: 41, y: 40, lastSeenAt: state.tick,
      });
    }
  });
});

describe('incremental refcount visibility edge cases (#438)', () => {
  it('updates LOS on foundation completion, Town Watch, conversion, garrison/ungarrison, and Spies', () => {
    const state = createGame(438);
    const scout = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
    const enemy = state.entities.find(e => e.owner === 2 && e.kind === 'villager')!;
    const tower: Entity = {
      id: state.nextId++, kind: 'watch-tower', owner: 1,
      position: { x: 40.5, y: 40.5 }, hp: 100, maxHp: 1020, radius: 0.9,
      activity: 'idle', order: { kind: 'idle' }, buildProgress: 0.5,
    };
    scout.position = { x: 10.2, y: 10.3 };
    enemy.position = { x: 95.4, y: 95.7 };
    state.entities = [scout, tower, enemy];
    state.visibility = createVisibility(state);
    updateVisibility(state);

    const tileOf = (x: number, y: number) => Math.floor(y) * state.width + Math.floor(x);
    // Unfinished foundation sees nothing.
    expect(visibilityFor(state, 1).visible[tileOf(40, 40)]).toBe(0);

    // Completing foundation grants building LOS immediately.
    tower.buildProgress = undefined;
    state.tick++;
    updateVisibility(state);
    expect(visibilityFor(state, 1).visible[tileOf(40, 40)]).toBe(1);
    const baseLos = state.rules.buildings['watch-tower'].lineOfSight;
    const beyondBase = tileOf(40.5 + baseLos + 2, 40.5);
    expect(visibilityFor(state, 1).visible[beyondBase]).toBe(0);

    // Researching a Town Watch-style building LOS tech expands tower LOS incrementally.
    state.rules = structuredClone(state.rules);
    state.rules.technologies['town-watch-fixture'] = {
      techId: 99900, name: 'Town Watch Fixture', researchedAt: 'town-center', requiresAge: 0,
      researchSeconds: 1, cost: { food: 0, wood: 0, gold: 0, stone: 0 },
      effects: [{ unit: 'watch-tower', attribute: 'lineOfSight', operation: 'add', amount: 4 }],
    };
    state.players[1]!.researched.push('town-watch-fixture');
    state.tick++;
    updateVisibility(state);
    expect(visibilityFor(state, 1).visible[beyondBase]).toBe(1);

    // Converting tower to player 2 removes player 1 sight and grants player 2 sight.
    tower.owner = 2;
    state.tick++;
    updateVisibility(state);
    expect(visibilityFor(state, 1).visible[tileOf(40, 40)]).toBe(0);
    expect(visibilityFor(state, 2).visible[tileOf(40, 40)]).toBe(1);

    // Garrisoning (removing from entities) removes scout's sight; ungarrisoning restores it.
    expect(visibilityFor(state, 1).visible[tileOf(10, 10)]).toBe(1);
    state.entities = [tower, enemy];
    state.tick++;
    updateVisibility(state);
    expect(visibilityFor(state, 1).visible[tileOf(10, 10)]).toBe(0);
    state.entities = [scout, tower, enemy];
    state.tick++;
    updateVisibility(state);
    expect(visibilityFor(state, 1).visible[tileOf(10, 10)]).toBe(1);

    // Enabling Spies reveals enemy tiles and LOS discs, then disabling clears them.
    state.rules = structuredClone(state.rules);
    state.rules.technologies['spies-test'] = {
      techId: 99901, name: 'Spies Test', researchedAt: 'castle', requiresAge: 0,
      researchSeconds: 1, cost: { food: 0, wood: 0, gold: 0, stone: 0 },
      effects: [{ resource: 'spies', operation: 'set', amount: 1 }],
    };
    state.players[1]!.researched.push('spies-test');
    state.tick++;
    updateVisibility(state);
    expect(visibilityFor(state, 1).visible[tileOf(95, 95)]).toBe(1);
    state.players[1]!.researched.pop();
    state.tick++;
    updateVisibility(state);
    expect(visibilityFor(state, 1).visible[tileOf(95, 95)]).toBe(0);
  });

  it('recovers cleanly from external visible/explored/memory mutations between updates', () => {
    const state = createGame(439);
    const scout = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
    scout.position = { x: 20.5, y: 20.5 };
    state.entities = [scout];
    state.visibility = createVisibility(state);
    updateVisibility(state);

    const vis = visibilityFor(state, 1);
    const scoutTile = 20 * state.width + 20;
    const farTile = 100 * state.width + 100;
    expect(vis.visible[scoutTile]).toBe(1);
    expect(vis.visible[farTile]).toBe(0);

    // External .fill(1) on visible must be cleared on next updateVisibility.
    vis.visible.fill(1);
    updateVisibility(state);
    expect(vis.visible[scoutTile]).toBe(1);
    expect(vis.visible[farTile]).toBe(0);

    // External .fill(0) on explored must re-stamp currently visible tiles.
    vis.explored.fill(0);
    updateVisibility(state);
    expect(vis.explored[scoutTile]).toBe(1);
    expect(vis.explored[farTile]).toBe(0);

    // External manual memory insertion on a visible empty tile must be forgotten.
    const ghostId = state.nextId++;
    vis.memory[ghostId] = {
      id: ghostId, kind: 'resource', owner: 0, x: 20.5, y: 20.5,
      hp: 1, maxHp: 1, resource: 'gold', node: 'gold', amount: 800, lastSeenAt: 0,
    };
    updateVisibility(state);
    expect(vis.memory[ghostId]).toBeUndefined();
  });

  it('reuses spatial index on steady ticks (>512 resources) while catching non-resource spawns, replacements, and tick-0 resource moves (#438)', () => {
    const state = createGame(440);
    // Ensure > 512 Gaia resources so the sentinel steady-tick fast path is exercised.
    expect(state.entities.filter(e => e.owner === 0 && e.kind === 'resource').length).toBeGreaterThan(512);
    updateVisibility(state);

    // 1. Opening-tick resource move (tick <= 1 inside withRulesCache) forces rebuild.
    const firstTree = state.entities.find(e => e.owner === 0 && e.kind === 'resource')!;
    const idx0 = getSpatialEntities(state);
    firstTree.position.x = Math.min(state.width - 2, firstTree.position.x + 2.5);
    state.tick = 1;
    updateVisibility(state);
    const idx1 = getSpatialEntities(state);
    expect(idx1).not.toBe(idx0);

    // 2. Steady ticks (tick >= 2, +1 per tick) reuse the exact same SpatialEntityIndex object!
    state.tick = 2;
    updateVisibility(state);
    const idx2 = getSpatialEntities(state);
    expect(idx2).toBe(idx1);
    expect(getSpatialEntities(state)).toBe(idx2); // view-side read outside withRulesCache

    // 3. Appending a non-resource unit updates nonResRefs incrementally without rebuilding the resource grid.
    const unit: Entity = {
      id: state.nextId++, kind: 'militia', owner: 1,
      position: { x: 15.5, y: 15.5 }, hp: 40, maxHp: 40, radius: 0.3,
      activity: 'idle', order: { kind: 'idle' },
    };
    state.entities.push(unit);
    state.tick = 3;
    updateVisibility(state);
    const idx3 = getSpatialEntities(state);
    expect(idx3).toBe(idx2);
    expect(idx3.nonResRefs).toContain(unit);

    // 4. In-place non-resource replacement invalidates and rebuilds immediately.
    const unitPos = state.entities.indexOf(unit);
    const replacement: Entity = { ...unit, id: state.nextId++ };
    state.entities[unitPos] = replacement;
    state.tick = 4;
    updateVisibility(state);
    const idx4 = getSpatialEntities(state);
    expect(idx4).not.toBe(idx3);
    expect(idx4.nonResRefs).toContain(replacement);
    expect(idx4.nonResRefs).not.toContain(unit);

    // 5. Appending a Gaia resource invalidates and rebuilds the tile buckets immediately.
    const extraGold: Entity = {
      id: state.nextId++, kind: 'resource', owner: 0,
      position: { x: 16.5, y: 16.5 }, hp: 1, maxHp: 1, radius: 0.5,
      activity: 'idle', order: { kind: 'idle' }, resourceKind: 'gold', amount: 800, node: 'gold',
    };
    state.entities.push(extraGold);
    state.tick = 5;
    updateVisibility(state);
    const idx5 = getSpatialEntities(state);
    expect(idx5).not.toBe(idx4);
    expect(idx5.resCount).toBe(idx4.resCount + 1);
  });

  it('keeps incremental clean-Gaia refresh exact across JSON reload, amount decrements, fog toggles, and felling', () => {
    const base = createGame(441);
    updateVisibility(base);
    // Simulate JSON reload (non-canonical initial RememberedEntity objects).
    const state = JSON.parse(JSON.stringify({ ...base, rules: undefined })) as typeof base;
    state.rules = base.rules;

    const scout = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
    const trees = state.entities.filter(e => e.owner === 0 && e.kind === 'resource' && !e.dead);
    const nearTree = trees.find(t => Math.hypot(t.position.x - scout.position.x, t.position.y - scout.position.y) < 3)
      ?? trees[0]!;
    scout.position = { x: nearTree.position.x, y: nearTree.position.y };

    // Tick 1: prime cleanGaiaList on JSON-loaded memories.
    state.tick = 1;
    updateVisibility(state);
    expect(visibilityFor(state, 1).memory[nearTree.id]).toMatchObject({
      id: nearTree.id, amount: Math.floor(nearTree.amount!), lastSeenAt: 1,
    });

    // Tick 2: decrement amount on JSON-loaded Gaia resource -> must update in-place & stay tracked.
    nearTree.amount = (nearTree.amount ?? 100) - 7;
    state.tick = 2;
    updateVisibility(state);
    expect(visibilityFor(state, 1).memory[nearTree.id]).toMatchObject({
      id: nearTree.id, amount: Math.floor(nearTree.amount!), lastSeenAt: 2,
    });

    // Tick 3: decrement amount again (now canonical fast path) -> must keep refreshing lastSeenAt & amount.
    nearTree.amount! -= 3;
    state.tick = 3;
    updateVisibility(state);
    expect(visibilityFor(state, 1).memory[nearTree.id]).toMatchObject({
      id: nearTree.id, amount: Math.floor(nearTree.amount!), lastSeenAt: 3,
    });

    // Tick 4: move all player-1 units far away -> nearTree enters fog; lastSeenAt must freeze at 3!
    const p1Units = state.entities.filter(e => e.owner === 1 && !e.dead);
    const saved = p1Units.map(u => ({ u, x: u.position.x, y: u.position.y }));
    const farX = nearTree.position.x > state.width / 2 ? 2.5 : state.width - 2.5;
    const farY = nearTree.position.y > state.height / 2 ? 2.5 : state.height - 2.5;
    for (const { u } of saved) { u.position.x = farX; u.position.y = farY; }
    state.tick = 4;
    updateVisibility(state);
    expect(visibilityFor(state, 1).memory[nearTree.id].lastSeenAt).toBe(3);

    // Tick 5: stay in fog -> lastSeenAt must still be frozen at 3 (no swapRemove aliasing leak).
    state.tick = 5;
    updateVisibility(state);
    expect(visibilityFor(state, 1).memory[nearTree.id].lastSeenAt).toBe(3);

    // Tick 6: return to nearTree and fell it -> memory must be forgotten immediately!
    for (const { u, x, y } of saved) { u.position.x = x; u.position.y = y; }
    nearTree.dead = true;
    state.tick = 6;
    updateVisibility(state);
    expect(visibilityFor(state, 1).memory[nearTree.id]).toBeUndefined();
  });
});
