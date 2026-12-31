import { opposition } from './opposition';
import type { ObservedEntity, PlayerObservation } from '../../protocol/types';
import type { Command, Point } from '../../sim/types';
import { exampleAiCommands } from '../../sim/ai';
import { isBuilding, isUnit } from '../../sim/data';
import { validateCommand, explain } from '../../protocol/validate';

export interface Plan {
  workerCap: number;
  stance: 'hold' | 'raid' | 'push';
  investSmith: boolean;
  gatherStone: boolean;
  scout: 'ring' | 'forward';
  wave: number;
}
const fields = ['workerCap', 'stance', 'investSmith', 'gatherStone', 'scout', 'wave'];
export function parsePlan(rawParsedJson: unknown): Plan {
  if (!rawParsedJson || typeof rawParsedJson !== 'object' || Array.isArray(rawParsedJson))
    throw new Error('Plan required: a parsed JSON object');
  const p = rawParsedJson as Record<string, unknown>;
  if (Reflect.ownKeys(p).length !== fields.length || fields.some(k => !Object.hasOwn(p, k)))
    throw new Error('Plan requires exactly workerCap, stance, investSmith, gatherStone, scout, wave');
  if (!Number.isInteger(p.workerCap) || (p.workerCap as number) < 5 || (p.workerCap as number) > 40
    || !Number.isInteger(p.wave) || (p.wave as number) < 1 || (p.wave as number) > 12
    || !['hold', 'raid', 'push'].includes(p.stance as string)
    || !['ring', 'forward'].includes(p.scout as string)
    || typeof p.investSmith !== 'boolean' || typeof p.gatherStone !== 'boolean')
    throw new Error('Invalid plan field type, enum or range');
  return { workerCap: p.workerCap as number, stance: p.stance as Plan['stance'],
    investSmith: p.investSmith, gatherStone: p.gatherStone,
    scout: p.scout as Plan['scout'], wave: p.wave as number };
}

const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
const scout = (e: ObservedEntity) => e.kind === 'scout-cavalry';
export const military = (e: ObservedEntity) => isUnit(e.kind) && !e.livestock && !scout(e)
  && !['villager', 'sheep', 'deer', 'boar', 'king', 'monk', 'trade-cart',
    'fishing-ship', 'trade-cog', 'transport-ship', 'siege-tower'].includes(e.kind);
// Strategy distance, not a claim about native AoE2 behaviour.
const HOME_RADIUS = 12;
const safeToRetask = (e: ObservedEntity) => e.hp > 0 && e.activity !== 'attacking'
  && !['attack', 'attack-ground', 'build', 'repair', 'convert', 'heal'].includes(e.order ?? '');
export const idle = (e: ObservedEntity) => e.order === 'idle' && safeToRetask(e);
const clip = (o: PlayerObservation, p: Point): Point => ({
  x: Math.max(1, Math.min(o.mapWidth - 1, p.x)),
  y: Math.max(1, Math.min(o.mapHeight - 1, p.y)),
});
// Same widening-ring geometry as exampleAiCommands; used only for forward
// recovery when a moving scout must return to discover local wood/gold.
const recoveryRing = (o: PlayerObservation, home: Point): Point => {
  const leg = Math.floor(o.time / 12), radius = 12 + (leg % 6) * 9;
  return clip(o, { x: home.x + Math.cos(leg * 2.4) * radius, y: home.y + Math.sin(leg * 2.4) * radius });
};

export function execute(o: PlayerObservation, plan: Plan, decisionTimeSeconds: number): Command[] {
  const p = parsePlan(plan);
  if (!Number.isFinite(decisionTimeSeconds) || decisionTimeSeconds < 0) throw new Error('Invalid decision time');
  if (o.winner || o.draw) return [];
  const own = o.entities.filter(e => e.owner === o.player && e.hp > 0);
  const ownById = new Map(own.map(e => [e.id, e]));
  const visible = new Map(o.entities.map(e => [e.id, e]));
  const known = [...o.entities, ...o.memory];
  const knownById = new Map(known.map(e => [e.id, e]));
  const home = own.find(e => e.kind === 'town-center');
  const army = own.filter(military).filter(idle).sort((a, b) => a.id - b.id);
  const villagers = own.filter(e => e.kind === 'villager');
  let workersPlanned = villagers.length + own.filter(e => e.training?.kind === 'villager').length;
  const { enemy, estimate, routine } = opposition(o);
  const target = home && clip(o, estimate(home));
  const localSupply = home && ['wood', 'gold'].every(resource => known.some(e =>
    e.resource === resource && (e.amount ?? 0) > 0 && distance(e, home) <= 32));
  const reached = target && o.explored[Math.floor(target.y)]?.[Math.floor(target.x)] === '1';
  const recovering = !localSupply && o.time >= 30;
  const forward = p.scout === 'forward' && target && !reached && !recovering;
  const result: Command[] = [];
  const research = new Set(own.flatMap(e => [
    ...(e.researching ? [e.researching.tech] : []), ...(e.researchQueue ?? []),
  ]));
  const issuedResearch = new Set<number>();
  for (const c of exampleAiCommands(routine, { blacksmith: p.investSmith, siege: p.gatherStone })) {
    if (c.kind === 'order') {
      const at = c.targetId === undefined ? undefined : knownById.get(c.targetId);
      // Drop baseline army/raze/siege orders before considering any stance.
      if ((at && enemy(at)) || known.some(e => enemy(e)
        && distance(e, c.target) < 0.01)) continue;
      const ids = c.entityIds.filter(id => {
        const actor = ownById.get(id);
        return actor && !military(actor) && safeToRetask(actor) && !(scout(actor) && forward)
          && !(actor.kind === 'villager' && (actor.order === 'move'
            || (c.targetId !== undefined && actor.gatherTargetId === c.targetId)));
      });
      if (ids.length) result.push({ ...c, entityIds: ids });
    } else if (c.kind === 'build') {
      const ids = c.builderIds.filter(id => {
        const actor = ownById.get(id);
        return actor?.kind === 'villager' && safeToRetask(actor);
      });
      if (ids.length) result.push({ ...c, builderIds: ids });
    } else if (c.kind === 'train') {
      const at = ownById.get(c.buildingId);
      if (!at || at.training || at.buildProgress !== undefined) continue;
      if (c.unit === 'villager' && workersPlanned >= p.workerCap) continue;
      if (c.unit === 'villager') workersPlanned++;
      result.push(c);
    } else if (c.kind === 'research') {
      const at = ownById.get(c.buildingId);
      if (!at || at.researching || at.buildProgress !== undefined || issuedResearch.has(at.id)
        || research.has(c.tech) || o.researched.includes(c.tech)
        || (at.kind === 'blacksmith' && !p.investSmith)) continue;
      issuedResearch.add(at.id); research.add(c.tech); result.push(c);
    } else if (c.kind === 'reseed' && ownById.has(c.buildingId)) result.push(c);
    // Deliberate allow-list: future baseline tactical commands cannot bypass policy.
  }

  if (target && home && p.scout === 'forward') {
    for (const unit of own.filter(scout)) {
      if (forward && idle(unit)) result.push({ kind: 'order', player: o.player,
        entityIds: [unit.id], target });
      else if (recovering && unit.order === 'move' && safeToRetask(unit) && o.time % 36 < 3)
        result.push({ kind: 'order', player: o.player, entityIds: [unit.id], target: recoveryRing(o, home) });
    }
  }
  const enemies = known.filter(e => enemy(e) && !e.livestock);
  const intruder = home && o.entities.filter(e => enemy(e) && !e.livestock && !isBuilding(e.kind))
    .filter(e => distance(e, home) <= HOME_RADIUS).sort((a, b) => distance(a, home) - distance(b, home) || a.id - b.id)[0];
  const send = (ids: number[], at: Point & { id?: number }) => {
    if (!ids.length) return;
    result.push({ kind: 'order', player: o.player, entityIds: ids, target: { x: at.x, y: at.y },
      ...(at.id !== undefined && visible.has(at.id) ? { targetId: at.id } : {}) });
  };
  if (intruder) send(army.map(e => e.id), intruder);
  else if (p.stance === 'hold') {
    if (home) send(army.filter(e => distance(e, home) > HOME_RADIUS).map(e => e.id), { x: home.x, y: home.y });
  } else if (army.length >= p.wave) {
    const rank = (e: typeof enemies[number]) => p.stance === 'push'
      ? e.kind === 'town-center' ? 0 : isBuilding(e.kind) ? 1 : 2
      : e.kind === 'villager' ? 0 : !isBuilding(e.kind) ? 1 : 2;
    const objective = enemies.sort((a, b) => rank(a) - rank(b)
      || Number(!visible.has(a.id)) - Number(!visible.has(b.id))
      || distance(army[0], a) - distance(army[0], b) || a.id - b.id)[0] ?? target;
    if (objective) send((p.stance === 'raid' ? army.slice(0, p.wave) : army).map(e => e.id), objective);
  }

  // Final wire boundary: no hidden target ids, foreign actors, undefined JSON
  // fields or silently ignored validation failures.
  return result.map(c => {
    const wire = JSON.parse(JSON.stringify(c)) as Command;
    if ('targetId' in wire && wire.targetId !== undefined && !visible.has(wire.targetId)) delete wire.targetId;
    const actors = 'entityIds' in wire ? wire.entityIds : 'builderIds' in wire ? wire.builderIds
      : 'buildingId' in wire ? [wire.buildingId] : [];
    if (wire.player !== o.player || actors.some(id => !ownById.has(id)))
      throw new Error('Foreign/unobserved actor');
    if (!validateCommand(wire)) throw new Error(`Invalid executor command: ${explain(validateCommand)}`);
    return wire;
  });
}
