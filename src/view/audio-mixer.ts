/**
 * Presentation-only audio channel mixer & finite [0, 1] gain sanitizer.
 *
 * Browsers throw a `TypeError` whenever a non-finite number (`NaN`, `Infinity`,
 * `-Infinity`) or out-of-range value (`< 0` or `> 1` on `HTMLMediaElement.volume`)
 * reaches media playback or WebAudio `AudioParam`. Standard `Math.max(0, Math.min(1, x))`
 * lets `NaN` pass straight through. Every helper here guarantees a finite `[0, 1]`
 * scalar and preserves pre-mute channel balances across instant mute/unmute toggles.
 */

export type MixerChannel = 'sfx' | 'ui' | 'ambience' | 'music';
export type PlaybackAudioChannel = 'ui' | 'voice' | 'world' | 'ambient';

export const MIXER_CHANNELS: readonly MixerChannel[] = ['sfx', 'ui', 'ambience', 'music'];

export interface AudioMixerState {
  readonly master: number;
  readonly sfx: number;
  readonly ui: number;
  readonly ambience: number;
  readonly music: number;
  readonly muted: boolean;
}

export type AudioMixerPatch = Partial<AudioMixerState>;

export interface GainParamLike {
  value: number;
  setValueAtTime?(value: number, startTime: number): unknown;
}

/**
 * Clamps any candidate gain strictly into finite `[0, 1]`, normalizing `-0` to `0`
 * and replacing `NaN`, `Infinity`, `-Infinity`, or non-numeric inputs with a
 * finite `[0, 1]` fallback (default `0`).
 */
export function clampUnitGain(value: unknown, fallback = 0): number {
  const safeFallback = typeof fallback === 'number' && Number.isFinite(fallback)
    ? (fallback <= 0 ? 0 : fallback >= 1 ? 1 : fallback)
    : 0;
  if (typeof value !== 'number' || !Number.isFinite(value)) return safeFallback;
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

/**
 * Safely computes a `[0, 1]` linear fade progress fraction without producing `NaN`
 * on zero, negative, or infinite timestamps/durations.
 */
export function computeLinearFadeGain(elapsedMs: number, durationMs: number): number {
  if (typeof elapsedMs !== 'number' || Number.isNaN(elapsedMs)) return 0;
  if (typeof durationMs !== 'number' || Number.isNaN(durationMs)) return 0;
  if (elapsedMs === -Infinity || elapsedMs <= 0) return 0;
  if (!Number.isFinite(durationMs) || durationMs <= 0) return 1;
  if (elapsedMs === Infinity) return 1;
  return clampUnitGain(elapsedMs / durationMs, 0);
}

/**
 * Equal-power gain scale (`1 / sqrt(activeCount + 1)`) for concurrent voices
 * sharing the same world cue so simultaneous lumberjacks, builders, or archer
 * volleys stay balanced without stacking linearly into a loud roar (#464).
 * Returns `1` for a solo voice (`activeCount <= 0`) and stays strictly in `[0, 1]`.
 */
export function computeStackingGainScale(activeCount: number): number {
  if (typeof activeCount !== 'number' || !Number.isFinite(activeCount) || activeCount <= 0) return 1;
  return clampUnitGain(1 / Math.sqrt(activeCount + 1), 1);
}

/**
 * Assigns a strictly finite `[0, 1]` volume to an `HTMLMediaElement`-like target.
 */
export function applySafeElementVolume(target: { volume: number }, gain: unknown): number {
  const safe = clampUnitGain(gain, 0);
  target.volume = safe;
  return safe;
}

/**
 * Assigns a strictly finite `[0, 1]` gain to a WebAudio `GainNode.gain` (`AudioParam`)
 * without ever passing `NaN`, `Infinity`, or negative numbers.
 */
export function applySafeGainParam(param: GainParamLike, gain: unknown, time = 0): number {
  const safe = clampUnitGain(gain, 0);
  const safeTime = typeof time === 'number' && Number.isFinite(time) && time >= 0 ? time : 0;
  if (typeof param.setValueAtTime === 'function') {
    param.setValueAtTime(safe, safeTime);
  }
  param.value = safe;
  return safe;
}

/**
 * Maps `AudioPlayer` playback streams onto AoE2:DE mixer channels:
 * - `'world'` & `'voice'` -> `'sfx'`
 * - `'ui'` -> `'ui'` (UI cues)
 * - `'ambient'` -> `'ambience'`
 */
export function mapAudioChannelToMixer(channel: PlaybackAudioChannel): 'sfx' | 'ui' | 'ambience' {
  if (channel === 'ui') return 'ui';
  if (channel === 'ambient') return 'ambience';
  return 'sfx';
}

function resolvePatchedGain(candidate: unknown, fallback: number): number {
  return candidate === undefined ? clampUnitGain(fallback, 0) : clampUnitGain(candidate, 0);
}

export function createAudioMixerState(initial: AudioMixerPatch = {}): AudioMixerState {
  return {
    master: resolvePatchedGain(initial.master, 1),
    sfx: resolvePatchedGain(initial.sfx, 1),
    ui: resolvePatchedGain(initial.ui, 1),
    ambience: resolvePatchedGain(initial.ambience, 1),
    music: resolvePatchedGain(initial.music, 1),
    muted: Boolean(initial.muted),
  };
}

export function updateAudioMixerState(state: AudioMixerState, patch: AudioMixerPatch): AudioMixerState {
  return {
    master: resolvePatchedGain(patch.master, state.master),
    sfx: resolvePatchedGain(patch.sfx, state.sfx),
    ui: resolvePatchedGain(patch.ui, state.ui),
    ambience: resolvePatchedGain(patch.ambience, state.ambience),
    music: resolvePatchedGain(patch.music, state.music),
    muted: patch.muted === undefined ? Boolean(state.muted) : Boolean(patch.muted),
  };
}

/**
 * Pure mute toggle that flips `muted` while preserving all stored Master, SFX,
 * UI-Cue, Ambience, and Music levels.
 */
export function toggleAudioMixerMute(state: AudioMixerState): AudioMixerState {
  return {
    ...updateAudioMixerState(state, {}),
    muted: !state.muted,
  };
}

/**
 * Computes effective linear gain (`muted ? 0 : master * channel`) clamped to finite `[0, 1]`.
 */
export function computeEffectiveChannelGain(state: AudioMixerState, channel: MixerChannel): number {
  if (state.muted) return 0;
  return clampUnitGain(clampUnitGain(state.master, 0) * clampUnitGain(state[channel], 0), 0);
}

export class AudioChannelMixer {
  private levels: AudioMixerState;
  private lastNonZeroMaster: number;

  constructor(initial: AudioMixerPatch = {}) {
    this.levels = createAudioMixerState(initial);
    this.lastNonZeroMaster = this.levels.master > 0 ? this.levels.master : 1;
  }

  get state(): AudioMixerState {
    return this.levels;
  }

  get master(): number {
    return this.levels.master;
  }

  get muted(): boolean {
    return this.levels.muted;
  }

  channelGain(channel: MixerChannel): number {
    return this.levels[channel];
  }

  setMaster(gain: number): number {
    const master = clampUnitGain(gain, 0);
    if (master > 0) this.lastNonZeroMaster = master;
    this.levels = { ...this.levels, master };
    return master;
  }

  setChannel(channel: MixerChannel, gain: number): number {
    const clamped = clampUnitGain(gain, 0);
    this.levels = { ...this.levels, [channel]: clamped };
    return clamped;
  }

  setLevels(patch: AudioMixerPatch): AudioMixerState {
    const next = updateAudioMixerState(this.levels, patch);
    if (next.master > 0) this.lastNonZeroMaster = next.master;
    if (this.levels.muted && patch.muted === false && next.master === 0) {
      this.levels = { ...next, master: this.lastNonZeroMaster };
    } else {
      this.levels = next;
    }
    return this.levels;
  }

  setMuted(muted: boolean): boolean {
    const nextMuted = Boolean(muted);
    const restoreMaster = this.levels.muted && !nextMuted && this.levels.master === 0
      ? this.lastNonZeroMaster
      : this.levels.master;
    this.levels = { ...this.levels, master: restoreMaster, muted: nextMuted };
    return this.levels.muted;
  }

  toggleMute(): boolean {
    return this.setMuted(!this.levels.muted);
  }

  effectiveGain(channel: MixerChannel): number {
    return computeEffectiveChannelGain(this.levels, channel);
  }

  effectivePlaybackGain(channel: PlaybackAudioChannel): number {
    return this.effectiveGain(mapAudioChannelToMixer(channel));
  }

  effectiveElementVolume(channel: PlaybackAudioChannel, cueVolume = 1, fadeFraction = 1): number {
    const channelGain = this.effectivePlaybackGain(channel);
    if (channelGain === 0) return 0;
    return clampUnitGain(channelGain * clampUnitGain(cueVolume, 0) * clampUnitGain(fadeFraction, 0), 0);
  }
}
