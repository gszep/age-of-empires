/**
 * Presentation-only AoE2:DE Post-Game Statistics screen, live match timeline/stats
 * tracker, and copyable seed/replay report builder.
 *
 * Derived strictly from `ReadonlyGameState`, `calculateAllScores`, and optional
 * presentation-side `MatchStatsTracker` observations — ZERO simulation, protocol,
 * or replay checksum (`synchronizationHash`) impact.
 */
import { AGE_NAMES, TICK_SECONDS, isBuilding, isUnit, type GameRules } from '../sim/data';
import { civilizationRules } from '../sim/civilizations';
import { assetScore, calculateAllScores } from '../sim/score';
import { occupiedSeats, sameSide, seatValue } from '../sim/army-teams';
import { getSpatialEntities } from '../sim/visibility';
import type { DeepReadonly, Entity, EntityKind, PlayerId, ReadonlyGameState, ResourceKind, SeatMap } from '../sim/types';
import type { MatchSetup } from '../match-setup';

export type PostGameTabId = 'overall' | 'military' | 'economy' | 'technology' | 'society' | 'timeline';

export interface PostGameTimelineSample {
  tick: number;
  seconds: number;
  pop: SeatMap<number>;
  score: SeatMap<number>;
}

export interface PostGameSeatPresence {
  name?: string;
  color?: string;
  civIconUrl?: string;
}

export interface PostGameSeatRow {
  seat: PlayerId;
  team?: number;
  name: string;
  civilization: string;
  civIconUrl?: string;
  color: string;
  defeated: boolean;
  winner: boolean;
  totalScore: number;
  militaryScore: number;
  economyScore: number;
  technologyScore: number;
  societyScore: number;
  finalAge: string;
  ageIndex: number;
  livingVillagers: number;
  livingMilitary: number;
  banked: { food: number; wood: number; gold: number; stone: number };
  collected?: { food: number; wood: number; gold: number; stone: number };
  /** Military stats (undefined on cold saves without live tracking -> shown honestly as `—`). */
  unitsKilled?: number;
  unitsLost?: number;
  buildingsRazed?: number;
  buildingsLost?: number;
  unitsConverted?: number;
  largestArmy: number;
  largestArmyTracked: boolean;
  /** Economy stats. */
  villagerHigh: number;
  villagerHighTracked: boolean;
  tradeProfit?: number;
  tributeSent?: number;
  tributeReceived?: number;
  /** Technology stats. */
  feudalAgeSeconds?: number;
  castleAgeSeconds?: number;
  imperialAgeSeconds?: number;
  technologiesResearched: number;
  exploredPercent: number;
  /** Society stats. */
  castlesBuilt: number;
  wondersBuilt: number;
  relicsCaptured: number;
}

export interface PostGameSummary {
  durationSeconds: number;
  durationLabel: string;
  tick: number;
  map: string;
  mapLabel: string;
  seed: number;
  mode: string;
  modeLabel: string;
  populationLimit: number;
  outcome?: 'victory' | 'defeat' | 'draw';
  hasLiveTracking: boolean;
  hasLiveTimeline: boolean;
  timeline: readonly PostGameTimelineSample[];
  reportText: string;
  rows: PostGameSeatRow[];
}

export interface BuildPostGameOptions {
  tracker?: MatchStatsTracker;
  timeline?: readonly PostGameTimelineSample[];
  present?: (seat: PlayerId) => PostGameSeatPresence | undefined;
  outcome?: 'victory' | 'defeat' | 'draw';
}

export const POST_GAME_TABS: readonly { id: PostGameTabId; label: string }[] = [
  { id: 'overall', label: 'Overall' },
  { id: 'military', label: 'Military' },
  { id: 'economy', label: 'Economy' },
  { id: 'technology', label: 'Technology' },
  { id: 'society', label: 'Society' },
  { id: 'timeline', label: 'Timeline' },
];

const DEFAULT_SEAT_COLORS: Record<number, string> = {
  1: '#3b78e7',
  2: '#d93b3b',
  3: '#2eb84a',
  4: '#e6c229',
  5: '#25b8c4',
  6: '#b04ce6',
  7: '#9c9c9c',
  8: '#eb8324',
};

const MAP_LABELS: Record<string, string> = {
  arabia: 'Arabia',
  'black-forest': 'Black Forest',
  islands: 'Islands',
  senlac: 'Senlac Hill (1066)',
  windsor: 'Windsor (1216)',
};

const MODE_LABELS: Record<string, string> = {
  'random-map': 'Random Map',
  regicide: 'Regicide',
};

const TIMELINE_SAMPLE_INTERVAL_TICKS = 100; // 5 game-seconds at 20 Hz
const TIMELINE_MAX_SAMPLES = 240;

export function formatMatchDuration(seconds: number): string {
  const safe = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  const hours = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  if (hours > 0) {
    return `${hours}:${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
  }
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

function formatNumber(value: number): string {
  return Math.round(value).toLocaleString('en-US');
}

function formatMapLabel(map: string): string {
  if (MAP_LABELS[map]) return MAP_LABELS[map];
  return map
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map(part => part[0].toUpperCase() + part.slice(1))
    .join(' ') || 'Arabia';
}

function countNonAutoTechnologies(researched: readonly string[]): number {
  let count = 0;
  for (let i = 0; i < researched.length; i++) {
    const key = researched[i];
    if (!key.startsWith('automatic-') && !key.startsWith('civ-')) count++;
  }
  return count;
}

function seatExploredPercent(state: ReadonlyGameState, seat: PlayerId): number {
  const area = state.width * state.height;
  if (area <= 0) return 0;
  const tiles = seatValue(state.visibility, seat).explored;
  let explored = 0;
  for (let i = 0, n = tiles.length; i < n; i++) {
    if (tiles[i]) explored++;
  }
  return Math.max(0, Math.min(100, Math.round((explored * 100) / area)));
}

interface SeatLiveCounts {
  villagers: number;
  military: number;
  castles: number;
  wonders: number;
  relics: number;
  convertedHeld: number;
}

function collectSeatEntityCounts(
  state: ReadonlyGameState,
  seats: readonly PlayerId[],
): Map<PlayerId, SeatLiveCounts> {
  const counts = new Map<PlayerId, SeatLiveCounts>();
  for (const seat of seats) {
    counts.set(seat, { villagers: 0, military: 0, castles: 0, wonders: 0, relics: 0, convertedHeld: 0 });
  }
  const visit = (list: readonly DeepReadonly<Entity>[]) => {
    for (let i = 0, n = list.length; i < n; i++) {
      const entity = list[i];
      if (entity.dead) continue;
      if (entity.owner !== 0) {
        const entry = counts.get(entity.owner);
        if (entry) {
          if (isUnit(entity.kind)) {
            if (entity.kind === 'villager') entry.villagers++;
            else entry.military++;
            if (entity.scoreConverted) entry.convertedHeld++;
          } else if (entity.buildProgress === undefined) {
            if (entity.kind === 'castle') entry.castles++;
            else if (entity.kind === 'wonder') entry.wonders++;
          }
          if (entity.relics?.length) entry.relics += entity.relics.length;
        }
      }
      if (entity.garrison?.length) visit(entity.garrison);
    }
  };
  visit(getSpatialEntities(state).nonResRefs);
  return counts;
}

function civilizationLabel(state: ReadonlyGameState, key: string): string {
  const profile = civilizationRules(state.rules as GameRules, key);
  if (profile?.civilization.displayName) return profile.civilization.displayName;
  if (profile?.civilization.name) return profile.civilization.name;
  return key ? key[0].toUpperCase() + key.slice(1) : 'Open';
}

interface TrackedEntityInfo {
  owner: PlayerId;
  kind: EntityKind;
  isUnit: boolean;
  isBuilding: boolean;
  completed: boolean;
  converted: boolean;
  scoreValue: number;
  tradeCarrying: number;
}

interface SeatTrackedStats {
  unitsKilled: number;
  unitsLost: number;
  buildingsRazed: number;
  buildingsLost: number;
  unitsConverted: number;
  largestArmy: number;
  villagerHigh: number;
  castlesBuilt: number;
  wondersBuilt: number;
  collected: { food: number; wood: number; gold: number; stone: number };
  tradeProfit: number;
  tributeSent: number;
  tributeReceived: number;
  feudalAgeSeconds?: number;
  castleAgeSeconds?: number;
  imperialAgeSeconds?: number;
}

/**
 * Pure presentation-layer match observer. Tracks live timeline samples,
 * Age-up timestamps, combat kills/losses, economic inflows, trade profit, and
 * tributes without adding a single field to `GameState` or altering replay hashes.
 */
export class MatchStatsTracker {
  private initialized = false;
  private startedFromTick = 0;
  private lastTick = -1;
  private lastSampleTick = -Infinity;
  private readonly known = new Map<number, TrackedEntityInfo>();
  private readonly prevAges = new Map<PlayerId, number>();
  private readonly prevKilledValue = new Map<PlayerId, number>();
  private readonly prevBanked = new Map<PlayerId, { food: number; wood: number; gold: number; stone: number }>();
  private readonly stats = new Map<PlayerId, SeatTrackedStats>();
  private samples: PostGameTimelineSample[] = [];

  reset(): void {
    this.initialized = false;
    this.startedFromTick = 0;
    this.lastTick = -1;
    this.lastSampleTick = -Infinity;
    this.known.clear();
    this.prevAges.clear();
    this.prevKilledValue.clear();
    this.prevBanked.clear();
    this.stats.clear();
    this.samples = [];
  }

  get hasFullHistory(): boolean {
    return this.initialized && this.startedFromTick <= 20;
  }

  get timelineSamples(): readonly PostGameTimelineSample[] {
    return this.samples;
  }

  seatStats(seat: PlayerId): SeatTrackedStats | undefined {
    return this.stats.get(seat);
  }

  recordTribute(
    sender: PlayerId,
    recipient: PlayerId,
    transfers: readonly { resource: ResourceKind; amount: number; fee?: number }[],
  ): void {
    let sentTotal = 0;
    let receivedTotal = 0;
    for (const t of transfers) {
      if (t.amount > 0) {
        receivedTotal += t.amount;
        sentTotal += t.amount + (t.fee ?? 0);
      }
    }
    if (sentTotal <= 0 && receivedTotal <= 0) return;
    const s = this.ensureSeat(sender);
    const r = this.ensureSeat(recipient);
    s.tributeSent += sentTotal;
    r.tributeReceived += receivedTotal;
  }

  observe(state: ReadonlyGameState, forceTimelineSample = false): void {
    if (this.initialized && state.tick === this.lastTick && !forceTimelineSample) return;
    if (this.initialized && state.tick < this.lastTick) this.reset();

    const seats = occupiedSeats(state);
    const seconds = Math.floor(state.tick * TICK_SECONDS);

    if (!this.initialized) {
      this.initialized = true;
      this.startedFromTick = state.tick;
      this.lastTick = state.tick;
      for (const seat of seats) {
        const p = seatValue(state.players, seat);
        this.ensureSeat(seat);
        this.prevAges.set(seat, p.age);
        this.prevKilledValue.set(seat, p.scoreKilledValue ?? 0);
        this.prevBanked.set(seat, { food: p.food, wood: p.wood, gold: p.gold, stone: p.stone });
      }
      this.seedKnownEntities(state, seats);
      this.captureTimelineSample(state, seats, seconds);
      return;
    }

    this.lastTick = state.tick;
    const seenIds = new Set<number>();
    const livingVillagers = new Map<PlayerId, number>();
    const livingMilitary = new Map<PlayerId, number>();
    for (const seat of seats) {
      this.ensureSeat(seat);
      livingVillagers.set(seat, 0);
      livingMilitary.set(seat, 0);
    }

    const visit = (list: readonly DeepReadonly<Entity>[]) => {
      for (let i = 0, n = list.length; i < n; i++) {
        const entity = list[i];
        if (entity.dead) continue;
        if (entity.owner !== 0) {
          const owner = entity.owner;
          seenIds.add(entity.id);
          const unit = isUnit(entity.kind);
          const building = isBuilding(entity.kind);
          const completed = building ? entity.buildProgress === undefined : true;
          const converted = Boolean(entity.scoreConverted);
          const tradeCarrying = (entity.kind === 'trade-cart' || entity.kind === 'trade-cog')
            ? Math.max(0, Math.floor(entity.carrying?.amount ?? 0))
            : 0;

          if (unit) {
            if (entity.kind === 'villager') {
              livingVillagers.set(owner, (livingVillagers.get(owner) ?? 0) + 1);
            } else {
              livingMilitary.set(owner, (livingMilitary.get(owner) ?? 0) + 1);
            }
          }

          const prev = this.known.get(entity.id);
          const seatStat = this.ensureSeat(owner);
          if (!prev) {
            if (building && completed) {
              if (entity.kind === 'castle') seatStat.castlesBuilt++;
              else if (entity.kind === 'wonder') seatStat.wondersBuilt++;
            }
          } else {
            if (prev.owner !== owner && converted) {
              seatStat.unitsConverted++;
            }
            if (building && !prev.completed && completed) {
              if (entity.kind === 'castle') seatStat.castlesBuilt++;
              else if (entity.kind === 'wonder') seatStat.wondersBuilt++;
            }
            if (prev.tradeCarrying > 0 && tradeCarrying === 0) {
              seatStat.tradeProfit += prev.tradeCarrying;
            }
          }

          this.known.set(entity.id, {
            owner,
            kind: entity.kind,
            isUnit: unit,
            isBuilding: building,
            completed,
            converted,
            scoreValue: assetScore(state, entity),
            tradeCarrying,
          });
        }
        if (entity.garrison?.length) visit(entity.garrison);
      }
    };
    visit(getSpatialEntities(state).nonResRefs);

    // Detect deaths / razed buildings since last observation.
    const lostItems: TrackedEntityInfo[] = [];
    for (const [id, prev] of this.known) {
      if (seenIds.has(id)) continue;
      this.known.delete(id);
      const ownerStats = this.ensureSeat(prev.owner);
      if (prev.isUnit) {
        ownerStats.unitsLost++;
        lostItems.push(prev);
      } else if (prev.isBuilding && prev.completed) {
        ownerStats.buildingsLost++;
        lostItems.push(prev);
      }
    }

    // Attribute enemy kills/razes using observed scoreKilledValue deltas (self-deletes have 0 enemy delta).
    const remainingKillDelta = new Map<PlayerId, number>();
    for (const seat of seats) {
      const p = seatValue(state.players, seat);
      const cur = p.scoreKilledValue ?? 0;
      const prev = this.prevKilledValue.get(seat) ?? cur;
      const delta = cur - prev;
      if (delta > 0.01) remainingKillDelta.set(seat, delta);
      this.prevKilledValue.set(seat, cur);
    }

    for (const lost of lostItems) {
      let bestKiller: PlayerId | undefined;
      let bestFit = Infinity;
      for (const [candidate, avail] of remainingKillDelta) {
        if (avail <= 0.01 || sameSide(state, candidate, lost.owner)) continue;
        const diff = Math.abs(avail - lost.scoreValue);
        if (diff < bestFit || (diff === bestFit && avail > (remainingKillDelta.get(bestKiller!) ?? 0))) {
          bestFit = diff;
          bestKiller = candidate;
        }
      }
      if (bestKiller !== undefined) {
        const killerStats = this.ensureSeat(bestKiller);
        if (lost.isUnit) killerStats.unitsKilled++;
        else if (lost.isBuilding) killerStats.buildingsRazed++;
        const nextAvail = Math.max(0, (remainingKillDelta.get(bestKiller) ?? 0) - lost.scoreValue);
        remainingKillDelta.set(bestKiller, nextAvail);
      }
    }

    // Update ages, high-water marks, and positive resource collection deltas.
    for (const seat of seats) {
      const p = seatValue(state.players, seat);
      const seatStat = this.ensureSeat(seat);

      const vils = livingVillagers.get(seat) ?? 0;
      const mil = livingMilitary.get(seat) ?? 0;
      if (vils > seatStat.villagerHigh) seatStat.villagerHigh = vils;
      if (mil > seatStat.largestArmy) seatStat.largestArmy = mil;

      const prevAge = this.prevAges.get(seat) ?? p.age;
      if (p.age > prevAge) {
        for (let a = prevAge + 1; a <= p.age; a++) {
          if (a === 1 && seatStat.feudalAgeSeconds === undefined) seatStat.feudalAgeSeconds = seconds;
          else if (a === 2 && seatStat.castleAgeSeconds === undefined) seatStat.castleAgeSeconds = seconds;
          else if (a === 3 && seatStat.imperialAgeSeconds === undefined) seatStat.imperialAgeSeconds = seconds;
        }
      }
      this.prevAges.set(seat, p.age);

      const prevRes = this.prevBanked.get(seat);
      if (prevRes) {
        if (p.food > prevRes.food) seatStat.collected.food += p.food - prevRes.food;
        if (p.wood > prevRes.wood) seatStat.collected.wood += p.wood - prevRes.wood;
        if (p.gold > prevRes.gold) seatStat.collected.gold += p.gold - prevRes.gold;
        if (p.stone > prevRes.stone) seatStat.collected.stone += p.stone - prevRes.stone;
      }
      this.prevBanked.set(seat, { food: p.food, wood: p.wood, gold: p.gold, stone: p.stone });
    }

    if (forceTimelineSample || state.tick - this.lastSampleTick >= TIMELINE_SAMPLE_INTERVAL_TICKS) {
      this.captureTimelineSample(state, seats, seconds);
    }
  }

  private ensureSeat(seat: PlayerId): SeatTrackedStats {
    let entry = this.stats.get(seat);
    if (!entry) {
      entry = {
        unitsKilled: 0,
        unitsLost: 0,
        buildingsRazed: 0,
        buildingsLost: 0,
        unitsConverted: 0,
        largestArmy: 0,
        villagerHigh: 0,
        castlesBuilt: 0,
        wondersBuilt: 0,
        collected: { food: 0, wood: 0, gold: 0, stone: 0 },
        tradeProfit: 0,
        tributeSent: 0,
        tributeReceived: 0,
      };
      this.stats.set(seat, entry);
    }
    return entry;
  }

  private seedKnownEntities(state: ReadonlyGameState, seats: readonly PlayerId[]): void {
    const livingVillagers = new Map<PlayerId, number>();
    const livingMilitary = new Map<PlayerId, number>();
    const visit = (list: readonly DeepReadonly<Entity>[]) => {
      for (let i = 0, n = list.length; i < n; i++) {
        const entity = list[i];
        if (entity.dead) continue;
        if (entity.owner !== 0) {
          const owner = entity.owner;
          const unit = isUnit(entity.kind);
          const building = isBuilding(entity.kind);
          const completed = building ? entity.buildProgress === undefined : true;
          const seatStat = this.ensureSeat(owner);
          if (unit) {
            if (entity.kind === 'villager') livingVillagers.set(owner, (livingVillagers.get(owner) ?? 0) + 1);
            else livingMilitary.set(owner, (livingMilitary.get(owner) ?? 0) + 1);
          } else if (completed) {
            if (entity.kind === 'castle') seatStat.castlesBuilt++;
            else if (entity.kind === 'wonder') seatStat.wondersBuilt++;
          }
          this.known.set(entity.id, {
            owner,
            kind: entity.kind,
            isUnit: unit,
            isBuilding: building,
            completed,
            converted: Boolean(entity.scoreConverted),
            scoreValue: assetScore(state, entity),
            tradeCarrying: (entity.kind === 'trade-cart' || entity.kind === 'trade-cog')
              ? Math.max(0, Math.floor(entity.carrying?.amount ?? 0))
              : 0,
          });
        }
        if (entity.garrison?.length) visit(entity.garrison);
      }
    };
    visit(getSpatialEntities(state).nonResRefs);
    for (const seat of seats) {
      const seatStat = this.ensureSeat(seat);
      seatStat.villagerHigh = livingVillagers.get(seat) ?? 0;
      seatStat.largestArmy = livingMilitary.get(seat) ?? 0;
    }
  }

  private captureTimelineSample(state: ReadonlyGameState, seats: readonly PlayerId[], seconds: number): void {
    const scores = calculateAllScores(state);
    const pop: SeatMap<number> = {};
    const score: SeatMap<number> = {};
    for (const seat of seats) {
      pop[seat] = Math.max(0, Math.round(seatValue(state.players, seat).population));
      score[seat] = seatValue(scores, seat).total;
    }
    const last = this.samples[this.samples.length - 1];
    if (last && last.tick === state.tick) {
      last.pop = pop;
      last.score = score;
    } else {
      this.samples.push({ tick: state.tick, seconds, pop, score });
    }
    this.lastSampleTick = state.tick;
    if (this.samples.length > TIMELINE_MAX_SAMPLES + 20) {
      this.compactTimeline();
    }
  }

  private compactTimeline(): void {
    const total = this.samples.length;
    if (total <= TIMELINE_MAX_SAMPLES) return;
    const next: PostGameTimelineSample[] = [this.samples[0]];
    const innerTarget = TIMELINE_MAX_SAMPLES - 2;
    const step = (total - 2) / innerTarget;
    for (let i = 0; i < innerTarget; i++) {
      const idx = Math.min(total - 2, Math.max(1, Math.round(1 + i * step)));
      if (next[next.length - 1] !== this.samples[idx]) next.push(this.samples[idx]);
    }
    next.push(this.samples[total - 1]);
    this.samples = next;
  }
}

export function buildPostGameSummary(
  state: ReadonlyGameState,
  setup?: Pick<MatchSetup, 'map' | 'seed' | 'mode'>,
  options: BuildPostGameOptions = {},
): PostGameSummary {
  const tracker = options.tracker;
  if (tracker) tracker.observe(state, true);

  const durationSeconds = Math.floor(state.tick * TICK_SECONDS);
  const durationLabel = formatMatchDuration(durationSeconds);
  const map = setup?.map ?? 'arabia';
  const seed = setup?.seed ?? state.matchSeed;
  const mode = state.mode ?? setup?.mode ?? 'random-map';
  const populationLimit = state.populationLimit ?? state.rules.populationLimit ?? 200;

  const armySeats = new Map(state.armies?.seats.map(s => [s.id, s]) ?? []);
  const seats = occupiedSeats(state);
  const allScores = calculateAllScores(state);
  const entityCounts = collectSeatEntityCounts(state, seats);
  const hasLiveTracking = Boolean(tracker?.hasFullHistory);

  const timeline = options.timeline ?? tracker?.timelineSamples ?? [];
  const hasLiveTimeline = timeline.length >= 2 && timeline[timeline.length - 1].seconds > timeline[0].seconds;

  const rows: PostGameSeatRow[] = seats.map(seat => {
    const p = seatValue(state.players, seat);
    const score = seatValue(allScores, seat);
    const armySeat = armySeats.get(seat);
    const counts = entityCounts.get(seat) ?? { villagers: 0, military: 0, castles: 0, wonders: 0, relics: 0, convertedHeld: 0 };
    const tracked = tracker?.seatStats(seat);
    const presence = options.present?.(seat);

    const winner = state.teamVictory
      ? armySeat?.team === state.teamVictory.team
      : state.winner === seat;
    const defeated = armySeat
      ? Boolean(armySeat.defeated)
      : state.winner !== undefined && state.winner !== seat;

    const banked = {
      food: Math.floor(p.food),
      wood: Math.floor(p.wood),
      gold: Math.floor(p.gold),
      stone: Math.floor(p.stone),
    };

    const collected = hasLiveTracking && tracked
      ? {
          food: Math.floor(tracked.collected.food),
          wood: Math.floor(tracked.collected.wood),
          gold: Math.floor(tracked.collected.gold),
          stone: Math.floor(tracked.collected.stone),
        }
      : undefined;

    const largestArmy = tracked ? Math.max(tracked.largestArmy, counts.military) : counts.military;
    const villagerHigh = tracked ? Math.max(tracked.villagerHigh, counts.villagers) : counts.villagers;
    const castlesBuilt = tracked ? Math.max(tracked.castlesBuilt, counts.castles) : counts.castles;
    const wondersBuilt = tracked ? Math.max(tracked.wondersBuilt, counts.wonders) : counts.wonders;
    const unitsConverted = hasLiveTracking && tracked
      ? Math.max(tracked.unitsConverted, counts.convertedHeld)
      : counts.convertedHeld > 0 ? counts.convertedHeld : undefined;

    return {
      seat,
      ...(armySeat ? { team: armySeat.team } : {}),
      name: presence?.name?.trim() || `Player ${seat}`,
      civilization: civilizationLabel(state, p.civilization),
      ...(presence?.civIconUrl ? { civIconUrl: presence.civIconUrl } : {}),
      color: presence?.color || DEFAULT_SEAT_COLORS[seat] || '#8b7355',
      defeated,
      winner,
      totalScore: score.total,
      militaryScore: Math.floor(score.military),
      economyScore: Math.floor(score.economy),
      technologyScore: Math.floor(score.technology),
      societyScore: Math.floor(score.society),
      finalAge: AGE_NAMES[p.age] ?? `Age ${p.age}`,
      ageIndex: p.age,
      livingVillagers: counts.villagers,
      livingMilitary: counts.military,
      banked,
      ...(collected ? { collected } : {}),
      ...(hasLiveTracking && tracked ? {
        unitsKilled: tracked.unitsKilled,
        unitsLost: tracked.unitsLost,
        buildingsRazed: tracked.buildingsRazed,
        buildingsLost: tracked.buildingsLost,
        tradeProfit: tracked.tradeProfit,
        tributeSent: tracked.tributeSent,
        tributeReceived: tracked.tributeReceived,
      } : {}),
      ...(unitsConverted !== undefined ? { unitsConverted } : {}),
      largestArmy,
      largestArmyTracked: hasLiveTracking,
      villagerHigh,
      villagerHighTracked: hasLiveTracking,
      ...(tracked?.feudalAgeSeconds !== undefined ? { feudalAgeSeconds: tracked.feudalAgeSeconds } : {}),
      ...(tracked?.castleAgeSeconds !== undefined ? { castleAgeSeconds: tracked.castleAgeSeconds } : {}),
      ...(tracked?.imperialAgeSeconds !== undefined ? { imperialAgeSeconds: tracked.imperialAgeSeconds } : {}),
      technologiesResearched: countNonAutoTechnologies(p.researched),
      exploredPercent: seatExploredPercent(state, seat),
      castlesBuilt,
      wondersBuilt,
      relicsCaptured: counts.relics,
    };
  });

  rows.sort((a, b) =>
    (a.team ?? 0) - (b.team ?? 0)
    || b.totalScore - a.totalScore
    || a.seat - b.seat,
  );

  const seatSummary = rows
    .map(r => `P${r.seat}${r.team !== undefined ? `[T${r.team}]` : ''} ${r.civilization} ${r.totalScore}${r.winner ? '*' : ''}`)
    .join(' | ');
  const reportText = `Open Empires Lab | map=${map} seed=${seed} mode=${mode} tick=${state.tick} time=${durationLabel} | ${seatSummary}`;

  return {
    durationSeconds,
    durationLabel,
    tick: state.tick,
    map,
    mapLabel: formatMapLabel(map),
    seed,
    mode,
    modeLabel: MODE_LABELS[mode] ?? mode,
    populationLimit,
    ...(options.outcome ? { outcome: options.outcome } : {}),
    hasLiveTracking,
    hasLiveTimeline,
    timeline,
    reportText,
    rows,
  };
}

/**
 * Copy text to the clipboard. `navigator.clipboard` only exists in secure
 * contexts, so a household host served over plain LAN HTTP falls back to a
 * transient off-screen textarea and `document.execCommand('copy')`.
 */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch { /* fall through to the legacy path */ }
  }
  if (typeof document === 'undefined' || typeof document.execCommand !== 'function') return false;
  const field = document.createElement('textarea');
  field.value = text;
  field.setAttribute('readonly', '');
  field.style.position = 'fixed';
  field.style.left = '-9999px';
  field.style.top = '0';
  const previous = document.activeElement as HTMLElement | null;
  document.body.appendChild(field);
  try {
    field.select();
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    field.remove();
    previous?.focus?.();
  }
}

const SVG_NS = 'http://www.w3.org/2000/svg';

function svgEl(tag: string, attrs: Record<string, string | number> = {}): HTMLElement {
  const el = (typeof document.createElementNS === 'function'
    ? document.createElementNS(SVG_NS, tag)
    : document.createElement(tag)) as unknown as HTMLElement;
  for (const [key, val] of Object.entries(attrs)) {
    if (typeof el.setAttribute === 'function') el.setAttribute(key, String(val));
  }
  return el;
}

function createStarIcon(): HTMLElement {
  const svg = svgEl('svg', { viewBox: '0 0 16 16', class: 'postgame-star-icon', 'aria-hidden': 'true' });
  svg.appendChild(svgEl('path', {
    d: 'M8 1.2l2.06 4.18 4.62.67-3.34 3.25.79 4.6L8 11.73 3.87 13.9l.79-4.6L1.32 6.05l4.62-.67L8 1.2z',
    fill: '#ffd447',
    stroke: '#7a4f00',
    'stroke-width': '0.9',
  }));
  return svg;
}

function createCrownIcon(): HTMLElement {
  const svg = svgEl('svg', { viewBox: '0 0 18 14', class: 'postgame-crown-icon', 'aria-hidden': 'true' });
  svg.appendChild(svgEl('path', {
    d: 'M1.5 11.5L3 4.2l3.8 3.2L9 2l2.2 5.4L15 4.2l1.5 7.3H1.5z',
    fill: '#ffd24c',
    stroke: '#6c4700',
    'stroke-width': '1',
    'stroke-linejoin': 'round',
  }));
  svg.appendChild(svgEl('rect', { x: '2', y: '11.4', width: '14', height: '1.8', rx: '0.6', fill: '#e6a817' }));
  return svg;
}

function createSkullIcon(): HTMLElement {
  const svg = svgEl('svg', { viewBox: '0 0 16 16', class: 'postgame-skull-icon', 'aria-hidden': 'true' });
  svg.appendChild(svgEl('path', {
    d: 'M8 1.8c-3.1 0-5.4 2.1-5.4 4.9 0 1.8 1 3.3 2.4 4.1v1.9c0 .6.4 1.1 1 1.1h4c.6 0 1-.5 1-1.1v-1.9c1.4-.8 2.4-2.3 2.4-4.1 0-2.8-2.3-4.9-5.4-4.9z',
    fill: '#b5afa2',
    stroke: '#36322b',
    'stroke-width': '0.9',
  }));
  svg.appendChild(svgEl('circle', { cx: '6.1', cy: '6.9', r: '1.15', fill: '#1e1b17' }));
  svg.appendChild(svgEl('circle', { cx: '9.9', cy: '6.9', r: '1.15', fill: '#1e1b17' }));
  svg.appendChild(svgEl('path', { d: 'M6.6 11.4v1.7M8 11.4v1.7M9.4 11.4v1.7', stroke: '#1e1b17', 'stroke-width': '0.9' }));
  return svg;
}

interface StatColumnSpec {
  id: string;
  label: string;
  /** How to determine column leader highlight (`max` for scores/counts, `min` for fastest age-up times, `none` for no star). */
  highlight: 'max' | 'min' | 'none';
  numericValue: (row: PostGameSeatRow, summary: PostGameSummary) => number | undefined;
  displayValue: (row: PostGameSeatRow, summary: PostGameSummary) => string;
  tooltip?: (row: PostGameSeatRow, summary: PostGameSummary) => string | undefined;
  emphasis?: boolean;
}

function formatAgeCell(seconds: number | undefined, reached: boolean): string {
  if (seconds !== undefined) return formatMatchDuration(seconds);
  return reached ? '✓' : '—';
}

function ageCellTooltip(ageName: string, seconds: number | undefined, reached: boolean): string {
  if (seconds !== undefined) return `Reached ${ageName} at ${formatMatchDuration(seconds)}`;
  if (reached) return `Reached ${ageName} (exact timestamp recorded during live play)`;
  return `Did not reach ${ageName}`;
}

function columnsForTab(tab: Exclude<PostGameTabId, 'timeline'>, summary: PostGameSummary): StatColumnSpec[] {
  if (tab === 'overall') {
    return [
      { id: 'military', label: 'Military', highlight: 'max', numericValue: r => r.militaryScore, displayValue: r => formatNumber(r.militaryScore) },
      { id: 'economy', label: 'Economy', highlight: 'max', numericValue: r => r.economyScore, displayValue: r => formatNumber(r.economyScore) },
      { id: 'technology', label: 'Technology', highlight: 'max', numericValue: r => r.technologyScore, displayValue: r => formatNumber(r.technologyScore) },
      { id: 'society', label: 'Society', highlight: 'max', numericValue: r => r.societyScore, displayValue: r => formatNumber(r.societyScore) },
      { id: 'total', label: 'Total Score', highlight: 'max', emphasis: true, numericValue: r => r.totalScore, displayValue: r => formatNumber(r.totalScore) },
    ];
  }
  if (tab === 'military') {
    return [
      { id: 'military-score', label: 'Military Score', highlight: 'max', emphasis: true, numericValue: r => r.militaryScore, displayValue: r => formatNumber(r.militaryScore) },
      {
        id: 'units-killed', label: 'Units Killed', highlight: 'max',
        numericValue: r => r.unitsKilled,
        displayValue: r => r.unitsKilled !== undefined ? formatNumber(r.unitsKilled) : '—',
        tooltip: r => r.unitsKilled === undefined ? 'Tracked continuously during live matches' : undefined,
      },
      {
        id: 'units-lost', label: 'Units Lost', highlight: 'none',
        numericValue: r => r.unitsLost,
        displayValue: r => r.unitsLost !== undefined ? formatNumber(r.unitsLost) : '—',
        tooltip: r => r.unitsLost === undefined ? 'Tracked continuously during live matches' : undefined,
      },
      {
        id: 'buildings-razed', label: 'Buildings Razed', highlight: 'max',
        numericValue: r => r.buildingsRazed,
        displayValue: r => r.buildingsRazed !== undefined ? formatNumber(r.buildingsRazed) : '—',
        tooltip: r => r.buildingsRazed === undefined ? 'Tracked continuously during live matches' : undefined,
      },
      {
        id: 'buildings-lost', label: 'Buildings Lost', highlight: 'none',
        numericValue: r => r.buildingsLost,
        displayValue: r => r.buildingsLost !== undefined ? formatNumber(r.buildingsLost) : '—',
        tooltip: r => r.buildingsLost === undefined ? 'Tracked continuously during live matches' : undefined,
      },
      {
        id: 'units-converted', label: 'Units Converted', highlight: 'max',
        numericValue: r => r.unitsConverted,
        displayValue: r => r.unitsConverted !== undefined ? formatNumber(r.unitsConverted) : '—',
        tooltip: r => r.unitsConverted === undefined ? 'Tracked continuously during live matches' : undefined,
      },
      {
        id: 'largest-army', label: 'Largest Army', highlight: 'max',
        numericValue: r => r.largestArmy,
        displayValue: r => formatNumber(r.largestArmy),
        tooltip: r => r.largestArmyTracked
          ? `Peak army: ${r.largestArmy} · Living military at end: ${r.livingMilitary}`
          : `Living military at match end: ${r.livingMilitary} (peak tracked during live play)`,
      },
    ];
  }
  if (tab === 'economy') {
    const showCollected = summary.hasLiveTracking
      && summary.rows.some(r => r.collected && (r.collected.food + r.collected.wood + r.collected.gold + r.collected.stone) > 0);
    const resVal = (r: PostGameSeatRow, key: ResourceKind) => showCollected && r.collected ? r.collected[key] : r.banked[key];
    const resTip = (r: PostGameSeatRow, key: ResourceKind, label: string) => showCollected && r.collected
      ? `${label} Collected: ${formatNumber(r.collected[key])} · Banked: ${formatNumber(r.banked[key])}`
      : `Banked ${label}: ${formatNumber(r.banked[key])}`;
    return [
      { id: 'economy-score', label: 'Economy Score', highlight: 'max', emphasis: true, numericValue: r => r.economyScore, displayValue: r => formatNumber(r.economyScore) },
      { id: 'food', label: showCollected ? 'Food Collected' : 'Food', highlight: 'max', numericValue: r => resVal(r, 'food'), displayValue: r => formatNumber(resVal(r, 'food')), tooltip: r => resTip(r, 'food', 'Food') },
      { id: 'wood', label: showCollected ? 'Wood Collected' : 'Wood', highlight: 'max', numericValue: r => resVal(r, 'wood'), displayValue: r => formatNumber(resVal(r, 'wood')), tooltip: r => resTip(r, 'wood', 'Wood') },
      { id: 'gold', label: showCollected ? 'Gold Collected' : 'Gold', highlight: 'max', numericValue: r => resVal(r, 'gold'), displayValue: r => formatNumber(resVal(r, 'gold')), tooltip: r => resTip(r, 'gold', 'Gold') },
      { id: 'stone', label: showCollected ? 'Stone Collected' : 'Stone', highlight: 'max', numericValue: r => resVal(r, 'stone'), displayValue: r => formatNumber(resVal(r, 'stone')), tooltip: r => resTip(r, 'stone', 'Stone') },
      {
        id: 'villagers', label: summary.hasLiveTracking ? 'Villager High' : 'Villagers', highlight: 'max',
        numericValue: r => r.villagerHigh,
        displayValue: r => formatNumber(r.villagerHigh),
        tooltip: r => r.villagerHighTracked
          ? `Villager High: ${r.villagerHigh} · Living at end: ${r.livingVillagers}`
          : `Living villagers at match end: ${r.livingVillagers}`,
      },
      {
        id: 'trade-profit', label: 'Trade Profit', highlight: 'max',
        numericValue: r => r.tradeProfit,
        displayValue: r => r.tradeProfit !== undefined ? formatNumber(r.tradeProfit) : '—',
        tooltip: r => r.tradeProfit === undefined ? 'Tracked continuously during live matches' : undefined,
      },
      {
        id: 'tribute', label: 'Tribute Sent / Rcvd', highlight: 'none',
        numericValue: r => r.tributeSent,
        displayValue: r => (r.tributeSent !== undefined || r.tributeReceived !== undefined)
          ? `${formatNumber(r.tributeSent ?? 0)} / ${formatNumber(r.tributeReceived ?? 0)}`
          : '—',
        tooltip: r => r.tributeSent === undefined ? 'Tracked continuously during live matches' : undefined,
      },
    ];
  }
  if (tab === 'technology') {
    return [
      { id: 'tech-score', label: 'Technology Score', highlight: 'max', emphasis: true, numericValue: r => r.technologyScore, displayValue: r => formatNumber(r.technologyScore) },
      {
        id: 'feudal-age', label: 'Feudal Age', highlight: 'min',
        numericValue: r => r.feudalAgeSeconds,
        displayValue: r => formatAgeCell(r.feudalAgeSeconds, r.ageIndex >= 1),
        tooltip: r => ageCellTooltip('Feudal Age', r.feudalAgeSeconds, r.ageIndex >= 1),
      },
      {
        id: 'castle-age', label: 'Castle Age', highlight: 'min',
        numericValue: r => r.castleAgeSeconds,
        displayValue: r => formatAgeCell(r.castleAgeSeconds, r.ageIndex >= 2),
        tooltip: r => ageCellTooltip('Castle Age', r.castleAgeSeconds, r.ageIndex >= 2),
      },
      {
        id: 'imperial-age', label: 'Imperial Age', highlight: 'min',
        numericValue: r => r.imperialAgeSeconds,
        displayValue: r => formatAgeCell(r.imperialAgeSeconds, r.ageIndex >= 3),
        tooltip: r => ageCellTooltip('Imperial Age', r.imperialAgeSeconds, r.ageIndex >= 3),
      },
      { id: 'techs', label: 'Technologies', highlight: 'max', numericValue: r => r.technologiesResearched, displayValue: r => formatNumber(r.technologiesResearched) },
      { id: 'explored', label: '% Map Explored', highlight: 'max', numericValue: r => r.exploredPercent, displayValue: r => `${r.exploredPercent}%` },
    ];
  }
  // Society tab
  return [
    { id: 'society-score', label: 'Society Score', highlight: 'max', emphasis: true, numericValue: r => r.societyScore, displayValue: r => formatNumber(r.societyScore) },
    { id: 'castles', label: 'Castles Built', highlight: 'max', numericValue: r => r.castlesBuilt, displayValue: r => formatNumber(r.castlesBuilt) },
    { id: 'wonders', label: 'Wonders Built', highlight: 'max', numericValue: r => r.wondersBuilt, displayValue: r => formatNumber(r.wondersBuilt) },
    { id: 'relics', label: 'Relics Captured', highlight: 'max', numericValue: r => r.relicsCaptured, displayValue: r => formatNumber(r.relicsCaptured) },
    { id: 'total-score', label: 'Total Score', highlight: 'max', emphasis: true, numericValue: r => r.totalScore, displayValue: r => formatNumber(r.totalScore) },
  ];
}

function buildPlayerIdentityCell(
  row: PostGameSeatRow,
  hasTeams: boolean,
  isMvp: boolean,
): HTMLElement {
  const td = document.createElement('td');
  td.className = 'postgame-player-td';

  const wrap = document.createElement('div');
  wrap.className = 'postgame-player-cell';

  const swatch = document.createElement('span');
  swatch.className = 'postgame-color-swatch';
  if (swatch.style) swatch.style.backgroundColor = row.color;
  swatch.textContent = String(row.seat);
  wrap.appendChild(swatch);

  const emblem = document.createElement('span');
  emblem.className = 'postgame-civ-icon';
  if (row.civIconUrl && emblem.style) {
    emblem.style.backgroundImage = `url('${row.civIconUrl}')`;
  } else {
    emblem.className = 'postgame-civ-icon postgame-civ-fallback';
    emblem.textContent = row.civilization.slice(0, 2).toUpperCase();
  }
  emblem.title = row.civilization;
  wrap.appendChild(emblem);

  const textGroup = document.createElement('div');
  textGroup.className = 'postgame-player-text';

  const nameLine = document.createElement('div');
  nameLine.className = 'postgame-player-name-row';

  const nameSpan = document.createElement('span');
  nameSpan.className = 'postgame-player-name';
  nameSpan.textContent = row.name;
  nameLine.appendChild(nameSpan);

  const civSpan = document.createElement('span');
  civSpan.className = 'postgame-player-civ';
  civSpan.textContent = ` (${row.civilization})`;
  nameLine.appendChild(civSpan);

  if (hasTeams && row.team !== undefined) {
    const teamPill = document.createElement('span');
    teamPill.className = `postgame-team-pill${row.winner ? ' winner' : ''}`;
    teamPill.textContent = `T${row.team}`;
    teamPill.title = `Team ${row.team}`;
    nameLine.appendChild(teamPill);
  }

  if (row.winner) {
    const crown = document.createElement('span');
    crown.className = 'postgame-outcome-badge postgame-winner-badge';
    crown.title = 'Victorious';
    crown.appendChild(createCrownIcon());
    nameLine.appendChild(crown);
  } else if (row.defeated) {
    const skull = document.createElement('span');
    skull.className = 'postgame-outcome-badge postgame-defeated-badge';
    skull.title = 'Defeated';
    skull.appendChild(createSkullIcon());
    nameLine.appendChild(skull);
  }

  if (isMvp) {
    const mvp = document.createElement('span');
    mvp.className = 'postgame-mvp-pill';
    mvp.textContent = 'MVP';
    mvp.title = 'Highest Total Score';
    nameLine.appendChild(mvp);
  }

  textGroup.appendChild(nameLine);
  wrap.appendChild(textGroup);
  td.appendChild(wrap);
  return td;
}

function renderStatTable(
  stage: HTMLElement,
  tab: Exclude<PostGameTabId, 'timeline'>,
  summary: PostGameSummary,
): void {
  const columns = columnsForTab(tab, summary);
  const hasTeams = summary.rows.some(r => r.team !== undefined);

  // Determine column leaders for gold highlight + star icon (matching ScreenAchievements.xaml).
  const leaders = new Map<string, number>();
  for (const col of columns) {
    if (col.highlight === 'none') continue;
    let best: number | undefined;
    for (const row of summary.rows) {
      const val = col.numericValue(row, summary);
      if (val === undefined || !Number.isFinite(val)) continue;
      if (col.highlight === 'max') {
        if (val > 0 && (best === undefined || val > best)) best = val;
      } else if (col.highlight === 'min') {
        if (val >= 0 && (best === undefined || val < best)) best = val;
      }
    }
    if (best !== undefined) leaders.set(col.id, best);
  }

  const maxScore = summary.rows.reduce((m, r) => Math.max(m, r.totalScore), 0);

  const table = document.createElement('table');
  table.className = `postgame-table postgame-table-${tab}`;
  table.dataset.postgameTabTable = tab;

  const thead = document.createElement('thead');
  const headRow = document.createElement('tr');
  const playerTh = document.createElement('th');
  playerTh.className = 'postgame-col-player';
  playerTh.textContent = 'Player';
  headRow.appendChild(playerTh);

  for (const col of columns) {
    const th = document.createElement('th');
    th.className = col.emphasis ? 'postgame-col-num postgame-col-emphasis' : 'postgame-col-num';
    th.dataset.col = col.id;
    th.textContent = col.label;
    headRow.appendChild(th);
  }
  thead.appendChild(headRow);
  table.appendChild(thead);

  const tbody = document.createElement('tbody');
  let prevTeam: number | undefined;

  for (const row of summary.rows) {
    const tr = document.createElement('tr');
    tr.className = 'postgame-row';
    tr.dataset.seat = String(row.seat);
    if (row.winner) tr.dataset.winner = 'true';
    if (row.defeated) tr.dataset.defeated = 'true';
    if (hasTeams && prevTeam !== undefined && row.team !== prevTeam) {
      tr.className = 'postgame-row postgame-team-break';
    }
    prevTeam = row.team;

    const isMvp = maxScore > 0 && row.totalScore === maxScore && summary.rows.length > 1;
    tr.appendChild(buildPlayerIdentityCell(row, hasTeams, isMvp));

    for (const col of columns) {
      const td = document.createElement('td');
      const val = col.numericValue(row, summary);
      const leaderTarget = leaders.get(col.id);
      const isLeader = leaderTarget !== undefined && val !== undefined && val === leaderTarget;
      const display = col.displayValue(row, summary);
      const isMissing = display === '—';

      td.className = [
        'postgame-cell-num',
        col.emphasis ? 'postgame-cell-emphasis' : '',
        isLeader ? 'postgame-leader' : '',
        isMissing ? 'postgame-muted' : '',
      ].filter(Boolean).join(' ');
      td.dataset.col = col.id;
      if (isLeader) td.dataset.leader = 'true';

      const tip = col.tooltip?.(row, summary);
      if (tip) td.title = tip;

      if (isLeader) {
        const inner = document.createElement('span');
        inner.className = 'postgame-leader-inner';
        inner.appendChild(createStarIcon());
        const numSpan = document.createElement('span');
        numSpan.textContent = display;
        inner.appendChild(numSpan);
        td.appendChild(inner);
      } else {
        td.textContent = display;
      }
      tr.appendChild(td);
    }
    tbody.appendChild(tr);
  }

  // On Overall tab in team matches, show compact Team Totals summary rows at bottom.
  if (tab === 'overall' && hasTeams) {
    const teamMap = new Map<number, { military: number; economy: number; technology: number; society: number; total: number; winner: boolean; count: number }>();
    for (const row of summary.rows) {
      const t = row.team ?? 0;
      const agg = teamMap.get(t) ?? { military: 0, economy: 0, technology: 0, society: 0, total: 0, winner: false, count: 0 };
      agg.military += row.militaryScore;
      agg.economy += row.economyScore;
      agg.technology += row.technologyScore;
      agg.society += row.societyScore;
      agg.total += row.totalScore;
      agg.winner = agg.winner || row.winner;
      agg.count++;
      teamMap.set(t, agg);
    }
    const teams = [...teamMap.entries()].sort((a, b) => a[0] - b[0]);
    for (let idx = 0; idx < teams.length; idx++) {
      const [teamId, agg] = teams[idx];
      const tr = document.createElement('tr');
      tr.className = idx === 0 ? 'postgame-team-total postgame-team-total-first' : 'postgame-team-total';
      tr.dataset.teamTotal = String(teamId);
      const labelTd = document.createElement('td');
      labelTd.className = 'postgame-team-total-label';
      labelTd.textContent = `Team ${teamId} Total (${agg.count} ${agg.count === 1 ? 'player' : 'players'})${agg.winner ? ' · Winners' : ''}`;
      tr.appendChild(labelTd);

      for (const [val, isTotal] of [
        [agg.military, false],
        [agg.economy, false],
        [agg.technology, false],
        [agg.society, false],
        [agg.total, true],
      ] as const) {
        const td = document.createElement('td');
        td.className = isTotal ? 'postgame-cell-num postgame-cell-emphasis' : 'postgame-cell-num';
        td.textContent = formatNumber(val);
        tr.appendChild(td);
      }
      tbody.appendChild(tr);
    }
  }

  table.appendChild(tbody);
  stage.appendChild(table);
}

const AGE_ROMAN: Record<number, string> = { 0: 'I', 1: 'II', 2: 'III', 3: 'IV' };

function renderTimelineTab(
  stage: HTMLElement,
  summary: PostGameSummary,
  metric: 'pop' | 'score',
  onMetricChange: (next: 'pop' | 'score') => void,
): void {
  const wrap = document.createElement('div');
  wrap.className = 'postgame-timeline-wrap';

  // Top controls & legend bar inside Timeline tab.
  const toolbar = document.createElement('div');
  toolbar.className = 'postgame-timeline-bar';

  const modeGroup = document.createElement('div');
  modeGroup.className = 'postgame-timeline-modes';
  for (const [key, label] of [['pop', 'Population Share'], ['score', 'Score Share']] as const) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = metric === key ? 'postgame-timeline-mode active' : 'postgame-timeline-mode';
    btn.dataset.timelineMetric = key;
    btn.textContent = label;
    btn.addEventListener('click', () => onMetricChange(key));
    modeGroup.appendChild(btn);
  }
  toolbar.appendChild(modeGroup);

  const note = document.createElement('span');
  note.className = 'postgame-timeline-note';
  note.textContent = summary.hasLiveTimeline
    ? `Age Markers: II Feudal · III Castle · IV Imperial · ${summary.timeline.length} samples`
    : 'Snapshot Share · Live time-series curve records continuously during active matches';
  toolbar.appendChild(note);
  wrap.appendChild(toolbar);

  const chartWidth = 1040;
  const chartHeight = 250;
  const svg = svgEl('svg', {
    viewBox: `0 0 ${chartWidth} ${chartHeight}`,
    class: 'postgame-timeline-svg',
    role: 'img',
    'aria-label': metric === 'pop' ? 'Player population percentage timeline' : 'Player score percentage timeline',
  });

  // Sort rows visually bottom-to-top or top-to-bottom matching table order.
  const orderedRows = summary.rows;
  const getMetricValue = (row: PostGameSeatRow, sample?: PostGameTimelineSample): number => {
    if (sample) {
      return Math.max(0, metric === 'pop' ? (sample.pop[row.seat] ?? 0) : (sample.score[row.seat] ?? 0));
    }
    return Math.max(0, metric === 'pop' ? (row.livingVillagers + row.livingMilitary) : row.totalScore);
  };

  if (summary.hasLiveTimeline && summary.timeline.length >= 2) {
    // Full AoE2:DE stacked band SVG timeline over game time!
    const padL = 52;
    const padR = 24;
    const padT = 16;
    const padB = 34;
    const plotW = chartWidth - padL - padR;
    const plotH = chartHeight - padT - padB;
    const samples = summary.timeline;
    const tMin = samples[0].seconds;
    const tMax = Math.max(tMin + 1, samples[samples.length - 1].seconds, summary.durationSeconds);

    const xOf = (sec: number) => padL + ((Math.max(tMin, Math.min(tMax, sec)) - tMin) / (tMax - tMin)) * plotW;
    const yOfFrac = (frac: number) => padT + (1 - Math.max(0, Math.min(1, frac))) * plotH;

    // Background plot area.
    svg.appendChild(svgEl('rect', {
      x: padL, y: padT, width: plotW, height: plotH,
      fill: '#100e0b', stroke: '#8c6b2d', 'stroke-width': 1.2,
    }));

    // Precompute stacked cumulative fractions [yBottomFrac, yTopFrac] per sample per player.
    const bandBounds: Array<Array<{ lo: number; hi: number }>> = orderedRows.map(() => []);
    for (let sIdx = 0; sIdx < samples.length; sIdx++) {
      const sample = samples[sIdx];
      let total = 0;
      const vals = orderedRows.map(r => {
        const v = getMetricValue(r, sample);
        total += v;
        return v;
      });
      let acc = 0;
      for (let rIdx = 0; rIdx < orderedRows.length; rIdx++) {
        const share = total > 0 ? vals[rIdx] / total : 1 / Math.max(1, orderedRows.length);
        bandBounds[rIdx].push({ lo: acc, hi: acc + share });
        acc += share;
      }
    }

    // Draw stacked area polygons from bottom (first seat) to top.
    for (let rIdx = 0; rIdx < orderedRows.length; rIdx++) {
      const row = orderedRows[rIdx];
      const pts: string[] = [];
      for (let sIdx = 0; sIdx < samples.length; sIdx++) {
        const x = xOf(samples[sIdx].seconds).toFixed(1);
        const y = yOfFrac(bandBounds[rIdx][sIdx].hi).toFixed(1);
        pts.push(`${x},${y}`);
      }
      for (let sIdx = samples.length - 1; sIdx >= 0; sIdx--) {
        const x = xOf(samples[sIdx].seconds).toFixed(1);
        const y = yOfFrac(bandBounds[rIdx][sIdx].lo).toFixed(1);
        pts.push(`${x},${y}`);
      }
      const poly = svgEl('polygon', {
        points: pts.join(' '),
        fill: row.color,
        'fill-opacity': '0.84',
        stroke: '#120f0b',
        'stroke-width': '1',
      });
      const title = svgEl('title');
      title.textContent = `${row.name} (${row.civilization})`;
      poly.appendChild(title);
      svg.appendChild(poly);
    }

    // Subtle Y-axis gridlines & percentage labels.
    for (const pct of [0, 25, 50, 75, 100]) {
      const y = yOfFrac(pct / 100);
      svg.appendChild(svgEl('line', {
        x1: padL, y1: y.toFixed(1), x2: padL + plotW, y2: y.toFixed(1),
        stroke: 'rgba(255, 224, 148, 0.22)',
        'stroke-dasharray': pct === 0 || pct === 100 ? '' : '4 4',
        'stroke-width': 1,
      }));
      const lbl = svgEl('text', {
        x: padL - 8, y: (y + 4).toFixed(1),
        fill: '#d9c496', 'font-size': 11, 'text-anchor': 'end', 'font-family': 'Georgia, serif',
      });
      lbl.textContent = `${pct}%`;
      svg.appendChild(lbl);
    }

    // X-axis time ticks (5 evenly spaced ticks from start to match end).
    const tickCount = 5;
    for (let i = 0; i <= tickCount; i++) {
      const sec = Math.round(tMin + ((tMax - tMin) * i) / tickCount);
      const x = xOf(sec);
      if (i > 0 && i < tickCount) {
        svg.appendChild(svgEl('line', {
          x1: x.toFixed(1), y1: padT, x2: x.toFixed(1), y2: padT + plotH,
          stroke: 'rgba(255, 224, 148, 0.16)', 'stroke-dasharray': '3 4', 'stroke-width': 1,
        }));
      }
      const lbl = svgEl('text', {
        x: x.toFixed(1), y: chartHeight - 10,
        fill: '#e6d3a7', 'font-size': 11, 'text-anchor': i === 0 ? 'start' : i === tickCount ? 'end' : 'middle',
        'font-family': 'Georgia, serif',
      });
      lbl.textContent = formatMatchDuration(sec);
      svg.appendChild(lbl);
    }

    // Age-up milestone markers (II / III / IV) on each player's band!
    const findSampleIndex = (sec: number): number => {
      let best = 0;
      let bestDist = Infinity;
      for (let i = 0; i < samples.length; i++) {
        const d = Math.abs(samples[i].seconds - sec);
        if (d < bestDist) { bestDist = d; best = i; }
      }
      return best;
    };

    for (let rIdx = 0; rIdx < orderedRows.length; rIdx++) {
      const row = orderedRows[rIdx];
      const markers: Array<{ roman: string; label: string; seconds: number }> = [];
      if (row.feudalAgeSeconds !== undefined) markers.push({ roman: 'II', label: 'Feudal Age', seconds: row.feudalAgeSeconds });
      if (row.castleAgeSeconds !== undefined) markers.push({ roman: 'III', label: 'Castle Age', seconds: row.castleAgeSeconds });
      if (row.imperialAgeSeconds !== undefined) markers.push({ roman: 'IV', label: 'Imperial Age', seconds: row.imperialAgeSeconds });

      for (const marker of markers) {
        const sIdx = findSampleIndex(marker.seconds);
        const band = bandBounds[rIdx][sIdx];
        const midFrac = (band.lo + band.hi) / 2;
        const cx = Math.max(padL + 12, Math.min(padL + plotW - 12, xOf(marker.seconds)));
        const cy = Math.max(padT + 11, Math.min(padT + plotH - 11, yOfFrac(midFrac)));

        const group = svgEl('g', { class: 'postgame-age-marker', 'data-age-marker': marker.roman });
        group.appendChild(svgEl('circle', {
          cx: cx.toFixed(1), cy: cy.toFixed(1), r: 10,
          fill: '#1b150e', stroke: '#ffd24c', 'stroke-width': 1.6,
        }));
        const txt = svgEl('text', {
          x: cx.toFixed(1), y: (cy + 3.8).toFixed(1),
          fill: '#ffe89c', 'font-size': 9.5, 'font-weight': 'bold', 'text-anchor': 'middle',
          'font-family': 'Georgia, serif',
        });
        txt.textContent = marker.roman;
        group.appendChild(txt);
        const title = svgEl('title');
        title.textContent = `${row.name} — ${marker.label} (${formatMatchDuration(marker.seconds)})`;
        group.appendChild(title);
        svg.appendChild(group);
      }
    }
  } else {
    // Graceful Cold Snapshot Share Visualization:
    // Left: 100% stacked proportional share column (classic AoE2 vertical slice);
    // Right: crisp per-player proportional horizontal bars with Age shield & split readout.
    const stackX = 48;
    const stackY = 18;
    const stackW = 110;
    const stackH = 212;
    const total = orderedRows.reduce((acc, r) => acc + getMetricValue(r), 0);
    const maxVal = orderedRows.reduce((m, r) => Math.max(m, getMetricValue(r)), 1);

    // Y-axis ticks on left of vertical share band.
    for (const pct of [0, 50, 100]) {
      const y = stackY + ((100 - pct) / 100) * stackH;
      const lbl = svgEl('text', {
        x: stackX - 8, y: (y + 4).toFixed(1),
        fill: '#d9c496', 'font-size': 10.5, 'text-anchor': 'end', 'font-family': 'Georgia, serif',
      });
      lbl.textContent = `${pct}%`;
      svg.appendChild(lbl);
    }

    svg.appendChild(svgEl('rect', {
      x: stackX, y: stackY, width: stackW, height: stackH,
      fill: '#100e0b', stroke: '#9f7b35', 'stroke-width': 1.4,
    }));

    let curY = stackY;
    for (const row of orderedRows) {
      const val = getMetricValue(row);
      const frac = total > 0 ? val / total : 1 / Math.max(1, orderedRows.length);
      const h = frac * stackH;
      svg.appendChild(svgEl('rect', {
        x: stackX + 1, y: curY.toFixed(1), width: stackW - 2, height: Math.max(0, h - 1).toFixed(1),
        fill: row.color, 'fill-opacity': '0.88', stroke: '#130f0a', 'stroke-width': 1,
      }));
      if (h >= 18) {
        const pctTxt = svgEl('text', {
          x: (stackX + stackW / 2).toFixed(1), y: (curY + h / 2 + 4).toFixed(1),
          fill: '#ffffff', 'font-size': 11, 'font-weight': 'bold', 'text-anchor': 'middle',
          'font-family': 'Georgia, serif',
        });
        pctTxt.textContent = `${Math.round(frac * 100)}%`;
        svg.appendChild(pctTxt);
      }
      curY += h;
    }

    const stackCap = svgEl('text', {
      x: (stackX + stackW / 2).toFixed(1), y: chartHeight - 4,
      fill: '#d8c290', 'font-size': 10.5, 'text-anchor': 'middle', 'font-family': 'Georgia, serif',
    });
    stackCap.textContent = `Final (${summary.durationLabel})`;
    svg.appendChild(stackCap);

    // Right: per-player proportional horizontal bars.
    const barAreaX = 200;
    const labelW = 195;
    const barStartX = barAreaX + labelW;
    const barMaxW = chartWidth - barStartX - 155;
    const rowCount = Math.max(1, orderedRows.length);
    const rowPitch = Math.min(40, Math.floor(stackH / rowCount));
    const barH = Math.min(24, Math.max(14, rowPitch - 10));
    const offsetY = stackY + Math.max(0, (stackH - rowPitch * rowCount) / 2);

    for (let i = 0; i < orderedRows.length; i++) {
      const row = orderedRows[i];
      const val = getMetricValue(row);
      const fracTotal = total > 0 ? Math.round((val / total) * 100) : 0;
      const barW = Math.max(4, (val / maxVal) * barMaxW);
      const y = offsetY + i * rowPitch + (rowPitch - barH) / 2;

      // Player label + Age shield.
      const badgeX = barAreaX;
      svg.appendChild(svgEl('rect', {
        x: badgeX, y: (y + 2).toFixed(1), width: 20, height: (barH - 4).toFixed(1), rx: 3,
        fill: '#231b11', stroke: '#d6a642', 'stroke-width': 1.1,
      }));
      const ageTxt = svgEl('text', {
        x: (badgeX + 10).toFixed(1), y: (y + barH / 2 + 3.5).toFixed(1),
        fill: '#ffe48f', 'font-size': 10, 'font-weight': 'bold', 'text-anchor': 'middle',
        'font-family': 'Georgia, serif',
      });
      ageTxt.textContent = AGE_ROMAN[row.ageIndex] ?? 'I';
      svg.appendChild(ageTxt);

      const nameTxt = svgEl('text', {
        x: (badgeX + 28).toFixed(1), y: (y + barH / 2 + 4).toFixed(1),
        fill: row.defeated ? '#9f947c' : '#f4e7c8', 'font-size': 12.5, 'font-weight': row.winner ? 'bold' : 'normal',
        'font-family': 'Georgia, serif',
      });
      nameTxt.textContent = `${row.name} · ${row.civilization}`;
      svg.appendChild(nameTxt);

      // Bar track + colored bar fill.
      svg.appendChild(svgEl('rect', {
        x: barStartX, y: y.toFixed(1), width: barMaxW, height: barH, rx: 2,
        fill: 'rgba(255, 255, 255, 0.05)', stroke: 'rgba(200, 154, 62, 0.25)', 'stroke-width': 1,
      }));
      svg.appendChild(svgEl('rect', {
        x: barStartX, y: y.toFixed(1), width: barW.toFixed(1), height: barH, rx: 2,
        fill: row.color, 'fill-opacity': '0.88', stroke: '#15110b', 'stroke-width': 1,
      }));

      // Right-hand stat value readout.
      const readout = svgEl('text', {
        x: (barStartX + barMaxW + 12).toFixed(1), y: (y + barH / 2 + 4).toFixed(1),
        fill: '#f5e8c8', 'font-size': 12, 'font-weight': 'bold', 'font-family': 'Georgia, serif',
      });
      readout.textContent = metric === 'pop'
        ? `${val} pop (${fracTotal}%) · ${row.livingVillagers}v / ${row.livingMilitary}m`
        : `${formatNumber(val)} pts (${fracTotal}%)`;
      svg.appendChild(readout);
    }
  }

  wrap.appendChild(svg);

  // Compact bottom legend strip showing each player's color, name, and final share.
  const legend = document.createElement('div');
  legend.className = 'postgame-timeline-legend';
  const finalSample = summary.hasLiveTimeline ? summary.timeline[summary.timeline.length - 1] : undefined;
  const finalTotal = orderedRows.reduce((acc, r) => acc + getMetricValue(r, finalSample), 0);
  for (const row of orderedRows) {
    const item = document.createElement('span');
    item.className = 'postgame-legend-item';
    const dot = document.createElement('span');
    dot.className = 'postgame-legend-swatch';
    if (dot.style) dot.style.backgroundColor = row.color;
    const val = getMetricValue(row, finalSample);
    const pct = finalTotal > 0 ? Math.round((val / finalTotal) * 100) : 0;
    const label = document.createElement('span');
    label.textContent = `${row.name} (${row.civilization}): ${metric === 'pop' ? `${val} pop` : formatNumber(val)} · ${pct}%`;
    item.append(dot, label);
    legend.appendChild(item);
  }
  wrap.appendChild(legend);
  stage.appendChild(wrap);
}

export interface RenderPostGameOptions {
  onCopy?: (text: string) => Promise<boolean> | boolean;
  onSound?: () => void;
  initialTab?: PostGameTabId;
}

export function renderPostGameSummary(
  container: HTMLElement,
  summary: PostGameSummary,
  options: RenderPostGameOptions = {},
): void {
  container.textContent = '';
  container.hidden = false;

  // 1. Metadata strip + Copy Match Info button (#copy-match-info / [data-postgame-copy]).
  const meta = document.createElement('div');
  meta.className = 'postgame-meta';

  const info = document.createElement('span');
  info.className = 'postgame-seed-badge';
  const hasTeams = summary.rows.some(r => r.team !== undefined);
  let teamFormat = '';
  if (hasTeams) {
    const byTeam = new Map<number, number>();
    for (const r of summary.rows) {
      const t = r.team ?? 0;
      byTeam.set(t, (byTeam.get(t) ?? 0) + 1);
    }
    teamFormat = ` · ${[...byTeam.entries()].sort((a, b) => a[0] - b[0]).map(([, c]) => c).join('v')}`;
  }
  info.textContent = `Map: ${summary.map} (${summary.mapLabel})${teamFormat} · Seed: ${summary.seed} · Time: ${summary.durationLabel} · Tick: ${summary.tick}`;

  const copyBtn = document.createElement('button');
  copyBtn.type = 'button';
  copyBtn.id = 'copy-match-info';
  copyBtn.className = 'postgame-copy';
  copyBtn.dataset.postgameCopy = '';
  copyBtn.textContent = 'Copy Match Info';
  copyBtn.addEventListener('click', async () => {
    options.onSound?.();
    let ok = false;
    try {
      if (options.onCopy) {
        ok = Boolean(await options.onCopy(summary.reportText));
      } else {
        ok = await copyTextToClipboard(summary.reportText);
      }
    } catch {
      ok = false;
    }
    copyBtn.textContent = ok ? 'Copied!' : 'Copy Failed';
  });
  meta.append(info, copyBtn);
  container.appendChild(meta);

  // 2. 6 Official AoE2:DE Statistics Tabs (Overall, Military, Economy, Technology, Society, Timeline).
  const tabBar = document.createElement('div');
  tabBar.className = 'postgame-tabs';
  tabBar.setAttribute?.('role', 'tablist');
  tabBar.setAttribute?.('aria-label', 'Post-game statistics categories');

  const stage = document.createElement('div');
  stage.className = 'postgame-stage';
  stage.setAttribute?.('role', 'tabpanel');

  let activeTab: PostGameTabId = options.initialTab ?? 'overall';
  let timelineMetric: 'pop' | 'score' = 'pop';
  const tabButtons = new Map<PostGameTabId, HTMLButtonElement>();

  const renderActive = () => {
    for (const [id, btn] of tabButtons) {
      const selected = id === activeTab;
      btn.className = selected ? 'postgame-tab active' : 'postgame-tab';
      btn.setAttribute?.('aria-selected', String(selected));
      btn.setAttribute?.('tabindex', selected ? '0' : '-1');
      btn.dataset.active = selected ? 'true' : 'false';
    }
    stage.textContent = '';
    stage.dataset.activeTab = activeTab;
    if (activeTab === 'timeline') {
      renderTimelineTab(stage, summary, timelineMetric, next => {
        if (timelineMetric === next) return;
        options.onSound?.();
        timelineMetric = next;
        renderActive();
      });
    } else {
      renderStatTable(stage, activeTab, summary);
    }
  };

  for (let idx = 0; idx < POST_GAME_TABS.length; idx++) {
    const tab = POST_GAME_TABS[idx];
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'postgame-tab';
    btn.dataset.postgameTab = tab.id;
    btn.setAttribute?.('role', 'tab');
    const span = document.createElement('span');
    span.textContent = tab.label;
    btn.appendChild(span);

    btn.addEventListener('click', () => {
      if (activeTab === tab.id) return;
      options.onSound?.();
      activeTab = tab.id;
      renderActive();
    });
    btn.addEventListener('keydown', (event: Event) => {
      const key = (event as KeyboardEvent).key;
      let nextIdx = -1;
      if (key === 'ArrowRight') nextIdx = (idx + 1) % POST_GAME_TABS.length;
      else if (key === 'ArrowLeft') nextIdx = (idx - 1 + POST_GAME_TABS.length) % POST_GAME_TABS.length;
      else if (key === 'Home') nextIdx = 0;
      else if (key === 'End') nextIdx = POST_GAME_TABS.length - 1;
      if (nextIdx >= 0) {
        event.preventDefault?.();
        options.onSound?.();
        activeTab = POST_GAME_TABS[nextIdx].id;
        renderActive();
        tabButtons.get(activeTab)?.focus?.();
      }
    });

    tabButtons.set(tab.id, btn);
    tabBar.appendChild(btn);
  }

  container.append(tabBar, stage);
  renderActive();
}
