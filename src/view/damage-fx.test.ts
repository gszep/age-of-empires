import * as THREE from 'three/webgpu';
import { describe, expect, it } from 'vitest';
import { createArmyGame } from '../sim/army-scenario';
import { FALLBACK_RULES } from '../sim/data';
import { createGame } from '../sim/game';
import type { BuildingKind, Entity, GameState, PlayerId } from '../sim/types';
import { updateVisibility } from '../sim/visibility';
import { worldToIso } from './iso';
import {
  buildingDamageTier,
  buildingDamageTierLabel,
  collectBuildingDamageEffects,
  constructionFrameIndex,
  constructionStage,
  formatConstructionHudLabel,
} from './damage-fx';
import { createEntityView, updateEntityView } from './sprites';
import { ELEVATION_PIXELS } from './world';
import { visibilityFor } from '../sim/army-teams';

function placeBuilding(
  state: GameState,
  kind: BuildingKind,
  owner: PlayerId | 0,
  x: number,
  y: number,
  overrides: Partial<Entity> = {},
): Entity {
  const rule = state.rules.buildings[kind];
  const entity: Entity = {
    id: state.nextId++,
    kind,
    owner,
    position: { x, y },
    hp: rule.hp,
    maxHp: rule.hp,
    radius: rule.radius,
    footprint: { x: rule.radius, y: rule.radius },
    activity: 'idle',
    order: { kind: 'idle' },
    ...overrides,
  };
  state.entities.push(entity);
  return entity;
}

describe('buildingDamageTier AoE2:DE thresholds and safety guards', () => {
  it('classifies completed living non-farm buildings across exact 75% / 50% / 25% HP tiers', () => {
    const base = { kind: 'barracks' as const, maxHp: 1200, dead: false, buildProgress: undefined };

    expect(buildingDamageTier({ ...base, hp: 1200 })).toBe('none');
    expect(buildingDamageTier({ ...base, hp: 900 })).toBe('none'); // exact 75%
    expect(buildingDamageTier({ ...base, hp: 899 })).toBe('smoke');
    expect(buildingDamageTier({ ...base, hp: 600 })).toBe('smoke'); // exact 50%
    expect(buildingDamageTier({ ...base, hp: 599 })).toBe('fire');
    expect(buildingDamageTier({ ...base, hp: 300 })).toBe('fire'); // exact 25%
    expect(buildingDamageTier({ ...base, hp: 299 })).toBe('blaze');
    expect(buildingDamageTier({ ...base, hp: 1 })).toBe('blaze');

    expect(buildingDamageTierLabel('none')).toBeUndefined();
    expect(buildingDamageTierLabel('smoke')).toBe('Smoking');
    expect(buildingDamageTierLabel('fire')).toBe('Burning');
    expect(buildingDamageTierLabel('blaze')).toBe('Ablaze');
  });

  it('skips unfinished foundations, farms, units, resources, dead buildings, and zero/NaN maxHp', () => {
    expect(
      buildingDamageTier({
        kind: 'town-center',
        hp: 100,
        maxHp: 2400,
        buildProgress: 0.2,
      }),
    ).toBe('none');
    expect(buildingDamageTier({ kind: 'farm', hp: 10, maxHp: 480 })).toBe('none');
    expect(buildingDamageTier({ kind: 'villager', hp: 5, maxHp: 25 })).toBe('none');
    expect(buildingDamageTier({ kind: 'resource', hp: 10, maxHp: 100 })).toBe('none');
    expect(buildingDamageTier({ kind: 'castle', hp: 200, maxHp: 4800, dead: true })).toBe('none');
    expect(buildingDamageTier({ kind: 'house', hp: 0, maxHp: 550 })).toBe('none');
    expect(buildingDamageTier({ kind: 'house', hp: -10, maxHp: 550 })).toBe('none');
    expect(buildingDamageTier({ kind: 'house', hp: 100, maxHp: 0 })).toBe('none');
    expect(buildingDamageTier({ kind: 'house', hp: 100, maxHp: -50 })).toBe('none');
    expect(buildingDamageTier({ kind: 'house', hp: Number.NaN, maxHp: 550 })).toBe('none');
    expect(buildingDamageTier({ kind: 'house', hp: 100, maxHp: Number.NaN })).toBe('none');
  });
});

describe('collectBuildingDamageEffects fog-of-war safety, co-op sharing, and elevation draping', () => {
  it('excludes unexplored and remembered fogged enemy buildings while admitting visible enemy and own damaged buildings', () => {
    const state = createGame(401);
    const ownTc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    ownTc.hp = Math.floor(ownTc.maxHp * 0.2); // blaze (< 25%)

    // Place an enemy barracks far in unexplored darkness and an enemy mill in explored-but-unseen fog.
    const darkEnemy = placeBuilding(state, 'barracks', 2, state.width - 6.5, state.height - 6.5);
    darkEnemy.hp = Math.floor(darkEnemy.maxHp * 0.15);

    const foggedEnemy = placeBuilding(state, 'mill', 2, state.width - 12.5, 6.5);
    foggedEnemy.hp = Math.floor(foggedEnemy.maxHp * 0.4);

    // Place a third enemy tower directly beside Player 1's Town Center (in live LOS).
    const seenEnemy = placeBuilding(
      state,
      'watch-tower',
      2,
      Math.min(state.width - 3.5, ownTc.position.x + 4),
      Math.min(state.height - 3.5, ownTc.position.y + 1),
    );
    seenEnemy.hp = Math.floor(seenEnemy.maxHp * 0.6); // smoke

    updateVisibility(state);
    // Simulate previously explored fog memory on `foggedEnemy`'s tile while keeping live `visible = 0`.
    const fogTileIdx = Math.floor(foggedEnemy.position.y) * state.width + Math.floor(foggedEnemy.position.x);
    visibilityFor(state, 1).explored[fogTileIdx] = 1;
    visibilityFor(state, 1).visible[fogTileIdx] = 0;

    const effectsP1 = collectBuildingDamageEffects(state, 1, 2.5);
    const seenIds = effectsP1.map(e => e.entityId);

    expect(seenIds).toContain(ownTc.id);
    expect(seenIds).toContain(seenEnemy.id);
    expect(seenIds).not.toContain(darkEnemy.id);
    expect(seenIds).not.toContain(foggedEnemy.id);

    // Reveal-all spectator mode sees all four damaged standing buildings.
    const revealedIds = collectBuildingDamageEffects(state, 1, 2.5, { revealAll: true }).map(
      e => e.entityId,
    );
    expect(revealedIds).toEqual(
      expect.arrayContaining([ownTc.id, seenEnemy.id, darkEnemy.id, foggedEnemy.id]),
    );
  });

  it('shares damaged building FX across allied co-op seats while keeping enemy seats fog-gated', () => {
    const civ = FALLBACK_RULES.civilization.key;
    const state = createArmyGame(402, FALLBACK_RULES, [
      { id: 1, team: 1, civ },
      { id: 2, team: 1, civ },
      { id: 3, team: 2, civ },
    ]);
    const allyTc = state.entities.find(e => e.owner === 2 && e.kind === 'town-center')!;
    const enemyTc = state.entities.find(e => e.owner === 3 && e.kind === 'town-center')!;
    allyTc.hp = Math.floor(allyTc.maxHp * 0.35); // fire
    enemyTc.hp = Math.floor(enemyTc.maxHp * 0.15); // blaze
    updateVisibility(state);

    const forSeat1 = collectBuildingDamageEffects(state, 1, 1.25);
    const ids = forSeat1.map(e => e.entityId);
    expect(ids).toContain(allyTc.id);
    expect(ids).not.toContain(enemyTc.id);
  });

  it('scales deterministic anchors by footprint size and drapes screen coordinates onto terrain elevation', () => {
    const state = createGame(403);
    state.elevation.fill(3); // uniform height-3 plateau

    const post = placeBuilding(state, 'palisade-wall', 1, 12.5, 12.5);
    const barracks = placeBuilding(state, 'barracks', 1, 18.5, 18.5);
    const wonder = placeBuilding(state, 'wonder', 1, 26.5, 26.5, {
      footprint: { x: 2.5, y: 2.5 },
      radius: 2.5,
    });
    for (const b of [post, barracks, wonder]) {
      b.hp = Math.max(1, Math.floor(b.maxHp * 0.12)); // blaze (< 25%)
    }

    const firstRun = collectBuildingDamageEffects(state, 1, 4.2);
    const secondRun = collectBuildingDamageEffects(state, 1, 4.2);
    expect(secondRun).toEqual(firstRun);

    const byId = new Map(firstRun.map(entry => [entry.entityId, entry]));
    const postFx = byId.get(post.id)!;
    const barracksFx = byId.get(barracks.id)!;
    const wonderFx = byId.get(wonder.id)!;

    expect(postFx.anchors.length).toBeLessThan(barracksFx.anchors.length);
    expect(barracksFx.anchors.length).toBeLessThan(wonderFx.anchors.length);
    expect(wonderFx.anchors[0].roofOffsetPx).toBeGreaterThan(postFx.anchors[0].roofOffsetPx);

    for (const fx of [postFx, barracksFx, wonderFx]) {
      for (const anchor of fx.anchors) {
        const flatIso = worldToIso(anchor.world.x, anchor.world.y);
        expect(anchor.elevation).toBeCloseTo(3, 6);
        expect(anchor.elevationLiftPx).toBeCloseTo(3 * ELEVATION_PIXELS, 6);
        expect(anchor.iso.x).toBeCloseTo(flatIso.x, 6);
        expect(anchor.iso.y).toBeCloseTo(flatIso.y + 3 * ELEVATION_PIXELS, 6);
        expect(anchor.phase).toBeGreaterThanOrEqual(0);
        expect(anchor.phase).toBeLessThan(1);
        expect(anchor.intensity).toBeGreaterThanOrEqual(0.75);
        expect(anchor.intensity).toBeLessThanOrEqual(1.25);
      }
    }
  });
});

describe('constructionStage and open-fallback sprite wiring', () => {
  it('clamps [0, 1] progress into foundation / framing / finishing stages, percentage labels, and frame indices', () => {
    expect(constructionStage(undefined)).toMatchObject({
      fraction: 0,
      percent: 0,
      stageIndex: 0,
      stage: 'foundation',
      stageLabel: 'Foundation',
      percentLabel: '0%',
      hudLabel: 'Building 0% (Foundation)',
    });
    expect(constructionStage(Number.NaN).stage).toBe('foundation');
    expect(constructionStage(-0.4).percent).toBe(0);

    expect(constructionStage(0.45)).toMatchObject({
      percent: 45,
      stageIndex: 1,
      stage: 'framing',
      stageLabel: 'Framing',
      hudLabel: 'Building 45% (Framing)',
    });

    // 99.8% must not prematurely display 100% before completion.
    expect(constructionStage(0.998)).toMatchObject({
      percent: 99,
      stageIndex: 2,
      stage: 'finishing',
      stageLabel: 'Finishing',
      percentLabel: '99%',
    });
    expect(constructionStage(1.5)).toMatchObject({
      fraction: 1,
      percent: 100,
      stage: 'finishing',
      percentLabel: '100%',
    });

    expect(formatConstructionHudLabel(0.5, 'Constructing')).toBe('Constructing 50% (Framing)');
    expect(constructionFrameIndex(-1, 4)).toBe(0);
    expect(constructionFrameIndex(0.5, 4)).toBe(2);
    expect(constructionFrameIndex(1.2, 4)).toBe(3);
  });

  it('reflects construction opacity and damage tint on open-fallback buildings and restores clean tint on repair', () => {
    const state = createGame(404);
    const barracks = placeBuilding(state, 'barracks', 1, 15.5, 15.5, { buildProgress: 0.2 });
    const view = createEntityView(undefined, barracks);

    updateEntityView(view, undefined, state, barracks, 0);
    const mat = view.body.mesh.material as THREE.MeshBasicMaterial;
    expect(mat.opacity).toBeCloseTo(0.55 + 0.3 * 0.2, 5);
    const pristineColor = mat.color.getHex();

    // Finish construction and damage to blaze (< 25% HP).
    barracks.buildProgress = undefined;
    barracks.hp = Math.floor(barracks.maxHp * 0.15);
    updateEntityView(view, undefined, state, barracks, 1);
    expect(mat.opacity).toBe(1);
    expect(mat.color.getHex()).not.toBe(pristineColor);

    // Repair back above 75% HP -> restores pristine player color cleanly.
    barracks.hp = barracks.maxHp;
    updateEntityView(view, undefined, state, barracks, 2);
    expect(mat.color.getHex()).toBe(pristineColor);
  });
});
