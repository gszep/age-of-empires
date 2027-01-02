import { describe, expect, it } from 'vitest';
import { addNode, addStartingEntity, applyCommand, createGame, stepGame } from './game';
import { createArmyGame, type ArmySeatSetup } from './army-scenario';
import { BLACK_FOREST_COOP_2V3_ACCOUNT, compileBattleAccountToGame } from './battle-account';
import { canonicalSnapshot, checksumState, checksumText, orderedSnapshotValue } from './checksum';
import { synchronizationHash } from '../shared/checksum';
import { FALLBACK_RULES, TICK_SECONDS, isAnimal, isUnit, lingersInFog } from './data';
import { observe, type SimulationObservation } from './observe';
import { calculateAllScores, calculateScore } from './score';
import { isEntityVisible, updateVisibility } from './visibility';
import { alliedSeats, occupiedSeats, sameSide, seatRecords, seatValue } from './army-teams';
import { PLAYER_IDS } from './types';
import { buildingRulesForEntity, playerAttributeFor, populationLimitFor, unitRulesForEntity } from './rules';
import { rulesForPlayer } from './civilizations';
import { fireChargeOf } from './fire-charge';
import { garrisonCount, hasGarrisonFlag } from './garrison';
import { COMMODITIES, hasMarket, marketQuote, tributeFee } from './market';
import { TREASON_GOLD, treasonMarkers } from './regicide';
import { researchCostFor, technologyRequirementsMet } from './technologies';
import { wonderCountdowns } from './wonder';
import { PROTOCOL_VERSION, type ObservedEntity, type RememberedEntityObservation, type TerrainRun } from '../protocol/types';
import type { Entity, GameState, PlayerId } from './types';
import { playerFor, visibilityFor } from './army-teams';

function referenceChecksumState(state: GameState): string {
  return checksumText(canonicalSnapshot(state));
}

function referenceSynchronizationHash(state: GameState): string {
  const { rules, ...dynamic } = state;
  return checksumText(JSON.stringify(orderedSnapshotValue({ rulesOrigin: rules.origin, ...dynamic })));
}

function referenceObservedTerrain(state: GameState, player: PlayerId): TerrainRun[][] {
  seatValue(state.players, player);
  const rows: TerrainRun[][] = [];
  const explored = seatValue(state.visibility, player).explored;
  for (let y = 0; y < state.height; y++) {
    const row: TerrainRun[] = [];
    for (let x = 0; x < state.width; x++) {
      const index = y * state.width + x;
      const known = explored[index] && state.terrain[index] !== undefined;
      const terrain = known ? state.terrain[index] : -1;
      const height = known ? state.elevation?.[index] ?? 0 : -1;
      const previous = row[row.length - 1];
      if (previous && previous[1] === terrain && previous[2] === height) previous[0]++;
      else row.push([1, terrain, height]);
    }
    rows.push(row);
  }
  return rows;
}

function referenceObserve(state: GameState, player: PlayerId): SimulationObservation {
  const livestock = (entity: Pick<Entity, 'kind' | 'owner'>): { livestock?: true } => {
    const rules = rulesForPlayer(state, entity.owner);
    return isAnimal(entity.kind, rules) && rules.units[entity.kind].herdRange !== undefined
      ? { livestock: true } : {};
  };
  const self = seatValue(state.players, player);
  const visibility = seatValue(state.visibility, player);
  const visibleIds = new Set<number>();
  const entities: ObservedEntity[] = [];
  for (const entity of state.entities) {
    if ((entity.dead && !(isAnimal(entity.kind, rulesForPlayer(state, entity.owner)) && (entity.amount ?? 0) > 0))
      || !isEntityVisible(state, player, entity)) continue;
    visibleIds.add(entity.id);
    const observed: ObservedEntity = {
      id: entity.id,
      kind: entity.kind,
      owner: entity.owner,
      x: Math.round(entity.position.x * 100) / 100,
      y: Math.round(entity.position.y * 100) / 100,
      hp: entity.dead ? 0 : Math.max(0, Math.ceil(entity.hp)),
      maxHp: entity.maxHp,
      ...livestock(entity),
    };
    if (entity.resourceKind) observed.resource = entity.resourceKind;
    if (entity.node) observed.node = entity.node;
    if (entity.amount !== undefined) observed.amount = Math.floor(entity.amount);
    if (entity.buildProgress !== undefined) observed.buildProgress = Math.round(entity.buildProgress * 1000) / 1000;
    if (hasGarrisonFlag(entity)) observed.hasGarrison = true;
    if (isUnit(entity.kind) && entity.relics?.length) observed.carryingRelic = true;
    if (entity.owner === player) {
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
        const { task: _task, ...load } = entity.carrying;
        observed.carrying = load;
      }
      if (entity.garrison?.length) observed.garrisoned = garrisonCount(entity);
      const workRate = entity.training || entity.researching
        ? buildingRulesForEntity(state, entity).workRate ?? 1 : 1;
      if (entity.training) {
        observed.training = {
          kind: entity.training.kind,
          remainingSeconds: Math.round(entity.training.remainingTicks / workRate * TICK_SECONDS * 100) / 100,
        };
      }
      if (entity.researching) {
        observed.researching = {
          tech: entity.researching.tech,
          remainingSeconds: Math.round(entity.researching.remainingTicks / workRate * TICK_SECONDS * 100) / 100,
        };
      }
      if (entity.researchQueue?.length) {
        observed.researchQueue = [...entity.researchQueue];
      }
    }
    entities.push(observed);
  }
  const memory: RememberedEntityObservation[] = Object.values(visibility.memory)
    .filter(remembered => !visibleIds.has(remembered.id))
    .sort((a, b) => a.id - b.id)
    .map(remembered => ({
      ...remembered,
      ...livestock(remembered),
      lastSeenAt: Math.round(remembered.lastSeenAt * TICK_SECONDS * 100) / 100,
    }));
  const explored: string[] = [];
  for (let y = 0; y < state.height; y++) {
    explored.push(visibility.explored.slice(y * state.width, (y + 1) * state.width).join(''));
  }
  const populationLimit = populationLimitFor(state, player);
  const observation: SimulationObservation = {
    version: PROTOCOL_VERSION,
    scores: seatRecords(occupiedSeats(state), seat => calculateScore(state, seat).total),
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
    terrain: referenceObservedTerrain(state, player),
  };
  if (state.armies) {
    observation.allies = alliedSeats(state, player);
    observation.enemies = occupiedSeats(state).filter(id => id !== player && !observation.allies!.includes(id));
    observation.defeated = state.armies.seats.filter(s => s.defeated).map(s => s.id);
    if (state.teamVictory) observation.teamVictory = { team: state.teamVictory.team, seats: [...state.teamVictory.seats] };
  }
  if (state.winner) observation.winner = state.winner;
  if (state.draw) observation.draw = true;
  if (state.mode === 'regicide') observation.treason = {
    goldCost: TREASON_GOLD,
    available: state.entities.some(e => e.owner === player && e.kind === 'castle' && !e.dead && e.buildProgress === undefined),
    untilTick: state.treasonUntil?.[player] ?? 0,
    kings: treasonMarkers(state, player).map(k => ({ owner: k.owner, x: k.position.x, y: k.position.y })),
  };
  const modifiedResearchPrices = (playerAttributeFor(state, player, 'researchCostMod') ?? 0) !== 0;
  observation.researchCosts = Object.fromEntries(Object.entries(rulesForPlayer(state, player).technologies)
    .filter(([key, tech]) => !(state.mode === 'regicide' && tech.effects.some(e => e.resource === 'spies'))
      && (modifiedResearchPrices || tech.effects.some(e => e.resource === 'spies'))
      && !self.researched.includes(key) && tech.requiresAge <= self.age && technologyRequirementsMet(state, player, tech)
      && state.entities.some(e => e.owner === player && !e.dead && e.kind === tech.researchedAt && e.buildProgress === undefined))
    .map(([key]) => [key, researchCostFor(state, player, key)]));
  if (hasMarket(state, player)) observation.market = {
    buy: Object.fromEntries(COMMODITIES.map(r => [r, marketQuote(state, player, r, 'buy').gold])) as Record<'wood' | 'food' | 'stone', number>,
    sell: Object.fromEntries(COMMODITIES.map(r => [r, marketQuote(state, player, r, 'sell').gold])) as Record<'wood' | 'food' | 'stone', number>,
    tributeFee: tributeFee(state, player, 100),
  };
  const wonders = wonderCountdowns(state);
  if (wonders.length) observation.wonderCountdowns = wonders.map(timer => {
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

function referenceUpdateVisibility(state: GameState): void {
  let livingById: Map<number, Entity> | undefined;
  const players = occupiedSeats(state);
  for (const player of players) {
    const visibility = seatValue(state.visibility, player);
    const refreshed = new Set<number>();
    visibility.visible.fill(0);
    for (const entity of state.entities) {
      const friendly = sameSide(state, player, entity.owner);
      if (entity.dead || !friendly) continue;
      const los = isUnit(entity.kind)
        ? unitRulesForEntity(state, entity).lineOfSight
        : entity.buildProgress !== undefined ? 0 : buildingRulesForEntity(state, entity).lineOfSight;
      const losSquared = los * los;
      const cx = entity.position.x, cy = entity.position.y;
      const minX = Math.max(0, Math.floor(cx - los));
      const maxX = Math.min(state.width - 1, Math.ceil(cx + los));
      const minY = Math.max(0, Math.floor(cy - los));
      const maxY = Math.min(state.height - 1, Math.ceil(cy + los));
      for (let y = minY; y <= maxY; y++) {
        for (let x = minX; x <= maxX; x++) {
          const dx = x + 0.5 - cx, dy = y + 0.5 - cy;
          if (dx * dx + dy * dy > losSquared) continue;
          const index = y * state.width + x;
          visibility.visible[index] = 1;
          visibility.explored[index] = 1;
        }
      }
    }
    for (const entity of state.entities) {
      if (entity.owner === player) {
        delete visibility.memory[entity.id];
        continue;
      }
      if (entity.dead) continue;
      const tx = Math.floor(entity.position.x), ty = Math.floor(entity.position.y);
      const onTile = entity.position.x >= 0 && entity.position.y >= 0
        && entity.position.x < state.width && entity.position.y < state.height
        && visibility.visible[ty * state.width + tx] === 1;
      if (!sameSide(state, player, entity.owner) && !onTile) continue;
      if (!lingersInFog(rulesForPlayer(state, entity.owner), entity)) continue;
      const snapshot: RememberedEntityObservation = {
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
      visibility.memory[entity.id] = snapshot;
      refreshed.add(entity.id);
    }
    for (const key of Object.keys(visibility.memory)) {
      const remembered = visibility.memory[Number(key)];
      if (refreshed.has(remembered.id)) continue;
      const index = Math.floor(remembered.y) * state.width + Math.floor(remembered.x);
      if (!visibility.visible[index]) continue;
      if (!livingById) {
        livingById = new Map();
        for (const entity of state.entities) if (!entity.dead) livingById.set(entity.id, entity);
      }
      const entity = livingById.get(remembered.id);
      if (!entity) delete visibility.memory[Number(key)];
      else if (remembered.lastSeenAt !== state.tick && !isEntityVisible(state, player, entity)) {
        delete visibility.memory[Number(key)];
      }
    }
  }
}

function fiveSeats(): ArmySeatSetup[] {
  const civ = FALLBACK_RULES.civilization.key;
  return ([1, 2, 3, 4, 5] as const).map(id => ({ id, team: id <= 2 ? 1 : 2, civ }));
}

describe('streaming checksumState, synchronizationHash, and 5-seat Black Forest observe parity (#386)', () => {
  it('matches canonicalSnapshot + ordered JSON hashes and exact observation JSON on 5-seat Black Forest', () => {
    const state = createArmyGame(18, FALLBACK_RULES, fiveSeats(), { map: 'black-forest' });
    expect(state.width).toBe(200);
    expect(state.height).toBe(200);
    expect(state.entities.length).toBeGreaterThan(20_000);

    // Cold and warm hash parity at tick 0.
    for (let pass = 0; pass < 2; pass++) {
      expect(checksumState(state)).toBe(referenceChecksumState(state));
      expect(synchronizationHash(state)).toBe(referenceSynchronizationHash(state));
    }

    // Issue gather, move, and train orders across all 5 seats, plus add a market to exercise market observations.
    for (const seat of occupiedSeats(state)) {
      const initial = observe(state, seat);
      expect(JSON.stringify(initial)).toBe(JSON.stringify(referenceObserve(state, seat)));
      const vils = initial.entities.filter(e => e.owner === seat && e.kind === 'villager');
      const berries = [...initial.entities, ...initial.memory].filter(e => e.kind === 'resource' && e.node === 'berries');
      if (berries.length && vils.length > 1) {
        applyCommand(state, {
          kind: 'order', player: seat, entityIds: [vils[0].id],
          target: { x: berries[0].x, y: berries[0].y }, targetId: berries[0].id,
        });
      }
      const scout = initial.entities.find(e => e.owner === seat && e.kind === 'scout-cavalry');
      if (scout) {
        applyCommand(state, {
          kind: 'order', player: seat, entityIds: [scout.id],
          target: { x: Math.min(190, scout.x + 14), y: Math.min(190, scout.y + 10) },
        });
      }
      const tc = initial.entities.find(e => e.owner === seat && e.kind === 'town-center');
      if (tc) {
        applyCommand(state, { kind: 'train', player: seat, buildingId: tc.id, unit: 'villager' });
      }
    }
    const tc1 = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    addStartingEntity(state, 'market', 1, { x: tc1.position.x + 5, y: tc1.position.y }, state.rules.buildings.market);
    updateVisibility(state);

    for (let tick = 1; tick <= 60; tick++) {
      stepGame(state);
      if (tick % 20 === 0) {
        const allScores = calculateAllScores(state);
        for (const seat of occupiedSeats(state)) {
          expect(allScores[seat]).toEqual(calculateScore(state, seat));
          const actual = observe(state, seat);
          const expected = referenceObserve(state, seat);
          expect(JSON.stringify(actual)).toBe(JSON.stringify(expected));
        }
        expect(checksumState(state)).toBe(referenceChecksumState(state));
        expect(synchronizationHash(state)).toBe(referenceSynchronizationHash(state));
      }
    }

    // Verify updateVisibility produces bit-identical visibility grids & memories to the reference loop.
    const clone: GameState = structuredClone(state);
    updateVisibility(state);
    referenceUpdateVisibility(clone);
    expect(canonicalSnapshot(state)).toBe(canonicalSnapshot(clone));
  }, 60_000);

  it('invalidates cached resource node slots on every value, property-set, or key-order mutation', () => {
    const state = createGame(42);
    const node = addNode(state, 'tree', { x: 12.5, y: 14.5 });

    // Populate the per-state slot cache.
    expect(checksumState(state)).toBe(referenceChecksumState(state));
    expect(synchronizationHash(state)).toBe(referenceSynchronizationHash(state));

    // 1. Amount and HP depletion / death flag / extra property mutations.
    node.amount = 77;
    expect(checksumState(state)).toBe(referenceChecksumState(state));
    expect(synchronizationHash(state)).toBe(referenceSynchronizationHash(state));

    node.hp = 0;
    node.dead = true;
    node.decayTicks = 15;
    expect(checksumState(state)).toBe(referenceChecksumState(state));
    expect(synchronizationHash(state)).toBe(referenceSynchronizationHash(state));

    delete node.dead;
    delete node.decayTicks;
    node.hp = 1;
    expect(checksumState(state)).toBe(referenceChecksumState(state));
    expect(synchronizationHash(state)).toBe(referenceSynchronizationHash(state));

    // 2. Deleting and re-adding a key changes raw insertion-order JSON (`checksumState`)
    // while keeping sorted-key `synchronizationHash` unchanged.
    const syncBefore = synchronizationHash(state);
    const nodeRecord = node as unknown as Record<string, unknown>;
    const savedHp = node.hp;
    delete nodeRecord.hp;
    nodeRecord.hp = savedHp;
    expect(checksumState(state)).toBe(referenceChecksumState(state));
    expect(synchronizationHash(state)).toBe(syncBefore);
    expect(synchronizationHash(state)).toBe(referenceSynchronizationHash(state));

    // 3. Position coordinate mutation, non-ASCII string field, and grid edge values.
    const node2 = addNode(state, 'gold', { x: 20.5, y: 21.5 });
    expect(checksumState(state)).toBe(referenceChecksumState(state));
    node2.position.x = 22.75;
    expect(checksumState(state)).toBe(referenceChecksumState(state));
    expect(synchronizationHash(state)).toBe(referenceSynchronizationHash(state));

    (node2 as unknown as Record<string, unknown>).customNote = 'café-π-🌲';
    state.terrain[0] = 142;
    state.elevation[0] = -1;
    state.elevation[1] = 2.5;
    visibilityFor(state, 1).explored[0] = 1;
    playerFor(state, 1).civilization = 'britons-é';
    expect(checksumState(state)).toBe(referenceChecksumState(state));
    expect(synchronizationHash(state)).toBe(referenceSynchronizationHash(state));
  });
});

describe('hardening guards for the streaming hash and the LOS stamp (#386 review)', () => {
  it('keeps seat ids single-digit so string-sorted seat keys equal numeric order', () => {
    // The streaming sorted hash orders seat keys as strings; the original
    // rebuilt objects, whose integer keys serialize numerically. Identical
    // only while every seat id is one digit.
    expect(Math.max(...PLAYER_IDS)).toBeLessThanOrEqual(9);
  });

  it('stamps exactly the reference line-of-sight tiles for arbitrary float positions', () => {
    const state = createArmyGame(18, FALLBACK_RULES, fiveSeats(), { map: 'black-forest' });
    // Deterministic LCG so the run is reproducible without touching sim RNG.
    let seed = 0x2545f491;
    const next = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 0x1_0000_0000;
    const movers = state.entities.filter(e => e.owner !== 0 && isUnit(e.kind));
    expect(movers.length).toBeGreaterThan(10);
    for (let round = 0; round < 25; round++) {
      for (const mover of movers) {
        mover.position.x = 2 + next() * (state.width - 4);
        mover.position.y = 2 + next() * (state.height - 4);
      }
      const clone = structuredClone({ ...state, rules: undefined }) as unknown as GameState;
      clone.rules = state.rules;
      updateVisibility(state);
      referenceUpdateVisibility(clone);
      for (const seat of occupiedSeats(state)) {
        const a = seatValue(state.visibility, seat), b = seatValue(clone.visibility, seat);
        expect(a.visible, `visible seat ${seat} round ${round}`).toEqual(b.visible);
        expect(a.explored, `explored seat ${seat} round ${round}`).toEqual(b.explored);
        expect(JSON.stringify(a.memory)).toBe(JSON.stringify(b.memory));
      }
    }
  });

  it('keeps split RememberedSlot, 4x bit-array tail/fallback, and half-integer number hashing 100% bit-identical (#438/#443)', () => {
    const state = createGame(443);
    updateVisibility(state);
    // Warm both sorted and raw caches.
    expect(synchronizationHash(state)).toBe(referenceSynchronizationHash(state));
    expect(checksumState(state)).toBe(referenceChecksumState(state));

    // 1. In-place lastSeenAt mutations on cached RememberedEntities (common live-tick path).
    const mem = visibilityFor(state, 1).memory;
    const memEntries = Object.values(mem);
    expect(memEntries.length).toBeGreaterThan(0);
    for (const tick of [1, 42, 46887, 999999]) {
      for (const m of memEntries) m.lastSeenAt = tick;
      expect(synchronizationHash(state)).toBe(referenceSynchronizationHash(state));
      expect(checksumState(state)).toBe(referenceChecksumState(state));
    }

    // 2. Non-finite / undefined / extra-property / reordered-key mutations on RememberedEntity.
    const sample = memEntries[0] as unknown as Record<string, unknown>;
    sample.lastSeenAt = Number.NaN;
    expect(synchronizationHash(state)).toBe(referenceSynchronizationHash(state));
    expect(checksumState(state)).toBe(referenceChecksumState(state));

    sample.lastSeenAt = undefined;
    expect(synchronizationHash(state)).toBe(referenceSynchronizationHash(state));
    expect(checksumState(state)).toBe(referenceChecksumState(state));

    sample.lastSeenAt = 77;
    sample.extraNote = 'café';
    expect(synchronizationHash(state)).toBe(referenceSynchronizationHash(state));
    expect(checksumState(state)).toBe(referenceChecksumState(state));
    delete sample.extraNote;

    // Reorder raw property insertion order on RememberedEntity (changes checksumState, preserves syncHash).
    const syncBeforeOrder = synchronizationHash(state);
    const savedX = sample.x;
    delete sample.x;
    sample.x = savedX;
    expect(synchronizationHash(state)).toBe(syncBeforeOrder);
    expect(synchronizationHash(state)).toBe(referenceSynchronizationHash(state));
    expect(checksumState(state)).toBe(referenceChecksumState(state));

    // 3. 4x bit-array lengths 0..11 and non-binary values at every mod-4 offset.
    const vis1 = visibilityFor(state, 1);
    for (let len = 0; len <= 11; len++) {
      vis1.explored = Array.from({ length: len }, (_, i) => i & 1);
      expect(synchronizationHash(state)).toBe(referenceSynchronizationHash(state));
      expect(checksumState(state)).toBe(referenceChecksumState(state));
      for (let badIdx = 0; badIdx < len; badIdx++) {
        vis1.explored = Array.from({ length: len }, (_, i) => (i === badIdx ? 2 : i & 1));
        expect(synchronizationHash(state)).toBe(referenceSynchronizationHash(state));
        expect(checksumState(state)).toBe(referenceChecksumState(state));
      }
    }

    // 4. Half-integer `.5` and near-half-integer float formatting parity (path waypoints).
    const unit = state.entities.find(e => e.owner === 1 && isUnit(e.kind))!;
    unit.path = [
      { x: 0.5, y: 0 },
      { x: 123.5, y: 999999.5 },
      { x: 0.49999999999999994, y: 123.50000000000001 },
      { x: -0.5, y: 2147483647 },
    ];
    expect(synchronizationHash(state)).toBe(referenceSynchronizationHash(state));
    expect(checksumState(state)).toBe(referenceChecksumState(state));
  });

  it('keeps FNV-1a affine bit-array chunks, RLE/low-byte grids, templates, float cache, and fast-path guards bit-identical (#443)', () => {
    const state = createGame(771);
    // Add >=6 identical trees (promotes NodeTemplate & MemGaiaTemplate) including 5-digit IDs and non-.5 coords.
    const added: Entity[] = [];
    for (let i = 0; i < 6; i++) {
      const node = addNode(state, 'tree', { x: 10.5 + i, y: 12.5 });
      if (i === 4) node.id = 12345;
      if (i === 5) { node.position.x = 15.25; node.position.y = 12.75; }
      added.push(node);
    }
    updateVisibility(state);

    // Warm both sorted and raw paths across multiple tick values (new prefix hashes hitting RLE + lowByteLut grids).
    for (const tick of [0, 1, 2, 17, 46887, 100005]) {
      state.tick = tick;
      expect(synchronizationHash(state)).toBe(referenceSynchronizationHash(state));
      expect(checksumState(state)).toBe(referenceChecksumState(state));
    }

    // Mutate low-run grid (`landIds`) & high-run grid (`terrain`) and verify cache invalidation.
    state.terrain[0] = 7;
    state.terrain[state.terrain.length - 1] = 19;
    state.elevation[state.elevation.length >> 1] = 4;
    expect(synchronizationHash(state)).toBe(referenceSynchronizationHash(state));
    expect(checksumState(state)).toBe(referenceChecksumState(state));

    // Exercise 16-bit bit-array affine chunk boundaries (all-0, all-1, mixed, lengths 16..35)
    // and non-binary values (including undefined/0.5/'0'/2) at every mod-16 offset.
    const vis1 = visibilityFor(state, 1);
    for (const pattern of ['zero', 'one', 'alt'] as const) {
      for (const len of [16, 17, 18, 32, 33, 35]) {
        vis1.visible = Array.from({ length: len }, (_, i) =>
          pattern === 'zero' ? 0 : pattern === 'one' ? 1 : (i & 1));
        expect(synchronizationHash(state)).toBe(referenceSynchronizationHash(state));
        expect(checksumState(state)).toBe(referenceChecksumState(state));
      }
    }
    for (let badIdx = 0; badIdx <= 18; badIdx++) {
      for (const badVal of [2, -1, 0.5, undefined, '0'] as unknown[]) {
        const arr: unknown[] = new Array(34).fill(0);
        arr[badIdx] = badVal;
        vis1.visible = arr as number[];
        expect(synchronizationHash(state)).toBe(referenceSynchronizationHash(state));
        expect(checksumState(state)).toBe(referenceChecksumState(state));
      }
    }
    vis1.visible = new Array(state.width * state.height).fill(0);

    // Exercise float cache, negative zero, non-finite numbers, order fast-paths,
    // sortedKeysCache invalidation, and inherited/non-enumerable Point edge cases.
    const unit = state.entities.find(e => e.owner === 1 && isUnit(e.kind))!;
    unit.position.x = -0;
    unit.position.y = 0.25;
    unit.radius = 0.2;
    unit.gatherProgress = 0.3;
    unit.hp = 130.0555702330196;
    unit.order = { kind: 'gather', targetId: added[0]!.id };
    expect(synchronizationHash(state)).toBe(referenceSynchronizationHash(state));
    expect(checksumState(state)).toBe(referenceChecksumState(state));

    // Reordered raw keys on `{ targetId, kind }` order must change checksumState while keeping syncHash identical.
    const syncBeforeOrd = synchronizationHash(state);
    unit.order = { targetId: added[0]!.id, kind: 'gather' } as unknown as Entity['order'];
    expect(synchronizationHash(state)).toBe(syncBeforeOrd);
    expect(synchronizationHash(state)).toBe(referenceSynchronizationHash(state));
    expect(checksumState(state)).toBe(referenceChecksumState(state));

    // Inherited `{ x, y }` prototype & non-enumerable own property must bypass Point fast path cleanly.
    const inheritedPt = Object.create({ x: 1.5, y: 2.5 }) as { x: number; y: number };
    const nonEnumPt: Record<string, unknown> = { y: 3.5, z: 9 };
    Object.defineProperty(nonEnumPt, 'x', { value: 4.5, enumerable: false });
    unit.path = [inheritedPt, nonEnumPt as unknown as { x: number; y: number }, { x: 12.5, y: 34.5 }];
    expect(synchronizationHash(state)).toBe(referenceSynchronizationHash(state));
    expect(checksumState(state)).toBe(referenceChecksumState(state));

    // Mutate entity key set to verify sortedKeysCache invalidation.
    (unit as unknown as Record<string, unknown>).alphaExtra = 0.4;
    expect(synchronizationHash(state)).toBe(referenceSynchronizationHash(state));
    expect(checksumState(state)).toBe(referenceChecksumState(state));
    delete (unit as unknown as Record<string, unknown>).alphaExtra;
    expect(synchronizationHash(state)).toBe(referenceSynchronizationHash(state));
    expect(checksumState(state)).toBe(referenceChecksumState(state));

    // Moving an own property onto a custom prototype inheriting Object.prototype
    // (`constructor === Object`, omitted by JSON.stringify) must invalidate cached
    // NodeSlot, RememberedSlot, and hashMemoryObject inline fast paths.
    const cachedTree = added[0] as unknown as Record<string, unknown>;
    const savedTreeHp = cachedTree.hp;
    delete cachedTree.hp;
    Object.setPrototypeOf(cachedTree, { hp: savedTreeHp });
    expect(synchronizationHash(state)).toBe(referenceSynchronizationHash(state));
    expect(checksumState(state)).toBe(referenceChecksumState(state));
    Object.setPrototypeOf(cachedTree, Object.prototype);
    cachedTree.hp = savedTreeHp;

    const cachedMem = Object.values(visibilityFor(state, 1).memory).find(
      m => m.kind === 'resource' && m.node === 'tree',
    ) as unknown as Record<string, unknown>;
    expect(cachedMem).toBeDefined();
    const savedMemAmt = cachedMem.amount;
    delete cachedMem.amount;
    Object.setPrototypeOf(cachedMem, { amount: savedMemAmt });
    expect(synchronizationHash(state)).toBe(referenceSynchronizationHash(state));
    expect(checksumState(state)).toBe(referenceChecksumState(state));
    Object.setPrototypeOf(cachedMem, Object.prototype);
    cachedMem.amount = savedMemAmt;

    // Replacing a known own key with a non-enumerable property + adding an extra
    // enumerable property preserves key count (12/2/1 for resource, 11 for memory)
    // but must bypass the fast path and match reference FNV-1a bit-for-bit.
    Object.defineProperty(cachedTree, 'node', { value: 'tree', enumerable: false, configurable: true, writable: true });
    cachedTree.sneaky = 99;
    expect(synchronizationHash(state)).toBe(referenceSynchronizationHash(state));
    expect(checksumState(state)).toBe(referenceChecksumState(state));
    delete cachedTree.sneaky;
    Object.defineProperty(cachedTree, 'node', { value: 'tree', enumerable: true, configurable: true, writable: true });

    const treePos = (added[0] as Entity).position as unknown as Record<string, unknown>;
    const savedPosX = treePos.x;
    Object.defineProperty(treePos, 'x', { value: savedPosX, enumerable: false, configurable: true, writable: true });
    treePos.sneaky = 7;
    expect(synchronizationHash(state)).toBe(referenceSynchronizationHash(state));
    expect(checksumState(state)).toBe(referenceChecksumState(state));
    delete treePos.sneaky;
    Object.defineProperty(treePos, 'x', { value: savedPosX, enumerable: true, configurable: true, writable: true });

    const treeOrd = (added[0] as Entity).order as unknown as Record<string, unknown>;
    Object.defineProperty(treeOrd, 'kind', { value: 'idle', enumerable: false, configurable: true, writable: true });
    treeOrd.sneaky = 3;
    expect(synchronizationHash(state)).toBe(referenceSynchronizationHash(state));
    expect(checksumState(state)).toBe(referenceChecksumState(state));
    delete treeOrd.sneaky;
    Object.defineProperty(treeOrd, 'kind', { value: 'idle', enumerable: true, configurable: true, writable: true });

    Object.defineProperty(cachedMem, 'node', { value: 'tree', enumerable: false, configurable: true, writable: true });
    cachedMem.sneaky = 'boom';
    expect(synchronizationHash(state)).toBe(referenceSynchronizationHash(state));
    expect(checksumState(state)).toBe(referenceChecksumState(state));
    delete cachedMem.sneaky;
    Object.defineProperty(cachedMem, 'node', { value: 'tree', enumerable: true, configurable: true, writable: true });
  });

  it('maintains 100% bit-exact parity on 5-player BF-200 (seed 523) ticks 0..500 with chopping, spawns, deletes, and terrain >= 100 (#443)', () => {
    const compiled = compileBattleAccountToGame(BLACK_FOREST_COOP_2V3_ACCOUNT, {
      seed: 523,
      rules: FALLBACK_RULES,
      fallbackCiv: true,
    });
    const state = compiled.state;
    expect(state.width).toBe(200);
    expect(state.height).toBe(200);
    expect(state.entities.length).toBeGreaterThan(20_000);

    // Exercise uint8 terrain IDs >= 100 (such as DLC terrain 100 on Black Forest) and 255 boundary.
    state.terrain[0] = 100;
    state.terrain[17] = 100;
    state.terrain[state.terrain.length - 1] = 255;

    // Issue tree-chopping & villager training orders so ticks 0..500 exercise live mutations, spawns, and depletion.
    const v1 = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
    const nearTree = state.entities
      .filter(e => e.kind === 'resource' && e.node === 'tree')
      .sort((a, b) => Math.hypot(a.position.x - v1.position.x, a.position.y - v1.position.y)
        - Math.hypot(b.position.x - v1.position.x, b.position.y - v1.position.y))[0]!;
    applyCommand(state, {
      kind: 'order', player: 1, entityIds: [v1.id],
      target: { x: nearTree.position.x, y: nearTree.position.y }, targetId: nearTree.id,
    });
    const tc1 = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    applyCommand(state, { kind: 'train', player: 1, buildingId: tc1.id, unit: 'villager' });

    // Cold parity at tick 0.
    expect(synchronizationHash(state)).toBe(referenceSynchronizationHash(state));
    expect(checksumState(state)).toBe(referenceChecksumState(state));

    for (let tick = 1; tick <= 500; tick++) {
      stepGame(state);
      if (tick === 150) {
        // Spawn a new resource with id > 22000 and deplete an existing tree mid-stream.
        addNode(state, 'gold', { x: 100.5, y: 100.5 });
        nearTree.amount = Math.max(0, (nearTree.amount ?? 100) - 37);
      }
      if (tick === 300) {
        // Delete a resource from the middle of state.entities.
        const idx = state.entities.findIndex(e => e.kind === 'resource' && e.id > 10_000);
        if (idx >= 0) state.entities.splice(idx, 1);
      }
      if (tick % 100 === 0) {
        expect(synchronizationHash(state)).toBe(referenceSynchronizationHash(state));
        expect(checksumState(state)).toBe(referenceChecksumState(state));
      }
    }

    // Exercise 32-bit bit-array boundaries (lengths 31..67) and non-binary values at mod-32 offsets.
    const vis1 = visibilityFor(state, 1);
    const savedVis = vis1.visible;
    for (const len of [31, 32, 33, 48, 64, 65, 67]) {
      for (const fill of [0, 1] as const) {
        vis1.visible = new Array(len).fill(fill);
        expect(synchronizationHash(state)).toBe(referenceSynchronizationHash(state));
        expect(checksumState(state)).toBe(referenceChecksumState(state));
      }
      const bad = new Array<unknown>(len).fill(0);
      bad[len - 1] = 2;
      vis1.visible = bad as number[];
      expect(synchronizationHash(state)).toBe(referenceSynchronizationHash(state));
    }
    vis1.visible = savedVis;
  }, 60_000);
});

