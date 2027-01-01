import { expect, it } from 'vitest';
import type { NodeKind } from './data';
import { applyCommand, createGame, stepGame } from './game';
import type { Entity, GameState, PlayerId, ResourceKind } from './types';
import { playerFor } from './army-teams';

/**
 * Six co-miners on one solid pile never stack severely (#413/#365).
 *
 * The headless playtest sweep's focused gold-crowd probe found two villagers
 * walking to adjacent stand-off slots on the far side of a gold cluster
 * funnelled onto the same pile-rim line, holding `0.158` tiles of centre
 * distance (severe: below `0.5*(r1+r2)` for villagers `0.2`) for over a
 * game-second while native DE keeps `>= 0.2968` tiles between moving
 * villagers (#349 telemetry). This freezes the whole scenario as a
 * regression: the exact recorded black-forest seed 13 gold geometry, the
 * same crossing crowd (half the miners walk across the cluster to a far
 * pile while co-miners bank around them), the sweep's own thresholds, and
 * the full gather-to-bank loop, so neither the stand-off, the co-miner
 * spacing, the #371 stride discipline nor the economy can silently regress
 * together.
 */

/** The sweep's crowd-probe shape (`tools/playtest-sweep/parity-bounds.mjs`). */
const MINERS = 6;
const PILE_RADIUS_SAMPLES = 120; // × 5 ticks = 30 game-seconds of crowding
const TICKS_PER_SAMPLE = 5;
/** Severe stacking: centre distance below `0.5*(r1+r2)` (#413/#365). */
const SEVERE_STACK_FRACTION = 0.5;
/** Consecutive 5-tick samples before an overlap counts as settled (#413). */
const STACK_STREAK_SAMPLES = 3;
/** A unit penetrates a solid pile when clearance is deeper than this (#413). */
const STANDOFF_SLACK_TILES = 0.12;
/** Single-tick displacement ceiling in tiles (#371). */
const SINGLE_TICK_JUMP_THRESHOLD = 0.20;
/** Enough ticks to fill one load (~530), walk it home (~262) and bank it,
 * with headroom over the measured first deposits at ticks 715 (gold) and
 * 920 (stone) on this board. */
const BANK_DEADLINE_TICKS = 1500;

const SOLID_NODES: readonly NodeKind[] = ['gold', 'stone', 'berries', 'tree'];

const own = (state: GameState, kind: Entity['kind'], owner: PlayerId = 1): Entity[] =>
  state.entities.filter(e => e.kind === kind && e.owner === owner && !e.dead);
const tcOf = (state: GameState): Entity => own(state, 'town-center')[0]!;
const nodesOf = (state: GameState, node: NodeKind): Entity[] =>
  state.entities.filter(e => e.kind === 'resource' && e.node === node && !e.dead && (e.amount ?? 0) > 0);
const distance = (a: { x: number; y: number }, b: { x: number; y: number }): number =>
  Math.hypot(a.x - b.x, a.y - b.y);

interface CrowdOutcome {
  /** Sustained severe co-miner stacks, one entry per recorded episode. */
  severeStacks: { tick: number; a: number; b: number; dist: number }[];
  /** Samples taken inside any solid resource footprint. */
  penetrations: { tick: number; id: number; node: NodeKind; dist: number; allowed: number }[];
  /** Single-tick displacements above the #371 ceiling. */
  jumps: { tick: number; id: number; displacement: number }[];
  /** Largest single-tick displacement any miner took, for the log. */
  maxStep: number;
  /** First tick on which the crowd banked its target resource, if ever. */
  bankedAtTick: number | undefined;
  /** Total banked over the run; the crowd must actually mine and deposit. */
  banked: number;
}

/** The sweep's gold-crowd scenario, node-parameterised, run end to end:
 * deal the board, stage `MINERS` villagers on the near pile's far side,
 * order half across the cluster and half onto the near pile, then audit
 * every 5-tick sample for severe stacks and solid penetrations while
 * checking each tick's displacement, until the first load banks. */
function crowdSolidPile(
  map: 'arabia' | 'black-forest', seed: number, node: 'gold' | 'stone', pilesScouted: number,
): CrowdOutcome {
  const state = createGame(seed, undefined, undefined, map);
  const tc = tcOf(state);
  const piles = nodesOf(state, node)
    .map(e => ({ e, d: distance(e.position, tc.position) }))
    .sort((a, b) => a.d - b.d)
    .slice(0, pilesScouted)
    .map(x => x.e);
  expect(piles.length, `the board deals a ${node} cluster`).toBeGreaterThanOrEqual(2);
  const near = piles[0]!;
  const far = piles[piles.length - 1]!;

  // Stage six miners: clone the dealt villagers up to the crowd size, then
  // line them up on the side of the near pile opposite the far pile, a
  // quarter tile apart, exactly as the sweep stages its probe.
  const template = own(state, 'villager')[0]!;
  while (own(state, 'villager').length < MINERS) {
    state.entities.push({
      ...structuredClone(template),
      id: state.nextId++,
      position: { x: near.position.x - 1.4, y: near.position.y },
    });
  }
  const miners = own(state, 'villager').slice(0, MINERS);
  const dx = near.position.x - far.position.x || 1;
  const dy = near.position.y - far.position.y || 0;
  const len = Math.hypot(dx, dy) || 1;
  miners.forEach((v, idx) => {
    const lateral = (idx - (MINERS - 1) / 2) * 0.25;
    v.position = {
      x: near.position.x + (dx / len) * 0.9 - (dy / len) * lateral,
      y: near.position.y + (dy / len) * 0.9 + (dx / len) * lateral,
    };
  });
  const half = MINERS / 2;
  expect(applyCommand(state, { kind: 'order', player: 1,
    entityIds: miners.slice(0, half).map(m => m.id), target: { ...far.position }, targetId: far.id }).ok,
  'half the crowd is ordered across the cluster').toBe(true);
  expect(applyCommand(state, { kind: 'order', player: 1,
    entityIds: miners.slice(half).map(m => m.id), target: { ...near.position }, targetId: near.id }).ok,
  'half the crowd is ordered onto the near pile').toBe(true);

  const resource: ResourceKind = node;
  const startBank = playerFor(state, 1)[resource];
  const severeStacks: CrowdOutcome['severeStacks'] = [];
  const penetrations: CrowdOutcome['penetrations'] = [];
  const jumps: CrowdOutcome['jumps'] = [];
  const streaks = new Map<number, number>();
  let maxStep = 0;
  let bankedAtTick: number | undefined;
  let previous = miners.map(m => ({ ...m.position }));
  let samples = 0;

  for (let tick = 1; tick <= BANK_DEADLINE_TICKS; tick++) {
    stepGame(state);
    const liveMiners = miners
      .map(m => state.entities.find(e => e.id === m.id && !e.dead))
      .filter((e): e is Entity => !!e);
    for (const [i, miner] of liveMiners.entries()) {
      const displacement = distance(miner.position, previous[i]!);
      if (displacement > maxStep) maxStep = displacement;
      if (displacement > SINGLE_TICK_JUMP_THRESHOLD) {
        jumps.push({ tick, id: miner.id, displacement: Math.round(displacement * 10000) / 10000 });
      }
    }
    previous = liveMiners.map(m => ({ ...m.position }));
    if (bankedAtTick === undefined && playerFor(state, 1)[resource] > startBank) {
      bankedAtTick = tick;
    }
    // The sweep samples the crowd every 5 ticks; the perimeter audit runs
    // for the whole run so the banking legs stay covered too.
    if (tick % TICKS_PER_SAMPLE !== 0 || tick > PILE_RADIUS_SAMPLES * TICKS_PER_SAMPLE) continue;
    samples++;
    const solids = state.entities.filter(e => !e.dead && e.kind === 'resource'
      && SOLID_NODES.includes(e.node!) && (e.amount ?? 0) > 0);
    for (const miner of liveMiners) {
      for (const solid of solids) {
        if (Math.abs(miner.position.x - solid.position.x) > 1.5
          || Math.abs(miner.position.y - solid.position.y) > 1.5) continue;
        const dist = distance(miner.position, solid.position);
        const allowed = miner.radius + solid.radius - STANDOFF_SLACK_TILES;
        if (dist < allowed) {
          penetrations.push({
            tick, id: miner.id, node: solid.node!,
            dist: Math.round(dist * 1000) / 1000, allowed: Math.round(allowed * 1000) / 1000,
          });
        }
      }
    }
    for (let a = 0; a < liveMiners.length; a++) {
      for (let b = a + 1; b < liveMiners.length; b++) {
        const key = liveMiners[a]!.id * 100000 + liveMiners[b]!.id;
        const dist = distance(liveMiners[a]!.position, liveMiners[b]!.position);
        if (dist < SEVERE_STACK_FRACTION * (liveMiners[a]!.radius + liveMiners[b]!.radius)) {
          const streak = (streaks.get(key) ?? 0) + 1;
          streaks.set(key, streak);
          if (streak >= STACK_STREAK_SAMPLES) {
            severeStacks.push({
              tick, a: liveMiners[a]!.id, b: liveMiners[b]!.id,
              dist: Math.round(dist * 1000) / 1000,
            });
            streaks.delete(key);
          }
        } else streaks.delete(key);
      }
    }
  }

  expect(samples).toBe(PILE_RADIUS_SAMPLES);
  return {
    severeStacks, penetrations, jumps,
    maxStep: Math.round(maxStep * 10000) / 10000,
    bankedAtTick, banked: playerFor(state, 1)[resource] - startBank,
  };
}

it('six co-miners on the seed-13 black-forest gold cluster never stack, penetrate or jump (#413/#365)', () => {
  const outcome = crowdSolidPile('black-forest', 13, 'gold', 7);
  expect(outcome.severeStacks,
    `sustained <0.5*(r1+r2) co-miner stacks: ${JSON.stringify(outcome.severeStacks.slice(0, 3))}`,
  ).toEqual([]);
  expect(outcome.penetrations,
    `solid-resource penetrations: ${JSON.stringify(outcome.penetrations.slice(0, 3))}`,
  ).toEqual([]);
  expect(outcome.jumps,
    `>0.20-tile single-tick jumps: ${JSON.stringify(outcome.jumps.slice(0, 3))}`,
  ).toEqual([]);
  expect(outcome.maxStep).toBeLessThanOrEqual(SINGLE_TICK_JUMP_THRESHOLD);
  expect(outcome.bankedAtTick,
    'the crowd banks its first gold load within the deadline').toBeDefined();
  expect(outcome.banked).toBeGreaterThan(0);
});

it('six co-miners on a stone cluster never stack, penetrate or jump (#413/#365)', () => {
  const outcome = crowdSolidPile('black-forest', 13, 'stone', 5);
  expect(outcome.severeStacks,
    `sustained <0.5*(r1+r2) co-miner stacks: ${JSON.stringify(outcome.severeStacks.slice(0, 3))}`,
  ).toEqual([]);
  expect(outcome.penetrations,
    `solid-resource penetrations: ${JSON.stringify(outcome.penetrations.slice(0, 3))}`,
  ).toEqual([]);
  expect(outcome.jumps,
    `>0.20-tile single-tick jumps: ${JSON.stringify(outcome.jumps.slice(0, 3))}`,
  ).toEqual([]);
  expect(outcome.maxStep).toBeLessThanOrEqual(SINGLE_TICK_JUMP_THRESHOLD);
  expect(outcome.bankedAtTick,
    'the crowd banks its first stone load within the deadline').toBeDefined();
  expect(outcome.banked).toBeGreaterThan(0);
});
