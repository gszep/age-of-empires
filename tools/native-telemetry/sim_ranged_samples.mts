/**
 * sim_ranged_samples.mts - OEL simulation sampler for the #272 + #349 live
 * ranged Archer combat cadence, projectile flight, accuracy, and damage suite.
 *
 * Runs the shared TypeScript simulation headlessly (no browser, no network,
 * no Steam) and emits an 'oel-ranged-samples/1' JSON document combining:
 *   1. A 61-second, 1 Hz matched 5v5 sealed-corridor Archer stream mirroring
 *      ranged_fixture.rms + OEL272Ranged.xs (p1AliveArchers, p1Kills, and all
 *      5 pinned P1 Archers at exact 3.0t range across an impassable 2-tile
 *      barrier, auto-engaging with zero manual orders);
 *   2. Deterministic 20 Hz tick-level ranged benchmarks:
 *      - archer1v1: single-seed 1v1 Archer vs Archer at exact 3.0t range
 *        (release/windup, projectile flight time, reload interval, accuracy
 *        misses, per-arrow damage, and exact TTK);
 *      - archerMultiSeed1v1: 20-seed ensemble of 1v1 Archer vs Archer at 3.0t
 *        for low-variance statistical hit rate, effective hit interval & TTK;
 *      - archerVsMilitia: 1v1 Archer vs Militia (40 HP, 1 pierce armor ->
 *        exact 3 HP/arrow) across the impassable barrier.
 *
 * CLI (run via tsx):
 *   npx tsx tools/native-telemetry/sim_ranged_samples.mts \
 *     [--seed 272] [--seconds 61] [--data <manifest.json|fallback>] [--out file.json]
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { applyCommand, createGame, stepGame } from '../../src/sim/game';
import { unitRulesFor } from '../../src/sim/rules';
import { updateVisibility } from '../../src/sim/visibility';
import { FALLBACK_RULES, rulesFromManifest, type GameRules } from '../../src/sim/data';
import type { Entity, GameState, UnitKind } from '../../src/sim/types';

export const OEL_RANGED_FORMAT = 'oel-ranged-samples/1';
export const TICK_SECONDS = 0.05;
const TICKS_PER_SECOND = 20;
const PIN_COUNT = 5;
const IMPASSABLE_WATER_TERRAIN = 23;

export interface OelRangedActorSample {
  id: number;
  objectId: number;
  x?: number;
  y?: number;
  hp?: number;
  activity?: string;
  missing?: boolean;
}

export interface OelRangedSample {
  seq: number;
  second: number;
  p1AliveArchers: number;
  p1InitialArchers: number;
  p1Kills: number;
  actors: OelRangedActorSample[];
}

export interface RangedDuelBenchmark {
  shooterKind: UnitKind;
  targetKind: UnitKind;
  shooterDatId: number;
  targetDatId: number;
  rangeTiles: number;
  separationTiles: number;
  shooterHp: number;
  targetInitialHp: number;
  targetPierceArmor: number;
  expectedPerArrowDamage: number;
  attackReloadSeconds: number;
  attackReleaseSeconds: number;
  projectileSpeed: number;
  accuracyPercent: number;
  accuracyDispersion: number;
  shotTicks: number[];
  hitTicks: number[];
  shotsFired: number;
  hitsLanded: number;
  missCount: number;
  empiricalHitRate: number | null;
  strikeDeltas: number[];
  perArrowDamage: number | null;
  hpSequence: number[];
  firstShotSeconds: number | null;
  firstHitSeconds: number | null;
  projectileFlightSeconds: number | null;
  meanShotIntervalSeconds: number | null;
  meanHitIntervalSeconds: number | null;
  timeToKillSeconds: number | null;
}

export interface RangedEnsembleSummary {
  seeds: number;
  separationTiles: number;
  accuracyPercent: number;
  perArrowDamage: number | null;
  meanShotsToKill: number | null;
  meanHitsToKill: number | null;
  meanEmpiricalHitRate: number | null;
  meanShotIntervalSeconds: number | null;
  meanHitIntervalSeconds: number | null;
  meanFirstHitSeconds: number | null;
  meanFlightSeconds: number | null;
  meanTtkSeconds: number | null;
  medianTtkSeconds: number | null;
  minTtkSeconds: number | null;
  maxTtkSeconds: number | null;
}

export interface OelRangedSamples {
  format: string;
  source: string;
  seed: number;
  rulesOrigin: string;
  tickSeconds: number;
  seconds: number;
  separationTiles: number;
  samples: OelRangedSample[];
  cadence: {
    archer1v1: RangedDuelBenchmark;
    archerMultiSeed1v1: RangedEnsembleSummary;
    archerVsMilitia: RangedDuelBenchmark;
  };
}

export interface OelRangedOptions {
  seed?: number;
  seconds?: number;
  rules?: GameRules;
  rulesOrigin?: string;
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function mean(values: number[]): number | null {
  if (values.length === 0) return null;
  return round3(values.reduce((s, v) => s + v, 0) / values.length);
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? round3(sorted[mid])
    : round3((sorted[mid - 1] + sorted[mid]) / 2);
}

function makeSealedRangedArena(seed: number, rules: GameRules, openSlotsY: number[]): GameState {
  const state = createGame(seed, rules);
  state.terrain.fill(0);
  state.elevation.fill(0);

  // Relocate existing Town Centers far from the central corridor so neither player
  // is defeated when Archers die and TC arrows never reach the firing line.
  const tcs = state.entities.filter((e) => e.kind === 'town-center');
  state.entities = tcs;
  for (const tc of tcs) {
    tc.position = tc.owner === 1 ? { x: 12.5, y: 32.5 } : { x: 51.5, y: 32.5 };
  }

  // Seal the central 2-tile barrier (x = 31..32) and the rear/flanks around both
  // archer trenches (x = 29, x = 34, y = minY-1, y = maxY+1) with impassable
  // water terrain (23) so land units cannot cross into melee or kite away while
  // arrows and line-of-sight pass unobstructed.
  const w = state.width;
  const h = state.height;
  const minY = Math.min(...openSlotsY);
  const maxY = Math.max(...openSlotsY);
  const setBlocked = (tx: number, ty: number): void => {
    if (tx >= 0 && tx < w && ty >= 0 && ty < h) {
      state.terrain[ty * w + tx] = IMPASSABLE_WATER_TERRAIN;
    }
  };
  for (let ty = Math.max(0, minY - 2); ty <= Math.min(h - 1, maxY + 2); ty += 1) {
    setBlocked(31, ty);
    setBlocked(32, ty);
    setBlocked(29, ty);
    setBlocked(34, ty);
  }
  for (let tx = 29; tx <= 34; tx += 1) {
    setBlocked(tx, minY - 1);
    setBlocked(tx, maxY + 1);
  }
  return state;
}

function spawnActor(
  state: GameState,
  kind: UnitKind,
  owner: 1 | 2,
  x: number,
  y: number,
  hpOverride?: number,
): Entity {
  const stats = unitRulesFor(state, owner, kind);
  const hp = hpOverride ?? stats.hp;
  const entity: Entity = {
    id: state.nextId++,
    kind,
    owner,
    position: { x, y },
    hp,
    maxHp: hp,
    radius: stats.radius,
    activity: 'idle',
    order: { kind: 'idle' },
  };
  state.entities.push(entity);
  return entity;
}

function datIdFor(state: GameState, owner: 1 | 2, kind: UnitKind): number {
  const stats = unitRulesFor(state, owner, kind);
  if (typeof stats.datId === 'number') return stats.datId;
  if (kind === 'archer') return 4;
  if (kind === 'militia') return 74;
  return 0;
}

function pierceArmorOf(state: GameState, owner: 1 | 2, kind: UnitKind): number {
  const stats = unitRulesFor(state, owner, kind);
  const pierce = stats.armors.find((a) => a.class === 3);
  return pierce?.amount ?? 0;
}

function pierceAttackOf(state: GameState, owner: 1 | 2, kind: UnitKind): number {
  const stats = unitRulesFor(state, owner, kind);
  const pierce = stats.attacks.find((a) => a.class === 3);
  return pierce?.amount ?? 0;
}

function runRangedDuelBenchmark(
  seed: number,
  rules: GameRules,
  targetKind: 'archer' | 'militia',
  separationTiles = 3.0,
): RangedDuelBenchmark {
  const state = makeSealedRangedArena(seed, rules, [32]);
  const shooter = spawnActor(state, 'archer', 1, 30.5, 32.5);
  const target = spawnActor(state, targetKind, 2, 30.5 + separationTiles, 32.5);
  updateVisibility(state);

  const shooterStats = unitRulesFor(state, 1, 'archer');
  const targetStats = unitRulesFor(state, 2, targetKind);
  const pierceAtk = pierceAttackOf(state, 1, 'archer');
  const pierceArm = pierceArmorOf(state, 2, targetKind);
  const expectedDmg = Math.max(1, pierceAtk - pierceArm);

  // Explicit order ensures the 1v1 benchmark measures pure firing cadence from tick 0;
  // for Archer vs Archer, also keep P1 alive with high HP override? No — let P1 shoot
  // a stationary target so 1v1 TTK is always observed even when P2 would otherwise win!
  // For Archer vs Archer, give shooter normal HP when targetKind === 'militia' and
  // keep target stationary with no return fire in the single-shooter benchmark so
  // every seed yields a complete kill trajectory for TTK & accuracy measurement.
  if (targetKind === 'archer') {
    // Give shooter enough HP to survive the duel in the isolated single-shooter
    // cadence benchmark while keeping target at exact 30 HP (normal Archer HP).
    shooter.hp = 1000;
    shooter.maxHp = 1000;
  }

  applyCommand(state, {
    kind: 'order',
    player: 1,
    entityIds: [shooter.id],
    targetId: target.id,
    target: target.position,
  });

  const shotTicks: number[] = [];
  const hitTicks: number[] = [];
  const strikeDeltas: number[] = [];
  const hpSequence: number[] = [round3(target.hp)];
  const seenProjectiles = new Set<number>();
  let prevTargetHp = target.hp;
  let ttk: number | null = null;

  for (let i = 0; i < 1600 && !target.dead && !shooter.dead; i += 1) {
    stepGame(state);
    for (const proj of state.projectiles) {
      if (proj.shooterId === shooter.id && !seenProjectiles.has(proj.id)) {
        seenProjectiles.add(proj.id);
        shotTicks.push(state.tick);
      }
    }
    if (target.hp < prevTargetHp) {
      hitTicks.push(state.tick);
      strikeDeltas.push(round3(prevTargetHp - Math.max(0, target.hp)));
      hpSequence.push(round3(Math.max(0, target.hp)));
      prevTargetHp = Math.max(0, target.hp);
    }
    if (target.dead && ttk === null) {
      ttk = round3(state.tick * TICK_SECONDS);
    }
  }

  const shotIntervals = shotTicks.slice(1).map((t, idx) => (t - shotTicks[idx]) * TICK_SECONDS);
  const hitIntervals = hitTicks.slice(1).map((t, idx) => (t - hitTicks[idx]) * TICK_SECONDS);
  const nonLethalDeltas = strikeDeltas.length > 1 ? strikeDeltas.slice(0, -1) : strikeDeltas;
  const firstShotSeconds = shotTicks.length > 0 ? round3(shotTicks[0] * TICK_SECONDS) : null;
  const firstHitSeconds = hitTicks.length > 0 ? round3(hitTicks[0] * TICK_SECONDS) : null;
  // Pair first hit with the last shot released prior to it so a first-shot miss
  // does not inflate projectile flight time.
  let flightSeconds: number | null = null;
  if (hitTicks.length > 0 && shotTicks.length > 0) {
    const hTick = hitTicks[0];
    const priorShots = shotTicks.filter((st) => st <= hTick);
    if (priorShots.length > 0) {
      flightSeconds = round3((hTick - priorShots[priorShots.length - 1]) * TICK_SECONDS);
    }
  }
  const shotsFired = shotTicks.length;
  const hitsLanded = hitTicks.length;
  const missCount = Math.max(0, shotsFired - hitsLanded);

  return {
    shooterKind: 'archer',
    targetKind,
    shooterDatId: datIdFor(state, 1, 'archer'),
    targetDatId: datIdFor(state, 2, targetKind),
    rangeTiles: shooterStats.range ?? 4,
    separationTiles,
    shooterHp: shooterStats.hp,
    targetInitialHp: targetStats.hp,
    targetPierceArmor: pierceArm,
    expectedPerArrowDamage: expectedDmg,
    attackReloadSeconds: shooterStats.attackReloadSeconds,
    attackReleaseSeconds: round3(shooterStats.attackReleaseSeconds ?? 0),
    projectileSpeed: shooterStats.projectileSpeed ?? 7,
    accuracyPercent: shooterStats.accuracyPercent ?? 100,
    accuracyDispersion: shooterStats.accuracyDispersion ?? 0,
    shotTicks,
    hitTicks,
    shotsFired,
    hitsLanded,
    missCount,
    empiricalHitRate: shotsFired > 0 ? round3(hitsLanded / shotsFired) : null,
    strikeDeltas,
    perArrowDamage: median(nonLethalDeltas),
    hpSequence,
    firstShotSeconds,
    firstHitSeconds,
    projectileFlightSeconds: flightSeconds,
    meanShotIntervalSeconds: mean(shotIntervals),
    meanHitIntervalSeconds: mean(hitIntervals),
    timeToKillSeconds: ttk,
  };
}

function runArcherEnsemble(seed: number, rules: GameRules, count = 20, separationTiles = 3.0): RangedEnsembleSummary {
  const runs: RangedDuelBenchmark[] = [];
  for (let i = 0; i < count; i += 1) {
    runs.push(runRangedDuelBenchmark(seed + 100 + i, rules, 'archer', separationTiles));
  }
  const ttks = runs.map((r) => r.timeToKillSeconds).filter((v): v is number => v !== null);
  const shots = runs.map((r) => r.shotsFired);
  const hits = runs.map((r) => r.hitsLanded);
  const hitRates = runs.map((r) => r.empiricalHitRate).filter((v): v is number => v !== null);
  const shotInts = runs.map((r) => r.meanShotIntervalSeconds).filter((v): v is number => v !== null);
  const hitInts = runs.map((r) => r.meanHitIntervalSeconds).filter((v): v is number => v !== null);
  const firstHits = runs.map((r) => r.firstHitSeconds).filter((v): v is number => v !== null);
  const flights = runs.map((r) => r.projectileFlightSeconds).filter((v): v is number => v !== null);
  const dmgs = runs.map((r) => r.perArrowDamage).filter((v): v is number => v !== null);

  return {
    seeds: count,
    separationTiles,
    accuracyPercent: runs[0]?.accuracyPercent ?? 100,
    perArrowDamage: median(dmgs),
    meanShotsToKill: mean(shots),
    meanHitsToKill: mean(hits),
    meanEmpiricalHitRate: mean(hitRates),
    meanShotIntervalSeconds: mean(shotInts),
    meanHitIntervalSeconds: mean(hitInts),
    meanFirstHitSeconds: mean(firstHits),
    meanFlightSeconds: mean(flights),
    meanTtkSeconds: mean(ttks),
    medianTtkSeconds: median(ttks),
    minTtkSeconds: ttks.length > 0 ? round3(Math.min(...ttks)) : null,
    maxTtkSeconds: ttks.length > 0 ? round3(Math.max(...ttks)) : null,
  };
}

/**
 * Build the OEL half of the #272/#349 ranged Archer telemetry comparison.
 * Runs the 61-second 5v5 sealed-corridor stream mirroring ranged_fixture.rms
 * + OEL272Ranged.xs alongside 20 Hz tick-level ranged cadence benchmarks.
 */
export function buildOelRangedSamples(options: OelRangedOptions = {}): OelRangedSamples {
  const seed = options.seed ?? 272;
  const seconds = options.seconds ?? 61;
  const rules = options.rules ?? FALLBACK_RULES;
  const rulesOrigin = options.rulesOrigin ?? 'fallback';
  const separationTiles = 3.0;

  const yCoords = [30, 31, 32, 33, 34];
  const state = makeSealedRangedArena(seed, rules, yCoords);

  // Mirror ranged_fixture.rms directly: 5 full-HP (30 HP) P1 Archers at
  // (30.5, 30.5..34.5) facing 5 full-HP (30 HP) P2 Archers at (33.5, 30.5..34.5)
  // across the impassable 2-tile barrier (exact 3.0t straight-line separation),
  // auto-engaging with zero manual orders.
  const p1: Entity[] = yCoords.map((ty) => spawnActor(state, 'archer', 1, 30.5, ty + 0.5));
  const p2: Entity[] = yCoords.map((ty) => spawnActor(state, 'archer', 2, 33.5, ty + 0.5));
  updateVisibility(state);

  const archerDatId = datIdFor(state, 1, 'archer');
  const sampleActor = (actor: Entity): OelRangedActorSample => {
    if (actor.dead) return { id: actor.id, objectId: archerDatId, missing: true };
    return {
      id: actor.id,
      objectId: archerDatId,
      x: round3(actor.position.x),
      y: round3(actor.position.y),
      hp: round3(actor.hp),
      activity: actor.activity,
    };
  };

  const samples: OelRangedSample[] = [];
  for (let second = 0; second < seconds; second += 1) {
    const p1AliveArchers = p1.filter((u) => !u.dead && u.hp > 0).length;
    const p1Kills = p2.filter((u) => u.dead).length;
    samples.push({
      seq: second,
      second: second + 1,
      p1AliveArchers,
      p1InitialArchers: PIN_COUNT,
      p1Kills,
      actors: p1.map(sampleActor),
    });
    if (second < seconds - 1) {
      for (let tick = 0; tick < TICKS_PER_SECOND; tick += 1) stepGame(state);
    }
  }

  return {
    format: OEL_RANGED_FORMAT,
    source: 'oel-sim',
    seed,
    rulesOrigin,
    tickSeconds: TICK_SECONDS,
    seconds,
    separationTiles,
    samples,
    cadence: {
      archer1v1: runRangedDuelBenchmark(seed + 1, rules, 'archer', separationTiles),
      archerMultiSeed1v1: runArcherEnsemble(seed, rules, 20, separationTiles),
      archerVsMilitia: runRangedDuelBenchmark(seed + 2, rules, 'militia', separationTiles),
    },
  };
}

function isMain(): boolean {
  return process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1];
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const value = (name: string): string | undefined => {
    const index = args.indexOf(`--${name}`);
    return index >= 0 ? args[index + 1] : undefined;
  };
  const manifestPath = value('data') ?? 'public/imported/aoe2/manifest.json';
  const useManifest = value('data') !== 'fallback' && existsSync(manifestPath);
  const rules: GameRules = useManifest
    ? rulesFromManifest(JSON.parse(readFileSync(manifestPath, 'utf8')))
    : FALLBACK_RULES;
  const samples = buildOelRangedSamples({
    seed: value('seed') !== undefined ? Number(value('seed')) : undefined,
    seconds: value('seconds') !== undefined ? Number(value('seconds')) : undefined,
    rules,
    rulesOrigin: useManifest ? 'imported' : 'fallback',
  });
  const json = JSON.stringify(samples, null, 2);
  const out = value('out');
  if (out) writeFileSync(out, `${json}\n`);
  else console.log(json);
  const last = samples.samples[samples.samples.length - 1];
  const ens = samples.cadence.archerMultiSeed1v1;
  console.error(
    `oel-ranged-samples: ${samples.samples.length} samples, rules=${samples.rulesOrigin}, `
    + `p1Alive=${last.p1AliveArchers}/${last.p1InitialArchers}, p1Kills=${last.p1Kills}, `
    + `1v1Ensemble(n=${ens.seeds}): dmg=${ens.perArrowDamage}HP reload=${ens.meanShotIntervalSeconds}s `
    + `effInt=${ens.meanHitIntervalSeconds}s hitRate=${ens.meanEmpiricalHitRate} TTK=${ens.meanTtkSeconds}s`
    + (out ? ` -> ${out}` : ''),
  );
}

if (isMain()) {
  await main();
}
