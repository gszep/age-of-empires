import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { FALLBACK_RULES, rulesFromManifest, type ContentManifest, type UnitRules } from './data';
import { activateAutomaticTechnologies, applyCommand, createGame, rulesForPlayer, stepGame, unitRulesFor, unitRulesForEntity } from './game';
import { updateVisibility } from './visibility';
import { synchronizationHash } from '../shared/checksum';
import { replayRecord, runMatch, type Strategy } from '../headless/runner';
import type { BuildingKind, Command, Entity, GameState, PlayerId, UnitKind } from './types';
import { playerFor } from './army-teams';

// Issue #322 acceptance: a Briton monk converting the real Inca unique units
// keeps donor stats and paid upgrades (#178 machinery). Source identity (DAT
// ids, producers, the 1402/1351/1352 Champi chain and 509) follows pinned
// civ21; combat numbers are distinct fixture values, NOT balance calibration —
// the owned importer tests (tools/test_inca.py) own that contract.
const sides = { 1: 'incas', 2: 'britons' } as const;

const HIT_POINTS = {
  'dat-unit-879': 70, // Kamayuk
  'dat-unit-881': 80, // Elite Kamayuk
  'dat-unit-185': 35, // Slinger
  'dat-unit-2550': 35, // Champi Scout
  'dat-unit-2588': 40, // Champi Runner
  'dat-unit-2552': 55, // Champi Warrior
  'dat-unit-2554': 65, // Elite Champi Warrior
} as const satisfies Record<string, number>;

const VENUE = {
  'dat-unit-879': 82, 'dat-unit-881': 82, // castle
  'dat-unit-185': 87, // archery range
  'dat-unit-2550': 12, 'dat-unit-2588': 12, 'dat-unit-2552': 12, 'dat-unit-2554': 12, // barracks
} as const satisfies Record<string, number>;

function manifest(): ContentManifest {
  const civilization = { ...structuredClone(FALLBACK_RULES.civilization), key: 'britons' };
  const shell = { hitPoints: 600, collision: [1, 1] as [number, number], lineOfSight: 6 };
  const unit = (key: keyof typeof HIT_POINTS & string) => ({
    ...shell, id: Number(key.slice('dat-unit-'.length)), category: 'unit',
    hitPoints: HIT_POINTS[key], collision: [0.2, 0.2] as [number, number],
    speedTilesPerSecond: 1, cost: { food: 50, gold: 25 }, populationCost: 1,
    train: { buildingId: VENUE[key], seconds: 25 },
    combat: {
      reloadSeconds: 2, frameDelay: 10,
      minimumRange: key === 'dat-unit-185' ? 1 : 0, maximumRange: key === 'dat-unit-185' ? 4 : 0,
      attacks: [{ class: 4, amount: 3 }],
      armors: [{ class: 4, amount: key === 'dat-unit-881' ? 1 : 0 }, { class: 3, amount: 0 }],
    },
  });
  const entities: ContentManifest['entities'] =
    Object.fromEntries((Object.keys(HIT_POINTS) as (keyof typeof HIT_POINTS)[]).map(key => [key, unit(key)]));
  for (const [key, id] of [['town-center', 109], ['barracks', 12], ['castle', 82], ['archery-range', 87]] as const) {
    entities[key] = { ...shell, id, category: 'building' };
  }
  const upgrade = (techId: number, from: string, to: string) => ({
    techId, name: `fixture ${techId}`, researchSeconds: 0.1,
    cost: { food: 0, wood: 0, gold: 0, stone: 0 }, researchedAt: 109, requiresAge: 0,
    effects: [], upgrades: [{ from, to }],
  });
  return {
    civilization, entities: {}, civilizations: { incas: {
      civilization: { ...civilization, key: 'incas', unavailable: { technologies: [], units: [], buildings: [] } },
      entities, technologies: {
        'elite-kamayuk': upgrade(509, 'dat-unit-879', 'dat-unit-881'),
        'champi-runner': upgrade(1402, 'dat-unit-2550', 'dat-unit-2588'),
        'champi-warrior': upgrade(1351, 'dat-unit-2588', 'dat-unit-2552'),
        'elite-champi-warrior': upgrade(1352, 'dat-unit-2552', 'dat-unit-2554'),
        // Real effect shapes from pinned 516/517; fixture amounts.
        'andean-sling': { techId: 516, name: 'fixture Andean Sling', researchSeconds: 0.1,
          cost: { food: 0, wood: 0, gold: 0, stone: 0 }, researchedAt: 109, requiresAge: 0,
          effects: [
            { unit: 'dat-unit-185', attribute: 'minRange', operation: 'set', amount: 0 },
            { unit: 'dat-unit-185', attribute: 'attack', armorClass: 3, operation: 'add', amount: 1 },
          ] },
        'fabric-shields': { techId: 517, name: 'fixture Fabric Shields', researchSeconds: 0.1,
          cost: { food: 0, wood: 0, gold: 0, stone: 0 }, researchedAt: 109, requiresAge: 0,
          effects: (Object.keys(HIT_POINTS) as (keyof typeof HIT_POINTS)[]).flatMap(unit => [
            { unit, attribute: 'armor', armorClass: 4, operation: 'add', amount: 1 },
            { unit, attribute: 'armor', armorClass: 3, operation: 'add', amount: 1 },
          ]) },
      },
    } },
  };
}

function arena(): GameState {
  const state = createGame(322, rulesFromManifest(manifest()), sides);
  state.entities = state.entities.filter(e => e.kind === 'town-center');
  state.terrain.fill(0);
  state.elevation.fill(0);
  return state;
}

function spawn(state: GameState, kind: UnitKind, owner: PlayerId, x = 60.5, y = 50.5): Entity {
  const rules = unitRulesFor(state, owner, kind);
  const entity: Entity = { id: state.nextId++, kind, owner, position: { x, y }, hp: rules.hp,
    maxHp: rules.hp, radius: rules.radius, activity: 'idle', order: { kind: 'idle' } };
  state.entities.push(entity);
  return entity;
}

function command(state: GameState, value: Command): void {
  updateVisibility(state);
  expect(applyCommand(state, value)).toEqual({ ok: true });
}

function research(state: GameState, player: PlayerId, tech: string): void {
  Object.assign(playerFor(state, player), { food: 10000, wood: 10000, gold: 10000, stone: 10000 });
  const tc = state.entities.find(e => e.owner === player && e.kind === 'town-center')!;
  command(state, { kind: 'research', player, buildingId: tc.id, tech });
  for (let i = 0; i < 1200 && !playerFor(state, player).researched.includes(tech); i++) stepGame(state);
  expect(playerFor(state, player).researched).toContain(tech);
}

/** Donor-effective combat view: what the donor's research made of the kind. */
function stats(state: GameState, entity: Entity) {
  const rules = unitRulesForEntity(state, entity);
  return { hp: rules.hp, speed: rules.speed, range: rules.range, minRange: rules.minRange,
    attacks: rules.attacks, armors: rules.armors };
}

function convert(state: GameState, monk: Entity, target: Entity): void {
  command(state, { kind: 'order', player: monk.owner as PlayerId, entityIds: [monk.id],
    target: target.position, targetId: target.id });
  expect(monk.order.kind).toBe('convert');
  for (let i = 0; i < 400 && target.owner !== monk.owner; i++) stepGame(state);
  expect(target.owner).toBe(monk.owner);
}

describe('converted Inca unique units (#322, machinery from #178)', () => {
  it('a converted Elite Kamayuk keeps the donor-effective stats of the 509 promotion and Fabric Shields', () => {
    const state = arena();
    const kamayuk = spawn(state, 'dat-unit-879', 1);
    research(state, 1, 'elite-kamayuk');
    expect(kamayuk.kind).toBe('dat-unit-881');
    research(state, 1, 'fabric-shields');
    const monk = spawn(state, 'monk', 2, 58.5);
    convert(state, monk, kamayuk);
    expect(kamayuk.owner).toBe(2);
    expect(kamayuk.convertedRules).toBeDefined();
    const reference = spawn(state, 'dat-unit-881', 1, 20.5, 20.5);
    expect(stats(state, kamayuk)).toEqual(stats(state, reference));
    // The recipient's catalogue has no such kind: captured, not adopted.
    const britons = state.entities.find(e => e.owner === 2 && e.kind === 'town-center')!;
    expect(applyCommand(state, { kind: 'train', player: 2, buildingId: britons.id, unit: 'dat-unit-881' }))
      .toMatchObject({ ok: false, reason: 'unit dat-unit-881 is not loaded' });
  });

  it('an un-upgraded Kamayuk keeps its snapshot when the donor later researches 509', () => {
    const state = arena();
    const witness = spawn(state, 'dat-unit-879', 1, 70.5, 70.5);
    const captured = spawn(state, 'dat-unit-879', 1);
    const monk = spawn(state, 'monk', 2, 58.5);
    convert(state, monk, captured);
    const before = stats(state, captured);
    expect(captured.kind).toBe('dat-unit-879');
    research(state, 1, 'elite-kamayuk');
    // The donor's own Kamayuk walks the promotion; the converted one does not.
    expect(witness.kind).toBe('dat-unit-881');
    expect(captured.kind).toBe('dat-unit-879');
    expect(stats(state, captured)).toEqual(before);
  });

  it("a converted Slinger keeps Andean Sling and ignores the recipient's own research", () => {
    const state = arena();
    const slinger = spawn(state, 'dat-unit-185', 1);
    research(state, 1, 'andean-sling');
    const monk = spawn(state, 'monk', 2, 58.5);
    convert(state, monk, slinger);
    const reference = spawn(state, 'dat-unit-185', 1, 20.5, 20.5);
    const kept = stats(state, slinger);
    expect(kept).toEqual(stats(state, reference));
    expect(kept.minRange).toBe(0); // the fixture Slinger natively has minimumRange 1
    expect(kept.attacks).toContainEqual({ class: 3, amount: 1 });
    // Briton research targets Briton kinds; the snapshot stays untouched.
    research(state, 2, 'loom');
    expect(stats(state, slinger)).toEqual(kept);
  });

  it('the Champi line keeps its walked form, and the donor alone walks the 1402/1351/1352 chain', () => {
    const state = arena();
    const scout = spawn(state, 'dat-unit-2550', 1);
    for (const tech of ['champi-runner', 'champi-warrior', 'elite-champi-warrior']) research(state, 1, tech);
    expect(scout.kind).toBe('dat-unit-2554');
    research(state, 1, 'fabric-shields');
    const monk = spawn(state, 'monk', 2, 58.5);
    convert(state, monk, scout);
    const reference = spawn(state, 'dat-unit-2554', 1, 20.5, 20.5);
    expect(stats(state, scout)).toEqual(stats(state, reference));
    const britons = state.entities.find(e => e.owner === 2 && e.kind === 'town-center')!;
    expect(applyCommand(state, { kind: 'train', player: 2, buildingId: britons.id, unit: 'dat-unit-2554' }))
      .toMatchObject({ ok: false, reason: 'unit dat-unit-2554 is not loaded' });
  });
});

// ---------------------------------------------------------------------------
// Owned-data acceptance (#322 item 1). The pinned Inca profile from
// public/imported/aoe2 (or CIV_PROFILE_CONTENT) supplies the real Kamayuk,
// Slinger and Champi stats, the blacksmith/archery lines, Andean Sling 516,
// Fabric Shields 517 and the 509/1402/1351/1352 promotion chains. The tests
// below are the acceptance the shared #178 machinery never exercised with
// these units: they pin the donor-effective numbers a Briton capture must
// keep, and the recipient research it must refuse.
// ---------------------------------------------------------------------------
const ownedManifestPath = process.env.CIV_PROFILE_CONTENT ?? 'public/imported/aoe2/manifest.json';
const owned = existsSync(ownedManifestPath)
  ? rulesFromManifest(JSON.parse(readFileSync(ownedManifestPath, 'utf8')) as ContentManifest)
  : undefined;

/** Every donor research that names an Inca unique unit in the pinned profile. */
const OWNED_RESEARCH = {
  melee: ['forging', 'iron-casting', 'blast-furnace',
    'scale-mail-armor', 'chain-mail-armor', 'plate-mail-armor'] as const,
  archer: ['fletching', 'bodkin-arrow', 'bracer',
    'padded-archer-armor', 'leather-archer-armor', 'ring-archer-armor'] as const,
  unique: ['andean-sling', 'fabric-shields'] as const,
} as const;

/** Pinned donor-effective numbers after all of OWNED_RESEARCH, from the owned
 * DAT: Kamayuk 7/8 melee +4 blacksmith, 1/1 melee/pierce base armour, the
 * Champi line 3/5/9/11 melee and 2/2/3/4 pierce armour, Slinger 4 pierce +4
 * anti-infantry with minimum range 1 removed by 516. Mail is +1/+1/+1 melee
 * and +1/+1/+2 pierce; the archery line is +1 attack, +1 range each; 517 is
 * +1 melee AND +1 pierce armour for all seven uniques (its full effect list). */
const PINNED: Record<string, { name: string; hp: number; melee: number; pierce: number;
  antiInfantry: number; meleeArmor: number; pierceArmor: number;
  range: number | undefined; minRange: number | undefined; speed: number }> = {
  'dat-unit-879': { name: 'Kamayuk', hp: 70, melee: 11, pierce: 0, antiInfantry: 0,
    meleeArmor: 5, pierceArmor: 5, range: 1, minRange: undefined, speed: 1 },
  'dat-unit-881': { name: 'Elite Kamayuk', hp: 80, melee: 12, pierce: 0, antiInfantry: 0,
    meleeArmor: 5, pierceArmor: 6, range: 1, minRange: undefined, speed: 1 },
  'dat-unit-185': { name: 'Slinger', hp: 35, melee: 0, pierce: 8, antiInfantry: 4,
    meleeArmor: 4, pierceArmor: 5, range: 8, minRange: 0, speed: 0.96 },
  'dat-unit-2550': { name: 'Champi Scout', hp: 35, melee: 7, pierce: 0, antiInfantry: 0,
    meleeArmor: 4, pierceArmor: 7, range: undefined, minRange: undefined, speed: 1 },
  'dat-unit-2588': { name: 'Champi Runner', hp: 40, melee: 9, pierce: 0, antiInfantry: 0,
    meleeArmor: 4, pierceArmor: 7, range: undefined, minRange: undefined, speed: 1.1 },
  'dat-unit-2552': { name: 'Champi Warrior', hp: 55, melee: 13, pierce: 0, antiInfantry: 0,
    meleeArmor: 4, pierceArmor: 8, range: undefined, minRange: undefined, speed: 1.1 },
  'dat-unit-2554': { name: 'Elite Champi Warrior', hp: 65, melee: 15, pierce: 0, antiInfantry: 0,
    meleeArmor: 4, pierceArmor: 9, range: undefined, minRange: undefined, speed: 1.1 },
};
const PINNED_KINDS = Object.keys(PINNED) as (keyof typeof PINNED & UnitKind)[];

const RESEARCH_VENUES = ['blacksmith', 'castle', 'barracks', 'archery-range', 'monastery'] as const;

describe.skipIf(!owned?.civilizations?.incas)('owned Inca conversion acceptance (#322 item 1)', () => {
  function ownedArena(): GameState {
    const state = createGame(322, owned!, sides);
    state.entities = state.entities.filter(e => e.kind === 'town-center');
    state.terrain.fill(0);
    state.elevation.fill(0);
    for (const owner of [1, 2] as const) {
      Object.assign(playerFor(state, owner), { age: 3, food: 30000, wood: 30000, gold: 30000, stone: 30000 });
    }
    // Age-triggered civilisation bonuses (Briton archer range 382/403, Inca
    // unit upkeep 152-155, scout sight 90) enter `researched` like any tech.
    activateAutomaticTechnologies(state);
    return state;
  }

  /** A completed research venue at a fixed clear spot; building-triggered
   * automatic nodes (e.g. castle 266 for Elite Longbowman) fire on spawn. */
  function venue(state: GameState, owner: PlayerId, kind: BuildingKind): Entity {
    const rules = rulesForPlayer(state, owner).buildings[kind];
    const built = state.entities
      .filter(e => e.owner === owner && (RESEARCH_VENUES as readonly string[]).includes(e.kind)).length;
    const entity: Entity = { id: state.nextId++, kind, owner,
      position: { x: 8 + built * 4, y: owner === 1 ? 8 : state.height - 8 },
      hp: rules.hp, maxHp: rules.hp, radius: rules.radius, activity: 'idle', order: { kind: 'idle' } };
    state.entities.push(entity);
    activateAutomaticTechnologies(state);
    return entity;
  }

  function researchAll(state: GameState, owner: PlayerId, techs: readonly string[]): void {
    for (const tech of techs) {
      if (playerFor(state, owner).researched.includes(tech)) continue;
      const kind = rulesForPlayer(state, owner).technologies[tech].researchedAt;
      const building = state.entities.find(e => e.owner === owner && e.kind === kind
        && e.buildProgress === undefined && !e.dead) ?? venue(state, owner, kind);
      command(state, { kind: 'research', player: owner, buildingId: building.id, tech });
      for (let i = 0; i < 20000 && !playerFor(state, owner).researched.includes(tech); i++) stepGame(state);
      expect(playerFor(state, owner).researched, tech).toContain(tech);
    }
  }

  function convertWith(state: GameState, recipient: PlayerId, target: Entity): void {
    const monk = spawn(state, 'monk', recipient, target.position.x + 2, target.position.y);
    // The owned Inca uniques fight back while the 5-9s window runs; a pinned
    // 30-HP monk dies to a researched Kamayuk mid-conversion. Boosting only
    // the converter's wounds never touches the captured unit's donor state.
    monk.hp = monk.maxHp = 10000;
    convert(state, monk, target);
    expect(target.convertedRules).toBeDefined();
  }

  /** The donor-effective combat view the mission pins, with pinned entries
   * absent from a kind's attack/armor list reading as zero. */
  function donorView(rules: UnitRules) {
    const at = (kind: number) => rules.attacks.find(a => a.class === kind)?.amount ?? 0;
    const armor = (kind: number) => rules.armors.find(a => a.class === kind)?.amount ?? 0;
    return { hp: rules.hp, speed: rules.speed, range: rules.range, minRange: rules.minRange,
      melee: at(4), pierce: at(3), antiInfantry: at(1), meleeArmor: armor(4), pierceArmor: armor(3) };
  }

  it.each(PINNED_KINDS)('%s: a Briton monk keeps the donor’s researched stats, wounds and identity', kind => {
    const state = ownedArena();
    researchAll(state, 1, [...OWNED_RESEARCH.melee, ...OWNED_RESEARCH.archer, ...OWNED_RESEARCH.unique]);
    const target = spawn(state, kind, 1);
    target.hp -= 7; // conversion must neither heal nor rescale a wound
    const reference = spawn(state, kind, 1, 20.5, 20.5);
    const frozen = structuredClone(unitRulesForEntity(state, target));
    const { name, ...pinned } = PINNED[kind];
    convertWith(state, 2, target);
    expect(target).toMatchObject({ owner: 2, kind, hp: pinned.hp - 7 });
    expect(target.maxHp).toBe(pinned.hp);
    // The snapshot is exactly the donor's donor-effective rules...
    expect(unitRulesForEntity(state, target)).toEqual(frozen);
    // ...identical to a donor-side unit of the same kind, and pinned.
    expect(unitRulesForEntity(state, target)).toEqual(unitRulesForEntity(state, reference));
    expect(donorView(unitRulesForEntity(state, target))).toEqual(pinned);
    // Captured, not adopted: the Briton catalogue refuses to train the kind.
    const venueKind = rulesForPlayer(state, 2).units[kind].trainedAt;
    const recipient = state.entities.find(e => e.owner === 2 && e.kind === venueKind)
      ?? venue(state, 2, venueKind as BuildingKind);
    expect(applyCommand(state, { kind: 'train', player: 2, buildingId: recipient.id, unit: kind })
      .ok).toBe(false);
    expect(playerFor(state, 2).researched).not.toContain('fabric-shields');
  });

  it('later research and promotions on either side never reach the captured Champi Scout or Kamayuk', () => {
    const state = ownedArena();
    researchAll(state, 1, ['forging', 'scale-mail-armor']);
    const capturedScout = spawn(state, 'dat-unit-2550', 1);
    capturedScout.hp -= 7;
    const witness = spawn(state, 'dat-unit-2550', 1, 40.5, 50.5);
    const capturedKamayuk = spawn(state, 'dat-unit-879', 1, 60.5, 55.5);
    convertWith(state, 2, capturedScout);
    convertWith(state, 2, capturedKamayuk);
    const frozenScout = structuredClone(unitRulesForEntity(state, capturedScout));
    const frozenKamayuk = structuredClone(unitRulesForEntity(state, capturedKamayuk));
    const hp = capturedScout.hp;

    // The donor finishes its own research and walks the 1402/1351/1352 chain:
    // its own scout promotes, the captured one does not.
    researchAll(state, 1, ['iron-casting', 'blast-furnace', 'chain-mail-armor', 'plate-mail-armor',
      'fabric-shields', 'champi-runner', 'champi-warrior', 'elite-champi-warrior']);
    expect(witness.kind).toBe('dat-unit-2554');
    expect(capturedScout.kind).toBe('dat-unit-2550');
    expect(capturedScout.hp).toBe(hp);
    expect(unitRulesForEntity(state, capturedScout)).toEqual(frozenScout);
    expect(unitRulesForEntity(state, capturedKamayuk)).toEqual(frozenKamayuk);

    // The recipient's own blacksmith, Yeomen and archery lines name these
    // very units in the pinned Briton profile; the snapshot stays untouched.
    researchAll(state, 2, [...OWNED_RESEARCH.melee, 'fletching', 'bodkin-arrow', 'bracer', 'yeomen']);
    expect(unitRulesForEntity(state, capturedScout)).toEqual(frozenScout);
    expect(unitRulesForEntity(state, capturedKamayuk)).toEqual(frozenKamayuk);
    expect(capturedScout).toMatchObject({ kind: 'dat-unit-2550', hp });
    // Locked rules still drive real movement, not just the stat view.
    const start = { ...capturedScout.position };
    command(state, { kind: 'order', player: 2, entityIds: [capturedScout.id],
      target: { x: start.x, y: start.y + 10 } });
    for (let i = 0; i < 90; i++) stepGame(state); // 6s at the pinned speed 1
    // Waypoint/separation overhead consumes part of the run (the shared
    // fixture sees the same ~25%); 3 tiles still proves the locked speed.
    expect(Math.hypot(capturedScout.position.x - start.x, capturedScout.position.y - start.y))
      .toBeGreaterThan(3);
  });

  it('a captured Kamayuk swings from its 1-tile reach and a Slinger keeps its anti-infantry shot', () => {
    const state = ownedArena();
    // Attack-side research only: the Inca militia dummy must keep its base
    // armour (0 melee, 1 pierce) so the pinned damage reads the capture's
    // attacks, not the victim's own mail line.
    researchAll(state, 1, ['forging', 'iron-casting', 'blast-furnace',
      'fletching', 'bodkin-arrow', 'bracer', 'andean-sling']);
    const kamayuk = spawn(state, 'dat-unit-879', 1);
    convertWith(state, 2, kamayuk);
    // 1.05 tiles apart: inside the pinned 1-tile reach (radius 0.2 each),
    // far beyond contact. A capture that lost its range would close in.
    const victim = spawn(state, 'militia', 1, kamayuk.position.x + 1.05, kamayuk.position.y);
    victim.hp = victim.maxHp = 1000;
    victim.attackCooldown = 100000; // a stationary damage dummy
    const swingFrom = { ...kamayuk.position };
    command(state, { kind: 'order', player: 2, entityIds: [kamayuk.id],
      target: victim.position, targetId: victim.id });
    for (let i = 0; i < 600 && victim.hp === 1000; i++) stepGame(state);
    expect(victim.hp).toBeLessThan(1000);
    expect(Math.hypot(kamayuk.position.x - swingFrom.x, kamayuk.position.y - swingFrom.y))
      .toBeLessThan(0.05); // it never stepped: reach, not contact
    expect(1000 - victim.hp).toBe(11); // donor 7 + Forging/Iron/Blast 4

    const slinger = spawn(state, 'dat-unit-185', 1, 60.5, 60.5);
    convertWith(state, 2, slinger);
    const infantry = spawn(state, 'militia', 1, slinger.position.x + 5, slinger.position.y);
    infantry.hp = infantry.maxHp = 1000;
    infantry.attackCooldown = 100000;
    command(state, { kind: 'order', player: 2, entityIds: [slinger.id],
      target: infantry.position, targetId: infantry.id });
    for (let i = 0; i < 600 && infantry.hp === 1000; i++) stepGame(state);
    // 8 pierce after Fletching/Bodkin/Bracer/Andean Sling minus the militia's
    // 1 pierce armour, plus the 4 anti-infantry bonus the 516 line preserves.
    expect(1000 - infantry.hp).toBe(11);
  });

  it('the converted donor state survives a JSON round-trip while both sides keep researching', () => {
    const state = ownedArena();
    researchAll(state, 1, [...OWNED_RESEARCH.melee, 'fabric-shields']);
    const donorCastle = venue(state, 1, 'castle');
    // Pre-spawned so neither copy's researchAll spawns entities after the
    // round-trip: both copies must stay in lockstep, id for id.
    venue(state, 2, 'blacksmith');
    const kamayuk = spawn(state, 'dat-unit-879', 1);
    kamayuk.hp -= 7;
    const slinger = spawn(state, 'dat-unit-185', 1, 60.5, 55.5);
    convertWith(state, 2, kamayuk);
    convertWith(state, 2, slinger);
    const resumed = JSON.parse(JSON.stringify(state)) as GameState;
    expect(JSON.parse(JSON.stringify(resumed))).toEqual(JSON.parse(JSON.stringify(state)));

    // The donor's Andean Sling (516 names the Slinger itself) lands on both
    // copies in the same tick; the recipient's blacksmith and archery lines —
    // which name the captured Kamayuk and Slinger in the pinned Briton
    // profile — walk to completion on each copy in the same order.
    for (const match of [state, resumed] as const) {
      expect(applyCommand(match, { kind: 'research', player: 1, buildingId: donorCastle.id, tech: 'andean-sling' }).ok)
        .toBe(true);
    }
    const recipientTechs = ['forging', 'fletching', 'bodkin-arrow', 'padded-archer-armor', 'leather-archer-armor'];
    researchAll(state, 2, recipientTechs);
    researchAll(resumed, 2, recipientTechs);
    for (let i = 0; i < 1500; i++) { stepGame(state); stepGame(resumed); }
    expect(synchronizationHash(resumed)).toBe(synchronizationHash(state));
    for (const match of [state, resumed] as const) {
      const capturedKamayuk = match.entities.find(e => e.id === kamayuk.id)!;
      const capturedSlinger = match.entities.find(e => e.id === slinger.id)!;
      expect(capturedKamayuk).toMatchObject({ owner: 2, kind: 'dat-unit-879', hp: 63 });
      expect(capturedSlinger).toMatchObject({ owner: 2, kind: 'dat-unit-185' });
      const { name: kamayukName, ...pinnedKamayuk } = PINNED['dat-unit-879'];
      expect(donorView(unitRulesForEntity(match, capturedKamayuk))).toEqual(pinnedKamayuk);
      // This donor never researched the archery line: the Slinger snapshot
      // keeps its native 1-tile minimum range and 4 pierce, refusing the
      // donor's post-capture Andean Sling through the reload.
      expect(donorView(unitRulesForEntity(match, capturedSlinger))).toEqual({
        hp: 35, speed: 0.96, range: 5, minRange: 1,
        melee: 0, pierce: 4, antiInfantry: 4, meleeArmor: 1, pierceArmor: 1 });
    }
  });

  it('a recorded match replays the Briton capture of the Inca starting scout with identical checksums', async () => {
    // Protocol fixture only: the recording needs a monk the Dark Age Briton
    // start can actually field. The venue/reach/hit-point overrides touch the
    // converter, never the captured unit — its stats, the 5-9s conversion
    // clock and the starting Champi Scout all remain pinned owned data.
    const replayRules = structuredClone(owned!);
    Object.assign(replayRules.units.monk, { trainedAt: 'town-center', age: 0,
      trainSeconds: 0.1, lineOfSight: 120, hp: 10000,
      convert: { ...replayRules.units.monk.convert!, range: 120 } });
    const briton: Strategy = { decide({ observation: o }) {
      if (o.time === 0) {
        const tc = o.entities.find(e => e.owner === 2 && e.kind === 'town-center')!;
        return [{ kind: 'train', player: 2, buildingId: tc.id, unit: 'monk' }];
      }
      // Order once, then let the 5-9s owned window run: a repeated order
      // resets the conversion clock (the same guard the shared fixture uses).
      if (o.time >= 2) return [];
      const monk = o.entities.find(e => e.owner === 2 && e.kind === 'monk');
      const scout = o.entities.find(e => e.owner === 1 && e.kind === 'dat-unit-2550');
      if (monk && scout) return [{ kind: 'order', player: 2, entityIds: [monk.id],
        targetId: scout.id, target: { x: scout.x, y: scout.y } }];
      return [];
    } };
    const { record, result } = await runMatch(
      { version: 1, seed: 322, civilizations: sides, maxTimeSeconds: 30, decideIntervalSeconds: 1 },
      { 1: { decide: () => [] }, 2: briton }, replayRules);
    expect(result.rejectedCommands).toEqual([]);

    let captures = 0;
    let captured: Entity | undefined;
    expect(replayRecord(JSON.parse(JSON.stringify(record)), replayRules, replay => {
      const ownedCaptures = replay.entities.filter(e => e.convertedRules);
      captures = Math.max(captures, ownedCaptures.length);
      captured = ownedCaptures.find(e => e.kind === 'dat-unit-2550') ?? captured;
    }).ok).toBe(true);
    expect(captures).toBeGreaterThan(0);
    expect(captured).toMatchObject({ owner: 2, kind: 'dat-unit-2550', hp: 35, maxHp: 35 });
    // The replayed snapshot is the untouched owned donor state: base melee 3
    // (no donor research in this recording) plus the automatic +2 scout sight.
    expect(captured!.convertedRules!.attacks).toContainEqual({ class: 4, amount: 3 });
    expect(captured!.convertedRules!.lineOfSight).toBeGreaterThan(2);
    // Deterministic rebuild: the same seed deals the Inca side the same scout.
    const fresh = createGame(322, owned!, sides);
    const donorScout = fresh.entities.find(e => e.owner === 1 && e.kind === 'dat-unit-2550')!;
    expect(donorView(unitRulesForEntity(fresh, donorScout)))
      .toEqual(donorView(captured!.convertedRules!));
  });

  it('an Inca monk keeps the Briton range bonus, donor upgrades and promotions out of captured Longbowmen', () => {
    const state = ownedArena();
    researchAll(state, 2, [...OWNED_RESEARCH.archer, 'yeomen']);
    const longbowman = spawn(state, 'longbowman', 2);
    const native = spawn(state, 'longbowman', 2, 40.5, 50.5);
    convertWith(state, 1, longbowman);
    const frozen = structuredClone(unitRulesForEntity(state, longbowman));

    // The donor walks its own Elite promotion; the capture does not.
    researchAll(state, 2, ['elite-longbowman']);
    expect(native.kind).toBe('elite-longbowman');
    expect(longbowman.kind).toBe('longbowman');
    expect(unitRulesForEntity(state, longbowman)).toEqual(frozen);
    // 5 base +3 archery +2 civilisation (382/403) +1 Yeomen, attack 6+3.
    expect(donorView(unitRulesForEntity(state, longbowman))).toEqual({
      hp: 35, speed: 0.96, range: 11, minRange: undefined,
      melee: 0, pierce: 9, antiInfantry: 0, meleeArmor: 3, pierceArmor: 4 });

    const elite = spawn(state, 'elite-longbowman', 2, 60.5, 55.5);
    convertWith(state, 1, elite);
    expect(donorView(unitRulesForEntity(state, elite))).toEqual({
      hp: 40, speed: 0.96, range: 12, minRange: undefined,
      melee: 0, pierce: 10, antiInfantry: 0, meleeArmor: 3, pierceArmor: 5 });
    const reference = spawn(state, 'elite-longbowman', 2, 20.5, 20.5);
    expect(unitRulesForEntity(state, elite)).toEqual(unitRulesForEntity(state, reference));

    // The Inca recipient researches its own lines — and the pinned Inca
    // archery line names the longbowman too. The captures stay frozen.
    researchAll(state, 1, [...OWNED_RESEARCH.archer, ...OWNED_RESEARCH.unique]);
    expect(unitRulesForEntity(state, longbowman)).toEqual(frozen);
    const frozenElite = structuredClone(unitRulesForEntity(state, elite));
    expect(unitRulesForEntity(state, elite)).toEqual(frozenElite);

    // Captured, not adopted: the Inca catalogue refuses to train Longbowmen.
    const castle = state.entities.find(e => e.owner === 1 && e.kind === 'castle')
      ?? venue(state, 1, 'castle');
    expect(applyCommand(state, { kind: 'train', player: 1, buildingId: castle.id, unit: 'longbowman' })
      .ok).toBe(false);
  });
});
