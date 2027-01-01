import type { PlayerId, ReadonlyGameState, SeatMap } from '../../sim/types';
import { isOccupied, sameSide, seatValue } from '../../sim/army-teams';
import { isAnimal, isBuilding, OPEN_WATER_TERRAINS } from '../../sim/data';
import { ARABIA_BIOMES, ARABIA_BIOMES_LEGACY } from '../../sim/mapgen';

export type TacticalPerspective = 1 | 2 | 'all';

// Deliberately schematic spectator palette (not owned game art).
const BACKGROUND = '#0e191c';
const UNEXPLORED = [18, 28, 31] as const;
const EXPLORED_DIM = 0.52;
const PLAYER: SeatMap<string> = { 1: '#4b7fe2', 2: '#e2534b' };
// Living trees must stay distinct from the fixed terrain beneath a cleared patch.
const RESOURCE = { wood: '#659759', food: '#bb8293', gold: '#d4b868', stone: '#abb4b6' };
const forestTiles = new Set([...ARABIA_BIOMES, ...ARABIA_BIOMES_LEGACY]
  .flatMap(b => [b.forest, b.forestEdge, b.forestVariationA, b.forestVariationB]));
const GRASS = [82, 100, 82];
const FOREST = [48, 72, 59];
const WATER = [49, 93, 112];
const ROAD = [153, 135, 106];
const BEACH = [154, 148, 116];

// The sim fixes terrain at creation. A new snapshot/terrain array or dimensions
// gets a new raster; entity movement/removal and resize never rebuild terrain.
// Weak keys allow old matches to be collected. No cache is written into state.
const terrainCache = new WeakMap<ReadonlyGameState['terrain'], HTMLCanvasElement>();

function tileTerrainColor(id: number): readonly number[] {
  return OPEN_WATER_TERRAINS.has(id) ? WATER
    : forestTiles.has(id) ? FOREST : id === 24 ? ROAD : id === 2 ? BEACH : GRASS;
}

function terrainBitmap(
  ctx: CanvasRenderingContext2D,
  state: ReadonlyGameState,
  perspective: TacticalPerspective,
): HTMLCanvasElement {
  if (perspective === 'all') {
    const cached = terrainCache.get(state.terrain);
    if (cached?.width === state.width && cached.height === state.height) return cached;
    const canvas = ctx.canvas.ownerDocument.createElement('canvas');
    canvas.width = state.width;
    canvas.height = state.height;
    const buffer = canvas.getContext('2d')!;
    const image = buffer.createImageData(state.width, state.height);
    for (let i = 0; i < state.width * state.height; i++) {
      const color = tileTerrainColor(state.terrain[i]);
      image.data[i * 4] = color[0];
      image.data[i * 4 + 1] = color[1];
      image.data[i * 4 + 2] = color[2];
      image.data[i * 4 + 3] = 255;
    }
    buffer.putImageData(image, 0, 0);
    terrainCache.set(state.terrain, canvas);
    return canvas;
  }

  const canvas = ctx.canvas.ownerDocument.createElement('canvas');
  canvas.width = state.width;
  canvas.height = state.height;
  const buffer = canvas.getContext('2d')!;
  const image = buffer.createImageData(state.width, state.height);
  const vis = state.visibility && isOccupied(state as never, perspective)
    ? seatValue(state.visibility, perspective)
    : undefined;
  for (let i = 0; i < state.width * state.height; i++) {
    const seen = vis?.visible[i] === 1;
    const known = seen || vis?.explored[i] === 1;
    const base = tileTerrainColor(state.terrain[i]);
    const r = !known ? UNEXPLORED[0] : seen ? base[0] : Math.round(base[0] * EXPLORED_DIM);
    const g = !known ? UNEXPLORED[1] : seen ? base[1] : Math.round(base[1] * EXPLORED_DIM);
    const b = !known ? UNEXPLORED[2] : seen ? base[2] : Math.round(base[2] * EXPLORED_DIM);
    image.data[i * 4] = r;
    image.data[i * 4 + 1] = g;
    image.data[i * 4 + 2] = b;
    image.data[i * 4 + 3] = 255;
  }
  buffer.putImageData(image, 0, 0);
  return canvas;
}

function tileVisibleFor(state: ReadonlyGameState, perspective: PlayerId, x: number, y: number): boolean {
  if (!state.visibility || !isOccupied(state as never, perspective)) return false;
  if (x < 0 || y < 0 || x >= state.width || y >= state.height) return false;
  const vis = seatValue(state.visibility, perspective);
  return vis.visible[Math.floor(y) * state.width + Math.floor(x)] === 1;
}

function tileExploredFor(state: ReadonlyGameState, perspective: PlayerId, x: number, y: number): boolean {
  if (!state.visibility || !isOccupied(state as never, perspective)) return false;
  if (x < 0 || y < 0 || x >= state.width || y >= state.height) return false;
  const vis = seatValue(state.visibility, perspective);
  return vis.explored[Math.floor(y) * state.width + Math.floor(x)] === 1;
}

function drawGlyph(
  ctx: CanvasRenderingContext2D,
  state: ReadonlyGameState,
  kind: ReadonlyGameState['entities'][number]['kind'],
  owner: ReadonlyGameState['entities'][number]['owner'],
  resourceKind: ReadonlyGameState['entities'][number]['resourceKind'],
  sx: number,
  sy: number,
  scale: number,
): void {
  if (owner === 0) {
    ctx.fillStyle = kind === 'resource'
      ? RESOURCE[resourceKind ?? 'wood']
      : kind === 'relic' ? '#eadca5' : '#ad9c80';
    const size = Math.max(1, Math.min(3, scale));
    ctx.fillRect(sx - size / 2, sy - size / 2, size, size);
    return;
  }
  const building = isBuilding(kind);
  ctx.fillStyle = seatValue(PLAYER, owner);
  ctx.beginPath();
  if (building) {
    const size = kind === 'town-center' ? 9 : 7;
    ctx.rect(sx - size / 2, sy - size / 2, size, size);
  } else if (kind === 'villager' || isAnimal(kind, state.rules)) {
    ctx.arc(sx, sy, kind === 'villager' ? 2.5 : 2, 0, Math.PI * 2);
  } else {
    ctx.moveTo(sx, sy - 4);
    ctx.lineTo(sx + 4, sy);
    ctx.lineTo(sx, sy + 4);
    ctx.lineTo(sx - 4, sy);
    ctx.closePath();
  }
  ctx.fill();
  ctx.stroke();
}

/**
 * Read-only tactical map, in CSS pixels. Caller owns canvas sizing/DPR.
 * +x down-left, +y down-right; the map bounds (also rectangular maps) fit a
 * centered 2:1 box. Glyphs are screen-sized, not building footprints.
 * Defaults to `'all'` (fully revealed); `1` or `2` draws only that seat's
 * fog-filtered sight and remembered fog objects without hidden-info leakage.
 */
export function drawTacticalBoard(
  ctx: CanvasRenderingContext2D,
  state: ReadonlyGameState,
  width: number,
  height: number,
  perspective: TacticalPerspective = 'all',
): void {
  if (!(width > 0 && height > 0) || !Number.isFinite(width + height)) return;
  ctx.save();
  try {
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
    ctx.fillStyle = BACKGROUND;
    ctx.fillRect(0, 0, width, height);
    if (!(state.width > 0 && state.height > 0)) return;

    // 10px leaves room for even the town-center outline at any map corner.
    const span = state.width + state.height;
    const scale = Math.min((width - 20) / span, (height - 20) * 2 / span);
    if (!(scale > 0)) return;
    const ox = (width - span * scale) / 2 + state.width * scale;
    const oy = (height - span * scale / 2) / 2;
    const terrain = terrainBitmap(ctx, state, perspective);
    ctx.save();
    try {
      ctx.transform(-scale, scale / 2, scale, scale / 2, ox, oy);
      ctx.imageSmoothingEnabled = false;
      // A single contiguous raster: no independently antialiased tile edges.
      ctx.drawImage(terrain, 0, 0);
    } finally {
      ctx.restore();
    }

    ctx.strokeStyle = BACKGROUND;
    ctx.lineWidth = 1.5;
    ctx.lineJoin = 'round';
    ctx.setLineDash([]);

    if (perspective !== 'all' && state.visibility && isOccupied(state as never, perspective)) {
      const memory = Object.values(seatValue(state.visibility, perspective).memory);
      ctx.save();
      try {
        ctx.globalAlpha = 0.55;
        for (let layer = 0; layer < 3; layer++) {
          for (const remembered of memory) {
            const { x, y } = remembered;
            if (!Number.isFinite(x + y) || x < 0 || y < 0 || x > state.width || y > state.height) continue;
            if (tileVisibleFor(state, perspective, x, y) || !tileExploredFor(state, perspective, x, y)) continue;
            const building = isBuilding(remembered.kind);
            if ((remembered.owner === 0 ? 0 : building ? 1 : 2) !== layer) continue;
            const sx = ox + (y - x) * scale;
            const sy = oy + (x + y) * scale / 2;
            drawGlyph(ctx, state, remembered.kind, remembered.owner, remembered.resource, sx, sy, scale);
          }
        }
      } finally {
        ctx.restore();
      }
    }

    // Linear passes, no sort/copy of thousands of resources. Neutrals always
    // behind owned buildings, then owned mobile units (including claimed stock).
    for (let layer = 0; layer < 3; layer++) {
      for (const entity of state.entities) {
        if (entity.dead || !entity.position) continue;
        const building = isBuilding(entity.kind);
        if ((entity.owner === 0 ? 0 : building ? 1 : 2) !== layer) continue;
        const { x, y } = entity.position;
        if (!Number.isFinite(x + y) || x < 0 || y < 0 || x > state.width || y > state.height) continue;
        if (perspective !== 'all') {
          const friendly = entity.owner !== 0 && sameSide(state as never, perspective, entity.owner);
          if (!friendly && !tileVisibleFor(state, perspective, x, y)) continue;
        }
        const sx = ox + (y - x) * scale;
        const sy = oy + (x + y) * scale / 2;
        drawGlyph(ctx, state, entity.kind, entity.owner, entity.resourceKind, sx, sy, scale);
      }
    }
  } finally {
    ctx.restore();
  }
}
