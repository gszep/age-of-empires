import { applyCommand, stepGame } from '../sim/game';
import { humanSeatsForLive, launchHumanGame } from '../launch-game';
import { exampleAiCommands } from '../sim/ai';
import { assignTeamRoles, coopAiCommands, type CoopAiRole } from '../sim/ai-roles';
import { compileBattleAccountToGame, type BattleAccountSpec } from '../sim/battle-account';
import { applyScenarioDifficulty, type CampaignDifficulty } from '../sim/historical-scenarios';
import { observe } from '../sim/observe';
import { assertSeatInvariant, isOccupied, occupiedSeats, playerFor } from '../sim/army-teams';
import { synchronizationHash } from './checksum';
import { PLAYER_IDS, type Command, type GameMode, type GameState, type PlayerId } from '../sim/types';
import {
  DEFAULT_GAME_SPEED,
  TICK_HISTORY_LIMIT,
  type HostMessage,
  type MatchSettings,
  type TickHostMessage,
} from './protocol';
import type { MatchSetup } from '../match-setup';
import type { LiveController } from './live-controller';

export type LiveControllerMap = Partial<Record<PlayerId, LiveController>>;

function isSingleController(value: LiveController | LiveControllerMap): value is LiveController {
  return typeof (value as LiveController).dequeueCommands === 'function';
}

function normalizeLiveControllers(input?: LiveController | LiveControllerMap): LiveControllerMap {
  if (!input) return {};
  if (isSingleController(input)) return { 2: input };
  const map: LiveControllerMap = {};
  for (const seat of PLAYER_IDS) {
    if (input[seat]) map[seat] = input[seat];
  }
  return map;
}

/** One trusted household match. Only this instance orders commands and ticks. */
export class SharedMatch {
  settings: MatchSettings = { paused: false, speed: DEFAULT_GAME_SPEED, generation: 0 };
  humanTwo = false;
  /**
   * Optional opt-in safety fallback: when `true`, if a live-controlled seat's
   * `LiveController` is stopped or terminally failed, `SharedMatch.advance()`
   * falls back to built-in `coopAiCommands` / `exampleAiCommands` for that seat
   * instead of leaving it frozen. Defaults to `false` to preserve strict
   * live-seat reservation for tests and opt-in host policy (#461).
   */
  fallbackAiOnLiveFailure = false;
  readonly liveControllers: LiveControllerMap;
  readonly liveController?: LiveController;
  private aiRoles: ReadonlyMap<PlayerId, CoopAiRole> = new Map();
  private pending: { player: PlayerId; command: Command; reject: (reason: string) => void }[] = [];
  // Bounded rolling ring buffer of recent authoritative ticks for tiny command-log catch-up (#443).
  private readonly history: (TickHostMessage | undefined)[] = new Array(TICK_HISTORY_LIMIT);
  private historyHead = 0;
  private historyCount = 0;
  private historyGeneration = -1;

  constructor(
    public state: GameState,
    public setup?: MatchSetup,
    live?: LiveController | LiveControllerMap,
    options?: { fallbackAiOnLiveFailure?: boolean },
  ) {
    this.liveControllers = normalizeLiveControllers(live);
    this.liveController = this.liveControllers[2];
    if (options?.fallbackAiOnLiveFailure === true) this.fallbackAiOnLiveFailure = true;
    const legacySingleP2 = Boolean(live && isSingleController(live) && !isOccupied(state, 2));
    assertSeatInvariant(state, legacySingleP2);
    this.refreshRoles();
  }

  private refreshRoles(): void {
    if (!this.state.armies && occupiedSeats(this.state).length <= 2) {
      this.aiRoles = new Map();
      return;
    }
    this.aiRoles = new Map<PlayerId, CoopAiRole>([
      ...assignTeamRoles(this.state, 1),
      ...assignTeamRoles(this.state, 2),
    ]);
  }

  /** Reset the rolling tick catch-up ring buffer (called on restart or state handover). */
  clearHistory(): void {
    this.history.fill(undefined);
    this.historyHead = 0;
    this.historyCount = 0;
    this.historyGeneration = this.settings.generation;
  }

  /** Number of recent ticks currently retained for command-log catch-up. */
  get historyLength(): number {
    return this.historyCount;
  }

  /**
   * Return the exact contiguous authoritative ticks `(fromTick, currentTick]`
   * if the rolling ring buffer covers them for `generation`, or `undefined`
   * when a snapshot resync is required.
   */
  ticksSince(fromTick: number, generation: number): TickHostMessage[] | undefined {
    if (generation !== this.settings.generation) return undefined;
    if (!Number.isInteger(fromTick) || fromTick < 0 || fromTick > this.state.tick) return undefined;
    if (fromTick === this.state.tick) return [];
    const needed = this.state.tick - fromTick;
    if (needed > this.historyCount || this.historyGeneration !== generation) return undefined;
    const out = new Array<TickHostMessage>(needed);
    let idx = (this.historyHead - needed + TICK_HISTORY_LIMIT) % TICK_HISTORY_LIMIT;
    for (let i = 0; i < needed; i++) {
      const entry = this.history[idx];
      if (!entry || entry.tick !== fromTick + 1 + i || entry.settings.generation !== generation) {
        return undefined;
      }
      out[i] = entry;
      idx = (idx + 1) % TICK_HISTORY_LIMIT;
    }
    return out;
  }

  private recordTick(message: TickHostMessage): void {
    if (this.historyGeneration !== message.settings.generation) {
      this.history.fill(undefined);
      this.historyHead = 0;
      this.historyCount = 0;
      this.historyGeneration = message.settings.generation;
    }
    this.history[this.historyHead] = message;
    this.historyHead = (this.historyHead + 1) % TICK_HISTORY_LIMIT;
    if (this.historyCount < TICK_HISTORY_LIMIT) this.historyCount++;
  }

  controlledSeats(): PlayerId[] {
    return PLAYER_IDS.filter(seat => Boolean(this.liveControllers[seat]));
  }

  enqueue(player: PlayerId, command: Command, reject: (reason: string) => void): void {
    if (this.liveControllers[player]) {
      reject(`Player ${player} is controlled by a live agent`);
      return;
    }
    if (command.player !== player) { reject('This order belongs to the other player'); return; }
    if (!isOccupied(this.state, player) || ('recipient' in command && !isOccupied(this.state, command.recipient))) {
      reject('unknown player'); return;
    }
    this.pending.push({ player, command, reject });
  }

  snapshot(): HostMessage {
    return { type: 'snapshot', state: this.state, settings: this.settings, setup: this.setup };
  }

  advance(): TickHostMessage {
    const commands: Command[] = [];
    for (const entry of this.pending.splice(0)) {
      const result = applyCommand(this.state, entry.command);
      if (result.ok) commands.push(entry.command);
      else entry.reject(result.reason ?? 'Order refused');
    }
    const controlled = this.controlledSeats().filter(seat => isOccupied(this.state, seat));
    if (controlled.length > 0) {
      // Configuration owns each live seat even when its controller is failed or stopped.
      for (const seat of controlled) {
        const controller = this.liveControllers[seat]!;
        for (const command of controller.dequeueCommands(this.state.tick, this.settings.generation)) {
          const result = applyCommand(this.state, command);
          if (result.ok) commands.push(command);
          else controller.recordRejection(this.state.tick, command, result.reason ?? 'Order refused');
        }
      }
    }
    const seats = occupiedSeats(this.state);
    const liveSeatUnavailable = (seat: PlayerId): boolean => {
      const controller = this.liveControllers[seat];
      return Boolean(controller && this.fallbackAiOnLiveFailure && (controller.isStopped || controller.isFailed));
    };
    if (seats.length > 2 || this.state.armies) {
      // Multi-seat shared team/co-op match (e.g. 2v1, 2v2, 2v3, 3v2):
      // Any seat with an active LiveController is driven exclusively by that controller;
      // non-LLM AI seats (and stopped/failed live seats when fallbackAiOnLiveFailure is enabled)
      // run coordinated co-op AI roles in authoritative lockstep, staggered across distinct
      // modulo-10 ticks so at most one built-in AI seat runs on any single tick
      // (and none collide with the tick % 100 === 0 hash tick).
      for (const seat of seats) {
        if (this.liveControllers[seat] && !liveSeatUnavailable(seat)) continue;
        if (seat === 1) continue;
        if (seat === 2 && this.humanTwo) continue;
        if ((this.state.tick + seat * 3) % 10 !== 0) continue;
        if (this.aiRoles.size === 0) this.refreshRoles();
        for (const command of coopAiCommands(observe(this.state, seat), { role: this.aiRoles.get(seat) })) {
          if (applyCommand(this.state, command).ok) commands.push(command);
        }
      }
    } else if (this.state.tick % 10 === 0 && !this.humanTwo && (controlled.length === 0 || liveSeatUnavailable(2))) {
      for (const command of exampleAiCommands(observe(this.state, 2))) {
        if (applyCommand(this.state, command).ok) commands.push(command);
      }
    }
    stepGame(this.state);
    // Snapshot settings per tick so later pause/speed mutations never rewrite history entries.
    const message: TickHostMessage = {
      type: 'tick',
      tick: this.state.tick,
      commands,
      settings: { ...this.settings },
      hash: this.state.tick % 100 === 0 ? synchronizationHash(this.state) : undefined,
    };
    this.recordTick(message);
    return message;
  }

  restart(seed: number, map: string, civilizations = { 1: playerFor(this.state, 1).civilization, 2: playerFor(this.state, 2).civilization },
    mode: GameMode = this.state.mode ?? 'random-map', populationLimit = this.state.populationLimit,
    wonderVictory = this.state.wonderVictory, randomSeed?: true): void {
    const humanSeats = humanSeatsForLive(this.controlledSeats());
    // Finish generation before touching live work, pending orders or setup.
    const next = launchHumanGame({ map, seed, civilizations, ...(randomSeed ? { randomSeed } : {}),
      ...(mode === 'regicide' ? { mode } : {}), ...(populationLimit !== undefined ? { populationLimit } : {}),
      ...(wonderVictory ? { wonderVictory: true } : {}) }, this.state.rules, humanSeats);
    for (const seat of PLAYER_IDS) this.liveControllers[seat]?.reset(this.settings.generation + 1);
    this.state = next.state;
    this.setup = next.setup;
    this.refreshRoles();
    this.pending = [];
    this.settings = { ...this.settings, paused: false, generation: this.settings.generation + 1 };
    this.clearHistory();
  }

  /** Launch a validated 2–5 seat co-op campaign or 3v2/2v3 battle account in shared lockstep. */
  restartCampaign(
    account: BattleAccountSpec,
    difficulty: CampaignDifficulty = 'standard',
    seed?: number,
    populationLimit?: number,
  ): void {
    const usedSeed = seed ?? account.defaultSeed;
    const compiled = compileBattleAccountToGame(account, {
      seed: usedSeed,
      rules: this.state.rules,
      fallbackCiv: true,
      ...(populationLimit !== undefined ? { populationLimit } : {}),
    });
    applyScenarioDifficulty(compiled.state, difficulty, 1);
    if (!this.liveControllers[1]) playerFor(compiled.state, 1).autoReseedFarms = true;
    if (isOccupied(compiled.state, 2) && !this.liveControllers[2]) playerFor(compiled.state, 2).autoReseedFarms = true;
    for (const seat of PLAYER_IDS) this.liveControllers[seat]?.reset(this.settings.generation + 1);
    this.state = compiled.state;
    this.setup = {
      map: account.map,
      seed: usedSeed,
      ...(compiled.state.populationLimit !== undefined ? { populationLimit: compiled.state.populationLimit } : {}),
    };
    this.refreshRoles();
    this.pending = [];
    this.settings = { ...this.settings, paused: false, generation: this.settings.generation + 1 };
    this.clearHistory();
  }
}
