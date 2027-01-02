import { isUnit } from './data';
import { isGateKind } from './buildings';
import { sameSide } from './army-teams';
import { rulesForPlayer } from './civilizations';
import { getSpatialEntities } from './visibility';
import type { Entity, GameState } from './types';

/** Inferred approach range, retained from the former presentation rule. */
export const GATE_OPEN_RANGE = 2.5;

function resolveGate(
  state: GameState,
  gate: Entity,
  candidates: readonly Entity[],
  filterUnits: boolean,
): void {
  if (gate.buildProgress !== undefined || gate.hp <= 0 || gate.gateLocked) {
    gate.gateState = 'closed';
    return;
  }
  const fp = gate.footprint;
  const halfX = fp ? fp.x : gate.radius;
  const halfY = fp ? fp.y : gate.radius;
  const gateOwner = gate.owner;
  const rules = gate.convertedBuildingRules
    ?? rulesForPlayer(state, gateOwner).buildings[gate.kind as keyof typeof state.rules.buildings];
  const opening = rules.gateOpening ?? (halfX >= halfY ? halfX : halfY);
  const doorX = halfX > halfY ? opening : halfX;
  const doorY = halfX > halfY ? halfY : opening;
  const gx = gate.position.x;
  const gy = gate.position.y;
  let friendly = false;
  for (let i = 0, len = candidates.length; i < len; i++) {
    const unit = candidates[i];
    if (filterUnits && (unit.dead || unit.hp <= 0 || !isUnit(unit.kind))) continue;
    const dx = Math.abs(unit.position.x - gx);
    const dy = Math.abs(unit.position.y - gy);
    if (gateOwner !== 0 && sameSide(state, unit.owner, gateOwner)) {
      if (!friendly && dx <= GATE_OPEN_RANGE && dy <= GATE_OPEN_RANGE) friendly = true;
    } else if (unit.owner !== 0 && dx < doorX + unit.radius && dy < doorY + unit.radius) {
      gate.gateState = 'blocked';
      return;
    }
  }
  gate.gateState = friendly ? 'open' : 'closed';
}

/** Resolve all gates before movement, independently of entity iteration order.
 * DAT closed/open transforms change obstruction for everybody. Enemy contact
 * with the doorway takes precedence over friendly approach (#133). The contact
 * boundary and instantaneous tick transition remain inferred engine semantics.
 */
export function updateGates(state: GameState): void {
  // Gates and units are never Gaia resources, so scanning nonResRefs skips tens
  // of thousands of static trees/mines while remaining 100% order-independent.
  const nonRes = getSpatialEntities(state).nonResRefs;
  const nLen = nonRes.length;
  let firstGate: Entity | undefined;
  let gates: Entity[] | undefined;
  for (let i = 0; i < nLen; i++) {
    const e = nonRes[i];
    if (!e.dead && isGateKind(e.kind)) {
      if (firstGate === undefined) {
        firstGate = e;
      } else {
        if (gates === undefined) gates = [firstGate];
        gates.push(e);
      }
    }
  }
  if (firstGate === undefined) return;
  if (gates === undefined) {
    resolveGate(state, firstGate, nonRes, true);
    return;
  }
  const units: Entity[] = [];
  for (let i = 0; i < nLen; i++) {
    const e = nonRes[i];
    if (!e.dead && e.hp > 0 && isUnit(e.kind)) units.push(e);
  }
  for (let i = 0, gLen = gates.length; i < gLen; i++) {
    resolveGate(state, gates[i], units, false);
  }
}
