/**
 * Eight battle-tested built-in JS skills covering BOTH Britons and Inca across
 * seats 1..5 (#457). Written in the exact same `(obs, mem, params, api) => Command[]`
 * format so the Coder LLM can read, compose, reuse, and evolve them in-match.
 */
import { emptySkillMetrics, type AiSkill, type SkillCiv } from './types';

const BUILTIN_TIMESTAMP = '2026-01-01T00:00:00.000Z';

function builtinSkill(def: {
  id: string;
  name: string;
  civs: SkillCiv[];
  tags: string[];
  description: string;
  paramsSchema?: Record<string, string>;
  code: string;
}): AiSkill {
  return {
    id: def.id,
    name: def.name,
    version: 1,
    civs: [...def.civs],
    tags: [...def.tags],
    description: def.description,
    ...(def.paramsSchema ? { paramsSchema: { ...def.paramsSchema } } : {}),
    code: def.code.trim(),
    author: 'builtin',
    verified: true,
    createdAt: BUILTIN_TIMESTAMP,
    updatedAt: BUILTIN_TIMESTAMP,
    metrics: emptySkillMetrics(),
    history: [],
  };
}

export const STARTER_SKILLS: readonly AiSkill[] = [
  builtinSkill({
    id: 'eco_assign_idle_villagers',
    name: 'Assign Idle Villagers',
    civs: ['britons', 'inca'],
    tags: ['economy', 'villagers', 'gather', 'opening'],
    description: 'Assigns idle villagers across food, wood, gold, and stone with automatic fallback and trains villagers when TCs are idle.',
    paramsSchema: {
      foodRatio: 'number (default 0.45)',
      woodRatio: 'number (default 0.35)',
      goldRatio: 'number (default 0.15)',
      stoneRatio: 'number (default 0.05)',
      villagerCap: 'number (default 30)',
      trainVillagers: 'boolean (default true)',
    },
    code: `
const cmds = [];
const vils = api.myUnits('villager');
const idleVils = vils.filter(v => v.order === 'idle' || v.activity === 'idle');

const foodRatio = typeof params.foodRatio === 'number' ? params.foodRatio : 0.45;
const woodRatio = typeof params.woodRatio === 'number' ? params.woodRatio : 0.35;
const goldRatio = typeof params.goldRatio === 'number' ? params.goldRatio : 0.15;
const stoneRatio = typeof params.stoneRatio === 'number' ? params.stoneRatio : 0.05;
const villCap = typeof params.villagerCap === 'number' ? params.villagerCap : 30;
const trainVillagers = params.trainVillagers !== false;

if (!mem.roles || typeof mem.roles !== 'object') mem.roles = {};

// 1. Finish any unattended unfinished own building foundations first.
const foundations = api.myBuildings().filter(b => b.buildProgress !== undefined && b.buildProgress < 1);
const busyBuilderTargets = {};
for (let i = 0; i < vils.length; i++) {
  if (vils[i].buildTargetId) busyBuilderTargets[vils[i].buildTargetId] = true;
}
const unassignedVils = [];
for (let i = 0; i < idleVils.length; i++) {
  const v = idleVils[i];
  let matchedFoundation = null;
  for (let j = 0; j < foundations.length; j++) {
    if (!busyBuilderTargets[foundations[j].id]) {
      matchedFoundation = foundations[j];
      busyBuilderTargets[matchedFoundation.id] = true;
      break;
    }
  }
  if (matchedFoundation) {
    cmds.push(api.repair([v.id], matchedFoundation));
  } else {
    unassignedVils.push(v);
  }
}

// 2. Gather visible food/wood/gold/stone candidates (land-only food).
// Co-op hygiene: avoid poaching resource nodes strictly closer to an allied TC
// than to our own TC whenever own-side resources exist.
const myTcs = api.myBuildings('town-center');
const allyTcs = api.allyBuildings('town-center');
function preferOwnTerritory(nodes) {
  if (!myTcs.length || !allyTcs.length || !nodes.length) return nodes;
  const ownSide = [];
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    const nearMine = api.nearest(node, myTcs);
    const nearAlly = api.nearest(node, allyTcs);
    if (!nearMine || !nearAlly || api.dist(node, nearMine) <= api.dist(node, nearAlly)) {
      ownSide.push(node);
    }
  }
  return ownSide.length > 0 ? ownSide : nodes;
}

const foodNodes = preferOwnTerritory(api.resources('food').filter(r => r.node !== 'fish'));
const farms = api.myBuildings('farm').filter(f => f.buildProgress === undefined && (f.amount === undefined || f.amount > 0));
const ownLivestock = obs.entities.filter(e =>
  (e.livestock === true || e.kind === 'sheep' || e.kind === 'deer') &&
  e.owner === obs.player &&
  e.hp > 0
);
const wildLivestock = preferOwnTerritory(obs.entities.filter(e =>
  (e.livestock === true || e.kind === 'sheep' || e.kind === 'deer') &&
  e.owner === 0 &&
  e.hp > 0
));
const foodTargets = farms.concat(ownLivestock, wildLivestock, foodNodes);
const byKind = {
  food: foodTargets,
  wood: preferOwnTerritory(api.resources('wood')),
  gold: preferOwnTerritory(api.resources('gold')),
  stone: preferOwnTerritory(api.resources('stone')),
};

const counts = { food: 0, wood: 0, gold: 0, stone: 0 };
for (let i = 0; i < vils.length; i++) {
  const v = vils[i];
  if (v.order === 'idle' || v.activity === 'idle') continue;
  const role = (v.carrying && v.carrying.kind) || mem.roles[String(v.id)] || 'food';
  if (counts[role] !== undefined) counts[role]++;
}

const total = Math.max(1, vils.length);
const want = {
  food: Math.max(1, Math.round(total * foodRatio)),
  wood: Math.max(1, Math.round(total * woodRatio)),
  gold: obs.age >= 1 ? Math.round(total * goldRatio) : Math.floor(total * goldRatio),
  stone: obs.age >= 1 ? Math.round(total * stoneRatio) : 0,
};
const fallbackOrder = ['food', 'wood', 'gold', 'stone'];

for (let i = 0; i < unassignedVils.length; i++) {
  const v = unassignedVils[i];
  let bestKind = null;
  let bestDeficit = -999;
  for (let k = 0; k < fallbackOrder.length; k++) {
    const rk = fallbackOrder[k];
    if (!byKind[rk].length) continue;
    const deficit = want[rk] - counts[rk];
    if (deficit > bestDeficit) {
      bestDeficit = deficit;
      bestKind = rk;
    }
  }
  if (!bestKind) continue;
  const target = api.nearest(v, byKind[bestKind]);
  if (target) {
    cmds.push(api.gather([v.id], target));
    counts[bestKind]++;
    mem.roles[String(v.id)] = bestKind;
  }
}

// 3. Keep Town Centers producing villagers when affordable and housed.
if (trainVillagers && vils.length < villCap) {
  let foodLeft = obs.food;
  let popRoom = obs.populationCap - obs.population;
  const tcs = api.myBuildings('town-center');
  for (let i = 0; i < tcs.length; i++) {
    const tc = tcs[i];
    if (tc.buildProgress !== undefined || tc.training || tc.researching) continue;
    if (foodLeft >= 50 && popRoom > 0) {
      cmds.push(api.train(tc.id, 'villager'));
      foodLeft -= 50;
      popRoom--;
    }
  }
}

return cmds;
`,
  }),

  builtinSkill({
    id: 'defend_home_tc',
    name: 'Defend Home Town Center',
    civs: ['britons', 'inca'],
    tags: ['defense', 'home', 'town-bell', 'military', 'raid'],
    description: 'Detects enemy raiders near own Town Center or villagers, rallies military defenders, rings Town Bell when critical, and releases it when clear.',
    paramsSchema: {
      threatRadius: 'number (default 18)',
      criticalRadius: 'number (default 10)',
    },
    code: `
const cmds = [];
const threatRadius = typeof params.threatRadius === 'number' ? params.threatRadius : 18;
const criticalRadius = typeof params.criticalRadius === 'number' ? params.criticalRadius : 10;

const tcs = api.myBuildings('town-center').filter(b => b.buildProgress === undefined);
const vils = api.myUnits('villager');
const enemies = api.enemyUnits();

const nonCombat = { villager: true, monk: true, 'trade-cart': true, 'trade-cog': true, 'fishing-ship': true, king: true };
const defenders = api.myUnits().filter(u => !nonCombat[u.kind] && (u.order === 'idle' || u.order === 'move'));

const homeThreats = [];
for (let i = 0; i < enemies.length; i++) {
  const e = enemies[i];
  let nearHome = false;
  for (let j = 0; j < tcs.length; j++) {
    if (api.dist(e, tcs[j]) <= threatRadius) { nearHome = true; break; }
  }
  if (!nearHome) {
    for (let j = 0; j < vils.length; j++) {
      if (api.dist(e, vils[j]) <= 6) { nearHome = true; break; }
    }
  }
  if (nearHome) homeThreats.push(e);
}

if (homeThreats.length > 0) {
  const anchor = tcs[0] || vils[0] || homeThreats[0];
  const primary = api.nearest(anchor, homeThreats);
  if (primary && defenders.length > 0) {
    cmds.push(api.attack(defenders.map(d => d.id), primary));
  }
  for (let i = 0; i < tcs.length; i++) {
    const tc = tcs[i];
    const closeThreat = homeThreats.some(e => api.dist(e, tc) <= criticalRadius);
    const tcDamaged = tc.hp < tc.maxHp * 0.85;
    const outnumbered = homeThreats.length >= 2 && defenders.length < homeThreats.length;
    const vilsNearTc = vils.some(v => api.dist(v, tc) <= 18);
    if ((closeThreat || tcDamaged || outnumbered) && !tc.townBell && vilsNearTc) {
      cmds.push(api.townBell(tc.id, true));
      mem.bellActive = true;
    }
  }
} else {
  for (let i = 0; i < tcs.length; i++) {
    const tc = tcs[i];
    if (tc.townBell) {
      cmds.push(api.townBell(tc.id, false));
      mem.bellActive = false;
    }
  }
}

return cmds;
`,
  }),

  builtinSkill({
    id: 'repair_critical_buildings',
    name: 'Repair Critical Buildings',
    civs: ['britons', 'inca'],
    tags: ['defense', 'repair', 'buildings', 'economy'],
    description: 'Dispatches nearby villagers to repair damaged own Town Centers, Castles, Towers, Gates, and Settlements when resources allow.',
    paramsSchema: {
      hpThreshold: 'number (default 0.92)',
      maxRepairers: 'number (default 2)',
    },
    code: `
const cmds = [];
const hpThreshold = typeof params.hpThreshold === 'number' ? params.hpThreshold : 0.92;
const maxRepairers = typeof params.maxRepairers === 'number' ? params.maxRepairers : 2;

const priorityRank = {
  'town-center': 1,
  castle: 2,
  'bombard-tower': 3,
  keep: 4,
  'guard-tower': 5,
  'watch-tower': 6,
  'fortified-gate': 7,
  'stone-gate': 8,
  'palisade-gate': 9,
  settlement: 10,
};
const stoneBuildings = {
  castle: true,
  'watch-tower': true,
  'guard-tower': true,
  keep: true,
  'bombard-tower': true,
  'stone-gate': true,
  'fortified-gate': true,
};

const damaged = api.myBuildings().filter(b =>
  b.buildProgress === undefined &&
  priorityRank[b.kind] !== undefined &&
  b.hp > 0 &&
  b.hp < b.maxHp * hpThreshold
);
if (!damaged.length) return cmds;

damaged.sort((a, b) =>
  (priorityRank[a.kind] - priorityRank[b.kind]) ||
  ((a.hp / a.maxHp) - (b.hp / b.maxHp)) ||
  (a.id - b.id)
);

const vils = api.myUnits('villager');
let activeRepairers = 0;
const available = [];
for (let i = 0; i < vils.length; i++) {
  const v = vils[i];
  if (v.order === 'repair' || v.activity === 'repairing') {
    activeRepairers++;
  } else if (v.order !== 'build' && v.order !== 'garrison') {
    available.push(v);
  }
}

let needed = Math.max(0, maxRepairers - activeRepairers);
if (needed <= 0 || !available.length) return cmds;

for (let i = 0; i < damaged.length && needed > 0; i++) {
  const b = damaged[i];
  const needsStone = !!stoneBuildings[b.kind];
  if (needsStone ? obs.stone < 10 : obs.wood < 15) continue;

  available.sort((a, c) => {
    const idleA = (a.order === 'idle' || a.activity === 'idle') ? 0 : 1;
    const idleC = (c.order === 'idle' || c.activity === 'idle') ? 0 : 1;
    if (idleA !== idleC) return idleA - idleC;
    return api.dist(a, b) - api.dist(c, b);
  });

  const chosen = available.splice(0, needed);
  if (chosen.length) {
    cmds.push(api.repair(chosen.map(v => v.id), b));
    needed -= chosen.length;
  }
}

return cmds;
`,
  }),

  builtinSkill({
    id: 'respond_to_ally_flare',
    name: 'Respond to Ally Flare',
    civs: ['britons', 'inca'],
    tags: ['coop', 'ally', 'flare', 'tactics', 'military'],
    description: 'Attack-moves idle military squads toward recent allied map flare coordinates while keeping a small home reserve if under raid.',
    paramsSchema: {
      maxAgeSeconds: 'number (default 60)',
      reserveHome: 'number (default 1)',
    },
    code: `
const cmds = [];
const maxAgeSeconds = typeof params.maxAgeSeconds === 'number' ? params.maxAgeSeconds : 60;
const reserveHome = typeof params.reserveHome === 'number' ? params.reserveHome : 1;

let latestFlare = null;
for (let i = api.events.length - 1; i >= 0; i--) {
  const ev = api.events[i];
  if (ev.kind === 'flare' && ev.target && (obs.time - ev.gameTime) <= maxAgeSeconds) {
    latestFlare = ev;
    break;
  }
}
if (!latestFlare) return cmds;

const nonCombat = { villager: true, monk: true, 'trade-cart': true, 'trade-cog': true, 'fishing-ship': true, king: true };
const military = api.myUnits().filter(u => !nonCombat[u.kind]);
if (!military.length) return cmds;

const tc = api.myBuildings('town-center')[0];
const homeUnderAttack = tc && api.enemyUnits().some(e => api.dist(e, tc) <= 14);

const flareKey = (latestFlare.fromSeat || 0) + ':' + Math.round(latestFlare.target.x) + ':' + Math.round(latestFlare.target.y) + ':' + Math.round(latestFlare.gameTime);
const isNewFlare = mem.lastFlareKey !== flareKey;
const cooldownOk = typeof mem.lastSentTime !== 'number' || (obs.time - mem.lastSentTime) >= 6;

const candidates = military.filter(u => {
  if (isNewFlare) return u.order === 'idle' || u.order === 'move' || u.order === 'patrol';
  return u.order === 'idle' && api.dist(u, latestFlare.target) > 8;
});

if (!candidates.length || (!isNewFlare && !cooldownOk)) return cmds;

candidates.sort((a, b) => api.dist(a, latestFlare.target) - api.dist(b, latestFlare.target));
const keep = homeUnderAttack ? Math.min(reserveHome, Math.max(0, candidates.length - 1)) : 0;
const squad = keep > 0 ? candidates.slice(0, candidates.length - keep) : candidates;

if (squad.length > 0) {
  cmds.push(api.attackMove(squad.map(u => u.id), latestFlare.target));
  mem.lastFlareKey = flareKey;
  mem.lastSentTime = obs.time;
}

return cmds;
`,
  }),

  builtinSkill({
    id: 'fulfill_ally_tribute',
    name: 'Fulfill Ally Tribute Request',
    civs: ['britons', 'inca'],
    tags: ['coop', 'ally', 'tribute', 'economy', 'market', 'chat'],
    description: 'Reads allied chat resource requests and sends surplus tribute through an owned completed Market while preserving a safety reserve.',
    paramsSchema: {
      minReserve: 'number (default 150)',
      defaultAmount: 'number (default 150)',
      maxAmount: 'number (default 400)',
    },
    code: `
const cmds = [];
const hasMarket = api.myBuildings('market').some(b => b.buildProgress === undefined);
if (!hasMarket) return cmds;

const minReserve = typeof params.minReserve === 'number' ? params.minReserve : 150;
const defaultAmount = typeof params.defaultAmount === 'number' ? params.defaultAmount : 150;
const maxAmount = typeof params.maxAmount === 'number' ? params.maxAmount : 400;
const rawFee = (obs.market && typeof obs.market.tributeFee === 'number') ? obs.market.tributeFee : 30;
const fee = rawFee > 1 ? rawFee / 100 : rawFee;

if (!mem.fulfilled || typeof mem.fulfilled !== 'object') mem.fulfilled = {};

const stock = { food: obs.food, wood: obs.wood, gold: obs.gold, stone: obs.stone };
const intentPattern = /(need|send|tribute|spare|please|help|give|short|low|want|sling|share)/i;
const resPattern = /(?:(\\d{2,4})\\s*)?(food|wood|gold|stone)/i;

for (let i = 0; i < api.events.length; i++) {
  const ev = api.events[i];
  if (ev.kind !== 'chat' || !ev.text || typeof ev.fromSeat !== 'number') continue;
  if (ev.fromEnemy === true || ev.fromSeat === obs.player) continue;
  // Strictly require an explicit allied seat (never tribute in 1v1 where api.allies is empty!).
  if (api.allies.indexOf(ev.fromSeat) === -1) continue;

  const key = ev.fromSeat + ':' + Math.round(ev.gameTime * 10) + ':' + ev.text.slice(0, 48);
  if (mem.fulfilled[key]) continue;

  if (!intentPattern.test(ev.text)) continue;
  const match = resPattern.exec(ev.text);
  if (!match) continue;

  const res = match[2].toLowerCase();
  const parsedAmt = match[1] ? parseInt(match[1], 10) : defaultAmount;
  const wanted = Math.max(50, Math.min(maxAmount, Number.isFinite(parsedAmt) ? parsedAmt : defaultAmount));

  const maxSendable = Math.floor((stock[res] - minReserve) / (1 + fee));
  const amount = Math.min(wanted, maxSendable);
  if (amount >= 50) {
    cmds.push(api.tribute(ev.fromSeat, res, amount));
    stock[res] -= Math.ceil(amount * (1 + fee));
    mem.fulfilled[key] = true;
  }
}

return cmds;
`,
  }),

  builtinSkill({
    id: 'raid_enemy_economy',
    name: 'Raid Enemy Economy',
    civs: ['britons', 'inca'],
    tags: ['offense', 'raid', 'military', 'harass'],
    description: 'Sends idle mobile and ranged raiders to harass sighted enemy villagers and exposed economy camps when home is safe.',
    paramsSchema: {
      minRaiders: 'number (default 2)',
      maxRaiders: 'number (default 6)',
    },
    code: `
const cmds = [];
const minRaiders = typeof params.minRaiders === 'number' ? params.minRaiders : 2;
const maxRaiders = typeof params.maxRaiders === 'number' ? params.maxRaiders : 6;

const tc = api.myBuildings('town-center')[0];
if (tc && api.enemyUnits().some(e => e.kind !== 'villager' && api.dist(e, tc) <= 14)) return cmds;

const excluded = {
  villager: true, monk: true, 'trade-cart': true, 'trade-cog': true,
  'fishing-ship': true, king: true, 'battering-ram': true, 'capped-ram': true,
  trebuchet: true, mangonel: true, onager: true,
};
const raiders = api.myUnits().filter(u => !excluded[u.kind] && u.order === 'idle');
if (raiders.length < minRaiders) return cmds;

const enemyVils = api.enemyUnits('villager');
const ecoKinds = { mill: true, 'lumber-camp': true, 'mining-camp': true, settlement: true, farm: true, 'town-center': true };
const enemyEcoBuildings = api.enemyBuildings().filter(b => !!ecoKinds[b.kind]);
const targets = enemyVils.length > 0 ? enemyVils : enemyEcoBuildings;
if (!targets.length) return cmds;

let cx = 0;
let cy = 0;
for (let i = 0; i < raiders.length; i++) { cx += raiders[i].x; cy += raiders[i].y; }
const center = { x: cx / raiders.length, y: cy / raiders.length };

const target = api.nearest(center, targets);
if (!target) return cmds;

raiders.sort((a, b) => api.dist(a, target) - api.dist(b, target));
const pack = raiders.slice(0, maxRaiders);
cmds.push(api.attack(pack.map(u => u.id), target));
mem.lastRaidTargetId = target.id;

return cmds;
`,
  }),

  builtinSkill({
    id: 'briton_longbow_screen',
    name: 'Britons Longbow Mass & Screen',
    civs: ['britons'],
    tags: ['britons', 'ranged', 'longbowman', 'archer', 'military', 'production', 'combat'],
    description: 'Trains Britons Longbowmen and Crossbowmen/Archers, screens with frontline melee, kites close melee threats, and focus-fires sighted enemies.',
    paramsSchema: {
      minPushMass: 'number (default 4)',
      kiteDistance: 'number (default 3.2)',
    },
    code: `
const cmds = [];
if (api.civ !== 'britons') return cmds;

const minPushMass = typeof params.minPushMass === 'number' ? params.minPushMass : 4;
const kiteDistance = typeof params.kiteDistance === 'number' ? params.kiteDistance : 3.2;

let woodLeft = obs.wood;
let goldLeft = obs.gold;
let popRoom = Math.max(0, obs.populationCap - obs.population);

// 1. Train Longbowmen at Castles (Castle Age+).
if (obs.age >= 2) {
  const castles = api.myBuildings('castle');
  const lbKind = obs.researched.indexOf('elite-longbowman') >= 0 ? 'elite-longbowman' : 'longbowman';
  for (let i = 0; i < castles.length; i++) {
    const c = castles[i];
    if (c.buildProgress !== undefined || c.training || c.researching) continue;
    if (woodLeft >= 35 && goldLeft >= 40 && popRoom > 0) {
      cmds.push(api.train(c.id, lbKind));
      woodLeft -= 35;
      goldLeft -= 40;
      popRoom--;
    }
  }
}

// 2. Train Archer line at Archery Ranges (Feudal Age+).
if (obs.age >= 1) {
  const ranges = api.myBuildings('archery-range');
  const archerKind = obs.researched.indexOf('arbalester') >= 0
    ? 'arbalester'
    : (obs.researched.indexOf('crossbowman') >= 0 ? 'crossbowman' : 'archer');
  for (let i = 0; i < ranges.length; i++) {
    const r = ranges[i];
    if (r.buildProgress !== undefined || r.training || r.researching) continue;
    if (woodLeft >= 25 && goldLeft >= 45 && popRoom > 0) {
      cmds.push(api.train(r.id, archerKind));
      woodLeft -= 25;
      goldLeft -= 45;
      popRoom--;
    }
  }
}

// 3. Screen melee threats and focus-fire with Britons ranged mass.
const rangedKinds = {
  longbowman: true, 'elite-longbowman': true, archer: true,
  crossbowman: true, arbalester: true, skirmisher: true, 'elite-skirmisher': true,
};
const meleeKinds = {
  spearman: true, pikeman: true, halberdier: true, militia: true,
  'man-at-arms': true, 'long-swordsman': true, 'two-handed-swordsman': true,
  champion: true, knight: true, cavalier: true, 'scout-cavalry': true, 'light-cavalry': true,
};
const myUnits = api.myUnits();
const ranged = myUnits.filter(u => !!rangedKinds[u.kind]);
const screeners = myUnits.filter(u => !!meleeKinds[u.kind] && (u.order === 'idle' || u.order === 'move'));
const enemyUnits = api.enemyUnits();
const enemyBuildings = api.enemyBuildings();
const tc = api.myBuildings('town-center')[0];

if (ranged.length > 0 && enemyUnits.length > 0) {
  let rx = 0;
  let ry = 0;
  for (let i = 0; i < ranged.length; i++) { rx += ranged[i].x; ry += ranged[i].y; }
  const ball = { x: rx / ranged.length, y: ry / ranged.length };
  const closestThreat = api.nearest(ball, enemyUnits);

  if (closestThreat && screeners.length > 0) {
    cmds.push(api.attack(screeners.map(u => u.id), closestThreat));
  }

  const kiteIds = [];
  const shootIds = [];
  for (let i = 0; i < ranged.length; i++) {
    const u = ranged[i];
    const threat = api.nearest(u, enemyUnits);
    if (!threat) continue;
    if (tc && api.dist(u, threat) <= kiteDistance && screeners.length === 0) {
      kiteIds.push(u.id);
    } else if (u.order === 'idle' || u.order === 'move') {
      shootIds.push(u.id);
    }
  }

  if (kiteIds.length > 0 && closestThreat && tc) {
    const dx = tc.x - closestThreat.x;
    const dy = tc.y - closestThreat.y;
    const len = Math.max(0.01, Math.hypot(dx, dy));
    const retreat = {
      x: Math.max(1, Math.min(obs.mapWidth - 1, ball.x + (dx / len) * 3.5)),
      y: Math.max(1, Math.min(obs.mapHeight - 1, ball.y + (dy / len) * 3.5)),
    };
    cmds.push(api.move(kiteIds, retreat));
  }
  if (shootIds.length > 0 && closestThreat) {
    cmds.push(api.attack(shootIds, closestThreat));
  }
} else if (ranged.length >= minPushMass && enemyBuildings.length > 0) {
  const idleRanged = ranged.filter(u => u.order === 'idle');
  if (idleRanged.length >= minPushMass) {
    const target = api.nearest(idleRanged[0], enemyBuildings);
    if (target) cmds.push(api.attackMove(idleRanged.map(u => u.id), target));
  }
}

return cmds;
`,
  }),

  builtinSkill({
    id: 'inca_kamayuk_slinger_push',
    name: 'Inca Kamayuk & Slinger Push',
    civs: ['inca'],
    tags: ['inca', 'settlement', 'kamayuk', 'slinger', 'champi', 'military', 'production', 'combat'],
    description: 'Settlement-aware Inca economy plus Champi, Kamayuk, and Slinger production and coordinated anti-infantry combined-arms push.',
    paramsSchema: {
      minPushSize: 'number (default 3)',
    },
    code: `
const cmds = [];
if (api.civ !== 'inca') return cmds;

const minPushSize = typeof params.minPushSize === 'number' ? params.minPushSize : 3;

// 1. Settlement-aware eco: assign idle villagers near completed Settlements to nearby gold/wood/food.
const settlements = api.myBuildings('settlement').filter(s => s.buildProgress === undefined);
if (settlements.length > 0) {
  const idleVils = api.myUnits('villager').filter(v => v.order === 'idle' || v.activity === 'idle');
  const resAll = api.resources('gold').concat(api.resources('wood'), api.resources('food').filter(r => r.node !== 'fish'));
  for (let i = 0; i < idleVils.length; i++) {
    const v = idleVils[i];
    const nearSet = api.nearest(v, settlements);
    if (nearSet && api.dist(v, nearSet) <= 16) {
      const node = api.nearest(nearSet, resAll);
      if (node && api.dist(nearSet, node) <= 16) {
        cmds.push(api.gather([v.id], node));
      }
    }
  }
}

// 2. Train signature Inca army: Kamayuks (Castle), Slingers (Range), Champi line (Barracks).
let foodLeft = obs.food;
let woodLeft = obs.wood;
let goldLeft = obs.gold;
let popRoom = Math.max(0, obs.populationCap - obs.population);

if (obs.age >= 2) {
  const castles = api.myBuildings('castle');
  const kamayukKind = obs.researched.indexOf('elite-kamayuk') >= 0 ? 'dat-unit-881' : 'dat-unit-879';
  for (let i = 0; i < castles.length; i++) {
    const c = castles[i];
    if (c.buildProgress !== undefined || c.training || c.researching) continue;
    if (foodLeft >= 65 && goldLeft >= 30 && popRoom > 0) {
      cmds.push(api.train(c.id, kamayukKind));
      foodLeft -= 65;
      goldLeft -= 30;
      popRoom--;
    }
  }

  const ranges = api.myBuildings('archery-range');
  for (let i = 0; i < ranges.length; i++) {
    const r = ranges[i];
    if (r.buildProgress !== undefined || r.training || r.researching) continue;
    if (foodLeft >= 45 && goldLeft >= 40 && popRoom > 0) {
      cmds.push(api.train(r.id, 'dat-unit-185'));
      foodLeft -= 45;
      goldLeft -= 40;
      popRoom--;
    }
  }
} else if (obs.age >= 1) {
  const ranges = api.myBuildings('archery-range');
  for (let i = 0; i < ranges.length; i++) {
    const r = ranges[i];
    if (r.buildProgress !== undefined || r.training || r.researching) continue;
    if (woodLeft >= 25 && goldLeft >= 45 && popRoom > 0) {
      cmds.push(api.train(r.id, 'archer'));
      woodLeft -= 25;
      goldLeft -= 45;
      popRoom--;
    }
  }
}

const barracksList = api.myBuildings('barracks');
const champiKind = obs.researched.indexOf('elite-champi-warrior') >= 0 ? 'dat-unit-2554'
  : obs.researched.indexOf('champi-warrior') >= 0 ? 'dat-unit-2552'
  : obs.researched.indexOf('champi-runner') >= 0 ? 'dat-unit-2588' : 'dat-unit-2550';
for (let i = 0; i < barracksList.length; i++) {
  const b = barracksList[i];
  if (b.buildProgress !== undefined || b.training || b.researching) continue;
  if (foodLeft >= 50 && goldLeft >= 25 && popRoom > 0) {
    cmds.push(api.train(b.id, champiKind));
    foodLeft -= 50;
    goldLeft -= 25;
    popRoom--;
  }
}

// 3. Combined-arms push: Slingers focus enemy infantry; Kamayuks & Champis engage frontline/buildings.
const champiKinds = { 'dat-unit-2550': true, 'dat-unit-2588': true, 'dat-unit-2552': true, 'dat-unit-2554': true };
const kamayukKinds = { 'dat-unit-879': true, 'dat-unit-881': true };
const infantryTargets = {
  militia: true, 'man-at-arms': true, 'long-swordsman': true, 'two-handed-swordsman': true,
  champion: true, spearman: true, pikeman: true, halberdier: true,
};

const units = api.myUnits();
const slingers = units.filter(u => u.kind === 'dat-unit-185' && (u.order === 'idle' || u.order === 'move'));
const frontline = units.filter(u => (!!kamayukKinds[u.kind] || !!champiKinds[u.kind]) && (u.order === 'idle' || u.order === 'move'));
const totalArmy = slingers.length + frontline.length;
const enemyUnits = api.enemyUnits();
const enemyBuildings = api.enemyBuildings();
const home = api.myBuildings('town-center')[0] || settlements[0];
const enemyNearHome = home && enemyUnits.some(e => api.dist(e, home) <= 22);

if (totalArmy >= minPushSize || (enemyNearHome && totalArmy > 0)) {
  if (enemyUnits.length > 0) {
    const enemyInf = enemyUnits.filter(e => !!infantryTargets[e.kind]);
    if (slingers.length > 0) {
      const slingerTarget = api.nearest(slingers[0], enemyInf.length ? enemyInf : enemyUnits);
      if (slingerTarget) cmds.push(api.attack(slingers.map(u => u.id), slingerTarget));
    }
    if (frontline.length > 0) {
      const frontTarget = api.nearest(frontline[0], enemyUnits);
      if (frontTarget) cmds.push(api.attack(frontline.map(u => u.id), frontTarget));
    }
  } else if (enemyBuildings.length > 0) {
    const squad = frontline.concat(slingers);
    const bTarget = api.nearest(squad[0], enemyBuildings);
    if (bTarget) cmds.push(api.attackMove(squad.map(u => u.id), bTarget));
  }
}

return cmds;
`,
  }),
];
