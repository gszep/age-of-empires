/**
 * The in-game chat surface (#318, #462): the AoE2-style translucent top-left
 * feed and the unified Enter composition box with `@mention` scoping and
 * Tab-completable targets. `ChatFeed` is the pure model — what arrived, what
 * is still worth showing, what is being composed — so the HUD behaviour is
 * testable without a browser; `ChatOverlay` is the DOM that renders it. Every
 * cross-the-wire rule (audience, limits, sanitization, delivery, `@mention`
 * parsing) lives in `src/shared/chat.ts`, so the page never sanitizes or
 * scopes differently from the relays. Lines and pills are rendered strictly
 * with `textContent`: chat text never becomes markup.
 */
import {
  CHAT_TEXT_MAX,
  chatAudienceOf,
  chatTargetSeatOf,
  matchMentionTargets,
  parseChatMention,
  previewChatScope,
  sanitizeChatText,
  type ChatAudience,
  type ChatMentionTarget,
  type ChatWire,
} from '../shared/chat';

/** How long a fresh line stays on screen on its own, milliseconds. Ours;
 * the reference's exact linger time is unverified. */
export const CHAT_LINE_LINGER_MS = 12_000;
/** Lines the feed retains for scrollback, and the tail shown while composing. */
export const CHAT_FEED_LINES = 64;
export const CHAT_OPEN_LINES = 12;

export interface ChatLine extends ChatWire {
  /** Feed-assigned sequence: a stable key for DOM elements. */
  readonly seq: number;
  /** When the feed accepted the line; `performance.now()` in the page. */
  readonly at: number;
}

/** What Enter takes from the composition box: the resolved audience (plus
 * optional whisper recipient `to`), and text the relays would accept. The
 * sender identity is the relay's business; a solo echo adds it locally. */
export interface ChatDraft {
  audience: ChatAudience;
  text: string;
  /** Target seat when `audience === 'whisper'` (#462). */
  to?: number;
}

/** Pure model of the in-game chat feed. Time is injected (`at`, `now`) so
 * linger behaviour is deterministic under test. */
export class ChatFeed {
  private entries: ChatLine[] = [];
  private sequence = 0;
  private composing: { audience: ChatAudience; draft: string } | undefined;

  get open(): boolean { return this.composing !== undefined; }
  get audience(): ChatAudience { return this.composing?.audience ?? 'all'; }
  get draft(): string { return this.composing?.draft ?? ''; }

  /** Start composing for an audience. An already-open box keeps its typed
   * draft and only switches audience; a fresh one starts empty (or optional prefill). */
  openInput(audience: ChatAudience, prefill = ''): void {
    const draft = this.composing !== undefined
      ? this.composing.draft
      : Array.from(prefill).slice(0, CHAT_TEXT_MAX).join('');
    this.composing = { audience, draft };
  }

  /** Discard the composition; the draft does not come back. */
  close(): void { this.composing = undefined; }

  /** The live draft, capped exactly like the wire (code points, not units). */
  setDraft(text: string): void {
    if (!this.composing) return;
    this.composing.draft = Array.from(text).slice(0, CHAT_TEXT_MAX).join('');
  }

  /**
   * Accept one routed line. The relays sanitize before broadcasting and this
   * is the same function, so a solo echo and a relayed line display
   * identically; an unusable line (empty, unknown audience, or whisper with an
   * invalid recipient) is refused rather than half-shown.
   */
  append(chat: ChatWire & { at?: number }): ChatLine | undefined {
    const text = sanitizeChatText(chat.text);
    const audience = chatAudienceOf(chat.audience);
    if (!text || !audience) return undefined;
    const to = chat.to !== undefined ? chatTargetSeatOf(chat.to) : undefined;
    if (chat.to !== undefined && to === undefined) return undefined;
    const line: ChatLine = {
      seq: ++this.sequence,
      from: chat.from,
      audience,
      ...(audience === 'whisper' && to !== undefined ? { to } : {}),
      text,
      at: chat.at ?? performance.now(),
    };
    this.entries.push(line);
    if (this.entries.length > CHAT_FEED_LINES) this.entries.splice(0, this.entries.length - CHAT_FEED_LINES);
    return line;
  }

  /** What is on screen at `now`: the recent tail while composing (chat
   * history stays readable over the input), otherwise the lines still
   * within their linger window. */
  visible(now: number): readonly ChatLine[] {
    if (this.composing) return this.entries.slice(-CHAT_OPEN_LINES);
    return this.entries.filter(line => now - line.at < CHAT_LINE_LINGER_MS);
  }

  /**
   * Enter: a sendable draft resolves any leading `@allies` / `@team` /
   * `@<player>` mention scope, sends, and closes the input; an empty draft or
   * bare `@mention` with no body just closes it.
   */
  send(targets: readonly ChatMentionTarget[] = []): ChatDraft | undefined {
    if (!this.composing) return undefined;
    const { audience, draft } = this.composing;
    this.composing = undefined;
    const parsed = parseChatMention(draft, targets, audience);
    if (!parsed) return undefined;
    return {
      audience: parsed.audience,
      text: parsed.text,
      ...(parsed.to !== undefined ? { to: parsed.to } : {}),
    };
  }
}

/** How a chat line names and colours its sender. */
export interface ChatPresence {
  name: string;
  color: string;
}

interface MentionCycleState {
  query: string;
  matches: readonly ChatMentionTarget[];
  index: number;
  appliedValue: string;
}

/** Extract the active partial `@mention` token when the user is still typing
 * the leading `@...` scope (before any space). */
function activeMentionQuery(draft: string): string | undefined {
  const match = /^@([^\s]*)$/.exec(draft);
  return match ? match[1] : undefined;
}

/** Compact label shown inside one inline Tab-complete suggestion pill. */
function formatSuggestionPillText(target: ChatMentionTarget): string {
  if (target.audience === 'team') return `@${target.handle} (Team)`;
  const normalizedLabel = target.label.replace(/\s+/g, '').toLowerCase();
  if (normalizedLabel === target.handle.toLowerCase()) return `@${target.handle}`;
  const dot = target.label.indexOf('·');
  const suffix = dot >= 0 ? target.label.slice(dot + 1).trim() : target.label;
  return suffix ? `@${target.handle} (${suffix})` : `@${target.handle}`;
}

/** The DOM half: a translucent top-left feed plus the composition box that
 * Enter opens. While the box has focus no key reaches the game, and a click
 * elsewhere blurs it closed — a half-typed line never outlives its box. The
 * clock is injectable so expiry is testable; the page passes nothing. */
export class ChatOverlay {
  readonly feed = new ChatFeed();
  /** Names and colours per seat; replaceable by the host page per match. */
  presence: (seat: number) => ChatPresence = seat => ({ name: `Player ${seat}`, color: '#fae6d3' });
  /** Tab-completable `@mention` targets (`@allies` + occupied seats); replaceable by host page (#462). */
  mentionTargets: () => readonly ChatMentionTarget[] = () => [];

  private readonly lines = new Map<number, HTMLElement>();
  private readonly list: HTMLElement;
  private readonly entry: HTMLElement;
  private readonly suggestions: HTMLElement;
  private readonly audienceLabel: HTMLElement;
  private readonly input: HTMLInputElement;
  private mentionCycle?: MentionCycleState;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(
    parent: HTMLElement,
    private readonly onSend: (draft: ChatDraft) => void,
    private readonly now: () => number = () => performance.now(),
  ) {
    this.list = document.createElement('div');
    this.list.id = 'chat-feed';
    this.list.setAttribute('role', 'log');
    this.list.setAttribute('aria-live', 'polite');

    this.entry = document.createElement('div');
    this.entry.id = 'chat-entry';
    this.entry.hidden = true;

    this.suggestions = document.createElement('div');
    this.suggestions.id = 'chat-mention-suggestions';
    this.suggestions.hidden = true;
    this.suggestions.setAttribute('role', 'listbox');
    this.suggestions.style.position = 'absolute';
    this.suggestions.style.left = '0';
    this.suggestions.style.bottom = 'calc(100% + 4px)';
    this.suggestions.style.display = 'none';
    this.suggestions.style.flexWrap = 'wrap';
    this.suggestions.style.alignItems = 'center';
    this.suggestions.style.gap = '6px';
    this.suggestions.style.padding = '4px 8px';
    this.suggestions.style.background = 'rgba(14, 10, 6, 0.9)';
    this.suggestions.style.border = '1px solid rgba(230, 200, 140, 0.6)';
    this.suggestions.style.borderRadius = '3px';
    this.suggestions.style.fontSize = '0.72em';
    this.suggestions.style.whiteSpace = 'nowrap';
    this.suggestions.style.zIndex = '4';
    this.suggestions.style.pointerEvents = 'auto';

    this.audienceLabel = document.createElement('span');
    this.audienceLabel.id = 'chat-audience';
    this.input = document.createElement('input') as HTMLInputElement;
    this.input.id = 'chat-input';
    this.input.maxLength = CHAT_TEXT_MAX;
    this.input.autocomplete = 'off';
    this.input.setAttribute('placeholder', 'Say something… (@allies or @name + Tab)');
    this.entry.append(this.suggestions, this.audienceLabel, this.input);
    parent.append(this.list, this.entry);
    this.input.addEventListener('keydown', event => this.onKey(event));
    this.input.addEventListener('input', () => {
      if (this.mentionCycle && this.input.value !== this.mentionCycle.appliedValue) {
        this.mentionCycle = undefined;
      }
      this.feed.setDraft(this.input.value);
      this.render();
    });
    this.input.addEventListener('blur', () => { if (this.feed.open) this.close(); });
  }

  get composing(): boolean { return this.feed.open; }

  /** Show one routed (or solo-echoed) line. */
  show(chat: ChatWire & { at?: number }): void {
    this.feed.append({ ...chat, at: chat.at ?? this.now() });
    this.render();
  }

  /** Enter's composition box: `all` by default, `team` for Shift+Enter (with optional prefill). */
  open(audience: ChatAudience, prefill = ''): void {
    const wasOpen = this.feed.open;
    this.mentionCycle = undefined;
    this.feed.openInput(audience, prefill);
    this.render();
    if (!wasOpen) {
      this.input.value = this.feed.draft;
      this.input.focus();
      this.input.setSelectionRange?.(this.input.value.length, this.input.value.length);
    }
  }

  close(): void {
    this.mentionCycle = undefined;
    this.feed.close();
    this.render();
  }

  private applyMentionCompletion(
    matches: readonly ChatMentionTarget[],
    index: number,
    query: string,
  ): void {
    const target = matches[index];
    if (!target) return;
    const nextValue = `@${target.handle} `;
    this.mentionCycle = { query, matches, index, appliedValue: nextValue };
    this.input.value = nextValue;
    this.feed.setDraft(nextValue);
    this.input.setSelectionRange?.(nextValue.length, nextValue.length);
    this.render();
  }

  private onKey(event: KeyboardEvent): void {
    // While composing, no key is a game hotkey; the game itself keeps running.
    event.stopPropagation();
    if (event.key === 'Tab') {
      event.preventDefault();
      if (!this.feed.open) return;
      if (this.mentionCycle && this.input.value === this.mentionCycle.appliedValue && this.mentionCycle.matches.length > 0) {
        const len = this.mentionCycle.matches.length;
        const nextIdx = (this.mentionCycle.index + (event.shiftKey ? -1 : 1) + len) % len;
        this.applyMentionCompletion(this.mentionCycle.matches, nextIdx, this.mentionCycle.query);
        return;
      }
      const query = activeMentionQuery(this.input.value);
      if (query === undefined) return;
      const matches = matchMentionTargets(query, this.mentionTargets());
      if (matches.length === 0) return;
      const idx = event.shiftKey ? matches.length - 1 : 0;
      this.applyMentionCompletion(matches, idx, query);
    } else if (event.key === 'Enter') {
      this.mentionCycle = undefined;
      const draft = this.feed.send(this.mentionTargets());
      if (draft) this.onSend(draft);
      this.render();
      event.preventDefault();
    } else if (event.key === 'Escape') {
      this.close();
      event.preventDefault();
    }
  }

  private formatFeedBadge(line: ChatLine): string {
    if (line.audience === 'team') return '[Allies]';
    if (line.audience === 'whisper') {
      return line.to !== undefined ? `[To ${this.presence(line.to).name}]` : '[Whisper]';
    }
    return '[All]';
  }

  private renderSuggestions(): void {
    while (this.suggestions.firstElementChild) {
      this.suggestions.firstElementChild.remove();
    }
    if (!this.feed.open) {
      this.suggestions.hidden = true;
      this.suggestions.style.display = 'none';
      return;
    }
    let matches: readonly ChatMentionTarget[] = [];
    let activeIdx = 0;
    let query = '';
    if (this.mentionCycle && this.input.value === this.mentionCycle.appliedValue) {
      matches = this.mentionCycle.matches;
      activeIdx = this.mentionCycle.index;
      query = this.mentionCycle.query;
    } else {
      const q = activeMentionQuery(this.input.value);
      if (q !== undefined) {
        query = q;
        matches = matchMentionTargets(q, this.mentionTargets());
      }
    }
    if (matches.length === 0) {
      this.suggestions.hidden = true;
      this.suggestions.style.display = 'none';
      return;
    }
    const hint = document.createElement('span');
    hint.className = 'chat-mention-hint';
    hint.textContent = 'Tab:';
    hint.style.color = 'rgba(250, 230, 211, 0.68)';
    this.suggestions.append(hint);
    for (let i = 0; i < matches.length; i++) {
      const target = matches[i];
      const pill = document.createElement('span');
      pill.className = 'chat-mention-item';
      pill.dataset.handle = target.handle;
      pill.dataset.audience = target.audience;
      if (i === activeIdx) pill.dataset.active = 'true';
      pill.textContent = formatSuggestionPillText(target);
      pill.style.padding = '1px 6px';
      pill.style.borderRadius = '3px';
      pill.style.cursor = 'pointer';
      if (i === activeIdx) {
        pill.style.background = 'rgba(255, 217, 134, 0.24)';
        pill.style.border = '1px solid rgba(255, 217, 134, 0.85)';
        pill.style.color = target.color ?? '#ffd986';
      } else {
        pill.style.background = 'rgba(255, 255, 255, 0.06)';
        pill.style.border = '1px solid rgba(230, 200, 140, 0.25)';
        pill.style.color = target.color ?? '#fae6d3';
      }
      pill.addEventListener('mousedown', event => {
        event.preventDefault();
        this.applyMentionCompletion(matches, i, query);
      });
      this.suggestions.append(pill);
    }
    this.suggestions.hidden = false;
    this.suggestions.style.display = 'flex';
  }

  private render(): void {
    const now = this.now();
    const visible = this.feed.visible(now);
    const seqs = new Set(visible.map(line => line.seq));
    for (const [seq, element] of [...this.lines]) {
      if (!seqs.has(seq)) { element.remove(); this.lines.delete(seq); }
    }
    for (const line of visible) {
      if (!this.lines.has(line.seq)) {
        const row = document.createElement('div');
        row.className = 'chat-line';
        row.dataset.audience = line.audience;
        if (line.to !== undefined) row.dataset.to = String(line.to);
        const presence = this.presence(line.from);
        const badge = document.createElement('span');
        badge.className = 'chat-badge';
        badge.dataset.audience = line.audience;
        badge.textContent = this.formatFeedBadge(line);
        badge.style.fontWeight = '700';
        badge.style.fontSize = '0.85em';
        badge.style.whiteSpace = 'nowrap';
        badge.style.opacity = '0.92';
        if (line.audience === 'team') {
          badge.style.color = '#7dd3fc';
          row.style.borderLeftColor = presence.color;
        } else if (line.audience === 'whisper') {
          badge.style.color = '#e8a8ff';
          row.style.borderLeft = '4px solid #c084fc';
        } else {
          badge.style.color = '#d8cbb8';
        }
        const name = document.createElement('span');
        name.className = 'chat-name';
        name.textContent = `${presence.name}:`;
        name.style.color = presence.color;
        const text = document.createElement('span');
        text.className = 'chat-text';
        text.textContent = line.text;
        row.append(badge, name, text);
        this.lines.set(line.seq, row);
      }
      // Appending an existing element moves it: the DOM ends up in feed
      // order even when an expired line reappears over the open input.
      this.list.append(this.lines.get(line.seq)!);
    }
    this.entry.hidden = !this.feed.open;
    if (this.feed.open) {
      const scope = previewChatScope(this.feed.draft, this.mentionTargets(), this.feed.audience);
      if (scope.audience === 'team') {
        this.audienceLabel.textContent = 'To allies:';
      } else if (scope.audience === 'whisper' && scope.to !== undefined) {
        this.audienceLabel.textContent = `To ${this.presence(scope.to).name}:`;
      } else {
        this.audienceLabel.textContent = 'To everyone:';
      }
    }
    this.renderSuggestions();
    this.armNext(visible, now);
  }

  /** Keep one timer for the next expiry instead of per-line timers; while
   * composing nothing expires, and closing re-arms from the oldest line. */
  private armNext(visible: readonly ChatLine[], now: number): void {
    if (this.timer !== undefined) { clearTimeout(this.timer); this.timer = undefined; }
    if (this.feed.open) return;
    let next = Infinity;
    for (const line of visible) next = Math.min(next, line.at + CHAT_LINE_LINGER_MS);
    if (!Number.isFinite(next)) return;
    this.timer = setTimeout(() => { this.timer = undefined; this.render(); }, Math.max(0, next - now) + 1);
  }
}
