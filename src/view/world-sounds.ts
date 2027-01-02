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
/**
 * Measured PCM equalization for loud ambient work loops (#464):
 * - Lumberjack wood-chopping (`events/302290931`, 0.50 s) ships in `Base.pck`
 *   at -27.8 dB RMS (-18.5 dB active), ~5-16x louder than shepherd/farmer/
 *   miner/forager/fisher loops (-42 to -52 dB RMS). Scaling to `0.22` puts a
 *   solo chop at -40.9 dB RMS (-31.6 dB active), aligned with other gather
 *   foley and comfortably below combat strikes and unit voices.
 * - Builder hammering (`events/1893274449`, 1.00 s on a 0.75 s cycle) ships
 *   at -34.2 dB RMS (-22.4 dB active). Scaling to `0.4` puts it at -42.2 dB
 *   RMS (-30.4 dB active), while quiet farm sowing (`work-farm`, `149272868`,
 *   -51.3 dB RMS) keeps `WORK_WORLD_SOUND_VOLUME`.
 */
export const LUMBERJACK_CHOP_EVENT = 302290931;
export const BUILDER_HAMMER_EVENT = 1893274449;
export const LUMBERJACK_WORLD_SOUND_VOLUME = 0.22;
export const BUILDER_WORLD_SOUND_VOLUME = 0.4;

export interface WorldCuePolicy {
  /** Minimum interval (ms) between starts of the same canonical world cue. */
  readonly cooldownMs: number;
  /** Maximum simultaneous active voices allowed for this canonical world cue. */
  readonly maxConcurrent: number;
}

/**
 * Per-event cooldown and polyphony caps for repetitive ambient gather/work
 * loops so 10+ villagers chopping, hammering, or mining together stay at a
 * natural rhythmic cadence without stacking into a loud roar or exhausting
 * the 24-voice world pool (#464).
 */
export const GATHER_WORLD_CUE_POLICIES: Readonly<Record<string, WorldCuePolicy>> = {
  'events/302290931': { cooldownMs: 220, maxConcurrent: 2 },   // lumberjack wood chop
  'events/1893274449': { cooldownMs: 240, maxConcurrent: 2 },  // builder hammering
  'events/1087753115': { cooldownMs: 180, maxConcurrent: 2 },  // gold/stone mining
  'events/4001158563': { cooldownMs: 200, maxConcurrent: 2 },  // farming hoe
  'events/364962026': { cooldownMs: 180, maxConcurrent: 2 },   // shepherd/hunter carving
  'events/1921107785': { cooldownMs: 200, maxConcurrent: 2 },  // foraging berries
  'events/1370048183': { cooldownMs: 200, maxConcurrent: 2 },  // shore fishing
  'events/149272868': { cooldownMs: 160, maxConcurrent: 2 },   // farm sowing
};

const CIV_PREFIX = /^civilizations\/[^/]+\//;

/** Strip any `civilizations/<civ>/` prefix so cross-civ instances of the same
 * world foley event share cooldown, polyphony, and stacking attenuation (#464). */
export function canonicalWorldCueKey(alias: string): string {
  return alias.replace(CIV_PREFIX, '');
}

/** Resolve the gather/work rate-limit and polyphony policy for a world cue alias. */
export function worldCuePolicy(alias: string): WorldCuePolicy | undefined {
  return GATHER_WORLD_CUE_POLICIES[canonicalWorldCueKey(alias)];
}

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
 * `1921107785`, mining `1087753115`, farming `4001158563`, fishing `1370048183`,
 * farm sowing `149272868`) ships in `Base.pck` at ~5–16x lower PCM RMS than
 * combat strikes and unit deaths, so those quiet loops play at `1`. Lumberjack
 * chopping (`302290931`, -27.8 dB RMS) and builder hammering (`1893274449`,
 * -34.2 dB RMS) ship much hotter and are equalized down to `0.22` and `0.4`
 * respectively (#464), while combat/death/idle world events play at `0.6`.
 */
export function worldSoundVolume(pose: SoundPose, event?: number): number {
  const parts = pose.key.split('/');
  const animationName = parts.at(-2) ?? '';
  const entityName = parts.at(-3) ?? '';
  if (!animationName.startsWith('work')) return DEFAULT_WORLD_SOUND_VOLUME;
  if (
    event === LUMBERJACK_CHOP_EVENT
    || entityName.includes('lumberjack')
    || animationName.includes('lumber')
    || animationName.includes('chop')
    || pose.animation.soundEvents?.some(cue => cue.event === LUMBERJACK_CHOP_EVENT)
  ) {
    return LUMBERJACK_WORLD_SOUND_VOLUME;
  }
  if (
    animationName === 'work' && (
      event === BUILDER_HAMMER_EVENT
      || entityName.includes('builder')
      || pose.animation.soundEvents?.some(cue => cue.event === BUILDER_HAMMER_EVENT)
    )
  ) {
    return BUILDER_WORLD_SOUND_VOLUME;
  }
  return WORK_WORLD_SOUND_VOLUME;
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
      for (const cue of pose.animation.soundEvents ?? []) {
        if (cue.direction !== undefined && cue.direction !== pose.direction) continue;
        const at = Math.floor((pose.frame - cue.frame) / frames) * frames + cue.frame;
        if (at < 0 || at <= from || at > pose.frame || played.has(cue.event)) continue;
        const volume = worldSoundVolume(pose, cue.event);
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
