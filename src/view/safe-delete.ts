/**
 * AoE2:DE Safe Critical-Building Delete Guard (`town-center`, `castle`, `wonder`)
 * and informative Repair command/armed-mode helpers.
 */
import { isBuilding, isUnit } from '../sim/data';
import { playerAttributeFor, unitRulesFor } from '../sim/rules';
import type { BuildingKind, Entity, GameState, PlayerId } from '../sim/types';
import type { CommandHelp } from './command-help';
import type { CommandButton } from './hud';
import { displayName } from './names';

/** Second-press confirmation window (ms) for deleting a completed TC, Castle, or Wonder. */
export const SAFE_DELETE_WINDOW_MS = 2500;

export const CRITICAL_DELETE_BUILDINGS: ReadonlySet<BuildingKind> = new Set<BuildingKind>([
  'town-center',
  'castle',
  'wonder',
]);

export const REPAIR_ARMED_NOTICE =
  'Repair armed — click a damaged friendly building, siege weapon, or ship (Escape to cancel).';

/**
 * Only completed owned Town Centers, Castles, and Wonders trigger the critical
 * 2-press guard. Normal units, unfinished foundations (`buildProgress !== undefined`),
 * walls, houses, farms, and standard economy/military buildings delete on 1 press.
 */
export function isCriticalCompletedBuilding(
  entity: Pick<Entity, 'kind' | 'dead' | 'buildProgress'>,
): boolean {
  if (entity.dead || !isBuilding(entity.kind)) return false;
  if (entity.buildProgress !== undefined) return false;
  return CRITICAL_DELETE_BUILDINGS.has(entity.kind);
}

function criticalSelectionKey(owner: PlayerId, critical: readonly Pick<Entity, 'id'>[]): string {
  return `${owner}:${critical.map(e => e.id).sort((a, b) => a - b).join(',')}`;
}

export function formatSafeDeleteWarning(
  critical: readonly Pick<Entity, 'kind'>[],
  nameOf: (kind: string) => string = kind => displayName(kind),
): string {
  if (critical.length <= 1) {
    const label = critical[0] ? nameOf(critical[0].kind) : 'building';
    return `Press Delete again to confirm deleting ${label} (or Shift+Delete)`;
  }
  const kinds = [...new Set(critical.map(e => e.kind))];
  if (kinds.length === 1) {
    return `Press Delete again to confirm deleting ${critical.length} ${nameOf(kinds[0])}s (or Shift+Delete)`;
  }
  const labels = kinds.map(k => nameOf(k)).join(', ');
  return `Press Delete again to confirm deleting ${labels} (or Shift+Delete)`;
}

export type SafeDeleteDecision =
  | { action: 'noop'; entityIds: []; criticalIds: [] }
  | {
      action: 'arm';
      entityIds: number[];
      criticalIds: number[];
      warning: string;
      expiresAt: number;
    }
  | {
      action: 'execute';
      entityIds: number[];
      criticalIds: number[];
      reason: 'normal' | 'confirmed' | 'shift-bypass';
    };

/**
 * Deterministic 2.5s double-press confirmation controller for critical completed
 * buildings (`town-center`, `castle`, `wonder`) with `Shift+Delete` immediate bypass.
 */
export class SafeDeleteGuard {
  private pending?: { key: string; armedAt: number; expiresAt: number };

  reset(): void {
    this.pending = undefined;
  }

  isArmedFor(
    selection: readonly Pick<Entity, 'id' | 'kind' | 'owner' | 'dead' | 'buildProgress'>[],
    owner: PlayerId,
    nowMs: number,
  ): boolean {
    if (!this.pending) return false;
    if (nowMs < this.pending.armedAt || nowMs > this.pending.expiresAt) return false;
    const critical = selection.filter(e => !e.dead && e.owner === owner && isCriticalCompletedBuilding(e));
    if (!critical.length) return false;
    return criticalSelectionKey(owner, critical) === this.pending.key;
  }

  /**
   * Used while a confirmation modal is up: returns true and consumes the guard
   * if a second `Delete` keypress arrives within `SAFE_DELETE_WINDOW_MS`, or
   * re-arms the 2.5s window and returns false if the prior window expired.
   */
  confirmWithinWindow(nowMs: number): boolean {
    if (!this.pending) return false;
    if (nowMs >= this.pending.armedAt && nowMs <= this.pending.expiresAt) {
      this.pending = undefined;
      return true;
    }
    this.pending = {
      key: this.pending.key,
      armedAt: nowMs,
      expiresAt: nowMs + SAFE_DELETE_WINDOW_MS,
    };
    return false;
  }

  evaluate(
    selection: readonly Pick<Entity, 'id' | 'kind' | 'owner' | 'dead' | 'buildProgress'>[],
    owner: PlayerId,
    options: { shiftKey?: boolean; nowMs: number; nameOf?: (kind: string) => string },
  ): SafeDeleteDecision {
    const mine = selection.filter(e => !e.dead && e.owner === owner);
    if (!mine.length) {
      this.reset();
      return { action: 'noop', entityIds: [], criticalIds: [] };
    }
    const entityIds = mine.map(e => e.id);
    const critical = mine.filter(isCriticalCompletedBuilding);
    const criticalIds = critical.map(e => e.id);

    if (!critical.length) {
      this.reset();
      return { action: 'execute', entityIds, criticalIds: [], reason: 'normal' };
    }
    if (options.shiftKey) {
      this.reset();
      return { action: 'execute', entityIds, criticalIds, reason: 'shift-bypass' };
    }
    const key = criticalSelectionKey(owner, critical);
    if (this.pending && this.pending.key === key && options.nowMs >= this.pending.armedAt && options.nowMs <= this.pending.expiresAt) {
      this.reset();
      return { action: 'execute', entityIds, criticalIds, reason: 'confirmed' };
    }
    const expiresAt = options.nowMs + SAFE_DELETE_WINDOW_MS;
    this.pending = { key, armedAt: options.nowMs, expiresAt };
    return {
      action: 'arm',
      entityIds,
      criticalIds,
      warning: formatSafeDeleteWarning(critical, options.nameOf),
      expiresAt,
    };
  }
}

export function deleteCommandIcon(armed = false): string {
  const accent = armed ? '#ff7b6b' : '#d8c38a';
  const bg = armed ? '#421915' : '#2a2115';
  const svg = "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32' width='32' height='32'>"
    + `<rect x='2' y='2' width='28' height='28' rx='4' fill='${bg}' stroke='${accent}' stroke-width='2'/>`
    + `<path d='M10 10l12 12M22 10L10 22' stroke='${accent}' stroke-width='3.2' stroke-linecap='round'/>`
    + '</svg>';
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
}

export function repairCommandIcon(armed = false): string {
  const accent = armed ? '#ffd966' : '#d8c38a';
  const bg = armed ? '#3a2e14' : '#2a2115';
  const svg = "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32' width='32' height='32'>"
    + `<rect x='2' y='2' width='28' height='28' rx='4' fill='${bg}' stroke='${accent}' stroke-width='2'/>`
    + `<path d='M19 7l6 6-3 3-6-6zM17 11L8 20l4 4 9-9' fill='none' stroke='${accent}' stroke-width='2.4' stroke-linecap='round' stroke-linejoin='round'/>`
    + '</svg>';
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
}

export function buildDeleteCommandButton(
  selection: readonly Pick<Entity, 'id' | 'kind' | 'owner' | 'dead' | 'buildProgress'>[],
  owner: PlayerId,
  options: {
    armed?: boolean;
    slot?: number;
    icon?: string;
    nameOf?: (kind: string) => string;
  } = {},
): CommandButton | undefined {
  const mine = selection.filter(e => !e.dead && e.owner === owner);
  if (!mine.length) return undefined;
  const critical = mine.filter(isCriticalCompletedBuilding);
  const foundations = mine.filter(e => isBuilding(e.kind) && e.buildProgress !== undefined);
  const allFoundations = foundations.length === mine.length;
  const armed = Boolean(options.armed && critical.length > 0);
  const title = armed ? 'Confirm Delete' : allFoundations ? 'Cancel Construction' : 'Delete Selected';
  const warning = critical.length ? formatSafeDeleteWarning(critical, options.nameOf) : undefined;

  const body = allFoundations
    ? [
      mine.length === 1
        ? 'Cancel this unfinished building foundation and refund resources pro-rata for the remaining unbuilt work.'
        : 'Cancel the selected unfinished building foundations and refund resources pro-rata for the remaining unbuilt work.',
    ]
    : critical.length
      ? [
        foundations.length
          ? 'Destroy completed structures with no refund; unfinished foundations refund resources pro-rata for unbuilt work.'
          : 'Destroy the selected structure with no resource refund.',
        'Completed Town Centers, Castles, and Wonders require a second Delete press within 2.5s (or Shift+Delete to bypass).',
      ]
      : [
        foundations.length
          ? 'Destroy completed structures or units with no refund; unfinished foundations refund resources pro-rata for unbuilt work.'
          : 'Destroy the selected owned units or structures immediately with no resource refund.',
      ];

  const tooltip: CommandHelp = {
    title,
    ...(armed && warning
      ? { statusTone: 'active', statusLines: [warning] }
      : critical.length
        ? { statusTone: 'locked', statusLines: ['Protected structure — requires 2nd Delete press within 2.5s or Shift+Delete'] }
        : {}),
    body,
    hotkey: 'DELETE',
  };

  return {
    id: 'delete',
    slot: options.slot ?? 15,
    hotkey: 'delete',
    enabled: true,
    active: armed,
    ...(armed ? { guardBadge: 'CONFIRM' } : {}),
    label: title,
    help: body.join(' '),
    tooltip,
    icon: options.icon ?? deleteCommandIcon(armed),
  };
}

function formatRate(value: number): string {
  const rounded = Math.round(value * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

/**
 * Build informative Repair command button(s) derived from authoritative DAT
 * repair cost fractions (`buildingRepairCost`, `unitRepairCost`) and villager
 * repair rate (`hitPointsPerSecond`), plus clear armed-mode feedback.
 */
export function buildRepairCommandButtons(
  state: GameState,
  owner: PlayerId,
  selection: readonly Entity[],
  armed: boolean,
  options: {
    repairSlot?: number;
    cancelSlot?: number;
    repairIcon?: string;
    cancelIcon?: string;
    cancelLabel?: string;
  } = {},
): CommandButton[] {
  const villagers = selection.filter(e => !e.dead && e.owner === owner && isUnit(e.kind) && e.kind === 'villager');
  if (!villagers.length && !armed) return [];

  const buildingPct = Math.max(0, Math.round((playerAttributeFor(state, owner, 'buildingRepairCost') ?? 0.5) * 100));
  const unitPct = Math.max(0, Math.round((playerAttributeFor(state, owner, 'unitRepairCost') ?? 0.5) * 100));
  const ratePerVillager = unitRulesFor(state, owner, 'villager').repair?.hitPointsPerSecond ?? 12.5;
  const count = Math.max(1, villagers.length);
  const totalRate = ratePerVillager * count;

  const costLine = buildingPct === unitPct
    ? `Cost: Full repair from 0% to 100% HP costs ${buildingPct}% of original build cost, billed proportionally per HP restored.`
    : `Cost: Full repair costs ${buildingPct}% of building cost (${unitPct}% for siege and ships), billed proportionally per HP restored.`;

  const speedLine = count > 1
    ? `Multi-villager speed: ${count} villagers selected (~${formatRate(totalRate)} HP/s combined on buildings at ${formatRate(ratePerVillager)} HP/s each; extra repairers add speed without increasing total resource cost).`
    : `Speed: ${formatRate(ratePerVillager)} HP/s on buildings. Adding more villagers scales repair speed additively without increasing total resource cost.`;

  const tooltip: CommandHelp = {
    title: armed ? 'Repair (Armed)' : 'Repair',
    ...(armed
      ? {
        statusTone: 'active',
        statusLines: ['Armed — click a damaged friendly building, siege weapon, or ship (Escape or right-click to cancel)'],
      }
      : {}),
    body: [
      'Mend a damaged friendly or allied completed building, siege weapon, or ship.',
      costLine,
      speedLine,
    ],
  };

  const repairButton: CommandButton = {
    id: 'repair',
    label: armed ? 'Repair (armed)' : 'Repair',
    help: tooltip.body?.join(' '),
    tooltip,
    icon: options.repairIcon ?? repairCommandIcon(armed),
    slot: options.repairSlot ?? 3,
    enabled: true,
    active: armed,
    ...(armed ? { guardBadge: 'ARMED' } : {}),
  };

  if (!armed) return [repairButton];

  const cancelButton: CommandButton = {
    id: 'cancel',
    label: options.cancelLabel ?? 'Cancel repair',
    hotkey: 'escape',
    enabled: true,
    active: true,
    icon: options.cancelIcon,
    slot: options.cancelSlot ?? 15,
    tooltip: {
      title: options.cancelLabel ?? 'Cancel repair',
      body: ['Exit armed Repair mode without issuing an order.'],
      hotkey: 'ESCAPE',
    },
  };
  return [repairButton, cancelButton];
}
