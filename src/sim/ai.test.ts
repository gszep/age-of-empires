import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { exampleAiCommands, fastObservedBuildingSites } from './ai';
import { observedBuildingSites } from './ai-placement';
import { assignTeamRoles, coopAiCommands } from './ai-roles';
import { createArmyGame } from './army-scenario';
import { BLACK_FOREST_COOP_2V3_ACCOUNT, compileBattleAccountToGame } from './battle-account';
import { FALLBACK_RULES, rulesFromManifest } from './data';
import { applyCommand, stepGame } from './game';
import { playerFor } from './army-teams';
import { canonicalSnapshot, checksumState } from './checksum';
import { observe } from './observe';
import { SharedMatch } from '../shared/match';
import { synchronizationHash } from '../shared/checksum';
import type { BuildingKind, Command, PlayerId } from './types';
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
