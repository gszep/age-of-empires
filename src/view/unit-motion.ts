import { TICK_SECONDS, type UnitRules } from '../sim/data';
import { seatValue } from '../sim/army-teams';
import { rulesForPlayer } from '../sim/civilizations';
import { unitRulesForEntity } from '../sim/rules';
import type { DeepReadonly, Entity, Point, ReadonlyGameState, UnitKind } from '../sim/types';

const EPSILON = 1e-6; // tiles; suppress separation roundoff, not subpixel walking
const TURN_RATE = 4 * Math.PI; // chosen, not measured (#381)
const TRAVEL_CONE = Math.PI / 16;
const MAX_COLD_SECONDS = .25;
const MAX_COLD_TILES = 1 / 3;

/** Shared samples lie between the previous and current applied ticks. Spend
 * fractional frame time inside that interval, but advance the lower endpoint
 * with actual playback (including accelerated drains and multi-tick frames). */
export function sharedMotionTime(previous: number, tick: number, elapsedGameSeconds: number): number {
  return Math.min(tick * TICK_SECONDS, Math.max((tick - 1) * TICK_SECONDS, previous + elapsedGameSeconds));
}

export function isLocomotion(animation: string | undefined): boolean {
  return animation === 'walk' || animation === 'carry';
}

/** Feed consecutive *drawn* anchors and complete poses for one unit. Reset the
 * sequence on disappearance, or mark a discontinuity (snapshot, unload, etc.). */
export class SlideCounter {
  count = 0;
  private x = NaN;
  private y = NaN;

  observe(at: Point, pose: string | undefined, snap = false): void {
    if (!snap && !isLocomotion(pose) && Math.hypot(at.x - this.x, at.y - this.y) > EPSILON) this.count++;
    this.x = at.x;
    this.y = at.y;
  }
}

/** One per live view, never serialized. Input is the existing (possibly
 * interpolated) sample. All consumers read the same committed world anchor. */
export class UnitMotion {
  readonly position = { x: 0, y: 0 };
  readonly previous = { x: 0, y: 0 };
  state?: ReadonlyGameState;
  snapped = false;
  translating = false;
  /** Slewed orientation used by every rendered layer and sound direction.
   * Distinct from the instantaneous heading of the path (EntityView.facing). */
  displayFacing = 0;
  private time = 0;
  private tick = -1;
  private simX = 0;
  private simY = 0;
  private fromFacing = 0;
  private fromDisplayFacing = 0;
  private poseFacing = 0;
  private dt = 0;
  private coldSince?: number;
  private lag = false;
  private ordinaryStep = false;
  private snapTick = -1;
  private releaseTick = -1;
  private cooldown = 0;
  private kind?: Entity['kind'];
  private researched = -1;
  private rules?: DeepReadonly<UnitRules>;

  // Resolve research on changes, not on every render (resolution can clone
  // attack and armour tables). Approach and crew bonuses are live, as in moveAlong.
  private speed(state: ReadonlyGameState, entity: Entity): number {
    const researched = entity.owner ? seatValue(state.players, entity.owner).researched.length : 0;
    if (state !== this.state || this.kind !== entity.kind || this.researched !== researched) {
      this.kind = entity.kind;
      this.researched = researched;
      this.rules = unitRulesForEntity(state, entity);
    }
    const rules = this.rules;
    if (!rules) return 0; // art-only fixture without a matching unit definition
    let speed = rules.speed;
    if (rules.attackApproach && entity.order.kind === 'attack' && entity.attackApproachTarget === entity.order.targetId) {
      speed *= rules.attackApproach.speedMultiplier;
    }
    if (rules.infantryCrew && entity.garrison) {
      for (const unit of entity.garrison) {
        const crew = unit.convertedRules ?? rulesForPlayer(state, unit.owner).units[unit.kind as UnitKind];
        if (!unit.dead && crew.datClass === 6) speed += rules.infantryCrew.speed;
      }
    }
    return speed;
  }

  update(state: ReadonlyGameState, entity: Entity, sample: Point, time: number, facing: number): number {
    const dt = time - this.time;
    const ticks = state.tick - this.tick;
    const speed = this.speed(state, entity);
    const step = Math.hypot(entity.position.x - this.simX, entity.position.y - this.simY);
    // Embarking removes the unit (and hence its view); landing starts a fresh
    // track. Also handle a whole embark/disembark between two renders.
    this.snapped = this.state !== state || ticks < 0 || dt < 0
      || step > 1 + speed * Math.max(dt, ticks * TICK_SECONDS);
    // Death and deployed forms have no travel pose. Correct once to the
    // authoritative anchor, never across the shared interpolation samples.
    if (state.attackMotionVersion && (entity.dead || entity.unpacked || speed <= 0)) {
      sample = entity.position;
      if (this.position.x !== sample.x || this.position.y !== sample.y) this.snapped = true;
    }
    if (this.snapped) {
      this.snapTick = state.tick;
      this.coldSince = undefined;
    }
    if (ticks !== 0 || step !== 0) this.ordinaryStep = step <= speed * ticks * TICK_SECONDS + EPSILON;
    // Do not interpolate back through the previous map/carrier after a snap.
    if (state.tick === this.snapTick && state.attackMotionVersion) sample = entity.position;
    // Never spend the release tick finishing a correction. Draw the swing at
    // its current anchor on the authoritative clock, then resume catching up.
    const cooldown = entity.attackCooldown ?? 0;
    if (this.snapped) this.releaseTick = -1;
    else if (entity.activity === 'attacking' && cooldown > this.cooldown) this.releaseTick = state.tick;
    this.cooldown = cooldown;
    this.state = state;
    this.tick = state.tick;
    this.time = time;
    this.simX = entity.position.x;
    this.simY = entity.position.y;
    const p = this.position;
    this.previous.x = p.x;
    this.previous.y = p.y;
    this.fromFacing = facing;
    this.fromDisplayFacing = this.displayFacing;
    this.dt = dt;
    this.translating = false;
    const dx = sample.x - p.x, dy = sample.y - p.y;
    const distance = Math.hypot(dx, dy);
    if (this.snapped || !state.attackMotionVersion) {
      p.x = sample.x;
      p.y = sample.y;
    } else if (!entity.dead && state.tick !== this.releaseTick && distance > EPSILON) {
      // A discrete solo tick or an interpolated shared tick can cross a
      // frame boundary in less than 50 ms. Don't re-time an ordinary step.
      const ordinary = !this.lag && this.ordinaryStep;
      const budget = speed * (this.coldSince === undefined ? dt : Math.min(2 * TICK_SECONDS, time - this.coldSince));
      const catchUp = distance > 2 * speed * TICK_SECONDS || (this.lag && this.ordinaryStep && step > EPSILON);
      const limit = budget * (catchUp ? 2 : 1);
      if (ordinary || distance <= limit + EPSILON) {
        p.x = sample.x;
        p.y = sample.y;
      } else {
        p.x += dx * limit / distance;
        p.y += dy * limit / distance;
      }
    }
    this.lag = Math.hypot(p.x - sample.x, p.y - sample.y) > EPSILON;
    this.translating = !this.snapped && (p.x !== this.previous.x || p.y !== this.previous.y);
    let desired = facing;
    if (this.translating) desired = Math.atan2(dy, dx);
    if ((!this.translating || !state.attackMotionVersion) && 'targetId' in entity.order
      && (entity.activity === 'attacking' || entity.activity === 'gathering'
        || entity.activity === 'building' || entity.activity === 'repairing')) {
      for (const target of state.entities) {
        if (target.id !== entity.order.targetId) continue;
        desired = Math.atan2(target.position.y - p.y, target.position.x - p.x);
        break;
      }
    }
    if (this.snapped || !state.attackMotionVersion) this.displayFacing = desired;
    else if (desired !== this.displayFacing) {
      const difference = desired - this.displayFacing;
      const delta = Math.atan2(Math.sin(difference), Math.cos(difference));
      const turn = TURN_RATE * dt;
      // Large course changes beat the turn limiter: do not take a step
      // backwards or sideways while rotating toward the new heading.
      this.displayFacing = Math.abs(delta) <= turn || (this.translating && Math.abs(delta) > TRAVEL_CONE)
        ? desired : this.displayFacing + Math.sign(delta) * turn;
    }
    return desired;
  }

  /** No usable walk: skip interpolation for the rest of this tick, too. */
  snapTo(at: Point): void {
    this.position.x = at.x;
    this.position.y = at.y;
    this.snapped = true;
    this.snapTick = this.tick;
    this.translating = this.lag = false;
    this.coldSince = undefined;
  }

  canRetainWalk(heading: number): boolean {
    return Math.cos(this.poseFacing - heading) >= Math.cos(TRAVEL_CONE);
  }

  /** Bound the wait from the last committed pose, not the last simulation
   * sample. A series of perfectly ordinary steps can leave that pose behind. */
  hold(authoritative: Point): number {
    this.coldSince ??= this.time - this.dt;
    this.displayFacing = this.fromDisplayFacing;
    if (this.time - this.coldSince >= MAX_COLD_SECONDS - 1e-9
      || Math.hypot(authoritative.x - this.previous.x, authoritative.y - this.previous.y) > MAX_COLD_TILES) {
      this.snapTo(authoritative);
    } else {
      this.position.x = this.previous.x;
      this.position.y = this.previous.y;
      this.translating = false;
      this.lag = true;
    }
    return this.fromFacing;
  }

  commit(newPose = true): void {
    if (newPose) this.poseFacing = this.displayFacing;
    this.coldSince = undefined;
  }
}
