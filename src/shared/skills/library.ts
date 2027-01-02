/**
 * Persistent & in-memory Self-Evolving Skill Library (#457).
 *
 * - Supports in-memory mode (fast unit tests) and atomic disk persistence
 *   (`writeFile` temp + `rename` under e.g. `.local/ai-skills/library.json`).
 * - Pre-seeds all 8 starter skills without ever overwriting LLM-improved
 *   higher versions on reload.
 * - Ranks verified skills by civ match, tag/query relevance, and runtime health
 *   (penalizing runtime errors, slow ticks, and high rejection rates).
 */
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { STARTER_SKILLS } from './starter-skills';
import {
  emptySkillMetrics,
  normalizeSkillCiv,
  type AiSkill,
  type SkillCiv,
  type SkillLibrarySnapshot,
  type SkillMetrics,
  type SkillSummary,
} from './types';

export interface SkillLibraryOptions {
  /** Optional path to atomic JSON file on disk. Omit for pure in-memory mode. */
  filePath?: string;
  /** Pre-seed built-in starter skills (default true). Never overwrites higher/LLM versions. */
  seedStarterSkills?: boolean;
  /** Clock override for deterministic timestamps in tests. */
  now?: () => string;
}

export interface RetrieveSkillsOptions {
  civ?: string;
  tags?: readonly string[];
  query?: string;
  limit?: number;
}

export interface SkillMetricsDelta {
  invocations?: number;
  durationMs?: number;
  commandsEmitted?: number;
  commandsRejected?: number;
  runtimeErrors?: number;
  tick?: number;
}

interface PersistedLibraryPayload {
  formatVersion: 1;
  savedAt: string;
  skills: AiSkill[];
}

function cloneSkill(skill: AiSkill): AiSkill {
  return structuredClone(skill);
}

function sanitizeLoadedSkill(raw: unknown): AiSkill | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== 'string' || !r.id || typeof r.name !== 'string' || typeof r.code !== 'string') {
    return undefined;
  }
  const version = typeof r.version === 'number' && Number.isInteger(r.version) && r.version >= 1 ? r.version : 1;
  const rawCivs = Array.isArray(r.civs) ? r.civs : [];
  const civs: SkillCiv[] = [];
  for (const c of rawCivs) {
    if (typeof c === 'string') {
      const norm = normalizeSkillCiv(c);
      if (norm && !civs.includes(norm)) civs.push(norm);
    }
  }
  if (!civs.length) return undefined;
  const tags = Array.isArray(r.tags) ? r.tags.filter((t): t is string => typeof t === 'string' && t.length > 0) : [];
  const rawMetrics = (r.metrics && typeof r.metrics === 'object' ? r.metrics : {}) as Partial<SkillMetrics>;
  const metrics: SkillMetrics = {
    invocations: typeof rawMetrics.invocations === 'number' ? rawMetrics.invocations : 0,
    totalMs: typeof rawMetrics.totalMs === 'number' ? rawMetrics.totalMs : 0,
    maxMs: typeof rawMetrics.maxMs === 'number' ? rawMetrics.maxMs : 0,
    commandsEmitted: typeof rawMetrics.commandsEmitted === 'number' ? rawMetrics.commandsEmitted : 0,
    commandsRejected: typeof rawMetrics.commandsRejected === 'number' ? rawMetrics.commandsRejected : 0,
    runtimeErrors: typeof rawMetrics.runtimeErrors === 'number' ? rawMetrics.runtimeErrors : 0,
    lastUsedTick: typeof rawMetrics.lastUsedTick === 'number' ? rawMetrics.lastUsedTick : -1,
  };
  const history = Array.isArray(r.history)
    ? r.history.filter(h => h && typeof h === 'object' && typeof (h as { code?: unknown }).code === 'string')
    : [];

  return {
    id: r.id,
    name: r.name,
    version,
    civs,
    tags,
    description: typeof r.description === 'string' ? r.description : '',
    ...(r.paramsSchema && typeof r.paramsSchema === 'object' && !Array.isArray(r.paramsSchema)
      ? { paramsSchema: { ...(r.paramsSchema as Record<string, string>) } }
      : {}),
    code: r.code,
    author: r.author === 'llm' ? 'llm' : 'builtin',
    verified: r.verified === true,
    ...(r.deprecated === true ? { deprecated: true } : {}),
    createdAt: typeof r.createdAt === 'string' ? r.createdAt : new Date().toISOString(),
    updatedAt: typeof r.updatedAt === 'string' ? r.updatedAt : new Date().toISOString(),
    metrics,
    history: structuredClone(history) as AiSkill['history'],
  };
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(token => token.length >= 2);
}

function healthScore(metrics: SkillMetrics): number {
  let score = 0;
  if (metrics.invocations > 0) {
    const errorRate = metrics.runtimeErrors / metrics.invocations;
    score -= errorRate * 8;
    score -= Math.min(10, metrics.runtimeErrors) * 0.6;
    const avgMs = metrics.totalMs / metrics.invocations;
    if (avgMs > 2.0) score -= Math.min(4, (avgMs - 2.0) * 1.5);
  }
  if (metrics.commandsEmitted > 0) {
    const rejectionRate = metrics.commandsRejected / metrics.commandsEmitted;
    score -= rejectionRate * 6;
  }
  if (
    metrics.invocations >= 3 &&
    metrics.runtimeErrors === 0 &&
    (metrics.commandsEmitted === 0 || metrics.commandsRejected / metrics.commandsEmitted < 0.2)
  ) {
    score += 1.5;
  }
  return score;
}

export class SkillLibrary {
  readonly filePath?: string;
  private readonly now: () => string;
  private readonly skills = new Map<string, AiSkill>();
  /** Serialized async write queue so concurrent multi-seat saves never race on temp rename (#461). */
  private saveChain: Promise<void> = Promise.resolve();

  constructor(options: SkillLibraryOptions = {}) {
    this.filePath = options.filePath;
    this.now = options.now ?? (() => new Date().toISOString());

    if (this.filePath && existsSync(this.filePath)) {
      this.loadJsonString(readFileSync(this.filePath, 'utf8'));
    }
    if (options.seedStarterSkills !== false) {
      this.seedStarterSkills();
    }
  }

  private loadJsonString(rawText: string): void {
    const parsed = JSON.parse(rawText) as Partial<PersistedLibraryPayload> | AiSkill[];
    const items = Array.isArray(parsed)
      ? parsed
      : (Array.isArray(parsed?.skills) ? parsed.skills : []);
    for (const item of items) {
      const skill = sanitizeLoadedSkill(item);
      if (!skill) continue;
      const existing = this.skills.get(skill.id);
      if (!existing || skill.version > existing.version || (skill.version === existing.version && skill.author === 'llm' && existing.author === 'builtin')) {
        this.skills.set(skill.id, skill);
      }
    }
  }

  /** Pre-seed built-in starter skills without overwriting LLM-improved or higher versions. */
  seedStarterSkills(starters: readonly AiSkill[] = STARTER_SKILLS): void {
    for (const starter of starters) {
      const existing = this.skills.get(starter.id);
      if (existing) {
        // Never overwrite an LLM-authored/improved version or any equal/higher version.
        if (existing.author === 'llm' || existing.version >= starter.version) continue;
      }
      this.skills.set(starter.id, cloneSkill(starter));
    }
  }

  /** Reload skills from disk asynchronously, merging higher/LLM versions cleanly. */
  async load(): Promise<void> {
    if (!this.filePath || !existsSync(this.filePath)) return;
    const content = await readFile(this.filePath, 'utf8');
    this.loadJsonString(content);
    this.seedStarterSkills();
  }

  /** Atomically persist the full library to disk via a serialized write queue + temp file rename. */
  async save(): Promise<void> {
    if (!this.filePath) return;
    const filePath = this.filePath;
    const run = async () => {
      const dir = dirname(filePath);
      await mkdir(dir, { recursive: true });
      const payload: PersistedLibraryPayload = {
        formatVersion: 1,
        savedAt: this.now(),
        skills: [...this.skills.values()].sort((a, b) => a.id.localeCompare(b.id)),
      };
      const serialized = `${JSON.stringify(payload, null, 2)}\n`;
      const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${randomUUID().slice(0, 8)}.tmp`;
      try {
        await writeFile(tmpPath, serialized, 'utf8');
        await rename(tmpPath, filePath);
      } catch (err) {
        try { await unlink(tmpPath); } catch { /* ignore cleanup errors */ }
        throw err;
      }
    };
    const next = this.saveChain.then(run, run);
    // Keep the queue alive for subsequent saves even if one write rejects.
    this.saveChain = next.catch(() => {});
    return next;
  }

  getSkill(id: string): AiSkill | undefined {
    const found = this.skills.get(id);
    return found ? cloneSkill(found) : undefined;
  }

  /** Fast read-only lookup for hot reactive ticks without deep-cloning code/history. */
  peekSkill(id: string): Readonly<AiSkill> | undefined {
    return this.skills.get(id);
  }

  listSkills(filter: { civ?: string; includeDeprecated?: boolean; verifiedOnly?: boolean } = {}): AiSkill[] {
    const normCiv = filter.civ ? normalizeSkillCiv(filter.civ) : undefined;
    const out: AiSkill[] = [];
    for (const skill of this.skills.values()) {
      if (!filter.includeDeprecated && skill.deprecated) continue;
      if (filter.verifiedOnly && !skill.verified) continue;
      if (normCiv && !skill.civs.includes(normCiv)) continue;
      out.push(cloneSkill(skill));
    }
    out.sort((a, b) => a.id.localeCompare(b.id));
    return out;
  }

  upsertSkill(input: AiSkill, rationale?: string): AiSkill {
    const now = this.now();
    const existing = this.skills.get(input.id);
    const next = cloneSkill(input);
    next.updatedAt = input.updatedAt || now;
    if (!next.createdAt) next.createdAt = existing?.createdAt ?? now;
    if (!next.metrics) next.metrics = emptySkillMetrics();
    if (!Array.isArray(next.history)) next.history = [];

    if (existing && (existing.version !== next.version || existing.code !== next.code)) {
      const priorHistory = existing.history.map(h => ({ ...h }));
      const alreadyRecorded = priorHistory.some(h => h.version === existing.version && h.code === existing.code);
      if (!alreadyRecorded) {
        priorHistory.push({
          version: existing.version,
          updatedAt: existing.updatedAt,
          author: existing.author,
          ...(rationale ? { rationale } : {}),
          code: existing.code,
          description: existing.description,
        });
      }
      // Keep revision history bounded to last 20 revisions to keep persisted JSON lean.
      next.history = priorHistory.slice(-20);
      next.createdAt = existing.createdAt;
    }

    this.skills.set(next.id, next);
    return cloneSkill(next);
  }

  recordMetrics(skillId: string, delta: SkillMetricsDelta): void {
    const skill = this.skills.get(skillId);
    if (!skill) return;
    const m = skill.metrics;
    if (delta.invocations !== undefined) m.invocations += delta.invocations;
    if (delta.durationMs !== undefined && Number.isFinite(delta.durationMs)) {
      m.totalMs += delta.durationMs;
      if (delta.durationMs > m.maxMs) m.maxMs = delta.durationMs;
    }
    if (delta.commandsEmitted !== undefined) m.commandsEmitted += delta.commandsEmitted;
    if (delta.commandsRejected !== undefined) m.commandsRejected += delta.commandsRejected;
    if (delta.runtimeErrors !== undefined) m.runtimeErrors += delta.runtimeErrors;
    if (delta.tick !== undefined && delta.tick > m.lastUsedTick) m.lastUsedTick = delta.tick;
  }

  deprecateSkill(id: string): boolean {
    const skill = this.skills.get(id);
    if (!skill) return false;
    skill.deprecated = true;
    skill.updatedAt = this.now();
    return true;
  }

  /**
   * Rank relevant verified, non-deprecated skills by civ compatibility,
   * tag/query match, and runtime health score.
   */
  retrieve(options: RetrieveSkillsOptions = {}): AiSkill[] {
    const normCiv = options.civ ? normalizeSkillCiv(options.civ) : undefined;
    const wantedTags = new Set((options.tags ?? []).map(t => t.toLowerCase().trim()).filter(Boolean));
    const queryTokens = options.query ? tokenize(options.query) : [];
    const limit = Math.max(1, options.limit ?? 8);

    const scored: { skill: AiSkill; score: number }[] = [];
    for (const skill of this.skills.values()) {
      if (!skill.verified || skill.deprecated) continue;
      if (normCiv && !skill.civs.includes(normCiv)) continue;

      let score = 0;
      if (normCiv) {
        score += 10;
        if (skill.civs.length === 1 && skill.civs[0] === normCiv) score += 2;
      }

      const skillTagsLower = skill.tags.map(t => t.toLowerCase());
      for (const tag of wantedTags) {
        if (skillTagsLower.includes(tag)) score += 4;
      }

      if (queryTokens.length > 0) {
        const idNameTags = `${skill.id} ${skill.name} ${skill.tags.join(' ')}`.toLowerCase();
        const descLower = skill.description.toLowerCase();
        for (const tok of queryTokens) {
          if (idNameTags.includes(tok)) score += 3;
          else if (descLower.includes(tok)) score += 1.5;
        }
      }

      if (skill.author === 'llm') score += 0.5;
      score += healthScore(skill.metrics);

      scored.push({ skill, score });
    }

    scored.sort((a, b) =>
      (b.score - a.score) ||
      (b.skill.version - a.skill.version) ||
      a.skill.id.localeCompare(b.skill.id),
    );

    return scored.slice(0, limit).map(entry => cloneSkill(entry.skill));
  }

  /** Lightweight UI-friendly summary omitting code/history unless `includeCode: true`. */
  snapshot(options: { includeCode?: boolean; civ?: string } = {}): SkillLibrarySnapshot {
    const normCiv = options.civ ? normalizeSkillCiv(options.civ) : undefined;
    const summaries: SkillSummary[] = [];
    let verifiedCount = 0;
    let llmCount = 0;

    for (const skill of this.skills.values()) {
      if (normCiv && !skill.civs.includes(normCiv)) continue;
      if (skill.verified && !skill.deprecated) verifiedCount++;
      if (skill.author === 'llm' && !skill.deprecated) llmCount++;
      const avgMs = skill.metrics.invocations > 0
        ? Math.round((skill.metrics.totalMs / skill.metrics.invocations) * 1000) / 1000
        : 0;
      summaries.push({
        id: skill.id,
        name: skill.name,
        version: skill.version,
        civs: [...skill.civs],
        tags: [...skill.tags],
        description: skill.description,
        author: skill.author,
        verified: skill.verified,
        ...(skill.deprecated ? { deprecated: true } : {}),
        updatedAt: skill.updatedAt,
        invocations: skill.metrics.invocations,
        avgMs,
        maxMs: Math.round(skill.metrics.maxMs * 1000) / 1000,
        commandsEmitted: skill.metrics.commandsEmitted,
        commandsRejected: skill.metrics.commandsRejected,
        runtimeErrors: skill.metrics.runtimeErrors,
        ...(options.includeCode ? { code: skill.code } : {}),
      });
    }

    summaries.sort((a, b) => a.id.localeCompare(b.id));
    return {
      totalCount: summaries.length,
      verifiedCount,
      llmCount,
      skills: summaries,
    };
  }
}
