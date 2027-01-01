import { expect, it } from 'vitest';
import { createGame, stepGame } from './game';
import { checksumState } from './checksum';
import { createReplayGame } from './replay';
import { MATCH_FORMAT_VERSION } from '../protocol/types';

// Captured BEFORE production edits at b332ba362f4e5643d6b42fddf2f4c2237ad4e290.
// Whole-state hashes include entity IDs/order, RNG, terrain, elevation and markers.
const seeds = [7, 42, 352, 1213];
const frozen = {
  'black-forest': [
    ['11bcdd04', '11bcdd04', '11bcdd04', '2ee443e5'],
    ['8e0dbd10', '8e0dbd10', '8e0dbd10', '93808fc4'],
    ['79553957', '79553957', '79553957', 'ad711c92'],
    ['461ca59e', '461ca59e', '461ca59e', '0979ec51'],
  ],
  arabia: [
    ['3ef017b3', '8d40ecb1', '8d40ecb1', '8d40ecb1'],
    ['96cc2cad', '1ff358ac', '1ff358ac', '1ff358ac'],
    ['57fb2566', '6f7d1cca', '6f7d1cca', '6f7d1cca'],
    ['0d2cf02f', 'dda3f255', 'dda3f255', 'dda3f255'],
  ],
  islands: [
    ['0961de4e', '0961de4e', '48242f61', '48242f61'],
    ['c08261cd', 'c08261cd', 'de954ea1', 'de954ea1'],
    ['9bef3948', '9bef3948', 'f15f0362', 'f15f0362'],
    ['14ecafcd', '14ecafcd', '6e73848e', '6e73848e'],
  ],
};
function v14Hash(state: ReturnType<typeof createGame>) {
  // The archived v14 games predate the attack-motion marker; never
  // regenerate their hashes for a change unrelated to map generation.
  // The same holds for every marker newer than the archived format,
  // including v19's orderQueue preemption (#406).
  expect(state.controlFeelVersion).toBe(1);
  expect(state.solidResourceVersion).toBe(2);
  expect(state.attackMotionVersion).toBe(1);
  expect(state.movingSeparationVersion).toBe(2);
  expect(state.boardingSeparationVersion).toBe(1);
  expect(state.meleeSpacingVersion).toBe(1);
  expect(state.orderQueueVersion).toBe(1);
  expect(state.buildingPrereqVersion).toBe(1);
  delete state.controlFeelVersion;
  delete state.solidResourceVersion;
  delete state.attackMotionVersion;
  delete state.movingSeparationVersion;
  delete state.boardingSeparationVersion;
  delete state.meleeSpacingVersion;
  delete state.orderQueueVersion;
  delete state.buildingPrereqVersion;
  return checksumState(state);
}
it.each(Object.keys(frozen) as (keyof typeof frozen)[])('freezes generation0–3 of %s', map => {
  seeds.forEach((seed, index) => {
    for (const version of [0, 1, 2, 3] as const) {
      expect(v14Hash(createGame(seed, undefined, undefined, map, undefined, undefined, undefined, version)))
        .toBe(frozen[map][index][version]);
    }
    if (map === 'arabia') expect(v14Hash(createGame(seed, undefined, undefined, map, undefined, undefined, undefined, 4)))
      .toBe(frozen[map][index][3]);
    if (map === 'islands') expect(v14Hash(createGame(seed, undefined, undefined, map)))
      .toBe(frozen[map][index][3]);
  });
});

it('keeps marker-less current-format Arabia on v1, including continuation', () => {
  // The current format, not a frozen number: Batch 12's format 18 adds state
  // markers a format-17 replay would strip, so the record must follow the
  // live format for the comparison to be about the map at all.
  const direct = createGame(7, undefined, undefined, 'arabia', undefined, undefined, undefined, 1);
  const replayed = createReplayGame({ version: MATCH_FORMAT_VERSION, seed: 7, civilizations: { 1: 'open', 2: 'open' } });
  expect(replayed.mapgenVersion).toBe(1);
  expect(checksumState(replayed)).toBe(checksumState(direct));
  for (let i = 0; i < 20; i++) { stepGame(direct); stepGame(replayed); }
  expect(checksumState(replayed)).toBe(checksumState(direct));
});

it.each([
  [12, 'b44081f2', '6b082292'],
  [13, '4a8f17ec', '6cd6b9d4'],
  [14, '2ee443e5', 'e93d9cfb'],
] as const)('keeps marker-less format%s Black Forest on v3, including continuation', (version, initial, tick20) => {
  const state = createReplayGame({ version, seed: 7, map: 'black-forest', civilizations: { 1: 'open', 2: 'open' } });
  expect(state.mapgenVersion).toBe(3);
  expect(checksumState(state)).toBe(initial);
  for (let i = 0; i < 20; i++) stepGame(state);
  expect(checksumState(state)).toBe(tick20);
});
