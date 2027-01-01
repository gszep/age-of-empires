import { describe, expect, it } from 'vitest';
import { FALLBACK_RULES, rulesFromManifest, type ContentManifest } from './data';
import { applyCommand, createGame, stepGame, unitRulesFor, unitRulesForEntity } from './game';
import { updateVisibility } from './visibility';
import type { Command, Entity, GameState, PlayerId, UnitKind } from './types';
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
