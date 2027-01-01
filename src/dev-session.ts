/**
 * Dev-only match persistence across page reloads.
 *
 * Simulation, protocol, and `main.ts` edits cannot be hot-swapped (patching
 * tick logic into an already-ticked GameState risks diverging from a
 * deterministic replay), so they fall back to a full reload and would restart
 * the match being used to reproduce a bug. Snapshotting the state into
 * sessionStorage keeps that match across the reload.
 *
 * The same divergence caveat applies to the snapshot itself: a state produced
 * by older tick logic is resumed under newer logic, so it is not equivalent to
 * replaying the seed. That is acceptable for eyeballing a rendering change and
 * never runs in a production build. Use the menu's restart to drop it.
 */
import type { GameRules } from './sim/data';
import type { GameState } from './sim/types';
import { validGameMode, validMatchSetup, type MatchSetup } from './match-setup';
import { seedFrom } from './sim/random';
import { civilizationRules } from './sim/civilizations';
import { validPopulationLimit } from './sim/population';
import { validWonderVictory } from './sim/wonder';
import { assertSeatInvariant, playerFor } from './sim/army-teams';

const KEY = 'open-empires-lab:dev-session';
/**
 * Bumped whenever a resumed snapshot would no longer be read correctly.
 *
 * Exported because the probes write snapshots too, and a probe that writes a
 * stale version is not an error — `loadSession` simply declines it and the
 * page starts a fresh match, so the probe photographs the wrong thing and says
 * nothing. `tools/probes/snapshot.ts` had been doing exactly that since this
 * went to 2.
 */
export const SNAPSHOT_VERSION = 3;
const VERSION = SNAPSHOT_VERSION;

interface Snapshot {
  version: number;
  rulesOrigin: string;
  state: Omit<GameState, 'rules'>;
  setup?: MatchSetup;
}
const compatibleSnapshot = (snapshot: Snapshot): boolean => snapshot.version === VERSION
  || (snapshot.version === 2 && snapshot.state.mode === undefined);

export function saveSession(state: GameState, setup?: MatchSetup): void {
  if (!import.meta.env.DEV) return;
  try {
    const { rules, ...rest } = state;
    const snapshot: Snapshot = { version: VERSION, rulesOrigin: rules.origin, state: rest, setup };
    sessionStorage.setItem(KEY, JSON.stringify(snapshot));
  } catch {
    // Quota exceeded or storage unavailable: a lost snapshot is not an error.
  }
}

/** Restores a snapshot, or undefined when absent, stale, or unreadable. */
export function loadSession(rules: GameRules): GameState | undefined {
  if (!import.meta.env.DEV) return undefined;
  try {
    const raw = sessionStorage.getItem(KEY);
    if (!raw) return undefined;
    const snapshot = JSON.parse(raw) as Snapshot;
    // Rules are not restored: a re-import must take effect, and a snapshot
    // taken under different content would resume against mismatched entities.
    if (!compatibleSnapshot(snapshot) || snapshot.rulesOrigin !== rules.origin) return undefined;
    if (!validGameMode(snapshot.state.mode)) return undefined;
    if (!validPopulationLimit(snapshot.state.populationLimit)) return undefined;
    if (!validWonderVictory(snapshot.state.wonderVictory)) return undefined;
    assertSeatInvariant(snapshot.state, true);
    if (![1, 2].every(player => civilizationRules(rules, playerFor(snapshot.state, player as 1 | 2).civilization))) return undefined;
    return { ...snapshot.state, rules };
  } catch {
    return undefined;
  }
}

export function clearSession(): void {
  try {
    sessionStorage.removeItem(KEY);
  } catch {
    // Storage unavailable; nothing to clear.
  }
}

export function loadSessionSetup(rules: GameRules): MatchSetup | undefined {
  try {
    const saved: Snapshot = JSON.parse(sessionStorage.getItem(KEY) ?? 'null');
    if (saved && compatibleSnapshot(saved) && saved.rulesOrigin === rules.origin && validMatchSetup(saved.setup)
      && seedFrom(saved.setup.seed) === saved.state.matchSeed
      && saved.setup.populationLimit === saved.state.populationLimit
      && !!saved.setup.wonderVictory === !!saved.state.wonderVictory
      && (saved.setup.mode ?? 'random-map') === (saved.state.mode ?? 'random-map')) return saved.setup;
  } catch { /* old or unavailable session */ }
  return;
}
