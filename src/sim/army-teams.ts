/**
 * Pure seat and team queries over an army match (#374): which command seats
 * a game occupies, which seats are allies, and the sparse per-seat records
 * the state carries. Neutral simulation data only — launch metadata such
 * as the validated roster's controllers never enters `src/sim`.
 */
import { PLAYER_IDS, type ArmyMatch, type GameState, type PlayerId, type ReadonlyGameState, type SeatMap } from './types';

/** Seat range of the widened `PlayerId` union; 0 is gaia, never a seat. */
export const SEAT_MAX = PLAYER_IDS[PLAYER_IDS.length - 1];
export const ARMY_TEAM_MAX = 5;

export function isSeat(id: unknown): id is PlayerId {
  return id === 1 || id === 2 || id === 3 || id === 4 || id === 5;
}

/** Own properties only: inherited/undefined entries never authorize a seat. */
export function hasSeat<V>(records: Readonly<SeatMap<V>>, seat: unknown): seat is PlayerId {
  return isSeat(seat) && Object.hasOwn(records, seat) && records[seat] != null;
}

/** Checked public lookup, including readonly snapshots and sparse UI maps. */
export function seatValue<V>(records: Readonly<SeatMap<V>>, seat: PlayerId): V {
  if (isSeat(seat) && Object.hasOwn(records, seat)) {
    const value = records[seat];
    if (value != null) return value;
  }
  throw new Error(`unknown player ${seat}`);
}

type SeatState = Pick<ReadonlyGameState, 'players' | 'visibility'>;

/** For live inputs, require both halves of the seat before admitting an id. */
export function isOccupied(state: SeatState, id: unknown): id is PlayerId {
  return hasSeat(state.players, id) && state.players[id]?.id === id && hasSeat(state.visibility, id);
}

/** Checked player lookup on both mutable GameState and ReadonlyGameState (#382). */
export function playerFor<S extends Pick<ReadonlyGameState, 'players'>>(
  state: S,
  id: PlayerId,
): NonNullable<S['players'][PlayerId]> {
  return seatValue(state.players, id) as NonNullable<S['players'][PlayerId]>;
}

/** Bind the viewer before accessing a seat, including reveal-map mode. */
export function visibilityFor<S extends SeatState>(
  state: S,
  id: PlayerId,
): NonNullable<S['visibility'][PlayerId]> {
  if (!isOccupied(state, id)) throw new Error(`unknown player ${id}`);
  return state.visibility[id] as NonNullable<S['visibility'][PlayerId]>;
}

/**
 * The command seats this match occupies, ascending. Derived from the
 * state's own player records, so no caller can invent a seat the match
 * never dealt: legacy games are exactly [1, 2], army matches list their
 * roster seats, and every other number is filtered out.
 */
export function occupiedSeats(state: { players: Readonly<SeatMap<unknown>> }): PlayerId[] {
  const seats: PlayerId[] = [];
  const players = state.players;
  for (let i = 0; i < PLAYER_IDS.length; i++) {
    const seat = PLAYER_IDS[i];
    if (Object.hasOwn(players, seat) && players[seat] != null) seats.push(seat);
  }
  return seats;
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
    if (state.teamVictory !== undefined) invalid('teamVictory');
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
      if (entry.defeated !== undefined && entry.defeated !== true) invalid(`armies.seats[${index}].defeated`);
    }
    if (teams.size < 2) invalid('armies.seats teams');
    const active = new Set(roster.filter(s => !s.defeated).map(s => s.team));
    const victory = state.teamVictory;
    if (victory !== undefined) {
      const winners = roster.filter(s => s.team === victory?.team);
      if (active.size !== 1 || !active.has(victory?.team) || !Array.isArray(victory.seats)
        || victory.seats.length !== winners.length || winners.some((s, i) => s.id !== victory.seats[i])) invalid('teamVictory');
    } else if (active.size === 1) invalid('missing teamVictory');
    if ((active.size === 0) !== !!state.draw) invalid('draw');
  }
  const owner = (id: unknown, path: string, gaia = false) => {
    if (!(gaia && id === 0) && !hasSeat(state.players, id)) invalid(path);
  };
  if (record(state.visibility, 'visibility').length !== seats.length) invalid('visibility');
  for (const seat of seats) {
    if (seatValue(state.players, seat).id !== seat) invalid(`players[${seat}].id`);
    if (!hasSeat(state.visibility, seat)) invalid(`visibility[${seat}]`);
    const memory = seatValue(state.visibility, seat).memory;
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
  if (state.armies) {
    if (state.winner !== undefined) invalid('winner');
    if (state.mode === 'regicide' || state.wonderVictory || state.wonderCountdowns) invalid('army victory settings');
  }
}

type Teams = Pick<ReadonlyGameState, 'armies'>;
type ArmySeatRecord = ArmyMatch['seats'][number];

/**
 * Cached seat→roster-entry index behind `armySeat`/`sameSide` (#374 team
 * review): visibility asks the side relation once per seat per entity, and a
 * linear roster scan per answer made that O(seats² × entities). The index is
 * keyed by the roster array itself and built once per roster object, so a
 * steady-state tick allocates nothing and `GameState` gains no serialized
 * field — legacy two-player games carry no army marker at all, so their
 * snapshots, checkpoints and recordings stay byte-identical. Teams are fixed
 * for the whole match and a defeated flag never changes an entry's id, so a
 * cached entry cannot go stale; clones and JSON snapshots bring their own
 * roster array and build their own index. First roster match wins, exactly
 * as the linear scan answered.
 */
const seatIndexByRoster = new WeakMap<readonly ArmySeatRecord[], readonly (ArmySeatRecord | undefined)[]>();

/** Build or fetch the roster's seat→entry index, first match winning. */
function seatIndex(state: Teams): readonly (ArmySeatRecord | undefined)[] | undefined {
  const seats = state.armies?.seats;
  if (!Array.isArray(seats)) return undefined;
  let index = seatIndexByRoster.get(seats);
  if (!index) {
    const built: (ArmySeatRecord | undefined)[] = [];
    for (const seat of seats) if (seat && built[seat.id] === undefined) built[seat.id] = seat;
    index = built;
    seatIndexByRoster.set(seats, built);
  }
  return index;
}

/** Internal lookup on the validated, sorted roster. No closures, sets or
 * transient arrays in target, projectile or movement loops. */
export function armySeat(state: Teams, id: PlayerId) {
  return seatIndex(state)?.[id];
}

/** Combat/assistance, NOT command authority. Gaia equals only itself; callers
 * that permit hunting or neutral splash must not require an enemy seat. */
export function sameSide(state: Teams, a: PlayerId | 0, b: PlayerId | 0): boolean {
  if (a === b) return true;
  if (!state.armies || !a || !b) return false;
  const index = seatIndex(state);
  if (!index) return false;
  const team = index[a]?.team;
  return team !== undefined && team === index[b]?.team;
}

export function hostileTarget(state: Teams, actor: PlayerId | 0, target: PlayerId | 0): boolean {
  return target !== 0 && !sameSide(state, actor, target);
}

/** The team a seat plays on, or nothing when the match has no army marker. */
export function teamOfSeat(state: Pick<GameState, 'armies' | 'players'>, seat: PlayerId): number | undefined {
  if (!hasSeat(state.players, seat)) return undefined;
  return armySeat(state, seat)?.team;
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
 * roster seats. Returns sparse `SeatMap<V>` (#382); callers read through
 * `playerFor`/`visibilityFor`/`seatValue`/`hasSeat`. Rejects invalid/duplicate
 * ids but does not validate roster/team semantics.
 */
export function seatRecords<S extends PlayerId, V>(seats: readonly S[], of: (seat: S) => V): SeatMap<V> {
  const records: SeatMap<V> = {};
  for (const seat of seats) {
    if (!isSeat(seat) || Object.hasOwn(records, seat)) throw new Error('invalid or duplicate seat');
    const value = of(seat);
    if (value == null) throw new Error('missing seat value');
    records[seat] = value;
  }
  return records;
}
