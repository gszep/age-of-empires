/**
 * AoE2:DE minimap filter/terrain mode controls, hotkey bindings, and combat
 * alert tracker.
 *
 * Pure presentation helpers with zero simulation or replay state mutations.
 */
import type { HotkeyProfile, ImportedHotkey } from './assets';
import { matchesHotkey } from './hotkeys';
import type { MinimapColorMode, MinimapFilter } from './minimap';

export const MINIMAP_FILTER_ORDER: readonly MinimapFilter[] = ['all', 'military', 'economy'];
export const MINIMAP_COLOR_ORDER: readonly MinimapColorMode[] = ['color', 'grayscale', 'noterrain'];

export const MINIMAP_FILTER_LABELS: Readonly<Record<MinimapFilter, string>> = {
  all: 'Normal',
  military: 'Combat',
  economy: 'Economic',
};

export const MINIMAP_COLOR_LABELS: Readonly<Record<MinimapColorMode, string>> = {
  color: 'Full Terrain',
  grayscale: 'Simple Terrain',
  noterrain: 'No Terrain',
};

export interface MinimapStateMaterials {
  readonly normal: string;
  readonly hover: string;
  readonly active: string;
}

export const MINIMAP_FILTER_MATERIALS: Readonly<Record<MinimapFilter, MinimapStateMaterials>> = {
  all: {
    normal: 'MinimapFilterAllNormal',
    hover: 'MinimapFilterAllHover',
    active: 'MinimapFilterAllActive',
  },
  military: {
    normal: 'MinimapFilterMilitaryNormal',
    hover: 'MinimapFilterMilitaryHover',
    active: 'MinimapFilterMilitaryActive',
  },
  economy: {
    normal: 'MinimapFilterEconomyNormal',
    hover: 'MinimapFilterEconomyHover',
    active: 'MinimapFilterEconomyActive',
  },
};

export const MINIMAP_COLOR_MATERIALS: Readonly<Record<MinimapColorMode, MinimapStateMaterials>> = {
  color: {
    normal: 'MinimapColorFullNormal',
    hover: 'MinimapColorFullHover',
    active: 'MinimapColorFullActive',
  },
  grayscale: {
    normal: 'MinimapColorGreyscaleNormal',
    hover: 'MinimapColorGreyscaleHover',
    active: 'MinimapColorGreyscaleActive',
  },
  noterrain: {
    normal: 'MinimapColorNoTeraNormal',
    hover: 'MinimapColorNoTeraHover',
    active: 'MinimapColorNoTeraActive',
  },
};

const MINIMAP_FILTER_SHORTCUTS: Readonly<Record<MinimapFilter, string>> = {
  all: 'Alt+N',
  military: 'Alt+C',
  economy: 'Alt+R',
};

const DEFAULT_NORMAL_HOTKEY: ImportedHotkey = { key: 'N', alt: true };
const DEFAULT_COMBAT_HOTKEY: ImportedHotkey = { key: 'C', alt: true };
const DEFAULT_RESOURCE_HOTKEY: ImportedHotkey = { key: 'R', alt: true };
const DEFAULT_FLARE_HOTKEY: ImportedHotkey = { key: 'F', alt: true };

export function cycleMinimapFilter(current: MinimapFilter, reverse = false): MinimapFilter {
  const index = MINIMAP_FILTER_ORDER.indexOf(current);
  const base = index >= 0 ? index : 0;
  const step = reverse ? MINIMAP_FILTER_ORDER.length - 1 : 1;
  return MINIMAP_FILTER_ORDER[(base + step) % MINIMAP_FILTER_ORDER.length];
}

export function cycleMinimapColorMode(current: MinimapColorMode, reverse = false): MinimapColorMode {
  const index = MINIMAP_COLOR_ORDER.indexOf(current);
  const base = index >= 0 ? index : 0;
  const step = reverse ? MINIMAP_COLOR_ORDER.length - 1 : 1;
  return MINIMAP_COLOR_ORDER[(base + step) % MINIMAP_COLOR_ORDER.length];
}

export function formatMinimapFilterTitle(filter: MinimapFilter, missingIcons = false): string {
  const label = MINIMAP_FILTER_LABELS[filter];
  if (missingIcons) {
    return `Mini-map mode: ${label} — requires reimporting owned minimap mode icons`;
  }
  return `Mini-map mode: ${label} (${MINIMAP_FILTER_SHORTCUTS[filter]} · Alt+M or click to cycle)`;
}

export function formatMinimapColorTitle(mode: MinimapColorMode, missingIcons = false): string {
  const label = MINIMAP_COLOR_LABELS[mode];
  if (missingIcons) {
    return `Mini-map terrain: ${label} — requires reimporting owned minimap mode icons`;
  }
  return `Mini-map terrain: ${label} (click to cycle)`;
}

export type MinimapHotkeyAction =
  | { kind: 'set-filter'; filter: MinimapFilter }
  | { kind: 'cycle-filter'; reverse: boolean }
  | { kind: 'flare' };

function resolveProfileNamedHotkey(
  profile: HotkeyProfile | undefined,
  name: string,
  fallback: ImportedHotkey,
): ImportedHotkey | undefined {
  if (profile && Object.hasOwn(profile.names, name)) {
    return profile.names[name] ?? undefined;
  }
  return fallback;
}

export function isHotkeyBoundInProfile(
  profile: HotkeyProfile | undefined,
  event: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey'>,
): boolean {
  if (!profile) return false;
  const tables: readonly (Record<string, ImportedHotkey | null | undefined> | undefined)[] = [
    profile.names,
    profile.commands,
    profile.goto,
    profile.selectAll,
    profile.actions,
  ];
  for (const table of tables) {
    if (!table) continue;
    for (const binding of Object.values(table)) {
      if (matchesHotkey(event, binding)) return true;
    }
  }
  return false;
}

/**
 * Match AoE2:DE minimap mode hotkeys:
 * - `MINI_MAP_NORMAL_MODE` (`Alt+N` default) -> Normal (`all`)
 * - `MINI_MAP_COMBAT_MODE` (`Alt+C` default) -> Combat (`military`)
 * - `MINI_MAP_RESOURCE_MODE` (`Alt+R` default) -> Economic (`economy`)
 * - `FLARE` (`Alt+F` default; explicit `null` in a profile stays unbound)
 * - `Alt+M` / `Alt+Shift+M` -> cycle minimap filter forward/backward when unbound
 */
export function matchMinimapHotkey(
  event: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey'>,
  profile?: HotkeyProfile,
): MinimapHotkeyAction | undefined {
  if (matchesHotkey(event, resolveProfileNamedHotkey(profile, 'MINI_MAP_NORMAL_MODE', DEFAULT_NORMAL_HOTKEY))) {
    return { kind: 'set-filter', filter: 'all' };
  }
  if (matchesHotkey(event, resolveProfileNamedHotkey(profile, 'MINI_MAP_COMBAT_MODE', DEFAULT_COMBAT_HOTKEY))) {
    return { kind: 'set-filter', filter: 'military' };
  }
  if (matchesHotkey(event, resolveProfileNamedHotkey(profile, 'MINI_MAP_RESOURCE_MODE', DEFAULT_RESOURCE_HOTKEY))) {
    return { kind: 'set-filter', filter: 'economy' };
  }
  if (matchesHotkey(event, resolveProfileNamedHotkey(profile, 'FLARE', DEFAULT_FLARE_HOTKEY))) {
    return { kind: 'flare' };
  }
  if (
    !event.ctrlKey
    && !event.metaKey
    && event.altKey
    && event.key.toLowerCase() === 'm'
    && !isHotkeyBoundInProfile(profile, event)
  ) {
    return { kind: 'cycle-filter', reverse: event.shiftKey };
  }
  return undefined;
}
