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
  const entities = state.entities;
  const width = state.width;
  const height = state.height;
  const gaiaRules = state.rules;
  // Pre-filter living non-Gaia actors once per tick instead of scanning tens of
  // thousands of static Gaia forest trees per seat in the LOS stamp pass (#386).
  const ownedActors: Entity[] = [];
  for (let i = 0, n = entities.length; i < n; i++) {
    const entity = entities[i];
    if (!entity.dead && entity.owner !== 0) ownedActors.push(entity);
  }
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
    const visibleGrid = visibility.visible;
    const exploredGrid = visibility.explored;
    const memory = visibility.memory;
    const refreshed = new Set<number>();
    visibleGrid.fill(0);
    let visMinX = width, visMaxX = -1, visMinY = height, visMaxY = -1;
    const spies = spyingTeams & (1 << (armySeat(state, player)?.team ?? player));
    for (let i = 0, n = ownedActors.length; i < n; i++) {
      const entity = ownedActors[i];
      const friendly = sameSide(state, player, entity.owner);
      const spying = spies && !friendly;
      // Allies share vision in an army match (#374): an ally's line of
      // sight reveals and explores tiles for this player exactly as an
      // owned unit's does.
      if (!friendly && !spying) continue;
      const cx = entity.position.x;
      const cy = entity.position.y;
      if (spying) {
        const sx = Math.floor(cx), sy = Math.floor(cy);
        const at = sy * width + sx;
        visibleGrid[at] = 1; exploredGrid[at] = 1;
        if (sx >= 0 && sx < width && sy >= 0 && sy < height) {
          if (sx < visMinX) visMinX = sx;
          if (sx > visMaxX) visMaxX = sx;
          if (sy < visMinY) visMinY = sy;
          if (sy > visMaxY) visMaxY = sy;
        } else if (at >= 0 && at < width * height) {
          visMinX = 0; visMaxX = width - 1; visMinY = 0; visMaxY = height - 1;
        }
      }
      const los = lineOfSightOf(state, entity);
      if (los <= 0) continue;
      const losSquared = los * los;
      const minX = Math.max(0, Math.floor(cx - los));
      const maxX = Math.min(width - 1, Math.ceil(cx + los));
      const minY = Math.max(0, Math.floor(cy - los));
      const maxY = Math.min(height - 1, Math.ceil(cy + los));
      for (let y = minY; y <= maxY; y++) {
        const dy = y + 0.5 - cy;
        const dy2 = dy * dy;
        if (dy2 > losSquared) continue;
        const rowOffset = y * width;
        let rowHit = false;
        for (let x = minX; x <= maxX; x++) {
          const dx = x + 0.5 - cx;
          if (dx * dx + dy2 > losSquared) continue;
          const index = rowOffset + x;
          visibleGrid[index] = 1;
          exploredGrid[index] = 1;
          if (x < visMinX) visMinX = x;
          if (x > visMaxX) visMaxX = x;
          rowHit = true;
        }
        if (rowHit) {
          if (y < visMinY) visMinY = y;
          if (y > visMaxY) visMaxY = y;
        }
      }
    }

    // Refresh or create memory for visible non-owned entities that the fog
    // keeps. A soldier walking into the dark is gone, not frozen in a neutral
    // pose where he was last seen (issue #4); a wood, a gold pile and a sheep
    // stay where you found them.
    const visMaxX1 = visMaxX + 1;
    const visMaxY1 = visMaxY + 1;
    for (let i = 0, n = entities.length; i < n; i++) {
      const entity = entities[i];
      const owner = entity.owner;
      if (owner === 0) {
        if (entity.dead) continue;
        const px = entity.position.x, py = entity.position.y;
        if (!(px >= visMinX && px < visMaxX1 && py >= visMinY && py < visMaxY1)) continue;
        if (visibleGrid[(py | 0) * width + (px | 0)] !== 1) continue;
        // Fast path for already-remembered static resources: update lastSeenAt
        // in place with identical field values and key order, avoiding hundreds
        // of object allocations per tick.
        const existing = memory[entity.id];
        if (existing && entity.kind === 'resource' && existing.owner === 0
          && existing.kind === 'resource' && existing.buildProgress === undefined && existing.hasGarrison === undefined) {
          const amt = entity.amount !== undefined ? Math.floor(entity.amount) : undefined;
          const hp = Math.max(0, Math.ceil(entity.hp));
          if (existing.amount === amt && existing.hp === hp && existing.maxHp === entity.maxHp
            && existing.x === Math.round(px * 100) / 100 && existing.y === Math.round(py * 100) / 100
            && existing.resource === entity.resourceKind && existing.node === entity.node
            && lingersInFog(gaiaRules, entity)) {
            existing.lastSeenAt = state.tick;
            refreshed.add(entity.id);
            continue;
          }
        }
        if (!lingersInFog(gaiaRules, entity)) continue;
        remember(state, player, entity);
        refreshed.add(entity.id);
        continue;
      }
      if (owner === player) {
        // A memory is of somebody else's thing, and a claimed sheep has
        // stopped being one. Skipping what the player owns left the snapshot
        // taken where the sheep was found never refreshed and never dropped
        // -- the forget pass below only examines spots the player can
        // presently see -- so the discovery spot went on drawing an
        // unclaimed sheep beside the real one for the rest of the match
        // (issue #17). The observation hid it and the renderer did not: it
        // reads this map directly.
        if (memory[entity.id] !== undefined) delete memory[entity.id];
        continue;
      }
      if (entity.dead) continue;
      // The observer and its fog were checked once above. Avoid revalidating
      // them twice per tree per tick, without weakening public sight queries.
      if (!sameSide(state, player, owner)
        && !tileVisible(state, visibility, entity.position.x, entity.position.y)) continue;
      if (!lingersInFog(rulesForPlayer(state, owner), entity)) continue;
      remember(state, player, entity);
      refreshed.add(entity.id);
    }
    // Forget remembered entities whose last position is seen empty.
    for (const key in memory) {
      const remembered = memory[Number(key)];
      if (refreshed.has(remembered.id)) continue;
      const index = Math.floor(remembered.y) * width + Math.floor(remembered.x);
      if (!visibleGrid[index]) continue;
      if (!livingById) {
        livingById = new Map();
        for (let i = 0, len = entities.length; i < len; i++) {
          const entity = entities[i];
          if (!entity.dead) livingById.set(entity.id, entity);
        }
      }
      const entity = livingById.get(remembered.id);
      if (!entity) delete memory[Number(key)];
      else if (remembered.lastSeenAt !== state.tick) {
        // Seen tile but entity moved elsewhere invisible: drop the stale spot.
        if (!isEntityVisible(state, player, entity)) delete memory[Number(key)];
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
  if (entity.owner !== 0 && sameSide(state, player, entity.owner)) return true;
  return tileVisible(state, state.visibility[player], entity.position.x, entity.position.y);
}
