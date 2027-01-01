#!/usr/bin/env node
/**
 * First-15-minutes playtest sweep, headless side (#378): a fast deterministic
 * checker that plays the opening fifteen minutes of real games through the
 * simulation's own public commands and reports every invariant the opening is
 * supposed to hold. No browser, no assets, no shared server: `createGame`
 * deals real Arabia and Black Forest boards and `stepGame` runs them.
 *
 * Run:  npx tsx tools/playtest-sweep/sim-sweep.mjs [--maps=arabia,black-forest]
 *           [--seeds=7,13] [--minutes=15] [--out=.local/playtest-sweep/sim-sweep.json]
 *           [--public=/path/to/public]
 *
 * The report names the exact first failing check per scenario; a baseline
 * revision is expected to fail some — that is the sweep finding bugs, not the
 * sweep being broken.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { FALLBACK_RULES, rulesFromManifest } from '../../src/sim/data.ts';
import { civilizationRules } from '../../src/sim/civilizations.ts';
import { applyCommand, createGame, GameSetupError, gameTimeSeconds, placementLegal, stepGame } from '../../src/sim/game.ts';
import { createCueWatcher, pollCues } from '../../src/view/cues.ts';
import {
  SINGLE_TICK_JUMP_THRESHOLD,
  SOLID_RESOURCE_NODES,
  auditGatherAndHerdableAudio,
  check,
  createMotionJumpTracker,
  formatReport,
  isFailure,
  oscillationScore,
  overlapDepth,
  solidResourceClearance,
  stuckIdle,
  summarize,
} from './lib.mjs';
import { runEarnedFeudalAudit } from './earned-age.mjs';
import {
  ARABIA_DE_OPENING_BOUNDS,
  DE_LUMBERJACK_TELEMETRY,
  GOLD_CROWD_PROBE,
  STACK_STREAK_SAMPLES,
  STANDOFF_SLACK_TILES,
  evaluateArabiaOpeningBounds,
  goldCrowdClean,
  isSevereUnitOverlap,
  lumberjackParityOk,
  noSevereCoMinerStacking,
  noSolidPenetration,
  penetratesSolidResource,
} from './parity-bounds.mjs';

const TICKS_PER_SECOND = 20; // the simulation's own clock
const VILLAGER_SIGHT = 4; // the villager's own line of sight, in tiles
const RALLY_DEADLINE_TICKS = 9000; // 7.5 game-minutes to train, gather and bank
const MOBILE_KINDS = ['villager', 'scout-cavalry', 'militia', 'man-at-arms'];
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

const own = (state, kind, owner = 1) =>
  state.entities.filter(e => e.kind === kind && e.owner === owner && !e.dead);
const tcOf = state => own(state, 'town-center')[0];
const nodesOf = (state, node) => state.entities
  .filter(e => e.kind === 'resource' && e.node === node && !e.dead && (e.amount ?? 0) > 0);
const nearest = (list, from) => list
  .map(e => ({ e, d: Math.hypot(e.position.x - from.x, e.position.y - from.y) }))
  .sort((a, b) => a.d - b.d)[0];
const herdables = state => state.entities
  .filter(e => e.kind === 'sheep' && !e.dead && (e.amount ?? 0) > 0)
  .map(e => ({ e, d: Math.hypot(e.position.x - tcOf(state).position.x, e.position.y - tcOf(state).position.y) }))
  .sort((a, b) => a.d - b.d);
const step = (state, ticks) => { for (let i = 0; i < ticks; i++) stepGame(state); };
const bankOf = state => ['food', 'wood', 'gold', 'stone'].reduce((sum, r) => sum + state.players[1][r], 0);

/** Load owned rules & manifests when available so imported DAT prereqs & audio
 * coverage can be audited; cleanly degrades when absent. */
function loadOptionalPublication(publicDir) {
  const contentPath = resolve(publicDir, 'imported/aoe2/manifest.json');
  const audioPath = resolve(publicDir, 'imported/aoe2/audio/manifest.json');
  let contentManifest;
  let importedRules;
  let audioManifest;
  if (existsSync(contentPath)) {
    contentManifest = JSON.parse(readFileSync(contentPath, 'utf8'));
    importedRules = rulesFromManifest(contentManifest);
  }
  if (existsSync(audioPath)) {
    audioManifest = JSON.parse(readFileSync(audioPath, 'utf8'));
  }
  return { publicDir, contentManifest, importedRules, audioManifest };
}

/** The nearest legal spot for a building, scanning out from `near` the way the
 * UI's placement does; the caller asserts it found one. */
function freeSpot(state, kind, near, minRadius = 1, maxRadius = 18) {
  for (let radius = minRadius; radius <= maxRadius; radius += 0.5) {
    for (let angle = 0; angle < 40; angle++) {
      const at = {
        x: near.x + Math.cos(angle * Math.PI / 20) * radius,
        y: near.y + Math.sin(angle * Math.PI / 20) * radius,
      };
      if (placementLegal(state, kind, at).ok) return at;
    }
  }
  return undefined;
}

/** Find a legal building spot at least `minSeparation` tiles from `avoid`. */
function separatedSpot(state, kind, near, avoid, minSeparation = 5) {
  for (let radius = 2; radius <= 22; radius += 0.5) {
    for (let angle = 0; angle < 48; angle++) {
      const at = {
        x: near.x + Math.cos(angle * Math.PI / 24) * radius,
        y: near.y + Math.sin(angle * Math.PI / 24) * radius,
      };
      if (Math.hypot(at.x - avoid.x, at.y - avoid.y) < minSeparation) continue;
      if (placementLegal(state, kind, at).ok) return at;
    }
  }
  return undefined;
}

/** Build one building with one builder and wait for completion. Reports what
 * the build actually spent, so a wrong price fails the check, not the clock. */
function buildAndComplete(state, kind, builder, near, deadlineTicks = 8000, minRadius = 1) {
  const cost = state.rules.buildings[kind].cost;
  for (const resource of ['food', 'wood', 'gold', 'stone']) state.players[1][resource] += cost[resource];
  const at = freeSpot(state, kind, near, minRadius, Math.max(18, minRadius + 14));
  if (!at) return { ok: false, reason: `no legal ${kind} placement near ${near.x.toFixed(0)},${near.y.toFixed(0)}` };
  const before = bankOf(state);
  const placed = applyCommand(state, { kind: 'build', player: 1, builderIds: [builder.id], building: kind, target: at });
  if (!placed.ok) return { ok: false, reason: `build refused: ${placed.reason}` };
  for (let i = 0; i < deadlineTicks; i++) {
    stepGame(state);
    const building = state.entities.find(e => e.kind === kind && e.owner === 1
      && e.buildProgress === undefined && !e.dead && Math.hypot(e.position.x - at.x, e.position.y - at.y) < 0.5);
    if (building) {
      return { ok: true, building, spent: before - bankOf(state), ticks: i };
    }
  }
  return { ok: false, reason: `${kind} did not complete within ${deadlineTicks} ticks` };
}

/**
 * Rally the town center onto an entity and train one villager; passes when
 * the trained villager works that thing and banks its resource. This is the
 * owner's #388 contract: real banking, not just a flag or an order.
 */
function rallyGathersAndBanks(state, target, resource) {
  const tc = tcOf(state);
  const before = state.entities.filter(e => e.kind === 'villager' && e.owner === 1 && !e.dead).length;
  const spawn = { order: undefined, targetId: undefined };
  applyCommand(state, { kind: 'rally', player: 1, buildingId: tc.id, target: { ...target.e.position }, targetId: target.e.id });
  const trained = applyCommand(state, { kind: 'train', player: 1, buildingId: tc.id, unit: 'villager' });
  if (!trained.ok) return { ok: false, reason: `train refused: ${trained.reason}` };
  const goal = state.players[1][resource] + 5;
  let villager;
  for (let i = 0; i < RALLY_DEADLINE_TICKS; i++) {
    stepGame(state);
    if (!villager) {
      const fresh = state.entities.filter(e => e.kind === 'villager' && e.owner === 1 && !e.dead);
      if (fresh.length > before) {
        villager = fresh[fresh.length - 1];
        spawn.order = villager.order?.kind;
        spawn.targetId = villager.order?.targetId;
      }
    }
    if (state.players[1][resource] >= goal) {
      return { ok: true, ticks: i, spawnOrder: spawn.order,
        gathering: villager?.order?.kind === 'gather' || villager?.carrying?.kind === resource };
    }
  }
  const targetNow = state.entities.find(e => e.id === target.e.id);
  return { ok: false, ticks: RALLY_DEADLINE_TICKS, spawnOrder: spawn.order,
    order: villager?.order, activity: villager?.activity, carrying: villager?.carrying,
    at: villager?.position,
    target: targetNow && { owner: targetNow.owner, amount: targetNow.amount,
      position: targetNow.position, dead: targetNow.dead },
    bank: state.players[1][resource], goal };
}

/**
 * Focused multi-miner gold pile stress test (#413): send `GOLD_CROWD_PROBE.miners`
 * villagers across an active gold cluster (one pile as obstacle between walker
 * and target pile, plus co-miners banking across the cluster) for 30
 * game-seconds and measure both solid-pile penetration (`dist < r_u + r_res -
 * STANDOFF_SLACK_TILES` against any solid resource node) and severe co-miner
 * stacking (`dist < 0.5 * (r1 + r2)` for STACK_STREAK_SAMPLES+ consecutive
 * samples). Thresholds and the verdict live in `parity-bounds.mjs`.
 */
function checkGoldMiningCrowding(seed, map, rules) {
  const state = createGame(seed, rules, undefined, map);
  const tc = tcOf(state);
  const golds = nodesOf(state, 'gold')
    .map(e => ({ e, d: Math.hypot(e.position.x - tc.position.x, e.position.y - tc.position.y) }))
    .sort((a, b) => a.d - b.d)
    .slice(0, GOLD_CROWD_PROBE.pilesScouted)
    .map(x => x.e);
  const gold = golds[0];
  if (!gold) return { ok: false, penetration: [], coMinerOverlap: [], detail: 'no gold node on board' };
  const farGold = golds[golds.length - 1] ?? gold;
  const baseVillagers = own(state, 'villager');
  if (baseVillagers.length >= 1) {
    const template = baseVillagers[0];
    while (own(state, 'villager').length < GOLD_CROWD_PROBE.miners) {
      state.entities.push({
        ...structuredClone(template),
        id: state.nextId++,
        position: { x: gold.position.x - 1.4, y: gold.position.y },
      });
    }
  }
  const miners = own(state, 'villager').slice(0, GOLD_CROWD_PROBE.miners);
  // Place miners on the side of `gold` opposite `farGold` so `directRange`
  // (`target.radius + 1.6 = 2.1`) and crowding test whether walkers cross right
  // through solid gold tiles on `farGold` / `gold`.
  const dx = gold.position.x - farGold.position.x || 1;
  const dy = gold.position.y - farGold.position.y || 0;
  const len = Math.hypot(dx, dy) || 1;
  miners.forEach((v, idx) => {
    const lateral = (idx - (GOLD_CROWD_PROBE.miners - 1) / 2) * 0.25;
    v.position = {
      x: gold.position.x + (dx / len) * 0.9 - (dy / len) * lateral,
      y: gold.position.y + (dy / len) * 0.9 + (dx / len) * lateral,
    };
  });
  // Half target the back pile across `gold`, half target `gold` directly.
  const halfCrowd = GOLD_CROWD_PROBE.miners / 2;
  applyCommand(state, {
    kind: 'order', player: 1, entityIds: miners.slice(0, halfCrowd).map(m => m.id),
    target: { ...farGold.position }, targetId: farGold.id,
  });
  applyCommand(state, {
    kind: 'order', player: 1, entityIds: miners.slice(halfCrowd).map(m => m.id),
    target: { ...gold.position }, targetId: gold.id,
  });

  const penetration = [];
  const coMinerOverlap = [];
  const streaks = new Map();
  for (let sample = 0; sample < GOLD_CROWD_PROBE.samples; sample++) {
    step(state, GOLD_CROWD_PROBE.ticksPerSample);
    const liveSolids = state.entities.filter(e => !e.dead && e.kind === 'resource'
      && SOLID_RESOURCE_NODES.includes(e.node) && (e.amount ?? 0) > 0);
    const liveMiners = miners.map(m => state.entities.find(e => e.id === m.id && !e.dead)).filter(Boolean);
    for (const miner of liveMiners) {
      for (const solid of liveSolids) {
        if (Math.abs(miner.position.x - solid.position.x) > 1.5 || Math.abs(miner.position.y - solid.position.y) > 1.5) continue;
        if (penetratesSolidResource(miner, solid, STANDOFF_SLACK_TILES)) {
          penetration.push({
            tick: state.tick, id: miner.id, node: solid.node,
            dist: Math.round(Math.hypot(miner.position.x - solid.position.x, miner.position.y - solid.position.y) * 1000) / 1000,
            allowed: Math.round((miner.radius + solid.radius - STANDOFF_SLACK_TILES) * 1000) / 1000,
          });
        }
      }
    }
    for (let a = 0; a < liveMiners.length; a++) {
      for (let b = a + 1; b < liveMiners.length; b++) {
        const key = `${liveMiners[a].id}|${liveMiners[b].id}`;
        if (isSevereUnitOverlap(liveMiners[a], liveMiners[b])) {
          const s = (streaks.get(key) ?? 0) + 1;
          streaks.set(key, s);
          if (s >= GOLD_CROWD_PROBE.stackStreakSamples) {
            coMinerOverlap.push({
              tick: state.tick, a: liveMiners[a].id, b: liveMiners[b].id,
              dist: Math.round(Math.hypot(
                liveMiners[a].position.x - liveMiners[b].position.x,
                liveMiners[a].position.y - liveMiners[b].position.y,
              ) * 1000) / 1000,
            });
            streaks.delete(key);
          }
        } else {
          streaks.delete(key);
        }
      }
    }
  }
  return { ok: goldCrowdClean({ penetration, coMinerOverlap }), penetration, coMinerOverlap };
}

/**
 * Outer-farm auto-reseed completeness + `farm_depleted` silence (#410 / #408):
 * places an outer farm >= 7.5 tiles (>4s walk) from the Town Center with no
 * nearer Mill, sets `autoReseedFarms = true` and ample wood, triggers the final
 * banking harvest (`carrying = capacity - 1`, `farm.amount = 1`), and asserts
 * BOTH that the farm re-sows cleanly after the >4s walk AND that `pollCues`
 * emits zero `farm_depleted` alerts.
 */
function checkOuterFarmAutoReseed(seed, map, rules) {
  const state = createGame(seed, rules, undefined, map);
  const tc = tcOf(state);
  const farmer = own(state, 'villager')[0];
  // Build a Mill far on the opposite side only to unlock farm placement if rules require it,
  // or enable autoReseedFarms directly via a distant Mill (>30 tiles away) so TC is the nearest drop site.
  const farMillSpot = freeSpot(state, 'mill', {
    x: Math.min(state.width - 6, Math.max(6, tc.position.x + (tc.position.x > state.width / 2 ? -24 : 24))),
    y: tc.position.y,
  }, 1, 10);
  if (farMillSpot) {
    const millRules = state.rules.buildings.mill;
    state.entities.push({
      id: state.nextId++, kind: 'mill', owner: 1, position: farMillSpot,
      hp: millRules.hp, maxHp: millRules.hp, radius: millRules.radius,
      activity: 'idle', order: { kind: 'idle' },
    });
  }
  state.players[1].autoReseedFarms = true;
  state.players[1].wood = 600;

  // Pick a legal farm spot 8.5..13 tiles from TC (>4s walk at ~0.8–1.1 tiles/s, exceeding the 3s corpse sweep).
  let farmAt;
  for (let radius = 9; radius <= 14 && !farmAt; radius += 0.5) {
    for (let angle = 0; angle < 48; angle++) {
      const candidate = {
        x: tc.position.x + Math.cos(angle * Math.PI / 24) * radius,
        y: tc.position.y + Math.sin(angle * Math.PI / 24) * radius,
      };
      if (farMillSpot && Math.hypot(candidate.x - farMillSpot.x, candidate.y - farMillSpot.y) < radius + 4) continue;
      if (placementLegal(state, 'farm', candidate).ok) { farmAt = candidate; break; }
    }
  }
  if (!farmAt) return { ok: false, reseeded: false, depletedCues: 0, detail: 'no outer farm spot 9..14 tiles from TC' };

  const built = applyCommand(state, { kind: 'build', player: 1, builderIds: [farmer.id], building: 'farm', target: farmAt });
  if (!built.ok) return { ok: false, reseeded: false, depletedCues: 0, detail: `outer farm build refused: ${built.reason}` };

  let farm;
  for (let i = 0; i < 4000; i++) {
    stepGame(state);
    farm = state.entities.find(e => e.kind === 'farm' && e.owner === 1 && !e.dead
      && e.buildProgress === undefined && Math.hypot(e.position.x - farmAt.x, e.position.y - farmAt.y) < 1);
    if (farm) break;
  }
  if (!farm) return { ok: false, reseeded: false, depletedCues: 0, detail: 'outer farm did not complete' };

  const watcher = createCueWatcher();
  pollCues(watcher, state, 1, gameTimeSeconds(state)); // baseline with live farm

  // Stage final harvest point that fills farmer's carry capacity (10) so farmer must walk >4s to TC before reseed.
  state.players[1].wood = 600;
  farm.amount = 1;
  farmer.carrying = { kind: 'food', amount: 9 };
  applyCommand(state, { kind: 'order', player: 1, entityIds: [farmer.id], target: { ...farm.position }, targetId: farm.id });

  let reseeded = false;
  let depletedCues = 0;
  const distToTc = Math.hypot(farm.position.x - tc.position.x, farm.position.y - tc.position.y);
  for (let i = 0; i < 1200; i++) {
    stepGame(state);
    const cues = pollCues(watcher, state, 1, gameTimeSeconds(state));
    depletedCues += cues.filter(c => c === 'farm_depleted').length;
    const replacement = state.entities.find(e => e.kind === 'farm' && e.owner === 1 && e.id !== farm.id
      && !e.dead && Math.hypot(e.position.x - farm.position.x, e.position.y - farm.position.y) < 0.75);
    if (replacement) reseeded = true;
  }
  // Step another 2s after potential expiry to catch any trailing cue.
  for (let i = 0; i < 40; i++) {
    stepGame(state);
    depletedCues += pollCues(watcher, state, 1, gameTimeSeconds(state)).filter(c => c === 'farm_depleted').length;
  }

  return {
    ok: reseeded && depletedCues === 0,
    reseeded,
    depletedCues,
    distToTc: Math.round(distToTc * 10) / 10,
    detail: `outer farm at ${distToTc.toFixed(1)} tiles from TC: reseeded=${reseeded}, farm_depleted cues=${depletedCues}`,
  };
}

/**
 * `orderQueue` supremacy (#406):
 * 1. Shift-building 2 separated houses + Shift-gathering a tree must complete
 *    BOTH houses (`buildProgress === undefined`, never merely `!dead`) and then
 *    transition the villager onto the queued tree.
 * 2. A queued player command on a farmer or gatherer must preempt automatic
 *    `nextToWork`, farm completion auto-gather, and `autoReseedFarms`.
 */
function checkOrderQueueSupremacy(seed, map, rules) {
  // Part A: Shift-build two separated houses + Shift-gather tree.
  const stateA = createGame(seed, rules, undefined, map);
  const tcA = tcOf(stateA);
  const builder = own(stateA, 'villager')[0];
  stateA.players[1].wood = 500;
  const spot1 = freeSpot(stateA, 'house', tcA.position, 3, 12);
  const spot2 = spot1 && separatedSpot(stateA, 'house', tcA.position, spot1, 5);
  const tree = nearest(nodesOf(stateA, 'tree'), tcA.position)?.e;
  let twoHousesOk = false;
  let twoHousesDetail = '';
  if (!spot1 || !spot2 || !tree) {
    twoHousesDetail = 'could not find two separated house spots and a tree';
  } else {
    const b1 = applyCommand(stateA, { kind: 'build', player: 1, builderIds: [builder.id], building: 'house', target: spot1 });
    const b2 = applyCommand(stateA, { kind: 'build', player: 1, builderIds: [builder.id], building: 'house', target: spot2, queue: true });
    const g3 = applyCommand(stateA, { kind: 'order', player: 1, entityIds: [builder.id], target: { ...tree.position }, targetId: tree.id, queue: true });
    for (let i = 0; i < 4500; i++) {
      stepGame(stateA);
      const houses = stateA.entities.filter(e => e.kind === 'house' && e.owner === 1 && !e.dead);
      const completed = houses.filter(h => h.buildProgress === undefined);
      if (completed.length >= 2 && (builder.order?.kind === 'gather' || builder.carrying?.kind === 'wood')) {
        twoHousesOk = true;
        break;
      }
    }
    const houses = stateA.entities.filter(e => e.kind === 'house' && e.owner === 1 && !e.dead);
    const completed = houses.filter(h => h.buildProgress === undefined);
    twoHousesDetail = `b1=${b1.ok}, b2(queue)=${b2.ok}, g3(queue)=${g3.ok}; completed houses=${completed.length}/${houses.length}, builder order=${builder.order?.kind}`;
  }

  // Part B: Queued move preempts `nextToWork` on berry depletion AND `autoReseedFarms` on farm depletion.
  const stateB = createGame(seed, rules, undefined, map);
  const tcB = tcOf(stateB);
  const vForage = own(stateB, 'villager')[0];
  const vFarm = own(stateB, 'villager')[1];
  const berry = nearest(nodesOf(stateB, 'berries'), tcB.position)?.e;
  let preemptsNextToWork = false;
  if (berry) {
    vForage.position = { x: berry.position.x + 0.8, y: berry.position.y };
    berry.amount = 1;
    const waypoint = { x: tcB.position.x, y: tcB.position.y };
    applyCommand(stateB, { kind: 'order', player: 1, entityIds: [vForage.id], target: { ...berry.position }, targetId: berry.id });
    applyCommand(stateB, { kind: 'order', player: 1, entityIds: [vForage.id], target: waypoint, queue: true });
    for (let i = 0; i < 600; i++) {
      stepGame(stateB);
      if (vForage.order?.kind === 'move') { preemptsNextToWork = true; break; }
    }
  }

  // Farm completion + autoReseed preemption: build a Mill first (#405), then
  // build a farm with a Shift-queued move and verify farmer executes the move
  // instead of auto-farming (#406).
  stateB.players[1].wood = 500;
  stateB.players[1].autoReseedFarms = true;
  const millBuilt = vFarm ? buildAndComplete(stateB, 'mill', vFarm, tcB.position) : { ok: false };
  const farmSpot = millBuilt.ok ? freeSpot(stateB, 'farm', tcB.position, 4, 10) : undefined;
  let preemptsFarmAutoGather = false;
  if (farmSpot && vFarm) {
    const marchTo = { x: Math.max(3, Math.min(stateB.width - 3, tcB.position.x + 7)), y: tcB.position.y };
    applyCommand(stateB, { kind: 'build', player: 1, builderIds: [vFarm.id], building: 'farm', target: farmSpot });
    applyCommand(stateB, { kind: 'order', player: 1, entityIds: [vFarm.id], target: marchTo, queue: true });
    for (let i = 0; i < 2500; i++) {
      stepGame(stateB);
      const doneFarm = stateB.entities.find(e => e.kind === 'farm' && e.owner === 1 && !e.dead && e.buildProgress === undefined);
      if (doneFarm) {
        step(stateB, 5);
        preemptsFarmAutoGather = vFarm.order?.kind === 'move' || Math.hypot(vFarm.position.x - marchTo.x, vFarm.position.y - marchTo.y) < 1.5;
        break;
      }
    }
  }

  return {
    twoHousesOk,
    twoHousesDetail,
    preemptsOk: preemptsNextToWork && preemptsFarmAutoGather,
    preemptsDetail: `preemptsNextToWork=${preemptsNextToWork}, preemptsFarmAutoGather=${preemptsFarmAutoGather}`,
  };
}

/**
 * Building prerequisites (#405): in Feudal Age without a completed Barracks,
 * Archery Range and Stable must be rejected; once a Barracks completes, both
 * unlock cleanly.
 */
function checkMilitaryPrerequisites(seed, map, rules) {
  const state = createGame(seed, rules, undefined, map);
  const tc = tcOf(state);
  const builder = own(state, 'villager')[0];
  state.players[1].age = 1; // Feudal Age
  state.players[1].wood = 2000;
  state.players[1].food = 2000;
  state.players[1].gold = 2000;
  state.players[1].stone = 2000;

  // Ensure no pre-existing Barracks exists.
  const spotRange = freeSpot(state, 'archery-range', tc.position, 4, 14);
  const spotStable = spotRange && separatedSpot(state, 'stable', tc.position, spotRange, 5);
  if (!spotRange || !spotStable) {
    return { blockedBeforeBarracks: false, unlockedAfterBarracks: false, detail: 'no legal range/stable spots' };
  }
  const rangeBefore = applyCommand(state, { kind: 'build', player: 1, builderIds: [builder.id], building: 'archery-range', target: spotRange });
  const stableBefore = applyCommand(state, { kind: 'build', player: 1, builderIds: [builder.id], building: 'stable', target: spotStable });
  const blockedBeforeBarracks = !rangeBefore.ok && !stableBefore.ok;

  // Also ensure an incomplete Barracks foundation does NOT prematurely unlock Range/Stable.
  const cleanState = createGame(seed, rules, undefined, map);
  const cleanTc = tcOf(cleanState);
  const cleanBuilder = own(cleanState, 'villager')[0];
  cleanState.players[1].age = 1;
  cleanState.players[1].wood = 2000;
  const barracksOut = buildAndComplete(cleanState, 'barracks', cleanBuilder, cleanTc.position);
  let unlockedAfterBarracks = false;
  let afterDetail = '';
  if (barracksOut.ok) {
    const rSpot = freeSpot(cleanState, 'archery-range', cleanTc.position, 4, 16);
    const sSpot = rSpot && separatedSpot(cleanState, 'stable', cleanTc.position, rSpot, 5);
    const rAfter = rSpot ? applyCommand(cleanState, { kind: 'build', player: 1, builderIds: [cleanBuilder.id], building: 'archery-range', target: rSpot }) : { ok: false, reason: 'no spot' };
    const sAfter = sSpot ? applyCommand(cleanState, { kind: 'build', player: 1, builderIds: [cleanBuilder.id], building: 'stable', target: sSpot }) : { ok: false, reason: 'no spot' };
    unlockedAfterBarracks = rAfter.ok && sAfter.ok;
    afterDetail = `after Barracks: range=${rAfter.ok}, stable=${sAfter.ok}`;
  } else {
    afterDetail = `barracks build failed: ${barracksOut.reason}`;
  }

  return {
    blockedBeforeBarracks,
    unlockedAfterBarracks,
    detail: `before Barracks: range=${rangeBefore.ok ? 'ALLOWED(BUG)' : `refused(${rangeBefore.reason})`},`
      + ` stable=${stableBefore.ok ? 'ALLOWED(BUG)' : `refused(${stableBefore.reason})`}; ${afterDetail}`,
  };
}

/**
 * Real Steam AoE2:DE telemetry wood parity on Arabia (#349/#398), measured on
 * the imported Britons civilisation. Validated against offline single-player
 * OEL349Probe.xsdat (181/181, SHA 51fadede…): 3 Briton villagers chopping a TC
 * straggler tree from 59s..182s (123s active) made their first deposit at
 * 93.0s and banked +100.29 wood total.
 *
 * Open-content builds load no imported civilisations, so there is no Britons
 * ruleset to probe. Rather than throw GameSetupError out of the sweep — or
 * quietly measure a substitute civilisation whose gather rates are not the
 * telemetry these numbers claim to match — the check is recorded 'absent', a
 * finding but not a failure, exactly like the other owned-only audits. An
 * unexpected setup failure while Britons *are* loaded is still recorded as a
 * failed check so one broken probe cannot crash the remaining sweep. The
 * scenario's other `createGame` calls take the default civilisation, which
 * always resolves, so runScenario can no longer raise GameSetupError at all.
 * Returns `{ name, ok, detail, status? }` for the scenario's `add`.
 */
function checkDeTelemetryWoodParity(seed, rules) {
  const name = 'DE telemetry parity: 3 Briton lumberjacks on TC straggler (#349/#398)';
  if (!civilizationRules(rules ?? FALLBACK_RULES, 'britons')) {
    const detail = rules
      ? `imported rules (origin '${rules.origin}') load no 'britons' civilisation: the DE telemetry probe`
        + ` needs the owned import, so it is skipped rather than measured on a substitute civilisation`
      : `open-content mode (rules origin '${FALLBACK_RULES.origin}') loads no 'britons' civilisation: the DE`
        + ` telemetry probe needs the owned import, so it is skipped rather than measured on a substitute civilisation`;
    return { name, ok: false, status: 'absent', detail };
  }
  try {
    const deProbe = createGame(seed, rules, { 1: 'britons', 2: 'britons' }, 'arabia');
    const deTc = tcOf(deProbe);
    const deVills = own(deProbe, 'villager').slice(0, DE_LUMBERJACK_TELEMETRY.villagers);
    const nearestStraggler = nearest(nodesOf(deProbe, 'tree'), deTc.position);
    const startWood = deProbe.players[1].wood;
    let firstBankSec = null;
    if (nearestStraggler && deVills.length === DE_LUMBERJACK_TELEMETRY.villagers) {
      applyCommand(deProbe, {
        kind: 'order', player: 1, entityIds: deVills.map(v => v.id),
        target: { ...nearestStraggler.e.position }, targetId: nearestStraggler.e.id,
      });
      for (let t = 1; t <= DE_LUMBERJACK_TELEMETRY.activeSeconds * TICKS_PER_SECOND; t++) {
        stepGame(deProbe);
        if (firstBankSec === null && deProbe.players[1].wood > startWood) {
          firstBankSec = DE_LUMBERJACK_TELEMETRY.startSeconds + t / TICKS_PER_SECOND;
        }
      }
    }
    const banked = deProbe.players[1].wood - startWood;
    return { name,
      ok: lumberjackParityOk({ firstBankSeconds: firstBankSec, woodBanked: banked }),
      detail: `tree=${nearestStraggler?.d.toFixed(2) ?? '?'}t, firstBank=${firstBankSec?.toFixed(1) ?? 'never'}s (DE ${DE_LUMBERJACK_TELEMETRY.firstBankSeconds.toFixed(1)}s), banked=+${banked} wood over ${DE_LUMBERJACK_TELEMETRY.activeSeconds}s (DE +${DE_LUMBERJACK_TELEMETRY.woodBanked.toFixed(1)})` };
  } catch (error) {
    if (error instanceof GameSetupError) {
      return { name, ok: false,
        detail: `the probe could not set up its Britons game: ${error.message}` };
    }
    throw error;
  }
}

/** One scripted opening "think" every 50 ticks: keep training rallied onto
 * real work, keep a house of headroom, walk the scout in real legs. */
function soakThink(state, script) {
  const tc = tcOf(state);
  if (!tc) return;
  const player = state.players[1];
  if (player.food >= 100 && script.trained < 12 && player.population + 1 <= player.populationCap) {
    const pick = script.trained % 3 === 0
      ? nearest(nodesOf(state, 'berries'), tc.position) ?? herdables(state)[0]
      : script.trained % 3 === 1
        ? nearest(nodesOf(state, 'tree'), tc.position)
        : nearest(nodesOf(state, 'gold'), tc.position) ?? nearest(nodesOf(state, 'tree'), tc.position);
    if (pick) {
      applyCommand(state, { kind: 'rally', player: 1, buildingId: tc.id,
        target: { ...pick.e.position }, targetId: pick.e.id });
      if (applyCommand(state, { kind: 'train', player: 1, buildingId: tc.id, unit: 'villager' }).ok) script.trained++;
    }
  }
  // Housing ahead of population, as an opening must.
  if (player.populationCap - player.population <= 1 && player.wood >= 25 && !script.house) {
    const builder = own(state, 'villager')[0];
    const at = freeSpot(state, 'house', tc.position);
    if (builder && at) {
      applyCommand(state, { kind: 'stop', player: 1, entityIds: [builder.id] });
      if (applyCommand(state, { kind: 'build', player: 1, builderIds: [builder.id], building: 'house', target: at }).ok) {
        script.builder = builder.id;
        script.house = state.entities.find(e => e.kind === 'house' && e.owner === 1 && e.buildProgress !== undefined)?.id;
      }
    }
  }
  // The scout walks real exploration legs — the player's own orders.
  if (state.tick >= script.nextLeg) {
    const scout = own(state, 'scout-cavalry')[0];
    if (scout) {
      const angle = script.leg * Math.PI / 4;
      applyCommand(state, { kind: 'order', player: 1, entityIds: [scout.id],
        target: { x: Math.min(state.width - 2, Math.max(2, script.start.x + Math.cos(angle) * 25)),
          y: Math.min(state.height - 2, Math.max(2, script.start.y + Math.sin(angle) * 25)) } });
      script.leg++;
    }
    script.nextLeg = state.tick + 2400; // a new leg every two game-minutes
  }
}

/** The opening-15-minute soak with its live invariants. */
function runSoak(state, minutes) {
  const tc = tcOf(state);
  const script = { trained: 0, builder: undefined, house: undefined, leg: 0,
    nextLeg: 0, start: { ...tc.position } };
  const history = new Map(); // villager id -> recent samples, for oscillation
  const idleSince = new Map(); // villager id -> tick it was first seen idle
  const overlaps = new Map(); // "a|b" -> consecutive deep-overlap samples
  const severeOverlaps = new Map(); // "a|b" -> consecutive <0.5*(r1+r2) samples
  const resourcePenetrations = new Set(); // "unitId|resId" deduplicated episodes
  const jumpTracker = createMotionJumpTracker({
    threshold: SINGLE_TICK_JUMP_THRESHOLD,
    isMobileUnit: e => !e.dead && (e.owner === 1 || e.owner === 2) && MOBILE_KINDS.includes(e.kind),
  });
  jumpTracker.step(state.tick, state.entities);
  const violations = {
    stuck: [],
    oscillating: [],
    overlap: [],
    severeOverlap: [],
    solidPenetration: [],
    motionJumps: [],
    maxSingleTickStep: 0,
  };
  const totalTicks = minutes * 60 * TICKS_PER_SECOND;

  // Task the three dealt villagers so the stuck-idle detector only judges
  // villagers the harness actually ordered. Leaving them un-ordered caused
  // false failures once ARABIA_V5 put straggler trees in their sight.
  const startingVillagers = own(state, 'villager').slice(0, 3);
  const startingTargets = [
    nearest(nodesOf(state, 'berries'), tc.position) ?? herdables(state)[0],
    nearest(nodesOf(state, 'tree'), tc.position),
    nearest(nodesOf(state, 'gold'), tc.position) ?? nearest(nodesOf(state, 'tree'), tc.position),
  ];
  startingVillagers.forEach((villager, index) => {
    const pick = startingTargets[index % startingTargets.length];
    if (!pick) return;
    applyCommand(state, { kind: 'order', player: 1, entityIds: [villager.id],
      target: { ...pick.e.position }, targetId: pick.e.id });
  });

  const sightedWork = villager =>
    ['berries', 'tree', 'gold', 'stone'].some(node => nodesOf(state, node)
      .some(n => Math.hypot(n.position.x - villager.position.x, n.position.y - villager.position.y) <= VILLAGER_SIGHT))
    || herdables(state).some(({ e }) => e.owner === 1
      && Math.hypot(e.position.x - villager.position.x, e.position.y - villager.position.y) <= VILLAGER_SIGHT);

  while (state.tick < totalTicks) {
    for (let i = 0; i < 50 && state.tick < totalTicks; i++) {
      stepGame(state);
      jumpTracker.step(state.tick, state.entities);
    }
    soakThink(state, script);
    // The house is up: send its builder back to wood.
    if (script.house) {
      const house = state.entities.find(e => e.id === script.house);
      if (!house || house.buildProgress === undefined) {
        const back = state.entities.find(e => e.id === script.builder && !e.dead);
        const tree = nearest(nodesOf(state, 'tree'), tc.position);
        if (back && tree) {
          applyCommand(state, { kind: 'order', player: 1, entityIds: [back.id],
            target: { ...tree.e.position }, targetId: tree.e.id });
        }
        script.house = undefined;
        script.builder = undefined;
      }
    }

    // Stuck: idle longer than five game-seconds with work in sight.
    for (const villager of own(state, 'villager')) {
      const idle = villager.activity === 'idle' && villager.order?.kind === 'idle';
      if (!idle) { idleSince.delete(villager.id); continue; }
      const since = idleSince.get(villager.id) ?? state.tick;
      idleSince.set(villager.id, since);
      if (stuckIdle(villager, sightedWork(villager), state.tick - since)) {
        violations.stuck.push({ tick: state.tick, id: villager.id,
          at: { x: Math.round(villager.position.x * 10) / 10, y: Math.round(villager.position.y * 10) / 10 } });
        idleSince.delete(villager.id); // one finding per episode
      }
      const entry = history.get(villager.id) ?? [];
      const target = villager.order.targetId ?? villager.order.target;
      entry.push({ order: villager.order.kind,
        target: target === undefined ? '' : typeof target === 'object'
          ? `${Math.round(target.x)},${Math.round(target.y)}` : String(target),
        x: villager.position.x, y: villager.position.y });
      if (entry.length > 12) entry.shift();
      history.set(villager.id, entry);
      const score = oscillationScore(entry);
      if (score.changes >= 8 && score.displacement < 0.75) {
        violations.oscillating.push({ tick: state.tick, id: villager.id,
          changes: score.changes, displacement: Math.round(score.displacement * 100) / 100 });
        history.set(villager.id, []); // one finding per episode
      }
    }

    // Overlap & solid resource penetration:
    const garrisoned = new Set(state.entities.filter(e => e.garrison?.length)
      .flatMap(e => e.garrison.map(unit => unit.id)));
    const units = state.entities.filter(e => !e.dead && (e.owner === 1 || e.owner === 2)
      && !garrisoned.has(e.id) && MOBILE_KINDS.includes(e.kind));
    const solids = state.entities.filter(e => !e.dead && e.kind === 'resource'
      && SOLID_RESOURCE_NODES.includes(e.node) && (e.amount ?? 0) > 0);

    for (const unit of units) {
      for (const solid of solids) {
        if (Math.abs(unit.position.x - solid.position.x) > 2 || Math.abs(unit.position.y - solid.position.y) > 2) continue;
        const pKey = `${unit.id}|${solid.id}`;
        if (penetratesSolidResource(unit, solid, STANDOFF_SLACK_TILES)) {
          if (!resourcePenetrations.has(pKey)) {
            resourcePenetrations.add(pKey);
            violations.solidPenetration.push({
              tick: state.tick, unitId: unit.id, unitKind: unit.kind,
              resourceId: solid.id, node: solid.node,
              clearance: Math.round(solidResourceClearance(unit, solid) * 1000) / 1000,
            });
          }
        } else {
          resourcePenetrations.delete(pKey);
        }
      }
    }

    for (let a = 0; a < units.length; a++) {
      for (let b = a + 1; b < units.length; b++) {
        const clearance = overlapDepth(units[a], units[b]);
        const allowance = -0.05 * (units[a].radius + units[b].radius) - 0.02;
        const key = `${units[a].id}|${units[b].id}`;
        if (clearance < allowance) {
          const streak = (overlaps.get(key) ?? 0) + 1;
          overlaps.set(key, streak);
          if (streak >= STACK_STREAK_SAMPLES) { // settled, not a passing stride
            violations.overlap.push({ tick: state.tick, a: units[a].id, b: units[b].id,
              kindA: units[a].kind, kindB: units[b].kind,
              depth: Math.round(-clearance * 1000) / 1000 });
            overlaps.delete(key);
          }
        } else overlaps.delete(key);

        if (isSevereUnitOverlap(units[a], units[b])) {
          const sStreak = (severeOverlaps.get(key) ?? 0) + 1;
          severeOverlaps.set(key, sStreak);
          if (sStreak >= STACK_STREAK_SAMPLES) {
            violations.severeOverlap.push({
              tick: state.tick, a: units[a].id, b: units[b].id,
              kindA: units[a].kind, kindB: units[b].kind,
              dist: Math.round(Math.hypot(
                units[a].position.x - units[b].position.x,
                units[a].position.y - units[b].position.y,
              ) * 1000) / 1000,
            });
            severeOverlaps.delete(key);
          }
        } else severeOverlaps.delete(key);
      }
    }
  }
  const jumpSummary = jumpTracker.summary();
  violations.motionJumps = jumpSummary.violations;
  violations.maxSingleTickStep = jumpSummary.maxDisplacement;
  return violations;
}

/** All scenario checks for one map and seed, on one freshly dealt board each. */
function runScenario(map, seed, minutes, publication = undefined) {
  const results = [];
  const group = `${map} seed ${seed}`;
  const add = (name, ok, detail = '', status) => results.push(check(group, name, ok, detail, status));
  const rules = publication?.importedRules;

  // ---- the dealt opening board ----
  const state = createGame(seed, rules, undefined, map);
  const tc = tcOf(state);
  const villagers = own(state, 'villager');
  const scouts = own(state, 'scout-cavalry');
  add('starting villagers', villagers.length === 3, `dealt ${villagers.length}`);
  add('starting scout', scouts.length === 1, `dealt ${scouts.length} (${scouts[0]?.kind ?? 'none'})`);
  add('town center for both players', own(state, 'town-center', 1).length === 1 && own(state, 'town-center', 2).length === 1,
    `player1 ${own(state, 'town-center', 1).length}, player2 ${own(state, 'town-center', 2).length}`);
  const nearSheep = herdables(state).filter(({ d }) => d <= 30);
  add('sheep near the town center', nearSheep.length >= 2,
    `${nearSheep.length} within 30 tiles (nearest ${nearSheep[0] ? nearSheep[0].d.toFixed(1) : 'none'})`);
  for (const node of ['tree', 'berries', 'gold', 'stone']) {
    const found = nearest(nodesOf(state, node), tc.position);
    add(`${node} within reach`, !!found && found.d <= 40,
      found ? `nearest ${found.d.toFixed(1)} tiles, ${found.e.amount} left` : 'none on the board');
  }
  add('starting population and housing',
    state.players[1].population === 4 && state.players[1].populationCap === 5,
    `population ${state.players[1].population}, cap ${state.players[1].populationCap}`);

  // ---- Arabia DE opening bounds (#398 / #399) ----
  if (map === 'arabia') {
    const arabia = evaluateArabiaOpeningBounds(tc.position, state.entities);
    add('Arabia TC straggler trees (>= 4 within 8 tiles, #398)', arabia.stragglersOk,
      `${arabia.stragglersWithin8} trees within 8 tiles of TC (expected >= ${ARABIA_DE_OPENING_BOUNDS.minStragglersWithin8})`);
    const band = ([lo, hi]) => `[${lo.toFixed(1)}..${hi.toFixed(1)}]`;
    add('Arabia opening resource distances within DE bounds (#399)', arabia.allResourcesInBounds,
      `sheep ${arabia.nearest.sheep.toFixed(1)} ${band(ARABIA_DE_OPENING_BOUNDS.sheep)}, `
      + `berries ${arabia.nearest.berries.toFixed(1)} ${band(ARABIA_DE_OPENING_BOUNDS.berries)}, `
      + `gold ${arabia.nearest.gold.toFixed(1)} ${band(ARABIA_DE_OPENING_BOUNDS.gold)}, `
      + `stone ${arabia.nearest.stone.toFixed(1)} ${band(ARABIA_DE_OPENING_BOUNDS.stone)}`);
  }

  // ---- villager building work: placement, payment, completion ----
  const builder = villagers[0];
  const farmCost = state.rules.buildings.farm.cost.wood;
  for (const kind of ['house', 'mill', 'lumber-camp', 'mining-camp', 'farm']) {
    const expected = state.rules.buildings[kind].cost.wood
      + state.rules.buildings[kind].cost.food
      + state.rules.buildings[kind].cost.gold
      + state.rules.buildings[kind].cost.stone;
    const outcome = buildAndComplete(state, kind, builder, tc.position);
    add(`build ${kind}`, outcome.ok && outcome.spent === expected,
      outcome.ok
        ? `paid ${outcome.spent} of ${expected} in ${outcome.ticks} ticks at ${outcome.building.position.x.toFixed(1)},${outcome.building.position.y.toFixed(1)}`
        : outcome.reason);
  }
  add('builder released after building', builder.order?.kind !== 'build',
    `order ${builder.order?.kind ?? 'none'} (${builder.activity})`);

  // ---- building prerequisites (#405): Range & Stable require completed Barracks ----
  const prereqs = checkMilitaryPrerequisites(seed, map, rules);
  add('Archery Range and Stable blocked in Feudal before Barracks (#405)',
    prereqs.blockedBeforeBarracks && prereqs.unlockedAfterBarracks,
    prereqs.detail);

  // ---- farm depletion and auto-reseed: exact wood against one short ----
  const mill = state.entities.find(e => e.kind === 'mill' && e.owner === 1 && e.buildProgress === undefined);
  if (mill) {
    while (state.entities.filter(e => e.kind === 'farm' && e.owner === 1 && !e.dead).length < 2) {
      const outcome = buildAndComplete(state, 'farm', builder, tc.position);
      if (!outcome.ok) break;
    }
  }
  const farms = state.entities.filter(e => e.kind === 'farm' && e.owner === 1 && e.buildProgress === undefined);
  if (mill && farms.length >= 1) {
    applyCommand(state, { kind: 'reseed', player: 1, buildingId: mill.id, enabled: true });
    add('auto-reseed toggle accepted', state.players[1].autoReseedFarms === true,
      `mill ${mill.id}, now ${state.players[1].autoReseedFarms}`);
    const farmer = own(state, 'villager').find(v => v.id !== builder.id) ?? builder;
    const deplete = (farm, worker, wood) => {
      applyCommand(state, { kind: 'stop', player: 1, entityIds: own(state, 'villager').map(v => v.id) });
      applyCommand(state, { kind: 'order', player: 1, entityIds: [worker.id],
        target: { ...farm.position }, targetId: farm.id });
      state.players[1].wood = wood;
      farm.amount = 1; // one harvest left: the fallow moment arrives within seconds
      for (let i = 0; i < 1200; i++) {
        stepGame(state);
        const replant = state.entities.find(e => e.kind === 'farm' && e.owner === 1 && e.id !== farm.id
          && Math.hypot(e.position.x - farm.position.x, e.position.y - farm.position.y) < 0.5
          && e.buildProgress !== undefined);
        if (replant) return { replant, wood: state.players[1].wood };
      }
      return { replant: undefined, wood: state.players[1].wood };
    };
    const exact = deplete(farms[0], farmer, farmCost);
    add('auto-reseed replants with exact wood', !!exact.replant && exact.wood === 0,
      exact.replant
        ? `foundation ${exact.replant.id} at ${exact.replant.position.x},${exact.replant.position.y}, wood ${exact.wood}`
        : `no replant; wood left ${exact.wood}`);
    if (farms.length >= 2) {
      const other = own(state, 'villager').find(v => v.id !== farmer.id) ?? farmer;
      const short = deplete(farms[1], other, farmCost - 1);
      add('auto-reseed refuses one wood short', !short.replant && short.wood === farmCost - 1,
        short.replant ? 'replanted despite being one wood short' : `no replant, wood kept at ${short.wood}`);
    } else add('auto-reseed refuses one wood short', false, 'scenario could not deal a second farm');
  } else {
    add('auto-reseed toggle accepted', false, mill ? 'no completed farm to deplete' : 'no completed mill to toggle from');
  }

  // ---- outer-farm auto-reseed (>4s walk) & zero farm_depleted cue (#410 / #408) ----
  const outerFarm = checkOuterFarmAutoReseed(seed, map, rules);
  add('outer farm (>4s walk) auto-reseeds without farm_depleted cue (#410/#408)',
    outerFarm.ok, outerFarm.detail);

  // ---- orderQueue supremacy (#406) ----
  const queueCheck = checkOrderQueueSupremacy(seed, map, rules);
  add('Shift-queued 2 separated houses both finish before queued tree gather (#406)',
    queueCheck.twoHousesOk, queueCheck.twoHousesDetail);
  add('orderQueue preempts nextToWork and farm auto-gather (#406)',
    queueCheck.preemptsOk, queueCheck.preemptsDetail);

  // ---- focused 6-miner gold pile stand-off & co-miner spacing (#413) ----
  const goldCrowd = checkGoldMiningCrowding(seed, map, rules);
  add('6 co-miners stand outside gold pile without penetration (#413)',
    noSolidPenetration(goldCrowd),
    goldCrowd.penetration.length
      ? `${goldCrowd.penetration.length} samples inside gold footprint; first villager #${goldCrowd.penetration[0].id} at dist ${goldCrowd.penetration[0].dist} < ${goldCrowd.penetration[0].allowed} (tick ${goldCrowd.penetration[0].tick})`
      : 'zero solid-resource penetrations');
  add('6 co-miners avoid severe <0.5*(r1+r2) stacking (#413/#365)',
    noSevereCoMinerStacking(goldCrowd),
    goldCrowd.coMinerOverlap.length
      ? `${goldCrowd.coMinerOverlap.length} sustained co-miner stacks; first #${goldCrowd.coMinerOverlap[0].a}/#${goldCrowd.coMinerOverlap[0].b} dist ${goldCrowd.coMinerOverlap[0].dist} at tick ${goldCrowd.coMinerOverlap[0].tick}`
      : 'zero severe co-miner overlaps');

  // ---- town center rally onto each resource ----
  const rallyCases = [];
  {
    const fresh = createGame(seed, rules, undefined, map);
    const freshTc = tcOf(fresh);
    const sheep = herdables(fresh)[0];
    if (sheep) rallyCases.push(['sheep (food)', sheep, 'food']);
    for (const [node, resource, label] of [['tree', 'wood', 'tree (wood)'], ['berries', 'food', 'berries (food)'],
      ['gold', 'gold', 'gold mine (gold)'], ['stone', 'stone', 'stone mine (stone)']]) {
      const found = nearest(nodesOf(fresh, node), freshTc.position);
      if (found) rallyCases.push([label, found, resource]);
    }
  }
  for (const [label, target, resource] of rallyCases) {
    const fresh = createGame(seed, rules, undefined, map);
    let rallyTarget = target;
    // For sheep rally, stage the herdable as discovered/claimed beside the TC
    // (a fogged Gaia sheep is a walk-to-claim order, not a gather rally).
    if (label === 'sheep (food)') {
      const liveSheep = fresh.entities.find(e => e.id === target.e.id);
      if (liveSheep) {
        liveSheep.owner = 1;
        const freshTc = tcOf(fresh);
        liveSheep.position = { x: freshTc.position.x + 2.5, y: freshTc.position.y + 1.5 };
        rallyTarget = { e: liveSheep, d: 2.9 };
      }
    }
    const outcome = rallyGathersAndBanks(fresh, rallyTarget, resource);
    add(`rally onto ${label} gathers and banks`, outcome.ok,
      outcome.ok
        ? `banked within ${outcome.ticks} ticks (spawn order ${outcome.spawnOrder})`
        : `after ${outcome.ticks} ticks: spawn order ${outcome.spawnOrder ?? 'none'},`
          + ` now ${outcome.order?.kind ?? 'none'}${outcome.order?.targetId ? ` #${outcome.order.targetId}` : ''}`
          + ` ${outcome.activity ?? ''}${outcome.carrying ? `, carrying ${outcome.carrying.amount} ${outcome.carrying.kind}` : ''}`
          + `${outcome.at ? `, at ${outcome.at.x.toFixed(1)},${outcome.at.y.toFixed(1)}` : ''}`
          + `${outcome.target ? `; target owner ${outcome.target.owner}, ${outcome.target.amount} left${outcome.target.dead ? ', dead' : ''}` : ''}`);
  }

  // ---- Dark -> Feudal age transition ----
  // Ensure 2 Dark Age buildings exist so imported civ-bonus prereqs pass cleanly.
  state.players[1].food = 0;
  const refused = applyCommand(state, { kind: 'research', player: 1, buildingId: tc.id, tech: 'feudal-age' });
  add('feudal research refused without food', !refused.ok && /food/.test(refused.reason ?? ''),
    JSON.stringify(refused));
  state.players[1].food = 500;
  const accepted = applyCommand(state, { kind: 'research', player: 1, buildingId: tc.id, tech: 'feudal-age' });
  add('feudal research accepted with food', accepted.ok, JSON.stringify(accepted));
  add('food paid exactly for the age', state.players[1].food === 0, `bank ${state.players[1].food}`);
  add('still Dark Age while researching', state.players[1].age === 0, `age ${state.players[1].age}`);
  const seconds = Math.ceil((state.rules.technologies['feudal-age']?.researchSeconds ?? 130) * TICKS_PER_SECOND) + 60;
  step(state, seconds);
  add('Feudal Age reached', state.players[1].age === 1, `age ${state.players[1].age} after ${seconds} ticks`);
  const again = applyCommand(state, { kind: 'research', player: 1, buildingId: tc.id, tech: 'feudal-age' });
  add('feudal research not repeatable', !again.ok, JSON.stringify(again));

  // ---- scout auto-scout (#387), probing public applyCommand directly ----
  const scoutProbe = createGame(seed, rules, undefined, map);
  const scout = own(scoutProbe, 'scout-cavalry')[0];
  const autoApplied = scout
    ? applyCommand(scoutProbe, { kind: 'auto-scout', player: 1, entityIds: [scout.id] })
    : { ok: false, reason: 'no scout' };
  const hasAutoScout = autoApplied.ok
    || !/unknown (?:command|building)/i.test(autoApplied.reason ?? '');
  if (!hasAutoScout) {
    add('scout auto-scout availability', false,
      'no Auto Scout command in this build (issue #387)', 'absent');
  } else {
    const startX = scout?.position.x ?? 0;
    const startY = scout?.position.y ?? 0;
    step(scoutProbe, 80);
    const moved = scout ? Math.hypot(scout.position.x - startX, scout.position.y - startY) : 0;
    const active = scout && (scout.autoScout === true || scout.order?.kind === 'auto-scout' || scout.order?.kind === 'move') && moved > 0.5;
    add('scout auto-scout availability', autoApplied.ok && !!active,
      `applyCommand ok=${autoApplied.ok}, order=${scout?.order?.kind}, moved=${moved.toFixed(2)}t`);
  }

  // ---- Real Steam AoE2:DE telemetry wood parity on Arabia (#349/#398) ----
  // Runs on the imported Britons civilisation; in open-content mode it is
  // recorded 'absent' instead of throwing GameSetupError (see the function).
  if (map === 'arabia') {
    const de = checkDeTelemetryWoodParity(seed, rules);
    add(de.name, de.ok, de.detail, de.status);
  }

  // ---- earned Dark -> Feudal progression & per-tick #371 motion-jump audit ----
  const earnedState = createGame(seed, rules, undefined, map);
  const earned = runEarnedFeudalAudit(earnedState, {
    maxTicks: Math.max(18000, Math.round(minutes * 60 * TICKS_PER_SECOND)),
  });
  add('earned Dark -> Feudal progression from starting resources',
    earned.progressionOk, earned.progressionDetail);
  add('zero >0.20-tile single-tick jumps during earned Feudal buildup (#371)',
    earned.noMotionJumps, earned.jumpDetail);

  // ---- the opening soak with its live invariants ----
  const soakState = createGame(seed, rules, undefined, map);
  const violations = runSoak(soakState, minutes);
  add('no single-tick >0.20-tile motion jumps in opening soak (#371)',
    violations.motionJumps.length === 0,
    violations.motionJumps.length
      ? `${violations.motionJumps.length} jumps; first at tick ${violations.motionJumps[0].tick}, ${violations.motionJumps[0].kind}#${violations.motionJumps[0].id} moved ${violations.motionJumps[0].displacement} tiles`
      : `0 jumps (max step ${violations.maxSingleTickStep.toFixed(4)} tiles)`);
  add('no stuck idle villagers with work in sight', violations.stuck.length === 0,
    violations.stuck.length
      ? `${violations.stuck.length} episodes; first at tick ${violations.stuck[0].tick}, villager ${violations.stuck[0].id} at ${violations.stuck[0].at.x},${violations.stuck[0].at.y}`
      : 'none in the opening');
  add('no oscillating villagers', violations.oscillating.length === 0,
    violations.oscillating.length
      ? `${violations.oscillating.length} episodes; first at tick ${violations.oscillating[0].tick}, villager ${violations.oscillating[0].id} (${violations.oscillating[0].changes} order flips over ${violations.oscillating[0].displacement} tiles)`
      : 'none in the opening');
  add('no solid resource penetration (#413)', violations.solidPenetration.length === 0,
    violations.solidPenetration.length
      ? `${violations.solidPenetration.length} episodes; first at tick ${violations.solidPenetration[0].tick}, ${violations.solidPenetration[0].unitKind}#${violations.solidPenetration[0].unitId} into ${violations.solidPenetration[0].node}#${violations.solidPenetration[0].resourceId} (clearance ${violations.solidPenetration[0].clearance})`
      : 'none in the opening');
  add('no severe <0.5*(r1+r2) sustained unit overlap (#413/#365)', violations.severeOverlap.length === 0,
    violations.severeOverlap.length
      ? `${violations.severeOverlap.length} episodes; first at tick ${violations.severeOverlap[0].tick}, ${violations.severeOverlap[0].kindA}#${violations.severeOverlap[0].a} & ${violations.severeOverlap[0].kindB}#${violations.severeOverlap[0].b} dist ${violations.severeOverlap[0].dist}`
      : 'none in the opening');
  add('no sustained unit overlap', violations.overlap.length === 0,
    violations.overlap.length
      ? `${violations.overlap.length} episodes; first at tick ${violations.overlap[0].tick}, ${violations.overlap[0].kindA}#${violations.overlap[0].a} into ${violations.overlap[0].kindB}#${violations.overlap[0].b} by ${violations.overlap[0].depth}`
      : 'none in the opening');

  return results;
}

/** Audio cue manifest coverage check (#400), run once per sweep when owned assets exist. */
function runAudioManifestChecks(publication) {
  const group = 'audio manifest coverage (#400)';
  if (!publication?.contentManifest || !publication?.audioManifest) {
    return [check(group, 'claim-sheep and gather foley cues resolve to audio manifest entries',
      false, `owned manifests not present under ${publication?.publicDir ?? 'public/'}`, 'absent')];
  }
  const audit = auditGatherAndHerdableAudio(
    publication.contentManifest.entities,
    publication.audioManifest.audio,
  );
  return [
    check(group, 'herdable claim cue resolves in audio manifest (#400)',
      audit.claimOk,
      audit.claimOk ? `resolved alias "${audit.claimAlias}"` : 'neither animal_found nor sheep-select has files'),
    check(group, 'all villager gather work soundEvents resolve in audio manifest (#400)',
      audit.gatherOk,
      audit.gatherOk
        ? `${audit.resolvedGather.length} variant events resolved (${audit.resolvedGather.slice(0, 4).join(', ')}…)`
        : `missing: ${audit.missingGather.join(', ')}`),
  ];
}

const gitHead = () => {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'],
      { encoding: 'utf8', timeout: 2000 }).trim();
  } catch {
    return process.env.BASE_LABEL ?? 'checkout HEAD';
  }
};

const main = () => {
  const argument = (name, fallback) => {
    const flag = process.argv.find(arg => arg.startsWith(`--${name}=`));
    return flag ? flag.slice(name.length + 3) : fallback;
  };
  const maps = argument('maps', 'arabia,black-forest').split(',');
  const seeds = argument('seeds', '7,13').split(',').map(Number);
  const minutes = Number(argument('minutes', 15));
  const out = argument('out', '.local/playtest-sweep/sim-sweep.json');
  const publicDir = resolve(argument('public', process.env.OWNED_PUBLIC ?? `${REPO_ROOT}/public`));
  const publication = loadOptionalPublication(publicDir);
  const startedAt = new Date().toISOString();
  const results = [];
  const wallStart = performance.now();
  results.push(...runAudioManifestChecks(publication));
  for (const map of maps) for (const seed of seeds) {
    const before = results.length;
    results.push(...runScenario(map, seed, minutes, publication));
    const failures = results.slice(before).filter(isFailure).length;
    console.error(`${map} seed ${seed}: ${results.length - before} checks,`
      + ` ${failures} failing so far (${Math.round((performance.now() - wallStart) / 1000)}s)`);
  }
  const report = {
    kind: 'sim-sweep',
    headline: `headless opening-${minutes}-minute sweep`,
    base: gitHead(), maps, seeds, minutes, startedAt,
    rulesOrigin: publication.importedRules?.origin ?? 'fallback',
    wallSeconds: Math.round((performance.now() - wallStart) / 1000),
    results, ...summarize(results),
  };
  console.log(formatReport(report));
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
  console.log(`json report: ${out}`);
  process.exitCode = results.some(isFailure) ? 1 : 0;
};

const invoked = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invoked) main();

export {
  runScenario,
  runAudioManifestChecks,
  checkDeTelemetryWoodParity,
  checkGoldMiningCrowding,
  checkOuterFarmAutoReseed,
  checkOrderQueueSupremacy,
  checkMilitaryPrerequisites,
  rallyGathersAndBanks,
  buildAndComplete,
  freeSpot,
  separatedSpot,
  runSoak,
  RALLY_DEADLINE_TICKS,
  TICKS_PER_SECOND,
  VILLAGER_SIGHT,
};
