import { describe, expect, it } from 'vitest';
import { chooseAnimation } from '../view/sprites';
import { synchronizationHash } from '../shared/checksum';
import { playerFor, visibilityFor } from './army-teams';
import { checksumState } from './checksum';
import { FALLBACK_RULES, TICK_SECONDS } from './data';
import { addNode, applyCommand, createGame, stepGame, unitRulesForEntity } from './game';
import { TERRAIN_WATER } from './mapgen';
import { MotionAuditor } from './motion-audit';
import { distance } from './nav';
import { createReplayGame } from './replay';
import type { BuildingKind, Entity, GameState, PlayerId, Point, UnitKind } from './types';
import { updateVisibility } from './visibility';

function flatYard(seed = 439): GameState {
  const state = createGame(seed, structuredClone(FALLBACK_RULES));
  state.entities = state.entities.filter(e => e.kind === 'town-center');
  state.terrain.fill(0);
  state.elevation.fill(0);
  for (const player of [1, 2] as PlayerId[]) {
    visibilityFor(state, player).explored.fill(1);
    Object.assign(playerFor(state, player), { food: 1000, wood: 1000, gold: 1000, stone: 1000 });
  }
  state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!.position = { x: 20, y: 20 };
  state.entities.find(e => e.owner === 2 && e.kind === 'town-center')!.position = { x: 100, y: 100 };
  return state;
}

function spawnUnit(state: GameState, kind: UnitKind, owner: 0 | 1 | 2, x: number, y: number, hp?: number): Entity {
  const stats = state.rules.units[kind];
  const entity: Entity = {
    id: state.nextId++,
    kind,
    owner,
    position: { x, y },
    hp: hp ?? stats.hp,
    maxHp: stats.hp,
    radius: stats.radius,
    activity: 'idle',
    order: { kind: 'idle' },
  };
  state.entities.push(entity);
  return entity;
}

function spawnBuilding(
  state: GameState, kind: BuildingKind, owner: 1 | 2, x: number, y: number, hp?: number,
): Entity {
  const stats = state.rules.buildings[kind];
  const entity: Entity = {
    id: state.nextId++,
    kind,
    owner,
    position: { x, y },
    hp: hp ?? stats.hp,
    maxHp: stats.hp,
    radius: stats.radius,
    footprint: stats.footprint ? { ...stats.footprint } : undefined,
    activity: 'idle',
    order: { kind: 'idle' },
  };
  state.entities.push(entity);
  return entity;
}

describe('#439 & #427 Steam AoE2:DE collision avoidance calibration', () => {
  it('#439(a): six co-builders constructing the same 3x3 Barracks spread to >=0.39t within build reach and zero motion glitches', () => {
    const state = flatYard(439);
    const villagers = [
      spawnUnit(state, 'villager', 1, 47.5, 56.0),
      spawnUnit(state, 'villager', 1, 48.5, 56.4),
      spawnUnit(state, 'villager', 1, 49.5, 56.6),
      spawnUnit(state, 'villager', 1, 50.5, 56.6),
      spawnUnit(state, 'villager', 1, 51.5, 56.4),
      spawnUnit(state, 'villager', 1, 52.5, 56.0),
    ];
    // Park Gaia sheep along the north approach corridor (matching #439 DE probe).
    const sheep = [
      spawnUnit(state, 'sheep', 0, 49.0, 58.2),
      spawnUnit(state, 'sheep', 0, 50.2, 58.2),
      spawnUnit(state, 'sheep', 0, 51.4, 58.2),
      spawnUnit(state, 'sheep', 0, 52.6, 58.2),
    ];
    updateVisibility(state);

    const buildPos = { x: 50.5, y: 60.5 };
    expect(applyCommand(state, {
      kind: 'build',
      player: 1,
      building: 'barracks',
      builderIds: villagers.map(v => v.id),
      target: buildPos,
    }).ok).toBe(true);
    const foundation = state.entities.find(e => e.owner === 1 && e.kind === 'barracks')!;
    const step = unitRulesForEntity(state, villagers[0]!).speed * TICK_SECONDS;
    const maxBuildReach = villagers[0]!.radius + foundation.radius + 0.4 + 1e-6;

    const auditor = new MotionAuditor(state);
    let maxStep = 0;
    let workPoseMove = 0;
    let stationarySamples = 0;
    let minStationaryBuilderPair = Infinity;
    let minBuilderSheepPair = Infinity;

    for (let tick = 1; tick <= 800; tick++) {
      const before = villagers.map(v => ({ ...v.position }));
      auditor.step();
      for (let i = 0; i < villagers.length; i++) {
        const v = villagers[i]!;
        const moved = distance(before[i]!, v.position);
        maxStep = Math.max(maxStep, moved);
        const pose = chooseAnimation(state, v).name;
        if (moved > 1e-9 && pose !== 'walk' && pose !== 'carry') workPoseMove += moved;
        if (v.activity === 'building') {
          expect(distance(v.position, foundation.position)).toBeLessThanOrEqual(maxBuildReach);
        }
      }
      // Once settled into active construction, measure stationary builder-builder
      // and builder-sheep spacing every second (matching DE probe cadence).
      if (tick % 20 === 0 && foundation.buildProgress !== undefined) {
        const settled = villagers.filter((v, i) => v.activity === 'building' && distance(before[i]!, v.position) <= 1e-6);
        for (let i = 0; i < settled.length; i++) {
          for (let j = i + 1; j < settled.length; j++) {
            stationarySamples++;
            minStationaryBuilderPair = Math.min(minStationaryBuilderPair, distance(settled[i]!.position, settled[j]!.position));
          }
          for (const s of sheep) {
            minBuilderSheepPair = Math.min(minBuilderSheepPair, distance(settled[i]!.position, s.position));
          }
        }
      }
    }

    expect(foundation.buildProgress).toBeUndefined();
    expect(foundation.hp).toBe(foundation.maxHp);
    expect(stationarySamples).toBeGreaterThan(20);
    expect(minStationaryBuilderPair).toBeGreaterThanOrEqual(0.39);
    expect(minBuilderSheepPair).toBeGreaterThanOrEqual(0.48);
    expect(maxStep).toBeLessThanOrEqual(step + 1e-9);
    expect(workPoseMove).toBe(0);

    const report = auditor.report();
    expect(report.separationAboveWalkingStep).toBe(0);
    expect(report.counts['locomotion-above-budget']).toBe(0);
    expect(report.counts.unattributed).toBe(0);
    expect(report.counts['stuck-walk']).toBe(0);
    expect(report.counts.flicker).toBe(0);
  });

  it('#439(a): co-repairers, co-healers, and co-converting monks separate cleanly without breaking task reach or resetting conversion', () => {
    const state = flatYard(440);
    // 1. Two overlapping villagers repairing a damaged house.
    const house = spawnBuilding(state, 'house', 1, 45, 50, 100);
    const repairers = [
      spawnUnit(state, 'villager', 1, 43.7, 50.0),
      spawnUnit(state, 'villager', 1, 43.72, 50.02),
    ];
    // 2. Two overlapping monks healing a wounded knight.
    const wounded = spawnUnit(state, 'knight', 1, 60, 50, 20);
    const healers = [
      spawnUnit(state, 'monk', 1, 56.5, 50.0),
      spawnUnit(state, 'monk', 1, 56.52, 50.01),
    ];
    // 3. Two overlapping monks converting an enemy knight at near-max range.
    state.rules.units.monk.convert = { minSeconds: 1, maxSeconds: 1, range: 6 };
    const enemy = spawnUnit(state, 'knight', 2, 75, 70);
    const converters = [
      spawnUnit(state, 'monk', 1, 69.2, 70.0),
      spawnUnit(state, 'monk', 1, 69.21, 70.01),
    ];
    updateVisibility(state);

    expect(applyCommand(state, { kind: 'order', player: 1, entityIds: repairers.map(r => r.id), target: house.position, targetId: house.id }).ok).toBe(true);
    expect(applyCommand(state, { kind: 'order', player: 1, entityIds: healers.map(h => h.id), target: wounded.position, targetId: wounded.id }).ok).toBe(true);
    expect(applyCommand(state, { kind: 'order', player: 1, entityIds: converters.map(c => c.id), target: enemy.position, targetId: enemy.id }).ok).toBe(true);

    const auditor = new MotionAuditor(state);
    let convertReset = false;
    let prevConvertTicks = [0, 0];
    for (let tick = 1; tick <= 120; tick++) {
      auditor.step();
      if (enemy.owner === 2) {
        converters.forEach((m, idx) => {
          const cur = m.convertTicks ?? 0;
          if (cur < prevConvertTicks[idx]!) convertReset = true;
          prevConvertTicks[idx] = cur;
        });
      }
    }

    expect(house.hp).toBeGreaterThan(100);
    expect(distance(repairers[0]!.position, repairers[1]!.position)).toBeGreaterThanOrEqual(0.39);
    expect(wounded.hp).toBeGreaterThan(20);
    expect(distance(healers[0]!.position, healers[1]!.position)).toBeGreaterThanOrEqual(
      healers[0]!.radius + healers[1]!.radius - 0.01,
    );
    expect(convertReset).toBe(false);
    expect(enemy.owner).toBe(1);
    expect(distance(converters[0]!.position, converters[1]!.position)).toBeGreaterThanOrEqual(
      converters[0]!.radius + converters[1]!.radius - 0.01,
    );

    const report = auditor.report();
    expect(report.separationAboveWalkingStep).toBe(0);
    expect(report.counts['locomotion-above-budget']).toBe(0);
    expect(report.counts.unattributed).toBe(0);
    expect(report.counts.flicker).toBe(0);
  });

  it('#439(b1/b2): moving Militia steers cleanly around stationary villagers and Gaia sheep on dead-center head-on passes', () => {
    const state = flatYard(441);
    // Row of stationary P1 villagers at y = 50.0, spaced 1.4t apart.
    const villagers = [
      spawnUnit(state, 'villager', 1, 50.0, 50.0),
      spawnUnit(state, 'villager', 1, 51.4, 50.0),
      spawnUnit(state, 'villager', 1, 52.8, 50.0),
    ];
    // Row of stationary Gaia sheep at y = 56.0, spaced 1.4t apart.
    const sheep = [
      spawnUnit(state, 'sheep', 0, 50.0, 56.0),
      spawnUnit(state, 'sheep', 0, 51.4, 56.0),
      spawnUnit(state, 'sheep', 0, 52.8, 56.0),
    ];
    const sheepStarts = sheep.map(s => ({ ...s.position }));
    const vilStarts = villagers.map(v => ({ ...v.position }));

    // Two Militia sent straight east through the exact centers of both rows!
    const mVil = spawnUnit(state, 'militia', 1, 46.0, 50.0);
    const mSheep = spawnUnit(state, 'militia', 1, 46.0, 56.0);
    updateVisibility(state);

    const destVil: Point = { x: 56.5, y: 50.0 };
    const destSheep: Point = { x: 56.5, y: 56.0 };
    expect(applyCommand(state, { kind: 'order', player: 1, entityIds: [mVil.id], target: destVil }).ok).toBe(true);
    expect(applyCommand(state, { kind: 'order', player: 1, entityIds: [mSheep.id], target: destSheep }).ok).toBe(true);

    const auditor = new MotionAuditor(state);
    let minVilDist = Infinity;
    let minSheepDist = Infinity;
    const step = unitRulesForEntity(state, mVil).speed * TICK_SECONDS;
    let maxStep = 0;

    for (let tick = 1; tick <= 400; tick++) {
      const bV = { ...mVil.position }, bS = { ...mSheep.position };
      auditor.step();
      maxStep = Math.max(maxStep, distance(bV, mVil.position), distance(bS, mSheep.position));
      for (const v of villagers) minVilDist = Math.min(minVilDist, distance(mVil.position, v.position));
      for (const s of sheep) minSheepDist = Math.min(minSheepDist, distance(mSheep.position, s.position));
    }

    // Both Militia arrive at their destinations cleanly on the far side.
    expect(mVil.order.kind).toBe('idle');
    expect(distance(mVil.position, destVil)).toBeLessThan(0.2);
    expect(mSheep.order.kind).toBe('idle');
    expect(distance(mSheep.position, destSheep)).toBeLessThan(0.2);

    // Real Steam DE targets: mover vs villager >= 0.304t, mover vs sheep >= 0.430t.
    expect(minVilDist).toBeGreaterThanOrEqual(0.32);
    expect(minSheepDist).toBeGreaterThanOrEqual(0.42);
    // Stationary villagers and Gaia sheep were not shoved out of place.
    for (let i = 0; i < villagers.length; i++) expect(villagers[i]!.position).toEqual(vilStarts[i]);
    for (let i = 0; i < sheep.length; i++) expect(sheep[i]!.position).toEqual(sheepStarts[i]);

    expect(maxStep).toBeLessThanOrEqual(step + 1e-9);
    const report = auditor.report();
    expect(report.separationAboveWalkingStep).toBe(0);
    expect(report.counts['locomotion-above-budget']).toBe(0);
    expect(report.counts.unattributed).toBe(0);
    expect(report.counts['stuck-walk']).toBe(0);
  });

  it('preserves explicit target interaction: villager still slaughters targeted sheep and militia still engages targeted enemy', () => {
    const state = flatYard(442);
    const vil = spawnUnit(state, 'villager', 1, 45.0, 50.0);
    const sheep = spawnUnit(state, 'sheep', 0, 47.0, 50.0);
    sheep.resourceKind = 'food';
    sheep.amount = state.rules.units.sheep.foodAmount ?? 100;
    const militia = spawnUnit(state, 'militia', 1, 45.0, 58.0);
    const enemy = spawnUnit(state, 'villager', 2, 47.0, 58.0);
    updateVisibility(state);

    expect(applyCommand(state, { kind: 'order', player: 1, entityIds: [vil.id], target: sheep.position, targetId: sheep.id }).ok).toBe(true);
    expect(applyCommand(state, { kind: 'order', player: 1, entityIds: [militia.id], target: enemy.position, targetId: enemy.id }).ok).toBe(true);

    for (let tick = 1; tick <= 200; tick++) stepGame(state);

    expect(sheep.dead).toBe(true);
    expect((vil.carrying?.amount ?? 0) > 0 || playerFor(state, 1).food > 1000).toBe(true);
    expect(enemy.hp).toBeLessThan(enemy.maxHp);
  });

  it('threads narrow 1-tile and 2-tile corridors containing stationary units or Gaia sheep without blocking', () => {
    const state = flatYard(443);
    // Vertical water barrier at x = 50 with a 1-tile gap at y = 50 and a 2-tile gap at y = 60..61.
    for (let y = 0; y < state.height; y++) {
      if (y === 50 || y === 60 || y === 61) continue;
      state.terrain[y * state.width + 50] = TERRAIN_WATER;
    }
    // Plug the 1-tile gap with a Gaia sheep and the 2-tile gap with a stationary villager.
    spawnUnit(state, 'sheep', 0, 50.5, 50.5);
    const gapVil = spawnUnit(state, 'villager', 1, 50.5, 60.5);

    const m1 = spawnUnit(state, 'militia', 1, 47.5, 50.5);
    const m2 = spawnUnit(state, 'militia', 1, 47.5, 60.5);
    updateVisibility(state);

    const dest1 = { x: 54.5, y: 50.5 };
    const dest2 = { x: 54.5, y: 60.5 };
    expect(applyCommand(state, { kind: 'order', player: 1, entityIds: [m1.id], target: dest1 }).ok).toBe(true);
    expect(applyCommand(state, { kind: 'order', player: 1, entityIds: [m2.id], target: dest2 }).ok).toBe(true);

    const auditor = new MotionAuditor(state);
    let minGap2Dist = Infinity;
    for (let tick = 1; tick <= 400; tick++) {
      auditor.step();
      minGap2Dist = Math.min(minGap2Dist, distance(m2.position, gapVil.position));
      for (const m of [m1, m2]) {
        expect(state.terrain[Math.floor(m.position.y) * state.width + Math.floor(m.position.x)]).not.toBe(TERRAIN_WATER);
      }
    }

    expect(m1.order.kind).toBe('idle');
    expect(distance(m1.position, dest1)).toBeLessThan(0.2);
    expect(m2.order.kind).toBe('idle');
    expect(distance(m2.position, dest2)).toBeLessThan(0.2);
    expect(minGap2Dist).toBeGreaterThanOrEqual(0.32);

    const report = auditor.report();
    expect(report.separationAboveWalkingStep).toBe(0);
    expect(report.counts['stuck-walk']).toBe(0);
  });

  it('#427 moving pairs: friendly units crossing head-on in opposite directions sidestep smoothly (>=0.26t)', () => {
    const state = flatYard(444);
    const a = spawnUnit(state, 'villager', 1, 45.5, 50.5);
    const b = spawnUnit(state, 'villager', 1, 51.5, 50.5);
    updateVisibility(state);

    expect(applyCommand(state, { kind: 'order', player: 1, entityIds: [a.id], target: { x: 52.5, y: 50.5 } }).ok).toBe(true);
    expect(applyCommand(state, { kind: 'order', player: 1, entityIds: [b.id], target: { x: 44.5, y: 50.5 } }).ok).toBe(true);

    const auditor = new MotionAuditor(state);
    let minPair = Infinity;
    for (let tick = 1; tick <= 250; tick++) {
      auditor.step();
      minPair = Math.min(minPair, distance(a.position, b.position));
    }

    expect(a.order.kind).toBe('idle');
    expect(b.order.kind).toBe('idle');
    expect(minPair).toBeGreaterThanOrEqual(0.26);
    const report = auditor.report();
    expect(report.separationAboveWalkingStep).toBe(0);
    expect(report.counts['locomotion-above-budget']).toBe(0);
    expect(report.counts['stuck-walk']).toBe(0);
  });

  it('keeps JSON save/resume mid-build and mid-passage bit-identical and leaves v19 replays unchanged', () => {
    const makeScenario = (version: 19 | 20) => {
      const state = createReplayGame({
        version,
        seed: 445,
        civilizations: { 1: 'open', 2: 'open' },
        mode: 'random-map',
      });
      state.entities = state.entities.filter(e => e.kind === 'town-center');
      state.terrain.fill(0);
      state.elevation.fill(0);
      playerFor(state, 1).wood = 500;
      const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
      const cx = tc.position.x, cy = tc.position.y;
      const vils = [
        spawnUnit(state, 'villager', 1, cx - 1.0, cy + 2.5),
        spawnUnit(state, 'villager', 1, cx - 0.5, cy + 2.5),
        spawnUnit(state, 'villager', 1, cx + 0.0, cy + 2.5),
        spawnUnit(state, 'villager', 1, cx + 0.5, cy + 2.5),
      ];
      const mover = spawnUnit(state, 'militia', 1, cx - 4.0, cy + 4.5);
      const sheep = spawnUnit(state, 'sheep', 0, cx + 0.0, cy + 4.5);
      addNode(state, 'gold', { x: Math.round(cx + 6), y: Math.round(cy + 2) });
      updateVisibility(state);
      expect(applyCommand(state, {
        kind: 'build',
        player: 1,
        building: 'barracks',
        builderIds: vils.map(v => v.id),
        target: { x: Math.round(cx) + 0.5, y: Math.round(cy + 6) + 0.5 },
      }).ok).toBe(true);
      expect(applyCommand(state, {
        kind: 'order',
        player: 1,
        entityIds: [mover.id],
        target: { x: cx + 4.5, y: cy + 4.5 },
      }).ok).toBe(true);
      return { state, vils, mover, sheep };
    };

    const live20 = makeScenario(20);
    let minV20Sheep = Infinity;
    for (let t = 0; t < 80; t++) {
      stepGame(live20.state);
      minV20Sheep = Math.min(minV20Sheep, distance(live20.mover.position, live20.sheep.position));
    }
    const restored20 = JSON.parse(JSON.stringify(live20.state)) as GameState;
    for (let t = 0; t < 200; t++) {
      stepGame(live20.state);
      stepGame(restored20);
      minV20Sheep = Math.min(minV20Sheep, distance(live20.mover.position, live20.sheep.position));
    }
    expect(checksumState(restored20)).toBe(checksumState(live20.state));
    expect(synchronizationHash(restored20)).toBe(synchronizationHash(live20.state));
    expect(minV20Sheep).toBeGreaterThanOrEqual(0.42);

    // Legacy v19 (solidResourceVersion: 1) keeps pre-v20 pass-through behavior unchanged.
    const legacy19 = makeScenario(19);
    expect(legacy19.state.solidResourceVersion).toBe(1);
    let minLegacySheep = Infinity;
    for (let t = 0; t < 200; t++) {
      stepGame(legacy19.state);
      minLegacySheep = Math.min(minLegacySheep, distance(legacy19.mover.position, legacy19.sheep.position));
    }
    expect(minLegacySheep).toBeLessThan(0.05);
  });
});
