/**
 * Pure presentation economy-health cues for AoE2:DE:
 * 1. Population-capped ("Housed") detection (`population >= populationCap` while
 *    still below `populationLimit`, meaning the player needs another House/TC).
 * 2. Own fallow-farm count (strictly local `owner` only — zero enemy leakage).
 * 3. Cumulative Dark/Feudal idle Town Center seconds (pure view-side tracker,
 *    auto-resets on tick rewind or viewer switch, zero sim mutation).
 *
 * 100% presentation-only; zero simulation/replay impact.
 */

import { TICK_SECONDS } from '../sim/data';
import { populationLimitFor } from '../sim/rules';
import { playerFor } from '../sim/army-teams';
import type { GameState, PlayerId, ReadonlyGameState } from '../sim/types';
import { scannerSpatialIndex } from './cues';

export interface EcoHealthSnapshot {
  housed: boolean;
  fallowFarms: number;
  idleTcSeconds: number;
  tooltip: string;
}

export const POP_HOUSED_TOOLTIP = 'Population limit reached — build Houses or Town Centers';

/**
 * Returns `true` when `owner` is population-capped below the match's maximum
 * population limit (i.e. "housed" — needs Houses or Town Centers).
 */
export function isPopulationHoused(state: ReadonlyGameState, owner: PlayerId): boolean {
  const player = playerFor(state, owner);
  if (!player) return false;
  const maxLimit = populationLimitFor(state as GameState, owner);
  return player.population >= player.populationCap && player.populationCap < maxLimit;
}

/**
 * Count own depleted/unworked fallow farms (strictly `owner` only — never
 * inspects enemy entities or fogged plots).
 */
export function countFallowFarms(state: ReadonlyGameState, owner: PlayerId): number {
  const plots = new Set<string>();
  const nonRes = scannerSpatialIndex(state).nonResRefs;
  for (let i = 0, len = nonRes.length; i < len; i++) {
    const entity = nonRes[i];
    if (entity.dead || entity.owner !== owner) continue;
    if (entity.kind === 'farm' && entity.buildProgress === undefined && (entity.amount ?? 0) <= 0) {
      plots.add(`${Math.round(entity.position.x)},${Math.round(entity.position.y)}`);
    } else if (entity.fallowFarm) {
      plots.add(`${Math.round(entity.fallowFarm.x)},${Math.round(entity.fallowFarm.y)}`);
    }
  }
  return plots.size;
}

/**
 * Pure view-side tracker for cumulative Dark/Feudal idle Town Center time plus
 * live housed and fallow-farm status.
 */
export class EcoHealthTracker {
  private lastTick: number | undefined;
  private lastViewer: PlayerId | undefined;
  private idleTcTicks = 0;

  /** Reset accumulated idle TC time (e.g. on match restart). */
  reset(): void {
    this.lastTick = undefined;
    this.lastViewer = undefined;
    this.idleTcTicks = 0;
  }

  get idleTownCenterSeconds(): number {
    return Math.round(this.idleTcTicks * TICK_SECONDS);
  }

  update(state: ReadonlyGameState, owner: PlayerId): EcoHealthSnapshot {
    if (this.lastTick === undefined || this.lastViewer !== owner || state.tick < this.lastTick) {
      this.lastTick = state.tick;
      this.lastViewer = owner;
      this.idleTcTicks = 0;
    } else if (state.tick > this.lastTick) {
      const deltaTicks = state.tick - this.lastTick;
      const player = playerFor(state, owner);
      // Track Dark (0) and Feudal (1) Age idle Town Center time.
      if (player && player.age <= 1) {
        const nonRes = scannerSpatialIndex(state).nonResRefs;
        let ownTcCount = 0;
        let allIdle = true;
        for (let i = 0, len = nonRes.length; i < len; i++) {
          const e = nonRes[i];
          if (e.dead || e.owner !== owner || e.kind !== 'town-center' || e.buildProgress !== undefined) continue;
          ownTcCount++;
          if (e.training || e.researching) {
            allIdle = false;
            break;
          }
        }
        if (ownTcCount > 0 && allIdle) {
          this.idleTcTicks += deltaTicks;
        }
      }
      this.lastTick = state.tick;
    }

    const housed = isPopulationHoused(state, owner);
    const fallowFarms = countFallowFarms(state, owner);
    const idleTcSeconds = this.idleTownCenterSeconds;

    const parts: string[] = [housed ? POP_HOUSED_TOOLTIP : 'Population'];
    if (fallowFarms > 0) parts.push(`Fallow farms: ${fallowFarms}`);
    if (idleTcSeconds > 0) parts.push(`Idle TC (Dark/Feudal): ${idleTcSeconds}s`);
    return {
      housed,
      fallowFarms,
      idleTcSeconds,
      tooltip: parts.join(' · '),
    };
  }
}
