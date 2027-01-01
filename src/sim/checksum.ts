import type { Entity, GameState } from './types';

const FNV_OFFSET = 0x811c9dc5;
const FNV_PRIME = 0x01000193;
const NODE_KEYS = [
  'id', 'kind', 'owner', 'position', 'hp', 'maxHp',
  'radius', 'activity', 'order', 'resourceKind', 'amount', 'node',
] as const;
const MAX_SLOT_ID = 262_144;
const GRID_CACHE_MIN_LENGTH = 256;
const ARENA_CHUNK_SIZE = 262_144;
const SCRATCH_SIZE = 4096;
const scratchBytes = new Uint8Array(SCRATCH_SIZE);
const numScratch = new Uint8Array(16);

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

function hashBytes(hash: number, bytes: Uint8Array): number {
  let h = hash | 0;
  for (let i = 0, len = bytes.length; i < len; i++) {
    h = Math.imul(h ^ bytes[i], FNV_PRIME);
  }
  return h;
}

function hashByteSlice(hash: number, bytes: Uint8Array, start: number, end: number): number {
  let h = hash | 0;
  for (let i = start; i < end; i++) {
    h = Math.imul(h ^ bytes[i], FNV_PRIME);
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
  // Zero keys are array indices -> fast inline sort for 2-3 keys, else `.sort()`.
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

function hashJsonString(hash: number, text: string): number {
  let h = hash | 0;
  if (isSimpleAscii(text)) {
    h = Math.imul(h ^ 34, FNV_PRIME);
    for (let i = 0, len = text.length; i < len; i++) {
      h = Math.imul(h ^ text.charCodeAt(i), FNV_PRIME);
    }
    return Math.imul(h ^ 34, FNV_PRIME);
  }
  return hashString(h, JSON.stringify(text));
}

function hashJsonNumber(hash: number, value: number): number {
  let h = hash | 0;
  if (!Number.isFinite(value)) return hashString(h, 'null');
  if (value === 0) return Math.imul(h ^ 48, FNV_PRIME);
  if ((value | 0) === value && value > 0 && value < 1_000_000) {
    let n = value;
    let len = 0;
    while (n > 0) {
      const q = (n / 10) | 0;
      numScratch[len++] = 48 + (n - q * 10);
      n = q;
    }
    for (let i = len - 1; i >= 0; i--) {
      h = Math.imul(h ^ numScratch[i], FNV_PRIME);
    }
    return h;
  }
  return hashString(h, String(value));
}

/** Direct streaming JSON FNV-1a hasher: zero `orderedSnapshotValue` cloning and zero string allocations. */
function hashJsonValue(hash: number, value: unknown, sortedKeys: boolean): number {
  if (value === null) return hashString(hash, 'null');
  const t = typeof value;
  if (t === 'number') return hashJsonNumber(hash, value as number);
  if (t === 'string') return hashJsonString(hash, value as string);
  if (t === 'boolean') return hashString(hash, value ? 'true' : 'false');
  if (t !== 'object') return hashString(hash, 'null');
  if (isPlainArray(value)) {
    let h = Math.imul(hash ^ 91, FNV_PRIME); // '['
    for (let i = 0, len = value.length; i < len; i++) {
      if (i > 0) h = Math.imul(h ^ 44, FNV_PRIME);
      const item = value[i];
      if (item === undefined || typeof item === 'function' || typeof item === 'symbol') {
        h = hashString(h, 'null');
      } else {
        h = hashJsonValue(h, item, sortedKeys);
      }
    }
    return Math.imul(h ^ 93, FNV_PRIME); // ']'
  }
  if (isPlainObject(value)) {
    // Fast path for `{ x, y }` Point objects (thousands of path waypoints / positions / targets).
    if (sortedKeys) {
      const px = value.x;
      if (typeof px === 'number') {
        const py = value.y;
        if (typeof py === 'number' && Object.keys(value).length === 2) {
          let h = hashString(hash, '{"x":');
          h = hashJsonNumber(h, px);
          h = hashString(h, ',"y":');
          h = hashJsonNumber(h, py);
          return Math.imul(h ^ 125, FNV_PRIME);
        }
      }
    }
    let h = Math.imul(hash ^ 123, FNV_PRIME); // '{'
    const keys = sortedKeys ? sortedObjectKeys(value) : Object.keys(value);
    let first = true;
    for (let i = 0, len = keys.length; i < len; i++) {
      const k = keys[i];
      const v = value[k];
      if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue;
      if (!first) h = Math.imul(h ^ 44, FNV_PRIME);
      first = false;
      h = hashJsonString(h, k);
      h = Math.imul(h ^ 58, FNV_PRIME); // ':'
      h = hashJsonValue(h, v, sortedKeys);
    }
    return Math.imul(h ^ 125, FNV_PRIME); // '}'
  }
  const s = JSON.stringify(sortedKeys ? orderedSnapshotValue(value) : value) ?? 'null';
  return hashString(hash, s);
}

// ---------------------------------------------------------------------------
// Contiguous byte arena for cached ASCII slices (zero per-slot Uint8Array GC)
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

function allocSlice(arena: ByteArena, len: number): ByteSlice {
  if (len > ARENA_CHUNK_SIZE) {
    const buf = new Uint8Array(len);
    return { buf, start: 0, end: len };
  }
  if (arena.offset + len > arena.buf.length) {
    arena.buf = new Uint8Array(ARENA_CHUNK_SIZE);
    arena.offset = 0;
  }
  const start = arena.offset;
  arena.offset = start + len;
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
  if ((value | 0) === value && value > 0 && value < 1_000_000) {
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
// Immutable map-grid cache (terrain, elevation, landIds)
// ---------------------------------------------------------------------------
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
  readonly bytes: Uint8Array;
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

function encodeSimpleIntGrid(arr: readonly unknown[]): Uint8Array | undefined {
  const len = arr.length;
  const tmp = new Uint8Array(len * 3 + 2);
  let p = 0;
  tmp[p++] = 91; // '['
  for (let i = 0; i < len; i++) {
    if (i > 0) tmp[p++] = 44; // ','
    const v = arr[i];
    if (typeof v !== 'number' || (v | 0) !== v || v < 0 || v >= 100) {
      return undefined;
    }
    if (v < 10) {
      tmp[p++] = 48 + v;
    } else {
      const tens = (v * 0.1) | 0;
      tmp[p++] = 48 + tens;
      tmp[p++] = 48 + (v - tens * 10);
    }
  }
  tmp[p++] = 93; // ']'
  return p === tmp.length ? tmp : tmp.slice(0, p);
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
  const cached = gridCache.get(arr);
  if (cached !== undefined && cached.length === len
    && cached.s0 === arr[0] && cached.s1 === arr[1] && cached.s2 === arr[2]
    && cached.s3 === arr[i3] && cached.s4 === arr[i4] && cached.s5 === arr[i5]
    && cached.s6 === arr[i6] && cached.s7 === arr[i7] && cached.s8 === arr[i8]) {
    if (cached.hasPrefix && cached.prefixInHash === hash) return cached.prefixOutHash;
    const out = hashBytes(hash, cached.bytes);
    cached.prefixInHash = hash;
    cached.prefixOutHash = out;
    cached.hasPrefix = true;
    return out;
  }
  const encoded = encodeSimpleIntGrid(arr);
  if (encoded === undefined) return hashIntArraySlow(hash, arr, sortedKeys);
  const out = hashBytes(hash, encoded);
  gridCache.set(arr, {
    length: len,
    s0: arr[0], s1: arr[1], s2: arr[2],
    s3: arr[i3], s4: arr[i4], s5: arr[i5],
    s6: arr[i6], s7: arr[i7], s8: arr[i8],
    bytes: encoded,
    prefixInHash: hash,
    prefixOutHash: out,
    hasPrefix: true,
  });
  return out;
}

// ---------------------------------------------------------------------------
// Monomorphic zero-call 0/1 bit-array FNV-1a hasher (visibility.explored / visible)
// ---------------------------------------------------------------------------
let bitFailIndex = -1;
let bitFailHash = 0;

function hashBitArrayFast(hash: number, arr: readonly number[]): number {
  const len = arr.length;
  let h = Math.imul(hash ^ 91, FNV_PRIME); // '['
  if (len > 0) {
    let v = arr[0];
    if (v !== 0 && v !== 1) { bitFailIndex = 0; bitFailHash = h; return 0; }
    h = Math.imul(h ^ (48 + v), FNV_PRIME);
    for (let i = 1; i < len; i++) {
      v = arr[i];
      if (v !== 0 && v !== 1) { bitFailIndex = i; bitFailHash = h; return 0; }
      h = Math.imul(h ^ 44, FNV_PRIME); // ','
      h = Math.imul(h ^ (48 + v), FNV_PRIME);
    }
  }
  bitFailIndex = -1;
  return Math.imul(h ^ 93, FNV_PRIME); // ']'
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
  const h = hashBitArrayFast(hash, arr as readonly number[]);
  if (bitFailIndex === -1) return h;
  const idx = bitFailIndex;
  bitFailIndex = -1;
  return hashBitArraySlowFrom(bitFailHash, arr, idx, sortedKeys);
}

// ---------------------------------------------------------------------------
// Static resource NodeSlot cache (lazily encodes sorted/raw into state arena)
// ---------------------------------------------------------------------------
interface NodeSlot {
  readonly entity: Entity;
  readonly pos: object;
  readonly ord: object;
  readonly id: number;
  readonly x: number;
  readonly y: number;
  readonly hp: number;
  readonly maxHp: number;
  readonly radius: number;
  readonly amount: number;
  readonly resourceKind: string;
  readonly node: string;
  readonly canonicalRawOrder: boolean;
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
  const slice = allocSlice(arena, p);
  slice.buf.set(d.subarray(0, p), slice.start);
  return slice;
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
  const slice = allocSlice(arena, p);
  slice.buf.set(d.subarray(0, p), slice.start);
  return slice;
}

function buildNodeSlot(e: Entity, arena: ByteArena, sortedKeys: boolean): NodeSlot | undefined {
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
  const slot: NodeSlot = {
    entity: e,
    pos,
    ord,
    id: e.id,
    x: pos.x,
    y: pos.y,
    hp: e.hp,
    maxHp: e.maxHp,
    radius: e.radius,
    amount: e.amount,
    resourceKind: e.resourceKind,
    node: e.node,
    canonicalRawOrder: keyStatus === 2,
  };
  if (sortedKeys) slot.sorted = encodeNodeSorted(arena, slot);
  else slot.raw = encodeNodeRaw(arena, slot);
  return slot;
}

// ---------------------------------------------------------------------------
// Remembered fog-memory cache (zero Set.has / JSON.stringify; key baked in)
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

interface RememberedSlot {
  readonly id: unknown;
  readonly lastSeenAt: unknown;
  readonly amount: unknown;
  readonly hp: unknown;
  readonly maxHp: unknown;
  readonly x: unknown;
  readonly y: unknown;
  readonly owner: unknown;
  readonly kind: unknown;
  readonly resource: unknown;
  readonly node: unknown;
  readonly buildProgress: unknown;
  readonly hasGarrison: unknown;
  readonly mask: number;
  readonly keyCount: number;
  readonly keyStr: string; // e.g. "1234" when baked into sortedWithKey / rawWithKey
  readonly rawKeyOrder: string;
  sortedWithKey?: ByteSlice;
  rawWithKey?: ByteSlice;
}

const rememberedSlotCache = new WeakMap<object, RememberedSlot>();
const sharedMemoryArena: ByteArena = { buf: new Uint8Array(ARENA_CHUNK_SIZE), offset: 0 };

function encodeRememberedSortedWithKey(keyStr: string, item: Record<string, unknown>, mask: number): ByteSlice | undefined {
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
  if (mask & MEM_BIT_LAST_SEEN_AT) {
    val = item.lastSeenAt;
    if (typeof val !== 'number' || !Number.isFinite(val)) return undefined;
    if (!first) d[p++] = 44; first = false;
    p = writeAscii(d, p, '"lastSeenAt":'); p = writeNumberAscii(d, p, val);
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
  const slice = allocSlice(sharedMemoryArena, p);
  slice.buf.set(d.subarray(0, p), slice.start);
  return slice;
}

function encodeRememberedRawWithKey(keyStr: string, item: Record<string, unknown>): ByteSlice | undefined {
  let p = 0;
  const d = scratchBytes;
  d[p++] = 34; // '"'
  p = writeAscii(d, p, keyStr);
  d[p++] = 34; // '"'
  d[p++] = 58; // ':'
  d[p++] = 123; // '{'
  let first = true;
  for (const k in item) {
    const val = item[k];
    if (val === undefined) return undefined; // only cache strictly defined own keys
    if (!first) d[p++] = 44;
    first = false;
    d[p++] = 34;
    p = writeAscii(d, p, k);
    d[p++] = 34;
    d[p++] = 58;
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
  const slice = allocSlice(sharedMemoryArena, p);
  slice.buf.set(d.subarray(0, p), slice.start);
  return slice;
}

function hashRememberedEntry(hash: number, mk: string, item: unknown, sortedKeys: boolean): number {
  if (!isPlainObject(item)) {
    let h = hashJsonString(hash, mk);
    h = Math.imul(h ^ 58, FNV_PRIME);
    return hashJsonValue(h, item, sortedKeys);
  }

  const cached = rememberedSlotCache.get(item);
  if (cached !== undefined && cached.keyStr === mk
    && cached.id === item.id
    && cached.lastSeenAt === item.lastSeenAt && cached.amount === item.amount
    && cached.hp === item.hp && cached.maxHp === item.maxHp
    && cached.x === item.x && cached.y === item.y
    && cached.owner === item.owner && cached.kind === item.kind
    && cached.resource === item.resource && cached.node === item.node
    && cached.buildProgress === item.buildProgress && cached.hasGarrison === item.hasGarrison) {
    let c = 0;
    for (const _ in item) c++;
    if (c === cached.keyCount) {
      if (sortedKeys) {
        let slice = cached.sortedWithKey;
        if (slice === undefined) {
          slice = encodeRememberedSortedWithKey(mk, item, cached.mask);
          if (slice === undefined) {
            let h = hashJsonString(hash, mk);
            h = Math.imul(h ^ 58, FNV_PRIME);
            return hashJsonValue(h, item, true);
          }
          cached.sortedWithKey = slice;
        }
        return hashByteSlice(hash, slice.buf, slice.start, slice.end);
      }
      let order = '';
      for (const k in item) order += k + ',';
      if (cached.rawWithKey !== undefined && cached.rawKeyOrder === order) {
        return hashByteSlice(hash, cached.rawWithKey.buf, cached.rawWithKey.start, cached.rawWithKey.end);
      }
    }
  }

  if (mk.length > 64 || !isSimpleAscii(mk)) {
    let h = hashJsonString(hash, mk);
    h = Math.imul(h ^ 58, FNV_PRIME);
    return hashJsonValue(h, item, sortedKeys);
  }

  // Slow build / verify all keys are known and defined (non-undefined ensures Pigeonhole soundness!).
  let mask = 0;
  let keyCount = 0;
  let onlyKnownDefined = true;
  for (const k in item) {
    const bit = rememberedKeyBit(k);
    if (bit === 0 || item[k] === undefined) { onlyKnownDefined = false; break; }
    mask |= bit;
    keyCount++;
  }
  if (!onlyKnownDefined) {
    let h = hashJsonString(hash, mk);
    h = Math.imul(h ^ 58, FNV_PRIME);
    return hashJsonValue(h, item, sortedKeys);
  }

  const slice = sortedKeys ? encodeRememberedSortedWithKey(mk, item, mask) : encodeRememberedRawWithKey(mk, item);
  if (slice === undefined) {
    let h = hashJsonString(hash, mk);
    h = Math.imul(h ^ 58, FNV_PRIME);
    return hashJsonValue(h, item, sortedKeys);
  }

  let rawKeyOrder = '';
  if (!sortedKeys) {
    for (const k in item) rawKeyOrder += k + ',';
  }
  const slot: RememberedSlot = {
    id: item.id,
    lastSeenAt: item.lastSeenAt,
    amount: item.amount,
    hp: item.hp,
    maxHp: item.maxHp,
    x: item.x,
    y: item.y,
    owner: item.owner,
    kind: item.kind,
    resource: item.resource,
    node: item.node,
    buildProgress: item.buildProgress,
    hasGarrison: item.hasGarrison,
    mask,
    keyCount,
    keyStr: mk,
    rawKeyOrder,
    ...(sortedKeys ? { sortedWithKey: slice } : { rawWithKey: slice }),
  };
  rememberedSlotCache.set(item, slot);
  return hashByteSlice(hash, slice.buf, slice.start, slice.end);
}

/**
 * Streaming FNV-1a over the canonical JSON snapshot (#386, #443).
 * Avoids allocating multi-megabyte snapshot strings, caches immutable grid
 * encodings and prefix hashes, uses a contiguous arena for static Gaia
 * resource nodes and fog memory, and streams dynamic objects directly into
 * FNV-1a while guaranteeing 100% bit-identical hashes to `checksumText(JSON.stringify(...))`.
 */
export function hashCanonicalState(state: GameState, sortedKeys: boolean): string {
  const { rules, ...dynamicState } = state;
  const top: Record<string, unknown> = { rulesOrigin: rules.origin, ...dynamicState };
  const keys = sortedKeys ? sortedObjectKeys(top) : Object.keys(top);

  let cache = stateCaches.get(state);
  if (!cache) {
    cache = { slots: [], arena: { buf: new Uint8Array(ARENA_CHUNK_SIZE), offset: 0 } };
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
      hash = hashJsonString(hash, key);
      hash = Math.imul(hash ^ 58, FNV_PRIME); // ':'
      hash = hashGridArray(hash, val, sortedKeys);
      continue;
    }

    if (key === 'entities' && isPlainArray(val)) {
      if (!firstTop) hash = Math.imul(hash ^ 44, FNV_PRIME);
      firstTop = false;
      hash = hashString(hash, '"entities":[');
      for (let i = 0, n = val.length; i < n; i++) {
        if (i > 0) hash = Math.imul(hash ^ 44, FNV_PRIME);
        const item = val[i];
        let slice: ByteSlice | undefined;
        if (item !== null && typeof item === 'object') {
          const entity = item as Entity;
          const id = entity.id;
          if (typeof id === 'number' && (id | 0) === id && id >= 0 && id < MAX_SLOT_ID) {
            const existing = slots[id];
            if (existing !== undefined && entity === existing.entity && validNodeSlot(existing.entity, existing, sortedKeys)) {
              if (sortedKeys) {
                slice = existing.sorted ?? (existing.sorted = encodeNodeSorted(arena, existing));
              } else if (existing.canonicalRawOrder) {
                slice = existing.raw ?? (existing.raw = encodeNodeRaw(arena, existing));
              }
            } else {
              const built = buildNodeSlot(entity, arena, sortedKeys);
              if (built !== undefined) {
                slots[id] = built;
                slice = sortedKeys ? built.sorted : built.raw;
              }
            }
          }
        }
        if (slice !== undefined) {
          hash = hashByteSlice(hash, slice.buf, slice.start, slice.end);
        } else if (item === undefined || typeof item === 'function' || typeof item === 'symbol') {
          hash = hashString(hash, 'null');
        } else {
          hash = hashJsonValue(hash, item, sortedKeys);
        }
      }
      hash = Math.imul(hash ^ 93, FNV_PRIME); // ']'
      continue;
    }

    if (key === 'visibility' && isPlainObject(val)) {
      if (!firstTop) hash = Math.imul(hash ^ 44, FNV_PRIME);
      firstTop = false;
      hash = hashString(hash, '"visibility":{');
      const seatKeys = sortedKeys ? sortedObjectKeys(val) : Object.keys(val);
      let firstSeat = true;
      for (let si = 0; si < seatKeys.length; si++) {
        const sk = seatKeys[si];
        const pv = val[sk];
        if (pv === undefined || typeof pv === 'function' || typeof pv === 'symbol') continue;
        if (!isPlainObject(pv)) {
          if (!firstSeat) hash = Math.imul(hash ^ 44, FNV_PRIME);
          firstSeat = false;
          hash = hashJsonString(hash, sk);
          hash = Math.imul(hash ^ 58, FNV_PRIME);
          hash = hashJsonValue(hash, pv, sortedKeys);
          continue;
        }
        if (!firstSeat) hash = Math.imul(hash ^ 44, FNV_PRIME);
        firstSeat = false;
        hash = hashJsonString(hash, sk);
        hash = Math.imul(hash ^ 58, FNV_PRIME); // ':'
        hash = Math.imul(hash ^ 123, FNV_PRIME); // '{'
        const pvKeys = sortedKeys ? sortedObjectKeys(pv) : Object.keys(pv);
        let firstPv = true;
        for (let pi = 0; pi < pvKeys.length; pi++) {
          const pk = pvKeys[pi];
          const pval = pv[pk];
          if (pval === undefined || typeof pval === 'function' || typeof pval === 'symbol') continue;
          if ((pk === 'explored' || pk === 'visible') && isPlainArray(pval)) {
            if (!firstPv) hash = Math.imul(hash ^ 44, FNV_PRIME);
            firstPv = false;
            hash = hashString(hash, pk === 'explored' ? '"explored":' : '"visible":');
            hash = hashBitArray(hash, pval, sortedKeys);
          } else if (pk === 'memory' && isPlainObject(pval)) {
            if (!firstPv) hash = Math.imul(hash ^ 44, FNV_PRIME);
            firstPv = false;
            hash = hashString(hash, '"memory":{');
            const memKeys = sortedKeys ? sortedObjectKeys(pval) : Object.keys(pval);
            let firstMem = true;
            for (let mi = 0, mlen = memKeys.length; mi < mlen; mi++) {
              const mk = memKeys[mi];
              const mval = pval[mk];
              if (mval === undefined || typeof mval === 'function' || typeof mval === 'symbol') continue;
              if (!firstMem) hash = Math.imul(hash ^ 44, FNV_PRIME);
              firstMem = false;
              hash = hashRememberedEntry(hash, mk, mval, sortedKeys);
            }
            hash = Math.imul(hash ^ 125, FNV_PRIME); // '}'
          } else {
            if (!firstPv) hash = Math.imul(hash ^ 44, FNV_PRIME);
            firstPv = false;
            hash = hashJsonString(hash, pk);
            hash = Math.imul(hash ^ 58, FNV_PRIME);
            hash = hashJsonValue(hash, pval, sortedKeys);
          }
        }
        hash = Math.imul(hash ^ 125, FNV_PRIME); // '}'
      }
      hash = Math.imul(hash ^ 125, FNV_PRIME); // '}'
      continue;
    }

    if (val === undefined || typeof val === 'function' || typeof val === 'symbol') continue;
    if (!firstTop) hash = Math.imul(hash ^ 44, FNV_PRIME);
    firstTop = false;
    hash = hashJsonString(hash, key);
    hash = Math.imul(hash ^ 58, FNV_PRIME);
    hash = hashJsonValue(hash, val, sortedKeys);
  }

  hash = Math.imul(hash ^ 125, FNV_PRIME); // '}'
  return (hash >>> 0).toString(16).padStart(8, '0');
}
