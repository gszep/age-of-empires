/**
 * Pure aggregation helpers for the #366 map generation quality measurement
 * slice. Pure record aggregation, placement comparison and navigation probes
 * are fixture-tested here; real `createGame` sampling and entity scans live
 * in tools/map_quality.mts.
 *
 * No acceptance thresholds live here or anywhere in this slice: it only
 * summarises what the generator dealt (#366 is measurement, not policy).
 */

import { rulesForPlayer } from './civilizations';
import { armyWalkSteps } from './mapgen';
import { buildNavGrid, distance, findPath, isBlocked, type NavGrid } from './nav';
import type { GameState, PlayerId, Point } from './types';

/** Distance bands, in tiles, measured from the Town Center (task #366). */
export const QUALITY_RADII = [12, 20, 30] as const;
export type QualityRadius = (typeof QUALITY_RADII)[number];

/** The opening resources the task names, in report order. `straggler` is a
 * lone tree (see tools/map_quality.mts for the isolation rule). */
export const QUALITY_KINDS = ['gold', 'stone', 'berries', 'sheep', 'boar', 'deer', 'straggler'] as const;
export type QualityKind = (typeof QUALITY_KINDS)[number];

/** Count of one resource kind within each band plus the distance to the
 * nearest instance anywhere on the board (null when the map dealt none). */
export interface KindQuality {
  within12: number;
  within20: number;
  within30: number;
  nearest: number | null;
}

/** One player's measured opening. */
export interface PlayerQuality {
  kinds: Record<QualityKind, KindQuality>;
  /** Distance from the Town Center to the nearest forest-edge tile, or null
   * when the board has no forest at all. */
  forestEdge: number | null;
}

/** Everything measured for one generated board. */
export interface SeedQuality {
  seed: number;
  players: { 1: PlayerQuality; 2: PlayerQuality };
  /** A walking route between the two Town Centers. */
  path: { exists: boolean; steps: number | null; euclidean: number | null };
  /** Map-wide shares of the whole tile grid, each in 0..1. */
  shares: { walkableLand: number; forest: number; water: number };
  /** Relics on the board. */
  relics: number;
  /** Generation failure message, or null when the board was dealt. */
  error: string | null;
  mirror?: { terrain: boolean; elevation: boolean; objects: boolean; exact: boolean };
  layout?: { starts: string; full: string; terrain: string; objects: string; topology: string };
}

export interface MetricStats {
  mean: number | null;
  min: number | null;
  max: number | null;
}

/** Every flat metric path of a player record, in fixed report order. */
export function playerMetricPaths(): string[] {
  const paths: string[] = [];
  for (const kind of QUALITY_KINDS) {
    for (const radius of QUALITY_RADII) paths.push(`${kind}.within${radius}`);
    paths.push(`${kind}.nearest`);
  }
  paths.push('forestEdge');
  return paths;
}

function metricValue(record: PlayerQuality, path: string): number | null {
  const [head, tail] = path.split('.');
  if (head === 'forestEdge') return record.forestEdge;
  const kind = record.kinds[head as QualityKind];
  if (!kind) return null;
  if (tail === 'nearest') return kind.nearest;
  return kind[tail as `within${QualityRadius}`];
}

/** Absolute player difference for one metric path. Both sides missing counts
 * as no difference (0); one side missing is reported as null and excluded
 * from means and the asymmetry score rather than being invented. */
export function metricAsymmetry(record: SeedQuality, path: string): number | null {
  const a = metricValue(record.players[1], path);
  const b = metricValue(record.players[2], path);
  if (a === null && b === null) return 0;
  if (a === null || b === null) return null;
  return Math.abs(a - b);
}

/**
 * The per-seed asymmetry score (mixed count/distance units): the worst mid-band count
 * difference (`within20`), the worst nearest-distance difference and the
 * forest-edge difference, summed. Any incomparable term makes it null.
 */
export function asymmetryScore(record: SeedQuality): number | null {
  if (record.error !== null || playerMetricPaths().some(p => metricAsymmetry(record, p) === null)) return null;
  const worstCount = Math.max(...QUALITY_KINDS.map(k => metricAsymmetry(record, `${k}.within20`) ?? 0));
  const worstNearest = Math.max(...QUALITY_KINDS.map(k => metricAsymmetry(record, `${k}.nearest`) ?? 0));
  const forestEdge = metricAsymmetry(record, 'forestEdge') ?? 0;
  return worstCount + worstNearest + forestEdge;
}

/** Fallback TC: seed at the free east perimeter, not inside its 4x4 footprint
 * (mapgen.test.ts:323-343). Match nav.ts's no-corner-cutting rule. A partial
 * findPath is not proof of a connection. Length starts at the free seed centre,
 * excluding the blocked TC interior and ending at a goal-neighbourhood tile. */
export function measureRoute(grid: NavGrid, from: Point, to: Point): SeedQuality['path'] {
  const sx = Math.floor(from.x + 2), sy = Math.floor(from.y);
  const gx = Math.floor(to.x), gy = Math.floor(to.y);
  const missing = { exists: false, steps: null, euclidean: null };
  const free = (x: number, y: number) => x >= 0 && y >= 0 && x < grid.width && y < grid.height
    && !grid.blocked[y * grid.width + x];
  if (!free(sx, sy)) return missing;
  const seen = new Uint8Array(grid.width * grid.height);
  const queue = [sy * grid.width + sx];
  seen[queue[0]] = 1;
  let reached = false;
  for (let q = 0; q < queue.length; q++) {
    const i = queue[q], x = i % grid.width, y = Math.floor(i / grid.width);
    if (Math.abs(x - gx) <= 2 && Math.abs(y - gy) <= 2) { reached = true; break; }
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      if ((!dx && !dy) || !free(x + dx, y + dy)) continue;
      if (dx && dy && (!free(x + dx, y) || !free(x, y + dy))) continue;
      const next = (y + dy) * grid.width + x + dx;
      if (!seen[next]) { seen[next] = 1; queue.push(next); }
    }
  }
  if (!reached) return missing;
  const start = { x: sx + 0.5, y: sy + 0.5 };
  const path = findPath(grid, start, to);
  const last = path?.at(-1);
  if (!last || Math.abs(Math.floor(last.x) - gx) > 2 || Math.abs(Math.floor(last.y) - gy) > 2) return missing;
  let length = 0, previous = start;
  for (const waypoint of path!) { length += distance(previous, waypoint); previous = waypoint; }
  return { exists: true, steps: path!.length, euclidean: length };
}

/** Canonical placement inventory, independent of entity ids/insertion order.
 * Reflect exact coordinates (TCs sit on corners), swap owners 1/2, keep Gaia.
 * No facing/HP/appearance comparison: this measures placement, not full state. */
export function layoutSnapshot(state: Pick<GameState, 'width' | 'height' | 'terrain' | 'elevation' | 'entities'>) {
  const { width, height } = state;
  const objects = (reflect: boolean) => state.entities.map(e => JSON.stringify([
    e.kind, e.node ?? null, reflect && e.owner ? 3 - e.owner : e.owner,
    reflect ? width - e.position.x : e.position.x, e.position.y,
  ])).sort();
  const placed = objects(false);
  const at: string[][] = Array.from({ length: width * height }, () => []);
  for (const e of state.entities) {
    const x = Math.floor(e.position.x), y = Math.floor(e.position.y);
    if (x < 0 || y < 0 || x >= width || y >= height) throw new Error('object outside board');
    at[y * width + x].push(JSON.stringify([e.kind, e.node ?? null, e.owner, e.position.x, e.position.y]));
  }
  const terrain = state.terrain.map((t, i) => JSON.stringify([t, state.elevation[i] ?? 0]));
  const cells = terrain.map((t, i) => JSON.stringify([t, at[i].sort()]));
  const mirrored = (values: number[]) => values.every((v, i) =>
    v === values[Math.floor(i / width) * width + width - 1 - i % width]);
  const mirror = {
    terrain: mirrored(state.terrain), elevation: mirrored(state.elevation),
    objects: JSON.stringify(placed) === JSON.stringify(objects(true)),
  };
  const starts = JSON.stringify(state.entities.filter(e => e.kind === 'town-center')
    .map(e => [e.owner, e.position.x, e.position.y]).sort((a, b) => a[0] - b[0]));
  return { cells, terrain, objects: placed, starts, mirror: { ...mirror, exact: mirror.terrain && mirror.elevation && mirror.objects } };
}

export function variation(values: (number | null)[]) {
  const present = values.filter((v): v is number => v !== null);
  const s = stats(present);
  return { ...s, samples: present.length, missing: values.length - present.length,
    distinct: new Set(present).size,
    range: s.min === null || s.max === null ? null : s.max - s.min,
    stddev: s.mean === null ? null : Math.sqrt(present.reduce((sum, v) => sum + (v - s.mean!) ** 2, 0) / present.length) };
}

/** Per-player series, not pooled: between-player differences cannot masquerade
 * as across-seed variation. Missing measurements remain explicitly missing. */
export function metricVariation(records: SeedQuality[]) {
  const ok = records.filter(r => r.error === null);
  const series: Record<string, ReturnType<typeof variation>> = {};
  for (const p of [1, 2] as const) for (const path of playerMetricPaths()) {
    series[`p${p}.${path}`] = variation(ok.map(r => metricValue(r.players[p], path)));
  }
  for (const path of playerMetricPaths()) series[`asymmetry.${path}`] = variation(ok.map(r => metricAsymmetry(r, path)));
  series['asymmetry.score'] = variation(ok.map(asymmetryScore));
  for (const field of ['walkableLand', 'forest', 'water'] as const) series[`shares.${field}`] = variation(ok.map(r => r.shares[field]));
  for (const field of ['steps', 'euclidean'] as const) series[`path.${field}`] = variation(ok.map(r => r.path[field]));
  series['path.exists'] = variation(ok.map(r => +r.path.exists));
  series.relics = variation(ok.map(r => r.relics));
  return series;
}

/** Threshold-free near-duplicate diagnostic: the closest K seed pairs by
 * aligned tile mismatch fraction; no rotations, translations or pass/fail.
 * Identical pairs are included. Compare topology separately from dressing. */
export function closestLayouts(layouts: { seed: number; cells: readonly (string | number)[] }[], count = 5) {
  const pairs: { seeds: number[]; changedTiles: number; changedFraction: number }[] = [];
  for (let a = 0; a < layouts.length; a++) for (let b = a + 1; b < layouts.length; b++) {
    const x = layouts[a], y = layouts[b];
    if (x.cells.length !== y.cells.length) throw new Error('layout dimensions differ');
    const changedTiles = x.cells.reduce<number>((sum, cell, i) => sum + +(cell !== y.cells[i]), 0);
    pairs.push({ seeds: [x.seed, y.seed].sort((a, b) => a - b), changedTiles,
      changedFraction: changedTiles / x.cells.length });
  }
  return pairs.sort((a, b) => a.changedFraction - b.changedFraction || a.seeds[0] - b.seeds[0] || a.seeds[1] - b.seeds[1]).slice(0, count);
}

function stats(values: number[]): MetricStats {
  if (!values.length) return { mean: null, min: null, max: null };
  let sum = 0;
  let min = values[0];
  let max = values[0];
  for (const value of values) {
    sum += value;
    if (value < min) min = value;
    if (value > max) max = value;
  }
  return { mean: sum / values.length, min, max };
}

/** Per-map aggregate: mean, minimum and maximum of every per-player metric
 * (pooled over both players), of every per-seed metric, and of every
 * per-metric player asymmetry. */
export interface MapSummary {
  perPlayer: Record<string, MetricStats>;
  perSeed: Record<string, MetricStats>;
  asymmetry: Record<string, MetricStats>;
  /** Share of seeds whose two Town Centers have a walking route. */
  pathExistsShare: MetricStats;
}

export function summarize(records: SeedQuality[]): MapSummary {
  const ok = records.filter(r => r.error === null);
  const perPlayer: Record<string, MetricStats> = {};
  for (const path of playerMetricPaths()) {
    const values: number[] = [];
    for (const record of ok) {
      for (const player of [1, 2] as const) {
        const value = metricValue(record.players[player], path);
        if (value !== null) values.push(value);
      }
    }
    perPlayer[path] = stats(values);
  }
  const seedValues = (pick: (r: SeedQuality) => number | null): MetricStats =>
    stats(ok.map(pick).filter((v): v is number => v !== null));
  const perSeed: Record<string, MetricStats> = {
    'shares.walkableLand': seedValues(r => r.shares.walkableLand),
    'shares.forest': seedValues(r => r.shares.forest),
    'shares.water': seedValues(r => r.shares.water),
    relics: seedValues(r => r.relics),
    'path.steps': seedValues(r => r.path.steps),
    'path.euclidean': seedValues(r => r.path.euclidean),
  };
  const asymmetry: Record<string, MetricStats> = {};
  for (const path of playerMetricPaths()) {
    asymmetry[path] = stats(ok.map(r => metricAsymmetry(r, path)).filter((v): v is number => v !== null));
  }
  asymmetry.score = stats(ok.map(r => asymmetryScore(r)).filter((v): v is number => v !== null));
  return {
    perPlayer,
    perSeed,
    asymmetry,
    pathExistsShare: stats(ok.map(r => (r.path.exists ? 1 : 0))),
  };
}

export interface WorstSeed {
  seed: number;
  /** The ranking key: asymmetry score, or path steps (null when no route). */
  value: number | null;
  error: string | null;
}

/** The `count` seeds with the highest key, ties broken by ascending seed so
 * the list is a pure function of the records. Missing paths rank as worst
 * (Infinity); failed boards rank by asymmetry score only when present. */
export function worstSeeds(
  records: SeedQuality[],
  by: 'asymmetry' | 'pathLength',
  count = 5,
): WorstSeed[] {
  const key = (record: SeedQuality): number => {
    if (by === 'asymmetry') return record.error === null ? (asymmetryScore(record) ?? -Infinity) : -Infinity;
    if (record.path.exists) return record.path.steps ?? Infinity;
    return record.error === null ? Infinity : -Infinity;
  };
  return [...records]
    .sort((a, b) => key(b) - key(a) || a.seed - b.seed)
    .slice(0, count)
    .map(record => ({
      seed: record.seed,
      value: by === 'asymmetry' ? asymmetryScore(record) : record.path.steps,
      error: record.error,
    }));
}

// ---------------------------------------------------------------------------
// Five-seat army boards (#374/#366)

/** Exclusive opening, measured by the larger of TC distance and walking
 * steps (including the work face). A nearby object behind a long detour
 * is not an opening resource. */
export interface ArmySeatQuality extends PlayerQuality {
  seat: PlayerId;
  /** Include secondary groups outside the three opening bands. */
  kinds: Record<QualityKind, KindQuality & { reachable: number }>;
}

/** Everything measured for one generated army board. */
export interface ArmyBoardQuality {
  seats: ArmySeatQuality[];
  /** The smallest straight-line Town Center separation on the board, in tiles. */
  minSeparation: number;
  /** One walking route per further seat from the first seat's Town Center:
   * a connected match, not sealed pens. `steps` is the found path's length;
   * `exists` is false when no route or no path confirms the flood fill. */
  routes: { seat: PlayerId; exists: boolean; steps: number | null }[];
  /** Generation failure message, or null when the board was dealt. */
  error: string | null;
}

/**
 * Measure the dealt board, not the generator's group records. Attribute
 * each live resource to its unique nearest Town Center, then test access
 * on the final villager grid. Ties and unreachable objects credit nobody.
 */
export function armyBoardQuality(state: GameState): ArmyBoardQuality {
  const { width } = state;
  const centers = state.entities
    .filter(e => e.kind === 'town-center' && e.owner !== 0 && !e.dead)
    .sort((a, b) => a.owner - b.owner)
    .map(e => ({ seat: e.owner as PlayerId, at: e.position }));
  const inBoard = (x: number, y: number): boolean =>
    x >= 0 && y >= 0 && x < state.width && y < state.height;
  // The straggler isolation proxy and forest-edge definition, as in
  // tools/map_quality.mts: a lone tree keeps the +/-2 box clear of other
  // trees, and a forest-edge tile has a 4-neighbour outside the wood.
  const treeAt = new Set<number>();
  for (const entity of state.entities) {
    if (entity.kind !== 'resource' || entity.node !== 'tree' || entity.dead) continue;
    treeAt.add(Math.floor(entity.position.y) * width + Math.floor(entity.position.x));
  }
  const isStragglerTile = (x: number, y: number): boolean => {
    for (let dy = -2; dy <= 2; dy++) {
      for (let dx = -2; dx <= 2; dx++) {
        if (!dx && !dy) continue;
        if (inBoard(x + dx, y + dy) && treeAt.has((y + dy) * width + x + dx)) return false;
      }
    }
    return true;
  };
  const seats: ArmySeatQuality[] = centers.map(({ seat }) => {
    const kinds = {} as ArmySeatQuality['kinds'];
    for (const kind of QUALITY_KINDS) {
      kinds[kind] = { within12: 0, within20: 0, within30: 0, nearest: null, reachable: 0 };
    }
    return { seat, kinds, forestEdge: null };
  });
  const walks = centers.map(({ seat, at }) => {
    const grid = buildNavGrid(state, undefined, seat, rulesForPlayer(state, seat).units.villager.terrainRestriction);
    return { grid, steps: armyWalkSteps(grid, at) };
  });
  for (const entity of state.entities) {
    if (entity.dead || entity.owner !== 0 || (entity.amount ?? 0) <= 0) continue;
    const kind = entity.kind === 'resource' ? entity.node : entity.kind;
    if (kind !== 'tree' && kind !== 'berries' && kind !== 'gold' && kind !== 'stone'
      && kind !== 'sheep' && kind !== 'deer' && kind !== 'boar') continue;
    const x = Math.floor(entity.position.x), y = Math.floor(entity.position.y);
    if (!inBoard(x, y)) continue;
    const tile = y * width + x;
    let owner = -1, best = Infinity;
    for (const [i, { at }] of centers.entries()) {
      const d = (at.x - entity.position.x) ** 2 + (at.y - entity.position.y) ** 2;
      if (d < best) { owner = i; best = d; }
      else if (d === best) owner = -1;
    }
    if (owner === -1) continue;
    const { grid, steps } = walks[owner];
    if (steps[tile] < 0 || (entity.kind !== 'resource' && grid.blocked[tile])) continue;
    const d = Math.max(Math.sqrt(best), steps[tile]);
    const seat = seats[owner];
    if (kind === 'tree' && !isStragglerTile(x, y)) {
      // Only a reachable cardinal work face can have a step count.
      seat.forestEdge = Math.min(seat.forestEdge ?? Infinity, d);
      continue;
    }
    const quality = seat.kinds[kind === 'tree' ? 'straggler' : kind];
    quality.reachable++;
    if (d <= QUALITY_RADII[0]) quality.within12++;
    if (d <= QUALITY_RADII[1]) quality.within20++;
    if (d <= QUALITY_RADII[2]) quality.within30++;
    quality.nearest = Math.min(quality.nearest ?? Infinity, d);
  }
  let minSeparation = Infinity;
  for (let i = 0; i < centers.length; i++) {
    for (let j = i + 1; j < centers.length; j++) {
      minSeparation = Math.min(minSeparation, distance(centers[i].at, centers[j].at));
    }
  }
  // Confirm actual routes between the same free east-side spawn tiles.
  // A partial findPath ending short of a sealed goal is not a connection.
  const east = (p: Point) => ({ x: Math.floor(p.x) + 2.5, y: Math.floor(p.y) + 0.5 });
  const routes: ArmyBoardQuality['routes'] = [];
  for (const { seat, at } of centers.slice(1)) {
    const { grid, steps } = walks[0];
    const goal = east(at), gx = Math.floor(goal.x), gy = Math.floor(goal.y);
    const reached = !isBlocked(grid, gx, gy) && steps[gy * width + gx] >= 0;
    const path = reached ? findPath(grid, east(centers[0].at), goal) : undefined;
    const last = path?.at(-1);
    const exists = last?.x === goal.x && last.y === goal.y;
    routes.push({ seat, exists, steps: exists ? path!.length : null });
  }
  return { seats, minSeparation, routes, error: null };
}
