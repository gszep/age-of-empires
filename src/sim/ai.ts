import type { BuildingKind, Command, EntityKind, PlayerId, ResourceKind, UnitKind } from './types';
import { isBuilding, isFishKind } from './data';
import { distance } from './nav';
import type { SimulationObservation } from './observe';
import { DOCK_WOOD, FISHING_SHIP_WOOD, fishingWater, fishingDockSite, fishingOrders, fishingProducer, plannedWood } from './ai-fishing';
import { CASTLE_STONE, RAM_GOLD, RAM_WOOD, SIEGE_WORKSHOP_WOOD, TREBUCHET_BUDGET, enemyWonderDeadline, observedEnemy, siegePlan } from './ai-siege';
import { observedBuildingSites } from './ai-placement';

interface Spotted {
  id: number; kind: string; owner: PlayerId | 0; x: number; y: number; hp: number;
  resource?: ResourceKind; node?: string; amount?: number; training?: unknown; researching?: unknown;
  buildProgress?: number; order?: string;
  livestock?: boolean;
}


/**
 * Which resource each villager works, by its place in the line.
 *
 * Food is what everything costs -- a villager, a militia, and every age -- and
 * three-food-two-wood-one-gold ended matches with twelve hundred wood banked
 * and twenty food, which is a lumber yard rather than an economy. But cutting
 * wood to one in six was worse in a way that took a while to see: the first
 * hundred wood buys the lumber camp and the next hundred and seventy-five the
 * barracks, so halving wood income pushed the first militia out past
 * twenty-five minutes and the strategy could no longer finish off an opponent
 * who did nothing at all. Five food, two wood and a gold in eight keeps both.
 */
const ASSIGNMENT: ResourceKind[] = [
  'food', 'wood', 'food', 'gold', 'food', 'wood', 'food', 'food',
  // The second eight lean wood. The opening split above is tuned for the
  // Dark Age's eight villagers; every Feudal purchase after it -- barracks,
  // range, blacksmith, houses, every farm -- prices in wood, and with two
  // lumberjacks in eight the range arrived at minute eighteen and the
  // blacksmith never (measured, seed 1).
  'wood', 'food', 'wood', 'gold', 'food', 'wood', 'food', 'food',
];

/**
 * Food that walks. These observe exactly like a berry bush -- `resource:
 * 'food'` and an `amount` -- and were invisible to this strategy only because
 * it asked for `kind === 'resource'`, so the whole Dark Age food opening went
 * past it and its economy ran on berries and farms.
 *
 * The boar is deliberately not here. It has seventy-five hit points and hits
 * back for seven, and AoE2's answer is to lure it home with one villager while
 * the rest wait -- a manoeuvre, not a gather order. Sending two villagers at
 * one loses both. Recorded in `docs/backlog.md`.
 */
const HERD: string[] = ['sheep', 'deer'];
// Legacy observations have no identity flag. Keep their sheep/deer decisions
// unchanged; new imported livestock arrives only through the public wire.
const livestock = (e: Spotted | undefined): boolean => !!e && (e.livestock === true || e.kind === 'sheep');
const dinnerAnimal = (e: Spotted | undefined): boolean => !!e && (HERD.includes(e.kind) || livestock(e));
/** Strategy staging distance around a completed TC, not an engine sheep rule.
 * Promisory/gatherers.per moves livestock to precise points by the TC; our
 * observation-only adapter uses its centre and this arrival tolerance. */
const HERD_HOME_RADIUS = 2.5;

const HOUSE_SPOTS: { x: number; y: number }[] = [
  { x: -1, y: -4 }, { x: 2, y: -4 }, { x: -4, y: -2 }, { x: 5, y: -4 }, { x: -4, y: 1 },
  { x: 8, y: -4 }, { x: -7, y: -2 }, { x: 8, y: -1 }, { x: -7, y: 1 }, { x: 5, y: 7 },
];
/**
 * Where the archery range goes. Reaching the Feudal Age and then fighting the
 * rest of the match with Dark Age militia is most of an age wasted: the range
 * is what the age opened, and an archer outranges everything the other side
 * has until it builds one too.
 */
const RANGE_SPOTS: { x: number; y: number }[] = [
  { x: 4, y: 6 }, { x: -5, y: 6 }, { x: 7, y: 2 }, { x: -8, y: 2 }, { x: 4, y: -7 },
];
const BARRACKS_SPOTS: { x: number; y: number }[] = [
  { x: 1, y: 5 }, { x: -2, y: 5 }, { x: 4, y: 4 }, { x: 1, y: -6 }, { x: -5, y: -4 },
];
/**
 * Where farms go: a ring around the town center, far enough out that they do
 * not sit inside it -- a town center is two tiles of radius and a farm one and
 * a half, so the old spots were inside it once a placement had to be genuinely
 * clear.
 *
 * The count is a decision, and it has been measured at both ends: twelve
 * spots once fed a boom that drew six of sixteen matches at the old
 * 1800-second clock, six spots starved the Castle Age out of existence. Ten
 * is the Q1 rebalance's answer, bought together with the blacksmith's
 * finishing power and the 2400-second measurement clock; the batch
 * distribution is on issue #124.
 */
const FARM_SPOTS: { x: number; y: number }[] = [
  { x: -4, y: 3 }, { x: -4, y: -2 }, { x: -1, y: 4 }, { x: 3, y: 4 }, { x: -7, y: 3 },
  { x: -7, y: -2 }, { x: 3, y: -5 }, { x: 6, y: 4 }, { x: 6, y: -5 }, { x: -10, y: 1 },
];

/**
 * Where a farm venue goes when no forage node ever drew a camp (#405): farms
 * stay locked until a Mill (or Inca Settlement) completes, so a foodless map
 * still needs one beside home. Kept clear of the house, barracks and farm
 * rings so it consumes no planned spot.
 */
const VENUE_SPOTS: { x: number; y: number }[] = [
  { x: 0, y: 8 }, { x: -3, y: -8 }, { x: 6, y: -8 }, { x: -9, y: -6 }, { x: 9, y: 6 },
];

/**
 * Drop sites, and which resource each one banks. On a full-size map the
 * nearest trees are twenty tiles out, and a villager that walks that twice for
 * ten wood is not an economy — it is a queue. AoE2's answer is a camp by the
 * resource, and it is the difference between the two.
 */
const CAMPS: { resource: ResourceKind; building: 'lumber-camp' | 'mining-camp' | 'mill' }[] = [
  { resource: 'wood', building: 'lumber-camp' },
  { resource: 'gold', building: 'mining-camp' },
  { resource: 'food', building: 'mill' },
];
const CAMP_COST_WOOD = 100;
/** How far from home food still counts as food you are eating. */
const FOOD_WALK = 20;
/** Food in hand above which nothing more needs planting today. */
const FOOD_COMFORTABLE = 400;
/**
 * What the next age costs, in the order they come. Written out here like every
 * other price this strategy knows (a house is 25 wood, a barracks 175): a
 * strategy sees only its observation, and the observation carries what it has
 * researched rather than what everything costs.
 *
 * Ageing up is the whole difference between a Dark Age militia war and a match
 * in which the market, the archery range, the stable, the blacksmith, the
 * monastery, the siege workshop and the castle exist at all.
 */
const AGE_UP: { tech: string; food: number; gold: number }[] = [
  { tech: 'feudal-age', food: 500, gold: 0 },
  { tech: 'castle-age', food: 800, gold: 200 },
  { tech: 'imperial-age', food: 1000, gold: 800 },
];
/**
 * Technologies worth buying with what is left over, in the order it wants
 * them, and the building each happens at. Only ones this strategy actually
 * builds somewhere for: a wish list naming a blacksmith it never puts up
 * would be a list of commands that are always refused.
 *
 * Prices are written out like every other price here, because a strategy sees
 * only its observation and the observation carries what it has researched
 * rather than what everything costs. Ages are written out for the same
 * reason: the engine enforces the DAT's own `requiresAge` for real, and a
 * wish that names an age it cannot have yet is a command its venue refuses
 * for the whole age before it, starving every entry behind it (#124).
 *
 * Every price, age and prerequisite below is the DAT's own row, probed from
 * the owned depot on 2027-01-01 (Fletching 199, Iron Casting 68, Double-Bit
 * Axe 202, Arbalester 237 and the rest); a price written higher than the
 * DAT's would only wait, while one written lower would be refused for ever.
 * Dependencies are listed before their dependents, so a wish that is refused
 * cannot starve the line behind it. #124's `finishing` control plays the
 * list as it stood after Q2: seven entries long.
 */
/**
 * The civilisations whose imported tech trees these prices were pinned from.
 * The open-content fallback carries none of the finishing lines, so proposing
 * them there is a command the venue refuses for the whole match (#86's
 * always-refused wish): measured, the fallback's two refused commands a
 * match became one hundred and seventy-four the moment the economy lines
 * fired against its table. Britons and Inca are the selected roster; a
 * third civilisation extends this set with its own pins.
 */
const FINISHING_CIVILIZATIONS: string[] = ['britons', 'incas'];
const WISH_LIST: {
  tech: string;
  at: 'town-center' | 'barracks' | 'archery-range' | 'blacksmith'
    | 'lumber-camp' | 'mining-camp' | 'mill';
  age: number;
  food: number; wood: number; gold: number;
  finishing?: boolean;
}[] = [
  { tech: 'loom', at: 'town-center', age: 0, food: 0, wood: 0, gold: 50 },
  { tech: 'man-at-arms', at: 'barracks', age: 1, food: 100, wood: 0, gold: 40 },
  // The blacksmith lines are the best value in the tree (Q2): +1 attack or
  // armour for every soldier at once, for the price of two of them. #124
  // finishes the set -- one attack and one armour line per age, each behind
  // the one before it exactly as the DAT sequences them.
  { tech: 'fletching', at: 'blacksmith', age: 1, food: 100, wood: 0, gold: 50 },
  { tech: 'forging', at: 'blacksmith', age: 1, food: 150, wood: 0, gold: 0 },
  { tech: 'padded-archer-armor', at: 'blacksmith', age: 1, food: 100, wood: 0, gold: 0 },
  { tech: 'scale-mail-armor', at: 'blacksmith', age: 1, food: 100, wood: 0, gold: 0 },
  { tech: 'crossbowman', at: 'archery-range', age: 2, food: 175, wood: 0, gold: 100 },
  { tech: 'bodkin-arrow', at: 'blacksmith', age: 2, food: 200, wood: 0, gold: 100, finishing: true },
  { tech: 'iron-casting', at: 'blacksmith', age: 2, food: 220, wood: 0, gold: 120, finishing: true },
  { tech: 'leather-archer-armor', at: 'blacksmith', age: 2, food: 150, wood: 0, gold: 150, finishing: true },
  { tech: 'chain-mail-armor', at: 'blacksmith', age: 2, food: 200, wood: 0, gold: 100, finishing: true },
  // The economy lines. Its own measured deaths were a wood bank that bought
  // nothing and farms that ran food-dead beside a gold mountain, and these
  // four are the DAT's answers to exactly those two. The Inca cannot build
  // the camps or the mill (#321); the DAT lists their Settlement2556 as a
  // research venue for all four, so the settlement is where they are bought.
  { tech: 'double-bit-axe', at: 'lumber-camp', age: 1, food: 100, wood: 50, gold: 0, finishing: true },
  { tech: 'gold-mining', at: 'mining-camp', age: 1, food: 100, wood: 75, gold: 0, finishing: true },
  { tech: 'horse-collar', at: 'mill', age: 1, food: 75, wood: 75, gold: 0, finishing: true },
  { tech: 'heavy-plow', at: 'mill', age: 2, food: 125, wood: 125, gold: 0, finishing: true },
  { tech: 'bracer', at: 'blacksmith', age: 3, food: 300, wood: 0, gold: 200, finishing: true },
  { tech: 'blast-furnace', at: 'blacksmith', age: 3, food: 275, wood: 0, gold: 225, finishing: true },
  { tech: 'ring-archer-armor', at: 'blacksmith', age: 3, food: 250, wood: 0, gold: 250, finishing: true },
  { tech: 'plate-mail-armor', at: 'blacksmith', age: 3, food: 300, wood: 0, gold: 150, finishing: true },
  // The units those lines were arming, upgraded in the DAT's own order so
  // each stands behind its predecessor.
  { tech: 'long-swordsman', at: 'barracks', age: 2, food: 150, wood: 0, gold: 65, finishing: true },
  { tech: 'two-handed-swordsman', at: 'barracks', age: 3, food: 200, wood: 0, gold: 100, finishing: true },
  { tech: 'champion', at: 'barracks', age: 3, food: 650, wood: 0, gold: 350, finishing: true },
  { tech: 'arbalester', at: 'archery-range', age: 3, food: 450, wood: 0, gold: 350, finishing: true },
];

/**
 * How many soldiers are worth keeping before saving for the age. Below this it
 * builds the army first: a player with nothing standing loses the match long
 * before the age arrives. Above it, every fifty food spent on another militia
 * is fifty food the age is waiting for.
 *
 * Measured twice. Banking with no floor at all stalled four of sixteen matches
 * into timeouts, because neither side ever fielded enough to finish the other
 * off. A single floor of five did the same once the Feudal Age was reached:
 * the strategy held exactly five soldiers and saved for the Castle Age
 * forever. So the floor rises with the age -- an army the age can afford.
 */
// None in the Dark Age: a barracks that now stands by minute seven bought
// militia with the Feudal Age's food, and three of them plus the raze gate
// turned every match into a mutual Dark Age raid decided by minute fifteen.
// The barracks itself still goes up early -- it is the range's and the
// man-at-arms' prerequisite -- but the army waits for the age that arms it.
// Ten in the Feudal Age was never reached: a grinding front keeps the
// standing army at six or seven for the whole war, so the age fund never
// started. Measured at six, eight and ten across paired batches: six and
// eight bought four to ten Castle Ages and four timeout draws each; ten is
// the decisive setting, and the Castle Age arrives in the won game's tail,
// where the reseeded farms and the pooled army can finally afford it.
const ARMY_BEFORE_AGE = [0, 10, 16];
/**
 * How many villagers to keep, by age. Eight is an opening, not an economy: it
 * is enough to reach the Feudal Age and nowhere near the eight hundred food
 * and two hundred gold the Castle Age wants. AoE2 players keep making them all
 * game; this at least keeps making them each time the age moves on.
 */
const VILLAGERS_BY_AGE = [8, 18, 22, 22];
/** How far a resource may be from a drop site before one is worth building. */
const CAMP_RANGE = 8;
const CAMPS_PER_RESOURCE = 3;
/**
 * Where a camp goes: between the resource and home, which is where a player
 * puts one and the only side of the node that shortens anything. A camp on the
 * far side is a hundred wood that leaves the walk exactly as long as it was.
 * The candidates fan out from that line, and the radius steps out, so a
 * blocked spot is retried nearby rather than behind the trees.
 */
const CAMP_FAN = [0, 0.35, -0.35, 0.7, -0.7, 1.05, -1.05, 1.4];
const CAMP_RADII = [2.5, 3.5, 4.5];
const BANKS: Record<string, ResourceKind[]> = {
  'town-center': ['food', 'wood', 'gold', 'stone'],
  'lumber-camp': ['wood'],
  'mining-camp': ['gold', 'stone'],
  mill: ['food'],
  settlement: ['food', 'wood', 'gold', 'stone'],
};

// Pinned INCAS.json / DAT civ21: resource263 = 2550; tree disables
// 68/562/584/74. Settlement2556 costs 125 wood and serves all four resources.
// Like the existing Briton price/roster knowledge, these are public content
// facts, not reads of game state. The imported profile key is "incas".
const CHAMPI: UnitKind[] = ['dat-unit-2550', 'dat-unit-2588', 'dat-unit-2552', 'dat-unit-2554'];

/**
 * The example strategy: gather food/wood/gold, keep housing ahead of
 * population, build a barracks, train villagers and militia, and attack with
 * groups of three. It sees only its canonical observation and acts only
 * through public commands.
 */
export interface ExampleAiOptions {
  /** Q2's control: `false` plays the strategy as it was before the
   * blacksmith, so the two can be run against each other and measured. */
  blacksmith?: boolean;
  fishing?: boolean;
  /** Control for measuring the livestock-return strategy against its baseline. */
  herding?: boolean;
  /** Control for measuring the late-game siege policy. */
  siege?: boolean;
  /** Technologies already rejected by the host as unknown in this ruleset. */
  unavailableTechs?: ReadonlySet<string>;
  /** #124's control: `false` plays the strategy as it was before the
   * finishing repertoire -- the Castle and Imperial blacksmith lines, the
   * economy technologies, the unit upgrades and the Castle-Age ram plan --
   * so the two can be run against each other and measured. */
  finishing?: boolean;
}

const ARMY_UNIT_KINDS = new Set<string>([
  'militia', 'man-at-arms', 'long-swordsman', 'two-handed-swordsman', 'champion',
  'archer', 'crossbowman', 'arbalester',
]);

export function exampleAiCommands(
  observation: SimulationObservation, options: ExampleAiOptions = {},
): Command[] {
  if (observation.winner || observation.teamVictory || observation.defeated?.includes(observation.player)) return [];
  const player = observation.player;
  const commands: Command[] = [];
  const obsEntities = observation.entities;
  const obsMemory = observation.memory;
  const totalKnown = obsEntities.length + obsMemory.length;
  // Visible entities plus fogged memory: everything legitimately known.
  type OwnEntity = SimulationObservation['entities'][number];
  const known = new Array<Spotted>(totalKnown);
  const mine: OwnEntity[] = [];
  const villagers: OwnEntity[] = [];
  const resourceNodesByKind: Record<ResourceKind, Spotted[]> = { food: [], wood: [], gold: [], stone: [] };
  const nonFishResourcesByKind: Record<ResourceKind, Spotted[]> = { food: [], wood: [], gold: [], stone: [] };
  let enemySoldiersCount = 0;
  let enemyTcVisible: Spotted | undefined;

  let kIdx = 0;
  for (let i = 0, len = obsEntities.length; i < len; i++) {
    const e = obsEntities[i];
    known[kIdx++] = e;
    if (e.owner === player) {
      mine.push(e);
      if (e.kind === 'villager') villagers.push(e);
    } else if (observedEnemy(observation, e.owner)) {
      if (e.kind === 'town-center' && !enemyTcVisible) enemyTcVisible = e;
      if (e.hp > 0 && e.kind !== 'villager' && !isBuilding(e.kind as EntityKind)) enemySoldiersCount++;
    }
    if (e.kind === 'resource' && e.resource && (e.amount ?? 1) > 0) {
      resourceNodesByKind[e.resource].push(e);
      if (!isFishKind(e.node)) nonFishResourcesByKind[e.resource].push(e);
    }
  }
  for (let i = 0, len = obsMemory.length; i < len; i++) {
    const m = obsMemory[i];
    known[kIdx++] = m;
    if (!enemyTcVisible && m.kind === 'town-center' && observedEnemy(observation, m.owner)) {
      enemyTcVisible = m;
    }
    if (m.kind === 'resource' && m.resource && (m.amount ?? 1) > 0) {
      resourceNodesByKind[m.resource].push(m);
      if (!isFishKind(m.node)) nonFishResourcesByKind[m.resource].push(m);
    }
  }
  let visibleIds: Set<number> | undefined;
  const isVisibleId = (id: number): boolean => {
    if (!visibleIds) {
      visibleIds = new Set<number>();
      for (let i = 0, len = obsEntities.length; i < len; i++) visibleIds.add(obsEntities[i].id);
    }
    return visibleIds.has(id);
  };

  const inca = observation.civilization === 'incas';
  // Keep one Champi on the opening scout duty, including after its upgrade.
  // Later recruits join the army; a lone Kamayuk or Slinger is never a scout.
  // Bounded strategy approximation: lowest observed owned Champi id wins.
  // Losing the original therefore pulls the oldest surviving paid recruit
  // onto scout duty. No hidden spawn history or non-serializable AI memory.
  let champiScout: Spotted | undefined;
  if (inca) {
    for (let i = 0; i < mine.length; i++) {
      const e = mine[i];
      if (CHAMPI.includes(e.kind as UnitKind) && (!champiScout || e.id < champiScout.id)) {
        champiScout = e;
      }
    }
  }
  // Everything that fights. The army is not militia any more once the Feudal
  // Age opens the archery range, and the attack, the endgame raze and the
  // decision to keep saving all count soldiers rather than militia.
  const army = mine.filter(
    e => ARMY_UNIT_KINDS.has(e.kind)
      || (inca && CHAMPI.includes(e.kind as UnitKind) && e.id !== champiScout?.id));
  const siege = options.siege === false ? undefined
    : siegePlan(observation, army.length, options.finishing !== false);
  const stoneWorkers = new Set(villagers.map((_, index) => index)
    .filter(index => ASSIGNMENT[index % ASSIGNMENT.length] !== 'food').slice(-2));
  const wantedResource = (index: number): ResourceKind => siege?.gatherStone && stoneWorkers.has(index)
    ? 'stone' : ASSIGNMENT[index % ASSIGNMENT.length];
  const militia = army;
  const deadline = enemyWonderDeadline(observation);
  const tc = mine.find(e => e.kind === 'town-center');
  const water = options.fishing === false ? undefined : fishingWater(observation);
  const dock = mine.find(e => e.kind === 'dock');
  const barracks = mine.find(e => e.kind === 'barracks');
  const direction = tc && tc.x < observation.mapWidth / 2 ? 1 : -1;
  const place = (offset: { x: number; y: number }) =>
    tc ? { x: tc.x + direction * offset.x, y: tc.y + offset.y } : offset;

  // A foundation is already paid for. Recover unstaffed houses, docks,
  // castles and siege workshops before buying another building or assigning
  // gatherers; a builder walking there counts just as much as one hammering.
  // Presence of buildProgress means unfinished, even if its rounded public
  // value has reached 1 (#146).
  const constructionWorkers = new Set<number>();
  const staffed = new Set(villagers.filter(e => e.order === 'build').map(e => e.buildTargetId));
  for (const house of mine.filter(e => (e.kind === 'house' || e.kind === 'dock' || e.kind === 'castle'
    || e.kind === 'siege-workshop') && e.buildProgress !== undefined)
    .sort((a, b) => a.id - b.id)) {
    if (staffed.has(house.id)) continue;
    const worker = villagers.filter(e => !constructionWorkers.has(e.id) && (e.order === 'idle' || e.order === 'gather'))
      .sort((a, b) => Number(a.order !== 'idle') - Number(b.order !== 'idle')
        || distance(a, house) - distance(b, house) || a.id - b.id)[0];
    if (!worker) break;
    constructionWorkers.add(worker.id);
    commands.push({ kind: 'order', player, entityIds: [worker.id], target: { x: house.x, y: house.y }, targetId: house.id });
  }

  // One shared dinner, not the closest live sheep to each worker. Keep the
  // carcass visible in the observation and keep an already assigned animal
  // stable while workers walk or bank food. Promisory/gatherers.per likewise
  // tracks current-livestock by id instead of inferring work from proximity.
  const foodTargets = new Set(villagers.map(v => v.gatherTargetId));
  // A farmer reserves its plot while walking and banking, not only while
  // gathering. Own public gatherTargetId covers all those phases. Reserve
  // this decision's assignments too, before the commands reach the sim.
  const reservedFarms = new Set(villagers.filter(v => v.order === 'gather').map(v => v.gatherTargetId));
  const herdHome = options.herding === false ? undefined
    : mine.find(e => e.kind === 'town-center' && e.buildProgress === undefined);
  const incoming = new Set(mine.filter(e => livestock(e) && e.hp > 0 && herdHome
    && distance(e, herdHome) > HERD_HOME_RADIUS).map(e => e.id));
  if (herdHome) for (const sheep of mine.filter(e => incoming.has(e.id) && e.order === 'idle')) {
    commands.push({ kind: 'order', player, entityIds: [sheep.id], target: { x: herdHome.x, y: herdHome.y } });
  }
  // A resumed older strategy may already be chasing an incoming animal.
  // Release those gather orders before they kill dinner on the road home.
  const returningShepherds = new Set<number>();
  if (herdHome) for (const worker of villagers) {
    if (constructionWorkers.has(worker.id) || worker.order !== 'gather' || !incoming.has(worker.gatherTargetId!)) continue;
    returningShepherds.add(worker.id);
    commands.push({ kind: 'order', player, entityIds: [worker.id], target: { x: herdHome.x, y: herdHome.y } });
  }
  const dinner = known.filter(e => dinnerAnimal(e) && (e.amount ?? 0) > 0
    && (e.hp <= 0 || e.owner === player) && !incoming.has(e.id))
    .sort((a, b) => Number(a.hp > 0) - Number(b.hp > 0)
      || Number(!foodTargets.has(a.id)) - Number(!foodTargets.has(b.id))
      || (tc ? distance(a, tc) - distance(b, tc) : 0) || a.id - b.id)[0];
  let dinnerAssigned = !!dinner && foodTargets.has(dinner.id);
  for (const [index, villager] of villagers.entries()) {
    if (villager.order !== 'idle' || constructionWorkers.has(villager.id)) continue;
    const wanted = wantedResource(index);
    // Farms are food sources too once complete, so they keep villagers fed
    // after the berries run out.
    // Fishing ships get their own water-component orders below; villagers
    // must not be repeatedly sent at fish they cannot reach from land.
    // Single-pass minimum over the strict total order (notDinner, distance, id):
    let node: Spotted | undefined;
    let bestNotDinner = 2;
    let bestDist = Infinity;
    if (dinner && dinner.resource === wanted && (dinner.amount ?? 1) > 0 && !isFishKind(dinner.node)) {
      node = dinner;
      bestNotDinner = 0;
      bestDist = distance(villager, dinner);
    }
    if (bestNotDinner > 0) {
      const resCandidates = nonFishResourcesByKind[wanted];
      for (let i = 0, len = resCandidates.length; i < len; i++) {
        const e = resCandidates[i];
        const nd = e.id !== dinner?.id ? 1 : 0;
        const d = distance(villager, e);
        if (nd < bestNotDinner || (nd === bestNotDinner && (d < bestDist || (d === bestDist && (!node || e.id < node.id))))) {
          node = e;
          bestNotDinner = nd;
          bestDist = d;
        }
      }
      if (wanted === 'food') {
        for (let i = 0, len = mine.length; i < len; i++) {
          const e = mine[i];
          if (e.kind !== 'farm' || e.resource !== 'food' || (e.amount ?? 1) <= 0
            || e.buildProgress !== undefined || reservedFarms.has(e.id)) continue;
          const d = distance(villager, e);
          if (1 < bestNotDinner || (1 === bestNotDinner && (d < bestDist || (d === bestDist && (!node || e.id < node.id))))) {
            node = e;
            bestNotDinner = 1;
            bestDist = d;
          }
        }
      }
    }
    if (node) {
      if (node.id === dinner?.id) dinnerAssigned = true;
      if (node.kind === 'farm') reservedFarms.add(node.id);
      commands.push({
        kind: 'order', player, entityIds: [villager.id],
        target: { x: node.x, y: node.y }, targetId: node.id,
      });
    }
  }

  // Assignment only ever lands on an idle villager, and a villager is almost
  // never idle: the moment one has nothing to do it acquires whatever is
  // nearest, which at the start of a match is always food, because the wood
  // is beyond the town's sight until the scout finds it. On the old board a
  // wood villager usually sat idle long enough to be told; on the real
  // distance bands it never was, and player after player reached minute
  // thirty with zero wood income. So re-pin: a villager whose slot is wood or
  // gold, working something that is not wood or gold -- not carrying it, not
  // standing at a known node of it -- is sent to the nearest known node.
  for (const [index, villager] of villagers.entries()) {
    if (constructionWorkers.has(villager.id) || returningShepherds.has(villager.id)) continue;
    const wanted = wantedResource(index);
    if (wanted === 'food') continue; // food assigns itself; the herd rule below
    if (villager.order === 'idle' || villager.order === 'build') continue;
    if (villager.carrying?.kind === wanted) continue;
    const nodes = resourceNodesByKind[wanted];
    if (!nodes.length) continue;
    let nearAny = false;
    let nearest: Spotted | undefined;
    let bestDist = Infinity;
    for (let i = 0, len = nodes.length; i < len; i++) {
      const n = nodes[i];
      const d = distance(villager, n);
      if (d < 3) { nearAny = true; break; }
      if (d < bestDist || (d === bestDist && (!nearest || n.id < nearest.id))) {
        bestDist = d;
        nearest = n;
      }
    }
    if (nearAny || !nearest) continue;
    commands.push({
      kind: 'order', player, entityIds: [villager.id],
      target: { x: nearest.x, y: nearest.y }, targetId: nearest.id,
    });
  }

  // Redirect other shepherds to the same dinner, and recruit one forager if
  // nobody has begun it. Do not keep killing a new sheep each decision while
  // the original worker is walking home with a load (#85).
  if (dinner) {
    for (const [index, worker] of villagers.entries()) {
      if (constructionWorkers.has(worker.id) || returningShepherds.has(worker.id) || ASSIGNMENT[index % ASSIGNMENT.length] !== 'food'
        || worker.order !== 'gather' || worker.gatherTargetId === dinner.id) continue;
      // Active gather targets are nearby visible entities 99% of the time; scan known directly without Map allocation:
      let current: Spotted | undefined;
      const gId = worker.gatherTargetId;
      if (gId !== undefined) {
        for (let k = 0; k < totalKnown; k++) {
          if (known[k].id === gId) { current = known[k]; break; }
        }
      }
      if (dinnerAssigned && !dinnerAnimal(current)) continue;
      commands.push({
        kind: 'order', player, entityIds: [worker.id],
        target: { x: dinner.x, y: dinner.y }, targetId: dinner.id,
      });
      dinnerAssigned = true;
    }
  }

  // The scout's job, and the reason the map hands one out: a town center sees
  // eight tiles and the nearest berries are ten away, so until somebody rides
  // out there is nothing known to gather. It walks a widening ring around the
  // base, taking its next heading from the clock so no state has to be kept
  // between decisions and two runs of the same match scout identically.
  for (const scout of mine.filter(e => e.order === 'idle'
    && (inca ? e.id === champiScout?.id : e.kind === 'scout-cavalry'))) {
    const leg = Math.floor(observation.time / 12);
    // A turn of about 137 degrees a leg never repeats a heading soon, and the
    // radius steps out and starts again, so the ring is covered rather than
    // one spoke walked over and over.
    const bearing = leg * 2.4;
    const radius = 12 + (leg % 6) * 9;
    const home = tc ?? scout;
    commands.push({
      kind: 'order', player, entityIds: [scout.id],
      target: {
        x: Math.max(1, Math.min(observation.mapWidth - 1, home.x + Math.cos(bearing) * radius)),
        y: Math.max(1, Math.min(observation.mapHeight - 1, home.y + Math.sin(bearing) * radius)),
      },
    });
  }

  // Keep a worker on its foundation until it finishes, even if a new camp's
  // automatic gathering means there are no idle builders this decision.
  const idleBuilder = villagers.find(e => !constructionWorkers.has(e.id) && e.order === 'idle')
    ?? villagers.find(e => !constructionWorkers.has(e.id) && e.order !== 'build');
  /**
   * One building per decision. Every `build` retasks the villager it names, so
   * asking the same one for a camp, then a house, then a barracks in a single
   * pass leaves it walking to the last of the three and the first two as
   * foundations nobody is coming back to. Measured: the population sat at 5/5
   * for the first four minutes because the house was always overwritten.
   */
  let builderTasked = constructionWorkers.size > 0;
  // Decode once, lazily, only when this decision actually considers a site.
  let siteAllowed: ReturnType<typeof observedBuildingSites> | undefined;
  const legalSite = (kind: BuildingKind, at: { x: number; y: number }) =>
    (siteAllowed ??= observedBuildingSites(observation))(kind, at);
  const build = (building: BuildingKind, target: { x: number; y: number }, builder = idleBuilder) => {
    if (builderTasked || !builder) return false;
    // Dock candidates already have their own observation-only shore screen.
    if (building !== 'dock' && !legalSite(building, target)) return false;
    builderTasked = true;
    constructionWorkers.add(builder.id);
    commands.push({ kind: 'build', player, builderIds: [builder.id], building, target });
    return true;
  };
  /**
   * The first of these spots with nothing already standing on it.
   *
   * Cycling blindly through candidates and letting the simulation refuse the
   * bad ones looked harmless and was not: with every farm spot occupied, this
   * strategy asked for a farm on every decision of every match -- twenty-three
   * thousand build commands across sixteen matches, all refused -- and each
   * one retasked the villager that was going to build it, so it stood there
   * being told to start something it could never start. Asking what is
   * already there costs one pass over what it can see.
   */
  // Candidate offsets retain the strategy's layout preference. Static overlap,
  // ground and map bounds come from the observation-only legality screen;
  // the former circular bulk estimate also vetoed legal adjacent buildings.
  const clearSpot = (spots: { x: number; y: number }[], kind: BuildingKind) => {
    const offset = Math.floor(observation.time / 3);
    for (let i = 0; i < spots.length; i++) {
      const at = place(spots[(i + offset) % spots.length]);
      if (!legalSite(kind, at)) continue;
      return at;
    }
    return undefined;
  };
  /** Observation-only expanding ring fallback when every nominal candidate is
   * blocked (e.g. tight forest clearing around home, #368). Only admits sites
   * accepted by `legalSite` (known terrain, flat ground, no observed overlap). */
  const fallbackSite = (kind: BuildingKind) => {
    for (let r = 4; r <= 16; r++) {
      for (let dx = -r; dx <= r; dx++) {
        for (const dy of dx === -r || dx === r ? Array.from({ length: 2 * r + 1 }, (_, i) => i - r) : [-r, r]) {
          const at = place({ x: dx, y: dy });
          if (legalSite(kind, at)) return at;
        }
      }
    }
    return undefined;
  };
  const headroom = observation.populationCap - observation.population;
  // Economy before barracks: the starting wood is exactly enough for either a
  // barracks or a camp and a house, and on a map where the trees are twenty
  // tiles out, spending it all on the barracks buys one militia and then a
  // wood queue that never clears.
  const sortedSupplyCache: Partial<Record<ResourceKind, Spotted[]>> = {};
  let woodCellBuckets: Map<number, Spotted[]> | undefined;
  const CELL_STRIDE = 2048;
  const hasWoodCompany = (node: Spotted, nodes: Spotted[]): boolean => {
    if (!woodCellBuckets) {
      woodCellBuckets = new Map();
      for (let i = 0, len = nodes.length; i < len; i++) {
        const n = nodes[i];
        const key = (Math.floor(n.y / 5) + 512) * CELL_STRIDE + (Math.floor(n.x / 5) + 512);
        let bucket = woodCellBuckets.get(key);
        if (!bucket) { bucket = []; woodCellBuckets.set(key, bucket); }
        bucket.push(n);
      }
    }
    const cx = Math.floor(node.x / 5) + 512;
    const cy = Math.floor(node.y / 5) + 512;
    let neighbours = 0;
    for (let dy = -1; dy <= 1; dy++) {
      const rowKey = (cy + dy) * CELL_STRIDE;
      for (let dx = -1; dx <= 1; dx++) {
        const bucket = woodCellBuckets.get(rowKey + cx + dx);
        if (!bucket) continue;
        for (let i = 0, bLen = bucket.length; i < bLen; i++) {
          const other = bucket[i];
          if (other !== node && Math.abs(other.x - node.x) <= 4 && Math.abs(other.y - node.y) <= 4) {
            if (++neighbours >= 4) return true;
          }
        }
      }
    }
    return false;
  };

  /** Known supply in home-distance order. A served or unsuitable nearest node
   * must not hide another patch that actually needs a camp (#147). */
  const supply = function* (resource: ResourceKind, unservedOnly = false) {
    let nodes = sortedSupplyCache[resource];
    if (!nodes) {
      nodes = nonFishResourcesByKind[resource]
        .filter(e => (e.amount ?? 0) > 0)
        .sort((a, b) => distance(tc ?? a, a) - distance(tc ?? b, b) || a.id - b.id);
      sortedSupplyCache[resource] = nodes;
    }
    const sites = mine.filter(e => (BANKS[e.kind] ?? []).includes(resource) && e.buildProgress === undefined);
    // A lumber camp goes by a *wood*. The map scatters lone trees, and a camp
    // anchored on the nearest one -- a hundred wood, then nothing -- starved
    // the whole military opening: measured, no barracks in thirty minutes.
    // A real wood is a tree with company.
    for (const node of nodes) {
      let walk = Infinity;
      for (let s = 0; s < sites.length; s++) {
        const d = distance(sites[s], node);
        if (d < walk) walk = d;
      }
      if (unservedOnly && walk <= CAMP_RANGE) continue;
      if (resource === 'wood' && !hasWoodCompany(node, nodes)) continue;
      yield { node, walk };
    }
  };

  // Housing before anything else it might spend wood on. Two hundred wood is
  // exactly one camp, and a player who buys the camp first is capped at five
  // population with one villager on wood -- which earns about ten wood a
  // minute, so the twenty-five for a house is four minutes away and nothing
  // else happens in them. Measured: pop 5/5 for the first four minutes of
  // every match, and no barracks until twenty.
  // Build ahead of the cap, not at it. A house takes time to go up, so
  // waiting until there is one place left means standing at the cap for as
  // long as it takes to build -- measured at pop 5/5 for the first four
  // minutes of a match, which starves the villagers that buy the wood that
  // buys the barracks. Two of them at once once the cap is actually reached.
  const houseHeadroom = 3;
  const housesAtOnce = headroom <= 0 ? 2 : 1;
  const building = mine.filter(e => e.kind === 'house' && e.buildProgress !== undefined).length;
  if (idleBuilder && observation.populationCap < (observation.populationLimit ?? Infinity)
      && headroom <= houseHeadroom && building < housesAtOnce
      && observation.wood >= 25 + (headroom > 0 ? siege?.reserve ?? 0 : 0)) {
    // Cycle deterministically through candidate spots so a blocked placement
    // is retried elsewhere on the next decision.
    const spot = clearSpot(HOUSE_SPOTS, 'house') ?? clearSpot(RANGE_SPOTS, 'house')
      ?? clearSpot(BARRACKS_SPOTS, 'house');
    if (spot) build('house', spot);
  }
  // Either the trees are near a drop site already, or a camp has been built
  // to make them so. Everything downstream prices in wood, so this is also
  // the guard that keeps the starting wood for the lumber camp: buying the
  // mining camp first, in the minutes before the scout has even found the
  // trees, left 15 wood, an income of ten a minute, and a lumber camp that
  // arrived at minute eleven -- measured, on the real distance bands.
  const woodIsHandy = mine.some(e => e.kind === (inca ? 'settlement' : 'lumber-camp') && e.buildProgress === undefined)
    || (supply('wood').next().value?.walk ?? Infinity) <= CAMP_RANGE;
  const range = mine.find(e => e.kind === 'archery-range');
  const smith = mine.find(e => e.kind === 'blacksmith');
  // Repeated 60-wood farms and extra 100-wood camps can spend every deposit
  // before a newly unlocked military building becomes affordable (#86).
  // Keep housing, first drop sites and the first farm available, but reserve
  // the next range/smith's existing price against discretionary expansion.
  const militaryWoodReserve = Math.max(siege?.reserve ?? 0, observation.age >= 1 && barracks
    ? !range ? 175 : options.blacksmith !== false && !smith ? 150 : 0
    : 0);
  const dockReserve = water && !dock && woodIsHandy ? DOCK_WOOD : 0;
  // A worked forage cluster needs a bank, not another march across the map.
  // Use the existing camp distances/fan, duplicate limits and public legality;
  // reserve only when a known legal site and an observed forager exist.
  const foodCamp = inca ? 'settlement' : 'mill';
  const foodCampCost = inca ? 125 : CAMP_COST_WOOD;
  const foodCamps = mine.filter(e => e.kind === foodCamp);
  const step = Math.floor(observation.time / 3);
  const campTarget = (kind: BuildingKind, built: Spotted[], node: Spotted, sample: number) => {
    if (!tc) return;
    if (kind === 'mill' && built.some(site => distance(site, node) <= CAMP_RANGE + Math.max(...CAMP_RADII))) return;
    const reach = CAMP_RADII[Math.floor(sample / CAMP_FAN.length) % CAMP_RADII.length];
    const bearing = Math.atan2(tc.y - node.y, tc.x - node.x) + CAMP_FAN[sample % CAMP_FAN.length];
    const target = { x: node.x + Math.cos(bearing) * reach, y: node.y + Math.sin(bearing) * reach };
    if (kind === 'mill' && built.some(site => distance(site,
      { x: Math.round(target.x), y: Math.round(target.y) }) <= CAMP_RANGE)) return;
    return legalSite(kind, target) ? target : undefined;
  };
  let foragePlan: { target: { x: number; y: number }; builder: typeof idleBuilder } | undefined;
  if (woodIsHandy && foodCamps.length < CAMPS_PER_RESOURCE
    && (barracks || !foodCamps.length) && !foodCamps.some(e => e.buildProgress !== undefined)) {
    for (const { node } of supply('food', true)) {
      const foragers = villagers.filter(v => v.order === 'gather' && v.gatherTargetId === node.id
        && !constructionWorkers.has(v.id));
      if (!foragers.length) continue;
      for (let i = 0; i < CAMP_RADII.length * CAMP_FAN.length; i++) {
        const target = campTarget(foodCamp, foodCamps, node, step + i);
        if (!target) continue;
        const builder = foragers.sort((a, b) => distance(a, target) - distance(b, target) || a.id - b.id)[0];
        foragePlan = { target, builder }; break;
      }
      if (foragePlan) break;
    }
  }
  const forageReserve = foragePlan ? foodCampCost : 0;
  const forageIssued = !!foragePlan && observation.wood >= foodCampCost
    && build(foodCamp, foragePlan.target, foragePlan.builder);
  // The open Settlement is an inert placeholder; retain the already-known
  // Inca125 price rather than letting its zero fallback cost erase the reserve.
  const unreservedWood = () => observation.wood - (forageIssued
    ? Math.max(forageReserve, plannedWood(commands)) : forageReserve + plannedWood(commands));
  const camps = siege?.gatherStone ? [...CAMPS, { resource: 'stone' as const, building: 'mining-camp' as const }] : CAMPS;
  for (const camp of camps) {
    const buildingToUse = inca ? 'settlement' : camp.building;
    const campCost = inca ? 125 : CAMP_COST_WOOD;
    if (observation.wood < campCost || !idleBuilder || !tc) continue;
    if (camp.resource !== 'wood' && !woodIsHandy) continue;
    // Gold waits for the barracks: the mining camp was a hundred wood the
    // barracks was waiting for, and pushed it to minute eleven (measured,
    // seed 1). The mill does not wait -- without it every berry walks
    // thirteen tiles home, and the Feudal Age slipped from eleven minutes to
    // nineteen (also measured).
    if (camp.resource === 'gold' && !barracks) continue;
    const built = mine.filter(e => e.kind === buildingToUse);
    if (built.length && observation.wood < campCost + Math.max(militaryWoodReserve, dockReserve)) continue;
    if (built.length >= CAMPS_PER_RESOURCE) continue;
    // One of each until the barracks is up. Three camps and a mill is four
    // hundred wood, and a player who keeps buying them never saves the
    // hundred and seventy-five that starts an army.
    if (!barracks && built.length >= 1) continue;
    // One at a time: a second would be sited against the same node anyway.
    if (built.some(e => e.buildProgress !== undefined)) continue;
    for (const at of supply(camp.resource, true)) {
      // Do not keep retrying a mill beside the old one as this fan rotates.
      // Its entire placement envelope must clear the existing service area.
      // #147 permits useful nearby wood/mining camps, but not duplicate mills.
      const target = campTarget(buildingToUse, built, at.node, step);
      if (target && build(buildingToUse, target)) break;
    }
  }

  // A paid foundation and its worker precede any later farm/military order.
  // The owned policy likewise protects housing/wood economy before fishing.
  if (water && !dock && !builderTasked && idleBuilder && woodIsHandy
    && observation.wood >= DOCK_WOOD + militaryWoodReserve) {
    const target = fishingDockSite(water, idleBuilder, tc ?? idleBuilder);
    if (target) build('dock', target);
  }

  // Not until the wood is banked somewhere near the trees. The starting wood
  // buys either a barracks or an economy, and a barracks bought first is one
  // militia followed by a wood queue that never clears — the town center is
  // twenty tiles from the nearest forest on a full-size map. (`woodIsHandy`
  // asks about a drop site near *known* wood, not the town center: a player
  // whose camp served a different wood once never built a barracks at all.)
  if (!range && barracks && barracks.buildProgress === undefined && idleBuilder && observation.age >= 1 && observation.wood >= 175) {
    const spot = clearSpot(RANGE_SPOTS, 'archery-range') ?? clearSpot(BARRACKS_SPOTS, 'archery-range')
      ?? clearSpot(HOUSE_SPOTS, 'archery-range');
    if (spot) build('archery-range', spot);
  }

  // The blacksmith, after the range is up (Q2). Its lines arm the whole army
  // at once, and the strategy had never seen them: its wish list was three
  // technologies long against sixty-six researchable.
  if (options.blacksmith !== false && !smith && range && idleBuilder
      && observation.age >= 1 && observation.wood >= 150) {
    // Any spot list will do -- on some boards the range's five candidates
    // are down to one, and a strategy with no smith buys no technology.
    const spot = clearSpot(RANGE_SPOTS, 'blacksmith') ?? clearSpot(BARRACKS_SPOTS, 'blacksmith')
      ?? clearSpot(HOUSE_SPOTS, 'blacksmith');
    if (spot) build('blacksmith', spot);
  }

  if (!barracks && idleBuilder && observation.wood >= 175 && woodIsHandy) {
    // Cycle candidate spots like houses do, and fall back to the other rings
    // plus an observation-only local search when all five nominal sites are
    // blocked so military production is never stranded (#368).
    const spot = clearSpot(BARRACKS_SPOTS, 'barracks')
      ?? clearSpot(RANGE_SPOTS, 'barracks')
      ?? clearSpot(HOUSE_SPOTS, 'barracks')
      ?? fallbackSite('barracks');
    if (spot) build('barracks', spot);
  }

  if (siege?.needsCastle && observation.stone >= CASTLE_STONE && idleBuilder) {
    const spot = clearSpot(RANGE_SPOTS, 'castle') ?? clearSpot(BARRACKS_SPOTS, 'castle') ?? clearSpot(HOUSE_SPOTS, 'castle');
    if (spot) build('castle', spot);
  }

  // The Castle-Age half of the finishing plan (#124): a siege workshop beside
  // the castle, once the castle stands -- a raze an archer ball can never
  // finish needs a ram, and a ram needs somewhere to come from. Its wood
  // waits behind the military buildings' own reserve, like every other
  // discretionary build here.
  if (siege?.needsWorkshop && idleBuilder
      && observation.wood >= SIEGE_WORKSHOP_WOOD + forageReserve
        + Math.max(militaryWoodReserve, dockReserve)) {
    const spot = clearSpot(RANGE_SPOTS, 'siege-workshop') ?? clearSpot(BARRACKS_SPOTS, 'siege-workshop')
      ?? clearSpot(HOUSE_SPOTS, 'siege-workshop');
    if (spot) build('siege-workshop', spot);
  }

  // Farms keep the food supply alive once the berries and the herd are gone.
  //
  // Waiting for the map to be empty of food was too late, and measurably so:
  // matches ended with eight hundred gold banked and twenty food, because the
  // strategy counted a remembered bush on the far side of the map as a reason
  // not to farm. Anything more than a walk away is not food you are eating, so
  // the question is what is near home -- and from the Feudal Age a player
  // farms whatever else it has, which is what pays for the Castle Age.
  const foodNearby = known.some(e => e.resource === 'food' && (e.amount ?? 0) > 0
    && !isFishKind(e.node)
    && (e.kind === 'resource' || dinnerAnimal(e))
    && tc && distance(e, tc) <= FOOD_WALK);
  const farms = mine.filter(e => e.kind === 'farm');
  const farmsUnderway = farms.some(e => (e.buildProgress ?? 1) < 1);
  // Only when the food is actually short. "Farm from the Feudal Age" without
  // that condition asked for a farm every single decision -- twenty-four
  // thousand build commands across sixteen matches, almost all of them
  // rejected onto an occupied spot, and each one retasking the same villager
  // so it never finished anything else.
  const foodShort = observation.food < FOOD_COMFORTABLE;
  // The barracks comes first, exactly as it does before the second camp. A
  // farm is sixty wood and there is always another one worth building, so a
  // player who farms first spends the barracks' hundred and seventy-five wood
  // sixty at a time and never fields a soldier at all -- measured: the first
  // militia arrived after twenty-five minutes and the strategy could no
  // longer beat an opponent who did nothing. One farm before the barracks, so
  // a starving opening is not fatal; the rest afterwards. Farms also require
  // a completed Mill or Inca Settlement (#405).
  const farmVenue = mine.find(e => e.kind === foodCamp && e.buildProgress === undefined);
  const venueUnderway = mine.some(e => e.kind === foodCamp && e.buildProgress !== undefined);
  const mayFarm = farmVenue !== undefined && (barracks !== undefined || farms.length < 1);
  if ((!foodNearby || (observation.age >= 1 && foodShort)) && mayFarm && idleBuilder
      && !farmsUnderway && farms.length < FARM_SPOTS.length
      && observation.wood >= 60 + forageReserve + (farms.length ? Math.max(militaryWoodReserve, dockReserve) : 0)) {
    const spot = clearSpot(FARM_SPOTS, 'farm');
    if (spot) build('farm', spot);
  } else if (foodShort && (!foodNearby || observation.age >= 1) && farmVenue === undefined
      && !venueUnderway && !foragePlan && idleBuilder && (barracks !== undefined || farms.length < 1)
      && observation.wood >= foodCampCost + forageReserve) {
    // A map whose food never drew a camp has nothing to unlock farms, and
    // measured, those seats boomed visibly slower once the starting food
    // ran out. Under real food pressure, build the Mill or Inca Settlement
    // beside home first (#405); the farm itself follows once it completes.
    // A comfortable stockpile still buys nothing, so a shore-fish economy
    // keeps its #147 contract of not paying for a land mill.
    const spot = clearSpot(VENUE_SPOTS, foodCamp);
    if (spot) build(foodCamp, spot);
  }

  // Farms go fallow, and the option that re-sows them is off until somebody
  // asks (issue #24). Nobody had ever asked: by minute thirty-five every
  // farm spot was spent, food income was zero, and two matches in sixteen
  // sat at a gold-rich food-dead stalemate until the clock -- measured, gold
  // banks of 1160 and 1480 beside 164 and 28 food. Enable the toggle as soon
  // as a completed venue is available; no fallow farm is required.
  // For Inca, use their Settlement since they cannot build a Mill (#321).
  const reseedVenue = inca
    ? mine.find(e => e.kind === 'settlement' && (e.buildProgress ?? 1) >= 1)
    : mine.find(e => e.kind === 'mill' && (e.buildProgress ?? 1) >= 1);
  if (reseedVenue && !observation.autoReseedFarms) {
    commands.push({ kind: 'reseed', player, buildingId: reseedVenue.id, enabled: true });
  }

  // The next age, and whether it is close enough to be worth saving for.
  const nextAge = AGE_UP[observation.age];
  const ageing = nextAge !== undefined && !observation.researched.includes(nextAge.tech);
  // Save for the age once there is an army to hold the ground -- but only the
  // age's own price. Everything above that is spent, so a player who can
  // already afford the age is never also refusing to build soldiers.
  const banking = ageing && nextAge !== undefined
    // Permit one Dark-Age Champi before saving for Feudal; do not require it
    // before an already affordable age-up (the research rule below is unchanged).
    // This is example-strategy policy, not a free unit or an age-rule override:
    // DAT1350 enables paid Scout2550 production already in the Dark Age.
    && army.length >= (inca && observation.age === 0 ? 1
      : ARMY_BEFORE_AGE[Math.min(observation.age, ARMY_BEFORE_AGE.length - 1)])
    && observation.food < nextAge.food + 50;
  // Track cumulative bank and population across research + training in the
  // same decision batch so one order never double-spends another's food,
  // gold, wood, or population headroom (#372). Trains count their wood in
  // the same bank the wishes and later trains check (#124's rams included).
  let foodLeft = observation.food;
  let goldLeft = observation.gold;
  let researchWoodSpent = 0;
  let trainWoodSpent = 0;
  const availableWood = () => unreservedWood() - researchWoodSpent - trainWoodSpent;
  const researchingBuildings = new Set<number>();

  if (ageing && nextAge && tc && !tc.researching
      && foodLeft >= nextAge.food && goldLeft >= nextAge.gold) {
    commands.push({ kind: 'research', player, buildingId: tc.id, tech: nextAge.tech });
    foodLeft -= nextAge.food;
    goldLeft -= nextAge.gold;
    researchingBuildings.add(tc.id);
  }

  const siegeGold = siege?.goldReserve ?? 0;
  // The trains this decision proposes spend from the same running bank every
  // later gate checks: their food and gold through `foodLeft`/`goldLeft`, and
  // their wood through `trainWoodSpent`, so a trebuchet's two hundred wood is
  // never also promised to a ram, an archer batch or a fishing ship. An
  // affordable age-up keeps proposing the recruit beside it (#199's
  // contract) without either order double-spending the other (#372).
  if (siege?.producer && availableWood() >= TREBUCHET_BUDGET
    && goldLeft >= TREBUCHET_BUDGET && headroom > 0) {
    commands.push({ kind: 'train', player, buildingId: siege.producer.id, unit: 'trebuchet' });
    goldLeft -= TREBUCHET_BUDGET;
    trainWoodSpent += TREBUCHET_BUDGET;
  }
  // Rams are the Castle-Age engine of the same plan; the Imperial Age never
  // runs both at once. Like the trebuchet, the ram's own budget is what
  // every other spender is kept above by `reserve` and `siegeGold`.
  if (siege?.ramProducer && availableWood() >= RAM_WOOD
    && goldLeft >= RAM_GOLD && headroom > 0) {
    commands.push({ kind: 'train', player, buildingId: siege.ramProducer.id, unit: 'battering-ram' });
    goldLeft -= RAM_GOLD;
    trainWoodSpent += RAM_WOOD;
  }
  const plannedPopulation = commands.filter(c => c.kind === 'train').length;
  const wantVillagers = VILLAGERS_BY_AGE[Math.min(observation.age, VILLAGERS_BY_AGE.length - 1)];
  // Spend what the age is not waiting for. Anything on the list it can afford
  // outright, at a building of its own that is standing idle.
  for (const entry of WISH_LIST) {
    // #124's control keeps the pre-finishing repertoire measurable.
    if (options.finishing === false && entry.finishing) continue;
    // The finishing lines exist in the pinned trees, not in the open table.
    if (entry.finishing && !FINISHING_CIVILIZATIONS.includes(observation.civilization)) continue;
    // The engine enforces the DAT's age for real; knowing it here keeps a
    // wish from being a command its venue refuses until the age arrives.
    if (observation.age < entry.age) continue;
    const want = inca && entry.tech === 'man-at-arms'
      ? { ...entry, tech: 'champi-runner', food: 90, gold: 60 } : entry;
    if (options.unavailableTechs?.has(want.tech)) continue;
    if (observation.researched.includes(want.tech)) continue;
    // Saving for an age is saving food; a technology that costs none of it
    // -- loom is fifty gold -- is not what the age is waiting for.
    if (banking && want.food > 0) continue;
    // A wish that spends wood also waits behind the military buildings'
    // reserve, exactly as the camps and farms do: the range the strategy has
    // not built yet is worth more than any economy technology.
    if (foodLeft < want.food
      || observation.wood - researchWoodSpent - trainWoodSpent < want.wood + (want.wood > 0
        ? Math.max(siege?.reserve ?? 0, militaryWoodReserve)
        : (siege?.reserve ?? 0))
      || goldLeft < want.gold + siegeGold) continue;
    // The Inca build Settlements where the others build camps and mills, and
    // the DAT names that same Settlement2556 as the venue for all four
    // economy lines, so that is where the Inca strategy buys them.
    const venue = inca && (want.at === 'lumber-camp' || want.at === 'mining-camp' || want.at === 'mill')
      ? 'settlement' as const : want.at;
    const at = mine.find(e => e.kind === venue && (e.buildProgress ?? 1) >= 1
      && !e.researching && !researchingBuildings.has(e.id));
    if (!at) continue;
    commands.push({ kind: 'research', player, buildingId: at.id, tech: want.tech });
    foodLeft -= want.food;
    goldLeft -= want.gold;
    researchWoodSpent += want.wood;
    researchingBuildings.add(at.id);
    break; // one at a time: the next decision will pick up the next one
  }

  if (tc && !tc.training && villagers.length < wantVillagers
      && foodLeft >= 50 && headroom > plannedPopulation) {
    commands.push({ kind: 'train', player, buildingId: tc.id, unit: 'villager' });
    foodLeft -= 50;
  }
  const infantryGold = inca ? 25 : 20;
  if (
    barracks && (barracks.buildProgress ?? 1) >= 1 && !barracks.training && !banking &&
    foodLeft >= 50 && goldLeft >= infantryGold + siegeGold && headroom > plannedPopulation
  ) {
    // Whatever the barracks actually offers: once an upgrade lands the unit
    // below it is gone from the menu, and asking for one is refused for ever.
    const infantry = inca
      ? observation.researched.includes('elite-champi-warrior') ? 'dat-unit-2554'
        : observation.researched.includes('champi-warrior') ? 'dat-unit-2552'
          : observation.researched.includes('champi-runner') ? 'dat-unit-2588' : 'dat-unit-2550'
      : observation.researched.includes('champion') ? 'champion'
        : observation.researched.includes('two-handed-swordsman') ? 'two-handed-swordsman'
          : observation.researched.includes('long-swordsman') ? 'long-swordsman'
            : observation.researched.includes('man-at-arms') ? 'man-at-arms' : 'militia';
    commands.push({ kind: 'train', player, buildingId: barracks.id, unit: infantry });
    foodLeft -= 50;
    goldLeft -= infantryGold;
  }
  // Archers cost wood and gold rather than food, so they are what a player
  // saving food for the next age can still afford to build -- but the age
  // has a gold price too, and forty-five gold an archer drained it exactly
  // as fast as the food was saved: winners ended matches with nine hundred
  // food and thirty gold. While banking, the age's gold is spoken for.
  const goldFree = !banking || nextAge === undefined
    || goldLeft >= nextAge.gold + 100;
  if (
    range && (range.buildProgress ?? 1) >= 1 && !range.training && goldFree &&
    availableWood() >= 25 + militaryWoodReserve && goldLeft >= 45 + siegeGold && headroom > plannedPopulation
  ) {
    const archer = observation.researched.includes('arbalester') ? 'arbalester'
      : observation.researched.includes('crossbowman') ? 'crossbowman' : 'archer';
    commands.push({ kind: 'train', player, buildingId: range.id, unit: archer });
    goldLeft -= 45;
    trainWoodSpent += 25;
  }

  // March only with an army the age would call one. Three militia marched
  // the moment they existed, and once the barracks stood by minute seven the
  // match was a mutual Dark Age raid decided at fourteen minutes -- no
  // Feudal Age, no technology, no game. A small army stays home and defends.
  const marchAt = [6, 8, 12][Math.min(observation.age, 2)];
  // Endgame raze: militia alone barely dent a town center (DAT armor), so
  // once the enemy field is clear, villagers join the demolition. Only at
  // march strength: "no soldiers in sight" across a fogged map once sent
  // three militia and the whole economy on a fifteen-minute villager rush.
  if (!deadline && enemyTcVisible && army.length >= marchAt && enemySoldiersCount === 0) {
    // The food villagers stay home. Sending the whole economy stopped every
    // farm for the minutes the town center's twenty-four hundred hit points
    // take to chew through -- which is exactly when the surplus would have
    // paid for the Castle Age.
    const razers = villagers.filter((e, index) =>
      e.order !== 'attack' && e.order !== 'build' && !constructionWorkers.has(e.id)
      && wantedResource(index) !== 'food' && wantedResource(index) !== 'stone');
    if (razers.length) {
      commands.push({
        kind: 'order', player, entityIds: razers.map(e => e.id).sort((a, b) => a - b),
        target: { x: enemyTcVisible.x, y: enemyTcVisible.y },
        targetId: isVisibleId(enemyTcVisible.id) ? enemyTcVisible.id : undefined,
      });
    }
  }

  // ...and march in waves, not a trickle. Sending each fresh soldier alone
  // the moment the standing army passed the threshold fed the enemy's front
  // line one meal at a time, and two equal economies ground at a fixed front
  // until the clock (measured: the reseeded farms made the stalemate
  // immortal). Idle soldiers pool at home until there are enough of them to
  // matter, then surge together.
  const idleMilitia = militia.filter(e => e.order === 'idle');
  // A pooled wave of five marches regardless of the total: requiring the
  // standing army to pass the age threshold first produced forty-minute
  // standoffs, both armies idle at home, pinned below the threshold by
  // their own food equilibrium while both town centers stood untouched.
  // (Two refinements were tried and reverted, both measured: sending idle
  // soldiers to meet any intruder made every mirror-matched attack repel
  // perfectly and dropped the batch from 14 decided to 4; reinforcing a push
  // already under way did not close the one slow siege it was written for.)
  const responders = army.filter(e => e.order === 'idle' || e.order === 'move');
  if (deadline && responders.length) {
    // Announced defeat takes priority over pooling/raiding. The public marker
    // is a destination, not permission to address an unseen entity by id.
    // Reissuing attacks aborts windup; let already engaged troops finish.
    commands.push({ kind: 'order', player, entityIds: responders.map(e => e.id).sort((a, b) => a - b),
      target: { x: deadline.x, y: deadline.y },
      ...(isVisibleId(deadline.entityId) ? { targetId: deadline.entityId } : {}) });
  } else if (!deadline && (idleMilitia.length >= 5 || (idleMilitia.length && militia.length >= marchAt))) {
    const enemyTc = enemyTcVisible;
    // Anything of theirs that is still standing, nearest first: an army whose
    // only heading was the mirror of its own town center had nowhere to go
    // once that town center fell, and stood in the ruins until the clock ran
    // out with the enemy barracks still up.
    // Buildings only: a negative list of unit names silently gained every
    // Castle Age unit the moment they existed, and sent the army marching at
    // whichever monk it last saw instead of at something that stays put.
    let enemyBuilding: Spotted | undefined;
    if (!enemyTc && (!tc || observation.enemies)) {
      let bestDist = Infinity;
      const leader = idleMilitia[0];
      for (let i = 0, len = known.length; i < len; i++) {
        const e = known[i];
        if (!observedEnemy(observation, e.owner) || !isBuilding(e.kind as EntityKind)) continue;
        const d = distance(leader, e);
        if (d < bestDist || (d === bestDist && (!enemyBuilding || e.id < enemyBuilding.id))) {
          bestDist = d;
          enemyBuilding = e;
        }
      }
    }
    // Only 1v1 has a mirrored base. Army waves wait for scouting.
    const target = enemyTc
      ? { x: enemyTc.x, y: enemyTc.y }
      : tc && !observation.enemies ? { x: observation.mapWidth - tc.x, y: tc.y }
      : enemyBuilding ? { x: enemyBuilding.x, y: enemyBuilding.y } : undefined;
    if (target) {
      commands.push({
        kind: 'order', player, entityIds: idleMilitia.map(e => e.id).sort((a, b) => a - b),
        target,
        targetId: enemyTc && isVisibleId(enemyTc.id) ? enemyTc.id : undefined,
      });
    }
  }
  if (siege) commands.push(...siege.orders);
  if (water) {
    commands.push(...fishingOrders(water));
    const producer = fishingProducer(water);
    const plannedPopulation = commands.filter(command => command.kind === 'train').length;
    if (producer && headroom > plannedPopulation
      && availableWood() >= FISHING_SHIP_WOOD + militaryWoodReserve) {
      commands.push({ kind: 'train', player, buildingId: producer.id, unit: 'fishing-ship' });
    }
  }
  return commands;
}
