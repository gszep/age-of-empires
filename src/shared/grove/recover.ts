import { opposition } from './opposition';
/** Final public-observation stage after Elm. Distances/timers are conservative
 * search budgets, not native movement, sight or attack-range claims.
 * One factory per game. Feed every outgoing proposal batch through this stage.
 */
import type { ObservedEntity, PlayerObservation } from '../../protocol/types';
import type { Command, Point } from '../../sim/types';
import { isBuilding } from '../../sim/data';

const LOCAL = 40, NEARBY = 15, DANGER = 12, MAX_LEGS = 12;
const STALL = 15, LEG_SECONDS = 90;
const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
const empty = (e: ObservedEntity) => (e.carrying?.amount ?? 0) === 0 && !e.carryingRelic;
const unoccupied = (e: ObservedEntity) => empty(e) && e.buildTargetId === undefined
  && (e.activity === 'idle' || e.activity === 'moving' || e.activity === 'gathering');
const borrowable = (e: ObservedEntity) => unoccupied(e)
  && (e.order === 'idle' || e.order === 'gather');
const actors = (c: Command): number[] => 'entityIds' in c ? c.entityIds
  : 'builderIds' in c ? c.builderIds : 'buildingId' in c ? [c.buildingId]
    : 'castleId' in c ? [c.castleId] : 'marketId' in c ? [c.marketId] : [];

interface Episode {
  id?: number;
  home: number;
  done: boolean;
  target?: Point;
  visited: Point[];
  position: Point;
  progress: number;
  started: number;
}
interface Seat {
  time: number;
  needed: boolean;
  episode?: Episode;
  queued: Set<number>;
}

/** Screen the entire axis-aligned approach rectangle, including departure.
 * This rejects nearby threats and approaches past threats even when the
 * endpoint is safe. It does not pretend to know the engine's hidden path.
 */
function safe(from: Point, to: Point, enemies: Point[]): boolean {
  return enemies.every(e => {
    const x = Math.max(Math.min(from.x, to.x), Math.min(e.x, Math.max(from.x, to.x)));
    const y = Math.max(Math.min(from.y, to.y), Math.min(e.y, Math.max(from.y, to.y)));
    return distance(e, { x, y }) > DANGER;
  });
}

export function createRecovery(): (o: PlayerObservation, proposals: Command[]) => Command[] {
  const seats = new Map<number, Seat>();
  return (o, proposals) => {
    let seat = seats.get(o.player);
    if (!seat) {
      seat = { time: -Infinity, needed: false, queued: new Set() };
      seats.set(o.player, seat);
    }
    if (o.time <= seat.time) throw Error('Recovery needs increasing observations per seat; create a new instance per game');
    seat.time = o.time;
    // Stored engine queues are not public. Remember ALL queued proposal actors
    // conservatively for the whole game, even before recovery is triggered.
    // Never infer that a queue drained merely from an idle/gather observation.
    for (const c of proposals)
      if (c.player === o.player && c.kind === 'order' && c.queue)
        for (const id of c.entityIds) seat.queued.add(id);
    const committed = new Set(proposals.flatMap(actors));
    const own = o.entities.filter(e => e.owner === o.player && e.hp > 0);
    const home = own.filter(e => e.kind === 'town-center' && e.buildProgress === undefined)
      .sort((a, b) => a.id - b.id)[0];
    const known = [...new Map([...o.memory, ...o.entities].map(e => [e.id, e])).values()];
    const needed = !!home && !own.some(e => e.kind === 'scout-cavalry')
      && !known.some(e => e.resource === 'wood' && (e.amount ?? 0) > 0 && distance(e, home) <= LOCAL);
    const previous = seat.episode;
    const previousWorker = own.find(e => e.id === previous?.id);
    // Cancel only our own still-uncontested travel, once. Never cancel cargo,
    // building, repair, combat or another stage's replacement/queued order.
    const finish = (): Command[] => {
      if (!previous || previous.done) return proposals;
      previous.done = true;
      return previous.target && previousWorker && previousWorker.order === 'move'
        && unoccupied(previousWorker) && !committed.has(previousWorker.id)
        && !seat.queued.has(previousWorker.id)
        ? [...proposals, { kind: 'stop', player: o.player, entityIds: [previousWorker.id] }]
        : proposals;
    };
    if (o.winner !== undefined || o.draw) {
      if (previous) previous.done = true;
      return proposals;
    }
    if (!needed || !home) {
      seat.needed = false;
      return finish();
    }
    if (!seat.needed) {
      seat.episode = { home: home.id, done: false, visited: [],
        position: { x: home.x, y: home.y }, progress: o.time, started: o.time };
      seat.needed = true;
    }
    const episode = seat.episode!;
    if (episode.done) return proposals;
    // A bell affects villagers even without their IDs appearing in a batch.
    if (home.townBell || proposals.some(c => c.player === o.player && c.kind === 'town-bell')) {
      episode.done = true;
      return proposals;
    }
    const { enemy } = opposition(o);
    const enemies = known.filter(e => enemy(e)
      && !e.livestock && e.kind !== 'resource' && e.kind !== 'relic');
    let worker: ObservedEntity | undefined;
    if (episode.id !== undefined) {
      worker = own.find(e => e.id === episode.id && e.kind === 'villager');
      if (!worker || committed.has(worker.id) || seat.queued.has(worker.id)
        || !unoccupied(worker) || (worker.order !== 'move' && worker.order !== 'idle')) {
        episode.done = true; // No replacement worker, including after death.
        return proposals;
      }
      if (home.id !== episode.home || distance(worker, home) > LOCAL
        || !safe(worker, episode.target ?? worker, enemies)) return finish();
      if (distance(worker, episode.position) >= 1) {
        episode.position = { x: worker.x, y: worker.y };
        episode.progress = o.time;
      }
      if (episode.target && worker.order === 'move' && distance(worker, episode.target) > 2
        && o.time - episode.progress < STALL && o.time - episode.started < LEG_SECONDS)
        return proposals; // Maintain this leg, without duplicates or swapping.
      if (episode.visited.length >= MAX_LEGS) return finish();
    } else {
      worker = own.filter(e => e.kind === 'villager' && borrowable(e)
        && !committed.has(e.id) && !seat.queued.has(e.id)
        && distance(e, home) <= NEARBY && safe(e, e, enemies))
        .sort((a, b) => Number(a.order !== 'idle') - Number(b.order !== 'idle') || a.id - b.id)[0];
      if (!worker) return proposals;
    }
    const obstacles = known.filter(e => (e.resource && (e.amount ?? 0) > 0)
      || (isBuilding(e.kind) && e.hp > 0));
    let best: Point | undefined, score = Infinity;
    // Retain the prior worker's deterministic fog-patch search, but blacklist
    // EVERY attempted leg. The irreversible list is also the episode budget.
    for (let y = Math.max(1, Math.floor(home.y - LOCAL)); y < Math.min(o.mapHeight - 1, home.y + LOCAL); y += 2) {
      for (let x = Math.max(1, Math.floor(home.x - LOCAL)); x < Math.min(o.mapWidth - 1, home.x + LOCAL); x += 2) {
        const p = { x: x + .5, y: y + .5 }, dh = distance(p, home), du = distance(p, worker);
        if (dh > LOCAL || du < 12 || o.explored[y]?.[x] !== '0'
          || episode.visited.some(v => distance(v, p) < 8)
          || obstacles.some(e => distance(e, p) < (isBuilding(e.kind) ? 4 : 1.5))
          || !safe(worker, p, enemies)) continue;
        let gain = 0;
        for (let yy = y - 6; yy <= y + 6; yy += 2)
          for (let xx = x - 6; xx <= x + 6; xx += 2)
            if (distance({ x: xx, y: yy }, home) <= LOCAL && o.explored[yy]?.[xx] === '0') gain++;
        const cost = dh * .5 + du - gain;
        if (cost < score) { score = cost; best = p; }
      }
    }
    if (!best) {
      // Initial lack of a safe route exhausts this episode too, not an endless
      // retry at every observation. A genuinely new trigger starts a new one.
      if (episode.id === undefined) { episode.done = true; return proposals; }
      return finish();
    }
    episode.id ??= worker.id;
    episode.target = best;
    episode.visited.push(best);
    episode.position = { x: worker.x, y: worker.y };
    episode.progress = episode.started = o.time;
    return [...proposals, { kind: 'order', player: o.player, entityIds: [worker.id], target: best }];
  };
}
