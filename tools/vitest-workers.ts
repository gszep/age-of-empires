/**
 * The vitest worker ceiling, in its own module so the test suite can pin it
 * without importing the whole dev config. About one worker per physical core
 * (at least four), capped at sixteen: the half-of-threads term below already
 * bounds SMT hosts at their physical-core count — on the 6-core/12-thread
 * verification host, 8 SMT workers made 18 s owned simulations take ~25 s of
 * their 30 s clock, while 6 workers kept them at 17–20 s for +20 s suite wall
 * time (#299) — so a 16-worker ceiling only lifts big hosts: a 32-core host
 * now runs 16 workers (half its cores, still leaving room for play and
 * build) instead of the old 8. File isolation remains enabled; CLI/env
 * worker overrides still win.
 */
export const maxTestWorkers = (parallelism: number): number =>
  Math.min(16, parallelism, Math.max(4, Math.ceil(parallelism / 2)));
