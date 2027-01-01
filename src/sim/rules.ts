/**
 * What a player's research does to the base rules. These lived in game.ts
 * until visibility needed them too (issue #29: Town Watch changed the rules
 * table and nothing that computes sight ever read it); game.ts imports
 * visibility, so they moved here to keep the import graph acyclic.
 */
import type { BuildingRules, GameRules, ProjectileRules, TechEffect, UnitRules } from './data';
import { isBuilding, isUnit } from './data';
import { rulesForPlayer } from './civilizations';
import { technologyFor } from './technologies';
import { sameSide, seatValue, playerFor } from './army-teams';
import type { BuildingKind, DeepReadonly, Entity, GameState, PlayerId, ReadonlyGameState, UnitKind } from './types';

interface CachedUnitRulesEntry {
  age: number;
  len: number;
  last: string;
  researched: readonly string[];
  source: object;
  rules: UnitRules;
}

interface CachedBuildingRulesEntry {
  age: number;
  len: number;
  last: string;
  researched: readonly string[];
  source: object;
  rules: BuildingRules;
}

interface CachedPlayerAttrEntry {
  len: number;
  last: string;
  researched: readonly string[];
  source: object;
  value: number | undefined;
}

/** Rules cache state: active only during withRulesCache execution. Cleared on exit. */
let cacheDepth = 0;
let cacheEpoch = 1;
const unitCacheByOwner: (Map<string, CachedUnitRulesEntry> | undefined)[] = [];
const buildingCacheByOwner: (Map<string, CachedBuildingRulesEntry> | undefined)[] = [];
const attrCacheByOwner: (Map<string, CachedPlayerAttrEntry> | undefined)[] = [];

/** Active scoped cache epoch (`0` outside `withRulesCache`), shared by derived
 * caches such as `researchedAttribute` so mutations outside a step never read stale rules. */
export function activeRulesCacheEpoch(): number {
  return cacheDepth > 0 ? cacheEpoch : 0;
}

/** Wraps function execution with an active rules cache for the duration. Nesting-safe. */
export function withRulesCache<T>(fn: () => T): T {
  cacheDepth++;
  try {
    return fn();
  } finally {
    cacheDepth--;
    if (cacheDepth === 0) {
      cacheEpoch++;
      for (let i = 0; i < unitCacheByOwner.length; i++) unitCacheByOwner[i]?.clear();
      for (let i = 0; i < buildingCacheByOwner.length; i++) buildingCacheByOwner[i]?.clear();
      for (let i = 0; i < attrCacheByOwner.length; i++) attrCacheByOwner[i]?.clear();
    }
  }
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
  const rules = rulesForPlayer(state, owner);
  const legacy = name === 'farmFoodAmount' ? rules.buildings.farm.farmAmount
    : name === 'unitRepairCost' ? rules.repairCostFraction.unit
      : name === 'buildingRepairCost' ? rules.repairCostFraction.building : undefined;
  const attributes = rules.playerAttributes;
  let value = (attributes && Object.hasOwn(attributes, name) ? attributes[name] : undefined) ?? legacy;
  if (value === undefined || owner === 0) return value;
  const researched = playerFor(state, owner as PlayerId).researched;
  if (!researched.length) return value;
  const lastTech = researched[researched.length - 1] ?? '';
  if (cacheDepth > 0) {
    const slot = attrCacheByOwner[owner];
    const hit = slot?.get(name);
    if (hit && hit.len === researched.length && hit.last === lastTech && hit.researched === researched && hit.source === rules) {
      return hit.value;
    }
  }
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
  const result = value * reapplied;
  if (cacheDepth > 0) {
    let slot = attrCacheByOwner[owner];
    if (!slot) { slot = new Map(); attrCacheByOwner[owner] = slot; }
    slot.set(name, { len: researched.length, last: lastTech, researched, source: rules, value: result });
  }
  return result;
}

export function populationLimitFor(state: GameState, owner: PlayerId): number {
  return (state.populationLimit ?? rulesForPlayer(state, owner).populationLimit ?? Infinity)
    + (playerAttributeFor(state, owner, 'unitLimit') ?? 0);
}

/** Existing units may carry a conversion snapshot; creation/availability uses
 * unitRulesFor instead. Never resolve a captured unique unit through its new
 * owner's trainable catalogue. */
export function unitRulesForEntity(state: GameState, entity: Entity): UnitRules;
export function unitRulesForEntity(state: ReadonlyGameState, entity: DeepReadonly<Entity>): DeepReadonly<UnitRules>;
export function unitRulesForEntity(state: ReadonlyGameState, entity: DeepReadonly<Entity>): DeepReadonly<UnitRules> {
  if (entity.convertedRules && entity.owner !== 0) seatValue(state.players, entity.owner);
  const rules = entity.convertedRules ?? unitRulesFor(state as GameState, entity.owner, entity.kind as UnitKind);
  return entity.unpacked && rules.unpacked ? { ...rules,
    lineOfSight: rules.unpacked.lineOfSight ?? rules.lineOfSight,
    searchRadius: rules.unpacked.searchRadius ?? rules.searchRadius,
    armors: rules.unpacked.armors ?? rules.armors,
  } : rules;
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

/** What a player has researched, applied to one unit kind's rules. */
export function unitRulesFor(state: GameState, owner: Entity['owner'], kind: UnitKind): UnitRules {
  const source = rulesForPlayer(state, owner);
  const base = source.units[kind];
  if (owner === 0) return base;
  const player = playerFor(state, owner as PlayerId);
  const researched = player.researched;
  if (!researched.length) return base;

  const lastTech = researched[researched.length - 1] ?? '';
  if (cacheDepth > 0) {
    const slot = unitCacheByOwner[owner];
    const entry = slot?.get(kind);
    if (entry && entry.age === player.age && entry.len === researched.length && entry.last === lastTech && entry.researched === researched && entry.source === source) {
      return entry.rules;
    }
  }

  let rules = base;
  let replacesPrimaryProjectile = false;
  for (let i = 0; i < researched.length; i++) {
    const key = researched[i];
    if (researched.indexOf(key) !== i) continue;
    for (const effect of technologyFor(source, key)?.effects ?? []) {
      if (effect.projectileFrom && effect.projectileFrom === base.projectileArt) replacesPrimaryProjectile = true;
      if (rules.unpacked?.unit && effect.unit === rules.unpacked.unit) {
        if (effect.attribute === 'workRate') {
          // This pair's work-rate modifier is an inverse packing clock.
          const before = rules.unpacked.workRate ?? 1;
          const rate = combine(effect.operation, before, effect.amount);
          rules = { ...rules, unpacked: { ...rules.unpacked, workRate: rate,
            seconds: rules.unpacked.seconds * before / Math.max(Number.EPSILON, rate) } };
          continue;
        }
        const deployed: UnitRules = { ...rules, ...rules.unpacked,
          armors: (rules.unpacked.armors ?? rules.armors).map(a => ({ ...a })),
          attacks: rules.unpacked.attacks.map(a => ({ ...a })),
        };
        applyEffect(deployed, effect);
        rules = { ...rules, unpacked: { ...rules.unpacked,
          attacks: deployed.attacks, armors: deployed.armors, range: deployed.range!,
          minRange: deployed.minRange!, attackReloadSeconds: deployed.attackReloadSeconds,
          lineOfSight: deployed.lineOfSight, searchRadius: deployed.searchRadius,
          accuracyPercent: deployed.accuracyPercent, blastRadius: deployed.blastRadius,
        } };
        continue;
      }
      if (base.piercing && effect.unit === base.piercing.unit && effect.attribute === 'attack') {
        const attacks = (rules.piercing ?? base.piercing).attacks.map(a => ({ ...a }));
        const entry = attacks.find(a => a.class === effect.armorClass);
        if (entry) entry.amount = combine(effect.operation, entry.amount, effect.amount);
        else attacks.push({ class: effect.armorClass ?? 0, amount: combine(effect.operation, 0, effect.amount) });
        rules = { ...rules, piercing: { ...base.piercing, attacks } };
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
  if (rules.cost !== base.cost) roundCost(rules);
  if (replacesPrimaryProjectile && rules.projectileArt && source.projectiles?.[rules.projectileArt]) {
    const projectile = projectileRulesFor(source, researched, source.projectiles[rules.projectileArt]);
    if (projectile.key !== rules.projectileArt) rules = { ...rules, projectileArt: projectile.key, projectileSpeed: projectile.speed,
      interceptRadius: projectile.interceptRadius, piercing: projectile.piercing };
  }
  if (rules.volley?.secondary) rules = { ...rules, volley: { ...rules.volley, secondary: projectileRulesFor(source, researched, rules.volley.secondary) } };
  if (rules.alternateAttack) rules = { ...rules, alternateAttack: { ...rules.alternateAttack,
    projectile: projectileRulesFor(source, researched, rules.alternateAttack.projectile) } };
  const healRange = rules.heal ? playerAttributeFor(state, owner, 'healRange') : undefined;
  if (rules.heal && healRange !== undefined && healRange > 0) rules = { ...rules, heal: { ...rules.heal, range: healRange } };
  const healRate = rules.heal ? playerAttributeFor(state, owner, 'healRateModifer') : undefined;
  // DAT resource89=0 is the default sentinel; Byzantine team400 sets2,
  // corroborated by the owned +100% healing description (120156).
  if (rules.heal && healRate !== undefined && healRate > 0) rules = { ...rules,
    heal: { ...rules.heal, hitPointsPerSecond: rules.heal.hitPointsPerSecond * healRate } };

  if (cacheDepth > 0) {
    let slot = unitCacheByOwner[owner];
    if (!slot) { slot = new Map(); unitCacheByOwner[owner] = slot; }
    slot.set(kind, { age: player.age, len: researched.length, last: lastTech, researched, source, rules });
  }
  return rules;
}

/** Projectile research has its own target IDs, including Rocketry's art swap. */
function projectileRulesFor(source: GameRules, researched: string[], original: ProjectileRules): ProjectileRules {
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
  const source = rulesForPlayer(state, owner);
  const original = source.buildings[kind];
  if (owner === 0) return original;
  const player = playerFor(state, owner as PlayerId);
  const age = player.age;
  const researched = player.researched;
  const lastTech = researched.length ? researched[researched.length - 1] : '';
  // Check cache BEFORE allocating ageStats variant clones (#423).
  if (cacheDepth > 0) {
    const slot = buildingCacheByOwner[owner];
    const entry = slot?.get(kind);
    if (entry && entry.age === age && entry.len === researched.length && entry.last === lastTech && entry.researched === researched && entry.source === source) {
      return entry.rules;
    }
  }
  const ageStats = original.ageStats;
  const variant = ageStats
    ? (age >= 3 && ageStats.imperial ? 'imperial'
      : age >= 2 && ageStats.castle ? 'castle'
        : age >= 1 && ageStats.feudal ? 'feudal' : undefined)
    : undefined;
  const base = variant ? { ...original, ...ageStats![variant], datId: original.datId } : original;
  if (!researched.length) {
    if (cacheDepth > 0) {
      let slot = buildingCacheByOwner[owner];
      if (!slot) { slot = new Map(); buildingCacheByOwner[owner] = slot; }
      slot.set(kind, { age, len: 0, last: '', researched, source, rules: base });
    }
    return base;
  }

  let rules = base;
  let replacesProjectile = false;
  for (let i = 0; i < researched.length; i++) {
    const key = researched[i];
    if (researched.indexOf(key) !== i) continue;
    const techId = source.technologies[key]?.techId ?? (key.startsWith('automatic-') ? Number(key.slice(10)) : undefined);
    if (variant && techId !== undefined && original.ageStats![variant].includedTechs?.includes(techId)) continue;
    for (const effect of technologyFor(source, key)?.effects ?? []) {
      const volley = rules.garrison?.volley;
      if (effect.projectileFrom && effect.projectileFrom === base.attack?.projectileArt) replacesProjectile = true;
      if (volley?.arrowUnitId !== undefined && effect.unit === `dat-projectile-${volley.arrowUnitId}`
        && effect.attribute === 'attack') {
        const attacks = (volley.arrowAttacks ?? []).map(a => ({ ...a }));
        const entry = attacks.find(a => a.class === effect.armorClass);
        if (entry) entry.amount = combine(effect.operation, entry.amount, effect.amount);
        else attacks.push({ class: effect.armorClass ?? 0, amount: combine(effect.operation, 0, effect.amount) });
        rules = { ...rules, garrison: { ...rules.garrison!, volley: { ...volley, arrowAttacks: attacks } } };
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

  if (cacheDepth > 0) {
    let slot = buildingCacheByOwner[owner];
    if (!slot) { slot = new Map(); buildingCacheByOwner[owner] = slot; }
    slot.set(kind, { age, len: researched.length, last: lastTech, researched, source, rules });
  }
  return rules;
}

export function buildingRulesForEntity(state: GameState, entity: Entity): BuildingRules;
export function buildingRulesForEntity(state: ReadonlyGameState, entity: DeepReadonly<Entity>): DeepReadonly<BuildingRules>;
export function buildingRulesForEntity(state: ReadonlyGameState, entity: DeepReadonly<Entity>): DeepReadonly<BuildingRules> {
  if (entity.convertedBuildingRules && entity.owner !== 0) seatValue(state.players, entity.owner);
  return entity.convertedBuildingRules ?? buildingRulesFor(state as GameState, entity.owner, entity.kind as BuildingKind);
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
