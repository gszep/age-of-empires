/**
 * Layout regressions for the two defects the live 1280x720 QA pass caught in
 * the #437 selection panel (#437 follow-up):
 *
 * 1. The Market's below-progress detail row must end inside the parchment —
 *    at the owner label's right margin, never at the Clipped edge, which runs
 *    on across the panel art's dark border bezel — with zero vertical overlap
 *    against the Progress bar or the first queue row.
 * 2. The Town Center's `2400/2400` (and the Castle/Wonder `4800/4800`) must
 *    clear both the carved left border and the stat column that stacks down
 *    from the ObjectStats anchor.
 *
 * Britons and Incas share the one shipped `commandpanel` widgetui layout —
 * the HUD swaps crest/emblem art per civilisation, not widget geometry — so
 * the pinned fixture below (the shipped numbers, the same ones
 * selection-panel.test.ts and market-panel.test.ts pin) states the
 * constraint for both civilisations' HUDs, and the owned block cross-checks
 * the fixture against the real imported manifest when the depot content is
 * present. Everything is in reference pixels, so a fit here holds at every
 * `--ui-scale` (1280x720, 1440x900, 1920x1080 scale the panel uniformly).
 */
import { existsSync, readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { UiAssets, UiLayout } from './assets';
import { detailBoxBelowProgress, Hud, multiSelectionGridBox, type SelectionInfo } from './hud';
import { widgetBox } from './layout';
import './style.css';

/** The shipped `commandpanel` widgetui geometry under `BackgroundRight`. */
const SHIPPED_COMMAND_PANEL: UiLayout = {
  viewPort: { xorigin: 0, yorigin: 0, width: 2404, height: 413 },
  widgets: [
    {
      Name: 'BackgroundRight',
      ViewPort: { alignment: 'TopRight', xorigin: 0, yorigin: 0, width: 1888, height: 413 },
      ChildWidgets: [
        {
          Name: 'Clipped',
          ViewPort: { alignment: 'TopLeft', xorigin: 10, yorigin: 70, width: 1300, height: 400 },
          ChildWidgets: [
            { Name: 'ObjectName', ViewPort: { alignment: 'CentreLeft', xorigin: 58, yorigin: 44, width: 500, height: 42 } },
            { Name: 'ObjectImage', ViewPort: { alignment: 'TopLeft', xorigin: 60, yorigin: 60, width: 120, height: 120 } },
            { Name: 'HPProgress', ViewPort: { alignment: 'TopLeft', xorigin: 62, yorigin: 184, width: 116, height: 10 } },
            { Name: 'ObjectHealth', ViewPort: { alignment: 'CentreLeft', xorigin: 55, yorigin: 225, width: 200, height: 40 } },
            { Name: 'ObjectOwnerNameCulture', ViewPort: { alignment: 'CentreLeft', xorigin: 380, yorigin: 44, width: 800, height: 40 } },
            { Name: 'ObjectOwnerStance', ViewPort: { alignment: 'CentreLeft', xorigin: 780, yorigin: 80, width: 400, height: 40 } },
            { Name: 'ObjectStats', Anchor: { xorigin: 190, yorigin: 60 } },
            { Name: 'StatusLabel', ViewPort: { alignment: 'TopLeft', xorigin: 480, yorigin: 60, width: 480, height: 128 } },
            { Name: 'Progress', ViewPort: { alignment: 'TopLeft', xorigin: 400, yorigin: 135, width: 280, height: 20 } },
            { Name: 'QueueButtons', Anchor: { xorigin: 0, yorigin: 0 } },
          ],
        },
      ],
    },
  ],
};

const ownedManifestPaths = [
  'public/imported/aoe2/ui/manifest.json',
  '/home/gszep/Documents/repos/age-of-empires/public/imported/aoe2/ui/manifest.json',
];
const ownedManifestPath = ownedManifestPaths.find(p => existsSync(p));

/** Font widths in em, measured from the shipped faces' own `hmtx` advances
 * (Georgia bold letters, Palatino Linotype digits, Georgia bold '/'), plus
 * the wider all-Georgia-bold regime a failed font load falls back to — the
 * regime the 1280x720 QA session measured `2400/2400` touching the stat
 * icon in. Text draws at `--text-scale` = 0.7 x `--ui-scale`, so a string's
 * width in panel reference px is em x font-px x 0.7. */
const HP_EM = { imported: 4.472, fallback: 5.928 } as const;
const DETAIL_EM = { imported: 24.98, fallback: 27.5 } as const;
/** The exact rates line the QA pass saw clipped onto the bezel. */
const MARKET_RATES = 'Buy/Sell: Food 130/70 · Wood 130/70 · Stone 169/91';

function boxesOf(layout: UiLayout) {
  return {
    clip: widgetBox(layout, 'BackgroundRight', 'Clipped')!,
    image: widgetBox(layout, 'BackgroundRight', 'ObjectImage')!,
    progress: widgetBox(layout, 'BackgroundRight', 'Progress')!,
    status: widgetBox(layout, 'BackgroundRight', 'StatusLabel')!,
    owner: widgetBox(layout, 'BackgroundRight', 'ObjectOwnerNameCulture')!,
    stance: widgetBox(layout, 'BackgroundRight', 'ObjectOwnerStance')!,
    stats: widgetBox(layout, 'BackgroundRight', 'ObjectStats')!,
    health: widgetBox(layout, 'BackgroundRight', 'ObjectHealth')!,
  };
}

/** Both civilisations' HUDs: the same shipped geometry, stated twice so a
 * future per-civ layout fork cannot silently keep one of them broken. */
const HUD_LAYOUTS = [
  ['Britons (westeurope HUD)', SHIPPED_COMMAND_PANEL],
  ['Incas (meso HUD: same shipped commandpanel geometry; art, not widgets, swaps)', SHIPPED_COMMAND_PANEL],
] as const;

describe('below-progress detail row stays inside the parchment (#437 QA follow-up)', () => {
  it.each(HUD_LAYOUTS)('bounds the row at the owner margin, clear of the bezel and of every band above it — %s', (_civ, layout) => {
    const { clip, progress, status, owner, stance } = boxesOf(layout);
    const below = detailBoxBelowProgress(clip, progress, owner)!;

    // Right edge: strictly inside the parchment, at the owner label's own
    // right margin — never the Clipped edge, which crosses the dark bezel.
    expect(below.left + below.width).toBe(owner.left + owner.width);
    expect(below.left + below.width).toBeLessThan(clip.left + clip.width);
    // Left edge: the Progress bar's own left edge, where the row starts.
    expect(below.left).toBe(progress.left);
    // Zero vertical overlap: below the Progress bar's band, below the first
    // queue row (the DE capture's 70 reference px pitch, 4 px under the
    // bar), and below the StatusLabel band entirely.
    expect(below.top).toBeGreaterThanOrEqual(progress.top + progress.height);
    expect(below.top).toBeGreaterThanOrEqual(progress.top + progress.height + 4 + 70);
    expect(below.top).toBeGreaterThanOrEqual(status.top + status.height);
    // Still the reason the row exists: wider than the stance box the long
    // rates line used to overflow leftward out of.
    expect(below.width).toBeGreaterThan(stance.width);
    // And the whole QA line fits inside the bounded row in both font
    // regimes (em x 34 px x 0.7 text-scale, in reference px).
    for (const em of [DETAIL_EM.imported, DETAIL_EM.fallback]) {
      expect(em * 34 * 0.7).toBeLessThanOrEqual(below.width);
    }
  });

  it.each(HUD_LAYOUTS)('keeps the old bounds only where no owner geometry exists — %s', (_civ, layout) => {
    const { clip, progress, owner } = boxesOf(layout);
    expect(detailBoxBelowProgress(undefined, progress, owner)).toBeUndefined();
    expect(detailBoxBelowProgress(clip, undefined, owner)).toBeUndefined();
    // No owner widget data: the Clipped edge is the only bound left.
    expect(detailBoxBelowProgress(clip, progress, undefined))
      .toMatchObject({ width: clip.left + clip.width - progress.left });
    // Degenerate owner box (right edge left of the row): falls back to the
    // Clipped edge rather than folding the row away.
    expect(detailBoxBelowProgress(clip, progress, { left: 0, top: 0, width: 1, height: 1 }))
      .toMatchObject({ width: clip.left + clip.width - progress.left });
  });

  it('renders the row left-aligned from the Progress edge, bounded at the owner margin', () => {
    vi.stubGlobal('document', { createElement: (tag: string) => new StubElement(tag) });
    const { hud, selectionContent } = mountPlacedSelectionHud();
    const info: SelectionInfo = {
      name: 'Market',
      ownerLabel: 'Ysgramor (Britons)',
      ownerColor: '#3b64ff',
      hp: 1800,
      maxHp: 1800,
      details: [MARKET_RATES],
      progress: { label: 'Creating 63%', name: 'Trade Cart', fraction: 0.63 },
    };
    hud.setSelection(info);
    const html = selectionContent.innerHTML;
    // The placed box: from Progress's left edge (410) to the owner label's
    // right margin (1190) — 780 reference px, not the Clipped 900 that ran
    // 30-40 CSS px onto the dark bezel at 1280x720.
    expect(html).toContain(
      'left:calc(410px * var(--ui-scale));top:calc(301px * var(--ui-scale));'
      + 'width:calc(780px * var(--ui-scale));height:calc(40px * var(--ui-scale));'
      + '"><div class="object-detail below-progress">',
    );
    // The whole rates line renders — nothing truncated away to fit.
    expect(html).toContain(`<div class="object-detail below-progress">${MARKET_RATES}</div>`);
    // The row left-aligns from its box's left edge; the stance row (the
    // reference's own placement, CentreRight-anchored) keeps right alignment.
    const css = readFileSync('src/view/style.css', 'utf8');
    const detail = /#selection-panel\.placed\s+\.object-detail\s*\{([^}]*)\}/.exec(css)![1];
    const belowRule = /#selection-panel\.placed\s+\.object-detail\.below-progress\s*\{([^}]*)\}/.exec(css)![1];
    expect(detail).toContain('justify-content: flex-end');
    expect(detail).toContain('text-align: right');
    expect(belowRule).toContain('justify-content: flex-start');
    expect(belowRule).toContain('text-align: left');
  });

  it('keeps the idle Market detail in the stance row, whose right edge is already inside the parchment', () => {
    vi.stubGlobal('document', { createElement: (tag: string) => new StubElement(tag) });
    const { hud, selectionContent } = mountPlacedSelectionHud();
    hud.setSelection({
      name: 'Market',
      ownerLabel: 'Ysgramor (Britons)',
      ownerColor: '#3b64ff',
      hp: 1800,
      maxHp: 1800,
      details: [MARKET_RATES],
    });
    const html = selectionContent.innerHTML;
    expect(html).not.toContain('below-progress');
    expect(html).toContain('left:calc(790px * var(--ui-scale))');
  });

  it.skipIf(!ownedManifestPath)('states the same bounds from the real imported commandpanel layout', () => {
    const layout = (JSON.parse(readFileSync(ownedManifestPath!, 'utf8')) as { layouts: Record<string, UiLayout> })
      .layouts.commandpanel;
    const { clip, progress, owner, stance, stats, health } = boxesOf(layout);
    // The shipped numbers the fixture pins, re-read from the manifest.
    expect(clip).toEqual({ left: 10, top: 70, width: 1300, height: 400 });
    expect(progress).toEqual({ left: 410, top: 205, width: 280, height: 20 });
    expect(owner).toEqual({ left: 390, top: 94, width: 800, height: 40 });
    expect(stance).toEqual({ left: 790, top: 130, width: 400, height: 40 });
    expect(stats).toEqual({ left: 200, top: 130, width: 0, height: 0 });
    expect(health).toEqual({ left: 65, top: 275, width: 200, height: 40 });
    // And the owner-bounded row derived from them.
    const below = detailBoxBelowProgress(clip, progress, owner)!;
    expect(below.left + below.width).toBe(1190);
    expect(below.top).toBe(301);
  });
});

describe('Town Center HP number clears the carved border and the stat column (#437 QA follow-up)', () => {
  /** Parse `prop: value` out of one style.css rule body. */
  const cssRule = (selector: RegExp): string => {
    const css = readFileSync('src/view/style.css', 'utf8');
    const rule = css.match(selector);
    expect(rule, `style.css rule ${selector} not found`).not.toBeNull();
    return rule![1];
  };
  /** Parse one `prop: <n>` or `prop: calc(<n>px …)` value out of a rule body. */
  const pxOf = (body: string, prop: string): number => {
    const match = new RegExp(`${prop}:\\s*(?:calc\\()?(\\d+(?:\\.\\d+)?)(?:px)?`).exec(body);
    expect(match, `${prop} not found in rule body: ${body}`).not.toBeNull();
    return Number(match![1]);
  };

  it.each(HUD_LAYOUTS)('keeps 2400/2400 and 4800/4800 clear of the bezel and the 4th stat icon — %s', (_civ, layout) => {
    const { stats, health } = boxesOf(layout);
    // The panel art's carved left border ends at x≈33 at the HP band
    // (measured from single-selection-panel.png); ObjectHealth's box starts
    // 65 in, already ~32 px inside the parchment.
    const CARVED_LEFT_BORDER_X = 33;
    const hpRule = cssRule(/#selection-panel\.placed\s+\.object-hp\s*\{([^}]*)\}/);
    const padding = pxOf(hpRule, 'padding-left');
    const font = pxOf(hpRule, 'font-size');
    expect(padding).toBe(4);
    expect(font).toBe(28);
    // Text draws at --text-scale = 0.7 x --ui-scale (style.css's own #hud rule).
    const textScale = Number(/--text-scale:\s*calc\(var\(--ui-scale\)\s*\*\s*([\d.]+)\)/
      .exec(readFileSync('src/view/style.css', 'utf8'))![1]);

    // The stat rows stack down from the ObjectStats anchor; the 4th row's
    // icon sits at the anchor's own x, and shares the HP number's band.
    const statRule = cssRule(/#selection-panel\.placed\s+\.stat\s*\{([^}]*)\}/);
    const statHeight = pxOf(statRule, 'height');
    const iconRule = cssRule(/#selection-panel\.placed\s+\.stat-icon\s*\{([^}]*)\}/);
    const iconLeft = pxOf(iconRule, 'left');
    const iconX = stats.left + iconLeft;
    const fourthRowTop = stats.top + 3 * statHeight;
    expect(fourthRowTop).toBeLessThan(health.top + health.height); // the bands do share pixels…
    expect(iconX).toBe(200);

    // …so the clearance is horizontal, and it holds in both font regimes.
    const start = health.left + padding;
    for (const [regime, em] of [['imported faces', HP_EM.imported], ['serif fallback', HP_EM.fallback]] as const) {
      const end = start + em * font * textScale;
      expect(end, `${regime}: 4800/4800 ends at ${end}`).toBeLessThanOrEqual(iconX - 12);
    }
    // The number keeps ~32 px of clearance from the carved border too.
    expect(start - CARVED_LEFT_BORDER_X).toBeGreaterThanOrEqual(28);
    // With the imported faces (the shipped @font-face pair) the gap is generous.
    expect(start + HP_EM.imported * font * textScale).toBeLessThanOrEqual(iconX - 40);
  });
});

describe('multi-selection portrait grid & total count badge stay strictly inside the parchment (#448)', () => {
  const cssRule = (selector: RegExp): string => {
    const css = readFileSync('src/view/style.css', 'utf8');
    const rule = css.match(selector);
    expect(rule, `style.css rule ${selector} not found`).not.toBeNull();
    return rule![1];
  };
  const pxOf = (body: string, prop: string): number => {
    const match = new RegExp(`${prop}:\\s*(?:calc\\()?(\\d+(?:\\.\\d+)?)(?:px)?`).exec(body);
    expect(match, `${prop} not found in rule body: ${body}`).not.toBeNull();
    return Number(match![1]);
  };

  /** Measured inner parchment edges of the shipped 1368x413 selection-panel PNGs. */
  const PANEL_BEZELS = [
    ['Britons (WEST iron bezel)', SHIPPED_COMMAND_PANEL, { rightBezel: 1221, rightTrim: 1190, bottomBezel: 377 }],
    ['Incas (ANDE stone bezel & woven trim)', SHIPPED_COMMAND_PANEL, { rightBezel: 1203, rightTrim: 1180, bottomBezel: 375 }],
  ] as const;

  it.each(PANEL_BEZELS)(
    'keeps every portrait column and row clear of right/bottom bezels at 1280x720 and 1920x1080 — %s',
    (_civ, layout, bezels) => {
      const { clip, image, owner } = boxesOf(layout);
      const grid = multiSelectionGridBox(clip, image, owner, layout.viewPort!.height)!;

      // Grid box right edge matches ObjectOwnerNameCulture's parchment margin (1190), never Clipped (1310).
      expect(grid.left + grid.width).toBe(owner.left + owner.width);
      expect(grid.left + grid.width).toBeLessThan(bezels.rightBezel);
      expect(grid.top + grid.height).toBeLessThan(bezels.bottomBezel);

      const gridCss = cssRule(/#selection-panel\.placed\s+\.selection-grid\s*\{([^}]*)\}/);
      const memberCss = cssRule(/#selection-panel\.placed\s+\.selection-member\s*\{([^}]*)\}/);
      const gap = pxOf(gridCss, 'gap');
      const tileW = pxOf(memberCss, 'width');
      const tileH = pxOf(memberCss, 'height');
      expect(tileW).toBe(tileH);

      // Compute exact column count and rightmost portrait edge inside grid.width.
      const cols = Math.floor((grid.width + gap) / (tileW + gap));
      expect(cols).toBeGreaterThanOrEqual(10);
      const rightmostX = grid.left + cols * tileW + (cols - 1) * gap;
      expect(rightmostX).toBeLessThanOrEqual(bezels.rightTrim);
      expect(rightmostX).toBeLessThan(bezels.rightBezel);

      // Compute exact visible rows inside grid.height (3 full rows clear of bottom bezel).
      const rows = Math.floor((grid.height + gap) / (tileH + gap));
      expect(rows).toBeGreaterThanOrEqual(3);
      const bottommostY = grid.top + rows * tileH + (rows - 1) * gap;
      expect(bottommostY).toBeLessThan(bezels.bottomBezel);

      // Tile dimensions remain exact integer CSS pixels at both 1280x720 and 1920x1080.
      for (const [vw, vh] of [[1280, 720], [1920, 1080]] as const) {
        const uiScale = Math.max(0.24, Math.min(vh / 2160, vw / 3840));
        expect(Number.isInteger(Math.round(tileW * uiScale * 1000) / 1000)).toBe(true);
        expect(rightmostX * uiScale).toBeLessThan(bezels.rightBezel * uiScale);
      }
    },
  );

  it('places the total count badge top-left with control-group badge moved off top-left on portrait #0 (#448)', () => {
    const countCss = cssRule(/(?:^|\n)\.selection-count\s*\{([^}]*)\}/);
    expect(countCss).toContain('top: 1px');
    expect(countCss).toContain('left: 1px');
    expect(countCss).toContain('pointer-events: none');
    const placedCountCss = cssRule(/#selection-panel\.placed\s+\.selection-count\s*\{([^}]*)\}/);
    expect(placedCountCss).toContain('top: 1px');
    expect(placedCountCss).toContain('left: 1px');
    const firstCgCss = cssRule(/\.selection-member-first\s*>\s*\.control-group-badge\s*\{([^}]*)\}/);
    expect(firstCgCss).toContain('top: auto');
    expect(firstCgCss).toContain('left: auto');
    expect(firstCgCss).toContain('right: 1px');
    expect(firstCgCss).toContain('bottom: 5px');
  });

  it.skipIf(!ownedManifestPath)('matches the real imported commandpanel manifest for multiSelectionGridBox (#448)', () => {
    const layout = (JSON.parse(readFileSync(ownedManifestPath!, 'utf8')) as { layouts: Record<string, UiLayout> })
      .layouts.commandpanel;
    const { clip, image, owner } = boxesOf(layout);
    const grid = multiSelectionGridBox(clip, image, owner, layout.viewPort?.height);
    expect(grid).toEqual({ left: 70, top: 130, width: 1120, height: 243 });
  });
});

/** Minimal DOM stub for the placed `setSelection` path (the same shape
 * selection-panel.test.ts uses): innerHTML assignments and id/class
 * lookups only. */
class StubElement extends EventTarget {
  id = '';
  className = '';
  innerHTML = '';
  hidden = false;
  style: Record<string, string> = {};
  dataset: Record<string, string | undefined> = {};
  attributes: Record<string, string> = {};
  children: StubElement[] = [];

  classList = {
    add: (...names: string[]) => {
      const set = new Set(this.className.split(/\s+/).filter(Boolean));
      for (const name of names) set.add(name);
      this.className = [...set].join(' ');
    },
    toggle: (name: string, force?: boolean) => {
      const set = new Set(this.className.split(/\s+/).filter(Boolean));
      const next = force ?? !set.has(name);
      if (next) set.add(name); else set.delete(name);
      this.className = [...set].join(' ');
      return next;
    },
  };

  constructor(readonly tagName: string) { super(); }

  append(...nodes: StubElement[]): void { this.children.push(...nodes); }
  appendChild(node: StubElement): StubElement { this.children.push(node); return node; }
  replaceChildren(...nodes: StubElement[]): void { this.children = [...nodes]; }
  setAttribute(name: string, value: string): void { this.attributes[name] = value; }
  querySelector(selector: string): StubElement | null {
    for (const child of this.children) {
      if ((selector.startsWith('#') && child.id === selector.slice(1))
        || (selector.startsWith('.') && child.className.split(/\s+/).includes(selector.slice(1)))) {
        return child;
      }
      const nested = child.querySelector(selector);
      if (nested) return nested;
    }
    return null;
  }
  querySelectorAll(): StubElement[] { return []; }
}

function mountPlacedSelectionHud() {
  const root = new StubElement('div');
  root.id = 'hud';
  const panel = new StubElement('div');
  panel.id = 'selection-panel';
  const selectionContent = new StubElement('div');
  selectionContent.id = 'selection-content';
  const trainingActive = new StubElement('div');
  trainingActive.id = 'training-active';
  const trainingQueue = new StubElement('div');
  trainingQueue.id = 'training-queue';
  panel.append(selectionContent, trainingActive, trainingQueue);
  root.append(panel);

  const ui = {
    base: '/imported/aoe2/ui/',
    materials: {},
    icons: { Buildings: {}, Units: {}, Techs: {} },
    layouts: { commandpanel: SHIPPED_COMMAND_PANEL },
  } as unknown as UiAssets;

  const hud = Object.create(Hud.prototype) as Hud;
  Object.assign(hud as unknown as Record<string, unknown>, {
    root,
    ui,
    selectionPanel: selectionContent,
    lastSelectionIdentity: '',
    lastQueueSignature: '',
    commandTooltip: { hide: () => {} },
    callbacks: { onCancelTraining: () => {} },
  });
  return { hud, selectionContent };
}

afterEach(() => vi.unstubAllGlobals());
