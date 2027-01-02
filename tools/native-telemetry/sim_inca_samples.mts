/**
 * sim_inca_samples.mts - OEL simulation sampler for Suite 5: Dark Age Inca
 * opening telemetry (issues #322, #349; counterpart to OEL322IncaProbe.xs).
 *
 * Launches a real 1v1 Dark Age Inca (P1 = incas, P2 = britons) match via
 * `launchHumanGame` on Arabia using OEL's owned manifest rules (or an explicit
 * synthetic fallback when `--data fallback` is requested) and records 31
 * one-second frames (seq 0..30, ticks 0..30s) covering:
 *   - initial Food/Wood/Gold/Stone resources and starting Population Headroom
 *     (TC = +5, Inca House = +10, Inca Settlement = +10);
 *   - Andean Town Center position, ID, and HP;
 *   - starting Villager count, IDs, and TC-relative distances/angles;
 *   - starting Llama (#322 item 3: DAT 305/1963) count, ID, owner, spawn
 *     distance/angle from TC, HP, speed, and LOS;
 *   - starting Champi Scout (DAT 2550, infantry class 906) ID, stats (HP,
 *     attack, armor, speed, LOS, reload), and spawn distance/angle from TC.
 *
 * CLI (run via tsx):
 *   npx tsx tools/native-telemetry/sim_inca_samples.mts \
 *     [--seed 1] [--seeds 1,2,3,7,9] [--data <manifest.json|fallback>] [--out file.json]
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { launchHumanGame } from '../../src/launch-game';
import { stepGame } from '../../src/sim/game';
import { buildingRulesFor, unitRulesFor } from '../../src/sim/rules';
import { FALLBACK_RULES, rulesFromManifest, type ContentManifest, type GameRules } from '../../src/sim/data';
import type { Entity, GameState, UnitKind } from '../../src/sim/types';

export const OEL_INCA_FORMAT = 'oel-inca-samples/1';
export const TICK_SECONDS = 0.05;
const TICKS_PER_SECOND = 20;
export const DEFAULT_INCA_SEED = 1;
export const DEFAULT_SEED_PANEL = [1, 2, 3, 7, 9];
const INCA_CIV_ID = 21;
const LLAMA_KINDS = new Set(['dat-unit-305', 'dat-unit-1963', 'llama']);

export interface OelIncaVillagerSlot {
  id: number;
  objectId: number;
  x: number;
  y: number;
  distFromTc: number;
  angleDeg: number | null;
}

export interface OelIncaSample {
  seq: number;
  second: number;
  p1Civ: number;
  civilizationKey: string;
  resources: { food: number; wood: number; gold: number; stone: number };
  population: {
    current: number;
    headroom: number;
    totalCap: number;
    tcPopSupport: number;
    housePopSupport: number;
    settlementPopSupport: number;
  };
  tc: {
    status: number;
    id: number;
    objectId: number;
    x: number;
    y: number;
    hp: number;
  };
  villagers: {
    count: number;
    slots: OelIncaVillagerSlot[];
  };
  llama: {
    p1LivestockCount: number;
    count: number;
    id: number;
    objectId: number;
    owner: number;
    x: number;
    y: number;
    distFromTc: number;
    angleDeg: number | null;
    hp: number;
    speed: number;
    los: number;
  };
  scout: {
    count: number;
    id: number;
    objectId: number;
    unitClass: number;
    x: number;
    y: number;
    distFromTc: number;
    angleDeg: number | null;
    hp: number;
    maxHp: number;
    shownAttack: number;
    meleeAttack: number;
    meleeArmor: number;
    pierceArmor: number;
    speed: number;
    los: number;
    reloadTime: number;
  };
}

export interface OelIncaSeedSnapshot {
  seed: number;
  llamaObjectId: number | null;
  llamaDistFromTc: number | null;
  llamaAngleDeg: number | null;
  scoutObjectId: number | null;
  scoutDistFromTc: number | null;
  villagerCount: number;
  villagerMeanDist: number | null;
}

export interface OelIncaSamples {
  format: string;
  source: string;
  seed: number;
  rulesOrigin: string;
  tickSeconds: number;
  seconds: number;
  samples: OelIncaSample[];
  seedPanel: OelIncaSeedSnapshot[];
}

export interface OelIncaOptions {
  seed?: number;
  seedPanel?: number[];
  rules?: GameRules;
  rulesOrigin?: string;
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function angleDeg(tc: Entity | undefined, e: Entity): number | null {
  if (!tc) return null;
  return round3((Math.atan2(e.position.y - tc.position.y, e.position.x - tc.position.x) * 180) / Math.PI);
}

function distTo(tc: Entity | undefined, e: Entity): number {
  if (!tc) return -1;
  return round3(Math.hypot(e.position.x - tc.position.x, e.position.y - tc.position.y));
}

/** Minimal synthetic Inca ruleset used ONLY when `--data fallback` is requested
 * or `public/imported/aoe2/manifest.json` is absent in an open-content CI run. */
export function buildFallbackIncaRules(): GameRules {
  const baseCiv = { ...structuredClone(FALLBACK_RULES.civilization), key: 'britons' };
  const llamaDefs = {
    'dat-unit-305': {
      id: 305, category: 'animal' as const, class: 58, hitPoints: 7,
      collision: [0.3, 0.3] as [number, number], lineOfSight: 3,
      speedTilesPerSecond: 0.7, storage: { food: 100 }, foodDecayPerSecond: 0.25,
    },
    'dat-unit-1963': {
      id: 1963, category: 'animal' as const, class: 58, hitPoints: 7,
      collision: [0.3, 0.3] as [number, number], lineOfSight: 3,
      speedTilesPerSecond: 0.7, storage: { food: 100 }, foodDecayPerSecond: 0.25,
    },
  };
  const manifest: ContentManifest = {
    civilization: baseCiv,
    entities: { ...llamaDefs },
    civilizations: {
      incas: {
        civilization: {
          ...baseCiv,
          key: 'incas',
          name: 'Incas',
          displayName: 'Inca',
          datIndex: INCA_CIV_ID,
          startingScout: 'dat-unit-2550',
        },
        entities: {
          ...llamaDefs,
          barracks: {
            id: 12,
            hitPoints: 1200,
            collision: [1.5, 1.5],
            lineOfSight: 6,
          },
          'dat-unit-2550': {
            id: 2550,
            category: 'unit',
            class: 6,
            hitPoints: 35,
            collision: [0.2, 0.2],
            lineOfSight: 5,
            speedTilesPerSecond: 1.0,
            cost: { food: 50, gold: 25 },
            train: { buildingId: 12, seconds: 42, button: 1 },
            combat: {
              attacks: [{ class: 4, amount: 3 }, { class: 29, amount: 3 }],
              armors: [{ class: 4, amount: 0 }, { class: 3, amount: 2 }],
              reloadSeconds: 2.0,
            },
          },
          settlement: {
            id: 2556,
            category: 'building',
            hitPoints: 1000,
            collision: [1, 1],
            lineOfSight: 6,
            cost: { wood: 100 },
            build: { builderId: 83, seconds: 35, button: 2 },
            popSupport: 5,
            accepts: ['wood', 'gold', 'stone'],
          },
        },
        civilizationBonuses: {
          treeEffectId: 3,
          teamEffectId: 4,
          nodes: {
            '495': {
              key: 'automatic-495',
              automatic: true,
              requiredTechs: [],
              requiredTechCount: 0,
              effects: [
                { unit: 'house', attribute: 'populationSupport', operation: 'add', amount: 5 },
                { unit: 'settlement', attribute: 'populationSupport', operation: 'add', amount: 5 },
              ],
            },
            '639': { key: 'automatic-639', automatic: true, requiredTechs: [], requiredTechCount: 0, effects: [] },
            '307': {
              key: 'automatic-307',
              automatic: true,
              requiredTechs: [],
              requiredTechCount: 1,
              triggeredByBuildings: ['town-center'],
              effects: [],
            },
            '730': {
              key: 'automatic-730',
              automatic: true,
              requiredTechs: [639, 307],
              requiredTechCount: 2,
              effects: [
                { resource: 'spawnCap', operation: 'set', amount: 1 },
                {
                  spawn: { units: ['dat-unit-305', 'dat-unit-1963'], building: 'town-center', count: 1 },
                  operation: 'set',
                  amount: 1,
                },
              ],
            },
          },
        },
      },
    },
  };
  return rulesFromManifest(manifest);
}

function datIdOfUnit(state: GameState, kind: UnitKind): number {
  const stats = unitRulesFor(state, 1, kind);
  if (typeof stats.datId === 'number') return stats.datId;
  if (kind === 'villager') return 83;
  if (kind === 'scout-cavalry') return 448;
  const m = /^dat-unit-(\d+)$/.exec(kind);
  return m ? Number(m[1]) : 0;
}

function armorForClass(armors: readonly { class: number; amount: number }[] | undefined, cls: number): number {
  if (!armors) return 0;
  const hit = armors.find((a) => a.class === cls);
  return hit ? hit.amount : 0;
}

function attackForClass(attacks: readonly { class: number; amount: number }[] | undefined, cls: number): number {
  if (!attacks) return 0;
  const hit = attacks.find((a) => a.class === cls);
  return hit ? hit.amount : 0;
}

function xsClassFromDatClass(datClass: number | undefined): number {
  if (datClass === 6) return 906;
  if (datClass === 47) return 947;
  return typeof datClass === 'number' ? 900 + datClass : -1;
}

function sampleIncaState(state: GameState, seq: number): OelIncaSample {
  const p1 = state.players[1];
  const live = state.entities.filter((e) => !e.dead);
  const tc = live.find((e) => e.owner === 1 && e.kind === 'town-center');

  const tcPop = buildingRulesFor(state, 1, 'town-center').popSupport;
  const housePop = buildingRulesFor(state, 1, 'house').popSupport;
  const settlementPop = buildingRulesFor(state, 1, 'settlement').popSupport;

  const vils = live
    .filter((e) => e.owner === 1 && e.kind === 'villager')
    .sort((a, b) => a.id - b.id);
  const vilSlots: OelIncaVillagerSlot[] = vils.slice(0, 4).map((v) => ({
    id: v.id,
    objectId: datIdOfUnit(state, v.kind as UnitKind),
    x: round3(v.position.x),
    y: round3(v.position.y),
    distFromTc: distTo(tc, v),
    angleDeg: angleDeg(tc, v),
  }));

  const p1Livestock = live.filter((e) => e.owner === 1 && (LLAMA_KINDS.has(e.kind) || e.kind === 'sheep'));
  const llamas = live.filter((e) => {
    if (!LLAMA_KINDS.has(e.kind)) return false;
    if (e.owner === 1) return true;
    return e.owner === 0 && tc !== undefined && distTo(tc, e) <= 16;
  });
  llamas.sort((a, b) => (b.owner - a.owner) || (distTo(tc, a) - distTo(tc, b)));
  const llama = llamas[0];
  const llamaRules = llama ? unitRulesFor(state, 1, llama.kind as UnitKind) : null;

  const scoutCandidates = live.filter((e) => {
    if (e.owner !== 1) return false;
    if (e.kind === 'dat-unit-2550' || e.kind === 'scout-cavalry') return true;
    const u = (state.rules.civilizations?.incas?.units ?? state.rules.units)[e.kind as UnitKind];
    return u?.datClass === 6 || u?.datClass === 47;
  });
  const scout = scoutCandidates[0];
  const scoutRules = scout ? unitRulesFor(state, 1, scout.kind as UnitKind) : null;
  const meleeAtk = scoutRules ? attackForClass(scoutRules.attacks, 4) : -1;

  return {
    seq,
    second: seq + 1,
    p1Civ: INCA_CIV_ID,
    civilizationKey: p1.civilization,
    resources: {
      food: round3(p1.food),
      wood: round3(p1.wood),
      gold: round3(p1.gold),
      stone: round3(p1.stone),
    },
    population: {
      current: p1.population,
      headroom: Math.max(0, p1.populationCap - p1.population),
      totalCap: p1.populationCap,
      tcPopSupport: tcPop,
      housePopSupport: housePop,
      settlementPopSupport: settlementPop,
    },
    tc: tc
      ? {
          status: 1,
          id: tc.id,
          objectId: 109,
          x: round3(tc.position.x),
          y: round3(tc.position.y),
          hp: round3(tc.hp),
        }
      : { status: 0, id: -1, objectId: -1, x: -1, y: -1, hp: -1 },
    villagers: {
      count: vils.length,
      slots: vilSlots,
    },
    llama: llama && llamaRules
      ? {
          p1LivestockCount: p1Livestock.length,
          count: llamas.length,
          id: llama.id,
          objectId: datIdOfUnit(state, llama.kind as UnitKind),
          owner: llama.owner,
          x: round3(llama.position.x),
          y: round3(llama.position.y),
          distFromTc: distTo(tc, llama),
          angleDeg: angleDeg(tc, llama),
          hp: round3(llama.hp),
          speed: round3(llamaRules.speed),
          los: round3(llamaRules.lineOfSight),
        }
      : {
          p1LivestockCount: p1Livestock.length,
          count: 0,
          id: -1,
          objectId: -1,
          owner: -1,
          x: -1,
          y: -1,
          distFromTc: -1,
          angleDeg: null,
          hp: -1,
          speed: -1,
          los: -1,
        },
    scout: scout && scoutRules
      ? {
          count: scoutCandidates.length,
          id: scout.id,
          objectId: datIdOfUnit(state, scout.kind as UnitKind),
          unitClass: xsClassFromDatClass(scoutRules.datClass),
          x: round3(scout.position.x),
          y: round3(scout.position.y),
          distFromTc: distTo(tc, scout),
          angleDeg: angleDeg(tc, scout),
          hp: round3(scout.hp),
          maxHp: round3(scout.maxHp),
          shownAttack: round3(meleeAtk),
          meleeAttack: round3(meleeAtk),
          meleeArmor: round3(armorForClass(scoutRules.armors, 4)),
          pierceArmor: round3(armorForClass(scoutRules.armors, 3)),
          speed: round3(scoutRules.speed),
          los: round3(scoutRules.lineOfSight),
          reloadTime: round3(scoutRules.attackReloadSeconds),
        }
      : {
          count: 0,
          id: -1,
          objectId: -1,
          unitClass: -1,
          x: -1,
          y: -1,
          distFromTc: -1,
          angleDeg: null,
          hp: -1,
          maxHp: -1,
          shownAttack: -1,
          meleeAttack: -1,
          meleeArmor: -1,
          pierceArmor: -1,
          speed: -1,
          los: -1,
          reloadTime: -1,
        },
  };
}

export function buildOelIncaSamples(options: OelIncaOptions = {}): OelIncaSamples {
  const seed = options.seed ?? DEFAULT_INCA_SEED;
  const panelSeeds = options.seedPanel ?? DEFAULT_SEED_PANEL;
  const hasInca = Boolean(options.rules?.civilizations?.incas);
  const rules = hasInca ? options.rules! : buildFallbackIncaRules();
  const rulesOrigin = options.rulesOrigin ?? (hasInca ? 'imported' : 'fallback');

  const { state } = launchHumanGame(
    { map: 'arabia', seed, civilizations: { 1: 'incas', 2: 'britons' } },
    rules,
    [1],
  );

  const samples: OelIncaSample[] = [];
  const totalFrames = 31;
  for (let seq = 0; seq < totalFrames; seq += 1) {
    samples.push(sampleIncaState(state, seq));
    if (seq < totalFrames - 1) {
      for (let t = 0; t < TICKS_PER_SECOND; t += 1) stepGame(state);
    }
  }

  const seedPanel: OelIncaSeedSnapshot[] = panelSeeds.map((panelSeed) => {
    const { state: s } = launchHumanGame(
      { map: 'arabia', seed: panelSeed, civilizations: { 1: 'incas', 2: 'britons' } },
      rules,
      [1],
    );
    const snap = sampleIncaState(s, 0);
    const vDists = snap.villagers.slots.map((v) => v.distFromTc);
    return {
      seed: panelSeed,
      llamaObjectId: snap.llama.id >= 0 ? snap.llama.objectId : null,
      llamaDistFromTc: snap.llama.id >= 0 ? snap.llama.distFromTc : null,
      llamaAngleDeg: snap.llama.angleDeg,
      scoutObjectId: snap.scout.id >= 0 ? snap.scout.objectId : null,
      scoutDistFromTc: snap.scout.id >= 0 ? snap.scout.distFromTc : null,
      villagerCount: snap.villagers.count,
      villagerMeanDist: vDists.length > 0 ? round3(vDists.reduce((a, b) => a + b, 0) / vDists.length) : null,
    };
  });

  return {
    format: OEL_INCA_FORMAT,
    source: 'oel-sim',
    seed,
    rulesOrigin,
    tickSeconds: TICK_SECONDS,
    seconds: totalFrames,
    samples,
    seedPanel,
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
    : buildFallbackIncaRules();
  const seedsRaw = value('seeds');
  const seedPanel = seedsRaw
    ? seedsRaw.split(',').map((s) => Number(s.trim())).filter((n) => Number.isFinite(n))
    : undefined;
  const samples = buildOelIncaSamples({
    seed: value('seed') !== undefined ? Number(value('seed')) : undefined,
    seedPanel,
    rules,
    rulesOrigin: useManifest ? 'imported' : 'fallback',
  });
  const json = JSON.stringify(samples, null, 2);
  const out = value('out');
  if (out) writeFileSync(out, `${json}\n`);
  else console.log(json);
  console.error(
    `oel-inca-samples: ${samples.samples.length} samples, panel=${samples.seedPanel.length} seeds, rules=${samples.rulesOrigin}`
    + (out ? ` -> ${out}` : ''),
  );
}

if (isMain()) {
  await main();
}
