/**
 * The in-game chat surface (#318): the AoE2-style translucent top-left feed
 * and the Enter composition box. `ChatFeed` is the pure model — what
 * arrived, what is still worth showing, what is being composed — so the
 * HUD behaviour is testable without a browser; `ChatOverlay` is the DOM
 * that renders it. Every cross-the-wire rule (audience, limits,
 * sanitization, delivery) lives in `src/shared/chat.ts`, so the page never
 * sanitizes differently from the relays. Lines are rendered with
 * `textContent`: chat text never becomes markup.
 */
import { CHAT_TEXT_MAX, chatAudienceOf, sanitizeChatText, type ChatAudience, type ChatWire } from '../shared/chat';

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

/** What Enter takes from the composition box: the audience the box was
 * opened for, and text the relays would accept. The sender identity is
 * the relay's business; a solo echo adds it locally. */
export interface ChatDraft {
  audience: ChatAudience;
  text: string;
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
   * draft and only switches audience; a fresh one starts empty. */
  openInput(audience: ChatAudience): void {
    this.composing = { audience, draft: this.composing?.draft ?? '' };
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
   * identically; an unusable line (empty or unknown audience) is refused
   * rather than half-shown.
   */
  append(chat: ChatWire & { at?: number }): ChatLine | undefined {
    const text = sanitizeChatText(chat.text);
    const audience = chatAudienceOf(chat.audience);
    if (!text || !audience) return undefined;
    const line: ChatLine = { seq: ++this.sequence, from: chat.from, audience, text,
      at: chat.at ?? performance.now() };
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
   * Enter: a sendable draft sends and closes the input; an empty one just
   * closes it, the reference's own dismiss. Returns what to send, if anything.
   */
  send(): ChatDraft | undefined {
    if (!this.composing) return undefined;
    const { audience, draft } = this.composing;
    this.composing = undefined;
    const text = sanitizeChatText(draft);
    return text ? { audience, text } : undefined;
  }
}

/** How a chat line names and colours its sender. */
export interface ChatPresence {
  name: string;
  color: string;
}

/** The DOM half: a translucent top-left feed plus the composition box that
 * Enter opens. While the box has focus no key reaches the game, and a click
 * elsewhere blurs it closed — a half-typed line never outlives its box. The
 * clock is injectable so expiry is testable; the page passes nothing. */
export class ChatOverlay {
  readonly feed = new ChatFeed();
  /** Names and colours per seat; replaceable by the host page per match. */
  presence: (seat: number) => ChatPresence = seat => ({ name: `Player ${seat}`, color: '#fae6d3' });

  private readonly lines = new Map<number, HTMLElement>();
  private readonly list: HTMLElement;
  private readonly entry: HTMLElement;
  private readonly audienceLabel: HTMLElement;
  private readonly input: HTMLInputElement;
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
    this.audienceLabel = document.createElement('span');
    this.audienceLabel.id = 'chat-audience';
    this.input = document.createElement('input') as HTMLInputElement;
    this.input.id = 'chat-input';
    this.input.maxLength = CHAT_TEXT_MAX;
    this.input.autocomplete = 'off';
    this.input.setAttribute('placeholder', 'Say something…');
    this.entry.append(this.audienceLabel, this.input);
    parent.append(this.list, this.entry);
    this.input.addEventListener('keydown', event => this.onKey(event));
    this.input.addEventListener('input', () => this.feed.setDraft(this.input.value));
    this.input.addEventListener('blur', () => { if (this.feed.open) this.close(); });
  }

  get composing(): boolean { return this.feed.open; }

  /** Show one routed (or solo-echoed) line. */
  show(chat: ChatWire & { at?: number }): void {
    this.feed.append({ ...chat, at: chat.at ?? this.now() });
    this.render();
  }

  /** Enter's composition box: `all` by default, `team` for Shift+Enter. */
  open(audience: ChatAudience): void {
    const wasOpen = this.feed.open;
    this.feed.openInput(audience);
    this.render();
    if (!wasOpen) {
      this.input.value = '';
      this.input.focus();
    }
  }

  close(): void {
    this.feed.close();
    this.render();
  }

  private onKey(event: KeyboardEvent): void {
    // While composing, no key is a game hotkey; the game itself keeps running.
    event.stopPropagation();
    if (event.key === 'Enter') {
      const draft = this.feed.send();
      if (draft) this.onSend(draft);
      this.render();
      event.preventDefault();
    } else if (event.key === 'Escape') {
      this.close();
      event.preventDefault();
    }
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
        const presence = this.presence(line.from);
        const name = document.createElement('span');
        name.className = 'chat-name';
        name.textContent = `${presence.name}:`;
        name.style.color = presence.color;
        if (line.audience === 'team') row.style.borderLeftColor = presence.color;
        const text = document.createElement('span');
        text.className = 'chat-text';
        text.textContent = line.text;
        row.append(name, text);
        this.lines.set(line.seq, row);
      }
      // Appending an existing element moves it: the DOM ends up in feed
      // order even when an expired line reappears over the open input.
      this.list.append(this.lines.get(line.seq)!);
    }
    this.entry.hidden = !this.feed.open;
    if (this.feed.open) this.audienceLabel.textContent = this.feed.audience === 'team' ? 'To allies:' : 'To everyone:';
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
