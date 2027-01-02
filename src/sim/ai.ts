import type { BuildingKind, Command, EntityKind, PlayerId, Point, ResourceKind, UnitKind } from './types';
import { BUILDING_RESTRICTION, FALLBACK_RULES, isAnimal, isBuilding, isFishKind, isUnit, LAND_RESTRICTION, terrainAllows } from './data';
import { isOpenWater } from './mapgen';
import { decodeObservedTerrain } from '../protocol/terrain';
import { distance } from './nav';
import type { SimulationObservation } from './observe';
import { DOCK_WOOD, FISHING_SHIP_WOOD, FISH_SEARCH, fishingWater, fishingDockSite, fishingOrders, fishingProducer, plannedWood, type FishingWater } from './ai-fishing';
import { CASTLE_STONE, RAM_GOLD, RAM_WOOD, SIEGE_WORKSHOP_WOOD, TREBUCHET_BUDGET, enemyWonderDeadline, observedEnemy, siegePlan } from './ai-siege';

const OBSERVATION_ROUNDING_MARGIN = 0.005 + 1e-6;
const OBS_CELL_SHIFT = 2; // 4x4 tile spatial buckets
const FALLBACK_BUILDING_HX: Record<string, number> = {};
const FALLBACK_BUILDING_HY: Record<string, number> = {};
const FALLBACK_NODE_R: Record<string, number> = {};
let MAX_FALLBACK_OBS_HX = 0.5 + OBSERVATION_ROUNDING_MARGIN;
let MAX_FALLBACK_OBS_HY = 0.5 + OBSERVATION_ROUNDING_MARGIN;
for (const [kind, b] of Object.entries(FALLBACK_RULES.buildings)) {
  const hx = b.footprint ? b.footprint.x : b.radius;
  const hy = b.footprint ? b.footprint.y : b.radius;
  FALLBACK_BUILDING_HX[kind] = hx;
  FALLBACK_BUILDING_HY[kind] = hy;
  if (hx + OBSERVATION_ROUNDING_MARGIN > MAX_FALLBACK_OBS_HX) MAX_FALLBACK_OBS_HX = hx + OBSERVATION_ROUNDING_MARGIN;
  if (hy + OBSERVATION_ROUNDING_MARGIN > MAX_FALLBACK_OBS_HY) MAX_FALLBACK_OBS_HY = hy + OBSERVATION_ROUNDING_MARGIN;
}
for (const [node, n] of Object.entries(FALLBACK_RULES.nodes)) {
  FALLBACK_NODE_R[node] = n.radius;
  if (n.radius + OBSERVATION_ROUNDING_MARGIN > MAX_FALLBACK_OBS_HX) MAX_FALLBACK_OBS_HX = n.radius + OBSERVATION_ROUNDING_MARGIN;
  if (n.radius + OBSERVATION_ROUNDING_MARGIN > MAX_FALLBACK_OBS_HY) MAX_FALLBACK_OBS_HY = n.radius + OBSERVATION_ROUNDING_MARGIN;
}

let siteObsX = new Float64Array(2048);
let siteObsY = new Float64Array(2048);
let siteObsHX = new Float64Array(2048);
let siteObsHY = new Float64Array(2048);
let siteObsNext = new Int32Array(2048);
let siteCellHead = new Int32Array(16384).fill(-1);
let siteTouchedCells = new Int32Array(4096);
let siteTouchedCount = 0;
let siteGridOwner: object | undefined;

/** Observation-only zero-allocation RLE terrain + lazy flat spatial-grid
 * placement screen matching `observedBuildingSites(observation)` bit-for-bit:
 * small spot lists (<= 12 terrain-passing checks, e.g. FARM_SPOTS/HOUSE_SPOTS)
 * scan entities directly with a 2-branch bounding reject; larger searches
 * (camp fans / fallbackSite) promote lazily to a reusable 4x4 Int32Array grid (#438). */
export function fastObservedBuildingSites(observation: SimulationObservation) {
  const { mapWidth: width, mapHeight: height, terrain } = observation;
  if (!terrain || !Number.isInteger(width) || !Number.isInteger(height)
    || width <= 0 || height <= 0 || terrain.length !== height) {
    return () => false;
  }
  const validatedRows = new Uint8Array(height); // 0 = unchecked, 1 = valid, 2 = invalid
  // Per-decision prefix ends: placement fans revisit the same rows, often
  // near the far edge of a large explored map. Validate once, then seek the
  // first intersecting run instead of walking every preceding run each time.
  const rowEnds: (number[] | undefined)[] = new Array(height);
  const validateRow = (y: number): boolean => {
    const st = validatedRows[y];
    if (st === 1) return true;
    if (st === 2) return false;
    const rowRuns = terrain[y];
    const ends = new Array<number>(rowRuns.length);
    let x = 0;
    for (let i = 0, rLen = rowRuns.length; i < rLen; i++) {
      const [length, tile, level] = rowRuns[i];
      if (!Number.isInteger(length) || length < 1 || x + length > width
        || !Number.isInteger(tile) || tile < -1 || !Number.isFinite(level)) {
        validatedRows[y] = 2;
        return false;
      }
      x += length;
      ends[i] = x;
    }
    if (x !== width) { validatedRows[y] = 2; return false; }
    validatedRows[y] = 1;
    rowEnds[y] = ends;
    return true;
  };

  const obsEntities = observation.entities;
  const obsMemory = observation.memory;
  const fallbackBuildings = FALLBACK_RULES.buildings;
  const gridOwner = {};
  let gridBuilt = false;
  let gridCols = 0;
  let gridRows = 0;
  let maxObsHX = 0;
  let maxObsHY = 0;
  let obstacleCheckCalls = 0;

  const ensureSpatialGrid = () => {
    if (gridBuilt && siteGridOwner === gridOwner) return;
    gridBuilt = true;
    siteGridOwner = gridOwner;
    const maxObs = obsEntities.length + obsMemory.length;
    if (siteObsX.length < maxObs) {
      let cap = siteObsX.length * 2;
      while (cap < maxObs) cap *= 2;
      siteObsX = new Float64Array(cap);
      siteObsY = new Float64Array(cap);
      siteObsHX = new Float64Array(cap);
      siteObsHY = new Float64Array(cap);
      siteObsNext = new Int32Array(cap);
    }
    gridCols = (width >> OBS_CELL_SHIFT) + 2;
    gridRows = (height >> OBS_CELL_SHIFT) + 2;
    const gridCells = gridCols * gridRows;
    if (siteCellHead.length < gridCells) {
      siteCellHead = new Int32Array(gridCells).fill(-1);
      siteTouchedCount = 0;
    } else if (siteTouchedCount > 0) {
      for (let i = 0; i < siteTouchedCount; i++) siteCellHead[siteTouchedCells[i]] = -1;
      siteTouchedCount = 0;
    }
    const obsX = siteObsX, obsY = siteObsY, obsHX = siteObsHX, obsHY = siteObsHY, obsNext = siteObsNext;
    const cellHead = siteCellHead;
    let obsCount = 0;
    const sources: readonly (readonly {
      kind: SimulationObservation['entities'][number]['kind'];
      x: number;
      y: number;
      node?: SimulationObservation['entities'][number]['node'];
    }[])[] = [obsEntities, obsMemory];
    for (let s = 0; s < 2; s++) {
      const list = sources[s];
      for (let i = 0, len = list.length; i < len; i++) {
        const e = list[i];
        const ex = e.x, ey = e.y;
        let hx: number;
        let hy: number;
        if (e.kind === 'resource') {
          const r = (e.node ? FALLBACK_NODE_R[e.node] : undefined) ?? 0.5;
          const x2 = ex * 2, y2 = ey * 2;
          const margin = ((x2 | 0) === x2 && (y2 | 0) === y2) ? 0 : OBSERVATION_ROUNDING_MARGIN;
          hx = r + margin;
          hy = r + margin;
        } else {
          const bhx = FALLBACK_BUILDING_HX[e.kind];
          if (bhx === undefined) continue;
          const x2 = ex * 2, y2 = ey * 2;
          const margin = ((x2 | 0) === x2 && (y2 | 0) === y2) ? 0 : OBSERVATION_ROUNDING_MARGIN;
          hx = bhx + margin;
          hy = FALLBACK_BUILDING_HY[e.kind] + margin;
        }
        const idx = obsCount++;
        obsX[idx] = ex;
        obsY[idx] = ey;
        obsHX[idx] = hx;
        obsHY[idx] = hy;
        if (hx > maxObsHX) maxObsHX = hx;
        if (hy > maxObsHY) maxObsHY = hy;
        const cx = Math.max(0, Math.min(gridCols - 1, Math.floor(ex) >> OBS_CELL_SHIFT));
        const cy = Math.max(0, Math.min(gridRows - 1, Math.floor(ey) >> OBS_CELL_SHIFT));
        const cell = cy * gridCols + cx;
        const prev = cellHead[cell];
        if (prev === -1) {
          if (siteTouchedCount === siteTouchedCells.length) {
            const grown = new Int32Array(siteTouchedCells.length * 2);
            grown.set(siteTouchedCells);
            siteTouchedCells = grown;
          }
          siteTouchedCells[siteTouchedCount++] = cell;
        }
        obsNext[idx] = prev;
        cellHead[cell] = idx;
      }
    }
  };

  const dispose = () => {
    if (siteGridOwner === gridOwner && siteTouchedCount > 0) {
      const cellHead = siteCellHead;
      for (let i = 0; i < siteTouchedCount; i++) cellHead[siteTouchedCells[i]] = -1;
      siteTouchedCount = 0;
    }
    if (siteGridOwner === gridOwner) siteGridOwner = undefined;
  };

  const check = (kind: BuildingKind, at: Point): boolean => {
    const rule = fallbackBuildings[kind];
    const fp = rule.footprint;
    const hx = fp ? fp.x : rule.radius;
    const hy = fp ? fp.y : rule.radius;
    const ax = at.x, ay = at.y;
    if (ax - hx < 0 || ay - hy < 0 || ax + hx > width || ay + hy > height) return false;
    const minX = Math.floor(ax - hx + 1e-6), maxX = Math.ceil(ax + hx - 1e-6) - 1;
    const minY = Math.floor(ay - hy + 1e-6), maxY = Math.ceil(ay + hy - 1e-6) - 1;
    const restriction = rule.terrainRestriction ?? BUILDING_RESTRICTION;
    const hillMode = rule.hillMode ?? 0;
    const allowance = hillMode === 3 ? 1 : 0;
    let low = Infinity, high = -Infinity;
    for (let y = minY; y <= maxY; y++) {
      if (!validateRow(y)) return false;
      const rowRuns = terrain[y];
      const ends = rowEnds[y]!;
      let lo = 0, hi = ends.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (ends[mid] <= minX) lo = mid + 1;
        else hi = mid;
      }
      for (let i = lo, rLen = rowRuns.length; i < rLen; i++) {
        const [, tile, level] = rowRuns[i];
        if (i > 0 && ends[i - 1] > maxX) break;
        if (tile < 0 || !terrainAllows(FALLBACK_RULES, restriction, tile)) return false;
        if (hillMode !== 0) {
          const sample = level !== -1 ? level : -1;
          const lv = Number.isFinite(sample) ? sample : 0;
          if (lv < low) low = lv;
          if (lv > high) high = lv;
          if (high - low > allowance) return false;
        }
      }
    }
    if (!gridBuilt && obstacleCheckCalls < 12) {
      obstacleCheckCalls++;
      const maxSpanX = hx + MAX_FALLBACK_OBS_HX;
      const maxSpanY = hy + MAX_FALLBACK_OBS_HY;
      for (let i = 0, len = obsEntities.length; i < len; i++) {
        const e = obsEntities[i];
        const dx = ax - e.x;
        if (dx >= maxSpanX || dx <= -maxSpanX) continue;
        const dy = ay - e.y;
        if (dy >= maxSpanY || dy <= -maxSpanY) continue;
        if (e.kind === 'resource') {
          const r = (e.node ? FALLBACK_NODE_R[e.node] : undefined) ?? 0.5;
          const x2 = e.x * 2, y2 = e.y * 2;
          const margin = ((x2 | 0) === x2 && (y2 | 0) === y2) ? 0 : OBSERVATION_ROUNDING_MARGIN;
          const span = r + margin;
          if ((dx < 0 ? -dx : dx) < hx + span && (dy < 0 ? -dy : dy) < hy + span) return false;
        } else {
          const bhx = FALLBACK_BUILDING_HX[e.kind];
          if (bhx === undefined) continue;
          const x2 = e.x * 2, y2 = e.y * 2;
          const margin = ((x2 | 0) === x2 && (y2 | 0) === y2) ? 0 : OBSERVATION_ROUNDING_MARGIN;
          if ((dx < 0 ? -dx : dx) < hx + bhx + margin && (dy < 0 ? -dy : dy) < hy + FALLBACK_BUILDING_HY[e.kind] + margin) {
            return false;
          }
        }
      }
      for (let i = 0, len = obsMemory.length; i < len; i++) {
        const e = obsMemory[i];
        const dx = ax - e.x;
        if (dx >= maxSpanX || dx <= -maxSpanX) continue;
        const dy = ay - e.y;
        if (dy >= maxSpanY || dy <= -maxSpanY) continue;
        if (e.kind === 'resource') {
          const r = (e.node ? FALLBACK_NODE_R[e.node] : undefined) ?? 0.5;
          const x2 = e.x * 2, y2 = e.y * 2;
          const margin = ((x2 | 0) === x2 && (y2 | 0) === y2) ? 0 : OBSERVATION_ROUNDING_MARGIN;
          const span = r + margin;
          if ((dx < 0 ? -dx : dx) < hx + span && (dy < 0 ? -dy : dy) < hy + span) return false;
        } else {
          const bhx = FALLBACK_BUILDING_HX[e.kind];
          if (bhx === undefined) continue;
          const x2 = e.x * 2, y2 = e.y * 2;
          const margin = ((x2 | 0) === x2 && (y2 | 0) === y2) ? 0 : OBSERVATION_ROUNDING_MARGIN;
          if ((dx < 0 ? -dx : dx) < hx + bhx + margin && (dy < 0 ? -dy : dy) < hy + FALLBACK_BUILDING_HY[e.kind] + margin) {
            return false;
          }
        }
      }
      return true;
    }
    ensureSpatialGrid();
    const obsX = siteObsX, obsY = siteObsY, obsHX = siteObsHX, obsHY = siteObsHY, obsNext = siteObsNext;
    const cellHead = siteCellHead;
    const spanX = hx + maxObsHX;
    const spanY = hy + maxObsHY;
    const c0 = Math.max(0, Math.floor(ax - spanX) >> OBS_CELL_SHIFT);
    const c1 = Math.min(gridCols - 1, Math.floor(ax + spanX) >> OBS_CELL_SHIFT);
    const r0 = Math.max(0, Math.floor(ay - spanY) >> OBS_CELL_SHIFT);
    const r1 = Math.min(gridRows - 1, Math.floor(ay + spanY) >> OBS_CELL_SHIFT);
    for (let r = r0; r <= r1; r++) {
      const rowBase = r * gridCols;
      for (let c = c0; c <= c1; c++) {
        for (let i = cellHead[rowBase + c]; i !== -1; i = obsNext[i]) {
          if (Math.abs(ax - obsX[i]) < hx + obsHX[i] && Math.abs(ay - obsY[i]) < hy + obsHY[i]) {
            return false;
          }
        }
      }
    }
    return true;
  };
  return Object.assign(check, { dispose });
}

/** Scratch for `observedHomeLand`: one obstacle map and one flood at a time. */
let reachBlocked = new Uint8Array(0);
let reachMarks = new Uint8Array(0);
let reachQueue = new Int32Array(0);

/**
 * Observation-only, obstacle-aware land reachability from a home seed.
 *
 * The shore screen in `fishingDockSite` and the camp placement fan ask only
 * whether terrain connects a candidate to the town, but trees and buildings
 * are entities, not terrain: on Black Forest a shore or a forage patch in a
 * teammate's clearing "connects" straight through the forest wall, because
 * co-op seats share vision and not ground. The dock and mill foundations
 * that pass those screens are legal and are paid for, and then never
 * finish -- measured on the Wave 3 stress boards, a builder stood at the
 * wall for the rest of the match (seed 524 seat 4: a dock at build progress
 * 0.00 from tick 6598 to 20000) while 21-37 reachable dock sites sat unused
 * on the seat's own pond.
 *
 * This flood walks only tiles the seat has explored (unexplored ground is
 * not proof of a path) that no known resource or building stands on, which
 * is the ground a builder can actually cover. Remembered blockers may be
 * stale, exactly as in `observedBuildingSites`; the public command stays
 * final either way.
 */
function observedHomeLand(observation: SimulationObservation, home: Point): Uint8Array | undefined {
  const grid = decodeObservedTerrain(observation);
  if (!grid) return undefined;
  const width = grid.width, height = grid.height, cells = width * height;
  if (reachBlocked.length < cells) {
    reachBlocked = new Uint8Array(cells);
    reachMarks = new Uint8Array(cells);
    reachQueue = new Int32Array(cells);
  }
  const blocked = reachBlocked, marks = reachMarks, queue = reachQueue;
  blocked.fill(0, 0, cells);
  marks.fill(0, 0, cells);
  for (let s = 0; s < 2; s++) {
    const list = s === 0 ? observation.entities : observation.memory;
    for (let i = 0, len = list.length; i < len; i++) {
      const e = list[i];
      let hx: number, hy: number;
      if (e.kind === 'resource') {
        hx = hy = (e.node ? FALLBACK_NODE_R[e.node] : undefined) ?? 0.5;
      } else {
        const bhx = FALLBACK_BUILDING_HX[e.kind];
        // Units and passable farms do not block walking (#40, #450).
        if (bhx === undefined || e.kind === 'farm') continue;
        hx = bhx;
        hy = FALLBACK_BUILDING_HY[e.kind];
      }
      const x0 = Math.max(0, Math.floor(e.x - hx)), x1 = Math.min(width - 1, Math.ceil(e.x + hx) - 1);
      const y0 = Math.max(0, Math.floor(e.y - hy)), y1 = Math.min(height - 1, Math.ceil(e.y + hy) - 1);
      for (let y = y0; y <= y1; y++) {
        const row = y * width;
        for (let x = x0; x <= x1; x++) blocked[row + x] = 1;
      }
    }
  }
  const tiles = grid.tiles;
  const passable = (index: number): boolean => tiles[index] >= 0
    && terrainAllows(FALLBACK_RULES, LAND_RESTRICTION, tiles[index]) && !isOpenWater(tiles[index]);
  // Home is a town centre's footprint; the seed is the first standable tile
  // a widening scan finds beside it, which is where its villagers stand.
  const sx = Math.floor(home.x), sy = Math.floor(home.y);
  let seed = -1;
  for (let r = 0; r <= 3 && seed < 0; r++) {
    for (let dy = -r; dy <= r && seed < 0; dy++) {
      for (let dx = -r; dx <= r; dx++) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
        const x = sx + dx, y = sy + dy;
        if (x < 0 || y < 0 || x >= width || y >= height) continue;
        const index = y * width + x;
        if (!blocked[index] && passable(index)) { seed = index; break; }
      }
    }
  }
  if (seed < 0) return undefined;
  let head = 0, end = 0;
  queue[end++] = seed;
  marks[seed] = 1;
  while (head < end) {
    const index = queue[head++];
    const x = index % width;
    if (x > 0 && !marks[index - 1] && !blocked[index - 1] && passable(index - 1)) {
      marks[index - 1] = 1; queue[end++] = index - 1;
    }
    if (x + 1 < width && !marks[index + 1] && !blocked[index + 1] && passable(index + 1)) {
      marks[index + 1] = 1; queue[end++] = index + 1;
    }
    if (index >= width && !marks[index - width] && !blocked[index - width] && passable(index - width)) {
      marks[index - width] = 1; queue[end++] = index - width;
    }
    if (index + width < cells && !marks[index + width] && !blocked[index + width] && passable(index + width)) {
      marks[index + width] = 1; queue[end++] = index + width;
    }
  }
  return marks;
}

/**
 * The shore enumeration of `fishingDockSite` with the town's own reachability
 * applied. The rotation in `fishingDockSite` only ever offers the eight
 * best-scored shores, and it floods from wherever the builder happens to
 * stand: on a shared-vision board the eight best can all be a teammate's
 * pond behind the forest wall, and a builder posted at a far lumber camp has
 * not explored the band back to its own shore at all (seed 524 seat 4
 * offered no site for the whole match while its own pond -- sixteen tiles
 * from its town centre, reachable, surveyed, with fish -- never entered the
 * rotation). This scan keeps only shores `admit` accepts, best score first,
 * with `fishingDockSite`'s own candidate shape and spacing so the two
 * screens stay comparable.
 */
function reachableFishingDockSite(
  water: FishingWater, home: Point, admit: (at: Point) => boolean,
): Point | undefined {
  const { grid, labels, fish, known } = water;
  const blocked = known.filter(e => isBuilding(e.kind) || e.kind === 'resource');
  let best: { x: number; y: number; score: number } | undefined;
  for (let y = 1; y < grid.height - 1; y++) {
    for (let x = 1; x < grid.width - 1; x++) {
      let wet = 0, dry = 0, low = Infinity, high = -Infinity, valid = true;
      for (let dy = -1; dy <= 1 && valid; dy++) for (let dx = -1; dx <= 1; dx++) {
        const index = (y + dy) * grid.width + x + dx, terrain = grid.tiles[index];
        if (terrain < 0 || !terrainAllows(FALLBACK_RULES, 6, terrain)) { valid = false; break; }
        if (isOpenWater(terrain)) wet++; else dry++;
        low = Math.min(low, grid.elevation[index]); high = Math.max(high, grid.elevation[index]);
      }
      if (!valid || !wet || !dry || high - low > 1) continue;
      const at = { x: x + 0.5, y: y + 0.5 };
      if (blocked.some(e => {
        // Coarse strategy spacing, not a replacement placement rule.
        const half = e.kind === 'resource' ? 1 : e.kind === 'town-center' || e.kind === 'castle' || e.kind === 'wonder' ? 3 : 2;
        return Math.abs(at.x - e.x) < 1.5 + half && Math.abs(at.y - e.y) < 1.5 + half;
      })) continue;
      // Do not site across two separate pools and assume where the hull spawns.
      let component = -1;
      let single = true;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const label = labels[(y + dy) * grid.width + x + dx];
        if (label >= 0) {
          if (component === -1) component = label;
          else if (component !== label) single = false;
        }
      }
      if (!single || component < 0) continue;
      let nearestFish = Infinity;
      for (let i = 0, fLen = fish.length; i < fLen; i++) {
        const f = fish[i];
        if (labels[Math.floor(f.y) * grid.width + Math.floor(f.x)] !== component) continue;
        const d = distance(at, f);
        if (d <= FISH_SEARCH && d < nearestFish) nearestFish = d;
      }
      if (!Number.isFinite(nearestFish)) continue;
      if (!admit(at)) continue;
      const score = distance(home, at) + nearestFish;
      if (!best || score < best.score
        || (score === best.score && (at.y < best.y || (at.y === best.y && at.x < best.x)))) {
        best = { x: at.x, y: at.y, score };
      }
    }
  }
  return best ? { x: best.x, y: best.y } : undefined;
}

interface Spotted {
  id: number; kind: string; owner: PlayerId | 0; x: number; y: number; hp: number;
  resource?: ResourceKind; node?: string; amount?: number; training?: unknown; researching?: unknown;
  buildProgress?: number; order?: string;
  livestock?: boolean;
}


/**
 * Which resource each villager works, by its place in the line.
 *
 * Food is what everything costs -- a villager, a militia, and every age -- and
 * three-food-two-wood-one-gold ended matches with twelve hundred wood banked
 * and twenty food, which is a lumber yard rather than an economy. But cutting
 * wood to one in six was worse in a way that took a while to see: the first
 * hundred wood buys the lumber camp and the next hundred and seventy-five the
 * barracks, so halving wood income pushed the first militia out past
 * twenty-five minutes and the strategy could no longer finish off an opponent
 * who did nothing at all. Five food, two wood and a gold in eight keeps both.
 */
const ASSIGNMENT: ResourceKind[] = [
  'food', 'wood', 'food', 'gold', 'food', 'wood', 'food', 'food',
  // The second eight lean wood. The opening split above is tuned for the
  // Dark Age's eight villagers; every Feudal purchase after it -- barracks,
  // range, blacksmith, houses, every farm -- prices in wood, and with two
  // lumberjacks in eight the range arrived at minute eighteen and the
  // blacksmith never (measured, seed 1).
  'wood', 'food', 'wood', 'gold', 'food', 'wood', 'food', 'food',
];

/**
 * Food that walks. These observe exactly like a berry bush -- `resource:
 * 'food'` and an `amount` -- and were invisible to this strategy only because
 * it asked for `kind === 'resource'`, so the whole Dark Age food opening went
 * past it and its economy ran on berries and farms.
 *
 * The boar is deliberately not here. It has seventy-five hit points and hits
 * back for seven, and AoE2's answer is to lure it home with one villager while
 * the rest wait -- a manoeuvre, not a gather order. Sending two villagers at
 * one loses both. Recorded in `docs/backlog.md`.
 */
const HERD: string[] = ['sheep', 'deer'];
// Legacy observations have no identity flag. Keep their sheep/deer decisions
// unchanged; new imported livestock arrives only through the public wire.
const livestock = (e: Spotted | undefined): boolean => !!e && (e.livestock === true || e.kind === 'sheep');
const dinnerAnimal = (e: Spotted | undefined): boolean => !!e && (HERD.includes(e.kind) || livestock(e));
/** Strategy staging distance around a completed TC, not an engine sheep rule.
 * Promisory/gatherers.per moves livestock to precise points by the TC; our
 * observation-only adapter uses its centre and this arrival tolerance. */
const HERD_HOME_RADIUS = 2.5;

const HOUSE_SPOTS: { x: number; y: number }[] = [
  { x: -1, y: -4 }, { x: 2, y: -4 }, { x: -4, y: -2 }, { x: 5, y: -4 }, { x: -4, y: 1 },
  { x: 8, y: -4 }, { x: -7, y: -2 }, { x: 8, y: -1 }, { x: -7, y: 1 }, { x: 5, y: 7 },
];
/**
 * Where the archery range goes. Reaching the Feudal Age and then fighting the
 * rest of the match with Dark Age militia is most of an age wasted: the range
 * is what the age opened, and an archer outranges everything the other side
 * has until it builds one too.
 */
const RANGE_SPOTS: { x: number; y: number }[] = [
  { x: 4, y: 6 }, { x: -5, y: 6 }, { x: 7, y: 2 }, { x: -8, y: 2 }, { x: 4, y: -7 },
];
const BARRACKS_SPOTS: { x: number; y: number }[] = [
  { x: 1, y: 5 }, { x: -2, y: 5 }, { x: 4, y: 4 }, { x: 1, y: -6 }, { x: -5, y: -4 },
];
/**
 * Where farms go: a ring around the town center, far enough out that they do
 * not sit inside it -- a town center is two tiles of radius and a farm one and
 * a half, so the old spots were inside it once a placement had to be genuinely
 * clear.
 *
 * The count is a decision, and it has been measured at both ends: twelve
 * spots once fed a boom that drew six of sixteen matches at the old
 * 1800-second clock, six spots starved the Castle Age out of existence. Ten
 * is the Q1 rebalance's answer, bought together with the blacksmith's
 * finishing power and the 2400-second measurement clock; the batch
 * distribution is on issue #124.
 */
const FARM_SPOTS: { x: number; y: number }[] = [
  { x: -4, y: 3 }, { x: -4, y: -2 }, { x: -1, y: 4 }, { x: 3, y: 4 }, { x: -7, y: 3 },
  { x: -7, y: -2 }, { x: 3, y: -5 }, { x: 6, y: 4 }, { x: 6, y: -5 }, { x: -10, y: 1 },
];

/**
 * Where a farm venue goes when no forage node ever drew a camp (#405): farms
 * stay locked until a Mill (or Inca Settlement) completes, so a foodless map
 * still needs one beside home. Kept clear of the house, barracks and farm
 * rings so it consumes no planned spot.
 */
const VENUE_SPOTS: { x: number; y: number }[] = [
  { x: 0, y: 8 }, { x: -3, y: -8 }, { x: 6, y: -8 }, { x: -9, y: -6 }, { x: 9, y: 6 },
];

/**
 * Drop sites, and which resource each one banks. On a full-size map the
 * nearest trees are twenty tiles out, and a villager that walks that twice for
 * ten wood is not an economy — it is a queue. AoE2's answer is a camp by the
 * resource, and it is the difference between the two.
 */
const CAMPS: { resource: ResourceKind; building: 'lumber-camp' | 'mining-camp' | 'mill' }[] = [
  { resource: 'wood', building: 'lumber-camp' },
  { resource: 'gold', building: 'mining-camp' },
  { resource: 'food', building: 'mill' },
];
const CAMP_COST_WOOD = 100;
/** How far from home food still counts as food you are eating. */
const FOOD_WALK = 20;
/** Food in hand above which nothing more needs planting today. */
const FOOD_COMFORTABLE = 400;
/**
 * What the next age costs, in the order they come. Written out here like every
 * other price this strategy knows (a house is 25 wood, a barracks 175): a
 * strategy sees only its observation, and the observation carries what it has
 * researched rather than what everything costs.
 *
 * Ageing up is the whole difference between a Dark Age militia war and a match
 * in which the market, the archery range, the stable, the blacksmith, the
 * monastery, the siege workshop and the castle exist at all.
 */
const AGE_UP: { tech: string; food: number; gold: number }[] = [
  { tech: 'feudal-age', food: 500, gold: 0 },
  { tech: 'castle-age', food: 800, gold: 200 },
  { tech: 'imperial-age', food: 1000, gold: 800 },
];
/**
 * Technologies worth buying with what is left over, in the order it wants
 * them, and the building each happens at. Only ones this strategy actually
 * builds somewhere for: a wish list naming a blacksmith it never puts up
 * would be a list of commands that are always refused.
 *
 * Prices are written out like every other price here, because a strategy sees
 * only its observation and the observation carries what it has researched
 * rather than what everything costs. Ages are written out for the same
 * reason: the engine enforces the DAT's own `requiresAge` for real, and a
 * wish that names an age it cannot have yet is a command its venue refuses
 * for the whole age before it, starving every entry behind it (#124).
 *
 * Every price, age and prerequisite below is the DAT's own row, probed from
 * the owned depot on 2027-01-01 (Fletching 199, Iron Casting 68, Double-Bit
 * Axe 202, Arbalester 237 and the rest); a price written higher than the
 * DAT's would only wait, while one written lower would be refused for ever.
 * Dependencies are listed before their dependents, so a wish that is refused
 * cannot starve the line behind it. #124's `finishing` control plays the
 * list as it stood after Q2: seven entries long.
 */
/**
 * The civilisations whose imported tech trees these prices were pinned from.
 * The open-content fallback carries none of the finishing lines, so proposing
 * them there is a command the venue refuses for the whole match (#86's
 * always-refused wish): measured, the fallback's two refused commands a
 * match became one hundred and seventy-four the moment the economy lines
 * fired against its table. Britons and Inca are the selected roster; a
 * third civilisation extends this set with its own pins.
 */
const FINISHING_CIVILIZATIONS: string[] = ['britons', 'incas'];
const WISH_LIST: {
  tech: string;
  at: 'town-center' | 'barracks' | 'archery-range' | 'blacksmith'
    | 'lumber-camp' | 'mining-camp' | 'mill';
  age: number;
  food: number; wood: number; gold: number;
  finishing?: boolean;
}[] = [
  { tech: 'loom', at: 'town-center', age: 0, food: 0, wood: 0, gold: 50 },
  { tech: 'man-at-arms', at: 'barracks', age: 1, food: 100, wood: 0, gold: 40 },
  // The blacksmith lines are the best value in the tree (Q2): +1 attack or
  // armour for every soldier at once, for the price of two of them. #124
  // finishes the set -- one attack and one armour line per age, each behind
  // the one before it exactly as the DAT sequences them.
  { tech: 'fletching', at: 'blacksmith', age: 1, food: 100, wood: 0, gold: 50 },
  { tech: 'forging', at: 'blacksmith', age: 1, food: 150, wood: 0, gold: 0 },
  { tech: 'padded-archer-armor', at: 'blacksmith', age: 1, food: 100, wood: 0, gold: 0 },
  { tech: 'scale-mail-armor', at: 'blacksmith', age: 1, food: 100, wood: 0, gold: 0 },
  { tech: 'crossbowman', at: 'archery-range', age: 2, food: 175, wood: 0, gold: 100 },
  { tech: 'bodkin-arrow', at: 'blacksmith', age: 2, food: 200, wood: 0, gold: 100, finishing: true },
  { tech: 'iron-casting', at: 'blacksmith', age: 2, food: 220, wood: 0, gold: 120, finishing: true },
  { tech: 'leather-archer-armor', at: 'blacksmith', age: 2, food: 150, wood: 0, gold: 150, finishing: true },
  { tech: 'chain-mail-armor', at: 'blacksmith', age: 2, food: 200, wood: 0, gold: 100, finishing: true },
  // The economy lines. Its own measured deaths were a wood bank that bought
  // nothing and farms that ran food-dead beside a gold mountain, and these
  // four are the DAT's answers to exactly those two. The Inca cannot build
  // the camps or the mill (#321); the DAT lists their Settlement2556 as a
  // research venue for all four, so the settlement is where they are bought.
  { tech: 'double-bit-axe', at: 'lumber-camp', age: 1, food: 100, wood: 50, gold: 0, finishing: true },
  { tech: 'gold-mining', at: 'mining-camp', age: 1, food: 100, wood: 75, gold: 0, finishing: true },
  { tech: 'horse-collar', at: 'mill', age: 1, food: 75, wood: 75, gold: 0, finishing: true },
  { tech: 'heavy-plow', at: 'mill', age: 2, food: 125, wood: 125, gold: 0, finishing: true },
  { tech: 'bracer', at: 'blacksmith', age: 3, food: 300, wood: 0, gold: 200, finishing: true },
  { tech: 'blast-furnace', at: 'blacksmith', age: 3, food: 275, wood: 0, gold: 225, finishing: true },
  { tech: 'ring-archer-armor', at: 'blacksmith', age: 3, food: 250, wood: 0, gold: 250, finishing: true },
  { tech: 'plate-mail-armor', at: 'blacksmith', age: 3, food: 300, wood: 0, gold: 150, finishing: true },
  // The units those lines were arming, upgraded in the DAT's own order so
  // each stands behind its predecessor.
  { tech: 'long-swordsman', at: 'barracks', age: 2, food: 150, wood: 0, gold: 65, finishing: true },
  { tech: 'two-handed-swordsman', at: 'barracks', age: 3, food: 200, wood: 0, gold: 100, finishing: true },
  { tech: 'champion', at: 'barracks', age: 3, food: 650, wood: 0, gold: 350, finishing: true },
  { tech: 'arbalester', at: 'archery-range', age: 3, food: 450, wood: 0, gold: 350, finishing: true },
];

/**
 * How many soldiers are worth keeping before saving for the age. Below this it
 * builds the army first: a player with nothing standing loses the match long
 * before the age arrives. Above it, every fifty food spent on another militia
 * is fifty food the age is waiting for.
 *
 * Measured twice. Banking with no floor at all stalled four of sixteen matches
 * into timeouts, because neither side ever fielded enough to finish the other
 * off. A single floor of five did the same once the Feudal Age was reached:
 * the strategy held exactly five soldiers and saved for the Castle Age
 * forever. So the floor rises with the age -- an army the age can afford.
 */
// None in the Dark Age: a barracks that now stands by minute seven bought
// militia with the Feudal Age's food, and three of them plus the raze gate
// turned every match into a mutual Dark Age raid decided by minute fifteen.
// The barracks itself still goes up early -- it is the range's and the
// man-at-arms' prerequisite -- but the army waits for the age that arms it.
// Ten in the Feudal Age was never reached: a grinding front keeps the
// standing army at six or seven for the whole war, so the age fund never
// started. Measured at six, eight and ten across paired batches: six and
// eight bought four to ten Castle Ages and four timeout draws each; ten is
// the decisive setting, and the Castle Age arrives in the won game's tail,
// where the reseeded farms and the pooled army can finally afford it.
const ARMY_BEFORE_AGE = [0, 10, 16];
/**
 * How many villagers to keep, by age. Eight is an opening, not an economy: it
 * is enough to reach the Feudal Age and nowhere near the eight hundred food
 * and two hundred gold the Castle Age wants. AoE2 players keep making them all
 * game; this at least keeps making them each time the age moves on.
 */
const VILLAGERS_BY_AGE = [8, 18, 22, 22];
/** How far a resource may be from a drop site before one is worth building. */
const CAMP_RANGE = 8;
const CAMPS_PER_RESOURCE = 3;
/**
 * Where a camp goes: between the resource and home, which is where a player
 * puts one and the only side of the node that shortens anything. A camp on the
 * far side is a hundred wood that leaves the walk exactly as long as it was.
 * The candidates fan out from that line, and the radius steps out, so a
 * blocked spot is retried nearby rather than behind the trees.
 */
const CAMP_FAN = [0, 0.35, -0.35, 0.7, -0.7, 1.05, -1.05, 1.4];
const CAMP_RADII = [2.5, 3.5, 4.5];
const BANKS: Record<string, ResourceKind[]> = {
  'town-center': ['food', 'wood', 'gold', 'stone'],
  'lumber-camp': ['wood'],
  'mining-camp': ['gold', 'stone'],
  mill: ['food'],
  settlement: ['food', 'wood', 'gold', 'stone'],
};

// Pinned INCAS.json / DAT civ21: resource263 = 2550; tree disables
// 68/562/584/74. Settlement2556 costs 125 wood and serves all four resources.
// Like the existing Briton price/roster knowledge, these are public content
// facts, not reads of game state. The imported profile key is "incas".
const CHAMPI: UnitKind[] = ['dat-unit-2550', 'dat-unit-2588', 'dat-unit-2552', 'dat-unit-2554'];

/**
 * The example strategy: gather food/wood/gold, keep housing ahead of
 * population, build a barracks, train villagers and militia, and attack with
 * groups of three. It sees only its canonical observation and acts only
 * through public commands.
 */
export interface ExampleAiOptions {
  /** Q2's control: `false` plays the strategy as it was before the
   * blacksmith, so the two can be run against each other and measured. */
  blacksmith?: boolean;
  fishing?: boolean;
  /** Control for measuring the livestock-return strategy against its baseline. */
  herding?: boolean;
  /** Control for measuring the late-game siege policy. */
  siege?: boolean;
  /** Technologies already rejected by the host as unknown in this ruleset. */
  unavailableTechs?: ReadonlySet<string>;
  /** #124's control: `false` plays the strategy as it was before the
   * finishing repertoire -- the Castle and Imperial blacksmith lines, the
   * economy technologies, the unit upgrades and the Castle-Age ram plan --
   * so the two can be run against each other and measured. */
  finishing?: boolean;
}

const ARMY_UNIT_KINDS = new Set<string>([
  'militia', 'man-at-arms', 'long-swordsman', 'two-handed-swordsman', 'champion',
  'archer', 'crossbowman', 'arbalester',
]);

/** Secondary resources an idle villager falls back to when its assigned slot
 * has no locally available node (e.g. berries/sheep exhausted and all farms
 * staffed, #450). Wood comes first for food slots because wood pays for the
 * farms, mills/settlements, houses and military buildings that unblock food. */
const FALLBACK_RESOURCES: Record<ResourceKind, readonly ResourceKind[]> = {
  food: ['wood', 'gold', 'stone'],
  wood: ['gold', 'food', 'stone'],
  gold: ['wood', 'food', 'stone'],
  stone: ['wood', 'gold', 'food'],
};

const HOME_DEFENSE_RADIUS = 14;
const TC_FIRE_RADIUS = 8;
const TC_BELL_RELEASE_RADIUS = 10;
const CRITICAL_REPAIR_KINDS = new Set<string>([
  'town-center', 'castle',
  'watch-tower', 'guard-tower', 'keep', 'bombard-tower',
  'stone-gate', 'fortified-gate', 'palisade-gate',
  'stone-wall', 'fortified-wall', 'palisade-wall',
]);
const isMilitaryDefender = (kind: string): boolean =>
  ARMY_UNIT_KINDS.has(kind)
  || (isUnit(kind as EntityKind) && !isAnimal(kind as EntityKind)
    && kind !== 'villager' && kind !== 'trade-cart' && kind !== 'trade-cog'
    && kind !== 'fishing-ship' && kind !== 'monk' && kind !== 'scout-cavalry' && kind !== 'king');

export function exampleAiCommands(
  observation: SimulationObservation, options: ExampleAiOptions = {},
): Command[] {
  if (observation.winner || observation.teamVictory || observation.defeated?.includes(observation.player)) return [];
  const player = observation.player;
  const commands: Command[] = [];
  const obsEntities = observation.entities;
  const obsMemory = observation.memory;
  // Visible entities plus fogged memory: everything legitimately known.
  type OwnEntity = SimulationObservation['entities'][number];
  const mine: OwnEntity[] = [];
  const villagers: OwnEntity[] = [];
  const resourceNodesByKind: Record<ResourceKind, Spotted[]> = { food: [], wood: [], gold: [], stone: [] };
  // Only food differs. These lists are read-only after classification, so
  // don't append every remembered tree to two identical arrays each decision.
  const nonFishResourcesByKind: Record<ResourceKind, Spotted[]> = { ...resourceNodesByKind, food: [] };
  const visibleResourceById = new Map<number, Spotted>();
  const foodNodeIds = new Set<number>();
  const dinnerAnimals: Spotted[] = [];
  const dinnerAnimalIds = new Set<number>();
  const enemyBuildings: Spotted[] = [];
  const visibleEnemyUnits: OwnEntity[] = [];
  let enemySoldiersCount = 0;
  let enemyTcVisible: Spotted | undefined;

  for (let i = 0, len = obsEntities.length; i < len; i++) {
    const e = obsEntities[i];
    const kind = e.kind;
    if (kind === 'resource') {
      const res = e.resource;
      if (res && (e.amount ?? 1) > 0) {
        resourceNodesByKind[res].push(e);
        visibleResourceById.set(e.id, e);
        if (res === 'food') {
          foodNodeIds.add(e.id);
          if (!isFishKind(e.node)) nonFishResourcesByKind.food.push(e);
        }
      }
      continue;
    }
    if (e.owner === player) {
      mine.push(e);
      if (kind === 'villager') villagers.push(e);
    } else if (observedEnemy(observation, e.owner)) {
      if (isBuilding(kind as EntityKind)) {
        enemyBuildings.push(e);
        if (kind === 'town-center' && !enemyTcVisible) enemyTcVisible = e;
      } else if (e.hp > 0) {
        if (kind !== 'villager') enemySoldiersCount++;
        if (isUnit(kind as EntityKind) && !isAnimal(kind as EntityKind) && !e.livestock
          && kind !== 'trade-cart' && kind !== 'trade-cog' && kind !== 'fishing-ship' && kind !== 'king') {
          visibleEnemyUnits.push(e);
        }
      }
    }
    if (e.livestock === true || kind === 'sheep' || kind === 'deer') {
      dinnerAnimals.push(e);
      dinnerAnimalIds.add(e.id);
    }
  }
  for (let i = 0, len = obsMemory.length; i < len; i++) {
    const m = obsMemory[i];
    const kind = m.kind;
    if (kind === 'resource') {
      const res = m.resource;
      if (res && (m.amount ?? 1) > 0) {
        resourceNodesByKind[res].push(m);
        if (res === 'food') {
          foodNodeIds.add(m.id);
          if (!isFishKind(m.node)) nonFishResourcesByKind.food.push(m);
        }
      }
    } else {
      if (observedEnemy(observation, m.owner) && isBuilding(kind as EntityKind)) {
        enemyBuildings.push(m);
        if (!enemyTcVisible && kind === 'town-center') enemyTcVisible = m;
      }
      if (m.livestock === true || kind === 'sheep' || kind === 'deer') {
        dinnerAnimals.push(m);
        dinnerAnimalIds.add(m.id);
      }
    }
  }
  let visibleIds: Set<number> | undefined;
  const isVisibleId = (id: number): boolean => {
    if (!visibleIds) {
      visibleIds = new Set<number>();
      for (let i = 0, len = obsEntities.length; i < len; i++) visibleIds.add(obsEntities[i].id);
    }
    return visibleIds.has(id);
  };

  const inca = observation.civilization === 'incas';
  const foodCamp = inca ? 'settlement' : 'mill';
  const woodCampKind = inca ? 'settlement' : 'lumber-camp';
  // Keep one Champi on the opening scout duty, including after its upgrade.
  // Later recruits join the army; a lone Kamayuk or Slinger is never a scout.
  // Bounded strategy approximation: lowest observed owned Champi id wins.
  // Losing the original therefore pulls the oldest surviving paid recruit
  // onto scout duty. No hidden spawn history or non-serializable AI memory.
  let champiScout: Spotted | undefined;
  if (inca) {
    for (let i = 0; i < mine.length; i++) {
      const e = mine[i];
      if (CHAMPI.includes(e.kind as UnitKind) && (!champiScout || e.id < champiScout.id)) {
        champiScout = e;
      }
    }
  }
  // Single pass over `mine` to classify army, buildings, scouts, and farms
  // instead of ~15 separate `.filter()`/`.find()`/`.some()` scans (#438).
  const army: OwnEntity[] = [];
  const allDefenders: OwnEntity[] = [];
  const damagedCritical: OwnEntity[] = [];
  let tc: OwnEntity | undefined;
  let herdHome: OwnEntity | undefined;
  let dock: OwnEntity | undefined;
  let barracks: OwnEntity | undefined;
  let range: OwnEntity | undefined;
  let smith: OwnEntity | undefined;
  let housesUnderway = 0;
  let woodCampComplete = false;
  let farmsCount = 0;
  let farmsUnderway = false;
  let farmVenue: OwnEntity | undefined;
  let venueUnderway = false;
  let reseedVenue: OwnEntity | undefined;
  const ownFarmIds = new Set<number>();
  const completedFarms: OwnEntity[] = [];
  const foodCamps: OwnEntity[] = [];
  const unfinishedPriority: OwnEntity[] = [];
  const idleScouts: OwnEntity[] = [];
  const ownLivestock: OwnEntity[] = [];
  for (let i = 0, len = mine.length; i < len; i++) {
    const e = mine[i];
    const k = e.kind;
    if (ARMY_UNIT_KINDS.has(k) || (inca && CHAMPI.includes(k as UnitKind) && e.id !== champiScout?.id)) {
      army.push(e);
    }
    if (e.hp > 0) {
      if (isMilitaryDefender(k) && !e.livestock && e.id !== champiScout?.id) {
        allDefenders.push(e);
      }
      if (e.buildProgress === undefined && e.hp < e.maxHp && CRITICAL_REPAIR_KINDS.has(k)) {
        damagedCritical.push(e);
      }
    }
    if (k === 'town-center') {
      if (!tc) tc = e;
      if (!herdHome && options.herding !== false && e.buildProgress === undefined) herdHome = e;
    } else if (k === 'dock') {
      if (!dock) dock = e;
      if (e.buildProgress !== undefined) unfinishedPriority.push(e);
    } else if (k === 'barracks') {
      if (!barracks) barracks = e;
    } else if (k === 'archery-range') {
      if (!range) range = e;
    } else if (k === 'blacksmith') {
      if (!smith) smith = e;
    } else if (k === 'house') {
      if (e.buildProgress !== undefined) {
        housesUnderway++;
        unfinishedPriority.push(e);
      }
    } else if (k === 'castle' || k === 'siege-workshop') {
      if (e.buildProgress !== undefined) unfinishedPriority.push(e);
    } else if (k === 'farm') {
      farmsCount++;
      ownFarmIds.add(e.id);
      if ((e.buildProgress ?? 1) < 1) farmsUnderway = true;
      if (e.buildProgress === undefined && e.resource === 'food' && (e.amount ?? 1) > 0) {
        completedFarms.push(e);
      }
    }
    if (k === woodCampKind && e.buildProgress === undefined) woodCampComplete = true;
    if (k === foodCamp) {
      foodCamps.push(e);
      if (e.buildProgress === undefined) { if (!farmVenue) farmVenue = e; }
      else venueUnderway = true;
      if (!reseedVenue && (e.buildProgress ?? 1) >= 1) reseedVenue = e;
    }
    if (e.order === 'idle' && (inca ? e.id === champiScout?.id : k === 'scout-cavalry')) {
      idleScouts.push(e);
    }
    if ((e.livestock === true || k === 'sheep') && e.hp > 0) {
      ownLivestock.push(e);
    }
  }
  const siege = options.siege === false ? undefined
    : siegePlan(observation, army.length, options.finishing !== false);
  let stoneWorker1 = -1, stoneWorker2 = -1;
  if (siege?.gatherStone) {
    for (let index = 0, len = villagers.length; index < len; index++) {
      if (ASSIGNMENT[index % ASSIGNMENT.length] !== 'food') {
        stoneWorker1 = stoneWorker2;
        stoneWorker2 = index;
      }
    }
  }
  const wantedResource = (index: number): ResourceKind =>
    siege?.gatherStone && (index === stoneWorker1 || index === stoneWorker2)
      ? 'stone' : ASSIGNMENT[index % ASSIGNMENT.length];
  const militia = army;
  const deadline = enemyWonderDeadline(observation);
  const water = options.fishing === false ? undefined : fishingWater(observation);
  const direction = tc && tc.x < observation.mapWidth / 2 ? 1 : -1;
  const place = (offset: { x: number; y: number }) =>
    tc ? { x: tc.x + direction * offset.x, y: tc.y + offset.y } : offset;

  // Home base / Town Center threat detection (#453): strictly from currently
  // visible hostile units (`obsEntities`, never fogged memory).
  let primaryTcThreat: OwnEntity | undefined;
  let tcFireTarget: OwnEntity | undefined;
  let immediateThreatCount = 0;
  let anyEnemyWithinBellRelease = false;
  let nearbyMilitaryCount = 0;
  if (tc && tc.buildProgress === undefined && tc.hp > 0 && visibleEnemyUnits.length) {
    const tcDamaged = tc.hp < tc.maxHp;
    let bestThreatScore = Infinity;
    let bestFireDist = Infinity;
    for (let i = 0, len = visibleEnemyUnits.length; i < len; i++) {
      const enemy = visibleEnemyUnits[i];
      const d = distance(enemy, tc);
      const isScout = enemy.kind === 'scout-cavalry';
      const isVil = enemy.kind === 'villager';
      if (d <= TC_BELL_RELEASE_RADIUS && (isVil ? (d <= 5 || tcDamaged) : isScout ? (d <= 4.5 || tcDamaged) : true)) {
        anyEnemyWithinBellRelease = true;
      }
      if (d <= TC_FIRE_RADIUS) {
        const threatensTcImmediate = isVil ? (d <= 5 || tcDamaged) : isScout ? (d <= 4.5 || tcDamaged) : true;
        if (threatensTcImmediate) {
          immediateThreatCount++;
          if (d < bestFireDist || (d === bestFireDist && (!tcFireTarget || enemy.id < tcFireTarget.id))) {
            bestFireDist = d;
            tcFireTarget = enemy;
          }
        }
      }
      if (d <= HOME_DEFENSE_RADIUS) {
        const qualifies = tcDamaged
          ? (!isVil || d <= TC_FIRE_RADIUS)
          : ((!isScout && !isVil && d <= 12) || (isVil && d <= 5) || (isScout && d <= 4.5));
        if (qualifies) {
          const score = d + (isVil ? 4 : 0);
          if (score < bestThreatScore || (score === bestThreatScore && (!primaryTcThreat || enemy.id < primaryTcThreat.id))) {
            bestThreatScore = score;
            primaryTcThreat = enemy;
          }
        }
      }
    }
    if (immediateThreatCount > 0) {
      for (let i = 0, len = allDefenders.length; i < len; i++) {
        if (distance(allDefenders[i], tc) <= HOME_DEFENSE_RADIUS) nearbyMilitaryCount++;
      }
    }
  }

  // Ring Town Bell to shelter exposed villagers and fire TC arrows when
  // enemies are right at the TC with insufficient local military defense,
  // critically low TC HP, or wounded nearby villagers; release once clear (#453).
  let exposedWoundedVil = false;
  if (tc && immediateThreatCount > 0) {
    for (let i = 0, len = villagers.length; i < len; i++) {
      const v = villagers[i];
      if (v.hp < v.maxHp && distance(v, tc) <= 10) { exposedWoundedVil = true; break; }
    }
  }
  const wantTownBell = Boolean(
    tc && tc.buildProgress === undefined && tc.hp > 0 && immediateThreatCount > 0
    && (nearbyMilitaryCount < immediateThreatCount || tc.hp < tc.maxHp * 0.70 || exposedWoundedVil),
  );
  const bellActive = Boolean(
    tc && tc.buildProgress === undefined && tc.hp > 0
    && (wantTownBell || (tc.townBell && anyEnemyWithinBellRelease)),
  );
  if (tc && tc.buildProgress === undefined && tc.hp > 0) {
    if (wantTownBell && !tc.townBell && villagers.length > 0) {
      commands.push({ kind: 'town-bell', player, buildingId: tc.id, enabled: true });
    } else if (!anyEnemyWithinBellRelease) {
      if (tc.townBell) {
        commands.push({ kind: 'town-bell', player, buildingId: tc.id, enabled: false });
      } else if ((tc.garrisoned ?? 0) > 0) {
        commands.push({ kind: 'ungarrison', player, buildingId: tc.id });
      }
    }
    // Aim TC arrows at the nearest threat in range when garrisoned and idle
    // (never reissue while already attacking so attackWindup is never aborted).
    if (tcFireTarget && (tc.garrisoned ?? 0) > 0 && tc.order !== 'attack') {
      commands.push({
        kind: 'order', player, entityIds: [tc.id],
        target: { x: tcFireTarget.x, y: tcFireTarget.y }, targetId: tcFireTarget.id,
      });
    }
  }

  // Critical building repair (#453): keep Town Centers, Castles and key
  // fortifications repaired rather than letting them burn down while wood/stone
  // sit in the bank. Skip dispatching new repairers while Town Bell is active
  // so sheltering villagers are not pulled back into enemy fire.
  const repairWorkers = new Set<number>();
  let repairWoodReserve = 0;
  if (!bellActive && damagedCritical.length) {
    const canAffordRepair = (kind: BuildingKind): boolean => {
      const cost = FALLBACK_RULES.buildings[kind]?.cost;
      if (!cost) return false;
      if (cost.wood > 0 && observation.wood < 1) return false;
      if (cost.stone > 0 && observation.stone < 1) return false;
      if (cost.gold > 0 && observation.gold < 1) return false;
      if (cost.food > 0 && observation.food < 1) return false;
      return true;
    };
    const repairTier = (kind: string): number =>
      kind === 'town-center' ? 0 : kind === 'castle' ? 1 : 2;
    const repairTargetCount = (b: OwnEntity): number => {
      const ratio = b.hp / b.maxHp;
      if (b.kind === 'town-center' || b.kind === 'castle') {
        if (b.hp >= b.maxHp) return 0;
        return ratio < 0.50 ? 3 : ratio < 0.70 ? 2 : 1;
      }
      if (ratio >= 0.75) return 0;
      return ratio < 0.40 && (b.kind.includes('tower') || b.kind.includes('gate')) ? 2 : 1;
    };
    const repairable: { building: OwnEntity; tier: number; desired: number }[] = [];
    for (let i = 0, len = damagedCritical.length; i < len; i++) {
      const b = damagedCritical[i];
      const desired = repairTargetCount(b);
      if (desired <= 0) continue;
      if (!canAffordRepair(b.kind as BuildingKind)) continue;
      const tier = repairTier(b.kind);
      // Do not march villagers across the map or into active melee just to
      // patch a distant wall/tower; Town Center and Castle always qualify.
      if (tier === 2) {
        if (tc && distance(b, tc) > 30) continue;
        let enemyOnIt = false;
        for (let ei = 0; ei < visibleEnemyUnits.length; ei++) {
          if (distance(visibleEnemyUnits[ei], b) <= 6) { enemyOnIt = true; break; }
        }
        if (enemyOnIt) continue;
      }
      repairable.push({ building: b, tier, desired });
      if (tier <= 1 && b.hp < b.maxHp) {
        const wCost = FALLBACK_RULES.buildings[b.kind as BuildingKind]?.cost.wood ?? 0;
        if (wCost > 0) {
          repairWoodReserve = Math.max(
            repairWoodReserve,
            Math.min(100, Math.ceil((1 - b.hp / b.maxHp) * wCost * 0.5)),
          );
        }
      }
    }
    if (repairable.length) {
      repairable.sort((a, b) =>
        a.tier - b.tier
        || (a.building.hp / a.building.maxHp) - (b.building.hp / b.building.maxHp)
        || a.building.id - b.building.id);
      const existingByBuilding = new Map<number, number>();
      for (let i = 0, len = villagers.length; i < len; i++) {
        const v = villagers[i];
        if (v.order !== 'repair') continue;
        let nearestId: number | undefined;
        let bestD = Infinity;
        for (let j = 0; j < repairable.length; j++) {
          const b = repairable[j].building;
          const d = distance(v, b);
          if (d < bestD || (d === bestD && (nearestId === undefined || b.id < nearestId))) {
            bestD = d;
            nearestId = b.id;
          }
        }
        if (nearestId !== undefined) {
          existingByBuilding.set(nearestId, (existingByBuilding.get(nearestId) ?? 0) + 1);
        }
      }
      for (let ri = 0; ri < repairable.length; ri++) {
        const { building: target, desired } = repairable[ri];
        const maxWorkers = Math.min(desired, Math.max(1, villagers.length - 1));
        let assigned = existingByBuilding.get(target.id) ?? 0;
        while (assigned < maxWorkers) {
          let bestWorker: OwnEntity | undefined;
          let bestPriority = 3; // 0=idle, 1=non-farmer gatherer, 2=farmer
          let bestDist = Infinity;
          for (let vi = 0, len = villagers.length; vi < len; vi++) {
            const v = villagers[vi];
            if (repairWorkers.has(v.id) || v.order === 'repair' || v.order === 'build' || v.order === 'garrison') continue;
            if (v.order !== 'idle' && v.order !== 'gather') continue;
            const onFarm = v.order === 'gather' && v.gatherTargetId !== undefined && ownFarmIds.has(v.gatherTargetId);
            const prio = v.order === 'idle' ? 0 : onFarm ? 2 : 1;
            if (prio > bestPriority) continue;
            const d = distance(v, target);
            if (prio < bestPriority || d < bestDist || (d === bestDist && (!bestWorker || v.id < bestWorker.id))) {
              bestWorker = v;
              bestPriority = prio;
              bestDist = d;
            }
          }
          if (!bestWorker) break;
          repairWorkers.add(bestWorker.id);
          assigned++;
          commands.push({
            kind: 'order', player, entityIds: [bestWorker.id],
            target: { x: target.x, y: target.y }, targetId: target.id,
          });
        }
      }
    }
  }

  // A foundation is already paid for. Recover unstaffed houses, docks,
  // castles and siege workshops before buying another building or assigning
  // gatherers; a builder walking there counts just as much as one hammering.
  // Presence of buildProgress means unfinished, even if its rounded public
  // value has reached 1 (#146).
  const constructionWorkers = new Set<number>();
  const staffed = new Set<number | undefined>();
  const foodTargets = new Set<number | undefined>();
  const reservedFarms = new Set<number | undefined>();
  for (let i = 0, len = villagers.length; i < len; i++) {
    const v = villagers[i];
    if (v.order === 'build') staffed.add(v.buildTargetId);
    foodTargets.add(v.gatherTargetId);
    if (v.order === 'gather') reservedFarms.add(v.gatherTargetId);
  }
  if (!bellActive) {
    if (unfinishedPriority.length > 1) unfinishedPriority.sort((a, b) => a.id - b.id);
    for (let ui = 0; ui < unfinishedPriority.length; ui++) {
      const house = unfinishedPriority[ui];
      if (staffed.has(house.id)) continue;
      let worker: OwnEntity | undefined;
      let bestNotIdle = 2;
      let bestDist = Infinity;
      for (let vi = 0, len = villagers.length; vi < len; vi++) {
        const e = villagers[vi];
        if (constructionWorkers.has(e.id) || repairWorkers.has(e.id)
          || (e.order !== 'idle' && e.order !== 'gather')) continue;
        const ni = e.order !== 'idle' ? 1 : 0;
        if (ni > bestNotIdle) continue;
        const d = distance(e, house);
        if (ni < bestNotIdle || d < bestDist || (d === bestDist && (!worker || e.id < worker.id))) {
          worker = e;
          bestNotIdle = ni;
          bestDist = d;
        }
      }
      if (!worker) break;
      constructionWorkers.add(worker.id);
      commands.push({ kind: 'order', player, entityIds: [worker.id], target: { x: house.x, y: house.y }, targetId: house.id });
    }
  }

  // One shared dinner, not the closest live sheep to each worker. Keep the
  // carcass visible in the observation and keep an already assigned animal
  // stable while workers walk or bank food. Promisory/gatherers.per likewise
  // tracks current-livestock by id instead of inferring work from proximity.
  const incoming = new Set<number>();
  let incomingNear = false;
  if (herdHome && ownLivestock.length) {
    for (let i = 0, len = ownLivestock.length; i < len; i++) {
      const sheep = ownLivestock[i];
      const d = distance(sheep, herdHome);
      if (d > HERD_HOME_RADIUS) {
        incoming.add(sheep.id);
        if (d <= FOOD_WALK) incomingNear = true;
        if (sheep.order === 'idle') {
          commands.push({ kind: 'order', player, entityIds: [sheep.id], target: { x: herdHome.x, y: herdHome.y } });
        }
      }
    }
  }
  // A resumed older strategy may already be chasing an incoming animal.
  // Release those gather orders before they kill dinner on the road home.
  const returningShepherds = new Set<number>();
  if (!bellActive && herdHome && incoming.size) {
    for (let i = 0, len = villagers.length; i < len; i++) {
      const worker = villagers[i];
      if (constructionWorkers.has(worker.id) || repairWorkers.has(worker.id)
        || worker.order !== 'gather' || !incoming.has(worker.gatherTargetId!)) continue;
      returningShepherds.add(worker.id);
      commands.push({ kind: 'order', player, entityIds: [worker.id], target: { x: herdHome.x, y: herdHome.y } });
    }
  }
  // One shared dinner, not the closest live sheep to each worker -- but the
  // dead-first sort below must not reach past the table. Co-op seats share
  // vision, and a teammate's kill in the next clearing came ahead of every
  // live sheep at home: measured, seed 523 seat 3 sent its food workers
  // 50-75 tiles through the forest wall to shared carcasses while its own
  // sheep and berries stood unworked, and the seat was still in the Dark
  // Age at tick 20000. FOOD_WALK is already the rule for what counts as
  // food you are eating.
  const dinner = dinnerAnimals.length ? dinnerAnimals.filter(e => (e.amount ?? 0) > 0
    && (e.hp <= 0 || e.owner === player) && !incoming.has(e.id)
    && (!tc || distance(e, tc) <= FOOD_WALK))
    .sort((a, b) => Number(a.hp > 0) - Number(b.hp > 0)
      || Number(!foodTargets.has(a.id)) - Number(!foodTargets.has(b.id))
      || (tc ? distance(a, tc) - distance(b, tc) : 0) || a.id - b.id)[0] : undefined;
  let dinnerAssigned = !!dinner && foodTargets.has(dinner.id);
  const findNearestNode = (villager: OwnEntity, resource: ResourceKind): Spotted | undefined => {
    // Farms are food sources too once complete, so they keep villagers fed
    // after the berries run out.
    // Fishing ships get their own water-component orders below; villagers
    // must not be repeatedly sent at fish they cannot reach from land.
    // Single-pass minimum over the strict total order (notDinner, distance, id):
    let node: Spotted | undefined;
    let bestNotDinner = 2;
    let bestDist = Infinity;
    if (dinner && dinner.resource === resource && (dinner.amount ?? 1) > 0 && !isFishKind(dinner.node)) {
      node = dinner;
      bestNotDinner = 0;
      bestDist = distance(villager, dinner);
    }
    if (bestNotDinner > 0) {
      const resCandidates = nonFishResourcesByKind[resource];
      const vx = villager.x, vy = villager.y;
      const dinnerId = dinner?.id;
      let bestLimitSq = Infinity;
      for (let i = 0, len = resCandidates.length; i < len; i++) {
        const e = resCandidates[i];
        // Food beyond a walk from home is not food you are eating. Shared
        // team vision puts a teammate's patch on this list, and measured
        // (seed 524 seat 1) the nearest "known" food after the home patch
        // ran dry was a forage cluster 90 tiles away across the forest: the
        // food workers spent the rest of the match hiking there and the
        // seat never left the Dark Age. A seat with no food within the walk
        // farms beside home instead (#405); a distant patch its workers are
        // already working still gets its mill (#147 reads their orders).
        if (resource === 'food' && tc && distance(e, tc) > FOOD_WALK) continue;
        const nd = e.id !== dinnerId ? 1 : 0;
        const dx = e.x - vx, dy = e.y - vy;
        if (nd >= bestNotDinner && dx * dx + dy * dy > bestLimitSq) continue;
        const d = Math.hypot(dx, dy);
        if (nd < bestNotDinner || (nd === bestNotDinner && (d < bestDist || (d === bestDist && (!node || e.id < node.id))))) {
          node = e;
          bestNotDinner = nd;
          bestDist = d;
          const lim = d + 1e-6;
          bestLimitSq = lim * lim;
        }
      }
      if (resource === 'food' && bestNotDinner > 0) {
        for (let i = 0, len = completedFarms.length; i < len; i++) {
          const e = completedFarms[i];
          if (reservedFarms.has(e.id)) continue;
          const dx = e.x - vx, dy = e.y - vy;
          if (1 >= bestNotDinner && dx * dx + dy * dy > bestLimitSq) continue;
          const d = Math.hypot(dx, dy);
          if (1 < bestNotDinner || (1 === bestNotDinner && (d < bestDist || (d === bestDist && (!node || e.id < node.id))))) {
            node = e;
            bestNotDinner = 1;
            bestDist = d;
            const lim = d + 1e-6;
            bestLimitSq = lim * lim;
          }
        }
      }
    }
    return node;
  };
  // Allow an idle villager whose assigned resource has no local node (e.g.
  // food slots after local berries/sheep run dry while wood is reserved for
  // range/smith or farms are still being built) to work a fallback resource
  // instead of standing permanently idle (#450). Preserve the first few
  // opening seconds while the scout reveals starting sheep/berries, and hold
  // food slots when an owned sheep is already walking home within FOOD_WALK.
  const allowFallbackBase = observation.time >= 10 || observation.age >= 1 || farmsCount > 0 || farmVenue !== undefined;
  const fallbackOrderCmds: { villagerId: number; command: Command }[] = [];
  if (!bellActive) {
    // Pass 1: assign every idle villager its primary wanted resource first so
    // food-slot villagers claim free farms before non-food slots fall back to them.
    const unassignedIdle: { index: number; villager: OwnEntity; wanted: ResourceKind }[] = [];
    for (const [index, villager] of villagers.entries()) {
      if (villager.order !== 'idle' || constructionWorkers.has(villager.id) || repairWorkers.has(villager.id)) continue;
      const wanted = wantedResource(index);
      const node = findNearestNode(villager, wanted);
      if (node) {
        if (node.id === dinner?.id) dinnerAssigned = true;
        if (node.kind === 'farm') reservedFarms.add(node.id);
        commands.push({
          kind: 'order', player, entityIds: [villager.id],
          target: { x: node.x, y: node.y }, targetId: node.id,
        });
      } else if (allowFallbackBase && !(wanted === 'food' && incomingNear)) {
        unassignedIdle.push({ index, villager, wanted });
      }
    }
    // Pass 2: assign fallback resources to any idle villager whose primary slot
    // had no available node (#450).
    for (let ui = 0; ui < unassignedIdle.length; ui++) {
      const { villager, wanted } = unassignedIdle[ui];
      const fallbacks = FALLBACK_RESOURCES[wanted];
      let node: Spotted | undefined;
      for (let fi = 0; fi < fallbacks.length; fi++) {
        node = findNearestNode(villager, fallbacks[fi]);
        if (node) break;
      }
      if (node) {
        if (node.id === dinner?.id) dinnerAssigned = true;
        if (node.kind === 'farm') reservedFarms.add(node.id);
        fallbackOrderCmds.push({
          villagerId: villager.id,
          command: {
            kind: 'order', player, entityIds: [villager.id],
            target: { x: node.x, y: node.y }, targetId: node.id,
          },
        });
      }
    }
  }

  // Assignment only ever lands on an idle villager, and a villager is almost
  // never idle: the moment one has nothing to do it acquires whatever is
  // nearest, which at the start of a match is always food, because the wood
  // is beyond the town's sight until the scout finds it. On the old board a
  // wood villager usually sat idle long enough to be told; on the real
  // distance bands it never was, and player after player reached minute
  // thirty with zero wood income. So re-pin: a villager whose slot is wood or
  // gold, working something that is not wood or gold -- not carrying it, not
  // standing at a known node of it -- is sent to the nearest known node.
  // Likewise, a food-slot villager temporarily gathering a fallback resource
  // (wood/gold/stone) returns to food as soon as a completed farm, local
  // dinner or local forage patch is free (#450).
  const isGatheringFood = (v: OwnEntity): boolean => {
    if (v.carrying?.kind === 'food') return true;
    const gId = v.gatherTargetId;
    if (gId === undefined) return false;
    return ownFarmIds.has(gId) || dinnerAnimalIds.has(gId) || foodNodeIds.has(gId);
  };
  let hasFreeLocalFood = !!dinner;
  if (!hasFreeLocalFood) {
    for (let i = 0, len = completedFarms.length; i < len; i++) {
      if (!reservedFarms.has(completedFarms[i].id)) { hasFreeLocalFood = true; break; }
    }
  }
  if (!hasFreeLocalFood) {
    const foodRes = nonFishResourcesByKind.food;
    for (let i = 0, len = foodRes.length; i < len; i++) {
      if (!tc || distance(foodRes[i], tc) <= FOOD_WALK) { hasFreeLocalFood = true; break; }
    }
  }
  const reassignedFoodIds = new Set<number>();
  if (!bellActive) {
    for (const [index, villager] of villagers.entries()) {
      if (constructionWorkers.has(villager.id) || repairWorkers.has(villager.id)
        || returningShepherds.has(villager.id)) continue;
      const wanted = wantedResource(index);
      if (wanted === 'food') {
        if (!hasFreeLocalFood || villager.order !== 'gather' || isGatheringFood(villager)) continue;
        const foodNode = findNearestNode(villager, 'food');
        if (!foodNode) continue;
        if (foodNode.id === dinner?.id) dinnerAssigned = true;
        if (foodNode.kind === 'farm') reservedFarms.add(foodNode.id);
        reassignedFoodIds.add(villager.id);
        commands.push({
          kind: 'order', player, entityIds: [villager.id],
          target: { x: foodNode.x, y: foodNode.y }, targetId: foodNode.id,
        });
        continue;
      }
      if (villager.order === 'idle' || villager.order === 'build'
        || villager.order === 'repair' || villager.order === 'garrison') continue;
      if (villager.carrying?.kind === wanted) continue;
      const nodes = resourceNodesByKind[wanted];
      if (!nodes.length) continue;
      const vx = villager.x, vy = villager.y;
      // O(1) fast path: a villager already gathering a visible `wanted` node within 3 tiles
      // needs no full scan over 1,000+ trees.
      if (villager.gatherTargetId !== undefined) {
        const targetNode = visibleResourceById.get(villager.gatherTargetId);
        if (targetNode && targetNode.resource === wanted) {
          const tdx = targetNode.x - vx, tdy = targetNode.y - vy;
          if (tdx * tdx + tdy * tdy < 9.0001 && Math.hypot(tdx, tdy) < 3) continue;
        }
      }
      let nearAny = false;
      let nearest: Spotted | undefined;
      let bestDist = Infinity;
      let bestLimitSq = Infinity;
      for (let i = 0, len = nodes.length; i < len; i++) {
        const n = nodes[i];
        const dx = n.x - vx, dy = n.y - vy;
        const dSq = dx * dx + dy * dy;
        if (dSq < 9.0001 && Math.hypot(dx, dy) < 3) { nearAny = true; break; }
        if (dSq > bestLimitSq) continue;
        const d = Math.hypot(dx, dy);
        if (d < bestDist || (d === bestDist && (!nearest || n.id < nearest.id))) {
          bestDist = d;
          const lim = d + 1e-6;
          bestLimitSq = lim * lim;
          nearest = n;
        }
      }
      if (nearAny || !nearest) continue;
      commands.push({
        kind: 'order', player, entityIds: [villager.id],
        target: { x: nearest.x, y: nearest.y }, targetId: nearest.id,
      });
    }
  }

  // Redirect other shepherds to the same dinner, and recruit one forager if
  // nobody has begun it. Do not keep killing a new sheep each decision while
  // the original worker is walking home with a load (#85).
  if (dinner && !bellActive) {
    for (const [index, worker] of villagers.entries()) {
      if (constructionWorkers.has(worker.id) || repairWorkers.has(worker.id)
        || returningShepherds.has(worker.id) || reassignedFoodIds.has(worker.id)
        || ASSIGNMENT[index % ASSIGNMENT.length] !== 'food'
        || worker.order !== 'gather' || worker.gatherTargetId === dinner.id) continue;
      const gId = worker.gatherTargetId;
      if (dinnerAssigned && (gId === undefined || !dinnerAnimalIds.has(gId))) continue;
      commands.push({
        kind: 'order', player, entityIds: [worker.id],
        target: { x: dinner.x, y: dinner.y }, targetId: dinner.id,
      });
      dinnerAssigned = true;
    }
  }

  // The scout's job, and the reason the map hands one out: a town center sees
  // eight tiles and the nearest berries are ten away, so until somebody rides
  // out there is nothing known to gather. It walks a widening ring around the
  // base, taking its next heading from the clock so no state has to be kept
  // between decisions and two runs of the same match scout identically.
  for (let si = 0; si < idleScouts.length; si++) {
    const scout = idleScouts[si];
    const leg = Math.floor(observation.time / 12);
    // A turn of about 137 degrees a leg never repeats a heading soon, and the
    // radius steps out and starts again, so the ring is covered rather than
    // one spoke walked over and over.
    const bearing = leg * 2.4;
    const radius = 12 + (leg % 6) * 9;
    const home = tc ?? scout;
    commands.push({
      kind: 'order', player, entityIds: [scout.id],
      target: {
        x: Math.max(1, Math.min(observation.mapWidth - 1, home.x + Math.cos(bearing) * radius)),
        y: Math.max(1, Math.min(observation.mapHeight - 1, home.y + Math.sin(bearing) * radius)),
      },
    });
  }

  // Keep a worker on its foundation until it finishes, even if a new camp's
  // automatic gathering means there are no idle builders this decision. When
  // no villager is idle, avoid pulling an active farmer off a completed farm,
  // and for new farms prefer a food-slot villager currently working fallback
  // wood/gold so it transitions straight onto the finished plot (#450).
  let idleBuilder: OwnEntity | undefined;
  let fallbackNonFarmer: OwnEntity | undefined;
  let fallbackAny: OwnEntity | undefined;
  let farmIdleFood: OwnEntity | undefined;
  let farmFallbackFood: OwnEntity | undefined;
  for (let i = 0, len = villagers.length; i < len; i++) {
    const e = villagers[i];
    if (constructionWorkers.has(e.id) || repairWorkers.has(e.id)) continue;
    if (e.order === 'idle') {
      if (!idleBuilder) idleBuilder = e;
      if (!farmIdleFood && wantedResource(i) === 'food') farmIdleFood = e;
      continue;
    }
    if (e.order === 'build' || e.order === 'repair' || e.order === 'garrison') continue;
    if (!fallbackAny) fallbackAny = e;
    const onFarm = reassignedFoodIds.has(e.id)
      || (e.order === 'gather' && e.gatherTargetId !== undefined && ownFarmIds.has(e.gatherTargetId));
    if (!onFarm && !fallbackNonFarmer) fallbackNonFarmer = e;
    if (!farmFallbackFood && !reassignedFoodIds.has(e.id)
      && e.order === 'gather' && wantedResource(i) === 'food' && !isGatheringFood(e)) {
      farmFallbackFood = e;
    }
  }
  const idleDirect = idleBuilder;
  idleBuilder ??= fallbackNonFarmer ?? fallbackAny;
  const farmBuilder = farmIdleFood ?? idleDirect ?? farmFallbackFood ?? fallbackNonFarmer ?? fallbackAny;
  /**
   * One building per decision. Every `build` retasks the villager it names, so
   * asking the same one for a camp, then a house, then a barracks in a single
   * pass leaves it walking to the last of the three and the first two as
   * foundations nobody is coming back to. Measured: the population sat at 5/5
   * for the first four minutes because the house was always overwritten.
   */
  let builderTasked = bellActive || constructionWorkers.size > 0;
  // Decode once, lazily, only when this decision actually considers a site.
  let siteAllowed: (((kind: BuildingKind, at: Point) => boolean) & { dispose?: () => void }) | undefined;
  const legalSite = (kind: BuildingKind, at: { x: number; y: number }) =>
    (siteAllowed ??= fastObservedBuildingSites(observation))(kind, at);
  const build = (building: BuildingKind, target: { x: number; y: number }, builder = idleBuilder, alreadyLegal = false) => {
    if (builderTasked || !builder) return false;
    // Dock candidates already have their own observation-only shore screen.
    if (!alreadyLegal && building !== 'dock' && !legalSite(building, target)) return false;
    builderTasked = true;
    constructionWorkers.add(builder.id);
    commands.push({ kind: 'build', player, builderIds: [builder.id], building, target });
    return true;
  };
  /**
   * A site is only a site if the town can walk to it: the camps and the dock
   * below are placed by nodes and shores that can be far from home, and a
   * legal-but-unreachable foundation is a hundred-plus wood sunk into a
   * builder that stands at the forest wall for the rest of the match. One
   * explored, obstacle-free tile a builder can stand on within the engine's
   * own build reach of the candidate (its footprint excluded: a foundation
   * blocks the ground under it), on ground connected to the town centre by
   * `observedHomeLand`. An unverifiable board rejects rather than guesses.
   */
  let homeLand: Uint8Array | undefined;
  let homeLandTried = false;
  const siteReachable = (kind: BuildingKind, at: Point): boolean => {
    if (!tc) return false;
    if (!homeLandTried) {
      homeLandTried = true;
      homeLand = observedHomeLand(observation, tc);
    }
    if (!homeLand) return false;
    const half = FALLBACK_BUILDING_HX[kind] ?? 1;
    // The engine's builder range: site radius + villager radius + 0.4.
    const reach = half + 0.6;
    const width = observation.mapWidth, height = observation.mapHeight;
    const cx = Math.floor(at.x), cy = Math.floor(at.y);
    const R = Math.ceil(reach);
    for (let y = cy - R; y <= cy + R; y++) {
      if (y < 0 || y >= height) continue;
      for (let x = cx - R; x <= cx + R; x++) {
        if (x < 0 || x >= width) continue;
        // The nearest point of this tile to the site centre.
        const gx = x > at.x ? x - at.x : x + 1 < at.x ? at.x - (x + 1) : 0;
        const gy = y > at.y ? y - at.y : y + 1 < at.y ? at.y - (y + 1) : 0;
        if (Math.hypot(gx, gy) > reach) continue;
        if (kind !== 'farm' && x < at.x + half && x + 1 > at.x - half
          && y < at.y + half && y + 1 > at.y - half) continue;
        if (homeLand[y * width + x]) return true;
      }
    }
    return false;
  };
  /**
   * The first of these spots with nothing already standing on it.
   *
   * Cycling blindly through candidates and letting the simulation refuse the
   * bad ones looked harmless and was not: with every farm spot occupied, this
   * strategy asked for a farm on every decision of every match -- twenty-three
   * thousand build commands across sixteen matches, all refused -- and each
   * one retasked the villager that was going to build it, so it stood there
   * being told to start something it could never start. Asking what is
   * already there costs one pass over what it can see.
   */
  // Candidate offsets retain the strategy's layout preference. Static overlap,
  // ground and map bounds come from the observation-only legality screen;
  // the former circular bulk estimate also vetoed legal adjacent buildings.
  const clearSpot = (spots: { x: number; y: number }[], kind: BuildingKind) => {
    const offset = Math.floor(observation.time / 3);
    for (let i = 0; i < spots.length; i++) {
      const at = place(spots[(i + offset) % spots.length]);
      if (!legalSite(kind, at)) continue;
      return at;
    }
    return undefined;
  };
  /** Observation-only expanding ring fallback when every nominal candidate is
   * blocked (e.g. tight forest clearing around home, #368, #450). Only admits
   * sites accepted by `legalSite` and connected to home via `siteReachable`. */
  const fallbackSite = (kind: BuildingKind) => {
    for (let r = 3; r <= 16; r++) {
      for (let dx = -r; dx <= r; dx++) {
        const stepY = dx === -r || dx === r ? 1 : 2 * r;
        for (let dy = -r; dy <= r; dy += stepY) {
          const at = place({ x: dx, y: dy });
          if (legalSite(kind, at) && siteReachable(kind, at)) return at;
        }
      }
    }
    return undefined;
  };
  const headroom = observation.populationCap - observation.population;
  // Economy before barracks: the starting wood is exactly enough for either a
  // barracks or a camp and a house, and on a map where the trees are twenty
  // tiles out, spending it all on the barracks buys one militia and then a
  // wood queue that never clears.
  const sortedSupplyCache: Partial<Record<ResourceKind, Spotted[]>> = {};
  let woodCellBuckets: Map<number, Spotted[]> | undefined;
  const CELL_STRIDE = 2048;
  const hasWoodCompany = (node: Spotted, nodes: Spotted[]): boolean => {
    if (!woodCellBuckets) {
      woodCellBuckets = new Map();
      for (let i = 0, len = nodes.length; i < len; i++) {
        const n = nodes[i];
        const key = (Math.floor(n.y / 5) + 512) * CELL_STRIDE + (Math.floor(n.x / 5) + 512);
        let bucket = woodCellBuckets.get(key);
        if (!bucket) { bucket = []; woodCellBuckets.set(key, bucket); }
        bucket.push(n);
      }
    }
    const cx = Math.floor(node.x / 5) + 512;
    const cy = Math.floor(node.y / 5) + 512;
    let neighbours = 0;
    for (let dy = -1; dy <= 1; dy++) {
      const rowKey = (cy + dy) * CELL_STRIDE;
      for (let dx = -1; dx <= 1; dx++) {
        const bucket = woodCellBuckets.get(rowKey + cx + dx);
        if (!bucket) continue;
        for (let i = 0, bLen = bucket.length; i < bLen; i++) {
          const other = bucket[i];
          if (other !== node && Math.abs(other.x - node.x) <= 4 && Math.abs(other.y - node.y) <= 4) {
            if (++neighbours >= 4) return true;
          }
        }
      }
    }
    return false;
  };

  /** Known supply in home-distance order. A served or unsuitable nearest node
   * must not hide another patch that actually needs a camp (#147). */
  const getSortedSupply = (resource: ResourceKind): Spotted[] => {
    let nodes = sortedSupplyCache[resource];
    if (!nodes) {
      const raw = nonFishResourcesByKind[resource];
      const keyed: { node: Spotted; d: number }[] = [];
      for (let i = 0, len = raw.length; i < len; i++) {
        const e = raw[i];
        if ((e.amount ?? 0) <= 0) continue;
        keyed.push({ node: e, d: tc ? distance(tc, e) : 0 });
      }
      keyed.sort((a, b) => a.d - b.d || a.node.id - b.node.id);
      nodes = new Array<Spotted>(keyed.length);
      for (let i = 0; i < keyed.length; i++) nodes[i] = keyed[i].node;
      sortedSupplyCache[resource] = nodes;
    }
    return nodes;
  };
  const forEachSupply = (
    resource: ResourceKind, unservedOnly: boolean,
    visit: (node: Spotted, walk: number) => boolean,
  ): void => {
    const nodes = getSortedSupply(resource);
    if (!nodes.length) return;
    const sites: OwnEntity[] = [];
    for (let i = 0, len = mine.length; i < len; i++) {
      const e = mine[i];
      if (e.buildProgress === undefined && (BANKS[e.kind] ?? []).includes(resource)) sites.push(e);
    }
    const sLen = sites.length;
    const isWood = resource === 'wood';
    for (let i = 0, nLen = nodes.length; i < nLen; i++) {
      const node = nodes[i];
      let walk = Infinity;
      for (let s = 0; s < sLen; s++) {
        const d = distance(sites[s], node);
        if (d < walk) walk = d;
        // This node is skipped regardless of the remaining banks. Keep the
        // exact distance calculation/comparator for every node we do visit.
        if (unservedOnly && walk <= CAMP_RANGE) break;
      }
      if (unservedOnly && walk <= CAMP_RANGE) continue;
      if (isWood && !hasWoodCompany(node, nodes)) continue;
      if (visit(node, walk)) return;
    }
  };

  // Housing before anything else it might spend wood on. Two hundred wood is
  // exactly one camp, and a player who buys the camp first is capped at five
  // population with one villager on wood -- which earns about ten wood a
  // minute, so the twenty-five for a house is four minutes away and nothing
  // else happens in them. Measured: pop 5/5 for the first four minutes of
  // every match, and no barracks until twenty.
  // Build ahead of the cap, not at it. A house takes time to go up, so
  // waiting until there is one place left means standing at the cap for as
  // long as it takes to build -- measured at pop 5/5 for the first four
  // minutes of a match, which starves the villagers that buy the wood that
  // buys the barracks. Two of them at once once the cap is actually reached.
  const houseHeadroom = 3;
  const housesAtOnce = headroom <= 0 ? 2 : 1;
  if (!builderTasked && idleBuilder && observation.populationCap < (observation.populationLimit ?? Infinity)
      && headroom <= houseHeadroom && housesUnderway < housesAtOnce
      && observation.wood >= 25 + (headroom > 0 ? siege?.reserve ?? 0 : 0)) {
    // Cycle deterministically through candidate spots so a blocked placement
    // is retried elsewhere on the next decision.
    const spot = clearSpot(HOUSE_SPOTS, 'house') ?? clearSpot(RANGE_SPOTS, 'house')
      ?? clearSpot(BARRACKS_SPOTS, 'house') ?? fallbackSite('house');
    if (spot) build('house', spot, idleBuilder, true);
  }
  // Either the trees are near a drop site already, or a camp has been built
  // to make them so. Everything downstream prices in wood, so this is also
  // the guard that keeps the starting wood for the lumber camp: buying the
  // mining camp first, in the minutes before the scout has even found the
  // trees, left 15 wood, an income of ten a minute, and a lumber camp that
  // arrived at minute eleven -- measured, on the real distance bands.
  let woodIsHandy = woodCampComplete;
  if (!woodIsHandy) {
    forEachSupply('wood', false, (_node, walk) => {
      woodIsHandy = walk <= CAMP_RANGE;
      return true;
    });
  }
  // Repeated 60-wood farms and extra 100-wood camps can spend every deposit
  // before a newly unlocked military building becomes affordable (#86).
  // Keep housing, first drop sites and the first farm available, but reserve
  // the next range/smith's existing price against discretionary expansion.
  const militaryWoodReserve = Math.max(siege?.reserve ?? 0, repairWoodReserve, observation.age >= 1 && barracks
    ? !range ? 175 : options.blacksmith !== false && !smith ? 150 : 0
    : 0);
  const dockReserve = water && !dock && woodIsHandy ? DOCK_WOOD : 0;
  // A worked forage cluster needs a bank, not another march across the map.
  // Use the existing camp distances/fan, duplicate limits and public legality;
  // reserve only when a known legal site and an observed forager exist.
  const foodCampCost = inca ? 125 : CAMP_COST_WOOD;
  const step = Math.floor(observation.time / 3);
  const campTarget = (kind: BuildingKind, built: Spotted[], node: Spotted, sample: number) => {
    if (!tc) return;
    if (kind === 'mill' && built.some(site => distance(site, node) <= CAMP_RANGE + Math.max(...CAMP_RADII))) return;
    const reach = CAMP_RADII[Math.floor(sample / CAMP_FAN.length) % CAMP_RADII.length];
    const bearing = Math.atan2(tc.y - node.y, tc.x - node.x) + CAMP_FAN[sample % CAMP_FAN.length];
    const target = { x: node.x + Math.cos(bearing) * reach, y: node.y + Math.sin(bearing) * reach };
    if (kind === 'mill' && built.some(site => distance(site,
      { x: Math.round(target.x), y: Math.round(target.y) }) <= CAMP_RANGE)) return;
    return legalSite(kind, target) && siteReachable(kind, target) ? target : undefined;
  };
  let foragePlan: { target: { x: number; y: number }; builder: typeof idleBuilder } | undefined;
  if (!bellActive && woodIsHandy && foodCamps.length < CAMPS_PER_RESOURCE
    && (barracks || !foodCamps.length) && !foodCamps.some(e => e.buildProgress !== undefined)) {
    // The candidate pass does not issue orders until it finishes: membership
    // is fixed here. Preserve villager order within each target's bucket.
    const foragersByTarget = new Map<number, OwnEntity[]>();
    for (const v of villagers) {
      if (v.order !== 'gather' || v.gatherTargetId === undefined
        || constructionWorkers.has(v.id) || repairWorkers.has(v.id)) continue;
      let bucket = foragersByTarget.get(v.gatherTargetId);
      if (!bucket) { bucket = []; foragersByTarget.set(v.gatherTargetId, bucket); }
      bucket.push(v);
    }
    forEachSupply('food', true, node => {
      const foragers = foragersByTarget.get(node.id);
      if (!foragers?.length) return false;
      for (let i = 0; i < CAMP_RADII.length * CAMP_FAN.length; i++) {
        const target = campTarget(foodCamp, foodCamps, node, step + i);
        if (!target) continue;
        const builder = foragers.sort((a, b) => distance(a, target) - distance(b, target) || a.id - b.id)[0];
        foragePlan = { target, builder };
        return true;
      }
      return false;
    });
  }
  const forageReserve = foragePlan ? foodCampCost : 0;
  const forageIssued = !!foragePlan && observation.wood >= foodCampCost
    && build(foodCamp, foragePlan.target, foragePlan.builder, true);
  // The open Settlement is an inert placeholder; retain the already-known
  // Inca125 price rather than letting its zero fallback cost erase the reserve.
  const unreservedWood = () => observation.wood - (forageIssued
    ? Math.max(forageReserve, plannedWood(commands)) : forageReserve + plannedWood(commands));
  const camps = siege?.gatherStone ? [...CAMPS, { resource: 'stone' as const, building: 'mining-camp' as const }] : CAMPS;
  for (const camp of camps) {
    if (builderTasked || !idleBuilder || !tc) break;
    const buildingToUse = inca ? 'settlement' : camp.building;
    const campCost = inca ? 125 : CAMP_COST_WOOD;
    if (observation.wood < campCost + repairWoodReserve) continue;
    if (camp.resource !== 'wood' && !woodIsHandy) continue;
    // Gold waits for the barracks: the mining camp was a hundred wood the
    // barracks was waiting for, and pushed it to minute eleven (measured,
    // seed 1). The mill does not wait -- without it every berry walks
    // thirteen tiles home, and the Feudal Age slipped from eleven minutes to
    // nineteen (also measured).
    if (camp.resource === 'gold' && !barracks) continue;
    const built = mine.filter(e => e.kind === buildingToUse);
    if (built.length && observation.wood < campCost + Math.max(militaryWoodReserve, dockReserve)) continue;
    if (built.length >= CAMPS_PER_RESOURCE) continue;
    // One of each until the barracks is up. Three camps and a mill is four
    // hundred wood, and a player who keeps buying them never saves the
    // hundred and seventy-five that starts an army.
    if (!barracks && built.length >= 1) continue;
    // One at a time: a second would be sited against the same node anyway.
    if (built.some(e => e.buildProgress !== undefined)) continue;
    forEachSupply(camp.resource, true, node => {
      // Do not keep retrying a mill beside the old one as this fan rotates.
      // Its entire placement envelope must clear the existing service area.
      // #147 permits useful nearby wood/mining camps, but not duplicate mills.
      const target = campTarget(buildingToUse, built, node, step);
      return !!(target && build(buildingToUse, target, idleBuilder, true));
    });
  }

  /**
   * A dock serves the town that builds it: the pond it stands on must be
   * nearer this town than every other town the seat knows of. Team-shared
   * vision puts allied ponds on the map and forest roads can make them
   * walkable -- measured, seed 524 seat 2 spent its dock on a teammate's
   * pond 69 tiles out while its own pond sat unexplored eighteen tiles from
   * home -- and the builder then stood at the far pond's bank for the rest
   * of the match. With no other town known (a 1v1 opening), any reachable
   * shore stands.
   */
  let otherTowns: SimulationObservation['entities'] | undefined;
  const ownPondSite = (at: Point): boolean => {
    if (!tc) return false;
    if (!otherTowns) {
      otherTowns = [];
      for (let i = 0, len = obsEntities.length; i < len; i++) {
        const e = obsEntities[i];
        if (e.kind === 'town-center' && e.owner !== player && e.owner !== 0) otherTowns.push(e);
      }
      for (let i = 0, len = obsMemory.length; i < len; i++) {
        const e = obsMemory[i];
        if (e.kind === 'town-center' && e.owner !== player && e.owner !== 0) otherTowns.push(e);
      }
    }
    const mine = distance(at, tc);
    for (let i = 0, len = otherTowns.length; i < len; i++) {
      if (distance(at, otherTowns[i]) < mine) return false;
    }
    return true;
  };

  // A paid foundation and its worker precede any later farm/military order.
  // The owned policy likewise protects housing/wood economy before fishing.
  if (water && !dock && !builderTasked && idleBuilder && woodIsHandy
    && observation.wood >= DOCK_WOOD + militaryWoodReserve) {
    // The rotated candidate first, taken only when it is this town's own
    // pond and the town can walk to its land side. When the rotation offers
    // nothing acceptable -- its eight best-scored shores can all be a
    // teammate's pond behind the forest wall -- fall back to the best
    // acceptable shore this town can actually walk to, so a walled shore
    // never becomes a permanent 150-wood foundation.
    const rotated = fishingDockSite(water, idleBuilder, tc ?? idleBuilder);
    const site = rotated && siteReachable('dock', rotated) && ownPondSite(rotated) ? rotated
      : tc ? reachableFishingDockSite(water, tc,
        at => ownPondSite(at) && siteReachable('dock', at)) : undefined;
    if (site) build('dock', site);
  }

  // Not until the wood is banked somewhere near the trees. The starting wood
  // buys either a barracks or an economy, and a barracks bought first is one
  // militia followed by a wood queue that never clears — the town center is
  // twenty tiles from the nearest forest on a full-size map. (`woodIsHandy`
  // asks about a drop site near *known* wood, not the town center: a player
  // whose camp served a different wood once never built a barracks at all.)
  if (!builderTasked && !range && barracks && barracks.buildProgress === undefined && idleBuilder && observation.age >= 1 && observation.wood >= 175 + repairWoodReserve) {
    const spot = clearSpot(RANGE_SPOTS, 'archery-range') ?? clearSpot(BARRACKS_SPOTS, 'archery-range')
      ?? clearSpot(HOUSE_SPOTS, 'archery-range') ?? fallbackSite('archery-range');
    if (spot) build('archery-range', spot, idleBuilder, true);
  }

  // The blacksmith, after the range is up (Q2). Its lines arm the whole army
  // at once, and the strategy had never seen them: its wish list was three
  // technologies long against sixty-six researchable.
  if (!builderTasked && options.blacksmith !== false && !smith && range && idleBuilder
      && observation.age >= 1 && observation.wood >= 150 + repairWoodReserve) {
    // Any spot list will do -- on some boards the range's five candidates
    // are down to one, and a strategy with no smith buys no technology.
    const spot = clearSpot(RANGE_SPOTS, 'blacksmith') ?? clearSpot(BARRACKS_SPOTS, 'blacksmith')
      ?? clearSpot(HOUSE_SPOTS, 'blacksmith') ?? fallbackSite('blacksmith');
    if (spot) build('blacksmith', spot, idleBuilder, true);
  }

  if (!builderTasked && !barracks && idleBuilder && observation.wood >= 175 + repairWoodReserve && woodIsHandy) {
    // Cycle candidate spots like houses do, and fall back to the other rings
    // plus an observation-only local search when all five nominal sites are
    // blocked so military production is never stranded (#368).
    const spot = clearSpot(BARRACKS_SPOTS, 'barracks')
      ?? clearSpot(RANGE_SPOTS, 'barracks')
      ?? clearSpot(HOUSE_SPOTS, 'barracks')
      ?? fallbackSite('barracks');
    if (spot) build('barracks', spot, idleBuilder, true);
  }

  if (!builderTasked && siege?.needsCastle && observation.stone >= CASTLE_STONE && idleBuilder) {
    const spot = clearSpot(RANGE_SPOTS, 'castle') ?? clearSpot(BARRACKS_SPOTS, 'castle')
      ?? clearSpot(HOUSE_SPOTS, 'castle') ?? fallbackSite('castle');
    if (spot) build('castle', spot, idleBuilder, true);
  }

  // The Castle-Age half of the finishing plan (#124): a siege workshop beside
  // the castle, once the castle stands -- a raze an archer ball can never
  // finish needs a ram, and a ram needs somewhere to come from. Its wood
  // waits behind the military buildings' own reserve, like every other
  // discretionary build here.
  if (!builderTasked && siege?.needsWorkshop && idleBuilder
      && observation.wood >= SIEGE_WORKSHOP_WOOD + forageReserve
        + Math.max(militaryWoodReserve, dockReserve)) {
    const spot = clearSpot(RANGE_SPOTS, 'siege-workshop') ?? clearSpot(BARRACKS_SPOTS, 'siege-workshop')
      ?? clearSpot(HOUSE_SPOTS, 'siege-workshop') ?? fallbackSite('siege-workshop');
    if (spot) build('siege-workshop', spot, idleBuilder, true);
  }

  // Farms keep the food supply alive once the berries and the herd are gone.
  //
  // Waiting for the map to be empty of food was too late, and measurably so:
  // matches ended with eight hundred gold banked and twenty food, because the
  // strategy counted a remembered bush on the far side of the map as a reason
  // not to farm. Anything more than a walk away is not food you are eating, so
  // the question is what is near home -- and from the Feudal Age a player
  // farms whatever else it has, which is what pays for the Castle Age.
  let foodNearby = false;
  if (tc) {
    const foodRes = nonFishResourcesByKind.food;
    for (let i = 0, len = foodRes.length; i < len; i++) {
      const e = foodRes[i];
      if ((e.amount ?? 0) > 0 && distance(e, tc) <= FOOD_WALK) { foodNearby = true; break; }
    }
    if (!foodNearby) {
      for (let i = 0, len = dinnerAnimals.length; i < len; i++) {
        const e = dinnerAnimals[i];
        if (e.resource === 'food' && (e.amount ?? 0) > 0 && !isFishKind(e.node)
          && (observation.time < 10 || e.hp <= 0 || e.owner === player)
          && distance(e, tc) <= FOOD_WALK) {
          foodNearby = true;
          break;
        }
      }
    }
  }
  // Only when the food is actually short. "Farm from the Feudal Age" without
  // that condition asked for a farm every single decision -- twenty-four
  // thousand build commands across sixteen matches, almost all of them
  // rejected onto an occupied spot, and each one retasking the same villager
  // so it never finished anything else.
  const foodShort = observation.food < FOOD_COMFORTABLE;
  // The barracks comes first, exactly as it does before the second camp. A
  // farm is sixty wood and there is always another one worth building, so a
  // player who farms first spends the barracks' hundred and seventy-five wood
  // sixty at a time and never fields a soldier at all -- measured: the first
  // militia arrived after twenty-five minutes and the strategy could no
  // longer beat an opponent who did nothing. One farm before the barracks, so
  // a starving opening is not fatal; the rest afterwards. Farms also require
  // a completed Mill or Inca Settlement (#405).
  const mayFarm = farmVenue !== undefined && (barracks !== undefined || farmsCount < 1);
  if (!builderTasked && (!foodNearby || (observation.age >= 1 && foodShort)) && mayFarm && farmBuilder
      && !farmsUnderway && farmsCount < FARM_SPOTS.length
      && observation.wood >= 60 + forageReserve + (farmsCount ? Math.max(militaryWoodReserve, dockReserve) : repairWoodReserve)) {
    const spot = clearSpot(FARM_SPOTS, 'farm') ?? fallbackSite('farm');
    if (spot) build('farm', spot, farmBuilder, true);
  } else if (!builderTasked && foodShort && (!foodNearby || observation.age >= 1) && farmVenue === undefined
      && !venueUnderway && !foragePlan && idleBuilder && (barracks !== undefined || farmsCount < 1)
      && observation.wood >= foodCampCost + forageReserve + repairWoodReserve) {
    // A map whose food never drew a camp has nothing to unlock farms, and
    // measured, those seats boomed visibly slower once the starting food
    // ran out. Under real food pressure, build the Mill or Inca Settlement
    // beside home first (#405); the farm itself follows once it completes.
    // A comfortable stockpile still buys nothing, so a shore-fish economy
    // keeps its #147 contract of not paying for a land mill.
    // Do not fall back to a r=3 mill beside the TC during the opening before
    // wood is handy and the scout has revealed starting food (#450, bfB).
    const spot = clearSpot(VENUE_SPOTS, foodCamp)
      ?? (woodIsHandy && (observation.age >= 1 || observation.time >= 30) ? fallbackSite(foodCamp) : undefined);
    if (spot) build(foodCamp, spot, idleBuilder, true);
  }

  // Emit deferred fallback gather orders for idle villagers that were not
  // assigned a building foundation in this decision (#450).
  for (let i = 0, len = fallbackOrderCmds.length; i < len; i++) {
    const entry = fallbackOrderCmds[i];
    if (!constructionWorkers.has(entry.villagerId)) commands.push(entry.command);
  }

  // Farms go fallow, and the option that re-sows them is off until somebody
  // asks (issue #24). Nobody had ever asked: by minute thirty-five every
  // farm spot was spent, food income was zero, and two matches in sixteen
  // sat at a gold-rich food-dead stalemate until the clock -- measured, gold
  // banks of 1160 and 1480 beside 164 and 28 food. Enable the toggle as soon
  // as a completed venue is available; no fallow farm is required.
  // For Inca, use their Settlement since they cannot build a Mill (#321).
  if (reseedVenue && !observation.autoReseedFarms) {
    commands.push({ kind: 'reseed', player, buildingId: reseedVenue.id, enabled: true });
  }

  // The next age, and whether it is close enough to be worth saving for.
  const nextAge = AGE_UP[observation.age];
  const ageing = nextAge !== undefined && !observation.researched.includes(nextAge.tech);
  // Save for the age once there is an army to hold the ground -- but only the
  // age's own price. Everything above that is spent, so a player who can
  // already afford the age is never also refusing to build soldiers.
  const banking = ageing && nextAge !== undefined
    // Permit one Dark-Age Champi before saving for Feudal; do not require it
    // before an already affordable age-up (the research rule below is unchanged).
    // This is example-strategy policy, not a free unit or an age-rule override:
    // DAT1350 enables paid Scout2550 production already in the Dark Age.
    && army.length >= (inca && observation.age === 0 ? 1
      : ARMY_BEFORE_AGE[Math.min(observation.age, ARMY_BEFORE_AGE.length - 1)])
    && observation.food < nextAge.food + 50;
  // Track cumulative bank and population across research + training in the
  // same decision batch so one order never double-spends another's food,
  // gold, wood, or population headroom (#372). Trains count their wood in
  // the same bank the wishes and later trains check (#124's rams included).
  let foodLeft = observation.food;
  let goldLeft = observation.gold;
  let researchWoodSpent = 0;
  let trainWoodSpent = 0;
  const availableWood = () => unreservedWood() - researchWoodSpent - trainWoodSpent;
  const researchingBuildings = new Set<number>();

  if (ageing && nextAge && tc && !tc.researching
      && foodLeft >= nextAge.food && goldLeft >= nextAge.gold) {
    commands.push({ kind: 'research', player, buildingId: tc.id, tech: nextAge.tech });
    foodLeft -= nextAge.food;
    goldLeft -= nextAge.gold;
    researchingBuildings.add(tc.id);
  }

  const siegeGold = siege?.goldReserve ?? 0;
  // The trains this decision proposes spend from the same running bank every
  // later gate checks: their food and gold through `foodLeft`/`goldLeft`, and
  // their wood through `trainWoodSpent`, so a trebuchet's two hundred wood is
  // never also promised to a ram, an archer batch or a fishing ship. An
  // affordable age-up keeps proposing the recruit beside it (#199's
  // contract) without either order double-spending the other (#372).
  if (siege?.producer && availableWood() >= TREBUCHET_BUDGET
    && goldLeft >= TREBUCHET_BUDGET && headroom > 0) {
    commands.push({ kind: 'train', player, buildingId: siege.producer.id, unit: 'trebuchet' });
    goldLeft -= TREBUCHET_BUDGET;
    trainWoodSpent += TREBUCHET_BUDGET;
  }
  // Rams are the Castle-Age engine of the same plan; the Imperial Age never
  // runs both at once. Like the trebuchet, the ram's own budget is what
  // every other spender is kept above by `reserve` and `siegeGold`.
  if (siege?.ramProducer && availableWood() >= RAM_WOOD
    && goldLeft >= RAM_GOLD && headroom > 0) {
    commands.push({ kind: 'train', player, buildingId: siege.ramProducer.id, unit: 'battering-ram' });
    goldLeft -= RAM_GOLD;
    trainWoodSpent += RAM_WOOD;
  }
  const plannedPopulation = commands.filter(c => c.kind === 'train').length;
  const wantVillagers = VILLAGERS_BY_AGE[Math.min(observation.age, VILLAGERS_BY_AGE.length - 1)];
  // Spend what the age is not waiting for. Anything on the list it can afford
  // outright, at a building of its own that is standing idle.
  for (const entry of WISH_LIST) {
    // #124's control keeps the pre-finishing repertoire measurable.
    if (options.finishing === false && entry.finishing) continue;
    // The finishing lines exist in the pinned trees, not in the open table.
    if (entry.finishing && !FINISHING_CIVILIZATIONS.includes(observation.civilization)) continue;
    // The engine enforces the DAT's age for real; knowing it here keeps a
    // wish from being a command its venue refuses until the age arrives.
    if (observation.age < entry.age) continue;
    const want = inca && entry.tech === 'man-at-arms'
      ? { ...entry, tech: 'champi-runner', food: 90, gold: 60 } : entry;
    if (options.unavailableTechs?.has(want.tech)) continue;
    if (observation.researched.includes(want.tech)) continue;
    // Saving for an age is saving food; a technology that costs none of it
    // -- loom is fifty gold -- is not what the age is waiting for.
    if (banking && want.food > 0) continue;
    // A wish that spends wood also waits behind the military buildings'
    // reserve, exactly as the camps and farms do: the range the strategy has
    // not built yet is worth more than any economy technology.
    if (foodLeft < want.food
      || observation.wood - researchWoodSpent - trainWoodSpent < want.wood + (want.wood > 0
        ? Math.max(siege?.reserve ?? 0, militaryWoodReserve)
        : (siege?.reserve ?? 0))
      || goldLeft < want.gold + siegeGold) continue;
    // The Inca build Settlements where the others build camps and mills, and
    // the DAT names that same Settlement2556 as the venue for all four
    // economy lines, so that is where the Inca strategy buys them.
    const venue = inca && (want.at === 'lumber-camp' || want.at === 'mining-camp' || want.at === 'mill')
      ? 'settlement' as const : want.at;
    const at = mine.find(e => e.kind === venue && (e.buildProgress ?? 1) >= 1
      && !e.researching && !researchingBuildings.has(e.id));
    if (!at) continue;
    commands.push({ kind: 'research', player, buildingId: at.id, tech: want.tech });
    foodLeft -= want.food;
    goldLeft -= want.gold;
    researchWoodSpent += want.wood;
    researchingBuildings.add(at.id);
    break; // one at a time: the next decision will pick up the next one
  }

  if (tc && !tc.training && villagers.length < wantVillagers
      && foodLeft >= 50 && headroom > plannedPopulation) {
    commands.push({ kind: 'train', player, buildingId: tc.id, unit: 'villager' });
    foodLeft -= 50;
  }
  const infantryGold = inca ? 25 : 20;
  if (
    barracks && (barracks.buildProgress ?? 1) >= 1 && !barracks.training && !banking &&
    foodLeft >= 50 && goldLeft >= infantryGold + siegeGold && headroom > plannedPopulation
  ) {
    // Whatever the barracks actually offers: once an upgrade lands the unit
    // below it is gone from the menu, and asking for one is refused for ever.
    const infantry = inca
      ? observation.researched.includes('elite-champi-warrior') ? 'dat-unit-2554'
        : observation.researched.includes('champi-warrior') ? 'dat-unit-2552'
          : observation.researched.includes('champi-runner') ? 'dat-unit-2588' : 'dat-unit-2550'
      : observation.researched.includes('champion') ? 'champion'
        : observation.researched.includes('two-handed-swordsman') ? 'two-handed-swordsman'
          : observation.researched.includes('long-swordsman') ? 'long-swordsman'
            : observation.researched.includes('man-at-arms') ? 'man-at-arms' : 'militia';
    commands.push({ kind: 'train', player, buildingId: barracks.id, unit: infantry });
    foodLeft -= 50;
    goldLeft -= infantryGold;
  }
  // Archers cost wood and gold rather than food, so they are what a player
  // saving food for the next age can still afford to build -- but the age
  // has a gold price too, and forty-five gold an archer drained it exactly
  // as fast as the food was saved: winners ended matches with nine hundred
  // food and thirty gold. While banking, the age's gold is spoken for.
  const goldFree = !banking || nextAge === undefined
    || goldLeft >= nextAge.gold + 100;
  if (
    range && (range.buildProgress ?? 1) >= 1 && !range.training && goldFree &&
    availableWood() >= 25 + militaryWoodReserve && goldLeft >= 45 + siegeGold && headroom > plannedPopulation
  ) {
    const archer = observation.researched.includes('arbalester') ? 'arbalester'
      : observation.researched.includes('crossbowman') ? 'crossbowman' : 'archer';
    commands.push({ kind: 'train', player, buildingId: range.id, unit: archer });
    goldLeft -= 45;
    trainWoodSpent += 25;
  }

  // March only with an army the age would call one. Three militia marched
  // the moment they existed, and once the barracks stood by minute seven the
  // match was a mutual Dark Age raid decided at fourteen minutes -- no
  // Feudal Age, no technology, no game. A small army stays home and defends.
  const marchAt = [6, 8, 12][Math.min(observation.age, 2)];
  // Endgame raze: militia alone barely dent a town center (DAT armor), so
  // once the enemy field is clear, villagers join the demolition. Only at
  // march strength: "no soldiers in sight" across a fogged map once sent
  // three militia and the whole economy on a fifteen-minute villager rush.
  if (!bellActive && !deadline && !primaryTcThreat && enemyTcVisible && army.length >= marchAt && enemySoldiersCount === 0) {
    // The food villagers stay home. Sending the whole economy stopped every
    // farm for the minutes the town center's twenty-four hundred hit points
    // take to chew through -- which is exactly when the surplus would have
    // paid for the Castle Age.
    const razers = villagers.filter((e, index) =>
      e.order !== 'attack' && e.order !== 'build' && e.order !== 'repair' && e.order !== 'garrison'
      && !constructionWorkers.has(e.id) && !repairWorkers.has(e.id)
      && wantedResource(index) !== 'food' && wantedResource(index) !== 'stone');
    if (razers.length) {
      commands.push({
        kind: 'order', player, entityIds: razers.map(e => e.id).sort((a, b) => a - b),
        target: { x: enemyTcVisible.x, y: enemyTcVisible.y },
        targetId: isVisibleId(enemyTcVisible.id) ? enemyTcVisible.id : undefined,
      });
    }
  }

  // Home base defense (#453): when visible enemies threaten our own Town
  // Center, rally idle or moving home defenders to engage them instead of
  // ignoring the attack or marching away toward the enemy base.
  const homeDefendingIds = new Set<number>();
  if (!deadline && primaryTcThreat && tc) {
    const urgentTc = tc.hp < tc.maxHp * 0.85;
    const defenders: number[] = [];
    for (let i = 0, len = allDefenders.length; i < len; i++) {
      const unit = allDefenders[i];
      if (unit.order !== 'idle' && unit.order !== 'move') continue;
      if (urgentTc ? (unit.order === 'idle' || distance(unit, tc) <= 32) : distance(unit, tc) <= 24) {
        defenders.push(unit.id);
        homeDefendingIds.add(unit.id);
      }
    }
    if (defenders.length) {
      defenders.sort((a, b) => a - b);
      commands.push({
        kind: 'order', player, entityIds: defenders,
        target: { x: primaryTcThreat.x, y: primaryTcThreat.y },
        targetId: primaryTcThreat.id,
      });
    }
  }

  // ...and march in waves, not a trickle. Sending each fresh soldier alone
  // the moment the standing army passed the threshold fed the enemy's front
  // line one meal at a time, and two equal economies ground at a fixed front
  // until the clock (measured: the reseeded farms made the stalemate
  // immortal). Idle soldiers pool at home until there are enough of them to
  // matter, then surge together.
  const idleMilitia = militia.filter(e => e.order === 'idle' && !homeDefendingIds.has(e.id));
  // A pooled wave of five marches regardless of the total: requiring the
  // standing army to pass the age threshold first produced forty-minute
  // standoffs, both armies idle at home, pinned below the threshold by
  // their own food equilibrium while both town centers stood untouched.
  // (Two refinements were tried and reverted, both measured: sending idle
  // soldiers to meet any intruder made every mirror-matched attack repel
  // perfectly and dropped the batch from 14 decided to 4; reinforcing a push
  // already under way did not close the one slow siege it was written for.)
  const responders = army.filter(e => e.order === 'idle' || e.order === 'move');
  if (deadline && responders.length) {
    // Announced defeat takes priority over pooling/raiding. The public marker
    // is a destination, not permission to address an unseen entity by id.
    // Reissuing attacks aborts windup; let already engaged troops finish.
    commands.push({ kind: 'order', player, entityIds: responders.map(e => e.id).sort((a, b) => a - b),
      target: { x: deadline.x, y: deadline.y },
      ...(isVisibleId(deadline.entityId) ? { targetId: deadline.entityId } : {}) });
  } else if (!deadline && (idleMilitia.length >= 5 || (idleMilitia.length && militia.length >= marchAt))) {
    const enemyTc = enemyTcVisible;
    // Anything of theirs that is still standing, nearest first: an army whose
    // only heading was the mirror of its own town center had nowhere to go
    // once that town center fell, and stood in the ruins until the clock ran
    // out with the enemy barracks still up.
    // Buildings only: a negative list of unit names silently gained every
    // Castle Age unit the moment they existed, and sent the army marching at
    // whichever monk it last saw instead of at something that stays put.
    let enemyBuilding: Spotted | undefined;
    if (!enemyTc && (!tc || observation.enemies)) {
      let bestDist = Infinity;
      const leader = idleMilitia[0];
      for (let i = 0, len = enemyBuildings.length; i < len; i++) {
        const e = enemyBuildings[i];
        const d = distance(leader, e);
        if (d < bestDist || (d === bestDist && (!enemyBuilding || e.id < enemyBuilding.id))) {
          bestDist = d;
          enemyBuilding = e;
        }
      }
    }
    // Only 1v1 has a mirrored base. Army waves wait for scouting.
    const target = enemyTc
      ? { x: enemyTc.x, y: enemyTc.y }
      : tc && !observation.enemies ? { x: observation.mapWidth - tc.x, y: tc.y }
      : enemyBuilding ? { x: enemyBuilding.x, y: enemyBuilding.y } : undefined;
    if (target) {
      commands.push({
        kind: 'order', player, entityIds: idleMilitia.map(e => e.id).sort((a, b) => a - b),
        target,
        targetId: enemyTc && isVisibleId(enemyTc.id) ? enemyTc.id : undefined,
      });
    }
  }
  if (siege) commands.push(...siege.orders);
  if (water) {
    commands.push(...fishingOrders(water));
    const producer = fishingProducer(water);
    const plannedPopulation = commands.filter(command => command.kind === 'train').length;
    if (producer && headroom > plannedPopulation
      && availableWood() >= FISHING_SHIP_WOOD + militaryWoodReserve) {
      commands.push({ kind: 'train', player, buildingId: producer.id, unit: 'fishing-ship' });
    }
  }
  if (siteAllowed?.dispose) siteAllowed.dispose();
  return commands;
}
