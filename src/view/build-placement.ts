/**
 * Pure presentation state transitions for AoE2:DE building placement chaining
 * (`Shift+click` keeps the same building ghost armed; unshifted placement clears
 * the ghost and returns the villager build menu to root; `Right-click` or
 * `Escape` cancels the ghost and returns to root cleanly).
 *
 * 100% presentation-only; zero simulation/replay impact.
 */

import type { BuildingKind } from '../sim/types';
import type { BuildPage } from './build-menu';

export interface BuildPlacementState {
  mode: BuildingKind | undefined;
  page: BuildPage | undefined;
  chainCount: number;
}

export interface BuildPlacementOptions {
  accepted: boolean;
  shiftKey: boolean;
  /** False when the player hit a building limit or can no longer afford another placement. */
  canPlaceAnother?: boolean;
}

export interface BuildPlacementOutcome extends BuildPlacementState {
  keptArmed: boolean;
  returnedToRoot: boolean;
}

/**
 * Determine whether the outgoing `build` command should set `queue: true`.
 * Holding `Shift` always queues; releasing `Shift` for the final click of an
 * active Shift-build chain (`chainCount > 0`) also queues behind the chained
 * foundations instead of cancelling them.
 */
export function shouldQueueBuildOrder(shiftKey: boolean, chainCount: number): boolean {
  return shiftKey || chainCount > 0;
}

/**
 * Resolve next `(mode, page, chainCount)` after a left-click or wall-drag
 * building placement attempt.
 */
export function resolveBuildPlacement(
  state: BuildPlacementState,
  options: BuildPlacementOptions,
): BuildPlacementOutcome {
  if (!state.mode) {
    return { mode: undefined, page: state.page, chainCount: 0, keptArmed: false, returnedToRoot: false };
  }
  if (options.shiftKey) {
    if (options.canPlaceAnother === false) {
      return {
        mode: undefined,
        page: undefined,
        chainCount: 0,
        keptArmed: false,
        returnedToRoot: true,
      };
    }
    return {
      mode: state.mode,
      page: state.page,
      chainCount: options.accepted ? state.chainCount + 1 : state.chainCount,
      keptArmed: true,
      returnedToRoot: false,
    };
  }
  // Unshifted placement always disarms the ghost and returns the villager build
  // menu to root so the sub-page never sticks after placing a building.
  return {
    mode: undefined,
    page: undefined,
    chainCount: 0,
    keptArmed: false,
    returnedToRoot: true,
  };
}

/**
 * Resolve next state on `Right-click` or `Escape` while placing a building:
 * always cancels the ghost and returns to the root command menu.
 */
export function resolveBuildCancel(): BuildPlacementOutcome {
  return {
    mode: undefined,
    page: undefined,
    chainCount: 0,
    keptArmed: false,
    returnedToRoot: true,
  };
}
