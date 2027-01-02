/**
 * AoE2:DE building ambient particle anchors (#441): the effects a completed
 * building plays on its standing art -- the blacksmith's chimney smoke, the
 * dock's gulls -- which the DAT attaches as particle deltas of each age's
 * picture and the importer publishes as `ambientParticles`, keyed by the idle
 * art they belong to, exactly beside `damageStages`.
 *
 * Pure presentation-only helpers, mirroring damage-fx.ts: zero simulation
 * mutations, and the emitter is placed at the DAT's own sprite-pixel offset
 * from the building art's hotspot (y down), draped over the terrain
 * elevation, in the same screen conventions sprites.ts places the damage
 * flames at (`iso + offset.x, iso.y - offset.y`).
 *
 * Fog safety is stricter than the damage fire's, because the source is: the
 * reference's own definitions mark damage fire `DisplayInFog` but give
 * `smoke_chimney` and `dock_seagulls` no such flag, so ambient emitters are
 * collected only for buildings the viewer can actually see right now --
 * remembered fog ghosts keep their art but lose their smoke.
 */
import type { ParticleEffect } from './assets';
import { isOccupied, sameSide } from '../sim/army-teams';
import { isBuilding } from '../sim/data';
import type { BuildingKind, Entity, GameState, PlayerId, Point, ReadonlyGameState } from '../sim/types';
import { getSpatialEntities, isTileExplored, isTileVisible } from '../sim/visibility';
import { ELEVATION_PIXELS, elevatedWorldToIso, interpolatedElevationAt } from './world';

/** One emitter a building's standing art plays, as the importer publishes it
 *  from the DAT's standing-graphic deltas beside `damageStages`. */
export interface AmbientEmitterSpec {
  /** The reference's particle flipbook this emitter plays (`smoke_chimney`). */
  effect: string;
  /** Sprite pixels from the building art's hotspot, y down (the DAT's axis). */
  offset: readonly [number, number];
}

/** The slice of an imported entity this helper reads. `ambientParticles` is
 *  keyed by idle art name (`idle`, `idle-castle`, ...), like `damageStages`. */
export type AmbientImportedEntity = {
  readonly category?: string;
  readonly ambientParticles?: Record<string, readonly AmbientEmitterSpec[]>;
};

export interface AmbientAnchorPoint {
  /** 0-based anchor index on this building. */
  index: number;
  /** The particle flipbook this anchor plays. */
  effect: string;
  /** The source emitter spec, DAT sprite pixels from the hotspot, y down. */
  offset: readonly [number, number];
  /** The building's ground position in world tiles (its art hotspot). */
  world: Point;
  /** Terrain-elevation-draped screen position of the art hotspot (y up). */
  iso: Point;
  /** Interpolated terrain height level at `world`. */
  elevation: number;
  /** Screen vertical lift in pixels (`elevation * ELEVATION_PIXELS`). */
  elevationLiftPx: number;
  /** Screen-space placement: `iso` plus this is the emitter's position,
   *  x right and y up, so the DAT's down-y offset arrives negated. */
  screenOffset: Point;
  /** Deterministic phase offset in `[0, 1)` into the flipbook's own cycle,
   *  so neighbouring chimneys do not breathe in lockstep. */
  phase: number;
}

export interface BuildingAmbientEffect {
  entityId: number;
  kind: BuildingKind;
  owner: PlayerId | 0;
  /** The idle art key the emitters came from; matches the entity's
   *  `ambientParticles` keying and the renderer's age chain. */
  animationName: string;
  /** `manifest` when read from the entity's own `ambientParticles`;
   *  `fallback` when the pre-#441 compat table below supplied them. */
  source: 'manifest' | 'fallback';
  anchors: AmbientAnchorPoint[];
}

/**
 * The DAT's chimney smoke on the Western (root-profile) blacksmith art:
 * standing-graphic delta 5314 'Effect Blacksmith', particle `smoke_chimney`,
 * at (-84, -110) on the Feudal picture and (-84, -108) on the Castle one
 * (DAT build 185872, both verified against the owned file). This bridges
 * manifests published before `ambientParticles` existed; the regenerated
 * manifest carries every profile's own offsets -- the Inca Andean art places
 * the chimney at (-93, -130) / (-70, -145) -- and a resolved `ambientParticles`
 * always wins over this table. Anchors from here can only draw once the
 * `smoke_chimney` flipbook itself publishes, which happens in that same
 * regeneration; until then the wiring stays a graceful no-op, never a crash.
 */
export const BLACKSMITH_CHIMNEY_FALLBACK: Readonly<Record<string, readonly AmbientEmitterSpec[]>> = Object.freeze({
  idle: Object.freeze([{ effect: 'smoke_chimney', offset: Object.freeze([-84, -110] as const) }]),
  'idle-castle': Object.freeze([{ effect: 'smoke_chimney', offset: Object.freeze([-84, -108] as const) }]),
});

/** The animation-suffix names sprites.ts ages art with (`idle-castle`), not
 *  sim/data.ts's display names ('Castle Age'). */
const AGE_ART_NAMES = ['dark', 'feudal', 'castle', 'imperial'] as const;

/**
 * The idle art names to try for this building, newest first, ending at the
 * plain base -- the same walk sprites.ts's `ageChain` makes, kept local so
 * this module never has to import the renderer that will consume it.
 */
export function ambientIdleArtChain(
  state: ReadonlyGameState,
  entity: { readonly owner: PlayerId | 0 },
  base = 'idle',
): string[] {
  const age = entity.owner === 0 ? 0 : state.players[entity.owner]?.age ?? 0;
  const names: string[] = [];
  for (let index = Math.min(age, AGE_ART_NAMES.length - 1); index > 0; index--) {
    names.push(`${base}-${AGE_ART_NAMES[index]}`);
  }
  names.push(base);
  return names;
}

/** The slice of a game entity the ambient walk reads, kept narrow so the
 *  `DeepReadonly` entities of a `ReadonlyGameState` satisfy it -- the same
 *  trick damage-fx's `DamageInspectableEntity` uses. */
export type AmbientBuildingEntity = Pick<Entity, 'id' | 'kind' | 'owner' | 'position'> & {
  readonly dead?: boolean | undefined;
  readonly buildProgress?: number | undefined;
};

/** A completed, living building with a place to hang emitters from. */
function isAmbientBuilding(entity: AmbientBuildingEntity): boolean {
  return isBuilding(entity.kind)
    && !entity.dead
    && entity.buildProgress === undefined
    && Number.isFinite(entity.position?.x) && Number.isFinite(entity.position?.y);
}

function isAmbientVisibleToViewer(
  state: ReadonlyGameState,
  viewer: PlayerId,
  entity: { readonly owner: PlayerId | 0; readonly position: Readonly<Point> },
  revealAll: boolean,
): boolean {
  if (revealAll) return true;
  if (!isOccupied(state, viewer)) return false;
  if (sameSide(state, viewer, entity.owner)) return true;
  const { x, y } = entity.position;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
  return (
    isTileExplored(state as GameState, viewer, x, y)
    && isTileVisible(state as GameState, viewer, x, y)
  );
}

function ambientHash(entityId: number, salt: number): number {
  let h = ((entityId | 0) * 2654435761) ^ ((salt | 0) * 2246822519);
  h = Math.imul(h ^ (h >>> 15), 2246822519);
  h = Math.imul(h ^ (h >>> 13), 3266489917);
  return (h ^ (h >>> 16)) >>> 0;
}

interface ResolvedAmbient {
  specs: readonly AmbientEmitterSpec[];
  animationName: string;
  source: 'manifest' | 'fallback';
}

function resolveAmbient(
  state: ReadonlyGameState,
  entity: AmbientBuildingEntity,
  imported: AmbientImportedEntity | undefined,
  allowOpenFallback: boolean,
): ResolvedAmbient | undefined {
  const chain = ambientIdleArtChain(state, entity);
  if (imported) {
    const table = imported.ambientParticles;
    if (table) {
      for (const name of chain) {
        const specs = table[name];
        if (specs && specs.length) return { specs, animationName: name, source: 'manifest' };
      }
      // The regenerated manifest names this building and it has no ambient
      // emitters: that is the source's answer, not a gap to fill.
      return undefined;
    }
    // A manifest published before #441 added `ambientParticles`: bridge it
    // with the DAT's own chimney placement, and only for the building the
    // issue is about.
    if (entity.kind === 'blacksmith') {
      for (const name of chain) {
        const specs = BLACKSMITH_CHIMNEY_FALLBACK[name];
        if (specs) return { specs, animationName: name, source: 'fallback' };
      }
    }
  } else if (allowOpenFallback && entity.kind === 'blacksmith') {
    for (const name of chain) {
      const specs = BLACKSMITH_CHIMNEY_FALLBACK[name];
      if (specs) return { specs, animationName: name, source: 'fallback' };
    }
  }
  return undefined;
}

/**
 * Collects fog-safe, terrain-elevation-draped ambient particle anchors for
 * every completed living building currently visible to `viewer` that has
 * emitters on its standing art.
 *
 * `importedFor` resolves the imported manifest entity for a game building
 * (sprites.ts's `importedEntityFor`). Its own `ambientParticles` always win;
 * a resolved entity published before #441 carries none, so the blacksmith is
 * bridged by the DAT's own chimney placement. Without imported content,
 * nothing is invented unless `options.allowOpenFallback` is enabled for the
 * renderer's procedural smoke fallback. Uses `getSpatialEntities(state).nonResRefs`
 * so dense forests (22k+ trees on Black Forest) are never scanned.
 */
export function collectBuildingAmbientEffects(
  state: ReadonlyGameState,
  viewer: PlayerId,
  importedFor: (entity: AmbientBuildingEntity) => AmbientImportedEntity | undefined = () => undefined,
  options: { revealAll?: boolean; allowOpenFallback?: boolean } = {},
): BuildingAmbientEffect[] {
  const revealAll = !!options.revealAll;
  const allowOpenFallback = !!options.allowOpenFallback;
  if (!revealAll && !isOccupied(state, viewer)) return [];
  const results: BuildingAmbientEffect[] = [];
  const entities = getSpatialEntities(state).nonResRefs;
  for (let i = 0, len = entities.length; i < len; i++) {
    const entity = entities[i];
    if (!isAmbientBuilding(entity)) continue;
    if (!isAmbientVisibleToViewer(state, viewer, entity, revealAll)) continue;
    const resolved = resolveAmbient(state, entity, importedFor(entity), allowOpenFallback);
    if (!resolved) continue;
    const { x, y } = entity.position;
    const world: Point = { x, y };
    const elevation = interpolatedElevationAt(state, x, y);
    const elevationLiftPx = elevation * ELEVATION_PIXELS;
    const iso = elevatedWorldToIso(state, x, y);
    const anchors: AmbientAnchorPoint[] = [];
    for (const [index, spec] of resolved.specs.entries()) {
      const [offsetX, offsetY] = spec.offset;
      if (!spec.effect || !Number.isFinite(offsetX) || !Number.isFinite(offsetY)) continue;
      const hash = ambientHash(entity.id, index);
      anchors.push({
        index,
        effect: spec.effect,
        offset: spec.offset,
        world,
        iso,
        elevation,
        elevationLiftPx,
        screenOffset: { x: offsetX, y: -offsetY },
        phase: ((hash >>> 8) & 0xffff) / 65536,
      });
    }
    if (anchors.length) {
      results.push({
        entityId: entity.id,
        kind: entity.kind as BuildingKind,
        owner: entity.owner,
        animationName: resolved.animationName,
        source: resolved.source,
        anchors,
      });
    }
  }
  return results;
}

/**
 * The flipbook frame an ambient anchor plays at `timeSec`: the effect's own
 * cycle seconds (the reference states them; `smoke_chimney` is a 3 s loop),
 * spread across the cycle range by the anchor's deterministic phase, in the
 * same formula the damage flames use.
 */
export function ambientAnimationFrame(
  anchor: Pick<AmbientAnchorPoint, 'phase'>,
  effect: ParticleEffect,
  timeSec: number,
): number {
  const frames = Math.max(1, Math.floor(effect.atlas.framesInFile));
  const [shortest, longest] = effect.cycleSeconds;
  const cycle = Math.max(1e-3, shortest + (longest - shortest) * anchor.phase);
  const time = Number.isFinite(timeSec) ? Math.max(0, timeSec) : 0;
  return Math.floor(((time / cycle) + anchor.phase) * frames) % frames;
}
