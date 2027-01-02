import type { Entity, GameState } from './types';

const FNV_OFFSET = 0x811c9dc5;
const FNV_PRIME = 0x01000193;
const NODE_KEYS = [
  'id', 'kind', 'owner', 'position', 'hp', 'maxHp',
  'radius', 'activity', 'order', 'resourceKind', 'amount', 'node',
] as const;
const CANONICAL_MEM_GAIA_KEYS = [
  'id', 'kind', 'owner', 'x', 'y', 'hp', 'maxHp', 'lastSeenAt', 'resource', 'node', 'amount',
] as const;
const CANONICAL_MEM_BLDG_KEYS = [
  'id', 'kind', 'owner', 'x', 'y', 'hp', 'maxHp', 'lastSeenAt',
] as const;
const CANONICAL_MEM_FARM_KEYS = [
  'id', 'kind', 'owner', 'x', 'y', 'hp', 'maxHp', 'lastSeenAt', 'resource', 'amount',
] as const;
const PROTECTED_PROTO_KEYS = [
  'toJSON', 'id', 'kind', 'owner', 'position', 'hp', 'maxHp', 'radius',
  'activity', 'order', 'resourceKind', 'amount', 'node',
  'x', 'y', 'lastSeenAt', 'resource', 'dead', 'buildProgress', 'hasGarrison',
] as const;
const GRID_CACHE_MIN_LENGTH = 256;
const AFFINE_PROMOTE_THRESHOLD = 16;
const MAX_DYNAMIC_AFFINE_ENTRIES = 256;
const numScratch = new Uint8Array(16);

// Packed ASCII digit lookup tables (8 KB total, L1-resident):
// DIG1000[n] packs 1..3 ASCII digits of n (0..999); DIG000[n] packs exact 3 zero-padded digits.
const DIG1000 = new Int32Array(1000);
const DIG000 = new Int32Array(1000);
for (let n = 0; n < 1000; n++) {
  const d0 = 48 + ((n / 100) | 0);
  const rem = n % 100;
  const d1 = 48 + ((rem / 10) | 0);
  const d2 = 48 + (rem % 10);
  DIG000[n] = d0 | (d1 << 8) | (d2 << 16);
  if (n < 10) DIG1000[n] = d2;
  else if (n < 100) DIG1000[n] = d1 | (d2 << 8);
  else DIG1000[n] = d0 | (d1 << 8) | (d2 << 16);
}

// ---------------------------------------------------------------------------
// Exact FNV-1a 32-bit affine block primitive (#443)
//
// Theorem: For any 32-bit hash h = (h & ~255) + (h & 255) and any byte
// sequence B of length k:
//   FNV(h, B) === ((h & ~255) * P^k + FNV(h & 255, B)) mod 2^32
// Proof: Adding a multiple of 256 never alters bits 0..7, and XOR with an
// 8-bit byte never creates carries into bits 8..31; induction on k follows.
// This collapses fixed byte blocks (bit-array runs, repeated JSON keys,
// static Gaia node/memory templates, and low-run terrain/landId grids) to
// one Math.imul + one L1 table lookup with 100% bit-identical output.
// ---------------------------------------------------------------------------
interface FnvAffine {
  readonly pPow: number;
  readonly lut: Int32Array;
}

function powPrime(count: number): number {
  let acc = 1;
  let base = FNV_PRIME;
  let n = count;
  while (n > 0) {
    if (n & 1) acc = Math.imul(acc, base);
    n >>>= 1;
    if (n > 0) base = Math.imul(base, base);
  }
  return acc;
}

function makeAsciiAffine(text: string): FnvAffine {
  const len = text.length;
  const pPow = powPrime(len);
  const lut = new Int32Array(256);
  for (let l = 0; l < 256; l++) {
    let h = l;
    for (let i = 0; i < len; i++) {
      h = Math.imul(h ^ text.charCodeAt(i), FNV_PRIME);
    }
    lut[l] = h;
  }
  return { pPow, lut };
}

function composeAffine(a: FnvAffine, b: FnvAffine): FnvAffine {
  const pPow = Math.imul(a.pPow, b.pPow);
  const aLut = a.lut;
  const bLut = b.lut;
  const bp = b.pPow;
  const lut = new Int32Array(256);
  for (let l = 0; l < 256; l++) {
    const r = aLut[l];
    lut[l] = (Math.imul(r & ~255, bp) + bLut[r & 255]) | 0;
  }
  return { pPow, lut };
}

function repeatAffine(base: FnvAffine, count: number): FnvAffine {
  let acc: FnvAffine | undefined;
  let cur = base;
  let n = count;
  while (n > 0) {
    if (n & 1) acc = acc ? composeAffine(acc, cur) : cur;
    n >>>= 1;
    if (n > 0) cur = composeAffine(cur, cur);
  }
  return acc!;
}

// Precomputed L1-resident affine tables for bit arrays (4-bit LUT + power-of-2 zero/one run skips).
const P8 = powPrime(8);   // 4 bits = 8 bytes ",b0,b1,b2,b3"
const P16 = powPrime(16); // 8 bits = 16 bytes
const P32 = powPrime(32); // 16 bits = 32 bytes
const BIT4_LUT = new Int32Array(16 * 256);
for (let pat = 0; pat < 16; pat++) {
  const b0 = pat & 1;
  const b1 = (pat >> 1) & 1;
  const b2 = (pat >> 2) & 1;
  const b3 = (pat >> 3) & 1;
  const base = pat << 8;
  for (let l = 0; l < 256; l++) {
    let h = l;
    h = Math.imul(h ^ 44, FNV_PRIME); h = Math.imul(h ^ (48 + b0), FNV_PRIME);
    h = Math.imul(h ^ 44, FNV_PRIME); h = Math.imul(h ^ (48 + b1), FNV_PRIME);
    h = Math.imul(h ^ 44, FNV_PRIME); h = Math.imul(h ^ (48 + b2), FNV_PRIME);
    h = Math.imul(h ^ 44, FNV_PRIME); h = Math.imul(h ^ (48 + b3), FNV_PRIME);
    BIT4_LUT[base | l] = h;
  }
}

function composeLut256(aLut: Int32Array, aOff: number, bPow: number, bLut: Int32Array, bOff: number): Int32Array {
  const out = new Int32Array(256);
  for (let l = 0; l < 256; l++) {
    const r = aLut[aOff + l];
    out[l] = (Math.imul(r & ~255, bPow) + bLut[bOff + (r & 255)]) | 0;
  }
  return out;
}

const ZERO8_LUT = composeLut256(BIT4_LUT, 0, P8, BIT4_LUT, 0);
const ONE8_LUT = composeLut256(BIT4_LUT, 15 << 8, P8, BIT4_LUT, 15 << 8);
const ZERO16_LUT = composeLut256(ZERO8_LUT, 0, P16, ZERO8_LUT, 0);
const ONE16_LUT = composeLut256(ONE8_LUT, 0, P16, ONE8_LUT, 0);
const P64 = Math.imul(P32, P32);
const ZERO32_LUT = composeLut256(ZERO16_LUT, 0, P32, ZERO16_LUT, 0);
const ONE32_LUT = composeLut256(ONE16_LUT, 0, P32, ONE16_LUT, 0);

// Shared structural JSON affine blocks (tiny L1 footprint).
const AFF_POINT_OPEN = makeAsciiAffine('{"x":');
const AFF_COMMA_Y = makeAsciiAffine(',"y":');
const AFF_DOT5_COMMA_Y = makeAsciiAffine('.5,"y":');
const AFF_DOT5_CLOSE = makeAsciiAffine('.5}');
const AFF_RAW_ID = makeAsciiAffine('{"id":');
const AFF_RAW_ID_COMMA = makeAsciiAffine(',{"id":');
const AFF_RAW_RES_POS = makeAsciiAffine(',"kind":"resource","owner":0,"position":{"x":');
const AFF_MEM_RAW_ID = makeAsciiAffine('":{"id":');
const AFF_ORDER_IDLE = makeAsciiAffine('{"kind":"idle"}');
const AFF_ORDER_GATHER = makeAsciiAffine('{"kind":"gather","targetId":');
const AFF_MEM_BLDG_S0 = makeAsciiAffine('":{"hp":');
const AFF_MEM_BLDG_S1 = makeAsciiAffine(',"id":');
const AFF_MEM_BLDG_S2 = makeAsciiAffine(',"kind":');
const AFF_MEM_BLDG_S3 = makeAsciiAffine(',"lastSeenAt":');
const AFF_MEM_BLDG_S4 = makeAsciiAffine(',"maxHp":');
const AFF_MEM_BLDG_S5 = makeAsciiAffine(',"owner":');
const AFF_MEM_BLDG_S6 = makeAsciiAffine(',"x":');
const AFF_MEM_FARM_S0 = makeAsciiAffine('":{"amount":');
const AFF_MEM_FARM_S6 = makeAsciiAffine(',"resource":');

// Generic canonical Gaia resource structural affines (zero-alloc fallback for non-standard amounts/nodes).
const AFF_GEN_NODE_S0 = makeAsciiAffine('{"activity":"idle","amount":');
const AFF_GEN_NODE_S0_COMMA = makeAsciiAffine(',{"activity":"idle","amount":');
const AFF_GEN_NODE_S1 = makeAsciiAffine(',"hp":');
const AFF_GEN_NODE_S2 = makeAsciiAffine(',"id":');
const AFF_GEN_NODE_S3 = makeAsciiAffine(',"kind":"resource","maxHp":');
const AFF_GEN_NODE_S4 = makeAsciiAffine(',"node":');
const AFF_GEN_NODE_S5 = makeAsciiAffine(',"order":{"kind":"idle"},"owner":0,"position":{"x":');
const AFF_GEN_NODE_S6 = makeAsciiAffine('},"radius":');
const AFF_GEN_NODE_S6_HALF = makeAsciiAffine('.5},"radius":');
const AFF_GEN_NODE_S7 = makeAsciiAffine(',"resourceKind":');
const AFF_GEN_NODE_R1 = makeAsciiAffine('},"hp":');
const AFF_GEN_NODE_R1_HALF = makeAsciiAffine('.5},"hp":');
const AFF_GEN_NODE_R2 = makeAsciiAffine(',"maxHp":');
const AFF_GEN_NODE_R3 = makeAsciiAffine(',"radius":');
const AFF_GEN_NODE_R4 = makeAsciiAffine(',"activity":"idle","order":{"kind":"idle"},"resourceKind":');
const AFF_GEN_NODE_R5 = makeAsciiAffine(',"amount":');
const AFF_GEN_NODE_R6 = makeAsciiAffine(',"node":');

const AFF_GEN_MEM_S0 = makeAsciiAffine('":{"amount":');
const AFF_GEN_MEM_S3 = makeAsciiAffine(',"kind":"resource","lastSeenAt":');
const AFF_GEN_MEM_S5 = makeAsciiAffine(',"owner":0,"resource":');
const AFF_GEN_MEM_S6 = makeAsciiAffine(',"x":');
const AFF_GEN_MEM_R2 = makeAsciiAffine(',"kind":"resource","owner":0,"x":');
const AFF_GEN_MEM_R3 = makeAsciiAffine(',"hp":');
const AFF_GEN_MEM_R3_HALF = makeAsciiAffine('.5,"hp":');
const AFF_GEN_MEM_R4 = makeAsciiAffine(',"lastSeenAt":');
const AFF_GEN_MEM_R5 = makeAsciiAffine(',"resource":');

// Precompiled zero-allocation affine templates for the 5 standard AoE2 Gaia resource shapes
// (covers 99%+ of Black Forest / Windsor resources & fog-memory entries on both cold and warm hashes).
interface StaticNodeAffine {
  readonly s1: FnvAffine;
  readonly s1Comma: FnvAffine;
  readonly s2: FnvAffine;
  readonly s3: FnvAffine;
  readonly s3Half: FnvAffine;
  readonly r3: FnvAffine;
  readonly r3Half: FnvAffine;
}

function makeStaticNodeAffine(
  amount: number, hp: number, maxHp: number, node: string, radius: number, resourceKind: string,
): StaticNodeAffine {
  const s1Text = `{"activity":"idle","amount":${amount},"hp":${hp},"id":`;
  return {
    s1: makeAsciiAffine(s1Text),
    s1Comma: makeAsciiAffine(',' + s1Text),
    s2: makeAsciiAffine(`,"kind":"resource","maxHp":${maxHp},"node":"${node}","order":{"kind":"idle"},"owner":0,"position":{"x":`),
    s3: makeAsciiAffine(`},"radius":${radius},"resourceKind":"${resourceKind}"}`),
    s3Half: makeAsciiAffine(`.5},"radius":${radius},"resourceKind":"${resourceKind}"}`),
    r3: makeAsciiAffine(`},"hp":${hp},"maxHp":${maxHp},"radius":${radius},"activity":"idle","order":{"kind":"idle"},"resourceKind":"${resourceKind}","amount":${amount},"node":"${node}"}`),
    r3Half: makeAsciiAffine(`.5},"hp":${hp},"maxHp":${maxHp},"radius":${radius},"activity":"idle","order":{"kind":"idle"},"resourceKind":"${resourceKind}","amount":${amount},"node":"${node}"}`),
  };
}

const NODE_TPL_TREE_100 = makeStaticNodeAffine(100, 1, 1, 'tree', 0.5, 'wood');
const NODE_TPL_GOLD_800 = makeStaticNodeAffine(800, 1, 1, 'gold', 0.5, 'gold');
const NODE_TPL_STONE_350 = makeStaticNodeAffine(350, 1, 1, 'stone', 0.5, 'stone');
const NODE_TPL_BERRIES_125 = makeStaticNodeAffine(125, 1, 1, 'berries', 0.5, 'food');
const NODE_TPL_FISH_200 = makeStaticNodeAffine(200, 1, 1, 'shore-fish', 0.5, 'food');

// Direct module-level constants for the hot tree/100/wood sorted fast path (zero object indirection).
const TREE_S1C_P = NODE_TPL_TREE_100.s1Comma.pPow;
const TREE_S1C_LUT = NODE_TPL_TREE_100.s1Comma.lut;
const TREE_S2_P = NODE_TPL_TREE_100.s2.pPow;
const TREE_S2_LUT = NODE_TPL_TREE_100.s2.lut;
const TREE_S3_P = NODE_TPL_TREE_100.s3.pPow;
const TREE_S3_LUT = NODE_TPL_TREE_100.s3.lut;
const TREE_S3H_P = NODE_TPL_TREE_100.s3Half.pPow;
const TREE_S3H_LUT = NODE_TPL_TREE_100.s3Half.lut;
const DOT5_CY_P = AFF_DOT5_COMMA_Y.pPow;
const DOT5_CY_LUT = AFF_DOT5_COMMA_Y.lut;
const DOT5_CL_P = AFF_DOT5_CLOSE.pPow;
const DOT5_CL_LUT = AFF_DOT5_CLOSE.lut;
const COMMA_Y_P = AFF_COMMA_Y.pPow;
const COMMA_Y_LUT = AFF_COMMA_Y.lut;

interface StaticMemAffine {
  readonly s1: FnvAffine;
  readonly s2: FnvAffine;
  readonly s3: FnvAffine;
  readonly r2: FnvAffine;
  readonly r3: FnvAffine;
  readonly r3Half: FnvAffine;
  readonly r4: FnvAffine;
}

function makeStaticMemAffine(
  amount: number, hp: number, maxHp: number, node: string, resource: string,
): StaticMemAffine {
  return {
    s1: makeAsciiAffine(`":{"amount":${amount},"hp":${hp},"id":`),
    s2: makeAsciiAffine(`,"kind":"resource","lastSeenAt":`),
    s3: makeAsciiAffine(`,"maxHp":${maxHp},"node":"${node}","owner":0,"resource":"${resource}","x":`),
    r2: makeAsciiAffine(`,"kind":"resource","owner":0,"x":`),
    r3: makeAsciiAffine(`,"hp":${hp},"maxHp":${maxHp},"lastSeenAt":`),
    r3Half: makeAsciiAffine(`.5,"hp":${hp},"maxHp":${maxHp},"lastSeenAt":`),
    r4: makeAsciiAffine(`,"resource":"${resource}","node":"${node}","amount":${amount}}`),
  };
}

const MEM_TPL_TREE_100 = makeStaticMemAffine(100, 1, 1, 'tree', 'wood');
const MEM_TPL_GOLD_800 = makeStaticMemAffine(800, 1, 1, 'gold', 'gold');
const MEM_TPL_STONE_350 = makeStaticMemAffine(350, 1, 1, 'stone', 'stone');
const MEM_TPL_BERRIES_125 = makeStaticMemAffine(125, 1, 1, 'berries', 'food');
const MEM_TPL_FISH_200 = makeStaticMemAffine(200, 1, 1, 'shore-fish', 'food');

const MEM_TREE_S1_P = MEM_TPL_TREE_100.s1.pPow;
const MEM_TREE_S1_LUT = MEM_TPL_TREE_100.s1.lut;
const MEM_TREE_S2_P = MEM_TPL_TREE_100.s2.pPow;
const MEM_TREE_S2_LUT = MEM_TPL_TREE_100.s2.lut;
const MEM_TREE_S3_P = MEM_TPL_TREE_100.s3.pPow;
const MEM_TREE_S3_LUT = MEM_TPL_TREE_100.s3.lut;

// Precompiled L1-resident affine for `lastSeenAt: 0` plus a zero-alloc 1-slot
// cache for the current `state.tick` (shared by thousands of visible fog-memory
// trees across all 5 seats — 2 KB total, zero GC/L1 thrashing, #455).
const MEM_TREE_LSA0_AFF = composeAffine(
  composeAffine(MEM_TPL_TREE_100.s2, makeAsciiAffine('0')),
  MEM_TPL_TREE_100.s3,
);
const MEM_TREE_LSA0_P = MEM_TREE_LSA0_AFF.pPow;
const MEM_TREE_LSA0_LUT = MEM_TREE_LSA0_AFF.lut;
let memCurTick = -1;
let memCurTickP = 0;
const memCurTickLut = new Int32Array(256);

function ensureMemCurTickAffine(tick: number): void {
  if ((tick | 0) !== tick || tick <= 0) return;
  if (memCurTick === tick) return;
  let len = 0;
  let v = tick;
  while (v > 0) {
    const q = (v / 10) | 0;
    numScratch[len++] = 48 + (v - q * 10);
    v = q;
  }
  const s2Lut = MEM_TREE_S2_LUT;
  const s3P = MEM_TREE_S3_P;
  const s3Lut = MEM_TREE_S3_LUT;
  for (let l = 0; l < 256; l++) {
    let h = s2Lut[l];
    for (let i = len - 1; i >= 0; i--) {
      h = Math.imul(h ^ numScratch[i], FNV_PRIME);
    }
    memCurTickLut[l] = (Math.imul(h & ~255, s3P) + s3Lut[h & 255]) | 0;
  }
  memCurTickP = Math.imul(Math.imul(MEM_TREE_S2_P, powPrime(len)), s3P);
  memCurTick = tick;
}

const NATIVE_PROTO_GETTER = Object.getOwnPropertyDescriptor(Object.prototype, '__proto__')?.get;
const OBJ_PROTO = Object.prototype;

// Dynamic promoted affine caches for repeated JSON keys (`"key":`) & string values (`"val"`).
const keyColonAffines = new Map<string, FnvAffine | number>();
const strValAffines = new Map<string, FnvAffine | number>();

// Direct-mapped cache for non-zero finite float -> String(v) (avoids Dragonbox formatting on stationary units).
// Zero is handled before querying this cache, so 0-initialized Float64Array slots never false-hit.
const FLOAT_CACHE_MASK = 2047;
const floatCacheVal = new Float64Array(FLOAT_CACHE_MASK + 1);
const floatCacheStr: (string | undefined)[] = new Array(FLOAT_CACHE_MASK + 1);
const floatBitF64 = new Float64Array(1);
const floatBitU32 = new Uint32Array(floatBitF64.buffer);

function isObjectPrototypeClean(): boolean {
  for (const _ in Object.prototype) return false;
  const proto = Object.prototype as Record<string, unknown>;
  for (let i = 0; i < PROTECTED_PROTO_KEYS.length; i++) {
    if (proto[PROTECTED_PROTO_KEYS[i]] !== undefined) return false;
  }
  if (NATIVE_PROTO_GETTER === undefined
    || Object.getOwnPropertyDescriptor(Object.prototype, '__proto__')?.get !== NATIVE_PROTO_GETTER) {
    return false;
  }
  return true;
}

/** Canonical snapshot of all dynamic authoritative state. */
export function canonicalSnapshot(state: GameState): string {
  // Rules are immutable match input and identified separately in replay files;
  // everything else, including RNG seed, paths, cooldowns, queues, and fog
  // memory, participates in snapshots and synchronization checksums.
  const { rules, ...dynamicState } = state;
  return JSON.stringify({ rulesOrigin: rules.origin, ...dynamicState });
}

/** FNV-1a over a canonical authoritative snapshot. */
export function checksumState(state: GameState): string {
  return hashCanonicalState(state, false);
}

/** Shared primitive; the legacy replay serialization above remains unchanged. */
export function checksumText(canonical: string): string {
  const hash = hashString(FNV_OFFSET, canonical);
  return (hash >>> 0).toString(16).padStart(8, '0');
}

export function orderedSnapshotValue(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    // Terrain, elevation and fog contain tens of thousands of primitive cells.
    // Native JSON encoding needs no per-cell replacer or copied array for them.
    return value.some(item => item !== null && typeof item === 'object')
      ? value.map(orderedSnapshotValue)
      : value;
  }
  const object = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(object).sort()) sorted[key] = orderedSnapshotValue(object[key]);
  return sorted;
}

function hashString(hash: number, text: string): number {
  let h = hash | 0;
  for (let i = 0, len = text.length; i < len; i++) {
    h = Math.imul(h ^ text.charCodeAt(i), FNV_PRIME);
  }
  return h;
}

/** True when `k` is an ECMAScript canonical array index (`"0"`..`"4294967294"`). */
function isCanonicalArrayIndex(k: string): boolean {
  const len = k.length;
  if (len === 0 || len > 10) return false;
  const c0 = k.charCodeAt(0);
  if (c0 === 48) return len === 1;
  if (c0 < 49 || c0 > 57) return false;
  for (let i = 1; i < len; i++) {
    const c = k.charCodeAt(i);
    if (c < 48 || c > 57) return false;
  }
  return len < 10 || Number(k) < 4294967295;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
    && Object.getPrototypeOf(v) === Object.prototype
    && typeof (v as { toJSON?: unknown }).toJSON !== 'function';
}

function isPlainArray(v: unknown): v is unknown[] {
  return Array.isArray(v)
    && Object.getPrototypeOf(v) === Array.prototype
    && typeof (v as unknown as { toJSON?: unknown }).toJSON !== 'function';
}

/**
 * Exact key ordering matching `JSON.stringify(orderedSnapshotValue(obj))`:
 * canonical array-index keys ascending numerically first, then non-index keys lexicographically.
 * Uses ECMA-262 `OrdinaryOwnPropertyKeys` invariant: all array indices precede all non-index strings,
 * so both all-index and zero-index cases are detected in O(1).
 */
function sortedObjectKeys(obj: Record<string, unknown>): string[] {
  const keys = Object.keys(obj);
  const len = keys.length;
  if (len <= 1) return keys;
  // All keys are array indices -> already in ascending numeric order.
  if (isCanonicalArrayIndex(keys[len - 1])) return keys;
  // Zero keys are array indices -> fast inline sort for 2-3 keys, else insertion/native sort.
  if (!isCanonicalArrayIndex(keys[0])) {
    if (len === 2) {
      if (keys[0] > keys[1]) { const t = keys[0]; keys[0] = keys[1]; keys[1] = t; }
      return keys;
    }
    if (len === 3) {
      let a = keys[0], b = keys[1], c = keys[2];
      if (a > b) { const t = a; a = b; b = t; }
      if (b > c) { const t = b; b = c; c = t; }
      if (a > b) { const t = a; a = b; b = t; }
      keys[0] = a; keys[1] = b; keys[2] = c;
      return keys;
    }
    if (len <= 32) {
      for (let i = 1; i < len; i++) {
        const k = keys[i];
        let j = i - 1;
        while (j >= 0 && keys[j] > k) {
          keys[j + 1] = keys[j];
          j--;
        }
        keys[j + 1] = k;
      }
      return keys;
    }
    return keys.sort();
  }
  // Mixed: split at the first non-index key (indices are already sorted).
  let split = 1;
  while (split < len && isCanonicalArrayIndex(keys[split])) split++;
  const str = keys.slice(split).sort();
  const out = keys.slice(0, split);
  for (let i = 0; i < str.length; i++) out.push(str[i]);
  return out;
}

interface CachedSortedKeys {
  readonly raw: string[];
  readonly sorted: string[];
}
const sortedKeysCache = new WeakMap<object, CachedSortedKeys>();

function sortedObjectKeysCached(obj: Record<string, unknown>): string[] {
  const cached = sortedKeysCache.get(obj);
  if (cached !== undefined) {
    const raw = cached.raw;
    const len = raw.length;
    let idx = 0;
    let match = true;
    for (const k in obj) {
      if (idx >= len || k !== raw[idx]) { match = false; break; }
      idx++;
    }
    if (match && idx === len) return cached.sorted;
  }
  const raw = Object.keys(obj);
  const len = raw.length;
  if (len <= 1) return raw;
  const sorted = sortedObjectKeys(obj);
  if (len >= 4 && len <= 40) {
    sortedKeysCache.set(obj, { raw, sorted });
  }
  return sorted;
}

/** Single-pass streaming JSON string FNV-1a with lazy affine promotion for repeated enum/identifier strings. */
function hashJsonString(hash: number, text: string): number {
  const len = text.length;
  if (len >= 4 && len <= 48) {
    const entry = strValAffines.get(text);
    if (typeof entry === 'object') {
      return (Math.imul(hash & ~255, entry.pPow) + entry.lut[hash & 255]) | 0;
    }
    let h = Math.imul(hash ^ 34, FNV_PRIME);
    for (let i = 0; i < len; i++) {
      const c = text.charCodeAt(i);
      if (c < 32 || c >= 128 || c === 34 || c === 92) {
        return hashString(hash, JSON.stringify(text));
      }
      h = Math.imul(h ^ c, FNV_PRIME);
    }
    if (entry !== undefined) {
      const next = entry + 1;
      if (next >= AFFINE_PROMOTE_THRESHOLD) {
        strValAffines.set(text, makeAsciiAffine('"' + text + '"'));
      } else {
        strValAffines.set(text, next);
      }
    } else if (strValAffines.size < MAX_DYNAMIC_AFFINE_ENTRIES) {
      strValAffines.set(text, 1);
    }
    return Math.imul(h ^ 34, FNV_PRIME);
  }
  let h = Math.imul(hash ^ 34, FNV_PRIME);
  for (let i = 0; i < len; i++) {
    const c = text.charCodeAt(i);
    if (c < 32 || c >= 128 || c === 34 || c === 92) {
      return hashString(hash, JSON.stringify(text));
    }
    h = Math.imul(h ^ c, FNV_PRIME);
  }
  return Math.imul(h ^ 34, FNV_PRIME);
}

/** Hash `'"' + key + '":'` with lazy affine promotion for repeated object keys. */
function hashJsonKeyColon(hash: number, key: string): number {
  const len = key.length;
  if (len >= 3 && len <= 48) {
    const entry = keyColonAffines.get(key);
    if (typeof entry === 'object') {
      return (Math.imul(hash & ~255, entry.pPow) + entry.lut[hash & 255]) | 0;
    }
    let h = Math.imul(hash ^ 34, FNV_PRIME);
    for (let i = 0; i < len; i++) {
      const c = key.charCodeAt(i);
      if (c < 32 || c >= 128 || c === 34 || c === 92) {
        h = hashString(hash, JSON.stringify(key));
        return Math.imul(h ^ 58, FNV_PRIME);
      }
      h = Math.imul(h ^ c, FNV_PRIME);
    }
    if (entry !== undefined) {
      const next = entry + 1;
      if (next >= AFFINE_PROMOTE_THRESHOLD) {
        keyColonAffines.set(key, makeAsciiAffine('"' + key + '":'));
      } else {
        keyColonAffines.set(key, next);
      }
    } else if (keyColonAffines.size < MAX_DYNAMIC_AFFINE_ENTRIES) {
      keyColonAffines.set(key, 1);
    }
    h = Math.imul(h ^ 34, FNV_PRIME);
    return Math.imul(h ^ 58, FNV_PRIME);
  }
  let h = hashJsonString(hash, key);
  return Math.imul(h ^ 58, FNV_PRIME);
}

function hashPosIntLarge(hash: number, n: number): number {
  let h = hash | 0;
  let len = 0;
  let v = n;
  while (v > 0) {
    const q = (v / 10) | 0;
    numScratch[len++] = 48 + (v - q * 10);
    v = q;
  }
  for (let i = len - 1; i >= 0; i--) {
    h = Math.imul(h ^ numScratch[i], FNV_PRIME);
  }
  return h;
}

function hashPosInt(hash: number, n: number): number {
  let h = hash | 0;
  if (n < 1000) {
    const p = DIG1000[n];
    h = Math.imul(h ^ (p & 255), FNV_PRIME);
    if (p > 255) {
      h = Math.imul(h ^ ((p >>> 8) & 255), FNV_PRIME);
      if (p > 65535) h = Math.imul(h ^ (p >>> 16), FNV_PRIME);
    }
    return h;
  }
  if (n < 1000000) {
    const hi = (n / 1000) | 0;
    const lo = n - hi * 1000;
    const p0 = DIG1000[hi];
    h = Math.imul(h ^ (p0 & 255), FNV_PRIME);
    if (p0 > 255) {
      h = Math.imul(h ^ ((p0 >>> 8) & 255), FNV_PRIME);
      if (p0 > 65535) h = Math.imul(h ^ (p0 >>> 16), FNV_PRIME);
    }
    const p1 = DIG000[lo];
    h = Math.imul(h ^ (p1 & 255), FNV_PRIME);
    h = Math.imul(h ^ ((p1 >>> 8) & 255), FNV_PRIME);
    return Math.imul(h ^ (p1 >>> 16), FNV_PRIME);
  }
  return hashPosIntLarge(h, n);
}

function hashJsonNumber(hash: number, value: number): number {
  let h = hash | 0;
  if (value === 0) return Math.imul(h ^ 48, FNV_PRIME);
  if ((value | 0) === value) {
    if (value > 0) return hashPosInt(h, value);
    if (value > -2147483648) {
      h = Math.imul(h ^ 45, FNV_PRIME); // '-'
      return hashPosInt(h, -value);
    }
  }
  // Exact half-integers (e.g. tile-center path waypoints `123.5`): `value - (value | 0) === 0.5` is exact in IEEE-754.
  if (value > 0 && value < 2147483647) {
    const iv = value | 0;
    if (value - iv === 0.5) {
      h = hashPosInt(h, iv);
      h = Math.imul(h ^ 46, FNV_PRIME); // '.'
      return Math.imul(h ^ 53, FNV_PRIME); // '5'
    }
    // Common exact unit/building radii & fractions (zero String() allocation).
    if (value === 0.2) {
      h = Math.imul(h ^ 48, FNV_PRIME);
      h = Math.imul(h ^ 46, FNV_PRIME);
      return Math.imul(h ^ 50, FNV_PRIME);
    }
    if (value === 0.25) {
      h = Math.imul(h ^ 48, FNV_PRIME);
      h = Math.imul(h ^ 46, FNV_PRIME);
      h = Math.imul(h ^ 50, FNV_PRIME);
      return Math.imul(h ^ 53, FNV_PRIME);
    }
    if (value === 0.3) {
      h = Math.imul(h ^ 48, FNV_PRIME);
      h = Math.imul(h ^ 46, FNV_PRIME);
      return Math.imul(h ^ 51, FNV_PRIME);
    }
    if (value === 0.4) {
      h = Math.imul(h ^ 48, FNV_PRIME);
      h = Math.imul(h ^ 46, FNV_PRIME);
      return Math.imul(h ^ 52, FNV_PRIME);
    }
  }
  if (!Number.isFinite(value)) return hashString(h, 'null');
  floatBitF64[0] = value;
  const idx = (floatBitU32[0] ^ floatBitU32[1]) & FLOAT_CACHE_MASK;
  let s: string;
  if (floatCacheVal[idx] === value) {
    s = floatCacheStr[idx]!;
  } else {
    s = String(value);
    floatCacheVal[idx] = value;
    floatCacheStr[idx] = s;
  }
  return hashString(h, s);
}

function hashPointFast(hash: number, x: number, y: number): number {
  let h = (Math.imul(hash & ~255, AFF_POINT_OPEN.pPow) + AFF_POINT_OPEN.lut[hash & 255]) | 0;
  // Fast inline path for `.5` half-integer tile-center waypoints (`unit.path`).
  if (x >= 0 && x < 2147483647 && y >= 0 && y < 2147483647) {
    const ix = x | 0;
    const iy = y | 0;
    if (x - ix === 0.5 && y - iy === 0.5) {
      h = hashPosInt(h, ix);
      h = (Math.imul(h & ~255, AFF_DOT5_COMMA_Y.pPow) + AFF_DOT5_COMMA_Y.lut[h & 255]) | 0;
      h = hashPosInt(h, iy);
      return (Math.imul(h & ~255, AFF_DOT5_CLOSE.pPow) + AFF_DOT5_CLOSE.lut[h & 255]) | 0;
    }
  }
  h = hashJsonNumber(h, x);
  h = (Math.imul(h & ~255, AFF_COMMA_Y.pPow) + AFF_COMMA_Y.lut[h & 255]) | 0;
  h = hashJsonNumber(h, y);
  return Math.imul(h ^ 125, FNV_PRIME);
}

/** Direct streaming JSON FNV-1a hasher: zero `orderedSnapshotValue` cloning and zero string allocations. */
function hashJsonValue(hash: number, value: unknown, sortedKeys: boolean): number {
  if (value === null) return hashString(hash, 'null');
  const t = typeof value;
  if (t === 'number') return hashJsonNumber(hash, value as number);
  if (t === 'string') return hashJsonString(hash, value as string);
  if (t === 'boolean') return hashString(hash, value ? 'true' : 'false');
  if (t !== 'object') return hashString(hash, 'null');
  if (Array.isArray(value)) {
    if (value.constructor === Array
      && Object.getPrototypeOf(value) === Array.prototype
      && typeof (value as unknown as { toJSON?: unknown }).toJSON !== 'function') {
      let h = Math.imul(hash ^ 91, FNV_PRIME); // '['
      for (let i = 0, len = value.length; i < len; i++) {
        if (i > 0) h = Math.imul(h ^ 44, FNV_PRIME);
        const item = value[i];
        if (item !== null && typeof item === 'object') {
          // Fast inline path for `{ x, y }` waypoint arrays (`unit.path`).
          const rec = item as Record<string, unknown>;
          const px = rec.x;
          if (typeof px === 'number' && rec.constructor === Object
            && Object.getPrototypeOf(rec) === Object.prototype && typeof rec.toJSON !== 'function') {
            const py = rec.y;
            if (typeof py === 'number') {
              if (sortedKeys) {
                let c = 0;
                let hasX = false, hasY = false;
                for (const k in rec) {
                  if (k === 'x') hasX = true;
                  else if (k === 'y') hasY = true;
                  else { c = 3; break; }
                  c++;
                }
                if (c === 2 && hasX && hasY) { h = hashPointFast(h, px, py); continue; }
              } else {
                let c = 0;
                let exact = true;
                for (const k in rec) {
                  if (c === 0) { if (k !== 'x') { exact = false; break; } }
                  else if (c === 1) { if (k !== 'y') { exact = false; break; } }
                  else { exact = false; break; }
                  c++;
                }
                if (exact && c === 2) { h = hashPointFast(h, px, py); continue; }
              }
            }
          }
          h = hashJsonValue(h, item, sortedKeys);
        } else if (item === undefined || typeof item === 'function' || typeof item === 'symbol') {
          h = hashString(h, 'null');
        } else {
          h = hashJsonValue(h, item, sortedKeys);
        }
      }
      return Math.imul(h ^ 93, FNV_PRIME); // ']'
    }
    const s = JSON.stringify(sortedKeys ? orderedSnapshotValue(value) : value) ?? 'null';
    return hashString(hash, s);
  }
  const obj = value as Record<string, unknown>;
  if (obj.constructor === Object && Object.getPrototypeOf(obj) === Object.prototype && typeof obj.toJSON !== 'function') {
    // Zero-alloc fast path for `{ x, y }` Point objects (thousands of path waypoints / positions / targets).
    const px = obj.x;
    if (typeof px === 'number') {
      const py = obj.y;
      if (typeof py === 'number') {
        if (sortedKeys) {
          let c = 0;
          let hasX = false, hasY = false;
          for (const k in obj) {
            if (k === 'x') hasX = true;
            else if (k === 'y') hasY = true;
            else { c = 3; break; }
            c++;
          }
          if (c === 2 && hasX && hasY) return hashPointFast(hash, px, py);
        } else {
          let c = 0;
          let exact = true;
          for (const k in obj) {
            if (c === 0) { if (k !== 'x') { exact = false; break; } }
            else if (c === 1) { if (k !== 'y') { exact = false; break; } }
            else { exact = false; break; }
            c++;
          }
          if (exact && c === 2) return hashPointFast(hash, px, py);
        }
      }
    }
    // Zero-alloc fast path for `{ kind: 'idle' }` and `{ kind: 'gather', targetId: N }` entity orders.
    const okind = obj.kind;
    if (okind === 'idle') {
      let c = 0;
      let hasKind = false;
      for (const k in obj) {
        if (k === 'kind') hasKind = true;
        else { c = 2; break; }
        c++;
      }
      if (c === 1 && hasKind) {
        return (Math.imul(hash & ~255, AFF_ORDER_IDLE.pPow) + AFF_ORDER_IDLE.lut[hash & 255]) | 0;
      }
    } else if (okind === 'gather') {
      const tid = obj.targetId;
      if (typeof tid === 'number') {
        if (sortedKeys) {
          let c = 0;
          let hasKind = false, hasTid = false;
          for (const k in obj) {
            if (k === 'kind') hasKind = true;
            else if (k === 'targetId') hasTid = true;
            else { c = 3; break; }
            c++;
          }
          if (c === 2 && hasKind && hasTid) {
            let h = (Math.imul(hash & ~255, AFF_ORDER_GATHER.pPow) + AFF_ORDER_GATHER.lut[hash & 255]) | 0;
            h = hashJsonNumber(h, tid);
            return Math.imul(h ^ 125, FNV_PRIME);
          }
        } else {
          let c = 0;
          let exact = true;
          for (const k in obj) {
            if (c === 0) { if (k !== 'kind') { exact = false; break; } }
            else if (c === 1) { if (k !== 'targetId') { exact = false; break; } }
            else { exact = false; break; }
            c++;
          }
          if (exact && c === 2) {
            let h = (Math.imul(hash & ~255, AFF_ORDER_GATHER.pPow) + AFF_ORDER_GATHER.lut[hash & 255]) | 0;
            h = hashJsonNumber(h, tid);
            return Math.imul(h ^ 125, FNV_PRIME);
          }
        }
      }
    }
    let h = Math.imul(hash ^ 123, FNV_PRIME); // '{'
    const keys = sortedKeys ? sortedObjectKeysCached(obj) : Object.keys(obj);
    let first = true;
    for (let i = 0, len = keys.length; i < len; i++) {
      const k = keys[i];
      const v = obj[k];
      if (v === undefined) continue;
      const vt = typeof v;
      if (vt === 'function' || vt === 'symbol') continue;
      if (!first) h = Math.imul(h ^ 44, FNV_PRIME);
      first = false;
      h = hashJsonKeyColon(h, k);
      if (vt === 'number') h = hashJsonNumber(h, v as number);
      else if (vt === 'string') h = hashJsonString(h, v as string);
      else if (vt === 'boolean') h = hashString(h, v ? 'true' : 'false');
      else if (v === null) h = hashString(h, 'null');
      else h = hashJsonValue(h, v, sortedKeys);
    }
    return Math.imul(h ^ 125, FNV_PRIME); // '}'
  }
  const s = JSON.stringify(sortedKeys ? orderedSnapshotValue(value) : value) ?? 'null';
  return hashString(hash, s);
}

// ---------------------------------------------------------------------------
// Immutable map-grid cache (terrain, elevation, landIds) with affine & RLE acceleration
// Supports uint8 cell values 0..255 (AoE2 terrain IDs include >= 100 such as 100).
// ---------------------------------------------------------------------------
const commaIntAffineCache: (FnvAffine | undefined)[] = new Array(256);
const commaInt4AffineCache: (FnvAffine | undefined)[] = new Array(256);
const commaInt8AffineCache: (FnvAffine | undefined)[] = new Array(256);

function getCommaIntAffine(v: number): FnvAffine {
  let aff = commaIntAffineCache[v];
  if (aff === undefined) {
    aff = makeAsciiAffine(',' + String(v));
    commaIntAffineCache[v] = aff;
  }
  return aff;
}

function getCommaInt4Affine(v: number): FnvAffine {
  let aff = commaInt4AffineCache[v];
  if (aff === undefined) {
    aff = repeatAffine(getCommaIntAffine(v), 4);
    commaInt4AffineCache[v] = aff;
  }
  return aff;
}

function getCommaInt8Affine(v: number): FnvAffine {
  let aff = commaInt8AffineCache[v];
  if (aff === undefined) {
    const a4 = getCommaInt4Affine(v);
    aff = composeAffine(a4, a4);
    commaInt8AffineCache[v] = aff;
  }
  return aff;
}

interface GridCacheEntry {
  readonly length: number;
  readonly s0: unknown;
  readonly s1: unknown;
  readonly s2: unknown;
  readonly s3: unknown;
  readonly s4: unknown;
  readonly s5: unknown;
  readonly s6: unknown;
  readonly s7: unknown;
  readonly s8: unknown;
  readonly fullAffine?: FnvAffine;
  readonly runVals?: Uint8Array;
  readonly runCounts?: Uint32Array;
  readonly totalPPow: number;
  readonly lowByteLut?: Int32Array;
  readonly lowByteValid?: Uint8Array;
  prefixInHash: number;
  prefixOutHash: number;
  hasPrefix: boolean;
}

const gridCache = new WeakMap<unknown[], GridCacheEntry>();

function hashIntArraySlow(hash: number, arr: readonly unknown[], sortedKeys: boolean): number {
  let h = Math.imul(hash ^ 91, FNV_PRIME); // '['
  for (let i = 0, len = arr.length; i < len; i++) {
    if (i > 0) h = Math.imul(h ^ 44, FNV_PRIME);
    const v = arr[i];
    if (typeof v === 'number' && (v | 0) === v && v >= 0 && v < 100) {
      if (v < 10) {
        h = Math.imul(h ^ (48 + v), FNV_PRIME);
      } else {
        const tens = (v * 0.1) | 0;
        h = Math.imul(h ^ (48 + tens), FNV_PRIME);
        h = Math.imul(h ^ (48 + v - tens * 10), FNV_PRIME);
      }
    } else if (v === undefined || typeof v === 'function' || typeof v === 'symbol') {
      h = hashString(h, 'null');
    } else {
      h = hashJsonValue(h, v, sortedKeys);
    }
  }
  return Math.imul(h ^ 93, FNV_PRIME); // ']'
}

function hashGridRunsSlice(
  hash: number, runVals: Uint8Array, runCounts: Uint32Array, start: number, end: number,
): number {
  let h = hash | 0;
  for (let r = start; r < end; r++) {
    const v = runVals[r];
    let cnt = r === 0 ? runCounts[0] - 1 : runCounts[r];
    if (cnt >= 8) {
      const aff8 = getCommaInt8Affine(v);
      const p8 = aff8.pPow;
      const lut8 = aff8.lut;
      while (cnt >= 8) {
        h = (Math.imul(h & ~255, p8) + lut8[h & 255]) | 0;
        cnt -= 8;
      }
    }
    if (cnt >= 4) {
      const aff4 = getCommaInt4Affine(v);
      h = (Math.imul(h & ~255, aff4.pPow) + aff4.lut[h & 255]) | 0;
      cnt -= 4;
    }
    if (cnt > 0) {
      if (v < 10) {
        const d0 = 48 + v;
        for (let j = 0; j < cnt; j++) {
          h = Math.imul(h ^ 44, FNV_PRIME);
          h = Math.imul(h ^ d0, FNV_PRIME);
        }
      } else if (v < 100) {
        const t = (v * 0.1) | 0;
        const d0 = 48 + t;
        const d1 = 48 + (v - t * 10);
        for (let j = 0; j < cnt; j++) {
          h = Math.imul(h ^ 44, FNV_PRIME);
          h = Math.imul(h ^ d0, FNV_PRIME);
          h = Math.imul(h ^ d1, FNV_PRIME);
        }
      } else {
        const q1 = (v * 0.01) | 0;
        const r1 = v - q1 * 100;
        const q2 = (r1 * 0.1) | 0;
        const d0 = 48 + q1;
        const d1 = 48 + q2;
        const d2 = 48 + (r1 - q2 * 10);
        for (let j = 0; j < cnt; j++) {
          h = Math.imul(h ^ 44, FNV_PRIME);
          h = Math.imul(h ^ d0, FNV_PRIME);
          h = Math.imul(h ^ d1, FNV_PRIME);
          h = Math.imul(h ^ d2, FNV_PRIME);
        }
      }
    }
  }
  return h;
}

function hashGridRuns(hash: number, runVals: Uint8Array, runCounts: Uint32Array): number {
  const nRuns = runVals.length;
  let h = Math.imul(hash ^ 91, FNV_PRIME); // '['
  const v0 = runVals[0];
  h = hashPosInt(h, v0);
  for (let base = 0; base < nRuns; base += 256) {
    const end = base + 256 < nRuns ? base + 256 : nRuns;
    h = hashGridRunsSlice(h, runVals, runCounts, base, end);
  }
  return Math.imul(h ^ 93, FNV_PRIME); // ']'
}

function buildGridCacheEntry(arr: readonly unknown[]): Omit<GridCacheEntry, 'prefixInHash' | 'prefixOutHash' | 'hasPrefix'> | undefined {
  const len = arr.length;
  const vFirst = arr[0];
  if (typeof vFirst !== 'number' || (vFirst | 0) !== vFirst || vFirst < 0 || vFirst >= 256) return undefined;
  let byteLen = 2 + (vFirst < 10 ? 1 : vFirst < 100 ? 2 : 3); // '[' + vFirst + ']'
  let runs = 1;
  let prev = vFirst;
  for (let i = 1; i < len; i++) {
    const v = arr[i];
    if (typeof v !== 'number' || (v | 0) !== v || v < 0 || v >= 256) return undefined;
    byteLen += v < 10 ? 2 : v < 100 ? 3 : 4; // ',' + digits
    if (v !== prev) {
      runs++;
      prev = v;
    }
  }

  const runVals = new Uint8Array(runs);
  const runCounts = new Uint32Array(runs);
  let ri = 0;
  let curVal = vFirst;
  let curCnt = 1;
  for (let i = 1; i < len; i++) {
    const v = arr[i] as number;
    if (v === curVal) {
      curCnt++;
    } else {
      runVals[ri] = curVal;
      runCounts[ri] = curCnt;
      ri++;
      curVal = v;
      curCnt = 1;
    }
  }
  runVals[ri] = curVal;
  runCounts[ri] = curCnt;

  const i3 = len >> 3;
  const i4 = len >> 2;
  const i5 = len >> 1;
  const i6 = (len * 3) >> 2;
  const i7 = len - 2;
  const i8 = len - 1;
  const totalPPow = powPrime(byteLen);

  // Low-run immutable grids (e.g. `landIds`, flat `elevation`) compile into
  // a single O(1) FnvAffine via binary exponentiation -> 2ns on every live tick.
  if (runs <= 128) {
    let aff = makeAsciiAffine('[' + String(runVals[0]));
    for (let r = 0; r < runs; r++) {
      const cnt = r === 0 ? runCounts[0] - 1 : runCounts[r];
      if (cnt > 0) {
        aff = composeAffine(aff, repeatAffine(getCommaIntAffine(runVals[r]), cnt));
      }
    }
    aff = composeAffine(aff, makeAsciiAffine(']'));
    return {
      length: len,
      s0: arr[0], s1: arr[1], s2: arr[2],
      s3: arr[i3], s4: arr[i4], s5: arr[i5],
      s6: arr[i6], s7: arr[i7], s8: arr[i8],
      fullAffine: aff,
      totalPPow,
    };
  }

  return {
    length: len,
    s0: arr[0], s1: arr[1], s2: arr[2],
    s3: arr[i3], s4: arr[i4], s5: arr[i5],
    s6: arr[i6], s7: arr[i7], s8: arr[i8],
    runVals,
    runCounts,
    totalPPow,
    lowByteLut: new Int32Array(256),
    lowByteValid: new Uint8Array(256),
  };
}

function hashGridArray(hash: number, arr: unknown[], sortedKeys: boolean): number {
  const len = arr.length;
  if (len < GRID_CACHE_MIN_LENGTH) {
    return hashIntArraySlow(hash, arr, sortedKeys);
  }
  const i3 = len >> 3;
  const i4 = len >> 2;
  const i5 = len >> 1;
  const i6 = (len * 3) >> 2;
  const i7 = len - 2;
  const i8 = len - 1;
  let cached = gridCache.get(arr);
  if (cached !== undefined && cached.length === len
    && cached.s0 === arr[0] && cached.s1 === arr[1] && cached.s2 === arr[2]
    && cached.s3 === arr[i3] && cached.s4 === arr[i4] && cached.s5 === arr[i5]
    && cached.s6 === arr[i6] && cached.s7 === arr[i7] && cached.s8 === arr[i8]) {
    if (cached.hasPrefix && cached.prefixInHash === hash) return cached.prefixOutHash;
  } else {
    const built = buildGridCacheEntry(arr);
    if (built === undefined) return hashIntArraySlow(hash, arr, sortedKeys);
    cached = {
      ...built,
      prefixInHash: 0,
      prefixOutHash: 0,
      hasPrefix: false,
    };
    gridCache.set(arr, cached);
  }

  let out: number;
  if (cached.fullAffine !== undefined) {
    out = (Math.imul(hash & ~255, cached.fullAffine.pPow) + cached.fullAffine.lut[hash & 255]) | 0;
  } else {
    const low = hash & 255;
    const valid = cached.lowByteValid!;
    const lut = cached.lowByteLut!;
    if (valid[low] !== 0) {
      out = (Math.imul(hash & ~255, cached.totalPPow) + lut[low]) | 0;
    } else {
      out = hashGridRuns(hash, cached.runVals!, cached.runCounts!);
      lut[low] = (out - Math.imul(hash & ~255, cached.totalPPow)) | 0;
      valid[low] = 1;
    }
  }
  cached.prefixInHash = hash;
  cached.prefixOutHash = out;
  cached.hasPrefix = true;
  return out;
}

// ---------------------------------------------------------------------------
// Monomorphic zero-deopt affine 32x/16x/4x bit-array FNV-1a hasher
// (32-bit all-0/all-1 fast skips + L1 16KB 4-bit LUT with V8 BCE-friendly for-loops)
// ---------------------------------------------------------------------------
let bitFailIndex = -1;
let bitFailHash = 0;

function hashBitArrayChunk16(hash: number, arr: readonly number[], start: number, end16: number): number {
  let h = hash | 0;
  for (let i = start; i < end16; i += 16) {
    const a0 = arr[i], a1 = arr[i + 1], a2 = arr[i + 2], a3 = arr[i + 3];
    const a4 = arr[i + 4], a5 = arr[i + 5], a6 = arr[i + 6], a7 = arr[i + 7];
    const b0 = arr[i + 8], b1 = arr[i + 9], b2 = arr[i + 10], b3 = arr[i + 11];
    const b4 = arr[i + 12], b5 = arr[i + 13], b6 = arr[i + 14], b7 = arr[i + 15];
    if (a0 === 0 && a1 === 0 && a2 === 0 && a3 === 0 && a4 === 0 && a5 === 0 && a6 === 0 && a7 === 0
      && b0 === 0 && b1 === 0 && b2 === 0 && b3 === 0 && b4 === 0 && b5 === 0 && b6 === 0 && b7 === 0) {
      h = (Math.imul(h & ~255, P32) + ZERO16_LUT[h & 255]) | 0;
      continue;
    }
    if (a0 === 1 && a1 === 1 && a2 === 1 && a3 === 1 && a4 === 1 && a5 === 1 && a6 === 1 && a7 === 1
      && b0 === 1 && b1 === 1 && b2 === 1 && b3 === 1 && b4 === 1 && b5 === 1 && b6 === 1 && b7 === 1) {
      h = (Math.imul(h & ~255, P32) + ONE16_LUT[h & 255]) | 0;
      continue;
    }
    if ((a0 !== 0 && a0 !== 1) || (a1 !== 0 && a1 !== 1) || (a2 !== 0 && a2 !== 1) || (a3 !== 0 && a3 !== 1)
      || (a4 !== 0 && a4 !== 1) || (a5 !== 0 && a5 !== 1) || (a6 !== 0 && a6 !== 1) || (a7 !== 0 && a7 !== 1)
      || (b0 !== 0 && b0 !== 1) || (b1 !== 0 && b1 !== 1) || (b2 !== 0 && b2 !== 1) || (b3 !== 0 && b3 !== 1)
      || (b4 !== 0 && b4 !== 1) || (b5 !== 0 && b5 !== 1) || (b6 !== 0 && b6 !== 1) || (b7 !== 0 && b7 !== 1)) {
      bitFailIndex = i;
      bitFailHash = h;
      return 0;
    }
    const p0 = a0 | (a1 << 1) | (a2 << 2) | (a3 << 3);
    h = (Math.imul(h & ~255, P8) + BIT4_LUT[(p0 << 8) | (h & 255)]) | 0;
    const p1 = a4 | (a5 << 1) | (a6 << 2) | (a7 << 3);
    h = (Math.imul(h & ~255, P8) + BIT4_LUT[(p1 << 8) | (h & 255)]) | 0;
    const p2 = b0 | (b1 << 1) | (b2 << 2) | (b3 << 3);
    h = (Math.imul(h & ~255, P8) + BIT4_LUT[(p2 << 8) | (h & 255)]) | 0;
    const p3 = b4 | (b5 << 1) | (b6 << 2) | (b7 << 3);
    h = (Math.imul(h & ~255, P8) + BIT4_LUT[(p3 << 8) | (h & 255)]) | 0;
  }
  return h;
}

function hashBitArraySlice32(hash: number, arr: readonly number[], start: number, end32: number): number {
  let h = hash | 0;
  for (let i = start; i < end32; i += 32) {
    if (arr[i] === 0 && arr[i + 1] === 0 && arr[i + 2] === 0 && arr[i + 3] === 0
      && arr[i + 4] === 0 && arr[i + 5] === 0 && arr[i + 6] === 0 && arr[i + 7] === 0
      && arr[i + 8] === 0 && arr[i + 9] === 0 && arr[i + 10] === 0 && arr[i + 11] === 0
      && arr[i + 12] === 0 && arr[i + 13] === 0 && arr[i + 14] === 0 && arr[i + 15] === 0
      && arr[i + 16] === 0 && arr[i + 17] === 0 && arr[i + 18] === 0 && arr[i + 19] === 0
      && arr[i + 20] === 0 && arr[i + 21] === 0 && arr[i + 22] === 0 && arr[i + 23] === 0
      && arr[i + 24] === 0 && arr[i + 25] === 0 && arr[i + 26] === 0 && arr[i + 27] === 0
      && arr[i + 28] === 0 && arr[i + 29] === 0 && arr[i + 30] === 0 && arr[i + 31] === 0) {
      h = (Math.imul(h & ~255, P64) + ZERO32_LUT[h & 255]) | 0;
      continue;
    }
    if (arr[i] === 1 && arr[i + 1] === 1 && arr[i + 2] === 1 && arr[i + 3] === 1
      && arr[i + 4] === 1 && arr[i + 5] === 1 && arr[i + 6] === 1 && arr[i + 7] === 1
      && arr[i + 8] === 1 && arr[i + 9] === 1 && arr[i + 10] === 1 && arr[i + 11] === 1
      && arr[i + 12] === 1 && arr[i + 13] === 1 && arr[i + 14] === 1 && arr[i + 15] === 1
      && arr[i + 16] === 1 && arr[i + 17] === 1 && arr[i + 18] === 1 && arr[i + 19] === 1
      && arr[i + 20] === 1 && arr[i + 21] === 1 && arr[i + 22] === 1 && arr[i + 23] === 1
      && arr[i + 24] === 1 && arr[i + 25] === 1 && arr[i + 26] === 1 && arr[i + 27] === 1
      && arr[i + 28] === 1 && arr[i + 29] === 1 && arr[i + 30] === 1 && arr[i + 31] === 1) {
      h = (Math.imul(h & ~255, P64) + ONE32_LUT[h & 255]) | 0;
      continue;
    }
    h = hashBitArrayChunk16(h, arr, i, i + 32);
    if (bitFailIndex !== -1) return 0;
  }
  return h;
}

function hashBitArrayChunk32(hash: number, arr: readonly number[], end32: number): number {
  let h = hash | 0;
  // Slice into 2048-element chunks so V8 compiles cleanly without OSR exit deopts.
  for (let base = 1; base < end32; base += 2048) {
    const stop = base + 2048 < end32 ? base + 2048 : end32;
    h = hashBitArraySlice32(h, arr, base, stop);
    if (bitFailIndex !== -1) return 0;
  }
  return h;
}

function hashBitArraySlowFrom(hash: number, arr: readonly unknown[], startIndex: number, sortedKeys: boolean): number {
  let h = hash | 0;
  for (let i = startIndex, len = arr.length; i < len; i++) {
    if (i > 0) h = Math.imul(h ^ 44, FNV_PRIME);
    const v = arr[i];
    if (v === 0 || v === 1) {
      h = Math.imul(h ^ (48 + v), FNV_PRIME);
    } else if (v === undefined || typeof v === 'function' || typeof v === 'symbol') {
      h = hashString(h, 'null');
    } else {
      h = hashJsonValue(h, v, sortedKeys);
    }
  }
  return Math.imul(h ^ 93, FNV_PRIME); // ']'
}

function hashBitArray(hash: number, arr: readonly unknown[], sortedKeys: boolean): number {
  let h = Math.imul(hash ^ 91, FNV_PRIME); // '['
  const len = arr.length;
  if (len === 0) return Math.imul(h ^ 93, FNV_PRIME);
  const v0 = arr[0];
  if (v0 !== 0 && v0 !== 1) return hashBitArraySlowFrom(h, arr, 0, sortedKeys);
  h = Math.imul(h ^ (48 + v0), FNV_PRIME);
  if (len > 1) {
    let pos = 1;
    const end32 = 1 + ((len - 1) & ~31);
    if (end32 > 1) {
      bitFailIndex = -1;
      h = hashBitArrayChunk32(h, arr as readonly number[], end32);
      if (bitFailIndex !== -1) {
        const idx = bitFailIndex;
        bitFailIndex = -1;
        return hashBitArraySlowFrom(bitFailHash, arr, idx, sortedKeys);
      }
      pos = end32;
    }
    const end16 = 1 + ((len - 1) & ~15);
    if (end16 > pos) {
      bitFailIndex = -1;
      h = hashBitArrayChunk16(h, arr as readonly number[], pos, end16);
      if (bitFailIndex !== -1) {
        const idx = bitFailIndex;
        bitFailIndex = -1;
        return hashBitArraySlowFrom(bitFailHash, arr, idx, sortedKeys);
      }
      pos = end16;
    }
    for (let i = pos; i < len; i++) {
      const v = arr[i];
      if (v !== 0 && v !== 1) return hashBitArraySlowFrom(h, arr, i, sortedKeys);
      h = Math.imul(h ^ 44, FNV_PRIME);
      h = Math.imul(h ^ (48 + v), FNV_PRIME);
    }
  }
  return Math.imul(h ^ 93, FNV_PRIME); // ']'
}

// ---------------------------------------------------------------------------
// Zero-allocation direct affine hashers for Gaia resource entities & fog memory (#443)
//
// Eliminates per-entity NodeSlot / RememberedSlot heap caches (22,600+ objects
// on 5-seat Black Forest -> zero cold spike, zero GC pressure, zero L2/L3 cache
// misses) while verifying exact own enumerable key order & plain prototypes.
// ---------------------------------------------------------------------------
function selectStaticNodeTemplate(
  amount: number, hp: number, maxHp: number, radius: number, resourceKind: string, node: string,
): StaticNodeAffine | undefined {
  if (hp !== 1 || maxHp !== 1 || radius !== 0.5) return undefined;
  if (node === 'tree' && amount === 100 && resourceKind === 'wood') return NODE_TPL_TREE_100;
  if (node === 'gold' && amount === 800 && resourceKind === 'gold') return NODE_TPL_GOLD_800;
  if (node === 'stone' && amount === 350 && resourceKind === 'stone') return NODE_TPL_STONE_350;
  if (node === 'berries' && amount === 125 && resourceKind === 'food') return NODE_TPL_BERRIES_125;
  if (node === 'shore-fish' && amount === 200 && resourceKind === 'food') return NODE_TPL_FISH_200;
  return undefined;
}

function hashStaticNodeSorted(
  hash: number, tpl: StaticNodeAffine, id: number, px: number, py: number, comma: boolean,
): number {
  const s1 = comma ? tpl.s1Comma : tpl.s1;
  const s2 = tpl.s2;
  let h = (Math.imul(hash & ~255, s1.pPow) + s1.lut[hash & 255]) | 0;
  h = hashPosInt(h, id);
  h = (Math.imul(h & ~255, s2.pPow) + s2.lut[h & 255]) | 0;
  if (px >= 0 && px < 2147483647 && py >= 0 && py < 2147483647) {
    const ix = px | 0;
    const iy = py | 0;
    if (px - ix === 0.5 && py - iy === 0.5) {
      const s3h = tpl.s3Half;
      h = hashPosInt(h, ix);
      h = (Math.imul(h & ~255, AFF_DOT5_COMMA_Y.pPow) + AFF_DOT5_COMMA_Y.lut[h & 255]) | 0;
      h = hashPosInt(h, iy);
      return (Math.imul(h & ~255, s3h.pPow) + s3h.lut[h & 255]) | 0;
    }
  }
  const s3 = tpl.s3;
  h = hashJsonNumber(h, px);
  h = (Math.imul(h & ~255, AFF_COMMA_Y.pPow) + AFF_COMMA_Y.lut[h & 255]) | 0;
  h = hashJsonNumber(h, py);
  return (Math.imul(h & ~255, s3.pPow) + s3.lut[h & 255]) | 0;
}

function hashStaticNodeRaw(
  hash: number, tpl: StaticNodeAffine, id: number, px: number, py: number, comma: boolean,
): number {
  const open = comma ? AFF_RAW_ID_COMMA : AFF_RAW_ID;
  let h = (Math.imul(hash & ~255, open.pPow) + open.lut[hash & 255]) | 0;
  h = hashPosInt(h, id);
  h = (Math.imul(h & ~255, AFF_RAW_RES_POS.pPow) + AFF_RAW_RES_POS.lut[h & 255]) | 0;
  if (px >= 0 && px < 2147483647 && py >= 0 && py < 2147483647) {
    const ix = px | 0;
    const iy = py | 0;
    if (px - ix === 0.5 && py - iy === 0.5) {
      const r3h = tpl.r3Half;
      h = hashPosInt(h, ix);
      h = (Math.imul(h & ~255, AFF_DOT5_COMMA_Y.pPow) + AFF_DOT5_COMMA_Y.lut[h & 255]) | 0;
      h = hashPosInt(h, iy);
      return (Math.imul(h & ~255, r3h.pPow) + r3h.lut[h & 255]) | 0;
    }
  }
  const r3 = tpl.r3;
  h = hashJsonNumber(h, px);
  h = (Math.imul(h & ~255, AFF_COMMA_Y.pPow) + AFF_COMMA_Y.lut[h & 255]) | 0;
  h = hashJsonNumber(h, py);
  return (Math.imul(h & ~255, r3.pPow) + r3.lut[h & 255]) | 0;
}

function hashGenericNodeSorted(
  hash: number,
  id: number, amount: number, hp: number, maxHp: number, radius: number,
  resourceKind: string, node: string, px: number, py: number, comma: boolean,
): number {
  const s0 = comma ? AFF_GEN_NODE_S0_COMMA : AFF_GEN_NODE_S0;
  let h = (Math.imul(hash & ~255, s0.pPow) + s0.lut[hash & 255]) | 0;
  h = hashJsonNumber(h, amount);
  h = (Math.imul(h & ~255, AFF_GEN_NODE_S1.pPow) + AFF_GEN_NODE_S1.lut[h & 255]) | 0;
  h = hashJsonNumber(h, hp);
  h = (Math.imul(h & ~255, AFF_GEN_NODE_S2.pPow) + AFF_GEN_NODE_S2.lut[h & 255]) | 0;
  h = hashPosInt(h, id);
  h = (Math.imul(h & ~255, AFF_GEN_NODE_S3.pPow) + AFF_GEN_NODE_S3.lut[h & 255]) | 0;
  h = hashJsonNumber(h, maxHp);
  h = (Math.imul(h & ~255, AFF_GEN_NODE_S4.pPow) + AFF_GEN_NODE_S4.lut[h & 255]) | 0;
  h = hashJsonString(h, node);
  h = (Math.imul(h & ~255, AFF_GEN_NODE_S5.pPow) + AFF_GEN_NODE_S5.lut[h & 255]) | 0;
  if (px >= 0 && px < 2147483647 && py >= 0 && py < 2147483647) {
    const ix = px | 0;
    const iy = py | 0;
    if (px - ix === 0.5 && py - iy === 0.5) {
      h = hashPosInt(h, ix);
      h = (Math.imul(h & ~255, AFF_DOT5_COMMA_Y.pPow) + AFF_DOT5_COMMA_Y.lut[h & 255]) | 0;
      h = hashPosInt(h, iy);
      h = (Math.imul(h & ~255, AFF_GEN_NODE_S6_HALF.pPow) + AFF_GEN_NODE_S6_HALF.lut[h & 255]) | 0;
    } else {
      h = hashJsonNumber(h, px);
      h = (Math.imul(h & ~255, AFF_COMMA_Y.pPow) + AFF_COMMA_Y.lut[h & 255]) | 0;
      h = hashJsonNumber(h, py);
      h = (Math.imul(h & ~255, AFF_GEN_NODE_S6.pPow) + AFF_GEN_NODE_S6.lut[h & 255]) | 0;
    }
  } else {
    h = hashJsonNumber(h, px);
    h = (Math.imul(h & ~255, AFF_COMMA_Y.pPow) + AFF_COMMA_Y.lut[h & 255]) | 0;
    h = hashJsonNumber(h, py);
    h = (Math.imul(h & ~255, AFF_GEN_NODE_S6.pPow) + AFF_GEN_NODE_S6.lut[h & 255]) | 0;
  }
  h = hashJsonNumber(h, radius);
  h = (Math.imul(h & ~255, AFF_GEN_NODE_S7.pPow) + AFF_GEN_NODE_S7.lut[h & 255]) | 0;
  h = hashJsonString(h, resourceKind);
  return Math.imul(h ^ 125, FNV_PRIME);
}

function hashGenericNodeRaw(
  hash: number,
  id: number, amount: number, hp: number, maxHp: number, radius: number,
  resourceKind: string, node: string, px: number, py: number, comma: boolean,
): number {
  const open = comma ? AFF_RAW_ID_COMMA : AFF_RAW_ID;
  let h = (Math.imul(hash & ~255, open.pPow) + open.lut[hash & 255]) | 0;
  h = hashPosInt(h, id);
  h = (Math.imul(h & ~255, AFF_RAW_RES_POS.pPow) + AFF_RAW_RES_POS.lut[h & 255]) | 0;
  if (px >= 0 && px < 2147483647 && py >= 0 && py < 2147483647) {
    const ix = px | 0;
    const iy = py | 0;
    if (px - ix === 0.5 && py - iy === 0.5) {
      h = hashPosInt(h, ix);
      h = (Math.imul(h & ~255, AFF_DOT5_COMMA_Y.pPow) + AFF_DOT5_COMMA_Y.lut[h & 255]) | 0;
      h = hashPosInt(h, iy);
      h = (Math.imul(h & ~255, AFF_GEN_NODE_R1_HALF.pPow) + AFF_GEN_NODE_R1_HALF.lut[h & 255]) | 0;
    } else {
      h = hashJsonNumber(h, px);
      h = (Math.imul(h & ~255, AFF_COMMA_Y.pPow) + AFF_COMMA_Y.lut[h & 255]) | 0;
      h = hashJsonNumber(h, py);
      h = (Math.imul(h & ~255, AFF_GEN_NODE_R1.pPow) + AFF_GEN_NODE_R1.lut[h & 255]) | 0;
    }
  } else {
    h = hashJsonNumber(h, px);
    h = (Math.imul(h & ~255, AFF_COMMA_Y.pPow) + AFF_COMMA_Y.lut[h & 255]) | 0;
    h = hashJsonNumber(h, py);
    h = (Math.imul(h & ~255, AFF_GEN_NODE_R1.pPow) + AFF_GEN_NODE_R1.lut[h & 255]) | 0;
  }
  h = hashJsonNumber(h, hp);
  h = (Math.imul(h & ~255, AFF_GEN_NODE_R2.pPow) + AFF_GEN_NODE_R2.lut[h & 255]) | 0;
  h = hashJsonNumber(h, maxHp);
  h = (Math.imul(h & ~255, AFF_GEN_NODE_R3.pPow) + AFF_GEN_NODE_R3.lut[h & 255]) | 0;
  h = hashJsonNumber(h, radius);
  h = (Math.imul(h & ~255, AFF_GEN_NODE_R4.pPow) + AFF_GEN_NODE_R4.lut[h & 255]) | 0;
  h = hashJsonString(h, resourceKind);
  h = (Math.imul(h & ~255, AFF_GEN_NODE_R5.pPow) + AFF_GEN_NODE_R5.lut[h & 255]) | 0;
  h = hashJsonNumber(h, amount);
  h = (Math.imul(h & ~255, AFF_GEN_NODE_R6.pPow) + AFF_GEN_NODE_R6.lut[h & 255]) | 0;
  h = hashJsonString(h, node);
  return Math.imul(h ^ 125, FNV_PRIME);
}

function selectStaticMemTemplate(
  amount: number, hp: number, maxHp: number, resource: string, node: string,
): StaticMemAffine | undefined {
  if (hp !== 1 || maxHp !== 1) return undefined;
  if (node === 'tree' && amount === 100 && resource === 'wood') return MEM_TPL_TREE_100;
  if (node === 'gold' && amount === 800 && resource === 'gold') return MEM_TPL_GOLD_800;
  if (node === 'stone' && amount === 350 && resource === 'stone') return MEM_TPL_STONE_350;
  if (node === 'berries' && amount === 125 && resource === 'food') return MEM_TPL_BERRIES_125;
  if (node === 'shore-fish' && amount === 200 && resource === 'food') return MEM_TPL_FISH_200;
  return undefined;
}

function hashStaticMemSorted(
  hash: number, mk: string, tpl: StaticMemAffine, id: number, lsa: number, px: number, py: number,
): number {
  const s1 = tpl.s1, s2 = tpl.s2, s3 = tpl.s3;
  let h = Math.imul(hash ^ 34, FNV_PRIME); // '"'
  h = hashString(h, mk);
  h = (Math.imul(h & ~255, s1.pPow) + s1.lut[h & 255]) | 0;
  h = hashPosInt(h, id);
  h = (Math.imul(h & ~255, s2.pPow) + s2.lut[h & 255]) | 0;
  h = (lsa | 0) === lsa && lsa >= 0 ? hashPosInt(h, lsa) : hashJsonNumber(h, lsa);
  h = (Math.imul(h & ~255, s3.pPow) + s3.lut[h & 255]) | 0;
  if (px >= 0 && px < 2147483647 && py >= 0 && py < 2147483647) {
    const ix = px | 0;
    const iy = py | 0;
    if (px - ix === 0.5 && py - iy === 0.5) {
      h = hashPosInt(h, ix);
      h = (Math.imul(h & ~255, AFF_DOT5_COMMA_Y.pPow) + AFF_DOT5_COMMA_Y.lut[h & 255]) | 0;
      h = hashPosInt(h, iy);
      return (Math.imul(h & ~255, AFF_DOT5_CLOSE.pPow) + AFF_DOT5_CLOSE.lut[h & 255]) | 0;
    }
  }
  h = hashJsonNumber(h, px);
  h = (Math.imul(h & ~255, AFF_COMMA_Y.pPow) + AFF_COMMA_Y.lut[h & 255]) | 0;
  h = hashJsonNumber(h, py);
  return Math.imul(h ^ 125, FNV_PRIME);
}

function hashStaticMemRaw(
  hash: number, mk: string, tpl: StaticMemAffine, id: number, lsa: number, px: number, py: number,
): number {
  const r2 = tpl.r2, r4 = tpl.r4;
  let h = Math.imul(hash ^ 34, FNV_PRIME); // '"'
  h = hashString(h, mk);
  h = (Math.imul(h & ~255, AFF_MEM_RAW_ID.pPow) + AFF_MEM_RAW_ID.lut[h & 255]) | 0;
  h = hashPosInt(h, id);
  h = (Math.imul(h & ~255, r2.pPow) + r2.lut[h & 255]) | 0;
  if (px >= 0 && px < 2147483647 && py >= 0 && py < 2147483647) {
    const ix = px | 0;
    const iy = py | 0;
    if (px - ix === 0.5 && py - iy === 0.5) {
      const r3h = tpl.r3Half;
      h = hashPosInt(h, ix);
      h = (Math.imul(h & ~255, AFF_DOT5_COMMA_Y.pPow) + AFF_DOT5_COMMA_Y.lut[h & 255]) | 0;
      h = hashPosInt(h, iy);
      h = (Math.imul(h & ~255, r3h.pPow) + r3h.lut[h & 255]) | 0;
    } else {
      const r3 = tpl.r3;
      h = hashJsonNumber(h, px);
      h = (Math.imul(h & ~255, AFF_COMMA_Y.pPow) + AFF_COMMA_Y.lut[h & 255]) | 0;
      h = hashJsonNumber(h, py);
      h = (Math.imul(h & ~255, r3.pPow) + r3.lut[h & 255]) | 0;
    }
  } else {
    const r3 = tpl.r3;
    h = hashJsonNumber(h, px);
    h = (Math.imul(h & ~255, AFF_COMMA_Y.pPow) + AFF_COMMA_Y.lut[h & 255]) | 0;
    h = hashJsonNumber(h, py);
    h = (Math.imul(h & ~255, r3.pPow) + r3.lut[h & 255]) | 0;
  }
  h = (lsa | 0) === lsa && lsa >= 0 ? hashPosInt(h, lsa) : hashJsonNumber(h, lsa);
  return (Math.imul(h & ~255, r4.pPow) + r4.lut[h & 255]) | 0;
}

function hashGenericMemSorted(
  hash: number, mk: string,
  id: number, amount: number, hp: number, maxHp: number, lsa: number,
  resource: string, node: string, px: number, py: number,
): number {
  let h = Math.imul(hash ^ 34, FNV_PRIME); // '"'
  h = hashString(h, mk);
  h = (Math.imul(h & ~255, AFF_GEN_MEM_S0.pPow) + AFF_GEN_MEM_S0.lut[h & 255]) | 0;
  h = hashJsonNumber(h, amount);
  h = (Math.imul(h & ~255, AFF_GEN_NODE_S1.pPow) + AFF_GEN_NODE_S1.lut[h & 255]) | 0;
  h = hashJsonNumber(h, hp);
  h = (Math.imul(h & ~255, AFF_GEN_NODE_S2.pPow) + AFF_GEN_NODE_S2.lut[h & 255]) | 0;
  h = hashPosInt(h, id);
  h = (Math.imul(h & ~255, AFF_GEN_MEM_S3.pPow) + AFF_GEN_MEM_S3.lut[h & 255]) | 0;
  h = (lsa | 0) === lsa && lsa >= 0 ? hashPosInt(h, lsa) : hashJsonNumber(h, lsa);
  h = (Math.imul(h & ~255, AFF_GEN_NODE_R2.pPow) + AFF_GEN_NODE_R2.lut[h & 255]) | 0;
  h = hashJsonNumber(h, maxHp);
  h = (Math.imul(h & ~255, AFF_GEN_NODE_S4.pPow) + AFF_GEN_NODE_S4.lut[h & 255]) | 0;
  h = hashJsonString(h, node);
  h = (Math.imul(h & ~255, AFF_GEN_MEM_S5.pPow) + AFF_GEN_MEM_S5.lut[h & 255]) | 0;
  h = hashJsonString(h, resource);
  h = (Math.imul(h & ~255, AFF_GEN_MEM_S6.pPow) + AFF_GEN_MEM_S6.lut[h & 255]) | 0;
  if (px >= 0 && px < 2147483647 && py >= 0 && py < 2147483647) {
    const ix = px | 0;
    const iy = py | 0;
    if (px - ix === 0.5 && py - iy === 0.5) {
      h = hashPosInt(h, ix);
      h = (Math.imul(h & ~255, AFF_DOT5_COMMA_Y.pPow) + AFF_DOT5_COMMA_Y.lut[h & 255]) | 0;
      h = hashPosInt(h, iy);
      return (Math.imul(h & ~255, AFF_DOT5_CLOSE.pPow) + AFF_DOT5_CLOSE.lut[h & 255]) | 0;
    }
  }
  h = hashJsonNumber(h, px);
  h = (Math.imul(h & ~255, AFF_COMMA_Y.pPow) + AFF_COMMA_Y.lut[h & 255]) | 0;
  h = hashJsonNumber(h, py);
  return Math.imul(h ^ 125, FNV_PRIME);
}

function hashGenericMemRaw(
  hash: number, mk: string,
  id: number, amount: number, hp: number, maxHp: number, lsa: number,
  resource: string, node: string, px: number, py: number,
): number {
  let h = Math.imul(hash ^ 34, FNV_PRIME); // '"'
  h = hashString(h, mk);
  h = (Math.imul(h & ~255, AFF_MEM_RAW_ID.pPow) + AFF_MEM_RAW_ID.lut[h & 255]) | 0;
  h = hashPosInt(h, id);
  h = (Math.imul(h & ~255, AFF_GEN_MEM_R2.pPow) + AFF_GEN_MEM_R2.lut[h & 255]) | 0;
  if (px >= 0 && px < 2147483647 && py >= 0 && py < 2147483647) {
    const ix = px | 0;
    const iy = py | 0;
    if (px - ix === 0.5 && py - iy === 0.5) {
      h = hashPosInt(h, ix);
      h = (Math.imul(h & ~255, AFF_DOT5_COMMA_Y.pPow) + AFF_DOT5_COMMA_Y.lut[h & 255]) | 0;
      h = hashPosInt(h, iy);
      h = (Math.imul(h & ~255, AFF_GEN_MEM_R3_HALF.pPow) + AFF_GEN_MEM_R3_HALF.lut[h & 255]) | 0;
    } else {
      h = hashJsonNumber(h, px);
      h = (Math.imul(h & ~255, AFF_COMMA_Y.pPow) + AFF_COMMA_Y.lut[h & 255]) | 0;
      h = hashJsonNumber(h, py);
      h = (Math.imul(h & ~255, AFF_GEN_MEM_R3.pPow) + AFF_GEN_MEM_R3.lut[h & 255]) | 0;
    }
  } else {
    h = hashJsonNumber(h, px);
    h = (Math.imul(h & ~255, AFF_COMMA_Y.pPow) + AFF_COMMA_Y.lut[h & 255]) | 0;
    h = hashJsonNumber(h, py);
    h = (Math.imul(h & ~255, AFF_GEN_MEM_R3.pPow) + AFF_GEN_MEM_R3.lut[h & 255]) | 0;
  }
  h = hashJsonNumber(h, hp);
  h = (Math.imul(h & ~255, AFF_GEN_NODE_R2.pPow) + AFF_GEN_NODE_R2.lut[h & 255]) | 0;
  h = hashJsonNumber(h, maxHp);
  h = (Math.imul(h & ~255, AFF_GEN_MEM_R4.pPow) + AFF_GEN_MEM_R4.lut[h & 255]) | 0;
  h = (lsa | 0) === lsa && lsa >= 0 ? hashPosInt(h, lsa) : hashJsonNumber(h, lsa);
  h = (Math.imul(h & ~255, AFF_GEN_MEM_R5.pPow) + AFF_GEN_MEM_R5.lut[h & 255]) | 0;
  h = hashJsonString(h, resource);
  h = (Math.imul(h & ~255, AFF_GEN_NODE_R6.pPow) + AFF_GEN_NODE_R6.lut[h & 255]) | 0;
  h = hashJsonString(h, node);
  h = (Math.imul(h & ~255, AFF_GEN_NODE_R5.pPow) + AFF_GEN_NODE_R5.lut[h & 255]) | 0;
  h = hashJsonNumber(h, amount);
  return Math.imul(h ^ 125, FNV_PRIME);
}

// ---------------------------------------------------------------------------
// Dedicated section hashers (separate small functions -> zero V8 OSR bailouts)
// ---------------------------------------------------------------------------
function checkNodeKeysRawOrder(e: object, pos: object, ord: object): boolean {
  let kc = 0;
  for (const k in e) {
    if (k !== NODE_KEYS[kc]) return false;
    kc++;
  }
  if (kc !== 12) return false;
  let pc = 0;
  for (const k in pos) {
    if (pc === 0 ? k !== 'x' : pc === 1 ? k !== 'y' : true) return false;
    pc++;
  }
  if (pc !== 2) return false;
  let oc = 0;
  for (const k in ord) {
    if (k !== 'kind' || oc > 0) return false;
    oc++;
  }
  return oc === 1;
}

function checkMemGaiaKeysRawOrder(rec: object): boolean {
  let kc = 0;
  for (const k in rec) {
    if (k !== CANONICAL_MEM_GAIA_KEYS[kc]) return false;
    kc++;
  }
  return kc === 11;
}

function hashNonTreeEntitySorted(
  hash: number, item: unknown, comma: boolean, protoClean: boolean,
): number {
  let h = hash | 0;
  if (protoClean && item !== null && typeof item === 'object') {
    const e = item as Entity;
    if (e.kind === 'resource' && e.owner === 0 && e.activity === 'idle') {
      const id = e.id;
      const pos = e.position;
      const ord = e.order;
      const hp = e.hp;
      const maxHp = e.maxHp;
      const radius = e.radius;
      const amount = e.amount;
      const resourceKind = e.resourceKind;
      const node = e.node;
      const objProto = Object.prototype;
      if (typeof id === 'number' && (id | 0) === id && id >= 0
        && typeof hp === 'number' && typeof maxHp === 'number'
        && typeof radius === 'number' && typeof amount === 'number'
        && typeof resourceKind === 'string' && typeof node === 'string'
        && pos !== null && typeof pos === 'object'
        && ord !== null && typeof ord === 'object' && ord.kind === 'idle'
        && typeof pos.x === 'number' && typeof pos.y === 'number'
        && Object.getPrototypeOf(e) === objProto
        && Object.getPrototypeOf(pos) === objProto
        && Object.getPrototypeOf(ord) === objProto
        && (e as { toJSON?: unknown }).toJSON === undefined
        && (pos as { toJSON?: unknown }).toJSON === undefined
        && (ord as { toJSON?: unknown }).toJSON === undefined
        && checkNodeKeysRawOrder(e, pos, ord)) {
        const tpl = selectStaticNodeTemplate(amount, hp, maxHp, radius, resourceKind, node);
        if (tpl !== undefined) return hashStaticNodeSorted(h, tpl, id, pos.x, pos.y, comma);
        return hashGenericNodeSorted(h, id, amount, hp, maxHp, radius, resourceKind, node, pos.x, pos.y, comma);
      }
    }
    if (comma) h = Math.imul(h ^ 44, FNV_PRIME);
    return hashJsonValue(h, item, true);
  }
  if (comma) h = Math.imul(h ^ 44, FNV_PRIME);
  if (item === undefined || typeof item === 'function' || typeof item === 'symbol') {
    return hashString(h, 'null');
  }
  return hashJsonValue(h, item, true);
}

function hashEntitiesSliceSorted(
  hash: number,
  val: readonly unknown[],
  start: number,
  end: number,
  protoClean: boolean,
): number {
  let h = hash | 0;
  const objProto = OBJ_PROTO;
  for (let i = start; i < end; i++) {
    const item = val[i];
    if (protoClean && item !== null && typeof item === 'object') {
      const e = item as Entity;
      if (e.node === 'tree' && e.amount === 100 && e.kind === 'resource' && e.owner === 0 && e.hp === 1 && e.maxHp === 1
        && e.radius === 0.5 && e.activity === 'idle' && e.resourceKind === 'wood') {
        const id = e.id;
        const pos = e.position;
        const ord = e.order;
        if (typeof id === 'number' && (id | 0) === id && id >= 0
          && pos !== null && typeof pos === 'object'
          && ord !== null && typeof ord === 'object' && ord.kind === 'idle'
          && (e as unknown as { __proto__?: unknown }).__proto__ === objProto
          && (pos as unknown as { __proto__?: unknown }).__proto__ === objProto
          && (ord as unknown as { __proto__?: unknown }).__proto__ === objProto
          && (e as { toJSON?: unknown }).toJSON === undefined
          && (pos as { toJSON?: unknown }).toJSON === undefined
          && (ord as { toJSON?: unknown }).toJSON === undefined) {
          const px = pos.x;
          const py = pos.y;
          if (typeof px === 'number' && typeof py === 'number' && checkNodeKeysRawOrder(e, pos, ord)) {
            h = (Math.imul(h & ~255, TREE_S1C_P) + TREE_S1C_LUT[h & 255]) | 0;
            h = hashPosInt(h, id);
            h = (Math.imul(h & ~255, TREE_S2_P) + TREE_S2_LUT[h & 255]) | 0;
            if (px >= 0 && px < 1000 && py >= 0 && py < 1000) {
              const ix = px | 0;
              const iy = py | 0;
              if (px - ix === 0.5 && py - iy === 0.5) {
                const p1 = DIG1000[ix];
                h = Math.imul(h ^ (p1 & 255), FNV_PRIME);
                if (p1 > 255) {
                  h = Math.imul(h ^ ((p1 >>> 8) & 255), FNV_PRIME);
                  if (p1 > 65535) h = Math.imul(h ^ (p1 >>> 16), FNV_PRIME);
                }
                h = (Math.imul(h & ~255, DOT5_CY_P) + DOT5_CY_LUT[h & 255]) | 0;
                const p2 = DIG1000[iy];
                h = Math.imul(h ^ (p2 & 255), FNV_PRIME);
                if (p2 > 255) {
                  h = Math.imul(h ^ ((p2 >>> 8) & 255), FNV_PRIME);
                  if (p2 > 65535) h = Math.imul(h ^ (p2 >>> 16), FNV_PRIME);
                }
                h = (Math.imul(h & ~255, TREE_S3H_P) + TREE_S3H_LUT[h & 255]) | 0;
                continue;
              }
            }
            h = hashJsonNumber(h, px);
            h = (Math.imul(h & ~255, COMMA_Y_P) + COMMA_Y_LUT[h & 255]) | 0;
            h = hashJsonNumber(h, py);
            h = (Math.imul(h & ~255, TREE_S3_P) + TREE_S3_LUT[h & 255]) | 0;
            continue;
          }
        }
      }
    }
    h = hashNonTreeEntitySorted(h, item, true, protoClean);
  }
  return h;
}

function hashEntitiesArraySorted(
  hash: number,
  val: readonly unknown[],
  protoClean: boolean,
): number {
  let h = hashString(hash, '"entities":[');
  const n = val.length;
  if (n > 0) {
    // Handle index 0 once so every slice element (i >= 1) always emits a leading comma without branching.
    h = hashNonTreeEntitySorted(h, val[0], false, protoClean);
    // Slice into 512-entity batches so V8 TurboFan compiles the full slice without OSR exit deopts.
    for (let base = 1; base < n; base += 512) {
      const end = base + 512 < n ? base + 512 : n;
      h = hashEntitiesSliceSorted(h, val, base, end, protoClean);
    }
  }
  return Math.imul(h ^ 93, FNV_PRIME); // ']'
}

function hashEntitiesArrayRaw(
  hash: number,
  val: readonly unknown[],
  protoClean: boolean,
): number {
  let h = hashString(hash, '"entities":[');
  const objProto = Object.prototype;
  for (let i = 0, n = val.length; i < n; i++) {
    const item = val[i];
    if (protoClean && item !== null && typeof item === 'object') {
      const e = item as Entity;
      if (e.kind === 'resource' && e.owner === 0 && e.activity === 'idle') {
        const id = e.id;
        const pos = e.position;
        const ord = e.order;
        const hp = e.hp;
        const maxHp = e.maxHp;
        const radius = e.radius;
        const amount = e.amount;
        const resourceKind = e.resourceKind;
        const node = e.node;
        if (typeof id === 'number' && (id | 0) === id && id >= 0
          && typeof hp === 'number' && typeof maxHp === 'number'
          && typeof radius === 'number' && typeof amount === 'number'
          && typeof resourceKind === 'string' && typeof node === 'string'
          && pos !== null && typeof pos === 'object'
          && ord !== null && typeof ord === 'object' && ord.kind === 'idle'
          && typeof pos.x === 'number' && typeof pos.y === 'number'
          && Object.getPrototypeOf(e) === objProto
          && Object.getPrototypeOf(pos) === objProto
          && Object.getPrototypeOf(ord) === objProto
          && (e as { toJSON?: unknown }).toJSON === undefined
          && (pos as { toJSON?: unknown }).toJSON === undefined
          && (ord as { toJSON?: unknown }).toJSON === undefined
          && checkNodeKeysRawOrder(e, pos, ord)) {
          const tpl = selectStaticNodeTemplate(amount, hp, maxHp, radius, resourceKind, node);
          if (tpl !== undefined) {
            h = hashStaticNodeRaw(h, tpl, id, pos.x, pos.y, i > 0);
            continue;
          }
          h = hashGenericNodeRaw(h, id, amount, hp, maxHp, radius, resourceKind, node, pos.x, pos.y, i > 0);
          continue;
        }
      }
      if (i > 0) h = Math.imul(h ^ 44, FNV_PRIME);
      h = hashJsonValue(h, item, false);
    } else {
      if (i > 0) h = Math.imul(h ^ 44, FNV_PRIME);
      if (item === undefined || typeof item === 'function' || typeof item === 'symbol') {
        h = hashString(h, 'null');
      } else {
        h = hashJsonValue(h, item, false);
      }
    }
  }
  return Math.imul(h ^ 93, FNV_PRIME); // ']'
}

function checkMemBldgKeysRawOrder(rec: object): boolean {
  let kc = 0;
  for (const k in rec) {
    if (k !== CANONICAL_MEM_BLDG_KEYS[kc]) return false;
    kc++;
  }
  return kc === 8;
}

function checkMemFarmKeysRawOrder(rec: object): boolean {
  let kc = 0;
  for (const k in rec) {
    if (k !== CANONICAL_MEM_FARM_KEYS[kc]) return false;
    kc++;
  }
  return kc === 10;
}

function hashNonTreeMemorySorted(
  hash: number, mk: string, mval: unknown, allIndexKeys: boolean, protoClean: boolean,
): number {
  let h = hash | 0;
  if (protoClean && allIndexKeys && mval !== null && typeof mval === 'object') {
    const rec = mval as Record<string, unknown>;
    const kind = rec.kind;
    if (kind === 'resource' && rec.owner === 0) {
      const id = rec.id;
      const x = rec.x;
      const y = rec.y;
      const hp = rec.hp;
      const maxHp = rec.maxHp;
      const lsa = rec.lastSeenAt;
      const resource = rec.resource;
      const node = rec.node;
      const amount = rec.amount;
      if (typeof id === 'number' && (id | 0) === id && id >= 0
        && typeof x === 'number' && typeof y === 'number'
        && typeof hp === 'number' && typeof maxHp === 'number'
        && typeof lsa === 'number' && typeof amount === 'number'
        && typeof resource === 'string' && typeof node === 'string'
        && (rec as { __proto__?: unknown }).__proto__ === OBJ_PROTO
        && rec.toJSON === undefined
        && checkMemGaiaKeysRawOrder(rec)) {
        const tpl = selectStaticMemTemplate(amount, hp, maxHp, resource, node);
        if (tpl !== undefined) return hashStaticMemSorted(h, mk, tpl, id, lsa, x, y);
        return hashGenericMemSorted(h, mk, id, amount, hp, maxHp, lsa, resource, node, x, y);
      }
    } else if (typeof kind === 'string') {
      const id = rec.id;
      const owner = rec.owner;
      const x = rec.x;
      const y = rec.y;
      const hp = rec.hp;
      const maxHp = rec.maxHp;
      const lsa = rec.lastSeenAt;
      if (typeof id === 'number' && (id | 0) === id && id >= 0
        && typeof owner === 'number' && typeof x === 'number' && typeof y === 'number'
        && typeof hp === 'number' && typeof maxHp === 'number' && typeof lsa === 'number'
        && (rec as { __proto__?: unknown }).__proto__ === OBJ_PROTO
        && rec.toJSON === undefined) {
        const amount = rec.amount;
        if (amount === undefined) {
          if (checkMemBldgKeysRawOrder(rec)) {
            h = Math.imul(h ^ 34, FNV_PRIME);
            h = hashString(h, mk);
            h = (Math.imul(h & ~255, AFF_MEM_BLDG_S0.pPow) + AFF_MEM_BLDG_S0.lut[h & 255]) | 0;
            h = hashJsonNumber(h, hp);
            h = (Math.imul(h & ~255, AFF_MEM_BLDG_S1.pPow) + AFF_MEM_BLDG_S1.lut[h & 255]) | 0;
            h = hashPosInt(h, id);
            h = (Math.imul(h & ~255, AFF_MEM_BLDG_S2.pPow) + AFF_MEM_BLDG_S2.lut[h & 255]) | 0;
            h = hashJsonString(h, kind);
            h = (Math.imul(h & ~255, AFF_MEM_BLDG_S3.pPow) + AFF_MEM_BLDG_S3.lut[h & 255]) | 0;
            h = (lsa | 0) === lsa && lsa >= 0 ? hashPosInt(h, lsa) : hashJsonNumber(h, lsa);
            h = (Math.imul(h & ~255, AFF_MEM_BLDG_S4.pPow) + AFF_MEM_BLDG_S4.lut[h & 255]) | 0;
            h = hashJsonNumber(h, maxHp);
            h = (Math.imul(h & ~255, AFF_MEM_BLDG_S5.pPow) + AFF_MEM_BLDG_S5.lut[h & 255]) | 0;
            h = hashJsonNumber(h, owner);
            h = (Math.imul(h & ~255, AFF_MEM_BLDG_S6.pPow) + AFF_MEM_BLDG_S6.lut[h & 255]) | 0;
            h = hashJsonNumber(h, x);
            h = (Math.imul(h & ~255, COMMA_Y_P) + COMMA_Y_LUT[h & 255]) | 0;
            h = hashJsonNumber(h, y);
            return Math.imul(h ^ 125, FNV_PRIME);
          }
        } else if (typeof amount === 'number') {
          const resource = rec.resource;
          if (typeof resource === 'string' && checkMemFarmKeysRawOrder(rec)) {
            h = Math.imul(h ^ 34, FNV_PRIME);
            h = hashString(h, mk);
            h = (Math.imul(h & ~255, AFF_MEM_FARM_S0.pPow) + AFF_MEM_FARM_S0.lut[h & 255]) | 0;
            h = hashJsonNumber(h, amount);
            h = (Math.imul(h & ~255, AFF_GEN_NODE_S1.pPow) + AFF_GEN_NODE_S1.lut[h & 255]) | 0;
            h = hashJsonNumber(h, hp);
            h = (Math.imul(h & ~255, AFF_MEM_BLDG_S1.pPow) + AFF_MEM_BLDG_S1.lut[h & 255]) | 0;
            h = hashPosInt(h, id);
            h = (Math.imul(h & ~255, AFF_MEM_BLDG_S2.pPow) + AFF_MEM_BLDG_S2.lut[h & 255]) | 0;
            h = hashJsonString(h, kind);
            h = (Math.imul(h & ~255, AFF_MEM_BLDG_S3.pPow) + AFF_MEM_BLDG_S3.lut[h & 255]) | 0;
            h = (lsa | 0) === lsa && lsa >= 0 ? hashPosInt(h, lsa) : hashJsonNumber(h, lsa);
            h = (Math.imul(h & ~255, AFF_MEM_BLDG_S4.pPow) + AFF_MEM_BLDG_S4.lut[h & 255]) | 0;
            h = hashJsonNumber(h, maxHp);
            h = (Math.imul(h & ~255, AFF_MEM_BLDG_S5.pPow) + AFF_MEM_BLDG_S5.lut[h & 255]) | 0;
            h = hashJsonNumber(h, owner);
            h = (Math.imul(h & ~255, AFF_MEM_FARM_S6.pPow) + AFF_MEM_FARM_S6.lut[h & 255]) | 0;
            h = hashJsonString(h, resource);
            h = (Math.imul(h & ~255, AFF_MEM_BLDG_S6.pPow) + AFF_MEM_BLDG_S6.lut[h & 255]) | 0;
            h = hashJsonNumber(h, x);
            h = (Math.imul(h & ~255, COMMA_Y_P) + COMMA_Y_LUT[h & 255]) | 0;
            h = hashJsonNumber(h, y);
            return Math.imul(h ^ 125, FNV_PRIME);
          }
        }
      }
    }
  }
  if (allIndexKeys) {
    h = Math.imul(h ^ 34, FNV_PRIME);
    h = hashString(h, mk);
    h = Math.imul(h ^ 34, FNV_PRIME);
    h = Math.imul(h ^ 58, FNV_PRIME);
  } else {
    h = hashJsonString(h, mk);
    h = Math.imul(h ^ 58, FNV_PRIME);
  }
  return hashJsonValue(h, mval, true);
}

function hashMemTreeIdPair(h: number, id: number): number {
  if (id < 1000) {
    const p0 = DIG1000[id];
    h = Math.imul(h ^ (p0 & 255), FNV_PRIME);
    if (p0 > 255) {
      h = Math.imul(h ^ ((p0 >>> 8) & 255), FNV_PRIME);
      if (p0 > 65535) h = Math.imul(h ^ (p0 >>> 16), FNV_PRIME);
    }
    h = (Math.imul(h & ~255, MEM_TREE_S1_P) + MEM_TREE_S1_LUT[h & 255]) | 0;
    h = Math.imul(h ^ (p0 & 255), FNV_PRIME);
    if (p0 > 255) {
      h = Math.imul(h ^ ((p0 >>> 8) & 255), FNV_PRIME);
      if (p0 > 65535) h = Math.imul(h ^ (p0 >>> 16), FNV_PRIME);
    }
    return h;
  }
  if (id < 1000000) {
    const hi = (id / 1000) | 0;
    const lo = id - hi * 1000;
    const p0 = DIG1000[hi];
    const p1 = DIG000[lo];
    h = Math.imul(h ^ (p0 & 255), FNV_PRIME);
    if (p0 > 255) {
      h = Math.imul(h ^ ((p0 >>> 8) & 255), FNV_PRIME);
      if (p0 > 65535) h = Math.imul(h ^ (p0 >>> 16), FNV_PRIME);
    }
    h = Math.imul(h ^ (p1 & 255), FNV_PRIME);
    h = Math.imul(h ^ ((p1 >>> 8) & 255), FNV_PRIME);
    h = Math.imul(h ^ (p1 >>> 16), FNV_PRIME);
    h = (Math.imul(h & ~255, MEM_TREE_S1_P) + MEM_TREE_S1_LUT[h & 255]) | 0;
    h = Math.imul(h ^ (p0 & 255), FNV_PRIME);
    if (p0 > 255) {
      h = Math.imul(h ^ ((p0 >>> 8) & 255), FNV_PRIME);
      if (p0 > 65535) h = Math.imul(h ^ (p0 >>> 16), FNV_PRIME);
    }
    h = Math.imul(h ^ (p1 & 255), FNV_PRIME);
    h = Math.imul(h ^ ((p1 >>> 8) & 255), FNV_PRIME);
    return Math.imul(h ^ (p1 >>> 16), FNV_PRIME);
  }
  h = hashPosIntLarge(h, id);
  h = (Math.imul(h & ~255, MEM_TREE_S1_P) + MEM_TREE_S1_LUT[h & 255]) | 0;
  return hashPosIntLarge(h, id);
}

let memFirstOut = true;

function hashMemorySliceSorted(
  hash: number,
  pval: Record<string, unknown>,
  memKeys: string[],
  start: number,
  end: number,
  allIndexKeys: boolean,
  protoClean: boolean,
  firstMem: boolean,
): number {
  let h = hash | 0;
  const objProto = OBJ_PROTO;
  let first = firstMem;
  for (let mi = start; mi < end; mi++) {
    const mk = memKeys[mi];
    const idNum = allIndexKeys ? +mk : -1;
    const mval = allIndexKeys ? (pval as Record<number, unknown>)[idNum] : pval[mk];
    if (mval === undefined || typeof mval === 'function' || typeof mval === 'symbol') continue;
    if (!first) h = Math.imul(h ^ 44, FNV_PRIME);
    first = false;
    if (protoClean && allIndexKeys && mval !== null && typeof mval === 'object') {
      const rec = mval as Record<string, unknown>;
      if (rec.kind === 'resource' && rec.owner === 0 && rec.amount === 100
        && rec.hp === 1 && rec.maxHp === 1 && rec.node === 'tree' && rec.resource === 'wood') {
        const id = rec.id;
        const x = rec.x;
        const y = rec.y;
        const lsa = rec.lastSeenAt;
        if (typeof id === 'number' && (id | 0) === id && id >= 0
          && typeof x === 'number' && typeof y === 'number' && typeof lsa === 'number'
          && (rec as { __proto__?: unknown }).__proto__ === objProto && rec.toJSON === undefined
          && checkMemGaiaKeysRawOrder(rec)) {
          h = Math.imul(h ^ 34, FNV_PRIME);
          if (idNum === id) {
            h = hashMemTreeIdPair(h, id);
          } else {
            h = hashString(h, mk);
            h = (Math.imul(h & ~255, MEM_TREE_S1_P) + MEM_TREE_S1_LUT[h & 255]) | 0;
            h = hashPosInt(h, id);
          }
          if (lsa === memCurTick) {
            h = (Math.imul(h & ~255, memCurTickP) + memCurTickLut[h & 255]) | 0;
          } else if (lsa === 0) {
            h = (Math.imul(h & ~255, MEM_TREE_LSA0_P) + MEM_TREE_LSA0_LUT[h & 255]) | 0;
          } else {
            h = (Math.imul(h & ~255, MEM_TREE_S2_P) + MEM_TREE_S2_LUT[h & 255]) | 0;
            h = (lsa | 0) === lsa && lsa >= 0 ? hashPosInt(h, lsa) : hashJsonNumber(h, lsa);
            h = (Math.imul(h & ~255, MEM_TREE_S3_P) + MEM_TREE_S3_LUT[h & 255]) | 0;
          }
          if (x >= 0 && x < 1000 && y >= 0 && y < 1000) {
            const ix = x | 0;
            const iy = y | 0;
            if (x - ix === 0.5 && y - iy === 0.5) {
              const p1 = DIG1000[ix];
              h = Math.imul(h ^ (p1 & 255), FNV_PRIME);
              if (p1 > 255) {
                h = Math.imul(h ^ ((p1 >>> 8) & 255), FNV_PRIME);
                if (p1 > 65535) h = Math.imul(h ^ (p1 >>> 16), FNV_PRIME);
              }
              h = (Math.imul(h & ~255, DOT5_CY_P) + DOT5_CY_LUT[h & 255]) | 0;
              const p2 = DIG1000[iy];
              h = Math.imul(h ^ (p2 & 255), FNV_PRIME);
              if (p2 > 255) {
                h = Math.imul(h ^ ((p2 >>> 8) & 255), FNV_PRIME);
                if (p2 > 65535) h = Math.imul(h ^ (p2 >>> 16), FNV_PRIME);
              }
              h = (Math.imul(h & ~255, DOT5_CL_P) + DOT5_CL_LUT[h & 255]) | 0;
              continue;
            }
          }
          h = hashJsonNumber(h, x);
          h = (Math.imul(h & ~255, COMMA_Y_P) + COMMA_Y_LUT[h & 255]) | 0;
          h = hashJsonNumber(h, y);
          h = Math.imul(h ^ 125, FNV_PRIME);
          continue;
        }
      }
    }
    h = hashNonTreeMemorySorted(h, mk, mval, allIndexKeys, protoClean);
  }
  memFirstOut = first;
  return h;
}

function hashMemoryObjectSorted(
  hash: number,
  pval: Record<string, unknown>,
  protoClean: boolean,
): number {
  let h = hashString(hash, '"memory":{');
  const memKeys = sortedObjectKeys(pval);
  const mlen = memKeys.length;
  const allIndexKeys = mlen > 0 && isCanonicalArrayIndex(memKeys[mlen - 1]);
  let firstMem = true;
  for (let base = 0; base < mlen; base += 256) {
    const end = base + 256 < mlen ? base + 256 : mlen;
    h = hashMemorySliceSorted(h, pval, memKeys, base, end, allIndexKeys, protoClean, firstMem);
    firstMem = memFirstOut;
  }
  return Math.imul(h ^ 125, FNV_PRIME); // '}'
}

function hashMemoryObjectRaw(
  hash: number,
  pval: Record<string, unknown>,
  protoClean: boolean,
): number {
  let h = hashString(hash, '"memory":{');
  const memKeys = Object.keys(pval);
  const mlen = memKeys.length;
  const allIndexKeys = mlen > 0 && isCanonicalArrayIndex(memKeys[mlen - 1]);
  const objProto = Object.prototype;
  let firstMem = true;
  for (let mi = 0; mi < mlen; mi++) {
    const mk = memKeys[mi];
    const mval = pval[mk];
    if (mval === undefined || typeof mval === 'function' || typeof mval === 'symbol') continue;
    if (!firstMem) h = Math.imul(h ^ 44, FNV_PRIME);
    firstMem = false;
    if (protoClean && allIndexKeys && mval !== null && typeof mval === 'object') {
      const rec = mval as Record<string, unknown>;
      if (rec.kind === 'resource' && rec.owner === 0) {
        const id = rec.id;
        const x = rec.x;
        const y = rec.y;
        const hp = rec.hp;
        const maxHp = rec.maxHp;
        const lsa = rec.lastSeenAt;
        const resource = rec.resource;
        const node = rec.node;
        const amount = rec.amount;
        if (typeof id === 'number' && (id | 0) === id && id >= 0
          && typeof x === 'number' && typeof y === 'number'
          && typeof hp === 'number' && typeof maxHp === 'number'
          && typeof lsa === 'number' && typeof amount === 'number'
          && typeof resource === 'string' && typeof node === 'string'
          && Object.getPrototypeOf(rec) === objProto
          && rec.toJSON === undefined
          && checkMemGaiaKeysRawOrder(rec)) {
          const tpl = selectStaticMemTemplate(amount, hp, maxHp, resource, node);
          if (tpl !== undefined) {
            h = hashStaticMemRaw(h, mk, tpl, id, lsa, x, y);
            continue;
          }
          h = hashGenericMemRaw(h, mk, id, amount, hp, maxHp, lsa, resource, node, x, y);
          continue;
        }
      }
    }
    if (allIndexKeys) {
      h = Math.imul(h ^ 34, FNV_PRIME);
      h = hashString(h, mk);
      h = Math.imul(h ^ 34, FNV_PRIME);
      h = Math.imul(h ^ 58, FNV_PRIME);
    } else {
      h = hashJsonString(h, mk);
      h = Math.imul(h ^ 58, FNV_PRIME);
    }
    h = hashJsonValue(h, mval, false);
  }
  return Math.imul(h ^ 125, FNV_PRIME); // '}'
}

function hashVisibilityObject(
  hash: number,
  val: Record<string, unknown>,
  sortedKeys: boolean,
  protoClean: boolean,
): number {
  let h = hashString(hash, '"visibility":{');
  const seatKeys = sortedKeys ? sortedObjectKeys(val) : Object.keys(val);
  let firstSeat = true;
  for (let si = 0; si < seatKeys.length; si++) {
    const sk = seatKeys[si];
    const pv = val[sk];
    if (pv === undefined || typeof pv === 'function' || typeof pv === 'symbol') continue;
    if (!isPlainObject(pv)) {
      if (!firstSeat) h = Math.imul(h ^ 44, FNV_PRIME);
      firstSeat = false;
      h = hashJsonString(h, sk);
      h = Math.imul(h ^ 58, FNV_PRIME);
      h = hashJsonValue(h, pv, sortedKeys);
      continue;
    }
    if (!firstSeat) h = Math.imul(h ^ 44, FNV_PRIME);
    firstSeat = false;
    h = hashJsonString(h, sk);
    h = Math.imul(h ^ 58, FNV_PRIME); // ':'
    h = Math.imul(h ^ 123, FNV_PRIME); // '{'
    const pvKeys = sortedKeys ? sortedObjectKeys(pv) : Object.keys(pv);
    let firstPv = true;
    for (let pi = 0; pi < pvKeys.length; pi++) {
      const pk = pvKeys[pi];
      const pval = pv[pk];
      if (pval === undefined || typeof pval === 'function' || typeof pval === 'symbol') continue;
      if ((pk === 'explored' || pk === 'visible') && isPlainArray(pval)) {
        if (!firstPv) h = Math.imul(h ^ 44, FNV_PRIME);
        firstPv = false;
        h = hashString(h, pk === 'explored' ? '"explored":' : '"visible":');
        h = hashBitArray(h, pval, sortedKeys);
      } else if (pk === 'memory' && isPlainObject(pval)) {
        if (!firstPv) h = Math.imul(h ^ 44, FNV_PRIME);
        firstPv = false;
        h = sortedKeys
          ? hashMemoryObjectSorted(h, pval, protoClean)
          : hashMemoryObjectRaw(h, pval, protoClean);
      } else {
        if (!firstPv) h = Math.imul(h ^ 44, FNV_PRIME);
        firstPv = false;
        h = hashJsonKeyColon(h, pk);
        h = hashJsonValue(h, pval, sortedKeys);
      }
    }
    h = Math.imul(h ^ 125, FNV_PRIME); // '}'
  }
  return Math.imul(h ^ 125, FNV_PRIME); // '}'
}

/**
 * Streaming FNV-1a over the canonical JSON snapshot (#386, #443).
 * Uses exact 32-bit FNV-1a low-byte affine tables for bit-array runs, RLE
 * grids, repeated JSON keys/enums, and zero-allocation Gaia resource &
 * fog-memory templates, guaranteeing 100% bit-identical hashes to
 * `checksumText(JSON.stringify(...))`.
 */
export function hashCanonicalState(state: GameState, sortedKeys: boolean): string {
  const { rules, ...dynamicState } = state;
  const top: Record<string, unknown> = { rulesOrigin: rules.origin, ...dynamicState };
  const keys = sortedKeys ? sortedObjectKeys(top) : Object.keys(top);
  const protoClean = isObjectPrototypeClean();

  let hash = Math.imul(FNV_OFFSET ^ 123, FNV_PRIME); // '{'
  let firstTop = true;

  for (let ki = 0; ki < keys.length; ki++) {
    const key = keys[ki];
    const val = top[key];

    if ((key === 'terrain' || key === 'landIds' || key === 'elevation') && isPlainArray(val)) {
      if (!firstTop) hash = Math.imul(hash ^ 44, FNV_PRIME);
      firstTop = false;
      hash = hashJsonKeyColon(hash, key);
      hash = hashGridArray(hash, val, sortedKeys);
      continue;
    }

    if (key === 'entities' && isPlainArray(val)) {
      if (!firstTop) hash = Math.imul(hash ^ 44, FNV_PRIME);
      firstTop = false;
      hash = sortedKeys
        ? hashEntitiesArraySorted(hash, val, protoClean)
        : hashEntitiesArrayRaw(hash, val, protoClean);
      continue;
    }

    if (key === 'visibility' && isPlainObject(val)) {
      if (!firstTop) hash = Math.imul(hash ^ 44, FNV_PRIME);
      firstTop = false;
      if (sortedKeys && typeof state.tick === 'number') ensureMemCurTickAffine(state.tick);
      hash = hashVisibilityObject(hash, val, sortedKeys, protoClean);
      continue;
    }

    if (val === undefined || typeof val === 'function' || typeof val === 'symbol') continue;
    if (!firstTop) hash = Math.imul(hash ^ 44, FNV_PRIME);
    firstTop = false;
    hash = hashJsonKeyColon(hash, key);
    hash = hashJsonValue(hash, val, sortedKeys);
  }

  hash = Math.imul(hash ^ 125, FNV_PRIME); // '}'
  return (hash >>> 0).toString(16).padStart(8, '0');
}
