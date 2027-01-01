/**
 * A deterministic RMS adapter. The owned TC Random Map Scripting Guide is
 * primary for command/default contracts; patch-matched scripts supply values.
 * genie-rms corroborates the reimplemented algorithms, not exact DE parity
 * (docs/map-generation-design.md and docs/genie-rms-provenance.md):
 *
 * 1. Cost-ordered round-robin growth. Supported woods, lands and hills are
 *    grown one tile at a time from seeded clumps, popping
 *    the cheapest frontier tile, where
 *    `cost = 250 - clumping * neighbours + random(100)`; high clumping fills
 *    concavities into round blobs, low leaves tendrils. `cleanMask` then
 *    closes single-tile pinholes and diagonal squeezes using the reconstructed
 *    cleaning passes.
 *
 * 2. A randomised candidate scan for objects. Distance bands are *boxes*, not
 *    rings: every tile of the band is a candidate in randomised order, so
 *    resources reach the band's corners, which a polar scatter never did.
 *
 * Everything here is deterministic over the state's own RNG stream and works
 * in whole tiles; game.ts owns turning placements into entities.
 */
import type { NodeKind } from './data';
import paintedProof from './maps/painted-proof.json';
import senlac from './maps/senlac.json';
import windsor from './maps/windsor.json';
import relicReference from './refdata/relic-placement.json';
import legacyBlackForestReference from './refdata/black-forest-48987.json';
import fishReference from './refdata/islands-fish.json';
import { FALLBACK_RULES, OPEN_WATER_TERRAINS } from './data';
import type { NavGrid } from './nav';
import { random01, seedFrom } from './random';
import type { AnimalKind, BuildingKind, Point, UnitKind } from './types';

/** DAT terrain ids the grid speaks. Grass is Arabia's base; forest carries
 * the wood. The grid is authoritative data ahead of the renderer knowing how
 * to draw more than one ground (docs/overnight.md, terrain blend edges). */
export const TERRAIN_GRASS = 0;
export const TERRAIN_FOREST = 10;
/** `Water, Shallow`: the `POND_TERRAIN` every one of Arabia's biomes names,
 * and the water DE's Islands deals its sea in (`VODA`) before the masking
 * chain sets the open sea in `MED_WATER`. */
export const TERRAIN_WATER = 1;
/** `Water, Medium`: the open sea beyond the coastal rim (`MED_WATER`). */
export const TERRAIN_WATER_MEDIUM = 23;
/** `Beach`: what the engine paints on land that touches water. */
export const TERRAIN_BEACH = 2;
/** `Shallows`: walkable by land units and navigable by ships (`is_water = 8`). */
export const TERRAIN_SHALLOWS = 4;
/** Which terrains are water for the shore sweep: only open water makes a beach. */
const OPEN_WATER = OPEN_WATER_TERRAINS;
/** Whether a terrain is open water: the sea, not a walkable shallow. */
export function isOpenWater(terrain: number): boolean {
  return OPEN_WATER.has(terrain);
}

/**
 * The terrains one of Arabia's biomes dresses the board in.
 *
 * DE's Arabia rolls a biome per match — eleven of them at roughly nine percent
 * each — and each names its own ground, its own forest, two forest variations
 * and four "blend" terrains that are scattered over the ground in clumps. That
 * scattering is what stops the board reading as one flat sheet of green, and
 * it is the thing a terrain-blend pass has to have before it has anything to
 * blend. Ids are the DAT's own terrain slots, read out of `Arabia.rms`'s
 * `MAP_CONSTANTS` block.
 */
export interface BiomeSpec {
  /** The script's own name for it, kept so a board can say what it dealt. */
  name: string;
  base: number;
  blendA: number;
  blendB: number;
  blendC: number;
  blendD: number;
  forest: number;
  forestEdge: number;
  forestVariationA: number;
  forestVariationB: number;
  forestBlend: number;
  /** The leaf litter a lone tree stands on, and the patch inside that. */
  stragglerForest: number;
  stragglerForestVariation: number;
  /**
   * The script's `AESTHETIC_FLAT`, `_GROUPED` and `_SCATTER` for the biome,
   * as imported entity keys: picture the view strews over the board
   * (`src/view/scatter.ts`), never simulation entities.
   */
  aesthetics?: { flat: string; grouped: string; scatter: string };
}

type BiomeTerrain = Exclude<keyof BiomeSpec, 'name' | 'aesthetics'>;

/**
 * Arabia's `<TERRAIN_GENERATION>` passes, in the script's own order, with its
 * own percentages and clump counts. Each paints one terrain over tiles that
 * are currently another, so the order matters: a later pass can sit on what an
 * earlier one laid.
 *
 * `set_scale_by_groups` and `terrain_mask` are DE extensions this does not
 * model; `land_percent` is read as a percentage of the board, which is what
 * makes the numbers land at the script's own coverage.
 */
const BIOME_PASSES: {
  paint: BiomeTerrain; over: BiomeTerrain; percent?: number; tiles?: number; clumps: number; clumping?: number;
}[] = [
  // The leaf-litter patches: `STRAGGLER_FOREST` at 64 tiles in 3 clumps
  // (`clumping_factor rnd(20,40)`), its variation sprinkled inside at 24 in
  // 24, and the base punched back into it at 32 in 16 -- ground the lone
  // trees may or may not stand on; the script ties the two together no more
  // than that.
  { paint: 'stragglerForest', over: 'base', tiles: 64, clumps: 3, clumping: 30 },
  { paint: 'stragglerForestVariation', over: 'stragglerForest', tiles: 24, clumps: 24 },
  { paint: 'forestVariationA', over: 'forest', percent: 2, clumps: 128 },
  { paint: 'forestVariationB', over: 'forest', percent: 1, clumps: 128 },
  { paint: 'blendA', over: 'base', percent: 8, clumps: 4, clumping: 80 },
  { paint: 'blendA', over: 'base', percent: 4, clumps: 6 },
  { paint: 'blendB', over: 'base', percent: 16, clumps: 24 },
  { paint: 'blendA', over: 'forest', percent: 4, clumps: 24 },
  { paint: 'blendC', over: 'base', percent: 4, clumps: 24 },
  { paint: 'blendD', over: 'base', percent: 6, clumps: 24 },
  { paint: 'forestBlend', over: 'forest', percent: 4, clumps: 24 },
  { paint: 'base', over: 'stragglerForest', tiles: 32, clumps: 16 },
];

/**
 * Frozen four-biome adapter for recordings through v4 and Islands (#274).
 * Keep its order, fixed blend choices and RNG consumption unchanged.
 */
export const ARABIA_BIOMES_LEGACY: BiomeSpec[] = [
  {
    name: 'PALAEARCTIC_MIDDLE_EAST_DESERT',
    stragglerForest: 48, stragglerForestVariation: 110,
    aesthetics: { flat: 'plant-dead', grouped: 'cactus', scatter: 'animal-skeleton' },
    base: 14, blendA: 11, blendB: 6, blendC: 14, blendD: 14,
    forest: 13, forestEdge: 13, forestVariationA: 110, forestVariationB: 13, forestBlend: 3,
  },
  {
    name: 'PALAEARCTIC_EUROPE_TEMPERATE',
    stragglerForest: 19, stragglerForestVariation: 71,
    aesthetics: { flat: 'plant-flower', grouped: 'stump', scatter: 'plant-flower' },
    base: 12, blendA: 5, blendB: 9, blendC: 12, blendD: 12,
    forest: 10, forestEdge: 89, forestVariationA: 19, forestVariationB: 104, forestBlend: 12,
  },
  {
    name: 'NEARCTIC_TEMPERATE',
    stragglerForest: 89, stragglerForestVariation: 110,
    aesthetics: { flat: 'plant-bush', grouped: 'plant-flower', scatter: 'plant-shrub' },
    base: 3, blendA: 0, blendB: 9, blendC: 12, blendD: 3,
    forest: 19, forestEdge: 89, forestVariationA: 10, forestVariationB: 19, forestBlend: 0,
  },
  {
    name: 'PALAEARCTIC_EUROPE_MEDITERRANEAN',
    stragglerForest: 19, stragglerForestVariation: 71,
    aesthetics: { flat: 'plant-flower', grouped: 'stump', scatter: 'plant-flower' },
    base: 9, blendA: 100, blendB: 117, blendC: 121, blendD: 3,
    forest: 88, forestEdge: 89, forestVariationA: 19, forestVariationB: 104, forestBlend: 0,
  },
];

/**
 * Arabia.rms MAP_CONSTANTS (320–750) and normal THEME_SELECTION (35–50).
 * The two alternate blends each have a 50% chance. Seasons/snow remain #118.
 */
export const ARABIA_BIOMES: (BiomeSpec & {
  percentChance: number;
  alternate?: Partial<Pick<BiomeSpec, 'blendA' | 'blendB' | 'blendC'>>;
})[] = [
  {
    name: 'AFROTROPICAL_TROPICAL',
    percentChance: 9,
    alternate: { blendB: 3, blendC: 11 },
    aesthetics: { flat: 'plant-dead', grouped: 'cactus', scatter: 'animal-skeleton' },
    stragglerForest: 13, stragglerForestVariation: 110,
    base: 6, blendA: 6, blendB: 46, blendC: 14, blendD: 41,
    forest: 48, forestEdge: 89, forestVariationA: 48, forestVariationB: 110, forestBlend: 3,
  },
  {
    name: 'AUSTRALASIAN_TEMPERATE',
    percentChance: 9,
    aesthetics: { flat: 'plant-shrub', grouped: 'plant-flower', scatter: 'plant-bush' },
    stragglerForest: 89, stragglerForestVariation: 20,
    base: 100, blendA: 76, blendB: 3, blendC: 5, blendD: 102,
    forest: 110, forestEdge: 89, forestVariationA: 10, forestVariationB: 10, forestBlend: 100,
  },
  {
    name: 'INDOMALAYAN_TROPICAL',
    percentChance: 9,
    aesthetics: { flat: 'plant-shrub', grouped: 'grave', scatter: 'flower-bed' },
    stragglerForest: 18, stragglerForestVariation: 113,
    base: 100, blendA: 60, blendB: 0, blendC: 9, blendD: 83,
    forest: 113, forestEdge: 89, forestVariationA: 18, forestVariationB: 113, forestBlend: 9,
  },
  {
    name: 'NEARCTIC_TEMPERATE',
    percentChance: 9,
    aesthetics: { flat: 'plant-bush', grouped: 'plant-flower', scatter: 'plant-shrub' },
    stragglerForest: 89, stragglerForestVariation: 110,
    base: 3, blendA: 0, blendB: 9, blendC: 12, blendD: 3,
    forest: 19, forestEdge: 89, forestVariationA: 10, forestVariationB: 19, forestBlend: 0,
  },
  {
    name: 'NEOTROPICAL_TEMPERATE',
    percentChance: 9,
    aesthetics: { flat: 'plant-weeds', grouped: 'plant-flower', scatter: 'plant-shrub' },
    stragglerForest: 17, stragglerForestVariation: 89,
    base: 0, blendA: 60, blendB: 100, blendC: 122, blendD: 5,
    forest: 128, forestEdge: 89, forestVariationA: 128, forestVariationB: 89, forestBlend: 3,
  },
  {
    name: 'NEOTROPICAL_TROPICAL',
    percentChance: 9,
    aesthetics: { flat: 'plant-weeds', grouped: 'plant-flower', scatter: 'plant-shrub' },
    stragglerForest: 56, stragglerForestVariation: 56,
    base: 60, blendA: 77, blendB: 100, blendC: 9, blendD: 5,
    forest: 17, forestEdge: 89, forestVariationA: 56, forestVariationB: 17, forestBlend: 76,
  },
  {
    name: 'PALAEARCTIC_ASIA_TEMPERATE',
    percentChance: 10,
    aesthetics: { flat: 'plant-shrub', grouped: 'plant-flower', scatter: 'plant-bush' },
    stragglerForest: 18, stragglerForestVariation: 113,
    base: 100, blendA: 76, blendB: 3, blendC: 100, blendD: 76,
    forest: 104, forestEdge: 89, forestVariationA: 18, forestVariationB: 10, forestBlend: 100,
  },
  {
    name: 'PALAEARCTIC_EUROPE_MEDITERRANEAN',
    percentChance: 9,
    aesthetics: { flat: 'plant-flower', grouped: 'stump', scatter: 'plant-flower' },
    stragglerForest: 19, stragglerForestVariation: 71,
    base: 9, blendA: 100, blendB: 117, blendC: 121, blendD: 3,
    forest: 88, forestEdge: 89, forestVariationA: 19, forestVariationB: 104, forestBlend: 0,
  },
  {
    name: 'PALAEARCTIC_EUROPE_TAIGA',
    percentChance: 9,
    aesthetics: { flat: 'plant-flower', grouped: 'stump', scatter: 'plant-flower' },
    stragglerForest: 19, stragglerForestVariation: 21,
    base: 100, blendA: 12, blendB: 76, blendC: 5, blendD: 0,
    forest: 106, forestEdge: 89, forestVariationA: 105, forestVariationB: 104, forestBlend: 12,
  },
  {
    name: 'PALAEARCTIC_EUROPE_TEMPERATE',
    percentChance: 9,
    aesthetics: { flat: 'plant-flower', grouped: 'stump', scatter: 'plant-flower' },
    stragglerForest: 19, stragglerForestVariation: 71,
    base: 12, blendA: 5, blendB: 9, blendC: 12, blendD: 12,
    forest: 10, forestEdge: 89, forestVariationA: 19, forestVariationB: 104, forestBlend: 12,
  },
  {
    name: 'PALAEARCTIC_MIDDLE_EAST_DESERT',
    percentChance: 9,
    alternate: { blendA: 6, blendB: 46 },
    aesthetics: { flat: 'plant-dead', grouped: 'cactus', scatter: 'animal-skeleton' },
    stragglerForest: 48, stragglerForestVariation: 110,
    base: 14, blendA: 11, blendB: 6, blendC: 14, blendD: 14,
    forest: 13, forestEdge: 13, forestVariationA: 110, forestVariationB: 13, forestBlend: 3,
  },
];

/** Consumes only the independent dressing stream, never the object RNG. */
export function selectArabiaBiome(dressing: { seed: number }): BiomeSpec {
  let roll = random01(dressing) * 100;
  const biome = ARABIA_BIOMES.find(b => (roll -= b.percentChance) < 0)!;
  return biome.alternate && random01(dressing) >= 0.5 ? { ...biome, ...biome.alternate } : biome;
}

export interface ObjectGroupSpec {
  kind: NodeKind | AnimalKind;
  /** Members per group (`number_of_objects`). */
  count: number;
  /** How many groups of this line (`number_of_groups`). */
  groups?: number;
  /** The band: per-axis square by default, or Euclidean radius when `circular` is set. */
  near: number;
  far: number;
  /** `set_tight_grouping` flood-fills a contiguous lump; `loose` scans a
   * radius (`group_placement_radius`) for spots. */
  grouping: 'tight' | 'loose';
  spread?: number;
  /** `min_distance_group_placement`: candidates cleared around a placed group. */
  groupSpacing?: number;
  /** `set_circular_placement`: measure `near`/`far` and `groupSpacing` by Euclidean distance. */
  circular?: boolean;
  /** `find_closest`: visit candidates in ascending Euclidean distance from the player start, preserving shuffled ties. */
  findClosest?: boolean;
  /** `RESOURCE_SPACING_DEFAULT` (`actor_area_radius 12`): Euclidean clearance among primary deposits. */
  primarySpacing?: number;
  /** Secondary/tertiary mine spacer (`actor_area_radius 8`): Euclidean clearance from prior mineral/forage deposits. */
  depositSpacing?: number;
  /** Per-member floor: every staged object (not just the seed tile) stays at
   * least this far by Euclidean distance from every player start, so a flock
   * or mine cannot spill inward off its seed tile onto a Town Center. */
  memberNear?: number;
}

export interface ForestSpec {
  /** Tiles per wood, and how many woods. */
  tiles: number;
  groups: number;
  near: number;
  far: number;
  /** `min_distance_group_placement` between woods of this line. */
  groupSpacing: number;
  /** Euclidean distance envelope and optional seed ring (`[seedNear, seedFar]`) for v5. */
  circular?: boolean;
  seedNear?: number;
  seedFar?: number;
}

/**
 * Ponds in the woods, as the owned `Arabia.rms` deals them: one roll per
 * match over how many, then `WATER_SHALLOW` clumps grown over forest with
 * `spacing_to_other_terrain_types 1`, so a pond is ringed by trees and never
 * touches open ground. `number_of_tiles` and `number_of_clumps` are the
 * script's own, at its `set_scale_by_size` reference of a 100x100 board, and
 * are totals for the whole map; the generator grows half and mirrors.
 */
export interface PondSpec {
  /** `percent_chance` per level, in order; a level is tiles and clumps. */
  levels: { chance: number; tiles: number; clumps: number }[];
  /** Chebyshev wood margin around each pond tile before `beachify()` (`1` in v1, `2` in v5 so a 1-tile beach leaves a tree ring). */
  woodDepth?: number;
}

export interface NeutralSpec {
  /** The middle of the map: neutral wood at the owned Arabia's density
   * (~8% of the board in a dozen clumps, kept off the start areas by the
   * script's own probabilistic fade rather than a hard radius). Counts are
   * per half; every placement is mirrored. */
  forest: { tiles: number; clumps: number };
  /** Lone trees scattered over open ground, per half. */
  stragglers: number;
  /** `set_avoid_player_start_areas`: rejection chance is
   * `(radius - distance) * fade`, capped at 101, per start. */
  avoid: { radius: number; fade: number };
}

export interface MapDescriptor {
  /** What the board is before anything is carved. This one line decides the
   * genre: grass makes Arabia, forest makes Black Forest, water makes
   * Islands. */
  base: 'grass' | 'forest' | 'water';
  /** Carved out of a forest or water base for each player: the clearing, or
   * the island. `clearance` is `other_zone_avoidance_distance` -- how far
   * the land must stay from the mirrored land, which under exact mirroring
   * is a margin off the centreline; `border` is the script's
   * `left/right/top/bottom_border`, a percentage of the map the land keeps
   * from every edge. */
  land?: {
    percent: number; baseSize: number; clearance: number; clumping?: number; border?: number;
    /** `border_fuzziness`: how softly the land meets its limits, as the
     * width in tiles over which a tile's chance of being taken fades from
     * all to none. A hard limit cuts a coast dead straight. */
    fuzziness?: number;
  };
  /** Woods on an island keep this many tiles from the coast
   * (`spacing_to_other_terrain_types` on the script's wood passes). */
  woodShoreSpacing?: number;
  /**
   * DE's water masking chain (`F_WaterMasking.inc`, which every sea map
   * includes): the base water stays as a rim this many tiles out from any
   * other terrain, and the sea beyond is `Water, Medium`. The include
   * carves medium water two tiles off the land, pushes a third terrain
   * three tiles further in, then folds the ring between back into the base
   * -- a rim of five -- and its deep-water patches back into medium, so
   * two terrains are what it leaves.
   */
  waterMasking?: { rim: number };
  resourceIslets?: (typeof relicReference.islands.islets[number] & { clumping?: number })[];
  /**
   * DE's fish (`GeneratingObjects.inc`, `GNR_STANDARDFISH`, which Islands
   * defines): `MELKARYBA`, the shore fish (69), as many as fit along
   * the shore at a group spacing; and the big fish `FISH_A`/`FISH_B`
   * (456/458) at counts that scale with the map, keeping `zoneDistance`
   * tiles clear of other zones (`max_distance_to_other_zones`, owned guide).
   * Marker-less Islands retain the old, inverted near-land constraint.
   */
  fish?: {
    shore: { tiles?: number; spacing: number; passes?: number };
    deep: { kind: NodeKind; desertKind?: NodeKind; tiles: number; spacing: number; zoneDistance: number }[];
  };
  /** Multi-seat co-op fish spec for baked water boards (e.g. Windsor Thames)
   * without altering frozen two-player `generateMap` hashes (#432). */
  armyFish?: {
    shore: { tiles?: number; spacing: number; passes?: number };
    deep: { kind: NodeKind; desertKind?: NodeKind; tiles: number; spacing: number; zoneDistance: number }[];
  };
  /** The connection between the two clearings, cut through the wood. */
  road?: { width: number };
  playerForest?: ForestSpec;
  neutral?: NeutralSpec;
  ponds?: PondSpec;
  /** Black Forest places paired ponds in a clearing band, not in woods. */
  clearingPond?: { avoidance: number; distance: number; tiles: number };
  /** Owned RMS elevation passes. Heights are relative to the flat baseline;
   * counts are whole-board quotas at this generator's 100x100 reference size. */
  hills?: { ground: 'land' | 'forest' | 'clearing'; levels: {
    chance: number; rise: number; tiles: number; clumps: number;
  }[] }[];
  /**
   * A fixed terrain layer, produced offline (tools/paint_map.py) and
   * committed beside the rules: geography is data the generator reads, not
   * something it invents. When present it replaces the grown terrain -- and,
   * like DE's own Real World maps, it is deliberately *not* mirrored; only
   * the object pass is. The descriptor records the hash of what it was
   * painted from.
   */
  baked?: {
    width: number;
    height: number;
    terrain: number[];
    elevation?: number[];
    landmarks?: { kind: BuildingKind | UnitKind; x: number; y: number; sourcePoint?: number[] }[];
  };
  /** High-resolution survey boards keep the forest ground but thin individual
   * tree entities to this deterministic fraction for rendering/playability. */
  bakedTreeStride?: number;
  /**
   * Biomes this map type rolls between, one per match. Absent means the board
   * keeps the plain grass-and-forest pair, which is what a baked survey map
   * wants: its ground is the geography, not a dressing.
   */
  biomes?: BiomeSpec[];
  opening: ObjectGroupSpec[];
}

/**
 * The player opening, from the owned `land_resources.inc` (resources depot,
 * `gamedata_x2`). Grouping, spacing and bands are the include's own numbers;
 * FORAGE, GOLD and STONE are tight, the animals loose.
 */
export const ARABIA: MapDescriptor = {
  base: 'grass',
  biomes: ARABIA_BIOMES_LEGACY,
  // Arabia.rms 265-278, 897-925: non-extreme global elevation roll.
  // Flat editor level is 2 (owned help 30534); our flat baseline is zero.
  hills: [{ ground: 'land', levels: [
    { chance: 5, rise: 2, tiles: 1096, clumps: 64 },
    { chance: 65, rise: 3, tiles: 1728, clumps: 96 },
    { chance: 20, rise: 4, tiles: 2304, clumps: 134 },
    { chance: 10, rise: 5, tiles: 3072, clumps: 168 },
  ] }],
  // The spawn wood: two clumps sized as the 1999 include's smallest
  // PLAYER_FOREST (55 tiles x 2 clumps); spacing between them borrows the DE
  // script's forest spacing of 6, which the include does not state.
  playerForest: { tiles: 55, groups: 2, near: 14, far: 26, groupSpacing: 6 },
  // The owned Arabia's global forest is 6-10% of the board in 10-14 clumps,
  // avoiding start areas; with the two spawn woods that lands total tree
  // cover at the script's own ~8%. Stragglers are the classic thirty lone
  // trees at map scale, fifteen a half.
  neutral: { forest: { tiles: 460, clumps: 6 }, stragglers: 15, avoid: { radius: 18, fade: 10 } },
  // The script's global forest ponds: NONE 30, FEW 40 (16 tiles in 2 clumps),
  // NORMAL 25 (32 in 4), MANY 5 (48 in 6). Its per-player forest ponds are
  // compiled out by `GOODBYE_PONDS` and are not dealt here either.
  ponds: {
    levels: [
      { chance: 30, tiles: 0, clumps: 0 },
      { chance: 40, tiles: 16, clumps: 2 },
      { chance: 25, tiles: 32, clumps: 4 },
      { chance: 5, tiles: 48, clumps: 6 },
    ],
  },
  opening: [
    { kind: 'berries', count: 6, near: 10, far: 12, grouping: 'tight', groupSpacing: 6 },
    { kind: 'gold', count: 7, near: 12, far: 16, grouping: 'tight', groupSpacing: 7 },
    { kind: 'gold', count: 4, near: 18, far: 26, grouping: 'tight', groupSpacing: 7 },
    { kind: 'gold', count: 4, near: 25, far: 35, grouping: 'tight', groupSpacing: 7 },
    { kind: 'stone', count: 5, near: 14, far: 18, grouping: 'tight', groupSpacing: 7 },
    { kind: 'stone', count: 4, near: 20, far: 26, grouping: 'tight', groupSpacing: 7 },
    { kind: 'sheep', count: 4, near: 10, far: 12, grouping: 'loose', spread: 3 },
    { kind: 'sheep', count: 2, groups: 2, near: 14, far: 30, grouping: 'loose', spread: 3 },
    { kind: 'deer', count: 4, near: 14, far: 30, grouping: 'loose', spread: 3 },
    { kind: 'boar', count: 1, near: 16, far: 22, grouping: 'loose', spread: 1 },
    { kind: 'boar', count: 1, near: 16, far: 22, grouping: 'loose', spread: 1 },
  ],
};

/** #398/#399/#401 v5: DE-calibrated Arabia.rms (185872, v3.3) woodlines,
 * five spawn stragglers (`includes/stragglers.inc`), circular `find_closest`
 * starting resources (`includes/{starting_resources,herdable_starting,herdable,lureable,huntable}.inc`),
 * 2-tile pond wood depth so `beachify` leaves a tree ring, and level pond skirts.
 * Keep `ARABIA` above frozen for recordings through `mapgenVersion: 1`. */
export const ARABIA_V5: MapDescriptor = {
  ...ARABIA,
  playerForest: { tiles: 70, groups: 3, near: 12, far: 24, groupSpacing: 8, circular: true, seedNear: 14, seedFar: 20 },
  ponds: { ...ARABIA.ponds!, woodDepth: 2 },
  opening: [
    // memberNear: the seed-tile band alone let loose flocks spill their first
    // members onto the TC (5.7 tiles on 25/150 seeds) and tight mines lean in
    // to 7.9 (seeds 87/98). Hold every member off the TC: sheep >= 6.5,
    // primary gold >= 9.5, still inside the DE `min_distance` rings.
    { kind: 'berries', count: 6, near: 12, far: 18, grouping: 'tight', groupSpacing: 6, circular: true, findClosest: true, primarySpacing: 12 },
    { kind: 'gold', count: 7, near: 12, far: 20, grouping: 'tight', groupSpacing: 7, circular: true, findClosest: true, primarySpacing: 12, memberNear: 9.5 },
    { kind: 'stone', count: 5, near: 16, far: 24, grouping: 'tight', groupSpacing: 7, circular: true, findClosest: true, primarySpacing: 12 },
    { kind: 'gold', count: 4, near: 22, far: 32, grouping: 'tight', groupSpacing: 7, circular: true, findClosest: true, depositSpacing: 8 },
    { kind: 'stone', count: 4, near: 22, far: 32, grouping: 'tight', groupSpacing: 7, circular: true, findClosest: true, depositSpacing: 8 },
    { kind: 'gold', count: 4, near: 28, far: 38, grouping: 'tight', groupSpacing: 7, circular: true, findClosest: true, depositSpacing: 8 },
    { kind: 'sheep', count: 4, near: 8, far: 14, grouping: 'loose', spread: 2, circular: true, findClosest: true, memberNear: 6.5 },
    { kind: 'sheep', count: 2, groups: 2, near: 22, far: 34, grouping: 'loose', spread: 2, groupSpacing: 20, circular: true, findClosest: true },
    { kind: 'boar', count: 1, groups: 2, near: 18, far: 26, grouping: 'loose', spread: 1, groupSpacing: 16, circular: true, findClosest: true },
    { kind: 'deer', count: 4, near: 20, far: 24, grouping: 'loose', spread: 2, circular: true, findClosest: true },
  ],
};

/**
 * Black Forest is not a different algorithm: it is Arabia with the base
 * terrain set to forest, a grass clearing carved out per player (the 1999
 * script's GRASS at half the map across the lands, base 13, avoidance 6),
 * and a three-wide road cut between the clearings -- the script's own
 * `terrain_size FOREST 3 1`. The opening resources are the same include.
 */
export const BLACK_FOREST: MapDescriptor = {
  base: 'forest',
  // Black_Forest.rms 298-315: separate clearing and forest passes.
  hills: [
    { ground: 'clearing', levels: [{ chance: 100, rise: 1, tiles: 32, clumps: 4 }] },
    { ground: 'forest', levels: [{ chance: 100, rise: 5, tiles: 1024, clumps: 32 }] },
  ],
  // The owned script's own numbers: `create_player_lands` at land_percent 44
  // shared across both players (3168 tiles each on a 120-square board),
  // base_size14, clumping_factor10 in185872 (formerly2), and6 tiles of
  // avoidance. The inherited circular-base adapter remains inferred (#130);
  //185872 no longer explicitly requests set_circular_base (ledger).
  land: relicReference['black-forest'].land,
  road: { width: 3 },
  opening: ARABIA.opening,
};

/** #366 v4: bounded temperate Black_Forest.rms185872 adapter, NOT Arabia
 * biomes. The seven-theme/season roll, terrain masks and actor-area engine
 * remain unsupported. Keep BLACK_FOREST above frozen for recordings0–3.
 * Source SHA256:84c8adf1844cccd1687691d9d75eb77fe24d551dc5ea4420fbf30ad82ebf7482.
 * Uses PALAEARCTIC_EUROPE_TEMPERATE constants, existing mirrored growth and
 * hill adapters. Connections use source costs, not an invented wavy road. */
const BLACK_FOREST_V4: MapDescriptor = {
  ...BLACK_FOREST,
  clearingPond: { avoidance: 14, distance: 26, tiles: 48 },
  // RMS BASE_FOREST over the clearing:128 tiles and6 clumps/player.
  // Reuse the existing avoid-start fade adapter (not native actor areas).
  neutral: { forest: { tiles: 128, clumps: 6 }, stragglers: 0, avoid: { radius: 18, fade: 10 } },
  fish: { shore: { spacing: 20, passes: 2 }, deep: [] },
};

/** #366 v5: builds on BLACK_FOREST_V4 and enforces a flat elevation-0 1-tile
 * skirt around open water so pond vertices and beaches never tilt on hills.
 * Keep BLACK_FOREST_V4 frozen for recordings carrying mapgenVersion 4. */
const BLACK_FOREST_V5: MapDescriptor = { ...BLACK_FOREST_V4 };

/**
 * Islands is Arabia with the base terrain set to water: one land per player
 * carved out of the sea, dressed in a biome, wooded, and shored by the
 * engine's beach. The owned `Islands.rms` (2023): `create_player_lands` at
 * `land_percent 35` shared across the players, `base_size 15`, borders 7,
 * `border_fuzziness 11`, `other_zone_avoidance_distance 11`,
 * `clumping_factor 22`; the sea dealt in `VODA` (1) and masked by
 * `F_WaterMasking.inc` (`WMASK_VODA`) into a five-tile shallow rim with
 * `MED_WATER` (23) beyond; woods (`WOODIES`) at
 * `spacing_to_other_terrain_types 3` from anything else, so they stand
 * back from the coast; the opening from the same include. The script's
 * tiny-map resource islets are lands20/23 at1% each, carrying bonus resources.
 */
export const ISLANDS: MapDescriptor = {
  base: 'water',
  biomes: ARABIA_BIOMES_LEGACY,
  land: { percent: 35, baseSize: 15, clearance: 11, clumping: 22, border: 7, fuzziness: 11 },
  resourceIslets: relicReference.islands.islets,
  woodShoreSpacing: 3,
  waterMasking: { rim: 5 },
  fish: { shore: fishReference.shore, deep: [
    { kind: 'fish-salmon', desertKind: 'fish-dorado', ...fishReference.deep[0] },
    { kind: 'fish', ...fishReference.deep[1] },
  ] },
  playerForest: { tiles: 55, groups: 2, near: 14, far: 26, groupSpacing: 6 },
  // The script's island woods: 450-550 tiles in 9-10 clumps at map scale,
  // avoiding the start areas; halved here because every placement mirrors.
  neutral: { forest: { tiles: 250, clumps: 5 }, stragglers: 8, avoid: { radius: 18, fade: 10 } },
  opening: ARABIA.opening,
};

/** The map types a match can name. A map type is data, not code. */
export const MAPS: Record<string, MapDescriptor> = {
  arabia: ARABIA,
  'black-forest': BLACK_FOREST,
  islands: ISLANDS,
  // The proof that a painted image is a playable board: a wooded river with
  // one ford, from tools/maps/painted-proof.png through tools/paint_map.py.
  'painted-proof': {
    base: 'grass',
    baked: paintedProof,
    opening: ARABIA.opening,
  },
  // The ridge at Senlac: the ground the Battle of Hastings was fought on,
  // 1.2 km around Battle, East Sussex, at 10 m a tile -- Environment Agency
  // 1 m LIDAR for the relief (committed in the descriptor, waiting on an
  // elevation renderer) and its Vegetation Object Model for every wood,
  // copse and hedgerow line, all Open Government Licence. Built by
  // tools/import_terrain.py; the descriptor carries its sources, their
  // hashes and the attribution.
  senlac: {
    base: 'grass',
    baked: senlac,
    opening: ARABIA.opening,
  },
  // Windsor Castle, the Long Walk and the Thames river corridor on the 392x392
  // surveyed board. Two-player `generateMap` stays frozen; multi-seat co-op
  // boards (`generateArmyMap`) spawn deterministic Thames shore & deep fish (#432).
  windsor: {
    base: 'grass',
    baked: windsor as MapDescriptor['baked'],
    bakedTreeStride: 4,
    armyFish: {
      shore: { tiles: 64, spacing: 16 },
      deep: [
        { kind: 'fish-salmon', tiles: 2, spacing: 14, zoneDistance: 2 },
        { kind: 'fish', tiles: 3, spacing: 14, zoneDistance: 2 },
      ],
    },
    opening: ARABIA.opening,
  },
};

/** What the generator needs from the game: its RNG stream, whether a tile
 * can take a one-tile footprint, and somewhere to put what it places. */
export interface MapgenContext {
  beforeObjects?(layers: { terrain: number[]; elevation: number[]; landIds: number[] }): void;
  nodes?: typeof FALLBACK_RULES.nodes;
  rng: { seed: number };
  width: number;
  height: number;
  /** 1 selects Arabia's eleven biomes; 2 corrects Islands fish zone clearance;
   * 3–5 select Black Forest generations (5 enforces flat pond skirts) and 5 calibrates Arabia opening/woods/ponds. */
  mapgenVersion?: 1 | 2 | 3 | 4 | 5;
  /** Tile centre free of the edge and of every footprint already placed.
   * The board has no terrain yet when this is asked, so a water node is the
   * generator's own business: it reads its terrain before asking. */
  free(at: Point): boolean;
  place(kind: NodeKind | AnimalKind, at: Point): void;
}

const randInt = (rng: { seed: number }, bound: number): number =>
  Math.floor(random01(rng) * bound);

const tileCentre = (x: number, y: number): Point => ({ x: x + 0.5, y: y + 0.5 });

/**
 * The candidate stack, as the original builds it: every tile of a box once,
 * then a quarter as many random re-adds. An add moves a tile already listed,
 * and pops come newest-first -- so the front of the queue is the random
 * re-adds and the box is walked in randomised order without ever repeating a
 * tile.
 */
function candidateOrder(
  ctx: MapgenContext, centre: Point, far: number,
): number[] {
  return candidateOrderBox(ctx,
    Math.max(0, Math.floor(centre.x) - far), Math.max(0, Math.floor(centre.y) - far),
    Math.min(ctx.width - 1, Math.floor(centre.x) + far),
    Math.min(ctx.height - 1, Math.floor(centre.y) + far));
}

let candidateSeenMarks = new Int32Array(16_384);
let candidateSeenEpoch = 0;
let candidatePickBuf = new Int32Array(4_096);

function candidateOrderBox(
  ctx: MapgenContext, minX: number, minY: number, maxX: number, maxY: number,
  matchTerrain?: { readonly grid: readonly number[]; readonly over: number },
): number[] {
  const spanX = maxX - minX + 1;
  const spanY = maxY - minY + 1;
  if (spanX <= 0 || spanY <= 0) return [];
  const width = ctx.width;
  const total = spanX * spanY;
  const picksCount = Math.floor(total / 4);
  const maxIndex = Math.max(width * ctx.height, maxY * width + maxX + 1);
  if (candidateSeenMarks.length < maxIndex) {
    candidateSeenMarks = new Int32Array(maxIndex);
    candidateSeenEpoch = 0;
  }
  if (++candidateSeenEpoch >= 0x7ffffff0) {
    candidateSeenMarks.fill(0);
    candidateSeenEpoch = 1;
  }
  const epoch = candidateSeenEpoch;
  if (candidatePickBuf.length < picksCount) {
    candidatePickBuf = new Int32Array(picksCount);
  }
  for (let i = 0; i < picksCount; i++) {
    const x = minX + randInt(ctx.rng, spanX);
    const y = minY + randInt(ctx.rng, spanY);
    candidatePickBuf[i] = y * width + x;
  }
  if (matchTerrain) {
    const { grid, over } = matchTerrain;
    const filtered: number[] = [];
    for (let i = picksCount - 1; i >= 0; i--) {
      const tile = candidatePickBuf[i];
      if (candidateSeenMarks[tile] !== epoch) {
        candidateSeenMarks[tile] = epoch;
        if (grid[tile] === over) filtered.push(tile);
      }
    }
    for (let y = maxY; y >= minY; y--) {
      const row = y * width;
      for (let x = maxX; x >= minX; x--) {
        const tile = row + x;
        if (candidateSeenMarks[tile] !== epoch && grid[tile] === over) {
          filtered.push(tile);
        }
      }
    }
    return filtered;
  }
  const out = new Array<number>(total);
  let outIdx = 0;
  for (let i = picksCount - 1; i >= 0; i--) {
    const tile = candidatePickBuf[i];
    if (candidateSeenMarks[tile] !== epoch) {
      candidateSeenMarks[tile] = epoch;
      out[outIdx++] = tile;
    }
  }
  for (let y = maxY; y >= minY; y--) {
    const row = y * width;
    for (let x = maxX; x >= minX; x--) {
      const tile = row + x;
      if (candidateSeenMarks[tile] !== epoch) {
        out[outIdx++] = tile;
      }
    }
  }
  return out;
}

/** Inside the per-axis exclusion square of any start -- the original tests
 * each axis alone, so the shape really is a square, not a disc. */
function tooClose(starts: readonly Point[], x: number, y: number, near: number): boolean {
  const px = x + 0.5, py = y + 0.5;
  for (let i = 0; i < starts.length; i++) {
    const s = starts[i];
    if (Math.abs(s.x - px) < near && Math.abs(s.y - py) < near) return true;
  }
  return false;
}

interface PoppedFrontier { cost: number; x: number; y: number }

/** Pop the cheapest frontier tile; the sequence makes the order total. */
class Frontier {
  private costs = new Float64Array(128);
  private seqs = new Int32Array(128);
  private xs = new Int32Array(128);
  private ys = new Int32Array(128);
  private length = 0;
  private sequence = 0;
  private readonly popped: PoppedFrontier = { cost: 0, x: 0, y: 0 };

  get size(): number { return this.length; }

  push(x: number, y: number, cost: number): void {
    const seq = this.sequence++;
    let i = this.length;
    if (i === this.costs.length) {
      const nextCap = i * 2;
      const nc = new Float64Array(nextCap); nc.set(this.costs); this.costs = nc;
      const ns = new Int32Array(nextCap); ns.set(this.seqs); this.seqs = ns;
      const nx = new Int32Array(nextCap); nx.set(this.xs); this.xs = nx;
      const ny = new Int32Array(nextCap); ny.set(this.ys); this.ys = ny;
    }
    const { costs, seqs, xs, ys } = this;
    this.length = i + 1;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      const pCost = costs[parent], pSeq = seqs[parent];
      if (cost !== pCost ? cost >= pCost : seq >= pSeq) break;
      costs[i] = pCost;
      seqs[i] = pSeq;
      xs[i] = xs[parent];
      ys[i] = ys[parent];
      i = parent;
    }
    costs[i] = cost;
    seqs[i] = seq;
    xs[i] = x;
    ys[i] = y;
  }

  pop(): PoppedFrontier | undefined {
    const len = this.length;
    if (!len) return undefined;
    const { costs, seqs, xs, ys, popped } = this;
    popped.cost = costs[0];
    popped.x = xs[0];
    popped.y = ys[0];
    const newLen = len - 1;
    this.length = newLen;
    if (newLen > 0) {
      const lastCost = costs[newLen];
      const lastSeq = seqs[newLen];
      const lastX = xs[newLen];
      const lastY = ys[newLen];
      let i = 0;
      const half = newLen >> 1;
      while (i < half) {
        let best = (i << 1) + 1;
        const right = best + 1;
        let bCost = costs[best], bSeq = seqs[best];
        if (right < newLen) {
          const rCost = costs[right], rSeq = seqs[right];
          if (rCost !== bCost ? rCost < bCost : rSeq < bSeq) {
            best = right;
            bCost = rCost;
            bSeq = rSeq;
          }
        }
        if (lastCost !== bCost ? lastCost < bCost : lastSeq < bSeq) break;
        costs[i] = bCost;
        seqs[i] = bSeq;
        xs[i] = xs[best];
        ys[i] = ys[best];
        i = best;
      }
      costs[i] = lastCost;
      seqs[i] = lastSeq;
      xs[i] = lastX;
      ys[i] = lastY;
    }
    return popped;
  }
}

const STEPS = [[1, 0], [-1, 0], [0, 1], [0, -1]] as const;

// Owned TC Random Map Scripting Guide, LAND/TERRAIN_GENERATION clumping_factor.
// Modern scripts can explicitly exceed the guide's historical land range.
const LAND_CLUMPING = 8;
const TERRAIN_CLUMPING = 20;

/**
 * Grow clumps to a shared tile budget using the reconstructed round-robin
 * adapter: one tile per clump
 * per outer pass, so clumps racing for the same ground advance at the same
 * rate; each clump's frontier pops cheapest-first, and a tile with more
 * same-mask neighbours in its 5x5 is cheaper, so `clumping` decides how round
 * the blobs come out (20 is the scripts' own default). A rejected pop --
 * occupied ground, or a failed avoid-start-area roll -- consumes that clump's
 * turn. This scheduling is corroborated by genie-rms, not a measured DE rule;
 * the owned guide's ideal equal-clump quota is not enforced per frontier here.
 */
function growClumps(
  ctx: MapgenContext, mask: Uint8Array, seeds: { x: number; y: number }[],
  tiles: number, accept: (x: number, y: number) => boolean, clumping = TERRAIN_CLUMPING,
): number {
  const width = ctx.width, height = ctx.height;
  const frontiers = seeds.map(seed => {
    const frontier = new Frontier();
    frontier.push(seed.x, seed.y, 0);
    return frontier;
  });
  let placed = 0;
  let grew = true;
  while (placed < tiles && grew) {
    grew = false;
    for (let f = 0; f < frontiers.length; f++) {
      if (placed >= tiles) break;
      const frontier = frontiers[f];
      const next = frontier.pop();
      if (!next) continue;
      grew = true;
      const x = next.x, y = next.y;
      const tile = y * width + x;
      if (mask[tile]) continue;
      if (!accept(x, y)) continue;
      mask[tile] = 1;
      placed++;
      let neighbours = 1;
      if (x >= 2 && x < width - 2 && y >= 2 && y < height - 2) {
        for (let dy = -2; dy <= 2; dy++) {
          const row = (y + dy) * width + x;
          neighbours += mask[row - 2] + mask[row - 1] + mask[row] + mask[row + 1] + mask[row + 2];
        }
      } else {
        for (let dy = -2; dy <= 2; dy++) {
          const ny = y + dy;
          if (ny < 0 || ny >= height) continue;
          const row = ny * width;
          for (let dx = -2; dx <= 2; dx++) {
            const nx = x + dx;
            if (nx >= 0 && nx < width && mask[row + nx]) neighbours++;
          }
        }
      }
      const cost = 250 - clumping * neighbours;
      if (x + 1 < width && !mask[tile + 1]) frontier.push(x + 1, y, cost + randInt(ctx.rng, 100));
      if (x - 1 >= 0 && !mask[tile - 1]) frontier.push(x - 1, y, cost + randInt(ctx.rng, 100));
      if (y + 1 < height && !mask[tile + width]) frontier.push(x, y + 1, cost + randInt(ctx.rng, 100));
      if (y - 1 >= 0 && !mask[tile - width]) frontier.push(x, y - 1, cost + randInt(ctx.rng, 100));
    }
  }
  return placed;
}

/**
 * The original's `cleanTerrain`, over a mask: repeat until nothing changes --
 * pass one fills any tile whose north and south, or east and west, neighbours
 * are both set (a pinhole); pass two fills a tile whose corner joins two set
 * tiles that touch only diagonally through it (the squeeze a determined unit
 * threads). `fillable` keeps it off tiles something else already occupies.
 */
export function cleanMask(
  mask: Uint8Array, width: number, height: number,
  fillable: (x: number, y: number) => boolean = () => true,
): void {
  const at = (x: number, y: number): boolean =>
    x >= 0 && y >= 0 && x < width && y < height && mask[y * width + x] === 1;
  let changed = true;
  while (changed) {
    changed = false;
    for (let pass = 0; pass < 2; pass++) {
      for (let y = 0; y < height; y++) {
        const row = y * width;
        const innerY = y > 0 && y < height - 1;
        for (let x = 0; x < width; x++) {
          const idx = row + x;
          if (mask[idx]) continue;
          let fill = false;
          if (innerY && x > 0 && x < width - 1) {
            const n = mask[idx - width] === 1;
            const s = mask[idx + width] === 1;
            const w = mask[idx - 1] === 1;
            const e = mask[idx + 1] === 1;
            if (pass === 0) {
              fill = (n && s) || (w && e);
            } else {
              const nw = mask[idx - width - 1] === 1;
              const ne = mask[idx - width + 1] === 1;
              const sw = mask[idx + width - 1] === 1;
              const se = mask[idx + width + 1] === 1;
              // Each case is two set tiles joined only around this corner.
              fill =
                (nw && ((ne && !n) || (e && !ne) || (sw && !w) || (s && !sw) || (se && !s && !e)))
                || (ne && ((nw && !n) || (w && !nw) || (se && !e) || (s && !se) || (sw && !w && !s)))
                || (se && ((ne && !e) || (n && !ne) || (sw && !s) || (w && !sw) || (nw && !w && !n)))
                || (sw && ((nw && !w) || (n && !nw) || (se && !s) || (e && !se) || (ne && !e && !n)));
            }
          } else {
            const n = at(x, y - 1);
            const s = at(x, y + 1);
            const w = at(x - 1, y);
            const e = at(x + 1, y);
            if (pass === 0) {
              fill = (n && s) || (w && e);
            } else {
              const nw = at(x - 1, y - 1);
              const ne = at(x + 1, y - 1);
              const sw = at(x - 1, y + 1);
              const se = at(x + 1, y + 1);
              // Each case is two set tiles joined only around this corner.
              fill =
                (nw && ((ne && !n) || (e && !ne) || (sw && !w) || (s && !sw) || (se && !s && !e)))
                || (ne && ((nw && !n) || (w && !nw) || (se && !e) || (s && !se) || (sw && !w && !s)))
                || (se && ((ne && !e) || (n && !ne) || (sw && !s) || (w && !sw) || (nw && !w && !n)))
                || (sw && ((nw && !w) || (n && !nw) || (se && !s) || (e && !se) || (ne && !e && !n)));
            }
          }
          if (fill && fillable(x, y)) {
            mask[idx] = 1;
            changed = true;
          }
        }
      }
    }
  }
}

/** Exclude candidates strictly inside the existing per-axis spacing square.
 * A live mask is consulted by the scan; replacing an array during for…of does
 * not change that iterator. Tiles exactly at the margin remain eligible. */
function excludeAround(
  excluded: Uint8Array, width: number, x: number, y: number, margin: number,
): void {
  if (margin <= 0) return;
  const left = Math.max(0, Math.floor(x - margin) + 1);
  const right = Math.min(width, Math.ceil(x + margin));
  const top = Math.max(0, Math.floor(y - margin) + 1);
  const bottom = Math.min(excluded.length / width, Math.ceil(y + margin));
  for (let row = top; row < bottom; row++) excluded.fill(1, row * width + left, row * width + right);
}

/** Pop seed tiles from a candidate order, keeping them `separation` apart. */
function pickSeedTiles(
  ctx: MapgenContext, order: number[], count: number, separation: number,
  ok: (x: number, y: number) => boolean,
): { x: number; y: number }[] {
  const seeds: { x: number; y: number }[] = [];
  const excluded = new Uint8Array(ctx.width * ctx.height);
  for (const tile of order) {
    if (seeds.length >= count) break;
    if (excluded[tile]) continue;
    const x = tile % ctx.width;
    const y = Math.floor(tile / ctx.width);
    if (!ok(x, y)) continue;
    seeds.push({ x, y });
    excludeAround(excluded, ctx.width, x, y, separation);
  }
  return seeds;
}

/**
 * Generate the board: the players' woods first (terrain runs before objects
 * in the original's phase order), then the opening objects. `starts[0]` is
 * the scanning player; every placement is mirrored through `mirror` so the
 * two openings stay exact copies -- a named divergence from the original's
 * independent draws (docs/ledger.md), kept because the paired evaluation
 * batch rests on it.
 */
/**
 * Dress the board in a biome: run Arabia's own `create_terrain` passes over
 * ground that has already been grown.
 *
 * Each pass grows clumps with the same primitive the woods use and writes its
 * terrain only where the tile is currently the one the pass names, so the
 * script's ordering — a later pass sitting on what an earlier one laid — comes
 * out of the data rather than out of special cases here.
 *
 * Deliberately not mirrored. The rest of the board is, because resources
 * decide matches and a paired evaluation has to be fair; a dressing does not
 * touch play (the terrain grid is read by the renderer and the minimap and by
 * nothing in the rules), and mirroring it makes the two halves visibly the
 * same picture, which no map in the reference looks like.
 */
function paintBiome(
  ctx: MapgenContext, terrain: number[], biome: BiomeSpec, rng: { seed: number },
): void {
  // Grow against the dressing's own stream rather than the board's.
  const dressed: MapgenContext = { ...ctx, rng };
  const area = ctx.width * ctx.height;
  for (const pass of BIOME_PASSES) {
    const paint = biome[pass.paint];
    const over = biome[pass.over];
    // A pass whose two terrains are the same id would paint nothing; the
    // script has several (a biome may set BLEND_C to its own base).
    if (paint === over) continue;
    const on = (x: number, y: number): boolean => terrain[y * ctx.width + x] === over;
    const order = candidateOrderBox(dressed, 0, 0, ctx.width - 1, ctx.height - 1, { grid: terrain, over });
    // `land_percent` is a share of the ground the pass is painting over, not
    // of the whole board. The two readings barely differ for a pass over the
    // base terrain, which is most of the map, and differ enormously for one
    // over forest: at 4% of the *board*, two passes between them repainted
    // half of every wood, and 674 of 1228 trees stood on grass instead of on
    // leaf litter (issue #34).
    // `number_of_tiles` is absolute and `set_scale_by_groups` scales the
    // clumps with the board against the script's 100x100 reference.
    const scale = area / 10_000;
    const tiles = pass.tiles !== undefined
      ? Math.round(pass.tiles * scale) : Math.round(order.length * (pass.percent ?? 0) / 100);
    const clumps = pass.tiles !== undefined ? Math.max(1, Math.round(pass.clumps * scale)) : pass.clumps;
    if (tiles <= 0) continue;
    if (!order.length) continue;
    const seeds: { x: number; y: number }[] = [];
    for (const tile of order) {
      if (seeds.length >= clumps) break;
      seeds.push({ x: tile % ctx.width, y: Math.floor(tile / ctx.width) });
    }
    const mask = new Uint8Array(area);
    growClumps(dressed, mask, seeds, tiles, on, pass.clumping);
    for (let tile = 0; tile < area; tile++) if (mask[tile]) terrain[tile] = paint;
  }
}

function excludeCircular(
  excluded: Uint8Array, width: number, x: number, y: number, radius: number,
): void {
  if (radius <= 0) return;
  const height = excluded.length / width;
  const r2 = radius * radius;
  const left = Math.max(0, Math.floor(x - radius));
  const right = Math.min(width - 1, Math.ceil(x + radius));
  const top = Math.max(0, Math.floor(y - radius));
  const bottom = Math.min(height - 1, Math.ceil(y + radius));
  for (let row = top; row <= bottom; row++) {
    for (let col = left; col <= right; col++) {
      if ((col - x) ** 2 + (row - y) ** 2 < r2) excluded[row * width + col] = 1;
    }
  }
}

function candidateOrderForSpec(ctx: MapgenContext, centre: Point, spec: Pick<ObjectGroupSpec, 'far' | 'findClosest'>): number[] {
  const order = candidateOrder(ctx, centre, spec.far);
  if (!spec.findClosest) return order;
  const rank = new Map<number, number>();
  order.forEach((tile, index) => rank.set(tile, index));
  const dist = (tile: number) => Math.hypot(tile % ctx.width + 0.5 - centre.x, Math.floor(tile / ctx.width) + 0.5 - centre.y);
  return [...order].sort((a, b) => dist(a) - dist(b) || rank.get(a)! - rank.get(b)!);
}

/** Map-specific compatibility selection, before any growth/RNG consumption.
 * The current Black Forest descriptor uses the185872 RMS contract; marker-less
 * states keep the complete48987 land parameters, not a mutable current copy. */
export function descriptorForMapgen(descriptor: MapDescriptor, version?: MapgenContext['mapgenVersion']): MapDescriptor {
  if (descriptor === ARABIA && version === 5) return ARABIA_V5;
  if (descriptor === BLACK_FOREST && version === 5) return BLACK_FOREST_V5;
  if (descriptor === BLACK_FOREST && version === 4) return BLACK_FOREST_V4;
  return descriptor === BLACK_FOREST && version !== 3
    ? { ...descriptor, land: legacyBlackForestReference.land }
    : descriptor;
}

/** Per-tile spatial memoization around `ctx.free`/`ctx.place` so placing
 * thousands of forest/baked trees never triggers O(N²) linear entity scans on
 * open ground while delegating every invalidated cell to the caller's exact
 * `ctx.free` predicate. */
function withSpatialFreeCache(rawCtx: MapgenContext): {
  ctx: MapgenContext;
  warmAll(): void;
  warmOpen(mask: Uint8Array): void;
} {
  const { width, height } = rawCtx;
  const cache = new Int8Array(width * height);
  const nodes = rawCtx.nodes ?? FALLBACK_RULES.nodes;
  const freeTile = (tx: number, ty: number): boolean => {
    const idx = ty * width + tx;
    let v = cache[idx];
    if (v === 0) {
      v = rawCtx.free(tileCentre(tx, ty)) ? 1 : -1;
      cache[idx] = v;
    }
    return v === 1;
  };
  const wrapped: MapgenContext = {
    ...rawCtx,
    free(at: Point): boolean {
      const tx = Math.floor(at.x), ty = Math.floor(at.y);
      if (tx >= 0 && ty >= 0 && tx < width && ty < height && at.x === tx + 0.5 && at.y === ty + 0.5) {
        return freeTile(tx, ty);
      }
      return rawCtx.free(at);
    },
    place(kind: NodeKind | AnimalKind, at: Point): void {
      rawCtx.place(kind, at);
      // Kinds missing from `nodes` (the gaia animals) carry no radius this
      // wrapper can read, and an owned ruleset may deal one wider than the
      // half-tile centre fast path assumes -- so drop every cached verdict
      // rather than risk a stale `free` (audit note: animal-radius assumption).
      if (!Object.hasOwn(nodes, kind)) { cache.fill(0); return; }
      const r = nodes[kind as NodeKind].radius;
      const px = Math.floor(at.x), py = Math.floor(at.y);
      if (r <= 0.5 && at.x === px + 0.5 && at.y === py + 0.5) {
        if (px >= 0 && py >= 0 && px < width && py < height) cache[py * width + px] = 0;
      } else {
        const reach = Math.ceil(0.5 + r);
        const x0 = Math.max(0, px - reach), x1 = Math.min(width - 1, px + reach);
        const y0 = Math.max(0, py - reach), y1 = Math.min(height - 1, py + reach);
        for (let ny = y0; ny <= y1; ny++) {
          const row = ny * width;
          for (let nx = x0; nx <= x1; nx++) cache[row + nx] = 0;
        }
      }
    },
    ...(rawCtx.beforeObjects ? {
      beforeObjects(layers) {
        rawCtx.beforeObjects!(layers);
        cache.fill(0);
      },
    } : {}),
  };
  return {
    ctx: wrapped,
    warmAll() {
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) freeTile(x, y);
      }
    },
    warmOpen(mask: Uint8Array) {
      let trees = 0;
      for (let i = 0; i < mask.length; i++) trees += mask[i];
      if (trees <= 256) return;
      for (let y = 0; y < height; y++) {
        const row = y * width;
        for (let x = 0; x < width; x++) {
          if (!mask[row + x]) freeTile(x, y);
        }
      }
    },
  };
}

function sortByStartDistance(order: number[], width: number, start: Point): number[] {
  const sx = start.x, sy = start.y;
  const n = order.length;
  const dist = new Float64Array(n);
  const indices = new Array<number>(n);
  for (let i = 0; i < n; i++) {
    const tile = order[i];
    dist[i] = Math.hypot((tile % width) + 0.5 - sx, Math.floor(tile / width) + 0.5 - sy);
    indices[i] = i;
  }
  indices.sort((a, b) => dist[a] - dist[b]);
  const sorted = new Array<number>(n);
  for (let i = 0; i < n; i++) sorted[i] = order[indices[i]];
  return sorted;
}

export function generateMap(
  rawCtx: MapgenContext, descriptor: MapDescriptor, starts: Point[],
  mirror: (p: Point) => Point,
): { terrain: number[]; elevation: number[]; landIds: number[] } {
  const spatial = withSpatialFreeCache(rawCtx);
  const ctx = spatial.ctx;
  descriptor = descriptorForMapgen(descriptor, ctx.mapgenVersion);
  const forestV5 = descriptor === BLACK_FOREST_V5;
  const forestV4 = descriptor === BLACK_FOREST_V4 || forestV5;
  const arabiaV5 = descriptor === ARABIA_V5;
  // Black_Forest.rms rolls POND_GENERATION before land generation. Keep that
  // decision independent of the number of RNG draws made growing the lands.
  const forestPonds = forestV4 && randInt({ seed: ctx.rng.seed }, 100) < 50;
  // One biome per match, rolled before anything is laid so the base ground is
  // already the biome's own. A baked survey board names no biomes: its ground
  // is the geography.
  //
  // It draws from its own stream, not the board's. A dressing must not move a
  // single sheep: sharing `ctx.rng` would shift every draw after it and deal a
  // different board for the same seed, which is a large price for a change
  // that only decides what colour the ground is. The stream is derived from
  // the match seed, so it is still the same dressing every time.
  const dressing = { seed: seedFrom(ctx.rng.seed ^ 0x5ee_d1) };
  const relief = { ...ctx, rng: { seed: seedFrom(ctx.rng.seed ^ 0xe1e_4) } };
  const biome = (descriptor === ARABIA && ctx.mapgenVersion === 1) || arabiaV5
    ? selectArabiaBiome(dressing)
    : descriptor.biomes?.length ? descriptor.biomes[randInt(dressing, descriptor.biomes.length)] : undefined;
  const terrain = new Array<number>(ctx.width * ctx.height).fill(
    descriptor.base === 'water' ? TERRAIN_WATER : biome?.base ?? TERRAIN_GRASS);
  const elevation = new Array<number>(ctx.width * ctx.height).fill(0);
  const landIds = new Array<number>(ctx.width * ctx.height).fill(0);
  const start = starts[0];
  const reserved = new Uint8Array(ctx.width * ctx.height);
  // A survey board's open water is real geography, and its object pass is the
  // one place an animal can be dealt onto it (#328): a sheep floating in the
  // Thames can never walk out, row 7 does not list the water. The bitmap is
  // taken once the ground is final, after the beach sweep below, and consulted
  // for both sides of a dealt pair -- a baked board is deliberately
  // unmirrored, so the reflection of a land tile can be river. Grown boards
  // keep their own deal: Islands reserves everything off the island, and a
  // grass board's ponds sit outside every opening band the fauna scan.
  let surveyWater: Uint8Array | undefined;
  const freeBoth = (x: number, y: number): boolean => {
    if (reserved[y * ctx.width + x]) return false;
    const here = tileCentre(x, y);
    const other = mirror(here);
    if (surveyWater && (surveyWater[y * ctx.width + x]
      || surveyWater[Math.floor(other.y) * ctx.width + Math.floor(other.x)])) return false;
    return ctx.free(here) && ctx.free(other);
  };

  /** Pop seed tiles from a candidate order, keeping them `separation` apart. */
  const pickSeeds = (
    order: number[], count: number, separation: number,
    ok: (x: number, y: number) => boolean,
  ): { x: number; y: number }[] => pickSeedTiles(ctx, order, count, separation, ok);

  // A baked terrain layer is the geography, laid down whole and unmirrored,
  // exactly as DE's own Real World maps fix the ground and randomise only the
  // objects. The random object pass below still mirrors, which is what keeps
  // the paired evaluation fair on ground that is not.
  if (descriptor.baked) {
    spatial.warmAll();
    const baked = descriptor.baked;
    for (let y = 0; y < Math.min(ctx.height, baked.height); y++) {
      for (let x = 0; x < Math.min(ctx.width, baked.width); x++) {
        const id = baked.terrain[y * baked.width + x];
        const tile = y * ctx.width + x;
        terrain[tile] = id;
        elevation[tile] = baked.elevation?.[y * baked.width + x] ?? 0;
        if (id !== TERRAIN_FOREST) continue;
        const stride = descriptor.bakedTreeStride ?? 1;
        const hash = (Math.imul(x, 73_856_093) ^ Math.imul(y, 19_349_663)) >>> 0;
        if (hash % stride !== 0) continue;
        const here = tileCentre(x, y);
        if (ctx.free(here)) ctx.place('tree', here);
      }
    }
  }

  // The forest mask for the scanning half; its mirror fills the other. On a
  // grass base the woods are grown onto it; on a forest base the whole half
  // is wood and the player's clearing and the road are carved out of it.
  const mask = new Uint8Array(ctx.width * ctx.height);
  const halfWidth = Math.floor(ctx.width / 2);
  // On a water base, the island: 1 where the player's land is, for both
  // halves once mirrored. Everything else stays sea.
  const island = new Uint8Array(ctx.width * ctx.height);
  // Reserve the tiny-map resource lands before growing the mirrored homes.
  // This joint allocation is an inferred adapter for our mirrored generator:
  // growing homes first fills the central channel, leaving no room for the
  // RMS's seven-tile other-zone avoidance. No placement distance is weakened.
  const isletCtx = { ...ctx, rng: { seed: seedFrom(ctx.rng.seed ^ 0x151e7) } };
  const isletAvoid = new Uint8Array(ctx.width * ctx.height);
  let isletSeparation: Float64Array | undefined;
  if (descriptor.resourceIslets?.length) {
    isletSeparation = new Float64Array(ctx.width * ctx.height);
    for (let y = 0; y < ctx.height; y++) {
      const cy = y + 0.5, row = y * ctx.width;
      for (let x = 0; x < ctx.width; x++) {
        const cx = x + 0.5;
        let minD = Infinity;
        for (let s = 0; s < starts.length; s++) {
          const d = Math.hypot(cx - starts[s].x, cy - starts[s].y);
          if (d < minD) minD = d;
        }
        isletSeparation[row + x] = minD;
      }
    }
  }
  for (const spec of descriptor.resourceIslets ?? []) {
    const border = Math.ceil(Math.min(ctx.width, ctx.height) * spec.border / 100);
    const room = (x: number, y: number) => Math.min(x - border + 1, y - border + 1,
      ctx.width - border - x, ctx.height - border - y);
    const order = candidateOrderBox(isletCtx, border, border, ctx.width - border - 1, ctx.height - border - 1);
    const candidates = order.filter(i => !isletAvoid[i]);
    const sep = isletSeparation!;
    candidates.sort((a, b) => sep[b] - sep[a]);
    const seed = candidates.find(i => room(i % ctx.width, Math.floor(i / ctx.width)) >= 4
      && [-3, 0, 3].every(dy => [-3, 0, 3].every(dx => !isletAvoid[i + dy * ctx.width + dx])));
    if (seed === undefined) throw new Error(`no room for resource land ${spec.landId}`);
    const cx = seed % ctx.width, cy = Math.floor(seed / ctx.width);
    const land = new Uint8Array(terrain.length);
    // RMS omits base_size here; three is the inferred engine default.
    const seeds: { x: number; y: number }[] = [];
    for (let y = cy - 3; y <= cy + 3; y++) for (let x = cx - 3; x <= cx + 3; x++) {
      land[y * ctx.width + x] = 1;
      if (x === cx - 3) seeds.push({ x: x - 1, y });
      if (x === cx + 3) seeds.push({ x: x + 1, y });
      if (y === cy - 3) seeds.push({ x, y: y - 1 });
      if (y === cy + 3) seeds.push({ x, y: y + 1 });
    }
    const accept = (x: number, y: number) => room(x, y) > 0 && !isletAvoid[y * ctx.width + x]
      && (room(x, y) >= spec.fuzziness || randInt(isletCtx.rng, spec.fuzziness) < room(x, y));
    growClumps(isletCtx, land, seeds, Math.max(0, Math.round(terrain.length * spec.percent / 100) - 49), accept,
      spec.clumping ?? LAND_CLUMPING);
    cleanMask(land, ctx.width, ctx.height, (x, y) => room(x, y) > 0 && !isletAvoid[y * ctx.width + x]);
    for (let i = 0; i < land.length; i++) {
      if (!land[i]) continue;
      landIds[i] = spec.landId;
      island[i] = 1;
      terrain[i] = biome?.base ?? TERRAIN_GRASS;
      const x = i % ctx.width, y = Math.floor(i / ctx.width);
      for (let dy = -spec.clearance; dy <= spec.clearance; dy++) for (let dx = -spec.clearance; dx <= spec.clearance; dx++) {
        if (x + dx < 0 || y + dy < 0 || x + dx >= ctx.width || y + dy >= ctx.height) continue;
        const n = (y + dy) * ctx.width + x + dx;
        isletAvoid[n] = 1;
        // Both mirrored home lands must respect an unmirrored resource land.
        const other = mirror(tileCentre(x + dx, y + dy));
        isletAvoid[Math.floor(other.y) * ctx.width + Math.floor(other.x)] = 1;
      }
    }
  }

  if (!descriptor.baked && descriptor.base !== 'grass' && descriptor.land) {
    // The clearing, or the island: one land grown from the player's origin,
    // kept off the centreline by half the avoidance distance -- under exact
    // mirroring that *is* the distance to the other land's zone -- and, on a
    // water base, inside the script's border box.
    const margin = Math.ceil(descriptor.land.clearance / 2);
    const border = Math.ceil((descriptor.land.border ?? 0) / 100 * Math.min(ctx.width, ctx.height));
    const land = new Uint8Array(ctx.width * ctx.height);
    // How far inside every limit a tile is; the land fades out over the
    // script's fuzziness rather than stopping at a line, so a coast is
    // ragged where it meets the map's edge or the other land's zone.
    const fuzz = descriptor.land.fuzziness ?? 0;
    const inside = (x: number, y: number): number => Math.min(
      halfWidth - margin - x, x - border + 1, y - border + 1, ctx.height - border - y);
    const inLand = (x: number, y: number): boolean => {
      if (isletAvoid[y * ctx.width + x]) return false;
      const room = inside(x, y);
      if (room <= 0) return false;
      if (room > fuzz) return true;
      return randInt(ctx.rng, fuzz) < room;
    };
    // The circular base the script asks for (`base_size N, set_circular_base`)
    // is stamped whole, then the rest grows from the ring around it -- each
    // ring tile its own round-robin frontier, so the fringe advances evenly
    // and the clumping factor only shapes how soft its edge is.
    const cx = Math.floor(start.x);
    const cy = Math.floor(start.y);
    const base = descriptor.land.baseSize;
    let stamped = 0;
    const ring: { x: number; y: number }[] = [];
    for (let y = Math.max(0, cy - base - 1); y <= Math.min(ctx.height - 1, cy + base + 1); y++) {
      for (let x = Math.max(0, cx - base - 1); x <= Math.min(ctx.width - 1, cx + base + 1); x++) {
        const d = Math.hypot(x - cx, y - cy);
        if (d <= base && inLand(x, y)) {
          land[y * ctx.width + x] = 1;
          stamped++;
        } else if (d <= base + 1.5) {
          ring.push({ x, y });
        }
      }
    }
    growClumps(ctx, land, ring, Math.max(0, Math.round(ctx.width * ctx.height * descriptor.land.percent / 100 / starts.length) - stamped),
      inLand, descriptor.land.clumping ?? LAND_CLUMPING);
    cleanMask(land, ctx.width, ctx.height, (x, y) => !isletAvoid[y * ctx.width + x]);
    // The fuzz can leave a tile of land on its own out at sea, which the
    // beach sweep would turn into a sandbar; a land tile with no land beside
    // it is not land.
    for (let y = 0; y < ctx.height; y++) {
      for (let x = 0; x < ctx.width; x++) {
        const tile = y * ctx.width + x;
        if (!land[tile]) continue;
        const beside = (x > 0 && land[tile - 1]) || (x < ctx.width - 1 && land[tile + 1])
          || (y > 0 && land[tile - ctx.width]) || (y < ctx.height - 1 && land[tile + ctx.width]);
        if (!beside) land[tile] = 0;
      }
    }
    // Keep IDs aligned with the final land mask, after isolated-tile removal.
    for (let y = 0; y < ctx.height; y++) for (let x = 0; x < halfWidth; x++) {
      if (!land[y * ctx.width + x]) continue;
      landIds[y * ctx.width + x] = 1;
      const other = mirror(tileCentre(x, y));
      landIds[Math.floor(other.y) * ctx.width + Math.floor(other.x)] = 2;
    }
    if (descriptor.base === 'forest') {
      for (let y = 0; y < ctx.height; y++) {
        for (let x = 0; x < halfWidth; x++) {
          if (!land[y * ctx.width + x]) mask[y * ctx.width + x] = 1;
        }
      }
      // The road, the script's own three-wide corridor: with uniform wood and
      // mirrored origins the cheapest path between them is the straight line.
      // Its tiles are reserved against objects -- a gold lump square in the one
      // corridor between the clearings would be a wall until somebody mined it.
      const roadHalf = Math.floor((descriptor.road?.width ?? 3) / 2);
      for (let x = Math.floor(start.x); !forestV4 && x < ctx.width - Math.floor(start.x); x++) {
        for (let dy = -roadHalf; dy <= roadHalf; dy++) {
          const tile = (Math.floor(start.y) + dy) * ctx.width + x;
          if (x < halfWidth) mask[tile] = 0; // the mirror carves the other half
          reserved[tile] = 1;
        }
      }
    } else {
      // The island, and its mirror, painted in the biome's ground; the sea
      // stays what the board was filled with, and takes no object.
      const ground = biome?.base ?? TERRAIN_GRASS;
      for (let y = 0; y < ctx.height; y++) {
        for (let x = 0; x < halfWidth; x++) {
          if (!land[y * ctx.width + x]) continue;
          const here = tileCentre(x, y);
          const other = mirror(here);
          for (const tile of [y * ctx.width + x, Math.floor(other.y) * ctx.width + Math.floor(other.x)]) {
            island[tile] = 1;
            terrain[tile] = ground;
          }
        }
      }
      for (let tile = 0; tile < island.length; tile++) if (landIds[tile] !== 1 && landIds[tile] !== 2) reserved[tile] = 1;
    }
  }
  // Where a wood may stand: on land, and on an island back from the coast
  // by the script's spacing, so the trees never stand on the beach.
  const shoreSpacing = descriptor.woodShoreSpacing ?? 0;
  const onDryLand = (x: number, y: number): boolean => {
    if (descriptor.base !== 'water') return true;
    for (let dy = -shoreSpacing; dy <= shoreSpacing; dy++) {
      for (let dx = -shoreSpacing; dx <= shoreSpacing; dx++) {
        const nx = x + dx;
        const ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= ctx.width || ny >= ctx.height) return false;
        if (!island[ny * ctx.width + nx]) return false;
      }
    }
    return true;
  };

  // The avoid-start-areas field: `(radius - distance) * fade` per start,
  // capped at 101, rolled against random(100) -- so a wood thins out towards
  // a town center rather than stopping at a line.
  const avoid = descriptor.neutral?.avoid;
  const startField = new Uint8Array(ctx.width * ctx.height);
  if (avoid) {
    for (let y = 0; y < ctx.height; y++) {
      for (let x = 0; x < ctx.width; x++) {
        let modifier = 0;
        for (const s of starts) {
          const reach = Math.floor(avoid.radius - Math.hypot(x + 0.5 - s.x, y + 0.5 - s.y));
          if (reach > 0) modifier += reach * avoid.fade;
        }
        startField[y * ctx.width + x] = Math.min(101, modifier);
      }
    }
  }

  // The woods on a grass base, grown as masks so the shape is the original's
  // and placed as tree entities so the resource model is unchanged. The spawn
  // woods sit in the player band; the neutral wood is the middle of the map,
  // seeded over the scanning half and faded off the starts.
  const forest = descriptor.playerForest;
  if (forest) {
    if (forest.circular) {
      const seedNear = forest.seedNear ?? forest.near;
      const seedFar = forest.seedFar ?? forest.far;
      const clearOfStarts = (x: number, y: number) =>
        starts.every(s => Math.hypot(x + 0.5 - s.x, y + 0.5 - s.y) >= forest.near);
      const inSeedRing = (x: number, y: number) => {
        const d = Math.hypot(x + 0.5 - start.x, y + 0.5 - start.y);
        return x < halfWidth - 1 && d >= seedNear && d <= seedFar && clearOfStarts(x, y);
      };
      const inWoodBand = (x: number, y: number) =>
        x < halfWidth - 1 && Math.hypot(x + 0.5 - start.x, y + 0.5 - start.y) <= forest.far && clearOfStarts(x, y);
      const playerSeeds = pickSeeds(
        candidateOrder(ctx, start, seedFar), forest.groups, forest.groupSpacing,
        (x, y) => inSeedRing(x, y) && freeBoth(x, y) && onDryLand(x, y));
      growClumps(ctx, mask, playerSeeds, forest.tiles * forest.groups,
        (x, y) => freeBoth(x, y) && onDryLand(x, y) && inWoodBand(x, y));
    } else {
      const playerSeeds = pickSeeds(
        candidateOrder(ctx, start, forest.far), forest.groups, forest.groupSpacing,
        (x, y) => !tooClose(starts, x, y, forest.near) && freeBoth(x, y) && onDryLand(x, y));
      growClumps(ctx, mask, playerSeeds, forest.tiles * forest.groups,
        (x, y) => freeBoth(x, y) && onDryLand(x, y) && !tooClose(starts, x, y, forest.near));
    }
  }

  const neutral = descriptor.neutral;
  const outsidePlayerClearing = (x: number, y: number): boolean =>
    !arabiaV5 || starts.every(s => Math.hypot(x + 0.5 - s.x, y + 0.5 - s.y) >= 12);
  const inHalf = (x: number, y: number): boolean =>
    x < halfWidth && freeBoth(x, y) && onDryLand(x, y) && outsidePlayerClearing(x, y)
    && startField[y * ctx.width + x] <= randInt(ctx.rng, 100);
  if (neutral) {
    const separation = Math.floor(2 * Math.sqrt(neutral.forest.tiles / neutral.forest.clumps));
    const neutralSeeds = pickSeeds(
      candidateOrderBox(ctx, 0, 0, halfWidth - 1, ctx.height - 1),
      neutral.forest.clumps, separation,
      (x, y) => !mask[y * ctx.width + x] && inHalf(x, y));
    growClumps(ctx, mask, neutralSeeds, neutral.forest.tiles, inHalf);
  }

  cleanMask(mask, ctx.width, ctx.height, (x, y) => freeBoth(x, y) && onDryLand(x, y) && outsidePlayerClearing(x, y));

  if (forestV4) detailBlackForest(ctx, mask, terrain, reserved, starts, mirror, forestPonds);

  // Ponds, carved out of the woods before the trees go in. They decide play
  // -- a pond is ground nothing walks on and a wood with fewer trees -- so
  // they are mirrored like the wood, and they draw from their own stream
  // derived from the match seed rather than from the board's: a pond must
  // not move a sheep, and a stream of their own keeps every board dealt
  // before ponds existed dealing the same objects.
  if (descriptor.ponds && !descriptor.baked) {
    const pondStream = { seed: seedFrom(ctx.rng.seed ^ 0x90_4d) };
    const roll = randInt(pondStream, 100);
    let level = descriptor.ponds.levels[0];
    for (let at = 0, sum = 0; at < descriptor.ponds.levels.length; at++) {
      sum += descriptor.ponds.levels[at].chance;
      if (roll < sum) { level = descriptor.ponds.levels[at]; break; }
    }
    // `set_scale_by_size` / `set_scale_by_groups`: the script's numbers are
    // for a 100x100 board and scale with the area; and they are for the
    // whole map, so the scanning half grows half and the mirror does the rest.
    const scale = (ctx.width * ctx.height) / 10_000;
    const tiles = Math.round(level.tiles * scale / 2);
    const clumps = Math.max(tiles > 0 ? 1 : 0, Math.round(level.clumps * scale / 2));
    // `spacing_to_other_terrain_types 1`: a pond tile is a wood tile whose
    // every neighbour is wood, so the water never touches open ground and
    // the trees ring it.
    const woodDepth = descriptor.ponds.woodDepth ?? 1;
    const deepInWood = (x: number, y: number): boolean => {
      if (x >= halfWidth || !mask[y * ctx.width + x]) return false;
      for (let dy = -woodDepth; dy <= woodDepth; dy++) {
        for (let dx = -woodDepth; dx <= woodDepth; dx++) {
          const nx = x + dx;
          const ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= ctx.width || ny >= ctx.height) return false;
          if (!mask[ny * ctx.width + nx]) return false;
        }
      }
      return true;
    };
    const pondCtx: MapgenContext = { ...ctx, rng: pondStream };
    const water = new Uint8Array(ctx.width * ctx.height);
    if (tiles > 0) {
      const minPocket = woodDepth > 1 ? Math.ceil(tiles / clumps) : 1;
      const fitsQuota = (sx: number, sy: number): boolean => {
        if (!deepInWood(sx, sy)) return false;
        if (minPocket <= 1) return true;
        const queue = [sy * ctx.width + sx];
        const visited = new Set<number>(queue);
        for (let i = 0; i < queue.length && visited.size < minPocket; i++) {
          const cx = queue[i] % ctx.width, cy = Math.floor(queue[i] / ctx.width);
          for (const [dx, dy] of STEPS) {
            const nx = cx + dx, ny = cy + dy, next = ny * ctx.width + nx;
            if (!visited.has(next) && deepInWood(nx, ny)) { visited.add(next); queue.push(next); }
          }
        }
        return visited.size >= minPocket;
      };
      const seeds = pickSeeds(
        candidateOrderBox(pondCtx, 0, 0, halfWidth - 1, ctx.height - 1), clumps,
        Math.floor(2 * Math.sqrt(tiles / clumps)), fitsQuota);
      growClumps(pondCtx, water, seeds, tiles, deepInWood);
    }
    for (let tile = 0; tile < water.length; tile++) {
      if (!water[tile]) continue;
      mask[tile] = 0;
      reserved[tile] = 1;
      terrain[tile] = TERRAIN_WATER;
      const other = mirror(tileCentre(tile % ctx.width, Math.floor(tile / ctx.width)));
      const mirrored = Math.floor(other.y) * ctx.width + Math.floor(other.x);
      mask[mirrored] = 0;
      reserved[mirrored] = 1;
      terrain[mirrored] = TERRAIN_WATER;
    }
  }

  if (!descriptor.baked && descriptor.hills) {
    generateHills(relief, descriptor.hills, elevation, terrain, mask, starts, mirror, false, arabiaV5 || forestV5);
  }

  // The script's water masking: the sea keeps its base terrain as a rim
  // along every coast and turns to medium water beyond it. The include
  // grows it as clumps at land percentages well over what the water can
  // hold, so the rule is what it converges on; a pocket of sea too narrow
  // to seed is the one thing that could differ.
  if (descriptor.waterMasking) maskWater(terrain, ctx.width, ctx.height, descriptor.waterMasking.rim);

  // The engine's beach: once the water is laid, every land tile with open
  // water among its eight neighbours becomes Beach -- the one tile of sand
  // between the sea and the grass on every reference map. It applies to a
  // survey board too: a river bank is a bank. Beach carries no trees and
  // takes no object, so a wood tile that became shore is struck from the
  // mask before anything is planted (a survey's trees are its own).
  beachify(terrain, ctx.width, ctx.height);
  for (let tile = 0; tile < terrain.length; tile++) {
    if (terrain[tile] !== TERRAIN_BEACH) continue;
    mask[tile] = 0;
    reserved[tile] = 1;
  }
  // The survey's own water: like the beach it takes no object, and unlike the
  // beach the engine never paints it for us -- the baked ground stays as it
  // was surveyed (#328). Grown boards deal their water themselves and keep
  // their own reservation rules, so this stays scoped to the baked ground.
  if (descriptor.baked) {
    surveyWater = new Uint8Array(terrain.length);
    for (let tile = 0; tile < terrain.length; tile++) {
      if (isOpenWater(terrain[tile])) surveyWater[tile] = 1;
    }
  }
  // Removing trees for a pond's beach can open a diagonal squeeze. Close
  // its dry corner, never plant on the beach itself.
  for (let y = 0; y < ctx.height - 1; y++) for (let x = 0; x < halfWidth - 1; x++) {
    const a = y * ctx.width + x, b = a + 1, c = a + ctx.width, d = c + 1;
    const open = mask[a] && mask[d] && !mask[b] && !mask[c] ? [b, c]
      : mask[b] && mask[c] && !mask[a] && !mask[d] ? [a, d] : [];
    for (const tile of open) {
      const nx = tile % ctx.width, ny = Math.floor(tile / ctx.width);
      if (!freeBoth(nx, ny) || !onDryLand(nx, ny)) continue;
      mask[tile] = 1;
      break;
    }
  }

  // Each mask tile is planted here and again at its mirror, so a tile that is
  // *itself* the mirror of another mask tile would take two trees on one
  // square. `cleanMask` mends pinholes without regard for which half it is in,
  // which is how a tile on the far side of the centre line got into the mask
  // at all; rather than constrain the mend and leave a pinhole at the seam,
  // the planting refuses to fill a square twice.
  if (!ctx.beforeObjects) spatial.warmOpen(mask);
  const planted = new Set<number>();
  const plant = (at: Point): void => {
    const tile = Math.floor(at.y) * ctx.width + Math.floor(at.x);
    if (planted.has(tile)) return;
    planted.add(tile);
    ctx.place('tree', at);
  };
  for (let tile = 0; tile < mask.length; tile++) {
    if (!mask[tile]) continue;
    const here = tileCentre(tile % ctx.width, Math.floor(tile / ctx.width));
    plant(here);
    plant(mirror(here));
    const forestTerrain = forestV4 && [10, 19, 89].includes(terrain[tile])
      ? terrain[tile] : biome?.forest ?? TERRAIN_FOREST;
    terrain[tile] = forestTerrain;
    const other = mirror(here);
    terrain[Math.floor(other.y) * ctx.width + Math.floor(other.x)] = forestTerrain;
  }

  // The dressing goes on once the woods are down, so a pass that paints over
  // forest has forest to paint over.
  if (biome) paintBiome(ctx, terrain, biome, dressing);

  // Lone trees over the open ground, the classic thirty oaks at map scale. A
  // straggler keeps two clear tiles from every other tree: one tile of gap
  // beside a wood reads as a pinhole and walks like one, and the engine's
  // cleaner only mends terrain, never objects.
  const nearTree = (x: number, y: number): boolean => {
    for (let dy = -2; dy <= 2; dy++) {
      for (let dx = -2; dx <= 2; dx++) {
        const nx = x + dx;
        const ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= ctx.width || ny >= ctx.height) continue;
        if (mask[ny * ctx.width + nx]) return true;
      }
    }
    return false;
  };
  let stragglers = 0;
  if (forestV4 || arabiaV5) {
    // includes/stragglers.inc: five/player, min distance5, find_closest,
    // spacing4 and forest avoidance2. Tile shuffle ties use the board RNG.
    const order = sortByStartDistance(candidateOrder(ctx, start, 12), ctx.width, start);
    const chosen: Point[] = [];
    for (const tile of order) {
      if (chosen.length === 5) break;
      const x = tile % ctx.width, y = Math.floor(tile / ctx.width), here = tileCentre(x, y);
      const minClear = arabiaV5
        ? starts.every(s => Math.hypot(here.x - s.x, here.y - s.y) >= 5) && x < halfWidth - 1
        : !tooClose(starts, x, y, 5);
      if (!minClear || nearTree(x, y) || !freeBoth(x, y)
        || chosen.some(p => Math.hypot(p.x - here.x, p.y - here.y) < 4)) continue;
      chosen.push(here);
      mask[tile] = 1;
      ctx.place('tree', here); ctx.place('tree', mirror(here));
    }
    // Exhaustion leaves the same number of legal stragglers on each side;
    // never relax spacing or discard a playable board for a missing pair.
  }
  for (const tile of neutral ? candidateOrderBox(ctx, 0, 0, halfWidth - 1, ctx.height - 1) : []) {
    if (stragglers >= neutral!.stragglers) break;
    const x = tile % ctx.width;
    const y = Math.floor(tile / ctx.width);
    if (mask[tile] || nearTree(x, y) || !inHalf(x, y)) continue;
    mask[tile] = 1; // so the next straggler keeps its distance too
    const here = tileCentre(x, y);
    ctx.place('tree', here);
    ctx.place('tree', mirror(here));
    // No litter of its own: `stragglers_neutral.inc` names no terrain to
    // place on, so a lone tree stands on whatever the dressing dealt there
    // -- a litter patch if one happens to lie under it, grass if not.
    stragglers++;
  }

  // The opening objects, one candidate scan per line.
  ctx.beforeObjects?.({ terrain, elevation, landIds });
  const primaryDeposits: Point[] = [];
  const allDeposits: Point[] = [];
  for (const spec of descriptor.opening) {
    const order = candidateOrderForSpec(ctx, start, spec);
    const excluded = new Uint8Array(ctx.width * ctx.height);
    let groupsLeft = spec.groups ?? 1;
    for (const tile of order) {
      if (groupsLeft <= 0) break;
      if (excluded[tile]) continue;
      const x = tile % ctx.width;
      const y = Math.floor(tile / ctx.width);
      const here = tileCentre(x, y);
      if (spec.circular) {
        const d = Math.hypot(here.x - start.x, here.y - start.y);
        if (x >= halfWidth - 1 || d < spec.near || d > spec.far) continue;
        if (starts.some(s => Math.hypot(here.x - s.x, here.y - s.y) < spec.near)) continue;
      } else if (tooClose(starts, x, y, spec.near)) {
        continue;
      }
      if (spec.primarySpacing && primaryDeposits.some(p => Math.hypot(here.x - p.x, here.y - p.y) < spec.primarySpacing!)) continue;
      if (spec.depositSpacing && allDeposits.some(p => Math.hypot(here.x - p.x, here.y - p.y) < spec.depositSpacing!)) continue;
      if (!freeBoth(x, y)) continue;
      if (spec.circular) {
        const group: Point[] = [];
        const stage = { ...ctx, place: (_: NodeKind | AnimalKind, p: Point) => group.push(p) };
        // memberNear holds every staged member off every start, not just the
        // scanned seed tile; the mirrored copy inherits the same clearance
        // because the starts and the placement are mirrored together.
        const memberClear = (gx: number, gy: number) => !spec.memberNear
          || starts.every(s => Math.hypot(gx + 0.5 - s.x, gy + 0.5 - s.y) >= spec.memberNear!);
        const eligible = (gx: number, gy: number) => gx < halfWidth - 1 && freeBoth(gx, gy) && memberClear(gx, gy);
        const place = spec.grouping === 'tight' ? placeTight : placeLoose;
        if (place(stage, spec, x, y, eligible, undefined) !== spec.count) continue;
        for (const p of group) {
          ctx.place(spec.kind, p);
          ctx.place(spec.kind, mirror(p));
        }
        groupsLeft--;
        if (spec.primarySpacing) { primaryDeposits.push(here); allDeposits.push(here); }
        else if (spec.depositSpacing) allDeposits.push(here);
        excludeCircular(excluded, ctx.width, x, y, spec.groupSpacing ?? 0);
      } else {
        const placed = spec.grouping === 'tight'
          ? placeTight(ctx, spec, x, y, freeBoth, mirror)
          : placeLoose(ctx, spec, x, y, freeBoth, mirror);
        if (placed) {
          groupsLeft--;
          excludeAround(excluded, ctx.width, x, y, spec.groupSpacing ?? 0);
        }
      }
    }
  }

  // Bonus resources belong to their source land IDs, never the nearest home.
  for (const spec of descriptor.resourceIslets ?? []) {
    const free = (x: number, y: number) => landIds[y * ctx.width + x] === spec.landId
      && terrain[y * ctx.width + x] !== TERRAIN_BEACH && ctx.free(tileCentre(x, y));
    let groups = spec.groups;
    for (const tile of candidateOrderBox(isletCtx, 0, 0, ctx.width - 1, ctx.height - 1)) {
      if (!groups) break;
      const x = tile % ctx.width, y = Math.floor(tile / ctx.width);
      if (!free(x, y)) continue;
      // The existing group primitive mirrors; an islet is a single named land.
      const group: Point[] = [];
      const queue = [{ x, y }], seen = new Set<number>();
      for (let at = 0; at < queue.length && group.length < spec.count; at++) {
        const p = queue[at], i = p.y * ctx.width + p.x;
        if (seen.has(i)) continue;
        seen.add(i);
        if (Math.max(Math.abs(p.x - x), Math.abs(p.y - y)) > spec.spread || !free(p.x, p.y)) continue;
        group.push(tileCentre(p.x, p.y));
        for (const [dx, dy] of STEPS) queue.push({ x: p.x + dx, y: p.y + dy });
      }
      if (group.length !== spec.count) continue;
      for (const p of group) ctx.place(spec.resource as NodeKind, p);
      groups--;
    }
    if (groups) throw new Error(`resource groups do not fit land ${spec.landId}`);
  }

  // The fish, last of all and from their own stream, so a board dealt before
  // there were fish keeps every sheep where it was. GNR_STANDARDFISH places
  // global Gaia objects, not per-player pairs: a resource-islet coast must not
  // depend on there also being a beach at its reflection.
  if (descriptor.fish) {
    const fishCtx: MapgenContext = { ...ctx, rng: { seed: seedFrom(ctx.rng.seed ^ 0xf15_4) } };
    const scale = (ctx.width * ctx.height) / 10_000;
    const fishActorArea = new Uint8Array(terrain.length);
    const dealFish = (kind: NodeKind, count: number, spacing: number, ok: (tile: number) => boolean) => {
      const sides = (ctx.nodes ?? FALLBACK_RULES.nodes)[kind].placementSideTerrain;
      const sideAllows = (x: number, y: number): boolean => !sides?.length || [-1, 0, 1].some(dy =>
        [-1, 0, 1].some(dx => (dx !== 0 || dy !== 0)
          && x + dx >= 0 && x + dx < ctx.width && y + dy >= 0 && y + dy < ctx.height
          && sides.includes(terrain[(y + dy) * ctx.width + x + dx])));
      let order = candidateOrderBox(fishCtx, 0, 0, ctx.width - 1, ctx.height - 1);
      if (forestV4) {
        // Select the home-facing bank first. This is a supported-placement
        // constraint, not a new fishing rule: the source's arbitrary shore
        // scan can put the first fish on the far bank of an irregular pond.
        order = sortByStartDistance(order, ctx.width, start);
      }
      // The spacing is kept as a mask of tiles too close to one already
      // placed: filtering the candidate list under a `for...of` would leave
      // the iteration on the unfiltered array.
      const tooNear = new Uint8Array(ctx.width * ctx.height);
      let left = count;
      for (const tile of order) {
        if (left <= 0) break;
        if (forestV4 && (tile % ctx.width >= halfWidth || fishActorArea[tile])) continue;
        if (tooNear[tile] || !OPEN_WATER.has(terrain[tile]) || !ok(tile)) continue;
        const x = tile % ctx.width;
        const y = Math.floor(tile / ctx.width);
        const here = tileCentre(x, y);
        // Our villagers cannot cast across a diagonal-only bank. Keep v4's
        // supported shore-fish subset on a cardinal shore, without changing
        // the frozen Islands placement or inferring new gathering mechanics.
        if (forestV4 && !STEPS.some(([dx, dy]) => {
          const nx = x + dx, ny = y + dy;
          return nx >= 0 && ny >= 0 && nx < ctx.width && ny < ctx.height
            && !OPEN_WATER.has(terrain[ny * ctx.width + nx]);
        })) continue;
        if (!sideAllows(x, y) || !ctx.free(here) || (forestV4 && !ctx.free(mirror(here)))) continue;
        ctx.place(kind, here);
        if (forestV4) {
          ctx.place(kind, mirror(here));
          // Source actor_area1200 radius2 persists across the two passes.
          excludeAround(fishActorArea, ctx.width, x, y, 3);
        }
        for (let dy = 1 - spacing; dy < spacing; dy++) {
          for (let dx = 1 - spacing; dx < spacing; dx++) {
            const nx = x + dx;
            const ny = y + dy;
            if (nx >= 0 && ny >= 0 && nx < ctx.width && ny < ctx.height) tooNear[ny * ctx.width + nx] = 1;
          }
        }
        left--;
      }
    };
    for (let pass = 0; pass < (descriptor.fish.shore.passes ?? 1); pass++) {
      dealFish('shore-fish', descriptor.fish.shore.tiles ?? Infinity, descriptor.fish.shore.spacing, () => true);
    }
    for (const school of descriptor.fish.deep) {
      // The guide defines this as clearance from other zones, not a maximum
      // distance FROM land. Keep the existing full-square stencil (an adapter,
      // not calibrated native zone rasterization) and legacy candidate order.
      const coast = nearNonWater(terrain, ctx.width, ctx.height, school.zoneDistance);
      // F_seasons.inc PH_DESERT uses dorado455 for FISH_A; spring and
      // Mediterranean use salmon456. Borrowed Nearctic dressing uses spring's
      // pair until Islands has its native season roll (ledger).
      const kind = biome?.name === 'PALAEARCTIC_MIDDLE_EAST_DESERT'
        ? school.desertKind ?? school.kind : school.kind;
      dealFish(kind, Math.round(school.tiles * scale), school.spacing,
        tile => coast[tile] === (ctx.mapgenVersion === 2 ? 0 : 1));
    }
  }

  return { terrain, elevation, landIds };
}

/**
 * Shortest-path forest route tiles between `from` and `to` using source
 * connection costs (base forest 6, variant A 8, variant B 6, spawn 1).
 * Pure function of `terrain`: consumes zero RNG and mutates nothing.
 */
function findForestRouteTiles(
  width: number, height: number, terrain: readonly number[], from: number, to: number,
): number[] {
  const area = terrain.length;
  const distance = new Float64Array(area).fill(Infinity);
  const parent = new Int32Array(area).fill(-1);
  const queue = new Frontier();
  distance[from] = 0;
  queue.push(from % width, Math.floor(from / width), 0);
  // Both bounded starts are inside this connected rectangle. Every interior
  // tile has finite cost (including forest), so the goal is always reached.
  while (queue.size) {
    const p = queue.pop()!, tile = p.y * width + p.x;
    if (p.cost !== distance[tile]) continue;
    if (tile === to) break;
    for (const [dx, dy] of STEPS) {
      const x = p.x + dx, y = p.y + dy;
      if (x < 1 || x >= width - 1 || y < 2 || y >= height - 2) continue;
      const next = y * width + x;
      const cost = p.cost + ([10, 19, 89].includes(terrain[next]) ? terrain[next] === 19 ? 8 : 6 : 1);
      if (cost >= distance[next]) continue;
      distance[next] = cost; parent[next] = tile; queue.push(x, y, cost);
    }
  }
  const route: number[] = [];
  for (let tile = to; tile !== -1; tile = parent[tile]) route.push(tile);
  return route;
}

/** Stamp a 3-wide road brush along `route` onto `terrain`, `forest`, and `reserved`. */
function stampForestRoute(
  width: number, height: number, terrain: number[], forest: Uint8Array, reserved: Uint8Array,
  route: readonly number[], reflect?: (tile: number) => number,
): void {
  for (const tile of route) {
    const x = tile % width, y = Math.floor(tile / width);
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const nx = x + dx, ny = y + dy;
      if (nx < 0 || nx >= width || ny < 0 || ny >= height) continue;
      const at = ny * width + nx;
      for (const i of reflect ? [at, reflect(at)] : [at]) {
        if (forest[i] || [10, 19, 89].includes(terrain[i])) terrain[i] = 5;
        forest[i] = 0; reserved[i] = 1;
      }
    }
  }
}

/**
 * The cheapest forest route between two start tiles, cleared three wide so
 * no Town Center sits trapped behind the wood. Source connection costs: base
 * forest 6, variant A 8, variant B 6, spawn 1. The two-player board passes
 * its `reflect` so both equal-cost halves are reserved when tie-breaking
 * picks an asymmetric one; an army board (#374) passes none and keeps the
 * route alone. No RNG is consumed: the carve is a pure function of the
 * terrain it is handed.
 */
function carveForestRoute(
  ctx: MapgenContext, terrain: number[], forest: Uint8Array, reserved: Uint8Array,
  from: number, to: number, reflect?: (tile: number) => number,
): void {
  const route = findForestRouteTiles(ctx.width, ctx.height, terrain, from, to);
  stampForestRoute(ctx.width, ctx.height, terrain, forest, reserved, route, reflect);
}

/** v4's supported Black Forest passes. Work on the scanning half and reflect
 * every change. Native RMS has independent lands; exact mirroring and the
 * four-neighbour shortest-path rasterizer are our existing fairness adapter,
 * not a claim of byte-identical native generation. */
function detailBlackForest(
  ctx: MapgenContext, forest: Uint8Array, terrain: number[], reserved: Uint8Array,
  starts: Point[], mirror: (p: Point) => Point, ponds: boolean,
): void {
  const half = Math.floor(ctx.width / 2), area = terrain.length;
  const local = { ...ctx, rng: { seed: seedFrom(ctx.rng.seed ^ 0xbf004) } };
  const reflect = (tile: number) => {
    const p = mirror(tileCentre(tile % ctx.width, Math.floor(tile / ctx.width)));
    return Math.floor(p.y) * ctx.width + Math.floor(p.x);
  };
  for (let y = 0; y < ctx.height; y++) for (let x = 0; x < half; x++) {
    const tile = y * ctx.width + x;
    terrain[tile] = terrain[reflect(tile)] = forest[tile] ? 10 : 0;
  }
  // RMS terrain passes939–984. Counts scale with groups; percentages apply
  // to the eligible terrain, as in the existing growth adapter. No Arabia pass.
  for (const [paint, over, percent, clumps, clumping] of [
    [19, 10, 10, 48, 20], [89, 10, 4, 64, 20], [19, 10, 2, 256, 20],
    [5, 0, 8, 32, -10], [100, 0, 4, 24, 20], [3, 0, 4, 24, 20],
  ]) {
    const order = candidateOrderBox(local, 0, 0, half - 1, ctx.height - 1, { grid: terrain, over });
    const seeds = order.slice(0, Math.max(1, Math.round(clumps * area / 10_000 / 2)))
      .map(tile => ({ x: tile % ctx.width, y: Math.floor(tile / ctx.width) }));
    const paintMask = new Uint8Array(area);
    growClumps(local, paintMask, seeds, Math.round(order.length * percent / 100),
      (x, y) => x < half && terrain[y * ctx.width + x] === over, clumping);
    for (let tile = 0; tile < area; tile++) {
      if (paintMask[tile]) terrain[tile] = terrain[reflect(tile)] = paint;
    }
  }

  // Source connection costs: base forest6, variantA8, variantB6, spawn1.
  // Find the whole route: with rotated starts a half-route to an arbitrary
  // seam tile would no longer meet its partner. Reflection reserves both
  // equal-cost paths if tie-breaking chooses an asymmetric one.
  const from = Math.floor(starts[0].y) * ctx.width + Math.floor(starts[0].x);
  const to = Math.floor(starts[1].y) * ctx.width + Math.floor(starts[1].x);
  carveForestRoute(ctx, terrain, forest, reserved, from, to, reflect);

  // RMS50% POND_GENERATION, one48-tile clump per player, avoidance14,
  // inner distance26 and spacing1. Its placeholder/avoidance painting is
  // represented by this bounded clearing band, not Arabia's forest ponds.
  if (!ponds) return;
  const { avoidance, distance: outer, tiles: quota } = BLACK_FOREST_V4.clearingPond!;
  const onClearing = (x: number, y: number): boolean => {
    if (x < 2 || x >= half - 2 || y < 2 || y >= ctx.height - 2) return false;
    if (tooClose(starts, x, y, avoidance) || !tooClose(starts, x, y, outer)) return false;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const tile = (y + dy) * ctx.width + x + dx;
      if (forest[tile] || reserved[tile]) return false;
    }
    return true;
  };
  // Prefer the inner part of the source14–26 band, retaining shuffled ties:
  // a useful pond should not require a walk around its far bank to get food.
  const pondOrder = sortByStartDistance(
    candidateOrderBox(local, 2, 2, half - 3, ctx.height - 3), ctx.width, starts[0]);
  // The crossing and the start exclusion can split the band into pockets
  // (seed 46). A clump grows cardinally; skip entire undersized components
  // before spending any growth draws, not the pond or its tile quota.
  const seen = new Uint8Array(area);
  const seed = pondOrder.find(tile => {
    if (seen[tile] || !onClearing(tile % ctx.width, Math.floor(tile / ctx.width))) return false;
    const component = [tile];
    seen[tile] = 1;
    for (let i = 0; i < component.length; i++) {
      const x = component[i] % ctx.width, y = Math.floor(component[i] / ctx.width);
      for (const [dx, dy] of STEPS) {
        const next = (y + dy) * ctx.width + x + dx;
        if (seen[next] || !onClearing(x + dx, y + dy)) continue;
        seen[next] = 1;
        if (component.push(next) === quota) return true;
      }
    }
    return false;
  });
  // The pond is optional. Commit both halves only after a full clump fits:
  // no partial water, stranded fish, or changes to the shared RNG on failure.
  if (seed === undefined) return;
  const water = new Uint8Array(area);
  const count = growClumps(local, water,
    [{ x: seed % ctx.width, y: Math.floor(seed / ctx.width) }], quota, onClearing, 15);
  if (count !== quota) return;
  // As with woods, clean the grown terrain before object placement. Otherwise
  // a single dry pinhole inside the pond can masquerade as a fishable bank.
  cleanMask(water, ctx.width, ctx.height, onClearing);
  for (let tile = 0; tile < area; tile++) if (water[tile]) {
    for (const i of [tile, reflect(tile)]) {
      terrain[i] = TERRAIN_WATER; reserved[i] = 1; forest[i] = 0;
    }
  }
}

/** Cost-grown hill footprints, then inward terraces with at most one level
 * between eight-neighbours. This is an explicit approximation of RMS elevation
 * growth/cleaning, not a reproduction of the closed engine (ledger #134).
 * Mirroring preserves the paired-match layout; hills use their own RNG stream. */
function generateHills(
  ctx: MapgenContext, passes: NonNullable<MapDescriptor['hills']>, elevation: number[],
  terrain: number[], forest: Uint8Array, starts: Point[], mirror: (p: Point) => Point,
  wholeBoard = false, flatWaterSkirt = false,
): void {
  const half = wholeBoard ? ctx.width : Math.floor(ctx.width / 2);
  const scale = ctx.width * ctx.height / 10_000;
  const touchesWater = (x: number, y: number): boolean => {
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const nx = x + dx, ny = y + dy;
      if (nx >= 0 && ny >= 0 && nx < ctx.width && ny < ctx.height && OPEN_WATER.has(terrain[ny * ctx.width + nx])) {
        return true;
      }
    }
    return false;
  };
  for (const pass of passes) {
    const roll = randInt(ctx.rng, 100);
    let sum = 0;
    const level = pass.levels.find(entry => (sum += entry.chance) > roll) ?? pass.levels[0];
    const tiles = Math.round(level.tiles * scale / (wholeBoard ? 1 : 2));
    if (!tiles) continue;
    const count = Math.max(1, Math.round(level.clumps * scale / (wholeBoard ? 1 : 2)));
    const ok = (x: number, y: number): boolean => {
      if (x < 0 || y < 0 || x >= half || y >= ctx.height) return false;
      const tile = y * ctx.width + x;
      // Keep the starting TC and immediate opening flat; cliffs are not inferred
      // from a height difference, and no arbitrary slope movement cost is added.
      if ((flatWaterSkirt ? touchesWater(x, y) : OPEN_WATER.has(terrain[tile])) || tooClose(starts, x, y, 4)) return false;
      return pass.ground === 'land' || (pass.ground === 'forest') === Boolean(forest[tile]);
    };
    const seeds: { x: number; y: number }[] = [];
    const separation = Math.floor(2 * Math.sqrt(tiles / count));
    const excluded = new Uint8Array(elevation.length);
    for (const tile of candidateOrderBox(ctx, 0, 0, half - 1, ctx.height - 1)) {
      if (excluded[tile]) continue;
      const x = tile % ctx.width, y = Math.floor(tile / ctx.width);
      if (!ok(x, y)) continue;
      seeds.push({ x, y });
      excludeAround(excluded, ctx.width, x, y, separation);
      if (seeds.length === count) break;
    }
    let layer = new Uint8Array(elevation.length);
    growClumps(ctx, layer, seeds, tiles, ok);
    // Reflect before terracing, so the symmetry seam is not a valley.
    for (let y = 0; y < ctx.height; y++) for (let x = 0; x < half; x++) {
      if (!layer[y * ctx.width + x]) continue;
      const other = mirror(tileCentre(x, y));
      layer[Math.floor(other.y) * ctx.width + Math.floor(other.x)] = 1;
    }
    const width = ctx.width, height = ctx.height;
    for (let rise = 1; rise <= level.rise; rise++) {
      const inner = new Uint8Array(layer.length);
      for (let y = 0; y < height; y++) {
        const row = y * width;
        const innerY = y > 0 && y < height - 1;
        for (let x = 0; x < width; x++) {
          const tile = row + x;
          if (!layer[tile]) continue;
          if (rise > elevation[tile]) elevation[tile] = rise;
          if (innerY && x > 0 && x < width - 1
            && layer[tile - width - 1] && layer[tile - width] && layer[tile - width + 1]
            && layer[tile - 1] && layer[tile + 1]
            && layer[tile + width - 1] && layer[tile + width] && layer[tile + width + 1]) {
            inner[tile] = 1;
          }
        }
      }
      layer = inner;
    }
  }
}

/**
 * Paint Beach on every land tile touching open water (eight neighbours),
 * in place. Shallows and beach itself are not land for this purpose and do
 * not become beach again; the sea keeps its own tiles.
 */
export function beachify(terrain: number[], width: number, height: number): void {
  const shore: number[] = [];
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const here = terrain[y * width + x];
      if (OPEN_WATER.has(here) || here === TERRAIN_BEACH || here === 4 || here === 59) continue;
      let wet = false;
      for (let dy = -1; dy <= 1 && !wet; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx;
          const ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
          if (OPEN_WATER.has(terrain[ny * width + nx])) { wet = true; break; }
        }
      }
      if (wet) shore.push(y * width + x);
    }
  }
  for (const tile of shore) terrain[tile] = TERRAIN_BEACH;
}

const BAKED_ROAD_TERRAIN = 24;

/**
 * Connect fragmented river channels on surveyed baked maps (#435): converts
 * narrow 1–2 tile non-water dividing strips / road bridges between open-water
 * components and 2×2 diagonal pinches into `TERRAIN_SHALLOWS` (4) before
 * `beachify` so ships sail continuously along the waterway while land armies
 * still march across the same crossings.
 */
function connectBakedWaterways(terrain: number[], width: number, height: number): void {
  const area = width * height;
  const maxGap = 2;
  const minWaterway = 15;
  const queue = new Int32Array(area);
  const labelWater = (includeShallows: boolean): { comp: Int32Array; sizes: number[] } => {
    const comp = new Int32Array(area);
    const sizes = [0];
    const isWet = (id: number) => OPEN_WATER.has(id) || (includeShallows && id === TERRAIN_SHALLOWS);
    let cid = 0;
    for (let start = 0; start < area; start++) {
      if (comp[start] !== 0 || !isWet(terrain[start])) continue;
      cid++;
      let head = 0;
      let tail = 0;
      queue[tail++] = start;
      comp[start] = cid;
      while (head < tail) {
        const cur = queue[head++];
        const cx = cur % width;
        const cy = (cur - cx) / width;
        if (cx > 0 && comp[cur - 1] === 0 && isWet(terrain[cur - 1])) { comp[cur - 1] = cid; queue[tail++] = cur - 1; }
        if (cx + 1 < width && comp[cur + 1] === 0 && isWet(terrain[cur + 1])) { comp[cur + 1] = cid; queue[tail++] = cur + 1; }
        if (cy > 0 && comp[cur - width] === 0 && isWet(terrain[cur - width])) { comp[cur - width] = cid; queue[tail++] = cur - width; }
        if (cy + 1 < height && comp[cur + width] === 0 && isWet(terrain[cur + width])) { comp[cur + width] = cid; queue[tail++] = cur + width; }
      }
      sizes.push(tail);
    }
    return { comp, sizes };
  };

  const { comp, sizes } = labelWater(false);
  const bridge = new Uint8Array(area);
  const axes: readonly [number, number][] = [[1, 0], [0, 1], [1, 1], [1, -1]];
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const tile = row + x;
      const id = terrain[tile];
      if (OPEN_WATER.has(id) || id === TERRAIN_SHALLOWS) continue;
      const isRoad = id === BAKED_ROAD_TERRAIN;
      for (const [dx, dy] of axes) {
        let bDist = 0, bComp = 0;
        for (let k = 1; k <= maxGap; k++) {
          const nx = x - dx * k, ny = y - dy * k;
          if (nx < 0 || ny < 0 || nx >= width || ny >= height) break;
          const nt = ny * width + nx;
          if (OPEN_WATER.has(terrain[nt])) { bDist = k; bComp = comp[nt]; break; }
        }
        if (!bDist || sizes[bComp] < minWaterway) continue;
        let fDist = 0, fComp = 0;
        for (let k = 1; k <= maxGap; k++) {
          const nx = x + dx * k, ny = y + dy * k;
          if (nx < 0 || ny < 0 || nx >= width || ny >= height) break;
          const nt = ny * width + nx;
          if (OPEN_WATER.has(terrain[nt])) { fDist = k; fComp = comp[nt]; break; }
        }
        if (!fDist || sizes[fComp] < minWaterway) continue;
        if (bDist + fDist - 1 <= maxGap && (bComp !== fComp || isRoad)) {
          bridge[tile] = 1;
          break;
        }
      }
    }
  }
  for (let tile = 0; tile < area; tile++) {
    if (bridge[tile]) terrain[tile] = TERRAIN_SHALLOWS;
  }

  // Close 2x2 diagonal corner-cutting squeezes on navigable channels so
  // 4-connected ship pathing never snags at diagonal river bends.
  const { comp: navComp, sizes: navSizes } = labelWater(true);
  const isNav = (id: number) => OPEN_WATER.has(id) || id === TERRAIN_SHALLOWS;
  const pickDryCorner = (t1: number, t2: number): number => {
    const score = (id: number) => (id === BAKED_ROAD_TERRAIN ? 0 : id === TERRAIN_GRASS ? 1 : 2);
    return score(terrain[t1]) <= score(terrain[t2]) ? t1 : t2;
  };
  for (let y = 0; y < height - 1; y++) {
    const row = y * width;
    for (let x = 0; x < width - 1; x++) {
      const a = row + x, b = a + 1, c = a + width, d = c + 1;
      const wa = isNav(terrain[a]), wb = isNav(terrain[b]);
      const wc = isNav(terrain[c]), wd = isNav(terrain[d]);
      if (wa && wd && !wb && !wc && (navSizes[navComp[a]] >= minWaterway || navSizes[navComp[d]] >= minWaterway)) {
        terrain[pickDryCorner(b, c)] = TERRAIN_SHALLOWS;
      } else if (wb && wc && !wa && !wd && (navSizes[navComp[b]] >= minWaterway || navSizes[navComp[c]] >= minWaterway)) {
        terrain[pickDryCorner(a, d)] = TERRAIN_SHALLOWS;
      }
    }
  }
}

/**
 * Select contiguous dense forest groves on strided high-resolution surveyed
 * maps (#435) instead of per-tile checkerboard noise (`hash % stride`),
 * retaining ~25-30% of forest tiles in solid Lumber-Camp-friendly clumps and
 * guaranteeing every seat's Town Center has fair nearby woodlines.
 */
function selectBakedForestClumps(
  terrain: readonly number[], width: number, height: number, stride: number, starts: readonly Point[],
): Uint8Array {
  const area = width * height;
  const selected = new Uint8Array(area);
  const cell = 16;
  const gw = Math.floor(width / cell) + 3;
  const gh = Math.floor(height / cell) + 3;
  const lut = new Float32Array(gw * gh);
  for (let gy = 0; gy < gh; gy++) {
    for (let gx = 0; gx < gw; gx++) {
      let h = (Math.imul(gx, 374_761_393) + Math.imul(gy, 668_265_263)) >>> 0;
      h = Math.imul(h ^ (h >>> 13), 1_274_126_177) >>> 0;
      lut[gy * gw + gx] = ((h ^ (h >>> 16)) >>> 0) / 4_294_967_295;
    }
  }
  let forestCount = 0;
  for (let i = 0; i < area; i++) if (terrain[i] === TERRAIN_FOREST) forestCount++;
  if (forestCount === 0) return selected;

  const scores = new Float32Array(area);
  const forestScores = new Float32Array(forestCount);
  let fsIdx = 0;
  for (let y = 0; y < height; y++) {
    const gy = y / cell;
    const iy = Math.floor(gy);
    const fy = gy - iy;
    const uy = fy * fy * (3 - 2 * fy);
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const tile = row + x;
      if (terrain[tile] !== TERRAIN_FOREST) continue;
      const gx = x / cell;
      const ix = Math.floor(gx);
      const fx = gx - ix;
      const ux = fx * fx * (3 - 2 * fx);
      const n00 = lut[iy * gw + ix], n10 = lut[iy * gw + ix + 1];
      const n01 = lut[(iy + 1) * gw + ix], n11 = lut[(iy + 1) * gw + ix + 1];
      const noise = (1 - uy) * ((1 - ux) * n00 + ux * n10) + uy * ((1 - ux) * n01 + ux * n11);
      let dense = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = y + dy;
        if (ny < 0 || ny >= height) continue;
        const nRow = ny * width;
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx;
          if (nx >= 0 && nx < width && terrain[nRow + nx] === TERRAIN_FOREST) dense++;
        }
      }
      const s = 0.65 * noise + 0.35 * (dense / 9);
      scores[tile] = s;
      forestScores[fsIdx++] = s;
    }
  }
  forestScores.sort();
  const quantile = Math.max(0.5, 1 - 1.32 / stride);
  const threshold = forestScores[Math.min(forestCount - 1, Math.floor(forestCount * quantile))];

  const raw = new Uint8Array(area);
  for (let i = 0; i < area; i++) {
    if (terrain[i] === TERRAIN_FOREST && scores[i] >= threshold) raw[i] = 1;
  }
  // Fill single-tile pinholes inside selected forest groves.
  const filled = raw.slice();
  for (let y = 1; y < height - 1; y++) {
    const row = y * width;
    for (let x = 1; x < width - 1; x++) {
      const tile = row + x;
      if (terrain[tile] !== TERRAIN_FOREST || raw[tile]) continue;
      if (raw[tile - 1] + raw[tile + 1] + raw[tile - width] + raw[tile + width] >= 3) filled[tile] = 1;
    }
  }
  // Retain only contiguous clumps of >= 8 tiles so no isolated static specks remain.
  const seen = new Uint8Array(area);
  const queue = new Int32Array(area);
  const minClump = 8;
  for (let start = 0; start < area; start++) {
    if (!filled[start] || seen[start]) continue;
    let head = 0, tail = 0;
    queue[tail++] = start;
    seen[start] = 1;
    while (head < tail) {
      const cur = queue[head++];
      const cx = cur % width, cy = (cur - cx) / width;
      if (cx > 0 && filled[cur - 1] && !seen[cur - 1]) { seen[cur - 1] = 1; queue[tail++] = cur - 1; }
      if (cx + 1 < width && filled[cur + 1] && !seen[cur + 1]) { seen[cur + 1] = 1; queue[tail++] = cur + 1; }
      if (cy > 0 && filled[cur - width] && !seen[cur - width]) { seen[cur - width] = 1; queue[tail++] = cur - width; }
      if (cy + 1 < height && filled[cur + width] && !seen[cur + width]) { seen[cur + width] = 1; queue[tail++] = cur + width; }
    }
    if (tail >= minClump) {
      for (let i = 0; i < tail; i++) selected[queue[i]] = 1;
    }
  }

  // Guarantee fair Lumber-Camp-ready woodlines near every seat's TC.
  const minSeatTrees = 55;
  const seatRadius = 30;
  const tcClearance = 9;
  const countNear = (start: Point): number => {
    const x0 = Math.max(0, Math.floor(start.x - seatRadius));
    const x1 = Math.min(width - 1, Math.ceil(start.x + seatRadius));
    const y0 = Math.max(0, Math.floor(start.y - seatRadius));
    const y1 = Math.min(height - 1, Math.ceil(start.y + seatRadius));
    let count = 0;
    for (let y = y0; y <= y1; y++) {
      const dy = y + 0.5 - start.y;
      const row = y * width;
      for (let x = x0; x <= x1; x++) {
        if (!selected[row + x]) continue;
        const dx = x + 0.5 - start.x;
        if (dx * dx + dy * dy <= seatRadius * seatRadius) count++;
      }
    }
    return count;
  };
  let rawComps: number[][] | undefined;
  const getRawComps = (): number[][] => {
    if (rawComps) return rawComps;
    rawComps = [];
    const visited = new Uint8Array(area);
    for (let start = 0; start < area; start++) {
      if (terrain[start] !== TERRAIN_FOREST || visited[start]) continue;
      let head = 0, tail = 0;
      queue[tail++] = start;
      visited[start] = 1;
      while (head < tail) {
        const cur = queue[head++];
        const cx = cur % width, cy = (cur - cx) / width;
        if (cx > 0 && terrain[cur - 1] === TERRAIN_FOREST && !visited[cur - 1]) { visited[cur - 1] = 1; queue[tail++] = cur - 1; }
        if (cx + 1 < width && terrain[cur + 1] === TERRAIN_FOREST && !visited[cur + 1]) { visited[cur + 1] = 1; queue[tail++] = cur + 1; }
        if (cy > 0 && terrain[cur - width] === TERRAIN_FOREST && !visited[cur - width]) { visited[cur - width] = 1; queue[tail++] = cur - width; }
        if (cy + 1 < height && terrain[cur + width] === TERRAIN_FOREST && !visited[cur + width]) { visited[cur + width] = 1; queue[tail++] = cur + width; }
      }
      if (tail >= 6) rawComps.push(Array.from(queue.subarray(0, tail)));
    }
    return rawComps;
  };
  const clearOfAllStarts = (x: number, y: number): boolean =>
    starts.every(s => Math.hypot(x + 0.5 - s.x, y + 0.5 - s.y) >= tcClearance);
  for (const start of starts) {
    if (countNear(start) >= minSeatTrees) continue;
    const candidates: { dist: number; tiles: number[] }[] = [];
    for (const tiles of getRawComps()) {
      let nearValid = 0;
      let minDist = Infinity;
      for (const tile of tiles) {
        const x = tile % width, y = (tile - x) / width;
        const d = Math.hypot(x + 0.5 - start.x, y + 0.5 - start.y);
        if (d <= 32 && clearOfAllStarts(x, y)) {
          nearValid++;
          if (d < minDist) minDist = d;
        }
      }
      if (nearValid >= 6) candidates.push({ dist: minDist, tiles });
    }
    candidates.sort((a, b) => a.dist - b.dist);
    for (const { tiles } of candidates) {
      for (const tile of tiles) {
        const x = tile % width, y = (tile - x) / width;
        if (clearOfAllStarts(x, y)) selected[tile] = 1;
      }
      if (countNear(start) >= minSeatTrees) break;
    }
  }
  return selected;
}

/**
 * Set every open-water tile more than `rim` tiles (Chebyshev) from any
 * terrain that is not open water to `Water, Medium`, in place: the sea's
 * shallow rim and its open body, as `F_WaterMasking.inc` leaves them.
 */
export function maskWater(terrain: number[], width: number, height: number, rim: number): void {
  const near = nearNonWater(terrain, width, height, rim);
  for (let tile = 0; tile < terrain.length; tile++) {
    if (!near[tile] && OPEN_WATER.has(terrain[tile])) terrain[tile] = TERRAIN_WATER_MEDIUM;
  }
}

/** 1 on every tile within `reach` (Chebyshev) of a tile that is not open water, itself included. */
function nearNonWater(terrain: number[], width: number, height: number, reach: number): Uint8Array {
  const area = width * height;
  const near = new Uint8Array(area);
  if (width <= 0 || height <= 0) return near;
  const r = Math.max(0, reach);
  const stride = width + 1;
  const ps = new Int32Array(stride * (height + 1));
  const tLen = terrain.length;
  for (let y = 0; y < height; y++) {
    let rowSum = 0;
    const tRow = y * width;
    const psPrev = y * stride;
    const psCur = psPrev + stride;
    for (let x = 0; x < width; x++) {
      const idx = tRow + x;
      if (idx < tLen && !OPEN_WATER.has(terrain[idx])) rowSum++;
      ps[psCur + x + 1] = ps[psPrev + x + 1] + rowSum;
    }
  }
  for (let y = 0; y < height; y++) {
    const y0 = y > r ? y - r : 0;
    const y1 = (y + r < height - 1 ? y + r : height - 1) + 1;
    const r0 = y0 * stride, r1 = y1 * stride, outRow = y * width;
    for (let x = 0; x < width; x++) {
      const x0 = x > r ? x - r : 0;
      const x1 = (x + r < width - 1 ? x + r : width - 1) + 1;
      near[outRow + x] = (ps[r1 + x1] - ps[r0 + x1] - ps[r1 + x0] + ps[r0 + x0]) > 0 ? 1 : 0;
    }
  }
  return near;
}

/** `set_tight_grouping`: flood outward on purely random costs -- a contiguous
 * lump you can put one mining camp against. `mirror` is undefined on an army
 * board (#374), where every seat's group is dealt once around its own start. */
function placeTight(
  ctx: MapgenContext, spec: ObjectGroupSpec, x: number, y: number,
  freeBoth: (x: number, y: number) => boolean, mirror: ((p: Point) => Point) | undefined,
): number {
  const frontier = new Frontier();
  frontier.push(x, y, 0);
  const seen = new Set<number>();
  let placed = 0;
  while (placed < spec.count && frontier.size) {
    const next = frontier.pop()!;
    const tile = next.y * ctx.width + next.x;
    if (seen.has(tile)) continue;
    seen.add(tile);
    if (freeBoth(next.x, next.y)) {
      const here = tileCentre(next.x, next.y);
      ctx.place(spec.kind, here);
      if (mirror) ctx.place(spec.kind, mirror(here));
      placed++;
    } else if (!mirror) continue; // Keep a staged army lump contiguous; never cross a wall.
    for (const [dx, dy] of STEPS) {
      const nx = next.x + dx;
      const ny = next.y + dy;
      if (nx < 0 || ny < 0 || nx >= ctx.width || ny >= ctx.height) continue;
      frontier.push(nx, ny, randInt(ctx.rng, 1000));
    }
  }
  return placed;
}

/** `set_loose_grouping`: a second candidate scan inside the group's radius. */
function placeLoose(
  ctx: MapgenContext, spec: ObjectGroupSpec, x: number, y: number,
  freeBoth: (x: number, y: number) => boolean, mirror: ((p: Point) => Point) | undefined,
): number {
  const order = candidateOrder(ctx, tileCentre(x, y), spec.spread ?? 1);
  let placed = 0;
  for (const tile of order) {
    if (placed >= spec.count) break;
    const tx = tile % ctx.width;
    const ty = Math.floor(tile / ctx.width);
    if (!freeBoth(tx, ty)) continue;
    const here = tileCentre(tx, ty);
    ctx.place(spec.kind, here);
    if (mirror) ctx.place(spec.kind, mirror(here));
    placed++;
  }
  return placed;
}

// ---------------------------------------------------------------------------
// Five-seat army boards (#374/#366)

/** Lab choice for 2v3: use the 200-tile normal dimension (game.ts), not a
 * claim about which map size or seating policy a native five-seat game uses. */
export const ARMY_MAP_TILES = 200;

/** Lab chord before snapping, not a minimum: flooring the anchors gives
 * separations down to 51 tiles in the 2v3 seed sweep. Outer bands overlap. */
const ARMY_START_CHORD = 52;

/**
 * One start per seat, on team arcs (#374): allies share an arc of the ring
 * and the opposing team holds the arc opposite, so a 2v3 is two fronts, not
 * five scattered corners. The whole arrangement is rotated by the match's
 * own draw, so different seeds deal genuinely different boards instead of
 * one fixed layout; within a team the seats are `step` apart, which is what
 * holds the minimum separation on the ring. Pure: the same stream deals the
 * same starts, and the caller owns the stream.
 */
export function armyStarts(
  rng: { seed: number }, width: number, height: number, teams: number[],
): Point[] {
  if (teams.length < 2) throw new Error('army starts need at least two seats');
  const teamIds = [...new Set(teams)].sort((a, b) => a - b);
  if (teamIds.length < 2) throw new Error('army starts need at least two teams');
  const cx = width / 2, cy = height / 2;
  const radius = Math.min(width, height) / 2 - 20;
  const step = 2 * Math.asin(Math.min(1, ARMY_START_CHORD / (2 * radius)));
  const rotation = random01(rng) * 2 * Math.PI;
  const starts: Point[] = new Array(teams.length);
  for (const [index, team] of teamIds.entries()) {
    const members = teams.map((t, seat) => [t, seat] as const).filter(([t]) => t === team);
    const anchor = rotation + (index * 2 * Math.PI) / teamIds.length;
    for (const [at, [, seat]] of members.entries()) {
      const angle = anchor + (at - (members.length - 1) / 2) * step;
      // Tile-corner anchors, like the two-player start: the Town Center's
      // footprint stays a whole rectangle of tiles.
      starts[seat] = {
        x: Math.floor(cx + radius * Math.cos(angle)),
        y: Math.floor(cy + radius * Math.sin(angle)),
      };
    }
  }
  return starts;
}

/**
 * Co-op start placement on surveyed historical maps (`senlac`, `windsor`):
 * places each team on an opposing historical flank, snapping every seat to
 * the nearest open meadow inside the primary connected walkable component
 * (so no teammate spawns stranded across a river or inside a copse/landmark).
 * Pure and deterministic over `rng`. Two-player `createGame` never calls this.
 */
export function surveyedArmyStarts(
  rng: { seed: number }, descriptor: MapDescriptor, teams: number[],
): Point[] {
  const baked = descriptor.baked;
  if (!baked) throw new Error('surveyed army starts require a baked descriptor');
  if (teams.length < 2) throw new Error('army starts need at least two seats');
  const teamIds = [...new Set(teams)].sort((a, b) => a - b);
  if (teamIds.length < 2) throw new Error('army starts need at least two teams');
  const { width, height } = baked;
  const area = width * height;
  const terrain = baked.terrain.slice();
  beachify(terrain, width, height);
  const walkable = (tile: number): boolean =>
    terrain[tile] !== TERRAIN_FOREST && terrain[tile] !== TERRAIN_BEACH && !isOpenWater(terrain[tile]);

  // Always select the largest connected walkable component so future surveyed
  // maps can never seed onto an isolated riverbank or island.
  const primary = new Uint8Array(area);
  const floodFrom = (seedTile: number, target: Uint8Array): number => {
    const queue = [seedTile];
    target[seedTile] = 1;
    for (let head = 0; head < queue.length; head++) {
      const cur = queue[head], x = cur % width, y = Math.floor(cur / width);
      for (const [dx, dy] of STEPS) {
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
        const next = ny * width + nx;
        if (!target[next] && walkable(next)) { target[next] = 1; queue.push(next); }
      }
    }
    return queue.length;
  };
  const visited = new Uint8Array(area);
  let bestSeed = -1, bestSize = 0;
  for (let i = 0; i < area; i++) {
    if (visited[i] || !walkable(i)) continue;
    const size = floodFrom(i, visited);
    if (size > bestSize) { bestSize = size; bestSeed = i; }
  }
  if (bestSeed < 0) throw new Error('surveyed map has no walkable land');
  floodFrom(bestSeed, primary);

  const landmarks = baked.landmarks ?? [];
  const margin = 12;
  const validStart = (cx: number, cy: number): boolean => {
    if (cx < margin || cx > width - margin || cy < margin || cy > height - margin) return false;
    for (const lm of landmarks) {
      if (Math.hypot(cx - lm.x, cy - lm.y) < 14) return false;
    }
    // Clear 9x9 meadow around TC (4x4 footprint + villagers at cx+2.8, dy=-1..1)
    // and clear 3x3 around the starting scout at (cx+8, cy).
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        if (!primary[(cy + dy) * width + (cx + dx)]) return false;
      }
    }
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = 7; dx <= 9; dx++) {
        if (!primary[(cy + dy) * width + (cx + dx)]) return false;
      }
    }
    return true;
  };

  // Compute flank targets per team, then snap each seat to the nearest open
  // meadow respecting minimum TC separation.
  const targets: { seat: number; tx: number; ty: number }[] = [];
  if (teamIds.length === 2) {
    for (const [teamIdx, team] of teamIds.entries()) {
      const members = teams.map((t, seat) => [t, seat] as const).filter(([t]) => t === team);
      const tx = teamIdx === 0 ? width * 0.25 : width * 0.75;
      for (const [at, [, seat]] of members.entries()) {
        const baseY = members.length === 1
          ? height * 0.5
          : height * (0.26 + (at / (members.length - 1)) * 0.48);
        const jitter = members.length === 1 ? 0 : (random01(rng) - 0.5) * height * 0.06;
        targets.push({ seat, tx, ty: baseY + jitter });
      }
    }
  } else {
    const cx = width / 2, cy = height / 2;
    const rx = width * 0.30, ry = height * 0.30;
    const rotation = random01(rng) * 2 * Math.PI;
    for (const [teamIdx, team] of teamIds.entries()) {
      const members = teams.map((t, seat) => [t, seat] as const).filter(([t]) => t === team);
      const anchor = rotation + (teamIdx * 2 * Math.PI) / teamIds.length;
      for (const [at, [, seat]] of members.entries()) {
        const angle = anchor + (at - (members.length - 1) / 2) * 0.45;
        targets.push({ seat, tx: cx + rx * Math.cos(angle), ty: cy + ry * Math.sin(angle) });
      }
    }
  }

  const baseMinSep = Math.min(ARMY_START_CHORD, Math.floor(Math.min(width, height) * 0.28));
  const starts: Point[] = new Array(teams.length);
  const placed: Point[] = [];
  for (const { seat, tx, ty } of targets) {
    let chosen: Point | undefined;
    for (let minSep = baseMinSep; minSep >= 20 && !chosen; minSep -= 4) {
      let bestDist = Infinity;
      for (let y = margin; y <= height - margin; y += 2) {
        for (let x = margin; x <= width - margin; x += 2) {
          if (!validStart(x, y)) continue;
          if (placed.some(p => Math.hypot(p.x - x, p.y - y) < minSep)) continue;
          const d = Math.hypot(x - tx, y - ty);
          if (d < bestDist) { bestDist = d; chosen = { x, y }; }
        }
      }
    }
    if (!chosen) throw new Error(`surveyed map has no legal start for seat ${seat + 1}`);
    starts[seat] = chosen;
    placed.push(chosen);
  }
  return starts;
}

/** The cheapest tree of routes joining every start: carving more of the wood
 * than a spanning tree needs would turn Black Forest into a meadow. */
function armyRouteTree(starts: Point[]): [number, number][] {
  const joined = [0];
  const edges: [number, number][] = [];
  const remaining = starts.map((_, seat) => seat).slice(1);
  while (remaining.length) {
    let best: { a: number; b: number; d: number } | undefined;
    for (const a of joined) for (const b of remaining) {
      const d = Math.hypot(starts[a].x - starts[b].x, starts[a].y - starts[b].y);
      if (!best || d < best.d) best = { a, b, d };
    }
    edges.push([best!.a, best!.b]);
    joined.push(best!.b);
    remaining.splice(remaining.indexOf(best!.b), 1);
  }
  return edges;
}

/**
 * Team Black Forest v5 route topology: starts from the `armyRouteTree` MST
 * and, for 4+ seat boards (2v2, 2v3, 3v2), adds a second opposing-flank
 * crossing between the two sides separated by the longest MST bridge so both
 * flanks have a distinct wallable forest choke instead of one single bottleneck.
 */
function armyBlackForestV5Routes(starts: Point[]): [number, number][] {
  const edges = armyRouteTree(starts);
  if (starts.length < 4 || edges.length < 3) return edges;
  let bridgeIdx = 0;
  let maxDist = -1;
  for (let i = 0; i < edges.length; i++) {
    const [a, b] = edges[i];
    const d = Math.hypot(starts[a].x - starts[b].x, starts[a].y - starts[b].y);
    if (d > maxDist) { maxDist = d; bridgeIdx = i; }
  }
  const [bu, bv] = edges[bridgeIdx];
  const adj: number[][] = Array.from({ length: starts.length }, () => []);
  for (let i = 0; i < edges.length; i++) {
    if (i === bridgeIdx) continue;
    const [a, b] = edges[i];
    adj[a].push(b);
    adj[b].push(a);
  }
  const collect = (root: number): number[] => {
    const seen = new Set<number>([root]);
    const queue = [root];
    for (let i = 0; i < queue.length; i++) {
      for (const next of adj[queue[i]]) if (!seen.has(next)) { seen.add(next); queue.push(next); }
    }
    return queue;
  };
  const compA = collect(bu).filter(s => s !== bu);
  const compB = collect(bv).filter(s => s !== bv);
  if (!compA.length || !compB.length) return edges;
  let flank: { a: number; b: number; d: number } | undefined;
  for (const a of compA) for (const b of compB) {
    const d = Math.hypot(starts[a].x - starts[b].x, starts[a].y - starts[b].y);
    if (!flank || d < flank.d) flank = { a, b, d };
  }
  if (flank) edges.push([flank.a, flank.b]);
  return edges;
}

/**
 * Shared multi-seat fish-dealing pass (#432): places deterministic shore and
 * deep fish from an isolated RNG stream (`seed ^ 0xf15_4`) AFTER land openings
 * so fish never perturb terrestrial spawns. Supports both per-seat clearing
 * ponds (Black Forest v5, preferring home-facing cardinal banks) and full-board
 * rivers/waterways (Windsor Thames).
 */
function dealArmyFish(
  ctx: MapgenContext,
  terrain: readonly number[],
  fishSpec: NonNullable<MapDescriptor['fish']>,
  options: {
    starts?: readonly Point[];
    landIds?: readonly number[];
    perSeatClearing?: boolean;
    blocked?: Uint8Array;
    biome?: BiomeSpec;
  } = {},
): void {
  if (!terrain.some(isOpenWater)) return;
  const { width, height } = ctx;
  const area = width * height;
  const fishCtx: MapgenContext = { ...ctx, rng: { seed: seedFrom(ctx.rng.seed ^ 0xf15_4) } };
  const scale = area / 10_000;
  const nodes = ctx.nodes ?? FALLBACK_RULES.nodes;
  const hasCardinalDryBank = (x: number, y: number): boolean =>
    STEPS.some(([dx, dy]) => {
      const nx = x + dx, ny = y + dy;
      if (nx < 0 || ny < 0 || nx >= width || ny >= height) return false;
      const n = ny * width + nx;
      return !OPEN_WATER.has(terrain[n]) && (!options.blocked || !options.blocked[n]);
    });
  const sideAllows = (kind: NodeKind, x: number, y: number): boolean => {
    const sides = nodes[kind].placementSideTerrain;
    return !sides?.length || [-1, 0, 1].some(dy =>
      [-1, 0, 1].some(dx => (dx !== 0 || dy !== 0)
        && x + dx >= 0 && x + dx < width && y + dy >= 0 && y + dy < height
        && sides.includes(terrain[(y + dy) * width + x + dx])));
  };
  const placePass = (
    kind: NodeKind,
    order: readonly number[],
    count: number,
    spacing: number,
    ok: (tile: number, x: number, y: number) => boolean,
    actorArea?: Uint8Array,
    actorRadius = 0,
  ): void => {
    const tooNear = new Uint8Array(area);
    let left = count;
    for (const tile of order) {
      if (left <= 0) break;
      if (tooNear[tile] || (actorArea && actorArea[tile]) || !OPEN_WATER.has(terrain[tile])) continue;
      const x = tile % width;
      const y = Math.floor(tile / width);
      if (!ok(tile, x, y) || !sideAllows(kind, x, y)) continue;
      const here = tileCentre(x, y);
      if (!ctx.free(here)) continue;
      ctx.place(kind, here);
      if (actorArea && actorRadius > 0) excludeAround(actorArea, width, x, y, actorRadius);
      for (let dy = 1 - spacing; dy < spacing; dy++) {
        for (let dx = 1 - spacing; dx < spacing; dx++) {
          const nx = x + dx, ny = y + dy;
          if (nx >= 0 && ny >= 0 && nx < width && ny < height) tooNear[ny * width + nx] = 1;
        }
      }
      left--;
    }
  };

  if (options.perSeatClearing && options.starts?.length && options.landIds) {
    const fishActorArea = new Uint8Array(area);
    const passes = fishSpec.shore.passes ?? 1;
    const count = fishSpec.shore.tiles ?? Infinity;
    const spacing = fishSpec.shore.spacing;
    for (const [seat, start] of options.starts.entries()) {
      const seatId = seat + 1;
      let minX = width, minY = height, maxX = -1, maxY = -1;
      for (let y = 0; y < height; y++) {
        const row = y * width;
        for (let x = 0; x < width; x++) {
          const tile = row + x;
          if (options.landIds[tile] === seatId && OPEN_WATER.has(terrain[tile])) {
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
          }
        }
      }
      if (maxX < minX) continue;
      for (let pass = 0; pass < passes; pass++) {
        // Select the home-facing cardinal bank first so villagers never have to
        // walk around the far side of an irregular clearing pond to gather fish.
        const order = sortByStartDistance(
          candidateOrderBox(fishCtx, minX, minY, maxX, maxY), width, start,
        );
        placePass(
          'shore-fish', order, count, spacing,
          (tile, x, y) => options.landIds![tile] === seatId && hasCardinalDryBank(x, y),
          fishActorArea, 3,
        );
      }
    }
    return;
  }

  // Whole-board waterway fish (e.g. Windsor Thames): shore fish along cardinal
  // dry banks, then deep schools clear of the shore by `zoneDistance`.
  for (let pass = 0; pass < (fishSpec.shore.passes ?? 1); pass++) {
    const order = candidateOrderBox(fishCtx, 0, 0, width - 1, height - 1);
    placePass(
      'shore-fish', order, fishSpec.shore.tiles ?? Infinity, fishSpec.shore.spacing,
      (_tile, x, y) => hasCardinalDryBank(x, y),
    );
  }
  for (const school of fishSpec.deep) {
    const coast = nearNonWater(terrain as number[], width, height, school.zoneDistance);
    const kind = options.biome?.name === 'PALAEARCTIC_MIDDLE_EAST_DESERT'
      ? school.desertKind ?? school.kind : school.kind;
    const order = candidateOrderBox(fishCtx, 0, 0, width - 1, height - 1);
    placePass(
      kind, order, Math.round(school.tiles * scale), school.spacing,
      tile => coast[tile] === 0,
    );
  }
}

/**
 * Deal a real generated board for an army roster (#374/#366): the same
 * descriptors, passes and primitives as the two-player generator above, but
 * over every seat at once instead of one scanning half and its mirror. Each
 * seat gets its own clearing (Black Forest), spawn wood (Arabia), opening
 * resources and scout room around its start; the forest wall between seats
 * is cut by the cheapest routes joining every start, so no Town Center is
 * trapped; one biome is rolled per match exactly as the two-player board
 * rolls it. Supported bases are grass (Arabia) and forest (Black Forest
 * v4); baked and water boards are refused fail-closed. The v4 clearing ponds
 * and their shore fish stay two-player-only here: they are dealt around one
 * scanning start, and this slice does not reinvent them per seat.
 *
 * The two-player generator is untouched: this path only runs for opt-in army
 * maps, and every derived stream keeps the two-player constants, so the two
 * modes never share a draw.
 */
export function generateArmyMap(
  rawCtx: MapgenContext & { openingGrid(terrain: number[]): NavGrid }, descriptor: MapDescriptor, starts: Point[],
): { terrain: number[]; elevation: number[]; landIds: number[]; biome?: BiomeSpec } {
  const spatial = withSpatialFreeCache(rawCtx);
  const ctx = Object.assign(spatial.ctx, { openingGrid: rawCtx.openingGrid });
  descriptor = descriptorForMapgen(descriptor, ctx.mapgenVersion);
  if (descriptor.base === 'water') {
    throw new Error('army matches are dealt on grown grass, forest, and surveyed land boards only');
  }
  if (starts.length < 2) throw new Error('an army board needs at least two starts');
  const area = ctx.width * ctx.height;
  if (descriptor.baked) {
    const baked = descriptor.baked;
    const terrain = new Array<number>(area).fill(TERRAIN_GRASS);
    const elevation = new Array<number>(area).fill(0);
    const landIds = new Array<number>(area).fill(0);
    const reserved = new Uint8Array(area);
    let hasOpenWater = false;
    for (let y = 0; y < Math.min(ctx.height, baked.height); y++) {
      for (let x = 0; x < Math.min(ctx.width, baked.width); x++) {
        const id = baked.terrain[y * baked.width + x];
        const tile = y * ctx.width + x;
        terrain[tile] = id;
        elevation[tile] = baked.elevation?.[y * baked.width + x] ?? 0;
        if (OPEN_WATER.has(id)) hasOpenWater = true;
      }
    }
    const stride = descriptor.bakedTreeStride ?? 1;
    // Multi-seat surveyed waterway post-processing (#435): convert narrow
    // 1-2 tile road/bridge crossings and diagonal water squeezes into
    // `TERRAIN_SHALLOWS` (4) BEFORE `beachify` so ships sail cleanly through
    // the Thames while land armies still march across the same fords.
    if (hasOpenWater) connectBakedWaterways(terrain, ctx.width, ctx.height);
    beachify(terrain, ctx.width, ctx.height);
    if (stride > 1) {
      // Replace checkerboard `hash % stride` noise with contiguous dense
      // forest groves (~25-30% of forest area) plus fair per-seat home
      // woodlines so Lumber Camps work naturally on giant surveyed maps (#435).
      const treeMask = selectBakedForestClumps(terrain, ctx.width, ctx.height, stride, starts);
      for (let y = 0; y < ctx.height; y++) {
        const row = y * ctx.width;
        for (let x = 0; x < ctx.width; x++) {
          const tile = row + x;
          if (terrain[tile] !== TERRAIN_FOREST) continue;
          if (treeMask[tile]) {
            const here = tileCentre(x, y);
            if (ctx.free(here)) ctx.place('tree', here);
          } else {
            terrain[tile] = TERRAIN_GRASS;
          }
        }
      }
    } else {
      for (let y = 0; y < Math.min(ctx.height, baked.height); y++) {
        for (let x = 0; x < Math.min(ctx.width, baked.width); x++) {
          const tile = y * ctx.width + x;
          if (terrain[tile] !== TERRAIN_FOREST) continue;
          const here = tileCentre(x, y);
          if (ctx.free(here)) ctx.place('tree', here);
        }
      }
    }
    for (let tile = 0; tile < area; tile++) {
      if (terrain[tile] === TERRAIN_BEACH || terrain[tile] === TERRAIN_SHALLOWS || isOpenWater(terrain[tile])) {
        reserved[tile] = 1;
      }
    }
    const free = (x: number, y: number): boolean =>
      !reserved[y * ctx.width + x] && ctx.free(tileCentre(x, y));
    ctx.beforeObjects?.({ terrain, elevation, landIds });
    placeArmyOpeningResources(ctx, descriptor, starts, terrain, free);
    const bakedFish = descriptor.fish ?? descriptor.armyFish;
    if (bakedFish) {
      dealArmyFish(ctx, terrain, bakedFish, { blocked: ctx.openingGrid(terrain).blocked });
    }
    return { terrain, elevation, landIds };
  }
  const forestV5 = descriptor === BLACK_FOREST_V5;
  const forestV4 = descriptor === BLACK_FOREST_V4 || forestV5;
  const arabiaV5 = descriptor === ARABIA_V5;
  const initialSeed = ctx.rng.seed;
  // Black_Forest.rms rolls POND_GENERATION before land generation; keep the
  // wet/dry roll independent of land-growth RNG draws and team split.
  const forestPonds = forestV5 && randInt({ seed: seedFrom(initialSeed ^ 0xbf005) }, 100) < 50;
  const dressing = { seed: seedFrom(initialSeed ^ 0x5ee_d1) };
  const relief = { ...ctx, rng: { seed: seedFrom(initialSeed ^ 0xe1e_4) } };
  const biome = (descriptor === ARABIA && ctx.mapgenVersion === 1) || arabiaV5
    ? selectArabiaBiome(dressing)
    : descriptor.biomes?.length ? descriptor.biomes[randInt(dressing, descriptor.biomes.length)] : undefined;
  const terrain = new Array<number>(area).fill(biome?.base ?? TERRAIN_GRASS);
  const elevation = new Array<number>(area).fill(0);
  const landIds = new Array<number>(area).fill(0);
  const mask = new Uint8Array(area);
  const reserved = new Uint8Array(area);
  const free = (x: number, y: number): boolean =>
    !reserved[y * ctx.width + x] && ctx.free(tileCentre(x, y));

  // The avoid-start-areas field over every seat's start: the two-player
  // rule unchanged, `(radius - distance) * fade` per start, capped at 101.
  const avoid = descriptor.neutral?.avoid;
  const startField = new Uint8Array(area);
  if (avoid) {
    for (let y = 0; y < ctx.height; y++) {
      for (let x = 0; x < ctx.width; x++) {
        let modifier = 0;
        for (const s of starts) {
          const reach = Math.floor(avoid.radius - Math.hypot(x + 0.5 - s.x, y + 0.5 - s.y));
          if (reach > 0) modifier += reach * avoid.fade;
        }
        startField[y * ctx.width + x] = Math.min(101, modifier);
      }
    }
  }
  const outsidePlayerClearing = (x: number, y: number): boolean =>
    !arabiaV5 || starts.every(s => Math.hypot(x + 0.5 - s.x, y + 0.5 - s.y) >= 12);
  const fadedFromStarts = (x: number, y: number): boolean =>
    outsidePlayerClearing(x, y) && startField[y * ctx.width + x] <= randInt(ctx.rng, 100);

  // Black Forest: one clearing per seat, grown from its own start and kept
  // `clearance` from every land already grown (the script's
  // `other_zone_avoidance_distance`), so the wood still separates seats.
  if (descriptor.base === 'forest' && descriptor.land) {
    const clearance = descriptor.land.clearance;
    const avoided = new Uint8Array(area);
    const halo = (x: number, y: number): void => {
      for (let dy = -clearance; dy <= clearance; dy++) {
        for (let dx = -clearance; dx <= clearance; dx++) {
          const nx = x + dx, ny = y + dy;
          if (nx >= 0 && ny >= 0 && nx < ctx.width && ny < ctx.height) avoided[ny * ctx.width + nx] = 1;
        }
      }
    };
    for (const [seat, start] of starts.entries()) {
      const cx = Math.floor(start.x), cy = Math.floor(start.y);
      const base = descriptor.land.baseSize;
      // A seat's growth -- and its zone halo -- keeps every OTHER start's
      // base stamp clear: the script's `base_size` disc is each player's
      // guaranteed open start, and a neighbour's tendril must not swallow
      // it and seal that Town Center into the wood.
      const others = starts.filter((_, i) => i !== seat);
      const room = (x: number, y: number): boolean =>
        !avoided[y * ctx.width + x] && !tooClose(others, x, y, base + 2);
      const land = new Uint8Array(area);
      let stamped = 0;
      const ring: { x: number; y: number }[] = [];
      for (let y = Math.max(0, cy - base - 1); y <= Math.min(ctx.height - 1, cy + base + 1); y++) {
        for (let x = Math.max(0, cx - base - 1); x <= Math.min(ctx.width - 1, cx + base + 1); x++) {
          const d = Math.hypot(x - cx, y - cy);
          // Unconditional, unlike the grown fringe: the stamp is the start
          // itself, not a zone other lands may crowd out.
          if (d <= base) {
            land[y * ctx.width + x] = 1;
            stamped++;
          } else if (d <= base + 1.5) ring.push({ x, y });
        }
      }
      growClumps(ctx, land, ring,
        Math.max(0, Math.round(area * descriptor.land.percent / 100 / starts.length) - stamped),
        room, descriptor.land.clumping ?? LAND_CLUMPING);
      cleanMask(land, ctx.width, ctx.height, room);
      // A lone tile of clearing out in the wood is not a clearing.
      for (let y = 0; y < ctx.height; y++) {
        for (let x = 0; x < ctx.width; x++) {
          const tile = y * ctx.width + x;
          if (!land[tile]) continue;
          const beside = (x > 0 && land[tile - 1]) || (x < ctx.width - 1 && land[tile + 1])
            || (y > 0 && land[tile - ctx.width]) || (y < ctx.height - 1 && land[tile + ctx.width]);
          if (!beside) land[tile] = 0;
        }
      }
      for (let tile = 0; tile < area; tile++) if (land[tile]) {
        landIds[tile] = seat + 1;
        terrain[tile] = biome?.base ?? TERRAIN_GRASS;
        halo(tile % ctx.width, Math.floor(tile / ctx.width));
      }
    }
    for (let tile = 0; tile < area; tile++) if (!landIds[tile]) mask[tile] = 1;
  }

  // Arabia's spawn woods: dealt per seat around its own start.
  const forest = descriptor.playerForest;
  if (forest) {
    for (const start of starts) {
      if (forest.circular) {
        const seedNear = forest.seedNear ?? forest.near;
        const seedFar = forest.seedFar ?? forest.far;
        const clearOfStarts = (x: number, y: number) =>
          starts.every(s => Math.hypot(x + 0.5 - s.x, y + 0.5 - s.y) >= forest.near);
        const inSeedRing = (x: number, y: number) => {
          const d = Math.hypot(x + 0.5 - start.x, y + 0.5 - start.y);
          return d >= seedNear && d <= seedFar && clearOfStarts(x, y);
        };
        const inWoodBand = (x: number, y: number) =>
          Math.hypot(x + 0.5 - start.x, y + 0.5 - start.y) <= forest.far && clearOfStarts(x, y);
        const playerSeeds = pickSeedTiles(ctx,
          candidateOrder(ctx, start, seedFar), forest.groups, forest.groupSpacing,
          (x, y) => inSeedRing(x, y) && free(x, y));
        growClumps(ctx, mask, playerSeeds, forest.tiles * forest.groups,
          (x, y) => free(x, y) && inWoodBand(x, y));
      } else {
        const playerSeeds = pickSeedTiles(ctx,
          candidateOrder(ctx, start, forest.far), forest.groups, forest.groupSpacing,
          (x, y) => !tooClose(starts, x, y, forest.near) && free(x, y));
        growClumps(ctx, mask, playerSeeds, forest.tiles * forest.groups,
          (x, y) => free(x, y) && !tooClose(starts, x, y, forest.near));
      }
    }
  }

  // NeutralSpec quotes ONE scanning half of a 120x120 board (7,200 tiles).
  // On Arabia v5 scale global neutral forest by board area (`land_percent` in
  // Arabia.rms) rather than seat count so 2/3-seat 200x200 boards keep full
  // ~8% wood cover; Black Forest and legacy Arabia retain seat-share scaling.
  const neutral = descriptor.neutral;
  const areaShares = arabiaV5 ? (2 * area) / 14_400 : starts.length;
  if (neutral) {
    const tiles = Math.round(neutral.forest.tiles * areaShares);
    const clumps = Math.max(1, Math.round(neutral.forest.clumps * areaShares));
    const seeds = pickSeedTiles(ctx,
      candidateOrderBox(ctx, 0, 0, ctx.width - 1, ctx.height - 1), clumps,
      Math.floor(2 * Math.sqrt(tiles / clumps)),
      (x, y) => !mask[y * ctx.width + x] && free(x, y) && fadedFromStarts(x, y));
    growClumps(ctx, mask, seeds, tiles, (x, y) => free(x, y) && fadedFromStarts(x, y));
  }

  cleanMask(mask, ctx.width, ctx.height, (x, y) => free(x, y) && outsidePlayerClearing(x, y));

  if (forestV4) {
    // v4's own terrain passes over the whole board instead of the half: the
    // same paints, percentages and local stream, reflected nowhere.
    const local: MapgenContext = { ...ctx, rng: { seed: seedFrom(ctx.rng.seed ^ 0xbf004) } };
    for (let tile = 0; tile < area; tile++) terrain[tile] = mask[tile] ? 10 : 0;
    const scale = area / 10_000;
    for (const [paint, over, percent, clumps, clumping] of [
      [19, 10, 10, 48, 20], [89, 10, 4, 64, 20], [19, 10, 2, 256, 20],
      [5, 0, 8, 32, -10], [100, 0, 4, 24, 20], [3, 0, 4, 24, 20],
    ]) {
      const order = candidateOrderBox(local, 0, 0, ctx.width - 1, ctx.height - 1, { grid: terrain, over });
      const seeds = order.slice(0, Math.max(1, Math.round(clumps * scale)))
        .map(tile => ({ x: tile % ctx.width, y: Math.floor(tile / ctx.width) }));
      const paintMask = new Uint8Array(area);
      growClumps(local, paintMask, seeds, Math.round(order.length * percent / 100),
        (x, y) => terrain[y * ctx.width + x] === over, clumping);
      for (let tile = 0; tile < area; tile++) if (paintMask[tile]) terrain[tile] = paint;
    }
    // The wood between seats is cut by the cheapest routes joining every
    // start, so no Town Center is trapped behind the forest wall. v5 adds a
    // second opposing-flank crossing on 4+ seat team boards and plans routes
    // against the pre-carve forest so the second choke never collapses onto
    // the first; v4 stays frozen on sequential MST carving.
    if (forestV5) {
      const planned = armyBlackForestV5Routes(starts).map(([a, b]) =>
        findForestRouteTiles(
          ctx.width, ctx.height, terrain,
          Math.floor(starts[a].y) * ctx.width + Math.floor(starts[a].x),
          Math.floor(starts[b].y) * ctx.width + Math.floor(starts[b].x),
        ));
      for (const route of planned) {
        stampForestRoute(ctx.width, ctx.height, terrain, mask, reserved, route);
      }
    } else {
      for (const [a, b] of armyRouteTree(starts)) {
        carveForestRoute(ctx, terrain, mask, reserved,
          Math.floor(starts[a].y) * ctx.width + Math.floor(starts[a].x),
          Math.floor(starts[b].y) * ctx.width + Math.floor(starts[b].x));
      }
    }

    // Black Forest v5 per-seat clearing ponds: one shared 50% POND_GENERATION
    // roll per match (matching Black_Forest.rms), then one 48-tile pond inside
    // each seat's own clearing (avoidance 14, distance 26, clear of woods and
    // carved lanes) before hills & beachify so every pond gets a flat skirt.
    if (forestPonds && descriptor.clearingPond) {
      const { avoidance, distance: outer, tiles: quota } = descriptor.clearingPond;
      for (const [seat, start] of starts.entries()) {
        const seatId = seat + 1;
        const pondLocal: MapgenContext = {
          ...ctx,
          rng: { seed: seedFrom(initialSeed ^ 0xbf500 ^ Math.imul(seatId, 2_654_435_761)) },
        };
        const sx = Math.floor(start.x), sy = Math.floor(start.y);
        const minX = Math.max(2, sx - outer), maxX = Math.min(ctx.width - 3, sx + outer);
        const minY = Math.max(2, sy - outer), maxY = Math.min(ctx.height - 3, sy + outer);
        const onSeatClearing = (x: number, y: number): boolean => {
          if (x < 2 || x >= ctx.width - 2 || y < 2 || y >= ctx.height - 2) return false;
          if (landIds[y * ctx.width + x] !== seatId) return false;
          if (tooClose(starts, x, y, avoidance)) return false;
          if (Math.hypot(x + 0.5 - start.x, y + 0.5 - start.y) > outer) return false;
          for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
            const n = (y + dy) * ctx.width + x + dx;
            if (mask[n] || reserved[n] || OPEN_WATER.has(terrain[n])) return false;
          }
          return true;
        };
        const pondOrder = sortByStartDistance(
          candidateOrderBox(pondLocal, minX, minY, maxX, maxY), ctx.width, start,
        );
        const seen = new Uint8Array(area);
        const seedTile = pondOrder.find(tile => {
          if (seen[tile] || !onSeatClearing(tile % ctx.width, Math.floor(tile / ctx.width))) return false;
          const component = [tile];
          seen[tile] = 1;
          for (let i = 0; i < component.length; i++) {
            const x = component[i] % ctx.width, y = Math.floor(component[i] / ctx.width);
            for (const [dx, dy] of STEPS) {
              const nx = x + dx, ny = y + dy;
              if (nx < 2 || nx >= ctx.width - 2 || ny < 2 || ny >= ctx.height - 2) continue;
              const next = ny * ctx.width + nx;
              if (seen[next] || !onSeatClearing(nx, ny)) continue;
              seen[next] = 1;
              if (component.push(next) === quota) return true;
            }
          }
          return false;
        });
        if (seedTile === undefined) continue;
        const water = new Uint8Array(area);
        const count = growClumps(
          pondLocal, water,
          [{ x: seedTile % ctx.width, y: Math.floor(seedTile / ctx.width) }],
          quota, onSeatClearing, 15,
        );
        if (count !== quota) continue;
        cleanMask(water, ctx.width, ctx.height, onSeatClearing);
        for (let tile = 0; tile < area; tile++) if (water[tile]) {
          terrain[tile] = TERRAIN_WATER;
          reserved[tile] = 1;
          mask[tile] = 0;
        }
      }
    }
  }

  // Arabia's ponds: the same roll and levels, dealt whole-board from their
  // own stream so a pond never moves a sheep.
  if (descriptor.ponds) {
    const pondStream = { seed: seedFrom(ctx.rng.seed ^ 0x90_4d) };
    const roll = randInt(pondStream, 100);
    let level = descriptor.ponds.levels[0];
    for (let at = 0, sum = 0; at < descriptor.ponds.levels.length; at++) {
      sum += descriptor.ponds.levels[at].chance;
      if (roll < sum) { level = descriptor.ponds.levels[at]; break; }
    }
    const scale = area / 10_000;
    const tiles = Math.round(level.tiles * scale);
    const clumps = Math.max(tiles > 0 ? 1 : 0, Math.round(level.clumps * scale));
    const woodDepth = descriptor.ponds.woodDepth ?? 1;
    const deepInWood = (x: number, y: number): boolean => {
      if (!mask[y * ctx.width + x]) return false;
      for (let dy = -woodDepth; dy <= woodDepth; dy++) {
        for (let dx = -woodDepth; dx <= woodDepth; dx++) {
          const nx = x + dx, ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= ctx.width || ny >= ctx.height) return false;
          if (!mask[ny * ctx.width + nx]) return false;
        }
      }
      return true;
    };
    const pondCtx: MapgenContext = { ...ctx, rng: pondStream };
    const water = new Uint8Array(area);
    if (tiles > 0) {
      const minPocket = woodDepth > 1 ? Math.ceil(tiles / clumps) : 1;
      const fitsQuota = (sx: number, sy: number): boolean => {
        if (!deepInWood(sx, sy)) return false;
        if (minPocket <= 1) return true;
        const queue = [sy * ctx.width + sx];
        const visited = new Set<number>(queue);
        for (let i = 0; i < queue.length && visited.size < minPocket; i++) {
          const cx = queue[i] % ctx.width, cy = Math.floor(queue[i] / ctx.width);
          for (const [dx, dy] of STEPS) {
            const nx = cx + dx, ny = cy + dy, next = ny * ctx.width + nx;
            if (!visited.has(next) && deepInWood(nx, ny)) { visited.add(next); queue.push(next); }
          }
        }
        return visited.size >= minPocket;
      };
      const seeds = pickSeedTiles(pondCtx,
        candidateOrderBox(pondCtx, 0, 0, ctx.width - 1, ctx.height - 1), clumps,
        Math.floor(2 * Math.sqrt(tiles / clumps)), fitsQuota);
      growClumps(pondCtx, water, seeds, tiles, deepInWood);
    }
    for (let tile = 0; tile < area; tile++) if (water[tile]) {
      mask[tile] = 0;
      reserved[tile] = 1;
      terrain[tile] = TERRAIN_WATER;
    }
  }

  if (descriptor.hills) {
    generateHills(relief, descriptor.hills, elevation, terrain, mask, starts, p => p, true, arabiaV5 || forestV5);
  }

  beachify(terrain, ctx.width, ctx.height);
  for (let tile = 0; tile < area; tile++) if (terrain[tile] === TERRAIN_BEACH) {
    mask[tile] = 0;
    reserved[tile] = 1;
  }
  // Removing trees for a pond's beach can open a diagonal squeeze; close its
  // dry corner, never plant on the beach itself.
  for (let y = 0; y < ctx.height - 1; y++) for (let x = 0; x < ctx.width - 1; x++) {
    const a = y * ctx.width + x, b = a + 1, c = a + ctx.width, d = c + 1;
    const open = mask[a] && mask[d] && !mask[b] && !mask[c] ? [b, c]
      : mask[b] && mask[c] && !mask[a] && !mask[d] ? [a, d] : [];
    for (const tile of open) {
      if (!free(tile % ctx.width, Math.floor(tile / ctx.width))) continue;
      mask[tile] = 1;
      break;
    }
  }

  if (!ctx.beforeObjects) spatial.warmOpen(mask);
  for (let tile = 0; tile < area; tile++) if (mask[tile]) {
    ctx.place('tree', tileCentre(tile % ctx.width, Math.floor(tile / ctx.width)));
    const forestTerrain = forestV4 && [10, 19, 89].includes(terrain[tile])
      ? terrain[tile] : biome?.forest ?? TERRAIN_FOREST;
    terrain[tile] = forestTerrain;
  }

  if (biome) paintBiome(ctx, terrain, biome, dressing);

  // Lone trees: v4's five per player around each start, or one unmirrored
  // NeutralSpec share per seat on Arabia.
  const nearTree = (x: number, y: number): boolean => {
    for (let dy = -2; dy <= 2; dy++) {
      for (let dx = -2; dx <= 2; dx++) {
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= ctx.width || ny >= ctx.height) continue;
        if (mask[ny * ctx.width + nx]) return true;
      }
    }
    return false;
  };
  if (forestV4 || arabiaV5) {
    for (const start of starts) {
      const order = sortByStartDistance(candidateOrder(ctx, start, 12), ctx.width, start);
      const chosen: Point[] = [];
      for (const tile of order) {
        if (chosen.length === 5) break;
        const x = tile % ctx.width, y = Math.floor(tile / ctx.width), here = tileCentre(x, y);
        const minClear = arabiaV5
          ? starts.every(s => Math.hypot(here.x - s.x, here.y - s.y) >= 5)
          : !tooClose(starts, x, y, 5);
        if (!minClear || nearTree(x, y) || !free(x, y)
          || chosen.some(p => Math.hypot(p.x - here.x, p.y - here.y) < 4)) continue;
        chosen.push(here);
        mask[tile] = 1;
        ctx.place('tree', here);
      }
      // Exhaustion on a crowded board leaves fewer stragglers; spacing and
      // board validity are never relaxed to make the count.
    }
  }
  if (!forestV4 && neutral) {
    const quota = Math.round(neutral.stragglers * areaShares);
    let stragglers = 0;
    for (const tile of candidateOrderBox(ctx, 0, 0, ctx.width - 1, ctx.height - 1)) {
      if (stragglers >= quota) break;
      const x = tile % ctx.width;
      const y = Math.floor(tile / ctx.width);
      if (mask[tile] || nearTree(x, y) || !free(x, y) || !fadedFromStarts(x, y)) continue;
      mask[tile] = 1; // so the next straggler keeps its distance too
      ctx.place('tree', tileCentre(x, y));
      stragglers++;
    }
  }

  ctx.beforeObjects?.({ terrain, elevation, landIds });
  placeArmyOpeningResources(ctx, descriptor, starts, terrain, free);

  if (forestV5 && descriptor.fish) {
    dealArmyFish(ctx, terrain, descriptor.fish, {
      starts,
      landIds,
      perSeatClearing: true,
      blocked: ctx.openingGrid(terrain).blocked,
      biome,
    });
  }

  return { terrain, elevation, landIds, biome };
}

function placeArmyOpeningResources(
  ctx: MapgenContext & { openingGrid(terrain: number[]): NavGrid },
  descriptor: MapDescriptor,
  starts: Point[],
  terrain: number[],
  free: (x: number, y: number) => boolean,
): void {
  const area = ctx.width * ctx.height;
  const grid = ctx.openingGrid(terrain);
  for (const start of starts) {
    // A later seat's mine must not take an earlier seat's only approach.
    // Deal inside the seat's own nearest-TC region, including the walk to
    // each group. Exact ties are left neutral.
    const blocked = grid.blocked.slice();
    const sx0 = start.x, sy0 = start.y;
    for (let y = 0; y < ctx.height; y++) {
      const cy = y + 0.5, row = y * ctx.width;
      const dy0 = (sy0 - cy) * (sy0 - cy);
      for (let x = 0; x < ctx.width; x++) {
        const cx = x + 0.5;
        const d = (sx0 - cx) * (sx0 - cx) + dy0;
        for (let si = 0; si < starts.length; si++) {
          const p = starts[si];
          if (p !== start && (p.x - cx) * (p.x - cx) + (p.y - cy) * (p.y - cy) <= d) {
            blocked[row + x] = 1;
            break;
          }
        }
      }
    }
    const localGrid = { ...grid, blocked };
    let steps = armyWalkSteps(localGrid, start);
    const deposits: { tile: number; limit: number }[] = [];
    const primaryDeposits: Point[] = [];
    const allDeposits: Point[] = [];
    for (const spec of descriptor.opening) {
      // Lab fairness constraint on top of the include's seed boxes: keep
      // the whole first flock and forage within 20; main mines and hunts
      // within 30. Secondary sheep and mines retain their farther bands.
      const bandMetric = spec.circular ? spec.near : spec.far;
      const limit = (spec.circular ? spec.kind === 'berries' || (spec.kind === 'sheep' && spec.near <= 12) : bandMetric <= 12)
        ? 20
        : (spec.circular ? spec.near < 22 && !(spec.kind === 'sheep' && (spec.groups ?? 1) > 1) : spec.far <= 22) || spec.kind === 'deer'
        ? 30
        : Infinity;
      const eligible = (x: number, y: number) => {
        const tile = y * ctx.width + x;
        return !blocked[tile] && steps[tile] >= 0 && steps[tile] <= limit
          && Math.hypot(x + 0.5 - start.x, y + 0.5 - start.y) <= limit && free(x, y)
          && (!spec.memberNear
            || starts.every(s => Math.hypot(x + 0.5 - s.x, y + 0.5 - s.y) >= spec.memberNear!));
      };
      const order = candidateOrderForSpec(ctx, start, spec);
      const excluded = new Uint8Array(area);
      let groupsLeft = spec.groups ?? 1;
      for (const tile of order) {
        if (groupsLeft <= 0) break;
        if (excluded[tile]) continue;
        const x = tile % ctx.width;
        const y = Math.floor(tile / ctx.width);
        const here = tileCentre(x, y);
        if (spec.circular) {
          const d = Math.hypot(here.x - start.x, here.y - start.y);
          if (d < spec.near || d > spec.far) continue;
          if (starts.some(s => Math.hypot(here.x - s.x, here.y - s.y) < spec.near)) continue;
        } else if (tooClose(starts, x, y, spec.near)) {
          continue;
        }
        if (spec.primarySpacing && primaryDeposits.some(p => Math.hypot(here.x - p.x, here.y - p.y) < spec.primarySpacing!)) continue;
        if (spec.depositSpacing && allDeposits.some(p => Math.hypot(here.x - p.x, here.y - p.y) < spec.depositSpacing!)) continue;
        if (!eligible(x, y)) continue;
        // Stage the group: a partial loose flock or a deposit sealing a
        // work face must not consume the line or leave orphan objects.
        const group: Point[] = [];
        const stage = { ...ctx, place: (_: NodeKind | AnimalKind, p: Point) => group.push(p) };
        const tight = spec.grouping === 'tight';
        const place = tight ? placeTight : placeLoose;
        if (place(stage, spec, x, y, eligible, undefined) !== spec.count) continue;
        if (tight) {
          const tiles = group.map(p => Math.floor(p.y) * ctx.width + Math.floor(p.x));
          for (const i of tiles) blocked[i] = 1;
          const after = armyWalkSteps(localGrid, start);
          if (tiles.some(i => after[i] < 0 || after[i] > limit)
            || deposits.some(p => after[p.tile] < 0 || after[p.tile] > p.limit)) {
            for (const i of tiles) blocked[i] = 0;
            continue;
          }
          steps = after;
          for (const i of tiles) deposits.push({ tile: i, limit });
        }
        for (const p of group) ctx.place(spec.kind, p);
        groupsLeft--;
        if (spec.primarySpacing) { primaryDeposits.push(here); allDeposits.push(here); }
        else if (spec.depositSpacing) allDeposits.push(here);
        if (spec.circular) excludeCircular(excluded, ctx.width, x, y, spec.groupSpacing ?? 0);
        else excludeAround(excluded, ctx.width, x, y, spec.groupSpacing ?? 0);
      }
    }
  }
}

/** Minimum tile steps from the middle starting villager (east TC face).
 * Walk only free tiles, with nav's no-corner-cutting rule. A blocked node
 * can be worked from a cardinal neighbour: charge that final step but never
 * enqueue it. -1 means no approach, including an obstructed starting tile. */
let walkQueueX = new Int32Array(16_384);
let walkQueueY = new Int32Array(16_384);

export function armyWalkSteps(grid: NavGrid, home: Point): Int32Array {
  const { width, height, blocked } = grid;
  const area = width * height;
  const steps = new Int32Array(area).fill(-1);
  const sx = Math.floor(home.x) + 2, sy = Math.floor(home.y);
  if (sx < 0 || sx >= width || sy < 0 || sy >= height) return steps;
  const seed = sy * width + sx;
  if (blocked[seed]) return steps;
  if (walkQueueX.length < area) {
    walkQueueX = new Int32Array(area);
    walkQueueY = new Int32Array(area);
  }
  walkQueueX[0] = sx;
  walkQueueY[0] = sy;
  steps[seed] = 0;
  let tail = 1;
  for (let q = 0; q < tail; q++) {
    const x = walkQueueX[q], y = walkQueueY[q];
    const tile = y * width + x;
    const nextStep = steps[tile] + 1;
    for (let dy = -1; dy <= 1; dy++) {
      const ny = y + dy;
      if (ny < 0 || ny >= height) continue;
      const nRow = ny * width;
      for (let dx = -1; dx <= 1; dx++) {
        const nx = x + dx;
        if (nx < 0 || nx >= width) continue;
        const next = nRow + nx;
        if (steps[next] !== -1) continue;
        if (dx && dy && (blocked[next] || blocked[tile + dx] || blocked[nRow + x])) continue;
        steps[next] = nextStep;
        if (!blocked[next]) {
          walkQueueX[tail] = nx;
          walkQueueY[tail] = ny;
          tail++;
        }
      }
    }
  }
  return steps;
}
