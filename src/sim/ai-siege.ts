/** Observation-only finishing policy adapted from Promisory/finaling.per:
 * ten military units, known enemy buildings, and the lower four-trebuchet cap.
 * DAT331 costs200W/200G at Castle82; its default castle costs650S. Those are
 * conservative public baseline budgets, not a private rules query.
 */
import { isBuilding } from './data';
import { distance } from './nav';
import type { SimulationObservation } from './observe';
import type { Command, PlayerId } from './types';

export const CASTLE_STONE = 650;
export const TREBUCHET_BUDGET = 200;
export const TREBUCHET_LIMIT = 4;

/** Example policy, not a reproduction of native tactical AI: earliest opposing
 * announcement first, entity id breaks ties independently of array order. */
export function enemyWonderDeadline(observation: SimulationObservation) {
  return observation.wonderCountdowns?.filter(w => observedEnemy(observation, w.owner))
    .sort((a, b) => a.remainingSeconds - b.remainingSeconds || a.entityId - b.entityId)[0];
}

/** Never infer a team from seat numbers. Legacy observations are 1v1. */
export function observedEnemy(observation: SimulationObservation, owner: PlayerId | 0): boolean {
  return owner !== 0 && owner !== observation.player && !observation.allies?.includes(owner);
}

export function siegePlan(observation: SimulationObservation, army: number) {
  const deadline = enemyWonderDeadline(observation);
  const castles: SimulationObservation['entities'] = [];
  const engines: SimulationObservation['entities'] = [];
  for (let i = 0, len = observation.entities.length; i < len; i++) {
    const e = observation.entities[i];
    if (e.owner !== observation.player || e.hp <= 0) continue;
    if (e.kind === 'castle') castles.push(e);
    else if (e.kind === 'trebuchet') engines.push(e);
  }
  if (observation.age < 2 && engines.length === 0) {
    return { needsCastle: false, gatherStone: false, reserve: 0, producer: undefined, orders: [] as Command[] };
  }
  castles.sort((a, b) => a.id - b.id);
  const targets: (SimulationObservation['entities'][number] | SimulationObservation['memory'][number])[] = [];
  for (let i = 0, len = observation.entities.length; i < len; i++) {
    const e = observation.entities[i];
    if (e.hp > 0 && observedEnemy(observation, e.owner) && isBuilding(e.kind)) targets.push(e);
  }
  for (let i = 0, len = observation.memory.length; i < len; i++) {
    const m = observation.memory[i];
    if (m.hp > 0 && observedEnemy(observation, m.owner) && isBuilding(m.kind)) targets.push(m);
  }
  const active = observation.age >= 2 && (deadline !== undefined || (army >= 10 && targets.length > 0));
  let queuedTrebs = 0;
  for (let i = 0; i < castles.length; i++) if (castles[i].training?.kind === 'trebuchet') queuedTrebs++;
  const count = engines.length + queuedTrebs;
  const saving = active && observation.age >= 3 && count < TREBUCHET_LIMIT;
  const producer = saving ? castles.find(e => e.buildProgress === undefined && !e.training && !e.researching) : undefined;
  const orders: Command[] = [];
  let visible: Set<number> | undefined;
  for (const engine of engines) {
    if (engine.order !== 'idle' && engine.order !== 'move') continue;
    visible ??= new Set(observation.entities.map(e => e.id));
    if (deadline) {
      orders.push({ kind: 'order', player: observation.player, entityIds: [engine.id],
        target: { x: deadline.x, y: deadline.y },
        ...(visible.has(deadline.entityId) ? { targetId: deadline.entityId } : {}) });
      continue;
    }
    const target = targets.filter(e => engine.order === 'idle' || visible!.has(e.id))
      .sort((a, b) => Number(!visible!.has(a.id)) - Number(!visible!.has(b.id))
        || distance(engine, a) - distance(engine, b) || a.id - b.id)[0];
    if (!target) continue;
    // A fog memory is a destination, never an attack on a hidden live entity.
    // Once visible, a packed right-click approaches and sets up automatically.
    orders.push({ kind: 'order', player: observation.player, entityIds: [engine.id],
      target: { x: target.x, y: target.y }, ...(visible.has(target.id) ? { targetId: target.id } : {}) });
  }
  return { needsCastle: active && !castles.length,
    gatherStone: active && !castles.length && observation.stone < CASTLE_STONE,
    reserve: saving ? TREBUCHET_BUDGET : 0, producer, orders };
}
