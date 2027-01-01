import { describe, expect, it } from 'vitest';
import { createGame } from '../sim/game';
import { FALLBACK_RULES, TICK_SECONDS } from '../sim/data';
import { playerFor } from '../sim/army-teams';
import {
  activeAgeAdvance,
  formatAgeBannerText,
  formatAgeBannerTooltip,
} from './age-indicator';

describe('AoE2:DE topbar live age-advance progress readout & next-age tooltip', () => {
  it('shows current age normally and clamps advancing progress strictly to [0..99]%', () => {
    const state = createGame(42, FALLBACK_RULES);
    expect(activeAgeAdvance(state, 1)).toBeUndefined();
    expect(formatAgeBannerText(state, 1)).toBe('Dark Age');

    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    const totalTicks = FALLBACK_RULES.technologies['feudal-age'].researchSeconds / TICK_SECONDS;

    // 64.9% complete -> floors to 64%
    tc.researching = { tech: 'feudal-age', remainingTicks: totalTicks * (1 - 0.649) };
    expect(activeAgeAdvance(state, 1)?.percent).toBe(64);
    expect(formatAgeBannerText(state, 1)).toBe('Advancing to Feudal Age (64%)');

    // Even at 0 remaining ticks before completion tick fires -> clamped to 99%, never premature 100%
    tc.researching = { tech: 'feudal-age', remainingTicks: 0 };
    expect(activeAgeAdvance(state, 1)?.percent).toBe(99);
    expect(formatAgeBannerText(state, 1)).toBe('Advancing to Feudal Age (99%)');

    // Non-age tech (Loom) does NOT trigger age-advance banner
    tc.researching = { tech: 'loom', remainingTicks: 50 };
    expect(activeAgeAdvance(state, 1)).toBeUndefined();
    expect(formatAgeBannerText(state, 1)).toBe('Dark Age');
  });

  it('never leaks enemy age-up progress into local player banner or tooltip', () => {
    const state = createGame(42, FALLBACK_RULES);
    const enemyTc = state.entities.find(e => e.owner === 2 && e.kind === 'town-center')!;
    enemyTc.researching = { tech: 'feudal-age', remainingTicks: 100 };

    expect(activeAgeAdvance(state, 1)).toBeUndefined();
    expect(formatAgeBannerText(state, 1)).toBe('Dark Age');
    expect(formatAgeBannerTooltip(state, 1)).not.toContain('Advancing');
  });

  it('formats next-age cost & requirement tooltip cleanly across ages up to Imperial', () => {
    const state = createGame(42, FALLBACK_RULES);
    const darkTip = formatAgeBannerTooltip(state, 1);
    expect(darkTip).toContain('Dark Age');
    expect(darkTip).toContain('Feudal Age');
    expect(darkTip).toContain('500 food');

    playerFor(state, 1).age = 3;
    expect(formatAgeBannerTooltip(state, 1)).toBe('Imperial Age (Maximum Age)');
  });
});
