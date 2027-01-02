import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { exampleAiCommands } from './ai';
import { observedBuildingSites } from './ai-placement';
import { assignTeamRoles, coopAiCommands, planAlliedDefenseCommands, planAlliedTributeCommands } from './ai-roles';
import { createArmyGame } from './army-scenario';
import { occupiedSeats, playerFor, seatValue, visibilityFor } from './army-teams';
import { checksumState } from './checksum';
import { FALLBACK_RULES, isBuilding, LAND_RESTRICTION, rulesFromManifest, type ContentManifest } from './data';
import { applyCommand, createGame, placementLegal, stepGame } from './game';
import {
  buildNavGrid, entityGrid, halfExtent, navObstacleEpoch, sharedEntityGrid, terrainLayer,
} from './nav';
import { observe } from './observe';
import { solidContext, solidDropApproach, solidWorkSlot, solidWorkStanding } from './resource-edge';
import { calculateAllScores } from './score';
import { updateVisibility } from './visibility';
import { synchronizationHash } from '../shared/checksum';
import type { BuildingKind, Entity, GameState, PlayerId, Point } from './types';

function referenceOverlapReason(state: GameState, building: BuildingKind, target: Point): string | undefined {
  const rules = state.rules.buildings[building];
  const half = rules.footprint ?? { x: rules.radius, y: rules.radius };
  for (const entity of state.entities) {
    if (entity.dead) continue;
    if (!isBuilding(entity.kind) && entity.kind !== 'resource') continue;
    const other = halfExtent(entity);
    if (Math.abs(target.x - entity.position.x) < half.x + other.x
      && Math.abs(target.y - entity.position.y) < half.y + other.y) {
      return `placement overlaps ${entity.kind} ${entity.id}`;
    }
  }
  return undefined;
}

describe('sim units/garrison/nav/observe/AI optimization parity (#438)', () => {
  it('keeps cached entityGrid and sharedEntityGrid bit-identical to uncached scans across building, gate, and resource mutations', () => {
    const state = createGame(41, FALLBACK_RULES, undefined, 'arabia');
    state.solidResourceVersion = 2;
    const land = terrainLayer(state, LAND_RESTRICTION, 1);

    const assertGridsEqual = (label: string) => {
      for (const owner of [1, 2] as PlayerId[]) {
        for (const planGate of [false, true]) {
          const cached = entityGrid(state, undefined, owner, land, planGate);
          const uncached = entityGrid(state, -1, owner, land, planGate);
          expect(cached.blocked, `${label} owner=${owner} planGate=${planGate} blocked`).toEqual(uncached.blocked);
          expect(cached.solidOnly, `${label} owner=${owner} planGate=${planGate} solidOnly`).toEqual(uncached.solidOnly);
        }
        const shared = sharedEntityGrid(state, owner, land, true);
        const refCollision = entityGrid(state, -1, owner, land, false);
        const refRouting = entityGrid(state, -1, owner, land, true);
        expect(shared.blocked, `${label} shared collision`).toEqual(refCollision.blocked);
        expect(shared.solidOnly, `${label} shared solidOnly`).toEqual(refCollision.solidOnly);
        expect(shared.routing?.blocked, `${label} shared routing`).toEqual(refRouting.blocked);
      }
    };

    const epoch0 = navObstacleEpoch(state);
    assertGridsEqual('initial');
    expect(navObstacleEpoch(state)).toBe(epoch0);

    // Caller mutation of `entityGrid()` return value must never poison the cache:
    const external = entityGrid(state, undefined, 1, land, false);
    const savedCell = external.blocked[0];
    external.blocked[0] = savedCell ? 0 : 1;
    expect(entityGrid(state, undefined, 1, land, false).blocked[0]).toBe(savedCell);

    // Add an unfinished gate, then complete it, open it, lock it, and destroy it:
    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    const gateRules = state.rules.buildings['stone-gate'];
    const gate: Entity = {
      id: state.nextId++,
      kind: 'stone-gate',
      owner: 1,
      position: { x: Math.floor(tc.position.x) + 6, y: Math.floor(tc.position.y) + 0.5 },
      hp: gateRules.hp,
      maxHp: gateRules.hp,
      radius: gateRules.radius,
      footprint: gateRules.footprint ? { ...gateRules.footprint } : { x: 2, y: 0.5 },
      buildProgress: 0.5,
      gateState: 'closed',
      activity: 'idle',
      order: { kind: 'idle' },
    };
    state.entities.push(gate);
    const epoch1 = navObstacleEpoch(state);
    expect(epoch1).toBeGreaterThan(epoch0);
    assertGridsEqual('unfinished gate');

    gate.buildProgress = undefined;
    const epoch2 = navObstacleEpoch(state);
    expect(epoch2).toBeGreaterThan(epoch1);
    assertGridsEqual('completed closed gate');

    gate.gateState = 'open';
    const epoch3 = navObstacleEpoch(state);
    expect(epoch3).toBeGreaterThan(epoch2);
    assertGridsEqual('open gate');

    gate.gateLocked = true;
    const epoch4 = navObstacleEpoch(state);
    expect(epoch4).toBeGreaterThan(epoch3);
    assertGridsEqual('locked gate');

    gate.dead = true;
    const epoch5 = navObstacleEpoch(state);
    expect(epoch5).toBeGreaterThan(epoch4);
    assertGridsEqual('destroyed gate');

    // Resource depletion and felling invalidate the resource layer immediately:
    const tree = state.entities.find(e => e.kind === 'resource' && e.node === 'tree' && !e.dead)!;
    tree.amount = 0;
    const epoch6 = navObstacleEpoch(state);
    expect(epoch6).toBeGreaterThan(epoch5);
    assertGridsEqual('depleted tree');

    tree.dead = true;
    const epoch7 = navObstacleEpoch(state);
    expect(epoch7).toBeGreaterThan(epoch6);
    assertGridsEqual('dead tree');
  });

  it('keeps per-tick farm occupancy claims exact under concurrent gatherers, retasking, and death', () => {
    const state = createGame(77);
    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    const vils = state.entities.filter(e => e.owner === 1 && e.kind === 'villager');
    const farmRules = state.rules.buildings.farm;
    const farm1: Entity = {
      id: state.nextId++,
      kind: 'farm',
      owner: 1,
      position: { x: tc.position.x + 4, y: tc.position.y },
      hp: farmRules.hp,
      maxHp: farmRules.hp,
      radius: farmRules.radius,
      footprint: farmRules.footprint ? { ...farmRules.footprint } : { x: 1.5, y: 1.5 },
      resourceKind: 'food',
      amount: 175,
      activity: 'idle',
      order: { kind: 'idle' },
    };
    const farm2: Entity = {
      ...farm1,
      id: state.nextId++,
      position: { x: tc.position.x + 4, y: tc.position.y + 4 },
    };
    state.entities.push(farm1, farm2);
    updateVisibility(state);

    // Force duplicate gather orders onto farm1 (legacy save repair path): lowest id keeps farm1,
    // higher id spreads to farm2 on the very first tick.
    const [vLow, vHigh] = vils.slice(0, 2).sort((a, b) => a.id - b.id);
    vLow.order = { kind: 'gather', targetId: farm1.id };
    vHigh.order = { kind: 'gather', targetId: farm1.id };
    stepGame(state);
    expect(vLow.order).toEqual({ kind: 'gather', targetId: farm1.id });
    expect(vHigh.order).toEqual({ kind: 'gather', targetId: farm2.id });

    // Killing vLow releases farm1 immediately so a third villager can claim it next tick.
    const vThird = vils[2]!;
    vLow.hp = 0;
    stepGame(state);
    expect(vLow.dead).toBe(true);
    expect(applyCommand(state, {
      kind: 'order', player: 1, entityIds: [vThird.id], target: farm1.position, targetId: farm1.id,
    }).ok).toBe(true);
    expect(vThird.order).toEqual({ kind: 'gather', targetId: farm1.id });
  });

  it('matches solidWorkStanding with solidWorkSlot.standing and invalidates solidDropApproach on nearby obstacles', () => {
    const state = createGame(53);
    state.solidResourceVersion = 2;
    state.entities = state.entities.filter(e => e.kind === 'town-center');
    state.terrain.fill(0);
    state.elevation.fill(0);

    const vilRules = state.rules.units.villager;
    const worker: Entity = {
      id: state.nextId++,
      kind: 'villager',
      owner: 1,
      position: { x: 25.5, y: 25.5 },
      hp: vilRules.hp,
      maxHp: vilRules.hp,
      radius: vilRules.radius,
      activity: 'idle',
      order: { kind: 'idle' },
    };
    const openGold: Entity = {
      id: state.nextId++,
      kind: 'resource',
      owner: 0,
      position: { x: 30.5, y: 25.5 },
      hp: 1,
      maxHp: 1,
      radius: 0.5,
      resourceKind: 'gold',
      node: 'gold',
      amount: 800,
      activity: 'idle',
      order: { kind: 'idle' },
    };
    const sealedGold: Entity = {
      ...openGold,
      id: state.nextId++,
      position: { x: 40.5, y: 25.5 },
    };
    // Surround sealedGold with a 5x5 block of touching piles so neither reach ring has a standable pose:
    const ring: Entity[] = [];
    for (let dy = -2; dy <= 2; dy++) {
      for (let dx = -2; dx <= 2; dx++) {
        if (dx === 0 && dy === 0) continue;
        ring.push({
          ...openGold,
          id: state.nextId++,
          position: { x: 40.5 + dx, y: 25.5 + dy },
        });
      }
    }
    // Unsnapped drop-off mill (fractional x/y produces spillover cells):
    const millRules = state.rules.buildings.mill;
    const mill: Entity = {
      id: state.nextId++,
      kind: 'mill',
      owner: 1,
      position: { x: 22.3, y: 25.3 },
      hp: millRules.hp,
      maxHp: millRules.hp,
      radius: millRules.radius,
      footprint: millRules.footprint ? { ...millRules.footprint } : { x: 1, y: 1 },
      activity: 'idle',
      order: { kind: 'idle' },
    };
    state.entities.push(worker, openGold, sealedGold, ...ring, mill);
    updateVisibility(state);

    const grid = buildNavGrid(state);
    const ctx = solidContext(state);
    expect(solidWorkStanding(state, grid, worker, openGold, ctx))
      .toBe(solidWorkSlot(state, grid, worker, openGold, ctx).standing);
    expect(solidWorkStanding(state, grid, worker, openGold, ctx)).toBe(true);
    expect(solidWorkStanding(state, grid, worker, sealedGold, ctx))
      .toBe(solidWorkSlot(state, grid, worker, sealedGold, ctx).standing);
    expect(solidWorkStanding(state, grid, worker, sealedGold, ctx)).toBe(false);

    // Same parity under v21 (`solidResourceVersion: 3`), plus inner Ring 0 selection:
    state.solidResourceVersion = 3;
    const ctxV3 = solidContext(state);
    const openSlotV3 = solidWorkSlot(state, grid, worker, openGold, ctxV3);
    expect(solidWorkStanding(state, grid, worker, openGold, ctxV3)).toBe(openSlotV3.standing);
    expect(openSlotV3.standing).toBe(true);
    expect(Math.hypot(openSlotV3.point!.x - openGold.position.x, openSlotV3.point!.y - openGold.position.y))
      .toBeLessThan(0.71);
    expect(solidWorkStanding(state, grid, worker, sealedGold, ctxV3))
      .toBe(solidWorkSlot(state, grid, worker, sealedGold, ctxV3).standing);
    expect(solidWorkStanding(state, grid, worker, sealedGold, ctxV3)).toBe(false);
    state.solidResourceVersion = 2;

    // Unsnapped mill spillover approach cells exist initially and shrink immediately
    // when a wall is placed onto one of those spillover tiles.
    const approachBefore = solidDropApproach(state, worker, mill);
    expect(approachBefore).toBeDefined();
    expect(approachBefore!.cells.size).toBeGreaterThan(0);
    const firstCell = [...approachBefore!.cells][0]!;
    const cx = firstCell % state.width;
    const cy = Math.floor(firstCell / state.width);
    const wallRules = state.rules.buildings['palisade-wall'];
    const blocker: Entity = {
      id: state.nextId++,
      kind: 'palisade-wall',
      owner: 1,
      position: { x: cx + 0.5, y: cy + 0.5 },
      hp: wallRules.hp,
      maxHp: wallRules.hp,
      radius: wallRules.radius,
      footprint: { x: 0.5, y: 0.5 },
      activity: 'idle',
      order: { kind: 'idle' },
    };
    state.entities.push(blocker);
    const approachAfter = solidDropApproach(state, worker, mill);
    expect(approachAfter?.cells.has(firstCell) ?? false).toBe(false);
  });

  it('keeps spatial placementLegal error reporting identical to brute-force scans on large maps', () => {
    const seats = ([1, 2, 3, 4, 5] as PlayerId[]).map(id => ({
      id, team: (id <= 2 ? 1 : 2) as 1 | 2, civ: FALLBACK_RULES.civilization.key,
    }));
    const state = createArmyGame(19, FALLBACK_RULES, seats, { map: 'black-forest' });
    expect(state.entities.length).toBeGreaterThan(500);
    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;

    for (let dy = -12; dy <= 12; dy += 2) {
      for (let dx = -12; dx <= 12; dx += 2) {
        const pt = { x: tc.position.x + dx, y: tc.position.y + dy };
        const result = placementLegal(state, 'house', pt, 'x', 1);
        const refOverlap = referenceOverlapReason(state, 'house', pt);
        if (result.ok) {
          expect(refOverlap).toBeUndefined();
        } else if (result.reason.startsWith('placement overlaps ')) {
          expect(result.reason).toBe(refOverlap);
        }
      }
    }
  });

  it('keeps observe() bit-identical across peer explored reuse, direct mutations, tech mutations, and immutable snapshots', () => {
    const seats = ([1, 2, 3, 4, 5] as PlayerId[]).map(id => ({
      id, team: (id <= 2 ? 1 : 2) as 1 | 2, civ: FALLBACK_RULES.civilization.key,
    }));
    const state = createArmyGame(27, FALLBACK_RULES, seats, { map: 'arabia' });
    for (let i = 0; i < 3; i++) stepGame(state);

    // Hold a snapshot before advancing and verify later observations never mutate it:
    const obs3Before = observe(state, 3);
    const obs3BeforeJson = JSON.stringify(obs3Before);
    const obs4 = observe(state, 4);
    const obs5 = observe(state, 5);
    const refScores = calculateAllScores(state);
    for (const obs of [obs3Before, obs4, obs5]) {
      for (const seat of occupiedSeats(state)) {
        expect(obs.scores![seat]).toBe(seatValue(refScores, seat).total);
      }
    }
    expect(obs4.explored).toEqual(obs3Before.explored);
    expect(obs5.explored).toEqual(obs3Before.explored);

    // Direct in-place explored mutation (even on an interior tile at tick > 0) must be detected immediately:
    const vis4 = visibilityFor(state, 4);
    const interiorIdx = 3 * state.width + 7;
    const prevTile = vis4.explored[interiorIdx];
    vis4.explored[interiorIdx] = prevTile ? 0 : 1;
    const obs4Mut = observe(state, 4);
    expect(obs4Mut.explored[3][7]).toBe(String(vis4.explored[interiorIdx]));
    expect(obs4Mut.scores![4]).toBe(seatValue(calculateAllScores(state), 4).total);
    vis4.explored[interiorIdx] = prevTile;

    // In-place researched tech effect mutation must invalidate ObserveSeatRulesCache:
    const p3 = playerFor(state, 3);
    p3.researched.push('loom');
    const tech = state.rules.technologies.loom;
    const origEffects = [...tech.effects];
    const origAttrs = state.rules.playerAttributes;
    state.rules.playerAttributes = { ...(origAttrs ?? {}), unitLimit: 0 };
    const tc3 = state.entities.find(e => e.owner === 3 && e.kind === 'town-center')!;
    const origTraining = tc3.training;
    tc3.training = { kind: 'villager', remainingTicks: 200 };
    try {
      const obsBefore = observe(state, 3);
      const limitBefore = obsBefore.populationLimit;
      const tcObsBefore = obsBefore.entities.find(e => e.id === tc3.id)!;
      tech.effects.push(
        { resource: 'unitLimit', operation: 'add', amount: 15 },
        { unit: 'town-center', attribute: 'workRate', operation: 'multiply', amount: 2 },
      );
      const obsAfter = observe(state, 3);
      expect(obsAfter.populationLimit).toBe((limitBefore ?? 0) + 15);
      const tcObsAfter = obsAfter.entities.find(e => e.id === tc3.id)!;
      expect(tcObsAfter.training!.remainingSeconds).toBeCloseTo(tcObsBefore.training!.remainingSeconds / 2, 2);
    } finally {
      tech.effects = origEffects;
      state.rules.playerAttributes = origAttrs;
      tc3.training = origTraining;
      p3.researched.pop();
    }

    // Advance simulation and verify earlier snapshot remained completely unchanged:
    for (let i = 0; i < 5; i++) stepGame(state);
    observe(state, 3);
    expect(JSON.stringify(obs3Before)).toBe(obs3BeforeJson);
  });

  it('matches fastObservedBuildingSites against observedBuildingSites and keeps 5-seat co-op AI deterministic', () => {
    const seats = ([1, 2, 3, 4, 5] as PlayerId[]).map(id => ({
      id, team: (id <= 2 ? 1 : 2) as 1 | 2, civ: FALLBACK_RULES.civilization.key,
    }));
    const runMatch = () => {
      const state = createArmyGame(33, FALLBACK_RULES, seats, { map: 'arabia', populationLimit: 200 });
      const roles = new Map([...assignTeamRoles(state, 1), ...assignTeamRoles(state, 2)]);
      const aiSeats = occupiedSeats(state).filter(id => id !== 1 && id !== 2);
      for (let t = 0; t < 80; t++) {
        if (state.tick % 10 === 0) {
          for (const seat of aiSeats) {
            const obs = observe(state, seat);
            const cmds = coopAiCommands(obs, { role: roles.get(seat) });
            for (const cmd of cmds) applyCommand(state, cmd);
          }
        }
        stepGame(state);
      }
      return {
        state,
        checksum: checksumState(state),
        sync: synchronizationHash(state),
      };
    };

    const a = runMatch();
    const b = runMatch();
    expect(a.checksum).toBe(b.checksum);
    expect(a.sync).toBe(b.sync);

    // Exercise exampleAiCommands + observedBuildingSites parity on an observation with
    // both direct fast-path checks and fallbackSite (>12 checks) spatial promotion:
    const obs = observe(a.state, 3);
    const refSites = observedBuildingSites(obs);
    const cmds = exampleAiCommands(obs);
    for (const cmd of cmds) {
      if (cmd.kind === 'build' && cmd.building !== 'dock') {
        expect(refSites(cmd.building, cmd.target)).toBe(true);
      }
    }

    // Exercise allied defense & tribute planners with zero-allocation empty-defense fast path:
    expect(planAlliedDefenseCommands(obs, 'frontline-infantry')).toEqual([]);
    expect(planAlliedTributeCommands(obs, { role: 'pocket-boom' })).toEqual([]);
  });

  it('preserves exact ground-truth 5-seat Black Forest determinism hashes with owned manifest when present', () => {
    const manifestPath = 'public/imported/aoe2/manifest.json';
    if (!existsSync(manifestPath)) return;
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as ContentManifest;
    const rules = rulesFromManifest(manifest);
    const seats = [
      { id: 1 as PlayerId, team: 1 as const, civ: 'britons' },
      { id: 2 as PlayerId, team: 1 as const, civ: 'incas' },
      { id: 3 as PlayerId, team: 2 as const, civ: 'britons' },
      { id: 4 as PlayerId, team: 2 as const, civ: 'britons' },
      { id: 5 as PlayerId, team: 2 as const, civ: 'britons' },
    ];

    // Frozen v20 (`solidResourceVersion: 2`) ground-truth hashes: never regenerate.
    const bfA = createArmyGame(42, rules, seats, { map: 'black-forest', mapgenVersion: 4, populationLimit: 200 });
    bfA.solidResourceVersion = 2;
    for (let i = 0; i < 100; i++) stepGame(bfA);
    expect(checksumState(bfA)).toBe('ec11b404');
    expect(synchronizationHash(bfA)).toBe('a2547a7a');

    const runBfAi = (solidVersion: 2 | 3) => {
      const bf = createArmyGame(42, rules, seats, { map: 'black-forest', mapgenVersion: 4, populationLimit: 200 });
      bf.solidResourceVersion = solidVersion;
      const roles = new Map([...assignTeamRoles(bf, 1), ...assignTeamRoles(bf, 2)]);
      const aiSeats = occupiedSeats(bf).filter(id => id !== 1 && id !== 2);
      let applied = 0;
      for (let i = 0; i < 100; i++) {
        if (bf.tick % 10 === 0) {
          for (const seat of aiSeats) {
            const obs = observe(bf, seat);
            for (const cmd of coopAiCommands(obs, { role: roles.get(seat) })) {
              if (applyCommand(bf, cmd).ok) applied++;
            }
          }
        }
        stepGame(bf);
      }
      return { bf, applied, checksum: checksumState(bf), sync: synchronizationHash(bf) };
    };

    const bfB = runBfAi(2);
    expect(bfB.applied).toBe(26);
    expect(bfB.checksum).toBe('cec8733a');
    expect(bfB.sync).toBe('a965ad4c');

    // Current v21 (`solidResourceVersion: 3`) 5-seat Black Forest AI determinism coverage (#427):
    const bfV3Run1 = runBfAi(3);
    const bfV3Run2 = runBfAi(3);
    expect(bfV3Run1.bf.solidResourceVersion).toBe(3);
    expect(bfV3Run1.applied).toBeGreaterThanOrEqual(20);
    expect(bfV3Run1.checksum).toBe(bfV3Run2.checksum);
    expect(bfV3Run1.sync).toBe(bfV3Run2.sync);
  });

  it('tracks steady-tick dead/dirty resources, sentinel invalidation, spatial spawnFree, and attack-move kills (#455)', () => {
    const seats = ([1, 2, 3, 4, 5] as PlayerId[]).map(id => ({
      id, team: (id <= 2 ? 1 : 2) as 1 | 2, civ: FALLBACK_RULES.civilization.key,
    }));
    const state = createArmyGame(455, FALLBACK_RULES, seats, { map: 'black-forest' });
    expect(state.entities.length).toBeGreaterThan(20_000);

    // Warm steady-tick dense PersistentEntityCache & resource sentinels.
    for (let i = 0; i < 4; i++) stepGame(state);

    // 1. Direct external depletion on a sentinel resource (index 0) must be caught next tick.
    const firstRes = state.entities.find(e => e.kind === 'resource' && !e.dead)!;
    firstRes.amount = 0;
    stepGame(state);
    expect(firstRes.dead).toBe(true);

    // 2. Unit training uses spatial spawnFree without overlapping buildings or trees.
    const tc1 = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    const beforeNextId = state.nextId;
    expect(applyCommand(state, { kind: 'train', player: 1, buildingId: tc1.id, unit: 'villager' }).ok).toBe(true);
    let spawned: Entity | undefined;
    for (let i = 0; i < 600 && !spawned; i++) {
      stepGame(state);
      spawned = state.entities.find(e => e.id >= beforeNextId && e.owner === 1 && e.kind === 'villager');
    }
    expect(spawned).toBeDefined();
    expect(Math.hypot(spawned!.position.x - tc1.position.x, spawned!.position.y - tc1.position.y)).toBeGreaterThan(tc1.radius);

    // 3. Attack-move uses O(1) findEntity engagement check and resumes advancing after target dies.
    const mRules = state.rules.units.militia;
    const attacker: Entity = {
      id: state.nextId++,
      kind: 'militia',
      owner: 1,
      position: { x: tc1.position.x + 5, y: tc1.position.y },
      hp: mRules.hp,
      maxHp: mRules.hp,
      radius: mRules.radius,
      activity: 'idle',
      order: { kind: 'attack-move', target: { x: tc1.position.x + 12, y: tc1.position.y } },
    };
    const victim: Entity = {
      id: state.nextId++,
      kind: 'villager',
      owner: 3,
      position: { x: tc1.position.x + 6, y: tc1.position.y },
      hp: 1,
      maxHp: 25,
      radius: 0.3,
      activity: 'idle',
      order: { kind: 'idle' },
    };
    state.entities.push(attacker, victim);
    for (let i = 0; i < 40 && !victim.dead; i++) stepGame(state);
    expect(victim.dead).toBe(true);
    stepGame(state);
    expect(attacker.order.kind).toBe('attack-move');
    expect((attacker.order as { engageTargetId?: number }).engageTargetId).toBeUndefined();
  });
});
