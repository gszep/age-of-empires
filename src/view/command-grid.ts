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
import { GATE_LOCK_COPY, type GateLockCopy } from './command-help';
import { isGateKind } from '../sim/buildings';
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
  tooltip?: { title: string; body?: string[] };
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
    const label = options.autoScoutLabel ?? 'Auto Scout';
    const help = options.autoScoutHelp ?? 'Automatically explore the map. Stop or any manual order takes over immediately.';
    return {
      id: 'auto-scout',
      label,
      help,
      tooltip: { title: label, body: [help] },
      slot: options.slot,
      enabled: true,
      icon: options.autoScoutIcon,
    };
  }
  return {
    id: 'stop',
    label: 'Stop',
    help: 'Halt the selected units and clear their current orders.',
    tooltip: { title: 'Stop', body: ['Halt the selected units and clear their current orders.'] },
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

/** What the gate toggle reads from one selected entity: ownership, completion
 * and lock. */
export interface GateLockEntity {
  kind: string;
  owner: number;
  /** 0..1 while rising; undefined once complete. */
  buildProgress?: number;
  gateLocked?: boolean;
}

/** Which way the gate's Lock/Unlock toggle would act, with its own copy. */
export interface GateLockToggle {
  /** The state a click enters, which the `lock-gate` command emits as `locked`. */
  locked: boolean;
  label: string;
  help?: string;
}

/**
 * The gate's Lock/Unlock toggle from the current selection (the reference's
 * own `LOCK_UNLOCK_GATE` pair, actions 157/158): every selected owned
 * completed gate takes the order -- an ally's or an enemy's gate, or one
 * still rising, never does -- and the label names the state a click enters,
 * 'Lock Gate' while any of them still opens for friends, 'Unlock Gate' once
 * every one is locked shut, the same every/all reading the town bell uses.
 * Nothing without a gate, so other selections are untouched.
 */
export function gateLockToggle(
  selection: readonly GateLockEntity[],
  player: number,
  copy: GateLockCopy = {},
): GateLockToggle | undefined {
  const gates = selection.filter(entity => entity.owner === player
    && entity.buildProgress === undefined && isGateKind(entity.kind));
  if (!gates.length) return undefined;
  const text = {
    lockLabel: copy.lockLabel ?? GATE_LOCK_COPY.lockLabel,
    unlockLabel: copy.unlockLabel ?? GATE_LOCK_COPY.unlockLabel,
    lockHelp: copy.lockHelp ?? GATE_LOCK_COPY.lockHelp,
    unlockHelp: copy.unlockHelp ?? GATE_LOCK_COPY.unlockHelp,
  };
  const locked = !gates.every(gate => gate.gateLocked === true);
  return {
    locked,
    label: locked ? text.lockLabel : text.unlockLabel,
    help: locked ? text.lockHelp : text.unlockHelp,
  };
}

/** Distinct inline padlock art for the gate's Lock/Unlock toggle: no guessed
 * owned asset and no borrowed action icon, the same rule the Garrison action
 * keeps. A seated shackle for the locking click, a lifted one for unlocking. */
export function gateLockIcon(locked: boolean): string {
  const shackle = locked ? 'M11.5 14v-4a4.5 4.5 0 0 1 9 0V14' : 'M11.5 14v-4a4.5 4.5 0 0 1 9 0v1';
  const svg = "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32' width='32' height='32'>"
    + "<rect x='2' y='2' width='28' height='28' rx='4' fill='#57462a' stroke='#d8c38a' stroke-width='2'/>"
    + `<path d='${shackle}' fill='none' stroke='#f3ead2' stroke-width='3' stroke-linecap='round'/>`
    + "<rect x='9' y='14' width='14' height='11' rx='2' fill='#f3ead2'/>"
    + "<circle cx='16' cy='19.5' r='1.7' fill='#57462a'/></svg>";
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
}

/** The command-card button for one `gateLockToggle`. Cell 1 is where the
 * reference's definitive profile binds the pair, so the fallback letter
 * (`gridKey`) and the profile agree. */
export function gateLockButton(
  toggle: GateLockToggle,
  options: { slot: number; icon?: string } = { slot: 1 },
) {
  return {
    id: 'lock-gate' as const,
    label: toggle.label,
    help: toggle.help,
    slot: options.slot,
    enabled: true as const,
    icon: options.icon ?? gateLockIcon(toggle.locked),
  };
}

/** The HUD's armed ram-boarding action for selected foot units. Cell 4 stays
 * clear of the villager build cells (1-3), Stop (10) and Cancel (15). */
export function ramGarrisonButton(canBoard: boolean, options: { icon?: string } = {}) {
  if (!canBoard) return undefined;
  const help = 'Click a friendly ram to shelter the selected infantry, foot archers, foot gunners or villagers (or Alt+right-click ram).';
  return {
    id: 'garrison',
    label: 'Garrison',
    help,
    tooltip: { title: 'Garrison', body: [help] },
    slot: 4,
    enabled: true,
    icon: options.icon ?? garrisonIcon,
  };
}

/** Distinct inline crossed-swords + forward-arrow art for Attack-Move. */
export function attackMoveIcon(): string {
  const svg = "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32' width='32' height='32'>"
    + "<rect x='2' y='2' width='28' height='28' rx='4' fill='#5c241d' stroke='#e68a73' stroke-width='2'/>"
    + "<path d='M8 24L22 10M15 9h8v8M9 11l6 6' fill='none' stroke='#ffdfd6' stroke-width='2.6' stroke-linecap='round' stroke-linejoin='round'/></svg>";
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
}
const defaultAttackMoveIcon = attackMoveIcon();

/** Distinct inline looping-arrows art for Patrol. */
export function patrolIcon(): string {
  const svg = "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32' width='32' height='32'>"
    + "<rect x='2' y='2' width='28' height='28' rx='4' fill='#57301e' stroke='#e8a574' stroke-width='2'/>"
    + "<path d='M7 12h15l-4-4M25 20H10l4 4' fill='none' stroke='#ffe6d1' stroke-width='2.6' stroke-linecap='round' stroke-linejoin='round'/></svg>";
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
}
const defaultPatrolIcon = patrolIcon();

/** AoE2:DE Attack-Move command button (slot 6 -> `A` on the default grid). */
export function attackMoveButton(canAct: boolean, options: { icon?: string } = {}) {
  if (!canAct) return undefined;
  return {
    id: 'attack-move',
    label: 'Attack Move',
    help: 'Advance toward the target ground and automatically engage enemies along the way. Hold Shift to queue waypoints.',
    slot: 6,
    hotkey: 'a',
    enabled: true,
    icon: options.icon ?? defaultAttackMoveIcon,
  };
}

/** AoE2:DE Patrol command button (slot 1 -> `Q` on the default grid). */
export function patrolButton(canAct: boolean, options: { icon?: string } = {}) {
  if (!canAct) return undefined;
  return {
    id: 'patrol',
    label: 'Patrol',
    help: 'Patrol between the current position and target ground, engaging enemies along the route. Hold Shift to queue extra waypoints.',
    slot: 1,
    hotkey: 'q',
    enabled: true,
    icon: options.icon ?? defaultPatrolIcon,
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

/** Native AoE2DE Mill/Settlement farm reseed slots & action IDs (#345):
 * action 173 (`MILL_ADD_FARM`, Definitive `R` = slot 4, Classic `F`) sits
 * directly beside action 184 (`MILL_AUTO_QUEUE_SEEDS`, Definitive `T` = slot 5). */
export const MILL_ADD_FARM_SLOT = 4;
export const MILL_AUTO_RESEED_SLOT = 5;
export const MILL_ADD_FARM_ACTION = 173;
export const MILL_AUTO_RESEED_ACTION = 184;

/** Open-content plowed-plot fallback icon when imported `035_farm.png` is absent. */
export function farmReseedIcon(): string {
  const svg = "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32' width='32' height='32'>"
    + "<rect x='2' y='2' width='28' height='28' rx='4' fill='#5a4528' stroke='#d8c38a' stroke-width='2'/>"
    + "<path d='M7 22l9-5 9 5-9 5z' fill='#8b6938' stroke='#e7d39b' stroke-width='1.5'/>"
    + "<path d='M16 7v9M13 10l3-3 3 3' fill='none' stroke='#a8d86b' stroke-width='2.2' stroke-linecap='round' stroke-linejoin='round'/></svg>";
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
}
const defaultFarmIcon = farmReseedIcon();

export interface FarmReseedButtonsOptions<TCost> {
  autoReseed: boolean;
  queued: number;
  queueLimit: number;
  costText: string;
  costs?: TCost[];
  addIcon?: string;
  toggleIcon?: string;
}

export interface FarmReseedButton<TCost> {
  id: 'reseed-farm' | 'reseed';
  label: string;
  slot: number;
  count?: number;
  icon?: string;
  enabled: true;
  active?: boolean;
  tooltip: {
    title: string;
    costs?: TCost[];
    statusTone?: 'locked' | 'queued';
    statusLines?: string[];
    body: string[];
  };
}

/** Build the sibling Mill / Inca Settlement farm-queue (`+1` / Shift `+5`) and
 * auto-reseed toggle command buttons (#345). */
export function farmReseedButtons<TCost>(options: FarmReseedButtonsOptions<TCost>): [FarmReseedButton<TCost>, FarmReseedButton<TCost>] {
  const { autoReseed, queued, queueLimit, costText, costs } = options;
  const full = queued >= queueLimit;
  const addTitle = 'Reseed Farm';
  const toggleTitle = `Auto-reseed farms: ${autoReseed ? 'on' : 'off'}`;
  const statusLines = full
    ? ['The reseed Farm queue is full.']
    : queued > 0
      ? [`Queued farms: ${queued}/${queueLimit}`]
      : undefined;
  return [
    {
      id: 'reseed-farm',
      label: `${addTitle} (${costText})${queued > 0 ? ` [${queued}]` : ''}`,
      slot: MILL_ADD_FARM_SLOT,
      count: queued > 0 ? queued : undefined,
      icon: options.addIcon ?? defaultFarmIcon,
      enabled: true,
      tooltip: {
        title: addTitle,
        costs,
        ...(statusLines ? { statusTone: (full ? 'locked' : 'queued') as 'locked' | 'queued', statusLines } : {}),
        body: ['Click to add a Farm to the queue (Shift-click adds 5; right-click refunds) so that it is automatically replanted after it expires.'],
      },
    },
    {
      id: 'reseed',
      label: `${toggleTitle} (${costText} each)`,
      slot: MILL_AUTO_RESEED_SLOT,
      icon: options.toggleIcon,
      enabled: true,
      active: autoReseed,
      tooltip: {
        title: toggleTitle,
        costs,
        body: ['Click to toggle automatic Farm replanting.'],
      },
    },
  ];
}
