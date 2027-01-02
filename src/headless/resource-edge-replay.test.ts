/**
 * Record and snapshot compatibility for the solid resource stand-off (#413):
 * a v19 mining record replays through `createReplayGame` with the marker
 * intact. The prior two formats keep their historical checksums; spectator
 * starts must remove the joint v19 markers together, not one by one.
 */
import { expect, it } from 'vitest';
import { applyCommand, setLocomotionObserver, stepGame } from '../sim/game';
import { distance, setSeparationObserver } from '../sim/nav';
import { createReplayGame } from '../sim/replay';
import { checksumState } from '../sim/checksum';
import { observe } from '../sim/observe';
import { MATCH_FORMAT_VERSION, type MatchRecord } from '../protocol/types';
import type { Command } from '../sim/types';
import { MatchView } from '../agents/client/match-view';
import type { AgentMatchSnapshot } from '../agents/protocol';
import { playerFor } from '../sim/army-teams';

const SEED = 2989336821;

/** One short mining match against the public simulation, recorded like a runner. */
function recordedMatch(version: 17 | typeof MATCH_FORMAT_VERSION) {
  // A record contains seed + public commands, not a staged map. Record the
  // actual generated world so replay can reconstruct every commanded ID.
  const seed = 7;
  // Unmarked Arabia: preserve the generation used for these public orders.
  const state = createReplayGame({ version, seed, mode: 'random-map', civilizations: { 1: 'open', 2: 'open' } });
  const workers = observe(state, 1).entities.filter(e => e.owner === 1 && e.kind === 'villager');
  expect(workers).toHaveLength(3);
  // Explore with a public map click before choosing a resource from sight.
  // The frozen record below also uses this location, but it is not initially
  // visible and an accepted blind order alone does not prove mining coverage.
  const move: Command = { kind: 'order', player: 1, entityIds: workers.map(e => e.id),
    target: { x: 10.5, y: 74.5 } };
  expect(applyCommand(state, move).ok).toBe(true);
  let pile = observe(state, 1).entities.find(e => e.kind === 'resource' && e.node === 'gold');
  while (!pile && state.tick < 500) {
    stepGame(state);
    pile = observe(state, 1).entities.find(e => e.kind === 'resource' && e.node === 'gold');
  }
  expect(pile).toBeDefined();
  const command: Command = { kind: 'order', player: 1, entityIds: workers.map(e => e.id),
    target: { x: pile!.x, y: pile!.y }, targetId: pile!.id };
  const commandTick = state.tick;
  expect(applyCommand(state, command).ok).toBe(true);
  const checksums: { tick: number; hash: string }[] = [];
  const miners = state.entities.filter(e => workers.some(w => w.id === e.id));
  const attributed = new Map<number, { x: number; y: number }>();
  const separated = new Map<number, { x: number; y: number }>();
  let movements = 0, missed = 0, gathering = 0, separationOnly = 0;
  const goldBefore = playerFor(state, 1).gold;
  const previous = setLocomotionObserver((_, event) => {
    attributed.set(event.entityId, { ...event.from });
    expect(distance(event.from, event.to)).toBeLessThanOrEqual(event.budget + 1e-9);
  });
  const previousSeparation = setSeparationObserver((_, event) => {
    separated.set(event.entityId, { ...event.from });
  });
  try {
    for (let t = 0; t < 900; t++) {
      attributed.clear();
      separated.clear();
      const before = miners.map(e => ({ ...e.position }));
      stepGame(state);
      for (const [i, miner] of miners.entries()) {
        if (miner.activity === 'gathering') gathering++;
        if (distance(before[i]!, miner.position) > 1e-9) {
          movements++;
          const from = attributed.get(miner.id);
          if (!from || distance(from, before[i]!) > 1e-9) {
            const nudge = separated.get(miner.id);
            if (nudge && distance(nudge, before[i]!) <= 1e-9) separationOnly++;
            else missed++;
          }
        }
      }
      if (t % 150 === 149) checksums.push({ tick: state.tick, hash: checksumState(state) });
    }
  } finally {
    setLocomotionObserver(previous);
    setSeparationObserver(previousSeparation);
  }
  console.log(JSON.stringify({ version, seed, commandTick, movements, missed, separationOnly, gathering,
    bankedGold: playerFor(state, 1).gold - goldBefore, loads: miners.map(e => e.carrying?.amount ?? 0) }));
  expect(gathering).toBeGreaterThan(0);
  expect(movements).toBeGreaterThan(0);
  expect(missed).toBe(0);
  // This short replay leg proves actual collection, not a completed return
  // across this generated map. The frozen v17 control also has full carried
  // loads but no deposit by 900 ticks; banking is checked independently by
  // the fixed 2600-tick six-worker acceptance and the frozen 1800-tick record.
  expect(playerFor(state, 1).gold - goldBefore + miners.reduce((sum, e) => sum + (e.carrying?.amount ?? 0), 0))
    .toBeGreaterThan(0);
  const record = {
    version,
    seed,
    rulesOrigin: 'fallback',
    civilizations: { 1: playerFor(state, 1).civilization, 2: playerFor(state, 2).civilization },
    mode: 'random-map',
    decideIntervalSeconds: 5,
    maxTimeSeconds: 90,
    commands: [{ tick: 0, command: move }, { tick: commandTick, command }],
    checksums,
    result: {
      version,
      mode: 'random-map',
      seed,
      timeSeconds: state.tick * 0.05,
      players: {
        1: { food: 200, wood: 200, gold: playerFor(state, 1).gold, stone: 0, population: 4, entities: 5, age: 0, researched: [] },
        2: { food: 200, wood: 200, gold: 100, stone: 0, population: 4, entities: 5, age: 0, researched: [] },
      },
      rejectedCommands: [],
    },
  } as unknown as MatchRecord;
  return { record, finalHash: checksumState(state) };
}

it('a current-format mining record replays with the stand-off marker intact', () => {
  const { record, finalHash } = recordedMatch(MATCH_FORMAT_VERSION);
  expect(record.version).toBe(MATCH_FORMAT_VERSION);
  const state = createReplayGame(record);
  expect(state.solidResourceVersion).toBe(3);
  for (const entry of record.commands) {
    while (state.tick < entry.tick) stepGame(state);
    expect(applyCommand(state, entry.command as never).ok).toBe(true);
  }
  for (const expected of record.checksums) {
    while (state.tick < expected.tick) stepGame(state);
    expect(checksumState(state), `tick ${expected.tick}`).toBe(expected.hash);
  }
  expect(checksumState(state)).toBe(finalHash);
});

it('a v17 mining record keeps the marker off and reproduces its checksums', () => {
  const { record } = recordedMatch(17);
  const state = createReplayGame(record);
  expect(state.solidResourceVersion).toBeUndefined();
  expect(state.movingSeparationVersion).toBe(2);
  for (const entry of record.commands) {
    while (state.tick < entry.tick) stepGame(state);
    expect(applyCommand(state, entry.command as never).ok).toBe(true);
  }
  for (const expected of record.checksums) {
    while (state.tick < expected.tick) stepGame(state);
    expect(checksumState(state), `tick ${expected.tick}`).toBe(expected.hash);
  }
});

// Captured independently on d201a4c and the exact 8434093 tree, respectively.
const frozen = {
  17: ['77a22c87', 'cedd9abb', 'dd2792a9', '187f0ced', 'a2122699', '84c72202',
    '471f203b', '752ec5be', '901a4482', '873f0525', '1a14e2dd', '7a4656bc',
    'cee94d58', '3b17f9fa', 'f4e9bca4', 'b3c8f1ac', '69e1c101', '4fbd808f'],
  18: ['2cc81712', '880741c6', '6a06b798', 'a69fc6c2', '2f8e90a8', 'e1584551',
    '42e5b244', '9d384259', 'c3f53d0b', '36097890', '99c2e6b6', '51cc50cd',
    'b8aaa405', 'c605405b', '89d560f7', '38b0b29f', '4e804b50', '4db4f0ce'],
};
it.each([17, 18] as const)('replays the independently frozen v%i mining checksums', version => {
  const state = createReplayGame({ version, seed: 7, mode: 'random-map',
    civilizations: { 1: 'open', 2: 'open' } });
  expect(state.solidResourceVersion).toBeUndefined();
  expect(state.meleeSpacingVersion).toBe(version === 18 ? 1 : undefined);
  expect(applyCommand(state, { kind: 'order', player: 1, entityIds: [2, 3, 4],
    target: { x: 10.5, y: 74.5 }, targetId: 1175 }).ok).toBe(true);
  for (const [i, hash] of frozen[version].entries()) {
    while (state.tick < (i + 1) * 100) stepGame(state);
    expect(checksumState(state), `frozen tick ${state.tick}`).toBe(hash);
  }
  expect(playerFor(state, 1).gold).toBe(130);
});

it('MatchView restores published v18/v19/v20 starts and keeps the new marker for v21', () => {
  const modern = createReplayGame({ version: MATCH_FORMAT_VERSION, seed: SEED,
    mode: 'random-map', civilizations: { 1: 'open', 2: 'open' } });
  expect(modern.solidResourceVersion).toBe(3);
  const snapshot = (initialChecksum: string, tick: number): AgentMatchSnapshot => ({
    matchId: 'match-413',
    status: 'running',
    start: {
      seed: SEED,
      civilizations: { 1: playerFor(modern, 1).civilization, 2: playerFor(modern, 2).civilization },
      map: 'arabia',
      mode: 'random-map',
      decideIntervalSeconds: 0.5,
      maxTimeSeconds: 4,
      rulesOrigin: 'fallback',
      initialChecksum,
    },
    models: { 1: { id: 'model-a', providerID: 'provider-a' }, 2: { id: 'model-b', providerID: 'provider-b' } },
    usage: { 1: 0, 2: 0 },
    limits: { requestsPerPlayer: 4096, timeoutMs: 30_000 },
    tick,
    timeSeconds: tick * 0.05,
    commands: [],
  });
  const earlierView = new MatchView();
  // Frozen initial checksum on 8434093; no synthetic partial-v19 state.
  earlierView.apply({ type: 'snapshot', snapshot: snapshot('e3ead61f', 0) });
  expect(earlierView.summary().viewError).toBeUndefined();
  expect(earlierView.summary().verified).toBe(true);
  expect(earlierView.gameState?.meleeSpacingVersion).toBe(1);
  expect(earlierView.gameState?.solidResourceVersion).toBeUndefined();
  const v19 = createReplayGame({ version: 19, seed: SEED,
    mode: 'random-map', civilizations: { 1: 'open', 2: 'open' } });
  const v19View = new MatchView();
  v19View.apply({ type: 'snapshot', snapshot: snapshot(checksumState(v19), 0) });
  expect(v19View.summary().viewError).toBeUndefined();
  expect(v19View.summary().verified).toBe(true);
  expect(v19View.gameState?.solidResourceVersion).toBe(1);
  const v20 = createReplayGame({ version: 20, seed: SEED,
    mode: 'random-map', civilizations: { 1: 'open', 2: 'open' } });
  const v20View = new MatchView();
  v20View.apply({ type: 'snapshot', snapshot: snapshot(checksumState(v20), 0) });
  expect(v20View.summary().viewError).toBeUndefined();
  expect(v20View.summary().verified).toBe(true);
  expect(v20View.gameState?.solidResourceVersion).toBe(2);
  const modernView = new MatchView();
  modernView.apply({ type: 'snapshot', snapshot: snapshot(checksumState(modern), 0) });
  expect(modernView.summary().viewError).toBeUndefined();
  expect(modernView.summary().verified).toBe(true);
  expect(modernView.gameState?.solidResourceVersion).toBe(3);
});
