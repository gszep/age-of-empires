import { describe, expect, it } from 'vitest';
import {
  DE_INGAME_COORDS_1920x1200,
  DE_MENU_COORDS_1920x1200,
  EXPECTED_BYTES,
  scaleCoord,
  tileDeltaToScreen,
} from './x11_menu_driver.mjs';
import { EXPECTED_TOTAL_BYTES as ARABIA_BYTES } from './validate_arabia.mjs';
import { EXPECTED_TOTAL_BYTES as CANARY_BYTES } from './validate_canary.mjs';
import { EXPECTED_TOTAL_BYTES as COLLISION_BYTES } from './validate_collision.mjs';
import { EXPECTED_TOTAL_BYTES as COMBAT_BYTES } from './validate_combat_272.mjs';
import { EXPECTED_TOTAL_BYTES as GATHER_BYTES } from './validate_gather.mjs';

describe('x11_menu_driver pure helpers', () => {
  it('matches each validator EXPECTED_TOTAL_BYTES contract exactly', () => {
    expect(EXPECTED_BYTES).toEqual({
      OEL349ArabiaProbe: ARABIA_BYTES,
      OEL272Combat: COMBAT_BYTES,
      OEL349GatherProbe: GATHER_BYTES,
      OEL349Probe: CANARY_BYTES,
      OEL439CollisionProbe: COLLISION_BYTES,
    });
  });

  it('projects AoE2:DE XS world tile deltas with +x up-right and +y down-right inside viewport bounds', () => {
    const geom = { width: 1920, height: 1200 };
    expect(tileDeltaToScreen(0, 0, geom)).toEqual(DE_INGAME_COORDS_1920x1200.tcCenter);
    const plusX = tileDeltaToScreen(2, 0, geom);
    expect(plusX[0]).toBeGreaterThan(960);
    expect(plusX[1]).toBeLessThan(560);
    const plusY = tileDeltaToScreen(0, 2, geom);
    expect(plusY[0]).toBeGreaterThan(960);
    expect(plusY[1]).toBeGreaterThan(560);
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
