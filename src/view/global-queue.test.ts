import { describe, expect, it } from 'vitest';
import { applyCommand, createGame, queuedCount } from '../sim/game';
import { formatGlobalQueueTitle, resolveGlobalQueueCancel } from './global-queue';
import { playerFor } from '../sim/army-teams';

describe('top-left global production queue interactions', () => {
  it('formats clear hover tooltips with progress % or queued count and action hints', () => {
    expect(formatGlobalQueueTitle({ name: 'Villager', fraction: 0.42, pending: false }))
      .toBe('Villager (42%) — Click to select building · Right-click to cancel');
    expect(formatGlobalQueueTitle({ name: 'Villager', fraction: 0, pending: true, count: 3 }))
      .toBe('Villager (×3) — Click to select building · Right-click to cancel');
    expect(formatGlobalQueueTitle({ name: 'Loom', fraction: 0.75 }))
      .toBe('Loom (75%) — Click to select building · Right-click to cancel');
  });

  it('right-click cancels the latest queued unit of that kind with full refund before active slot', () => {
    const state = createGame(95);
    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    const vilCost = state.rules.units.villager.cost.food;
    playerFor(state, 1).food = vilCost * 5;

    for (let i = 0; i < 3; i++) {
      expect(applyCommand(state, { kind: 'train', player: 1, buildingId: tc.id, unit: 'villager' }).ok).toBe(true);
    }
    expect(queuedCount(tc)).toBe(3);
    expect(playerFor(state, 1).food).toBe(vilCost * 2);

    // First cancel targets the last waiting slot (index 2), not the active unit (index 0)
    const cmd1 = resolveGlobalQueueCancel(state, 1, tc.id, 'villager');
    expect(cmd1).toEqual({ kind: 'cancel-train', player: 1, buildingId: tc.id, index: 2 });
    expect(applyCommand(state, cmd1!).ok).toBe(true);
    expect(queuedCount(tc)).toBe(2);
    expect(playerFor(state, 1).food).toBe(vilCost * 3);

    // Cancel remaining waiting slot (index 1), then active slot (index 0)
    const cmd2 = resolveGlobalQueueCancel(state, 1, tc.id, 'villager');
    expect(cmd2).toEqual({ kind: 'cancel-train', player: 1, buildingId: tc.id, index: 1 });
    expect(applyCommand(state, cmd2!).ok).toBe(true);

    const cmd3 = resolveGlobalQueueCancel(state, 1, tc.id, 'villager');
    expect(cmd3).toEqual({ kind: 'cancel-train', player: 1, buildingId: tc.id, index: 0 });
    expect(applyCommand(state, cmd3!).ok).toBe(true);
    expect(queuedCount(tc)).toBe(0);
    expect(playerFor(state, 1).food).toBe(vilCost * 5);
  });

  it('resolves research cancellation on right-click and ignores enemy buildings', () => {
    const state = createGame(96);
    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    const enemyTc = state.entities.find(e => e.owner === 2 && e.kind === 'town-center')!;
    playerFor(state, 1).gold = 500;
    expect(applyCommand(state, { kind: 'research', player: 1, buildingId: tc.id, tech: 'loom' }).ok).toBe(true);

    const cancelTech = resolveGlobalQueueCancel(state, 1, tc.id);
    expect(cancelTech).toEqual({ kind: 'cancel-research', player: 1, buildingId: tc.id, index: 0 });
    expect(applyCommand(state, cancelTech!).ok).toBe(true);
    expect(playerFor(state, 1).gold).toBe(500);

    expect(resolveGlobalQueueCancel(state, 1, enemyTc.id, 'villager')).toBeUndefined();
  });
});
