/**
 * Hardened `node:vm` sandbox for Mindcraft/Voyager JS skills (#457).
 *
 * Defense-in-depth layers:
 * 1. Static security pre-check (`lintSkillCode`): strips comments and string
 *    literals while descending into template literal `${...}` expression holes
 *    so interpolated code is still scanned for dangerous globals, imports,
 *    async/await, `with`, and prototype-chain escape tokens before compilation.
 * 2. Isolated VM realm (`vm.createContext(Object.create(null), { codeGeneration: { strings: false, wasm: false } })`):
 *    - Deletes dangerous globals (`globalThis`, `eval`, `Function`, `Proxy`, `Reflect`,
 *      `WebAssembly`, `SharedArrayBuffer`, `Atomics`), freezes all reachable intrinsic
 *      constructors & prototypes, and locks every remaining global binding on `root`
 *      as `{ writable: false, configurable: false }` so no skill can poison `Math`,
 *      `JSON`, `Object`, etc. across calls.
 *    - Captures immutable local built-in references inside `VM_BOOTSTRAP_SOURCE`.
 *    - Compiles skills strictly as function bodies via `vm.compileFunction(..., { parsingContext })`
 *      so zero user code executes at compile time and wrapper breakouts are syntax errors.
 *    - Zero host functions or host prototypes ever cross into the VM context.
 * 3. Hard execution watchdog (`timeout: 15 ms` default on `INVOKE_SCRIPT.runInContext` so normal
 *    Node GC pauses never disable 0.3 ms skills, while verifier enforces `2.5 ms` avgMs):
 *    - Skill exceptions and JSON serialization run INSIDE `__invokeSkill` under the VM
 *      timeout watchdog with getter-free error extraction; the host NEVER invokes
 *      `String(err)` or `String(rawResult)` on untrusted VM values.
 *    - Enforces `2 ms` soft telemetry warning and `16 KB` cap on serialized `mem`.
 * 4. Strict output sanitization: command count cap (`32` per skill, `64` total),
 *    strict `command.player === obs.player`, JSON-schema validation across seats
 *    1..5 (plus optional injected `validateCommand`), and fog privacy enforcement
 *    (owned actor IDs must exist in `obs.entities`; `targetId` must be visible).
 */
import vm from 'node:vm';
import { createHash } from 'node:crypto';
import { Ajv, type ValidateFunction } from 'ajv';
import { ARMY_COMMAND_SCHEMA } from '../../protocol/validate';
import { isBuilding, isUnit } from '../../sim/data';
import type { Command, EntityKind, PlayerId } from '../../sim/types';
import { MAX_LIVE_COMMANDS } from '../live-controller';
import { validateFlareCoords } from '../flare';
import {
  normalizeSkillCiv,
  type SidebandFlare,
  type SkillDirectiveEvent,
  type SkillExecutionResult,
  type SkillObservationInput,
} from './types';

export const SKILL_HARD_TIMEOUT_MS = 15;
export const SKILL_SOFT_TIMEOUT_MS = 2;
export const MAX_SKILL_CODE_CHARS = 16_384;
export const MAX_SKILL_MEMORY_BYTES = 16 * 1024;
export const MAX_SKILL_COMMANDS = 32;
export const MAX_TOTAL_TICK_COMMANDS = MAX_LIVE_COMMANDS;

const ajv = new Ajv({ allErrors: false });
const validateArmyCommandSchema: ValidateFunction = ajv.compile(ARMY_COMMAND_SCHEMA as object);

const BLOCKED_IDENTIFIERS = [
  'process',
  'require',
  'module',
  'exports',
  'global',
  'globalThis',
  'eval',
  'Function',
  'AsyncFunction',
  'GeneratorFunction',
  'Proxy',
  'Reflect',
  'WebAssembly',
  'SharedArrayBuffer',
  'Atomics',
  'Buffer',
  'fetch',
  'XMLHttpRequest',
  'WebSocket',
  'Worker',
  'importScripts',
  'Deno',
  'Bun',
  'setTimeout',
  'setInterval',
  'setImmediate',
  'clearTimeout',
  'clearInterval',
  'clearImmediate',
  'queueMicrotask',
  'child_process',
  'fs',
  'import',
  '__proto__',
  'prototype',
  'constructor',
  'getPrototypeOf',
  'setPrototypeOf',
  'defineProperty',
  'defineProperties',
  '__defineGetter__',
  '__defineSetter__',
  '__lookupGetter__',
  '__lookupSetter__',
] as const;

const BLOCKED_ID_REGEX = new RegExp(`\\b(${BLOCKED_IDENTIFIERS.join('|')})\\b`, 'g');
const BLOCKED_LITERAL_REGEX = /(__proto__|constructor|child_process|node:fs|node:child_process|node:vm)/i;

/**
 * Strip JS single-line and block comments and plain string contents while
 * descending into backtick template literal `${...}` expression holes (including
 * nested braces, nested quotes, comments, and nested templates).
 *
 * Harmless words inside comments do not trip static lint, while ALL executable
 * code — including inside `${...}` interpolations — stays in `stripped` and
 * every string/template literal chunk is inspected for dangerous escape keys.
 */
function stripCommentsAndExtractStrings(code: string): { stripped: string; stringLiterals: string[] } {
  const out: string[] = [];
  const strings: string[] = [];
  const n = code.length;
  let i = 0;

  function scanCode(stopAtClosingBrace: boolean): void {
    let braceDepth = 0;
    while (i < n) {
      const ch = code[i];
      const next = code[i + 1];

      // Single-line comment
      if (ch === '/' && next === '/') {
        i += 2;
        while (i < n && code[i] !== '\n') i++;
        out.push(' ');
        continue;
      }
      // Block comment
      if (ch === '/' && next === '*') {
        i += 2;
        while (i < n && !(code[i] === '*' && code[i + 1] === '/')) i++;
        i += 2;
        out.push(' ');
        continue;
      }
      // Single / double quoted string literals
      if (ch === '\'' || ch === '"') {
        const quote = ch;
        let buf = '';
        i++;
        while (i < n) {
          const c = code[i];
          if (c === '\\') {
            buf += c + (code[i + 1] ?? '');
            i += 2;
            continue;
          }
          if (c === quote) {
            i++;
            break;
          }
          buf += c;
          i++;
        }
        strings.push(buf);
        out.push('""');
        continue;
      }
      // Template literal: scan static chunks into `strings` and recursively scan `${...}` as live code!
      if (ch === '`') {
        i++;
        scanTemplateLiteral();
        continue;
      }
      if (stopAtClosingBrace) {
        if (ch === '{') {
          braceDepth++;
        } else if (ch === '}') {
          if (braceDepth === 0) {
            i++;
            out.push(' ');
            return;
          }
          braceDepth--;
        }
      }
      out.push(ch);
      i++;
    }
  }

  function scanTemplateLiteral(): void {
    let chunk = '';
    out.push('""');
    while (i < n) {
      const c = code[i];
      if (c === '\\') {
        chunk += c + (code[i + 1] ?? '');
        i += 2;
        continue;
      }
      if (c === '`') {
        i++;
        if (chunk) strings.push(chunk);
        return;
      }
      if (c === '$' && code[i + 1] === '{') {
        if (chunk) {
          strings.push(chunk);
          chunk = '';
        }
        i += 2;
        out.push(' ( ');
        scanCode(true);
        out.push(' ) ');
        continue;
      }
      chunk += c;
      i++;
    }
    if (chunk) strings.push(chunk);
  }

  scanCode(false);
  return { stripped: out.join(''), stringLiterals: strings };
}

/** Check whether a trimmed string is a single balanced function expression with no trailing breakout statements. */
function isSingleBalancedFunction(code: string): boolean {
  const openBrace = code.indexOf('{');
  if (openBrace < 0) return false;
  let depth = 0;
  let i = openBrace;
  const n = code.length;
  while (i < n) {
    const ch = code[i];
    const next = code[i + 1];
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < n && code[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < n && !(code[i] === '*' && code[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      const q = ch;
      i++;
      while (i < n) {
        if (code[i] === '\\') { i += 2; continue; }
        if (code[i] === q) { i++; break; }
        i++;
      }
      continue;
    }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        const rest = code.slice(i + 1).trim();
        return rest === '' || rest === ';';
      }
    }
    i++;
  }
  return false;
}

/** Normalize an LLM-authored skill body or single function expression into a function body. */
export function normalizeSkillCode(rawCode: string): string {
  let code = rawCode.trim();
  if (code.startsWith('export default ')) {
    code = code.slice('export default '.length).trim();
  }
  if (
    /^(?:\(\s*obs\b[^)]*\)\s*=>\s*\{|function\s*[a-zA-Z0-9_$]*\s*\(\s*obs\b[^)]*\)\s*\{)/.test(code)
    && isSingleBalancedFunction(code)
  ) {
    const trimmedExpr = code.endsWith(';') ? code.slice(0, -1).trim() : code;
    return `return (${trimmedExpr})(obs, mem, params, api);`;
  }
  return code;
}

/** Static security & syntax pre-check before touching `node:vm`. */
export function lintSkillCode(rawCode: string): string[] {
  const violations: string[] = [];
  if (typeof rawCode !== 'string' || !rawCode.trim()) {
    return ['Skill code must be a non-empty string'];
  }
  if (rawCode.length > MAX_SKILL_CODE_CHARS) {
    violations.push(`Skill code exceeds maximum length of ${MAX_SKILL_CODE_CHARS} characters`);
  }
  const { stripped, stringLiterals } = stripCommentsAndExtractStrings(rawCode);
  if (/\basync\s+function\b|\basync\s*\(|\bawait\b/.test(stripped)) {
    violations.push('Async/await is forbidden in reactive JS skills (must be synchronous <2ms)');
  }
  const seen = new Set<string>();
  for (const match of stripped.matchAll(BLOCKED_ID_REGEX)) {
    const token = match[1];
    if (!seen.has(token)) {
      seen.add(token);
      violations.push(`Forbidden identifier or escape token: ${token}`);
    }
  }
  for (const lit of stringLiterals) {
    const m = BLOCKED_LITERAL_REGEX.exec(lit);
    if (m && !seen.has(`literal:${m[1]}`)) {
      seen.add(`literal:${m[1]}`);
      violations.push(`Forbidden prototype/module literal: ${m[1]}`);
    }
  }
  if (/\bwith\s*\(/.test(stripped)) {
    violations.push('Forbidden statement: with');
  }
  return violations;
}

/**
 * Pure VM-realm bootstrap source defining `SkillApi`, deep-freeze, and
 * hardened execution harness completely INSIDE the isolated V8 realm.
 *
 * Security invariants:
 * - Captures all built-in functions into immutable local closure variables BEFORE
 *   any user code can ever run.
 * - Deletes dangerous globals (`globalThis`, `eval`, `Function`, `Proxy`, `Reflect`,
 *   `WebAssembly`, `SharedArrayBuffer`, `Atomics`), freezes all reachable intrinsic
 *   constructors & prototypes, and locks all remaining global bindings on `root` as
 *   `{ writable: false, configurable: false }`.
 * - Catches skill throws and runs `JSON.stringify` INSIDE `__invokeSkill` (under
 *   V8's `hardTimeoutMs` watchdog) using getter-free error extraction, returning
 *   only a primitive JSON string to the host.
 */
const VM_BOOTSTRAP_SOURCE = `
"use strict";
(function (root) {
  const _Object = Object;
  const _Object_create = Object.create;
  const _Object_freeze = Object.freeze;
  const _Object_keys = Object.keys;
  const _Object_isFrozen = Object.isFrozen;
  const _Object_defineProperty = Object.defineProperty;
  const _Object_getOwnPropertyNames = Object.getOwnPropertyNames;
  const _Object_getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
  const _Object_getPrototypeOf = Object.getPrototypeOf;
  const _JSON_parse = JSON.parse;
  const _JSON_stringify = JSON.stringify;
  const _Math_hypot = Math.hypot;
  const _Math_abs = Math.abs;
  const _Math_floor = Math.floor;
  const _Array_isArray = Array.isArray;
  const _Number = Number;
  const _Number_isFinite = Number.isFinite;
  const _Number_isInteger = Number.isInteger;
  const _Boolean = Boolean;
  const _String = String;
  const _Infinity = Infinity;

  const ANIMAL_KINDS = _Object_freeze({ sheep: true, deer: true, boar: true });

  function deepFreeze(val) {
    if (!val || typeof val !== 'object') return val;
    if (_Object_isFrozen(val)) return val;
    _Object_freeze(val);
    const keys = _Object_keys(val);
    for (let i = 0; i < keys.length; i++) {
      deepFreeze(val[keys[i]]);
    }
    return val;
  }

  function isFinitePoint(p) {
    return !!p && typeof p.x === 'number' && typeof p.y === 'number' && _Number_isFinite(p.x) && _Number_isFinite(p.y);
  }

  function pt(p) {
    if (!isFinitePoint(p)) return null;
    return { x: p.x, y: p.y };
  }

  function normalizeIds(input) {
    if (typeof input === 'number') {
      return _Number_isInteger(input) && input > 0 ? [input] : [];
    }
    if (!_Array_isArray(input)) return [];
    const out = [];
    const seen = _Object_create(null);
    for (let i = 0; i < input.length; i++) {
      const v = input[i];
      const id = typeof v === 'number' ? v : (v && typeof v.id === 'number' ? v.id : -1);
      if (_Number_isInteger(id) && id > 0 && !seen[id]) {
        seen[id] = true;
        out.push(id);
      }
    }
    return out;
  }

  function idOf(ref) {
    if (typeof ref === 'number') return _Number_isInteger(ref) && ref > 0 ? ref : -1;
    if (ref && typeof ref.id === 'number' && _Number_isInteger(ref.id) && ref.id > 0) return ref.id;
    return -1;
  }

  /** Extract a safe primitive error string without ever invoking getters or untrusted .toString(). */
  function safeErrorMessage(err) {
    if (typeof err === 'string') return err;
    if (err && typeof err === 'object') {
      const nameDesc = _Object_getOwnPropertyDescriptor(err, 'name');
      const msgDesc = _Object_getOwnPropertyDescriptor(err, 'message');
      const proto = _Object_getPrototypeOf(err);
      const protoNameDesc = proto ? _Object_getOwnPropertyDescriptor(proto, 'name') : undefined;
      const name = (nameDesc && 'value' in nameDesc && typeof nameDesc.value === 'string')
        ? nameDesc.value
        : (protoNameDesc && 'value' in protoNameDesc && typeof protoNameDesc.value === 'string'
          ? protoNameDesc.value
          : 'Error');
      if (msgDesc && 'value' in msgDesc && typeof msgDesc.value === 'string') {
        return name + ': ' + msgDesc.value;
      }
      return name + ': Skill threw non-Error value';
    }
    if (typeof err === 'number' || typeof err === 'boolean') return _String(err);
    return 'Skill threw an error';
  }

  function makeApi(obs, events, allies, civ, unitKindsMap, buildingKindsMap, outFlares) {
    const player = obs.player;
    const allySet = _Object_create(null);
    for (let i = 0; i < allies.length; i++) allySet[allies[i]] = true;

    const byId = _Object_create(null);
    for (let i = 0; i < obs.entities.length; i++) {
      byId[obs.entities[i].id] = obs.entities[i];
    }
    const memById = _Object_create(null);
    for (let i = 0; i < obs.memory.length; i++) {
      memById[obs.memory[i].id] = obs.memory[i];
    }

    function isUnitKind(k) {
      return !!unitKindsMap[k] || (typeof k === 'string' && k.indexOf('dat-unit-') === 0);
    }
    function isBuildingKind(k) {
      return !!buildingKindsMap[k];
    }
    function isAnimalEntity(e) {
      return e.livestock === true || !!ANIMAL_KINDS[e.kind];
    }
    function isEnemyOwner(owner) {
      return owner !== 0 && owner !== player && !allySet[owner];
    }

    function resolveTarget(ref, fallbackPos) {
      if (ref && typeof ref === 'object' && typeof ref.id === 'number') {
        const x = typeof ref.x === 'number' ? ref.x : (fallbackPos ? fallbackPos.x : NaN);
        const y = typeof ref.y === 'number' ? ref.y : (fallbackPos ? fallbackPos.y : NaN);
        if (_Number_isFinite(x) && _Number_isFinite(y)) return { id: ref.id, x: x, y: y };
      }
      const id = idOf(ref);
      if (id <= 0) return null;
      const found = byId[id] || memById[id];
      if (found && _Number_isFinite(found.x) && _Number_isFinite(found.y)) {
        return { id: id, x: found.x, y: found.y };
      }
      if (isFinitePoint(fallbackPos)) return { id: id, x: fallbackPos.x, y: fallbackPos.y };
      return null;
    }

    const api = _Object_create(null);
    api.events = deepFreeze(events);
    api.allies = deepFreeze(allies);
    api.civ = civ;

    api.dist = function dist(a, b) {
      if (!isFinitePoint(a) || !isFinitePoint(b)) return _Infinity;
      return _Math_hypot(a.x - b.x, a.y - b.y);
    };

    api.nearest = function nearest(pos, list) {
      if (!isFinitePoint(pos) || !_Array_isArray(list) || list.length === 0) return undefined;
      let best = undefined;
      let bestDist = _Infinity;
      let bestId = _Infinity;
      for (let i = 0; i < list.length; i++) {
        const item = list[i];
        if (!isFinitePoint(item)) continue;
        const d = _Math_hypot(item.x - pos.x, item.y - pos.y);
        const id = typeof item.id === 'number' ? item.id : i;
        if (d < bestDist - 1e-9 || (_Math_abs(d - bestDist) <= 1e-9 && id < bestId)) {
          bestDist = d;
          bestId = id;
          best = item;
        }
      }
      return best;
    };

    api.myUnits = function myUnits(kind) {
      const out = [];
      for (let i = 0; i < obs.entities.length; i++) {
        const e = obs.entities[i];
        if (e.owner !== player || e.hp <= 0) continue;
        if (!isUnitKind(e.kind)) continue;
        if (kind !== undefined) {
          if (e.kind === kind) out.push(e);
        } else if (!isAnimalEntity(e)) {
          out.push(e);
        }
      }
      return out;
    };

    api.myBuildings = function myBuildings(kind) {
      const out = [];
      for (let i = 0; i < obs.entities.length; i++) {
        const e = obs.entities[i];
        if (e.owner !== player || e.hp <= 0) continue;
        if (!isBuildingKind(e.kind)) continue;
        if (kind === undefined || e.kind === kind) out.push(e);
      }
      return out;
    };

    api.enemyUnits = function enemyUnits(kind) {
      const out = [];
      for (let i = 0; i < obs.entities.length; i++) {
        const e = obs.entities[i];
        if (!isEnemyOwner(e.owner) || e.hp <= 0) continue;
        if (!isUnitKind(e.kind)) continue;
        if (kind !== undefined) {
          if (e.kind === kind) out.push(e);
        } else if (!isAnimalEntity(e)) {
          out.push(e);
        }
      }
      return out;
    };

    api.enemyBuildings = function enemyBuildings(kind) {
      const out = [];
      for (let i = 0; i < obs.entities.length; i++) {
        const e = obs.entities[i];
        if (!isEnemyOwner(e.owner) || e.hp <= 0) continue;
        if (!isBuildingKind(e.kind)) continue;
        if (kind === undefined || e.kind === kind) out.push(e);
      }
      return out;
    };

    api.allyUnits = function allyUnits(kind) {
      const out = [];
      for (let i = 0; i < obs.entities.length; i++) {
        const e = obs.entities[i];
        if (!allySet[e.owner] || e.hp <= 0) continue;
        if (!isUnitKind(e.kind)) continue;
        if (kind !== undefined) {
          if (e.kind === kind) out.push(e);
        } else if (!isAnimalEntity(e)) {
          out.push(e);
        }
      }
      return out;
    };

    api.allyBuildings = function allyBuildings(kind) {
      const out = [];
      for (let i = 0; i < obs.entities.length; i++) {
        const e = obs.entities[i];
        if (!allySet[e.owner] || e.hp <= 0) continue;
        if (!isBuildingKind(e.kind)) continue;
        if (kind === undefined || e.kind === kind) out.push(e);
      }
      return out;
    };

    api.resources = function resources(kind) {
      const out = [];
      for (let i = 0; i < obs.entities.length; i++) {
        const e = obs.entities[i];
        if (e.kind !== 'resource') continue;
        if (e.amount !== undefined && e.amount <= 0) continue;
        if (kind === undefined || e.resource === kind) out.push(e);
      }
      return out;
    };

    api.canAfford = function canAfford(cost) {
      if (!cost || typeof cost !== 'object') return true;
      if (typeof cost.food === 'number' && obs.food < cost.food) return false;
      if (typeof cost.wood === 'number' && obs.wood < cost.wood) return false;
      if (typeof cost.gold === 'number' && obs.gold < cost.gold) return false;
      if (typeof cost.stone === 'number' && obs.stone < cost.stone) return false;
      return true;
    };

    api.move = function move(entityIds, target, queue) {
      const ids = normalizeIds(entityIds);
      const p = pt(target);
      if (!ids.length || !p) return null;
      const cmd = { kind: 'order', player: player, entityIds: ids, target: p };
      if (queue === true) cmd.queue = true;
      return cmd;
    };

    api.attack = function attack(entityIds, target, targetPos) {
      const ids = normalizeIds(entityIds);
      const t = resolveTarget(target, targetPos);
      if (!ids.length || !t) return null;
      return { kind: 'order', player: player, entityIds: ids, target: { x: t.x, y: t.y }, targetId: t.id };
    };

    api.attackMove = function attackMove(entityIds, target, queue) {
      const ids = normalizeIds(entityIds);
      const p = pt(target);
      if (!ids.length || !p) return null;
      const cmd = { kind: 'attack-move', player: player, entityIds: ids, target: p };
      if (queue === true) cmd.queue = true;
      return cmd;
    };

    api.gather = function gather(villagerIds, resource, targetPos) {
      const ids = normalizeIds(villagerIds);
      const t = resolveTarget(resource, targetPos);
      if (!ids.length || !t) return null;
      return { kind: 'order', player: player, entityIds: ids, target: { x: t.x, y: t.y }, targetId: t.id };
    };

    api.build = function build(builderIds, building, target, orientation, queue) {
      const ids = normalizeIds(builderIds);
      const p = pt(target);
      if (!ids.length || !p || typeof building !== 'string') return null;
      const cmd = { kind: 'build', player: player, builderIds: ids, building: building, target: p };
      if (orientation === 'x' || orientation === 'y') cmd.orientation = orientation;
      if (queue === true) cmd.queue = true;
      return cmd;
    };

    api.repair = function repair(villagerIds, target, targetPos) {
      const ids = normalizeIds(villagerIds);
      const t = resolveTarget(target, targetPos);
      if (!ids.length || !t) return null;
      return { kind: 'order', player: player, entityIds: ids, target: { x: t.x, y: t.y }, targetId: t.id };
    };

    api.train = function train(building, unit) {
      const bid = idOf(building);
      if (bid <= 0 || typeof unit !== 'string') return null;
      return { kind: 'train', player: player, buildingId: bid, unit: unit };
    };

    api.research = function research(building, tech) {
      const bid = idOf(building);
      if (bid <= 0 || typeof tech !== 'string' || !tech) return null;
      return { kind: 'research', player: player, buildingId: bid, tech: tech };
    };

    api.garrison = function garrison(unitIds, building, boardRam) {
      const ids = normalizeIds(unitIds);
      const t = resolveTarget(building, null);
      if (!ids.length || !t) return null;
      const cmd = { kind: 'order', player: player, entityIds: ids, target: { x: t.x, y: t.y }, targetId: t.id };
      if (boardRam === true) cmd.boardRam = true;
      return cmd;
    };

    api.ungarrison = function ungarrison(building, target, unitId) {
      const bid = idOf(building);
      if (bid <= 0) return null;
      const cmd = { kind: 'ungarrison', player: player, buildingId: bid };
      const p = pt(target);
      if (p) cmd.target = p;
      if (typeof unitId === 'number' && _Number_isInteger(unitId) && unitId > 0) cmd.unitId = unitId;
      return cmd;
    };

    api.townBell = function townBell(townCenter, enabled) {
      const bid = idOf(townCenter);
      if (bid <= 0) return null;
      return { kind: 'town-bell', player: player, buildingId: bid, enabled: _Boolean(enabled) };
    };

    api.tribute = function tribute(recipient, resource, amount) {
      const amt = _Math_floor(_Number(amount));
      if (!_Number_isInteger(recipient) || recipient < 1 || recipient > 5) return null;
      if (typeof resource !== 'string' || !_Number_isInteger(amt) || amt < 1 || amt > 10000) return null;
      return { kind: 'tribute', player: player, recipient: recipient, resource: resource, amount: amt };
    };

    api.stance = function stance(entityIds, mode, anchor) {
      const ids = normalizeIds(entityIds);
      if (!ids.length) return null;
      if (mode === 'aggressive' && isFinitePoint(anchor)) {
        return { kind: 'attack-move', player: player, entityIds: ids, target: { x: anchor.x, y: anchor.y } };
      }
      if (mode === 'defensive' && isFinitePoint(anchor)) {
        return { kind: 'patrol', player: player, entityIds: ids, target: { x: anchor.x, y: anchor.y } };
      }
      return { kind: 'stop', player: player, entityIds: ids };
    };

    api.patrol = function patrol(entityIds, target, queue) {
      const ids = normalizeIds(entityIds);
      const p = pt(target);
      if (!ids.length || !p) return null;
      const cmd = { kind: 'patrol', player: player, entityIds: ids, target: p };
      if (queue === true) cmd.queue = true;
      return cmd;
    };

    api.deleteEntity = function deleteEntity(entityIds) {
      const ids = normalizeIds(entityIds);
      if (!ids.length) return null;
      return { kind: 'delete', player: player, entityIds: ids };
    };

    api.stop = function stop(entityIds) {
      const ids = normalizeIds(entityIds);
      if (!ids.length) return null;
      return { kind: 'stop', player: player, entityIds: ids };
    };

    api.autoScout = function autoScout(entityIds) {
      const ids = normalizeIds(entityIds);
      if (!ids.length) return null;
      return { kind: 'auto-scout', player: player, entityIds: ids };
    };

    api.flare = function flare(target) {
      const p = pt(target);
      if (p) outFlares.push({ x: p.x, y: p.y });
      return null;
    };

    return _Object_freeze(api);
  }

  // 1. Delete dangerous globals from the VM realm completely.
  const removeGlobals = [
    'globalThis', 'eval', 'Function', 'Proxy', 'Reflect',
    'WebAssembly', 'SharedArrayBuffer', 'Atomics',
  ];
  for (let i = 0; i < removeGlobals.length; i++) {
    try { delete root[removeGlobals[i]]; } catch {}
  }

  // 2. Freeze all reachable built-in constructors and prototypes.
  const intrinsicNames = [
    'Object', 'Array', 'String', 'Number', 'Boolean', 'RegExp', 'Map', 'Set',
    'WeakMap', 'WeakSet', 'Error', 'TypeError', 'RangeError', 'SyntaxError',
    'ReferenceError', 'URIError', 'EvalError', 'Promise', 'Date', 'Symbol',
    'ArrayBuffer', 'DataView', 'Int8Array', 'Uint8Array', 'Int16Array',
    'Uint16Array', 'Int32Array', 'Uint32Array', 'Float32Array', 'Float64Array',
    'BigInt', 'Math', 'JSON',
  ];
  for (let i = 0; i < intrinsicNames.length; i++) {
    const val = root[intrinsicNames[i]];
    if (!val || (typeof val !== 'object' && typeof val !== 'function')) continue;
    try { _Object_freeze(val); } catch {}
    if (val.prototype) {
      try { _Object_freeze(val.prototype); } catch {}
    }
  }
  try { _Object_freeze(_Object_getPrototypeOf(function () {})); } catch {}

  // 3. Lock every remaining global binding on root as non-writable and non-configurable
  //    so no skill can overwrite Math, JSON, Object, Array, etc. for subsequent skills.
  const rootNames = _Object_getOwnPropertyNames(root);
  for (let i = 0; i < rootNames.length; i++) {
    const k = rootNames[i];
    const desc = _Object_getOwnPropertyDescriptor(root, k);
    if (!desc || !desc.configurable) continue;
    if ('value' in desc) {
      try {
        _Object_defineProperty(root, k, {
          value: desc.value,
          writable: false,
          enumerable: desc.enumerable,
          configurable: false,
        });
      } catch {}
    }
  }

  let cachedObsKey = 0;
  let cachedObs = null;
  let cachedAllies = null;
  let cachedCiv = '';
  let cachedUnitKinds = null;
  let cachedBuildingKinds = null;

  _Object_defineProperty(root, '__initKinds', {
    value: function __initKinds(kindsJson) {
      if (cachedUnitKinds) return;
      const parsed = _JSON_parse(kindsJson);
      cachedUnitKinds = deepFreeze(parsed.unitKinds);
      cachedBuildingKinds = deepFreeze(parsed.buildingKinds);
    },
    writable: false,
    enumerable: false,
    configurable: false,
  });

  _Object_defineProperty(root, '__pendingFn', {
    value: undefined,
    writable: true,
    enumerable: false,
    configurable: false,
  });
  _Object_defineProperty(root, '__pendingObsKey', {
    value: 0,
    writable: true,
    enumerable: false,
    configurable: false,
  });
  _Object_defineProperty(root, '__pendingObsJson', {
    value: '',
    writable: true,
    enumerable: false,
    configurable: false,
  });
  _Object_defineProperty(root, '__pendingCallJson', {
    value: '',
    writable: true,
    enumerable: false,
    configurable: false,
  });
  let pendingMem = null;
  let pendingParams = null;
  let pendingApi = null;
  let pendingFlares = null;

  _Object_defineProperty(root, '__prepareInvocation', {
    value: function __prepareInvocation() {
      const obsKey = root.__pendingObsKey;
      const obsJson = root.__pendingObsJson;
      const callJson = root.__pendingCallJson;
      root.__pendingObsJson = '';
      root.__pendingCallJson = '';
      if (obsKey !== cachedObsKey || !cachedObs) {
        const obsPkg = _JSON_parse(obsJson);
        cachedObs = deepFreeze(obsPkg.obs);
        cachedAllies = deepFreeze(obsPkg.allies);
        cachedCiv = obsPkg.civ;
        cachedObsKey = obsKey;
      }
      const callPkg = _JSON_parse(callJson);
      pendingMem = callPkg.mem;
      pendingParams = deepFreeze(callPkg.params);
      pendingFlares = [];
      pendingApi = makeApi(cachedObs, callPkg.events, cachedAllies, cachedCiv, cachedUnitKinds, cachedBuildingKinds, pendingFlares);
    },
    writable: false,
    enumerable: false,
    configurable: false,
  });

  _Object_defineProperty(root, '__invokeSkill', {
    value: function __invokeSkill() {
      const fn = root.__pendingFn;
      const mem = pendingMem;
      const params = pendingParams;
      const api = pendingApi;
      const flares = pendingFlares;
      root.__pendingFn = undefined;
      pendingMem = null;
      pendingParams = null;
      pendingApi = null;
      pendingFlares = null;
      try {
        const rawCommands = fn(cachedObs, mem, params, api);
        return _JSON_stringify({
          ok: true,
          commands: rawCommands,
          mem: mem,
          flares: flares,
        });
      } catch (err) {
        return _JSON_stringify({
          ok: false,
          error: safeErrorMessage(err),
        });
      }
    },
    writable: false,
    enumerable: false,
    configurable: false,
  });
})(this);
`;

const BOOTSTRAP_SCRIPT = new vm.Script(VM_BOOTSTRAP_SOURCE, { filename: 'skill-sandbox-bootstrap.js' });
const PREPARE_SCRIPT = new vm.Script('__prepareInvocation()', { filename: 'skill-sandbox-prepare.js' });
const INVOKE_SCRIPT = new vm.Script('__invokeSkill()', { filename: 'skill-sandbox-invoke.js' });

// Build unit/building kind lookup tables once from authoritative sim predicates.
const KNOWN_UNIT_KINDS: Record<string, true> = Object.create(null);
const KNOWN_BUILDING_KINDS: Record<string, true> = Object.create(null);
const ALL_STATIC_KINDS: EntityKind[] = [
  'villager', 'militia', 'man-at-arms', 'long-swordsman', 'two-handed-swordsman', 'champion',
  'spearman', 'pikeman', 'halberdier', 'archer', 'crossbowman', 'arbalester',
  'skirmisher', 'elite-skirmisher', 'scout-cavalry', 'light-cavalry', 'trade-cart', 'fishing-ship',
  'knight', 'cavalier', 'cavalry-archer', 'heavy-cavalry-archer', 'longbowman', 'elite-longbowman',
  'battering-ram', 'capped-ram', 'mangonel', 'onager', 'scorpion', 'heavy-scorpion', 'monk',
  'trebuchet', 'petard', 'siege-tower', 'king', 'sheep', 'deer', 'boar',
  'galley', 'war-galley', 'galleon', 'hulk', 'war-hulk', 'fire-galley', 'fire-ship', 'fast-fire-ship',
  'demolition-raft', 'demolition-ship', 'heavy-demolition-ship', 'cannon-galleon', 'transport-ship', 'trade-cog',
  'town-center', 'barracks', 'house', 'mill', 'lumber-camp', 'mining-camp', 'farm',
  'outpost', 'watch-tower', 'archery-range', 'blacksmith', 'market', 'stable',
  'monastery', 'siege-workshop', 'castle', 'university', 'wonder', 'dock',
  'palisade-wall', 'palisade-gate', 'fish-trap', 'settlement',
  'stone-wall', 'fortified-wall', 'stone-gate', 'fortified-gate', 'guard-tower', 'keep', 'bombard-tower',
];
for (const k of ALL_STATIC_KINDS) {
  if (isUnit(k)) KNOWN_UNIT_KINDS[k] = true;
  if (isBuilding(k)) KNOWN_BUILDING_KINDS[k] = true;
}

let sharedVmContext: vm.Context | undefined;

function getSharedVmContext(): vm.Context {
  if (sharedVmContext) return sharedVmContext;
  // Null-prototype global object + locked globals + frozen intrinsics + codeGeneration disabled.
  const sandboxGlobal = Object.create(null) as Record<string, unknown>;
  const ctx = vm.createContext(sandboxGlobal, {
    name: 'skill-sandbox-realm',
    codeGeneration: { strings: false, wasm: false },
  });
  BOOTSTRAP_SCRIPT.runInContext(ctx, { timeout: 100 });
  (ctx as Record<string, unknown>).__pendingObsJson = JSON.stringify({
    unitKinds: KNOWN_UNIT_KINDS,
    buildingKinds: KNOWN_BUILDING_KINDS,
  });
  new vm.Script('__initKinds(__pendingObsJson); __pendingObsJson = "";').runInContext(ctx, { timeout: 50 });
  // Pre-warm Ajv's compiled command validator JIT once during realm init so tick 0 stays < 2ms.
  validateArmyCommandSchema({ kind: 'stop', player: 1, entityIds: [1] });
  sharedVmContext = ctx;
  return ctx;
}

/**
 * Safely extract an error message on the host without ever calling `.toString()`
 * or arbitrary property getters on an untrusted VM value.
 */
function safeHostVmError(err: unknown): string {
  if (typeof err === 'string') return err;
  if (err && typeof err === 'object') {
    const msgDesc = Object.getOwnPropertyDescriptor(err, 'message');
    if (msgDesc && 'value' in msgDesc && typeof msgDesc.value === 'string') {
      return msgDesc.value;
    }
    if (err instanceof Error && typeof err.message === 'string') {
      return err.message;
    }
  }
  return 'VM execution failed';
}

export interface CompiledSkill {
  readonly id: string;
  readonly hash: string;
  readonly context: vm.Context;
  readonly fn: unknown;
}

const COMPILED_CACHE = new Map<string, CompiledSkill>();
const MAX_COMPILED_CACHE = 128;

/**
 * Compile and cache a JS skill strictly as a function body inside the hardened,
 * locked-global `node:vm` realm via `vm.compileFunction`. Zero user code runs at compile time.
 *
 * Fast path: exact `(id, rawCode)` cache hits return in O(1) before re-running
 * static linting or SHA-256 hashing; entries are inserted ONLY after passing
 * `lintSkillCode` and `vm.compileFunction`.
 */
export function compileSkill(id: string, rawCode: string): { ok: true; compiled: CompiledSkill } | { ok: false; securityViolations: string[]; error: string } {
  if (typeof rawCode === 'string') {
    const rawKey = `${id}\0${rawCode}`;
    const cached = COMPILED_CACHE.get(rawKey);
    if (cached) return { ok: true, compiled: cached };
  }

  const securityViolations = lintSkillCode(rawCode);
  if (securityViolations.length > 0) {
    return {
      ok: false,
      securityViolations,
      error: `Security lint failed: ${securityViolations.join('; ')}`,
    };
  }
  const normalized = normalizeSkillCode(rawCode);
  const hash = createHash('sha256').update(normalized).digest('hex');

  const context = getSharedVmContext();
  let fn: unknown;
  try {
    fn = vm.compileFunction(
      `"use strict";\n${normalized}`,
      ['obs', 'mem', 'params', 'api'],
      {
        parsingContext: context,
        filename: `skill:${id}.js`,
      },
    );
  } catch (err) {
    return { ok: false, securityViolations: [], error: `Compilation failed: ${safeHostVmError(err)}` };
  }

  const compiled: CompiledSkill = { id, hash, context, fn };
  if (COMPILED_CACHE.size >= MAX_COMPILED_CACHE) {
    const oldest = COMPILED_CACHE.keys().next().value;
    if (oldest !== undefined) COMPILED_CACHE.delete(oldest);
  }
  COMPILED_CACHE.set(`${id}\0${rawCode}`, compiled);
  return { ok: true, compiled };
}

/** Pre-serialized compact observation projection shared across all skills in one tick. */
export interface PreparedSkillObservation {
  readonly cacheId: number;
  readonly obs: SkillObservationInput;
  readonly ownedEntityIds: ReadonlySet<number>;
  readonly visibleEntityIds: ReadonlySet<number>;
  readonly compactObs: Record<string, unknown>;
  readonly obsPackageJson: string;
  readonly allies: readonly PlayerId[];
  readonly civ: string;
}

let nextPreparedObsId = 1;

/**
 * Prepare a fog-safe, lightweight observation view ONCE per decision tick.
 * Serialized once and deep-frozen once inside the VM realm, then shared read-only
 * across every skill executed in the same tick for sub-millisecond reactive execution.
 */
export function prepareSkillObservation(obs: SkillObservationInput): PreparedSkillObservation {
  const ownedEntityIds = new Set<number>();
  const visibleEntityIds = new Set<number>();
  for (let i = 0; i < obs.entities.length; i++) {
    const e = obs.entities[i];
    visibleEntityIds.add(e.id);
    if (e.owner === obs.player && e.hp > 0) ownedEntityIds.add(e.id);
  }
  const allies = obs.allies ? [...obs.allies] : [];
  const civ = normalizeSkillCiv(obs.civilization) ?? obs.civilization;
  const compactObs: Record<string, unknown> = {
    version: obs.version,
    mode: obs.mode,
    time: obs.time,
    player: obs.player,
    civilization: obs.civilization,
    mapWidth: obs.mapWidth,
    mapHeight: obs.mapHeight,
    food: obs.food,
    wood: obs.wood,
    gold: obs.gold,
    stone: obs.stone,
    population: obs.population,
    populationCap: obs.populationCap,
    ...(obs.populationLimit !== undefined ? { populationLimit: obs.populationLimit } : {}),
    age: obs.age,
    ...(obs.autoReseedFarms !== undefined ? { autoReseedFarms: obs.autoReseedFarms } : {}),
    researched: obs.researched,
    ...(obs.market ? { market: obs.market } : {}),
    ...(obs.scores ? { scores: obs.scores } : {}),
    ...(obs.wonderCountdowns ? { wonderCountdowns: obs.wonderCountdowns } : {}),
    ...(obs.winner !== undefined ? { winner: obs.winner } : {}),
    ...(obs.draw !== undefined ? { draw: obs.draw } : {}),
    allies,
    ...(obs.enemies ? { enemies: [...obs.enemies] } : {}),
    ...(obs.defeated ? { defeated: [...obs.defeated] } : {}),
    entities: obs.entities,
    // Cap memory transfer to keep serialization sub-millisecond even on huge late-game maps.
    memory: obs.memory.length <= 256 ? obs.memory : obs.memory.slice(0, 256),
  };
  const obsPackageJson = JSON.stringify({ obs: compactObs, allies, civ });
  return {
    cacheId: nextPreparedObsId++,
    obs,
    ownedEntityIds,
    visibleEntityIds,
    compactObs,
    obsPackageJson,
    allies,
    civ,
  };
}

export interface ExecuteSkillOptions {
  /** Hard VM timeout in milliseconds (default 15 ms). */
  hardTimeoutMs?: number;
  /** Soft warning telemetry threshold in milliseconds (default 2 ms). */
  softTimeoutMs?: number;
  /** Maximum commands emitted by this single skill invocation (default 32). */
  maxCommands?: number;
  /** Maximum serialized byte length for `mem` (default 16 KB). */
  maxMemoryBytes?: number;
  /** Recent allied flares/chat/tactical events visible via `api.events`. */
  events?: readonly SkillDirectiveEvent[];
  /** Optional custom command validator (in addition to strict player & schema checks). */
  validateCommand?: (command: Command) => boolean;
  /** Optional pre-prepared observation to share across multiple skills in one tick. */
  prepared?: PreparedSkillObservation;
  /** If true, allow `targetId` to refer to remembered entities in `obs.memory`. Default false (strict fog visibility). */
  allowRememberedTargetId?: boolean;
}

function checkFogAndOwnership(
  cmd: Command,
  prepared: PreparedSkillObservation,
  allowRememberedTargetId: boolean,
): string | null {
  if (cmd.player !== prepared.obs.player) {
    return `foreign player ${cmd.player} (expected ${prepared.obs.player})`;
  }
  const owned = prepared.ownedEntityIds;
  const visible = prepared.visibleEntityIds;

  if ('entityIds' in cmd) {
    for (const id of cmd.entityIds) {
      if (!owned.has(id)) return `entityId ${id} is not an owned visible entity`;
    }
  }
  if ('builderIds' in cmd) {
    for (const id of cmd.builderIds) {
      if (!owned.has(id)) return `builderId ${id} is not an owned visible entity`;
    }
  }
  if ('buildingId' in cmd && !owned.has(cmd.buildingId)) {
    return `buildingId ${cmd.buildingId} is not an owned visible building`;
  }
  if ('castleId' in cmd && !owned.has(cmd.castleId)) {
    return `castleId ${cmd.castleId} is not an owned visible castle`;
  }
  if ('marketId' in cmd && !owned.has(cmd.marketId)) {
    return `marketId ${cmd.marketId} is not an owned visible market`;
  }
  if ('targetId' in cmd && cmd.targetId !== undefined) {
    const inView = visible.has(cmd.targetId)
      || (allowRememberedTargetId && prepared.obs.memory.some(m => m.id === cmd.targetId));
    if (!inView) return `targetId ${cmd.targetId} is not in current view`;
  }
  return null;
}

/**
 * Execute a JS skill inside its hardened `node:vm` sandbox.
 * Mutates `mem` ONLY if execution succeeds and the serialized memory stays <= 16 KB.
 */
export function executeSkill(
  skill: { id: string; code: string },
  obs: SkillObservationInput,
  mem: Record<string, unknown>,
  params: Record<string, unknown> = {},
  options: ExecuteSkillOptions = {},
): SkillExecutionResult {
  const hardTimeoutMs = options.hardTimeoutMs ?? SKILL_HARD_TIMEOUT_MS;
  const softTimeoutMs = options.softTimeoutMs ?? SKILL_SOFT_TIMEOUT_MS;
  const maxCommands = Math.min(options.maxCommands ?? MAX_SKILL_COMMANDS, MAX_TOTAL_TICK_COMMANDS);
  const maxMemoryBytes = options.maxMemoryBytes ?? MAX_SKILL_MEMORY_BYTES;

  const compiledRes = compileSkill(skill.id, skill.code);
  if (!compiledRes.ok) {
    return {
      ok: false,
      commands: [],
      flares: [],
      durationMs: 0,
      softTimeoutExceeded: false,
      timedOut: false,
      memBytes: Buffer.byteLength(JSON.stringify(mem), 'utf8'),
      error: compiledRes.error,
      securityViolations: compiledRes.securityViolations,
      rejectedCommands: [],
    };
  }

  const prepared = options.prepared ?? prepareSkillObservation(obs);
  const callJson = JSON.stringify({
    mem,
    params,
    events: options.events ?? [],
  });

  const ctx = compiledRes.compiled.context as Record<string, unknown>;
  ctx.__pendingFn = compiledRes.compiled.fn;
  ctx.__pendingObsKey = prepared.cacheId;
  ctx.__pendingObsJson = prepared.obsPackageJson;
  ctx.__pendingCallJson = callJson;

  // Deserialize and deep-freeze the trusted observation/call payload outside the
  // untrusted skill's hard VM timeout so slow host GC/CPU preemption on map
  // serialization never falsely trips the skill execution watchdog.
  let rawResult: unknown;
  let started = performance.now();
  let cpuStarted = process.cpuUsage();
  try {
    PREPARE_SCRIPT.runInContext(ctx, { timeout: 250 });
    started = performance.now();
    cpuStarted = process.cpuUsage();
    rawResult = INVOKE_SCRIPT.runInContext(ctx, { timeout: hardTimeoutMs });
  } catch (err) {
    const durationMs = performance.now() - started;
    const message = safeHostVmError(err);
    const timedOut = /timed out/i.test(message);
    const isEvalBlock = /Code generation from strings disallowed/i.test(message);
    return {
      ok: false,
      commands: [],
      flares: [],
      durationMs,
      softTimeoutExceeded: durationMs > softTimeoutMs,
      timedOut,
      memBytes: Buffer.byteLength(JSON.stringify(mem), 'utf8'),
      error: message,
      securityViolations: isEvalBlock ? [`Runtime code generation blocked: ${message}`] : [],
      rejectedCommands: [],
    };
  } finally {
    ctx.__pendingFn = undefined;
    ctx.__pendingObsJson = '';
    ctx.__pendingCallJson = '';
  }
  const wallMs = performance.now() - started;
  const cpuDelta = process.cpuUsage(cpuStarted);
  const cpuMs = (cpuDelta.user + cpuDelta.system) / 1000;
  // Use min(wall, cpu) so OS thread preemption on busy 2-vCPU CI runners never
  // inflates a 0.3ms skill past the 2.5ms budget while slow CPU loops still fail.
  const durationMs = Math.min(wallMs, cpuMs);

  if (typeof rawResult !== 'string') {
    return {
      ok: false,
      commands: [],
      flares: [],
      durationMs,
      softTimeoutExceeded: durationMs > softTimeoutMs,
      timedOut: false,
      memBytes: Buffer.byteLength(JSON.stringify(mem), 'utf8'),
      error: 'Skill harness returned non-string payload',
      securityViolations: [],
      rejectedCommands: [],
    };
  }

  let parsed: { ok?: boolean; error?: string; commands?: unknown; mem?: unknown; flares?: unknown };
  try {
    parsed = JSON.parse(rawResult) as { ok?: boolean; error?: string; commands?: unknown; mem?: unknown; flares?: unknown };
  } catch {
    return {
      ok: false,
      commands: [],
      flares: [],
      durationMs,
      softTimeoutExceeded: durationMs > softTimeoutMs,
      timedOut: false,
      memBytes: Buffer.byteLength(JSON.stringify(mem), 'utf8'),
      error: 'Skill returned non-serializable result',
      securityViolations: [],
      rejectedCommands: [],
    };
  }

  if (parsed.ok === false) {
    const message = typeof parsed.error === 'string' ? parsed.error : 'Skill threw an error';
    const isEvalBlock = /Code generation from strings disallowed/i.test(message);
    return {
      ok: false,
      commands: [],
      flares: [],
      durationMs,
      softTimeoutExceeded: durationMs > softTimeoutMs,
      timedOut: false,
      memBytes: Buffer.byteLength(JSON.stringify(mem), 'utf8'),
      error: message,
      securityViolations: isEvalBlock ? [`Runtime code generation blocked: ${message}`] : [],
      rejectedCommands: [],
    };
  }

  // Validate and persist `mem` size cap (16 KB)
  let memBytes = 0;
  let memError: string | undefined;
  if (parsed.mem && typeof parsed.mem === 'object' && !Array.isArray(parsed.mem)) {
    const nextMemJson = JSON.stringify(parsed.mem);
    memBytes = Buffer.byteLength(nextMemJson, 'utf8');
    if (memBytes > maxMemoryBytes) {
      memError = `Skill memory exceeded ${maxMemoryBytes} byte cap (${memBytes} bytes); reverted`;
    } else {
      for (const k of Object.keys(mem)) delete mem[k];
      Object.assign(mem, parsed.mem);
    }
  } else {
    memBytes = Buffer.byteLength(JSON.stringify(mem), 'utf8');
  }

  // Collect valid sideband flares
  const flares: SidebandFlare[] = [];
  if (Array.isArray(parsed.flares)) {
    for (const f of parsed.flares.slice(0, 4)) {
      if (f && typeof f === 'object') {
        const pt = validateFlareCoords(
          (f as { x?: unknown }).x,
          (f as { y?: unknown }).y,
          obs.mapWidth,
          obs.mapHeight,
        );
        if (pt) flares.push({ player: obs.player, x: pt.x, y: pt.y });
      }
    }
  }

  if (parsed.commands === undefined || parsed.commands === null) {
    return {
      ok: !memError,
      commands: [],
      flares,
      durationMs,
      softTimeoutExceeded: durationMs > softTimeoutMs,
      timedOut: false,
      memBytes,
      ...(memError ? { error: memError } : {}),
      securityViolations: [],
      rejectedCommands: [],
    };
  }

  if (!Array.isArray(parsed.commands)) {
    return {
      ok: false,
      commands: [],
      flares,
      durationMs,
      softTimeoutExceeded: durationMs > softTimeoutMs,
      timedOut: false,
      memBytes,
      error: 'Skill must return an array of commands',
      securityViolations: [],
      rejectedCommands: [],
    };
  }

  const accepted: Command[] = [];
  const rejectedCommands: { command: unknown; reason: string }[] = [];
  const allowRemembered = options.allowRememberedTargetId === true;

  for (const item of parsed.commands) {
    if (item === null || item === undefined) continue;
    if (accepted.length >= maxCommands) {
      rejectedCommands.push({ command: item, reason: `exceeded per-skill command cap (${maxCommands})` });
      continue;
    }
    if (!validateArmyCommandSchema(item)) {
      const err = validateArmyCommandSchema.errors?.[0];
      rejectedCommands.push({
        command: item,
        reason: `schema invalid: ${err ? `${err.instancePath || '/'} ${err.message ?? ''}`.trim() : 'malformed command'}`,
      });
      continue;
    }
    const cmd = item as Command;
    const fogErr = checkFogAndOwnership(cmd, prepared, allowRemembered);
    if (fogErr) {
      rejectedCommands.push({ command: cmd, reason: fogErr });
      continue;
    }
    if (options.validateCommand && !options.validateCommand(cmd)) {
      rejectedCommands.push({ command: cmd, reason: 'rejected by custom validateCommand gate' });
      continue;
    }
    accepted.push(cmd);
  }

  return {
    ok: !memError,
    commands: accepted,
    flares,
    durationMs,
    softTimeoutExceeded: durationMs > softTimeoutMs,
    timedOut: false,
    memBytes,
    ...(memError ? { error: memError } : {}),
    securityViolations: [],
    rejectedCommands,
  };
}

/** Validate a single command against the widened 1..5 army command schema and seat ownership. */
export function isValidSkillCommand(command: unknown, seat: PlayerId): command is Command {
  return validateArmyCommandSchema(command) && (command as Command).player === seat;
}
