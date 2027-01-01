/**
 * AoE2:DE deterministic building-type cycling & idle military classifier /
 * cycling helpers.
 *
 * Pure presentation helpers with zero simulation or replay state mutations.
 */
import { rulesForPlayer } from '../sim/civilizations';
import { isAnimal, isBuilding, isUnit, type UnitRules } from '../sim/data';
import type {
  BuildingKind,
  DeepReadonly,
  Entity,
  PlayerId,
  Point,
  ReadonlyGameState,
  UnitKind,
} from '../sim/types';
import type { HotkeyProfile, ImportedHotkey } from './assets';
import { matchesHotkey } from './hotkeys';

export const MAX_IDLE_MILITARY_SELECTION = 60;

export interface BuildingCycleTarget {
  id: number;
  position: Point;
  entity: DeepReadonly<Entity>;
}

export interface IdleMilitaryCycleTarget {
  ids: number[];
  id: number;
  position: Point;
  entity: DeepReadonly<Entity>;
}

/**
 * Return all living, completed, owned buildings of `kind`, sorted
 * deterministically by ascending entity ID.
 */
export function listOwnedCompletedBuildings(
  state: Pick<ReadonlyGameState, 'entities'>,
  owner: PlayerId,
  kind: BuildingKind,
): DeepReadonly<Entity>[] {
  return state.entities
    .filter(
      e => !e.dead
        && e.owner === owner
        && e.kind === kind
        && e.buildProgress === undefined,
    )
    .slice()
    .sort((a, b) => a.id - b.id);
}

/**
 * Deterministically cycle to the next living, completed, owned building of
 * `kind` in ascending ID order, wrapping cleanly around the end and skipping
 * destroyed buildings, enemy buildings, and unbuilt foundations.
 */
export function cycleOwnedBuilding(
  state: Pick<ReadonlyGameState, 'entities'>,
  owner: PlayerId,
  kind: BuildingKind,
  currentSelectedIds: readonly number[],
  positionOf: (entity: DeepReadonly<Entity>) => Point = e => e.position,
): BuildingCycleTarget | undefined {
  const buildings = listOwnedCompletedBuildings(state, owner, kind);
  if (!buildings.length) return undefined;

  const selected = new Set<number>(currentSelectedIds);
  let lastSelectedIndex = -1;
  for (let i = 0; i < buildings.length; i++) {
    if (selected.has(buildings[i].id)) {
      lastSelectedIndex = i;
    }
  }

  const chosen = buildings[(lastSelectedIndex + 1) % buildings.length];
  const pos = positionOf(chosen);
  return {
    id: chosen.id,
    position: { x: pos.x, y: pos.y },
    entity: chosen,
  };
}

function collectGarrisonedIds(
  entities: readonly DeepReadonly<Pick<Entity, 'garrison'>>[],
): Set<number> {
  const ids = new Set<number>();
  for (const entity of entities) {
    if (!entity.garrison) continue;
    for (const passenger of entity.garrison) {
      ids.add(passenger.id);
    }
  }
  return ids;
}

const NON_COMBAT_UNIT_KINDS = new Set<string>([
  'villager',
  'trade-cart',
  'trade-cog',
  'fishing-ship',
  'transport-ship',
  'king',
  'dat-unit-83',
  'dat-unit-293',
]);

function hasCombatOrSupportCapability(unitRules: DeepReadonly<UnitRules> | undefined): boolean {
  if (!unitRules) return false;
  if (unitRules.attacks.some(a => a.amount > 0)) return true;
  if (unitRules.unpacked?.attacks.some(a => a.amount > 0)) return true;
  if (unitRules.convert || unitRules.heal) return true;
  return false;
}

/**
 * Authoritative idle-military predicate shared by `,` (cycle single idle
 * military unit) and `Shift+,` (select all idle military units):
 * - Must be a living, non-garrisoned mobile unit owned by `owner` with
 *   `order.kind === 'idle'` (and not mid-pack/unpack).
 * - Excludes buildings, resources, relics, villagers (including female/task
 *   variants and DAT class-4 workers), trade carts/cogs, fishing ships,
 *   transport ships, kings, animals, and monks carrying relics.
 */
export function isIdleMilitaryUnit(
  state: Pick<ReadonlyGameState, 'rules' | 'players'>,
  owner: PlayerId,
  entity: DeepReadonly<Entity>,
  garrisonedIds?: ReadonlySet<number>,
): boolean {
  if (entity.dead || entity.owner !== owner) return false;
  if (garrisonedIds?.has(entity.id)) return false;
  if (entity.order.kind !== 'idle' || (entity.packingTicks ?? 0) > 0) return false;

  const kind: string = entity.kind;
  if (kind === 'resource' || kind === 'relic' || isBuilding(entity.kind)) return false;
  if (!isUnit(entity.kind) || NON_COMBAT_UNIT_KINDS.has(kind) || kind.startsWith('villager-')) {
    return false;
  }
  if ((entity.relics?.length ?? 0) > 0) return false;

  const ownerRules = rulesForPlayer(state as ReadonlyGameState, owner);
  if (isAnimal(entity.kind, ownerRules)) return false;

  const unitRules = entity.convertedRules ?? ownerRules.units[entity.kind as UnitKind];
  if (!unitRules) return false;
  if (
    unitRules.datClass === 4
    || Boolean(unitRules.gather)
    || (unitRules.foodAmount ?? 0) > 0
    || (unitRules.tradeRatePerSecond ?? 0) > 0
  ) {
    return false;
  }
  if ((unitRules.transportCapacity ?? 0) > 0 && !unitRules.attacks.some(a => a.amount > 0)) {
    return false;
  }
  return hasCombatOrSupportCapability(unitRules);
}

/**
 * List all living, non-garrisoned idle military units owned by `owner` in
 * deterministic ascending entity-ID order.
 */
export function listIdleMilitary(
  state: Pick<ReadonlyGameState, 'entities' | 'rules' | 'players'>,
  owner: PlayerId,
): DeepReadonly<Entity>[] {
  const garrisoned = collectGarrisonedIds(state.entities);
  return state.entities
    .filter(entity => isIdleMilitaryUnit(state, owner, entity, garrisoned))
    .slice()
    .sort((a, b) => a.id - b.id);
}

export interface CycleIdleMilitaryOptions {
  selectAll?: boolean;
  maxSelection?: number;
  positionOf?: (entity: DeepReadonly<Entity>) => Point;
}

/**
 * Cycle to the next idle military unit in ascending ID order (`,`), or select
 * all idle military units up to `maxSelection` (`Shift+,`), using the exact
 * same `listIdleMilitary` classifier so both actions agree 100%.
 */
export function cycleIdleMilitary(
  state: Pick<ReadonlyGameState, 'entities' | 'rules' | 'players'>,
  owner: PlayerId,
  currentSelectedIds: readonly number[],
  options: CycleIdleMilitaryOptions = {},
): IdleMilitaryCycleTarget | undefined {
  const idle = listIdleMilitary(state, owner);
  if (!idle.length) return undefined;

  const posOf = options.positionOf ?? (e => e.position);
  if (options.selectAll) {
    const cap = Math.max(1, Math.floor(options.maxSelection ?? MAX_IDLE_MILITARY_SELECTION));
    const batch = idle.slice(0, cap);
    const focus = batch[0];
    const pos = posOf(focus);
    return {
      ids: batch.map(e => e.id),
      id: focus.id,
      position: { x: pos.x, y: pos.y },
      entity: focus,
    };
  }

  const selected = new Set<number>(currentSelectedIds);
  let lastSelectedIndex = -1;
  for (let i = 0; i < idle.length; i++) {
    if (selected.has(idle[i].id)) {
      lastSelectedIndex = i;
    }
  }

  const chosen = idle[(lastSelectedIndex + 1) % idle.length];
  const pos = posOf(chosen);
  return {
    ids: [chosen.id],
    id: chosen.id,
    position: { x: pos.x, y: pos.y },
    entity: chosen,
  };
}

function resolveNamedBinding(
  profile: HotkeyProfile | undefined,
  names: readonly string[],
  fallback: ImportedHotkey,
): ImportedHotkey | undefined {
  if (profile) {
    for (const name of names) {
      if (Object.hasOwn(profile.names, name)) {
        return profile.names[name] ?? undefined;
      }
    }
  }
  return fallback;
}

/**
 * Match AoE2:DE idle-military hotkeys:
 * - `SELECT_ALL_IDLE_MILITARY` (`Shift+,` / `<` default) -> `{ selectAll: true }`
 * - `NEXT_IDLE_MILITARY_UNIT` (`,` default, `'B'` in Left-Handed) -> `{ selectAll: false }`
 */
export function matchIdleMilitaryHotkey(
  event: Pick<KeyboardEvent, 'key' | 'code' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey'>,
  profile?: HotkeyProfile,
): { selectAll: boolean } | undefined {
  const selectAllBinding = resolveNamedBinding(
    profile,
    ['SELECT_ALL_IDLE_MILITARY'],
    { key: 'OEM_COMMA', shift: true },
  );
  if (selectAllBinding) {
    if (matchesHotkey(event, selectAllBinding)) {
      return { selectAll: true };
    }
    // On US/ISO keyboards, Shift + Comma produces event.key === '<' with code === 'Comma'.
    if (
      selectAllBinding.key === 'OEM_COMMA'
      && selectAllBinding.shift
      && !selectAllBinding.control
      && !selectAllBinding.alt
      && event.shiftKey
      && !event.ctrlKey
      && !event.metaKey
      && !event.altKey
      && (event.code === 'Comma' || event.key === '<' || event.key === ',')
    ) {
      return { selectAll: true };
    }
  }

  const nextBinding = resolveNamedBinding(
    profile,
    ['NEXT_IDLE_MILITARY_UNIT', 'NEXT_IDLE_MILITARY'],
    { key: 'OEM_COMMA' },
  );
  if (matchesHotkey(event, nextBinding)) {
    return { selectAll: false };
  }
  return undefined;
}

/**
 * Match AoE2:DE `GOTO_TOWN_CENTER` (`H` in Definitive/Classic/HD, `G` in
 * Left-Handed), respecting explicit `null` unbound entries in custom profiles.
 */
export function matchGotoTownCenterHotkey(
  event: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey'>,
  profile?: HotkeyProfile,
): boolean {
  const binding = resolveNamedBinding(profile, ['GOTO_TOWN_CENTER'], { key: 'H' });
  return matchesHotkey(event, binding);
}
