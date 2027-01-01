/**
 * Shared in-game chat contract (#318): the audience, text limits,
 * sanitization, delivery rules and per-socket send window used by both
 * WebSocket relays (the household shared match in `server.ts` and the
 * opt-in private live lobby in `lobby-live.ts`) and by the browser chat
 * surfaces. Types and pure functions only — no transport lives here.
 *
 * Chat is transport-only data. It is never a `Command`, so it never enters
 * the tick stream, a checkpoint, the synchronization hash or the live
 * lobby's `recording()` command log: simulation determinism, replay
 * playback and checksums are untouched by construction.
 *
 * The sender's seat is always the authenticated socket's seat; a message
 * never names its own sender. Text is plain text everywhere: the relays
 * strip control characters before broadcasting, and the HUD renders lines
 * with `textContent`, never markup.
 */

/** Longest chat text, counted in Unicode code points so no writing system
 * is cut mid-glyph. Our own limit; the reference's exact cap is unverified. */
export const CHAT_TEXT_MAX = 200;

/** Chat messages one socket may send per second; above that the relay
 * refuses until the window rolls over. */
export const CHAT_PER_SECOND = 5;

/** Who a message is for: `all` reaches every seat, `team` stays inside the
 * sender's team. */
export type ChatAudience = 'all' | 'team';

/** One chat participant as a relay sees it. `team` is undefined when the
 * match has no army marker (a legacy 1v1) or the seat merely watches. */
export interface ChatSeatInfo {
  seat: number;
  team?: number;
  /** A seat that watches but never plays. Spectators carry no team. */
  spectator?: boolean;
}

/** What a relay broadcasts to every delivered seat. `from` is the
 * authenticated seat, never a value the wire supplied. */
export interface ChatWire {
  from: number;
  audience: ChatAudience;
  text: string;
}

/** Parse an untrusted audience field; only the two known values pass. */
export function chatAudienceOf(value: unknown): ChatAudience | undefined {
  return value === 'all' || value === 'team' ? value : undefined;
}

/**
 * Sanitize untrusted chat text: strings only, every C0/C1 control
 * character stripped (chat is plain text, not markup), trimmed, capped to
 * `CHAT_TEXT_MAX` code points. Nothing when the result would be empty.
 */
export function sanitizeChatText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const stripped = value.replace(/[\u0000-\u001f\u007f-\u009f]/g, '');
  const trimmed = stripped.trim();
  if (!trimmed) return undefined;
  const capped = Array.from(trimmed).slice(0, CHAT_TEXT_MAX).join('');
  return capped || undefined;
}

/**
 * Whether a seat receives a chat message. Everyone hears `all`. `team`
 * never leaves the sender's team: a spectator or a teamless seat has no
 * team to hear it, and a sender with no team has nobody to reach. The
 * sender is an ordinary receiver, so its own relayed line reaches it.
 */
export function chatDeliveredTo(sender: ChatSeatInfo, audience: ChatAudience, receiver: ChatSeatInfo): boolean {
  if (audience === 'all') return true;
  const team = sender.team;
  return team !== undefined && !receiver.spectator && receiver.team === team;
}

/** Fixed one-second windows: a sender over the allowance is refused until
 * the window rolls over. Each relay owns one window per socket, so the
 * policy is one shared contract instead of two hand-rolled copies. */
export class ChatRateWindow {
  private windowStart = 0;
  private count = 0;
  constructor(readonly perSecond: number = CHAT_PER_SECOND) {}
  allows(now: number): boolean {
    if (now - this.windowStart >= 1000) { this.windowStart = now; this.count = 0; }
    if (this.count >= this.perSecond) return false;
    this.count++;
    return true;
  }
}
