/**
 * Pure view model for the opt-in seated isometric lobby view (#380).
 *
 * It works only on this seat's authorized `LiveView` (the sanitized protocol
 * observation) and the public launch roster. It never reads a `GameState`,
 * a seed, another seat's data or the observation's `memory` (last-seen)
 * list, and it never reconstructs terrain or visibility that was not sent.
 */
import type { ObservedEntity, TerrainRun } from '../protocol/types';
import type { LiveLaunchInfo, LiveView } from '../shared/lobby-live-protocol';
import type { Point } from '../sim/types';
import { isoToWorld, worldToIso } from './iso';
import { publicScoreRows, type ScoreRow, type SelectionInfo } from './hud';

/** The explored-terrain cache for one observation epoch. `terrain` and
 * `explored` are kept separately: a missing mask is unknown, never inferred. */
export interface TerrainObservation {
  width: number;
  height: number;
  terrain?: Int16Array;
  explored?: Uint8Array;
}

export function decodeTerrain(rows: readonly TerrainRun[][], width: number, height: number): Int16Array {
  const grid = new Int16Array(width * height).fill(-1);
  rows.slice(0, height).forEach((row, y) => {
    let x = 0;
    for (const [length, terrain] of row) {
      if (length <= 0) continue;
      grid.fill(terrain, y * width + x, y * width + Math.min(width, x + length));
      x += length;
      if (x >= width) break;
    }
  });
  return grid;
}

export function decodeExplored(rows: readonly string[], width: number, height: number): Uint8Array {
  const mask = new Uint8Array(width * height);
  for (let y = 0; y < Math.min(height, rows.length); y++) {
    const row = rows[y]!;
    for (let x = 0; x < Math.min(width, row.length); x++) {
      if (row[x] === '1') mask[y * width + x] = 1;
    }
  }
  return mask;
}

/**
 * Fold one `view` into the previous observation for the same epoch. The host
 * omits `terrain` and `explored` while the fog string is unchanged; retaining
 * the last arrays is correct only within that epoch. Callers must discard the
 * cache (pass `undefined`) on welcome/reconnect or seat replacement.
 */
export function updateTerrainObservation(
  previous: TerrainObservation | undefined,
  view: Pick<LiveView, 'terrain' | 'explored' | 'mapWidth' | 'mapHeight'>,
): TerrainObservation {
  const { mapWidth: width, mapHeight: height } = view;
  const same = !!previous && previous.width === width && previous.height === height;
  const base = same ? previous : undefined;
  if (base && !view.terrain && !view.explored) return base;
  const terrain = view.terrain ? decodeTerrain(view.terrain, width, height) : base?.terrain;
  const explored = view.explored ? decodeExplored(view.explored, width, height) : base?.explored;
  return {
    width, height,
    ...(terrain ? { terrain } : {}),
    ...(explored ? { explored } : {}),
  };
}

export interface VisibleTile {
  x: number;
  y: number;
  terrain: number;
}

export interface TileBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

/**
 * Only tiles reported explored AND with reported terrain. Unexplored tiles,
 * missing visibility masks and `terrain === -1` are omitted, never guessed.
 */
export function visibleTerrain(observation: TerrainObservation | undefined, bounds?: TileBounds): VisibleTile[] {
  if (!observation?.terrain || !observation.explored) return [];
  const { width, height, terrain, explored } = observation;
  const minX = Math.max(0, Math.floor(bounds?.minX ?? 0));
  const minY = Math.max(0, Math.floor(bounds?.minY ?? 0));
  const maxX = Math.min(width, Math.ceil(bounds?.maxX ?? width));
  const maxY = Math.min(height, Math.ceil(bounds?.maxY ?? height));
  const tiles: VisibleTile[] = [];
  for (let y = minY; y < maxY; y++) {
    for (let x = minX; x < maxX; x++) {
      const at = y * width + x;
      if (explored[at] !== 1) continue;
      const terrainAt = terrain[at]!;
      if (terrainAt < 0) continue;
      tiles.push({ x, y, terrain: terrainAt });
    }
  }
  return tiles;
}

/** Only currently visible entities leave the wire; `memory` is prior data
 * and is deliberately never part of the render or pick lists. */
export function presentEntities(view: LiveView | undefined): readonly ObservedEntity[] {
  return view?.entities ?? [];
}

/** Keep a selection only while it is still a present, own entity. */
export function reconcileSelection(selected: number | undefined, view: LiveView | undefined, seat: number): number | undefined {
  if (selected === undefined) return undefined;
  return presentEntities(view).some(entity => entity.id === selected && entity.owner === seat) ? selected : undefined;
}

export function nearestEntity(
  entities: readonly ObservedEntity[], at: Point, reach: number, accept: (entity: ObservedEntity) => boolean,
): ObservedEntity | undefined {
  let best: ObservedEntity | undefined;
  let distance = reach;
  for (const entity of entities) {
    if (!accept(entity)) continue;
    const gap = Math.hypot(entity.x - at.x, entity.y - at.y);
    if (gap <= distance) { best = entity; distance = gap; }
  }
  return best;
}

/** Left-click pick: own, present entities only. */
export function pickOwnEntity(
  view: LiveView | undefined, seat: number, at: Point, reach = 0.9,
): ObservedEntity | undefined {
  return nearestEntity(presentEntities(view), at, reach, entity => entity.owner === seat);
}

/** Right-click context target: a present, non-own entity near the cursor. */
export function pickOrderTarget(
  view: LiveView | undefined, seat: number, at: Point, reach = 0.7,
): ObservedEntity | undefined {
  return nearestEntity(presentEntities(view), at, reach, entity => entity.owner !== seat);
}

export interface SeatedCamera {
  /** Tile coordinates at the centre of the viewport. */
  x: number;
  y: number;
}

export interface ScreenScale {
  /** Screen pixels per isometric world pixel (iso.ts TILE_W = 96 px). */
  zoom: number;
  width: number;
  height: number;
}

/** Move the camera along viewport axes, not the diagonals of the board. */
export function panCamera(camera: SeatedCamera, key: string, zoom: number): SeatedCamera | undefined {
  const dx = key === 'ArrowLeft' || key === 'a' ? -1 : key === 'ArrowRight' || key === 'd' ? 1 : 0;
  const dy = key === 'ArrowUp' || key === 'w' ? -1 : key === 'ArrowDown' || key === 's' ? 1 : 0;
  if (!dx && !dy) return undefined;
  const step = isoToWorld(dx * 60 / zoom, -dy * 60 / zoom);
  return { x: camera.x + step.x, y: camera.y + step.y };
}

/** Tile point -> drawing-buffer pixel, matching the Three orthographic camera. */
export function projectTile(point: Point, camera: SeatedCamera, scale: ScreenScale): Point {
  const centre = worldToIso(camera.x, camera.y);
  const iso = worldToIso(point.x, point.y);
  return {
    x: scale.width / 2 + (iso.x - centre.x) * scale.zoom,
    y: scale.height / 2 - (iso.y - centre.y) * scale.zoom,
  };
}

/** Drawing-buffer pixel -> tile point, the inverse of `projectTile`. */
export function tileAtScreen(screen: Point, camera: SeatedCamera, scale: ScreenScale): Point {
  const centre = worldToIso(camera.x, camera.y);
  const iso = {
    x: centre.x + (screen.x - scale.width / 2) / scale.zoom,
    y: centre.y - (screen.y - scale.height / 2) / scale.zoom,
  };
  return isoToWorld(iso.x, iso.y);
}

function kindLabel(kind: string): string {
  const words = kind.replace(/-/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * Selection panel data built only from the present `ObservedEntity`: public
 * name and hit points, plus training/research progress the host already
 * reports for this seat's own buildings. No hidden statistics are invented.
 */
export function seatedSelectionInfo(entity: ObservedEntity | undefined, seat: number): SelectionInfo | undefined {
  if (!entity || entity.owner !== seat) return undefined;
  const details = [`Seat ${entity.owner}`, `HP ${entity.hp}/${entity.maxHp}`];
  if (entity.training) details.push(`Training ${kindLabel(entity.training.kind)} (${Math.ceil(entity.training.remainingSeconds)} s)`);
  if (entity.researching) details.push(`Researching ${entity.researching.tech} (${Math.ceil(entity.researching.remainingSeconds)} s)`);
  if (entity.researchQueue && entity.researchQueue.length) details.push(`Queued research: ${entity.researchQueue.join(', ')}`);
  return {
    name: `${kindLabel(entity.kind)} #${entity.id}`,
    hp: entity.hp,
    maxHp: entity.maxHp,
    details,
  };
}

/**
 * Score rows from the public launch roster and this seat's own observation's
 * public `scores`. A seat whose score is absent stays without a score instead
 * of showing an invented zero.
 */
export function seatedScoreRows(
  launch: LiveLaunchInfo | undefined, view: LiveView | undefined, seat: number, colorOf: (seatId: number) => string,
): ScoreRow[] {
  const scores: Partial<Record<number, number>> = view?.scores ?? {};
  const rows = (launch?.seats ?? []).map(info => {
    const score = scores[info.id];
    return { id: info.id, team: info.team, ...(typeof score === 'number' ? { score } : {}) };
  });
  return publicScoreRows(rows, seat, id => ({ color: colorOf(id), name: `Player ${id}` }));
}

export interface OwnResources {
  food: number;
  wood: number;
  gold: number;
  stone: number;
  population: number;
  populationCap: number;
  time: number;
}

/** Own resources/time exactly as this seat's view reports them. */
export function ownResources(view: LiveView | undefined): OwnResources | undefined {
  if (!view) return undefined;
  return {
    food: view.food, wood: view.wood, gold: view.gold, stone: view.stone,
    population: view.population, populationCap: view.populationCap, time: view.time,
  };
}
