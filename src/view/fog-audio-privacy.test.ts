import { describe, expect, it } from 'vitest';
import { FALLBACK_RULES } from '../sim/data';
import { createGame } from '../sim/game';
import { createArmyGame } from '../sim/army-scenario';
import { updateVisibility } from '../sim/visibility';
import type { Entity, GameState } from '../sim/types';
import { playerFor, visibilityFor } from '../sim/army-teams';
import {
  BUILDING_DESTROYED_COOLDOWN,
  RESOURCE_DEPLETED_COOLDOWN,
  createCueWatcher,
  createWorldAlertWatcher,
  formatWorldAlert,
  pollCues,
  pollWorldAlerts,
} from './cues';
import {
  WorldSounds,
  filterAudibleSoundPoses,
  isAmbientTileAudible,
  isEntityAudible,
  type SoundPose,
} from './world-sounds';

const workPose = (frame: number, key = 'villager/work_lumber/0'): SoundPose => ({
  key,
  frame,
  direction: 0,
  animation: {
    frames: 10,
    frameSeconds: 0.05,
    directions: 8,
    mirroringMode: 0,
    soundEvents: [{ frame: 4, event: 1087753115 }],
  },
});

function setTileFog(
  state: GameState,
  player: 1 | 2,
  x: number,
  y: number,
  visible: 0 | 1,
  explored: 0 | 1 = visible,
): void {
  const index = Math.floor(y) * state.width + Math.floor(x);
  visibilityFor(state, player).visible[index] = visible;
  visibilityFor(state, player).explored[index] = explored;
}

describe('fog-of-war audio privacy', () => {
  it('silences enemy chopping/mining/building/fighting on unexplored and explored-fogged tiles', () => {
    const state = createGame(401);
    const enemy = state.entities.find(e => e.owner === 2 && e.kind === 'villager')!;
    // Ensure enemy tile is unexplored for player 1.
    setTileFog(state, 1, enemy.position.x, enemy.position.y, 0, 0);
    expect(isEntityAudible(state, 1, enemy)).toBe(false);

    const sounds = new WorldSounds();
    const candidates = (frame: number) => [{ entity: enemy, pose: workPose(frame), onScreen: true }];
    expect(sounds.poll(filterAudibleSoundPoses(state, 1, candidates(2)))).toEqual([]);
    expect(sounds.poll(filterAudibleSoundPoses(state, 1, candidates(5)))).toEqual([]);

    // Explored shroud (explored=1, visible=0) must STILL be completely silent.
    setTileFog(state, 1, enemy.position.x, enemy.position.y, 0, 1);
    expect(isEntityAudible(state, 1, enemy)).toBe(false);
    expect(sounds.poll(filterAudibleSoundPoses(state, 1, candidates(3)))).toEqual([]);
    expect(sounds.poll(filterAudibleSoundPoses(state, 1, candidates(6)))).toEqual([]);
  });

  it('drops voice state when an enemy enters fog and stays silent on re-entry', () => {
    const state = createGame(402);
    const enemy = state.entities.find(e => e.owner === 2 && e.kind === 'villager')!;
    const sounds = new WorldSounds();
    const pollFrame = (frame: number) => sounds.poll(
      filterAudibleSoundPoses(state, 1, [{ entity: enemy, pose: workPose(frame), onScreen: true }]),
    );

    // Visible: crossing frame 4 emits the event.
    setTileFog(state, 1, enemy.position.x, enemy.position.y, 1, 1);
    expect(pollFrame(2)).toEqual([]);
    expect(pollFrame(5)).toEqual([{ id: enemy.id, event: 1087753115 }]);

    // Steps into fog: silent even as frames advance across cue frame 14.
    setTileFog(state, 1, enemy.position.x, enemy.position.y, 0, 1);
    expect(pollFrame(15)).toEqual([]);

    // Re-enters sight on frame 25: first visible frame must NOT replay a backlog.
    setTileFog(state, 1, enemy.position.x, enemy.position.y, 1, 1);
    expect(pollFrame(25)).toEqual([]);
    // Subsequent visible swing emits normally.
    expect(pollFrame(35)).toEqual([{ id: enemy.id, event: 1087753115 }]);
  });

  it('keeps own and allied units audible in co-op while silencing hidden enemies and fogged ambient tiles', () => {
    const civ = FALLBACK_RULES.civilization.key;
    const state = createArmyGame(403, FALLBACK_RULES, [
      { id: 1, team: 1, civ },
      { id: 2, team: 1, civ },
      { id: 3, team: 2, civ },
      { id: 4, team: 2, civ },
    ], { map: 'arabia' });
    updateVisibility(state);
    const own = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
    const ally = state.entities.find(e => e.owner === 2 && e.kind === 'villager')!;
    const enemy = state.entities.find(e => e.owner === 3 && e.kind === 'villager')!;
    setTileFog(state, 1, enemy.position.x, enemy.position.y, 0, 0);

    expect(isEntityAudible(state, 1, own)).toBe(true);
    expect(isEntityAudible(state, 1, ally)).toBe(true);
    expect(isEntityAudible(state, 1, enemy)).toBe(false);
    expect(isAmbientTileAudible(state, 1, own.position.x, own.position.y)).toBe(true);
    expect(isAmbientTileAudible(state, 1, enemy.position.x, enemy.position.y)).toBe(false);
  });

  it('never leaks enemy damage or research through pollCues', () => {
    const state = createGame(404);
    const watcher = createCueWatcher();
    expect(pollCues(watcher, state, 1, 0)).toEqual([]);

    const enemyVillager = state.entities.find(e => e.owner === 2 && e.kind === 'villager')!;
    const enemyTc = state.entities.find(e => e.owner === 2 && e.kind === 'town-center')!;
    enemyVillager.hp = Math.max(1, enemyVillager.hp - 10);
    enemyTc.hp = Math.max(1, enemyTc.hp - 50);
    playerFor(state, 2).researched.push('loom');

    expect(pollCues(watcher, state, 1, 5)).toEqual([]);
  });
});

describe('resource depletion and building destroyed alerts', () => {
  it('alerts once when an owned gatherer empties gold, stone, or berries, and rate-limits spam', () => {
    const state = createGame(405);
    const villager = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
    const goldA: Entity = {
      id: state.nextId++, kind: 'resource', owner: 0, resourceKind: 'gold', node: 'gold',
      position: { x: villager.position.x + 1, y: villager.position.y },
      hp: 1, maxHp: 1, radius: 0.6, amount: 25, activity: 'idle', order: { kind: 'idle' },
    };
    const goldB: Entity = {
      id: state.nextId++, kind: 'resource', owner: 0, resourceKind: 'gold', node: 'gold',
      position: { x: villager.position.x + 2, y: villager.position.y },
      hp: 1, maxHp: 1, radius: 0.6, amount: 25, activity: 'idle', order: { kind: 'idle' },
    };
    const berries: Entity = {
      id: state.nextId++, kind: 'resource', owner: 0, resourceKind: 'food', node: 'berries',
      position: { x: villager.position.x, y: villager.position.y + 1 },
      hp: 1, maxHp: 1, radius: 0.6, amount: 10, activity: 'idle', order: { kind: 'idle' },
    };
    const tree: Entity = {
      id: state.nextId++, kind: 'resource', owner: 0, resourceKind: 'wood', node: 'tree',
      position: { x: villager.position.x, y: villager.position.y - 1 },
      hp: 1, maxHp: 1, radius: 0.5, amount: 10, activity: 'idle', order: { kind: 'idle' },
    };
    state.entities.push(goldA, goldB, berries, tree);
    updateVisibility(state);

    const villagers = state.entities.filter(e => e.owner === 1 && e.kind === 'villager');
    villagers[0].order = { kind: 'gather', targetId: goldA.id };
    villagers[1].order = { kind: 'gather', targetId: goldB.id };
    villagers[2].order = { kind: 'gather', targetId: tree.id };

    const watcher = createWorldAlertWatcher();
    // First poll establishes silent baseline.
    expect(pollWorldAlerts(watcher, state, 1, 0)).toEqual([]);

    // Both goldA and tree empty at t=10 -> gold alerts once, tree never alerts.
    goldA.amount = 0;
    goldA.dead = true;
    tree.amount = 0;
    tree.dead = true;
    const first = pollWorldAlerts(watcher, state, 1, 10);
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ kind: 'resource_depleted', resource: 'gold' });
    expect(formatWorldAlert(first[0], k => k)).toBe('Gold mine depleted.');

    // Adjacent goldB empties 2s later (within cooldown) -> suppressed.
    goldB.amount = 0;
    goldB.dead = true;
    expect(pollWorldAlerts(watcher, state, 1, 12)).toEqual([]);

    // Berries gathered and emptied -> separate resource kind alerts cleanly.
    villagers[0].order = { kind: 'gather', targetId: berries.id };
    expect(pollWorldAlerts(watcher, state, 1, 13)).toEqual([]);
    berries.amount = 0;
    berries.dead = true;
    const second = pollWorldAlerts(watcher, state, 1, 14);
    expect(second).toHaveLength(1);
    expect(formatWorldAlert(second[0], k => k)).toBe('Forage bush depleted.');

    // After RESOURCE_DEPLETED_COOLDOWN, a new stone mine emptying alerts normally.
    const stone: Entity = {
      id: state.nextId++, kind: 'resource', owner: 0, resourceKind: 'stone', node: 'stone',
      position: { x: villager.position.x + 1, y: villager.position.y + 1 },
      hp: 1, maxHp: 1, radius: 0.6, amount: 15, activity: 'idle', order: { kind: 'idle' },
    };
    state.entities.push(stone);
    villagers[0].order = { kind: 'gather', targetId: stone.id };
    expect(pollWorldAlerts(watcher, state, 1, 14 + RESOURCE_DEPLETED_COOLDOWN)).toEqual([]);
    stone.amount = 0;
    stone.dead = true;
    const third = pollWorldAlerts(watcher, state, 1, 15 + RESOURCE_DEPLETED_COOLDOWN);
    expect(third).toHaveLength(1);
    expect(formatWorldAlert(third[0], k => k)).toBe('Stone mine depleted.');
  });

  it('never leaks enemy resource depletion in fog or ungathered nodes', () => {
    const state = createGame(406);
    const enemyVillager = state.entities.find(e => e.owner === 2 && e.kind === 'villager')!;
    const enemyGold: Entity = {
      id: state.nextId++, kind: 'resource', owner: 0, resourceKind: 'gold', node: 'gold',
      position: { x: enemyVillager.position.x + 1, y: enemyVillager.position.y },
      hp: 1, maxHp: 1, radius: 0.6, amount: 25, activity: 'idle', order: { kind: 'idle' },
    };
    state.entities.push(enemyGold);
    enemyVillager.order = { kind: 'gather', targetId: enemyGold.id };
    setTileFog(state, 1, enemyGold.position.x, enemyGold.position.y, 0, 0);

    const watcher = createWorldAlertWatcher();
    expect(pollWorldAlerts(watcher, state, 1, 0)).toEqual([]);

    enemyGold.amount = 0;
    enemyGold.dead = true;
    expect(pollWorldAlerts(watcher, state, 1, 10)).toEqual([]);
  });

  it('alerts on own completed building destruction with cooldown, ignoring foundations, farms, and enemy buildings', () => {
    const state = createGame(407);
    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    const houseA: Entity = {
      id: state.nextId++, kind: 'house', owner: 1, position: { x: tc.position.x + 3, y: tc.position.y },
      hp: 550, maxHp: 550, radius: 1, activity: 'idle', order: { kind: 'idle' },
    };
    const houseB: Entity = {
      id: state.nextId++, kind: 'house', owner: 1, position: { x: tc.position.x + 5, y: tc.position.y },
      hp: 550, maxHp: 550, radius: 1, activity: 'idle', order: { kind: 'idle' },
    };
    const foundation: Entity = {
      id: state.nextId++, kind: 'barracks', owner: 1, position: { x: tc.position.x + 3, y: tc.position.y + 3 },
      hp: 100, maxHp: 1200, radius: 1.5, buildProgress: 0.2, activity: 'idle', order: { kind: 'idle' },
    };
    const enemyTc = state.entities.find(e => e.owner === 2 && e.kind === 'town-center')!;
    state.entities.push(houseA, houseB, foundation);

    const watcher = createWorldAlertWatcher();
    expect(pollWorldAlerts(watcher, state, 1, 0)).toEqual([]);

    // Foundation cancelled + enemy TC destroyed -> silent for player 1.
    foundation.dead = true;
    enemyTc.dead = true;
    expect(pollWorldAlerts(watcher, state, 1, 2)).toEqual([]);

    // Completed house destroyed -> alerts once.
    houseA.dead = true;
    const destroyed = pollWorldAlerts(watcher, state, 1, 5);
    expect(destroyed).toHaveLength(1);
    expect(formatWorldAlert(destroyed[0], () => 'House')).toBe('Your House was lost!');

    // Second house destroyed 1s later -> rate-limited by BUILDING_DESTROYED_COOLDOWN.
    houseB.dead = true;
    expect(pollWorldAlerts(watcher, state, 1, 6)).toEqual([]);

    // A third house destroyed after cooldown alerts again.
    const houseC: Entity = {
      id: state.nextId++, kind: 'house', owner: 1, position: { x: tc.position.x + 7, y: tc.position.y },
      hp: 550, maxHp: 550, radius: 1, activity: 'idle', order: { kind: 'idle' },
    };
    state.entities.push(houseC);
    expect(pollWorldAlerts(watcher, state, 1, 5 + BUILDING_DESTROYED_COOLDOWN)).toEqual([]);
    houseC.dead = true;
    const later = pollWorldAlerts(watcher, state, 1, 6 + BUILDING_DESTROYED_COOLDOWN);
    expect(later).toHaveLength(1);
    expect(later[0]).toMatchObject({ kind: 'building_destroyed', building: 'house' });
  });
});
