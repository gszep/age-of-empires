import { rulesForPlayer } from '../sim/civilizations';
import { isAnimal } from '../sim/data';
import { scannerSpatialIndex } from './cues';
import type { ContentAssets, AudioAssets } from './assets';
import type { AudioChannel } from './audio';
import { artKey, entityKey } from './sprites';
import type { Entity, PlayerId, ReadonlyGameState } from '../sim/types';

/** Minimum seconds between herdable collection cues so a Scout sweeping past a
 * cluster of 2–4 Gaia sheep plays one clean discovery sound instead of firing a
 * machine-gun burst across consecutive ticks.
 */
export const HERDABLE_CLAIM_COOLDOWN_SECONDS = 1.5;

/** Read-only herdable claim/collection detection for the local player.
 *
 * Starting, loading a save, or reconnecting establishes a silent baseline so
 * pre-owned starting sheep/llamas never announce themselves on load. Subsequent
 * transitions of living herdables (`herdRange !== undefined`, e.g. Gaia sheep
 * or Inca llamas discovered by a Scout or Villager, or recaptured from another
 * player) return the newly claimed entity IDs once, coalescing consecutive
 * group claims within `HERDABLE_CLAIM_COOLDOWN_SECONDS`.
 */
export class HerdableCues {
  private started = false;
  private owned = new Set<number>();
  private lastCueAt = -Infinity;

  poll(state: ReadonlyGameState, player: PlayerId, seconds = state.tick * 0.05): number[] {
    const claimed: number[] = [];
    const owned = new Set<number>();
    // #438: herdables are animals and never Gaia resource nodes, so the
    // cached spatial index's non-resource list carries the whole poll without
    // walking the ~22,000 trees of a large board.
    for (const entity of scannerSpatialIndex(state).nonResRefs) {
      if (entity.dead || entity.owner !== player || !isAnimal(entity.kind, state.rules)) continue;
      if (rulesForPlayer(state, player).units[entity.kind]?.herdRange === undefined) continue;
      owned.add(entity.id);
      if (this.started && !this.owned.has(entity.id)) claimed.push(entity.id);
    }
    this.owned = owned;
    this.started = true;
    if (!claimed.length) return [];
    if (seconds - this.lastCueAt < HERDABLE_CLAIM_COOLDOWN_SECONDS) return [];
    this.lastCueAt = seconds;
    return claimed;
  }
}

/** Resolve the playback alias and channel for one batch of newly claimed
 * herdables. Prefers `sounds.json`'s `animal_found` (`Play_Animal_Discovered`)
 * when present in the published audio manifest, falling back to the claimed
 * herdable's imported `select` voice (`sheep-select`, `dat-unit-305-select`)
 * on `'ui'` so claiming sheep never interrupts the Scout or Villager's `'voice'`.
 */
export function resolveHerdableCollectionCue(
  claimedIds: readonly number[],
  state: ReadonlyGameState,
  assets: ContentAssets | undefined,
  audioAssets: AudioAssets | undefined,
): { alias: string; channel: AudioChannel } | undefined {
  if (!claimedIds.length) return undefined;
  if (audioAssets?.audio.animal_found?.files.length) {
    return { alias: 'animal_found', channel: 'ui' };
  }
  // #438: claimed ids are always this player's herdables — animals are never
  // Gaia resource nodes — so the small non-resource list resolves them where
  // the full entity array used to be walked per id.
  const nonRes = scannerSpatialIndex(state).nonResRefs;
  for (const id of claimedIds) {
    const animal = nonRes.find(entity => entity.id === id && !entity.dead) as Entity | undefined;
    if (!animal) continue;
    const key = artKey(assets, animal, entityKey(animal), state.matchSeed ?? 0);
    const selectAlias = `${key}-select`;
    if (!audioAssets || audioAssets.audio[selectAlias]?.files.length) {
      return { alias: selectAlias, channel: 'ui' };
    }
    const fallbackAlias = `${animal.kind}-select`;
    if (audioAssets.audio[fallbackAlias]?.files.length) {
      return { alias: fallbackAlias, channel: 'ui' };
    }
  }
  return undefined;
}
