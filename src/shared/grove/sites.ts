import { opposition } from './opposition';
/** Private regular-Britons placement policy, between base.execute and economy.
 * Public default prices/footprints are asserted against the imported profile in
 * check-sites.mts. Distances are conservative strategy choices, not native rules.
 * No state, tick schedule, hidden terrain, or simulation access.
 */
import type { ObservedEntity, PlayerObservation } from '../../protocol/types';
import type { BuildingKind, Command, Point } from '../../sim/types';
import { FALLBACK_RULES, isBuilding, isUnit, type Cost } from '../../sim/data';
import { observedBuildingSites } from '../../sim/ai-placement';

type Build = Extract<Command, { kind: 'build' }>;
const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
const managed = new Set<BuildingKind>([
  'house', 'lumber-camp', 'mill', 'mining-camp', 'farm',
  'barracks', 'archery-range', 'blacksmith', 'market',
]);
const resources = ['food', 'wood', 'gold', 'stone'] as const;
const safeWorker = (e: ObservedEntity) => e.kind === 'villager' && e.hp > 0
  && (e.order === 'idle' || e.order === 'gather') && e.buildTargetId === undefined
  && e.activity !== 'attacking' && !e.carrying?.amount && !e.carryingRelic;

/** One bounded expanding candidate list, reused for every building kind. */
function expandingSites(anchor: Point): Point[] {
  const points: Point[] = [];
  for (let y = -15; y <= 15; y++) for (let x = -15; x <= 15; x++)
    if (Math.hypot(x, y) <= 15) points.push({ x: Math.round(anchor.x) + x, y: Math.round(anchor.y) + y });
  return points.sort((a, b) => distance(a, anchor) - distance(b, anchor) || a.y - b.y || a.x - b.x);
}

// One screen for base proposals, relocated camps and downstream additions.
export function constructionScreen(o: PlayerObservation) {
  const known = [...new Map([...o.memory, ...o.entities].map(e => [e.id, e])).values()];
  const { enemy } = opposition(o);
  const threats = known.filter(e => enemy(e) && !e.livestock
    && ((isUnit(e.kind) && !['villager', 'sheep', 'deer', 'boar', 'king', 'trade-cart',
      'fishing-ship', 'trade-cog', 'transport-ship'].includes(e.kind))
      || (isBuilding(e.kind) && !!FALLBACK_RULES.buildings[e.kind].attack)));
  // Do not veto a whole base because one scout is nearby. Screen each site,
  // its footprint, builder and straight approach; no claimed pathfinding proof.
  const dangerous = (at: Point, margin = 0) => threats.some(e => distance(e, at) < 7 + margin);
  // The regular imported Market has radius 2, not the public Market's 1.5.
  // Its placement fields match the public workshop exactly (asserted in tests).
  // Inca Settlement is a 3x3 drop-off building (radius 1.5, matching barracks),
  // whereas FALLBACK_RULES.buildings.settlement is an inert radius-0 placeholder.
  // Alias both requested and observed Markets/Settlements for geometry only, not gameplay.
  const geometry = (kind: BuildingKind): BuildingKind =>
    kind === 'market' ? 'siege-workshop'
      : kind === 'settlement' ? 'barracks'
      : kind;
  const obstacle = <T extends { kind: string }>(e: T) =>
    e.kind === 'market' ? { ...e, kind: 'siege-workshop' as const }
      : e.kind === 'settlement' ? { ...e, kind: 'barracks' as const }
      : e;
  const legal = observedBuildingSites({ ...o, entities: o.entities.map(obstacle), memory: o.memory.map(obstacle) });
  const clear = (kind: BuildingKind, at: Point) => !dangerous(at, FALLBACK_RULES.buildings[geometry(kind)].radius);
  const validSite = (kind: BuildingKind, at: Point) => clear(kind, at) && legal(geometry(kind), at);
  const approach = (w: Point, at: Point) => {
    if (!threats.length) return true;
    const steps = Math.ceil(distance(w, at));
    for (let i = 0; i <= steps; i++) {
      const f = steps ? i / steps : 0;
      if (dangerous({ x: w.x + (at.x - w.x) * f, y: w.y + (at.y - w.y) * f })) return false;
    }
    return true;
  };
  return {known, dangerous, clear, validSite, approach};
}

export function infrastructure(
  o: PlayerObservation, params: { investSmith: boolean }, proposals: Command[],
): Command[] {
  if (o.winner || o.draw || o.civilization !== 'britons') return proposals.slice();
  const own = o.entities.filter(e => e.owner === o.player && e.hp > 0);
  const byId = new Map(own.map(e => [e.id, e]));
  const home = own.find(e => e.kind === 'town-center' && e.buildProgress === undefined);
  if (!home) return proposals.slice();
  const has = (kind: BuildingKind) => own.some(e => e.kind === kind);
  const ready = (kind: BuildingKind) => own.some(e => e.kind === kind && e.buildProgress === undefined);
  const {known,dangerous,validSite,approach}=constructionScreen(o);
  const economicOrder = (c: Command) => {
    if (c.kind !== 'order' || c.queue) return false;
    const at = c.targetId === undefined ? known.find(e => distance(e, c.target) < .02)
      : known.find(e => e.id === c.targetId);
    return !!at && (at.owner === 0 || at.owner === o.player)
      && (at.resource !== undefined || (at.kind === 'farm' && at.buildProgress === undefined));
  };
  // Imported regular Britons Crossbowman requires Castle Age (DAT 100 -> 102).
  // economy already rejects it here; exclude it before unknown-price accounting.
  // Do not infer legality from missing prices or relax any other spending guard.
  const eligible = proposals.filter(c =>
    !(c.kind === 'research' && c.tech === 'crossbowman' && o.age < 2));
  const protectedIds = new Set(eligible.flatMap(c =>
    'entityIds' in c && !economicOrder(c) ? c.entityIds : []));
  const builds = eligible.filter((c): c is Build => c.kind === 'build');
  // Castle and other construction belongs to other workers. Do not compete.
  if (builds.some(c => !managed.has(c.building))) return eligible.slice();
  const other = eligible.filter(c => c.kind !== 'build');
  const bank: Cost = { food: o.food, wood: o.wood, gold: o.gold, stone: o.stone };
  // Existing grants are accounted for first; do not double-spend their wood.
  for (const c of other) {
    const price = c.kind === 'train' ? FALLBACK_RULES.units[c.unit]?.cost
      : c.kind === 'research' ? o.researchCosts?.[c.tech] ?? FALLBACK_RULES.technologies[c.tech]?.cost
        : undefined;
    if (price) resources.forEach(r => { bank[r] -= price[r]; });
    else if (['train', 'research', 'exchange', 'tribute', 'tribute-batch', 'treason'].includes(c.kind))
      bank.wood = -Infinity; // Unknown spending cannot authorize an extra grant.
  }
  const affordable = (kind: BuildingKind, reserve = 0) => resources.every(r =>
    bank[r] >= FALLBACK_RULES.buildings[kind].cost[r] + (r === 'wood' ? reserve : 0));
  const woodReady = ready('lumber-camp') || known.some(e =>
    e.resource === 'wood' && (e.amount ?? 0) > 0 && distance(e, home) <= 8);
  const next: BuildingKind | undefined = !has('barracks') && woodReady ? 'barracks'
    : o.age >= 1 && ready('barracks') && !has('archery-range') ? 'archery-range'
      : o.age >= 1 && ready('archery-range')
        && !has(params.investSmith ? 'blacksmith' : 'market')
        ? params.investSmith ? 'blacksmith' : 'market' : undefined;
  const reserve = next ? FALLBACK_RULES.buildings[next].cost.wood : 0;
  const headroom = o.populationCap - o.population;
  const emergencyHouse = headroom <= 3 && o.populationCap < (o.populationLimit ?? Infinity);
  const allowed = (kind: BuildingKind) => {
    const rule = FALLBACK_RULES.buildings[kind];
    if ((rule.age ?? 0) > o.age) return false;
    // Foundations count, even at progress 0, even with no assigned builder.
    if (own.some(e => e.kind === kind && e.buildProgress !== undefined)) return false;
    if (kind === 'mill' && (has(kind) || o.researched.includes('automatic-659'))) return false;
    if (['barracks', 'archery-range', 'blacksmith', 'market'].includes(kind)) return kind === next;
    return true;
  };
  const critical = (kind: BuildingKind) => (kind === 'house' && emergencyHouse)
    || (['lumber-camp', 'mill', 'mining-camp'].includes(kind) && !has(kind))
    || (kind === 'farm' && !has('farm'));
  const requests: { kind: BuildingKind; proposal?: Build }[] = [];
  if (emergencyHouse) requests.push({ kind: 'house', proposal: builds.find(c => c.building === 'house') });
  for (const c of builds.filter(c => critical(c.building) && c.building !== 'house'))
    requests.push({ kind: c.building, proposal: c });
  if (next) requests.push({ kind: next, proposal: builds.find(c => c.building === next) });
  for (const c of builds.filter(c => !critical(c.building) && c.building !== next))
    requests.push({ kind: c.building, proposal: c });
  // Retain a viable earlier critical grant. A suppressed duplicate/optional
  // proposal does not own a worker forever while the barracks waits for wood.
  const assigned = new Set(builds.filter(c => critical(c.building) && allowed(c.building))
    .flatMap(c => c.builderIds));
  for (const { kind, proposal } of requests) {
    if (!allowed(kind) || !affordable(kind, critical(kind) || kind === next ? 0 : reserve)) continue;
    const workers = (proposal ? proposal.builderIds.map(id => byId.get(id)).filter((e): e is ObservedEntity => !!e)
      : own.filter(e => !assigned.has(e.id)))
      .filter(e => safeWorker(e) && !protectedIds.has(e.id) && !dangerous(e))
      .sort((a, b) => Number(a.order !== 'idle') - Number(b.order !== 'idle') || a.id - b.id);
    // Preserve useful drop-off geography instead of moving camps back to TC.
    const anchor = proposal && ['lumber-camp', 'mill', 'mining-camp'].includes(kind) ? proposal.target : home;
    const candidates = [...(proposal ? [proposal.target] : []), ...expandingSites(anchor)];
    for (const at of candidates) {
      if (!validSite(kind, at)) continue;
      const worker = workers.find(w => approach(w, at));
      if (!worker) continue;
      // Replace only an unloaded worker's routine resource grant. Strip it from
      // all such orders so nothing later in the batch cancels the new build.
      const result: Command[] = other.flatMap(c => {
        if (c.kind !== 'order' || !economicOrder(c)) return [c];
        const entityIds = c.entityIds.filter(id => id !== worker.id);
        return entityIds.length ? [{ ...c, entityIds }] : [];
      });
      result.push({ kind: 'build', player: o.player, builderIds: [worker.id], building: kind, target: at });
      return result;
    }
  }
  return other;
}
