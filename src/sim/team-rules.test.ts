import { expect, it } from 'vitest';
import { validateCommandForState } from '../protocol/validate';
import { synchronizationHash } from '../shared/checksum';
import { exampleAiCommands } from './ai';
import { siegePlan } from './ai-siege';
import { ARMY_DISABLED_SETTINGS, createArmyGame } from './army-scenario';
import { assertSeatInvariant, playerFor } from './army-teams';
import { checksumState } from './checksum';
import { FALLBACK_RULES } from './data';
import { addStartingEntity, applyCommand, planContextCommand, stepGame } from './game';
import { GATE_OPEN_RANGE, updateGates } from './gates';
import { canConvert } from './monastery';
import { entityGrid, isBlocked } from './nav';
import { describeObservation, observe } from './observe';
import { matchOver } from './regicide';
import { inheritConvertedUnit } from './rules';
import { calculateScore, teamScores } from './score';
import { researchCostFor } from './technologies';
import type { Command, Entity, GameState, PlayerId, UnitKind } from './types';
import { updateVisibility } from './visibility';

const roster = ([1, 2, 3, 4, 5] as const).map(id =>
  ({ id, team: id <= 2 ? 1 : 2, civ: FALLBACK_RULES.civilization.key }));
const game = () => createArmyGame(374, FALLBACK_RULES, roster);
const spawn = (s: GameState, owner: PlayerId, kind: UnitKind, x: number, y = 60) =>
  addStartingEntity(s, kind, owner, { x, y }, s.rules.units[kind]);
const order = (unit: Entity, target: Entity): Command => ({
  kind: 'order', player: unit.owner as PlayerId, entityIds: [unit.id], target: { ...target.position }, targetId: target.id,
});
function advance(state: GameState, ticks: number) {
  for (let i = 0; i < ticks; i++) stepGame(state);
}

it('refuses a public allied attack before mutating an order or queue; idle troops choose a farther enemy', () => {
  const s = game();
  const soldier = spawn(s, 1, 'militia', 60);
  const friend = spawn(s, 2, 'villager', 61);
  const enemy = spawn(s, 5, 'villager', 62);
  advance(s, 10);
  expect(soldier.order).toMatchObject({ kind: 'attack', targetId: enemy.id });
  for (const queue of [true, false]) {
    const command = planContextCommand(s, 1, [soldier], friend.position, friend, queue)!;
    expect(validateCommandForState(s, command)).toBe(true);
    const before = checksumState(s);
    expect(applyCommand(s, command)).toEqual({ ok: false, reason: 'cannot attack an ally' });
    expect(checksumState(s)).toBe(before);
  }
  advance(s, 90);
  expect(friend.hp).toBe(friend.maxHp);
  expect(enemy.hp).toBeLessThan(enemy.maxHp);
  inheritConvertedUnit(s, enemy, 2); // conversion while engaged
  const hp = enemy.hp;
  advance(s, 60);
  expect(enemy.hp).toBe(hp);
  expect(soldier.order.kind).toBe('idle');
});

it('revalidates a tower target after conversion and ignores nearer allies', () => {
  const s = game();
  const tower = addStartingEntity(s, 'watch-tower', 3, { x: 60, y: 60 }, s.rules.buildings['watch-tower']);
  const ally = spawn(s, 5, 'villager', 62);
  const foe = spawn(s, 2, 'villager', 64);
  const other = spawn(s, 1, 'villager', 65);
  expect(applyCommand(s, order(tower, ally))).toEqual({ ok: false, reason: 'cannot attack an ally' });
  expect(applyCommand(s, order(tower, foe)).ok).toBe(true);
  inheritConvertedUnit(s, foe, 4);
  advance(s, 50);
  expect(tower.order.kind).toBe('idle');
  expect(ally.hp).toBe(ally.maxHp);
  expect(foe.hp).toBe(foe.maxHp);
  expect(other.hp).toBeLessThan(other.maxHp);
});

it.each(['intended', 'landing', 'piercing', 'intercept'])('protects allies from %s projectile damage', mode => {
  const s = game();
  const shooter = spawn(s, 1, 'archer', 60);
  const ally = spawn(s, 2, 'villager', 61);
  const enemy = spawn(s, 5, 'villager', 62);
  const attacks = [{ class: 3, amount: 9 }];
  const swept = mode === 'piercing' || mode === 'intercept';
  s.projectiles.push({ id: s.nextId++, owner: 1, shooterId: shooter.id, targetId: mode === 'landing' ? -1 : ally.id,
    position: { ...shooter.position }, origin: { ...shooter.position }, aim: { ...(swept ? enemy : ally).position },
    speed: 100, launchHeight: 0, attacks,
    ...(mode === 'piercing' ? { piercing: { attacks, radius: .1, hitIds: [] } } : {}),
    ...(mode === 'intercept' ? { interceptRadius: .1 } : {}),
  });
  stepGame(s);
  expect(s.projectiles).toHaveLength(0);
  expect(ally.hp).toBe(ally.maxHp);
  expect(enemy.hp).toBe(enemy.maxHp - (swept ? 9 : 0));
});

it('holds automatic catapult fire near an ally; ordered splash hurts both friends but scores only the enemy', () => {
  const s = game();
  const engine = spawn(s, 3, 'mangonel', 60);
  const target = spawn(s, 1, 'villager', 65);
  const ally = spawn(s, 4, 'villager', 65, 60.8);
  advance(s, 20);
  expect(engine.order.kind).toBe('idle');
  const own = spawn(s, 3, 'villager', 65, 59.2);
  expect(applyCommand(s, order(engine, target)).ok).toBe(true);
  advance(s, 75);
  for (const victim of [own, ally, target]) expect(victim.dead).toBe(true);
  expect(playerFor(s, 3).scoreKilledValue).toBe(10);
});

it('heals and repairs across seats, converts only enemies, and applies an aura to the team', () => {
  const s = game();
  const monk = spawn(s, 3, 'monk', 60);
  const patient = spawn(s, 4, 'villager', 60.45);
  const enemy = spawn(s, 2, 'villager', 62);
  patient.hp = enemy.hp = 5;
  expect(canConvert(s, monk, patient)).toBe(false);
  expect(canConvert(s, monk, enemy)).toBe(true);
  inheritConvertedUnit(s, patient, 3);
  expect(patient.owner).toBe(4);
  expect(applyCommand(s, order(monk, patient)).ok).toBe(true);
  expect(monk.order.kind).toBe('heal');
  const worker = spawn(s, 5, 'villager', 70);
  const house = addStartingEntity(s, 'house', 4, { x: 71.3, y: 60 }, s.rules.buildings.house);
  house.hp = 30;
  expect(applyCommand(s, order(worker, house)).ok).toBe(true);
  advance(s, 32);
  expect(patient.hp).toBeGreaterThan(5);
  expect(house.hp).toBeGreaterThan(30);
  const second = spawn(s, 5, 'villager', 59);
  second.hp = 5;
  monk.convertedRules = { ...s.rules.units.monk, healingAura: {
    targetClasses: [4], hitPointsPerSecond: 4, range: 3, helpStringId: 0,
  } };
  advance(s, 5);
  expect(second.hp).toBeCloseTo(6);
  expect(enemy.hp).toBe(5);
});

it('keeps a hostile out of a gate’s doorway while an ally crosses straight through to the far side', () => {
  // Two independent, identical fixtures: the hostile and the allied marcher
  // take the same road from the same start to the same far-side destination,
  // directly through the doorway, so neither perturbs the other's journey
  // and the gate is the only difference between their roads.
  const fixture = () => {
    const s = game();
    const gate = addStartingEntity(s, 'palisade-gate', 2, { x: 60, y: 60.5 }, s.rules.buildings['palisade-gate']);
    gate.footprint = { x: 1, y: .5 };
    const blocked = (p: PlayerId, planGateApproach = false) =>
      isBlocked(entityGrid(s, undefined, p, undefined, planGateApproach), 60, 60);
    // The gate's own tiles (footprint half-extents 1 x .5 around (60, 60.5)),
    // shrunk by a hand's width: a unit inside this box is standing in the
    // doorway itself, not merely nearby.
    const doorway = (e: Entity) => e.position.x > 58.9 && e.position.x < 61.1
      && e.position.y > 59.9 && e.position.y < 61.1;
    const start = { x: 60.5, y: 56.5 }, farSide = { x: 60.5, y: 64.5 };
    const march = (unit: Entity): Command => ({ kind: 'order', player: unit.owner as PlayerId, entityIds: [unit.id], target: farSide });
    updateGates(s);
    expect(gate.gateState).toBe('closed');
    expect(blocked(1)).toBe(true); // physically closed, but allies can plan through it
    expect(blocked(1, true)).toBe(false);
    expect(blocked(3, true)).toBe(true);
    return { s, gate, blocked, doorway, start, march };
  };
  // The hostile must make real progress — it still reaches the far side by
  // detouring around the gate — yet the gate never once opens for it and it
  // never sets foot in the doorway.
  const hostile = fixture();
  const raider = spawn(hostile.s, 3, 'villager', hostile.start.x, hostile.start.y);
  expect(applyCommand(hostile.s, hostile.march(raider)).ok).toBe(true);
  for (let i = 0; i < 400; i++) {
    stepGame(hostile.s);
    expect(hostile.doorway(raider)).toBe(false);
    expect(hostile.gate.gateState).not.toBe('open');
  }
  expect(raider.position.y).toBeGreaterThan(61.2); // past the gate's far edge by detour
  // The ally takes the identical road and goes straight through the open
  // doorway, out the far side; the gate shuts again behind it.
  const allied = fixture();
  const walker = spawn(allied.s, 1, 'villager', allied.start.x, allied.start.y);
  expect(applyCommand(allied.s, allied.march(walker)).ok).toBe(true);
  let throughDoor = false, opened = false;
  for (let i = 0; i < 300; i++) {
    stepGame(allied.s);
    if (allied.doorway(walker)) throughDoor = true;
    if (allied.gate.gateState === 'open') opened = true;
  }
  expect(opened).toBe(true);
  expect(throughDoor).toBe(true);
  expect(walker.position.x).toBeCloseTo(60.5);
  expect(walker.position.y).toBeGreaterThan(63); // arrived at the ordered far side
  expect(allied.gate.gateState).toBe('closed'); // nobody left within approach range

  // Contest a fresh approach before the ally crosses. Resolve contact without
  // another movement tick so both the friendly and hostile conditions hold.
  const contested = fixture();
  const ally = spawn(contested.s, 1, 'villager', contested.start.x, contested.start.y);
  expect(applyCommand(contested.s, contested.march(ally)).ok).toBe(true);
  for (let i = 0; i < 100 && ally.position.y < 58.5; i++) stepGame(contested.s);
  expect(ally.position.x).toBeCloseTo(60.5);
  expect(ally.position.y).toBeGreaterThanOrEqual(contested.gate.position.y - GATE_OPEN_RANGE);
  expect(ally.position.y).toBeLessThan(60);
  expect(contested.gate.gateState).toBe('open');
  expect(contested.blocked(1)).toBe(false);
  expect(contested.blocked(1, true)).toBe(false);
  const intruder = spawn(contested.s, 4, 'villager', 59.5, 60.5);
  expect(contested.doorway(intruder)).toBe(true);
  updateGates(contested.s);
  expect(contested.gate.gateState).toBe('blocked');
  expect(contested.blocked(1)).toBe(true);
  expect(contested.blocked(1, true)).toBe(true);
});

it('allows collecting unguarded allied herds while guarding defended ones and refusing allied farm seizure; trade still needs a different owner', () => {
  const s = game();
  const unguardedSheep = spawn(s, 2, 'sheep', 60);
  const guardedSheep = spawn(s, 2, 'sheep', 40);
  spawn(s, 2, 'villager', 41);
  const worker = spawn(s, 1, 'villager', 61);
  spawn(s, 1, 'scout-cavalry', 39);
  const farm = addStartingEntity(s, 'farm', 2, { x: 64, y: 60 }, s.rules.buildings.farm);
  farm.amount = 50;
  expect(applyCommand(s, order(worker, farm)).ok).toBe(false);
  const cart = spawn(s, 1, 'trade-cart', 70);
  const market = addStartingEntity(s, 'market', 2, { x: 75, y: 60 }, s.rules.buildings.market);
  expect(applyCommand(s, order(cart, market)).ok).toBe(true);
  expect(cart.order.kind).toBe('trade');
  advance(s, 10);
  expect(unguardedSheep.owner).toBe(1);
  expect(guardedSheep.owner).toBe(2);
  expect(farm.owner).toBe(2);
});

it('shares exploration and Spies sight, charges only for enemies, and classifies public observations without private state', () => {
  const s = game();
  const o = observe(s, 5);
  expect(o.allies).toEqual([3, 4]);
  expect(o.enemies).toEqual([1, 2]);
  expect(o.explored).toEqual(observe(s, 3).explored);
  expect(describeObservation(o)).toContain('enemy seen: none');
  expect(describeObservation(o)).toContain('allies: p3,p4 | enemies: p1,p2');
  expect(o.entities.some(e => e.owner === 1)).toBe(false);
  expect(researchCostFor(s, 3, 'spies').gold).toBe(6 * 200);
  playerFor(s, 3).researched.push('spies');
  updateVisibility(s);
  const spy = observe(s, 5);
  expect(spy.entities.filter(e => e.owner === 1 && e.kind === 'villager')).toHaveLength(3);
  expect(spy.researched).not.toContain('spies');
  expect(spy.explored).toEqual(observe(s, 3).explored);
  expect(spy.entities.filter(e => e.owner !== 5).every(e => e.order === undefined)).toBe(true);
  expect(observe(s, 1).entities.some(e => e.owner === 3)).toBe(false);
});

it('does not march or send siege against a known ally and picks a visible opponent instead', () => {
  const s = game();
  const army = Array.from({ length: 6 }, (_, i) => spawn(s, 1, 'militia', 60 + i));
  spawn(s, 1, 'trebuchet', 58);
  const friendly = observe(s, 1);
  expect(siegePlan(friendly, 10).orders).toEqual([]);
  const wave = (state: GameState) => exampleAiCommands(observe(state, 1))
    .find(c => c.kind === 'order' && c.entityIds.includes(army[0].id));
  expect(wave(s)).toBeUndefined();
  const tc = s.entities.find(e => e.owner === 5 && e.kind === 'town-center')!;
  spawn(s, 2, 'villager', tc.position.x + 3, tc.position.y);
  updateVisibility(s);
  expect(wave(s)).toMatchObject({ targetId: tc.id });
  expect(siegePlan(observe(s, 1), 10).orders[0]).toMatchObject({ targetId: tc.id });
});

it('refuses unsupported settings with the exact lobby reasons', () => {
  expect(() => createArmyGame(1, FALLBACK_RULES, roster, { mode: 'regicide' })).toThrow(ARMY_DISABLED_SETTINGS.regicide);
  expect(() => createArmyGame(1, FALLBACK_RULES, roster, { wonderVictory: true })).toThrow(ARMY_DISABLED_SETTINGS.wonderVictory);
  expect(() => assertSeatInvariant({ ...game(), mode: 'regicide' })).toThrow('army victory settings');
  expect(() => assertSeatInvariant({ ...game(), wonderVictory: true })).toThrow('army victory settings');
});

it('sums displayed scores and handles sparse seats, three arbitrary teams and simultaneous final losses', () => {
  const seats = [roster[1], roster[3], roster[4]].map((s, i) => ({ ...s, team: [4, 5, 1][i] }));
  const s = createArmyGame(1, FALLBACK_RULES, seats);
  const lose = (player: PlayerId) => expect(applyCommand(s, { kind: 'delete', player,
    entityIds: [s.entities.find(e => e.owner === player && e.kind === 'town-center')!.id] }).ok).toBe(true);
  expect(teamScores(s)).toEqual({ 4: calculateScore(s, 2).total, 5: calculateScore(s, 4).total, 1: calculateScore(s, 5).total });
  lose(2);
  stepGame(s);
  expect(matchOver(s)).toBe(false);
  lose(4);
  const alternate = structuredClone(s);
  stepGame(alternate);
  expect(alternate.teamVictory).toEqual({ team: 1, seats: [5] });
  lose(5);
  stepGame(s);
  expect(s.draw).toBe(true);
  expect(s.teamVictory).toBeUndefined();
  assertSeatInvariant(s);
});

it('finishes a public five-army battle by razing the remaining opponent’s TC after its ally falls', () => {
  const s = game();
  const own = (p: PlayerId) => observe(s, p).entities.filter(e => e.owner === p);
  const town = (p: PlayerId) => own(p).find(e => e.kind === 'town-center')!;
  const issue = (command: Command) => {
    expect(validateCommandForState(s, command)).toBe(true);
    expect(applyCommand(s, command)).toEqual({ ok: true });
  };
  issue({ kind: 'delete', player: 1, entityIds: [town(1).id] });
  stepGame(s);
  expect(observe(s, 2).defeated).toEqual([1]);
  issue({ kind: 'train', player: 2, buildingId: town(2).id, unit: 'villager' });
  const attack = (target: { x: number; y: number }, targetId?: number) => {
    for (const player of [3, 4, 5] as const) {
      const entityIds = own(player).filter(e => e.kind !== 'town-center').map(e => e.id);
      issue({ kind: 'order', player, entityIds, target, ...(targetId ? { targetId } : {}) });
    }
  };
  // March to the fixed eastern opening. Do not address unseen enemies by id.
  attack({ x: 100, y: 47 });
  const sighting = () => observe(s, 3).entities.find(e => e.owner === 2 && e.kind === 'town-center');
  while (s.tick < 2000 && !matchOver(s) && (s.tick % 10 || !sighting())) stepGame(s);
  expect(own(2).filter(e => e.kind === 'villager')).toHaveLength(4);
  const seen = sighting()!;
  expect(seen).toBeDefined();
  attack({ x: seen.x, y: seen.y }, seen.id);
  for (let i = 0; i < 6000 && !matchOver(s); i++) stepGame(s);
  expect(s.entities.find(e => e.id === seen.id)?.dead).toBe(true);
  expect(observe(s, 3).defeated).toEqual([1, 2]);
  expect(s.teamVictory).toEqual({ team: 2, seats: [3, 4, 5] });
});

it('plays a five-army conquest using only public commands; replay and JSON resumes agree at every tick through team victory', () => {
  const live = game(), replay = game();
  const resumed: GameState[] = [];
  const own = (player: PlayerId, kind: Entity['kind']) =>
    observe(live, player).entities.find(e => e.owner === player && e.kind === kind)!.id;
  const town = (player: PlayerId) =>
    observe(live, player).entities.find(e => e.owner === player && e.kind === 'town-center')!;
  // Every seat's walkers, excluding the one worker whose ordered stroll is
  // asserted at the end, and every seat's scout when it is to move alone.
  const mobile = (player: PlayerId) => observe(live, player).entities
    .filter(e => e.owner === player && e.kind !== 'town-center' && e.id !== worker).map(e => e.id);
  const scouts = (player: PlayerId) => observe(live, player).entities
    .filter(e => e.owner === player && e.kind !== 'town-center' && e.kind !== 'villager').map(e => e.id);
  // A TC deletion is a public concession under Lab conquest, not a test
  // shortcut mutating HP, owners, rules or victory flags.
  const concede = (player: PlayerId): Command => ({ kind: 'delete', player, entityIds: [own(player, 'town-center')] });
  const worker = own(2, 'villager');
  const start = observe(live, 2).entities.find(e => e.id === worker)!;
  const log: { tick: number; command: Command }[] = [];
  const say = (tick: number, command: Command) => log.push({ tick, command });
  const LENGTH = 400; // twenty seconds of battle: marches, a queued villager per seat, concessions, victory
  const CHECKPOINTS = [100, 240, 360]; // JSON resume points: early, middle, late
  for (let tick = 0; tick < LENGTH; tick++) {
    if (tick === 0) {
      for (const player of [1, 2, 3, 4, 5] as const) {
        const at = town(player);
        say(tick, { kind: 'order', player, entityIds: mobile(player), target: { x: at.x + 5, y: at.y + 3 } });
      }
    }
    if (tick === 1) {
      for (const player of [1, 2, 3, 4, 5] as const) {
        say(tick, { kind: 'train', player, buildingId: own(player, 'town-center'), unit: 'villager' });
      }
      say(tick, { kind: 'order', player: 2, entityIds: [worker], target: { x: start.x + 5, y: start.y } });
    }
    if (tick === 120) {
      // Scouts of all five seats sweep toward the middle and spot each other.
      for (const player of [1, 2, 3, 4, 5] as const) {
        say(tick, { kind: 'order', player, entityIds: scouts(player), target: { x: 60 + (player - 3) * 2.5, y: 58 } });
      }
    }
    if (tick === 161) {
      expect(matchOver(live)).toBe(false);
      expect(observe(live, 1).defeated).toEqual([1]);
      expect(exampleAiCommands(observe(live, 1))).toEqual([]);
      expect(applyCommand(live, { kind: 'stop', player: 1, entityIds: [own(1, 'villager')] }))
        .toEqual({ ok: false, reason: 'player is defeated' });
    }
    if (tick === 200) {
      for (const player of [2, 3, 4, 5] as const) {
        const at = town(player);
        say(tick, { kind: 'order', player, entityIds: mobile(player), target: { x: at.x - 4, y: at.y - 3 } });
      }
    }
    if (tick === 300) {
      for (const player of [2, 4, 5] as const) {
        const at = town(player);
        say(tick, { kind: 'order', player, entityIds: mobile(player), target: { x: at.x + 8, y: at.y - 2 } });
      }
    }
    // Concede 1 first, then team 2 seat by seat; the last falls on the final
    // tick so the battle runs to exactly LENGTH before team victory.
    if (tick === 160) say(tick, concede(1));
    if (tick === 260) say(tick, concede(3));
    if (tick === 360) say(tick, concede(4));
    if (tick === LENGTH - 1) say(tick, concede(5));
    if (CHECKPOINTS.includes(tick)) {
      const snapshot: GameState = JSON.parse(JSON.stringify(live));
      assertSeatInvariant(snapshot);
      resumed.push(snapshot);
    }
    expect(matchOver(live)).toBe(false);
    for (const state of [live, replay, ...resumed]) {
      for (const entry of log) if (entry.tick === tick) {
        const command = JSON.parse(JSON.stringify(entry.command));
        expect(validateCommandForState(state, command)).toBe(true);
        expect(applyCommand(state, command)).toEqual({ ok: true });
      }
      stepGame(state);
      assertSeatInvariant(state);
      if (state !== live) {
        expect(synchronizationHash(state)).toBe(synchronizationHash(live));
        // The canonical checksum is the in-memory replay contract. JSON
        // transport drops undefined properties and their later insertion
        // order is not game state (checksum.ts), so a JSON-resumed copy
        // guarantees the sorted synchronization hash alone.
        if (state === replay) expect(checksumState(state)).toBe(checksumState(live));
      }
    }
  }
  expect(live.entities.find(e => e.id === worker)!.position.x).toBeGreaterThan(start.x);
  expect(live.teamVictory).toEqual({ team: 1, seats: [1, 2] });
  expect(live.winner).toBeUndefined();
  expect(matchOver(live)).toBe(true);
  // Every checkpoint's resumed copy reached the same end of the same battle.
  for (const state of resumed) {
    expect(state.tick).toBe(live.tick);
    expect(state.teamVictory).toEqual(live.teamVictory);
    expect(synchronizationHash(state)).toBe(synchronizationHash(live));
  }
  expect(describeObservation(observe(live, 1))).toContain('result: victory');
  expect(describeObservation(observe(live, 3))).toContain('result: defeat');
  expect(teamScores(live)[1]).toBe(calculateScore(live, 1).total + calculateScore(live, 2).total);
  const final = observe(live, 2);
  final.teamVictory!.seats.pop();
  expect(live.teamVictory!.seats).toEqual([1, 2]);
  stepGame(live);
  expect(live.tick).toBe(LENGTH);
  const corrupt = structuredClone(live);
  corrupt.teamVictory!.seats.push(5);
  expect(() => assertSeatInvariant(corrupt)).toThrow('teamVictory');
});
