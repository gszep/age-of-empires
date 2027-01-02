import { describe, expect, it } from 'vitest';
import { playerFor, visibilityFor } from './army-teams';
import { FALLBACK_RULES, LAND_RESTRICTION, rulesFromManifest, type ContentManifest, type GameRules } from './data';
import { addNode, applyCommand, createGame, isFelledTree, placementLegal, stepGame } from './game';
import { TERRAIN_FOREST } from './mapgen';
import { entityGrid, solidPilesFor, terrainLayer } from './nav';
import type { BuildingKind, Entity, GameState, PlayerId } from './types';
import {
  evaluatePlacementGhost,
  evaluateWallDragPreview,
  GHOST_ILLEGAL_TINT,
  GHOST_LEGAL_TINT,
} from '../view/build-ghost';
import type { ContentAssets } from '../view/assets';
import { createEntityView, updateEntityView } from '../view/sprites';
import { createStaticResources } from '../view/static-resources';
import { addTextures, atlas, fakeAssets } from '../view/test-helpers/sprite-assets';

function incaSettlementManifest(): ContentManifest {
  const civilization = { ...structuredClone(FALLBACK_RULES.civilization), key: 'britons' };
  const entity = { hitPoints: 600, collision: [1, 1] as [number, number], lineOfSight: 6 };
  return {
    civilization,
    entities: {},
    civilizations: {
      inca: {
        civilization: { ...civilization, key: 'inca' },
        entities: {
          settlement: {
            ...entity,
            id: 2556,
            category: 'building',
            hillMode: 3,
            cost: { wood: 100 },
            build: { builderId: 83, seconds: 0.1, button: 2 },
            popSupport: 5,
            accepts: ['wood', 'gold', 'stone'],
          },
        },
      },
    },
  };
}

function flatArena(
  seed = 452,
  rules: GameRules = FALLBACK_RULES,
  civilizations?: { 1: string; 2: string },
): GameState {
  const state = createGame(seed, rules, civilizations);
  state.entities = state.entities.filter(e => e.owner !== 0);
  state.terrain.fill(0);
  state.elevation.fill(0);
  const tc1 = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
  const tc2 = state.entities.find(e => e.owner === 2 && e.kind === 'town-center')!;
  tc1.position = { x: 20, y: 20 };
  tc2.position = { x: 100, y: 100 };
  const vils = state.entities.filter(e => e.owner === 1 && e.kind === 'villager');
  for (let i = 0; i < vils.length; i++) {
    vils[i].position = { x: 47 - i, y: 50 };
  }
  const millRules = state.rules.buildings.mill;
  const mill: Entity = {
    id: state.nextId++,
    kind: 'mill',
    owner: 1,
    position: { x: 26, y: 20 },
    hp: millRules.hp,
    maxHp: millRules.hp,
    radius: millRules.radius,
    activity: 'idle',
    order: { kind: 'idle' },
  };
  state.entities.push(mill);
  Object.assign(playerFor(state, 1), { age: 2, food: 2000, wood: 2000, gold: 2000, stone: 2000, populationCap: 50 });
  visibilityFor(state, 1).visible.fill(1);
  visibilityFor(state, 1).explored.fill(1);
  return state;
}

function fellWithVillager(state: GameState, villager: Entity, tree: Entity): void {
  const fullWood = state.rules.nodes.tree.amount;
  expect(tree.amount).toBe(fullWood);
  expect(applyCommand(state, {
    kind: 'order',
    player: villager.owner as PlayerId,
    entityIds: [villager.id],
    target: tree.position,
    targetId: tree.id,
  })).toEqual({ ok: true });
  for (let i = 0; i < 300 && tree.amount === fullWood; i++) {
    stepGame(state);
  }
  expect(tree.amount).toBeLessThan(fullWood);
  expect(tree.amount).toBeGreaterThan(0);
  expect(tree.dead).toBeFalsy();
}

function makeTreeAssets(): ContentAssets {
  const assets = fakeAssets();
  const still = { frames: 1, directions: 1, frameSeconds: 0, mirroringMode: 0 };
  addTextures(assets.textures, ['tree-oak/idle.png', 'tree-oak/death.png', 'tree-oak/decay.png']);
  assets.entities['tree-oak'] = {
    category: 'resource',
    animations: { idle: still, death: still, decay: still },
    atlases: {
      idle: atlas('tree-oak/idle.png'),
      death: atlas('tree-oak/death.png'),
      decay: atlas('tree-oak/decay.png'),
    },
  };
  return assets;
}

describe('building placement over felled trees (#452)', () => {
  it('blocks standing uncut trees and allows House, Lumber Camp, Farm, Wall, Gate, Town Center, and Settlement once felled (including on forest terrain)', () => {
    const state = flatArena(4521);
    const [chopper, builder] = state.entities.filter(e => e.owner === 1 && e.kind === 'villager');
    const site = { x: 50.5, y: 50.5 };
    for (let y = 48; y <= 52; y++) {
      for (let x = 48; x <= 52; x++) {
        state.terrain[y * state.width + x] = TERRAIN_FOREST;
      }
    }
    const tree = addNode(state, 'tree', site);
    chopper.position = { x: 49.5, y: 50.5 };
    builder.position = { x: 46, y: 50 };

    const buildings: readonly BuildingKind[] = [
      'house',
      'lumber-camp',
      'farm',
      'palisade-wall',
      'palisade-gate',
      'town-center',
    ];

    expect(isFelledTree(state, tree)).toBe(false);
    for (const kind of buildings) {
      expect(placementLegal(state, kind, site, 'x', 1), `uncut ${kind}`).toEqual({
        ok: false,
        reason: `placement overlaps resource ${tree.id}`,
      });
      const ghost = evaluatePlacementGhost(state, 1, kind, site, 'x');
      expect(ghost.legal, `uncut ghost ${kind}`).toBe(false);
      expect(ghost.tint, `uncut ghost tint ${kind}`).toBe(GHOST_ILLEGAL_TINT);
      expect(applyCommand(state, {
        kind: 'build',
        player: 1,
        builderIds: [builder.id],
        building: kind,
        target: site,
      }).ok, `uncut build ${kind}`).toBe(false);
    }
    expect(tree.dead).toBeFalsy();
    expect(tree.amount).toBe(state.rules.nodes.tree.amount);

    // Have a villager chop the tree down into a felled log on the ground.
    fellWithVillager(state, chopper, tree);
    expect(isFelledTree(state, tree)).toBe(true);

    for (const kind of buildings) {
      expect(placementLegal(state, kind, site, 'x', 1), `felled ${kind}`).toEqual({ ok: true });
      const ghost = evaluatePlacementGhost(state, 1, kind, site, 'x');
      expect(ghost, `felled ghost ${kind}`).toEqual({ legal: true, tint: GHOST_LEGAL_TINT });
    }
    expect(placementLegal(state, 'palisade-gate', site, 'y', 1)).toEqual({ ok: true });

    const wallPreview = evaluateWallDragPreview(state, 1, 'palisade-wall', [
      { x: 49.5, y: 50.5 },
      site,
      { x: 51.5, y: 50.5 },
    ]);
    expect(wallPreview.every(tile => tile.legal && tile.tint === GHOST_LEGAL_TINT)).toBe(true);

    // Verify Inca Settlement too (standing blocks, felled allows & clears).
    const incaRules = rulesFromManifest(incaSettlementManifest());
    const incaState = flatArena(4522, incaRules, { 1: 'inca', 2: 'britons' });
    const incaBuilder = incaState.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
    const incaTree = addNode(incaState, 'tree', site);
    expect(placementLegal(incaState, 'settlement', site, 'x', 1).ok).toBe(false);
    incaTree.amount = incaState.rules.nodes.tree.amount - 1;
    expect(placementLegal(incaState, 'settlement', site, 'x', 1)).toEqual({ ok: true });
    expect(applyCommand(incaState, {
      kind: 'build',
      player: 1,
      builderIds: [incaBuilder.id],
      building: 'settlement',
      target: site,
    })).toEqual({ ok: true });
    expect(incaTree.dead).toBe(true);
    expect(incaTree.amount).toBe(0);
    expect(incaTree.decayTicks).toBe(0);
  });

  it('clears all overlapping felled trees without granting free wood, invalidates caches, and leaves nearby trees untouched', () => {
    const state = flatArena(4523);
    const builder = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
    builder.position = { x: 48, y: 51 };

    // House at (51, 51) covers [50, 52] x [50, 52].
    const felledA = addNode(state, 'tree', { x: 50.5, y: 50.5 });
    felledA.amount = 85;
    const felledB = addNode(state, 'tree', { x: 51.5, y: 51.5 });
    felledB.amount = 40;
    // Nearby felled and standing trees outside the footprint must stay untouched.
    const nearbyFelled = addNode(state, 'tree', { x: 53.5, y: 51.5 });
    nearbyFelled.amount = 60;
    const nearbyStanding = addNode(state, 'tree', { x: 49.5, y: 50.5 });

    // Warm visibility memory and solid piles before building.
    stepGame(state);
    expect(visibilityFor(state, 1).memory[felledA.id]).toBeDefined();
    expect(solidPilesFor(state).some(p => p.id === felledA.id)).toBe(true);
    expect(solidPilesFor(state).some(p => p.id === felledB.id)).toBe(true);

    const woodBefore = playerFor(state, 1).wood;
    const houseWoodCost = state.rules.buildings.house.cost.wood;

    expect(applyCommand(state, {
      kind: 'build',
      player: 1,
      builderIds: [builder.id],
      building: 'house',
      target: { x: 51, y: 51 },
    })).toEqual({ ok: true });

    // Exact building cost charged — zero free wood granted from the cleared logs.
    expect(playerFor(state, 1).wood).toBe(woodBefore - houseWoodCost);

    // Overlapping felled trees are immediately dead, empty, and expired (no stump lingering).
    expect(felledA.dead).toBe(true);
    expect(felledA.amount).toBe(0);
    expect(felledA.decayTicks).toBe(0);
    expect(felledB.dead).toBe(true);
    expect(felledB.amount).toBe(0);
    expect(felledB.decayTicks).toBe(0);

    // Nearby trees outside the footprint are completely untouched.
    expect(nearbyFelled.dead).toBeFalsy();
    expect(nearbyFelled.amount).toBe(60);
    expect(nearbyStanding.dead).toBeFalsy();
    expect(nearbyStanding.amount).toBe(state.rules.nodes.tree.amount);

    // Solid-pile cache immediately excludes cleared felled trees.
    const pilesAfter = solidPilesFor(state);
    expect(pilesAfter.some(p => p.id === felledA.id)).toBe(false);
    expect(pilesAfter.some(p => p.id === felledB.id)).toBe(false);
    expect(pilesAfter.some(p => p.id === nearbyFelled.id)).toBe(true);
    expect(pilesAfter.some(p => p.id === nearbyStanding.id)).toBe(true);

    // Next tick sweeps cleared trees out of state.entities and drops fog memory.
    stepGame(state);
    expect(state.entities.some(e => e.id === felledA.id || e.id === felledB.id)).toBe(false);
    expect(visibilityFor(state, 1).memory[felledA.id]).toBeUndefined();
    expect(visibilityFor(state, 1).memory[felledB.id]).toBeUndefined();

    // Builder finishes constructing the house cleanly.
    const house = state.entities.find(e => e.owner === 1 && e.kind === 'house')!;
    for (let i = 0; i < 1200 && house.buildProgress !== undefined; i++) stepGame(state);
    expect(house.buildProgress).toBeUndefined();
    expect(house.hp).toBe(house.maxHp);
  });

  it('lets an active lumberjack cleanly retarget when another villager builds over its felled tree', () => {
    const state = flatArena(4524);
    const [lumberjack, builder] = state.entities.filter(e => e.owner === 1 && e.kind === 'villager');

    const felledTree = addNode(state, 'tree', { x: 50.5, y: 50.5 });
    const backupTree = addNode(state, 'tree', { x: 53.5, y: 50.5 });
    lumberjack.position = { x: 51.4, y: 50.5 };
    builder.position = { x: 48, y: 50 };

    fellWithVillager(state, lumberjack, felledTree);
    expect(lumberjack.order).toEqual({ kind: 'gather', targetId: felledTree.id });

    // Place a 2x2 house centered at (50, 50), overlapping felledTree at (50.5, 50.5).
    expect(applyCommand(state, {
      kind: 'build',
      player: 1,
      builderIds: [builder.id],
      building: 'house',
      target: { x: 50, y: 50 },
    })).toEqual({ ok: true });
    expect(felledTree.dead).toBe(true);

    for (let i = 0; i < 300; i++) stepGame(state);

    expect(lumberjack.dead).toBeFalsy();
    expect(Number.isFinite(lumberjack.position.x)).toBe(true);
    expect(Number.isFinite(lumberjack.position.y)).toBe(true);
    expect(lumberjack.order).not.toEqual({ kind: 'gather', targetId: felledTree.id });
    expect(backupTree.amount).toBeLessThan(state.rules.nodes.tree.amount);
  });

  it('lets an active lumberjack cleanly bank carried wood and idle when no other trees remain', () => {
    const state = flatArena(4525);
    const [lumberjack, builder] = state.entities.filter(e => e.owner === 1 && e.kind === 'villager');
    const campRules = state.rules.buildings['lumber-camp'];
    state.entities.push({
      id: state.nextId++,
      kind: 'lumber-camp',
      owner: 1,
      position: { x: 46, y: 50 },
      hp: campRules.hp,
      maxHp: campRules.hp,
      radius: campRules.radius,
      activity: 'idle',
      order: { kind: 'idle' },
    });

    const felledTree = addNode(state, 'tree', { x: 50.5, y: 50.5 });
    lumberjack.position = { x: 49.5, y: 50.5 };
    builder.position = { x: 53, y: 51 };

    fellWithVillager(state, lumberjack, felledTree);
    const carriedBefore = lumberjack.carrying?.amount ?? 0;
    expect(carriedBefore).toBeGreaterThan(0);

    // Place a house centered at (51, 51) overlapping felledTree while lumberjack is right beside it.
    expect(applyCommand(state, {
      kind: 'build',
      player: 1,
      builderIds: [builder.id],
      building: 'house',
      target: { x: 51, y: 51 },
    })).toEqual({ ok: true });
    const woodAfterBuild = playerFor(state, 1).wood;

    for (let i = 0; i < 400; i++) stepGame(state);

    expect(lumberjack.dead).toBeFalsy();
    expect(lumberjack.carrying).toBeUndefined();
    expect(lumberjack.order).toEqual({ kind: 'idle' });
    expect(lumberjack.activity).toBe('idle');
    expect(playerFor(state, 1).wood).toBe(woodAfterBuild + carriedBefore);
  });

  it('keeps partially gathered gold, stone, and berries blocked and never clears felled trees on rejected builds', () => {
    const state = flatArena(4526);
    const builder = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;

    const gold = addNode(state, 'gold', { x: 40.5, y: 40.5 });
    gold.amount = 100;
    const stone = addNode(state, 'stone', { x: 46.5, y: 40.5 });
    stone.amount = 100;
    const berries = addNode(state, 'berries', { x: 52.5, y: 40.5 });
    berries.amount = 50;

    for (const node of [gold, stone, berries]) {
      expect(isFelledTree(state, node)).toBe(false);
      expect(placementLegal(state, 'house', node.position, 'x', 1).ok).toBe(false);
      expect(applyCommand(state, {
        kind: 'build',
        player: 1,
        builderIds: [builder.id],
        building: 'house',
        target: node.position,
      }).ok).toBe(false);
      expect(node.dead).toBeFalsy();
    }

    // Overlapping both a felled tree and a standing uncut tree must reject and preserve the felled tree.
    const felled = addNode(state, 'tree', { x: 60.5, y: 50.5 });
    felled.amount = 50;
    const standing = addNode(state, 'tree', { x: 61.5, y: 50.5 });
    expect(placementLegal(state, 'house', { x: 61, y: 50.5 }, 'x', 1)).toEqual({
      ok: false,
      reason: `placement overlaps resource ${standing.id}`,
    });
    expect(applyCommand(state, {
      kind: 'build',
      player: 1,
      builderIds: [builder.id],
      building: 'house',
      target: { x: 61, y: 50.5 },
    }).ok).toBe(false);
    expect(felled.dead).toBeFalsy();
    expect(felled.amount).toBe(50);

    // Insufficient wood rejects without clearing the felled tree.
    playerFor(state, 1).wood = 0;
    expect(applyCommand(state, {
      kind: 'build',
      player: 1,
      builderIds: [builder.id],
      building: 'house',
      target: { x: 59.5, y: 50.5 },
    }).ok).toBe(false);
    expect(felled.dead).toBeFalsy();
    expect(felled.amount).toBe(50);
  });

  it('works identically on the spatial large-map path (>128 entities) on Black Forest and keeps nav/solid caches coherent', () => {
    const state = createGame(452, FALLBACK_RULES, undefined, 'black-forest');
    expect(state.entities.length).toBeGreaterThan(500);
    const builder = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
    const forestTree = state.entities.find(e =>
      !e.dead
      && e.kind === 'resource'
      && e.resourceKind === 'wood'
      && state.terrain[Math.floor(e.position.y) * state.width + Math.floor(e.position.x)] === TERRAIN_FOREST
      && state.entities.every(other => other === e || other.dead
        || (other.kind !== 'resource' && other.kind !== 'town-center')
        || Math.abs(other.position.x - e.position.x) >= 1
        || Math.abs(other.position.y - e.position.y) >= 1),
    )!;
    expect(forestTree).toBeDefined();

    // Warm nav and solid caches before felling/building.
    const land = terrainLayer(state, LAND_RESTRICTION, 1);
    expect(solidPilesFor(state).some(p => p.id === forestTree.id)).toBe(true);
    expect(entityGrid(state, undefined, 1, land).blocked.length).toBe(state.width * state.height);

    // Standing forest tree blocks palisade-wall.
    expect(placementLegal(state, 'palisade-wall', forestTree.position, 'x', 1).ok).toBe(false);

    // Once felled, palisade-wall is legal on the forest tile and clears the tree.
    forestTree.amount = state.rules.nodes.tree.amount - 1;
    expect(placementLegal(state, 'palisade-wall', forestTree.position, 'x', 1)).toEqual({ ok: true });
    expect(applyCommand(state, {
      kind: 'build',
      player: 1,
      builderIds: [builder.id],
      building: 'palisade-wall',
      target: forestTree.position,
    })).toEqual({ ok: true });

    expect(forestTree.dead).toBe(true);
    expect(forestTree.amount).toBe(0);
    expect(forestTree.decayTicks).toBe(0);
    expect(solidPilesFor(state).some(p => p.id === forestTree.id)).toBe(false);

    const cachedGrid = entityGrid(state, undefined, 1, land);
    const uncachedGrid = entityGrid(state, -1, 1, land);
    expect(cachedGrid.blocked).toEqual(uncachedGrid.blocked);
    expect(cachedGrid.solidOnly).toEqual(uncachedGrid.solidOnly);

    stepGame(state);
    expect(state.entities.some(e => e.id === forestTree.id)).toBe(false);
  });

  it('clears felled trees under oriented gates (orientation y) and immediately hides them in StaticResourceLayer and EntityView', () => {
    const state = flatArena(4527);
    const builder = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
    const felled = addNode(state, 'tree', { x: 50.5, y: 51.5 });
    const standing = addNode(state, 'tree', { x: 58.5, y: 58.5 });
    const assets = makeTreeAssets();

    const layer = createStaticResources(state, assets);
    try {
      expect(layer.handlesLive(state, felled)).toBe(true);
      expect(layer.handlesLive(state, standing)).toBe(true);

      // Fell the tree: leaves GPU static batch and renders as a felled log on EntityView.
      felled.amount = state.rules.nodes.tree.amount - 5;
      expect(layer.handlesLive(state, felled)).toBe(false);
      expect(layer.sync(state, assets, 1, false)).toBe(false);

      const entityView = createEntityView(assets, felled);
      updateEntityView(entityView, assets, state, felled, 0);
      expect(entityView.animationState).toBe('tree-oak/death');
      expect(entityView.body.mesh.visible).toBe(true);

      // Place a y-oriented palisade gate at (50.5, 51) (footprint {x: 0.5, y: 1} covers y in [50, 52]).
      expect(placementLegal(state, 'palisade-gate', { x: 50.5, y: 51 }, 'y', 1)).toEqual({ ok: true });
      expect(applyCommand(state, {
        kind: 'build',
        player: 1,
        builderIds: [builder.id],
        building: 'palisade-gate',
        target: { x: 50.5, y: 51 },
        orientation: 'y',
      })).toEqual({ ok: true });

      expect(felled.dead).toBe(true);
      expect(felled.amount).toBe(0);
      expect(felled.decayTicks).toBe(0);
      expect(layer.handlesLive(state, felled)).toBe(false);

      // EntityView (both imported and open fallback) immediately hides the cleared tree — no stump!
      updateEntityView(entityView, assets, state, felled, 1);
      expect(entityView.body.mesh.visible).toBe(false);
      expect(entityView.shadow.mesh.visible).toBe(false);

      const fallbackView = createEntityView(undefined, felled);
      updateEntityView(fallbackView, undefined, state, felled, 1);
      expect(fallbackView.body.mesh.visible).toBe(false);
    } finally {
      layer.dispose();
    }
  });
});
