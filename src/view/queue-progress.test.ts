import { describe, expect, it } from 'vitest';
import { createGame } from '../sim/game';
import { FALLBACK_RULES, TICK_SECONDS } from '../sim/data';
import {
  formatQueueCancelTooltip,
  formatQueueItemStatus,
  ownBuildingQueueStatus,
} from './queue-progress';

describe('AoE2:DE selected building queue remaining-seconds & refund tooltips', () => {
  it('computes floor-clamped [0..99]% progress + remaining seconds and guards invalid durations', () => {
    const totalSeconds = 25; // Villager train time
    const remainingTicks = (14 / TICK_SECONDS); // 14s left -> 44% complete
    const status = formatQueueItemStatus({ remainingTicks }, totalSeconds);
    expect(status.percent).toBe(44);
    expect(status.remainingSeconds).toBe(14);
    expect(status.label).toBe('44% (~14s)');

    // 0 remaining ticks before completion tick fires -> clamped to 99%, never premature 100%
    const almostDone = formatQueueItemStatus({ remainingTicks: 0 }, totalSeconds);
    expect(almostDone.percent).toBe(99);
    expect(almostDone.remainingSeconds).toBe(0);
    expect(almostDone.label).toBe('99% (~0s)');

    // Zero / negative / NaN durations never produce NaN or Infinity
    expect(formatQueueItemStatus({ remainingTicks: 10 }, 0)).toEqual({
      percent: 0,
      remainingSeconds: 0,
      fraction: 0,
      label: '0%',
    });
    expect(formatQueueItemStatus({ remainingTicks: Number.NaN }, Number.NaN)).toEqual({
      percent: 0,
      remainingSeconds: 0,
      fraction: 0,
      label: '0%',
    });
  });

  it('formats concise 100%-refund cancel tooltips for single and batched queue items', () => {
    expect(formatQueueCancelTooltip('Villager', 1)).toBe('Villager — click to cancel (100% refund)');
    expect(formatQueueCancelTooltip('Villager', 3)).toBe('Villager ×3 — click to cancel (100% refund)');
    expect(formatQueueCancelTooltip('Loom', 0)).toBe('Loom — click to cancel (100% refund)');
  });

  it('exposes queue timings strictly for own buildings and never leaks enemy producers', () => {
    const state = createGame(42, FALLBACK_RULES);
    const ownTc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    const enemyTc = state.entities.find(e => e.owner === 2 && e.kind === 'town-center')!;

    ownTc.training = { kind: 'villager', remainingTicks: 10 / TICK_SECONDS };
    enemyTc.training = { kind: 'villager', remainingTicks: 5 / TICK_SECONDS };

    const ownStatus = ownBuildingQueueStatus(state, 1, ownTc);
    expect(ownStatus?.kind).toBe('training');
    expect(ownStatus?.status.remainingSeconds).toBe(10);
    expect(ownStatus?.status.label).toMatch(/^\d+% \(~10s\)$/);

    // Enemy TC MUST return undefined for viewer 1 (zero enemy leakage!)
    expect(ownBuildingQueueStatus(state, 1, enemyTc)).toBeUndefined();
  });
});
