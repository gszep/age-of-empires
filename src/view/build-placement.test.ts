import { describe, expect, it } from 'vitest';
import {
  resolveBuildCancel,
  resolveBuildPlacement,
  shouldQueueBuildOrder,
  type BuildPlacementState,
} from './build-placement';

describe('AoE2:DE shift-click multi-building placement chaining & root reset', () => {
  it('keeps the building ghost armed while Shift is held and chains multiple placements', () => {
    let state: BuildPlacementState = { mode: 'house', page: 'economic', chainCount: 0 };

    // Shift-click #1: accepted, stays armed, chainCount -> 1
    expect(shouldQueueBuildOrder(true, state.chainCount)).toBe(true);
    const step1 = resolveBuildPlacement(state, { accepted: true, shiftKey: true, canPlaceAnother: true });
    expect(step1).toEqual({
      mode: 'house',
      page: 'economic',
      chainCount: 1,
      keptArmed: true,
      returnedToRoot: false,
    });
    state = step1;

    // Shift-click #2 on an obstructed tile: rejected, stays armed so player can click adjacent tile
    const step2 = resolveBuildPlacement(state, { accepted: false, shiftKey: true, canPlaceAnother: true });
    expect(step2.mode).toBe('house');
    expect(step2.chainCount).toBe(1);
    expect(step2.keptArmed).toBe(true);

    // Shift-click #3: accepted, chainCount -> 2
    const step3 = resolveBuildPlacement(step2, { accepted: true, shiftKey: true, canPlaceAnother: true });
    expect(step3.chainCount).toBe(2);
    expect(step3.keptArmed).toBe(true);

    // Releasing Shift for final House #4: still queues behind Houses 1 & 2, then disarms and returns to root!
    expect(shouldQueueBuildOrder(false, step3.chainCount)).toBe(true);
    const step4 = resolveBuildPlacement(step3, { accepted: true, shiftKey: false, canPlaceAnother: true });
    expect(step4).toEqual({
      mode: undefined,
      page: undefined,
      chainCount: 0,
      keptArmed: false,
      returnedToRoot: true,
    });
  });

  it('disarms and returns to root immediately on normal (unshifted) placement', () => {
    const initial: BuildPlacementState = { mode: 'barracks', page: 'military', chainCount: 0 };
    expect(shouldQueueBuildOrder(false, initial.chainCount)).toBe(false);

    const outcome = resolveBuildPlacement(initial, { accepted: true, shiftKey: false, canPlaceAnother: true });
    expect(outcome).toEqual({
      mode: undefined,
      page: undefined,
      chainCount: 0,
      keptArmed: false,
      returnedToRoot: true,
    });
  });

  it('exits shift-chain cleanly when building limit is reached', () => {
    const initial: BuildPlacementState = { mode: 'wonder', page: 'economic', chainCount: 0 };
    const outcome = resolveBuildPlacement(initial, { accepted: true, shiftKey: true, canPlaceAnother: false });
    expect(outcome).toEqual({
      mode: undefined,
      page: undefined,
      chainCount: 0,
      keptArmed: false,
      returnedToRoot: true,
    });
  });

  it('cancels the ghost and returns to root on Right-click or Escape', () => {
    expect(resolveBuildCancel()).toEqual({
      mode: undefined,
      page: undefined,
      chainCount: 0,
      keptArmed: false,
      returnedToRoot: true,
    });
  });
});
