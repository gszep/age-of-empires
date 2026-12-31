/**
 * Authoritative per-player visibility: explored tiles, currently-visible
 * tiles recomputed from line of sight, and last-seen memory of non-owned
 * entities. Observations and the viewer read only this state.
 */
import { isBuilding, isUnit, lingersInFog } from './data';
import { buildingRulesForEntity, playerAttributeFor, unitRulesForEntity } from './rules';
import { rulesForPlayer } from './civilizations';
import { hasGarrisonFlag } from './garrison';
import { armySeat, isOccupied, occupiedSeats, sameSide, seatRecords, seatValue } from './army-teams';
import type { BuildingKind, Entity, GameState, PlayerId } from './types';

export interface RememberedEntity {
  id: number;
  kind: Entity['kind'];
  owner: Entity['owner'];
  x: number;
  y: number;
  hp: number;
  maxHp: number;
  resource?: Entity['resourceKind'];
  node?: Entity['node'];
  amount?: number;
  buildProgress?: number;
  lastSeenAt: number; // tick
  /** Last-seen occupancy flag, including stored relics; never live hidden contents. */
  hasGarrison?: boolean;
}

export interface PlayerVisibility {
  explored: number[]; // width*height, 0/1
  visible: number[]; // width*height, 0/1, recomputed every tick
  memory: Record<number, RememberedEntity>;
}

export function createVisibility(state: GameState): Record<PlayerId, PlayerVisibility> {
  const size = state.width * state.height;
  // One fog per occupied seat, ascending: legacy games get exactly seats 1
  // and 2 in this order (snapshots and checksums unchanged); an army match
  // (#374) gets one per roster seat.
  return seatRecords(occupiedSeats(state), () => ({
    explored: new Array(size).fill(0), visible: new Array(size).fill(0), memory: {},
  }));
}

export function lineOfSightOf(state: GameState, entity: Entity): number {
  // Researched rules, not the base table: Town Watch is a lineOfSight effect
  // on every building, and reading state.rules here left it doing nothing
  // (issue #29 -- the same shape as #26, where combat read the base table).
  if (isUnit(entity.kind)) {
    return unitRulesForEntity(state, entity).lineOfSight;
  }
  // A foundation is a claim on the ground, not a garrison: it sees nothing
  // until it is finished. The DAT carries one `line_of_sight` per unit and no
  // construction-time variant, so this rule is the reference's observed
  // behaviour rather than an imported number -- see docs/ledger.md.
  if (isBuilding(entity.kind)) {
    if (entity.buildProgress !== undefined) return 0;
    return buildingRulesForEntity(state, entity).lineOfSight;
  }
  return 0;
}

const tileIndex = (state: GameState, x: number, y: number) => y * state.width + x;

function remember(state: GameState, player: PlayerId, entity: Entity): void {
  const snapshot: RememberedEntity = {
    id: entity.id,
    kind: entity.kind,
    owner: entity.owner,
    x: Math.round(entity.position.x * 100) / 100,
    y: Math.round(entity.position.y * 100) / 100,
    hp: Math.max(0, Math.ceil(entity.hp)),
    maxHp: entity.maxHp,
    lastSeenAt: state.tick,
  };
  if (entity.resourceKind) snapshot.resource = entity.resourceKind;
  if (entity.node) snapshot.node = entity.node;
  if (entity.amount !== undefined) snapshot.amount = Math.floor(entity.amount);
  if (entity.buildProgress !== undefined) snapshot.buildProgress = Math.round(entity.buildProgress * 1000) / 1000;
  if (hasGarrisonFlag(entity)) snapshot.hasGarrison = true;
  state.visibility[player].memory[entity.id] = snapshot;
}

export function updateVisibility(state: GameState): void {
  // Only stale memories need a living-entity lookup. Most updates merely
  // refresh visible objects, so defer indexing the whole map until needed.
  // Keep both the index and refresh marks local to this invocation: commands
  // can remove/claim entities between updates in the same tick (#165).
  let livingById: Map<number, Entity> | undefined;
  const players = occupiedSeats(state);
  // Share the sight granted by Spies too, not the research journal. Team
  // numbers are bounded 1..5, so no per-player sets or nested research scans.
  // Every sameSide/armySeat answer below is the cached roster index of
  // army-teams.ts (#374 review): O(1) per seat and entity, built once per
  // roster object, never re-allocated per tick and never serialized.
  let spyingTeams = 0;
  if (state.mode !== 'regicide') for (const player of players) {
    if ((playerAttributeFor(state, player, 'spies') ?? 0) > 0) {
      spyingTeams |= 1 << (armySeat(state, player)?.team ?? player);
    }
  }
  for (const player of players) {
    const visibility = seatValue(state.visibility, player);
    const refreshed = new Set<number>();
    visibility.visible.fill(0);
    const spies = spyingTeams & (1 << (armySeat(state, player)?.team ?? player));
    for (const entity of state.entities) {
      const friendly = sameSide(state, player, entity.owner);
      const spying = spies && entity.owner !== 0 && !friendly;
      // Allies share vision in an army match (#374): an ally's line of
      // sight reveals and explores tiles for this player exactly as an
      // owned unit's does.
      if (entity.dead || (!friendly && !spying)) continue;
      if (spying) {
        const at = tileIndex(state, Math.floor(entity.position.x), Math.floor(entity.position.y));
        visibility.visible[at] = 1; visibility.explored[at] = 1;
      }
      const los = lineOfSightOf(state, entity);
      const losSquared = los * los;
      const cx = entity.position.x;
      const cy = entity.position.y;
      const minX = Math.max(0, Math.floor(cx - los));
      const maxX = Math.min(state.width - 1, Math.ceil(cx + los));
      const minY = Math.max(0, Math.floor(cy - los));
      const maxY = Math.min(state.height - 1, Math.ceil(cy + los));
      for (let y = minY; y <= maxY; y++) {
        for (let x = minX; x <= maxX; x++) {
          const dx = x + 0.5 - cx;
          const dy = y + 0.5 - cy;
          if (dx * dx + dy * dy > losSquared) continue;
          const index = tileIndex(state, x, y);
          visibility.visible[index] = 1;
          visibility.explored[index] = 1;
        }
      }
    }

    // Refresh or create memory for visible non-owned entities that the fog
    // keeps. A soldier walking into the dark is gone, not frozen in a neutral
    // pose where he was last seen (issue #4); a wood, a gold pile and a sheep
    // stay where you found them.
    for (const entity of state.entities) {
      if (entity.owner === player) {
        // A memory is of somebody else's thing, and a claimed sheep has
        // stopped being one. Skipping what the player owns left the snapshot
        // taken where the sheep was found never refreshed and never dropped
        // -- the forget pass below only examines spots the player can
        // presently see -- so the discovery spot went on drawing an
        // unclaimed sheep beside the real one for the rest of the match
        // (issue #17). The observation hid it and the renderer did not: it
        // reads this map directly.
        delete visibility.memory[entity.id];
        continue;
      }
      if (entity.dead) continue;
      // The observer and its fog were checked once above. Avoid revalidating
      // them twice per tree per tick, without weakening public sight queries.
      if (!sameSide(state, player, entity.owner)
        && !tileVisible(state, visibility, entity.position.x, entity.position.y)) continue;
      if (!lingersInFog(rulesForPlayer(state, entity.owner), entity)) continue;
      remember(state, player, entity);
      refreshed.add(entity.id);
    }
    // Forget remembered entities whose last position is seen empty.
    for (const key of Object.keys(visibility.memory)) {
      const remembered = visibility.memory[Number(key)];
      if (refreshed.has(remembered.id)) continue;
      const index = tileIndex(state, Math.floor(remembered.x), Math.floor(remembered.y));
      if (!visibility.visible[index]) continue;
      if (!livingById) {
        livingById = new Map();
        for (const entity of state.entities) if (!entity.dead) livingById.set(entity.id, entity);
      }
      const entity = livingById.get(remembered.id);
      if (!entity) delete visibility.memory[Number(key)];
      else if (remembered.lastSeenAt !== state.tick) {
        // Seen tile but entity moved elsewhere invisible: drop the stale spot.
        if (!isEntityVisible(state, player, entity)) delete visibility.memory[Number(key)];
      }
    }
  }
}

export function isTileVisible(state: GameState, player: PlayerId, x: number, y: number): boolean {
  return isOccupied(state, player) && tileVisible(state, state.visibility[player], x, y);
}

function tileVisible(state: GameState, visibility: PlayerVisibility, x: number, y: number): boolean {
  if (x < 0 || y < 0 || x >= state.width || y >= state.height) return false;
  return visibility.visible[tileIndex(state, Math.floor(x), Math.floor(y))] === 1;
}

export function isTileExplored(state: GameState, player: PlayerId, x: number, y: number): boolean {
  if (!isOccupied(state, player)) return false;
  if (x < 0 || y < 0 || x >= state.width || y >= state.height) return false;
  return state.visibility[player].explored[tileIndex(state, Math.floor(x), Math.floor(y))] === 1;
}

export function isEntityVisible(state: GameState, player: PlayerId, entity: Entity): boolean {
  if (!isOccupied(state, player)) return false;
  // What an ally owns is always in this player's picture (#374): the ally
  // sees its own things, and allied vision is shared.
  if (sameSide(state, player, entity.owner)) return true;
  return tileVisible(state, state.visibility[player], entity.position.x, entity.position.y);
}
