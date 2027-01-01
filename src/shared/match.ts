import { applyCommand, stepGame } from '../sim/game';
import { humanSeatsForLive, launchHumanGame } from '../launch-game';
import { exampleAiCommands } from '../sim/ai';
import { assignTeamRoles, coopAiCommands, type CoopAiRole } from '../sim/ai-roles';
import { compileBattleAccountToGame, type BattleAccountSpec } from '../sim/battle-account';
import { applyScenarioDifficulty, type CampaignDifficulty } from '../sim/historical-scenarios';
import { observe } from '../sim/observe';
import { assertSeatInvariant, isOccupied, occupiedSeats, playerFor } from '../sim/army-teams';
import { synchronizationHash } from './checksum';
import type { Command, GameMode, GameState, PlayerId } from '../sim/types';
import { DEFAULT_GAME_SPEED, type HostMessage, type MatchSettings } from './protocol';
import type { MatchSetup } from '../match-setup';
import type { LiveController } from './live-controller';

export type LiveControllerMap = Partial<Record<1 | 2, LiveController>>;

function isSingleController(value: LiveController | LiveControllerMap): value is LiveController {
  return typeof (value as LiveController).dequeueCommands === 'function';
}

function normalizeLiveControllers(input?: LiveController | LiveControllerMap): LiveControllerMap {
  if (!input) return {};
  if (isSingleController(input)) return { 2: input };
  const map: LiveControllerMap = {};
  if (input[1]) map[1] = input[1];
  if (input[2]) map[2] = input[2];
  return map;
}

/** One trusted household match. Only this instance orders commands and ticks. */
export class SharedMatch {
  settings: MatchSettings = { paused: false, speed: DEFAULT_GAME_SPEED, generation: 0 };
  humanTwo = false;
  readonly liveControllers: LiveControllerMap;
  readonly liveController?: LiveController;
  private aiRoles: ReadonlyMap<PlayerId, CoopAiRole> = new Map();
  private pending: { player: PlayerId; command: Command; reject: (reason: string) => void }[] = [];
  constructor(public state: GameState, public setup?: MatchSetup, live?: LiveController | LiveControllerMap) {
    this.liveControllers = normalizeLiveControllers(live);
    this.liveController = this.liveControllers[2];
    const hasLiveSeat = Boolean(this.liveControllers[1] || this.liveControllers[2]);
    assertSeatInvariant(state, hasLiveSeat);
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

  controlledSeats(): (1 | 2)[] {
    return ([1, 2] as const).filter(seat => Boolean(this.liveControllers[seat]));
  }

  enqueue(player: PlayerId, command: Command, reject: (reason: string) => void): void {
    if ((player === 1 || player === 2) && this.liveControllers[player]) {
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

  advance(): HostMessage {
    const commands: Command[] = [];
    for (const entry of this.pending.splice(0)) {
      const result = applyCommand(this.state, entry.command);
      if (result.ok) commands.push(entry.command);
      else entry.reject(result.reason ?? 'Order refused');
    }
    const controlled = this.controlledSeats();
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
    if (this.state.tick % 10 === 0) {
      const seats = occupiedSeats(this.state);
      if (seats.length > 2 || this.state.armies) {
        // Multi-seat shared team/co-op match (e.g. 2v1, 2v2, 2v3, 3v2):
        // Seat 1 is host human, Seat 2 is guest human once joined, and seats 3..5
        // run coordinated co-op AI roles in authoritative lockstep.
        if (this.aiRoles.size === 0) this.refreshRoles();
        for (const seat of seats) {
          if (seat === 1) continue;
          if (seat === 2 && (this.humanTwo || this.liveControllers[2])) continue;
          for (const command of coopAiCommands(observe(this.state, seat), { role: this.aiRoles.get(seat) })) {
            if (applyCommand(this.state, command).ok) commands.push(command);
          }
        }
      } else if (controlled.length === 0 && !this.humanTwo) {
        for (const command of exampleAiCommands(observe(this.state, 2))) {
          if (applyCommand(this.state, command).ok) commands.push(command);
        }
      }
    }
    stepGame(this.state);
    return {
      type: 'tick', tick: this.state.tick, commands, settings: this.settings,
      hash: this.state.tick % 100 === 0 ? synchronizationHash(this.state) : undefined,
    };
  }

  restart(seed: number, map: string, civilizations = { 1: playerFor(this.state, 1).civilization, 2: playerFor(this.state, 2).civilization },
    mode: GameMode = this.state.mode ?? 'random-map', populationLimit = this.state.populationLimit,
    wonderVictory = this.state.wonderVictory, randomSeed?: true): void {
    const humanSeats = humanSeatsForLive(this.controlledSeats());
    // Finish generation before touching live work, pending orders or setup.
    const next = launchHumanGame({ map, seed, civilizations, ...(randomSeed ? { randomSeed } : {}),
      ...(mode === 'regicide' ? { mode } : {}), ...(populationLimit !== undefined ? { populationLimit } : {}),
      ...(wonderVictory ? { wonderVictory: true } : {}) }, this.state.rules, humanSeats);
    for (const seat of [1, 2] as const) this.liveControllers[seat]?.reset(this.settings.generation + 1);
    this.state = next.state;
    this.setup = next.setup;
    this.refreshRoles();
    this.pending = [];
    this.settings = { ...this.settings, paused: false, generation: this.settings.generation + 1 };
  }

  /** Launch a validated 2–5 seat co-op campaign or 3v2/2v3 battle account in shared lockstep. */
  restartCampaign(account: BattleAccountSpec, difficulty: CampaignDifficulty = 'standard', seed?: number): void {
    const usedSeed = seed ?? account.defaultSeed;
    const compiled = compileBattleAccountToGame(account, {
      seed: usedSeed,
      rules: this.state.rules,
      fallbackCiv: true,
    });
    applyScenarioDifficulty(compiled.state, difficulty, 1);
    playerFor(compiled.state, 1).autoReseedFarms = true;
    if (isOccupied(compiled.state, 2)) playerFor(compiled.state, 2).autoReseedFarms = true;
    for (const seat of [1, 2] as const) this.liveControllers[seat]?.reset(this.settings.generation + 1);
    this.state = compiled.state;
    this.setup = {
      map: account.map,
      seed: usedSeed,
      ...(compiled.state.populationLimit !== undefined ? { populationLimit: compiled.state.populationLimit } : {}),
    };
    this.refreshRoles();
    this.pending = [];
    this.settings = { ...this.settings, paused: false, generation: this.settings.generation + 1 };
  }
}
