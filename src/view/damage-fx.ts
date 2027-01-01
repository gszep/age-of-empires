/**
 * AoE2:DE Building Damage Fire/Smoke Tiers & Construction Stage Visual Helpers.
 *
 * Pure presentation-only helpers: zero simulation mutations, zero DOM `innerHTML`,
 * strict fog-of-war & co-op team visibility safety, and deterministic elevation-draped
 * anchor placement scaled by building footprint size.
 */
import { isOccupied, sameSide } from '../sim/army-teams';
import { isBuilding } from '../sim/data';
import type { BuildingKind, Entity, GameState, PlayerId, Point, ReadonlyGameState } from '../sim/types';
import { isTileExplored, isTileVisible } from '../sim/visibility';
import { TILE_H } from './iso';
import { ELEVATION_PIXELS, elevatedWorldToIso, interpolatedElevationAt } from './world';

export type BuildingDamageTier = 'none' | 'smoke' | 'fire' | 'blaze';

export type ConstructionStageName = 'foundation' | 'framing' | 'finishing';

/** Below 75% HP: visible smoke plume (`50% <= hpRatio < 75%`). */
export const DAMAGE_SMOKE_HP_RATIO = 0.75;
/** Below 50% HP: visible structural fire (`25% <= hpRatio < 50%`). */
export const DAMAGE_FIRE_HP_RATIO = 0.5;
/** Below 25% HP: heavy multi-anchor blaze (`hpRatio < 25%`). */
export const DAMAGE_BLAZE_HP_RATIO = 0.25;

export interface DamageAnchorPoint {
  /** 0-based anchor index on this building. */
  index: number;
  /** Visual emitter kind at this anchor. */
  emitter: 'smoke' | 'flame';
  /** World-tile coordinates inside the building footprint. */
  world: Point;
  /** Terrain-elevation-draped isometric screen coordinates (`worldToIso` + `elevationLiftPx`). */
  iso: Point;
  /** Interpolated terrain height level at `world`. */
  elevation: number;
  /** Screen vertical lift in pixels (`elevation * ELEVATION_PIXELS`). */
  elevationLiftPx: number;
  /** Roof/structure vertical screen offset above the draped ground point, scaled by footprint. */
  roofOffsetPx: number;
  /** Deterministic normalized loop phase in `[0, 1)` at `timeSec`. */
  phase: number;
  /** Deterministic flicker/scale multiplier in `[0.75, 1.25]`. */
  intensity: number;
}

export interface BuildingDamageEffect {
  entityId: number;
  kind: BuildingKind;
  owner: PlayerId | 0;
  tier: Exclude<BuildingDamageTier, 'none'>;
  hpRatio: number;
  footprintHalf: Point;
  anchors: DamageAnchorPoint[];
}

export interface ConstructionStageInfo {
  /** Clamped construction progress in `[0, 1]`. */
  fraction: number;
  /** Integer completion percentage in `0..100` (`100` only when `fraction >= 1`). */
  percent: number;
  /** 0 = foundation, 1 = framing, 2 = finishing. */
  stageIndex: 0 | 1 | 2;
  /** Canonical stage identifier. */
  stage: ConstructionStageName;
  /** Capitalized human-readable stage name. */
  stageLabel: 'Foundation' | 'Framing' | 'Finishing';
  /** Compact percentage readout, e.g. `'45%'`. */
  percentLabel: string;
  /** Concise HUD status label, e.g. `'Building 45% (Framing)'`. */
  hudLabel: string;
}

export type DamageInspectableEntity = Pick<
  Entity,
  'kind' | 'hp' | 'maxHp' | 'dead' | 'buildProgress'
>;

/**
 * Computes AoE2:DE building damage tier for completed living non-farm buildings:
 * - `'none'`  : `>= 75%` HP (or unit, resource, farm, unfinished foundation, dead, or invalid `maxHp`/`NaN`)
 * - `'smoke'` : `50% .. < 75%` HP
 * - `'fire'`  : `25% .. < 50%` HP
 * - `'blaze'` : `< 25%` HP
 */
export function buildingDamageTier(entity: DamageInspectableEntity): BuildingDamageTier {
  if (entity.dead) return 'none';
  if (!isBuilding(entity.kind) || entity.kind === 'farm') return 'none';
  if (entity.buildProgress !== undefined) return 'none';
  if (!Number.isFinite(entity.hp) || !Number.isFinite(entity.maxHp)) return 'none';
  if (entity.maxHp <= 0 || entity.hp <= 0) return 'none';

  const ratio = Math.max(0, Math.min(1, entity.hp / entity.maxHp));
  if (ratio >= DAMAGE_SMOKE_HP_RATIO) return 'none';
  if (ratio >= DAMAGE_FIRE_HP_RATIO) return 'smoke';
  if (ratio >= DAMAGE_BLAZE_HP_RATIO) return 'fire';
  return 'blaze';
}

/** Human-readable HUD status detail for damaged standing buildings. */
export function buildingDamageTierLabel(tier: BuildingDamageTier): string | undefined {
  switch (tier) {
    case 'smoke':
      return 'Smoking';
    case 'fire':
      return 'Burning';
    case 'blaze':
      return 'Ablaze';
    default:
      return undefined;
  }
}

/** Open-content fallback tint multiplier when no imported SLD damage sheet exists. */
export function fallbackBuildingDamageTint(tier: BuildingDamageTier, baseColor: number): number {
  if (tier === 'none') return baseColor;
  const rBase = (baseColor >> 16) & 0xff;
  const gBase = (baseColor >> 8) & 0xff;
  const bBase = baseColor & 0xff;
  // Blend toward smoky soot ('smoke'), warm ember ('fire'), or bright blaze ('blaze').
  const [targetR, targetG, targetB, mix] =
    tier === 'smoke'
      ? [0x6e, 0x6a, 0x66, 0.35]
      : tier === 'fire'
        ? [0xd9, 0x6b, 0x2b, 0.5]
        : [0xf2, 0x44, 0x1d, 0.68];
  const r = Math.round(rBase * (1 - mix) + targetR * mix);
  const g = Math.round(gBase * (1 - mix) + targetG * mix);
  const b = Math.round(bBase * (1 - mix) + targetB * mix);
  return (r << 16) | (g << 8) | b;
}

/** Canonical normalized footprint offsets `(nx, ny)` in `[-0.55, +0.55]`. */
const CANONICAL_ANCHOR_SLOTS: readonly (readonly [number, number])[] = [
  [-0.18, -0.16],
  [0.34, -0.24],
  [-0.38, 0.28],
  [0.26, 0.36],
  [0.02, -0.44],
];

function deterministicHash(entityId: number, salt: number): number {
  let h = ((entityId | 0) * 2654435761) ^ ((salt | 0) * 2246822519);
  h = Math.imul(h ^ (h >>> 15), 2246822519);
  h = Math.imul(h ^ (h >>> 13), 3266489917);
  return (h ^ (h >>> 16)) >>> 0;
}

function resolveFootprintHalf(entity: {
  readonly footprint?: Readonly<Point>;
  readonly radius: number;
}): Point {
  const fallbackHalf = Number.isFinite(entity.radius) && entity.radius > 0 ? entity.radius : 0.5;
  const hx =
    entity.footprint && Number.isFinite(entity.footprint.x) && entity.footprint.x > 0
      ? entity.footprint.x
      : fallbackHalf;
  const hy =
    entity.footprint && Number.isFinite(entity.footprint.y) && entity.footprint.y > 0
      ? entity.footprint.y
      : fallbackHalf;
  return { x: Math.max(0.25, hx), y: Math.max(0.25, hy) };
}

function anchorCountFor(tier: Exclude<BuildingDamageTier, 'none'>, spanTiles: number): number {
  if (tier === 'smoke') return spanTiles >= 4 ? 2 : 1;
  if (tier === 'fire') return spanTiles < 2 ? 1 : spanTiles >= 4 ? 3 : 2;
  return spanTiles < 2 ? 2 : spanTiles >= 4 ? 5 : 3;
}

function isDamageBuildingVisibleToViewer(
  state: ReadonlyGameState,
  viewer: PlayerId,
  entity: { readonly owner: PlayerId | 0; readonly position: Readonly<Point> },
  revealAll: boolean,
): boolean {
  if (revealAll) return true;
  if (!isOccupied(state, viewer)) return false;
  if (sameSide(state, viewer, entity.owner)) return true;
  const x = entity.position.x;
  const y = entity.position.y;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
  return (
    isTileExplored(state as GameState, viewer, x, y)
    && isTileVisible(state as GameState, viewer, x, y)
  );
}

/**
 * Collects fog-safe, deterministic, terrain-elevation-draped fire & smoke anchor
 * descriptors for all damaged completed buildings currently visible to `viewer`.
 *
 * - Strictly excludes hidden enemy buildings out of line of sight (`isTileVisible`),
 *   excludes unexplored tiles (`isTileExplored`), and shares allied co-op vision (`sameSide`).
 * - Scales anchor count, world spread, and roof height cleanly with building footprint size.
 */
export function collectBuildingDamageEffects(
  state: ReadonlyGameState,
  viewer: PlayerId,
  timeSec: number,
  options: { revealAll?: boolean } = {},
): BuildingDamageEffect[] {
  const revealAll = !!options.revealAll;
  if (!revealAll && !isOccupied(state, viewer)) return [];
  const clock = Number.isFinite(timeSec) ? Math.max(0, timeSec) : 0;
  const maxX = Math.max(0, state.width);
  const maxY = Math.max(0, state.height);
  const results: BuildingDamageEffect[] = [];

  for (const entity of state.entities) {
    const tier = buildingDamageTier(entity);
    if (tier === 'none') continue;
    if (!isDamageBuildingVisibleToViewer(state, viewer, entity, revealAll)) continue;

    const footprintHalf = resolveFootprintHalf(entity);
    const spanTiles = Math.max(footprintHalf.x, footprintHalf.y) * 2;
    const count = anchorCountFor(tier, spanTiles);
    const hpRatio = Math.max(0, Math.min(1, entity.hp / entity.maxHp));
    const permSeed = deterministicHash(entity.id, 17);
    const flipX = (permSeed & 1) === 1 ? -1 : 1;
    const flipY = (permSeed & 2) === 2 ? -1 : 1;
    const slotOffset = permSeed % CANONICAL_ANCHOR_SLOTS.length;
    const baseRoofPx = Math.min(96, Math.max(10, spanTiles * (TILE_H * 0.45)));

    const anchors: DamageAnchorPoint[] = [];
    for (let index = 0; index < count; index++) {
      const [rawNx, rawNy] =
        CANONICAL_ANCHOR_SLOTS[(slotOffset + index) % CANONICAL_ANCHOR_SLOTS.length];
      const jitterHash = deterministicHash(entity.id, 101 + index);
      const jitterX = (((jitterHash & 0xff) / 255) - 0.5) * 0.14;
      const jitterY = ((((jitterHash >>> 8) & 0xff) / 255) - 0.5) * 0.14;
      const nx = Math.max(-0.75, Math.min(0.75, rawNx * flipX + jitterX));
      const ny = Math.max(-0.75, Math.min(0.75, rawNy * flipY + jitterY));

      const unclampedX = entity.position.x + nx * footprintHalf.x;
      const unclampedY = entity.position.y + ny * footprintHalf.y;
      const world: Point = {
        x: maxX > 0 ? Math.max(0, Math.min(maxX, unclampedX)) : unclampedX,
        y: maxY > 0 ? Math.max(0, Math.min(maxY, unclampedY)) : unclampedY,
      };
      const elevation = interpolatedElevationAt(state, world.x, world.y);
      const elevationLiftPx = elevation * ELEVATION_PIXELS;
      const iso = elevatedWorldToIso(state, world.x, world.y);

      const cycleSec = 0.75 + ((jitterHash >>> 16) % 65) / 100; // 0.75s .. 1.39s
      const phaseOffset = ((jitterHash >>> 24) & 0xff) / 256;
      const rawPhase = (clock / cycleSec + phaseOffset) % 1;
      const phase = rawPhase < 0 ? rawPhase + 1 : rawPhase;

      const emitter: 'smoke' | 'flame' =
        tier === 'smoke' || (count >= 3 && index === count - 1) ? 'smoke' : 'flame';
      const tierBase = tier === 'blaze' ? 1.05 : tier === 'fire' ? 0.98 : 0.9;
      const wave = Math.sin(phase * Math.PI * 2) * 0.18;
      const intensity = Math.max(0.75, Math.min(1.25, tierBase + wave));
      const roofOffsetPx = Math.round((baseRoofPx * (0.72 + (index % 3) * 0.14)) * 100) / 100;

      anchors.push({
        index,
        emitter,
        world,
        iso,
        elevation,
        elevationLiftPx,
        roofOffsetPx,
        phase,
        intensity,
      });
    }

    results.push({
      entityId: entity.id,
      kind: entity.kind as BuildingKind,
      owner: entity.owner,
      tier,
      hpRatio,
      footprintHalf,
      anchors,
    });
  }

  return results;
}

const STAGE_NAMES: readonly [ConstructionStageName, ConstructionStageName, ConstructionStageName] = [
  'foundation',
  'framing',
  'finishing',
];

const STAGE_LABELS: readonly ['Foundation', 'Framing', 'Finishing'] = [
  'Foundation',
  'Framing',
  'Finishing',
];

/**
 * Clamps `[0, 1]` construction `buildProgress` cleanly (guarding `undefined`, `NaN`,
 * negative, and `> 1` values) into AoE2's 3-stage construction progression
 * (`foundation` -> `framing` -> `finishing`) and percentage/HUD labels.
 */
export function constructionStage(buildProgress: number | undefined): ConstructionStageInfo {
  const clamped =
    typeof buildProgress === 'number' && Number.isFinite(buildProgress)
      ? Math.max(0, Math.min(1, buildProgress))
      : 0;
  const percent = clamped >= 1 ? 100 : Math.floor(clamped * 100);
  const stageIndex: 0 | 1 | 2 = clamped < 1 / 3 ? 0 : clamped < 2 / 3 ? 1 : 2;
  const stage = STAGE_NAMES[stageIndex];
  const stageLabel = STAGE_LABELS[stageIndex];
  const percentLabel = `${percent}%`;
  const hudLabel = `Building ${percentLabel} (${stageLabel})`;
  return {
    fraction: clamped,
    percent,
    stageIndex,
    stage,
    stageLabel,
    percentLabel,
    hudLabel,
  };
}

/** Formats a localized construction status label with clamped percentage & stage. */
export function formatConstructionHudLabel(
  buildProgress: number | undefined,
  verb = 'Building',
): string {
  const info = constructionStage(buildProgress);
  return `${verb} ${info.percentLabel} (${info.stageLabel})`;
}

/** Maps construction progress safely onto an atlas's construction frames `[0, framesInFile - 1]`. */
export function constructionFrameIndex(
  buildProgress: number | undefined,
  framesInFile: number,
): number {
  const count = Number.isFinite(framesInFile) ? Math.max(1, Math.floor(framesInFile)) : 1;
  const { fraction } = constructionStage(buildProgress);
  return Math.min(count - 1, Math.floor(fraction * count));
}
