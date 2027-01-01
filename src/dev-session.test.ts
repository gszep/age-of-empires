import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { loadSession, loadSessionSetup, saveSession, SNAPSHOT_VERSION } from './dev-session';
import { applyCommand, createGame, stepGame } from './sim/game';
import { checksumState } from './sim/checksum';
import { FALLBACK_RULES } from './sim/data';
import { createReplayGame } from './sim/replay';
import { synchronizationHash } from './shared/checksum';
import { SharedMatch } from './shared/match';
import frozenFarm from './headless/fixtures/pre-farm-motion-v13.json';
import type { MatchRecord } from './protocol/types';
import { playerFor, visibilityFor } from './sim/army-teams';

beforeEach(() => {
  const data = new Map<string, string>();
  vi.stubGlobal('sessionStorage', {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => data.set(key, value),
    removeItem: (key: string) => data.delete(key),
  });
});
afterEach(() => vi.unstubAllGlobals());

it('declines saved worlds with unoccupied owners or mismatched fog keys', () => {
  const state = createGame(42);
  saveSession(state);
  expect(loadSession(state.rules)).toBeDefined();
  const owner = state.entities[0].owner;
  state.entities[0].owner = 3;
  saveSession(state);
  expect(loadSession(state.rules)).toBeUndefined();
  state.entities[0].owner = owner;
  state.visibility[3] = visibilityFor(state, 1);
  saveSession(state);
  expect(loadSession(state.rules)).toBeUndefined();
});

it.each([13, 14] as const)('resumes v%s farming through dev and shared JSON snapshots without upgrading its policy', version => {
  const record = { ...frozenFarm, version } as MatchRecord;
  const state = createReplayGame(record);
  expect(applyCommand(state, record.commands[0].command).ok).toBe(true);
  while (state.tick < 350) stepGame(state);
  const worker = state.entities.find(e => e.id === 2)!;
  expect(worker.order.kind).toBe('gather');
  expect(worker.carrying?.kind).toBe('food');
  saveSession(state);
  const resumed = loadSession(state.rules)!;
  expect(resumed).toBeDefined();
  const host = new SharedMatch(JSON.parse(JSON.stringify(state)));
  host.humanTwo = true; // This frozen match has two idle strategies, not example AI.
  for (const restored of [resumed, host.state]) {
    if (version === 13) expect(restored).not.toHaveProperty('farmMotionVersion');
    else expect(restored.farmMotionVersion).toBe(1);
    expect(synchronizationHash(restored)).toBe(synchronizationHash(state));
  }
  let movingTicks = 0;
  for (let i = 0; i < 100; i++) {
    const before = { ...worker.position };
    stepGame(state); stepGame(resumed); host.advance();
    expect(synchronizationHash(resumed)).toBe(synchronizationHash(state));
    expect(synchronizationHash(host.state)).toBe(synchronizationHash(state));
    if (worker.position.x !== before.x || worker.position.y !== before.y) movingTicks++;
  }
  expect(movingTicks > 0).toBe(version === 14);
  host.restart(record.seed, 'arabia');
  expect(host.state.farmMotionVersion).toBe(1);
});

it.each([0, 1] as const)('resumes Arabia generation %s without upgrading legacy terrain or markers', version => {
  const state = createGame(30, undefined, undefined, 'arabia', undefined, undefined, undefined, version);
  saveSession(state, { map: 'arabia', seed: 30 });
  const resumed = loadSession(FALLBACK_RULES)!;
  expect(resumed.mapgenVersion).toBe(version || undefined);
  expect(checksumState(resumed)).toBe(checksumState(state));
  for (let i = 0; i < 20; i++) { stepGame(state); stepGame(resumed); }
  expect(checksumState(resumed)).toBe(checksumState(state));
});

it.each([0, 2] as const)('resumes Islands generation %s without upgrading saved state or adding setup metadata', version => {
  const state = createGame(2, undefined, undefined, 'islands', undefined, undefined, undefined, version);
  saveSession(state, { map: 'islands', seed: 2 });
  expect(loadSessionSetup(state.rules)).toEqual({ map: 'islands', seed: 2 });
  const resumed = loadSession(state.rules)!;
  expect(resumed.mapgenVersion).toBe(version || undefined);
  expect(checksumState(resumed)).toBe(checksumState(state));
  expect(resumed).not.toHaveProperty('setup');
});

it('keeps older matches playable without inventing a seed for them', () => {
  const state = createGame(42);
  saveSession(state);
  expect(loadSession(state.rules)?.matchSeed).toBe(state.matchSeed);
  expect(loadSessionSetup(state.rules)).toBeUndefined();
  saveSession(state, { map: 'arabia', seed: 2 });
  expect(loadSessionSetup(state.rules)).toBeUndefined();
});

it.each([0, 3] as const)('resumes Black Forest generation%s without re-dealing or upgrading a snapshot', version => {
  const state = createGame(7, undefined, undefined, 'black-forest', undefined, undefined, undefined, version);
  saveSession(state, { map: 'black-forest', seed: 7 });
  const resumed = loadSession(state.rules)!;
  expect(resumed.mapgenVersion).toBe(version || undefined);
  expect(checksumState(resumed)).toBe(checksumState(state));
  for (let i = 0; i < 20; i++) { stepGame(state); stepGame(resumed); }
  expect(checksumState(resumed)).toBe(checksumState(state));
});

it('resumes an explicit population ceiling and rejects inconsistent setup and invalid saved ceilings', () => {
  const state = createGame(253, FALLBACK_RULES, undefined, 'arabia', 'random-map', 25);
  const setup = { map: 'arabia', seed: 253, populationLimit: 25 };
  saveSession(state, setup);
  expect(checksumState(loadSession(FALLBACK_RULES)!)).toBe(checksumState(state));
  expect(loadSessionSetup(FALLBACK_RULES)).toEqual(setup);
  saveSession(state, { ...setup, populationLimit: 500 });
  expect(loadSessionSetup(FALLBACK_RULES)).toBeUndefined();
  saveSession({ ...state, populationLimit: -1 }, setup);
  expect(loadSession(FALLBACK_RULES)).toBeUndefined();
});

it('restores mixed selections only while both civilisation rulesets remain loaded', () => {
  const rules = structuredClone(FALLBACK_RULES);
  const other = structuredClone(FALLBACK_RULES);
  other.civilization.key = 'fixture-other';
  rules.civilizations = { 'fixture-other': other };
  const state = createGame(122, rules, { 1: 'open', 2: 'fixture-other' });
  saveSession(state);
  expect(loadSession(rules)?.players[2]?.civilization).toBe('fixture-other');
  expect(loadSession(FALLBACK_RULES)).toBeUndefined();
});

it('preserves Regicide state/setup and temporary Treason while admitting only mode-less legacy snapshots', () => {
  let value = '';
  vi.stubGlobal('sessionStorage', { getItem: () => value, setItem: (_key: string, text: string) => { value = text; } });
  const state = createGame(7, FALLBACK_RULES, undefined, 'islands', 'regicide');
  state.treasonUntil = { 1: 200 };
  const setup = { map: 'islands', seed: 7, mode: 'regicide' as const };
  saveSession(state, setup);
  expect(JSON.parse(value).version).toBe(SNAPSHOT_VERSION);
  expect(loadSession(FALLBACK_RULES)).toMatchObject({ mode: 'regicide', treasonUntil: { 1: 200 } });
  expect(loadSessionSetup(FALLBACK_RULES)).toEqual(setup);
  const stored = JSON.parse(value);
  value = JSON.stringify({ ...stored, version: 2 });
  expect(loadSession(FALLBACK_RULES)).toBeUndefined();
  const { rules, ...legacy } = createGame(7);
  delete legacy.researchQueueVersion;
  playerFor(legacy, 1).food = 2000;
  value = JSON.stringify({ version: 2, rulesOrigin: rules.origin, state: legacy, setup: { map: 'arabia', seed: 7 } });
  expect(loadSession(FALLBACK_RULES)?.mode).toBeUndefined();
  expect(loadSession(FALLBACK_RULES)).toBeDefined();
  const restored = loadSession(FALLBACK_RULES)!;
  expect(restored).not.toHaveProperty('researchQueueVersion');
  const buildingId = restored.entities.find(e => e.kind === 'town-center' && e.owner === 1)!.id;
  expect(applyCommand(restored, { kind: 'research', player: 1, buildingId, tech: 'loom' }).ok).toBe(true);
  const beforeBusy = checksumState(restored);
  expect(applyCommand(restored, { kind: 'research', player: 1, buildingId, tech: 'feudal-age' }))
    .toEqual({ ok: false, reason: 'building is already researching' });
  expect(checksumState(restored)).toBe(beforeBusy);
  expect(loadSessionSetup(FALLBACK_RULES)).toEqual({ map: 'arabia', seed: 7 });
  value = JSON.stringify({ ...stored, state: { ...stored.state, mode: 'unknown' } });
  expect(loadSession(FALLBACK_RULES)).toBeUndefined();
  value = JSON.stringify({ ...stored, setup: { ...setup, mode: 'random-map' } });
  expect(loadSessionSetup(FALLBACK_RULES)).toBeUndefined();
});
