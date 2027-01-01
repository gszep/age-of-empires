/**
 * AoE2:DE building cycling (`Ctrl+<letter>`) and select-all (`Ctrl+Shift+<letter>`,
 * without moving the camera) helpers with Definitive fallback bindings so macro
 * building hotkeys work identically in both owned-content and open-content builds.
 * 100% presentation-only; zero simulation or replay impact.
 */
import type { BuildingKind, Entity, PlayerId, ReadonlyGameState } from '../sim/types';
import type { ImportedHotkey } from './assets';
import { matchesHotkey } from './hotkeys';

/** AoE2:DE Definitive building hotkeys matching `docs/play.md` and imported `hotkeys.json`. */
export const DEFAULT_BUILDING_KEYS: Readonly<Partial<Record<BuildingKind, string>>> = {
  'barracks': 'b',
  'archery-range': 'a',
  'stable': 'l',
  'blacksmith': 's',
  'market': 'm',
  'mill': 'i',
  'university': 'u',
  'castle': 'v',
  'monastery': 'y',
  'siege-workshop': 'k',
  'mining-camp': 'g',
  'lumber-camp': 'z',
  'town-center': 'h',
  'wonder': 'w',
  'dock': 'd',
};

export interface BuildingHotkeyBindings {
  goto?: Record<string, ImportedHotkey>;
  selectAll?: Record<string, ImportedHotkey>;
}

/** Resolve which building kind a keydown event targets for `goto` (cycle + center)
 * or `selectAll` (select all without moving camera). Imported profile bindings take
 * precedence; Definitive defaults apply when no profile is loaded. */
export function matchBuildingHotkey(
  event: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey'>,
  bindings?: BuildingHotkeyBindings,
): { kind: BuildingKind; selectAll: boolean } | undefined {
  const table = event.shiftKey ? bindings?.selectAll : bindings?.goto;
  if (table && Object.keys(table).length > 0) {
    const found = Object.entries(table).find(([, binding]) => matchesHotkey(event, binding))?.[0];
    return found ? { kind: found as BuildingKind, selectAll: event.shiftKey } : undefined;
  }
  // Open-content / profile-less fallback: Ctrl+<letter> cycles, Ctrl+Shift+<letter> selects all.
  for (const [kind, key] of Object.entries(DEFAULT_BUILDING_KEYS)) {
    if (!key) continue;
    if (matchesHotkey(event, { key, control: true, shift: event.shiftKey })) {
      return { kind: kind as BuildingKind, selectAll: event.shiftKey };
    }
  }
  return undefined;
}

/** All completed, alive owned buildings of `kind`. */
export function selectAllOwnedBuildings(
  state: ReadonlyGameState,
  owner: PlayerId,
  kind: BuildingKind,
): number[] {
  return state.entities
    .filter(e => e.owner === owner && e.kind === kind && !e.dead && e.buildProgress === undefined)
    .map(e => e.id);
}

/** Cycle to the next completed, alive owned building of `kind` after the currently selected one. */
export function cycleOwnedBuilding(
  state: ReadonlyGameState,
  owner: PlayerId,
  kind: BuildingKind,
  selectedIds: readonly number[],
): Entity | undefined {
  const mine = state.entities.filter(
    e => e.owner === owner && e.kind === kind && !e.dead && e.buildProgress === undefined,
  );
  if (!mine.length) return undefined;
  const at = mine.findIndex(e => selectedIds.includes(e.id));
  return mine[(at + 1) % mine.length] as Entity;
}
