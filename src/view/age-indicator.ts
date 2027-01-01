/**
 * Pure presentation helpers for the topbar Age indicator:
 * - Live age-advance detection & clamped `[0..99]%` progress (`activeAgeAdvance`)
 * - Concise topbar readout (`"Dark Age"` vs `"Advancing to Feudal Age (64%)"`)
 * - Strictly own-player next-age requirement tooltip (cost + qualifying buildings)
 *
 * 100% presentation-only; zero simulation/replay impact.
 */

import { AGE_NAMES, TICK_SECONDS } from '../sim/data';
import { rulesForPlayer } from '../sim/civilizations';
import { playerFor } from '../sim/army-teams';
import { researchSecondsFor, technologyRequirementsMet } from '../sim/technologies';
import type { GameState, PlayerId, ReadonlyGameState } from '../sim/types';
import { describeTechnologyPrerequisites } from './command-help';
import { costLabel } from './names';

export interface AgeAdvanceInfo {
  targetAge: number;
  targetAgeName: string;
  /** Clamped `[0..99]` percentage (never premature 100% while still researching). */
  percent: number;
  /** Fractional progress in `[0, 1)`. */
  fraction: number;
}

/**
 * Detect if any living completed owned Town Center is currently researching an
 * Age advance (Feudal / Castle / Imperial) and compute clamped `[0..99]%` progress.
 */
export function activeAgeAdvance(state: ReadonlyGameState, owner: PlayerId): AgeAdvanceInfo | undefined {
  const player = playerFor(state, owner);
  if (!player) return undefined;
  const rules = rulesForPlayer(state as GameState, owner);
  for (const entity of state.entities) {
    if (entity.dead || entity.owner !== owner || entity.kind !== 'town-center' || entity.buildProgress !== undefined) {
      continue;
    }
    if (!entity.researching) continue;
    const techKey = entity.researching.tech;
    const tech = rules.technologies[techKey];
    if (tech?.grantsAge === undefined) continue;
    const totalTicks = Math.max(1, researchSecondsFor(state as GameState, owner, techKey) / TICK_SECONDS);
    const raw = 1 - entity.researching.remainingTicks / totalTicks;
    const fraction = Number.isFinite(raw) ? Math.max(0, Math.min(0.9999, raw)) : 0;
    const percent = Math.max(0, Math.min(99, Math.floor(fraction * 100)));
    return {
      targetAge: tech.grantsAge,
      targetAgeName: AGE_NAMES[tech.grantsAge] ?? `Age ${tech.grantsAge + 1}`,
      percent,
      fraction,
    };
  }
  return undefined;
}

/**
 * Format the top-center Age banner text:
 * - `"Dark Age"` normally
 * - `"Advancing to Feudal Age (64%)"` while researching an Age advance.
 */
export function formatAgeBannerText(
  state: ReadonlyGameState,
  owner: PlayerId,
  fallbackAgeName?: string,
): string {
  const advancing = activeAgeAdvance(state, owner);
  if (advancing) {
    return `Advancing to ${advancing.targetAgeName} (${advancing.percent}%)`;
  }
  const age = state.players[owner]?.age ?? 0;
  return fallbackAgeName ?? AGE_NAMES[age] ?? 'Dark Age';
}

/**
 * Build a concise hover tooltip for the topbar Age indicator showing current
 * age, next-age Food/Gold cost, and qualifying building requirements (strictly
 * own `owner` only — never inspects enemy buildings or research).
 */
export function formatAgeBannerTooltip(state: ReadonlyGameState, owner: PlayerId): string {
  const player = playerFor(state, owner);
  if (!player) return 'Dark Age';
  const currentAgeName = AGE_NAMES[player.age] ?? 'Dark Age';
  const advancing = activeAgeAdvance(state, owner);
  if (advancing) {
    return `${currentAgeName} — Advancing to ${advancing.targetAgeName} (${advancing.percent}%)`;
  }
  if (player.age >= 3) {
    return `${currentAgeName} (Maximum Age)`;
  }
  const rules = rulesForPlayer(state as GameState, owner);
  const nextAge = player.age + 1;
  const nextTech = Object.values(rules.technologies).find(t => t.grantsAge === nextAge);
  if (!nextTech) return currentAgeName;
  const nextName = AGE_NAMES[nextAge] ?? nextTech.name;
  const cost = costLabel(nextTech.cost);
  const unmet = technologyRequirementsMet(state as GameState, owner, nextTech)
    ? []
    : describeTechnologyPrerequisites(state as GameState, owner, nextTech);
  const reqSummary = unmet.length ? unmet.join('; ') : 'Requirements met';
  return `${currentAgeName} · Next: ${nextName} (${cost}) · ${reqSummary}`;
}
