import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { idleBadgeBox, minimapDiamondBox } from './hud';
import { widgetBox } from './layout';
import type { UiAssets, UiLayout } from './assets';

const UI_MANIFEST = 'public/imported/aoe2/ui/manifest.json';
const STYLE_CSS = 'src/view/style.css';
const imported: UiAssets | undefined = existsSync(UI_MANIFEST)
  ? JSON.parse(readFileSync(UI_MANIFEST, 'utf8')) as UiAssets
  : undefined;

describe('widget geometry', () => {
  it('measures a TopLeft child from its parent corner', () => {
    const layout: UiLayout = {
      viewPort: { xorigin: 0, yorigin: 0, width: 100, height: 100 },
      widgets: [{
        Name: 'Panel', ViewPort: { xorigin: 10, yorigin: 0, width: 80, height: 60, alignment: 'TopLeft' },
        ChildWidgets: [{ Name: 'Child', ViewPort: { xorigin: 5, yorigin: 7, width: 20, height: 20, alignment: 'TopLeft' } }],
      }],
    };
    // Relative to Panel, not to the collection: Panel's own offset of 10 is
    // dropped, because Panel is what our own element draws.
    expect(widgetBox(layout, 'Panel', 'Child')).toEqual({ left: 5, top: 7, width: 20, height: 20 });
  });

  it('reads a CentreCentre origin as the middle of the child', () => {
    const layout: UiLayout = {
      viewPort: { xorigin: 0, yorigin: 0, width: 100, height: 100 },
      widgets: [{
        Name: 'Panel', ViewPort: { xorigin: 0, yorigin: 0, width: 100, height: 50, alignment: 'TopLeft' },
        ChildWidgets: [{ Name: 'Child', ViewPort: { xorigin: 50, yorigin: 25, width: 40, height: 10, alignment: 'CentreCentre' } }],
      }],
    };
    expect(widgetBox(layout, 'Panel', 'Child')).toEqual({ left: 30, top: 20, width: 40, height: 10 });
  });

  it('carries an anchor down to the children hanging off it', () => {
    const layout: UiLayout = {
      viewPort: { xorigin: 0, yorigin: 0, width: 100, height: 100 },
      widgets: [{
        Name: 'Panel', ViewPort: { xorigin: 0, yorigin: 0, width: 100, height: 100, alignment: 'TopLeft' },
        ChildWidgets: [{
          Name: 'Group', Type: 'Anchor', Anchor: { xorigin: 45, yorigin: 90 },
          ChildWidgets: [{ Name: 'First', ViewPort: { xorigin: 0, yorigin: 0, width: 80, height: 80, alignment: 'TopLeft' } }],
        }],
      }],
    };
    expect(widgetBox(layout, 'Panel', 'Group')).toEqual({ left: 45, top: 90, width: 0, height: 0 });
    expect(widgetBox(layout, 'Panel', 'First')).toEqual({ left: 45, top: 90, width: 80, height: 80 });
  });

  it('says nothing about a widget or a layout it does not have', () => {
    expect(widgetBox(undefined, 'Panel', 'Child')).toBeUndefined();
    const layout: UiLayout = {
      viewPort: { xorigin: 0, yorigin: 0, width: 10, height: 10 },
      widgets: [{ Name: 'Panel', ViewPort: { xorigin: 0, yorigin: 0, width: 10, height: 10 } }],
    };
    expect(widgetBox(layout, 'Panel', 'Missing')).toBeUndefined();
    expect(widgetBox(layout, 'Absent', 'Panel')).toBeUndefined();
  });

  // The numbers these assert are the reason the issue existed: the hand-tuned
  // CSS had the minimap at left 70 against the data's 112, and the command
  // grid at top 36 against its 90.
  it.skipIf(!imported)('places the minimap where the shipped map panel puts it', () => {
    expect(widgetBox(imported!.layouts.mappanel, 'Background', 'MapView'))
      .toEqual({ left: 112, top: 16, width: 720, height: 400 });
  });

  it.skipIf(!imported)('places the command grid where the shipped command panel puts it', () => {
    const grid = widgetBox(imported!.layouts.commandpanel, 'BackgroundLeft', 'Buttons');
    expect(grid).toEqual({ left: 45, top: 90, width: 0, height: 0 });
    // Five columns of 80 on a 94 stride: the gap between buttons is 14.
    const first = widgetBox(imported!.layouts.commandpanel, 'BackgroundLeft', 'Button11')!;
    const second = widgetBox(imported!.layouts.commandpanel, 'BackgroundLeft', 'Button21')!;
    expect(first).toEqual({ left: 45, top: 90, width: 80, height: 80 });
    expect(second.left - first.left - first.width).toBe(14);
  });

  it('centers .idle-count in style.css instead of inheriting bottom-right worker rim alignment (#412)', () => {
    const css = readFileSync(STYLE_CSS, 'utf8');
    const rule = css.match(/#resource-panel\.placed\s+\.idle-count\s*\{([^}]*)\}/);
    expect(rule).not.toBeNull();
    expect(rule![1]).toContain('align-items: center');
    expect(rule![1]).toContain('justify-content: center');
  });

  it.skipIf(!imported)('centers the idle villager badge box inside the shipped Idle icon circle (#412)', () => {
    const resources = imported!.layouts.resourcepanel;
    const idle = widgetBox(resources, 'Background', 'Idle')!;
    const badge = idleBadgeBox(idle, widgetBox(resources, 'Background', 'IdleWorkers'))!;
    expect(idle).toEqual({ left: 1045, top: 22, width: 70, height: 70 });
    expect(badge).toEqual({ left: 1084.5, top: 59, width: 24, height: 24 });
  });

  it('keeps topbar strip 52px, centered worker digits, and age-shield above age-bar in style.css', () => {
    const css = readFileSync(STYLE_CSS, 'utf8');
    const topbar = css.match(/#topbar-strip\s*\{([^}]*)\}/);
    expect(topbar).not.toBeNull();
    expect(topbar![1]).toContain('height: calc(52px * var(--ui-scale))');

    const workers = css.match(/#resource-panel\.placed\s+\.workers\s*\{([^}]*)\}/);
    expect(workers).not.toBeNull();
    expect(workers![1]).toContain('align-items: center');
    expect(workers![1]).toContain('padding-right: calc(3px * var(--ui-scale))');

    const shield = css.match(/#resource-panel\.placed\s+\.age-shield\s*\{([^}]*)\}/);
    const bar = css.match(/#resource-panel\.placed\s+\.age-bar\s*\{([^}]*)\}/);
    expect(shield![1]).toContain('z-index: 2');
    expect(bar![1]).toContain('z-index: 1');
  });

  it.skipIf(!imported)('matches blanktoppanel height 52 vs blankbottompanel 73 and insets minimapDiamondBox inside MapView', () => {
    expect(imported!.layouts.blanktoppanel?.viewPort?.height).toBe(52);
    expect(imported!.layouts.blankbottompanel?.viewPort?.height).toBe(73);
    const mapView = widgetBox(imported!.layouts.mappanel, 'Background', 'MapView')!;
    expect(minimapDiamondBox(mapView)).toEqual({ left: 134.5, top: 36, width: 690, height: 372 });
  });
});
