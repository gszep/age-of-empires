/**
 * What the reference calls things, from its own strings (issue #48).
 *
 * The DAT names every unit, building and technology by an id into the owned
 * string table, and the importer carries the strings through as `text`. This
 * is the one place they are turned into what a panel or a tooltip shows.
 */
import type { Cost } from '../sim/data';

/**
 * A display name from the DAT's `language_dll_name`, or the slug spelled out
 * when no string was imported (the open fallback, or a key with no unit
 * behind it).
 *
 * The DAT's names carry the scenario editor's qualifiers in parentheses --
 * "Villager (Male)", "Trade Cart (Empty)", "Palisade Gate (up.)" -- and the
 * reference's own panel shows none of them: the buildable gate (DAT unit 792)
 * is plain "Palisade Gate" where its directional leaves are "(up.)" and
 * "(down.)", which is the file itself saying the qualifier is not the name.
 * Dropping a trailing parenthetical is that rule; it is recorded in
 * `docs/ledger.md` as the one chosen part of this.
 */
const DAT_UNIT_NAMES: Readonly<Record<string, string>> = {
  'dat-unit-5': 'Hand Cannoneer',
  'dat-unit-11': 'Mangudai',
  'dat-unit-25': 'Teutonic Knight',
  'dat-unit-36': 'Bombard Cannon',
  'dat-unit-40': 'Cataphract',
  'dat-unit-41': 'Huskarl',
  'dat-unit-46': 'Janissary',
  'dat-unit-73': 'Chu Ko Nu',
  'dat-unit-185': 'Slinger',
  'dat-unit-232': 'Woad Raider',
  'dat-unit-250': 'Longship',
  'dat-unit-281': 'Throwing Axeman',
  'dat-unit-282': 'Mameluke',
  'dat-unit-291': 'Samurai',
  'dat-unit-305': 'Llama',
  'dat-unit-329': 'Camel Rider',
  'dat-unit-330': 'Heavy Camel Rider',
  'dat-unit-441': 'Hussar',
  'dat-unit-531': 'Elite Throwing Axeman',
  'dat-unit-533': 'Elite Longship',
  'dat-unit-534': 'Elite Woad Raider',
  'dat-unit-548': 'Siege Ram',
  'dat-unit-553': 'Elite Cataphract',
  'dat-unit-554': 'Elite Teutonic Knight',
  'dat-unit-555': 'Elite Huskarl',
  'dat-unit-556': 'Elite Mameluke',
  'dat-unit-557': 'Elite Janissary',
  'dat-unit-559': 'Elite Chu Ko Nu',
  'dat-unit-560': 'Elite Samurai',
  'dat-unit-561': 'Elite Mangudai',
  'dat-unit-569': 'Paladin',
  'dat-unit-588': 'Siege Onager',
  'dat-unit-691': 'Elite Cannon Galleon',
  'dat-unit-692': 'Berserk',
  'dat-unit-694': 'Elite Berserk',
  'dat-unit-879': 'Kamayuk',
  'dat-unit-881': 'Elite Kamayuk',
  'dat-unit-1302': 'Dragon Ship',
  'dat-unit-1370': 'Steppe Lancer',
  'dat-unit-1372': 'Elite Steppe Lancer',
  'dat-unit-1570': 'Xolotl Warrior',
  'dat-unit-1795': 'Dromon',
  'dat-unit-1901': 'Fire Lancer',
  'dat-unit-1903': 'Elite Fire Lancer',
  'dat-unit-1904': 'Rocket Cart',
  'dat-unit-1907': 'Heavy Rocket Cart',
  'dat-unit-1948': 'Lou Chuan',
  'dat-unit-1963': 'Llama',
  'dat-unit-2550': 'Champi Scout',
  'dat-unit-2552': 'Champi Warrior',
  'dat-unit-2554': 'Elite Champi Warrior',
  'dat-unit-2588': 'Champi Runner',
  'dat-unit-2628': 'Carrack',
  'dat-unit-2633': 'Catapult Galleon',
};

export function displayName(key: string, imported?: string): string {
  if (imported) return imported.replace(/\s*\([^)]*\)\s*$/, '');
  if (Object.hasOwn(DAT_UNIT_NAMES, key)) return DAT_UNIT_NAMES[key];
  return key.split('-').map(part => part[0].toUpperCase() + part.slice(1)).join(' ');
}

/**
 * The reference's tooltip as plain text for a `title` attribute.
 *
 * The strings use a small markup: `<b>..<b>` and `<i>..<i>` toggles, colour
 * tags like `<GREY>` and `<DEFAULT>`, `<cost>` for the price, a literal `\n`
 * for a line break, and stat placeholders (`<hp> <attack> <armor>
 * <piercearmor> <range>`) the reference renders as its own stat line. Text
 * cannot carry bold or colour, so the toggles go, the cost is spelled out,
 * and the stat line is left to the panel that already shows it.
 */
export function plainHelp(help: string, cost?: Cost): string {
  return help
    .replace(/\\n/g, '\n')
    .replace(/<cost>/gi, cost ? costLabel(cost) : '')
    .replace(/<static_cost=([A-Za-z]+),(\d+)>/gi, (_, resource: string, amount: string) =>
      `${amount} ${resource.toLowerCase()}`)
    .replace(/<[^>]*>/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function costLabel(cost: Cost): string {
  const parts = (['food', 'wood', 'gold', 'stone'] as const)
    .filter(resource => cost[resource] > 0)
    .map(resource => `${Math.round(cost[resource])} ${resource}`);
  return parts.length ? parts.join(', ') : 'free';
}
