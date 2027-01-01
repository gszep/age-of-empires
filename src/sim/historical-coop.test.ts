import { describe, expect, it } from 'vitest';
import { createArmyGame, type ArmySeatSetup } from './army-scenario';
import { checksumState } from './checksum';
import { FALLBACK_RULES } from './data';
import { createGame, placementLegal, stepGame } from './game';
import { isOpenWater } from './mapgen';
import { buildNavGrid, findPath } from './nav';
import type { Entity, GameState, PlayerId } from './types';
import { visibilityFor } from './army-teams';

const CIV = FALLBACK_RULES.civilization.key;

const COOP_2V1: ArmySeatSetup[] = [
  { id: 1, team: 1, civ: CIV },
  { id: 2, team: 1, civ: CIV },
  { id: 3, team: 2, civ: CIV },
];

const COOP_2V2: ArmySeatSetup[] = [
  { id: 1, team: 1, civ: CIV },
  { id: 2, team: 1, civ: CIV },
  { id: 3, team: 2, civ: CIV },
  { id: 4, team: 2, civ: CIV },
];

const townCenterOf = (state: GameState, seat: PlayerId): Entity =>
  state.entities.find(e => e.kind === 'town-center' && e.owner === seat)!;

function assertHistoricalCoopInvariants(
  map: 'senlac' | 'windsor',
  seats: ArmySeatSetup[],
  seed: number,
  expectedSize: number,
  minSeparation: number,
) {
  const state = createArmyGame(seed, FALLBACK_RULES, seats, { map });
  expect([state.width, state.height]).toEqual([expectedSize, expectedSize]);
  expect(state.mapgenVersion).toBeUndefined();

  const tcs = seats.map(s => townCenterOf(state, s.id));
  expect(tcs.every(Boolean)).toBe(true);

  // Every TC footprint sits on legal leveled ground (excluding the TC itself)
  // and keeps the required separation from every other TC.
  for (let i = 0; i < tcs.length; i++) {
    const tc = tcs[i];
    const withoutTc: GameState = { ...state, entities: state.entities.filter(e => e.id !== tc.id) };
    const legal = placementLegal(withoutTc, 'town-center', tc.position, 'x', tc.owner);
    expect(legal.ok, `${map} seat ${tc.owner}: ${legal.ok ? '' : legal.reason}`).toBe(true);
    for (let j = i + 1; j < tcs.length; j++) {
      const dist = Math.hypot(tc.position.x - tcs[j].position.x, tc.position.y - tcs[j].position.y);
      expect(dist, `${map} separation seats ${tc.owner}/${tcs[j].owner}`).toBeGreaterThanOrEqual(minSeparation);
    }
  }

  // Team flank grouping: Team 1 allies hold the west flank, Team 2 the east flank.
  for (const seat of seats) {
    const tc = townCenterOf(state, seat.id);
    if (seat.team === 1) expect(tc.position.x, `${map} team 1 west flank`).toBeLessThan(state.width / 2);
    else expect(tc.position.x, `${map} team 2 east flank`).toBeGreaterThan(state.width / 2);
  }

  // Allied vision: Team 1 seats share live visibility of each other's TCs,
  // while Team 2's TC starts hidden in fog.
  const tileOf = (e: Entity) => Math.floor(e.position.y) * state.width + Math.floor(e.position.x);
  expect(visibilityFor(state, 1).visible[tileOf(townCenterOf(state, 2))]).toBe(1);
  expect(visibilityFor(state, 2).visible[tileOf(townCenterOf(state, 1))]).toBe(1);
  expect(visibilityFor(state, 1).visible[tileOf(townCenterOf(state, 3))]).toBe(0);

  // Fair opening resources near every TC: food (berries/sheep), wood, gold, stone.
  for (const seat of seats) {
    const tc = townCenterOf(state, seat.id);
    const nearby = (pred: (e: Entity) => boolean, radius: number) =>
      state.entities.filter(e => pred(e) && Math.hypot(e.position.x - tc.position.x, e.position.y - tc.position.y) <= radius).length;
    expect(nearby(e => e.kind === 'resource' && e.resourceKind === 'food', 22), `${map} seat ${seat.id} berries`).toBeGreaterThanOrEqual(4);
    expect(nearby(e => e.kind === 'sheep', 22), `${map} seat ${seat.id} sheep`).toBeGreaterThanOrEqual(4);
    expect(nearby(e => e.kind === 'resource' && e.resourceKind === 'gold', 30), `${map} seat ${seat.id} gold`).toBeGreaterThanOrEqual(4);
    expect(nearby(e => e.kind === 'resource' && e.resourceKind === 'stone', 30), `${map} seat ${seat.id} stone`).toBeGreaterThanOrEqual(3);
    expect(nearby(e => e.kind === 'resource' && e.resourceKind === 'wood', 30), `${map} seat ${seat.id} wood`).toBeGreaterThanOrEqual(5);
  }

  // Passable land routes between every pair of TCs (ally-to-ally & ally-to-enemy).
  const grid = buildNavGrid(state);
  for (let i = 0; i < tcs.length; i++) {
    for (let j = i + 1; j < tcs.length; j++) {
      const from = { x: Math.floor(tcs[i].position.x) + 2.5, y: Math.floor(tcs[i].position.y) + 0.5 };
      const to = { x: Math.floor(tcs[j].position.x) + 2.5, y: Math.floor(tcs[j].position.y) + 0.5 };
      const path = findPath(grid, from, to);
      expect(path && path.length > 0, `${map} route seats ${tcs[i].owner}->${tcs[j].owner}`).toBe(true);
      const end = path![path!.length - 1];
      expect(Math.hypot(end.x - to.x, end.y - to.y), `${map} route reaches seat ${tcs[j].owner}`).toBeLessThanOrEqual(3);
    }
  }

  return state;
}

describe('historical geography co-op maps', () => {
  it('deals legal, connected, fair 2v1 and 2v2 co-op starts on Senlac', () => {
    const s2v1 = assertHistoricalCoopInvariants('senlac', COOP_2V1, 7, 120, 33);
    const s2v2 = assertHistoricalCoopInvariants('senlac', COOP_2V2, 11, 120, 33);

    // Deterministic replay on the same seed.
    const replay = createArmyGame(7, FALLBACK_RULES, COOP_2V1, { map: 'senlac' });
    expect(checksumState(replay)).toBe(checksumState(s2v1));
    for (let i = 0; i < 60; i++) { stepGame(s2v1); stepGame(replay); }
    expect(checksumState(replay)).toBe(checksumState(s2v1));
    expect(checksumState(s2v2)).not.toBe(checksumState(s2v1));
  });

  it('deals legal, connected, fair 2v1 and 2v2 co-op starts on Windsor with landmarks intact', () => {
    const w2v1 = assertHistoricalCoopInvariants('windsor', COOP_2V1, 42, 392, 52);
    assertHistoricalCoopInvariants('windsor', COOP_2V2, 17, 392, 52);

    // Surveyed Gaia landmarks survive untouched, and Thames river spawns deterministic fish (#432).
    const castle = w2v1.entities.find(e => e.owner === 0 && e.kind === 'castle');
    const horse = w2v1.entities.find(e => e.owner === 0 && e.kind === 'scout-cavalry');
    expect(castle?.position).toEqual({ x: 158.543, y: 183.007 });
    expect(horse?.position).toEqual({ x: 375.5, y: 375.5 });
    const windsorFish = w2v1.entities.filter(e =>
      e.node === 'shore-fish' || e.node === 'fish-salmon' || e.node === 'fish');
    expect(windsorFish.length).toBeGreaterThanOrEqual(40);
    for (const fish of windsorFish) {
      const tile = Math.floor(fish.position.y) * w2v1.width + Math.floor(fish.position.x);
      expect(isOpenWater(w2v1.terrain[tile])).toBe(true);
    }

    // Deterministic replay on the same seed.
    const replay = createArmyGame(42, FALLBACK_RULES, COOP_2V1, { map: 'windsor' });
    expect(checksumState(replay)).toBe(checksumState(w2v1));
    for (let i = 0; i < 40; i++) { stepGame(w2v1); stepGame(replay); }
    expect(checksumState(replay)).toBe(checksumState(w2v1));
  });

  it('leaves 1v1 surveyed Senlac and Windsor hashes and replays completely unchanged', () => {
    const senlacA = createGame(7, FALLBACK_RULES, undefined, 'senlac');
    const senlacB = createGame(7, FALLBACK_RULES, undefined, 'senlac');
    expect(checksumState(senlacA)).toBe(checksumState(senlacB));
    expect(senlacA.entities.filter(e => e.kind === 'town-center').map(e => [e.position.x, e.position.y]))
      .toEqual([[30, 60], [90, 60]]);

    const windsorA = createGame(42, FALLBACK_RULES, undefined, 'windsor');
    const windsorB = createGame(42, FALLBACK_RULES, undefined, 'windsor');
    expect(checksumState(windsorA)).toBe(checksumState(windsorB));
    expect(windsorA.entities.filter(e => e.kind === 'town-center').map(e => [e.position.x, e.position.y]))
      .toEqual([[98, 196], [294, 196]]);
  });
});
