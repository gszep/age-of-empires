import { readFileSync } from 'node:fs';
import * as THREE from 'three/webgpu';
import { describe, expect, it } from 'vitest';
import { applyCommand, createGame, gameTimeSeconds, placementLegal, stepGame } from '../sim/game';
import { FALLBACK_RULES, TICKS_PER_SECOND } from '../sim/data';
import { updateVisibility } from '../sim/visibility';
import type { Entity, GameState } from '../sim/types';
import { buildingShadowPass } from './building-shadows';
import { createFog } from './world';
import { GROUND_FOG_ORDER } from './render-order';
import {
  FALLOW_FARM_FALLBACK_TINT, FALLOW_FARM_SLOT, createEntityView, farmTerrainSlot,
  fallowFarmTerrainSlot, updateEntityView,
} from './sprites';
import {
  FALLOW_FARM_SECONDS, FallowFarmTracker, fallowFarmEntity, isDepletedFarm,
} from './fallow-farms';
import { contextTargets, pickTarget } from './selection';
import { createCueWatcher, pollCues, RESEED_GRACE } from './cues';
import { fillScatter } from './scatter';
import { fakeAssets } from './test-helpers/sprite-assets';
import { playerFor, visibilityFor } from '../sim/army-teams';

function farmAssets(withDeadTerrain = false) {
  const assets = fakeAssets();
  const slot = (terrainId: number, image: string) => ({
    terrainId, blendType: 1, image, texture: image, name: image,
    blendPriority: 180, dimensions: [3, 3] as [number, number], minimapColor: [0, 0, 0] as [number, number, number],
  });
  assets.terrain = {
    ground: { ...slot(0, 'g_grs'), blendType: 0, dimensions: [10, 10] },
    farm: { ...slot(7, 'g_fm1'), dimensions: [6, 6] },
    'farm-construction': slot(29, 'g_fc1'),
    'farm-construction-2': slot(30, 'g_fc2'),
    'farm-construction-3': slot(31, 'g_fc3'),
    ...(withDeadTerrain ? { [FALLOW_FARM_SLOT]: { ...slot(8, 'g_fm2'), dimensions: [6, 6] } } : {}),
  };
  for (const image of ['g_grs', 'g_fm1', 'g_fc1', 'g_fc2', 'g_fc3', 'g_fm2']) {
    assets.textures.set(image, new THREE.Texture());
  }
  return assets;
}

function flatBoard(seed = 393): GameState {
  const state = createGame(seed);
  state.terrain.fill(0);
  state.elevation.fill(0);
  state.entities = state.entities.filter(e => e.kind === 'town-center' || e.kind === 'villager');
  // A completed Mill per side, clear of every farm offset used below, so farm
  // placement obeys the real format-19 prerequisite (#405).
  for (const owner of [1, 2] as const) {
    const tc = state.entities.find(e => e.owner === owner && e.kind === 'town-center')!;
    const rules = state.rules.buildings.mill;
    state.entities.push({
      id: state.nextId++, kind: 'mill', owner,
      position: { x: tc.position.x + 5.5, y: tc.position.y - 4.5 },
      hp: rules.hp, maxHp: rules.hp, radius: rules.radius, activity: 'idle', order: { kind: 'idle' },
    });
  }
  playerFor(state, 1).wood = 1000;
  playerFor(state, 2).wood = 1000;
  updateVisibility(state);
  return state;
}

/** Build a farm through real public commands, wait for completion, drain to 1 food,
 * and leave the villager actively harvesting it. */
function buildNearlySpentFarm(state: GameState, owner: 1 | 2, offset = { x: 6.5, y: 0.5 }): { farm: Entity; villager: Entity } {
  const tc = state.entities.find(e => e.owner === owner && e.kind === 'town-center')!;
  const villager = state.entities.find(e => e.owner === owner && e.kind === 'villager' && !e.dead)!;
  const target = { x: tc.position.x + offset.x, y: tc.position.y + offset.y };
  villager.position = { x: target.x - 2, y: target.y };
  expect(applyCommand(state, {
    kind: 'build', player: owner, builderIds: [villager.id], building: 'farm', target,
  })).toEqual({ ok: true });
  const farm = state.entities.find(e => e.kind === 'farm' && e.owner === owner && !e.dead
    && Math.hypot(e.position.x - target.x, e.position.y - target.y) < 0.01)!;
  for (let i = 0; i < 4000 && farm.buildProgress !== undefined; i++) stepGame(state);
  expect(farm.buildProgress).toBeUndefined();
  expect(farm.amount).toBeGreaterThan(0);
  farm.amount = 1;
  expect(applyCommand(state, {
    kind: 'order', player: owner, entityIds: [villager.id], target: farm.position, targetId: farm.id,
  })).toEqual({ ok: true });
  return { farm, villager };
}

function patchColors(patch: THREE.Mesh): number[] {
  const materials = Array.isArray(patch.material) ? patch.material : [patch.material];
  return materials.map(m => (m as THREE.MeshBasicMaterial).color.getHex());
}

describe('spent / fallow farm rendering (#393)', () => {
  it('shows a visible tinted fallow patch on real villager depletion and persists past the 3s corpse window', () => {
    const state = flatBoard(393);
    const { farm } = buildNearlySpentFarm(state, 1);
    const tracker = new FallowFarmTracker();
    const assets = farmAssets(false);
    const fog = createFog(state, 1);

    // Still alive before depletion: not tracked as fallow.
    expect(tracker.sync(state, 1, false, gameTimeSeconds(state))).toEqual([]);

    // Step until the farmer actually harvests the last food.
    for (let i = 0; i < 400 && !farm.dead; i++) stepGame(state);
    expect(farm.dead).toBe(true);
    expect(farm.amount).toBe(0);
    expect(farm.hp).toBeGreaterThan(0);
    expect(isDepletedFarm(farm)).toBe(true);

    // Immediately after depletion: tracker yields the fallow plot.
    const depletedAt = gameTimeSeconds(state);
    const plots = tracker.sync(state, 1, false, depletedAt);
    expect(plots).toHaveLength(1);
    expect(plots[0]).toMatchObject({ id: farm.id, x: farm.position.x, y: farm.position.y, radius: farm.radius });

    // Rendered fallow view uses bare furrows with weathered tint, distinct from
    // grown farm and fresh construction, ordered below live farms and ground fog.
    const synthetic = fallowFarmEntity(plots[0]);
    const fallowView = createEntityView(assets, synthetic);
    updateEntityView(fallowView, assets, state, synthetic, depletedAt);
    expect(fallowView.patch).toBeDefined();
    expect(fallowView.patch!.visible).toBe(true);
    expect(fallowView.patchSlot).toBe('farm-construction');
    expect(patchColors(fallowView.patch!)).toEqual([FALLOW_FARM_FALLBACK_TINT]);
    expect(fallowView.patch!.renderOrder).toBeLessThan(fog.mesh.renderOrder);
    expect(fallowView.patch!.renderOrder).toBeLessThan(GROUND_FOG_ORDER);

    const activeFarm: Entity = { ...synthetic, dead: false, amount: 175 };
    const activeView = createEntityView(assets, activeFarm);
    updateEntityView(activeView, assets, state, activeFarm, depletedAt);
    expect(activeView.patchSlot).toBe('farm');
    expect(patchColors(activeView.patch!)).toEqual([0xffffff]);
    expect(fallowView.patch!.renderOrder).toBeLessThan(activeView.patch!.renderOrder);

    // Step past the 3-second sim corpse expiry: dead entity leaves state.entities,
    // yet the view-side fallow plot remains visible!
    for (let i = 0; i < 4 * TICKS_PER_SECOND; i++) stepGame(state);
    expect(state.entities.some(e => e.id === farm.id)).toBe(false);
    expect(tracker.sync(state, 1, false, gameTimeSeconds(state))).toHaveLength(1);

    // Not selectable, not harvestable, not blocking placement.
    expect(pickTarget(contextTargets(state, 1), farm.position, 'selection')).toBeUndefined();
    expect(pickTarget(contextTargets(state, 1), farm.position, 'context')).toBeUndefined();
    expect(placementLegal(state, 'farm', farm.position, 'x', 1)).toEqual({ ok: true });

    // Eventually expires cleanly after the DAT 180-second lifetime.
    expect(tracker.sync(state, 1, false, depletedAt + FALLOW_FARM_SECONDS - 0.1)).toHaveLength(1);
    expect(tracker.sync(state, 1, false, depletedAt + FALLOW_FARM_SECONDS)).toEqual([]);
    fog.dispose();
  });

  it('prefers owned farm-dead terrain untinted when imported', () => {
    const state = flatBoard(394);
    const { farm } = buildNearlySpentFarm(state, 1);
    for (let i = 0; i < 400 && !farm.dead; i++) stepGame(state);

    const withDead = farmAssets(true);
    expect(fallowFarmTerrainSlot(withDead.terrain)).toBe(FALLOW_FARM_SLOT);
    expect(farmTerrainSlot(farm, withDead.terrain)).toBe(FALLOW_FARM_SLOT);

    const view = createEntityView(withDead, farm);
    updateEntityView(view, withDead, state, farm, gameTimeSeconds(state));
    expect(view.patch!.visible).toBe(true);
    expect(view.patchSlot).toBe(FALLOW_FARM_SLOT);
    expect(patchColors(view.patch!)).toEqual([0xffffff]);
  });

  it('leaves NO fallow plot when a completed or unfinished farm is deleted or destroyed in combat', () => {
    const state = flatBoard(395);
    const assets = farmAssets(false);
    const tracker = new FallowFarmTracker();

    // 1) Completed farm deleted via Delete key.
    const { farm: deletedFarm } = buildNearlySpentFarm(state, 1, { x: 6.5, y: 0.5 });
    deletedFarm.amount = 120;
    expect(applyCommand(state, { kind: 'delete', player: 1, entityIds: [deletedFarm.id] })).toEqual({ ok: true });
    expect(deletedFarm.dead).toBe(true);
    expect(deletedFarm.hp).toBe(0);
    expect(isDepletedFarm(deletedFarm)).toBe(false);
    expect(tracker.sync(state, 1, false, gameTimeSeconds(state))).toEqual([]);

    const delView = createEntityView(assets, deletedFarm);
    updateEntityView(delView, assets, state, deletedFarm, gameTimeSeconds(state));
    expect(delView.patch!.visible).toBe(false);

    // 2) Farm under construction deleted.
    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    const villager = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
    expect(applyCommand(state, {
      kind: 'build', player: 1, builderIds: [villager.id], building: 'farm',
      target: { x: tc.position.x + 10.5, y: tc.position.y + 0.5 },
    })).toEqual({ ok: true });
    const site = state.entities.find(e => e.kind === 'farm' && !e.dead && e.buildProgress !== undefined)!;
    stepGame(state);
    expect(applyCommand(state, { kind: 'delete', player: 1, entityIds: [site.id] })).toEqual({ ok: true });
    expect(isDepletedFarm(site)).toBe(false);
    expect(tracker.sync(state, 1, false, gameTimeSeconds(state))).toEqual([]);

    // 3) Completed farm razed by enemy attacker in combat.
    const { farm: razedFarm } = buildNearlySpentFarm(state, 1, { x: 6.5, y: 4.5 });
    razedFarm.amount = 175;
    razedFarm.hp = 5;
    const raider: Entity = {
      id: state.nextId++, kind: 'militia', owner: 2,
      position: { x: razedFarm.position.x + 1.6, y: razedFarm.position.y },
      hp: 45, maxHp: 45, radius: 0.35, activity: 'idle',
      order: { kind: 'attack', targetId: razedFarm.id },
    };
    state.entities.push(raider);
    for (let i = 0; i < 120 && !razedFarm.dead; i++) stepGame(state);
    expect(razedFarm.dead).toBe(true);
    expect(razedFarm.hp).toBeLessThanOrEqual(0);
    expect(isDepletedFarm(razedFarm)).toBe(false);
    expect(tracker.sync(state, 1, false, gameTimeSeconds(state))).toEqual([]);
    const razedView = createEntityView(assets, razedFarm);
    updateEntityView(razedView, assets, state, razedFarm, gameTimeSeconds(state));
    expect(razedView.patch!.visible).toBe(false);
  });

  it('clears cleanly with no ghost when auto-reseeded with wood, and stays fallow when out of wood', () => {
    // Auto-reseed WITH wood: replacement farm foundation clears the fallow plot immediately
    // and never resurrects even if the new foundation is later deleted.
    const funded = flatBoard(396);
    playerFor(funded, 1).autoReseedFarms = true;
    const { farm: oldFarm } = buildNearlySpentFarm(funded, 1);
    const tracker = new FallowFarmTracker();
    const cueWatcher = createCueWatcher();
    pollCues(cueWatcher, funded, 1, gameTimeSeconds(funded));

    let reseeded: Entity | undefined;
    for (let i = 0; i < 400; i++) {
      stepGame(funded);
      const t = gameTimeSeconds(funded);
      pollCues(cueWatcher, funded, 1, t);
      tracker.sync(funded, 1, false, t);
      reseeded = funded.entities.find(e => e.kind === 'farm' && !e.dead && e.id !== oldFarm.id);
      if (reseeded) break;
    }
    expect(oldFarm.dead).toBe(true);
    expect(reseeded).toBeDefined();
    expect(reseeded!.buildProgress).toBeDefined();
    // Both dead oldFarm and new foundation are still in state.entities right now,
    // yet zero fallow plots remain underneath the new foundation!
    expect(funded.entities.some(e => e.id === oldFarm.id)).toBe(true);
    expect(tracker.sync(funded, 1, false, gameTimeSeconds(funded))).toEqual([]);

    // Even if the player cancels/deletes the new foundation while oldFarm is still decaying,
    // oldFarm must stay superseded and NOT pop back up as a ghost.
    expect(applyCommand(funded, { kind: 'delete', player: 1, entityIds: [reseeded!.id] })).toEqual({ ok: true });
    expect(tracker.sync(funded, 1, false, gameTimeSeconds(funded))).toEqual([]);

    // Auto-reseed WITHOUT enough wood: stays fallow AND farm_depleted cue still fires!
    const broke = flatBoard(397);
    playerFor(broke, 1).autoReseedFarms = true;
    const { farm: unseeded } = buildNearlySpentFarm(broke, 1);
    playerFor(broke, 1).wood = FALLBACK_RULES.buildings.farm.cost.wood - 1;
    const brokeTracker = new FallowFarmTracker();
    const brokeCues = createCueWatcher();
    pollCues(brokeCues, broke, 1, gameTimeSeconds(broke));

    for (let i = 0; i < 400 && !unseeded.dead; i++) {
      stepGame(broke);
      pollCues(brokeCues, broke, 1, gameTimeSeconds(broke));
      brokeTracker.sync(broke, 1, false, gameTimeSeconds(broke));
    }
    expect(unseeded.dead).toBe(true);
    const emptied = gameTimeSeconds(broke);
    expect(brokeTracker.sync(broke, 1, false, emptied)).toHaveLength(1);
    expect(pollCues(brokeCues, broke, 1, emptied + RESEED_GRACE)).toContain('farm_depleted');
  });

  it('clears on exact or partially overlapping manual rebuild, but preserves adjacent fallow plots', () => {
    const state = flatBoard(398);
    const { farm, villager } = buildNearlySpentFarm(state, 1, { x: 6.5, y: 0.5 });
    const tracker = new FallowFarmTracker();
    for (let i = 0; i < 400 && !farm.dead; i++) stepGame(state);
    expect(tracker.sync(state, 1, false, gameTimeSeconds(state))).toHaveLength(1);
    for (let i = 0; i < 4 * TICKS_PER_SECOND; i++) stepGame(state); // past 3s expiry
    expect(state.entities.some(e => e.id === farm.id)).toBe(false);
    expect(tracker.sync(state, 1, false, gameTimeSeconds(state))).toHaveLength(1);

    // Adjacent 3×3 farm (3 tiles away, touching border) does NOT clear the fallow plot.
    expect(applyCommand(state, {
      kind: 'build', player: 1, builderIds: [villager.id], building: 'farm',
      target: { x: farm.position.x + 3, y: farm.position.y },
    })).toEqual({ ok: true });
    expect(tracker.sync(state, 1, false, gameTimeSeconds(state))).toHaveLength(1);

    // Partially overlapping farm shifted by 1 tile DOES clear the fallow plot cleanly.
    expect(applyCommand(state, {
      kind: 'build', player: 1, builderIds: [villager.id], building: 'farm',
      target: { x: farm.position.x - 1, y: farm.position.y },
    })).toEqual({ ok: true });
    expect(tracker.sync(state, 1, false, gameTimeSeconds(state))).toEqual([]);
  });

  it('respects fog of war: never leaks unseen enemy depletion or unseen enemy rebuilds', () => {
    const state = flatBoard(399);
    const { farm: enemyFarm } = buildNearlySpentFarm(state, 2, { x: -6.5, y: 0.5 });
    const p1Tracker = new FallowFarmTracker();

    // 1) Enemy farm in unexplored dark depletes -> Player 1 sees NOTHING.
    const idx = Math.floor(enemyFarm.position.y) * state.width + Math.floor(enemyFarm.position.x);
    expect(visibilityFor(state, 1).explored[idx]).toBe(0);
    for (let i = 0; i < 400 && !enemyFarm.dead; i++) stepGame(state);
    expect(enemyFarm.dead).toBe(true);
    expect(p1Tracker.sync(state, 1, false, gameTimeSeconds(state))).toEqual([]);

    // Toggling revealMap on shows it, and toggling revealMap back off hides it again with no leak.
    expect(p1Tracker.sync(state, 1, true, gameTimeSeconds(state))).toHaveLength(1);
    expect(p1Tracker.sync(state, 1, false, gameTimeSeconds(state))).toEqual([]);

    // 2) Enemy farm scouted while alive, then enters fog and depletes in fog -> NO leak!
    const state2 = flatBoard(400);
    const { farm: scoutedFarm } = buildNearlySpentFarm(state2, 2, { x: -6.5, y: 0.5 });
    const scout: Entity = {
      id: state2.nextId++, kind: 'scout-cavalry', owner: 1,
      position: { x: scoutedFarm.position.x - 2, y: scoutedFarm.position.y },
      hp: 45, maxHp: 45, radius: 0.4, activity: 'idle', order: { kind: 'idle' },
    };
    state2.entities.push(scout);
    updateVisibility(state2);
    expect(visibilityFor(state2, 1).memory[scoutedFarm.id]).toBeDefined();

    // Scout walks far away so the enemy farm is explored-but-unseen in fog.
    scout.position = { x: 2, y: 2 };
    updateVisibility(state2);
    const p1FogTracker = new FallowFarmTracker();
    for (let i = 0; i < 400 && !scoutedFarm.dead; i++) stepGame(state2);
    expect(scoutedFarm.dead).toBe(true);
    expect(visibilityFor(state2, 1).memory[scoutedFarm.id]).toBeDefined();
    expect(p1FogTracker.sync(state2, 1, false, gameTimeSeconds(state2))).toEqual([]);

    // 3) Enemy farm depletes IN SIGHT of scout -> recorded -> scout walks away (stays visible
    // as explored fallow plot) -> enemy rebuilds in fog (NO leak: fallow plot stays until re-sighted!).
    const state3 = flatBoard(401);
    const { farm: watchedFarm, villager: enemyVil } = buildNearlySpentFarm(state3, 2, { x: -6.5, y: 0.5 });
    const watcher: Entity = {
      id: state3.nextId++, kind: 'scout-cavalry', owner: 1,
      position: { x: watchedFarm.position.x - 2, y: watchedFarm.position.y },
      hp: 45, maxHp: 45, radius: 0.4, activity: 'idle', order: { kind: 'idle' },
    };
    state3.entities.push(watcher);
    updateVisibility(state3);
    const watchTracker = new FallowFarmTracker();
    for (let i = 0; i < 400 && !watchedFarm.dead; i++) stepGame(state3);
    expect(watchedFarm.dead).toBe(true);
    expect(watchTracker.sync(state3, 1, false, gameTimeSeconds(state3))).toHaveLength(1);

    // Watcher retreats into fog: fallow plot remains remembered on explored ground.
    watcher.position = { x: 2, y: 2 };
    updateVisibility(state3);
    expect(watchTracker.sync(state3, 1, false, gameTimeSeconds(state3))).toHaveLength(1);

    // Enemy silently rebuilds a new farm on the same spot while hidden in fog!
    expect(applyCommand(state3, {
      kind: 'build', player: 2, builderIds: [enemyVil.id], building: 'farm', target: watchedFarm.position,
    })).toEqual({ ok: true });
    updateVisibility(state3);
    // Must NOT clear while unseen (no fog-of-war leak of enemy construction!).
    expect(watchTracker.sync(state3, 1, false, gameTimeSeconds(state3))).toHaveLength(1);

    // Watcher returns to sight: sees the new enemy farm and immediately clears the old fallow plot.
    watcher.position = { x: watchedFarm.position.x - 2, y: watchedFarm.position.y };
    updateVisibility(state3);
    expect(watchTracker.sync(state3, 1, false, gameTimeSeconds(state3))).toEqual([]);
  });

  it('hides terrain scatter decoration over visible fallow plots and resets cleanly on new match', () => {
    const state = flatBoard(402);
    const { farm } = buildNearlySpentFarm(state, 1);
    const tracker = new FallowFarmTracker();
    for (let i = 0; i < 400 && !farm.dead; i++) stepGame(state);
    expect(tracker.sync(state, 1, false, gameTimeSeconds(state))).toHaveLength(1);
    for (let i = 0; i < 4 * TICKS_PER_SECOND; i++) stepGame(state);
    expect(state.entities.some(e => e.id === farm.id)).toBe(false);
    const plots = tracker.sync(state, 1, false, gameTimeSeconds(state));
    expect(plots).toHaveLength(1);

    const assets = farmAssets(false);
    assets.textures.set('tuft', new THREE.Texture());
    const tuft = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial());
    const tile = Math.floor(farm.position.y) * state.width + Math.floor(farm.position.x);
    tuft.userData = { tile, terrainId: 0, page: 'tuft', shadow: false };
    const scatter = new THREE.Group();
    scatter.add(tuft);

    fillScatter(scatter, assets, state, 1, false, plots);
    expect(tuft.visible).toBe(false);
    fillScatter(scatter, assets, state, 1, false, []);
    expect(tuft.visible).toBe(true);

    tracker.reset();
    expect(tracker.sync(state, 1, false, gameTimeSeconds(state))).toEqual([]);
  });

  it('places fallow farm patches on the GROUND shadow layer with NormalBlending so cast shadows land on them', () => {
    const state = flatBoard(403);
    const { farm } = buildNearlySpentFarm(state, 1);
    for (let i = 0; i < 400 && !farm.dead; i++) stepGame(state);
    const tracker = new FallowFarmTracker();
    const [plot] = tracker.sync(state, 1, false, gameTimeSeconds(state));
    expect(plot).toBeDefined();

    const assets = farmAssets(false);
    const synthetic = fallowFarmEntity(plot);
    const fallowView = createEntityView(assets, synthetic);
    updateEntityView(fallowView, assets, state, synthetic, gameTimeSeconds(state));
    expect(fallowView.patch).toBeDefined();

    const scene = new THREE.Scene();
    const camera = new THREE.OrthographicCamera(-100, 100, 100, -100, -1000, 1000);
    const shadows = buildingShadowPass(scene, camera);
    shadows.include(fallowView);

    expect(fallowView.patch!.layers.mask).toBe(1 << 1);
    const materials = Array.isArray(fallowView.patch!.material)
      ? fallowView.patch!.material
      : [fallowView.patch!.material];
    for (const mat of materials) {
      expect((mat as THREE.MeshBasicMaterial).blending).toBe(THREE.NormalBlending);
    }

    // Ensure main.ts routes activeFallow views through buildingShadows?.include(entityView).
    const mainSource = readFileSync(new URL('../main.ts', import.meta.url), 'utf8');
    expect(mainSource).toMatch(/for \(const plot of activeFallow\)[\s\S]*?buildingShadows\?\.include\(entityView\);/);
  });
});
