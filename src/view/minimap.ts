import type { DeepReadonly, Entity, EntityKind, PlayerId, Point, ResourceKind, UnitKind, ReadonlyGameState } from '../sim/types';
import { isBuilding, isUnit, NODE_OF_RESOURCE, type NodeKind } from '../sim/data';
import { rulesForPlayer } from '../sim/civilizations';
import { visibilityFor } from '../sim/army-teams';
import type { ContentAssets, ImportedTerrain } from './assets';
import { playerColorHex } from './sprites';
import { treasonMarkers } from '../sim/regicide';

/**
 * Resource dots without owned content. With it, the DAT's own
 * `minimap_color` per node is drawn (`ResourceNodeRules.minimapColor`).
 * Trees carry none, so their wood overlay uses the owned Forest terrain's
 * palette instead of overriding it with a colour sampled from a scaled image.
 */
const RESOURCE_COLORS: Record<string, string> = {
  food: '#c4506e',
  wood: '#298c21',
  gold: '#e8c04a',
  stone: '#9aa0a6',
};
function resourceColor(
  state: ReadonlyGameState, resource: string | undefined, node?: NodeKind,
  woodShade?: readonly [number, number, number],
): string {
  const kind = resource ?? 'wood';
  const own = state.rules.nodes[node ?? NODE_OF_RESOURCE[kind as ResourceKind]]?.minimapColor;
  const color = own ?? (kind === 'wood' ? woodShade : undefined);
  return color ? `rgb(${color[0]},${color[1]},${color[2]})` : RESOURCE_COLORS[kind];
}
/** A gaia animal in the DAT's own dot -- a sheep is food-green, not white. */
function gaiaColor(state: ReadonlyGameState, kind: string): string | undefined {
  const own = state.rules.units[kind as UnitKind]?.minimapColor;
  return own && `rgb(${own[0]},${own[1]},${own[2]})`;
}

/** AoE-style diamond minimap with fog, entity dots, and the camera diamond. */
/** Fog shades, as RGB triples so the per-tile buffer can be written directly. */
export const MINIMAP_UNEXPLORED = [0x00, 0x00, 0x00] as const;
const UNEXPLORED = MINIMAP_UNEXPLORED;
const IN_SIGHT = [0x6f, 0x8f, 0x4a] as const;
const WATER = [0x38, 0x78, 0xa8] as const;
const SHALLOWS = [0x68, 0xa8, 0xc4] as const;
const ROAD = [0xa8, 0x7d, 0x4e] as const;
const FOREST = [0x31, 0x5f, 0x35] as const;
const REMEMBERED_FACTOR = 0.55;

/**
 * Open-content dot colours for the command seats (#374). Seats 1 and 2 repeat
 * `sprites.ts`'s two-player palette exactly, so a legacy match's minimap is
 * unchanged; seats 3–5 previously all fell back to white, which read as one
 * blob in a five-seat match. Our own picks, not the DAT's — with owned content
 * the manifest's per-player `minimapColor` wins for every seat.
 */
export const SEAT_DOT_COLORS: Record<number, string> = {
  1: '#1a6cff', 2: '#e02b2b', 3: '#37c837', 4: '#e8c04a', 5: '#3bc6c6',
};

/** DAT shade index: light, flat, dark. The human's editor reference (2026-09-22)
 * shows light on screen-right-facing slopes. With +x down-left and +y
 * down-right, the corresponding height gradient is +dx - dy, not -dx - dy.
 * The discrete gradient classifier remains an approximation (ledger #96). */
export function minimapReliefShade(
  state: Pick<ReadonlyGameState, 'width' | 'height' | 'elevation'>, x: number, y: number,
): 0 | 1 | 2 {
  const { width, height, elevation } = state;
  if (!elevation || elevation.length === 0 || width <= 0 || height <= 0) return 1;
  const maxX = width - 1;
  const maxY = height - 1;
  const tx = Math.max(0, Math.min(maxX, Math.floor(x)));
  const ty = Math.max(0, Math.min(maxY, Math.floor(y)));
  const row = ty * width;
  const centre = elevation[row + tx] ?? 0;
  const posX = elevation[row + (tx < maxX ? tx + 1 : maxX)] ?? centre;
  const negX = elevation[row + (tx > 0 ? tx - 1 : 0)] ?? centre;
  const negY = elevation[(ty > 0 ? ty - 1 : 0) * width + tx] ?? centre;
  const posY = elevation[(ty < maxY ? ty + 1 : maxY) * width + tx] ?? centre;
  const gradient = posX - negX + negY - posY;
  return gradient > 1e-6 ? 0 : gradient < -1e-6 ? 2 : 1;
}

const RGBA_CLAMP_BYTES = new Uint8ClampedArray(4);
const RGBA_CLAMP_WORD = new Uint32Array(RGBA_CLAMP_BYTES.buffer);
function packMinimapRgba(r: number, g: number, b: number): number {
  RGBA_CLAMP_BYTES[0] = r;
  RGBA_CLAMP_BYTES[1] = g;
  RGBA_CLAMP_BYTES[2] = b;
  RGBA_CLAMP_BYTES[3] = 255;
  return RGBA_CLAMP_WORD[0];
}
const UNEXPLORED_WORD = packMinimapRgba(UNEXPLORED[0], UNEXPLORED[1], UNEXPLORED[2]);
const TERRAIN_LUT_CAP = 256;

const FOG_STATE_UNEXPLORED = 0;
const FOG_STATE_REMEMBERED = 1;
const FOG_STATE_VISIBLE = 2;
const FOG_STATE_INVALID = 255;
const FOG_PACK_BYTES = new Uint8Array(4);
const FOG_PACK_I32 = new Int32Array(FOG_PACK_BYTES.buffer);
function packFogQuad(a: number, b: number, c: number, d: number): number {
  FOG_PACK_BYTES[0] = a;
  FOG_PACK_BYTES[1] = b;
  FOG_PACK_BYTES[2] = c;
  FOG_PACK_BYTES[3] = d;
  return FOG_PACK_I32[0];
}
const FOG_QUAD_UNEXPLORED = packFogQuad(0, 0, 0, 0);
const FOG_QUAD_REMEMBERED = packFogQuad(1, 1, 1, 1);
const FOG_QUAD_VISIBLE = packFogQuad(2, 2, 2, 2);

const FOG_BLOCK_UNEXPLORED = 0;
const FOG_BLOCK_REMEMBERED = 1;
const FOG_BLOCK_VISIBLE = 2;
const FOG_BLOCK_MIXED = 3;
const DIRTY_TILE_CAP = 4096;

interface TerrainDiffResult {
  changed: boolean;
  dirtyTilesCount: number;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

function writeMinimapTilePixel(
  pixels32: Uint32Array,
  index: number,
  fogState: number,
  terrain: readonly number[],
  lut: Uint32Array,
  hasShades: Uint8Array,
  reliefShades: Uint8Array | undefined,
  palette: Map<number, ImportedTerrain>,
  state: ReadonlyGameState,
  width: number,
  mode: MinimapColorMode,
): void {
  if (fogState === FOG_STATE_UNEXPLORED) {
    pixels32[index] = UNEXPLORED_WORD;
    return;
  }
  const remembered = fogState === FOG_STATE_REMEMBERED ? 1 : 0;
  const t = terrain[index] ?? 0;
  if (t >= 0 && t < TERRAIN_LUT_CAP) {
    const shade = reliefShades && hasShades[t] ? reliefShades[index] : 1;
    pixels32[index] = lut[(t * 3 + shade) * 2 + remembered];
    return;
  }
  const slot = palette.get(t);
  const tx = index % width;
  const ty = (index - tx) / width;
  const baseColor = (slot && reliefColor(state, tx, ty, slot))
    ?? (t === 1 ? WATER : t === 24 ? ROAD : t === 10 ? FOREST : IN_SIGHT);
  const colorModed = minimapTerrainColor(baseColor, mode) ?? UNEXPLORED;
  const factor = remembered ? REMEMBERED_FACTOR : 1;
  pixels32[index] = packMinimapRgba(colorModed[0] * factor, colorModed[1] * factor, colorModed[2] * factor);
}

/** Tight, closure-free 6-arg scanner over 16-tile fog blocks so V8 TurboFan
 * keeps `explored`, `visible`, `blockState`, and `fog32` in registers (~0.19 ms
 * on 392x392 Windsor). Returns the number of changed block indices written to
 * `dirtyBlocks` (or -1 if `dirtyBlocks` overflows). */
function scanDirtyFogBlocks(
  explored: readonly number[],
  visible: readonly number[],
  fog32: Int32Array,
  blockState: Uint8Array,
  blocks: number,
  dirtyBlocks: Int32Array,
): number {
  let count = 0;
  const cap = dirtyBlocks.length;
  for (let b = 0, i = 0; b < blocks; b++, i += 16) {
    const st = blockState[b];
    if (st === FOG_BLOCK_UNEXPLORED) {
      if ((explored[i] | explored[i + 1] | explored[i + 2] | explored[i + 3]
        | explored[i + 4] | explored[i + 5] | explored[i + 6] | explored[i + 7]
        | explored[i + 8] | explored[i + 9] | explored[i + 10] | explored[i + 11]
        | explored[i + 12] | explored[i + 13] | explored[i + 14] | explored[i + 15]) === 0) {
        continue;
      }
    } else if (st === FOG_BLOCK_REMEMBERED) {
      if ((visible[i] | visible[i + 1] | visible[i + 2] | visible[i + 3]
        | visible[i + 4] | visible[i + 5] | visible[i + 6] | visible[i + 7]
        | visible[i + 8] | visible[i + 9] | visible[i + 10] | visible[i + 11]
        | visible[i + 12] | visible[i + 13] | visible[i + 14] | visible[i + 15]) === 0
        && (explored[i] & explored[i + 1] & explored[i + 2] & explored[i + 3]
        & explored[i + 4] & explored[i + 5] & explored[i + 6] & explored[i + 7]
        & explored[i + 8] & explored[i + 9] & explored[i + 10] & explored[i + 11]
        & explored[i + 12] & explored[i + 13] & explored[i + 14] & explored[i + 15]) === 1) {
        continue;
      }
    } else if (st === FOG_BLOCK_VISIBLE) {
      if ((visible[i] & visible[i + 1] & visible[i + 2] & visible[i + 3]
        & visible[i + 4] & visible[i + 5] & visible[i + 6] & visible[i + 7]
        & visible[i + 8] & visible[i + 9] & visible[i + 10] & visible[i + 11]
        & visible[i + 12] & visible[i + 13] & visible[i + 14] & visible[i + 15]
        & explored[i] & explored[i + 1] & explored[i + 2] & explored[i + 3]
        & explored[i + 4] & explored[i + 5] & explored[i + 6] & explored[i + 7]
        & explored[i + 8] & explored[i + 9] & explored[i + 10] & explored[i + 11]
        & explored[i + 12] & explored[i + 13] & explored[i + 14] & explored[i + 15]) === 1) {
        continue;
      }
    } else {
      const qBase = b << 2;
      let diff = false;
      for (let k = 0; k < 4; k++) {
        const idx = i + (k << 2);
        const f0 = explored[idx] !== 1 ? 0 : (visible[idx] === 1 ? 2 : 1);
        const f1 = explored[idx + 1] !== 1 ? 0 : (visible[idx + 1] === 1 ? 2 : 1);
        const f2 = explored[idx + 2] !== 1 ? 0 : (visible[idx + 2] === 1 ? 2 : 1);
        const f3 = explored[idx + 3] !== 1 ? 0 : (visible[idx + 3] === 1 ? 2 : 1);
        if (fog32[qBase + k] !== (f0 | (f1 << 8) | (f2 << 16) | (f3 << 24))) {
          diff = true;
          break;
        }
      }
      if (!diff) continue;
    }
    if (count >= 0) {
      if (count < cap) dirtyBlocks[count++] = b;
      else count = -1;
    }
  }
  return count;
}

/** Update pixels, block summaries, dirty rect, and dirty tile list ONLY for
 * blocks flagged by `scanDirtyFogBlocks` (typically ~10 of 9,604 blocks). */
function applyDirtyFogBlocks(
  explored: readonly number[],
  visible: readonly number[],
  fogBytes: Uint8Array,
  fog32: Int32Array,
  blockState: Uint8Array,
  pixels32: Uint32Array,
  terrain: readonly number[],
  lut: Uint32Array,
  hasShades: Uint8Array,
  reliefShades: Uint8Array | undefined,
  palette: Map<number, ImportedTerrain>,
  state: ReadonlyGameState,
  width: number,
  height: number,
  mode: MinimapColorMode,
  dirtyBlocks: Int32Array,
  dirtyBlockCount: number,
  dirtyTiles: Int32Array,
  out: TerrainDiffResult,
): void {
  const total = width * height;
  const blocks = total >>> 4;
  let changed = false;
  let dirtyCount = 0;
  let minX = width;
  let maxX = -1;
  let minY = height;
  let maxY = -1;
  const dirtyCap = dirtyTiles.length;

  const visitBlock = (b: number) => {
    const i = b << 4;
    const qBase = b << 2;
    let blockChanged = false;
    for (let k = 0; k < 4; k++) {
      const idx = i + (k << 2);
      const f0 = explored[idx] !== 1 ? 0 : (visible[idx] === 1 ? 2 : 1);
      const f1 = explored[idx + 1] !== 1 ? 0 : (visible[idx + 1] === 1 ? 2 : 1);
      const f2 = explored[idx + 2] !== 1 ? 0 : (visible[idx + 2] === 1 ? 2 : 1);
      const f3 = explored[idx + 3] !== 1 ? 0 : (visible[idx + 3] === 1 ? 2 : 1);
      const w = f0 | (f1 << 8) | (f2 << 16) | (f3 << 24);
      const prev = fog32[qBase + k];
      if (prev !== w) {
        fog32[qBase + k] = w;
        blockChanged = true;
        if ((prev & 0xff) !== f0) {
          writeMinimapTilePixel(pixels32, idx, f0, terrain, lut, hasShades, reliefShades, palette, state, width, mode);
          const tx = idx % width;
          const ty = (idx - tx) / width;
          if (tx < minX) minX = tx;
          if (tx > maxX) maxX = tx;
          if (ty < minY) minY = ty;
          if (ty > maxY) maxY = ty;
          if (dirtyCount >= 0) dirtyCount = dirtyCount < dirtyCap ? (dirtyTiles[dirtyCount] = idx, dirtyCount + 1) : -1;
        }
        if (((prev >>> 8) & 0xff) !== f1) {
          const idx1 = idx + 1;
          writeMinimapTilePixel(pixels32, idx1, f1, terrain, lut, hasShades, reliefShades, palette, state, width, mode);
          const tx = idx1 % width;
          const ty = (idx1 - tx) / width;
          if (tx < minX) minX = tx;
          if (tx > maxX) maxX = tx;
          if (ty < minY) minY = ty;
          if (ty > maxY) maxY = ty;
          if (dirtyCount >= 0) dirtyCount = dirtyCount < dirtyCap ? (dirtyTiles[dirtyCount] = idx1, dirtyCount + 1) : -1;
        }
        if (((prev >>> 16) & 0xff) !== f2) {
          const idx2 = idx + 2;
          writeMinimapTilePixel(pixels32, idx2, f2, terrain, lut, hasShades, reliefShades, palette, state, width, mode);
          const tx = idx2 % width;
          const ty = (idx2 - tx) / width;
          if (tx < minX) minX = tx;
          if (tx > maxX) maxX = tx;
          if (ty < minY) minY = ty;
          if (ty > maxY) maxY = ty;
          if (dirtyCount >= 0) dirtyCount = dirtyCount < dirtyCap ? (dirtyTiles[dirtyCount] = idx2, dirtyCount + 1) : -1;
        }
        if (((prev >>> 24) & 0xff) !== f3) {
          const idx3 = idx + 3;
          writeMinimapTilePixel(pixels32, idx3, f3, terrain, lut, hasShades, reliefShades, palette, state, width, mode);
          const tx = idx3 % width;
          const ty = (idx3 - tx) / width;
          if (tx < minX) minX = tx;
          if (tx > maxX) maxX = tx;
          if (ty < minY) minY = ty;
          if (ty > maxY) maxY = ty;
          if (dirtyCount >= 0) dirtyCount = dirtyCount < dirtyCap ? (dirtyTiles[dirtyCount] = idx3, dirtyCount + 1) : -1;
        }
      }
    }
    if (blockChanged) {
      changed = true;
      const w0 = fog32[qBase], w1 = fog32[qBase + 1], w2 = fog32[qBase + 2], w3 = fog32[qBase + 3];
      if ((w0 | w1 | w2 | w3) === 0) blockState[b] = FOG_BLOCK_UNEXPLORED;
      else if (w0 === FOG_QUAD_REMEMBERED && w1 === FOG_QUAD_REMEMBERED
        && w2 === FOG_QUAD_REMEMBERED && w3 === FOG_QUAD_REMEMBERED) blockState[b] = FOG_BLOCK_REMEMBERED;
      else if (w0 === FOG_QUAD_VISIBLE && w1 === FOG_QUAD_VISIBLE
        && w2 === FOG_QUAD_VISIBLE && w3 === FOG_QUAD_VISIBLE) blockState[b] = FOG_BLOCK_VISIBLE;
      else blockState[b] = FOG_BLOCK_MIXED;
    }
  };

  if (dirtyBlockCount < 0) {
    for (let b = 0; b < blocks; b++) visitBlock(b);
  } else {
    for (let d = 0; d < dirtyBlockCount; d++) visitBlock(dirtyBlocks[d]);
  }
  for (let i = blocks << 4; i < total; i++) {
    const f = explored[i] !== 1 ? 0 : (visible[i] === 1 ? 2 : 1);
    if (fogBytes[i] !== f) {
      fogBytes[i] = f;
      writeMinimapTilePixel(pixels32, i, f, terrain, lut, hasShades, reliefShades, palette, state, width, mode);
      const tx = i % width;
      const ty = (i - tx) / width;
      if (tx < minX) minX = tx;
      if (tx > maxX) maxX = tx;
      if (ty < minY) minY = ty;
      if (ty > maxY) maxY = ty;
      if (dirtyCount >= 0) dirtyCount = dirtyCount < dirtyCap ? (dirtyTiles[dirtyCount] = i, dirtyCount + 1) : -1;
      changed = true;
    }
  }
  out.changed = changed;
  out.dirtyTilesCount = dirtyCount;
  out.minX = minX;
  out.maxX = maxX;
  out.minY = minY;
  out.maxY = maxY;
}

function hashMinimapResource(
  id: number,
  x: number,
  y: number,
  kind: string | undefined,
  node: string | undefined,
): number {
  const qx = Math.round(x * 1024);
  const qy = Math.round(y * 1024);
  const kc = kind ? kind.charCodeAt(0) : 0;
  const nc = node ? (node.charCodeAt(0) | (node.charCodeAt(node.length - 1) << 8)) : 0;
  return Math.imul(id, 2654435761)
    ^ Math.imul(qx + 1, 2246822519)
    ^ Math.imul(qy + 1, 3266489917)
    ^ Math.imul((kc << 16) | nc, 668265263);
}

function reliefColor(state: ReadonlyGameState, x: number, y: number, slot: ImportedTerrain) {
  return slot.minimapShades?.[minimapReliefShade(state, x, y)] ?? slot.minimapColor;
}

/** Compact building dot: 2 backing pixels become about 3px in the owned
 * 2000px-wide HUD (MapView is 720 reference pixels, our buffer 240).
 * Measured against hud-bottom-2026-09-17.png, not a world-space footprint.
 * Live and remembered buildings use this same marker. */
const BUILDING_DOT_SIZE = 2;

/** Keep resources at roughly one map tile rather than a fixed three pixels.
 * A fixed dot made each Windsor tree cover about 10 surveyed tiles and turned
 * its minimap into an apparently solid forest. */
export function minimapResourceDotSize(width: number, height: number): number {
  return Math.max(1, Math.min(3, 360 / Math.max(width, height)));
}

export type MinimapColorMode = 'color' | 'grayscale' | 'noterrain';
export type MinimapFilter = 'all' | 'military' | 'economy';

/** Apply color mode transformation to terrain RGB. Grayscale uses standard luminance formula. */
export function minimapTerrainColor(
  rgb: readonly [number, number, number] | undefined,
  mode: MinimapColorMode,
): readonly [number, number, number] | undefined {
  if (!rgb) return undefined;
  if (mode === 'color') return rgb;
  if (mode === 'grayscale') {
    const lum = Math.round(rgb[0] * 0.299 + rgb[1] * 0.587 + rgb[2] * 0.114);
    return [lum, lum, lum];
  }
  // Help 40048 says No Terrain, not land-only: the caller uses black for all tiles.
  return undefined;
}

/**
 * Determine if an entity should be shown given the current filter.
 * Owned help 41051: combat units only; 41053: own idle villagers/trade
 * units and all players' trade buildings. DAT-backed capabilities avoid
 * roster lists. Mapping combat/support and trade producers remains inferred.
 */
export function minimapShowsEntity(
  entity: DeepReadonly<Pick<Entity, 'kind' | 'owner'> & Partial<Pick<Entity, 'order' | 'convertedRules'>>>,
  state: ReadonlyGameState,
  player: PlayerId,
  filter: MinimapFilter,
): boolean {
  if (filter === 'all') return true;
  const { kind, owner } = entity;
  if (kind === 'resource') return false;
  const rules = rulesForPlayer(state, owner);
  if (isBuilding(kind)) {
    return filter === 'economy' && Object.values(rules.units).some(unit =>
      (unit.tradeRatePerSecond ?? 0) > 0 && unit.trainedAt === kind);
  }
  if (!isUnit(kind)) return false;
  const unit = entity.convertedRules ?? rules.units[kind];
  const villager = unit.datClass === 4; // owned XS cVillagerClass = 904 (class + 900)
  if (filter === 'economy') return owner === player &&
    ((villager && entity.order?.kind === 'idle') || (unit.tradeRatePerSecond ?? 0) > 0);
  return !villager && !unit.gather && !unit.foodAmount &&
    (unit.attacks.some(attack => attack.amount > 0) || !!unit.convert || !!unit.heal);
}

export class Minimap {
  playerColor?: (owner: number) => string | undefined;
  private context: CanvasRenderingContext2D;
  /** Flares dropped on the map: where, and when they were lit (ms). */
  private flares: { x: number; y: number; at: number; owner?: number }[] = [];
  /** Under-attack combat pings: pulsing red/white rings on the minimap. */
  private attackAlerts: { x: number; y: number; at: number; town: boolean }[] = [];
  /** Active alerted battle zones for spatial + cooldown minimap ping throttling (#464). */
  private alertZones: { x: number; y: number; at: number; lastHitAt: number; town: boolean }[] = [];

  /**
   * Terrain and fog, one pixel per tile on an axis-aligned buffer. Drawing a
   * diamond path per tile is what the minimap used to do, and on a full-size
   * map that is fourteen thousand paths several times a second — measured at
   * half the frame rate of everything else in the game put together. The
   * isometric mapping is linear, so the whole buffer can be laid down in one
   * `drawImage` under the matrix that reproduces it exactly.
   */
  private tiles?: { canvas: HTMLCanvasElement; context: CanvasRenderingContext2D; image: ImageData; pixels32: Uint32Array };
  /** Per-tile fog state mirror (0=unexplored, 1=remembered, 2=visible) plus a
   * compact 16-tile block summary so steady/live frames skip unexplored spans
   * in 16-tile chunks and upload only the changed dirty rect via `putImageData`. */
  private fogBytes?: Uint8Array;
  private fog32?: Int32Array;
  private fogBlockState?: Uint8Array;
  private dirtyBlocks = new Int32Array(1024);
  private dirtyTiles = new Int32Array(DIRTY_TILE_CAP);
  private diffResult: TerrainDiffResult = { changed: false, dirtyTilesCount: 0, minX: 0, maxX: -1, minY: 0, maxY: -1 };
  private resTileMark?: Uint8Array;
  private resTileMarkSize = 0;
  private lastTerrainState?: ReadonlyGameState;
  private lastTerrainTick = -1;
  private lastTerrainVisibleRef?: readonly number[];
  private lastTerrainExploredRef?: readonly number[];
  /** Precomputed elevation relief shade (0 | 1 | 2) per tile, rebuilt only when elevation changes. */
  private reliefShades?: Uint8Array;
  private reliefSource?: ReadonlyGameState['elevation'];
  private reliefWidth = 0;
  private reliefHeight = 0;
  /** Per-(terrainId, shade 0..2): [inSightWord, rememberedWord] cached by (assets.terrain, colorMode). */
  private terrainWordLut = new Uint32Array(TERRAIN_LUT_CAP * 6);
  private terrainHasShades = new Uint8Array(TERRAIN_LUT_CAP);
  private lutTerrainSource?: ContentAssets['terrain'];
  private lutColorMode?: MinimapColorMode;
  private lastTerrainRef?: ReadonlyGameState['terrain'];
  private lastTerrainElevationRef?: ReadonlyGameState['elevation'];
  private lastTerrainAssets?: ContentAssets['terrain'];
  private lastTerrainColorMode?: MinimapColorMode;
  private lastTerrainReveal?: boolean;
  private lastTerrainPlayer?: PlayerId;
  private lastTerrainWidth = 0;
  private lastTerrainHeight = 0;

  /** Cached partition of `state.entities` into static resources vs dynamic non-resources. */
  private cachedEntitiesRef?: ReadonlyGameState['entities'];
  private cachedEntitiesLen = 0;
  private cachedEntitiesBoardW = 0;
  private cachedFirstEntity?: DeepReadonly<Entity>;
  private cachedLastEntity?: DeepReadonly<Entity>;
  private liveResources: DeepReadonly<Entity>[] = [];
  private liveResourceTiles = new Int32Array(0);
  private liveNonResources: DeepReadonly<Entity>[] = [];
  private hasSpecialLiveResources = false;
  private visibleLiveRes: DeepReadonly<Entity>[] = [];
  private lastLiveResState?: ReadonlyGameState;
  private lastLiveResTick = -1;
  private lastLiveResEntitiesRef?: ReadonlyGameState['entities'];
  private lastLiveResEntitiesLen = -1;
  private lastLiveResPlayer?: PlayerId;
  private lastLiveResReveal?: boolean;
  private lastLiveResVisRef?: readonly number[];
  private lastLiveResCount = 0;
  private lastLiveResHash = 0;
  private rememberedNonRes: NonNullable<ReturnType<typeof visibilityFor>['memory'][number]>[] = [];
  private lastMemState?: ReadonlyGameState;
  private lastMemPlayer?: PlayerId;
  private lastMemReveal?: boolean;
  private lastMemRef?: ReturnType<typeof visibilityFor>['memory'];
  private lastMemVisRef?: readonly number[];
  private lastMemResCount = 0;
  private lastMemResHash = 0;

  /** Cached offscreen static-resource dot layer (live visible + fog-remembered
   * trees/gold/stone/berries), invalidated only when the combined set of visible
   * and remembered resource dots, assets, or display dimensions change. */
  private resourceLayer?: { canvas: HTMLCanvasElement; context: CanvasRenderingContext2D; width: number; height: number };
  private resourceLayerHasDots = false;
  private resCacheValid = false;
  private resCacheWidth = 0;
  private resCacheHeight = 0;
  private resCacheBoardW = 0;
  private resCacheBoardH = 0;
  private resCachePlayer?: PlayerId;
  private resCacheReveal?: boolean;
  private resCacheTerrainAssets?: ContentAssets['terrain'];
  private resCacheNodesRules?: ReadonlyGameState['rules']['nodes'];
  private resCacheElevationRef?: ReadonlyGameState['elevation'];
  private resCacheTotalCount = -1;
  private resCacheTotalHash = 0;

  colorMode: MinimapColorMode = 'color';
  filter: MinimapFilter = 'all';

  constructor(private canvas: HTMLCanvasElement, public player: PlayerId = 1) {
    this.context = canvas.getContext('2d')!;
  }

  /**
   * Minimap colour per terrain id, from the DAT's own `colors` field, built
   * once per asset set. Three ids were hardcoded, which was fine while the
   * board was grass, forest, water and road; a biome dresses the ground in a
   * dozen terrains and every one of them drew as plain ground.
   */
  private terrainColors(assets?: ContentAssets): Map<number, ImportedTerrain> {
    if (this.colors && this.colorSource === assets?.terrain) return this.colors;
    const colors = new Map<number, ImportedTerrain>();
    for (const slot of Object.values(assets?.terrain ?? {})) {
      if (slot.minimapColor) colors.set(slot.terrainId, slot);
    }
    this.colors = colors;
    this.colorSource = assets?.terrain;
    return colors;
  }
  private colors?: Map<number, ImportedTerrain>;
  private colorSource?: ContentAssets['terrain'];

  private ensureReliefShades(state: ReadonlyGameState): Uint8Array | undefined {
    const { width, height, elevation } = state;
    if (!elevation || elevation.length === 0 || width <= 0 || height <= 0) {
      this.reliefShades = undefined;
      this.reliefSource = elevation;
      this.reliefWidth = width;
      this.reliefHeight = height;
      return undefined;
    }
    if (this.reliefShades && this.reliefSource === elevation && this.reliefWidth === width && this.reliefHeight === height) {
      return this.reliefShades;
    }
    const total = width * height;
    const shades = this.reliefShades?.length === total ? this.reliefShades : new Uint8Array(total);
    const maxX = width - 1;
    const maxY = height - 1;
    let index = 0;
    for (let ty = 0; ty < height; ty++) {
      const row = ty * width;
      const upRow = (ty > 0 ? ty - 1 : 0) * width;
      const downRow = (ty < maxY ? ty + 1 : maxY) * width;
      for (let tx = 0; tx < width; tx++, index++) {
        const centre = elevation[row + tx] ?? 0;
        const posX = elevation[row + (tx < maxX ? tx + 1 : maxX)] ?? centre;
        const negX = elevation[row + (tx > 0 ? tx - 1 : 0)] ?? centre;
        const negY = elevation[upRow + tx] ?? centre;
        const posY = elevation[downRow + tx] ?? centre;
        const gradient = posX - negX + negY - posY;
        shades[index] = gradient > 1e-6 ? 0 : gradient < -1e-6 ? 2 : 1;
      }
    }
    this.reliefShades = shades;
    this.reliefSource = elevation;
    this.reliefWidth = width;
    this.reliefHeight = height;
    return shades;
  }

  private ensureTerrainLut(palette: Map<number, ImportedTerrain>, assets: ContentAssets | undefined, mode: MinimapColorMode): void {
    if (this.lutTerrainSource === assets?.terrain && this.lutColorMode === mode) return;
    const lut = this.terrainWordLut;
    const hasShades = this.terrainHasShades;
    const packShadePair = (rgb: readonly [number, number, number]): [number, number] => {
      const moded = minimapTerrainColor(rgb, mode);
      if (!moded) return [UNEXPLORED_WORD, UNEXPLORED_WORD];
      return [
        packMinimapRgba(moded[0], moded[1], moded[2]),
        packMinimapRgba(moded[0] * REMEMBERED_FACTOR, moded[1] * REMEMBERED_FACTOR, moded[2] * REMEMBERED_FACTOR),
      ];
    };
    const writeFlatEntry = (id: number, rgb: readonly [number, number, number]) => {
      const [visWord, remWord] = packShadePair(rgb);
      const base = id * 6;
      lut[base] = lut[base + 2] = lut[base + 4] = visWord;
      lut[base + 1] = lut[base + 3] = lut[base + 5] = remWord;
      hasShades[id] = 0;
    };
    const [defaultVis, defaultRem] = packShadePair(IN_SIGHT);
    for (let id = 0; id < TERRAIN_LUT_CAP; id++) {
      const base = id * 6;
      lut[base] = lut[base + 2] = lut[base + 4] = defaultVis;
      lut[base + 1] = lut[base + 3] = lut[base + 5] = defaultRem;
      hasShades[id] = 0;
    }
    writeFlatEntry(1, WATER);
    writeFlatEntry(4, SHALLOWS);
    writeFlatEntry(59, SHALLOWS);
    writeFlatEntry(10, FOREST);
    writeFlatEntry(24, ROAD);
    for (const [id, slot] of palette) {
      if (id < 0 || id >= TERRAIN_LUT_CAP) continue;
      if (slot.minimapShades) {
        const base = id * 6;
        for (let s = 0; s < 3; s++) {
          const [visWord, remWord] = packShadePair(slot.minimapShades[s] ?? slot.minimapColor);
          lut[base + s * 2] = visWord;
          lut[base + s * 2 + 1] = remWord;
        }
        hasShades[id] = 1;
      } else {
        writeFlatEntry(id, slot.minimapColor);
      }
    }
    this.lutTerrainSource = assets?.terrain;
    this.lutColorMode = mode;
  }

  private ensureEntityPartition(state: ReadonlyGameState): void {
    const entities = state.entities;
    const len = entities.length;
    const width = state.width;
    const first = len > 0 ? entities[0] : undefined;
    const last = len > 0 ? entities[len - 1] : undefined;
    if (this.cachedEntitiesRef === entities && this.cachedEntitiesBoardW === width && len >= this.cachedEntitiesLen
      && (this.cachedEntitiesLen === 0 || (first === this.cachedFirstEntity
        && entities[this.cachedEntitiesLen - 1] === this.cachedLastEntity))) {
      if (len > this.cachedEntitiesLen) {
        let addedRes = 0;
        for (let i = this.cachedEntitiesLen; i < len; i++) {
          if (entities[i].kind === 'resource') addedRes++;
        }
        const needed = this.liveResources.length + addedRes;
        if (this.liveResourceTiles.length < needed) {
          const grown = new Int32Array(Math.max(needed, this.liveResourceTiles.length * 2, 64));
          grown.set(this.liveResourceTiles);
          this.liveResourceTiles = grown;
        }
        const height = state.height;
        const total = width * height;
        const mark = this.resTileMark && this.resTileMarkSize === total ? this.resTileMark : undefined;
        for (let i = this.cachedEntitiesLen; i < len; i++) {
          const e = entities[i];
          if (e.kind === 'resource') {
            const tx = Math.floor(e.position.x);
            const ty = Math.floor(e.position.y);
            const tile = ty * width + tx;
            if (e.owner !== 0 || tx < 0 || ty < 0 || tx >= width || ty >= height) {
              this.hasSpecialLiveResources = true;
            } else if (mark !== undefined) {
              mark[tile] = 1;
            }
            this.liveResourceTiles[this.liveResources.length] = tile;
            this.liveResources.push(e);
          } else {
            this.liveNonResources.push(e);
          }
        }
        this.cachedEntitiesLen = len;
        this.cachedFirstEntity = first;
        this.cachedLastEntity = last;
      }
      return;
    }
    this.liveResources.length = 0;
    this.liveNonResources.length = 0;
    this.hasSpecialLiveResources = false;
    let resCount = 0;
    for (let i = 0; i < len; i++) {
      if (entities[i].kind === 'resource') resCount++;
    }
    if (this.liveResourceTiles.length < resCount) {
      this.liveResourceTiles = new Int32Array(Math.max(resCount, 64));
    }
    const height = state.height;
    const total = width * height;
    if (!this.resTileMark || this.resTileMark.length < total) {
      this.resTileMark = new Uint8Array(total);
    } else {
      this.resTileMark.fill(0, 0, total);
    }
    this.resTileMarkSize = total;
    const mark = this.resTileMark;
    let r = 0;
    for (let i = 0; i < len; i++) {
      const e = entities[i];
      if (e.kind === 'resource') {
        const tx = Math.floor(e.position.x);
        const ty = Math.floor(e.position.y);
        const tile = ty * width + tx;
        if (e.owner !== 0 || tx < 0 || ty < 0 || tx >= width || ty >= height) {
          this.hasSpecialLiveResources = true;
        } else {
          mark[tile] = 1;
        }
        this.liveResourceTiles[r++] = tile;
        this.liveResources.push(e);
      } else {
        this.liveNonResources.push(e);
      }
    }
    this.cachedEntitiesRef = entities;
    this.cachedEntitiesLen = len;
    this.cachedEntitiesBoardW = width;
    this.cachedFirstEntity = first;
    this.cachedLastEntity = last;
  }

  private pushDirtyTile(count: number, tile: number): number {
    if (count < 0 || count >= this.dirtyTiles.length) return -1;
    this.dirtyTiles[count] = tile;
    return count + 1;
  }

  private syncFogBlockStates(total: number): void {
    const blockState = this.fogBlockState!;
    const fog32 = this.fog32!;
    const blocks = total >>> 4;
    for (let b = 0, q = 0; b < blocks; b++, q += 4) {
      const w0 = fog32[q], w1 = fog32[q + 1], w2 = fog32[q + 2], w3 = fog32[q + 3];
      if ((w0 | w1 | w2 | w3) === 0) blockState[b] = FOG_BLOCK_UNEXPLORED;
      else if (w0 === FOG_QUAD_REMEMBERED && w1 === FOG_QUAD_REMEMBERED
        && w2 === FOG_QUAD_REMEMBERED && w3 === FOG_QUAD_REMEMBERED) blockState[b] = FOG_BLOCK_REMEMBERED;
      else if (w0 === FOG_QUAD_VISIBLE && w1 === FOG_QUAD_VISIBLE
        && w2 === FOG_QUAD_VISIBLE && w3 === FOG_QUAD_VISIBLE) blockState[b] = FOG_BLOCK_VISIBLE;
      else blockState[b] = FOG_BLOCK_MIXED;
    }
  }

  private terrain(
    state: ReadonlyGameState,
    reveal: boolean,
    assets?: ContentAssets,
    visibility = visibilityFor(state, this.player),
  ): { canvas: HTMLCanvasElement; fogChanged: boolean; dirtyTilesCount: number; reliefShades: Uint8Array | undefined } {
    const { width, height } = state;
    const total = width * height;
    let resized = false;
    if (this.tiles?.image.width !== width || this.tiles.image.height !== height) {
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext('2d')!;
      const image = context.createImageData(width, height);
      this.tiles = {
        canvas,
        context,
        image,
        pixels32: new Uint32Array(image.data.buffer, image.data.byteOffset, total),
      };
      this.fogBytes = new Uint8Array(total);
      this.fogBytes.fill(FOG_STATE_INVALID);
      this.fog32 = new Int32Array(this.fogBytes.buffer, this.fogBytes.byteOffset, total >>> 2);
      this.fogBlockState = new Uint8Array(total >>> 4);
      this.fogBlockState.fill(FOG_BLOCK_MIXED);
      resized = true;
    }

    const mode = this.colorMode;
    const reliefShades = this.ensureReliefShades(state);
    const fullRedraw = resized
      || this.lastTerrainRef !== state.terrain
      || this.lastTerrainElevationRef !== state.elevation
      || this.lastTerrainAssets !== assets?.terrain
      || this.lastTerrainColorMode !== mode
      || this.lastTerrainReveal !== reveal
      || this.lastTerrainPlayer !== this.player
      || this.lastTerrainWidth !== width
      || this.lastTerrainHeight !== height;

    const { explored, visible } = visibility;

    // Steady/paused same-tick fast path for live games (`tick > 1`):
    // visibility arrays only change on simulation ticks, so repeated HUD/camera
    // redraws on the same tick skip the full tile-grid diff scan completely.
    if (!fullRedraw && state.tick > 1 && state.tick === this.lastTerrainTick
      && this.lastTerrainState === state
      && this.lastTerrainVisibleRef === visible
      && this.lastTerrainExploredRef === explored) {
      return { canvas: this.tiles.canvas, fogChanged: false, dirtyTilesCount: 0, reliefShades };
    }

    const pixels32 = this.tiles.pixels32;
    const fogBytes = this.fogBytes!;
    const fog32 = this.fog32!;
    const blockState = this.fogBlockState!;

    // Track fog transitions independently of `noterrain` so the cached resource
    // layer still invalidates when tiles enter or leave sight in No Terrain mode.
    if (mode === 'noterrain') {
      let fogChanged = false;
      let dirtyTilesCount = fullRedraw ? -1 : 0;
      if (reveal) {
        const quads = total >>> 2;
        for (let q = 0; q < quads; q++) {
          if (fog32[q] !== FOG_QUAD_VISIBLE) {
            fog32[q] = FOG_QUAD_VISIBLE;
            fogChanged = true;
          }
        }
        for (let i = quads << 2; i < total; i++) {
          if (fogBytes[i] !== FOG_STATE_VISIBLE) {
            fogBytes[i] = FOG_STATE_VISIBLE;
            fogChanged = true;
          }
        }
        if (fogChanged) {
          blockState.fill(FOG_BLOCK_VISIBLE);
          dirtyTilesCount = -1;
        }
      } else {
        const quads = total >>> 2;
        for (let q = 0, i = 0; q < quads; q++, i += 4) {
          const f0 = explored[i] !== 1 ? 0 : (visible[i] === 1 ? 2 : 1);
          const f1 = explored[i + 1] !== 1 ? 0 : (visible[i + 1] === 1 ? 2 : 1);
          const f2 = explored[i + 2] !== 1 ? 0 : (visible[i + 2] === 1 ? 2 : 1);
          const f3 = explored[i + 3] !== 1 ? 0 : (visible[i + 3] === 1 ? 2 : 1);
          const word = (f0 | (f1 << 8) | (f2 << 16) | (f3 << 24));
          const prev = fog32[q];
          if (prev !== word) {
            if (dirtyTilesCount >= 0) {
              if ((prev & 0xff) !== f0) dirtyTilesCount = this.pushDirtyTile(dirtyTilesCount, i);
              if (((prev >>> 8) & 0xff) !== f1) dirtyTilesCount = this.pushDirtyTile(dirtyTilesCount, i + 1);
              if (((prev >>> 16) & 0xff) !== f2) dirtyTilesCount = this.pushDirtyTile(dirtyTilesCount, i + 2);
              if (((prev >>> 24) & 0xff) !== f3) dirtyTilesCount = this.pushDirtyTile(dirtyTilesCount, i + 3);
            }
            fog32[q] = word;
            fogChanged = true;
          }
        }
        for (let i = quads << 2; i < total; i++) {
          const f = explored[i] !== 1 ? 0 : (visible[i] === 1 ? 2 : 1);
          if (fogBytes[i] !== f) {
            fogBytes[i] = f;
            fogChanged = true;
            if (dirtyTilesCount >= 0) dirtyTilesCount = this.pushDirtyTile(dirtyTilesCount, i);
          }
        }
        if (fogChanged) this.syncFogBlockStates(total);
      }
      if (fullRedraw) {
        pixels32.fill(UNEXPLORED_WORD);
        this.tiles.context.putImageData(this.tiles.image, 0, 0);
      }
      this.lastTerrainState = state;
      this.lastTerrainTick = state.tick;
      this.lastTerrainVisibleRef = visible;
      this.lastTerrainExploredRef = explored;
      this.lastTerrainRef = state.terrain;
      this.lastTerrainElevationRef = state.elevation;
      this.lastTerrainAssets = assets?.terrain;
      this.lastTerrainColorMode = mode;
      this.lastTerrainReveal = reveal;
      this.lastTerrainPlayer = this.player;
      this.lastTerrainWidth = width;
      this.lastTerrainHeight = height;
      return { canvas: this.tiles.canvas, fogChanged, dirtyTilesCount, reliefShades };
    }

    const palette = this.terrainColors(assets);
    this.ensureTerrainLut(palette, assets, mode);
    const lut = this.terrainWordLut;
    const hasShades = this.terrainHasShades;
    const { terrain } = state;

    let fogChanged = false;
    let pixelsChanged = fullRedraw;
    let dirtyTilesCount = fullRedraw ? -1 : 0;
    let dirtyMinX = width;
    let dirtyMaxX = -1;
    let dirtyMinY = height;
    let dirtyMaxY = -1;

    if (fullRedraw) {
      if (reveal) {
        fogBytes.fill(FOG_STATE_VISIBLE);
        blockState.fill(FOG_BLOCK_VISIBLE);
        fogChanged = true;
        for (let index = 0; index < total; index++) {
          writeMinimapTilePixel(pixels32, index, FOG_STATE_VISIBLE, terrain, lut, hasShades, reliefShades, palette, state, width, mode);
        }
      } else {
        fogChanged = true;
        for (let index = 0; index < total; index++) {
          const f = explored[index] !== 1
            ? FOG_STATE_UNEXPLORED
            : (visible[index] === 1 ? FOG_STATE_VISIBLE : FOG_STATE_REMEMBERED);
          fogBytes[index] = f;
          writeMinimapTilePixel(pixels32, index, f, terrain, lut, hasShades, reliefShades, palette, state, width, mode);
        }
        this.syncFogBlockStates(total);
      }
    } else if (!reveal) {
      const blocks = total >>> 4;
      const dirtyBlockCount = scanDirtyFogBlocks(explored, visible, fog32, blockState, blocks, this.dirtyBlocks);
      if (dirtyBlockCount !== 0 || (total & 15) !== 0) {
        const res = this.diffResult;
        applyDirtyFogBlocks(
          explored, visible, fogBytes, fog32, blockState, pixels32, terrain,
          lut, hasShades, reliefShades, palette, state, width, height, mode,
          this.dirtyBlocks, dirtyBlockCount, this.dirtyTiles, res,
        );
        if (res.changed) {
          fogChanged = true;
          pixelsChanged = true;
          dirtyTilesCount = res.dirtyTilesCount;
          dirtyMinX = res.minX;
          dirtyMaxX = res.maxX;
          dirtyMinY = res.minY;
          dirtyMaxY = res.maxY;
        }
      }
    }

    if (pixelsChanged) {
      if (fullRedraw || dirtyMaxX < dirtyMinX || dirtyMaxY < dirtyMinY) {
        this.tiles.context.putImageData(this.tiles.image, 0, 0);
      } else {
        this.tiles.context.putImageData(
          this.tiles.image, 0, 0,
          dirtyMinX, dirtyMinY,
          dirtyMaxX - dirtyMinX + 1,
          dirtyMaxY - dirtyMinY + 1,
        );
      }
    }
    this.lastTerrainState = state;
    this.lastTerrainTick = state.tick;
    this.lastTerrainVisibleRef = visible;
    this.lastTerrainExploredRef = explored;
    this.lastTerrainRef = state.terrain;
    this.lastTerrainElevationRef = state.elevation;
    this.lastTerrainAssets = assets?.terrain;
    this.lastTerrainColorMode = mode;
    this.lastTerrainReveal = reveal;
    this.lastTerrainPlayer = this.player;
    this.lastTerrainWidth = width;
    this.lastTerrainHeight = height;
    return { canvas: this.tiles.canvas, fogChanged, dirtyTilesCount, reliefShades };
  }

  private toCanvas(state: ReadonlyGameState, x: number, y: number): { x: number; y: number } {
    const w = this.canvas.width;
    const h = this.canvas.height;
    const scaleX = w / (state.width + state.height);
    const scaleY = h / (state.width + state.height);
    return {
      x: w / 2 + (y - x) * scaleX,
      y: (x + y) * scaleY,
    };
  }

  fromCanvas(state: ReadonlyGameState, cx: number, cy: number): Point {
    const w = this.canvas.width;
    const h = this.canvas.height;
    const scaleX = w / (state.width + state.height);
    const scaleY = h / (state.width + state.height);
    const dx = (cx - w / 2) / scaleX;
    const dy = cy / scaleY;
    return { x: (dy - dx) / 2, y: (dy + dx) / 2 };
  }

  /**
   * `assets` is what makes a player's dot the colour the DAT gives them --
   * the manifest carries each player's own `minimapColor`, pure blue and pure
   * red, where the open-content fallback picks its own softer pair.
   */
  draw(
    state: ReadonlyGameState, viewCenter: Point, viewTiles: { w: number; h: number },
    assets?: ContentAssets,
    /** Debug reveal: shade and draw everything as if seen (view-only). */
    reveal = false,
  ): void {
    const ctx = this.context;
    const ownerColorCache: (string | undefined)[] = [];
    const ownerColor = (owner: number): string => {
      const cached = ownerColorCache[owner];
      if (cached !== undefined) return cached;
      const resolved = this.playerColor?.(owner) ?? playerColorHex(assets, owner) ?? SEAT_DOT_COLORS[owner] ?? '#ffffff';
      ownerColorCache[owner] = resolved;
      return resolved;
    };
    const ownerRulesCache: (ReturnType<typeof rulesForPlayer> | undefined)[] = [];
    const ownerRules = (owner: PlayerId | 0) => {
      let cached = ownerRulesCache[owner];
      if (!cached) {
        cached = rulesForPlayer(state, owner);
        ownerRulesCache[owner] = cached;
      }
      return cached;
    };
    const visibility = visibilityFor(state, this.player);
    const { width, height } = state;
    const canvasW = this.canvas.width;
    const canvasH = this.canvas.height;
    ctx.clearRect(0, 0, canvasW, canvasH);

    // Terrain and fog, as one image under the same mapping `toCanvas` applies:
    // (x, y) -> (w/2 + (y - x) * scaleX, (x + y) * scaleY), which is linear and
    // so is exactly a canvas transform.
    const halfW = canvasW / 2;
    const scaleX = canvasW / (width + height);
    const scaleY = canvasH / (width + height);
    const { canvas: terrainCanvas, dirtyTilesCount, reliefShades } = this.terrain(state, reveal, assets, visibility);
    ctx.save();
    ctx.setTransform(-scaleX, scaleY, scaleX, scaleY, halfW, 0);
    ctx.drawImage(terrainCanvas, 0, 0);
    ctx.restore();

    this.ensureEntityPartition(state);
    const visibleTiles = visibility.visible;
    const filter = this.filter;
    const player = this.player;

    // Collect remembered non-resources (~50 buildings) once while computing a
    // fast signature over remembered resources so the static resource canvas
    // stays cached across steady frames without re-stroking thousands of trees.
    // On live/paused frames where zero tiles changed visibility (`dirtyTilesCount === 0`),
    // fog privacy guarantees hidden memory entries are unchanged.
    const rememberedNonRes = this.rememberedNonRes;
    const reuseMemory = state.tick > 1
      && dirtyTilesCount === 0
      && this.lastMemState === state
      && this.lastMemPlayer === player
      && this.lastMemReveal === reveal
      && this.lastMemRef === visibility.memory
      && this.lastMemVisRef === visibleTiles;
    let memResCount = this.lastMemResCount;
    let memResHash = this.lastMemResHash;
    if (!reuseMemory) {
      rememberedNonRes.length = 0;
      memResCount = 0;
      memResHash = 0;
      if (!reveal) {
        const memVals = Object.values(visibility.memory);
        for (let i = 0, len = memVals.length; i < len; i++) {
          const remembered = memVals[i];
          if (!remembered) continue;
          const rx = remembered.x;
          const ry = remembered.y;
          const index = (ry >= 0 ? (ry | 0) : Math.floor(ry)) * width
            + (rx >= 0 ? (rx | 0) : Math.floor(rx));
          if (visibleTiles[index] === 1) continue;
          if (remembered.kind === 'resource') {
            memResCount++;
            memResHash ^= hashMinimapResource(remembered.id, rx, ry, remembered.resource, remembered.node);
          } else {
            rememberedNonRes.push(remembered);
          }
        }
      }
      this.lastMemState = state;
      this.lastMemPlayer = player;
      this.lastMemReveal = reveal;
      this.lastMemRef = visibility.memory;
      this.lastMemVisRef = visibleTiles;
      this.lastMemResCount = memResCount;
      this.lastMemResHash = memResHash;
    }

    // Layer 1 (cached offscreen): static trees & resources (live visible +
    // remembered). Invalidated only when the combined visible∪remembered
    // resource dot set, assets, or display dimensions change; dynamic units
    // and buildings draw on top.
    if (filter === 'all') {
      const liveResources = this.liveResources;
      const liveResourceTiles = this.liveResourceTiles;
      let liveResCount = this.lastLiveResCount;
      let liveResHash = this.lastLiveResHash;

      let canReuseLiveRes = state.tick > 1
        && this.lastLiveResState === state
        && this.lastLiveResEntitiesRef === state.entities
        && this.lastLiveResEntitiesLen === state.entities.length
        && this.lastLiveResPlayer === player
        && this.lastLiveResReveal === reveal
        && this.lastLiveResVisRef === visibleTiles;

      if (canReuseLiveRes && state.tick !== this.lastLiveResTick) {
        if (reveal || this.hasSpecialLiveResources || dirtyTilesCount < 0) {
          canReuseLiveRes = false;
        } else {
          if (dirtyTilesCount > 0) {
            const mark = this.resTileMark;
            const dirtyTiles = this.dirtyTiles;
            if (!mark || this.resTileMarkSize !== width * height) {
              canReuseLiveRes = false;
            } else {
              for (let d = 0; d < dirtyTilesCount; d++) {
                if (mark[dirtyTiles[d]] !== 0) {
                  canReuseLiveRes = false;
                  break;
                }
              }
            }
          }
          if (canReuseLiveRes) {
            const visLive = this.visibleLiveRes;
            for (let k = 0, vLen = visLive.length; k < vLen; k++) {
              if (visLive[k].dead) {
                canReuseLiveRes = false;
                break;
              }
            }
          }
        }
      }

      if (!canReuseLiveRes) {
        liveResCount = 0;
        liveResHash = 0;
        const visLive = this.visibleLiveRes;
        visLive.length = 0;
        if (reveal) {
          for (let i = 0, len = liveResources.length; i < len; i++) {
            const entity = liveResources[i];
            if (entity.dead) continue;
            liveResCount++;
            liveResHash ^= hashMinimapResource(
              entity.id, entity.position.x, entity.position.y, entity.resourceKind, entity.node,
            );
          }
        } else {
          for (let i = 0, len = liveResources.length; i < len; i++) {
            const entity = liveResources[i];
            if (entity.dead) continue;
            const tile = liveResourceTiles[i];
            if (entity.owner !== player && visibleTiles[tile] !== 1) continue;
            visLive.push(entity);
            liveResCount++;
            liveResHash ^= hashMinimapResource(
              entity.id, entity.position.x, entity.position.y, entity.resourceKind, entity.node,
            );
          }
        }
        this.lastLiveResState = state;
        this.lastLiveResTick = state.tick;
        this.lastLiveResEntitiesRef = state.entities;
        this.lastLiveResEntitiesLen = state.entities.length;
        this.lastLiveResPlayer = player;
        this.lastLiveResReveal = reveal;
        this.lastLiveResVisRef = visibleTiles;
        this.lastLiveResCount = liveResCount;
        this.lastLiveResHash = liveResHash;
      } else {
        this.lastLiveResTick = state.tick;
      }

      // Live visible and non-visible remembered resources draw identical dots;
      // unifying their count and hash avoids repainting the entire offscreen
      // forest layer when a scout walks past a tree (visible <-> remembered).
      const totalResCount = liveResCount + memResCount;
      const totalResHash = liveResHash ^ memResHash;

      const needsResourceRebuild = !this.resCacheValid
        || this.resCacheWidth !== canvasW
        || this.resCacheHeight !== canvasH
        || this.resCacheBoardW !== width
        || this.resCacheBoardH !== height
        || this.resCachePlayer !== player
        || this.resCacheReveal !== reveal
        || this.resCacheTerrainAssets !== assets?.terrain
        || this.resCacheNodesRules !== state.rules.nodes
        || this.resCacheElevationRef !== state.elevation
        || this.resCacheTotalCount !== totalResCount
        || this.resCacheTotalHash !== totalResHash;

      if (needsResourceRebuild) {
        const hasAnyRes = totalResCount > 0;
        if (!hasAnyRes) {
          if (this.resourceLayer && this.resourceLayerHasDots) {
            this.resourceLayer.context.clearRect(0, 0, this.resourceLayer.width, this.resourceLayer.height);
          }
          this.resourceLayerHasDots = false;
        } else {
          if (!this.resourceLayer) {
            const resCanvas = document.createElement('canvas');
            resCanvas.width = canvasW;
            resCanvas.height = canvasH;
            this.resourceLayer = {
              canvas: resCanvas,
              context: resCanvas.getContext('2d')!,
              width: canvasW,
              height: canvasH,
            };
          } else if (this.resourceLayer.width !== canvasW || this.resourceLayer.height !== canvasH) {
            this.resourceLayer.canvas.width = canvasW;
            this.resourceLayer.canvas.height = canvasH;
            this.resourceLayer.width = canvasW;
            this.resourceLayer.height = canvasH;
          }
          const rCtx = this.resourceLayer.context;
          rCtx.clearRect(0, 0, canvasW, canvasH);

          const resourceDotSize = minimapResourceDotSize(width, height);
          const halfDot = resourceDotSize / 2;
          const forest = this.terrainColors(assets).get(10); // owned Forest terrain slot
          const hasWoodRelief = !!forest?.minimapShades && !!reliefShades && !state.rules.nodes.tree?.minimapColor;
          const defaultWoodColors: [string, string, string] = [
            resourceColor(state, 'wood', 'tree', forest?.minimapShades?.[0] ?? forest?.minimapColor),
            resourceColor(state, 'wood', 'tree', forest?.minimapShades?.[1] ?? forest?.minimapColor),
            resourceColor(state, 'wood', 'tree', forest?.minimapShades?.[2] ?? forest?.minimapColor),
          ];
          const defaultResourceColors: Record<string, string> = {
            food: resourceColor(state, 'food'),
            wood: defaultWoodColors[1],
            gold: resourceColor(state, 'gold'),
            stone: resourceColor(state, 'stone'),
          };
          const maxX = width - 1;
          const maxY = height - 1;
          const resolveResourceDotColor = (
            resKind: string | undefined,
            node: NodeKind | undefined,
            x: number,
            y: number,
          ): string => {
            if (resKind === 'wood' && (node === undefined || node === 'tree')) {
              if (!hasWoodRelief) return defaultWoodColors[1];
              const tx = Math.max(0, Math.min(maxX, Math.floor(x)));
              const ty = Math.max(0, Math.min(maxY, Math.floor(y)));
              return defaultWoodColors[reliefShades![ty * width + tx]];
            }
            if (resKind !== undefined && node === undefined) {
              return defaultResourceColors[resKind] ?? resourceColor(state, resKind, node);
            }
            return resourceColor(state, resKind, node);
          };

          let rFillStyle = '';
          const drawResDot = (x: number, y: number, color: string) => {
            if (color !== rFillStyle) {
              rCtx.fillStyle = color;
              rFillStyle = color;
            }
            const px = halfW + (y - x) * scaleX;
            const py = (x + y) * scaleY;
            rCtx.fillRect(px - halfDot, py - halfDot, resourceDotSize, resourceDotSize);
          };

          for (let i = 0, len = liveResources.length; i < len; i++) {
            const entity = liveResources[i];
            if (entity.dead) continue;
            const pos = entity.position;
            if (entity.owner !== player && !reveal) {
              const index = Math.floor(pos.y) * width + Math.floor(pos.x);
              if (visibleTiles[index] !== 1) continue;
            }
            drawResDot(pos.x, pos.y, resolveResourceDotColor(entity.resourceKind, entity.node, pos.x, pos.y));
          }
          if (!reveal && memResCount > 0) {
            const memVals = Object.values(visibility.memory);
            for (let i = 0, len = memVals.length; i < len; i++) {
              const remembered = memVals[i];
              if (!remembered || remembered.kind !== 'resource') continue;
              const index = Math.floor(remembered.y) * width + Math.floor(remembered.x);
              if (visibleTiles[index] === 1) continue;
              drawResDot(remembered.x, remembered.y, resolveResourceDotColor(remembered.resource, remembered.node, remembered.x, remembered.y));
            }
          }
          this.resourceLayerHasDots = true;
        }
        this.resCacheValid = true;
        this.resCacheWidth = canvasW;
        this.resCacheHeight = canvasH;
        this.resCacheBoardW = width;
        this.resCacheBoardH = height;
        this.resCachePlayer = player;
        this.resCacheReveal = reveal;
        this.resCacheTerrainAssets = assets?.terrain;
        this.resCacheNodesRules = state.rules.nodes;
        this.resCacheElevationRef = state.elevation;
        this.resCacheTotalCount = totalResCount;
        this.resCacheTotalHash = totalResHash;
      }

      if (this.resourceLayerHasDots && this.resourceLayer) {
        ctx.drawImage(this.resourceLayer.canvas, 0, 0);
      }
    }

    // Layer 2 (dynamic): live visible units/buildings and remembered buildings,
    // drawn cleanly on top of terrain and static resources.
    let currentFillStyle = '';
    const setFill = (color: string) => {
      if (color !== currentFillStyle) {
        ctx.fillStyle = color;
        currentFillStyle = color;
      }
    };
    const drawDot = (x: number, y: number, color: string, size: number) => {
      const px = halfW + (y - x) * scaleX;
      const py = (x + y) * scaleY;
      setFill(color);
      ctx.fillRect(px - size / 2, py - size / 2, size, size);
    };
    const drawBuilding = (kind: EntityKind, owner: PlayerId | 0, x: number, y: number, color: string): boolean => {
      if (!isBuilding(kind)) return false;
      if (ownerRules(owner).buildings[kind].minimapMode !== 0) {
        const px = halfW + (y - x) * scaleX;
        const py = (x + y) * scaleY;
        setFill(color);
        // Snapping prevents an extra antialiased fringe around a two-pixel dot.
        ctx.fillRect(Math.round(px - BUILDING_DOT_SIZE / 2), Math.round(py - BUILDING_DOT_SIZE / 2),
          BUILDING_DOT_SIZE, BUILDING_DOT_SIZE);
      }
      return true;
    };

    const liveNonRes = this.liveNonResources;
    for (let i = 0, len = liveNonRes.length; i < len; i++) {
      const entity = liveNonRes[i];
      if (entity.dead) continue;
      const pos = entity.position;
      if (entity.owner !== player && !reveal) {
        const index = Math.floor(pos.y) * width + Math.floor(pos.x);
        if (visibleTiles[index] !== 1) continue;
      }
      if (filter !== 'all' && !minimapShowsEntity(entity, state, player, filter)) continue;
      const color = (entity.owner === 0 && gaiaColor(state, entity.kind)) || ownerColor(entity.owner);
      if (drawBuilding(entity.kind, entity.owner, pos.x, pos.y, color)) continue;
      drawDot(pos.x, pos.y, color, 2.5);
    }
    for (let i = 0, len = rememberedNonRes.length; i < len; i++) {
      const remembered = rememberedNonRes[i];
      if (filter !== 'all' && !minimapShowsEntity(remembered, state, player, filter)) continue;
      const color = (remembered.owner === 0 && gaiaColor(state, remembered.kind)) || ownerColor(remembered.owner);
      if (drawBuilding(remembered.kind, remembered.owner, remembered.x, remembered.y, color)) continue;
      drawDot(remembered.x, remembered.y, color, 3);
    }

    // Camera viewport diamond.
    // Localization41112 specifies flashing X markers, not a fog reveal.
    // Size and half-second cadence are explicit view inferences.
    if (Math.floor(state.tick / 10) % 2 === 0) for (const king of treasonMarkers(state, this.player)) {
      const p = this.toCanvas(state, king.position.x, king.position.y);
      ctx.strokeStyle = ownerColor(king.owner); ctx.lineWidth = 2;
      ctx.beginPath(); ctx.moveTo(p.x - 5, p.y - 5); ctx.lineTo(p.x + 5, p.y + 5);
      ctx.moveTo(p.x + 5, p.y - 5); ctx.lineTo(p.x - 5, p.y + 5); ctx.stroke();
    }

    // Camera viewport diamond.
    ctx.strokeStyle = '#f5f0dc';
    ctx.lineWidth = 1;
    const vx0 = viewCenter.x - viewTiles.w / 2, vx1 = viewCenter.x + viewTiles.w / 2;
    const vy0 = viewCenter.y - viewTiles.h / 2, vy1 = viewCenter.y + viewTiles.h / 2;
    ctx.beginPath();
    ctx.moveTo(halfW + (vy0 - vx0) * scaleX, (vx0 + vy0) * scaleY);
    ctx.lineTo(halfW + (vy0 - vx1) * scaleX, (vx1 + vy0) * scaleY);
    ctx.lineTo(halfW + (vy1 - vx1) * scaleX, (vx1 + vy1) * scaleY);
    ctx.lineTo(halfW + (vy1 - vx0) * scaleX, (vx0 + vy1) * scaleY);
    ctx.closePath();
    ctx.stroke();

    // Flares and combat under-attack alerts (skip performance.now()/filter when none active).
    if (this.flares.length > 0 || this.attackAlerts.length > 0) {
      const now = performance.now();
      if (this.flares.length > 0) {
        this.flares = this.flares.filter(flare => now - flare.at < FLARE_MS);
        for (const flare of this.flares) {
          const age = (now - flare.at) / FLARE_MS;
          const p = this.toCanvas(state, flare.x, flare.y);
          const radius = 3 + 6 * (0.5 + 0.5 * Math.sin(age * Math.PI * 8));
          const color = flare.owner !== undefined
            ? (this.playerColor?.(flare.owner) ?? SEAT_DOT_COLORS[flare.owner])
            : undefined;
          ctx.save();
          ctx.globalAlpha = Math.max(0, 1 - age);
          ctx.strokeStyle = color ?? '#ffffff';
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.arc(p.x, p.y, radius, 0, Math.PI * 2);
          ctx.stroke();
          ctx.restore();
        }
      }

      if (this.attackAlerts.length > 0) {
        this.attackAlerts = this.attackAlerts.filter(ping => now - ping.at < ATTACK_ALERT_MS);
        for (const ping of this.attackAlerts) {
          const age = (now - ping.at) / ATTACK_ALERT_MS;
          const alpha = Math.max(0, 1 - age);
          const pulse = 0.5 + 0.5 * Math.sin(age * Math.PI * 10);
          const p = this.toCanvas(state, ping.x, ping.y);
          const outer = (ping.town ? 4 : 3) + (ping.town ? 8 : 6) * pulse;
          const inner = Math.max(1.5, outer - 2.2);
          ctx.strokeStyle = `rgba(255, 48, 48, ${alpha.toFixed(2)})`;
          ctx.lineWidth = ping.town ? 2.5 : 2;
          ctx.beginPath();
          ctx.arc(p.x, p.y, outer, 0, Math.PI * 2);
          ctx.stroke();
          ctx.strokeStyle = `rgba(255, 255, 255, ${(alpha * 0.9).toFixed(2)})`;
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.arc(p.x, p.y, inner, 0, Math.PI * 2);
          ctx.stroke();
        }
      }
    }
  }

  /** Drop a flare at a world point; it shows for `FLARE_MS`, optionally tinted with `owner`'s color. */
  flare(x: number, y: number, owner?: number): void {
    this.flares.push({ x, y, at: performance.now(), ...(owner !== undefined ? { owner } : {}) });
  }

  /** Emit a pulsing red/white under-attack ring at a world point. Clusters
   * ongoing combat by battle zone (`ATTACK_ALERT_ZONE_RADIUS` tiles,
   * `ATTACK_ALERT_COOLDOWN_MS` quiet cooldown) so sustained hits in the same
   * battle do not spam pings while new attack locations ping immediately (#464). */
  alert(x: number, y: number, town = false, now = performance.now()): void {
    this.attackAlerts = this.attackAlerts.filter(ping => now >= ping.at && now - ping.at < ATTACK_ALERT_MS);
    this.alertZones = this.alertZones.filter(
      zone => now >= zone.lastHitAt && now - zone.lastHitAt < ATTACK_ALERT_COOLDOWN_MS,
    );
    const radiusSq = ATTACK_ALERT_ZONE_RADIUS * ATTACK_ALERT_ZONE_RADIUS;
    let zone: { x: number; y: number; at: number; lastHitAt: number; town: boolean } | undefined;
    let bestZoneDistSq = radiusSq;
    for (const candidate of this.alertZones) {
      const dx = candidate.x - x;
      const dy = candidate.y - y;
      const distSq = dx * dx + dy * dy;
      if (distSq <= bestZoneDistSq) {
        bestZoneDistSq = distSq;
        zone = candidate;
      }
    }
    if (zone) {
      zone.lastHitAt = now;
      if (town && !zone.town) {
        zone.town = true;
        let existingPing: { x: number; y: number; at: number; town: boolean } | undefined;
        let bestPingDistSq = radiusSq;
        for (const ping of this.attackAlerts) {
          const dx = ping.x - x;
          const dy = ping.y - y;
          const distSq = dx * dx + dy * dy;
          if (distSq <= bestPingDistSq) {
            bestPingDistSq = distSq;
            existingPing = ping;
          }
        }
        if (existingPing) {
          existingPing.at = now;
          existingPing.town = true;
        } else {
          if (this.attackAlerts.length >= MAX_ATTACK_ALERT_ZONES) this.attackAlerts.shift();
          this.attackAlerts.push({ x, y, at: now, town: true });
        }
      }
      return;
    }
    if (this.alertZones.length >= MAX_ATTACK_ALERT_ZONES) {
      let stalestIndex = 0;
      for (let i = 1; i < this.alertZones.length; i++) {
        if (this.alertZones[i].lastHitAt < this.alertZones[stalestIndex].lastHitAt) {
          stalestIndex = i;
        }
      }
      this.alertZones.splice(stalestIndex, 1);
    }
    this.alertZones.push({ x, y, at: now, lastHitAt: now, town });
    if (this.attackAlerts.length >= MAX_ATTACK_ALERT_ZONES) this.attackAlerts.shift();
    this.attackAlerts.push({ x, y, at: now, town });
  }

  /** Active (non-expired) under-attack pings for inspection/tests. */
  activeAlerts(now = performance.now()): readonly { x: number; y: number; at: number; town: boolean }[] {
    this.attackAlerts = this.attackAlerts.filter(ping => now >= ping.at && now - ping.at < ATTACK_ALERT_MS);
    return this.attackAlerts;
  }

  /** Clear all transient flares, combat alert rings, and battle-zone cooldowns (e.g. on match reset). */
  clearAlerts(): void {
    this.flares = [];
    this.attackAlerts = [];
    this.alertZones = [];
  }
}

/** How long a flare stays lit. Not in the owned files; a few seconds, as played. */
const FLARE_MS = 4000;
/** How long an under-attack minimap ring pulses (presentation-only). */
export const ATTACK_ALERT_MS = 5000;
/** Spatial clustering radius (tiles) for suppressing repeat minimap combat pings (#464). */
export const ATTACK_ALERT_ZONE_RADIUS = 18;
/**
 * Quiet cooldown (wall-clock ms) before a battle zone can spawn a fresh minimap
 * combat ping (#464). Kept strictly below `ALERT_INTERVAL * 1000 / 2.0` (10 s
 * at Fast 2.0x speed, ~11.8 s at Normal 1.7x) so `pollCues()` game-clock
 * renewed alerts are never silently dropped on playable speeds (1.0x–2.0x).
 */
export const ATTACK_ALERT_COOLDOWN_MS = 8_000;
/** Bounded ring capacity of active minimap battle zones (#464). */
export const MAX_ATTACK_ALERT_ZONES = 16;
