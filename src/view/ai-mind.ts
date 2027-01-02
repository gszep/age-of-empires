/**
 * Collapsible AoE2:DE-themed "AI Mind / Prompt" drawer for live AI matches (#402, #457).
 *
 * Hidden unless a live AI session is active on the shared host. Polls the
 * opt-in `/__match/ai/status` endpoint for privacy/fog-safe strategic reviews,
 * multi-seat LLM commander tabs, active JS skill library telemetry, skill
 * evolution logs, and submits mid-game player prompts to `/__match/ai/prompt`.
 */
import './ai-mind.css';
import type { LiveAiMindSnapshot, LiveAiReviewEntry } from '../shared/live-mind';
import type { PlayerId } from '../sim/types';

export interface LiveAiSkillSummary {
  id: string;
  name: string;
  version: number;
  author?: 'builtin' | 'llm';
  invocations: number;
  avgMs: number;
  errors: number;
  description?: string;
}

export type LiveAiSkillEventAction =
  | 'compose'
  | 'author_skill'
  | 'improve_skill'
  | 'verify_failed';

export interface LiveAiSkillEvent {
  gameTime: number;
  action: LiveAiSkillEventAction;
  skillId?: string;
  version?: number;
  summary: string;
}

/** Per-seat live AI Mind payload (backward-compatible superset of `LiveAiMindSnapshot`). */
export interface LiveAiMindSeatSnapshot extends LiveAiMindSnapshot {
  playerName?: string;
  civ?: string;
  relation?: 'ally' | 'enemy' | 'self' | 'neutral';
}

/** Multi-seat or single-seat payload returned by `/__match/ai/status`. */
export interface ExtendedLiveAiMindSnapshot extends Omit<LiveAiMindSeatSnapshot, 'seats'> {
  activeSeat?: number;
  seats?: Partial<Record<number, LiveAiMindSeatSnapshot>>;
}

export interface AiMindTransport {
  fetchStatus(seat?: number): Promise<ExtendedLiveAiMindSnapshot | undefined>;
  sendPrompt(text: string, seat?: number): Promise<{ ok: boolean; reason?: string }>;
}

export interface QuickCoachingAction {
  readonly id: string;
  readonly label: string;
  readonly prompt: string;
}

export const QUICK_COACHING_ACTIONS: readonly QuickCoachingAction[] = [
  {
    id: 'defend-base',
    label: 'Defend My Base',
    prompt: 'Defend my base immediately — pull military back to protect villagers and Town Center.',
  },
  {
    id: 'push-flare',
    label: 'Push Flare',
    prompt: 'Push together on my flare target now with main army.',
  },
  {
    id: 'send-wood',
    label: 'Send Wood',
    prompt: 'Tribute spare wood to allies if you have a Market and surplus wood.',
  },
  {
    id: 'author-counter',
    label: 'Author Counter Skill',
    prompt: 'Analyze enemy unit composition and author or improve a JS counter skill.',
  },
];

const EXPANDED_POLL_MS = 1500;
const COLLAPSED_POLL_MS = 4000;

function formatGameTime(seconds: number | undefined): string {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds < 0) return '';
  const total = Math.floor(seconds);
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

export function formatCivLabel(civ: string | undefined): string {
  if (!civ) return '';
  const trimmed = civ.trim();
  if (!trimmed) return '';
  const lower = trimmed.toLowerCase();
  if (lower === 'inca' || lower === 'incas') return 'Inca';
  if (lower === 'britons' || lower === 'briton') return 'Britons';
  if (trimmed !== lower) return trimmed;
  return lower.split(/[-_\s]+/).filter(Boolean).map(w => w[0].toUpperCase() + w.slice(1)).join(' ');
}

export function formatSeatTabLabel(seatId: number, seat: LiveAiMindSeatSnapshot): string {
  const parts: string[] = [`Seat ${seatId}`];
  const civ = formatCivLabel(seat.civilization ?? seat.civ);
  if (civ) parts.push(civ);
  if (seat.ally === true || seat.relation === 'ally') parts.push('Ally');
  return parts.join(' · ');
}

export function formatAiStrategyLabel(strategy: string | undefined, hasSkills = false): string {
  if (!strategy) return hasSkills ? 'Skill Coder' : 'Live';
  const norm = strategy.trim().toLowerCase();
  if (norm === 'grove') return 'Grove';
  if (norm === 'direct') return 'Direct';
  if (norm === 'skill-coder' || norm === 'skill_coder' || norm === 'skills' || norm === 'skill-library') {
    return 'Skill Coder';
  }
  if (norm === 'custom') return hasSkills ? 'Skill Coder' : 'Live';
  return norm.split(/[-_\s]+/).filter(Boolean).map(w => w[0].toUpperCase() + w.slice(1)).join(' ');
}

function formatSkillAvgMs(avgMs: number): string {
  if (!Number.isFinite(avgMs) || avgMs < 0) return '0ms';
  return avgMs < 10 ? `${avgMs.toFixed(1)}ms` : `${Math.round(avgMs)}ms`;
}

function formatSkillEventAction(action: LiveAiSkillEventAction): string {
  switch (action) {
    case 'author_skill': return 'Authored';
    case 'improve_skill': return 'Improved';
    case 'compose': return 'Composed';
    case 'verify_failed': return 'Verify Failed';
  }
}

function seatStateOf(snapshot: LiveAiMindSnapshot): 'idle' | 'thinking' | 'failed' {
  if (snapshot.failureReason || snapshot.phase === 'failed') return 'failed';
  if (snapshot.reviewInFlight || snapshot.phase === 'requesting') return 'thinking';
  return 'idle';
}

function defaultTransport(): AiMindTransport {
  return {
    async fetchStatus(seat?: number) {
      const url = seat !== undefined
        ? `/__match/ai/status?seat=${encodeURIComponent(String(seat))}`
        : '/__match/ai/status';
      const response = await fetch(url, { cache: 'no-store' });
      if (response.status === 404) return undefined;
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return await response.json() as ExtendedLiveAiMindSnapshot;
    },
    async sendPrompt(text: string, seat?: number) {
      const payload = seat !== undefined ? { text, seat } : { text };
      const response = await fetch('/__match/ai/prompt', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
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
  private readonly seatTabs: HTMLElement;
  private readonly planStrip: HTMLElement;
  private readonly skillsSection: HTMLElement;
  private readonly skillsSummary: HTMLElement;
  private readonly skillChips: HTMLElement;
  private readonly evolutionWrap: HTMLElement;
  private readonly evolutionToggle: HTMLButtonElement;
  private readonly evolutionChevron: HTMLElement;
  private readonly evolutionCount: HTMLElement;
  private readonly evolutionList: HTMLElement;
  private readonly feed: HTMLElement;
  private readonly pendingStrip: HTMLElement;
  private readonly quickActions: HTMLElement;
  private readonly quickButtons: HTMLButtonElement[] = [];
  private readonly form: HTMLFormElement;
  private readonly input: HTMLInputElement;
  private readonly sendButton: HTMLButtonElement;
  private readonly feedback: HTMLElement;

  private active = false;
  private expanded = false;
  private evolutionExpanded = true;
  private sending = false;
  private destroyed = false;
  private pollTimer?: number;
  private lastSnapshot?: ExtendedLiveAiMindSnapshot;
  private seatOrder: number[] = [];
  private seatSnapshots = new Map<number, LiveAiMindSeatSnapshot>();
  private selectedSeat?: number;
  private lastSeenEntryBySeat = new Map<number, number>();
  private lastRenderedSignature = '';
  private lastRenderedSkillsSignature = '';
  private lastRenderedSeatsSignature = '';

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
    toggleLabel.className = 'ai-mind-toggle-label';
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

    const seatTabs = this.seatTabs = document.createElement('div');
    seatTabs.className = 'ai-mind-seats';
    seatTabs.setAttribute('role', 'tablist');
    seatTabs.setAttribute('aria-label', 'Active LLM seats');
    seatTabs.hidden = true;

    const planStrip = this.planStrip = document.createElement('div');
    planStrip.className = 'ai-mind-plan';
    planStrip.hidden = true;

    const skillsSection = this.skillsSection = document.createElement('section');
    skillsSection.className = 'ai-mind-skills';
    skillsSection.setAttribute('aria-label', 'Active JS Skill Library');
    skillsSection.hidden = true;

    const skillsHead = document.createElement('div');
    skillsHead.className = 'ai-mind-skills-head';
    const skillsTitle = document.createElement('span');
    skillsTitle.className = 'ai-mind-skills-title';
    skillsTitle.textContent = 'JS Skill Library';
    const skillsSummary = this.skillsSummary = document.createElement('span');
    skillsSummary.className = 'ai-mind-skills-summary';
    skillsHead.append(skillsTitle, skillsSummary);

    const skillChips = this.skillChips = document.createElement('div');
    skillChips.className = 'ai-mind-skill-chips';
    skillChips.hidden = true;

    const evolutionWrap = this.evolutionWrap = document.createElement('div');
    evolutionWrap.className = 'ai-mind-evolution';
    evolutionWrap.hidden = true;

    const evolutionToggle = this.evolutionToggle = document.createElement('button');
    evolutionToggle.type = 'button';
    evolutionToggle.className = 'ai-mind-evolution-toggle';
    evolutionToggle.setAttribute('aria-expanded', 'true');
    const evolutionChevron = this.evolutionChevron = document.createElement('span');
    evolutionChevron.className = 'ai-mind-evolution-chevron';
    evolutionChevron.setAttribute('aria-hidden', 'true');
    evolutionChevron.textContent = '▾';
    const evolutionLabel = document.createElement('span');
    evolutionLabel.className = 'ai-mind-evolution-label';
    evolutionLabel.textContent = 'Skill Evolution Log';
    const evolutionCount = this.evolutionCount = document.createElement('span');
    evolutionCount.className = 'ai-mind-evolution-count';
    evolutionToggle.append(evolutionChevron, evolutionLabel, evolutionCount);

    const evolutionList = this.evolutionList = document.createElement('div');
    evolutionList.className = 'ai-mind-evolution-list';
    evolutionList.setAttribute('role', 'log');
    evolutionList.setAttribute('aria-label', 'Skill evolution events');
    evolutionWrap.append(evolutionToggle, evolutionList);

    skillsSection.append(skillsHead, skillChips, evolutionWrap);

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

    const quickActions = this.quickActions = document.createElement('div');
    quickActions.className = 'ai-mind-quick-actions';
    quickActions.setAttribute('role', 'group');
    quickActions.setAttribute('aria-label', 'Quick coaching directives');
    for (const action of QUICK_COACHING_ACTIONS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ai-mind-quick-btn';
      btn.dataset.quickAction = action.id;
      btn.setAttribute('title', action.prompt);
      btn.textContent = action.label;
      btn.addEventListener('click', () => {
        this.onSound();
        void this.triggerQuickCoaching(action.prompt);
      });
      this.quickButtons.push(btn);
      quickActions.appendChild(btn);
    }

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

    const body = document.createElement('div');
    body.className = 'ai-mind-body';
    body.append(planStrip, skillsSection, feed);

    panel.append(header, seatTabs, body, pendingStrip, quickActions, form, feedback);
    root.append(toggleButton, panel);

    this.toggleButton.addEventListener('click', () => {
      this.onSound();
      this.setExpanded(!this.expanded);
    });
    closeButton.addEventListener('click', () => {
      this.onSound();
      this.setExpanded(false);
    });
    evolutionToggle.addEventListener('click', () => {
      this.onSound();
      this.setEvolutionExpanded(!this.evolutionExpanded);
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
  get isEvolutionExpanded(): boolean { return this.evolutionExpanded; }
  get snapshot(): ExtendedLiveAiMindSnapshot | undefined { return this.lastSnapshot; }
  get selectedSeatId(): number | undefined { return this.selectedSeat; }
  get availableSeats(): number[] { return [...this.seatOrder]; }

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
    if (expanded) {
      const view = this.currentSeatSnapshot();
      if (view) {
        this.markSeatSeen(this.activeSeatKey(), view);
        this.updateBadge();
        this.renderSeatTabs();
        this.feed.scrollTop = this.feed.scrollHeight;
      }
    }
    if (this.active) {
      this.schedulePoll();
      if (expanded) void this.refresh();
    }
  }

  setEvolutionExpanded(expanded: boolean): void {
    this.evolutionExpanded = expanded;
    this.evolutionToggle.setAttribute('aria-expanded', String(expanded));
    this.evolutionChevron.textContent = expanded ? '▾' : '▸';
    this.evolutionList.hidden = !expanded;
  }

  selectSeat(seatId: number): void {
    if (this.seatOrder.length > 1 && !this.seatSnapshots.has(seatId)) return;
    this.selectedSeat = seatId;
    this.lastRenderedSignature = '';
    this.lastRenderedSkillsSignature = '';
    this.lastRenderedSeatsSignature = '';
    this.setFeedback('', false);
    const view = this.currentSeatSnapshot();
    if (view) this.renderActiveView(view);
    if (this.active) void this.refresh();
  }

  async triggerQuickCoaching(prompt: string): Promise<boolean> {
    if (this.sending || !this.active) return false;
    this.input.value = prompt;
    return this.submitPrompt();
  }

  private activeSeatKey(): number {
    return this.selectedSeat ?? 0;
  }

  private currentSeatSnapshot(): LiveAiMindSeatSnapshot | undefined {
    if (this.seatOrder.length > 1 && this.selectedSeat !== undefined) {
      return this.seatSnapshots.get(this.selectedSeat);
    }
    if (this.lastSnapshot?.seats) {
      const firstActive = Object.values(this.lastSnapshot.seats).find(s => s && s.active !== false);
      if (firstActive) return firstActive;
    }
    return this.lastSnapshot;
  }

  private markSeatSeen(seatKey: number, snapshot: LiveAiMindSnapshot): void {
    const latest = snapshot.entries.at(-1)?.id ?? 0;
    const prev = this.lastSeenEntryBySeat.get(seatKey) ?? 0;
    this.lastSeenEntryBySeat.set(seatKey, Math.max(prev, latest));
  }

  private unreadCountFor(seatKey: number, snapshot: LiveAiMindSnapshot): number {
    const seen = this.lastSeenEntryBySeat.get(seatKey) ?? 0;
    return snapshot.entries.filter(e => e.id > seen && e.kind !== 'status').length;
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
      const requestedSeat = this.selectedSeat;
      const snapshot = requestedSeat !== undefined
        ? await this.transport.fetchStatus(requestedSeat)
        : await this.transport.fetchStatus();
      if (!snapshot) return;
      const hasActiveSeat = snapshot.seats
        ? Object.values(snapshot.seats).some(s => s && s.active !== false)
        : false;
      if (!snapshot.active && !hasActiveSeat) return;
      this.applySnapshot(snapshot, requestedSeat);
    } catch {
      // Transient polling failures should not disrupt play.
    }
  }

  applySnapshot(snapshot: ExtendedLiveAiMindSnapshot, requestedSeat?: number): void {
    this.lastSnapshot = snapshot;

    if (snapshot.seats) {
      const incoming = Object.entries(snapshot.seats)
        .flatMap(([key, seatSnap]): Array<[number, LiveAiMindSeatSnapshot]> => {
          if (!seatSnap || seatSnap.active === false) return [];
          const id = seatSnap.seat ?? Number(key);
          return Number.isFinite(id) ? [[id, seatSnap]] : [];
        })
        .sort((a, b) => a[0] - b[0]);

      if (incoming.length > 1) {
        this.seatOrder = incoming.map(([id]) => id);
        this.seatSnapshots.clear();
        for (const [id, seatSnap] of incoming) {
          this.seatSnapshots.set(id, { ...seatSnap, seat: id as PlayerId });
        }
        if (this.selectedSeat === undefined || !this.seatSnapshots.has(this.selectedSeat)) {
          this.selectedSeat = snapshot.activeSeat !== undefined && this.seatSnapshots.has(snapshot.activeSeat)
            ? snapshot.activeSeat
            : this.seatOrder[0];
        }
      } else {
        this.seatOrder = [];
        this.seatSnapshots.clear();
        this.selectedSeat = undefined;
      }
    } else if (this.seatOrder.length > 1 && (snapshot.seat !== undefined || requestedSeat !== undefined)) {
      const targetSeat = snapshot.seat ?? requestedSeat!;
      const existing = this.seatSnapshots.get(targetSeat);
      if (existing) {
        this.seatSnapshots.set(targetSeat, { ...existing, ...snapshot, seat: targetSeat as PlayerId });
      }
    } else {
      this.seatOrder = [];
      this.seatSnapshots.clear();
      this.selectedSeat = undefined;
    }

    const view = this.currentSeatSnapshot();
    if (!view) return;
    this.renderActiveView(view);
  }

  private renderActiveView(view: LiveAiMindSeatSnapshot): void {
    const state = seatStateOf(view);
    this.element.dataset.state = state;

    const modelLabel = view.modelID ?? 'Live AI';
    this.toggleModel.textContent = this.seatOrder.length > 1
      ? `${this.seatOrder.length} Seats · ${modelLabel}`
      : modelLabel;

    const hasSkills = Boolean((view.activeSkills && view.activeSkills.length > 0)
      || (view.skillEvents && view.skillEvents.length > 0));
    const strategyLabel = formatAiStrategyLabel(view.strategy, hasSkills);
    const budget = view.requestLimit > 0 ? `${view.requestsUsed}/${view.requestLimit} req` : `${view.requestsUsed} req`;
    const statusWord = state === 'failed'
      ? `Failed (${view.failureReason ?? 'error'})`
      : state === 'thinking'
        ? 'Thinking…'
        : 'Active';
    const seatPrefix = this.seatOrder.length > 1 && this.selectedSeat !== undefined
      ? `${formatSeatTabLabel(this.selectedSeat, view)} · `
      : '';
    this.meta.textContent = `${seatPrefix}${view.providerID ? `${view.providerID}/` : ''}${modelLabel} · ${strategyLabel} · ${statusWord} · ${budget}`;

    this.input.placeholder = this.seatOrder.length > 1 && this.selectedSeat !== undefined
      ? `Coach ${formatSeatTabLabel(this.selectedSeat, view)} (applied next review)…`
      : 'Send a directive to the AI (applied next review)…';

    if (this.expanded) {
      this.markSeatSeen(this.activeSeatKey(), view);
    }

    this.renderSeatTabs();
    this.updateBadge();
    this.renderPlan(view.currentPlan);
    this.renderSkills(view.activeSkills, view.skillEvents);
    this.renderPending(view.pendingDirectives);
    this.renderEntries(view.entries);
  }

  private renderSeatTabs(): void {
    if (this.seatOrder.length <= 1) {
      this.seatTabs.hidden = true;
      if (this.lastRenderedSeatsSignature) {
        this.seatTabs.textContent = '';
        this.lastRenderedSeatsSignature = '';
      }
      return;
    }

    const signature = this.seatOrder.map(id => {
      const snap = this.seatSnapshots.get(id)!;
      const unread = this.selectedSeat === id ? 0 : this.unreadCountFor(id, snap);
      return `${id}:${this.selectedSeat === id ? '1' : '0'}:${formatSeatTabLabel(id, snap)}:${seatStateOf(snap)}:${unread}`;
    }).join('|');
    if (signature === this.lastRenderedSeatsSignature) return;
    this.lastRenderedSeatsSignature = signature;

    this.seatTabs.hidden = false;
    this.seatTabs.textContent = '';

    for (const id of this.seatOrder) {
      const snap = this.seatSnapshots.get(id);
      if (!snap) continue;
      const selected = this.selectedSeat === id;
      const state = seatStateOf(snap);
      const isAlly = snap.ally === true || snap.relation === 'ally';

      const tab = document.createElement('button');
      tab.type = 'button';
      tab.className = 'ai-mind-seat-tab';
      tab.setAttribute('role', 'tab');
      tab.setAttribute('aria-selected', String(selected));
      tab.dataset.seat = String(id);
      tab.dataset.state = state;
      tab.dataset.relation = isAlly ? 'ally' : (snap.relation ?? 'opponent');

      const swatch = document.createElement('span');
      swatch.className = 'ai-mind-seat-swatch';
      swatch.dataset.seat = String(id);
      swatch.setAttribute('aria-hidden', 'true');

      const label = document.createElement('span');
      label.className = 'ai-mind-seat-label';
      label.textContent = formatSeatTabLabel(id, snap);

      tab.append(swatch, label);

      const unread = selected ? 0 : this.unreadCountFor(id, snap);
      if (unread > 0) {
        const count = document.createElement('span');
        count.className = 'ai-mind-seat-unread';
        count.textContent = String(unread);
        tab.appendChild(count);
      }

      tab.addEventListener('click', () => {
        if (this.selectedSeat === id) return;
        this.onSound();
        this.selectSeat(id);
      });
      this.seatTabs.appendChild(tab);
    }
  }

  private updateBadge(): void {
    let unread = 0;
    let pending = 0;
    if (this.seatOrder.length > 1) {
      for (const id of this.seatOrder) {
        const snap = this.seatSnapshots.get(id);
        if (!snap) continue;
        if (!this.expanded) unread += this.unreadCountFor(id, snap);
        pending += snap.pendingDirectives.length;
      }
    } else {
      const view = this.currentSeatSnapshot();
      if (view) {
        unread = this.expanded ? 0 : this.unreadCountFor(0, view);
        pending = view.pendingDirectives.length;
      }
    }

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

  private renderSkills(
    skills: readonly LiveAiSkillSummary[] | undefined,
    events: readonly LiveAiSkillEvent[] | undefined,
  ): void {
    const activeSkills = skills ?? [];
    const skillEvents = events ?? [];
    if (activeSkills.length === 0 && skillEvents.length === 0) {
      this.skillsSection.hidden = true;
      if (this.lastRenderedSkillsSignature) {
        this.skillChips.textContent = '';
        this.evolutionList.textContent = '';
        this.lastRenderedSkillsSignature = '';
      }
      return;
    }

    const signature = [
      String(this.activeSeatKey()),
      ...activeSkills.map(s => `${s.id}@${s.version}:${s.author ?? 'builtin'}:${s.invocations}:${s.avgMs}:${s.errors}:${s.description ?? ''}`),
      'EV',
      ...skillEvents.map(e => `${e.gameTime}:${e.action}:${e.skillId ?? ''}:${e.version ?? ''}:${e.summary}`),
    ].join('|');

    this.skillsSection.hidden = false;
    if (signature === this.lastRenderedSkillsSignature) return;
    this.lastRenderedSkillsSignature = signature;

    const llmCount = activeSkills.filter(s => s.author === 'llm').length;
    const summaryParts: string[] = [];
    if (activeSkills.length > 0) summaryParts.push(`${activeSkills.length} active`);
    if (llmCount > 0) summaryParts.push(`${llmCount} LLM-authored`);
    this.skillsSummary.textContent = summaryParts.join(' · ');

    if (activeSkills.length > 0) {
      this.skillChips.hidden = false;
      this.skillChips.textContent = '';
      for (const skill of activeSkills) {
        const isLlm = skill.author === 'llm';
        const hasErrors = skill.errors > 0;
        const chip = document.createElement('div');
        chip.className = 'ai-mind-skill-chip';
        chip.dataset.skillId = skill.id;
        chip.dataset.author = isLlm ? 'llm' : 'builtin';
        chip.dataset.hasErrors = String(hasErrors);
        if (skill.description) chip.setAttribute('title', skill.description);

        const topRow = document.createElement('div');
        topRow.className = 'ai-mind-skill-top';

        const nameEl = document.createElement('span');
        nameEl.className = 'ai-mind-skill-name';
        nameEl.textContent = skill.name;

        const verEl = document.createElement('span');
        verEl.className = 'ai-mind-skill-ver';
        verEl.textContent = `v${skill.version}`;

        topRow.append(nameEl, verEl);
        chip.appendChild(topRow);

        const metricsRow = document.createElement('div');
        metricsRow.className = 'ai-mind-skill-metrics';

        const originEl = document.createElement('span');
        originEl.className = 'ai-mind-skill-origin';
        originEl.dataset.author = isLlm ? 'llm' : 'builtin';
        originEl.textContent = isLlm ? 'LLM-Authored' : 'Core';

        const statsEl = document.createElement('span');
        statsEl.className = 'ai-mind-skill-stats';

        const avgEl = document.createElement('span');
        avgEl.className = 'ai-mind-skill-metric';
        avgEl.textContent = formatSkillAvgMs(skill.avgMs);

        const invEl = document.createElement('span');
        invEl.className = 'ai-mind-skill-metric';
        invEl.textContent = `${skill.invocations}×`;

        const errEl = document.createElement('span');
        errEl.className = 'ai-mind-skill-errors';
        errEl.dataset.errors = hasErrors ? 'warn' : 'ok';
        errEl.textContent = hasErrors ? `⚠ ${skill.errors} err` : '0 err';

        statsEl.append(avgEl, invEl, errEl);
        metricsRow.append(originEl, statsEl);
        chip.appendChild(metricsRow);

        if (skill.description) {
          const descEl = document.createElement('div');
          descEl.className = 'ai-mind-skill-desc';
          descEl.textContent = skill.description;
          chip.appendChild(descEl);
        }

        this.skillChips.appendChild(chip);
      }
    } else {
      this.skillChips.hidden = true;
      this.skillChips.textContent = '';
    }

    if (skillEvents.length > 0) {
      this.evolutionWrap.hidden = false;
      this.evolutionCount.textContent = `${skillEvents.length}`;
      this.evolutionToggle.setAttribute('aria-expanded', String(this.evolutionExpanded));
      this.evolutionChevron.textContent = this.evolutionExpanded ? '▾' : '▸';
      this.evolutionList.hidden = !this.evolutionExpanded;
      this.evolutionList.textContent = '';

      // Show newest skill evolution events first so newly authored/verified skills stay prominent.
      const ordered = [...skillEvents].reverse();
      for (const ev of ordered) {
        const row = document.createElement('div');
        row.className = 'ai-mind-skill-event';
        row.dataset.action = ev.action;

        const head = document.createElement('div');
        head.className = 'ai-mind-skill-event-head';

        const badge = document.createElement('span');
        badge.className = 'ai-mind-skill-action';
        badge.dataset.action = ev.action;
        badge.textContent = formatSkillEventAction(ev.action);
        head.appendChild(badge);

        if (ev.skillId) {
          const ref = document.createElement('span');
          ref.className = 'ai-mind-skill-event-ref';
          ref.textContent = ev.version !== undefined ? `${ev.skillId} v${ev.version}` : ev.skillId;
          head.appendChild(ref);
        }

        const timeEl = document.createElement('span');
        timeEl.className = 'ai-mind-skill-event-time';
        timeEl.textContent = formatGameTime(ev.gameTime);
        head.appendChild(timeEl);

        const summary = document.createElement('div');
        summary.className = 'ai-mind-skill-event-summary';
        summary.textContent = ev.summary;

        row.append(head, summary);
        this.evolutionList.appendChild(row);
      }
    } else {
      this.evolutionWrap.hidden = true;
      this.evolutionList.textContent = '';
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
    const signature = `${this.activeSeatKey()}|`
      + entries.map(e => `${e.id}:${e.kind}:${e.summary ?? ''}:${e.thinking?.length ?? 0}`).join('|');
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

  private setControlsDisabled(disabled: boolean): void {
    this.sendButton.disabled = disabled;
    for (const btn of this.quickButtons) btn.disabled = disabled;
  }

  async submitPrompt(): Promise<boolean> {
    if (this.sending || !this.active) return false;
    const text = this.input.value.trim();
    if (!text) return false;
    this.sending = true;
    this.setControlsDisabled(true);
    this.setFeedback('Sending directive…', false);
    try {
      const targetSeat = this.selectedSeat;
      const result = targetSeat !== undefined
        ? await this.transport.sendPrompt(text, targetSeat)
        : await this.transport.sendPrompt(text);
      if (!result.ok) {
        this.setFeedback(result.reason ?? 'Could not queue directive', true);
        return false;
      }
      this.input.value = '';
      this.setFeedback(
        targetSeat !== undefined
          ? `Queued for Seat ${targetSeat} (applied next review).`
          : 'Queued for the next AI review.',
        false,
      );
      await this.refresh();
      return true;
    } catch {
      this.setFeedback('Failed to reach live AI host', true);
      return false;
    } finally {
      this.sending = false;
      this.setControlsDisabled(false);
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
