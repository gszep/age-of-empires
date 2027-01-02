/**
 * Pure presentation milestone event feed for AoE2:DE matches:
 * - Age advances (public for all players)
 * - Technology research completions (strictly local viewer only — never leaks enemy tech)
 * - Wonder construction started / completed (public)
 * - Player defeat (public)
 *
 * Auto-fades entries after 5.5s, caps visible rows at 4, stays silent on the
 * initial baseline or viewer switch, and renders via pure DOM (`createElement`
 * / `textContent`, zero `innerHTML`). 100% presentation-only; zero sim impact.
 */

import { AGE_NAMES } from '../sim/data';
import { occupiedSeats, playerFor } from '../sim/army-teams';
import { rulesForPlayer } from '../sim/civilizations';
import type { GameState, PlayerId } from '../sim/types';
import { defeatedSeats } from './cues';
import { displayName } from './names';

export const EVENT_FEED_TTL_MS = 5500;
export const EVENT_FEED_MAX_ROWS = 4;

export type MilestoneKind = 'age-up' | 'research' | 'wonder' | 'defeat';

export interface MilestoneEvent {
  id: number;
  kind: MilestoneKind;
  text: string;
  createdAtMs: number;
  expiresAtMs: number;
}

const AGE_TECH_KEYS: ReadonlySet<string> = new Set([
  'feudal-age',
  'castle-age',
  'imperial-age',
]);

const INTERNAL_AUTO_TECH_KEY = /^(?:automatic(?:[-_\s]|$)|dat-tech-\d+$)/i;
const INTERNAL_AUTO_TECH_NAME = /^Automatic\b/i;

/**
 * Filter internal/automatic DAT bonus technologies (such as `automatic-138` /
 * `Automatic 138` granted by `activateAutomaticTechnologies`) from the
 * player-facing `Research complete:` toast while preserving real player
 * technologies (#463).
 */
export function isInternalAutomaticTech(
  techKey: string,
  techName?: string,
  hasNamedTechnology = true,
  isAutomaticBonusNode = false,
): boolean {
  const key = techKey.trim();
  if (!key || INTERNAL_AUTO_TECH_KEY.test(key)) return true;
  if (techName !== undefined && INTERNAL_AUTO_TECH_NAME.test(techName.trim())) return true;
  if (!hasNamedTechnology && isAutomaticBonusNode) return true;
  return false;
}

function playerLabel(
  player: PlayerId,
  viewer: PlayerId,
  seatNames?: Partial<Record<PlayerId, string>>,
): string {
  const named = seatNames?.[player]?.trim();
  if (named) return named;
  return player === viewer ? 'You' : `Player ${player}`;
}

export class MatchEventFeedTracker {
  private initialized = false;
  private lastViewer: PlayerId | undefined;
  private readonly knownAges = new Map<PlayerId, number>();
  private readonly knownOwnResearched = new Set<string>();
  private readonly knownWonders = new Map<number, 'started' | 'completed'>();
  private readonly knownDefeated = new Set<PlayerId>();
  private entries: MilestoneEvent[] = [];
  private nextId = 1;

  /** Clear all baseline state and visible entries (on match reset/replay load). */
  reset(): void {
    this.initialized = false;
    this.lastViewer = undefined;
    this.knownAges.clear();
    this.knownOwnResearched.clear();
    this.knownWonders.clear();
    this.knownDefeated.clear();
    this.entries = [];
  }

  /** Current non-expired visible milestone entries (at most `EVENT_FEED_MAX_ROWS`). */
  visible(nowMs: number): readonly MilestoneEvent[] {
    this.prune(nowMs);
    return this.entries;
  }

  /**
   * Poll authoritative `state` for new milestones as seen by `viewer`.
   * First call after construction/reset or any viewer switch establishes a
   * silent baseline without emitting historical toasts.
   */
  poll(
    state: GameState,
    viewer: PlayerId,
    nowMs: number,
    seatNames?: Partial<Record<PlayerId, string>>,
  ): readonly MilestoneEvent[] {
    const seats = occupiedSeats(state);
    if (!this.initialized || this.lastViewer !== viewer) {
      this.seedBaseline(state, viewer, seats);
      return this.entries;
    }

    const push = (kind: MilestoneKind, text: string): void => {
      this.entries.push({
        id: this.nextId++,
        kind,
        text,
        createdAtMs: nowMs,
        expiresAtMs: nowMs + EVENT_FEED_TTL_MS,
      });
    };

    // 1. Public Age advances for every occupied seat.
    for (const seat of seats) {
      const age = state.players[seat]?.age ?? 0;
      const prev = this.knownAges.get(seat) ?? age;
      if (age > prev) {
        const who = playerLabel(seat, viewer, seatNames);
        const ageName = AGE_NAMES[age] ?? `Age ${age + 1}`;
        push('age-up', `${who} advanced to the ${ageName}`);
      }
      this.knownAges.set(seat, age);
    }

    // 2. Own technology research completions ONLY (never inspect enemy tech!).
    const own = playerFor(state, viewer);
    if (own) {
      const rules = rulesForPlayer(state, viewer);
      const bonusNodes = rules.civilizationBonuses?.nodes;
      for (const techKey of own.researched) {
        if (this.knownOwnResearched.has(techKey)) continue;
        this.knownOwnResearched.add(techKey);
        if (AGE_TECH_KEYS.has(techKey)) continue;
        const tech = rules.technologies[techKey];
        let isAutoNode = false;
        if (!tech && bonusNodes) {
          for (const node of Object.values(bonusNodes)) {
            if (node.key === techKey && node.automatic) { isAutoNode = true; break; }
          }
        }
        // Check key & known name BEFORE displayName(), since internal keys like
        // `automatic--2` contain consecutive hyphens that crash displayName().
        if (isInternalAutomaticTech(techKey, tech?.name, tech !== undefined, isAutoNode)) continue;
        const techName = tech?.name ?? displayName(techKey);
        if (isInternalAutomaticTech(techKey, techName, tech !== undefined, isAutoNode)) continue;
        push('research', `Research complete: ${techName}`);
      }
    }

    // 3. Public Wonder construction started / completed.
    for (const entity of state.entities) {
      if (entity.dead || entity.kind !== 'wonder' || entity.owner === 0) continue;
      const owner = entity.owner as PlayerId;
      const stage: 'started' | 'completed' = entity.buildProgress !== undefined ? 'started' : 'completed';
      const prev = this.knownWonders.get(entity.id);
      if (prev !== stage) {
        const who = playerLabel(owner, viewer, seatNames);
        if (stage === 'started' && prev === undefined) {
          push('wonder', `${who} started constructing a Wonder`);
        } else if (stage === 'completed') {
          push('wonder', `${who} completed a Wonder!`);
        }
        this.knownWonders.set(entity.id, stage);
      }
    }

    // 4. Public player defeats.
    for (const seat of defeatedSeats(state)) {
      if (this.knownDefeated.has(seat)) continue;
      this.knownDefeated.add(seat);
      const who = playerLabel(seat, viewer, seatNames);
      push('defeat', `${who} has been defeated`);
    }

    this.prune(nowMs);
    return this.entries;
  }

  private seedBaseline(state: GameState, viewer: PlayerId, seats: readonly PlayerId[]): void {
    this.knownAges.clear();
    this.knownOwnResearched.clear();
    this.knownWonders.clear();
    this.knownDefeated.clear();
    this.entries = [];

    for (const seat of seats) {
      this.knownAges.set(seat, state.players[seat]?.age ?? 0);
    }
    const own = playerFor(state, viewer);
    if (own) {
      for (const techKey of own.researched) this.knownOwnResearched.add(techKey);
    }
    for (const entity of state.entities) {
      if (entity.dead || entity.kind !== 'wonder' || entity.owner === 0) continue;
      this.knownWonders.set(entity.id, entity.buildProgress !== undefined ? 'started' : 'completed');
    }
    for (const seat of defeatedSeats(state)) {
      this.knownDefeated.add(seat);
    }
    this.initialized = true;
    this.lastViewer = viewer;
  }

  private prune(nowMs: number): void {
    this.entries = this.entries.filter(entry => nowMs < entry.expiresAtMs);
    if (this.entries.length > EVENT_FEED_MAX_ROWS) {
      this.entries = this.entries.slice(this.entries.length - EVENT_FEED_MAX_ROWS);
    }
  }
}

/** Pure DOM renderer (zero `innerHTML`) for `#event-feed`. */
export function renderEventFeed(container: HTMLElement, entries: readonly MilestoneEvent[]): void {
  container.hidden = entries.length === 0;
  container.replaceChildren();
  for (const entry of entries) {
    const row = document.createElement('div');
    row.className = `event-feed-row event-feed-${entry.kind}`;
    row.dataset.milestone = entry.kind;
    row.textContent = entry.text;
    container.append(row);
  }
}
