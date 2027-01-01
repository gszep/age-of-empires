import { describe, expect, it } from 'vitest';
import type { AudioAssets } from './assets';
import {
  DEFAULT_WORLD_SOUND_VOLUME,
  WORK_WORLD_SOUND_VOLUME,
  WorldSounds,
  resolveUnitSoundAlias,
  resolveWorldSoundAlias,
  worldSoundVolume,
  type SoundPose,
} from './world-sounds';

const pose = (frame: number, key = 'militia/attack/1', direction = 0): SoundPose => ({
  key, frame, direction,
  animation: { frames: 30, frameSeconds: 0.05, directions: 16, mirroringMode: 0,
    soundEvents: [{ frame: 12, direction: 0, event: 42 }, { frame: 12, direction: 1, event: 43 }] },
});
const poll = (watcher: WorldSounds, frame: number, key?: string, direction?: number) =>
  watcher.poll(new Map([[7, pose(frame, key, direction)]]));

describe('world sound frame crossings', () => {
  it('plays the owned marker once across skipped frames and stays quiet while paused', () => {
    const watcher = new WorldSounds();
    expect(poll(watcher, 0)).toEqual([]);
    expect(poll(watcher, 11)).toEqual([]);
    expect(poll(watcher, 14)).toEqual([{ id: 7, event: 42 }]);
    expect(poll(watcher, 14)).toEqual([]);
    expect(poll(watcher, 29)).toEqual([]);
    expect(poll(watcher, 0, 'militia/attack/2')).toEqual([]);
    expect(poll(watcher, 12, 'militia/attack/2')).toEqual([{ id: 7, event: 42 }]);
  });

  it('selects the actual direction without treating turning as another swing', () => {
    const watcher = new WorldSounds();
    poll(watcher, 11);
    expect(poll(watcher, 12, undefined, 1)).toEqual([{ id: 7, event: 43 }]);
    expect(poll(watcher, 12, undefined, 0)).toEqual([]);
  });

  it('does not replay sounds on reveal/reconnect and bounds a long missed interval', () => {
    const watcher = new WorldSounds();
    expect(poll(watcher, 14)).toEqual([]);
    watcher.poll(new Map());
    expect(poll(watcher, 44)).toEqual([]);
    expect(poll(watcher, 3014)).toEqual([{ id: 7, event: 42 }]);
  });

  it('plays a frame-zero death only on an observed live-to-dead transition', () => {
    const watcher = new WorldSounds();
    poll(watcher, 29);
    const death = pose(0, 'militia/death');
    death.animation.soundEvents = [{ frame: 0, event: 91 }];
    const records = new Map([[7, death]]);
    expect(watcher.poll(records)).toEqual([{ id: 7, event: 91 }]);
    expect(watcher.poll(records)).toEqual([]);
    expect(new WorldSounds().poll(records)).toEqual([]);
  });

  it('coalesces identical events firing on the same frame across multiple units and prefers louder work foley', () => {
    const watcher = new WorldSounds();
    const idlePose = pose(11, 'villager/attack/0');
    const workPose = pose(11, 'villager/work/0');
    expect(worldSoundVolume(idlePose)).toBe(DEFAULT_WORLD_SOUND_VOLUME);
    expect(worldSoundVolume(workPose)).toBe(WORK_WORLD_SOUND_VOLUME);
    watcher.poll(new Map([[1, idlePose], [2, workPose], [3, pose(11, 'militia/attack/0')]]));
    const fired = watcher.poll(new Map([
      [1, pose(12, 'villager/attack/0')],
      [2, pose(12, 'villager/work/0')],
      [3, pose(12, 'militia/attack/0')],
    ]));
    expect(fired).toEqual([{ id: 2, event: 42 }]);
  });
});

describe('sound alias resolution and fallbacks', () => {
  const file = { file: 'a.wav', mediaId: 1, seconds: 1 };
  const assets: AudioAssets = {
    base: '/audio/',
    audio: {
      'barracks-select': { event: 'barracks', files: [file] },
      'cavalier-select': { event: 'cavalier', files: [file] },
      'knight-move': { event: 'knight', files: [file] },
      'empty-select': { event: 'empty', files: [] },
      'events/42': { event: 'hit', files: [file] },
      'civilizations/incas/events/99': { event: 'inca-hit', files: [file] },
    },
    unavailable: {
      'civilizations/persians/trade-cart-select': {
        event: 'TCART select', eventId: 3167914911, switch: 'Persians',
        reason: 'event-absent-from-owned-banks', issue: 271,
      },
      'civilizations/persians/events/42': {
        event: 'persian-gap', eventId: 42, switch: 'Persians',
        reason: 'event-absent-from-owned-banks', issue: 271,
      },
    },
  };

  it('falls back from missing civ-prefixed keys to unprefixed cues while respecting reviewed unavailable gaps', () => {
    expect(resolveUnitSoundAlias(assets, 'civilizations/britons/barracks', 'civilizations/britons/barracks', 'barracks', 'select'))
      .toBe('barracks-select');
    expect(resolveUnitSoundAlias(assets, 'civilizations/persians/trade-cart', 'civilizations/persians/trade-cart', 'trade-cart', 'select'))
      .toBeUndefined();
    expect(resolveUnitSoundAlias(assets, 'empty', 'empty', 'empty', 'select')).toBeUndefined();
  });

  it('maps Paladin voice cues onto Cavalier/Knight fallbacks', () => {
    expect(resolveUnitSoundAlias(assets, 'paladin', 'paladin', 'paladin', 'select')).toBe('cavalier-select');
    expect(resolveUnitSoundAlias(assets, 'paladin', 'paladin', 'paladin', 'move')).toBe('knight-move');
  });

  it('resolves civ-prefixed world events with unprefixed fallback and unavailable guard', () => {
    expect(resolveWorldSoundAlias(assets, 'civilizations/incas/villager/work/0', 99))
      .toBe('civilizations/incas/events/99');
    expect(resolveWorldSoundAlias(assets, 'civilizations/incas/villager/work/0', 42))
      .toBe('events/42');
    expect(resolveWorldSoundAlias(assets, 'civilizations/persians/villager/work/0', 42))
      .toBeUndefined();
  });
});
