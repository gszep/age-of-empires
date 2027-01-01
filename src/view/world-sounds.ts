import type { AnimationInfo, AudioAssets } from './assets';
import { isOccupied, sameSide } from '../sim/army-teams';
import { isTileVisible } from '../sim/visibility';
import type { Entity, GameState, PlayerId, ReadonlyGameState } from '../sim/types';

export interface SoundPose {
  key: string;
  /** Unwrapped frame clock; independent of the sprite's mirrored direction. */
  frame: number;
  direction: number;
  animation: AnimationInfo;
}

export interface AudiblePoseCandidate {
  entity: Pick<Entity, 'id' | 'owner' | 'position'>;
  pose: SoundPose;
  onScreen: boolean;
}

/**
 * Fog-of-war audio privacy check for world animation sounds (chopping, mining,
 * hammering, combat swings, unit deaths).
 *
 * - Own and allied entities (`sameSide`) are audible.
 * - Enemy and Gaia (`owner === 0`) entities are audible ONLY when their tile is
 *   currently visible to `viewer` (never in unexplored or explored-but-fogged
 *   shroud).
 */
export function isEntityAudible(
  state: ReadonlyGameState,
  viewer: PlayerId,
  entity: Pick<Entity, 'owner' | 'position'>,
): boolean {
  if (!isOccupied(state, viewer)) return false;
  if (entity.owner !== 0 && sameSide(state, viewer, entity.owner)) return true;
  return isTileVisible(state as GameState, viewer, entity.position.x, entity.position.y);
}

/** Ambient terrain audio is only audible on currently visible tiles. */
export function isAmbientTileAudible(
  state: ReadonlyGameState,
  viewer: PlayerId,
  x: number,
  y: number,
): boolean {
  return isTileVisible(state as GameState, viewer, x, y);
}

/** Filter candidate entity sound poses to those both on screen and fog-audible. */
export function filterAudibleSoundPoses(
  state: ReadonlyGameState,
  viewer: PlayerId,
  candidates: Iterable<AudiblePoseCandidate>,
): Map<number, SoundPose> {
  const audible = new Map<number, SoundPose>();
  for (const candidate of candidates) {
    if (!candidate.onScreen) continue;
    if (!isEntityAudible(state, viewer, candidate.entity)) continue;
    audible.set(candidate.entity.id, candidate.pose);
  }
  return audible;
}

export const DEFAULT_WORLD_SOUND_VOLUME = 0.6;
export const WORK_WORLD_SOUND_VOLUME = 1;

const CIV_PREFIX = /^civilizations\/[^/]+\//;

/** Unit-line voice fallbacks for units whose own alias is absent from the
 * imported audio manifest (e.g. Paladin shares the Cavalier/Knight voice set). */
const UNIT_VOICE_FALLBACKS: Record<string, readonly string[]> = {
  paladin: ['cavalier', 'knight'],
};

const hasPlayableAudio = (assets: AudioAssets | undefined, alias: string): boolean =>
  Boolean(assets?.audio[alias]?.files.length);

const isReviewedUnavailable = (assets: AudioAssets | undefined, alias: string): boolean =>
  Boolean(assets?.unavailable && Object.hasOwn(assets.unavailable, alias));

/** Resolve a unit/building voice or construction alias with clean fallback,
 * while respecting reviewed `unavailable` gaps (never borrowing a default cue
 * when an entry is explicitly marked unavailable). */
export function resolveUnitSoundAlias(
  audioAssets: AudioAssets | undefined,
  variantArtKey: string,
  baseArtKey: string,
  unitKind: string,
  cue: 'select' | 'train' | 'move' | 'attack' | 'construction',
): string | undefined {
  const variantAlias = `${variantArtKey}-${cue}`;
  const baseAlias = `${baseArtKey}-${cue}`;
  if (!audioAssets) return baseAlias;
  if (isReviewedUnavailable(audioAssets, variantAlias) || isReviewedUnavailable(audioAssets, baseAlias)) {
    return undefined;
  }
  const candidates: string[] = [
    variantAlias,
    baseAlias,
    `${variantArtKey.replace(CIV_PREFIX, '')}-${cue}`,
    `${baseArtKey.replace(CIV_PREFIX, '')}-${cue}`,
    `${unitKind}-${cue}`,
  ];
  const lineFallbacks = UNIT_VOICE_FALLBACKS[unitKind];
  if (lineFallbacks) {
    const prefix = baseArtKey.match(CIV_PREFIX)?.[0] ?? '';
    for (const fallback of lineFallbacks) {
      if (prefix) candidates.push(`${prefix}${fallback}-${cue}`);
      candidates.push(`${fallback}-${cue}`);
    }
  }
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    if (isReviewedUnavailable(audioAssets, candidate)) return undefined;
    if (hasPlayableAudio(audioAssets, candidate)) return candidate;
  }
  return undefined;
}

/** Resolve a world animation sound-event alias, preferring the entity's
 * civilization-prefixed event and falling back to the unprefixed `events/<id>`
 * unless the civ-prefixed entry is a reviewed `unavailable` gap. */
export function resolveWorldSoundAlias(
  audioAssets: AudioAssets | undefined,
  poseKey: string,
  event: number,
): string | undefined {
  const prefix = poseKey.match(CIV_PREFIX)?.[0] ?? '';
  const prefixed = `${prefix}events/${event}`;
  const plain = `events/${event}`;
  if (!audioAssets) return prefixed;
  if (prefix) {
    if (isReviewedUnavailable(audioAssets, prefixed)) return undefined;
    if (hasPlayableAudio(audioAssets, prefixed)) return prefixed;
  }
  if (isReviewedUnavailable(audioAssets, plain)) return undefined;
  return hasPlayableAudio(audioAssets, plain) ? plain : undefined;
}

/** Animation `work*` foley (shepherd/hunter meat carving `364962026`, foraging
 * `1921107785`, mining `1087753115`, farming `4001158563`, farm sowing
 * `149272868`) ships in `Base.pck` at ~5–16x lower PCM RMS than combat strikes
 * and unit deaths. Play subtle work foley at full player volume (`1`) while
 * keeping combat/death/idle world events at `0.6`.
 */
export function worldSoundVolume(pose: SoundPose): number {
  const animationName = pose.key.split('/').at(-2) ?? '';
  return animationName.startsWith('work') ? WORK_WORLD_SOUND_VOLUME : DEFAULT_WORLD_SOUND_VOLUME;
}

/** Presentation-only frame crossing detector. Visibility/viewport filtering is
 * done by the caller; leaving either forgets the voice so re-entry is silent.
 * Identical event IDs firing on the same frame across multiple units are
 * coalesced to one playback (keeping the loudest pose) to prevent clipping and
 * voice-pool exhaustion.
 */
export class WorldSounds {
  private previous = new Map<number, SoundPose>();

  poll(poses: ReadonlyMap<number, SoundPose>): { id: number; event: number }[] {
    const byEvent = new Map<number, { id: number; event: number; volume: number }>();
    for (const [id, pose] of poses) {
      const previous = this.previous.get(id);
      if (!previous) continue; // resume/reveal must not replay historical sounds
      const frames = Math.max(1, pose.animation.frames);
      let from = previous.key === pose.key && previous.frame <= pose.frame ? previous.frame : -1;
      // A background tab or fast-forward never emits an unbounded backlog.
      from = Math.max(from, pose.frame - frames);
      const played = new Set<number>();
      const volume = worldSoundVolume(pose);
      for (const cue of pose.animation.soundEvents ?? []) {
        if (cue.direction !== undefined && cue.direction !== pose.direction) continue;
        const at = Math.floor((pose.frame - cue.frame) / frames) * frames + cue.frame;
        if (at < 0 || at <= from || at > pose.frame || played.has(cue.event)) continue;
        const existing = byEvent.get(cue.event);
        if (!existing || volume > existing.volume) {
          byEvent.set(cue.event, { id, event: cue.event, volume });
        }
        played.add(cue.event);
      }
    }
    this.previous = new Map(poses);
    return [...byEvent.values()].map(({ id, event }) => ({ id, event }));
  }
}
