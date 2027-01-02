/**
 * Pure presentation helpers for selected building production-queue progress
 * (`42% (~14s)`) and refund tooltips (`Villager ×3 — click to cancel (100% refund)`).
 * Strictly own-owned producers only — never leaks enemy queue timings.
 *
 * 100% presentation-only; zero simulation/replay impact.
 */

import { TICK_SECONDS, isBuilding } from '../sim/data';
import { activeProductionKind } from '../sim/game';
import { trainingAt, unitRulesFor } from '../sim/rules';
import { researchSecondsFor } from '../sim/technologies';
import type { GameState, PlayerId, ReadonlyGameState } from '../sim/types';

export interface QueueItemProgressInput {
  remainingTicks: number;
}

export interface QueueItemStatus {
  /** Clamped `[0..99]` completion percentage (never premature `100%`). */
  percent: number;
  /** Whole remaining seconds (`Math.ceil`, non-negative). */
  remainingSeconds: number;
  /** Clamped `[0, 1)` fractional fill width. */
  fraction: number;
  /** Concise formatted readout, e.g. `"42% (~14s)"`. */
  label: string;
}

/**
 * Compute `floor`-clamped `[0..99]%` progress + remaining seconds for an active
 * training or research queue item, guarding zero/non-finite durations cleanly.
 */
export function formatQueueItemStatus(
  item: QueueItemProgressInput,
  totalSeconds: number,
): QueueItemStatus {
  const safeTotal = Number.isFinite(totalSeconds) && totalSeconds > 0 ? totalSeconds : 0;
  const safeRemainingTicks = Number.isFinite(item.remainingTicks) && item.remainingTicks > 0
    ? item.remainingTicks
    : 0;
  if (safeTotal <= 0) {
    return { percent: 0, remainingSeconds: 0, fraction: 0, label: '0%' };
  }
  const totalTicks = safeTotal / TICK_SECONDS;
  const raw = 1 - safeRemainingTicks / totalTicks;
  const fraction = Number.isFinite(raw) ? Math.max(0, Math.min(0.9999, raw)) : 0;
  const percent = Math.max(0, Math.min(99, Math.floor(fraction * 100 + 1e-9)));
  const remainingSeconds = Math.ceil(safeRemainingTicks * TICK_SECONDS);
  return {
    percent,
    remainingSeconds,
    fraction,
    label: `${percent}% (~${remainingSeconds}s)`,
  };
}

/**
 * Format a concise hover tooltip on queued items in the selected building's
 * production queue (e.g. `"Villager ×3 — click to cancel (100% refund)"`).
 */
export function formatQueueCancelTooltip(label: string, count = 1): string {
  const safeCount = Number.isFinite(count) && count > 1 ? Math.floor(count) : 1;
  const name = label.trim() || 'Queued item';
  return safeCount > 1
    ? `${name} ×${safeCount} — click to cancel (100% refund)`
    : `${name} — click to cancel (100% refund)`;
}

/**
 * Resolve active training or research progress for a selected building.
 * Strictly returns `undefined` for enemy, Gaia, dead, or non-building entities
 * so enemy queue timings can never leak.
 */
export function ownBuildingQueueStatus(
  state: ReadonlyGameState,
  owner: PlayerId,
  entity: ReadonlyGameState['entities'][number],
): { kind: 'research' | 'training'; status: QueueItemStatus } | undefined {
  if (entity.dead || entity.owner !== owner || !isBuilding(entity.kind)) return undefined;
  const active = activeProductionKind(entity);
  if (active === 'research' && entity.researching) {
    const totalSeconds = researchSecondsFor(state as GameState, owner, entity.researching.tech);
    return {
      kind: 'research',
      status: formatQueueItemStatus(entity.researching, totalSeconds),
    };
  }
  if (active === 'train' && entity.training) {
    const unit = unitRulesFor(state as GameState, owner, entity.training.kind);
    const totalSeconds = trainingAt(unit, entity.kind)?.seconds ?? unit.trainSeconds;
    return {
      kind: 'training',
      status: formatQueueItemStatus(entity.training, totalSeconds),
    };
  }
  return undefined;
}
