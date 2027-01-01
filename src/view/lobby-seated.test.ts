import { describe, expect, it } from 'vitest';
import { Box3, Mesh, RingGeometry } from 'three';
import { PROTOCOL_VERSION, type ObservedEntity, type TerrainRun } from '../protocol/types';
import type { LiveLaunchInfo, LiveView } from '../shared/lobby-live-protocol';
import type { PlayerId } from '../sim/types';
import { scoreTeamTotals } from './diplomacy';
import { publicScoreRows } from './hud';
import {
  decodeExplored, decodeTerrain, ownResources, panCamera, pickOrderTarget, pickOwnEntity, presentEntities,
  projectTile, reconcileSelection, seatedScoreRows, seatedSelectionInfo, tileAtScreen,
  updateTerrainObservation, visibleTerrain,
} from './seated-model';
import { SeatedActors, SeatedFlares } from './seated-scene';

function entity(id: number, owner: number, kind: ObservedEntity['kind'] = 'villager', x = 0, y = 0,
  extra: Partial<ObservedEntity> = {}): ObservedEntity {
  return { id, kind, owner: owner as ObservedEntity['owner'], x, y, hp: 25, maxHp: 25, ...extra };
}

function view(overrides: Partial<LiveView> = {}): LiveView {
  return {
    mode: 'random-map', version: PROTOCOL_VERSION, time: 1, player: 1, civilization: 'open',
    mapWidth: 4, mapHeight: 4, food: 120, wood: 90, gold: 60, stone: 30,
    population: 2, populationCap: 5, age: 0, researched: [],
    entities: [], memory: [], ...overrides,
  } as LiveView;
}

function launch(): LiveLaunchInfo {
  return {
    map: 'arabia', populationLimit: 200,
    seats: [
      { id: 1, team: 1, color: 1, civ: 'open', controller: 'human' },
      { id: 2, team: 2, color: 2, civ: 'open', controller: 'human' },
      { id: 3, team: 2, color: 3, civ: 'open', controller: 'human' },
    ],
  };
}

const rows4 = (terrain: number): TerrainRun[][] =>
  Array.from({ length: 4 }, () => [[4, terrain, 0] as TerrainRun]);

describe('seated terrain observation (#380)', () => {
  it('decodes reported runs and shows only explored tiles with reported terrain', () => {
    const terrain = decodeTerrain([
      [[2, 0, 0], [1, -1, 0], [1, 1, 0]],
      [[1, 2, 0], [3, 0, 0]],
      [[4, 0, 0]],
      [[4, 0, 0]],
    ], 4, 4);
    const explored = decodeExplored(['1101', '1000', '0000', '0000'], 4, 4);
    const seen = visibleTerrain({ width: 4, height: 4, terrain, explored });
    expect(seen).toEqual([
      { x: 0, y: 0, terrain: 0 },
      { x: 1, y: 0, terrain: 0 },
      { x: 3, y: 0, terrain: 1 },
      { x: 0, y: 1, terrain: 2 },
    ]);
    // The explored tile whose terrain is -1 stays omitted, never guessed.
    expect(seen.some(tile => tile.x === 2 && tile.y === 0)).toBe(false);
  });

  it('omits every tile when the visibility mask is absent, even with terrain data', () => {
    const terrain = decodeTerrain(rows4(3), 4, 4);
    expect(visibleTerrain({ width: 4, height: 4, terrain })).toEqual([]);
    expect(visibleTerrain({ width: 4, height: 4, terrain, explored: decodeExplored(['0000', '0000', '0000', '0000'], 4, 4) })).toEqual([]);
    expect(visibleTerrain(undefined)).toEqual([]);
  });

  it('retains omitted terrain deltas within one epoch and drops them on reset', () => {
    const first = view({ terrain: rows4(0), explored: ['1111', '1000', '0000', '0000'] });
    const kept = updateTerrainObservation(undefined, first);
    expect(visibleTerrain(kept)).toHaveLength(5);

    // A later view omitting both arrays keeps the same-epoch cache.
    const delta = updateTerrainObservation(kept, view({ mapWidth: 4, mapHeight: 4 }));
    expect(delta).toBe(kept);
    expect(delta.terrain).toBe(kept.terrain);
    expect(delta.explored).toBe(kept.explored);
    expect(visibleTerrain(delta)).toHaveLength(5);

    // After welcome/reconnect the cache is discarded; an omitted delta must not
    // resurrect the previous seat's terrain.
    const reset = updateTerrainObservation(undefined, view({ mapWidth: 4, mapHeight: 4 }));
    expect(reset.terrain).toBeUndefined();
    expect(reset.explored).toBeUndefined();
    expect(visibleTerrain(reset)).toEqual([]);
  });

  it('does not carry a previous map size across a dimension change', () => {
    const old = updateTerrainObservation(undefined, view({ terrain: rows4(0), explored: rows4(0).map(() => '1111') }));
    const resized = updateTerrainObservation(old, view({ mapWidth: 8, mapHeight: 8 }));
    expect(resized.width).toBe(8);
    expect(resized.terrain).toBeUndefined();
    expect(resized.explored).toBeUndefined();
    expect(visibleTerrain(resized)).toEqual([]);
  });

  it('renders present entities only and never the last-seen memory list', () => {
    const memory = [{ id: 99, kind: 'militia' as const, owner: 2 as PlayerId, x: 1, y: 1, hp: 10, maxHp: 40, lastSeenAt: 3 }];
    const present = view({ entities: [entity(7, 1, 'villager', 0.5, 0.5)], memory });
    const listed = presentEntities(present);
    expect(listed.map(item => item.id)).toEqual([7]);
    expect(pickOrderTarget(present, 1, { x: 1, y: 1 }, 0.7)).toBeUndefined();
    expect(pickOwnEntity(present, 1, { x: 1, y: 1 }, 0.7)).toBeUndefined();
  });
});

describe('seated selection, picks and projection (#380)', () => {
  it('keeps only a present own selection and clears it when the actor leaves sight', () => {
    const present = view({ entities: [entity(3, 1), entity(4, 2)] });
    expect(reconcileSelection(3, present, 1)).toBe(3);
    expect(reconcileSelection(4, present, 1)).toBeUndefined();
    expect(reconcileSelection(3, view({ entities: [entity(4, 2)] }), 1)).toBeUndefined();
    expect(reconcileSelection(3, view({ entities: [entity(3, 2)] }), 1)).toBeUndefined();
    expect(reconcileSelection(3, undefined, 1)).toBeUndefined();
  });

  it('picks own units on left click and non-own context targets separately', () => {
    const state = view({ entities: [entity(10, 1, 'villager', 2, 2), entity(11, 2, 'militia', 2.1, 2.1), entity(12, 0, 'resource', 6, 2)] });
    expect(pickOwnEntity(state, 1, { x: 2, y: 2 }, 0.9)?.id).toBe(10);
    expect(pickOwnEntity(state, 1, { x: 2.1, y: 2.1 }, 0.9)?.id).toBe(10);
    expect(pickOrderTarget(state, 1, { x: 2.1, y: 2.1 }, 0.5)?.id).toBe(11);
    expect(pickOrderTarget(state, 1, { x: 6, y: 2 }, 0.5)?.id).toBe(12);
    expect(pickOwnEntity(state, 1, { x: 6, y: 2 }, 0.5)).toBeUndefined();
  });

  it('round-trips tile positions through the isometric projection and its inverse', () => {
    const camera = { x: 3, y: 2 };
    const scale = { zoom: 0.7, width: 960, height: 560 };
    for (const point of [{ x: 0, y: 0 }, { x: 5.25, y: 1.5 }, { x: 3, y: 2 }, { x: -2, y: 9 }]) {
      const screen = projectTile(point, camera, scale);
      const back = tileAtScreen(screen, camera, scale);
      expect(back.x).toBeCloseTo(point.x, 8);
      expect(back.y).toBeCloseTo(point.y, 8);
    }
    const plusX = projectTile({ x: 4, y: 2 }, camera, scale);
    const plusY = projectTile({ x: 3, y: 3 }, camera, scale);
    // AoE2 handedness: +x is down-left, +y is down-right on screen.
    expect(plusX.x).toBeLessThan(480);
    expect(plusX.y).toBeGreaterThan(280);
    expect(plusY.x).toBeGreaterThan(480);
    expect(plusY.y).toBeGreaterThan(280);
  });

  it('pans along screen axes at either zoom, not diagonally along tile axes', () => {
    const camera = { x: 10, y: 14 };
    for (const zoom of [0.35, 2.5]) {
      const scale = { zoom, width: 960, height: 560 };
      for (const [key, dx, dy] of [
        ['ArrowLeft', -60, 0], ['ArrowUp', 0, -60], ['ArrowRight', 60, 0], ['ArrowDown', 0, 60],
        ['a', -60, 0], ['w', 0, -60], ['d', 60, 0], ['s', 0, 60],
      ] as const) {
        const next = panCamera(camera, key, zoom)!;
        const at = projectTile(next, camera, scale);
        expect(at.x).toBeCloseTo(480 + dx);
        expect(at.y).toBeCloseTo(280 + dy);
      }
    }
    expect(panCamera(camera, 'Tab', 1)).toBeUndefined();
  });
});

describe('seated Three pieces (#380)', () => {
  const camera = { x: 18, y: 18 };
  const scale = { zoom: 1, width: 960, height: 560 };
  const centre = entity(1, 1, 'town-center', 18, 18);
  const unit = entity(2, 1, 'villager', 20.5, 17.5);
  const other = entity(3, 2, 'villager', 23, 21);
  const pieces = () => new SeatedActors(owner => owner === 1 ? '#668dff' : '#ff6767');
  const mesh = (actors: SeatedActors, id: number) =>
    actors.children.find(child => child.userData.id === id && child instanceof Mesh && !(child.geometry instanceof RingGeometry)) as Mesh;
  const above = (item: ObservedEntity, pixels: number) => {
    const screen = projectTile(item, camera, scale);
    return tileAtScreen({ x: screen.x, y: screen.y - pixels }, camera, scale);
  };

  it('ray-picks the visible roof and head beyond ground reach; bodies stand above terrain', () => {
    const actors = pieces();
    const state = view({ entities: [centre, unit, other] });
    actors.sync(state.entities, unit.id);
    for (const [item, lift, width, height] of [[centre, 55, 140, 120], [unit, 34, 20, 40]] as const) {
      const at = above(item, lift);
      expect(pickOwnEntity(state, 1, at)).toBeUndefined();
      expect(actors.pick(at, id => reconcileSelection(id, state, 1) !== undefined)).toBe(item.id);
      const box = new Box3().setFromObject(mesh(actors, item.id));
      expect(box.min.z).toBeGreaterThan(2);
      expect(box.max.x - box.min.x).toBeGreaterThan(width);
      expect(box.max.y - box.min.y).toBeGreaterThan(height);
    }
    expect(actors.pick(above(unit, 16), () => true)).toBe(unit.id);
    expect(actors.pick(above(unit, -10), () => true, 0.9)).toBe(unit.id);
    expect(actors.pick(above(other, 16), id => reconcileSelection(id, state, 1) !== undefined)).toBeUndefined();
    expect(actors.pick(above(other, 16), id => id === other.id)).toBe(other.id);
    actors.dispose();
  });

  it('reuses a figure across moves and like pieces; clears picks, ring and last geometry on loss', () => {
    const actors = pieces();
    const sibling = { ...unit, id: 8, y: unit.y + 1 };
    expect(actors.sync([unit, sibling, other], unit.id)).toBe(true);
    const body = mesh(actors, unit.id);
    const ring = actors.children.find(child => child instanceof Mesh && child.geometry instanceof RingGeometry)!;
    expect(ring.visible).toBe(true);
    expect(mesh(actors, sibling.id).geometry).toBe(body.geometry);
    expect(mesh(actors, other.id).geometry).not.toBe(body.geometry);
    let disposals = 0;
    body.geometry.addEventListener('dispose', () => disposals++);
    expect(actors.sync([{ ...unit, hp: 10 }, sibling, other], unit.id)).toBe(false);
    const moved = { ...unit, x: unit.x + 2 };
    expect(actors.pick(moved, () => true, 0.9)).toBeUndefined();
    expect(actors.sync([moved, sibling, other], unit.id)).toBe(true);
    expect(mesh(actors, unit.id)).toBe(body);
    expect(actors.pick(above(unit, 16), () => true)).toBeUndefined();
    expect(actors.pick(above(moved, 16), () => true)).toBe(unit.id);
    // A pending frame still contains the old mesh. Current visibility wins.
    const next = view({ entities: [sibling] });
    expect(actors.pick(above(other, 16), id => next.entities.some(e => e.id === id))).toBeUndefined();
    actors.sync(next.entities, unit.id);
    expect(ring.visible).toBe(false);
    expect(actors.pick(above(other, 16), () => true)).toBeUndefined();
    expect(disposals).toBe(0);
    actors.dispose();
    expect(disposals).toBe(1);
    expect(actors.children).toHaveLength(0);
    expect(actors.pick(above(sibling, 16), () => true)).toBeUndefined();
  });

  it('swaps the model on conversion or kind change without carrying the old owner colour', () => {
    const actors = pieces();
    actors.sync([unit]);
    const original = mesh(actors, unit.id).geometry;
    actors.sync([{ ...unit, owner: 2 }]);
    const converted = mesh(actors, unit.id).geometry;
    expect(converted).not.toBe(original);
    expect(converted.getAttribute('color').array).not.toEqual(original.getAttribute('color').array);
    actors.sync([{ ...unit, owner: 2, kind: 'town-center' }]);
    expect(mesh(actors, unit.id).geometry).not.toBe(converted);
    actors.dispose();
  });

  it('draws, updates and disposes team-coloured allied flares above terrain (#316)', () => {
    const flares = new SeatedFlares(owner => owner === 1 ? '#668dff' : '#ff6767');
    expect(flares.sync([])).toBe(false);
    expect(flares.sync([{ x: 18, y: 18, seat: 2, alpha: 0.85, radius: 44 }])).toBe(true);
    expect(flares.children).toHaveLength(1);
    const ring = flares.children[0] as Mesh;
    expect(ring.position.z).toBe(2.5);
    expect(ring.scale.x).toBe(44);
    expect(ring.scale.y).toBe(22);
    expect(ring.userData.seat).toBe(2);
    let materialDisposed = 0;
    (ring.material as { addEventListener(type: string, fn: () => void): void }).addEventListener('dispose', () => materialDisposed++);
    expect(flares.sync([])).toBe(true);
    expect(flares.children).toHaveLength(0);
    expect(materialDisposed).toBe(1);
    expect(flares.sync([])).toBe(false);
    flares.dispose();
  });
});

describe('seated public HUD data (#380)', () => {
  it('builds #374 rows from public roster and reported scores without inventing zeros', () => {
    const state = view({ scores: { 1: 120, 2: 80 } as LiveView['scores'] });
    const rows = seatedScoreRows(launch(), state, 1, id => (id === 1 ? '#668dff' : '#ff6767'));
    expect(rows.map(row => row.number)).toEqual([1, 2, 3]);
    expect(rows.map(row => row.team)).toEqual([1, 2, 2]);
    expect(rows.map(row => row.score)).toEqual([120, 80, undefined]);
    expect(rows[0]!.own).toBe(true);
    expect(rows[1]!.own).toBe(false);
    expect(rows[0]!.color).toBe('#668dff');
    expect(scoreTeamTotals(rows)).toEqual([{ team: 1, total: 120 }, { team: 2, total: 80 }]);

    const withoutScores = seatedScoreRows(launch(), view(), 1, () => '#668dff');
    expect(withoutScores.every(row => row.score === undefined)).toBe(true);
    expect(seatedScoreRows(undefined, state, 1, () => '#fff')).toEqual([]);
  });

  it('uses the shared PublicSeatRowInput helper directly', () => {
    const rows = publicScoreRows([{ id: 2, team: 3, score: 45 }, { id: 4, team: 3 }], 4);
    expect(rows.map(row => row.number)).toEqual([2, 4]);
    expect(rows.map(row => row.own)).toEqual([false, true]);
    expect(rows[0]!.score).toBe(45);
    expect(rows[1]!.score).toBeUndefined();
  });

  it('shows own resources only when this seat has a view', () => {
    expect(ownResources(undefined)).toBeUndefined();
    expect(ownResources(view({ food: 12.9, wood: 8, gold: 4, stone: 2, population: 3, populationCap: 15, time: 42 })))
      .toEqual({ food: 12.9, wood: 8, gold: 4, stone: 2, population: 3, populationCap: 15, time: 42 });
  });

  it('builds selection details only from present own public fields', () => {
    const villager = entity(5, 1, 'villager', 1, 1);
    expect(seatedSelectionInfo(villager, 1)).toEqual({
      name: 'Villager #5', hp: 25, maxHp: 25, details: ['Seat 1', 'HP 25/25'],
    });
    const centre = entity(6, 1, 'town-center', 2, 2, {
      hp: 2400, maxHp: 2400, training: { kind: 'villager', remainingSeconds: 4.2 },
    });
    const info = seatedSelectionInfo(centre, 1)!;
    expect(info.details).toContain('Training Villager (5 s)');
    expect(info.stats).toBeUndefined();
    expect(seatedSelectionInfo(entity(7, 2, 'villager'), 1)).toBeUndefined();
    expect(seatedSelectionInfo(undefined, 1)).toBeUndefined();
  });
});
