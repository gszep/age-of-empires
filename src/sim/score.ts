/** AoK manual p18 scoring, with DE localization 42300–42304 column names.
 * This is inferred, not calibrated against the native DE score table. */
import { isBuilding, isUnit, type Cost } from './data';
import { buildingRulesForEntity, unitRulesForEntity } from './rules';
import type { DeepReadonly, Entity, GameState, PlayerId, ReadonlyGameState, SeatMap } from './types';
import { hasSeat, occupiedSeats, seatRecords, seatValue } from './army-teams';
import { getSpatialEntities } from './visibility';

export interface ScoreBreakdown {
  military: number;
  economy: number;
  technology: number;
  society: number;
  total: number;
}

/** Sum the displayed integer scores, including eliminated teammates. Team
 * ids are sparse and independent of player ids. No extra snapshot state. */
export function teamScores(state: ReadonlyGameState): Partial<Record<number, number>> {
  const totals: Partial<Record<number, number>> = {};
  if (state.armies) {
    const scores = calculateAllScores(state);
    for (const { id, team } of state.armies.seats) {
      totals[team] = (totals[team] ?? 0) + seatValue(scores, id).total;
    }
  }
  return totals;
}

export const resourceValue = (cost: DeepReadonly<Cost>): number => cost.food + cost.wood + cost.gold + cost.stone;

/** Replay setup only: pre-v4 records had no receipts/counters in their hashes. */
export function useLegacyScore(state: GameState): void {
  delete state.scoreVersion;
  const visit = (entities: Entity[]) => {
    for (const entity of entities) {
      delete entity.scorePaidCost; delete entity.scoreConverted;
      if (entity.garrison) visit(entity.garrison);
    }
  };
  visit(state.entities);
}

/** Paid prices survive discounts, upgrades and ownership changes. Starting and
 * legacy assets without a receipt use their current entity-local DAT price. */
export function assetScore(state: ReadonlyGameState, entity: DeepReadonly<Entity>): number {
  if (entity.owner === 0 || entity.dead || entity.buildProgress !== undefined) return 0;
  if (!isBuilding(entity.kind) && !isUnit(entity.kind)) return 0;
  const cost = entity.scorePaidCost ?? resourceValue(isBuilding(entity.kind)
    ? buildingRulesForEntity(state, entity).cost : unitRulesForEntity(state, entity).cost);
  return cost / 5;
}

function sumExplored(tiles: readonly number[]): number {
  let sum = 0;
  for (let i = 0, n = tiles.length; i < n; i++) sum += tiles[i];
  return sum;
}

/** In-bounds Gaia `kind === 'resource'` (`owner === 0`) entities have no owner
 * and no garrison, so scoring over `nonResRefs` visits every score-contributing
 * entity in exact ascending `state.entities` order while skipping 20,000+ trees. */
function scorableTopLevelEntities(state: ReadonlyGameState): readonly DeepReadonly<Entity>[] {
  return getSpatialEntities(state).nonResRefs;
}
export function calculateScore(state: ReadonlyGameState, player: PlayerId): ScoreBreakdown {
  const p = seatValue(state.players, player);
  let economy = resourceValue(p) / 10;
  let society = 0;
  let military = p.scoreKilledValue ?? 0;
  const visit = (entities: readonly DeepReadonly<Entity>[]) => {
    for (let i = 0, n = entities.length; i < n; i++) {
      const entity = entities[i];
      if (entity.dead) continue;
      if (entity.owner === player) {
        const value = assetScore(state, entity);
        // The manual transfers conversion value once, not once as a military
        // award AND again as a new economic asset. Keep held captures here.
        if (entity.scoreConverted) military += value;
        else if (entity.kind === 'castle' || entity.kind === 'wonder') society += value;
        else economy += value;
      }
      if (entity.garrison) visit(entity.garrison);
    }
  };
  visit(scorableTopLevelEntities(state));
  const explored = sumExplored(seatValue(state.visibility, player).explored);
  const area = state.width * state.height;
  const technology = (p.scoreSpentOnResearch ?? 0) / 5
    + (area > 0 ? explored * 1000 / area : 0);
  // Retain fractions internally; only the public total is displayed as an
  // integer. Native rounding remains uncalibrated (see ledger).
  return { military, economy, technology, society, total: Math.floor(military + economy + technology + society) };
}

/** Single-pass multi-seat scoring (#386): visits the world entity list once in
 * exact depth-first order so every seat's IEEE-754 accumulator sequence is
 * bit-for-bit identical to calling `calculateScore(state, seat)` individually. */
export function calculateAllScores(state: ReadonlyGameState): SeatMap<ScoreBreakdown> {
  const seats = occupiedSeats(state);
  const economy: Partial<Record<PlayerId, number>> = {};
  const society: Partial<Record<PlayerId, number>> = {};
  const military: Partial<Record<PlayerId, number>> = {};
  for (let i = 0; i < seats.length; i++) {
    const seat = seats[i];
    const p = seatValue(state.players, seat);
    economy[seat] = resourceValue(p) / 10;
    society[seat] = 0;
    military[seat] = p.scoreKilledValue ?? 0;
  }
  const visit = (entities: readonly DeepReadonly<Entity>[]) => {
    for (let i = 0, n = entities.length; i < n; i++) {
      const entity = entities[i];
      if (entity.dead) continue;
      const owner = entity.owner;
      if (owner !== 0 && hasSeat(state.players, owner)) {
        const value = assetScore(state, entity);
        if (entity.scoreConverted) military[owner] = military[owner]! + value;
        else if (entity.kind === 'castle' || entity.kind === 'wonder') society[owner] = society[owner]! + value;
        else economy[owner] = economy[owner]! + value;
      }
      if (entity.garrison) visit(entity.garrison);
    }
  };
  visit(scorableTopLevelEntities(state));
  const area = state.width * state.height;
  return seatRecords(seats, seat => {
    const p = seatValue(state.players, seat);
    const exp = sumExplored(seatValue(state.visibility, seat).explored);
    const tech = (p.scoreSpentOnResearch ?? 0) / 5 + (area > 0 ? exp * 1000 / area : 0);
    const mil = military[seat]!, eco = economy[seat]!, soc = society[seat]!;
    return { military: mil, economy: eco, technology: tech, society: soc, total: Math.floor(mil + eco + tech + soc) };
  });
}
