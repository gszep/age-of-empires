import { describe, expect, it } from 'vitest';
import { applyCommand, createGame, stepGame } from '../sim/game';
import { rulesFromManifest } from '../sim/data';
import type { Entity } from '../sim/types';
import type { AudioAssets } from './assets';
import { HERDABLE_CLAIM_COOLDOWN_SECONDS, HerdableCues, resolveHerdableCollectionCue } from './herdable-cues';
import { createEntityView, updateEntityView } from './sprites';
import { addTextures, atlas, fakeAssets } from './test-helpers/sprite-assets';
import {
  DEFAULT_WORLD_SOUND_VOLUME, WORK_WORLD_SOUND_VOLUME,
  WorldSounds, worldSoundVolume, type SoundPose,
} from './world-sounds';

const SHEEP_WORK_EVENT = 364962026;

describe('herdable collection audio cues', () => {
  it('stays silent on initial snapshot and fires once when a Scout or Villager claims Gaia sheep', () => {
    const state = createGame(42);
    const watcher = new HerdableCues();
    const scout = state.entities.find(e => e.owner === 1 && e.kind === 'scout-cavalry')!;
    const enemyScout = state.entities.find(e => e.owner === 2 && e.kind === 'scout-cavalry')!;

    // Even if the match opens with an already-owned sheep under the TC, the
    // initial baseline poll must stay quiet.
    const startingOwned: Entity = {
      id: state.nextId++, kind: 'sheep', owner: 1,
      position: { x: scout.position.x + 1, y: scout.position.y },
      hp: 7, maxHp: 7, radius: 0.3, amount: 100, resourceKind: 'food',
      activity: 'idle', order: { kind: 'idle' },
    };
    const gaiaSheepA: Entity = {
      id: state.nextId++, kind: 'sheep', owner: 0,
      position: { x: scout.position.x + 5, y: scout.position.y },
      hp: 7, maxHp: 7, radius: 0.3, amount: 100, resourceKind: 'food',
      activity: 'idle', order: { kind: 'idle' },
    };
    const gaiaSheepB: Entity = {
      id: state.nextId++, kind: 'sheep', owner: 0,
      position: { x: scout.position.x + 5.4, y: scout.position.y + 0.3 },
      hp: 7, maxHp: 7, radius: 0.3, amount: 100, resourceKind: 'food',
      activity: 'idle', order: { kind: 'idle' },
    };
    const enemyGaiaSheep: Entity = {
      id: state.nextId++, kind: 'sheep', owner: 0,
      position: { x: enemyScout.position.x + 1, y: enemyScout.position.y },
      hp: 7, maxHp: 7, radius: 0.3, amount: 100, resourceKind: 'food',
      activity: 'idle', order: { kind: 'idle' },
    };
    state.entities.push(startingOwned, gaiaSheepA, gaiaSheepB, enemyGaiaSheep);

    const before = JSON.stringify(state);
    expect(watcher.poll(state, 1)).toEqual([]);
    expect(JSON.stringify(state)).toBe(before);

    // Enemy claiming their own Gaia sheep never triggers player 1's collection cue.
    for (let i = 0; i < 6; i++) stepGame(state);
    expect(enemyGaiaSheep.owner).toBe(2);
    expect(watcher.poll(state, 1)).toEqual([]);

    // Order Player 1's scout to walk up and discover the pair of Gaia sheep.
    expect(applyCommand(state, {
      kind: 'order', player: 1, entityIds: [scout.id], target: gaiaSheepA.position,
    }).ok).toBe(true);

    const audioWithoutDedicated: AudioAssets = {
      base: '/imported/aoe2/audio/',
      audio: {
        'sheep-select': { event: '49037274', files: [{ mediaId: 1, file: 'sheep-select-0.wav', seconds: 1 }] },
      },
    };
    const resolved: { alias: string; channel: string }[] = [];
    for (let tick = 0; tick < 120; tick++) {
      stepGame(state);
      const claimed = watcher.poll(state, 1);
      const cue = resolveHerdableCollectionCue(claimed, state, undefined, audioWithoutDedicated);
      if (cue) resolved.push(cue);
    }

    expect(gaiaSheepA.owner).toBe(1);
    expect(gaiaSheepB.owner).toBe(1);
    // Both sheep in the cluster are claimed as the scout approaches (0.4 tiles
    // apart across consecutive animal-update ticks) and coalesce into one clean
    // 'ui'-channel discovery cue rather than double-firing or cutting off 'voice'.
    expect(resolved).toEqual([{ alias: 'sheep-select', channel: 'ui' }]);
    expect(watcher.poll(state, 1)).toEqual([]);

    // Finding another Gaia sheep after the cooldown expires announces again.
    const laterSheep: Entity = {
      id: state.nextId++, kind: 'sheep', owner: 1,
      position: { x: scout.position.x, y: scout.position.y },
      hp: 7, maxHp: 7, radius: 0.3, amount: 100, resourceKind: 'food',
      activity: 'idle', order: { kind: 'idle' },
    };
    state.entities.push(laterSheep);
    expect(watcher.poll(state, 1, state.tick * 0.05 + HERDABLE_CLAIM_COOLDOWN_SECONDS + 0.1)).toEqual([laterSheep.id]);
  });

  it('announces recaptured sheep after an opponent steals them, and ignores wild non-herdables', () => {
    const state = createGame(43);
    const watcher = new HerdableCues();
    const v1 = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
    const v2 = state.entities.find(e => e.owner === 2 && e.kind === 'villager')!;

    const sheep: Entity = {
      id: state.nextId++, kind: 'sheep', owner: 1,
      position: { x: 40, y: 40 },
      hp: 7, maxHp: 7, radius: 0.3, amount: 100, resourceKind: 'food',
      activity: 'idle', order: { kind: 'idle' },
    };
    const deer: Entity = {
      id: state.nextId++, kind: 'deer', owner: 0,
      position: { x: 42, y: 40 },
      hp: 5, maxHp: 5, radius: 0.3, amount: 140, resourceKind: 'food',
      activity: 'idle', order: { kind: 'idle' },
    };
    state.entities.push(sheep, deer);
    expect(watcher.poll(state, 1)).toEqual([]);

    // Non-herdable animals (herdRange === undefined) never fire even if mutated.
    deer.owner = 1;
    expect(watcher.poll(state, 1)).toEqual([]);

    // Enemy steals the undefended sheep, then player 1 recaptures it.
    v1.position = { x: 20, y: 20 };
    v2.position = { x: 40.5, y: 40 };
    for (let i = 0; i < 6; i++) stepGame(state);
    expect(sheep.owner).toBe(2);
    expect(watcher.poll(state, 1)).toEqual([]);

    v2.position = { x: 60, y: 60 };
    v1.position = { x: 40.5, y: 40 };
    for (let i = 0; i < 6; i++) stepGame(state);
    expect(sheep.owner).toBe(1);
    expect(watcher.poll(state, 1)).toEqual([sheep.id]);
    expect(watcher.poll(state, 1)).toEqual([]);
  });

  it('prefers animal_found when imported and falls back to Inca llama dat-unit-305-select', () => {
    const rules = rulesFromManifest({
      entities: {
        'dat-unit-305': {
          id: 305, category: 'animal', class: 58, hitPoints: 7,
          collision: [0.3, 0.3], lineOfSight: 3,
          speedTilesPerSecond: 0.7, storage: { food: 100 },
        },
      },
    });
    const state = createGame(44, rules);
    // Isolate from Arabia v5 starting sheep that spawn near the opening scout.
    state.entities = state.entities.filter(e => e.kind !== 'sheep');
    const watcher = new HerdableCues();
    const scout = state.entities.find(e => e.owner === 1 && e.kind === 'scout-cavalry')!;
    const llama: Entity = {
      id: state.nextId++, kind: 'dat-unit-305', owner: 0,
      position: { x: scout.position.x + 1, y: scout.position.y },
      hp: 7, maxHp: 7, radius: 0.3, amount: 100, resourceKind: 'food',
      activity: 'idle', order: { kind: 'idle' },
    };
    state.entities.push(llama);
    expect(watcher.poll(state, 1)).toEqual([]);

    for (let i = 0; i < 6; i++) stepGame(state);
    expect(llama.owner).toBe(1);
    const claimed = watcher.poll(state, 1);
    expect(claimed).toEqual([llama.id]);

    const currentDeployedAudio: AudioAssets = {
      base: '/imported/aoe2/audio/',
      audio: {
        'dat-unit-305-select': { event: '627630716', files: [{ mediaId: 627630716, file: 'dat-unit-305-select-0.wav', seconds: 1 }] },
        'sheep-select': { event: '49037274', files: [{ mediaId: 49037274, file: 'sheep-select-0.wav', seconds: 1 }] },
      },
    };
    expect(resolveHerdableCollectionCue(claimed, state, undefined, currentDeployedAudio)).toEqual({
      alias: 'dat-unit-305-select',
      channel: 'ui',
    });

    const futureAudioWithAnimalFound: AudioAssets = {
      base: '/imported/aoe2/audio/',
      audio: {
        ...currentDeployedAudio.audio,
        animal_found: { event: 'Play_Animal_Discovered', files: [{ mediaId: 36544150, file: 'animal_found.wav', seconds: 1 }] },
      },
    };
    expect(resolveHerdableCollectionCue(claimed, state, undefined, futureAudioWithAnimalFound)).toEqual({
      alias: 'animal_found',
      channel: 'ui',
    });
  });
});

describe('villager shepherd work sound under cold texture loading', () => {
  it('Neither fires before work.png loads nor skips the first frame-9 collection sound after a >0.45s load', () => {
    const state = createGame(45);
    const assets = fakeAssets();
    const walkAnim = { frames: 15, directions: 1, frameSeconds: 0.05, mirroringMode: 0 };
    const workAnim = {
      frames: 30, directions: 1, frameSeconds: 0.05, mirroringMode: 0,
      soundEvents: [{ frame: 9, event: SHEEP_WORK_EVENT }],
    };
    assets.entities['villager-shepherd'] = {
      category: 'unit-variant',
      animations: { idle: walkAnim, walk: walkAnim, work: workAnim },
      atlases: {
        idle: atlas('shepherd-idle'),
        walk: atlas('shepherd-walk'),
        work: atlas('shepherd-work'),
      },
    };
    // Only idle and walk are warm in GPU memory; shepherd-work is cold (e.g.
    // first sheep harvest over HTTP/Tailscale taking 0.60s > 9 * 0.05s).
    addTextures(assets.textures, ['shepherd-idle', 'shepherd-walk']);

    const villager = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
    villager.id = 2; // deterministic male skin so villager-shepherd is selected
    const sheep: Entity = {
      id: state.nextId++, kind: 'sheep', owner: 1,
      position: { x: villager.position.x + 1.2, y: villager.position.y },
      hp: 7, maxHp: 7, radius: 0.3, amount: 100, resourceKind: 'food',
      activity: 'idle', order: { kind: 'idle' },
    };
    state.entities.push(sheep);

    const view = createEntityView(assets, villager);
    const worldSounds = new WorldSounds();
    const pollWorld = () => {
      const poses = new Map<number, SoundPose>();
      if (view.soundPose) poses.set(villager.id, view.soundPose);
      return worldSounds.poll(poses);
    };

    expect(applyCommand(state, {
      kind: 'order', player: 1, entityIds: [villager.id], target: sheep.position, targetId: sheep.id,
    }).ok).toBe(true);

    // Step until the villager finishes walking up to the sheep and begins gathering.
    let time = 0;
    updateEntityView(view, assets, state, villager, time);
    pollWorld();
    while (villager.activity !== 'gathering' && state.tick < 100) {
      stepGame(state);
      time = state.tick * 0.05;
      updateEntityView(view, assets, state, villager, time);
      expect(pollWorld()).toEqual([]);
    }
    expect(villager.activity).toBe('gathering');

    // Keep shepherd-work unloaded for 12 ticks (0.60s, well past frame 9 = 0.45s).
    // Even though canRetainWalk is true on the arrival tick, no premature work
    // sound may fire while the villager is still visibly frozen in walk/idle.
    for (let i = 0; i < 12; i++) {
      stepGame(state);
      time = state.tick * 0.05;
      updateEntityView(view, assets, state, villager, time);
      expect(view.poseAnimation).not.toBe('work');
      expect(view.soundPose).toBeUndefined();
      expect(pollWorld()).toEqual([]);
    }

    // Now shepherd-work arrives! Its clock starts at 0 on first draw so frame 9
    // fires cleanly on the very first harvest cycle instead of being skipped.
    addTextures(assets.textures, ['shepherd-work']);
    const heardAfterLoad: number[] = [];
    for (let i = 0; i < 12; i++) {
      stepGame(state);
      time = state.tick * 0.05;
      updateEntityView(view, assets, state, villager, time);
      expect(view.poseAnimation).toBe('work');
      for (const cue of pollWorld()) heardAfterLoad.push(cue.event);
    }
    expect(heardAfterLoad).toEqual([SHEEP_WORK_EVENT]);
    expect(worldSoundVolume(view.soundPose!)).toBe(WORK_WORLD_SOUND_VOLUME);
    expect(worldSoundVolume({ ...view.soundPose!, key: 'civilizations/incas/villager-female-shepherd/work/0.5' }))
      .toBe(WORK_WORLD_SOUND_VOLUME);
    expect(worldSoundVolume({ ...view.soundPose!, key: 'militia/attack/1' }))
      .toBe(DEFAULT_WORLD_SOUND_VOLUME);
    expect(worldSoundVolume({ ...view.soundPose!, key: 'sheep/death-effect' }))
      .toBe(DEFAULT_WORLD_SOUND_VOLUME);
  });
});
