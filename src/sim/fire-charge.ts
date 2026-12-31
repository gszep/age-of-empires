import { isBuilding, isUnit, TICK_SECONDS, TICKS_PER_SECOND } from './data';
import { unitRulesForEntity } from './rules';
import { hostileTarget, seatValue } from './army-teams';
import type { Entity, GameState, Point, Projectile } from './types';

/** Replay initialization only. Marker-less snapshots already select this policy. */
export function useLegacySiphons(state: GameState): void {
  delete state.siphonsVersion;
}

export function fireChargeOf(state: GameState, unit: Entity) {
  if (!isUnit(unit.kind)) return;
  const charge = unitRulesForEntity(state, unit).fireCharge;
  return charge && charge.type === 6 && charge.event === 0 && charge.target === 64 && charge.maximum >= 1 ? charge : undefined;
}

export function rechargeFireCharge(state: GameState, unit: Entity): void {
  if (unit.charge === undefined) return;
  const rules = fireChargeOf(state, unit);
  if (rules) unit.charge = Math.min(rules.maximum, unit.charge + rules.rechargePerSecond * TICK_SECONDS);
}

/** Inferred bounded policy: an extra aimed projectile on a ready normal swing. */
export function releaseFireCharge(state: GameState, unit: Entity, target: Entity, aim: Point): void {
  if (unit.owner !== 0) seatValue(state.players, unit.owner);
  const rules = fireChargeOf(state, unit);
  // Native #242: a researched Fire Ship keeps charge while damaging a Dock,
  // but spends it against a Transport. Use the generic building category, not
  // a Dock exception or a guessed decoding of charge-target64/task133 flags.
  // This is confined to the Siphons tuple accepted by fireChargeOf above.
  // Pre-v7 recordings/marker-less snapshots retain the old building projectile
  // and charge expenditure, including subsequent recharges and releases.
  if (!rules || (state.siphonsVersion === 1 && isBuilding(target.kind))
    || unit.owner === 0 || !hostileTarget(state, unit.owner, target.owner)
    || (unit.charge ?? rules.maximum) + 1e-9 < 1) return;
  const shot = rules.projectile;
  unit.charge = Math.max(0, (unit.charge ?? rules.maximum) - 1);
  state.projectiles.push({ id: state.nextId++, owner: unit.owner, shooterId: unit.id, targetId: target.id,
    origin: { ...unit.position }, position: { ...unit.position }, aim: { ...aim }, launchHeight: 0,
    speed: shot.speed, art: 'fire-charge', attacks: shot.attacks.map(a => ({ ...a })),
    blastRadius: shot.radius, blastAttackLevel: shot.level,
    impactEffect: shot.impactEffect, impactSeconds: shot.impactSeconds });
}

/** Keep the owned impact flipbook on the simulation clock; never hit twice. */
export function beginProjectileImpact(projectile: Projectile, at: Point): boolean {
  if (!projectile.impactEffect) return false;
  const ticks = Math.max(1, Math.round((projectile.impactSeconds ?? 0) * TICKS_PER_SECOND));
  projectile.position = { ...at }; projectile.aim = { ...at };
  projectile.impact = { effect: projectile.impactEffect, remainingTicks: ticks, totalTicks: ticks };
  return true;
}
