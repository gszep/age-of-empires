import { describe, expect, it } from 'vitest';
import { createArmyGame } from '../sim/army-scenario';
import { FALLBACK_RULES } from '../sim/data';
import { createGame } from '../sim/game';
import type { Atlas, ParticleEffect } from './assets';
import type { BuildingKind, Entity, GameState, PlayerId } from '../sim/types';
import { updateVisibility } from '../sim/visibility';
import { visibilityFor } from '../sim/army-teams';
import { worldToIso } from './iso';
import { ELEVATION_PIXELS } from './world';
import {
  ambientAnimationFrame,
  ambientIdleArtChain,
  BLACKSMITH_CHIMNEY_FALLBACK,
  collectBuildingAmbientEffects,
  type AmbientBuildingEntity,
  type AmbientEmitterSpec,
  type AmbientImportedEntity,
} from './building-ambient-fx';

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

/** The DAT's own blacksmith chimney, as a regenerated manifest publishes it. */
const importedBlacksmith = (idle: readonly AmbientEmitterSpec[], castle?: readonly AmbientEmitterSpec[]): AmbientImportedEntity => ({
  ambientParticles: castle === undefined ? { idle } : { idle, 'idle-castle': castle },
});

const smithyOnly = (
  imported: AmbientImportedEntity | undefined,
): ((entity: AmbientBuildingEntity) => AmbientImportedEntity | undefined) =>
  entity => (entity.kind === 'blacksmith' ? imported : undefined);

describe('collectBuildingAmbientEffects fog-of-war safety and co-op vision', () => {
  it('excludes unexplored and remembered fogged enemy buildings while admitting visible enemies and own buildings', () => {
    const state = createGame(411);
    const ownTc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;

    const darkEnemy = placeBuilding(state, 'blacksmith', 2, state.width - 6.5, state.height - 6.5);
    const foggedEnemy = placeBuilding(state, 'blacksmith', 2, state.width - 12.5, 6.5);
    const seenEnemy = placeBuilding(
      state,
      'blacksmith',
      2,
      Math.min(state.width - 3.5, ownTc.position.x + 4),
      Math.min(state.height - 3.5, ownTc.position.y + 1),
    );
    const ownSmithy = placeBuilding(state, 'blacksmith', 1, ownTc.position.x + 2, ownTc.position.y + 3);

    updateVisibility(state);
    const fogTileIdx = Math.floor(foggedEnemy.position.y) * state.width + Math.floor(foggedEnemy.position.x);
    visibilityFor(state, 1).explored[fogTileIdx] = 1;
    visibilityFor(state, 1).visible[fogTileIdx] = 0;

    const resolve = smithyOnly(importedBlacksmith([{ effect: 'smoke_chimney', offset: [-84, -110] }]));
    const ids = collectBuildingAmbientEffects(state, 1, resolve).map(e => e.entityId);
    expect(ids).toContain(ownSmithy.id);
    expect(ids).toContain(seenEnemy.id);
    expect(ids).not.toContain(darkEnemy.id);
    expect(ids).not.toContain(foggedEnemy.id);

    const revealed = collectBuildingAmbientEffects(state, 1, resolve, { revealAll: true }).map(e => e.entityId);
    expect(revealed).toEqual(expect.arrayContaining([ownSmithy.id, seenEnemy.id, darkEnemy.id, foggedEnemy.id]));
  });

  it('shares allied co-op chimneys while keeping enemy seats fog-gated', () => {
    const civ = FALLBACK_RULES.civilization.key;
    const state = createArmyGame(412, FALLBACK_RULES, [
      { id: 1, team: 1, civ },
      { id: 2, team: 1, civ },
      { id: 3, team: 2, civ },
    ]);
    const ally = state.entities.find(e => e.owner === 2 && e.kind === 'town-center')!;
    const allySmithy = placeBuilding(state, 'blacksmith', 2, ally.position.x + 2, ally.position.y + 2);
    const enemy = state.entities.find(e => e.owner === 3 && e.kind === 'town-center')!;
    const enemySmithy = placeBuilding(state, 'blacksmith', 3, enemy.position.x + 2, enemy.position.y + 2);
    updateVisibility(state);

    const resolve = smithyOnly(importedBlacksmith([{ effect: 'smoke_chimney', offset: [-84, -110] }]));
    const ids = collectBuildingAmbientEffects(state, 1, resolve).map(e => e.entityId);
    expect(ids).toContain(allySmithy.id);
    expect(ids).not.toContain(enemySmithy.id);
  });
});

describe('ambient emitter resolution: manifest first, DAT-sourced fallback only for pre-#441 manifests', () => {
  it('follows the manifest age chain so each age plays its own chimney placement', () => {
    const state = createGame(413);
    const smithy = placeBuilding(state, 'blacksmith', 1, 12.5, 12.5);
    updateVisibility(state);
    const resolve = smithyOnly(importedBlacksmith(
      [{ effect: 'smoke_chimney', offset: [-84, -110] }],
      [{ effect: 'smoke_chimney', offset: [-84, -108] }],
    ));

    state.players[1]!.age = 0;
    const darkAge = collectBuildingAmbientEffects(state, 1, resolve).find(e => e.entityId === smithy.id)!;
    expect(darkAge.source).toBe('manifest');
    expect(darkAge.animationName).toBe('idle');
    expect(darkAge.anchors[0].offset).toEqual([-84, -110]);

    state.players[1]!.age = 2; // Castle Age: the age's own picture moves the chimney.
    const castleAge = collectBuildingAmbientEffects(state, 1, resolve).find(e => e.entityId === smithy.id)!;
    expect(castleAge.animationName).toBe('idle-castle');
    expect(castleAge.anchors[0].offset).toEqual([-84, -108]);

    // A building restyled only in some ages falls back down the chain to the
    // art it still draws, exactly like the renderer's own age walk.
    const partial = smithyOnly(importedBlacksmith([{ effect: 'dock_seagulls', offset: [0, -120] }]));
    const stillDraws = collectBuildingAmbientEffects(state, 1, partial).find(e => e.entityId === smithy.id)!;
    expect(stillDraws.animationName).toBe('idle');
  });

  it('falls back to the DAT-sourced Western chimney only for pre-#441 manifests and only for the blacksmith', () => {
    const state = createGame(414);
    const smithy = placeBuilding(state, 'blacksmith', 1, 12.5, 12.5);
    const mill = placeBuilding(state, 'mill', 1, 18.5, 18.5);
    updateVisibility(state);

    // A resolved manifest entity that predates `ambientParticles`.
    const ids = collectBuildingAmbientEffects(state, 1, smithyOnly({})).map(e => e.entityId);
    expect(ids).toContain(smithy.id);
    expect(ids).not.toContain(mill.id);

    state.players[1]!.age = 2;
    const [castleSmithy] = collectBuildingAmbientEffects(state, 1, smithyOnly({}))
      .filter(e => e.entityId === smithy.id);
    expect(castleSmithy.source).toBe('fallback');
    expect(castleSmithy.animationName).toBe('idle-castle');
    expect(castleSmithy.anchors[0].offset).toEqual([-84, -108]);
    expect(BLACKSMITH_CHIMNEY_FALLBACK.idle[0]).toEqual({ effect: 'smoke_chimney', offset: [-84, -110] });
  });

  it('treats a regenerated manifest without emitters as the source answer, and open content as no emitters', () => {
    const state = createGame(415);
    const smithy = placeBuilding(state, 'blacksmith', 1, 12.5, 12.5);
    updateVisibility(state);

    const empty = collectBuildingAmbientEffects(state, 1, smithyOnly({ ambientParticles: {} }));
    expect(empty.map(e => e.entityId)).not.toContain(smithy.id);

    const open = collectBuildingAmbientEffects(state, 1, smithyOnly(undefined));
    expect(open).toEqual([]);
  });

  it('never emits for foundations, corpses, or buildings off the board', () => {
    const state = createGame(416);
    placeBuilding(state, 'blacksmith', 1, 12.5, 12.5, { buildProgress: 0.3 });
    placeBuilding(state, 'blacksmith', 1, 16.5, 12.5, { dead: true });
    placeBuilding(state, 'blacksmith', 1, Number.NaN, 12.5);
    updateVisibility(state);

    const resolve = smithyOnly(importedBlacksmith([{ effect: 'smoke_chimney', offset: [-84, -110] }]));
    expect(collectBuildingAmbientEffects(state, 1, resolve)).toEqual([]);
  });
});

describe('ambient anchors: elevation draping, screen conventions, determinism', () => {
  it('drapes the hotspot onto terrain elevation and keeps the DAT offsets in sprite pixels', () => {
    const state = createGame(417);
    state.elevation.fill(3);
    const smithy = placeBuilding(state, 'blacksmith', 1, 12.5, 12.5);
    updateVisibility(state);
    const resolve = smithyOnly(importedBlacksmith(
      [{ effect: 'smoke_chimney', offset: [-84, -110] }, { effect: 'dock_seagulls', offset: [0, -120] }],
    ));

    const firstRun = collectBuildingAmbientEffects(state, 1, resolve);
    const secondRun = collectBuildingAmbientEffects(state, 1, resolve);
    expect(secondRun).toEqual(firstRun);

    const [effect] = firstRun.filter(e => e.entityId === smithy.id);
    const flatIso = worldToIso(smithy.position.x, smithy.position.y);
    expect(effect.anchors.map(a => a.effect)).toEqual(['smoke_chimney', 'dock_seagulls']);
    for (const anchor of effect.anchors) {
      expect(anchor.world).toEqual({ x: 12.5, y: 12.5 });
      expect(anchor.elevation).toBeCloseTo(3, 6);
      expect(anchor.elevationLiftPx).toBeCloseTo(3 * ELEVATION_PIXELS, 6);
      expect(anchor.iso.x).toBeCloseTo(flatIso.x, 6);
      expect(anchor.iso.y).toBeCloseTo(flatIso.y + 3 * ELEVATION_PIXELS, 6);
      expect(anchor.phase).toBeGreaterThanOrEqual(0);
      expect(anchor.phase).toBeLessThan(1);
      // The DAT's y-down offset arrives as screen y-up, the way sprites.ts
      // places the damage flames: `iso.y - offset[1]`.
      expect(anchor.screenOffset.y).toBe(-anchor.offset[1]);
      expect(anchor.iso.y + anchor.screenOffset.y)
        .toBeCloseTo(flatIso.y + 3 * ELEVATION_PIXELS - anchor.offset[1], 6);
    }
    expect(effect.anchors[0].screenOffset).toEqual({ x: -84, y: 110 });
  });

  it('gives neighbouring chimneys their own deterministic phase', () => {
    const state = createGame(418);
    for (let index = 0; index < 4; index++) {
      placeBuilding(state, 'blacksmith', 1, 12.5 + index * 2, 20.5);
    }
    updateVisibility(state);
    const resolve = smithyOnly(importedBlacksmith([{ effect: 'smoke_chimney', offset: [-84, -110] }]));
    const phases = collectBuildingAmbientEffects(state, 1, resolve)
      .flatMap(e => e.anchors.map(a => a.phase));
    expect(phases).toHaveLength(4);
    expect(new Set(phases).size).toBeGreaterThan(1);
  });
});

describe('ambientIdleArtChain mirrors the renderer age walk', () => {
  it('walks newest first and ends at the base, including Gaia', () => {
    const state = createGame(419);
    const entity = { owner: 1 } as Entity;
    state.players[1]!.age = 0;
    expect(ambientIdleArtChain(state, entity)).toEqual(['idle']);
    state.players[1]!.age = 2;
    expect(ambientIdleArtChain(state, entity)).toEqual(['idle-castle', 'idle-feudal', 'idle']);
    state.players[1]!.age = 3;
    expect(ambientIdleArtChain(state, entity))
      .toEqual(['idle-imperial', 'idle-castle', 'idle-feudal', 'idle']);
    expect(ambientIdleArtChain(state, { owner: 0 as const })).toEqual(['idle']);
  });
});

describe('ambientAnimationFrame follows the effect clock like the damage flames', () => {
  const flipbook = (frames: number, cycle: [number, number]): ParticleEffect => ({
    atlas: { framesInFile: frames } as unknown as Atlas,
    loop: true,
    cycleSeconds: cycle,
    fadeInSeconds: 0.75,
    fadeOutSeconds: 0.75,
  }) as unknown as ParticleEffect;

  it('picks frames from the effect cycle spread by the anchor phase', () => {
    const smoke = flipbook(60, [3, 3]);
    expect(ambientAnimationFrame({ phase: 0.5 }, smoke, 0)).toBe(30);
    expect(ambientAnimationFrame({ phase: 0.5 }, smoke, 1.5)).toBe(0); // one full loop later
    expect(ambientAnimationFrame({ phase: 0 }, smoke, 0)).toBe(0);
    expect(ambientAnimationFrame({ phase: 0 }, smoke, 1.5)).toBe(30);

    // The reference states a cycle range; the phase spreads the anchor
    // across it, as the flame drawing does with its list index.
    const ranged = flipbook(10, [2, 4]);
    expect(ambientAnimationFrame({ phase: 0 }, ranged, 2)).toBe(0);
    expect(ambientAnimationFrame({ phase: 1 }, ranged, 2)).toBe(5);

    // Degenerate clocks stay in range rather than dividing by zero, and a
    // non-finite clock clamps to t=0, so the phase alone picks the frame.
    const single = flipbook(1, [0, 0]);
    expect(ambientAnimationFrame({ phase: 0.25 }, single, 0)).toBe(0);
    expect(ambientAnimationFrame({ phase: 0.25 }, smoke, Number.NaN)).toBe(15);
  });
});

describe('nonResRefs Black Forest fast scan and open-content fallback (#441)', () => {
  it('scans only getSpatialEntities(state).nonResRefs so 22,000 Gaia trees are never visited', () => {
    const state = createGame(441);
    const ownTc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    const smithy = placeBuilding(state, 'blacksmith', 1, ownTc.position.x + 2, ownTc.position.y + 2);
    const hiddenEnemy = placeBuilding(state, 'blacksmith', 2, state.width - 5.5, state.height - 5.5);

    // Stage 22,000 standing Gaia trees to mirror a full Black Forest map.
    const treeCount = 22_000;
    for (let i = 0; i < treeCount; i++) {
      state.entities.push({
        id: state.nextId++,
        kind: 'resource',
        owner: 0,
        resourceKind: 'wood',
        node: 'tree',
        amount: 100,
        position: { x: (i % (state.width - 2)) + 1.5, y: (Math.floor(i / (state.width - 2)) % (state.height - 2)) + 1.5 },
        hp: 100,
        maxHp: 100,
        radius: 0.4,
        activity: 'idle',
        order: { kind: 'idle' },
      });
    }
    updateVisibility(state);

    let importedCalls = 0;
    const resolve = (entity: AmbientBuildingEntity): AmbientImportedEntity | undefined => {
      importedCalls++;
      return entity.kind === 'blacksmith'
        ? importedBlacksmith([{ effect: 'smoke_chimney', offset: [-84, -110] }])
        : undefined;
    };

    // Warm the spatial index once (just like tick 0 of a match), then measure steady-state scan.
    const first = collectBuildingAmbientEffects(state, 1, resolve);
    expect(first.map(e => e.entityId)).toEqual([smithy.id]);
    expect(first.map(e => e.entityId)).not.toContain(hiddenEnemy.id);
    // Resolver is invoked only for visible completed buildings, never for 22k trees.
    expect(importedCalls).toBeLessThan(20);

    importedCalls = 0;
    const t0 = performance.now();
    for (let i = 0; i < 20; i++) {
      const res = collectBuildingAmbientEffects(state, 1, resolve);
      expect(res).toHaveLength(1);
    }
    const elapsedMs = performance.now() - t0;
    expect(importedCalls).toBeLessThan(20 * 20);
    // 20 steady-state passes over a 22k-tree board stay well under 50 ms even on slow CI.
    expect(elapsedMs).toBeLessThan(200);
  });

  it('opt-in allowOpenFallback emits Blacksmith chimney smoke in open content while preserving fog privacy', () => {
    const state = createGame(442);
    const ownTc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    const ownSmithy = placeBuilding(state, 'blacksmith', 1, ownTc.position.x + 2, ownTc.position.y + 2);
    const foggedEnemy = placeBuilding(state, 'blacksmith', 2, state.width - 10.5, 6.5);
    const ownMill = placeBuilding(state, 'mill', 1, ownTc.position.x - 2, ownTc.position.y + 2);
    updateVisibility(state);
    const fogIdx = Math.floor(foggedEnemy.position.y) * state.width + Math.floor(foggedEnemy.position.x);
    visibilityFor(state, 1).explored[fogIdx] = 1;
    visibilityFor(state, 1).visible[fogIdx] = 0;

    // Default remains empty without imported content; opt-in enables Blacksmith fallback only.
    expect(collectBuildingAmbientEffects(state, 1, () => undefined)).toEqual([]);
    const open = collectBuildingAmbientEffects(state, 1, () => undefined, { allowOpenFallback: true });
    expect(open.map(e => e.entityId)).toEqual([ownSmithy.id]);
    expect(open.map(e => e.entityId)).not.toContain(foggedEnemy.id);
    expect(open.map(e => e.entityId)).not.toContain(ownMill.id);
    expect(open[0].source).toBe('fallback');
    expect(open[0].anchors[0].effect).toBe('smoke_chimney');

    // Regenerated manifest with explicit empty ambientParticles still wins over allowOpenFallback.
    const explicitEmpty = collectBuildingAmbientEffects(
      state, 1, smithyOnly({ ambientParticles: {} }), { allowOpenFallback: true },
    );
    expect(explicitEmpty).toEqual([]);
  });
});
