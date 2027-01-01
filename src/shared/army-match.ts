/**
 * Opt-in in-memory authoritative army match driver (#374, T3a): the
 * smallest complete five-seat game built only from shipped pieces. A
 * canonical parsed roster launches one `createArmyGame` flat state; every
 * live-model seat gets its own `LiveController` over an injected strategy.
 * No new server, wire or record schema: this module exists so a caller can
 * exercise the whole authoritative loop in memory.
 *
 * Ownership rules, carried from the live P2 path and now per seat:
 * - The state is the only authority. Only `applyCommand`/`stepGame` mutate
 *   it, and every command is applied exactly once per tick, in one stable
 *   order: human submissions in arrival order, then model seats ascending.
 * - A strategy never receives the state, the roster, credentials or another
 *   seat's view — only its own real `observe(state, seat)` message, which
 *   the controller clones before it crosses the strategy boundary.
 * - Command authority is checked twice per batch: the controller's scoped
 *   gate (`validateCommandForState` bound to its own seat) and
 *   `applyCommand` itself. A refused command's feedback returns to the seat
 *   that issued it, through that seat's controller only.
 * - Fog gate, before any apply: a command may only name entities the
 *   issuer's current view shows. Construction requires current
 *   sight of all possible blocker centres, even over empty ground. Hidden
 *   and missing references get the same refusal. Point movement is untouched.
 * - A stopped or failed model seat simply issues nothing; there is no
 *   builtin fallback for any seat, and every other seat keeps playing.
 * - A rejecting observer must never break the authoritative loop: callback
 *   failures are isolated, the remaining queue survives, and the tick
 *   still applies, steps and records.
 */
import { applyCommand, buildingFootprint, stepGame } from '../sim/game';
import { createArmyGame, type ArmyScenarioOptions, type ArmySeatSetup } from '../sim/army-scenario';
import { observe } from '../sim/observe';
import { assertSeatInvariant, isOccupied, isSeat, occupiedSeats } from '../sim/army-teams';
import { validateCommandForState } from '../protocol/validate';
import { LiveController, type LiveControllerStatus } from './live-controller';
import { synchronizationHash } from './checksum';
import { humanSeatIds, liveModelSeatIds, type ArmyId, type ParsedArmyRoster } from './army-roster';
import { FALLBACK_RULES, isAnimal, isBuilding, type GameRules } from '../sim/data';
import { rulesForPlayer } from '../sim/civilizations';
import { isEntityVisible, isTileVisible } from '../sim/visibility';
import type { Strategy } from '../headless/runner';
import type { StrategyInputMessage } from '../protocol/types';
import type { Command, GameState, PlayerId, Point } from '../sim/types';

/** This slice has no restart: one generation for the match's whole life. */
const GENERATION = 0;

/**
 * Static, identity-free refusal shared by every fog gate. A seat that
 * names an entity it cannot currently see — or that does not exist —
 * learns the same words, so nothing about the hidden world can be probed
 * and no engine diagnostic leaks through.
 */
export const ARMY_REFERENCE_REFUSED = 'reference is not in view';

/** Bound both orientations from the loaded rules, never the live occupants.
 * Gaia nodes use the root rules; buildings can come from any profile. */
function placementMargin(rules: GameRules): number {
  let margin = Math.max(...Object.values(rules.nodes).map(node => node.radius));
  for (const profile of [rules, ...Object.values(rules.civilizations ?? {})]) {
    for (const building of Object.values(profile.buildings)) {
      margin = Math.max(margin, building.radius, building.footprint?.x ?? 0, building.footprint?.y ?? 0);
    }
  }
  return margin;
}

/** Roster parsing already bounds army ids to 1..5; bind them to the seat
 * union once, fail-closed, at the only place they cross into the state. */
function asSeat(id: ArmyId): PlayerId {
  if (!isSeat(id)) throw new Error('roster army is not a command seat');
  return id;
}

/** Every numeric entity reference a command carries, in declaration order.
 * Recipient ids are seats, not entities: the roster publishes those. */
function referencedIds(command: Command): number[] {
  const ids: number[] = [];
  if ('entityIds' in command) ids.push(...command.entityIds);
  if ('builderIds' in command) ids.push(...command.builderIds);
  if ('targetId' in command && command.targetId !== undefined) ids.push(command.targetId);
  if ('buildingId' in command && command.buildingId !== undefined) ids.push(command.buildingId);
  if ('castleId' in command) ids.push(command.castleId);
  if ('marketId' in command) ids.push(command.marketId);
  return ids;
}

/** Match observe's live-entity filter, including gatherable carcasses. */
function referenceAdmissible(state: GameState, seat: PlayerId, id: number): boolean {
  const entity = state.entities.find(candidate => candidate.id === id);
  if (!entity || !isEntityVisible(state, seat, entity)) return false;
  return !entity.dead || ((entity.amount ?? 0) > 0 && isAnimal(entity.kind, rulesForPlayer(state, entity.owner)));
}

/** One tick's applied commands, in the exact order they were applied. */
export interface AppliedCommandBatch {
  readonly tick: number;
  readonly commands: readonly Command[];
}

export interface ArmyMatchOptions {
  /** Canonical parsed roster: the seats, teams and controllers to launch. */
  readonly roster: ParsedArmyRoster;
  /** One strategy per live-model seat. Injected here, never built inside:
   * the match hands each seat only its own observation messages. */
  readonly createStrategy: (seat: PlayerId) => Strategy;
  readonly seed?: number;
  readonly rules?: GameRules;
  /** Optional launch settings (#380), handed to `createArmyGame` unchanged.
   * Omitted keeps the default flat board, mode and population rules. */
  readonly scenario?: ArmyScenarioOptions;
  readonly timeoutMs?: number;
  readonly decisionIntervalMs?: number;
  readonly decisionIntervalTicks?: number;
  /** Per-seat controller telemetry; must never break the authoritative loop. */
  readonly onStatus?: (seat: PlayerId, status: LiveControllerStatus) => void;
}

/** One authoritative five-seat match over one flat `GameState`. */
export class ArmyMatch {
  readonly state: GameState;
  readonly seed: number;
  readonly rules: GameRules;
  /** Exact launch data the state was dealt from; enough to rebuild it. */
  readonly launchSeats: readonly ArmySeatSetup[];
  readonly humanSeats: readonly PlayerId[];
  readonly modelSeats: readonly PlayerId[];
  private readonly buildMargin: number;
  private readonly controllers = new Map<PlayerId, LiveController>();
  private readonly pending: { command: Command; reject: (reason: string) => void }[] = [];
  private readonly batches: AppliedCommandBatch[] = [];

  constructor(private readonly options: ArmyMatchOptions) {
    const roster = options.roster;
    this.seed = options.seed ?? 42;
    this.rules = options.rules ?? FALLBACK_RULES;
    this.buildMargin = placementMargin(this.rules);
    this.launchSeats = roster.seats.map(seat => ({ id: asSeat(seat.id), team: seat.team, civ: seat.civ }));
    this.humanSeats = humanSeatIds(roster).map(asSeat);
    this.modelSeats = liveModelSeatIds(roster).map(asSeat);
    this.state = createArmyGame(this.seed, this.rules, this.launchSeats, options.scenario);
    // Seat/invariant binding: the launched state must occupy exactly the
    // roster's seats, in the same order, with both halves of every seat.
    const occupied = occupiedSeats(this.state).join(',');
    const rosterIds = roster.seats.map(seat => seat.id).join(',');
    if (occupied !== rosterIds) throw new Error('roster seats do not match the launched state');
    assertSeatInvariant(this.state);
    for (const seat of this.modelSeats) {
      if (!isOccupied(this.state, seat)) throw new Error(`model seat ${seat} is not occupied`);
      this.controllers.set(seat, new LiveController({
        commandSeat: seat,
        // Scoped per-seat gate: the widened army command schema plus the
        // state's occupied seats, bound to this controller's own seat.
        validateCommand: command => command.player === seat && validateCommandForState(this.state, command),
        createStrategy: () => options.createStrategy(seat),
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        ...(options.decisionIntervalMs !== undefined ? { decisionIntervalMs: options.decisionIntervalMs } : {}),
        ...(options.decisionIntervalTicks !== undefined ? { decisionIntervalTicks: options.decisionIntervalTicks } : {}),
        ...(options.onStatus ? { onStatus: status => options.onStatus!(seat, status) } : {}),
      }));
    }
  }

  /** The only strategy input this match ever builds: the seat's real
   * fog-scoped observation. No state, roster or credentials cross. */
  inputFor(seat: PlayerId): StrategyInputMessage {
    return { type: 'observation', observation: observe(this.state, seat), text: `P${seat}`, rejected: [] };
  }

  /** Non-blocking decision requests for every model seat, ascending. Never
   * awaited by `advance()`: a pending decision delays no tick, and a seat
   * whose controller cannot request (stopped, failed, in flight) is skipped. */
  requestDecisions(): Promise<void>[] {
    return this.modelSeats.map(seat => this.controllers.get(seat)!.requestDecision(
      this.inputFor(seat), this.state.tick, GENERATION));
  }

  /** A human seat submits one order for the next tick. Fail-closed: model
   * seats, unknown seats, cross-seat commands and unknown recipients are
   * rejected through `reject`, never queued. A rejecting observer cannot
   * break the match: its failure is isolated here too. */
  submitHuman(seat: PlayerId, command: Command, reject: (reason: string) => void): void {
    if (!this.humanSeats.includes(seat) || !isOccupied(this.state, seat)) {
      ArmyMatch.refuse(reject, 'this seat is not commanded by a human'); return;
    }
    if (command?.player !== seat) { ArmyMatch.refuse(reject, 'this order belongs to another seat'); return; }
    if ('recipient' in command && !isOccupied(this.state, command.recipient)) {
      ArmyMatch.refuse(reject, 'unknown player'); return;
    }
    if ('to' in command && !isOccupied(this.state, command.to)) {
      ArmyMatch.refuse(reject, 'unknown player'); return;
    }
    // Never let an unknown kind skip the build gate and fall through to
    // placement in applyCommand. Use the same army schema as model seats.
    if (!validateCommandForState(this.state, command)) { ArmyMatch.refuse(reject, 'Invalid command'); return; }
    this.pending.push({ command: structuredClone(command), reject });
  }

  /** Sight is by centre tile, not footprint. Require the whole proposed
   * footprint plus a blocker margin in current team sight, clipped at the
   * map edge. This deliberately refuses clear sites near fog rather than
   * revealing occupancy via acceptance or which engine error wins. */
  private placementVisible(seat: PlayerId, target: Point, half: Point): boolean {
    const dx = half.x + this.buildMargin, dy = half.y + this.buildMargin;
    const minX = Math.max(0, Math.floor(target.x - dx));
    const minY = Math.max(0, Math.floor(target.y - dy));
    const maxX = Math.min(this.state.width - 1, Math.floor(target.x + dx));
    const maxY = Math.min(this.state.height - 1, Math.floor(target.y + dy));
    for (let y = minY; y <= maxY; y++) {
      for (let x = minX; x <= maxX; x++) {
        if (!isTileVisible(this.state, seat, x, y)) return false;
      }
    }
    return true;
  }

  /** Both paths check the issuer's current view immediately before apply. */
  private fogRefusal(command: Command): string | undefined {
    const seat = command.player;
    for (const id of referencedIds(command)) {
      if (!referenceAdmissible(this.state, seat, id)) return ARMY_REFERENCE_REFUSED;
    }
    if (command.kind === 'build' && isBuilding(command.building)
      && rulesForPlayer(this.state, seat).buildings[command.building]) {
      const half = buildingFootprint(this.state, command.building, command.orientation ?? 'x', seat);
      if (!this.placementVisible(seat, command.target, half)) return ARMY_REFERENCE_REFUSED;
    }
    return undefined;
  }

  /** A rejecting observer must never break the authoritative loop: its
   * failures are isolated, the remaining queue survives, and the tick
   * still applies, steps and records. */
  private static refuse(reject: (reason: string) => void, reason: string): void {
    try { reject(reason); } catch { /* observer only */ }
  }

  /** Every applied batch so far, in tick order — the exact commands and
   * stepGame cadence a replay needs to rebuild this match bit for bit. */
  get appliedBatches(): readonly AppliedCommandBatch[] { return this.batches; }

  /** One authoritative tick. Human submissions apply in arrival order, then
   * each model seat's single buffered batch in ascending seat order — every
   * command exactly once, and only after the fog gate admits its
   * references. There is no builtin fallback for any seat: a stopped or
   * failed model seat simply contributes nothing, and humans never get AI
   * orders. Rejections return to the issuing seat only, and a throwing
   * rejection callback loses nothing: the loop, the tick and the recorded
   * batch all survive it. */
  advance(): AppliedCommandBatch {
    const tick = this.state.tick;
    const applied: Command[] = [];
    for (const entry of this.pending.splice(0)) {
      const refusal = this.fogRefusal(entry.command);
      const result = refusal ? undefined : applyCommand(this.state, entry.command);
      if (result?.ok) applied.push(entry.command);
      else ArmyMatch.refuse(entry.reject, refusal ?? result?.reason ?? 'Order refused');
    }
    for (const seat of this.modelSeats) {
      const controller = this.controllers.get(seat)!;
      // Configuration owns this seat even when the controller failed or stopped.
      for (const command of controller.dequeueCommands(tick, GENERATION)) {
        const refusal = this.fogRefusal(command);
        if (refusal !== undefined) {
          controller.recordRejection(tick, command, refusal);
          continue;
        }
        const result = applyCommand(this.state, command);
        if (result.ok) applied.push(command);
        else controller.recordRejection(tick, command, result.reason ?? 'Order refused');
      }
    }
    stepGame(this.state);
    const batch = { tick, commands: applied };
    this.batches.push(batch);
    return batch;
  }

  /** The match's current synchronization hash, for replay comparison. */
  hash(): string { return synchronizationHash(this.state); }

  /** Terminal: stop every model controller. The state stays readable. */
  stop(): void {
    for (const controller of this.controllers.values()) controller.stop();
  }
}
