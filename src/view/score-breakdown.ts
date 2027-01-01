/**
 * AoE2:DE live scoreboard sub-score breakdown tooltip helpers
 * (`Military · Economy · Tech · Society`).
 *
 * Strictly fog-safe: exposes category sub-scores ONLY for the viewer's own
 * seat and allied co-op teammates (`sameSide`, or replay `revealAll`), while
 * enemy rows show ONLY their public total score.
 */
import { hasSeat, sameSide } from '../sim/army-teams';
import { calculateScore } from '../sim/score';
import type { PlayerId, ReadonlyGameState } from '../sim/types';
import type { ScoreRow } from './hud';

export interface DisplayScoreBreakdown {
  military: number;
  economy: number;
  technology: number;
  society: number;
  total: number;
}

export interface ScoreTooltipOptions {
  /** True only in spectator/replay Reveal-All mode; false during all live play. */
  revealAll?: boolean;
  /** Localized defeated notice template (defaults to `'%s was defeated'`). */
  defeatedTemplate?: string;
}

function safeNonNegativeInt(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
}

/**
 * True only when `viewer` is permitted to see `targetSeat`'s internal
 * Military / Economy / Tech / Society breakdown (`sameSide` own or allied seat,
 * or spectator `revealAll`).
 */
export function canViewScoreBreakdown(
  state: ReadonlyGameState,
  viewer: PlayerId,
  targetSeat: PlayerId,
  options: Pick<ScoreTooltipOptions, 'revealAll'> = {},
): boolean {
  if (!hasSeat(state.players, targetSeat)) return false;
  if (options.revealAll) return true;
  if (!hasSeat(state.players, viewer)) return false;
  return sameSide(state, viewer, targetSeat);
}

/**
 * Compute integer display sub-scores for `targetSeat` when authorized for
 * `viewer`, or `undefined` for enemy seats so shrouded economy/research/castle
 * counts never leak.
 */
export function visibleScoreBreakdown(
  state: ReadonlyGameState,
  viewer: PlayerId,
  targetSeat: PlayerId,
  options: Pick<ScoreTooltipOptions, 'revealAll'> = {},
): DisplayScoreBreakdown | undefined {
  if (!canViewScoreBreakdown(state, viewer, targetSeat, options)) return undefined;
  const raw = calculateScore(state, targetSeat);
  return {
    military: safeNonNegativeInt(raw.military),
    economy: safeNonNegativeInt(raw.economy),
    technology: safeNonNegativeInt(raw.technology),
    society: safeNonNegativeInt(raw.society),
    total: safeNonNegativeInt(raw.total),
  };
}

export function formatScoreBreakdownDetail(breakdown: DisplayScoreBreakdown): string {
  return `Military ${breakdown.military} · Economy ${breakdown.economy} · Tech ${breakdown.technology} · Society ${breakdown.society}`;
}

/**
 * Format the `#score-panel` row tooltip for `row`:
 * - Own / allied seats show `Military · Economy · Tech · Society`.
 * - Enemy seats show ONLY their public total score (`<Name>: <total>`).
 */
export function formatScoreRowTooltip(
  state: ReadonlyGameState,
  viewer: PlayerId,
  row: Pick<ScoreRow, 'number' | 'name' | 'score' | 'defeated'>,
  options: ScoreTooltipOptions = {},
): string {
  const breakdown = visibleScoreBreakdown(state, viewer, row.number, options);
  const publicTotal = typeof row.score === 'number' && Number.isFinite(row.score)
    ? Math.max(0, Math.floor(row.score))
    : (breakdown?.total ?? safeNonNegativeInt(calculateScore(state, row.number).total));

  const defeatedText = row.defeated
    ? (options.defeatedTemplate ?? '%s was defeated').replace('%s', () => row.name)
    : undefined;

  if (breakdown) {
    const detail = formatScoreBreakdownDetail(breakdown);
    return defeatedText
      ? `${defeatedText} — Score: ${publicTotal} (${detail})`
      : `${row.name}: ${publicTotal} — ${detail}`;
  }

  return defeatedText
    ? `${defeatedText} — Score: ${publicTotal}`
    : `${row.name}: ${publicTotal}`;
}

export function attachScoreBreakdownTooltips<T extends ScoreRow>(
  state: ReadonlyGameState,
  viewer: PlayerId,
  rows: readonly T[],
  options: ScoreTooltipOptions = {},
): T[] {
  return rows.map(row => ({
    ...row,
    scoreTooltip: formatScoreRowTooltip(state, viewer, row, options),
  }));
}
