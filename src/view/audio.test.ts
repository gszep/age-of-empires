import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AudioPlayer, DEFAULT_WORLD_CUE_COOLDOWN_MS, type AudioPlayRecord } from './audio';
import type { AudioAssets, AudioLayer } from './assets';
import {
  BUILDER_HAMMER_EVENT,
  BUILDER_WORLD_SOUND_VOLUME,
  DEFAULT_WORLD_SOUND_VOLUME,
  GATHER_WORLD_CUE_POLICIES,
  LUMBERJACK_CHOP_EVENT,
  LUMBERJACK_WORLD_SOUND_VOLUME,
} from './world-sounds';

class FakeAudio {
  static instances: FakeAudio[] = [];
  volume = 1;
  onended: (() => void) | null = null;
  onerror: (() => void) | null = null;
  play = vi.fn(async () => {});
  pause = vi.fn();
  load = vi.fn();
  removeAttribute = vi.fn();
  constructor(readonly src: string) { FakeAudio.instances.push(this); }
}
const assets: AudioAssets = { base: '/audio/', audio: {
  cue: { event: 'test', files: [{ file: 'one.wav', mediaId: 1, seconds: 1 }, { file: 'two.wav', mediaId: 2, seconds: 1 }] },
  other: { event: 'other', files: [{ file: 'three.wav', mediaId: 3, seconds: 1 }] },
} };

beforeEach(() => {
  FakeAudio.instances = [];
  vi.stubGlobal('Audio', FakeAudio);
  vi.stubGlobal('document', { hidden: false });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

const layer = (file: number, extra: Partial<AudioLayer> = {}): AudioLayer => ({ actionId: file + 1, fileIndices: [file],
  delaySeconds: 0, delayRange: [0, 0], fadeSeconds: 0, fadeRange: [0, 0], probability: 100, probabilityRange: [0, 0], curve: 4, ...extra });
const layered = (layers: AudioLayer[]): AudioAssets => ({ ...assets, audio: { ...assets.audio,
  layered: { event: 'layered', files: assets.audio.cue.files, layers } } });

describe('bounded browser sound player', () => {
  it('leaves reviewed Persian gaps silent without borrowing the default cart cue', () => {
    const alias = 'civilizations/persians/trade-cart-select';
    const player = new AudioPlayer(() => ({ ...assets,
      audio: { ...assets.audio, 'trade-cart-select': assets.audio.cue },
      unavailable: { [alias]: { event: 'TCART select', eventId: 3167914911, switch: 'Persians',
        reason: 'event-absent-from-owned-banks', issue: 271 } },
    }));
    player.unlock(); player.play(alias, 'voice');
    expect(FakeAudio.instances).toHaveLength(0);
    player.play('trade-cart-select', 'voice');
    expect(FakeAudio.instances.map(e => e.src)).toEqual(['/audio/one.wav']);
  });

  it('plays each action layer at its owned delay rather than choosing between layers', async () => {
    vi.useFakeTimers();
    const player = new AudioPlayer(() => layered([layer(0), layer(1, { delaySeconds: 0.5 })]));
    player.unlock(); player.play('layered', 'voice');
    const [horn, voice] = FakeAudio.instances;
    expect(horn.play).toHaveBeenCalledOnce(); expect(voice.play).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(499); expect(voice.play).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1); expect(voice.play).toHaveBeenCalledOnce();
    expect(horn.pause).not.toHaveBeenCalled();
    player.stop(); expect(vi.getTimerCount()).toBe(0);
  });

  it('cancels pending layers when a newer acknowledgement or reset supersedes them', async () => {
    vi.useFakeTimers();
    const player = new AudioPlayer(() => layered([layer(0), layer(1, { delaySeconds: 0.5 })]));
    player.unlock(); player.play('layered', 'voice');
    const delayed = FakeAudio.instances[1];
    player.play('other', 'voice');
    await vi.advanceTimersByTimeAsync(1000); expect(delayed.play).not.toHaveBeenCalled();
    expect(delayed.removeAttribute).toHaveBeenCalledWith('src');
    player.reset(); expect(vi.getTimerCount()).toBe(0);
  });

  it('ramps an owned linear fade and applies volume changes without jumping to full gain', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => Number(setTimeout(() => callback(performance.now()), 16)));
    vi.stubGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id));
    const player = new AudioPlayer(() => layered([layer(0, { fadeSeconds: 3 })]));
    player.unlock(); player.play('layered', 'ambient', 0.6);
    await Promise.resolve(); expect(FakeAudio.instances[0].volume).toBe(0);
    await vi.advanceTimersByTimeAsync(1500);
    expect(FakeAudio.instances[0].volume).toBeCloseTo(0.3, 2);
    player.setVolume(0.5); expect(FakeAudio.instances[0].volume).toBeCloseTo(0.15, 2);
    await vi.advanceTimersByTimeAsync(1600); expect(FakeAudio.instances[0].volume).toBe(0.3);
    player.stop(); expect(vi.getTimerCount()).toBe(0);
  });

  it('honours action probability without touching the simulation random stream', () => {
    const simulation = { seed: 123, matchSeed: 42 };
    const before = { ...simulation };
    const player = new AudioPlayer(() => layered([layer(0, { probability: 0 }), layer(1)]), () => simulation.matchSeed);
    player.unlock(); player.play('layered');
    expect(FakeAudio.instances.map(e => e.src)).toEqual(['/audio/two.wav']);
    expect(simulation).toEqual(before);
  });
  it('applies sound volume to playing cues and avoids loading new cues while muted', () => {
    const player = new AudioPlayer(() => assets); player.unlock(); player.play('cue', 'world', 0.6);
    player.setVolume(0.5); expect(FakeAudio.instances[0].volume).toBe(0.3);
    player.setVolume(0); expect(FakeAudio.instances[0].volume).toBe(0);
    player.play('other', 'voice'); expect(FakeAudio.instances).toHaveLength(1);
    player.setVolume(1); expect(FakeAudio.instances[0].volume).toBe(0.6);
  });
  it('waits for a gesture, cancels the previous voice and releases completed media', () => {
    const player = new AudioPlayer(() => assets);
    player.play('cue', 'voice');
    expect(FakeAudio.instances).toHaveLength(0);
    player.unlock(); player.play('cue', 'voice'); player.play('cue', 'voice');
    const [first, second] = FakeAudio.instances;
    expect(first.pause).toHaveBeenCalledOnce();
    expect(second.src).toBe('/audio/two.wav');
    second.onended!();
    expect(second.removeAttribute).toHaveBeenCalledWith('src');
    expect(second.load).toHaveBeenCalledOnce();
  });

  it('caps combat voices and resets all old playback without requiring another gesture', () => {
    const player = new AudioPlayer(() => assets, () => 0, { worldCooldownMs: 0 }); player.unlock();
    for (let i = 0; i < 100; i++) player.play('cue', 'world');
    expect(FakeAudio.instances).toHaveLength(24);
    player.reset();
    expect(FakeAudio.instances.every(e => e.pause.mock.calls.length === 1)).toBe(true);
    player.play('cue');
    expect(FakeAudio.instances.at(-1)!.src).toBe('/audio/one.wav');
  });

  it('coalesces simultaneous identical world cues within cooldown while letting distinct cues and later volleys play (#455)', () => {
    let clock = 1000;
    const player = new AudioPlayer(() => assets, () => 0, { now: () => clock });
    player.unlock();
    expect(DEFAULT_WORLD_CUE_COOLDOWN_MS).toBeGreaterThanOrEqual(35);

    // 20 archers firing identical bow-twang within 20ms coalesce to 1 playback.
    for (let i = 0; i < 20; i++) {
      player.play('cue', 'world', 0.6);
      clock += 1;
    }
    expect(FakeAudio.instances).toHaveLength(1);

    // A distinct world cue plays immediately without waiting on the first alias's cooldown.
    player.play('other', 'world', 0.6);
    expect(FakeAudio.instances).toHaveLength(2);

    // Once the cooldown window elapses, the next volley plays cleanly.
    clock = 1000 + DEFAULT_WORLD_CUE_COOLDOWN_MS;
    player.play('cue', 'world', 0.6);
    expect(FakeAudio.instances).toHaveLength(3);

    // Non-world channels (ui/voice) are never rate-limited by worldCooldownMs.
    player.play('cue', 'ui');
    player.play('cue', 'ui');
    expect(FakeAudio.instances).toHaveLength(5);
  });

  it('keeps one ambient source and stops it when the camera leaves visible terrain', () => {
    const player = new AudioPlayer(() => assets); player.unlock();
    player.ambient('cue', 0); player.ambient('cue', 30);
    expect(FakeAudio.instances).toHaveLength(1);
    player.ambient('other', 31);
    expect(FakeAudio.instances[0].pause).toHaveBeenCalledOnce();
    player.ambient(undefined, 32);
    expect(FakeAudio.instances[1].pause).toHaveBeenCalledOnce();
    player.play('absent');
    expect(FakeAudio.instances).toHaveLength(2);
  });

  it('caps polyphony, rate-limits, and applies stacking attenuation when 10 lumberjacks chop together while preserving solo clarity (#464)', () => {
    const chopAlias = `events/${LUMBERJACK_CHOP_EVENT}`;
    const incaChopAlias = `civilizations/incas/events/${LUMBERJACK_CHOP_EVENT}`;
    const hammerAlias = `events/${BUILDER_HAMMER_EVENT}`;
    const swordAlias = 'events/542552093';
    const workAssets: AudioAssets = {
      base: '/audio/',
      audio: {
        [chopAlias]: { event: 'chop', files: [{ file: 'chop-0.wav', mediaId: 10, seconds: 0.5 }, { file: 'chop-1.wav', mediaId: 11, seconds: 0.5 }] },
        [incaChopAlias]: { event: 'inca-chop', files: [{ file: 'chop-0.wav', mediaId: 10, seconds: 0.5 }] },
        [hammerAlias]: { event: 'hammer', files: [{ file: 'hammer.wav', mediaId: 12, seconds: 1.0 }] },
        [swordAlias]: { event: 'sword', files: [{ file: 'sword.wav', mediaId: 13, seconds: 0.9 }] },
      },
    };
    const chopPolicy = GATHER_WORLD_CUE_POLICIES[chopAlias];
    let clock = 1000;
    const player = new AudioPlayer(() => workAssets, () => 0, { now: () => clock });
    player.unlock();

    // Solo lumberjack plays cleanly at full equalized gain.
    player.play(chopAlias, 'world', LUMBERJACK_WORLD_SOUND_VOLUME);
    expect(FakeAudio.instances).toHaveLength(1);
    expect(FakeAudio.instances[0].volume).toBeCloseTo(LUMBERJACK_WORLD_SOUND_VOLUME, 6);

    // Within chop cooldown (220ms), even a cross-civ lumberjack is coalesced.
    clock += chopPolicy.cooldownMs - 20;
    player.play(incaChopAlias, 'world', LUMBERJACK_WORLD_SOUND_VOLUME);
    expect(FakeAudio.instances).toHaveLength(1);

    // Once cooldown elapses while the first chop is still ringing, a second chop plays
    // with equal-power stacking attenuation (1 / sqrt(2)).
    clock += 20;
    player.play(incaChopAlias, 'world', LUMBERJACK_WORLD_SOUND_VOLUME);
    expect(FakeAudio.instances).toHaveLength(2);
    expect(FakeAudio.instances[1].volume).toBeCloseTo(LUMBERJACK_WORLD_SOUND_VOLUME * Math.SQRT1_2, 6);

    // 8 more lumberjacks chopping staggered past cooldown stay capped at maxConcurrent=2
    // while both prior chops are still active.
    for (let i = 0; i < 8; i++) {
      clock += chopPolicy.cooldownMs + 50;
      player.play(chopAlias, 'world', LUMBERJACK_WORLD_SOUND_VOLUME);
    }
    expect(FakeAudio.instances).toHaveLength(chopPolicy.maxConcurrent);

    // Distinct world SFX (builder hammering, combat melee) are NOT blocked by active chops!
    player.play(hammerAlias, 'world', BUILDER_WORLD_SOUND_VOLUME);
    player.play(swordAlias, 'world', DEFAULT_WORLD_SOUND_VOLUME);
    expect(FakeAudio.instances).toHaveLength(4);
    expect(FakeAudio.instances[2].volume).toBeCloseTo(BUILDER_WORLD_SOUND_VOLUME, 6);
    expect(FakeAudio.instances[3].volume).toBeCloseTo(DEFAULT_WORLD_SOUND_VOLUME, 6);
    expect(FakeAudio.instances[0].volume).toBeLessThan(FakeAudio.instances[3].volume);

    // Once both active chops finish (onended), a focused solo lumberjack plays at full equalized gain again.
    FakeAudio.instances[0].onended?.();
    FakeAudio.instances[1].onended?.();
    clock += chopPolicy.cooldownMs;
    player.play(chopAlias, 'world', LUMBERJACK_WORLD_SOUND_VOLUME);
    expect(FakeAudio.instances).toHaveLength(5);
    expect(FakeAudio.instances[4].volume).toBeCloseTo(LUMBERJACK_WORLD_SOUND_VOLUME, 6);
  });
});

describe('Web Audio AudioBuffer cache & mixer integration (#455)', () => {
  class FakeGainNode {
    gain = {
      value: 1,
      setValueAtTime: vi.fn((value: number) => { this.gain.value = value; }),
    };
    connect = vi.fn();
    disconnect = vi.fn();
  }

  class FakeBufferSource {
    buffer: AudioBuffer | null = null;
    onended: (() => void) | null = null;
    connect = vi.fn();
    disconnect = vi.fn();
    start = vi.fn();
    stop = vi.fn();
    constructor(readonly context: FakeAudioContext) {}
  }

  class FakeAudioContext {
    static instances: FakeAudioContext[] = [];
    state: AudioContextState = 'suspended';
    currentTime = 1.25;
    destination = {} as AudioDestinationNode;
    sources: FakeBufferSource[] = [];
    gains: FakeGainNode[] = [];
    resume = vi.fn(async () => { this.state = 'running'; });
    decodeAudioData = vi.fn(async (buf: ArrayBuffer) => ({ duration: 0.4, byteLength: buf.byteLength }) as unknown as AudioBuffer);
    createBufferSource = vi.fn(() => {
      const s = new FakeBufferSource(this);
      this.sources.push(s);
      return s as unknown as AudioBufferSourceNode;
    });
    createGain = vi.fn(() => {
      const g = new FakeGainNode();
      this.gains.push(g);
      return g as unknown as GainNode;
    });
    constructor() { FakeAudioContext.instances.push(this); }
  }

  beforeEach(() => {
    FakeAudioContext.instances = [];
    vi.stubGlobal('AudioContext', FakeAudioContext);
  });

  it('fetches and decodes each SFX URL once, reuses cached AudioBuffers with zero HTMLAudioElements, and deduplicates concurrent loads', async () => {
    const fetchMock = vi.fn(async (url: string) => ({
      ok: true,
      arrayBuffer: async () => new TextEncoder().encode(url).buffer,
    }));
    vi.stubGlobal('fetch', fetchMock);

    let clock = 100;
    const records: AudioPlayRecord[] = [];
    const player = new AudioPlayer(() => assets, () => 0, {
      worldCooldownMs: 0,
      now: () => clock,
      onPlay: r => records.push(r),
    });

    // Context is created lazily on unlock and resumed.
    expect(FakeAudioContext.instances).toHaveLength(0);
    player.unlock();
    expect(FakeAudioContext.instances).toHaveLength(1);
    const ctx = FakeAudioContext.instances[0];
    expect(ctx.resume).toHaveBeenCalledOnce();

    // Two concurrent cold plays of the exact same URL share a single fetch + decode.
    player.play('other', 'world', 0.8);
    player.play('other', 'world', 0.8);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(ctx.sources).toHaveLength(2));
    expect(ctx.decodeAudioData).toHaveBeenCalledTimes(1);
    expect(FakeAudio.instances).toHaveLength(0);
    expect(player.cachedBufferCount).toBe(1);

    // End both sources so voice slots return, then fire 30 more shots -> 0 extra fetches/decodes!
    for (const s of [...ctx.sources]) s.onended?.();
    for (let i = 0; i < 30; i++) {
      clock += 50;
      player.play('other', 'world', 0.8);
      ctx.sources.at(-1)!.onended?.();
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(ctx.decodeAudioData).toHaveBeenCalledTimes(1);
    expect(ctx.sources).toHaveLength(32);
    expect(FakeAudio.instances).toHaveLength(0);
    expect(records.every(r => r.playing && r.started !== undefined)).toBe(true);
  });

  it('applies channel mixer gains, mute/unmute, linear fades, voice cutoff, and failed-fetch cleanup on Web Audio voices', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => Number(setTimeout(() => cb(performance.now()), 16)));
    vi.stubGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id));
    const fetchMock = vi.fn(async (url: string) => ({
      ok: !url.includes('broken'),
      arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer,
    }));
    vi.stubGlobal('fetch', fetchMock);

    const player = new AudioPlayer(() => ({
      ...layered([layer(0, { fadeSeconds: 2 }), layer(1, { delaySeconds: 0.5 })]),
      audio: {
        ...layered([layer(0, { fadeSeconds: 2 }), layer(1, { delaySeconds: 0.5 })]).audio,
        broken: { event: 'broken', files: [{ file: 'broken.wav', mediaId: 9, seconds: 1 }] },
      },
    }), () => 0, { worldCooldownMs: 0 });
    player.unlock();
    const ctx = FakeAudioContext.instances[0];

    const flushMicrotasks = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };

    // Linear fade starts at 0 and tracks live volume + mute toggles cleanly.
    player.play('layered', 'ambient', 0.8);
    await flushMicrotasks();
    expect(ctx.sources).toHaveLength(1);
    expect(ctx.gains[0].gain.value).toBe(0);

    await vi.advanceTimersByTimeAsync(1000);
    await flushMicrotasks();
    expect(ctx.gains[0].gain.value).toBeCloseTo(0.4, 2);

    // Delayed second layer started at 500ms; mute silences both live GainNodes immediately.
    expect(ctx.sources).toHaveLength(2);
    player.toggleMute();
    expect(ctx.gains[0].gain.value).toBe(0);
    expect(ctx.gains[1].gain.value).toBe(0);

    // Unmute restores faded gain without jumping to 1.
    player.toggleMute();
    expect(ctx.gains[0].gain.value).toBeCloseTo(0.4, 2);
    expect(ctx.gains[1].gain.value).toBeCloseTo(0.8, 2);

    // Voice cutoff cancels previous WebAudio voice cleanly.
    player.play('cue', 'voice');
    await flushMicrotasks();
    const firstVoice = ctx.sources.at(-1)!;
    player.play('other', 'voice');
    expect(firstVoice.stop).toHaveBeenCalledOnce();
    expect(firstVoice.disconnect).toHaveBeenCalledOnce();

    // Failed fetch releases voice slot cleanly without leaking active count.
    const activeBeforeBroken = (player as unknown as { active: Map<unknown, unknown> }).active.size;
    player.play('broken', 'ui');
    await flushMicrotasks();
    expect((player as unknown as { active: Map<unknown, unknown> }).active.size).toBe(activeBeforeBroken);

    player.reset();
    expect((player as unknown as { active: Map<unknown, unknown> }).active.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('evicts oldest cached AudioBuffers under LRU cap without dropping active playback', async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      arrayBuffer: async () => new Uint8Array([1, 2]).buffer,
    }));
    vi.stubGlobal('fetch', fetchMock);

    const player = new AudioPlayer(() => assets, () => 0, { maxCachedBuffers: 2, worldCooldownMs: 0 });
    player.unlock();
    const ctx = FakeAudioContext.instances[0];

    player.play('cue', 'ui'); // one.wav
    player.play('cue', 'ui'); // two.wav
    await vi.waitFor(() => expect(player.cachedBufferCount).toBe(2));
    player.play('other', 'ui'); // three.wav -> evicts one.wav
    await vi.waitFor(() => expect(ctx.sources).toHaveLength(3));
    expect(player.cachedBufferCount).toBe(2);
    player.reset();
  });
});
