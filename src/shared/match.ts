import { applyCommand, stepGame } from '../sim/game';
import { launchHumanGame } from '../launch-game';
import { exampleAiCommands } from '../sim/ai';
import { observe } from '../sim/observe';
import { assertSeatInvariant, isOccupied } from '../sim/army-teams';
import { synchronizationHash } from './checksum';
import type { Command, GameMode, GameState, PlayerId } from '../sim/types';
import { DEFAULT_GAME_SPEED, type HostMessage, type MatchSettings } from './protocol';
import type { MatchSetup } from '../match-setup';
import type { LiveController } from './live-controller';

/** One trusted household match. Only this instance orders commands and ticks. */
export class SharedMatch {
  settings: MatchSettings = { paused: false, speed: DEFAULT_GAME_SPEED, generation: 0 };
  humanTwo = false;
  private pending: { player: PlayerId; command: Command; reject: (reason: string) => void }[] = [];
  constructor(public state: GameState, public setup?: MatchSetup, readonly liveController?: LiveController) {
    // The live strategy and its wire contract are still strictly legacy P2.
    assertSeatInvariant(state, !!liveController);
  }

  enqueue(player: PlayerId, command: Command, reject: (reason: string) => void): void {
    if (player === 2 && this.liveController) { reject('Player 2 is controlled by a live agent'); return; }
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
    if (this.liveController) {
      // Configuration owns P2 even when the controller is failed or stopped.
      for (const command of this.liveController.dequeueCommands(this.state.tick, this.settings.generation)) {
        const result = applyCommand(this.state, command);
        if (result.ok) commands.push(command);
        else this.liveController.recordRejection(this.state.tick, command, result.reason ?? 'Order refused');
      }
    } else if (!this.humanTwo && this.state.tick % 10 === 0) {
      for (const command of exampleAiCommands(observe(this.state, 2))) {
        if (applyCommand(this.state, command).ok) commands.push(command);
      }
    }
    stepGame(this.state);
    return {
      type: 'tick', tick: this.state.tick, commands, settings: this.settings,
      hash: this.state.tick % 100 === 0 ? synchronizationHash(this.state) : undefined,
    };
  }

  restart(seed: number, map: string, civilizations = { 1: this.state.players[1].civilization, 2: this.state.players[2].civilization },
    mode: GameMode = this.state.mode ?? 'random-map', populationLimit = this.state.populationLimit,
    wonderVictory = this.state.wonderVictory, randomSeed?: true): void {
    // Finish generation before touching live work, pending orders or setup.
    const next = launchHumanGame({ map, seed, civilizations, ...(randomSeed ? { randomSeed } : {}),
      ...(mode === 'regicide' ? { mode } : {}), ...(populationLimit !== undefined ? { populationLimit } : {}),
      ...(wonderVictory ? { wonderVictory: true } : {}) }, this.state.rules, this.liveController ? [1] : [1, 2]);
    this.liveController?.reset(this.settings.generation + 1);
    this.state = next.state;
    this.setup = next.setup;
    this.pending = [];
    this.settings = { ...this.settings, paused: false, generation: this.settings.generation + 1 };
  }
}
