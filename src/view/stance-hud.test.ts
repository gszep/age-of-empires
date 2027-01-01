import { describe, expect, it } from 'vitest';
import {
  MILITARY_STANCES,
  activeStanceForSelection,
  isMilitaryStanceUnit,
  stanceCommandButtons,
  stanceForCommandId,
  type MilitaryStance,
  type StanceEntityLike,
} from './stance-hud';

describe('AoE2:DE military stance active highlight & tooltips', () => {
  it('identifies military stance units vs non-combat units cleanly', () => {
    expect(isMilitaryStanceUnit('archer')).toBe(true);
    expect(isMilitaryStanceUnit('spearman')).toBe(true);
    expect(isMilitaryStanceUnit('knight')).toBe(true);
    expect(isMilitaryStanceUnit('villager')).toBe(false);
    expect(isMilitaryStanceUnit('monk')).toBe(false);
    expect(isMilitaryStanceUnit('king')).toBe(false);
    expect(isMilitaryStanceUnit('town-center')).toBe(false);
  });

  it('returns the shared stance when all selected military units match, or undefined when mixed', () => {
    const units: StanceEntityLike[] = [
      { id: 1, kind: 'archer' },
      { id: 2, kind: 'spearman' },
      { id: 3, kind: 'villager' }, // ignored
      { id: 4, kind: 'knight', dead: true }, // dead -> ignored
    ];
    // Default stance for unset units is 'aggressive'.
    expect(activeStanceForSelection(units)).toBe('aggressive');

    // Override both living military units to 'stand-ground' -> shared 'stand-ground'.
    const overrides = new Map<number, MilitaryStance>([
      [1, 'stand-ground'],
      [2, 'stand-ground'],
    ]);
    expect(activeStanceForSelection(units, overrides)).toBe('stand-ground');

    // Mixed stances -> undefined (no single stance button highlighted).
    overrides.set(2, 'defensive');
    expect(activeStanceForSelection(units, overrides)).toBeUndefined();

    // Non-military selection -> undefined.
    expect(activeStanceForSelection([{ id: 3, kind: 'villager' }])).toBeUndefined();
  });

  it('builds 4 stance command buttons with active flag and informative AoE2:DE tooltips', () => {
    expect(stanceCommandButtons([{ id: 3, kind: 'villager' }])).toEqual([]);

    const overrides = new Map<number, MilitaryStance>([[10, 'defensive']]);
    const iconCalls: Array<[MilitaryStance, boolean]> = [];
    const buttons = stanceCommandButtons([{ id: 10, kind: 'archer' }], {
      overrides,
      iconFor: (stance, active) => {
        iconCalls.push([stance, active]);
        return active ? `active-${stance}` : `idle-${stance}`;
      },
    });
    expect(buttons).toHaveLength(4);
    expect(buttons.map(b => [b.id, b.slot, b.active, b.icon])).toEqual([
      ['stance-aggressive', 11, false, 'idle-aggressive'],
      ['stance-defensive', 12, true, 'active-defensive'],
      ['stance-stand-ground', 13, false, 'idle-stand-ground'],
      ['stance-no-attack', 14, false, 'idle-no-attack'],
    ]);
    expect(iconCalls).toEqual([
      ['aggressive', false],
      ['defensive', true],
      ['stand-ground', false],
      ['no-attack', false],
    ]);

    // Verify all 4 stance tooltips explain each behavior clearly.
    for (const desc of MILITARY_STANCES) {
      expect(stanceForCommandId(desc.id)).toBe(desc);
      expect(desc.tooltip.title.length).toBeGreaterThan(0);
      expect(desc.tooltip.body?.[0].length).toBeGreaterThan(15);
    }
    expect(stanceForCommandId('stance-aggressive')!.description).toContain('Chases');
    expect(stanceForCommandId('stance-defensive')!.description).toContain('short distance');
    expect(stanceForCommandId('stance-stand-ground')!.description).toContain('Holds position');
    expect(stanceForCommandId('stance-no-attack')!.description).toContain('Ignores enemies');
  });
});
