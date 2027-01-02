import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { AudioAssets } from './assets';
import {
  BUILDER_HAMMER_EVENT,
  BUILDER_WORLD_SOUND_VOLUME,
  DEFAULT_WORLD_SOUND_VOLUME,
  GATHER_WORLD_CUE_POLICIES,
  LUMBERJACK_CHOP_EVENT,
  LUMBERJACK_WORLD_SOUND_VOLUME,
  WORK_WORLD_SOUND_VOLUME,
  WorldSounds,
  canonicalWorldCueKey,
  resolveUnitSoundAlias,
  resolveWorldSoundAlias,
  worldCuePolicy,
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

describe('wood-chopping and ambient gather SFX equalization (#464)', () => {
  const poseFor = (key: string, event: number): SoundPose => ({
    key,
    frame: 12,
    direction: 0,
    animation: {
      frames: 30,
      frameSeconds: 0.05,
      directions: 16,
      mirroringMode: 0,
      soundEvents: [{ frame: 12, event }],
    },
  });

  it('attenuates lumberjack chopping and builder hammering relative to quiet gather loops and combat SFX', () => {
    const lumberMale = poseFor('villager-lumberjack/work/1', LUMBERJACK_CHOP_EVENT);
    const lumberFemale = poseFor('villager-female-lumberjack/work/1', LUMBERJACK_CHOP_EVENT);
    const lumberCiv = poseFor('civilizations/incas/villager-lumberjack/work/1', LUMBERJACK_CHOP_EVENT);
    const lumberSynthetic = poseFor('villager-lumberjack/work/1', 42);
    const lumberByEvent = poseFor('custom-woodcutter/work/1', LUMBERJACK_CHOP_EVENT);

    expect(worldSoundVolume(lumberMale)).toBe(LUMBERJACK_WORLD_SOUND_VOLUME);
    expect(worldSoundVolume(lumberFemale)).toBe(LUMBERJACK_WORLD_SOUND_VOLUME);
    expect(worldSoundVolume(lumberCiv)).toBe(LUMBERJACK_WORLD_SOUND_VOLUME);
    expect(worldSoundVolume(lumberSynthetic)).toBe(LUMBERJACK_WORLD_SOUND_VOLUME);
    expect(worldSoundVolume(lumberByEvent)).toBe(LUMBERJACK_WORLD_SOUND_VOLUME);
    expect(LUMBERJACK_WORLD_SOUND_VOLUME).toBeGreaterThan(0);
    expect(LUMBERJACK_WORLD_SOUND_VOLUME).toBeLessThan(DEFAULT_WORLD_SOUND_VOLUME);
    expect(LUMBERJACK_WORLD_SOUND_VOLUME).toBeLessThan(BUILDER_WORLD_SOUND_VOLUME);

    // Builder hammering is also attenuated, while quiet farm sowing stays full gain.
    expect(worldSoundVolume(poseFor('villager-builder/work/1', BUILDER_HAMMER_EVENT))).toBe(BUILDER_WORLD_SOUND_VOLUME);
    expect(worldSoundVolume(poseFor('civilizations/britons/villager-female-builder/work/1', BUILDER_HAMMER_EVENT)))
      .toBe(BUILDER_WORLD_SOUND_VOLUME);
    expect(BUILDER_WORLD_SOUND_VOLUME).toBeLessThan(DEFAULT_WORLD_SOUND_VOLUME);
    expect(worldSoundVolume(poseFor('villager-builder/work-farm/1', 149272868))).toBe(WORK_WORLD_SOUND_VOLUME);

    // Quiet gather loops stay audible at WORK_WORLD_SOUND_VOLUME; deaths/combat stay at DEFAULT_WORLD_SOUND_VOLUME.
    for (const quietKey of [
      'villager-goldminer/work/1',
      'villager-stonemason/work/1',
      'villager-farmer/work/1',
      'villager-forager/work/1',
      'villager-fisher/work/1',
      'villager-shepherd/work/1',
      'villager-hunter/work/1',
    ]) {
      expect(worldSoundVolume(poseFor(quietKey, 1087753115)), quietKey).toBe(WORK_WORLD_SOUND_VOLUME);
    }
    expect(worldSoundVolume(poseFor('villager-lumberjack/death/1', 2793609136))).toBe(DEFAULT_WORLD_SOUND_VOLUME);
    expect(worldSoundVolume(poseFor('villager-builder/death/1', 2793609136))).toBe(DEFAULT_WORLD_SOUND_VOLUME);
    expect(worldSoundVolume(poseFor('militia/attack/1', 542552093))).toBe(DEFAULT_WORLD_SOUND_VOLUME);
  });

  it('canonicalizes civ-prefixed gather events to shared cooldown and polyphony policies', () => {
    expect(canonicalWorldCueKey(`civilizations/incas/events/${LUMBERJACK_CHOP_EVENT}`))
      .toBe(`events/${LUMBERJACK_CHOP_EVENT}`);
    expect(canonicalWorldCueKey(`events/${LUMBERJACK_CHOP_EVENT}`))
      .toBe(`events/${LUMBERJACK_CHOP_EVENT}`);

    const chopPolicy = worldCuePolicy(`civilizations/incas/events/${LUMBERJACK_CHOP_EVENT}`);
    expect(chopPolicy).toEqual(GATHER_WORLD_CUE_POLICIES[`events/${LUMBERJACK_CHOP_EVENT}`]);
    expect(chopPolicy!.cooldownMs).toBeGreaterThanOrEqual(200);
    expect(chopPolicy!.maxConcurrent).toBe(2);

    const hammerPolicy = worldCuePolicy(`events/${BUILDER_HAMMER_EVENT}`);
    expect(hammerPolicy!.cooldownMs).toBeGreaterThanOrEqual(200);
    expect(hammerPolicy!.maxConcurrent).toBe(2);

    // Combat/non-gather aliases carry no gather-loop cap.
    expect(worldCuePolicy('events/542552093')).toBeUndefined();
    expect(worldCuePolicy('events/2762995796')).toBeUndefined();
  });

  const AUDIO_DIR = 'public/imported/aoe2/audio';
  const AUDIO_MANIFEST_PATH = join(AUDIO_DIR, 'manifest.json');
  const importedAudio: { audio: Record<string, { files: { file: string }[] }> } | undefined = existsSync(AUDIO_MANIFEST_PATH)
    ? JSON.parse(readFileSync(AUDIO_MANIFEST_PATH, 'utf8')) as { audio: Record<string, { files: { file: string }[] }> }
    : undefined;

  function averageWavRms(alias: string): number {
    const files = importedAudio!.audio[alias]?.files ?? [];
    let sum = 0;
    let count = 0;
    for (const entry of files) {
      const buf = readFileSync(join(AUDIO_DIR, entry.file));
      // Scan RIFF chunks to locate `data` cleanly regardless of header extras.
      let offset = 12;
      while (offset + 8 <= buf.length) {
        const id = buf.toString('ascii', offset, offset + 4);
        const size = buf.readUInt32LE(offset + 4);
        if (id === 'data') {
          const end = Math.min(buf.length, offset + 8 + size);
          let sq = 0;
          let samples = 0;
          for (let i = offset + 8; i + 1 < end; i += 2) {
            const s = buf.readInt16LE(i) / 32768;
            sq += s * s;
            samples++;
          }
          if (samples > 0) {
            sum += Math.sqrt(sq / samples);
            count++;
          }
          break;
        }
        offset += 8 + size + (size & 1);
      }
    }
    return count > 0 ? sum / count : 0;
  }

  it.skipIf(!importedAudio)('equalizes real imported lumberjack and builder PCM RMS into the gather band below combat/voice', () => {
    const chopEffective = averageWavRms(`events/${LUMBERJACK_CHOP_EVENT}`) * LUMBERJACK_WORLD_SOUND_VOLUME;
    const hammerEffective = averageWavRms(`events/${BUILDER_HAMMER_EVENT}`) * BUILDER_WORLD_SOUND_VOLUME;
    const farmerEffective = averageWavRms('events/4001158563') * WORK_WORLD_SOUND_VOLUME;
    const shepherdEffective = averageWavRms('events/364962026') * WORK_WORLD_SOUND_VOLUME;
    const swordEffective = averageWavRms('events/542552093') * DEFAULT_WORLD_SOUND_VOLUME;
    const voiceEffective = averageWavRms('villager-select');

    // Equalized chop and hammer sit within ~3 dB (factor 1.5x) of farmer/shepherd work foley
    // and strictly quieter than sword melee combat and villager voice acknowledgements.
    expect(chopEffective).toBeGreaterThan(farmerEffective * 0.7);
    expect(chopEffective).toBeLessThan(farmerEffective * 1.5);
    expect(hammerEffective).toBeGreaterThan(shepherdEffective * 0.7);
    expect(hammerEffective).toBeLessThan(shepherdEffective * 1.5);
    expect(chopEffective).toBeLessThan(swordEffective);
    expect(hammerEffective).toBeLessThan(swordEffective);
    expect(chopEffective).toBeLessThan(voiceEffective * 0.35);
  });
});
