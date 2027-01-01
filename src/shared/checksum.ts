import { hashCanonicalState } from '../sim/checksum';
import type { GameState } from '../sim/types';

/** JSON transport drops undefined properties. Their later insertion order is
 * not game state. Sort object fields, but retain simulation-significant array
 * order. Keep this separate from v1 replay checksums for compatibility. */
export function synchronizationHash(state: GameState): string {
  return hashCanonicalState(state, true);
}
