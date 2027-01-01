import { describe, expect, it } from 'vitest';
import { validateCommand } from '../protocol/validate';
import { applyCommand, canAttackMove, createGame, stepGame } from './game';
import { distance } from './nav';
import { updateVisibility } from './visibility';
import type { Entity, GameState } from './types';
import { attackMoveButton, patrolButton, placeCommands } from '../view/command-grid';
import {
  ATTACK_MOVE_RING_COLOR,
  GROUND_RING_PULSE_DURATION,
  PATROL_RING_COLOR,
  groundRingPulseSample,
} from '../view/world';

function spawnUnit(state: GameState, kind: Entity['kind'], owner: 1 | 2, x: number, y: number, hp?: number): Entity {
  const rules = state.rules.units[kind as keyof typeof state.rules.units];
  const entity: Entity = {
    id: state.nextId++,
    kind,
    owner,
    position: { x, y },
    hp: hp ?? rules.hp,
    maxHp: rules.hp,
    radius: rules.radius,
    activity: 'idle',
    order: { kind: 'idle' },
  };
  state.entities.push(entity);
  return entity;
}

describe('attack-move and patrol commands', () => {
  it('validates attack-move and patrol commands against command.schema.json', () => {
    expect(validateCommand({
      kind: 'attack-move', player: 1, entityIds: [1], target: { x: 20, y: 20 },
    })).toBe(true);
    expect(validateCommand({
      kind: 'patrol', player: 1, entityIds: [1], target: { x: 25, y: 25 }, queue: true,
    })).toBe(true);
  });

  it('engages an enemy along the attack-move path and resumes advancing to destination after the kill', () => {
    const state = createGame(501);
    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    const startX = tc.position.x + 4;
    const startY = tc.position.y;
    const dest = { x: startX + 12, y: startY };
    const soldier = spawnUnit(state, 'champion', 1, startX, startY);
    // Weak enemy sitting halfway along the attack-move path.
    const enemy = spawnUnit(state, 'militia', 2, startX + 4, startY, 10);
    updateVisibility(state);

    expect(canAttackMove(state, soldier)).toBe(true);
    expect(applyCommand(state, {
      kind: 'attack-move', player: 1, entityIds: [soldier.id], target: dest,
    })).toEqual({ ok: true });

    let sawKill = false;
    for (let tick = 0; tick < 600; tick++) {
      stepGame(state);
      if (enemy.dead) sawKill = true;
      if (sawKill && distance(soldier.position, dest) < 1.5) break;
    }

    expect(sawKill).toBe(true);
    expect(enemy.dead).toBe(true);
    // Must resume advancing after the kill instead of freezing at the kill site!
    expect(distance(soldier.position, dest)).toBeLessThan(1.5);
  });

  it('loops patrol waypoints continuously, supports Shift-queued waypoints, and resumes patrol after killing an enemy', () => {
    const state = createGame(502);
    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    const p0 = { x: tc.position.x + 4, y: tc.position.y };
    const p1 = { x: p0.x + 6, y: p0.y };
    const p2 = { x: p0.x + 6, y: p0.y + 5 };
    const soldier = spawnUnit(state, 'champion', 1, p0.x, p0.y);
    const enemy = spawnUnit(state, 'militia', 2, p0.x + 3, p0.y, 10);
    updateVisibility(state);

    expect(applyCommand(state, {
      kind: 'patrol', player: 1, entityIds: [soldier.id], target: p1,
    })).toEqual({ ok: true });
    expect(applyCommand(state, {
      kind: 'patrol', player: 1, entityIds: [soldier.id], target: p2, queue: true,
    })).toEqual({ ok: true });

    expect(soldier.order.kind).toBe('patrol');
    if (soldier.order.kind === 'patrol') {
      expect(soldier.order.waypoints).toHaveLength(3);
    }

    let reachedP1 = false;
    let reachedP2 = false;
    let returnedNearP0 = false;
    for (let tick = 0; tick < 900; tick++) {
      stepGame(state);
      if (distance(soldier.position, p1) < 1.5) reachedP1 = true;
      if (reachedP1 && distance(soldier.position, p2) < 1.5) reachedP2 = true;
      if (reachedP2 && distance(soldier.position, p0) < 1.8) {
        returnedNearP0 = true;
        break;
      }
    }

    expect(enemy.dead).toBe(true);
    expect(reachedP1).toBe(true);
    expect(reachedP2).toBe(true);
    expect(returnedNearP0).toBe(true);
    expect(soldier.order.kind).toBe('patrol');
  });

  it('rejects non-military units (villagers) for attack-move/patrol and exposes clean HUD buttons + red pulsing ring cue', () => {
    const state = createGame(503);
    const villager = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
    expect(canAttackMove(state, villager)).toBe(false);
    expect(applyCommand(state, {
      kind: 'attack-move', player: 1, entityIds: [villager.id], target: { x: 10, y: 10 },
    }).ok).toBe(false);

    const patrol = patrolButton(true)!;
    const attackMove = attackMoveButton(true)!;
    expect(patrol.hotkey).toBe('q');
    expect(attackMove.hotkey).toBe('a');
    const grid = placeCommands([patrol, attackMove]);
    expect(grid[0]?.id).toBe('patrol');
    expect(grid[5]?.id).toBe('attack-move');

    // Distinct red-tinted ring colors + pulse lifecycle.
    expect(ATTACK_MOVE_RING_COLOR).toBe(0xee3b2b);
    expect(PATROL_RING_COLOR).toBe(0xff5a36);
    const start = groundRingPulseSample(0.05);
    const mid = groundRingPulseSample(GROUND_RING_PULSE_DURATION * 0.5);
    const end = groundRingPulseSample(GROUND_RING_PULSE_DURATION);
    expect(start.done).toBe(false);
    expect(start.opacity).toBeGreaterThan(0);
    expect(mid.radiusTiles).toBeGreaterThan(start.radiusTiles);
    expect(end.done).toBe(true);
    expect(end.opacity).toBe(0);
  });
});
