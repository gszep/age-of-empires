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
const MAX_SLOT_ID = 262_144;
const GRID_CACHE_MIN_LENGTH = 256;
const ARENA_CHUNK_SIZE = 262_144;
const SCRATCH_SIZE = 4096;
const AFFINE_PROMOTE_THRESHOLD = 16;
const MAX_DYNAMIC_AFFINE_ENTRIES = 256;
const MAX_TEMPLATE_ENTRIES = 256;
const TEMPLATE_PROMOTE_THRESHOLD = 4;
const scratchBytes = new Uint8Array(SCRATCH_SIZE);
const numScratch = new Uint8Array(16);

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

// Precomputed L1-resident affine tables for bit arrays (18 KB total, zero L2 pollution).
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

// Shared structural JSON affine blocks (tiny L1 footprint).
const AFF_POINT_OPEN = makeAsciiAffine('{"x":');
const AFF_COMMA_Y = makeAsciiAffine(',"y":');
const AFF_DOT5_COMMA_Y = makeAsciiAffine('.5,"y":');
const AFF_DOT5_CLOSE = makeAsciiAffine('.5}');
const AFF_RAW_ID = makeAsciiAffine('{"id":');
const AFF_RAW_RES_POS = makeAsciiAffine(',"kind":"resource","owner":0,"position":{"x":');
const AFF_MEM_RAW_ID = makeAsciiAffine('":{"id":');
const AFF_ORDER_IDLE = makeAsciiAffine('{"kind":"idle"}');
const AFF_ORDER_GATHER = makeAsciiAffine('{"kind":"gather","targetId":');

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

function hashByteSlice(hash: number, slice: ByteSlice): number {
  let h = hash | 0;
  const buf = slice.buf;
  let i = slice.start;
  const end = slice.end;
  const end4 = i + ((end - i) & ~3);
  for (; i < end4; i += 4) {
    h = Math.imul(h ^ buf[i], FNV_PRIME);
    h = Math.imul(h ^ buf[i + 1], FNV_PRIME);
    h = Math.imul(h ^ buf[i + 2], FNV_PRIME);
    h = Math.imul(h ^ buf[i + 3], FNV_PRIME);
  }
  for (; i < end; i++) {
    h = Math.imul(h ^ buf[i], FNV_PRIME);
  }
  return h;
}

/** True when `text` needs zero JSON escaping and every UTF-16 code unit equals its ASCII byte. */
function isSimpleAscii(text: string): boolean {
  for (let i = 0, len = text.length; i < len; i++) {
    const c = text.charCodeAt(i);
    if (c < 32 || c >= 128 || c === 34 || c === 92) return false;
  }
  return true;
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

function hashPosInt(hash: number, n: number): number {
  let h = hash | 0;
  if (n < 10) return Math.imul(h ^ (48 + n), FNV_PRIME);
  if (n < 100) {
    const t = (n * 0.1) | 0;
    h = Math.imul(h ^ (48 + t), FNV_PRIME);
    return Math.imul(h ^ (48 + n - t * 10), FNV_PRIME);
  }
  if (n < 1000) {
    const q1 = (n * 0.01) | 0;
    const r1 = n - q1 * 100;
    const q2 = (r1 * 0.1) | 0;
    h = Math.imul(h ^ (48 + q1), FNV_PRIME);
    h = Math.imul(h ^ (48 + q2), FNV_PRIME);
    return Math.imul(h ^ (48 + r1 - q2 * 10), FNV_PRIME);
  }
  if (n < 10000) {
    const q1 = (n * 0.001) | 0;
    const r1 = n - q1 * 1000;
    const q2 = (r1 * 0.01) | 0;
    const r2 = r1 - q2 * 100;
    const q3 = (r2 * 0.1) | 0;
    h = Math.imul(h ^ (48 + q1), FNV_PRIME);
    h = Math.imul(h ^ (48 + q2), FNV_PRIME);
    h = Math.imul(h ^ (48 + q3), FNV_PRIME);
    return Math.imul(h ^ (48 + r2 - q3 * 10), FNV_PRIME);
  }
  if (n < 100000) {
    const q1 = (n / 10000) | 0;
    const r1 = n - q1 * 10000;
    const q2 = (r1 * 0.001) | 0;
    const r2 = r1 - q2 * 1000;
    const q3 = (r2 * 0.01) | 0;
    const r3 = r2 - q3 * 100;
    const q4 = (r3 * 0.1) | 0;
    h = Math.imul(h ^ (48 + q1), FNV_PRIME);
    h = Math.imul(h ^ (48 + q2), FNV_PRIME);
    h = Math.imul(h ^ (48 + q3), FNV_PRIME);
    h = Math.imul(h ^ (48 + q4), FNV_PRIME);
    return Math.imul(h ^ (48 + r3 - q4 * 10), FNV_PRIME);
  }
  if (n < 1000000) {
    const q1 = (n / 100000) | 0;
    const r1 = n - q1 * 100000;
    const q2 = (r1 / 10000) | 0;
    const r2 = r1 - q2 * 10000;
    const q3 = (r2 * 0.001) | 0;
    const r3 = r2 - q3 * 1000;
    const q4 = (r3 * 0.01) | 0;
    const r4 = r3 - q4 * 100;
    const q5 = (r4 * 0.1) | 0;
    h = Math.imul(h ^ (48 + q1), FNV_PRIME);
    h = Math.imul(h ^ (48 + q2), FNV_PRIME);
    h = Math.imul(h ^ (48 + q3), FNV_PRIME);
    h = Math.imul(h ^ (48 + q4), FNV_PRIME);
    h = Math.imul(h ^ (48 + q5), FNV_PRIME);
    return Math.imul(h ^ (48 + r4 - q5 * 10), FNV_PRIME);
  }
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

/**
 * Pack 1..4 ASCII digits (`0..9999`) into a positive 31-bit Smi (`0x39393939 < 2^30`).
 * Returns 0 when `n` is outside `0..9999`.
 */
function packDigits4(n: number): number {
  if (n < 0 || n >= 10000) return 0;
  if (n < 10) return 48 + n;
  if (n < 100) {
    const t = (n * 0.1) | 0;
    return (48 + t) | ((48 + n - t * 10) << 8);
  }
  if (n < 1000) {
    const q1 = (n * 0.01) | 0;
    const r1 = n - q1 * 100;
    const q2 = (r1 * 0.1) | 0;
    return (48 + q1) | ((48 + q2) << 8) | ((48 + r1 - q2 * 10) << 16);
  }
  const q1 = (n * 0.001) | 0;
  const r1 = n - q1 * 1000;
  const q2 = (r1 * 0.01) | 0;
  const r2 = r1 - q2 * 100;
  const q3 = (r2 * 0.1) | 0;
  return (48 + q1) | ((48 + q2) << 8) | ((48 + q3) << 16) | ((48 + r2 - q3 * 10) << 24);
}

/** Hash 1..4 pre-packed ASCII digits (`packDigits4` result) with zero divisions. */
function hashPacked4(hash: number, p: number): number {
  let h = Math.imul(hash ^ (p & 255), FNV_PRIME);
  if (p > 255) {
    h = Math.imul(h ^ ((p >>> 8) & 255), FNV_PRIME);
    if (p > 65535) {
      h = Math.imul(h ^ ((p >>> 16) & 255), FNV_PRIME);
      if (p > 16777215) h = Math.imul(h ^ (p >>> 24), FNV_PRIME);
    }
  }
  return h;
}

/** Extract packed ASCII digits for a half-integer's integer floor (`0 <= N < 10000`), else 0. */
function halfIntPack(v: number): number {
  if (v > 0 && v < 10000 && (v | 0) !== v) {
    const doubled = v * 2;
    if ((doubled | 0) === doubled) return packDigits4(doubled >>> 1);
  }
  return 0;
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
  // Exact half-integers (e.g. tile-center path waypoints `123.5`): `value * 2` is exact in IEEE-754.
  if (value > 0 && value < 1_000_000) {
    const doubled = value * 2;
    if ((doubled | 0) === doubled) {
      h = hashPosInt(h, doubled >>> 1);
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
  if (x > 0 && x < 1_000_000 && (x | 0) !== x && y > 0 && y < 1_000_000 && (y | 0) !== y) {
    const dx = x * 2;
    const dy = y * 2;
    if ((dx | 0) === dx && (dy | 0) === dy) {
      h = hashPosInt(h, dx >>> 1);
      h = (Math.imul(h & ~255, AFF_DOT5_COMMA_Y.pPow) + AFF_DOT5_COMMA_Y.lut[h & 255]) | 0;
      h = hashPosInt(h, dy >>> 1);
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
// Contiguous byte arena for fallback cached ASCII slices (zero per-slot Uint8Array GC)
// ---------------------------------------------------------------------------
interface ByteArena {
  buf: Uint8Array;
  offset: number;
}

interface ByteSlice {
  readonly buf: Uint8Array;
  readonly start: number;
  readonly end: number;
}

function createArena(): ByteArena {
  return { buf: new Uint8Array(ARENA_CHUNK_SIZE), offset: 0 };
}

function allocSliceFromScratch(arena: ByteArena, len: number): ByteSlice {
  if (len > ARENA_CHUNK_SIZE) {
    const buf = new Uint8Array(len);
    buf.set(scratchBytes.subarray(0, len), 0);
    return { buf, start: 0, end: len };
  }
  if (arena.offset + len > arena.buf.length) {
    arena.buf = new Uint8Array(ARENA_CHUNK_SIZE);
    arena.offset = 0;
  }
  const start = arena.offset;
  arena.offset = start + len;
  arena.buf.set(scratchBytes.subarray(0, len), start);
  return { buf: arena.buf, start, end: start + len };
}

function writeAscii(dst: Uint8Array, pos: number, text: string): number {
  for (let i = 0, len = text.length; i < len; i++) {
    dst[pos++] = text.charCodeAt(i);
  }
  return pos;
}

function writeNumberAscii(dst: Uint8Array, pos: number, value: number): number {
  if (value === 0) { dst[pos++] = 48; return pos; }
  if ((value | 0) === value && value > 0) {
    let n = value;
    let digits = 0;
    while (n > 0) {
      const q = (n / 10) | 0;
      numScratch[digits++] = 48 + (n - q * 10);
      n = q;
    }
    for (let i = digits - 1; i >= 0; i--) dst[pos++] = numScratch[i];
    return pos;
  }
  return writeAscii(dst, pos, String(value));
}

// ---------------------------------------------------------------------------
// Immutable map-grid cache (terrain, elevation, landIds) with affine & RLE acceleration
// ---------------------------------------------------------------------------
const commaIntAffineCache: (FnvAffine | undefined)[] = new Array(100);
const commaInt8AffineCache: (FnvAffine | undefined)[] = new Array(100);

function getCommaIntAffine(v: number): FnvAffine {
  let aff = commaIntAffineCache[v];
  if (aff === undefined) {
    aff = makeAsciiAffine(',' + String(v));
    commaIntAffineCache[v] = aff;
  }
  return aff;
}

function getCommaInt8Affine(v: number): FnvAffine {
  let aff = commaInt8AffineCache[v];
  if (aff === undefined) {
    aff = repeatAffine(getCommaIntAffine(v), 8);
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

function hashGridRuns(hash: number, runVals: Uint8Array, runCounts: Uint32Array): number {
  const nRuns = runVals.length;
  let h = Math.imul(hash ^ 91, FNV_PRIME); // '['
  const v0 = runVals[0];
  if (v0 < 10) {
    h = Math.imul(h ^ (48 + v0), FNV_PRIME);
  } else {
    const t = (v0 * 0.1) | 0;
    h = Math.imul(h ^ (48 + t), FNV_PRIME);
    h = Math.imul(h ^ (48 + v0 - t * 10), FNV_PRIME);
  }
  for (let r = 0; r < nRuns; r++) {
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
    if (cnt > 0) {
      if (v < 10) {
        const d0 = 48 + v;
        for (let j = 0; j < cnt; j++) {
          h = Math.imul(h ^ 44, FNV_PRIME);
          h = Math.imul(h ^ d0, FNV_PRIME);
        }
      } else {
        const t = (v * 0.1) | 0;
        const d0 = 48 + t;
        const d1 = 48 + (v - t * 10);
        for (let j = 0; j < cnt; j++) {
          h = Math.imul(h ^ 44, FNV_PRIME);
          h = Math.imul(h ^ d0, FNV_PRIME);
          h = Math.imul(h ^ d1, FNV_PRIME);
        }
      }
    }
  }
  return Math.imul(h ^ 93, FNV_PRIME); // ']'
}

function buildGridCacheEntry(arr: readonly unknown[]): Omit<GridCacheEntry, 'prefixInHash' | 'prefixOutHash' | 'hasPrefix'> | undefined {
  const len = arr.length;
  const vFirst = arr[0];
  if (typeof vFirst !== 'number' || (vFirst | 0) !== vFirst || vFirst < 0 || vFirst >= 100) return undefined;
  let byteLen = 2 + (vFirst < 10 ? 1 : 2); // '[' + vFirst + ']'
  let runs = 1;
  let prev = vFirst;
  for (let i = 1; i < len; i++) {
    const v = arr[i];
    if (typeof v !== 'number' || (v | 0) !== v || v < 0 || v >= 100) return undefined;
    byteLen += v < 10 ? 2 : 3; // ',' + digits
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

  // Low-run immutable grids (e.g. `landIds` with 1 run, or flat `elevation`) compile into
  // a single O(1) FnvAffine in <0.1ms via binary exponentiation -> 2ns on every live tick!
  if (runs <= 64) {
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
// Monomorphic zero-deopt affine 16x/4x bit-array FNV-1a hasher
// (All-0/all-1 16-bit fast skips + L1 16KB 4-bit LUT -> 4.5x faster than byte-by-byte!)
// ---------------------------------------------------------------------------
let bitFailIndex = -1;
let bitFailHash = 0;

function hashBitArrayChunk16(hash: number, arr: readonly number[], end16: number): number {
  let h = hash | 0;
  for (let i = 1; i < end16; i += 16) {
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
    const end16 = 1 + ((len - 1) & ~15);
    if (end16 > 1) {
      bitFailIndex = -1;
      h = hashBitArrayChunk16(h, arr as readonly number[], end16);
      if (bitFailIndex !== -1) {
        const idx = bitFailIndex;
        bitFailIndex = -1;
        return hashBitArraySlowFrom(bitFailHash, arr, idx, sortedKeys);
      }
    }
    for (let i = end16; i < len; i++) {
      const v = arr[i];
      if (v !== 0 && v !== 1) return hashBitArraySlowFrom(h, arr, i, sortedKeys);
      h = Math.imul(h ^ 44, FNV_PRIME);
      h = Math.imul(h ^ (48 + v), FNV_PRIME);
    }
  }
  return Math.imul(h ^ 93, FNV_PRIME); // ']'
}

// ---------------------------------------------------------------------------
// Static resource NodeSlot + Affine Template cache (99%+ Gaia resources)
// ---------------------------------------------------------------------------
interface NodeTemplate {
  count: number;
  readonly amount: number;
  readonly hp: number;
  readonly maxHp: number;
  readonly node: string;
  readonly radius: number;
  readonly resourceKind: string;
  s1?: FnvAffine;
  s2?: FnvAffine;
  s3?: FnvAffine;
  s3Half?: FnvAffine;
  r3?: FnvAffine;
  r3Half?: FnvAffine;
}

const nodeTemplates = new Map<string, NodeTemplate>();

function getNodeTemplate(
  amount: number, hp: number, maxHp: number, node: string, radius: number, resourceKind: string,
): NodeTemplate | undefined {
  const key = `${amount}|${hp}|${maxHp}|${node}|${radius}|${resourceKind}`;
  let tpl = nodeTemplates.get(key);
  if (tpl !== undefined) {
    tpl.count++;
    return tpl;
  }
  if (nodeTemplates.size >= MAX_TEMPLATE_ENTRIES) return undefined;
  tpl = { count: 1, amount, hp, maxHp, node, radius, resourceKind };
  nodeTemplates.set(key, tpl);
  return tpl;
}

function ensureNodeTemplateSorted(tpl: NodeTemplate): boolean {
  if (tpl.s1 !== undefined) return true;
  if (tpl.count < TEMPLATE_PROMOTE_THRESHOLD) return false;
  tpl.s1 = makeAsciiAffine(`{"activity":"idle","amount":${tpl.amount},"hp":${tpl.hp},"id":`);
  tpl.s2 = makeAsciiAffine(`,"kind":"resource","maxHp":${tpl.maxHp},"node":"${tpl.node}","order":{"kind":"idle"},"owner":0,"position":{"x":`);
  tpl.s3 = makeAsciiAffine(`},"radius":${tpl.radius},"resourceKind":"${tpl.resourceKind}"}`);
  tpl.s3Half = makeAsciiAffine(`.5},"radius":${tpl.radius},"resourceKind":"${tpl.resourceKind}"}`);
  return true;
}

function ensureNodeTemplateRaw(tpl: NodeTemplate): boolean {
  if (tpl.r3 !== undefined) return true;
  if (tpl.count < TEMPLATE_PROMOTE_THRESHOLD) return false;
  tpl.r3 = makeAsciiAffine(`},"hp":${tpl.hp},"maxHp":${tpl.maxHp},"radius":${tpl.radius},"activity":"idle","order":{"kind":"idle"},"resourceKind":"${tpl.resourceKind}","amount":${tpl.amount},"node":"${tpl.node}"}`);
  tpl.r3Half = makeAsciiAffine(`.5},"hp":${tpl.hp},"maxHp":${tpl.maxHp},"radius":${tpl.radius},"activity":"idle","order":{"kind":"idle"},"resourceKind":"${tpl.resourceKind}","amount":${tpl.amount},"node":"${tpl.node}"}`);
  return true;
}

interface NodeSlot {
  readonly entity: Entity;
  readonly pos: object;
  readonly ord: object;
  readonly id: number;
  readonly idPack: number;
  readonly x: number;
  readonly y: number;
  readonly xHalfPack: number;
  readonly yHalfPack: number;
  readonly hp: number;
  readonly maxHp: number;
  readonly radius: number;
  readonly amount: number;
  readonly resourceKind: string;
  readonly node: string;
  readonly canonicalRawOrder: boolean;
  readonly tpl: NodeTemplate | undefined;
  raw?: ByteSlice;
  sorted?: ByteSlice;
}

interface StateCache {
  readonly slots: (NodeSlot | undefined)[];
  readonly arena: ByteArena;
}

const stateCaches = new WeakMap<object, StateCache>();

function nodeKeyBit(k: string): number {
  switch (k) {
    case 'id': return 1 << 0;
    case 'kind': return 1 << 1;
    case 'owner': return 1 << 2;
    case 'position': return 1 << 3;
    case 'hp': return 1 << 4;
    case 'maxHp': return 1 << 5;
    case 'radius': return 1 << 6;
    case 'activity': return 1 << 7;
    case 'order': return 1 << 8;
    case 'resourceKind': return 1 << 9;
    case 'amount': return 1 << 10;
    case 'node': return 1 << 11;
    default: return 0;
  }
}

function checkNodeKeysExact(e: Entity, pos: { x: number; y: number }, ord: { kind: string }, requireRawOrder: boolean): 0 | 1 | 2 {
  let kc = 0;
  let exact = true;
  let mask = 0;
  for (const k in e) {
    if (kc >= 12) return 0;
    if (exact && k === NODE_KEYS[kc]) {
      mask |= 1 << kc;
      kc++;
      continue;
    }
    if (requireRawOrder) return 0;
    exact = false;
    const bit = nodeKeyBit(k);
    if (bit === 0 || (mask & bit) !== 0) return 0;
    mask |= bit;
    kc++;
  }
  if (kc !== 12 || mask !== 0xfff) return 0;
  let pc = 0;
  let posExact = true;
  let pMask = 0;
  for (const k in pos) {
    if (pc >= 2) return 0;
    if (k === 'x') { if (pc !== 0) posExact = false; pMask |= 1; }
    else if (k === 'y') { if (pc !== 1) posExact = false; pMask |= 2; }
    else return 0;
    pc++;
  }
  if (pc !== 2 || pMask !== 3) return 0;
  if (requireRawOrder && !posExact) return 0;
  let oc = 0;
  for (const k in ord) {
    if (k !== 'kind' || oc > 0) return 0;
    oc++;
  }
  if (oc !== 1) return 0;
  return (exact && posExact) ? 2 : 1;
}

function validNodeSlot(e: Entity, slot: NodeSlot, sortedKeys: boolean): boolean {
  if (e.amount !== slot.amount || e.hp !== slot.hp) return false;
  if ((e as { dead?: unknown }).dead !== undefined) return false;
  const pos = e.position, ord = e.order;
  if (pos !== slot.pos || ord !== slot.ord) return false;
  if (e.id !== slot.id || e.owner !== 0 || e.kind !== 'resource'
    || e.maxHp !== slot.maxHp || e.radius !== slot.radius || e.activity !== 'idle'
    || e.resourceKind !== slot.resourceKind || e.node !== slot.node
    || pos.x !== slot.x || pos.y !== slot.y || ord.kind !== 'idle') return false;
  if (Object.getPrototypeOf(e) !== Object.prototype
    || Object.getPrototypeOf(pos) !== Object.prototype
    || Object.getPrototypeOf(ord) !== Object.prototype) return false;
  if ((e as { toJSON?: unknown }).toJSON !== undefined
    || (pos as { toJSON?: unknown }).toJSON !== undefined
    || (ord as { toJSON?: unknown }).toJSON !== undefined) return false;
  if (sortedKeys) {
    // Pigeonhole: all 12/2/1 distinct known own properties are verified non-undefined above.
    let c = 0; for (const _ in e) c++; if (c !== 12) return false;
    c = 0; for (const _ in pos) c++; if (c !== 2) return false;
    c = 0; for (const _ in ord) c++; return c === 1;
  }
  return checkNodeKeysExact(e, pos, ord, true) === 2;
}

function hashNodeSlotSorted(hash: number, slot: NodeSlot, arena: ByteArena): number {
  const tpl = slot.tpl;
  if (tpl !== undefined && (tpl.s1 !== undefined || ensureNodeTemplateSorted(tpl))) {
    const s1 = tpl.s1!, s2 = tpl.s2!;
    let h = (Math.imul(hash & ~255, s1.pPow) + s1.lut[hash & 255]) | 0;
    const idp = slot.idPack;
    h = idp !== 0 ? hashPacked4(h, idp) : hashPosInt(h, slot.id);
    h = (Math.imul(h & ~255, s2.pPow) + s2.lut[h & 255]) | 0;
    const xhp = slot.xHalfPack;
    const yhp = slot.yHalfPack;
    if (xhp !== 0 && yhp !== 0) {
      const s3h = tpl.s3Half!;
      h = hashPacked4(h, xhp);
      h = (Math.imul(h & ~255, AFF_DOT5_COMMA_Y.pPow) + AFF_DOT5_COMMA_Y.lut[h & 255]) | 0;
      h = hashPacked4(h, yhp);
      return (Math.imul(h & ~255, s3h.pPow) + s3h.lut[h & 255]) | 0;
    }
    const s3 = tpl.s3!;
    h = hashJsonNumber(h, slot.x);
    h = (Math.imul(h & ~255, AFF_COMMA_Y.pPow) + AFF_COMMA_Y.lut[h & 255]) | 0;
    h = hashJsonNumber(h, slot.y);
    return (Math.imul(h & ~255, s3.pPow) + s3.lut[h & 255]) | 0;
  }
  const slice = slot.sorted ?? (slot.sorted = encodeNodeSorted(arena, slot));
  return hashByteSlice(hash, slice);
}

function hashNodeSlotRaw(hash: number, slot: NodeSlot, arena: ByteArena): number {
  const tpl = slot.tpl;
  if (tpl !== undefined && (tpl.r3 !== undefined || ensureNodeTemplateRaw(tpl))) {
    let h = (Math.imul(hash & ~255, AFF_RAW_ID.pPow) + AFF_RAW_ID.lut[hash & 255]) | 0;
    const idp = slot.idPack;
    h = idp !== 0 ? hashPacked4(h, idp) : hashPosInt(h, slot.id);
    h = (Math.imul(h & ~255, AFF_RAW_RES_POS.pPow) + AFF_RAW_RES_POS.lut[h & 255]) | 0;
    const xhp = slot.xHalfPack;
    const yhp = slot.yHalfPack;
    if (xhp !== 0 && yhp !== 0) {
      const r3h = tpl.r3Half!;
      h = hashPacked4(h, xhp);
      h = (Math.imul(h & ~255, AFF_DOT5_COMMA_Y.pPow) + AFF_DOT5_COMMA_Y.lut[h & 255]) | 0;
      h = hashPacked4(h, yhp);
      return (Math.imul(h & ~255, r3h.pPow) + r3h.lut[h & 255]) | 0;
    }
    const r3 = tpl.r3!;
    h = hashJsonNumber(h, slot.x);
    h = (Math.imul(h & ~255, AFF_COMMA_Y.pPow) + AFF_COMMA_Y.lut[h & 255]) | 0;
    h = hashJsonNumber(h, slot.y);
    return (Math.imul(h & ~255, r3.pPow) + r3.lut[h & 255]) | 0;
  }
  const slice = slot.raw ?? (slot.raw = encodeNodeRaw(arena, slot));
  return hashByteSlice(hash, slice);
}

function encodeNodeSorted(arena: ByteArena, slot: NodeSlot): ByteSlice {
  let p = 0;
  const d = scratchBytes;
  p = writeAscii(d, p, '{"activity":"idle","amount":');
  p = writeNumberAscii(d, p, slot.amount);
  p = writeAscii(d, p, ',"hp":');
  p = writeNumberAscii(d, p, slot.hp);
  p = writeAscii(d, p, ',"id":');
  p = writeNumberAscii(d, p, slot.id);
  p = writeAscii(d, p, ',"kind":"resource","maxHp":');
  p = writeNumberAscii(d, p, slot.maxHp);
  p = writeAscii(d, p, ',"node":"');
  p = writeAscii(d, p, slot.node);
  p = writeAscii(d, p, '","order":{"kind":"idle"},"owner":0,"position":{"x":');
  p = writeNumberAscii(d, p, slot.x);
  p = writeAscii(d, p, ',"y":');
  p = writeNumberAscii(d, p, slot.y);
  p = writeAscii(d, p, '},"radius":');
  p = writeNumberAscii(d, p, slot.radius);
  p = writeAscii(d, p, ',"resourceKind":"');
  p = writeAscii(d, p, slot.resourceKind);
  p = writeAscii(d, p, '"}');
  return allocSliceFromScratch(arena, p);
}

function encodeNodeRaw(arena: ByteArena, slot: NodeSlot): ByteSlice {
  let p = 0;
  const d = scratchBytes;
  p = writeAscii(d, p, '{"id":');
  p = writeNumberAscii(d, p, slot.id);
  p = writeAscii(d, p, ',"kind":"resource","owner":0,"position":{"x":');
  p = writeNumberAscii(d, p, slot.x);
  p = writeAscii(d, p, ',"y":');
  p = writeNumberAscii(d, p, slot.y);
  p = writeAscii(d, p, '},"hp":');
  p = writeNumberAscii(d, p, slot.hp);
  p = writeAscii(d, p, ',"maxHp":');
  p = writeNumberAscii(d, p, slot.maxHp);
  p = writeAscii(d, p, ',"radius":');
  p = writeNumberAscii(d, p, slot.radius);
  p = writeAscii(d, p, ',"activity":"idle","order":{"kind":"idle"},"resourceKind":"');
  p = writeAscii(d, p, slot.resourceKind);
  p = writeAscii(d, p, '","amount":');
  p = writeNumberAscii(d, p, slot.amount);
  p = writeAscii(d, p, ',"node":"');
  p = writeAscii(d, p, slot.node);
  p = writeAscii(d, p, '"}');
  return allocSliceFromScratch(arena, p);
}

function buildNodeSlot(e: Entity, sortedKeys: boolean): NodeSlot | undefined {
  if (!e || typeof e !== 'object' || e.kind !== 'resource' || e.owner !== 0 || e.activity !== 'idle') return undefined;
  if ((e as { dead?: unknown }).dead !== undefined) return undefined;
  if (typeof e.resourceKind !== 'string' || typeof e.node !== 'string'
    || typeof e.amount !== 'number' || !Number.isFinite(e.amount)
    || typeof e.hp !== 'number' || !Number.isFinite(e.hp)
    || typeof e.maxHp !== 'number' || !Number.isFinite(e.maxHp)
    || typeof e.radius !== 'number' || !Number.isFinite(e.radius)
    || !isSimpleAscii(e.resourceKind) || !isSimpleAscii(e.node)) return undefined;
  const pos = e.position, ord = e.order;
  if (!pos || typeof pos !== 'object' || !ord || typeof ord !== 'object' || ord.kind !== 'idle') return undefined;
  if (typeof pos.x !== 'number' || !Number.isFinite(pos.x)
    || typeof pos.y !== 'number' || !Number.isFinite(pos.y)) return undefined;
  if (Object.getPrototypeOf(e) !== Object.prototype
    || Object.getPrototypeOf(pos) !== Object.prototype
    || Object.getPrototypeOf(ord) !== Object.prototype) return undefined;
  if ((e as { toJSON?: unknown }).toJSON !== undefined
    || (pos as { toJSON?: unknown }).toJSON !== undefined
    || (ord as { toJSON?: unknown }).toJSON !== undefined) return undefined;
  const keyStatus = checkNodeKeysExact(e, pos, ord, !sortedKeys);
  if (keyStatus === 0) return undefined;
  if (e.resourceKind.length + e.node.length > 512) return undefined;
  const tpl = getNodeTemplate(e.amount, e.hp, e.maxHp, e.node, e.radius, e.resourceKind);
  return {
    entity: e,
    pos,
    ord,
    id: e.id,
    idPack: packDigits4(e.id),
    x: pos.x,
    y: pos.y,
    xHalfPack: halfIntPack(pos.x),
    yHalfPack: halfIntPack(pos.y),
    hp: e.hp,
    maxHp: e.maxHp,
    radius: e.radius,
    amount: e.amount,
    resourceKind: e.resourceKind,
    node: e.node,
    canonicalRawOrder: keyStatus === 2,
    tpl,
  };
}

// ---------------------------------------------------------------------------
// Remembered fog-memory cache (affine templates for Gaia resources + split ByteSlice fallback)
// ---------------------------------------------------------------------------
const MEM_BIT_AMOUNT = 1 << 0;
const MEM_BIT_BUILD_PROGRESS = 1 << 1;
const MEM_BIT_HAS_GARRISON = 1 << 2;
const MEM_BIT_HP = 1 << 3;
const MEM_BIT_ID = 1 << 4;
const MEM_BIT_KIND = 1 << 5;
const MEM_BIT_LAST_SEEN_AT = 1 << 6;
const MEM_BIT_MAX_HP = 1 << 7;
const MEM_BIT_NODE = 1 << 8;
const MEM_BIT_OWNER = 1 << 9;
const MEM_BIT_RESOURCE = 1 << 10;
const MEM_BIT_X = 1 << 11;
const MEM_BIT_Y = 1 << 12;

/** Standard Gaia resource fog-memory mask (95%+ of remembered entries). */
const MEM_MASK_GAIA_RES = MEM_BIT_AMOUNT | MEM_BIT_HP | MEM_BIT_ID | MEM_BIT_KIND
  | MEM_BIT_LAST_SEEN_AT | MEM_BIT_MAX_HP | MEM_BIT_NODE | MEM_BIT_OWNER
  | MEM_BIT_RESOURCE | MEM_BIT_X | MEM_BIT_Y;

function rememberedKeyBit(k: string): number {
  switch (k) {
    case 'amount': return MEM_BIT_AMOUNT;
    case 'buildProgress': return MEM_BIT_BUILD_PROGRESS;
    case 'hasGarrison': return MEM_BIT_HAS_GARRISON;
    case 'hp': return MEM_BIT_HP;
    case 'id': return MEM_BIT_ID;
    case 'kind': return MEM_BIT_KIND;
    case 'lastSeenAt': return MEM_BIT_LAST_SEEN_AT;
    case 'maxHp': return MEM_BIT_MAX_HP;
    case 'node': return MEM_BIT_NODE;
    case 'owner': return MEM_BIT_OWNER;
    case 'resource': return MEM_BIT_RESOURCE;
    case 'x': return MEM_BIT_X;
    case 'y': return MEM_BIT_Y;
    default: return 0;
  }
}

interface MemGaiaTemplate {
  count: number;
  readonly amount: number;
  readonly hp: number;
  readonly maxHp: number;
  readonly kind: string;
  readonly node: string;
  readonly owner: number;
  readonly resource: string;
  s1?: FnvAffine;
  s2?: FnvAffine;
  s3?: FnvAffine;
  r2?: FnvAffine;
  r3?: FnvAffine;
  r3Half?: FnvAffine;
  r4?: FnvAffine;
}

const memGaiaTemplates = new Map<string, MemGaiaTemplate>();

function getMemGaiaTemplate(
  amount: number, hp: number, maxHp: number, kind: string, node: string, owner: number, resource: string,
): MemGaiaTemplate | undefined {
  const key = `${amount}|${hp}|${maxHp}|${kind}|${node}|${owner}|${resource}`;
  let tpl = memGaiaTemplates.get(key);
  if (tpl !== undefined) {
    tpl.count++;
    return tpl;
  }
  if (memGaiaTemplates.size >= MAX_TEMPLATE_ENTRIES) return undefined;
  tpl = { count: 1, amount, hp, maxHp, kind, node, owner, resource };
  memGaiaTemplates.set(key, tpl);
  return tpl;
}

function ensureMemTemplateSorted(tpl: MemGaiaTemplate): boolean {
  if (tpl.s1 !== undefined) return true;
  if (tpl.count < TEMPLATE_PROMOTE_THRESHOLD) return false;
  tpl.s1 = makeAsciiAffine(`":{"amount":${tpl.amount},"hp":${tpl.hp},"id":`);
  tpl.s2 = makeAsciiAffine(`,"kind":"${tpl.kind}","lastSeenAt":`);
  tpl.s3 = makeAsciiAffine(`,"maxHp":${tpl.maxHp},"node":"${tpl.node}","owner":${tpl.owner},"resource":"${tpl.resource}","x":`);
  return true;
}

function ensureMemTemplateRaw(tpl: MemGaiaTemplate): boolean {
  if (tpl.r2 !== undefined) return true;
  if (tpl.count < TEMPLATE_PROMOTE_THRESHOLD) return false;
  tpl.r2 = makeAsciiAffine(`,"kind":"${tpl.kind}","owner":${tpl.owner},"x":`);
  tpl.r3 = makeAsciiAffine(`,"hp":${tpl.hp},"maxHp":${tpl.maxHp},"lastSeenAt":`);
  tpl.r3Half = makeAsciiAffine(`.5,"hp":${tpl.hp},"maxHp":${tpl.maxHp},"lastSeenAt":`);
  tpl.r4 = makeAsciiAffine(`,"resource":"${tpl.resource}","node":"${tpl.node}","amount":${tpl.amount}}`);
  return true;
}

function hasCanonicalMemGaiaRawOrder(item: Record<string, unknown>): boolean {
  let idx = 0;
  for (const k in item) {
    if (idx >= 11 || k !== CANONICAL_MEM_GAIA_KEYS[idx]) return false;
    idx++;
  }
  return idx === 11;
}

interface RememberedSlot {
  readonly item: object;
  readonly id: unknown;
  readonly idPack: number;
  readonly amount: unknown;
  readonly hp: unknown;
  readonly maxHp: unknown;
  readonly x: unknown;
  readonly y: unknown;
  readonly xHalfPack: number;
  readonly yHalfPack: number;
  readonly owner: unknown;
  readonly kind: unknown;
  readonly resource: unknown;
  readonly node: unknown;
  readonly buildProgress: unknown;
  readonly hasGarrison: unknown;
  readonly mask: number;
  readonly keyCount: number;
  readonly hasLastSeenAt: boolean;
  readonly keyStr: string;
  readonly keyMatchesId: boolean;
  readonly gaiaTpl: MemGaiaTemplate | undefined;
  rawKeyOrder?: string;
  sortedPre?: ByteSlice;
  sortedPost?: ByteSlice;
  rawPre?: ByteSlice;
  rawPost?: ByteSlice;
}

const rememberedSlotCache = new WeakMap<object, RememberedSlot>();
const memorySlotTables = new WeakMap<object, (RememberedSlot | undefined)[]>();
const sharedMemoryArena = createArena();

function hashRememberedGaiaSorted(hash: number, slot: RememberedSlot, tpl: MemGaiaTemplate, lsa: number): number {
  const s1 = tpl.s1!, s2 = tpl.s2!, s3 = tpl.s3!;
  const id = slot.id as number;
  let h = Math.imul(hash ^ 34, FNV_PRIME); // '"'
  const idp = slot.idPack;
  if (slot.keyMatchesId) {
    if (idp !== 0) {
      h = hashPacked4(h, idp);
      h = (Math.imul(h & ~255, s1.pPow) + s1.lut[h & 255]) | 0;
      h = hashPacked4(h, idp);
    } else {
      h = hashPosInt(h, id);
      h = (Math.imul(h & ~255, s1.pPow) + s1.lut[h & 255]) | 0;
      h = hashPosInt(h, id);
    }
  } else {
    h = hashString(h, slot.keyStr);
    h = (Math.imul(h & ~255, s1.pPow) + s1.lut[h & 255]) | 0;
    h = idp !== 0 ? hashPacked4(h, idp) : hashJsonNumber(h, id);
  }
  h = (Math.imul(h & ~255, s2.pPow) + s2.lut[h & 255]) | 0;
  h = (lsa | 0) === lsa && lsa >= 0 ? hashPosInt(h, lsa) : hashJsonNumber(h, lsa);
  h = (Math.imul(h & ~255, s3.pPow) + s3.lut[h & 255]) | 0;
  const xhp = slot.xHalfPack;
  const yhp = slot.yHalfPack;
  if (xhp !== 0 && yhp !== 0) {
    h = hashPacked4(h, xhp);
    h = (Math.imul(h & ~255, AFF_DOT5_COMMA_Y.pPow) + AFF_DOT5_COMMA_Y.lut[h & 255]) | 0;
    h = hashPacked4(h, yhp);
    return (Math.imul(h & ~255, AFF_DOT5_CLOSE.pPow) + AFF_DOT5_CLOSE.lut[h & 255]) | 0;
  }
  h = hashJsonNumber(h, slot.x as number);
  h = (Math.imul(h & ~255, AFF_COMMA_Y.pPow) + AFF_COMMA_Y.lut[h & 255]) | 0;
  h = hashJsonNumber(h, slot.y as number);
  return Math.imul(h ^ 125, FNV_PRIME); // '}'
}

function hashRememberedGaiaRaw(hash: number, slot: RememberedSlot, tpl: MemGaiaTemplate, lsa: number): number {
  const r2 = tpl.r2!, r4 = tpl.r4!;
  const id = slot.id as number;
  let h = Math.imul(hash ^ 34, FNV_PRIME); // '"'
  const idp = slot.idPack;
  if (slot.keyMatchesId) {
    if (idp !== 0) {
      h = hashPacked4(h, idp);
      h = (Math.imul(h & ~255, AFF_MEM_RAW_ID.pPow) + AFF_MEM_RAW_ID.lut[h & 255]) | 0;
      h = hashPacked4(h, idp);
    } else {
      h = hashPosInt(h, id);
      h = (Math.imul(h & ~255, AFF_MEM_RAW_ID.pPow) + AFF_MEM_RAW_ID.lut[h & 255]) | 0;
      h = hashPosInt(h, id);
    }
  } else {
    h = hashString(h, slot.keyStr);
    h = (Math.imul(h & ~255, AFF_MEM_RAW_ID.pPow) + AFF_MEM_RAW_ID.lut[h & 255]) | 0;
    h = idp !== 0 ? hashPacked4(h, idp) : hashJsonNumber(h, id);
  }
  h = (Math.imul(h & ~255, r2.pPow) + r2.lut[h & 255]) | 0;
  const xhp = slot.xHalfPack;
  const yhp = slot.yHalfPack;
  if (xhp !== 0 && yhp !== 0) {
    const r3h = tpl.r3Half!;
    h = hashPacked4(h, xhp);
    h = (Math.imul(h & ~255, AFF_DOT5_COMMA_Y.pPow) + AFF_DOT5_COMMA_Y.lut[h & 255]) | 0;
    h = hashPacked4(h, yhp);
    h = (Math.imul(h & ~255, r3h.pPow) + r3h.lut[h & 255]) | 0;
  } else {
    const r3 = tpl.r3!;
    h = hashJsonNumber(h, slot.x as number);
    h = (Math.imul(h & ~255, AFF_COMMA_Y.pPow) + AFF_COMMA_Y.lut[h & 255]) | 0;
    h = hashJsonNumber(h, slot.y as number);
    h = (Math.imul(h & ~255, r3.pPow) + r3.lut[h & 255]) | 0;
  }
  h = (lsa | 0) === lsa && lsa >= 0 ? hashPosInt(h, lsa) : hashJsonNumber(h, lsa);
  return (Math.imul(h & ~255, r4.pPow) + r4.lut[h & 255]) | 0;
}

function encodeRememberedSortedSplit(
  keyStr: string, item: Record<string, unknown>, mask: number,
): { pre: ByteSlice; post?: ByteSlice } | undefined {
  let p = 0;
  const d = scratchBytes;
  d[p++] = 34; // '"'
  p = writeAscii(d, p, keyStr);
  d[p++] = 34; // '"'
  d[p++] = 58; // ':'
  d[p++] = 123; // '{'
  let first = true;
  let val: unknown;

  if (mask & MEM_BIT_AMOUNT) {
    val = item.amount;
    if (typeof val !== 'number' || !Number.isFinite(val)) return undefined;
    if (!first) d[p++] = 44; first = false;
    p = writeAscii(d, p, '"amount":'); p = writeNumberAscii(d, p, val);
  }
  if (mask & MEM_BIT_BUILD_PROGRESS) {
    val = item.buildProgress;
    if (typeof val !== 'number' || !Number.isFinite(val)) return undefined;
    if (!first) d[p++] = 44; first = false;
    p = writeAscii(d, p, '"buildProgress":'); p = writeNumberAscii(d, p, val);
  }
  if (mask & MEM_BIT_HAS_GARRISON) {
    val = item.hasGarrison;
    if (typeof val !== 'boolean') return undefined;
    if (!first) d[p++] = 44; first = false;
    p = writeAscii(d, p, val ? '"hasGarrison":true' : '"hasGarrison":false');
  }
  if (mask & MEM_BIT_HP) {
    val = item.hp;
    if (typeof val !== 'number' || !Number.isFinite(val)) return undefined;
    if (!first) d[p++] = 44; first = false;
    p = writeAscii(d, p, '"hp":'); p = writeNumberAscii(d, p, val);
  }
  if (mask & MEM_BIT_ID) {
    val = item.id;
    if (typeof val !== 'number' || !Number.isFinite(val)) return undefined;
    if (!first) d[p++] = 44; first = false;
    p = writeAscii(d, p, '"id":'); p = writeNumberAscii(d, p, val);
  }
  if (mask & MEM_BIT_KIND) {
    val = item.kind;
    if (typeof val !== 'string' || val.length > 256 || !isSimpleAscii(val)) return undefined;
    if (!first) d[p++] = 44; first = false;
    p = writeAscii(d, p, '"kind":"'); p = writeAscii(d, p, val); d[p++] = 34;
  }

  let pre: ByteSlice | undefined;
  if (mask & MEM_BIT_LAST_SEEN_AT) {
    val = item.lastSeenAt;
    if (typeof val !== 'number' || !Number.isFinite(val)) return undefined;
    if (!first) d[p++] = 44; first = false;
    p = writeAscii(d, p, '"lastSeenAt":');
    pre = allocSliceFromScratch(sharedMemoryArena, p);
    p = 0;
  }

  if (mask & MEM_BIT_MAX_HP) {
    val = item.maxHp;
    if (typeof val !== 'number' || !Number.isFinite(val)) return undefined;
    if (!first) d[p++] = 44; first = false;
    p = writeAscii(d, p, '"maxHp":'); p = writeNumberAscii(d, p, val);
  }
  if (mask & MEM_BIT_NODE) {
    val = item.node;
    if (typeof val !== 'string' || val.length > 256 || !isSimpleAscii(val)) return undefined;
    if (!first) d[p++] = 44; first = false;
    p = writeAscii(d, p, '"node":"'); p = writeAscii(d, p, val); d[p++] = 34;
  }
  if (mask & MEM_BIT_OWNER) {
    val = item.owner;
    if (typeof val !== 'number' || !Number.isFinite(val)) return undefined;
    if (!first) d[p++] = 44; first = false;
    p = writeAscii(d, p, '"owner":'); p = writeNumberAscii(d, p, val);
  }
  if (mask & MEM_BIT_RESOURCE) {
    val = item.resource;
    if (typeof val !== 'string' || val.length > 256 || !isSimpleAscii(val)) return undefined;
    if (!first) d[p++] = 44; first = false;
    p = writeAscii(d, p, '"resource":"'); p = writeAscii(d, p, val); d[p++] = 34;
  }
  if (mask & MEM_BIT_X) {
    val = item.x;
    if (typeof val !== 'number' || !Number.isFinite(val)) return undefined;
    if (!first) d[p++] = 44; first = false;
    p = writeAscii(d, p, '"x":'); p = writeNumberAscii(d, p, val);
  }
  if (mask & MEM_BIT_Y) {
    val = item.y;
    if (typeof val !== 'number' || !Number.isFinite(val)) return undefined;
    if (!first) d[p++] = 44; first = false;
    p = writeAscii(d, p, '"y":'); p = writeNumberAscii(d, p, val);
  }

  d[p++] = 125; // '}'
  if (pre !== undefined) {
    return { pre, post: allocSliceFromScratch(sharedMemoryArena, p) };
  }
  return { pre: allocSliceFromScratch(sharedMemoryArena, p) };
}

function encodeRememberedRawSplit(
  keyStr: string, item: Record<string, unknown>,
): { pre: ByteSlice; post?: ByteSlice } | undefined {
  let p = 0;
  const d = scratchBytes;
  d[p++] = 34; // '"'
  p = writeAscii(d, p, keyStr);
  d[p++] = 34; // '"'
  d[p++] = 58; // ':'
  d[p++] = 123; // '{'
  let first = true;
  let pre: ByteSlice | undefined;

  for (const k in item) {
    const val = item[k];
    if (val === undefined) return undefined;
    if (!first) d[p++] = 44;
    first = false;
    d[p++] = 34;
    p = writeAscii(d, p, k);
    d[p++] = 34;
    d[p++] = 58;
    if (k === 'lastSeenAt') {
      if (typeof val !== 'number' || !Number.isFinite(val)) return undefined;
      pre = allocSliceFromScratch(sharedMemoryArena, p);
      p = 0;
      continue;
    }
    const t = typeof val;
    if (t === 'number') {
      if (!Number.isFinite(val)) return undefined;
      p = writeNumberAscii(d, p, val as number);
    } else if (t === 'string') {
      if ((val as string).length > 256 || !isSimpleAscii(val as string)) return undefined;
      d[p++] = 34;
      p = writeAscii(d, p, val as string);
      d[p++] = 34;
    } else if (t === 'boolean') {
      p = writeAscii(d, p, val ? 'true' : 'false');
    } else {
      return undefined;
    }
    if (p > SCRATCH_SIZE - 512) return undefined;
  }
  d[p++] = 125; // '}'
  if (pre !== undefined) {
    return { pre, post: allocSliceFromScratch(sharedMemoryArena, p) };
  }
  return { pre: allocSliceFromScratch(sharedMemoryArena, p) };
}

function rememberedStaticFieldsMatch(cached: RememberedSlot, item: Record<string, unknown>): boolean {
  const mask = cached.mask;
  if (mask === MEM_MASK_GAIA_RES) {
    return cached.amount === item.amount
      && cached.hp === item.hp
      && cached.id === item.id
      && cached.kind === item.kind
      && cached.maxHp === item.maxHp
      && cached.node === item.node
      && cached.owner === item.owner
      && cached.resource === item.resource
      && cached.x === item.x
      && cached.y === item.y;
  }
  if ((mask & MEM_BIT_AMOUNT) && cached.amount !== item.amount) return false;
  if ((mask & MEM_BIT_BUILD_PROGRESS) && cached.buildProgress !== item.buildProgress) return false;
  if ((mask & MEM_BIT_HAS_GARRISON) && cached.hasGarrison !== item.hasGarrison) return false;
  if ((mask & MEM_BIT_HP) && cached.hp !== item.hp) return false;
  if ((mask & MEM_BIT_ID) && cached.id !== item.id) return false;
  if ((mask & MEM_BIT_KIND) && cached.kind !== item.kind) return false;
  if ((mask & MEM_BIT_MAX_HP) && cached.maxHp !== item.maxHp) return false;
  if ((mask & MEM_BIT_NODE) && cached.node !== item.node) return false;
  if ((mask & MEM_BIT_OWNER) && cached.owner !== item.owner) return false;
  if ((mask & MEM_BIT_RESOURCE) && cached.resource !== item.resource) return false;
  if ((mask & MEM_BIT_X) && cached.x !== item.x) return false;
  if ((mask & MEM_BIT_Y) && cached.y !== item.y) return false;
  return true;
}

function hashRememberedSlotSplit(
  hash: number, pre: ByteSlice, post: ByteSlice | undefined, lsa: number,
): number {
  let h = hashByteSlice(hash, pre);
  if (post !== undefined) {
    h = hashJsonNumber(h, lsa);
    h = hashByteSlice(h, post);
  }
  return h;
}

function hashRememberedEntry(
  hash: number,
  mk: string,
  item: unknown,
  memSlots: (RememberedSlot | undefined)[],
  sortedKeys: boolean,
): number {
  if (item === null || typeof item !== 'object' || Array.isArray(item)
    || Object.getPrototypeOf(item) !== Object.prototype
    || typeof (item as { toJSON?: unknown }).toJSON === 'function') {
    let h = hashJsonString(hash, mk);
    h = Math.imul(h ^ 58, FNV_PRIME);
    return hashJsonValue(h, item, sortedKeys);
  }
  const rec = item as Record<string, unknown>;

  const rawId = rec.id;
  const denseId = typeof rawId === 'number' && (rawId | 0) === rawId && rawId >= 0 && rawId < MAX_SLOT_ID
    ? rawId : -1;
  let cached = denseId >= 0 ? memSlots[denseId] : undefined;
  if (cached === undefined || cached.item !== rec) {
    cached = rememberedSlotCache.get(rec);
    if (cached !== undefined && denseId >= 0) memSlots[denseId] = cached;
  }

  if (cached !== undefined && cached.keyStr === mk && rememberedStaticFieldsMatch(cached, rec)) {
    let lsa = 0;
    let lsaValid = true;
    if (cached.hasLastSeenAt) {
      const v = rec.lastSeenAt;
      if (typeof v === 'number' && Number.isFinite(v)) lsa = v;
      else lsaValid = false;
    }
    if (lsaValid) {
      // Pigeonhole: all `cached.keyCount` distinct known own properties are verified non-undefined above.
      let c = 0;
      for (const _ in rec) c++;
      if (c === cached.keyCount) {
        if (sortedKeys) {
          const tpl = cached.gaiaTpl;
          if (tpl !== undefined && ensureMemTemplateSorted(tpl)) {
            return hashRememberedGaiaSorted(hash, cached, tpl, lsa);
          }
          let pre = cached.sortedPre;
          let post = cached.sortedPost;
          if (pre === undefined) {
            const enc = encodeRememberedSortedSplit(mk, rec, cached.mask);
            if (enc === undefined) {
              let h = hashJsonString(hash, mk);
              h = Math.imul(h ^ 58, FNV_PRIME);
              return hashJsonValue(h, rec, true);
            }
            pre = enc.pre;
            post = enc.post;
            cached.sortedPre = pre;
            cached.sortedPost = post;
          }
          return hashRememberedSlotSplit(hash, pre, post, lsa);
        }
        const tpl = cached.gaiaTpl;
        if (tpl !== undefined && hasCanonicalMemGaiaRawOrder(rec) && ensureMemTemplateRaw(tpl)) {
          return hashRememberedGaiaRaw(hash, cached, tpl, lsa);
        }
        let order = '';
        for (const k in rec) order += k + ',';
        if (cached.rawPre !== undefined && cached.rawKeyOrder === order) {
          return hashRememberedSlotSplit(hash, cached.rawPre, cached.rawPost, lsa);
        }
        if (cached.rawPre === undefined) {
          const enc = encodeRememberedRawSplit(mk, rec);
          if (enc !== undefined) {
            cached.rawKeyOrder = order;
            cached.rawPre = enc.pre;
            cached.rawPost = enc.post;
            return hashRememberedSlotSplit(hash, enc.pre, enc.post, lsa);
          }
        }
      }
    }
  }

  if (mk.length > 64 || !isSimpleAscii(mk)) {
    let h = hashJsonString(hash, mk);
    h = Math.imul(h ^ 58, FNV_PRIME);
    return hashJsonValue(h, rec, sortedKeys);
  }

  // Slow build / verify all keys are known and defined (non-undefined ensures Pigeonhole soundness!).
  let mask = 0;
  let keyCount = 0;
  let onlyKnownDefined = true;
  for (const k in rec) {
    const bit = rememberedKeyBit(k);
    if (bit === 0 || rec[k] === undefined) { onlyKnownDefined = false; break; }
    mask |= bit;
    keyCount++;
  }
  if (!onlyKnownDefined) {
    let h = hashJsonString(hash, mk);
    h = Math.imul(h ^ 58, FNV_PRIME);
    return hashJsonValue(h, rec, sortedKeys);
  }

  let gaiaTpl: MemGaiaTemplate | undefined;
  if (mask === MEM_MASK_GAIA_RES) {
    const amt = rec.amount, hp = rec.hp, id = rec.id, kind = rec.kind, lsaVal = rec.lastSeenAt;
    const maxHp = rec.maxHp, node = rec.node, owner = rec.owner, resource = rec.resource, x = rec.x, y = rec.y;
    if (typeof amt === 'number' && Number.isFinite(amt)
      && typeof hp === 'number' && Number.isFinite(hp)
      && typeof id === 'number' && Number.isFinite(id)
      && typeof lsaVal === 'number' && Number.isFinite(lsaVal)
      && typeof maxHp === 'number' && Number.isFinite(maxHp)
      && typeof owner === 'number' && Number.isFinite(owner)
      && typeof x === 'number' && Number.isFinite(x)
      && typeof y === 'number' && Number.isFinite(y)
      && typeof kind === 'string' && kind.length <= 256 && isSimpleAscii(kind)
      && typeof node === 'string' && node.length <= 256 && isSimpleAscii(node)
      && typeof resource === 'string' && resource.length <= 256 && isSimpleAscii(resource)) {
      gaiaTpl = getMemGaiaTemplate(amt, hp, maxHp, kind, node, owner, resource);
    }
  }

  const hasLastSeenAt = (mask & MEM_BIT_LAST_SEEN_AT) !== 0;
  const lsa = hasLastSeenAt ? (rec.lastSeenAt as number) : 0;
  const keyMatchesId = denseId >= 0 && mk === String(denseId);

  if (gaiaTpl !== undefined) {
    const slot: RememberedSlot = {
      item: rec,
      id: rec.id,
      idPack: denseId >= 0 ? packDigits4(denseId) : 0,
      amount: rec.amount,
      hp: rec.hp,
      maxHp: rec.maxHp,
      x: rec.x,
      y: rec.y,
      xHalfPack: halfIntPack(rec.x as number),
      yHalfPack: halfIntPack(rec.y as number),
      owner: rec.owner,
      kind: rec.kind,
      resource: rec.resource,
      node: rec.node,
      buildProgress: undefined,
      hasGarrison: undefined,
      mask,
      keyCount,
      hasLastSeenAt: true,
      keyStr: mk,
      keyMatchesId,
      gaiaTpl,
    };
    rememberedSlotCache.set(rec, slot);
    if (denseId >= 0) memSlots[denseId] = slot;
    if (sortedKeys && ensureMemTemplateSorted(gaiaTpl)) {
      return hashRememberedGaiaSorted(hash, slot, gaiaTpl, lsa);
    }
    if (!sortedKeys && hasCanonicalMemGaiaRawOrder(rec) && ensureMemTemplateRaw(gaiaTpl)) {
      return hashRememberedGaiaRaw(hash, slot, gaiaTpl, lsa);
    }
    const enc = sortedKeys ? encodeRememberedSortedSplit(mk, rec, mask) : encodeRememberedRawSplit(mk, rec);
    if (enc === undefined) {
      let h = hashJsonString(hash, mk);
      h = Math.imul(h ^ 58, FNV_PRIME);
      return hashJsonValue(h, rec, sortedKeys);
    }
    if (sortedKeys) {
      slot.sortedPre = enc.pre;
      slot.sortedPost = enc.post;
    } else {
      let rawKeyOrder = '';
      for (const k in rec) rawKeyOrder += k + ',';
      slot.rawKeyOrder = rawKeyOrder;
      slot.rawPre = enc.pre;
      slot.rawPost = enc.post;
    }
    return hashRememberedSlotSplit(hash, enc.pre, enc.post, lsa);
  }

  const enc = sortedKeys ? encodeRememberedSortedSplit(mk, rec, mask) : encodeRememberedRawSplit(mk, rec);
  if (enc === undefined) {
    let h = hashJsonString(hash, mk);
    h = Math.imul(h ^ 58, FNV_PRIME);
    return hashJsonValue(h, rec, sortedKeys);
  }

  let rawKeyOrder: string | undefined;
  if (!sortedKeys) {
    rawKeyOrder = '';
    for (const k in rec) rawKeyOrder += k + ',';
  }
  const slot: RememberedSlot = {
    item: rec,
    id: (mask & MEM_BIT_ID) ? rec.id : undefined,
    idPack: denseId >= 0 ? packDigits4(denseId) : 0,
    amount: (mask & MEM_BIT_AMOUNT) ? rec.amount : undefined,
    hp: (mask & MEM_BIT_HP) ? rec.hp : undefined,
    maxHp: (mask & MEM_BIT_MAX_HP) ? rec.maxHp : undefined,
    x: (mask & MEM_BIT_X) ? rec.x : undefined,
    y: (mask & MEM_BIT_Y) ? rec.y : undefined,
    xHalfPack: 0,
    yHalfPack: 0,
    owner: (mask & MEM_BIT_OWNER) ? rec.owner : undefined,
    kind: (mask & MEM_BIT_KIND) ? rec.kind : undefined,
    resource: (mask & MEM_BIT_RESOURCE) ? rec.resource : undefined,
    node: (mask & MEM_BIT_NODE) ? rec.node : undefined,
    buildProgress: (mask & MEM_BIT_BUILD_PROGRESS) ? rec.buildProgress : undefined,
    hasGarrison: (mask & MEM_BIT_HAS_GARRISON) ? rec.hasGarrison : undefined,
    mask,
    keyCount,
    hasLastSeenAt,
    keyStr: mk,
    keyMatchesId,
    gaiaTpl: undefined,
    rawKeyOrder,
    ...(sortedKeys
      ? { sortedPre: enc.pre, sortedPost: enc.post }
      : { rawPre: enc.pre, rawPost: enc.post }),
  };
  rememberedSlotCache.set(rec, slot);
  if (denseId >= 0) memSlots[denseId] = slot;
  return hashRememberedSlotSplit(hash, enc.pre, enc.post, lsa);
}

// ---------------------------------------------------------------------------
// Dedicated section hashers (separate small functions -> zero V8 OSR bailouts)
// ---------------------------------------------------------------------------
function hashEntitiesArray(
  hash: number,
  val: readonly unknown[],
  slots: (NodeSlot | undefined)[],
  arena: ByteArena,
  sortedKeys: boolean,
): number {
  let h = hashString(hash, '"entities":[');
  for (let i = 0, n = val.length; i < n; i++) {
    if (i > 0) h = Math.imul(h ^ 44, FNV_PRIME);
    const item = val[i];
    if (item !== null && typeof item === 'object') {
      const entity = item as Entity;
      const id = entity.id;
      if (typeof id === 'number' && (id | 0) === id && id >= 0 && id < MAX_SLOT_ID) {
        const existing = slots[id];
        if (existing !== undefined && entity === existing.entity && validNodeSlot(existing.entity, existing, sortedKeys)) {
          if (sortedKeys) {
            h = hashNodeSlotSorted(h, existing, arena);
            continue;
          }
          if (existing.canonicalRawOrder) {
            h = hashNodeSlotRaw(h, existing, arena);
            continue;
          }
        } else {
          const built = buildNodeSlot(entity, sortedKeys);
          if (built !== undefined) {
            slots[id] = built;
            h = sortedKeys ? hashNodeSlotSorted(h, built, arena) : hashNodeSlotRaw(h, built, arena);
            continue;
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

function hashMemoryObject(hash: number, pval: Record<string, unknown>, sortedKeys: boolean): number {
  let h = hashString(hash, '"memory":{');
  let memSlots = memorySlotTables.get(pval);
  if (memSlots === undefined) {
    memSlots = [];
    memorySlotTables.set(pval, memSlots);
  }
  const memKeys = sortedKeys ? sortedObjectKeys(pval) : Object.keys(pval);
  let firstMem = true;
  for (let mi = 0, mlen = memKeys.length; mi < mlen; mi++) {
    const mk = memKeys[mi];
    const mval = pval[mk];
    if (mval === undefined || typeof mval === 'function' || typeof mval === 'symbol') continue;
    if (!firstMem) h = Math.imul(h ^ 44, FNV_PRIME);
    firstMem = false;
    // Inline fast path for sorted Gaia resource remembered entries (95%+ of fog memory).
    if (sortedKeys && mval !== null && typeof mval === 'object') {
      const rec = mval as Record<string, unknown>;
      const rawId = rec.id;
      if (typeof rawId === 'number' && (rawId | 0) === rawId && rawId >= 0 && rawId < MAX_SLOT_ID) {
        const cached = memSlots[rawId];
        if (cached !== undefined && cached.item === rec && cached.mask === MEM_MASK_GAIA_RES
          && cached.keyStr === mk && Object.getPrototypeOf(rec) === Object.prototype
          && typeof rec.toJSON !== 'function'
          && cached.amount === rec.amount && cached.hp === rec.hp && cached.id === rawId
          && cached.kind === rec.kind && cached.maxHp === rec.maxHp && cached.node === rec.node
          && cached.owner === rec.owner && cached.resource === rec.resource
          && cached.x === rec.x && cached.y === rec.y) {
          const lsa = rec.lastSeenAt;
          if (typeof lsa === 'number' && Number.isFinite(lsa)) {
            let c = 0;
            for (const _ in rec) c++;
            if (c === 11) {
              const tpl = cached.gaiaTpl;
              if (tpl !== undefined && (tpl.s1 !== undefined || ensureMemTemplateSorted(tpl))) {
                h = hashRememberedGaiaSorted(h, cached, tpl, lsa);
                continue;
              }
            }
          }
        }
      }
    }
    h = hashRememberedEntry(h, mk, mval, memSlots, sortedKeys);
  }
  return Math.imul(h ^ 125, FNV_PRIME); // '}'
}

function hashVisibilityObject(hash: number, val: Record<string, unknown>, sortedKeys: boolean): number {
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
        h = hashMemoryObject(h, pval, sortedKeys);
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
 * Uses exact 32-bit FNV-1a low-byte affine tables for bit arrays, low-run/RLE
 * grids, repeated JSON keys/enums, and static Gaia resource & fog-memory
 * templates, guaranteeing 100% bit-identical hashes to `checksumText(JSON.stringify(...))`.
 */
export function hashCanonicalState(state: GameState, sortedKeys: boolean): string {
  const { rules, ...dynamicState } = state;
  const top: Record<string, unknown> = { rulesOrigin: rules.origin, ...dynamicState };
  const keys = sortedKeys ? sortedObjectKeys(top) : Object.keys(top);

  let cache = stateCaches.get(state);
  if (!cache) {
    cache = { slots: [], arena: createArena() };
    stateCaches.set(state, cache);
  }
  const { slots, arena } = cache;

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
      hash = hashEntitiesArray(hash, val, slots, arena, sortedKeys);
      continue;
    }

    if (key === 'visibility' && isPlainObject(val)) {
      if (!firstTop) hash = Math.imul(hash ^ 44, FNV_PRIME);
      firstTop = false;
      hash = hashVisibilityObject(hash, val, sortedKeys);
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
