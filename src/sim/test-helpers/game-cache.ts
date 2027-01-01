import type { GameState } from '../types';

const bases = new Map<string, GameState>();

/**
 * createGame for test setup: the first call for a key generates the board and
 * records it; later calls replay a deep clone. createGame is deterministic in
 * its arguments — the suite's own tests pin that — so a replay is
 * byte-identical to a fresh generation (a replay is also much cheaper: a
 * clone is ~60 ms where a Black Forest generation is ~450 ms). The one place
 * where two *different* arguments name one board is pinned by an explicit
 * alias test (see regicide.test.ts) before its tests rely on it here.
 *
 * Keys must name every argument that can change the board, and a test that
 * compares two creations of the same key — a determinism check — must keep
 * one side on plain createGame: both sides served from one recorded base
 * would compare a clone with itself. Served states are private deep clones;
 * mutating one never reaches the recorded base or another test.
 *
 * Recorded bases are retained for the rest of the file's run. That is
 * deliberate and measured: a probe holding fifty ~4.6 MB boards found no
 * slowdown in later createGame calls (902 -> 399 ms/board across phases, no
 * retention pattern) in both a plain script and a vitest worker with the
 * suite's allocation churn, so no eviction machinery is worth carrying. The
 * only cost is the memory itself (~231 MB for the largest user, regicide's
 * fifty black-forest boards; this file holds at most three).
 */
export function cachedGame(key: string, create: () => GameState): GameState {
  let base = bases.get(key);
  if (!base) bases.set(key, base = create());
  const shared = base.rules;
  base.rules = undefined as never;
  try {
    return { ...structuredClone(base), rules: shared };
  } finally {
    base.rules = shared;
  }
}
