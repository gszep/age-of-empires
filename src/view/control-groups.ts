/**
 * Presentation helpers for AoE2:DE-style selection ergonomics. 100%
 * presentation-only; zero simulation or replay impact.
 *
 * Control groups (`1`..`9`):
 * - `Ctrl+N` assigns the current living owned selection (dead/enemy pruned).
 * - `Shift+N` appends it (no duplicates; never mixes buildings with units).
 * - `N` recalls living members; a double-tap within `CONTROL_GROUP_DOUBLE_TAP_MS`
 *   also reports the group's centroid so the camera centres on it.
 * - Portrait badges show a unit's lowest group number (`groupOf`).
 *
 * Plus idle villager / idle military / Town Center cycling (`.`, `,`, `H` and
 * their Shift "select all" variants).
 */
import { isAnimal, isBuilding, isUnit } from '../sim/data';
import type { Entity, EntityKind, PlayerId, Point } from '../sim/types';

export type ControlGroupNumber = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9;

export const CONTROL_GROUP_DOUBLE_TAP_MS = 400;

/** The fields control groups read; a full `Entity` satisfies it. */
export interface ControlGroupEntity {
  id: number;
  owner: number;
  dead?: boolean;
  kind: EntityKind;
  position: { x: number; y: number };
}

export interface ControlGroupRecall {
  ids: number[];
  /** True on a double-tap within the window: centre the camera on `centroid`. */
  center: boolean;
  centroid?: Point;
}

export interface CycleResult {
  ids: number[];
  focus: Entity;
}

/**
 * Parse a control-group slot (1..9). `code` is preferred so Shift+1..9
 * (`!`, `@`, ...) still resolves to its slot; Alt combinations are ignored.
 */
export function controlGroupDigit(
  event: { key: string; code?: string; altKey?: boolean },
): ControlGroupNumber | undefined {
  if (event.altKey) return undefined;
  const match = /^Digit([1-9])$/.exec(event.code ?? '');
  if (match) return Number(match[1]) as ControlGroupNumber;
  if (/^[1-9]$/.test(event.key)) return Number(event.key) as ControlGroupNumber;
  return undefined;
}

function livingOwnedById<T extends ControlGroupEntity>(
  ids: readonly number[], entities: readonly T[], owner: number,
): T[] {
  const byId = new Map<number, T>();
  for (const entity of entities) {
    if (!entity.dead && entity.owner === owner) byId.set(entity.id, entity);
  }
  const seen = new Set<number>();
  const result: T[] = [];
  for (const id of ids) {
    if (seen.has(id)) continue;
    const entity = byId.get(id);
    if (!entity) continue;
    seen.add(id);
    result.push(entity);
  }
  return result;
}

export class ControlGroups {
  private readonly groups = new Map<ControlGroupNumber, number[]>();
  private lastTap: { group: ControlGroupNumber; atMs: number } | undefined;

  /** Clear all groups and double-tap tracking (match reset or replay start). */
  clear(): void {
    this.groups.clear();
    this.lastTap = undefined;
  }

  /** `Ctrl+N`: assign the living owned part of `selectedIds`. */
  assign(
    group: ControlGroupNumber, selectedIds: readonly number[], entities: readonly ControlGroupEntity[], owner: number,
  ): number[] {
    const ids = livingOwnedById(selectedIds, entities, owner).map(e => e.id);
    if (ids.length) this.groups.set(group, ids);
    else this.groups.delete(group);
    this.lastTap = undefined;
    return ids;
  }

  /**
   * `Shift+N`: append without duplicates. The existing group's category wins
   * (buildings never mix with units); an empty group prefers units.
   */
  append(
    group: ControlGroupNumber, selectedIds: readonly number[], entities: readonly ControlGroupEntity[], owner: number,
  ): number[] {
    const existing = livingOwnedById(this.groups.get(group) ?? [], entities, owner);
    const incoming = livingOwnedById(selectedIds, entities, owner);
    if (!existing.length && !incoming.length) {
      this.groups.delete(group);
      return [];
    }
    const wantBuilding = existing.length
      ? isBuilding(existing[0].kind)
      : incoming.every(e => isBuilding(e.kind));
    const merged = existing.map(e => e.id);
    const seen = new Set(merged);
    for (const entity of incoming) {
      if (isBuilding(entity.kind) !== wantBuilding || seen.has(entity.id)) continue;
      seen.add(entity.id);
      merged.push(entity.id);
    }
    if (merged.length) this.groups.set(group, merged);
    else this.groups.delete(group);
    this.lastTap = undefined;
    return merged;
  }

  /**
   * `N`: recall living members. A second tap of the same group within the
   * window sets `center` with the living centroid (positions via `positionOf`,
   * for example the rendered position).
   */
  recall<T extends ControlGroupEntity>(
    group: ControlGroupNumber,
    entities: readonly T[],
    owner: number,
    nowMs: number,
    positionOf: (entity: T) => Point = e => e.position,
  ): ControlGroupRecall {
    const living = livingOwnedById(this.groups.get(group) ?? [], entities, owner);
    if (!living.length) {
      this.groups.delete(group);
      this.lastTap = undefined;
      return { ids: [], center: false };
    }
    const ids = living.map(e => e.id);
    this.groups.set(group, ids);
    const center = this.lastTap !== undefined && this.lastTap.group === group
      && nowMs >= this.lastTap.atMs && nowMs - this.lastTap.atMs <= CONTROL_GROUP_DOUBLE_TAP_MS;
    this.lastTap = center ? undefined : { group, atMs: nowMs };
    let sumX = 0, sumY = 0;
    for (const entity of living) {
      const at = positionOf(entity);
      sumX += at.x;
      sumY += at.y;
    }
    return { ids, center, centroid: { x: sumX / living.length, y: sumY / living.length } };
  }

  /** Drop dead or unowned members from every group. */
  prune(entities: readonly ControlGroupEntity[], owner: number): void {
    for (const [group, ids] of [...this.groups]) {
      const living = livingOwnedById(ids, entities, owner).map(e => e.id);
      if (living.length) this.groups.set(group, living);
      else this.groups.delete(group);
    }
  }

  /** The lowest group (1..9) containing `entityId`, for portrait badges. */
  groupOf(entityId: number): ControlGroupNumber | undefined {
    for (let n = 1 as ControlGroupNumber; n <= 9; n = (n + 1) as ControlGroupNumber) {
      if (this.groups.get(n)?.includes(entityId)) return n;
    }
    return undefined;
  }

  membersOf(group: ControlGroupNumber): readonly number[] {
    return this.groups.get(group) ?? [];
  }
}

/** Attach a control-group number badge to a portrait; DOM built with `textContent` only. */
export function attachControlGroupBadge(container: Element | null, group: number | undefined): HTMLElement | undefined {
  if (!container || group === undefined || group < 1 || group > 9) return undefined;
  const badge = document.createElement('span');
  badge.className = 'control-group-badge';
  badge.textContent = String(group);
  badge.setAttribute('aria-label', `Control group ${group}`);
  container.appendChild(badge);
  return badge;
}

export function isIdleVillager(entity: Entity, owner: PlayerId): boolean {
  return entity.owner === owner && !entity.dead && entity.kind === 'villager' && entity.order.kind === 'idle';
}

const NON_MILITARY_UNITS = new Set(['villager', 'trade-cart', 'trade-cog', 'fishing-ship', 'king']);

export function isIdleMilitary(entity: Entity, owner: PlayerId): boolean {
  return entity.owner === owner
    && !entity.dead
    && isUnit(entity.kind)
    && !isAnimal(entity.kind)
    && !NON_MILITARY_UNITS.has(entity.kind)
    && entity.order.kind === 'idle';
}

/** Cycle through `candidates` one at a time, or take all when `selectAll` is true. */
export function cycleEntities(
  candidates: readonly Entity[],
  selectedIds: readonly number[],
  selectAll = false,
): CycleResult | undefined {
  if (!candidates.length) return undefined;
  if (selectAll) return { ids: candidates.map(e => e.id), focus: candidates[0] };
  const current = candidates.findIndex(e => selectedIds.includes(e.id));
  const next = candidates[(current + 1) % candidates.length];
  return { ids: [next.id], focus: next };
}

/** Cycle owned Town Centers (completed preferred, falling back to any alive TC). */
export function cycleTownCenters(
  entities: readonly Entity[],
  owner: PlayerId,
  selectedIds: readonly number[],
  selectAll = false,
): CycleResult | undefined {
  const alive = entities.filter(e => e.owner === owner && e.kind === 'town-center' && !e.dead);
  const completed = alive.filter(e => e.buildProgress === undefined);
  return cycleEntities(completed.length ? completed : alive, selectedIds, selectAll);
}
