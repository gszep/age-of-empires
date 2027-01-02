/**
 * Native append-only per-match JSONL logging and persistent per-seat AI memory
 * sidecar scaffolding (#462).
 *
 * Everything in this module sits strictly outside authoritative simulation
 * state, tick streams, checkpoints, and synchronization hashes.
 * - `MatchLogger` buffers structured JSONL events and flushes them
 *   asynchronously off the simulation tick loop with serialized append-only
 *   writes and safe I/O error isolation.
 * - `SeatMemoryTracker` and the sidecar read/write helpers atomically persist
 *   per-seat AI context (`<checkpoint>.ai-memory.json`) alongside match
 *   checkpoints without polluting deterministic game state.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { appendFile, mkdir, rename, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { isAnimal, isUnit, TICK_SECONDS } from '../sim/data';
import { isSeat, occupiedSeats, playerFor, teamOfSeat } from '../sim/army-teams';
import { getSpatialEntities } from '../sim/visibility';
import type { GameState, PlayerId } from '../sim/types';
import type { ChatAudience } from './chat';
import type { LiveAiLogKind, LiveAiSkillEvent } from './live-mind';

export const DEFAULT_TELEMETRY_INTERVAL_TICKS = 1200; // 60 game seconds at 20 TPS
export const DEFAULT_MAX_BUFFERED_LOG_LINES = 2000;
export const AI_MEMORY_SCHEMA_VERSION = 1;
const MAX_SEAT_RECENT_CHAT = 24;
const MAX_SEAT_RECENT_SUMMARIES = 16;

const NON_MILITARY_UNIT_KINDS = new Set<string>([
  'villager',
  'trade-cart',
  'trade-cog',
  'fishing-ship',
  'transport-ship',
  'king',
]);

export interface MatchLogSeatSummary {
  seat: PlayerId;
  civilization: string;
  team?: number;
  controller: 'human' | 'builtin-ai' | 'live-ai';
  model?: string;
  strategy?: string;
}

export interface SeatTelemetry {
  seat: PlayerId;
  civilization: string;
  team?: number;
  age: number;
  pop: number;
  popCap: number;
  villagers: number;
  idleVillagers: number;
  military: number;
  resources: {
    food: number;
    wood: number;
    gold: number;
    stone: number;
  };
  activeSkills?: string[];
}

export interface MatchLogBase {
  ts: number;
  tick: number;
  gameTime: number;
}

export type MatchLogEvent =
  | (MatchLogBase & {
      type: 'match-start' | 'match-restart';
      map?: string;
      seed: number;
      generation: number;
      mode: string;
      seats: MatchLogSeatSummary[];
    })
  | (MatchLogBase & {
      type: 'chat';
      from: number;
      audience: ChatAudience;
      to?: number;
      text: string;
      isAi: boolean;
    })
  | (MatchLogBase & {
      type: 'flare';
      from: number;
      x: number;
      y: number;
      isAi: boolean;
    })
  | (MatchLogBase & {
      type: 'ai-review';
      seat: PlayerId;
      model?: string;
      strategy?: string;
      kind: LiveAiLogKind;
      event?: string;
      directives?: string[];
      prompt?: string;
      thinking?: string;
      rawReply?: string;
      summary?: string;
      plan?: Record<string, unknown>;
      status?: 'accepted' | 'rejected' | 'failed';
      errorCode?: string;
      durationMs?: number;
      skillEvents?: LiveAiSkillEvent[];
    })
  | (MatchLogBase & {
      type: 'telemetry';
      seats: Record<number, SeatTelemetry>;
    });

export interface MatchLoggerOptions {
  /** Directory to write `<date>-seed<seed>-<gen>.jsonl` files into. Omit or pass `null` to disable cleanly. */
  logDir?: string | null;
  seed: number;
  generation: number;
  now?: () => number;
  maxBufferedLines?: number;
  onError?: (error: unknown) => void;
}

export function roundGameTime(tick: number): number {
  return Math.round(tick * TICK_SECONDS * 100) / 100;
}

/** Deterministic, safe JSONL filename: `<YYYY-MM-DD>-seed<seed>-<gen>.jsonl`. */
export function formatMatchLogFilename(seed: number, generation: number, nowMs = Date.now()): string {
  const date = new Date(nowMs).toISOString().slice(0, 10);
  const safeSeed = Number.isFinite(seed) ? Math.max(0, Math.trunc(seed)) : 0;
  const safeGen = Number.isFinite(generation) ? Math.max(0, Math.trunc(generation)) : 0;
  return `${date}-seed${safeSeed}-${safeGen}.jsonl`;
}

interface QueuedLogBatch {
  path: string;
  lines: string[];
}

/**
 * Non-blocking append-only JSONL match event logger (#462).
 *
 * `log()` returns synchronously after pushing a serialized line onto a bounded
 * queue and scheduling an asynchronous flush. File I/O never blocks sim ticks,
 * never rejects unhandled, and serializes writes across `rotate()` boundaries.
 */
export class MatchLogger {
  readonly logDir?: string;
  private readonly now: () => number;
  private readonly maxBufferedLines: number;
  private readonly onError?: (error: unknown) => void;

  private currentFilePath?: string;
  private queue: QueuedLogBatch[] = [];
  private queuedLineCount = 0;
  private dirReady = false;
  private scheduled = false;
  private flushing = false;
  private closed = false;
  private drainWaiters: (() => void)[] = [];
  private droppedLines = 0;
  private ioErrors = 0;

  constructor(options: MatchLoggerOptions) {
    this.logDir = options.logDir ? resolve(options.logDir) : undefined;
    this.now = options.now ?? (() => Date.now());
    this.maxBufferedLines = Math.max(16, options.maxBufferedLines ?? DEFAULT_MAX_BUFFERED_LOG_LINES);
    this.onError = options.onError;
    if (this.logDir) {
      this.currentFilePath = resolve(
        this.logDir,
        formatMatchLogFilename(options.seed, options.generation, this.now()),
      );
    }
  }

  get enabled(): boolean { return this.logDir !== undefined; }
  get filePath(): string | undefined { return this.currentFilePath; }
  get stats(): { droppedLines: number; ioErrors: number; pendingLines: number } {
    return {
      droppedLines: this.droppedLines,
      ioErrors: this.ioErrors,
      pendingLines: this.queuedLineCount,
    };
  }

  /** Rotate to a fresh JSONL file for a restarted or newly handed-over match. */
  rotate(seed: number, generation: number): void {
    if (!this.logDir || this.closed) return;
    this.currentFilePath = resolve(
      this.logDir,
      formatMatchLogFilename(seed, generation, this.now()),
    );
  }

  /** Enqueue one structured JSONL event without blocking the caller. */
  log(event: MatchLogEvent): void {
    if (!this.currentFilePath || this.closed) return;
    let line: string;
    try {
      line = `${JSON.stringify(event)}\n`;
    } catch (error) {
      this.droppedLines++;
      try { this.onError?.(error); } catch { /* observer only */ }
      return;
    }
    if (this.queuedLineCount >= this.maxBufferedLines) {
      this.droppedLines++;
      return;
    }
    const tail = this.queue[this.queue.length - 1];
    if (tail && tail.path === this.currentFilePath) {
      tail.lines.push(line);
    } else {
      this.queue.push({ path: this.currentFilePath, lines: [line] });
    }
    this.queuedLineCount++;
    this.scheduleFlush();
  }

  logMatchLifecycle(
    type: 'match-start' | 'match-restart',
    info: {
      tick: number;
      gameTime?: number;
      map?: string;
      seed: number;
      generation: number;
      mode: string;
      seats: MatchLogSeatSummary[];
    },
  ): void {
    this.log({
      ts: this.now(),
      tick: info.tick,
      gameTime: info.gameTime ?? roundGameTime(info.tick),
      type,
      ...(info.map !== undefined ? { map: info.map } : {}),
      seed: info.seed,
      generation: info.generation,
      mode: info.mode,
      seats: info.seats,
    });
  }

  logChat(info: {
    tick: number;
    gameTime?: number;
    from: number;
    audience: ChatAudience;
    to?: number;
    text: string;
    isAi: boolean;
  }): void {
    this.log({
      ts: this.now(),
      tick: info.tick,
      gameTime: info.gameTime ?? roundGameTime(info.tick),
      type: 'chat',
      from: info.from,
      audience: info.audience,
      ...(info.to !== undefined ? { to: info.to } : {}),
      text: info.text,
      isAi: info.isAi,
    });
  }

  logFlare(info: {
    tick: number;
    gameTime?: number;
    from: number;
    x: number;
    y: number;
    isAi: boolean;
  }): void {
    this.log({
      ts: this.now(),
      tick: info.tick,
      gameTime: info.gameTime ?? roundGameTime(info.tick),
      type: 'flare',
      from: info.from,
      x: info.x,
      y: info.y,
      isAi: info.isAi,
    });
  }

  logAiReview(info: {
    tick: number;
    gameTime?: number;
    seat: PlayerId;
    model?: string;
    strategy?: string;
    kind: LiveAiLogKind;
    event?: string;
    directives?: string[];
    prompt?: string;
    thinking?: string;
    rawReply?: string;
    summary?: string;
    plan?: Record<string, unknown>;
    status?: 'accepted' | 'rejected' | 'failed';
    errorCode?: string;
    durationMs?: number;
    skillEvents?: LiveAiSkillEvent[];
  }): void {
    this.log({
      ts: this.now(),
      tick: info.tick,
      gameTime: info.gameTime ?? roundGameTime(info.tick),
      type: 'ai-review',
      seat: info.seat,
      ...(info.model !== undefined ? { model: info.model } : {}),
      ...(info.strategy !== undefined ? { strategy: info.strategy } : {}),
      kind: info.kind,
      ...(info.event !== undefined ? { event: info.event } : {}),
      ...(info.directives?.length ? { directives: [...info.directives] } : {}),
      ...(info.prompt !== undefined ? { prompt: info.prompt } : {}),
      ...(info.thinking !== undefined ? { thinking: info.thinking } : {}),
      ...(info.rawReply !== undefined ? { rawReply: info.rawReply } : {}),
      ...(info.summary !== undefined ? { summary: info.summary } : {}),
      ...(info.plan !== undefined ? { plan: info.plan } : {}),
      ...(info.status !== undefined ? { status: info.status } : {}),
      ...(info.errorCode !== undefined ? { errorCode: info.errorCode } : {}),
      ...(info.durationMs !== undefined ? { durationMs: info.durationMs } : {}),
      ...(info.skillEvents?.length ? { skillEvents: info.skillEvents } : {}),
    });
  }

  logTelemetry(info: {
    tick: number;
    gameTime?: number;
    seats: Record<number, SeatTelemetry>;
  }): void {
    this.log({
      ts: this.now(),
      tick: info.tick,
      gameTime: info.gameTime ?? roundGameTime(info.tick),
      type: 'telemetry',
      seats: info.seats,
    });
  }

  /** Wait until all currently queued JSONL lines have finished flushing to disk. */
  flush(): Promise<void> {
    if (!this.flushing && this.queue.length === 0) return Promise.resolve();
    if (!this.flushing) this.startDrain();
    return new Promise<void>(resolveWait => {
      this.drainWaiters.push(resolveWait);
    });
  }

  /** Stop accepting new events and wait for buffered lines to finish writing. */
  async close(): Promise<void> {
    this.closed = true;
    await this.flush();
  }

  private scheduleFlush(): void {
    if (this.scheduled || this.flushing) return;
    this.scheduled = true;
    setImmediate(() => {
      this.scheduled = false;
      this.startDrain();
    });
  }

  private startDrain(): void {
    if (this.flushing) return;
    if (this.queue.length === 0) {
      this.resolveWaiters();
      return;
    }
    this.flushing = true;
    void this.drainLoop();
  }

  private async drainLoop(): Promise<void> {
    try {
      while (this.queue.length > 0) {
        const batch = this.queue.shift()!;
        const count = batch.lines.length;
        this.queuedLineCount = Math.max(0, this.queuedLineCount - count);
        const payload = batch.lines.join('');
        try {
          if (!this.dirReady && this.logDir) {
            await mkdir(this.logDir, { recursive: true });
            this.dirReady = true;
          }
          await appendFile(batch.path, payload, 'utf8');
        } catch (error) {
          this.dirReady = false;
          this.ioErrors++;
          this.droppedLines += count;
          try { this.onError?.(error); } catch { /* observer only */ }
        }
      }
    } finally {
      this.flushing = false;
      if (this.queue.length > 0) {
        this.scheduleFlush();
      } else {
        this.resolveWaiters();
      }
    }
  }

  private resolveWaiters(): void {
    if (!this.drainWaiters.length) return;
    const waiters = this.drainWaiters.splice(0, this.drainWaiters.length);
    for (const wake of waiters) wake();
  }
}

/**
 * Compute per-seat periodic telemetry using the spatial non-resource entity
 * cache so 20k+ static trees/mines are never scanned on telemetry intervals.
 */
export function buildTelemetrySnapshot(
  state: GameState,
  activeSkillsBySeat?: Partial<Record<PlayerId, readonly string[]>>,
): Record<number, SeatTelemetry> {
  const out: Record<number, SeatTelemetry> = {};
  for (const seat of occupiedSeats(state)) {
    const p = playerFor(state, seat);
    const team = teamOfSeat(state, seat);
    const activeSkills = activeSkillsBySeat?.[seat];
    out[seat] = {
      seat,
      civilization: p.civilization,
      ...(team !== undefined ? { team } : {}),
      age: p.age,
      pop: p.population,
      popCap: p.populationCap,
      villagers: 0,
      idleVillagers: 0,
      military: 0,
      resources: {
        food: Math.floor(p.food),
        wood: Math.floor(p.wood),
        gold: Math.floor(p.gold),
        stone: Math.floor(p.stone),
      },
      ...(activeSkills !== undefined ? { activeSkills: [...activeSkills] } : {}),
    };
  }
  const nonRes = getSpatialEntities(state).nonResRefs;
  for (let i = 0, len = nonRes.length; i < len; i++) {
    const entity = nonRes[i];
    if (entity.dead || entity.owner === 0) continue;
    const row = out[entity.owner];
    if (!row) continue;
    if (!isUnit(entity.kind) || isAnimal(entity.kind, state.rules)) continue;
    if (entity.kind === 'villager') {
      row.villagers++;
      if (entity.activity === 'idle' && entity.order.kind === 'idle') row.idleVillagers++;
    } else if (!NON_MILITARY_UNIT_KINDS.has(entity.kind)) {
      row.military++;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Persistent per-seat AI memory sidecar (<checkpoint>.ai-memory.json) (#462)
// ---------------------------------------------------------------------------
export interface SeatChatMemoryEntry {
  ts: number;
  gameTime: number;
  from: number;
  audience: ChatAudience;
  to?: number;
  text: string;
  isAi?: boolean;
}

export interface SeatMemorySnapshot {
  seat: PlayerId;
  model?: string;
  strategy?: string;
  recentChat: SeatChatMemoryEntry[];
  recentSummaries: string[];
  activeSkillSlots: string[];
  /** Optional serialized commander state provided by `SharedLiveSeatOptions.exportMemory`. */
  commanderMemory?: unknown;
}

export interface AiMemorySidecar {
  version: typeof AI_MEMORY_SCHEMA_VERSION;
  savedAt: number;
  generation: number;
  matchSeed: number;
  tick: number;
  seats: Partial<Record<PlayerId, SeatMemorySnapshot>>;
}

export function aiMemoryPathForCheckpoint(checkpointPath: string): string {
  return `${checkpointPath}.ai-memory.json`;
}

export class SeatMemoryTracker {
  private readonly chatBySeat = new Map<PlayerId, SeatChatMemoryEntry[]>();
  private readonly summariesBySeat = new Map<PlayerId, string[]>();
  private readonly skillSlotsBySeat = new Map<PlayerId, string[]>();
  private readonly commanderMemoryBySeat = new Map<PlayerId, unknown>();

  recordChat(seat: PlayerId, entry: SeatChatMemoryEntry): void {
    let list = this.chatBySeat.get(seat);
    if (!list) { list = []; this.chatBySeat.set(seat, list); }
    list.push({ ...entry });
    if (list.length > MAX_SEAT_RECENT_CHAT) list.splice(0, list.length - MAX_SEAT_RECENT_CHAT);
  }

  recordSummary(seat: PlayerId, summary: string): void {
    const clean = summary.trim();
    if (!clean) return;
    let list = this.summariesBySeat.get(seat);
    if (!list) { list = []; this.summariesBySeat.set(seat, list); }
    list.push(clean);
    if (list.length > MAX_SEAT_RECENT_SUMMARIES) list.splice(0, list.length - MAX_SEAT_RECENT_SUMMARIES);
  }

  setActiveSkillSlots(seat: PlayerId, slots: readonly string[]): void {
    this.skillSlotsBySeat.set(seat, [...slots]);
  }

  snapshotFor(seat: PlayerId): SeatMemorySnapshot | undefined {
    const recentChat = this.chatBySeat.get(seat);
    const recentSummaries = this.summariesBySeat.get(seat);
    const activeSkillSlots = this.skillSlotsBySeat.get(seat);
    const commanderMemory = this.commanderMemoryBySeat.get(seat);
    if (!recentChat && !recentSummaries && !activeSkillSlots && commanderMemory === undefined) return undefined;
    return {
      seat,
      recentChat: recentChat ? recentChat.map(c => ({ ...c })) : [],
      recentSummaries: recentSummaries ? [...recentSummaries] : [],
      activeSkillSlots: activeSkillSlots ? [...activeSkillSlots] : [],
      ...(commanderMemory !== undefined ? { commanderMemory } : {}),
    };
  }

  exportSidecar(
    meta: { generation: number; matchSeed: number; tick: number; savedAt?: number },
    seats: readonly PlayerId[],
    readSeat?: (seat: PlayerId) => {
      model?: string;
      strategy?: string;
      activeSkillSlots?: readonly string[];
      commanderMemory?: unknown;
    } | undefined,
  ): AiMemorySidecar {
    const out: Partial<Record<PlayerId, SeatMemorySnapshot>> = {};
    for (const seat of seats) {
      const extra = readSeat?.(seat);
      const activeSkillSlots = extra?.activeSkillSlots !== undefined
        ? [...extra.activeSkillSlots]
        : [...(this.skillSlotsBySeat.get(seat) ?? [])];
      if (extra?.activeSkillSlots !== undefined) {
        this.skillSlotsBySeat.set(seat, activeSkillSlots);
      }
      const commanderMemory = extra?.commanderMemory !== undefined
        ? extra.commanderMemory
        : this.commanderMemoryBySeat.get(seat);
      if (extra?.commanderMemory !== undefined) {
        this.commanderMemoryBySeat.set(seat, extra.commanderMemory);
      }
      out[seat] = {
        seat,
        ...(extra?.model ? { model: extra.model } : {}),
        ...(extra?.strategy ? { strategy: extra.strategy } : {}),
        recentChat: (this.chatBySeat.get(seat) ?? []).map(c => ({ ...c })),
        recentSummaries: [...(this.summariesBySeat.get(seat) ?? [])],
        activeSkillSlots,
        ...(commanderMemory !== undefined ? { commanderMemory } : {}),
      };
    }
    return {
      version: AI_MEMORY_SCHEMA_VERSION,
      savedAt: meta.savedAt ?? Date.now(),
      generation: meta.generation,
      matchSeed: meta.matchSeed,
      tick: meta.tick,
      seats: out,
    };
  }

  importSidecar(sidecar: AiMemorySidecar): void {
    this.clear();
    for (const [key, snap] of Object.entries(sidecar.seats)) {
      const seatNum = Number(key);
      if (!isSeat(seatNum) || !snap || typeof snap !== 'object') continue;
      if (Array.isArray(snap.recentChat)) {
        const validChat: SeatChatMemoryEntry[] = [];
        for (const item of snap.recentChat.slice(-MAX_SEAT_RECENT_CHAT)) {
          if (item && typeof item === 'object'
            && typeof item.text === 'string'
            && typeof item.from === 'number'
            && (item.audience === 'all' || item.audience === 'team' || item.audience === 'whisper')) {
            validChat.push({
              ts: typeof item.ts === 'number' ? item.ts : 0,
              gameTime: typeof item.gameTime === 'number' ? item.gameTime : 0,
              from: item.from,
              audience: item.audience,
              ...(typeof item.to === 'number' ? { to: item.to } : {}),
              text: item.text,
              ...(typeof item.isAi === 'boolean' ? { isAi: item.isAi } : {}),
            });
          }
        }
        if (validChat.length) this.chatBySeat.set(seatNum, validChat);
      }
      if (Array.isArray(snap.recentSummaries)) {
        const validSummaries = snap.recentSummaries
          .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
          .slice(-MAX_SEAT_RECENT_SUMMARIES);
        if (validSummaries.length) this.summariesBySeat.set(seatNum, validSummaries);
      }
      if (Array.isArray(snap.activeSkillSlots)) {
        const validSlots = snap.activeSkillSlots.filter((s): s is string => typeof s === 'string');
        if (validSlots.length) this.skillSlotsBySeat.set(seatNum, validSlots);
      }
      if (snap.commanderMemory !== undefined) {
        this.commanderMemoryBySeat.set(seatNum, snap.commanderMemory);
      }
    }
  }

  clear(): void {
    this.chatBySeat.clear();
    this.summariesBySeat.clear();
    this.skillSlotsBySeat.clear();
    this.commanderMemoryBySeat.clear();
  }
}

export function saveAiMemorySync(checkpointPath: string, sidecar: AiMemorySidecar): void {
  const path = aiMemoryPathForCheckpoint(checkpointPath);
  const tmp = `${path}.tmp`;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(tmp, JSON.stringify(sidecar), 'utf8');
  renameSync(tmp, path);
}

export async function saveAiMemoryAsync(checkpointPath: string, sidecar: AiMemorySidecar): Promise<void> {
  const path = aiMemoryPathForCheckpoint(checkpointPath);
  const tmp = `${path}.async.tmp`;
  await mkdir(dirname(path), { recursive: true });
  await writeFile(tmp, JSON.stringify(sidecar), 'utf8');
  await rename(tmp, path);
}

export function loadAiMemorySync(
  checkpointPath: string,
  expected?: { generation?: number; matchSeed?: number },
): AiMemorySidecar | undefined {
  const path = aiMemoryPathForCheckpoint(checkpointPath);
  if (!existsSync(path)) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const rec = parsed as Record<string, unknown>;
  if (rec.version !== AI_MEMORY_SCHEMA_VERSION) return undefined;
  if (typeof rec.generation !== 'number' || typeof rec.matchSeed !== 'number' || typeof rec.tick !== 'number') {
    return undefined;
  }
  if (!rec.seats || typeof rec.seats !== 'object' || Array.isArray(rec.seats)) return undefined;
  if (expected?.generation !== undefined && rec.generation !== expected.generation) return undefined;
  if (expected?.matchSeed !== undefined && rec.matchSeed !== expected.matchSeed) return undefined;
  return rec as unknown as AiMemorySidecar;
}

export function clearAiMemorySync(checkpointPath: string): void {
  const path = aiMemoryPathForCheckpoint(checkpointPath);
  try {
    if (existsSync(path)) rmSync(path, { force: true });
  } catch { /* best-effort cleanup */ }
}
