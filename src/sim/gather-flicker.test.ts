/**
 * #445 Anti-flicker regression suite:
 * Villagers surrounding a sheep/deer carcass or gathering trees, berries, or
 * gold must approach cleanly without 180-degree saddle ping-pong, seat without
 * reach-vs-separation bounce, hold stable facing/work animations once seated,
 * obey all MotionAuditor invariants, and stay bit-identical across JSON restore.
 */
import { describe, expect, it } from 'vitest';
import { synchronizationHash } from '../shared/checksum';
import { chooseAnimation } from '../view/sprites';
import { UnitMotion } from '../view/unit-motion';
import { playerFor, visibilityFor } from './army-teams';
import { canonicalSnapshot, checksumState } from './checksum';
import { FALLBACK_RULES, TICK_SECONDS } from './data';
import { addNode, applyCommand, createGame, stepGame } from './game';
import { MotionAuditor } from './motion-audit';
import { distance } from './nav';
import type { Entity, GameState, PlayerId, UnitKind } from './types';
import { updateVisibility } from './visibility';

function flatYard(seed = 445): GameState {
  const state = createGame(seed, structuredClone(FALLBACK_RULES));
  state.entities = state.entities.filter(e => e.kind === 'town-center');
  state.terrain.fill(0);
  state.elevation.fill(0);
  for (const p of [1, 2] as PlayerId[]) {
    visibilityFor(state, p).explored.fill(1);
    Object.assign(playerFor(state, p), { food: 1000, wood: 1000, gold: 1000, stone: 1000 });
  }
  state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!.position = { x: 46, y: 50 };
  state.entities.find(e => e.owner === 2 && e.kind === 'town-center')!.position = { x: 100, y: 100 };
  return state;
}

function spawnUnit(state: GameState, kind: UnitKind, owner: 0 | 1 | 2, x: number, y: number): Entity {
  const stats = state.rules.units[kind];
  const entity: Entity = {
    id: state.nextId++,
    kind,
    owner,
    position: { x, y },
    hp: stats.hp,
    maxHp: stats.hp,
    radius: stats.radius,
    activity: 'idle',
    order: { kind: 'idle' },
  };
  if (stats.foodAmount) {
    entity.resourceKind = 'food';
    entity.amount = stats.foodAmount;
  }
  state.entities.push(entity);
  return entity;
}

interface GatherMetrics {
  allSeatedAt: number;
  seatedCount: number;
  totalPosReversals: number;
  totalFaceOsc: number;
  postSeatMoves: number;
  postSeatPosReversals: number;
  postSeatPoseFlips: number;
  postSeatFaceFlips: number;
  minPair: number;
  sepAboveWalk: number;
  locoOverBudget: number;
  unattributed: number;
  stuckWalk: number;
  flickerEpisodes: number;
}

function runGatherCheck(
  setup: (state: GameState) => { vils: Entity[]; target: Entity },
  ticks = 400,
): GatherMetrics {
  const state = flatYard(445);
  const { vils, target } = setup(state);
  updateVisibility(state);
  const auditor = new MotionAuditor(state);
  expect(applyCommand(state, {
    kind: 'order',
    player: 1,
    entityIds: vils.map(v => v.id),
    target: { ...target.position },
    targetId: target.id,
  }).ok).toBe(true);

  const motions = vils.map(() => new UnitMotion());
  const facings = vils.map(() => 0);
  const prevPos = vils.map(v => ({ ...v.position }));
  const prevDelta = vils.map(() => ({ x: 0, y: 0 }));
  const prevDisplayFacing = vils.map(() => 0);
  const prevFaceDelta = vils.map(() => 0);
  const seated = vils.map(() => false);

  let allSeatedAt = -1;
  let totalPosReversals = 0;
  let totalFaceOsc = 0;
  let postSeatMoves = 0;
  let postSeatPosReversals = 0;
  let postSeatPoseFlips = 0;
  let postSeatFaceFlips = 0;

  for (let t = 1; t <= ticks; t++) {
    auditor.step();
    let allGatheringNow = true;
    for (let i = 0; i < vils.length; i++) {
      if (vils[i]!.activity === 'gathering') seated[i] = true;
      else allGatheringNow = false;
    }
    if (allGatheringNow && allSeatedAt < 0) allSeatedAt = t;

    for (let i = 0; i < vils.length; i++) {
      const v = vils[i]!;
      const dx = v.position.x - prevPos[i]!.x;
      const dy = v.position.y - prevPos[i]!.y;
      const stepDist = Math.hypot(dx, dy);
      facings[i] = motions[i]!.update(state, v, v.position, t * TICK_SECONDS, facings[i]!);
      const traveling = !!state.attackMotionVersion && motions[i]!.translating && !v.dead;
      const pose = chooseAnimation(state, v, traveling).name;
      const dFace = motions[i]!.displayFacing;
      const fDelta = Math.atan2(
        Math.sin(dFace - prevDisplayFacing[i]!),
        Math.cos(dFace - prevDisplayFacing[i]!),
      );

      if (t > 2) {
        const dot = dx * prevDelta[i]!.x + dy * prevDelta[i]!.y;
        const prevDist = Math.hypot(prevDelta[i]!.x, prevDelta[i]!.y);
        if (stepDist > 1e-5 && prevDist > 1e-5 && dot < -1e-8) {
          totalPosReversals++;
        }
        if (Math.abs(fDelta) > 0.5 && Math.abs(prevFaceDelta[i]!) > 0.5
          && Math.sign(fDelta) === -Math.sign(prevFaceDelta[i]!)) {
          totalFaceOsc++;
        }

        // Once all villagers have settled on the resource and before any full-load
        // departure or exhaustion, every seated gatherer must stay planted in its
        // work pose facing the resource with zero jitter.
        if (allSeatedAt > 0 && t > allSeatedAt + 10
          && (target.amount ?? 0) > 0
          && v.order.kind === 'gather' && v.order.targetId === target.id
          && v.activity !== 'carrying'
          && (v.carrying?.amount ?? 0) < 10) {
          if (stepDist > 1e-5) postSeatMoves++;
          if (stepDist > 1e-5 && prevDist > 1e-5 && dot < -1e-8) postSeatPosReversals++;
          if (pose !== 'work') postSeatPoseFlips++;
          if (Math.abs(fDelta) > 0.2) postSeatFaceFlips++;
        }
      }
      prevPos[i] = { ...v.position };
      prevDelta[i] = { x: dx, y: dy };
      prevDisplayFacing[i] = dFace;
      prevFaceDelta[i] = fDelta;
    }
  }

  let minPair = Infinity;
  for (let i = 0; i < vils.length; i++) {
    for (let j = i + 1; j < vils.length; j++) {
      minPair = Math.min(minPair, distance(vils[i]!.position, vils[j]!.position));
    }
  }
  const rep = auditor.report();
  return {
    allSeatedAt,
    seatedCount: seated.filter(Boolean).length,
    totalPosReversals,
    totalFaceOsc,
    postSeatMoves,
    postSeatPosReversals,
    postSeatPoseFlips,
    postSeatFaceFlips,
    minPair,
    sepAboveWalk: rep.separationAboveWalkingStep,
    locoOverBudget: rep.counts['locomotion-above-budget'],
    unattributed: rep.counts.unattributed,
    stuckWalk: rep.counts['stuck-walk'],
    flickerEpisodes: rep.counts.flicker,
  };
}

function expectCleanAudit(m: GatherMetrics): void {
  expect(m.sepAboveWalk).toBe(0);
  expect(m.locoOverBudget).toBe(0);
  expect(m.unattributed).toBe(0);
  expect(m.stuckWalk).toBe(0);
  expect(m.flickerEpisodes).toBe(0);
}

describe('#445 villager gather anti-flicker invariants', () => {
  it('six villagers surrounding a sheep carcass from one side seat cleanly with zero seated jitter', () => {
    const m = runGatherCheck(s => {
      const sheep = spawnUnit(s, 'sheep', 1, 50, 50);
      const vils = [0, 1, 2, 3, 4, 5].map(k =>
        spawnUnit(s, 'villager', 1, 48.2 + (k % 3) * 0.4, 49.4 + Math.floor(k / 3) * 0.5));
      return { vils, target: sheep };
    }, 400);

    expect(m.seatedCount).toBe(6);
    expect(m.allSeatedAt).toBeGreaterThan(0);
    expect(m.postSeatMoves).toBe(0);
    expect(m.postSeatPosReversals).toBe(0);
    expect(m.postSeatPoseFlips).toBe(0);
    expect(m.postSeatFaceFlips).toBe(0);
    // Regressed from 567 posReversals / 334 faceOsc before #445 fix.
    expect(m.totalPosReversals).toBeLessThanOrEqual(10);
    expect(m.totalFaceOsc).toBeLessThanOrEqual(10);
    expectCleanAudit(m);
  });

  it('six villagers surrounding a sheep carcass beside a tree and three live sheep seat without ping-pong', () => {
    const m = runGatherCheck(s => {
      const sheep = spawnUnit(s, 'sheep', 1, 50, 50);
      spawnUnit(s, 'sheep', 1, 50.8, 50.6);
      spawnUnit(s, 'sheep', 1, 51.4, 50.1);
      spawnUnit(s, 'sheep', 1, 50.4, 51.2);
      addNode(s, 'tree', { x: 49, y: 50 });
      const vils = [
        spawnUnit(s, 'villager', 1, 48, 49),
        spawnUnit(s, 'villager', 1, 48.5, 49),
        spawnUnit(s, 'villager', 1, 49, 48.5),
        spawnUnit(s, 'villager', 1, 50, 48.5),
        spawnUnit(s, 'villager', 1, 51, 48.5),
        spawnUnit(s, 'villager', 1, 51.5, 49),
      ];
      return { vils, target: sheep };
    }, 400);

    expect(m.seatedCount).toBe(6);
    expect(m.allSeatedAt).toBeGreaterThan(0);
    expect(m.postSeatMoves).toBe(0);
    expect(m.postSeatPosReversals).toBe(0);
    expect(m.postSeatPoseFlips).toBe(0);
    expect(m.postSeatFaceFlips).toBe(0);
    // Regressed from 431 posReversals / 317 faceOsc (and 1 villager never seating).
    expect(m.totalPosReversals).toBeLessThanOrEqual(10);
    expect(m.totalFaceOsc).toBeLessThanOrEqual(12);
    expectCleanAudit(m);
  });

  it('six villagers gathering a deer carcass seat with zero position or facing oscillation', () => {
    const m = runGatherCheck(s => {
      const deer = spawnUnit(s, 'deer', 0, 50, 50);
      deer.dead = true;
      deer.hp = 0;
      deer.decayTicks = 2000;
      const vils = [0, 1, 2, 3, 4, 5].map(k =>
        spawnUnit(s, 'villager', 1, 48 + (k % 3) * 0.5, 49 + Math.floor(k / 3) * 0.5));
      return { vils, target: deer };
    }, 400);

    expect(m.seatedCount).toBe(6);
    expect(m.allSeatedAt).toBeGreaterThan(0);
    expect(m.postSeatMoves).toBe(0);
    expect(m.postSeatPosReversals).toBe(0);
    expect(m.postSeatPoseFlips).toBe(0);
    expect(m.postSeatFaceFlips).toBe(0);
    expect(m.totalPosReversals).toBe(0);
    expect(m.totalFaceOsc).toBe(0);
    expect(m.minPair).toBeGreaterThanOrEqual(0.39);
    expectCleanAudit(m);
  });

  it('six villagers on a tree, berry bush, and gold mine hold steady seated poses and clean separation', () => {
    for (const node of ['tree', 'berries', 'gold'] as const) {
      const m = runGatherCheck(s => {
        const target = addNode(s, node, { x: 50, y: 50 });
        const vils = [0, 1, 2, 3, 4, 5].map(k =>
          spawnUnit(s, 'villager', 1, 48 + (k % 3) * 0.4, 49 + Math.floor(k / 3) * 0.4));
        return { vils, target };
      }, 400);

      expect(m.seatedCount).toBe(6);
      expect(m.allSeatedAt).toBeGreaterThan(0);
      expect(m.postSeatMoves).toBe(0);
      expect(m.postSeatPosReversals).toBe(0);
      expect(m.postSeatPoseFlips).toBe(0);
      expect(m.postSeatFaceFlips).toBe(0);
      expect(m.totalPosReversals).toBeLessThanOrEqual(4);
      expect(m.minPair).toBeGreaterThanOrEqual(0.399);
      expectCleanAudit(m);
    }
  });

  it('foragers walking past a stationary sheep into a berry patch do not bounce back and forth', () => {
    const m = runGatherCheck(s => {
      const bush = addNode(s, 'berries', { x: 50, y: 50 });
      addNode(s, 'berries', { x: 51, y: 50 });
      spawnUnit(s, 'sheep', 1, 49.0, 50.0);
      const vils = Array.from({ length: 6 }, (_, k) =>
        spawnUnit(s, 'villager', 1, 47.5, 48.5 + k * 0.5));
      return { vils, target: bush };
    }, 800);

    expect(m.seatedCount).toBe(6);
    // Regressed from 742 posReversals / 761 faceOsc before #445 fix.
    expect(m.totalPosReversals).toBeLessThanOrEqual(25);
    expect(m.totalFaceOsc).toBeLessThanOrEqual(25);
    expectCleanAudit(m);
  });

  it('sheep gather avoidance and ring settling are bit-identical across mid-approach JSON restore', () => {
    const state = flatYard(445);
    const sheep = spawnUnit(state, 'sheep', 1, 50, 50);
    spawnUnit(state, 'sheep', 1, 50.8, 50.6);
    addNode(state, 'tree', { x: 49, y: 50 });
    const vils = [
      spawnUnit(state, 'villager', 1, 48, 49),
      spawnUnit(state, 'villager', 1, 48.5, 49),
      spawnUnit(state, 'villager', 1, 49, 48.5),
      spawnUnit(state, 'villager', 1, 50, 48.5),
      spawnUnit(state, 'villager', 1, 51, 48.5),
      spawnUnit(state, 'villager', 1, 51.5, 49),
    ];
    updateVisibility(state);
    applyCommand(state, {
      kind: 'order',
      player: 1,
      entityIds: vils.map(v => v.id),
      target: { ...sheep.position },
      targetId: sheep.id,
    });

    for (let t = 0; t < 40; t++) stepGame(state);
    const restored = JSON.parse(canonicalSnapshot(state)) as GameState;
    restored.rules = state.rules;

    for (let t = 0; t < 200; t++) {
      stepGame(state);
      stepGame(restored);
      if (t % 50 === 49) {
        expect(checksumState(restored)).toBe(checksumState(state));
        expect(synchronizationHash(restored)).toBe(synchronizationHash(state));
      }
    }
  });
});
