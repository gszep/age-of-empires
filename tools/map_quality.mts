#!/usr/bin/env -S npx tsx
/**
 * #366 measurement slice: map generation quality metrics.
 *
 * For every procedurally generated map in MAPS (baked or surveyed boards are
 * skipped) and seeds 1..N (default 40), deal the board through the real
 * createGame with FALLBACK_RULES and measure, per player:
 *
 *  - counts and nearest distance of gold, stone, forage bushes, herdables,
 *    boar, deer and straggler trees within 12, 20 and 30 tiles of the Town
 *    Center, plus the distance to the nearest forest edge;
 *  - whether a walking route joins the two Town Centers, and its length;
 *  - map-wide shares of walkable land, forest and water, and the relic count;
 *  - any generation failure or exception.
 *
 * Measurement only: this changes no generation behaviour and asserts no
 * acceptance thresholds. Output: <out>/map-quality.json (full per-seed
 * records plus per-map mean/min/max aggregates and asymmetry) and a short
 * <out>/README.md beside it. The same arguments give identical output: no
 * clocks, no randomness of its own, fixed key order, deterministic boards.
 *
 * Run: npx tsx tools/map_quality.mts [--seeds 40] [--out .local/map-quality]
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createGame } from '../src/sim/game';
import { FALLBACK_RULES } from '../src/sim/data';
import { MAPS, isOpenWater } from '../src/sim/mapgen';
import { buildNavGrid, distance, tileOf } from '../src/sim/nav';
import type { Entity, GameState, Point } from '../src/sim/types';
import {
  QUALITY_KINDS, QUALITY_RADII, summarize, worstSeeds, measureRoute,
  layoutSnapshot, metricVariation, closestLayouts,
  type KindQuality, type PlayerQuality, type QualityKind, type SeedQuality,
} from '../src/sim/map-quality';

const args = process.argv.slice(2);
const option = (name: string, fallback: string): string => {
  const at = args.indexOf(`--${name}`);
  return at !== -1 && args[at + 1] !== undefined ? args[at + 1] : fallback;
};
const seedCount = Number(option('seeds', '40'));
if (!Number.isSafeInteger(seedCount) || seedCount < 1) throw new Error('--seeds must be a positive safe integer');
const outDir = option('out', '.local/map-quality');
const digest = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex');
let layouts: { seed: number; cells: string[]; topology: number[] }[] = [];

/** The procedural maps: every entry of MAPS whose board is generated rather
 * than baked or surveyed (src/sim/mapgen.ts:505-537; the baked/surveyed
 * descriptors are painted-proof :513, senlac :524, windsor :533). */
const maps = Object.keys(MAPS).filter(name => MAPS[name].baked === undefined);

const zeroKind = (): KindQuality => ({ within12: 0, within20: 0, within30: 0, nearest: null });

const failedRecord = (seed: number, error: string): SeedQuality => ({
  seed,
  players: {
    1: { kinds: Object.fromEntries(QUALITY_KINDS.map(k => [k, zeroKind()])) as PlayerQuality['kinds'], forestEdge: null },
    2: { kinds: Object.fromEntries(QUALITY_KINDS.map(k => [k, zeroKind()])) as PlayerQuality['kinds'], forestEdge: null },
  },
  path: { exists: false, steps: null, euclidean: null },
  shares: { walkableLand: 0, forest: 0, water: 0 },
  relics: 0,
  error,
});

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function measureSeed(map: string, seed: number): SeedQuality {
  try {
    // The real generator with the fallback ruleset (src/sim/game.ts:124-131);
    // mapgen is deterministic over the seed (checksum-replayed, mapgen.test.ts:385-390).
    const state = createGame(seed, FALLBACK_RULES, undefined, map);
    try {
      return measure(state, seed);
    } catch (error) {
      return failedRecord(seed, `measurement threw: ${message(error)}`);
    }
  } catch (error) {
    return failedRecord(seed, `createGame threw: ${message(error)}`);
  }
}

function measure(state: GameState, seed: number): SeedQuality {
  const tcs = state.entities.filter(e => e.kind === 'town-center');
  const home = tcs.find(e => e.owner === 1);
  const enemy = tcs.find(e => e.owner === 2);
  if (!home || !enemy) throw new Error(`missing town center (home=${!!home}, enemy=${!!enemy})`);

  // Trees: resource entities placed by the generator's `place` handler
  // (src/sim/game.ts:241-246 -> addNode :66). One tree per tile; placements
  // never share a tile (mapgen.test.ts:47-52).
  const treeAt = new Map<number, Entity>();
  for (const tree of state.entities) {
    if (tree.kind !== 'resource' || tree.node !== 'tree') continue;
    const t = tileOf(tree.position);
    treeAt.set(t.y * state.width + t.x, tree);
  }
  const inBoard = (x: number, y: number): boolean =>
    x >= 0 && y >= 0 && x < state.width && y < state.height;

   /** An observable isolation proxy, not generator provenance: a lone tree keeps two clear tiles
   * from every other tree (the ±2 `nearTree` box, mapgen.ts:1255-1262;
   * placed after the woods at mapgen.ts:1269-1283). Woods are grown
   * tile-adjacent (every mask tile is planted, mapgen.ts:1240-1247), so a
    * tree with any other tree in that box is classified as forest. Mirrored
    * centreline pairs and isolated wood remnants can defeat provenance inference. */
  const isStragglerTile = (x: number, y: number): boolean => {
    for (let dy = -2; dy <= 2; dy++) {
      for (let dx = -2; dx <= 2; dx++) {
        if (!dx && !dy) continue;
        if (inBoard(x + dx, y + dy) && treeAt.has((y + dy) * state.width + x + dx)) return false;
      }
    }
    return true;
  };
  const forestTiles = new Set<number>();
  const stragglerTiles = new Set<number>();
  for (const tile of treeAt.keys()) {
    const x = tile % state.width;
    const y = Math.floor(tile / state.width);
    (isStragglerTile(x, y) ? stragglerTiles : forestTiles).add(tile);
  }

  /** A forest-edge tile: a forest tile with a 4-neighbour outside the wood. */
  const isForestEdge = (x: number, y: number): boolean => {
    if (!forestTiles.has(y * state.width + x)) return false;
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
      const nx = x + dx;
      const ny = y + dy;
      if (!inBoard(nx, ny) || !forestTiles.has(ny * state.width + nx)) return true;
    }
    return false;
  };
  const edgeCenters: Point[] = [];
  for (const tile of forestTiles) {
    const x = tile % state.width;
    const y = Math.floor(tile / state.width);
    if (isForestEdge(x, y)) edgeCenters.push({ x: x + 0.5, y: y + 0.5 });
  }
  const forestEdgeDistance = (from: Point): number | null => {
    let best: number | null = null;
    for (const center of edgeCenters) {
      const d = distance(from, center);
      if (best === null || d < best) best = d;
    }
    return best;
  };

  // The opening kinds, as entities: nodes for gold/stone/berries
  // (src/sim/game.ts:66, :241-246; kinds from src/sim/data.ts:577) and animals
  // for sheep/deer/boar (src/sim/game.ts:106-112 via the same handler).
  const byKind = new Map<QualityKind, Entity[]>(
    QUALITY_KINDS.map(kind => [kind, [] as Entity[]]));
  for (const entity of state.entities) {
    if (entity.kind === 'resource' && (entity.node === 'gold'
      || entity.node === 'stone' || entity.node === 'berries')) {
      byKind.get(entity.node)!.push(entity);
    } else if (entity.kind === 'sheep' || entity.kind === 'deer' || entity.kind === 'boar') {
      byKind.get(entity.kind)!.push(entity);
    }
  }
  for (const tile of stragglerTiles) byKind.get('straggler')!.push(treeAt.get(tile)!);

  const kindQuality = (from: Point, entities: Entity[]): KindQuality => {
    const quality = zeroKind();
    for (const entity of entities) {
      const d = distance(from, entity.position); // Euclidean tiles (nav.ts:17)
      if (d <= QUALITY_RADII[0]) quality.within12++;
      if (d <= QUALITY_RADII[1]) quality.within20++;
      if (d <= QUALITY_RADII[2]) quality.within30++;
      if (quality.nearest === null || d < quality.nearest) quality.nearest = d;
    }
    return quality;
  };
  const playerQuality = (center: Point): PlayerQuality => {
    const kinds = {} as Record<QualityKind, KindQuality>;
    for (const kind of QUALITY_KINDS) kinds[kind] = kindQuality(center, byKind.get(kind)!);
    return { kinds, forestEdge: forestEdgeDistance(center) };
  };

  const grid = buildNavGrid(state);
  const path = measureRoute(grid, home.position, enemy.position);
  const snapshot = layoutSnapshot(state);
  const topology = Array.from(grid.blocked);
  layouts.push({ seed, cells: snapshot.cells, topology });

  // Map-wide shares of the whole tile grid. Water is the open-water terrain
  // set (mapgen.ts:49-51; src/sim/data.ts:531); forest is the tiles holding
  // a tree entity (the share the generator's own test reads,
  // mapgen.test.ts:347-350); walkable land is what the land nav grid leaves
  // free and is not water (nav.ts:43-48).
  const total = state.width * state.height;
  let water = 0;
  let walkable = 0;
  for (let i = 0; i < total; i++) {
    if (isOpenWater(state.terrain[i])) water++;
    else if (grid.blocked[i] === 0) walkable++;
  }

  return {
    seed,
    players: { 1: playerQuality(home.position), 2: playerQuality(enemy.position) },
    path,
    mirror: snapshot.mirror,
    layout: { starts: snapshot.starts, full: digest(snapshot.cells), terrain: digest(snapshot.terrain),
      objects: digest(snapshot.objects), topology: digest(topology) },
    shares: { walkableLand: walkable / total, forest: treeAt.size / total, water: water / total },
    relics: state.entities.filter(e => e.kind === 'relic').length, // relics.ts:7; game.ts:251
    error: null,
  };
}

interface MapReport {
  variety: {
    metrics: ReturnType<typeof metricVariation>;
    distinct: Record<string, number>;
    mirrors: Record<string, number>;
    closestFull: ReturnType<typeof closestLayouts>;
    closestTopology: ReturnType<typeof closestLayouts>;
  };
  summary: ReturnType<typeof summarize>;
  worstByAsymmetry: ReturnType<typeof worstSeeds>;
  worstByPathLength: ReturnType<typeof worstSeeds>;
  failures: { seed: number; error: string }[];
  seeds: SeedQuality[];
}

function measureMap(map: string): MapReport {
  layouts = [];
  const seeds = Array.from({ length: seedCount }, (_, i) => measureSeed(map, i + 1));
  const ok = seeds.filter(s => s.error === null);
  return {
    variety: {
      metrics: metricVariation(seeds),
      distinct: Object.fromEntries((['starts', 'full', 'terrain', 'objects', 'topology'] as const)
        .map(key => [key, new Set(ok.map(s => s.layout![key])).size])),
      mirrors: Object.fromEntries((['exact', 'terrain', 'elevation', 'objects'] as const)
        .map(key => [key, ok.filter(s => s.mirror![key]).length])),
      closestFull: closestLayouts(layouts),
      closestTopology: closestLayouts(layouts.map(s => ({ seed: s.seed, cells: s.topology }))),
    },
    summary: summarize(seeds),
    worstByAsymmetry: worstSeeds(seeds, 'asymmetry'),
    worstByPathLength: worstSeeds(seeds, 'pathLength'),
    failures: seeds.filter(s => s.error !== null).map(s => ({ seed: s.seed, error: s.error! })),
    seeds,
  };
}

const fmt = (value: number | null, digits = 2): string =>
  value === null ? '—' : value.toFixed(digits);

function markdownMap(map: string, report: MapReport): string {
  const s = report.summary;
  const row = (label: string, stats: { mean: number | null; min: number | null; max: number | null },
    asym: { mean: number | null; min: number | null; max: number | null }, digits = 2): string =>
    `| ${label} | ${fmt(stats.mean, digits)} | ${fmt(stats.min, digits)} | ${fmt(stats.max, digits)} | ${fmt(asym.max, digits)} |`;
  const lines = [
    `## ${map} (${seedCount} seeds)`,
    '',
    'Per-player opening metrics, pooled over both players: mean / min / max,',
    'and the max absolute player difference (asymmetry).',
    '',
    '| metric | mean | min | max | max asym |',
    '|---|---|---|---|---|',
  ];
  for (const kind of QUALITY_KINDS) {
    lines.push(row(`${kind} nearest (tiles)`, s.perPlayer[`${kind}.nearest`], s.asymmetry[`${kind}.nearest`]));
    lines.push(row(`${kind} within ${QUALITY_RADII[1]}`, s.perPlayer[`${kind}.within${QUALITY_RADII[1]}`], s.asymmetry[`${kind}.within${QUALITY_RADII[1]}`], 1));
  }
  lines.push(row('forest edge (tiles)', s.perPlayer.forestEdge, s.asymmetry.forestEdge));
  lines.push('');
  lines.push('Board-wide metrics, per seed.');
  lines.push('');
  lines.push('| metric | mean | min | max |');
  lines.push('|---|---|---|---|');
  lines.push(`| TC route exists (share of seeds) | ${fmt(s.pathExistsShare.mean, 3)} | ${fmt(s.pathExistsShare.min, 3)} | ${fmt(s.pathExistsShare.max, 3)} |`);
  lines.push(`| route steps (waypoints) | ${fmt(s.perSeed['path.steps'].mean, 1)} | ${fmt(s.perSeed['path.steps'].min, 1)} | ${fmt(s.perSeed['path.steps'].max, 1)} |`);
  lines.push(`| route length (tiles) | ${fmt(s.perSeed['path.euclidean'].mean)} | ${fmt(s.perSeed['path.euclidean'].min)} | ${fmt(s.perSeed['path.euclidean'].max)} |`);
  lines.push(`| walkable land share | ${fmt(s.perSeed['shares.walkableLand'].mean, 4)} | ${fmt(s.perSeed['shares.walkableLand'].min, 4)} | ${fmt(s.perSeed['shares.walkableLand'].max, 4)} |`);
  lines.push(`| forest share | ${fmt(s.perSeed['shares.forest'].mean, 4)} | ${fmt(s.perSeed['shares.forest'].min, 4)} | ${fmt(s.perSeed['shares.forest'].max, 4)} |`);
  lines.push(`| water share | ${fmt(s.perSeed['shares.water'].mean, 4)} | ${fmt(s.perSeed['shares.water'].min, 4)} | ${fmt(s.perSeed['shares.water'].max, 4)} |`);
  lines.push(`| relics | ${fmt(s.perSeed.relics.mean, 2)} | ${fmt(s.perSeed.relics.min, 0)} | ${fmt(s.perSeed.relics.max, 0)} |`);
  lines.push(`| asymmetry score (mixed units) | ${fmt(s.asymmetry.score.mean)} | ${fmt(s.asymmetry.score.min)} | ${fmt(s.asymmetry.score.max)} |`);
  lines.push('');
  lines.push(`Worst seeds by asymmetry: ${report.worstByAsymmetry.map(w => `${w.seed} (${fmt(w.value)})`).join(', ') || '—'}.`);
  const nonzero = Object.entries(s.asymmetry).filter(([key, stats]) => key !== 'score' && stats.max !== null && stats.max > 0);
  lines.push(`Nonzero per-metric asymmetry maxima: ${nonzero.map(([key, stats]) => `${key}=${fmt(stats.max, 4)}`).join(', ') || 'none'}.`,
    'The ranking score uses within-20 counts only; a zero score does not establish symmetry at 12 or 30 tiles.');
  lines.push(`Worst seeds by path length (no route ranks worst): ${report.worstByPathLength.map(w => `${w.seed} (${w.value === null ? 'no route' : fmt(w.value, 1)})`).join(', ') || '—'}.`);
  if (report.failures.length) {
    lines.push('');
    lines.push(`Generation failures: ${report.failures.map(f => `seed ${f.seed}: ${f.error}`).join('; ')}.`);
  }
  const v = report.variety;
  lines.push('', '### Seed variety', '',
    `Distinct start pairs / full layouts / terrain+elevation / object layouts / blocked-tile layouts: ${Object.values(v.distinct).join(' / ')}.`,
    `Exact mirror boards / terrain / elevation / objects: ${Object.values(v.mirrors).join(' / ')} of ${seedCount}.`,
    '', 'Closest pairs (threshold-free near-duplicate ranking; changed aligned tiles / total tiles):');
  for (const [name, pairs] of [['full', v.closestFull], ['topology', v.closestTopology]] as const) {
    lines.push(`- ${name}: ${pairs.map(p => `${p.seeds.join('/')} = ${p.changedTiles} (${fmt(p.changedFraction * 100, 3)}%)`).join('; ') || 'no pairs'}.`);
  }
  lines.push('', 'Across-seed variation (population standard deviation; missing excluded and counted).',
    'Player series are separate, not pooled. Exact numeric distinct counts use unrounded values.',
    '', '| metric | min | max | range | stddev | distinct | missing |',
    '|---|---|---|---|---|---|---|');
  for (const [name, stats] of Object.entries(v.metrics)) {
    lines.push(`| ${name} | ${fmt(stats.min, 4)} | ${fmt(stats.max, 4)} | ${fmt(stats.range, 4)} | ${fmt(stats.stddev, 4)} | ${stats.distinct} | ${stats.missing} |`);
  }
  lines.push('', '| seed | exact mirror | terrain | elevation | objects |', '|---|---|---|---|---|');
  for (const seed of report.seeds) {
    const answer = (value: boolean | undefined) => value === undefined ? 'unmeasured' : value ? 'yes' : 'no';
    lines.push(`| ${seed.seed} | ${answer(seed.mirror?.exact)} | ${answer(seed.mirror?.terrain)} | ${answer(seed.mirror?.elevation)} | ${answer(seed.mirror?.objects)} |`);
  }
  return lines.join('\n');
}

const reports: Record<string, MapReport> = {};
for (const map of maps) reports[map] = measureMap(map);

const report = {
  tool: 'tools/map_quality.mts',
  arguments: { seeds: seedCount, radii: [...QUALITY_RADII], kinds: [...QUALITY_KINDS], maps },
  maps: reports,
};

mkdirSync(outDir, { recursive: true });
writeFileSync(`${outDir}/map-quality.json`, `${JSON.stringify(report, null, 2)}\n`);
writeFileSync(`${outDir}/README.md`, [
  '# Map generation quality metrics (#366)',
  '',
  `Measurement only -- no acceptance thresholds. Boards are dealt by the real`,
  `createGame with the fallback rules for seeds 1..${seedCount} over ${maps.join(', ')};`,
  'full records and every aggregate are in map-quality.json beside this file.',
  '',
  '## Method (how each metric is derived)',
  '',
  '- Board: `createGame(seed, FALLBACK_RULES, undefined, map)` -- the real',
  '  generator (src/sim/game.ts:124), deterministic over the seed',
  '  (checksum-replayed, src/sim/mapgen.test.ts:385-390). Procedural maps are',
  '  the entries of MAPS without a baked board (src/sim/mapgen.ts:505-537);',
  '  baked or surveyed boards (painted-proof, senlac, windsor) are skipped.',
  '- Town Center: each player\'s `town-center` entity position',
  '  (placed at src/sim/game.ts:192). All distances are Euclidean tiles',
  '  (src/sim/nav.ts:17); counts within 12/20/30 count entities at distance',
  '  <= the radius; `nearest` is the map-wide minimum.',
  '- gold / stone / berries: resource entities by node kind (src/sim/game.ts:66,',
  '  placed through the generator handler at src/sim/game.ts:241-246; node',
  '  kinds from src/sim/data.ts:577). sheep / deer / boar: animal entities',
  '  (src/sim/game.ts:106-112).',
  '- straggler trees: a tree with no other tree within the +/-2-tile box the',
  '  generator\'s straggler spacing rule uses (src/sim/mapgen.ts:1255-1267,',
  '  placed at :1269-1283). This is an isolation proxy, NOT placement provenance:',
  '  centreline mirrored pairs or isolated forest remnants can be misclassified.',
  '- forest edge: a forest (non-straggler) tree tile with a 4-neighbour outside',
  '  the wood; the metric is the distance from the Town Center to the nearest',
  '  such tile centre.',
  '- TC route: `measureRoute` uses `buildNavGrid`, a flood fill seeded at',
  '  floor(TC.x+2), floor(TC.y), outside the fallback 4x4 footprint',
  '  (src/sim/mapgen.test.ts:323-343), and `findPath` from that free tile centre.',
  '  Both must reach the goal tile neighbourhood (Chebyshev <=2). The flood',
  '  fill additionally obeys navigation no-corner-cutting (src/sim/nav.ts:383-384).',
  '  A blocked seed reports no route; this is a fixed east-perimeter probe, not',
  '  an exhaustive search of all TC exits. Steps count waypoints; length sums',
  '  segments from the free seed centre, excluding the blocked TC interior.',
  '- shares: water counts the open-water terrain set (src/sim/mapgen.ts:49-51;',
  '  the set is src/sim/data.ts:531); forest counts tiles holding a tree',
  '  entity (the share src/sim/mapgen.test.ts:347-350 reads); walkable land',
  '  counts tiles the land nav grid leaves free that are not water',
  '  (src/sim/nav.ts:43-48).',
  '- relics: entities of kind `relic` (src/sim/relics.ts:7), placed by',
  '  `placeMapRelics` (src/sim/game.ts:251).',
  '- asymmetry: the absolute difference between the two players per metric;',
  '  the per-seed score sums the worst within-20 count difference, the worst',
  '  nearest-distance difference and the forest-edge difference',
  '  (src/sim/map-quality.ts). Failures are recorded per seed.',
  '  The score mixes count and distance units, not tiles alone; incomparable',
  '  distances make it null. JSON retains all bands and missing-value counts.',
  '- Exact mirror: terrain IDs and elevation compared tile-for-tile at x -> width-1-x;',
  '  all entity kind/node/owner/position multisets reflected at x -> width-x,',
  '  swapping players 1/2, preserving Gaia and duplicate multiplicity. No IDs,',
  '  facing, animation or other runtime state. Full layouts combine terrain,',
  '  elevation and this placement inventory; topology is the land nav blocked grid.',
  '- Near duplicates: five closest seed pairs by changed aligned tile fraction,',
  '  separately for full layout and topology. No similarity cutoff or acceptance',
  '  threshold; cosmetic dressing can dominate full-layout distance. Exact duplicates',
  '  are counted by distinct SHA-256 layout fingerprints. No map rotation alignment.',
  '',
  '## Mirroring by construction (base b332ba3)',
  '',
  '- All three maps: starts/units mirror at src/sim/game.ts:187-208.',
  '  Forest trees and their ground mirror at src/sim/mapgen.ts:1240-1247;',
  '  isolated trees at :1269-1278; opening groups at :1518-1559.',
  '- Arabia: mirrored opening woods/resources and ponds (:1140-1186),',
  '  but biome dressing explicitly does NOT mirror (:787-791, :1250-1252).',
  '  Start x varies by seed in src/sim/game.ts:151-155.',
  '- Black Forest: one grown clearing is reflected (:973-1039); the reserved',
  '  straight three-wide road is carved across the centre (:1042-1052).',
  '  Trees reflect the remaining forest mask (:1240-1247).',
  '- Islands: home lands mirror (:1055-1066), but resource islets do not',
  '  (:928-970); their bonus resources are unpaired (:1308-1332), as are fish',
  '  (:1335-1361). Biome dressing is also unmirrored (:1250-1252).',
  '- Relics on every map are independently selected from whole-board candidates',
  '  (src/sim/relic-placement.ts:50-55, :85-103), not mirrored pairs.',
  '  Thus zero opening-resource asymmetry does NOT imply an exact mirror board.',
  '',
  ...maps.flatMap(map => ['', markdownMap(map, reports[map])]),
  '',
  '## Determinism',
  '',
  'The same arguments produce byte-identical output: boards are seeded, the',
  'measurement introduces no randomness or clocks, and JSON keys are written',
  'in fixed order. Verify by re-running and comparing SHA-256 digests;',
  'this generated text does not itself certify that a comparison was performed.',
  '',
].join('\n'));
console.log(`wrote ${outDir}/map-quality.json and ${outDir}/README.md`);
console.log(`maps: ${maps.join(', ')}; seeds 1..${seedCount}`);
for (const map of maps) {
  const r = reports[map];
  console.log(`${map}: failures=${r.failures.length}, `
    + `route share=${fmt(r.summary.pathExistsShare.mean, 3)}, `
    + `worst asymmetry seed=${r.worstByAsymmetry[0]?.seed ?? '—'} (${fmt(r.worstByAsymmetry[0]?.value ?? null)})`);
}
if (Object.values(reports).some(r => r.failures.length)) process.exitCode = 1;
