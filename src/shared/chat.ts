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
 * sender's team, and `whisper` reaches only the sender and one target seat. */
export type ChatAudience = 'all' | 'team' | 'whisper';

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
  /** Direct whisper recipient seat when `audience === 'whisper'` (#462). */
  to?: number;
}

/** One Tab-completable `@mention` destination in the unified chat box (#462). */
export interface ChatMentionTarget {
  /** Canonical token inserted after `@` (no whitespace, e.g. `allies`, `Ysgramor`, `Player3`). */
  handle: string;
  /** Human-readable display label shown in autocomplete hints. */
  label: string;
  /** Channel selected when this target is used. */
  audience: ChatAudience;
  /** Target seat when `audience === 'whisper'`. */
  seat?: number;
  /** Case-insensitive short aliases that also match this target (e.g. `team`, `p3`, `seat3`, `3`). */
  aliases?: readonly string[];
  /** Optional seat colour for suggestion badges. */
  color?: string;
}

/** Seat metadata used to build `@mention` autocomplete and parser targets. */
export interface ChatMentionSeatInput {
  seat: number;
  name: string;
  color?: string;
  aliases?: readonly string[];
}

/** Resolved audience, optional whisper target, and body after parsing leading `@mention`. */
export interface ParsedChatInput {
  audience: ChatAudience;
  text: string;
  to?: number;
  matched?: ChatMentionTarget;
}

/** Live scope preview shown while typing in the chat input before pressing Enter. */
export interface ChatScopePreview {
  audience: ChatAudience;
  to?: number;
  matched?: ChatMentionTarget;
}

/** Parse an untrusted audience field; only the known values pass. */
export function chatAudienceOf(value: unknown): ChatAudience | undefined {
  return value === 'all' || value === 'team' || value === 'whisper' ? value : undefined;
}

/** Parse an untrusted direct-whisper target seat (1..5). */
export function chatTargetSeatOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 5 ? value : undefined;
}

/** Strip control characters and trim without enforcing the final message cap yet. */
function cleanRawChatText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim();
  return trimmed || undefined;
}

/**
 * Sanitize untrusted chat text: strings only, every C0/C1 control
 * character stripped (chat is plain text, not markup), trimmed, capped to
 * `CHAT_TEXT_MAX` code points. Nothing when the result would be empty.
 */
export function sanitizeChatText(value: unknown): string | undefined {
  const trimmed = cleanRawChatText(value);
  if (!trimmed) return undefined;
  const capped = Array.from(trimmed).slice(0, CHAT_TEXT_MAX).join('');
  return capped || undefined;
}

/**
 * Whether a seat receives a chat message. Everyone hears `all`. `team`
 * never leaves the sender's team: a spectator or a teamless seat has no
 * team to hear it, and a sender with no team has nobody to reach. `whisper`
 * reaches ONLY the sender and the addressed non-spectator target seat.
 */
export function chatDeliveredTo(
  sender: ChatSeatInfo,
  audience: ChatAudience,
  receiver: ChatSeatInfo,
  to?: number,
): boolean {
  if (audience === 'all') return true;
  if (audience === 'whisper') {
    return !sender.spectator && !receiver.spectator
      && to !== undefined && Number.isInteger(to)
      && (receiver.seat === sender.seat || receiver.seat === to);
  }
  const team = sender.team;
  return team !== undefined && !receiver.spectator && receiver.team === team;
}

/** Derive a compact, whitespace-free `@mention` handle for a seat display name. */
export function mentionHandleFromName(seat: number, displayName: string): string {
  const trimmed = displayName.trim();
  if (!trimmed || /^p\d+\s*·/i.test(trimmed) || trimmed.includes('/')) {
    return `Player${seat}`;
  }
  const compact = trimmed.replace(/\s+/g, '').replace(/[,:;!?@]/g, '');
  return compact || `Player${seat}`;
}

/** Build ordered Tab-complete and mention-parsing targets (`@allies` + occupied seats). */
export function buildMentionTargets(
  seats: readonly ChatMentionSeatInput[],
  hasTeams: boolean,
): ChatMentionTarget[] {
  const targets: ChatMentionTarget[] = [];
  if (hasTeams) {
    targets.push({
      handle: 'allies',
      label: 'Allies (Team)',
      audience: 'team',
      aliases: ['team'],
    });
  }
  const usedHandles = new Set<string>(hasTeams ? ['allies', 'team', 'all', 'everyone'] : ['all', 'everyone']);
  for (const entry of seats) {
    let handle = mentionHandleFromName(entry.seat, entry.name);
    if (usedHandles.has(handle.toLowerCase())) {
      handle = `Player${entry.seat}`;
    }
    usedHandles.add(handle.toLowerCase());
    const aliases = new Set<string>([
      `p${entry.seat}`,
      `seat${entry.seat}`,
      `player${entry.seat}`,
      String(entry.seat),
    ]);
    const cleanName = entry.name.trim();
    const compactName = cleanName.replace(/\s+/g, '').toLowerCase();
    if (compactName && compactName !== handle.toLowerCase()) aliases.add(compactName);
    const dotParts = cleanName.split('·');
    if (dotParts.length > 1) {
      const modelPart = dotParts[dotParts.length - 1].trim().toLowerCase();
      if (modelPart) aliases.add(modelPart);
    }
    const slashParts = cleanName.split('/');
    if (slashParts.length > 1) {
      const modelPart = slashParts[slashParts.length - 1].trim().toLowerCase();
      if (modelPart) aliases.add(modelPart);
    }
    if (entry.aliases) {
      for (const alias of entry.aliases) {
        const clean = alias.trim().toLowerCase();
        if (clean) aliases.add(clean);
      }
    }
    targets.push({
      handle,
      label: cleanName || `Player ${entry.seat}`,
      audience: 'whisper',
      seat: entry.seat,
      aliases: [...aliases],
      ...(entry.color ? { color: entry.color } : {}),
    });
  }
  return targets;
}

/** Filter and rank `@mention` targets for Tab-completion against a partial query after `@`.
 * Prefers handle/label/alias prefix matches; falls back to substring search only when no
 * prefix matches (e.g. typing a model substring like `@sonnet`). */
export function matchMentionTargets(
  query: string,
  targets: readonly ChatMentionTarget[],
): ChatMentionTarget[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...targets];
  const handlePrefix: ChatMentionTarget[] = [];
  const aliasPrefix: ChatMentionTarget[] = [];
  const contains: ChatMentionTarget[] = [];
  for (const target of targets) {
    const handle = target.handle.toLowerCase();
    const label = target.label.toLowerCase();
    if (handle.startsWith(q)) {
      handlePrefix.push(target);
    } else if (label.startsWith(q) || target.aliases?.some(alias => alias.toLowerCase().startsWith(q))) {
      aliasPrefix.push(target);
    } else if (handle.includes(q) || label.includes(q) || target.aliases?.some(alias => alias.toLowerCase().includes(q))) {
      contains.push(target);
    }
  }
  const prefixed = [...handlePrefix, ...aliasPrefix];
  return prefixed.length > 0 ? prefixed : contains;
}

function resolveMentionToken(
  token: string,
  targets: readonly ChatMentionTarget[],
): { audience: ChatAudience; to?: number; matched?: ChatMentionTarget } | undefined {
  const lower = token.toLowerCase();
  if (lower === 'allies' || lower === 'team') {
    const matched = targets.find(target => target.audience === 'team');
    return { audience: 'team', ...(matched ? { matched } : {}) };
  }
  if (lower === 'all' || lower === 'everyone') {
    return { audience: 'all' };
  }
  for (const target of targets) {
    if (target.audience !== 'whisper' || target.seat === undefined) continue;
    if (target.handle.toLowerCase() === lower || target.aliases?.some(alias => alias.toLowerCase() === lower)) {
      return { audience: 'whisper', to: target.seat, matched: target };
    }
  }
  // When no explicit seat roster was supplied, still recognize standard short seat aliases.
  if (targets.length === 0) {
    const seatMatch = /^(?:p|seat|player)?([1-5])$/i.exec(lower);
    if (seatMatch) return { audience: 'whisper', to: Number(seatMatch[1]) };
  }
  return undefined;
}

/**
 * Parse optional leading `@allies`, `@team`, `@all`, or `@<player>` scoping
 * out of a chat line. Unrecognized `@words` stay untouched in the message text
 * on `fallbackAudience`. A bare recognized `@mention` with no body returns
 * `undefined` so Enter never sends an empty mention.
 */
export function parseChatMention(
  rawText: unknown,
  targets: readonly ChatMentionTarget[] = [],
  fallbackAudience: ChatAudience = 'all',
): ParsedChatInput | undefined {
  const cleaned = cleanRawChatText(rawText);
  if (!cleaned) return undefined;
  if (cleaned.startsWith('@')) {
    // Support spaced `@Player 3 hello` / `@Seat 3: hello` forms as well as compact handles.
    const spaced = /^@(?:player|seat)\s+([1-5])[,:]?(?:\s+([\s\S]*))?$/i.exec(cleaned);
    if (spaced) {
      const seat = Number(spaced[1]);
      const resolved = resolveMentionToken(`player${seat}`, targets);
      if (resolved) {
        const body = sanitizeChatText(spaced[2] ?? '');
        if (!body) return undefined;
        return {
          audience: resolved.audience,
          text: body,
          ...(resolved.to !== undefined ? { to: resolved.to } : {}),
          ...(resolved.matched ? { matched: resolved.matched } : {}),
        };
      }
    }
    const single = /^@([^\s,:;]+)[,:]?(?:\s+([\s\S]*))?$/.exec(cleaned);
    if (single) {
      const resolved = resolveMentionToken(single[1], targets);
      if (resolved) {
        const body = sanitizeChatText(single[2] ?? '');
        if (!body) return undefined;
        return {
          audience: resolved.audience,
          text: body,
          ...(resolved.to !== undefined ? { to: resolved.to } : {}),
          ...(resolved.matched ? { matched: resolved.matched } : {}),
        };
      }
    }
  }
  const text = sanitizeChatText(cleaned);
  if (!text) return undefined;
  return { audience: fallbackAudience, text };
}

/**
 * Preview which channel/recipient a live chat draft will target once sent,
 * even before the player finishes typing the message body after `@mention `.
 */
export function previewChatScope(
  draft: string,
  targets: readonly ChatMentionTarget[] = [],
  fallbackAudience: ChatAudience = 'all',
): ChatScopePreview {
  const trimmed = draft.trimStart();
  if (trimmed.startsWith('@')) {
    const spaced = /^@(?:player|seat)\s+([1-5])(?:[,:]|\s|$)/i.exec(trimmed);
    if (spaced) {
      const resolved = resolveMentionToken(`player${spaced[1]}`, targets);
      if (resolved) return resolved;
    }
    const single = /^@([^\s,:;]+)(?:[,:]|\s|$)/.exec(trimmed);
    if (single) {
      const resolved = resolveMentionToken(single[1], targets);
      if (resolved) return resolved;
    }
  }
  return { audience: fallbackAudience };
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
