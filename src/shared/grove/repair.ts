import { opposition } from './opposition';
import type { Command } from '../../sim/types';
import type { ObservedEntity, PlayerObservation } from '../../protocol/types';

// Policy budgets, not estimates of a queued command's price. Defer spending
// batches rather than guess costs absent from PlayerObservation.
const RESERVE = 20;
const NEARBY = 15;
const DANGER = 3;
// Stop the prospective approach at the near side, not the TC centre. The
// imported TC radius is 2; check-repair asserts this premise. This inner
// endpoint is conservative relative to the sim's radius + worker + 0.4 reach.
const HOME_RADIUS = 2;

function safeApproach(worker: ObservedEntity, home: ObservedEntity, enemies: ObservedEntity[]): boolean {
  const distance = Math.hypot(worker.x - home.x, worker.y - home.y);
  const fraction = distance > HOME_RADIUS ? 1 - HOME_RADIUS / distance : 0;
  const end = {
    x: worker.x + (home.x - worker.x) * fraction,
    y: worker.y + (home.y - worker.y) * fraction,
  };
  // Guard the whole approach rectangle, not just the two endpoints or a thin
  // ray. Do not claim this is the engine's path: routes/queues/attack ranges
  // are not public observations. Visible opponents of unknown kind are unsafe
  // too; string matching "archer" misses imported identities and close combat.
  return enemies.every(enemy => {
    const x = Math.max(Math.min(worker.x, end.x), Math.min(enemy.x, Math.max(worker.x, end.x)));
    const y = Math.max(Math.min(worker.y, end.y), Math.min(enemy.y, Math.max(worker.y, end.y)));
    return Math.hypot(enemy.x - x, enemy.y - y) > DANGER;
  });
}

/** Pure final batch stage, after scouting: append at most one ordinary order. */
export function protectHome(o: PlayerObservation, commands: Command[]): Command[] {
  const result = [...commands];
  if (o.winner !== undefined || o.draw || !(o.wood >= RESERVE && o.stone >= RESERVE)) return result;
  if (commands.some(c => {
    switch (c.kind) {
      case 'build': case 'train': case 'research': case 'exchange':
      case 'tribute': case 'tribute-batch': case 'treason': case 'reseed':
      case 'town-bell': return true;
      default: return false;
    }
  })) return result;

  // Observe exposes order kind but neither a repair target nor a unit's
  // stored orderQueue. Conservatively allow only one visible repairer total.
  // Same-batch queued orders ARE knowable and reserve their actors below.
  if (o.entities.some(e => e.owner === o.player && e.hp > 0
    && (e.order === 'repair' || e.activity === 'repairing'))) return result;

  const reserved = new Set<number>();
  for (const c of commands) {
    if ('entityIds' in c) for (const id of c.entityIds) reserved.add(id);
    if ('builderIds' in c) for (const id of c.builderIds) reserved.add(id);
    if ('buildingId' in c) reserved.add(c.buildingId);
    if ('castleId' in c) reserved.add(c.castleId);
    // An ordinary target click can be repair, including a queued click.
    // Avoid double repair proposals or competing, unpriced repair spending.
    if (c.kind === 'order' && o.entities.some(e => e.id === c.targetId
      && e.owner === o.player && e.hp > 0 && e.hp < e.maxHp)) return result;
  }

  const homes = o.entities.filter(e => e.owner === o.player && e.kind === 'town-center'
    && e.hp > 0 && e.maxHp > 0 && e.hp <= e.maxHp * 0.85
    && e.buildProgress === undefined && !e.townBell && !reserved.has(e.id));
  const workers = o.entities.filter(e => e.owner === o.player && e.kind === 'villager'
    && e.hp > 0 && !reserved.has(e.id) && !e.carryingRelic
    && (e.carrying === undefined || e.carrying.amount === 0)
    && ((e.order === 'idle' && e.activity === 'idle')
      || (e.order === 'gather' && (e.activity === 'gathering' || e.activity === 'moving' || e.activity === 'idle'))));
  const { enemy } = opposition(o);
  const enemies = o.entities.filter(e => enemy(e)
    && !e.livestock && e.kind !== 'resource' && e.kind !== 'relic');
  const choices = homes.flatMap(home => workers.map(worker => ({
    home, worker, distance: Math.hypot(worker.x - home.x, worker.y - home.y),
  }))).filter(c => c.distance <= NEARBY && safeApproach(c.worker, c.home, enemies));
  choices.sort((a, b) => a.distance - b.distance || a.worker.id - b.worker.id || a.home.id - b.home.id);
  const choice = choices[0];
  if (choice) result.push({
    kind: 'order', player: o.player, entityIds: [choice.worker.id],
    target: { x: choice.home.x, y: choice.home.y }, targetId: choice.home.id,
  });
  return result;
}
