import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { FALLBACK_RULES } from '../../src/sim/data';
import { buildOelGatherSamples } from './sim_gather_samples.mts';
import { compareGather, oelActivityMetrics, parseOelGatherSamples } from './compare_gather.mjs';
import { EXPECTED_FRAMES, EXPECTED_MAGIC, EXPECTED_TOTAL_BYTES, FRAME_BYTES, validateGatherBuffer } from './validate_gather.mjs';

const COMPARE_SCRIPT = fileURLToPath(new URL('./compare_gather.mjs', import.meta.url));
let scratchDir: string | undefined;

afterEach(() => {
  if (scratchDir) {
    rmSync(scratchDir, { recursive: true, force: true });
    scratchDir = undefined;
  }
});

// ---- synthetic native canary (same geometry as validate_gather.test.ts) ----

const NODES = [
  { id: 500, objectId: 66, x: 9.0, y: 11.5 },
  { id: 501, objectId: 102, x: 19.0, y: 11.5 },
  { id: 502, objectId: 59, x: 29.0, y: 11.5 },
  { id: 503, objectId: 399, x: 39.0, y: 11.5 },
] as const;
const ACTIVITY_NODE = ['gold', 'stone', 'berries', 'wood'] as const;
// Byte offset of each activity's held slot inside a row (heldFood@32,
// heldWood@36, heldStone@40, heldGold@44, heldBerries@48).
const HELD_OFFSET = { gold: 44, stone: 40, berries: 48, wood: 36 } as const;
const CYCLE = 25;
const PAIR_DEPOSIT = 24;

function buildGatherStream(): Buffer {
  const buf = Buffer.alloc(EXPECTED_TOTAL_BYTES);
  for (let seq = 0; seq < EXPECTED_FRAMES; seq += 1) {
    const depositEvents = Math.floor(seq / CYCLE);
    const base = seq * FRAME_BYTES;
    buf.writeInt32LE(EXPECTED_MAGIC, base);
    buf.writeInt32LE(seq, base + 4);
    buf.writeInt32LE(2 + seq, base + 8);
    buf.writeFloatLE(200 + depositEvents * PAIR_DEPOSIT, base + 12);
    buf.writeFloatLE(175 + depositEvents * PAIR_DEPOSIT, base + 16);
    buf.writeFloatLE(100 + depositEvents * PAIR_DEPOSIT, base + 20);
    buf.writeFloatLE(150 + depositEvents * PAIR_DEPOSIT, base + 24);
    for (let slot = 0; slot < 8; slot += 1) {
      const node = NODES[Math.floor(slot / 2)];
      const westSide = slot % 2 === 0;
      const rOff = base + 28 + slot * 60;
      buf.writeInt32LE(10 + slot, rOff);
      buf.writeInt32LE(1, rOff + 4);
      buf.writeInt32LE(1, rOff + 8);
      buf.writeInt32LE(83, rOff + 12);
      buf.writeInt32LE(node.id, rOff + 16);
      buf.writeInt32LE(node.objectId, rOff + 20);
      buf.writeFloatLE(westSide ? node.x - 0.75 : node.x, rOff + 24);
      buf.writeFloatLE(westSide ? node.y : node.y - 0.75, rOff + 28);
      buf.writeFloatLE(0, rOff + 32);
      buf.writeFloatLE(0, rOff + 36);
      buf.writeFloatLE(0, rOff + 40);
      buf.writeFloatLE(0, rOff + 44);
      buf.writeFloatLE(0, rOff + 48);
      buf.writeFloatLE(node.x, rOff + 52);
      buf.writeFloatLE(node.y, rOff + 56);
      buf.writeFloatLE((seq % CYCLE) * 0.5, rOff + HELD_OFFSET[ACTIVITY_NODE[Math.floor(slot / 2)]]);
    }
  }
  return buf;
}

// ---- synthetic OEL samples ----

interface OelVillagerSpec { x: number; y: number; node: string; heldKind: 'food' | 'wood' | 'gold' | 'stone'; targetId: number; }

function buildOelSamplesJson(options: {
  seconds?: number;
  pairDeposit?: number;
  clearance?: number;
  dropBerries?: boolean;
  spacing?: number;
} = {}): string {
  const seconds = options.seconds ?? 181;
  const pairDeposit = options.pairDeposit ?? PAIR_DEPOSIT;
  const clearance = options.clearance ?? 0.75;
  const spacing = options.spacing ?? 0.75;
  const positions = [
    { x: 9 - clearance, y: 11.5 }, { x: 9, y: 11.5 - spacing },
    { x: 19 - clearance, y: 11.5 }, { x: 19, y: 11.5 - spacing },
    { x: 29 - clearance, y: 11.5 }, { x: 29, y: 11.5 - spacing },
    { x: 39 - clearance, y: 11.5 }, { x: 39, y: 11.5 - spacing },
  ];
  const specs: OelVillagerSpec[] = [
    { x: positions[0].x, y: positions[0].y, node: 'gold', heldKind: 'gold', targetId: 500 },
    { x: positions[1].x, y: positions[1].y, node: 'gold', heldKind: 'gold', targetId: 500 },
    { x: positions[2].x, y: positions[2].y, node: 'stone', heldKind: 'stone', targetId: 501 },
    { x: positions[3].x, y: positions[3].y, node: 'stone', heldKind: 'stone', targetId: 501 },
    { x: positions[4].x, y: positions[4].y, node: 'berries', heldKind: 'food', targetId: 502 },
    { x: positions[5].x, y: positions[5].y, node: 'berries', heldKind: 'food', targetId: 502 },
    { x: positions[6].x, y: positions[6].y, node: 'tree', heldKind: 'wood', targetId: 503 },
    { x: positions[7].x, y: positions[7].y, node: 'tree', heldKind: 'wood', targetId: 503 },
  ];
  const nodeAt = (id: number) => NODES.find((node) => node.id === id)!;
  const samples = [];
  for (let second = 0; second < seconds; second += 1) {
    const events = Math.floor(second / CYCLE);
    const banked = {
      food: 200 + events * pairDeposit,
      wood: 175 + events * pairDeposit,
      stone: 100 + events * pairDeposit,
      gold: 150 + events * pairDeposit,
    };
    const villagers = specs.map((spec, slot) => {
      const held = { food: 0, wood: 0, gold: 0, stone: 0 };
      held[spec.heldKind] = (second % CYCLE) * 0.5;
      const node = nodeAt(spec.targetId);
      return {
        id: 10 + slot,
        x: spec.x,
        y: spec.y,
        held,
        target: options.dropBerries && spec.node === 'berries'
          ? null
          : { id: spec.targetId, node: spec.node, x: node.x, y: node.y },
      };
    });
    samples.push({ seq: second, second, banked, villagers });
  }
  return JSON.stringify({
    format: 'oel-gather-samples/1', source: 'synthetic', seed: 1,
    rulesOrigin: 'synthetic', tickSeconds: 0.05, seconds, samples,
  });
}

describe('gather canary vs OEL sim comparison', () => {
  it('reports matched synthetic pairs as within tolerance for all four activities', () => {
    const native = validateGatherBuffer(buildGatherStream());
    expect(native.ok).toBe(true);
    const oel = parseOelGatherSamples(buildOelSamplesJson());
    expect(oel.ok).toBe(true);
    const report = compareGather(native.summary!, oel.samples!);
    expect(report.ok).toBe(true);
    for (const activity of ['gold', 'stone', 'berries', 'wood']) {
      const entry = report.activities[activity];
      expect(entry.coverage).toBe('both');
      expect(entry.native.villagerSeconds).toBe(362);
      expect(entry.oel.villagerSeconds).toBe(362);
      expect(entry.native.deposits).toBe(14);
      expect(entry.oel.deposits).toBe(14);
      expect(entry.metrics.bankedPerVillagerSecond.verdict).toBe('within-tolerance');
      expect(entry.metrics.deposits.verdict).toBe('within-tolerance');
      expect(entry.metrics.maxHeld.verdict).toBe('within-tolerance');
      expect(entry.metrics.clearanceMean.verdict).toBe('within-tolerance');
    }
    // OEL folds berry carry into food; the native side keeps storage 16.
    expect(report.activities.berries.native.maxHeld).toBe(12);
    expect(report.activities.berries.oel.maxHeld).toBe(12);
    expect(report.spacing.verdict).toBe('within-tolerance');
    // #427 subgroup breakdown aligns on matched synthetic fixtures.
    expect(report.activities.gold.subgroups.metrics.activeClearanceMin.verdict).toBe('within-tolerance');
    expect(report.activities.wood.subgroups.metrics.sameNodeWorkingMin.verdict).toBe('within-tolerance');
    expect(report.pairwiseSubgroups.metrics.sameNodeWorkingMin.verdict).toBe('within-tolerance');
    expect(report.pairwiseSubgroups.metrics.differentNodeWorkingMin.verdict).toBe('within-tolerance');
  });

  it('flags #427 active-working clearance (0.75t vs 1.00t) and same-node spacing deltas independently', () => {
    const native = validateGatherBuffer(buildGatherStream());
    const oel = parseOelGatherSamples(buildOelSamplesJson({ clearance: 1.0, spacing: 1.5 }));
    expect(oel.ok).toBe(true);
    const report = compareGather(native.summary!, oel.samples!);
    expect(report.activities.gold.subgroups.metrics.activeClearanceMin.delta).toBeCloseTo(-0.25, 3);
    expect(report.activities.gold.subgroups.metrics.activeClearanceMin.verdict).toBe('delta');
    expect(report.activities.wood.subgroups.metrics.sameNodeWorkingMin.delta).toBeCloseTo(1.061 - 1.803, 2);
    expect(report.activities.wood.subgroups.metrics.sameNodeWorkingMin.verdict).toBe('delta');
  });

  it('flags divergent OEL samples with delta verdicts, not failures', () => {
    const native = validateGatherBuffer(buildGatherStream());
    const oel = parseOelGatherSamples(buildOelSamplesJson({
      pairDeposit: 72, // 3x the native income per cycle
      clearance: 3.0,
      spacing: 2.5,
    }));
    expect(oel.ok).toBe(true);
    const report = compareGather(native.summary!, oel.samples!);
    expect(report.ok).toBe(true);
    const gold = report.activities.gold;
    expect(gold.metrics.bankedPerVillagerSecond.verdict).toBe('delta');
    expect(gold.metrics.bankedPerVillagerSecond.delta).toBeCloseTo(0.464 - 1.392, 3);
    expect(gold.metrics.clearanceMean.verdict).toBe('delta');
    expect(report.spacing.verdict).toBe('delta');
    // Capacity evidence is still comparable: both carry 12-unit loads.
    expect(report.activities.gold.metrics.maxHeld.verdict).toBe('within-tolerance');
  });

  it('reports activities the OEL side never worked as missing-coverage', () => {
    const native = validateGatherBuffer(buildGatherStream());
    const oel = parseOelGatherSamples(buildOelSamplesJson({ dropBerries: true }));
    const report = compareGather(native.summary!, oel.samples!);
    expect(report.ok).toBe(true);
    expect(report.activities.berries.coverage).toBe('native-only');
    expect(report.activities.berries.metrics.bankedPerVillagerSecond.verdict).toBe('missing-coverage');
    expect(report.activities.gold.coverage).toBe('both');
  });

  it('rejects malformed OEL sample documents with specific errors', () => {
    const wrongFormat = parseOelGatherSamples('{"format": "something-else/1", "samples": []}');
    expect(wrongFormat.ok).toBe(false);
    expect(wrongFormat.errors[0]).toMatch(/format must be oel-gather-samples\/1/);

    const notJson = parseOelGatherSamples('not json at all');
    expect(notJson.ok).toBe(false);
    expect(notJson.errors[0]).toMatch(/not parseable/);

    const badNumbers = parseOelGatherSamples(JSON.stringify({
      format: 'oel-gather-samples/1',
      samples: [
        { seq: 0, second: 0, banked: { food: 1, wood: 1, gold: 1, stone: -3 }, villagers: [] },
        { seq: 1, second: 1, banked: { food: 1, wood: 1, gold: 1, stone: 1 }, villagers: [] },
      ],
    }));
    expect(badNumbers.ok).toBe(false);
    expect(badNumbers.errors[0]).toMatch(/sample 0: banked\.stone must be a non-negative number/);

    const badTarget = parseOelGatherSamples(JSON.stringify({
      format: 'oel-gather-samples/1',
      samples: [
        { seq: 0, second: 0, banked: { food: 1, wood: 1, gold: 1, stone: 1 },
          villagers: [{ id: 1, x: 1, y: 1, held: { food: 0, wood: 0, gold: 0, stone: 0 }, target: { id: 2 } }] },
        { seq: 1, second: 1, banked: { food: 1, wood: 1, gold: 1, stone: 1 }, villagers: [] },
      ],
    }));
    expect(badTarget.ok).toBe(false);
    expect(badTarget.errors[0]).toMatch(/sample 0 villager 0: target must be null or/);
  });

  it('measures a real OEL simulation board with all four activities', () => {
    const samples = buildOelGatherSamples({ seed: 9, seconds: 181, rules: FALLBACK_RULES });
    const parsed = parseOelGatherSamples(JSON.parse(JSON.stringify(samples)));
    expect(parsed.ok).toBe(true);
    const metrics = oelActivityMetrics(parsed.samples!);
    expect(metrics.secondsSpan).toBe(180);
    for (const activity of ['gold', 'stone', 'berries', 'wood']) {
      const entry = metrics.activities[activity];
      expect(entry.villagerSeconds, `${activity} was worked`).toBeGreaterThan(0);
      expect(entry.deposits, `${activity} completed carry trips`).toBeGreaterThanOrEqual(1);
      expect(entry.bankedDelta, `${activity} banked income`).toBeGreaterThan(0);
      expect(entry.bankedPerVillagerSecond).not.toBeNull();
      expect(entry.maxHeld).toBeGreaterThanOrEqual(9); // near the 10-unit carry capacity
      expect(entry.clearanceMin).not.toBeNull();
      expect(entry.clearanceMean!).toBeGreaterThan(0);
    }
    expect(metrics.minPairwiseDistance).not.toBeNull();
    expect(metrics.minPairwiseDistance!).toBeGreaterThan(0);
    // The comparison itself runs against the synthetic native canary;
    // verdicts may honestly be delta - the report must still be complete.
    const native = validateGatherBuffer(buildGatherStream());
    const report = compareGather(native.summary!, parsed.samples!);
    expect(report.ok).toBe(true);
    for (const activity of ['gold', 'stone', 'berries', 'wood']) {
      expect(report.activities[activity].coverage).toBe('both');
      for (const metric of Object.values(report.activities[activity].metrics)) {
        expect(['within-tolerance', 'delta']).toContain(metric.verdict);
      }
    }
  });

  it('runs standalone via CLI, exiting 0 for a comparison and 1 for bad inputs', () => {
    scratchDir = mkdtempSync(resolve(tmpdir(), 'oel349-compare-'));
    const canaryPath = join(scratchDir, 'gather.xsdat');
    const oelPath = join(scratchDir, 'oel.json');
    const badOelPath = join(scratchDir, 'oel-bad.json');
    const truncatedPath = join(scratchDir, 'truncated.xsdat');
    writeFileSync(canaryPath, buildGatherStream());
    writeFileSync(oelPath, buildOelSamplesJson());
    writeFileSync(badOelPath, '{"format": "wrong"}');
    writeFileSync(truncatedPath, buildGatherStream().subarray(0, 9000));

    const human = spawnSync(process.execPath, [COMPARE_SCRIPT, canaryPath, oelPath], { encoding: 'utf8' });
    expect(human.status).toBe(0);
    expect(human.stdout).toContain('GATHER COMPARISON');
    expect(human.stdout).toContain('gold [both]');

    const json = spawnSync(process.execPath, [COMPARE_SCRIPT, '--json', canaryPath, oelPath], { encoding: 'utf8' });
    expect(json.status).toBe(0);
    const parsed = JSON.parse(json.stdout);
    expect(parsed.ok).toBe(true);
    expect(parsed.activities.wood.metrics.deposits.verdict).toBe('within-tolerance');

    const badOel = spawnSync(process.execPath, [COMPARE_SCRIPT, canaryPath, badOelPath], { encoding: 'utf8' });
    expect(badOel.status).toBe(1);
    expect(badOel.stderr).toContain('OEL samples are not valid');

    const badCanary = spawnSync(process.execPath, [COMPARE_SCRIPT, truncatedPath, oelPath], { encoding: 'utf8' });
    expect(badCanary.status).toBe(1);
    expect(badCanary.stderr).toContain('gather canary is not a valid complete stream');
  });
});
