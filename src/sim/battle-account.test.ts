import { describe, expect, it } from 'vitest';
import { exampleAiCommands } from './ai';
import {
  compileBattleAccountToGame,
  HASTINGS_1066_ACCOUNT,
  validateBattleAccount,
  WINDSOR_1216_ACCOUNT,
} from './battle-account';
import { checksumState } from './checksum';
import { FALLBACK_RULES } from './data';
import { applyCommand, stepGame } from './game';
import { isOpenWater, TERRAIN_BEACH } from './mapgen';
import { observe } from './observe';
import { playerFor } from './army-teams';

describe('historical battle-account compiler', () => {
  it('validates shipped Hastings (1066) and Windsor (1216) accounts and fails closed on malformed specs', () => {
    expect(validateBattleAccount(HASTINGS_1066_ACCOUNT).ok).toBe(true);
    expect(validateBattleAccount(WINDSOR_1216_ACCOUNT).ok).toBe(true);

    // Unknown civ rejected when validated against open-content FALLBACK_RULES without fallbackCiv.
    const civCheck = validateBattleAccount(HASTINGS_1066_ACCOUNT, FALLBACK_RULES);
    expect(civCheck.ok).toBe(false);

    // Malformed specs fail closed with explicit errors.
    for (const [label, mutated] of [
      ['unknown map', { ...HASTINGS_1066_ACCOUNT, map: 'atlantis' }],
      ['unknown unit', {
        ...HASTINGS_1066_ACCOUNT,
        sides: [
          {
            ...HASTINGS_1066_ACCOUNT.sides[0],
            seats: [{ id: 1, civ: 'britons', startingUnits: [{ kind: 'space-marine' as never, count: 1 }] }],
          },
          HASTINGS_1066_ACCOUNT.sides[1],
        ],
      }],
      ['animal as unit', {
        ...HASTINGS_1066_ACCOUNT,
        sides: [
          {
            ...HASTINGS_1066_ACCOUNT.sides[0],
            seats: [{ id: 1, civ: 'britons', startingUnits: [{ kind: 'sheep' as never, count: 2 }] }],
          },
          HASTINGS_1066_ACCOUNT.sides[1],
        ],
      }],
      ['duplicate seat', {
        ...HASTINGS_1066_ACCOUNT,
        sides: [
          HASTINGS_1066_ACCOUNT.sides[0],
          { team: 2, name: 'Dup', seats: [{ id: 1, civ: 'britons' }] },
        ],
      }],
      ['missing primary objective', {
        ...HASTINGS_1066_ACCOUNT,
        objectives: HASTINGS_1066_ACCOUNT.objectives.filter(o => o.kind !== 'primary'),
      }],
      ['out-of-range resource delta', {
        ...HASTINGS_1066_ACCOUNT,
        sides: [
          {
            ...HASTINGS_1066_ACCOUNT.sides[0],
            seats: [{ id: 1, civ: 'britons', resourceDelta: { gold: 99999 } }],
          },
          HASTINGS_1066_ACCOUNT.sides[1],
        ],
      }],
      ['unit count above cap', {
        ...HASTINGS_1066_ACCOUNT,
        sides: [
          {
            ...HASTINGS_1066_ACCOUNT.sides[0],
            seats: [{ id: 1, civ: 'britons', startingUnits: [{ kind: 'militia', count: 15 }] }],
          },
          HASTINGS_1066_ACCOUNT.sides[1],
        ],
      }],
    ] as const) {
      const res = validateBattleAccount(mutated);
      expect(res.ok, label).toBe(false);
    }
  });

  it('compiles battle accounts deterministically with collision-free starting units and accurate population', () => {
    const a = compileBattleAccountToGame(HASTINGS_1066_ACCOUNT, {
      mapOverride: 'arabia', fallbackCiv: true, seed: 1066,
    });
    const b = compileBattleAccountToGame(HASTINGS_1066_ACCOUNT, {
      mapOverride: 'arabia', fallbackCiv: true, seed: 1066,
    });
    const c = compileBattleAccountToGame(HASTINGS_1066_ACCOUNT, {
      mapOverride: 'arabia', fallbackCiv: true, seed: 1067,
    });

    expect(checksumState(a.state)).toBe(checksumState(b.state));
    expect(checksumState(a.state)).not.toBe(checksumState(c.state));
    expect(a.placedUnitsBySeat).toEqual({ 1: 5, 2: 5, 3: 7 });

    // Every seat starts in Feudal Age (1) with bounded resource deltas and exact population.
    expect(playerFor(a.state, 1).age).toBe(1);
    expect(playerFor(a.state, 1).population).toBe(4 + 5); // 3 vills + 1 scout + 5 guards
    expect(playerFor(a.state, 3).population).toBe(4 + 7); // 3 vills + 1 scout + 7 guards

    // No placed unit stands on water or beach.
    for (const e of a.state.entities) {
      if (e.owner === 0 || e.kind === 'town-center') continue;
      const tile = Math.floor(e.position.y) * a.state.width + Math.floor(e.position.x);
      expect(a.state.terrain[tile]).not.toBe(TERRAIN_BEACH);
      expect(isOpenWater(a.state.terrain[tile])).toBe(false);
    }
  });

  it('produces playable multi-tick 2v2 co-op matches from Windsor (1216) under active AI', () => {
    const { state, placedUnitsBySeat } = compileBattleAccountToGame(WINDSOR_1216_ACCOUNT, {
      mapOverride: 'arabia', fallbackCiv: true, seed: 1216,
    });
    expect(placedUnitsBySeat).toEqual({ 1: 5, 2: 5, 3: 5, 4: 5 });

    for (let tick = 0; tick < 60; tick++) {
      stepGame(state);
      if (state.tick % 10 === 0) {
        for (const seat of [1, 2, 3, 4] as const) {
          for (const cmd of exampleAiCommands(observe(state, seat))) applyCommand(state, cmd);
        }
      }
    }
    expect(state.tick).toBe(60);
    for (const seat of [1, 2, 3, 4] as const) {
      expect(Number.isFinite(playerFor(state, seat).food)).toBe(true);
      expect(Number.isFinite(playerFor(state, seat).wood)).toBe(true);
    }
  });

  it('compiles Hastings (1066) and Windsor (1216) directly onto real surveyed senlac and windsor maps with landmarks intact', () => {
    const hastings = compileBattleAccountToGame(HASTINGS_1066_ACCOUNT, { fallbackCiv: true });
    expect([hastings.state.width, hastings.state.height]).toEqual([120, 120]);
    expect(hastings.placedUnitsBySeat).toEqual({ 1: 5, 2: 5, 3: 7 });

    const windsor = compileBattleAccountToGame(WINDSOR_1216_ACCOUNT, { fallbackCiv: true });
    expect([windsor.state.width, windsor.state.height]).toEqual([392, 392]);
    expect(windsor.placedUnitsBySeat).toEqual({ 1: 5, 2: 5, 3: 5, 4: 5 });
    const castle = windsor.state.entities.find(e => e.owner === 0 && e.kind === 'castle');
    const horse = windsor.state.entities.find(e => e.owner === 0 && e.kind === 'scout-cavalry');
    expect(castle?.position).toEqual({ x: 158.543, y: 183.007 });
    expect(horse?.position).toEqual({ x: 375.5, y: 375.5 });
  });
});
