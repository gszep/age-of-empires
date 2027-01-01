import { describe, expect, it } from 'vitest';
import { skinRoll } from '../../src/view/skins.ts';
import { playerFor } from '../../src/sim/army-teams';
import { createCompactDarkAgeBoard, runEarnedFeudalAudit } from './earned-age.mjs';
import {
  CANONICAL_CAPTURE_SPECS,
  DEFAULT_SWEEP_ZOOM,
  QUALIFYING_DARK_AGE_BUILDINGS,
  SINGLE_TICK_JUMP_THRESHOLD,
  TC_FAN,
  TREE_FAN,
  UNIT_FAN,
  auditGatherAndHerdableAudio,
  buildCaptureIndex,
  check,
  combineShadowAttenuation,
  createMotionJumpTracker,
  evaluateArabiaOpeningBounds,
  evaluateEarnedFeudalAudit,
  expectedRingRatio,
  expectedRingPixelWidth,
  findFloatTailLiterals,
  firstFailure,
  formatReport,
  isFemaleVillagerId,
  isPureBlackShroud,
  isSevereUnitOverlap,
  lumaOf,
  minimapFractionToWorld,
  oscillationScore,
  overlapDepth,
  penetratesSolidResource,
  readCliArg,
  ringDeltaMeasured,
  ringDeltaStats,
  ringMeasured,
  scaleShadowFan,
  selectionRingExtent,
  shadowDip,
  solidResourceClearance,
  stuckIdle,
  summarize,
  villagerSkinRoll,
  worldToMinimapFraction,
} from './lib.mjs';

const result = (group, name, status) => check(group, name, status !== 'fail', '', status);

describe('the sweep report', () => {
  const results = [
    result('opening board', 'starting villagers', 'pass'),
    result('opening board', 'sheep near the town center', 'fail'),
    result('rally', 'rally onto sheep gathers and banks', 'fail'),
    result('rally', 'rally onto tree gathers and banks', 'pass'),
    result('auto-scout', 'scout auto-scout availability', 'absent'),
  ];
  const report = {
    kind: 'sim-sweep', headline: 'headless opening-15-minute sweep', base: 'dc5730e',
    maps: ['arabia'], seeds: [7], startedAt: '2026-12-31T00:00:00.000Z',
    results, ...summarize(results),
  };

  it('names each group and its first failing check', () => {
    const table = formatReport(report);
    expect(table).toContain('── opening board  (first failing check: sheep near the town center)');
    expect(table).toContain('── rally  (first failing check: rally onto sheep gathers and banks)');
    expect(table).toContain('── auto-scout');
    expect(table.match(/^── auto-scout$/m)).toBeTruthy();
  });

  it('marks statuses distinctly and counts them', () => {
    const table = formatReport(report);
    expect(table).toContain('[pass  ] starting villagers');
    expect(table).toContain('[FAIL  ] sheep near the town center');
    expect(table).toContain('[absent] scout auto-scout availability');
    expect(table).toContain('summary: 2 pass, 2 fail, 1 absent — FAILURES PRESENT');
  });

  it('reports an all-pass sweep without the failure banner', () => {
    const clean = formatReport({ ...report, results: [result('g', 'c', 'pass')], ...summarize([result('g', 'c', 'pass')]) });
    expect(clean).toContain('all checks passed');
    expect(clean).not.toContain('FAILURES PRESENT');
  });

  it('picks the first failure in run order, not the first in the list', () => {
    expect(firstFailure(results)?.name).toBe('sheep near the town center');
    expect(firstFailure([result('g', 'fine', 'pass')])).toBeUndefined();
  });

  it('an absent feature is a finding but not a failure', () => {
    expect(firstFailure([result('g', 'auto-scout', 'absent')])).toBeUndefined();
    expect(summarize([result('g', 'auto-scout', 'absent')])).toEqual({ pass: 0, fail: 0, absent: 1 });
  });
});

describe('the invariant helpers', () => {
  it('counts order flips and net displacement over a window', () => {
    const stuck = [
      { order: 'gather', target: '7', x: 10, y: 10 },
      { order: 'idle', target: '', x: 10.1, y: 10 },
      { order: 'gather', target: '7', x: 10, y: 10.1 },
      { order: 'idle', target: '', x: 10.2, y: 10.2 },
      { order: 'gather', target: '8', x: 10.1, y: 10.1 },
      { order: 'idle', target: '', x: 10, y: 10 },
      { order: 'gather', target: '7', x: 10.2, y: 10 },
      { order: 'idle', target: '', x: 10.1, y: 10.3 },
      { order: 'gather', target: '7', x: 10.3, y: 10.1 },
    ];
    const score = oscillationScore(stuck);
    expect(score.changes).toBeGreaterThanOrEqual(8);
    expect(score.displacement).toBeLessThan(0.75);
    const working = Array.from({ length: 12 }, (_, i) => ({
      order: i % 4 < 3 ? 'gather' : 'deposit', target: '7', x: 10 + i * 0.2, y: 10 }));
    expect(oscillationScore(working).changes).toBeLessThan(8);
    expect(oscillationScore([]).changes).toBe(0);
  });

  it('measures overlap and severe <0.5*(r1+r2) co-miner stacking (#413/#365)', () => {
    const a = { position: { x: 10, y: 10 }, radius: 0.2 };
    const b = { position: { x: 10.3, y: 10 }, radius: 0.25 };
    expect(overlapDepth(a, b)).toBeCloseTo(-0.15, 5); // 0.3 apart, 0.45 allowed
    expect(isSevereUnitOverlap(a, b)).toBe(false); // 0.3 >= 0.225
    const stacked = { position: { x: 10.1, y: 10 }, radius: 0.25 };
    expect(isSevereUnitOverlap(a, stacked)).toBe(true); // 0.1 < 0.225
    const far = { position: { x: 12, y: 10 }, radius: 0.25 };
    expect(overlapDepth(a, far)).toBeGreaterThan(0);
    expect(isSevereUnitOverlap(a, far)).toBe(false);
  });

  it('flags mobile units penetrating solid resource nodes deeper than 0.12 tiles (#413)', () => {
    const gold = { kind: 'resource', node: 'gold', position: { x: 33.5, y: 66.5 }, radius: 0.5, amount: 800, dead: false };
    // Live #413 evidence: villager 1319 at (33.60, 66.58) -> dist 0.128 < 0.7 - 0.12 = 0.58.
    const clippedMiner = { position: { x: 33.60, y: 66.58 }, radius: 0.2 };
    expect(solidResourceClearance(clippedMiner, gold)).toBeLessThan(-0.5);
    expect(penetratesSolidResource(clippedMiner, gold, 0.12)).toBe(true);

    // Standing properly at perimeter (dist 0.72 >= 0.58):
    const perimeterMiner = { position: { x: 34.22, y: 66.5 }, radius: 0.2 };
    expect(penetratesSolidResource(perimeterMiner, gold, 0.12)).toBe(false);

    // Fish / spent nodes are excluded from solid land penetration:
    expect(penetratesSolidResource(clippedMiner, { ...gold, node: 'fish' }, 0.12)).toBe(false);
    expect(penetratesSolidResource(clippedMiner, { ...gold, amount: 0 }, 0.12)).toBe(false);
  });

  it('calls an idle villager stuck only with work in sight past the settle window', () => {
    const idle = { order: { kind: 'idle' } };
    expect(stuckIdle(idle, true, 101)).toBe(true);
    expect(stuckIdle(idle, true, 50)).toBe(false);
    expect(stuckIdle(idle, false, 5000)).toBe(false);
    expect(stuckIdle({ order: { kind: 'move', target: { x: 1, y: 1 } } }, true, 9000)).toBe(false);
  });

  it('expects the ring to scale with DAT selection.outline (#377) and demands a real measurement', () => {
    expect(ringMeasured({ width: 48, count: 112 })).toBe(true);
    expect(ringMeasured({ width: 3, count: 4 })).toBe(false);
    expect(ringMeasured({ width: 0, count: 0 })).toBe(false);

    const villagerImported = { shape: 'round', outline: [0.2, 0.2] };
    const scoutImported = { shape: 'round', outline: [0.4, 0.4] };
    expect(selectionRingExtent(villagerImported, 0.2)).toBe(0.2);
    expect(selectionRingExtent(scoutImported, 0.25)).toBe(0.4);
    const ownedExpected = expectedRingRatio(villagerImported, scoutImported, 0.2, 0.25);
    expect(ownedExpected).toBeCloseTo(2.0, 6);
    expect(Math.abs(46 / 22 - ownedExpected)).toBeLessThanOrEqual(0.25);
    expect(Math.abs(0.623 - ownedExpected)).toBeGreaterThan(0.25);
    expect(Math.abs(1.25 - ownedExpected)).toBeGreaterThan(0.25);

    expect(selectionRingExtent(undefined, 0.25)).toBe(0.25);
    expect(expectedRingRatio(undefined, undefined, 0.2, 0.25)).toBeCloseTo(1.25, 6);
  });

  it('verifies a selection ring from the selected-vs-unselected delta (#132)', () => {
    // Expected rendered widths at the sweep zoom: villager 0.2 outline and
    // scout 0.4 outline render 23.0 and 46.1 px wide.
    expect(expectedRingPixelWidth(0.2, 0.8)).toBeCloseTo(23.04, 2);
    expect(expectedRingPixelWidth(0.4, 0.8)).toBeCloseTo(46.08, 2);
    expect(expectedRingPixelWidth(0.2, 1.0)).toBeCloseTo(28.8, 2);

    const width = 128;
    const height = 72;
    const maskOf = (paint: (x: number, y: number) => boolean) => {
      let mask = '';
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) mask += paint(x, y) ? '1' : '0';
      }
      return mask;
    };
    // An elliptical ring rim at the scout's expected size, centred on the window.
    const scoutRim = (x: number, y: number) => {
      const rx = 46.08 / 2;
      const dx = (x + 0.5 - width / 2) / rx;
      const dy = (y + 0.5 - height / 2) / (rx / 2);
      return Math.abs(Math.sqrt(dx * dx + dy * dy) - 1) <= 4 / rx;
    };
    // Cream scatter speckles present in BOTH readbacks must cancel out.
    const speckles = (x: number, y: number) => (x * 7 + y * 13) % 61 === 0;
    const before = maskOf(speckles);
    const after = maskOf((x, y) => speckles(x, y) || scoutRim(x, y));
    const stats = ringDeltaStats(before, after, width, height, 0.4, 0.8);
    expect(stats.deltaCount).toBeGreaterThanOrEqual(stats.inAnnulus);
    expect(stats.inAnnulus).toBeGreaterThanOrEqual(25);
    expect(stats.annulusFraction).toBeGreaterThanOrEqual(0.6);
    expect(Math.abs(stats.width - stats.expectedWidth)).toBeLessThanOrEqual(4);
    expect(ringDeltaMeasured(stats)).toBe(true);

    // A ring rendered at the wrong size (half the outline) leaves the annulus
    // nearly empty and must fail the contract.
    const halfRim = (x: number, y: number) => {
      const rx = 46.08 / 4;
      const dx = (x + 0.5 - width / 2) / rx;
      const dy = (y + 0.5 - height / 2) / (rx / 2);
      return Math.abs(Math.sqrt(dx * dx + dy * dy) - 1) <= 4 / rx;
    };
    const wrong = ringDeltaStats(before, maskOf((x, y) => speckles(x, y) || halfRim(x, y)),
      width, height, 0.4, 0.8);
    expect(ringDeltaMeasured(wrong)).toBe(false);

    // No delta at all (selection produced nothing visible) measures empty.
    const none = ringDeltaStats(before, before, width, height, 0.4, 0.8);
    expect(none.deltaCount).toBe(0);
    expect(none.width).toBe(0);
    expect(ringDeltaMeasured(none)).toBe(false);
  });

  it('Evaluates Arabia DE opening straggler count & Euclidean resource distance bands (#398/#399)', () => {
    const tc = { x: 20, y: 60 };
    const healthyEntities = [
      // 5 stragglers within 5..7 tiles of TC:
      { kind: 'resource', node: 'tree', position: { x: 25, y: 60 }, amount: 100 },
      { kind: 'resource', node: 'tree', position: { x: 15, y: 60 }, amount: 100 },
      { kind: 'resource', node: 'tree', position: { x: 20, y: 66 }, amount: 100 },
      { kind: 'resource', node: 'tree', position: { x: 20, y: 54 }, amount: 100 },
      { kind: 'resource', node: 'tree', position: { x: 24, y: 64 }, amount: 100 },
      // Sheep ~9 tiles, berries ~12, gold ~13, stone ~16:
      { kind: 'sheep', position: { x: 29, y: 60 }, amount: 100 },
      { kind: 'resource', node: 'berries', position: { x: 20, y: 72 }, amount: 125 },
      { kind: 'resource', node: 'gold', position: { x: 33, y: 60 }, amount: 800 },
      { kind: 'resource', node: 'stone', position: { x: 20, y: 44 }, amount: 350 },
    ];
    const okEval = evaluateArabiaOpeningBounds(tc, healthyEntities);
    expect(okEval.stragglersWithin8).toBe(5);
    expect(okEval.stragglersOk).toBe(true);
    expect(okEval.allResourcesInBounds).toBe(true);

    // Pre-v5 Arabia failure: 0 stragglers near TC and stone 24 tiles out.
    const preV5 = [
      { kind: 'resource', node: 'tree', position: { x: 36, y: 60 }, amount: 100 },
      { kind: 'sheep', position: { x: 35.5, y: 60 }, amount: 100 },
      { kind: 'resource', node: 'berries', position: { x: 20, y: 77 }, amount: 125 },
      { kind: 'resource', node: 'gold', position: { x: 39, y: 60 }, amount: 800 },
      { kind: 'resource', node: 'stone', position: { x: 20, y: 84 }, amount: 350 },
    ];
    const badEval = evaluateArabiaOpeningBounds(tc, preV5);
    expect(badEval.stragglersOk).toBe(false);
    expect(badEval.allResourcesInBounds).toBe(false);

    // Reconciled ARABIA_V5 lower bands: nearest sheep 6.0, primary gold 9.0.
    const v5Edge = [
      ...Array.from({ length: 4 }, (_, i) => (
        { kind: 'resource', node: 'tree', position: { x: 20 + 2 + i * 0.5, y: 60 }, amount: 100 })),
      { kind: 'sheep', position: { x: 26, y: 60 }, amount: 100 }, // 6.0 tiles
      { kind: 'resource', node: 'berries', position: { x: 28, y: 60 }, amount: 125 }, // 8.0 tiles
      { kind: 'resource', node: 'gold', position: { x: 29, y: 60 }, amount: 800 }, // 9.0 tiles
      { kind: 'resource', node: 'stone', position: { x: 31, y: 60 }, amount: 350 }, // 11.0 tiles
    ];
    expect(evaluateArabiaOpeningBounds(tc, v5Edge).allResourcesInBounds).toBe(true);
    const tooClose = v5Edge.map(e => e.kind === 'sheep' ? { ...e, position: { x: 25.9, y: 60 } }
      : e.kind === 'resource' && e.node === 'gold' ? { ...e, position: { x: 28.9, y: 60 } } : e);
    const closeEval = evaluateArabiaOpeningBounds(tc, tooClose);
    expect(closeEval.bandsOk.sheep).toBe(false);
    expect(closeEval.bandsOk.gold).toBe(false);
  });

  it('audits herdable claim and gather foley audio manifest entries (#400)', () => {
    const entities = {
      'villager-shepherd': { animations: { work: { soundEvents: [{ frame: 9, event: 364962026 }] } } },
      'villager-lumberjack': { animations: { work: { soundEvents: [{ frame: 24, event: 302290931 }] } } },
      'villager-goldminer': { animations: { work: { soundEvents: [{ frame: 25, event: 1087753115 }] } } },
      'villager-stonemason': { animations: { work: { soundEvents: [{ frame: 25, event: 1087753115 }] } } },
      'villager-forager': { animations: { work: { soundEvents: [{ frame: 20, event: 1921107785 }] } } },
      'villager-farmer': { animations: { work: { soundEvents: [{ frame: 20, event: 4001158563 }] } } },
      'villager-hunter': { animations: { work: { soundEvents: [{ frame: 9, event: 364962026 }] } } },
    };
    const audio = {
      'sheep-select': { files: [{ file: 'sheep-select-0.wav' }] },
      'events/364962026': { files: [{ file: 'events/364962026-0.wav' }] },
      'events/302290931': { files: [{ file: 'events/302290931-0.wav' }] },
      'events/1087753115': { files: [{ file: 'events/1087753115-0.wav' }] },
      'events/1921107785': { files: [{ file: 'events/1921107785-0.wav' }] },
      'events/4001158563': { files: [{ file: 'events/4001158563-0.wav' }] },
    };
    const pass = auditGatherAndHerdableAudio(entities, audio);
    expect(pass.claimOk).toBe(true);
    expect(pass.claimAlias).toBe('sheep-select');
    expect(pass.gatherOk).toBe(true);
    expect(pass.missingGather).toEqual([]);

    // Prefers animal_found once imported, and flags missing gather event:
    const broken = auditGatherAndHerdableAudio(entities, {
      animal_found: { files: [{ file: 'animal_found.wav' }] },
    });
    expect(broken.claimAlias).toBe('animal_found');
    expect(broken.gatherOk).toBe(false);
    expect(broken.missingGather.length).toBeGreaterThan(0);
  });

  it('matches src/view/skins.ts skinRoll bit-for-bit and detects float tails & black shroud (#403/#407/#415)', () => {
    for (const seed of [0, 7, 13, 2989336821]) {
      for (let id = 1; id <= 25; id++) {
        expect(villagerSkinRoll(id, seed)).toBe(skinRoll(id, seed));
        expect(isFemaleVillagerId(id, seed, 50)).toBe(skinRoll(id, seed) * 100 < 50);
      }
    }

    expect(findFloatTailLiterals(['1750/1750', '0/5', 'Dark Age'])).toEqual([]);
    expect(findFloatTailLiterals(['45.2 / 45.0'])).toEqual([]);
    expect(findFloatTailLiterals(['1750.00'])).toEqual([]);
    expect(findFloatTailLiterals(['1751 / 1750.0004999999999'])).toEqual(['1750.0004999999999']);

    expect(isPureBlackShroud([0, 0, 0])).toBe(true);
    expect(isPureBlackShroud([2.5, 1.0, 0.5], 3)).toBe(true);
    // Old #18140c / #1b1b14 brownish void fails #403 check:
    expect(isPureBlackShroud([24, 20, 12], 3)).toBe(false);
    expect(isPureBlackShroud([27, 27, 20], 3)).toBe(false);
  });

  it('defines all 8 canonical visual-oracle capture views and parses --capture-dir CLI forms', () => {
    expect(CANONICAL_CAPTURE_SPECS.map(s => s.file)).toEqual([
      '01-opening-tc.png',
      '02-sloped-farms.png',
      '03-gold-camp.png',
      '04-forest-pond.png',
      '05-map-edge-shroud.png',
      '06-tc-selection-panel.png',
      '07-multi-select-villagers.png',
      '08-global-queue-idle.png',
    ]);
    const idx = buildCaptureIndex({
      map: 'arabia', seed: 7, base: 'b74376f',
      viewport: { width: 1440, height: 900 },
      startedAt: '2026-12-31T17:30:00.000Z',
      captures: CANONICAL_CAPTURE_SPECS.map(s => ({ id: s.id, file: s.file, focus: s.focus, tick: 0 })),
    });
    expect(idx.expectedCount).toBe(8);
    expect(idx.captures).toHaveLength(8);
    expect(idx.referenceIndex).toBe('.local/reference/index.md');

    expect(readCliArg(['node', 'browser-sweep.mjs', '--capture-dir=/tmp/cap'], 'capture-dir')).toBe('/tmp/cap');
    expect(readCliArg(['node', 'browser-sweep.mjs', '--capture-dir', '/tmp/cap2'], 'capture-dir')).toBe('/tmp/cap2');
    expect(readCliArg(['node', 'browser-sweep.mjs'], 'capture-dir', undefined)).toBeUndefined();
  });

  it('maps world tiles onto the minimap the way Minimap.toCanvas does', () => {
    const centre = worldToMinimapFraction(60, 60, 120, 120, 240, 130);
    expect(centre.fx).toBeCloseTo(0.5, 6);
    expect(centre.fy).toBeCloseTo(65 / 130, 6);
    const corner = worldToMinimapFraction(0, 0, 120, 120, 240, 130);
    expect(corner.fx).toBeCloseTo(0.5, 6);
    expect(corner.fy).toBeCloseTo(0, 6);
    const east = worldToMinimapFraction(70, 60, 120, 120, 240, 130);
    expect(east.fx).toBeLessThan(centre.fx);
  });

  it('inverts the minimap mapping exactly', () => {
    for (const [x, y] of [[0, 0], [60, 60], [22, 60], [119, 119], [5, 90]]) {
      const { fx, fy } = worldToMinimapFraction(x, y, 120, 120, 240, 130);
      const world = minimapFractionToWorld(fx, fy, 120, 120);
      expect(world.x).toBeCloseTo(x, 6);
      expect(world.y).toBeCloseTo(y, 6);
    }
  });

  it('reads a cast shadow as a dip below the fan median', () => {
    const strong = shadowDip([125, 120, 75, 40, 124, 127, 63, 118, 125, 109]);
    expect(strong.median).toBeGreaterThan(100);
    expect(strong.dip).toBeGreaterThanOrEqual(12);
    expect(shadowDip([113, 116, 108, 113, 115, 117, 106, 107]).dip).toBeLessThan(12);
    expect(shadowDip([]).dip).toBe(0);
  });

  it('lumas an sRGB mean the way the fans do', () => {
    expect(lumaOf([255, 255, 255])).toBe(255);
    expect(lumaOf([0, 0, 0])).toBe(0);
    expect(lumaOf([245, 240, 220])).toBe(240);
  });

  it('calibrates TC_FAN, TREE_FAN and UNIT_FAN to AoE2:DE upper-left cast shadows with zero-body negative controls (#379)', () => {
    expect(DEFAULT_SWEEP_ZOOM).toBe(0.8);
    expect(combineShadowAttenuation(0)).toBe(0);
    expect(combineShadowAttenuation(89 / 255)).toBeCloseTo(2 * (89 / 255), 6);
    expect(combineShadowAttenuation(0.375)).toBeCloseTo(0.75, 6);
    expect(combineShadowAttenuation(1)).toBeCloseTo(0.75, 6);

    for (const fan of [TC_FAN, TREE_FAN, UNIT_FAN]) {
      expect(fan).toHaveLength(10);
      // >= 6 unshadowed lower-perimeter bare-ground controls keep the 10-point median on bare grass.
      expect(fan.filter(([, dy]) => dy >= 6).length).toBeGreaterThanOrEqual(6);
    }
    // Tree and unit cast-shadow probes sample DE's upper-left shadow quadrant (dx < 0, dy < 0).
    for (const fan of [TREE_FAN, UNIT_FAN]) {
      const shadowProbes = fan.slice(0, 4);
      expect(shadowProbes.every(([dx, dy]) => dx < 0 && dy < 0)).toBe(true);
    }
    // Town Center probes both detached Dark Age shelter shadow plateaus (left dx < -110, right dx > 50).
    expect(TC_FAN.some(([dx, dy]) => dx <= -120 && Math.abs(dy) <= 6)).toBe(true);
    expect(TC_FAN.some(([dx, dy]) => dx >= 55 && dy >= 14 && dy <= 20)).toBe(true);

    // Zoom scaling preserves 0.8 identity and scales 1.0 proportionally (1.25x).
    expect(scaleShadowFan(TREE_FAN, 0.8)).toBe(TREE_FAN);
    expect(scaleShadowFan([[-29, -10], [28, 12]], 1.0)).toEqual([[-36, -12], [35, 15]]);

    // Synthetic CSS-pixel 10x6 patch sampler matching browser-sweep's lumaFan + CombineTerrainSpriteSMP_ps:
    const grassLuma = 132;
    const samplePatchMean = (evalPixel: (x: number, y: number) => number, dx: number, dy: number) => {
      let sum = 0;
      for (let py = dy - 3; py < dy + 3; py++) {
        for (let px = dx - 5; px < dx + 5; px++) sum += evalPixel(px, py);
      }
      return Math.round(sum / 60);
    };
    const measureEntity = (
      fan: number[][],
      shadowAlphaAt: (x: number, y: number) => number,
      bodyAt: (x: number, y: number) => { alpha: number; luma: number },
      shadowsEnabled: boolean,
    ) => {
      const values = fan.map(([dx, dy]) => samplePatchMean((x, y) => {
        const atten = shadowsEnabled ? combineShadowAttenuation(shadowAlphaAt(x, y)) : 0;
        const ground = grassLuma * (1 - atten);
        const body = bodyAt(x, y);
        return ground * (1 - body.alpha) + body.luma * body.alpha;
      }, dx, dy));
      return shadowDip(values);
    };

    const ellipseAlpha = (x: number, y: number, cx: number, cy: number, rx: number, ry: number, peak: number) => {
      const d2 = ((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2;
      return d2 >= 1 ? 0 : peak * (1 - d2 * 0.35);
    };

    // 1. Standing straggler tree (UHD scale=2 at zoom=0.8: trunk/canopy above (0,0), shadow cast upper-left):
    const treeBody = (x: number, y: number) => {
      const inTrunk = Math.abs(x) <= 6 && y >= -36 && y <= 3;
      const inCanopy = ((x / 38) ** 2 + ((y + 72) / 52) ** 2) <= 1;
      return inTrunk || inCanopy ? { alpha: 1, luma: 34 } : { alpha: 0, luma: 0 };
    };
    const fullTreeShadow = (x: number, y: number) =>
      ellipseAlpha(x, y, -36, -12, 34, 15, 145 / 255);
    const sparseSaplingShadow = (x: number, y: number) =>
      ellipseAlpha(x, y, -29, -9, 13, 7, 80 / 255);

    // Old below-trunk fan (dy >= +10) completely missed the upper-left canopy shadow:
    const oldBelowTrunkTreeFan = [
      [-14, 10], [14, 10], [34, 10], [54, 10], [-34, 10],
      [24, 20], [44, 20], [-24, 20], [0, 24], [-44, 20],
    ];
    expect(measureEntity(oldBelowTrunkTreeFan, fullTreeShadow, treeBody, true).dip).toBeLessThan(15);

    // Calibrated TREE_FAN reads strong DE-matching dip (>= 36, ~88 on full oak, >= 20 on sparse sapling)
    // and reads 0 when shadows are disabled (dark trunk/canopy never contaminates the fan):
    expect(measureEntity(TREE_FAN, fullTreeShadow, treeBody, true).dip).toBeGreaterThanOrEqual(70);
    expect(measureEntity(TREE_FAN, sparseSaplingShadow, treeBody, true).dip).toBeGreaterThanOrEqual(20);
    expect(measureEntity(TREE_FAN, fullTreeShadow, treeBody, false).dip).toBe(0);

    // 2. Villager (shadow cast upper-left around (-12, -4), body above (0, 2)):
    const villagerBody = (x: number, y: number) =>
      Math.abs(x) <= 6 && y >= -30 && y <= 2 ? { alpha: 1, luma: 40 } : { alpha: 0, luma: 0 };
    const villagerShadow = (x: number, y: number) =>
      ellipseAlpha(x, y, -11, -4, 9, 5, 92 / 255);
    expect(measureEntity(UNIT_FAN, villagerShadow, villagerBody, true).dip).toBeGreaterThanOrEqual(30);
    expect(measureEntity(UNIT_FAN, villagerShadow, villagerBody, false).dip).toBe(0);

    // 3. Dark Age Town Center (left shelter plateau around (-126, 0), right around (59, 16), alpha 89/255):
    const tcBody = (x: number, y: number) =>
      Math.abs(x) <= 52 && y >= -90 && y <= 36 ? { alpha: 1, luma: 48 } : { alpha: 0, luma: 0 };
    const tcShadow = (x: number, y: number) => Math.max(
      ellipseAlpha(x, y, -124, 2, 24, 14, 89 / 255),
      ellipseAlpha(x, y, 62, 17, 24, 14, 89 / 255),
    );
    expect(measureEntity(TC_FAN, tcShadow, tcBody, true).dip).toBeGreaterThanOrEqual(75);
    expect(measureEntity(TC_FAN, tcShadow, tcBody, false).dip).toBe(0);
  });

  it('tracks single-tick >0.20-tile motion jumps (#371) while excluding spawns and garrison transitions', () => {
    expect(SINGLE_TICK_JUMP_THRESHOLD).toBe(0.20);
    const tracker = createMotionJumpTracker();
    const tc = { id: 1, kind: 'town-center', owner: 1, position: { x: 20, y: 20 }, garrison: [] };

    // Tick 0 -> 1 -> 2: normal villager (0.04/tick) and scout (0.0775/tick) steps.
    tracker.step(0, [
      tc,
      { id: 10, kind: 'villager', owner: 1, position: { x: 22.0, y: 20.0 }, activity: 'moving', order: { kind: 'gather' } },
      { id: 11, kind: 'scout-cavalry', owner: 1, position: { x: 24.0, y: 20.0 }, activity: 'moving', order: { kind: 'move' } },
    ]);
    tracker.step(1, [
      tc,
      { id: 10, kind: 'villager', owner: 1, position: { x: 22.04, y: 20.0 }, activity: 'moving', order: { kind: 'gather' } },
      { id: 11, kind: 'scout-cavalry', owner: 1, position: { x: 24.0775, y: 20.0 }, activity: 'moving', order: { kind: 'move' } },
      // Newly trained villager spawns far from other units on tick 1 -> not a jump.
      { id: 12, kind: 'villager', owner: 1, position: { x: 18.5, y: 22.5 }, activity: 'idle', order: { kind: 'idle' } },
    ]);
    expect(tracker.summary().violations).toEqual([]);
    expect(tracker.summary().maxDisplacement).toBeCloseTo(0.0775, 4);

    // Tick 2: villager #10 garrisons into TC, then ungarrisons on tick 3 2.5 tiles away -> excluded.
    tracker.step(2, [
      { ...tc, garrison: [{ id: 10 }] },
      { id: 10, kind: 'villager', owner: 1, position: { x: 20.0, y: 20.0 }, activity: 'idle', order: { kind: 'idle' } },
      { id: 11, kind: 'scout-cavalry', owner: 1, position: { x: 24.15, y: 20.0 }, activity: 'moving', order: { kind: 'move' } },
      { id: 12, kind: 'villager', owner: 1, position: { x: 18.54, y: 22.5 }, activity: 'moving', order: { kind: 'gather' } },
    ]);
    tracker.step(3, [
      tc,
      { id: 10, kind: 'villager', owner: 1, position: { x: 17.5, y: 20.0 }, activity: 'idle', order: { kind: 'idle' } },
      { id: 11, kind: 'scout-cavalry', owner: 1, position: { x: 24.22, y: 20.0 }, activity: 'moving', order: { kind: 'move' } },
      { id: 12, kind: 'villager', owner: 1, position: { x: 18.58, y: 22.5 }, activity: 'gathering', order: { kind: 'gather' } },
    ]);
    expect(tracker.summary().violations).toEqual([]);

    // Tick 4: #371-style 0.24-tile single-tick shove beside a busy camp on villager #12 -> caught!
    tracker.step(4, [
      tc,
      { id: 10, kind: 'villager', owner: 1, position: { x: 17.54, y: 20.0 }, activity: 'moving', order: { kind: 'gather' } },
      { id: 11, kind: 'scout-cavalry', owner: 1, position: { x: 24.29, y: 20.0 }, activity: 'moving', order: { kind: 'move' } },
      { id: 12, kind: 'villager', owner: 1, position: { x: 18.82, y: 22.5 }, activity: 'gathering', order: { kind: 'gather' } },
    ]);
    const summary = tracker.summary();
    expect(summary.missedTicks).toBe(0);
    expect(summary.violations).toHaveLength(1);
    expect(summary.violations[0]).toMatchObject({
      tick: 4,
      id: 12,
      kind: 'villager',
      owner: 1,
      displacement: 0.24,
      activity: 'gathering',
      order: 'gather',
      from: { x: 18.58, y: 22.5 },
      to: { x: 18.82, y: 22.5 },
    });

    // Skipping ticks records missedTicks so coarse sampling cannot masquerade as per-tick audit:
    tracker.step(10, [tc]);
    expect(tracker.summary().missedTicks).toBe(5);
    const skippedEval = evaluateEarnedFeudalAudit({
      startAge: 0,
      finalAge: 1,
      startingFood: 200,
      injectedResources: 0,
      qualifyingBuildings: ['lumber-camp', 'mill'],
      feudalCommandAccepted: true,
      feudalStartedTick: 8000,
      feudalCompletedTick: 10600,
      ticksElapsed: 10640,
      jumpSummary: { ...tracker.summary(), violations: [] },
    });
    expect(skippedEval.noMotionJumps).toBe(false);
    expect(skippedEval.ok).toBe(false);
    expect(skippedEval.jumpDetail).toContain('missed 5 ticks');
  });
});

describe('earned Dark -> Feudal progression and #371 single-tick jump audit', () => {
  const templateBoard = createCompactDarkAgeBoard(7, undefined, 44);

  it('earns Feudal Age from real starting resources with 0 single-tick >0.20-tile jumps', () => {
    const board = structuredClone(templateBoard);
    expect(playerFor(board, 1)).toMatchObject({ age: 0, food: 200, wood: 200, gold: 100, stone: 0 });

    const audit = runEarnedFeudalAudit(board, { maxTicks: 16000, decideEveryTicks: 30 });
    expect(audit.progressionDetail).toContain('reached age 1');
    expect(audit.progressionOk).toBe(true);
    expect(audit.noResourceInjection).toBe(true);
    expect(audit.enoughQualifyingBuildings).toBe(true);
    expect(audit.feudalStarted).toBe(true);
    expect(audit.reachedFeudal).toBe(true);
    expect(audit.noMotionJumps).toBe(true);
    expect(audit.ok).toBe(true);

    expect(audit.trace.injectedResources).toBe(0);
    expect(audit.trace.villagersTrained).toBeGreaterThanOrEqual(5);
    expect(audit.trace.qualifyingBuildings.every(k => QUALIFYING_DARK_AGE_BUILDINGS.includes(k))).toBe(true);
    expect(audit.trace.qualifyingBuildings.length).toBeGreaterThanOrEqual(2);
    expect(audit.trace.woodCampBusyTicks).toBeGreaterThan(0);
    expect(audit.trace.jumpSummary.missedTicks).toBe(0);
    expect(audit.trace.jumpSummary.violations).toEqual([]);
    expect(audit.trace.jumpSummary.maxDisplacement).toBeLessThanOrEqual(SINGLE_TICK_JUMP_THRESHOLD);
  });

  it('rejects resource injection, economy starvation, and injected #371 single-tick camp shoves', () => {
    // 1. Starved economy with all Gaia resources removed cannot earn Feudal Age:
    const starved = structuredClone(templateBoard);
    starved.entities = starved.entities.filter(e => e.owner !== 0);
    const starvedAudit = runEarnedFeudalAudit(starved, { maxTicks: 400 });
    expect(starvedAudit.progressionOk).toBe(false);
    expect(starvedAudit.reachedFeudal).toBe(false);
    expect(starvedAudit.ok).toBe(false);

    // 2. Out-of-band resource top-up inside a custom driver is caught and rejected:
    const cheated = structuredClone(templateBoard);
    const cheatedAudit = runEarnedFeudalAudit(cheated, {
      maxTicks: 40,
      driver(state) {
        if (state.tick === 0) playerFor(state, 1).food += 500;
        return [];
      },
    });
    expect(cheatedAudit.noResourceInjection).toBe(false);
    expect(cheatedAudit.progressionOk).toBe(false);
    expect(cheatedAudit.progressionDetail).toContain('injectedResources=500');

    // 3. Single-tick 0.24-tile shove (#371) on an active villager fails noMotionJumps on exact tick:
    const shoved = structuredClone(templateBoard);
    const shovedVillager = shoved.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
    const shovedAudit = runEarnedFeudalAudit(shoved, {
      maxTicks: 25,
      afterStep(_state, tick) {
        if (tick === 12) {
          shovedVillager.position = {
            x: shovedVillager.position.x + 0.24,
            y: shovedVillager.position.y,
          };
        }
      },
    });
    expect(shovedAudit.noMotionJumps).toBe(false);
    expect(shovedAudit.ok).toBe(false);
    expect(shovedAudit.trace.jumpSummary.violations).toHaveLength(1);
    expect(shovedAudit.trace.jumpSummary.violations[0]).toMatchObject({
      tick: 12,
      id: shovedVillager.id,
      kind: 'villager',
    });
    expect(shovedAudit.jumpDetail).toContain(`tick 12: villager#${shovedVillager.id}`);
  });
});
