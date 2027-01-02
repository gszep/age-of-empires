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

const EMPTY_PLOTS: readonly FallowFarmPlot[] = [];

export class FallowFarmTracker {
  private readonly plots = new Map<number, TrackedPlot>();
  /** Depleted farm ids still present in `state.entities` that were already
   * superseded by a visible replacement building (e.g. auto-reseed or rebuild). */
  private readonly superseded = new Set<number>();
  private lastState: ReadonlyGameState | undefined;
  private lastTick = -1;
  private lastPlayer: PlayerId | undefined;
  private lastReveal = false;
  private lastTimeSeconds = NaN;
  private lastEntitiesRef: ReadonlyGameState['entities'] | undefined;
  private lastEntitiesLen = -1;
  private lastNextId = -1;
  private lastVisibleRef: readonly number[] | undefined;
  private lastExploredRef: readonly number[] | undefined;
  private hadAnyDepleted = false;
  private lastPlotStates: number[] = [];
  private cachedResult: readonly FallowFarmPlot[] = EMPTY_PLOTS;

  reset(): void {
    this.plots.clear();
    this.superseded.clear();
    this.lastState = undefined;
    this.lastTick = -1;
    this.lastPlayer = undefined;
    this.lastReveal = false;
    this.lastTimeSeconds = NaN;
    this.lastEntitiesRef = undefined;
    this.lastEntitiesLen = -1;
    this.lastNextId = -1;
    this.lastVisibleRef = undefined;
    this.lastExploredRef = undefined;
    this.hadAnyDepleted = false;
    this.lastPlotStates.length = 0;
    this.cachedResult = EMPTY_PLOTS;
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
    const width = state.width;
    const height = state.height;
    const visTiles = visibility.visible;
    const expTiles = visibility.explored;

    const tileVisible = (x: number, y: number): boolean => {
      const tx = Math.floor(x), ty = Math.floor(y);
      return tx >= 0 && ty >= 0 && tx < width && ty < height && visTiles[ty * width + tx] === 1;
    };
    const tileExplored = (x: number, y: number): boolean => {
      const tx = Math.floor(x), ty = Math.floor(y);
      return tx >= 0 && ty >= 0 && tx < width && ty < height && expTiles[ty * width + tx] === 1;
    };

    // Fast path: when tick, player, reveal, time, and entity roster are
    // unchanged, return cached result without scanning entities or fog memory.
    // For tracked plots, verify each plot's tile visibility/explored bit in
    // O(plots.size) so in-place updateVisibility calls at the same tick still
    // trigger immediate reconciliation.
    if (this.lastState === state
      && this.lastTick === state.tick
      && this.lastPlayer === player
      && this.lastReveal === reveal
      && this.lastTimeSeconds === timeSeconds
      && this.lastEntitiesRef === state.entities
      && this.lastEntitiesLen === state.entities.length
      && this.lastNextId === state.nextId
      && this.lastVisibleRef === visTiles
      && this.lastExploredRef === expTiles
      && !this.hadAnyDepleted) {
      if (this.plots.size === 0) return this.cachedResult;
      let visUnchanged = this.lastPlotStates.length === this.plots.size;
      if (visUnchanged) {
        let idx = 0;
        for (const plot of this.plots.values()) {
          const bits = (tileVisible(plot.x, plot.y) ? 2 : 0) | (tileExplored(plot.x, plot.y) ? 1 : 0);
          if (this.lastPlotStates[idx++] !== bits) {
            visUnchanged = false;
            break;
          }
        }
      }
      if (visUnchanged) return this.cachedResult;
    }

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
    let currentDepletedIds: Set<number> | undefined;
    let currentDepletedEntities: DeepReadonly<Entity>[] | undefined;
    for (let i = 0, len = nonRes.length; i < len; i++) {
      const entity = nonRes[i];
      if (isDepletedFarm(entity)) {
        (currentDepletedIds ??= new Set()).add(entity.id);
        (currentDepletedEntities ??= []).push(entity);
      }
    }

    // Prune superseded ids once the dead farm entity has expired from state.
    if (this.superseded.size > 0) {
      if (!currentDepletedIds) {
        this.superseded.clear();
      } else {
        for (const id of this.superseded) {
          if (!currentDepletedIds.has(id)) this.superseded.delete(id);
        }
      }
    }

    const recordCache = (result: readonly FallowFarmPlot[], hadDepleted: boolean): readonly FallowFarmPlot[] => {
      this.lastState = state;
      this.lastTick = state.tick;
      this.lastPlayer = player;
      this.lastReveal = reveal;
      this.lastTimeSeconds = timeSeconds;
      this.lastEntitiesRef = state.entities;
      this.lastEntitiesLen = state.entities.length;
      this.lastNextId = state.nextId;
      this.lastVisibleRef = visTiles;
      this.lastExploredRef = expTiles;
      this.hadAnyDepleted = hadDepleted;
      this.lastPlotStates.length = 0;
      for (const plot of this.plots.values()) {
        this.lastPlotStates.push((tileVisible(plot.x, plot.y) ? 2 : 0) | (tileExplored(plot.x, plot.y) ? 1 : 0));
      }
      this.cachedResult = result;
      return result;
    };

    // Fast exit: with no tracked plots and no depleted farms in state, nothing
    // can be recorded or rendered — skip both building scans and the 5k+
    // visibility.memory sweep completely (#455).
    if (this.plots.size === 0 && !currentDepletedIds) {
      return recordCache(EMPTY_PLOTS, false);
    }

    const livingBuildings: FootprintBox[] = [];
    for (let i = 0, len = nonRes.length; i < len; i++) {
      const entity = nonRes[i];
      if (entity.dead || !isBuilding(entity.kind) || !entityVisible(entity)) continue;
      livingBuildings.push({
        x: entity.position.x,
        y: entity.position.y,
        rx: entity.footprint?.x ?? entity.radius,
        ry: entity.footprint?.y ?? entity.radius,
      });
    }

    const overlapsAny = (box: FootprintBox, list: readonly FootprintBox[]): boolean => {
      for (let i = 0, len = list.length; i < len; i++) {
        if (boxesOverlap(box, list[i])) return true;
      }
      return false;
    };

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
        if (currentDepletedIds?.has(id)) this.superseded.add(id);
      }
    }

    // Record newly observed depleted farms.
    if (currentDepletedEntities) {
      for (let i = 0, len = currentDepletedEntities.length; i < len; i++) {
        const entity = currentDepletedEntities[i];
        if (!entityVisible(entity) || this.superseded.has(entity.id)) continue;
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
    }

    if (this.plots.size === 0) {
      return recordCache(EMPTY_PLOTS, Boolean(currentDepletedIds));
    }

    // Remembered living buildings in explored fog must never be overlapped by a
    // fallow plot underneath them. Iterate visibility.memory directly without
    // Object.values() allocation, and reject entries outside the tracked plot
    // bounding box before inspecting building rules (#455).
    const rememberedBuildings: FootprintBox[] = [];
    if (!reveal) {
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      for (const plot of this.plots.values()) {
        if (plot.x - plot.radius < minX) minX = plot.x - plot.radius;
        if (plot.x + plot.radius > maxX) maxX = plot.x + plot.radius;
        if (plot.y - plot.radius < minY) minY = plot.y - plot.radius;
        if (plot.y + plot.radius > maxY) maxY = plot.y + plot.radius;
      }
      // Generous max building half-extent (wonder/castle <= 3 tiles).
      minX -= 4; maxX += 4; minY -= 4; maxY += 4;
      const memory = visibility.memory;
      const rulesByOwner: (ReturnType<typeof rulesForPlayer> | undefined)[] = [];
      for (const key in memory) {
        const remembered = memory[key as unknown as number];
        if (!remembered) continue;
        if (remembered.x < minX || remembered.x > maxX || remembered.y < minY || remembered.y > maxY) continue;
        if (!isBuilding(remembered.kind) || tileVisible(remembered.x, remembered.y)) continue;
        let rules = rulesByOwner[remembered.owner];
        if (!rules) {
          rules = rulesForPlayer(state, remembered.owner);
          rulesByOwner[remembered.owner] = rules;
        }
        const radius = rules.buildings[remembered.kind].radius;
        rememberedBuildings.push({ x: remembered.x, y: remembered.y, rx: radius, ry: radius });
      }
    }

    const visible: FallowFarmPlot[] = [];
    for (const plot of this.plots.values()) {
      if (!reveal && !tileExplored(plot.x, plot.y)) continue;
      if (!reveal && rememberedBuildings.length > 0
        && overlapsAny({ x: plot.x, y: plot.y, rx: plot.radius, ry: plot.radius }, rememberedBuildings)) {
        continue;
      }
      visible.push(plot);
    }
    return recordCache(visible, Boolean(currentDepletedIds));
  }
}
