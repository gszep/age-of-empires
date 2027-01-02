import { TICK_SECONDS, isAnimal, isBuilding, isUnit, type GameRules } from './data';
type TechnologyRules = GameRules['technologies'][string];
import { getSpatialEntities, type RememberedEntity, type SpatialEntityIndex } from './visibility';
import type { BuildingKind, Entity, GameState, PlayerId, TeamVictory, UnitKind } from './types';
import { buildingRulesForEntity, playerAttributeFor, unitRulesForEntity, withRulesCache } from './rules';
import { wonderCountdowns } from './wonder';
import { researchCostFor, technologyFor, technologyRequirementsMet } from './technologies';
import { TREASON_GOLD, treasonMarkers } from './regicide';
import { rulesForPlayer } from './civilizations';
import type { ObservedEntity, PlayerObservation, RememberedEntityObservation, TerrainRun } from '../protocol/types';
import { PROTOCOL_VERSION } from '../protocol/types';
import { garrisonCount, hasGarrisonFlag } from './garrison';
import { alliedSeats, hasSeat, occupiedSeats, sameSide, seatRecords, seatValue } from './army-teams';
import { assetScore, resourceValue } from './score';

const livestockKindsCache = new WeakMap<GameRules, Set<string>>();
function getLivestockKinds(rules: GameRules): Set<string> {
  let set = livestockKindsCache.get(rules);
  if (!set) {
    set = new Set<string>();
    for (const [kind, unit] of Object.entries(rules.units)) {
      if (isAnimal(kind as Entity['kind'], rules) && unit.herdRange !== undefined) set.add(kind);
    }
    livestockKindsCache.set(rules, set);
  }
  return set;
}

/** Kind identity is public; memory must never consult the hidden live actor. */
function isLivestock(state: GameState, entity: Pick<Entity, 'kind' | 'owner'>): boolean {
  if (entity.kind === 'resource' || isBuilding(entity.kind)) return false;
  return getLivestockKinds(rulesForPlayer(state, entity.owner)).has(entity.kind);
}

/** Cross-call per-(state, seat) rules cache validated against `source`, `age`,
 * `researched`, and every researched tech's effects signature so repeated
 * `observe()` calls across ticks avoid re-evaluating 40+ tech effects (#438). */
interface ObserveSeatRulesCache {
  source: GameRules;
  age: number;
  researchedRef: readonly string[];
  researchedLen: number;
  techKeys: string[];
  techRefs: ReturnType<typeof technologyFor>[];
  techEffectLens: number[];
  techEffectSum: number;
  baseResearchCostMod: number | undefined;
  researchCostMod: number | undefined;
  hasResearchCostMod: boolean;
  baseUnitLimit: number | undefined;
  unitLimit: number | undefined;
  hasUnitLimit: boolean;
  baseTradeVigRate: number | undefined;
  tradeVigRate: number | undefined;
  hasTradeVigRate: boolean;
  baseTributeInefficiency: number | undefined;
  tributeInefficiency: number | undefined;
  hasTributeInefficiency: boolean;
  workRates: Map<BuildingKind, number>;
  assetScores: Map<Entity['kind'], number>;
}
const observeSeatRulesMap = new WeakMap<GameState, Map<PlayerId, ObserveSeatRulesCache>>();

function getObserveSeatRules(state: GameState, owner: PlayerId): ObserveSeatRulesCache {
  let bySeat = observeSeatRulesMap.get(state);
  if (!bySeat) {
    bySeat = new Map();
    observeSeatRulesMap.set(state, bySeat);
  }
  const source = rulesForPlayer(state, owner);
  const player = seatValue(state.players, owner);
  const age = player.age;
  const researched = player.researched;
  const rLen = researched.length;
  const attrs = source.playerAttributes;
  const baseResearchCostMod = attrs && Object.hasOwn(attrs, 'researchCostMod') ? attrs.researchCostMod : undefined;
  const baseUnitLimit = attrs && Object.hasOwn(attrs, 'unitLimit') ? attrs.unitLimit : undefined;
  const baseTradeVigRate = attrs && Object.hasOwn(attrs, 'tradeVigRate') ? attrs.tradeVigRate : undefined;
  const baseTributeInefficiency = attrs && Object.hasOwn(attrs, 'tributeInefficency') ? attrs.tributeInefficency : undefined;

  let entry = bySeat.get(owner);
  if (
    entry
    && entry.source === source
    && entry.age === age
    && entry.researchedRef === researched
    && entry.researchedLen === rLen
    && entry.baseResearchCostMod === baseResearchCostMod
    && entry.baseUnitLimit === baseUnitLimit
    && entry.baseTradeVigRate === baseTradeVigRate
    && entry.baseTributeInefficiency === baseTributeInefficiency
  ) {
    let valid = true;
    if (rLen > 0) {
      let sum = 0;
      const { techKeys, techRefs, techEffectLens } = entry;
      for (let i = 0; i < rLen; i++) {
        const key = researched[i];
        if (techKeys[i] !== key) { valid = false; break; }
        const tech = technologyFor(source, key);
        if (techRefs[i] !== tech) { valid = false; break; }
        const effects = tech?.effects;
        const eLen = effects ? effects.length : -1;
        if (techEffectLens[i] !== eLen) { valid = false; break; }
        if (effects) {
          for (let j = 0; j < eLen; j++) {
            const a = effects[j].amount;
            if (Number.isFinite(a)) sum += a;
          }
        }
      }
      if (valid && sum !== entry.techEffectSum) valid = false;
    }
    if (valid) return entry;
  }

  const techKeys = new Array<string>(rLen);
  const techRefs = new Array<ReturnType<typeof technologyFor>>(rLen);
  const techEffectLens = new Array<number>(rLen);
  let techEffectSum = 0;
  for (let i = 0; i < rLen; i++) {
    const key = researched[i];
    const tech = technologyFor(source, key);
    techKeys[i] = key;
    techRefs[i] = tech;
    const effects = tech?.effects;
    const eLen = effects ? effects.length : -1;
    techEffectLens[i] = eLen;
    if (effects) {
      for (let j = 0; j < eLen; j++) {
        const a = effects[j].amount;
        if (Number.isFinite(a)) techEffectSum += a;
      }
    }
  }
  entry = {
    source,
    age,
    researchedRef: researched,
    researchedLen: rLen,
    techKeys,
    techRefs,
    techEffectLens,
    techEffectSum,
    baseResearchCostMod,
    researchCostMod: undefined,
    hasResearchCostMod: false,
    baseUnitLimit,
    unitLimit: undefined,
    hasUnitLimit: false,
    baseTradeVigRate,
    tradeVigRate: undefined,
    hasTradeVigRate: false,
    baseTributeInefficiency,
    tributeInefficiency: undefined,
    hasTributeInefficiency: false,
    workRates: new Map(),
    assetScores: new Map(),
  };
  bySeat.set(owner, entry);
  return entry;
}

const INITIAL_MARKET_PRICES = { wood: 100, food: 100, stone: 130 };

const zeroRowCache = new Map<number, string>();
const unknownTerrainRowCache = new Map<number, TerrainRun[]>();
const latin1Decoder = new TextDecoder('latin1');
let rowByteBuf = new Uint8Array(256);

function getZeroRow(width: number): string {
  let zeroRow = zeroRowCache.get(width);
  if (zeroRow === undefined) {
    zeroRow = '0'.repeat(width);
    zeroRowCache.set(width, zeroRow);
  }
  return zeroRow;
}

function getUnknownTerrainRow(width: number): TerrainRun[] {
  let row = unknownTerrainRowCache.get(width);
  if (row === undefined) {
    row = width > 0 ? [[width, -1, -1]] : [];
    unknownTerrainRowCache.set(width, row);
  }
  return row;
}

interface ExploredTerrainCache {
  width: number;
  height: number;
  terrainRef: readonly number[];
  terrainLen: number;
  elevationRef: readonly number[] | undefined;
  elevationLen: number;
  t0: number | undefined;
  tMid: number | undefined;
  tLast: number | undefined;
  e0: number | undefined;
  eMid: number | undefined;
  eLast: number | undefined;
  snap: Uint8Array;
  exploredRows: string[];
  terrainRows: TerrainRun[][];
  rowSum: Int32Array;
  totalSum: number;
  hasNonBit: boolean;
}

const exploredTerrainCache = new WeakMap<readonly number[], ExploredTerrainCache>();
const lastExploredByState = new WeakMap<GameState, ExploredTerrainCache>();

function rebuildExploredRow(
  exploredGrid: readonly number[],
  terrainGrid: readonly number[],
  elevationGrid: readonly number[] | undefined,
  width: number,
  y: number,
  snap: Uint8Array,
  sliceView: Uint8Array,
  zeroRow: string,
  unknownRow: TerrainRun[],
): { str: string; runs: TerrainRun[]; sum: number; nonBit: boolean } {
  const offset = y * width;
  let anyNonZero = 0;
  let nonBit = false;
  let sum = 0;
  for (let x = 0; x < width; x++) {
    const v = exploredGrid[offset + x];
    if (v !== 0 && v !== 1) {
      nonBit = true;
      break;
    }
    anyNonZero |= v;
    sum += v;
    snap[offset + x] = v;
    sliceView[x] = 48 + v;
  }
  if (nonBit) {
    sum = 0;
    for (let x = 0; x < width; x++) sum += exploredGrid[offset + x];
    const str = exploredGrid.slice(offset, offset + width).join('');
    const runs: TerrainRun[] = [];
    if (width > 0) {
      const k0 = exploredGrid[offset] && terrainGrid[offset] !== undefined;
      let runLen = 1;
      let runTerrain = k0 ? terrainGrid[offset] : -1;
      let runHeight = k0 ? (elevationGrid ? (elevationGrid[offset] ?? 0) : 0) : -1;
      for (let x = 1; x < width; x++) {
        const idx = offset + x;
        const known = exploredGrid[idx] && terrainGrid[idx] !== undefined;
        const t = known ? terrainGrid[idx] : -1;
        const h = known ? (elevationGrid ? (elevationGrid[idx] ?? 0) : 0) : -1;
        if (t === runTerrain && h === runHeight) runLen++;
        else { runs.push([runLen, runTerrain, runHeight]); runLen = 1; runTerrain = t; runHeight = h; }
      }
      runs.push([runLen, runTerrain, runHeight]);
    }
    return { str, runs, sum, nonBit: true };
  }
  if (anyNonZero === 0) {
    return { str: zeroRow, runs: unknownRow, sum: 0, nonBit: false };
  }
  const str = latin1Decoder.decode(sliceView);
  const runs: TerrainRun[] = [];
  const hasFullTerrain = terrainGrid.length >= offset + width;
  const hasFullElev = elevationGrid !== undefined && elevationGrid.length >= offset + width;
  const k0 = snap[offset] !== 0 && (hasFullTerrain || terrainGrid[offset] !== undefined);
  let runLen = 1;
  let runTerrain = k0 ? terrainGrid[offset] : -1;
  let runHeight = k0 ? (hasFullElev ? elevationGrid![offset] : (elevationGrid ? (elevationGrid[offset] ?? 0) : 0)) : -1;
  if (hasFullTerrain && hasFullElev) {
    const elev = elevationGrid!;
    for (let x = 1; x < width; x++) {
      const idx = offset + x;
      const known = snap[idx] !== 0;
      const t = known ? terrainGrid[idx] : -1;
      const h = known ? elev[idx] : -1;
      if (t === runTerrain && h === runHeight) {
        runLen++;
      } else {
        runs.push([runLen, runTerrain, runHeight]);
        runLen = 1;
        runTerrain = t;
        runHeight = h;
      }
    }
  } else if (elevationGrid) {
    for (let x = 1; x < width; x++) {
      const idx = offset + x;
      const known = snap[idx] !== 0 && terrainGrid[idx] !== undefined;
      const t = known ? terrainGrid[idx] : -1;
      const h = known ? (elevationGrid[idx] ?? 0) : -1;
      if (t === runTerrain && h === runHeight) {
        runLen++;
      } else {
        runs.push([runLen, runTerrain, runHeight]);
        runLen = 1;
        runTerrain = t;
        runHeight = h;
      }
    }
  } else {
    for (let x = 1; x < width; x++) {
      const idx = offset + x;
      const known = snap[idx] !== 0 && (hasFullTerrain || terrainGrid[idx] !== undefined);
      const t = known ? terrainGrid[idx] : -1;
      const h = known ? 0 : -1;
      if (t === runTerrain && h === runHeight) {
        runLen++;
      } else {
        runs.push([runLen, runTerrain, runHeight]);
        runLen = 1;
        runTerrain = t;
        runHeight = h;
      }
    }
  }
  runs.push([runLen, runTerrain, runHeight]);
  return { str, runs, sum, nonBit: false };
}

/** Row-diff cached `explored` strings + `terrain` RLE runs + explored tile sum.
 * Validates every row against a `Uint8Array` snapshot using 4-way unrolled XOR,
 * so unchanged rows (99%+ on late-game giant maps) skip string/RLE allocations
 * while any direct in-place mutation to `explored` is immediately caught (#438). */
function syncExploredAndTerrain(
  state: GameState, exploredGrid: readonly number[],
): { explored: string[]; terrain: TerrainRun[][]; totalSum: number } {
  const width = state.width;
  const height = state.height;
  const area = width * height;
  if (width === 0) {
    const explored = new Array<string>(height).fill('');
    const terrain = new Array<TerrainRun[]>(height);
    for (let y = 0; y < height; y++) terrain[y] = [];
    return { explored, terrain, totalSum: 0 };
  }
  const zeroRow = getZeroRow(width);
  const unknownRow = getUnknownTerrainRow(width);
  if (rowByteBuf.length < width) rowByteBuf = new Uint8Array(width);
  const sliceView = rowByteBuf.length === width ? rowByteBuf : rowByteBuf.subarray(0, width);
  const terrainGrid = state.terrain;
  const elevationGrid = state.elevation;
  const tLen = terrainGrid.length;
  const eLen = elevationGrid ? elevationGrid.length : 0;
  const tMidIdx = tLen >> 1;
  const eMidIdx = eLen >> 1;
  const t0 = tLen > 0 ? terrainGrid[0] : undefined;
  const tMid = tLen > 0 ? terrainGrid[tMidIdx] : undefined;
  const tLast = tLen > 0 ? terrainGrid[tLen - 1] : undefined;
  const e0 = elevationGrid && eLen > 0 ? elevationGrid[0] : undefined;
  const eMid = elevationGrid && eLen > 0 ? elevationGrid[eMidIdx] : undefined;
  const eLast = elevationGrid && eLen > 0 ? elevationGrid[eLen - 1] : undefined;

  const expLen = exploredGrid.length;
  let cached = exploredTerrainCache.get(exploredGrid);
  if (
    cached
    && !cached.hasNonBit
    && cached.width === width
    && cached.height === height
    && cached.terrainRef === terrainGrid
    && cached.terrainLen === tLen
    && cached.elevationRef === elevationGrid
    && cached.elevationLen === eLen
    && cached.t0 === t0
    && cached.tMid === tMid
    && cached.tLast === tLast
    && cached.e0 === e0
    && cached.eMid === eMid
    && cached.eLast === eLast
    && expLen >= area
  ) {
    const snap = cached.snap;
    const exploredRows = cached.exploredRows;
    const terrainRows = cached.terrainRows;
    const rowSum = cached.rowSum;
    let totalSum = cached.totalSum;
    // Fast flat 8-way XOR pre-check: skips per-row overhead when unchanged (99% of ticks),
    // while verifying every single tile of the player's own explored grid on every call.
    let firstDiff = -1;
    const area8 = area - 7;
    let fi = 0;
    for (; fi < area8; fi += 8) {
      if (
        ((exploredGrid[fi] ^ snap[fi])
          | (exploredGrid[fi + 1] ^ snap[fi + 1])
          | (exploredGrid[fi + 2] ^ snap[fi + 2])
          | (exploredGrid[fi + 3] ^ snap[fi + 3])
          | (exploredGrid[fi + 4] ^ snap[fi + 4])
          | (exploredGrid[fi + 5] ^ snap[fi + 5])
          | (exploredGrid[fi + 6] ^ snap[fi + 6])
          | (exploredGrid[fi + 7] ^ snap[fi + 7])) !== 0
      ) {
        firstDiff = fi;
        break;
      }
    }
    if (firstDiff < 0) {
      for (; fi < area; fi++) {
        if (exploredGrid[fi] !== snap[fi]) { firstDiff = fi; break; }
      }
    }
    if (firstDiff < 0) {
      lastExploredByState.set(state, cached);
      return { explored: exploredRows.slice(), terrain: terrainRows.slice(), totalSum };
    }
    const w8 = width - 7;
    for (let y = (firstDiff / width) | 0; y < height; y++) {
      const off = y * width;
      let diff = 0;
      let x = 0;
      for (; x < w8; x += 8) {
        const i = off + x;
        diff = (exploredGrid[i] ^ snap[i])
          | (exploredGrid[i + 1] ^ snap[i + 1])
          | (exploredGrid[i + 2] ^ snap[i + 2])
          | (exploredGrid[i + 3] ^ snap[i + 3])
          | (exploredGrid[i + 4] ^ snap[i + 4])
          | (exploredGrid[i + 5] ^ snap[i + 5])
          | (exploredGrid[i + 6] ^ snap[i + 6])
          | (exploredGrid[i + 7] ^ snap[i + 7]);
        if (diff !== 0) break;
      }
      if (diff === 0) {
        for (; x < width; x++) {
          if (exploredGrid[off + x] !== snap[off + x]) { diff = 1; break; }
        }
      }
      if (diff !== 0) {
        const row = rebuildExploredRow(
          exploredGrid, terrainGrid, elevationGrid, width, y, snap, sliceView, zeroRow, unknownRow,
        );
        exploredRows[y] = row.str;
        terrainRows[y] = row.runs;
        totalSum += row.sum - rowSum[y];
        rowSum[y] = row.sum;
        if (row.nonBit) cached.hasNonBit = true;
      }
    }
    cached.totalSum = totalSum;
    lastExploredByState.set(state, cached);
    return { explored: exploredRows.slice(), terrain: terrainRows.slice(), totalSum };
  }

  // Cold-build peer reuse: teammates share identical explored grids, so checking
  // against the last cached peer on the same state avoids rebuilding 392 rows 3x.
  const peer = lastExploredByState.get(state);
  if (
    peer
    && !peer.hasNonBit
    && peer.width === width
    && peer.height === height
    && peer.terrainRef === terrainGrid
    && peer.terrainLen === tLen
    && peer.elevationRef === elevationGrid
    && peer.elevationLen === eLen
    && peer.t0 === t0
    && peer.tMid === tMid
    && peer.tLast === tLast
    && peer.e0 === e0
    && peer.eMid === eMid
    && peer.eLast === eLast
    && expLen >= area
  ) {
    const peerSnap = peer.snap;
    let firstDiff = -1;
    const area8 = area - 7;
    let fi = 0;
    for (; fi < area8; fi += 8) {
      if (
        ((exploredGrid[fi] ^ peerSnap[fi])
          | (exploredGrid[fi + 1] ^ peerSnap[fi + 1])
          | (exploredGrid[fi + 2] ^ peerSnap[fi + 2])
          | (exploredGrid[fi + 3] ^ peerSnap[fi + 3])
          | (exploredGrid[fi + 4] ^ peerSnap[fi + 4])
          | (exploredGrid[fi + 5] ^ peerSnap[fi + 5])
          | (exploredGrid[fi + 6] ^ peerSnap[fi + 6])
          | (exploredGrid[fi + 7] ^ peerSnap[fi + 7])) !== 0
      ) {
        firstDiff = fi;
        break;
      }
    }
    if (firstDiff < 0) {
      for (; fi < area; fi++) {
        if (exploredGrid[fi] !== peerSnap[fi]) { firstDiff = fi; break; }
      }
    }
    const snap = new Uint8Array(peerSnap);
    const exploredRows = peer.exploredRows.slice();
    const terrainRows = peer.terrainRows.slice();
    const rowSum = new Int32Array(peer.rowSum);
    let totalSum = peer.totalSum;
    let hasNonBit = false;
    if (firstDiff >= 0) {
      const w8 = width - 7;
      for (let y = (firstDiff / width) | 0; y < height; y++) {
        const off = y * width;
        let diff = 0;
        let x = 0;
        for (; x < w8; x += 8) {
          const i = off + x;
          diff = (exploredGrid[i] ^ snap[i])
            | (exploredGrid[i + 1] ^ snap[i + 1])
            | (exploredGrid[i + 2] ^ snap[i + 2])
            | (exploredGrid[i + 3] ^ snap[i + 3])
            | (exploredGrid[i + 4] ^ snap[i + 4])
            | (exploredGrid[i + 5] ^ snap[i + 5])
            | (exploredGrid[i + 6] ^ snap[i + 6])
            | (exploredGrid[i + 7] ^ snap[i + 7]);
          if (diff !== 0) break;
        }
        if (diff === 0) {
          for (; x < width; x++) {
            if (exploredGrid[off + x] !== snap[off + x]) { diff = 1; break; }
          }
        }
        if (diff !== 0) {
          const row = rebuildExploredRow(
            exploredGrid, terrainGrid, elevationGrid, width, y, snap, sliceView, zeroRow, unknownRow,
          );
          exploredRows[y] = row.str;
          terrainRows[y] = row.runs;
          totalSum += row.sum - rowSum[y];
          rowSum[y] = row.sum;
          if (row.nonBit) hasNonBit = true;
        }
      }
    }
    cached = {
      width, height, terrainRef: terrainGrid, terrainLen: tLen, elevationRef: elevationGrid, elevationLen: eLen,
      t0, tMid, tLast, e0, eMid, eLast,
      snap, exploredRows, terrainRows, rowSum, totalSum, hasNonBit,
    };
    exploredTerrainCache.set(exploredGrid, cached);
    lastExploredByState.set(state, cached);
    return { explored: exploredRows.slice(), terrain: terrainRows.slice(), totalSum };
  }

  const snap = new Uint8Array(area);
  const exploredRows = new Array<string>(height);
  const terrainRows = new Array<TerrainRun[]>(height);
  const rowSum = new Int32Array(height);
  let totalSum = 0;
  let hasNonBit = false;
  for (let y = 0; y < height; y++) {
    const row = rebuildExploredRow(
      exploredGrid, terrainGrid, elevationGrid, width, y, snap, sliceView, zeroRow, unknownRow,
    );
    exploredRows[y] = row.str;
    terrainRows[y] = row.runs;
    rowSum[y] = row.sum;
    totalSum += row.sum;
    if (row.nonBit) hasNonBit = true;
  }
  cached = {
    width, height, terrainRef: terrainGrid, terrainLen: tLen, elevationRef: elevationGrid, elevationLen: eLen,
    t0, tMid, tLast, e0, eMid, eLast,
    snap, exploredRows, terrainRows, rowSum, totalSum, hasNonBit,
  };
  exploredTerrainCache.set(exploredGrid, cached);
  lastExploredByState.set(state, cached);
  return { explored: exploredRows.slice(), terrain: terrainRows.slice(), totalSum };
}

function sumExploredFast(tiles: readonly number[]): number {
  const len = tiles.length;
  if (len < 0x1000000) {
    let s0 = 0, s1 = 0, s2 = 0, s3 = 0;
    let i = 0;
    const n8 = len - 7;
    for (; i < n8; i += 8) {
      s0 = (s0 + tiles[i] + tiles[i + 4]) | 0;
      s1 = (s1 + tiles[i + 1] + tiles[i + 5]) | 0;
      s2 = (s2 + tiles[i + 2] + tiles[i + 6]) | 0;
      s3 = (s3 + tiles[i + 3] + tiles[i + 7]) | 0;
    }
    let sum = (((s0 + s1) | 0) + ((s2 + s3) | 0)) | 0;
    for (; i < len; i++) sum = (sum + tiles[i]) | 0;
    return sum;
  }
  let sum = 0;
  for (let i = 0; i < len; i++) sum += tiles[i];
  return sum;
}

interface SeatExploredSumEntry {
  tick: number;
  exploredRef: readonly number[];
  len: number;
  e0: number | undefined;
  eMid: number | undefined;
  eLast: number | undefined;
  sum: number;
}
const sameTickExploredSumCache = new WeakMap<GameState, Map<PlayerId, SeatExploredSumEntry>>();

function recordSeatExploredSum(state: GameState, seat: PlayerId, explored: readonly number[], sum: number): void {
  if (state.tick <= 0) return;
  let bySeat = sameTickExploredSumCache.get(state);
  if (!bySeat) {
    bySeat = new Map();
    sameTickExploredSumCache.set(state, bySeat);
  }
  const len = explored.length;
  bySeat.set(seat, {
    tick: state.tick,
    exploredRef: explored,
    len,
    e0: len > 0 ? explored[0] : undefined,
    eMid: len > 0 ? explored[len >> 1] : undefined,
    eLast: len > 0 ? explored[len - 1] : undefined,
    sum,
  });
}

function getOtherSeatExploredSum(state: GameState, seat: PlayerId, explored: readonly number[]): number {
  const len = explored.length;
  const e0 = len > 0 ? explored[0] : undefined;
  const eMid = len > 0 ? explored[len >> 1] : undefined;
  const eLast = len > 0 ? explored[len - 1] : undefined;
  if (state.tick > 0) {
    const entry = sameTickExploredSumCache.get(state)?.get(seat);
    if (entry && entry.tick === state.tick && entry.exploredRef === explored
      && entry.len === len && entry.e0 === e0 && entry.eMid === eMid && entry.eLast === eLast) {
      return entry.sum;
    }
  }
  const sum = sumExploredFast(explored);
  recordSeatExploredSum(state, seat, explored, sum);
  return sum;
}

const spatialResTileCache = new WeakMap<SpatialEntityIndex, Int32Array>();
function getSpatialResTiles(spatial: SpatialEntityIndex): Int32Array {
  let tiles = spatialResTileCache.get(spatial);
  if (tiles) return tiles;
  const resCount = spatial.resCount;
  const resX = spatial.resX;
  const resY = spatial.resY;
  const width = spatial.width;
  tiles = new Int32Array(resCount);
  for (let k = 0; k < resCount; k++) {
    tiles[k] = (resY[k] | 0) * width + (resX[k] | 0);
  }
  spatialResTileCache.set(spatial, tiles);
  return tiles;
}

interface CachedRememberedObs {
  rulesRef: object;
  id: number;
  kind: RememberedEntity['kind'];
  owner: RememberedEntity['owner'];
  x: number;
  y: number;
  hp: number;
  maxHp: number;
  lastSeenAt: number;
  resource: RememberedEntity['resource'];
  node: RememberedEntity['node'];
  amount: number | undefined;
  buildProgress: number | undefined;
  hasGarrison: boolean | undefined;
  obs: RememberedEntityObservation;
}
const rememberedObsCache = new WeakMap<RememberedEntity, CachedRememberedObs>();

const spiesTechCache = new WeakMap<Record<string, TechnologyRules>, [string, TechnologyRules][]>();
function spiesTechEntries(technologies: Record<string, TechnologyRules>): [string, TechnologyRules][] {
  let cached = spiesTechCache.get(technologies);
  if (!cached) {
    cached = [];
    for (const entry of Object.entries(technologies)) {
      if (entry[1].effects.some(e => e.resource === 'spies')) cached.push(entry);
    }
    spiesTechCache.set(technologies, cached);
  }
  return cached;
}

let obsHitIndices = new Int32Array(1024);
let obsNonResHits = new Int32Array(512);
let obsResHits = new Int32Array(1024);
const MAX_VIS_STAMP_ID = 262144;
let obsVisStamp = new Uint32Array(8192);
let obsVisCurrentStamp = 0;

function beginVisIdStamp(maxIdHint: number): number {
  if (maxIdHint >= obsVisStamp.length && maxIdHint < MAX_VIS_STAMP_ID) {
    let cap = obsVisStamp.length * 2;
    while (cap <= maxIdHint && cap < MAX_VIS_STAMP_ID) cap *= 2;
    obsVisStamp = new Uint32Array(Math.min(cap, MAX_VIS_STAMP_ID));
    obsVisCurrentStamp = 0;
  }
  const next = (obsVisCurrentStamp + 1) >>> 0;
  if (next === 0) {
    obsVisStamp.fill(0);
    obsVisCurrentStamp = 1;
  } else {
    obsVisCurrentStamp = next;
  }
  return obsVisCurrentStamp;
}

function observeResourceEntity(entity: Entity): ObservedEntity {
  const observed: ObservedEntity = {
    id: entity.id,
    kind: 'resource',
    owner: entity.owner,
    x: Math.round(entity.position.x * 100) / 100,
    y: Math.round(entity.position.y * 100) / 100,
    hp: entity.dead ? 0 : Math.max(0, Math.ceil(entity.hp)),
    maxHp: entity.maxHp,
  };
  if (entity.resourceKind) observed.resource = entity.resourceKind;
  if (entity.node) observed.node = entity.node;
  if (entity.amount !== undefined) observed.amount = Math.floor(entity.amount);
  return observed;
}

function observeEntity(
  state: GameState,
  entity: Entity,
  player: PlayerId,
  playerRulesCache: ObserveSeatRulesCache | undefined,
  livestockByOwner: (Set<string> | undefined)[],
): ObservedEntity {
  if (entity.kind === 'resource') return observeResourceEntity(entity);
  const observed: ObservedEntity = {
    id: entity.id,
    kind: entity.kind,
    owner: entity.owner,
    x: Math.round(entity.position.x * 100) / 100,
    y: Math.round(entity.position.y * 100) / 100,
    hp: entity.dead ? 0 : Math.max(0, Math.ceil(entity.hp)),
    maxHp: entity.maxHp,
  };
  let ls = livestockByOwner[entity.owner];
  if (!ls) {
    ls = getLivestockKinds(rulesForPlayer(state, entity.owner));
    livestockByOwner[entity.owner] = ls;
  }
  if (ls.has(entity.kind)) observed.livestock = true;
  if (entity.resourceKind) observed.resource = entity.resourceKind;
  if (entity.node) observed.node = entity.node;
  if (entity.amount !== undefined) observed.amount = Math.floor(entity.amount);
  if (entity.buildProgress !== undefined) observed.buildProgress = Math.round(entity.buildProgress * 1000) / 1000;
  if ((entity.garrison?.length || entity.relics?.length) && hasGarrisonFlag(entity)) observed.hasGarrison = true;
  if (entity.relics?.length && isUnit(entity.kind)) observed.carryingRelic = true;
  if (entity.owner === player) {
    // Orders, activities, carried loads, and production stay hidden from opponents.
    observed.activity = entity.activity;
    observed.order = entity.order.kind;
    if (entity.relics?.length) observed.relics = entity.relics.length;
    if (entity.faith !== undefined) observed.faith = Math.floor(entity.faith);
    if (isUnit(entity.kind)) {
      const baseUnit = entity.convertedRules ?? (playerRulesCache?.source ?? rulesForPlayer(state, entity.owner)).units[entity.kind as UnitKind];
      if (baseUnit.fireCharge || baseUnit.alternateAttack) {
        const unitRules = unitRulesForEntity(state, entity);
        const fc = unitRules.fireCharge;
        const charge = (fc && fc.type === 6 && fc.event === 0 && fc.target === 64 && fc.maximum >= 1 ? fc : undefined)
          ?? unitRules.alternateAttack;
        if (charge) observed.charge = { current: Math.round((entity.charge ?? charge.maximum) * 1000) / 1000, maximum: charge.maximum };
      }
    }
    if (entity.kind === 'town-center') observed.townBell = !!entity.townBell;
    if (entity.order.kind === 'build') observed.buildTargetId = entity.order.targetId;
    if (entity.order.kind === 'gather') observed.gatherTargetId = entity.order.targetId;
    if (entity.carrying) {
      // Task identity is simulation memory for a depleted target, not part of
      // the public resource-load schema.
      const c = entity.carrying;
      observed.carrying = c.node !== undefined
        ? { kind: c.kind, amount: c.amount, node: c.node }
        : { kind: c.kind, amount: c.amount };
    }
    if (entity.garrison?.length) observed.garrisoned = garrisonCount(entity);
    // Production clocks hold remaining work. Agents need game-time seconds,
    // including the owner's active production/research speed modifiers.
    let workRate = 1;
    if (entity.training || entity.researching) {
      if (!entity.convertedBuildingRules && playerRulesCache && isBuilding(entity.kind)) {
        const bKind = entity.kind as BuildingKind;
        let cachedRate = playerRulesCache.workRates.get(bKind);
        if (cachedRate === undefined) {
          cachedRate = buildingRulesForEntity(state, entity).workRate ?? 1;
          playerRulesCache.workRates.set(bKind, cachedRate);
        }
        workRate = cachedRate;
      } else {
        workRate = buildingRulesForEntity(state, entity).workRate ?? 1;
      }
    }
    if (entity.training) {
      observed.training = {
        kind: entity.training.kind,
        remainingSeconds: Math.round(entity.training.remainingTicks / workRate * TICK_SECONDS * 100) / 100,
      };
    }
    // What it is researching, on the same terms. A strategy that cannot see
    // this has no way to tell "the age is on its way" from "the age was
    // refused", and re-issues the command every decision.
    if (entity.researching) {
      observed.researching = {
        tech: entity.researching.tech,
        remainingSeconds: Math.round(entity.researching.remainingTicks / workRate * TICK_SECONDS * 100) / 100,
      };
    }
    // Observation consumers must not be able to mutate the authoritative queue.
    if (entity.researchQueue?.length) {
      observed.researchQueue = [...entity.researchQueue];
    }
  }
  return observed;
}

function cachedAssetScore(
  state: GameState, entity: Entity, seatCaches: Partial<Record<PlayerId, ObserveSeatRulesCache>>,
): number {
  if (entity.buildProgress !== undefined) return 0;
  if (entity.scorePaidCost !== undefined && (isBuilding(entity.kind) || isUnit(entity.kind))) {
    return entity.scorePaidCost / 5;
  }
  if (!entity.convertedRules && !entity.convertedBuildingRules) {
    const owner = entity.owner as PlayerId;
    const sc = seatCaches[owner] ?? (seatCaches[owner] = getObserveSeatRules(state, owner));
    let val = sc.assetScores.get(entity.kind);
    if (val === undefined) {
      val = assetScore(state, entity);
      sc.assetScores.set(entity.kind, val);
    }
    return val;
  }
  return assetScore(state, entity);
}

function visitGarrisonScore(
  state: GameState,
  list: readonly Entity[],
  economy: Partial<Record<PlayerId, number>>,
  society: Partial<Record<PlayerId, number>>,
  military: Partial<Record<PlayerId, number>>,
  seatCaches: Partial<Record<PlayerId, ObserveSeatRulesCache>>,
): void {
  for (let i = 0, n = list.length; i < n; i++) {
    const entity = list[i];
    if (entity.dead) continue;
    const owner = entity.owner;
    if (owner !== 0 && hasSeat(state.players, owner)) {
      const value = cachedAssetScore(state, entity, seatCaches);
      if (entity.scoreConverted) military[owner] = military[owner]! + value;
      else if (entity.kind === 'castle' || entity.kind === 'wonder') society[owner] = society[owner]! + value;
      else economy[owner] = economy[owner]! + value;
    }
    if (entity.garrison?.length) visitGarrisonScore(state, entity.garrison, economy, society, military, seatCaches);
  }
}

/** Army-only extension for simulation consumers. The legacy 1v1 protocol
 * and its JSON schema do not transport army matches. */
export interface SimulationObservation extends PlayerObservation {
  allies?: PlayerId[];
  enemies?: PlayerId[];
  defeated?: PlayerId[];
  teamVictory?: TeamVictory;
}

/** Canonical player-filtered observation; the only sanctioned agent input. */
export function observe(state: GameState, player: PlayerId): SimulationObservation {
  return withRulesCache(() => observeBody(state, player));
}

function observeBody(state: GameState, player: PlayerId): SimulationObservation {
  const self = seatValue(state.players, player);
  const visibility = seatValue(state.visibility, player);
  const occupied = self.id === player;
  const visibleGrid = visibility.visible;
  const width = state.width;
  const height = state.height;
  const visStamp = beginVisIdStamp(state.nextId);
  const stampLen = obsVisStamp.length;
  let visibleOverflowIds: Set<number> | undefined;
  const ownedCompletedBuildings = new Set<Entity['kind']>();
  let entities: ObservedEntity[] = [];
  const spatial = getSpatialEntities(state);
  const { nonResIndices, nonResRefs, tileHead, resNext, resIndices, resRefs } = spatial;

  const seats = occupiedSeats(state);
  // Call-local relation memo: no tick/roster invalidation or shared scratch.
  // Keep using sameSide for owners not in the occupied seat list as well.
  const friendlyByOwner: (boolean | undefined)[] = [];
  const presentSeats = new Set(seats);
  const economy: Partial<Record<PlayerId, number>> = {};
  const society: Partial<Record<PlayerId, number>> = {};
  const military: Partial<Record<PlayerId, number>> = {};
  for (let i = 0; i < seats.length; i++) {
    const seat = seats[i];
    const p = seatValue(state.players, seat);
    economy[seat] = resourceValue(p) / 10;
    society[seat] = 0;
    military[seat] = p.scoreKilledValue ?? 0;
  }
  const seatCaches: Partial<Record<PlayerId, ObserveSeatRulesCache>> = {};
  const playerRulesCache = occupied ? getObserveSeatRules(state, player) : undefined;
  if (playerRulesCache) seatCaches[player] = playerRulesCache;
  const livestockByOwner: (Set<string> | undefined)[] = [];
  if (playerRulesCache) livestockByOwner[player] = getLivestockKinds(playerRulesCache.source);

  const allEntities = state.entities;
  const area = Math.min(width * height, visibleGrid.length);
  const resCount = resRefs.length;
  const useResScan = occupied && resCount < area;

  if (occupied) {
    if (useResScan) {
      if (obsNonResHits.length < nonResRefs.length) {
        let cap = obsNonResHits.length * 2;
        while (cap < nonResRefs.length) cap *= 2;
        obsNonResHits = new Int32Array(cap);
      }
      if (obsResHits.length < resCount) {
        let cap = obsResHits.length * 2;
        while (cap < resCount) cap *= 2;
        obsResHits = new Int32Array(cap);
      }
    } else if (obsHitIndices.length < allEntities.length) {
      let cap = obsHitIndices.length * 2;
      while (cap < allEntities.length) cap *= 2;
      obsHitIndices = new Int32Array(cap);
    }
  }

  // Single merged pass over `nonResRefs` for ownedCompletedBuildings,
  // visible non-resources, and multi-seat scoring in exact ascending entity order.
  let nrCount = 0;
  const nrBuf = useResScan ? obsNonResHits : obsHitIndices;
  for (let m = 0, mLen = nonResRefs.length; m < mLen; m++) {
    const entity = nonResRefs[m];
    const owner = entity.owner;
    if (!entity.dead) {
      if (owner === player && entity.buildProgress === undefined) {
        ownedCompletedBuildings.add(entity.kind);
      }
      if (owner !== 0 && presentSeats.has(owner)) {
        let value = 0;
        if (entity.buildProgress === undefined) {
          const paid = entity.scorePaidCost;
          if (paid !== undefined && entity.kind !== 'resource') value = paid / 5;
          else value = cachedAssetScore(state, entity, seatCaches);
        }
        if (entity.scoreConverted) military[owner] = military[owner]! + value;
        else if (entity.kind === 'castle' || entity.kind === 'wonder') society[owner] = society[owner]! + value;
        else economy[owner] = economy[owner]! + value;
      }
      if (entity.garrison?.length) {
        visitGarrisonScore(state, entity.garrison, economy, society, military, seatCaches);
      }
    }
    if (occupied) {
      const friendly = owner !== 0 && (friendlyByOwner[owner] ??= sameSide(state, player, owner));
      if (!friendly) {
        const px = entity.position.x, py = entity.position.y;
        if (px < 0 || py < 0 || px >= width || py >= height) continue;
        if (visibleGrid[Math.floor(py) * width + Math.floor(px)] !== 1) continue;
      }
      if (entity.dead && !(isAnimal(entity.kind, rulesForPlayer(state, owner)) && (entity.amount ?? 0) > 0)) continue;
      nrBuf[nrCount++] = nonResIndices[m];
    }
  }

  if (occupied) {
    if (useResScan) {
      let rCount = 0;
      const resTiles = getSpatialResTiles(spatial);
      for (let k = 0; k < resCount; k++) {
        const tile = resTiles[k];
        if (tile < area && visibleGrid[tile] === 1 && !resRefs[k].dead) {
          obsResHits[rCount++] = resIndices[k];
        }
      }
      const totalHits = nrCount + rCount;
      entities = new Array<ObservedEntity>(totalHits);
      // Both obsNonResHits and obsResHits are already in ascending state.entities
      // index order; linear two-way merge avoids O(H log H) sorting.
      let i = 0, j = 0, outIdx = 0;
      while (i < nrCount && j < rCount) {
        if (obsNonResHits[i] < obsResHits[j]) {
          const entity = allEntities[obsNonResHits[i++]];
          const eid = entity.id;
          if (eid >= 0 && eid < stampLen && (eid | 0) === eid) obsVisStamp[eid] = visStamp;
          else (visibleOverflowIds ??= new Set()).add(eid);
          entities[outIdx++] = observeEntity(state, entity, player, playerRulesCache, livestockByOwner);
        } else {
          const entity = allEntities[obsResHits[j++]];
          const eid = entity.id;
          if (eid >= 0 && eid < stampLen && (eid | 0) === eid) obsVisStamp[eid] = visStamp;
          else (visibleOverflowIds ??= new Set()).add(eid);
          entities[outIdx++] = observeResourceEntity(entity);
        }
      }
      while (i < nrCount) {
        const entity = allEntities[obsNonResHits[i++]];
        const eid = entity.id;
        if (eid >= 0 && eid < stampLen && (eid | 0) === eid) obsVisStamp[eid] = visStamp;
        else (visibleOverflowIds ??= new Set()).add(eid);
        entities[outIdx++] = observeEntity(state, entity, player, playerRulesCache, livestockByOwner);
      }
      while (j < rCount) {
        const entity = allEntities[obsResHits[j++]];
        const eid = entity.id;
        if (eid >= 0 && eid < stampLen && (eid | 0) === eid) obsVisStamp[eid] = visStamp;
        else (visibleOverflowIds ??= new Set()).add(eid);
        entities[outIdx++] = observeResourceEntity(entity);
      }
    } else {
      let hitCount = nrCount;
      for (let t = 0; t < area; t++) {
        if (visibleGrid[t] !== 1) continue;
        for (let k = tileHead[t]; k !== -1; k = resNext[k]) {
          if (!resRefs[k].dead) obsHitIndices[hitCount++] = resIndices[k];
        }
      }
      const sorted = obsHitIndices.subarray(0, hitCount);
      sorted.sort();
      entities = new Array<ObservedEntity>(hitCount);
      for (let h = 0; h < hitCount; h++) {
        const entity = allEntities[sorted[h]];
        const eid = entity.id;
        if (eid >= 0 && eid < stampLen && (eid | 0) === eid) obsVisStamp[eid] = visStamp;
        else (visibleOverflowIds ??= new Set()).add(eid);
        entities[h] = entity.kind === 'resource'
          ? observeResourceEntity(entity)
          : observeEntity(state, entity, player, playerRulesCache, livestockByOwner);
      }
    }
  }
  const rawMemory = Object.values(visibility.memory);
  const memory: RememberedEntityObservation[] = [];
  let prevMemId = -Infinity;
  let memNeedsSort = false;
  const rulesRef = state.rules;
  for (let i = 0, mLen = rawMemory.length; i < mLen; i++) {
    const remembered = rawMemory[i];
    const rid = remembered.id;
    if ((rid >= 0 && rid < stampLen && (rid | 0) === rid)
      ? obsVisStamp[rid] === visStamp
      : (visibleOverflowIds?.has(rid) ?? false)) continue;
    if (rid < prevMemId) memNeedsSort = true;
    prevMemId = rid;
    const hit = rememberedObsCache.get(remembered);
    if (
      hit
      && hit.rulesRef === rulesRef
      && hit.id === rid
      && hit.kind === remembered.kind
      && hit.owner === remembered.owner
      && hit.x === remembered.x
      && hit.y === remembered.y
      && hit.hp === remembered.hp
      && hit.maxHp === remembered.maxHp
      && hit.lastSeenAt === remembered.lastSeenAt
      && hit.resource === remembered.resource
      && hit.node === remembered.node
      && hit.amount === remembered.amount
      && hit.buildProgress === remembered.buildProgress
      && hit.hasGarrison === remembered.hasGarrison
    ) {
      memory.push(hit.obs);
      continue;
    }
    const entry: RememberedEntityObservation = {
      id: rid,
      kind: remembered.kind,
      owner: remembered.owner,
      x: remembered.x,
      y: remembered.y,
      hp: remembered.hp,
      maxHp: remembered.maxHp,
      lastSeenAt: Math.round(remembered.lastSeenAt * TICK_SECONDS * 100) / 100,
    };
    if (remembered.resource !== undefined) entry.resource = remembered.resource;
    if (remembered.node !== undefined) entry.node = remembered.node;
    if (remembered.amount !== undefined) entry.amount = remembered.amount;
    if (remembered.buildProgress !== undefined) entry.buildProgress = remembered.buildProgress;
    if (remembered.hasGarrison !== undefined) entry.hasGarrison = remembered.hasGarrison;
    if (remembered.kind !== 'resource' && isLivestock(state, remembered)) entry.livestock = true;
    rememberedObsCache.set(remembered, {
      rulesRef,
      id: rid,
      kind: remembered.kind,
      owner: remembered.owner,
      x: remembered.x,
      y: remembered.y,
      hp: remembered.hp,
      maxHp: remembered.maxHp,
      lastSeenAt: remembered.lastSeenAt,
      resource: remembered.resource,
      node: remembered.node,
      amount: remembered.amount,
      buildProgress: remembered.buildProgress,
      hasGarrison: remembered.hasGarrison,
      obs: entry,
    });
    memory.push(entry);
  }
  if (memNeedsSort) memory.sort((a, b) => a.id - b.id);

  const { explored, terrain, totalSum: selfExploredSum } = syncExploredAndTerrain(state, visibility.explored);
  recordSeatExploredSum(state, player, visibility.explored, selfExploredSum);
  let unitLimitAttr: number | undefined;
  if (playerRulesCache) {
    if (!playerRulesCache.hasUnitLimit) {
      playerRulesCache.unitLimit = playerAttributeFor(state, player, 'unitLimit');
      playerRulesCache.hasUnitLimit = true;
    }
    unitLimitAttr = playerRulesCache.unitLimit;
  } else {
    unitLimitAttr = playerAttributeFor(state, player, 'unitLimit');
  }
  const playerSource = playerRulesCache?.source ?? rulesForPlayer(state, player);
  const populationLimit = (state.populationLimit ?? playerSource.populationLimit ?? Infinity) + (unitLimitAttr ?? 0);
  const boardArea = width * height;
  const scores = seatRecords(seats, seat => {
    const p = seatValue(state.players, seat);
    const exp = seat === player ? selfExploredSum : getOtherSeatExploredSum(state, seat, seatValue(state.visibility, seat).explored);
    const tech = (p.scoreSpentOnResearch ?? 0) / 5 + (boardArea > 0 ? exp * 1000 / boardArea : 0);
    return Math.floor(military[seat]! + economy[seat]! + tech + society[seat]!);
  });
  const observation: SimulationObservation = {
    version: PROTOCOL_VERSION,
    // Every occupied seat, ascending: legacy observations still carry
    // exactly seats 1 and 2; an army match (#374) scores all its seats.
    scores,
    mode: state.mode ?? 'random-map',
    time: Math.round(state.tick * TICK_SECONDS * 100) / 100,
    player,
    mapWidth: state.width,
    mapHeight: state.height,
    food: self.food,
    wood: self.wood,
    gold: self.gold,
    stone: self.stone,
    population: self.population,
    populationCap: self.populationCap,
    ...(Number.isFinite(populationLimit) ? { populationLimit } : {}),
    civilization: self.civilization,
    age: self.age,
    ...(self.autoReseedFarms !== undefined ? { autoReseedFarms: self.autoReseedFarms } : {}),
    researched: [...self.researched],
    entities,
    memory,
    explored,
    terrain,
  };
  if (state.armies) {
    observation.allies = alliedSeats(state, player);
    observation.enemies = seats.filter(id => id !== player && !observation.allies!.includes(id));
    observation.defeated = state.armies.seats.filter(s => s.defeated).map(s => s.id);
    if (state.teamVictory) observation.teamVictory = { team: state.teamVictory.team, seats: [...state.teamVictory.seats] };
  }
  if (state.winner) observation.winner = state.winner;
  if (state.draw) observation.draw = true;
  if (state.mode === 'regicide') observation.treason = {
    goldCost: TREASON_GOLD, available: ownedCompletedBuildings.has('castle'),
    untilTick: state.treasonUntil?.[player] ?? 0,
    kings: treasonMarkers(state, player).map(k => ({ owner: k.owner, x: k.position.x, y: k.position.y })),
  };
  let researchCostModAttr: number | undefined;
  if (playerRulesCache) {
    if (!playerRulesCache.hasResearchCostMod) {
      playerRulesCache.researchCostMod = playerAttributeFor(state, player, 'researchCostMod');
      playerRulesCache.hasResearchCostMod = true;
    }
    researchCostModAttr = playerRulesCache.researchCostMod;
  } else {
    researchCostModAttr = playerAttributeFor(state, player, 'researchCostMod');
  }
  const modifiedResearchPrices = (researchCostModAttr ?? 0) !== 0;
  const technologies = playerSource.technologies;
  const researchCosts: Record<string, ReturnType<typeof researchCostFor>> = {};
  if (modifiedResearchPrices) {
    const entries = Object.entries(technologies);
    for (let i = 0, len = entries.length; i < len; i++) {
      const [key, tech] = entries[i];
      if (tech.requiresAge > self.age || !ownedCompletedBuildings.has(tech.researchedAt)) continue;
      if (self.researched.includes(key)) continue;
      if (state.mode === 'regicide' && tech.effects.some(e => e.resource === 'spies')) continue;
      if (!technologyRequirementsMet(state, player, tech)) continue;
      researchCosts[key] = researchCostFor(state, player, key);
    }
  } else if (state.mode !== 'regicide') {
    const spiesEntries = spiesTechEntries(technologies);
    for (let i = 0, len = spiesEntries.length; i < len; i++) {
      const [key, tech] = spiesEntries[i];
      if (tech.requiresAge > self.age || !ownedCompletedBuildings.has(tech.researchedAt)) continue;
      if (self.researched.includes(key)) continue;
      if (!technologyRequirementsMet(state, player, tech)) continue;
      researchCosts[key] = researchCostFor(state, player, key);
    }
  }
  observation.researchCosts = researchCosts;
  if (ownedCompletedBuildings.has('market')) {
    let vigAttr: number | undefined;
    let tribAttr: number | undefined;
    if (playerRulesCache) {
      if (!playerRulesCache.hasTradeVigRate) {
        playerRulesCache.tradeVigRate = playerAttributeFor(state, player, 'tradeVigRate');
        playerRulesCache.hasTradeVigRate = true;
      }
      if (!playerRulesCache.hasTributeInefficiency) {
        playerRulesCache.tributeInefficiency = playerAttributeFor(state, player, 'tributeInefficency');
        playerRulesCache.hasTributeInefficiency = true;
      }
      vigAttr = playerRulesCache.tradeVigRate;
      tribAttr = playerRulesCache.tributeInefficiency;
    } else {
      vigAttr = playerAttributeFor(state, player, 'tradeVigRate');
      tribAttr = playerAttributeFor(state, player, 'tributeInefficency');
    }
    const fee = vigAttr ?? 0.3;
    const prices = state.marketPrices ?? INITIAL_MARKET_PRICES;
    const buyMul = 1 + fee;
    const sellMul = 1 - fee;
    observation.market = {
      buy: {
        wood: Math.ceil(prices.wood * buyMul - 1e-9),
        food: Math.ceil(prices.food * buyMul - 1e-9),
        stone: Math.ceil(prices.stone * buyMul - 1e-9),
      },
      sell: {
        wood: Math.floor(prices.wood * sellMul + 1e-9),
        food: Math.floor(prices.food * sellMul + 1e-9),
        stone: Math.floor(prices.stone * sellMul + 1e-9),
      },
      tributeFee: Math.max(0, Math.ceil(100 * (tribAttr ?? 0.3) - 1e-9)),
    };
  }
  const wonders = state.wonderCountdowns?.length ? wonderCountdowns(state) : [];
  if (wonders.length) observation.wonderCountdowns = wonders.map(timer => {
    // wonderCountdowns has already checked that this standing entity exists.
    const entity = state.entities.find(e => e.id === timer.entityId)!;
    return {
      owner: timer.owner,
      entityId: timer.entityId,
      x: entity.position.x,
      y: entity.position.y,
      remainingSeconds: Math.max(0, Math.round((timer.finishTick - state.tick) * TICK_SECONDS * 100) / 100),
    };
  });
  return observation;
}

/**
 * Army observations carry their own public relations. Older callers can
 * still supply the roster as a fallback.
 */
export function describeObservation(
  observation: SimulationObservation,
  state?: Pick<GameState, 'players' | 'armies'>,
): string {
  if (state) seatValue(state.players, observation.player);
  const mine = observation.entities.filter(e => e.owner === observation.player);
  const allies = observation.allies ?? (state?.armies ? alliedSeats(state, observation.player) : undefined);
  const enemies = observation.entities.filter(e => e.owner !== 0 && e.owner !== observation.player && !allies?.includes(e.owner));
  const nodes = [
    ...observation.entities.filter(e => e.kind === 'resource'),
    ...observation.memory.filter(e => e.kind === 'resource'),
  ];
  const countByKind = (entities: { kind: string }[]) => {
    const counts = new Map<string, number>();
    for (const entity of entities) counts.set(entity.kind, (counts.get(entity.kind) ?? 0) + 1);
    return [...counts.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([kind, count]) => `${count} ${kind}`)
      .join(', ');
  };
  const idle = mine.filter(e => e.order === 'idle' && isUnit(e.kind as never)).length;
  const parts = [
    `t=${observation.time.toFixed(1)}`,
    `p${observation.player}`,
    `mode=${observation.mode}`,
    `food=${observation.food} wood=${observation.wood} gold=${observation.gold} stone=${observation.stone} pop=${observation.population}/${observation.populationCap}`,
    `population limit=${observation.populationLimit ?? 'unbounded'}`,
    `age=${observation.age}${observation.researched.length ? ` researched=${observation.researched.join(',')}` : ''}`,
    `own: ${countByKind(mine) || 'none'}${idle ? ` (${idle} idle)` : ''}`,
    `enemy seen: ${countByKind(enemies) || 'none'}`,
    `remembered: ${observation.memory.length}`,
    `resource nodes: ${nodes.filter(e => e.resource === 'food').length} food, ${nodes.filter(e => e.resource === 'wood').length} wood, ${nodes.filter(e => e.resource === 'gold').length} gold, ${nodes.filter(e => e.resource === 'stone').length} stone`,
  ];
  if (allies) {
    const foes = observation.enemies ?? (state ? occupiedSeats(state).filter(seat => seat !== observation.player && !allies.includes(seat)) : []);
    parts.push(`allies: ${allies.map(seat => `p${seat}`).join(',') || 'none'}`);
    parts.push(`enemies: ${foes.map(seat => `p${seat}`).join(',') || 'none'}`);
    if (observation.defeated?.length) parts.push(`defeated: ${observation.defeated.map(id => `p${id}`).join(',')}`);
  }
  parts.push(`wonder countdowns: ${observation.wonderCountdowns?.map(w =>
    `p${w.owner}#${w.entityId}@${w.x},${w.y} ${w.remainingSeconds}s`).join('; ') || 'none'}`);
  if (observation.winner) parts.push(observation.winner === observation.player ? 'result: victory' : 'result: defeat');
  if (observation.teamVictory) parts.push(observation.teamVictory.seats.includes(observation.player) ? 'result: victory' : 'result: defeat');
  if (observation.draw) parts.push('result: draw');
  if (observation.treason?.kings.length) parts.push(`enemy kings: ${observation.treason.kings.map(k => `p${k.owner}@${k.x},${k.y}`).join('; ')}`);
  return parts.join(' | ');
}
