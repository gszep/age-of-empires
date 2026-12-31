import { afterEach, describe, expect, it, vi } from 'vitest';
import { launchSeed, restartSetup, loadMapPreference, saveMapPreference, validMatchSetup, mapChoices } from './match-setup';
import { MAPS } from './sim/mapgen';

afterEach(() => vi.unstubAllGlobals());

describe('map setup', () => {
  it('draws only for unpinned launches/restarts and keeps the actual seed through JSON', () => {
    const draw = vi.spyOn(Math, 'random').mockReturnValueOnce(0).mockReturnValueOnce(1 - Number.EPSILON);
    try {
      const setup = { map: 'black-forest', ...launchSeed() };
      expect(setup).toEqual({ map: 'black-forest', seed: 1, randomSeed: true });
      const saved = JSON.parse(JSON.stringify(setup));
      expect(validMatchSetup(saved)).toBe(true);
      expect(restartSetup(saved)).toEqual({ ...setup, seed: 4294967295 });
      expect(saved.seed).toBe(1);
      const pinned = { map: 'black-forest', ...launchSeed(352) };
      expect(restartSetup(pinned)).toEqual({ map: 'black-forest', seed: 352 });
      expect(validMatchSetup({ ...pinned, randomSeed: 'false' })).toBe(false);
      expect(draw).toHaveBeenCalledTimes(2);
    } finally { draw.mockRestore(); }
  });

  it('offers every registered map, including surveyed boards, and uses imported names', () => {
    const choices = mapChoices({ mapIslands: 'Owned Islands label' });
    expect(choices.map(choice => choice.id)).toEqual(Object.keys(MAPS));
    expect(choices.find(choice => choice.id === 'islands')?.label).toBe('Owned Islands label');
  });

  it('rejects unregistered/prototype maps and seeds that cannot name a supported board', () => {
    for (const setup of [null, {}, { map: '__proto__', seed: 2 }, { map: 'constructor', seed: 2 },
      ...[0, -1, 1.5, NaN, Infinity, 4294967296, '2'].map(seed => ({ map: 'islands', seed }))]) {
      expect(validMatchSetup(setup)).toBe(false);
    }
    expect(validMatchSetup({ map: 'islands', seed: 2 })).toBe(true);
  });

  it('remembers a valid choice and tolerates blocked or obsolete browser storage', () => {
    let value: string | null = null;
    vi.stubGlobal('localStorage', { getItem: () => value, setItem: (_key: string, next: string) => { value = next; } });
    saveMapPreference({ map: 'windsor', seed: 7, populationLimit: 250 });
    expect(loadMapPreference()).toEqual({ map: 'windsor', seed: 7, populationLimit: 250 });
    value = '{"map":"removed-map","seed":7}';
    expect(loadMapPreference()).toBeUndefined();
    vi.stubGlobal('localStorage', { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); } });
    expect(() => saveMapPreference({ map: 'arabia', seed: 2 })).not.toThrow();
    expect(loadMapPreference()).toBeUndefined();
  });
});
