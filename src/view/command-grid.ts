/**
 * Where each button sits in the command grid.
 *
 * The reference's grid is fifteen cells, five across and three down, and the
 * DAT states a cell for everything a building trains or researches
 * (`button_id`, 1-15 across then down). A line shares its cell -- the militia
 * and the champion are both the barracks' 1, Forging and Blast Furnace both
 * the blacksmith's 1, the three ages the town center's 11 -- which is what
 * keeps a button where the hand expects it when a technology lands and the
 * thing beside it disappears. A button with no stated cell takes the first
 * free one.
 *
 * The default grid fallback uses Q W E R T / A S D F G / Z X C V B. Native
 * profile bindings are resolved separately, without moving the DAT cells.
 */
import type { HotkeyProfile, ImportedHotkey } from './assets';
import { commandHotkey, hotkeyLabel } from './hotkeys';

export const GRID_CELLS = 15;
export const GRID_KEYS = ['q', 'w', 'e', 'r', 't', 'a', 's', 'd', 'f', 'g', 'z', 'x', 'c', 'v', 'b'] as const;

/** The letter for a cell, 1-15. */
export function gridKey(slot: number): string | undefined {
  return GRID_KEYS[slot - 1];
}

/**
 * Lay buttons out: a stated slot first, in the order given; whatever has none
 * or finds its cell taken goes to the next free cell. Returns fifteen cells,
 * empty ones `undefined`, and drops what does not fit.
 */
export function placeCommands<T extends { slot?: number }>(buttons: T[]): (T | undefined)[] {
  const cells: (T | undefined)[] = new Array(GRID_CELLS).fill(undefined);
  const spill: T[] = [];
  for (const button of buttons) {
    const at = button.slot !== undefined ? button.slot - 1 : -1;
    if (at >= 0 && at < GRID_CELLS && cells[at] === undefined) cells[at] = button;
    else spill.push(button);
  }
  for (const button of spill) {
    const free = cells.indexOf(undefined);
    if (free === -1) break;
    cells[free] = button;
  }
  return cells;
}

export interface UnitStopSlot {
  id: 'stop' | 'auto-scout';
  label: string;
  help?: string;
  slot: number;
  enabled: true;
  icon?: string;
}

/**
 * Resolve the shared Stop / Auto Scout slot (AoE2DE Update 153015):
 * owned idle scout selections show Auto Scout in the Stop cell; any busy or
 * non-scout unit selection keeps Stop so the player can always halt motion.
 */
export function unitStopSlotButton<T extends { order: { kind: string } }>(
  units: readonly T[],
  canScout: (unit: T) => boolean,
  options: {
    slot: number;
    stopIcon?: string;
    autoScoutIcon?: string;
    autoScoutLabel?: string;
    autoScoutHelp?: string;
  },
): UnitStopSlot | undefined {
  if (!units.length) return undefined;
  const hasScout = units.some(canScout);
  const allIdle = units.every(unit => unit.order.kind === 'idle');
  if (hasScout && allIdle) {
    return {
      id: 'auto-scout',
      label: options.autoScoutLabel ?? 'Auto Scout',
      help: options.autoScoutHelp ?? 'Automatically explore the map. Stop or any manual order takes over immediately.',
      slot: options.slot,
      enabled: true,
      icon: options.autoScoutIcon,
    };
  }
  return {
    id: 'stop',
    label: 'Stop',
    slot: options.slot,
    enabled: true,
    icon: options.stopIcon,
  };
}

/** Distinct inline inward-arrow art for the Garrison action: no guessed owned
 * asset and no reuse of the Ungarrison icon. */
export function ramGarrisonIcon(): string {
  const svg = "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32' width='32' height='32'>"
    + "<rect x='2' y='2' width='28' height='28' rx='4' fill='#57462a' stroke='#d8c38a' stroke-width='2'/>"
    + "<path d='M6 16h14M14 10l6 6-6 6M24 8v16' fill='none' stroke='#f3ead2' stroke-width='3' stroke-linecap='round' stroke-linejoin='round'/></svg>";
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
}
const garrisonIcon = ramGarrisonIcon();

/** The HUD's armed ram-boarding action for selected foot units. Cell 4 stays
 * clear of the villager build cells (1-3), Stop (10) and Cancel (15). */
export function ramGarrisonButton(canBoard: boolean, options: { icon?: string } = {}) {
  if (!canBoard) return undefined;
  return {
    id: 'garrison',
    label: 'Garrison',
    help: 'Click a friendly ram to shelter the selected infantry, foot archers, foot gunners or villagers.',
    slot: 4,
    enabled: true,
    icon: options.icon ?? garrisonIcon,
  };
}

export interface RamUngarrisonChoice {
  slot: number; actionId: number; label: string; building: boolean;
}

/** Selected-carrier Ungarrison placement/action/label. `ram`/`transport`/`monk`
 * mean loaded carriers; `carrier` keeps the generic fallback for any other
 * occupied unit carrier (e.g. Siege Tower), and `buildingGarrison` only
 * applies to occupied buildings. A loaded transport arms a landing click
 * before the immediate ungarrison/drop branch can run. */
export function ramUngarrisonChoice(
  selection: { ram: boolean; transport: boolean; monk: boolean; buildingGarrison: boolean; carrier?: boolean },
  options: { nativeSlot?: number; nativeName?: string; unloadLabel?: string } = {},
): RamUngarrisonChoice | undefined {
  if (selection.transport) return { slot: 1, actionId: 7, label: options.unloadLabel ?? 'Unload', building: false };
  if (selection.monk) return { slot: 1, actionId: 159, label: 'Drop Relic', building: false };
  if (selection.ram) return { slot: 5, actionId: 172, label: 'Ungarrison all units', building: false };
  if (selection.buildingGarrison) return { slot: options.nativeSlot ?? 10, actionId: 78,
    label: options.nativeName ?? 'Ungarrison All Units', building: true };
  if (selection.carrier) return { slot: 9, actionId: 78, label: 'Ungarrison all units', building: false };
}

/** One production binding path: profile commands, native action id, then the
 * explicit named table (including GARRISON). An explicit null stays unbound. */
export function resolveCommandBinding(
  profile: HotkeyProfile | undefined, civilization: string, command: string,
  fallbackKey: string | undefined, action: number | undefined, named?: string,
): ImportedHotkey | undefined {
  let binding = commandHotkey(profile, civilization, command, fallbackKey, action);
  if (profile && named && Object.hasOwn(profile.names, named)) binding = profile.names[named] ?? undefined;
  return binding;
}

/** Keep native action bindings ahead of the extension Garrison action when a
 * mixed selection resolves two buttons to the same key; clear duplicate labels. */
export function dedupeBindingHotkeys<T extends { id: string; enabled: boolean; binding?: ImportedHotkey; hotkey?: string; tooltip?: { hotkey?: string } }>(
  buttons: T[],
): T[] {
  const first = new Map<string, T>();
  for (const button of buttons) {
    if (!button.enabled || !button.binding) continue;
    const key = hotkeyLabel(button.binding);
    if (!first.has(key) || first.get(key)!.id === 'garrison') first.set(key, button);
  }
  return buttons.map(button => {
    const winner = button.binding && first.get(hotkeyLabel(button.binding));
    if (!winner || winner === button) return button;
    return { ...button, binding: undefined, hotkey: undefined,
      ...(button.tooltip ? { tooltip: { ...button.tooltip, hotkey: undefined } } : {}) };
  });
}
