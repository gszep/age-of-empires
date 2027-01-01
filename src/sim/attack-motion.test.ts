import { expect, it } from 'vitest';
import { applyCommand, createGame, stepGame, swingSeconds } from './game';
import { FALLBACK_RULES, isBuilding } from './data';
import { buildingRulesFor, unitRulesFor } from './rules';
import { updateVisibility } from './visibility';
import { synchronizationHash } from '../shared/checksum';
import type { BuildingKind, Entity, GameState } from './types';

function chase(kind: 'scout-cavalry' | 'archer' = 'scout-cavalry') {
  const state = createGame(91);
  const prey = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
  const attacker = state.entities.find(e => e.owner === 2 && e.kind === 'scout-cavalry')!;
  prey.position = { x: 60.5, y: 60.5 };
  attacker.kind = kind;
  attacker.radius = state.rules.units[kind].radius;
  attacker.position = { x: kind === 'archer' ? 56 : 59.5, y: 60.5 };
  // Open content lacks Ballistics. Supply the same leadsTarget effect checked
  // by economy-technologies.test.ts; no change to speed, reach, or hit radius.
  // Otherwise even the legacy archer correctly misses this fleeing target.
  if (kind === 'archer') {
    state.rules = structuredClone(state.rules);
    state.rules.technologies.ballistics = { ...state.rules.technologies.loom,
      effects: [{ unit: 'arrow', attribute: 'leadsTarget', operation: 'set', amount: 1 }] };
    state.players[2].researched.push('ballistics');
  }
  expect(applyCommand(state, { kind: 'order', player: 1, entityIds: [prey.id],
    target: { x: 100.5, y: 60.5 } }).ok).toBe(true);
  expect(applyCommand(state, { kind: 'order', player: 2, entityIds: [attacker.id],
    target: prey.position, targetId: prey.id }).ok).toBe(true);
  return { state, prey, attacker };
}

function measuredStep(state: GameState, attacker: Entity) {
  const position = { ...attacker.position }, windup = attacker.attackWindup;
  const projectiles = state.nextId;
  stepGame(state);
  const moved = Math.hypot(position.x - attacker.position.x, position.y - attacker.position.y) > 1e-9;
  if (attacker.activity === 'attacking') expect(moved, `attack translation at tick ${state.tick}`).toBe(false);
  if (moved) {
    expect(attacker.attackWindup, `windup spent while pursuing at tick ${state.tick}`).toBe(windup);
    expect(state.projectiles.filter(p => p.id >= projectiles && p.owner === attacker.owner)).toHaveLength(0);
    expect(swingSeconds(state, attacker)).toBeUndefined();
  }
  return moved;
}

it.each(['scout-cavalry', 'archer'] as const)('%s pursues and strikes without locomotion, still killing the fleeing target', kind => {
  const { state, prey, attacker } = chase(kind);
  const hits: number[] = [];
  let moving = 0, stationary = 0, paused = 0, hp = prey.hp;
  for (let i = 0; i < 600 && !prey.dead; i++) {
    const windup = attacker.attackWindup;
    const moved = measuredStep(state, attacker);
    if (kind === 'scout-cavalry' && moved) expect(prey.hp).toBe(hp);
    if (moved) moving++; else if (attacker.activity === 'attacking') stationary++;
    if (moved && windup !== undefined) paused++;
    if (prey.hp < hp) { hits.push(state.tick); hp = prey.hp; }
  }
  expect(prey.dead).toBe(true);
  expect(hits.length).toBeGreaterThan(3);
  expect(moving).toBeGreaterThan(0);
  expect(stationary).toBeGreaterThan(0);
  // Starting at contact lets this short open windup finish uninterrupted.
  // Paused pursuit remains required below for the reported 0.6s windup.
  console.log(JSON.stringify({ kind, hits, moving, stationary, paused, killedAt: state.tick }));
});

it.each(['scout-cavalry', 'archer'] as const)('%s keeps its stationary release/reload clock', kind => {
  const { state, prey, attacker } = chase(kind);
  // A durable stationary building has no retaliation/pursuit of its own.
  const target = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
  // Start at weapon contact, not inside only the hit tolerance. Approach
  // timing is tested separately; these exact clocks measure stationary work.
  attacker.position = { x: target.position.x + target.radius + attacker.radius, y: target.position.y };
  if (kind === 'archer') attacker.position.x += 3;
  expect(applyCommand(state, { kind: 'order', player: 2, entityIds: [attacker.id],
    target: target.position, targetId: target.id }).ok).toBe(true);
  const releases: number[] = [];
  let cooldown = attacker.attackCooldown;
  for (let i = 0; i < 100; i++) {
    measuredStep(state, attacker);
    if ((attacker.attackCooldown ?? 0) > (cooldown ?? 0)) releases.push(state.tick);
    cooldown = attacker.attackCooldown;
  }
  expect(releases[0]).toBe(Math.max(1, Math.round(state.rules.units[kind].attackReleaseSeconds * 20)));
  expect(releases.length).toBeGreaterThanOrEqual(3);
  for (let i = 1; i < releases.length; i++) expect(releases[i] - releases[i - 1])
    .toBe(Math.round(state.rules.units[kind].attackReloadSeconds * 20));
  expect(target.hp).toBeLessThan(target.maxHp);
  expect(prey.dead).not.toBe(true);
});

it('preserves windup across a lost target range, but explicit move/stop/retarget cancels it', () => {
  for (const action of ['move', 'stop', 'retarget'] as const) {
    const { state, prey, attacker } = chase();
    const releaseTicks = Math.round(state.rules.units['scout-cavalry'].attackReleaseSeconds * 20);
    for (let i = 0; i < 100
      && (attacker.attackWindup === undefined || attacker.attackWindup > releaseTicks - 3); i++) stepGame(state);
    expect(attacker.attackWindup).toBeGreaterThan(0);
    expect(attacker.attackWindup).toBeLessThanOrEqual(releaseTicks - 3);
    prey.position.x += 3;
    const windup = attacker.attackWindup, hp = prey.hp;
    expect(measuredStep(state, attacker)).toBe(true);
    expect(attacker.attackWindup).toBe(windup);
    expect(prey.hp).toBe(hp);
    const other = state.entities.find(e => e.owner === 1 && e.kind === 'villager' && e !== prey)!;
    expect(applyCommand(state, action === 'stop'
      ? { kind: 'stop', player: 2, entityIds: [attacker.id] }
      : { kind: 'order', player: 2, entityIds: [attacker.id],
        target: action === 'move' ? { x: 50, y: 50 } : other.position,
        ...(action === 'retarget' ? { targetId: other.id } : {}) }).ok).toBe(true);
    expect(attacker.attackWindup).toBeUndefined();
    // Reacquiring at contact starts from the full clock, not the banked work.
    prey.position = { x: attacker.position.x + attacker.radius + prey.radius - .01, y: attacker.position.y };
    prey.order = { kind: 'idle' };
    expect(applyCommand(state, { kind: 'order', player: 2, entityIds: [attacker.id],
      target: prey.position, targetId: prey.id }).ok).toBe(true);
    measuredStep(state, attacker);
    expect(attacker.attackWindup).toBe(Math.round(state.rules.units['scout-cavalry'].attackReleaseSeconds * 20) - 1);
  }
});

it('finishes the reported 0.6-second scout windup without resets or moving swings (#18)', () => {
  const { state, prey, attacker } = chase();
  // #18's reported source windup is longer than the open fallback's 0.4s.
  // Isolate that duration without claiming native timing calibration.
  state.rules = structuredClone(state.rules);
  state.rules.units['scout-cavalry'].attackReleaseSeconds = .6;
  const hits: number[] = [];
  let hp = prey.hp, paused = 0;
  for (let i = 0; i < 600 && !prey.dead; i++) {
    const windup = attacker.attackWindup;
    if (measuredStep(state, attacker) && windup !== undefined) paused++;
    if (prey.hp < hp) { hits.push(state.tick); hp = prey.hp; }
  }
  expect(prey.dead).toBe(true);
  expect(hits).toHaveLength(9);
  expect(paused).toBeGreaterThan(0);
  console.log(JSON.stringify({ releaseSeconds: .6, hits, paused, killedAt: state.tick }));
});

it.each([false, true])('continues a JSON chase deterministically (legacy=%s)', legacy => {
  const { state, attacker } = chase();
  if (legacy) {
    delete state.controlFeelVersion;
    delete state.solidResourceVersion;
    delete state.attackMotionVersion;
    delete state.movingSeparationVersion;
    delete state.boardingSeparationVersion;
    delete state.meleeSpacingVersion;
  }
  for (let i = 0; i < 30; i++) stepGame(state);
  const resumed: GameState = JSON.parse(JSON.stringify(state));
  for (let i = 0; i < 300; i++) { stepGame(state); stepGame(resumed); }
  expect(synchronizationHash(resumed)).toBe(synchronizationHash(state));
  expect(resumed.attackMotionVersion).toBe(legacy ? undefined : 1);
  expect(resumed.entities.find(e => e.id === attacker.id)?.position).toEqual(attacker.position);
});

it('does not confuse separation with pursuit or let overlapping neighbours displace a strike', () => {
  const { state, prey, attacker } = chase();
  prey.position.x = attacker.position.x + attacker.radius + prey.radius - .01;
  prey.order = { kind: 'idle' };
  const neighbour = state.entities.find(e => e.owner === 2 && e.kind === 'villager')!;
  neighbour.position = { ...attacker.position };
  // Existing separation deliberately leaves engaged units anchored. This fix
  // must not silently replace that policy with a post-hoc movement threshold.
  const before = { ...attacker.position };
  stepGame(state);
  expect(attacker.activity).toBe('attacking');
  expect(attacker.position).toEqual(before);
  expect(attacker.attackWindup).toBeGreaterThan(0);
});

it('counts reload during out-of-reach pursuit without advancing a banked windup or dealing remote damage', () => {
  const { state, prey, attacker } = chase();
  attacker.attackCooldown = 4;
  prey.position.x += 8;
  const hp = prey.hp;
  for (let remaining = 3; remaining >= 0; remaining--) {
    expect(measuredStep(state, attacker)).toBe(true);
    expect(attacker.attackCooldown).toBe(remaining);
    expect(attacker.attackWindup).toBeUndefined();
    expect(prey.hp).toBe(hp);
  }
});

it.each(['scout-cavalry', 'archer'] as const)('%s closes to weapon range before starting a new stationary strike', kind => {
  const { state, prey, attacker } = chase(kind);
  prey.order = { kind: 'move', target: { ...prey.position } };
  const reach = attacker.radius + prey.radius + (state.rules.units[kind].range ?? 0);
  attacker.position = { x: prey.position.x - reach - .2, y: prey.position.y };
  const hp = prey.hp;
  // Inside the hit tolerance, but not weapon range: this is pursuit, not a
  // fresh windup. The tolerance remains available to an already-started swing.
  expect(measuredStep(state, attacker)).toBe(true);
  expect(attacker.activity).toBe('moving');
  expect(attacker.attackWindup).toBeUndefined();
  expect(prey.hp).toBe(hp);
  for (let i = 0; i < 30 && attacker.attackWindup === undefined; i++) measuredStep(state, attacker);
  expect(attacker.attackWindup).toBeGreaterThan(0);
  expect(Math.hypot(attacker.position.x - prey.position.x, attacker.position.y - prey.position.y))
    .toBeLessThanOrEqual(reach);
  const windup = attacker.attackWindup!;
  prey.position.x += .2;
  expect(measuredStep(state, attacker)).toBe(false);
  expect(attacker.attackWindup).toBe(windup - 1);
});

function scoreCombatScene(kind: BuildingKind = 'castle') {
  // Same seed, rules, retained entities and placement as score.test.ts.
  const rules = structuredClone(FALLBACK_RULES);
  rules.units.villager.trainSeconds = .1;
  for (const rule of Object.values(rules.buildings)) rule.buildSeconds = .1;
  rules.technologies.loom.researchSeconds = .1;
  rules.units.monk.convert = { minSeconds: .1, maxSeconds: .1, range: 9 };
  const state = createGame(139, rules);
  state.entities = state.entities.filter(e => e.kind === 'town-center' || e.kind === 'villager');
  state.terrain.fill(0); state.elevation.fill(0);
  for (const id of [1, 2] as const) {
    Object.assign(state.players[id], { food: 2000, wood: 2000, gold: 2000, stone: 2000 });
    state.visibility[id].explored.fill(1);
  }
  const militia = unitRulesFor(state, 1, 'militia'), building = buildingRulesFor(state, 2, kind);
  const attacker: Entity = { id: state.nextId++, kind: 'militia', owner: 1,
    position: { x: 60.5 - building.radius - militia.radius - .1, y: 50.5 },
    hp: militia.hp, maxHp: militia.hp, radius: militia.radius, activity: 'idle', order: { kind: 'idle' } };
  const target: Entity = { id: state.nextId++, kind, owner: 2, position: { x: 60.5, y: 50.5 },
    hp: 1, maxHp: building.hp, radius: building.radius, footprint: building.footprint,
    activity: 'idle', order: { kind: 'idle' } };
  state.entities.push(attacker, target);
  updateVisibility(state);
  expect(applyCommand(state, { kind: 'order', player: 1, entityIds: [attacker.id],
    target: target.position, targetId: target.id }).ok).toBe(true);
  return { state, attacker, target };
}

it('a v15 militia kills the 1 hp castle from hit tolerance without moving and survives', () => {
  const { state, attacker, target } = scoreCombatScene();
  const start = { ...attacker.position };
  const trace: unknown[] = [];
  for (let i = 0; i < 12 && !target.dead; i++) {
    measuredStep(state, attacker);
    trace.push({ tick: state.tick, x: attacker.position.x, activity: attacker.activity,
      windup: attacker.attackWindup, hp: attacker.hp, castleHp: target.hp });
  }
  console.log(JSON.stringify({ castleTrace: trace }));
  expect(target.dead).toBe(true);
  expect(state.tick).toBe(10);
  expect(attacker.position).toEqual(start);
  expect(attacker.dead).not.toBe(true);
  expect(attacker.hp).toBeGreaterThan(0);
});

it.each(['palisade-wall', 'stone-wall', 'stone-gate', 'town-center', 'wonder'] as const)(
  '%s permits stationary strikes in existing hit tolerance without a footprint approach', kind => {
    const { state, attacker, target } = scoreCombatScene(kind);
    const start = { ...attacker.position };
    for (let i = 0; i < 10 && !target.dead; i++) measuredStep(state, attacker);
    expect(isBuilding(target.kind)).toBe(true);
    expect(target.dead).toBe(true);
    expect(state.tick).toBe(10);
    expect(attacker.position).toEqual(start);
  });

it.each(['scout-cavalry', 'archer'] as const)('%s still requires contact against an actually traveling target', kind => {
  const { state, prey, attacker } = chase(kind);
  const reach = attacker.radius + prey.radius + (state.rules.units[kind].range ?? 0);
  attacker.position.x = prey.position.x - reach - .2;
  const before = { ...prey.position };
  expect(measuredStep(state, attacker)).toBe(true);
  expect(prey.position.x).toBeGreaterThan(before.x);
  expect(attacker.attackWindup).toBeUndefined();
  expect(attacker.activity).toBe('moving');
});

it('a target starting to travel during windup consumes only stationary in-tolerance work', () => {
  const { state, prey, attacker } = chase();
  prey.position = { x: attacker.position.x + attacker.radius + prey.radius - .01, y: attacker.position.y };
  prey.order = { kind: 'move', target: { ...prey.position } };
  measuredStep(state, attacker);
  const windup = attacker.attackWindup!;
  expect(windup).toBeGreaterThan(0);
  expect(applyCommand(state, { kind: 'order', player: 1, entityIds: [prey.id],
    target: { x: 100.5, y: prey.position.y } }).ok).toBe(true);
  expect(measuredStep(state, attacker)).toBe(false);
  expect(attacker.attackWindup).toBe(windup - 1);
  prey.position.x += 2; // beyond hit tolerance: work must now pause for pursuit
  const paused = attacker.attackWindup;
  expect(measuredStep(state, attacker)).toBe(true);
  expect(attacker.attackWindup).toBe(paused);
});

it.each([false, true])('mutual melee closes rather than treating attacking intent as a stationary building (reversed=%s)', reversed => {
  const { state, prey, attacker } = chase();
  prey.position = { x: attacker.position.x + .6, y: attacker.position.y };
  expect(applyCommand(state, { kind: 'order', player: 1, entityIds: [prey.id],
    target: attacker.position, targetId: attacker.id }).ok).toBe(true);
  const initial = [attacker.hp, prey.hp];
  if (reversed) state.entities.reverse();
  let sawPursuit = false;
  for (let i = 0; i < 120 && !prey.dead && !attacker.dead; i++) {
    const before = [attacker, prey].map(e => ({ ...e.position }));
    stepGame(state);
    for (const [index, entity] of [attacker, prey].entries()) {
      if (entity.activity === 'moving') sawPursuit = true;
      if (entity.activity === 'attacking') expect(entity.position).toEqual(before[index]);
    }
  }
  expect(sawPursuit).toBe(true);
  expect(attacker.hp).toBeLessThan(initial[0]);
  expect(prey.hp).toBeLessThan(initial[1]);
});

it('building tolerance does not bypass a ranged minimum-range hold', () => {
  const { state, attacker, target } = scoreCombatScene('house');
  attacker.kind = 'skirmisher';
  attacker.radius = state.rules.units.skirmisher.radius;
  attacker.position.x = target.position.x - target.radius - attacker.radius - .1;
  attacker.attackWindup = 3;
  attacker.attackCooldown = 7;
  const before = { ...attacker.position };
  stepGame(state);
  expect(attacker.activity).toBe('idle');
  expect(attacker.position).toEqual(before);
  expect(attacker.attackWindup).toBeUndefined();
  expect(attacker.attackCooldown).toBe(7);
  expect(target.hp).toBe(1);
});
