import { describe, expect, it } from 'vitest';
import { applyCommand, createGame, stepGame } from '../sim/game';
import { FALLBACK_RULES, TICK_SECONDS } from '../sim/data';
import { playerFor } from '../sim/army-teams';
import {
  EcoHealthTracker,
  POP_HOUSED_TOOLTIP,
  countFallowFarms,
  isPopulationHoused,
} from './eco-health';

describe('AoE2:DE eco-health cues (housed warning, fallow farms, Dark/Feudal idle TC)', () => {
  it('detects housed state only when population >= populationCap AND below match populationLimit', () => {
    const state = createGame(42, FALLBACK_RULES, undefined, 'arabia', 'random-map', 200);
    // Starting state: 4/5 pop -> not housed.
    expect(isPopulationHoused(state, 1)).toBe(false);

    // At 5/5 pop (below 200 limit) -> housed!
    playerFor(state, 1).population = 5;
    playerFor(state, 1).populationCap = 5;
    expect(isPopulationHoused(state, 1)).toBe(true);

    // At 200/200 pop (at max populationLimit) -> NOT housed (cannot build more housing).
    playerFor(state, 1).population = 200;
    playerFor(state, 1).populationCap = 200;
    expect(isPopulationHoused(state, 1)).toBe(false);
  });

  it('counts own fallow farms cleanly without ever leaking enemy fallow farms', () => {
    const state = createGame(42, FALLBACK_RULES);
    expect(countFallowFarms(state, 1)).toBe(0);

    // Add a depleted farm for player 1 and a depleted farm for player 2.
    state.entities.push(
      {
        id: 8001,
        kind: 'farm',
        owner: 1,
        position: { x: 20, y: 20 },
        hp: 480,
        maxHp: 480,
        radius: 1.4,
        amount: 0,
        activity: 'idle',
        order: { kind: 'idle' },
      },
      {
        id: 8002,
        kind: 'farm',
        owner: 2,
        position: { x: 80, y: 80 },
        hp: 480,
        maxHp: 480,
        radius: 1.4,
        amount: 0,
        activity: 'idle',
        order: { kind: 'idle' },
      },
    );

    // Also mark a player-1 villager remembering a second fallow plot.
    const ownVil = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
    ownVil.fallowFarm = { x: 24, y: 20 };

    expect(countFallowFarms(state, 1)).toBe(2);
    expect(countFallowFarms(state, 2)).toBe(1);
  });

  it('tracks cumulative Dark/Feudal idle TC seconds, stops counting when training or in Castle Age, and resets cleanly', () => {
    const state = createGame(42, FALLBACK_RULES);
    const tracker = new EcoHealthTracker();
    const ticksPerSecond = Math.round(1 / TICK_SECONDS);

    // Baseline at tick 0
    const initial = tracker.update(state, 1);
    expect(initial.idleTcSeconds).toBe(0);

    // Step 3 seconds with idle TC in Dark Age -> ~3s idle TC accumulated.
    for (let i = 0; i < ticksPerSecond * 3; i++) stepGame(state);
    const afterIdle = tracker.update(state, 1);
    expect(afterIdle.idleTcSeconds).toBe(3);
    expect(afterIdle.tooltip).toContain('Idle TC (Dark/Feudal): 3s');

    // Start training a villager -> TC is no longer idle, so counter pauses.
    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    expect(applyCommand(state, { kind: 'train', player: 1, buildingId: tc.id, unit: 'villager' }).ok).toBe(true);
    for (let i = 0; i < ticksPerSecond * 2; i++) stepGame(state);
    expect(tracker.update(state, 1).idleTcSeconds).toBe(3);

    // Advance to Castle Age (age = 2) with idle TC -> Dark/Feudal tracker stops counting.
    delete tc.training;
    playerFor(state, 1).age = 2;
    for (let i = 0; i < ticksPerSecond * 2; i++) stepGame(state);
    expect(tracker.update(state, 1).idleTcSeconds).toBe(3);

    // Housed tooltip includes the clear warning phrase.
    playerFor(state, 1).population = playerFor(state, 1).populationCap;
    const housedSnap = tracker.update(state, 1);
    expect(housedSnap.housed).toBe(true);
    expect(housedSnap.tooltip).toContain(POP_HOUSED_TOOLTIP);

    // Reset clears counter cleanly.
    tracker.reset();
    expect(tracker.idleTownCenterSeconds).toBe(0);
  });
});
