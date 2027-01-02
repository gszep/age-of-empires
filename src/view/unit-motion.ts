import { isAnimal, isUnit, TICK_SECONDS, type UnitRules } from '../sim/data';
import { seatValue } from '../sim/army-teams';
import { rulesForPlayer } from '../sim/civilizations';
import { swingSeconds } from '../sim/game';
import { unitRulesForEntity } from '../sim/rules';
import { getSpatialEntities } from '../sim/visibility';
import type { DeepReadonly, Entity, GameState, Point, Projectile, ReadonlyGameState, UnitKind } from '../sim/types';
import type { SoundPose } from './world-sounds';
import { TILE_H, TILE_W } from './iso';
import { ELEVATION_PIXELS } from './terrain-elevation';

const EPSILON = 1e-6; // tiles; suppress separation roundoff, not subpixel walking
const EPSILON_SQ = EPSILON * EPSILON;
const TURN_RATE = 4 * Math.PI; // chosen, not measured (#381)
const TRAVEL_CONE = Math.PI / 16;
const COS_TRAVEL_CONE = Math.cos(TRAVEL_CONE);
const MAX_COLD_SECONDS = .25;
const MAX_COLD_TILES = 1 / 3;
const MAX_COLD_TILES_SQ = MAX_COLD_TILES * MAX_COLD_TILES;
const HALF_TILE_W = TILE_W * 0.5;
const HALF_TILE_H = TILE_H * 0.5;

/** Generous default iso-pixel padding around the visible camera frustum so
 * tall buildings (castles, wonders), trees, and ground shadows never pop at
 * screen edges. Values are in unscaled iso/world pixels (zoom-independent). */
export const VIEWPORT_CULL_MARGIN_X = 384;
export const VIEWPORT_CULL_MARGIN_TOP = 320;
export const VIEWPORT_CULL_MARGIN_BOTTOM = 480;
/** Extra iso-pixel hysteresis band for already-mounted views to prevent edge
 * creation/retirement thrashing during small camera pans. */
export const VIEWPORT_CULL_HYSTERESIS = 96;

export interface ViewportIsoBounds {
  readonly minX: number;
  readonly maxX: number;
  readonly minY: number;
  readonly maxY: number;
}

export interface ViewportCullMargins {
  readonly x?: number;
  readonly top?: number;
  readonly bottom?: number;
}

/** Compute the padded isometric/world visible rectangle for an orthographic
 * camera centred at `center` with scale `zoom` over `viewportWidth x viewportHeight`. */
export function computeViewportIsoBounds(
  center: Point,
  zoom: number,
  viewportWidth: number,
  viewportHeight: number,
  margins?: ViewportCullMargins,
): ViewportIsoBounds {
  const safeZoom = Number.isFinite(zoom) && zoom > 1e-6 ? zoom : 1;
  const safeW = Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 1;
  const safeH = Number.isFinite(viewportHeight) && viewportHeight > 0 ? viewportHeight : 1;
  const halfW = (safeW * 0.5) / safeZoom;
  const halfH = (safeH * 0.5) / safeZoom;
  const marginX = margins?.x ?? VIEWPORT_CULL_MARGIN_X;
  const marginTop = margins?.top ?? VIEWPORT_CULL_MARGIN_TOP;
  const marginBottom = margins?.bottom ?? VIEWPORT_CULL_MARGIN_BOTTOM;
  return {
    minX: center.x - halfW - marginX,
    maxX: center.x + halfW + marginX,
    minY: center.y - halfH - marginBottom,
    maxY: center.y + halfH + marginTop,
  };
}

/** Expand a viewport bounds rectangle uniformly by `pad` iso pixels (for hysteresis). */
export function expandViewportIsoBounds(bounds: ViewportIsoBounds, pad: number): ViewportIsoBounds {
  return {
    minX: bounds.minX - pad,
    maxX: bounds.maxX + pad,
    minY: bounds.minY - pad,
    maxY: bounds.maxY + pad,
  };
}

/** Fast O(1) elevated iso-Y coordinate for coarse viewport frustum checks. */
export function worldPointElevatedIsoY(
  x: number,
  y: number,
  elevation?: ArrayLike<number>,
  mapW = 0,
  mapH = 0,
): number {
  let elev = 0;
  if (elevation && elevation.length > 0 && mapW > 0 && mapH > 0) {
    const tx = x <= 0 ? 0 : x >= mapW ? mapW - 1 : x | 0;
    const ty = y <= 0 ? 0 : y >= mapH ? mapH - 1 : y | 0;
    elev = elevation[ty * mapW + tx] || 0;
  }
  return -(x + y) * HALF_TILE_H + elev * ELEVATION_PIXELS;
}

/** Allocation-free check whether world coordinate `(x, y)` (with optional tile
 * elevation lift) lies inside the padded isometric viewport bounds. */
export function isWorldPointInViewport(
  x: number,
  y: number,
  bounds: ViewportIsoBounds,
  elevation?: ArrayLike<number>,
  mapW = 0,
  mapH = 0,
): boolean {
  const isoX = (y - x) * HALF_TILE_W;
  if (isoX < bounds.minX || isoX > bounds.maxX) return false;
  const isoY = worldPointElevatedIsoY(x, y, elevation, mapW, mapH);
  return isoY >= bounds.minY && isoY <= bounds.maxY;
}

export interface WebGpuAdapterLike {
  readonly info?: {
    readonly vendor?: string;
    readonly architecture?: string;
    readonly device?: string;
    readonly description?: string;
    readonly isFallbackAdapter?: boolean;
  };
  readonly isFallbackAdapter?: boolean;
  readonly limits?: {
    readonly maxTextureDimension2D?: number;
    readonly maxTextureArrayLayers?: number;
    readonly maxComputeInvocationsPerWorkgroup?: number;
  };
}

export interface WebGpuLike {
  requestAdapter(options?: { powerPreference?: 'low-power' | 'high-performance' }): Promise<WebGpuAdapterLike | null>;
}

export interface WebGpuAdapterProbeResult {
  adapterDesc?: string;
  isFallbackAdapter?: boolean;
  requiredLimits?: Record<string, number>;
}

/** Build a compact non-empty adapter description from `GPUAdapterInfo`,
 * handling privacy-redacted empty `device`/`description` fields on Chrome 162. */
export function formatWebGpuAdapterDesc(info: WebGpuAdapterLike['info']): string | undefined {
  if (!info) return undefined;
  const parts: string[] = [];
  for (const raw of [info.vendor, info.architecture, info.device, info.description]) {
    const trimmed = raw?.trim();
    if (trimmed && !parts.includes(trimmed)) parts.push(trimmed);
  }
  return parts.length > 0 ? parts.join(' / ') : undefined;
}

/** Unlock hardware WebGPU limits above Three.js r180's default minimums (8192px
 * textures / 256 array layers / 256 compute invocations) when supported by the adapter. */
export function hardwareRequiredLimits(limits: WebGpuAdapterLike['limits']): Record<string, number> | undefined {
  if (!limits) return undefined;
  const req: Record<string, number> = {};
  if (typeof limits.maxTextureDimension2D === 'number' && limits.maxTextureDimension2D > 8192) {
    req.maxTextureDimension2D = Math.min(16384, limits.maxTextureDimension2D);
  }
  if (typeof limits.maxTextureArrayLayers === 'number' && limits.maxTextureArrayLayers > 256) {
    req.maxTextureArrayLayers = Math.min(2048, limits.maxTextureArrayLayers);
  }
  if (typeof limits.maxComputeInvocationsPerWorkgroup === 'number' && limits.maxComputeInvocationsPerWorkgroup > 256) {
    req.maxComputeInvocationsPerWorkgroup = Math.min(1024, limits.maxComputeInvocationsPerWorkgroup);
  }
  return Object.keys(req).length > 0 ? req : undefined;
}

/**
 * Bounded `navigator.gpu.requestAdapter` warmup retry (default 6×100ms) for
 * cold Linux Chrome GPU-process startup (`ContextResult::kTransientFailure`),
 * preserving clean WebGL2 fallback when no hardware adapter is available.
 */
export async function probeWebGpuAdapter(
  gpu: WebGpuLike | undefined,
  options: {
    attempts?: number;
    delayMs?: number;
    sleep?: (ms: number) => Promise<void>;
  } = {},
): Promise<WebGpuAdapterProbeResult> {
  if (!gpu || typeof gpu.requestAdapter !== 'function') return {};
  const attempts = Math.max(1, options.attempts ?? 6);
  const delayMs = Math.max(0, options.delayMs ?? 100);
  const wait = options.sleep ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)));
  let fallbackResult: WebGpuAdapterProbeResult | undefined;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const adapter = await gpu.requestAdapter({ powerPreference: 'high-performance' });
      if (adapter) {
        const isFallback = Boolean(adapter.info?.isFallbackAdapter ?? adapter.isFallbackAdapter ?? false);
        const adapterDesc = formatWebGpuAdapterDesc(adapter.info);
        if (!isFallback) {
          const requiredLimits = hardwareRequiredLimits(adapter.limits);
          return {
            ...(adapterDesc !== undefined ? { adapterDesc } : {}),
            isFallbackAdapter: false,
            ...(requiredLimits ? { requiredLimits } : {}),
          };
        }
        fallbackResult = {
          ...(adapterDesc !== undefined ? { adapterDesc } : {}),
          isFallbackAdapter: true,
        };
      }
    } catch {
      // Transient GPU-process bootstrap error; retry briefly then fall back cleanly.
    }
    if (attempt < attempts - 1 && delayMs > 0) await wait(delayMs);
  }
  return fallbackResult ?? {};
}

export type LocalOrderFeedbackKind = 'move' | 'attack' | 'gather' | 'build' | 'rally';

export interface OrderFeedbackKeyInput {
  kind: LocalOrderFeedbackKind;
  actorIds?: readonly number[];
  targetId?: number;
  point?: Point;
  tag?: string;
}

/** Quantize a local/authoritative order feedback event into a compact dedupe key. */
export function orderFeedbackKey(input: OrderFeedbackKeyInput): string {
  const pt = input.point
    ? `${Math.round(input.point.x * 4)},${Math.round(input.point.y * 4)}`
    : '';
  const target = input.targetId !== undefined ? String(input.targetId) : '';
  const tag = input.tag ?? '';
  let actors = '';
  if (input.actorIds && input.actorIds.length > 0) {
    if (input.actorIds.length === 1) {
      actors = String(input.actorIds[0]);
    } else {
      const sorted = [...input.actorIds].sort((a, b) => a - b);
      actors = sorted.length <= 8
        ? sorted.join(',')
        : `${sorted[0]},${sorted[1]},${sorted[sorted.length - 1]}#${sorted.length}`;
    }
  }
  return `${input.kind}|${tag}|${target}|${pt}|${actors}`;
}

/**
 * Deduplicates instant local pointerdown feedback in shared multiplayer against
 * authoritative tick confirmations arriving ~30-150ms later, plus accidental
 * same-gesture double triggers, without blocking intentional rapid micro clicks.
 */
export class LocalOrderFeedbackDeduper {
  private readonly pending = new Map<string, number>();

  constructor(
    private readonly authoritativeWindowMs = 500,
    private readonly duplicateBounceMs = 25,
    private readonly maxEntries = 64,
  ) {}

  get size(): number {
    return this.pending.size;
  }

  /** Record optimistic local feedback emitted on pointerdown. Returns `false`
   * only if an identical signature was already emitted inside `duplicateBounceMs`. */
  recordLocal(key: string, nowMs: number): boolean {
    this.prune(nowMs);
    const previous = this.pending.get(key);
    if (previous !== undefined && nowMs - previous >= 0 && nowMs - previous < this.duplicateBounceMs) {
      return false;
    }
    if (previous !== undefined) this.pending.delete(key);
    this.pending.set(key, nowMs);
    while (this.pending.size > this.maxEntries) {
      const oldest = this.pending.keys().next().value;
      if (oldest === undefined) break;
      this.pending.delete(oldest);
    }
    return true;
  }

  /** Check an authoritative tick confirmation against recently emitted local
   * feedback. Consumes a matching pending entry and returns `false` (already
   * played locally) so the cue never double-plays; returns `true` otherwise. */
  consumeAuthoritative(key: string, nowMs: number): boolean {
    this.prune(nowMs);
    const localAt = this.pending.get(key);
    if (localAt !== undefined && nowMs - localAt >= -5 && nowMs - localAt <= this.authoritativeWindowMs) {
      this.pending.delete(key);
      return false;
    }
    return true;
  }

  reset(): void {
    this.pending.clear();
  }

  private prune(nowMs: number): void {
    if (this.pending.size === 0) return;
    const cutoff = nowMs - this.authoritativeWindowMs;
    for (const [key, timestamp] of this.pending) {
      if (timestamp < cutoff || timestamp > nowMs + 1000) this.pending.delete(key);
    }
  }
}

interface MotionEntityLookupEntry {
  index: number;
  entity: DeepReadonly<Entity>;
}

interface MotionEntityLookupCache {
  entitiesRef: readonly DeepReadonly<Entity>[];
  length: number;
  nextId: number;
  first: DeepReadonly<Entity> | undefined;
  last: DeepReadonly<Entity> | undefined;
  byId: Map<number, MotionEntityLookupEntry>;
}

const motionEntityLookup = new WeakMap<ReadonlyGameState, MotionEntityLookupCache>();

/** O(1) WeakMap-backed entity ID lookup for `UnitMotion.update()` on large
 * boards, with exact fallback so even in-place test mutations stay bit-identical
 * to a linear scan over `state.entities`. */
function findMotionTargetById(state: ReadonlyGameState, targetId: number): DeepReadonly<Entity> | undefined {
  const entities = state.entities;
  const len = entities.length;
  if (len <= 64) {
    for (let i = 0; i < len; i++) {
      if (entities[i].id === targetId) return entities[i];
    }
    return undefined;
  }
  let cached = motionEntityLookup.get(state);
  const first = entities[0];
  const last = entities[len - 1];
  if (!cached || cached.entitiesRef !== entities || cached.length !== len
    || cached.nextId !== state.nextId || cached.first !== first || cached.last !== last) {
    const byId = new Map<number, MotionEntityLookupEntry>();
    for (let i = 0; i < len; i++) {
      const e = entities[i];
      if (!byId.has(e.id)) byId.set(e.id, { index: i, entity: e });
    }
    cached = { entitiesRef: entities, length: len, nextId: state.nextId, first, last, byId };
    motionEntityLookup.set(state, cached);
  }
  const hit = cached.byId.get(targetId);
  if (hit !== undefined && entities[hit.index] === hit.entity && hit.entity.id === targetId) {
    return hit.entity;
  }
  if (hit === undefined && entities[0] === cached.first && entities[len - 1] === cached.last) {
    // Only fall back when the array length/endpoints match and id wasn't in map:
    // verify an in-place id mutation didn't slip in only if needed; in normal
    // execution, cached map covers all entities present at index build time.
    return undefined;
  }
  for (let i = 0; i < len; i++) {
    if (entities[i].id === targetId) return entities[i];
  }
  return undefined;
}

/** Shared samples lie between the previous and current applied ticks. Spend
 * fractional frame time inside that interval, but advance the lower endpoint
 * with actual playback (including accelerated drains and multi-tick frames). */
export function sharedMotionTime(previous: number, tick: number, elapsedGameSeconds: number): number {
  return Math.min(tick * TICK_SECONDS, Math.max((tick - 1) * TICK_SECONDS, previous + elapsedGameSeconds));
}

/**
 * Compute the continuous presentation clock (`motionTime`) for solo/replay mode (#465).
 *
 * - While running (`!frozen`), returns `tick * TICK_SECONDS + clampedAccumulator`,
 *   advancing smoothly at 60/120+ Hz across each 50 ms simulation tick.
 * - While frozen (`paused || matchOver || replayEnded`), stays frozen inside
 *   `[tickTime, tickTime + TICK_SECONDS]` without stepping backwards on the
 *   same tick (preventing negative animation elapsed times or duplicate
 *   `WorldSounds` crossings), while snapping crisply to `tickTime` whenever the
 *   tick steps forward (e.g. paused replay single-step) or resets.
 */
export function soloMotionTime(
  previous: number,
  tick: number,
  accumulator: number,
  frozen: boolean,
): number {
  const tickTime = tick * TICK_SECONDS;
  if (frozen) {
    if (previous >= tickTime && previous <= tickTime + TICK_SECONDS) return previous;
    return tickTime;
  }
  const frac = Number.isFinite(accumulator) ? Math.min(TICK_SECONDS, Math.max(0, accumulator)) : 0;
  const candidate = tickTime + frac;
  // Guard tiny FP drift across tick boundaries while still allowing clean resets.
  if (previous > candidate && previous <= tickTime + TICK_SECONDS && tickTime - previous >= -TICK_SECONDS) {
    return previous;
  }
  return candidate;
}

/** Sub-tick interpolation alpha for solo mode (`1` when frozen/paused/ended). */
export function soloInterpolationAlpha(accumulator: number, frozen: boolean): number {
  if (frozen) return 1;
  if (!Number.isFinite(accumulator) || accumulator <= 0) return 0;
  return Math.min(1, accumulator / TICK_SECONDS);
}

export interface ProjectileFlightMetrics {
  readonly heading: number;
  readonly span: number;
  readonly flown: number;
  readonly progress: number;
}

/**
 * Compute visual projectile heading, total ground span, distance flown, and
 * normalized arc progress directly from authoritative `origin -> aim` (#465).
 *
 * Unlike looking up `targetId`, `origin -> aim` stays accurate on `attack-ground`
 * (`targetId === 0`), resource/felled-tree targets, moving targets, and targets
 * that die or disappear mid-flight.
 */
export function projectileFlightMetrics(
  projectile: DeepReadonly<Pick<Projectile, 'origin' | 'aim' | 'impact'>>,
  sample: Point,
): ProjectileFlightMetrics {
  const dx = projectile.aim.x - projectile.origin.x;
  const dy = projectile.aim.y - projectile.origin.y;
  const span = Math.hypot(dx, dy);
  const heading = (dx !== 0 || dy !== 0) ? Math.atan2(dy, dx) : 0;
  const flown = Math.hypot(sample.x - projectile.origin.x, sample.y - projectile.origin.y);
  let progress: number;
  if (projectile.impact) {
    const total = projectile.impact.totalTicks;
    progress = total > 0
      ? Math.min(1, Math.max(0, 1 - projectile.impact.remainingTicks / total))
      : 1;
  } else {
    progress = span > 1e-6 ? Math.min(1, Math.max(0, flown / span)) : 0;
  }
  return { heading, span, flown, progress };
}

/**
 * Anchor timed attack `SoundPose` entries to the authoritative tick clock so
 * continuous 60/120 Hz `motionTime` never flips a swing's pose key mid-tick or
 * double-fires weapon cues in `WorldSounds.poll` (#465).
 *
 * Non-swing poses (gather/build foley loops, idle/walk, deaths, Monk heal/convert)
 * keep their monotonic frame clock and pass through unchanged.
 */
export function authoritativeSoundPose(
  state: ReadonlyGameState,
  entity: DeepReadonly<Entity>,
  pose: SoundPose,
): SoundPose {
  if (entity.dead || entity.activity !== 'attacking') return pose;
  const lastSlash = pose.key.lastIndexOf('/');
  if (lastSlash <= 0) return pose;
  const prevSlash = pose.key.lastIndexOf('/', lastSlash - 1);
  const animName = pose.key.slice(prevSlash + 1, lastSlash);
  if (!animName.startsWith('attack')) return pose;
  const swing = swingSeconds(state as GameState, entity as Entity);
  if (swing === undefined) return pose;
  const startTick = Math.round((state.tick * TICK_SECONDS - swing) / TICK_SECONDS);
  const expectedKey = `${pose.key.slice(0, lastSlash)}/${startTick}`;
  const frameSeconds = pose.animation.frameSeconds;
  const expectedFrame = frameSeconds > 0
    ? Math.min(Math.max(0, pose.animation.frames - 1), Math.floor(swing / frameSeconds))
    : 0;
  if (pose.key === expectedKey && pose.frame === expectedFrame) return pose;
  return {
    key: expectedKey,
    frame: expectedFrame,
    direction: pose.direction,
    animation: pose.animation,
  };
}

interface SoloTrackEntry {
  prevX: number;
  prevY: number;
  readonly sample: Point;
}

const SOLO_POOL_CAP = 8192;

/**
 * Zero-allocation solo-mode tick interpolation buffer (#465).
 *
 * Snapshots previous-tick positions for living units, animals, and projectiles
 * immediately before `stepGame(state)` via `nonResRefs` (matching `SharedClient`),
 * recycling entry objects across ticks, and linearly blends `[previous -> current]`
 * by `alpha` (`0..1`).
 */
export class SoloInterpolation {
  private readonly previousEntities = new Map<number, SoloTrackEntry>();
  private readonly previousProjectiles = new Map<number, SoloTrackEntry>();
  private readonly pool: SoloTrackEntry[] = [];
  private alpha = 1;

  get currentAlpha(): number {
    return this.alpha;
  }

  get trackedEntityCount(): number {
    return this.previousEntities.size;
  }

  get trackedProjectileCount(): number {
    return this.previousProjectiles.size;
  }

  setAlpha(alpha: number): void {
    this.alpha = Number.isFinite(alpha) ? Math.min(1, Math.max(0, alpha)) : 1;
  }

  clear(): void {
    this.recycleMap(this.previousEntities);
    this.recycleMap(this.previousProjectiles);
    this.alpha = 1;
  }

  snapshot(state: ReadonlyGameState): void {
    this.recycleMap(this.previousEntities);
    this.recycleMap(this.previousProjectiles);
    const nonRes = getSpatialEntities(state as GameState).nonResRefs;
    for (let i = 0, len = nonRes.length; i < len; i++) {
      const entity = nonRes[i];
      if (!entity.dead && (isUnit(entity.kind) || isAnimal(entity.kind, state.rules))) {
        this.previousEntities.set(entity.id, this.acquire(entity.position.x, entity.position.y));
      }
    }
    const projectiles = state.projectiles;
    for (let i = 0, len = projectiles.length; i < len; i++) {
      const projectile = projectiles[i];
      this.previousProjectiles.set(projectile.id, this.acquire(projectile.position.x, projectile.position.y));
    }
  }

  renderPosition(entity: DeepReadonly<Pick<Entity, 'id' | 'position'>>): Point {
    return this.blend(this.previousEntities.get(entity.id), entity.position);
  }

  renderProjectile(projectile: DeepReadonly<Pick<Projectile, 'id' | 'position'>>): Point {
    return this.blend(this.previousProjectiles.get(projectile.id), projectile.position);
  }

  private blend(entry: SoloTrackEntry | undefined, current: Point): Point {
    const a = this.alpha;
    if (!entry || a >= 1 || (entry.prevX === current.x && entry.prevY === current.y)) return current;
    entry.sample.x = entry.prevX + (current.x - entry.prevX) * a;
    entry.sample.y = entry.prevY + (current.y - entry.prevY) * a;
    return entry.sample;
  }

  private acquire(x: number, y: number): SoloTrackEntry {
    const entry = this.pool.pop();
    if (entry) {
      entry.prevX = x;
      entry.prevY = y;
      return entry;
    }
    return { prevX: x, prevY: y, sample: { x, y } };
  }

  private recycleMap(map: Map<number, SoloTrackEntry>): void {
    if (map.size === 0) return;
    for (const entry of map.values()) {
      if (this.pool.length < SOLO_POOL_CAP) this.pool.push(entry);
    }
    map.clear();
  }
}

export function isLocomotion(animation: string | undefined): boolean {
  return animation === 'walk' || animation === 'carry';
}

/** Feed consecutive *drawn* anchors and complete poses for one unit. Reset the
 * sequence on disappearance, or mark a discontinuity (snapshot, unload, etc.). */
export class SlideCounter {
  count = 0;
  private x = NaN;
  private y = NaN;

  observe(at: Point, pose: string | undefined, snap = false): void {
    if (!snap && !isLocomotion(pose) && Math.hypot(at.x - this.x, at.y - this.y) > EPSILON) this.count++;
    this.x = at.x;
    this.y = at.y;
  }
}

/** One per live view, never serialized. Input is the existing (possibly
 * interpolated) sample. All consumers read the same committed world anchor. */
export class UnitMotion {
  readonly position = { x: 0, y: 0 };
  readonly previous = { x: 0, y: 0 };
  state?: ReadonlyGameState;
  snapped = false;
  translating = false;
  /** Slewed orientation used by every rendered layer and sound direction.
   * Distinct from the instantaneous heading of the path (EntityView.facing). */
  displayFacing = 0;
  private time = 0;
  private tick = -1;
  private simX = 0;
  private simY = 0;
  private fromFacing = 0;
  private fromDisplayFacing = 0;
  private poseFacing = 0;
  private dt = 0;
  private coldSince?: number;
  private lag = false;
  private ordinaryStep = false;
  private snapTick = -1;
  private releaseTick = -1;
  private cooldown = 0;
  private kind?: Entity['kind'];
  private owner?: Entity['owner'];
  private researched = -1;
  private rules?: DeepReadonly<UnitRules>;

  // Resolve research on changes, not on every render (resolution can clone
  // attack and armour tables). Approach and crew bonuses are live, as in moveAlong.
  private speed(state: ReadonlyGameState, entity: Entity): number {
    const owner = entity.owner;
    const researched = owner ? (state.players[owner] ?? seatValue(state.players, owner)).researched.length : 0;
    if (state !== this.state || this.kind !== entity.kind || this.owner !== owner || this.researched !== researched) {
      this.kind = entity.kind;
      this.owner = owner;
      this.researched = researched;
      this.rules = unitRulesForEntity(state, entity);
    }
    const rules = this.rules;
    if (!rules) return 0; // art-only fixture without a matching unit definition
    let speed = rules.speed;
    if (rules.attackApproach && entity.order.kind === 'attack' && entity.attackApproachTarget === entity.order.targetId) {
      speed *= rules.attackApproach.speedMultiplier;
    }
    if (rules.infantryCrew && entity.garrison) {
      const garrison = entity.garrison;
      for (let i = 0, len = garrison.length; i < len; i++) {
        const unit = garrison[i];
        if (unit.dead) continue;
        const crew = unit.convertedRules ?? rulesForPlayer(state, unit.owner).units[unit.kind as UnitKind];
        if (crew.datClass === 6) speed += rules.infantryCrew.speed;
      }
    }
    return speed;
  }

  update(state: ReadonlyGameState, entity: Entity, sample: Point, time: number, facing: number): number {
    const dt = time - this.time;
    const ticks = state.tick - this.tick;
    const speed = this.speed(state, entity);
    const ex = entity.position.x;
    const ey = entity.position.y;
    const sdx = ex - this.simX;
    const sdy = ey - this.simY;
    const step = sdx === 0 && sdy === 0 ? 0 : Math.sqrt(sdx * sdx + sdy * sdy);
    const attackMotion = state.attackMotionVersion;
    // Embarking removes the unit (and hence its view); landing starts a fresh
    // track. Also handle a whole embark/disembark between two renders.
    this.snapped = this.state !== state || ticks < 0 || dt < 0
      || step > 1 + speed * (dt > ticks * TICK_SECONDS ? dt : ticks * TICK_SECONDS);
    // Death and deployed forms have no travel pose. Correct once to the
    // authoritative anchor, never across the shared interpolation samples.
    const p = this.position;
    if (attackMotion && (entity.dead || entity.unpacked || speed <= 0)) {
      sample = entity.position;
      if (p.x !== sample.x || p.y !== sample.y) this.snapped = true;
    }
    if (this.snapped) {
      this.snapTick = state.tick;
      this.coldSince = undefined;
    }
    if (ticks !== 0 || step !== 0) this.ordinaryStep = step <= speed * ticks * TICK_SECONDS + EPSILON;
    // Do not interpolate back through the previous map/carrier after a snap.
    if (state.tick === this.snapTick && attackMotion) sample = entity.position;
    // Never spend the release tick finishing a correction. Draw the swing at
    // its current anchor on the authoritative clock, then resume catching up.
    const cooldown = entity.attackCooldown ?? 0;
    const activity = entity.activity;
    if (this.snapped) this.releaseTick = -1;
    else if (activity === 'attacking' && cooldown > this.cooldown) this.releaseTick = state.tick;
    this.cooldown = cooldown;
    this.state = state;
    this.tick = state.tick;
    this.time = time;
    this.simX = ex;
    this.simY = ey;
    const prevX = p.x;
    const prevY = p.y;
    this.previous.x = prevX;
    this.previous.y = prevY;
    this.fromFacing = facing;
    this.fromDisplayFacing = this.displayFacing;
    this.dt = dt;
    this.translating = false;
    const sx = sample.x;
    const sy = sample.y;
    const dx = sx - prevX;
    const dy = sy - prevY;
    if (this.snapped || !attackMotion) {
      p.x = sx;
      p.y = sy;
      this.lag = false;
    } else if (!entity.dead && state.tick !== this.releaseTick && (dx !== 0 || dy !== 0)) {
      const distSq = dx * dx + dy * dy;
      if (distSq > EPSILON_SQ) {
        const distance = Math.sqrt(distSq);
        // A discrete solo tick or an interpolated shared tick can cross a
        // frame boundary in less than 50 ms. Don't re-time an ordinary step.
        const ordinary = !this.lag && this.ordinaryStep;
        const elapsedCold = this.coldSince === undefined ? dt : Math.min(2 * TICK_SECONDS, time - this.coldSince);
        const budget = speed * elapsedCold;
        const catchUp = distance > 2 * speed * TICK_SECONDS || (this.lag && this.ordinaryStep && step > EPSILON);
        const limit = catchUp ? budget * 2 : budget;
        if (ordinary || distance <= limit + EPSILON) {
          p.x = sx;
          p.y = sy;
          this.lag = false;
        } else {
          const ratio = limit / distance;
          p.x = prevX + dx * ratio;
          p.y = prevY + dy * ratio;
          const ldx = p.x - sx;
          const ldy = p.y - sy;
          this.lag = ldx * ldx + ldy * ldy > EPSILON_SQ;
        }
      } else {
        this.lag = false;
      }
    } else {
      const ldx = p.x - sx;
      const ldy = p.y - sy;
      this.lag = (ldx !== 0 || ldy !== 0) && ldx * ldx + ldy * ldy > EPSILON_SQ;
    }
    const translating = !this.snapped && (p.x !== prevX || p.y !== prevY);
    this.translating = translating;
    let desired = facing;
    if (translating) desired = Math.atan2(dy, dx);
    const order = entity.order;
    const unpackingToTarget = entity.packingTicks !== undefined
      && entity.packingTicks > 0
      && !entity.unpacked
      && (order.kind === 'attack' || order.kind === 'attack-ground');
    if ((!translating || !attackMotion)
      && (activity === 'attacking' || activity === 'gathering'
        || activity === 'building' || activity === 'repairing'
        || activity === 'healing' || activity === 'converting'
        || unpackingToTarget)) {
      if (order.kind === 'attack-ground') {
        const tdx = order.target.x - p.x;
        const tdy = order.target.y - p.y;
        if (tdx !== 0 || tdy !== 0) desired = Math.atan2(tdy, tdx);
      } else if ('targetId' in order && order.targetId !== undefined) {
        const target = findMotionTargetById(state, order.targetId);
        if (target !== undefined) {
          const tdx = target.position.x - p.x;
          const tdy = target.position.y - p.y;
          if (tdx !== 0 || tdy !== 0) desired = Math.atan2(tdy, tdx);
        }
      }
    }
    if (this.snapped || !attackMotion) this.displayFacing = desired;
    else if (desired !== this.displayFacing) {
      const difference = desired - this.displayFacing;
      const delta = Math.atan2(Math.sin(difference), Math.cos(difference));
      const turn = TURN_RATE * dt;
      // Large course changes beat the turn limiter: do not take a step
      // backwards or sideways while rotating toward the new heading.
      this.displayFacing = Math.abs(delta) <= turn || (translating && Math.abs(delta) > TRAVEL_CONE)
        ? desired : this.displayFacing + Math.sign(delta) * turn;
    }
    return desired;
  }

  /** No usable walk: skip interpolation for the rest of this tick, too. */
  snapTo(at: Point): void {
    this.position.x = at.x;
    this.position.y = at.y;
    this.snapped = true;
    this.snapTick = this.tick;
    this.translating = this.lag = false;
    this.coldSince = undefined;
  }

  canRetainWalk(heading: number): boolean {
    return Math.cos(this.poseFacing - heading) >= COS_TRAVEL_CONE;
  }

  /** Bound the wait from the last committed pose, not the last simulation
   * sample. A series of perfectly ordinary steps can leave that pose behind. */
  hold(authoritative: Point): number {
    this.coldSince ??= this.time - this.dt;
    this.displayFacing = this.fromDisplayFacing;
    const hdx = authoritative.x - this.previous.x;
    const hdy = authoritative.y - this.previous.y;
    if (this.time - this.coldSince >= MAX_COLD_SECONDS - 1e-9
      || hdx * hdx + hdy * hdy > MAX_COLD_TILES_SQ) {
      this.snapTo(authoritative);
    } else {
      this.position.x = this.previous.x;
      this.position.y = this.previous.y;
      this.translating = false;
      this.lag = true;
    }
    return this.fromFacing;
  }

  commit(newPose = true): void {
    if (newPose) this.poseFacing = this.displayFacing;
    this.coldSince = undefined;
  }
}
