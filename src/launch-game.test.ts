import { afterEach, expect, it, vi } from 'vitest';
import { launchGame, trySoloLaunch } from './launch-game';
import { launchSeed, MAX_MAP_SEED } from './match-setup';
import { batchSeeds } from './headless/batch';
import { prepareMatch } from './headless/runner';
import { FALLBACK_RULES as rules } from './sim/data';
import { createGame } from './sim/game';
import { checksumState } from './sim/checksum';
import * as relics from './sim/relic-placement';
import * as regicide from './sim/regicide';
import { SharedMatch } from './shared/match';
import { LiveController } from './shared/live-controller';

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
  expect(checksumState(next.state)).toBe(checksumState(createGame(1, rules, undefined, map)));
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
