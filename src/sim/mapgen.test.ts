import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createArmyGame, type ArmySeatSetup } from './army-scenario';
import { playerFor } from './army-teams';
import { checksumState } from './checksum';
import { FALLBACK_RULES, OPEN_WATER_TERRAINS, groundAllows, isAnimal, isShallows, restrictionOf, rulesFromManifest, terrainAllows } from './data';
import { applyCommand, createGame, stepGame } from './game';
import { ARABIA_BIOMES, selectArabiaBiome, TERRAIN_BEACH, TERRAIN_SHALLOWS, TERRAIN_WATER, TERRAIN_WATER_MEDIUM, beachify, isOpenWater } from './mapgen';
import { random01, seedFrom } from './random';
import { biomeOf } from '../view/scatter';
import { interpolatedElevationAt } from '../view/world';
import { buildNavGrid, findPath } from './nav';
import type { Entity, GameState, PlayerId } from './types';

/** Tiles of the player-1 half holding a tree, as a set of `y*width+x`. */
const treeTiles = (state: GameState): Set<number> => {
  const tiles = new Set<number>();
  for (const e of state.entities) {
    if (e.kind !== 'resource' || e.resourceKind !== 'wood') continue;
    tiles.add(Math.floor(e.position.y) * state.width + Math.floor(e.position.x));
  }
  return tiles;
};

const occupiedTiles = (state: GameState): Set<number> => {
  const tiles = new Set<number>();
  for (const e of state.entities) {
    if (e.kind === 'resource' && e.resourceKind === 'wood') continue;
    tiles.add(Math.floor(e.position.y) * state.width + Math.floor(e.position.x));
  }
  return tiles;
};

describe('the grown map', () => {
  // The acceptance for M1 (docs/map-build-plan.md): the old frontier-at-random
  // growth left 19 of 63 interior tiles open in one wood and a diagonal gap a
  // determined unit threaded (docs/backlog.md). The original's growth plus
  // cleanTerrain is the fix, and these assert its two guarantees directly.
  it('leaves no pinhole inside a wood on seed 7', () => {
    const state = createGame(7, FALLBACK_RULES);
    const trees = treeTiles(state);
    const occupied = occupiedTiles(state);
    expect(trees.size).toBeGreaterThan(100);
    for (let y = 1; y < state.height - 1; y++) {
      for (let x = 1; x < state.width - 1; x++) {
        const tile = y * state.width + x;
        if (trees.has(tile) || occupied.has(tile)) continue;
        const n = trees.has(tile - state.width);
        const s = trees.has(tile + state.width);
        const w = trees.has(tile - 1);
        const e = trees.has(tile + 1);
        expect((n && s) || (w && e), `pinhole at ${x},${y}`).toBe(false);
      }
    }
  });

  it('leaves no diagonal-only squeeze through a wood on seed 7', () => {
    const state = createGame(7, FALLBACK_RULES);
    const trees = treeTiles(state);
    const occupied = occupiedTiles(state);
    for (let y = 0; y < state.height - 1; y++) {
      for (let x = 0; x < state.width - 1; x++) {
        const a = y * state.width + x;          // top-left of the 2x2
        const b = a + 1;                         // top-right
        const c = a + state.width;               // bottom-left
        const d = c + 1;                         // bottom-right
        const squeeze =
          (trees.has(a) && trees.has(d) && !trees.has(b) && !trees.has(c)
            && !occupied.has(b) && !occupied.has(c))
          || (trees.has(b) && trees.has(c) && !trees.has(a) && !trees.has(d)
            && !occupied.has(a) && !occupied.has(d));
        expect(squeeze, `diagonal squeeze in the 2x2 at ${x},${y}`).toBe(false);
      }
    }
  });

  // M2's acceptance: the distance bands are the original's boxes, tested per
  // axis, so resources reach a band's corners -- further out by straight-line
  // distance than the old polar scatter's `far` could ever put them.
  it('keeps every opening resource inside its box and no group overlapping', () => {
    for (const seed of [1, 7, 51, 90]) {
      const state = createGame(seed, FALLBACK_RULES);
      const seen = new Set<number>();
      for (const e of state.entities) {
        if (e.kind !== 'resource' && e.kind !== 'sheep' && e.kind !== 'deer' && e.kind !== 'boar') continue;
        const tile = Math.floor(e.position.y) * state.width + Math.floor(e.position.x);
        expect(seen.has(tile), `two placements share tile ${tile} on seed ${seed}`).toBe(false);
        seen.add(tile);
      }
      // Gold's widest band is 35 per axis; grouping can spill a couple of
      // tiles past the box the seed tile was drawn from.
      const start = state.entities.find(e => e.kind === 'town-center' && e.owner === 1)!.position;
      for (const e of state.entities) {
        if (e.kind !== 'resource' || e.resourceKind !== 'gold') continue;
        if (e.position.x > state.width / 2) continue; // player 1's half
        expect(Math.abs(e.position.x - start.x)).toBeLessThanOrEqual(38);
        expect(Math.abs(e.position.y - start.y)).toBeLessThanOrEqual(38);
      }
    }
  });

  it('v1 reaches the corners of a box band across a seed sweep', () => {
    // A polar scatter cannot put berries further than 12 straight-line tiles
    // out; a box band's corner is ~17. Seeing one past 13.5 in a sweep is the
    // legacy v1 box working. (Tight grouping can drift ~2 tiles from the seed tile.)
    let furthest = 0;
    for (let seed = 1; seed <= 40; seed++) {
      const state = createGame(seed, FALLBACK_RULES, undefined, 'arabia', undefined, undefined, undefined, 1);
      for (const e of state.entities) {
        if (e.kind !== 'resource' || e.resourceKind !== 'food' || e.position.x > 60) continue;
        const start = state.entities.find(e => e.kind === 'town-center' && e.owner === 1)!.position;
        furthest = Math.max(furthest, Math.hypot(e.position.x - start.x, e.position.y - start.y));
      }
    }
    expect(furthest).toBeGreaterThan(13.5);
  });

  it('mirrors the two halves exactly', () => {
    const state = createGame(11, FALLBACK_RULES);
    const half = (predicate: (e: Entity) => boolean) => state.entities.filter(predicate).length;
    for (const kind of ['gold', 'stone', 'food', 'wood'] as const) {
      const left = half(e => e.kind === 'resource' && e.resourceKind === kind && e.position.x < 60);
      const right = half(e => e.kind === 'resource' && e.resourceKind === kind && e.position.x >= 60);
      expect(left, kind).toBe(right);
    }
  });

  it('deals ponds in the woods at the script\'s rates, ringed by trees', () => {
    // `Arabia.rms`: 30% no ponds, 40% FEW (16 tiles), 25% NORMAL (32), 5%
    // MANY (48), scaled by area (x1.44 on 120x120) -- so 0, 23, 46 or 69
    // tiles, give or take the rounding of each half. Every pond tile is a
    // wood tile with wood all round it, and the water carries no tree.
    const seen = new Map<number, number>();
    for (let seed = 1; seed <= 24; seed++) {
      const state = createGame(seed, FALLBACK_RULES);
      const trees = treeTiles(state);
      const water: number[] = [];
      state.terrain.forEach((id, tile) => { if (id === TERRAIN_WATER) water.push(tile); });
      seen.set(water.length, (seen.get(water.length) ?? 0) + 1);
      for (const tile of water) {
        expect(trees.has(tile), `tree on water at ${tile}`).toBe(false);
        expect(occupiedTiles(state).has(tile), `object on water at ${tile}`).toBe(false);
        const x = tile % state.width;
        const y = Math.floor(tile / state.width);
        // Ringed by the engine's beach, which carries no tree, inside the
        // wood: the script's spacing keeps the water a tile off open ground
        // and the sweep makes that tile sand.
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            const other = (y + dy) * state.width + x + dx;
            const id = state.terrain[other];
            expect(id === TERRAIN_WATER || id === TERRAIN_BEACH,
              `pond at ${x},${y} touches ${id}`).toBe(true);
            if (id === TERRAIN_BEACH) expect(trees.has(other), `tree on the beach at ${other}`).toBe(false);
          }
        }
        // Mirrored across x like the wood it sits in.
        expect(state.terrain[y * state.width + (state.width - 1 - x)]).toBe(TERRAIN_WATER);
      }
    }
    const sizes = [...seen.keys()].sort((a, b) => a - b);
    expect(sizes[0]).toBe(0);
    expect(sizes.length).toBeGreaterThanOrEqual(3);
    for (const size of sizes.slice(1)) expect([24, 46, 70]).toContain(size);
  });

  it('masks the sea of Islands into a shallow rim and a medium body', () => {
    // `F_WaterMasking.inc` (WMASK_VODA): the sea stays `VODA` for five
    // tiles out from any other terrain and is `MED_WATER` beyond -- DE's
    // Islands minimap shows the two blues, and its main view a pale band
    // along every coast about five tiles wide. Arabia's ponds take no
    // masking: the script does not include it, and a pond is never five
    // tiles from its bank anyway.
    for (const seed of [1, 2, 3]) {
      const state = createGame(seed, FALLBACK_RULES, undefined, 'islands');
      const { width, height } = state;
      const landWithin = (x: number, y: number, reach: number): boolean => {
        for (let dy = -reach; dy <= reach; dy++) {
          for (let dx = -reach; dx <= reach; dx++) {
            const nx = x + dx;
            const ny = y + dy;
            if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
            if (!isOpenWater(state.terrain[ny * width + nx])) return true;
          }
        }
        return false;
      };
      let shallow = 0;
      let medium = 0;
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const id = state.terrain[y * width + x];
          if (id === TERRAIN_WATER_MEDIUM) {
            medium++;
            expect(landWithin(x, y, 5), `medium water at ${x},${y} within five of land`).toBe(false);
          } else if (id === TERRAIN_WATER) {
            shallow++;
            expect(landWithin(x, y, 5), `shallow water at ${x},${y} with no land within five`).toBe(true);
          }
        }
      }
      expect(medium, `seed ${seed} has an open sea`).toBeGreaterThan(shallow);
      expect(shallow, `seed ${seed} has a rim`).toBeGreaterThan(width);
    }
    for (const id of createGame(4).terrain) expect(id).not.toBe(TERRAIN_WATER_MEDIUM);
  });

  it('dresses the board in a biome instead of one flat terrain', () => {
    // Arabia rolls a biome per match and each names its own ground, forest,
    // two forest variations and four blend terrains scattered in clumps. The
    // board used to be grass and forest and nothing else.
    const state = createGame(11, FALLBACK_RULES);
    const counts = new Map<number, number>();
    for (const id of state.terrain) counts.set(id, (counts.get(id) ?? 0) + 1);
    expect(counts.size, 'a dressed board carries more than grass and wood').toBeGreaterThan(3);
    // No single terrain is the whole board, and the base is still most of it.
    const share = [...counts.values()].map(n => n / state.terrain.length).sort((a, b) => b - a);
    expect(share[0]).toBeLessThan(0.95);
    expect(share[0]).toBeGreaterThan(0.3);
  });

  it('rolls different biomes for different seeds', () => {
    const bases = new Set<number>();
    for (let seed = 1; seed <= 24; seed++) {
      const state = createGame(seed, FALLBACK_RULES);
      const counts = new Map<number, number>();
      for (const id of state.terrain) counts.set(id, (counts.get(id) ?? 0) + 1);
      bases.add([...counts.entries()].sort((a, b) => b[1] - a[1])[0][0]);
    }
    // The roll used to come off the generator's very first draw, which is
    // degenerate for a small seed: forty consecutive seeds dealt one biome
    // (issue #44). The dressing draws from a mixed stream of its own.
    expect(bases.size, 'every seed dealt the same biome').toBeGreaterThan(1);
  });

  it('dresses without moving a single object', () => {
    // The dressing draws from its own stream precisely so it cannot shift the
    // board. Same seed, same everything a player can pick up or walk into.
    const layout = (state: GameState) => state.entities
      .filter(e => e.kind !== 'town-center')
      .map(e => `${e.kind}:${e.position.x.toFixed(3)},${e.position.y.toFixed(3)}`)
      .sort()
      .join('|');
    const a = createGame(11, FALLBACK_RULES);
    const b = createGame(11, FALLBACK_RULES);
    expect(layout(a)).toBe(layout(b));
    // And the dressing itself is the same both times.
    expect(a.terrain.join(',')).toBe(b.terrain.join(','));
  });

  it('generates the same board and match for the same seed', () => {
    const play = () => {
      const state = createGame(29, FALLBACK_RULES);
      for (let i = 0; i < 200; i++) stepGame(state);
      return checksumState(state);
    };
    expect(play()).toBe(play());
  });

  it('dresses each biome with only its own terrain ids', () => {
    // Covers all eleven plus BOTH 50/50 blend branches, not a base-terrain
    // guess (four biomes share base100). No silent skip or grass exemption.
    const dealt = new Set<string>();
    const variants = new Set<string>();
    for (const seed of [1, 2, 3, 4, 6, 7, 10, 17, 22, 23, 30, 37, 40]) {
      const state = createGame(seed, FALLBACK_RULES);
      expect(state.mapgenVersion).toBe(5);
      const biome = selectArabiaBiome({ seed: seedFrom(state.matchSeed ^ 0x5ee_d1) });
      dealt.add(biome.name);
      variants.add(`${biome.name}:${biome.blendA}:${biome.blendB}:${biome.blendC}`);
      expect(biomeOf(state)).toEqual(biome);
      const allowed = new Set([
        1, 2, biome.base, biome.blendA, biome.blendB, biome.blendC, biome.blendD,
        biome.forest, biome.forestEdge, biome.forestVariationA, biome.forestVariationB,
        biome.forestBlend, biome.stragglerForest, biome.stragglerForestVariation,
      ]);
      for (const id of new Set(state.terrain)) expect(allowed.has(id), `${seed}: ${biome.name} terrain ${id}`).toBe(true);
      expect(state.terrain).toContain(biome.base);
      expect(state.entities.filter(e => e.kind === 'relic')).toHaveLength(5);
    }
    expect([...dealt].sort()).toEqual(ARABIA_BIOMES.map(b => b.name).sort());
    expect(variants.size).toBe(13);
  });

  it('biome selection is deterministic per seed', () => {
    for (const seed of [1, 7, 17, 23, 30, 37, 40]) {
      const a = createGame(seed, FALLBACK_RULES);
      const b = createGame(seed, FALLBACK_RULES);
      expect(checksumState(a)).toBe(checksumState(b));
      const restored: GameState = JSON.parse(JSON.stringify(a));
      for (let i = 0; i < 20; i++) { stepGame(a); stepGame(restored); }
      expect(checksumState(restored)).toBe(checksumState(a));
    }
  });

  it('uses the RMS 9/10-percent weights and both half-probability blend choices', () => {
    expect(ARABIA_BIOMES.map(b => b.percentChance)).toEqual([9, 9, 9, 9, 9, 9, 10, 9, 9, 9, 9]);
    const buckets = new Set<number>();
    for (let seed = 1; seed <= 4096; seed++) {
      const rng = { seed: seedFrom(seed) }, expectedRng = { ...rng };
      const bucket = Math.floor(random01(expectedRng) * 100);
      buckets.add(bucket);
      let end = 0;
      const expected = ARABIA_BIOMES.find(b => bucket < (end += b.percentChance))!;
      const alternate = expected.alternate && random01(expectedRng) >= 0.5;
      expect(selectArabiaBiome(rng)).toEqual(alternate ? { ...expected, ...expected.alternate } : expected);
      expect(rng).toEqual(expectedRng);
    }
    expect(buckets.size).toBe(100);
  });
});

describe('black forest', () => {
  // M4: a map type is a descriptor, not code. Black Forest is Arabia with the
  // base terrain set to forest, a clearing carved per player at the owned
  // script's numbers, and one road between them.
  const towncenters = (state: GameState): [Entity, Entity] => {
    const tcs = state.entities.filter(e => e.kind === 'town-center');
    return [tcs.find(e => e.owner === 1)!, tcs.find(e => e.owner === 2)!];
  };

  /** Whether `to`'s neighbourhood is walkable from `from`. findPath never
   * says no -- it walks as close as it can by design -- so the question
   * needs a flood fill. 8-connected, so a "no" is a strong no. */
  const reachable = (grid: ReturnType<typeof buildNavGrid>, from: Entity, to: Entity): boolean => {
    const seen = new Uint8Array(grid.width * grid.height);
    const start = { x: Math.floor(from.position.x + 2), y: Math.floor(from.position.y) };
    const queue = [start.y * grid.width + start.x];
    seen[queue[0]] = 1;
    const goal = { x: Math.floor(to.position.x), y: Math.floor(to.position.y) };
    while (queue.length) {
      const tile = queue.pop()!;
      const x = tile % grid.width;
      const y = Math.floor(tile / grid.width);
      if (Math.abs(x - goal.x) <= 2 && Math.abs(y - goal.y) <= 2) return true;
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]]) {
        const nx = x + dx;
        const ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= grid.width || ny >= grid.height) continue;
        const next = ny * grid.width + nx;
        if (seen[next] || grid.blocked[next]) continue;
        seen[next] = 1;
        queue.push(next);
      }
    }
    return false;
  };

  it('v3 is a wood with two clearings and a road that connects them', () => {
    const state = createGame(7, FALLBACK_RULES, undefined, 'black-forest', undefined, undefined, undefined, 3);
    const trees = state.entities.filter(
      e => e.kind === 'resource' && e.resourceKind === 'wood').length;
    // The source allocates 44% to clearings; cleaning and the road consume
    // slightly more. The old >8000 asserted the undersized clearing bug.
    expect(trees / (state.width * state.height)).toBeGreaterThan(0.5);
    expect(trees / (state.width * state.height)).toBeLessThan(0.56);
    const [home, enemy] = towncenters(state);
    const grid = buildNavGrid(state);
    expect(reachable(grid, home, enemy)).toBe(true);
    expect(findPath(grid, home.position, enemy.position)).toBeDefined();
  });

  it('v3 has no route but its historical straight road', () => {
    // Cutting the road's cross-section at the centreline must disconnect the
    // two town centers: if any other way round existed -- a gap in the wood,
    // a walkable rim along the map edge -- the flood fill would find it.
    const state = createGame(7, FALLBACK_RULES, undefined, 'black-forest', undefined, undefined, undefined, 3);
    const [home, enemy] = towncenters(state);
    const grid = buildNavGrid(state);
    for (const y of [59, 60, 61]) {
      grid.blocked[y * state.width + 60] = 1;
    }
    expect(reachable(grid, home, enemy)).toBe(false);
  });

  it('replays identically and keeps its opening fair', () => {
    const play = () => {
      const state = createGame(11, FALLBACK_RULES, undefined, 'black-forest');
      for (let i = 0; i < 200; i++) stepGame(state);
      return checksumState(state);
    };
    expect(play()).toBe(play());
    const state = createGame(11, FALLBACK_RULES, undefined, 'black-forest');
    for (const kind of ['gold', 'stone', 'food'] as const) {
      const left = state.entities.filter(
        e => e.kind === 'resource' && e.resourceKind === kind && e.position.x < 60).length;
      const right = state.entities.filter(
        e => e.kind === 'resource' && e.resourceKind === kind && e.position.x >= 60).length;
      expect(left, kind).toBe(right);
    }
  });

  it('refuses a map type nobody defined', () => {
    expect(() => createGame(1, FALLBACK_RULES, undefined, 'atlantis')).toThrow(/unknown map/);
  });
});

describe('a painted map', () => {
  // C1 (docs/map-build-plan.md): the whole conditioning architecture proved
  // with a hand-painted PNG -- offline image in, committed descriptor out,
  // playable board from a pure function of (descriptor, seed).
  it('lays the painted terrain down as the board, tile for tile', () => {
    const state = createGame(7, FALLBACK_RULES, undefined, 'painted-proof');
    const baked = JSON.parse(
      readFileSync('src/sim/maps/painted-proof.json', 'utf8')) as { terrain: number[] };
    expect(state.terrain).toEqual(baked.terrain);
    const treeTiles = new Set(state.entities
      .filter(e => e.kind === 'resource' && e.resourceKind === 'wood')
      .map(e => Math.floor(e.position.y) * state.width + Math.floor(e.position.x)));
    let missing = 0;
    for (let tile = 0; tile < baked.terrain.length; tile++) {
      if (baked.terrain[tile] === 10 && !treeTiles.has(tile)) missing++;
    }
    // A painted forest tile is a tree unless something already stood there.
    expect(missing).toBeLessThan(5);
    expect(treeTiles.size).toBeGreaterThan(2000);
  });

  it('records what it was painted from, verifiably', () => {
    const descriptor = JSON.parse(readFileSync('src/sim/maps/painted-proof.json', 'utf8')) as {
      source: { file: string; sha256: string };
    };
    const painted = readFileSync(`tools/maps/${descriptor.source.file}`);
    expect(createHash('sha256').update(painted).digest('hex')).toBe(descriptor.source.sha256);
  });

  it('gives the same checksum for the same descriptor and seed', () => {
    const play = () => {
      const state = createGame(13, FALLBACK_RULES, undefined, 'painted-proof');
      for (let i = 0; i < 200; i++) stepGame(state);
      return checksumState(state);
    };
    expect(play()).toBe(play());
  });
});

describe('the Windsor footprint', () => {
  const descriptor = JSON.parse(readFileSync('src/sim/maps/windsor.json', 'utf8')) as {
    width: number; height: number; terrain: number[];
    source: { clearedStarts: { tiles: [number, number][] } };
  };

  it('deals the full 392-tile baked board with starts in its recorded clearings', () => {
    const state = createGame(42, FALLBACK_RULES, undefined, 'windsor');
    expect([state.width, state.height]).toEqual([392, 392]);
    // The survey's ground, tile for tile, plus the engine's beach on every
    // bank: the sweep is the one thing the generator adds to a baked board.
    const banked = [...descriptor.terrain];
    beachify(banked, 392, 392);
    expect(state.terrain).toEqual(banked);
    expect(state.terrain.filter(id => id === TERRAIN_BEACH).length).toBeGreaterThan(5_000);
    expect(state.terrain.filter(id => id === 1).length).toBeGreaterThan(13_000);
    // Fewer road tiles than the survey has, by the ones on a bank.
    expect(state.terrain.filter(id => id === 24).length).toBeGreaterThan(19_000);
    expect(state.entities.filter(e => e.kind === 'resource' && e.resourceKind === 'wood').length)
      .toBeLessThan(6_000);
    const castle = state.entities.find(e => e.owner === 0 && e.kind === 'castle');
    const horse = state.entities.find(e => e.owner === 0 && e.kind === 'scout-cavalry');
    // Transposed with the survey (x and y swapped for AoE2's handedness).
    expect(castle?.position).toEqual({ x: 158.543, y: 183.007 });
    expect(horse?.position).toEqual({ x: 375.5, y: 375.5 }); // load-time unit placement snaps the surveyed point
    const townCentres = state.entities
      .filter(e => e.kind === 'town-center')
      .map(e => [e.position.x, e.position.y]);
    expect(townCentres).toEqual(descriptor.source.clearedStarts.tiles);
  });

  it('remains deterministic at the larger dimensions', () => {
    const play = () => {
      const state = createGame(17, FALLBACK_RULES, undefined, 'windsor');
      for (let i = 0; i < 50; i++) stepGame(state);
      return checksumState(state);
    };
    expect(play()).toBe(play());
  });
});

describe('Windsor deals no fauna onto water (#328)', () => {
  // Row 7 lists no water and the deer's row 1 no beach either: a sheep, deer
  // or boar dealt onto the surveyed Thames can never walk out. The object
  // pass therefore owes every dealt pair land on both sides of the
  // unmirrored board, at the opening's full counts.
  const fauna = (state: GameState) => state.entities.filter(e => isAnimal(e.kind));
  const tileOf = (state: GameState, e: Entity) =>
    state.terrain[Math.floor(e.position.y) * state.width + Math.floor(e.position.x)];
  const onWater = (state: GameState, e: Entity) => OPEN_WATER_TERRAINS.has(tileOf(state, e));
  const expectOnLand = (state: GameState, seed: number) => {
    for (const animal of fauna(state)) {
      expect(onWater(state, animal),
        `${animal.kind} at ${animal.position.x},${animal.position.y} on water, seed ${seed}`).toBe(false);
      expect(groundAllows(FALLBACK_RULES, restrictionOf(FALLBACK_RULES, animal), tileOf(state, animal)),
        `${animal.kind} on ground its row refuses, seed ${seed}`).toBe(true);
    }
  };

  it('places the full opening deal on land across seeds', () => {
    for (const seed of [1, 2, 3, 7, 17, 42, 99, 123, 325, 2024]) {
      const state = createGame(seed, FALLBACK_RULES, undefined, 'windsor');
      const animals = fauna(state);
      // Eight sheep, four deer and two boar a side: nothing dropped to keep
      // the deal clean, nothing doubled to fill a rejected bank tile.
      expect(animals.filter(e => e.kind === 'sheep').length, `sheep seed ${seed}`).toBe(16);
      expect(animals.filter(e => e.kind === 'deer').length, `deer seed ${seed}`).toBe(8);
      expect(animals.filter(e => e.kind === 'boar').length, `boar seed ${seed}`).toBe(4);
      expectOnLand(state, seed);
    }
  });

  it('deals the same clean fauna in regicide', () => {
    for (const seed of [1, 2, 325]) {
      expectOnLand(createGame(seed, FALLBACK_RULES, undefined, 'windsor', 'regicide'), seed);
    }
  });

  it('keeps every survey board\'s fauna on ground its row admits', () => {
    // The land check lives in the object pass all three baked boards share;
    // senlac and painted-proof survey no water at all, so their deal must be
    // untouched by it.
    for (const map of ['senlac', 'painted-proof'] as const) {
      for (const seed of [1, 2, 3]) {
        expectOnLand(createGame(seed, FALLBACK_RULES, undefined, map), seed);
      }
    }
  });
});

describe('the ridge at senlac', () => {
  // C2: real ground. The descriptor was built offline from the Environment
  // Agency's 1m LIDAR and Vegetation Object Model over the registered
  // battlefield at Battle, East Sussex; these tests pin the board to it.
  const descriptor = JSON.parse(readFileSync('src/sim/maps/senlac.json', 'utf8')) as {
    width: number; height: number; terrain: number[]; elevation: number[];
    attribution: string;
    source: { clearedStarts: { tiles: [number, number][]; radius: number } };
  };

  it('puts the real woods and hedgerows on the board', () => {
    const state = createGame(7, FALLBACK_RULES, undefined, 'senlac');
    expect(state.terrain).toEqual(descriptor.terrain);
    const treeTiles = new Set(state.entities
      .filter(e => e.kind === 'resource' && e.resourceKind === 'wood')
      .map(e => Math.floor(e.position.y) * state.width + Math.floor(e.position.x)));
    const painted = descriptor.terrain.filter(t => t === 10).length;
    expect(treeTiles.size).toBeGreaterThan(painted - 5);
  });

  it('keeps both start areas open ground, and says so', () => {
    const { tiles, radius } = descriptor.source.clearedStarts;
    expect(radius).toBeGreaterThan(0);
    const state = createGame(7, FALLBACK_RULES, undefined, 'senlac');
    for (const e of state.entities) {
      if (e.kind !== 'resource' || e.resourceKind !== 'wood') continue;
      for (const [sx, sy] of tiles) {
        const d = Math.hypot(e.position.x - sx, e.position.y - sy);
        expect(d, `a tree ${d.toFixed(1)} tiles from the start at ${sx},${sy}`)
          .toBeGreaterThan(radius - 1);
      }
    }
  });

  it('carries the relief and the licence it owes', () => {
    // The descriptor carries the real ridge consumed by the elevated renderer.
    expect(descriptor.elevation.length).toBe(descriptor.width * descriptor.height);
    expect(Math.max(...descriptor.elevation)).toBeGreaterThan(5);
    expect(descriptor.attribution).toContain('Environment Agency');
    expect(descriptor.attribution).toContain('Open Government Licence');
  });

  it('gives the same checksum for the same seed', () => {
    const play = () => {
      const state = createGame(17, FALLBACK_RULES, undefined, 'senlac');
      for (let i = 0; i < 200; i++) stepGame(state);
      return checksumState(state);
    };
    expect(play()).toBe(play());
  });
});

describe('5-player 200x200 Black Forest v5 co-op & multi-seat water fish (#432)', () => {
  const seatsFor = (teams: number[]): ArmySeatSetup[] =>
    teams.map((team, idx) => ({ id: (idx + 1) as PlayerId, team, civ: FALLBACK_RULES.civilization.key }));

  const cardinalReachable = (
    grid: ReturnType<typeof buildNavGrid>, sx: number, sy: number, gx: number, gy: number,
  ): boolean => {
    const seen = new Uint8Array(grid.width * grid.height);
    const start = sy * grid.width + sx;
    if (grid.blocked[start]) return false;
    const queue = [start];
    seen[start] = 1;
    for (let i = 0; i < queue.length; i++) {
      const t = queue[i], x = t % grid.width, y = Math.floor(t / grid.width);
      if (Math.abs(x - gx) <= 2 && Math.abs(y - gy) <= 2) return true;
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= grid.width || ny >= grid.height) continue;
        const next = ny * grid.width + nx;
        if (!seen[next] && !grid.blocked[next]) { seen[next] = 1; queue.push(next); }
      }
    }
    return false;
  };

  it('deals 200x200 Black Forest v5 with 2 team flank chokes, flat elevation-0 ponds, and gatherable home-bank shore fish', () => {
    const seats2v3 = seatsFor([1, 1, 2, 2, 2]);
    const seats3v2 = seatsFor([1, 1, 1, 2, 2]);

    // Wet preset seeds (523 for 2v3, 524 for 3v2) deal 5/5 flat clearing ponds + 10 home-bank shore-fish.
    for (const [label, seats, seed] of [
      ['2v3', seats2v3, 523],
      ['3v2', seats3v2, 524],
    ] as const) {
      const state = createArmyGame(seed, FALLBACK_RULES, seats, { map: 'black-forest' });
      expect([state.width, state.height], label).toEqual([200, 200]);
      expect(state.mapgenVersion, label).toBe(5);

      const waterBySeat = [0, 0, 0, 0, 0];
      for (let y = 0; y < state.height; y++) {
        for (let x = 0; x < state.width; x++) {
          const i = y * state.width + x;
          if (!isOpenWater(state.terrain[i])) continue;
          const lid = state.landIds![i];
          if (lid >= 1 && lid <= 5) waterBySeat[lid - 1]++;
          // Flat elevation-0 water vertices and 1-tile beach skirt.
          expect(state.elevation[i], `${label} water elev (${x},${y})`).toBe(0);
          for (const [cx, cy] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
            expect(interpolatedElevationAt(state, x + cx, y + cy), `${label} corner`).toBe(0);
          }
          for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
            const nx = x + dx, ny = y + dy;
            if (nx >= 0 && ny >= 0 && nx < state.width && ny < state.height) {
              expect(state.elevation[ny * state.width + nx], `${label} skirt (${nx},${ny})`).toBe(0);
            }
          }
        }
      }
      const shoreFish = state.entities.filter(e => e.node === 'shore-fish');
      expect(shoreFish.length, `${label} shore-fish total`).toBe(10);
      for (let seatIdx = 0; seatIdx < 5; seatIdx++) {
        expect(waterBySeat[seatIdx], `${label} seat ${seatIdx + 1} pond tiles`).toBeGreaterThanOrEqual(48);
        const seatFish = shoreFish.filter(f =>
          state.landIds![Math.floor(f.position.y) * state.width + Math.floor(f.position.x)] === seatIdx + 1);
        expect(seatFish.length, `${label} seat ${seatIdx + 1} fish`).toBe(2);
        // Every shore-fish sits on open water adjacent to a cardinal dry bank.
        for (const f of seatFish) {
          const fx = Math.floor(f.position.x), fy = Math.floor(f.position.y);
          expect(isOpenWater(state.terrain[fy * state.width + fx])).toBe(true);
          const hasCardinalDry = [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dy]) =>
            !isOpenWater(state.terrain[(fy + dy) * state.width + (fx + dx)]));
          expect(hasCardinalDry, `${label} cardinal dry bank`).toBe(true);
        }
      }

      // Two distinct opposing-flank team chokes: walling a 13x13 cross-section
      // across the primary forest corridor still leaves Team 1 <-> Team 2 connected!
      const tc1 = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
      const tcEnemy = state.entities.find(e => e.owner === 5 && e.kind === 'town-center')!;
      const grid = buildNavGrid(state);
      const from = { x: Math.floor(tc1.position.x) + 2.5, y: Math.floor(tc1.position.y) + 0.5 };
      const to = { x: Math.floor(tcEnemy.position.x) + 2.5, y: Math.floor(tcEnemy.position.y) + 0.5 };
      const primaryPath = findPath(grid, from, to)!;
      expect(primaryPath.length, `${label} primary path`).toBeGreaterThan(0);
      const forestPts = primaryPath.filter(pt =>
        state.landIds![Math.floor(pt.y) * state.width + Math.floor(pt.x)] === 0);
      expect(forestPts.length, `${label} forest corridor`).toBeGreaterThan(0);
      const cut = forestPts[Math.floor(forestPts.length / 2)];
      const blockedCopy = grid.blocked.slice();
      for (let dy = -6; dy <= 6; dy++) for (let dx = -6; dx <= 6; dx++) {
        const nx = Math.floor(cut.x) + dx, ny = Math.floor(cut.y) + dy;
        if (nx >= 0 && ny >= 0 && nx < state.width && ny < state.height) blockedCopy[ny * state.width + nx] = 1;
      }
      expect(
        cardinalReachable({ ...grid, blocked: blockedCopy }, Math.floor(from.x), Math.floor(from.y),
          Math.floor(tcEnemy.position.x), Math.floor(tcEnemy.position.y)),
        `${label} second opposing flank choke keeps teams connected`,
      ).toBe(true);
    }

    // All 5 seats on a wet 2v3 board can walk to and bank food from their home-bank pond fish.
    const live = createArmyGame(523, FALLBACK_RULES, seats2v3, { map: 'black-forest' });
    const startFood = ([1, 2, 3, 4, 5] as PlayerId[]).map(p => playerFor(live, p).food);
    for (const seat of [1, 2, 3, 4, 5] as PlayerId[]) {
      const villager = live.entities.find(e => e.owner === seat && e.kind === 'villager')!;
      const fish = live.entities.find(e =>
        e.node === 'shore-fish' && live.landIds![Math.floor(e.position.y) * live.width + Math.floor(e.position.x)] === seat)!;
      expect(applyCommand(live, {
        kind: 'order', player: seat, entityIds: [villager.id], target: fish.position, targetId: fish.id,
      }).ok).toBe(true);
    }
    for (let tick = 0; tick < 2000; tick++) stepGame(live);
    for (const [idx, seat] of ([1, 2, 3, 4, 5] as PlayerId[]).entries()) {
      expect(playerFor(live, seat).food, `seat ${seat} banked pond fish`).toBeGreaterThan(startFood[idx]);
    }
  }, 60_000);

  it('spawns deterministic Thames shore and deep fish on multi-seat Windsor boards without touching 2-player Windsor (#432)', () => {
    const seats = seatsFor([1, 1, 2, 2, 2]);
    const a = createArmyGame(1217, FALLBACK_RULES, seats, { map: 'windsor' });
    const b = createArmyGame(1217, FALLBACK_RULES, seats, { map: 'windsor' });
    expect(checksumState(a)).toBe(checksumState(b));

    const shoreFish = a.entities.filter(e => e.node === 'shore-fish');
    const salmon = a.entities.filter(e => e.node === 'fish-salmon');
    const deepFish = a.entities.filter(e => e.node === 'fish');
    expect(shoreFish.length).toBeGreaterThanOrEqual(20);
    expect(salmon.length + deepFish.length).toBeGreaterThanOrEqual(20);

    for (const f of [...shoreFish, ...salmon, ...deepFish]) {
      const fx = Math.floor(f.position.x), fy = Math.floor(f.position.y);
      expect(isOpenWater(a.terrain[fy * a.width + fx]), `${f.node} on water`).toBe(true);
    }
    for (const f of shoreFish) {
      const fx = Math.floor(f.position.x), fy = Math.floor(f.position.y);
      const hasCardinalDry = [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dy]) =>
        !isOpenWater(a.terrain[(fy + dy) * a.width + (fx + dx)]));
      expect(hasCardinalDry, `shore-fish at ${fx},${fy} cardinal dry bank`).toBe(true);
    }

    // Two-player Windsor keeps its frozen zero-fish layout untouched.
    const twoPlayer = createGame(42, FALLBACK_RULES, undefined, 'windsor');
    expect(twoPlayer.entities.some(e => e.node === 'shore-fish' || e.node === 'fish' || e.node === 'fish-salmon')).toBe(false);
  });

  it('connects Windsor Thames river crossings via walkable & ship-navigable TERRAIN_SHALLOWS (#435)', () => {
    const seats = seatsFor([1, 1, 2, 2, 2]);
    const state = createArmyGame(1217, FALLBACK_RULES, seats, { map: 'windsor' });
    const { width, height, terrain } = state;

    // Verify passability rules on TERRAIN_SHALLOWS (4) in both fallback and imported rules.
    const ruleSets = [FALLBACK_RULES];
    if (existsSync('public/imported/aoe2/manifest.json')) {
      ruleSets.push(rulesFromManifest(JSON.parse(readFileSync('public/imported/aoe2/manifest.json', 'utf8'))));
    }
    for (const rules of ruleSets) {
      // Ships (trade-cog/galley row 30, fishing-ship 13, transport 15) sail over shallows, stay off beach.
      for (const shipRow of [3, 13, 15, 30]) {
        expect(groundAllows(rules, shipRow, TERRAIN_SHALLOWS), `ship row ${shipRow} shallows`).toBe(true);
        expect(groundAllows(rules, shipRow, TERRAIN_BEACH), `ship row ${shipRow} beach`).toBe(false);
      }
      // Land units (villager 7, cavalry 28) walk across shallows.
      for (const landRow of [7, 20, 28]) {
        expect(groundAllows(rules, landRow, TERRAIN_SHALLOWS), `land row ${landRow} shallows`).toBe(true);
      }
      // Normal land buildings (4), walls (10), and fish (19) are forbidden on shallows; docks (6) allowed.
      expect(terrainAllows(rules, 4, TERRAIN_SHALLOWS)).toBe(false);
      expect(terrainAllows(rules, 10, TERRAIN_SHALLOWS)).toBe(false);
      expect(terrainAllows(rules, 19, TERRAIN_SHALLOWS)).toBe(false);
      expect(terrainAllows(rules, 6, TERRAIN_SHALLOWS)).toBe(true);
    }

    const shallowsCount = terrain.filter(isShallows).length;
    expect(shallowsCount).toBeGreaterThanOrEqual(100);
    expect(shallowsCount).toBeLessThan(600);

    // 4-connected BFS over Trade Cog passability (`groundAllows(rules, 30, tile)`):
    // all fragmented Thames river stretches unite into one navigable waterway >= 4,500 tiles.
    const navShip = (id: number) => groundAllows(state.rules, 30, id);
    const seen = new Int32Array(width * height);
    const queue = new Int32Array(width * height);
    let bestSize = 0;
    let bestBbox: [number, number, number, number] = [width, height, -1, -1];
    let bestCid = 0;
    let cid = 0;
    for (let i = 0; i < terrain.length; i++) {
      if (seen[i] || !navShip(terrain[i])) continue;
      cid++;
      let h = 0, t = 0;
      queue[t++] = i;
      seen[i] = cid;
      let minX = width, minY = height, maxX = -1, maxY = -1;
      while (h < t) {
        const cur = queue[h++];
        const cx = cur % width, cy = (cur - cx) / width;
        if (cx < minX) minX = cx;
        if (cx > maxX) maxX = cx;
        if (cy < minY) minY = cy;
        if (cy > maxY) maxY = cy;
        if (cx > 0 && !seen[cur - 1] && navShip(terrain[cur - 1])) { seen[cur - 1] = cid; queue[t++] = cur - 1; }
        if (cx + 1 < width && !seen[cur + 1] && navShip(terrain[cur + 1])) { seen[cur + 1] = cid; queue[t++] = cur + 1; }
        if (cy > 0 && !seen[cur - width] && navShip(terrain[cur - width])) { seen[cur - width] = cid; queue[t++] = cur - width; }
        if (cy + 1 < height && !seen[cur + width] && navShip(terrain[cur + width])) { seen[cur + width] = cid; queue[t++] = cur + width; }
      }
      if (t > bestSize) {
        bestSize = t;
        bestBbox = [minX, minY, maxX, maxY];
        bestCid = cid;
      }
    }
    expect(bestSize).toBeGreaterThanOrEqual(4500);
    // Main Thames spans west-of-Eton (x<=50) through Castle/Victoria Bridge (204,108) to Datchet (x>=305).
    expect(bestBbox[0]).toBeLessThanOrEqual(50);
    expect(bestBbox[1]).toBeLessThanOrEqual(10);
    expect(bestBbox[2]).toBeGreaterThanOrEqual(305);
    expect(bestBbox[3]).toBeGreaterThanOrEqual(185);

    // Real Trade Cog pathfinding (`buildNavGrid(state, 30)`) across the Victoria Bridge crossing (204,108):
    // connect the closest main-Thames water tile to Seat 1 (west) with the closest to Seat 3 (northeast).
    const tc1 = state.entities.find(e => e.kind === 'town-center' && e.owner === 1)!;
    const tc3 = state.entities.find(e => e.kind === 'town-center' && e.owner === 3)!;
    const nearestMainThames = (origin: { x: number; y: number }) => {
      let best = { x: 0, y: 0, d: Infinity };
      for (let i = 0; i < terrain.length; i++) {
        if (seen[i] !== bestCid || !isOpenWater(terrain[i])) continue;
        const x = i % width, y = (i - x) / width;
        const d = Math.hypot(x + 0.5 - origin.x, y + 0.5 - origin.y);
        if (d < best.d) best = { x: x + 0.5, y: y + 0.5, d };
      }
      return best;
    };
    const westDockWater = nearestMainThames(tc1.position);
    const eastDockWater = nearestMainThames(tc3.position);
    expect(westDockWater.x).toBeLessThan(190);
    expect(eastDockWater.x).toBeGreaterThan(220);
    const shipGrid = buildNavGrid(state, undefined, 1, 30);
    const shipPath = findPath(shipGrid, westDockWater, eastDockWater);
    expect(shipPath && shipPath.length > 50, 'Trade Cog sails across Thames shallows bridges').toBe(true);
    const shipEnd = shipPath![shipPath!.length - 1];
    expect(Math.hypot(shipEnd.x - eastDockWater.x, shipEnd.y - eastDockWater.y)).toBeLessThanOrEqual(2);
    // Every waypoint on the ship route sits on ship-passable water/shallows,
    // and the route genuinely crosses TERRAIN_SHALLOWS bridge tiles.
    for (const pt of shipPath!) {
      expect(navShip(terrain[Math.floor(pt.y) * width + Math.floor(pt.x)])).toBe(true);
    }
    expect(shipPath!.some(pt => terrain[Math.floor(pt.y) * width + Math.floor(pt.x)] === TERRAIN_SHALLOWS)).toBe(true);

    // Land units (`buildNavGrid(..., 7)`) also walk cleanly across those same shallows fords.
    const landGrid = buildNavGrid(state, undefined, 1, 7);
    const bridgePt = shipPath!.find(pt => terrain[Math.floor(pt.y) * width + Math.floor(pt.x)] === TERRAIN_SHALLOWS)!;
    const bridgeTile = Math.floor(bridgePt.y) * width + Math.floor(bridgePt.x);
    expect(landGrid.blocked[bridgeTile]).toBe(0);
    expect(shipGrid.blocked[bridgeTile]).toBe(0);

    // 2-player frozen Windsor keeps zero shallows tiles.
    const twoPlayer = createGame(42, FALLBACK_RULES, undefined, 'windsor');
    expect(twoPlayer.terrain.some(isShallows)).toBe(false);
  });

  it('clumps multi-seat Windsor forests into dense Lumber-Camp groves with fair per-seat woodlines (#435)', () => {
    const seats = seatsFor([1, 1, 2, 2, 2]);
    const state = createArmyGame(1217, FALLBACK_RULES, seats, { map: 'windsor' });
    const { width, height, terrain } = state;
    const trees = state.entities.filter(e => e.kind === 'resource' && e.resourceKind === 'wood');
    expect(trees.length).toBeGreaterThanOrEqual(4500);
    expect(trees.length).toBeLessThanOrEqual(6500);

    const hasTree = new Uint8Array(width * height);
    for (const tree of trees) {
      const tx = Math.floor(tree.position.x), ty = Math.floor(tree.position.y);
      const tile = ty * width + tx;
      hasTree[tile] = 1;
      expect(isOpenWater(terrain[tile]), `tree on water (${tx},${ty})`).toBe(false);
      expect(terrain[tile] === TERRAIN_BEACH || terrain[tile] === TERRAIN_SHALLOWS,
        `tree on shore/shallows (${tx},${ty})`).toBe(false);
    }

    // Measure cardinal/8-way neighbor density and contiguous clump sizes.
    let n4Total = 0;
    let n8Total = 0;
    let isolated = 0;
    for (const tree of trees) {
      const tx = Math.floor(tree.position.x), ty = Math.floor(tree.position.y);
      let c4 = 0, c8 = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        if (!dx && !dy) continue;
        const nx = tx + dx, ny = ty + dy;
        if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
        if (!hasTree[ny * width + nx]) continue;
        c8++;
        if (dx === 0 || dy === 0) c4++;
      }
      n4Total += c4;
      n8Total += c8;
      if (c8 === 0) isolated++;
    }
    expect(n4Total / trees.length).toBeGreaterThanOrEqual(2.4);
    expect(n8Total / trees.length).toBeGreaterThanOrEqual(4.5);
    expect(isolated).toBe(0);

    // >= 75% of trees belong to contiguous groves of >= 15 trees.
    const seen = new Uint8Array(width * height);
    const queue = new Int32Array(width * height);
    let inLargeClumps = 0;
    for (let i = 0; i < hasTree.length; i++) {
      if (!hasTree[i] || seen[i]) continue;
      let h = 0, t = 0;
      queue[t++] = i;
      seen[i] = 1;
      while (h < t) {
        const cur = queue[h++];
        const cx = cur % width, cy = (cur - cx) / width;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          if (!dx && !dy) continue;
          const nx = cx + dx, ny = cy + dy;
          if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
          const next = ny * width + nx;
          if (hasTree[next] && !seen[next]) { seen[next] = 1; queue[t++] = next; }
        }
      }
      if (t >= 15) inLargeClumps += t;
    }
    expect(inLargeClumps / trees.length).toBeGreaterThanOrEqual(0.75);

    // Every seat has a fair Lumber-Camp woodline near its Town Center.
    for (const seat of seats) {
      const tc = state.entities.find(e => e.kind === 'town-center' && e.owner === seat.id)!;
      const nearby = trees.filter(t => Math.hypot(t.position.x - tc.position.x, t.position.y - tc.position.y) <= 30).length;
      expect(nearby, `seat ${seat.id} nearby clumped woodline`).toBeGreaterThanOrEqual(45);
    }
  });
});
