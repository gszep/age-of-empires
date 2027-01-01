import { describe, expect, it } from 'vitest';
import { elevationAt, elevationDamageMultiplier } from './elevation';
import { addNode, applyCommand, computeDamage, createGame, stepGame } from './game';
import type { BuildingKind, Entity, GameState, UnitKind } from './types';
import { updateVisibility } from './visibility';
import { playerFor } from './army-teams';

const BASE_BATTLEFIELD: GameState = (() => {
  const state = createGame(324);
  state.entities = state.entities.filter(e => e.kind === 'town-center');
  state.terrain.fill(0);
  state.elevation.fill(0);
  state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!.position = { x: 10, y: 10 };
  state.entities.find(e => e.owner === 2 && e.kind === 'town-center')!.position = { x: 110, y: 110 };
  return state;
})();

function flatBattlefield(_seed = 324): GameState {
  return structuredClone(BASE_BATTLEFIELD);
}

function setTileHeight(state: GameState, x: number, y: number, level: number): void {
  const tx = Math.floor(x);
  const ty = Math.floor(y);
  if (tx >= 0 && ty >= 0 && tx < state.width && ty < state.height) {
    state.elevation[ty * state.width + tx] = level;
  }
}

function spawnUnit(state: GameState, kind: UnitKind, owner: 1 | 2, x: number, y: number, hp?: number): Entity {
  const rules = state.rules.units[kind];
  const entity: Entity = {
    id: state.nextId++,
    kind,
    owner,
    position: { x, y },
    hp: hp ?? rules.hp,
    maxHp: hp ?? rules.hp,
    radius: rules.radius,
    activity: 'idle',
    order: { kind: 'idle' },
  };
  state.entities.push(entity);
  return entity;
}

function spawnBuilding(state: GameState, kind: BuildingKind, owner: 1 | 2, x: number, y: number, hp?: number): Entity {
  const rules = state.rules.buildings[kind];
  const entity: Entity = {
    id: state.nextId++,
    kind,
    owner,
    position: { x, y },
    hp: hp ?? rules.hp,
    maxHp: hp ?? rules.hp,
    radius: rules.radius,
    footprint: rules.footprint ? { ...rules.footprint } : undefined,
    activity: 'idle',
    order: { kind: 'idle' },
  };
  state.entities.push(entity);
  return entity;
}

function enableBallistics(state: GameState, owner: 1 | 2): void {
  state.rules.technologies.ballistics = {
    ...state.rules.technologies.loom,
    effects: [{ unit: 'arrow', attribute: 'leadsTarget', operation: 'set', amount: 1 }],
  };
  if (!playerFor(state, owner).researched.includes('ballistics')) {
    playerFor(state, owner).researched.push('ballistics');
  }
}

function stepUntil(state: GameState, predicate: () => boolean | undefined, maxTicks = 400): void {
  for (let t = 0; t < maxTicks && !predicate(); t++) stepGame(state);
  expect(Boolean(predicate())).toBe(true);
}

describe('hill elevation combat bonus (+25% / -25%), minimum clamping, and NaN safety', () => {
  it('applies exact +25% downhill and -25% uphill across melee, archers/slingers, buildings, and siege', () => {
    // 1. Archers / ranged units (crossbowman, skirmisher, longbow-profile archer, slinger-profile infantry-bonus ranged):
    for (const kind of ['man-at-arms', 'crossbowman', 'skirmisher'] as const) {
      const measure = (attackerElev: number, targetElev: number): number => {
        const state = flatBattlefield();
        // Force 100% accuracy so single-shot damage comparison is exact.
        state.rules.units[kind].accuracyPercent = 100;
        const dist = kind === 'man-at-arms' ? 0.42 : 4.0;
        const attacker = spawnUnit(state, kind, 1, 40.5, 40.5, 500);
        // Use a non-auto-acquiring villager target so it never walks off its elevated tile mid-flight.
        const defender = spawnUnit(state, 'villager', 2, 40.8 + dist, 40.5, 500);
        setTileHeight(state, attacker.position.x, attacker.position.y, attackerElev);
        setTileHeight(state, defender.position.x, defender.position.y, targetElev);
        updateVisibility(state);
        expect(applyCommand(state, {
          kind: 'order', player: 1, entityIds: [attacker.id],
          target: { ...defender.position }, targetId: defender.id,
        }).ok).toBe(true);
        stepUntil(state, () => defender.hp < defender.maxHp);
        return defender.maxHp - defender.hp;
      };

      const flat = measure(0, 0);
      expect(flat).toBeGreaterThan(0);
      expect(Number.isFinite(flat)).toBe(true);
      expect(measure(2, 0)).toBeCloseTo(flat * 1.25, 6);
      expect(measure(0, 2)).toBeCloseTo(flat * 0.75, 6);
      expect(measure(3, 3)).toBeCloseTo(flat, 6);
    }

    // 2. Defensive buildings (Watch Tower, Castle, and garrisoned Town Center):
    for (const bKind of ['watch-tower', 'castle', 'town-center'] as const) {
      const measureBuilding = (buildingElev: number, targetElev: number): number => {
        const state = flatBattlefield();
        if (state.rules.buildings[bKind].attack) {
          state.rules.buildings[bKind].attack!.accuracyPercent = 100;
        }
        const bld = bKind === 'town-center'
          ? state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!
          : spawnBuilding(state, bKind, 1, 40.5, 40.5);
        bld.position = { x: 40.5, y: 40.5 };
        if (bKind === 'town-center') {
          const v = spawnUnit(state, 'villager', 1, 40.5, 40.5);
          state.entities = state.entities.filter(e => e.id !== v.id);
          bld.garrison = [v];
        }
        const defender = spawnUnit(state, 'villager', 2, 44.5, 40.5, 2000);
        setTileHeight(state, bld.position.x, bld.position.y, buildingElev);
        setTileHeight(state, defender.position.x, defender.position.y, targetElev);
        updateVisibility(state);
        stepUntil(state, () => state.projectiles.length > 0);
        // Hold fire after first volley and let all volley arrows resolve:
        bld.attackCooldown = 9999;
        stepUntil(state, () => state.projectiles.every(p => p.impact !== undefined));
        return defender.maxHp - defender.hp;
      };
      const flat = measureBuilding(1, 1);
      expect(flat).toBeGreaterThan(0);
      expect(measureBuilding(2, 1)).toBeCloseTo(flat * 1.25, 6);
      expect(measureBuilding(1, 2)).toBeCloseTo(flat * 0.75, 6);
    }

    // 3. Siege (Mangonel and unpacked Trebuchet):
    for (const sKind of ['mangonel', 'trebuchet'] as const) {
      const measureSiege = (siegeElev: number, targetElev: number): number => {
        const state = flatBattlefield();
        state.rules.units[sKind].accuracyPercent = 100;
        if (state.rules.units[sKind].unpacked) {
          state.rules.units[sKind].unpacked!.accuracyPercent = 100;
        }
        const siege = spawnUnit(state, sKind, 1, 40.5, 40.5, 500);
        if (sKind === 'trebuchet') siege.unpacked = true;
        const targetX = sKind === 'trebuchet' ? 50.5 : 46.5;
        const defender = spawnBuilding(state, 'barracks', 2, targetX, 40.5, 5000);
        // Spotter ensures the distant target stays in line of sight for long-range Trebuchet shots:
        spawnUnit(state, 'villager', 1, targetX, 44.5, 500);
        setTileHeight(state, siege.position.x, siege.position.y, siegeElev);
        setTileHeight(state, defender.position.x, defender.position.y, targetElev);
        updateVisibility(state);
        expect(applyCommand(state, {
          kind: 'order', player: 1, entityIds: [siege.id],
          target: { ...defender.position }, targetId: defender.id,
        }).ok).toBe(true);
        stepUntil(state, () => defender.hp < defender.maxHp, 500);
        return defender.maxHp - defender.hp;
      };
      const flat = measureSiege(0, 0);
      expect(flat).toBeGreaterThan(20);
      expect(measureSiege(2, 0)).toBeCloseTo(flat * 1.25, 6);
      expect(measureSiege(0, 2)).toBeCloseTo(flat * 0.75, 6);
    }
  });

  it('clamps pre-elevation armor-excess damage to >= 1 and guards non-finite elevation samples', () => {
    // Skirmisher (2 pierce) vs Battering Ram (180 pierce armor): computeDamage clamps to 1.
    expect(computeDamage([{ class: 3, amount: 2 }], [{ class: 3, amount: 180 }])).toBe(1);
    expect(computeDamage([{ class: 3, amount: 4 }, { class: 1, amount: -3 }], [{ class: 3, amount: 10 }, { class: 1, amount: 0 }])).toBe(1);

    const state = flatBattlefield();
    state.elevation[40 * state.width + 40] = Number.NaN;
    expect(elevationAt(state, 40.5, 40.5)).toBe(0);
    expect(elevationAt(state, Number.NaN, 40.5)).toBe(0);
    expect(elevationDamageMultiplier(Number.NaN, 2)).toBe(1);

    const archer = spawnUnit(state, 'archer', 1, 40.5, 40.5);
    const ram = spawnUnit(state, 'battering-ram', 2, 43.5, 40.5, 500);
    setTileHeight(state, archer.position.x, archer.position.y, 0);
    setTileHeight(state, ram.position.x, ram.position.y, 2);
    updateVisibility(state);
    expect(applyCommand(state, {
      kind: 'order', player: 1, entityIds: [archer.id],
      target: { ...ram.position }, targetId: ram.id,
    }).ok).toBe(true);
    stepUntil(state, () => ram.hp < ram.maxHp);
    expect(ram.maxHp - ram.hp).toBeCloseTo(0.75, 6);
    expect(Number.isFinite(ram.hp)).toBe(true);
  });
});

describe('Ballistics target-velocity lead prediction and projectile edge safety', () => {
  it('leads fast transverse cavalry with Ballistics while missing unled transverse sprints and hitting stationary targets equally', () => {
    const runTransverseCavalry = (withBallistics: boolean, moving: boolean) => {
      const state = flatBattlefield(88);
      state.rules.buildings['watch-tower'].attack!.accuracyPercent = 100;
      if (withBallistics) enableBallistics(state, 1);
      spawnBuilding(state, 'watch-tower', 1, 50.5, 50.5);
      const scout = spawnUnit(state, 'scout-cavalry', 2, 54.5, moving ? 45.5 : 50.5, 5000);
      updateVisibility(state);
      if (moving) {
        expect(applyCommand(state, {
          kind: 'order', player: 2, entityIds: [scout.id],
          target: { x: 54.5, y: 60.5 },
        }).ok).toBe(true);
      }
      let firstAimY: number | undefined;
      for (let t = 0; t < 180; t++) {
        stepGame(state);
        if (firstAimY === undefined && state.projectiles.length > 0) {
          firstAimY = state.projectiles[0]!.aim.y;
        }
      }
      return { damage: scout.maxHp - scout.hp, firstAimY };
    };

    const stationaryUnled = runTransverseCavalry(false, false);
    const stationaryLed = runTransverseCavalry(true, false);
    expect(stationaryUnled.damage).toBeGreaterThan(0);
    expect(stationaryLed.damage).toBe(stationaryUnled.damage);
    expect(stationaryLed.firstAimY).toBeCloseTo(50.5, 6);

    const sprintingUnled = runTransverseCavalry(false, true);
    const sprintingLed = runTransverseCavalry(true, true);
    expect(sprintingUnled.damage).toBe(0);
    expect(sprintingLed.firstAimY!).toBeGreaterThan(sprintingUnled.firstAimY! + 0.5);
    expect(sprintingLed.damage).toBeGreaterThan(0);
  });

  it('handles target death mid-flight and zero-speed projectiles without NaN, double-kills, or leaked projectiles', () => {
    const state = flatBattlefield(99);
    enableBallistics(state, 1);
    const crossbow = spawnUnit(state, 'crossbowman', 1, 40.5, 40.5);
    const doomed = spawnUnit(state, 'villager', 2, 45.5, 40.5, 4);
    const bystanderAtLanding = spawnUnit(state, 'villager', 2, 47.0, 40.5, 100);
    const finisher = spawnUnit(state, 'man-at-arms', 1, 45.1, 40.5);
    updateVisibility(state);

    // Crossbow fires first while `doomed` is alive, then `finisher` kills `doomed` mid-flight.
    expect(applyCommand(state, {
      kind: 'order', player: 1, entityIds: [crossbow.id],
      target: { ...doomed.position }, targetId: doomed.id,
    }).ok).toBe(true);
    stepUntil(state, () => state.projectiles.length === 1);
    const aimedAt = { ...state.projectiles[0]!.aim };
    expect(applyCommand(state, {
      kind: 'order', player: 1, entityIds: [finisher.id],
      target: { ...doomed.position }, targetId: doomed.id,
    }).ok).toBe(true);
    stepUntil(state, () => doomed.dead);
    const killedScoreAfterFirstDeath = playerFor(state, 1).scoreKilledValue ?? 0;
    expect(killedScoreAfterFirstDeath).toBeGreaterThan(0);

    // Place a living enemy directly on `aimedAt` while the arrow is still in flight:
    bystanderAtLanding.position = { ...aimedAt };
    // Advance until the in-flight arrow lands at `aim`: `doomed` is not killed a
    // second time, and the living bystander standing on `aim` absorbs the arrow.
    stepUntil(state, () => state.projectiles.length === 0);
    expect(playerFor(state, 1).scoreKilledValue).toBe(killedScoreAfterFirstDeath);
    expect(bystanderAtLanding.hp).toBeLessThan(bystanderAtLanding.maxHp);

    // Zero-speed projectile with Ballistics active resolves cleanly on the next
    // tick without NaN/Infinity coordinates or hovering forever in state.projectiles.
    state.projectiles.push({
      id: state.nextId++,
      owner: 1,
      shooterId: crossbow.id,
      targetId: bystanderAtLanding.id,
      origin: { ...crossbow.position },
      position: { ...crossbow.position },
      aim: { ...bystanderAtLanding.position },
      speed: 0,
      launchHeight: 0,
      attacks: [{ class: 3, amount: 5 }],
    });
    const hpBeforeZeroSpeed = bystanderAtLanding.hp;
    stepGame(state);
    expect(state.projectiles).toHaveLength(0);
    expect(bystanderAtLanding.hp).toBeLessThan(hpBeforeZeroSpeed);
    expect(Number.isFinite(bystanderAtLanding.hp)).toBe(true);
  });
});

describe('Mangonel / Onager / Trebuchet splash area damage safety', () => {
  it('never double-kills dead units and discriminates units, buildings, trees, mines, and relics cleanly', () => {
    const state = flatBattlefield(144);
    state.rules.units.mangonel.accuracyPercent = 100;
    const mangonel = spawnUnit(state, 'mangonel', 1, 40.5, 40.5);
    setTileHeight(state, 40.5, 40.5, 2);

    // Impact cluster at (46.5, 40.5):
    // - fragile primary target (dies to direct hit -> must NOT be double-counted in scoreKilledValue)
    // - fragile splash enemy (dies to splash -> counted once)
    // - durable enemy building on higher ground (level 3 -> uphill 0.75x splash)
    // - friendly unit inside blast radius (Mangonel friendly fire applies!)
    // - tree (level 1 < Mangonel blastAttackLevel 2 -> survives Mangonel, felled by Onager level 1)
    // - gold mine (level 0 -> immune to both Mangonel and Onager)
    const primary = spawnUnit(state, 'militia', 2, 46.5, 40.5, 5);
    const splashVictim = spawnUnit(state, 'militia', 2, 46.8, 40.5, 5);
    const uphillHouse = spawnBuilding(state, 'house', 2, 46.5, 41.4, 500);
    setTileHeight(state, 46.5, 41.4, 3);
    const friendlyBystander = spawnUnit(state, 'militia', 1, 46.3, 40.5, 200);
    const tree = addNode(state, 'tree', { x: 46.5, y: 39.8 });
    const gold = addNode(state, 'gold', { x: 46.9, y: 40.2 });
    const relic: Entity = {
      id: state.nextId++, kind: 'relic', owner: 0, position: { x: 46.6, y: 40.5 },
      hp: 1, maxHp: 1, radius: 0.3, activity: 'idle', order: { kind: 'idle' },
    };
    state.entities.push(relic);
    updateVisibility(state);

    const militiaValue = Math.round(
      (state.rules.units.militia.cost.food + state.rules.units.militia.cost.gold) * 0.2,
    );
    expect(applyCommand(state, {
      kind: 'order', player: 1, entityIds: [mangonel.id],
      target: { ...primary.position }, targetId: primary.id,
    }).ok).toBe(true);
    stepUntil(state, () => primary.dead, 400);
    // Let projectile land completely if not already resolved:
    stepUntil(state, () => state.projectiles.every(p => p.impact !== undefined), 20);

    expect(primary.dead).toBe(true);
    expect(splashVictim.dead).toBe(true);
    // Exactly 2 enemy militia killed -> credited once each, never double-counted.
    expect(playerFor(state, 1).scoreKilledValue).toBe(militiaValue * 2);
    expect(uphillHouse.hp).toBeLessThan(uphillHouse.maxHp);
    expect(friendlyBystander.hp).toBeLessThan(friendlyBystander.maxHp);
    expect(tree.amount).toBeGreaterThan(0);
    expect(gold.amount).toBeGreaterThan(0);
    expect(relic.dead).toBeFalsy();
    expect(relic.hp).toBe(1);

    // Onager (blastAttackLevel 1) attack-ground fells the tree while still sparing gold & relic:
    const onager = spawnUnit(state, 'onager', 1, 40.5, 42.5);
    state.rules.units.onager.abilityFlags = 8;
    state.rules.units.onager.accuracyPercent = 100;
    const woodBefore = playerFor(state, 1).wood;
    expect(applyCommand(state, {
      kind: 'attack-ground', player: 1, entityIds: [onager.id],
      target: { ...tree.position },
    }).ok).toBe(true);
    stepUntil(state, () => (tree.amount ?? 0) === 0 || tree.dead === true, 400);
    expect(playerFor(state, 1).wood).toBe(woodBefore);
    expect(gold.amount).toBeGreaterThan(0);
    expect(relic.hp).toBe(1);
  });
});
