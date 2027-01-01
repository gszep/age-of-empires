import { afterEach, expect, it, vi } from 'vitest';
import { humanSeatsForLive, launchGame, launchHumanGame, trySoloLaunch } from './launch-game';
import { launchSeed, MAX_MAP_SEED } from './match-setup';
import { batchSeeds } from './headless/batch';
import { prepareMatch, replayRecord, runMatch } from './headless/runner';
import { FALLBACK_RULES as rules } from './sim/data';
import { createGame } from './sim/game';
import { checksumState } from './sim/checksum';
import * as relics from './sim/relic-placement';
import * as regicide from './sim/regicide';
import { SharedMatch } from './shared/match';
import { LiveController } from './shared/live-controller';
import { playerFor } from './sim/army-teams';

const map = 'black-forest';
const fail = () => { throw new Error('forced placement failure'); };
afterEach(() => { vi.restoreAllMocks(); });

it('solo keeps a rejected pin and wraps a random launch without drawing again', () => {
  const report = vi.fn();
  const place = vi.spyOn(relics, 'placeMapRelics').mockImplementationOnce(fail);
  expect(trySoloLaunch({ map, ...launchSeed(351) }, rules, report)).toBeUndefined();
  expect(report).toHaveBeenCalledWith(expect.stringContaining('seed 351'));
  expect(place).toHaveBeenCalledTimes(1);
  const draw = vi.spyOn(Math, 'random').mockReturnValueOnce(1 - Number.EPSILON);
  const setup = { map, ...launchSeed() };
  place.mockImplementationOnce(fail);
  const next = trySoloLaunch(setup, rules, report)!;
  expect(draw).toHaveBeenCalledTimes(1);
  expect(setup.seed).toBe(MAX_MAP_SEED);
  expect(next.setup).toEqual({ map, seed: 1, randomSeed: true });
  expect(playerFor(next.state, 1).autoReseedFarms).toBe(true);
  expect(playerFor(next.state, 2).autoReseedFarms).toBeUndefined();
  const expected = createGame(1, rules, undefined, map);
  playerFor(expected, 1).autoReseedFarms = true;
  expect(checksumState(next.state)).toBe(checksumState(expected));
  expect(report).toHaveBeenCalledTimes(1);
});

it('bounds retries before resetting live work or dropping the previous match', () => {
  const original = createGame(7);
  const controller = new LiveController({ createStrategy: () => ({ decide: () => [] }) });
  const reset = vi.spyOn(controller, 'reset');
  const host = new SharedMatch(original, { map: 'arabia', seed: 7 }, controller);
  const place = vi.spyOn(regicide, 'placeRegicideStart').mockImplementation(fail);
  expect(() => host.restart(351, map, undefined, 'regicide', undefined, undefined, true))
    .toThrow('4 seeds starting at 351');
  expect(place).toHaveBeenCalledTimes(4);
  expect(reset).not.toHaveBeenCalled();
  expect(host.state).toBe(original);
  expect(host.settings.generation).toBe(0);
  expect(host.setup?.seed).toBe(7);
  controller.stop();
  expect(() => launchGame({ map, mode: 'regicide', seed: 351 }, rules)).toThrow('seed 351');
  expect(place).toHaveBeenCalledTimes(5);
});

it('CLI preparation commits the working seed to the initial view, result and record', async () => {
  const place = vi.spyOn(relics, 'placeMapRelics').mockImplementationOnce(fail);
  const config = { version: 2 as const, seed: 351, map, maxTimeSeconds: .05 };
  const play = prepareMatch(config, rules, true);
  const idle = { decide: () => [] };
  const onInit = vi.fn();
  const { result, record } = await play({ 1: idle, 2: idle }, { onInit });
  expect(onInit).toHaveBeenCalledWith(expect.objectContaining({ seed: 352 }));
  expect(result.seed).toBe(352);
  expect(record.seed).toBe(352);
  expect(config.seed).toBe(351);
  place.mockImplementationOnce(fail);
  expect(() => prepareMatch(config, rules)).toThrow('seed 351');
});

it('resolves random batch seeds before swapping sides and skips a failed candidate only once', () => {
  vi.spyOn(Math, 'random').mockReturnValueOnce(350.5 / MAX_MAP_SEED);
  vi.spyOn(relics, 'placeMapRelics').mockImplementationOnce(fail);
  expect(batchSeeds(2, undefined, { map }, rules)).toEqual([352, 353]);
  expect(batchSeeds(2, 351, { map }, rules)).toEqual([351, 352]);
});

it('enables auto-reseed only on fresh human launches while keeping core, headless and replay defaults off (#394)', async () => {
  const core = createGame(394, rules);
  const launched = launchGame({ map: 'arabia', seed: 394 }, rules);
  expect(playerFor(core, 1).autoReseedFarms).toBeUndefined();
  expect(playerFor(core, 2).autoReseedFarms).toBeUndefined();
  expect(playerFor(launched.state, 1).autoReseedFarms).toBeUndefined();
  expect(playerFor(launched.state, 2).autoReseedFarms).toBeUndefined();
  expect(checksumState(launched.state)).toBe(checksumState(core));

  const humanDefault = launchHumanGame({ map: 'arabia', seed: 394 }, rules);
  expect(playerFor(humanDefault.state, 1).autoReseedFarms).toBe(true);
  expect(playerFor(humanDefault.state, 2).autoReseedFarms).toBeUndefined();
  const expectedP1 = createGame(394, rules);
  playerFor(expectedP1, 1).autoReseedFarms = true;
  expect(checksumState(humanDefault.state)).toBe(checksumState(expectedP1));

  // Unoccupied seat ids are ignored without inventing seat keys.
  const humanBoth = launchHumanGame({ map: 'arabia', seed: 394 }, rules, [1, 2, 3]);
  expect(playerFor(humanBoth.state, 1).autoReseedFarms).toBe(true);
  expect(playerFor(humanBoth.state, 2).autoReseedFarms).toBe(true);
  expect(Object.hasOwn(humanBoth.state.players, 3)).toBe(false);
  const expectedBoth = createGame(394, rules);
  playerFor(expectedBoth, 1).autoReseedFarms = true;
  playerFor(expectedBoth, 2).autoReseedFarms = true;
  expect(checksumState(humanBoth.state)).toBe(checksumState(expectedBoth));

  const solo = trySoloLaunch({ map: 'arabia', seed: 394 }, rules, () => { throw new Error('unexpected error'); })!;
  expect(playerFor(solo.state, 1).autoReseedFarms).toBe(true);
  expect(playerFor(solo.state, 2).autoReseedFarms).toBeUndefined();
  expect(checksumState(solo.state)).toBe(checksumState(expectedP1));

  // Headless runner and replay remain byte-identical with auto-reseed unset.
  const idle = { decide: () => [] };
  const { record } = await runMatch({ version: 2, seed: 394, maxTimeSeconds: 5 }, { 1: idle, 2: idle }, rules);
  let sawState = false;
  expect(replayRecord(JSON.parse(JSON.stringify(record)), rules, state => {
    sawState = true;
    expect(playerFor(state, 1).autoReseedFarms).toBeUndefined();
    expect(playerFor(state, 2).autoReseedFarms).toBeUndefined();
  })).toEqual({ ok: true, checked: 1 });
  expect(sawState).toBe(true);

  // Dual-agent (agents=2) model-vs-model seats resolve to [] human seats and match launchGame byte-for-byte (#352).
  expect(humanSeatsForLive()).toEqual([1, 2]);
  expect(humanSeatsForLive([2])).toEqual([1]);
  expect(humanSeatsForLive([1, 2])).toEqual([]);
  const dualAgentsLaunch = launchHumanGame({ map: 'arabia', seed: 394 }, rules, humanSeatsForLive([1, 2]));
  expect(playerFor(dualAgentsLaunch.state, 1).autoReseedFarms).toBeUndefined();
  expect(playerFor(dualAgentsLaunch.state, 2).autoReseedFarms).toBeUndefined();
  expect(checksumState(dualAgentsLaunch.state)).toBe(checksumState(core));
});
