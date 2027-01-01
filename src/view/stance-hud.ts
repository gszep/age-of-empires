/**
 * Pure presentation helpers for AoE2:DE military unit stances
 * (Aggressive, Defensive, Stand Ground, No Attack): active-highlight resolution
 * and informative command-card tooltips.
 *
 * 100% presentation-only; zero simulation/replay impact.
 */

import { isUnit } from '../sim/data';
import type { UnitKind } from '../sim/types';
import type { CommandButton } from './hud';
import type { CommandHelp } from './command-help';

export type MilitaryStance = 'aggressive' | 'defensive' | 'stand-ground' | 'no-attack';

export interface StanceDescriptor {
  id: `stance-${MilitaryStance}`;
  stance: MilitaryStance;
  label: string;
  description: string;
  /** Default AoE2:DE command-grid row-3 slot (11..14). */
  slot: number;
  tooltip: CommandHelp;
}

export interface StanceEntityLike {
  id: number;
  kind: string;
  dead?: boolean;
  stance?: MilitaryStance;
}

const NON_STANCE_UNITS: ReadonlySet<string> = new Set([
  'villager',
  'trade-cart',
  'fishing-ship',
  'transport-ship',
  'king',
  'monk',
]);

/** Ordered AoE2:DE military stance descriptors for command-card slots 11..14. */
export const MILITARY_STANCES: readonly StanceDescriptor[] = [
  {
    id: 'stance-aggressive',
    stance: 'aggressive',
    label: 'Aggressive',
    description: 'Chases and engages nearby enemies freely.',
    slot: 11,
    tooltip: {
      title: 'Aggressive Stance',
      body: ['Chases and engages nearby enemies freely.'],
    },
  },
  {
    id: 'stance-defensive',
    stance: 'defensive',
    label: 'Defensive',
    description: 'Pursues enemies a short distance, then returns to its post.',
    slot: 12,
    tooltip: {
      title: 'Defensive Stance',
      body: ['Pursues enemies a short distance, then returns to its post.'],
    },
  },
  {
    id: 'stance-stand-ground',
    stance: 'stand-ground',
    label: 'Stand Ground',
    description: 'Holds position and attacks only enemies within range.',
    slot: 13,
    tooltip: {
      title: 'Stand Ground',
      body: ['Holds position and attacks only enemies within range.'],
    },
  },
  {
    id: 'stance-no-attack',
    stance: 'no-attack',
    label: 'No Attack',
    description: 'Ignores enemies unless directly ordered to attack.',
    slot: 14,
    tooltip: {
      title: 'No Attack Stance',
      body: ['Ignores enemies unless directly ordered to attack.'],
    },
  },
];

const STANCE_BY_ID = new Map<string, StanceDescriptor>(MILITARY_STANCES.map(s => [s.id, s]));

/** True when `kind` is a military unit that uses AoE2:DE combat stances. */
export function isMilitaryStanceUnit(kind: string): boolean {
  return isUnit(kind as UnitKind) && !NON_STANCE_UNITS.has(kind);
}

/** Look up a stance descriptor by command ID (`stance-aggressive`, etc.). */
export function stanceForCommandId(id: string): StanceDescriptor | undefined {
  return STANCE_BY_ID.get(id);
}

/**
 * Determine the shared active stance for the current selection.
 * Returns the shared `MilitaryStance` when all selected living military units
 * have the same stance (defaulting to `'aggressive'` if unset), or `undefined`
 * when no military units are selected or the selection has mixed stances.
 */
export function activeStanceForSelection(
  entities: readonly StanceEntityLike[],
  overrides?: ReadonlyMap<number, MilitaryStance>,
): MilitaryStance | undefined {
  let shared: MilitaryStance | undefined;
  for (const entity of entities) {
    if (entity.dead || !isMilitaryStanceUnit(entity.kind)) continue;
    const current = overrides?.get(entity.id) ?? entity.stance ?? 'aggressive';
    if (shared === undefined) {
      shared = current;
    } else if (shared !== current) {
      return undefined;
    }
  }
  return shared;
}

/**
 * Build the 4 AoE2:DE stance command buttons with active-highlight state and
 * informative tooltips when at least one living military unit is selected.
 */
export function stanceCommandButtons(
  entities: readonly StanceEntityLike[],
  options?: {
    overrides?: ReadonlyMap<number, MilitaryStance>;
    iconFor?: (stance: MilitaryStance, active: boolean) => string | undefined;
    enabled?: boolean;
  },
): CommandButton[] {
  const hasMilitary = entities.some(e => !e.dead && isMilitaryStanceUnit(e.kind));
  if (!hasMilitary) return [];
  const active = activeStanceForSelection(entities, options?.overrides);
  const enabled = options?.enabled ?? true;
  return MILITARY_STANCES.map(desc => {
    const isActive = desc.stance === active;
    return {
      id: desc.id,
      label: desc.label,
      help: desc.description,
      tooltip: desc.tooltip,
      slot: desc.slot,
      enabled,
      active: isActive,
      icon: options?.iconFor?.(desc.stance, isActive),
    };
  });
}
