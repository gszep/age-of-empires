import { describe, expect, it } from 'vitest';
import { FALLBACK_RULES, groundAllows, restrictionOf, type GameRules } from './data';
import { applyCommand, canAutoScout, createGame, stepGame } from './game';
import { createArmyGame, type ArmySeatSetup } from './army-scenario';
import { observe } from './observe';
import { checksumState } from './checksum';
import { createReplayGame } from './replay';
import { synchronizationHash } from '../shared/checksum';
import { explain, validateCommand, validateCommandForState, validateObservation } from '../protocol/validate';
import { buildNavGrid, distance, isBlocked, tileOf } from './nav';
import { rulesForPlayer } from './civilizations';
import { MATCH_FORMAT_VERSION } from '../protocol/types';
import type { Entity, GameState, PlayerId, Point, UnitKind } from './types';
import { playerFor, visibilityFor } from './army-teams';

function exploredCount(state: GameState, player: PlayerId = 1): number {
  let count = 0;
  for (const cell of visibilityFor(state, player).explored) count += cell;
  return count;
}

function scoutOf(state: GameState, player: PlayerId = 1): Entity {
  const scout = state.entities.find(e => !e.dead && e.owner === player && e.kind === 'scout-cavalry');
  if (!scout) throw new Error(`missing scout for player ${player}`);
  return scout;
}

function step(state: GameState, ticks: number): void {
  for (let i = 0; i < ticks; i++) stepGame(state);
}

/** Find a passable, explored tile at least `minDist` away from `origin`. */
function findPassableTileNear(state: GameState, origin: Point, minDist: number, maxDist: number, owner: PlayerId = 1): Point {
  const scout = scoutOf(state, owner);
  const grid = buildNavGrid(state, undefined, owner, restrictionOf(rulesForPlayer(state, owner), scout));
  for (let radius = Math.ceil(minDist); radius <= Math.floor(maxDist); radius++) {
    for (let dy = -radius; dy <= radius; dy++) {
      for (let dx = -radius; dx <= radius; dx++) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== radius) continue;
        const tx = Math.floor(origin.x) + dx;
        const ty = Math.floor(origin.y) + dy;
        if (isBlocked(grid, tx, ty)) continue;
        const p = { x: tx + 0.5, y: ty + 0.5 };
        const d = distance(origin, p);
        if (d >= minDist && d <= maxDist) return p;
      }
    }
  }
  throw new Error('no passable tile found in range');
}

describe('Auto Scout (#387)', () => {
  describe('command schema, observation schema and ownership validation', () => {
    it('validates auto-scout commands against the public and army schemas', () => {
      expect(validateCommand({ kind: 'auto-scout', player: 1, entityIds: [5] }), explain(validateCommand)).toBe(true);
      expect(validateCommand({ kind: 'auto-scout', player: 2, entityIds: [5, 8] }), explain(validateCommand)).toBe(true);
      expect(validateCommand({ kind: 'auto-scout', player: 1, entityIds: [] })).toBe(false);
      expect(validateCommand({ kind: 'auto-scout', player: 1 })).toBe(false);
      expect(validateCommand({ kind: 'auto-scout', player: 3, entityIds: [5] })).toBe(false);
      expect(validateCommand({ kind: 'auto-scout', player: 1, entityIds: [5], extra: true })).toBe(false);
      expect(validateCommand({ kind: 'auto-scout', player: 1, entityIds: [1.5] })).toBe(false);

      const army = createArmyGame(7, FALLBACK_RULES, [
        { id: 1, team: 1, civ: 'open' },
        { id: 3, team: 1, civ: 'open' },
        { id: 5, team: 2, civ: 'open' },
      ]);
      expect(validateCommandForState(army, { kind: 'auto-scout', player: 3, entityIds: [5] })).toBe(true);
      expect(validateCommandForState(army, { kind: 'auto-scout', player: 4, entityIds: [5] })).toBe(false);
    });

    it('emits schema-valid observations and hides auto-scout orders from enemies', () => {
      const state = createGame(7);
      const scout = scoutOf(state, 1);
      expect(applyCommand(state, { kind: 'auto-scout', player: 1, entityIds: [scout.id] })).toEqual({ ok: true });
      step(state, 5);

      const ownObs = observe(state, 1);
      expect(validateObservation(ownObs), explain(validateObservation)).toBe(true);
      const observedOwn = ownObs.entities.find(e => e.id === scout.id)!;
      expect(observedOwn.order).toBe('auto-scout');
      expect(observedOwn.activity).toBe('moving');

      // Make P1's scout visible to P2 and verify order/activity stay private.
      visibilityFor(state, 2).visible.fill(1);
      const enemyObs = observe(state, 2);
      expect(validateObservation(enemyObs), explain(validateObservation)).toBe(true);
      const observedByEnemy = enemyObs.entities.find(e => e.id === scout.id)!;
      expect(observedByEnemy.order).toBeUndefined();
      expect(observedByEnemy.activity).toBeUndefined();
    });

    it('rejects enemy, Gaia, dead, and non-scout units', () => {
      const state = createGame(7);
      const p1Villager = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
      const p1Tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
      const p2Scout = scoutOf(state, 2);
      const sheep = state.entities.find(e => e.kind === 'sheep')!;

      expect(applyCommand(state, { kind: 'auto-scout', player: 1, entityIds: [p2Scout.id] }).ok).toBe(false);
      expect(p2Scout.order.kind).toBe('idle');

      expect(applyCommand(state, { kind: 'auto-scout', player: 1, entityIds: [p1Villager.id] }).ok).toBe(false);
      expect(applyCommand(state, { kind: 'auto-scout', player: 1, entityIds: [p1Tc.id] }).ok).toBe(false);
      expect(applyCommand(state, { kind: 'auto-scout', player: 1, entityIds: [sheep.id] }).ok).toBe(false);

      // Gaia scout (e.g. landmark horse) cannot be ordered by a player.
      const gaiaScout: Entity = {
        id: state.nextId++, kind: 'scout-cavalry', owner: 0, position: { x: 40.5, y: 40.5 },
        hp: 45, maxHp: 45, radius: 0.25, activity: 'idle', order: { kind: 'idle' },
      };
      state.entities.push(gaiaScout);
      expect(canAutoScout(state, gaiaScout)).toBe(false);
      expect(applyCommand(state, { kind: 'auto-scout', player: 1, entityIds: [gaiaScout.id] }).ok).toBe(false);

      // Non-scout cavalry (knight) is not eligible.
      const knightRules = state.rules.units.knight;
      const knight: Entity = {
        id: state.nextId++, kind: 'knight', owner: 1, position: { x: 35.5, y: 60.5 },
        hp: knightRules.hp, maxHp: knightRules.hp, radius: knightRules.radius,
        activity: 'idle', order: { kind: 'idle' },
      };
      state.entities.push(knight);
      expect(canAutoScout(state, knight)).toBe(false);
      expect(applyCommand(state, { kind: 'auto-scout', player: 1, entityIds: [knight.id] }).ok).toBe(false);

      // Dead owned scout is rejected.
      const p1Scout = scoutOf(state, 1);
      p1Scout.dead = true;
      expect(applyCommand(state, { kind: 'auto-scout', player: 1, entityIds: [p1Scout.id] }).ok).toBe(false);
    });
  });

  describe('exploration on generated maps', () => {
    it.each([
      ['black-forest', 7],
      ['arabia', 7],
    ] as const)('expands explored ground across repeated legs on %s seed %d while staying on passable land', (map, seed) => {
      const state = createGame(seed, FALLBACK_RULES, undefined, map);
      const scout = scoutOf(state, 1);
      const beforeExplored = exploredCount(state, 1);
      const rules = rulesForPlayer(state, 1);
      const row = restrictionOf(rules, scout);
      const seenTargets = new Set<string>();
      const visitedTiles = new Set<string>();

      expect(applyCommand(state, { kind: 'auto-scout', player: 1, entityIds: [scout.id] })).toEqual({ ok: true });
      expect(scout.order.kind).toBe('auto-scout');

      for (let t = 0; t < 1200; t++) {
        stepGame(state);
        const tile = tileOf(scout.position);
        expect(tile.x).toBeGreaterThanOrEqual(0);
        expect(tile.x).toBeLessThan(state.width);
        expect(tile.y).toBeGreaterThanOrEqual(0);
        expect(tile.y).toBeLessThan(state.height);
        expect(
          groundAllows(rules, row, state.terrain[tile.y * state.width + tile.x]),
          `tick ${t}: scout entered impassable terrain ${state.terrain[tile.y * state.width + tile.x]} at (${tile.x},${tile.y})`,
        ).toBe(true);
        visitedTiles.add(`${tile.x},${tile.y}`);
        if (scout.order.kind === 'auto-scout' && scout.order.target) {
          seenTargets.add(`${scout.order.target.x},${scout.order.target.y}`);
        }
      }

      const afterExplored = exploredCount(state, 1);
      expect(afterExplored - beforeExplored).toBeGreaterThan(350);
      expect(seenTargets.size).toBeGreaterThanOrEqual(6);
      expect(visitedTiles.size).toBeGreaterThan(30);
    });

    it('stays on land and terminates cleanly once the home island is explored on Islands', () => {
      const state = createGame(7, FALLBACK_RULES, undefined, 'islands');
      const scout = scoutOf(state, 1);
      const rules = rulesForPlayer(state, 1);
      const row = restrictionOf(rules, scout);
      // Pre-explore everything outside a 10-tile ring around P1's scout so the
      // home island coastline pocket finishes cleanly within the test window.
      for (let y = 0; y < state.height; y++) {
        for (let x = 0; x < state.width; x++) {
          if (Math.hypot(x + 0.5 - scout.position.x, y + 0.5 - scout.position.y) > 10) {
            visibilityFor(state, 1).explored[y * state.width + x] = 1;
          }
        }
      }
      const before = exploredCount(state, 1);
      expect(applyCommand(state, { kind: 'auto-scout', player: 1, entityIds: [scout.id] })).toEqual({ ok: true });

      let terminatedAt = -1;
      for (let t = 0; t < 1500; t++) {
        stepGame(state);
        const tile = tileOf(scout.position);
        expect(groundAllows(rules, row, state.terrain[tile.y * state.width + tile.x])).toBe(true);
        if (scout.order.kind === 'idle') {
          terminatedAt = t;
          break;
        }
      }
      expect(terminatedAt).toBeGreaterThan(0);
      expect(exploredCount(state, 1)).toBeGreaterThan(before);
      expect(scout.activity).toBe('idle');
      const restPos = { ...scout.position };
      step(state, 60);
      expect(scout.order.kind).toBe('idle');
      expect(scout.position).toEqual(restPos);
    });
  });

  describe('expanding rings around the home Town Center (#428)', () => {
    /** Explored fraction of the tile disk `radius` tiles around `center`. */
    function exploredDiskFraction(state: GameState, player: PlayerId, center: Point, radius: number): number {
      const explored = visibilityFor(state, player).explored;
      let hit = 0;
      let total = 0;
      for (let y = 0; y < state.height; y++) {
        for (let x = 0; x < state.width; x++) {
          const dx = x + 0.5 - center.x;
          const dy = y + 0.5 - center.y;
          if (dx * dx + dy * dy > radius * radius) continue;
          total++;
          if (explored[y * state.width + x] === 1) hit++;
        }
      }
      return total > 0 ? hit / total : 1;
    }

    /** Explored fraction per 45-degree sector of the annulus `[inner, outer]`
     * around `center`: `min` catches a dark wedge a single corridor leaves. */
    function exploredAnnulusSectors(
      state: GameState, player: PlayerId, center: Point, inner: number, outer: number,
    ): { min: number; avg: number } {
      const explored = visibilityFor(state, player).explored;
      const hit = new Array(8).fill(0);
      const total = new Array(8).fill(0);
      for (let y = 0; y < state.height; y++) {
        for (let x = 0; x < state.width; x++) {
          const dx = x + 0.5 - center.x;
          const dy = y + 0.5 - center.y;
          const d = Math.hypot(dx, dy);
          if (d < inner || d > outer) continue;
          const sector = Math.min(7, Math.floor(((Math.atan2(dy, dx) + Math.PI) / (Math.PI * 2)) * 8));
          total[sector]++;
          if (explored[y * state.width + x] === 1) hit[sector]++;
        }
      }
      const fractions = hit.map((h, i) => (total[i] > 0 ? h / total[i] : 1));
      return { min: Math.min(...fractions), avg: fractions.reduce((a, b) => a + b, 0) / fractions.length };
    }

    /** Fraction of living entities matching `matches` within `radius` of
     * `center` that stand on explored tiles (1 when there are none). */
    function discoveredFraction(
      state: GameState, player: PlayerId, center: Point, radius: number,
      matches: (entity: Entity) => boolean,
    ): number {
      const explored = visibilityFor(state, player).explored;
      let found = 0;
      let total = 0;
      for (const entity of state.entities) {
        if (entity.dead || !matches(entity)) continue;
        if (distance(center, entity.position) > radius) continue;
        total++;
        const tx = Math.floor(entity.position.x);
        const ty = Math.floor(entity.position.y);
        if (explored[ty * state.width + tx] === 1) found++;
      }
      return total > 0 ? found / total : 1;
    }

    it.each([
      ['arabia', () => createGame(7, FALLBACK_RULES, undefined, 'arabia')],
      ['5-player black-forest', () => createArmyGame(7, FALLBACK_RULES,
        [1, 2, 3, 4, 5].map((id): ArmySeatSetup => ({ id: id as PlayerId, team: id, civ: 'open' })),
        { map: 'black-forest' })],
    ] as const)('sweeps expanding rings outward from the TC on %s instead of bee-lining into a corner', (_label, make) => {
      const state = make();
      const scout = scoutOf(state, 1);
      const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
      const distFromTc = () => distance(scout.position, tc.position);
      expect(applyCommand(state, { kind: 'auto-scout', player: 1, entityIds: [scout.id] })).toEqual({ ok: true });

      // The first leg leaves tangentially — at least 45 degrees off the TC
      // radius — where the pre-#428 radial heading set out for the map edge.
      expect(scout.order.kind).toBe('auto-scout');
      if (scout.order.kind === 'auto-scout' && scout.order.target) {
        const radial = { x: scout.position.x - tc.position.x, y: scout.position.y - tc.position.y };
        const leg = { x: scout.order.target.x - scout.position.x, y: scout.order.target.y - scout.position.y };
        const cos = (radial.x * leg.x + radial.y * leg.y) / (Math.hypot(radial.x, radial.y) * Math.hypot(leg.x, leg.y));
        expect(Math.abs(cos)).toBeLessThanOrEqual(Math.SQRT1_2);
      }

      // First 400 ticks: the scout circles the innermost ring around its TC
      // rather than running one radial corridor toward a corner.
      let maxDist = 0;
      for (let t = 1; t <= 400; t++) {
        stepGame(state);
        maxDist = Math.max(maxDist, distFromTc());
      }
      expect(exploredDiskFraction(state, 1, tc.position, 12)).toBeGreaterThanOrEqual(0.65);
      expect(maxDist).toBeLessThanOrEqual(20);

      // By 800 ticks the inner disk is thoroughly uncovered from all sides.
      for (let t = 401; t <= 800; t++) {
        stepGame(state);
        maxDist = Math.max(maxDist, distFromTc());
      }
      expect(scout.order.kind).toBe('auto-scout');
      expect(exploredDiskFraction(state, 1, tc.position, 10)).toBeGreaterThanOrEqual(0.88);
      expect(exploredDiskFraction(state, 1, tc.position, 12)).toBeGreaterThanOrEqual(0.85);
      expect(exploredAnnulusSectors(state, 1, tc.position, 6, 16).avg).toBeGreaterThanOrEqual(0.55);
      expect(maxDist).toBeLessThanOrEqual(25);
      const maxDist800 = maxDist;

      // By 1600 ticks every sector of the ring is swept and the opening's
      // nearby sheep, berries, gold, stone and woodlines all stand on
      // explored ground — the resource-shaped hole the radial corridor left.
      for (let t = 801; t <= 1600; t++) {
        stepGame(state);
        maxDist = Math.max(maxDist, distFromTc());
      }
      expect(exploredAnnulusSectors(state, 1, tc.position, 4, 12).min).toBeGreaterThanOrEqual(0.9);
      expect(exploredDiskFraction(state, 1, tc.position, 12)).toBeGreaterThanOrEqual(0.95);
      expect(discoveredFraction(state, 1, tc.position, 12, e => e.kind === 'resource')).toBeGreaterThanOrEqual(0.95);
      expect(discoveredFraction(state, 1, tc.position, 12,
        e => e.kind === 'resource' && e.resourceKind !== 'wood')).toBeGreaterThanOrEqual(0.95);
      expect(discoveredFraction(state, 1, tc.position, 12,
        e => e.kind === 'sheep' || e.kind === 'deer' || e.kind === 'boar')).toBeGreaterThanOrEqual(0.95);
      // The spiral keeps emanating outward — past its 800-tick radius, but
      // still in rings: nowhere near the map's corners yet.
      expect(maxDist).toBeGreaterThan(maxDist800);
      expect(maxDist).toBeLessThanOrEqual(32);
    });
  });

  describe('eligible units, trained scouts and multi-unit selection', () => {
    it('works on a freshly trained Scout Cavalry, Light Cavalry, and Inca Champi Scout', () => {
      const state = createGame(7);
      playerFor(state, 1).age = 2;
      playerFor(state, 1).food = 1000;
      playerFor(state, 1).wood = 1000;
      const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
      const stablePos = findPassableTileNear(state, tc.position, 4, 8, 1);
      const stableRules = state.rules.buildings.stable;
      const stable: Entity = {
        id: state.nextId++, kind: 'stable', owner: 1, position: stablePos,
        hp: stableRules.hp, maxHp: stableRules.hp, radius: stableRules.radius,
        activity: 'idle', order: { kind: 'idle' },
      };
      state.entities.push(stable);
      const startingScoutId = scoutOf(state, 1).id;

      expect(applyCommand(state, { kind: 'train', player: 1, buildingId: stable.id, unit: 'scout-cavalry' })).toEqual({ ok: true });
      const trainTicks = Math.ceil(state.rules.units['scout-cavalry'].trainSeconds * 20) + 5;
      step(state, trainTicks);

      const trained = state.entities.find(e => !e.dead && e.owner === 1 && e.kind === 'scout-cavalry' && e.id !== startingScoutId);
      expect(trained).toBeDefined();
      expect(canAutoScout(state, trained!)).toBe(true);
      const startPos = { ...trained!.position };
      const before = exploredCount(state, 1);
      expect(applyCommand(state, { kind: 'auto-scout', player: 1, entityIds: [trained!.id] })).toEqual({ ok: true });
      step(state, 400);
      expect(distance(startPos, trained!.position)).toBeGreaterThan(8);
      expect(exploredCount(state, 1)).toBeGreaterThan(before);

      // Light Cavalry upgrade line is also eligible.
      const lcRules = state.rules.units['light-cavalry'];
      const lc: Entity = {
        id: state.nextId++, kind: 'light-cavalry', owner: 1,
        position: findPassableTileNear(state, tc.position, 3, 7, 1),
        hp: lcRules.hp, maxHp: lcRules.hp, radius: lcRules.radius,
        activity: 'idle', order: { kind: 'idle' },
      };
      state.entities.push(lc);
      expect(canAutoScout(state, lc)).toBe(true);
      expect(applyCommand(state, { kind: 'auto-scout', player: 1, entityIds: [lc.id] })).toEqual({ ok: true });
      expect(lc.order.kind).toBe('auto-scout');

      // Inca Champi Scout (`startingScout: 'dat-unit-2550'`) is eligible too.
      const incaRules: GameRules = structuredClone(FALLBACK_RULES);
      incaRules.civilization = { ...incaRules.civilization, key: 'incas', startingScout: 'dat-unit-2550' as UnitKind };
      incaRules.units['dat-unit-2550' as UnitKind] = {
        ...incaRules.units['scout-cavalry'], datId: 2550, datClass: 6,
      };
      const incaGame = createGame(7, incaRules);
      const champi = incaGame.entities.find(e => e.owner === 1 && e.kind === ('dat-unit-2550' as UnitKind))!;
      expect(champi).toBeDefined();
      expect(canAutoScout(incaGame, champi)).toBe(true);
      expect(applyCommand(incaGame, { kind: 'auto-scout', player: 1, entityIds: [champi.id] })).toEqual({ ok: true });
      expect(champi.order.kind).toBe('auto-scout');
    });

    it('handles multi-unit selections: fans out multiple scouts and leaves non-scouts untouched', () => {
      const state = createGame(7);
      const scout1 = scoutOf(state, 1);
      const villager = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
      const scoutRules = state.rules.units['scout-cavalry'];
      const scout2: Entity = {
        id: state.nextId++, kind: 'scout-cavalry', owner: 1,
        position: findPassableTileNear(state, scout1.position, 1, 3, 1),
        hp: scoutRules.hp, maxHp: scoutRules.hp, radius: scoutRules.radius,
        activity: 'idle', order: { kind: 'idle' },
      };
      state.entities.push(scout2);

      const villagerBefore = { ...villager.position };
      expect(applyCommand(state, {
        kind: 'auto-scout', player: 1, entityIds: [scout1.id, scout2.id, villager.id],
      })).toEqual({ ok: true });

      expect(scout1.order.kind).toBe('auto-scout');
      expect(scout2.order.kind).toBe('auto-scout');
      expect(villager.order.kind).toBe('idle');

      // Multiple scouts receive distinct targets so they spread out.
      expect(scout1.order.kind === 'auto-scout' && scout2.order.kind === 'auto-scout').toBe(true);
      if (scout1.order.kind === 'auto-scout' && scout2.order.kind === 'auto-scout') {
        expect(scout1.order.target).toBeDefined();
        expect(scout2.order.target).toBeDefined();
        expect(distance(scout1.order.target!, scout2.order.target!)).toBeGreaterThan(2);
      }

      step(state, 100);
      expect(villager.order.kind).toBe('idle');
      expect(distance(villagerBefore, villager.position)).toBeLessThan(0.5);
    });
  });

  describe('immediate control hand-back with no resumption', () => {
    it('cancels Auto Scout immediately on Stop and stays idle afterward', () => {
      const state = createGame(7, FALLBACK_RULES, undefined, 'black-forest');
      const scout = scoutOf(state, 1);
      expect(applyCommand(state, { kind: 'auto-scout', player: 1, entityIds: [scout.id] })).toEqual({ ok: true });
      step(state, 80);
      expect(scout.order.kind).toBe('auto-scout');

      expect(applyCommand(state, { kind: 'stop', player: 1, entityIds: [scout.id] })).toEqual({ ok: true });
      expect(scout.order.kind).toBe('idle');
      expect(scout.activity).toBe('idle');
      expect(scout.path).toBeUndefined();

      const stoppedAt = { ...scout.position };
      step(state, 200);
      expect(scout.order.kind).toBe('idle');
      expect(scout.activity).toBe('idle');
      expect(distance(stoppedAt, scout.position)).toBeLessThan(0.05);
    });

    it('cancels Auto Scout immediately on a manual move order and does not resume after arrival', () => {
      const state = createGame(7, FALLBACK_RULES, undefined, 'black-forest');
      const scout = scoutOf(state, 1);
      expect(applyCommand(state, { kind: 'auto-scout', player: 1, entityIds: [scout.id] })).toEqual({ ok: true });
      step(state, 80);
      expect(scout.order.kind).toBe('auto-scout');

      const manualGoal = findPassableTileNear(state, scout.position, 2, 4, 1);
      expect(applyCommand(state, {
        kind: 'order', player: 1, entityIds: [scout.id], target: manualGoal,
      })).toEqual({ ok: true });
      expect(scout.order).toEqual({ kind: 'move', target: manualGoal });

      // Step until arrival at the manual destination.
      for (let t = 0; t < 200 && scout.order.kind !== 'idle'; t++) stepGame(state);
      expect(scout.order.kind).toBe('idle');
      expect(distance(scout.position, manualGoal)).toBeLessThan(0.5);

      // Must NOT resume Auto Scout after arriving!
      const settledAt = { ...scout.position };
      step(state, 200);
      expect(scout.order.kind).toBe('idle');
      expect(scout.activity).toBe('idle');
      expect(distance(settledAt, scout.position)).toBeLessThan(0.05);
    });

    it('cancels Auto Scout immediately even on a shift-queued manual order', () => {
      const state = createGame(7);
      const scout = scoutOf(state, 1);
      expect(applyCommand(state, { kind: 'auto-scout', player: 1, entityIds: [scout.id] })).toEqual({ ok: true });
      step(state, 40);
      expect(scout.order.kind).toBe('auto-scout');

      const wp1 = findPassableTileNear(state, scout.position, 2, 3.5, 1);
      const wp2 = findPassableTileNear(state, wp1, 2, 3.5, 1);
      expect(applyCommand(state, { kind: 'order', player: 1, entityIds: [scout.id], target: wp1, queue: true })).toEqual({ ok: true });
      expect(scout.order).toEqual({ kind: 'move', target: wp1 });
      expect(applyCommand(state, { kind: 'order', player: 1, entityIds: [scout.id], target: wp2, queue: true })).toEqual({ ok: true });
      expect(scout.orderQueue).toHaveLength(1);

      for (let t = 0; t < 400 && (scout.order.kind !== 'idle' || scout.orderQueue?.length); t++) stepGame(state);
      expect(scout.order.kind).toBe('idle');
      expect(distance(scout.position, wp2)).toBeLessThan(0.5);

      const settledAt = { ...scout.position };
      step(state, 150);
      expect(scout.order.kind).toBe('idle');
      expect(distance(settledAt, scout.position)).toBeLessThan(0.05);
    });

    it('cancels Auto Scout immediately on a manual attack order and does not resume after the kill', () => {
      const state = createGame(7);
      const scout = scoutOf(state, 1);
      expect(applyCommand(state, { kind: 'auto-scout', player: 1, entityIds: [scout.id] })).toEqual({ ok: true });
      step(state, 20);
      expect(scout.order.kind).toBe('auto-scout');

      const enemyPos = findPassableTileNear(state, scout.position, 1.5, 2.5, 1);
      const enemy: Entity = {
        id: state.nextId++, kind: 'villager', owner: 2, position: enemyPos,
        hp: 2, maxHp: 25, radius: 0.2, activity: 'idle', order: { kind: 'idle' },
      };
      state.entities.push(enemy);
      stepGame(state);

      expect(applyCommand(state, {
        kind: 'order', player: 1, entityIds: [scout.id], target: enemy.position, targetId: enemy.id,
      })).toEqual({ ok: true });
      expect(scout.order).toEqual({ kind: 'attack', targetId: enemy.id });

      for (let t = 0; t < 200 && !enemy.dead; t++) stepGame(state);
      expect(enemy.dead).toBe(true);
      step(state, 150);
      expect(scout.order.kind).toBe('idle');
    });

    it('cancels Auto Scout immediately on a manual garrison order onto an owned transport', () => {
      const state = createGame(7, FALLBACK_RULES, undefined, 'islands');
      const scout = scoutOf(state, 1);
      expect(applyCommand(state, { kind: 'auto-scout', player: 1, entityIds: [scout.id] })).toEqual({ ok: true });
      step(state, 20);
      expect(scout.order.kind).toBe('auto-scout');

      const shipRules = state.rules.units['transport-ship'];
      const ship: Entity = {
        id: state.nextId++, kind: 'transport-ship', owner: 1,
        position: { x: scout.position.x + 1.5, y: scout.position.y },
        hp: shipRules.hp, maxHp: shipRules.hp, radius: shipRules.radius,
        activity: 'idle', order: { kind: 'idle' },
      };
      state.entities.push(ship);
      expect(applyCommand(state, {
        kind: 'order', player: 1, entityIds: [scout.id], target: ship.position, targetId: ship.id,
      })).toEqual({ ok: true });
      expect(scout.order).toEqual({ kind: 'garrison', targetId: ship.id });
    });
  });

  describe('fog privacy, termination, determinism and save/replay compatibility', () => {
    it('never peeks at unseen enemy positions, relics, resources, or unexplored terrain', () => {
      const a = createGame(7, FALLBACK_RULES, undefined, 'black-forest');
      const b = createGame(7, FALLBACK_RULES, undefined, 'black-forest');

      // Mutate strictly unexplored tiles in `b` far from P1's sight.
      const unseenIds: number[] = [];
      for (let y = 0; y < b.height; y++) {
        for (let x = 0; x < b.width; x++) {
          const idx = y * b.width + x;
          if (visibilityFor(b, 1).explored[idx] === 1) continue;
          const distFromScout = Math.hypot(x + 0.5 - scoutOf(b, 1).position.x, y + 0.5 - scoutOf(b, 1).position.y);
          if (distFromScout > 25) {
            unseenIds.push(idx);
            b.terrain[idx] = (x + y) % 2 === 0 ? 1 : 0; // water / grass swap in dark
          }
        }
      }
      expect(unseenIds.length).toBeGreaterThan(500);

      // Move P2's units/TC and place extra hidden relics/gold in unexplored dark in `b`.
      const farIdx = unseenIds[Math.floor(unseenIds.length / 2)];
      const farPoint = { x: (farIdx % b.width) + 0.5, y: Math.floor(farIdx / b.width) + 0.5 };
      b.entities.push({
        id: b.nextId++, kind: 'relic', owner: 0, position: farPoint,
        hp: 1, maxHp: 1, radius: 0.3, activity: 'idle', order: { kind: 'idle' },
      });
      const p2Tc = b.entities.find(e => e.owner === 2 && e.kind === 'town-center')!;
      p2Tc.position = { ...farPoint };

      const scoutA = scoutOf(a, 1);
      const scoutB = scoutOf(b, 1);
      expect(applyCommand(a, { kind: 'auto-scout', player: 1, entityIds: [scoutA.id] })).toEqual({ ok: true });
      expect(applyCommand(b, { kind: 'auto-scout', player: 1, entityIds: [scoutB.id] })).toEqual({ ok: true });

      // Over 120 ticks (staying well away from the far >25-tile region), both
      // scouts must pick the exact same targets, paths and positions.
      for (let t = 0; t < 120; t++) {
        stepGame(a);
        stepGame(b);
        expect(scoutB.position).toEqual(scoutA.position);
        expect(scoutB.order).toEqual(scoutA.order);
        expect(scoutB.path).toEqual(scoutA.path);
      }
    });

    it('stops cleanly when already fully explored or when an enclosed pocket is finished', () => {
      // Case 1: Map already 100% explored -> stays idle immediately.
      const full = createGame(7);
      visibilityFor(full, 1).explored.fill(1);
      const fullScout = scoutOf(full, 1);
      expect(applyCommand(full, { kind: 'auto-scout', player: 1, entityIds: [fullScout.id] })).toEqual({ ok: true });
      expect(fullScout.order.kind).toBe('idle');
      expect(fullScout.activity).toBe('idle');
      step(full, 40);
      expect(fullScout.order.kind).toBe('idle');

      // Case 2: Scout boxed inside an enclosed 14x14 palisade pen with
      // unexplored ground outside the pen (> LOS away) and inside corners.
      const boxed = createGame(7);
      const scout = scoutOf(boxed, 1);
      // Clear obstacles around scout and build a solid 1-tile-thick wall box of
      // radius 7 tiles (beyond scout's LOS=4, so corners start unexplored while
      // deep outside stays unreachable).
      const cx = Math.floor(scout.position.x);
      const cy = Math.floor(scout.position.y);
      boxed.entities = boxed.entities.filter(e => e.id === scout.id || e.owner === 2 || e.kind === 'town-center');
      const tc1 = boxed.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
      tc1.position = { x: cx + 0.5, y: cy + 0.5 };
      scout.position = { x: cx + 2.5, y: cy + 0.5 };
      // Re-zero P1 exploration and re-seed from current positions.
      visibilityFor(boxed, 1).explored.fill(0);
      visibilityFor(boxed, 1).memory = {};
      const wallRules = boxed.rules.buildings['palisade-wall'];
      const r = 8;
      for (let d = -r; d <= r; d++) {
        for (const [wx, wy] of [
          [cx + d, cy - r], [cx + d, cy + r], [cx - r, cy + d], [cx + r, cy + d],
        ]) {
          boxed.entities.push({
            id: boxed.nextId++, kind: 'resource', owner: 0,
            resourceKind: 'wood', node: 'tree', amount: 100,
            position: { x: wx + 0.5, y: wy + 0.5 },
            hp: 1, maxHp: 1, radius: 0.45,
            activity: 'idle', order: { kind: 'idle' },
          });
        }
      }
      // Surround the pen with a wide water moat so outside land is unreachable.
      for (let y = 0; y < boxed.height; y++) {
        for (let x = 0; x < boxed.width; x++) {
          const dx = Math.abs(x - cx);
          const dy = Math.abs(y - cy);
          if (Math.max(dx, dy) > r) boxed.terrain[y * boxed.width + x] = 1; // water
          else boxed.terrain[y * boxed.width + x] = 0; // grass
        }
      }
      stepGame(boxed); // updates visibility for initial TC + scout
      const before = exploredCount(boxed, 1);

      expect(applyCommand(boxed, { kind: 'auto-scout', player: 1, entityIds: [scout.id] })).toEqual({ ok: true });
      let finishedTick = -1;
      for (let t = 0; t < 1500; t++) {
        stepGame(boxed);
        if (scout.order.kind === 'idle') {
          finishedTick = t;
          break;
        }
      }
      expect(finishedTick).toBeGreaterThan(0);
      expect(exploredCount(boxed, 1)).toBeGreaterThan(before);
      expect(scout.activity).toBe('idle');
      const finalPos = { ...scout.position };
      step(boxed, 60);
      expect(scout.order.kind).toBe('idle');
      expect(scout.position).toEqual(finalPos);
    });

    it('is deterministic with zero extra RNG and survives JSON save/resume and replay identically', () => {
      const a = createGame(7, FALLBACK_RULES, undefined, 'black-forest');
      const b = createGame(7, FALLBACK_RULES, undefined, 'black-forest');
      const initialSeed = a.seed;
      const scoutA = scoutOf(a, 1);
      const scoutB = scoutOf(b, 1);

      expect(applyCommand(a, { kind: 'auto-scout', player: 1, entityIds: [scoutA.id] })).toEqual({ ok: true });
      expect(applyCommand(b, { kind: 'auto-scout', player: 1, entityIds: [scoutB.id] })).toEqual({ ok: true });
      expect(a.seed).toBe(initialSeed);

      step(a, 120);
      step(b, 120);
      expect(checksumState(a)).toBe(checksumState(b));
      expect(synchronizationHash(a)).toBe(synchronizationHash(b));

      // JSON round-trip save/resume mid-auto-scout must reproduce identical state!
      const saved = JSON.parse(JSON.stringify({ ...b, rules: undefined }));
      const resumed: GameState = { ...saved, rules: b.rules };

      step(a, 240);
      step(resumed, 240);
      expect(checksumState(resumed)).toBe(checksumState(a));
      expect(synchronizationHash(resumed)).toBe(synchronizationHash(a));
      expect(scoutOf(resumed, 1).position).toEqual(scoutOf(a, 1).position);
      expect(exploredCount(resumed, 1)).toBe(exploredCount(a, 1));

      // Replay through createReplayGame with auto-scout -> manual hand-back -> stop.
      const commands = [
        { tick: 0, command: { kind: 'auto-scout' as const, player: 1 as const, entityIds: [scoutA.id] } },
        { tick: 150, command: { kind: 'stop' as const, player: 1 as const, entityIds: [scoutA.id] } },
      ];
      const runReplay = () => {
        const s = createReplayGame({
          version: MATCH_FORMAT_VERSION,
          seed: 7,
          map: 'black-forest',
          civilizations: { 1: 'open', 2: 'open' },
          commands,
        }, FALLBACK_RULES);
        for (let t = 0; t <= 220; t++) {
          for (const entry of commands) {
            if (entry.tick === t) expect(applyCommand(s, entry.command).ok).toBe(true);
          }
          stepGame(s);
        }
        return s;
      };
      const r1 = runReplay();
      const r2 = runReplay();
      expect(checksumState(r1)).toBe(checksumState(r2));
      expect(scoutOf(r1, 1).order.kind).toBe('idle');
    });
  });
});
