/**
 * Fail-closed JSON parser & serializer for custom/generated historical
 * battle accounts (`BattleAccountSpec`). Rejects malformed JSON, oversized
 * payloads (>128 KiB), prototype-pollution keys, and invalid specs without
 * throwing on untrusted input.
 */
import {
  validateBattleAccount,
  type BattleAccountSpec,
  type BattleAccountValidation,
} from './battle-account';
import type { GameRules } from './data';

export const MAX_BATTLE_ACCOUNT_BYTES = 128 * 1024;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Parse and strictly validate a battle-account JSON string. Never throws on
 * malformed or hostile input.
 */
export function parseBattleAccountJson(rawText: string, rules?: GameRules): BattleAccountValidation {
  if (typeof rawText !== 'string' || !rawText.trim()) {
    return { ok: false, errors: ['battle account JSON must be a non-empty string'] };
  }
  const bytes = new TextEncoder().encode(rawText).byteLength;
  if (bytes > MAX_BATTLE_ACCOUNT_BYTES) {
    return {
      ok: false,
      errors: [`battle account JSON exceeds ${MAX_BATTLE_ACCOUNT_BYTES} bytes (got ${bytes})`],
    };
  }

  const forbidden: string[] = [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText, (key, value) => {
      if (FORBIDDEN_KEYS.has(key)) forbidden.push(key);
      return value;
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { ok: false, errors: [`malformed JSON: ${detail}`] };
  }
  if (forbidden.length) {
    return {
      ok: false,
      errors: [`forbidden prototype-pollution key(s): ${[...new Set(forbidden)].join(', ')}`],
    };
  }
  return validateBattleAccount(parsed, rules);
}

/** Validate and serialize a `BattleAccountSpec` into canonical formatted JSON. */
export function serializeBattleAccount(spec: BattleAccountSpec): string {
  const check = validateBattleAccount(spec);
  if (!check.ok) {
    throw new Error(`cannot serialize invalid battle account: ${check.errors.join('; ')}`);
  }
  return `${JSON.stringify(check.spec, null, 2)}\n`;
}
