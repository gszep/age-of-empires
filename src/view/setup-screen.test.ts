import { describe, expect, it } from 'vitest';
import { mapChoices, validMatchSetup } from '../match-setup';
import { createArmyGame } from '../sim/army-scenario';
import { compileBattleAccountToGame, HASTINGS_1066_ACCOUNT, validateBattleAccount } from '../sim/battle-account';
import { FALLBACK_RULES } from '../sim/data';
import { applyCommand, stepGame } from '../sim/game';
import {
  buildCoopSeats,
  buildLobbyLaunchPlan,
  detectQuickTeam,
  mapDimensionsText,
  mapSummaryText,
  quickTeamTemplate,
  setupBottomBar,
  setupMapCards,
  setupMatchPresets,
  soloArmyAiCommands,
  type LobbySeatConfig,
} from './setup-screen';

describe('setup bottom bar (#349)', () => {
  it('keeps the native order Technology Tree | Reset | Randomize | Start Game', () => {
    expect(setupBottomBar().map(entry => [entry.id, entry.label])).toEqual([
      ['techtree', 'Technology Tree'], ['reset', 'Reset'],
      ['randomize', 'Randomize'], ['start', 'Start Game'],
    ]);
  });

  it('cites the native locale ids', () => {
    expect(setupBottomBar().map(entry => entry.locale)).toEqual([9799, 4012, 13577, 9710]);
  });

  it('greys the unsupported actions in place with stated reasons', () => {
    const unsupported = setupBottomBar().filter(entry => entry.reason);
    expect(unsupported.map(entry => entry.id)).toEqual(['techtree', 'reset', 'randomize']);
    for (const entry of unsupported) expect(entry.reason!.length, entry.id).toBeGreaterThan(0);
    expect(setupBottomBar().find(entry => entry.id === 'start')!.reason).toBeUndefined();
  });
});

describe('historical map cards and co-op presets', () => {
  it('exposes Senlac Hill (1066) and Windsor (1216) alongside Arabia and Black Forest', () => {
    const cards = setupMapCards();
    expect(cards.map(c => [c.id, c.label, c.tag])).toEqual([
      ['arabia', 'Arabia', 'Skirmish'],
      ['black-forest', 'Black Forest', 'Skirmish'],
      ['senlac', 'Senlac Hill (1066)', 'Historical'],
      ['windsor', 'Windsor (1216)', 'Historical'],
    ]);
    for (const card of cards) {
      expect(card.summary.length, card.id).toBeGreaterThan(10);
      expect(mapSummaryText(card.id)).toBe(card.summary);
    }
    const choices = mapChoices({});
    expect(choices.find(c => c.id === 'senlac')?.label).toBe('Senlac Hill (1066)');
    expect(choices.find(c => c.id === 'windsor')?.label).toBe('Windsor (1216)');
    expect(mapSummaryText('islands')).toContain('islands');
  });

  it('enables 2v1 and 2v2 co-op presets on supported maps and fails closed otherwise', () => {
    for (const map of ['arabia', 'black-forest', 'senlac', 'windsor']) {
      const presets = setupMatchPresets(map);
      expect(presets.map(p => [p.id, p.label])).toEqual([
        ['1v1', '1v1 Skirmish'],
        ['2v1', '2v1 (You + AI vs AI)'],
        ['2v2', '2v2 (You + AI vs 2 AI)'],
      ]);
      for (const preset of presets) expect(preset.reason, `${map}:${preset.id}`).toBeUndefined();
    }
    expect(setupMatchPresets('arabia', { shared: true }).map(p => [p.id, p.label])).toEqual([
      ['1v1', '1v1 Skirmish'],
      ['2v1', '2v1 Co-op'],
      ['2v2', '2v2 Co-op'],
    ]);
    for (const [label, map, opts] of [
      ['islands', 'islands', {}],
      ['painted-proof', 'painted-proof', {}],
      ['shared', 'arabia', { shared: true }],
      ['regicide', 'arabia', { regicide: true }],
      ['wonder', 'black-forest', { wonderVictory: true }],
    ] as const) {
      const presets = setupMatchPresets(map, opts);
      expect(presets.find(p => p.id === '1v1')!.reason, `${label}:1v1`).toBeUndefined();
      expect(presets.find(p => p.id === '2v1')!.reason, `${label}:2v1`).toBeTruthy();
      expect(presets.find(p => p.id === '2v2')!.reason, `${label}:2v2`).toBeTruthy();
    }
  });

  it('builds valid co-op seat rosters and validates preset metadata', () => {
    const civ = FALLBACK_RULES.civilization.key;
    const seats2v1 = buildCoopSeats('2v1', civ, civ);
    const seats2v2 = buildCoopSeats('2v2', civ, civ);
    expect(seats2v1.map(s => [s.id, s.team])).toEqual([[1, 1], [2, 1], [3, 2]]);
    expect(seats2v2.map(s => [s.id, s.team])).toEqual([[1, 1], [2, 1], [3, 2], [4, 2]]);

    // Wires cleanly into createArmyGame on supported maps and fails closed on islands.
    const state = createArmyGame(42, FALLBACK_RULES, seats2v1, { map: 'arabia' });
    expect(state.armies?.seats).toEqual([{ id: 1, team: 1 }, { id: 2, team: 1 }, { id: 3, team: 2 }]);
    expect(() => createArmyGame(42, FALLBACK_RULES, seats2v1, { map: 'islands' })).toThrow(/not dealt on/);

    expect(validMatchSetup({ map: 'senlac', seed: 7, preset: '2v1' })).toBe(true);
    expect(validMatchSetup({ map: 'windsor', seed: 42, preset: '2v2' })).toBe(true);
    expect(validMatchSetup({ map: 'arabia', seed: 1, preset: '3v3' as never })).toBe(false);
  });

  it('drives every non-human seat (allies and opponents) in solo 2v1 and 2v2 matches', () => {
    const civ = FALLBACK_RULES.civilization.key;
    for (const [preset, expectedAiSeats] of [
      ['2v1', [2, 3]],
      ['2v2', [2, 3, 4]],
    ] as const) {
      const state = createArmyGame(42, FALLBACK_RULES, buildCoopSeats(preset, civ, civ), { map: 'arabia' });
      const issuedBySeat = new Map<number, number>();
      const trainedBySeat = new Set<number>();
      for (let tick = 0; tick < 120; tick++) {
        stepGame(state);
        if (state.tick % 10 === 0) {
          for (const cmd of soloArmyAiCommands(state, 1)) {
            expect(cmd.player, `${preset} must never drive human seat 1`).not.toBe(1);
            if (applyCommand(state, cmd).ok) {
              issuedBySeat.set(cmd.player, (issuedBySeat.get(cmd.player) ?? 0) + 1);
              if (cmd.kind === 'train' && cmd.unit === 'villager') trainedBySeat.add(cmd.player);
            }
          }
        }
      }
      for (const seat of expectedAiSeats) {
        expect(issuedBySeat.get(seat) ?? 0, `${preset} seat ${seat} issued commands`).toBeGreaterThan(0);
        expect(trainedBySeat.has(seat), `${preset} seat ${seat} trained villagers`).toBe(true);
        const activeVillagers = state.entities.filter(e =>
          e.owner === seat && e.kind === 'villager' && !e.dead && e.order.kind !== 'idle');
        expect(activeVillagers.length, `${preset} seat ${seat} has active villagers`).toBeGreaterThan(0);
      }
    }
  });
});

describe('AoE2:DE Unranked Game Lobby roster, quick teams, and launch validation (#444)', () => {
  const makeSeats = (preset: '1v1' | '2v1' | '2v2' | '2v3' | '3v2', civs?: Partial<Record<1 | 2 | 3 | 4 | 5, string>>): LobbySeatConfig[] =>
    quickTeamTemplate(preset).map(t => ({
      id: t.id,
      active: t.active,
      team: t.team,
      civ: civs?.[t.id] ?? (t.id % 2 === 0 ? 'incas' : 'britons'),
    }));

  it('detects quick team presets and reports accurate map dimensions', () => {
    for (const preset of ['1v1', '2v1', '2v2', '2v3', '3v2'] as const) {
      expect(detectQuickTeam(makeSeats(preset))).toBe(preset);
    }
    const custom1v3 = makeSeats('2v2');
    custom1v3[1].team = 2;
    expect(detectQuickTeam(custom1v3)).toBeUndefined();

    expect(mapDimensionsText('black-forest', 2)).toBe('120×120');
    expect(mapDimensionsText('black-forest', 5)).toBe('200×200');
    expect(mapDimensionsText('arabia', 5)).toBe('200×200');
    expect(mapDimensionsText('windsor', 5)).toBe('392×392');
    expect(mapDimensionsText('senlac', 3)).toBe('120×120');
  });

  it('routes 2-seat opposing setups to classic 1v1 MatchSetup with Regicide/Wonder/Population intact', () => {
    const plan = buildLobbyLaunchPlan({
      seats: makeSeats('1v1', { 1: 'britons', 2: 'incas' }),
      map: 'islands',
      explicitSeed: 91,
      regicide: true,
      wonderVictory: true,
      populationLimit: 150,
      difficulty: 'standard',
    });
    expect(plan).toEqual({
      ok: true,
      kind: '1v1',
      map: 'islands',
      seed: 91,
      civilizations: { 1: 'britons', 2: 'incas' },
      mode: 'regicide',
      populationLimit: 150,
      wonderVictory: true,
    });
  });

  it('builds a validated 5-seat BattleAccountSpec honoring per-seat civs, teams, map, seed, difficulty, and populationLimit', () => {
    const seats = makeSeats('2v3', { 1: 'britons', 2: 'incas', 3: 'incas', 4: 'britons', 5: 'incas' });
    const plan = buildLobbyLaunchPlan({
      seats,
      map: 'black-forest',
      mapLabel: 'Black Forest',
      explicitSeed: 777,
      regicide: false,
      wonderVictory: false,
      populationLimit: 300,
      difficulty: 'hard',
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok || plan.kind !== 'army') throw new Error('expected army launch plan');
    expect(plan.difficulty).toBe('hard');
    expect(plan.seed).toBe(777);
    expect(plan.populationLimit).toBe(300);
    expect(validateBattleAccount(plan.entry.account).ok).toBe(true);
    expect(plan.entry.account.sides[0].seats.map(s => [s.id, s.civ])).toEqual([[1, 'britons'], [2, 'incas']]);
    expect(plan.entry.account.sides[1].seats.map(s => [s.id, s.civ])).toEqual([[3, 'incas'], [4, 'britons'], [5, 'incas']]);

    const compiled = compileBattleAccountToGame(plan.entry.account, {
      seed: plan.seed,
      rules: FALLBACK_RULES,
      fallbackCiv: true,
      populationLimit: plan.populationLimit,
    });
    expect(compiled.state.populationLimit).toBe(300);
    expect(compiled.state.armies?.seats).toEqual([
      { id: 1, team: 1 }, { id: 2, team: 1 }, { id: 3, team: 2 }, { id: 4, team: 2 }, { id: 5, team: 2 },
    ]);
  });

  it('preserves historical scenario metadata while honoring lobby seat civ, seed, and population overrides', () => {
    const seats = makeSeats('2v1', { 1: 'britons', 2: 'incas', 3: 'britons' });
    const plan = buildLobbyLaunchPlan({
      seats,
      map: 'senlac',
      explicitSeed: 2066,
      regicide: false,
      wonderVictory: false,
      populationLimit: 125,
      difficulty: 'moderate',
      selectedScenario: {
        id: 'senlac-1066',
        scenarioId: 'senlac-1066',
        account: HASTINGS_1066_ACCOUNT,
        layoutLabel: '2v1 Co-Op',
      },
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok || plan.kind !== 'army') throw new Error('expected scenario launch plan');
    expect(plan.entry.scenarioId).toBe('senlac-1066');
    expect(plan.seed).toBe(2066);
    expect(plan.populationLimit).toBe(125);
    expect(plan.entry.account.objectives).toEqual(HASTINGS_1066_ACCOUNT.objectives);
    expect(plan.entry.account.sides[0].seats.find(s => s.id === 2)?.civ).toBe('incas');
    expect(plan.entry.account.sides[0].seats.find(s => s.id === 2)?.startingUnits?.length).toBeGreaterThan(0);
  });

  it('fails closed on same-team rosters, unsupported multi-seat maps, and Regicide/Wonder with 3+ seats', () => {
    const sameTeam = makeSeats('2v3').map(s => ({ ...s, team: 1 as const }));
    const errTeam = buildLobbyLaunchPlan({
      seats: sameTeam, map: 'black-forest', regicide: false, wonderVictory: false, difficulty: 'standard',
    });
    expect(errTeam.ok).toBe(false);
    if (!errTeam.ok) expect(errTeam.error).toMatch(/Team 1.*Team 2/i);

    const errMap = buildLobbyLaunchPlan({
      seats: makeSeats('2v3'), map: 'islands', mapLabel: 'Islands', regicide: false, wonderVictory: false, difficulty: 'standard',
    });
    expect(errMap.ok).toBe(false);
    if (!errMap.ok) expect(errMap.error).toMatch(/Islands/i);

    const errRegicide = buildLobbyLaunchPlan({
      seats: makeSeats('2v2'), map: 'arabia', regicide: true, wonderVictory: false, difficulty: 'standard',
    });
    expect(errRegicide.ok).toBe(false);
    if (!errRegicide.ok) expect(errRegicide.error).toMatch(/Regicide/i);

    const errWonder = buildLobbyLaunchPlan({
      seats: makeSeats('3v2'), map: 'black-forest', regicide: false, wonderVictory: true, difficulty: 'standard',
    });
    expect(errWonder.ok).toBe(false);
    if (!errWonder.ok) expect(errWonder.error).toMatch(/Wonder/i);
  });
});
