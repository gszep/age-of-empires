import { describe, expect, it } from 'vitest';
import {
  DE_MENU_COORDS_1920x1200,
  EXPECTED_BYTES,
  scaleCoord,
} from './x11_menu_driver.mjs';
import { EXPECTED_TOTAL_BYTES as ARABIA_BYTES } from './validate_arabia.mjs';
import { EXPECTED_TOTAL_BYTES as CANARY_BYTES } from './validate_canary.mjs';
import { EXPECTED_TOTAL_BYTES as COMBAT_BYTES } from './validate_combat_272.mjs';
import { EXPECTED_TOTAL_BYTES as GATHER_BYTES } from './validate_gather.mjs';

describe('x11_menu_driver pure helpers', () => {
  it('matches each validator EXPECTED_TOTAL_BYTES contract exactly', () => {
    expect(EXPECTED_BYTES).toEqual({
      OEL349ArabiaProbe: ARABIA_BYTES,
      OEL272Combat: COMBAT_BYTES,
      OEL349GatherProbe: GATHER_BYTES,
      OEL349Probe: CANARY_BYTES,
    });
  });

  it('scales 1920x1200 menu anchor coordinates proportionally across resolutions', () => {
    expect(scaleCoord([960, 600], 1920, 1200)).toEqual([960, 600]);
    expect(scaleCoord([960, 600], 3840, 2400)).toEqual([1920, 1200]);
    expect(scaleCoord([368, 400], 1280, 720)).toEqual([245, 240]);
  });

  it('keeps all 1920x1200 menu anchor coordinates inside display bounds', () => {
    for (const [key, [x, y]] of Object.entries(DE_MENU_COORDS_1920x1200)) {
      expect(x, `${key}.x`).toBeGreaterThan(0);
      expect(x, `${key}.x`).toBeLessThan(1920);
      expect(y, `${key}.y`).toBeGreaterThan(0);
      expect(y, `${key}.y`).toBeLessThan(1200);
    }
  });
});
