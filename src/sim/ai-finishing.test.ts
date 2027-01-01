import { describe, expect, it } from 'vitest';
import { exampleAiCommands } from './ai';
import { RAM_GOLD, RAM_LIMIT, RAM_WOOD, SIEGE_WORKSHOP_WOOD, siegePlan } from './ai-siege';
import { FALLBACK_RULES, rulesFromManifest, type ContentManifest, type TechEffect } from './data';
import { applyCommand, createGame, stepGame } from './game';
import { observe } from './observe';
import type { BuildingKind, Entity, GameState, UnitKind } from './types';
import { updateVisibility } from './visibility';
import { playerFor } from './army-teams';

/**
 * #124's deterministic finishing-repertoire fixtures. The technologies are
 * the DAT's own rows -- ids, prices, ages, prerequisites and venues probed
 * from the owned depot on 2027-01-01 -- over fallback-shaped buildings, so
 * the strategy's real decision code is exercised end to end without owned
 * content. Effect payloads stand in for the imported ones where the real
 * consumer (gather rates, unit stat upgrades) already has its own imported
 * coverage; research durations are the fixture's, not the DAT's, because
 * nothing in this file measures how long a technology takes.
 */

// DAT building ids, the same pinning style as ai-inca's synthetic manifest.
const VENUES: [BuildingKind, number][] = [
  ['town-center', 109], ['barracks', 12], ['archery-range', 87], ['blacksmith', 103],
  ['lumber-camp', 562], ['mining-camp', 584], ['mill', 68],
];

function finishingManifest(): ContentManifest {
  const civilization = { ...structuredClone(FALLBACK_RULES.civilization), key: 'britons' };
  const entity = { hitPoints: 600, collision: [1, 1] as [number, number], lineOfSight: 6 };
  const buildings = Object.fromEntries(VENUES.map(([kind, id]) => {
    const r = FALLBACK_RULES.buildings[kind];
    return [kind, { ...entity, id, category: 'building', hitPoints: r.hp,
      collision: [r.radius, r.radius] as [number, number], cost: r.cost,
      lineOfSight: r.lineOfSight, popSupport: r.popSupport, accepts: r.accepts,
      // Damage resolves attack rows against the target's own armour rows, so
      // a fixture building without them would absorb a ram's 150 as minimum
      // damage. Carry the fallback's armour table with the rest of its shape;
      // the empty attack rows keep the fallback's own volley.
      combat: { attacks: [], reloadSeconds: 0, frameDelay: 0,
        armors: r.armors.map(a => ({ class: a.class, amount: a.amount })) },
      build: { builderId: 118, seconds: r.buildSeconds } }];
  }));
  const cost = (food = 0, wood = 0, gold = 0) => ({ food, wood, gold, stone: 0 });
  const tech = (techId: number, name: string, price: { food: number; wood: number; gold: number },
    researchedAt: number, requiresAge: number, extra: {
      requires?: string[]; effects?: TechEffect[]; upgrades?: { from: string; to: string }[];
      grantsAge?: number } = {}) => ({ techId, name, cost: price, researchSeconds: 2,
    researchedAt, requiresAge, ...extra });
  // The blacksmith lines carry real effect shapes, because the decisive-victory
  // fixture's clock depends on them landing on the units that fight.
  const archerAttack = (amount: number): TechEffect[] => [
    { unit: 'archer', attribute: 'attack', operation: 'add', amount, armorClass: 3 },
    { unit: 'crossbowman', attribute: 'attack', operation: 'add', amount, armorClass: 3 },
  ];
  const infantryAttack = (amount: number): TechEffect[] => [
    { unit: 'militia', attribute: 'attack', operation: 'add', amount, armorClass: 4 },
    { unit: 'man-at-arms', attribute: 'attack', operation: 'add', amount, armorClass: 4 },
  ];
  const archerArmor = (amount: number): TechEffect[] => [
    { unit: 'archer', attribute: 'armor', operation: 'add', amount, armorClass: 3 },
    { unit: 'crossbowman', attribute: 'armor', operation: 'add', amount, armorClass: 3 },
  ];
  const infantryArmor = (amount: number): TechEffect[] => [
    { unit: 'militia', attribute: 'armor', operation: 'add', amount, armorClass: 4 },
    { unit: 'man-at-arms', attribute: 'armor', operation: 'add', amount, armorClass: 4 },
  ];
  return {
    civilization,
    entities: buildings,
    technologies: {
      ...Object.fromEntries(['feudal-age', 'castle-age'].map(key => [key,
        { ...FALLBACK_RULES.technologies[key], researchedAt: 109 }])),
      'imperial-age': tech(103, 'Imperial Age', cost(1000, 0, 800), 109, 2, { grantsAge: 3 }),
      loom: tech(22, 'Loom', cost(0, 0, 50), 109, 0),
      'man-at-arms': tech(222, 'Man-at-Arms', cost(100, 0, 40), 12, 1,
        { upgrades: [{ from: 'militia', to: 'man-at-arms' }] }),
      fletching: tech(199, 'Fletching', cost(100, 0, 50), 103, 1, { effects: archerAttack(1) }),
      forging: tech(67, 'Forging', cost(150, 0, 0), 103, 1, { effects: infantryAttack(1) }),
      'padded-archer-armor': tech(211, 'Padded Archer Armor', cost(100, 0, 0), 103, 1,
        { effects: archerArmor(1) }),
      'scale-mail-armor': tech(74, 'Scale Mail Armor', cost(100, 0, 0), 103, 1,
        { effects: infantryArmor(1) }),
      crossbowman: tech(100, 'Crossbowman', cost(175, 0, 100), 87, 2,
        { upgrades: [{ from: 'archer', to: 'crossbowman' }] }),
      'bodkin-arrow': tech(200, 'Bodkin Arrow', cost(200, 0, 100), 103, 2,
        { requires: ['fletching'], effects: archerAttack(1) }),
      'iron-casting': tech(68, 'Iron Casting', cost(220, 0, 120), 103, 2,
        { requires: ['forging'], effects: infantryAttack(1) }),
      'leather-archer-armor': tech(212, 'Leather Archer Armor', cost(150, 0, 150), 103, 2,
        { requires: ['padded-archer-armor'], effects: archerArmor(1) }),
      'chain-mail-armor': tech(76, 'Chain Mail Armor', cost(200, 0, 100), 103, 2,
        { requires: ['scale-mail-armor'], effects: infantryArmor(1) }),
      'double-bit-axe': tech(202, 'Double-Bit Axe', cost(100, 50, 0), 562, 1),
      'gold-mining': tech(55, 'Gold Mining', cost(100, 75, 0), 584, 1),
      'horse-collar': tech(14, 'Horse Collar', cost(75, 75, 0), 68, 1),
      'heavy-plow': tech(13, 'Heavy Plow', cost(125, 125, 0), 68, 2, { requires: ['horse-collar'] }),
      bracer: tech(201, 'Bracer', cost(300, 0, 200), 103, 3,
        { requires: ['bodkin-arrow'], effects: archerAttack(1) }),
      'blast-furnace': tech(75, 'Blast Furnace', cost(275, 0, 225), 103, 3,
        { requires: ['iron-casting'], effects: infantryAttack(1) }),
      'ring-archer-armor': tech(219, 'Ring Archer Armor', cost(250, 0, 250), 103, 3,
        { requires: ['leather-archer-armor'], effects: archerArmor(1) }),
      'plate-mail-armor': tech(77, 'Plate Mail Armor', cost(300, 0, 150), 103, 3,
        { requires: ['chain-mail-armor'], effects: infantryArmor(1) }),
      'long-swordsman': tech(207, 'Long Swordsman', cost(150, 0, 65), 12, 2,
        { requires: ['man-at-arms'], upgrades: [{ from: 'man-at-arms', to: 'long-swordsman' }] }),
      'two-handed-swordsman': tech(217, 'Two-Handed Swordsman', cost(200, 0, 100), 12, 3,
        { requires: ['long-swordsman'],
          upgrades: [{ from: 'long-swordsman', to: 'two-handed-swordsman' }] }),
      champion: tech(264, 'Champion', cost(650, 0, 350), 12, 3,
        { requires: ['two-handed-swordsman'],
          upgrades: [{ from: 'two-handed-swordsman', to: 'champion' }] }),
      arbalester: tech(237, 'Arbalester', cost(450, 0, 350), 87, 3,
        { requires: ['crossbowman'], upgrades: [{ from: 'crossbowman', to: 'arbalester' }] }),
    },
  };
}

const FINISHING_TECHS = ['bodkin-arrow', 'iron-casting', 'leather-archer-armor', 'chain-mail-armor',
  'double-bit-axe', 'gold-mining', 'horse-collar', 'heavy-plow', 'bracer', 'blast-furnace',
  'ring-archer-armor', 'plate-mail-armor', 'long-swordsman', 'two-handed-swordsman', 'champion',
  'arbalester'];
/** The strategy's own per-venue wish order: each venue buys its line in the
 * order the DAT sequences it, so a prerequisite is never bought late. */
const VENUE_LINES: Record<string, string[]> = {
  'town-center': ['loom'],
  barracks: ['man-at-arms', 'long-swordsman', 'two-handed-swordsman', 'champion'],
  'archery-range': ['crossbowman', 'arbalester'],
  blacksmith: ['fletching', 'forging', 'padded-archer-armor', 'scale-mail-armor', 'bodkin-arrow',
    'iron-casting', 'leather-archer-armor', 'chain-mail-armor', 'bracer', 'blast-furnace',
    'ring-archer-armor', 'plate-mail-armor'],
  'lumber-camp': ['double-bit-axe'],
  'mining-camp': ['gold-mining'],
  mill: ['horse-collar', 'heavy-plow'],
};
const assertVenueOrder = (issued: string[]) => {
  for (const [venue, line] of Object.entries(VENUE_LINES)) {
    const seen = issued.filter(tech => line.includes(tech));
    expect(seen, `${venue} bought out of order: ${seen}`).toEqual(line.filter(t => seen.includes(t)));
  }
};

function rulesShapeOf(state: GameState, kind: BuildingKind | UnitKind) {
  return kind in state.rules.buildings
    ? state.rules.buildings[kind as BuildingKind]
    : state.rules.units[kind as UnitKind];
}

/** An empty board with the venue buildings a late game already has. */
function fixture(age = 3, seed = 124) {
  const state = createGame(seed, rulesFromManifest(finishingManifest()));
  state.entities = state.entities.filter(e => e.kind === 'town-center' || e.kind === 'villager');
  state.terrain.fill(0); state.elevation.fill(0);
  const home = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
  const away = state.entities.find(e => e.owner === 2 && e.kind === 'town-center')!;
  away.position = { x: home.position.x + 60, y: home.position.y + 40 };
  for (const p of [1, 2] as const) playerFor(state, p).age = age;
  playerFor(state, 1).researched.push('feudal-age', 'castle-age', 'imperial-age');
  const put = (kind: BuildingKind | UnitKind, x: number, y: number, owner: 1 | 2 = 1): Entity => {
    const r = rulesShapeOf(state, kind);
    const e: Entity = { id: state.nextId++, kind, owner, position: { x, y },
      hp: r.hp, maxHp: r.hp, radius: r.radius, activity: 'idle', order: { kind: 'idle' } };
    state.entities.push(e); return e;
  };
  for (const [kind, dx] of [['blacksmith', 8], ['archery-range', -8], ['lumber-camp', 12],
    ['mining-camp', -12], ['mill', 16]] as const) put(kind, home.position.x + dx, home.position.y + 8);
  put('barracks', home.position.x, home.position.y - 8);
  return { state, put, home };
}

/** One strategy decision per second from the public observation of `player`. */
function decide(state: GameState, player: 1 | 2 = 1, options: { finishing?: boolean } = {}) {
  return exampleAiCommands(JSON.parse(JSON.stringify(observe(state, player))), options);
}

/** A friendly outpost within sight of the enemy town: the legitimate scouting
 * that makes the enemy buildings known, as the real strategy's scout would. */
function scoutEnemyTown(state: GameState): Entity {
  const enemy = state.entities.find(e => e.owner === 2 && e.kind === 'town-center')!;
  const r = state.rules.buildings.outpost;
  const outpost: Entity = { id: state.nextId++, kind: 'outpost', owner: 1,
    position: { x: enemy.position.x + 2, y: enemy.position.y + 2 }, hp: r.hp, maxHp: r.hp,
    radius: r.radius, activity: 'idle', order: { kind: 'idle' } };
  state.entities.push(outpost);
  updateVisibility(state);
  expect(observe(state, 1).entities.some(e => e.id === enemy.id),
    'the outpost must actually see the enemy town').toBe(true);
  return outpost;
}

describe('example AI finishing repertoire (#124)', () => {
  it('researches the whole expanded list through public commands, each venue in order', () => {
    const { state, put, home } = fixture();
    // A militia the upgrade line can carry to Champion through the run.
    put('militia', home.position.x + 2, home.position.y - 10);
    Object.assign(playerFor(state, 1), { food: 9000, wood: 9000, gold: 9000, populationCap: 80 });
    updateVisibility(state);
    const issued: string[] = [];
    const rejected: { command: unknown; reason: string }[] = [];
    for (let tick = 0; tick < 4000 && !FINISHING_TECHS.every(tech =>
      playerFor(state, 1).researched.includes(tech)); tick++) {
      if (state.tick % 10 === 0) for (const command of decide(state)) {
        const result = applyCommand(state, command);
        if (!result.ok) rejected.push({ command, reason: result.reason ?? '' });
        if (command.kind === 'research') issued.push(command.tech);
      }
      stepGame(state);
    }
    // Every new line landed, through the public command path, at its own venue.
    expect(playerFor(state, 1).researched, JSON.stringify({ issued, rejected }))
      .toEqual(expect.arrayContaining(FINISHING_TECHS));
    expect(rejected).toEqual([]);
    // Each venue bought its line in the strategy's order, so a prerequisite
    // never landed behind the technology that needs it.
    assertVenueOrder(issued);
    // The upgrade line named units that really exist, and the engine carried
    // them up it: the staged militia is a champion by the end.
    expect(state.entities.some(e => e.owner === 1 && e.kind === 'champion'),
      JSON.stringify({ issued, researched: playerFor(state, 1).researched })).toBe(true);
    // The list is spent: no research is proposed any more.
    expect(decide(state).every(c => c.kind !== 'research')).toBe(true);
  });

  it('keeps the pre-finishing control to Q2\u2019s repertoire', () => {
    const { state } = fixture();
    Object.assign(playerFor(state, 1), { food: 9000, wood: 9000, gold: 9000, populationCap: 80 });
    updateVisibility(state);
    const issued: string[] = [];
    for (let tick = 0; tick < 1500; tick++) {
      if (state.tick % 10 === 0) for (const command of decide(state, 1, { finishing: false })) {
        expect(applyCommand(state, command).ok).toBe(true);
        if (command.kind === 'research') issued.push(command.tech);
      }
      stepGame(state);
    }
    expect(new Set(issued)).toEqual(new Set(['loom', 'man-at-arms', 'fletching', 'forging',
      'padded-archer-armor', 'scale-mail-armor', 'crossbowman']));
    expect(issued.filter(tech => FINISHING_TECHS.includes(tech))).toEqual([]);
    expect(playerFor(state, 1).researched).not.toContain('bodkin-arrow');
    assertVenueOrder(issued);
  });

  it('spends no food on technologies while the age fund is short (banking)', () => {
    const { state, home } = fixture(1);
    // Ten soldiers hold the ground, the Castle Age fund is short, and every
    // technology on the list costs food -- so none may be bought.
    for (let i = 0; i < 10; i++) {
      const militia = state.rules.units.militia;
      state.entities.push({ id: state.nextId++, kind: 'militia', owner: 1,
        position: { x: home.position.x + 2 + i, y: home.position.y + 2 }, hp: militia.hp,
        maxHp: militia.hp, radius: militia.radius, activity: 'idle', order: { kind: 'idle' } });
    }
    Object.assign(playerFor(state, 1), { food: 300, wood: 900, gold: 900,
      researched: ['loom', 'feudal-age'] });
    updateVisibility(state);
    expect(decide(state).filter(c => c.kind === 'research')).toEqual([]);
    // Past the fund the same position buys again: the gate is the age's price,
    // not a permanent lock. Gold short of the age's own 200 keeps the age
    // itself out of the command list, isolating the technology decision.
    playerFor(state, 1).food = 900;
    playerFor(state, 1).gold = 100;
    const spending = decide(state).filter(c => c.kind === 'research');
    expect(spending[0]).toMatchObject({ kind: 'research', tech: 'man-at-arms' });
    expect(applyCommand(state, spending[0]).ok).toBe(true);
  });

  it('keeps the unbuilt military buildings\u2019 wood ahead of wood-costing economy lines', () => {
    const { state, home } = fixture(1);
    state.entities = state.entities.filter(e => e.owner === 2 || e.kind === 'town-center'
      || e.kind === 'villager' || e.kind === 'blacksmith' || e.kind === 'lumber-camp');
    state.entities.find(e => e.owner === 1 && e.kind === 'blacksmith')!.position
      = { x: home.position.x + 8, y: home.position.y + 8 };
    state.entities.find(e => e.owner === 1 && e.kind === 'lumber-camp')!.position
      = { x: home.position.x - 8, y: home.position.y + 8 };
    // A barracks stands, so the unbuilt archery range holds its own 175 wood.
    const barracks = state.rules.buildings.barracks;
    state.entities.push({ id: state.nextId++, kind: 'barracks', owner: 1,
      position: { x: home.position.x, y: home.position.y - 8 }, hp: barracks.hp,
      maxHp: barracks.hp, radius: barracks.radius, activity: 'idle', order: { kind: 'idle' } });
    Object.assign(playerFor(state, 1), { food: 900, wood: 200, gold: 0, populationCap: 50,
      researched: ['loom', 'feudal-age', 'man-at-arms', 'fletching', 'forging',
        'padded-archer-armor', 'scale-mail-armor'] });
    updateVisibility(state);
    const short = decide(state);
    expect(short.some(c => c.kind === 'build' && c.building === 'archery-range')).toBe(true);
    expect(short.some(c => c.kind === 'research' && c.tech === 'double-bit-axe')).toBe(false);
    playerFor(state, 1).wood = 230; // 175 for the range still leaves the axe's 50
    expect(decide(state).some(c => c.kind === 'research' && c.tech === 'double-bit-axe'))
      .toBe(true);
  });
});

describe('example AI Castle-Age ram follow-through (#124)', () => {
  /** The winning-game posture: Castle Age, a castle, a scouted enemy town. */
  function winningCastle(): { state: GameState; home: Entity; enemy: Entity } {
    const { state, home } = fixture(2, 131);
    state.entities = state.entities.filter(e => e.owner === 2 || e.kind === 'town-center'
      || e.kind === 'villager' || e.kind === 'blacksmith');
    state.entities.find(e => e.owner === 1 && e.kind === 'blacksmith')!.position
      = { x: home.position.x + 8, y: home.position.y + 8 };
    const castle = state.rules.buildings.castle;
    state.entities.push({ id: state.nextId++, kind: 'castle', owner: 1,
      position: { x: home.position.x - 8, y: home.position.y - 8 }, hp: castle.hp,
      maxHp: castle.hp, radius: castle.radius, activity: 'idle', order: { kind: 'idle' } });
    for (let i = 0; i < 12; i++) {
      const archer = state.rules.units.archer;
      state.entities.push({ id: state.nextId++, kind: 'archer', owner: 1,
        position: { x: home.position.x + 4 + i, y: home.position.y + 4 }, hp: archer.hp,
        maxHp: archer.hp, radius: archer.radius, activity: 'idle', order: { kind: 'idle' } });
    }
    Object.assign(playerFor(state, 1), { food: 600, wood: 0, gold: 0, stone: 0,
      researched: ['loom', 'feudal-age', 'castle-age', 'imperial-age'] });
    stepGame(state);
    playerFor(state, 1).populationCap = playerFor(state, 1).population + 8;
    const enemy = state.entities.find(e => e.owner === 2 && e.kind === 'town-center')!;
    scoutEnemyTown(state);
    return { state, home, enemy };
  }
  const workshopOf = (state: GameState) =>
    state.entities.find(e => e.owner === 1 && e.kind === 'siege-workshop');

  it('builds the workshop only after the castle stands, and only with the wood above every reserve', () => {
    const { state } = winningCastle();
    const plan = siegePlan(JSON.parse(JSON.stringify(observe(state, 1))), 12);
    expect(plan.needsWorkshop).toBe(true);
    expect(plan.ramProducer).toBeUndefined();
    // Below the workshop's own price: nothing is proposed.
    playerFor(state, 1).wood = SIEGE_WORKSHOP_WOOD - 1;
    expect(decide(state).some(c => c.kind === 'build' && c.building === 'siege-workshop'))
      .toBe(false);
    playerFor(state, 1).wood = SIEGE_WORKSHOP_WOOD;
    const build = decide(state).find(c => c.kind === 'build' && c.building === 'siege-workshop');
    expect(build).toBeDefined();
    expect(applyCommand(state, build!).ok).toBe(true);
    expect(workshopOf(state)?.buildProgress).toBeDefined();
    // A pending workshop is one workshop: no second is proposed.
    expect(decide(state).some(c => c.kind === 'build' && c.building === 'siege-workshop'))
      .toBe(false);
  });

  it('holds the ram budget back from discretionary archers, then trains capped rams at the workshop', () => {
    const { state, home } = winningCastle();
    const range = state.rules.buildings['archery-range'];
    state.entities.push({ id: state.nextId++, kind: 'archery-range', owner: 1,
      position: { x: home.position.x + 16, y: home.position.y }, hp: range.hp,
      maxHp: range.hp, radius: range.radius, activity: 'idle', order: { kind: 'idle' } });
    const workshopRules = state.rules.buildings['siege-workshop'];
    const workshop: Entity = { id: state.nextId++, kind: 'siege-workshop', owner: 1,
      position: { x: home.position.x - 16, y: home.position.y }, hp: workshopRules.hp,
      maxHp: workshopRules.hp, radius: workshopRules.radius, activity: 'idle',
      order: { kind: 'idle' } };
    state.entities.push(workshop);
    updateVisibility(state);
    // The ram's own 160 wood, held where a discretionary archer cannot spend it.
    Object.assign(playerFor(state, 1), { wood: RAM_WOOD, gold: 1000 });
    const commands = decide(state);
    expect(commands).toContainEqual({ kind: 'train', player: 1, buildingId: workshop.id,
      unit: 'battering-ram' });
    expect(commands.some(c => c.kind === 'train' && c.unit === 'archer')).toBe(false);
    // The cap counts rams standing and queued together.
    for (let i = 0; i < RAM_LIMIT; i++) {
      const ram = state.rules.units['battering-ram'];
      state.entities.push({ id: state.nextId++, kind: 'battering-ram', owner: 1,
        position: { x: home.position.x - 20 - i, y: home.position.y }, hp: ram.hp,
        maxHp: ram.hp, radius: ram.radius, activity: 'idle', order: { kind: 'idle' } });
    }
    updateVisibility(state);
    expect(decide(state).some(c => c.kind === 'train' && c.unit === 'battering-ram')).toBe(false);
    const standing = state.entities.filter(e => e.owner === 1 && e.kind === 'battering-ram');
    state.entities = state.entities.filter(e => e.id !== standing[0].id);
    workshopOf(state)!.training = { kind: 'battering-ram', remainingTicks: 100 };
    updateVisibility(state);
    expect(decide(state).some(c => c.kind === 'train' && c.unit === 'battering-ram')).toBe(false);
    expect(RAM_WOOD).toBe(160); // DAT unit35
    expect(RAM_GOLD).toBe(75);
  });

  it('sends idle rams at known buildings and only coordinates to fog memory', () => {
    const { state, enemy, home } = winningCastle();
    const ram = state.rules.units['battering-ram'];
    const engine: Entity = { id: state.nextId++, kind: 'battering-ram', owner: 1,
      position: { x: enemy.position.x + 4, y: enemy.position.y }, hp: ram.hp, maxHp: ram.hp,
      radius: ram.radius, activity: 'idle', order: { kind: 'idle' } };
    state.entities.push(engine);
    updateVisibility(state);
    const visible = decide(state).find(c => c.kind === 'order' && c.entityIds.includes(engine.id));
    expect(visible).toMatchObject({ targetId: enemy.id });
    // The scout falls and the ram comes home: the memory is a destination,
    // never an attack by id.
    state.entities = state.entities.filter(e => e.kind !== 'outpost');
    engine.position = { x: home.position.x + 2, y: home.position.y + 2 };
    updateVisibility(state);
    const observation = JSON.parse(JSON.stringify(observe(state, 1)));
    expect(observation.entities.some((e: Entity) => e.id === enemy.id)).toBe(false);
    const remembered = observation.memory.find((e: Entity) => e.id === enemy.id);
    expect(remembered).toBeDefined();
    const fogged = exampleAiCommands(observation).find(c => c.kind === 'order'
      && c.entityIds.includes(engine.id));
    expect(fogged).toEqual({ kind: 'order', player: 1, entityIds: [engine.id],
      target: { x: remembered!.x, y: remembered!.y } });
    // An attacking ram is left alone: reissuing cannot help it.
    engine.order = { kind: 'attack', targetId: enemy.id };
    updateVisibility(state);
    expect(decide(state).some(c => c.kind === 'order' && c.entityIds.includes(engine.id)))
      .toBe(false);
  });

  it('recovers an unstaffed paid siege workshop foundation', () => {
    const { state, home } = winningCastle();
    const workshopRules = state.rules.buildings['siege-workshop'];
    const workshop: Entity = { id: state.nextId++, kind: 'siege-workshop', owner: 1,
      position: { x: home.position.x - 16, y: home.position.y }, hp: workshopRules.hp,
      maxHp: workshopRules.hp, radius: workshopRules.radius, activity: 'idle',
      order: { kind: 'idle' }, buildProgress: 0.5 };
    state.entities.push(workshop);
    updateVisibility(state);
    expect(decide(state).some(c => c.kind === 'order' && c.targetId === workshop.id)).toBe(true);
  });

  it('runs no ram plan in the Imperial Age, where the trebuchet plan owns the finish', () => {
    const { state, home } = fixture(3);
    const castle = state.rules.buildings.castle;
    state.entities.push({ id: state.nextId++, kind: 'castle', owner: 1,
      position: { x: home.position.x - 8, y: home.position.y - 8 }, hp: castle.hp,
      maxHp: castle.hp, radius: castle.radius, activity: 'idle', order: { kind: 'idle' } });
    for (let i = 0; i < 12; i++) {
      const archer = state.rules.units.archer;
      state.entities.push({ id: state.nextId++, kind: 'archer', owner: 1,
        position: { x: home.position.x + 4 + i, y: home.position.y + 4 }, hp: archer.hp,
        maxHp: archer.hp, radius: archer.radius, activity: 'idle', order: { kind: 'idle' } });
    }
    Object.assign(playerFor(state, 1), { food: 600, wood: 400, gold: 400 });
    scoutEnemyTown(state);
    const plan = siegePlan(JSON.parse(JSON.stringify(observe(state, 1))), 12);
    expect(plan.needsWorkshop).toBe(false);
    expect(plan.ramProducer).toBeUndefined();
    expect(plan.reserve, 'the Imperial plan holds the trebuchet budget, not the ram\u2019s')
      .toBe(200);
    expect(decide(state).some(c => c.kind === 'build' && c.building === 'siege-workshop'))
      .toBe(false);
  });
});

describe('example AI decisive victory (#124)', () => {
  /**
   * A staged winning Castle game: an army, a castle, and a scouted passive
   * enemy whose town has a main center far off and a weakened expansion on
   * the road to it. The crowd of archers and razing villagers grinds the
   * armoured main center at the same clamped pace with or without the new
   * repertoire -- the measured "slow siege" the issue is about -- while the
   * ram closes the outlying one in minutes. Without rams the same conquest
   * has to wait for the whole army to walk back and grind it shot by shot.
   */
  function stagedMatch() {
    const { state, home } = fixture(2, 7);
    const castle = state.rules.buildings.castle;
    state.entities.push({ id: state.nextId++, kind: 'castle', owner: 1,
      position: { x: home.position.x - 8, y: home.position.y - 8 }, hp: castle.hp,
      maxHp: castle.hp, radius: castle.radius, activity: 'idle', order: { kind: 'idle' } });
    for (let i = 0; i < 12; i++) {
      const archer = state.rules.units.archer;
      state.entities.push({ id: state.nextId++, kind: 'archer', owner: 1,
        position: { x: home.position.x + 4 + i, y: home.position.y + 4 }, hp: archer.hp,
        maxHp: archer.hp, radius: archer.radius, activity: 'idle', order: { kind: 'idle' } });
    }
    // A half-fallen enemy expansion a hard right turn from the road to the
    // main town: 1200 of its 2400 hit points remain, and conquest still needs
    // it down. Off the army's corridor, so the ram's approach is its own.
    const expansionRules = state.rules.buildings['town-center'];
    const expansion: Entity = { id: state.nextId++, kind: 'town-center', owner: 2,
      position: { x: home.position.x, y: home.position.y - 30 }, hp: 1200,
      maxHp: expansionRules.hp, radius: expansionRules.radius, activity: 'idle',
      order: { kind: 'idle' } };
    state.entities.push(expansion);
    // The scenario stays in the Castle Age: its Imperial half is #131's, and
    // ageing on would hand the finish to the trebuchet plan instead. The
    // stockpile is a winning game's, so the repertoire's own prices are a
    // round-off rather than the fixture's story.
    Object.assign(playerFor(state, 1), { food: 3000, wood: 3000, gold: 1500, stone: 0,
      researched: ['imperial-age'] });
    stepGame(state);
    playerFor(state, 1).populationCap = playerFor(state, 1).population + 8;
    const main = state.entities.find(e => e.owner === 2 && e.kind === 'town-center')!;
    // The main town is half-fallen too: the scenario starts late in a winning
    // siege, so the fixture's clock measures the finish, not the grind.
    main.hp = 1200;
    // Legitimate scouting of both objectives, as the strategy's scout rider
    // would have found them.
    for (const objective of [main, expansion]) {
      const r = state.rules.buildings.outpost;
      state.entities.push({ id: state.nextId++, kind: 'outpost', owner: 1,
        position: { x: objective.position.x + 2, y: objective.position.y + 2 }, hp: r.hp,
        maxHp: r.hp, radius: r.radius, activity: 'idle', order: { kind: 'idle' } });
    }
    updateVisibility(state);
    expect(observe(state, 1).entities.some(e => e.id === main.id)).toBe(true);
    expect(observe(state, 1).entities.some(e => e.id === expansion.id)).toBe(true);
    return { state, main, expansion };
  }

  it('closes the winning game sooner with the finishing repertoire than without it', async () => {
    const play = async (finishing: boolean) => {
      const { state } = stagedMatch();
      let victoryTick: number | undefined;
      for (let tick = 0; tick < 21000 && victoryTick === undefined; tick++) {
        if (state.tick % 10 === 0) {
          for (const command of exampleAiCommands(JSON.parse(JSON.stringify(observe(state, 1))),
            finishing ? {} : { finishing: false })) {
            expect(applyCommand(state, command).ok).toBe(true);
          }
        }
        stepGame(state);
        // A macrotask now and then keeps the vitest worker's RPC alive through
        // minutes of pure simulation on the full-size board.
        if (tick % 2048 === 0) await new Promise(resolve => setImmediate(resolve));
        if (state.winner) victoryTick = state.tick;
      }
      return { state, victoryTick };
    };
    const control = await play(false);
    const finishing = await play(true);
    expect(control.state.winner, 'the pre-finishing control must still close the game').toBe(1);
    expect(control.victoryTick, 'the control must finish inside the fixture clock').toBeDefined();
    expect(finishing.state.winner).toBe(1);
    expect(finishing.victoryTick).toBeDefined();
    expect(finishing.victoryTick!, JSON.stringify({
      control: control.victoryTick, finishing: finishing.victoryTick }))
      .toBeLessThan(control.victoryTick!);
    // The faster clock is the repertoire's doing, not a windfall: the ram plan
    // built a workshop, bought the blacksmith line, and closed the outlying
    // town center long before the control's army could walk back to it.
    expect(playerFor(finishing.state, 1).researched).toContain('bodkin-arrow');
    expect(finishing.state.entities.some(e => e.owner === 1 && e.kind === 'siege-workshop'
      && e.buildProgress === undefined)).toBe(true);
    expect(control.state.entities.some(e => e.owner === 1 && e.kind === 'siege-workshop'))
      .toBe(false);
    expect(finishing.state.entities.some(e => e.kind === 'battering-ram')).toBe(true);
  }, 120_000);
});
