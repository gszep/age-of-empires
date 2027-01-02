import { describe, expect, it } from 'vitest';
import {
  DE_INGAME_COORDS_1920x1200,
  DE_MENU_COORDS_1920x1200,
  EXPECTED_BYTES,
  parseArgs,
  scaleCoord,
  tileDeltaToScreen,
} from './x11_menu_driver.mjs';
import { EXPECTED_TOTAL_BYTES as ARABIA_BYTES } from './validate_arabia.mjs';
import { EXPECTED_TOTAL_BYTES as CANARY_BYTES } from './validate_canary.mjs';
import { EXPECTED_TOTAL_BYTES as COLLISION_BYTES } from './validate_collision.mjs';
import { EXPECTED_TOTAL_BYTES as COMBAT_BYTES } from './validate_combat_272.mjs';
import { EXPECTED_TOTAL_BYTES as GATHER_BYTES } from './validate_gather.mjs';
import { EXPECTED_TOTAL_BYTES as INCA_BYTES } from './validate_inca.mjs';
import { EXPECTED_TOTAL_BYTES as RANGED_BYTES } from './validate_ranged.mjs';

describe('x11_menu_driver pure helpers', () => {
  it('matches each validator EXPECTED_TOTAL_BYTES contract exactly', () => {
    expect(EXPECTED_BYTES).toEqual({
      OEL349ArabiaProbe: ARABIA_BYTES,
      OEL272Combat: COMBAT_BYTES,
      OEL349GatherProbe: GATHER_BYTES,
      OEL349Probe: CANARY_BYTES,
      OEL439CollisionProbe: COLLISION_BYTES,
      OEL322IncaProbe: INCA_BYTES,
      OEL272Ranged: RANGED_BYTES,
    });
    expect(EXPECTED_BYTES.OEL322IncaProbe).toBe(8308);
    expect(EXPECTED_BYTES.OEL272Ranged).toBe(10004);
  });

  it('parses --p1-civ and resolves Suite 5 (inca) & Suite 6 (ranged) expectedBytes cleanly', () => {
    const incaOpts = parseArgs([
      'OEL322IncaProbe',
      '--host-rms', 'tools/native-telemetry/inca_fixture.rms',
      '--p1-civ', 'Inca',
    ]);
    expect(incaOpts.stem).toBe('OEL322IncaProbe');
    expect(incaOpts.p1Civ).toBe('Inca');
    expect(incaOpts.expectedBytes).toBe(8308);
    expect(incaOpts.hostRms).toBe('tools/native-telemetry/inca_fixture.rms');

    const rangedOpts = parseArgs([
      'OEL272Ranged',
      '--host-rms', 'tools/native-telemetry/ranged_fixture.rms',
    ]);
    expect(rangedOpts.stem).toBe('OEL272Ranged');
    expect(rangedOpts.p1Civ).toBe('');
    expect(rangedOpts.expectedBytes).toBe(10004);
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
