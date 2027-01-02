import type { AudioAssets } from './assets';
import { seedFrom } from '../sim/random';
import {
  AudioChannelMixer,
  applySafeElementVolume,
  applySafeGainParam,
  clampUnitGain,
  computeLinearFadeGain,
  computeStackingGainScale,
  type MixerChannel,
} from './audio-mixer';
import { canonicalWorldCueKey, worldCuePolicy } from './world-sounds';

export type AudioChannel = 'ui' | 'voice' | 'world' | 'ambient';
export type PlayerMixerChannel = Exclude<MixerChannel, 'music'>;

export const MAX_ACTIVE_VOICES = 24;
/** Coalesce identical world-channel aliases firing within this window (ms) so
 * large staggered archer volleys play crisp layered shots instead of flooding
 * the voice budget (#455). */
export const DEFAULT_WORLD_CUE_COOLDOWN_MS = 40;
export const DEFAULT_MAX_CACHED_BUFFERS = 256;

export interface AudioPlayRecord {
  readonly url: string;
  readonly channel: AudioChannel;
  playing: boolean;
  error?: string;
  readonly called: number;
  started?: number;
  readonly initialVolume: number;
}

export interface AudioPlayerOptions {
  readonly worldCooldownMs?: number;
  readonly maxCachedBuffers?: number;
  readonly now?: () => number;
  readonly onPlay?: (record: AudioPlayRecord) => void;
}

class WebAudioVoice {
  readonly isWebAudio = true as const;
  volume = 0;
  paused = true;
  readyState = 0;
  source?: AudioBufferSourceNode;
  gainNode?: GainNode;
  startedAtCtxTime?: number;

  constructor(
    readonly src: string,
    readonly channel: AudioChannel,
    readonly baseVolume: number,
    readonly fadeSeconds: number,
  ) {}

  get currentTime(): number {
    return this.startedAtCtxTime !== undefined && this.source
      ? Math.max(0, this.source.context.currentTime - this.startedAtCtxTime)
      : 0;
  }
}

type AudioVoiceHandle = HTMLAudioElement | WebAudioVoice;

function isWebAudioVoice(handle: AudioVoiceHandle): handle is WebAudioVoice {
  return (handle as WebAudioVoice).isWebAudio === true;
}

type AudioContextCtor = typeof AudioContext;
function getAudioContextCtor(): AudioContextCtor | undefined {
  const g = globalThis as typeof globalThis & { webkitAudioContext?: AudioContextCtor };
  const ctor = g.AudioContext ?? g.webkitAudioContext;
  return typeof ctor === 'function' ? ctor : undefined;
}

/** Bounded browser playback, independent of simulation and its random stream.
 * Uses Web Audio API (`AudioContext` + cached decoded `AudioBuffer`s +
 * lightweight `AudioBufferSourceNode`/`GainNode`) when available so archer
 * volleys and combat foley reuse decoded PCM with zero `HTMLAudioElement`
 * decoder churn, while keeping graceful fallback to `HTMLAudioElement` (#455).
 * Only referenced files are fetched on demand; there is no eager depot decode.
 */
export class AudioPlayer {
  readonly mixer = new AudioChannelMixer();
  onPlay?: (record: AudioPlayRecord) => void;
  private sequence = new Map<string, number>();
  private active = new Map<AudioVoiceHandle, AudioChannel>();
  private activeCueKeys = new WeakMap<AudioVoiceHandle, string>();
  private unlocked = false;
  private baseVolumes = new WeakMap<AudioVoiceHandle, number>();
  private pending = new Map<AudioVoiceHandle, ReturnType<typeof setTimeout>>();
  private fades = new Map<AudioVoiceHandle, { start: number; seconds: number }>();
  private fadeFrame?: number;
  private ambientAlias?: string;
  private ambientDue = 0;

  private readonly worldCooldownMs: number;
  private readonly maxCachedBuffers: number;
  private readonly now: () => number;
  private lastWorldAliasAt = new Map<string, number>();

  private ctx?: AudioContext;
  private webAudioDisabled = false;
  private bufferCache = new Map<string, AudioBuffer>();
  private loadingBuffers = new Map<string, Promise<AudioBuffer | undefined>>();
  private failedUrls = new Set<string>();

  constructor(
    private assets: () => AudioAssets | undefined,
    private seed: () => number = () => 0,
    options: AudioPlayerOptions = {},
  ) {
    this.worldCooldownMs = Math.max(0, options.worldCooldownMs ?? DEFAULT_WORLD_CUE_COOLDOWN_MS);
    this.maxCachedBuffers = Math.max(1, Math.floor(options.maxCachedBuffers ?? DEFAULT_MAX_CACHED_BUFFERS));
    this.now = options.now ?? (() => performance.now());
    this.onPlay = options.onPlay;
  }

  unlock(): void {
    this.unlocked = true;
    const ctx = this.ensureContext();
    if (ctx?.state === 'suspended' && typeof ctx.resume === 'function') {
      void ctx.resume().catch(() => {});
    }
  }

  get muted(): boolean { return this.mixer.muted; }

  get cachedBufferCount(): number { return this.bufferCache.size; }

  setVolume(volume: number): void {
    this.mixer.setMaster(volume);
    this.refreshActiveGains();
  }

  setChannelVolume(channel: PlayerMixerChannel, volume: number): void {
    this.mixer.setChannel(channel, volume);
    this.refreshActiveGains();
  }

  getChannelVolume(channel: PlayerMixerChannel): number {
    return this.mixer.channelGain(channel);
  }

  setMuted(muted: boolean): boolean {
    const next = this.mixer.setMuted(muted);
    this.refreshActiveGains();
    return next;
  }

  toggleMute(): boolean {
    const next = this.mixer.toggleMute();
    this.refreshActiveGains();
    return next;
  }

  play(alias: string, channel: AudioChannel = 'ui', volume = 1): void {
    const assets = this.assets();
    const cue = assets?.audio[alias];
    const files = cue?.files;
    const baseVolume = clampUnitGain(volume, 0);
    if (!this.unlocked || !files?.length || document.hidden || this.mixer.effectivePlaybackGain(channel) === 0 || baseVolume === 0) return;

    const nowMs = this.now();
    const worldKey = channel === 'world' ? canonicalWorldCueKey(alias) : undefined;
    const policy = worldKey !== undefined ? worldCuePolicy(alias) : undefined;
    const cooldownMs = channel === 'world' && this.worldCooldownMs > 0
      ? Math.max(this.worldCooldownMs, policy?.cooldownMs ?? 0)
      : 0;
    if (worldKey !== undefined && cooldownMs > 0) {
      const last = this.lastWorldAliasAt.get(worldKey);
      if (last !== undefined && nowMs >= last && nowMs - last < cooldownMs) return;
    }
    const activeSameCue = worldKey !== undefined ? this.countActiveWorldCue(worldKey) : 0;
    if (policy && activeSameCue >= policy.maxConcurrent) return;
    const effectiveBaseVolume = worldKey !== undefined
      ? clampUnitGain(baseVolume * computeStackingGainScale(activeSameCue), 0)
      : baseVolume;

    if (channel === 'voice') this.stop('voice');
    const sequence = this.sequence.get(alias) ?? 0;
    this.sequence.set(alias, sequence + 1);
    const layers = cue?.layers ?? [{
      actionId: 0, fileIndices: files.map((_, index) => index),
      delaySeconds: 0, delayRange: [0, 0], fadeSeconds: 0, fadeRange: [0, 0],
      probability: 100, probabilityRange: [0, 0], curve: 4,
    }];

    const ctx = this.ensureContext();
    let playedAny = false;

    for (const layer of layers) {
      // A cosmetic stream derived from the match seed, never the sim RNG.
      const draw = (salt: number) => seedFrom(this.seed() ^ layer.actionId ^ Math.imul(sequence + 1, 0x9e3779b9) ^ salt) / 0x1_0000_0000;
      const ranged = (base: number, range: number[], salt: number) => base + range[0] + (range[1] - range[0]) * draw(salt);
      const probability = Math.max(0, Math.min(100, ranged(layer.probability, layer.probabilityRange, 1)));
      if (!layer.fileIndices.length || draw(2) * 100 >= probability) continue;
      if (!this.reserveVoiceSlot(channel)) continue;
      const source = files[layer.fileIndices[sequence % layer.fileIndices.length]];
      if (!source) continue;
      const delay = Math.max(0, ranged(layer.delaySeconds, layer.delayRange, 3));
      const fade = Math.max(0, ranged(layer.fadeSeconds, layer.fadeRange, 4));
      const url = `${assets!.base}${source.file}`;
      playedAny = true;

      if (ctx) {
        this.playWebAudioLayer(ctx, url, channel, effectiveBaseVolume, delay, fade, worldKey);
      } else {
        this.playHtmlLayer(url, channel, effectiveBaseVolume, delay, fade, worldKey);
      }
    }

    if (playedAny && worldKey !== undefined && cooldownMs > 0) {
      this.lastWorldAliasAt.set(worldKey, nowMs);
    }
  }

  ambient(alias: string | undefined, now: number): void {
    if (alias !== this.ambientAlias) {
      this.stop('ambient');
      this.ambientAlias = alias;
      this.ambientDue = now;
    }
    if (!alias || now < this.ambientDue || this.hasActiveChannel('ambient')) return;
    this.play(alias, 'ambient', 0.18);
    this.ambientDue = now + 2;
  }

  stop(channel?: AudioChannel): void {
    for (const [handle, kind] of this.active) {
      if (channel === undefined || channel === kind) this.release(handle);
    }
    if (channel === undefined || channel === 'world') {
      this.lastWorldAliasAt.clear();
    }
  }

  reset(): void {
    this.stop();
    this.sequence.clear();
    this.lastWorldAliasAt.clear();
    this.failedUrls.clear();
    this.ambientAlias = undefined;
    this.ambientDue = 0;
  }

  private hasActiveChannel(channel: AudioChannel): boolean {
    for (const kind of this.active.values()) {
      if (kind === channel) return true;
    }
    return false;
  }

  private countActiveWorldCue(cueKey: string): number {
    let count = 0;
    for (const [handle, kind] of this.active) {
      if (kind === 'world' && this.activeCueKeys.get(handle) === cueKey) count++;
    }
    return count;
  }

  private reserveVoiceSlot(channel: AudioChannel): boolean {
    if (this.active.size < MAX_ACTIVE_VOICES) return true;
    if (channel === 'world' || channel === 'ambient') return false;
    let oldestWorld: AudioVoiceHandle | undefined;
    for (const [handle, kind] of this.active) {
      if (kind === 'world') { oldestWorld = handle; break; }
    }
    if (!oldestWorld) return false;
    this.release(oldestWorld);
    return true;
  }

  private ensureContext(): AudioContext | undefined {
    if (this.webAudioDisabled) return undefined;
    if (this.ctx && this.ctx.state !== 'closed') return this.ctx;
    const Ctor = getAudioContextCtor();
    if (!Ctor || typeof globalThis.fetch !== 'function') return undefined;
    try {
      this.ctx = new Ctor();
      return this.ctx;
    } catch {
      this.webAudioDisabled = true;
      return undefined;
    }
  }

  private getCachedBuffer(url: string): AudioBuffer | undefined {
    const cached = this.bufferCache.get(url);
    if (cached) {
      this.bufferCache.delete(url);
      this.bufferCache.set(url, cached);
    }
    return cached;
  }

  private putCachedBuffer(url: string, buffer: AudioBuffer): void {
    if (this.bufferCache.has(url)) {
      this.bufferCache.delete(url);
    } else if (this.bufferCache.size >= this.maxCachedBuffers) {
      const oldest = this.bufferCache.keys().next().value;
      if (oldest !== undefined) this.bufferCache.delete(oldest);
    }
    this.bufferCache.set(url, buffer);
  }

  private loadBuffer(ctx: AudioContext, url: string): Promise<AudioBuffer | undefined> {
    const cached = this.getCachedBuffer(url);
    if (cached) return Promise.resolve(cached);
    if (this.failedUrls.has(url)) return Promise.resolve(undefined);
    const inFlight = this.loadingBuffers.get(url);
    if (inFlight) return inFlight;

    const promise = (async (): Promise<AudioBuffer | undefined> => {
      try {
        const response = await globalThis.fetch(url);
        if (!response.ok) {
          this.failedUrls.add(url);
          return undefined;
        }
        const raw = await response.arrayBuffer();
        if (ctx.state === 'closed') return undefined;
        const decoded = await ctx.decodeAudioData(raw);
        if (!decoded) {
          this.failedUrls.add(url);
          return undefined;
        }
        this.putCachedBuffer(url, decoded);
        return decoded;
      } catch {
        this.failedUrls.add(url);
        return undefined;
      } finally {
        this.loadingBuffers.delete(url);
      }
    })();
    this.loadingBuffers.set(url, promise);
    return promise;
  }

  private playWebAudioLayer(
    ctx: AudioContext,
    url: string,
    channel: AudioChannel,
    baseVolume: number,
    delay: number,
    fade: number,
    worldKey?: string,
  ): void {
    const voice = new WebAudioVoice(url, channel, baseVolume, fade);
    this.baseVolumes.set(voice, baseVolume);
    if (worldKey !== undefined) this.activeCueKeys.set(voice, worldKey);
    this.active.set(voice, channel); // delayed & loading layers reserve capacity too
    const initialVolume = fade > 0 ? 0 : this.mixer.effectiveElementVolume(channel, baseVolume, 1);
    voice.volume = initialVolume;
    if (fade > 0) this.fades.set(voice, { start: Infinity, seconds: fade });

    const start = () => {
      this.pending.delete(voice);
      if (!this.active.has(voice)) return;
      if (document.hidden || this.mixer.effectivePlaybackGain(channel) === 0) {
        this.release(voice);
        return;
      }
      const record: AudioPlayRecord = {
        url,
        channel,
        playing: false,
        called: this.now(),
        initialVolume: fade > 0 ? 0 : this.mixer.effectiveElementVolume(channel, baseVolume, 1),
      };
      this.onPlay?.(record);

      const cached = this.getCachedBuffer(url);
      if (cached) {
        this.startWebAudioBuffer(ctx, voice, cached, record);
        return;
      }
      void this.loadBuffer(ctx, url).then(buffer => {
        if (!buffer || !this.active.has(voice)) {
          if (!buffer) record.error = 'buffer-load-failed';
          if (this.active.has(voice)) this.release(voice);
          return;
        }
        if (document.hidden || this.mixer.effectivePlaybackGain(channel) === 0) {
          this.release(voice);
          return;
        }
        this.startWebAudioBuffer(ctx, voice, buffer, record);
      });
    };

    if (delay > 0) this.pending.set(voice, setTimeout(start, delay * 1000));
    else start();
  }

  private startWebAudioBuffer(
    ctx: AudioContext,
    voice: WebAudioVoice,
    buffer: AudioBuffer,
    record: AudioPlayRecord,
  ): void {
    if (!this.active.has(voice) || ctx.state === 'closed') {
      if (this.active.has(voice)) this.release(voice);
      return;
    }
    if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
      void ctx.resume().catch(() => {});
    }
    try {
      const source = ctx.createBufferSource();
      const gainNode = ctx.createGain();
      source.buffer = buffer;
      source.connect(gainNode);
      gainNode.connect(ctx.destination);
      voice.source = source;
      voice.gainNode = gainNode;
      const initialGain = voice.fadeSeconds > 0
        ? 0
        : this.mixer.effectiveElementVolume(voice.channel, voice.baseVolume, 1);
      voice.volume = applySafeGainParam(gainNode.gain, initialGain, ctx.currentTime);
      source.onended = () => {
        if (this.active.has(voice)) this.release(voice);
      };
      voice.paused = false;
      voice.readyState = 4;
      voice.startedAtCtxTime = ctx.currentTime;
      source.start(0);
      record.playing = true;
      record.started = this.now();
      if (voice.fadeSeconds > 0 && this.active.has(voice)) {
        this.fades.set(voice, { start: record.started, seconds: voice.fadeSeconds });
        this.gain(voice, record.started);
        this.fadeFrame ??= requestAnimationFrame(() => this.advanceFades());
      }
    } catch (error) {
      record.error = String(error);
      this.release(voice);
    }
  }

  private playHtmlLayer(
    url: string,
    channel: AudioChannel,
    baseVolume: number,
    delay: number,
    fade: number,
    worldKey?: string,
  ): void {
    const element = new Audio(url);
    this.baseVolumes.set(element, baseVolume);
    if (worldKey !== undefined) this.activeCueKeys.set(element, worldKey);
    this.active.set(element, channel); // delayed layers reserve capacity too
    if (fade > 0) this.fades.set(element, { start: Infinity, seconds: fade });
    applySafeElementVolume(element, fade > 0 ? 0 : this.mixer.effectiveElementVolume(channel, baseVolume, 1));
    element.onended = element.onerror = () => this.release(element);
    const start = () => {
      this.pending.delete(element);
      if (!this.active.has(element)) return;
      if (document.hidden || this.mixer.effectivePlaybackGain(channel) === 0) { this.release(element); return; }
      void element.play().then(() => {
        if (fade <= 0 || !this.active.has(element)) return;
        const started = this.now();
        this.fades.set(element, { start: started, seconds: fade });
        this.gain(element, started);
        this.fadeFrame ??= requestAnimationFrame(() => this.advanceFades());
      }).catch(() => this.release(element));
    };
    if (delay > 0) this.pending.set(element, setTimeout(start, delay * 1000));
    else start();
  }

  private release(handle: AudioVoiceHandle): void {
    const pending = this.pending.get(handle);
    if (pending !== undefined) { clearTimeout(pending); this.pending.delete(handle); }
    this.fades.delete(handle);
    this.active.delete(handle);
    if (isWebAudioVoice(handle)) {
      handle.paused = true;
      if (handle.source) {
        handle.source.onended = null;
        try { handle.source.stop(); } catch { /* already ended */ }
        try { handle.source.disconnect(); } catch { /* already disconnected */ }
        handle.source = undefined;
      }
      if (handle.gainNode) {
        try { handle.gainNode.disconnect(); } catch { /* already disconnected */ }
        handle.gainNode = undefined;
      }
    } else {
      handle.onended = handle.onerror = null;
      handle.pause();
      handle.removeAttribute('src');
      handle.load();
    }
    if (!this.hasRunningFade() && this.fadeFrame !== undefined) {
      cancelAnimationFrame(this.fadeFrame);
      this.fadeFrame = undefined;
    }
  }

  private hasRunningFade(): boolean {
    for (const fade of this.fades.values()) {
      if (Number.isFinite(fade.start)) return true;
    }
    return false;
  }

  private refreshActiveGains(): void {
    const now = this.now();
    for (const handle of this.active.keys()) this.gain(handle, now);
  }

  private gain(handle: AudioVoiceHandle, now = this.now()): void {
    const channel = this.active.get(handle) ?? 'ui';
    const fade = this.fades.get(handle);
    const fraction = fade ? computeLinearFadeGain(now - fade.start, fade.seconds * 1000) : 1;
    const target = this.mixer.effectiveElementVolume(channel, this.baseVolumes.get(handle) ?? 1, fraction);
    if (isWebAudioVoice(handle)) {
      if (handle.gainNode) {
        handle.volume = applySafeGainParam(handle.gainNode.gain, target, this.ctx?.currentTime ?? 0);
      } else {
        handle.volume = clampUnitGain(target, 0);
      }
    } else {
      applySafeElementVolume(handle, target);
    }
  }

  private advanceFades(): void {
    this.fadeFrame = undefined;
    const now = this.now();
    let keepGoing = false;
    for (const [handle, fade] of this.fades) {
      if (!Number.isFinite(fade.start)) continue;
      this.gain(handle, now);
      if (now - fade.start >= fade.seconds * 1000) this.fades.delete(handle);
      else keepGoing = true;
    }
    if (keepGoing) this.fadeFrame = requestAnimationFrame(() => this.advanceFades());
  }
}
