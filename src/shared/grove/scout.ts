import { opposition } from './opposition';
/** FINAL stage after base/sites/economy/tactics. Public observation only.
 * Strategy constants below are search budgets, not native AoE2 rules.
 */
import type { ObservedEntity, PlayerObservation } from '../../protocol/types';
import type { Command, Point } from '../../sim/types';
import { isBuilding } from '../../sim/data';

const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
const LOCAL = 40, GAP = 9, STALL = 15, MAX_LEGS = 48;
interface Search {
  target?: Point;
  last: number;
  progress: number;
  position: Point;
  failed: Point[];
  legs: number;
}
interface Seat {
  time: number;
  units: Map<number, Search>;
}

/** Segment clearance also permits escape from inside an existing danger zone,
 * but never a route that first approaches that enemy. */
function safeRoute(from: Point, to: Point, enemies: Point[]): boolean {
  const dx = to.x - from.x, dy = to.y - from.y;
  return enemies.every(e => {
    const start = distance(from, e);
    const t = Math.max(0, Math.min(1,
      ((e.x - from.x) * dx + (e.y - from.y) * dy) / (dx * dx + dy * dy || 1)));
    return distance(to, e) >= 12
      && distance({ x: from.x + dx * t, y: from.y + dy * t }, e) >= Math.min(12, start) - 0.01;
  });
}

export function createScout(): (o: PlayerObservation, proposals: Command[]) => Command[] {
  const seats = new Map<number, Seat>();
  return (o, proposals) => {
    if (o.winner || o.draw) return proposals;
    const own = o.entities.filter(e => e.owner === o.player && e.hp > 0);
    const home = own.find(e => e.kind === 'town-center');
    if (!home) return proposals;
    // A visible depletion supersedes any older remembered amount.
    const known = [...new Map([...o.memory, ...o.entities].map(e => [e.id, e])).values()];
    if (['wood', 'gold'].every(resource => known.some(e =>
      e.resource === resource && (e.amount ?? 0) > 0 && distance(e, home) <= LOCAL))) {
      seats.delete(o.player);
      return proposals; // No change at all to routine behaviour with known supplies.
    }
    let seat = seats.get(o.player);
    if (!seat || o.time < seat.time) {
      seat = { time: o.time, units: new Map() };
      seats.set(o.player, seat);
    }
    seat.time = o.time;
    const scouts = own.filter(e => e.kind === 'scout-cavalry');
    if (!scouts.length) { seats.delete(o.player); return proposals; }
    for (const id of seat.units.keys()) if (!scouts.some(e => e.id === id)) seat.units.delete(id);
    const { enemy } = opposition(o);
    const enemies = known.filter(e => enemy(e) && !e.livestock);
    const obstacles = known.filter(e => (e.resource && (e.amount ?? 0) > 0) || (isBuilding(e.kind) && e.hp > 0));
    const managed = new Set<number>(), orders: Command[] = [], reserved: Point[] = [];
    const unknown = (p: Point) => o.explored[Math.floor(p.y)]?.[Math.floor(p.x)] === '0';
    const pick = (unit: ObservedEntity, state: Search): Point | undefined => {
      let best: Point | undefined, score = Infinity;
      // Fixed tile scan, not time-rotated rings. Reward whole unexplored patches,
      // not single fog pixels: grazing the edge repeatedly wastes most of the
      // scout's sight on already explored ground. Travel and home distance break
      // ties. The six-tile patch is a coverage heuristic, not a claimed sight stat.
      for (let y = Math.max(1, Math.floor(home.y - LOCAL)); y < Math.min(o.mapHeight - 1, home.y + LOCAL); y += 2) {
        for (let x = Math.max(1, Math.floor(home.x - LOCAL)); x < Math.min(o.mapWidth - 1, home.x + LOCAL); x += 2) {
          const p = { x: x + 0.5, y: y + 0.5 }, dh = distance(p, home), du = distance(p, unit);
          if (dh > LOCAL || du < 12 || !unknown(p)
            || state.failed.some(f => distance(f, p) < 6)
            || reserved.some(f => distance(f, p) < 8)
            || obstacles.some(e => distance(e, p) < (isBuilding(e.kind) ? 4 : 1.5))
            || !safeRoute(unit, p, enemies)) continue;
          let gain = 0;
          for (let yy = y - 6; yy <= y + 6; yy += 2)
            for (let xx = x - 6; xx <= x + 6; xx += 2)
              if (distance({ x: xx, y: yy }, home) <= LOCAL && o.explored[yy]?.[xx] === '0') gain++;
          const cost = dh * 0.5 + du - gain;
          if (cost < score) { score = cost; best = p; }
        }
      }
      return best;
    };
    for (const unit of scouts) {
      let state = seat.units.get(unit.id);
      if (!state) {
        state = { last: -Infinity, progress: o.time, position: unit, failed: [], legs: 0 };
        seat.units.set(unit.id, state);
      }
      if (state.legs >= MAX_LEGS) continue; // Finite recovery, never an endless retask loop.
      managed.add(unit.id);
      if (distance(unit, state.position) >= 1) { state.position = { x: unit.x, y: unit.y }; state.progress = o.time; }
      const stalled = o.time - state.progress >= STALL;
      const unsafe = state.target && !safeRoute(unit, state.target, enemies);
      const attacking = unit.order === 'attack' || unit.order === 'attack-ground';
      // Keep a useful route, suppressing all later-stage duplicates until completion.
      if (state.target && !stalled && !unsafe && !attacking && distance(unit, state.target) > 2) {
        reserved.push(state.target);
        continue;
      }
      if (o.time - state.last < GAP) continue;
      if (state.target && (stalled || unsafe || attacking)) state.failed.push(state.target);
      const target = pick(unit, state);
      if (target) {
        state.target = target;
        state.last = o.time; state.progress = o.time; state.position = { x: unit.x, y: unit.y };
        state.legs++;
        reserved.push(target);
        orders.push({ kind: 'order', player: o.player, entityIds: [unit.id], target });
      } else {
        // No safe unexplored approach: retreat rather than retain a pointless attack.
        if (attacking || unsafe) {
          orders.push(distance(unit, home) > 3 && safeRoute(unit, home, enemies)
            ? { kind: 'order', player: o.player, entityIds: [unit.id], target: { x: home.x, y: home.y } }
            : { kind: 'stop', player: o.player, entityIds: [unit.id] });
          state.last = o.time; state.legs++;
        }
        state.target = undefined;
      }
    }
    // Split mixed actor commands, preserving every non-scout actor and property.
    // Do not mutate the upstream proposals or leave a second queued scout command.
    return proposals.flatMap(c => {
      if (c.player !== o.player || !('entityIds' in c)) return [c];
      const entityIds = c.entityIds.filter(id => !managed.has(id));
      return entityIds.length === c.entityIds.length ? [c] : entityIds.length ? [{ ...c, entityIds }] : [];
    }).concat(orders);
  };
}
