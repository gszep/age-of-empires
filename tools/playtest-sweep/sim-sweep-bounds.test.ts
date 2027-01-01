import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createGame } from '../../src/sim/game.ts';
import {
  ARABIA_DE_OPENING_BOUNDS,
  DE_LUMBERJACK_TELEMETRY,
  GOLD_CROWD_PROBE,
  SEVERE_STACK_FRACTION,
  STACK_STREAK_SAMPLES,
  STANDOFF_SLACK_TILES,
  evaluateArabiaOpeningBounds,
  goldCrowdClean,
  isSevereUnitOverlap,
  lumberjackFirstBankOk,
  lumberjackParityOk,
  lumberjackWoodOk,
  noSevereCoMinerStacking,
  noSolidPenetration,
  penetratesSolidResource,
} from './parity-bounds.mjs';
import { ARABIA_DE_OPENING_BOUNDS as LIB_BOUNDS } from './lib.mjs';

const TC = { x: 20, y: 60 };
const at = (dx: number, dy: number) => ({ x: TC.x + dx, y: TC.y + dy });
const tree = (x: number, y: number) => ({ kind: 'resource', node: 'tree', position: { x, y }, amount: 100 });
const node = (nodeKind: string, x: number, y: number) =>
  ({ kind: 'resource', node: nodeKind, position: { x, y }, amount: 100 });
const sheepAt = (x: number, y: number) => ({ kind: 'sheep', position: { x, y }, amount: 100 });

/** A synthetic opening board: the nearest sheep on the +x ray, berries +y,
 * gold -x, stone -y, all at integer distances so every band edge is exact,
 * plus up to four TC straggler trees sitting exactly 8.0 tiles out. */
const openingBoard = ({ stragglers = 4, sheep = 10, berries = 12, gold = 13, stone = 16 } = {}) => [
  sheepAt(TC.x + sheep, TC.y),
  node('berries', TC.x, TC.y + berries),
  node('gold', TC.x - gold, TC.y),
  node('stone', TC.x, TC.y - stone),
  ...[[8, 0], [-8, 0], [0, 8], [0, -8]].slice(0, stragglers)
    .map(([dx, dy]) => tree(TC.x + dx, TC.y + dy)),
];

describe('DE Arabia opening bounds (#398/#399)', () => {
  it('pins the RMS-derived bands: >= 4 stragglers within 8 tiles and the four distance bands', () => {
    expect(ARABIA_DE_OPENING_BOUNDS).toEqual({
      minStragglersWithin8: 4,
      sheep: [6.0, 14.0],
      berries: [8.0, 16.5],
      gold: [9.0, 17.5],
      stone: [11.0, 21.0],
    });
    // Re-export, not a copy: parity-bounds must not fork the numbers.
    expect(ARABIA_DE_OPENING_BOUNDS).toBe(LIB_BOUNDS);
  });

  it('accepts a healthy opening at every band edge, lower and upper, with the straggler floor', () => {
    const lowerEdges = evaluateArabiaOpeningBounds(TC,
      openingBoard({ sheep: 6, berries: 8, gold: 9, stone: 11, stragglers: 4 }));
    expect(lowerEdges.stragglersWithin8).toBe(4);
    expect(lowerEdges.stragglersOk).toBe(true);
    expect(lowerEdges.bandsOk).toEqual({ sheep: true, berries: true, gold: true, stone: true });
    expect(lowerEdges.allResourcesInBounds).toBe(true);

    const upperEdges = evaluateArabiaOpeningBounds(TC,
      openingBoard({ sheep: 14, berries: 16.5, gold: 17.5, stone: 21, stragglers: 4 }));
    expect(upperEdges.stragglersOk).toBe(true);
    expect(upperEdges.allResourcesInBounds).toBe(true);
  });

  it('rejects a resource one hundredth outside its band, either side', () => {
    const violations: Array<[keyof typeof ARABIA_DE_OPENING_BOUNDS & string, number]> = [
      ['sheep', 5.99], ['sheep', 14.01],
      ['berries', 7.99], ['berries', 16.51],
      ['gold', 8.99], ['gold', 17.51],
      ['stone', 10.99], ['stone', 21.01],
    ];
    for (const [resource, distance] of violations) {
      const ev = evaluateArabiaOpeningBounds(TC, openingBoard({ [resource]: distance }));
      expect(ev.bandsOk[resource], `${resource} at ${distance} tiles`).toBe(false);
      expect(ev.allResourcesInBounds, `${resource} at ${distance} tiles`).toBe(false);
    }
  });

  it('counts only live, funded trees within exactly 8 tiles as TC stragglers', () => {
    // All four stragglers sit at exactly 8.0 tiles: the radius is inclusive.
    expect(evaluateArabiaOpeningBounds(TC, openingBoard()).stragglersWithin8).toBe(4);

    // Three is below the DE floor; a sheep near the TC is not a straggler.
    expect(evaluateArabiaOpeningBounds(TC, openingBoard({ stragglers: 3 })).stragglersOk).toBe(false);
    const sheepy = evaluateArabiaOpeningBounds(TC, openingBoard({ stragglers: 0, sheep: 5 }));
    expect(sheepy.stragglersWithin8).toBe(0);
    expect(sheepy.stragglersOk).toBe(false);
    expect(sheepy.bandsOk.sheep).toBe(false); // 5 tiles is also below the sheep band

    // A fifth straggler inside the radius passes; one just outside does not count.
    const fifth = evaluateArabiaOpeningBounds(TC, [...openingBoard(), tree(TC.x + 5, TC.y + 5)]);
    expect(fifth.stragglersWithin8).toBe(5);
    expect(fifth.stragglersOk).toBe(true);
    const justOutside = evaluateArabiaOpeningBounds(TC, [...openingBoard(), tree(TC.x + 8.1, TC.y)]);
    expect(justOutside.stragglersWithin8).toBe(4);

    // Dead or fully harvested trees stop being stragglers.
    const dead = { ...tree(TC.x + 5, TC.y + 5), dead: true };
    const spent = { ...tree(TC.x + 5, TC.y + 5), amount: 0 };
    expect(evaluateArabiaOpeningBounds(TC, [...openingBoard(), dead]).stragglersWithin8).toBe(4);
    expect(evaluateArabiaOpeningBounds(TC, [...openingBoard(), spent]).stragglersWithin8).toBe(4);
  });

  it('fails closed when an opening resource is missing from the board entirely', () => {
    const noStone = evaluateArabiaOpeningBounds(TC,
      openingBoard().filter(e => !('node' in e && e.node === 'stone')));
    expect(noStone.nearest.stone).toBe(Infinity);
    expect(noStone.bandsOk.stone).toBe(false);
    expect(noStone.allResourcesInBounds).toBe(false);
  });

  it('holds on dealt ARABIA_V5 boards (fallback rules, seeds 7 and 13)', () => {
    for (const seed of [7, 13]) {
      const state = createGame(seed, undefined, undefined, 'arabia');
      const dealtTc = state.entities.find(e => e.kind === 'town-center' && e.owner === 1 && !e.dead);
      expect(dealtTc, `seed ${seed} town center`).toBeDefined();
      const ev = evaluateArabiaOpeningBounds(dealtTc!.position, state.entities);
      expect(ev.stragglersOk, `seed ${seed} stragglers`).toBe(true);
      expect(ev.allResourcesInBounds, `seed ${seed} bands`).toBe(true);
    }
  });
});

describe('DE lumberjack telemetry parity (#349/#398)', () => {
  it('pins the OEL349Probe anchors: 3 Britons chopping 59s..182s, first bank 93.0s, +100.29 wood', () => {
    expect(DE_LUMBERJACK_TELEMETRY).toEqual({
      villagers: 3,
      startSeconds: 59,
      activeSeconds: 123,
      firstBankSeconds: 93.0,
      firstBankCeilingSeconds: 105,
      woodBanked: 100.29,
      woodFloor: 80,
    });
    expect(DE_LUMBERJACK_TELEMETRY.startSeconds + DE_LUMBERJACK_TELEMETRY.activeSeconds).toBe(182);
  });

  it('accepts a first deposit at or before the 105s ceiling (DE anchor 93.0s + 12s slack)', () => {
    expect(lumberjackFirstBankOk(DE_LUMBERJACK_TELEMETRY.firstBankSeconds)).toBe(true);
    expect(lumberjackFirstBankOk(88.4)).toBe(true);  // measured on dealt seed 7
    expect(lumberjackFirstBankOk(89.8)).toBe(true);  // measured on dealt seed 13
    expect(lumberjackFirstBankOk(105)).toBe(true);   // the ceiling itself is inclusive
    expect(lumberjackFirstBankOk(105.0001)).toBe(false);
    expect(lumberjackFirstBankOk(null)).toBe(false); // never banked
    expect(lumberjackFirstBankOk(undefined)).toBe(false);
    expect(lumberjackFirstBankOk(Number.NaN)).toBe(false);
  });

  it('accepts at least 80 wood banked over the 123s active window (DE +100.29)', () => {
    expect(lumberjackWoodOk(DE_LUMBERJACK_TELEMETRY.woodBanked)).toBe(true);
    expect(lumberjackWoodOk(90)).toBe(true);   // measured on dealt seeds 7 and 13
    expect(lumberjackWoodOk(80)).toBe(true);   // the floor itself is inclusive
    expect(lumberjackWoodOk(79.99)).toBe(false);
  });

  it('requires both halves: a fast first bank cannot rescue a short bank and vice versa', () => {
    expect(lumberjackParityOk({ firstBankSeconds: 93, woodBanked: 100.29 })).toBe(true);
    expect(lumberjackParityOk({ firstBankSeconds: 105, woodBanked: 80 })).toBe(true);
    expect(lumberjackParityOk({ firstBankSeconds: null, woodBanked: 500 })).toBe(false);
    expect(lumberjackParityOk({ firstBankSeconds: 60, woodBanked: 10 })).toBe(false);
  });
});

describe('zero stacking and solid-resource standoff (#413/#365)', () => {
  const gold = { kind: 'resource', node: 'gold', position: { x: 33.5, y: 66.5 }, radius: 0.5, amount: 800, dead: false };
  const unitAt = (x: number, y: number, radius = 0.2) => ({ position: { x, y }, radius });

  it('pins the standoff slack, the stacking fraction and the gold crowd probe shape', () => {
    expect(STANDOFF_SLACK_TILES).toBe(0.12); // mirrors lib.mjs's penetratesSolidResource default
    expect(SEVERE_STACK_FRACTION).toBe(0.5);
    expect(STACK_STREAK_SAMPLES).toBe(3);
    expect(GOLD_CROWD_PROBE).toEqual({
      miners: 6, pilesScouted: 7, samples: 120, ticksPerSample: 5, stackStreakSamples: 3,
    });
    // 120 samples * 5 ticks = 600 ticks = 30 game-seconds at the sim's 20 tps.
    expect(GOLD_CROWD_PROBE.samples * GOLD_CROWD_PROBE.ticksPerSample).toBe(600);
  });

  it('stands a villager off the pile: only deeper than the slack counts as penetration', () => {
    // r_villager 0.2 + r_gold 0.5 = 0.7; the standoff allows dist >= 0.7 - 0.12 = 0.58.
    const outside = unitAt(34.1, 66.5);   // clearance -0.100
    const atSlackEdge = unitAt(34.085, 66.5); // clearance -0.115, inside the slack
    const through = unitAt(34.075, 66.5); // clearance -0.125, deeper than the slack
    const clipped = unitAt(33.60, 66.58); // shipped #413 evidence: villager 1319

    for (const miner of [outside, atSlackEdge]) {
      expect(penetratesSolidResource(miner, gold, STANDOFF_SLACK_TILES)).toBe(false);
    }
    for (const miner of [through, clipped]) {
      expect(penetratesSolidResource(miner, gold, STANDOFF_SLACK_TILES)).toBe(true);
    }
    // The named slack mirrors lib.mjs's default: both spellings agree everywhere.
    for (const miner of [outside, atSlackEdge, through, clipped]) {
      expect(penetratesSolidResource(miner, gold, STANDOFF_SLACK_TILES))
        .toBe(penetratesSolidResource(miner, gold));
    }
  });

  it('stacking is severe only below exactly half the summed radii, not at it', () => {
    const a = unitAt(10, 10, 0.2);
    // 0.2 + 0.3 = 0.5 exactly in doubles, so the threshold is exactly 0.25.
    const touching = unitAt(10.25, 10, 0.3);
    expect(SEVERE_STACK_FRACTION * (a.radius + touching.radius)).toBe(0.25);
    expect(Math.hypot(a.position.x - touching.position.x, a.position.y - touching.position.y)).toBe(0.25);
    expect(isSevereUnitOverlap(a, touching)).toBe(false); // 0.25 is allowed; the comparison is strict
    expect(isSevereUnitOverlap(a, unitAt(10.24, 10, 0.3))).toBe(true);
  });

  it('the crowd probe is clean only when both violation lists are empty', () => {
    const clean = { penetration: [], coMinerOverlap: [] };
    expect(noSolidPenetration(clean)).toBe(true);
    expect(noSevereCoMinerStacking(clean)).toBe(true);
    expect(goldCrowdClean(clean)).toBe(true);

    const scratched = {
      penetration: [{ tick: 600, id: 1319, node: 'gold', dist: 0.128, allowed: 0.58 }],
      coMinerOverlap: [],
    };
    expect(noSolidPenetration(scratched)).toBe(false);
    expect(noSevereCoMinerStacking(scratched)).toBe(true);
    expect(goldCrowdClean(scratched)).toBe(false);

    const stacked = { penetration: [], coMinerOverlap: [{ tick: 600, a: 7, b: 8, dist: 0.2 }] };
    expect(noSolidPenetration(stacked)).toBe(true);
    expect(noSevereCoMinerStacking(stacked)).toBe(false);
    expect(goldCrowdClean(stacked)).toBe(false);
  });
});

describe('sim-sweep CLI contract', () => {
  it('imports its parity bounds from parity-bounds.mjs and keeps the exit-code gate intact', async () => {
    const source = readFileSync(new URL('./sim-sweep.mjs', import.meta.url), 'utf8');
    expect(source).toContain("from './parity-bounds.mjs'");
    expect(source).toContain('process.exitCode = results.some(isFailure) ? 1 : 0;');
    expect(source).toContain('if (invoked) main();');

    // Loading the sweep module must still work with the new import and leave
    // its public surface untouched (main() is behind the invoked guard).
    const sweep = await import('./sim-sweep.mjs') as Record<string, unknown>;
    for (const name of ['runScenario', 'runAudioManifestChecks', 'checkGoldMiningCrowding',
      'checkOuterFarmAutoReseed', 'checkOrderQueueSupremacy', 'checkMilitaryPrerequisites',
      'rallyGathersAndBanks', 'buildAndComplete', 'freeSpot', 'separatedSpot', 'runSoak']) {
      expect(typeof sweep[name], name).toBe('function');
    }
    expect(sweep.TICKS_PER_SECOND).toBe(20);
    expect(sweep.RALLY_DEADLINE_TICKS).toBe(9000);
    expect(sweep.VILLAGER_SIGHT).toBe(4);
  });
});
