import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_BULK_VOLLEY,
  FALLBACK_RULES,
  rulesFromManifest,
  type ContentManifest,
  type GameRules,
} from './data';
import { activateAutomaticTechnologies, applyCommand, computeDamage, createGame, stepGame } from './game';
import { checksumState } from './checksum';
import { synchronizationHash } from '../shared/checksum';
import { buildingRulesFor, unitRulesFor } from './rules';
import { updateVisibility } from './visibility';
import { playerFor } from './army-teams';
import type { BuildingKind, Entity, GameState, PlayerId, Point, UnitKind } from './types';

const MANIFEST_PATH = process.env.CIV_PROFILE_CONTENT ?? 'public/imported/aoe2/manifest.json';
const rawManifest: ContentManifest | undefined = existsSync(MANIFEST_PATH)
  ? JSON.parse(readFileSync(MANIFEST_PATH, 'utf8')) as ContentManifest
  : undefined;
const ownedRules: GameRules | undefined = rawManifest ? rulesFromManifest(rawManifest) : undefined;

function flatArena(seed: number, rules: GameRules, civs?: { 1: string; 2: string }): GameState {
  const state = createGame(seed, structuredClone(rules), civs);
  state.entities = state.entities.filter(e => e.kind === 'town-center');
  state.entities.forEach((tc, i) => { tc.position = { x: 10 + i * 95, y: 10 }; });
  state.terrain.fill(0);
  state.elevation.fill(0);
  for (const owner of [1, 2] as const) {
    Object.assign(playerFor(state, owner), { age: 3, food: 10000, wood: 10000, gold: 10000, stone: 10000 });
  }
  activateAutomaticTechnologies(state);
  return state;
}

function addUnit(state: GameState, kind: UnitKind, owner: PlayerId, x: number, y: number, hp?: number): Entity {
  const rules = unitRulesFor(state, owner, kind);
  const entity: Entity = {
    id: state.nextId++, kind, owner, position: { x, y },
    hp: hp ?? rules.hp, maxHp: hp ?? rules.hp, radius: rules.radius,
    activity: 'idle', order: { kind: 'idle' },
  };
  state.entities.push(entity);
  return entity;
}

function addBuilding(state: GameState, kind: BuildingKind, owner: PlayerId, x: number, y: number, hp?: number): Entity {
  const rules = buildingRulesFor(state, owner, kind);
  const entity: Entity = {
    id: state.nextId++, kind, owner, position: { x, y },
    hp: hp ?? rules.hp, maxHp: hp ?? rules.hp, radius: rules.radius,
    activity: 'idle', order: { kind: 'idle' },
  };
  state.entities.push(entity);
  return entity;
}

function until(state: GameState, done: () => boolean, maxTicks = 400): void {
  for (let i = 0; i < maxTicks && !done(); i++) stepGame(state);
  expect(done(), `expected condition within ${maxTicks} ticks`).toBe(true);
}

describe('P0-1: volley rule resolution & manifest forward-compatibility (#467)', () => {
  it('keeps FALLBACK_RULES.units free of extra enumerable volley properties for frozen rulesHash compatibility', () => {
    expect(Object.hasOwn(FALLBACK_RULES.units.mangonel, 'volley')).toBe(false);
    expect(Object.hasOwn(FALLBACK_RULES.units.onager, 'volley')).toBe(false);
    expect(DEFAULT_BULK_VOLLEY.mangonel).toEqual({ count: 6, intervalSeconds: 1 / 6, bulk: true, spawnArea: [1.0, 1.0, 99] });
    expect(DEFAULT_BULK_VOLLEY.onager).toEqual({ count: 8, intervalSeconds: 1 / 8, bulk: true, spawnArea: [1.25, 1.25, 99] });
    expect(DEFAULT_BULK_VOLLEY['dat-unit-588']).toEqual({ count: 10, intervalSeconds: 0.07, bulk: true, spawnArea: [1.5, 1.5, 99] });
  });

  it.skipIf(!ownedRules)('resolves exact DAT bulk & spawnArea defaults on Mangonel, Onager, and Siege Onager while keeping Chu Ko Nu sequential', () => {
    expect(ownedRules!.units.mangonel.volley).toMatchObject({ count: 6, bulk: true, spawnArea: [1.0, 1.0, 99] });
    expect(ownedRules!.units.onager.volley).toMatchObject({ count: 8, bulk: true, spawnArea: [1.25, 1.25, 99] });
    expect(ownedRules!.units['dat-unit-588'].volley).toMatchObject({ count: 10, bulk: true, spawnArea: [1.5, 1.5, 99] });
    expect(ownedRules!.units['dat-unit-73']?.volley?.bulk).toBeFalsy();
    expect(ownedRules!.units['dat-unit-559']?.volley?.bulk).toBeFalsy();
    expect(ownedRules!.units['dat-unit-1904']?.volley?.bulk).toBeFalsy();
    expect(ownedRules!.units['dat-unit-1907']?.volley?.bulk).toBeFalsy();
  });

  it('honors explicit manifest volley.bulk and volley.spawnArea overrides verbatim (Wave 10 forward-compat)', () => {
    const manifest: ContentManifest = {
      entities: {
        'dat-projectile-369': {
          id: 369, category: 'projectile', hitPoints: 1, collision: [0.1, 0.1], lineOfSight: 0, speedTilesPerSecond: 3.5,
        },
        mangonel: {
          id: 280, category: 'unit', hitPoints: 50, collision: [0.5, 0.5], lineOfSight: 9, speedTilesPerSecond: 0.6,
          combat: { reloadSeconds: 6, frameDelay: 0, maximumRange: 7, minimumRange: 3, projectileSpeed: 3.5, abilityFlags: 26, attacks: [{ class: 4, amount: 40 }], armors: [] },
          volley: { count: 6, intervalSeconds: 0.166667, secondaryId: 369, bulk: true, spawnArea: [2.0, 1.2, 50] },
        },
        onager: {
          id: 550, category: 'unit', hitPoints: 60, collision: [0.5, 0.5], lineOfSight: 10, speedTilesPerSecond: 0.6,
          combat: { reloadSeconds: 6, frameDelay: 0, maximumRange: 8, minimumRange: 3, projectileSpeed: 3.5, abilityFlags: 26, attacks: [{ class: 4, amount: 55 }], armors: [] },
          volley: { count: 8, intervalSeconds: 0.125, secondaryId: 369, bulk: false, spawnArea: [0.5, 0.5, 1] },
        },
      },
    };
    const rules = rulesFromManifest(manifest);
    expect(rules.units.mangonel.volley).toMatchObject({ bulk: true, spawnArea: [2.0, 1.2, 50] });
    expect(rules.units.onager.volley).toMatchObject({ bulk: false, spawnArea: [0.5, 0.5, 1] });
  });
});

describe('P0-1: Mangonel / Onager / Siege Onager simultaneous bulk scattered salvo (#467)', () => {
  const siegeCases: { label: string; rules: GameRules; kind: UnitKind; count: number; width: number; length: number }[] = [
    { label: 'fallback mangonel', rules: FALLBACK_RULES, kind: 'mangonel', count: 6, width: 1.0, length: 1.0 },
    { label: 'fallback onager', rules: FALLBACK_RULES, kind: 'onager', count: 8, width: 1.25, length: 1.25 },
    ...(ownedRules ? [
      { label: 'owned mangonel', rules: ownedRules, kind: 'mangonel' as UnitKind, count: 6, width: 1.0, length: 1.0 },
      { label: 'owned onager', rules: ownedRules, kind: 'onager' as UnitKind, count: 8, width: 1.25, length: 1.25 },
      { label: 'owned siege onager', rules: ownedRules, kind: 'dat-unit-588' as UnitKind, count: 10, width: 1.5, length: 1.5 },
    ] : []),
  ];

  it.each(siegeCases)('$label releases all $count stones on the exact same tick with bounded scatter and exact primary blast', ({ rules, kind, count, width, length }) => {
    const runVolley = (seed: number, attackGround: boolean) => {
      const state = flatArena(seed, rules);
      const siege = addUnit(state, kind, 1, 40.5, 40.5);
      const target = addUnit(state, 'villager', 2, 46.5, 40.5, 1000);
      const beside = addUnit(state, 'villager', 2, 47.0, 40.5, 1000);
      updateVisibility(state);
      const cmd = attackGround
        ? { kind: 'attack-ground' as const, player: 1 as const, entityIds: [siege.id], target: { x: 46.5, y: 40.5 } }
        : { kind: 'order' as const, player: 1 as const, entityIds: [siege.id], target: target.position, targetId: target.id };
      expect(applyCommand(state, cmd).ok).toBe(true);

      until(state, () => state.projectiles.some(p => p.shooterId === siege.id), 60);
      const launched = state.projectiles.filter(p => p.shooterId === siege.id).map(p => structuredClone(p));
      const volleyPending = siege.attackVolley;

      // Stop so no second volley interferes while verifying landing & damage.
      expect(applyCommand(state, { kind: 'stop', player: 1, entityIds: [siege.id] }).ok).toBe(true);
      const saved: GameState = JSON.parse(JSON.stringify(state));
      until(state, () => state.projectiles.length === 0, 120);
      while (saved.tick < state.tick) stepGame(saved);
      expect(synchronizationHash(saved)).toBe(synchronizationHash(state));

      const expectedDamage = computeDamage(
        unitRulesFor(state, 1, kind).attacks,
        unitRulesFor(state, 2, 'villager').armors,
      );
      return { state, siege, target, beside, launched, volleyPending, expectedDamage };
    };

    for (const attackGround of [false, true]) {
      const a = runVolley(467, attackGround);
      const b = runVolley(467, attackGround);

      // Simultaneous bulk launch: all `count` stones spawn on the exact same tick, zero pending timer.
      expect(a.launched).toHaveLength(count);
      expect(a.volleyPending).toBeUndefined();

      // Deterministic across identical seeds (both raw checksumState and sorted synchronizationHash).
      expect(checksumState(a.state)).toBe(checksumState(b.state));
      expect(a.launched.map(p => ({ origin: p.origin, aim: p.aim })))
        .toEqual(b.launched.map(p => ({ origin: p.origin, aim: p.aim })));

      // Primary stone [0]: exact origin, exact aim, full blast radius.
      const primary = a.launched[0];
      expect(primary.origin).toEqual({ x: 40.5, y: 40.5 });
      expect(primary.aim).toEqual({ x: 46.5, y: 40.5 });
      expect(primary.blastRadius).toBe(unitRulesFor(a.state, 1, kind).blastRadius);

      // Secondary stones [1..count-1]: scattered around primary aim within spawnArea, subtle origin spread, zero damage/blast.
      const secondaries = a.launched.slice(1);
      expect(secondaries).toHaveLength(count - 1);
      const distinctAims = new Set(secondaries.map(p => `${p.aim.x.toFixed(4)},${p.aim.y.toFixed(4)}`));
      expect(distinctAims.size).toBe(count - 1);
      for (const p of secondaries) {
        expect(p.attacks).toEqual([]);
        expect(p.blastRadius).toBeUndefined();
        const dxAim = p.aim.x - primary.aim.x;
        const dyAim = p.aim.y - primary.aim.y;
        expect(Math.abs(dyAim)).toBeLessThanOrEqual(width * 0.5 + 1e-9);
        expect(Math.abs(dxAim)).toBeLessThanOrEqual(length * 0.5 + 1e-9);
        expect(Math.hypot(dxAim, dyAim)).toBeGreaterThan(0.05);
        // Subtle launch origin spread around the catapult cup.
        const dOrig = Math.hypot(p.origin.x - primary.origin.x, p.origin.y - primary.origin.y);
        expect(dOrig).toBeGreaterThan(0.01);
        expect(dOrig).toBeLessThanOrEqual(0.28);
      }

      // Exact primary damage and exact blast splash — secondary stones never deal extra damage.
      expect(a.target.maxHp - a.target.hp).toBe(a.expectedDamage);
      expect(a.beside.maxHp - a.beside.hp).toBe(a.expectedDamage);
    }
  });

  it('clamps scattered Mangonel secondary stones cleanly inside map bounds at map edges', () => {
    const state = flatArena(468, ownedRules ?? FALLBACK_RULES);
    const siege = addUnit(state, 'mangonel', 1, 5.5, 0.05);
    expect(applyCommand(state, {
      kind: 'attack-ground', player: 1, entityIds: [siege.id], target: { x: 0.05, y: 0.05 },
    }).ok).toBe(true);
    until(state, () => state.projectiles.length > 0, 60);
    expect(state.projectiles).toHaveLength(6);
    for (const p of state.projectiles) {
      for (const pt of [p.origin, p.position, p.aim]) {
        expect(Number.isFinite(pt.x) && Number.isFinite(pt.y)).toBe(true);
        expect(pt.x).toBeGreaterThanOrEqual(0);
        expect(pt.x).toBeLessThan(state.width);
        expect(pt.y).toBeGreaterThanOrEqual(0);
        expect(pt.y).toBeLessThan(state.height);
      }
    }
  });

  it.skipIf(!ownedRules?.civilizations?.chinese)('preserves Chu Ko Nu strictly sequential volley burst (non-bulk)', () => {
    for (const [kind, count, expectedDamage] of [['dat-unit-73', 3, 14], ['dat-unit-559', 5, 22]] as const) {
      const state = flatArena(469, ownedRules!, { 1: 'chinese', 2: 'britons' });
      const shooter = addUnit(state, kind, 1, 50.5, 50.5);
      const target = addUnit(state, 'villager', 2, 54.5, 50.5, 1000);
      target.radius = 1;
      updateVisibility(state);
      expect(applyCommand(state, {
        kind: 'order', player: 1, entityIds: [shooter.id], target: target.position, targetId: target.id,
      }).ok).toBe(true);

      const spawnTicks: number[] = [];
      let sawPendingVolley = false;
      for (let t = 0; t < 80 && spawnTicks.length < count; t++) {
        const firstId = state.nextId;
        stepGame(state);
        for (const p of state.projectiles) {
          if (p.id >= firstId && p.shooterId === shooter.id) spawnTicks.push(state.tick);
        }
        if (shooter.attackVolley) sawPendingVolley = true;
      }
      expect(spawnTicks).toHaveLength(count);
      expect(sawPendingVolley).toBe(true);
      // Every arrow in a Chu Ko Nu volley fires on a strictly later tick than the previous arrow.
      for (let i = 1; i < spawnTicks.length; i++) {
        expect(spawnTicks[i]).toBeGreaterThan(spawnTicks[i - 1]);
      }
      expect(applyCommand(state, { kind: 'stop', player: 1, entityIds: [shooter.id] }).ok).toBe(true);
      until(state, () => state.projectiles.length === 0, 100);
      expect(target.maxHp - target.hp).toBe(expectedDamage);
    }
  });
});

describe('P2-2: deterministic multi-projectile origin spread for Castles, Towers, TCs & Hulks (#467)', () => {
  function lateralComponents(from: Point, to: Point, origins: Point[]): { lateral: number[]; longitudinal: number[] } {
    const dx = to.x - from.x, dy = to.y - from.y;
    const len = Math.hypot(dx, dy);
    const ux = dx / len, uy = dy / len;
    const nx = -uy, ny = ux;
    return {
      lateral: origins.map(o => (o.x - from.x) * nx + (o.y - from.y) * ny),
      longitudinal: origins.map(o => (o.x - from.x) * ux + (o.y - from.y) * uy),
    };
  }

  it.each([
    { label: 'cardinal east', targetPos: { x: 46.5, y: 40.5 } },
    { label: 'diagonal south-east', targetPos: { x: 45.5, y: 45.5 } },
  ])('fans Castle 5-arrow volley symmetrically perpendicular to target ($label) while keeping arrow 0 centered', ({ targetPos }) => {
    const state = flatArena(470, ownedRules ?? FALLBACK_RULES);
    const castle = addBuilding(state, 'castle', 1, 40.5, 40.5);
    const target = addUnit(state, 'villager', 2, targetPos.x, targetPos.y, 1000);
    updateVisibility(state);

    until(state, () => state.projectiles.some(p => p.shooterId === castle.id), 60);
    const arrows = state.projectiles.filter(p => p.shooterId === castle.id);
    expect(arrows).toHaveLength(5);

    const { lateral, longitudinal } = lateralComponents(castle.position, target.position, arrows.map(a => a.origin));
    expect(arrows[0].origin).toEqual(castle.position);
    expect(lateral[0]).toBeCloseTo(0, 9);
    // Symmetric pairs (+0.22, -0.22, +0.44, -0.44) perpendicular to firing vector.
    expect(lateral[1]).toBeCloseTo(0.22, 6);
    expect(lateral[2]).toBeCloseTo(-0.22, 6);
    expect(lateral[3]).toBeCloseTo(0.44, 6);
    expect(lateral[4]).toBeCloseTo(-0.44, 6);
    for (const lon of longitudinal) expect(lon).toBeCloseTo(0, 9);

    // Every arrow stays inside tile (40, 40) from (40.5, 40.5) and hits cleanly with deterministic JSON resume.
    for (const a of arrows) {
      expect(Math.floor(a.origin.x)).toBe(40);
      expect(Math.floor(a.origin.y)).toBe(40);
    }
    castle.attackCooldown = 9999;
    const saved: GameState = JSON.parse(JSON.stringify(state));
    until(state, () => state.projectiles.length === 0, 80);
    while (saved.tick < state.tick) stepGame(saved);
    expect(synchronizationHash(saved)).toBe(synchronizationHash(state));
    expect(target.maxHp - target.hp).toBe(55);
  });

  it('keeps single-arrow Watch Tower centered and spreads garrisoned Watch Tower & Town Center volleys symmetrically', () => {
    // 1. Ungarrisoned Watch Tower (1 arrow -> exact center).
    {
      const state = flatArena(471, FALLBACK_RULES);
      const tower = addBuilding(state, 'watch-tower', 1, 40.5, 40.5);
      addUnit(state, 'villager', 2, 45.5, 40.5, 1000);
      updateVisibility(state);
      until(state, () => state.projectiles.some(p => p.shooterId === tower.id), 60);
      const arrows = state.projectiles.filter(p => p.shooterId === tower.id);
      expect(arrows).toHaveLength(1);
      expect(arrows[0].origin).toEqual(tower.position);
    }

    // 2. Garrisoned Watch Tower (5 arrows -> arrow 0 centered, 1..4 fanned across ±0.34).
    {
      const state = flatArena(472, FALLBACK_RULES);
      const tower = addBuilding(state, 'watch-tower', 1, 40.5, 40.5);
      tower.garrison = Array.from({ length: 5 }, () => {
        const a = addUnit(state, 'archer', 1, 40.5, 40.5);
        state.entities = state.entities.filter(e => e.id !== a.id);
        return a;
      });
      const target = addUnit(state, 'villager', 2, 45.5, 40.5, 1000);
      updateVisibility(state);
      until(state, () => state.projectiles.some(p => p.shooterId === tower.id), 60);
      const arrows = state.projectiles.filter(p => p.shooterId === tower.id);
      expect(arrows.length).toBeGreaterThanOrEqual(4);
      expect(arrows[0].origin).toEqual(tower.position);
      const { lateral } = lateralComponents(tower.position, target.position, arrows.map(a => a.origin));
      expect(new Set(lateral.map(v => v.toFixed(4))).size).toBe(arrows.length);
      for (const v of lateral) expect(Math.abs(v)).toBeLessThanOrEqual(0.34 + 1e-9);
    }

    // 3. Garrisoned Town Center (`ownProjectile: false`: 1 arrow -> centered; 5 arrows -> arrow 0 centered, 1..4 fanned).
    for (const garrisonCount of [1, 5]) {
      const state = flatArena(473 + garrisonCount, FALLBACK_RULES);
      const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
      tc.position = { x: 40.5, y: 40.5 };
      tc.garrison = Array.from({ length: garrisonCount }, () => {
        const v = addUnit(state, 'villager', 1, 40.5, 40.5);
        state.entities = state.entities.filter(e => e.id !== v.id);
        return v;
      });
      const target = addUnit(state, 'villager', 2, 44.5, 40.5, 1000);
      updateVisibility(state);
      until(state, () => state.projectiles.some(p => p.shooterId === tc.id), 60);
      const arrows = state.projectiles.filter(p => p.shooterId === tc.id);
      expect(arrows).toHaveLength(garrisonCount);
      expect(arrows[0].origin).toEqual(tc.position);
      if (garrisonCount > 1) {
        const { lateral } = lateralComponents(tc.position, target.position, arrows.map(a => a.origin));
        expect(lateral[1]).toBeCloseTo(0.22, 6);
        expect(lateral[2]).toBeCloseTo(-0.22, 6);
        expect(lateral[3]).toBeCloseTo(0.44, 6);
        expect(lateral[4]).toBeCloseTo(-0.44, 6);
      }
    }
  });

  const hulkCases: { label: string; rules: GameRules; kind: UnitKind }[] = [
    { label: 'fallback hulk', rules: FALLBACK_RULES, kind: 'hulk' },
    { label: 'fallback war-hulk', rules: FALLBACK_RULES, kind: 'war-hulk' },
    ...(ownedRules ? [
      { label: 'owned hulk', rules: ownedRules, kind: 'hulk' as UnitKind },
      { label: 'owned war-hulk', rules: ownedRules, kind: 'war-hulk' as UnitKind },
      { label: 'owned carrack', rules: ownedRules, kind: 'dat-unit-2628' as UnitKind },
    ] : []),
  ];

  it.each(hulkCases)('$label spreads 3-bolt broadside symmetrically with bolt 0 centered and preserves full damage & determinism', ({ rules, kind }) => {
    const state = flatArena(479, rules);
    state.terrain.fill(1); // open water
    const ship = addUnit(state, kind, 1, 40.5, 40.5);
    const target = addUnit(state, 'transport-ship', 2, 42.0, 40.5, 1000);
    updateVisibility(state);
    expect(applyCommand(state, {
      kind: 'order', player: 1, entityIds: [ship.id], target: target.position, targetId: target.id,
    }).ok).toBe(true);

    until(state, () => state.projectiles.some(p => p.shooterId === ship.id), 60);
    const bolts = state.projectiles.filter(p => p.shooterId === ship.id);
    expect(bolts).toHaveLength(3);

    const { lateral, longitudinal } = lateralComponents(ship.position, target.position, bolts.map(b => b.origin));
    expect(bolts[0].origin).toEqual(ship.position);
    expect(lateral[0]).toBeCloseTo(0, 9);
    expect(lateral[1]).toBeCloseTo(0.38, 6);
    expect(lateral[2]).toBeCloseTo(-0.38, 6);
    for (const lon of longitudinal) expect(lon).toBeCloseTo(0, 9);

    expect(applyCommand(state, { kind: 'stop', player: 1, entityIds: [ship.id] }).ok).toBe(true);
    const saved: GameState = JSON.parse(JSON.stringify(state));
    until(state, () => state.projectiles.length === 0, 60);
    while (saved.tick < state.tick) stepGame(saved);
    expect(synchronizationHash(saved)).toBe(synchronizationHash(state));

    const perBolt = computeDamage(
      unitRulesFor(state, 1, kind).attacks,
      unitRulesFor(state, 2, 'transport-ship').armors,
    );
    expect(target.maxHp - target.hp).toBe(perBolt * 3);
  });

  it('keeps multi-shot spread deterministic across repeated runs with identical seed', () => {
    const capture = () => {
      const state = flatArena(480, FALLBACK_RULES);
      const castle = addBuilding(state, 'castle', 1, 40.5, 40.5);
      addUnit(state, 'villager', 2, 46.5, 42.5, 1000);
      updateVisibility(state);
      until(state, () => state.projectiles.length > 0, 60);
      return {
        origins: state.projectiles.map(p => p.origin),
        hash: checksumState(state),
        sync: synchronizationHash(state),
      };
    };
    expect(capture()).toEqual(capture());
  });
});
