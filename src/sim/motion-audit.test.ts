import { afterEach, describe, expect, it } from 'vitest';
import { FALLBACK_RULES, TICK_SECONDS } from './data';
import {
  applyCommand, createGame, setLocomotionObserver, setUnitTeleportObserver, stepGame, type LocomotionStep,
} from './game';
import { buildNavGrid, MotionObserverError, separateUnits, setSeparationObserver, type SeparationDisplacement } from './nav';
import { MotionAuditor, runAuditedMatch } from './motion-audit';
import { canonicalSnapshot, checksumState } from './checksum';
import { synchronizationHash } from '../shared/checksum';
import { replayRecord } from '../headless/runner';
import frozen from '../headless/fixtures/pre-attack-motion-v14.json';
import frozen15 from '../headless/fixtures/pre-moving-separation-v15.json';
import frozen16 from '../headless/fixtures/pre-settling-v16.json';
import type { MatchRecord } from '../protocol/types';
import type { Activity, Entity, GameState, Point } from './types';

afterEach(() => { setLocomotionObserver(undefined); setSeparationObserver(undefined); setUnitTeleportObserver(undefined); });
const distance = (a: Readonly<Point>, b: Readonly<Point>) => Math.hypot(a.x - b.x, a.y - b.y);
function selectSeparation(state: GameState, version: number) {
  if (version < 19) delete state.controlFeelVersion;
  if (version === 15) delete state.movingSeparationVersion;
  else if (version === 16) state.movingSeparationVersion = 1;
  if (version < 18) {
    delete state.boardingSeparationVersion;
    delete state.meleeSpacingVersion;
  }
}

function scene(rules = FALLBACK_RULES) {
  const state = createGame(91, rules);
  const units = state.entities.filter(e => e.owner === 1 && e.kind === 'villager');
  const scout = state.entities.find(e => e.owner === 2 && e.kind === 'scout-cavalry')!;
  state.entities = state.entities.filter(e => e.kind === 'town-center' || units.includes(e) || e === scout);
  state.terrain.fill(0); state.elevation.fill(0);
  for (const e of state.entities) if (e.kind === 'town-center') e.position = { x: e.owner === 1 ? 10 : 110, y: 10 };
  units.forEach((e, i) => { e.position = { x: 40.5 + i * 2, y: 40.5 }; });
  scout.position = { x: 90.5, y: 90.5 };
  return { state, units, unit: units[0], scout };
}
function boardingScene() {
  const { state, unit: passenger, units } = scene();
  const carrier = units[1], rules = FALLBACK_RULES.units['battering-ram'];
  Object.assign(carrier, { kind: 'battering-ram', radius: rules.radius, hp: rules.hp, maxHp: rules.hp });
  carrier.position = { x: 50.5, y: 50.5 };
  passenger.position = { x: carrier.position.x + carrier.radius + passenger.radius + .1, y: carrier.position.y };
  expect(applyCommand(state, { kind: 'order', player: 1, entityIds: [passenger.id],
    target: carrier.position, targetId: carrier.id }).ok).toBe(true);
  expect(passenger.order.kind).toBe('garrison');
  return { state, passenger, carrier };
}
function tick(audit: MotionAuditor, state: GameState, action: () => void = () => {}) {
  audit.beginTick();
  try { state.tick++; action(); audit.endTick(); }
  finally { audit.dispose(); }
}
/** Feed a constructed engine event through the real registered observer, not a position heuristic. */
function reportedStep(state: GameState, entity: Entity, to: Point, budget: number, activity = entity.activity) {
  const observer = setLocomotionObserver(undefined)!;
  setLocomotionObserver(observer);
  const from = { ...entity.position };
  entity.position = { ...to };
  observer(state, { entityId: entity.id, from, to, budget, activity });
}

describe('exact motion audit', () => {
  it.each([15, 16, 17, 18])('walks through the final arrival snap and idle transition without a violation (v%s)', version => {
    const { state, unit } = scene();
    selectSeparation(state, version);
    const target = { x: 46.57, y: 41.53 };
    expect(applyCommand(state, { kind: 'order', player: 1, entityIds: [unit.id], target }).ok).toBe(true);
    const audit = new MotionAuditor(state);
    for (let i = 0; i < 600 && unit.order.kind !== 'idle'; i++) audit.step();
    expect(unit.position).toEqual(target);
    expect(unit.order.kind).toBe('idle');
    expect(unit.activity).toBe(version === 15 ? 'idle' : 'moving');
    const r = audit.report();
    expect(r.counts['locomotion-within-budget']).toBeGreaterThan(0);
    for (const cls of ['locomotion-above-budget', 'separation', 'unattributed', 'non-traveling-locomotion', 'stuck-walk', 'co-location', 'flicker'] as const) expect(r.counts[cls], cls).toBe(0);
    // Arrival remains visible, but is explicitly an annotation, not a glide finding.
    if (version === 15) expect(r.endingNontravelByActivity.idle).toBe(1);
    else {
      expect(r.counts['locomotion-ending-nontravel']).toBe(0);
      audit.step();
      expect(unit.activity).toBe('idle');
    }
  });

  it.each(['idle', 'moving'] as const)('reports unexplained jumps even when %s', activity => {
    const { state, unit } = scene();
    unit.activity = activity;
    const audit = new MotionAuditor(state);
    tick(audit, state, () => { unit.position.x += 10; });
    expect(audit.report().counts.unattributed).toBe(1);
    expect(audit.report().counts['locomotion-within-budget']).toBe(0);
  });

  it('does not misattribute inward drift beside a touching neighbour to separation', () => {
    const { state, unit, units } = scene();
    units[1].position = { x: unit.position.x + unit.radius + units[1].radius, y: unit.position.y };
    const audit = new MotionAuditor(state);
    tick(audit, state, () => { unit.position.x += .01; });
    expect(audit.report().counts.unattributed).toBe(1);
    expect(audit.report().counts.separation).toBe(0);
  });

  it('partitions reported walking and over-budget walking without hiding traveling jumps', () => {
    const { state, unit } = scene();
    unit.activity = 'moving';
    const audit = new MotionAuditor(state);
    tick(audit, state, () => {
      reportedStep(state, unit, { x: unit.position.x + .04, y: unit.position.y }, .04);
      reportedStep(state, unit, { x: unit.position.x + .08, y: unit.position.y }, .04);
    });
    const r = audit.report();
    expect(r.counts['locomotion-within-budget']).toBe(1);
    expect(r.counts['locomotion-above-budget']).toBe(1);
    expect(r.counts.separation).toBe(0);
    expect(r.counts.unattributed).toBe(0);
  });

  it('retains unreported intermediate gaps even if the final net displacement cancels', () => {
    const { state, unit } = scene();
    const initial = { ...unit.position };
    const audit = new MotionAuditor(state);
    tick(audit, state, () => {
      unit.position.x += 1;
      reportedStep(state, unit, { x: unit.position.x + .04, y: unit.position.y }, .04, 'moving');
      unit.position = initial;
    });
    expect(audit.report().counts.unattributed).toBe(2);
    expect(audit.report().counts['locomotion-within-budget']).toBe(1);
  });

  it.each([15, 16, 17, 18])('counts each actual nudge and its walking-step exceedance (v%s)', version => {
    const { state, units } = scene();
    selectSeparation(state, version);
    units.forEach(e => { e.position = { x: 40.5, y: 40.5 }; });
    let events = 0, large = 0;
    const audit = new MotionAuditor(state);
    audit.beginTick();
    const observer = setSeparationObserver(undefined)!;
    setSeparationObserver((s, event) => {
      if (distance(event.from, event.to) > 1e-9) {
        events++;
        if (distance(event.from, event.to) > FALLBACK_RULES.units.villager.speed * TICK_SECONDS + 1e-9) large++;
      }
      observer(s, event);
    });
    try { stepGame(state); audit.endTick(); } finally { audit.dispose(); }
    const r = audit.report();
    if (version === 15) {
      expect(events).toBeGreaterThanOrEqual(4);
      expect(large).toBeGreaterThan(0);
    } else {
      expect(events).toBe(units.length);
      expect(large).toBe(0);
    }
    expect(r.counts.separation).toBe(events);
    expect(r.separationAboveWalkingStep).toBe(large);
    expect(r.counts.unattributed).toBe(0);
    expect(r.counts['locomotion-above-budget']).toBe(0);
  });

  it.each([16, 17, 18])('attributes v%s steering from each proposed walking endpoint, not the start of the tick', version => {
    const { state, units } = scene();
    selectSeparation(state, version);
    for (const unit of units) unit.position = { x: 40.5, y: 40.5 };
    expect(applyCommand(state, { kind: 'order', player: 1, entityIds: units.map(u => u.id),
      target: { x: 60.5, y: 40.5 } }).ok).toBe(true);
    const audit = new MotionAuditor(state);
    audit.step();
    const r = audit.report();
    expect(r.counts['locomotion-within-budget']).toBe(units.length);
    expect(r.counts.separation).toBe(units.length);
    expect(r.separationAboveWalkingStep).toBe(0);
    expect(r.counts.unattributed).toBe(0);
  });

  it.each([15, 16, 17, 18])('sees real intermediate-only contacts absent from both endpoint snapshots (v%s)', version => {
    const { state, units } = scene();
    selectSeparation(state, version);
    const initial = units.map(e => ({ ...e.position }));
    const audit = new MotionAuditor(state);
    tick(audit, state, () => {
      units.forEach(e => reportedStep(state, e, { x: 50.5, y: 50.5 }, 20));
      separateUnits(state, units, buildNavGrid(state), initial);
      units.forEach((e, i) => reportedStep(state, e, initial[i], 20));
    });
    units.forEach((e, i) => expect(e.position).toEqual(initial[i]));
    expect(audit.report().counts.separation).toBeGreaterThan(0);
    expect(audit.report().counts.unattributed).toBe(0);
    expect(audit.report().counts['locomotion-within-budget']).toBe(units.length * 2);
  });

  it('reports non-traveling locomotion and does not hide moving-to-attacking transitions', () => {
    const { state, unit } = scene();
    unit.activity = 'attacking';
    const audit = new MotionAuditor(state);
    tick(audit, state, () => reportedStep(state, unit, { x: unit.position.x + .03, y: unit.position.y }, .04));
    unit.activity = 'moving';
    tick(audit, state, () => {
      reportedStep(state, unit, { x: unit.position.x + .03, y: unit.position.y }, .04);
      unit.activity = 'attacking';
    });
    const r = audit.report();
    expect(r.counts['locomotion-within-budget']).toBe(2);
    expect(r.counts['non-traveling-locomotion']).toBe(1);
    expect(r.nonTravelingByActivity.attacking).toBe(1);
    expect(r.endingNontravelByActivity.attacking).toBe(2);
  });

  it('restores positive stuck-walk and co-location detection at their exact boundaries', () => {
    const { state, units } = scene();
    const pair = units.slice(0, 2);
    pair.forEach(e => { e.position = { x: 50.5, y: 50.5 }; e.activity = 'moving'; });
    const audit = new MotionAuditor(state);
    for (let i = 0; i < 19; i++) tick(audit, state);
    expect(audit.report().counts['co-location']).toBe(0);
    tick(audit, state);
    expect(audit.report().counts['co-location']).toBe(1);
    for (let i = 20; i < 39; i++) tick(audit, state);
    expect(audit.report().counts['stuck-walk']).toBe(0);
    tick(audit, state);
    expect(audit.report().counts['stuck-walk']).toBe(2);
    tick(audit, state);
    expect(audit.report().counts['stuck-walk']).toBe(2);
    expect(audit.report().counts['co-location']).toBe(1);
  });

  it('resets stuck and co-location runs across idle ticks or nonzero steps', () => {
    const { state, units, unit } = scene();
    units[1].position = { ...unit.position };
    unit.activity = units[1].activity = 'moving';
    const audit = new MotionAuditor(state);
    for (let i = 0; i < 19; i++) tick(audit, state);
    tick(audit, state, () => { unit.activity = units[1].activity = 'idle'; });
    unit.activity = units[1].activity = 'moving';
    for (let i = 0; i < 19; i++) tick(audit, state);
    expect(audit.report().counts['stuck-walk']).toBe(0);
    expect(audit.report().counts['co-location']).toBe(0);
    tick(audit, state, () => {
      const at = { ...unit.position };
      reportedStep(state, unit, { x: at.x + .04, y: at.y }, .04);
      reportedStep(state, unit, at, .04);
    });
    for (let i = 0; i < 20; i++) tick(audit, state);
    // A cancelling pair of steps is not walking on the spot.
    expect(audit.report().examples['stuck-walk'].some(e => e.entityId === unit.id)).toBe(false);
  });

  it('uses the actual multiplied approach speed PLUS crew, not their maximum', () => {
    const rules = structuredClone(FALLBACK_RULES);
    rules.units['scout-cavalry'].attackApproach = { minimumDistance: 0, maximumDistance: 999, speedMultiplier: 3 };
    rules.units['scout-cavalry'].infantryCrew = { speed: 2, buildingAttack: 0 };
    rules.units.villager.datClass = 6;
    const { state, scout, unit, units } = scene(rules);
    scout.garrison = [units[1]];
    state.entities = state.entities.filter(e => e !== units[1]);
    scout.position = { x: unit.position.x - 5, y: unit.position.y };
    expect(applyCommand(state, { kind: 'order', player: 2, entityIds: [scout.id], target: unit.position, targetId: unit.id }).ok).toBe(true);
    const events: LocomotionStep[] = [];
    setLocomotionObserver((_s, e) => { if (e.entityId === scout.id) events.push(e); });
    const before = { ...scout.position };
    stepGame(state);
    const expected = (rules.units['scout-cavalry'].speed * 3 + 2) * TICK_SECONDS;
    expect(events).toHaveLength(1);
    expect(events[0].budget).toBe(expected);
    expect(distance(before, scout.position)).toBeCloseTo(expected, 12);
    setLocomotionObserver(undefined);
    const audit = new MotionAuditor(state);
    audit.step();
    expect(audit.report().counts['locomotion-above-budget']).toBe(0);
    expect(audit.report().counts.unattributed).toBe(0);
  });

  it.each([false, true])('reports only committed farm movement after obstacle rollback (blocked=%s)', blocked => {
    const { state, unit } = scene();
    const farm: Entity = {
      id: state.nextId++, kind: 'farm', owner: 1, position: { ...unit.position },
      hp: 100, maxHp: 100, radius: FALLBACK_RULES.buildings.farm.radius,
      amount: 100, resourceKind: 'food', activity: 'idle', order: { kind: 'idle' },
    };
    state.entities.push(farm);
    if (blocked) state.entities.push({
      id: state.nextId++, kind: 'house', owner: 1, position: { ...unit.position },
      hp: 100, maxHp: 100, radius: 1, activity: 'idle', order: { kind: 'idle' },
    });
    unit.activity = 'gathering'; unit.order = { kind: 'gather', targetId: farm.id };
    unit.carrying = { kind: 'food', amount: 2 };
    const events: LocomotionStep[] = [];
    setLocomotionObserver((_s, event) => { if (event.entityId === unit.id) events.push(event); });
    const before = { ...unit.position };
    stepGame(state);
    expect(events).toHaveLength(1);
    expect(events[0].from).toEqual(before);
    expect(events[0].to).toEqual(unit.position);
    expect(events[0].budget).toBe(FALLBACK_RULES.units.villager.speed * TICK_SECONDS);
    if (blocked) expect(unit.position).toEqual(before);
    else expect(distance(before, unit.position)).toBeGreaterThan(0);
  });

  it('does not report refused nudges and reports clamped displacement rather than requested push', () => {
    const { state, units } = scene();
    delete state.controlFeelVersion;
    delete state.solidResourceVersion;
    delete state.movingSeparationVersion; // v15 clamps at .2, v16 allows movement in the current tile
    delete state.boardingSeparationVersion;
    delete state.meleeSpacingVersion;
    const pair = units.slice(0, 2);
    pair.forEach(e => { e.position = { x: .2, y: .2 }; });
    const grid = buildNavGrid(state);
    const events: { from: Readonly<Point>; to: Readonly<Point> }[] = [];
    setSeparationObserver((_s, event) => { events.push(event); });
    grid.blocked.fill(1);
    separateUnits(state, pair, grid, []);
    expect(events).toHaveLength(0);
    grid.blocked.fill(0);
    separateUnits(state, pair, grid, []);
    expect(events).toHaveLength(2);
    events.forEach((e, i) => {
      expect(e.from).toEqual({ x: .2, y: .2 });
      expect(e.to).toEqual(pair[i].position);
      expect(e.to.x).toBeGreaterThanOrEqual(.2);
      expect(e.to.y).toBeGreaterThanOrEqual(.2);
    });
  });

  it('reports flicker again after a quiet window with no activity changes', () => {
    const { state, unit } = scene();
    const audit = new MotionAuditor(state);
    const burst = () => {
      for (let i = 0; i < 6; i++) tick(audit, state, () => {
        unit.activity = unit.activity === 'idle' ? 'gathering' : 'idle';
      });
    };
    burst();
    expect(audit.report().counts.flicker).toBe(1);
    for (let i = 0; i < 20; i++) tick(audit, state);
    burst();
    expect(audit.report().counts.flicker).toBe(2);
  });

  it.each([false, true])('chase distinguishes v15 stationary attacks from legacy gliding (legacy=%s)', legacy => {
    const { state, unit, scout } = scene();
    delete state.controlFeelVersion;
    delete state.solidResourceVersion;
    delete state.movingSeparationVersion;
    delete state.boardingSeparationVersion;
    delete state.meleeSpacingVersion;
    unit.position = { x: 60.5, y: 60.5 }; scout.position = { x: 59.5, y: 60.5 };
    if (legacy) delete state.attackMotionVersion;
    applyCommand(state, { kind: 'order', player: 1, entityIds: [unit.id], target: { x: 100.5, y: 60.5 } });
    applyCommand(state, { kind: 'order', player: 2, entityIds: [scout.id], target: unit.position, targetId: unit.id });
    const audit = new MotionAuditor(state);
    for (let i = 0; i < 200 && !unit.dead; i++) audit.step();
    expect(audit.report().counts.unattributed).toBe(0);
    if (legacy) {
      expect(audit.report().nonTravelingByActivity.attacking).toBeGreaterThan(0);
      expect(audit.report().endingNontravelByActivity.attacking).toBeGreaterThan(0);
    } else {
      expect(audit.report().nonTravelingByActivity.attacking ?? 0).toBe(0);
      expect(audit.report().endingNontravelByActivity.attacking ?? 0).toBe(0);
      expect(unit.hp).toBeLessThan(unit.maxHp);
    }
  });

  it('excludes documented garrison entry/exit but not a teleport of a continuously present unit', () => {
    const { state, unit } = scene();
    const home = state.entities.find(e => e.kind === 'town-center' && e.owner === 1)!;
    unit.position = { x: home.position.x + 2.5, y: home.position.y };
    expect(applyCommand(state, { kind: 'order', player: 1, entityIds: [unit.id], target: home.position, targetId: home.id }).ok).toBe(true);
    const audit = new MotionAuditor(state);
    for (let i = 0; i < 200 && state.entities.includes(unit); i++) audit.step();
    expect(state.entities.includes(unit)).toBe(false);
    expect(audit.report().counts.unattributed).toBe(0);
    tick(audit, state, () => {
      expect(applyCommand(state, { kind: 'ungarrison', player: 1, buildingId: home.id }).ok).toBe(true);
    });
    expect(state.entities.includes(unit)).toBe(true);
    expect(audit.report().counts.unattributed).toBe(0);
    tick(audit, state, () => { unit.position.x += 10; });
    expect(audit.report().counts.unattributed).toBe(1);
  });

  it.each([15, 16, 17, 18])('attributes boarding/unloading exactly, retaining the boarding-tick shove only in v15 (v%s)', version => {
    const { state, passenger, carrier } = boardingScene();
    selectSeparation(state, version);
    const initial = { ...carrier.position };
    const audit = new MotionAuditor(state);
    const aboard: SeparationDisplacement[] = [];
    audit.beginTick();
    const observer = setSeparationObserver(undefined)!;
    setSeparationObserver((s, event) => {
      if (event.entityId === passenger.id) {
        expect(s.entities.some(e => e.id === passenger.id)).toBe(false);
        expect(carrier.garrison).toContain(passenger);
        expect(passenger.position).toEqual(event.to); // callback is AFTER the nudge commits
        aboard.push(event);
      }
      observer(s, event);
    });
    try { stepGame(state); audit.endTick(); } finally { audit.dispose(); }
    if (version === 15) {
      expect(aboard).toHaveLength(1);
      expect(distance(aboard[0].from, aboard[0].to)).toBeGreaterThan(0);
      expect(distance(initial, carrier.position)).toBeGreaterThan(0);
    } else {
      expect(aboard).toHaveLength(0);
      expect(carrier.position).toEqual(initial);
      expect(passenger.position).toEqual(initial);
    }
    expect(audit.report().counts['documented-teleport']).toBe(1);
    expect(audit.report().counts.unattributed).toBe(0);
    expect(audit.report().counts.separation).toBe(version === 15 ? 2 : 0);
    const carrierAfterBoarding = { ...carrier.position };
    const afterBoarding = audit.report().counts.separation;
    audit.step();
    expect(audit.report().counts.separation).toBe(afterBoarding); // already aboard at tick start: no repeat
    tick(audit, state, () => {
      expect(applyCommand(state, { kind: 'ungarrison', player: 1, buildingId: carrier.id }).ok).toBe(true);
    });
    expect(state.entities).toContain(passenger);
    expect(carrier.garrison).toBeUndefined();
    expect(audit.report().counts['documented-teleport']).toBe(2);
    expect(audit.report().counts.unattributed).toBe(0);
    audit.step();
    expect(audit.report().counts.unattributed).toBe(0);
    console.log(JSON.stringify({ reproduction: 'boarding-ram-separation', seed: 91, tick: 1,
      passengerId: passenger.id, carrierId: carrier.id, carrierStart: initial,
      carrierAfterBoarding, passengerNudge: aboard[0], carrierDisplacement: distance(initial, carrierAfterBoarding) }));
  });

  it.each([15, 16, 17, 18])('a building garrison blocks the boarding-tick nudge and excludes existing cargo on later ticks (v%s)', version => {
    const { state, unit, units } = scene();
    selectSeparation(state, version);
    const home = state.entities.find(e => e.kind === 'town-center' && e.owner === 1)!;
    for (const [i, passenger] of units.slice(0, 2).entries()) {
      passenger.position = { x: home.position.x + (i ? -1 : 1) * (home.radius + passenger.radius + .1), y: home.position.y };
      expect(applyCommand(state, { kind: 'order', player: 1, entityIds: [passenger.id],
        target: home.position, targetId: home.id }).ok).toBe(true);
    }
    const audit = new MotionAuditor(state);
    audit.step();
    expect(home.garrison).toContain(unit);
    expect(home.garrison).toContain(units[1]);
    expect(home.garrison).toHaveLength(2);
    expect(unit.position).toEqual(home.position);
    expect(units[1].position).toEqual(home.position);
    expect(audit.report().counts['documented-teleport']).toBe(2);
    expect(audit.report().counts.separation).toBe(0);
    const at = { ...unit.position };
    for (let i = 0; i < 3; i++) audit.step();
    expect(unit.position).toEqual(at);
    expect(audit.report().examples.separation.some(e => e.entityId === unit.id)).toBe(false);
    expect(audit.report().counts.unattributed).toBe(0);
  });

  it.each([15, 16, 17, 18].flatMap(version => ['locomotion', 'separation', 'both'].map(mode => ({ version, mode }))))(
    'a throwing $mode observer reports the first failure only AFTER an identical complete tick (v$version)', ({ mode, version }) => {
      const setup = () => {
        const f = scene();
        selectSeparation(f.state, version);
        f.units[1].position = { ...f.units[2].position };
        applyCommand(f.state, { kind: 'order', player: 1, entityIds: [f.unit.id], target: { x: 46.57, y: 41.53 } });
        return f.state;
      };
      const plain = setup(), observed = setup();
      stepGame(plain);
      const walkError = new Error('first walk failure'), separationError = new Error('separation failure');
      let walks = 0, nudges = 0, committed = true;
      if (mode !== 'separation') setLocomotionObserver((s, e) => {
        walks++; committed &&= distance(s.entities.find(u => u.id === e.entityId)!.position, e.to) === 0;
        throw walkError;
      });
      if (mode !== 'locomotion') setSeparationObserver((s, e) => {
        nudges++; committed &&= distance(s.entities.find(u => u.id === e.entityId)!.position, e.to) === 0;
        throw separationError;
      });
      let failure: unknown;
      try { stepGame(observed); } catch (error) { failure = error; }
      expect(failure).toBeInstanceOf(MotionObserverError);
      expect((failure as Error).cause).toBe(mode === 'separation' ? separationError : walkError);
      expect(committed).toBe(true);
      if (mode !== 'separation') expect(walks).toBeGreaterThan(0);
      if (mode !== 'locomotion') expect(nudges).toBe(2); // both pair displacements still execute
      expect(observed.tick).toBe(1);
      expect(checksumState(observed)).toBe(checksumState(plain));
      expect(synchronizationHash(observed)).toBe(synchronizationHash(plain));
      expect(canonicalSnapshot(observed)).toBe(canonicalSnapshot(plain));
      setLocomotionObserver(undefined); setSeparationObserver(undefined);
      stepGame(observed); stepGame(plain); // no leaked pending failure
      expect(checksumState(observed)).toBe(checksumState(plain));
    });

  it('defers farm observer exceptions until the full tick finishes', () => {
    const { state, unit } = scene();
    const farm: Entity = { id: state.nextId++, kind: 'farm', owner: 1, position: { ...unit.position },
      hp: 100, maxHp: 100, radius: FALLBACK_RULES.buildings.farm.radius, amount: 100,
      resourceKind: 'food', activity: 'idle', order: { kind: 'idle' } };
    state.entities.push(farm);
    unit.order = { kind: 'gather', targetId: farm.id }; unit.activity = 'gathering';
    unit.carrying = { kind: 'food', amount: 2 };
    const plain = structuredClone(state);
    stepGame(plain);
    let calls = 0;
    setLocomotionObserver(() => { calls++; throw undefined; });
    let failure: unknown;
    try { stepGame(state); } catch (error) { failure = error; }
    expect(calls).toBe(1);
    expect(failure).toBeInstanceOf(MotionObserverError);
    expect((failure as Error).cause).toBeUndefined();
    expect(checksumState(state)).toBe(checksumState(plain));
    expect(canonicalSnapshot(state)).toBe(canonicalSnapshot(plain));
  });

  it('boarding and unload observer failures do not interrupt tick or command completion', () => {
    const plain = boardingScene(), observed = boardingScene();
    stepGame(plain.state);
    const causes: string[] = [];
    let committed = true;
    setUnitTeleportObserver((s, event) => {
      causes.push(event.reason);
      const present = s.entities.some(e => e.id === event.entityId);
      committed &&= present === (event.reason !== 'board');
      committed &&= (observed.carrier.garrison?.includes(observed.passenger) ?? false) === (event.reason === 'board');
      throw new Error(`failed ${event.reason}`);
    });
    expect(() => stepGame(observed.state)).toThrow(MotionObserverError);
    expect(checksumState(observed.state)).toBe(checksumState(plain.state));
    const command = { kind: 'ungarrison' as const, player: 1 as const, buildingId: plain.carrier.id };
    expect(() => applyCommand(observed.state, command)).toThrow(MotionObserverError);
    setUnitTeleportObserver(undefined);
    expect(applyCommand(plain.state, command).ok).toBe(true);
    expect(causes).toEqual(['board', 'unload']);
    expect(committed).toBe(true);
    expect(checksumState(observed.state)).toBe(checksumState(plain.state));
    expect(observed.carrier.garrison).toBeUndefined();
  });

  it.each([15, 16, 17, 18])('a standalone separation reports failure only after every nudge has committed (v%s)', version => {
    const plain = scene(), observed = scene();
    for (const f of [plain, observed]) {
      selectSeparation(f.state, version);
      f.units.forEach(u => { u.position = { x: 50.5, y: 50.5 }; });
    }
    const separate = ({ state, units }: ReturnType<typeof scene>) =>
      separateUnits(state, units, buildNavGrid(state), units.map(u => ({ ...u.position })));
    separate(plain);
    let calls = 0;
    setSeparationObserver(() => { calls++; throw new Error('standalone separation'); });
    expect(() => separate(observed)).toThrow(MotionObserverError);
    expect(calls).toBeGreaterThan(2);
    expect(checksumState(observed.state)).toBe(checksumState(plain.state));
  });

  it.each(['winner', 'draw'] as const)('the actual CLI loop stops on %s and records the reached tick', ending => {
    const { state } = scene();
    let calls = 0;
    const report = runAuditedMatch(state, 100, s => {
      calls++;
      if (calls > 4) throw new Error('CLI loop continued after match end');
      if (s.tick === 3) {
        if (ending === 'winner') s.winner = 1;
        else s.draw = true;
      }
    });
    expect(state.tick).toBe(3);
    expect(report.observedTicks).toBe(3);
    expect(calls).toBe(4);
    expect(runAuditedMatch(state, 100).observedTicks).toBe(0);
  });

  it('restores previously installed observers and isolates other game states', () => {
    const { state } = scene(), other = scene();
    const motion = () => {}, separation = () => {}, teleport = () => {};
    setLocomotionObserver(motion); setSeparationObserver(separation); setUnitTeleportObserver(teleport);
    const audit = new MotionAuditor(state);
    tick(audit, state, () => {
      separateUnits(other.state, other.units, buildNavGrid(other.state), other.units.map(u => ({ ...u.position })));
    });
    expect(audit.report().counts.separation).toBe(0);
    expect(setLocomotionObserver(undefined)).toBe(motion);
    expect(setSeparationObserver(undefined)).toBe(separation);
    expect(setUnitTeleportObserver(undefined)).toBe(teleport);
  });

  it.each([15, 16, 17, 18])('observers change neither checksums, synchronization hashes nor snapshots (v%s)', version => {
    const run = (enabled: boolean) => {
      const { state, units, unit } = scene();
      selectSeparation(state, version);
      units[1].position = { ...units[2].position };
      applyCommand(state, { kind: 'order', player: 1, entityIds: [unit.id], target: { x: 46.57, y: 41.53 } });
      let walks = 0, nudges = 0;
      if (enabled) {
        setLocomotionObserver(() => { walks++; }); setSeparationObserver(() => { nudges++; });
        setUnitTeleportObserver(() => {});
      }
      const hashes: string[] = [];
      try {
        for (let i = 0; i < 60; i++) {
          stepGame(state);
          hashes.push(checksumState(state), synchronizationHash(state));
        }
        return { hashes, snapshot: canonicalSnapshot(state), walks, nudges };
      } finally { setLocomotionObserver(undefined); setSeparationObserver(undefined); setUnitTeleportObserver(undefined); }
    };
    const plain = run(false), observed = run(true);
    expect(observed.walks).toBeGreaterThan(0); expect(observed.nudges).toBeGreaterThan(0);
    expect(observed.hashes).toEqual(plain.hashes);
    expect(observed.snapshot).toBe(plain.snapshot);
  });

  it.each([[frozen, 16], [frozen15, 12], [frozen16, 12]] as const)('preserves the frozen recording and all replay checksums with observers on/off ($version)', (fixture, count) => {
    const record = fixture as MatchRecord, wire = JSON.stringify(record);
    const run = (enabled: boolean) => {
      const hashes: string[] = [];
      let walks = 0, nudges = 0;
      if (enabled) {
        setLocomotionObserver(() => { walks++; }); setSeparationObserver(() => { nudges++; });
        setUnitTeleportObserver(() => {});
      }
      try {
        const result = replayRecord(record, undefined, state => {
          if (record.checksums.some(c => c.tick === state.tick)) hashes.push(checksumState(state));
        });
        return { result, hashes, walks, nudges };
      } finally { setLocomotionObserver(undefined); setSeparationObserver(undefined); setUnitTeleportObserver(undefined); }
    };
    const plain = run(false), observed = run(true);
    expect(plain.result).toEqual({ ok: true, checked: count });
    expect(observed.result).toEqual(plain.result);
    expect(observed.hashes).toEqual(plain.hashes);
    expect(observed.hashes).toEqual(record.checksums.map(c => c.hash));
    expect(observed.walks).toBeGreaterThan(0);
    expect(JSON.stringify(record)).toBe(wire);
  });
});
