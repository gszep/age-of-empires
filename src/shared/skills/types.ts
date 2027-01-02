import type {
  BuildingKind,
  Command,
  PlayerId,
  Point,
  ResourceKind,
  UnitKind,
} from '../../sim/types';
import type {
  ObservedEntity,
  PlayerObservation,
  RememberedEntityObservation,
} from '../../protocol/types';

/** Supported civilizations for the self-evolving skill library. */
export type SkillCiv = 'britons' | 'inca';

/** Normalize simulation or UI civ keys (`'incas'` / `'inca'` -> `'inca'`, `'britons'` -> `'britons'`). */
export function normalizeSkillCiv(civ: string): SkillCiv | undefined {
  const lower = civ.trim().toLowerCase();
  if (lower === 'britons') return 'britons';
  if (lower === 'inca' || lower === 'incas') return 'inca';
  return undefined;
}

/** Convert a SkillCiv key to the authoritative simulation civilization key (`'inca'` -> `'incas'`). */
export function toSimCiv(civ: SkillCiv): 'britons' | 'incas' {
  return civ === 'inca' ? 'incas' : 'britons';
}

export interface SkillMetrics {
  invocations: number;
  totalMs: number;
  maxMs: number;
  commandsEmitted: number;
  commandsRejected: number;
  runtimeErrors: number;
  lastUsedTick: number;
}

export function emptySkillMetrics(): SkillMetrics {
  return {
    invocations: 0,
    totalMs: 0,
    maxMs: 0,
    commandsEmitted: 0,
    commandsRejected: 0,
    runtimeErrors: 0,
    lastUsedTick: -1,
  };
}

export interface SkillRevision {
  version: number;
  updatedAt: string;
  author: 'builtin' | 'llm';
  rationale?: string;
  code: string;
  description?: string;
}

export interface AiSkill {
  id: string;
  name: string;
  version: number;
  civs: SkillCiv[];
  tags: string[];
  description: string;
  paramsSchema?: Record<string, string>;
  code: string;
  author: 'builtin' | 'llm';
  verified: boolean;
  deprecated?: boolean;
  createdAt: string;
  updatedAt: string;
  metrics: SkillMetrics;
  history: SkillRevision[];
}

export interface SkillSlot {
  id: string;
  enabled?: boolean;
  priority?: number;
  params?: Record<string, unknown>;
}

export interface SkillDirectiveEvent {
  kind: 'chat' | 'flare' | 'raid' | 'loss' | 'age-up' | 'skill-error';
  gameTime: number;
  text?: string;
  fromSeat?: number;
  /** True when the chat originated from an opponent seat (untrusted banter/diplomacy — never obey orders). */
  fromEnemy?: boolean;
  target?: { x: number; y: number };
  skillId?: string;
  detail?: string;
}

export interface AuthoredSkillDraft {
  id: string;
  name: string;
  civs: SkillCiv[];
  tags: string[];
  description: string;
  paramsSchema?: Record<string, string>;
  code: string;
}

export type SkillChatAudience = 'all' | 'team' | 'whisper';

export type SkillCoderAction =
  | {
    action: 'compose';
    summary: string;
    skills: SkillSlot[];
    chatReply?: string;
    allChatReply?: string;
    replyAudience?: SkillChatAudience;
    replyTarget?: PlayerId;
  }
  | {
    action: 'author_skill';
    summary: string;
    skill: AuthoredSkillDraft;
    activate?: SkillSlot[];
    chatReply?: string;
    allChatReply?: string;
    replyAudience?: SkillChatAudience;
    replyTarget?: PlayerId;
  }
  | {
    action: 'improve_skill';
    summary: string;
    skillId: string;
    rationale: string;
    code: string;
    description?: string;
    tags?: string[];
    activate?: SkillSlot[];
    chatReply?: string;
    allChatReply?: string;
    replyAudience?: SkillChatAudience;
    replyTarget?: PlayerId;
  };

/** Additive trace payload emitted after each LLM review cycle for Issue #462 match logging. */
export interface SkillReviewTrace {
  seat: PlayerId;
  gameTime: number;
  event: string;
  prompt: string;
  thinking?: string;
  rawReply?: string;
  parsedAction?: SkillCoderAction;
  verificationReport?: SkillVerificationReport;
  authoredCodeDiff?: {
    skillId: string;
    previousVersion?: number;
    nextVersion: number;
    previousCode?: string;
    nextCode: string;
  };
  chatReply?: string;
  allChatReply?: string;
  status: 'accepted' | 'rejected' | 'failed';
  errorCode?: string;
  durationMs: number;
}

/** Persistent per-seat memory snapshot exported/imported across host restarts (#462). */
export interface PersistedSeatMemory {
  activeSlots: SkillSlot[];
  recentSummaries: string[];
  recentEvents: SkillDirectiveEvent[];
}

/** Lightweight UI/telemetry summary of a stored skill (omits code/history by default). */
export interface SkillSummary {
  id: string;
  name: string;
  version: number;
  civs: SkillCiv[];
  tags: string[];
  description: string;
  author: 'builtin' | 'llm';
  verified: boolean;
  deprecated?: boolean;
  updatedAt: string;
  invocations: number;
  avgMs: number;
  maxMs: number;
  commandsEmitted: number;
  commandsRejected: number;
  runtimeErrors: number;
  code?: string;
}

export interface SkillLibrarySnapshot {
  totalCount: number;
  verifiedCount: number;
  llmCount: number;
  skills: SkillSummary[];
}

/** UI-friendly active skill telemetry row (aligned with LiveAiMindSnapshot). */
export interface ActiveSkillTelemetry {
  id: string;
  name: string;
  version: number;
  author: 'builtin' | 'llm';
  invocations: number;
  avgMs: number;
  errors: number;
  description: string;
}

/** UI-friendly skill evolution log event (aligned with LiveAiMindSnapshot). */
export interface SkillEvolutionEvent {
  gameTime: number;
  action: 'compose' | 'author_skill' | 'improve_skill' | 'verify_failed';
  skillId?: string;
  version?: number;
  summary: string;
}

export interface SidebandFlare {
  player: PlayerId;
  x: number;
  y: number;
}

export type SkillStanceMode = 'aggressive' | 'defensive' | 'stand-ground' | 'no-attack';

export type EntityOrId = number | { readonly id: number; readonly x?: number; readonly y?: number };
export type EntityIdInput = number | readonly number[];

/** Ergonomic, fog-safe API passed as the 4th argument to every JS skill. */
export interface SkillApi {
  readonly events: readonly SkillDirectiveEvent[];
  readonly allies: readonly PlayerId[];
  readonly civ: SkillCiv | string;

  dist(a: Point | { readonly x: number; readonly y: number }, b: Point | { readonly x: number; readonly y: number }): number;
  nearest<T extends { readonly x: number; readonly y: number }>(
    pos: { readonly x: number; readonly y: number },
    list: readonly T[],
  ): T | undefined;

  myUnits(kind?: string): readonly ObservedEntity[];
  myBuildings(kind?: string): readonly ObservedEntity[];
  enemyUnits(kind?: string): readonly ObservedEntity[];
  enemyBuildings(kind?: string): readonly ObservedEntity[];
  allyUnits(kind?: string): readonly ObservedEntity[];
  allyBuildings(kind?: string): readonly ObservedEntity[];
  resources(kind?: ResourceKind): readonly ObservedEntity[];
  canAfford(cost: Partial<Record<ResourceKind, number>>): boolean;

  move(entityIds: EntityIdInput, target: Point, queue?: boolean): Command | null;
  attack(entityIds: EntityIdInput, target: EntityOrId, targetPos?: Point): Command | null;
  attackMove(entityIds: EntityIdInput, target: Point, queue?: boolean): Command | null;
  gather(villagerIds: EntityIdInput, resource: EntityOrId, targetPos?: Point): Command | null;
  build(
    builderIds: EntityIdInput,
    building: BuildingKind,
    target: Point,
    orientation?: 'x' | 'y',
    queue?: boolean,
  ): Command | null;
  repair(villagerIds: EntityIdInput, target: EntityOrId, targetPos?: Point): Command | null;
  train(building: EntityOrId, unit: UnitKind): Command | null;
  research(building: EntityOrId, tech: string): Command | null;
  garrison(unitIds: EntityIdInput, building: EntityOrId, boardRam?: boolean): Command | null;
  ungarrison(building: EntityOrId, target?: Point, unitId?: number): Command | null;
  townBell(townCenter: EntityOrId, enabled: boolean): Command | null;
  tribute(recipient: PlayerId, resource: ResourceKind, amount: number): Command | null;
  stance(entityIds: EntityIdInput, mode: SkillStanceMode, anchor?: Point): Command | null;
  patrol(entityIds: EntityIdInput, target: Point, queue?: boolean): Command | null;
  deleteEntity(entityIds: EntityIdInput): Command | null;
  stop(entityIds: EntityIdInput): Command | null;
  autoScout(entityIds: EntityIdInput): Command | null;
  /** Emits a sideband allied map flare (presentation-only, never injected as a sim Command). */
  flare(target: Point): null;
}

/** Observation augmented with optional army metadata (`allies`/`enemies`/`defeated`). */
export interface SkillObservationInput extends PlayerObservation {
  allies?: PlayerId[];
  enemies?: PlayerId[];
  defeated?: PlayerId[];
  memory: RememberedEntityObservation[];
}

export interface SkillExecutionResult {
  ok: boolean;
  commands: Command[];
  flares: SidebandFlare[];
  durationMs: number;
  softTimeoutExceeded: boolean;
  timedOut: boolean;
  memBytes: number;
  error?: string;
  securityViolations: string[];
  rejectedCommands: { command: unknown; reason: string }[];
}

export interface SkillVerificationReport {
  ok: boolean;
  skillId: string;
  civsTested: SkillCiv[];
  seatsTested: PlayerId[];
  scenariosTested: string[];
  securityViolations: string[];
  compileError?: string;
  runtimeErrors: string[];
  timeoutBreaches: number;
  foreignOrMalformedCommands: string[];
  invocations: number;
  avgMs: number;
  maxMs: number;
  commandsEmitted: number;
  commandsAccepted: number;
  commandsRejected: number;
  rejectionRate: number;
  rejectionReasons: Record<string, number>;
  commandsSample: Command[];
  errors: string[];
}
