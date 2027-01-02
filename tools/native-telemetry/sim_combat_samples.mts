/**
 * sim_combat_samples.mts - OEL simulation sampler for the #272 combat,
 * alternate-attack and naval-recoil telemetry comparison.
 *
 * Runs the shared TypeScript simulation headlessly (no browser, no network,
 * no Steam) and emits an 'oel-combat-samples/1' JSON document combining:
 *   1. A 121-second, 1 Hz matched-roster actor stream mirroring OEL272Combat.xs
 *      (p1Kills, two pinned P1 combat actors with role/objectId/pos/HP), and
 *   2. Deterministic #272 alternate-attack & naval-recoil cadence benchmarks
 *      (Militia duel, Long Swordsman alternate-attack + Stop/re-task sequence
 *      retention, Galley recoil cadence, and Cannon Galleon attack-ground).
 *
 * CLI (run via tsx):
 *   npx tsx tools/native-telemetry/sim_combat_samples.mts \
 *     [--seed 272] [--seconds 121] [--roles infantry,infantry] \
 *     [--mode engage|idle] [--data <manifest.json|fallback>] [--out file.json]
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { applyCommand, createGame, stepGame, swingSeconds } from '../../src/sim/game';
import { unitRulesFor } from '../../src/sim/rules';
import { updateVisibility } from '../../src/sim/visibility';
import { FALLBACK_RULES, rulesFromManifest, type GameRules } from '../../src/sim/data';
import type { Entity, GameState, UnitKind } from '../../src/sim/types';

export const OEL_COMBAT_FORMAT = 'oel-combat-samples/1';
export const TICK_SECONDS = 0.05;
const TICKS_PER_SECOND = 20;

export type CombatRole = 'infantry' | 'warship';
export type CombatMode = 'engage' | 'idle';

export interface OelCombatActorSample {
  id: number;
  role: CombatRole;
  objectId: number;
  x?: number;
  y?: number;
  hp?: number;
  activity?: string;
  attackAnimation?: number;
  missing?: boolean;
}

export interface OelCombatSample {
  seq: number;
  second: number;
  p1Kills: number;
  actors: [OelCombatActorSample, OelCombatActorSample];
}

export interface CadenceProbeResult {
  unitKind: string;
  datId: number;
  initialHp: number;
  attackReloadSeconds: number;
  attackReleaseSeconds: number;
  secondAttackReleaseSeconds: number | null;
  hasSecondAttackGraphic: boolean;
  hitTicks: number[];
  strikeDeltas?: number[];
  medianStrikeDamage?: number | null;
  hpSequence?: number[];
  attackAnimations: number[];
  alternationObserved: boolean;
  meanIntervalSeconds: number | null;
  swingSecondsFirst: number | null;
  timeToKillSeconds: number | null;
  stopRetaskPreservesSequence?: boolean;
}

export interface OelCombatSamples {
  format: string;
  source: string;
  seed: number;
  mode: CombatMode;
  roles: [CombatRole, CombatRole];
  rulesOrigin: string;
  tickSeconds: number;
  seconds: number;
  samples: OelCombatSample[];
  cadence: {
    militiaDuel: CadenceProbeResult;
    alternateInfantry: CadenceProbeResult;
    warshipRecoil: CadenceProbeResult;
    cannonGalleon: CadenceProbeResult;
  };
}

export interface OelCombatOptions {
  seed?: number;
  seconds?: number;
  roles?: [CombatRole, CombatRole];
  mode?: CombatMode;
  rules?: GameRules;
  rulesOrigin?: string;
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function makeFlatArena(seed: number, rules: GameRules, water: boolean): GameState {
  const state = createGame(seed, rules);
  state.entities = state.entities.filter((e) => e.kind === 'town-center');
  state.terrain.fill(water ? 23 : 0);
  state.elevation.fill(0);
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
  if (kind === 'militia') return 74;
  if (kind === 'long-swordsman') return 77;
  if (kind === 'galley') return 539;
  if (kind === 'cannon-galleon') return 420;
  return 0;
}

function runMilitiaDuelCadence(seed: number, rules: GameRules): CadenceProbeResult {
  const state = makeFlatArena(seed + 1, rules, false);
  const p1 = spawnActor(state, 'militia', 1, 40.5, 40.5);
  const p2 = spawnActor(state, 'militia', 2, 41.2, 40.5);
  updateVisibility(state);
  const stats = unitRulesFor(state, 1, 'militia');
  applyCommand(state, { kind: 'order', player: 1, entityIds: [p1.id], targetId: p2.id, target: p2.position });
  const hitTicks: number[] = [];
  const strikeDeltas: number[] = [];
  const hpSequence: number[] = [round3(p2.hp)];
  const attackAnimations: number[] = [];
  let prevTargetHp = p2.hp;
  let firstSwing: number | null = null;
  let ttk: number | null = null;
  for (let i = 0; i < 600 && !p2.dead && !p1.dead; i += 1) {
    stepGame(state);
    if (firstSwing === null && p1.activity === 'attacking') {
      const s = swingSeconds(state, p1);
      if (s !== undefined) firstSwing = round3(s);
    }
    if (p2.hp < prevTargetHp) {
      hitTicks.push(state.tick);
      strikeDeltas.push(round3(prevTargetHp - p2.hp));
      hpSequence.push(round3(Math.max(0, p2.hp)));
      attackAnimations.push(p1.attackAnimation ?? 0);
      prevTargetHp = p2.hp;
    }
    if (p2.dead && ttk === null) ttk = round3(state.tick * TICK_SECONDS);
  }
  const intervals = hitTicks.slice(1).map((t, idx) => (t - hitTicks[idx]) * TICK_SECONDS);
  const sortedDeltas = [...strikeDeltas].sort((a, b) => a - b);
  const medianStrikeDamage = sortedDeltas.length > 0
    ? sortedDeltas[Math.floor(sortedDeltas.length / 2)]
    : null;
  return {
    unitKind: 'militia',
    datId: datIdFor(state, 1, 'militia'),
    initialHp: stats.hp,
    attackReloadSeconds: stats.attackReloadSeconds,
    attackReleaseSeconds: stats.attackReleaseSeconds ?? 0,
    secondAttackReleaseSeconds: stats.secondAttackReleaseSeconds ?? null,
    hasSecondAttackGraphic: stats.secondAttackReleaseSeconds !== undefined,
    hitTicks,
    strikeDeltas,
    medianStrikeDamage,
    hpSequence,
    attackAnimations,
    alternationObserved: attackAnimations.includes(0) && attackAnimations.includes(1),
    meanIntervalSeconds: intervals.length > 0
      ? round3(intervals.reduce((a, b) => a + b, 0) / intervals.length)
      : null,
    swingSecondsFirst: firstSwing,
    timeToKillSeconds: ttk,
  };
}

function runAlternateInfantryCadence(seed: number, rules: GameRules): CadenceProbeResult {
  const preferred: UnitKind = rules.units['long-swordsman']?.secondAttackReleaseSeconds !== undefined
    ? 'long-swordsman'
    : 'militia';
  const state = makeFlatArena(seed + 2, rules, false);
  const actor = spawnActor(state, preferred, 1, 40.5, 40.5);
  const dummy = spawnActor(state, 'trade-cart', 2, 41.1, 40.5, 10000);
  updateVisibility(state);
  const stats = unitRulesFor(state, 1, preferred);
  applyCommand(state, { kind: 'order', player: 1, entityIds: [actor.id], targetId: dummy.id, target: dummy.position });
  const hitTicks: number[] = [];
  const attackAnimations: number[] = [];
  let prevHp = dummy.hp;
  let firstSwing: number | null = null;
  for (let i = 0; i < 300 && hitTicks.length < 4; i += 1) {
    stepGame(state);
    if (firstSwing === null && actor.activity === 'attacking') {
      const s = swingSeconds(state, actor);
      if (s !== undefined) firstSwing = round3(s);
    }
    if (dummy.hp < prevHp) {
      hitTicks.push(state.tick);
      attackAnimations.push(actor.attackAnimation ?? 0);
      prevHp = dummy.hp;
    }
  }
  // Check Stop/re-task sequence retention: interrupt during second windup if available.
  let stopRetaskPreservesSequence = false;
  if (stats.secondAttackReleaseSeconds !== undefined) {
    const s2 = makeFlatArena(seed + 3, rules, false);
    const a2 = spawnActor(s2, preferred, 1, 40.5, 40.5);
    const d2 = spawnActor(s2, 'trade-cart', 2, 41.1, 40.5, 10000);
    updateVisibility(s2);
    applyCommand(s2, { kind: 'order', player: 1, entityIds: [a2.id], targetId: d2.id, target: d2.position });
    let sawSecond = false;
    for (let i = 0; i < 200; i += 1) {
      stepGame(s2);
      if (a2.attackAnimation === 1) { sawSecond = true; break; }
    }
    if (sawSecond) {
      applyCommand(s2, { kind: 'stop', player: 1, entityIds: [a2.id] });
      applyCommand(s2, { kind: 'order', player: 1, entityIds: [a2.id], targetId: d2.id, target: d2.position });
      for (let i = 0; i < 120; i += 1) {
        stepGame(s2);
        if (a2.attackAnimation === 0) { stopRetaskPreservesSequence = true; break; }
      }
    }
  }
  const intervals = hitTicks.slice(1).map((t, idx) => (t - hitTicks[idx]) * TICK_SECONDS);
  return {
    unitKind: preferred,
    datId: datIdFor(state, 1, preferred),
    initialHp: stats.hp,
    attackReloadSeconds: stats.attackReloadSeconds,
    attackReleaseSeconds: stats.attackReleaseSeconds ?? 0,
    secondAttackReleaseSeconds: stats.secondAttackReleaseSeconds ?? null,
    hasSecondAttackGraphic: stats.secondAttackReleaseSeconds !== undefined,
    hitTicks,
    attackAnimations,
    alternationObserved: attackAnimations.includes(0) && attackAnimations.includes(1),
    meanIntervalSeconds: intervals.length > 0
      ? round3(intervals.reduce((a, b) => a + b, 0) / intervals.length)
      : null,
    swingSecondsFirst: firstSwing,
    timeToKillSeconds: null,
    stopRetaskPreservesSequence,
  };
}

function runWarshipRecoilCadence(seed: number, rules: GameRules, kind: 'galley' | 'cannon-galleon'): CadenceProbeResult {
  const state = makeFlatArena(seed + (kind === 'galley' ? 4 : 5), rules, true);
  const ship = spawnActor(state, kind, 1, 40.5, 40.5);
  const target = kind === 'galley' ? spawnActor(state, 'transport-ship', 2, 44.5, 40.5, 10000) : null;
  updateVisibility(state);
  const stats = unitRulesFor(state, 1, kind);
  if (kind === 'galley' && target) {
    applyCommand(state, { kind: 'order', player: 1, entityIds: [ship.id], targetId: target.id, target: target.position });
  } else {
    applyCommand(state, { kind: 'attack-ground', player: 1, entityIds: [ship.id], target: { x: 48.5, y: 40.5 } });
  }
  const hitTicks: number[] = [];
  const attackAnimations: number[] = [];
  const seenProjectiles = new Set<number>();
  let firstSwing: number | null = null;
  const maxTicks = kind === 'cannon-galleon' ? 500 : 300;
  const targetCount = kind === 'cannon-galleon' ? 2 : 4;
  for (let i = 0; i < maxTicks && hitTicks.length < targetCount; i += 1) {
    stepGame(state);
    if (firstSwing === null && ship.activity === 'attacking') {
      const s = swingSeconds(state, ship);
      if (s !== undefined) firstSwing = round3(s);
    }
    for (const proj of state.projectiles) {
      if (proj.shooterId === ship.id && !seenProjectiles.has(proj.id)) {
        seenProjectiles.add(proj.id);
        hitTicks.push(state.tick);
        attackAnimations.push(ship.attackAnimation ?? 0);
      }
    }
  }
  const intervals = hitTicks.slice(1).map((t, idx) => (t - hitTicks[idx]) * TICK_SECONDS);
  return {
    unitKind: kind,
    datId: datIdFor(state, 1, kind),
    initialHp: stats.hp,
    attackReloadSeconds: stats.attackReloadSeconds,
    attackReleaseSeconds: stats.attackReleaseSeconds ?? 0,
    secondAttackReleaseSeconds: stats.secondAttackReleaseSeconds ?? null,
    hasSecondAttackGraphic: stats.secondAttackReleaseSeconds !== undefined,
    hitTicks,
    attackAnimations,
    alternationObserved: attackAnimations.includes(0) && attackAnimations.includes(1),
    meanIntervalSeconds: intervals.length > 0
      ? round3(intervals.reduce((a, b) => a + b, 0) / intervals.length)
      : null,
    swingSecondsFirst: firstSwing,
    timeToKillSeconds: null,
  };
}

/**
 * Build the OEL half of the #272 combat comparison. Runs both the 121-frame
 * matched-roster stream (mirroring OEL272Combat.xs) and the deterministic
 * alternate-attack / naval-recoil cadence suite.
 */
export function buildOelCombatSamples(options: OelCombatOptions = {}): OelCombatSamples {
  const seed = options.seed ?? 272;
  const seconds = options.seconds ?? 121;
  const roles: [CombatRole, CombatRole] = options.roles ?? ['infantry', 'infantry'];
  const mode: CombatMode = options.mode ?? 'engage';
  const rules = options.rules ?? FALLBACK_RULES;
  const rulesOrigin = options.rulesOrigin ?? 'fallback';

  const hasWater = roles.includes('warship');
  const state = makeFlatArena(seed, rules, false);
  if (hasWater) {
    // Split arena: west half land (0), east half water (23) so infantry and warships coexist cleanly.
    const w = state.map.width;
    const h = state.map.height;
    for (let y = 0; y < h; y += 1) {
      for (let x = Math.floor(w / 2); x < w; x += 1) {
        state.terrain[y * w + x] = 23;
      }
    }
  }

  const isInfantryPit = !hasWater && mode === 'engage';
  let pinned: [Entity, Entity];
  const enemies: Entity[] = [];

  if (isInfantryPit) {
    // Mirror combat_fixture.rms directly: 5 full-HP (40 HP) P1 Militia vs 5
    // full-HP (40 HP) P2 Militia face-to-face ~2.0t apart, auto-engaging with
    // zero artificial HP handicap or manual click orders; Slots 0 & 1 pin P1's
    // first two Militia just like OEL272Combat.xs.
    const p1 = [
      spawnActor(state, 'militia', 1, 32.1, 32.6),
      spawnActor(state, 'militia', 1, 32.9, 34.5),
      spawnActor(state, 'militia', 1, 30.5, 32.5),
      spawnActor(state, 'militia', 1, 32.5, 30.5),
      spawnActor(state, 'militia', 1, 30.5, 34.5),
    ];
    pinned = [p1[0], p1[1]];
    enemies.push(
      spawnActor(state, 'militia', 2, 34.1, 32.6),
      spawnActor(state, 'militia', 2, 34.9, 34.5),
      spawnActor(state, 'militia', 2, 34.1, 30.5),
      spawnActor(state, 'militia', 2, 36.0, 32.5),
      spawnActor(state, 'militia', 2, 34.9, 36.3),
    );
    updateVisibility(state);
  } else {
    const spawnForRole = (role: CombatRole, slot: number): Entity => {
      const kind: UnitKind = role === 'warship' ? 'galley' : 'militia';
      const x = role === 'warship' ? Math.floor(state.map.width / 2) + 8 : 30 + slot * 3;
      const y = 30 + slot * 4;
      return spawnActor(state, kind, 1, x, y);
    };

    pinned = [spawnForRole(roles[0], 0), spawnForRole(roles[1], 1)];
    if (mode === 'engage') {
      for (let slot = 0; slot < 2; slot += 1) {
        const role = roles[slot];
        const actor = pinned[slot];
        const enemyKind: UnitKind = role === 'warship' ? 'galley' : 'militia';
        const enemy = spawnActor(
          state,
          enemyKind,
          2,
          actor.position.x + (role === 'warship' ? 4.0 : 1.5),
          actor.position.y,
          role === 'warship' ? 60 : 30,
        );
        enemies.push(enemy);
      }
    }
    updateVisibility(state);

    if (mode === 'engage') {
      for (let slot = 0; slot < 2; slot += 1) {
        applyCommand(state, {
          kind: 'order',
          player: 1,
          entityIds: [pinned[slot].id],
          targetId: enemies[slot].id,
          target: enemies[slot].position,
        });
      }
    }
  }

  const sampleActor = (actor: Entity, role: CombatRole): OelCombatActorSample => {
    const datId = datIdFor(state, 1, actor.kind as UnitKind);
    if (actor.dead) return { id: actor.id, role, objectId: datId, missing: true };
    return {
      id: actor.id,
      role,
      objectId: datId,
      x: round3(actor.position.x),
      y: round3(actor.position.y),
      hp: round3(actor.hp),
      activity: actor.activity,
      attackAnimation: actor.attackAnimation ?? 0,
    };
  };

  const samples: OelCombatSample[] = [];
  for (let second = 0; second < seconds; second += 1) {
    const p1Kills = enemies.filter((e) => e.dead).length;
    samples.push({
      seq: second,
      second: second + 1,
      p1Kills,
      actors: [sampleActor(pinned[0], roles[0]), sampleActor(pinned[1], roles[1])],
    });
    if (second < seconds - 1) {
      for (let tick = 0; tick < TICKS_PER_SECOND; tick += 1) stepGame(state);
    }
  }

  return {
    format: OEL_COMBAT_FORMAT,
    source: 'oel-sim',
    seed,
    mode,
    roles,
    rulesOrigin,
    tickSeconds: TICK_SECONDS,
    seconds,
    samples,
    cadence: {
      militiaDuel: runMilitiaDuelCadence(seed, rules),
      alternateInfantry: runAlternateInfantryCadence(seed, rules),
      warshipRecoil: runWarshipRecoilCadence(seed, rules, 'galley'),
      cannonGalleon: runWarshipRecoilCadence(seed, rules, 'cannon-galleon'),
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
  const rolesRaw = value('roles');
  const roles = rolesRaw
    ? (rolesRaw.split(',').slice(0, 2) as [CombatRole, CombatRole])
    : undefined;
  const mode = (value('mode') as CombatMode | undefined) ?? 'engage';
  const samples = buildOelCombatSamples({
    seed: value('seed') !== undefined ? Number(value('seed')) : undefined,
    seconds: value('seconds') !== undefined ? Number(value('seconds')) : undefined,
    roles,
    mode,
    rules,
    rulesOrigin: useManifest ? 'imported' : 'fallback',
  });
  const json = JSON.stringify(samples, null, 2);
  const out = value('out');
  if (out) writeFileSync(out, `${json}\n`);
  else console.log(json);
  const last = samples.samples[samples.samples.length - 1];
  console.error(
    `oel-combat-samples: ${samples.samples.length} samples, mode=${samples.mode}, roles=${samples.roles.join(',')}, `
    + `rules=${samples.rulesOrigin}, p1Kills=${last.p1Kills}, militiaTTK=${samples.cadence.militiaDuel.timeToKillSeconds}s`
    + (out ? ` -> ${out}` : ''),
  );
}

if (isMain()) {
  await main();
}
