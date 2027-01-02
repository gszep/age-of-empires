import { describe, expect, it } from 'vitest';
import { exampleAiCommands, fastObservedBuildingSites } from './ai';
import { observedBuildingSites } from './ai-placement';
import { assignTeamRoles, coopAiCommands } from './ai-roles';
import { createArmyGame } from './army-scenario';
import { FALLBACK_RULES } from './data';
import { canonicalSnapshot, checksumState } from './checksum';
import { observe } from './observe';
import { SharedMatch } from '../shared/match';
import { synchronizationHash } from '../shared/checksum';
import type { BuildingKind, PlayerId } from './types';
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
