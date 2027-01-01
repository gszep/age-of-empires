import { describe, expect, it } from 'vitest';
import type { Cost } from '../sim/data';

const cost = (food = 0, wood = 0, gold = 0, stone = 0): Cost => ({ food, wood, gold, stone });
import { costLabel, displayName, plainHelp } from './names';

describe('what the reference calls things', () => {
  it('uses the imported string over the slug, and drops the editor qualifier', () => {
    expect(displayName('man-at-arms', 'Man-at-Arms')).toBe('Man-at-Arms');
    expect(displayName('villager-goldminer', 'Gold Miner')).toBe('Gold Miner');
    expect(displayName('villager', 'Villager (Male)')).toBe('Villager');
    expect(displayName('trade-cart', 'Trade Cart (Empty)')).toBe('Trade Cart');
    expect(displayName('palisade-gate-y', 'Palisade Gate (down.)')).toBe('Palisade Gate');
    // A parenthetical that is the name stays: only a trailing one goes.
    expect(displayName('x', 'Tree (Oak)')).toBe('Tree');
  });

  it('spells the slug out when nothing was imported, and maps dat-unit-* keys to readable names', () => {
    expect(displayName('man-at-arms')).toBe('Man At Arms');
    expect(displayName('town-center', undefined)).toBe('Town Center');
    expect(displayName('dat-unit-185')).toBe('Slinger');
    expect(displayName('dat-unit-879')).toBe('Kamayuk');
    expect(displayName('dat-unit-881')).toBe('Elite Kamayuk');
    expect(displayName('dat-unit-2550')).toBe('Champi Scout');
    expect(displayName('dat-unit-2588')).toBe('Champi Runner');
    expect(displayName('dat-unit-2552')).toBe('Champi Warrior');
    expect(displayName('dat-unit-2554')).toBe('Elite Champi Warrior');
    expect(displayName('dat-unit-2633')).toBe('Catapult Galleon');
  });

  it('renders the tooltip markup as plain text with <cost>, <static_cost>, and rounded float costs', () => {
    const help = 'Create <b>Villager<b> (<cost>)\\nGathers resources. Builds and repairs buildings.'
      + '\\n<GREY><i>Upgrades: HP, armor (Town Center).<i><DEFAULT>\\n<hp> <attack> <armor> <piercearmor> <range>';
    expect(plainHelp(help, cost(50))).toBe(
      'Create Villager (50 food)\nGathers resources. Builds and repairs buildings.\nUpgrades: HP, armor (Town Center).',
    );
    expect(plainHelp('Research <b>Treason<b> (spy on enemy Kings) (<static_cost=Gold,400>)')).toBe(
      'Research Treason (spy on enemy Kings) (400 gold)',
    );
    expect(costLabel(cost(670.0000000000001, 0, 535.9999999999999))).toBe('670 food, 536 gold');
  });
});
