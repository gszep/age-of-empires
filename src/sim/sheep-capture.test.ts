import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createArmyGame } from './army-scenario';
import { playerFor, visibilityFor } from './army-teams';
import { canonicalSnapshot, checksumState } from './checksum';
import { FALLBACK_RULES, rulesFromManifest, type ContentManifest, type GameRules } from './data';
import {
  addStartingEntity,
  applyCommand,
  createGame,
  isLivingHerdable,
  planContextCommand,
  resolveUnitOrder,
  stepGame,
} from './game';
import { canConvert } from './monastery';
import { createReplayGame } from './replay';
import type { BuildingKind, Entity, GameState, PlayerId, Point, UnitKind } from './types';
import { updateVisibility } from './visibility';
import { synchronizationHash } from '../shared/checksum';
import { contextCursor } from '../view/cursors';
import { HerdableCues } from '../view/herdable-cues';
import { resolveOrderFlashIntent } from '../view/target-flash';

function coopFixture(seed = 4470, rules: GameRules = FALLBACK_RULES) {
  const civ = rules.civilization.key;
  const state = createArmyGame(seed, rules, [
    { id: 1, team: 1, civ },
    { id: 2, team: 1, civ },
    { id: 3, team: 1, civ },
    { id: 4, team: 2, civ },
    { id: 5, team: 2, civ },
  ]);
  // Strip starting units; keep TCs pushed to far corners so proximity checks are isolated.
  state.entities = state.entities.filter(e => e.kind === 'town-center');
  const corners: Record<PlayerId, Point> = {
    1: { x: 10, y: 10 },
    2: { x: 10, y: 100 },
    3: { x: 10, y: 55 },
    4: { x: 105, y: 10 },
    5: { x: 105, y: 100 },
  };
  for (const tc of state.entities) {
    tc.position = { ...corners[tc.owner as PlayerId] };
  }
  state.terrain.fill(0);
  state.elevation.fill(0);
  updateVisibility(state);
  return state;
}

function spawnUnit(state: GameState, owner: PlayerId, kind: UnitKind, x: number, y: number): Entity {
  const rule = state.rules.units[kind];
  return addStartingEntity(state, kind, owner, { x, y }, rule);
}

function spawnBuilding(
  state: GameState,
  owner: PlayerId,
  kind: BuildingKind,
  x: number,
  y: number,
  buildProgress?: number,
): Entity {
  const rule = state.rules.buildings[kind];
  const entity = addStartingEntity(state, kind, owner, { x, y }, rule);
  if (buildProgress !== undefined) {
    entity.buildProgress = buildProgress;
    entity.hp = Math.max(1, Math.round(rule.hp * buildProgress));
  }
  if (kind === 'farm' && buildProgress === undefined) {
    entity.resourceKind = 'food';
    entity.amount = rule.farmAmount ?? 175;
  }
  return entity;
}

function spawnHerdable(
  state: GameState,
  owner: PlayerId | 0,
  kind: UnitKind,
  x: number,
  y: number,
): Entity {
  const civRules = owner === 0
    ? state.rules
    : (state.rules.civilizations?.[playerFor(state, owner).civilization] ?? state.rules);
  const rule = civRules.units[kind] ?? state.rules.units[kind];
  const entity: Entity = {
    id: state.nextId++,
    kind,
    owner,
    position: { x, y },
    hp: rule.hp,
    maxHp: rule.hp,
    radius: rule.radius,
    resourceKind: 'food',
    amount: rule.foodAmount ?? 100,
    activity: 'idle',
    order: { kind: 'idle' },
  };
  state.entities.push(entity);
  return entity;
}

function run(state: GameState, ticks: number): void {
  for (let i = 0; i < ticks; i++) stepGame(state);
}

function incaAndBritonsRules(): GameRules {
  const baseCiv = { ...structuredClone(FALLBACK_RULES.civilization), key: 'britons' };
  const llama305 = {
    id: 305, category: 'animal' as const, class: 58, hitPoints: 7,
    collision: [0.3, 0.3] as [number, number], lineOfSight: 3,
    speedTilesPerSecond: 0.7, storage: { food: 100 }, foodDecayPerSecond: 0.25,
  };
  const llama1963 = { ...llama305, id: 1963 };
  const manifest: ContentManifest = {
    civilization: baseCiv,
    entities: { 'dat-unit-305': llama305, 'dat-unit-1963': llama1963 },
    civilizations: {
      incas: {
        civilization: { ...baseCiv, key: 'incas' },
        entities: { 'dat-unit-305': llama305, 'dat-unit-1963': llama1963 },
      },
    },
  };
  return rulesFromManifest(manifest);
}

const ownedManifestPath = 'public/imported/aoe2/manifest.json';
const ownedRules = existsSync(ownedManifestPath)
  ? rulesFromManifest(JSON.parse(readFileSync(ownedManifestPath, 'utf8')) as ContentManifest)
  : undefined;

describe('authentic AoE2 unguarded herdable capture (#447)', () => {
  it('enemy unit captures unguarded P1 sheep, stops it walking to P1 TC, clears queued waypoints, and updates visibility', () => {
    const state = coopFixture(4471);
    const tc1 = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    const sheep = spawnHerdable(state, 1, 'sheep', 60, 60);
    // P1 sends the sheep walking toward P1's TC with a Shift-queued follow-up waypoint.
    expect(applyCommand(state, { kind: 'order', player: 1, entityIds: [sheep.id], target: tc1.position }).ok).toBe(true);
    expect(applyCommand(state, {
      kind: 'order', player: 1, entityIds: [sheep.id], target: { x: 12, y: 12 }, queue: true,
    }).ok).toBe(true);
    expect(sheep.order.kind).toBe('move');
    expect(sheep.orderQueue).toHaveLength(1);

    // Enemy seat 4 scout enters capture range with no P1 units or buildings nearby.
    const enemyScout = spawnUnit(state, 4, 'scout-cavalry', 61.5, 60);
    const watcher4 = new HerdableCues();
    expect(watcher4.poll(state, 4)).toEqual([]);

    run(state, 5);
    expect(sheep.owner).toBe(4);
    expect(sheep.order.kind).toBe('idle');
    expect(sheep.orderQueue).toBeUndefined();
    expect(sheep.dead).toBeFalsy();
    expect(sheep.hp).toBe(sheep.maxHp);
    expect(enemyScout.dead).toBeFalsy();
    // Collection cue fires for the capturing player and visibility updates to seat 4.
    expect(watcher4.poll(state, 4)).toEqual([sheep.id]);
    const idx = Math.floor(sheep.position.y) * state.width + Math.floor(sheep.position.x);
    expect(visibilityFor(state, 4).visible[idx]).toBe(1);
    expect(visibilityFor(state, 1).visible[idx]).toBe(0);

    // Stepping further keeps the sheep stationary rather than resuming the old P1 walk.
    const capturedAt = { ...sheep.position };
    run(state, 20);
    expect(sheep.position).toEqual(capturedAt);
  });

  it('allied unit collects unguarded P1 sheep in co-op (cooperative sheep handoff)', () => {
    const state = coopFixture(4472);
    const tc1 = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    const sheep = spawnHerdable(state, 1, 'sheep', 60, 60);
    expect(applyCommand(state, { kind: 'order', player: 1, entityIds: [sheep.id], target: tc1.position }).ok).toBe(true);

    // Ally seat 2 (same team 1!) approaches with no seat 1 guard nearby.
    spawnUnit(state, 2, 'scout-cavalry', 61.5, 60);
    const watcher2 = new HerdableCues();
    expect(watcher2.poll(state, 2)).toEqual([]);

    run(state, 5);
    expect(sheep.owner).toBe(2);
    expect(sheep.order.kind).toBe('idle');
    expect(sheep.dead).toBeFalsy();
    expect(watcher2.poll(state, 2)).toEqual([sheep.id]);
  });

  it.each([
    ['villager', (s: GameState) => spawnUnit(s, 1, 'villager', 58.5, 60)],
    ['scout', (s: GameState) => spawnUnit(s, 1, 'scout-cavalry', 58.5, 60)],
    ['completed TC', (s: GameState) => spawnBuilding(s, 1, 'town-center', 57.2, 60)],
    ['completed Barracks', (s: GameState) => spawnBuilding(s, 1, 'barracks', 57.5, 60)],
  ])('sheep guarded by P1 %s does NOT flip to enemy or ally, then flips once the guard leaves', (_label, placeGuard) => {
    for (const claimant of [2, 4] as const) {
      const state = coopFixture(4473 + claimant);
      const sheep = spawnHerdable(state, 1, 'sheep', 60, 60);
      const guard = placeGuard(state);
      // Place rival/ally well inside capture range (and keep rival as a villager so unit guards don't kill each other).
      spawnUnit(state, claimant, 'villager', 61.5, 60);

      run(state, 15);
      expect(sheep.owner, `guarded by ${_label} vs seat ${claimant}`).toBe(1);

      // Remove or move P1's guard out of range while claimant stays in range -> flips cleanly!
      guard.position = { x: 25, y: 25 };
      run(state, 10);
      expect(sheep.owner, `unguarded after ${_label} left vs seat ${claimant}`).toBe(claimant);
    }
  });

  it.each([
    ['unfinished foundation', (s: GameState) => spawnBuilding(s, 1, 'town-center', 57.2, 60, 0.5)],
    ['farm', (s: GameState) => spawnBuilding(s, 1, 'farm', 58.5, 60)],
    ['palisade wall', (s: GameState) => spawnBuilding(s, 1, 'palisade-wall', 59.0, 60)],
  ])('P1 %s does NOT guard a sheep from capture', (_label, placeNonGuard) => {
    const state = coopFixture(4479);
    const sheep = spawnHerdable(state, 1, 'sheep', 60, 60);
    placeNonGuard(state);
    spawnUnit(state, 4, 'villager', 61.5, 60);
    run(state, 10);
    expect(sheep.owner).toBe(4);
  });

  it.each([false, true])('two players simultaneously contesting an unguarded owned sheep keep it unflipped regardless of entity order (reversed=%s)', reversed => {
    const state = coopFixture(4480);
    const sheep = spawnHerdable(state, 1, 'sheep', 60, 60);
    const ally2 = spawnUnit(state, 2, 'villager', 59.0, 60);
    const enemy4 = spawnUnit(state, 4, 'villager', 61.0, 60);
    if (reversed) state.entities.reverse();

    run(state, 15);
    expect(sheep.owner).toBe(1);

    // Once one contestant leaves range, the sole remaining player captures the sheep.
    enemy4.position = { x: 90, y: 90 };
    run(state, 10);
    expect(sheep.owner).toBe(2);
    expect(ally2.dead).toBeFalsy();
  });

  it('does NOT convert a dead sheep carcass as a live herdable, and still lets villagers gather it', () => {
    const state = coopFixture(4481);
    const carcass = spawnHerdable(state, 1, 'sheep', 60, 60);
    carcass.dead = true;
    carcass.hp = 0;
    carcass.decayTicks = 600;
    expect(isLivingHerdable(state, carcass)).toBe(false);

    const enemyVil = spawnUnit(state, 4, 'villager', 61.0, 60);
    run(state, 15);
    expect(carcass.owner).toBe(1);
    expect(carcass.dead).toBe(true);

    // Enemy villager right-clicking the carcass gathers meat from it directly.
    const cmd = planContextCommand(state, 4, [enemyVil], carcass.position, carcass)!;
    expect(applyCommand(state, cmd)).toEqual({ ok: true });
    expect(enemyVil.order).toEqual({ kind: 'gather', targetId: carcass.id });
  });

  it('right-clicking enemy OR allied unguarded living sheep with Scout/Militia/Archer/Monk walks up and captures it alive without attacking or rejecting', () => {
    for (const [sheepOwner, label] of [[4, 'enemy'], [2, 'ally']] as const) {
      for (const kind of ['scout-cavalry', 'militia', 'archer', 'monk'] as const) {
        const state = coopFixture(4482 + sheepOwner);
        const sheep = spawnHerdable(state, sheepOwner, 'sheep', 60, 60);
        const unit = spawnUnit(state, 1, kind, 52, 60);
        updateVisibility(state);

        if (kind === 'monk') {
          expect(canConvert(state, unit, sheep)).toBe(false);
        }
        expect(resolveUnitOrder(state, unit, sheep.position, sheep).kind).toBe('move');
        expect(contextCursor(state, 1, [unit], sheep.position, sheep)).toBe('default');
        expect(resolveOrderFlashIntent(state, 1, [unit], sheep.position, sheep)?.orderKind).toBe('move');

        const cmd = planContextCommand(state, 1, [unit], sheep.position, sheep)!;
        expect(applyCommand(state, cmd), `${kind} -> ${label} sheep`).toEqual({ ok: true });
        expect(unit.order.kind).toBe('move');

        for (let i = 0; i < 300 && sheep.owner !== 1; i++) stepGame(state);
        expect(sheep.owner, `${kind} captured ${label} sheep`).toBe(1);
        expect(sheep.dead).toBeFalsy();
        expect(sheep.hp).toBe(sheep.maxHp);
      }
    }
  });

  it('right-clicking enemy OR allied unguarded living sheep with a Villager walks up, captures it alive, and then harvests it on gather order', () => {
    for (const sheepOwner of [4, 2] as const) {
      const state = coopFixture(4490 + sheepOwner);
      const tc1 = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
      tc1.position = { x: 46, y: 60 };
      const sheep = spawnHerdable(state, sheepOwner, 'sheep', 58, 60);
      const vil = spawnUnit(state, 1, 'villager', 52, 60);
      updateVisibility(state);

      expect(resolveUnitOrder(state, vil, sheep.position, sheep).kind).toBe('move');
      const moveCmd = planContextCommand(state, 1, [vil], sheep.position, sheep)!;
      expect(applyCommand(state, moveCmd)).toEqual({ ok: true });

      for (let i = 0; i < 300 && sheep.owner !== 1; i++) stepGame(state);
      expect(sheep.owner).toBe(1);
      expect(sheep.dead).toBeFalsy();
      expect(sheep.hp).toBe(sheep.maxHp);

      // Now owned by player 1: right-clicking commands the villager to slaughter and harvest it!
      const foodBefore = playerFor(state, 1).food;
      expect(contextCursor(state, 1, [vil], sheep.position, sheep)).toBe('gather_meat');
      const gatherCmd = planContextCommand(state, 1, [vil], sheep.position, sheep)!;
      expect(applyCommand(state, gatherCmd)).toEqual({ ok: true });
      expect(vil.order).toEqual({ kind: 'gather', targetId: sheep.id });

      for (let i = 0; i < 1200 && playerFor(state, 1).food === foodBefore; i++) stepGame(state);
      expect(sheep.dead).toBe(true);
      expect(playerFor(state, 1).food).toBeGreaterThan(foodBefore);
    }
  });

  it('idle military units and defensive buildings never auto-attack living enemy sheep, and a completed TC captures unguarded sheep within reach', () => {
    const state = coopFixture(4495);
    // Guarded enemy sheep within archer/tower range: neither archer nor watch-tower may shoot it!
    const guardedSheep = spawnHerdable(state, 4, 'sheep', 60, 60);
    spawnUnit(state, 4, 'villager', 61.5, 60);
    const archer = spawnUnit(state, 1, 'archer', 56, 60);
    const tower = spawnBuilding(state, 1, 'watch-tower', 60, 56);
    updateVisibility(state);

    // Direct right-click from a defensive building also does not set an attack order on a living sheep.
    expect(applyCommand(state, {
      kind: 'order', player: 1, entityIds: [tower.id], target: guardedSheep.position, targetId: guardedSheep.id,
    }).ok).toBe(true);
    expect(tower.order.kind).toBe('idle');

    // Run while archer/tower target the enemy villager (never the sheep!).
    run(state, 30);
    expect(guardedSheep.dead).toBeFalsy();
    expect(guardedSheep.hp).toBe(guardedSheep.maxHp);
    expect(archer.order.kind === 'attack' ? archer.order.targetId : -1).not.toBe(guardedSheep.id);
    expect(tower.order.kind === 'attack' ? tower.order.targetId : -1).not.toBe(guardedSheep.id);

    // Unguarded enemy sheep right beside P1's completed Town Center flips to P1 without taking damage.
    const tc1 = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    const straySheep = spawnHerdable(state, 4, 'sheep', tc1.position.x + 2.8, tc1.position.y);
    run(state, 10);
    expect(straySheep.owner).toBe(1);
    expect(straySheep.dead).toBeFalsy();
    expect(straySheep.hp).toBe(straySheep.maxHp);
  });

  it.each(['dat-unit-305', 'dat-unit-1963'] as const)('works identically for Inca Llama (%s) across ally/enemy capture and JSON restoration', llamaKind => {
    const rules = incaAndBritonsRules();
    const state = createArmyGame(4498, rules, [
      { id: 1, team: 1, civ: 'britons' },
      { id: 2, team: 1, civ: 'incas' },
      { id: 3, team: 2, civ: 'britons' },
    ]);
    state.entities = state.entities.filter(e => e.kind === 'town-center');
    for (const [i, tc] of state.entities.entries()) tc.position = { x: 10 + i * 40, y: 10 };
    state.terrain.fill(0);
    state.elevation.fill(0);

    const llama = spawnHerdable(state, 2, llamaKind, 60, 60);
    expect(isLivingHerdable(state, llama)).toBe(true);
    const britAlly = spawnUnit(state, 1, 'scout-cavalry', 55, 60);
    const enemy = spawnUnit(state, 3, 'scout-cavalry', 80, 60);
    updateVisibility(state);

    // Ally (Britons) right-clicks Inca teammate's unguarded llama -> walks up & captures it alive!
    const cmd = planContextCommand(state, 1, [britAlly], llama.position, llama)!;
    const replay: GameState = structuredClone(state);
    expect(applyCommand(state, cmd)).toEqual({ ok: true });
    expect(applyCommand(replay, cmd)).toEqual({ ok: true });
    expect(britAlly.order.kind).toBe('move');

    const jsonResumed: GameState = JSON.parse(JSON.stringify(state));
    for (const g of [state, replay, jsonResumed]) {
      const animal = g.entities.find(e => e.id === llama.id)!;
      const scout = g.entities.find(e => e.id === britAlly.id)!;
      const rival = g.entities.find(e => e.id === enemy.id)!;
      for (let i = 0; i < 200 && animal.owner !== 1; i++) stepGame(g);
      expect(animal.owner).toBe(1);
      expect(animal.dead).toBeFalsy();
      expect(animal.hp).toBe(animal.maxHp);

      // Britons scout leaves; enemy seat 3 walks beside it -> captures the Inca llama too!
      scout.position = { x: 15, y: 15 };
      rival.position = { x: 61.5, y: 60 };
      run(g, 10);
      expect(animal.owner).toBe(3);
      expect(animal.dead).toBeFalsy();
    }
    expect(checksumState(replay)).toBe(checksumState(state));
    expect(synchronizationHash(jsonResumed)).toBe(synchronizationHash(state));
    expect(JSON.parse(canonicalSnapshot(jsonResumed))).toEqual(JSON.parse(canonicalSnapshot(state)));
  });

  it('preserves pre-v20 legacy replay behavior (no building guard, no allied seizure)', () => {
    const legacy = createReplayGame({
      version: 19,
      seed: 4499,
      civilizations: { 1: 'open', 2: 'open' },
      mode: 'random-map',
    });
    legacy.entities = legacy.entities.filter(e => e.kind === 'town-center');
    const tc1 = legacy.entities.find(e => e.owner === 1)!;
    legacy.terrain.fill(0);
    legacy.elevation.fill(0);
    // In pre-v20, buildings do not guard/claim sheep.
    const sheep = spawnHerdable(legacy, 1, 'sheep', tc1.position.x + 2.4, tc1.position.y);
    spawnUnit(legacy, 2, 'villager', sheep.position.x + 1.0, sheep.position.y);
    run(legacy, 10);
    expect(sheep.owner).toBe(2);
    // And createGame (v21) guards that exact same sheep beside P1's TC!
    const modern = createGame(4499);
    modern.entities = modern.entities.filter(e => e.kind === 'town-center');
    const modernTc1 = modern.entities.find(e => e.owner === 1)!;
    modern.terrain.fill(0);
    modern.elevation.fill(0);
    const modernSheep = spawnHerdable(modern, 1, 'sheep', modernTc1.position.x + 2.4, modernTc1.position.y);
    spawnUnit(modern, 2, 'villager', modernSheep.position.x + 1.0, modernSheep.position.y);
    run(modern, 10);
    expect(modernSheep.owner).toBe(1);
  });

  it.skipIf(!ownedRules?.civilizations?.incas)('captures both sheep and Inca llama (dat-unit-1963) with owned imported manifest profiles', () => {
    const state = createArmyGame(4500, ownedRules!, [
      { id: 1, team: 1, civ: 'britons' },
      { id: 2, team: 1, civ: 'incas' },
      { id: 3, team: 2, civ: 'britons' },
    ]);
    state.entities = state.entities.filter(e => e.kind === 'town-center');
    for (const [i, tc] of state.entities.entries()) tc.position = { x: 10 + i * 40, y: 10 };
    state.terrain.fill(0);
    state.elevation.fill(0);

    const llama = spawnHerdable(state, 2, 'dat-unit-1963', 60, 60);
    const sheep = spawnHerdable(state, 3, 'sheep', 60, 66);
    const britScout = spawnUnit(state, 1, 'scout-cavalry', 55, 60);
    const incaVil = spawnUnit(state, 2, 'villager', 55, 66);
    updateVisibility(state);

    expect(applyCommand(state, planContextCommand(state, 1, [britScout], llama.position, llama)!)).toEqual({ ok: true });
    expect(applyCommand(state, planContextCommand(state, 2, [incaVil], sheep.position, sheep)!)).toEqual({ ok: true });

    for (let i = 0; i < 200 && (llama.owner !== 1 || sheep.owner !== 2); i++) stepGame(state);
    expect(llama.owner).toBe(1);
    expect(llama.dead).toBeFalsy();
    expect(sheep.owner).toBe(2);
    expect(sheep.dead).toBeFalsy();
  });
});
