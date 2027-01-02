import { describe, expect, it } from 'vitest';
import { exampleAiCommands } from './ai';
import { createArmyGame } from './army-scenario';
import { armySeat, occupiedSeats, sameSide, seatValue } from './army-teams';
import { checksumState } from './checksum';
import { rulesForPlayer } from './civilizations';
import { FALLBACK_RULES, isUnit, LAND_RESTRICTION, lingersInFog } from './data';
import { applyCommand, createGame, stepGame } from './game';
import { hasGarrisonFlag } from './garrison';
import {
  beginNavStep, buildNavGrid, endNavStep, entityGrid, findPath, invalidateSolidPiles,
  isBlocked, nearestFreeTile, sharedEntityGrid, solidPilesFor, terrainLayer, tileOf, type NavGrid,
} from './nav';
import { observe } from './observe';
import { buildingRulesFor, playerAttributeFor, unitRulesFor, withRulesCache } from './rules';
import { calculateAllScores, calculateScore } from './score';
import type { Entity, GameState, PlayerId, Point } from './types';
import { getSpatialEntities, isEntityVisible, lineOfSightOf, updateVisibility, type RememberedEntity } from './visibility';
import { playerFor } from './army-teams';

/** Reference `nearestFreeTile` matching the pre-optimization O(R^2) box ring scan. */
function referenceNearestFreeTile(grid: NavGrid, target: Point): { x: number; y: number } | undefined {
  const start = tileOf(target);
  if (!isBlocked(grid, start.x, start.y)) return start;
  for (let radius = 1; radius <= Math.max(grid.width, grid.height); radius++) {
    let best: { x: number; y: number } | undefined;
    let bestDistance = Infinity;
    for (let dy = -radius; dy <= radius; dy++) {
      for (let dx = -radius; dx <= radius; dx++) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== radius) continue;
        const x = start.x + dx;
        const y = start.y + dy;
        if (isBlocked(grid, x, y)) continue;
        const d = (x + 0.5 - target.x) ** 2 + (y + 0.5 - target.y) ** 2;
        if (d < bestDistance) { bestDistance = d; best = { x, y }; }
      }
    }
    if (best) return best;
  }
  return undefined;
}

/** Reference 8-connected A* matching the pre-optimization total order (f, h, tile). */
function referenceFindPath(grid: NavGrid, from: Point, to: Point): Point[] | undefined {
  const goal = referenceNearestFreeTile(grid, to);
  if (!goal) return undefined;
  const startTile = referenceNearestFreeTile(grid, from);
  if (!startTile) return undefined;

  const size = grid.width * grid.height;
  const gScore = new Float64Array(size).fill(Infinity);
  const parent = new Int32Array(size).fill(-1);
  const closed = new Uint8Array(size);
  const startIndex = startTile.y * grid.width + startTile.x;
  const goalIndex = goal.y * grid.width + goal.x;

  const heuristic = (i: number) => {
    const dx = Math.abs((i % grid.width) - goal.x);
    const dy = Math.abs(Math.floor(i / grid.width) - goal.y);
    return Math.max(dx, dy) + (Math.SQRT2 - 1) * Math.min(dx, dy);
  };

  const before = (
    a: { node: number; f: number; h: number },
    b: { node: number; f: number; h: number },
  ): boolean => {
    if (a.f < b.f - 1e-9) return true;
    if (a.f > b.f + 1e-9) return false;
    if (a.h < b.h - 1e-9) return true;
    if (a.h > b.h + 1e-9) return false;
    return a.node < b.node;
  };

  const open: { node: number; f: number; h: number }[] = [];
  const push = (entry: { node: number; f: number; h: number }) => {
    let at = open.length;
    open.push(entry);
    while (at > 0) {
      const p = (at - 1) >> 1;
      if (!before(entry, open[p])) break;
      open[at] = open[p];
      at = p;
    }
    open[at] = entry;
  };
  const pop = (): number => {
    const top = open[0].node;
    const last = open.pop()!;
    if (open.length > 0) {
      let at = 0;
      for (;;) {
        const left = at * 2 + 1;
        if (left >= open.length) break;
        const right = left + 1;
        const child = right < open.length && before(open[right], open[left]) ? right : left;
        if (!before(open[child], last)) break;
        open[at] = open[child];
        at = child;
      }
      open[at] = last;
    }
    return top;
  };

  gScore[startIndex] = 0;
  const startH = heuristic(startIndex);
  push({ node: startIndex, f: startH, h: startH });
  let closest = startIndex;
  let closestH = startH;

  while (open.length) {
    const current = pop();
    if (current === goalIndex) break;
    if (closed[current]) continue;
    closed[current] = 1;
    const currentH = heuristic(current);
    if (currentH < closestH - 1e-9 || (Math.abs(currentH - closestH) <= 1e-9 && current < closest)) {
      closest = current;
      closestH = currentH;
    }
    const cx = current % grid.width;
    const cy = Math.floor(current / grid.width);
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        if (dx === 0 && dy === 0) continue;
        const nx = cx + dx;
        const ny = cy + dy;
        if (isBlocked(grid, nx, ny)) continue;
        if (dx !== 0 && dy !== 0 && (isBlocked(grid, cx + dx, cy) || isBlocked(grid, cx, cy + dy))) continue;
        const neighbor = ny * grid.width + nx;
        if (closed[neighbor]) continue;
        const cost = gScore[current] + (dx !== 0 && dy !== 0 ? Math.SQRT2 : 1);
        if (cost < gScore[neighbor] - 1e-9) {
          gScore[neighbor] = cost;
          parent[neighbor] = current;
          const h = heuristic(neighbor);
          push({ node: neighbor, f: cost + h, h });
        }
      }
    }
  }

  const reached = parent[goalIndex] !== -1 || goalIndex === startIndex ? goalIndex : closest;
  if (reached === startIndex) return undefined;
  const tiles: number[] = [];
  for (let node = reached; node !== -1; node = parent[node]) tiles.push(node);
  tiles.reverse();
  const waypoints = tiles.map(node => ({
    x: (node % grid.width) + 0.5,
    y: Math.floor(node / grid.width) + 0.5,
  }));
  if (waypoints.length > 1) waypoints.shift();
  return waypoints;
}

describe('nav bit-identical parity and performance', () => {
  it('matches reference nearestFreeTile and reference A* waypoint-for-waypoint on Arabia and 5-seat Black Forest', () => {
    const arabia = createGame(42, FALLBACK_RULES, undefined, 'arabia');
    const seats = ([1, 2, 3, 4, 5] as PlayerId[]).map(id => ({
      id, team: (id <= 2 ? 1 : 2) as 1 | 2, civ: FALLBACK_RULES.civilization.key,
    }));
    const bf5 = createArmyGame(18, FALLBACK_RULES, seats, { map: 'black-forest' });

    const gArabia = buildNavGrid(arabia);
    const gBf5 = buildNavGrid(bf5);

    for (let i = 0; i < 60; i++) {
      const from = { x: 4.1 + ((i * 17) % 110) + (i % 3) * 0.3, y: 5.2 + ((i * 23) % 108) };
      const to = { x: 114.8 - ((i * 19) % 109), y: 112.4 - ((i * 13) % 105) - (i % 4) * 0.2 };
      expect(nearestFreeTile(gArabia, to)).toEqual(referenceNearestFreeTile(gArabia, to));
      expect(findPath({ ...gArabia }, from, to)).toEqual(referenceFindPath(gArabia, from, to));
    }

    for (let i = 0; i < 30; i++) {
      const tcA = bf5.entities.find(e => e.kind === 'town-center' && e.owner === ((i % 5) + 1))!.position;
      const tcB = bf5.entities.find(e => e.kind === 'town-center' && e.owner === (((i + 2) % 5) + 1))!.position;
      const from = { x: tcA.x + 3 + (i % 5) * 0.7, y: tcA.y + ((i * 3) % 7) - 3 };
      const to = i < 20
        ? { x: tcB.x + 3 + ((i * 2) % 5), y: tcB.y + (i % 5) - 2 }
        : { x: 2.3 + ((i * 19) % 192), y: 2.7 + ((i * 29) % 192) }; // deep forest / pocket targets
      expect(nearestFreeTile(gBf5, to)).toEqual(referenceNearestFreeTile(gBf5, to));
      expect(findPath({ ...gBf5 }, from, to)).toEqual(referenceFindPath(gBf5, from, to));
    }
  });

  it('keeps entityGrid cached resource layer bit-identical across depletions, position mutations, buildings and gates', () => {
    const state = createGame(19, FALLBACK_RULES, undefined, 'black-forest');
    const base = terrainLayer(state, LAND_RESTRICTION, 1);

    const checkParity = (forOwner?: PlayerId, planGateApproach = false, customBase: Uint8Array | undefined = base) => {
      const fast = entityGrid(state, undefined, forOwner, customBase, planGateApproach);
      // Passing ignoreEntityId = -1 exercises the uncached reference scan over all entities.
      const ref = entityGrid(state, -1, forOwner, customBase, planGateApproach);
      expect(fast.blocked).toEqual(ref.blocked);
      expect([...(fast.solidOnly ?? [])]).toEqual([...(ref.solidOnly ?? [])]);
    };

    checkParity();
    checkParity(1, true);
    checkParity(undefined, false, undefined);

    // Unaligned Uint8Array view on base buffer (byteOffset % 4 !== 0):
    const padded = new Uint8Array(base.length + 3);
    padded.set(base, 1);
    checkParity(1, false, padded.subarray(1, 1 + base.length));

    // 1. Fell a tree mid-tick:
    const tree = state.entities.find(e => e.kind === 'resource' && e.resourceKind === 'wood' && !e.dead)!;
    tree.dead = true;
    checkParity();

    // 2. Deplete a solid gold pile (amount -> 0 while not yet dead):
    const gold = state.entities.find(e => e.kind === 'resource' && e.resourceKind === 'gold' && !e.dead)!;
    gold.amount = 0;
    checkParity();
    gold.amount = 800;
    checkParity();

    // 3. Mutate a resource position in place AND replace its position object:
    const berries = state.entities.find(e => e.kind === 'resource' && e.resourceKind === 'food' && !e.dead)!;
    berries.position.x += 2;
    checkParity();
    berries.position = { x: berries.position.x - 1, y: berries.position.y + 1 };
    checkParity();

    // 4. Push a building overlapping a solid gold pile (must clear solidOnly on overlapped tile)
    // and push a gate testing owner vs enemy vs planGateApproach:
    const houseRules = state.rules.buildings.house;
    state.entities.push({
      id: state.nextId++, kind: 'house', owner: 1,
      position: { x: gold.position.x, y: gold.position.y },
      hp: houseRules.hp, maxHp: houseRules.hp, radius: houseRules.radius,
      activity: 'idle', order: { kind: 'idle' },
    });
    const gateRules = state.rules.buildings['palisade-gate'];
    const gate: Entity = {
      id: state.nextId++, kind: 'palisade-gate', owner: 1,
      position: { x: 40.5, y: 40 }, footprint: { x: 0.5, y: 1 },
      hp: gateRules.hp, maxHp: gateRules.hp, radius: gateRules.radius,
      activity: 'idle', order: { kind: 'idle' },
    };
    state.entities.push(gate);
    checkParity(1, false);
    checkParity(1, true);
    checkParity(2, true);
    gate.gateState = 'open';
    checkParity(2, false);

    // 5. Push a brand-new resource entity after initial cache build:
    state.entities.push({
      id: state.nextId++, kind: 'resource', owner: 0,
      position: { x: 42.5, y: 42.5 },
      hp: 1, maxHp: 1, radius: 0.5, resourceKind: 'gold', node: 'gold', amount: 400,
      activity: 'idle', order: { kind: 'idle' },
    });
    checkParity();
  });

  it('preserves deterministic simulation checksums on active Arabia AI and 5-seat Black Forest', () => {
    const match = createGame(7, FALLBACK_RULES, undefined, 'arabia');
    for (let t = 0; t < 600; t++) {
      if (match.tick % 10 === 0) {
        for (const p of [1, 2] as const) {
          for (const cmd of exampleAiCommands(observe(match, p))) applyCommand(match, cmd);
        }
      }
      stepGame(match);
    }
    const second = createGame(7, FALLBACK_RULES, undefined, 'arabia');
    for (let t = 0; t < 600; t++) {
      if (second.tick % 10 === 0) {
        for (const p of [1, 2] as const) {
          for (const cmd of exampleAiCommands(observe(second, p))) applyCommand(second, cmd);
        }
      }
      stepGame(second);
    }
    expect(checksumState(match)).toBe(checksumState(second));
  });

  it('caches unitRulesFor, buildingRulesFor and playerAttributeFor per owner within withRulesCache and clears on exit', () => {
    const state = createGame(131, structuredClone(FALLBACK_RULES));
    state.rules.technologies.loom.effects.push(
      { unit: 'archer', attribute: 'hitPoints', operation: 'add', amount: 7 } as never,
      { unit: 'house', attribute: 'hitPoints', operation: 'add', amount: 25 } as never,
    );
    playerFor(state, 1).researched.push('loom');

    withRulesCache(() => {
      const u1 = unitRulesFor(state, 1, 'archer');
      const u2 = unitRulesFor(state, 1, 'archer');
      const b1 = buildingRulesFor(state, 1, 'house');
      const b2 = buildingRulesFor(state, 1, 'house');
      const a1 = playerAttributeFor(state, 1, 'buildingRepairCost');
      const a2 = playerAttributeFor(state, 1, 'buildingRepairCost');
      expect(u1).toBe(u2);
      expect(b1).toBe(b2);
      expect(a1).toBe(a2);
      // Owner 2 has no loom researched and stays isolated from owner 1's slot:
      expect(unitRulesFor(state, 2, 'archer').hp).toBe(u1.hp - 7);
      expect(buildingRulesFor(state, 2, 'house').hp).toBe(b1.hp - 25);
    });

    // Mutating base rules after withRulesCache exits is reflected in the next step:
    const baseHouseHp = state.rules.buildings.house.hp;
    state.rules.buildings.house.hp = baseHouseHp + 10;
    withRulesCache(() => {
      expect(buildingRulesFor(state, 1, 'house').hp).toBe(baseHouseHp + 10 + 25);
    });
  });

  it('preserves multi-seat Black Forest active gather, movement and army-conquest checksums', () => {
    const seats = ([1, 2, 3, 4, 5] as PlayerId[]).map(id => ({
      id, team: (id <= 2 ? 1 : 2) as 1 | 2, civ: FALLBACK_RULES.civilization.key,
    }));
    const runBf5 = (solidVersion: 1 | 2, ticks = 400): string => {
      const bf5 = createArmyGame(18, FALLBACK_RULES, seats, { map: 'black-forest', mapgenVersion: 4 });
      bf5.solidResourceVersion = solidVersion;
      for (const seat of [1, 2, 3, 4, 5] as PlayerId[]) {
        const obs = observe(bf5, seat);
        const vils = obs.entities.filter(e => e.owner === seat && e.kind === 'villager');
        const trees = [...obs.entities, ...obs.memory].filter(e => e.kind === 'resource' && e.node === 'tree');
        const scout = obs.entities.find(e => e.owner === seat && e.kind === 'scout-cavalry');
        if (trees.length && vils.length) {
          applyCommand(bf5, {
            kind: 'order', player: seat, entityIds: vils.map(v => v.id),
            target: { x: trees[0].x, y: trees[0].y }, targetId: trees[0].id,
          });
        }
        if (scout) {
          const enemyTc = bf5.entities.find(e => e.kind === 'town-center' && e.owner === ((seat % 5) + 1))!.position;
          applyCommand(bf5, { kind: 'order', player: seat, entityIds: [scout.id], target: { x: enemyTc.x + 3, y: enemyTc.y } });
        }
      }
      for (let t = 0; t < ticks; t++) stepGame(bf5);
      return checksumState(bf5);
    };
    expect(runBf5(1, 400)).toBe('db362d07');
    expect(runBf5(2, 40)).toBe(runBf5(2, 40));
  });

  it('keeps spatial updateVisibility, observe and calculateAllScores bit-identical under arbitrary float LOS and resource mutations', () => {
    const referenceUpdateVisibility = (state: GameState): void => {
      let livingById: Map<number, Entity> | undefined;
      const players = occupiedSeats(state);
      let spyingTeams = 0;
      if (state.mode !== 'regicide') for (const p of players) {
        if ((playerAttributeFor(state, p, 'spies') ?? 0) > 0) {
          spyingTeams |= 1 << (armySeat(state, p)?.team ?? p);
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
          if (entity.dead || (!friendly && !spying)) continue;
          if (spying) {
            const at = Math.floor(entity.position.y) * state.width + Math.floor(entity.position.x);
            visibility.visible[at] = 1;
            visibility.explored[at] = 1;
          }
          const los = lineOfSightOf(state, entity);
          if (los <= 0) continue;
          const losSquared = los * los;
          const cx = entity.position.x, cy = entity.position.y;
          const minX = Math.max(0, Math.floor(cx - los));
          const maxX = Math.min(state.width - 1, Math.ceil(cx + los));
          const minY = Math.max(0, Math.floor(cy - los));
          const maxY = Math.min(state.height - 1, Math.ceil(cy + los));
          for (let y = minY; y <= maxY; y++) {
            for (let x = minX; x <= maxX; x++) {
              const dx = x + 0.5 - cx;
              const dy = y + 0.5 - cy;
              if (dx * dx + dy * dy > losSquared) continue;
              const idx = y * state.width + x;
              visibility.visible[idx] = 1;
              visibility.explored[idx] = 1;
            }
          }
        }
        for (const entity of state.entities) {
          if (entity.owner === player) {
            delete visibility.memory[entity.id];
            continue;
          }
          if (entity.dead) continue;
          if (!isEntityVisible(state, player, entity)) continue;
          if (!lingersInFog(rulesForPlayer(state, entity.owner), entity)) continue;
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
          visibility.memory[entity.id] = snapshot;
          refreshed.add(entity.id);
        }
        for (const key of Object.keys(visibility.memory)) {
          const remembered = visibility.memory[Number(key)];
          if (refreshed.has(remembered.id)) continue;
          const idx = Math.floor(remembered.y) * state.width + Math.floor(remembered.x);
          if (!visibility.visible[idx]) continue;
          if (!livingById) {
            livingById = new Map();
            for (const e of state.entities) if (!e.dead) livingById.set(e.id, e);
          }
          const live = livingById.get(remembered.id);
          if (!live || (remembered.lastSeenAt !== state.tick && !isEntityVisible(state, player, live))) {
            delete visibility.memory[Number(key)];
          }
        }
      }
    };

    const seats = ([1, 2, 3, 4, 5] as PlayerId[]).map(id => ({
      id, team: (id <= 2 ? 1 : 2) as 1 | 2, civ: FALLBACK_RULES.civilization.key,
    }));
    const state = createArmyGame(18, FALLBACK_RULES, seats, { map: 'black-forest' });
    let seed = 0x2545f491;
    const next = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 0x1_0000_0000;
    const movers = state.entities.filter(e => e.owner !== 0 && isUnit(e.kind));

    for (let round = 0; round < 12; round++) {
      state.tick += 1;
      for (const mover of movers) {
        mover.position.x = 2 + next() * (state.width - 4);
        mover.position.y = 2 + next() * (state.height - 4);
      }
      if (round === 4) {
        // Mutate a resource position and fell a tree mid-run to exercise spatial cache invalidation:
        const tree = state.entities.find(e => e.kind === 'resource' && !e.dead)!;
        tree.dead = true;
        const berries = state.entities.find(e => e.kind === 'resource' && e.resourceKind === 'food' && !e.dead)!;
        berries.position.x = Math.min(state.width - 2, berries.position.x + 3);
      }
      const clone = structuredClone({ ...state, rules: undefined }) as unknown as GameState;
      clone.rules = state.rules;
      updateVisibility(state);
      referenceUpdateVisibility(clone);
      const allScores = calculateAllScores(state);
      for (const seat of occupiedSeats(state)) {
        const a = seatValue(state.visibility, seat), b = seatValue(clone.visibility, seat);
        expect(a.visible).toEqual(b.visible);
        expect(a.explored).toEqual(b.explored);
        expect(JSON.stringify(a.memory)).toBe(JSON.stringify(b.memory));
        expect(allScores[seat]).toEqual(calculateScore(state, seat));
        expect(JSON.stringify(observe(state, seat))).toBe(JSON.stringify(observe(clone, seat)));
      }
    }
  });

  it('invalidates steady-tick (>512 resources) solid-pile and obstacle-grid caches immediately on invalidateSolidPiles', () => {
    const state = createGame(29, FALLBACK_RULES, undefined, 'black-forest');
    state.solidResourceVersion = 2;
    expect(state.entities.filter(e => e.kind === 'resource' && !e.dead).length).toBeGreaterThan(512);
    const land = terrainLayer(state, LAND_RESTRICTION, 1);

    // Warm steady-tick caches inside beginNavStep/endNavStep across ticks 1 -> 2 -> 3.
    for (let tick = 1; tick <= 3; tick++) {
      state.tick = tick;
      beginNavStep(state);
      try {
        const piles = solidPilesFor(state);
        const grid = sharedEntityGrid(state, 1, land, false);
        expect(piles.length).toBeGreaterThan(512);
        expect(grid.blocked).toEqual(entityGrid(state, -1, 1, land, false).blocked);
      } finally {
        endNavStep();
      }
    }

    // Tick 4: fell a tree mid-step and call invalidateSolidPiles (matching game.ts kill/gather/blast).
    state.tick = 4;
    beginNavStep(state);
    try {
      const pilesBefore = solidPilesFor(state);
      const tree = state.entities.find(e => e.kind === 'resource' && e.node === 'tree' && !e.dead)!;
      const treeTile = Math.floor(tree.position.y) * state.width + Math.floor(tree.position.x);
      expect(sharedEntityGrid(state, 1, land, false).blocked[treeTile]).toBe(1);

      tree.amount = 0;
      tree.dead = true;
      invalidateSolidPiles(state);

      const pilesAfter = solidPilesFor(state);
      expect(pilesAfter.length).toBe(pilesBefore.length - 1);
      expect(pilesAfter.some(p => p.id === tree.id)).toBe(false);
      const gridAfter = sharedEntityGrid(state, 1, land, false);
      const refAfter = entityGrid(state, -1, 1, land, false);
      expect(gridAfter.blocked).toEqual(refAfter.blocked);
      expect(gridAfter.solidOnly).toEqual(refAfter.solidOnly);
    } finally {
      endNavStep();
    }
  });

  it('preserves exact checksum and nav/visibility parity across incremental invalidateSolidPiles(state, entity), garrison boarding, and stump/corpse expiry (#460)', () => {
    const state = createGame(460, FALLBACK_RULES, undefined, 'black-forest');
    state.solidResourceVersion = 2;
    expect(state.entities.filter(e => e.kind === 'resource' && !e.dead).length).toBeGreaterThan(512);
    const land = terrainLayer(state, LAND_RESTRICTION, 1);

    // Warm steady-step caches across ticks 1..5.
    for (let i = 0; i < 5; i++) stepGame(state);

    // 1. Order a villager to chop a nearby visible tree (exercises incremental gather vis tracking + depletion)
    //    and another villager to garrison inside the TC (exercises mid-tick garrison cache migration).
    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center' && !e.dead)!;
    const vils = state.entities.filter(e => e.owner === 1 && e.kind === 'villager' && !e.dead);
    expect(vils.length).toBeGreaterThanOrEqual(2);
    const chopper = vils[0]!;
    const boarder = vils[1]!;

    // Pick a visible tree near TC, set low amount so it depletes & expires as a stump mid-run.
    const nearTree = state.entities
      .filter(e => e.kind === 'resource' && e.node === 'tree' && !e.dead)
      .sort((a, b) => Math.hypot(a.position.x - tc.position.x, a.position.y - tc.position.y)
        - Math.hypot(b.position.x - tc.position.x, b.position.y - tc.position.y))[0]!;
    nearTree.amount = 2;
    chopper.position = { x: nearTree.position.x - 1.1, y: nearTree.position.y };
    boarder.position = { x: tc.position.x + tc.radius + 0.25, y: tc.position.y };

    // Also add an enemy villager corpse about to expire mid-run so non-resource compaction migrates caches.
    const p2Vil = state.entities.find(e => e.owner === 2 && e.kind === 'villager' && !e.dead)!;
    p2Vil.hp = 0;

    // Clone via JSON before issuing commands so reference runs with cold caches after reload.
    const clone = JSON.parse(JSON.stringify({ ...state, rules: undefined })) as GameState;
    clone.rules = state.rules;

    for (const s of [state, clone]) {
      const sChopper = s.entities.find(e => e.id === chopper.id)!;
      const sBoarder = s.entities.find(e => e.id === boarder.id)!;
      const sTree = s.entities.find(e => e.id === nearTree.id)!;
      const sTc = s.entities.find(e => e.id === tc.id)!;
      expect(applyCommand(s, { kind: 'order', player: 1, entityIds: [sChopper.id], target: sTree.position, targetId: sTree.id }).ok).toBe(true);
      expect(applyCommand(s, { kind: 'order', player: 1, entityIds: [sBoarder.id], target: sTc.position, targetId: sTc.id }).ok).toBe(true);
    }

    let sawGarrisoned = false;
    let sawTreeDepleted = false;
    let sawTreeExpired = false;
    for (let step = 0; step < 120; step++) {
      stepGame(state);
      // Force fresh uncached reload every 20 ticks on clone (or step continuously, then verify vs fresh JSON reload).
      stepGame(clone);
      if (state.entities.every(e => e.id !== boarder.id)) sawGarrisoned = true;
      const tCur = state.entities.find(e => e.id === nearTree.id);
      if (!tCur || tCur.dead) sawTreeDepleted = true;
      if (!tCur) sawTreeExpired = true;
      if (step % 20 === 19) {
        expect(checksumState(state)).toBe(checksumState(clone));
        const gridLive = sharedEntityGrid(state, 1, land, false);
        const gridRef = entityGrid(state, -1, 1, land, false);
        expect(gridLive.blocked).toEqual(gridRef.blocked);
        expect(gridLive.solidOnly).toEqual(gridRef.solidOnly);
      }
    }
    expect(sawGarrisoned).toBe(true);
    expect(sawTreeDepleted).toBe(true);

    // Final parity check against a completely fresh cold JSON reload after all migrations.
    const cold = JSON.parse(JSON.stringify({ ...state, rules: undefined })) as GameState;
    cold.rules = state.rules;
    for (let i = 0; i < 10; i++) {
      stepGame(state);
      stepGame(cold);
    }
    expect(checksumState(state)).toBe(checksumState(cold));
    expect(sharedEntityGrid(state, 1, land, false).blocked).toEqual(entityGrid(cold, -1, 1, land, false).blocked);
    // Exercise direct single-entity invalidateSolidPiles(state, entity) parity as well.
    state.tick += 1;
    beginNavStep(state);
    try {
      const anotherTree = state.entities.find(e => e.kind === 'resource' && e.node === 'tree' && !e.dead)!;
      const beforeCount = solidPilesFor(state).length;
      anotherTree.amount = 0;
      anotherTree.dead = true;
      invalidateSolidPiles(state, anotherTree);
      expect(solidPilesFor(state).length).toBe(beforeCount - 1);
      expect(sharedEntityGrid(state, 1, land, false).blocked).toEqual(entityGrid(state, -1, 1, land, false).blocked);
      expect(sharedEntityGrid(state, 1, land, false).solidOnly).toEqual(entityGrid(state, -1, 1, land, false).solidOnly);
    } finally {
      endNavStep();
    }
    // Note: tree decay may exceed 120 ticks depending on corpseSeconds; ensure expiry compaction also tested directly.
    if (!sawTreeExpired) {
      const deadTree = state.entities.find(e => e.id === nearTree.id);
      if (deadTree) {
        deadTree.decayTicks = 1;
        stepGame(state);
        expect(state.entities.find(e => e.id === nearTree.id)).toBeUndefined();
        const coldPost = JSON.parse(JSON.stringify({ ...state, rules: undefined })) as GameState;
        coldPost.rules = state.rules;
        for (let i = 0; i < 5; i++) { stepGame(state); stepGame(coldPost); }
        expect(checksumState(state)).toBe(checksumState(coldPost));
      }
    }
  });

  it('migrates SpatialEntityIndex and NavGrid cleanly when tail resources expire in reverse order (rc-1, rc-2, rc-3) (#460)', () => {
    const state = createGame(461, FALLBACK_RULES, undefined, 'black-forest');
    state.solidResourceVersion = 2;
    const land = terrainLayer(state, LAND_RESTRICTION, 1);

    // Warm steady-step caches across ticks 1..3.
    for (let i = 0; i < 3; i++) stepGame(state);

    const initialSpatial = getSpatialEntities(state);
    const rc = initialSpatial.resCount;
    expect(rc).toBeGreaterThan(512);
    const tailTrees = [
      initialSpatial.resRefs[rc - 1]!,
      initialSpatial.resRefs[rc - 2]!,
      initialSpatial.resRefs[rc - 3]!,
    ];

    // Expire the last 3 indexed Gaia resources one per tick in reverse order
    // (rc-1, then rc-2, then rc-3) so the fast path sees a tombstoned tail (-1).
    for (const tree of tailTrees) {
      tree.amount = 0;
      tree.hp = 0;
      tree.dead = true;
      tree.decayTicks = 1;
      invalidateSolidPiles(state, tree);
      stepGame(state);
      expect(state.entities.find(e => e.id === tree.id)).toBeUndefined();

      // Compare live migrated caches against a completely cold JSON reload.
      const cold = JSON.parse(JSON.stringify({ ...state, rules: undefined })) as GameState;
      cold.rules = state.rules;
      expect(checksumState(state)).toBe(checksumState(cold));

      const liveSpatial = getSpatialEntities(state);
      expect(liveSpatial).toBe(initialSpatial);
      const coldSpatial = getSpatialEntities(cold);
      // Every non-tombstoned resIndices entry must point to its exact Gaia resource.
      let liveCount = 0;
      for (let k = 0; k < liveSpatial.resCount; k++) {
        const idx = liveSpatial.resIndices[k];
        if (idx === -1) continue;
        liveCount++;
        const e = state.entities[idx];
        expect(e).toBe(liveSpatial.resRefs[k]);
        expect(e.owner).toBe(0);
        expect(e.kind).toBe('resource');
      }
      expect(liveCount).toBe(coldSpatial.resCount);

      // Every tile bucket in liveSpatial.tileHead must match coldSpatial's entity IDs.
      const expiredTile = Math.floor(tree.position.y) * state.width + Math.floor(tree.position.x);
      const idsAt = (sp: typeof liveSpatial, tile: number): number[] => {
        const ids: number[] = [];
        for (let k = sp.tileHead[tile]; k !== -1; k = sp.resNext[k]) {
          ids.push(sp.resRefs[k]!.id);
        }
        return ids.sort((a, b) => a - b);
      };
      expect(idsAt(liveSpatial, expiredTile)).toEqual(idsAt(coldSpatial, expiredTile));
      expect(idsAt(liveSpatial, expiredTile)).not.toContain(tree.id);

      // NavGrid parity after tail-resource compaction.
      expect(sharedEntityGrid(state, 1, land, false).blocked).toEqual(entityGrid(cold, -1, 1, land, false).blocked);
      expect(sharedEntityGrid(state, 1, land, false).solidOnly).toEqual(entityGrid(cold, -1, 1, land, false).solidOnly);
    }

    // Step 10 more ticks and confirm ongoing checksum parity vs cold reload.
    const coldAfter = JSON.parse(JSON.stringify({ ...state, rules: undefined })) as GameState;
    coldAfter.rules = state.rules;
    for (let i = 0; i < 10; i++) {
      stepGame(state);
      stepGame(coldAfter);
    }
    expect(checksumState(state)).toBe(checksumState(coldAfter));
  });
});
