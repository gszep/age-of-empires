import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { checksumState } from './checksum';
import { FALLBACK_RULES, isUnit, rulesFromManifest, type GameRules } from './data';
import { addStartingEntity, civHas, rulesForPlayer, stepGame } from './game';
import { playerFor } from './army-teams';
import {
  applyScenarioDifficulty,
  createHistoricalScenarioGame,
  difficultyModifierFor,
  evaluateScenarioObjectives,
  getHistoricalScenario,
  listHistoricalScenarios,
  scenarioSeatsFor,
} from './historical-scenarios';
import { BLACK_FOREST_COOP_2V3_ACCOUNT, compileBattleAccountToGame } from './battle-account';
import type { PlayerId } from './types';

describe('historical co-op campaign catalog', () => {
  it('defines Senlac Hill (1066) and Windsor (1216) with structured metadata and objectives', () => {
    const scenarios = listHistoricalScenarios();
    expect(scenarios.map(s => [s.id, s.map, s.defaultLayout])).toEqual([
      ['senlac-1066', 'senlac', '2v1'],
      ['windsor-1216', 'windsor', '2v2'],
    ]);
    for (const scenario of scenarios) {
      expect(getHistoricalScenario(scenario.id)).toEqual(scenario);
      expect(scenario.objectives.some(o => o.kind === 'primary')).toBe(true);
      expect(scenario.objectives.some(o => o.kind === 'bonus')).toBe(true);
    }
    expect(getHistoricalScenario('unknown-battle')).toBeUndefined();
    expect(() => createHistoricalScenarioGame('unknown-battle')).toThrow(/unknown historical scenario/);
    expect(() => scenarioSeatsFor('3v3' as never, 'generic', 'generic')).toThrow(/unsupported historical campaign layout/);
    expect(() => difficultyModifierFor('extreme' as never)).toThrow(/unknown campaign difficulty/);
  });

  it('applies bounded difficulty modifiers deterministically without altering allied starting resources', () => {
    const standard = createHistoricalScenarioGame('senlac-1066', {
      map: 'arabia', seed: 1066, layout: '2v1', difficulty: 'standard',
    });
    const moderate = createHistoricalScenarioGame('senlac-1066', {
      map: 'arabia', seed: 1066, layout: '2v1', difficulty: 'moderate',
    });
    const hard = createHistoricalScenarioGame('senlac-1066', {
      map: 'arabia', seed: 1066, layout: '2v1', difficulty: 'hard',
    });

    // Allies keep exact baseline starting resources across all difficulties.
    expect(playerFor(moderate.state, 1).food).toBe(playerFor(standard.state, 1).food);
    expect(playerFor(hard.state, 2).wood).toBe(playerFor(standard.state, 2).wood);

    // Enemy seat 3 receives exact bounded resource & starting-guard modifiers.
    expect(playerFor(moderate.state, 3).food - playerFor(standard.state, 3).food).toBe(150);
    expect(playerFor(moderate.state, 3).gold - playerFor(standard.state, 3).gold).toBe(100);
    expect(playerFor(hard.state, 3).food - playerFor(standard.state, 3).food).toBe(300);
    expect(playerFor(hard.state, 3).stone - playerFor(standard.state, 3).stone).toBe(100);

    const guards = (s: typeof standard.state) =>
      s.entities.filter(e => e.owner === 3 && e.kind === 'militia' && !e.dead).length;
    expect(guards(standard.state)).toBe(0);
    expect(guards(moderate.state)).toBe(2);
    expect(guards(hard.state)).toBe(4);

    // Deterministic across runs and ticks.
    const replay = createHistoricalScenarioGame('senlac-1066', {
      map: 'arabia', seed: 1066, layout: '2v1', difficulty: 'hard',
    });
    expect(checksumState(replay.state)).toBe(checksumState(hard.state));
    for (let i = 0; i < 40; i++) { stepGame(hard.state); stepGame(replay.state); }
    expect(checksumState(replay.state)).toBe(checksumState(hard.state));
  });

  it('evaluates primary and bonus objectives deterministically without mutating state', () => {
    const { state } = createHistoricalScenarioGame('windsor-1216', {
      map: 'arabia', seed: 1216, layout: '2v2', difficulty: 'standard',
    });
    const before = structuredClone(state);
    const initial = evaluateScenarioObjectives(state, 'windsor-1216');
    expect(state).toEqual(before);
    expect(initial.primaryComplete).toBe(false);
    expect(initial.objectives.find(o => o.id === 'break-the-siege')?.status).toBe('in-progress');
    expect(initial.objectives.find(o => o.id === 'secure-windsor-castle')?.status).toBe('in-progress');
    expect(initial.objectives.find(o => o.id === 'allied-bastions')?.status).toBe('completed');

    // Place 3 allied militia in the Windsor Castle control zone -> bonus completes.
    for (let i = 0; i < 3; i++) {
      addStartingEntity(state, 'militia', 1, { x: 158 + i, y: 183 }, FALLBACK_RULES.units.militia);
    }
    const controlled = evaluateScenarioObjectives(state, 'windsor-1216');
    expect(controlled.objectives.find(o => o.id === 'secure-windsor-castle')?.status).toBe('completed');
    expect(controlled.bonusCompleted).toBe(2);

    // Enemy soldier contests the zone -> bonus returns to in-progress.
    addStartingEntity(state, 'militia', 3, { x: 159, y: 184 }, FALLBACK_RULES.units.militia);
    expect(evaluateScenarioObjectives(state, 'windsor-1216').objectives.find(o => o.id === 'secure-windsor-castle')?.status)
      .toBe('in-progress');

    // Losing an allied TC fails the allied-bastions bonus; winning completes primary.
    state.entities.find(e => e.owner === 2 && e.kind === 'town-center')!.dead = true;
    state.teamVictory = { team: 1, seats: [1, 2] };
    const ended = evaluateScenarioObjectives(state, 'windsor-1216');
    expect(ended.primaryComplete).toBe(true);
    expect(ended.objectives.find(o => o.id === 'allied-bastions')?.status).toBe('failed');
  });

  it('spawns civ-legal Barracks guards for Inca enemy seats on Moderate/Hard instead of illegal militia (#433)', () => {
    const base = structuredClone(FALLBACK_RULES);
    base.units.militia.datId = 74;
    const champi = {
      ...structuredClone(base.units.militia),
      datId: 2550,
      treeUnitId: 2550,
      trainedAt: 'barracks' as const,
      trainButton: 1,
      age: 0,
    };
    const incaRules: GameRules = structuredClone(base);
    incaRules.civilization = {
      ...incaRules.civilization,
      key: 'incas',
      name: 'Incas',
      startingScout: 'dat-unit-2550',
      unavailable: {
        ...incaRules.civilization.unavailable,
        units: [...incaRules.civilization.unavailable.units, 74],
      },
    };
    incaRules.units['dat-unit-2550'] = champi;
    const rules: GameRules = {
      ...base,
      units: { ...base.units, 'dat-unit-2550': champi },
      civilizations: {
        [base.civilization.key]: base,
        incas: incaRules,
      },
    };

    const moderate = createHistoricalScenarioGame('senlac-1066', {
      map: 'arabia', seed: 433, layout: '2v1', difficulty: 'moderate',
      rules, alliedCiv: base.civilization.key, enemyCiv: 'incas',
    });
    const hard = createHistoricalScenarioGame('senlac-1066', {
      map: 'arabia', seed: 433, layout: '2v1', difficulty: 'hard',
      rules, alliedCiv: base.civilization.key, enemyCiv: 'incas',
    });

    // Enemy Inca seat 3 gets zero militia; gets starting scout (1) + 2/4 Champi Scout guards!
    expect(moderate.state.entities.filter(e => e.owner === 3 && e.kind === 'militia')).toHaveLength(0);
    expect(hard.state.entities.filter(e => e.owner === 3 && e.kind === 'militia')).toHaveLength(0);
    expect(moderate.state.entities.filter(e => e.owner === 3 && e.kind === 'dat-unit-2550' && !e.dead)).toHaveLength(3);
    expect(hard.state.entities.filter(e => e.owner === 3 && e.kind === 'dat-unit-2550' && !e.dead)).toHaveLength(5);

    for (const s of [moderate.state, hard.state]) {
      for (const e of s.entities) {
        if (e.owner === 0 || !isUnit(e.kind)) continue;
        const spec = rulesForPlayer(s, e.owner as PlayerId).units[e.kind];
        expect(civHas(s, e.owner as PlayerId, 'units', spec.treeUnitId ?? spec.datId)).toBe(true);
      }
    }

    // Also verify against real owned manifest when present (BF 2v3 has Inca enemy seat 4!).
    const manifestPath = 'public/imported/aoe2/manifest.json';
    if (existsSync(manifestPath)) {
      const ownedRules = rulesFromManifest(JSON.parse(readFileSync(manifestPath, 'utf8')));
      const compiled = compileBattleAccountToGame(BLACK_FOREST_COOP_2V3_ACCOUNT, {
        seed: 523, rules: ownedRules, fallbackCiv: true,
      });
      applyScenarioDifficulty(compiled.state, 'hard', 1);
      // Seat 4 is Inca enemy: 0 militia, 1 starting scout + 4 Champi Scout guards = 5!
      expect(compiled.state.entities.filter(e => e.owner === 4 && e.kind === 'militia')).toHaveLength(0);
      expect(compiled.state.entities.filter(e => e.owner === 4 && e.kind === 'dat-unit-2550' && !e.dead)).toHaveLength(5);
      // Seats 3 & 5 are Britons enemies: receive 4 militia guards each as before.
      expect(compiled.state.entities.filter(e => e.owner === 3 && e.kind === 'militia' && !e.dead)).toHaveLength(4);
      expect(compiled.state.entities.filter(e => e.owner === 5 && e.kind === 'militia' && !e.dead)).toHaveLength(4);
      for (const e of compiled.state.entities) {
        if (e.owner === 0 || !isUnit(e.kind)) continue;
        const spec = rulesForPlayer(compiled.state, e.owner as PlayerId).units[e.kind];
        expect(
          civHas(compiled.state, e.owner as PlayerId, 'units', spec.treeUnitId ?? spec.datId),
          `seat ${e.owner} unit ${e.kind}`,
        ).toBe(true);
      }
    }
  });
});
