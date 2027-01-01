import { describe, expect, it } from 'vitest';
import { createGame } from '../sim/game';
import type { Entity, GameState, PlayerId } from '../sim/types';
import { updateVisibility } from '../sim/visibility';
import { worldToIso } from './iso';
import {
  classifyTargetFlash,
  MOVE_FLASH_BASE_RADIUS_TILES,
  resolveOrderFlashIntent,
  TARGET_FLASH_ATTACK_COLOR,
  TARGET_FLASH_GARRISON_COLOR,
  TARGET_FLASH_GATHER_COLOR,
  TARGET_FLASH_MOVE_COLOR,
  TargetFlashTracker,
} from './target-flash';
import { ELEVATION_PIXELS } from './world';

function spawnUnit(state: GameState, owner: PlayerId, x: number, y: number): Entity {
  const rule = state.rules.units.militia;
  const entity: Entity = {
    id: state.nextId++,
    kind: 'militia',
    owner,
    position: { x, y },
    hp: rule.hp,
    maxHp: rule.hp,
    radius: rule.radius,
    activity: 'idle',
    order: { kind: 'idle' },
  };
  state.entities.push(entity);
  return entity;
}

describe('classifyTargetFlash AoE2:DE order confirmation mapping', () => {
  it('maps Attack crimson, Gather/Drop gold, Garrison/Repair cyan, and Move green cleanly', () => {
    for (const kind of ['attack', 'attack-ground', 'convert', 'tower-attack']) {
      expect(classifyTargetFlash(kind)).toMatchObject({
        category: 'attack',
        color: TARGET_FLASH_ATTACK_COLOR,
        style: 'double-blink',
      });
    }

    for (const kind of ['gather', 'drop', 'drop-off', 'trade', 'relic']) {
      expect(classifyTargetFlash(kind)).toMatchObject({
        category: 'gather',
        color: TARGET_FLASH_GATHER_COLOR,
        style: 'pulse',
      });
    }

    for (const kind of ['garrison', 'repair', 'build', 'heal', 'cross-wall']) {
      expect(classifyTargetFlash(kind)).toMatchObject({
        category: 'garrison',
        color: TARGET_FLASH_GARRISON_COLOR,
        style: 'pulse',
      });
    }

    for (const kind of ['move', 'unload', 'auto-scout', 'attack-move', 'patrol']) {
      expect(classifyTargetFlash(kind)).toMatchObject({
        category: 'move',
        color: TARGET_FLASH_MOVE_COLOR,
        style: 'shrink-ring',
      });
    }

    expect(classifyTargetFlash({ kind: 'gather' })?.category).toBe('gather');
    expect(classifyTargetFlash('idle')).toBeUndefined();
    expect(classifyTargetFlash('')).toBeUndefined();
    expect(classifyTargetFlash(undefined)).toBeUndefined();
  });

  it('resolves live player context clicks across hostile attack, tree gather, TC garrison, and ground move', () => {
    const state = createGame(501);
    const villager = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
    const ownTc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    const tree = state.entities.find(e => e.kind === 'resource' && e.resourceKind === 'wood')!;
    const enemy = spawnUnit(state, 2, villager.position.x + 2, villager.position.y + 1);

    expect(resolveOrderFlashIntent(state, 1, [villager], enemy.position, enemy)).toEqual({
      orderKind: 'attack',
      entityId: enemy.id,
    });
    expect(resolveOrderFlashIntent(state, 1, [villager], tree.position, tree)).toMatchObject({
      orderKind: 'gather',
      entityId: tree.id,
    });
    expect(resolveOrderFlashIntent(state, 1, [villager], ownTc.position, ownTc)).toMatchObject({
      orderKind: 'garrison',
      entityId: ownTc.id,
    });
    expect(
      resolveOrderFlashIntent(state, 1, [villager], { x: villager.position.x + 3, y: villager.position.y }),
    ).toEqual({
      orderKind: 'move',
      point: { x: villager.position.x + 3, y: villager.position.y },
    });
  });
});

describe('TargetFlashTracker elevation draping, death/fog pruning, pool cap, and viewer reset', () => {
  it('drapes move and target flashes onto terrain elevation and shrinks move rings over time', () => {
    const state = createGame(502);
    state.elevation.fill(4);
    const tracker = new TargetFlashTracker();

    tracker.trigger({ orderKind: 'move', point: { x: 14.5, y: 18.5 }, startedAt: 10 });
    const early = tracker.sample(state, 1, 10.05)[0];
    const late = tracker.sample(state, 1, 10.5)[0];

    const flatIso = worldToIso(14.5, 18.5);
    expect(early.color).toBe(TARGET_FLASH_MOVE_COLOR);
    expect(early.elevation).toBeCloseTo(4, 6);
    expect(early.elevationLiftPx).toBeCloseTo(4 * ELEVATION_PIXELS, 6);
    expect(early.iso.x).toBeCloseTo(flatIso.x, 6);
    expect(early.iso.y).toBeCloseTo(flatIso.y + 4 * ELEVATION_PIXELS, 6);
    expect(early.radiusTiles).toBeLessThanOrEqual(MOVE_FLASH_BASE_RADIUS_TILES);
    expect(late.radiusTiles).toBeLessThan(early.radiusTiles);
    expect(late.opacity).toBeLessThan(early.opacity);

    // Expires cleanly past durationSeconds (0.65s).
    expect(tracker.sample(state, 1, 10.7)).toEqual([]);
    expect(tracker.size).toBe(0);
  });

  it('drops entity flashes immediately when the target dies or steps into fog of war', () => {
    const state = createGame(503);
    const ownTc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    const enemyA = spawnUnit(state, 2, ownTc.position.x + 3, ownTc.position.y + 1);
    const enemyB = spawnUnit(state, 2, ownTc.position.x + 2, ownTc.position.y + 2);
    updateVisibility(state);

    const tracker = new TargetFlashTracker();
    tracker.trigger({ orderKind: 'attack', entityId: enemyA.id, startedAt: 5 });
    tracker.trigger({ orderKind: 'attack', entityId: enemyB.id, startedAt: 5 });

    // Both visible at t = 5.05s; blink toggles off at t = 5.25s (period 0.2s) while staying tracked.
    const seenAtStart = tracker.sample(state, 1, 5.05);
    expect(seenAtStart.map(s => s.entityId)).toEqual([enemyA.id, enemyB.id]);
    expect(seenAtStart.every(s => s.visible && s.color === TARGET_FLASH_ATTACK_COLOR)).toBe(true);
    const offBeat = tracker.sample(state, 1, 5.25);
    expect(offBeat.every(s => !s.visible)).toBe(true);

    // enemyA dies; enemyB retreats out of LOS into unexplored/fogged territory.
    enemyA.dead = true;
    enemyB.position = { x: state.width - 3.5, y: state.height - 3.5 };
    updateVisibility(state);

    expect(tracker.sample(state, 1, 5.45)).toEqual([]);
    expect(tracker.size).toBe(0);
    expect(tracker.latestEntityId()).toBeUndefined();
  });

  it('enforces bounded pool capacity FIFO, deduplicates per entity, and clears on reset or viewer switch', () => {
    const state = createGame(504);
    const tracker = new TargetFlashTracker(3);

    tracker.trigger({ orderKind: 'move', point: { x: 10, y: 10 }, startedAt: 1 });
    tracker.trigger({ orderKind: 'move', point: { x: 12, y: 10 }, startedAt: 1.05 });
    tracker.trigger({ orderKind: 'move', point: { x: 14, y: 10 }, startedAt: 1.1 });
    tracker.trigger({ orderKind: 'move', point: { x: 16, y: 10 }, startedAt: 1.15 });

    expect(tracker.size).toBe(3);
    const activeWorlds = tracker.sample(state, 1, 1.2).map(s => s.world.x);
    expect(activeWorlds).toEqual([12, 14, 16]);

    // Switching viewer from Seat 1 to Seat 2 automatically clears active flashes.
    expect(tracker.sample(state, 2, 1.25)).toEqual([]);
    expect(tracker.size).toBe(0);

    // Explicit reset() also clears everything cleanly.
    const ownTc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    tracker.trigger({ orderKind: 'garrison', entityId: ownTc.id, startedAt: 2 });
    tracker.trigger({ orderKind: 'repair', entityId: ownTc.id, startedAt: 2.1 }); // replaces in place
    expect(tracker.size).toBe(1);
    expect(tracker.latestEntityId()).toBe(ownTc.id);

    tracker.reset();
    expect(tracker.size).toBe(0);
    expect(tracker.latestEntityId()).toBeUndefined();
  });
});
