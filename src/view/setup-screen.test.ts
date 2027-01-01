import { describe, expect, it } from 'vitest';
import { mapChoices, validMatchSetup } from '../match-setup';
import { createArmyGame } from '../sim/army-scenario';
import { FALLBACK_RULES } from '../sim/data';
import { applyCommand, stepGame } from '../sim/game';
import {
  buildCoopSeats, mapSummaryText, setupBottomBar, setupMapCards, setupMatchPresets, soloArmyAiCommands,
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
