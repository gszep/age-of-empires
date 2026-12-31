/**
 * #381 exact motion attribution. No position/overlap heuristic assigns a cause.
 * Engine events partition committed displacement; gaps in their ordered chains
 * are unattributed. A unit can receive several differently caused steps in a tick.
 * Activity diagnostics are annotations, NOT additional displacement classes.
 */
import { isUnit, TICK_SECONDS } from './data';
import {
  setLocomotionObserver, setUnitTeleportObserver, stepGame,
  type LocomotionObserver, type LocomotionStep, type UnitTeleport, type UnitTeleportObserver,
} from './game';
import { entitiesWithGarrison } from './garrison';
import { setSeparationObserver, type SeparationObserver, type SeparationDisplacement } from './nav';
import { matchOver } from './regicide';
import { unitRulesForEntity } from './rules';
import type { Activity, Entity, GameState, Point } from './types';

export const MOTION_CLASSES = [
  'locomotion-within-budget', 'locomotion-above-budget', 'separation', 'unattributed', 'documented-teleport',
  'non-traveling-locomotion', 'locomotion-ending-nontravel', 'stuck-walk', 'co-location', 'flicker',
] as const;
export type MotionClass = typeof MOTION_CLASSES[number];
export const MOTION_AUDIT_THRESHOLDS = {
  epsilon: 1e-9, stuckZero: 1e-9, stuckTicks: 40, coLocationTicks: 20,
  flickerWindow: 20, flickerChanges: 6, exampleLimit: 5,
} as const;
export const MOTION_CLASSIFICATION = {
  displacement: 'Mutually exclusive PER APPLIED STEP, not per unit/tick: engine locomotion '
    + 'within its reported budget; engine locomotion above that budget; engine separation; '
    + 'explicit lifecycle teleport; otherwise an unattributed gap in the ordered position chain. No traveling exemption. '
    + 'No overlap or endpoint-activity inference assigns displacement cause. Zero-length motion steps are not counted; '
    + 'documented-teleport counts lifecycle events even if their positions are equal.',
  separation: 'Each nonzero accepted nudge is counted, including intermediate contacts and '
    + 'cancelling pushes. separationAboveWalkingStep is a subset, not an additional class. '
    + 'Its reference is ordinary moveAlong walking speed (effective rules.speed plus live infantry '
    + 'crew speed) times TICK_SECONDS; it is not an attack-approach budget.',
  activity: 'Orthogonal annotations, not extra displacement: non-traveling-locomotion counts a '
    + 'unit/tick with non-traveling start, end AND all locomotion-event activities. These are sampled '
    + 'activity labels, not proof that no intervening assignment occurred. locomotion-ending-nontravel '
    + 'counts ALL locomotion ticks ending non-traveling, including normal arrivals; its per-activity '
    + 'breakdown preserves moving-to-attacking transitions rather than silently exempting them. '
    + 'Neither annotation alone proves a visual glitch.',
  teleports: 'Boarding, ungarrison/transport unloading and wall unloading are explicit committed engine '
    + 'events (game.ts updateGarrisoner/ungarrisonAll/updateWallUnloader), included in position chains even '
    + 'if the passenger subsequently receives separation while off-map. New production has no previous '
    + 'position; removed/dead entities have no final on-map position. No blanket distance exemption for '
    + 'continuously present units. All reported separation remains counted, including the boarding-tick '
    + 'engine defect where an already-garrisoned passenger remains in the movable list.',
  temporal: 'stuck-walk: 40 consecutive end-traveling ticks with no displacement or nonzero '
    + 'engine step. co-location: same-owner traveling pair at exactly equal positions for 20 '
    + 'consecutive ticks. flicker: six end-activity changes in a rolling 20 ticks; rearms once '
    + 'below threshold, even if the quiet interval contains no changes. The legacy key flicker measures '
    + 'activity-change episodes, NOT proven on-screen flicker. These overlap displacement classes.',
};

export interface MotionExample {
  tick: number; entityId: number; kind: string; owner: number;
  activity: Activity; order: string; displacement: number; position: Point; detail: string;
}
export interface MotionAuditReport {
  counts: Record<MotionClass, number>;
  examples: Record<MotionClass, MotionExample[]>;
  separationAboveWalkingStep: number;
  nonTravelingByActivity: Partial<Record<Activity, number>>;
  endingNontravelByActivity: Partial<Record<Activity, number>>;
  observedTicks: number; observedUnits: number;
}
export const motionCounts = (): Record<MotionClass, number> =>
  Object.fromEntries(MOTION_CLASSES.map(key => [key, 0])) as Record<MotionClass, number>;
export const motionExamples = (): Record<MotionClass, MotionExample[]> =>
  Object.fromEntries(MOTION_CLASSES.map(key => [key, []])) as unknown as Record<MotionClass, MotionExample[]>;
const traveling = (activity: Activity) => activity === 'moving' || activity === 'carrying';
const gap = (a: Readonly<Point>, b: Readonly<Point>) => Math.hypot(a.x - b.x, a.y - b.y);
interface UnitTick {
  id: number; kind: string; owner: number; position: Point; activity: Activity; order: string;
}
const snapshot = (e: Entity): UnitTick => ({
  id: e.id, kind: e.kind, owner: e.owner, position: { ...e.position }, activity: e.activity, order: e.order.kind,
});
interface Step {
  cause: 'locomotion' | 'separation' | 'teleport'; event: SeparationDisplacement; unit: UnitTick; budget: number;
}
let activeAuditor: MotionAuditor | undefined;

/** Passive, synchronous capture scoped to beginTick/endTick, restored even if stepGame throws. */
export class MotionAuditor {
  private before = new Map<number, UnitTick>();
  private steps: Step[] = [];
  private previousLocomotion: LocomotionObserver | undefined;
  private previousSeparation: SeparationObserver | undefined;
  private previousTeleport: UnitTeleportObserver | undefined;
  private readonly counts = motionCounts();
  private readonly examples = motionExamples();
  private separationAboveWalkingStep = 0;
  private readonly nonTravelingByActivity: Partial<Record<Activity, number>> = {};
  private readonly endingNontravelByActivity: Partial<Record<Activity, number>> = {};
  private readonly seen = new Set<number>();
  private readonly stuckRuns = new Map<number, number>();
  private readonly coRuns = new Map<string, number>();
  private readonly previousActivity = new Map<number, Activity>();
  private readonly flickerChanges = new Map<number, number[]>();
  private readonly flickerArmed = new Set<number>();
  private observedTicks = 0;

  constructor(private readonly state: GameState) {}

  step(): void {
    this.beginTick();
    try { stepGame(this.state); this.endTick(); }
    finally { this.dispose(); }
  }

  beginTick(): void {
    if (activeAuditor) throw new Error('MotionAuditor capture already active');
    this.before = new Map(this.state.entities.filter(e => !e.dead && isUnit(e.kind))
      .map(e => [e.id, snapshot(e)]));
    const entities = new Map([...entitiesWithGarrison(this.state.entities)].map(e => [e.id, e]));
    this.steps = [];
    const capture = (cause: Step['cause'], state: Readonly<GameState>, event: SeparationDisplacement, budget?: number) => {
      if (state !== this.state) return;
      const entity = entities.get(event.entityId) ?? state.entities.find(e => e.id === event.entityId);
      if (!entity || !isUnit(entity.kind)) return;
      if (budget === undefined) {
        const rules = unitRulesForEntity(this.state, entity);
        const crew = entity.garrison?.filter(e => !e.dead && unitRulesForEntity(this.state, e).datClass === 6).length ?? 0;
        budget = (rules.speed + crew * (rules.infantryCrew?.speed ?? 0)) * TICK_SECONDS;
      }
      const unit = snapshot(entity);
      unit.position = { ...event.to };
      if (cause === 'locomotion') unit.activity = (event as LocomotionStep).activity;
      this.steps.push({ cause, event, unit, budget });
    };
    this.previousLocomotion = setLocomotionObserver((state, event) => capture('locomotion', state, event, event.budget));
    this.previousSeparation = setSeparationObserver((state, event) => capture('separation', state, event));
    this.previousTeleport = setUnitTeleportObserver((state, event) => capture('teleport', state, event, 0));
    activeAuditor = this;
  }

  /** Cancel capture without adding observations (also useful in test finally blocks). */
  dispose(): void {
    if (activeAuditor !== this) return;
    setLocomotionObserver(this.previousLocomotion);
    setSeparationObserver(this.previousSeparation);
    setUnitTeleportObserver(this.previousTeleport);
    activeAuditor = undefined;
  }

  endTick(): void {
    if (activeAuditor !== this) throw new Error('MotionAuditor has no active tick');
    this.dispose();
    const after = new Map(this.state.entities.filter(e => !e.dead && isUnit(e.kind))
      .map(e => [e.id, snapshot(e)]));
    const cursor = new Map([...this.before].map(([id, unit]) => [id, unit.position]));
    const moved = new Set<number>();
    const walking = new Map<number, Step[]>();
    const unexplained = (unit: UnitTick, from: Readonly<Point>, to: Readonly<Point>) => {
      const distance = gap(from, to);
      if (distance <= MOTION_AUDIT_THRESHOLDS.epsilon) return;
      moved.add(unit.id);
      this.record('unattributed', unit, distance, `unreported position-chain gap from ${from.x},${from.y} to ${to.x},${to.y}`);
    };
    for (const step of this.steps) {
      const { unit, event, budget, cause } = step;
      this.seen.add(unit.id);
      const from = cursor.get(unit.id);
      if (from) unexplained(unit, from, event.from);
      cursor.set(unit.id, { ...event.to });
      const distance = gap(event.from, event.to);
      if (cause === 'teleport') {
        const teleport = event as UnitTeleport;
        this.record('documented-teleport', unit, distance, `${teleport.reason} carrier ${teleport.carrierId}`);
        moved.add(unit.id);
        continue;
      }
      if (distance === 0) continue;
      moved.add(unit.id);
      if (cause === 'separation') {
        this.record('separation', unit, distance, `accepted nudge; ordinary walking step ${budget}`);
        if (distance > budget + MOTION_AUDIT_THRESHOLDS.epsilon) this.separationAboveWalkingStep++;
      } else {
        this.record(distance <= budget + MOTION_AUDIT_THRESHOLDS.epsilon
          ? 'locomotion-within-budget' : 'locomotion-above-budget', unit, distance, `engine step budget ${budget}`);
        const steps = walking.get(unit.id) ?? [];
        steps.push(step); walking.set(unit.id, steps);
      }
    }
    const groups = new Map<string, UnitTick[]>();
    for (const unit of after.values()) {
      this.seen.add(unit.id);
      const prior = this.before.get(unit.id), from = cursor.get(unit.id);
      // New arrivals have no before-position. Existing units never get a distance exemption.
      if (from) unexplained(unit, from, unit.position);
      const steps = walking.get(unit.id);
      if (steps?.length && !traveling(unit.activity)) {
        const distance = steps.reduce((sum, s) => sum + gap(s.event.from, s.event.to), 0);
        this.record('locomotion-ending-nontravel', unit, distance, `locomotion ending ${unit.activity}; includes legitimate arrivals`);
        this.endingNontravelByActivity[unit.activity] = (this.endingNontravelByActivity[unit.activity] ?? 0) + 1;
        if (prior && !traveling(prior.activity) && steps.every(s => !traveling(s.unit.activity))) {
          this.record('non-traveling-locomotion', unit, distance, `non-traveling at start (${prior.activity}), all steps, and end`);
          this.nonTravelingByActivity[unit.activity] = (this.nonTravelingByActivity[unit.activity] ?? 0) + 1;
        }
      }
      if (prior && traveling(unit.activity) && !moved.has(unit.id)
        && gap(prior.position, unit.position) <= MOTION_AUDIT_THRESHOLDS.stuckZero) {
        const run = (this.stuckRuns.get(unit.id) ?? 0) + 1;
        this.stuckRuns.set(unit.id, run);
        if (run === MOTION_AUDIT_THRESHOLDS.stuckTicks) this.record('stuck-walk', unit, 0, `${run} consecutive zero-motion traveling ticks`);
      } else this.stuckRuns.delete(unit.id);
      const previous = this.previousActivity.get(unit.id) ?? prior?.activity;
      const changes = this.flickerChanges.get(unit.id) ?? [];
      if (previous !== undefined && previous !== unit.activity) changes.push(this.state.tick);
      while (changes.length && changes[0] <= this.state.tick - MOTION_AUDIT_THRESHOLDS.flickerWindow) changes.shift();
      this.flickerChanges.set(unit.id, changes);
      if (changes.length >= MOTION_AUDIT_THRESHOLDS.flickerChanges) {
        if (!this.flickerArmed.has(unit.id)) this.record('flicker', unit, 0, `${changes.length} activity changes within 20 ticks`);
        this.flickerArmed.add(unit.id);
      } else this.flickerArmed.delete(unit.id);
      this.previousActivity.set(unit.id, unit.activity);
      if (traveling(unit.activity)) {
        const key = `${unit.owner}|${unit.position.x}|${unit.position.y}`;
        const group = groups.get(key) ?? [];
        group.push(unit); groups.set(key, group);
      }
    }
    const colocated = new Set<string>();
    for (const group of groups.values()) {
      for (let i = 0; i < group.length; i++) for (let j = i + 1; j < group.length; j++) {
        const a = group[i], b = group[j];
        const key = `${a.owner}|${Math.min(a.id, b.id)}|${Math.max(a.id, b.id)}`;
        colocated.add(key);
        const run = (this.coRuns.get(key) ?? 0) + 1;
        this.coRuns.set(key, run);
        if (run === MOTION_AUDIT_THRESHOLDS.coLocationTicks) this.record('co-location', a, 0, `with unit ${b.id} for ${run} consecutive ticks`);
      }
    }
    for (const key of this.coRuns.keys()) if (!colocated.has(key)) this.coRuns.delete(key);
    for (const id of this.previousActivity.keys()) if (!after.has(id)) {
      this.previousActivity.delete(id); this.flickerChanges.delete(id);
      this.flickerArmed.delete(id); this.stuckRuns.delete(id);
    }
    this.observedTicks++;
  }

  report(): MotionAuditReport {
    return {
      counts: { ...this.counts },
      examples: Object.fromEntries(MOTION_CLASSES.map(key => [key,
        this.examples[key].map(e => ({ ...e, position: { ...e.position } })),
      ])) as Record<MotionClass, MotionExample[]>,
      separationAboveWalkingStep: this.separationAboveWalkingStep,
      nonTravelingByActivity: { ...this.nonTravelingByActivity },
      endingNontravelByActivity: { ...this.endingNontravelByActivity },
      observedTicks: this.observedTicks, observedUnits: this.seen.size,
    };
  }

  private record(cls: MotionClass, unit: UnitTick, displacement: number, detail: string): void {
    this.counts[cls]++;
    if (this.examples[cls].length < MOTION_AUDIT_THRESHOLDS.exampleLimit) this.examples[cls].push({
      tick: this.state.tick, entityId: unit.id, kind: unit.kind, owner: unit.owner,
      activity: unit.activity, order: unit.order, displacement, position: { ...unit.position }, detail,
    });
  }
}

/** The CLI's actual run loop; bounded even when victory freezes stepGame's clock. */
export function runAuditedMatch(state: GameState, ticks: number, beforeStep?: (state: GameState) => void): MotionAuditReport {
  const auditor = new MotionAuditor(state);
  while (state.tick < ticks && !matchOver(state)) {
    beforeStep?.(state);
    if (matchOver(state)) break;
    const tick = state.tick;
    auditor.step();
    if (state.tick <= tick) throw new Error(`Simulation did not advance from tick ${tick}`);
  }
  return auditor.report();
}
