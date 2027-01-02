import { isIncaCivilization, opposition } from './opposition';
/** #352 measured deposit correction. Pure observation -> ordinary commands.
 * Prices/gates below are the supplied imported Britons profile, not guessed
 * researchCosts availability (that observation field contains price overrides).
 * Strategy thresholds are policy, not claims about native AI behaviour.
 */
import type { ObservedEntity, PlayerObservation } from '../../protocol/types';
import type { BuildingKind, Command, Point, ResourceKind } from '../../sim/types';
import { FALLBACK_RULES, isBuilding, isFishKind, isUnit, type Cost } from '../../sim/data';
import { constructionScreen } from './sites';

export interface EconomyParams {
  workerCap: number;
  investSmith: boolean;
  development: 'boom' | 'balanced' | 'pressure';
}

/** Per-match ledger of wood relocations (#420). The engine's automatic
 * continuation moves a worker off a proposed tree it cannot stand at (no
 * perimeter slot, sealed approach) to a standable neighbour of the same
 * family. That choice is the engine's answer for this worker: re-proposing
 * the rejected tree re-clears the productive route every decision. One
 * instance per policy/seat, like the tactics/scout/recovery state. */
export interface WoodRelocations {
  /** villager id -> wood node id of the last wood order proposed for it. */
  proposed: Map<number, number>;
  /** `${villager}:${node}` pairs the engine has already moved a worker off. */
  bounced: Set<string>;
}

export function createWoodRelocations(): WoodRelocations {
  return { proposed: new Map(), bounced: new Set() };
}

/** A villager's own same-family continuation bound: lineOfSight 4 x 3
 * (`autoContinueRange` in game.ts, docs/ledger #413). Inside this range the
 * engine walks a gatherer from tree to tree on its own, so a served tree in
 * the same clump as the node a lumberjack already works cannot hold a
 * retask: the continuation walks the worker straight back and the order only
 * cleared the active route (#420, measured on Arabia 7). */
const WOOD_CONTINUATION_RANGE = 12;
const cost = (food = 0, wood = 0, gold = 0, stone = 0): Cost => ({ food, wood, gold, stone });
const resources = ['food', 'wood', 'gold', 'stone'] as const;
const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
const SETTLEMENT_ACCEPTS: readonly ResourceKind[] = ['food', 'wood', 'gold', 'stone'];
const SETTLEMENT_COST: Cost = cost(0, 125);
const buildingCostOf = (kind: BuildingKind): Cost | undefined =>
  kind === 'settlement' ? SETTLEMENT_COST : FALLBACK_RULES.buildings[kind]?.cost;
const siteKindOf = (kind: BuildingKind): BuildingKind =>
  kind === 'settlement' ? 'mill' : kind;
const techs: Record<string, { at: BuildingKind; age: number; cost: Cost; gate?: string }> = {
  'feudal-age': { at: 'town-center', age: 0, cost: cost(500), gate: 'automatic-659' },
  'castle-age': { at: 'town-center', age: 1, cost: cost(800, 0, 200), gate: 'automatic-660' },
  'imperial-age': { at: 'town-center', age: 2, cost: cost(1000, 0, 800), gate: 'automatic-661' },
  loom: { at: 'town-center', age: 0, cost: cost(0, 0, 50) },
  'man-at-arms': { at: 'barracks', age: 1, cost: cost(100, 0, 40) },
  crossbowman: { at: 'archery-range', age: 2, cost: cost(175, 0, 100) },
  fletching: { at: 'blacksmith', age: 1, cost: cost(100, 0, 50) },
  forging: { at: 'blacksmith', age: 1, cost: cost(150) },
  'padded-archer-armor': { at: 'blacksmith', age: 1, cost: cost(100) },
  'scale-mail-armor': { at: 'blacksmith', age: 1, cost: cost(100) },
  'double-bit-axe': { at: 'lumber-camp', age: 1, cost: cost(100, 50) },
  'horse-collar': { at: 'mill', age: 1, cost: cost(75, 75) },
};

export function economy(o: PlayerObservation, p: EconomyParams, commands: Command[],
  wood?: WoodRelocations): Command[] {
  if (o.winner || o.draw) return [];
  const own = o.entities.filter(e => e.owner === o.player && e.hp > 0);
  const byId = new Map(own.map(e => [e.id, e]));
  const visible = new Map(o.entities.map(e => [e.id, e]));
  const known = new Map([...o.memory, ...o.entities].map(e => [e.id, e]));
  const workers = own.filter(e => e.kind === 'villager').sort((a, b) => a.id - b.id);
  const home = own.find(e => e.kind === 'town-center' && e.buildProgress === undefined);
  if (!home) return commands.slice();
  const inca = isIncaCivilization(o.civilization);
  const marketPrereq: BuildingKind = inca ? 'settlement' : 'mill';
  const woodCampKind: BuildingKind = inca ? 'settlement' : 'lumber-camp';
  const mineCampKind: BuildingKind = inca ? 'settlement' : 'mining-camp';
  const campWoodPrice = inca ? SETTLEMENT_COST.wood : 100;
  const farmUnlocked = () => own.some(e => e.kind === marketPrereq && e.buildProgress === undefined);
  const army = own.filter(e => isUnit(e.kind) && !e.livestock
    && !['villager', 'scout-cavalry', 'sheep', 'deer', 'boar', 'king', 'trade-cart',
      'fishing-ship', 'trade-cog', 'transport-ship', 'monk'].includes(e.kind)).length;
  const { enemy } = opposition(o);
  const threats = o.entities.filter(e => enemy(e)
    && !e.livestock && isUnit(e.kind) && distance(e, home) < 14);
  const emergency = threats.length > army;
  const safe = (e: ObservedEntity) => (e.order === 'idle' || e.order === 'gather')
    && e.buildTargetId === undefined && e.activity !== 'attacking';
  const protectedWorkers = new Set(workers.filter(e => !safe(e)).map(e => e.id));
  // Bounce detection (#420, #422): a wood target that differs from the node
  // this worker was last proposed, or a worker that parked back to idle while
  // the proposed tree still holds wood, is the engine's standing-space bounce.
  // Every order this stage emits refreshes the record below, so the change was
  // not ours.
  if (wood) for (const w of workers) {
    const proposed = wood.proposed.get(w.id);
    if (proposed === undefined) continue;
    const node = known.get(w.gatherTargetId ?? -1);
    if (node?.resource === 'wood') {
      if (node.id !== proposed) {
        wood.bounced.add(`${w.id}:${proposed}`);
        wood.proposed.delete(w.id);
      }
    } else if (w.order === 'idle') {
      const proposedNode = known.get(proposed);
      if (proposedNode?.resource === 'wood' && (proposedNode.amount ?? 0) > 0) {
        wood.bounced.add(`${w.id}:${proposed}`);
      }
      wood.proposed.delete(w.id);
    } else if (w.order !== 'gather') wood.proposed.delete(w.id);
  }
  // Preserve all tactical/scout/herding orders, and protect both existing and
  // proposed builders. Replace only ordinary resource-directed worker orders.
  const orders: Command[] = [];
  const builds = commands.filter((c): c is Extract<Command, { kind: 'build' }> => c.kind === 'build');
  for (const c of builds) for (const id of c.builderIds) protectedWorkers.add(id);
  for (const c of commands) {
    if (c.kind === 'order') {
      // control.execute strips fogged IDs at the wire boundary. A resource
      // coordinate is still an economic request, not a tactical order to keep.
      // Otherwise the baseline's old resource slots repeatedly cancel this
      // allocator's gather/bank trips (measured in deposits-before.jsonl).
      const at = c.targetId === undefined ? [...known.values()].find(e =>
        e.resource !== undefined && distance(e, c.target) < .02) : known.get(c.targetId);
      const economic = !c.queue && at && (at.resource !== undefined || at.kind === 'farm')
        && (at.owner === 0 || at.owner === o.player);
      const ids = c.entityIds.filter(id => byId.get(id)?.kind !== 'villager'
        || !economic || protectedWorkers.has(id));
      if (ids.length) {
        orders.push(ids.length === c.entityIds.length ? c : { ...c, entityIds: ids });
        for (const id of ids) protectedWorkers.add(id);
      }
    } else if (!['build', 'train', 'research'].includes(c.kind)) orders.push(c);
  }
  const out: Command[] = [];
  const bank = cost(o.food, o.wood, o.gold, o.stone);
  const pay = (c: Command, price: Cost, reserve: Cost = cost()) => {
    // A reserve constrains spending that resource, not unrelated purchases:
    // a missing wood reserve must not prevent food-only emergency production.
    if (resources.some(r => bank[r] < price[r]
      || (price[r] > 0 && bank[r] - price[r] < reserve[r]))) return false;
    resources.forEach(r => { bank[r] -= price[r]; });
    out.push(c); return true;
  };
  const pending = new Set(own.flatMap(e => [
    ...(e.researching ? [e.researching.tech] : []), ...(e.researchQueue ?? []),
  ]));
  const busy = new Set(own.filter(e => e.training || e.researching || e.researchQueue?.length
    || e.buildProgress !== undefined).map(e => e.id));
  let workerCount = workers.length + own.filter(e => e.training?.kind === 'villager').length;
  let population = o.population + own.filter(e => e.training).length;
  const ageKey = ['feudal-age', 'castle-age', 'imperial-age'][o.age];
  const agePrice = ageKey ? o.researchCosts?.[ageKey] ?? techs[ageKey].cost : cost();
  const growth = p.development === 'boom' ? [12, 22, 30] :
    p.development === 'balanced' ? [10, 18, 26] : [10, 16, 22];
  const threshold = Math.min(p.workerCap, growth[Math.min(o.age, 2)]);
  const ageing = !!ageKey && pending.has(ageKey);
  const saving = !!ageKey && !ageing && workerCount >= threshold;
  // A local emergency buys defenders, but never consumes the last villager's
  // food. Boom invests first; pressure keeps a larger field force before banking.
  const forceFloor = p.development === 'boom' ? 0 : p.development === 'balanced' ? 3 : 6;
  const hardBank = (saving || (!!ageKey && o.age >= 1 && p.development !== 'pressure'
    && !emergency && (o.age === 1 || !ageing)))
    && (!emergency || o.food >= agePrice.food)
    && (o.age === 0 || (!!ageKey && o.age >= 1 && !emergency && p.development !== 'pressure')
      || army >= forceFloor || o.food >= agePrice.food * .75);
  let reserve = hardBank ? agePrice : cost(saving ? 100 : 50);
  const research = (key: string, buildingId: number, held = reserve) => {
    const t = techs[key], at = byId.get(buildingId);
    const expectedAt: BuildingKind | undefined = t && inca && (t.at === 'lumber-camp' || t.at === 'mill' || t.at === 'mining-camp')
      ? 'settlement'
      : t?.at;
    if (!t || !at || at.kind !== expectedAt || busy.has(at.id) || pending.has(key)
      || o.researched.includes(key) || o.age < t.age || (t.gate && !o.researched.includes(t.gate))
      || (t.at === 'blacksmith' && !p.investSmith)) return false;
    if (!pay({ kind: 'research', player: o.player, buildingId, tech: key },
      o.researchCosts?.[key] ?? t.cost, held)) return false;
    pending.add(key); busy.add(at.id); return true;
  };
  // Age funding has priority over every same-batch purchase, not just training.
  if (ageKey && research(ageKey, home.id, cost())) reserve = cost(50);
  const ready = (kind: BuildingKind) => own.find(e => e.kind === kind && e.buildProgress === undefined);
  // Paid foundations already own their wood. A castle or two distinct Castle
  // buildings can supply the imported gate; never manufacture that research.
  // Siege Workshop requires a completed Blacksmith (#405).
  const castleKinds: BuildingKind[] = ready('blacksmith')
    ? ['monastery', 'siege-workshop', 'university']
    : ['monastery', 'university'];
  const castleSites = castleKinds.filter(kind => own.some(e => e.kind === kind));
  const nextCastle = o.age === 2 && !o.researched.includes('automatic-661')
    && !own.some(e => e.kind === 'castle') && castleSites.length < 2
    ? castleKinds.find(kind => !castleSites.includes(kind)) : undefined;
  const castleWood = nextCastle ? FALLBACK_RULES.buildings[nextCastle].cost.wood : 0;
  const farms = own.filter(e => e.kind === 'farm');
  const producerKinds = ['barracks', 'archery-range', 'blacksmith', 'market'];
  const nextSecondary: BuildingKind | undefined = p.investSmith
    ? (!own.some(e => e.kind === 'blacksmith') ? 'blacksmith' : undefined)
    : !own.some(e => e.kind === marketPrereq)
      ? marketPrereq
      : ready(marketPrereq) && !own.some(e => e.kind === 'market')
        ? 'market'
        : undefined;
  const nextProducer = !own.some(e => e.kind === 'barracks') ? 'barracks'
    : o.age >= 1 && ready('barracks') && !own.some(e => e.kind === 'archery-range') ? 'archery-range'
      : o.age >= 1 && own.some(e => e.kind === 'archery-range') ? nextSecondary : undefined;
  const producerWood = farms.length >= 3 && nextProducer
    ? (nextProducer === 'settlement' ? 125 : FALLBACK_RULES.buildings[nextProducer].cost.wood)
    : 0;
  const buildingReserve = Math.max(castleWood, producerWood);
  const currentResource = (e: ObservedEntity): ResourceKind | undefined =>
    known.get(e.gatherTargetId ?? -1)?.resource ?? e.carrying?.kind;
  const goldBottleneck = saving && o.food >= agePrice.food && o.gold < agePrice.gold;
  const goldSurplus = o.age === 2 && !!ageKey && !ageing && agePrice.gold > 0
    && o.gold >= agePrice.gold && o.food < agePrice.food;
  const desiredGold = o.age === 0 ? 0 : goldSurplus ? 1 : Math.max(1, Math.round(workers.length *
    (goldBottleneck ? .4 : o.age === 2 && !ageing ? .22 : p.development === 'pressure' ? .2 : .14)));
  const desiredWood = Math.max(1, Math.round(workers.length * (o.wood > 400 ? .2 : .3)));
  const desired = { wood: desiredWood, gold: desiredGold, stone: 0,
    food: Math.max(1, workers.length - desiredWood - desiredGold) };
  const occupiedFarms = new Set(workers.filter(e => e.order === 'gather').map(e => e.gatherTargetId));
  const danger = (at: Point) => threats.some(e => distance(e, at) < 7);
  const sources = [...known.values()].filter(e => e.resource && (e.amount ?? 0) > 0
    && !isFishKind(e.node) && !danger(e) && distance(e, home) <= (e.resource === 'food' ? 24 : 40)
    && (e.kind === 'resource' || (e.kind === 'farm' && e.owner === o.player && e.buildProgress === undefined)
      || (e.resource === 'food' && (e.livestock || e.kind === 'sheep' || e.kind === 'deer')
        && (e.hp <= 0 || (e.owner === o.player && distance(e, home) <= 2.5)))));
  // The same eight-tile service radius as the input routine's CAMP_RANGE.
  // Price the recurring loaded + empty trip, not just the first walk from TC.
  const banksFor = (resource: ResourceKind) => own.filter(e => isBuilding(e.kind)
    && e.buildProgress === undefined
    && (e.kind === 'settlement'
      ? SETTLEMENT_ACCEPTS.includes(resource)
      : FALLBACK_RULES.buildings[e.kind].accepts.includes(resource)));
  const bankDistance = (node: typeof sources[number]) =>
    Math.min(...banksFor(node.resource!).map(b => distance(node, b)));
  const served = (node: typeof sources[number]) => bankDistance(node) <= 8;
  const workedWood = workers.filter(w => w.order === 'gather' && currentResource(w) === 'wood')
    .flatMap(w => { const node = known.get(w.gatherTargetId!); return node ? [node] : []; });
  const workedGold = workers.filter(w => w.order === 'gather' && currentResource(w) === 'gold')
    .flatMap(w => { const node = known.get(w.gatherTargetId!); return node ? [node] : []; });
  const campSites = own.filter(e => e.kind === woodCampKind);
  const mineCampSites = own.filter(e => e.kind === mineCampKind);
  // Save the actual first-camp price even BEFORE the scout reveals wood.
  // Previously the second farm spent 60 of 90 wood at 57/60s, before discovery.
  // The initial emergency plot remains available; paid camp foundations count.
  const woodInfrastructure = !campSites.length && farms.length > 0 ? campWoodPrice : 0;
  const foodWorkers = workers.filter(e => e.order === 'gather' && currentResource(e) === 'food').length;
  const naturalFood = sources.filter(e => e.resource === 'food' && e.kind !== 'farm' && served(e));
  const foodSupply = naturalFood.reduce((n, e) => n + (e.amount ?? 0), 0);
  // Farms are productive capacity, not an arbitrary single-plot prerequisite.
  // Keep a limited early bridge, then expand as food expires or workers grow.
  const farmTarget = Math.max(0, desired.food - Math.min(desired.food, Math.floor(foodSupply / 150)));
  const needFarm = farms.length < farmTarget && (foodWorkers < desired.food || o.food < agePrice.food);
  let site: ReturnType<typeof constructionScreen> | undefined;
  const legalSite = (kind: BuildingKind, at: Point, builders: number[]) => {
    const screen = site ??= constructionScreen(o);
    return screen.validSite(siteKindOf(kind), at) && builders.every(id => {
      const worker = byId.get(id);
      return worker && screen.approach(worker, at);
    });
  };
  let built = false;
  const builders = () => workers.filter(e => safe(e) && !protectedWorkers.has(e.id)
    && !e.carrying?.amount).sort((a, b) => Number(a.order !== 'idle') - Number(b.order !== 'idle')
      || Number(currentResource(a) === 'food') - Number(currentResource(b) === 'food') || a.id - b.id);
  const place = (kind: BuildingKind, price: Cost, parallelMiners?: ObservedEntity[]) => {
    if (built || (!(kind === 'farm' && parallelMiners) && own.some(e => e.kind === kind && e.buildProgress !== undefined))
      || resources.some(r => bank[r] < price[r])) return false;
    const available = parallelMiners ?? builders();
    if (!available.length) return false;
    const screen = site ??= constructionScreen(o);
    const candidates: Point[] = [];
    for (let y = -12; y <= 12; y++) for (let x = -12; x <= 12; x++)
      candidates.push({ x: Math.round(home.x) + x, y: Math.round(home.y) + y });
    candidates.sort((a, b) => distance(a, home) - distance(b, home)
      || distance(a, available[0]) - distance(b, available[0]) || a.y - b.y || a.x - b.x);
    for (const at of candidates) {
      if (danger(at) || !screen.validSite(siteKindOf(kind), at)) continue;
      const builder = available.find(w => screen.approach(w, at));
      if (!builder) continue;
      if (!pay({ kind: 'build', player: o.player, builderIds: [builder.id], building: kind, target: at }, price)) return false;
      protectedWorkers.add(builder.id); built = true; return true;
    }
    return false;
  };
  // Baseline paid work and critical housing/drop sites precede expansion.
  const critical = (c: typeof builds[number]) =>
    ['house', 'lumber-camp', 'mill', 'mining-camp', 'settlement'].includes(c.building);
  const acceptBuild = (c: typeof builds[number]) => {
    if (built || (c.building === 'blacksmith' && !p.investSmith)) return;
    if (c.building === 'farm' && !farmUnlocked()) return;
    if (own.some(e => e.kind === c.building && e.buildProgress !== undefined)) return;
    const price = buildingCostOf(c.building);
    // Apply the reserve to baseline farm proposals too, not only new farms.
    if (c.building === 'farm' && bank.wood < 60 + Math.max(woodInfrastructure,
      farms.length >= 3 ? buildingReserve : 0)) return;
    if (c.building === 'lumber-camp' && workedWood.length) {
      const unserved = workedWood.filter(n => bankDistance(n) > 8);
      if (!unserved.length) return;
      // Site the paid camp at the working patch, not an unrelated known wood.
      // All candidates use the existing observation-only legality screen.
      const anchor = unserved.slice().sort((a, b) =>
        unserved.reduce((n, e) => n + distance(a, e), 0)
        - unserved.reduce((n, e) => n + distance(b, e), 0) || a.id - b.id)[0];
      const candidates: Point[] = [];
      for (let y = -8; y <= 8; y++) for (let x = -8; x <= 8; x++)
        candidates.push({ x: Math.round(anchor.x) + x, y: Math.round(anchor.y) + y });
      candidates.sort((a, b) => unserved.reduce((n, e) => n + distance(a, e), 0)
        - unserved.reduce((n, e) => n + distance(b, e), 0) || distance(a, home) - distance(b, home)
        || a.y - b.y || a.x - b.x);
      const target = candidates.find(at => distance(at, anchor) <= 8 && !danger(at) && legalSite('lumber-camp', at, c.builderIds));
      if (target) c = { ...c, target };
    }
    if (price && legalSite(c.building, c.target, c.builderIds) && pay(c, price)) {
      built = true;
      c.builderIds.forEach(id => protectedWorkers.add(id));
    }
  };
  builds.filter(critical).forEach(acceptBuild);
  // Once ageing to Feudal or beyond, place a drop-off camp near an unserved
  // woodline or gold patch instead of waiting minutes for a baseline proposal.
  const placeCamp = (kind: 'lumber-camp' | 'mining-camp' | 'settlement', worked: ObservedEntity[]) => {
    const campPrice = kind === 'settlement' ? SETTLEMENT_COST : cost(0, 100);
    if (built || bank.wood < campPrice.wood) return;
    if (own.some(e => e.kind === kind && e.buildProgress !== undefined)) return;
    const unserved = worked.filter(n => bankDistance(n) > 8);
    if (!unserved.length) return;
    const anchor = unserved.slice().sort((a, b) =>
      unserved.reduce((n, e) => n + distance(a, e), 0)
      - unserved.reduce((n, e) => n + distance(b, e), 0) || a.id - b.id)[0];
    const available = builders();
    if (!anchor || !available.length) return;
    const screen = site ??= constructionScreen(o);
    const candidates: Point[] = [];
    for (let y = -8; y <= 8; y++) for (let x = -8; x <= 8; x++)
      candidates.push({ x: Math.round(anchor.x) + x, y: Math.round(anchor.y) + y });
    candidates.sort((a, b) => unserved.reduce((n, e) => n + distance(a, e), 0)
      - unserved.reduce((n, e) => n + distance(b, e), 0) || distance(a, home) - distance(b, home)
      || a.y - b.y || a.x - b.x);
    for (const at of candidates) {
      if (distance(at, anchor) > 8 || danger(at) || !screen.validSite(siteKindOf(kind), at)) continue;
      const builder = available.find(w => screen.approach(w, at));
      if (!builder) continue;
      if (pay({ kind: 'build', player: o.player, builderIds: [builder.id], building: kind, target: at }, campPrice)) {
        protectedWorkers.add(builder.id);
        built = true;
      }
      break;
    }
  };
  if (o.age >= 1 || ageing) {
    if (!campSites.length) placeCamp(woodCampKind, workedWood);
    else if (o.age >= 1 && (!mineCampSites.length || (inca && workedGold.some(n => bankDistance(n) > 8)))) {
      placeCamp(mineCampKind, workedGold);
    }
  }
  // Reuse the baseline's proposed builder for a farm only if it was proposing a
  // discretionary building; ongoing construction is never interrupted.
  for (const c of builds.filter(c => !critical(c))) for (const id of c.builderIds)
    if (byId.get(id) && safe(byId.get(id)!)) protectedWorkers.delete(id);
  // Establish a small food bridge, then fund the gate before unlimited farm
  // expansion. Supplemental construction must not cancel an accepted builder.
  for (const c of out) if (c.kind === 'build') c.builderIds.forEach(id => protectedWorkers.add(id));
  // A funded producer grant from the site-recovery stage must not lose its
  // budget or builder to discretionary farms in this stage.
  if (!built) builds.filter(c => producerKinds.includes(c.building)).forEach(acceptBuild);
  if (!built && o.age >= 1 && nextProducer && nextProducer !== 'barracks' && (farms.length >= 3 || foodSupply >= 450)) {
    const producerCost = nextProducer === 'settlement' ? cost(0, 125) : FALLBACK_RULES.buildings[nextProducer].cost;
    place(nextProducer, producerCost);
  }
  if (nextCastle && (farms.length >= 3 || foodSupply >= 450))
    place(nextCastle, FALLBACK_RULES.buildings[nextCastle].cost);
  // Farms require a completed Mill (or Inca Settlement) (#405).
  if (!built && needFarm && !own.some(e => e.kind === marketPrereq)) {
    place(marketPrereq, cost(0, marketPrereq === 'settlement' ? 125 : FALLBACK_RULES.buildings.mill.cost.wood));
  }
  if (needFarm && farmUnlocked() && bank.wood >= 60 + woodInfrastructure && (farms.length < 3 || ready('barracks'))
    && (farms.length < 6 || ready('archery-range') || o.age === 0))
    if (farms.length < 3 || bank.wood >= 60 + buildingReserve) place('farm', cost(0, 60));
  if (!built) builds.filter(c => !critical(c)).forEach(acceptBuild);
  for (const c of out) if (c.kind === 'build') c.builderIds.forEach(id => protectedWorkers.add(id));
  // investSmith=false must not make the Castle prerequisite impossible; Market
  // requires a completed Mill (or Inca Settlement) first (#405).
  if (!built && o.age === 1 && ready('archery-range') && !p.investSmith && !own.some(e => e.kind === 'market')) {
    if (!own.some(e => e.kind === marketPrereq)) {
      place(marketPrereq, cost(0, marketPrereq === 'settlement' ? 125 : FALLBACK_RULES.buildings.mill.cost.wood));
    } else if (ready(marketPrereq)) {
      place('market', cost(0, 175));
    }
  }
  if (!built && nextCastle) place(nextCastle, FALLBACK_RULES.buildings[nextCastle].cost);
  const infrastructureReserve = !ready('barracks') && farms.length >= 3 ? 175 :
    o.age >= 1 && !ready('archery-range') && farms.length >= 6 ? 175 : 0;
  if (!built && needFarm && farmUnlocked() && bank.wood >= 60 + Math.max(infrastructureReserve, woodInfrastructure,
    farms.length >= 3 ? buildingReserve : 0))
    place('farm', cost(0, 60));
  // Recover any orphaned foundation using an ordinary right-click.
  for (const foundation of own.filter(e => isBuilding(e.kind) && e.buildProgress !== undefined)) {
    if (workers.some(e => e.buildTargetId === foundation.id)) continue;
    const screen = site ??= constructionScreen(o);
    if (!isBuilding(foundation.kind) || !screen.clear(siteKindOf(foundation.kind), foundation)) continue;
    const builder = builders().find(w => screen.approach(w, foundation));
    if (!builder) continue;
    orders.push({ kind: 'order', player: o.player, entityIds: [builder.id],
      target: { x: foundation.x, y: foundation.y }, targetId: foundation.id });
    protectedWorkers.add(builder.id);
  }
  const trainWorker = () => {
    if (workerCount >= p.workerCap || busy.has(home.id) || population >= o.populationCap) return;
    // Before the growth threshold, invest in income; afterwards protect age food.
    // With 10–13 workers and a known wood source, test investing in growth
    // while waiting on the Dark Age gate. Known wood may not be accessible.
    let held = 0;
    if (saving && !ageing && !pending.has(ageKey)) {
      const isBalancedDark = o.age === 0 && p.development === 'balanced';
      const inGrowthRange = workerCount >= 10 && workerCount < 14;
      const gateNotResearched = !o.researched.includes('automatic-659');
      const hasWood = sources.some(s => s.resource === 'wood');

      if (isBalancedDark && inGrowthRange && gateNotResearched && !emergency && hasWood) {
        held = 0; // Reduce to zero for growth
      } else {
        held = agePrice.food; // Keep original behavior
      }
    }
    if (pay({ kind: 'train', player: o.player, buildingId: home.id, unit: 'villager' },
      cost(50), cost(held))) { workerCount++; population++; busy.add(home.id); }
  };
  trainWorker();
  // Early Loom is useful under pressure, but never queue it in front of growth.
  for (const c of commands) if (c.kind === 'research' && !techs[c.tech]?.gate)
    research(c.tech, c.buildingId, c.tech === 'loom' ? cost() : reserve);
  // Once income is established, paid eco upgrades are useful without raiding the
  // age account. Their prerequisites and costs were checked against the input.
  if (p.development !== 'pressure' && workers.length >= 12) {
    // Research Double-Bit Axe as soon as the lumber camp finishes (+20% wood
    // across all of Feudal/Castle); Horse Collar waits behind age banking.
    for (const key of ['double-bit-axe', 'horse-collar']) {
      const at = ready(inca ? 'settlement' : techs[key].at);
      const ecoHeld = key === 'double-bit-axe'
        ? cost(50, woodInfrastructure)
        : o.age >= 1 && !saving ? cost(50, woodInfrastructure)
          : { ...reserve, wood: Math.max(reserve.wood, woodInfrastructure) };
      if (at) research(key, at.id, ecoHeld);
    }
  }
  for (const c of commands) if (c.kind === 'train' && c.unit !== 'villager') {
    const at = byId.get(c.buildingId), unit = FALLBACK_RULES.units[c.unit];
    if (!at || busy.has(at.id) || population >= o.populationCap) continue;
    if (!unit) {
      if (!inca || !/^dat-unit-\d+$/.test(c.unit)) continue;
      const held = { ...reserve, wood: Math.max(needFarm ? 60 : 0, buildingReserve) };
      if (pay(c, cost(60, 0, 30), held)) { busy.add(at.id); population++; }
      continue;
    }
    if ((unit.age ?? 0) > o.age) continue;
    if (['man-at-arms', 'crossbowman', 'arbalester'].includes(c.unit) && !o.researched.includes(c.unit)) continue;
    if (c.unit === 'militia' && o.researched.includes('man-at-arms')) continue;
    const held = { ...reserve, wood: Math.max(needFarm ? 60 : 0, buildingReserve) };
    if (pay(c, unit.cost, held)) { busy.add(at.id); population++; }
  }
  // Keep productive assignments stable. Rebalance at most one non-idle worker
  // per call, with a surplus margin; never interrupt a banking load.
  const counts = { food: 0, wood: 0, gold: 0, stone: 0 };
  workers.forEach(e => { const r = currentResource(e); if (e.order === 'gather' && r) counts[r]++; });
  // A wood relocation must be a genuine patch change (#420): outside the
  // engine's continuation range of the node the lumberjack already works,
  // worth its one-time walk out of the saved loaded+empty bank trip, holding
  // at least one load, and not a tree the engine already moved this worker
  // off. Anything less clears an active route to save seconds of banking.
  const relocatable = (w: ObservedEntity, from: ObservedEntity | undefined,
    n: ObservedEntity): boolean => !!from
    && distance(from, n) > WOOD_CONTINUATION_RANGE
    && 2 * (bankDistance(from) - bankDistance(n)) > distance(w, n)
    && (n.amount ?? 0) >= FALLBACK_RULES.carryCapacity
    && !wood?.bounced.has(`${w.id}:${n.id}`);
  let retasked = false;
  for (const w of workers.filter(e => safe(e) && !protectedWorkers.has(e.id))
    .sort((a, b) => Number(a.order !== 'idle') - Number(b.order !== 'idle') || a.id - b.id)) {
    const current = currentResource(w);
    const currentNode = known.get(w.gatherTargetId ?? -1);
    // Empty lumberjacks may relocate to a served patch, including on a return
    // leg. Do not abandon a load, and do not oscillate within one camp: only
    // a worthwhile patch change may clear the route the engine already has
    // this worker walking or chopping (#420).
    const relocateWood = current === 'wood' && currentNode && !served(currentNode)
      && sources.some(n => n.resource === 'wood' && served(n) && relocatable(w, currentNode, n));
    // An empty return leg is the reliable post-deposit opportunity. Requiring
    // "not moving" misses it, while waiting for a surplus of two can leave zero
    // gold miners forever. Count target assignments BEFORE the first deposit.
    const urgentGold = desired.gold > counts.gold && counts.gold === 0
      && sources.some(n => n.resource === 'gold');
    const surplus = current && counts[current] > desired[current]
      + (urgentGold || current === 'stone' ? 0 : 1);
    if (w.order !== 'idle' && (retasked || w.carrying?.amount
      || !current || (!relocateWood && !surplus))) continue;
    const ranked = (['food', 'wood', 'gold'] as const).slice().sort((a, b) =>
      (desired[b] - counts[b]) - (desired[a] - counts[a]));
    if (relocateWood) ranked.sort((a, b) => Number(b === 'wood') - Number(a === 'wood'));
    else if (urgentGold) ranked.sort((a, b) => Number(b === 'gold') - Number(a === 'gold'));
    let target: typeof sources[number] | undefined;
    for (const r of ranked) {
      if (w.order !== 'idle' && !(relocateWood && r === 'wood') && (r === current || counts[r] >= desired[r])) continue;
      target = sources.filter(e => e.resource === r && (e.kind !== 'farm' || !occupiedFarms.has(e.id))
        && (r !== 'wood' || !wood?.bounced.has(`${w.id}:${e.id}`))
        && (!(relocateWood && r === 'wood') || (served(e) && relocatable(w, currentNode, e))))
        .sort((a, b) => Number(!served(a)) - Number(!served(b))
          || (distance(w, a) + 2 * bankDistance(a)) - (distance(w, b) + 2 * bankDistance(b))
          || Number(!visible.has(a.id)) - Number(!visible.has(b.id))
          || Number(a.kind !== 'farm' && a.hp > 0) - Number(b.kind !== 'farm' && b.hp > 0)
          || distance(w, a) - distance(w, b) || a.id - b.id)[0];
      if (target) break;
    }
    // No worthwhile served patch: keep chopping the tree the engine chose
    // rather than falling through to an unrelated resource swap.
    if (!target || (relocateWood && target.resource !== 'wood')) continue;
    if (w.order !== 'idle') { retasked = true; if (current) counts[current]--; }
    counts[target.resource!]++;
    if (target.kind === 'farm') occupiedFarms.add(target.id);
    orders.push({ kind: 'order', player: o.player, entityIds: [w.id],
      target: { x: target.x, y: target.y }, ...(visible.has(target.id) ? { targetId: target.id } : {}) });
  }
  // Preserve tactical order sequence; economy never appends an override for
  // a protected actor. Public input/engine validators remain authoritative.
  // Only after baseline allocation/spending: append one parallel plot without
  // changing its commands, stealing a loaded miner, or adding a second retask.
  const foundations = farms.filter(e => e.buildProgress !== undefined);
  if (!built && !retasked && p.development === 'balanced' && o.age === 2 && saving
    && o.researched.includes('automatic-661') && !o.researched.includes('imperial-age')
    && !pending.has('imperial-age')
    && !commands.some(c => (c.kind === 'research' && c.tech === 'imperial-age')
      || (c.kind === 'order' && c.queue))
    && o.food < 1000 && o.gold >= 1000 && bank.gold >= 800 && bank.wood >= 120
    && !threats.length && needFarm
    && foodWorkers >= farms.length - foundations.length && foundations.length === 1
    && workers.some(w => w.order === 'build' && w.buildTargetId === foundations[0].id)
    && !orders.some(c => c.kind === 'order' && c.entityIds.some(id =>
      byId.get(id)?.kind === 'villager' && byId.get(id)?.order !== 'idle'))) {
    // Count actual assignments, including loaded miners; only the chosen
    // builder must be empty. Memory-only nodes and cargo labels are not proof.
    const miners = workers.filter(w => {
      const node = visible.get(w.gatherTargetId ?? -1);
      return w.order === 'gather' && node?.kind === 'resource' && node.owner === 0
        && node.resource === 'gold' && node.node === 'gold' && node.hp > 0 && (node.amount ?? 0) > 0;
    });
    const named = new Set([...commands, ...orders, ...out].flatMap(c =>
      'entityIds' in c ? c.entityIds : 'builderIds' in c ? c.builderIds : []));
    if (miners.length >= 3) {
      const screen = site ??= constructionScreen(o);
      const available = miners.filter(w => safe(w) && !protectedWorkers.has(w.id)
        && !named.has(w.id) && !w.carrying?.amount && !w.carryingRelic && !screen.dangerous(w));
      if (!screen.dangerous(home)) place('farm', cost(0, 60), available);
    }
  }
  // Record every wood order this stage proposes so a later observation can
  // tell an engine bounce (target moved off our proposal) from our own retask.
  // Non-wood orders clear the record: the next target change is ours, not a
  // rejection. Coordinate-only orders are unclassifiable and clear too.
  if (wood) for (const c of orders) {
    if (c.kind !== 'order') continue;
    for (const id of c.entityIds) {
      if (byId.get(id)?.kind !== 'villager') continue;
      const at = c.targetId === undefined ? undefined : known.get(c.targetId);
      if (at?.resource === 'wood') wood.proposed.set(id, at.id);
      else wood.proposed.delete(id);
    }
  }
  return [...orders, ...out];
}
