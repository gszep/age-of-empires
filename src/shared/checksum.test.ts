import { describe, expect, it } from 'vitest';
import { addNode, createGame, stepGame } from '../sim/game';
import { canonicalSnapshot, checksumState, checksumText, orderedSnapshotValue } from '../sim/checksum';
import { updateVisibility } from '../sim/visibility';
import { synchronizationHash } from './checksum';
import type { Entity, GameState } from '../sim/types';
import { playerFor, visibilityFor } from '../sim/army-teams';

function referenceSyncHash(state: GameState): string {
  const { rules, ...dynamic } = state;
  return checksumText(JSON.stringify(orderedSnapshotValue({ rulesOrigin: rules.origin, ...dynamic })));
}

describe('transport-stable synchronization checksums', () => {
  it('survives a cleared path gaining values after a JSON snapshot join', () => {
    const host = createGame(42);
    const worker = host.entities.find(e => e.kind === 'villager')!;
    worker.path = undefined;
    worker.pathGoal = undefined;
    worker.carrying = { kind: 'food', amount: 5 };
    const guest: GameState = JSON.parse(JSON.stringify(host));
    const other = guest.entities.find(e => e.id === worker.id)!;
    for (const entity of [worker, other]) {
      entity.path = [{ x: 30, y: 60 }];
      entity.pathGoal = { x: 30, y: 60 };
    }
    expect(host.entities).toEqual(guest.entities);
    expect(checksumState(host)).not.toBe(checksumState(guest)); // the reported false alarm
    expect(synchronizationHash(host)).toBe(synchronizationHash(guest));
  });

  it('still detects changed game values and simulation-significant entity ordering', () => {
    const state = createGame(42);
    const original = synchronizationHash(state);
    playerFor(state, 1).food++;
    expect(synchronizationHash(state)).not.toBe(original);
    playerFor(state, 1).food--;
    state.entities.reverse();
    expect(synchronizationHash(state)).not.toBe(original);
  });

  it('keeps current-tick/zero memory tree affines and canonical building/farm memory fast paths bit-identical (#455)', () => {
    const state = createGame(455);
    const tc1 = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    const tc2 = state.entities.find(e => e.owner === 2 && e.kind === 'town-center')!;
    const farmRules = state.rules.buildings.farm;
    const farm2: Entity = {
      id: state.nextId++,
      kind: 'farm',
      owner: 2,
      position: { x: tc1.position.x + 3.5, y: tc1.position.y + 3.5 },
      hp: farmRules.hp,
      maxHp: farmRules.hp,
      radius: farmRules.radius,
      footprint: { x: 1.5, y: 1.5 },
      resourceKind: 'food',
      amount: 175,
      activity: 'idle',
      order: { kind: 'idle' },
    };
    const house2Rules = state.rules.buildings.house;
    const house2: Entity = {
      id: state.nextId++,
      kind: 'house',
      owner: 2,
      position: { x: tc1.position.x + 3.5, y: tc1.position.y - 3.5 },
      hp: house2Rules.hp,
      maxHp: house2Rules.hp,
      radius: house2Rules.radius,
      footprint: { x: 1, y: 1 },
      activity: 'idle',
      order: { kind: 'idle' },
    };
    const treeNear = addNode(state, 'tree', { x: tc1.position.x + 2.5, y: tc1.position.y + 0.5 });
    state.entities.push(farm2, house2);
    // Warm both tick 0 (`lastSeenAt === 0`) and advancing ticks (`lastSeenAt === state.tick` and historical).
    updateVisibility(state);
    expect(synchronizationHash(state)).toBe(referenceSyncHash(state));
    expect(checksumState(state)).toBe(checksumText(canonicalSnapshot(state)));

    for (let i = 0; i < 4; i++) stepGame(state);
    expect(synchronizationHash(state)).toBe(referenceSyncHash(state));
    expect(checksumState(state)).toBe(checksumText(canonicalSnapshot(state)));

    const mem1 = visibilityFor(state, 1).memory;
    const memTree = mem1[treeNear.id] as unknown as Record<string, unknown>;
    const memBldg = mem1[house2.id] as unknown as Record<string, unknown>;
    const memFarm = mem1[farm2.id] as unknown as Record<string, unknown>;
    expect(memTree).toBeDefined();
    expect(memBldg).toBeDefined();
    expect(memFarm).toBeDefined();

    // Exercise `lastSeenAt` transitions: 0, current tick, and historical tick.
    for (const lsa of [0, state.tick, 63922]) {
      memTree.lastSeenAt = lsa;
      expect(synchronizationHash(state)).toBe(referenceSyncHash(state));
      expect(checksumState(state)).toBe(checksumText(canonicalSnapshot(state)));
    }

    // Adversarial non-enumerable + sneaky property mutation on building & farm memory entries.
    for (const target of [memBldg, memFarm]) {
      const savedKind = target.kind;
      Object.defineProperty(target, 'kind', { value: savedKind, enumerable: false, configurable: true, writable: true });
      target.sneaky = 42;
      expect(synchronizationHash(state)).toBe(referenceSyncHash(state));
      expect(checksumState(state)).toBe(checksumText(canonicalSnapshot(state)));
      delete target.sneaky;
      Object.defineProperty(target, 'kind', { value: savedKind, enumerable: true, configurable: true, writable: true });
    }
    void tc2;
  });
});
