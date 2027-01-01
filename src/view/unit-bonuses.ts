/**
 * Data-driven AoE2:DE unit attack-bonus & counter-matchup readouts derived
 * directly from authoritative `UnitRules.attacks` (`AttackValue[]`).
 *
 * 100% presentation-only; zero simulation/replay impact.
 */

import type { AttackValue, UnitRules } from '../sim/data';

/**
 * Authoritative AoE2:DE DAT armor-class IDs mapped to concise player-facing
 * labels. Base melee (`4`), base pierce (`3`), and internal classes (`0`, `31`,
 * `39`) are deliberately omitted so only genuine tactical bonuses display.
 */
export const ARMOR_CLASS_LABELS: Readonly<Record<number, string>> = {
  1: 'Infantry',
  2: 'Turtle Ships',
  5: 'Elephants',
  8: 'Cavalry',
  11: 'Buildings',
  13: 'Stone Defenses',
  14: 'Predators',
  15: 'Archers',
  16: 'Ships',
  17: 'Rams',
  19: 'Unique Units',
  20: 'Siege',
  21: 'Buildings',
  22: 'Walls & Gates',
  23: 'Gunpowder',
  24: 'Boars',
  25: 'Monks',
  26: 'Castles',
  27: 'Spearmen',
  28: 'Cavalry Archers',
  29: 'Eagle Warriors',
  30: 'Camels',
  32: 'Condottieri',
  34: 'Fishing Ships',
  35: 'Mamelukes',
  36: 'Heroes',
  37: 'Heavy Siege',
  38: 'Skirmishers',
  41: 'Fire Ships',
  60: 'Warships',
};

export interface UnitAttackBonus {
  armorClass: number;
  label: string;
  amount: number;
}

/**
 * Extract genuine positive tactical attack bonuses from a unit's DAT `attacks`
 * list, filtering out base melee/pierce (`3`, `4`), zero/negative noise, and
 * internal classes, deduplicating shared labels (keeping the strongest bonus),
 * and sorting strongest-first.
 */
export function extractUnitAttackBonuses(
  attacks: readonly AttackValue[] | undefined,
  maxCount = 4,
): UnitAttackBonus[] {
  if (!attacks || attacks.length === 0 || maxCount <= 0) return [];
  const byLabel = new Map<string, UnitAttackBonus>();
  for (const entry of attacks) {
    if (entry.class === 3 || entry.class === 4) continue;
    if (!Number.isFinite(entry.amount) || entry.amount <= 0) continue;
    const label = ARMOR_CLASS_LABELS[entry.class];
    if (!label) continue;
    const rounded = Math.round(entry.amount);
    if (rounded <= 0) continue;
    const existing = byLabel.get(label);
    if (!existing || rounded > existing.amount) {
      byLabel.set(label, { armorClass: entry.class, label, amount: rounded });
    }
  }
  return [...byLabel.values()]
    .sort((a, b) => (b.amount - a.amount) || a.label.localeCompare(b.label))
    .slice(0, maxCount);
}

/**
 * Format a concise AoE2:DE tactical matchup line for unit training tooltips,
 * e.g. `"Strong vs: Cavalry (+15), Ships (+16)"`. Returns `undefined` when a
 * unit has no positive tactical bonuses beyond its base melee/pierce attack.
 */
export function formatUnitBonusSummary(
  unit: Pick<UnitRules, 'attacks' | 'unpacked'>,
  maxCount = 4,
): string | undefined {
  let bonuses = extractUnitAttackBonuses(unit.attacks, maxCount);
  if (bonuses.length === 0 && unit.unpacked?.attacks) {
    bonuses = extractUnitAttackBonuses(unit.unpacked.attacks, maxCount);
  }
  if (bonuses.length === 0) return undefined;
  return `Strong vs: ${bonuses.map(b => `${b.label} (+${b.amount})`).join(', ')}`;
}

/**
 * Format the hover title for the selection-panel Attack stat row so hovering
 * Attack immediately reveals any tactical bonus-damage matchups.
 */
export function formatAttackStatTitle(attacks: readonly AttackValue[] | undefined, maxCount = 4): string {
  const bonuses = extractUnitAttackBonuses(attacks, maxCount);
  if (bonuses.length === 0) return 'Attack';
  return `Attack — Strong vs: ${bonuses.map(b => `${b.label} (+${b.amount})`).join(', ')}`;
}
