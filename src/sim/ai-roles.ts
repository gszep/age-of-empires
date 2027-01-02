/**
 * Opt-in co-op AI tactical roles & fog-safe allied assistance coordination.
 *
 * Purely additive layer on top of `exampleAiCommands`: default 1v1 behavior
 * and all historical replays remain 100% untouched. Every tactical decision
 * reads ONLY the AI's own team-shared `SimulationObservation` (zero omniscient
 * fog cheating).
 */
import { exampleAiCommands } from './ai';
import { observedEnemy } from './ai-siege';
import { armySeat, occupiedSeats } from './army-teams';
import { isAnimal, isUnit } from './data';
import type { SimulationObservation } from './observe';
import type { Command, PlayerId, ReadonlyGameState, ResourceKind } from './types';

export type CoopAiRole = 'flank-archers' | 'pocket-boom' | 'frontline-infantry';

export interface CoopRoleProfile {
  id: CoopAiRole;
  label: string;
  aiOptions: { blacksmith?: boolean; siege?: boolean };
  defenseRadius: number;
  /** Minimum resource buffer kept after sending a 100-unit allied tribute. */
  tributeReserve: { food: number; wood: number; gold: number };
}

export const COOP_ROLE_PROFILES: Record<CoopAiRole, CoopRoleProfile> = {
  'flank-archers': {
    id: 'flank-archers',
    label: 'Flank Archers',
    aiOptions: { blacksmith: true },
    defenseRadius: 16,
    tributeReserve: { food: 350, wood: 350, gold: 250 },
  },
  'pocket-boom': {
    id: 'pocket-boom',
    label: 'Pocket Boom',
    aiOptions: { blacksmith: true, siege: true },
    defenseRadius: 18,
    tributeReserve: { food: 300, wood: 300, gold: 200 },
  },
  'frontline-infantry': {
    id: 'frontline-infantry',
    label: 'Frontline Infantry',
    aiOptions: { blacksmith: true },
    defenseRadius: 16,
    tributeReserve: { food: 350, wood: 350, gold: 250 },
  },
};

export interface AlliedTributeOptions {
  role?: CoopAiRole;
  /** Optional allied stockpile snapshot when teammates share resource requests. */
  allyResources?: Partial<Record<PlayerId, { food: number; wood: number; gold: number }>>;
  lastTributeTime?: number;
  cooldownSeconds?: number;
}

export interface CoopAiOptions extends AlliedTributeOptions {
  aiOptions?: Parameters<typeof exampleAiCommands>[1];
}

const TRIBUTE_AMOUNT = 100;
const DEFAULT_TRIBUTE_COOLDOWN_SECONDS = 30;
const CRITICAL_ALLY_RESOURCE = 100;
const TRIBUTE_RESOURCES: readonly ('food' | 'wood' | 'gold')[] = ['food', 'wood', 'gold'];

const isMilitaryKind = (kind: string): boolean =>
  isUnit(kind as never) && !isAnimal(kind as never)
  && kind !== 'villager' && kind !== 'trade-cart' && kind !== 'trade-cog' && kind !== 'fishing-ship';

/**
 * Deterministically assign AoE2 co-op roles (`flank-archers`, `pocket-boom`,
 * `frontline-infantry`) to a team's occupied seats based on each seat's Town
 * Center proximity to the opposing team's centroid.
 */
export function assignTeamRoles(state: ReadonlyGameState, team: number): Map<PlayerId, CoopAiRole> {
  const roles = new Map<PlayerId, CoopAiRole>();
  const seats = occupiedSeats(state);
  const teamSeats = seats.filter(id => armySeat(state, id)?.team === team);
  if (!teamSeats.length) return roles;
  if (teamSeats.length === 1) {
    roles.set(teamSeats[0], 'frontline-infantry');
    return roles;
  }

  // Measure distance from map centre so role assignment never inspects
  // shrouded enemy Town Center coordinates.
  const mapCenter = { x: state.width / 2, y: state.height / 2 };

  const ranked = teamSeats.map(id => {
    const tc = state.entities.find(e => e.owner === id && e.kind === 'town-center' && !e.dead);
    const dist = tc
      ? Math.hypot(tc.position.x - mapCenter.x, tc.position.y - mapCenter.y)
      : Infinity;
    return { id, dist };
  }).sort((a, b) => a.dist - b.dist || a.id - b.id);

  // Farthest seat from the enemy front is the pocket; closest is frontline/flank.
  const pocket = ranked[ranked.length - 1];
  roles.set(pocket.id, 'pocket-boom');
  if (ranked.length === 2) {
    roles.set(ranked[0].id, 'flank-archers');
  } else {
    roles.set(ranked[0].id, 'frontline-infantry');
    for (let i = 1; i < ranked.length - 1; i++) {
      roles.set(ranked[i].id, 'flank-archers');
    }
  }
  return roles;
}

/**
 * Pure fog-safe allied defense planner: inspects ONLY `observation.entities`
 * (team-shared visibility) to detect visible enemies threatening an allied Town
 * Center or allied villagers, rallying this AI's idle military units to defend.
 */
export function planAlliedDefenseCommands(
  observation: SimulationObservation,
  role: CoopAiRole = 'frontline-infantry',
): Command[] {
  if (observation.winner || observation.teamVictory || observation.defeated?.includes(observation.player)) return [];
  const rawAllies = observation.allies;
  if (!rawAllies || rawAllies.length === 0) return [];
  const defeated = observation.defeated;
  let allyMask = 0;
  for (let i = 0; i < rawAllies.length; i++) {
    const id = rawAllies[i];
    if (!defeated || !defeated.includes(id)) allyMask |= 1 << id;
  }
  if (allyMask === 0) return [];

  const profile = COOP_ROLE_PROFILES[role];
  const player = observation.player;
  const entities = observation.entities;
  type ObsEnt = SimulationObservation['entities'][number];
  const alliedAssets: ObsEnt[] = [];
  const visibleEnemies: ObsEnt[] = [];
  const defenders: number[] = [];
  for (let i = 0, len = entities.length; i < len; i++) {
    const e = entities[i];
    if (e.kind === 'resource' || e.hp <= 0) continue;
    const owner = e.owner;
    if (owner === 0) continue;
    if (owner === player) {
      if (e.order === 'idle' && isMilitaryKind(e.kind)) defenders.push(e.id);
    } else if ((allyMask & (1 << owner)) !== 0) {
      if (e.kind === 'town-center' || e.kind === 'villager') alliedAssets.push(e);
    } else if (observedEnemy(observation, owner) && isMilitaryKind(e.kind)) {
      visibleEnemies.push(e);
    }
  }
  if (!alliedAssets.length || !visibleEnemies.length || !defenders.length) return [];

  const baseRadius = profile.defenseRadius;
  let bestThreat: { enemy: ObsEnt; score: number } | undefined;
  for (let ei = 0, eLen = visibleEnemies.length; ei < eLen; ei++) {
    const enemy = visibleEnemies[ei];
    const ex = enemy.x, ey = enemy.y;
    for (let ai = 0, aLen = alliedAssets.length; ai < aLen; ai++) {
      const asset = alliedAssets[ai];
      const damaged = asset.hp < asset.maxHp;
      const radius = damaged ? baseRadius + 4 : baseRadius;
      const dx = ex - asset.x;
      if (dx > radius || dx < -radius) continue;
      const dy = ey - asset.y;
      if (dy > radius || dy < -radius) continue;
      const dist = Math.hypot(dx, dy);
      if (dist > radius) continue;
      // Prioritize threats near allied Town Centers and damaged assets.
      const priority = dist - (asset.kind === 'town-center' ? 6 : 0) - (damaged ? 4 : 0);
      if (!bestThreat || priority < bestThreat.score
        || (priority === bestThreat.score && enemy.id < bestThreat.enemy.id)) {
        bestThreat = { enemy, score: priority };
      }
    }
  }
  if (!bestThreat) return [];

  defenders.sort((a, b) => a - b);
  return [{
    kind: 'order',
    player,
    entityIds: defenders,
    target: { x: bestThreat.enemy.x, y: bestThreat.enemy.y },
    targetId: bestThreat.enemy.id,
  }];
}

/**
 * Pure bounded & cooldown-gated allied tribute planner: sends at most one
 * 100-unit tribute when this AI has a completed Market, surplus above its role
 * reserve, and a living ally in need (critical resource shortage or besieged).
 */
export function planAlliedTributeCommands(
  observation: SimulationObservation,
  options: AlliedTributeOptions = {},
): Command[] {
  if (observation.winner || observation.teamVictory || observation.defeated?.includes(observation.player)) return [];
  if (!observation.market) return [];
  const cooldown = options.cooldownSeconds ?? DEFAULT_TRIBUTE_COOLDOWN_SECONDS;
  if (options.lastTributeTime !== undefined && observation.time - options.lastTributeTime < cooldown) return [];

  const allies = (observation.allies ?? []).filter(id => !observation.defeated?.includes(id));
  if (!allies.length) return [];

  const profile = COOP_ROLE_PROFILES[options.role ?? 'pocket-boom'];
  const totalCost = TRIBUTE_AMOUNT + observation.market.tributeFee;
  const selfStock = { food: observation.food, wood: observation.wood, gold: observation.gold };

  // 1) Explicit allied shortage telemetry (if supplied): fund the lowest resource < 100.
  if (options.allyResources) {
    let best: { recipient: PlayerId; resource: ResourceKind; need: number } | undefined;
    for (const ally of allies) {
      const stock = options.allyResources[ally];
      if (!stock) continue;
      for (const res of TRIBUTE_RESOURCES) {
        if (stock[res] >= CRITICAL_ALLY_RESOURCE) continue;
        if (selfStock[res] - totalCost < profile.tributeReserve[res]) continue;
        if (!best || stock[res] < best.need || (stock[res] === best.need && ally < best.recipient)) {
          best = { recipient: ally, resource: res, need: stock[res] };
        }
      }
    }
    if (best) {
      return [{
        kind: 'tribute',
        player: observation.player,
        recipient: best.recipient,
        resource: best.resource,
        amount: TRIBUTE_AMOUNT,
      }];
    }
    return [];
  }

  // 2) Observation-only fallback: if a living ally has a damaged TC or lags
  // significantly in score, send our largest surplus resource above reserve.
  const selfScore = observation.scores?.[observation.player] ?? 0;
  const laggingAlly = allies.find(ally => {
    const allyScore = observation.scores?.[ally] ?? 0;
    if (selfScore > 200 && allyScore < selfScore * 0.75) return true;
    const entities = observation.entities;
    for (let i = 0, len = entities.length; i < len; i++) {
      const e = entities[i];
      if (e.owner === ally && e.kind === 'town-center' && e.hp > 0 && e.hp < e.maxHp) return true;
    }
    return false;
  });
  if (!laggingAlly) return [];

  let bestRes: ('food' | 'wood' | 'gold') | undefined;
  let bestSurplus = 0;
  for (const res of TRIBUTE_RESOURCES) {
    const surplus = selfStock[res] - totalCost - profile.tributeReserve[res];
    if (surplus > bestSurplus) {
      bestSurplus = surplus;
      bestRes = res;
    }
  }
  if (!bestRes) return [];

  return [{
    kind: 'tribute',
    player: observation.player,
    recipient: laggingAlly,
    resource: bestRes,
    amount: TRIBUTE_AMOUNT,
  }];
}

/**
 * Unified opt-in co-op AI wrapper: layers role options, allied base defense,
 * and bounded market tribute on top of `exampleAiCommands`. In 1v1 matches
 * (no allies), delegates directly to `exampleAiCommands`.
 */
export function coopAiCommands(
  observation: SimulationObservation,
  options: CoopAiOptions = {},
): Command[] {
  const role = options.role ?? 'frontline-infantry';
  const baseCommands = exampleAiCommands(observation, {
    ...COOP_ROLE_PROFILES[role].aiOptions,
    ...options.aiOptions,
  });
  if (!observation.allies?.length) return baseCommands;

  const defense = planAlliedDefenseCommands(observation, role);
  let filteredBase = baseCommands;
  let filteredDefense = defense;
  if (defense.length) {
    // Keep defenders already rallied to protect our own Town Center (#453)
    // from being pulled away to an allied base.
    const ownTc = observation.entities.find(e => e.owner === observation.player && e.kind === 'town-center' && e.hp > 0);
    const homeDefendingIds = new Set<number>();
    if (ownTc) {
      for (let i = 0; i < baseCommands.length; i++) {
        const c = baseCommands[i];
        if (c.kind === 'order' && c.targetId !== undefined
          && Math.hypot(c.target.x - ownTc.x, c.target.y - ownTc.y) <= 14) {
          for (let j = 0; j < c.entityIds.length; j++) homeDefendingIds.add(c.entityIds[j]);
        }
      }
    }
    if (homeDefendingIds.size) {
      const keptDefense: Command[] = [];
      for (let i = 0; i < defense.length; i++) {
        const c = defense[i];
        if (c.kind !== 'order') { keptDefense.push(c); continue; }
        const kept = c.entityIds.filter(id => !homeDefendingIds.has(id));
        if (kept.length) keptDefense.push({ ...c, entityIds: kept });
      }
      filteredDefense = keptDefense;
    }
    const defendedIds = new Set<number>();
    for (let i = 0; i < filteredDefense.length; i++) {
      const c = filteredDefense[i];
      if (c.kind === 'order') {
        for (let j = 0; j < c.entityIds.length; j++) defendedIds.add(c.entityIds[j]);
      }
    }
    if (defendedIds.size) {
      filteredBase = baseCommands.filter(c => !(c.kind === 'order' && c.entityIds.some(id => defendedIds.has(id))));
    }
  }
  const tribute = planAlliedTributeCommands(observation, options);
  if (!filteredDefense.length && !tribute.length) return filteredBase;
  return [...filteredBase, ...filteredDefense, ...tribute];
}
