import { describe, expect, it } from 'vitest';
import { synchronizationHash } from '../shared/checksum';
import { checksumState } from './checksum';
import { FALLBACK_RULES } from './data';
import { FORMATION_GAP, applyCommand, createGame, stepGame } from './game';
import { TERRAIN_WATER } from './mapgen';
import { MotionAuditor } from './motion-audit';
import { distance, entityGrid, isBlocked, terrainLayer } from './nav';
import { createReplayGame } from './replay';
import { unitRulesFor } from './rules';
import type { Entity, GameState, PlayerId, Point, UnitKind } from './types';

function flatBoard(seed = 333) {
  const state = createGame(seed, structuredClone(FALLBACK_RULES));
  state.entities = state.entities.filter(e => e.kind === 'town-center');
  state.terrain.fill(0);
  state.elevation.fill(0);
  state.entities.find(e => e.owner === 1)!.position = { x: 10.5, y: 10.5 };
  state.entities.find(e => e.owner === 2)!.position = { x: 109.5, y: 109.5 };
  return state;
}

function addUnit(state: GameState, kind: UnitKind, x: number, y: number, owner: PlayerId = 1): Entity {
  const stats = unitRulesFor(state, owner, kind);
  const unit: Entity = {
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
  state.entities.push(unit);
  return unit;
}

describe('deterministic group formation slots (#333)', () => {
  it.each([2, 3, 6, 9, 25])('assigns distinct non-overlapping line/column slots and marches %i units with zero co-location', count => {
    const state = flatBoard();
    const cols = Math.ceil(Math.sqrt(count));
    const units = Array.from({ length: count }, (_, i) =>
      addUnit(state, 'militia', 30.2 + (i % cols) * 0.6, 55.2 + Math.floor(i / cols) * 0.6));
    const target = { x: 55.5, y: 55.5 };

    expect(applyCommand(state, {
      kind: 'order', player: 1, entityIds: units.map(u => u.id), target,
    }).ok).toBe(true);

    // Every unit gets its own distinct move destination immediately at command time.
    const assigned = units.map(u => {
      expect(u.order.kind).toBe('move');
      return (u.order as { kind: 'move'; target: Point }).target;
    });
    for (let i = 0; i < assigned.length; i++) {
      for (let j = i + 1; j < assigned.length; j++) {
        expect(distance(assigned[i]!, assigned[j]!), `slot ${i} vs ${j}`)
          .toBeGreaterThanOrEqual(units[i]!.radius + units[j]!.radius + FORMATION_GAP - 1e-9);
      }
    }

    // Sub-tile lane preservation keeps abreast movers on distinct y lanes mid-march, not collapsed to y=55.5.
    const auditor = new MotionAuditor(state);
    let midMarchSpreadY = 0;
    for (let tick = 0; tick < 800 && !units.every(u => u.order.kind === 'idle' && u.activity === 'idle'); tick++) {
      auditor.step();
      if (state.tick === 120) {
        const ys = units.map(u => u.position.y);
        midMarchSpreadY = Math.max(...ys) - Math.min(...ys);
      }
    }
    expect(units.every(u => u.order.kind === 'idle' && u.activity === 'idle')).toBe(true);
    expect(midMarchSpreadY).toBeGreaterThan(0.4);

    const report = auditor.report();
    expect(report.counts['co-location']).toBe(0);
    expect(report.counts['locomotion-above-budget']).toBe(0);
    expect(report.counts.unattributed).toBe(0);

    for (let i = 0; i < units.length; i++) {
      for (let j = i + 1; j < units.length; j++) {
        expect(distance(units[i]!.position, units[j]!.position))
          .toBeGreaterThanOrEqual(units[i]!.radius + units[j]!.radius - 1e-6);
      }
    }
  });

  it('sizes mixed-radii formations (rams, knights, militia) without overlap and is invariant to entityIds permutation', () => {
    const buildAndOrder = (reverseIds: boolean) => {
      const state = flatBoard(515);
      const roster: UnitKind[] = [
        'battering-ram', 'battering-ram',
        'knight', 'knight', 'knight', 'knight',
        'militia', 'militia', 'militia', 'militia', 'archer', 'archer',
      ];
      // Stacked origin exercises deterministic entity.id tie-breaking.
      const units = roster.map(kind => addUnit(state, kind, 40.5, 60.5));
      const ids = units.map(u => u.id);
      if (reverseIds) ids.reverse();
      expect(applyCommand(state, {
        kind: 'order', player: 1, entityIds: ids, target: { x: 62.5, y: 60.5 },
      }).ok).toBe(true);
      return { state, units };
    };

    const forward = buildAndOrder(false);
    const reversed = buildAndOrder(true);
    expect(checksumState(reversed.state)).toBe(checksumState(forward.state));
    expect(synchronizationHash(reversed.state)).toBe(synchronizationHash(forward.state));

    for (let i = 0; i < forward.units.length; i++) {
      const a = forward.units[i]!;
      const slotA = (a.order as { kind: 'move'; target: Point }).target;
      for (let j = i + 1; j < forward.units.length; j++) {
        const b = forward.units[j]!;
        const slotB = (b.order as { kind: 'move'; target: Point }).target;
        expect(distance(slotA, slotB)).toBeGreaterThanOrEqual(a.radius + b.radius - 1e-9);
      }
    }

    for (let t = 0; t < 1000 && !forward.units.every(u => u.order.kind === 'idle'); t++) {
      stepGame(forward.state);
      stepGame(reversed.state);
    }
    expect(forward.units.every(u => u.order.kind === 'idle')).toBe(true);
    expect(checksumState(reversed.state)).toBe(checksumState(forward.state));
    for (let i = 0; i < forward.units.length; i++) {
      for (let j = i + 1; j < forward.units.length; j++) {
        expect(distance(forward.units[i]!.position, forward.units[j]!.position))
          .toBeGreaterThanOrEqual(forward.units[i]!.radius + forward.units[j]!.radius - 0.01);
      }
    }
  });

  it('preserves front-to-back rank and left-to-right flank order on reverse-direction marches without crossing', () => {
    const state = flatBoard(612);
    const units = Array.from({ length: 6 }, (_, i) => addUnit(state, 'knight', 35.5, 60.5 + (i - 2.5) * 0.6));
    const eastTarget = { x: 55.5, y: 60.5 };
    expect(applyCommand(state, {
      kind: 'order', player: 1, entityIds: units.map(u => u.id), target: eastTarget,
    }).ok).toBe(true);
    for (let t = 0; t < 600 && !units.every(u => u.order.kind === 'idle'); t++) stepGame(state);
    expect(units.every(u => u.order.kind === 'idle')).toBe(true);

    // Reverse 180 degrees west: westernmost knights at arrival must receive the westernmost slots at the new goal.
    const westBefore = [...units].sort((a, b) => a.position.x - b.position.x || a.id - b.id);
    const westTarget = { x: 35.5, y: 60.5 };
    expect(applyCommand(state, {
      kind: 'order', player: 1, entityIds: units.map(u => u.id), target: westTarget,
    }).ok).toBe(true);

    const frontSlots = westBefore.slice(0, 3).map(u => (u.order as { kind: 'move'; target: Point }).target.x);
    const rearSlots = westBefore.slice(3).map(u => (u.order as { kind: 'move'; target: Point }).target.x);
    expect(Math.max(...frontSlots)).toBeLessThan(Math.min(...rearSlots));

    for (let t = 0; t < 600 && !units.every(u => u.order.kind === 'idle'); t++) stepGame(state);
    expect(units.every(u => u.order.kind === 'idle')).toBe(true);
  });

  it('clamps slots clear of blocked water/buildings and partitions mixed land + naval selections onto legal tiles', () => {
    const state = flatBoard(710);
    // Eastern half (x >= 50) is water; shoreline runs along x = 50.
    for (let y = 0; y < state.height; y++) {
      for (let x = 50; x < state.width; x++) state.terrain[y * state.width + x] = TERRAIN_WATER;
    }
    const soldiers = Array.from({ length: 6 }, (_, i) => addUnit(state, 'militia', 42.5, 58.5 + i * 0.5));
    const ships = Array.from({ length: 3 }, (_, i) => addUnit(state, 'galley', 56.5, 58.5 + i));

    // Order mixed selection right onto the shoreline (49.8, 60.5): soldiers get dry land slots, ships get wet water slots.
    expect(applyCommand(state, {
      kind: 'order',
      player: 1,
      entityIds: [...soldiers, ...ships].map(u => u.id),
      target: { x: 49.8, y: 60.5 },
    }).ok).toBe(true);

    const landGrid = entityGrid(state, undefined, 1, terrainLayer(state, 7, 1));
    for (const soldier of soldiers) {
      const slot = (soldier.order as { kind: 'move'; target: Point }).target;
      expect(isBlocked(landGrid, Math.floor(slot.x), Math.floor(slot.y))).toBe(false);
      expect(slot.x).toBeLessThan(50);
    }
    for (const ship of ships) {
      const slot = (ship.order as { kind: 'move'; target: Point }).target;
      expect(slot.x).toBeGreaterThanOrEqual(50);
      expect(state.terrain[Math.floor(slot.y) * state.width + Math.floor(slot.x)]).toBe(TERRAIN_WATER);
    }
  });

  it('maintains formation slots across Shift-queued multi-waypoint routes and JSON reload, while pre-v19 replays keep shared points', () => {
    const state = flatBoard(808);
    const scouts = Array.from({ length: 4 }, (_, i) => addUnit(state, 'scout-cavalry', 30.5, 40.5 + i * 0.6));
    const wp1 = { x: 45.5, y: 40.5 };
    const wp2 = { x: 45.5, y: 55.5 };

    expect(applyCommand(state, {
      kind: 'order', player: 1, entityIds: scouts.map(s => s.id), target: wp1,
    }).ok).toBe(true);
    expect(applyCommand(state, {
      kind: 'order', player: 1, entityIds: scouts.map(s => s.id), target: wp2, queue: true,
    }).ok).toBe(true);

    // Queued leg wp1 -> wp2 also received 4 distinct slots around wp2.
    const queuedTargets = scouts.map(s => s.orderQueue![0]!.target);
    for (let i = 0; i < queuedTargets.length; i++) {
      for (let j = i + 1; j < queuedTargets.length; j++) {
        expect(distance(queuedTargets[i]!, queuedTargets[j]!)).toBeGreaterThan(0.4);
      }
    }

    for (let t = 0; t < 120; t++) stepGame(state);
    const reloaded: GameState = JSON.parse(JSON.stringify(state));
    for (let t = 0; t < 600 && !scouts.every(s => s.order.kind === 'idle'); t++) {
      stepGame(state);
      stepGame(reloaded);
    }
    expect(scouts.every(s => s.order.kind === 'idle' && !s.orderQueue)).toBe(true);
    expect(checksumState(reloaded)).toBe(checksumState(state));
    for (const scout of scouts) expect(distance(scout.position, wp2)).toBeLessThan(1.2);

    // Pre-v19 format (v18) keeps the legacy identical target point for every unit.
    const v18 = createReplayGame({ version: 18, seed: 808, civilizations: { 1: 'open', 2: 'open' }, mode: 'random-map' });
    expect(v18.controlFeelVersion).toBeUndefined();
    const v18Villagers = v18.entities.filter(e => e.owner === 1 && e.kind === 'villager');
    expect(applyCommand(v18, {
      kind: 'order', player: 1, entityIds: v18Villagers.map(v => v.id), target: { x: 50.5, y: 50.5 },
    }).ok).toBe(true);
    for (const villager of v18Villagers) {
      expect(villager.order).toEqual({ kind: 'move', target: { x: 50.5, y: 50.5 } });
    }
  });
});
