/**
 * Privacy- and fog-safe telemetry ring buffer and mid-game player directive
 * queue for live AI matches (#402).
 *
 * This module sits strictly outside authoritative simulation state, tick
 * streams, and replay checksums. It records sanitized strategic reviews,
 * model reasoning/thinking excerpts, and player directives queued for the
 * next live AI review turn.
 */
import type { PlayerId } from '../sim/types';
import type { LiveControllerStatus } from './live-controller';

export const DEFAULT_MAX_LOG_ENTRIES = 50;
export const DEFAULT_MAX_PENDING_DIRECTIVES = 8;
export const DEFAULT_MAX_DIRECTIVE_LENGTH = 500;
export const DEFAULT_MAX_THINKING_CHARS = 16000;
export const DEFAULT_MAX_TRACE_CHARS = 32000;

export type LiveAiLogKind =
  | 'review-start'
  | 'review-result'
  | 'review-rejected'
  | 'review-failed'
  | 'directive-queued'
  | 'directive-requeued'
  | 'directive-lost'
  | 'status';

export interface LiveAiReviewEntry {
  id: number;
  at: number;
  gameTime?: number;
  tick?: number;
  kind: LiveAiLogKind;
  event?: string;
  summary?: string;
  prompt?: string;
  thinking?: string;
  rawReply?: string;
  plan?: Record<string, unknown>;
  directives?: string[];
  durationMs?: number;
  status?: 'accepted' | 'rejected' | 'failed';
  errorCode?: string;
  skillEvents?: LiveAiSkillEvent[];
}

export interface QueuedDirective {
  id: number;
  at: number;
  text: string;
  sender: string;
}

export type LiveAiMindStrategy = 'grove' | 'direct' | 'skills' | 'custom';

export interface LiveAiActiveSkillSummary {
  id: string;
  name: string;
  version: number;
  author?: 'builtin' | 'llm';
  invocations: number;
  avgMs: number;
  errors: number;
  description?: string;
}

export interface LiveAiSkillEvent {
  gameTime: number;
  action: 'compose' | 'author_skill' | 'improve_skill' | 'verify_failed';
  skillId?: string;
  version?: number;
  summary: string;
}

export interface LiveAiSkillTelemetry {
  activeSkills?: LiveAiActiveSkillSummary[];
  skillLibraryCount?: number;
  lastSkillEvent?: string;
  skillEvents?: LiveAiSkillEvent[];
}

export interface LiveAiMindSnapshot {
  active: boolean;
  /** Seat ID this snapshot belongs to when hosted in multi-seat mode (#457). */
  seat?: PlayerId;
  /** Optional civilization key for this seat (e.g. 'britons' | 'incas'). */
  civilization?: string;
  /** Optional team index for team/co-op matches. */
  team?: number;
  /** True when this live seat is allied with host Seat 1 in a team/co-op match (#457). */
  ally?: boolean;
  strategy: LiveAiMindStrategy | (string & {});
  providerID?: string;
  modelID?: string;
  phase: string;
  reviewInFlight: boolean;
  reviewStartedAt?: number;
  requestsUsed: number;
  requestLimit: number;
  reviewsAccepted: number;
  reviewsRejected: number;
  currentPlan: Record<string, unknown> | null;
  pendingDirectives: QueuedDirective[];
  entries: LiveAiReviewEntry[];
  failureReason: string | null;
  /** Optional active JS skill metrics for skill-driven commanders (#457). */
  activeSkills?: LiveAiActiveSkillSummary[];
  /** Total verified skills available in this seat's SkillLibrary (#457). */
  skillLibraryCount?: number;
  /** Summary of the most recent skill library mutation or compose event (#457). */
  lastSkillEvent?: string;
  /** Recent bounded skill evolution events (#457). */
  skillEvents?: LiveAiSkillEvent[];
  /** Optional multi-seat summary map when multiple live seats are active (#457). */
  seats?: Partial<Record<PlayerId, LiveAiMindSnapshot>>;
}

export interface LiveAiMindHooks {
  hasPendingDirectives(): boolean;
  consumeDirectives(): string[];
  /** Return drained directives to the queue front after a review that never reached the model's plan (#402). */
  requeueDirectives(directives: readonly string[], reviewId?: number): void;
  onReviewStart(info: { gameTime?: number; tick?: number; event: string; directives?: string[] }): number;
  onReviewComplete(info: {
    reviewId: number;
    gameTime?: number;
    tick?: number;
    status: 'accepted' | 'rejected' | 'failed';
    durationMs: number;
    prompt?: string;
    thinking?: string;
    rawReply?: string;
    plan?: Record<string, unknown>;
    summary?: string;
    errorCode?: string;
    skillEvents?: LiveAiSkillEvent[];
  }): void;
  /** Optional hook for skill-driven commanders to publish active JS skills and evolution events (#457). */
  updateSkills?(info: LiveAiSkillTelemetry & { skillEvent?: LiveAiSkillEvent }): void;
}

export type LiveAiMindEntryListener = (entry: LiveAiReviewEntry, store: LiveAiMindStore) => void;

export interface LiveAiMindStoreOptions {
  seat?: PlayerId;
  strategy?: LiveAiMindStrategy | (string & {});
  providerID?: string;
  modelID?: string;
  requestLimit?: number;
  requestsUsed?: () => number;
  readSkills?: () => LiveAiSkillTelemetry | undefined;
  maxEntries?: number;
  maxPendingDirectives?: number;
  maxDirectiveLength?: number;
  maxThinkingChars?: number;
  maxTraceChars?: number;
  onEntry?: LiveAiMindEntryListener;
  now?: () => number;
}

export type EnqueueDirectiveResult =
  | { ok: true; directive: QueuedDirective; pendingCount: number }
  | { ok: false; code: 'invalid' | 'too-long' | 'queue-full'; reason: string };

function sanitizeText(raw: string): string {
  // Strip C0/C1 control characters except tab and newline, then trim.
  return raw.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, '').trim();
}

function truncate(text: string | undefined, limit: number): string | undefined {
  if (!text) return undefined;
  const cleaned = sanitizeText(text);
  if (!cleaned) return undefined;
  return cleaned.length <= limit ? cleaned : `${cleaned.slice(0, limit - 1)}…`;
}

export function formatPlanSummary(plan: Record<string, unknown>): string {
  const parts: string[] = [];
  if (typeof plan.stance === 'string') parts.push(`stance=${plan.stance}`);
  if (typeof plan.development === 'string') parts.push(`dev=${plan.development}`);
  if (typeof plan.formation === 'string') parts.push(`form=${plan.formation}`);
  if (typeof plan.workerCap === 'number') parts.push(`vils<=${plan.workerCap}`);
  if (typeof plan.wave === 'number') parts.push(`wave=${plan.wave}`);
  if (typeof plan.scout === 'string') parts.push(`scout=${plan.scout}`);
  if (typeof plan.investSmith === 'boolean') parts.push(plan.investSmith ? 'smith' : 'no-smith');
  if (typeof plan.gatherStone === 'boolean' && plan.gatherStone) parts.push('stone');
  return parts.join(' · ') || 'Strategic order updated';
}

const DEFAULT_MAX_SKILL_EVENTS = 30;

export class LiveAiMindStore implements LiveAiMindHooks {
  readonly seat?: PlayerId;
  readonly strategy: LiveAiMindStrategy | (string & {});
  readonly providerID?: string;
  readonly modelID?: string;
  readonly requestLimit: number;
  private readonly readRequestsUsed: () => number;
  private readonly readSkills?: () => LiveAiSkillTelemetry | undefined;
  private readonly maxEntries: number;
  private readonly maxPendingDirectives: number;
  private readonly maxDirectiveLength: number;
  private readonly maxThinkingChars: number;
  private readonly maxTraceChars: number;
  private readonly now: () => number;

  private nextEntryId = 1;
  private nextDirectiveId = 1;
  private entries: LiveAiReviewEntry[] = [];
  private pendingDirectives: QueuedDirective[] = [];
  private currentPlan: Record<string, unknown> | null = null;
  private activeSkills?: LiveAiActiveSkillSummary[];
  private skillLibraryCount?: number;
  private lastSkillEvent?: string;
  private skillEvents: LiveAiSkillEvent[] = [];
  private pendingLogSkillEvents: LiveAiSkillEvent[] = [];
  private reviewInFlight = false;
  private reviewStartedAt?: number;
  private activeReviewId?: number;
  private listeners = new Set<() => void>();
  private entryListeners = new Set<LiveAiMindEntryListener>();
  /** Incremented by resetMatch(); reviews started in an older epoch are ignored. */
  private matchEpoch = 0;
  private readonly reviewEpochs = new Map<number, number>();

  constructor(options: LiveAiMindStoreOptions = {}) {
    this.seat = options.seat;
    this.strategy = options.strategy ?? 'custom';
    this.providerID = options.providerID;
    this.modelID = options.modelID;
    this.requestLimit = options.requestLimit ?? 0;
    this.readRequestsUsed = options.requestsUsed ?? (() => 0);
    this.readSkills = options.readSkills;
    this.maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_MAX_LOG_ENTRIES);
    this.maxPendingDirectives = Math.max(1, options.maxPendingDirectives ?? DEFAULT_MAX_PENDING_DIRECTIVES);
    this.maxDirectiveLength = Math.max(16, options.maxDirectiveLength ?? DEFAULT_MAX_DIRECTIVE_LENGTH);
    this.maxThinkingChars = Math.max(64, options.maxThinkingChars ?? DEFAULT_MAX_THINKING_CHARS);
    this.maxTraceChars = Math.max(256, options.maxTraceChars ?? DEFAULT_MAX_TRACE_CHARS);
    this.now = options.now ?? (() => Date.now());
    if (options.onEntry) this.entryListeners.add(options.onEntry);
  }

  updateSkills(info: LiveAiSkillTelemetry & { skillEvent?: LiveAiSkillEvent }): void {
    if (info.activeSkills !== undefined) {
      this.activeSkills = info.activeSkills.map(s => ({ ...s }));
    }
    if (info.skillLibraryCount !== undefined) {
      this.skillLibraryCount = info.skillLibraryCount;
    }
    if (info.lastSkillEvent !== undefined) {
      this.lastSkillEvent = truncate(info.lastSkillEvent, 240);
    }
    if (info.skillEvents !== undefined) {
      this.skillEvents = info.skillEvents.slice(-DEFAULT_MAX_SKILL_EVENTS).map(e => ({ ...e }));
    }
    if (info.skillEvent) {
      const copy = { ...info.skillEvent };
      this.skillEvents.push(copy);
      if (this.skillEvents.length > DEFAULT_MAX_SKILL_EVENTS) {
        this.skillEvents.splice(0, this.skillEvents.length - DEFAULT_MAX_SKILL_EVENTS);
      }
      this.pendingLogSkillEvents.push(copy);
      if (this.pendingLogSkillEvents.length > DEFAULT_MAX_SKILL_EVENTS) {
        this.pendingLogSkillEvents.splice(0, this.pendingLogSkillEvents.length - DEFAULT_MAX_SKILL_EVENTS);
      }
      if (info.lastSkillEvent === undefined) {
        this.lastSkillEvent = truncate(info.skillEvent.summary, 240);
      }
    }
    this.notify();
  }

  currentActiveSkillNames(): string[] | undefined {
    const skills = this.readSkills?.()?.activeSkills ?? this.activeSkills;
    return skills ? skills.map(s => s.name || s.id) : undefined;
  }

  recentReviewSummaries(limit = 16): string[] {
    const out: string[] = [];
    for (let i = this.entries.length - 1; i >= 0 && out.length < limit; i--) {
      const entry = this.entries[i];
      if ((entry.kind === 'review-result' || entry.kind === 'review-rejected' || entry.kind === 'review-failed')
        && entry.summary) {
        out.push(entry.summary);
      }
    }
    return out.reverse();
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** Subscribe to every newly pushed AI Mind entry for append-only logging / telemetry (#462). */
  onEntry(listener: LiveAiMindEntryListener): () => void {
    this.entryListeners.add(listener);
    return () => { this.entryListeners.delete(listener); };
  }

  private notify(): void {
    for (const listener of this.listeners) {
      try { listener(); } catch { /* observer only */ }
    }
  }

  private pushEntry(entry: Omit<LiveAiReviewEntry, 'id' | 'at'>): LiveAiReviewEntry {
    const record: LiveAiReviewEntry = { id: this.nextEntryId++, at: this.now(), ...entry };
    this.entries.push(record);
    if (this.entries.length > this.maxEntries) {
      this.entries.splice(0, this.entries.length - this.maxEntries);
    }
    for (const listener of this.entryListeners) {
      try { listener(record, this); } catch { /* observer only */ }
    }
    this.notify();
    return record;
  }

  enqueueDirective(rawText: unknown, rawSender: unknown = 'Player 1'): EnqueueDirectiveResult {
    if (typeof rawText !== 'string') {
      return { ok: false, code: 'invalid', reason: 'Directive text must be a non-empty string' };
    }
    const text = sanitizeText(rawText);
    if (!text) {
      return { ok: false, code: 'invalid', reason: 'Directive text cannot be empty' };
    }
    if (text.length > this.maxDirectiveLength) {
      return {
        ok: false,
        code: 'too-long',
        reason: `Directive exceeds ${this.maxDirectiveLength} characters`,
      };
    }
    if (this.pendingDirectives.length >= this.maxPendingDirectives) {
      return {
        ok: false,
        code: 'queue-full',
        reason: `At most ${this.maxPendingDirectives} pending directives may be queued`,
      };
    }
    const sender = typeof rawSender === 'string' && sanitizeText(rawSender)
      ? sanitizeText(rawSender).slice(0, 32)
      : 'Player 1';
    const directive: QueuedDirective = {
      id: this.nextDirectiveId++,
      at: this.now(),
      text,
      sender,
    };
    this.pendingDirectives.push(directive);
    this.pushEntry({
      kind: 'directive-queued',
      event: `${sender} prompt`,
      summary: text,
      directives: [text],
    });
    return { ok: true, directive, pendingCount: this.pendingDirectives.length };
  }

  hasPendingDirectives(): boolean {
    return this.pendingDirectives.length > 0;
  }

  consumeDirectives(): string[] {
    if (!this.pendingDirectives.length) return [];
    const drained = this.pendingDirectives.splice(0, this.pendingDirectives.length);
    this.notify();
    return drained.map(d => d.text);
  }

  requeueDirectives(directives: readonly string[], reviewId?: number): void {
    if (!directives.length) return;
    if (reviewId !== undefined && this.reviewEpochs.get(reviewId) !== this.matchEpoch) return;
    const room = Math.max(0, this.maxPendingDirectives - this.pendingDirectives.length);
    const kept = directives.slice(0, room);
    const lost = directives.length - kept.length;
    const restored: QueuedDirective[] = kept.map(text => ({ id: this.nextDirectiveId++, at: this.now(), text, sender: 'Player 1' }));
    this.pendingDirectives.unshift(...restored);
    if (kept.length) {
      this.pushEntry({ kind: 'directive-requeued', summary: `${kept.length} directive${kept.length === 1 ? '' : 's'} re-queued after a failed review` });
    }
    if (lost) {
      this.pushEntry({ kind: 'directive-lost', summary: `${lost} directive${lost === 1 ? '' : 's'} dropped (queue full)` });
    }
    if (!kept.length && !lost) this.notify();
  }

  onReviewStart(info: { gameTime?: number; tick?: number; event: string; directives?: string[] }): number {
    this.reviewInFlight = true;
    this.reviewStartedAt = this.now();
    const entry = this.pushEntry({
      kind: 'review-start',
      gameTime: info.gameTime,
      tick: info.tick,
      event: info.event,
      summary: info.directives?.length
        ? `Reviewing with ${info.directives.length} player directive${info.directives.length === 1 ? '' : 's'}…`
        : `${info.event}…`,
      ...(info.directives?.length ? { directives: [...info.directives] } : {}),
    });
    this.activeReviewId = entry.id;
    this.reviewEpochs.set(entry.id, this.matchEpoch);
    return entry.id;
  }

  onReviewComplete(info: {
    reviewId: number;
    gameTime?: number;
    tick?: number;
    status: 'accepted' | 'rejected' | 'failed';
    durationMs: number;
    prompt?: string;
    thinking?: string;
    rawReply?: string;
    plan?: Record<string, unknown>;
    summary?: string;
    errorCode?: string;
    skillEvents?: LiveAiSkillEvent[];
  }): void {
    // A review from before resetMatch() belongs to a finished match.
    const startedEpoch = this.reviewEpochs.get(info.reviewId);
    this.reviewEpochs.delete(info.reviewId);
    if (startedEpoch !== this.matchEpoch) return;
    if (this.activeReviewId === info.reviewId) {
      this.reviewInFlight = false;
      this.reviewStartedAt = undefined;
      this.activeReviewId = undefined;
    }
    if (info.status === 'accepted' && info.plan) {
      this.currentPlan = { ...info.plan };
    }
    const kind: LiveAiLogKind = info.status === 'accepted'
      ? 'review-result'
      : info.status === 'rejected'
        ? 'review-rejected'
        : 'review-failed';
    const summary = info.summary
      ?? (info.status === 'accepted' && info.plan ? formatPlanSummary(info.plan)
        : info.status === 'rejected' ? `Review rejected (${info.errorCode ?? 'reply-invalid'})`
        : info.status === 'failed' ? `Review failed (${info.errorCode ?? 'error'})`
        : 'Review complete');
    const attachedSkillEvents = info.skillEvents?.length
      ? info.skillEvents.map(e => ({ ...e }))
      : (this.pendingLogSkillEvents.length ? this.pendingLogSkillEvents.splice(0) : undefined);
    this.pushEntry({
      kind,
      gameTime: info.gameTime,
      tick: info.tick,
      status: info.status,
      durationMs: Math.max(0, Math.round(info.durationMs)),
      summary,
      ...(info.prompt ? { prompt: truncate(info.prompt, this.maxTraceChars) } : {}),
      ...(info.thinking ? { thinking: truncate(info.thinking, this.maxThinkingChars) } : {}),
      ...(info.rawReply ? { rawReply: truncate(info.rawReply, this.maxTraceChars) } : {}),
      ...(info.plan ? { plan: { ...info.plan } } : {}),
      ...(info.errorCode ? { errorCode: info.errorCode } : {}),
      ...(attachedSkillEvents?.length ? { skillEvents: attachedSkillEvents } : {}),
    });
  }

  recordControllerStatus(status: LiveControllerStatus): void {
    if (status.phase === 'failed') {
      this.reviewInFlight = false;
      this.reviewStartedAt = undefined;
      this.activeReviewId = undefined;
      this.pushEntry({
        kind: 'review-failed',
        status: 'failed',
        errorCode: status.reason,
        summary: `Live AI stopped: ${status.reason}`,
      });
    } else if (status.phase === 'discarded') {
      if (status.reason === 'reply-invalid') {
        const last = this.entries[this.entries.length - 1];
        if (last?.kind === 'review-rejected' && this.now() - last.at < 1000) return;
        this.pushEntry({
          kind: 'review-rejected',
          status: 'rejected',
          errorCode: status.reason,
          summary: `Review draft discarded (${status.reason})`,
        });
      }
    } else if (status.phase === 'stopped') {
      this.reviewInFlight = false;
      this.reviewStartedAt = undefined;
      this.activeReviewId = undefined;
      this.pushEntry({ kind: 'status', summary: 'Live AI session stopped' });
    }
  }

  resetMatch(): void {
    this.matchEpoch++;
    this.reviewEpochs.clear();
    this.pendingDirectives = [];
    this.currentPlan = null;
    this.activeSkills = undefined;
    this.lastSkillEvent = undefined;
    this.skillEvents = [];
    this.pendingLogSkillEvents = [];
    this.reviewInFlight = false;
    this.reviewStartedAt = undefined;
    this.activeReviewId = undefined;
    this.pushEntry({ kind: 'status', event: 'Match reset', summary: 'New match started; cleared pending prompts' });
  }

  snapshot(
    live: {
      phase: string;
      reviewsAccepted?: number;
      reviewsRejected?: number;
      failureReason?: string | null;
      seat?: PlayerId;
      civilization?: string;
      team?: number;
      ally?: boolean;
    },
    sinceId = 0,
  ): LiveAiMindSnapshot {
    const entries = sinceId > 0
      ? this.entries.filter(entry => entry.id > sinceId)
      : [...this.entries];
    const dynamicSkills = this.readSkills?.();
    const activeSkills = dynamicSkills?.activeSkills ?? this.activeSkills;
    const skillLibraryCount = dynamicSkills?.skillLibraryCount ?? this.skillLibraryCount;
    const lastSkillEvent = dynamicSkills?.lastSkillEvent ?? this.lastSkillEvent;
    const skillEvents = dynamicSkills?.skillEvents ?? (this.skillEvents.length ? this.skillEvents : undefined);
    const seat = live.seat ?? this.seat;
    return {
      active: true,
      ...(seat !== undefined ? { seat } : {}),
      ...(live.civilization !== undefined ? { civilization: live.civilization } : {}),
      ...(live.team !== undefined ? { team: live.team } : {}),
      ...(live.ally !== undefined ? { ally: live.ally } : {}),
      strategy: this.strategy,
      ...(this.providerID ? { providerID: this.providerID } : {}),
      ...(this.modelID ? { modelID: this.modelID } : {}),
      phase: live.failureReason ? 'failed' : live.phase,
      reviewInFlight: this.reviewInFlight,
      ...(this.reviewStartedAt !== undefined ? { reviewStartedAt: this.reviewStartedAt } : {}),
      requestsUsed: this.readRequestsUsed(),
      requestLimit: this.requestLimit,
      reviewsAccepted: live.reviewsAccepted ?? 0,
      reviewsRejected: live.reviewsRejected ?? 0,
      currentPlan: this.currentPlan ? { ...this.currentPlan } : null,
      pendingDirectives: this.pendingDirectives.map(d => ({ ...d })),
      entries,
      failureReason: live.failureReason ?? null,
      ...(activeSkills !== undefined ? { activeSkills: activeSkills.map(s => ({ ...s })) } : {}),
      ...(skillLibraryCount !== undefined ? { skillLibraryCount } : {}),
      ...(lastSkillEvent !== undefined ? { lastSkillEvent } : {}),
      ...(skillEvents !== undefined ? { skillEvents: skillEvents.map(e => ({ ...e })) } : {}),
    };
  }
}
