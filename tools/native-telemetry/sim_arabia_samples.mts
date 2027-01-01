/**
 * sim_arabia_samples.mts - OEL Arabia v5 opening-geometry sampler for the
 * unified native-telemetry flywheel (counterpart to OEL349ArabiaProbe.xs).
 *
 * Generates real OEL Arabia v5 boards across a deterministic seed panel and
 * measures the exact same TC-relative Euclidean distances & within-band
 * cluster counts as validate_arabia.mjs / ARABIA_DE_OPENING_BOUNDS.
 *
 * CLI (run via tsx):
 *   npx tsx tools/native-telemetry/sim_arabia_samples.mts \
 *     [--seeds 1,2,3,7,9] [--data <manifest.json|fallback>] [--out file.json]
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createGame } from '../../src/sim/game';
import { FALLBACK_RULES, rulesFromManifest, type GameRules } from '../../src/sim/data';
import { ARABIA_DE_OPENING_BOUNDS } from '../playtest-sweep/lib.mjs';

export const OEL_ARABIA_FORMAT = 'oel-arabia-samples/1';
export const DEFAULT_ARABIA_SEEDS = [1, 2, 3, 7, 9];

export interface OelArabiaSeedSample {
  seed: number;
  tc: { x: number; y: number };
  stragglerCount: number;
  treeDist5: number[];
  woodlineDist: number | null;
  sheepCount: number;
  sheepDist: number | null;
  berryCount: number;
  berryDist: number | null;
  goldCount: number;
  goldDist: number | null;
  stoneCount: number;
  stoneDist: number | null;
  stragglersOk: boolean;
  bandsOk: { sheep: boolean; berries: boolean; gold: boolean; stone: boolean };
  allInBounds: boolean;
}

export interface OelArabiaSamples {
  format: string;
  source: string;
  rulesOrigin: string;
  seeds: number[];
  bounds: typeof ARABIA_DE_OPENING_BOUNDS;
  samples: OelArabiaSeedSample[];
  summary: {
    totalSeeds: number;
    seedsInBounds: number;
    allSeedsInBounds: boolean;
    stragglerMin: number;
    stragglerMean: number;
    nearestMeans: {
      sheep: number | null;
      berries: number | null;
      gold: number | null;
      stone: number | null;
      woodline: number | null;
    };
  };
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function meanOrNull(values: (number | null)[]): number | null {
  const valid = values.filter((v): v is number => v !== null && Number.isFinite(v));
  if (valid.length === 0) return null;
  return round3(valid.reduce((a, b) => a + b, 0) / valid.length);
}

function inBand(value: number | null, [lo, hi]: readonly [number, number]): boolean {
  return value !== null && Number.isFinite(value) && value >= lo && value <= hi;
}

export function buildOelArabiaSamples(options: {
  seeds?: number[];
  rules?: GameRules;
  rulesOrigin?: string;
} = {}): OelArabiaSamples {
  const seeds = options.seeds ?? DEFAULT_ARABIA_SEEDS;
  const rules = options.rules ?? FALLBACK_RULES;
  const rulesOrigin = options.rulesOrigin ?? 'fallback';
  const bounds = ARABIA_DE_OPENING_BOUNDS;

  const samples: OelArabiaSeedSample[] = [];
  for (const seed of seeds) {
    const state = createGame(seed, rules, undefined, 'arabia');
    const tc = state.entities.find((e) => e.owner === 1 && e.kind === 'town-center');
    if (!tc) throw new Error(`no P1 town center on Arabia seed ${seed}`);
    const distOf = (e: { position: { x: number; y: number } }) =>
      Math.hypot(e.position.x - tc.position.x, e.position.y - tc.position.y);

    const live = state.entities.filter((e) => !e.dead);
    const treeDists = live
      .filter((e) => e.kind === 'resource' && e.node === 'tree' && (e.remaining ?? 1) > 0)
      .map(distOf)
      .sort((a, b) => a - b);
    const stragglerCount = treeDists.filter((d) => d <= 8.0).length;
    const beyondTrees = treeDists.filter((d) => d > 8.0);
    const woodlineDist = beyondTrees.length > 0 ? round3(beyondTrees[0]) : null;

    const scan = (pred: (e: (typeof live)[number]) => boolean, outerBand: number) => {
      const ds = live.filter(pred).map(distOf).sort((a, b) => a - b);
      return {
        dist: ds.length > 0 ? round3(ds[0]) : null,
        count: ds.filter((d) => d <= outerBand).length,
      };
    };
    const sheep = scan((e) => e.kind === 'sheep' || e.kind === 'llama' || e.kind === 'turkey', bounds.sheep[1]);
    const berries = scan((e) => e.kind === 'resource' && e.node === 'berries', bounds.berries[1]);
    const gold = scan((e) => e.kind === 'resource' && e.node === 'gold', bounds.gold[1]);
    const stone = scan((e) => e.kind === 'resource' && e.node === 'stone', bounds.stone[1]);

    const stragglersOk = stragglerCount >= bounds.minStragglersWithin8;
    const bandsOk = {
      sheep: inBand(sheep.dist, bounds.sheep as [number, number]),
      berries: inBand(berries.dist, bounds.berries as [number, number]),
      gold: inBand(gold.dist, bounds.gold as [number, number]),
      stone: inBand(stone.dist, bounds.stone as [number, number]),
    };
    samples.push({
      seed,
      tc: { x: round3(tc.position.x), y: round3(tc.position.y) },
      stragglerCount,
      treeDist5: treeDists.slice(0, 5).map(round3),
      woodlineDist,
      sheepCount: sheep.count,
      sheepDist: sheep.dist,
      berryCount: berries.count,
      berryDist: berries.dist,
      goldCount: gold.count,
      goldDist: gold.dist,
      stoneCount: stone.count,
      stoneDist: stone.dist,
      stragglersOk,
      bandsOk,
      allInBounds: stragglersOk && bandsOk.sheep && bandsOk.berries && bandsOk.gold && bandsOk.stone,
    });
  }

  const seedsInBounds = samples.filter((s) => s.allInBounds).length;
  return {
    format: OEL_ARABIA_FORMAT,
    source: 'oel-sim',
    rulesOrigin,
    seeds,
    bounds,
    samples,
    summary: {
      totalSeeds: samples.length,
      seedsInBounds,
      allSeedsInBounds: seedsInBounds === samples.length,
      stragglerMin: Math.min(...samples.map((s) => s.stragglerCount)),
      stragglerMean: round3(samples.reduce((a, s) => a + s.stragglerCount, 0) / samples.length),
      nearestMeans: {
        sheep: meanOrNull(samples.map((s) => s.sheepDist)),
        berries: meanOrNull(samples.map((s) => s.berryDist)),
        gold: meanOrNull(samples.map((s) => s.goldDist)),
        stone: meanOrNull(samples.map((s) => s.stoneDist)),
        woodline: meanOrNull(samples.map((s) => s.woodlineDist)),
      },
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
  const seedsRaw = value('seeds');
  const seeds = seedsRaw
    ? seedsRaw.split(',').map((s) => Number(s.trim())).filter((n) => Number.isFinite(n))
    : undefined;
  const samples = buildOelArabiaSamples({
    seeds,
    rules,
    rulesOrigin: useManifest ? 'imported' : 'fallback',
  });
  const json = JSON.stringify(samples, null, 2);
  const out = value('out');
  if (out) writeFileSync(out, `${json}\n`);
  else console.log(json);
  console.error(
    `oel-arabia-samples: ${samples.summary.seedsInBounds}/${samples.summary.totalSeeds} seeds IN BOUNDS, `
    + `rules=${samples.rulesOrigin}` + (out ? ` -> ${out}` : ''),
  );
}

if (isMain()) {
  await main();
}
