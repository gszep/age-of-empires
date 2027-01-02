import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { createGame, stepGame, applyCommand, rateOn, holdOf } from './game';
import { createArmyGame } from './army-scenario';
import { FALLBACK_RULES, isUnit, lingersInFog, rulesFromManifest } from './data';
import {
  activeRulesCacheEpoch,
  buildingRulesFor,
  playerAttributeFor,
  unitRulesFor,
  withRulesCache,
} from './rules';
import { isEntityVisible, lineOfSightOf, updateVisibility, type RememberedEntity } from './visibility';
import { checksumState } from './checksum';
import { synchronizationHash } from '../shared/checksum';
import { observe } from './observe';
import { armySeat, occupiedSeats, playerFor, sameSide, seatValue, visibilityFor } from './army-teams';
import { rulesForPlayer } from './civilizations';
import { hasGarrisonFlag } from './garrison';
import type { Entity, GameState, PlayerId } from './types';

const MANIFEST_PATH = 'public/imported/aoe2/manifest.json';

/** Brute-force reference updateVisibility for strict bit-identical parity verification. */
function referenceUpdateVisibility(state: GameState): void {
  let livingById: Map<number, Entity> | undefined;
  const players = occupiedSeats(state);
  let spyingTeams = 0;
  if (state.mode !== 'regicide') {
    for (const p of players) {
      if ((playerAttributeFor(state, p, 'spies') ?? 0) > 0) {
        spyingTeams |= 1 << (armySeat(state, p)?.team ?? p);
      }
    }
  }
  for (const player of players) {
    const visibility = seatValue(state.visibility, player);
    const refreshed = new Set<number>();
    visibility.visible.fill(0);
    const spies = spyingTeams & (1 << (armySeat(state, player)?.team ?? player));
    for (const entity of state.entities) {
      const friendly = sameSide(state, player, entity.owner);
      const spying = spies && entity.owner !== 0 && !friendly;
      if (entity.dead || (!friendly && !spying)) continue;
      if (spying) {
        const sx = Math.floor(entity.position.x), sy = Math.floor(entity.position.y);
        if (sx >= 0 && sx < state.width && sy >= 0 && sy < state.height) {
          const at = sy * state.width + sx;
          visibility.visible[at] = 1;
          visibility.explored[at] = 1;
        }
      }
      const los = lineOfSightOf(state, entity);
      if (los <= 0) continue;
      const losSquared = los * los;
      const cx = entity.position.x, cy = entity.position.y;
      const minX = Math.max(0, Math.floor(cx - los));
      const maxX = Math.min(state.width - 1, Math.ceil(cx + los));
      const minY = Math.max(0, Math.floor(cy - los));
      const maxY = Math.min(state.height - 1, Math.ceil(cy + los));
      for (let y = minY; y <= maxY; y++) {
        for (let x = minX; x <= maxX; x++) {
          const dx = x + 0.5 - cx;
          const dy = y + 0.5 - cy;
          if (dx * dx + dy * dy > losSquared) continue;
          const idx = y * state.width + x;
          visibility.visible[idx] = 1;
          visibility.explored[idx] = 1;
        }
      }
    }
    for (const entity of state.entities) {
      if (entity.owner === player) {
        delete visibility.memory[entity.id];
        continue;
      }
      if (entity.dead) continue;
      if (!isEntityVisible(state, player, entity)) continue;
      if (!lingersInFog(rulesForPlayer(state, entity.owner), entity)) continue;
      const snapshot: RememberedEntity = {
        id: entity.id,
        kind: entity.kind,
        owner: entity.owner,
        x: Math.round(entity.position.x * 100) / 100,
        y: Math.round(entity.position.y * 100) / 100,
        hp: Math.max(0, Math.ceil(entity.hp)),
        maxHp: entity.maxHp,
        lastSeenAt: state.tick,
      };
      if (entity.resourceKind) snapshot.resource = entity.resourceKind;
      if (entity.node) snapshot.node = entity.node;
      if (entity.amount !== undefined) snapshot.amount = Math.floor(entity.amount);
      if (entity.buildProgress !== undefined) snapshot.buildProgress = Math.round(entity.buildProgress * 1000) / 1000;
      if (hasGarrisonFlag(entity)) snapshot.hasGarrison = true;
      visibility.memory[entity.id] = snapshot;
      refreshed.add(entity.id);
    }
    for (const key of Object.keys(visibility.memory)) {
      const remembered = visibility.memory[Number(key)];
      if (refreshed.has(remembered.id)) continue;
      const idx = Math.floor(remembered.y) * state.width + Math.floor(remembered.x);
      if (!visibility.visible[idx]) continue;
      if (!livingById) {
        livingById = new Map();
        for (const e of state.entities) if (!e.dead) livingById.set(e.id, e);
      }
      const live = livingById.get(remembered.id);
      if (!live || (remembered.lastSeenAt !== state.tick && !isEntityVisible(state, player, live))) {
        delete visibility.memory[Number(key)];
      }
    }
  }
}

describe('persistent cross-tick rules cache (#438)', () => {
  it('keeps hot hits scoped across nested states, replaced players/rules and exceptions', () => {
    const first = createGame(4386, structuredClone(FALLBACK_RULES));
    const second = createGame(4387, structuredClone(FALLBACK_RULES));
    playerFor(first, 1).researched.push('loom');
    playerFor(second, 1).researched.push('loom');
    second.rules.units.villager.hp += 10;
    const check = (state: GameState) => {
      const u = unitRulesFor(state, 1, 'villager');
      const b = buildingRulesFor(state, 1, 'house');
      withRulesCache(() => {
        expect(unitRulesFor(state, 1, 'villager')).toEqual(u);
        expect(buildingRulesFor(state, 1, 'house')).toEqual(b);
      });
    };
    check(first); check(second);
    withRulesCache(() => {
      const u = unitRulesFor(first, 1, 'villager'), b = buildingRulesFor(first, 1, 'house');
      withRulesCache(() => unitRulesFor(second, 1, 'villager'));
      expect(unitRulesFor(first, 1, 'villager')).toBe(u);
      expect(buildingRulesFor(first, 1, 'house')).toBe(b);
      first.players = structuredClone(first.players);
      playerFor(first, 1).researched = [];
      expect(unitRulesFor(first, 1, 'villager').hp).toBe(first.rules.units.villager.hp);
      first.rules = structuredClone(first.rules);
      first.rules.buildings.house.hp += 17;
      expect(buildingRulesFor(first, 1, 'house').hp).toBe(first.rules.buildings.house.hp);
    });
    check(first); check(second);
    expect(() => withRulesCache(() => { throw new Error('scope exit'); })).toThrow('scope exit');
    expect(activeRulesCacheEpoch()).toBe(0);
    first.rules.units.villager.hp += 13;
    first.rules.buildings.house.cost.wood += 7;
    check(first);
  });

  it('reuses memoized rule objects across ticks and invalidates on every state/rule mutation', () => {
    const rules = structuredClone(FALLBACK_RULES);
    rules.technologies['hp-boost'] = {
      techId: 99001, name: 'HP Boost', researchedAt: 'barracks', requiresAge: 0,
      researchSeconds: 1, cost: { food: 0, wood: 0, gold: 0, stone: 0 },
      effects: [
        { unit: 'archer', attribute: 'hitPoints', operation: 'add', amount: 11 },
        { unit: 'house', attribute: 'hitPoints', operation: 'add', amount: 50 },
        { resource: 'farmFoodAmount', operation: 'add', amount: 75 },
      ],
    };
    rules.technologies['hp-alt'] = {
      techId: 99002, name: 'HP Alt', researchedAt: 'barracks', requiresAge: 0,
      researchSeconds: 1, cost: { food: 0, wood: 0, gold: 0, stone: 0 },
      effects: [
        { unit: 'archer', attribute: 'hitPoints', operation: 'add', amount: 23 },
        { unit: 'house', attribute: 'hitPoints', operation: 'add', amount: 120 },
        { resource: 'farmFoodAmount', operation: 'add', amount: 150 },
      ],
    };

    const state = createGame(4381, rules);
    playerFor(state, 1).researched.push('hp-boost', 'loom');

    // Cross-tick reuse: two separate withRulesCache ticks return the exact same object references.
    let uTick1 = withRulesCache(() => unitRulesFor(state, 1, 'archer'));
    let bTick1 = withRulesCache(() => buildingRulesFor(state, 1, 'house'));
    let aTick1 = withRulesCache(() => playerAttributeFor(state, 1, 'farmFoodAmount'));
    const epoch1 = withRulesCache(() => activeRulesCacheEpoch());

    let uTick2 = withRulesCache(() => unitRulesFor(state, 1, 'archer'));
    let bTick2 = withRulesCache(() => buildingRulesFor(state, 1, 'house'));
    let aTick2 = withRulesCache(() => playerAttributeFor(state, 1, 'farmFoodAmount'));
    const epoch2 = withRulesCache(() => activeRulesCacheEpoch());

    expect(uTick2).toBe(uTick1);
    expect(bTick2).toBe(bTick1);
    expect(aTick2).toBe(aTick1);
    expect(epoch2).toBe(epoch1);
    expect(uTick1.hp).toBe(rules.units.archer.hp + 11);
    expect(bTick1.hp).toBe(rules.buildings.house.hp + 50);
    expect(aTick1).toBe((rules.buildings.farm.farmAmount ?? 0) + 75);

    // 1. In-place researched element edit keeping identical array ref, length, and last element!
    playerFor(state, 1).researched[0] = 'hp-alt';
    const uInPlace = withRulesCache(() => unitRulesFor(state, 1, 'archer'));
    const bInPlace = withRulesCache(() => buildingRulesFor(state, 1, 'house'));
    const aInPlace = withRulesCache(() => playerAttributeFor(state, 1, 'farmFoodAmount'));
    const epochAfterInPlace = withRulesCache(() => activeRulesCacheEpoch());
    expect(uInPlace).not.toBe(uTick1);
    expect(uInPlace.hp).toBe(rules.units.archer.hp + 23);
    expect(bInPlace.hp).toBe(rules.buildings.house.hp + 120);
    expect(aInPlace).toBe((rules.buildings.farm.farmAmount ?? 0) + 150);
    expect(epochAfterInPlace).toBeGreaterThan(epoch2);

    // 2. Direct player.age mutation invalidates building ageStats cache.
    rules.buildings.house.ageStats = {
      feudal: { id: 70, hp: 900, lineOfSight: 2, armors: [...rules.buildings.house.armors] },
      castle: { id: 70, hp: 1100, lineOfSight: 2, armors: [...rules.buildings.house.armors] },
    };
    const bDark = withRulesCache(() => buildingRulesFor(state, 1, 'house'));
    playerFor(state, 1).age = 2;
    const bCastle = withRulesCache(() => buildingRulesFor(state, 1, 'house'));
    expect(bCastle).not.toBe(bDark);
    expect(bCastle.hp).toBe(1100 + 120);

    // 3. Direct base rule mutation (cost, hp, playerAttributes, tech effects) invalidates cache.
    rules.units.archer.cost.wood = 99;
    expect(withRulesCache(() => unitRulesFor(state, 1, 'archer')).cost.wood).toBe(99);
    rules.buildings.house.cost.wood = 77;
    expect(withRulesCache(() => buildingRulesFor(state, 1, 'house')).cost.wood).toBe(77);
    rules.technologies['hp-alt'].effects.push({ unit: 'archer', attribute: 'hitPoints', operation: 'add', amount: 4 });
    expect(withRulesCache(() => unitRulesFor(state, 1, 'archer')).hp).toBe(rules.units.archer.hp + 27);
    rules.playerAttributes = { ...rules.playerAttributes, researchCostMod: 0.5 };
    expect(withRulesCache(() => playerAttributeFor(state, 1, 'researchCostMod'))).toBe(0.5);
    rules.playerAttributes.researchCostMod = 0.75;
    expect(withRulesCache(() => playerAttributeFor(state, 1, 'researchCostMod'))).toBe(0.75);

    // 4. Seat isolation & unknown seat error parity.
    expect(withRulesCache(() => unitRulesFor(state, 2, 'archer')).hp).toBe(rules.units.archer.hp);
    expect(() => withRulesCache(() => unitRulesFor(state, 3 as PlayerId, 'archer'))).toThrow('unknown player 3');
    expect(() => withRulesCache(() => buildingRulesFor(state, 3 as PlayerId, 'house'))).toThrow('unknown player 3');
  });

  it('matches uncached rules and gather rates identically across Britons and Inca researched sets', () => {
    if (!existsSync(MANIFEST_PATH)) return;
    const rules = rulesFromManifest(JSON.parse(readFileSync(MANIFEST_PATH, 'utf8')));
    const seats = ([1, 2, 3, 4, 5] as PlayerId[]).map(id => ({
      id, team: (id <= 2 ? 1 : 2) as 1 | 2, civ: id === 2 ? 'incas' : 'britons',
    }));
    const state = createArmyGame(4382, rules, seats, { map: 'black-forest' });
    playerFor(state, 1).age = 3;
    playerFor(state, 1).researched.push('feudal-age', 'castle-age', 'imperial-age', 'fletching', 'bodkin-arrow', 'bracer', 'yeomen', 'warwolf', 'town-watch', 'town-patrol', 'double-bit-axe', 'bow-saw', 'heavy-plow');
    playerFor(state, 2).age = 3;
    playerFor(state, 2).researched.push('feudal-age', 'castle-age', 'imperial-age', 'forging', 'iron-casting', 'andean-sling', 'fabric-shields', 'town-watch');

    const unitKinds = ['villager', 'archer', 'arbalester', 'elite-longbowman', 'trebuchet', 'scorpion', 'monk', 'knight'] as const;
    const bldgKinds = ['town-center', 'house', 'watch-tower', 'keep', 'castle', 'farm', 'market'] as const;
    const attrNames = ['farmFoodAmount', 'unitRepairCost', 'buildingRepairCost', 'researchCostMod', 'spies', 'healRange', 'healRateModifer'] as const;

    // Warm across 3 ticks and verify 100% equality against uncached evaluation.
    for (let tick = 0; tick < 3; tick++) {
      withRulesCache(() => {
        for (const p of [1, 2, 3] as PlayerId[]) {
          for (const k of unitKinds) {
            const cached = unitRulesFor(state, p, k);
            expect(cached).toBe(unitRulesFor(state, p, k));
          }
          for (const k of bldgKinds) {
            const cached = buildingRulesFor(state, p, k);
            expect(cached).toBe(buildingRulesFor(state, p, k));
          }
        }
      });
    }
    for (const p of [1, 2, 3] as PlayerId[]) {
      for (const k of unitKinds) {
        const uncached = unitRulesFor(state, p, k);
        const cached = withRulesCache(() => unitRulesFor(state, p, k));
        expect(cached).toEqual(uncached);
      }
      for (const k of bldgKinds) {
        const uncached = buildingRulesFor(state, p, k);
        const cached = withRulesCache(() => buildingRulesFor(state, p, k));
        expect(cached).toEqual(uncached);
      }
      for (const a of attrNames) {
        expect(withRulesCache(() => playerAttributeFor(state, p, a))).toBe(playerAttributeFor(state, p, a));
      }
    }
    const v1 = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
    const tree = state.entities.find(e => e.kind === 'resource' && e.node === 'tree')!;
    const uncachedRate = rateOn(state, v1, tree);
    const uncachedHold = holdOf(state, v1, tree);
    expect(withRulesCache(() => rateOn(state, v1, tree))).toBe(uncachedRate);
    expect(withRulesCache(() => holdOf(state, v1, tree))).toBe(uncachedHold);
  });
});

describe('incremental visibility bit-identical parity and determinism (#438)', () => {
  it('matches brute-force reference across fractional movement, LOS changes, conversions, deaths, Spies, and external mutations', () => {
    const rules = structuredClone(FALLBACK_RULES);
    rules.technologies['town-watch-fixture'] = {
      techId: 99004, name: 'Town Watch Fixture', researchedAt: 'town-center', requiresAge: 0,
      researchSeconds: 1, cost: { food: 0, wood: 0, gold: 0, stone: 0 },
      effects: [
        { unit: 'watch-tower', attribute: 'lineOfSight', operation: 'add', amount: 4 },
        { unit: 'town-center', attribute: 'lineOfSight', operation: 'add', amount: 4 },
      ],
    };
    const seats = ([1, 2, 3, 4, 5] as PlayerId[]).map(id => ({
      id, team: (id <= 2 ? 1 : 2) as 1 | 2, civ: rules.civilization.key,
    }));
    const state = createArmyGame(4383, rules, seats, { map: 'arabia' });
    let rng = 0x13579bdf;
    const next = () => (rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0) / 0x1_0000_0000;

    // Add a foundation for lifecycle transitions.
    const foundation: Entity = {
      id: state.nextId++, kind: 'watch-tower', owner: 1,
      position: { x: 45.37, y: 52.81 }, hp: 50, maxHp: 1020, radius: 0.9,
      activity: 'idle', order: { kind: 'idle' }, buildProgress: 0.3,
    };
    state.entities.push(foundation);

    const movers = state.entities.filter(e => e.owner !== 0 && isUnit(e.kind));
    for (let round = 0; round < 16; round++) {
      state.tick++;
      // Move a third by sub-tile fractional steps (disc rim exactness) and a third by large jumps.
      for (let i = 0; i < movers.length; i++) {
        const m = movers[i];
        if (m.dead) continue;
        if (i % 3 === 0) {
          m.position.x = Math.max(1, Math.min(state.width - 2, m.position.x + (next() - 0.5) * 0.4));
          m.position.y = Math.max(1, Math.min(state.height - 2, m.position.y + (next() - 0.5) * 0.4));
        } else if (i % 3 === 1) {
          m.position.x = 2 + next() * (state.width - 4);
          m.position.y = 2 + next() * (state.height - 4);
        }
      }
      if (round === 3) foundation.buildProgress = undefined;
      if (round === 5) playerFor(state, 1).researched.push('town-watch-fixture');
      if (round === 7) foundation.owner = 3;
      if (round === 9) {
        // Kill one unit, remove another (simulating garrisoning), and fell/move resources.
        movers[0].dead = true;
        state.entities = state.entities.filter(e => e !== movers[1]);
        const tree = state.entities.find(e => e.kind === 'resource' && !e.dead)!;
        tree.dead = true;
        const gold = state.entities.find(e => e.kind === 'resource' && e.resourceKind === 'gold' && !e.dead)!;
        gold.position.x = Math.min(state.width - 2, gold.position.x + 2.3);
      }
      if (round === 11) playerFor(state, 3).researched.push('spies');
      if (round === 13) {
        // External mutations to visible, explored, and memory.
        visibilityFor(state, 1).visible.fill(1);
        visibilityFor(state, 2).explored.fill(0);
        const ghostId = state.nextId++;
        visibilityFor(state, 4).memory[ghostId] = {
          id: ghostId, kind: 'resource', owner: 0,
          x: foundation.position.x, y: foundation.position.y,
          hp: 1, maxHp: 1, resource: 'stone', node: 'stone', amount: 350, lastSeenAt: 0,
        };
      }
      if (round === 15) playerFor(state, 3).researched.pop();

      const clone = structuredClone({ ...state, rules: undefined }) as unknown as GameState;
      clone.rules = state.rules;
      updateVisibility(state);
      referenceUpdateVisibility(clone);

      expect(checksumState(state), `round ${round} checksum`).toBe(checksumState(clone));
      expect(synchronizationHash(state), `round ${round} syncHash`).toBe(synchronizationHash(clone));
      for (const seat of occupiedSeats(state)) {
        const a = seatValue(state.visibility, seat), b = seatValue(clone.visibility, seat);
        let visEqual = a.visible.length === b.visible.length;
        for (let k = 0; visEqual && k < a.visible.length; k++) if (a.visible[k] !== b.visible[k]) visEqual = false;
        let expEqual = a.explored.length === b.explored.length;
        for (let k = 0; expEqual && k < a.explored.length; k++) if (a.explored[k] !== b.explored[k]) expEqual = false;
        expect(visEqual, `round ${round} seat ${seat} visible`).toBe(true);
        expect(expEqual, `round ${round} seat ${seat} explored`).toBe(true);
        expect(JSON.stringify(a.memory)).toBe(JSON.stringify(b.memory));
      }
    }
  });

  it('produces identical checksums across continuous stepping vs JSON save/reload mid-match', () => {
    const seats = ([1, 2, 3, 4, 5] as PlayerId[]).map(id => ({
      id, team: (id <= 2 ? 1 : 2) as 1 | 2, civ: FALLBACK_RULES.civilization.key,
    }));
    const continuous = createArmyGame(4384, FALLBACK_RULES, seats, { map: 'black-forest' });
    for (const seat of [1, 2, 3, 4, 5] as PlayerId[]) {
      const obs = observe(continuous, seat);
      const scout = obs.entities.find(e => e.owner === seat && e.kind === 'scout-cavalry');
      const vils = obs.entities.filter(e => e.owner === seat && e.kind === 'villager');
      const tree = [...obs.entities, ...obs.memory].find(e => e.kind === 'resource' && e.node === 'tree');
      if (tree && vils.length) {
        applyCommand(continuous, {
          kind: 'order', player: seat, entityIds: vils.map(v => v.id),
          target: { x: tree.x, y: tree.y }, targetId: tree.id,
        });
      }
      if (scout) {
        applyCommand(continuous, {
          kind: 'order', player: seat, entityIds: [scout.id],
          target: { x: continuous.width / 2, y: continuous.height / 2 },
        });
      }
    }

    for (let t = 0; t < 50; t++) stepGame(continuous);
    const reloaded = JSON.parse(JSON.stringify({ ...continuous, rules: undefined })) as GameState;
    reloaded.rules = FALLBACK_RULES;
    expect(checksumState(reloaded)).toBe(checksumState(continuous));
    expect(synchronizationHash(reloaded)).toBe(synchronizationHash(continuous));

    for (let t = 0; t < 80; t++) {
      stepGame(continuous);
      stepGame(reloaded);
    }
    expect(checksumState(reloaded)).toBe(checksumState(continuous));
    expect(synchronizationHash(reloaded)).toBe(synchronizationHash(continuous));
  });

  it('keeps cached rules lookup and incremental visibility fast in steady state', () => {
    const seats = ([1, 2, 3, 4, 5] as PlayerId[]).map(id => ({
      id, team: (id <= 2 ? 1 : 2) as 1 | 2, civ: FALLBACK_RULES.civilization.key,
    }));
    const state = createArmyGame(4385, FALLBACK_RULES, seats, { map: 'black-forest' });
    for (const p of [1, 2, 3, 4, 5] as PlayerId[]) {
      playerFor(state, p).researched.push('loom', 'feudal-age', 'town-watch');
    }
    // Prime both caches.
    for (let i = 0; i < 5; i++) updateVisibility(state);

    const tRules0 = performance.now();
    for (let tick = 0; tick < 50; tick++) {
      withRulesCache(() => {
        for (const p of [1, 2, 3, 4, 5] as PlayerId[]) {
          for (let r = 0; r < 10; r++) {
            unitRulesFor(state, p, 'villager');
            unitRulesFor(state, p, 'archer');
            buildingRulesFor(state, p, 'town-center');
            buildingRulesFor(state, p, 'house');
            playerAttributeFor(state, p, 'farmFoodAmount');
          }
        }
      });
    }
    const rulesMsPerTick = (performance.now() - tRules0) / 50;
    expect(rulesMsPerTick).toBeLessThan(2.0);

    const tVis0 = performance.now();
    for (let tick = 0; tick < 30; tick++) {
      state.tick++;
      updateVisibility(state);
    }
    const visMsPerTick = (performance.now() - tVis0) / 30;
    expect(visMsPerTick).toBeLessThan(5.0);
  });
});
