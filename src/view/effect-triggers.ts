/** View-only O(non-resource entities + researched technologies) feedback diff. */
import type { Entity, GameState, PlayerId, Point } from '../sim/types';
import { isUnit } from '../sim/data';
import { activeProductionKind } from '../sim/game';
import { scannerSpatialIndex } from './cues';
import type { ImportedEntity } from './assets';

export interface EffectRequest {
  name: string;
  position: Point;
  type: 'spawn' | 'start' | 'stop';
  entityId: number;
}

interface SnapshotEntity {
  owner: Entity['owner'];
  researching?: string;
  visible: boolean;
  glow?: string;
  position: Point;
}

export interface ViewSnapshot {
  nextId: number;
  entities: Map<number, SnapshotEntity>;
  researchedByPlayer: Map<PlayerId, Set<string>>;
  visibleIds: Set<number>;
}

/** Visibility is the renderer's predicate, including replay/reveal mode.
 * Track hidden IDs too: discovering an old unit/foundation is not its creation.
 * Reset by discarding the snapshot, never by guessing at population size.
 */
export function detectEffectTriggers(
  game: GameState,
  previous: ViewSnapshot | undefined,
  getEntityData: (e: Entity) => { imported?: ImportedEntity; visible: boolean },
): { effects: EffectRequest[]; snapshot: ViewSnapshot } {
  const effects: EffectRequest[] = [];
  const snapshot: ViewSnapshot = {
    nextId: game.nextId,
    entities: new Map(), visibleIds: new Set(),
    researchedByPlayer: new Map(Object.values(game.players).map(p => [p.id, new Set(p.researched)])),
  };
  // #438: in-bounds Gaia resource nodes (thousands of trees on large maps) are
  // already excluded by the cached spatial index (#423); the guard below still
  // skips the stragglers it cannot exclude, so the visited set is unchanged.
  const scanned = scannerSpatialIndex(game).nonResRefs;
  for (let i = 0, len = scanned.length; i < len; i++) {
    const entity = scanned[i];
    // Out-of-bounds Gaia resource nodes the index could not exclude can never
    // trigger research, spawn, or construction effects either (#423).
    if (entity.owner === 0 && entity.kind === 'resource') continue;
    const { imported, visible: inSight } = getEntityData(entity);
    const visible = inSight && !entity.dead;
    const current: SnapshotEntity = {
      owner: entity.owner, visible, position: { ...entity.position },
      researching: visible && activeProductionKind(entity) === 'research' ? entity.researching?.tech : undefined,
      glow: visible ? imported?.researchingEffect : undefined,
    };
    snapshot.entities.set(entity.id, current);
    if (!visible) continue;
    snapshot.visibleIds.add(entity.id);
    const prev = previous?.entities.get(entity.id);
    const emit = (name: string, type: EffectRequest['type']): void => {
      effects.push({ name, type, position: current.position, entityId: entity.id });
    };
    // Current-state loops can resume after a load; historical one-shots cannot.
    if (current.researching && current.glow
      && (!prev?.researching || !prev.visible || prev.glow !== current.glow)) emit(current.glow, 'start');
    if (prev?.researching && prev.glow && !current.researching) emit(prev.glow, 'stop');
    if (!previous) continue;
    if (!prev && entity.id >= previous.nextId && entity.owner !== 0) {
      if (isUnit(entity.kind) && imported?.spawnEffect) emit(imported.spawnEffect, 'spawn');
      if (entity.buildProgress !== undefined && imported?.constructionEffect) emit(imported.constructionEffect, 'spawn');
    }
    // The exact technology must have completed, not another building's research
    // during this building's cancellation. Also handles queued research handoff.
    if (prev?.visible && prev.owner === entity.owner && prev.researching
      && prev.researching !== current.researching && entity.owner !== 0
      && imported?.researchCompleteEffect
      && !previous.researchedByPlayer.get(entity.owner)?.has(prev.researching)
      && snapshot.researchedByPlayer.get(entity.owner)?.has(prev.researching)) {
      emit(imported.researchCompleteEffect, 'spawn');
    }
  }
  // Disappearing/hidden entities are culled immediately by EffectPlayer using
  // visibleIds, including their one-shots (no stop fade leaking through fog).
  return { effects, snapshot };
}

export interface EffectTriggerCache {
  readonly snapshot: ViewSnapshot | undefined;
  /** Mark accepted in-place local changes dirty while preserving `snapshot` for diffing (#426). */
  invalidate(): void;
  /** Discard the snapshot completely (match reset, load, or replay restart). */
  reset(): void;
  /** Run `detectEffectTriggers` only when state, viewer, reveal, or dirty changed (#423, #426). */
  poll(
    game: GameState,
    player: PlayerId,
    revealMap: boolean,
    getEntityData: (e: Entity) => { imported?: ImportedEntity; visible: boolean },
  ): EffectRequest[];
}

export function createEffectTriggerCache(): EffectTriggerCache {
  let snapshot: ViewSnapshot | undefined;
  let dirty = true;
  let lastGame: GameState | undefined;
  let lastTick = -1;
  let lastReveal = false;
  let lastPlayer: PlayerId | undefined;
  let lastEntitiesLen = -1;
  return {
    get snapshot() { return snapshot; },
    invalidate() { dirty = true; },
    reset() {
      snapshot = undefined;
      dirty = true;
      lastGame = undefined;
      lastTick = -1;
      lastEntitiesLen = -1;
    },
    poll(game, player, revealMap, getEntityData) {
      if (!dirty && snapshot && lastGame === game && lastTick === game.tick
        && lastReveal === revealMap && lastPlayer === player
        && lastEntitiesLen === game.entities.length) {
        return [];
      }
      dirty = false;
      lastGame = game;
      lastTick = game.tick;
      lastReveal = revealMap;
      lastPlayer = player;
      lastEntitiesLen = game.entities.length;
      const result = detectEffectTriggers(game, snapshot, getEntityData);
      snapshot = result.snapshot;
      return result.effects;
    },
  };
}
