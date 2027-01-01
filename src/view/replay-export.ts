/**
 * Pure presentation helper for one-click Match Replay Export (`.json`).
 * Serializes the authoritative match recording (seed, map, version, civs,
 * commands, checksums, current tick) into a valid downloadable `MatchRecord`
 * JSON file loadable back through `createReplayGame` / Load Replay.
 *
 * 100% presentation-only; zero simulation or replay-stream mutation.
 */

import { FALLBACK_RULES } from '../sim/data';
import { gameTimeSeconds } from '../sim/game';
import { checksumState } from '../sim/checksum';
import { playerFor } from '../sim/army-teams';
import type { Command, GameState, PlayerId } from '../sim/types';
import { MATCH_FORMAT_VERSION, type MatchRecord, type MatchResult } from '../protocol/types';

export interface ReplayExportInput {
  /** Initial match seed (note: `state.seed` advances as the PRNG steps). */
  seed: number;
  /** Optional map key (falls back to `state.map ?? 'arabia'`). */
  map?: string;
  state: GameState;
  commands: readonly { tick: number; command: Command }[];
  checksums?: readonly { tick: number; hash: string }[];
  rulesOrigin?: 'fallback' | 'imported';
  decideIntervalSeconds?: number;
  maxTimeSeconds?: number;
}

export interface ReplayExportResult {
  filename: string;
  json: string;
  record: MatchRecord;
}

/** Build the canonical replay filename: `oel-<map>-seed<seed>-t<tick>.json`. */
export function replayExportFilename(map: string | undefined, seed: number, tick: number): string {
  const slug = (map ?? 'arabia')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'arabia';
  const safeSeed = Number.isFinite(seed) ? Math.max(0, Math.floor(seed)) : 0;
  const safeTick = Number.isFinite(tick) ? Math.max(0, Math.floor(tick)) : 0;
  return `oel-${slug}-seed${safeSeed}-t${safeTick}.json`;
}

function summarizePlayer(state: GameState, player: PlayerId) {
  const p = playerFor(state, player);
  return {
    food: p?.food ?? 0,
    wood: p?.wood ?? 0,
    gold: p?.gold ?? 0,
    stone: p?.stone ?? 0,
    population: p?.population ?? 0,
    entities: state.entities.filter(e => e.owner === player).length,
    age: p?.age ?? 0,
    researched: p ? [...p.researched] : [],
  };
}

/**
 * Construct a schema-valid `MatchRecord` from the current authoritative state
 * and recorded command/checksum stream without mutating any caller inputs.
 */
export function buildReplayRecord(input: ReplayExportInput): MatchRecord {
  const { state } = input;
  const finalChecksum = checksumState(state);
  const timeSeconds = Math.round(gameTimeSeconds(state) * 100) / 100;
  const mode = state.mode === 'regicide' ? 'regicide' : 'random-map';
  const map = input.map ?? 'arabia';

  // Schema requires `checksums[].tick >= 1`.
  const checksums = (input.checksums ?? [])
    .filter(entry => Number.isInteger(entry.tick) && entry.tick >= 1)
    .map(entry => ({ tick: entry.tick, hash: entry.hash }));
  if (state.tick >= 1 && (checksums.length === 0 || checksums[checksums.length - 1].tick !== state.tick)) {
    checksums.push({ tick: state.tick, hash: finalChecksum });
  }
  const commands = input.commands.map(entry => ({ tick: entry.tick, command: entry.command }));
  const mapgenVersion = (state.mapgenVersion === 4 && map === 'black-forest')
    || (state.mapgenVersion === 5 && map === 'arabia')
    ? state.mapgenVersion
    : undefined;

  const result: MatchResult = {
    version: MATCH_FORMAT_VERSION,
    mode,
    seed: input.seed,
    timeSeconds,
    players: {
      1: summarizePlayer(state, 1),
      2: summarizePlayer(state, 2),
    },
    rejectedCommands: [],
  };
  if (state.winner === 1 || state.winner === 2) result.winner = state.winner;
  if (state.draw) result.draw = true;

  return {
    ...(mapgenVersion !== undefined ? { mapgenVersion } : {}),
    ...(state.wonderVictory !== undefined ? { wonderVictory: state.wonderVictory } : {}),
    ...(state.populationLimit !== undefined ? { populationLimit: state.populationLimit } : {}),
    version: MATCH_FORMAT_VERSION,
    seed: input.seed,
    rulesOrigin: input.rulesOrigin ?? (state.rules === FALLBACK_RULES ? 'fallback' : 'imported'),
    civilizations: {
      1: state.players[1]?.civilization ?? 'britons',
      2: state.players[2]?.civilization ?? 'britons',
    },
    ...(map && map !== 'arabia' ? { map } : {}),
    mode,
    decideIntervalSeconds: input.decideIntervalSeconds ?? 0.5,
    maxTimeSeconds: input.maxTimeSeconds ?? Math.max(1, Math.ceil(timeSeconds)),
    commands,
    checksums,
    result,
  };
}

/** Serialize a `MatchRecord` to formatted UTF-8 JSON. */
export function serializeReplayRecord(record: MatchRecord): string {
  return `${JSON.stringify(record, null, 2)}\n`;
}

/**
 * Trigger a browser download of `oel-<map>-seed<seed>-t<tick>.json`.
 * Returns the generated filename, JSON string, and `MatchRecord` object.
 */
export function downloadReplayRecord(input: ReplayExportInput): ReplayExportResult {
  const record = buildReplayRecord(input);
  const filename = replayExportFilename(input.map ?? record.map, record.seed, input.state.tick);
  const json = serializeReplayRecord(record);
  if (typeof document !== 'undefined' && typeof Blob !== 'undefined' && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    try {
      const link = document.createElement('a');
      link.href = url;
      link.download = filename;
      link.style.display = 'none';
      document.body?.appendChild(link);
      link.click();
      link.remove();
    } finally {
      URL.revokeObjectURL(url);
    }
  }
  return { filename, json, record };
}
