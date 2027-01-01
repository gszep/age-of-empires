import { applyCommand, createGame, gameTimeSeconds, stepGame } from '../sim/game';
import { FALLBACK_RULES, TICK_SECONDS, type GameRules } from '../sim/data';
import { checksumState } from '../sim/checksum';
import { createReplayGame, validRecordedMapgen } from '../sim/replay';
import { MATCH_FORMAT_VERSION } from '../protocol/types';
import { matchOver } from '../sim/regicide';
import { validRecordedMode } from '../match-setup';
import { launchGame } from '../launch-game';
import { validPopulationLimit } from '../sim/population';
import { validWonderVictory } from '../sim/wonder';
import { describeObservation, observe } from '../sim/observe';
import type { Command, PlayerId, SeatMap } from '../sim/types';
import { occupiedSeats, seatRecords, seatValue, playerFor } from '../sim/army-teams';
import type { MatchConfig, MatchRecord, MatchResult, RejectedCommand, StrategyInputMessage } from '../protocol/types';

export const CHECKSUM_INTERVAL_TICKS = 100;

export interface Strategy {
  /** Receive one observation message; return commands to apply now. */
  decide(input: StrategyInputMessage): Promise<Command[]> | Command[];
  stop?(): void | Promise<void>;
  /** Physical work started by prior decisions has settled. Required when
   * decide/stop can finish before underlying work (e.g. an abort race).
   * Without this hook, decide settlement must mean that work is settled.
   * This is not cancellation: call stop first when retiring a strategy.
   */
  drain?(): Promise<void>;
}

/**
 * Everything needed to rebuild the match world deterministically: the exact
 * `createGame` recipe plus the cadence, and a checksum of the freshly created
 * state so a viewer can verify its rebuild before applying any command.
 */
export interface MatchStart {
  /** Absent in pre-v4 spectator recipes: those launched with generation3,
   * unlike old MatchRecord formats, which have their own historical dispatch. */
  mapgenVersion?: 0 | 1 | 2 | 3 | 4 | 5;
  seed: number;
  civilizations: { 1: string; 2: string };
  map: string;
  mode: import('../sim/types').GameMode;
  decideIntervalSeconds: number;
  maxTimeSeconds: number;
  populationLimit?: number;
  wonderVictory?: boolean;
  rulesOrigin: GameRules['origin'];
  initialChecksum: string;
}

/** One decision lifecycle step for a player's strategy. */
export interface MatchDecisionEvent {
  player: PlayerId;
  phase: 'begin' | 'end' | 'fail';
  tick: number;
  time: number;
  /** Present on 'end'. */
  commands?: number;
  /** Present on 'fail'; generic, with no strategy payload. */
  error?: string;
}

/**
 * Additive live-match hooks (#352): optional observations sufficient for
 * snapshot-plus-tick spectator replay, plus an explicit external abort
 * signal. With no hooks the runner behaves exactly as before.
 */
export interface MatchHooks {
  /** Called once after the game state is created, before any decision. */
  onInit?(start: MatchStart): void;
  /** Called for each recorded command, at the moment it enters the record. */
  onCommand?(entry: { tick: number; command: Command }): void;
  /** Called after each simulated tick. */
  onTick?(progress: { tick: number; timeSeconds: number }): void;
  /** Called around each strategy decision. */
  onDecision?(event: MatchDecisionEvent): void;
  /**
   * External abort: the match stops promptly (a blocked decision is
   * abandoned), strategies are stopped, and the partial record returned is
   * still a valid replayable prefix.
   */
  signal?: AbortSignal;
}

const DECIDE_ABORTED = Symbol('decision-aborted-by-match-signal');

/**
 * Await a decision, abandoning it if the match signal aborts first. The
 * abandoned promise keeps handlers attached so its eventual settlement can
 * never surface as an unhandled rejection; only an abort swallows its result.
 */
async function decideWithAbort(
  decide: Promise<Command[]> | Command[],
  signal: AbortSignal | undefined,
): Promise<Command[] | typeof DECIDE_ABORTED> {
  const pending = Promise.resolve(decide);
  if (!signal) return pending;
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      pending.then(() => {}, () => {});
      resolve(DECIDE_ABORTED);
      return;
    }
    const onAbort = () => resolve(DECIDE_ABORTED);
    signal.addEventListener('abort', onAbort, { once: true });
    pending.then(
      commands => {
        signal.removeEventListener('abort', onAbort);
        if (!signal.aborted) resolve(commands);
      },
      error => {
        signal.removeEventListener('abort', onAbort);
        if (!signal.aborted) reject(error);
      },
    );
  });
}

export async function runMatch(
  config: MatchConfig,
  strategies: SeatMap<Strategy>,
  rules: GameRules = FALLBACK_RULES,
  hooks: MatchHooks = {},
): Promise<{ result: MatchResult; record: MatchRecord }> {
  return prepareMatch(config, rules)(strategies, hooks);
}

/** Build once, before arming a live agent or spawning a subprocess. The
 * recording and initial view must both use the seed that actually worked. */
export function prepareMatch(config: MatchConfig, rules: GameRules, randomSeed?: true) {
  if (!Number.isInteger(config.version) || config.version < 1 || config.version > MATCH_FORMAT_VERSION) throw new Error('unknown match format');
  if (config.version === 1 && config.mode !== undefined) throw new Error('game mode requires match format v2');
  if (config.version === 1 && config.populationLimit !== undefined) throw new Error('population limit requires match format v2');
  if (config.version === 1 && config.wonderVictory !== undefined) throw new Error('Wonder victory requires match format v2');
  // Config versions describe accepted launch input, not historical simulation:
  // new runs always write the current recording version (including its map).
  // A recorded match must never out-write its own wire format, though: Arabia
  // v5's marker only becomes recordable at format 18 (Batch 12 lands first),
  // so until then a recorded default-Arabia match deals generation 1, whose
  // marker-less records stay replayable at every format. New games and human
  // launches are unaffected, and the cap is inert once the format reaches 18.
  const recordableGeneration = (config.map ?? 'arabia') === 'arabia' && MATCH_FORMAT_VERSION < 18 ? 1 : undefined;
  const { state, setup } = launchGame({ ...config, map: config.map ?? 'arabia', randomSeed }, rules, recordableGeneration);
  const resolved = { ...config, seed: setup.seed };
  let started = false;
  return (strategies: SeatMap<Strategy>, hooks: MatchHooks = {}) => {
    if (started) throw new Error('match already started');
    started = true;
    return playMatch(resolved, state, strategies, hooks);
  };
}

async function playMatch(config: MatchConfig, state: ReturnType<typeof createGame>,
  strategies: SeatMap<Strategy>, hooks: MatchHooks) {
  const rules = state.rules;
  const maxTime = config.maxTimeSeconds ?? 1800;
  const decideInterval = config.decideIntervalSeconds ?? 0.5;
  const rejectedCommands: RejectedCommand[] = [];
  const seats = occupiedSeats(state);
  for (const player of seats) seatValue(strategies, player);
  const pendingRejections = seatRecords(seats, (): RejectedCommand[] => []);
  const recordedCommands: MatchRecord['commands'] = [];
  const checksums: MatchRecord['checksums'] = [];

  const stepsPerDecision = Math.max(1, Math.round(decideInterval / TICK_SECONDS));
  let aborted = false;
  try {
    hooks.onInit?.({
      mapgenVersion: state.mapgenVersion ?? 0,
      seed: config.seed,
      civilizations: { 1: playerFor(state, 1).civilization, 2: playerFor(state, 2).civilization },
      map: config.map ?? 'arabia',
      mode: config.mode ?? 'random-map',
      decideIntervalSeconds: decideInterval,
      maxTimeSeconds: maxTime,
      ...(config.populationLimit !== undefined ? { populationLimit: config.populationLimit } : {}),
      ...(config.wonderVictory !== undefined ? { wonderVictory: config.wonderVictory } : {}),
      rulesOrigin: rules.origin,
      initialChecksum: checksumState(state),
    });
    while (!matchOver(state) && gameTimeSeconds(state) < maxTime - 1e-9) {
      if (hooks.signal?.aborted) {
        aborted = true;
        break;
      }
      if (state.tick % stepsPerDecision === 0) {
        for (const player of seats) {
          if (hooks.signal?.aborted) { aborted = true; break; }
          const time = gameTimeSeconds(state);
          const observation = observe(state, player);
          const input: StrategyInputMessage = {
            type: 'observation',
            observation,
            text: describeObservation(observation),
            rejected: seatValue(pendingRejections, player),
          };
          pendingRejections[player] = [];
          hooks.onDecision?.({ player, phase: 'begin', tick: state.tick, time });
          if (hooks.signal?.aborted) {
            aborted = true;
            hooks.onDecision?.({ player, phase: 'fail', tick: state.tick, time, error: 'match aborted' });
            break;
          }
          let commands: Command[] | typeof DECIDE_ABORTED;
          try {
            commands = await decideWithAbort(seatValue(strategies, player).decide(input), hooks.signal);
          } catch (error) {
            hooks.onDecision?.({ player, phase: 'fail', tick: state.tick, time, error: 'strategy decision failed' });
            throw error;
          }
          if (commands === DECIDE_ABORTED) {
            aborted = true;
            hooks.onDecision?.({ player, phase: 'fail', tick: state.tick, time, error: 'match aborted' });
            break;
          }
          hooks.onDecision?.({ player, phase: 'end', tick: state.tick, time, commands: commands.length });
          if (hooks.signal?.aborted) { aborted = true; break; }
          for (const command of commands) {
            if (command.player !== player) {
              pendingRejections[player].push({ time: gameTimeSeconds(state), player, reason: 'command for another player', command });
              continue;
            }
            recordedCommands.push({ tick: state.tick, command });
            hooks.onCommand?.(structuredClone({ tick: state.tick, command }));
            const result = applyCommand(state, command);
            if (!result.ok) pendingRejections[player].push({ time: gameTimeSeconds(state), player, reason: result.reason, command });
          }
          rejectedCommands.push(...pendingRejections[player]);
        }
      }
      if (aborted) break;
      stepGame(state);
      if (state.tick % CHECKSUM_INTERVAL_TICKS === 0 || matchOver(state)) {
        checksums.push({ tick: state.tick, hash: checksumState(state) });
      }
      hooks.onTick?.({ tick: state.tick, timeSeconds: gameTimeSeconds(state) });
      // Await only ever reaches the microtask queue, so a long match is one
      // unbroken block of CPU to the event loop -- and under vitest that
      // starves the worker's RPC until the run is flagged failed with every
      // test green. A real yield every ~100 sim-seconds costs nothing.
      if (state.tick % 2048 === 0) await new Promise(resolve => setImmediate(resolve));
    }
  } finally {
    await Promise.all(seats.map(player => Promise.resolve().then(() => seatValue(strategies, player).stop?.())));
  }

  const result: MatchResult = {
    version: MATCH_FORMAT_VERSION,
    mode: config.mode ?? 'random-map',
    seed: config.seed,
    timeSeconds: Math.round(gameTimeSeconds(state) * 100) / 100,
    players: {
      1: summary(state, 1),
      2: summary(state, 2),
    },
    rejectedCommands,
  };
  if (state.winner) result.winner = state.winner;
  if (state.draw) result.draw = true;
  const record: MatchRecord = {
    ...(state.mapgenVersion === 4 || state.mapgenVersion === 5 ? { mapgenVersion: state.mapgenVersion } : {}),
    ...(config.wonderVictory !== undefined ? { wonderVictory: config.wonderVictory } : {}),
    ...(config.populationLimit !== undefined ? { populationLimit: config.populationLimit } : {}),
    version: MATCH_FORMAT_VERSION,
    seed: config.seed,
    rulesOrigin: rules.origin,
    civilizations: { 1: playerFor(state, 1).civilization, 2: playerFor(state, 2).civilization },
    ...(config.map && config.map !== 'arabia' ? { map: config.map } : {}),
    mode: config.mode ?? 'random-map',
    decideIntervalSeconds: decideInterval,
    maxTimeSeconds: maxTime,
    commands: recordedCommands,
    checksums,
    result,
  };
  return { result, record };
}

export interface ReplayOutcome {
  ok: boolean;
  mismatchTick?: number;
  expected?: string;
  actual?: string;
  checked: number;
}

/** Re-run a recorded command stream and verify the periodic checksums. */
export function replayRecord(
  record: MatchRecord,
  rules: GameRules = FALLBACK_RULES,
  onTick?: (state: ReturnType<typeof createGame>) => void,
): ReplayOutcome {
  if (!validRecordedMode(record.version, record.mode)) return { ok: false, checked: 0, expected: 'valid record version/mode', actual: `${record.version}/${record.mode}` };
  if (!validRecordedMapgen(record)) return { ok: false, checked: 0, expected: 'valid map generation', actual: String(record.mapgenVersion) };
  if (!validPopulationLimit(record.populationLimit) || (record.version === 1 && record.populationLimit !== undefined)) {
    return { ok: false, checked: 0, expected: 'valid population limit', actual: String(record.populationLimit) };
  }
  if (!validWonderVictory(record.wonderVictory) || (record.version === 1 && record.wonderVictory !== undefined)) {
    return { ok: false, checked: 0, expected: 'valid Wonder victory setting', actual: String(record.wonderVictory) };
  }
  const state = createReplayGame(record, rules);
  const commands = [...record.commands];
  const checksums = new Map(record.checksums.map(entry => [entry.tick, entry.hash]));
  const lastTick = record.checksums.at(-1)?.tick ?? 0;
  let checked = 0;
  while (state.tick < lastTick) {
    if (matchOver(state)) return { ok: false, mismatchTick: state.tick, expected: 'more ticks', actual: 'match ended', checked };
    while (commands.length && commands[0].tick === state.tick) {
      applyCommand(state, commands.shift()!.command);
    }
    stepGame(state);
    onTick?.(state);
    const expected = checksums.get(state.tick);
    if (expected !== undefined) {
      const actual = checksumState(state);
      checked++;
      if (actual !== expected) {
        return { ok: false, mismatchTick: state.tick, expected, actual, checked };
      }
    }
  }
  return { ok: true, checked };
}

function summary(state: ReturnType<typeof createGame>, player: PlayerId) {
  return {
    food: playerFor(state, player).food,
    wood: playerFor(state, player).wood,
    gold: playerFor(state, player).gold,
    stone: playerFor(state, player).stone,
    population: playerFor(state, player).population,
    entities: state.entities.filter(e => e.owner === player).length,
    age: playerFor(state, player).age,
    researched: [...playerFor(state, player).researched],
  };
}
