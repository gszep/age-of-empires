import type { AnimalKind, BuildingKind, Entity, EntityKind, ResourceKind, UnitKind, NavalUnitKind, DeepReadonly } from './types';
import { BUILDING_ROSTER, BUILDING_TECHS } from './buildings';

export const TICK_SECONDS = 0.05;
export const TICKS_PER_SECOND = 20;

export interface Cost { food: number; wood: number; gold: number; stone: number }

export interface AttackValue { class: number; amount: number }

/** Only the owned Fire Ship/Siphons charge mode is implemented. */
export interface FireChargeRules {
  maximum: number; type: number; rechargePerSecond: number; event: number; target: number;
  projectile: { id: number; speed: number; attacks: AttackValue[]; radius: number; level: number;
    impactEffect: string; impactSeconds: number };
}

export interface ProjectileRules {
  ignoresArmor?: boolean;
  interceptRadius?: number;
  key: string;
  speed: number;
  attacks: AttackValue[];
  blastRadius: number;
  blastAttackLevel: number;
  accuracyPercent: number;
  accuracyDispersion: number;
  piercing?: { radius: number; attacks: AttackValue[]; unit: string };
}

export interface AlternateAttack {
  bulk: boolean;
  maximum: number;
  rechargePerSecond: number;
  rangeModifier: number;
  unitTargetsOnly: boolean;
  minRange: number;
  releaseSeconds: number;
  count: number;
  intervalSeconds: number;
  animation: string;
  projectile: ProjectileRules;
}

export interface UnitRules {
  /** Presence enables the source's alternating ordinary attack graphic. */
  secondAttackReleaseSeconds?: number;
  abilityFlags?: number;
  interceptRadius?: number;
  volley?: {
    count: number;
    intervalSeconds: number;
    secondary?: ProjectileRules;
    /** DAT `break_off_combat & 16`: release all secondary projectiles simultaneously with the primary. */
    bulk?: boolean;
    /** DAT `projectile_spawning_area`: [width, length, randomness] in tiles around the primary aim. */
    spawnArea?: readonly [number, number, number];
  };
  alternateAttack?: AlternateAttack;
  /** Owned non-depleting task133: speed boost during an attack approach. */
  attackApproach?: { minimumDistance: number; maximumDistance: number; speedMultiplier: number };
  trainable?: boolean;
  conversionImmune?: boolean;
  confirmDelete?: boolean;
  fireCharge?: FireChargeRules;
  /**
   * The DAT unit id, when this came from imported content. It is what a
   * civilisation's tech tree names its nodes by, so it is what decides
   * whether a civilisation has this unit at all. Undefined under the open
   * fallback, where the question cannot be asked.
   */
  datId?: number;
  /** Source tree identity; effects retain the actual DAT identity (35/1258). */
  treeUnitId?: number;
  hp: number;
  radius: number;
  speed: number; // tiles per second
  lineOfSight: number;
  /**
   * The row of the DAT's `terrain_restrictions` table this obeys -- which
   * terrains it may stand on. Land units are row 7; absent, that is assumed.
   * See `terrainAllows`.
   */
  terrainRestriction?: number;
  cost: Cost;
  trainSeconds: number;
  trainedAt: BuildingKind;
  /** Indexed DAT secondary slots; disabled entries survive until research enables them. */
  trainLocations?: { building?: BuildingKind; seconds: number; button?: number; hotkeyTextId?: number }[];
  deathExplosion?: DeathExplosion;
  popCost: number;
  attacks: AttackValue[];
  armors: AttackValue[];
  attackReloadSeconds: number;
  /** Seconds into the swing when damage lands (DAT frame delay x frame time). */
  attackReleaseSeconds: number;
  /** Tiles a ranged unit may strike from; melee units leave this unset. */
  range?: number;
  searchRadius?: number;
  /**
   * Its cell in the trainer's command grid, 1-15, from the DAT's
   * `train_locations[*].button_id`. An upgrade line shares its cell: the
   * militia and the champion are both the barracks' 1.
   */
  trainButton?: number;
  /** Tiles a shot needs to clear: a skirmisher cannot hit what is on top of it. */
  minRange?: number;
  /** Arrow travel speed in tiles per second; set only for ranged attackers. */
  projectileSpeed?: number;
  /**
   * Which imported art the shot in flight draws with. The DAT names the
   * projectile unit (`projectile_unit_id`); this is that unit's entity key
   * where the importer carries one -- the trebuchet's rock, the mangonel's
   * stone. Unset draws the arrow (issue #30).
   */
  projectileArt?: string;
  /** A bolt keeps flying after contact; collateral uses its own DAT attacks. */
  piercing?: { radius: number; attacks: AttackValue[]; unit: string };
  /** Height the shot leaves from, in tiles (DAT graphic displacement z). */
  launchHeight?: number;
  /** Tiles around the point of impact that also take the hit: a mangonel's
   * stone hurts what it lands beside, not only what it was aimed at. */
  blastRadius?: number;
  /** Melee collateral: negative is fixed HP, nonnegative scales normal damage. */
  blastDamage?: number;
  /**
   * The DAT's `blast_attack_level`, read against each bystander's
   * `blastDefenseLevel`: a thing is caught in the blast when its defense level
   * is at least this. The mangonel is 2, the onager line and the trebuchet 1.
   */
  blastAttackLevel?: number;
  /**
   * The DAT's `blast_defense_level`: every unit is 3, so a unit is caught by
   * any blast of level 3 or below. See `BuildingRules.blastDefenseLevel`.
   */
  blastDefenseLevel?: number;
  /** Monks: hit points restored a second, and how close they must come. */
  heal?: { hitPointsPerSecond: number; range: number };
  healingAura?: HealingAura;
  regenerationPerMinute?: number;
  killReward?: KillReward;
  /**
   * Villagers: hit points mended a second on a building, and the DAT's
   * factor for each class of unit they will mend at all -- siege and ships
   * at a quarter (issue #74). A unit of a class not named here is a monk's
   * work, not a villager's.
   */
  repair?: { hitPointsPerSecond: number; classFactors: Record<string, number> };
  /** The DAT's unit class, which is what the repair table is keyed by. */
  datClass?: number;
  /**
   * What this unit adds to the volley of a building it sits in (issue #75):
    * the DAT's `garrison_firepower`: positive multiplies ranged DPS, negative
    * adds its magnitude as flat DPS (UGC attribute 130; ledger #137).
   */
  garrisonFirepower?: number;
  /**
   * A siege engine that travels packed and shoots unpacked. The DAT keeps the
   * two as separate units -- the trebuchet is 331 packed and 42 unpacked --
   * linked by building.transform_unit and packed task125. The supported pairing
   * is named here and the numbers are imported. Packed it has no attack at
   * all; unpacked it cannot move.
   */
  unpacked?: {
    unit?: string;
    workRate?: number;
    lineOfSight?: number;
    searchRadius?: number;
    armors?: AttackValue[];
    attacks: AttackValue[];
    range: number;
    minRange: number;
    attackReloadSeconds: number;
    attackReleaseSeconds: number;
    projectileSpeed?: number;
    projectileArt?: string;
    launchHeight?: number;
    blastRadius?: number;
    blastAttackLevel?: number;
    /** The set-up engine's own odds and scatter: a trebuchet is 15 and 0.2
     * where the packed unit reads 92 and nothing, and it is the set-up one
     * that shoots. */
    accuracyPercent?: number;
    accuracyDispersion?: number;
    /** Game seconds: packed task125 work / deployed unit's work rate (#259). */
    seconds: number;
  };
  /** Monks: the DAT's window for a conversion — the earliest second it can
   * succeed and the second by which it must — and the reach it works at. */
  convert?: { minSeconds: number; maxSeconds: number; range: number; tasks?: ConversionTask[] };
  /**
   * How long this thing's death graphic runs, in seconds. A building's
   * collapse is 8.3 and a castle's 12.5 where a villager's is 1.5, and the
   * corpse has to outlast it or the thing vanishes mid-fall.
   */
  deathSeconds?: number;
  /**
   * How long the body lies there afterwards, in seconds. The DAT states it on
   * the corpse unit: a type-12 resource storage draining at the corpse's own
   * `resource_decay`, which is 300 seconds for every unit in the file and 60
   * for every building's rubble. A huntable's carcass outlives this anyway --
   * it keeps its food until somebody eats it.
   */
  corpseSeconds?: number;
  /**
   * The DAT's `accuracy_percent`: how often a shot is aimed true. An archer is
   * 80, a cavalry archer 50, a longbowman 70; a tower, a mangonel and anything
   * that fights hand to hand are 100. Thumb Ring sets the archer classes to
   * 100, which is what that technology is.
   */
  accuracyPercent?: number;
  /**
   * The DAT's `accuracy_dispersion`: how far a shot that fails the roll lands
   * from where it was aimed, in tiles. Archers are 0.33, the trebuchet 0.2;
   * anything that cannot miss carries none.
   */
  accuracyDispersion?: number;
  /**
   * Villagers: the bow they hunt with. The DAT keeps the hunter as its own
   * unit (122, `VMHUN`) with a reach and a projectile the plain villager has
   * neither of — which is how a hunter hits a deer that is walking away.
   */
  hunt?: { range: number; projectileSpeed: number; launchHeight: number; releaseSeconds: number };
  /** Trade carts: goods earned per second on the road, and the most they hold. */
  tradeRatePerSecond?: number;
  tradeCapacity?: number;
  transportCapacity?: number;
  /** Land siege carriers: the DAT's capacity, separate from naval transports. */
  infantryCapacity?: number;
  passengerTypes?: number;
  /** Inferred engine crew constants; derived live from cargo, never snapshotted. */
  infantryCrew?: { speed: number; buildingAttack: number };
  /** DAT task 14 target class; landing geometry is inferred. */
  unloadOverWall?: { targetClass: number };
  selfDestruct?: boolean;
  detonateOnAttackOnly?: boolean;
  projectilesPerAttack?: number;
  requires?: string[];
  /**
   * A gatherer that is not a villager -- the fishing ship: its DAT work
   * rate, what it holds, and the factor per class of node it works (a deep
   * fish at 1.75, a shore fish at 1.0, each gather task's `work_value_1`).
   */
  gather?: { ratePerSecond: number; capacity: number; classFactors: Record<string, number>; trapFactor?: number };
  /** Where it banks its load, from the DAT's own `drop_sites`; a villager
   * names none here and goes by what each building accepts. */
  dropSites?: BuildingKind[];
  /**
   * The DAT's `fog_visibility`: 1 keeps the thing drawn once its tile goes
   * dark. Everything gaia puts on the map -- resources, sheep, deer, boar --
   * is 1; everything a player trains or builds is 0, which is why an enemy
   * soldier vanishes with the light instead of standing there in a neutral
   * pose.
   */
  fogVisibility?: number;
  /** The DAT's own minimap dot, a palette colour: gaia's animals carry one. */
  minimapColor?: [number, number, number];
  /** Animals: the food their carcass holds. */
  foodAmount?: number;
  /** Food lost per game second after death (live animal DAT resource_decay). */
  foodDecayPerSecond?: number;
  /** Animals: how close a player's unit must come to claim a herdable. */
  herdRange?: number;
  /**
   * Deer: what startles one and what it does about it. AoE2 does not send a
   * deer running across the map — it hops a short way and then grazes again
   * for a quarter of a minute, which is what lets a hunter walk up to it and
   * what makes pushing deer toward a town center a thing a player can do. The
   * trigger is the DAT's own `search_radius` (1 tile for a deer); the hop and
   * the wait are the reference's, recorded in `docs/ledger.md`.
   */
  startle?: { range: number; distance: number; restSeconds: [number, number] };
  /** The age this becomes available in; 0 is the Dark Age. */
  age?: number;
}

export interface BuildingRules {
  healingAura?: HealingAura;
  abilityFlags?: number;
  conversionImmune?: boolean;
  requires?: string[];
  /**
   * Completed building prerequisites (CNF: every outer clause must have at
   * least one alternative satisfied), extracted from DAT `EFFECT_ENABLE`
   * automatic unlock technologies (#405).
   */
  requiresBuildings?: BuildingKind[][];
  datClass?: number;
  availabilityId?: number;
  /** Age-replacement stats under a stable building identity. */
  ageStats?: Record<string, { id: number; hp: number; lineOfSight: number; armors: AttackValue[];
    includedTechs?: number[] }>;
  /** Half length of the traversable doorway; end posts remain solid. */
  gateOpening?: number;
  /** DAT building work rate; research/production advance in work units. */
  workRate?: number;
  /** DAT minimap_mode: 0 hides the marker (farms); 1 draws an ordinary dot. */
  minimapMode?: number;
  /** The DAT unit id; see `UnitRules.datId`. */
  datId?: number;
  /** Who it holds and what it does with them; absent, nothing goes in. */
  garrison?: GarrisonRules;
  /** As `UnitRules.deathSeconds`: how long its collapse runs. */
  deathSeconds?: number;
  /** As `UnitRules.corpseSeconds`: how long its rubble lies there. */
  corpseSeconds?: number;
  /** The age this becomes available in; 0 is the Dark Age. */
  age?: number;
  hp: number;
  radius: number; // half footprint edge in tiles
  lineOfSight: number;
  /** As `UnitRules.terrainRestriction`; buildings are row 4, walls row 10. */
  terrainRestriction?: number;
  /** DAT hill_mode: 0 unrestricted, 2 flat only, 3 one level of relief. */
  hillMode?: number;
  cost: Cost;
  buildSeconds: number;
  popSupport: number;
  /** Nomads replacement house resource 4/flag 8: retained on completed loss. */
  persistentPopSupport?: number;
  buildable: boolean;
  /** Before this age, only a replacement may be placed; foundations count. */
  additionalAge?: number;
  armors: AttackValue[];
  /** Resources villagers may deposit here; empty for buildings that take none. */
  accepts: ResourceKind[];
  /** Owned drop-site metadata; importing it does not implement livestock delivery. */
  acceptsLivestock?: boolean;
  /** Food a farm holds; undefined for everything else. */
  farmAmount?: number;
  fishTrapAmount?: number;
  builderKind?: 'villager' | 'fishing-ship';
  /**
   * Its slot in the villager's build menu, from the DAT's own build button.
   * The DAT states the slot and not the page, but it states the page's shape:
   * two buildings share a button id only when they are on different pages.
   */
  buildButton?: number;
  /** Half-extents in tiles when the building is not the square `radius` says.
   * A gate lies along x by default and swaps both when placed along y. */
  footprint?: { x: number; y: number };
  /** A gate: its owner can request automatic opening on approach. */
  passableForOwner?: boolean;
  /**
   * Nothing walks round it, whoever owns it. A farm has a collision box like
   * any other building but no height to it and no obstruction class, and in
   * the reference units walk straight over one (issue #40). Distinct from
   * `passableForOwner`, which requests stateful gate opening on approach.
   */
  passable?: boolean;
  /**
   * Whether Delete asks first. The DAT's `hero_mode` bit 32, set on the town
   * center, watch tower, monastery, castle and wonder and on nothing else --
   * a house or a barracks goes on the keypress, as in the reference (issue
   * #47).
   */
  confirmDelete?: boolean;
  /**
   * The DAT's `blast_defense_level`: every building is 2, so a mangonel's
   * stone (attack level 2) reaches a house it lands beside, and an archer's
   * arrow (3) never does. Trees are 1 and bushes and mines 0 (issue #46).
   */
  blastDefenseLevel?: number;
  /** Set for buildings that shoot: range in tiles plus the militia-style timing. */
  attack?: {
    projectileArt?: string;
    blastRadius?: number;
    blastAttackLevel?: number;
    range: number;
    attacks: AttackValue[];
    reloadSeconds: number;
    releaseSeconds: number;
    projectileSpeed: number;
    launchHeight: number;
    /** As `UnitRules.accuracyPercent`; a tower and a castle are both 100. */
    accuracyPercent?: number;
    /**
     * How close is too close. The DAT gives a watch tower and a castle a tile
     * of it, and Murder Holes is the technology that removes it.
     */
    minRange?: number;
  };
}

export interface ResourceNodeRules {
  /** DAT placement_side_terrain: at least one neighbouring tile must match. */
  placementSideTerrain?: number[];
  resource: ResourceKind;
  radius: number;
  amount: number;
  /** As `UnitRules.fogVisibility`: gaia's nodes are all 1. */
  fogVisibility?: number;
  /** As `BuildingRules.blastDefenseLevel`: a tree is 1, a bush or mine 0. */
  blastDefenseLevel?: number;
  /** The DAT's own minimap dot for the node, a palette colour; trees name none. */
  minimapColor?: [number, number, number];
  /** The DAT's unit class: 7 a bush, 33 a shore fish, 5 a deep-sea fish. A
   * gatherer's rate on it is keyed by this. */
  datClass?: number;
  /** The row of `terrain_restrictions` it may sit on; fish are row 19, the
   * water. Absent, the node stands on land. */
  terrainRestriction?: number;
  /** A villager's own rate on this node where the DAT gives the task its own
   * unit: the fisherman's 0.43 a second, against the forager's food rate. */
  villagerRatePerSecond?: number;
}

/**
 * Which civilisation the content was imported for, and what its tech tree
 * withholds. AoE2 civilisations are mostly defined by what they do *not* get:
 * the Britons have no Thumb Ring, no Paladin, no Hussar and no Bloodlines.
 * The depot ships a tree per civilisation and marks each of those nodes
 * `NotAvailable`, which is where these ids come from.
 */
export interface CivilizationRules {
  /** False for extracted, unverified profiles. Omitted on legacy/open profiles. */
  enabled?: boolean;
  internalName?: string;
  hudStyle?: string;
  key: string;
  /** The DAT's own name for it, which is not always the modern one. */
  name: string;
  /** What the reference calls it ("Britons"), from its string table. */
  displayName?: string;
  /** What the reference calls a computer player of it ("Henry V" ...). */
  computerNames?: string[];
  /** Imported opening scout (DAT resource263); absent/unknown uses scout-cavalry. */
  startingScout?: UnitKind;
  unavailable: {
    technologies: number[];
    units: number[];
    buildings: number[];
  };
}

/** Nobody's tree withholds anything, for the open-content fallback. */
export const OPEN_CIVILIZATION: CivilizationRules = {
  key: 'open',
  name: 'Open content',
  unavailable: { technologies: [], units: [], buildings: [] },
};

/**
 * A building's garrison, as the DAT states it (issue #75). `types` is the
 * `garrison_type` flag field over the editor's categories -- 1 villagers, 2
 * infantry and foot archers, 4 cavalry, 8 monks, 16 livestock, 32 siege --
 * so a town center and a tower (11) take villagers, foot soldiers and monks
 * and a castle (15) cavalry too. `healRate` is `garrison_heal_rate`, read
 * as hit points a second because the file gives it no unit. `volley` is
 * what it shoots: `base` arrows empty (the town center's own projectile is
 * -1, so its one is fired only once something inside adds to it), up to
 * `max`, the extra arrows being the secondary projectile unit's, with that
 * unit's own damage.
 */
export interface GarrisonRules {
  capacity: number;
  types: number;
  healRate: number;
  volley?: {
    base: number;
    max: number;
    /** Whether the building has a projectile of its own for the first
     * arrow; the town center's is -1, so all of its come from the garrison. */
    ownProjectile: boolean;
    arrowSpeed?: number;
    arrowAttacks?: AttackValue[];
    arrowUnitId?: number;
    arrowArt?: string;
  };
}

/** Which garrison category a DAT unit class falls in: the editor's table. */
export const GARRISON_CATEGORY: Record<number, number> = {
  59: 1,                      // King: civilian garrison category (engine adapter)
  4: 1,                       // villagers
  0: 2, 6: 2, 44: 2,          // foot archers, infantry and foot gunners (Janissary/Hand Cannoneer)
  12: 4, 36: 4, 47: 4,        // cavalry, cavalry archers, scouts
  18: 8,                      // monks
  58: 16, 9: 16, 10: 16,      // herdables and game
  13: 32, 51: 32, 54: 32,     // siege
};

export type VillagerGatherTask = 'forager' | 'farmer' | 'hunter' | 'shepherd'
  | 'fisher' | 'lumberjack' | 'goldminer' | 'stonemason';
export interface VillagerGatherRules { ratePerSecond: number; capacity: number; dropSites?: BuildingKind[] }

export interface GameRules {
  projectiles?: Record<string, ProjectileRules>;
  origin: 'fallback' | 'imported';
  civilization: CivilizationRules;
  /** Additional complete player rulesets. Gaia and map generation use the root.
   * A catalogue entry cannot contain another catalogue or override its key. */
  civilizations?: Record<string, Omit<GameRules, 'civilizations'>>;
  startingResources: Cost;
  startingPopulationCap: number;
  /** Match population ceiling, separate from housing. Absent in legacy bundles. */
  populationLimit?: number;
  units: Record<UnitKind, UnitRules>;
  buildings: Record<BuildingKind, BuildingRules>;
  nodes: Record<NodeKind, ResourceNodeRules>;
  gatherRatePerSecond: Record<ResourceKind, number>;
  carryCapacity: number;
  villagerGather: Record<VillagerGatherTask, VillagerGatherRules>;
  /**
   * What a full repair costs, as a fraction of the price: the DAT's player
   * attributes 271 (buildings) and 270 (units), both 0.5, charged as the
   * hit points come back (issue #74).
   */
  repairCostFraction: { building: number; unit: number };
  /** Named DAT initial values; presence does not imply a supported mechanic. */
  playerAttributes: Partial<Record<string, number>>;
  playerAttributeIds?: Record<string, number>;
  technologies: Record<TechKey, TechRules>;
  civilizationBonuses?: CivilizationBonuses;
  /**
   * The DAT's passability table: for each restriction row something here
   * obeys, the terrain ids it may stand on. "A land unit may not enter
   * water" is not a rule anywhere in this file; it is row 7 having no entry
   * for `Water, Shallow` -- and the shallows a villager wades through are
   * the same row having one for `Shallows`.
   */
  terrainRestrictions: Record<number, number[]>;
}

/** The rows the open fallback assumes when an entity names none. */
export const LAND_RESTRICTION = 7;
export const BUILDING_RESTRICTION = 4;

/**
 * Whether something obeying `row` may stand on `terrain`. A row the rules do
 * not carry refuses nothing -- the fallback lists the rows its own entities
 * name, and the importer lists every row an imported entity names, so an
 * unknown row is a new entity and not a hole in the table.
 *
 * Walkable/navigable shallows (DAT ids 4, 59; `is_water = 8`) are admitted on
 * every DAT row that admits the beach (2) except walls (row 10) -- matching
 * `empires2_x2_p1.dat` across all 22 shipped rows without mutating frozen
 * `FALLBACK_RULES` hashes or `manifest.json`.
 */
export function terrainAllows(rules: GameRules, row: number, terrain: number): boolean {
  const allowed = rules.terrainRestrictions[row];
  if (allowed === undefined) return true;
  if (allowed.includes(terrain)) return true;
  return SHALLOWS_TERRAINS.has(terrain) && row !== 10 && allowed.includes(2);
}

/**
 * The open-water terrains: the DAT's `is_water` is 1 (medium), 2 (deep) or
 * 4 (shallow water) for these, 8 for a walkable shallows, 16 for beach and
 * 32 for land.
 */
export const OPEN_WATER_TERRAINS: ReadonlySet<number> = new Set([1, 22, 23, 15, 96, 97, 98]);

/** Walkable and navigable shallows (`is_water = 8`: Shallows 4, Shallows Azure 59). */
export const SHALLOWS_TERRAINS: ReadonlySet<number> = new Set([4, 59]);

/** Whether a terrain is a walkable & ship-navigable shallows ford. */
export function isShallows(terrain: number): boolean {
  return SHALLOWS_TERRAINS.has(terrain);
}

/** Whether a restriction row admits any open water: a boat's row, or the dock's. */
export function rowAdmitsWater(rules: GameRules, row: number): boolean {
  return (rules.terrainRestrictions[row] ?? []).some(id => OPEN_WATER_TERRAINS.has(id));
}

/**
 * Whether something moving by `row` may stand on `terrain`. A row that
 * admits the sea is a boat's, and a boat is afloat or nowhere: the DAT lists
 * the beach in the ship rows (3, 13) as it does in the dock's (6), and it is
 * the engine that keeps a hull off the sand while letting hulls sail over
 * shallows (4, 59). Placement asks `terrainAllows` and gets the beach;
 * movement and spawning ask this.
 */
export function groundAllows(rules: GameRules, row: number, terrain: number): boolean {
  if (!terrainAllows(rules, row, terrain)) return false;
  return !rowAdmitsWater(rules, row) || OPEN_WATER_TERRAINS.has(terrain) || SHALLOWS_TERRAINS.has(terrain);
}

/** The restriction row an entity obeys: its own, or its category's default. */
export function restrictionOf(rules: GameRules, entity: Pick<Entity, 'kind' | 'convertedRules' | 'convertedBuildingRules'>): number {
  if (isBuilding(entity.kind)) {
    return (entity.convertedBuildingRules ?? rules.buildings[entity.kind as BuildingKind])?.terrainRestriction ?? BUILDING_RESTRICTION;
  }
  return (entity.convertedRules ?? rules.units[entity.kind as UnitKind])?.terrainRestriction ?? LAND_RESTRICTION;
}

/**
 * The land the open fallback's board can be painted with: the generator's
 * ids from `Arabia.rms`'s biomes plus the road and the two farm slots. The
 * fallback rows are the DAT's over this set and the shore: a walker (7, 20,
 * 28) and a wall (10) cross the beach, a building (4) and row 1 do not.
 */
/** Terrain slots added with Arabia mapgenVersion1; also bounds checkpoint compatibility. */
export const ARABIA_ADDED_TERRAINS = [17, 18, 20, 21, 41, 46, 56, 60, 76, 77, 83, 102, 105, 106, 113, 122, 128];
const FALLBACK_LAND_TERRAINS = [
  0, 3, 5, 6, 7, 9, 10, 11, 12, 13, 14, 19, 24, 29, 48, 71, 88, 89, 100, 104, 110, 117, 121,
  ...ARABIA_ADDED_TERRAINS.filter(id => id !== 46),
];
const FALLBACK_SHORE_TERRAINS = [...FALLBACK_LAND_TERRAINS, 2];
// DAT46 Quicksand: walkers 7/20/28 may cross, buildings 1/4 and walls10 may not.
const FALLBACK_WALK_TERRAINS = [...FALLBACK_SHORE_TERRAINS, 46];
/** Shallow and medium water, and the beach between them and the land. */
const FALLBACK_WATER_TERRAINS = [1, 23, 2];

export type FishNodeKind = 'shore-fish' | 'fish' | 'fish-salmon' | 'fish-dorado';
export type NodeKind = 'berries' | 'tree' | 'gold' | 'stone' | FishNodeKind;
export function isFishKind(node: string | undefined): node is FishNodeKind {
  return node === 'shore-fish' || node === 'fish' || node === 'fish-salmon' || node === 'fish-dorado';
}

/** Which node rules a resource plays by when it does not say (`Entity.node`). */
export const NODE_OF_RESOURCE: Record<ResourceKind, NodeKind> = {
  food: 'berries', wood: 'tree', gold: 'gold', stone: 'stone',
};

/**
 * Does this keep being drawn once its tile goes dark? The DAT answers for
 * everything gaia places -- resources, sheep, deer and boar are all
 * `fog_visibility` 1, and every unit a player trains is 0. Buildings are 0
 * too and are still remembered: that ghost is the engine's own last-seen
 * memory of the map, which no DAT field states.
 */
export function lingersInFog(rules: GameRules, entity: Entity): boolean {
  if (entity.kind === 'relic') return true;
  if (isBuilding(entity.kind)) return true;
  if (entity.kind === 'resource') {
    return entity.resourceKind !== undefined
      && rules.nodes[entity.node ?? NODE_OF_RESOURCE[entity.resourceKind]]?.fogVisibility === 1;
  }
  return rules.units[entity.kind as UnitKind]?.fogVisibility === 1;
}
/**
 * Which technologies exist is a property of the imported content and the
 * civilisation playing, not of this file: the Britons' tree carries forty-two
 * that this game can hold. The open fallback has three.
 */
export type TechKey = string;

/** One researchable technology, as the DAT records it. */
export interface TechRules {
  techId: number;
  /** What the reference calls it, from its own string table where imported. */
  name: string;
  /**
   * Its cell in the command grid, 1-15 across then down, from the DAT's
   * `research_locations[*].button_id`. A chain shares its cell -- Forging,
   * Iron Casting and Blast Furnace are all 1 -- so nothing moves when one
   * lands.
   */
  button?: number;
  /** The reference's tooltip, with its own markup (`<b>`, `<cost>`, `\n`). */
  help?: string;
  cost: Cost;
  researchSeconds: number;
  researchedAt: BuildingKind;
  requiresAge: number;
  /** The widgetui `Techs` sheet index for its button art. */
  iconId?: number;
  /**
   * Units this replaces with others. An upgrade is not a modifier: AoE2 turns
   * every militia you own into a man-at-arms and stops the barracks offering
   * the militia at all. The DAT states it as an `upgrade unit` effect command,
   * the same one the age technologies use on buildings.
   */
  upgrades?: { from: string; to: string }[];
  /** Age techs move the player on; everything else changes rules. */
  grantsAge?: number;
  /**
   * Technologies that have to be researched first. The DAT states them per
   * technology -- Iron Casting needs Forging, Hand Cart needs Wheelbarrow --
   * and without them a player could take Blast Furnace without ever taking
   * Forging and collect the same bonus for less.
   */
  requires?: string[];
  /** What it changes, decoded from the DAT's own effect commands. */
  requiredTechs?: number[];
  requiredTechCount?: number;
  effects: TechEffect[];
  /**
   * Attributes the DAT's effect carries that this game does not model, so a
   * technology that is only partly applied says so rather than looking whole.
   */
  unmodelled?: string[];
}

/**
 * One change a technology makes, as the DAT states it: an operation on an
 * attribute of something. The DAT addresses most of them to a whole unit
 * class -- Loom is "+15 hit points to class 4", not "+15 to the villager" --
 * and the importer resolves those against the entities this game has, so what
 * arrives here is already per-entity.
 *
 * `unit` is an imported entity key, which may be a unit kind, a building kind,
 * or one of the villager task variants that carry the gather rates.
 */
export interface TechEffect {
  /** One-shot DAT/XS grant, attached to its original automatic-tech gate. */
  spawn?: { building: BuildingKind; count: number } & (
    { unit: UnitKind; units?: never } | { unit?: never; units: UnitKind[] }
  );
  /** Repeatable resource-copy multipliers reapply after additive crop research. */
  reapplyMultiplier?: boolean;
  reapplyMultiplierFrom?: PlayerAttribute;
  projectileFrom?: string;
  projectileTo?: string;
  /** Absent on a player-level effect, which names no unit. */
  unit?: string;
  attribute?: TechAttribute;
  operation: 'set' | 'add' | 'multiply';
  amount: number;
  /** For `armor` and `attack`, which armour class the amount is against. */
  armorClass?: number;
  /** Calibrated per-command HP writes (Mongol branches286/288/287/388 only).
   * Absent for uncalibrated effects and legacy manifests. */
  integerHitPoints?: boolean;
  trainingIndex?: number;
  trainingBuilding?: BuildingKind;
  technologyId?: number;
  deathExplosion?: DeathExplosion;
  /**
   * A player attribute rather than a unit's -- the DAT's effect command type
   * 1, which addresses a resource id instead of a unit. The mill's
   * technologies are made of these: Horse Collar and Heavy Plow add 75 and
   * 125 to how much food a farm is built with, and change nothing about any
   * unit that this game models.
   */
  resource?: PlayerAttribute;
  healingAura?: HealingAura;
  killReward?: KillReward;
}

export interface KillReward {
  resource: PlayerAttribute;
  targets: { classId?: number; unitId?: number; amount: number }[];
}

export interface HealingAura {
  range: number;
  hitPointsPerSecond: number;
  targetClasses: number[];
  targetUnitIds?: number[];
  helpStringId: number;
}

/** A source conversion task, including target-specific permission and reach. */
export interface ConversionTask {
  unitId: number;
  classId: number;
  minSeconds: number;
  maxSeconds: number;
  range: number;
  requiredResource: number;
  failureMessage?: string;
}

export interface DeathExplosion {
  art: string;
  seconds: number;
  radius: number;
  level: number;
  attacks: AttackValue[];
}

/** Modelled research consumers; the imported initial attribute table is broader. */
export type PlayerAttribute = 'farmFoodAmount' | 'unitRepairCost' | 'buildingRepairCost'
  | 'relicRate' | 'convertResistMinAdj' | 'convertResistMaxAdj' | 'theocracy' | 'heresy'
  | 'spies' | 'tradeVigRate' | 'tributeInefficency' | 'huntingProductivity' | 'unitLimit'
  | 'convertBuilding' | 'convertPriest' | 'resource-29' | 'healRange' | 'healRateModifer'
  | 'researchCostMod' | 'startingFood' | 'startingWood' | 'startingGold' | 'startingStone' | 'spawnCap' | 'resource-69' | 'infantryKillReward';

export type TechAttribute =
  | 'hitPoints' | 'lineOfSight' | 'speed' | 'armor' | 'attack'
  | 'reloadSeconds' | 'accuracyPercent' | 'range' | 'minRange'
  | 'garrisonHealRate' | 'garrisonCapacity' | 'garrisonMaxProjectiles' | 'totalProjectiles' | 'populationSupport' | 'persistentPopulationSupport'
  | 'maxCharge' | 'chargeType' | 'chargeRangeModifier'
  | 'blastRadius' | 'searchRadius' | 'trainSeconds' | 'trainLocation' | 'researchSeconds' | 'deathExplosion' | 'garrisonFirepower'
  | 'workRate' | 'carryCapacity' | 'cost' | 'foodCost' | 'woodCost' | 'goldCost' | 'stoneCost'
  /** On a projectile: whether the shot leads a moving target. Ballistics. */
  | 'leadsTarget' | 'healingAura' | 'killReward';

export const AGE_NAMES = ['Dark Age', 'Feudal Age', 'Castle Age', 'Imperial Age'];

const cost = (food = 0, wood = 0, gold = 0, stone = 0): Cost => ({ food, wood, gold, stone });

// Open equivalents of the pinned DAT naval rows. Imported mode reads every
// value again from the owned entities; the common factory only saves repetition.
const ship = (hp: number, speed: number, los: number, wood: number, gold: number,
  age: number, seconds: number, button: number, attack: [number, number][],
  melee: number, pierce: number, range = 0, reload = 0, extra: Partial<UnitRules> = {}): UnitRules => ({
  hp, radius: 0.5, speed, lineOfSight: los, cost: cost(0, wood, gold), age,
  trainSeconds: seconds, trainButton: button, trainedAt: 'dock', popCost: 1,
  terrainRestriction: 3, datClass: 22,
  attacks: attack.map(([class_, amount]) => ({ class: class_, amount })),
  armors: [{ class: 16, amount: 0 }, { class: 4, amount: melee }, { class: 3, amount: pierce }, { class: 31, amount: 0 }],
  range, attackReloadSeconds: reload, attackReleaseSeconds: 0,
  blastDefenseLevel: 3, ...extra,
});
export const NAVAL_RULES: Record<NavalUnitKind, UnitRules> = {
  galley: ship(110, 1.36, 7, 90, 30, 1, 45, 2, [[11, 6], [3, 6], [17, 3], [60, 5]], 0, 3, 5, 3, { projectileSpeed: 6 }),
  'war-galley': ship(125, 1.36, 8, 90, 30, 2, 27, 2, [[11, 6], [3, 7], [17, 3], [60, 5]], 0, 4, 6, 3, { projectileSpeed: 6 }),
  galleon: ship(155, 1.36, 9, 90, 30, 3, 27, 2, [[11, 6], [3, 9], [17, 3], [60, 9]], 0, 6, 7, 3, { projectileSpeed: 6 }),
  hulk: ship(90, 1.42, 5, 75, 35, 1, 42, 3, [[4, 4], [21, -3], [41, 1]], 4, 1, 1, 1.75, { projectileSpeed: 3, projectilesPerAttack: 3 }),
  'war-hulk': ship(115, 1.42, 5, 75, 35, 2, 27, 3, [[4, 4], [21, -3], [41, 1]], 5, 1, 1, 1.5, { projectileSpeed: 3, projectilesPerAttack: 3 }),
  'fire-galley': ship(110, 1.36, 5, 75, 45, 1, 49, 4, [[11, 1], [4, 2], [60, 1]], 1, 4, 2.5, 0.25, { projectileSpeed: 3 }),
  'fire-ship': ship(120, 1.47, 5, 75, 45, 2, 27, 4, [[11, 2], [4, 3], [60, 1]], 2, 4, 2.5, 0.25, { projectileSpeed: 3 }),
  'fast-fire-ship': ship(140, 1.56, 6, 75, 45, 3, 27, 4, [[11, 3], [4, 4], [60, 1]], 3, 7, 2.5, 0.25, { projectileSpeed: 3 }),
  'demolition-raft': ship(40, 1.42, 6, 45, 80, 1, 45, 8, [[11, 180], [4, 75]], 0, 0, 0, 0, { selfDestruct: true, blastRadius: 2.5, blastAttackLevel: 2 }),
  'demolition-ship': ship(50, 1.52, 6, 45, 80, 2, 31, 8, [[11, 220], [4, 95]], 1, 0, 0, 0, { selfDestruct: true, blastRadius: 3, blastAttackLevel: 2 }),
  'heavy-demolition-ship': ship(70, 1.52, 6, 45, 80, 3, 31, 8, [[11, 280], [4, 120]], 2, 0, 0, 0, { selfDestruct: true, blastRadius: 3.25, blastAttackLevel: 2 }),
  'cannon-galleon': ship(120, 1.05, 15, 200, 150, 3, 46, 9, [[11, 200], [4, 50], [20, 25]], 0, 5, 13, 10,
    { projectileSpeed: 3.5, minRange: 3, blastRadius: 0.25, blastAttackLevel: 2 }),
  'transport-ship': ship(70, 1.45, 5, 125, 0, 0, 46, 6, [], 0, 2, 0, 0, { datClass: 20, transportCapacity: 20, terrainRestriction: 15 }),
  'trade-cog': ship(80, 1.65, 6, 100, 50, 1, 36, 7, [], 0, 6, 0, 0, { datClass: 2, radius: 0.3, tradeRatePerSecond: 0.375375, tradeCapacity: 200 }),
};
for (const kind of ['galley', 'war-galley', 'galleon', 'cannon-galleon'] as const) NAVAL_RULES[kind].armors.push({ class: 60, amount: 0 });
for (const kind of ['fire-galley', 'fire-ship', 'fast-fire-ship'] as const) NAVAL_RULES[kind].armors.push({ class: 41, amount: 0 });

// Current-build331 task125 work_value_1, calibrated on DE185872 (#259),
// not train time or animation duration. Legacy pinned task125 has work0:
// this explicit compatibility default also supports older manifests.
const TREBUCHET_PACKING_WORK = 50;

/**
 * DAT `EFFECT_ENABLE` building prerequisite chains (#405):
 * - Archery Range (`tech 147`) and Stable (`tech 25`) require Barracks (`122`)
 * - Market (`tech 148`) and Farm (`tech 216`) require Mill (`110`) or Inca
 *   Settlement (`1357`)
 * - Siege Workshop (`tech 149`) requires Blacksmith (`106`)
 *
 * Kept separate from `FALLBACK_RULES.buildings` and omitted on `BuildingRules`
 * unless explicitly present in `ManifestEntity.requiresBuildings` so frozen
 * `FALLBACK_RULES` and existing manifest `rulesHash` digests stay byte-identical.
 * Legacy replays through match format 18 carry no `buildingPrereqVersion`
 * marker and retain their recorded prerequisite-free construction.
 */
export const DEFAULT_BUILDING_PREREQUISITES: Readonly<Partial<Record<BuildingKind, readonly (readonly BuildingKind[])[]>>> = {
  'archery-range': [['barracks']],
  stable: [['barracks']],
  market: [['mill', 'settlement']],
  farm: [['mill', 'settlement']],
  'siege-workshop': [['blacksmith']],
};

/**
 * Authoritative AoE2:DE DAT (`empires2_x2_p1.dat`) simultaneous bulk-salvo
 * defaults (`break_off_combat & 16` + `projectile_spawning_area`) for the
 * mangonel line (#467). Used when a manifest predates explicit volley `bulk` /
 * `spawnArea` fields, and kept separate from `FALLBACK_RULES.units` so the
 * frozen pre-#118 `FALLBACK_RULES` checkpoint hash stays byte-identical.
 */
export const DEFAULT_BULK_VOLLEY: Readonly<Partial<Record<string, {
  readonly count: number;
  readonly intervalSeconds: number;
  readonly bulk: true;
  readonly spawnArea: readonly [number, number, number];
}>>> = {
  mangonel: { count: 6, intervalSeconds: 1 / 6, bulk: true, spawnArea: [1.0, 1.0, 99] },
  onager: { count: 8, intervalSeconds: 1 / 8, bulk: true, spawnArea: [1.25, 1.25, 99] },
  'dat-unit-588': { count: 10, intervalSeconds: 0.07, bulk: true, spawnArea: [1.5, 1.5, 99] },
};

/**
 * Open fallback rules for users without the owned game. Values approximate the
 * AoE2DE Dark Age slice; when the imported manifest is available,
 * `rulesFromManifest` replaces them with DAT-backed data.
 */
export const FALLBACK_RULES: GameRules = {
  origin: 'fallback',
  civilization: OPEN_CIVILIZATION,
  startingResources: cost(200, 200, 100),
  startingPopulationCap: 0,
  populationLimit: 200,
  units: {
    ...NAVAL_RULES,
    villager: {
      hp: 25, radius: 0.2, speed: 0.8, lineOfSight: 4, cost: cost(50), trainSeconds: 25,
      trainedAt: 'town-center', popCost: 1, trainButton: 1,
      datClass: 4, garrisonFirepower: -2.5,
      attacks: [{ class: 11, amount: 3 }, { class: 4, amount: 3 }, { class: 13, amount: 6 }],
      armors: [{ class: 4, amount: 0 }, { class: 3, amount: 0 }],
      attackReloadSeconds: 2, attackReleaseSeconds: 0.5,
      hunt: { range: 3, projectileSpeed: 7, launchHeight: 1.5, releaseSeconds: 0.5 },
      repair: { hitPointsPerSecond: 12.5, classFactors: { 13: 0.25, 51: 0.25, 54: 0.25 } },
    },
    militia: {
      hp: 40, radius: 0.2, speed: 0.9, lineOfSight: 4, cost: cost(50, 0, 20), trainSeconds: 21,
      trainedAt: 'barracks', popCost: 1, trainButton: 1,
      datClass: 6,
      attacks: [{ class: 4, amount: 4 }],
      armors: [{ class: 1, amount: 0 }, { class: 4, amount: 0 }, { class: 3, amount: 1 }],
      attackReloadSeconds: 2, attackReleaseSeconds: 0.5,
    },
    // What a militia becomes. Not trainable in its own right: AoE2 replaces
    // the militia at the barracks when the upgrade is researched, so its
    // `trainedAt` matters only for what the barracks offers afterwards.
    'man-at-arms': {
      age: 1,
      hp: 45, radius: 0.2, speed: 0.96, lineOfSight: 4, cost: cost(50, 0, 20), trainSeconds: 21,
      trainedAt: 'barracks', popCost: 1, trainButton: 1,
      datClass: 6,
      attacks: [{ class: 4, amount: 6 }],
      armors: [{ class: 1, amount: 0 }, { class: 4, amount: 0 }, { class: 3, amount: 1 }],
      attackReloadSeconds: 2, attackReleaseSeconds: 0.5,
    },
    spearman: {
      age: 1,
      hp: 45, radius: 0.2, speed: 1, lineOfSight: 4, cost: cost(35, 25), trainSeconds: 22,
      trainedAt: 'barracks', popCost: 1, trainButton: 2,
      datClass: 6,
      attacks: [{ class: 4, amount: 3 }, { class: 8, amount: 15 }, { class: 21, amount: 1 }],
      armors: [{ class: 1, amount: 0 }, { class: 4, amount: 0 }, { class: 3, amount: 0 }],
      attackReloadSeconds: 3, attackReleaseSeconds: 0.5,
    },
    // Herdables can be claimed and ordered; huntables bolt or bite.
    // Their food is what the DAT stores on the animal.
    sheep: {
      hp: 7, radius: 0.3, speed: 0.7, lineOfSight: 3, cost: cost(), trainSeconds: 0,
      trainedAt: 'town-center', popCost: 0,
      datClass: 58,
      attacks: [], armors: [{ class: 4, amount: 0 }, { class: 3, amount: 0 }],
      attackReloadSeconds: 0, attackReleaseSeconds: 0,
      foodAmount: 100, foodDecayPerSecond: 0.25, herdRange: 2.5,
      fogVisibility: 1,
    },
    deer: {
      terrainRestriction: 1,
      hp: 5, radius: 0.3, speed: 0.737, lineOfSight: 2, cost: cost(), trainSeconds: 0,
      trainedAt: 'town-center', popCost: 0,
      datClass: 9,
      attacks: [], armors: [{ class: 4, amount: 0 }, { class: 3, amount: 0 }],
      attackReloadSeconds: 0, attackReleaseSeconds: 0,
      foodAmount: 140, foodDecayPerSecond: 0.25,
      fogVisibility: 1,
      startle: { range: 1, distance: 1.5, restSeconds: [14, 20] },
    },
    boar: {
      hp: 75, radius: 0.5, speed: 0.8, lineOfSight: 4, cost: cost(), trainSeconds: 0,
      trainedAt: 'town-center', popCost: 0,
      datClass: 10,
      attacks: [{ class: 4, amount: 7 }, { class: 29, amount: 4 }, { class: 8, amount: 3 }, { class: 30, amount: 8 }],
      armors: [{ class: 4, amount: 0 }, { class: 3, amount: 0 }, { class: 24, amount: 0 }],
      attackReloadSeconds: 2, attackReleaseSeconds: 0,
      foodAmount: 340, foodDecayPerSecond: 0.4,
      fogVisibility: 1,
    },
    skirmisher: {
      age: 1,
      hp: 30, radius: 0.2, speed: 0.96, lineOfSight: 6, cost: cost(25, 35), trainSeconds: 26,
      trainedAt: 'archery-range', popCost: 1, trainButton: 2,
      datClass: 0, garrisonFirepower: 1,
      attacks: [{ class: 27, amount: 3 }, { class: 15, amount: 3 }, { class: 3, amount: 2 }, { class: 35, amount: 2 }],
      armors: [{ class: 4, amount: 0 }, { class: 15, amount: 0 }, { class: 3, amount: 3 }, { class: 31, amount: 0 }, { class: 38, amount: 0 }],
      attackReloadSeconds: 3, attackReleaseSeconds: 0.63,
      range: 4, minRange: 1, projectileSpeed: 7, launchHeight: 1.5,
    },
    // The Castle Age upgrades. Their numbers are the DAT's; like the
    // man-at-arms, none of them is trainable until its upgrade is researched.
    crossbowman: {
      age: 2,
      hp: 35, radius: 0.2, speed: 0.96, lineOfSight: 7, cost: cost(0, 25, 45), trainSeconds: 27,
      trainedAt: 'archery-range', popCost: 1, trainButton: 1,
      datClass: 0, garrisonFirepower: 1,
      attacks: [{ class: 27, amount: 3 }, { class: 21, amount: 0 }, { class: 3, amount: 5 }, { class: 17, amount: 0 }, { class: 13, amount: 0 }],
      armors: [{ class: 4, amount: 0 }, { class: 15, amount: 0 }, { class: 3, amount: 0 }, { class: 31, amount: 0 }],
      attackReloadSeconds: 2, attackReleaseSeconds: 0.35,
      range: 5, minRange: 1, projectileSpeed: 7, launchHeight: 1.5,
    },
    'elite-skirmisher': {
      age: 2,
      hp: 35, radius: 0.2, speed: 0.96, lineOfSight: 7, cost: cost(25, 35), trainSeconds: 22,
      trainedAt: 'archery-range', popCost: 1, trainButton: 2,
      datClass: 0, garrisonFirepower: 1,
      attacks: [{ class: 28, amount: 2 }, { class: 27, amount: 4 }, { class: 15, amount: 4 }, { class: 3, amount: 3 }, { class: 35, amount: 2 }],
      armors: [{ class: 4, amount: 0 }, { class: 15, amount: 0 }, { class: 3, amount: 4 }, { class: 31, amount: 0 }, { class: 38, amount: 0 }],
      attackReloadSeconds: 3, attackReleaseSeconds: 0.63,
      range: 5, minRange: 1, projectileSpeed: 7, launchHeight: 1.5,
    },
    pikeman: {
      age: 2,
      hp: 55, radius: 0.2, speed: 1, lineOfSight: 4, cost: cost(35, 25), trainSeconds: 22,
      trainedAt: 'barracks', popCost: 1, trainButton: 2,
      datClass: 6,
      attacks: [{ class: 29, amount: 1 }, { class: 21, amount: 1 }, { class: 5, amount: 25 }, { class: 4, amount: 4 }, { class: 8, amount: 22 }, { class: 16, amount: 16 }, { class: 30, amount: 18 }, { class: 35, amount: 7 }],
      armors: [{ class: 27, amount: 0 }, { class: 1, amount: 0 }, { class: 4, amount: 0 }, { class: 3, amount: 0 }, { class: 31, amount: 0 }],
      attackReloadSeconds: 3, attackReleaseSeconds: 0.5,
    },
    'light-cavalry': {
      age: 2,
      hp: 60, radius: 0.25, speed: 1.5, lineOfSight: 4, cost: cost(80), trainSeconds: 30,
      trainedAt: 'stable', popCost: 1, trainButton: 1,
      datClass: 12,
      attacks: [{ class: 25, amount: 10 }, { class: 4, amount: 7 }, { class: 11, amount: 0 }, { class: 21, amount: 0 }],
      armors: [{ class: 4, amount: 0 }, { class: 8, amount: 0 }, { class: 3, amount: 2 }, { class: 31, amount: 0 }],
      attackReloadSeconds: 2, attackReleaseSeconds: 0.5,
    },
    // The Imperial tier, generated from the DAT rather than transcribed. Like
    // every other upgrade target, none of these is trainable until its own
    // upgrade is researched.
    'long-swordsman': {
      age: 2,
      hp: 60, radius: 0.2, speed: 0.96, lineOfSight: 4.0,
      cost: cost(50, 0, 20, 0), trainSeconds: 21,
      trainedAt: 'barracks', popCost: 1, trainButton: 1,
      datClass: 6,
      attacks: [{ class: 29, amount: 6 }, { class: 21, amount: 3 }, { class: 4, amount: 9 }],
      armors: [{ class: 1, amount: 0 }, { class: 4, amount: 1 }, { class: 3, amount: 1 }, { class: 31, amount: 0 }],
      attackReloadSeconds: 2.0, attackReleaseSeconds: 0.0,
    },
    'two-handed-swordsman': {
      age: 3,
      hp: 65, radius: 0.2, speed: 0.96, lineOfSight: 5.0,
      cost: cost(50, 0, 20, 0), trainSeconds: 21,
      trainedAt: 'barracks', popCost: 1, trainButton: 1,
      datClass: 6,
      attacks: [{ class: 29, amount: 8 }, { class: 21, amount: 4 }, { class: 4, amount: 12 }],
      armors: [{ class: 1, amount: 0 }, { class: 4, amount: 1 }, { class: 3, amount: 1 }, { class: 31, amount: 0 }],
      attackReloadSeconds: 2.0, attackReleaseSeconds: 0.0,
    },
    champion: {
      age: 3,
      hp: 70, radius: 0.2, speed: 0.96, lineOfSight: 5.0,
      cost: cost(50, 0, 20, 0), trainSeconds: 21,
      trainedAt: 'barracks', popCost: 1, trainButton: 1,
      datClass: 6,
      attacks: [{ class: 29, amount: 8 }, { class: 21, amount: 4 }, { class: 4, amount: 14 }],
      armors: [{ class: 1, amount: 0 }, { class: 4, amount: 1 }, { class: 3, amount: 1 }, { class: 31, amount: 0 }],
      attackReloadSeconds: 2.0, attackReleaseSeconds: 0.0,
    },
    halberdier: {
      age: 3,
      hp: 60, radius: 0.2, speed: 1.0, lineOfSight: 4.0,
      cost: cost(35, 25, 0, 0), trainSeconds: 22,
      trainedAt: 'barracks', popCost: 1, trainButton: 2,
      datClass: 6,
      attacks: [{ class: 29, amount: 1 }, { class: 21, amount: 1 }, { class: 5, amount: 28 }, { class: 4, amount: 6 }, { class: 8, amount: 32 }, { class: 16, amount: 17 }, { class: 30, amount: 26 }, { class: 35, amount: 7 }],
      armors: [{ class: 27, amount: 0 }, { class: 1, amount: 0 }, { class: 4, amount: 0 }, { class: 3, amount: 0 }, { class: 31, amount: 0 }],
      attackReloadSeconds: 3.0, attackReleaseSeconds: 0.0,
    },
    arbalester: {
      age: 3,
      hp: 40, radius: 0.2, speed: 0.96, lineOfSight: 7.0,
      cost: cost(0, 25, 45, 0), trainSeconds: 27,
      trainedAt: 'archery-range', popCost: 1, trainButton: 1,
      datClass: 0, garrisonFirepower: 1,
      attacks: [{ class: 27, amount: 3 }, { class: 3, amount: 6 }],
      armors: [{ class: 4, amount: 0 }, { class: 15, amount: 0 }, { class: 3, amount: 0 }, { class: 31, amount: 0 }],
      attackReloadSeconds: 2.0, attackReleaseSeconds: 1.0,
      range: 5.0, projectileSpeed: 7, launchHeight: 1.5,
    },
    cavalier: {
      age: 3,
      hp: 120, radius: 0.25, speed: 1.35, lineOfSight: 4.0,
      cost: cost(60, 0, 75, 0), trainSeconds: 30,
      trainedAt: 'stable', popCost: 1, trainButton: 2,
      datClass: 12,
      attacks: [{ class: 4, amount: 12 }, { class: 39, amount: -3 }],
      armors: [{ class: 4, amount: 2 }, { class: 8, amount: 0 }, { class: 3, amount: 2 }, { class: 31, amount: 0 }],
      attackReloadSeconds: 1.8, attackReleaseSeconds: 1.3,
    },
    'heavy-cavalry-archer': {
      age: 3,
      hp: 60, radius: 0.25, speed: 1.4, lineOfSight: 6.0,
      cost: cost(0, 40, 60, 0), trainSeconds: 30,
      trainedAt: 'archery-range', popCost: 1, trainButton: 3,
      datClass: 36,
      attacks: [{ class: 27, amount: 4 }, { class: 3, amount: 7 }, { class: 39, amount: -3 }],
      armors: [{ class: 28, amount: 0 }, { class: 4, amount: 1 }, { class: 15, amount: 0 }, { class: 8, amount: 0 }, { class: 3, amount: 0 }, { class: 31, amount: 0 }],
      attackReloadSeconds: 2.0, attackReleaseSeconds: 2.3,
      range: 4.0, projectileSpeed: 7, launchHeight: 1.5,
    },
    'elite-longbowman': {
      age: 3,
      hp: 40, radius: 0.2, speed: 0.96, lineOfSight: 8.0,
      cost: cost(0, 35, 40, 0), trainSeconds: 18,
      trainedAt: 'castle', popCost: 1, trainButton: 1,
      datClass: 0, garrisonFirepower: 1,
      attacks: [{ class: 27, amount: 2 }, { class: 3, amount: 7 }],
      armors: [{ class: 4, amount: 0 }, { class: 15, amount: 0 }, { class: 3, amount: 1 }, { class: 19, amount: 0 }, { class: 31, amount: 0 }],
      attackReloadSeconds: 2.0, attackReleaseSeconds: 0.5,
      range: 6.0, projectileSpeed: 7, launchHeight: 1.5,
    },
    onager: {
      age: 3,
      abilityFlags: 26,
      hp: 60, radius: 0.5, speed: 0.6, lineOfSight: 10.0,
      cost: cost(0, 160, 135, 0), trainSeconds: 46,
      trainedAt: 'siege-workshop', popCost: 1, trainButton: 2,
      datClass: 13,
      attacks: [{ class: 11, amount: 45 }, { class: 4, amount: 50 }, { class: 20, amount: 12 }, { class: 37, amount: 50 }],
      armors: [{ class: 4, amount: 0 }, { class: 3, amount: 7 }, { class: 20, amount: 0 }, { class: 31, amount: 0 }],
      attackReloadSeconds: 6.0, attackReleaseSeconds: 0.0,
      range: 8.0, minRange: 3.0, projectileSpeed: 5, launchHeight: 1.5, blastRadius: 1.25, blastAttackLevel: 1,
      projectileArt: 'mangonel-stone',
    },
    /**
     * Packed: what it costs, how it moves, and no attack at all. What it can
     * do once it is set up is in `unpacked`.
     */
    trebuchet: {
      age: 3,
      hp: 150, radius: 0.5, speed: 0.8, lineOfSight: 19,
      cost: cost(0, 200, 200, 0), trainSeconds: 50,
      trainedAt: 'castle', popCost: 1, trainButton: 2,
      datClass: 51,
      attacks: [],
      armors: [{ class: 4, amount: 1 }, { class: 3, amount: 8 }, { class: 20, amount: 0 }, { class: 31, amount: 1 }],
      attackReloadSeconds: 10, attackReleaseSeconds: 0,
      unpacked: {
        attacks: [{ class: 11, amount: 250 }, { class: 3, amount: 200 }],
        range: 16, minRange: 4,
        attackReloadSeconds: 10, attackReleaseSeconds: 0.88,
        projectileSpeed: 3.5, projectileArt: 'trebuchet-rock', launchHeight: 1.5,
        accuracyPercent: 15, accuracyDispersion: 0.2,
        workRate: 4.5,
        seconds: TREBUCHET_PACKING_WORK / 4.5,
      },
    },
    'capped-ram': {
      infantryCapacity: 6,
      infantryCrew: { speed: 0.05, buildingAttack: 10 },
      age: 3,
      hp: 200, radius: 0.45, speed: 0.6, lineOfSight: 3.0,
      cost: cost(0, 160, 75, 0), trainSeconds: 36,
      trainedAt: 'siege-workshop', popCost: 1, trainButton: 1,
      datClass: 13,
      attacks: [{ class: 11, amount: 160 }, { class: 4, amount: 3 }, { class: 20, amount: 50 }],
      armors: [{ class: 4, amount: -2 }, { class: 3, amount: 190 }, { class: 17, amount: 1 }, { class: 20, amount: 0 }, { class: 31, amount: 0 }],
      attackReloadSeconds: 5.0, attackReleaseSeconds: 0.0,
      blastRadius: 1.5, blastAttackLevel: 2,
    },
    'scout-cavalry': {
      age: 1, terrainRestriction: 28,
      hp: 45, radius: 0.25, speed: 1.2, lineOfSight: 4, cost: cost(80), trainSeconds: 30,
      trainedAt: 'stable', popCost: 1, trainButton: 1,
      datClass: 47,
      attacks: [{ class: 25, amount: 6 }, { class: 4, amount: 3 }, { class: 39, amount: -3 }],
      armors: [{ class: 4, amount: 0 }, { class: 8, amount: 0 }, { class: 3, amount: 2 }, { class: 31, amount: 0 }],
      attackReloadSeconds: 2, attackReleaseSeconds: 0.4,
    },
    'trade-cart': {
      age: 1, terrainRestriction: 20,
      hp: 70, radius: 0.25, speed: 1.25, lineOfSight: 7, cost: cost(0, 100, 50), trainSeconds: 51,
      trainedAt: 'market', popCost: 1, trainButton: 1,
      datClass: 19,
      attacks: [],
      armors: [{ class: 4, amount: 0 }, { class: 3, amount: 0 }],
      attackReloadSeconds: 0, attackReleaseSeconds: 0,
      tradeRatePerSecond: 0.2875, tradeCapacity: 100,
    },
    'fishing-ship': {
      terrainRestriction: 13,
      hp: 50, radius: 0.4, speed: 1.26, lineOfSight: 5, cost: cost(0, 75), trainSeconds: 40,
      trainedAt: 'dock', popCost: 1, trainButton: 1,
      datClass: 21,
      attacks: [],
      armors: [{ class: 4, amount: 1 }, { class: 3, amount: 1 }, { class: 16, amount: 0 }],
      attackReloadSeconds: 0, attackReleaseSeconds: 0,
      gather: { ratePerSecond: 0.24, capacity: 15, classFactors: { 5: 1.75, 33: 1 }, trapFactor: 1.45 },
      dropSites: ['dock'],
    },
    archer: {
      age: 1,
      hp: 30, radius: 0.2, speed: 0.96, lineOfSight: 6, cost: cost(0, 25, 45), trainSeconds: 35,
      trainedAt: 'archery-range', popCost: 1, trainButton: 1,
      datClass: 0, garrisonFirepower: 1,
      attacks: [{ class: 3, amount: 4 }],
      armors: [{ class: 1, amount: 0 }, { class: 4, amount: 0 }, { class: 3, amount: 0 }],
      attackReloadSeconds: 2, attackReleaseSeconds: 0.35,
      range: 4, projectileSpeed: 7, launchHeight: 1.5,
    },
    knight: {
      age: 2,
      hp: 100, radius: 0.25, speed: 1.35, lineOfSight: 4, cost: cost(60, 0, 75), trainSeconds: 30,
      trainedAt: 'stable', popCost: 1, trainButton: 2,
      datClass: 12,
      attacks: [{ class: 4, amount: 10 }, { class: 39, amount: -3 }],
      armors: [{ class: 4, amount: 2 }, { class: 8, amount: 0 }, { class: 3, amount: 2 }, { class: 31, amount: 0 }],
      attackReloadSeconds: 1.8, attackReleaseSeconds: 0.67,
    },
    'cavalry-archer': {
      age: 2,
      hp: 50, radius: 0.25, speed: 1.4, lineOfSight: 5, cost: cost(0, 40, 60), trainSeconds: 37,
      trainedAt: 'archery-range', popCost: 1, trainButton: 3,
      datClass: 36,
      attacks: [{ class: 27, amount: 2 }, { class: 3, amount: 6 }, { class: 39, amount: -3 }],
      armors: [{ class: 28, amount: 0 }, { class: 4, amount: 0 }, { class: 15, amount: 0 }, { class: 3, amount: 0 }, { class: 31, amount: 0 }],
      attackReloadSeconds: 2, attackReleaseSeconds: 0.91,
      range: 4, projectileSpeed: 7, launchHeight: 2,
    },
    // The British unique unit: the castle's own, and the reason to build one.
    longbowman: {
      age: 2,
      hp: 35, radius: 0.2, speed: 0.96, lineOfSight: 7, cost: cost(0, 35, 40), trainSeconds: 18,
      trainedAt: 'castle', popCost: 1, trainButton: 1,
      datClass: 0, garrisonFirepower: 1,
      attacks: [{ class: 27, amount: 2 }, { class: 3, amount: 6 }],
      armors: [{ class: 4, amount: 0 }, { class: 15, amount: 0 }, { class: 3, amount: 0 }, { class: 19, amount: 0 }, { class: 31, amount: 0 }],
      attackReloadSeconds: 2, attackReleaseSeconds: 0.5,
      range: 5, projectileSpeed: 7, launchHeight: 1.65,
    },
    // Siege: slow, fragile against soldiers, and murderous against walls. The
    // ram's 150 against buildings and its -3 pierce armour are both the DAT's.
    'battering-ram': {
      infantryCapacity: 6,
      infantryCrew: { speed: 0.05, buildingAttack: 10 },
      age: 2,
      hp: 175, radius: 0.45, speed: 0.6, lineOfSight: 3, cost: cost(0, 160, 75), trainSeconds: 36,
      trainedAt: 'siege-workshop', popCost: 1, trainButton: 1,
      datClass: 13,
      attacks: [{ class: 11, amount: 150 }, { class: 4, amount: 2 }, { class: 20, amount: 40 }],
      armors: [{ class: 4, amount: -3 }, { class: 3, amount: 180 }, { class: 17, amount: 0 }, { class: 20, amount: 0 }, { class: 31, amount: 0 }],
      attackReloadSeconds: 5, attackReleaseSeconds: 0.5,
    },
    scorpion: {
      hp: 40, radius: 0.5, speed: 0.65, lineOfSight: 9,
      cost: cost(0, 75, 75), trainSeconds: 30, trainedAt: 'siege-workshop', trainButton: 3,
      popCost: 1, age: 2, datClass: 55, terrainRestriction: 20,
      attacks: [{ class: 3, amount: 11 }, { class: 4, amount: 0 }, { class: 11, amount: 3 }],
      armors: [{ class: 4, amount: 0 }, { class: 3, amount: 7 }, { class: 20, amount: 0 }],
      attackReloadSeconds: 3.6, attackReleaseSeconds: 0.6, range: 7, minRange: 2,
      projectileSpeed: 6, projectileArt: 'scorpion-bolt', launchHeight: 0.5,
      piercing: { radius: 0.1, attacks: [{ class: 3, amount: 5 }, { class: 11, amount: 1 }], unit: 'scorpion-bolt' },
    },
    king: {
      datId: 434, datClass: 59, hp: 75, radius: 0.3, speed: 1.32, lineOfSight: 6,
      terrainRestriction: 7, cost: cost(50), trainSeconds: 30, trainedAt: 'castle', trainable: false,
      conversionImmune: true, confirmDelete: true, popCost: 1, attacks: [],
      armors: [{ class: 4, amount: 0 }, { class: 3, amount: 0 }, { class: 31, amount: 0 }, { class: 36, amount: 0 }],
      attackReloadSeconds: 0, attackReleaseSeconds: 0, deathSeconds: 1, corpseSeconds: 300,
    },
    petard: {
      hp: 50, radius: 0.2, speed: 0.8, lineOfSight: 4, datClass: 35,
      cost: { food: 65, wood: 0, gold: 20, stone: 0 }, trainSeconds: 25,
      trainedAt: 'castle', trainButton: 3, popCost: 1, age: 2,
      attacks: [{ class: 26, amount: 100 }, { class: 11, amount: 500 }, { class: 4, amount: 25 },
        { class: 20, amount: 60 }, { class: 22, amount: 900 }],
      armors: [{ class: 4, amount: 0 }, { class: 3, amount: 2 }, { class: 31, amount: 0 }],
      attackReloadSeconds: 0, attackReleaseSeconds: 0, selfDestruct: true,
      detonateOnAttackOnly: true, blastRadius: 0.5, blastAttackLevel: 2, deathSeconds: 0.5, corpseSeconds: 0,
    },
    'siege-tower': {
      hp: 175, radius: 0.45, speed: 0.96, lineOfSight: 8, datClass: 13,
      terrainRestriction: 20, cost: { food: 0, wood: 100, gold: 120, stone: 0 },
      trainSeconds: 36, trainedAt: 'siege-workshop', trainButton: 14, popCost: 1, age: 2,
      attacks: [], armors: [{ class: 4, amount: -2 }, { class: 3, amount: 100 },
        { class: 17, amount: 0 }, { class: 20, amount: 0 }, { class: 31, amount: 0 }],
      attackReloadSeconds: 0, attackReleaseSeconds: 0, infantryCapacity: 10, passengerTypes: 11,
      infantryCrew: { speed: 0.05, buildingAttack: 0 }, unloadOverWall: { targetClass: 27 },
    },
    'heavy-scorpion': {
      hp: 60, radius: 0.5, speed: 0.65, lineOfSight: 9,
      cost: cost(0, 75, 75), trainSeconds: 30, trainedAt: 'siege-workshop', trainButton: 3,
      popCost: 1, age: 3, datClass: 55, terrainRestriction: 20,
      attacks: [{ class: 3, amount: 14 }, { class: 4, amount: 0 }, { class: 11, amount: 6 }],
      armors: [{ class: 4, amount: 1 }, { class: 3, amount: 8 }, { class: 20, amount: 0 }],
      attackReloadSeconds: 3.6, attackReleaseSeconds: 0.3, range: 7, minRange: 2,
      projectileSpeed: 6, projectileArt: 'heavy-scorpion-bolt', launchHeight: 0.5,
      piercing: { radius: 0.1, attacks: [{ class: 3, amount: 6 }, { class: 11, amount: 4 }], unit: 'heavy-scorpion-bolt' },
    },
    mangonel: {
      age: 2,
      abilityFlags: 26,
      hp: 50, radius: 0.5, speed: 0.6, lineOfSight: 9, cost: cost(0, 160, 135), trainSeconds: 46,
      trainedAt: 'siege-workshop', popCost: 1, trainButton: 2,
      datClass: 13,
      attacks: [{ class: 11, amount: 35 }, { class: 4, amount: 40 }, { class: 20, amount: 12 }, { class: 37, amount: 40 }],
      armors: [{ class: 4, amount: 0 }, { class: 3, amount: 6 }, { class: 20, amount: 0 }, { class: 31, amount: 0 }],
      attackReloadSeconds: 6, attackReleaseSeconds: 0.5,
      range: 7, minRange: 3, projectileSpeed: 3.5, launchHeight: 1.8, blastRadius: 1, blastAttackLevel: 2,
      projectileArt: 'mangonel-stone',
    },
    // No attack at all: a monk's work is mending its own side and preaching at
    // somebody else's.
    monk: {
      age: 2,
      hp: 30, radius: 0.2, speed: 0.7, lineOfSight: 11, cost: cost(0, 0, 100), trainSeconds: 51,
      trainedAt: 'monastery', popCost: 1, trainButton: 1,
      datClass: 18,
      attacks: [],
      armors: [{ class: 25, amount: 0 }, { class: 4, amount: 0 }, { class: 3, amount: 0 }, { class: 31, amount: 0 }],
      attackReloadSeconds: 1.6, attackReleaseSeconds: 0,
      heal: { hitPointsPerSecond: 1.25, range: 0 },
      convert: { minSeconds: 5, maxSeconds: 9, range: 9 },
    },
  },
  buildings: {
    ...BUILDING_ROSTER,
    'fish-trap': { hp: 250, radius: 0.5, lineOfSight: 1, terrainRestriction: 13, hillMode: 0,
      cost: cost(0, 100), buildSeconds: 40 / (0.24 * 3.57), popSupport: 0, buildable: true,
      builderKind: 'fishing-ship', buildButton: 1, age: 1, accepts: [], fishTrapAmount: 700,
      passable: true, blastDefenseLevel: 2, corpseSeconds: 60,
      armors: [{ class: 4, amount: 1 }, { class: 3, amount: 1 }, { class: 11, amount: 10 }, { class: 21, amount: 0 }] },
    'town-center': {
      hillMode: 2,
      hp: 2400, radius: 2, lineOfSight: 8, cost: cost(0, 275, 0, 100), buildSeconds: 150,
      popSupport: 5, buildable: true, buildButton: 11, additionalAge: 2,
      accepts: ['food', 'wood', 'gold', 'stone'],
      armors: [{ class: 21, amount: 0 }, { class: 11, amount: 0 }, { class: 4, amount: 3 }, { class: 3, amount: 5 }],
      confirmDelete: true,
      garrison: {
        capacity: 15, types: 11, healRate: 0.1,
        volley: { base: 1, max: 11, ownProjectile: false, arrowSpeed: 8, arrowAttacks: [{ class: 3, amount: 5 }] },
      },
      // The DAT's: 5 pierce at range 6 every 2 s, from 4 tiles up -- with
      // no projectile of its own, so it fires only the garrison's (#75).
      attack: {
        range: 6, attacks: [{ class: 3, amount: 5 }], reloadSeconds: 2, releaseSeconds: 0.35,
        projectileSpeed: 8, launchHeight: 4,
      },
    },
    barracks: {
      hillMode: 3,
      garrison: { capacity: 10, types: 0, healRate: 0.5 },
      hp: 1200, radius: 1.5, lineOfSight: 6, cost: cost(0, 175), buildSeconds: 50,
      popSupport: 0, buildable: true, accepts: [],
      armors: [{ class: 21, amount: 0 }, { class: 11, amount: 0 }, { class: 4, amount: 0 }, { class: 3, amount: 7 }],
      buildButton: 1,
    },
    house: {
      hillMode: 0,
      hp: 550, radius: 1, lineOfSight: 2, cost: cost(0, 25), buildSeconds: 25,
      popSupport: 5, buildable: true, accepts: [],
      armors: [{ class: 21, amount: 0 }, { class: 11, amount: 0 }, { class: 4, amount: -2 }, { class: 3, amount: 7 }],
      buildButton: 1,
    },
    mill: {
      hillMode: 3,
      hp: 600, radius: 1, lineOfSight: 6, cost: cost(0, 100), buildSeconds: 35,
      popSupport: 0, buildable: true, accepts: ['food'],
      armors: [{ class: 21, amount: 0 }, { class: 11, amount: 0 }, { class: 4, amount: 0 }, { class: 3, amount: 7 }],
      buildButton: 2,
    },
    'lumber-camp': {
      hillMode: 3,
      hp: 600, radius: 1, lineOfSight: 6, cost: cost(0, 100), buildSeconds: 35,
      popSupport: 0, buildable: true, accepts: ['wood'],
      armors: [{ class: 21, amount: 0 }, { class: 11, amount: 0 }, { class: 4, amount: 0 }, { class: 3, amount: 7 }],
      buildButton: 4,
    },
    'mining-camp': {
      hillMode: 3,
      hp: 600, radius: 1, lineOfSight: 6, cost: cost(0, 100), buildSeconds: 35,
      popSupport: 0, buildable: true, accepts: ['gold', 'stone'],
      armors: [{ class: 21, amount: 0 }, { class: 11, amount: 0 }, { class: 4, amount: 0 }, { class: 3, amount: 7 }],
      buildButton: 3,
    },
    farm: {
      hillMode: 0,
      minimapMode: 0,
      hp: 480, radius: 1.5, lineOfSight: 1, cost: cost(0, 60), buildSeconds: 15,
      // Nothing walks round a farm: the DAT gives it no collision height and
      // no obstruction class (issue #40).
      passable: true,
      popSupport: 0, buildable: true, accepts: [], farmAmount: 175,
      armors: [{ class: 21, amount: 0 }, { class: 11, amount: 0 }, { class: 4, amount: 0 }, { class: 3, amount: 0 }],
      buildButton: 6,
    },
    outpost: {
      hillMode: 0,
      hp: 500, radius: 0.5, lineOfSight: 12, cost: cost(0, 25, 0, 5), buildSeconds: 15,
      popSupport: 0, buildable: true, accepts: [],
      armors: [{ class: 21, amount: 0 }, { class: 11, amount: 0 }, { class: 4, amount: 0 }, { class: 3, amount: 3 }],
      buildButton: 6,
    },
    'watch-tower': {
      hillMode: 0,
      age: 1,
      hp: 850, radius: 0.5, lineOfSight: 8, cost: cost(0, 25, 0, 125), buildSeconds: 27,
      popSupport: 0, buildable: true, accepts: [],
      armors: [{ class: 21, amount: 0 }, { class: 11, amount: 0 }, { class: 4, amount: 0 }, { class: 3, amount: 8 }],
      attack: {
        range: 8, attacks: [{ class: 3, amount: 5 }], reloadSeconds: 2, releaseSeconds: 0.35,
        projectileSpeed: 7, launchHeight: 5,
      },
      buildButton: 9,
      confirmDelete: true,
      garrison: {
        capacity: 5, types: 11, healRate: 0.1,
        volley: { base: 1, max: 5, ownProjectile: true, arrowSpeed: 7, arrowAttacks: [{ class: 3, amount: 5 }] },
      },
    },
    'archery-range': {
      hillMode: 3,
      garrison: { capacity: 10, types: 0, healRate: 0.5 },
      age: 1,
      hp: 1500, radius: 1.5, lineOfSight: 6, cost: cost(0, 175), buildSeconds: 50,
      popSupport: 0, buildable: true, accepts: [],
      armors: [{ class: 21, amount: 0 }, { class: 11, amount: 0 }, { class: 4, amount: 0 }, { class: 3, amount: 7 }],
      buildButton: 2,
    },
    blacksmith: {
      hillMode: 3,
      age: 1,
      hp: 1800, radius: 1.5, lineOfSight: 6, cost: cost(0, 150), buildSeconds: 40,
      popSupport: 0, buildable: true, accepts: [],
      armors: [{ class: 21, amount: 0 }, { class: 11, amount: 0 }, { class: 4, amount: 0 }, { class: 3, amount: 7 }],
      buildButton: 7,
    },
    market: {
      hillMode: 3,
      garrison: { capacity: 10, types: 0, healRate: 0 },
      age: 1,
      hp: 1800, radius: 1.5, lineOfSight: 6, cost: cost(0, 175), buildSeconds: 60,
      popSupport: 0, buildable: true, accepts: [],
      armors: [{ class: 21, amount: 0 }, { class: 11, amount: 0 }, { class: 4, amount: 0 }, { class: 3, amount: 7 }],
      buildButton: 8,
    },
    'palisade-wall': {
      datClass: 27,
      hillMode: 0,
      terrainRestriction: 10,
      hp: 150, radius: 0.5, lineOfSight: 2, cost: cost(0, 3), buildSeconds: 7,
      popSupport: 0, buildable: true, accepts: [],
      armors: [{ class: 21, amount: 0 }, { class: 11, amount: 0 }, { class: 4, amount: 0 }, { class: 3, amount: 2 }],
      buildButton: 7,
    },
    'palisade-gate': {
      hillMode: 0,
      terrainRestriction: 10,
      hp: 240, radius: 1, footprint: { x: 1, y: 0.5 }, passableForOwner: true,
      lineOfSight: 6, cost: cost(0, 30), buildSeconds: 30,
      popSupport: 0, buildable: true, accepts: [],
      armors: [{ class: 21, amount: 0 }, { class: 11, amount: 0 }, { class: 4, amount: 2 }, { class: 3, amount: 4 }],
    },
    stable: {
      hillMode: 3,
      garrison: { capacity: 10, types: 0, healRate: 0.25 },
      age: 1,
      hp: 1500, radius: 1.5, lineOfSight: 6, cost: cost(0, 175), buildSeconds: 50,
      popSupport: 0, buildable: true, accepts: [],
      armors: [{ class: 21, amount: 0 }, { class: 11, amount: 0 }, { class: 4, amount: 0 }, { class: 3, amount: 7 }],
      buildButton: 3,
    },
    monastery: {
      hillMode: 3,
      garrison: { capacity: 10, types: 0, healRate: 1.5 },
      age: 2,
      hp: 2100, radius: 1.5, lineOfSight: 6, cost: cost(0, 175), buildSeconds: 40,
      popSupport: 0, buildable: true, accepts: [],
      armors: [{ class: 21, amount: 0 }, { class: 11, amount: 0 }, { class: 4, amount: 0 }, { class: 3, amount: 7 }],
      buildButton: 9,
      confirmDelete: true,
    },
    'siege-workshop': {
      hillMode: 3,
      garrison: { capacity: 10, types: 0, healRate: 0 },
      age: 2,
      hp: 1500, radius: 2, lineOfSight: 6, cost: cost(0, 200), buildSeconds: 40,
      popSupport: 0, buildable: true, accepts: [],
      armors: [{ class: 21, amount: 0 }, { class: 11, amount: 0 }, { class: 4, amount: 0 }, { class: 3, amount: 7 }],
      buildButton: 4,
    },
    dock: {
      hillMode: 3,
      garrison: { capacity: 10, types: 0, healRate: 0 },
      terrainRestriction: 6,
      hp: 1800, radius: 1.5, lineOfSight: 8, cost: cost(0, 150), buildSeconds: 35,
      popSupport: 0, buildable: true, accepts: ['food'],
      armors: [{ class: 21, amount: 0 }, { class: 11, amount: 0 }, { class: 4, amount: 0 }, { class: 3, amount: 7 }],
      buildButton: 5,
    },
    // Trains nothing; it is where the technologies that do not belong to a
    // barracks or a blacksmith are researched, Ballistics chief among them.
    university: {
      hillMode: 3,
      age: 2,
      hp: 2100, radius: 2, lineOfSight: 6, cost: cost(0, 200), buildSeconds: 60,
      popSupport: 0, buildable: true, accepts: [],
      armors: [{ class: 21, amount: 0 }, { class: 11, amount: 0 }, { class: 4, amount: 0 }, { class: 3, amount: 7 }],
      buildButton: 10,
    },
    /**
     * Five tiles across, 4800 hit points, and 3500 build seconds spread across
     * however many villagers are on it -- all the DAT's own numbers. It stands
     * there and it can be knocked down. The opt-in Wonder victory setting
     * starts its completion countdown; automatic map-size policy remains
     * calibration work under#110.
     */
    wonder: {
      hillMode: 3,
      age: 3,
      hp: 4800, radius: 2.5, lineOfSight: 8, cost: cost(0, 1000, 1000, 1000),
      buildSeconds: 3500,
      popSupport: 0, buildable: true, accepts: [],
      armors: [{ class: 0, amount: 0 }, { class: 11, amount: 0 }, { class: 4, amount: 3 },
               { class: 3, amount: 10 }, { class: 31, amount: 3 }],
      buildButton: 12,
      confirmDelete: true,
    },
    // Stone, slow to raise, and the only building besides the town center that
    // both shoots and houses people: the DAT gives it 20 population support.
    castle: {
      hillMode: 3,
      age: 2,
      hp: 4800, radius: 2, lineOfSight: 11, cost: cost(0, 0, 0, 650), buildSeconds: 200,
      popSupport: 20, buildable: true, accepts: [],
      armors: [{ class: 26, amount: 0 }, { class: 21, amount: 0 }, { class: 11, amount: 8 }, { class: 4, amount: 8 }, { class: 3, amount: 11 }, { class: 31, amount: 8 }],
      attack: {
        range: 8, attacks: [{ class: 27, amount: 2 }, { class: 3, amount: 11 }],
        reloadSeconds: 2, releaseSeconds: 0.35, projectileSpeed: 7, launchHeight: 4,
      },
      buildButton: 13,
      confirmDelete: true,
      garrison: {
        capacity: 20, types: 15, healRate: 0.2,
        volley: { base: 5, max: 21, ownProjectile: true, arrowSpeed: 7, arrowAttacks: [{ class: 3, amount: 11 }] },
      },
    },
  } satisfies Omit<Record<BuildingKind, BuildingRules>, 'settlement'> as unknown as Record<BuildingKind, BuildingRules>, // completed by the non-enumerable settlement below
  nodes: {
    berries: { resource: 'food', radius: 0.5, amount: 125, fogVisibility: 1, blastDefenseLevel: 0 },
    tree: { resource: 'wood', radius: 0.5, amount: 100, fogVisibility: 1, blastDefenseLevel: 1 },
    gold: { resource: 'gold', radius: 0.5, amount: 800, fogVisibility: 1, blastDefenseLevel: 0 },
    stone: { resource: 'stone', radius: 0.5, amount: 350, fogVisibility: 1, blastDefenseLevel: 0 },
    'shore-fish': {
      resource: 'food', radius: 0.5, amount: 200, fogVisibility: 1, blastDefenseLevel: 0,
      datClass: 33, terrainRestriction: 19, villagerRatePerSecond: 0.43,
      placementSideTerrain: [2, 35],
    },
    fish: {
      resource: 'food', radius: 1, amount: 225, fogVisibility: 1, blastDefenseLevel: 0,
      datClass: 5, terrainRestriction: 19, villagerRatePerSecond: 0.43,
    },
    'fish-salmon': {
      resource: 'food', radius: 1, amount: 225, fogVisibility: 1, blastDefenseLevel: 0,
      datClass: 5, terrainRestriction: 19, villagerRatePerSecond: 0.43,
    },
    'fish-dorado': {
      resource: 'food', radius: 1, amount: 225, fogVisibility: 1, blastDefenseLevel: 0,
      datClass: 5, terrainRestriction: 19, villagerRatePerSecond: 0.43,
    },
  },
  gatherRatePerSecond: { food: 0.31, wood: 0.39, gold: 0.38, stone: 0.36 },
  carryCapacity: 10,
  villagerGather: {
    forager: { ratePerSecond: 0.31, capacity: 10, dropSites: ['town-center', 'mill'] },
    farmer: { ratePerSecond: 0.53, capacity: 10, dropSites: ['town-center', 'mill'] },
    hunter: { ratePerSecond: 0.41, capacity: 35, dropSites: ['town-center', 'mill'] },
    shepherd: { ratePerSecond: 0.33, capacity: 10, dropSites: ['town-center', 'mill'] },
    fisher: { ratePerSecond: 0.43, capacity: 10, dropSites: ['town-center', 'mill', 'dock'] },
    lumberjack: { ratePerSecond: 0.39, capacity: 10, dropSites: ['town-center', 'lumber-camp'] },
    goldminer: { ratePerSecond: 0.38, capacity: 10, dropSites: ['town-center', 'mining-camp'] },
    stonemason: { ratePerSecond: 0.36, capacity: 10, dropSites: ['town-center', 'mining-camp'] },
  },
  repairCostFraction: { building: 0.5, unit: 0.5 },
  playerAttributes: { spies: 0, tradeVigRate: 0.3, tributeInefficency: 0.3 },
  terrainRestrictions: {
    3: [1, 2, 4, 22, 23, 35, 59], 15: [1, 2, 4, 22, 23, 35, 59], 30: [1, 2, 4, 22, 23, 35, 59],
    1: FALLBACK_LAND_TERRAINS, 4: FALLBACK_LAND_TERRAINS, 7: FALLBACK_WALK_TERRAINS,
    10: FALLBACK_SHORE_TERRAINS, 20: FALLBACK_WALK_TERRAINS, 28: FALLBACK_WALK_TERRAINS,
    // The water rows: 6 the dock and 13 the fishing ship take the sea and
    // the beach, 19 the fish the sea alone.
    6: FALLBACK_WATER_TERRAINS, 13: FALLBACK_WATER_TERRAINS, 19: [1, 23],
  },
  technologies: {
    guilds: { techId: 15, name: 'Guilds', button: 4, cost: cost(300, 0, 200), researchSeconds: 50,
      researchedAt: 'market', requiresAge: 3, effects: [{ resource: 'tradeVigRate', operation: 'set', amount: 0.15 }] },
    coinage: { techId: 23, name: 'Coinage', button: 3, cost: cost(200, 0, 100), researchSeconds: 70,
      researchedAt: 'market', requiresAge: 2, effects: [{ resource: 'tributeInefficency', operation: 'set', amount: 0.2 }] },
    banking: { techId: 17, name: 'Banking', button: 3, cost: cost(300, 0, 200), researchSeconds: 70,
      researchedAt: 'market', requiresAge: 3, requires: ['coinage'], effects: [{ resource: 'tributeInefficency', operation: 'set', amount: 0 }] },
    spies: { techId: 408, name: 'Spies', button: 14, cost: cost(0, 0, 200), researchSeconds: 1,
      researchedAt: 'castle', requiresAge: 3, effects: [{ resource: 'spies', operation: 'set', amount: 1 }] },
    ...BUILDING_TECHS,
    warships: { techId: 34, name: 'Medium Warships', button: 12, cost: cost(0, 150, 100), researchSeconds: 50,
      researchedAt: 'dock', requiresAge: 2, effects: [], upgrades: [
        { from: 'galley', to: 'war-galley' }, { from: 'fire-galley', to: 'fire-ship' }, { from: 'hulk', to: 'war-hulk' }] },
    'heavy-warships': { techId: 35, name: 'Heavy Warships', button: 12, cost: cost(0, 400, 315), researchSeconds: 65,
      researchedAt: 'dock', requiresAge: 3, requires: ['warships'], effects: [], upgrades: [
        { from: 'war-galley', to: 'galleon' }, { from: 'fire-ship', to: 'fast-fire-ship' }] },
    'demolition-ship': { techId: 905, name: 'Demolition Ship', button: 13, cost: cost(0, 50, 100), researchSeconds: 50,
      researchedAt: 'dock', requiresAge: 2, effects: [], upgrades: [{ from: 'demolition-raft', to: 'demolition-ship' }] },
    'heavy-demolition-ship': { techId: 244, name: 'Heavy Demolition Ship', button: 13, cost: cost(0, 250, 300), researchSeconds: 50,
      researchedAt: 'dock', requiresAge: 3, requires: ['demolition-ship'], effects: [], upgrades: [{ from: 'demolition-ship', to: 'heavy-demolition-ship' }] },
    loom: {
      techId: 22, name: 'Loom', cost: cost(0, 0, 50), researchSeconds: 25,
      researchedAt: 'town-center', requiresAge: 0, button: 6,
      effects: [
        { unit: 'villager', attribute: 'hitPoints', operation: 'add', amount: 15 },
        { unit: 'villager', attribute: 'armor', operation: 'add', amount: 1, armorClass: 4 },
        { unit: 'villager', attribute: 'armor', operation: 'add', amount: 2, armorClass: 3 },
      ],
    },
    'feudal-age': {
      techId: 101, name: 'Feudal Age', cost: cost(500), researchSeconds: 130, button: 11,
      researchedAt: 'town-center', requiresAge: 0, grantsAge: 1, effects: [],
    },
    'castle-age': {
      techId: 102, name: 'Castle Age', cost: cost(800, 0, 200), researchSeconds: 160, button: 11,
      researchedAt: 'town-center', requiresAge: 1, grantsAge: 2, effects: [],
    },
  },
};

// Settlement (DAT 2556/2558/2560) is Inca-only imported content, not open-content
// game data. The type needs an entry, so the open rules carry an inert,
// non-buildable placeholder that is deliberately NON-ENUMERABLE: hashes, clones and
// iteration see the unchanged open rules (the frozen #118 checkpoint exception
// depends on that), while direct lookups stay type-complete. Imported profiles
// always supply their own enumerable `settlement`.
Object.defineProperty(FALLBACK_RULES.buildings, 'settlement', {
  enumerable: false,
  value: {
    hp: 0, radius: 0, lineOfSight: 0, cost: cost(0, 0), buildSeconds: 0,
    popSupport: 0, buildable: false, accepts: [], armors: [],
  } satisfies BuildingRules,
});

interface ManifestEntity {
  packingWork?: number;
  volley?: {
    count: number;
    intervalSeconds: number;
    secondaryId?: number;
    bulk?: boolean;
    spawnArea?: [number, number, number];
  };
  alternateAttack?: Omit<AlternateAttack, 'projectile'> & { projectileId: number };
  fireCharge?: FireChargeRules;
  attackApproach?: UnitRules['attackApproach'];
  availabilityId?: number;
  ageStats?: BuildingRules['ageStats'];
  gate?: boolean;
  workRate?: number;
  accepts?: ResourceKind[];
  acceptsLivestock?: boolean;
  hillMode?: number;
  minimapMode?: number;
  projectile?: { hitMode?: number; vanishMode?: number };
  placementSideTerrain?: number[];
  hitPoints: number;
  regenerationPerMinute?: number;
  collision: [number, number];
  terrainRestriction?: number;
  /** Nothing walks round it: no collision height, no obstruction class, and
   * no annexes to carry one (issue #40). */
  passable?: boolean;
  lineOfSight: number;
  speedTilesPerSecond?: number;
  cost?: Partial<Record<ResourceKind, number>>;
  populationCost?: number;
  train?: { buildingId: number; seconds: number; button?: number };
  trainLocations?: { buildingId: number; seconds: number; button?: number; hotkeyTextId?: number }[];
  build?: { builderId: number; seconds: number; button?: number; sourceId?: number; additionalAge?: number };
  combat?: {
    secondAttackReleaseSeconds?: number;
    abilityFlags?: number;
    reloadSeconds: number;
    frameDelay: number;
    minimumRange?: number;
    maximumRange?: number;
    projectileUnitId?: number;
    /** The projectile unit's own travel speed, tiles a second. */
    projectileSpeed?: number;
    launchOffset?: number[];
    blastRadius?: number;
    blastDamage?: number;
    blastAttackLevel?: number;
    /** The DAT's `accuracy_percent`: how often a shot is aimed true. */
    accuracyPercent?: number;
    /** ...and `accuracy_dispersion`: how far a miss lands from the aim, in tiles. */
    accuracyDispersion?: number;
    attacks: AttackValue[];
    armors: AttackValue[];
  };
  /** The DAT's `blast_defense_level`: units 3, buildings 2, trees 1, else 0. */
  blastDefenseLevel?: number;
  /** The DAT's `minimap_color`, resolved through the palette; gaia's resources carry one. */
  minimapColor?: [number, number, number];
  /** The DAT's `hero_mode` bit 32: Delete asks first. */
  confirmDelete?: boolean;
  conversionImmune?: boolean;
  heal?: { hitPointsPerSecond: number; range: number };
  repair?: { hitPointsPerSecond: number; classFactors: Record<string, number> };
  garrison?: {
    capacity: number; types: number; healRate: number;
    volley?: { base: number; max: number; arrowUnitId?: number; arrowSpeed?: number; arrowAttacks?: AttackValue[] };
  };
  garrisonFirepower?: number;
  convert?: UnitRules['convert'];
  searchRadius?: number;
  transportCapacity?: number;
  infantryCapacity?: number;
  passengerTypes?: number;
  infantryCrew?: UnitRules['infantryCrew'];
  treeUnitId?: number;
  unloadOverWall?: UnitRules['unloadOverWall'];
  selfDestruct?: boolean;
  detonateOnAttackOnly?: boolean;
  projectilesPerAttack?: number;
  foodAmount?: number;
  foodDecayPerSecond?: number;
  requires?: string[];
  requiresBuildings?: BuildingKind[][];
  gather?: { resource: ResourceKind; ratePerSecond: number; capacity: number; classFactors?: Record<string, number>; trapFactor?: number; dropSites?: number[] };
  dropSites?: number[];
  class?: number;
  trade?: { ratePerSecond: number; capacity: number; buildingId: number };
  age?: number;
  id?: number;
  /** The import spec's role for the entity; projectiles are flight art. */
  category?: string;
  deathSeconds?: number;
  corpseSeconds?: number;
  /** The DAT's `fog_visibility`; 1 keeps it drawn once its tile goes dark. */
  fogVisibility?: number;
  storage?: Partial<Record<ResourceKind, number>>;
  popSupport?: number;
  animations?: Record<string, { frameSeconds: number }>;
}

export interface BonusTechnology {
  requiredTechs: number[];
  requiredTechCount: number;
  /** Public research key, or automatic-<DAT id> for a hidden node. */
  key: string;
  automatic: boolean;
  disabled?: boolean;
  /** DAT type-102: a completed branch disables this still-unresearched node. */
  disabledByTechs?: number[];
  age?: number;
  /** Building completion supplies otherwise unsatisfiable shadow techs. */
  triggeredByBuildings?: string[];
  /** Original research location; automatic bonuses use their prerequisite gates. */
  researchedAt?: string;
  effects: TechEffect[];
  upgrades?: { from: string; to: string }[];
  unmodelled?: string[];
}

export interface CivilizationBonuses {
  /** DAT technology IDs; -1/-2 are the initial tree/team effect nodes. */
  nodes: Record<string, BonusTechnology>;
  treeEffectId: number;
  teamEffectId: number;
}

interface ManifestTech {
  techId: number;
  name: string;
  button?: number;
  /** The reference's strings for it: name, button description and tooltip. */
  text?: { name?: string; description?: string; help?: string };
  cost?: Partial<Record<ResourceKind, number>>;
  researchSeconds: number;
  researchedAt: number;
  requiresAge: number;
  iconId?: number;
  grantsAge?: number;
  requires?: string[];
  requiredTechs?: number[];
  requiredTechCount?: number;
  upgrades?: { from: string; to: string }[];
  effects?: TechEffect[];
  unmodelled?: string[];
}

export interface ContentManifest {
  civilizationBonuses?: CivilizationBonuses;
  entities: Record<string, ManifestEntity>;
  /** Complete per-civilisation profiles; no implicit inheritance from a rival. */
  civilizations?: Record<string, Omit<ContentManifest, 'civilizations'> & { civilization: CivilizationRules }>;
  /** Source inventory only. A catalogue entry does not make a profile playable. */
  civilizationCatalog?: Record<string, CivilizationRules & {
    datIndex: number; treeFile: string; era: 'base'; extracted: boolean;
    roster: Record<string, unknown>[]; missingRoster: number[];
    playerAttributes: Record<string, number>; treeEffectId: number; teamEffectId: number;
    emblemImage?: string; techTreeImage?: string; uniqueUnitImages: string[];
  }>;
  technologies?: Record<string, ManifestTech>;
  civilization?: CivilizationRules & { datIndex?: number; treeFile?: string };
  /** All named initial player attributes, including unmodelled mechanics. */
  playerAttributes?: Partial<Record<string, number>>;
  /** Manifest key -> DAT resource index, named by the owned Constants.xs. */
  playerAttributeIds?: Record<string, number>;
  /** Per restriction row, the shipped terrain ids it may stand on. */
  terrainRestrictions?: Record<string, number[]>;
}


const manifestCost = (entity: ManifestEntity): Cost =>
  cost(entity.cost?.food ?? 0, entity.cost?.wood ?? 0, entity.cost?.gold ?? 0, entity.cost?.stone ?? 0);

// Zero-amount entries stay: armor-class membership decides bonus damage.
const attackValues = (values: AttackValue[] | undefined): AttackValue[] => values ?? [];

/** Build DAT-backed rules from the imported content manifest. */
export function rulesFromManifest(manifest: ContentManifest): GameRules {
  const e = manifest.entities;
  // The DAT names each shooter's projectile unit; where the importer carries
  // that unit as flight art, the shot draws with it (issue #30 -- the
  // trebuchet's rock existed and nothing referenced it).
  const projectileArtById = new Map<number, string>();
  for (const [key, entity] of Object.entries(e)) {
    if (entity.category === 'projectile' && entity.id !== undefined) {
      projectileArtById.set(entity.id, key);
    }
  }
  const projectileArt = (key: string): string | undefined => {
    const id = e[key]?.combat?.projectileUnitId;
    return id === undefined ? undefined : projectileArtById.get(id);
  };
  const projectiles: Record<string, ProjectileRules> = {};
  for (const [key, entity] of Object.entries(e)) {
    if (entity.category !== 'projectile') continue;
    const attacks = attackValues(entity.combat?.attacks);
    projectiles[key] = { key, speed: entity.speedTilesPerSecond ?? 0,
      ignoresArmor: !!((entity.combat?.abilityFlags ?? 0) & 1),
      attacks, blastRadius: entity.combat?.blastRadius ?? 0,
      blastAttackLevel: (entity.combat?.blastAttackLevel ?? 3) & 3,
      accuracyPercent: entity.combat?.accuracyPercent ?? 100,
      accuracyDispersion: entity.combat?.accuracyDispersion ?? 0,
      ...(entity.projectile?.hitMode === 1 && entity.projectile.vanishMode === 1 ? { piercing: { radius: entity.collision[0], attacks, unit: key } } : {}),
      ...(entity.projectile?.hitMode === 1 && entity.projectile.vanishMode === 0 ? { interceptRadius: entity.collision[0] } : {}),
    };
  }
  const piercing = (key: string): UnitRules['piercing'] => {
    const art = projectileArt(key);
    const bolt = art ? e[art] : undefined;
    return bolt?.projectile?.hitMode === 1 && bolt.projectile.vanishMode === 1
      ? { radius: bolt.collision[0], attacks: attackValues(bolt.combat?.attacks), unit: art! }
      : undefined;
  };
  const buildingKindOf = new Map<number, BuildingKind>();
  for (const [key, entity] of Object.entries(e)) {
    if (entity.id !== undefined && key in FALLBACK_RULES.buildings) buildingKindOf.set(entity.id, key as BuildingKind);
  }
  const resolveVolley = (key: string): UnitRules['volley'] => {
    const raw = e[key].volley;
    if (!raw) return undefined;
    const defaults = DEFAULT_BULK_VOLLEY[key];
    const bulk = raw.bulk ?? (defaults?.bulk ?? (((e[key].combat?.abilityFlags ?? 0) & 16) !== 0 ? true : undefined));
    const spawnArea = raw.spawnArea ?? defaults?.spawnArea;
    return {
      ...raw,
      secondary: projectiles[projectileArtById.get(raw.secondaryId ?? -1) ?? ''],
      ...(bulk !== undefined ? { bulk } : {}),
      ...(spawnArea !== undefined ? { spawnArea: [spawnArea[0], spawnArea[1], spawnArea[2]] as const } : {}),
    };
  };
  // A manifest generated before an entity existed must not break the game: fall
  // back to that entity's open-content rules and keep everything else imported.
  const unit = (key: string, trainedAt: BuildingKind): UnitRules => {
    const fallback = FALLBACK_RULES.units[key as UnitKind];
    if (!e[key]) return { ...fallback, trainedAt };
    return {
      trainable: key === 'king' ? false : fallback?.trainable,
      conversionImmune: e[key].conversionImmune ?? fallback?.conversionImmune,
      confirmDelete: e[key].confirmDelete ?? fallback?.confirmDelete,
      hp: e[key].hitPoints,
      regenerationPerMinute: e[key].regenerationPerMinute,
      abilityFlags: e[key].combat?.abilityFlags,
      fireCharge: e[key].fireCharge,
      attackApproach: e[key].attackApproach,
      volley: resolveVolley(key),
      alternateAttack: e[key].alternateAttack ? { ...e[key].alternateAttack!, projectile: projectiles[projectileArtById.get(e[key].alternateAttack!.projectileId)!] } : undefined,
      radius: e[key].collision[0],
      speed: e[key].speedTilesPerSecond ?? 0.8,
      lineOfSight: e[key].lineOfSight,
      terrainRestriction: e[key].terrainRestriction ?? fallback?.terrainRestriction,
      cost: manifestCost(e[key]),
      trainSeconds: e[key].train?.seconds ?? 25,
      trainButton: e[key].train?.button ?? fallback?.trainButton,
      trainedAt,
      trainLocations: e[key].trainLocations?.map(row => ({ ...row, building: buildingKindOf.get(row.buildingId) })),
      popCost: e[key].populationCost ?? 1,
      attacks: attackValues(e[key].combat?.attacks),
      armors: attackValues(e[key].combat?.armors),
      attackReloadSeconds: e[key].combat?.reloadSeconds ?? 2,
      attackReleaseSeconds: Math.round(
        (e[key].combat?.frameDelay ?? 10) * (e[key].animations?.attack?.frameSeconds ?? 0.05) * 100,
      ) / 100,
      secondAttackReleaseSeconds: e[key].combat?.secondAttackReleaseSeconds,
      age: e[key].age ?? fallback?.age,
      range: e[key].combat?.maximumRange || fallback?.range,
      minRange: e[key].combat?.minimumRange || fallback?.minRange,
      projectileSpeed: e[key].combat?.projectileSpeed ?? fallback?.projectileSpeed,
      projectileArt: projectileArt(key) ?? fallback?.projectileArt,
      interceptRadius: projectiles[projectileArt(key) ?? '']?.interceptRadius,
      piercing: piercing(key) ?? fallback?.piercing,
      launchHeight: e[key].combat?.launchOffset?.[2] ?? fallback?.launchHeight,
      blastRadius: e[key].combat?.blastRadius ?? fallback?.blastRadius,
      blastDamage: e[key].combat?.blastDamage ?? fallback?.blastDamage,
      searchRadius: e[key].searchRadius ?? fallback?.searchRadius,
      blastAttackLevel: e[key].combat?.blastAttackLevel === undefined ? fallback?.blastAttackLevel : e[key].combat!.blastAttackLevel! & 3,
      blastDefenseLevel: e[key].blastDefenseLevel ?? fallback?.blastDefenseLevel,
      // Zero task range is the engine default. Teuton resource90=8 and owned
      // +100% healing-range help constrain that default to4 (ledger).
      heal: e[key].heal ? { ...e[key].heal, range: e[key].heal.range || 4 } : fallback?.heal,
      // The repairer is the builder's own task unit; the villager carries it.
      repair: (key === 'villager' ? e['villager-builder']?.repair : undefined) ?? fallback?.repair,
      datClass: e[key].class ?? fallback?.datClass,
      garrisonFirepower: e[key].garrisonFirepower ?? fallback?.garrisonFirepower,
      convert: e[key].convert ?? fallback?.convert,
      fogVisibility: e[key].fogVisibility ?? fallback?.fogVisibility,
      ...(e[key].minimapColor ? { minimapColor: e[key].minimapColor } : {}),
      accuracyPercent: e[key].combat?.accuracyPercent ?? fallback?.accuracyPercent,
      accuracyDispersion: e[key].combat?.accuracyDispersion ?? fallback?.accuracyDispersion,
      deathSeconds: e[key].deathSeconds ?? fallback?.deathSeconds,
      corpseSeconds: e[key].corpseSeconds ?? fallback?.corpseSeconds,
      datId: e[key].id,
      treeUnitId: e[key].treeUnitId,
      transportCapacity: e[key].transportCapacity ?? fallback?.transportCapacity,
      infantryCapacity: e[key].infantryCapacity ?? fallback?.infantryCapacity,
      passengerTypes: e[key].passengerTypes ?? fallback?.passengerTypes,
      infantryCrew: e[key].infantryCrew ?? fallback?.infantryCrew,
      unloadOverWall: e[key].unloadOverWall ?? fallback?.unloadOverWall,
      selfDestruct: e[key].selfDestruct ?? fallback?.selfDestruct,
      detonateOnAttackOnly: e[key].detonateOnAttackOnly ?? fallback?.detonateOnAttackOnly,
      projectilesPerAttack: e[key].projectilesPerAttack ?? fallback?.projectilesPerAttack,
      requires: e[key].requires,
      tradeRatePerSecond: e[key].trade?.ratePerSecond ?? fallback?.tradeRatePerSecond,
      tradeCapacity: e[key].trade?.capacity ?? fallback?.tradeCapacity,
      // A gatherer of its own kind: the fishing ship's rate, hold and
      // per-class factors, and the buildings the DAT lets it bank at (by
      // unit id, turned back into our kinds; a site not imported is dropped).
      gather: e[key].gather?.classFactors
        ? {
          ratePerSecond: e[key].gather!.ratePerSecond,
          capacity: e[key].gather!.capacity,
          classFactors: e[key].gather!.classFactors!,
          trapFactor: e[key].gather!.trapFactor,
        }
        : fallback?.gather,
      dropSites: e[key].gather?.dropSites !== undefined
        ? e[key].gather!.dropSites!.map(id => buildingKindOf.get(id)).filter((kind): kind is BuildingKind => !!kind)
        : e[key].dropSites && fallback?.dropSites
        ? e[key].dropSites!.map(id => buildingKindOf.get(id)).filter((kind): kind is BuildingKind => !!kind)
        : fallback?.dropSites,
    };
  };
  /** Gaia's animals: their own rules plus the food the DAT stores on them. */
  const animal = (key: AnimalKind): UnitRules => {
    const fallback = FALLBACK_RULES.units[key];
    return {
      ...unit(key, fallback.trainedAt),
      popCost: 0,
      foodAmount: e[key]?.storage?.food ?? fallback.foodAmount,
      foodDecayPerSecond: e[key]?.foodDecayPerSecond ?? fallback.foodDecayPerSecond,
      // Legacy/owned claim range and herdable eligibility. New Gaia claims add
      // collision radius to LOS in updateAnimals (#330 inferred geometry).
      herdRange: fallback.herdRange === undefined ? undefined : e[key]?.lineOfSight ?? fallback.herdRange,
      // Which animals startle is a rule; how close you have to come is the
      // DAT's `search_radius` for that animal.
      startle: fallback.startle && {
        ...fallback.startle,
        range: e[key]?.searchRadius ?? fallback.startle.range,
      },
    };
  };
  const building = (key: string, buildable: boolean): BuildingRules => {
    const fallback = FALLBACK_RULES.buildings[key as BuildingKind];
    if (!e[key]) return { ...fallback, buildable };
    // Pre-#177 manifests read the finished TC's unusable train row. Keep
    // those playable with the source-matched open construction values.
    const legacyTownCenter = key === 'town-center' && e[key].build?.sourceId === undefined;
    return {
      datId: e[key].id,
      conversionImmune: e[key].conversionImmune ?? fallback.conversionImmune,
      requires: e[key].requires ?? fallback.requires,
      ...(e[key].requiresBuildings !== undefined ? { requiresBuildings: e[key].requiresBuildings }
        : fallback.requiresBuildings !== undefined ? { requiresBuildings: fallback.requiresBuildings } : {}),
      workRate: e[key].workRate,
      availabilityId: e[key].availabilityId,
      ageStats: e[key].ageStats,
      gateOpening: e[key].gate ? 1 : fallback.gateOpening,
      deathSeconds: e[key].deathSeconds ?? fallback.deathSeconds,
      corpseSeconds: e[key].corpseSeconds ?? fallback.corpseSeconds,
      age: e[key].age ?? fallback.age,
      hp: e[key].hitPoints,
      radius: e[key].collision[0],
      lineOfSight: e[key].lineOfSight,
      terrainRestriction: e[key].terrainRestriction ?? fallback.terrainRestriction,
      hillMode: e[key].hillMode ?? fallback.hillMode,
      minimapMode: e[key].minimapMode ?? fallback.minimapMode,
      cost: legacyTownCenter ? fallback.cost : manifestCost(e[key]),
      buildSeconds: legacyTownCenter ? fallback.buildSeconds : e[key].build?.seconds ?? 25,
      additionalAge: e[key].build?.additionalAge ?? fallback.additionalAge,
      popSupport: e[key].popSupport ?? 0,
      abilityFlags: e[key].combat?.abilityFlags,
      buildable: buildable && !(manifest.civilization?.unavailable.buildings ?? [])
        .includes(e[key].availabilityId ?? e[key].id ?? -1),
      armors: attackValues(e[key].combat?.armors),
      // Which resources a drop site takes, what a farm holds, and whether a
      // building shoots are gameplay roles, not DAT fields the importer reads.
      accepts: e[key].accepts ?? fallback.accepts,
      acceptsLivestock: e[key].acceptsLivestock,
      farmAmount: e[key].storage?.food ?? fallback.farmAmount,
      buildButton: e[key].build?.button ?? fallback.buildButton,
      // The DAT's collision box is a pair of half-extents; only a gate's two
      // differ. Whether that footprint is a doorway is a role, not a field.
      footprint: fallback.footprint && { x: e[key].collision[0], y: e[key].collision[1] },
      passableForOwner: fallback.passableForOwner,
      passable: e[key].passable ?? fallback.passable,
      blastDefenseLevel: e[key].blastDefenseLevel ?? fallback.blastDefenseLevel,
      datClass: e[key].class ?? fallback.datClass,
      confirmDelete: e[key].confirmDelete ?? fallback.confirmDelete,
      garrison: e[key].garrison
        ? {
          capacity: e[key].garrison.capacity,
          types: e[key].garrison.types,
          healRate: e[key].garrison.healRate,
          volley: e[key].garrison.volley && {
            base: e[key].garrison.volley.base,
            max: e[key].garrison.volley.max,
            ownProjectile: e[key].combat?.projectileUnitId !== undefined,
            arrowSpeed: e[key].garrison.volley.arrowSpeed ?? fallback.garrison?.volley?.arrowSpeed,
            arrowAttacks: e[key].garrison.volley.arrowAttacks ?? fallback.garrison?.volley?.arrowAttacks,
            arrowUnitId: e[key].garrison.volley.arrowUnitId,
            arrowArt: e[key].garrison.volley.arrowUnitId === undefined
              ? undefined : projectileArtById.get(e[key].garrison.volley.arrowUnitId),
          },
        }
        : fallback.garrison,
      attack: fallback.attack && {
        ...fallback.attack,
        projectileArt: projectileArt(key),
        projectileSpeed: e[key].combat?.projectileSpeed ?? fallback.attack.projectileSpeed,
        blastRadius: e[key].combat?.blastRadius,
        blastAttackLevel: (e[key].combat?.blastAttackLevel ?? 2) & 3,
        range: e[key].combat?.maximumRange || fallback.attack.range,
        launchHeight: e[key].combat?.launchOffset?.[2] ?? fallback.attack.launchHeight,
        attacks: attackValues(e[key].combat?.attacks).length
          ? attackValues(e[key].combat?.attacks)
          : fallback.attack.attacks,
        reloadSeconds: e[key].combat?.reloadSeconds ?? fallback.attack.reloadSeconds,
        accuracyPercent: e[key].combat?.accuracyPercent ?? fallback.attack.accuracyPercent,
        minRange: e[key].combat?.minimumRange ?? fallback.attack.minRange,
      },
    };
  };
  const node = (key: string, resource: ResourceKind, fallbackKey: NodeKind): ResourceNodeRules => {
    if (!e[key]) return FALLBACK_RULES.nodes[fallbackKey];
    return {
      resource,
      radius: e[key].collision[0],
      amount: e[key].storage?.[resource] ?? FALLBACK_RULES.nodes[fallbackKey].amount,
      fogVisibility: e[key].fogVisibility ?? FALLBACK_RULES.nodes[fallbackKey].fogVisibility,
      blastDefenseLevel: e[key].blastDefenseLevel ?? FALLBACK_RULES.nodes[fallbackKey].blastDefenseLevel,
      ...(e[key].minimapColor ? { minimapColor: e[key].minimapColor } : {}),
      datClass: e[key].class ?? FALLBACK_RULES.nodes[fallbackKey].datClass,
      placementSideTerrain: e[key].placementSideTerrain ?? FALLBACK_RULES.nodes[fallbackKey].placementSideTerrain,
      terrainRestriction: e[key].terrainRestriction ?? FALLBACK_RULES.nodes[fallbackKey].terrainRestriction,
      // The fisherman is the villager's own task unit for both fish classes
      // (56, VMFIS, at 0.43 a second), where the forager's food rate is 0.31.
      villagerRatePerSecond: FALLBACK_RULES.nodes[fallbackKey].villagerRatePerSecond === undefined
        ? undefined
        : e['villager-fisher']?.gather?.ratePerSecond ?? FALLBACK_RULES.nodes[fallbackKey].villagerRatePerSecond,
    };
  };
  const result: GameRules = {
    projectiles,
    origin: 'imported',
    // Each profile names its own units and tree. The root is also Gaia/map
    // input; alternative profiles never inherit its player-specific rules.
    civilization: manifest.civilization
      ? {
        key: manifest.civilization.key,
        enabled: manifest.civilization.enabled,
        internalName: manifest.civilization.internalName,
        hudStyle: manifest.civilization.hudStyle,
        name: manifest.civilization.name,
        displayName: manifest.civilization.displayName,
        computerNames: manifest.civilization.computerNames,
        ...(manifest.civilization.startingScout !== undefined
          ? { startingScout: manifest.civilization.startingScout } : {}),
        unavailable: {
          technologies: [...manifest.civilization.unavailable.technologies],
          units: [...manifest.civilization.unavailable.units],
          buildings: [...manifest.civilization.unavailable.buildings],
        },
      }
      : OPEN_CIVILIZATION,
    // A game setting, not a DAT value (`civs[1].resources[0..3]` are 0): the
    // reference's Standard start. Decided on issue #109.
    startingResources: cost(200, 200, 100, 200),
    startingPopulationCap: 0,
    populationLimit: 200,
    units: {
      // A villager hunting is the DAT's hunter unit: its reach and its arrow
      // ride along on the plain villager, used only against animals.
      villager: {
        ...unit('villager', 'town-center'),
        hunt: e['villager-hunter']?.combat?.maximumRange
          ? {
            range: e['villager-hunter'].combat!.maximumRange!,
            projectileSpeed: e['villager-hunter'].combat!.projectileSpeed
              ?? FALLBACK_RULES.units.villager.hunt!.projectileSpeed,
            launchHeight: e['villager-hunter'].combat!.launchOffset?.[2]
              ?? FALLBACK_RULES.units.villager.hunt!.launchHeight,
            releaseSeconds: Math.round(
              (e['villager-hunter'].combat!.frameDelay ?? 10)
              * (e['villager-hunter'].animations?.attack?.frameSeconds ?? 0.05) * 100,
            ) / 100,
          }
          : FALLBACK_RULES.units.villager.hunt,
      },
      militia: unit('militia', 'barracks'),
      'man-at-arms': unit('man-at-arms', 'barracks'),
      pikeman: unit('pikeman', 'barracks'),
      crossbowman: unit('crossbowman', 'archery-range'),
      'elite-skirmisher': unit('elite-skirmisher', 'archery-range'),
      'light-cavalry': unit('light-cavalry', 'stable'),
      'long-swordsman': unit('long-swordsman', 'barracks'),
      'two-handed-swordsman': unit('two-handed-swordsman', 'barracks'),
      champion: unit('champion', 'barracks'),
      halberdier: unit('halberdier', 'barracks'),
      cavalier: unit('cavalier', 'stable'),
      'capped-ram': unit('capped-ram', 'siege-workshop'),
      arbalester: unit('arbalester', 'archery-range'),
      'heavy-cavalry-archer': unit('heavy-cavalry-archer', 'archery-range'),
      'elite-longbowman': unit('elite-longbowman', 'castle'),
      onager: unit('onager', 'siege-workshop'),
      spearman: unit('spearman', 'barracks'),
      archer: { ...unit('archer', 'archery-range'), range: FALLBACK_RULES.units.archer.range },
      skirmisher: unit('skirmisher', 'archery-range'),
      'scout-cavalry': unit('scout-cavalry', 'stable'),
      knight: unit('knight', 'stable'),
      'cavalry-archer': unit('cavalry-archer', 'archery-range'),
      longbowman: unit('longbowman', 'castle'),
      'battering-ram': unit('battering-ram', 'siege-workshop'),
      king: unit('king', 'castle'),
      petard: unit('petard', 'castle'),
      'siege-tower': unit('siege-tower', 'siege-workshop'),
      mangonel: unit('mangonel', 'siege-workshop'),
      scorpion: unit('scorpion', 'siege-workshop'),
      'heavy-scorpion': unit('heavy-scorpion', 'siege-workshop'),
      monk: unit('monk', 'monastery'),
      // Current-build task125 names deployed42 and supplies the work for both
      // transitions; legacy tasks use the calibrated compatibility default.
      // Kataparuto modifies the deployed rate, not this work.
      trebuchet: {
        ...unit('trebuchet', 'castle'),
        attacks: [],
        unpacked: {
          ...FALLBACK_RULES.units.trebuchet.unpacked!,
          unit: 'trebuchet-unpacked',
          seconds: (e.trebuchet?.packingWork ?? TREBUCHET_PACKING_WORK)
            / (e['trebuchet-unpacked']?.workRate ?? FALLBACK_RULES.units.trebuchet.unpacked!.workRate!),
          workRate: e['trebuchet-unpacked']?.workRate ?? FALLBACK_RULES.units.trebuchet.unpacked!.workRate,
          lineOfSight: e['trebuchet-unpacked']?.lineOfSight,
          searchRadius: e['trebuchet-unpacked']?.searchRadius,
          armors: e['trebuchet-unpacked']?.combat?.armors
            ? attackValues(e['trebuchet-unpacked'].combat.armors) : undefined,
          attacks: attackValues(e['trebuchet-unpacked']?.combat?.attacks).length
            ? attackValues(e['trebuchet-unpacked']?.combat?.attacks)
            : FALLBACK_RULES.units.trebuchet.unpacked!.attacks,
          range: e['trebuchet-unpacked']?.combat?.maximumRange
            ?? FALLBACK_RULES.units.trebuchet.unpacked!.range,
          minRange: e['trebuchet-unpacked']?.combat?.minimumRange
            ?? FALLBACK_RULES.units.trebuchet.unpacked!.minRange,
          attackReloadSeconds: e['trebuchet-unpacked']?.combat?.reloadSeconds
            ?? FALLBACK_RULES.units.trebuchet.unpacked!.attackReloadSeconds,
          attackReleaseSeconds: (e['trebuchet-unpacked']?.combat?.frameDelay ?? 24)
            * (e['trebuchet-unpacked']?.animations?.attack?.frameSeconds ?? 0.0367),
          projectileSpeed: e['trebuchet-rock']?.speedTilesPerSecond
            ?? FALLBACK_RULES.units.trebuchet.unpacked!.projectileSpeed,
          projectileArt: projectileArt('trebuchet-unpacked')
            ?? FALLBACK_RULES.units.trebuchet.unpacked!.projectileArt,
          launchHeight: e['trebuchet-unpacked']?.combat?.launchOffset?.[2]
            ?? FALLBACK_RULES.units.trebuchet.unpacked!.launchHeight,
          blastRadius: e['trebuchet-unpacked']?.combat?.blastRadius
            ?? FALLBACK_RULES.units.trebuchet.unpacked!.blastRadius,
          blastAttackLevel: e['trebuchet-unpacked']?.combat?.blastAttackLevel
            ?? FALLBACK_RULES.units.trebuchet.unpacked!.blastAttackLevel,
          accuracyPercent: e['trebuchet-unpacked']?.combat?.accuracyPercent
            ?? FALLBACK_RULES.units.trebuchet.unpacked!.accuracyPercent,
          accuracyDispersion: e['trebuchet-unpacked']?.combat?.accuracyDispersion
            ?? FALLBACK_RULES.units.trebuchet.unpacked!.accuracyDispersion,
        },
      },
      sheep: animal('sheep'),
      deer: animal('deer'),
      boar: animal('boar'),
      'fishing-ship': unit('fishing-ship', 'dock'),
      ...Object.fromEntries(Object.keys(NAVAL_RULES).map(key => [key, unit(key, 'dock')])) as Record<NavalUnitKind, UnitRules>,
      'trade-cart': {
        ...unit('trade-cart', 'market'),
        tradeRatePerSecond: e['trade-cart']?.trade?.ratePerSecond
          ?? FALLBACK_RULES.units['trade-cart'].tradeRatePerSecond,
        tradeCapacity: e['trade-cart']?.trade?.capacity
          ?? FALLBACK_RULES.units['trade-cart'].tradeCapacity,
      },
    },
    buildings: {
      ...Object.fromEntries(Object.keys(BUILDING_ROSTER).map(key => [key, building(key, !!e[key])])) as typeof BUILDING_ROSTER,
      'town-center': building('town-center', true),
      barracks: building('barracks', true),
      house: building('house', true),
      mill: building('mill', true),
      'lumber-camp': building('lumber-camp', true),
      'mining-camp': building('mining-camp', true),
      farm: {
        ...building('farm', true),
        // How much food a farm is built with is a player attribute in the DAT
        // (resource 36), not the farm unit's storage -- which is why the mill's
        // technologies change it and why 175 was hand-written here until the
        // importer went looking. See `PlayerAttribute`.
        farmAmount: manifest.playerAttributes?.farmFoodAmount
          ?? FALLBACK_RULES.buildings.farm.farmAmount,
      },
      outpost: building('outpost', true),
      'watch-tower': building('watch-tower', true),
      'archery-range': building('archery-range', true),
      blacksmith: building('blacksmith', true),
      market: building('market', true),
      dock: building('dock', true),
      'fish-trap': { ...building('fish-trap', true), builderKind: 'fishing-ship',
        fishTrapAmount: e['fish-trap']?.foodAmount ?? FALLBACK_RULES.buildings['fish-trap'].fishTrapAmount },
      stable: building('stable', true),
      monastery: building('monastery', true),
      'siege-workshop': building('siege-workshop', true),
      university: building('university', true),
      wonder: building('wonder', true),
      castle: building('castle', true),
      'palisade-wall': building('palisade-wall', true),
      'palisade-gate': building('palisade-gate', true),
      settlement: building('settlement', !!e.settlement),
    },
    nodes: {
      berries: node('berries', 'food', 'berries'),
      tree: node('tree-oak', 'wood', 'tree'),
      gold: node('gold', 'gold', 'gold'),
      stone: node('stone', 'stone', 'stone'),
      'shore-fish': node('shore-fish', 'food', 'shore-fish'),
      fish: node('fish', 'food', 'fish'),
      'fish-salmon': node('fish-salmon', 'food', 'fish-salmon'),
      'fish-dorado': node('fish-dorado', 'food', 'fish-dorado'),
    },
    gatherRatePerSecond: {
      food: e['villager-forager']?.gather?.ratePerSecond ?? FALLBACK_RULES.gatherRatePerSecond.food,
      wood: e['villager-lumberjack']?.gather?.ratePerSecond ?? FALLBACK_RULES.gatherRatePerSecond.wood,
      gold: e['villager-goldminer']?.gather?.ratePerSecond ?? FALLBACK_RULES.gatherRatePerSecond.gold,
      stone: e['villager-stonemason']?.gather?.ratePerSecond ?? FALLBACK_RULES.gatherRatePerSecond.stone,
    },
    carryCapacity: e['villager-forager']?.gather?.capacity ?? FALLBACK_RULES.carryCapacity,
    villagerGather: Object.fromEntries(Object.entries(FALLBACK_RULES.villagerGather).map(([task, fallback]) => {
      const gather = e[`villager-${task}`]?.gather;
      return [task, {
        ratePerSecond: gather?.ratePerSecond ?? fallback.ratePerSecond,
        capacity: gather?.capacity ?? fallback.capacity,
        dropSites: gather?.dropSites !== undefined
          ? gather.dropSites.map(id => buildingKindOf.get(id)).filter((kind): kind is BuildingKind => !!kind)
          : fallback.dropSites,
      }];
    })) as Record<VillagerGatherTask, VillagerGatherRules>,
    repairCostFraction: {
      building: manifest.playerAttributes?.buildingRepairCost ?? FALLBACK_RULES.repairCostFraction.building,
      unit: manifest.playerAttributes?.unitRepairCost ?? FALLBACK_RULES.repairCostFraction.unit,
    },
    playerAttributes: { ...manifest.playerAttributes },
    playerAttributeIds: manifest.playerAttributeIds,
    technologies: technologies(manifest, e),
    civilizationBonuses: manifest.civilizationBonuses,
    terrainRestrictions: manifest.terrainRestrictions
      ? Object.fromEntries(Object.entries(manifest.terrainRestrictions).map(([row, ids]) => [Number(row), ids]))
      : FALLBACK_RULES.terrainRestrictions,
  };
  for (const [key, entity] of Object.entries(e)) {
    if (!/^dat-unit-\d+$/.test(key)) continue;
    if (entity.category === 'animal' && entity.class === 58) {
      result.units[key as UnitKind] = { ...unit(key, 'town-center'), trainable: false, popCost: 0,
        foodAmount: entity.storage?.food, foodDecayPerSecond: entity.foodDecayPerSecond,
        herdRange: entity.lineOfSight };
      continue;
    }
    if (entity.category !== 'unit') continue;
    const producer = entity.train && buildingKindOf.get(entity.train.buildingId);
    if (!producer) throw new Error(`Imported unit ${key} has no supported producer`);
    result.units[key as UnitKind] = unit(key, producer);
  }
  if (manifest.civilizations) {
    result.civilizations = Object.fromEntries(Object.entries(manifest.civilizations).map(([key, profile]) => {
      if (profile.civilization?.key !== key || key === result.civilization.key) {
        throw new Error(`invalid civilisation profile ${key}`);
      }
      return [key, rulesFromManifest({ ...profile, civilizations: undefined })];
    }));
  }
  return result;
}

/**
 * The DAT names a technology's research building by unit id, so the imported
 * entity ids are what turn it back into one of our building kinds.
 */
function technologies(
  manifest: ContentManifest, e: Record<string, ManifestEntity>,
): Record<TechKey, TechRules> {
  const kindOf = new Map<number, BuildingKind>();
  for (const [key, entity] of Object.entries(e)) {
    if (entity.id !== undefined && key in FALLBACK_RULES.buildings) {
      kindOf.set(entity.id, key as BuildingKind);
    }
  }
  // Imported content decides which technologies exist, so the whole list comes
  // from the manifest rather than being merged into a fixed set of three. The
  // open-content rules stand in only when there is no manifest at all.
  const result: Record<TechKey, TechRules> = {};
  for (const [key, tech] of Object.entries(manifest.technologies ?? {})) {
    const fallback = FALLBACK_RULES.technologies[key];
    const researchedAt = kindOf.get(tech.researchedAt) ?? fallback?.researchedAt;
    // Researched at a building this game does not have: there is nowhere to
    // click it, so it is not offered at all.
    if (!researchedAt) continue;
    result[key] = {
      techId: tech.techId,
      name: tech.name,
      help: tech.text?.help,
      button: tech.button ?? fallback?.button,
      cost: cost(tech.cost?.food ?? 0, tech.cost?.wood ?? 0, tech.cost?.gold ?? 0, tech.cost?.stone ?? 0),
      researchSeconds: tech.researchSeconds,
      researchedAt,
      requiresAge: tech.requiresAge,
      iconId: tech.iconId,
      grantsAge: tech.grantsAge,
      requires: tech.requires,
      requiredTechs: tech.requiredTechs,
      requiredTechCount: tech.requiredTechCount,
      upgrades: tech.upgrades,
      effects: tech.effects ?? [],
      unmodelled: tech.unmodelled,
    };
  }
  return Object.keys(result).length ? result : { ...FALLBACK_RULES.technologies };
}

const UNIT_KINDS = new Set<string>([
  'villager', 'militia', 'man-at-arms', 'long-swordsman', 'two-handed-swordsman', 'champion',
  'spearman', 'pikeman', 'halberdier',
  'archer', 'crossbowman', 'arbalester', 'skirmisher', 'elite-skirmisher',
  'scout-cavalry', 'light-cavalry', 'trade-cart', 'fishing-ship',
  'knight', 'cavalier', 'cavalry-archer', 'heavy-cavalry-archer',
  'longbowman', 'elite-longbowman',
  'battering-ram', 'capped-ram', 'mangonel', 'onager', 'scorpion', 'heavy-scorpion', 'monk', 'trebuchet', 'petard', 'siege-tower', 'king',
  'sheep', 'deer', 'boar',
  ...Object.keys(NAVAL_RULES),
]);
const BUILDING_KINDS = new Set<string>([
  'town-center', 'barracks', 'house', 'mill', 'lumber-camp', 'mining-camp', 'farm',
  'outpost', 'watch-tower', 'archery-range', 'blacksmith', 'market', 'stable',
  'monastery', 'siege-workshop', 'castle', 'university', 'wonder', 'dock',
  'palisade-wall', 'palisade-gate', 'settlement', 'fish-trap',
  ...Object.keys(BUILDING_ROSTER),
]);

const DAT_UNIT_KINDS = new Set<string>();
function isDatUnitKind(kind: string): boolean {
  if (DAT_UNIT_KINDS.has(kind)) return true;
  const len = kind.length;
  if (len <= 9 || kind.charCodeAt(0) !== 100 || !kind.startsWith('dat-unit-')) return false;
  for (let i = 9; i < len; i++) {
    const c = kind.charCodeAt(i);
    if (c < 48 || c > 57) return false;
  }
  if (DAT_UNIT_KINDS.size < 4096) DAT_UNIT_KINDS.add(kind);
  return true;
}

// Resource nodes dominate surveyed boards and are neither actors nor buildings.
// Reject that common case before probing general kind tables in hot loops.
export const isUnit = (kind: EntityKind): kind is UnitKind =>
  kind !== 'resource' && (UNIT_KINDS.has(kind) || isDatUnitKind(kind));
export const isBuilding = (kind: EntityKind): kind is BuildingKind =>
  kind !== 'resource' && BUILDING_KINDS.has(kind);
const ANIMAL_KINDS = new Set<string>(['sheep', 'deer', 'boar']);
/** Classify from this match's serialized rules, never from a process-global
 * import registry. Legacy named animals retain their open-content identity. */
export function isAnimal(kind: EntityKind, rules?: DeepReadonly<Pick<GameRules, 'units'>>): kind is AnimalKind {
  if (ANIMAL_KINDS.has(kind)) return true;
  const unit = rules?.units[kind as UnitKind];
  return !!unit && unit.datClass === 58 && unit.foodAmount !== undefined;
}
