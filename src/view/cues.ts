/**
 * Feedback cues the game raises for itself: an alert when something of yours is
 * being hit, a chime when a technology lands, the sound of a spent farm.
 *
 * These are read out of observed state rather than raised from inside the
 * simulation, which never knows about audio. That keeps the sound layer on the
 * view's side of the boundary and makes it testable in Node: the watcher takes
 * the state it can already see and answers with the aliases to play.
 */
import { carryCapacityFor, shortfall } from '../sim/game';
import { buildingRulesFor } from '../sim/rules';
import { isBuilding } from '../sim/data';
import { rulesForPlayer } from '../sim/civilizations';
import type { TechKey } from '../sim/data';
import type { BuildingKind, Entity, GameState, PlayerId, ReadonlyGameState } from '../sim/types';
import { seatValue, armySeat } from '../sim/army-teams';
import { matchOver } from '../sim/regicide';
import { getSpatialEntities, isTileVisible, type SpatialEntityIndex } from '../sim/visibility';

/** How a finished match reads for one seat: a team result is the whole
 * roster's (#374), so an eliminated seat on the winning team still won. */
export type MatchOutcome = 'victory' | 'defeat' | 'draw';

/** The result for a viewer once the match is over, and nothing while it plays.
 * A team victory covers its whole roster; a legacy winner covers only itself;
 * a draw belongs to nobody and so announces itself as one. */
export function matchOutcome(
  state: Pick<ReadonlyGameState, 'winner' | 'draw' | 'teamVictory' | 'armies'>,
  viewer: PlayerId,
): MatchOutcome | undefined {
  if (state.teamVictory) return armySeat(state, viewer)?.team === state.teamVictory.team ? 'victory' : 'defeat';
  if (state.winner !== undefined) return state.winner === viewer ? 'victory' : 'defeat';
  if (state.draw) return 'draw';
  return undefined;
}

/** The occupied seats an army match has already eliminated (#374). Legacy
 * matches have no roster, so nobody is ever eliminated by it. */
export function defeatedSeats(state: Pick<ReadonlyGameState, 'armies'>): PlayerId[] {
  return state.armies ? state.armies.seats.filter(seat => seat.defeated).map(seat => seat.id) : [];
}

/** Alert names, matching the aliases `sounds.json` gives these events. */
export type Cue =
  | 'under_attack' | 'under_attack_town' | 'pop_capped' | 'farm_depleted'
  | 'age_up' | 'tech_researched' | 'victory' | 'defeat';

export interface AlertLocation {
  x: number;
  y: number;
  kind: 'under_attack' | 'under_attack_town' | 'farm_depleted';
}

export interface BattleZone {
  x: number;
  y: number;
  /** Game second when this battle zone was alerted. */
  at: number;
  /** Game second when any owned entity in this battle zone last took damage. */
  lastHitAt: number;
  /** Whether a building hit has already occurred in this zone. */
  town: boolean;
}

export interface CueWatcher {
  /** Hit points seen last poll, per owned entity. */
  hp: Map<number, number>;
  /** Farms seen with food left, and where they stand, so their emptying can
   * be noticed and the ground they leave behind watched. */
  farms: Map<number, { x: number; y: number }>;
  /**
   * Ground that has just gone fallow, and the game second it did.
   *
   * A farm is not replaced in the same tick it empties: the villager that
   * worked it out finds its node gone on the *next* tick and only then sows
   * again. Announcing the moment the food ran out therefore cried about every
   * automatically re-sown farm, which is the one case the player asked not to
   * be told about (issue #33). Holding the news for a moment lets the new
   * foundation take the ground in silence, and still tells the player when
   * nothing does — a re-sowing that could not be paid for is exactly when they
   * need to know.
   */
  fallow: Map<number, { x: number; y: number; since: number }>;
  researched: number;
  capped: boolean;
  ended: boolean;
  /** The viewer's own seat has been eliminated (#374) while the match plays
   * on; the elimination is announced once, not every poll. */
  defeated: boolean;
  /**
   * Active alerted battle zones for spatial + cooldown attack-alert throttling (#464).
   *
   * Bounded ring (up to `MAX_BATTLE_ZONES`). Tracking by battle location rather
   * than solely per entity prevents a 20-unit skirmish or base raid from firing
   * the attack horn on every newly touched unit/house, while still alerting
   * immediately when fighting breaks out at a new location (> `BATTLE_ZONE_RADIUS`
   * tiles away) or resumes after `ALERT_INTERVAL` seconds of quiet.
   */
  battleZones: BattleZone[];
  /** Game second of the most recent audible attack horn (anti-burst floor across flanks). */
  lastAttackSoundAt?: number;
  /** Presentation-only alert locations emitted during the latest `pollCues` call. */
  pendingAlerts: AlertLocation[];
  /** Most recent alert location for `Space` ("Go to Last Notification"). */
  lastAlert?: AlertLocation;
  started: boolean;
}

/**
 * How long a battle zone must go quiet (game seconds) before a renewed attack
 * in that area is alerted again (#464). At Normal (1.7x) and Fast (2.0x) game
 * speeds this equals ~11.8 s and 10.0 s wall-clock respectively — strictly
 * above `ATTACK_ALERT_COOLDOWN_MS` (8 s) in `minimap.ts` so renewed alerts
 * emitted by `pollCues` are never dropped by the minimap's wall-clock guard.
 *
 * Nothing in the owned files states it: `sounds.json` names the cue but not
 * its rearm, and the behaviour lives in the closed runtime.
 */
export const ALERT_INTERVAL = 20;

/** Spatial clustering radius (tiles) for grouping hits in the same battle (#464). */
export const BATTLE_ZONE_RADIUS = 18;

/** Anti-burst audio floor (game seconds) between audible attack horns across
 * distinct flanks so two simultaneous attacks do not clip overlapping horns (#464). */
export const ATTACK_AUDIO_MIN_INTERVAL = 1.5;

/** Maximum number of concurrent active battle zones retained in the ring (#464). */
export const MAX_BATTLE_ZONES = 16;

/**
 * How long fallow ground is given to be sown again before the player is told
 * about it.
 *
 * Nothing in the owned files states this either — `sounds.json` names the cue
 * and not when it fires. It only has to outlast the single tick between a farm
 * emptying and its villager sowing again; half a second is ten of those and is
 * imperceptible as a delay on the alert itself.
 */
export const RESEED_GRACE = 0.5;

export const createCueWatcher = (): CueWatcher => ({
  hp: new Map(),
  farms: new Map(),
  fallow: new Map(),
  researched: 0,
  capped: false,
  ended: false,
  defeated: false,
  battleZones: [],
  lastAttackSoundAt: undefined,
  pendingAlerts: [],
  lastAlert: undefined,
  started: false,
});

/**
 * The view scanners' shared spatial index (#438). Outside a simulation step
 * `getSpatialEntities` revalidates its whole cache on every call, which is
 * the right price for one caller per frame but not for six, so the last
 * result is kept here against a complete roster signature — the same one
 * `findStateEntityById`'s cache in `sprites.ts` trusts — and revalidated
 * only when the roster can actually have changed:
 *
 * - an added entity is pushed onto the array, so its length grows (unload
 *   re-adds an old object without touching `nextId`, but still grows it),
 * - a removed one reassigns the array — the simulation filters, it never
 *   splices in place (`game.ts` owns all three removal sites) — so its
 *   reference changes, and
 * - the first and last elements guard the end slots against in-place writes.
 *
 * The tick is deliberately absent: a step with no roster change (movement,
 * combat, death flags — dead entities stay in the array until the corpse
 * window expires) cannot alter what the scanners see. Entity property edits
 * (hit points, orders, positions, even `dead`) are not roster changes at
 * all: every scanner reads them live through the entity references the
 * index holds, so they need no invalidation for identical behaviour.
 */
interface ScannerSpatialMemo {
  entitiesRef: ReadonlyGameState['entities'];
  length: number;
  nextId: number;
  first: Entity | undefined;
  last: Entity | undefined;
  index: SpatialEntityIndex;
}
let scannerSpatialMemo: ScannerSpatialMemo | undefined;

export function scannerSpatialIndex(
  state: Pick<ReadonlyGameState, 'width' | 'height' | 'entities' | 'nextId'>,
): SpatialEntityIndex {
  const entities = state.entities;
  const length = entities.length;
  const first = entities[0] as Entity | undefined;
  const last = entities[length - 1] as Entity | undefined;
  const memo = scannerSpatialMemo;
  if (memo !== undefined && memo.entitiesRef === entities && memo.length === length
    && memo.nextId === state.nextId && memo.first === first && memo.last === last) {
    return memo.index;
  }
  const index = getSpatialEntities(state);
  scannerSpatialMemo = {
    entitiesRef: entities, length, nextId: state.nextId, first, last, index,
  };
  return index;
}

/**
 * Cues to play for what changed since the last poll. The first poll only
 * records the world: a match resumed from a snapshot must not alert for every
 * unit that was already damaged.
 */
export function pollCues(
  watcher: CueWatcher, state: ReadonlyGameState, player: PlayerId, seconds: number,
): Cue[] {
  const self = seatValue(state.players, player);
  const cues: Cue[] = [];
  const hp = new Map<number, number>();
  const farms = new Map<number, { x: number; y: number }>();
  // Ground a farm of this player's still stands on, counting one being built
  // but not one that has been worked out: a spent farm is what we are
  // watching leave, so it cannot be its own replacement.
  const standing = new Set<string>();
  // When the final unit of food fills the farmer's arms, `updateGatherer`
  // walks home to bank that load before calling `reseedFarm` (#408). Hold the
  // grace clock while auto-reseed is on, affordable, and that farmer is still
  // bound to the spent farm on its banking trip (or on the single banking tick
  // immediately before `reseedFarm` runs).
  const canReseed = (self.reseedQueue ?? 0) > 0
    || (Boolean(self.autoReseedFarms)
      && !shortfall(state as GameState, player, buildingRulesFor(state as GameState, player, 'farm').cost));
  const farmCapacity = canReseed ? carryCapacityFor(state as GameState, player, 'farmer') : 0;
  const spentFarms = new Set<number>();
  const pendingReseedTargets = new Set<number>();
  const pendingReseedGrounds = new Set<string>();
  const ground = (at: { x: number; y: number }): string => `${at.x},${at.y}`;
  let attacked: 'under_attack' | 'under_attack_town' | undefined;
  let damaged: Entity[] | undefined;
  const pendingAlerts: AlertLocation[] = [];
  let priorityAlert: AlertLocation | undefined;

  if (watcher.battleZones.length > 0) {
    watcher.battleZones = watcher.battleZones.filter(
      zone => seconds >= zone.lastHitAt && seconds - zone.lastHitAt < ALERT_INTERVAL,
    );
  }
  if (watcher.lastAttackSoundAt !== undefined && seconds < watcher.lastAttackSoundAt) {
    watcher.lastAttackSoundAt = undefined;
  }

  // #438: only this seat's own things are watched, and a seat is never Gaia
  // (`PlayerId` is 1..5), so the ~22,000 static trees of a large board — all
  // in-bounds Gaia resource nodes — can be skipped wholesale through the
  // cached spatial index. Order is the ascending entity order the full scan
  // produced, so alert priority and farm bookkeeping stay identical.
  for (const entity of scannerSpatialIndex(state).nonResRefs) {
    if (entity.owner !== player) continue;
    if (!entity.dead) {
      hp.set(entity.id, entity.hp);
      const previous = watcher.hp.get(entity.id);
      if (previous !== undefined && entity.hp < previous) {
        (damaged ??= []).push(entity);
      }
      if (canReseed && entity.kind === 'villager' && entity.order.kind === 'gather') {
        const carried = entity.carrying?.amount ?? 0;
        if (carried === 0 || carried >= farmCapacity) {
          pendingReseedTargets.add(entity.order.targetId);
        }
        // v19 (#410): outer farms remember their fallow plot on the returning
        // farmer past corpse expiry, so hold the alert while that memory lives.
        if (entity.fallowFarm) {
          pendingReseedGrounds.add(ground(entity.fallowFarm));
        }
      }
    }
    if (entity.kind !== 'farm') continue;
    if (entity.dead) {
      spentFarms.add(entity.id);
      continue;
    }
    if ((entity.amount ?? 0) > 0) farms.set(entity.id, { ...entity.position });
    else if (entity.buildProgress === undefined) spentFarms.add(entity.id);
    if ((entity.amount ?? 0) > 0 || entity.buildProgress !== undefined) standing.add(ground(entity.position));
  }

  if (watcher.started && damaged !== undefined) {
    const radiusSq = BATTLE_ZONE_RADIUS * BATTLE_ZONE_RADIUS;
    const processDamaged = (entity: Entity, town: boolean): void => {
      const { x, y } = entity.position;
      let existing: BattleZone | undefined;
      let bestDistSq = radiusSq;
      for (const zone of watcher.battleZones) {
        const dx = zone.x - x;
        const dy = zone.y - y;
        const distSq = dx * dx + dy * dy;
        if (distSq <= bestDistSq) {
          bestDistSq = distSq;
          existing = zone;
        }
      }
      if (existing) {
        existing.lastHitAt = seconds;
        // First building hit inside an already-alerted unit battle zone: allow a
        // quiet visual & Spacebar upgrade without re-triggering the attack horn.
        if (town && !existing.town) {
          existing.town = true;
          const loc: AlertLocation = { x, y, kind: 'under_attack_town' };
          pendingAlerts.push(loc);
          if (!priorityAlert || priorityAlert.kind !== 'under_attack_town') {
            priorityAlert = loc;
          }
        }
        return;
      }
      if (watcher.battleZones.length >= MAX_BATTLE_ZONES) {
        let stalestIndex = 0;
        for (let i = 1; i < watcher.battleZones.length; i++) {
          if (watcher.battleZones[i].lastHitAt < watcher.battleZones[stalestIndex].lastHitAt) {
            stalestIndex = i;
          }
        }
        watcher.battleZones.splice(stalestIndex, 1);
      }
      watcher.battleZones.push({ x, y, at: seconds, lastHitAt: seconds, town });
      const kind = town ? 'under_attack_town' : 'under_attack';
      if (kind === 'under_attack_town') attacked = 'under_attack_town';
      else attacked ??= 'under_attack';
      const loc: AlertLocation = { x, y, kind };
      pendingAlerts.push(loc);
      if (!priorityAlert || (kind === 'under_attack_town' && priorityAlert.kind !== 'under_attack_town')) {
        priorityAlert = loc;
      }
    };
    // Buildings before units so simultaneous building + unit hits in one new
    // engagement create a single town-priority battle zone and alert.
    for (const entity of damaged) {
      if (isBuilding(entity.kind)) processDamaged(entity, true);
    }
    for (const entity of damaged) {
      if (!isBuilding(entity.kind)) processDamaged(entity, false);
    }
  }
  const fallow = new Map<number, { x: number; y: number; since: number }>();
  for (const [id, entry] of watcher.fallow) fallow.set(id, { ...entry });
  for (const [id, at] of watcher.farms) {
    if (!farms.has(id) && !fallow.has(id)) fallow.set(id, { ...at, since: seconds });
  }
  for (const [id, entry] of fallow) {
    // Something took the ground: sown again, and no news.
    if (standing.has(ground(entry))) fallow.delete(id);
    else if ((spentFarms.has(id) && pendingReseedTargets.has(id))
      || pendingReseedGrounds.has(ground(entry))) entry.since = seconds;
    else if (seconds - entry.since >= RESEED_GRACE) {
      cues.push('farm_depleted');
      const loc: AlertLocation = { x: entry.x, y: entry.y, kind: 'farm_depleted' };
      pendingAlerts.push(loc);
      if (!priorityAlert) priorityAlert = loc;
      fallow.delete(id);
    }
  }

  // One horn per new battle zone, subject to a short anti-burst floor so two
  // simultaneous distant flanks still ping both minimap zones without clipping audio.
  if (watcher.started && attacked) {
    const canSound = watcher.lastAttackSoundAt === undefined
      || seconds - watcher.lastAttackSoundAt >= ATTACK_AUDIO_MIN_INTERVAL;
    if (canSound) {
      cues.push(attacked);
      watcher.lastAttackSoundAt = seconds;
    }
  }

  if (watcher.started) {
    let ageUp = false;
    let techResearched = false;
    for (const key of self.researched.slice(watcher.researched)) {
      const tech = rulesForPlayer(state, player).technologies[key as TechKey];
      if (!tech) continue;
      if (tech.grantsAge !== undefined) ageUp = true;
      else techResearched = true;
    }
    // Age-up fanfare takes precedence over simultaneous automatic/secondary tech chimes.
    if (ageUp) cues.push('age_up');
    else if (techResearched) cues.push('tech_researched');
    const capped = self.populationCap > 0 && self.population >= self.populationCap;
    if (capped && !watcher.capped) cues.push('pop_capped');
    watcher.capped = capped;
    // #374: a seat can fall while an ally plays on, and the end of a team
    // match is a team result. Both are read from the roster, never guessed.
    const outcome = matchOutcome(state, player);
    // A final tick can eliminate the viewer too. Only the result sounds
    // then (nothing for a draw), not a second seat-level defeat.
    if (!outcome && !watcher.defeated && armySeat(state, player)?.defeated) cues.push('defeat');
    if (outcome && outcome !== 'draw' && !watcher.ended) cues.push(outcome);
  } else {
    watcher.capped = self.populationCap > 0 && self.population >= self.populationCap;
  }

  watcher.hp = hp;
  watcher.farms = farms;
  watcher.fallow = fallow;
  watcher.pendingAlerts = pendingAlerts;
  if (priorityAlert) watcher.lastAlert = priorityAlert;
  watcher.researched = self.researched.length;
  watcher.defeated = armySeat(state, player)?.defeated === true;
  watcher.ended = matchOver(state);
  watcher.started = true;
  return cues;
}

/** Non-wood, non-farm natural resources whose depletion is worth alerting on. */
export type DepletedResourceKind = 'gold' | 'stone' | 'berries';

/** Cooldown (game seconds) per resource kind so adjacent mines/bushes emptying
 * together produce one clean notice instead of spamming the HUD. */
export const RESOURCE_DEPLETED_COOLDOWN = 8;

/** Cooldown (game seconds) per building kind so losing a row of houses or walls
 * produces one clean notice instead of flooding the HUD. */
export const BUILDING_DESTROYED_COOLDOWN = 5;

export type WorldAlert =
  | { kind: 'resource_depleted'; resource: DepletedResourceKind; position: { x: number; y: number } }
  | { kind: 'building_destroyed'; building: BuildingKind; position: { x: number; y: number } };

export interface WorldAlertWatcher {
  /** Natural resources actively gathered by `player`'s villagers on the last poll. */
  workedResources: Map<number, { resource: DepletedResourceKind; position: { x: number; y: number } }>;
  /** Completed non-farm buildings owned by `player` on the last poll. */
  buildings: Map<number, { building: BuildingKind; position: { x: number; y: number } }>;
  /** Last alert time (game seconds) per resource kind. */
  resourceAlertAt: Map<DepletedResourceKind, number>;
  /** Last alert time (game seconds) per building kind. */
  buildingAlertAt: Map<BuildingKind, number>;
  started: boolean;
}

export const createWorldAlertWatcher = (): WorldAlertWatcher => ({
  workedResources: new Map(),
  buildings: new Map(),
  resourceAlertAt: new Map(),
  buildingAlertAt: new Map(),
  started: false,
});

/** Cached `id → (entity, state.entities index)` over the spatial index's
 * in-bounds Gaia resource list (#438). Keyed by the index object itself:
 * `getSpatialEntities` rebuilds a fresh index whenever resources change and
 * never mutates a resource list in place, so index identity is the whole
 * invalidation signal — a per-id lookup costs O(1) with no per-poll walk
 * over the ~22,000 trees of a large board and no staleness window. */
export function resourceTargetsById(
  spatial: SpatialEntityIndex,
): Map<number, { index: number; entity: Entity }> {
  let targets = resourceTargetCache.get(spatial);
  if (targets === undefined) {
    targets = new Map<number, { index: number; entity: Entity }>();
    for (let k = 0; k < spatial.resCount; k++) {
      const entity = spatial.resRefs[k];
      targets.set(entity.id, { index: spatial.resIndices[k], entity });
    }
    resourceTargetCache.set(spatial, targets);
  }
  return targets;
}

const resourceTargetCache = new WeakMap<SpatialEntityIndex, Map<number, { index: number; entity: Entity }>>();

function depletionResourceKind(entity: Pick<Entity, 'kind' | 'resourceKind' | 'node'>): DepletedResourceKind | undefined {
  if (entity.kind !== 'resource') return undefined;
  if (entity.resourceKind === 'gold') return 'gold';
  if (entity.resourceKind === 'stone') return 'stone';
  if (entity.resourceKind === 'food' && entity.node === 'berries') return 'berries';
  return undefined;
}

/**
 * Presentation-only, fog-safe watcher for natural resource depletion (gold,
 * stone, berries actively gathered by `player`'s own villagers) and completed
 * own non-farm building destruction.
 *
 * - First poll records a silent baseline (resumed snapshots never spam).
 * - Never alerts on enemy-depleted resources or resources in fog.
 * - Excludes wood (trees empty constantly) and farms (`farm_depleted` handles
 *   farms with auto-reseed grace).
 */
export function pollWorldAlerts(
  watcher: WorldAlertWatcher,
  state: ReadonlyGameState,
  player: PlayerId,
  seconds: number,
): WorldAlert[] {
  const alerts: WorldAlert[] = [];
  // #438: own villagers and buildings are never Gaia resource nodes, so the
  // cached spatial index's non-resource list carries them without walking
  // the trees; the resource nodes themselves are resolved per id below.
  const spatial = scannerSpatialIndex(state);
  const nonRes = spatial.nonResRefs;
  const gatherTargetIds = new Set<number>();
  const buildings = new Map<number, { building: BuildingKind; position: { x: number; y: number } }>();
  // Non-resource entities by id, with their true entity-array index so the
  // gathered-target order below can match the full scan this replaces.
  const nonResById = new Map<number, { index: number; entity: Entity }>();
  // Resource nodes by id, built on first use: boards where nobody gathers
  // never pay for it, and the map survives until the index is rebuilt.
  let resourceById: Map<number, { index: number; entity: Entity }> | undefined;
  const resourceTargets = (): Map<number, { index: number; entity: Entity }> =>
    resourceById ??= resourceTargetsById(spatial);

  for (let m = 0, len = nonRes.length; m < len; m++) {
    const entity = nonRes[m];
    nonResById.set(entity.id, { index: spatial.nonResIndices[m], entity });
    if (entity.dead) continue;
    if (entity.owner !== player) continue;
    if (entity.kind === 'villager' && entity.order.kind === 'gather') {
      gatherTargetIds.add(entity.order.targetId);
    } else if (isBuilding(entity.kind) && entity.kind !== 'farm' && entity.buildProgress === undefined) {
      buildings.set(entity.id, { building: entity.kind, position: { ...entity.position } });
    }
  }

  const workedResources = new Map<number, { resource: DepletedResourceKind; position: { x: number; y: number } }>();
  if (gatherTargetIds.size > 0) {
    // Resolve each gathered node by id instead of scanning the board, then
    // emit in the ascending entity-array order the full scan produced, so
    // simultaneous depletions still announce in the same sequence.
    const gathered: { index: number; id: number; resource: DepletedResourceKind; position: { x: number; y: number } }[] = [];
    for (const id of gatherTargetIds) {
      const hit = resourceTargets().get(id) ?? nonResById.get(id);
      if (!hit) continue;
      const entity = hit.entity;
      if (entity.dead || (entity.amount ?? 0) <= 0) continue;
      const resource = depletionResourceKind(entity);
      if (!resource) continue;
      gathered.push({ index: hit.index, id: entity.id, resource, position: { ...entity.position } });
    }
    gathered.sort((a, b) => a.index - b.index);
    for (const target of gathered) {
      workedResources.set(target.id, { resource: target.resource, position: target.position });
    }
  }

  if (watcher.started) {
    for (const [id, tracked] of watcher.workedResources) {
      // A tracked node is still living exactly when the entity with this id
      // sits in the array alive with food left in it — the same membership
      // the old full-board living set answered, read per id instead.
      const living = resourceTargets().get(id) ?? nonResById.get(id);
      if (living && !living.entity.dead && living.entity.kind === 'resource' && (living.entity.amount ?? 0) > 0) continue;
      if (!isTileVisible(state as GameState, player, tracked.position.x, tracked.position.y)) continue;
      const last = watcher.resourceAlertAt.get(tracked.resource);
      if (last !== undefined && seconds - last < RESOURCE_DEPLETED_COOLDOWN) continue;
      watcher.resourceAlertAt.set(tracked.resource, seconds);
      alerts.push({
        kind: 'resource_depleted',
        resource: tracked.resource,
        position: { ...tracked.position },
      });
    }

    for (const [id, tracked] of watcher.buildings) {
      if (buildings.has(id)) continue;
      const last = watcher.buildingAlertAt.get(tracked.building);
      if (last !== undefined && seconds - last < BUILDING_DESTROYED_COOLDOWN) continue;
      watcher.buildingAlertAt.set(tracked.building, seconds);
      alerts.push({
        kind: 'building_destroyed',
        building: tracked.building,
        position: { ...tracked.position },
      });
    }
  }

  watcher.workedResources = workedResources;
  watcher.buildings = buildings;
  watcher.started = true;
  return alerts;
}

/** Human-readable HUD message for a `WorldAlert`. */
export function formatWorldAlert(
  alert: WorldAlert,
  displayName: (kind: BuildingKind) => string,
): string {
  if (alert.kind === 'resource_depleted') {
    if (alert.resource === 'gold') return 'Gold mine depleted.';
    if (alert.resource === 'stone') return 'Stone mine depleted.';
    return 'Forage bush depleted.';
  }
  // A destroyed, deleted or captured building all just disappear from the list.
  return `Your ${displayName(alert.building)} was lost!`;
}
