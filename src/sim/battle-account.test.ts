import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { exampleAiCommands } from './ai';
import {
  ARABIA_COOP_3V2_ACCOUNT,
  BLACK_FOREST_COOP_2V3_ACCOUNT,
  BLACK_FOREST_COOP_3V2_ACCOUNT,
  compileBattleAccountToGame,
  HASTINGS_1066_ACCOUNT,
  validateBattleAccount,
  WINDSOR_1216_ACCOUNT,
  WINDSOR_1216_GRAND_SIEGE_ACCOUNT,
} from './battle-account';
import { checksumState } from './checksum';
import { rulesForPlayer } from './civilizations';
import { FALLBACK_RULES, isAnimal, isUnit, rulesFromManifest, type ContentManifest } from './data';
import { applyCommand, civHas, stepGame } from './game';
import { isOpenWater, TERRAIN_BEACH } from './mapgen';
import { observe } from './observe';
import { playerFor } from './army-teams';
import { seedFrom } from './random';
import type { PlayerId, UnitKind } from './types';

function britonsIncasRules() {
  const baseCiv = structuredClone(FALLBACK_RULES.civilization);
  const bldg = { hitPoints: 1200, collision: [1.5, 1.5] as [number, number], lineOfSight: 6 };
  const entity = { hitPoints: 45, collision: [0.2, 0.2] as [number, number], lineOfSight: 4 };
  const manifest: ContentManifest = {
    civilization: {
      ...baseCiv,
      key: 'britons',
      name: 'Britons',
      unavailable: { buildings: [], technologies: [], units: [2550, 2588, 2552, 2554] },
    },
    entities: {
      barracks: { ...bldg, id: 12 },
      'archery-range': { ...bldg, id: 87 },
      stable: { ...bldg, id: 101 },
      militia: { ...entity, id: 74, category: 'unit', train: { buildingId: 12, button: 1, seconds: 21 } },
      'man-at-arms': { ...entity, id: 75, age: 1, category: 'unit', train: { buildingId: 12, button: 1, seconds: 21 } },
      spearman: { ...entity, id: 93, age: 1, category: 'unit', train: { buildingId: 12, button: 2, seconds: 22 } },
      archer: { ...entity, id: 4, age: 1, category: 'unit', train: { buildingId: 87, button: 1, seconds: 35 } },
      'scout-cavalry': { ...entity, id: 448, category: 'unit', train: { buildingId: 101, button: 1, seconds: 30 } },
      'dat-unit-2550': { ...entity, id: 2550, age: 0, category: 'unit', train: { buildingId: 12, button: 1, seconds: 20 } },
      'dat-unit-2588': { ...entity, id: 2588, age: 1, category: 'unit', train: { buildingId: 12, button: 1, seconds: 20 } },
    },
    civilizations: {
      incas: {
        civilization: {
          ...baseCiv,
          key: 'incas',
          name: 'Incas',
          startingScout: 'dat-unit-2550',
          unavailable: { buildings: [], technologies: [], units: [74, 75, 77, 473, 567] },
        },
        entities: {
          barracks: { ...bldg, id: 12 },
          'archery-range': { ...bldg, id: 87 },
          militia: { ...entity, id: 74, category: 'unit', train: { buildingId: 12, button: 1, seconds: 21 } },
          spearman: { ...entity, id: 93, age: 1, category: 'unit', train: { buildingId: 12, button: 2, seconds: 22 } },
          archer: { ...entity, id: 4, age: 1, category: 'unit', train: { buildingId: 87, button: 1, seconds: 35 } },
          'dat-unit-2550': { ...entity, id: 2550, age: 0, category: 'unit', train: { buildingId: 12, button: 1, seconds: 20 } },
          'dat-unit-2588': { ...entity, id: 2588, age: 1, category: 'unit', train: { buildingId: 12, button: 1, seconds: 20 } },
        },
      },
    },
  };
  return rulesFromManifest(manifest);
}

describe('historical battle-account compiler', () => {
  it('validates shipped Hastings (1066), Windsor (1216), Arabia (3v2), and Black Forest (2v3 & 3v2) accounts and fails closed on malformed specs', () => {
    for (const account of [
      HASTINGS_1066_ACCOUNT,
      WINDSOR_1216_ACCOUNT,
      WINDSOR_1216_GRAND_SIEGE_ACCOUNT,
      ARABIA_COOP_3V2_ACCOUNT,
      BLACK_FOREST_COOP_2V3_ACCOUNT,
      BLACK_FOREST_COOP_3V2_ACCOUNT,
    ]) {
      expect(validateBattleAccount(account).ok, account.id).toBe(true);
    }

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

  it('enforces civ unit availability and spawns Champi Scouts (never unavailable militia) for Inca seats (#433)', () => {
    const rules = britonsIncasRules();

    // Every shipped account validates cleanly against Britons + Incas rules.
    for (const account of [
      HASTINGS_1066_ACCOUNT,
      WINDSOR_1216_ACCOUNT,
      WINDSOR_1216_GRAND_SIEGE_ACCOUNT,
      ARABIA_COOP_3V2_ACCOUNT,
      BLACK_FOREST_COOP_2V3_ACCOUNT,
      BLACK_FOREST_COOP_3V2_ACCOUNT,
    ]) {
      expect(validateBattleAccount(account, rules), account.id).toEqual({ ok: true, spec: account });
    }

    // Strict validator rejects unavailable militia on Incas and unavailable Champi Scout on Britons.
    const badInca = {
      ...WINDSOR_1216_ACCOUNT,
      sides: [
        {
          ...WINDSOR_1216_ACCOUNT.sides[0],
          seats: [
            WINDSOR_1216_ACCOUNT.sides[0].seats[0],
            { ...WINDSOR_1216_ACCOUNT.sides[0].seats[1], startingUnits: [{ kind: 'militia' as UnitKind, count: 2 }] },
          ],
        },
        WINDSOR_1216_ACCOUNT.sides[1],
      ],
    };
    const badIncaRes = validateBattleAccount(badInca, rules);
    expect(badIncaRes.ok).toBe(false);
    if (!badIncaRes.ok) expect(badIncaRes.errors.join(';')).toMatch(/unavailable for civ "incas"/);

    const badBriton = {
      ...WINDSOR_1216_ACCOUNT,
      sides: [
        {
          ...WINDSOR_1216_ACCOUNT.sides[0],
          seats: [
            { ...WINDSOR_1216_ACCOUNT.sides[0].seats[0], startingUnits: [{ kind: 'dat-unit-2550' as UnitKind, count: 2 }] },
            WINDSOR_1216_ACCOUNT.sides[0].seats[1],
          ],
        },
        WINDSOR_1216_ACCOUNT.sides[1],
      ],
    };
    const badBritonRes = validateBattleAccount(badBriton, rules);
    expect(badBritonRes.ok).toBe(false);
    if (!badBritonRes.ok) expect(badBritonRes.errors.join(';')).toMatch(/unavailable for civ "britons"/);

    // Compiling both Windsor accounts spawns Champi Scouts (dat-unit-2550) and ZERO militia for Inca Seat 2.
    for (const account of [WINDSOR_1216_ACCOUNT, WINDSOR_1216_GRAND_SIEGE_ACCOUNT]) {
      const { state } = compileBattleAccountToGame(account, { rules, mapOverride: 'arabia' });
      expect(state.entities.filter(e => e.owner === 2 && e.kind === 'militia'), `${account.id} inca militia`).toHaveLength(0);
      // 1 starting scout + 2 scenario Champi Scout guards = 3 Champi Scouts on Seat 2.
      expect(state.entities.filter(e => e.owner === 2 && e.kind === 'dat-unit-2550'), `${account.id} inca champi`).toHaveLength(3);
      // Every spawned owned unit across every seat must satisfy civHas.
      for (const e of state.entities) {
        if (e.owner === 0 || !isUnit(e.kind) || isAnimal(e.kind)) continue;
        const seatRules = rulesForPlayer(state, e.owner as PlayerId);
        const spec = seatRules.units[e.kind];
        expect(
          civHas(state, e.owner as PlayerId, 'units', spec.treeUnitId ?? spec.datId),
          `${account.id} seat ${e.owner} unit ${e.kind}`,
        ).toBe(true);
      }
    }

    // Even a custom/legacy spec passing `militia` for an Inca seat under `fallbackCiv: true`
    // resolves cleanly to `dat-unit-2550` instead of spawning an un-upgradable unit.
    const remapped = compileBattleAccountToGame(badInca, { rules, mapOverride: 'arabia', fallbackCiv: true });
    expect(remapped.state.entities.filter(e => e.owner === 2 && e.kind === 'militia')).toHaveLength(0);
    expect(remapped.state.entities.filter(e => e.owner === 2 && e.kind === 'dat-unit-2550')).toHaveLength(3);
  });

  it('compiles standard 5-player 200x200 Black Forest Co-Op 2v3 and 3v2 presets with Dark Age start, ponds and shore fish', () => {
    for (const [account, expectedTeams] of [
      [BLACK_FOREST_COOP_2V3_ACCOUNT, [1, 1, 2, 2, 2]],
      [BLACK_FOREST_COOP_3V2_ACCOUNT, [1, 1, 1, 2, 2]],
    ] as const) {
      const { state, placedUnitsBySeat } = compileBattleAccountToGame(account, { fallbackCiv: true });
      expect([state.width, state.height], account.id).toEqual([200, 200]);
      expect(state.mapgenVersion, account.id).toBe(5);
      expect(state.armies?.seats.map(s => s.team), account.id).toEqual(expectedTeams);
      // Standard Dark Age start: zero extra scenario guard units, age 0, 4 pop (3 vills + 1 scout).
      expect(placedUnitsBySeat, account.id).toEqual({ 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 });
      for (const seat of [1, 2, 3, 4, 5] as PlayerId[]) {
        expect(playerFor(state, seat).age, `${account.id} seat ${seat} age`).toBe(0);
        expect(playerFor(state, seat).population, `${account.id} seat ${seat} pop`).toBe(4);
      }
      // Wet default seed deals 5 clearing ponds and 10 home-bank shore fish.
      expect(state.terrain.filter(isOpenWater).length, `${account.id} water`).toBeGreaterThanOrEqual(240);
      expect(state.entities.filter(e => e.node === 'shore-fish').length, `${account.id} shore-fish`).toBe(10);
    }
  }, 30_000);

  it('wires Black Forest default seeds, teams and real civs through the account compiler', () => {
    const owned = existsSync('public/imported/aoe2/manifest.json');
    const rules = owned
      ? rulesFromManifest(JSON.parse(readFileSync('public/imported/aoe2/manifest.json', 'utf8')))
      : FALLBACK_RULES;
    for (const [account, seed, teams, civs] of [
      [BLACK_FOREST_COOP_2V3_ACCOUNT, 523, [1, 1, 2, 2, 2], ['britons', 'incas', 'britons', 'incas', 'britons']],
      [BLACK_FOREST_COOP_3V2_ACCOUNT, 524, [1, 1, 1, 2, 2], ['britons', 'incas', 'britons', 'britons', 'incas']],
    ] as const) {
      expect(account.defaultSeed).toBe(seed);
      const { state } = compileBattleAccountToGame(account, { rules, fallbackCiv: !owned });
      expect(state.matchSeed).toBe(seedFrom(seed));
      expect([state.width, state.height, state.mapgenVersion]).toEqual([200, 200, 5]);
      expect(state.armies!.seats.map(s => s.team)).toEqual(teams);
      expect(state.armies!.seats.map(s => playerFor(state, s.id).civilization))
        .toEqual(owned ? civs : civs.map(() => rules.civilization.key));
      expect(state.entities.some(e => e.kind === 'militia')).toBe(false);
      for (const { id } of state.armies!.seats) {
        expect(playerFor(state, id).age).toBe(0);
        const profile = rulesForPlayer(state, id);
        for (const unit of state.entities.filter(e => e.owner === id && isUnit(e.kind))) {
          expect(civHas(state, id, 'units',
            profile.units[unit.kind as UnitKind].treeUnitId ?? profile.units[unit.kind as UnitKind].datId)).toBe(true);
        }
      }
    }
  });
});
