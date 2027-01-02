import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AudioAssets } from './assets';
import { AudioPlayer } from './audio';
import {
  AudioChannelMixer,
  MIXER_CHANNELS,
  applySafeElementVolume,
  applySafeGainParam,
  clampUnitGain,
  computeEffectiveChannelGain,
  computeLinearFadeGain,
  computeStackingGainScale,
  createAudioMixerState,
  mapAudioChannelToMixer,
  toggleAudioMixerMute,
  updateAudioMixerState,
} from './audio-mixer';
import { MusicPlayer } from './music';

class StrictMediaElement {
  static instances: StrictMediaElement[] = [];
  private currentVolume = 1;
  preload = '';
  currentTime = 0;
  onended: (() => void) | null = null;
  onerror: (() => void) | null = null;
  play = vi.fn(async () => {});
  pause = vi.fn();
  load = vi.fn();
  removeAttribute = vi.fn();

  constructor(readonly src: string) {
    StrictMediaElement.instances.push(this);
  }

  get volume(): number {
    return this.currentVolume;
  }

  set volume(next: number) {
    if (!Number.isFinite(next)) {
      throw new TypeError(`HTMLMediaElement.volume must be finite, received ${String(next)}`);
    }
    if (next < 0 || next > 1) {
      throw new RangeError(`HTMLMediaElement.volume out of [0, 1] range: ${String(next)}`);
    }
    this.currentVolume = next;
  }
}

const sampleAssets: AudioAssets = {
  base: '/audio/',
  music: { playlist: ['music/MUSIC01'] },
  audio: {
    sword: { event: 'sword', files: [{ file: 'sword.wav', mediaId: 1, seconds: 1 }] },
    villager: { event: 'villager', files: [{ file: 'villager.wav', mediaId: 2, seconds: 1 }] },
    click: { event: 'click', files: [{ file: 'click.wav', mediaId: 3, seconds: 1 }] },
    birds: { event: 'birds', files: [{ file: 'birds.wav', mediaId: 4, seconds: 2 }] },
    'music/MUSIC01': { event: 'MUSIC01', files: [{ file: 'music01.wav', mediaId: 5, seconds: 180 }] },
  },
};

beforeEach(() => {
  StrictMediaElement.instances = [];
  vi.stubGlobal('Audio', StrictMediaElement);
  vi.stubGlobal('document', { hidden: false });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('audio-mixer finite [0, 1] clamping & safe WebAudio / HTMLMediaElement writers', () => {
  it('clamps NaN, +/-Infinity, negatives, -0, and >1 strictly into finite [0, 1]', () => {
    expect(clampUnitGain(Number.NaN)).toBe(0);
    expect(clampUnitGain(Number.NaN, 0.5)).toBe(0.5);
    expect(clampUnitGain(Number.NaN, Number.NaN)).toBe(0);
    expect(clampUnitGain(Number.POSITIVE_INFINITY)).toBe(0);
    expect(clampUnitGain(Number.NEGATIVE_INFINITY)).toBe(0);
    expect(clampUnitGain(undefined, 0.75)).toBe(0.75);
    expect(clampUnitGain(-0.4)).toBe(0);
    expect(Object.is(clampUnitGain(-0), 0)).toBe(true);
    expect(clampUnitGain(1.8)).toBe(1);
    expect(clampUnitGain(0.42)).toBe(0.42);
  });

  it('guards WebAudio GainNode.gain AudioParam and HTMLMediaElement.volume from non-finite inputs', () => {
    const calls: Array<[number, number]> = [];
    const gainParam = {
      value: 1,
      setValueAtTime(value: number, time: number) {
        if (!Number.isFinite(value) || value < 0 || value > 1 || !Number.isFinite(time) || time < 0) {
          throw new TypeError(`Invalid AudioParam call: value=${String(value)}, time=${String(time)}`);
        }
        calls.push([value, time]);
      },
    };

    expect(applySafeGainParam(gainParam, Number.NaN, Number.NaN)).toBe(0);
    expect(applySafeGainParam(gainParam, Number.POSITIVE_INFINITY, -3)).toBe(0);
    expect(applySafeGainParam(gainParam, -2, 1.25)).toBe(0);
    expect(applySafeGainParam(gainParam, 4.5, 2.5)).toBe(1);
    expect(applySafeGainParam(gainParam, 0.65, 3)).toBe(0.65);
    expect(gainParam.value).toBe(0.65);
    expect(calls).toEqual([
      [0, 0],
      [0, 0],
      [0, 1.25],
      [1, 2.5],
      [0.65, 3],
    ]);

    const media = new StrictMediaElement('/audio/click.wav');
    expect(applySafeElementVolume(media, Number.NaN)).toBe(0);
    expect(applySafeElementVolume(media, -1)).toBe(0);
    expect(applySafeElementVolume(media, 9)).toBe(1);
    expect(media.volume).toBe(1);
  });

  it('computes safe linear fade fractions without producing NaN on zero or infinite timestamps', () => {
    expect(computeLinearFadeGain(-Infinity, 3000)).toBe(0);
    expect(computeLinearFadeGain(Number.NaN, 3000)).toBe(0);
    expect(computeLinearFadeGain(1500, Number.NaN)).toBe(0);
    expect(computeLinearFadeGain(0, 0)).toBe(0);
    expect(computeLinearFadeGain(100, 0)).toBe(1);
    expect(computeLinearFadeGain(Infinity, Infinity)).toBe(1);
    expect(computeLinearFadeGain(750, 1500)).toBe(0.5);
  });

  it('computes finite equal-power stacking gain attenuation for concurrent voices (#464)', () => {
    expect(computeStackingGainScale(0)).toBe(1);
    expect(computeStackingGainScale(-3)).toBe(1);
    expect(computeStackingGainScale(Number.NaN)).toBe(1);
    expect(computeStackingGainScale(Number.POSITIVE_INFINITY)).toBe(1);
    expect(computeStackingGainScale(1)).toBeCloseTo(Math.SQRT1_2, 6);
    expect(computeStackingGainScale(3)).toBeCloseTo(0.5, 6);
    expect(computeStackingGainScale(8)).toBeCloseTo(1 / 3, 6);
    expect(computeStackingGainScale(1)).toBeLessThan(computeStackingGainScale(0));
    expect(computeStackingGainScale(2)).toBeLessThan(computeStackingGainScale(1));
  });

  it('sanitizes Master, SFX, UI-Cue, Ambience, and Music channels and maps playback streams cleanly', () => {
    expect(mapAudioChannelToMixer('world')).toBe('sfx');
    expect(mapAudioChannelToMixer('voice')).toBe('sfx');
    expect(mapAudioChannelToMixer('ui')).toBe('ui');
    expect(mapAudioChannelToMixer('ambient')).toBe('ambience');

    const initial = createAudioMixerState({
      master: 1.5,
      sfx: -0.25,
      ui: Number.NaN,
      ambience: 0.4,
      music: Number.POSITIVE_INFINITY,
    });
    expect(initial).toEqual({
      master: 1,
      sfx: 0,
      ui: 0,
      ambience: 0.4,
      music: 0,
      muted: false,
    });

    const patched = updateAudioMixerState(initial, { master: 0.5, sfx: 0.8, ui: 0.6 });
    expect(computeEffectiveChannelGain(patched, 'sfx')).toBeCloseTo(0.4, 6);
    expect(computeEffectiveChannelGain(patched, 'ui')).toBeCloseTo(0.3, 6);
    expect(computeEffectiveChannelGain(patched, 'ambience')).toBeCloseTo(0.2, 6);
    expect(computeEffectiveChannelGain(patched, 'music')).toBe(0);

    const muted = toggleAudioMixerMute(patched);
    for (const ch of MIXER_CHANNELS) {
      expect(computeEffectiveChannelGain(muted, ch)).toBe(0);
    }
    const unmuted = toggleAudioMixerMute(muted);
    expect(unmuted).toEqual(patched);
  });
});

describe('AudioChannelMixer instant mute/unmute & live player integration', () => {
  it('preserves prior non-zero Master, SFX, UI-Cue, Ambience, and Music levels across mute/unmute toggles', () => {
    const mixer = new AudioChannelMixer({
      master: 0.8,
      sfx: 0.75,
      ui: 0.5,
      ambience: 0.25,
      music: 0.35,
    });
    expect(mixer.effectiveGain('sfx')).toBeCloseTo(0.6, 6);
    expect(mixer.effectiveGain('ui')).toBeCloseTo(0.4, 6);
    expect(mixer.effectiveGain('ambience')).toBeCloseTo(0.2, 6);
    expect(mixer.effectiveGain('music')).toBeCloseTo(0.28, 6);

    expect(mixer.toggleMute()).toBe(true);
    expect(mixer.muted).toBe(true);
    for (const ch of MIXER_CHANNELS) {
      expect(mixer.effectiveGain(ch)).toBe(0);
    }
    // Stored channel sliders remain intact while muted.
    expect(mixer.master).toBe(0.8);
    expect(mixer.channelGain('sfx')).toBe(0.75);
    expect(mixer.channelGain('ui')).toBe(0.5);
    expect(mixer.channelGain('ambience')).toBe(0.25);
    expect(mixer.channelGain('music')).toBe(0.35);

    expect(mixer.toggleMute()).toBe(false);
    expect(mixer.muted).toBe(false);
    expect(mixer.effectiveGain('sfx')).toBeCloseTo(0.6, 6);
    expect(mixer.effectiveGain('ui')).toBeCloseTo(0.4, 6);
    expect(mixer.effectiveGain('ambience')).toBeCloseTo(0.2, 6);
    expect(mixer.effectiveGain('music')).toBeCloseTo(0.28, 6);

    // Even if Master was dragged to 0 before muting, unmuting restores the last non-zero Master.
    mixer.setMaster(0);
    mixer.setMuted(true);
    expect(mixer.effectiveGain('sfx')).toBe(0);
    mixer.setMuted(false);
    expect(mixer.master).toBe(0.8);
    expect(mixer.effectiveGain('sfx')).toBeCloseTo(0.6, 6);
  });

  it('keeps AudioPlayer and MusicPlayer resilient to NaN/Infinity volumes and updates active channels on mute toggle', () => {
    const audio = new AudioPlayer(() => sampleAssets);
    const music = new MusicPlayer(() => sampleAssets);
    audio.unlock();
    music.update(true);
    music.unlock();

    audio.setVolume(0.8);
    audio.setChannelVolume('sfx', 0.5);
    audio.setChannelVolume('ui', 0.75);
    audio.setChannelVolume('ambience', 0.5);

    audio.play('sword', 'world', 1);
    audio.play('click', 'ui', 0.5);
    audio.play('birds', 'ambient', 0.4);

    // StrictMediaElement.instances[0] is music01.wav, followed by sword, click, birds.
    const [track, sword, click, birds] = StrictMediaElement.instances;
    expect(track.volume).toBeCloseTo(0.35, 6);
    expect(sword.volume).toBeCloseTo(0.8 * 0.5 * 1, 6);
    expect(click.volume).toBeCloseTo(0.8 * 0.75 * 0.5, 6);
    expect(birds.volume).toBeCloseTo(0.8 * 0.5 * 0.4, 6);

    // Instant mute silences active SFX/UI/Ambience and Music without losing channel balances;
    // while muted, new sound requests do not allocate new Audio elements.
    expect(audio.toggleMute()).toBe(true);
    expect(music.toggleMute()).toBe(true);
    expect(sword.volume).toBe(0);
    expect(click.volume).toBe(0);
    expect(birds.volume).toBe(0);
    expect(track.volume).toBe(0);

    audio.play('villager', 'voice', 1);
    expect(StrictMediaElement.instances).toHaveLength(4);

    // Unmuting restores exact pre-mute per-channel gains on all active elements.
    expect(audio.toggleMute()).toBe(false);
    expect(music.toggleMute()).toBe(false);
    expect(sword.volume).toBeCloseTo(0.4, 6);
    expect(click.volume).toBeCloseTo(0.3, 6);
    expect(birds.volume).toBeCloseTo(0.16, 6);
    expect(track.volume).toBeCloseTo(0.35, 6);

    // Non-finite inputs never throw on strict HTMLMediaElement.volume setters.
    expect(() => audio.setVolume(Number.NaN)).not.toThrow();
    expect(() => audio.setChannelVolume('sfx', Number.POSITIVE_INFINITY)).not.toThrow();
    expect(() => music.setVolume(Number.NaN)).not.toThrow();
    expect(sword.volume).toBe(0);
    expect(track.volume).toBe(0);

    // Non-finite cue volume in play() clamps safely to 0 without throwing or spawning broken elements.
    audio.setVolume(0.7);
    audio.setChannelVolume('sfx', 0.9);
    expect(() => audio.play('villager', 'voice', Number.NaN)).not.toThrow();
    expect(StrictMediaElement.instances).toHaveLength(4);
  });
});
