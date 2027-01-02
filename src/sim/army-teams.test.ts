import { describe, expect, it } from 'vitest';
import { createArmyGame } from './army-scenario';
import {
  alliedSeats, armySeat, hasSeat, hostileTarget, isOccupied, isSeat,
  occupiedSeats, occupiedSeatsReadonly, occupiedVisibility, playerFor,
  sameSide, seatRecords, seatsAllied, seatValue, teamOfSeat, visibilityFor,
} from './army-teams';
import { FALLBACK_RULES } from './data';
import { createGame } from './game';
import type { PlayerId, SeatMap } from './types';

describe('army-teams fast-path invariants and edge cases', () => {
  it('validates seats strictly and rejects non-integer, out-of-range, inherited, and nullish values', () => {
    for (const valid of [1, 2, 3, 4, 5]) expect(isSeat(valid)).toBe(true);
    for (const bad of [0, -1, 6, 1.5, NaN, Infinity, -Infinity, '1', null, undefined, true, {}]) {
      expect(isSeat(bad)).toBe(false);
    }

    const plain: SeatMap<string> = { 1: 'a', 3: 'c' };
    expect(hasSeat(plain, 1)).toBe(true);
    expect(hasSeat(plain, 2)).toBe(false);
    expect(hasSeat(plain, 3)).toBe(true);
    expect(hasSeat(plain, 0)).toBe(false);
    expect(hasSeat(plain, '1')).toBe(false);
    expect(seatValue(plain, 1)).toBe('a');
    expect(() => seatValue(plain, 2)).toThrow('unknown player 2');

    // Null-prototype dictionary accepts own entries and rejects absent ones.
    const nullProto = Object.create(null) as SeatMap<string>;
    nullProto[2] = 'b';
    nullProto[5] = undefined;
    expect(hasSeat(nullProto, 2)).toBe(true);
    expect(hasSeat(nullProto, 5)).toBe(false);
    expect(seatValue(nullProto, 2)).toBe('b');
    expect(() => seatValue(nullProto, 5)).toThrow('unknown player 5');

    // Inherited properties on custom prototypes must never authorize a seat,
    // even after live Object.setPrototypeOf mutations.
    const inherited = Object.create({ 1: 'proto', 3: 'proto' }) as SeatMap<string>;
    inherited[2] = 'own';
    expect(hasSeat(inherited, 1)).toBe(false);
    expect(hasSeat(inherited, 2)).toBe(true);
    expect(hasSeat(inherited, 3)).toBe(false);
    expect(() => seatValue(inherited, 3)).toThrow('unknown player 3');

    const mutated: SeatMap<string> = { 1: 'own' };
    expect(hasSeat(mutated, 1)).toBe(true);
    Object.setPrototypeOf(mutated, { 4: 'injected' });
    expect(hasSeat(mutated, 1)).toBe(true);
    expect(hasSeat(mutated, 4)).toBe(false);
    expect(occupiedSeats({ players: mutated })).toEqual([1]);
    expect(occupiedSeatsReadonly({ players: mutated })).toEqual([1]);
  });

  it('tracks live seat additions/deletions and returns independent arrays from occupiedSeats', () => {
    const state = createGame(101);
    expect(occupiedSeats(state)).toEqual([1, 2]);
    expect(occupiedSeatsReadonly(state)).toEqual([1, 2]);
    expect(Object.isFrozen(occupiedSeatsReadonly(state))).toBe(true);

    // Mutating the array returned by occupiedSeats must never corrupt subsequent calls.
    const copy = occupiedSeats(state);
    copy.push(5);
    expect(occupiedSeats(state)).toEqual([1, 2]);

    // Live delete/insert on players reflects immediately without stale caches.
    const p2 = playerFor(state, 2);
    expect(isOccupied(state, 2)).toBe(true);
    expect(occupiedVisibility(state, 2)).toBe(visibilityFor(state, 2));
    Reflect.deleteProperty(state.players, 2);
    expect(occupiedSeats(state)).toEqual([1]);
    expect(hasSeat(state.players, 2)).toBe(false);
    expect(isOccupied(state, 2)).toBe(false);
    expect(occupiedVisibility(state, 2)).toBeUndefined();
    expect(() => playerFor(state, 2)).toThrow('unknown player 2');
    expect(() => visibilityFor(state, 2)).toThrow('unknown player 2');
    state.players[2] = p2;
    expect(occupiedSeats(state)).toEqual([1, 2]);
    expect(isOccupied(state, 2)).toBe(true);
  });

  it('computes team relations accurately across alternating multi-match rosters and legacy 1v1 games', () => {
    const legacy = createGame(102);
    expect(sameSide(legacy, 1, 1)).toBe(true);
    expect(sameSide(legacy, 1, 2)).toBe(false);
    expect(sameSide(legacy, 0, 0)).toBe(true);
    expect(sameSide(legacy, 1, 0)).toBe(false);
    expect(hostileTarget(legacy, 1, 2)).toBe(true);
    expect(hostileTarget(legacy, 1, 0)).toBe(false);
    expect(teamOfSeat(legacy, 1)).toBeUndefined();
    expect(seatsAllied(legacy, 1, 1)).toBe(false);
    expect(alliedSeats(legacy, 1)).toEqual([]);

    const civ = FALLBACK_RULES.civilization.key;
    const matchA = createArmyGame(103, FALLBACK_RULES, [
      { id: 1, team: 1, civ },
      { id: 2, team: 1, civ },
      { id: 3, team: 2, civ },
      { id: 4, team: 2, civ },
      { id: 5, team: 2, civ },
    ]);
    const matchB = createArmyGame(104, FALLBACK_RULES, [
      { id: 1, team: 1, civ },
      { id: 3, team: 1, civ },
      { id: 5, team: 2, civ },
    ]);

    // Interleave queries across matchA and matchB to exercise MRU roster cache switching.
    for (let round = 0; round < 3; round++) {
      expect(sameSide(matchA, 1, 2)).toBe(true);
      expect(sameSide(matchA, 1, 3)).toBe(false);
      expect(sameSide(matchA, 3, 5)).toBe(true);
      expect(armySeat(matchA, 2)?.team).toBe(1);
      expect(teamOfSeat(matchA, 4)).toBe(2);
      expect(seatsAllied(matchA, 3, 4)).toBe(true);
      expect(seatsAllied(matchA, 1, 4)).toBe(false);
      expect(alliedSeats(matchA, 1)).toEqual([2]);
      expect(alliedSeats(matchA, 3)).toEqual([4, 5]);

      expect(sameSide(matchB, 1, 3)).toBe(true);
      expect(sameSide(matchB, 1, 5)).toBe(false);
      expect(sameSide(matchB, 2, 4)).toBe(false);
      expect(armySeat(matchB, 3)?.team).toBe(1);
      expect(teamOfSeat(matchB, 2)).toBeUndefined();
      expect(seatsAllied(matchB, 1, 3)).toBe(true);
      expect(seatsAllied(matchB, 2, 4)).toBe(false);
      expect(alliedSeats(matchB, 1)).toEqual([3]);
      expect(alliedSeats(matchB, 5)).toEqual([]);
      expect(alliedSeats(matchB, 2 as PlayerId)).toEqual([]);
    }

    expect(seatRecords([2, 4], s => s * 10)).toEqual({ 2: 20, 4: 40 });
  });
});
