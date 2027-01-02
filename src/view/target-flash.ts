/**
 * AoE2:DE Target-Order Confirmation Flash Rings:
 * - Attack: crimson double-blink on target entity (`0xe04848`)
 * - Gather / Drop-off: warm gold pulse on resource/farm/camp (`0xf2c94c`)
 * - Garrison / Repair: cyan pulse on target building/ram/transport (`0x4cd9f2`)
 * - Move: classic green shrinking confirmation ring on ground (`0x5fd97a`)
 *
 * Pure presentation-only module: zero simulation mutations, zero `innerHTML`,
 * terrain-elevation draping (`elevatedWorldToIso`), automatic fog-of-war & death
 * pruning (`isTileVisible`), bounded pool size, and clean match/viewer reset.
 */
import { hostileTarget, isOccupied, sameSide } from '../sim/army-teams';
import { isUnit } from '../sim/data';
import { isCarcass, isLivingHerdable, resolveUnitOrder } from '../sim/game';
import type { Entity, GameState, PlayerId, Point, ReadonlyGameState } from '../sim/types';
import { isTileVisible } from '../sim/visibility';
import type { PointerOrderMode } from './move-feedback';
import { ELEVATION_PIXELS, elevatedWorldToIso, interpolatedElevationAt } from './world';

export type TargetFlashCategory = 'attack' | 'gather' | 'garrison' | 'move';

export type TargetFlashStyle = 'double-blink' | 'pulse' | 'shrink-ring';

export const TARGET_FLASH_ATTACK_COLOR = 0xe04848;
export const TARGET_FLASH_GATHER_COLOR = 0xf2c94c;
export const TARGET_FLASH_GARRISON_COLOR = 0x4cd9f2;
export const TARGET_FLASH_MOVE_COLOR = 0x5fd97a;

export const TARGET_FLASH_POOL_LIMIT = 8;
export const MOVE_FLASH_BASE_RADIUS_TILES = 0.62;

export interface TargetFlashSpec {
  readonly category: TargetFlashCategory;
  readonly color: number;
  readonly colorHex: string;
  readonly style: TargetFlashStyle;
  readonly durationSeconds: number;
  readonly periodSeconds: number;
}

const ATTACK_SPEC: TargetFlashSpec = Object.freeze({
  category: 'attack',
  color: TARGET_FLASH_ATTACK_COLOR,
  colorHex: '#e04848',
  style: 'double-blink',
  durationSeconds: 1.2,
  periodSeconds: 0.2,
});

const GATHER_SPEC: TargetFlashSpec = Object.freeze({
  category: 'gather',
  color: TARGET_FLASH_GATHER_COLOR,
  colorHex: '#f2c94c',
  style: 'pulse',
  durationSeconds: 0.9,
  periodSeconds: 0.225,
});

const GARRISON_SPEC: TargetFlashSpec = Object.freeze({
  category: 'garrison',
  color: TARGET_FLASH_GARRISON_COLOR,
  colorHex: '#4cd9f2',
  style: 'pulse',
  durationSeconds: 0.9,
  periodSeconds: 0.225,
});

const MOVE_SPEC: TargetFlashSpec = Object.freeze({
  category: 'move',
  color: TARGET_FLASH_MOVE_COLOR,
  colorHex: '#5fd97a',
  style: 'shrink-ring',
  durationSeconds: 0.65,
  periodSeconds: 0.65,
});

/**
 * Maps an order or player command kind cleanly to its AoE2:DE confirmation flash:
 * - Attack (`'attack'`, `'attack-ground'`, `'convert'`, `'tower-attack'`) -> crimson double-blink
 * - Gather / Drop-off (`'gather'`, `'drop'`, `'drop-off'`, `'trade'`, `'relic'`) -> warm gold pulse
 * - Garrison / Repair (`'garrison'`, `'repair'`, `'build'`, `'heal'`, `'cross-wall'`) -> cyan pulse
 * - Move (`'move'`, `'unload'`, `'auto-scout'`, `'attack-move'`, `'patrol'`) -> classic green shrink-ring
 */
export function classifyTargetFlash(
  orderOrKind: string | { readonly kind: string } | undefined | null,
): TargetFlashSpec | undefined {
  if (!orderOrKind) return undefined;
  const raw = typeof orderOrKind === 'string' ? orderOrKind : orderOrKind.kind;
  switch (raw) {
    case 'attack':
    case 'attack-ground':
    case 'convert':
    case 'tower-attack':
      return ATTACK_SPEC;
    case 'gather':
    case 'drop':
    case 'drop-off':
    case 'trade':
    case 'relic':
      return GATHER_SPEC;
    case 'garrison':
    case 'repair':
    case 'build':
    case 'heal':
    case 'cross-wall':
      return GARRISON_SPEC;
    case 'move':
    case 'unload':
    case 'auto-scout':
    case 'attack-move':
    case 'patrol':
      return MOVE_SPEC;
    default:
      return undefined;
  }
}

export interface TargetFlashTriggerInput {
  orderKind: string | { readonly kind: string };
  startedAt: number;
  entityId?: number;
  point?: Point;
  /** True only when explicitly targeting an already-dead harvestable animal carcass. */
  allowCarcass?: boolean;
}

export interface TargetFlashSample {
  category: TargetFlashCategory;
  style: TargetFlashStyle;
  color: number;
  colorHex: string;
  visible: boolean;
  opacity: number;
  radiusScale: number;
  /** Ground-ring radius in tiles when `entityId === undefined`. */
  radiusTiles: number;
  entityId?: number;
  world: Point;
  iso: Point;
  elevation: number;
  elevationLiftPx: number;
  progress: number;
}

interface ActiveFlashEntry {
  spec: TargetFlashSpec;
  startedAt: number;
  entityId?: number;
  point?: Point;
  allowCarcass: boolean;
}

/**
 * Resolves the confirmation flash intent for a player context click without
 * mutating simulation state (works for both immediate and `Shift`-queued orders).
 */
export function resolveOrderFlashIntent(
  state: GameState,
  player: PlayerId,
  selection: readonly Entity[],
  point: Point,
  target?: Entity,
  mode: PointerOrderMode = {},
): Omit<TargetFlashTriggerInput, 'startedAt'> | undefined {
  if (target && hostileTarget(state, player, target.owner) && !isLivingHerdable(state, target)) {
    return { orderKind: 'attack', entityId: target.id };
  }
  for (const actor of selection) {
    if (actor.dead || actor.owner !== player || !isUnit(actor.kind)) continue;
    const order = resolveUnitOrder(state, actor, point, target, !!mode.boardRam);
    if (order.kind === 'idle') continue;
    if ('targetId' in order && order.targetId !== undefined) {
      const resolved = state.entities.find(e => e.id === order.targetId) ?? target;
      return {
        orderKind: order.kind,
        entityId: order.targetId,
        allowCarcass: !!resolved?.dead && isCarcass(resolved),
      };
    }
    if ('target' in order && order.target) {
      return { orderKind: order.kind, point: { x: order.target.x, y: order.target.y } };
    }
    return { orderKind: order.kind, point: { x: point.x, y: point.y } };
  }
  return undefined;
}

export class TargetFlashTracker {
  private readonly entries: ActiveFlashEntry[] = [];
  private readonly maxFlashes: number;
  private lastViewer: PlayerId | undefined;

  constructor(maxFlashes = TARGET_FLASH_POOL_LIMIT) {
    this.maxFlashes = Number.isFinite(maxFlashes) ? Math.max(1, Math.floor(maxFlashes)) : TARGET_FLASH_POOL_LIMIT;
  }

  get size(): number {
    return this.entries.length;
  }

  /** Latest active entity-targeted flash ID (for `/__debug` `flashTarget`). */
  latestEntityId(category?: TargetFlashCategory): number | undefined {
    for (let i = this.entries.length - 1; i >= 0; i--) {
      const entry = this.entries[i];
      if (entry.entityId === undefined) continue;
      if (category && entry.spec.category !== category) continue;
      return entry.entityId;
    }
    return undefined;
  }

  reset(): void {
    this.entries.length = 0;
    this.lastViewer = undefined;
  }

  trigger(input: TargetFlashTriggerInput): TargetFlashSpec | undefined {
    const spec = classifyTargetFlash(input.orderKind);
    if (!spec) return undefined;
    const hasEntity = typeof input.entityId === 'number' && Number.isFinite(input.entityId);
    const hasPoint =
      !!input.point
      && Number.isFinite(input.point.x)
      && Number.isFinite(input.point.y);
    if (!hasEntity && !hasPoint) return undefined;

    const startedAt = Number.isFinite(input.startedAt) ? input.startedAt : 0;
    if (hasEntity) {
      const existingIdx = this.entries.findIndex(entry => entry.entityId === input.entityId);
      if (existingIdx >= 0) this.entries.splice(existingIdx, 1);
    }

    this.entries.push({
      spec,
      startedAt,
      entityId: hasEntity ? input.entityId : undefined,
      point: hasPoint ? { x: input.point!.x, y: input.point!.y } : undefined,
      allowCarcass: !!input.allowCarcass,
    });

    while (this.entries.length > this.maxFlashes) {
      this.entries.shift();
    }
    return spec;
  }

  /**
   * Advances and prunes active flashes against `state`, `viewer`, and `timeSec`:
   * - Resets cleanly if `viewer` changed since the previous sample.
   * - Drops expired flashes, dead target entities, and target entities whose tile
   *   is no longer visible (`isTileVisible`, respecting `sameSide` co-op vision).
   * - Computes terrain-elevation-draped isometric screen anchors (`elevatedWorldToIso`).
   */
  sample(
    state: ReadonlyGameState,
    viewer: PlayerId,
    timeSec: number,
    options: {
      revealAll?: boolean;
      positionOf?: (entity: Readonly<Entity>) => Point;
    } = {},
  ): TargetFlashSample[] {
    if (this.lastViewer !== undefined && this.lastViewer !== viewer) {
      this.entries.length = 0;
    }
    this.lastViewer = viewer;

    const revealAll = !!options.revealAll;
    if (!revealAll && !isOccupied(state, viewer)) {
      this.entries.length = 0;
      return [];
    }
    if (!Number.isFinite(timeSec)) return [];

    const samples: TargetFlashSample[] = [];
    let writeIdx = 0;

    for (let i = 0; i < this.entries.length; i++) {
      const entry = this.entries[i];
      const elapsed = timeSec - entry.startedAt;
      if (!Number.isFinite(elapsed) || elapsed < -1e-6 || elapsed >= entry.spec.durationSeconds) {
        continue;
      }

      let world: Point;
      if (entry.entityId !== undefined) {
        const entity = state.entities.find(e => e.id === entry.entityId);
        if (!entity) continue;
        if (entity.dead && !(entry.allowCarcass && isCarcass(entity as Entity))) continue;

        const livePos = options.positionOf ? options.positionOf(entity as Readonly<Entity>) : entity.position;
        if (!Number.isFinite(livePos.x) || !Number.isFinite(livePos.y)) continue;

        if (!revealAll && !sameSide(state, viewer, entity.owner)) {
          if (!isTileVisible(state as GameState, viewer, livePos.x, livePos.y)) {
            continue;
          }
        }
        world = { x: livePos.x, y: livePos.y };
      } else if (entry.point) {
        world = entry.point;
      } else {
        continue;
      }

      this.entries[writeIdx++] = entry;

      const progress = Math.max(0, Math.min(1, elapsed / entry.spec.durationSeconds));
      const elevation = interpolatedElevationAt(state, world.x, world.y);
      const elevationLiftPx = elevation * ELEVATION_PIXELS;
      const iso = elevatedWorldToIso(state, world.x, world.y);

      let visible = true;
      let opacity = 1;
      let radiusScale = 1;
      let radiusTiles = MOVE_FLASH_BASE_RADIUS_TILES;

      if (entry.spec.style === 'double-blink') {
        visible = Math.floor(elapsed / entry.spec.periodSeconds) % 2 === 0;
        opacity = visible ? 0.95 : 0;
        radiusScale = 1 + 0.06 * (1 - progress);
        radiusTiles = MOVE_FLASH_BASE_RADIUS_TILES * radiusScale;
      } else if (entry.spec.style === 'pulse') {
        const wave = 0.5 + 0.5 * Math.cos((elapsed / entry.spec.periodSeconds) * Math.PI * 2);
        visible = true;
        opacity = Math.max(0.25, (1 - progress * 0.65) * (0.55 + 0.45 * wave));
        radiusScale = 0.94 + 0.12 * wave;
        radiusTiles = MOVE_FLASH_BASE_RADIUS_TILES * radiusScale;
      } else {
        visible = true;
        radiusScale = Math.max(0.28, 1 - 0.72 * progress);
        radiusTiles = MOVE_FLASH_BASE_RADIUS_TILES * radiusScale;
        opacity = Math.max(0.15, 1 - progress * 0.85);
      }

      samples.push({
        category: entry.spec.category,
        style: entry.spec.style,
        color: entry.spec.color,
        colorHex: entry.spec.colorHex,
        visible,
        opacity,
        radiusScale,
        radiusTiles,
        entityId: entry.entityId,
        world,
        iso,
        elevation,
        elevationLiftPx,
        progress,
      });
    }

    this.entries.length = writeIdx;
    return samples;
  }
}
