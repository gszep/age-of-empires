import { TICK_SECONDS, isAnimal, isUnit } from './data';
import { getSpatialEntities } from './visibility';
import type { Entity, GameState, PlayerId, TeamVictory } from './types';
import { buildingRulesForEntity, playerAttributeFor, unitRulesForEntity, populationLimitFor, withRulesCache } from './rules';
import { wonderCountdowns } from './wonder';
import { researchCostFor, technologyRequirementsMet } from './technologies';
import { COMMODITIES, marketQuote, tributeFee } from './market';
import { TREASON_GOLD, treasonMarkers } from './regicide';
import { rulesForPlayer } from './civilizations';
import { fireChargeOf } from './fire-charge';
import type { ObservedEntity, PlayerObservation, RememberedEntityObservation } from '../protocol/types';
import { PROTOCOL_VERSION } from '../protocol/types';
import { observedTerrain } from '../protocol/terrain';
import { garrisonCount, hasGarrisonFlag } from './garrison';
import { alliedSeats, occupiedSeats, sameSide, seatRecords, seatValue } from './army-teams';
import { calculateAllScores } from './score';

/** Kind identity is public; memory must never consult the hidden live actor. */
function isLivestock(state: GameState, entity: Pick<Entity, 'kind' | 'owner'>): boolean {
  if (entity.kind === 'resource') return false;
  const rules = rulesForPlayer(state, entity.owner);
  return isAnimal(entity.kind, rules) && rules.units[entity.kind].herdRange !== undefined;
}

const zeroRowCache = new Map<number, string>();
const latin1Decoder = new TextDecoder('latin1');
let rowByteBuf = new Uint8Array(256);

function encodeExploredRows(exploredGrid: readonly number[], width: number, height: number): string[] {
  const rows: string[] = new Array(height);
  if (width === 0) {
    rows.fill('');
    return rows;
  }
  let zeroRow = zeroRowCache.get(width);
  if (zeroRow === undefined) {
    zeroRow = '0'.repeat(width);
    zeroRowCache.set(width, zeroRow);
  }
  if (rowByteBuf.length < width) {
    rowByteBuf = new Uint8Array(width);
  }
  const sliceView = rowByteBuf.length === width ? rowByteBuf : rowByteBuf.subarray(0, width);
  for (let y = 0; y < height; y++) {
    const offset = y * width;
    let anyNonZero = 0;
    let nonBit = false;
    for (let x = 0; x < width; x++) {
      const v = exploredGrid[offset + x];
      if (v !== 0 && v !== 1) { nonBit = true; break; }
      anyNonZero |= v;
      sliceView[x] = 48 + v;
    }
    if (nonBit) {
      rows[y] = exploredGrid.slice(offset, offset + width).join('');
    } else if (anyNonZero === 0) {
      rows[y] = zeroRow;
    } else {
      rows[y] = latin1Decoder.decode(sliceView);
    }
  }
  return rows;
}

let obsHitIndices = new Int32Array(1024);

function observeEntity(state: GameState, entity: Entity, player: PlayerId): ObservedEntity {
  const observed: ObservedEntity = {
    id: entity.id,
    kind: entity.kind,
    owner: entity.owner,
    x: Math.round(entity.position.x * 100) / 100,
    y: Math.round(entity.position.y * 100) / 100,
    hp: entity.dead ? 0 : Math.max(0, Math.ceil(entity.hp)),
    maxHp: entity.maxHp,
  };
  if (isLivestock(state, entity)) observed.livestock = true;
  if (entity.resourceKind) observed.resource = entity.resourceKind;
  if (entity.node) observed.node = entity.node;
  if (entity.amount !== undefined) observed.amount = Math.floor(entity.amount);
  if (entity.buildProgress !== undefined) observed.buildProgress = Math.round(entity.buildProgress * 1000) / 1000;
  if (hasGarrisonFlag(entity)) observed.hasGarrison = true;
  if (isUnit(entity.kind) && entity.relics?.length) observed.carryingRelic = true;
  if (entity.owner === player) {
    // Orders, activities, carried loads, and production stay hidden from opponents.
    observed.activity = entity.activity;
    observed.order = entity.order.kind;
    if (entity.relics?.length) observed.relics = entity.relics.length;
    if (entity.faith !== undefined) observed.faith = Math.floor(entity.faith);
    if (isUnit(entity.kind)) {
      const charge = fireChargeOf(state, entity) ?? unitRulesForEntity(state, entity).alternateAttack;
      if (charge) observed.charge = { current: Math.round((entity.charge ?? charge.maximum) * 1000) / 1000, maximum: charge.maximum };
    }
    if (entity.kind === 'town-center') observed.townBell = !!entity.townBell;
    if (entity.order.kind === 'build') observed.buildTargetId = entity.order.targetId;
    if (entity.order.kind === 'gather') observed.gatherTargetId = entity.order.targetId;
    if (entity.carrying) {
      // Task identity is simulation memory for a depleted target, not part of
      // the public resource-load schema.
      const { task, ...load } = entity.carrying;
      observed.carrying = load;
    }
    if (entity.garrison?.length) observed.garrisoned = garrisonCount(entity);
    // Production clocks hold remaining work. Agents need game-time seconds,
    // including the owner's active production/research speed modifiers.
    const workRate = entity.training || entity.researching
      ? buildingRulesForEntity(state, entity).workRate ?? 1 : 1;
    if (entity.training) {
      observed.training = {
        kind: entity.training.kind,
        remainingSeconds: Math.round(entity.training.remainingTicks / workRate * TICK_SECONDS * 100) / 100,
      };
    }
    // What it is researching, on the same terms. A strategy that cannot see
    // this has no way to tell "the age is on its way" from "the age was
    // refused", and re-issues the command every decision.
    if (entity.researching) {
      observed.researching = {
        tech: entity.researching.tech,
        remainingSeconds: Math.round(entity.researching.remainingTicks / workRate * TICK_SECONDS * 100) / 100,
      };
    }
    // Observation consumers must not be able to mutate the authoritative queue.
    if (entity.researchQueue?.length) {
      observed.researchQueue = [...entity.researchQueue];
    }
  }
  return observed;
}

/** Army-only extension for simulation consumers. The legacy 1v1 protocol
 * and its JSON schema do not transport army matches. */
export interface SimulationObservation extends PlayerObservation {
  allies?: PlayerId[];
  enemies?: PlayerId[];
  defeated?: PlayerId[];
  teamVictory?: TeamVictory;
}

/** Canonical player-filtered observation; the only sanctioned agent input. */
export function observe(state: GameState, player: PlayerId): SimulationObservation {
  return withRulesCache(() => observeBody(state, player));
}

function observeBody(state: GameState, player: PlayerId): SimulationObservation {
  const self = seatValue(state.players, player);
  const visibility = seatValue(state.visibility, player);
  const occupied = self.id === player;
  const visibleGrid = visibility.visible;
  const width = state.width;
  const height = state.height;
  const visibleIds = new Set<number>();
  const ownedCompletedBuildings = new Set<Entity['kind']>();
  let entities: ObservedEntity[] = [];
  const spatial = getSpatialEntities(state);
  const { nonResIndices, nonResRefs, tileHead, resNext, resIndices, resRefs } = spatial;
  for (let m = 0, mLen = nonResRefs.length; m < mLen; m++) {
    const entity = nonResRefs[m];
    if (entity.owner === player && !entity.dead && entity.buildProgress === undefined) {
      ownedCompletedBuildings.add(entity.kind);
    }
  }
  if (occupied) {
    const allEntities = state.entities;
    if (obsHitIndices.length < allEntities.length) {
      let cap = obsHitIndices.length * 2;
      while (cap < allEntities.length) cap *= 2;
      obsHitIndices = new Int32Array(cap);
    }
    let hitCount = 0;
    for (let m = 0, mLen = nonResRefs.length; m < mLen; m++) {
      const entity = nonResRefs[m];
      const owner = entity.owner;
      if (owner === 0 || !sameSide(state, player, owner)) {
        const px = entity.position.x, py = entity.position.y;
        if (px < 0 || py < 0 || px >= width || py >= height) continue;
        if (visibleGrid[Math.floor(py) * width + Math.floor(px)] !== 1) continue;
      }
      if (entity.dead && !(isAnimal(entity.kind, rulesForPlayer(state, owner)) && (entity.amount ?? 0) > 0)) continue;
      obsHitIndices[hitCount++] = nonResIndices[m];
    }
    const area = Math.min(width * height, visibleGrid.length);
    for (let t = 0; t < area; t++) {
      if (visibleGrid[t] !== 1) continue;
      for (let k = tileHead[t]; k !== -1; k = resNext[k]) {
        if (!resRefs[k].dead) obsHitIndices[hitCount++] = resIndices[k];
      }
    }
    const sorted = obsHitIndices.subarray(0, hitCount);
    sorted.sort();
    entities = new Array<ObservedEntity>(hitCount);
    for (let h = 0; h < hitCount; h++) {
      const entity = allEntities[sorted[h]];
      visibleIds.add(entity.id);
      entities[h] = observeEntity(state, entity, player);
    }
  }
  const memory: RememberedEntityObservation[] = Object.values(visibility.memory)
    .filter(remembered => !visibleIds.has(remembered.id))
    .sort((a, b) => a.id - b.id)
    .map(remembered => ({
      ...remembered,
      ...(isLivestock(state, remembered) ? { livestock: true as const } : {}),
      lastSeenAt: Math.round(remembered.lastSeenAt * TICK_SECONDS * 100) / 100,
    }));
  const explored = encodeExploredRows(visibility.explored, width, height);
  const populationLimit = populationLimitFor(state, player);
  const allScores = calculateAllScores(state);
  const seats = occupiedSeats(state);
  const observation: SimulationObservation = {
    version: PROTOCOL_VERSION,
    // Every occupied seat, ascending: legacy observations still carry
    // exactly seats 1 and 2; an army match (#374) scores all its seats.
    scores: seatRecords(seats, seat => seatValue(allScores, seat).total),
    mode: state.mode ?? 'random-map',
    time: Math.round(state.tick * TICK_SECONDS * 100) / 100,
    player,
    mapWidth: state.width,
    mapHeight: state.height,
    food: self.food,
    wood: self.wood,
    gold: self.gold,
    stone: self.stone,
    population: self.population,
    populationCap: self.populationCap,
    ...(Number.isFinite(populationLimit) ? { populationLimit } : {}),
    civilization: self.civilization,
    age: self.age,
    ...(self.autoReseedFarms !== undefined ? { autoReseedFarms: self.autoReseedFarms } : {}),
    researched: [...self.researched],
    entities,
    memory,
    explored,
    terrain: observedTerrain(state, player),
  };
  if (state.armies) {
    observation.allies = alliedSeats(state, player);
    observation.enemies = seats.filter(id => id !== player && !observation.allies!.includes(id));
    observation.defeated = state.armies.seats.filter(s => s.defeated).map(s => s.id);
    if (state.teamVictory) observation.teamVictory = { team: state.teamVictory.team, seats: [...state.teamVictory.seats] };
  }
  if (state.winner) observation.winner = state.winner;
  if (state.draw) observation.draw = true;
  if (state.mode === 'regicide') observation.treason = {
    goldCost: TREASON_GOLD, available: ownedCompletedBuildings.has('castle'),
    untilTick: state.treasonUntil?.[player] ?? 0,
    kings: treasonMarkers(state, player).map(k => ({ owner: k.owner, x: k.position.x, y: k.position.y })),
  };
  const modifiedResearchPrices = (playerAttributeFor(state, player, 'researchCostMod') ?? 0) !== 0;
  observation.researchCosts = Object.fromEntries(Object.entries(rulesForPlayer(state, player).technologies)
    .filter(([key, tech]) => !(state.mode === 'regicide' && tech.effects.some(e => e.resource === 'spies'))
      && (modifiedResearchPrices || tech.effects.some(e => e.resource === 'spies'))
      && !self.researched.includes(key) && tech.requiresAge <= self.age && technologyRequirementsMet(state, player, tech)
      && ownedCompletedBuildings.has(tech.researchedAt))
    .map(([key]) => [key, researchCostFor(state, player, key)]));
  if (ownedCompletedBuildings.has('market')) observation.market = {
    buy: Object.fromEntries(COMMODITIES.map(r => [r, marketQuote(state, player, r, 'buy').gold])) as Record<'wood' | 'food' | 'stone', number>,
    sell: Object.fromEntries(COMMODITIES.map(r => [r, marketQuote(state, player, r, 'sell').gold])) as Record<'wood' | 'food' | 'stone', number>,
    tributeFee: tributeFee(state, player, 100),
  };
  const wonders = state.wonderCountdowns?.length ? wonderCountdowns(state) : [];
  if (wonders.length) observation.wonderCountdowns = wonders.map(timer => {
    // wonderCountdowns has already checked that this standing entity exists.
    const entity = state.entities.find(e => e.id === timer.entityId)!;
    return {
      owner: timer.owner,
      entityId: timer.entityId,
      x: entity.position.x,
      y: entity.position.y,
      remainingSeconds: Math.max(0, Math.round((timer.finishTick - state.tick) * TICK_SECONDS * 100) / 100),
    };
  });
  return observation;
}

/**
 * Army observations carry their own public relations. Older callers can
 * still supply the roster as a fallback.
 */
export function describeObservation(
  observation: SimulationObservation,
  state?: Pick<GameState, 'players' | 'armies'>,
): string {
  if (state) seatValue(state.players, observation.player);
  const mine = observation.entities.filter(e => e.owner === observation.player);
  const allies = observation.allies ?? (state?.armies ? alliedSeats(state, observation.player) : undefined);
  const enemies = observation.entities.filter(e => e.owner !== 0 && e.owner !== observation.player && !allies?.includes(e.owner));
  const nodes = [
    ...observation.entities.filter(e => e.kind === 'resource'),
    ...observation.memory.filter(e => e.kind === 'resource'),
  ];
  const countByKind = (entities: { kind: string }[]) => {
    const counts = new Map<string, number>();
    for (const entity of entities) counts.set(entity.kind, (counts.get(entity.kind) ?? 0) + 1);
    return [...counts.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([kind, count]) => `${count} ${kind}`)
      .join(', ');
  };
  const idle = mine.filter(e => e.order === 'idle' && isUnit(e.kind as never)).length;
  const parts = [
    `t=${observation.time.toFixed(1)}`,
    `p${observation.player}`,
    `mode=${observation.mode}`,
    `food=${observation.food} wood=${observation.wood} gold=${observation.gold} stone=${observation.stone} pop=${observation.population}/${observation.populationCap}`,
    `population limit=${observation.populationLimit ?? 'unbounded'}`,
    `age=${observation.age}${observation.researched.length ? ` researched=${observation.researched.join(',')}` : ''}`,
    `own: ${countByKind(mine) || 'none'}${idle ? ` (${idle} idle)` : ''}`,
    `enemy seen: ${countByKind(enemies) || 'none'}`,
    `remembered: ${observation.memory.length}`,
    `resource nodes: ${nodes.filter(e => e.resource === 'food').length} food, ${nodes.filter(e => e.resource === 'wood').length} wood, ${nodes.filter(e => e.resource === 'gold').length} gold, ${nodes.filter(e => e.resource === 'stone').length} stone`,
  ];
  if (allies) {
    const foes = observation.enemies ?? (state ? occupiedSeats(state).filter(seat => seat !== observation.player && !allies.includes(seat)) : []);
    parts.push(`allies: ${allies.map(seat => `p${seat}`).join(',') || 'none'}`);
    parts.push(`enemies: ${foes.map(seat => `p${seat}`).join(',') || 'none'}`);
    if (observation.defeated?.length) parts.push(`defeated: ${observation.defeated.map(id => `p${id}`).join(',')}`);
  }
  parts.push(`wonder countdowns: ${observation.wonderCountdowns?.map(w =>
    `p${w.owner}#${w.entityId}@${w.x},${w.y} ${w.remainingSeconds}s`).join('; ') || 'none'}`);
  if (observation.winner) parts.push(observation.winner === observation.player ? 'result: victory' : 'result: defeat');
  if (observation.teamVictory) parts.push(observation.teamVictory.seats.includes(observation.player) ? 'result: victory' : 'result: defeat');
  if (observation.draw) parts.push('result: draw');
  if (observation.treason?.kings.length) parts.push(`enemy kings: ${observation.treason.kings.map(k => `p${k.owner}@${k.x},${k.y}`).join('; ')}`);
  return parts.join(' | ');
}
