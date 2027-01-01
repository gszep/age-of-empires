import { readFileSync, existsSync } from 'node:fs';
import { FALLBACK_RULES, rulesFromManifest, type ContentManifest, type GameRules } from '../data';
import { applyCommand, createGame, placementLegal, stepGame } from '../game';
import type { BuildingKind, Entity, GameState, ResourceKind } from '../types';
import { playerFor } from '../army-teams';


export const MANIFEST_PATH = 'public/imported/aoe2/manifest.json';
const manifest: ContentManifest | undefined = existsSync(MANIFEST_PATH)
  ? JSON.parse(readFileSync(MANIFEST_PATH, 'utf8')) as ContentManifest
  : undefined;
/** The parsed publication itself, shared with the files that need to assert on
 * the manifest rather than the rules derived from it: it is ~90 MB of JSON,
 * and every reader that opens `MANIFEST_PATH` again pays for the parse again. */
export const importedManifest = manifest;
export const importedRules: GameRules | undefined = manifest ? rulesFromManifest(manifest) : undefined;
export const AUDIO_PATH = 'public/imported/aoe2/audio/manifest.json';
export const importedAudio: { audio: Record<string, unknown> } | undefined = existsSync(AUDIO_PATH)
  ? JSON.parse(readFileSync(AUDIO_PATH, 'utf8')) as { audio: Record<string, unknown> }
  : undefined;

export const run = (state: GameState, ticks: number) => {
  for (let i = 0; i < ticks; i++) stepGame(state);
};

/**
 * Skip the age-up. Markets, towers, stables and ranges are Feudal in the DAT,
 * so tests about what they do rather than about when they unlock start there;
 * `feudal age > gates` covers the gate itself.
 */
export const inFeudal = (state: GameState) => {
  playerFor(state, 1).age = 1;
  playerFor(state, 2).age = 1;
};

export const villagerOf = (state: GameState) =>
  state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;

/**
 * The node a player would actually work: the nearest one to whoever is asking,
 * or to their town center. Picking the leftmost on the map used to mean the
 * same thing; on a full-size board it means the other player's, fifty tiles
 * away and guarded.
 */
export const nodeOf = (state: GameState, resource: ResourceKind, from?: Entity) => {
  const origin = from ?? state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
  return state.entities
    .filter(e => e.kind === 'resource' && e.resourceKind === resource)
    .sort((a, b) => distanceBetween(origin, a) - distanceBetween(origin, b) || a.id - b.id)[0];
};

/** Clear an order the way the public `stop` command does. */
export const becomeIdleFor = (state: GameState, units: Entity[]) => {
  applyCommand(state, { kind: 'stop', player: 1, entityIds: units.map(u => u.id) });
};

export const distanceBetween = (a: Entity, b: Entity) =>
  Math.hypot(a.position.x - b.position.x, a.position.y - b.position.y);

/**
 * Send both players' scouts to opposite corners. The opening hands each player
 * one, and a scout fights on its own initiative — a test about what a tower
 * chooses to shoot needs the tower to be the only thing shooting.
 */
export const parkScouts = (state: GameState) => {
  for (const scout of state.entities.filter(e => e.kind === 'scout-cavalry')) {
    scout.position = scout.owner === 1
      ? { x: 1, y: state.height - 1 }
      : { x: state.width - 1, y: 1 };
  }
};

export function totalOf(state: GameState, resource: ResourceKind): number {
  const banked = playerFor(state, 1)[resource] + playerFor(state, 2)[resource];
  const inNodes = state.entities
    .filter(e => e.kind === 'resource' && e.resourceKind === resource)
    .reduce((sum, e) => sum + (e.amount ?? 0), 0);
  const carried = state.entities
    .filter(e => e.carrying?.kind === resource)
    .reduce((sum, e) => sum + e.carrying!.amount, 0);
  return banked + inNodes + carried;
}

/** Nearest legal spot to `near`, so tests do not hardcode map coordinates. */
export function freeSpot(state: GameState, kind: BuildingKind, near: { x: number; y: number }) {
  for (let radius = 1; radius <= 12; radius += 0.5) {
    for (let step = 0; step < 16; step++) {
      const angle = step * Math.PI / 8;
      const spot = { x: near.x + Math.cos(angle) * radius, y: near.y + Math.sin(angle) * radius };
      if (placementLegal(state, kind, spot).ok) return spot;
    }
  }
  throw new Error(`no legal ${kind} placement near ${near.x},${near.y}`);
}

/** Pristine boards by rules and seed: generated once, then cloned per test. */
const pristineBoards = new Map<GameRules, Map<number, GameState>>();

/** A deep copy of a pristine board. `rules` is reattached by reference -- the
 * sharing every createGame state built for the same rules already has, so the
 * clone never pays to copy the imported rules -- and through the property's
 * original slot, so a clone is byte-identical to a fresh createGame. */
const cloneBoard = (pristine: GameState): GameState => {
  const shared = pristine.rules;
  pristine.rules = undefined as never;
  try {
    return { ...structuredClone(pristine), rules: shared };
  } finally {
    pristine.rules = shared;
  }
};

/** The board `createGame(seed, rules)` would deal, without re-running mapgen
 * for a seed this worker has already generated. Deterministic per (rules,
 * seed), so each caller gets exactly the board the direct call used to build;
 * a clone costs ~15 ms against ~180 ms of map generation. Callers mutate
 * freely: the cached pristine is never handed out. */
export function boardFor(seed: number, rules: GameRules = FALLBACK_RULES): GameState {
  let bySeed = pristineBoards.get(rules);
  if (!bySeed) pristineBoards.set(rules, bySeed = new Map());
  let pristine = bySeed.get(seed);
  if (!pristine) bySeed.set(seed, pristine = createGame(seed, rules));
  return cloneBoard(pristine);
}
