import { describe, expect, it } from 'vitest';
import { createGame } from '../sim/game';
import type { Entity } from '../sim/types';
import {
  clamp01,
  computeStatusBar,
  HP_COLOR_HIGH,
  HP_COLOR_LOW,
  HP_COLOR_MID,
  StatusBarOverlay,
} from './hpbar-garrison';

describe('battlefield health bars, build progress and garrison indicator pips', () => {
  it('hides bars on full-HP unselected entities and shows on selected, hovered, damaged or incomplete', () => {
    const state = createGame(61);
    const villager = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;

    // Full HP, unselected, unhovered -> hidden
    expect(computeStatusBar(villager, false, false, false)).toBeUndefined();

    // Selected -> visible, green, full fraction
    const selected = computeStatusBar(villager, true, false, false)!;
    expect(selected.showBar).toBe(true);
    expect(selected.hpFraction).toBe(1);
    expect(selected.hpColor).toBe(HP_COLOR_HIGH);

    // Hovered -> visible
    expect(computeStatusBar(villager, false, true, false)?.showBar).toBe(true);

    // Show-all toggle -> visible
    expect(computeStatusBar(villager, false, false, true)?.showBar).toBe(true);

    // Damaged -> visible with appropriate color thresholds
    villager.hp = villager.maxHp * 0.4;
    const mid = computeStatusBar(villager, false, false, false)!;
    expect(mid.showBar).toBe(true);
    expect(mid.hpColor).toBe(HP_COLOR_MID);

    villager.hp = villager.maxHp * 0.2;
    const low = computeStatusBar(villager, false, false, false)!;
    expect(low.hpColor).toBe(HP_COLOR_LOW);

    // Incomplete foundation -> visible with clamped buildProgress
    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    tc.buildProgress = 0.65;
    const foundation = computeStatusBar(tc, false, false, false)!;
    expect(foundation.showBar).toBe(true);
    expect(foundation.buildProgress).toBeCloseTo(0.65, 5);
  });

  it('guarantees zero NaN, negative or >1 overflow widths on malformed HP/progress values', () => {
    expect(clamp01(NaN)).toBe(0);
    expect(clamp01(-10)).toBe(0);
    expect(clamp01(2.5)).toBe(1);

    const base: Entity = {
      id: 999,
      kind: 'militia',
      owner: 1,
      position: { x: 10, y: 10 },
      hp: -25,
      maxHp: 45,
      radius: 0.3,
      activity: 'idle',
      order: { kind: 'idle' },
    };
    const neg = computeStatusBar(base, true)!;
    expect(neg.hpFraction).toBe(0);
    expect(neg.width).toBeGreaterThan(0);

    const over = computeStatusBar({ ...base, hp: 9999, buildProgress: 3.2 }, true)!;
    expect(over.hpFraction).toBe(1);
    expect(over.buildProgress).toBe(1);

    const nanHp = computeStatusBar({ ...base, hp: Number.NaN }, true)!;
    expect(nanHp.hpFraction).toBe(0);
    expect(Number.isFinite(nanHp.width)).toBe(true);

    expect(computeStatusBar({ ...base, maxHp: 0 }, true)).toBeUndefined();
    expect(computeStatusBar({ ...base, dead: true }, true)).toBeUndefined();
  });

  it('renders garrison pip indicators on occupied TCs and rams even when full-HP and unselected', () => {
    const state = createGame(62);
    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    const villager = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
    tc.garrison = [villager];

    // Full HP, unselected, occupied TC -> shows garrison pip without cluttering HP bar
    const spec = computeStatusBar(tc, false, false, false)!;
    expect(spec.showGarrisonPip).toBe(true);
    expect(spec.showBar).toBe(false);
    expect(spec.garrisonCount).toBe(1);

    // Overlay renders and clears cleanly in Node
    const overlay = new StatusBarOverlay();
    overlay.update(state, 1, [], e => e.position, false);
    expect(overlay.activeCount()).toBe(1);
    overlay.clear();
    expect(overlay.activeCount()).toBe(0);
    overlay.dispose();
  });
});
