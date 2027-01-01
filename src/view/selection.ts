/**
 * What a click takes, as rules that can be tested without a camera.
 *
 * The camera and the canvas decide what "on screen" means; this decides what
 * to do with the answer.
 */
import * as THREE from 'three/webgpu';
import { isAnimal, isBuilding, isUnit, NODE_OF_RESOURCE } from '../sim/data';
import { isCarcass } from '../sim/game';
import { sameSide, visibilityFor } from '../sim/army-teams';
import type { DeepReadonly, Entity, PlayerId, Point, ReadonlyGameState, UnitKind } from '../sim/types';
import { isoDepth } from './iso';
import type { EntityView } from './sprites';

export type ClickTarget = { entity: DeepReadonly<Entity>; remembered: boolean };

export interface SpriteHitBox {
  /** Center X in Three.js scene/iso pixel coordinates. */
  x: number;
  /** Center Y in Three.js scene/iso pixel coordinates (y up). */
  y: number;
  /** Drawn width in iso pixels. */
  width: number;
  /** Drawn height in iso pixels. */
  height: number;
  /** Optional pixel opacity test at a scene/iso point inside the box. Absent means the whole box counts as opaque. */
  opaqueAt?: (isoX: number, isoY: number) => boolean;
}

export interface ScreenPickContext {
  /** Click point in Three.js scene/iso pixel coordinates (y up). */
  iso: Point;
  /** Visible painted sprite boxes for a candidate (body/annexes; excludes shadows and flat ground farms). */
  bounds: (candidate: ClickTarget) => readonly SpriteHitBox[] | undefined;
}

const PICK_NEIGHBOR_OFFSETS: readonly [number, number][] = [
  [0, -4], [4, 0], [0, 4], [-4, 0],
];

let alphaProbeContext: CanvasRenderingContext2D | null | undefined;
function getAlphaProbeContext(): CanvasRenderingContext2D | null {
  if (alphaProbeContext !== undefined) return alphaProbeContext;
  if (typeof document === 'undefined') { alphaProbeContext = null; return null; }
  const canvas = document.createElement('canvas');
  canvas.width = 1;
  canvas.height = 1;
  alphaProbeContext = canvas.getContext('2d', { willReadFrequently: true });
  return alphaProbeContext;
}

/** Sample 1-bit DXT1/BC1 punch-through alpha directly from CPU-resident mip 0. */
function bc1PixelOpaque(data: Uint8Array, width: number, height: number, px: number, py: number): boolean {
  if (width <= 0 || height <= 0 || (width & 3) !== 0 || (height & 3) !== 0) return true;
  const blocksX = width >> 2;
  const offset = ((py >> 2) * blocksX + (px >> 2)) * 8;
  if (offset + 8 > data.byteLength) return true;
  const c0 = data[offset] | (data[offset + 1] << 8);
  const c1 = data[offset + 2] | (data[offset + 3] << 8);
  if (c0 > c1) return true;
  const indices = (data[offset + 4] | (data[offset + 5] << 8)
    | (data[offset + 6] << 16) | (data[offset + 7] << 24)) >>> 0;
  const code = (indices >>> (2 * ((py & 3) * 4 + (px & 3)))) & 3;
  return code !== 3;
}

/** Test whether a scene/iso point hits an opaque texel of a sprite mesh. */
export function meshOpaqueAt(mesh: THREE.Mesh, isoX: number, isoY: number): boolean {
  const mw = mesh.scale.x, mh = mesh.scale.y;
  if (mw <= 0 || mh <= 0) return false;
  const fx = (isoX - (mesh.position.x - mw / 2)) / mw;
  const fyTop = ((mesh.position.y + mh / 2) - isoY) / mh;
  if (fx < 0 || fx > 1 || fyTop < 0 || fyTop > 1) return false;
  const texture = (mesh.material as { map?: THREE.Texture | null } | undefined)?.map;
  if (!texture) return true;
  const uv = mesh.geometry?.getAttribute?.('uv') as THREE.BufferAttribute | undefined;
  let u = fx, v = 1 - fyTop;
  if (uv && uv.count >= 3) {
    const left = uv.getX(0), right = uv.getX(1);
    const top = uv.getY(0), bottom = uv.getY(2);
    u = left + fx * (right - left);
    v = top + fyTop * (bottom - top);
  }
  const vSample = texture.flipY ? 1 - v : v * texture.repeat.y + texture.offset.y;
  const compressed = texture as THREE.CompressedTexture;
  if (compressed.isCompressedTexture) {
    const mip = compressed.mipmaps?.[0] as { data?: Uint8Array; width?: number; height?: number } | undefined;
    if (mip?.data instanceof Uint8Array && mip.width && mip.height
      && (compressed.format === THREE.RGBA_S3TC_DXT1_Format || mip.data.byteLength === (mip.width * mip.height) / 2)) {
      const px = Math.max(0, Math.min(mip.width - 1, Math.floor(u * mip.width)));
      const py = Math.max(0, Math.min(mip.height - 1, Math.floor(vSample * mip.height)));
      return bc1PixelOpaque(mip.data, mip.width, mip.height, px, py);
    }
    return true;
  }
  const dataTexture = texture as THREE.DataTexture;
  if (dataTexture.isDataTexture) {
    const image = dataTexture.image as { data?: Uint8Array | Uint8ClampedArray; width?: number; height?: number } | undefined;
    if (image?.data && image.width && image.height && image.data.length >= image.width * image.height * 4) {
      const px = Math.max(0, Math.min(image.width - 1, Math.floor(u * image.width)));
      const py = Math.max(0, Math.min(image.height - 1, Math.floor(vSample * image.height)));
      return image.data[(py * image.width + px) * 4 + 3] > 0;
    }
    return true;
  }
  const image = texture.image as CanvasImageSource & { width?: number; height?: number; naturalWidth?: number; naturalHeight?: number; complete?: boolean } | undefined;
  const width = image?.naturalWidth ?? image?.width ?? 0;
  const height = image?.naturalHeight ?? image?.height ?? 0;
  if (!image || width <= 0 || height <= 0 || image.complete === false) return true;
  const ctx = getAlphaProbeContext();
  if (!ctx) return true;
  try {
    const px = Math.max(0, Math.min(width - 1, Math.floor(u * width)));
    const py = Math.max(0, Math.min(height - 1, Math.floor(vSample * height)));
    ctx.clearRect(0, 0, 1, 1);
    ctx.drawImage(image, px, py, 1, 1, 0, 0, 1, 1);
    return ctx.getImageData(0, 0, 1, 1).data[3] > 0;
  } catch {
    return true;
  }
}

/** Painted hit boxes for a rendered entity view (body, annexes, leap — never shadows or ground farm patches). */
export function spriteHitBoxes(view: Pick<EntityView, 'body' | 'annexes' | 'leap'>): SpriteHitBox[] {
  const boxes: SpriteHitBox[] = [];
  for (const piece of [view.body, ...view.annexes, ...(view.leap ? [view.leap] : [])]) {
    const mesh = piece.mesh;
    if ((!mesh.visible && !piece.pendingTexture) || mesh.scale.x <= 0 || mesh.scale.y <= 0) continue;
    const textured = !piece.pendingTexture && !!(mesh.material as { map?: THREE.Texture | null } | undefined)?.map;
    boxes.push({
      x: mesh.position.x,
      y: mesh.position.y,
      width: mesh.scale.x,
      height: mesh.scale.y,
      ...(textured ? { opaqueAt: (isoX: number, isoY: number) => meshOpaqueAt(mesh, isoX, isoY) } : {}),
    });
  }
  return boxes;
}

function spriteHitTier(boxes: readonly SpriteHitBox[], iso: Point): 0 | 1 | 2 {
  let insideTextured: SpriteHitBox[] | undefined;
  for (const box of boxes) {
    if (Math.abs(iso.x - box.x) > box.width / 2 || Math.abs(iso.y - box.y) > box.height / 2) continue;
    if (!box.opaqueAt || box.opaqueAt(iso.x, iso.y)) return 1;
    (insideTextured ??= []).push(box);
  }
  if (!insideTextured) return 0;
  for (const box of insideTextured) {
    const left = box.x - box.width / 2, right = box.x + box.width / 2;
    const bottom = box.y - box.height / 2, top = box.y + box.height / 2;
    for (const [dx, dy] of PICK_NEIGHBOR_OFFSETS) {
      const nx = Math.max(left, Math.min(right, iso.x + dx));
      const ny = Math.max(bottom, Math.min(top, iso.y + dy));
      if (box.opaqueAt!(nx, ny)) return 2;
    }
  }
  return 0;
}

/** Shared picking for selection and context orders. When a screen click and
 * rendered sprite boxes are provided, painted sprite height (trunks, canopies,
 * roofs, standing bodies) is matched in painter's front-to-back depth order
 * before falling back to ground distance. Farms remain ground art so a
 * selectable unit over that field still wins a left click (#289), and
 * carcasses keep their ground-distance ranking at equal depth.
 */
export function pickTarget(
  candidates: Iterable<ClickTarget>, point: Point,
  intent: 'selection' | 'context' = 'context',
  livePosition: (entity: DeepReadonly<Entity>) => Point = entity => entity.position,
  screen?: ScreenPickContext,
): DeepReadonly<Entity> | undefined {
  let spriteExact: DeepReadonly<Entity> | undefined;
  let spriteExactDepth = -Infinity, spriteExactDist = Infinity;
  let spriteNear: DeepReadonly<Entity> | undefined;
  let spriteNearDepth = -Infinity, spriteNearDist = Infinity;
  let best: DeepReadonly<Entity> | undefined, unit: DeepReadonly<Entity> | undefined;
  let bestDistance = 0.9, unitDistance = 0.9;
  for (const candidate of candidates) {
    const { entity, remembered } = candidate;
    // isCarcass only reads dead/amount, including on last-seen snapshots.
    if (entity.dead && !isCarcass(entity as Entity)) continue;
    const at = remembered ? entity.position : livePosition(entity);
    const distance = Math.hypot(at.x - point.x, at.y - point.y) - entity.radius;
    if (screen && entity.kind !== 'farm') {
      const boxes = screen.bounds(candidate);
      if (boxes?.length) {
        const tier = spriteHitTier(boxes, screen.iso);
        if (tier > 0) {
          const depth = isoDepth(at.x, at.y);
          if (tier === 1) {
            if (depth > spriteExactDepth + 1e-6
              || (Math.abs(depth - spriteExactDepth) <= 1e-6 && distance < spriteExactDist)) {
              spriteExact = entity; spriteExactDepth = depth; spriteExactDist = distance;
            }
          } else if (!spriteExact) {
            if (depth > spriteNearDepth + 1e-6
              || (Math.abs(depth - spriteNearDepth) <= 1e-6 && distance < spriteNearDist)) {
              spriteNear = entity; spriteNearDepth = depth; spriteNearDist = distance;
            }
          }
        }
      }
    }
    if (distance < bestDistance) { best = entity; bestDistance = distance; }
    if (intent === 'selection' && !entity.dead && isUnit(entity.kind) && distance < unitDistance) {
      unit = entity; unitDistance = distance;
    }
  }
  if (spriteExact) return spriteExact;
  if (spriteNear) return spriteNear;
  return intent === 'selection' && best?.kind === 'farm' && unit ? unit : best;
}

/** Where a building's gather-point flag draws, in world coordinates.
 * Snaps to a visible target entity's current position (including a moving
 * sheep or a carcass with food left), uses last-seen fog memory for unseen
 * remembered objects without reading hidden live coordinates, and falls back
 * to the stored ground point once the target vanishes or leaves sight.
 */
export function rallyFlagPosition(
  state: ReadonlyGameState,
  player: PlayerId,
  building: DeepReadonly<Entity>,
  reveal = false,
  livePosition: (entity: DeepReadonly<Entity>) => Point = entity => entity.position,
): Point | undefined {
  if (!building.rally) return undefined;
  const targetId = building.rally.targetId;
  if (targetId === undefined) return building.rally.target;
  const visibility = visibilityFor(state, player);
  const tileVisible = (at: Point): boolean => {
    const x = Math.floor(at.x), y = Math.floor(at.y);
    return x >= 0 && y >= 0 && x < state.width && y < state.height
      && visibility.visible[y * state.width + x] === 1;
  };
  const live = state.entities.find(e => e.id === targetId && (!e.dead || isCarcass(e as Entity)));
  if (live) {
    const visible = reveal || sameSide(state, player, live.owner) || tileVisible(live.position);
    if (visible) {
      if (live.kind === 'resource' && (live.amount ?? 0) <= 0) return building.rally.target;
      return livePosition(live);
    }
  }
  const remembered = reveal ? undefined : visibility.memory[targetId];
  if (remembered && !tileVisible(remembered)) {
    return { x: remembered.x, y: remembered.y };
  }
  return building.rally.target;
}

/** The same knowledge boundary as rendering: owned/visible live entities, or
 * last-seen Gaia snapshots. Unexplored resources must not leak via a cursor.
 * Snapshot positions must not be interpolated through a hidden live entity.
 */
export function* contextTargets(state: ReadonlyGameState, player: PlayerId, reveal = false): Generator<ClickTarget> {
  const visibility = visibilityFor(state, player);
  const visible = (at: Point) => visibility.visible[Math.floor(at.y) * state.width + Math.floor(at.x)] === 1;
  const live = new Set<number>();
  for (const entity of state.entities) {
    if (!reveal && entity.owner !== player && !visible(entity.position)) continue;
    live.add(entity.id);
    yield { entity, remembered: false };
  }
  if (reveal) return;
  for (const memory of Object.values(visibility.memory)) {
    if (memory.owner !== 0 || live.has(memory.id) || visible(memory)) continue;
    const rule = memory.kind === 'relic' ? { radius: 0.5 } : memory.kind === 'resource'
      ? state.rules.nodes[memory.node ?? NODE_OF_RESOURCE[memory.resource ?? 'food']]
      : isBuilding(memory.kind) ? state.rules.buildings[memory.kind] : state.rules.units[memory.kind as UnitKind];
    yield { remembered: true, entity: {
      id: memory.id, kind: memory.kind, owner: 0, position: { x: memory.x, y: memory.y },
      hp: memory.hp, maxHp: memory.maxHp, radius: rule.radius,
      activity: 'idle', order: { kind: 'idle' }, resourceKind: memory.resource,
      node: memory.node, amount: memory.amount, buildProgress: memory.buildProgress,
      ...(isAnimal(memory.kind, state.rules) && memory.hp <= 0 ? { dead: true } : {}),
    } };
  }
}

/**
 * Every unit of the same kind as `target` that its owner can presently see on
 * screen. AoE2's double-click rule says "on screen" rather than "on the map"
 * because it is a selection you could have made with a drag — so a unit of the
 * same kind across the map is not in it (issue #6).
 *
 * Only the player's own units group this way: a double-click on somebody
 * else's soldier, or on a building or a tree, takes just that one thing.
 */
export function sameKindOnScreen(
  entities: readonly Entity[],
  target: Entity,
  player: PlayerId,
  onScreen: (point: Point) => boolean,
): Entity[] {
  if (target.owner !== player || !isUnit(target.kind)) return [target];
  const same = entities.filter(entity => !entity.dead
    && entity.owner === player
    && entity.kind === target.kind
    && onScreen(entity.position));
  // The one that was clicked is always in it, even if the camera has moved
  // since and it is a pixel outside.
  return same.some(entity => entity.id === target.id) ? same : [target, ...same];
}

export interface MarqueeSelectOptions {
  /** Alt+box-drag: villagers and economic units only (AoE2:DE standard). */
  altKey?: boolean;
  /** Ctrl+box-drag: military units only (empty if only villagers are inside). */
  ctrlKey?: boolean;
  /** Shift+box-drag: add matched units to the current selection (never mixing buildings). */
  shiftKey?: boolean;
  /** Current selection IDs when `shiftKey` is held. */
  currentIds?: readonly number[];
}

const ECONOMIC_UNIT_KINDS = new Set<string>(['villager', 'trade-cart', 'trade-cog', 'fishing-ship']);

export function isEconomicUnit(entity: Pick<Entity, 'kind'>): boolean {
  return ECONOMIC_UNIT_KINDS.has(entity.kind);
}

export function isMilitaryUnit(entity: Pick<Entity, 'kind'>): boolean {
  return isUnit(entity.kind) && !isEconomicUnit(entity) && !isAnimal(entity.kind) && entity.kind !== 'king';
}

/**
 * Authentic AoE2:DE marquee box-selection priority and modifier filtering:
 * - Default box over mixed military + villagers selects military only.
 * - Default box over villagers/eco only selects villagers/eco.
 * - `Alt`+box (or `Ctrl+Shift`+box as a Linux WM-safe alias) selects villagers/economic units only.
 * - `Ctrl`+box selects military units only (empty if only eco inside).
 * - `Shift`+box appends matched units to existing owned selected units
 *   without mixing buildings into a mobile unit selection.
 */
export function marqueeSelectEntities(
  entities: readonly Entity[],
  player: PlayerId,
  inBox: (entity: Entity) => boolean,
  options: MarqueeSelectOptions = {},
): number[] {
  const candidates = entities.filter(e => !e.dead && e.owner === player && isUnit(e.kind) && inBox(e));
  const military = candidates.filter(isMilitaryUnit);
  const economic = candidates.filter(isEconomicUnit);
  const other = candidates.filter(e => !isMilitaryUnit(e) && !isEconomicUnit(e));

  const ctrl = Boolean(options.ctrlKey);
  const alt = Boolean(options.altKey);
  const shift = Boolean(options.shiftKey);
  const ecoOnly = (alt && !ctrl) || (ctrl && shift && !alt);
  const militaryOnly = ctrl && !alt && !shift;

  let picked: Entity[];
  if (militaryOnly) picked = military;
  else if (ecoOnly) picked = economic;
  else picked = military.length ? military : economic.length ? economic : other;

  const pickedIds = picked.map(e => e.id);
  const additive = shift && !ctrl;
  if (!additive) return pickedIds;
  if (!pickedIds.length) return [...(options.currentIds ?? [])];

  const byId = new Map(entities.map(e => [e.id, e]));
  const existingUnits = (options.currentIds ?? []).filter(id => {
    const existing = byId.get(id);
    return existing !== undefined && !existing.dead && existing.owner === player && isUnit(existing.kind);
  });
  return [...new Set([...existingUnits, ...pickedIds])];
}
