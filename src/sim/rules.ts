/**
 * What a player's research does to the base rules. These lived in game.ts
 * until visibility needed them too (issue #29: Town Watch changed the rules
 * table and nothing that computes sight ever read it); game.ts imports
 * visibility, so they moved here to keep the import graph acyclic.
 */
import type { BuildingRules, Cost, GameRules, ProjectileRules, TechEffect, UnitRules } from './data';
import { isBuilding, isUnit } from './data';
import { rulesForPlayer } from './civilizations';
import { automaticNodeId, technologyFor } from './technologies';
import { sameSide, seatValue, playerFor } from './army-teams';
import type { BuildingKind, DeepReadonly, Entity, GameState, PlayerId, PlayerState, ReadonlyGameState, UnitKind } from './types';

type ResolvedTech = ReturnType<typeof technologyFor>;

interface SharedUnitGuard {
  verifiedEpoch: number;
  gen: number;
  hp: number;
  speed: number;
  lineOfSight: number;
  searchRadius: number | undefined;
  range: number | undefined;
  minRange: number | undefined;
  attackReloadSeconds: number;
  attackReleaseSeconds: number | undefined;
  secondAttackReleaseSeconds: number | undefined;
  accuracyPercent: number | undefined;
  blastRadius: number | undefined;
  trainSeconds: number;
  trainedAt: unknown;
  trainLocations: unknown;
  garrisonFirepower: number | undefined;
  transportCapacity: number | undefined;
  infantryCapacity: number | undefined;
  tradeRatePerSecond: number | undefined;
  gather: unknown;
  convert: unknown;
  heal: unknown;
  fireCharge: unknown;
  alternateAttack: unknown;
  volley: unknown;
  unpacked: unknown;
  piercing: unknown;
  projectileArt: string | undefined;
  projectileSpeed: number | undefined;
  interceptRadius: number | undefined;
  abilityFlags: number | undefined;
  conversionImmune: boolean | undefined;
  treeUnitId: number | undefined;
  datId: number | undefined;
  healingAura: unknown;
  killReward: unknown;
  deathExplosion: unknown;
  armors: unknown;
  armorsLen: number;
  attacks: unknown;
  attacksLen: number;
  cost: Cost;
  food: number;
  wood: number;
  gold: number;
  stone: number;
}

interface SharedBuildingGuard {
  verifiedEpoch: number;
  gen: number;
  hp: number;
  lineOfSight: number;
  popSupport: number;
  persistentPopSupport: number | undefined;
  workRate: number | undefined;
  buildSeconds: number;
  additionalAge: number | undefined;
  conversionImmune: boolean | undefined;
  passable: boolean | undefined;
  passableForOwner: boolean | undefined;
  gateOpening: number | undefined;
  farmAmount: number | undefined;
  fishTrapAmount: number | undefined;
  healingAura: unknown;
  datId: number | undefined;
  ageStats: unknown;
  armors: unknown;
  armorsLen: number;
  garrison: unknown;
  attack: BuildingRules['attack'];
  atkRange: number | undefined;
  atkMinRange: number | undefined;
  atkReload: number | undefined;
  atkAcc: number | undefined;
  atkBlast: number | undefined;
  atkArt: string | undefined;
  atkSpeed: number | undefined;
  atkAttacks: unknown;
  atkAttacksLen: number;
  cost: Cost;
  food: number;
  wood: number;
  gold: number;
  stone: number;
}

const sharedUnitGuards = new WeakMap<UnitRules, SharedUnitGuard>();
const sharedBuildingGuards = new WeakMap<BuildingRules, SharedBuildingGuard>();

interface CachedUnitRulesEntry {
  baseRef: UnitRules;
  guard: SharedUnitGuard;
  guardGen: number;
  hasHeal: boolean;
  healRange: number | undefined;
  healRate: number | undefined;
  verifiedEpoch: number;
  rules: UnitRules;
  unpackedRules?: UnitRules;
}

interface CachedBuildingRulesEntry {
  baseRef: BuildingRules;
  guard: SharedBuildingGuard;
  guardGen: number;
  verifiedEpoch: number;
  rules: BuildingRules;
}

interface CachedPlayerAttrEntry {
  baseVal: number | undefined;
  depNames?: readonly string[];
  depBaseVals?: readonly (number | undefined)[];
  verifiedEpoch: number;
  value: number | undefined;
}

interface CompiledBuildingEffect {
  readonly techId: number | undefined;
  readonly order: number;
  readonly effect: TechEffect;
}

interface SeatCompiledEffects {
  readonly uniqueTechs: readonly ResolvedTech[];
  readonly unitEffects: Map<string, TechEffect[]>;
  readonly buildingEffects: Map<string, CompiledBuildingEffect[]>;
  readonly attrEffects: Map<string, TechEffect[]>;
  readonly projectileFroms: Set<string>;
  readonly buildingProjectileFroms: readonly { techId: number | undefined; from: string }[];
  readonly projectileReplacements: Map<string, string>;
  readonly projectileAttackEffects: Map<string, TechEffect[]>;
}

interface SeatRulesCache {
  playersObj: GameState['players'];
  player: PlayerState;
  rootRules: GameRules;
  civilization: string;
  source: GameRules;
  age: number;
  researched: readonly string[];
  len: number;
  last: string;
  checkedEpoch: number;
  researchedSnap: string[];
  uniqueKeys: string[];
  uAutoIds: (string | undefined)[];
  techObjs: ResolvedTech[];
  techEffectArrays: (TechEffect[] | undefined)[];
  techEffectLens: number[];
  compiled: SeatCompiledEffects | undefined;
  readonly units: Map<string, CachedUnitRulesEntry>;
  readonly buildings: Map<string, CachedBuildingRulesEntry>;
  readonly attrs: Map<string, CachedPlayerAttrEntry>;
}

interface StateRulesCache {
  readonly seats: (SeatRulesCache | undefined)[];
}

/** Persistent per-GameState rules cache, consulted only inside `withRulesCache`. */
const stateRulesCache = new WeakMap<GameState, StateRulesCache>();
let cacheDepth = 0;
/** Incremented on every top-level `withRulesCache` exit so cross-tick entries run
 * an O(1) mutation guard once per tick while remaining O(1) hits within the tick. */
let stepEpoch = 1;
/** Persistent epoch shared by derived caches such as `game.ts`'s `researchedAttribute`.
 * Stays stable across ticks and bumps only when an in-place researched/tech mutation is detected. */
let externalEpoch = 1;
/** 1-slot MRU avoiding WeakMap hashing during a tick; cleared on top-level `withRulesCache` exit. */
let lastCacheState: GameState | undefined;
let lastStateCache: StateRulesCache | undefined;

/** Active scoped cache epoch (`0` outside `withRulesCache`), shared by derived
 * caches such as `researchedAttribute` so mutations outside a step never read stale rules. */
export function activeRulesCacheEpoch(): number {
  return cacheDepth > 0 ? externalEpoch : 0;
}

/** Per-step cache epoch (`0` outside `withRulesCache`), incremented at each top-level exit. */
export function activeRulesStepEpoch(): number {
  return cacheDepth > 0 ? stepEpoch : 0;
}

/** Wraps function execution with an active rules cache for the duration. Nesting-safe. */
export function withRulesCache<T>(fn: () => T): T {
  cacheDepth++;
  try {
    return fn();
  } finally {
    cacheDepth--;
    if (cacheDepth === 0) {
      stepEpoch++;
      lastCacheState = undefined;
      lastStateCache = undefined;
    }
  }
}

function getStateRulesCache(state: GameState): StateRulesCache {
  if (lastCacheState === state && lastStateCache !== undefined) return lastStateCache;
  let cache = stateRulesCache.get(state);
  if (cache === undefined) {
    cache = { seats: [undefined, undefined, undefined, undefined, undefined, undefined] };
    stateRulesCache.set(state, cache);
  }
  lastCacheState = state;
  lastStateCache = cache;
  return cache;
}

function populateSeatSnapshot(seat: SeatRulesCache, source: GameRules, researched: readonly string[]): void {
  const len = researched.length;
  const snap = seat.researchedSnap;
  snap.length = len;
  const uniqueKeys = seat.uniqueKeys;
  const uAutoIds = seat.uAutoIds;
  const techObjs = seat.techObjs;
  const techEffectArrays = seat.techEffectArrays;
  const techEffectLens = seat.techEffectLens;
  uniqueKeys.length = 0;
  uAutoIds.length = 0;
  techObjs.length = 0;
  techEffectArrays.length = 0;
  techEffectLens.length = 0;
  if (len === 0) return;
  const seen = new Set<string>();
  for (let i = 0; i < len; i++) {
    const key = researched[i];
    snap[i] = key;
    if (seen.has(key)) continue;
    seen.add(key);
    const tech = technologyFor(source, key);
    const effects = tech?.effects;
    uniqueKeys.push(key);
    uAutoIds.push(automaticNodeId(key));
    techObjs.push(tech);
    techEffectArrays.push(effects);
    techEffectLens.push(effects ? effects.length : 0);
  }
}

function syncSeatCache(state: GameState, owner: PlayerId): SeatRulesCache {
  const stateCache = getStateRulesCache(state);
  let seat = stateCache.seats[owner];
  if (seat !== undefined
    && seat.checkedEpoch === stepEpoch
    && seat.playersObj === state.players
    && seat.player === state.players[owner]
    && seat.rootRules === state.rules) {
    const player = seat.player;
    const researched = player.researched;
    const len = researched.length;
    if (seat.civilization === player.civilization
      && seat.age === player.age
      && seat.researched === researched
      && seat.len === len
      && (len === 0 || seat.last === researched[len - 1])) {
      return seat;
    }
  }

  const player = playerFor(state, owner);
  const source = rulesForPlayer(state, owner);
  const researched = player.researched;
  const len = researched.length;
  const last = len > 0 ? researched[len - 1] : '';

  if (seat !== undefined) {
    if (seat.source === source && seat.researched === researched && seat.len === len && seat.last === last) {
      let intact = true;
      const snap = seat.researchedSnap;
      for (let i = 0; i < len; i++) {
        if (researched[i] !== snap[i]) { intact = false; break; }
      }
      if (intact) {
        const uKeys = seat.uniqueKeys;
        const uAutoIds = seat.uAutoIds;
        const uObjs = seat.techObjs;
        const uEffs = seat.techEffectArrays;
        const uLens = seat.techEffectLens;
        const directTechs = source.technologies;
        const autoNodes = source.civilizationBonuses?.nodes;
        for (let u = 0, uLen = uKeys.length; u < uLen; u++) {
          const prevObj = uObjs[u];
          const direct = directTechs[uKeys[u]];
          const autoId = uAutoIds[u];
          let tech: ResolvedTech;
          if (direct !== undefined) {
            tech = prevObj === undefined && autoId !== undefined ? technologyFor(source, uKeys[u]) : direct;
          } else if (autoId !== undefined) {
            tech = prevObj === undefined ? technologyFor(source, uKeys[u]) : autoNodes?.[autoId];
          }
          const effects = tech?.effects;
          if (tech !== prevObj || effects !== uEffs[u] || (effects ? effects.length : 0) !== uLens[u]) {
            intact = false;
            break;
          }
        }
      }
      if (intact) {
        seat.playersObj = state.players;
        seat.player = player;
        seat.rootRules = state.rules;
        seat.civilization = player.civilization;
        if (seat.age !== player.age) {
          seat.age = player.age;
          seat.buildings.clear();
        }
        seat.checkedEpoch = stepEpoch;
        return seat;
      }
      // In-place researched edit or mutated tech effects with identical len/last:
      // also invalidate derived cross-tick caches such as game.ts's researchedAttribute.
      externalEpoch++;
    }
    seat.playersObj = state.players;
    seat.player = player;
    seat.rootRules = state.rules;
    seat.civilization = player.civilization;
    seat.source = source;
    seat.age = player.age;
    seat.researched = researched;
    seat.len = len;
    seat.last = last;
    seat.checkedEpoch = stepEpoch;
    seat.compiled = undefined;
    seat.units.clear();
    seat.buildings.clear();
    seat.attrs.clear();
    populateSeatSnapshot(seat, source, researched);
    return seat;
  }

  seat = {
    playersObj: state.players,
    player,
    rootRules: state.rules,
    civilization: player.civilization,
    source,
    age: player.age,
    researched,
    len,
    last,
    checkedEpoch: stepEpoch,
    researchedSnap: [],
    uniqueKeys: [],
    uAutoIds: [],
    techObjs: [],
    techEffectArrays: [],
    techEffectLens: [],
    compiled: undefined,
    units: new Map(),
    buildings: new Map(),
    attrs: new Map(),
  };
  populateSeatSnapshot(seat, source, researched);
  stateCache.seats[owner] = seat;
  return seat;
}

function getCompiledSeatEffects(seat: SeatRulesCache): SeatCompiledEffects {
  if (seat.compiled !== undefined) return seat.compiled;
  const source = seat.source;
  const uKeys = seat.uniqueKeys;
  const uObjs = seat.techObjs;
  const unitEffects = new Map<string, TechEffect[]>();
  const buildingEffects = new Map<string, CompiledBuildingEffect[]>();
  const attrEffects = new Map<string, TechEffect[]>();
  const projectileFroms = new Set<string>();
  const buildingProjectileFroms: { techId: number | undefined; from: string }[] = [];
  const projectileReplacements = new Map<string, string>();
  const projectileAttackEffects = new Map<string, TechEffect[]>();
  let order = 0;

  for (let u = 0, uLen = uKeys.length; u < uLen; u++) {
    const key = uKeys[u];
    const effects = uObjs[u]?.effects;
    if (!effects || effects.length === 0) continue;
    const directTech = source.technologies[key];
    let techId: number | undefined;
    if (directTech !== undefined) {
      techId = directTech.techId;
    } else {
      const nodeId = automaticNodeId(key);
      if (nodeId !== undefined) techId = Number(nodeId);
    }
    for (let j = 0, eLen = effects.length; j < eLen; j++) {
      const effect = effects[j];
      if (effect.resource !== undefined) {
        let arr = attrEffects.get(effect.resource);
        if (arr === undefined) { arr = []; attrEffects.set(effect.resource, arr); }
        arr.push(effect);
      }
      if (effect.projectileFrom) {
        projectileFroms.add(effect.projectileFrom);
        buildingProjectileFroms.push({ techId, from: effect.projectileFrom });
        if (effect.projectileTo && source.projectiles?.[effect.projectileTo]) {
          projectileReplacements.set(effect.projectileFrom, effect.projectileTo);
        }
      }
      const unitKey = effect.unit;
      if (unitKey !== undefined) {
        let uArr = unitEffects.get(unitKey);
        if (uArr === undefined) { uArr = []; unitEffects.set(unitKey, uArr); }
        uArr.push(effect);

        let bArr = buildingEffects.get(unitKey);
        if (bArr === undefined) { bArr = []; buildingEffects.set(unitKey, bArr); }
        bArr.push({ techId, order: order++, effect });

        if (effect.attribute === 'attack') {
          let pArr = projectileAttackEffects.get(unitKey);
          if (pArr === undefined) { pArr = []; projectileAttackEffects.set(unitKey, pArr); }
          pArr.push(effect);
        }
      }
    }
  }

  const compiled: SeatCompiledEffects = {
    uniqueTechs: uObjs,
    unitEffects,
    buildingEffects,
    attrEffects,
    projectileFroms,
    buildingProjectileFroms,
    projectileReplacements,
    projectileAttackEffects,
  };
  seat.compiled = compiled;
  return compiled;
}

function writeUnitGuard(g: SharedUnitGuard, base: UnitRules): void {
  const cost = base.cost;
  g.hp = base.hp;
  g.speed = base.speed;
  g.lineOfSight = base.lineOfSight;
  g.searchRadius = base.searchRadius;
  g.range = base.range;
  g.minRange = base.minRange;
  g.attackReloadSeconds = base.attackReloadSeconds;
  g.attackReleaseSeconds = base.attackReleaseSeconds;
  g.secondAttackReleaseSeconds = base.secondAttackReleaseSeconds;
  g.accuracyPercent = base.accuracyPercent;
  g.blastRadius = base.blastRadius;
  g.trainSeconds = base.trainSeconds;
  g.trainedAt = base.trainedAt;
  g.trainLocations = base.trainLocations;
  g.garrisonFirepower = base.garrisonFirepower;
  g.transportCapacity = base.transportCapacity;
  g.infantryCapacity = base.infantryCapacity;
  g.tradeRatePerSecond = base.tradeRatePerSecond;
  g.gather = base.gather;
  g.convert = base.convert;
  g.heal = base.heal;
  g.fireCharge = base.fireCharge;
  g.alternateAttack = base.alternateAttack;
  g.volley = base.volley;
  g.unpacked = base.unpacked;
  g.piercing = base.piercing;
  g.projectileArt = base.projectileArt;
  g.projectileSpeed = base.projectileSpeed;
  g.interceptRadius = base.interceptRadius;
  g.abilityFlags = base.abilityFlags;
  g.conversionImmune = base.conversionImmune;
  g.treeUnitId = base.treeUnitId;
  g.datId = base.datId;
  g.healingAura = base.healingAura;
  g.killReward = base.killReward;
  g.deathExplosion = base.deathExplosion;
  g.armors = base.armors;
  g.armorsLen = base.armors.length;
  g.attacks = base.attacks;
  g.attacksLen = base.attacks.length;
  g.cost = cost;
  g.food = cost.food;
  g.wood = cost.wood;
  g.gold = cost.gold;
  g.stone = cost.stone;
}

function syncSharedUnitGuard(base: UnitRules): SharedUnitGuard {
  let g = sharedUnitGuards.get(base);
  if (g === undefined) {
    g = {
      verifiedEpoch: stepEpoch, gen: 1,
      hp: 0, speed: 0, lineOfSight: 0, searchRadius: undefined, range: undefined, minRange: undefined,
      attackReloadSeconds: 0, attackReleaseSeconds: undefined, secondAttackReleaseSeconds: undefined,
      accuracyPercent: undefined, blastRadius: undefined, trainSeconds: 0, trainedAt: undefined,
      trainLocations: undefined, garrisonFirepower: undefined, transportCapacity: undefined,
      infantryCapacity: undefined, tradeRatePerSecond: undefined, gather: undefined, convert: undefined,
      heal: undefined, fireCharge: undefined, alternateAttack: undefined, volley: undefined,
      unpacked: undefined, piercing: undefined, projectileArt: undefined, projectileSpeed: undefined,
      interceptRadius: undefined, abilityFlags: undefined, conversionImmune: undefined,
      treeUnitId: undefined, datId: undefined, healingAura: undefined, killReward: undefined,
      deathExplosion: undefined, armors: undefined, armorsLen: 0, attacks: undefined, attacksLen: 0,
      cost: base.cost, food: 0, wood: 0, gold: 0, stone: 0,
    };
    writeUnitGuard(g, base);
    sharedUnitGuards.set(base, g);
    return g;
  }
  if (g.verifiedEpoch === stepEpoch) return g;
  const cost = base.cost;
  const unchanged = g.hp === base.hp
    && g.speed === base.speed
    && g.lineOfSight === base.lineOfSight
    && g.searchRadius === base.searchRadius
    && g.range === base.range
    && g.minRange === base.minRange
    && g.attackReloadSeconds === base.attackReloadSeconds
    && g.attackReleaseSeconds === base.attackReleaseSeconds
    && g.secondAttackReleaseSeconds === base.secondAttackReleaseSeconds
    && g.accuracyPercent === base.accuracyPercent
    && g.blastRadius === base.blastRadius
    && g.trainSeconds === base.trainSeconds
    && g.trainedAt === base.trainedAt
    && g.trainLocations === base.trainLocations
    && g.garrisonFirepower === base.garrisonFirepower
    && g.transportCapacity === base.transportCapacity
    && g.infantryCapacity === base.infantryCapacity
    && g.tradeRatePerSecond === base.tradeRatePerSecond
    && g.gather === base.gather
    && g.convert === base.convert
    && g.heal === base.heal
    && g.fireCharge === base.fireCharge
    && g.alternateAttack === base.alternateAttack
    && g.volley === base.volley
    && g.unpacked === base.unpacked
    && g.piercing === base.piercing
    && g.projectileArt === base.projectileArt
    && g.projectileSpeed === base.projectileSpeed
    && g.interceptRadius === base.interceptRadius
    && g.abilityFlags === base.abilityFlags
    && g.conversionImmune === base.conversionImmune
    && g.treeUnitId === base.treeUnitId
    && g.datId === base.datId
    && g.healingAura === base.healingAura
    && g.killReward === base.killReward
    && g.deathExplosion === base.deathExplosion
    && g.armors === base.armors
    && g.armorsLen === base.armors.length
    && g.attacks === base.attacks
    && g.attacksLen === base.attacks.length
    && g.cost === cost
    && g.food === cost.food
    && g.wood === cost.wood
    && g.gold === cost.gold
    && g.stone === cost.stone;
  if (!unchanged) {
    writeUnitGuard(g, base);
    g.gen++;
  }
  g.verifiedEpoch = stepEpoch;
  return g;
}

function writeBuildingGuard(g: SharedBuildingGuard, original: BuildingRules): void {
  const cost = original.cost;
  const atk = original.attack;
  g.hp = original.hp;
  g.lineOfSight = original.lineOfSight;
  g.popSupport = original.popSupport;
  g.persistentPopSupport = original.persistentPopSupport;
  g.workRate = original.workRate;
  g.buildSeconds = original.buildSeconds;
  g.additionalAge = original.additionalAge;
  g.conversionImmune = original.conversionImmune;
  g.passable = original.passable;
  g.passableForOwner = original.passableForOwner;
  g.gateOpening = original.gateOpening;
  g.farmAmount = original.farmAmount;
  g.fishTrapAmount = original.fishTrapAmount;
  g.healingAura = original.healingAura;
  g.datId = original.datId;
  g.ageStats = original.ageStats;
  g.armors = original.armors;
  g.armorsLen = original.armors.length;
  g.garrison = original.garrison;
  g.attack = atk;
  g.atkRange = atk?.range;
  g.atkMinRange = atk?.minRange;
  g.atkReload = atk?.reloadSeconds;
  g.atkAcc = atk?.accuracyPercent;
  g.atkBlast = atk?.blastRadius;
  g.atkArt = atk?.projectileArt;
  g.atkSpeed = atk?.projectileSpeed;
  g.atkAttacks = atk?.attacks;
  g.atkAttacksLen = atk ? atk.attacks.length : 0;
  g.cost = cost;
  g.food = cost.food;
  g.wood = cost.wood;
  g.gold = cost.gold;
  g.stone = cost.stone;
}

function syncSharedBuildingGuard(original: BuildingRules): SharedBuildingGuard {
  let g = sharedBuildingGuards.get(original);
  if (g === undefined) {
    g = {
      verifiedEpoch: stepEpoch, gen: 1,
      hp: 0, lineOfSight: 0, popSupport: 0, persistentPopSupport: undefined, workRate: undefined,
      buildSeconds: 0, additionalAge: undefined, conversionImmune: undefined, passable: undefined,
      passableForOwner: undefined, gateOpening: undefined, farmAmount: undefined, fishTrapAmount: undefined,
      healingAura: undefined, datId: undefined, ageStats: undefined, armors: undefined, armorsLen: 0,
      garrison: undefined, attack: undefined, atkRange: undefined, atkMinRange: undefined,
      atkReload: undefined, atkAcc: undefined, atkBlast: undefined, atkArt: undefined, atkSpeed: undefined,
      atkAttacks: undefined, atkAttacksLen: 0, cost: original.cost, food: 0, wood: 0, gold: 0, stone: 0,
    };
    writeBuildingGuard(g, original);
    sharedBuildingGuards.set(original, g);
    return g;
  }
  if (g.verifiedEpoch === stepEpoch) return g;
  const cost = original.cost;
  const atk = original.attack;
  const unchanged = g.hp === original.hp
    && g.lineOfSight === original.lineOfSight
    && g.popSupport === original.popSupport
    && g.persistentPopSupport === original.persistentPopSupport
    && g.workRate === original.workRate
    && g.buildSeconds === original.buildSeconds
    && g.additionalAge === original.additionalAge
    && g.conversionImmune === original.conversionImmune
    && g.passable === original.passable
    && g.passableForOwner === original.passableForOwner
    && g.gateOpening === original.gateOpening
    && g.farmAmount === original.farmAmount
    && g.fishTrapAmount === original.fishTrapAmount
    && g.healingAura === original.healingAura
    && g.datId === original.datId
    && g.ageStats === original.ageStats
    && g.armors === original.armors
    && g.armorsLen === original.armors.length
    && g.garrison === original.garrison
    && g.attack === atk
    && (atk === undefined || (
      g.atkRange === atk.range
      && g.atkMinRange === atk.minRange
      && g.atkReload === atk.reloadSeconds
      && g.atkAcc === atk.accuracyPercent
      && g.atkBlast === atk.blastRadius
      && g.atkArt === atk.projectileArt
      && g.atkSpeed === atk.projectileSpeed
      && g.atkAttacks === atk.attacks
      && g.atkAttacksLen === atk.attacks.length
    ))
    && g.cost === cost
    && g.food === cost.food
    && g.wood === cost.wood
    && g.gold === cost.gold
    && g.stone === cost.stone;
  if (!unchanged) {
    writeBuildingGuard(g, original);
    g.gen++;
  }
  g.verifiedEpoch = stepEpoch;
  return g;
}

function basePlayerAttribute(rules: GameRules, name: string): number | undefined {
  const attributes = rules.playerAttributes;
  if (attributes && Object.hasOwn(attributes, name)) {
    const v = attributes[name];
    if (v !== undefined) return v;
  }
  if (name === 'farmFoodAmount') return rules.buildings.farm.farmAmount;
  if (name === 'unitRepairCost') return rules.repairCostFraction.unit;
  if (name === 'buildingRepairCost') return rules.repairCostFraction.building;
  return undefined;
}

/** Shared by the build menu, placement preview and public build command. */
export function buildingLimitReached(state: GameState, owner: PlayerId, kind: BuildingKind): boolean {
  const age = buildingRulesFor(state, owner, kind).additionalAge;
  return age !== undefined && playerFor(state, owner).age < age
    && state.entities.some(e => e.owner === owner && e.kind === kind && !e.dead);
}

/** Apply one number to one attribute, in the way the DAT's command says. */
/** Shared by rule lookup/new units and research completion on existing units. */
export function hitPointsAfterEffect(current: number, effect: TechEffect): number {
  const hp = combine(effect.operation, current, effect.amount);
  return effect.integerHitPoints ? Math.round(hp) : hp;
}

export function combine(operation: TechEffect['operation'], current: number, amount: number): number {
  if (!Number.isFinite(amount)) return current;
  if (operation === 'set') return amount;
  if (operation === 'multiply') return current * amount;
  return current + amount;
}

/** Initial DAT value plus completed research, in completion order. Unknown
 * names stay undefined. These are rule parameters, not live stockpiles or
 * counters: e.g. imported `food` is not the player's current food bank.
 * Legacy fields preserve open rules and snapshots made before issue #53.
 */
export function playerAttributeFor(
  state: GameState, owner: Entity['owner'], name: string,
): number | undefined {
  if (owner === 0) return basePlayerAttribute(state.rules, name);
  if (cacheDepth > 0) {
    const seat = syncSeatCache(state, owner as PlayerId);
    const rules = seat.source;
    const baseVal = basePlayerAttribute(rules, name);
    if (baseVal === undefined || seat.len === 0) return baseVal;
    const hit = seat.attrs.get(name);
    if (hit !== undefined) {
      if (hit.verifiedEpoch === stepEpoch) return hit.value;
      let valid = hit.baseVal === baseVal;
      if (valid && hit.depNames !== undefined && hit.depBaseVals !== undefined) {
        for (let i = 0; i < hit.depNames.length; i++) {
          if (basePlayerAttribute(rules, hit.depNames[i]) !== hit.depBaseVals[i]) {
            valid = false;
            break;
          }
        }
      }
      if (valid) {
        hit.verifiedEpoch = stepEpoch;
        return hit.value;
      }
    }
    const compiled = getCompiledSeatEffects(seat);
    const effects = compiled.attrEffects.get(name);
    let value = baseVal;
    let reapplied = 1;
    let multiplierResources: Set<string> | undefined;
    if (effects !== undefined) {
      for (let j = 0, eLen = effects.length; j < eLen; j++) {
        const effect = effects[j];
        if (effect.reapplyMultiplierFrom) {
          if (!multiplierResources) multiplierResources = new Set();
          multiplierResources.add(effect.reapplyMultiplierFrom);
        } else if (effect.reapplyMultiplier) reapplied *= effect.amount;
        else value = combine(effect.operation, value, effect.amount);
      }
    }
    let depNames: string[] | undefined;
    let depBaseVals: (number | undefined)[] | undefined;
    if (multiplierResources) {
      depNames = [];
      depBaseVals = [];
      for (const resource of multiplierResources) {
        depNames.push(resource);
        depBaseVals.push(basePlayerAttribute(rules, resource));
        reapplied *= playerAttributeFor(state, owner, resource) ?? 1;
      }
    }
    const result = value * reapplied;
    seat.attrs.set(name, { baseVal, depNames, depBaseVals, verifiedEpoch: stepEpoch, value: result });
    return result;
  }

  const rules = rulesForPlayer(state, owner);
  let value = basePlayerAttribute(rules, name);
  if (value === undefined) return value;
  const researched = playerFor(state, owner as PlayerId).researched;
  if (!researched.length) return value;
  let reapplied = 1;
  let multiplierResources: Set<string> | undefined;
  for (let i = 0, rLen = researched.length; i < rLen; i++) {
    const key = researched[i];
    if (researched.indexOf(key) !== i) continue;
    const effects = technologyFor(rules, key)?.effects;
    if (!effects) continue;
    for (let j = 0, eLen = effects.length; j < eLen; j++) {
      const effect = effects[j];
      if (effect.resource !== name) continue;
      if (effect.reapplyMultiplierFrom) {
        if (!multiplierResources) multiplierResources = new Set();
        multiplierResources.add(effect.reapplyMultiplierFrom);
      } else if (effect.reapplyMultiplier) reapplied *= effect.amount;
      else value = combine(effect.operation, value, effect.amount);
    }
  }
  if (multiplierResources) {
    for (const resource of multiplierResources) reapplied *= playerAttributeFor(state, owner, resource) ?? 1;
  }
  return value * reapplied;
}

export function populationLimitFor(state: GameState, owner: PlayerId): number {
  return (state.populationLimit ?? rulesForPlayer(state, owner).populationLimit ?? Infinity)
    + (playerAttributeFor(state, owner, 'unitLimit') ?? 0);
}

function makeUnpackedView(rules: UnitRules): UnitRules {
  const unpacked = rules.unpacked!;
  return {
    ...rules,
    lineOfSight: unpacked.lineOfSight ?? rules.lineOfSight,
    searchRadius: unpacked.searchRadius ?? rules.searchRadius,
    armors: unpacked.armors ?? rules.armors,
  };
}

/** Existing units may carry a conversion snapshot; creation/availability uses
 * unitRulesFor instead. Never resolve a captured unique unit through its new
 * owner's trainable catalogue. */
export function unitRulesForEntity(state: GameState, entity: Entity): UnitRules;
export function unitRulesForEntity(state: ReadonlyGameState, entity: DeepReadonly<Entity>): DeepReadonly<UnitRules>;
export function unitRulesForEntity(state: ReadonlyGameState, entity: DeepReadonly<Entity>): DeepReadonly<UnitRules> {
  if (entity.convertedRules) {
    if (entity.owner !== 0) seatValue(state.players, entity.owner);
    const cr = entity.convertedRules as UnitRules;
    return entity.unpacked && cr.unpacked ? makeUnpackedView(cr) : cr;
  }
  if (entity.owner === 0) {
    const base = (state as GameState).rules.units[entity.kind as UnitKind];
    return entity.unpacked && base.unpacked ? makeUnpackedView(base) : base;
  }
  if (cacheDepth > 0) {
    const entry = unitRulesEntryCached(state as GameState, entity.owner as PlayerId, entity.kind as UnitKind);
    if (entry === undefined) {
      const base = syncSeatCache(state as GameState, entity.owner as PlayerId).source.units[entity.kind as UnitKind];
      return entity.unpacked && base.unpacked ? makeUnpackedView(base) : base;
    }
    if (entity.unpacked && entry.rules.unpacked) {
      return entry.unpackedRules ?? (entry.unpackedRules = makeUnpackedView(entry.rules));
    }
    return entry.rules;
  }
  const rules = unitRulesFor(state as GameState, entity.owner, entity.kind as UnitKind);
  return entity.unpacked && rules.unpacked ? makeUnpackedView(rules) : rules;
}

/** Capture before changing ownership. A second conversion keeps the first
 * snapshot. Mobile carriers retain their passengers and their original owners;
 * building cargo still uses the inferred capture policy. See ledger #178. */
export function inheritConvertedUnit(state: GameState, entity: Entity, owner: PlayerId): void {
  seatValue(state.players, owner);
  // Building capture recurses into cargo separately from monk targeting.
  if (state.armies && sameSide(state, entity.owner, owner)) return;
  // A King's owned hero-mode immunity survives capture of its carrier too.
  if (isUnit(entity.kind) && unitRulesForEntity(state, entity).conversionImmune) return;
  if (isBuilding(entity.kind)) {
    if (buildingRulesForEntity(state, entity).conversionImmune) return;
    entity.convertedBuildingRules ??= structuredClone(buildingRulesForEntity(state, entity));
    entity.training = undefined;
    entity.trainingQueue = undefined;
    entity.trainingQueueCosts = undefined;
    entity.researching = undefined;
    entity.researchQueue = undefined;
    entity.researchQueueCosts = undefined;
    entity.productionQueue = undefined;
    entity.rally = undefined;
  }
  if (isUnit(entity.kind) && !entity.convertedRules) {
    // Snapshot both forms, not the active form's temporary armour/sight view.
    entity.convertedRules = structuredClone(unitRulesFor(state, entity.owner, entity.kind));
  }
  if (state.scoreVersion && entity.owner !== owner) {
    // Preserve the donor's price even for legacy captures without receipts.
    // Building recursion below also transfers the score of converted cargo.
    const cost = (entity.convertedBuildingRules ?? entity.convertedRules)?.cost;
    if (cost) entity.scorePaidCost ??= cost.food + cost.wood + cost.gold + cost.stone;
    entity.scoreConverted = true;
  }
  if (isBuilding(entity.kind)) {
    for (const passenger of entity.garrison ?? []) inheritConvertedUnit(state, passenger, owner);
  }
  entity.owner = owner;
}

function applyUnpackedUnitEffect(rules: UnitRules, effect: TechEffect): UnitRules {
  if (effect.attribute === 'workRate') {
    // This pair's work-rate modifier is an inverse packing clock.
    const before = rules.unpacked!.workRate ?? 1;
    const rate = combine(effect.operation, before, effect.amount);
    return {
      ...rules,
      unpacked: {
        ...rules.unpacked!,
        workRate: rate,
        seconds: rules.unpacked!.seconds * before / Math.max(Number.EPSILON, rate),
      },
    };
  }
  const deployed: UnitRules = {
    ...rules,
    ...rules.unpacked!,
    armors: (rules.unpacked!.armors ?? rules.armors).map(a => ({ ...a })),
    attacks: rules.unpacked!.attacks.map(a => ({ ...a })),
  };
  applyEffect(deployed, effect);
  return {
    ...rules,
    unpacked: {
      ...rules.unpacked!,
      attacks: deployed.attacks,
      armors: deployed.armors,
      range: deployed.range!,
      minRange: deployed.minRange!,
      attackReloadSeconds: deployed.attackReloadSeconds,
      lineOfSight: deployed.lineOfSight,
      searchRadius: deployed.searchRadius,
      accuracyPercent: deployed.accuracyPercent,
      blastRadius: deployed.blastRadius,
    },
  };
}

function applyPiercingUnitEffect(rules: UnitRules, base: UnitRules, effect: TechEffect): UnitRules {
  const attacks = (rules.piercing ?? base.piercing!).attacks.map(a => ({ ...a }));
  const entry = attacks.find(a => a.class === effect.armorClass);
  if (entry) entry.amount = combine(effect.operation, entry.amount, effect.amount);
  else attacks.push({ class: effect.armorClass ?? 0, amount: combine(effect.operation, 0, effect.amount) });
  return { ...rules, piercing: { ...base.piercing!, attacks } };
}

function finalizeUnitRules(
  state: GameState,
  owner: PlayerId,
  source: GameRules,
  base: UnitRules,
  rules: UnitRules,
  replacesPrimaryProjectile: boolean,
  researched: readonly string[],
  compiled: SeatCompiledEffects | undefined,
): UnitRules {
  if (rules.cost !== base.cost) roundCost(rules);
  if (replacesPrimaryProjectile && rules.projectileArt && source.projectiles?.[rules.projectileArt]) {
    const projectile = compiled !== undefined
      ? projectileRulesCompiled(source, compiled, source.projectiles[rules.projectileArt])
      : projectileRulesFor(source, researched, source.projectiles[rules.projectileArt]);
    if (projectile.key !== rules.projectileArt) {
      rules = {
        ...rules,
        projectileArt: projectile.key,
        projectileSpeed: projectile.speed,
        interceptRadius: projectile.interceptRadius,
        piercing: projectile.piercing,
      };
    }
  }
  if (rules.volley?.secondary) {
    const secondary = compiled !== undefined
      ? projectileRulesCompiled(source, compiled, rules.volley.secondary)
      : projectileRulesFor(source, researched, rules.volley.secondary);
    rules = { ...rules, volley: { ...rules.volley, secondary } };
  }
  if (rules.alternateAttack) {
    const projectile = compiled !== undefined
      ? projectileRulesCompiled(source, compiled, rules.alternateAttack.projectile)
      : projectileRulesFor(source, researched, rules.alternateAttack.projectile);
    rules = { ...rules, alternateAttack: { ...rules.alternateAttack, projectile } };
  }
  const healRange = rules.heal ? playerAttributeFor(state, owner, 'healRange') : undefined;
  if (rules.heal && healRange !== undefined && healRange > 0) rules = { ...rules, heal: { ...rules.heal, range: healRange } };
  const healRate = rules.heal ? playerAttributeFor(state, owner, 'healRateModifer') : undefined;
  // DAT resource89=0 is the default sentinel; Byzantine team400 sets2,
  // corroborated by the owned +100% healing description (120156).
  if (rules.heal && healRate !== undefined && healRate > 0) {
    rules = { ...rules, heal: { ...rules.heal, hitPointsPerSecond: rules.heal.hitPointsPerSecond * healRate } };
  }
  return rules;
}

function unitRulesEntryCached(state: GameState, owner: PlayerId, kind: UnitKind): CachedUnitRulesEntry | undefined {
  const seat = syncSeatCache(state, owner);
  if (seat.len === 0) return undefined;
  const existing = seat.units.get(kind);
  if (existing !== undefined && existing.verifiedEpoch === stepEpoch) return existing;
  const source = seat.source;
  const base = source.units[kind];
  if (existing !== undefined) {
    if (existing.baseRef === base) {
      const g = syncSharedUnitGuard(base);
      if (g === existing.guard && g.gen === existing.guardGen
        && (!existing.hasHeal
          || (source.playerAttributes?.healRange === existing.healRange
            && source.playerAttributes?.healRateModifer === existing.healRate))) {
        existing.verifiedEpoch = stepEpoch;
        return existing;
      }
    }
  }

  const compiled = getCompiledSeatEffects(seat);
  let rules = base;
  let replacesPrimaryProjectile = false;

  if (!base.unpacked && !base.piercing) {
    if (base.projectileArt && compiled.projectileFroms.has(base.projectileArt)) {
      replacesPrimaryProjectile = true;
    }
    const effects = compiled.unitEffects.get(kind);
    if (effects !== undefined && effects.length > 0) {
      rules = {
        ...rules,
        armors: base.armors.map(a => ({ ...a })),
        attacks: base.attacks.map(a => ({ ...a })),
      };
      for (let j = 0, eLen = effects.length; j < eLen; j++) {
        applyEffect(rules, effects[j]);
      }
    }
  } else {
    const uTechs = compiled.uniqueTechs;
    for (let u = 0, uLen = uTechs.length; u < uLen; u++) {
      const effects = uTechs[u]?.effects;
      if (!effects) continue;
      for (let j = 0, eLen = effects.length; j < eLen; j++) {
        const effect = effects[j];
        if (effect.projectileFrom && effect.projectileFrom === base.projectileArt) replacesPrimaryProjectile = true;
        if (rules.unpacked?.unit && effect.unit === rules.unpacked.unit) {
          rules = applyUnpackedUnitEffect(rules, effect);
          continue;
        }
        if (base.piercing && effect.unit === base.piercing.unit && effect.attribute === 'attack') {
          rules = applyPiercingUnitEffect(rules, base, effect);
          continue;
        }
        if (effect.unit !== kind) continue;
        if (rules.attacks === base.attacks) {
          rules = {
            ...rules,
            armors: base.armors.map(a => ({ ...a })),
            attacks: base.attacks.map(a => ({ ...a })),
          };
        }
        applyEffect(rules, effect);
      }
    }
  }

  rules = finalizeUnitRules(state, owner, source, base, rules, replacesPrimaryProjectile, seat.researched, compiled);
  const guard = syncSharedUnitGuard(base);
  const hasHeal = base.heal !== undefined;
  const entry: CachedUnitRulesEntry = {
    baseRef: base,
    guard,
    guardGen: guard.gen,
    hasHeal,
    healRange: hasHeal ? source.playerAttributes?.healRange : undefined,
    healRate: hasHeal ? source.playerAttributes?.healRateModifer : undefined,
    verifiedEpoch: stepEpoch,
    rules,
  };
  seat.units.set(kind, entry);
  return entry;
}

/** What a player has researched, applied to one unit kind's rules. */
export function unitRulesFor(state: GameState, owner: Entity['owner'], kind: UnitKind): UnitRules {
  if (owner === 0) return state.rules.units[kind];
  if (cacheDepth > 0) {
    const entry = unitRulesEntryCached(state, owner as PlayerId, kind);
    return entry !== undefined ? entry.rules : syncSeatCache(state, owner as PlayerId).source.units[kind];
  }

  const source = rulesForPlayer(state, owner);
  const base = source.units[kind];
  const player = playerFor(state, owner as PlayerId);
  const researched = player.researched;
  if (!researched.length) return base;

  let rules = base;
  let replacesPrimaryProjectile = false;
  for (let i = 0; i < researched.length; i++) {
    const key = researched[i];
    if (researched.indexOf(key) !== i) continue;
    for (const effect of technologyFor(source, key)?.effects ?? []) {
      if (effect.projectileFrom && effect.projectileFrom === base.projectileArt) replacesPrimaryProjectile = true;
      if (rules.unpacked?.unit && effect.unit === rules.unpacked.unit) {
        rules = applyUnpackedUnitEffect(rules, effect);
        continue;
      }
      if (base.piercing && effect.unit === base.piercing.unit && effect.attribute === 'attack') {
        rules = applyPiercingUnitEffect(rules, base, effect);
        continue;
      }
      if (effect.unit !== kind) continue;
      if (rules.attacks === base.attacks) {
        rules = {
          ...rules,
          armors: base.armors.map(a => ({ ...a })),
          attacks: base.attacks.map(a => ({ ...a })),
        };
      }
      applyEffect(rules, effect);
    }
  }
  return finalizeUnitRules(state, owner as PlayerId, source, base, rules, replacesPrimaryProjectile, researched, undefined);
}

/** Projectile research has its own target IDs, including Rocketry's art swap. */
function projectileRulesCompiled(
  source: GameRules,
  compiled: SeatCompiledEffects,
  original: ProjectileRules,
): ProjectileRules {
  let base = original;
  const replacements = compiled.projectileReplacements;
  if (replacements.size > 0 && replacements.has(base.key)) {
    const seen = new Set<string>();
    while (replacements.has(base.key) && !seen.has(base.key)) {
      seen.add(base.key);
      base = source.projectiles![replacements.get(base.key)!];
    }
  }
  const attacks = base.attacks.map(a => ({ ...a }));
  const effects = compiled.projectileAttackEffects.get(base.key);
  if (effects !== undefined) {
    for (let j = 0, eLen = effects.length; j < eLen; j++) {
      const e = effects[j];
      const entry = attacks.find(a => a.class === e.armorClass);
      if (entry) entry.amount = combine(e.operation, entry.amount, e.amount);
      else attacks.push({ class: e.armorClass ?? 0, amount: combine(e.operation, 0, e.amount) });
    }
  }
  return { ...base, attacks, ...(base.piercing ? { piercing: { ...base.piercing, attacks } } : {}) };
}

function projectileRulesFor(source: GameRules, researched: readonly string[], original: ProjectileRules): ProjectileRules {
  let base = original;
  const replacements = new Map<string, string>();
  for (let i = 0; i < researched.length; i++) {
    const key = researched[i];
    if (researched.indexOf(key) !== i) continue;
    for (const e of technologyFor(source, key)?.effects ?? []) {
      if (e.projectileFrom && e.projectileTo && source.projectiles?.[e.projectileTo]) replacements.set(e.projectileFrom, e.projectileTo);
    }
  }
  const seen = new Set<string>();
  while (replacements.has(base.key) && !seen.has(base.key)) {
    seen.add(base.key); base = source.projectiles![replacements.get(base.key)!];
  }
  const attacks = base.attacks.map(a => ({ ...a }));
  for (let i = 0; i < researched.length; i++) {
    const key = researched[i];
    if (researched.indexOf(key) !== i) continue;
    for (const e of technologyFor(source, key)?.effects ?? []) {
      if (e.unit !== base.key || e.attribute !== 'attack') continue;
      const entry = attacks.find(a => a.class === e.armorClass);
      if (entry) entry.amount = combine(e.operation, entry.amount, e.amount);
      else attacks.push({ class: e.armorClass ?? 0, amount: combine(e.operation, 0, e.amount) });
    }
  }
  return { ...base, attacks, ...(base.piercing ? { piercing: { ...base.piercing, attacks } } : {}) };
}

/** Production slot, not just unit identity: a secondary producer can have a
 * different clock/button. The legacy primary fields remain authoritative. */
export function trainingAt(rules: UnitRules, building: Entity['kind']) {
  if (rules.trainedAt === building) return { index: 0, seconds: rules.trainSeconds, button: rules.trainButton };
  const index = rules.trainLocations?.findIndex((row, index) => index > 0 && row.building === building) ?? -1;
  return index > 0 ? { ...rules.trainLocations![index], index } : undefined;
}

/**
 * One technology effect against one thing's rules. Armour and attack are
 * per-class lists rather than single numbers -- Forging is "+1 against melee",
 * not "+1 attack" -- so a class the thing has no entry for gains one, which is
 * what makes a bonus against a class it never fought before take effect.
 */
function applyEffect(rules: UnitRules, effect: TechEffect): void {
  if (applyCostEffect(rules, effect)) return;
  const armorClass = effect.armorClass ?? 0;
  switch (effect.attribute) {
    case 'healingAura': rules.healingAura = effect.healingAura; break;
    case 'killReward': rules.killReward = effect.killReward; break;
    case 'garrisonCapacity':
      if (rules.transportCapacity !== undefined) rules.transportCapacity = combine(effect.operation, rules.transportCapacity, effect.amount);
      if (rules.infantryCapacity !== undefined) rules.infantryCapacity = combine(effect.operation, rules.infantryCapacity, effect.amount);
      break;
    case 'deathExplosion': rules.deathExplosion = effect.deathExplosion; break;
    case 'trainLocation': {
      const index = effect.trainingIndex ?? 0;
      if (index === 0 && effect.trainingBuilding) rules.trainedAt = effect.trainingBuilding;
      if (rules.trainLocations?.[index]) rules.trainLocations = rules.trainLocations.map((row, i) =>
        i === index ? { ...row, building: effect.trainingBuilding } : row);
      break;
    }
    case 'maxCharge':
      if (rules.fireCharge) rules.fireCharge = { ...rules.fireCharge, maximum: combine(effect.operation, rules.fireCharge.maximum, effect.amount) };
      break;
    case 'chargeRangeModifier':
      if (rules.alternateAttack) rules.alternateAttack = { ...rules.alternateAttack,
        rangeModifier: combine(effect.operation, rules.alternateAttack.rangeModifier, effect.amount) };
      break;
    case 'chargeType':
      if (rules.fireCharge) rules.fireCharge = { ...rules.fireCharge, type: combine(effect.operation, rules.fireCharge.type, effect.amount) };
      break;
    case 'hitPoints':
      rules.hp = hitPointsAfterEffect(rules.hp, effect);
      break;
    case 'lineOfSight':
      rules.lineOfSight = combine(effect.operation, rules.lineOfSight, effect.amount); break;
    case 'speed': rules.speed = combine(effect.operation, rules.speed, effect.amount); break;
    case 'trainSeconds': rules.trainSeconds = combine(effect.operation, rules.trainSeconds, effect.amount); break;
    case 'blastRadius': rules.blastRadius = combine(effect.operation, rules.blastRadius ?? 0, effect.amount); break;
    case 'searchRadius': rules.searchRadius = combine(effect.operation, rules.searchRadius ?? rules.lineOfSight, effect.amount); break;
    case 'garrisonFirepower': rules.garrisonFirepower = combine(effect.operation, rules.garrisonFirepower ?? 0, effect.amount); break;
    case 'workRate':
      if (rules.tradeRatePerSecond !== undefined) rules.tradeRatePerSecond = combine(effect.operation, rules.tradeRatePerSecond, effect.amount);
      if (rules.gather) rules.gather = { ...rules.gather, ratePerSecond: combine(effect.operation, rules.gather.ratePerSecond, effect.amount) };
      break;
    case 'carryCapacity':
      if (rules.gather) rules.gather = { ...rules.gather, capacity: combine(effect.operation, rules.gather.capacity, effect.amount) };
      break;
    case 'minRange': rules.minRange = combine(effect.operation, rules.minRange ?? 0, effect.amount); break;
    case 'reloadSeconds':
      rules.attackReloadSeconds =
        combine(effect.operation, rules.attackReloadSeconds, effect.amount); break;
    case 'accuracyPercent':
      rules.accuracyPercent = combine(effect.operation, rules.accuracyPercent ?? 100, effect.amount);
      break;
    case 'range':
      if (rules.convert) rules.convert = { ...rules.convert, range: combine(effect.operation, rules.convert.range, effect.amount) };
      if (rules.range !== undefined) {
        rules.range = combine(effect.operation, rules.range, effect.amount);
      }
      break;
    case 'armor': {
      const existing = rules.armors.find(a => a.class === armorClass);
      if (existing) existing.amount = combine(effect.operation, existing.amount, effect.amount);
      else rules.armors.push({ class: armorClass, amount: effect.amount });
      break;
    }
    case 'attack': {
      const existing = rules.attacks.find(a => a.class === armorClass);
      if (existing) existing.amount = combine(effect.operation, existing.amount, effect.amount);
      else rules.attacks.push({ class: armorClass, amount: effect.amount });
      break;
    }
    default: break; // workRate and carryCapacity are not unit attributes here
  }
}

function applyBuildingArrowEffect(rules: BuildingRules, effect: TechEffect): BuildingRules {
  const volley = rules.garrison?.volley;
  if (!volley) return rules;
  const attacks = (volley.arrowAttacks ?? []).map(a => ({ ...a }));
  const entry = attacks.find(a => a.class === effect.armorClass);
  if (entry) entry.amount = combine(effect.operation, entry.amount, effect.amount);
  else attacks.push({ class: effect.armorClass ?? 0, amount: combine(effect.operation, 0, effect.amount) });
  return { ...rules, garrison: { ...rules.garrison!, volley: { ...volley, arrowAttacks: attacks } } };
}

/**
 * A building's rules under what its owner has researched. The Castle Age gives
 * a watch tower a fifth more hit points, Arrowslits gives it another arrow,
 * Heated Shot multiplies what it does to ships, and Murder Holes takes away
 * the minimum range that stops it shooting somebody stood against its wall --
 * so this reaches the same attributes a unit's does, not hit points alone.
 */
export function buildingRulesFor(
  state: GameState, owner: Entity['owner'], kind: BuildingKind,
): BuildingRules {
  if (owner === 0) return state.rules.buildings[kind];

  if (cacheDepth > 0) {
    const seat = syncSeatCache(state, owner as PlayerId);
    const existing = seat.buildings.get(kind);
    if (existing !== undefined && existing.verifiedEpoch === stepEpoch) return existing.rules;
    const source = seat.source;
    const original = source.buildings[kind];
    if (existing !== undefined) {
      if (existing.baseRef === original) {
        const g = syncSharedBuildingGuard(original);
        if (g === existing.guard && g.gen === existing.guardGen) {
          existing.verifiedEpoch = stepEpoch;
          return existing.rules;
        }
      }
    }

    const age = seat.age;
    const ageStats = original.ageStats;
    const variant = ageStats
      ? (age >= 3 && ageStats.imperial ? 'imperial'
        : age >= 2 && ageStats.castle ? 'castle'
          : age >= 1 && ageStats.feudal ? 'feudal' : undefined)
      : undefined;
    const base = variant ? { ...original, ...ageStats![variant], datId: original.datId } : original;
    if (seat.len === 0) {
      const guard = syncSharedBuildingGuard(original);
      seat.buildings.set(kind, {
        baseRef: original,
        guard,
        guardGen: guard.gen,
        verifiedEpoch: stepEpoch,
        rules: base,
      });
      return base;
    }

    const compiled = getCompiledSeatEffects(seat);
    const includedTechs = variant ? ageStats![variant].includedTechs : undefined;
    let rules = base;

    const kindList = compiled.buildingEffects.get(kind);
    const arrowUnitId = base.garrison?.volley?.arrowUnitId;
    const arrowList = arrowUnitId !== undefined
      ? compiled.buildingEffects.get(`dat-projectile-${arrowUnitId}`)
      : undefined;

    const applyCompiledItem = (item: CompiledBuildingEffect, isArrow: boolean) => {
      if (includedTechs !== undefined && item.techId !== undefined && includedTechs.includes(item.techId)) return;
      const effect = item.effect;
      if (isArrow) {
        if (effect.attribute === 'attack') rules = applyBuildingArrowEffect(rules, effect);
        return;
      }
      if (rules.armors === base.armors) {
        rules = {
          ...rules,
          armors: base.armors.map(a => ({ ...a })),
          ...(base.attack ? { attack: { ...base.attack, attacks: base.attack.attacks.map(a => ({ ...a })) } } : {}),
        };
      }
      applyBuildingEffect(rules, effect);
    };

    if (kindList !== undefined && arrowList !== undefined) {
      let ki = 0, ai = 0;
      const kLen = kindList.length, aLen = arrowList.length;
      while (ki < kLen && ai < aLen) {
        if (kindList[ki].order < arrowList[ai].order) applyCompiledItem(kindList[ki++], false);
        else applyCompiledItem(arrowList[ai++], true);
      }
      while (ki < kLen) applyCompiledItem(kindList[ki++], false);
      while (ai < aLen) applyCompiledItem(arrowList[ai++], true);
    } else if (kindList !== undefined) {
      for (let ki = 0, kLen = kindList.length; ki < kLen; ki++) applyCompiledItem(kindList[ki], false);
    } else if (arrowList !== undefined) {
      for (let ai = 0, aLen = arrowList.length; ai < aLen; ai++) applyCompiledItem(arrowList[ai], true);
    }

    if (rules.cost !== base.cost) roundCost(rules);
    const baseArt = base.attack?.projectileArt;
    let replacesProjectile = false;
    if (baseArt !== undefined) {
      const froms = compiled.buildingProjectileFroms;
      for (let fi = 0, fLen = froms.length; fi < fLen; fi++) {
        const item = froms[fi];
        if (item.from !== baseArt) continue;
        if (includedTechs !== undefined && item.techId !== undefined && includedTechs.includes(item.techId)) continue;
        replacesProjectile = true;
        break;
      }
    }
    const art = rules.attack?.projectileArt;
    if (replacesProjectile && art && source.projectiles?.[art]) {
      const projectile = projectileRulesCompiled(source, compiled, source.projectiles[art]);
      if (projectile.key !== art) {
        rules = {
          ...rules,
          attack: { ...rules.attack!, projectileArt: projectile.key, projectileSpeed: projectile.speed },
        };
      }
    }

    const guard = syncSharedBuildingGuard(original);
    seat.buildings.set(kind, {
      baseRef: original,
      guard,
      guardGen: guard.gen,
      verifiedEpoch: stepEpoch,
      rules,
    });
    return rules;
  }

  const source = rulesForPlayer(state, owner);
  const original = source.buildings[kind];
  const player = playerFor(state, owner as PlayerId);
  const age = player.age;
  const researched = player.researched;
  const ageStats = original.ageStats;
  const variant = ageStats
    ? (age >= 3 && ageStats.imperial ? 'imperial'
      : age >= 2 && ageStats.castle ? 'castle'
        : age >= 1 && ageStats.feudal ? 'feudal' : undefined)
    : undefined;
  const base = variant ? { ...original, ...ageStats![variant], datId: original.datId } : original;
  if (!researched.length) return base;

  let rules = base;
  let replacesProjectile = false;
  for (let i = 0; i < researched.length; i++) {
    const key = researched[i];
    if (researched.indexOf(key) !== i) continue;
    const nodeId = automaticNodeId(key);
    const techId = source.technologies[key]?.techId ?? (nodeId !== undefined ? Number(nodeId) : undefined);
    if (variant && techId !== undefined && original.ageStats![variant].includedTechs?.includes(techId)) continue;
    for (const effect of technologyFor(source, key)?.effects ?? []) {
      const volley = rules.garrison?.volley;
      if (effect.projectileFrom && effect.projectileFrom === base.attack?.projectileArt) replacesProjectile = true;
      if (volley?.arrowUnitId !== undefined && effect.unit === `dat-projectile-${volley.arrowUnitId}`
        && effect.attribute === 'attack') {
        rules = applyBuildingArrowEffect(rules, effect);
        continue;
      }
      if (effect.unit !== kind) continue;
      if (rules.armors === base.armors) {
        rules = {
          ...rules,
          armors: base.armors.map(a => ({ ...a })),
          ...(base.attack ? { attack: { ...base.attack, attacks: base.attack.attacks.map(a => ({ ...a })) } } : {}),
        };
      }
      applyBuildingEffect(rules, effect);
    }
  }
  if (rules.cost !== base.cost) roundCost(rules);
  const art = rules.attack?.projectileArt;
  if (replacesProjectile && art && source.projectiles?.[art]) {
    const projectile = projectileRulesFor(source, researched, source.projectiles[art]);
    if (projectile.key !== art) rules = { ...rules, attack: { ...rules.attack!,
      projectileArt: projectile.key, projectileSpeed: projectile.speed } };
  }
  return rules;
}

export function buildingRulesForEntity(state: GameState, entity: Entity): BuildingRules;
export function buildingRulesForEntity(state: ReadonlyGameState, entity: DeepReadonly<Entity>): DeepReadonly<BuildingRules>;
export function buildingRulesForEntity(state: ReadonlyGameState, entity: DeepReadonly<Entity>): DeepReadonly<BuildingRules> {
  if (entity.convertedBuildingRules) {
    if (entity.owner !== 0) seatValue(state.players, entity.owner);
    return entity.convertedBuildingRules;
  }
  return buildingRulesFor(state as GameState, entity.owner, entity.kind as BuildingKind);
}

function roundCost(rules: Pick<UnitRules, 'cost'>): void {
  for (const resource of ['food', 'wood', 'gold', 'stone'] as const) {
    rules.cost[resource] = Math.max(0, Math.round(rules.cost[resource]));
  }
}

function applyCostEffect(rules: Pick<UnitRules, 'cost'>, effect: TechEffect): boolean {
  if (effect.attribute === 'cost' || effect.attribute?.endsWith('Cost')) {
    rules.cost = { ...rules.cost };
    for (const resource of ['food', 'wood', 'gold', 'stone'] as const) {
      if (effect.attribute === 'cost' || effect.attribute === `${resource}Cost`) {
        // Native #301 payments round each DAT cost effect, not the final
        // product. Float32 arithmetic matters: 75 * DAT(.9) is 67.5, not
        // JS's 67.499998... . See docs/vikings-calibration.md for scope.
        rules.cost[resource] = Math.round(Math.fround(combine(effect.operation, rules.cost[resource], effect.amount)));
      }
    }
    return true;
  }
  return false;
}

function applyBuildingEffect(rules: BuildingRules, effect: TechEffect): void {
  if (applyCostEffect(rules, effect)) return;
  const armorClass = effect.armorClass ?? 0;
  switch (effect.attribute) {
    case 'healingAura': rules.healingAura = effect.healingAura; break;
    case 'blastRadius':
      if (rules.attack) rules.attack.blastRadius = combine(effect.operation, rules.attack.blastRadius ?? 0, effect.amount);
      break;
    case 'populationSupport': rules.popSupport = combine(effect.operation, rules.popSupport, effect.amount); break;
    case 'persistentPopulationSupport': rules.persistentPopSupport = combine(effect.operation, rules.persistentPopSupport ?? 0, effect.amount); break;
    case 'garrisonCapacity':
      if (rules.garrison) rules.garrison = { ...rules.garrison, capacity: combine(effect.operation, rules.garrison.capacity, effect.amount) };
      break;
    case 'garrisonMaxProjectiles':
      if (rules.garrison?.volley) rules.garrison = { ...rules.garrison, volley: { ...rules.garrison.volley,
        max: combine(effect.operation, rules.garrison.volley.max, effect.amount) } };
      break;
    case 'totalProjectiles':
      if (rules.garrison?.volley) rules.garrison = { ...rules.garrison, volley: { ...rules.garrison.volley,
        base: combine(effect.operation, rules.garrison.volley.base, effect.amount) } };
      break;
    case 'garrisonHealRate':
      if (rules.garrison) rules.garrison = { ...rules.garrison, healRate: combine(effect.operation, rules.garrison.healRate, effect.amount) };
      break;
    case 'workRate': rules.workRate = combine(effect.operation, rules.workRate ?? 1, effect.amount); break;
    case 'hitPoints': rules.hp = combine(effect.operation, rules.hp, effect.amount); break;
    case 'lineOfSight':
      rules.lineOfSight = combine(effect.operation, rules.lineOfSight, effect.amount); break;
    case 'armor': {
      const existing = rules.armors.find(a => a.class === armorClass);
      if (existing) existing.amount = combine(effect.operation, existing.amount, effect.amount);
      else rules.armors.push({ class: armorClass, amount: effect.amount });
      break;
    }
    case 'attack': {
      if (!rules.attack) break;
      const existing = rules.attack.attacks.find(a => a.class === armorClass);
      if (existing) existing.amount = combine(effect.operation, existing.amount, effect.amount);
      else rules.attack.attacks.push({ class: armorClass, amount: effect.amount });
      break;
    }
    case 'range':
      if (rules.attack) rules.attack.range = combine(effect.operation, rules.attack.range, effect.amount);
      break;
    case 'minRange':
      if (rules.attack) {
        rules.attack.minRange = combine(effect.operation, rules.attack.minRange ?? 0, effect.amount);
      }
      break;
    case 'reloadSeconds':
      if (rules.attack) {
        rules.attack.reloadSeconds =
          combine(effect.operation, rules.attack.reloadSeconds, effect.amount);
      }
      break;
    case 'accuracyPercent':
      if (rules.attack) {
        rules.attack.accuracyPercent =
          combine(effect.operation, rules.attack.accuracyPercent ?? 100, effect.amount);
      }
      break;
    default: break;
  }
}
