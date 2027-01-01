import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createGame } from '../sim/game';
import { FALLBACK_RULES, TICK_SECONDS } from '../sim/data';
import { playerFor } from '../sim/army-teams';
import { widgetBox } from './layout';
import type { UiAssets } from './assets';
import type { GlyphArray, SDFFont } from './sdf-text';
import {
  activeAgeAdvance,
  AGE_BANNER_MARGIN_REFERENCE,
  AGE_BANNER_POINT_SIZE,
  fittedAgeBannerPointSize,
  formatAgeBannerText,
  formatAgeBannerTooltip,
  sdfAdvanceFor,
} from './age-indicator';

const UI_MANIFEST = 'public/imported/aoe2/ui/manifest.json';
const STYLE_CSS = 'src/view/style.css';
const imported: UiAssets | undefined = existsSync(UI_MANIFEST)
  ? JSON.parse(readFileSync(UI_MANIFEST, 'utf8')) as UiAssets
  : undefined;

/** Uniform-advance stand-in font: every glyph of the banner alphabet advances
 * `advance` units of the 64 px source em, so widths stay hand-checkable. */
function stubFont(advance: number): SDFFont {
  const glyphs: Record<string, GlyphArray> = {};
  for (const char of 'Advancing to Feudal Age (64%)Dark') {
    glyphs[String(char.codePointAt(0))] = [10, 10, 0, 0, 0, 0, 0, 0, 0, advance];
  }
  return { sourceSize: 64, pages: ['fonts/hud-msdf.png'], glyphs };
}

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

describe('advancing banner PointSize fitting inside the AgeBar (#440)', () => {
  it('keeps the widget PointSize 44 for plain age names and any missing fit input', () => {
    const font = stubFont(24);
    expect(AGE_BANNER_POINT_SIZE).toBe(44);
    // Plain age names fit the 378 px bar at 44 pt.
    expect(fittedAgeBannerPointSize('Dark Age', font, 378)).toBe(44);
    expect(fittedAgeBannerPointSize('Imperial Age', font, 378)).toBe(44);
    // A banner whose advance already fits keeps 44 too.
    expect(fittedAgeBannerPointSize('Advancing to Feudal Age (64%)', stubFont(4), 378)).toBe(44);
    // No distance font, no AgeBar geometry, or a missing glyph: never guess smaller.
    expect(fittedAgeBannerPointSize('Advancing to Feudal Age (64%)', undefined, 378)).toBe(44);
    expect(fittedAgeBannerPointSize('Advancing to Feudal Age (64%)', font, undefined)).toBe(44);
    const noDigits = stubFont(24);
    delete noDigits.glyphs[String('4'.codePointAt(0))];
    expect(fittedAgeBannerPointSize('Advancing to Feudal Age (64%)', noDigits, 378)).toBe(44);
  });

  it('shrinks long advancing banners to the largest whole PointSize that keeps 24 px clear at both ends', () => {
    const font = stubFont(24);
    // 'Advancing to Feudal Age (64%)' = 29 glyphs x 24 = 696 source-em px of advance.
    expect(sdfAdvanceFor('Advancing to Feudal Age (64%)', font)).toBe(696);
    const size = fittedAgeBannerPointSize('Advancing to Feudal Age (64%)', font, 378);
    expect(size).toBe(30); // floor((378 - 2*24) * 64 / 696)
    expect(696 * size / 64).toBeLessThanOrEqual(378 - 2 * AGE_BANNER_MARGIN_REFERENCE); // fits with the margins
    expect(696 * (size + 1) / 64).toBeGreaterThan(378 - 2 * AGE_BANNER_MARGIN_REFERENCE); // largest size that does
  });

  it.skipIf(!imported)('fits every real advancing banner inside the shipped 378 px AgeBar with >= 24 px margins', () => {
    const bar = widgetBox(imported!.layouts.resourcepanel, 'Background', 'AgeBar')!;
    expect(bar.width).toBe(378);
    const font = imported!.sdfFont!;
    for (const ageName of ['Feudal Age', 'Castle Age', 'Imperial Age']) {
      for (const percent of [0, 14, 63, 99]) {
        const text = `Advancing to ${ageName} (${percent}%)`;
        const size = fittedAgeBannerPointSize(text, font, bar.width);
        expect(size).toBeGreaterThan(0);
        expect(size).toBeLessThan(AGE_BANNER_POINT_SIZE);
        // The fitted advance width stays inside the bar minus both margins.
        const advance = sdfAdvanceFor(text, font)!;
        expect(advance * size / font.sourceSize).toBeLessThanOrEqual(bar.width - 2 * AGE_BANNER_MARGIN_REFERENCE);
      }
    }
    // The longest banner a match can show is the smallest fit.
    expect(fittedAgeBannerPointSize('Advancing to Imperial Age (99%)', font, bar.width)).toBe(27);
    // Plain names keep the widget's own PointSize.
    expect(fittedAgeBannerPointSize('Imperial Age', font, bar.width)).toBe(AGE_BANNER_POINT_SIZE);
  });

  it('shrinks and centers the CSS fallback face while .age-advancing is set (#440)', () => {
    const css = readFileSync(STYLE_CSS, 'utf8');
    const rule = css.match(/#resource-panel\.placed\s+\.age-bar\.age-advancing\s+\.age-text\s*\{([^}]*)\}/);
    expect(rule).not.toBeNull();
    expect(rule![1]).toContain('align-items: center');
    const pointSize = Number(/font-size:\s*calc\((\d+(?:\.\d+)?)px \* var\(--text-scale\)\)/.exec(rule![1])![1]);
    // Fitted for the longest banner (the SDF fit gives 27 pt) and still readable.
    expect(pointSize).toBeGreaterThanOrEqual(20);
    expect(pointSize).toBeLessThan(AGE_BANNER_POINT_SIZE);
  });
});
