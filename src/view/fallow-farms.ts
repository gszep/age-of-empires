/**
 * View-only tracking of spent (fallow) farm plots (#393).
 *
 * A harvested farm legitimately dies in `src/sim/game.ts` (`dead = true`,
 * `amount = 0`, `hp > 0`) and expires out of `state.entities` after the
 * fallback corpse window so simulation state, replays, saves and observations
 * remain unchanged. In AoE2DE the dead farm (`FARM_D`, DAT unit 357) stays
 * visible on the ground for 180 seconds unless another building replaces it.
 *
 * Keeping the fallow ground plots purely in the presentation layer preserves
 * all authoritative simulation checksums, non-selectability, non-harvestability
 * and passability while respecting per-player visibility and fog of war.
 */
import { isBuilding, TICK_SECONDS } from '../sim/data';
import { sameSide, visibilityFor } from '../sim/army-teams';
import { rulesForPlayer } from '../sim/civilizations';
import { corpseAgeSeconds } from '../sim/game';
import { scannerSpatialIndex } from './cues';
import type { DeepReadonly, Entity, PlayerId, ReadonlyGameState } from '../sim/types';

/** DAT unit 357 (`FARM_D`) type-12 lifetime storage: 180 game seconds. */
export const FALLOW_FARM_SECONDS = 180;

export interface FallowFarmPlot {
  id: number;
  owner: Entity['owner'];
  x: number;
  y: number;
  radius: number;
  depletedAt: number;
}

interface TrackedPlot extends FallowFarmPlot {
  /** Recorded solely because `reveal` was active; hidden again once fog returns. */
  revealOnly?: boolean;
}

interface FootprintBox {
  x: number;
  y: number;
  rx: number;
  ry: number;
}

/**
 * Whether a farm entity died by harvest exhaustion rather than combat damage or
 * the Delete key. `updateGatherer` kills a completed farm at `amount <= 0`
 * without zeroing `hp`, whereas combat damage and Delete always bring `hp` to
 * `<= 0`, and unfinished foundations still carry `buildProgress`.
 */
export function isDepletedFarm(entity: DeepReadonly<Entity>): boolean {
  return entity.kind === 'farm'
    && !!entity.dead
    && entity.hp > 0
    && entity.buildProgress === undefined
    && entity.amount !== undefined
    && entity.amount <= 0;
}

/** Synthetic depleted-farm entity passed to `createEntityView` / `updateEntityView`. */
export function fallowFarmEntity(plot: FallowFarmPlot): Entity {
  return {
    id: plot.id,
    kind: 'farm',
    owner: plot.owner,
    position: { x: plot.x, y: plot.y },
    hp: 1,
    maxHp: 1,
    radius: plot.radius,
    activity: 'dying',
    order: { kind: 'idle' },
    resourceKind: 'food',
    amount: 0,
    dead: true,
  };
}

/** Half-open footprint overlap matching `placementLegal` with epsilon margin so
 * adjacent 3×3 farms never clear a neighbouring fallow plot. */
function boxesOverlap(a: FootprintBox, b: FootprintBox): boolean {
  return Math.abs(a.x - b.x) < a.rx + b.rx - 1e-6
    && Math.abs(a.y - b.y) < a.ry + b.ry - 1e-6;
}

export class FallowFarmTracker {
  private readonly plots = new Map<number, TrackedPlot>();
  /** Depleted farm ids still present in `state.entities` that were already
   * superseded by a visible replacement building (e.g. auto-reseed or rebuild). */
  private readonly superseded = new Set<number>();

  reset(): void {
    this.plots.clear();
    this.superseded.clear();
  }

  /**
   * Reconcile tracked fallow plots against the current game state and player
   * vision, returning the plots that should be rendered this frame.
   */
  sync(
    state: ReadonlyGameState,
    player: PlayerId,
    reveal = false,
    timeSeconds = state.tick * TICK_SECONDS,
  ): readonly FallowFarmPlot[] {
    const visibility = visibilityFor(state, player);
    const inBounds = (tx: number, ty: number) => tx >= 0 && ty >= 0 && tx < state.width && ty < state.height;
    const tileVisible = (x: number, y: number): boolean => {
      const tx = Math.floor(x), ty = Math.floor(y);
      return inBounds(tx, ty) && visibility.visible[ty * state.width + tx] === 1;
    };
    const tileExplored = (x: number, y: number): boolean => {
      const tx = Math.floor(x), ty = Math.floor(y);
      return inBounds(tx, ty) && visibility.explored[ty * state.width + tx] === 1;
    };
    const seesNaturally = (entity: DeepReadonly<Entity>): boolean =>
      sameSide(state, player, entity.owner) || tileVisible(entity.position.x, entity.position.y);
    const entityVisible = (entity: DeepReadonly<Entity>): boolean => reveal || seesNaturally(entity);

    // Gather living buildings known to this viewer so replacements (auto-reseed
    // or manual rebuilds) immediately clear overlapping fallow plots without
    // leaking unseen enemy construction through fog of war.
    // #438: farms and buildings are never Gaia resource nodes, so the cached
    // spatial index's non-resource list carries both passes below without
    // walking the ~22,000 trees of a large board.
    const nonRes = scannerSpatialIndex(state).nonResRefs;
    const livingBuildings: FootprintBox[] = [];
    const currentDepletedIds = new Set<number>();
    for (const entity of nonRes) {
      if (isDepletedFarm(entity)) {
        currentDepletedIds.add(entity.id);
        continue;
      }
      if (entity.dead || !isBuilding(entity.kind) || !entityVisible(entity)) continue;
      livingBuildings.push({
        x: entity.position.x,
        y: entity.position.y,
        rx: entity.footprint?.x ?? entity.radius,
        ry: entity.footprint?.y ?? entity.radius,
      });
    }

    // Prune superseded ids once the dead farm entity has expired from state.
    for (const id of this.superseded) {
      if (!currentDepletedIds.has(id)) this.superseded.delete(id);
    }

    // Remembered living buildings in explored fog must never be overlapped by a
    // fallow plot underneath them.
    const rememberedBuildings: FootprintBox[] = [];
    if (!reveal) {
      for (const memory of Object.values(visibility.memory)) {
        if (!isBuilding(memory.kind) || tileVisible(memory.x, memory.y)) continue;
        const radius = rulesForPlayer(state, memory.owner).buildings[memory.kind].radius;
        rememberedBuildings.push({ x: memory.x, y: memory.y, rx: radius, ry: radius });
      }
    }

    const overlapsAny = (box: FootprintBox, list: readonly FootprintBox[]): boolean =>
      list.some(other => boxesOverlap(box, other));

    // Expire old plots and clear any overlapped by a visible living building.
    for (const [id, plot] of this.plots) {
      if (timeSeconds < plot.depletedAt || timeSeconds - plot.depletedAt >= FALLOW_FARM_SECONDS) {
        this.plots.delete(id);
        continue;
      }
      if (plot.revealOnly && !reveal) {
        if (sameSide(state, player, plot.owner) || tileVisible(plot.x, plot.y)) {
          plot.revealOnly = false;
        } else {
          this.plots.delete(id);
          continue;
        }
      }
      const box: FootprintBox = { x: plot.x, y: plot.y, rx: plot.radius, ry: plot.radius };
      if (overlapsAny(box, livingBuildings)) {
        this.plots.delete(id);
        if (currentDepletedIds.has(id)) this.superseded.add(id);
      }
    }

    // Record newly observed depleted farms.
    for (const entity of nonRes) {
      if (!isDepletedFarm(entity) || !entityVisible(entity) || this.superseded.has(entity.id)) continue;
      const box: FootprintBox = {
        x: entity.position.x,
        y: entity.position.y,
        rx: entity.radius,
        ry: entity.radius,
      };
      if (overlapsAny(box, livingBuildings)) {
        this.superseded.add(entity.id);
        this.plots.delete(entity.id);
        continue;
      }
      const natural = seesNaturally(entity);
      const existing = this.plots.get(entity.id);
      if (existing) {
        if (natural) existing.revealOnly = false;
        continue;
      }
      const age = corpseAgeSeconds(state, entity) ?? 0;
      const depletedAt = Math.max(0, timeSeconds - age);
      if (timeSeconds - depletedAt >= FALLOW_FARM_SECONDS) continue;
      for (const [otherId, other] of this.plots) {
        if (boxesOverlap(box, { x: other.x, y: other.y, rx: other.radius, ry: other.radius })) {
          this.plots.delete(otherId);
        }
      }
      this.plots.set(entity.id, {
        id: entity.id,
        owner: entity.owner,
        x: entity.position.x,
        y: entity.position.y,
        radius: entity.radius,
        depletedAt,
        ...(natural ? {} : { revealOnly: true }),
      });
    }

    const visible: FallowFarmPlot[] = [];
    for (const plot of this.plots.values()) {
      if (!reveal && !tileExplored(plot.x, plot.y)) continue;
      if (!reveal && overlapsAny({ x: plot.x, y: plot.y, rx: plot.radius, ry: plot.radius }, rememberedBuildings)) {
        continue;
      }
      visible.push(plot);
    }
    return visible;
  }
}
