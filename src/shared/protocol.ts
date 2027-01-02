import type { GameRules } from '../sim/data';
import type { BattleAccountSpec } from '../sim/battle-account';
import type { CampaignDifficulty } from '../sim/historical-scenarios';
import type { Command, GameState, PlayerId } from '../sim/types';
import type { MatchSetup } from '../match-setup';
import type { ChatAudience, ChatWire } from './chat';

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
/** Rolling host tick history window for tiny command-log catch-up (#443). */
export const TICK_HISTORY_LIMIT = 250;
/**
 * Client-ack pacing policy for flow-controlled human seats (#375).
 * Sized for the adaptive jitter buffer plus ~250 ms of render/network headroom
 * so healthy 5x/10x fast-forward runs unimpeded while a slow or loading peer
 * can never drift seconds behind and pile up right-click orders.
 */
export const ACK_INTERVAL_TICKS = 4;
export const CLIENT_READY_TIMEOUT_MS = 30_000;
export const CLIENT_STALL_TIMEOUT_MS = 15_000;
export function maxClientLeadTicks(speedIndex: number): number {
  const speed = SHARED_SPEEDS[speedIndex] ?? SHARED_SPEEDS[DEFAULT_GAME_SPEED];
  return Math.max(12, Math.ceil(0.25 * 20 * speed) + 10);
}
export interface MatchSettings { paused: boolean; speed: number; generation: number }
export interface SharedLiveSeatStatus {
  /** True when the host opted in to the AI Mind endpoints (#402). */
  mind?: boolean;
  providerID: string;
  modelID: string;
  /** Optional strategy powering this live seat (e.g. 'grove' | 'direct' | 'skills') (#457). */
  strategy?: string;
  /** Optional active JS skill identifiers/names for skill-driven seats (#457). */
  activeSkills?: string[];
  phase: string;
  reviewsAccepted: number;
  reviewsRejected: number;
  reason: string | null;
  requestsUsed: number;
  requestLimit: number;
}
/** Compact base64 1-bit-per-tile visibility payload for lean wire snapshots (#443). */
export interface PackedSeatVisibility {
  explored?: string;
  visible?: string;
  length: number;
}
export type TickHostMessage = {
  type: 'tick';
  tick: number;
  commands: Command[];
  hash?: string;
  settings: MatchSettings;
};
export type HostMessage =
  | {
      type: 'snapshot';
      state: GameState;
      settings: MatchSettings;
      setup?: MatchSetup;
      /** Lean-sync fields: only sent to peers that advertise `lean: true` (#443). */
      rulesOmitted?: true;
      rulesTag?: string;
      staticMapOmitted?: true;
      packedVisibility?: Record<string, PackedSeatVisibility>;
    }
  | TickHostMessage
  | { type: 'catchup'; generation: number; fromTick: number; ticks: TickHostMessage[]; settings: MatchSettings }
  | { type: 'settings'; settings: MatchSettings }
  | { type: 'flare'; player: PlayerId; x: number; y: number }
  | { type: 'error'; reason: string }
  /** Transport-only chat (#318): delivered out of band, never a tick command. */
  | { type: 'chat'; chat: ChatWire };

/** Transport-only client-to-host chat packet (#318, #462). */
export interface ClientChatMessage {
  type: 'chat';
  audience: ChatAudience;
  text: string;
  /** Target seat when `audience === 'whisper'`. */
  to?: PlayerId;
}

/** Host-only client request to launch a 2–5 seat co-op campaign or custom team match (#444). */
export interface RestartCampaignMessage {
  type: 'restart-campaign';
  account: BattleAccountSpec;
  difficulty?: CampaignDifficulty;
  seed?: number;
  populationLimit?: number;
}

// ---------------------------------------------------------------------------
// Cross-environment (Node + Browser) lean-sync helpers (#443)
// ---------------------------------------------------------------------------
const B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64_LOOKUP = new Uint8Array(128);
B64_LOOKUP.fill(255);
for (let i = 0; i < B64_CHARS.length; i++) B64_LOOKUP[B64_CHARS.charCodeAt(i)] = i;

function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  }
  const parts: string[] = [];
  const len = bytes.length;
  let i = 0;
  let chunk = '';
  for (; i + 2 < len; i += 3) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    chunk += B64_CHARS[(n >>> 18) & 63] + B64_CHARS[(n >>> 12) & 63] + B64_CHARS[(n >>> 6) & 63] + B64_CHARS[n & 63];
    if (chunk.length >= 4096) { parts.push(chunk); chunk = ''; }
  }
  if (i < len) {
    const b0 = bytes[i];
    const b1 = i + 1 < len ? bytes[i + 1] : 0;
    const n = (b0 << 16) | (b1 << 8);
    chunk += B64_CHARS[(n >>> 18) & 63] + B64_CHARS[(n >>> 12) & 63]
      + (i + 1 < len ? B64_CHARS[(n >>> 6) & 63] : '=') + '=';
  }
  if (chunk) parts.push(chunk);
  return parts.length === 1 ? parts[0] : parts.join('');
}

function base64ToBytes(b64: string): Uint8Array {
  if (typeof Buffer !== 'undefined') {
    const buf = Buffer.from(b64, 'base64');
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  const len = b64.length;
  let pad = 0;
  if (len >= 1 && b64.charCodeAt(len - 1) === 61) pad++;
  if (len >= 2 && b64.charCodeAt(len - 2) === 61) pad++;
  const outLen = ((len * 3) >> 2) - pad;
  const out = new Uint8Array(Math.max(0, outLen));
  let p = 0;
  for (let i = 0; i < len; i += 4) {
    const a = B64_LOOKUP[b64.charCodeAt(i)] ?? 0;
    const b = B64_LOOKUP[b64.charCodeAt(i + 1)] ?? 0;
    const c = i + 2 < len ? (B64_LOOKUP[b64.charCodeAt(i + 2)] ?? 0) : 0;
    const d = i + 3 < len ? (B64_LOOKUP[b64.charCodeAt(i + 3)] ?? 0) : 0;
    const n = (a << 18) | (b << 12) | (c << 6) | d;
    if (p < outLen) out[p++] = (n >>> 16) & 255;
    if (p < outLen) out[p++] = (n >>> 8) & 255;
    if (p < outLen) out[p++] = n & 255;
  }
  return out;
}

/** Pack a 0/1 array into a base64 bitset (12x smaller than JSON `[0,1,...]`).
 * Returns `undefined` if any entry is not strictly `0` or `1`. */
export function packBitArray(arr: readonly unknown[]): string | undefined {
  const len = arr.length;
  const bytes = new Uint8Array((len + 7) >> 3);
  let i = 0;
  const fullBytes = len >> 3;
  for (let bi = 0; bi < fullBytes; bi++) {
    const a0 = arr[i], a1 = arr[i + 1], a2 = arr[i + 2], a3 = arr[i + 3];
    const a4 = arr[i + 4], a5 = arr[i + 5], a6 = arr[i + 6], a7 = arr[i + 7];
    if ((a0 !== 0 && a0 !== 1) || (a1 !== 0 && a1 !== 1) || (a2 !== 0 && a2 !== 1) || (a3 !== 0 && a3 !== 1)
      || (a4 !== 0 && a4 !== 1) || (a5 !== 0 && a5 !== 1) || (a6 !== 0 && a6 !== 1) || (a7 !== 0 && a7 !== 1)) {
      return undefined;
    }
    bytes[bi] = (a0 as number) | ((a1 as number) << 1) | ((a2 as number) << 2) | ((a3 as number) << 3)
      | ((a4 as number) << 4) | ((a5 as number) << 5) | ((a6 as number) << 6) | ((a7 as number) << 7);
    i += 8;
  }
  let tail = 0;
  for (let bit = 0; i < len; i++, bit++) {
    const v = arr[i];
    if (v !== 0 && v !== 1) return undefined;
    if (v === 1) tail |= 1 << bit;
  }
  if (fullBytes < bytes.length) bytes[fullBytes] = tail;
  return bytesToBase64(bytes);
}

/** Unpack a base64 bitset back into an exact `number[]` of `0`s and `1`s. */
export function unpackBitArray(b64: string, length: number): number[] {
  const bytes = base64ToBytes(b64);
  const out = new Array<number>(length);
  const fullBytes = length >> 3;
  let i = 0;
  for (let bi = 0; bi < fullBytes; bi++) {
    const b = bytes[bi];
    out[i] = b & 1;
    out[i + 1] = (b >>> 1) & 1;
    out[i + 2] = (b >>> 2) & 1;
    out[i + 3] = (b >>> 3) & 1;
    out[i + 4] = (b >>> 4) & 1;
    out[i + 5] = (b >>> 5) & 1;
    out[i + 6] = (b >>> 6) & 1;
    out[i + 7] = (b >>> 7) & 1;
    i += 8;
  }
  if (i < length) {
    const b = bytes[fullBytes];
    for (let bit = 0; i < length; i++, bit++) {
      out[i] = (b >>> bit) & 1;
    }
  }
  return out;
}

const rulesTagCache = new WeakMap<object, string>();

/**
 * Synchronous, deterministic, cross-environment fingerprint of immutable `GameRules`
 * (dual-seed FNV-1a + length) so peers can safely omit 6+ MiB `rules` on wire snapshots
 * once both sides hold identical rules.
 */
export function rulesTagOf(rules: GameRules, preSerializedJson?: string): string {
  const cached = rulesTagCache.get(rules);
  if (cached !== undefined) return cached;
  const text = preSerializedJson ?? JSON.stringify(rules);
  let h1 = 0x811c9dc5 | 0;
  let h2 = 0x050c5d1f | 0;
  for (let i = 0, len = text.length; i < len; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b);
  }
  const tag = `${text.length}:${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
  rulesTagCache.set(rules, tag);
  return tag;
}
