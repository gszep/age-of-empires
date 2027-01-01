import { describe, expect, it } from 'vitest';
import { FALLBACK_RULES, type UnitRules } from '../sim/data';
import {
  extractUnitAttackBonuses,
  formatAttackStatTitle,
  formatUnitBonusSummary,
} from './unit-bonuses';

describe('data-driven AoE2:DE unit attack-bonus & counter-matchup readouts', () => {
  it('filters out base melee/pierce (classes 3 & 4), zero/negative noise, and internal classes', () => {
    const bonuses = extractUnitAttackBonuses([
      { class: 4, amount: 8 },   // base melee -> ignored
      { class: 3, amount: 5 },   // base pierce -> ignored
      { class: 31, amount: 4 },  // internal -> ignored
      { class: 8, amount: 0 },   // zero -> ignored
      { class: 15, amount: -2 }, // negative -> ignored
      { class: 8, amount: 15 },  // Cavalry
      { class: 16, amount: 16 }, // Ships
    ]);
    expect(bonuses).toEqual([
      { armorClass: 16, label: 'Ships', amount: 16 },
      { armorClass: 8, label: 'Cavalry', amount: 15 },
    ]);
  });

  it('deduplicates shared labels (e.g. class 11 + class 21 Buildings) keeping the higher bonus', () => {
    const bonuses = extractUnitAttackBonuses([
      { class: 11, amount: 125 }, // All Buildings
      { class: 21, amount: 10 },  // Standard Buildings
      { class: 20, amount: 40 },  // Siege
    ]);
    expect(bonuses).toEqual([
      { armorClass: 11, label: 'Buildings', amount: 125 },
      { armorClass: 20, label: 'Siege', amount: 40 },
    ]);
  });

  it('derives accurate Britons & Fallback counter matchups from authoritative FALLBACK_RULES', () => {
    // Spearman: +15 vs Cavalry, +1 vs Buildings (class 21)
    expect(formatUnitBonusSummary(FALLBACK_RULES.units.spearman)).toBe(
      'Strong vs: Cavalry (+15), Buildings (+1)',
    );
    // Skirmisher: +3 vs Archers, +3 vs Spearmen, +2 vs Mamelukes
    expect(formatUnitBonusSummary(FALLBACK_RULES.units.skirmisher)).toBe(
      'Strong vs: Archers (+3), Spearmen (+3), Mamelukes (+2)',
    );
    // Militia has only base melee attack -> no bonus line
    expect(formatUnitBonusSummary(FALLBACK_RULES.units.militia)).toBeUndefined();
    // Longbowman-style unit with only base pierce attack -> no bonus line
    const longbowman: Pick<UnitRules, 'attacks'> = {
      attacks: [{ class: 3, amount: 6 }, { class: 27, amount: 2 }],
    };
    expect(formatUnitBonusSummary(longbowman)).toBe('Strong vs: Spearmen (+2)');
  });

  it('derives accurate Inca unique unit & Siege matchups (Kamayuk, Slinger, Battering Ram, Trebuchet)', () => {
    // Inca Kamayuk: +8 vs Cavalry, +6 vs Camels, +20 vs Elephants
    const kamayuk: Pick<UnitRules, 'attacks'> = {
      attacks: [
        { class: 4, amount: 7 },
        { class: 8, amount: 8 },
        { class: 30, amount: 6 },
        { class: 5, amount: 20 },
      ],
    };
    expect(formatUnitBonusSummary(kamayuk)).toBe(
      'Strong vs: Elephants (+20), Cavalry (+8), Camels (+6)',
    );

    // Inca Slinger: +10 vs Infantry, +10 vs Condottieri, +1 vs Rams, +3 vs Spearmen
    const slinger: Pick<UnitRules, 'attacks'> = {
      attacks: [
        { class: 3, amount: 4 },
        { class: 1, amount: 10 },
        { class: 32, amount: 10 },
        { class: 27, amount: 3 },
        { class: 17, amount: 1 },
      ],
    };
    expect(formatUnitBonusSummary(slinger)).toBe(
      'Strong vs: Condottieri (+10), Infantry (+10), Spearmen (+3), Rams (+1)',
    );

    // Battering Ram: +125 vs Buildings, +40 vs Siege
    const ram: Pick<UnitRules, 'attacks'> = {
      attacks: [
        { class: 4, amount: 2 },
        { class: 11, amount: 125 },
        { class: 20, amount: 40 },
      ],
    };
    expect(formatUnitBonusSummary(ram)).toBe('Strong vs: Buildings (+125), Siege (+40)');

    // Packed Trebuchet falls back to unpacked.attacks
    const trebuchetSummary = formatUnitBonusSummary(FALLBACK_RULES.units.trebuchet);
    expect(trebuchetSummary).toContain('Strong vs:');
    expect(trebuchetSummary).toContain('Buildings');
  });

  it('formats selection-panel Attack stat hover titles cleanly', () => {
    expect(formatAttackStatTitle(FALLBACK_RULES.units.militia.attacks)).toBe('Attack');
    expect(formatAttackStatTitle(FALLBACK_RULES.units.spearman.attacks)).toBe(
      'Attack — Strong vs: Cavalry (+15), Buildings (+1)',
    );
  });
});
