import { describe, expect, it } from 'vitest';
import { ArmyMatch } from './army-match';
import { parseArmyRoster, type ParsedArmyRoster, type RosterRules } from './army-roster';
import { describeObservation, observe } from '../sim/observe';
import { FALLBACK_RULES } from '../sim/data';
import type { GameState, PlayerId } from '../sim/types';

/**
 * Household co-op readiness (#380/#374/#316): two humans (Ysgramor and
 * Artemis) share Team 1 against one (2v1) or three (2v3) live-model seats on
 * Team 2. The lobby hands the match exactly this roster; these tests run the
 * authoritative loop the room launches and pin the co-op guarantees a
 * household relies on: allied vision, command ownership, and a clean team
 * victory / defeat with no builtin fallback for any seat.
 */
const model = { id: 'coop-fixture', providerID: 'lab-fixture' };
const policy: RosterRules = { availableCivs: [FALLBACK_RULES.civilization.key], enabledModels: [model] };

function coopRoster(opponents: 1 | 3): ParsedArmyRoster {
  const civ = FALLBACK_RULES.civilization.key;
  const seats = [
    { id: 1, team: 1, color: 1, civ, controller: { kind: 'human' } },
    { id: 2, team: 1, color: 2, civ, controller: { kind: 'human' } },
    ...Array.from({ length: opponents }, (_, index) => ({
      id: 3 + index, team: 2, color: 3 + index, civ, controller: { kind: 'live-model', ...model },
    })),
  ];
  const result = parseArmyRoster({ seats }, policy);
  if (!result.ok) throw new Error(`co-op roster rejected: ${result.issues.map(issue => issue.code).join(',')}`);
  return result.roster;
}

function launch(opponents: 1 | 3) {
  return new ArmyMatch({
    roster: coopRoster(opponents), seed: 316, decisionIntervalMs: 100,
    // Model seats never answer in these tests: co-op rules, not model play.
    createStrategy: () => ({ decide: () => [] }),
  });
}

const townCenters = (state: GameState, seats: readonly PlayerId[]) =>
  state.entities.filter(e => e.kind === 'town-center' && !e.dead && seats.includes(e.owner as PlayerId));

function destroy(state: GameState, seats: readonly PlayerId[]): void {
  for (const entity of state.entities) {
    if (seats.includes(entity.owner as PlayerId) && entity.kind !== 'resource') { entity.dead = true; entity.hp = 0; }
  }
}

describe.each([[1], [3]] as const)('household co-op room: 2 humans vs %i live AI', opponents => {
  const models = Array.from({ length: opponents }, (_, index) => (3 + index) as PlayerId);

  it('launches Ysgramor and Artemis on one team against the model seats, with no builtin seat', () => {
    const match = launch(opponents);
    expect([...match.humanSeats]).toEqual([1, 2]);
    expect([...match.modelSeats]).toEqual(models);
    const teams = match.state.armies!.seats.map(seat => [seat.id, seat.team]);
    expect(teams).toEqual([[1, 1], [2, 1], ...models.map(id => [id, 2])]);
    match.stop();
  });

  it('shares allied vision: each human sees the partner base and neither sees the opposing bases', () => {
    const match = launch(opponents);
    for (const [seat, partner] of [[1, 2], [2, 1]] as const) {
      const seen = observe(match.state, seat).entities;
      expect(seen.some(e => e.owner === seat && e.kind === 'town-center')).toBe(true);
      expect(seen.some(e => e.owner === partner && e.kind === 'town-center'), `seat ${seat} sees seat ${partner}`).toBe(true);
      for (const enemy of models) {
        expect(seen.some(e => e.owner === enemy), `seat ${seat} must not see seat ${enemy} at tick 0`).toBe(false);
      }
    }
    match.stop();
  });

  it('keeps command ownership per human: a partner cannot be ordered by the other seat', () => {
    const match = launch(opponents);
    const partnerHall = townCenters(match.state, [2])[0];
    const refusals: string[] = [];
    match.submitHuman(1, { kind: 'train', player: 1, unit: 'villager', buildingId: partnerHall.id }, reason => refusals.push(reason));
    const batch = match.advance();
    expect(batch.commands).toEqual([]);
    expect(refusals.length).toBe(1);
    expect(partnerHall.training).toBeUndefined();
    match.stop();
  });

  it('declares one team victory for both humans when every opposing seat falls, and keeps it', () => {
    const match = launch(opponents);
    destroy(match.state, models);
    match.advance();
    expect(match.state.teamVictory).toEqual({ team: 1, seats: [1, 2] });
    expect(match.state.draw).toBeUndefined();
    for (const seat of [1, 2] as const) {
      expect(describeObservation(observe(match.state, seat))).toContain('result: victory');
    }
    for (const seat of models) {
      expect(describeObservation(observe(match.state, seat))).toContain('result: defeat');
    }
    match.advance();
    expect(match.state.teamVictory).toEqual({ team: 1, seats: [1, 2] });
    match.stop();
  });

  it('defeats one human without ending the match while the partner stands, then loses for the team', () => {
    const match = launch(opponents);
    destroy(match.state, [1]);
    match.advance();
    const seats = match.state.armies!.seats;
    expect(seats.find(seat => seat.id === 1)!.defeated).toBe(true);
    expect(seats.find(seat => seat.id === 2)!.defeated).toBeUndefined();
    expect(match.state.teamVictory).toBeUndefined();
    // The surviving partner still commands its own seat.
    const refusals: string[] = [];
    match.submitHuman(2, { kind: 'train', player: 2, unit: 'villager', buildingId: townCenters(match.state, [2])[0].id }, reason => refusals.push(reason));
    expect(match.advance().commands.map(command => command.player)).toEqual([2]);
    expect(refusals).toEqual([]);
    destroy(match.state, [2]);
    match.advance();
    expect(match.state.teamVictory).toEqual({ team: 2, seats: [...models] });
    for (const seat of [1, 2] as const) {
      expect(describeObservation(observe(match.state, seat))).toContain('result: defeat');
    }
    match.stop();
  });
});
