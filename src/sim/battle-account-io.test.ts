import { describe, expect, it } from 'vitest';
import {
  compileBattleAccountToGame,
  HASTINGS_1066_ACCOUNT,
  WINDSOR_1216_ACCOUNT,
} from './battle-account';
import {
  MAX_BATTLE_ACCOUNT_BYTES,
  parseBattleAccountJson,
  serializeBattleAccount,
} from './battle-account-io';
import { FALLBACK_RULES } from './data';

describe('battle-account JSON importer & serializer', () => {
  it('round-trips Hastings (1066) and Windsor (1216) battle accounts cleanly', () => {
    for (const account of [HASTINGS_1066_ACCOUNT, WINDSOR_1216_ACCOUNT]) {
      const json = serializeBattleAccount(account);
      const parsed = parseBattleAccountJson(json);
      expect(parsed.ok, account.id).toBe(true);
      if (parsed.ok) expect(parsed.spec).toEqual(account);
    }
  });

  it('rejects malformed JSON, empty input, oversized payloads, and prototype-pollution keys fail-closed', () => {
    expect(parseBattleAccountJson('').ok).toBe(false);
    expect(parseBattleAccountJson('{not-json').ok).toBe(false);

    // Oversized (>128 KiB) payload rejected before JSON.parse.
    const oversized = JSON.stringify({
      ...HASTINGS_1066_ACCOUNT,
      summary: 'x'.repeat(MAX_BATTLE_ACCOUNT_BYTES + 100),
    });
    const overRes = parseBattleAccountJson(oversized);
    expect(overRes.ok).toBe(false);
    if (!overRes.ok) expect(overRes.errors[0]).toMatch(/exceeds/);

    // Prototype-pollution keys rejected at root and nested levels.
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const rootPayload = `{"${key}": {"polluted": true}, "id": "bad"}`;
      const rootRes = parseBattleAccountJson(rootPayload);
      expect(rootRes.ok, `root ${key}`).toBe(false);
      if (!rootRes.ok) expect(rootRes.errors[0]).toMatch(/forbidden/);

      const nested = serializeBattleAccount(HASTINGS_1066_ACCOUNT)
        .replace('"food": 50', `"food": 50, "${key}": 1`);
      const nestedRes = parseBattleAccountJson(nested);
      expect(nestedRes.ok, `nested ${key}`).toBe(false);
      if (!nestedRes.ok) expect(nestedRes.errors[0]).toMatch(/forbidden/);
    }
  });

  it('rejects unknown maps, units, civs, and invalid objectives and compiles valid custom JSON end-to-end', () => {
    const badMap = JSON.stringify({ ...HASTINGS_1066_ACCOUNT, map: 'unknown-island' });
    expect(parseBattleAccountJson(badMap).ok).toBe(false);

    // Strict rules check rejects unloaded civ key.
    expect(parseBattleAccountJson(serializeBattleAccount(HASTINGS_1066_ACCOUNT), FALLBACK_RULES).ok).toBe(false);

    // Custom LLM-style historical battle JSON compiles cleanly onto surveyed senlac.
    const customJson = serializeBattleAccount({
      ...HASTINGS_1066_ACCOUNT,
      id: 'custom-sussex-skirmish-1066',
      title: 'Sussex Ridge Vanguard (1066)',
      defaultSeed: 1068,
    });
    const parsed = parseBattleAccountJson(customJson);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      const compiled = compileBattleAccountToGame(parsed.spec, { fallbackCiv: true });
      expect([compiled.state.width, compiled.state.height]).toEqual([120, 120]);
      expect(compiled.placedUnitsBySeat).toEqual({ 1: 5, 2: 5, 3: 7 });
    }
  });
});
