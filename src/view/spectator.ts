import { AGE_NAMES } from '../sim/data';
import { calculateScore } from '../sim/score';
import { isOccupied, seatValue } from '../sim/army-teams';
import type { PlayerId, ReadonlyGameState } from '../sim/types';
import { SEAT_DOT_COLORS } from './minimap';

export type SpectatorPerspective = 1 | 2 | 'all';

export const SPECTATOR_READ_ONLY_REASON = 'Spectator mode is read-only';

export interface SpectatorSeatAiStatus {
  providerID: string;
  modelID: string;
  phase?: string;
  requestsUsed?: number;
  requestLimit?: number;
  reviewsAccepted?: number;
  reviewsRejected?: number;
  reason?: string | null;
}

export interface SpectatorSeatSummaryRow {
  number: PlayerId;
  name: string;
  color: string;
  textColor?: string;
  age?: number;
  score?: number;
}

export interface SpectatorSeatHeader {
  seat: 1 | 2;
  name: string;
  color: string;
  ageName: string;
  score: number;
  aiBadge?: string;
  aiPhase?: string;
}

export interface SpectatorHeaderModel {
  modeLabel: 'Spectator' | 'Replay';
  perspective: SpectatorPerspective;
  seats: { 1: SpectatorSeatHeader; 2: SpectatorSeatHeader };
}

export function parseSpectatorPerspective(value: string | null | undefined): SpectatorPerspective | undefined {
  if (value === '1') return 1;
  if (value === '2') return 2;
  if (value === 'all') return 'all';
  return undefined;
}

/**
 * Resolve the authoritative viewer seat (used for resource strip, production,
 * and fog texture when unrevealed) plus whether full-board reveal is active.
 */
export function resolveSpectatorPerspective(
  perspective: SpectatorPerspective,
  currentViewer: PlayerId = 1,
): { viewer: PlayerId; revealAll: boolean } {
  if (perspective === 1) return { viewer: 1, revealAll: false };
  if (perspective === 2) return { viewer: 2, revealAll: false };
  const viewer: PlayerId = currentViewer === 2 ? 2 : 1;
  return { viewer, revealAll: true };
}

export function formatSpectatorAiBadge(ai: SpectatorSeatAiStatus | undefined): string | undefined {
  if (!ai) return undefined;
  const model = `${ai.providerID}/${ai.modelID}`;
  const phase = ai.phase === 'requesting'
    ? 'Thinking'
    : ai.phase === 'failed'
      ? `Failed${ai.reason ? ` (${ai.reason})` : ''}`
      : ai.phase === 'stopped'
        ? 'Stopped'
        : ai.phase === 'received'
          ? 'Active'
          : 'Idle';
  const budget = typeof ai.requestsUsed === 'number' && typeof ai.requestLimit === 'number'
    ? ` ${ai.requestsUsed}/${ai.requestLimit}`
    : '';
  return `${model} · ${phase}${budget}`;
}

export function buildSpectatorHeaderModel(
  state: ReadonlyGameState,
  rows: readonly SpectatorSeatSummaryRow[],
  perspective: SpectatorPerspective,
  modeLabel: 'Spectator' | 'Replay',
  liveSeats?: Partial<Record<PlayerId, SpectatorSeatAiStatus>>,
): SpectatorHeaderModel {
  const buildSeat = (seat: 1 | 2): SpectatorSeatHeader => {
    const row = rows.find(entry => entry.number === seat);
    const occupied = isOccupied(state, seat);
    const ageIndex = row?.age ?? (occupied ? seatValue(state.players, seat).age : 0);
    const score = row?.score ?? (occupied ? calculateScore(state, seat).total : 0);
    const ai = liveSeats?.[seat];
    const defaultName = ai ? `${ai.providerID}/${ai.modelID}` : (row?.name ?? `Player ${seat}`);
    return {
      seat,
      name: defaultName,
      color: row?.textColor ?? row?.color ?? SEAT_DOT_COLORS[seat],
      ageName: AGE_NAMES[ageIndex] ?? 'Dark Age',
      score,
      aiBadge: formatSpectatorAiBadge(ai),
      aiPhase: ai?.phase,
    };
  };
  return {
    modeLabel,
    perspective,
    seats: { 1: buildSeat(1), 2: buildSeat(2) },
  };
}

export function perspectiveForViewer(viewer: PlayerId, revealAll: boolean): SpectatorPerspective {
  if (revealAll) return 'all';
  return viewer === 2 ? 2 : 1;
}

/** Fail-closed read-only command guard: spectators never execute player actions. */
export function guardSpectatorAction<T, R = T>(readOnly: boolean, action: () => T, refused: R): T | R {
  return readOnly ? refused : action();
}
