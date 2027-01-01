import type { Command, GameState, PlayerId } from '../sim/types';
import type { MatchSetup } from '../match-setup';
import type { ChatWire } from './chat';

/** v11: Inca Settlement offers farm reseeding (#321).
 * v10: Settlement/llama; v9: offshore Islands fish; v8: Arabia biomes.
 * Older peers must reload. */
export const SHARED_VERSION = 11;
/** Persisted format is separate from client admission. The host also reads v4
 * checkpoints without adding the new research-rule marker to their state. */
export const SHARED_CHECKPOINT_VERSION = 5;
export const SHARED_SPEEDS = [1, 1.5, 1.7, 2, 5, 10];
/** Native Normal; existing persisted indices retain their original multiplier. */
export const DEFAULT_GAME_SPEED = 2;
export interface MatchSettings { paused: boolean; speed: number; generation: number }
export interface SharedLiveSeatStatus {
  /** True when the host opted in to the AI Mind endpoints (#402). */
  mind?: boolean;
  providerID: string;
  modelID: string;
  phase: string;
  reviewsAccepted: number;
  reviewsRejected: number;
  reason: string | null;
  requestsUsed: number;
  requestLimit: number;
}
export type HostMessage =
  | { type: 'snapshot'; state: GameState; settings: MatchSettings; setup?: MatchSetup }
  | { type: 'tick'; tick: number; commands: Command[]; hash?: string; settings: MatchSettings }
  | { type: 'settings'; settings: MatchSettings }
  | { type: 'flare'; player: PlayerId; x: number; y: number }
  | { type: 'error'; reason: string }
  /** Transport-only chat (#318): delivered out of band, never a tick command. */
  | { type: 'chat'; chat: ChatWire };
