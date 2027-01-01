import { describe, expect, it } from 'vitest';
import { chooseAnimation } from '../view/sprites';
import { checksumState } from './checksum';
import { TICK_SECONDS } from './data';
import { applyCommand, createGame, stepGame, unitRulesForEntity } from './game';
import { MotionAuditor } from './motion-audit';
import { distance } from './nav';
import type { BuildingKind, Entity, GameState } from './types';
import { updateVisibility } from './visibility';
import { playerFor } from './army-teams';

function flatCampArena(seed = 941): GameState {
  const state = createGame(seed);
  state.entities = state.entities.filter(e => e.kind === 'town-center');
  state.terrain.fill(0);
  state.elevation.fill(0);
  playerFor(state, 1).wood = 300;
  state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!.position = { x: 20, y: 20 };
  state.entities.find(e => e.owner === 2 && e.kind === 'town-center')!.position = { x: 100, y: 100 };
  return state;
}

function addUnit(state: GameState, kind: Entity['kind'], owner: 1 | 2, x: number, y: number, hp?: number): Entity {
  const rules = (state.rules.units as Record<string, { hp: number; radius: number }>)[kind];
  const entity: Entity = {
    id: state.nextId++,
    kind,
    owner,
    hp: hp ?? rules.hp,
    maxHp: hp ?? rules.hp,
    radius: rules.radius,
    position: { x, y },
    order: { kind: 'idle' },
    activity: 'idle',
  };
  state.entities.push(entity);
  return entity;
}

function addBuilding(state: GameState, kind: BuildingKind, owner: 1 | 2, x: number, y: number): Entity {
  const rules = state.rules.buildings[kind];
  const entity: Entity = {
    id: state.nextId++,
    kind,
    owner,
    hp: rules.hp,
    maxHp: rules.hp,
    radius: rules.radius,
    position: { x, y },
    order: { kind: 'idle' },
    activity: 'idle',
  };
  state.entities.push(entity);
  return entity;
}

function addTree(state: GameState, x: number, y: number, amount: number): Entity {
  const entity: Entity = {
    id: state.nextId++,
    kind: 'resource',
    owner: 0,
    hp: 1,
    maxHp: 1,
    radius: 0.5,
    position: { x, y },
    order: { kind: 'idle' },
    activity: 'idle',
    node: 'tree',
    resourceKind: 'wood',
    amount,
  };
  state.entities.push(entity);
  return entity;
}

function runFunneledCampScenario(legacyPreV16: boolean) {
  const state = flatCampArena(941);
  if (legacyPreV16) {
    delete state.movingSeparationVersion;
    delete state.boardingSeparationVersion;
    delete state.meleeSpacingVersion;
    delete state.solidResourceVersion;
    delete state.controlFeelVersion;
  }

  // Place a completed lumber camp directly between the arriving column and the
  // woodline so A* funnels all 8 lumberjacks through the same corner ray onto
  // tree1, then depletes tree1 onto tree2 while a builder constructs a recovery
  // camp beside them (#371).
  addBuilding(state, 'lumber-camp', 1, 61, 50);
  const tree1 = addTree(state, 64.0, 50.3, 150);
  const tree2 = addTree(state, 64.0, 51.3, 500);
  const initialWoodOnTrees = tree1.amount! + tree2.amount!;
  const startBank = playerFor(state, 1).wood;

  const villagers = Array.from({ length: 8 }, (_, i) =>
    addUnit(state, 'villager', 1, 58.0 - i * 0.45, 50.0));
  const builder = addUnit(state, 'villager', 1, 61.5, 52.8);
  const tracked = [...villagers, builder];

  updateVisibility(state);
  expect(applyCommand(state, {
    kind: 'order',
    player: 1,
    entityIds: villagers.map(v => v.id),
    target: { ...tree1.position },
    targetId: tree1.id,
  }).ok).toBe(true);

  const auditor = new MotionAuditor(state);
  let maxSingleTickStep = 0;
  let maxWorkPoseStep = 0;
  let jumpsAbove020 = 0;

  for (let tick = 1; tick <= 1600; tick++) {
    if (tick === 140) {
      expect(applyCommand(state, {
        kind: 'build',
        player: 1,
        builderIds: [builder.id],
        building: 'lumber-camp',
        target: { x: 62, y: 53 },
      }).ok).toBe(true);
    }
    const before = tracked.map(v => ({
      x: v.position.x,
      y: v.position.y,
      pose: chooseAnimation(state, v).name,
    }));
    auditor.step();
    for (let i = 0; i < tracked.length; i++) {
      const unit = tracked[i]!;
      const prev = before[i]!;
      const moved = Math.hypot(unit.position.x - prev.x, unit.position.y - prev.y);
      const poseAfter = chooseAnimation(state, unit).name;
      if (moved > maxSingleTickStep) maxSingleTickStep = moved;
      if (moved > 0.20) jumpsAbove020++;
      if (prev.pose === 'work' && poseAfter === 'work' && moved > maxWorkPoseStep) {
        maxWorkPoseStep = moved;
      }
    }
  }

  const remainingWoodOnTrees = (tree1.dead ? 0 : (tree1.amount ?? 0))
    + (tree2.dead ? 0 : (tree2.amount ?? 0));
  const felledWood = initialWoodOnTrees - remainingWoodOnTrees;
  const campCost = state.rules.buildings['lumber-camp'].cost.wood;
  const bankedNet = playerFor(state, 1).wood - (startBank - campCost);
  const carriedWood = tracked.reduce(
    (sum, v) => sum + (v.carrying?.kind === 'wood' ? v.carrying.amount : 0),
    0,
  );
  const completedCamps = state.entities.filter(
    e => !e.dead && e.owner === 1 && e.kind === 'lumber-camp' && e.buildProgress === undefined,
  ).length;

  return {
    state,
    tracked,
    maxSingleTickStep,
    maxWorkPoseStep,
    jumpsAbove020,
    felledWood,
    accountedWood: bankedNet + carriedWood,
    completedCamps,
    report: auditor.report(),
  };
}

describe('#371 busy lumber-camp single-tick jump and separation budget regression', () => {
  it('reproduces >0.20-tile work-pose shoves on pre-v16 separation and proves zero jump in current simulation', () => {
    // Control: commit-887dd1d legacy pairwise stationary separation shoves
    // funneled co-lumberjacks > 0.20 tiles in one tick while keeping work pose.
    const legacy = runFunneledCampScenario(true);
    expect(legacy.jumpsAbove020).toBeGreaterThan(0);
    expect(legacy.maxSingleTickStep).toBeGreaterThan(0.20);
    expect(legacy.maxWorkPoseStep).toBeGreaterThan(0.20);

    // Current format: zero >0.20-tile jumps, every per-tick move <= 1 walking
    // step (0.04 tiles), zero displacement while in work pose, completed
    // recovery camp, and exact wood conservation across tree depletion.
    const current = runFunneledCampScenario(false);
    const villagerStep = unitRulesForEntity(current.state, current.tracked[0]!).speed * TICK_SECONDS;
    expect(villagerStep).toBeCloseTo(0.04, 6);
    expect(current.jumpsAbove020).toBe(0);
    expect(current.maxSingleTickStep).toBeLessThanOrEqual(villagerStep + 1e-9);
    expect(current.maxWorkPoseStep).toBe(0);
    expect(current.completedCamps).toBe(2);
    expect(current.felledWood).toBeGreaterThanOrEqual(180);
    expect(current.accountedWood).toBe(current.felledWood);
    expect(current.report.separationAboveWalkingStep).toBe(0);
    expect(current.report.counts['locomotion-above-budget']).toBe(0);
    expect(current.report.counts['unattributed']).toBe(0);
    expect(current.report.counts['non-traveling-locomotion']).toBe(0);
  });

  it('caps evasive sidesteps around engaged attackers to one walking step in v19 without altering v18 replays', () => {
    const runMeleeEvasion = (v19ControlFeel: boolean) => {
      const state = flatCampArena(42);
      if (!v19ControlFeel) delete state.controlFeelVersion;
      const target = addUnit(state, 'man-at-arms', 2, 52, 50, 5000);
      const allies = Array.from({ length: 4 }, (_, i) =>
        addUnit(state, 'man-at-arms', 1, 50.5 - i * 0.35, 50, 5000));
      updateVisibility(state);
      expect(applyCommand(state, {
        kind: 'order',
        player: 1,
        entityIds: allies.map(a => a.id),
        target: { ...target.position },
        targetId: target.id,
      }).ok).toBe(true);
      const step = unitRulesForEntity(state, allies[0]!).speed * TICK_SECONDS;
      const auditor = new MotionAuditor(state);
      let maxNetStep = 0;
      for (let t = 1; t <= 200; t++) {
        const before = allies.map(a => ({ ...a.position }));
        auditor.step();
        for (let i = 0; i < allies.length; i++) {
          maxNetStep = Math.max(maxNetStep, distance(before[i]!, allies[i]!.position));
        }
      }
      return {
        step,
        maxNetStep,
        report: auditor.report(),
        hash: checksumState(state),
        targetDamaged: target.hp < target.maxHp,
      };
    };

    const v18 = runMeleeEvasion(false);
    expect(v18.report.separationAboveWalkingStep).toBeGreaterThan(0);

    const v19 = runMeleeEvasion(true);
    expect(v19.targetDamaged).toBe(true);
    expect(v19.maxNetStep).toBeLessThanOrEqual(v19.step + 1e-9);
    expect(v19.report.separationAboveWalkingStep).toBe(0);
    expect(v19.report.counts['locomotion-above-budget']).toBe(0);
    expect(v19.report.counts['unattributed']).toBe(0);
    expect(v18.hash).not.toBe(v19.hash);
  });

  it('caps arrival-tick settling nudges onto an idle villager crowd beside a camp to one walking step', () => {
    const state = flatCampArena(77);
    addBuilding(state, 'lumber-camp', 1, 48, 50);
    const restingA = addUnit(state, 'villager', 1, 50.0, 50.0);
    const restingB = addUnit(state, 'villager', 1, 50.05, 50.02);
    // Start 0.075 tiles west of (49.98, 50.0): tick 1 advances 0.04, tick 2
    // finishes the remaining 0.035 arrival step directly into the idle pair.
    const arriving = addUnit(state, 'villager', 1, 49.905, 50.0);
    const villagers = [restingA, restingB, arriving];
    updateVisibility(state);

    expect(applyCommand(state, {
      kind: 'order',
      player: 1,
      entityIds: [arriving.id],
      target: { x: 49.98, y: 50.0 },
    }).ok).toBe(true);

    const step = unitRulesForEntity(state, arriving).speed * TICK_SECONDS;
    const auditor = new MotionAuditor(state);
    let maxNetStep = 0;
    for (let t = 1; t <= 80; t++) {
      const before = villagers.map(v => ({ ...v.position }));
      auditor.step();
      for (let i = 0; i < villagers.length; i++) {
        maxNetStep = Math.max(maxNetStep, distance(before[i]!, villagers[i]!.position));
      }
    }

    expect(maxNetStep).toBeLessThanOrEqual(step + 1e-9);
    expect(auditor.report().separationAboveWalkingStep).toBe(0);
    expect(auditor.report().counts['locomotion-above-budget']).toBe(0);
    expect(auditor.report().counts['unattributed']).toBe(0);
    for (let i = 0; i < villagers.length; i++) {
      for (let j = i + 1; j < villagers.length; j++) {
        expect(distance(villagers[i]!.position, villagers[j]!.position)).toBeGreaterThan(0.39);
      }
    }
  });
});
