import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { exampleAiCommands, fastObservedBuildingSites } from './ai';
import { observedBuildingSites } from './ai-placement';
import { assignTeamRoles, coopAiCommands } from './ai-roles';
import { createArmyGame } from './army-scenario';
import { BLACK_FOREST_COOP_2V3_ACCOUNT, compileBattleAccountToGame } from './battle-account';
import { FALLBACK_RULES, rulesFromManifest } from './data';
import { addNode, addStartingEntity, applyCommand, createGame, placementLegal, stepGame } from './game';
import { playerFor, visibilityFor } from './army-teams';
import { canonicalSnapshot, checksumState } from './checksum';
import { observe } from './observe';
import { updateVisibility } from './visibility';
import { SharedMatch } from '../shared/match';
import { synchronizationHash } from '../shared/checksum';
import type { BuildingKind, Command, Entity, PlayerId } from './types';
import type { TerrainRun } from '../protocol/types';

const seats = ([1, 2, 3, 4, 5] as PlayerId[]).map(id => ({
  id, team: id <= 2 ? 1 : 2, civ: FALLBACK_RULES.civilization.key,
}));
const fresh = (seed = 523) => createArmyGame(seed, FALLBACK_RULES, seats, { map: 'black-forest' });

describe('observation-only AI performance and parity (#438)', () => {
  it('retains visible/memory resource order, distance ties and fish exclusion without mutating observations', () => {
    const obs = observe(fresh(), 3);
    obs.food = obs.wood = obs.gold = obs.stone = 0;
    obs.entities = Array.from({ length: 4 }, (_, i) => ({
      id: i + 1, kind: 'villager' as const, owner: 3 as const,
      x: 50, y: 50, hp: 25, maxHp: 25, order: 'idle' as const,
    }));
    obs.entities.push(
      { id: 700, kind: 'resource', owner: 0, x: 50, y: 50, hp: 1, maxHp: 1, resource: 'food', node: 'fish', amount: 100 },
      { id: 701, kind: 'resource', owner: 0, x: 51, y: 50, hp: 1, maxHp: 1, resource: 'food', node: 'berries', amount: 100 },
      { id: 702, kind: 'resource', owner: 0, x: 60, y: 50, hp: 1, maxHp: 1, resource: 'wood', node: 'tree', amount: 100 },
      { id: 703, kind: 'resource', owner: 0, x: 60, y: 50, hp: 1, maxHp: 1, resource: 'gold', node: 'gold', amount: 100 },
    );
    obs.memory = [
      { id: 704, kind: 'resource', owner: 0, x: 52, y: 50, hp: 1, maxHp: 1, resource: 'wood', node: 'tree', amount: 100, lastSeenAt: 0 },
      { id: 705, kind: 'resource', owner: 0, x: 52, y: 50, hp: 1, maxHp: 1, resource: 'gold', node: 'gold', amount: 100, lastSeenAt: 0 },
      { id: 706, kind: 'resource', owner: 0, x: 48, y: 50, hp: 1, maxHp: 1, resource: 'wood', node: 'tree', amount: 100, lastSeenAt: 0 },
      { id: 707, kind: 'resource', owner: 0, x: 50, y: 50, hp: 1, maxHp: 1, resource: 'wood', node: 'tree', amount: 0, lastSeenAt: 0 },
    ];
    const before = JSON.stringify(obs);
    const orders = exampleAiCommands(obs, { fishing: false, siege: false })
      .filter(c => c.kind === 'order');
    expect(orders.map(c => c.targetId)).toEqual([701, 704, 701, 705]);
    expect(JSON.stringify(obs)).toBe(before);
  });

  it('matches the decoded brute-force placement screen across RLE boundaries and fractional obstacles', () => {
    const obs = observe(fresh(), 3);
    obs.entities = [
      { id: 1, kind: 'resource', owner: 0, x: 85.5, y: 82.5, hp: 1, maxHp: 1, node: 'tree' },
      { id: 2, kind: 'house', owner: 3, x: 102.14, y: 101.5, hp: 100, maxHp: 100 },
    ];
    obs.memory = [{ id: 3, kind: 'town-center', owner: 4, x: 132, y: 130, hp: 100, maxHp: 100, lastSeenAt: 0 }];
    for (const pattern of ['flat', 'runs', 'unknown'] as const) {
      obs.terrain = Array.from({ length: obs.mapHeight }, (_, y): TerrainRun[] =>
        pattern === 'flat' ? [[obs.mapWidth, 0, 0]]
          : Array.from({ length: obs.mapWidth }, (_, x): TerrainRun =>
            [1, pattern === 'unknown' && x % 17 === 0 ? -1 : x % 19 === 0 ? 1 : 0,
              pattern === 'unknown' && x % 17 === 0 ? -1 : Math.floor((x + y) / 23) % 3]));
      const expected = observedBuildingSites(obs), actual = fastObservedBuildingSites(obs);
      try {
        const kinds: BuildingKind[] = ['house', 'farm', 'barracks', 'mill', 'castle'];
        let admitted = 0;
        for (let i = 0; i < 800; i++) {
          const at = { x: (i * 37) % 204 - 2 + (i % 3) * .14, y: (i * 71) % 204 - 2 + (i % 2) * .5 };
          const kind = kinds[i % kinds.length];
          const reference = expected(kind, at);
          if (reference) admitted++;
          expect(actual(kind, at), `${pattern}/${kind}/${i}`).toBe(reference);
        }
        if (pattern === 'flat') expect(admitted).toBeGreaterThan(12); // exercises grid promotion
      } finally { if ('dispose' in actual) actual.dispose(); }
    }
  });

  it('keeps interleaved placement screens isolated, including disposal and fresh mutated observations', () => {
    const a = observe(fresh(), 3);
    a.terrain = Array.from({ length: a.mapHeight }, (): TerrainRun[] => [[a.mapWidth, 0, 0]]);
    a.entities = []; a.memory = [];
    const b = structuredClone(a);
    b.entities.push({ id: 1, kind: 'house', owner: 3, x: 50, y: 50, hp: 100, maxHp: 100 });
    const left = fastObservedBuildingSites(a), right = fastObservedBuildingSites(b);
    try {
      // Both screens promote; every alternation must rebuild only its own grid.
      for (let i = 0; i < 20; i++) {
        expect(left('house', { x: 50, y: 50 })).toBe(true);
        expect(right('house', { x: 50, y: 50 })).toBe(false);
      }
      if ('dispose' in left) left.dispose();
      expect(right('house', { x: 50, y: 50 })).toBe(false);
      expect(left('house', { x: 50, y: 50 })).toBe(true);
    } finally {
      if ('dispose' in left) left.dispose();
      if ('dispose' in right) right.dispose();
    }
    a.terrain![50] = [[50, 0, 0], [1, -1, -1], [149, 0, 0]];
    expect(fastObservedBuildingSites(a)('house', { x: 50, y: 50 })).toBe(false);
    a.terrain![50] = [[201, 0, 0]];
    expect(fastObservedBuildingSites(a)('house', { x: 50, y: 50 })).toBe(false);
  });

  it('keeps observe plus co-op AI pure and below a generous steady-state decision budget', () => {
    const state = fresh();
    const roles = assignTeamRoles(state, 2);
    const before = canonicalSnapshot(state);
    const decide = (seat: PlayerId) => coopAiCommands(observe(state, seat), { role: roles.get(seat) });
    for (let i = 0; i < 12; i++) decide((3 + i % 3) as PlayerId);
    const start = performance.now();
    let decisions = 0;
    for (let i = 0; i < 60; i++) decisions += decide((3 + i % 3) as PlayerId).length;
    expect((performance.now() - start) / 60).toBeLessThan(5.0);
    expect(decisions).toBeGreaterThan(0);
    expect(canonicalSnapshot(state)).toBe(before);
  });

  it('recomputes observation relations after owner and team changes without changing prior outputs', () => {
    const state = fresh();
    const before = observe(state, 3), saved = JSON.stringify(before);
    const unit = state.entities.find(e => e.owner === 4 && e.kind === 'villager')!;
    unit.owner = 1;
    state.armies!.seats.find(s => s.id === 4)!.team = 1;
    for (const seat of [1, 3, 4] as PlayerId[]) {
      const cold = structuredClone({ ...state, rules: undefined });
      const withRules = { ...cold, rules: state.rules };
      expect(JSON.stringify(observe(state, seat))).toBe(JSON.stringify(observe(withRules, seat)));
    }
    expect(JSON.stringify(before)).toBe(saved);
  });

  it('emits byte-identical applied commands and observations in two fresh five-seat runs', () => {
    const run = () => {
      const match = new SharedMatch(fresh());
      match.humanTwo = true;
      const observations: string[] = [], commands: string[] = [];
      for (let i = 0; i < 100; i++) {
        for (const seat of [3, 4, 5] as PlayerId[]) {
          if ((match.state.tick + seat * 3) % 10 === 0) observations.push(JSON.stringify(observe(match.state, seat)));
        }
        commands.push(JSON.stringify(match.advance().commands));
      }
      return { observations, commands, checksum: checksumState(match.state), sync: synchronizationHash(match.state) };
    };
    const a = run(), b = run();
    expect(a.commands.some(line => line !== '[]')).toBe(true);
    expect(b).toEqual(a);
  });
});

describe('Wave 4 playtest stalls: reachable dock siting and local food (seeds 523/524)', () => {
  /** A 40x40 observation: a grass island split by a stone wall, with a
   * pond east of the wall (water in a one-tile beach skirt, the shape the
   * Black Forest v5 clearings deal), shore fish on it, wood company by the
   * town center and one idle villager. Fully explored, so only obstacles
   * and the wall's geometry decide reachability. */
  const shoreBoard = (sealed: boolean) => {
    const obs = observe(fresh(), 3);
    obs.mapWidth = 40;
    obs.mapHeight = 40;
    obs.terrain = Array.from({ length: 40 }, (_, y): TerrainRun[] => {
      // west grass | beach skirt | water | beach skirt | east grass
      if (y >= 12 && y <= 27) return [[23, 0, 0], [1, 2, 0], [10, 1, 0], [1, 2, 0], [5, 0, 0]];
      if (y === 11 || y === 28) return [[24, 0, 0], [10, 2, 0], [6, 0, 0]];
      return [[40, 0, 0]];
    });
    const wall = sealed ? Array.from({ length: 40 }, (_, y) => ({
      id: 200 + y, kind: 'resource' as const, owner: 0 as const, x: 17.5, y: y + 0.5,
      hp: 1, maxHp: 1, resource: 'stone' as const, node: 'stone' as const, amount: 400,
    })) : [];
    obs.entities = [
      { id: 11, kind: 'town-center' as const, owner: 3 as const, x: 5.5, y: 20.5, hp: 2400, maxHp: 2400 },
      { id: 12, kind: 'villager' as const, owner: 3 as const, x: 6.5, y: 21.5, hp: 25, maxHp: 25, order: 'idle' as const },
      ...[18, 19, 20, 21, 22].map((y, i) => ({
        id: 100 + i, kind: 'resource' as const, owner: 0 as const, x: 9.5, y: y + 0.5,
        hp: 1, maxHp: 1, resource: 'wood' as const, node: 'tree' as const, amount: 100,
      })),
      { id: 130, kind: 'resource' as const, owner: 0 as const, x: 27.5, y: 16.5,
        hp: 1, maxHp: 1, resource: 'food' as const, node: 'shore-fish' as const, amount: 250 },
      ...wall,
    ];
    obs.memory = [];
    Object.assign(obs, {
      food: 500, wood: 400, gold: 100, stone: 200,
      population: 4, populationCap: 20, populationLimit: 200, age: 0, time: 20,
    });
    obs.researched = [];
    return obs;
  };

  it('does not site a dock behind a sealed wall it cannot walk through, and still develops', () => {
    const sealed = exampleAiCommands(JSON.parse(JSON.stringify(shoreBoard(true))));
    expect(sealed.some(c => c.kind === 'build' && c.building === 'dock')).toBe(false);
    // A walled shore strands a builder on a paid foundation for the rest of
    // the match (seed 524 seat 4: a dock at build progress 0.00 from tick
    // 6598 to 20000), so the seat must keep developing rather than stall.
    expect(sealed.some(c => c.kind === 'build' && c.building === 'barracks')).toBe(true);
    const opened = exampleAiCommands(JSON.parse(JSON.stringify(shoreBoard(false))))
      .find(c => c.kind === 'build' && c.building === 'dock');
    expect(opened).toBeDefined();
    if (opened?.kind === 'build') {
      // The taken shore is the pond's own west bank, on the town's side of
      // the map, not the far side of where the wall stood.
      expect(opened.target.x).toBeGreaterThan(20);
      expect(opened.target.x).toBeLessThan(30);
    }
  });

  it('shares the sheep at home for dinner, not a carcass beyond a food walk', () => {
    const obs = observe(fresh(), 3);
    obs.mapWidth = 80;
    obs.mapHeight = 60;
    obs.terrain = Array.from({ length: 60 }, (): TerrainRun[] => [[80, 0, 0]]);
    obs.entities = [
      { id: 11, kind: 'town-center' as const, owner: 3 as const, x: 30.5, y: 30.5, hp: 2400, maxHp: 2400 },
      { id: 12, kind: 'villager' as const, owner: 3 as const, x: 31.5, y: 31.5, hp: 25, maxHp: 25, order: 'idle' as const },
      { id: 13, kind: 'villager' as const, owner: 3 as const, x: 31.5, y: 32.5, hp: 25, maxHp: 25, order: 'idle' as const },
      { id: 14, kind: 'villager' as const, owner: 3 as const, x: 31.5, y: 33.5, hp: 25, maxHp: 25, order: 'idle' as const },
      // Live sheep at the town center: the dinner the food slots should take.
      { id: 20, kind: 'sheep' as const, owner: 3 as const, x: 32.5, y: 30.5, hp: 7, maxHp: 7,
        order: 'idle' as const, resource: 'food' as const, amount: 100, livestock: true },
      // A dead flockmate's carcass in a teammate's clearing, visible on the
      // shared team map: the dead-first sort made it the shared dinner before
      // the food-walk bound (seed 523 seat 3 measured the walk at 50-75
      // tiles while its own sheep and berries stood unworked at home).
      { id: 21, kind: 'sheep' as const, owner: 0 as const, x: 75.5, y: 30.5, hp: 0, maxHp: 7,
        order: 'idle' as const, resource: 'food' as const, amount: 150 },
    ];
    obs.memory = [];
    Object.assign(obs, {
      food: 200, wood: 0, gold: 0, stone: 0,
      population: 4, populationCap: 20, populationLimit: 200, age: 0, time: 100,
    });
    obs.researched = [];
    const commands: Command[] = exampleAiCommands(JSON.parse(JSON.stringify(obs)));
    expect(commands.some(c => c.kind === 'order' && c.targetId === 20)).toBe(true);
    expect(commands.some(c => c.kind === 'order' && c.targetId === 21)).toBe(false);
  });

  it('brings the reported seed 523 seat 3 out of the Dark Age: prompt lumber camp, banked food, Feudal Age', () => {
    const manifestPath = 'public/imported/aoe2/manifest.json';
    if (!existsSync(manifestPath)) return; // the playtest board runs on the owned ruleset
    const rules = rulesFromManifest(JSON.parse(readFileSync(manifestPath, 'utf8')));
    const { state } = compileBattleAccountToGame(BLACK_FOREST_COOP_2V3_ACCOUNT, { rules });
    let lumberCamp: number | undefined;
    let feudalResearch: number | undefined;
    let peakFood = 0;
    // The stress configuration: seat 3's whole team (3, 4, 5) plays the
    // co-op AI, because the reported stall needs the teammates' own dinners
    // on the shared team map -- each kill beyond a food walk became the
    // dead-first shared dinner, and seat 3's food workers walked 50-75
    // tiles through the forest wall all match (measured: food income near
    // zero through tick 5000, Dark Age at tick 20000, first lumber camp at
    // 13849 in the stress run).
    for (let tick = 0; tick < 17000 && playerFor(state, 3).age < 1; tick++) {
      if (tick % 10 === 0) {
        for (const seat of [3, 4, 5] as const) {
          for (const command of exampleAiCommands(observe(state, seat))) {
            if (seat === 3 && command.kind === 'build' && command.building === 'lumber-camp'
              && lumberCamp === undefined) {
              lumberCamp = tick;
            }
            if (seat === 3 && command.kind === 'research' && command.tech === 'feudal-age') {
              feudalResearch ??= tick;
            }
            applyCommand(state, command);
          }
        }
      }
      peakFood = Math.max(peakFood, playerFor(state, 3).food);
      stepGame(state);
    }
    expect(lumberCamp, 'first lumber camp').toBeLessThanOrEqual(2500);
    expect(peakFood, 'food actually banked at home').toBeGreaterThanOrEqual(400);
    expect(feudalResearch, 'feudal-age research').toBeLessThanOrEqual(16000);
    expect(playerFor(state, 3).age, 'reached the Feudal Age').toBeGreaterThanOrEqual(1);
  }, 120_000);
});

describe('AI idle-villager recovery and farm placement fallback (#450)', () => {
  function flatEconomyBoard(seed: number) {
    const state = createGame(seed, FALLBACK_RULES);
    state.entities = state.entities.filter(e => e.kind === 'town-center' || (e.owner === 1 && e.kind === 'villager'));
    state.terrain.fill(0);
    state.elevation.fill(0);
    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    tc.position = { x: 40, y: 40 };
    const putBuilding = (kind: BuildingKind, dx: number, dy: number): Entity => {
      const r = state.rules.buildings[kind];
      const entity: Entity = {
        id: state.nextId++, kind, owner: 1,
        position: { x: tc.position.x + dx, y: tc.position.y + dy },
        hp: r.hp, maxHp: r.hp, radius: r.radius,
        ...(r.footprint ? { footprint: { ...r.footprint } } : {}),
        activity: 'idle', order: { kind: 'idle' },
        ...(kind === 'farm' ? { resourceKind: 'food' as const, amount: 175 } : {}),
      };
      state.entities.push(entity);
      return entity;
    };
    const spawnVillagers = (total: number) => {
      const existing = state.entities.filter(e => e.owner === 1 && e.kind === 'villager');
      const vilRule = state.rules.units.villager;
      for (let i = existing.length; i < total; i++) {
        const v: Entity = {
          id: state.nextId++, kind: 'villager', owner: 1,
          position: { x: tc.position.x + 2.5 + (i % 4) * 0.6, y: tc.position.y + 1 + Math.floor(i / 4) * 0.6 },
          hp: vilRule.hp, maxHp: vilRule.hp, radius: vilRule.radius,
          activity: 'idle', order: { kind: 'idle' },
        };
        state.entities.push(v);
        existing.push(v);
      }
      return existing;
    };
    visibilityFor(state, 1).visible.fill(1);
    visibilityFor(state, 1).explored.fill(1);
    visibilityFor(state, 1).memory = {};
    return { state, tc, putBuilding, spawnVillagers };
  }

  it('puts idle food-slot villagers onto fallback wood while wood is reserved for Feudal buildings, then reclaims them when a farm opens', () => {
    const { state, tc, putBuilding, spawnVillagers } = flatEconomyBoard(450);
    // Reproduce live Black Forest seed 524 seat 3 conditions: Feudal Age,
    // 14F/145W/290G/200S, barracks up (175W reserved for archery-range),
    // 1 occupied farm, zero local berries/sheep, plenty of wood and gold.
    putBuilding('mill', 8, 8);
    putBuilding('barracks', -10, 8);
    putBuilding('lumber-camp', -6, -5);
    putBuilding('mining-camp', 10, -8);
    const farm1 = putBuilding('farm', -4, 3);
    for (let i = 0; i < 8; i++) {
      addNode(state, 'tree', { x: tc.position.x - 8.5 - (i % 4), y: tc.position.y - 5.5 - Math.floor(i / 4) });
    }
    for (let i = 0; i < 3; i++) {
      addNode(state, 'gold', { x: tc.position.x + 12.5 + i, y: tc.position.y - 8.5 });
    }
    const workers = spawnVillagers(10);
    workers[0].order = { kind: 'gather', targetId: farm1.id };
    Object.assign(playerFor(state, 1), {
      age: 1, food: 14, wood: 145, gold: 290, stone: 200,
      population: 10, populationCap: 30,
      researched: ['feudal-age', 'loom'],
    });
    state.tick = 1000;
    visibilityFor(state, 1).visible.fill(1);
    visibilityFor(state, 1).explored.fill(1);

    const obs = JSON.parse(JSON.stringify(observe(state, 1)));
    const before = JSON.stringify(obs);
    const cmds = exampleAiCommands(obs, { fishing: false, siege: false });
    expect(JSON.stringify(obs)).toBe(before);
    // Military wood reserve (175W for archery-range) still holds at 145W.
    expect(cmds.some(c => c.kind === 'build' && c.building === 'farm')).toBe(false);
    for (const c of cmds) expect(applyCommand(state, c).ok).toBe(true);
    // Every previously idle food-slot villager is now productively assigned (0 idle).
    expect(workers.filter(v => v.order.kind === 'idle')).toHaveLength(0);
    expect(workers.filter(v => v.order.kind === 'gather')).toHaveLength(10);

    // Step forward through a full harvest cycle (~513 ticks for 10 wood at 0.39/s + walk):
    // extra woodcutters stay busy, bank wood, and unblock the archery-range.
    const startWood = playerFor(state, 1).wood;
    let builtRange = false;
    for (let tick = 0; tick < 1100; tick++) {
      if (tick % 10 === 0) {
        for (const c of exampleAiCommands(observe(state, 1), { fishing: false, siege: false })) {
          if (c.kind === 'build' && c.building === 'archery-range') builtRange = true;
          applyCommand(state, c);
        }
      }
      stepGame(state);
    }
    expect(workers.filter(v => v.order.kind === 'idle').length).toBeLessThanOrEqual(1);
    expect(builtRange || playerFor(state, 1).wood > startWood).toBe(true);

    // Once a second completed farm opens up while food-slot villagers are chopping
    // wood on fallback, exactly one wood-chopping food-slot villager reclaims it.
    const farm2 = putBuilding('farm', 3, -5);
    visibilityFor(state, 1).visible.fill(1);
    const reclaimCmds = exampleAiCommands(JSON.parse(JSON.stringify(observe(state, 1))), { fishing: false, siege: false });
    const claims = reclaimCmds.filter(c => c.kind === 'order' && c.targetId === farm2.id);
    expect(claims).toHaveLength(1);
    for (const c of reclaimCmds) expect(applyCommand(state, c).ok).toBe(true);
    expect(workers.filter(v => v.order.kind === 'gather' && v.order.targetId === farm2.id)).toHaveLength(1);
  });

  it('places farms on reachable fallback tiles when all 10 nominal FARM_SPOTS are occupied, without crossing a sealed wall', () => {
    const { state, tc, putBuilding, spawnVillagers } = flatEconomyBoard(451);
    const dir = tc.position.x < state.width / 2 ? 1 : -1;
    // Occupy all 10 nominal FARM_SPOTS (1 existing farm + 9 houses/trees),
    // reproducing live seed 524 seat 5 where 0/10 FARM_SPOTS were legal.
    const FARM_OFFSETS: readonly [number, number][] = [
      [-4, 3], [-4, -2], [-1, 4], [3, 4], [-7, 3],
      [-7, -2], [3, -5], [6, 4], [6, -5], [-10, 1],
    ];
    const farm1 = putBuilding('farm', dir * FARM_OFFSETS[0][0], FARM_OFFSETS[0][1]);
    for (let i = 1; i < FARM_OFFSETS.length; i++) {
      addNode(state, 'tree', {
        x: tc.position.x + dir * FARM_OFFSETS[i][0] + 0.5,
        y: tc.position.y + FARM_OFFSETS[i][1] + 0.5,
      });
    }
    // Seal off the east side (x >= 45.5) with a full-height stone barrier so
    // any fallback farm must be sited on the reachable west side (x < 45).
    for (let y = 0; y < state.height; y++) {
      addNode(state, 'stone', { x: tc.position.x + 5.5, y: y + 0.5 });
    }
    putBuilding('mill', -12, -8);
    putBuilding('barracks', -12, 8);
    putBuilding('archery-range', -16, 8);
    putBuilding('blacksmith', -16, -8);
    const workers = spawnVillagers(8);
    workers[0].order = { kind: 'gather', targetId: farm1.id };
    Object.assign(playerFor(state, 1), {
      age: 1, food: 40, wood: 240, gold: 100, stone: 200,
      population: 8, populationCap: 30,
      researched: ['feudal-age', 'loom'],
    });
    state.tick = 1000;
    visibilityFor(state, 1).visible.fill(1);
    visibilityFor(state, 1).explored.fill(1);

    const cmds = exampleAiCommands(JSON.parse(JSON.stringify(observe(state, 1))), { fishing: false, siege: false });
    const farmBuild = cmds.find(c => c.kind === 'build' && c.building === 'farm');
    expect(farmBuild).toBeDefined();
    if (farmBuild?.kind !== 'build') throw new Error('expected fallback farm build');
    expect(farmBuild.target.x).toBeLessThan(tc.position.x + 5);
    expect(placementLegal(state, 'farm', farmBuild.target, 'x', 1)).toEqual({ ok: true });
    // Builder must not pull workers[0] off the existing completed farm.
    expect(farmBuild.builderIds).not.toContain(workers[0].id);
    for (const c of cmds) expect(applyCommand(state, c).ok).toBe(true);

    const added = state.entities.find(e => e.kind === 'farm' && e.id !== farm1.id)!;
    expect(added).toBeDefined();
    for (let tick = 0; tick < 1200 && added.buildProgress !== undefined; tick++) {
      if (tick % 10 === 0) {
        for (const c of exampleAiCommands(observe(state, 1), { fishing: false, siege: false })) {
          applyCommand(state, c);
        }
      }
      stepGame(state);
    }
    expect(added.buildProgress).toBeUndefined();
    expect(workers.some(v => v.order.kind === 'gather' && v.order.targetId === added.id)).toBe(true);
    expect(workers.filter(v => v.order.kind === 'idle')).toHaveLength(0);
  });
});

describe('AI burning Town Center repair and home defense (#453)', () => {
  it('dispatches repair villagers to a burning Town Center (505/2400 HP), keeps them repairing to full HP, and skips hopeless repair when stone is zero', () => {
    const state = createGame(453, FALLBACK_RULES);
    state.entities = state.entities.filter(e => e.kind === 'town-center' || (e.owner === 1 && e.kind === 'villager'));
    state.terrain.fill(0);
    state.elevation.fill(0);
    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    tc.position = { x: 40, y: 40 };
    tc.hp = 505;
    const trees = Array.from({ length: 10 }, (_, i) =>
      addNode(state, 'tree', { x: tc.position.x - 9.5 - (i % 5), y: tc.position.y - 4.5 - Math.floor(i / 5) }));
    const vilRule = state.rules.units.villager;
    const workers = state.entities.filter(e => e.owner === 1 && e.kind === 'villager');
    for (let i = workers.length; i < 10; i++) {
      const v: Entity = {
        id: state.nextId++, kind: 'villager', owner: 1,
        position: { x: tc.position.x + 3 + (i % 5) * 0.6, y: tc.position.y + 2 + Math.floor(i / 5) * 0.6 },
        hp: vilRule.hp, maxHp: vilRule.hp, radius: vilRule.radius,
        activity: 'idle', order: { kind: 'idle' },
      };
      state.entities.push(v);
      workers.push(v);
    }
    // All villagers are actively gathering wood (matching live snapshot where 18/18 were gathering, 0 repairing).
    for (let i = 0; i < workers.length; i++) {
      workers[i].order = { kind: 'gather', targetId: trees[i % trees.length].id };
    }
    Object.assign(playerFor(state, 1), {
      age: 1, food: 100, wood: 350, gold: 100, stone: 200,
      population: 10, populationCap: 30,
      researched: ['feudal-age', 'loom'],
    });
    state.tick = 1000;
    visibilityFor(state, 1).visible.fill(1);
    visibilityFor(state, 1).explored.fill(1);
    visibilityFor(state, 1).memory = {};

    // First decision dispatches 3 villagers to repair the critically damaged (21% HP) TC.
    const firstCmds = exampleAiCommands(JSON.parse(JSON.stringify(observe(state, 1))), { fishing: false, siege: false });
    const repairOrders = firstCmds.filter(c => c.kind === 'order' && c.targetId === tc.id);
    expect(repairOrders).toHaveLength(3);
    for (const c of firstCmds) expect(applyCommand(state, c).ok).toBe(true);
    const activeRepairers = workers.filter(v => v.order.kind === 'repair' && v.order.targetId === tc.id);
    expect(activeRepairers).toHaveLength(3);

    // Subsequent decisions keep repairers on the TC (never re-pinning wood/gold slots off repair)
    // and repair the TC all the way back to full 2400/2400 HP.
    for (let tick = 0; tick < 2000 && tc.hp < tc.maxHp; tick++) {
      if (tick % 10 === 0) {
        const cmds = exampleAiCommands(observe(state, 1), { fishing: false, siege: false });
        for (const c of cmds) expect(applyCommand(state, c).ok).toBe(true);
      }
      stepGame(state);
    }
    expect(tc.hp).toBe(tc.maxHp);
    // Once repaired to full HP, former repairers smoothly return to work (0 idle).
    for (let tick = 0; tick < 40; tick++) {
      if (tick % 10 === 0) {
        for (const c of exampleAiCommands(observe(state, 1), { fishing: false, siege: false })) {
          applyCommand(state, c);
        }
      }
      stepGame(state);
    }
    expect(workers.filter(v => v.order.kind === 'idle')).toHaveLength(0);

    // Control: with 0 stone, AI cannot pay TC repair bills and must not spam repair orders.
    tc.hp = 505;
    playerFor(state, 1).stone = 0;
    for (let i = 0; i < workers.length; i++) {
      workers[i].order = { kind: 'gather', targetId: trees[i % trees.length].id };
    }
    const brokeCmds = exampleAiCommands(JSON.parse(JSON.stringify(observe(state, 1))), { fishing: false, siege: false });
    expect(brokeCmds.some(c => c.kind === 'order' && c.targetId === tc.id)).toBe(false);
  });

  it('rallies home military defenders, rings Town Bell to fire TC arrows when outnumbered, prioritizes own TC in co-op, and ungarrisons + repairs once clear', () => {
    const seats2v1 = [
      { id: 1 as PlayerId, team: 1 as const, civ: FALLBACK_RULES.civilization.key },
      { id: 2 as PlayerId, team: 1 as const, civ: FALLBACK_RULES.civilization.key },
      { id: 3 as PlayerId, team: 2 as const, civ: FALLBACK_RULES.civilization.key },
    ];
    const state = createArmyGame(453, FALLBACK_RULES, seats2v1, { map: 'arabia' });
    state.entities = state.entities.filter(e => e.owner !== 0);
    state.terrain.fill(0);
    state.elevation.fill(0);
    const allyTc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    const selfTc = state.entities.find(e => e.owner === 2 && e.kind === 'town-center')!;
    const enemyTc = state.entities.find(e => e.owner === 3 && e.kind === 'town-center')!;
    const vilRule = state.rules.units.villager;
    const workers = state.entities.filter(e => e.owner === 2 && e.kind === 'villager');
    for (let i = workers.length; i < 6; i++) {
      workers.push(addStartingEntity(state, 'villager', 2, {
        x: selfTc.position.x + 2.6 + (i % 3) * 0.5,
        y: selfTc.position.y + Math.floor(i / 3) * 0.6,
      }, vilRule));
    }
    const def1 = addStartingEntity(state, 'militia', 2, { x: selfTc.position.x - 4, y: selfTc.position.y }, FALLBACK_RULES.units.militia);
    const def2 = addStartingEntity(state, 'militia', 2, { x: selfTc.position.x - 4, y: selfTc.position.y + 1 }, FALLBACK_RULES.units.militia);
    // An unseen enemy far away in fog triggers neither Town Bell nor home defense.
    addStartingEntity(state, 'militia', 3, { x: enemyTc.position.x + 3, y: enemyTc.position.y }, FALLBACK_RULES.units.militia);
    updateVisibility(state);
    const calmCmds = coopAiCommands(JSON.parse(JSON.stringify(observe(state, 2))), { role: 'pocket-boom' });
    expect(calmCmds.some(c => c.kind === 'town-bell')).toBe(false);
    expect(calmCmds.some(c => c.kind === 'order' && c.entityIds.includes(def1.id))).toBe(false);

    // Three enemy raiders attack seat 2's TC while a separate raider attacks ally seat 1's TC.
    const raiders = [
      addStartingEntity(state, 'militia', 3, { x: selfTc.position.x + 3.2, y: selfTc.position.y - 1 }, FALLBACK_RULES.units.militia),
      addStartingEntity(state, 'militia', 3, { x: selfTc.position.x + 3.2, y: selfTc.position.y }, FALLBACK_RULES.units.militia),
      addStartingEntity(state, 'militia', 3, { x: selfTc.position.x + 3.2, y: selfTc.position.y + 1 }, FALLBACK_RULES.units.militia),
    ];
    for (const r of raiders) {
      r.order = { kind: 'attack', targetId: selfTc.id };
    }
    const allyRaider = addStartingEntity(state, 'militia', 3, { x: allyTc.position.x + 3.5, y: allyTc.position.y }, FALLBACK_RULES.units.militia);
    updateVisibility(state);

    const underAttackCmds = coopAiCommands(JSON.parse(JSON.stringify(observe(state, 2))), { role: 'pocket-boom' });
    expect(underAttackCmds).toContainEqual({ kind: 'town-bell', player: 2, buildingId: selfTc.id, enabled: true });
    // Own-TC defenders attack our own raiders, not pulled away to allyRaider.
    const defOrders = underAttackCmds.filter(c => c.kind === 'order' && c.entityIds.some(id => id === def1.id || id === def2.id));
    expect(defOrders.length).toBeGreaterThanOrEqual(1);
    const raiderIds = new Set(raiders.map(r => r.id));
    for (const o of defOrders) {
      expect(o.kind === 'order' && raiderIds.has(o.targetId ?? -1)).toBe(true);
      expect(o.kind === 'order' && o.targetId).not.toBe(allyRaider.id);
    }
    for (const c of underAttackCmds) expect(applyCommand(state, c).ok).toBe(true);

    // Clear allyRaider so we isolate seat 2's garrison -> TC arrow defense -> ungarrison -> repair lifecycle.
    allyRaider.hp = 0;
    allyRaider.dead = true;
    selfTc.hp = 1400; // damaged below 70% so post-defense repair also runs
    playerFor(state, 2).wood = 300;
    playerFor(state, 2).stone = 200;

    let peakGarrisoned = 0;
    for (let tick = 0; tick < 1200 && raiders.some(r => !r.dead); tick++) {
      if (tick % 10 === 0) {
        for (const c of coopAiCommands(observe(state, 2), { role: 'pocket-boom' })) {
          applyCommand(state, c);
        }
      }
      stepGame(state);
      peakGarrisoned = Math.max(peakGarrisoned, selfTc.garrison?.length ?? 0);
    }
    expect(peakGarrisoned).toBeGreaterThan(0);
    expect(raiders.every(r => r.dead)).toBe(true);

    // Once threats are eliminated, AI releases the Town Bell, ungarrisons villagers,
    // and dispatches repairers to restore the damaged Town Center.
    let sawRepair = false;
    for (let tick = 0; tick < 200; tick++) {
      if (tick % 10 === 0) {
        for (const c of coopAiCommands(observe(state, 2), { role: 'pocket-boom' })) {
          applyCommand(state, c);
        }
      }
      stepGame(state);
      if (state.entities.some(e => e.owner === 2 && e.kind === 'villager' && e.order.kind === 'repair' && e.order.targetId === selfTc.id)) {
        sawRepair = true;
      }
    }
    expect(selfTc.townBell).toBe(false);
    expect(selfTc.garrison?.length ?? 0).toBe(0);
    expect(sawRepair || selfTc.hp > 1400).toBe(true);
  });
});
