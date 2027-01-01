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
/** Per-(terrainId, shade 0..2): [inSightWord, rememberedWord] packed via Uint8ClampedArray. */
const TERRAIN_WORD_LUT = new Uint32Array(TERRAIN_LUT_CAP * 6);
const TERRAIN_HAS_SHADES = new Uint8Array(TERRAIN_LUT_CAP);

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

  /**
   * Terrain and fog, one pixel per tile on an axis-aligned buffer. Drawing a
   * diamond path per tile is what the minimap used to do, and on a full-size
   * map that is fourteen thousand paths several times a second — measured at
   * half the frame rate of everything else in the game put together. The
   * isometric mapping is linear, so the whole buffer can be laid down in one
   * `drawImage` under the matrix that reproduces it exactly.
   */
  private tiles?: { canvas: HTMLCanvasElement; image: ImageData };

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

  private terrain(
    state: ReadonlyGameState,
    reveal: boolean,
    assets?: ContentAssets,
    visibility = visibilityFor(state, this.player),
  ): HTMLCanvasElement {
    const { width, height } = state;
    if (this.tiles?.image.width !== width || this.tiles.image.height !== height) {
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      this.tiles = {
        canvas,
        image: canvas.getContext('2d')!.createImageData(width, height),
      };
    }
    const total = width * height;
    const pixels = this.tiles.image.data;
    const pixels32 = new Uint32Array(pixels.buffer, pixels.byteOffset, total);
    const mode = this.colorMode;
    if (mode === 'noterrain') {
      pixels32.fill(UNEXPLORED_WORD);
      this.tiles.canvas.getContext('2d')!.putImageData(this.tiles.image, 0, 0);
      return this.tiles.canvas;
    }

    const palette = this.terrainColors(assets);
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
      TERRAIN_WORD_LUT[base] = TERRAIN_WORD_LUT[base + 2] = TERRAIN_WORD_LUT[base + 4] = visWord;
      TERRAIN_WORD_LUT[base + 1] = TERRAIN_WORD_LUT[base + 3] = TERRAIN_WORD_LUT[base + 5] = remWord;
      TERRAIN_HAS_SHADES[id] = 0;
    };
    const [defaultVis, defaultRem] = packShadePair(IN_SIGHT);
    for (let id = 0; id < TERRAIN_LUT_CAP; id++) {
      const base = id * 6;
      TERRAIN_WORD_LUT[base] = TERRAIN_WORD_LUT[base + 2] = TERRAIN_WORD_LUT[base + 4] = defaultVis;
      TERRAIN_WORD_LUT[base + 1] = TERRAIN_WORD_LUT[base + 3] = TERRAIN_WORD_LUT[base + 5] = defaultRem;
      TERRAIN_HAS_SHADES[id] = 0;
    }
    writeFlatEntry(1, WATER);
    writeFlatEntry(10, FOREST);
    writeFlatEntry(24, ROAD);
    for (const [id, slot] of palette) {
      if (id < 0 || id >= TERRAIN_LUT_CAP) continue;
      if (slot.minimapShades) {
        const base = id * 6;
        for (let s = 0; s < 3; s++) {
          const [visWord, remWord] = packShadePair(slot.minimapShades[s] ?? slot.minimapColor);
          TERRAIN_WORD_LUT[base + s * 2] = visWord;
          TERRAIN_WORD_LUT[base + s * 2 + 1] = remWord;
        }
        TERRAIN_HAS_SHADES[id] = 1;
      } else {
        writeFlatEntry(id, slot.minimapColor);
      }
    }

    const { terrain, elevation } = state;
    const hasElevation = !!elevation && elevation.length > 0 && width > 0 && height > 0;
    const { explored, visible } = visibility;
    const maxX = width - 1;
    const maxY = height - 1;
    let index = 0;
    for (let ty = 0; ty < height; ty++) {
      const row = ty * width;
      const upRow = (ty > 0 ? ty - 1 : 0) * width;
      const downRow = (ty < maxY ? ty + 1 : maxY) * width;
      for (let tx = 0; tx < width; tx++, index++) {
        if (!reveal && explored[index] !== 1) {
          pixels32[index] = UNEXPLORED_WORD;
          continue;
        }
        const remembered = !reveal && visible[index] !== 1 ? 1 : 0;
        const t = terrain[index] ?? 0;
        if (t >= 0 && t < TERRAIN_LUT_CAP) {
          let shade = 1;
          if (hasElevation && TERRAIN_HAS_SHADES[t]) {
            const centre = elevation![row + tx] ?? 0;
            const posX = elevation![row + (tx < maxX ? tx + 1 : maxX)] ?? centre;
            const negX = elevation![row + (tx > 0 ? tx - 1 : 0)] ?? centre;
            const negY = elevation![upRow + tx] ?? centre;
            const posY = elevation![downRow + tx] ?? centre;
            const gradient = posX - negX + negY - posY;
            shade = gradient > 1e-6 ? 0 : gradient < -1e-6 ? 2 : 1;
          }
          pixels32[index] = TERRAIN_WORD_LUT[(t * 3 + shade) * 2 + remembered];
        } else {
          const slot = palette.get(t);
          const baseColor = (slot && reliefColor(state, tx, ty, slot))
            ?? (t === 1 ? WATER : t === 24 ? ROAD : t === 10 ? FOREST : IN_SIGHT);
          const colorModed = minimapTerrainColor(baseColor, mode) ?? UNEXPLORED;
          const factor = remembered ? REMEMBERED_FACTOR : 1;
          pixels32[index] = packMinimapRgba(colorModed[0] * factor, colorModed[1] * factor, colorModed[2] * factor);
        }
      }
    }
    this.tiles.canvas.getContext('2d')!.putImageData(this.tiles.image, 0, 0);
    return this.tiles.canvas;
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
    const visibility = visibilityFor(state, this.player);
    const { width, height } = state;
    const resourceDotSize = minimapResourceDotSize(width, height);
    const forest = this.terrainColors(assets).get(10); // owned Forest terrain slot
    const hasWoodRelief = !!forest?.minimapShades && !!state.elevation && state.elevation.length > 0
      && !state.rules.nodes.tree?.minimapColor;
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
    const resolveResourceDotColor = (
      resKind: string | undefined,
      node: NodeKind | undefined,
      x: number,
      y: number,
    ): string => {
      if (resKind === 'wood' && (node === undefined || node === 'tree')) {
        return hasWoodRelief ? defaultWoodColors[minimapReliefShade(state, x, y)] : defaultWoodColors[1];
      }
      if (resKind !== undefined && node === undefined) {
        return defaultResourceColors[resKind] ?? resourceColor(state, resKind, node);
      }
      return resourceColor(state, resKind, node);
    };
    const canvasW = this.canvas.width;
    const canvasH = this.canvas.height;
    ctx.clearRect(0, 0, canvasW, canvasH);

    // Terrain and fog, as one image under the same mapping `toCanvas` applies:
    // (x, y) -> (w/2 + (y - x) * scaleX, (x + y) * scaleY), which is linear and
    // so is exactly a canvas transform.
    const halfW = canvasW / 2;
    const scaleX = canvasW / (width + height);
    const scaleY = canvasH / (width + height);
    ctx.save();
    ctx.setTransform(-scaleX, scaleY, scaleX, scaleY, halfW, 0);
    ctx.drawImage(this.terrain(state, reveal, assets, visibility), 0, 0);
    ctx.restore();

    // Entities: live visible ones plus remembered snapshots.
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
      if (rulesForPlayer(state, owner).buildings[kind].minimapMode !== 0) {
        const px = halfW + (y - x) * scaleX;
        const py = (x + y) * scaleY;
        setFill(color);
        // Snapping prevents an extra antialiased fringe around a two-pixel dot.
        ctx.fillRect(Math.round(px - BUILDING_DOT_SIZE / 2), Math.round(py - BUILDING_DOT_SIZE / 2),
          BUILDING_DOT_SIZE, BUILDING_DOT_SIZE);
      }
      return true;
    };
    const visibleTiles = visibility.visible;
    const filter = this.filter;
    const player = this.player;
    for (let i = 0, len = state.entities.length; i < len; i++) {
      const entity = state.entities[i];
      if (entity.dead) continue;
      if (filter !== 'all' && entity.kind === 'resource') continue;
      const pos = entity.position;
      if (entity.owner !== player && !reveal) {
        const index = Math.floor(pos.y) * width + Math.floor(pos.x);
        if (visibleTiles[index] !== 1) continue;
      }
      if (filter !== 'all' && !minimapShowsEntity(entity, state, player, filter)) continue;
      const color = entity.kind === 'resource'
        ? resolveResourceDotColor(entity.resourceKind, entity.node, pos.x, pos.y)
        : (entity.owner === 0 && gaiaColor(state, entity.kind)) || ownerColor(entity.owner);
      if (entity.kind !== 'resource' && drawBuilding(entity.kind, entity.owner, pos.x, pos.y, color)) continue;
      const size = entity.kind === 'resource' ? resourceDotSize : 2.5;
      drawDot(pos.x, pos.y, color, size);
    }
    if (!reveal) {
      const memory = visibility.memory;
      for (const key in memory) {
        if (!Object.hasOwn(memory, key)) continue;
        const remembered = memory[key];
        if (!remembered) continue;
        if (filter !== 'all' && remembered.kind === 'resource') continue;
        const index = Math.floor(remembered.y) * width + Math.floor(remembered.x);
        if (visibleTiles[index] === 1) continue;
        if (filter !== 'all' && !minimapShowsEntity(remembered, state, player, filter)) continue;
        const color = remembered.kind === 'resource'
          ? resolveResourceDotColor(remembered.resource, remembered.node, remembered.x, remembered.y)
          : (remembered.owner === 0 && gaiaColor(state, remembered.kind)) || ownerColor(remembered.owner);
        if (remembered.kind !== 'resource' && drawBuilding(remembered.kind, remembered.owner, remembered.x, remembered.y, color)) continue;
        drawDot(
          remembered.x, remembered.y, color,
          remembered.kind === 'resource' ? resourceDotSize : 3,
        );
      }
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
    const corners = [
      this.toCanvas(state, viewCenter.x - viewTiles.w / 2, viewCenter.y - viewTiles.h / 2),
      this.toCanvas(state, viewCenter.x + viewTiles.w / 2, viewCenter.y - viewTiles.h / 2),
      this.toCanvas(state, viewCenter.x + viewTiles.w / 2, viewCenter.y + viewTiles.h / 2),
      this.toCanvas(state, viewCenter.x - viewTiles.w / 2, viewCenter.y + viewTiles.h / 2),
    ];
    ctx.beginPath();
    ctx.moveTo(corners[0].x, corners[0].y);
    for (const corner of corners.slice(1)) ctx.lineTo(corner.x, corner.y);
    ctx.closePath();
    ctx.stroke();

    // Flares: a ring that pulses for a few seconds where somebody pointed.
    const now = performance.now();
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

    // Combat under-attack alerts: pulsing red outer ring + white inner highlight.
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

  /** Drop a flare at a world point; it shows for `FLARE_MS`, optionally tinted with `owner`'s color. */
  flare(x: number, y: number, owner?: number): void {
    this.flares.push({ x, y, at: performance.now(), ...(owner !== undefined ? { owner } : {}) });
  }

  /** Emit a pulsing red/white under-attack ring at a world point. Coalesces
   * near-duplicate pings within 3 tiles and 500ms so volleys stay readable. */
  alert(x: number, y: number, town = false, now = performance.now()): void {
    this.attackAlerts = this.attackAlerts.filter(ping => now - ping.at < ATTACK_ALERT_MS);
    const existing = this.attackAlerts.find(
      ping => now - ping.at < 500 && Math.hypot(ping.x - x, ping.y - y) <= 3,
    );
    if (existing) {
      existing.at = now;
      if (town) existing.town = true;
      return;
    }
    if (this.attackAlerts.length >= 16) this.attackAlerts.shift();
    this.attackAlerts.push({ x, y, at: now, town });
  }

  /** Active (non-expired) under-attack pings for inspection/tests. */
  activeAlerts(now = performance.now()): readonly { x: number; y: number; at: number; town: boolean }[] {
    this.attackAlerts = this.attackAlerts.filter(ping => now - ping.at < ATTACK_ALERT_MS);
    return this.attackAlerts;
  }

  /** Clear all transient flares and combat alert rings (e.g. on match reset). */
  clearAlerts(): void {
    this.flares = [];
    this.attackAlerts = [];
  }
}

/** How long a flare stays lit. Not in the owned files; a few seconds, as played. */
const FLARE_MS = 4000;
/** How long an under-attack minimap ring pulses (presentation-only). */
export const ATTACK_ALERT_MS = 5000;
