import { describe, expect, it } from 'vitest';
import { createBuildMenuController, type BuildPage } from './build-menu';
import { createArmedIntentController } from './map-input';
import type { BuildingKind } from '../sim/types';

describe('villager build menu sub-page reset (#409)', () => {
  it('synchronises external buildPage and buildMode variables through bindings', () => {
    let buildPage: BuildPage | undefined;
    let buildMode: BuildingKind | undefined;
    const menu = createBuildMenuController({
      getPage: () => buildPage,
      setPage: next => { buildPage = next; },
      getMode: () => buildMode,
      setMode: next => { buildMode = next; },
    });

    menu.openPage('economic');
    menu.armBuild('house');
    expect(buildPage).toBe('economic');
    expect(buildMode).toBe('house');

    menu.onPlacementCommitted(true, false);
    expect(buildPage).toBeUndefined();
    expect(buildMode).toBeUndefined();
  });

  it('returns to root when re-selecting the same villager, switching selection, or deselecting', () => {
    const menu = createBuildMenuController();
    expect(menu.page).toBeUndefined();
    expect(menu.mode).toBeUndefined();

    menu.openPage('economic');
    expect(menu.page).toBe('economic');

    // Re-selecting the already-selected villager (click, box-select, double-click, or portrait click)
    menu.onSelectionChanged();
    expect(menu.page).toBeUndefined();

    // Switching from military page + armed preview to another unit/building via click or hotkey
    menu.openPage('military');
    menu.armBuild('barracks');
    expect(menu.page).toBe('military');
    expect(menu.mode).toBe('barracks');

    menu.onSelectionChanged();
    expect(menu.page).toBeUndefined();
    expect(menu.mode).toBeUndefined();
  });

  it('returns to root after an accepted non-Shift building or wall placement', () => {
    const menu = createBuildMenuController();
    menu.openPage('economic');
    menu.armBuild('house');

    menu.onPlacementCommitted(true, false);
    expect(menu.mode).toBeUndefined();
    expect(menu.page).toBeUndefined();

    menu.openPage('military');
    menu.armBuild('palisade-wall');
    menu.onPlacementCommitted(true, false);
    expect(menu.mode).toBeUndefined();
    expect(menu.page).toBeUndefined();
  });

  it('keeps both buildMode and sub-page active while Shift-placing, then resets on final non-Shift placement', () => {
    const menu = createBuildMenuController();
    menu.openPage('economic');
    menu.armBuild('house');

    // First and second foundations placed with Shift held
    menu.onPlacementCommitted(true, true);
    expect(menu.mode).toBe('house');
    expect(menu.page).toBe('economic');

    menu.onPlacementCommitted(true, true);
    expect(menu.mode).toBe('house');
    expect(menu.page).toBe('economic');

    // Even a rejected click while Shift is held keeps queuing armed
    menu.onPlacementCommitted(false, true);
    expect(menu.mode).toBe('house');
    expect(menu.page).toBe('economic');

    // Final foundation placed without Shift returns to root
    menu.onPlacementCommitted(true, false);
    expect(menu.mode).toBeUndefined();
    expect(menu.page).toBeUndefined();
  });

  it('clears buildMode but preserves the open sub-page when a non-Shift placement click is rejected', () => {
    const menu = createBuildMenuController();
    menu.openPage('military');
    menu.armBuild('barracks');

    // Steep slope or obstructed tile rejects placement: player stays on the open page to retry
    menu.onPlacementCommitted(false, false);
    expect(menu.mode).toBeUndefined();
    expect(menu.page).toBe('military');

    // Retrying on valid ground then resets to root
    menu.armBuild('barracks');
    menu.onPlacementCommitted(true, false);
    expect(menu.mode).toBeUndefined();
    expect(menu.page).toBeUndefined();
  });

  it('preserves the sub-page across armedInputs.armCommand switches and Escape, while cancel button exits to root', () => {
    const menu = createBuildMenuController();
    let flareArmed = false;
    const armedInputs = createArmedIntentController({
      clearCommands: () => { menu.clearMode(); },
      hasCommand: () => menu.mode !== undefined,
      isFlareArmed: () => flareArmed,
      consumeFlare: () => { flareArmed = false; },
    });

    menu.openPage('economic');
    armedInputs.armCommand(() => { menu.armBuild('house'); });
    expect(menu.page).toBe('economic');
    expect(menu.mode).toBe('house');

    // Switching directly to another building on the same open page keeps `economic` open
    armedInputs.armCommand(() => { menu.armBuild('mill'); });
    expect(menu.page).toBe('economic');
    expect(menu.mode).toBe('mill');

    // Escape cancels the armed ghost preview while keeping the sub-page open (view_lifecycle_smoke contract)
    expect(armedInputs.escape()).toBe(true);
    expect(menu.mode).toBeUndefined();
    expect(menu.page).toBe('economic');

    // Explicit Cancel placement button returns all the way to root
    armedInputs.armCommand(() => { menu.armBuild('farm'); });
    const cancellingBuild = menu.mode !== undefined;
    armedInputs.clear(true);
    if (cancellingBuild) menu.cancelBuildMode();
    expect(menu.mode).toBeUndefined();
    expect(menu.page).toBeUndefined();
  });

  it('keeps the open sub-page across per-frame pruning while a villager survives, and resets if none remain', () => {
    const menu = createBuildMenuController();
    menu.openPage('economic');
    menu.armBuild('lumber-camp');

    menu.onSelectionPruned(true);
    expect(menu.page).toBe('economic');
    expect(menu.mode).toBe('lumber-camp');

    menu.onSelectionPruned(false);
    expect(menu.page).toBeUndefined();
    expect(menu.mode).toBeUndefined();
  });
});
