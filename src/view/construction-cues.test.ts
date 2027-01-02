import { describe, expect, it } from 'vitest';
import { createGame } from '../sim/game';
import { getSpatialEntities } from '../sim/visibility';
import { ConstructionCues } from './construction-cues';

describe('construction completion audio', () => {
  it('observes owned completion once, without replaying existing buildings or deaths', () => {
    const state = createGame(57);
    const watcher = new ConstructionCues();
    const own = state.entities.find(e => e.kind === 'town-center' && e.owner === 1)!;
    const enemy = state.entities.find(e => e.kind === 'town-center' && e.owner === 2)!;
    expect(watcher.poll(state, 1)).toEqual([]);
    own.buildProgress = 0.99;
    enemy.buildProgress = 0.99;
    expect(watcher.poll(state, 1)).toEqual([]);
    delete own.buildProgress;
    delete enemy.buildProgress;
    const before = JSON.stringify(state);
    expect(watcher.poll(state, 1)).toEqual([own.id]);
    expect(JSON.stringify(state)).toBe(before);
    expect(watcher.poll(state, 1)).toEqual([]);
    own.buildProgress = 0.5;
    watcher.poll(state, 1);
    own.dead = true;
    delete own.buildProgress;
    expect(watcher.poll(state, 1)).toEqual([]);
  });

  it('a fresh watcher makes a reconnect/restart a silent baseline', () => {
    const state = createGame(58);
    expect(new ConstructionCues().poll(state, 1)).toEqual([]);
  });

  it('scans nonResRefs on a 22k-tree board in <0.2ms while preserving exact owned completion detection', () => {
    const state = createGame(59);
    const baseId = state.nextId;
    for (let i = 0; i < 22_000; i++) {
      state.entities.push({
        id: baseId + i,
        kind: 'resource',
        owner: 0,
        position: { x: (i % (state.width - 2)) + 1.5, y: (Math.floor(i / (state.width - 2)) % (state.height - 2)) + 1.5 },
        hp: 1,
        maxHp: 1,
        radius: 0.4,
        resourceKind: 'wood',
        node: 'tree',
        amount: 100,
        activity: 'idle',
        order: { kind: 'idle' },
      });
    }
    state.nextId = baseId + 22_000;
    state.tick = 100;
    getSpatialEntities(state);

    const watcher = new ConstructionCues();
    const own = state.entities.find(e => e.kind === 'town-center' && e.owner === 1)!;
    const enemy = state.entities.find(e => e.kind === 'town-center' && e.owner === 2)!;
    expect(watcher.poll(state, 1)).toEqual([]);

    own.buildProgress = 0.8;
    enemy.buildProgress = 0.8;
    expect(watcher.poll(state, 1)).toEqual([]);
    delete own.buildProgress;
    delete enemy.buildProgress;
    expect(watcher.poll(state, 1)).toEqual([own.id]);
    expect(watcher.poll(state, 1)).toEqual([]);

    for (let i = 0; i < 10; i++) watcher.poll(state, 1);
    const iters = 100;
    const t0 = performance.now();
    for (let i = 0; i < iters; i++) watcher.poll(state, 1);
    expect((performance.now() - t0) / iters).toBeLessThan(0.2);
  });
});
