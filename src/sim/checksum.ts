import type { Entity, GameState } from './types';

const FNV_OFFSET = 0x811c9dc5;
const FNV_PRIME = 0x01000193;
const NODE_KEYS = [
  'id', 'kind', 'owner', 'position', 'hp', 'maxHp',
  'radius', 'activity', 'order', 'resourceKind', 'amount', 'node',
] as const;
const MAX_SLOT_ID = 262_144;
const asciiEncoder = new TextEncoder();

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
  for (let i = 0, len = text.length; i < len; i++) {
    hash = Math.imul(hash ^ text.charCodeAt(i), FNV_PRIME);
  }
  return hash;
}

function hashBytes(hash: number, bytes: Uint8Array): number {
  for (let i = 0, len = bytes.length; i < len; i++) {
    hash = Math.imul(hash ^ bytes[i], FNV_PRIME);
  }
  return hash;
}

function isAscii(text: string): boolean {
  for (let i = 0, len = text.length; i < len; i++) {
    if (text.charCodeAt(i) >= 128) return false;
  }
  return true;
}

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
  readonly raw: Uint8Array;
  readonly sorted: Uint8Array;
}

const stateSlotCaches = new WeakMap<object, (NodeSlot | undefined)[]>();

const REMEMBERED_KEYS = new Set([
  'id', 'kind', 'owner', 'x', 'y', 'hp', 'maxHp',
  'resource', 'node', 'amount', 'buildProgress', 'lastSeenAt', 'hasGarrison',
]);

interface RememberedSlot {
  readonly id: unknown;
  readonly lastSeenAt: number;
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
  readonly keyCount: number;
  readonly raw: Uint8Array;
  readonly sorted: Uint8Array;
}
const rememberedSlotCache = new WeakMap<object, RememberedSlot>();

function hashRememberedValue(hash: number, item: unknown, sortedKeys: boolean): number {
  if (isPlainObject(item)) {
    const cached = rememberedSlotCache.get(item);
    const keys = Object.keys(item);
    if (cached && cached.keyCount === keys.length
      && cached.id === item.id
      && cached.lastSeenAt === item.lastSeenAt && cached.amount === item.amount
      && cached.hp === item.hp && cached.maxHp === item.maxHp
      && cached.x === item.x && cached.y === item.y
      && cached.owner === item.owner && cached.kind === item.kind
      && cached.resource === item.resource && cached.node === item.node
      && cached.buildProgress === item.buildProgress && cached.hasGarrison === item.hasGarrison) {
      let onlyKnown = true;
      for (let i = 0; i < keys.length; i++) {
        if (!REMEMBERED_KEYS.has(keys[i])) { onlyKnown = false; break; }
      }
      if (onlyKnown) return hashBytes(hash, sortedKeys ? cached.sorted : cached.raw);
    }
    const rawStr = JSON.stringify(item);
    const sortedStr = sortedKeys ? JSON.stringify(orderedSnapshotValue(item)) : rawStr;
    let onlyKnown = typeof item.lastSeenAt === 'number';
    if (onlyKnown) {
      for (let i = 0; i < keys.length; i++) {
        if (!REMEMBERED_KEYS.has(keys[i])) { onlyKnown = false; break; }
      }
    }
    if (onlyKnown && rawStr && sortedStr && isAscii(rawStr) && isAscii(sortedStr)) {
      const slot: RememberedSlot = {
        id: item.id,
        lastSeenAt: item.lastSeenAt as number,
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
        keyCount: keys.length,
        raw: asciiEncoder.encode(rawStr),
        sorted: sortedKeys ? asciiEncoder.encode(sortedStr) : asciiEncoder.encode(JSON.stringify(orderedSnapshotValue(item))),
      };
      rememberedSlotCache.set(item, slot);
      return hashBytes(hash, sortedKeys ? slot.sorted : slot.raw);
    }
    return hashString(hash, (sortedKeys ? sortedStr : rawStr) ?? 'null');
  }
  const s = JSON.stringify(sortedKeys ? orderedSnapshotValue(item) : item) ?? 'null';
  return hashString(hash, s);
}

function validNodeSlot(e: Entity, slot: NodeSlot): boolean {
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
  let kc = 0;
  for (const k in e) {
    if (k !== NODE_KEYS[kc++]) return false;
  }
  if (kc !== 12) return false;
  let pc = 0;
  for (const k in pos) {
    if (k !== (pc === 0 ? 'x' : 'y')) return false;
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

function buildNodeSlot(e: Entity): NodeSlot | undefined {
  if (!e || typeof e !== 'object' || e.kind !== 'resource' || e.owner !== 0 || e.activity !== 'idle') return undefined;
  if ((e as { dead?: unknown }).dead !== undefined) return undefined;
  if (typeof e.resourceKind !== 'string' || typeof e.node !== 'string' || typeof e.amount !== 'number') return undefined;
  const pos = e.position, ord = e.order;
  if (!pos || typeof pos !== 'object' || !ord || typeof ord !== 'object' || ord.kind !== 'idle') return undefined;
  if (Object.getPrototypeOf(e) !== Object.prototype
    || Object.getPrototypeOf(pos) !== Object.prototype
    || Object.getPrototypeOf(ord) !== Object.prototype) return undefined;
  if ((e as { toJSON?: unknown }).toJSON !== undefined
    || (pos as { toJSON?: unknown }).toJSON !== undefined
    || (ord as { toJSON?: unknown }).toJSON !== undefined) return undefined;
  const keys = Object.keys(e);
  if (keys.length !== 12) return undefined;
  for (let i = 0; i < 12; i++) if (keys[i] !== NODE_KEYS[i]) return undefined;
  const pKeys = Object.keys(pos);
  if (pKeys.length !== 2 || pKeys[0] !== 'x' || pKeys[1] !== 'y') return undefined;
  const oKeys = Object.keys(ord);
  if (oKeys.length !== 1 || oKeys[0] !== 'kind') return undefined;
  const rawStr = JSON.stringify(e);
  if (!rawStr || !isAscii(rawStr)) return undefined;
  const sortedStr = JSON.stringify(orderedSnapshotValue(e));
  if (!sortedStr || !isAscii(sortedStr)) return undefined;
  return {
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
    raw: asciiEncoder.encode(rawStr),
    sorted: asciiEncoder.encode(sortedStr),
  };
}

function hashBitArray(hash: number, arr: readonly unknown[], sortedKeys: boolean): number {
  const len = arr.length;
  hash = Math.imul(hash ^ 91, FNV_PRIME); // '['
  for (let i = 0; i < len; i++) {
    if (i > 0) hash = Math.imul(hash ^ 44, FNV_PRIME); // ','
    const v = arr[i];
    if (v === 0 || v === 1) {
      hash = Math.imul(hash ^ (48 + v), FNV_PRIME);
    } else {
      const s = JSON.stringify(sortedKeys ? orderedSnapshotValue(v) : v) ?? 'null';
      hash = hashString(hash, s);
    }
  }
  return Math.imul(hash ^ 93, FNV_PRIME); // ']'
}

function hashIntArray(hash: number, arr: readonly unknown[], sortedKeys: boolean): number {
  const len = arr.length;
  hash = Math.imul(hash ^ 91, FNV_PRIME); // '['
  for (let i = 0; i < len; i++) {
    if (i > 0) hash = Math.imul(hash ^ 44, FNV_PRIME); // ','
    const v = arr[i];
    if (typeof v === 'number' && (v | 0) === v && v >= 0 && v < 100) {
      if (v < 10) {
        hash = Math.imul(hash ^ (48 + v), FNV_PRIME);
      } else {
        const tens = (v / 10) | 0;
        hash = Math.imul(hash ^ (48 + tens), FNV_PRIME);
        hash = Math.imul(hash ^ (48 + v - tens * 10), FNV_PRIME);
      }
    } else {
      const s = JSON.stringify(sortedKeys ? orderedSnapshotValue(v) : v) ?? 'null';
      hash = hashString(hash, s);
    }
  }
  return Math.imul(hash ^ 93, FNV_PRIME); // ']'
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
 * Streaming FNV-1a over the canonical JSON snapshot (#386).
 * Avoids allocating multi-megabyte snapshot strings and re-serializing tens of
 * thousands of untouched Gaia forest nodes and fog grids while guaranteeing
 * 100% bit-identical hashes to `checksumText(JSON.stringify(...))`.
 */
export function hashCanonicalState(state: GameState, sortedKeys: boolean): string {
  const { rules, ...dynamicState } = state;
  const top: Record<string, unknown> = { rulesOrigin: rules.origin, ...dynamicState };
  const keys = sortedKeys ? Object.keys(top).sort() : Object.keys(top);

  let slots = stateSlotCaches.get(state);
  if (!slots) {
    slots = [];
    stateSlotCaches.set(state, slots);
  }

  let hash = FNV_OFFSET;
  hash = Math.imul(hash ^ 123, FNV_PRIME); // '{'
  let firstTop = true;

  for (let ki = 0; ki < keys.length; ki++) {
    const key = keys[ki];
    const val = top[key];

    if ((key === 'terrain' || key === 'landIds' || key === 'elevation') && isPlainArray(val)) {
      if (!firstTop) hash = Math.imul(hash ^ 44, FNV_PRIME);
      firstTop = false;
      hash = hashString(hash, JSON.stringify(key));
      hash = Math.imul(hash ^ 58, FNV_PRIME); // ':'
      hash = hashIntArray(hash, val, sortedKeys);
      continue;
    }

    if (key === 'entities' && isPlainArray(val)) {
      if (!firstTop) hash = Math.imul(hash ^ 44, FNV_PRIME);
      firstTop = false;
      hash = hashString(hash, '"entities":[');
      for (let i = 0, n = val.length; i < n; i++) {
        if (i > 0) hash = Math.imul(hash ^ 44, FNV_PRIME);
        const item = val[i];
        let slot: NodeSlot | undefined;
        if (item !== null && typeof item === 'object') {
          const entity = item as Entity;
          const id = entity.id;
          if (typeof id === 'number' && (id | 0) === id && id >= 0 && id < MAX_SLOT_ID) {
            const existing = slots[id];
            if (existing !== undefined && entity === existing.entity && validNodeSlot(existing.entity, existing)) {
              slot = existing;
            } else {
              const built = buildNodeSlot(entity);
              if (built !== undefined) {
                slots[id] = built;
                slot = built;
              }
            }
          }
        }
        if (slot !== undefined) {
          hash = hashBytes(hash, sortedKeys ? slot.sorted : slot.raw);
        } else {
          const s = JSON.stringify(sortedKeys ? orderedSnapshotValue(item) : item) ?? 'null';
          hash = hashString(hash, s);
        }
      }
      hash = Math.imul(hash ^ 93, FNV_PRIME); // ']'
      continue;
    }

    if (key === 'visibility' && isPlainObject(val)) {
      if (!firstTop) hash = Math.imul(hash ^ 44, FNV_PRIME);
      firstTop = false;
      hash = hashString(hash, '"visibility":{');
      const seatKeys = sortedKeys ? Object.keys(val).sort() : Object.keys(val);
      let firstSeat = true;
      for (let si = 0; si < seatKeys.length; si++) {
        const sk = seatKeys[si];
        const pv = val[sk];
        if (!isPlainObject(pv)) {
          const sub = JSON.stringify({ [sk]: sortedKeys ? orderedSnapshotValue(pv) : pv });
          if (sub === '{}') continue;
          if (!firstSeat) hash = Math.imul(hash ^ 44, FNV_PRIME);
          firstSeat = false;
          hash = hashString(hash, sub.slice(1, -1));
          continue;
        }
        if (!firstSeat) hash = Math.imul(hash ^ 44, FNV_PRIME);
        firstSeat = false;
        hash = hashString(hash, JSON.stringify(sk));
        hash = Math.imul(hash ^ 58, FNV_PRIME); // ':'
        hash = Math.imul(hash ^ 123, FNV_PRIME); // '{'
        const pvKeys = sortedKeys ? Object.keys(pv).sort() : Object.keys(pv);
        let firstPv = true;
        for (let pi = 0; pi < pvKeys.length; pi++) {
          const pk = pvKeys[pi];
          const pval = pv[pk];
          if ((pk === 'explored' || pk === 'visible') && isPlainArray(pval)) {
            if (!firstPv) hash = Math.imul(hash ^ 44, FNV_PRIME);
            firstPv = false;
            hash = hashString(hash, pk === 'explored' ? '"explored":' : '"visible":');
            hash = hashBitArray(hash, pval, sortedKeys);
          } else if (pk === 'memory' && isPlainObject(pval)) {
            if (!firstPv) hash = Math.imul(hash ^ 44, FNV_PRIME);
            firstPv = false;
            hash = hashString(hash, '"memory":{');
            // Match `JSON.stringify(orderedSnapshotValue(pval))`: JS OwnPropertyKeys
            // always enumerates canonical array-index keys numerically first, then
            // non-index string keys (sorted lexicographically when `sortedKeys`).
            const rawKeys = Object.keys(pval);
            let memKeys = rawKeys;
            if (sortedKeys) {
              let hasNonIndex = false;
              for (let i = 0; i < rawKeys.length; i++) {
                const k = rawKeys[i];
                const n = Number(k);
                if (!(Number.isInteger(n) && n >= 0 && n < 4294967295 && String(n) === k)) {
                  hasNonIndex = true;
                  break;
                }
              }
              if (hasNonIndex) {
                const idx: string[] = [];
                const str: string[] = [];
                for (let i = 0; i < rawKeys.length; i++) {
                  const k = rawKeys[i];
                  const n = Number(k);
                  if (Number.isInteger(n) && n >= 0 && n < 4294967295 && String(n) === k) idx.push(k);
                  else str.push(k);
                }
                str.sort();
                memKeys = idx.concat(str);
              }
            }
            let firstMem = true;
            for (let mi = 0; mi < memKeys.length; mi++) {
              const mk = memKeys[mi];
              const mval = pval[mk];
              if (mval === undefined) continue;
              if (!firstMem) hash = Math.imul(hash ^ 44, FNV_PRIME);
              firstMem = false;
              hash = hashString(hash, JSON.stringify(mk));
              hash = Math.imul(hash ^ 58, FNV_PRIME); // ':'
              hash = hashRememberedValue(hash, mval, sortedKeys);
            }
            hash = Math.imul(hash ^ 125, FNV_PRIME); // '}'
          } else {
            const sub = JSON.stringify({ [pk]: sortedKeys ? orderedSnapshotValue(pval) : pval });
            if (sub === '{}') continue;
            if (!firstPv) hash = Math.imul(hash ^ 44, FNV_PRIME);
            firstPv = false;
            hash = hashString(hash, sub.slice(1, -1));
          }
        }
        hash = Math.imul(hash ^ 125, FNV_PRIME); // '}'
      }
      hash = Math.imul(hash ^ 125, FNV_PRIME); // '}'
      continue;
    }

    const sub = JSON.stringify({ [key]: sortedKeys ? orderedSnapshotValue(val) : val });
    if (sub === '{}') continue;
    if (!firstTop) hash = Math.imul(hash ^ 44, FNV_PRIME);
    firstTop = false;
    hash = hashString(hash, sub.slice(1, -1));
  }

  hash = Math.imul(hash ^ 125, FNV_PRIME); // '}'
  return (hash >>> 0).toString(16).padStart(8, '0');
}
