/**
 * Protocol-boundary validation with Ajv over the committed JSON Schemas.
 * Node-only: browser input comes from the trusted UI and never crosses this
 * boundary.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Ajv, type ValidateFunction } from 'ajv';
import { PLAYER_IDS, type Command, type GameState } from '../sim/types';
import { isOccupied } from '../sim/army-teams';

const schemaDirectory = join(dirname(fileURLToPath(import.meta.url)), '../../schemas');

const ajv = new Ajv({ allErrors: false });
for (const name of ['command', 'observation', 'strategy-message', 'match-config', 'match-result', 'match-record']) {
  ajv.addSchema(JSON.parse(readFileSync(join(schemaDirectory, `${name}.schema.json`), 'utf8')));
}

function validator(id: string): ValidateFunction {
  const validate = ajv.getSchema(`https://open-empires-lab/${id}.schema.json`);
  if (!validate) throw new Error(`schema ${id} not registered`);
  return validate;
}

export function explain(validate: ValidateFunction): string {
  const error = validate.errors?.[0];
  return error ? `${error.instancePath || '/'} ${error.message ?? 'is invalid'}` : 'is invalid';
}

export const validateCommand = validator('command');
// Reuse every command constraint. Only this opt-in, state-aware boundary widens
// seat ids; the versioned two-player wire/record schemas remain untouched.
const armyCommandSchema = JSON.parse(readFileSync(join(schemaDirectory, 'command.schema.json'), 'utf8'));
armyCommandSchema.$id = 'https://open-empires-lab/army-command.schema.json';
for (const variant of armyCommandSchema.oneOf) {
  for (const key of ['player', 'recipient', 'to']) {
    if (variant.properties[key]) variant.properties[key] = { enum: [...PLAYER_IDS] };
  }
}
/** The widened document itself, so the opt-in army strategy prompt can state
 * exactly the contract `parseArmyStrategyLine` enforces. */
export const ARMY_COMMAND_SCHEMA: unknown = structuredClone(armyCommandSchema);
const validateArmyCommand = ajv.compile(armyCommandSchema);

export function validateCommandForState(state: Pick<GameState, 'players' | 'visibility'>, input: unknown): input is Command {
  if (!validateArmyCommand(input)) return false;
  if (typeof input !== 'object' || input === null || !('player' in input)
    || !isOccupied(state, input.player)) return false;
  if ('recipient' in input && !isOccupied(state, input.recipient)) return false;
  if ('to' in input && !isOccupied(state, input.to)) return false;
  return true;
}
export const validateObservation = validator('observation');
export const validateStrategyMessage = validator('strategy-message');
export const validateMatchConfig = validator('match-config');
export const validateMatchResult = validator('match-result');
export const validateMatchRecord = validator('match-record');

/** Parse one strategy JSONL line, throwing a clear diagnostic on bad input. */
export function parseStrategyLine(line: string): { time: number; commands: unknown[] } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    throw new Error(`strategy wrote invalid JSON: ${line.slice(0, 200)}`);
  }
  if (!validateStrategyMessage(parsed)) {
    throw new Error(`strategy message ${explain(validateStrategyMessage)}: ${line.slice(0, 200)}`);
  }
  return parsed as { time: number; commands: unknown[] };
}

/** Strict opt-in army strategy-message boundary (#374): the committed
 * strategy-message shape with only the command seat enums widened to the army
 * seat union, reusing every other command constraint unchanged. The legacy
 * `parseStrategyLine` and both committed schemas stay byte-for-byte as they
 * were; authoritative seats are still checked against occupied state by the
 * match's own gate. */
const armyStrategyMessageSchema = JSON.parse(readFileSync(join(schemaDirectory, 'strategy-message.schema.json'), 'utf8'));
armyStrategyMessageSchema.$id = 'https://open-empires-lab/army-strategy-message.schema.json';
armyStrategyMessageSchema.properties.commands.items = { $ref: 'https://open-empires-lab/army-command.schema.json' };
const validateArmyStrategyMessage = ajv.compile(armyStrategyMessageSchema);

/** Parse one army strategy JSONL line: identical shape, constraints and
 * diagnostics to `parseStrategyLine`, with command seats widened to 1..5. */
export function parseArmyStrategyLine(line: string): { time: number; commands: unknown[] } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    throw new Error(`strategy wrote invalid JSON: ${line.slice(0, 200)}`);
  }
  if (!validateArmyStrategyMessage(parsed)) {
    throw new Error(`strategy message ${explain(validateArmyStrategyMessage)}: ${line.slice(0, 200)}`);
  }
  return parsed as { time: number; commands: unknown[] };
}
