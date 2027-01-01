/**
 * Deterministic earned Dark -> Feudal progression & per-tick single-tick
 * motion-jump (#371) audit runner.
 *
 * Kept free of Node builtins, `process`, and external packages so `sweep.test.ts`
 * can run a real `stepGame` + `exampleAiCommands(observe(state, 1))` earned
 * Feudal buildup while remaining non-opaque to `tools/test-selection.mjs`.
 */
import { exampleAiCommands } from '../../src/sim/ai.ts';
import { isBuilding } from '../../src/sim/data.ts';
import { applyCommand, createGame, recalculatePopulation, stepGame } from '../../src/sim/game.ts';
import { observe } from '../../src/sim/observe.ts';
import { createVisibility, updateVisibility } from '../../src/sim/visibility.ts';
import {
  QUALIFYING_DARK_AGE_BUILDINGS,
  SINGLE_TICK_JUMP_THRESHOLD,
  createMotionJumpTracker,
  evaluateEarnedFeudalAudit,
} from './lib.mjs';

const RESOURCES = ['food', 'wood', 'gold', 'stone'];

const totalBank = playerState =>
  RESOURCES.reduce((sum, key) => sum + (playerState?.[key] ?? 0), 0);

/**
 * Crops a real generated Arabia v5 opening neighborhood around Player 1's Town
 * Center onto a compact `windowTiles x windowTiles` board (default `48 x 48`),
 * keeping genuine starting resources (`200 food, 200 wood, 100 gold, 0 stone`),
 * straggler trees, herdables, berries, gold, stone, woodline, and terrain
 * elevation while cutting fog-of-war grid work ~6x for fast unit tests.
 */
export function createCompactDarkAgeBoard(seed = 7, rules = undefined, windowTiles = 48) {
  const state = createGame(seed, rules, undefined, 'arabia');
  const win = Math.max(36, Math.min(state.width, Math.floor(windowTiles)));
  const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center');
  if (!tc) return state;

  // Keep Player 1's shifted TC on the left half (`x < win / 2`) so `ai.ts`
  // keeps the exact same `+1` inward placement orientation as full Arabia.
  const targetTcX = Math.min(20, Math.floor(win * 0.42));
  const ox = Math.max(0, Math.min(state.width - win, Math.round(tc.position.x - targetTcX)));
  const oy = Math.max(0, Math.min(state.height - win, Math.round(tc.position.y - win / 2)));

  const oldWidth = state.width;
  const terrain = new Array(win * win).fill(0);
  const elevation = new Array(win * win).fill(0);
  for (let y = 0; y < win; y++) {
    for (let x = 0; x < win; x++) {
      const srcIdx = (y + oy) * oldWidth + (x + ox);
      const dstIdx = y * win + x;
      terrain[dstIdx] = state.terrain[srcIdx] ?? 0;
      elevation[dstIdx] = state.elevation[srcIdx] ?? 0;
    }
  }

  const kept = [];
  for (const entity of state.entities) {
    if (entity.owner === 2) {
      if (entity.kind === 'town-center') {
        // Park Player 2's TC in the far corner on dry level ground so conquest
        // victory stays open throughout Player 1's Dark -> Feudal economy buildup.
        entity.position = { x: win - 3, y: win - 3 };
        kept.push(entity);
      }
      continue;
    }
    const nx = entity.position.x - ox;
    const ny = entity.position.y - oy;
    if (entity.owner === 1) {
      entity.position = {
        x: Math.max(1.5, Math.min(win - 1.5, nx)),
        y: Math.max(1.5, Math.min(win - 1.5, ny)),
      };
      kept.push(entity);
      continue;
    }
    // Keep Gaia resources & herdables inside the cropped window with clear
    // margin around the parked opponent Town Center at `(win - 3, win - 3)`.
    if (nx >= 1.5 && nx <= win - 2.5 && ny >= 1.5 && ny <= win - 2.5
      && !(nx >= win - 6.5 && ny >= win - 6.5)) {
      entity.position = { x: nx, y: ny };
      kept.push(entity);
    }
  }

  const p2Elevation = elevation[(win - 3) * win + (win - 3)] ?? 0;
  for (let y = win - 6; y < win; y++) {
    for (let x = win - 6; x < win; x++) {
      if (x >= 0 && y >= 0) {
        terrain[y * win + x] = 0;
        elevation[y * win + x] = p2Elevation;
      }
    }
  }

  state.width = win;
  state.height = win;
  state.terrain = terrain;
  state.elevation = elevation;
  delete state.landIds;
  state.entities = kept;
  state.visibility = createVisibility(state);
  recalculatePopulation(state);
  updateVisibility(state);
  return state;
}

/**
 * Runs a real tick-by-tick Dark -> Feudal economy buildup from `state`'s
 * uncheated starting resources using public commands (`exampleAiCommands` by
 * default) while inspecting EVERY single tick for `> jumpThreshold` motion
 * jumps (#371).
 */
export function runEarnedFeudalAudit(state, {
  player = 1,
  maxTicks = 18000,
  decideEveryTicks = 20,
  settleTicksAfterFeudal = 40,
  jumpThreshold = SINGLE_TICK_JUMP_THRESHOLD,
  driver = undefined,
  afterStep = undefined,
} = {}) {
  const seat = state.players[player];
  const startAge = seat.age;
  const startingFood = seat.food;
  const startingVillagers = state.entities.filter(
    e => !e.dead && e.owner === player && e.kind === 'villager',
  ).length;

  const jumpTracker = createMotionJumpTracker({
    threshold: jumpThreshold,
    isMobileUnit: entity =>
      !entity.dead && entity.owner !== 0 && !isBuilding(entity.kind),
  });
  jumpTracker.step(state.tick, state.entities);

  let injectedResources = 0;
  let feudalCommandAccepted = false;
  let feudalStartedTick = null;
  let feudalCompletedTick = null;
  let settleRemaining = null;
  let woodCampBusyTicks = 0;
  let ticksElapsed = 0;

  const decide = driver ?? ((gameState, seatId) => exampleAiCommands(observe(gameState, seatId)));

  while (ticksElapsed < maxTicks) {
    if (ticksElapsed % decideEveryTicks === 0) {
      const bankBeforeDriver = totalBank(state.players[player]);
      const commands = decide(state, player) ?? [];
      const bankAfterDecide = totalBank(state.players[player]);
      if (bankAfterDecide > bankBeforeDriver + 1e-6) {
        injectedResources += bankAfterDecide - bankBeforeDriver;
      }
      for (const cmd of commands) {
        const beforeApply = totalBank(state.players[player]);
        const res = applyCommand(state, cmd);
        const afterApply = totalBank(state.players[player]);
        // Public commands in Dark Age only spend or refund cancelled queues;
        // a command handler does not mint resources out of thin air.
        if (cmd.kind !== 'cancel-train' && cmd.kind !== 'cancel-research' && cmd.kind !== 'sell'
          && afterApply > beforeApply + 1e-6) {
          injectedResources += afterApply - beforeApply;
        }
        if (res.ok && cmd.kind === 'research' && cmd.player === player && cmd.tech === 'feudal-age') {
          feudalCommandAccepted = true;
        }
      }
    }

    stepGame(state);
    ticksElapsed++;
    if (afterStep) afterStep(state, state.tick);
    jumpTracker.step(state.tick, state.entities);

    const tc = state.entities.find(e => !e.dead && e.owner === player && e.kind === 'town-center');
    if (feudalStartedTick === null && tc?.researching?.tech === 'feudal-age') {
      feudalStartedTick = state.tick;
    }

    // Track busy wood-camp intervals (#371 geometry: >= 2 workers active beside
    // a completed lumber camp or settlement).
    const camps = state.entities.filter(e =>
      !e.dead && e.owner === player && e.buildProgress === undefined
      && (e.kind === 'lumber-camp' || e.kind === 'settlement'));
    if (camps.length > 0) {
      const activeNearCamp = state.entities.filter(e =>
        !e.dead && e.owner === player && e.kind === 'villager'
        && e.activity !== 'idle'
        && camps.some(c => Math.hypot(e.position.x - c.position.x, e.position.y - c.position.y) <= 6));
      if (activeNearCamp.length >= 2) woodCampBusyTicks++;
    }

    if (feudalCompletedTick === null && state.players[player].age >= 1) {
      feudalCompletedTick = state.tick;
      settleRemaining = settleTicksAfterFeudal;
    } else if (settleRemaining !== null) {
      settleRemaining--;
      if (settleRemaining <= 0) break;
    }
  }

  const completedBuildings = state.entities
    .filter(e => !e.dead && e.owner === player && isBuilding(e.kind) && e.buildProgress === undefined)
    .map(e => e.kind);
  const qualifyingBuildings = completedBuildings.filter(kind =>
    QUALIFYING_DARK_AGE_BUILDINGS.includes(kind));
  const finalVillagers = state.entities.filter(
    e => !e.dead && e.owner === player && e.kind === 'villager',
  ).length;

  const trace = {
    startAge,
    finalAge: state.players[player].age,
    startingFood,
    injectedResources: Math.round(injectedResources * 1000) / 1000,
    completedBuildings,
    qualifyingBuildings,
    startingVillagers,
    finalVillagers,
    villagersTrained: Math.max(0, finalVillagers - startingVillagers),
    woodCampBusyTicks,
    feudalCommandAccepted,
    feudalStartedTick,
    feudalCompletedTick,
    ticksElapsed,
    maxTicks,
    jumpSummary: jumpTracker.summary(),
  };

  return {
    ...evaluateEarnedFeudalAudit(trace),
    trace,
  };
}
