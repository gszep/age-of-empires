/**
 * Pure seat and team queries over an army match (#374): which command seats
 * a game occupies, which seats are allies, and the sparse per-seat records
 * the state carries. Neutral simulation data only — launch metadata such
 * as the validated roster's controllers never enters `src/sim`.
 */
import { PLAYER_IDS, type GameState, type PlayerId, type ReadonlyGameState, type SeatMap } from './types';

/** Seat range of the widened `PlayerId` union; 0 is gaia, never a seat. */
export const SEAT_MIN = PLAYER_IDS[0];
export const SEAT_MAX = PLAYER_IDS[PLAYER_IDS.length - 1];
export const ARMY_TEAM_MAX = 5;

export function isSeat(id: unknown): id is PlayerId {
  return PLAYER_IDS.some(seat => seat === id);
}

/** Own properties only: inherited/undefined entries never authorize a seat. */
export function hasSeat<V>(records: Readonly<SeatMap<V>>, seat: unknown): seat is PlayerId {
  return isSeat(seat) && Object.hasOwn(records, seat) && records[seat] != null;
}

/** Checked public lookup, including readonly snapshots and sparse UI maps. */
export function seatValue<V>(records: Readonly<SeatMap<V>>, seat: PlayerId): V {
  if (!hasSeat(records, seat)) throw new Error(`unknown player ${seat}`);
  const value = records[seat];
  if (value == null) throw new Error(`unknown player ${seat}`);
  return value;
}

type SeatState = Pick<ReadonlyGameState, 'players' | 'visibility'>;

/** For live inputs, require both halves of the seat before admitting an id. */
export function isOccupied(state: SeatState, id: unknown): id is PlayerId {
  return hasSeat(state.players, id) && state.players[id].id === id && hasSeat(state.visibility, id);
}

/** Bind the viewer before accessing a seat, including reveal-map mode. */
export function visibilityFor(state: SeatState, id: PlayerId) {
  if (!isOccupied(state, id)) throw new Error(`unknown player ${id}`);
  return state.visibility[id];
}

/**
 * The command seats this match occupies, ascending. Derived from the
 * state's own player records, so no caller can invent a seat the match
 * never dealt: legacy games are exactly [1, 2], army matches list their
 * roster seats, and every other number is filtered out.
 */
export function occupiedSeats(state: { players: Readonly<SeatMap<unknown>> }): PlayerId[] {
  return PLAYER_IDS.filter(seat => hasSeat(state.players, seat));
}

/** Validate external snapshots once, before publishing or stepping them. This
 * checks seat references, not the full world schema. Legacy saves have exactly
 * 1/2; an army snapshot must agree in both directions with its sorted roster. */
export function assertSeatInvariant(state: Omit<GameState, 'rules'>, legacyOnly = false): void {
  const invalid = (path: string): never => { throw new Error(`Invalid seat reference: ${path}`); };
  const record = (value: unknown, path: string) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid(path);
    return Reflect.ownKeys(value);
  };
  const keys = record(state?.players, 'players');
  const seats = occupiedSeats(state);
  if (seats.length < 2 || keys.length !== seats.length) invalid('players');
  if (state.armies === undefined) {
    if (seats.length !== 2 || seats[0] !== 1 || seats[1] !== 2) invalid('legacy players');
  } else {
    const roster = state.armies?.seats;
    if (legacyOnly || !Array.isArray(roster) || roster.length !== seats.length) invalid('armies.seats');
    const teams = new Set<number>();
    for (const [index, id] of seats.entries()) {
      const entry = roster[index];
      if (entry?.id !== id || !Number.isInteger(entry.team) || entry.team < 1 || entry.team > ARMY_TEAM_MAX) {
        invalid(`armies.seats[${index}]`);
      }
      teams.add(entry.team);
    }
    if (teams.size < 2) invalid('armies.seats teams');
  }
  const owner = (id: unknown, path: string, gaia = false) => {
    if (!(gaia && id === 0) && !hasSeat(state.players, id)) invalid(path);
  };
  if (record(state.visibility, 'visibility').length !== seats.length) invalid('visibility');
  for (const seat of seats) {
    if (state.players[seat].id !== seat) invalid(`players[${seat}].id`);
    if (!hasSeat(state.visibility, seat)) invalid(`visibility[${seat}]`);
    const memory = state.visibility[seat].memory;
    record(memory, 'visibility.memory');
    for (const remembered of Object.values(memory)) owner(remembered?.owner, 'memory.owner', true);
  }
  if (state.treasonUntil !== undefined) for (const key of record(state.treasonUntil, 'treasonUntil')) {
    if (typeof key !== 'string' || String(Number(key)) !== key) invalid('treasonUntil');
    owner(Number(key), 'treasonUntil');
  }
  const visit = (entities: GameState['entities']) => {
    if (!Array.isArray(entities)) invalid('entities');
    for (const entity of entities) {
      owner(entity?.owner, 'entity.owner', true);
      if (entity.garrison !== undefined) visit(entity.garrison);
      if (entity.relics !== undefined) visit(entity.relics);
    }
  };
  visit(state.entities);
  if (!Array.isArray(state.projectiles)) invalid('projectiles');
  for (const shot of state.projectiles) owner(shot?.owner, 'projectile.owner', true);
  if (state.wonderCountdowns !== undefined) {
    if (!Array.isArray(state.wonderCountdowns)) invalid('wonderCountdowns');
    for (const timer of state.wonderCountdowns) owner(timer?.owner, 'wonderCountdown.owner');
  }
  if (state.winner !== undefined) owner(state.winner, 'winner');
}

/** The team a seat plays on, or nothing when the match has no army marker. */
export function teamOfSeat(state: Pick<GameState, 'armies' | 'players'>, seat: PlayerId): number | undefined {
  if (!hasSeat(state.players, seat)) return undefined;
  return state.armies?.seats.find(army => army.id === seat)?.team;
}

/** Whether two seats play on the same team of an army match. */
export function seatsAllied(state: Pick<GameState, 'armies' | 'players'>, a: PlayerId, b: PlayerId): boolean {
  const team = teamOfSeat(state, a);
  return team !== undefined && team === teamOfSeat(state, b);
}

/**
 * A player's allied occupied seats, excluding itself, ascending. Allies
 * share vision (#374); without an army marker nobody has allies, so legacy
 * behaviour is untouched.
 */
export function alliedSeats(state: Pick<GameState, 'players' | 'armies'>, player: PlayerId): PlayerId[] {
  return occupiedSeats(state).filter(seat => seat !== player && seatsAllied(state, seat, player));
}

/**
 * Per-seat records for exactly the seats a match occupies — and no others.
 * Legacy games occupy 1 and 2 only, so their snapshots and checksums stay
 * byte-identical (no phantom seats are added); army matches occupy their
 * roster seats. The `Record` type cannot say "only these keys exist"
 * without making every legacy reader nullable, so this constructor is the
 * single place asserting initialized internal entries. The sparse boundary
 * type is SeatMap<V>; use seatValue/hasSeat for untrusted ids. This constructor
 * rejects invalid/duplicate ids but does not validate roster/team semantics.
 */
export function seatRecords<S extends PlayerId, V>(seats: readonly S[], of: (seat: S) => V): Record<PlayerId, V> {
  const records = {} as Record<PlayerId, V>;
  for (const seat of seats) {
    if (!isSeat(seat) || Object.hasOwn(records, seat)) throw new Error('invalid or duplicate seat');
    const value = of(seat);
    if (value == null) throw new Error('missing seat value');
    records[seat] = value;
  }
  return records;
}
