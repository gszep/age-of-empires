/**
 * Collapsible AoE2-themed "AI Mind / Prompt" drawer for live AI matches (#402).
 *
 * Hidden unless a live AI session is active on the shared host. Polls the
 * opt-in `/__match/ai/status` endpoint for privacy/fog-safe strategic reviews
 * and reasoning, and submits mid-game player prompts to `/__match/ai/prompt`.
 */
import './ai-mind.css';
import type { LiveAiMindSnapshot, LiveAiReviewEntry } from '../shared/live-mind';

export interface AiMindTransport {
  fetchStatus(): Promise<LiveAiMindSnapshot | undefined>;
  sendPrompt(text: string): Promise<{ ok: boolean; reason?: string }>;
}

const EXPANDED_POLL_MS = 1500;
const COLLAPSED_POLL_MS = 4000;

function formatGameTime(seconds: number | undefined): string {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds < 0) return '';
  const total = Math.floor(seconds);
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

function defaultTransport(): AiMindTransport {
  return {
    async fetchStatus() {
      const response = await fetch('/__match/ai/status', { cache: 'no-store' });
      if (response.status === 404) return undefined;
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return await response.json() as LiveAiMindSnapshot;
    },
    async sendPrompt(text: string) {
      const response = await fetch('/__match/ai/prompt', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text }),
      });
      const body = await response.json().catch(() => ({ ok: false, reason: `HTTP ${response.status}` })) as { ok?: boolean; reason?: string };
      return { ok: response.ok && body.ok === true, reason: body.reason };
    },
  };
}

export class AiMindDrawer {
  readonly element: HTMLElement;
  private readonly toggleButton: HTMLButtonElement;
  private readonly toggleModel: HTMLElement;
  private readonly toggleBadge: HTMLElement;
  private readonly panel: HTMLElement;
  private readonly meta: HTMLElement;
  private readonly planStrip: HTMLElement;
  private readonly feed: HTMLElement;
  private readonly pendingStrip: HTMLElement;
  private readonly form: HTMLFormElement;
  private readonly input: HTMLInputElement;
  private readonly sendButton: HTMLButtonElement;
  private readonly feedback: HTMLElement;

  private active = false;
  private expanded = false;
  private sending = false;
  private destroyed = false;
  private pollTimer?: number;
  private lastSnapshot?: LiveAiMindSnapshot;
  private lastSeenEntryId = 0;
  private lastRenderedSignature = '';

  constructor(
    parent: HTMLElement,
    private readonly transport: AiMindTransport = defaultTransport(),
    private readonly onSound: () => void = () => {},
  ) {
    const root = this.element = document.createElement('section');
    root.id = 'ai-mind-drawer';
    root.hidden = true;
    root.setAttribute('aria-label', 'Live AI Mind and Prompt');

    const toggleButton = this.toggleButton = document.createElement('button');
    toggleButton.type = 'button';
    toggleButton.className = 'ai-mind-toggle';
    toggleButton.setAttribute('aria-expanded', 'false');
    const dot = document.createElement('span');
    dot.className = 'ai-mind-dot';
    dot.setAttribute('aria-hidden', 'true');
    const toggleLabel = document.createElement('span');
    toggleLabel.textContent = 'AI Mind';
    const toggleModel = this.toggleModel = document.createElement('span');
    toggleModel.className = 'ai-mind-toggle-model';
    const toggleBadge = this.toggleBadge = document.createElement('span');
    toggleBadge.className = 'ai-mind-badge';
    toggleBadge.hidden = true;
    toggleButton.append(dot, toggleLabel, toggleModel, toggleBadge);

    const panel = this.panel = document.createElement('div');
    panel.className = 'ai-mind-panel';
    panel.hidden = true;

    const header = document.createElement('header');
    header.className = 'ai-mind-header';
    const titleGroup = document.createElement('div');
    titleGroup.className = 'ai-mind-title-group';
    const title = document.createElement('h3');
    title.className = 'ai-mind-title';
    title.textContent = 'AI Mind & Prompts';
    const meta = this.meta = document.createElement('div');
    meta.className = 'ai-mind-meta';
    meta.textContent = 'Connecting to live AI…';
    titleGroup.append(title, meta);
    const closeButton = document.createElement('button');
    closeButton.type = 'button';
    closeButton.className = 'ai-mind-close';
    closeButton.setAttribute('aria-label', 'Collapse AI Mind');
    closeButton.textContent = '×';
    header.append(titleGroup, closeButton);

    const planStrip = this.planStrip = document.createElement('div');
    planStrip.className = 'ai-mind-plan';
    planStrip.hidden = true;

    const feed = this.feed = document.createElement('div');
    feed.className = 'ai-mind-feed';
    feed.setAttribute('role', 'log');
    feed.setAttribute('aria-live', 'polite');
    const empty = document.createElement('div');
    empty.className = 'ai-mind-empty';
    empty.textContent = 'Waiting for the next AI review…';
    feed.appendChild(empty);

    const pendingStrip = this.pendingStrip = document.createElement('div');
    pendingStrip.className = 'ai-mind-pending';
    pendingStrip.hidden = true;

    const form = this.form = document.createElement('form');
    form.className = 'ai-mind-form';
    const input = this.input = document.createElement('input');
    input.type = 'text';
    input.className = 'ai-mind-input';
    input.maxLength = 500;
    input.autocomplete = 'off';
    input.placeholder = 'Send a directive to the AI (applied next review)…';
    const sendButton = this.sendButton = document.createElement('button');
    sendButton.type = 'submit';
    sendButton.className = 'ai-mind-send';
    sendButton.textContent = 'Send';
    form.append(input, sendButton);

    const feedback = this.feedback = document.createElement('div');
    feedback.className = 'ai-mind-feedback';
    feedback.hidden = true;
    feedback.setAttribute('role', 'status');

    panel.append(header, planStrip, feed, pendingStrip, form, feedback);
    root.append(toggleButton, panel);

    this.toggleButton.addEventListener('click', () => {
      this.onSound();
      this.setExpanded(!this.expanded);
    });
    closeButton.addEventListener('click', () => {
      this.onSound();
      this.setExpanded(false);
    });
    this.input.addEventListener('keydown', event => {
      if (event.key === 'Escape') {
        this.input.blur();
        event.preventDefault();
      }
      event.stopPropagation();
    });
    this.input.addEventListener('keyup', event => event.stopPropagation());
    this.input.addEventListener('keypress', event => event.stopPropagation());
    this.form.addEventListener('submit', event => {
      event.preventDefault();
      void this.submitPrompt();
    });

    parent.appendChild(root);
  }

  get isActive(): boolean { return this.active; }
  get isExpanded(): boolean { return this.expanded; }
  get snapshot(): LiveAiMindSnapshot | undefined { return this.lastSnapshot; }

  setActive(active: boolean): void {
    if (this.destroyed || this.active === active) return;
    this.active = active;
    this.element.hidden = !active;
    if (!active) {
      this.stopPolling();
      this.setExpanded(false);
      return;
    }
    void this.refresh();
    this.schedulePoll();
  }

  setExpanded(expanded: boolean): void {
    this.expanded = expanded;
    this.panel.hidden = !expanded;
    this.toggleButton.setAttribute('aria-expanded', String(expanded));
    if (expanded && this.lastSnapshot) {
      const latest = this.lastSnapshot.entries.at(-1)?.id ?? 0;
      this.lastSeenEntryId = Math.max(this.lastSeenEntryId, latest);
      this.updateBadge(this.lastSnapshot);
      this.feed.scrollTop = this.feed.scrollHeight;
    }
    if (this.active) {
      this.schedulePoll();
      if (expanded) void this.refresh();
    }
  }

  private stopPolling(): void {
    if (this.pollTimer !== undefined) {
      window.clearTimeout(this.pollTimer);
      this.pollTimer = undefined;
    }
  }

  private schedulePoll(): void {
    this.stopPolling();
    if (!this.active || this.destroyed) return;
    const delay = this.expanded ? EXPANDED_POLL_MS : COLLAPSED_POLL_MS;
    this.pollTimer = window.setTimeout(async () => {
      await this.refresh();
      this.schedulePoll();
    }, delay);
  }

  async refresh(): Promise<void> {
    if (!this.active || this.destroyed) return;
    try {
      const snapshot = await this.transport.fetchStatus();
      if (!snapshot || !snapshot.active) return;
      this.applySnapshot(snapshot);
    } catch {
      // Transient polling failures should not disrupt play.
    }
  }

  applySnapshot(snapshot: LiveAiMindSnapshot): void {
    this.lastSnapshot = snapshot;
    const state = snapshot.failureReason || snapshot.phase === 'failed'
      ? 'failed'
      : snapshot.reviewInFlight || snapshot.phase === 'requesting'
        ? 'thinking'
        : 'idle';
    this.element.dataset.state = state;

    const modelLabel = snapshot.modelID ?? 'Live AI';
    this.toggleModel.textContent = modelLabel;
    const strategyLabel = snapshot.strategy === 'grove' ? 'Grove' : snapshot.strategy === 'direct' ? 'Direct' : 'Live';
    const budget = snapshot.requestLimit > 0 ? `${snapshot.requestsUsed}/${snapshot.requestLimit} req` : `${snapshot.requestsUsed} req`;
    const statusWord = state === 'failed'
      ? `Failed (${snapshot.failureReason ?? 'error'})`
      : state === 'thinking'
        ? 'Thinking…'
        : 'Active';
    this.meta.textContent = `${snapshot.providerID ? `${snapshot.providerID}/` : ''}${modelLabel} · ${strategyLabel} · ${statusWord} · ${budget}`;

    if (this.expanded) {
      const latest = snapshot.entries.at(-1)?.id ?? 0;
      this.lastSeenEntryId = Math.max(this.lastSeenEntryId, latest);
    }
    this.updateBadge(snapshot);
    this.renderPlan(snapshot.currentPlan);
    this.renderPending(snapshot.pendingDirectives);
    this.renderEntries(snapshot.entries);
  }

  private updateBadge(snapshot: LiveAiMindSnapshot): void {
    const unread = this.expanded
      ? 0
      : snapshot.entries.filter(e => e.id > this.lastSeenEntryId && e.kind !== 'status').length;
    const pending = snapshot.pendingDirectives.length;
    const count = unread || pending;
    if (count > 0) {
      this.toggleBadge.hidden = false;
      this.toggleBadge.textContent = unread ? String(unread) : `${pending} queued`;
    } else {
      this.toggleBadge.hidden = true;
      this.toggleBadge.textContent = '';
    }
  }

  private renderPlan(plan: Record<string, unknown> | null): void {
    if (!plan) {
      this.planStrip.hidden = true;
      this.planStrip.textContent = '';
      return;
    }
    this.planStrip.hidden = false;
    this.planStrip.textContent = '';
    const keys: Array<[string, string]> = [
      ['stance', 'Stance'],
      ['development', 'Dev'],
      ['formation', 'Form'],
      ['workerCap', 'Vils'],
      ['wave', 'Wave'],
      ['scout', 'Scout'],
    ];
    for (const [key, label] of keys) {
      if (plan[key] === undefined) continue;
      const pill = document.createElement('span');
      pill.className = 'ai-mind-pill';
      pill.textContent = `${label}: ${String(plan[key])}`;
      this.planStrip.appendChild(pill);
    }
    if (plan.investSmith === true) {
      const pill = document.createElement('span');
      pill.className = 'ai-mind-pill';
      pill.textContent = 'Smith';
      this.planStrip.appendChild(pill);
    }
    if (plan.gatherStone === true) {
      const pill = document.createElement('span');
      pill.className = 'ai-mind-pill';
      pill.textContent = 'Stone';
      this.planStrip.appendChild(pill);
    }
  }

  private renderPending(pending: LiveAiMindSnapshot['pendingDirectives']): void {
    if (!pending.length) {
      this.pendingStrip.hidden = true;
      this.pendingStrip.textContent = '';
      return;
    }
    this.pendingStrip.hidden = false;
    this.pendingStrip.textContent = '';
    for (const item of pending) {
      const row = document.createElement('div');
      row.textContent = `Queued (${item.sender}): ${item.text}`;
      this.pendingStrip.appendChild(row);
    }
  }

  private renderEntries(entries: LiveAiReviewEntry[]): void {
    const signature = entries.map(e => `${e.id}:${e.kind}:${e.summary ?? ''}:${e.thinking?.length ?? 0}`).join('|');
    if (signature === this.lastRenderedSignature) return;
    this.lastRenderedSignature = signature;

    const wasNearBottom = this.feed.scrollHeight - this.feed.scrollTop - this.feed.clientHeight < 28;
    this.feed.textContent = '';
    if (!entries.length) {
      const empty = document.createElement('div');
      empty.className = 'ai-mind-empty';
      empty.textContent = 'Waiting for the next AI review…';
      this.feed.appendChild(empty);
      return;
    }
    for (const entry of entries) {
      const card = document.createElement('article');
      card.className = 'ai-mind-entry';
      card.dataset.kind = entry.kind;

      const head = document.createElement('div');
      head.className = 'ai-mind-entry-head';
      const label = document.createElement('span');
      label.textContent = entry.event
        ?? (entry.kind === 'review-result' ? 'Order accepted'
          : entry.kind === 'review-rejected' ? 'Order rejected'
          : entry.kind === 'review-failed' ? 'Review failed'
          : entry.kind === 'review-start' ? 'Review started'
          : 'Status');
      const timing = document.createElement('span');
      const parts: string[] = [];
      const gameTime = formatGameTime(entry.gameTime);
      if (gameTime) parts.push(gameTime);
      if (entry.durationMs !== undefined) parts.push(`${(entry.durationMs / 1000).toFixed(1)}s`);
      timing.textContent = parts.join(' · ');
      head.append(label, timing);
      card.appendChild(head);

      if (entry.summary) {
        const summary = document.createElement('div');
        summary.className = 'ai-mind-entry-summary';
        summary.textContent = entry.summary;
        card.appendChild(summary);
      }

      if (entry.thinking) {
        const thinking = document.createElement('div');
        thinking.className = 'ai-mind-thinking';
        thinking.textContent = entry.thinking;
        card.appendChild(thinking);
      }

      this.feed.appendChild(card);
    }
    if (wasNearBottom) this.feed.scrollTop = this.feed.scrollHeight;
  }

  async submitPrompt(): Promise<boolean> {
    if (this.sending || !this.active) return false;
    const text = this.input.value.trim();
    if (!text) return false;
    this.sending = true;
    this.sendButton.disabled = true;
    this.setFeedback('Sending directive…', false);
    try {
      const result = await this.transport.sendPrompt(text);
      if (!result.ok) {
        this.setFeedback(result.reason ?? 'Could not queue directive', true);
        return false;
      }
      this.input.value = '';
      this.setFeedback('Queued for the next AI review.', false);
      await this.refresh();
      return true;
    } catch {
      this.setFeedback('Failed to reach live AI host', true);
      return false;
    } finally {
      this.sending = false;
      this.sendButton.disabled = false;
    }
  }

  private setFeedback(text: string, isError: boolean): void {
    this.feedback.hidden = !text;
    this.feedback.dataset.error = String(isError);
    this.feedback.textContent = text;
  }

  destroy(): void {
    this.destroyed = true;
    this.stopPolling();
    this.element.remove();
  }
}
