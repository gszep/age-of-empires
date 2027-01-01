import { describe, expect, it } from 'vitest';
import { checksumState } from './checksum';
import { FALLBACK_RULES } from './data';
import {
  FARM_RESEED_QUEUE_LIMIT,
  addStartingEntity,
  applyCommand,
  createGame,
  stepGame,
  wantsFarmReseed,
} from './game';
import { createCueWatcher, pollCues } from '../view/cues';
import type { Entity, GameState, Point } from './types';
import { playerFor, visibilityFor } from './army-teams';

function clearTestBoard(state: GameState): void {
  state.terrain.fill(0);
  state.elevation.fill(0);
  state.entities = state.entities.filter(e => e.owner !== 0);
  visibilityFor(state, 1).explored.fill(1);
  visibilityFor(state, 1).visible.fill(1);
}

function completedVenue(state: GameState, kind: 'mill' | 'settlement' = 'mill', at: Point = { x: 46, y: 50 }): Entity {
  if (kind === 'settlement') {
    return addStartingEntity(state, 'settlement', 1, at, state.rules.buildings.settlement);
  }
  const villager = state.entities.find(e => e.owner === 1 && e.kind === 'villager' && !e.dead)!;
  playerFor(state, 1).wood = Math.max(playerFor(state, 1).wood, 500);
  expect(applyCommand(state, {
    kind: 'build', player: 1, builderIds: [villager.id], building: kind, target: at,
  })).toEqual({ ok: true });
  const venue = state.entities.find(
    e => e.owner === 1 && e.kind === kind && !e.dead
      && Math.abs(e.position.x - at.x) < 1 && Math.abs(e.position.y - at.y) < 1,
  )!;
  venue.buildProgress = undefined;
  venue.hp = venue.maxHp;
  applyCommand(state, { kind: 'stop', player: 1, entityIds: [villager.id] });
  return venue;
}

function completedFarm(state: GameState, farmer: Entity, at: Point): Entity {
  const savedWood = playerFor(state, 1).wood;
  playerFor(state, 1).wood = savedWood + FALLBACK_RULES.buildings.farm.cost.wood;
  farmer.position = { ...at };
  expect(applyCommand(state, {
    kind: 'build', player: 1, builderIds: [farmer.id], building: 'farm', target: at,
  })).toEqual({ ok: true });
  const farm = state.entities.find(
    e => e.owner === 1 && e.kind === 'farm' && !e.dead
      && Math.hypot(e.position.x - at.x, e.position.y - at.y) < 1,
  )!;
  expect(farm).toBeDefined();
  for (let i = 0; i < 4000 && farm.buildProgress !== undefined; i++) stepGame(state);
  expect(farm.buildProgress).toBeUndefined();
  return farm;
}

describe('Mill and Settlement pre-paid farm reseed queue (#345)', () => {
  it('pre-pays +1 and Shift +5 farms, clamps partial wood and 40-farm cap, and refunds cleanly back to byte-identical state', () => {
    const state = createGame(345);
    clearTestBoard(state);
    const mill = completedVenue(state, 'mill', { x: 46, y: 50 });
    const farmWood = FALLBACK_RULES.buildings.farm.cost.wood;
    expect(farmWood).toBe(60);

    playerFor(state, 1).wood = 300;
    delete playerFor(state, 1).autoReseedFarms;
    const cleanHash = checksumState(state);
    expect(playerFor(state, 1).reseedQueue).toBeUndefined();
    expect(wantsFarmReseed(playerFor(state, 1))).toBe(false);

    // Single click (+1) spends 60 wood and sets reseedQueue = 1.
    expect(applyCommand(state, { kind: 'queue-reseed', player: 1, buildingId: mill.id })).toEqual({ ok: true });
    expect(playerFor(state, 1).reseedQueue).toBe(1);
    expect(playerFor(state, 1).wood).toBe(240);
    expect(wantsFarmReseed(playerFor(state, 1))).toBe(true);

    // Shift-click (+5) with 240 wood (enough for 4 farms) queues 4 farms and leaves 0 wood.
    expect(applyCommand(state, { kind: 'queue-reseed', player: 1, buildingId: mill.id, count: 5 })).toEqual({ ok: true });
    expect(playerFor(state, 1).reseedQueue).toBe(5);
    expect(playerFor(state, 1).wood).toBe(0);

    // With 0 wood left, another +1 or +5 is rejected without altering queue or wood.
    expect(applyCommand(state, { kind: 'queue-reseed', player: 1, buildingId: mill.id }).ok).toBe(false);
    expect(playerFor(state, 1).reseedQueue).toBe(5);

    // Refunding 2 (+1 twice) then Shift-refunding 5 refunds only the remaining 3 and deletes reseedQueue cleanly.
    expect(applyCommand(state, { kind: 'cancel-reseed', player: 1, buildingId: mill.id })).toEqual({ ok: true });
    expect(playerFor(state, 1).reseedQueue).toBe(4);
    expect(playerFor(state, 1).wood).toBe(60);

    expect(applyCommand(state, { kind: 'cancel-reseed', player: 1, buildingId: mill.id, count: 5 })).toEqual({ ok: true });
    expect(playerFor(state, 1).reseedQueue).toBeUndefined();
    expect( 'reseedQueue' in playerFor(state, 1) ).toBe(false);
    expect(playerFor(state, 1).wood).toBe(300);
    expect(checksumState(state)).toBe(cleanHash);
    expect(applyCommand(state, { kind: 'cancel-reseed', player: 1, buildingId: mill.id }).ok).toBe(false);

    // Cap enforcement at FARM_RESEED_QUEUE_LIMIT (40):
    playerFor(state, 1).wood = 5000;
    for (let i = 0; i < 7; i++) {
      expect(applyCommand(state, { kind: 'queue-reseed', player: 1, buildingId: mill.id, count: 5 })).toEqual({ ok: true });
    }
    expect(playerFor(state, 1).reseedQueue).toBe(35);
    // Batch of 5 at 38 clamps to 40 (charges only 2 farms = 120 wood), then rejects at 40:
    expect(applyCommand(state, { kind: 'queue-reseed', player: 1, buildingId: mill.id, count: 3 })).toEqual({ ok: true });
    const woodAt38 = playerFor(state, 1).wood;
    expect(applyCommand(state, { kind: 'queue-reseed', player: 1, buildingId: mill.id, count: 5 })).toEqual({ ok: true });
    expect(playerFor(state, 1).reseedQueue).toBe(FARM_RESEED_QUEUE_LIMIT);
    expect(playerFor(state, 1).wood).toBe(woodAt38 - 2 * farmWood);
    expect(applyCommand(state, { kind: 'queue-reseed', player: 1, buildingId: mill.id }))
      .toEqual({ ok: false, reason: 'The reseed Farm queue is full.' });
  });

  it('validates venue ownership, completion and Settlement parity (#321/#345)', () => {
    const state = createGame(346);
    clearTestBoard(state);
    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    playerFor(state, 1).wood = 500;
    playerFor(state, 2).wood = 500;

    // Non-reseed building rejected.
    expect(applyCommand(state, { kind: 'queue-reseed', player: 1, buildingId: tc.id }).ok).toBe(false);

    // Completed Inca Settlement accepts queue-reseed and cancel-reseed; unfinished or enemy rejected.
    const settlement = completedVenue(state, 'settlement', { x: 48, y: 50 });
    expect(applyCommand(state, { kind: 'queue-reseed', player: 2, buildingId: settlement.id }).ok).toBe(false);
    settlement.buildProgress = 0.5;
    expect(applyCommand(state, { kind: 'queue-reseed', player: 1, buildingId: settlement.id }).ok).toBe(false);
    settlement.buildProgress = undefined;
    expect(applyCommand(state, { kind: 'queue-reseed', player: 1, buildingId: settlement.id, count: 2 })).toEqual({ ok: true });
    expect(playerFor(state, 1).reseedQueue).toBe(2);
    expect(applyCommand(state, { kind: 'cancel-reseed', player: 1, buildingId: settlement.id, count: 1 })).toEqual({ ok: true });
    expect(playerFor(state, 1).reseedQueue).toBe(1);
  });

  it('consumes pre-paid reseedQueue before stockpile wood on depletion (including outer farms with 0 wood) and stays cue-silent', () => {
    const state = createGame(347);
    clearTestBoard(state);
    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    const farmer = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
    // Keep only P1's TC + 1 farmer + distant Mill (preserving P2's TC so the match does not end in conquest!)
    // so outer farm walks >4s to TC to bank (#410/#408).
    state.entities = state.entities.filter(e => e.id === tc.id || e.id === farmer.id || (e.owner === 2 && e.kind === 'town-center'));
    tc.position = { x: 40, y: 40 };
    farmer.position = { x: 50, y: 40 };
    const mill = completedVenue(state, 'mill', { x: 85, y: 85 });

    // Pre-pay 2 farms with autoReseedFarms OFF, then set stockpile wood to 0!
    playerFor(state, 1).wood = 120;
    playerFor(state, 1).autoReseedFarms = false;
    expect(applyCommand(state, { kind: 'queue-reseed', player: 1, buildingId: mill.id, count: 2 })).toEqual({ ok: true });
    expect(playerFor(state, 1).reseedQueue).toBe(2);
    expect(playerFor(state, 1).wood).toBe(0);

    // Outer farm 10 tiles from TC: final harvest fills capacity (10), triggering >4s banking walk.
    const farm = completedFarm(state, farmer, { x: 50, y: 40 });
    const plot = { ...farm.position };
    playerFor(state, 1).wood = 0;
    farm.amount = 1;
    farmer.position = { x: plot.x - 0.3, y: plot.y };
    farmer.carrying = { kind: 'food', amount: 9 };
    expect(applyCommand(state, {
      kind: 'order', player: 1, entityIds: [farmer.id], target: plot, targetId: farm.id,
    })).toEqual({ ok: true });

    const watcher = createCueWatcher();
    pollCues(watcher, state, 1, 0);
    const cues: string[] = [];
    let replanted: Entity | undefined;
    for (let tick = 1; tick <= 800; tick++) {
      stepGame(state);
      for (const cue of pollCues(watcher, state, 1, tick * 0.05)) cues.push(cue);
      replanted = state.entities.find(
        e => e.owner === 1 && e.kind === 'farm' && !e.dead && e.id !== farm.id
          && Math.hypot(e.position.x - plot.x, e.position.y - plot.y) < 0.75,
      );
      if (replanted) break;
    }

    expect(replanted).toBeDefined();
    expect(playerFor(state, 1).reseedQueue).toBe(1);
    expect(playerFor(state, 1).wood).toBe(0);
    expect(cues.filter(c => c === 'farm_depleted')).toEqual([]);

    // Now enable autoReseedFarms AND give 60 wood: the remaining 1 pre-paid queued farm must be
    // consumed FIRST without charging the 60 stockpile wood, and the next depletion spends the 60 wood!
    for (let i = 0; i < 4000 && replanted!.buildProgress !== undefined; i++) stepGame(state);
    expect(replanted!.buildProgress).toBeUndefined();
    playerFor(state, 1).autoReseedFarms = true;
    playerFor(state, 1).wood = 60;
    replanted!.amount = 1;
    farmer.carrying = undefined;
    farmer.position = { x: plot.x, y: plot.y };
    applyCommand(state, { kind: 'order', player: 1, entityIds: [farmer.id], target: plot, targetId: replanted!.id });

    let secondReplant: Entity | undefined;
    for (let tick = 0; tick < 800; tick++) {
      stepGame(state);
      secondReplant = state.entities.find(
        e => e.owner === 1 && e.kind === 'farm' && !e.dead && e.id !== replanted!.id
          && Math.hypot(e.position.x - plot.x, e.position.y - plot.y) < 0.75,
      );
      if (secondReplant) break;
    }
    expect(secondReplant).toBeDefined();
    expect(playerFor(state, 1).reseedQueue).toBeUndefined();
    expect(playerFor(state, 1).wood).toBe(60); // Pre-paid queue consumed first!

    // Third depletion now spends the 60 stockpile wood via autoReseedFarms:
    for (let i = 0; i < 4000 && secondReplant!.buildProgress !== undefined; i++) stepGame(state);
    expect(secondReplant!.buildProgress).toBeUndefined();
    secondReplant!.amount = 1;
    farmer.carrying = undefined;
    farmer.position = { x: plot.x, y: plot.y };
    applyCommand(state, { kind: 'order', player: 1, entityIds: [farmer.id], target: plot, targetId: secondReplant!.id });
    let thirdReplant: Entity | undefined;
    for (let tick = 0; tick < 800; tick++) {
      stepGame(state);
      thirdReplant = state.entities.find(
        e => e.owner === 1 && e.kind === 'farm' && !e.dead && e.id !== secondReplant!.id
          && Math.hypot(e.position.x - plot.x, e.position.y - plot.y) < 0.75,
      );
      if (thirdReplant) break;
    }
    expect(thirdReplant).toBeDefined();
    expect(playerFor(state, 1).wood).toBe(0);
  });
});
